/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {type TableField} from '@google-cloud/bigquery';
import {afterEach, describe, expect, it, vi} from 'vitest';
import {BatchProcessor} from '../../src/bigquery_analytics/batch_processor.js';
import {type EventRow} from '../../src/bigquery_analytics/types.js';
import {GRPC_CODE} from '../../src/bigquery_analytics/write_client.js';
import {fakeClient} from './fake_writer_client.js';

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
 * The first request is answered with an in-band `firstError`.
 */
function sdkProcessor({
  firstError,
  exactlyOnceDelivery = false,
}: {
  firstError: {code: number; message: string};
  exactlyOnceDelivery?: boolean;
}) {
  const fake = fakeClient({appendResult: {}}, (duplex, index) => {
    duplex.push(index === 1 ? {error: firstError} : {appendResult: {}});
  });
  const processor = new BatchProcessor({
    writeClient: fake.client,
    schema: SCHEMA,
    destinationTable: TABLE,
    ...(exactlyOnceDelivery ? {writeStream: COMMITTED} : {}),
    batchSize: 1,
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

  it.each([
    ['no error status', undefined],
    ['INVALID_ARGUMENT', GRPC_CODE.INVALID_ARGUMENT],
    ['RESOURCE_EXHAUSTED', GRPC_CODE.RESOURCE_EXHAUSTED],
    ['CANCELLED', GRPC_CODE.CANCELLED],
    ['DEADLINE_EXCEEDED', GRPC_CODE.DEADLINE_EXCEEDED],
    ['ABORTED', GRPC_CODE.ABORTED],
    ['INTERNAL', GRPC_CODE.INTERNAL],
    ['UNAVAILABLE', GRPC_CODE.UNAVAILABLE],
  ])('reads row errors that arrive with %s', async (_name, code) => {
    const {client, requests} = fakeClient({}, (duplex, index) => {
      duplex.push(
        index === 1
          ? {
              ...(code === undefined
                ? {appendResult: {}}
                : {error: {code, message: 'rows rejected'}}),
              // gax decodes int64 fields as strings.
              rowErrors: [{index: '1', code: 'FIELDS_ERROR', message: 'bad'}],
            }
          : {appendResult: {}},
      );
    });
    const processor = new BatchProcessor({
      writeClient: client,
      ownsWriteClient: true,
      schema: SCHEMA,
      destinationTable: TABLE,
      batchSize: 2,
      flushInterval: 1,
      retryConfig: {maxRetries: 0, initialDelay: 0, multiplier: 1, maxDelay: 0},
      queueMaxSize: 10,
      shutdownTimeout: 1,
      exactlyOnceDelivery: false,
    });
    processor.append(row('e1'));
    processor.append(row('e2'));
    processor.start();
    await processor.flush();
    expect(
      requests.map((request) =>
        request.protoRows?.rows?.serializedRows?.map((bytes) =>
          Buffer.from(bytes).toString('latin1').includes('e2'),
        ),
      ),
    ).toEqual([[false, true], [false]]);
    expect(nonZero(processor.getDropStats())).toEqual({row_error_drops: 1});
    await processor.shutdown();
  });

  it.each([
    GRPC_CODE.DEADLINE_EXCEEDED,
    GRPC_CODE.INTERNAL,
    GRPC_CODE.UNAVAILABLE,
  ])(
    'does not resend possibly committed rows when in-band code %i carries row errors',
    async (code) => {
      const {client, requests} = fakeClient({}, (duplex, index) => {
        if (index === 1) {
          // The stream closes without answering.
          duplex.destroy();
          return;
        }
        duplex.push(
          index === 2
            ? {
                error: {code, message: 'rows rejected'},
                rowErrors: [{index: '0', message: 'bad'}],
              }
            : {appendResult: {}},
        );
      });
      const replacement = `${TABLE}/streams/committed-2`;
      const processor = new BatchProcessor({
        writeClient: client,
        ownsWriteClient: true,
        schema: SCHEMA,
        destinationTable: TABLE,
        writeStream: COMMITTED,
        batchSize: 2,
        flushInterval: 1,
        retryConfig: {
          maxRetries: 3,
          initialDelay: 0,
          multiplier: 1,
          maxDelay: 0,
        },
        queueMaxSize: 10,
        shutdownTimeout: 1,
        exactlyOnceDelivery: true,
        createStream: () => Promise.resolve(replacement),
      });
      processor.append(row('e1'));
      processor.append(row('e2'));
      processor.start();
      await processor.flush();
      processor.append(row('e3'));
      await processor.flush();
      expect(requests.map((request) => request.writeStream)).toEqual([
        COMMITTED,
        COMMITTED,
        replacement,
      ]);
      expect(nonZero(processor.getDropStats())).toEqual({
        row_error_drops: 1,
        non_retryable: 1,
      });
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
});
