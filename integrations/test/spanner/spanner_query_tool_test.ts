/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  Context,
  type GoogleOAuthCredentials,
  InvocationContext,
  LlmAgent,
  PluginManager,
  createSession,
} from '@google/adk';
import {
  type GetSpannerClientOptions,
  SpannerClient,
  SpannerToolSettings,
  executeSpannerSql,
  executeSpannerSqlParameters,
  getExecuteSpannerSqlDescription,
  getSpannerClient,
} from '@google/adk-integrations';
import {EventEmitter} from 'node:events';
import {PassThrough} from 'node:stream';
import {afterEach, describe, expect, it, vi} from 'vitest';

import type {InternalGetSpannerClientOptions} from '../../src/spanner/client.js';

const realWithDatabase = SpannerClient.prototype.withDatabase;

class MockControllableStream extends EventEmitter {
  destroy = vi.fn();
}

function createMockToolContext(abortSignal?: AbortSignal): Context {
  const session = createSession({
    id: 'session-spanner-query',
    appName: 'spannerQueryApp',
    userId: 'spannerUser',
  });
  const agent = new LlmAgent({
    name: 'spannerQueryAgent',
    model: 'gemini-flash-latest',
  });
  const invocationContext = new InvocationContext({
    invocationId: 'inv-spanner-query',
    agent,
    session,
    pluginManager: new PluginManager(),
    abortSignal,
  });
  return new Context({invocationContext, functionCallId: 'fc-1'});
}

function createClientWithSdk(
  options: GetSpannerClientOptions,
  sdkLoader: () => Promise<unknown>,
): SpannerClient {
  const internalOptions: InternalGetSpannerClientOptions = {
    ...options,
    sdkLoader,
  };
  return getSpannerClient(internalOptions);
}

function setupFakeQuerySdk(options: {
  dialect?: unknown;
  getDialectImpl?: () => Promise<unknown>;
  rows?: unknown[];
  streamFactory?: () => EventEmitter;
  runError?: unknown;
}) {
  const capturedProjectIds: Array<string | undefined> = [];
  const capturedRequests: Array<unknown> = [];
  const streamDestroySpy = vi.fn();
  const closeDatabaseSpy = vi.fn(async () => {});
  const closeClientSpy = vi.fn(async () => {});

  const database = {
    databaseDialect:
      'dialect' in options ? options.dialect : 'GOOGLE_STANDARD_SQL',
    getDatabaseDialect: options.getDialectImpl,
    runStream: (request: unknown) => {
      capturedRequests.push(request);
      if (options.streamFactory) {
        return options.streamFactory();
      }
      const stream = new PassThrough({objectMode: true});
      const originalDestroy = stream.destroy.bind(stream);
      stream.destroy = ((err?: Error) => {
        streamDestroySpy();
        return originalDestroy(err);
      }) as typeof stream.destroy;
      queueMicrotask(() => {
        if (options.runError !== undefined) {
          stream.destroy(
            options.runError instanceof Error
              ? options.runError
              : new Error(String(options.runError)),
          );
          return;
        }
        for (const row of options.rows ?? []) {
          stream.push(row);
        }
        stream.end();
      });
      return stream;
    },
    close: closeDatabaseSpy,
  };

  const fakeModule = {
    Spanner: class {
      instance() {
        return {
          database: () => database,
        };
      }
      close = closeClientSpy;
    },
  };

  const sdkLoaderSpy = vi.fn(async () => fakeModule);
  vi.spyOn(SpannerClient.prototype, 'withDatabase').mockImplementation(
    function (this: SpannerClient, target, fn) {
      capturedProjectIds.push(this.projectId);
      const clientWithFakeSdk = createClientWithSdk(
        {
          projectId: this.projectId,
          credentials: this.credentials,
          userAgent: this.userAgent,
        },
        sdkLoaderSpy,
      );
      return realWithDatabase.call(clientWithFakeSdk, target, fn);
    },
  );

  return {
    capturedProjectIds,
    capturedRequests,
    sdkLoaderSpy,
    streamDestroySpy,
    closeDatabaseSpy,
    closeClientSpy,
  };
}

