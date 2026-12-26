/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {Snapshot, Spanner} from '@google-cloud/spanner';
import {
  Context,
  type GoogleOAuthCredentials,
  GoogleTool,
  InvocationContext,
  LlmAgent,
  PluginManager,
  createSession,
} from '@google/adk';
import {
  type EmbedContentsOptions,
  type ExecuteSpannerQueryArgs,
  type ExecuteSpannerQueryResult,
  type ExecuteSpannerQuerySuccessResult,
  SpannerCredentialsConfig,
  type SpannerQueryParameterType,
  SpannerToolSettings,
  embedContents,
  executeSpannerQuery,
} from '@google/adk-integrations';
import {type EmbedContentResponse, GoogleGenAI} from '@google/genai';
import {EventEmitter} from 'node:events';
import {PassThrough} from 'node:stream';
import {afterEach, describe, expect, it, vi} from 'vitest';
import {z} from 'zod';

import {
  type GetSpannerClientOptions,
  type InternalGetSpannerClientOptions,
  SpannerClient,
  getSpannerClient,
} from '../../src/spanner/client.js';
import {embedContentMock, googleGenAiOptionsSpy} from './genai_mock.js';

vi.mock('@google/genai', async (importOriginal) =>
  (await import('./genai_mock.js')).mockGoogleGenAiModule(
    await importOriginal<typeof import('@google/genai')>(),
  ),
);

const realWithDatabase = SpannerClient.prototype.withDatabase;

class MockControllableStream extends EventEmitter {
  destroy = vi.fn();
}

interface CapturedSpannerRequest {
  sql: string;
  params?: Record<string, unknown>;
  types?: Record<string, SpannerQueryParameterType>;
  paramTypes?: Record<string, unknown>;
}

