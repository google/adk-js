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
  logger,
} from '@google/adk';
import {
  BigtableToolSettings,
  executeBigtableSql,
} from '@google/adk-integrations';
import {EventEmitter} from 'node:events';
import {PassThrough} from 'node:stream';
import {afterEach, describe, expect, it, vi} from 'vitest';
import {
  executeBigtableSqlParameters,
  getExecuteBigtableSqlDescription,
} from '../../src/bigtable/query_tool.js';

import {
  BigtableDataClient,
  type GetBigtableClientOptions,
  type InternalGetBigtableClientOptions,
  getBigtableDataClient,
} from '../../src/bigtable/client.js';

const realExecuteQuery = BigtableDataClient.prototype.executeQuery;
const realDataClose = BigtableDataClient.prototype.close;

class ControllableStream extends EventEmitter {
  destroy = vi.fn();
  pause = vi.fn();
}

function createMockToolContext(abortSignal?: AbortSignal): Context {
  const session = createSession({
    id: 'session-bigtable-query',
    appName: 'bigtableQueryApp',
    userId: 'bigtableUser',
  });
  const agent = new LlmAgent({
    name: 'bigtableQueryAgent',
    model: 'gemini-flash-latest',
  });
  const invocationContext = new InvocationContext({
    invocationId: 'inv-bigtable-query',
    agent,
    session,
    pluginManager: new PluginManager(),
    abortSignal,
  });
  return new Context({invocationContext, functionCallId: 'fc-1'});
}

function createDataClientWithSdk(
  options: GetBigtableClientOptions,
  sdkLoader: () => Promise<unknown>,
): BigtableDataClient {
  const internalOptions: InternalGetBigtableClientOptions = {
    ...options,
    sdkLoader,
  };
  return getBigtableDataClient(internalOptions);
}

interface FakeQuerySdkOptions {
  rows?: unknown[];
  streamFactory?: () => EventEmitter;
  prepareImpl?: (opts: {query: string}) => Promise<[unknown]>;
  streamError?: Error;
  closeImpl?: () => Promise<void>;
}

function setupFakeQuerySdk(options: FakeQuerySdkOptions) {
  const capturedQueries: Array<{instanceId: string; query: string}> = [];
  const streamDestroySpy = vi.fn();
  const closeSpy = vi.fn(options.closeImpl ?? (async () => {}));

  const fakeModule = {
    Bigtable: class {
      instance(instanceId: string) {
        return {
          prepareStatement: async (opts: {query: string}) => {
            capturedQueries.push({instanceId, query: opts.query});
            if (options.prepareImpl) {
              return options.prepareImpl(opts);
            }
            return [{query: opts.query}];
          },
          createExecuteQueryStream: () => {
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
              if (options.streamError) {
                stream.destroy(options.streamError);
                return;
              }
              for (const row of options.rows ?? []) {
                stream.push(row);
              }
              stream.end();
            });
            return stream;
          },
        };
      }
      close = closeSpy;
    },
  };

  const delegates = new WeakMap<BigtableDataClient, BigtableDataClient>();
  const getDelegate = (client: BigtableDataClient): BigtableDataClient => {
    let delegate = delegates.get(client);
    if (!delegate) {
      delegate = createDataClientWithSdk(
        {
          projectId: client.projectId,
          credentials: client.credentials,
          userAgent: client.userAgent,
        },
        async () => fakeModule,
      );
      delegates.set(client, delegate);
    }
    return delegate;
  };

  vi.spyOn(BigtableDataClient.prototype, 'executeQuery').mockImplementation(
    function (this: BigtableDataClient, opts) {
      return realExecuteQuery.call(getDelegate(this), opts);
    },
  );
  vi.spyOn(BigtableDataClient.prototype, 'close').mockImplementation(function (
    this: BigtableDataClient,
  ) {
    const delegate = delegates.get(this);
    return delegate ? realDataClose.call(delegate) : Promise.resolve();
  });

  return {capturedQueries, streamDestroySpy, closeSpy};
}

