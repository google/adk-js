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
  getSpannerClient,
  getTableSchema,
  getTableSchemaParameters,
  listNamedSchemas,
  listNamedSchemasParameters,
  listTableIndexColumns,
  listTableIndexColumnsParameters,
  listTableIndexes,
  listTableIndexesParameters,
  listTableNames,
  listTableNamesParameters,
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
    id: 'session-spanner-metadata',
    appName: 'spannerMetadataApp',
    userId: 'spannerUser',
  });
  const agent = new LlmAgent({
    name: 'spannerMetadataAgent',
    model: 'gemini-flash-latest',
  });
  const invocationContext = new InvocationContext({
    invocationId: 'inv-spanner-metadata',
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

function createStreamFromRows(rows: unknown[]): PassThrough {
  const stream = new PassThrough({objectMode: true});
  queueMicrotask(() => {
    for (const row of rows) {
      stream.push(row);
    }
    stream.end();
  });
  return stream;
}

interface CapturedSpannerQuery {
  sql: string;
  params?: Record<string, unknown>;
  types?: Record<string, string>;
}

interface FakeMetadataSdkOptions {
  dialect?: unknown;
  getDialectImpl?: () => Promise<unknown>;
  queryQueues?: Array<unknown[]>;
  onQuery?: (request: CapturedSpannerQuery) => void;
  onSnapshot?: () => void;
  throwOnInstance?: unknown;
  customStreamFactory?: () => EventEmitter;
}

function setupFakeSpannerSdk(options: FakeMetadataSdkOptions = {}) {
  const capturedQueries: CapturedSpannerQuery[] = [];
  const capturedProjectIds: Array<string | undefined> = [];
  const getSnapshotSpy = vi.fn(async () => {
    options.onSnapshot?.();
    return [snapshot];
  });
  const closeDatabaseSpy = vi.fn(async () => {});
  const closeClientSpy = vi.fn(async () => {});
  const endSnapshotSpy = vi.fn(async () => {});

  let queryIndex = 0;
  const runStream = (request: CapturedSpannerQuery) => {
    capturedQueries.push(request);
    options.onQuery?.(request);
    if (options.customStreamFactory) {
      return options.customStreamFactory();
    }
    const rows = options.queryQueues?.[queryIndex] ?? [];
    queryIndex += 1;
    return createStreamFromRows(rows);
  };

  const snapshot = {
    runStream,
    end: endSnapshotSpy,
  };

  const database = {
    databaseDialect:
      'dialect' in options ? options.dialect : 'GOOGLE_STANDARD_SQL',
    getDatabaseDialect: options.getDialectImpl,
    getSnapshot: getSnapshotSpy,
    runStream,
    close: closeDatabaseSpy,
  };

  const fakeModule = {
    Spanner: class {
      instance() {
        if (options.throwOnInstance !== undefined) {
          throw options.throwOnInstance;
        }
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
    capturedQueries,
    capturedProjectIds,
    sdkLoaderSpy,
    getSnapshotSpy,
    closeDatabaseSpy,
    closeClientSpy,
    endSnapshotSpy,
  };
}

describe('Spanner metadata tools', () => {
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

  it('validates Zod parameter schemas including optional named_schema', () => {
    expect(listTableNamesParameters.parse(baseIds)).toEqual(baseIds);
    expect(
      listTableNamesParameters.parse({
        ...baseIds,
        named_schema: 'customSchema',
      }),
    ).toEqual({...baseIds, named_schema: 'customSchema'});
    expect(() => listTableNamesParameters.parse({project_id: 'p'})).toThrow();

    expect(
      getTableSchemaParameters.parse({
        ...baseIds,
        table_name: 'Singers',
      }),
    ).toEqual({...baseIds, table_name: 'Singers'});
    expect(
      listTableIndexesParameters.parse({
        ...baseIds,
        table_id: 'Singers',
      }),
    ).toEqual({...baseIds, table_id: 'Singers'});
    expect(
      listTableIndexColumnsParameters.parse({
        ...baseIds,
        table_id: 'Singers',
      }),
    ).toEqual({...baseIds, table_id: 'Singers'});
    expect(listNamedSchemasParameters.parse(baseIds)).toEqual(baseIds);
  });

  it('lists committed tables in GoogleSQL with default empty schema and explicit named_schema', async () => {
    const {capturedQueries, closeDatabaseSpy, closeClientSpy, endSnapshotSpy} =
      setupFakeSpannerSdk({
        dialect: 'GOOGLE_STANDARD_SQL',
        queryQueues: [[['Singers'], ['Albums']]],
      });

    const result = await listTableNames({
      ...baseIds,
      credentials: mockCredentials,
    });

    expect(result).toEqual({status: 'SUCCESS', results: ['Singers', 'Albums']});
    expect(capturedQueries).toHaveLength(1);
    const queryReq = capturedQueries[0];
    expect(queryReq?.sql).toContain("SPANNER_STATE = 'COMMITTED'");
    expect(queryReq?.sql).toContain("TABLE_CATALOG = ''");
    expect(queryReq?.sql).toContain('TABLE_SCHEMA = @named_schema');
    expect(queryReq?.params).toEqual({named_schema: ''});
    expect(queryReq?.types).toEqual({named_schema: 'string'});
    expect(endSnapshotSpy).toHaveBeenCalledOnce();
    expect(closeDatabaseSpy).toHaveBeenCalledOnce();
    expect(closeClientSpy).toHaveBeenCalledOnce();

    vi.restoreAllMocks();
    const explicitSetup = setupFakeSpannerSdk({
      dialect: 'GOOGLE_STANDARD_SQL',
      queryQueues: [[['Orders']]],
    });
    const explicitResult = await listTableNames({
      ...baseIds,
      named_schema: 'analytics',
      credentials: mockCredentials,
    });
    expect(explicitResult).toEqual({status: 'SUCCESS', results: ['Orders']});
    expect(explicitSetup.capturedQueries[0]?.params).toEqual({
      named_schema: 'analytics',
    });
  });

  it('lists committed tables in PostgreSQL with default public schema and explicit named_schema', async () => {
    const pgDefaultSetup = setupFakeSpannerSdk({
      dialect: 'POSTGRESQL',
      queryQueues: [[{table_name: 'users'}, {table_name: 'invoices'}]],
    });

    const defaultResult = await listTableNames({
      ...baseIds,
      credentials: mockCredentials,
    });

    expect(defaultResult).toEqual({
      status: 'SUCCESS',
      results: ['users', 'invoices'],
    });
    const pgReq = pgDefaultSetup.capturedQueries[0];
    expect(pgReq?.sql).toContain('information_schema.tables');
    expect(pgReq?.sql).toContain("spanner_state = 'COMMITTED'");
    expect(pgReq?.sql).toContain('table_schema = $1');
    expect(pgReq?.params).toEqual({p1: 'public'});
    expect(pgReq?.types).toEqual({p1: 'string'});

    vi.restoreAllMocks();
    const pgNamedSetup = setupFakeSpannerSdk({
      dialect: 'POSTGRESQL',
      queryQueues: [[{table_name: 'metrics'}]],
    });
    const namedResult = await listTableNames({
      ...baseIds,
      named_schema: 'reporting',
      credentials: mockCredentials,
    });
    expect(namedResult).toEqual({status: 'SUCCESS', results: ['metrics']});
    expect(pgNamedSetup.capturedQueries[0]?.params).toEqual({p1: 'reporting'});
  });

  it('closes client after SDK error and formats plain-object, string, cyclic, and BigInt errors', async () => {
    const plainSetup = setupFakeSpannerSdk({
      throwOnInstance: {code: 7, details: 'PERMISSION_DENIED'},
    });
    const plainRes = await listTableNames({
      ...baseIds,
      credentials: mockCredentials,
    });
    expect(plainRes).toEqual({
      status: 'ERROR',
      error_details: '{"code":7,"details":"PERMISSION_DENIED"}',
    });
    expect(plainSetup.closeClientSpy).toHaveBeenCalledOnce();

    vi.restoreAllMocks();
    const stringSetup = setupFakeSpannerSdk({
      throwOnInstance: 'string error message',
    });
    expect(
      await listTableNames({...baseIds, credentials: mockCredentials}),
    ).toEqual({
      status: 'ERROR',
      error_details: 'string error message',
    });
    expect(stringSetup.closeClientSpy).toHaveBeenCalledOnce();

    vi.restoreAllMocks();
    const cyclicErr: {code: number; cycle?: unknown} = {code: 500};
    cyclicErr.cycle = cyclicErr;
    setupFakeSpannerSdk({throwOnInstance: cyclicErr});
    const cyclicRes = await listTableNames({
      ...baseIds,
      credentials: mockCredentials,
    });
    expect(cyclicRes.status).toBe('ERROR');
    if (cyclicRes.status === 'ERROR') {
      expect(cyclicRes.error_details).not.toBe('[object Object]');
      expect(cyclicRes.error_details).toContain('code: 500');
    }

    vi.restoreAllMocks();
    setupFakeSpannerSdk({throwOnInstance: {id: BigInt(42)}});
    const bigIntObjRes = await listTableNames({
      ...baseIds,
      credentials: mockCredentials,
    });
    expect(bigIntObjRes.status).toBe('ERROR');
    if (bigIntObjRes.status === 'ERROR') {
      expect(bigIntObjRes.error_details).not.toBe('[object Object]');
      expect(bigIntObjRes.error_details).toContain('42n');
    }
  });

  it('retrieves table schema and metadata in a single snapshot with KEY_COLUMN_USAGE arrays and safe property assignment', async () => {
    const {getSnapshotSpy, endSnapshotSpy, closeDatabaseSpy, closeClientSpy} =
      setupFakeSpannerSdk({
        dialect: 'GOOGLE_STANDARD_SQL',
        queryQueues: [
          [
            ['col1', '', 'STRING(MAX)', 1, null, 'NO', 'NEVER', null, null],
            ['constructor', '', 'INT64', 2, null, 'NO', 'NEVER', null, null],
          ],
          [
            ['col1', 'PK_TestTable', 1, null],
            ['col1', 'FK_OtherTable', 1, 1],
          ],
          [
            [
              '',
              'test-table',
              'BASE TABLE',
              null,
              null,
              'COMMITTED',
              null,
              'OLDER_THAN(CreatedAt, INTERVAL 1 DAY)',
            ],
          ],
        ],
      });

    const result = await getTableSchema({
      ...baseIds,
      table_name: 'test-table',
      credentials: mockCredentials,
    });

    expect(getSnapshotSpy).toHaveBeenCalledOnce();
    expect(endSnapshotSpy).toHaveBeenCalledOnce();
    expect(closeDatabaseSpy).toHaveBeenCalledOnce();
    expect(closeClientSpy).toHaveBeenCalledOnce();
    expect(result.status).toBe('SUCCESS');
    if (result.status === 'SUCCESS' && typeof result.results !== 'string') {
      const data = result.results;
      expect(data.schema['col1']?.SPANNER_TYPE).toBe('STRING(MAX)');
      expect(data.schema['col1']?.KEY_COLUMN_USAGE).toEqual([
        {
          CONSTRAINT_NAME: 'PK_TestTable',
          ORDINAL_POSITION: 1,
          POSITION_IN_UNIQUE_CONSTRAINT: null,
        },
        {
          CONSTRAINT_NAME: 'FK_OtherTable',
          ORDINAL_POSITION: 1,
          POSITION_IN_UNIQUE_CONSTRAINT: 1,
        },
      ]);
      expect(Object.hasOwn(data.schema, 'constructor')).toBe(true);
      expect(data.schema['constructor']?.SPANNER_TYPE).toBe('INT64');
      expect(data.metadata[0]?.TABLE_NAME).toBe('test-table');
      expect(data.metadata[0]?.ROW_DELETION_POLICY_EXPRESSION).toBe(
        'OLDER_THAN(CreatedAt, INTERVAL 1 DAY)',
      );
    }
  });

  it('stringifies getTableSchema results containing circular references or BigInt via util.inspect', async () => {
    const circularVal: unknown[] = [];
    circularVal.push(circularVal);
    setupFakeSpannerSdk({
      dialect: 'GOOGLE_STANDARD_SQL',
      queryQueues: [
        [
          [
            'col1',
            '',
            'STRING(MAX)',
            BigInt(1),
            circularVal,
            'NO',
            'NEVER',
            null,
            null,
          ],
        ],
        [],
        [],
      ],
    });

    const result = await getTableSchema({
      ...baseIds,
      table_name: 'test-table',
      credentials: mockCredentials,
    });

    expect(result.status).toBe('SUCCESS');
    if (result.status === 'SUCCESS') {
      expect(typeof result.results).toBe('string');
      expect(result.results).toContain('[Circular');
    }
  });

  it('lists table indexes and stringifies circular or BigInt rows', async () => {
    const circularVal: unknown[] = [];
    circularVal.push(circularVal);
    setupFakeSpannerSdk({
      dialect: 'GOOGLE_STANDARD_SQL',
      queryQueues: [
        [
          ['PRIMARY_KEY', '', 'PRIMARY_KEY', '', true, false, null],
          ['IDX_NullableParent', '', 'INDEX', null, false, false, 'READ_WRITE'],
          [circularVal, '', 'INDEX', 'Singers', false, false, 'READ_WRITE'],
          [BigInt(99), '', 'INDEX', 'Singers', false, true, 'READ_WRITE'],
        ],
      ],
    });

    const result = await listTableIndexes({
      ...baseIds,
      table_id: 'Singers',
      credentials: mockCredentials,
    });

    expect(result.status).toBe('SUCCESS');
    if (result.status === 'SUCCESS') {
      expect(result.results).toHaveLength(4);
      expect(result.results[0]).toEqual({
        INDEX_NAME: 'PRIMARY_KEY',
        TABLE_SCHEMA: '',
        INDEX_TYPE: 'PRIMARY_KEY',
        PARENT_TABLE_NAME: '',
        IS_UNIQUE: true,
        IS_NULL_FILTERED: false,
        INDEX_STATE: null,
      });
      expect(result.results[1]).toEqual({
        INDEX_NAME: 'IDX_NullableParent',
        TABLE_SCHEMA: '',
        INDEX_TYPE: 'INDEX',
        PARENT_TABLE_NAME: null,
        IS_UNIQUE: false,
        IS_NULL_FILTERED: false,
        INDEX_STATE: 'READ_WRITE',
      });
      expect(typeof result.results[2]).toBe('string');
      expect(result.results[2]).toContain('[Circular');
      expect(typeof result.results[3]).toBe('string');
      expect(result.results[3]).toContain('99n');
    }
  });

  it('lists table index columns and stringifies circular or BigInt rows', async () => {
    const circularVal: unknown[] = [];
    circularVal.push(circularVal);
    setupFakeSpannerSdk({
      dialect: 'GOOGLE_STANDARD_SQL',
      queryQueues: [
        [
          ['PRIMARY_KEY', '', 'SingerId', 1, 'NO', 'INT64'],
          [circularVal, '', 'LastName', 2, 'YES', 'STRING(MAX)'],
        ],
      ],
    });

    const result = await listTableIndexColumns({
      ...baseIds,
      table_id: 'Singers',
      credentials: mockCredentials,
    });

    expect(result.status).toBe('SUCCESS');
    if (result.status === 'SUCCESS') {
      expect(result.results).toHaveLength(2);
      expect(result.results[0]).toEqual({
        INDEX_NAME: 'PRIMARY_KEY',
        TABLE_SCHEMA: '',
        COLUMN_NAME: 'SingerId',
        ORDINAL_POSITION: 1,
        IS_NULLABLE: 'NO',
        SPANNER_TYPE: 'INT64',
      });
      expect(typeof result.results[1]).toBe('string');
    }
  });

  it('lists named schemas', async () => {
    setupFakeSpannerSdk({
      dialect: 'GOOGLE_STANDARD_SQL',
      queryQueues: [[['schemaOne'], ['schemaTwo']]],
    });

    const result = await listNamedSchemas({
      ...baseIds,
      credentials: mockCredentials,
    });

    expect(result).toEqual({
      status: 'SUCCESS',
      results: ['schemaOne', 'schemaTwo'],
    });
  });

  it.each([
    {
      name: 'getTableSchema',
      call: (projectId?: string) =>
        getTableSchema({
          project_id: projectId,
          instance_id: 'inst',
          database_id: 'db',
          table_name: 'Singers',
        }),
    },
    {
      name: 'listTableIndexes',
      call: (projectId?: string) =>
        listTableIndexes({
          project_id: projectId,
          instance_id: 'inst',
          database_id: 'db',
          table_id: 'Singers',
        }),
    },
    {
      name: 'listTableIndexColumns',
      call: (projectId?: string) =>
        listTableIndexColumns({
          project_id: projectId,
          instance_id: 'inst',
          database_id: 'db',
          table_id: 'Singers',
        }),
    },
    {
      name: 'listNamedSchemas',
      call: (projectId?: string) =>
        listNamedSchemas({
          project_id: projectId,
          instance_id: 'inst',
          database_id: 'db',
        }),
    },
  ])(
    'rejects PostgreSQL dialect and falls back to GOOGLE_CLOUD_PROJECT in $name',
    async ({call}) => {
      vi.stubEnv('GOOGLE_CLOUD_PROJECT', 'env-spanner-project');
      const setup = setupFakeSpannerSdk({dialect: 'POSTGRESQL'});

      const pgResult = await call(undefined);
      expect(pgResult).toEqual({
        status: 'ERROR',
        error_details: 'PostgreSQL dialect is not supported.',
      });
      expect(setup.capturedProjectIds).toEqual(['env-spanner-project']);
      expect(setup.getSnapshotSpy).not.toHaveBeenCalled();
      expect(setup.closeDatabaseSpy).toHaveBeenCalledOnce();
      expect(setup.closeClientSpy).toHaveBeenCalledOnce();

      vi.restoreAllMocks();
      const emptyProjectSetup = setupFakeSpannerSdk({dialect: 'POSTGRESQL'});
      await call('');
      expect(emptyProjectSetup.capturedProjectIds).toEqual([
        'env-spanner-project',
      ]);
    },
  );

  describe.each([
    {
      toolName: 'listTableNames',
      invoke: (ctx?: Context, argsCtx?: Context) =>
        listTableNames(
          {
            ...baseIds,
            credentials: mockCredentials,
            toolContext: argsCtx,
          },
          ctx,
        ),
    },
    {
      toolName: 'getTableSchema',
      invoke: (ctx?: Context, argsCtx?: Context) =>
        getTableSchema(
          {
            ...baseIds,
            table_name: 'Singers',
            credentials: mockCredentials,
            toolContext: argsCtx,
          },
          ctx,
        ),
    },
    {
      toolName: 'listTableIndexes',
      invoke: (ctx?: Context, argsCtx?: Context) =>
        listTableIndexes(
          {
            ...baseIds,
            table_id: 'Singers',
            credentials: mockCredentials,
            toolContext: argsCtx,
          },
          ctx,
        ),
    },
    {
      toolName: 'listTableIndexColumns',
      invoke: (ctx?: Context, argsCtx?: Context) =>
        listTableIndexColumns(
          {
            ...baseIds,
            table_id: 'Singers',
            credentials: mockCredentials,
            toolContext: argsCtx,
          },
          ctx,
        ),
    },
    {
      toolName: 'listNamedSchemas',
      invoke: (ctx?: Context, argsCtx?: Context) =>
        listNamedSchemas(
          {
            ...baseIds,
            credentials: mockCredentials,
            toolContext: argsCtx,
          },
          ctx,
        ),
    },
  ])('AbortSignal handling for $toolName', ({invoke}) => {
    it('rethrows pre-aborted toolContext and args.toolContext signals without opening a client', async () => {
      const withDatabaseSpy = vi.spyOn(SpannerClient.prototype, 'withDatabase');

      const toolCtxController = new AbortController();
      const toolCtxReason = new DOMException(
        'Aborted via arg ctx',
        'AbortError',
      );
      toolCtxController.abort(toolCtxReason);
      await expect(
        invoke(createMockToolContext(toolCtxController.signal)),
      ).rejects.toBe(toolCtxReason);

      const argsCtxController = new AbortController();
      const argsCtxReason = new DOMException(
        'Aborted via args.toolContext',
        'AbortError',
      );
      argsCtxController.abort(argsCtxReason);
      await expect(
        invoke(undefined, createMockToolContext(argsCtxController.signal)),
      ).rejects.toBe(argsCtxReason);

      expect(withDatabaseSpy).not.toHaveBeenCalled();
    });

    it('unblocks immediately when aborted while getDatabaseDialect is in flight', async () => {
      const controller = new AbortController();
      const abortReason = new DOMException(
        'Aborted during dialect RPC',
        'AbortError',
      );
      let resolveDialectStarted: (() => void) | undefined;
      const dialectStarted = new Promise<void>((resolve) => {
        resolveDialectStarted = resolve;
      });
      const {getSnapshotSpy, closeDatabaseSpy, closeClientSpy} =
        setupFakeSpannerSdk({
          dialect: undefined,
          getDialectImpl: () => {
            resolveDialectStarted?.();
            return new Promise<unknown>(() => {});
          },
        });

      const pendingCall = invoke(createMockToolContext(controller.signal));
      await dialectStarted;
      controller.abort(abortReason);

      await expect(pendingCall).rejects.toBe(abortReason);
      expect(getSnapshotSpy).not.toHaveBeenCalled();
      expect(closeDatabaseSpy).toHaveBeenCalledOnce();
      expect(closeClientSpy).toHaveBeenCalledOnce();
    });

    it('rethrows post-getDialect abort without acquiring a snapshot', async () => {
      const controller = new AbortController();
      const abortReason = new DOMException('Aborted in dialect', 'AbortError');
      const {getSnapshotSpy, closeDatabaseSpy, closeClientSpy} =
        setupFakeSpannerSdk({
          dialect: undefined,
          getDialectImpl: async () => {
            controller.abort(abortReason);
            return 'GOOGLE_STANDARD_SQL';
          },
        });

      await expect(
        invoke(createMockToolContext(controller.signal)),
      ).rejects.toBe(abortReason);
      expect(getSnapshotSpy).not.toHaveBeenCalled();
      expect(closeDatabaseSpy).toHaveBeenCalledOnce();
      expect(closeClientSpy).toHaveBeenCalledOnce();
    });

    it('destroys active stream and rethrows on mid-stream abort', async () => {
      const controller = new AbortController();
      const abortReason = new DOMException('Aborted mid-stream', 'AbortError');
      const stream = new MockControllableStream();
      const {closeDatabaseSpy, closeClientSpy} = setupFakeSpannerSdk({
        dialect: 'GOOGLE_STANDARD_SQL',
        customStreamFactory: () => {
          queueMicrotask(() => {
            controller.abort(abortReason);
          });
          return stream;
        },
      });

      await expect(
        invoke(createMockToolContext(controller.signal)),
      ).rejects.toBe(abortReason);
      expect(stream.destroy).toHaveBeenCalledOnce();
      expect(closeDatabaseSpy).toHaveBeenCalledOnce();
      expect(closeClientSpy).toHaveBeenCalledOnce();
    });

    it('returns ERROR for non-cancellation failures even after abort', async () => {
      const controller = new AbortController();
      const unrelatedError = new Error('unrelated query failure');
      setupFakeSpannerSdk({
        dialect: undefined,
        getDialectImpl: async () => {
          controller.abort(new DOMException('Cancelled', 'AbortError'));
          throw unrelatedError;
        },
      });

      const result = await invoke(createMockToolContext(controller.signal));
      expect(result).toEqual({
        status: 'ERROR',
        error_details: 'unrelated query failure',
      });
    });
  });

  describe.each([
    {
      toolName: 'listTableNames',
      invoke: (
        ids: {
          project_id?: string;
          instance_id: string;
          database_id: string;
        },
        ctx?: Context,
      ) => listTableNames({...ids, credentials: mockCredentials}, ctx),
    },
    {
      toolName: 'getTableSchema',
      invoke: (
        ids: {
          project_id?: string;
          instance_id: string;
          database_id: string;
        },
        ctx?: Context,
      ) =>
        getTableSchema(
          {...ids, table_name: 'Singers', credentials: mockCredentials},
          ctx,
        ),
    },
    {
      toolName: 'listTableIndexes',
      invoke: (
        ids: {
          project_id?: string;
          instance_id: string;
          database_id: string;
        },
        ctx?: Context,
      ) =>
        listTableIndexes(
          {...ids, table_id: 'Singers', credentials: mockCredentials},
          ctx,
        ),
    },
    {
      toolName: 'listTableIndexColumns',
      invoke: (
        ids: {
          project_id?: string;
          instance_id: string;
          database_id: string;
        },
        ctx?: Context,
      ) =>
        listTableIndexColumns(
          {...ids, table_id: 'Singers', credentials: mockCredentials},
          ctx,
        ),
    },
    {
      toolName: 'listNamedSchemas',
      invoke: (
        ids: {
          project_id?: string;
          instance_id: string;
          database_id: string;
        },
        ctx?: Context,
      ) => listNamedSchemas({...ids, credentials: mockCredentials}, ctx),
    },
  ])('GCP resource ID validation for $toolName', ({invoke}) => {
    it('returns ERROR without loading @google-cloud/spanner for invalid project_id, instance_id, and database_id', async () => {
      const {sdkLoaderSpy} = setupFakeSpannerSdk();

      const badProjectRes = await invoke({
        project_id: '../evil',
        instance_id: 'test-instance',
        database_id: 'test-database',
      });
      expect(badProjectRes).toEqual({
        status: 'ERROR',
        error_details: expect.stringContaining('Invalid projectId'),
      });

      const badInstanceRes = await invoke({
        project_id: 'test-gcp-project',
        instance_id: 'projects/p/instances/i',
        database_id: 'test-database',
      });
      expect(badInstanceRes).toEqual({
        status: 'ERROR',
        error_details: expect.stringContaining('Invalid instanceId'),
      });

      const badDatabaseRes = await invoke({
        project_id: 'test-gcp-project',
        instance_id: 'test-instance',
        database_id: 'db.dot',
      });
      expect(badDatabaseRes).toEqual({
        status: 'ERROR',
        error_details: expect.stringContaining('Invalid databaseId'),
      });

      const emptyDatabaseRes = await invoke({
        project_id: 'test-gcp-project',
        instance_id: 'test-instance',
        database_id: '',
      });
      expect(emptyDatabaseRes).toEqual({
        status: 'ERROR',
        error_details: 'databaseId must be a non-empty string.',
      });

      expect(sdkLoaderSpy).not.toHaveBeenCalled();
    });

    it('rethrows pre-aborted AbortSignal even when resource IDs are invalid', async () => {
      const {sdkLoaderSpy} = setupFakeSpannerSdk();
      const controller = new AbortController();
      const abortReason = new DOMException('Cancelled early', 'AbortError');
      controller.abort(abortReason);

      await expect(
        invoke(
          {
            project_id: '../evil',
            instance_id: '../bad',
            database_id: '../bad',
          },
          createMockToolContext(controller.signal),
        ),
      ).rejects.toBe(abortReason);
      expect(sdkLoaderSpy).not.toHaveBeenCalled();
    });
  });
});