function createMockToolContext(abortSignal?: AbortSignal): Context {
  const session = createSession({
    id: 'session-spanner-utils',
    appName: 'spannerUtilsApp',
    userId: 'spannerUser',
  });
  const agent = new LlmAgent({
    name: 'spannerUtilsAgent',
    model: 'gemini-flash-latest',
  });
  const invocationContext = new InvocationContext({
    invocationId: 'inv-spanner-utils',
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
  const capturedCredentials: unknown[] = [];
  const capturedRequests: CapturedSpannerRequest[] = [];
  const streamDestroySpy = vi.fn();
  const closeDatabaseSpy = vi.fn(async () => {});
  const closeClientSpy = vi.fn(async () => {});

  const database = {
    databaseDialect:
      'dialect' in options ? options.dialect : 'GOOGLE_STANDARD_SQL',
    getDatabaseDialect: options.getDialectImpl,
    runStream: (request: CapturedSpannerRequest) => {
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
      static float = Spanner.float;
      static float32 = Spanner.float32;
      instance() {
        return {
          database: () => database,
        };
      }
      close = closeClientSpy;
    },
  };

  vi.spyOn(SpannerClient.prototype, 'withDatabase').mockImplementation(
    function (this: SpannerClient, target, fn) {
      capturedProjectIds.push(this.projectId);
      capturedCredentials.push(this.credentials);
      const clientWithFakeSdk = createClientWithSdk(
        {
          projectId: this.projectId,
          credentials: this.credentials,
          userAgent: this.userAgent,
        },
        async () => fakeModule,
      );
      return realWithDatabase.call(clientWithFakeSdk, target, fn);
    },
  );

  return {
    capturedProjectIds,
    capturedCredentials,
    capturedRequests,
    streamDestroySpy,
    closeDatabaseSpy,
    closeClientSpy,
  };
}

describe('executeSpannerQuery', () => {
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

  it('executes a template SQL query without params and omits param keys from the SDK request', async () => {
    const {capturedRequests, closeDatabaseSpy, closeClientSpy} =
      setupFakeQuerySdk({
        rows: [[100], [200]],
      });

    const args: ExecuteSpannerQueryArgs = {
      ...baseIds,
      query: 'SELECT count FROM metrics',
      credentials: mockCredentials,
    };
    const result: ExecuteSpannerQueryResult = await executeSpannerQuery(args);
    const expected: ExecuteSpannerQuerySuccessResult = {
      status: 'SUCCESS',
      rows: [[100], [200]],
    };

    expect(result).toEqual(expected);
    expect('result_is_likely_truncated' in result).toBe(false);
    expect(capturedRequests).toEqual([{sql: 'SELECT count FROM metrics'}]);
    expect(closeDatabaseSpy).toHaveBeenCalledOnce();
    expect(closeClientSpy).toHaveBeenCalledOnce();
  });

  it('forwards params and types and encodes float64/float32 scalars and arrays without mutating caller inputs', async () => {
    const {capturedRequests} = setupFakeQuerySdk({
      rows: [['The Hotel', 4.5]],
    });
    const originalCoords64 = [0, 1, 0.5];
    const originalCoords32 = [0, 0.25, -1];
    const originalParams: Record<string, unknown> = {
      locationName: 'Seattle',
      minRating: 4,
      coords64: originalCoords64,
      coords32: originalCoords32,
      nanScore: Number.NaN,
    };
    const paramTypesSpec: Record<string, SpannerQueryParameterType> = {
      locationName: 'string',
      minRating: 'float64',
      coords64: {type: 'array', child: {type: 'float64'}},
      coords32: {type: 'array', child: {type: 'float32'}},
      nanScore: 'float64',
    };

    const result = await executeSpannerQuery({
      ...baseIds,
      query:
        'SELECT name, rating FROM hotels WHERE location_name = @locationName AND rating >= @minRating',
      credentials: mockCredentials,
      params: originalParams,
      types: paramTypesSpec,
    });

    expect(result).toEqual({
      status: 'SUCCESS',
      rows: [['The Hotel', 4.5]],
    });
    expect(originalParams['coords64']).toBe(originalCoords64);
    expect(originalCoords64).toEqual([0, 1, 0.5]);
    expect(originalCoords32).toEqual([0, 0.25, -1]);
    expect(originalParams['minRating']).toBe(4);

    expect(capturedRequests).toHaveLength(1);
    const capturedReq = capturedRequests[0];
    expect(capturedReq).toBeDefined();
    expect(capturedReq?.types).toEqual(paramTypesSpec);
    expect('paramTypes' in (capturedReq ?? {})).toBe(false);

    if (capturedReq !== undefined) {
      const encoded = Snapshot.encodeParams({
        sql: capturedReq.sql,
        params: capturedReq.params,
        types: capturedReq.types,
      });
      expect(encoded.params.fields?.['locationName']).toEqual({
        stringValue: 'Seattle',
      });
      expect(encoded.params.fields?.['minRating']).toEqual({numberValue: 4});
      expect(encoded.params.fields?.['coords64']?.listValue?.values).toEqual([
        {numberValue: 0},
        {numberValue: 1},
        {numberValue: 0.5},
      ]);
      expect(encoded.params.fields?.['coords32']?.listValue?.values).toEqual([
        {numberValue: 0},
        {numberValue: 0.25},
        {numberValue: -1},
      ]);
      expect(encoded.params.fields?.['nanScore']).toEqual({
        stringValue: 'NaN',
      });
      expect(encoded.paramTypes?.['locationName']).toEqual({code: 'STRING'});
      expect(encoded.paramTypes?.['minRating']).toEqual({code: 'FLOAT64'});
      expect(encoded.paramTypes?.['coords64']).toEqual({
        code: 'ARRAY',
        arrayElementType: {code: 'FLOAT64'},
      });
      expect(encoded.paramTypes?.['coords32']).toEqual({
        code: 'ARRAY',
        arrayElementType: {code: 'FLOAT32'},
      });
    }
  });

  it('forwards params alone and alongside raw protobuf paramTypes', async () => {
    const {capturedRequests} = setupFakeQuerySdk({
      rows: [['Park Inn']],
    });

    const paramsOnlyResult = await executeSpannerQuery({
      ...baseIds,
      query: 'SELECT name FROM hotels WHERE city = @city',
      credentials: mockCredentials,
      params: {city: 'Seattle'},
    });

    expect(paramsOnlyResult).toEqual({
      status: 'SUCCESS',
      rows: [['Park Inn']],
    });
    expect(capturedRequests[0]).toEqual({
      sql: 'SELECT name FROM hotels WHERE city = @city',
      params: {city: 'Seattle'},
    });
    expect('types' in (capturedRequests[0] ?? {})).toBe(false);
    expect('paramTypes' in (capturedRequests[0] ?? {})).toBe(false);

    const rawParamTypes = {score: {code: 'FLOAT64'}};
    const preEncodedParams = {fields: {score: {numberValue: 1}}};
    const paramTypesResult = await executeSpannerQuery({
      ...baseIds,
      query: 'SELECT name FROM hotels WHERE score >= @score',
      credentials: mockCredentials,
      params: preEncodedParams,
      paramTypes: rawParamTypes,
    });

    expect(paramTypesResult).toEqual({
      status: 'SUCCESS',
      rows: [['Park Inn']],
    });
    expect(capturedRequests[1]).toEqual({
      sql: 'SELECT name FROM hotels WHERE score >= @score',
      params: preEncodedParams,
      paramTypes: rawParamTypes,
    });
  });

  it('accepts null-prototype objects for params', async () => {
    const {capturedRequests} = setupFakeQuerySdk({rows: [['Grand Hotel']]});
    const nullProtoParams: Record<string, unknown> = Object.assign(
      Object.create(null),
      {city: 'Seattle'},
    );

    const result = await executeSpannerQuery({
      ...baseIds,
      query: 'SELECT name FROM hotels WHERE city = @city',
      credentials: mockCredentials,
      params: nullProtoParams,
    });

    expect(result).toEqual({status: 'SUCCESS', rows: [['Grand Hotel']]});
    expect(capturedRequests[0]?.params).toEqual({city: 'Seattle'});
  });

  it.each([
    {field: 'params', value: ['a', 'b'], label: 'array'},
    {field: 'params', value: 'city=Seattle', label: 'string'},
    {field: 'params', value: 42, label: 'number'},
    {field: 'params', value: true, label: 'boolean'},
    {field: 'params', value: null, label: 'null'},
    {field: 'params', value: new Date('2026-01-01T00:00:00Z'), label: 'Date'},
    {field: 'types', value: ['string'], label: 'array'},
    {field: 'types', value: 'string', label: 'string'},
    {field: 'types', value: null, label: 'null'},
    {field: 'paramTypes', value: ['STRING'], label: 'array'},
    {field: 'paramTypes', value: 123, label: 'number'},
    {field: 'paramTypes', value: null, label: 'null'},
  ])(
    'returns ERROR without opening a client when $field is $label',
    async ({field, value}) => {
      const withDatabaseSpy = vi.spyOn(SpannerClient.prototype, 'withDatabase');
      const args: ExecuteSpannerQueryArgs = {
        ...baseIds,
        query: 'SELECT 1',
        credentials: mockCredentials,
        [field]: value,
      };

      const result = await executeSpannerQuery(args);

      expect(result).toEqual({
        status: 'ERROR',
        error_details: `${field} must be a plain object.`,
      });
      expect(withDatabaseSpy).not.toHaveBeenCalled();
    },
  );

  it('caps streamed rows at default 50 and custom maxExecutedQueryResultRows with early stream destruction', async () => {
    const sixtyRows = Array.from({length: 60}, (_, idx) => [idx]);
    const defaultSetup = setupFakeQuerySdk({rows: sixtyRows});

    const defaultResult = await executeSpannerQuery({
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
    const customResult = await executeSpannerQuery({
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

    vi.restoreAllMocks();
    const optionsSetup = setupFakeQuerySdk({rows: sixtyRows});
    const optionsResult = await executeSpannerQuery({
      ...baseIds,
      query: 'SELECT id FROM bigTable',
      credentials: mockCredentials,
      settings: {maxExecutedQueryResultRows: 2},
    });

    expect(optionsResult).toEqual({
      status: 'SUCCESS',
      rows: [[0], [1]],
      result_is_likely_truncated: true,
    });
    expect(optionsSetup.streamDestroySpy).toHaveBeenCalledOnce();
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

      const result = await executeSpannerQuery({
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

    const result = await executeSpannerQuery({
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

    const result = await executeSpannerQuery({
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
    vi.stubEnv('GOOGLE_CLOUD_PROJECT', 'env-utils-project');
    const omittedSetup = setupFakeQuerySdk({rows: [[1]]});

    const omittedResult = await executeSpannerQuery({
      instance_id: 'inst',
      database_id: 'db',
      query: 'SELECT 1',
    });
    expect(omittedResult).toEqual({status: 'SUCCESS', rows: [[1]]});
    expect(omittedSetup.capturedProjectIds).toEqual(['env-utils-project']);

    vi.restoreAllMocks();
    const emptySetup = setupFakeQuerySdk({rows: [[2]]});
    const emptyResult = await executeSpannerQuery({
      project_id: '',
      instance_id: 'inst',
      database_id: 'db',
      query: 'SELECT 2',
    });
    expect(emptyResult).toEqual({status: 'SUCCESS', rows: [[2]]});
    expect(emptySetup.capturedProjectIds).toEqual(['env-utils-project']);
  });

  it('cleans up database and client when query execution fails', async () => {
    const {closeDatabaseSpy, closeClientSpy} = setupFakeQuerySdk({
      runError: new Error('Syntax error near FROM'),
    });

    const result = await executeSpannerQuery({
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

  it('propagates pre-aborted, post-getDialect, mid-stream, wrapped-cause, and InvocationAbortedError cancellations', async () => {
    const withDatabaseSpy = vi.spyOn(SpannerClient.prototype, 'withDatabase');
    const preController = new AbortController();
    const preReason = new DOMException('Pre-aborted query', 'AbortError');
    preController.abort(preReason);

    await expect(
      executeSpannerQuery(
        {...baseIds, query: 'SELECT 1'},
        createMockToolContext(preController.signal),
      ),
    ).rejects.toBe(preReason);
    await expect(
      executeSpannerQuery({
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
    const inFlightDialectPromise = executeSpannerQuery(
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
      executeSpannerQuery(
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
      executeSpannerQuery(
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
      executeSpannerQuery(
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
    const nonCancelRes = await executeSpannerQuery(
      {...baseIds, query: 'SELECT 1'},
      createMockToolContext(cyclicController.signal),
    );
    expect(nonCancelRes).toEqual({
      status: 'ERROR',
      error_details: 'cyclic non-cancel error',
    });
  });

  it('integrates with a custom GoogleTool to bind validated args as params while injecting credentials and settings', async () => {
    const trustedCreds: GoogleOAuthCredentials = {
      token: 'trusted-custom-tool-token',
      valid: true,
    };
    const {capturedCredentials, capturedRequests} = setupFakeQuerySdk({
      rows: [
        ['The Hotel', 4.5, 'Modern hotel.'],
        ['Park Inn', 4.3, 'Cozy hotel.'],
        ['Lake View', 4.1, 'Scenic hotel.'],
      ],
    });

    const searchHotelsTool = new GoogleTool({
      name: 'searchHotels',
      description: 'Searches hotels in a city using parameterized Spanner SQL.',
      parameters: z.object({
        locationName: z.string().describe('City name for hotel search.'),
      }),
      credentialsConfig: new SpannerCredentialsConfig({
        credentials: trustedCreds,
      }),
      toolSettings: new SpannerToolSettings({maxExecutedQueryResultRows: 2}),
      execute: async ({locationName, credentials, settings}, toolContext) =>
        executeSpannerQuery(
          {
            ...baseIds,
            query:
              'SELECT name, rating, description FROM Hotels WHERE location_name = @locationName',
            params: {locationName},
            types: {locationName: 'string'},
            credentials,
            settings,
          },
          toolContext,
        ),
    });

    const declaration = searchHotelsTool._getDeclaration();
    expect(declaration.parameters?.required).toEqual(['locationName']);
    expect(declaration.parameters?.properties?.['credentials']).toBeUndefined();
    expect(declaration.parameters?.properties?.['settings']).toBeUndefined();

    const result = await searchHotelsTool.runAsync({
      args: {
        locationName: 'Seattle',
        credentials: {token: 'forged-token'},
        settings: {maxExecutedQueryResultRows: 999},
      },
      toolContext: createMockToolContext(),
    });

    expect(capturedCredentials).toEqual([trustedCreds]);
    expect(capturedRequests).toEqual([
      {
        sql: 'SELECT name, rating, description FROM Hotels WHERE location_name = @locationName',
        params: {locationName: 'Seattle'},
        types: {locationName: 'string'},
      },
    ]);
    expect(result).toEqual({
      status: 'SUCCESS',
      rows: [
        ['The Hotel', 4.5, 'Modern hotel.'],
        ['Park Inn', 4.3, 'Cozy hotel.'],
      ],
      result_is_likely_truncated: true,
    });

    const invalidArgResult = await searchHotelsTool.runAsync({
      args: {locationName: 123},
      toolContext: createMockToolContext(),
    });
    expect(invalidArgResult).toEqual({
      status: 'ERROR',
      error_details: expect.stringContaining('locationName'),
    });
    expect(capturedRequests).toHaveLength(1);

    const abortController = new AbortController();
    const abortReason = new DOMException(
      'Aborted custom GoogleTool',
      'AbortError',
    );
    abortController.abort(abortReason);
    await expect(
      searchHotelsTool.runAsync({
        args: {locationName: 'Seattle'},
        toolContext: createMockToolContext(abortController.signal),
      }),
    ).rejects.toBe(abortReason);
  });
});

describe('embedContents', () => {
  const emb = (
    m = 'm',
    contents: string[] = ['h'],
    o: Partial<EmbedContentsOptions> = {},
  ) => embedContents({vertexAiEmbeddingModelName: m, contents, ...o});

  afterEach(() => {
    embedContentMock.mockReset();
    googleGenAiOptionsSpy.mockReset();
    vi.restoreAllMocks();
  });

  it('embeds batch contents via default or injected client', async () => {
    const v1 = [0.1, 0.2];
    embedContentMock.mockResolvedValue({
      embeddings: [{values: v1}, {values: [0.3]}],
    });
    const res = await emb(' m ', ['a', 'b']);
    expect(googleGenAiOptionsSpy).toHaveBeenCalledWith({});
    const call = {model: 'm', contents: ['a', 'b'], config: {}};
    expect(embedContentMock).toHaveBeenCalledWith(call);
    expect(res).toEqual([[0.1, 0.2], [0.3]]);
    expect(res[0]).not.toBe(v1);

    const c = new GoogleGenAI({apiKey: 'k'});
    googleGenAiOptionsSpy.mockClear();
    const spy = vi
      .spyOn(c.models, 'embedContent')
      .mockResolvedValue({embeddings: [{values: [0.5]}]});
    const m = 'projects/p/locations/us/publishers/google/models/m@1';
    const cfg = {outputDimensionality: 1};
    expect(await emb(m, ['x'], {...cfg, genaiClient: c})).toEqual([[0.5]]);
    expect(googleGenAiOptionsSpy).not.toHaveBeenCalled();
    expect(spy).toHaveBeenCalledWith({model: m, contents: ['x'], config: cfg});
  });

  it('validates inputs before short-circuit and wraps failures', async () => {
    expect(await emb('m', [])).toEqual([]);
    await expect(emb(' ', [])).rejects.toThrow('non-empty');
    for (const d of [0, -1, 1.5, NaN, Infinity]) {
      const o = {outputDimensionality: d};
      await expect(emb('m', [], o)).rejects.toThrow(RangeError);
    }
    expect(googleGenAiOptionsSpy).not.toHaveBeenCalled();

    const err = new Error('Quota');
    embedContentMock.mockRejectedValueOnce(err);
    await expect(emb()).rejects.toMatchObject({
      message: 'Failed to embed content: Quota',
      cause: err,
    });
    const bad: Array<[EmbedContentResponse, string]> = [
      [{embeddings: []}, 'Failed to embed content:'],
      [{embeddings: [{values: [0.1, NaN]}]}, 'non-empty numeric vector'],
      [{embeddings: [{values: [0.1]}, {values: [0.2]}]}, 'returned 2'],
    ];
    for (const [r, msg] of bad) {
      embedContentMock.mockResolvedValueOnce(r);
      await expect(emb()).rejects.toThrow(msg);
    }
  });

  it('forwards and propagates AbortSignal cancellations', async () => {
    const err = new DOMException('Aborted', 'AbortError');
    const ab = (abortSignal: AbortSignal) => emb('m', ['h'], {abortSignal});
    const pre = new AbortController();
    pre.abort(err);
    await expect(ab(pre.signal)).rejects.toBe(err);
    expect(googleGenAiOptionsSpy).not.toHaveBeenCalled();

    const ctrl = new AbortController();
    embedContentMock.mockImplementationOnce(() => {
      queueMicrotask(() => ctrl.abort(err));
      return new Promise<EmbedContentResponse>(() => {});
    });
    await expect(ab(ctrl.signal)).rejects.toBe(err);
    expect(embedContentMock).toHaveBeenCalledWith({
      model: 'm',
      contents: ['h'],
      config: {abortSignal: ctrl.signal},
    });
  });
});