describe('executeBigtableSql and getExecuteBigtableSqlDescription', () => {
  const mockCredentials: GoogleOAuthCredentials = {
    token: 'test-token',
    valid: true,
  };
  const baseArgs = {
    project_id: 'my-project',
    instance_id: 'my-instance',
    query: 'SELECT * FROM mytable',
  };

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it('validates executeBigtableSqlParameters schema', () => {
    expect(executeBigtableSqlParameters.parse(baseArgs)).toEqual(baseArgs);
    expect(() =>
      executeBigtableSqlParameters.parse({
        project_id: 'my-project',
        instance_id: 'my-instance',
      }),
    ).toThrow();
  });

  it('executes a basic query, returns row objects, and closes the client', async () => {
    const {capturedQueries, closeSpy} = setupFakeQuerySdk({
      rows: [{fields: {col1: 'val1', col2: 123}}],
    });

    const result = await executeBigtableSql(
      {
        ...baseArgs,
        credentials: mockCredentials,
        settings: new BigtableToolSettings(),
      },
      createMockToolContext(),
    );

    expect(result).toEqual({
      status: 'SUCCESS',
      rows: [{col1: 'val1', col2: 123}],
    });
    expect('result_is_likely_truncated' in result).toBe(false);
    expect(capturedQueries).toEqual([
      {instanceId: 'my-instance', query: 'SELECT * FROM mytable'},
    ]);
    expect(closeSpy).toHaveBeenCalledOnce();
  });

  it('sets result_is_likely_truncated only when rows exceed maxQueryResultRows', async () => {
    const exactSetup = setupFakeQuerySdk({
      rows: [{col1: 'val1'}, {col1: 'val2'}],
    });
    const exactResult = await executeBigtableSql({
      ...baseArgs,
      credentials: mockCredentials,
      settings: new BigtableToolSettings({maxQueryResultRows: 2}),
    });
    expect(exactResult).toEqual({
      status: 'SUCCESS',
      rows: [{col1: 'val1'}, {col1: 'val2'}],
    });
    expect('result_is_likely_truncated' in exactResult).toBe(false);
    expect(exactSetup.closeSpy).toHaveBeenCalledOnce();

    vi.restoreAllMocks();

    const truncatedSetup = setupFakeQuerySdk({
      rows: [{col1: 'val1'}, {col1: 'val2'}],
    });
    const truncatedResult = await executeBigtableSql({
      ...baseArgs,
      credentials: mockCredentials,
      settings: new BigtableToolSettings({maxQueryResultRows: 1}),
    });
    expect(truncatedResult).toEqual({
      status: 'SUCCESS',
      rows: [{col1: 'val1'}],
      result_is_likely_truncated: true,
    });
    expect(truncatedSetup.streamDestroySpy).toHaveBeenCalled();
    expect(truncatedSetup.closeSpy).toHaveBeenCalledOnce();
  });

  it('defaults to 50 rows when settings are omitted and rejects invalid maxQueryResultRows', async () => {
    const fiftyOneRows = Array.from({length: 51}, (_, idx) => ({idx}));
    const {closeSpy} = setupFakeQuerySdk({rows: fiftyOneRows});

    const result = await executeBigtableSql({
      ...baseArgs,
      credentials: mockCredentials,
    });

    expect(result.status).toBe('SUCCESS');
    if (result.status === 'SUCCESS') {
      expect(result.rows).toHaveLength(50);
      expect(result.result_is_likely_truncated).toBe(true);
    }
    expect(closeSpy).toHaveBeenCalledOnce();

    const errorSpy = vi.spyOn(logger, 'error').mockImplementation(() => {});
    const invalidResult = await executeBigtableSql({
      ...baseArgs,
      credentials: mockCredentials,
      settings: {maxQueryResultRows: 0},
    });
    expect(invalidResult).toEqual({
      status: 'ERROR',
      error_details: 'maxQueryResultRows must be a positive integer.',
    });
    expect(errorSpy).toHaveBeenCalledOnce();
  });

  it('normalizes bigint and bytes columns and falls back to util.inspect for circular values', async () => {
    const circular: Record<string, unknown> = {label: 'loop'};
    circular['self'] = circular;

    const {closeSpy} = setupFakeQuerySdk({
      rows: [
        {
          _key: Buffer.from('row-key', 'utf8'),
          count: 42n,
          id: 9007199254740993n,
          ok: 'plain',
          cyclic: circular,
        },
      ],
    });

    const result = await executeBigtableSql({
      ...baseArgs,
      credentials: mockCredentials,
    });

    expect(result.status).toBe('SUCCESS');
    if (result.status === 'SUCCESS') {
      expect(result.rows[0]?.['_key']).toBe(
        Buffer.from('row-key', 'utf8').toString('base64'),
      );
      expect(result.rows[0]?.['count']).toBe(42);
      expect(result.rows[0]?.['id']).toBe('9007199254740993');
      expect(result.rows[0]?.['ok']).toBe('plain');
      expect(typeof result.rows[0]?.['cyclic']).toBe('string');
      expect(result.rows[0]?.['cyclic']).toContain('Circular');
      expect(() => JSON.stringify(result)).not.toThrow();
    }
    expect(closeSpy).toHaveBeenCalledOnce();
  });

  it('returns ERROR payload on query failure and preserves result when client close fails', async () => {
    const errorSpy = vi.spyOn(logger, 'error').mockImplementation(() => {});
    const {closeSpy} = setupFakeQuerySdk({
      prepareImpl: async () => {
        throw new Error('Test error');
      },
      closeImpl: async () => {
        throw new Error('close failed');
      },
    });

    const errorResult = await executeBigtableSql({
      ...baseArgs,
      credentials: mockCredentials,
      settings: new BigtableToolSettings(),
    });

    expect(errorResult).toEqual({
      status: 'ERROR',
      error_details: 'Test error',
    });
    expect(closeSpy).toHaveBeenCalledOnce();
    expect(errorSpy).toHaveBeenCalledWith(
      'Failed to close the Bigtable data client:',
      expect.any(Error),
    );

    vi.restoreAllMocks();
    const successCloseErrorSpy = vi
      .spyOn(logger, 'error')
      .mockImplementation(() => {});
    setupFakeQuerySdk({
      rows: [{col1: 'kept'}],
      closeImpl: async () => {
        throw new Error('close boom');
      },
    });

    const successResult = await executeBigtableSql({
      ...baseArgs,
      credentials: mockCredentials,
    });
    expect(successResult).toEqual({
      status: 'SUCCESS',
      rows: [{col1: 'kept'}],
    });
    expect(successCloseErrorSpy).toHaveBeenCalledWith(
      'Failed to close the Bigtable data client:',
      expect.any(Error),
    );
  });

  it('formats getExecuteBigtableSqlDescription with singular and plural agreement and validates limits', () => {
    const defaultDesc = getExecuteBigtableSqlDescription();
    expect(defaultDesc).toContain("{status: 'SUCCESS', rows}");
    expect(defaultDesc).toContain('At most 50 rows are returned.');
    expect(defaultDesc).toContain('result_is_likely_truncated: true');

    const singularDesc = getExecuteBigtableSqlDescription({
      maxQueryResultRows: 1,
    });
    expect(singularDesc).toContain('At most 1 row is returned.');
    expect(singularDesc).not.toContain('1 rows');

    const customDesc = getExecuteBigtableSqlDescription(
      new BigtableToolSettings({maxQueryResultRows: 25}),
    );
    expect(customDesc).toContain('At most 25 rows are returned.');

    expect(() =>
      getExecuteBigtableSqlDescription({maxQueryResultRows: -5}),
    ).toThrow(RangeError);
  });

  it('propagates pre-aborted and in-flight stream AbortSignal cancellations while closing stream and client', async () => {
    const preController = new AbortController();
    const preReason = new DOMException('Pre-aborted query', 'AbortError');
    preController.abort(preReason);

    await expect(
      executeBigtableSql(baseArgs, createMockToolContext(preController.signal)),
    ).rejects.toBe(preReason);
    await expect(
      executeBigtableSql({
        ...baseArgs,
        toolContext: createMockToolContext(preController.signal),
      }),
    ).rejects.toBe(preReason);

    const streamController = new AbortController();
    const streamReason = new DOMException('Aborted mid-stream', 'AbortError');
    const controllable = new ControllableStream();
    let resolveStreamStarted: (() => void) | undefined;
    const streamStarted = new Promise<void>((resolve) => {
      resolveStreamStarted = resolve;
    });

    const {closeSpy} = setupFakeQuerySdk({
      streamFactory: () => {
        queueMicrotask(() => {
          controllable.emit('data', {col1: 'first'});
          resolveStreamStarted?.();
        });
        return controllable;
      },
    });

    const pending = executeBigtableSql(
      baseArgs,
      createMockToolContext(streamController.signal),
    );
    await streamStarted;
    streamController.abort(streamReason);

    await expect(pending).rejects.toBe(streamReason);
    expect(controllable.destroy).toHaveBeenCalledOnce();
    expect(closeSpy).toHaveBeenCalledOnce();
  });
});
