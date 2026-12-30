/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {type BigQuery, type Query} from '@google-cloud/bigquery';
import {type managedwriter} from '@google-cloud/bigquery-storage';
import {type Storage} from '@google-cloud/storage';
import {logger} from '@google/adk';
import {type Part} from '@google/genai';
import {afterEach, describe, expect, it, vi} from 'vitest';
import {BatchProcessor} from '../../src/bigquery_analytics/batch_processor.js';
import {
  type BigQueryLoggerConfig,
  resolveLoggerConfig,
} from '../../src/bigquery_analytics/config.js';
import {type BigQueryClient} from '../../src/bigquery_analytics/table_setup.js';
import {type EventRow} from '../../src/bigquery_analytics/types.js';
import {
  type AppendRowsOutcome,
  type RowAppender,
} from '../../src/bigquery_analytics/write_client.js';
import {WriterLifecycle} from '../../src/bigquery_analytics/writer_lifecycle.js';

const transport = vi.hoisted(() => ({
  respond: (): Promise<AppendRowsOutcome> => Promise.resolve({}),
  closes: 0,
  transportClose: (): Promise<void> => Promise.resolve(),
  ownsClient: [] as Array<boolean | undefined>,
}));

vi.mock(
  '../../src/bigquery_analytics/write_client.js',
  async (importOriginal) => {
    const original =
      await importOriginal<
        typeof import('../../src/bigquery_analytics/write_client.js')
      >();
    const appender: RowAppender = {
      appendRows: () => transport.respond(),
      finalizeWriteStream: async () => undefined,
      close: () => {
        transport.closes += 1;
      },
    };
    return {
      ...original,
      createStorageRowAppender: ({ownsClient}: {ownsClient?: boolean}) => {
        transport.ownsClient.push(ownsClient);
        return appender;
      },
      createWriteClient: () =>
        ({
          close: () => undefined,
          getClient: () => ({close: () => transport.transportClose()}),
        }) as unknown as managedwriter.WriterClient,
    };
  },
);

function fakeBigQuery(
  query: (query: Query) => Promise<unknown> = () => Promise.resolve([[]]),
) {
  const createTable = vi.fn(() => Promise.resolve([{}]));
  const dataset = vi.fn(
    (
      _datasetId: string,
      _options?: {projectId?: string; location?: string},
    ) => ({
      table: () => ({
        getMetadata: () =>
          Promise.reject(Object.assign(new Error('missing'), {code: 404})),
        setMetadata: () => Promise.resolve([{}]),
      }),
      createTable,
    }),
  );
  const queryFn = vi.fn(query);
  const client: BigQueryClient = {
    dataset,
    query: (q) => queryFn(q) as Promise<ReadonlyArray<unknown>>,
  };
  return {
    bigQuery: client as unknown as BigQuery,
    createTable,
    dataset,
    query: queryFn,
  };
}

function fakeStorage() {
  const save = vi.fn(() => Promise.resolve());
  const bucket = (name: string) => ({name, file: () => ({save})});
  return {storage: {bucket} as unknown as Storage, save};
}

function lifecycle({
  bigQuery,
  config = {},
  deniedColumns = new Set(),
  storage = null,
  writeClient = null,
  location,
}: {
  bigQuery: BigQuery;
  config?: Partial<BigQueryLoggerConfig>;
  deniedColumns?: ReadonlySet<string>;
  storage?: Storage | null;
  writeClient?: managedwriter.WriterClient | null;
  location?: string;
}): WriterLifecycle {
  return new WriterLifecycle({
    projectId: 'p',
    datasetId: 'd',
    tableId: 't',
    location,
    config: resolveLoggerConfig({createViews: false, ...config}),
    deniedColumns,
    bigQuery,
    storage,
    writeClient,
  });
}

function row(eventId: string): EventRow {
  return {
    timestamp: new Date(0),
    event_id: eventId,
    event_type: 'LLM_REQUEST',
    agent: 'agent',
    session_id: 's',
    invocation_id: 'i',
    user_id: 'u',
    trace_id: 't',
    span_id: 'sp',
    parent_span_id: null,
    status: 'OK',
    error_message: null,
    is_truncated: false,
  };
}

const onReleased = (): void => undefined;

