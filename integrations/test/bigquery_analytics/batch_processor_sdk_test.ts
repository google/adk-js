/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {type TableField} from '@google-cloud/bigquery';
import {protos} from '@google-cloud/bigquery-storage';
import {afterEach, describe, expect, it, vi} from 'vitest';
import {BatchProcessor} from '../../src/bigquery_analytics/batch_processor.js';
import {type EventRow} from '../../src/bigquery_analytics/types.js';
import {GRPC_CODE} from '../../src/bigquery_analytics/write_client.js';
import {fakeClient, nextTurn} from './fake_writer_client.js';

const TABLE = 'projects/p/datasets/d/tables/t';
const COMMITTED = `${TABLE}/streams/committed-1`;

const SCHEMA: Array<TableField> = [
  {name: 'timestamp', type: 'TIMESTAMP', mode: 'REQUIRED'},
  {name: 'event_id', type: 'STRING', mode: 'NULLABLE'},
  {name: 'event_type', type: 'STRING', mode: 'NULLABLE'},
];

function row(eventId: string): EventRow {
  return {
    timestamp: new Date('2026-10-23T10:00:00.000Z'),
    event_id: eventId,
    event_type: 'LLM_REQUEST',
  } as EventRow;
}

function nonZero(stats: Record<string, number>): Record<string, number> {
  return Object.fromEntries(
    Object.entries(stats).filter(([, count]) => count > 0),
  );
}

/**
 * `BatchProcessor` over the real `createStorageRowAppender`, `WriterClient`,
 * `StreamConnection` and `JSONWriter`; only the gRPC duplex is in memory.
 * The first request is answered with an in-band `firstError`, when given.
 */
