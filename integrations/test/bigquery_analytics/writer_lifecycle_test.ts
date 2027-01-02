/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {type BigQuery, type Query} from '@google-cloud/bigquery';
import {type managedwriter} from '@google-cloud/bigquery-storage';
import {createNoopMeter, metrics} from '@opentelemetry/api';
import {afterEach, describe, expect, it, vi} from 'vitest';
import {BatchProcessor} from '../../src/bigquery_analytics/batch_processor.js';
import {
  type BigQueryLoggerConfig,
  resolveLoggerConfig,
} from '../../src/bigquery_analytics/config.js';
import {recordDropMetric} from '../../src/bigquery_analytics/drop_metrics.js';
import {type BigQueryClient} from '../../src/bigquery_analytics/table_setup.js';
import {type EventRow} from '../../src/bigquery_analytics/types.js';
import {
  type AppendRowsOutcome,
  GRPC_CODE,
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

function lifecycle({
  bigQuery,
  config = {},
  writeClient = null,
  location,
}: {
  bigQuery: BigQuery;
  config?: Partial<BigQueryLoggerConfig>;
  writeClient?: managedwriter.WriterClient | null;
  location?: string;
}): WriterLifecycle {
  return new WriterLifecycle({
    projectId: 'p',
    datasetId: 'd',
    tableId: 't',
    location,
    config: resolveLoggerConfig({createViews: false, ...config}),
    deniedColumns: new Set(),
    bigQuery,
    storage: null,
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

  it('exports row deltas once and keeps content failures separate', async () => {
    const writer = lifecycle({
      bigQuery: fakeBigQuery().bigQuery,
      config: {batchSize: 2},
    });
    transport.respond = async () => ({
      error: {code: GRPC_CODE.PERMISSION_DENIED, message: 'denied'},
    });
    await writer.ensureStarted();
    // A provider installed after startup should see only subsequent drops.
    writer.countLocalDrop('setup_unavailable');
    const meter = createNoopMeter();
    const add = vi.fn();
    vi.spyOn(metrics, 'getMeterProvider').mockReturnValue({
      getMeter: () => meter,
    });
    vi.spyOn(meter, 'createCounter').mockImplementation((name) => ({
      add: (value, attributes) => add(name, value, attributes),
    }));

    writer.countLocalDrop('setup_unavailable');
    writer.countLocalDrop('shutdown_race');
    writer.countLocalDrop('workflow_observation_capacity', 3);
    writer.countLocalDrop('formatter_failed');
    writer.countLocalDrop('content_parse_failed');
    writer.countLocalDrop('unrecognized');
    writer.append(row('e0'));
    writer.append(row('e1'));
    await writer.flush();
    expect(writer.getDropStats().permission_denied).toBe(2);
    await writer.shutdown({onReleased});
    expect(writer.getDropStats()).toMatchObject({
      permission_denied: 2,
      setup_unavailable: 2,
      unrecognized: 1,
    });
    expect(add.mock.calls).toEqual([
      ['adk.bigquery.rows.dropped', 1, {reason: 'setup_unavailable'}],
      ['adk.bigquery.rows.dropped', 1, {reason: 'shutdown_race'}],
      [
        'adk.bigquery.rows.dropped',
        3,
        {reason: 'workflow_observation_capacity'},
      ],
      ['adk.bigquery.content.failures', 1, {reason: 'formatter_failed'}],
      ['adk.bigquery.content.failures', 1, {reason: 'content_parse_failed'}],
      ['adk.bigquery.rows.dropped', 2, {reason: 'permission_denied'}],
    ]);
  });

  it('keeps drop counts when the meter provider throws', () => {
    vi.spyOn(metrics, 'getMeterProvider').mockImplementation(() => {
      throw new Error('meter unavailable');
    });
    const writer = lifecycle({bigQuery: fakeBigQuery().bigQuery});
    writer.countLocalDrop('shutdown_race');
    expect(metrics.getMeterProvider).toHaveBeenCalledOnce();
    expect(writer.getDropStats().shutdown_race).toBe(1);
  });

  it('ignores non-positive and non-finite metric increments', () => {
    const getProvider = vi.spyOn(metrics, 'getMeterProvider');
    for (const count of [0, -1, NaN, Infinity]) {
      recordDropMetric('setup_unavailable', count);
    }
    expect(getProvider).not.toHaveBeenCalled();
  });

  it('reuses counters per provider even when a cached counter throws', () => {
    const writer = lifecycle({bigQuery: fakeBigQuery().bigQuery});
    const meter = createNoopMeter();
    const add = vi.fn();
    const createCounter = vi
      .spyOn(meter, 'createCounter')
      .mockReturnValue({add});
    const first = {getMeter: () => meter};
    const provider = vi
      .spyOn(metrics, 'getMeterProvider')
      .mockReturnValue(first);

    writer.countLocalDrop('setup_unavailable');
    add.mockImplementationOnce(() => {
      throw new Error('counter unavailable');
    });
    writer.countLocalDrop('setup_unavailable');
    expect(add).toHaveBeenCalledTimes(2);
    expect(createCounter).toHaveBeenCalledTimes(2);
    expect(writer.getDropStats().setup_unavailable).toBe(2);

    const nextAdd = vi.fn();
    createCounter.mockReturnValue({add: nextAdd});
    provider.mockReturnValue({getMeter: () => meter});
    writer.countLocalDrop('setup_unavailable');
    expect(nextAdd).toHaveBeenCalledOnce();

    provider.mockReturnValue(first);
    writer.countLocalDrop('setup_unavailable');
    expect(add).toHaveBeenCalledTimes(3);
    expect(createCounter).toHaveBeenCalledTimes(4);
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