afterEach(() => {
  transport.respond = () => Promise.resolve({});
  transport.closes = 0;
  transport.transportClose = () => Promise.resolve();
  transport.ownsClient = [];
  vi.restoreAllMocks();
});

describe('WriterLifecycle', () => {
  it('sends no location to the dataset or view DDL by default', async () => {
    const fake = fakeBigQuery();
    const writer = lifecycle({
      bigQuery: fake.bigQuery,
      config: {createViews: true},
    });
    await expect(writer.ensureStarted()).resolves.toBe('ok');
    expect(fake.dataset).toHaveBeenCalledWith('d', {projectId: 'p'});
    expect(fake.query.mock.calls[0]?.[0]).not.toHaveProperty('location');
    await writer.shutdown({onReleased});
  });

  it('passes an explicit location through', async () => {
    const fake = fakeBigQuery();
    const writer = lifecycle({
      bigQuery: fake.bigQuery,
      config: {createViews: true},
      location: 'EU',
    });
    await writer.ensureStarted();
    expect(fake.dataset).toHaveBeenCalledWith('d', {
      projectId: 'p',
      location: 'EU',
    });
    expect(fake.query.mock.calls[0]?.[0]).toMatchObject({location: 'EU'});
    await writer.shutdown({onReleased});
  });

  it('starts and accepts rows when the table is ready but views fail', async () => {
    const fake = fakeBigQuery(() => Promise.reject(new Error('no views')));
    const writer = lifecycle({
      bigQuery: fake.bigQuery,
      config: {createViews: true},
    });
    await expect(writer.ensureStarted()).resolves.toBe('ok');
    expect(writer.append(row('e0'))).toBe(true);
    await writer.flush();
    await writer.shutdown({onReleased});
    expect(fake.createTable).toHaveBeenCalledOnce();
  });

  it.each([
    {
      reason: 'logMultiModalContent is false',
      config: {logMultiModalContent: false},
      deniedColumns: new Set<string>(),
    },
    {
      reason: "payloadColumnDenylist drops 'content_parts'",
      config: {},
      deniedColumns: new Set(['content_parts']),
    },
  ])(
    'keeps content inline and warns when $reason',
    async ({reason, config, deniedColumns}) => {
      const warn = vi.spyOn(logger, 'warn').mockImplementation(() => {});
      const {storage, save} = fakeStorage();
      const writer = lifecycle({
        bigQuery: fakeBigQuery().bigQuery,
        config: {
          gcsBucketName: 'bucket',
          maxContentLength: 40 * 1024,
          ...config,
        },
        deniedColumns,
        storage,
      });
      await writer.ensureStarted();
      expect(warn).toHaveBeenCalledExactlyOnceWith(
        expect.stringContaining(`GCS offload disabled: ${reason}`),
      );

      const text = 'a'.repeat(40 * 1024);
      const parse = (parts: Part[]) =>
        writer.parser?.parse({role: 'user', parts}, {kind: 'content'});
      expect(await parse([{text}])).toMatchObject({
        payload: {text_summary: text},
        isTruncated: false,
      });
      expect(await parse([{text: `${text}b`}])).toMatchObject({
        payload: {text_summary: `${text}...[TRUNCATED]`},
        isTruncated: true,
      });
      const binary = await parse([
        {inlineData: {data: 'eA==', mimeType: 'image/png'}},
      ]);
      expect(binary?.parts[0]?.text).toBe('[BINARY DATA]');
      expect(save).not.toHaveBeenCalled();
      await writer.shutdown({onReleased});
    },
  );

  it('offloads large text when content_parts is persisted', async () => {
    const {storage, save} = fakeStorage();
    const writer = lifecycle({
      bigQuery: fakeBigQuery().bigQuery,
      config: {gcsBucketName: 'bucket'},
      storage,
    });
    await writer.ensureStarted();
    const parsed = await writer.parser?.parse(
      {role: 'user', parts: [{text: 'a'.repeat(40 * 1024)}]},
      {kind: 'content'},
    );
    expect(parsed?.parts[0]).toMatchObject({storage_mode: 'GCS_REFERENCE'});
    expect(save).toHaveBeenCalledOnce();
    await writer.shutdown({onReleased});
  });

  it('never restarts after shutdown', async () => {
    const fake = fakeBigQuery();
    const writer = lifecycle({bigQuery: fake.bigQuery});
    await writer.ensureStarted();
    await writer.shutdown({onReleased});
    await expect(writer.ensureStarted()).resolves.toBe('aborted');
    expect(writer.started).toBe(false);
    expect(writer.append(row('late'))).toBe(false);
    expect(fake.createTable).toHaveBeenCalledOnce();
  });

  it('closes the appender on shutdown when the write client is supplied', async () => {
    const supplied = {} as managedwriter.WriterClient;
    const writer = lifecycle({
      bigQuery: fakeBigQuery().bigQuery,
      writeClient: supplied,
    });
    await writer.ensureStarted();
    await writer.shutdown({onReleased});
    expect(transport.closes).toBe(1);
  });

  it('lets the writer recycle connections only of a write client it created', async () => {
    const owned = lifecycle({bigQuery: fakeBigQuery().bigQuery});
    await owned.ensureStarted();
    await owned.shutdown({onReleased});
    const supplied = lifecycle({
      bigQuery: fakeBigQuery().bigQuery,
      writeClient: {} as managedwriter.WriterClient,
    });
    await supplied.ensureStarted();
    await supplied.shutdown({onReleased});
    expect(transport.ownsClient).toEqual([true, false]);
  });

  it('rethrows a teardown failure after releasing', async () => {
    transport.transportClose = () => Promise.reject(new Error('stuck'));
    const released = vi.fn();
    const writer = lifecycle({bigQuery: fakeBigQuery().bigQuery});
    await writer.ensureStarted();
    await expect(writer.shutdown({onReleased: released})).rejects.toThrow(
      'stuck',
    );
    expect(released).toHaveBeenCalledOnce();
  });

  it('bounds an owned transport close by the remaining per-call budget', async () => {
    transport.transportClose = () => new Promise<void>(() => undefined);
    const writer = lifecycle({
      bigQuery: fakeBigQuery().bigQuery,
      config: {shutdownTimeout: 5},
    });
    await writer.ensureStarted();
    const startedAt = performance.now();
    await writer.shutdown({timeoutSeconds: 0.05, onReleased});
    expect(performance.now() - startedAt).toBeLessThan(1000);
  });

  it('keeps counting the writer drops while shutdown is draining', async () => {
    transport.respond = () => new Promise<AppendRowsOutcome>(() => undefined);
    const writer = lifecycle({
      bigQuery: fakeBigQuery().bigQuery,
      config: {queueMaxSize: 1},
    });
    await writer.ensureStarted();
    writer.append(row('e0'));
    await new Promise<void>((resolve) => {
      setImmediate(resolve);
    });
    writer.append(row('e1'));
    writer.append(row('e2'));
    expect(writer.getDropStats().queue_full).toBe(1);
    const shutdown = writer.shutdown({timeoutSeconds: 0.05, onReleased});
    expect(writer.getDropStats().queue_full).toBe(1);
    await shutdown;
    expect(writer.getDropStats()).toMatchObject({
      queue_full: 1,
      shutdown_timeout: 2,
    });
  });

  it('aggregates prototype-key drop reasons while preserving Object.prototype', async () => {
    const batchDropStats: Record<string, number> = Object.fromEntries([
      ['constructor', 2],
      ['toString', 1],
      ['__proto__', 3],
    ]);
    vi.spyOn(BatchProcessor.prototype, 'getDropStats').mockReturnValue(
      batchDropStats,
    );

    const writer = lifecycle({bigQuery: fakeBigQuery().bigQuery});
    try {
      await expect(writer.ensureStarted()).resolves.toBe('ok');
      writer.countLocalDrop('constructor', 1);

      const stats = writer.getDropStats();

      expect(Object.getPrototypeOf(stats)).toBe(Object.prototype);
      expect(Object.hasOwn(stats, 'constructor')).toBe(true);
      expect(stats['constructor']).toBe(3);
      expect(Object.hasOwn(stats, 'toString')).toBe(true);
      expect(stats['toString']).toBe(1);
      expect(Object.hasOwn(stats, '__proto__')).toBe(true);
      expect(stats['__proto__']).toBe(3);
      expect(Object.hasOwn(stats, 'valueOf')).toBe(false);
    } finally {
      await writer.shutdown({onReleased});
    }
  });
});