function sdkProcessor({
  firstError,
  exactlyOnceDelivery = false,
  batchSize = 1,
  respond = (duplex, index) => {
    duplex.push(
      index === 1 && firstError ? {error: firstError} : {appendResult: {}},
    );
  },
}: {
  firstError?: {code: number; message: string};
  exactlyOnceDelivery?: boolean;
  batchSize?: number;
  respond?: Parameters<typeof fakeClient>[1];
} = {}) {
  const fake = fakeClient({appendResult: {}}, respond);
  const processor = new BatchProcessor({
    writeClient: fake.client,
    schema: SCHEMA,
    destinationTable: TABLE,
    ...(exactlyOnceDelivery ? {writeStream: COMMITTED} : {}),
    batchSize,
    flushInterval: 1,
    retryConfig: {maxRetries: 2, initialDelay: 0, multiplier: 1, maxDelay: 0},
    queueMaxSize: 10,
    shutdownTimeout: 1,
    exactlyOnceDelivery,
  });
  processor.start();
  return {...fake, processor};
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('BatchProcessor over the managedwriter SDK', () => {
  it.each([
    GRPC_CODE.DEADLINE_EXCEEDED,
    GRPC_CODE.INTERNAL,
    GRPC_CODE.UNAVAILABLE,
  ])(
    'retries an in-band code %i the SDK raises, then writes the batch',
    async (code) => {
      const {processor, requests} = sdkProcessor({
        firstError: {code, message: 'transient deadline'},
      });
      processor.append(row('e1'));
      await processor.flush();
      expect(requests).toHaveLength(2);
      expect(nonZero(processor.getDropStats())).toEqual({});
      await processor.shutdown();
    },
  );

  it('retries an in-band DEADLINE_EXCEEDED at the same offset without desyncing the committed stream', async () => {
    const {processor, requests} = sdkProcessor({
      firstError: {
        code: GRPC_CODE.DEADLINE_EXCEEDED,
        message: 'transient deadline',
      },
      exactlyOnceDelivery: true,
    });
    processor.append(row('e1'));
    await processor.flush();
    processor.append(row('e2'));
    await processor.flush();
    expect(requests.map((request) => Number(request.offset?.value))).toEqual([
      0, 0, 1,
    ]);
    expect(requests.every((request) => request.writeStream === COMMITTED)).toBe(
      true,
    );
    expect(nonZero(processor.getDropStats())).toEqual({});
    await processor.shutdown();
  });

  it('drops an in-band ABORTED the SDK raises as non-retryable, like the reference', async () => {
    const {processor, requests} = sdkProcessor({
      firstError: {code: GRPC_CODE.ABORTED, message: 'aborted'},
    });
    processor.append(row('e1'));
    await processor.flush();
    expect(requests).toHaveLength(1);
    expect(nonZero(processor.getDropStats())).toEqual({non_retryable: 1});
    await processor.shutdown();
  });

  it('keeps every complete request under the 20 MB AppendRows limit', async () => {
    const {AppendRowsRequest} = protos.google.cloud.bigquery.storage.v1;
    const {processor, requests} = sdkProcessor({batchSize: 8});
    for (let index = 0; index < 8; index += 1) {
      processor.append(row('\u65e5'.repeat(1024 * 1024)));
    }
    await processor.flush();
    const sizes = requests.map(
      (request) =>
        AppendRowsRequest.encode(AppendRowsRequest.fromObject(request)).finish()
          .length,
    );
    expect(sizes).toHaveLength(4);
    expect(Math.max(...sizes)).toBeLessThan(20_000_000);
    expect(nonZero(processor.getDropStats())).toEqual({});
    await processor.shutdown();
  });

  it('drops a row as too large only when its complete request reaches the limit', async () => {
    const {AppendRowsRequest} = protos.google.cloud.bigquery.storage.v1;
    const limit = 20 * 1024 * 1024;
    const {connections, processor, requests} = sdkProcessor();
    const completeSize = (index: number) =>
      AppendRowsRequest.encode(AppendRowsRequest.fromObject(requests[index]))
        .len;
    const text = limit - 2048;
    processor.append(row('x'.repeat(text)));
    await processor.flush();
    const largest = text + (limit - 1 - completeSize(0));

    processor.append(row('x'.repeat(largest)));
    await processor.flush();
    expect(requests).toHaveLength(2);
    expect(completeSize(1)).toBe(limit - 1);
    expect(nonZero(processor.getDropStats())).toEqual({});

    processor.append(row('x'.repeat(largest + 1)));
    await processor.flush();
    expect(requests).toHaveLength(2);
    expect(nonZero(processor.getDropStats())).toEqual({row_too_large: 1});

    processor.append(row('e3'));
    await processor.flush();
    expect(requests).toHaveLength(3);
    expect(connections).toHaveLength(1);
    await processor.shutdown();
  });

  it('retries a connection that fails to reopen instead of blaming the rows', async () => {
    const {client, connections, processor, requests} = sdkProcessor({
      batchSize: 8,
    });
    processor.append(row('e0'));
    await processor.flush();
    connections[0].destroy();
    await nextTurn();
    const open = vi.mocked(client.getClient().appendRows);
    open.mockClear();
    open.mockImplementationOnce(() => {
      throw Object.assign(new Error('unavailable'), {
        code: GRPC_CODE.UNAVAILABLE,
      });
    });
    for (let index = 1; index <= 8; index += 1) {
      processor.append(row(`e${index}`));
    }
    await processor.flush();
    expect(open).toHaveBeenCalledTimes(2);
    expect(requests.at(-1)?.protoRows?.rows?.serializedRows).toHaveLength(8);
    expect(nonZero(processor.getDropStats())).toEqual({});
    await processor.shutdown();
  });

  it('counts rows as undelivered, not unencodable, when the connection stays down', async () => {
    const {client, connections, processor} = sdkProcessor({batchSize: 8});
    processor.append(row('e0'));
    await processor.flush();
    connections[0].destroy();
    await nextTurn();
    const open = vi.mocked(client.getClient().appendRows);
    open.mockClear();
    open.mockImplementation(() => {
      throw Object.assign(new Error('unavailable'), {
        code: GRPC_CODE.UNAVAILABLE,
      });
    });
    for (let index = 1; index <= 8; index += 1) {
      processor.append(row(`e${index}`));
    }
    await processor.flush();
    expect(open).toHaveBeenCalledTimes(3);
    expect(nonZero(processor.getDropStats())).toEqual({retry_exhausted: 8});
    await processor.shutdown();
  });

  it.each(['connect', 'reconnect'])(
    'still isolates a bad row after a failed %s sent nothing on a committed stream',
    async (stage) => {
      const {client, connections, processor, requests} = sdkProcessor({
        exactlyOnceDelivery: true,
        batchSize: 3,
      });
      const exhausted = Object.assign(new Error('exhausted'), {
        code: GRPC_CODE.RESOURCE_EXHAUSTED,
      });
      if (stage === 'connect') {
        vi.mocked(client.initialize).mockRejectedValueOnce(exhausted);
      } else {
        processor.append(row('e0'));
        await processor.flush();
        connections[0].destroy();
        await nextTurn();
        vi.mocked(client.getClient().appendRows).mockImplementationOnce(() => {
          throw exhausted;
        });
      }
      const before = requests.length;
      processor.append(row('e1'));
      processor.append({
        ...row('bad'),
        timestamp: 'not-a-date',
      } as unknown as EventRow);
      processor.append(row('e3'));
      await processor.flush();
      const later = requests.slice(before);
      expect(
        later.flatMap((request) => request.protoRows?.rows?.serializedRows),
      ).toHaveLength(2);
      expect(later.map((request) => Number(request.offset?.value))).toEqual([
        before,
        before + 1,
      ]);
      expect(nonZero(processor.getDropStats())).toEqual({arrow_prep_failed: 1});
      await processor.shutdown();
    },
  );

  it('treats ALREADY_EXISTS after a lost response as written', async () => {
    const {processor, requests} = sdkProcessor({
      exactlyOnceDelivery: true,
      batchSize: 2,
      respond: (duplex, index) => {
        if (index === 1) {
          duplex.destroy();
          return;
        }
        duplex.push(
          index === 2
            ? {error: {code: GRPC_CODE.ALREADY_EXISTS, message: 'exists'}}
            : {appendResult: {}},
        );
      },
    });
    processor.append(row('e0'));
    processor.append(row('e1'));
    await processor.flush();
    processor.append(row('e2'));
    await processor.flush();
    expect(requests.map((request) => Number(request.offset?.value))).toEqual([
      0, 0, 2,
    ]);
    expect(nonZero(processor.getDropStats())).toEqual({});
    await processor.shutdown();
  });

  it('writes the other rows when the SDK cannot encode one', async () => {
    const {processor, requests} = sdkProcessor({batchSize: 3});
    processor.append(row('e1'));
    processor.append({
      ...row('e2'),
      timestamp: 'not-a-date',
    } as unknown as EventRow);
    processor.append(row('e3'));
    await processor.flush();
    const written = requests.flatMap(
      (request) => request.protoRows?.rows?.serializedRows ?? [],
    );
    expect(written).toHaveLength(2);
    expect(nonZero(processor.getDropStats())).toEqual({arrow_prep_failed: 1});
    await processor.shutdown();
  });
});