describe('executeSpannerSql and getExecuteSpannerSqlDescription', () => {
  const mockCredentials: GoogleOAuthCredentials = {
    token: 'test-token',
    valid: true,
  };
  const baseIds = {
    project_id: 'test-gcp-project',
    instance_id: 'test-instance',
    database_id: 'test-database',
  };

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it('validates executeSpannerSqlParameters schema', () => {
    expect(
      executeSpannerSqlParameters.parse({
        ...baseIds,
        query: 'SELECT 1',
      }),
    ).toEqual({
      ...baseIds,
      query: 'SELECT 1',
    });
    expect(() => executeSpannerSqlParameters.parse(baseIds)).toThrow();
  });

  it('returns positional rows without result_is_likely_truncated when under the cap', async () => {
    const {capturedRequests, closeDatabaseSpy, closeClientSpy} =
      setupFakeQuerySdk({
        rows: [[{name: 'count', value: 100}], [{name: 'count', value: 200}]],
      });

    const result = await executeSpannerSql({
      ...baseIds,
      query: 'SELECT count FROM metrics',
      credentials: mockCredentials,
    });

    expect(result).toEqual({
      status: 'SUCCESS',
      rows: [[100], [200]],
    });
    expect('result_is_likely_truncated' in result).toBe(false);
    expect(capturedRequests).toEqual([{sql: 'SELECT count FROM metrics'}]);
    expect(closeDatabaseSpy).toHaveBeenCalledOnce();
    expect(closeClientSpy).toHaveBeenCalledOnce();
  });

  it('caps streamed rows at default 50 and custom maxExecutedQueryResultRows with early stream destruction', async () => {
    const sixtyRows = Array.from({length: 60}, (_, idx) => [idx]);
    const defaultSetup = setupFakeQuerySdk({rows: sixtyRows});

    const defaultResult = await executeSpannerSql({
      ...baseIds,
      query: 'SELECT id FROM bigTable',
      credentials: mockCredentials,
    });

    expect(defaultResult).toEqual({
      status: 'SUCCESS',
      rows: sixtyRows.slice(0, 50),
      result_is_likely_truncated: true,
    });
    expect(defaultSetup.streamDestroySpy).toHaveBeenCalledOnce();

    vi.restoreAllMocks();
    const customSetup = setupFakeQuerySdk({rows: sixtyRows});
    const customResult = await executeSpannerSql({
      ...baseIds,
      query: 'SELECT id FROM bigTable',
      credentials: mockCredentials,
      settings: new SpannerToolSettings({maxExecutedQueryResultRows: 1}),
    });

    expect(customResult).toEqual({
      status: 'SUCCESS',
      rows: [[0]],
      result_is_likely_truncated: true,
    });
    expect(customSetup.streamDestroySpy).toHaveBeenCalledOnce();
  });

  it.each([
    0,
    -1,
    1.5,
    Number.NaN,
    Number.POSITIVE_INFINITY,
    Number.NEGATIVE_INFINITY,
  ])(
    'returns ERROR without opening a client when maxExecutedQueryResultRows is %s',
    async (invalidLimit) => {
      const withDatabaseSpy = vi.spyOn(SpannerClient.prototype, 'withDatabase');

      const result = await executeSpannerSql({
        ...baseIds,
        query: 'SELECT 1',
        credentials: mockCredentials,
        settings: {maxExecutedQueryResultRows: invalidLimit},
      });

      expect(result).toEqual({
        status: 'ERROR',
        error_details: 'maxExecutedQueryResultRows must be a positive integer.',
      });
      expect(withDatabaseSpy).not.toHaveBeenCalled();
    },
  );

  it('rejects PostgreSQL dialect without running the query', async () => {
    const {capturedRequests, closeDatabaseSpy, closeClientSpy} =
      setupFakeQuerySdk({dialect: 'POSTGRESQL'});

    const result = await executeSpannerSql({
      ...baseIds,
      query: 'SELECT 1',
      credentials: mockCredentials,
    });

    expect(result).toEqual({
      status: 'ERROR',
      error_details: 'PostgreSQL dialect is not supported.',
    });
    expect(capturedRequests).toHaveLength(0);
    expect(closeDatabaseSpy).toHaveBeenCalledOnce();
    expect(closeClientSpy).toHaveBeenCalledOnce();
  });

  it('stringifies BigInt and circular row values via util.inspect', async () => {
    const circularObj: {cycle?: unknown} = {};
    circularObj.cycle = circularObj;
    setupFakeQuerySdk({
      rows: [
        [9007199254740993n, 'big'],
        [circularObj, 'circ'],
        ['normal', 42],
      ],
    });

    const result = await executeSpannerSql({
      ...baseIds,
      query: 'SELECT a, b FROM mixed',
      credentials: mockCredentials,
    });

    expect(result.status).toBe('SUCCESS');
    if (result.status === 'SUCCESS') {
      expect(typeof result.rows[0]).toBe('string');
      expect(result.rows[0]).toContain('9007199254740993n');
      expect(typeof result.rows[1]).toBe('string');
      expect(result.rows[1]).toContain('[Circular');
      expect(result.rows[2]).toEqual(['normal', 42]);
    }
  });

  it('falls back to GOOGLE_CLOUD_PROJECT when project_id is omitted or empty', async () => {
    vi.stubEnv('GOOGLE_CLOUD_PROJECT', 'env-query-project');
    const omittedSetup = setupFakeQuerySdk({rows: [[1]]});

    const omittedResult = await executeSpannerSql({
      instance_id: 'inst',
      database_id: 'db',
      query: 'SELECT 1',
    });
    expect(omittedResult).toEqual({status: 'SUCCESS', rows: [[1]]});
    expect(omittedSetup.capturedProjectIds).toEqual(['env-query-project']);

    vi.restoreAllMocks();
    const emptySetup = setupFakeQuerySdk({rows: [[2]]});
    const emptyResult = await executeSpannerSql({
      project_id: '',
      instance_id: 'inst',
      database_id: 'db',
      query: 'SELECT 2',
    });
    expect(emptyResult).toEqual({status: 'SUCCESS', rows: [[2]]});
    expect(emptySetup.capturedProjectIds).toEqual(['env-query-project']);
  });

  it('cleans up database and client when query execution fails', async () => {
    const {closeDatabaseSpy, closeClientSpy} = setupFakeQuerySdk({
      runError: new Error('Syntax error near FROM'),
    });

    const result = await executeSpannerSql({
      ...baseIds,
      query: 'SELECT * FRO broken',
      credentials: mockCredentials,
    });

    expect(result).toEqual({
      status: 'ERROR',
      error_details: 'Syntax error near FROM',
    });
    expect(closeDatabaseSpy).toHaveBeenCalledOnce();
    expect(closeClientSpy).toHaveBeenCalledOnce();
  });

  it('formats getExecuteSpannerSqlDescription with singular and plural row counts and validates limits', () => {
    const defaultDesc = getExecuteSpannerSqlDescription();
    expect(defaultDesc).toContain("{status: 'SUCCESS', rows}");
    expect(defaultDesc).toContain('At most 50 rows are returned.');
    expect(defaultDesc).toContain('result_is_likely_truncated: true');

    const singularDesc = getExecuteSpannerSqlDescription({
      maxExecutedQueryResultRows: 1,
    });
    expect(singularDesc).toContain('At most 1 row is returned.');
    expect(singularDesc).not.toContain('1 rows');

    const customDesc = getExecuteSpannerSqlDescription(
      new SpannerToolSettings({maxExecutedQueryResultRows: 25}),
    );
    expect(customDesc).toContain('At most 25 rows are returned.');

    expect(() =>
      getExecuteSpannerSqlDescription({maxExecutedQueryResultRows: 0}),
    ).toThrow(RangeError);
  });

  it('propagates pre-aborted, post-getDialect, mid-stream, wrapped-cause, and InvocationAbortedError cancellations', async () => {
    const withDatabaseSpy = vi.spyOn(SpannerClient.prototype, 'withDatabase');
    const preController = new AbortController();
    const preReason = new DOMException('Pre-aborted query', 'AbortError');
    preController.abort(preReason);

    await expect(
      executeSpannerSql(
        {...baseIds, query: 'SELECT 1'},
        createMockToolContext(preController.signal),
      ),
    ).rejects.toBe(preReason);
    await expect(
      executeSpannerSql({
        ...baseIds,
        query: 'SELECT 1',
        toolContext: createMockToolContext(preController.signal),
      }),
    ).rejects.toBe(preReason);
    expect(withDatabaseSpy).not.toHaveBeenCalled();

    const dialectStartedController = new AbortController();
    const inFlightDialectReason = new DOMException(
      'Aborted during dialect RPC',
      'AbortError',
    );
    let resolveInFlightDialectStarted: (() => void) | undefined;
    const inFlightDialectStarted = new Promise<void>((resolve) => {
      resolveInFlightDialectStarted = resolve;
    });
    const inFlightDialectSetup = setupFakeQuerySdk({
      dialect: undefined,
      getDialectImpl: () => {
        resolveInFlightDialectStarted?.();
        return new Promise<unknown>(() => {});
      },
    });
    const inFlightDialectPromise = executeSpannerSql(
      {...baseIds, query: 'SELECT 1'},
      createMockToolContext(dialectStartedController.signal),
    );
    await inFlightDialectStarted;
    dialectStartedController.abort(inFlightDialectReason);
    await expect(inFlightDialectPromise).rejects.toBe(inFlightDialectReason);
    expect(inFlightDialectSetup.capturedRequests).toHaveLength(0);
    expect(inFlightDialectSetup.closeDatabaseSpy).toHaveBeenCalledOnce();
    expect(inFlightDialectSetup.closeClientSpy).toHaveBeenCalledOnce();

    vi.restoreAllMocks();
    const dialectController = new AbortController();
    const dialectReason = new DOMException('Dialect abort', 'AbortError');
    const dialectSetup = setupFakeQuerySdk({
      dialect: undefined,
      getDialectImpl: async () => {
        dialectController.abort(dialectReason);
        return 'GOOGLE_STANDARD_SQL';
      },
    });
    await expect(
      executeSpannerSql(
        {...baseIds, query: 'SELECT 1'},
        createMockToolContext(dialectController.signal),
      ),
    ).rejects.toBe(dialectReason);
    expect(dialectSetup.capturedRequests).toHaveLength(0);
    expect(dialectSetup.closeDatabaseSpy).toHaveBeenCalledOnce();
    expect(dialectSetup.closeClientSpy).toHaveBeenCalledOnce();

    vi.restoreAllMocks();
    const streamController = new AbortController();
    const streamReason = new DOMException('Stream abort', 'AbortError');
    const mockStream = new MockControllableStream();
    const streamSetup = setupFakeQuerySdk({
      streamFactory: () => {
        queueMicrotask(() => {
          streamController.abort(streamReason);
        });
        return mockStream;
      },
    });
    await expect(
      executeSpannerSql(
        {...baseIds, query: 'SELECT 1'},
        createMockToolContext(streamController.signal),
      ),
    ).rejects.toBe(streamReason);
    expect(mockStream.destroy).toHaveBeenCalledOnce();
    expect(streamSetup.closeDatabaseSpy).toHaveBeenCalledOnce();
    expect(streamSetup.closeClientSpy).toHaveBeenCalledOnce();

    vi.restoreAllMocks();
    const wrappedController = new AbortController();
    const innerAbort = new DOMException('Inner abort', 'AbortError');
    const wrappedError = new Error('SDK wrapped failure', {cause: innerAbort});
    setupFakeQuerySdk({
      dialect: undefined,
      getDialectImpl: async () => {
        wrappedController.abort(new DOMException('Outer', 'AbortError'));
        throw wrappedError;
      },
    });
    await expect(
      executeSpannerSql(
        {...baseIds, query: 'SELECT 1'},
        createMockToolContext(wrappedController.signal),
      ),
    ).rejects.toBe(wrappedError);

    vi.restoreAllMocks();
    const invAbortedController = new AbortController();
    const invAbortedError = Object.assign(new Error('Invocation aborted'), {
      name: 'InvocationAbortedError',
    });
    setupFakeQuerySdk({
      dialect: undefined,
      getDialectImpl: async () => {
        invAbortedController.abort('caller reason');
        throw invAbortedError;
      },
    });
    await expect(
      executeSpannerSql(
        {...baseIds, query: 'SELECT 1'},
        createMockToolContext(invAbortedController.signal),
      ),
    ).rejects.toBe(invAbortedError);

    vi.restoreAllMocks();
    const cyclicController = new AbortController();
    const cyclicError = new Error('cyclic non-cancel error');
    cyclicError.cause = cyclicError;
    setupFakeQuerySdk({
      dialect: undefined,
      getDialectImpl: async () => {
        cyclicController.abort(new DOMException('Cancelled', 'AbortError'));
        throw cyclicError;
      },
    });
    const nonCancelRes = await executeSpannerSql(
      {...baseIds, query: 'SELECT 1'},
      createMockToolContext(cyclicController.signal),
    );
    expect(nonCancelRes).toEqual({
      status: 'ERROR',
      error_details: 'cyclic non-cancel error',
    });
  });

  it('returns ERROR without loading @google-cloud/spanner for invalid project_id, instance_id, and database_id', async () => {
    const {sdkLoaderSpy} = setupFakeQuerySdk({rows: [[1]]});

    const badProjectRes = await executeSpannerSql({
      project_id: '../evil',
      instance_id: 'test-instance',
      database_id: 'test-database',
      query: 'SELECT 1',
      credentials: mockCredentials,
    });
    expect(badProjectRes).toEqual({
      status: 'ERROR',
      error_details: expect.stringContaining('Invalid projectId'),
    });

    const badInstanceRes = await executeSpannerSql({
      project_id: 'test-gcp-project',
      instance_id: 'projects/p/instances/i',
      database_id: 'test-database',
      query: 'SELECT 1',
      credentials: mockCredentials,
    });
    expect(badInstanceRes).toEqual({
      status: 'ERROR',
      error_details: expect.stringContaining('Invalid instanceId'),
    });

    const badDatabaseRes = await executeSpannerSql({
      project_id: 'test-gcp-project',
      instance_id: 'test-instance',
      database_id: 'db.dot',
      query: 'SELECT 1',
      credentials: mockCredentials,
    });
    expect(badDatabaseRes).toEqual({
      status: 'ERROR',
      error_details: expect.stringContaining('Invalid databaseId'),
    });

    const emptyDatabaseRes = await executeSpannerSql({
      project_id: 'test-gcp-project',
      instance_id: 'test-instance',
      database_id: '',
      query: 'SELECT 1',
      credentials: mockCredentials,
    });
    expect(emptyDatabaseRes).toEqual({
      status: 'ERROR',
      error_details: 'databaseId must be a non-empty string.',
    });

    expect(sdkLoaderSpy).not.toHaveBeenCalled();
  });

  it('rethrows pre-aborted AbortSignal even when resource IDs are invalid', async () => {
    const {sdkLoaderSpy} = setupFakeQuerySdk({rows: [[1]]});
    const controller = new AbortController();
    const abortReason = new DOMException('Cancelled early', 'AbortError');
    controller.abort(abortReason);

    await expect(
      executeSpannerSql(
        {
          project_id: '../evil',
          instance_id: '../bad',
          database_id: '../bad',
          query: 'SELECT 1',
          credentials: mockCredentials,
        },
        createMockToolContext(controller.signal),
      ),
    ).rejects.toBe(abortReason);
    expect(sdkLoaderSpy).not.toHaveBeenCalled();
  });
});
