/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {Snapshot} from '@google-cloud/spanner';
import {
  Context,
  type GoogleOAuthCredentials,
  GoogleTool,
  InvocationContext,
  LlmAgent,
  PluginManager,
  createSession,
  zodObjectToSchema,
} from '@google/adk';
import {
  APPROXIMATE_NEAREST_NEIGHBORS,
  type SimilaritySearchArgs,
  type SimilaritySearchDistanceType,
  type SimilaritySearchEmbeddingOptions,
  type SimilaritySearchNearestNeighborsAlgorithm,
  type SimilaritySearchOptions,
  type SimilaritySearchResult,
  type SimilaritySearchSuccessResult,
  type SpannerQueryParameterType,
  SpannerToolSettings,
  similaritySearch,
  vectorStoreSimilaritySearch,
} from '@google/adk-integrations';
import {type EmbedContentResponse, Type} from '@google/genai';
import {EventEmitter} from 'node:events';
import {PassThrough} from 'node:stream';
import {afterEach, describe, expect, it, vi} from 'vitest';

import {
  type GetSpannerClientOptions,
  type InternalGetSpannerClientOptions,
  SpannerClient,
  getSpannerClient,
} from '../../src/spanner/client.js';
import {
  generateSqlForAnn,
  generateSqlForEmbedding,
  generateSqlForKnn,
  parseOptionalIntOption,
  parseOptionalStringOption,
  similaritySearchParameters,
  validateAdditionalFilter,
  validateColumnList,
  validateIdentifier,
  validatePostgresVertexEndpoint,
  validateVertexAiEmbeddingModelName,
  vectorStoreSimilaritySearchParameters,
} from '../../src/spanner/search_tool.js';
import {embedContentMock, googleGenAiOptionsSpy} from './genai_mock.js';

const realWithDatabase = SpannerClient.prototype.withDatabase;

vi.mock('@google/genai', async (importOriginal) =>
  (await import('./genai_mock.js')).mockGoogleGenAiModule(
    await importOriginal<typeof import('@google/genai')>(),
  ),
);

class MockControllableStream extends EventEmitter {
  destroy = vi.fn();
}

function createMockToolContext(abortSignal?: AbortSignal): Context {
  const session = createSession({
    id: 'session-spanner-search',
    appName: 'spannerSearchApp',
    userId: 'spannerUser',
  });
  const agent = new LlmAgent({
    name: 'spannerSearchAgent',
    model: 'gemini-flash-latest',
  });
  const invocationContext = new InvocationContext({
    invocationId: 'inv-spanner-search',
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

function buildExpectedEmbeddingParams(
  paramName: string,
  values: readonly number[],
): Record<string, unknown> {
  return {
    fields: {
      [paramName]: {
        listValue: {
          values: values.map((value) => ({numberValue: value})),
        },
      },
    },
  };
}

interface CapturedSpannerRequest {
  sql: string;
  params?: Record<string, unknown>;
  types?: Record<string, SpannerQueryParameterType>;
}

interface FakeSearchSdkOptions {
  dialect?: unknown;
  getDialectImpl?: () => Promise<unknown>;
  queryQueues?: Array<unknown[]>;
  runStreamFactory?: (
    request: CapturedSpannerRequest,
    queryIndex: number,
  ) => EventEmitter;
  runError?: unknown;
  throwOnClient?: unknown;
}

function setupFakeSearchSdk(options: FakeSearchSdkOptions = {}) {
  const capturedProjectIds: Array<string | undefined> = [];
  const capturedRequests: CapturedSpannerRequest[] = [];
  const getSnapshotSpy = vi.fn(async () => [snapshot]);
  const endSnapshotSpy = vi.fn(async () => {});
  const closeDatabaseSpy = vi.fn(async () => {});
  const closeClientSpy = vi.fn(async () => {});

  let queryIndex = 0;
  const runStream = (request: CapturedSpannerRequest) => {
    const currentIndex = queryIndex;
    queryIndex += 1;
    capturedRequests.push(request);
    if (options.runStreamFactory) {
      return options.runStreamFactory(request, currentIndex);
    }
    const stream = new PassThrough({objectMode: true});
    queueMicrotask(() => {
      if (options.runError !== undefined) {
        stream.destroy(
          options.runError instanceof Error
            ? options.runError
            : new Error(String(options.runError)),
        );
        return;
      }
      const rows = options.queryQueues?.[currentIndex] ?? [];
      for (const row of rows) {
        stream.push(row);
      }
      stream.end();
    });
    return stream;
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
      constructor() {
        if (options.throwOnClient !== undefined) {
          throw options.throwOnClient;
        }
      }
      instance() {
        return {
          database: () => database,
        };
      }
      close = closeClientSpy;
    },
  };

  const sdkLoaderSpy = vi.fn(async () => fakeModule);

  const withDatabaseSpy = vi
    .spyOn(SpannerClient.prototype, 'withDatabase')
    .mockImplementation(function (this: SpannerClient, target, fn) {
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
    });

  return {
    capturedProjectIds,
    capturedRequests,
    sdkLoaderSpy,
    withDatabaseSpy,
    getSnapshotSpy,
    endSnapshotSpy,
    closeDatabaseSpy,
    closeClientSpy,
  };
}

describe('similaritySearch and Spanner search helpers', () => {
  const mockCredentials: GoogleOAuthCredentials = {
    token: 'test-token',
    valid: true,
  };
  const baseIds = {
    project_id: 'test-gcp-project',
    instance_id: 'test-instance',
    database_id: 'test-database',
    table_name: 'testTable',
  };

  afterEach(() => {
    embedContentMock.mockReset();
    googleGenAiOptionsSpy.mockReset();
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it('emits expected Gemini Schema types and enums from similaritySearchParameters', () => {
    const schema = zodObjectToSchema(similaritySearchParameters);

    expect(schema.type).toBe(Type.OBJECT);
    expect(schema.required).toEqual([
      'project_id',
      'instance_id',
      'database_id',
      'table_name',
      'query',
      'embedding_column_to_search',
      'columns',
      'embedding_options',
    ]);
    expect(schema.properties?.['credentials']).toBeUndefined();
    expect(schema.properties?.['settings']).toBeUndefined();
    expect(schema.properties?.['columns']?.type).toBe(Type.ARRAY);
    expect(schema.properties?.['columns']?.items?.type).toBe(Type.STRING);

    const embeddingProps = schema.properties?.['embedding_options']?.properties;
    expect(schema.properties?.['embedding_options']?.type).toBe(Type.OBJECT);
    expect(embeddingProps?.['vertex_ai_embedding_model_name']?.type).toBe(
      Type.STRING,
    );
    expect(
      embeddingProps?.['spanner_googlesql_embedding_model_name']?.type,
    ).toBe(Type.STRING);
    expect(
      embeddingProps?.['spanner_postgresql_vertex_ai_embedding_model_endpoint']
        ?.type,
    ).toBe(Type.STRING);
    expect(embeddingProps?.['output_dimensionality']?.type).toBe(Type.INTEGER);

    const searchProps = schema.properties?.['search_options']?.properties;
    expect(schema.properties?.['search_options']?.type).toBe(Type.OBJECT);
    expect(searchProps?.['top_k']?.type).toBe(Type.INTEGER);
    expect(searchProps?.['num_leaves_to_search']?.type).toBe(Type.INTEGER);
    expect(searchProps?.['distance_type']?.type).toBe(Type.STRING);
    expect(searchProps?.['distance_type']?.enum).toEqual([
      'COSINE',
      'EUCLIDEAN',
      'DOT_PRODUCT',
    ]);
    expect(searchProps?.['nearest_neighbors_algorithm']?.type).toBe(
      Type.STRING,
    );
    expect(searchProps?.['nearest_neighbors_algorithm']?.enum).toEqual([
      'EXACT_NEAREST_NEIGHBORS',
      'APPROXIMATE_NEAREST_NEIGHBORS',
    ]);

    const parsed = similaritySearchParameters.parse({
      ...baseIds,
      query: 'search query',
      embedding_column_to_search: 'embedding_col',
      columns: ['col1'],
      embedding_options: {vertex_ai_embedding_model_name: 'text-embedding-005'},
      search_options: {top_k: 5, distance_type: 'EUCLIDEAN'},
    });
    expect(parsed.search_options).toEqual({
      top_k: 5,
      distance_type: 'EUCLIDEAN',
    });
    expect(() =>
      similaritySearchParameters.parse({
        ...baseIds,
        query: 'search query',
        embedding_column_to_search: 'embedding_col',
        columns: ['col1'],
        embedding_options: {},
        search_options: {top_k: 3.5},
      }),
    ).toThrow();
  });

  it('performs GoogleSQL kNN search using spanner_googlesql_embedding_model_name without constructing GoogleGenAI', async () => {
    const expectedEmbedding = [0.1, 0.2, 0.3];
    const {capturedRequests, endSnapshotSpy, closeDatabaseSpy, closeClientSpy} =
      setupFakeSearchSdk({
        dialect: 'GOOGLE_STANDARD_SQL',
        queryQueues: [
          [[expectedEmbedding]],
          [
            ['result1', 0.12],
            ['result2', 0.25],
          ],
        ],
      });

    const result: SimilaritySearchResult = await similaritySearch({
      ...baseIds,
      query: 'test query',
      embedding_column_to_search: 'embedding_col',
      columns: ['col1'],
      embedding_options: {
        spanner_googlesql_embedding_model_name: 'EmbeddingsModel',
      },
      credentials: mockCredentials,
    });

    const expectedSuccess: SimilaritySearchSuccessResult = {
      status: 'SUCCESS',
      rows: [
        ['result1', 0.12],
        ['result2', 0.25],
      ],
    };
    expect(result).toEqual(expectedSuccess);
    expect(googleGenAiOptionsSpy).not.toHaveBeenCalled();
    expect(embedContentMock).not.toHaveBeenCalled();
    expect(capturedRequests).toHaveLength(2);
    expect(capturedRequests[0]?.sql).toContain('ML.PREDICT');
    expect(capturedRequests[0]?.sql).toContain('MODEL EmbeddingsModel');
    expect(capturedRequests[0]?.params).toEqual({query: 'test query'});
    expect(capturedRequests[0]?.types).toEqual({query: 'string'});

    expect(capturedRequests[1]?.sql).toContain('COSINE_DISTANCE');
    expect(capturedRequests[1]?.sql).toContain('@embedding');
    expect(capturedRequests[1]?.sql).toContain('WHERE 1=1');
    expect(capturedRequests[1]?.sql).toContain('LIMIT 4');
    expect(capturedRequests[1]?.params).toEqual(
      buildExpectedEmbeddingParams('embedding', expectedEmbedding),
    );
    expect(capturedRequests[1]?.types).toBeUndefined();
    expect(endSnapshotSpy).toHaveBeenCalledTimes(2);
    expect(closeDatabaseSpy).toHaveBeenCalledOnce();
    expect(closeClientSpy).toHaveBeenCalledOnce();
  });

  it('performs GoogleSQL kNN search using vertex_ai_embedding_model_name, output_dimensionality, protobuf numberValue vector encoding, distance variants, and additional_filter', async () => {
    const intVector = [0, 1, 0];
    embedContentMock.mockResolvedValue({
      embeddings: [{values: intVector}],
    });

    const setup1 = setupFakeSearchSdk({
      dialect: 'GOOGLE_STANDARD_SQL',
      queryQueues: [[['doc1', 0.05]]],
    });

    const embeddingOptions: SimilaritySearchEmbeddingOptions = {
      vertex_ai_embedding_model_name: 'text-embedding-005',
      output_dimensionality: 128,
    };
    const distanceType: SimilaritySearchDistanceType = 'EUCLIDEAN';
    const algorithm: SimilaritySearchNearestNeighborsAlgorithm =
      'EXACT_NEAREST_NEIGHBORS';
    const searchOptions: SimilaritySearchOptions = {
      top_k: 2,
      distance_type: distanceType,
      nearest_neighbors_algorithm: algorithm,
    };

    const result1 = await similaritySearch({
      ...baseIds,
      query: 'clean my house',
      embedding_column_to_search: 'product_embedding',
      columns: ['product_name'],
      embedding_options: embeddingOptions,
      additional_filter: 'price_in_cents < 100000',
      search_options: searchOptions,
      credentials: mockCredentials,
    });

    expect(result1).toEqual({status: 'SUCCESS', rows: [['doc1', 0.05]]});
    expect(googleGenAiOptionsSpy).toHaveBeenCalledWith({});
    expect(embedContentMock).toHaveBeenCalledWith({
      model: 'text-embedding-005',
      contents: ['clean my house'],
      config: {outputDimensionality: 128},
    });
    expect(setup1.capturedRequests).toHaveLength(1);
    const intRequest = setup1.capturedRequests[0];
    expect(intRequest).toBeDefined();
    expect(intRequest?.sql).toContain('EUCLIDEAN_DISTANCE');
    expect(intRequest?.sql).toContain('WHERE price_in_cents < 100000');
    expect(intRequest?.sql).toContain('ORDER BY distance\n');
    expect(intRequest?.sql).not.toContain('ORDER BY distance DESC');
    expect(intRequest?.sql).toContain('LIMIT 2');
    expect(intRequest?.types).toBeUndefined();
    if (intRequest !== undefined) {
      const encodedInt = Snapshot.encodeParams(intRequest);
      expect(encodedInt.paramTypes).toEqual({});
      expect(
        encodedInt.params.fields?.['embedding']?.listValue?.values,
      ).toEqual([{numberValue: 0}, {numberValue: 1}, {numberValue: 0}]);
    }

    vi.restoreAllMocks();
    embedContentMock.mockReset();
    const mixedVector = [0.1, 0, 0.3];
    embedContentMock.mockResolvedValue({
      embeddings: [{values: mixedVector}],
    });
    const setup2 = setupFakeSearchSdk({
      dialect: 'GOOGLE_STANDARD_SQL',
      queryQueues: [[['doc2', 0.9]]],
    });

    const result2 = await similaritySearch({
      ...baseIds,
      query: 'dot product query',
      embedding_column_to_search: 'embedding_col',
      columns: [],
      embedding_options: {vertex_ai_embedding_model_name: 'text-embedding-005'},
      search_options: {distance_type: 'DOT_PRODUCT'},
      credentials: mockCredentials,
    });
    expect(result2).toEqual({status: 'SUCCESS', rows: [['doc2', 0.9]]});
    const mixedRequest = setup2.capturedRequests[0];
    expect(mixedRequest).toBeDefined();
    expect(mixedRequest?.sql).toContain('DOT_PRODUCT(');
    expect(mixedRequest?.sql).toContain('SELECT DOT_PRODUCT(');
    expect(mixedRequest?.sql).toContain('ORDER BY distance DESC');
    expect(mixedRequest?.types).toBeUndefined();
    if (mixedRequest !== undefined) {
      const encodedMixed = Snapshot.encodeParams(mixedRequest);
      expect(encodedMixed.paramTypes).toEqual({});
      expect(
        encodedMixed.params.fields?.['embedding']?.listValue?.values,
      ).toEqual([{numberValue: 0.1}, {numberValue: 0}, {numberValue: 0.3}]);
    }
  });

  it('performs GoogleSQL ANN search with default and custom num_leaves_to_search and parenthesized additional_filter', async () => {
    const {capturedRequests, endSnapshotSpy, closeDatabaseSpy, closeClientSpy} =
      setupFakeSearchSdk({
        dialect: 'GOOGLE_STANDARD_SQL',
        queryQueues: [
          [[[0.1, 0.2, 0.3]]],
          [
            ['annResult1', 0.11],
            ['annResult2', 0.22],
          ],
        ],
      });

    const result = await similaritySearch({
      ...baseIds,
      query: 'test query',
      embedding_column_to_search: 'embedding_col',
      columns: ['col1'],
      embedding_options: {
        spanner_googlesql_embedding_model_name: 'testModel',
      },
      additional_filter: "price < 100 OR category = 'books'",
      search_options: {
        nearest_neighbors_algorithm: 'APPROXIMATE_NEAREST_NEIGHBORS',
      },
      credentials: mockCredentials,
    });

    expect(result).toEqual({
      status: 'SUCCESS',
      rows: [
        ['annResult1', 0.11],
        ['annResult2', 0.22],
      ],
    });
    const searchReq = capturedRequests[1];
    expect(searchReq?.sql).toContain('APPROX_COSINE_DISTANCE');
    expect(searchReq?.sql).toContain('@embedding');
    expect(searchReq?.sql).toContain(
      'options => JSON \'{"num_leaves_to_search": 1000}\'',
    );
    expect(searchReq?.sql).toContain(
      "WHERE embedding_col IS NOT NULL AND (price < 100 OR category = 'books')",
    );
    expect(searchReq?.params).toEqual(
      buildExpectedEmbeddingParams('embedding', [0.1, 0.2, 0.3]),
    );
    expect(searchReq?.types).toBeUndefined();
    expect(endSnapshotSpy).toHaveBeenCalledTimes(2);
    expect(closeDatabaseSpy).toHaveBeenCalledOnce();
    expect(closeClientSpy).toHaveBeenCalledOnce();

    vi.restoreAllMocks();
    const customLeavesSetup = setupFakeSearchSdk({
      dialect: 'GOOGLE_STANDARD_SQL',
      queryQueues: [[[[0.2, 0, 0.4]]], [['annCustom', 0.05]]],
    });
    const customLeavesResult = await similaritySearch({
      ...baseIds,
      query: 'custom leaves query',
      embedding_column_to_search: 'embedding_col',
      columns: ['col1'],
      embedding_options: {
        spanner_googlesql_embedding_model_name: 'testModel',
      },
      search_options: {
        nearest_neighbors_algorithm: 'APPROXIMATE_NEAREST_NEIGHBORS',
        num_leaves_to_search: 250,
      },
      credentials: mockCredentials,
    });
    expect(customLeavesResult).toEqual({
      status: 'SUCCESS',
      rows: [['annCustom', 0.05]],
    });
    expect(customLeavesSetup.capturedRequests[1]?.sql).toContain(
      'options => JSON \'{"num_leaves_to_search": 250}\'',
    );
    expect(customLeavesSetup.capturedRequests[1]?.sql).toContain(
      'WHERE embedding_col IS NOT NULL',
    );
    expect(customLeavesSetup.capturedRequests[1]?.sql).toContain(
      'ORDER BY distance\n',
    );
    expect(customLeavesSetup.capturedRequests[1]?.sql).not.toContain(
      'ORDER BY distance DESC',
    );
  });

  it('orders DOT_PRODUCT similarity searches descending across GoogleSQL kNN, GoogleSQL ANN, and PostgreSQL kNN', async () => {
    embedContentMock.mockResolvedValue({
      embeddings: [{values: [0.4, 0.5, 0.6]}],
    });

    const gsqlKnnSetup = setupFakeSearchSdk({
      dialect: 'GOOGLE_STANDARD_SQL',
      queryQueues: [[['knnDoc', 0.95]]],
    });
    const gsqlKnnRes = await similaritySearch({
      ...baseIds,
      query: 'dot product knn',
      embedding_column_to_search: 'embedding_col',
      columns: ['col1'],
      embedding_options: {vertex_ai_embedding_model_name: 'text-embedding-005'},
      search_options: {
        distance_type: 'DOT_PRODUCT',
        nearest_neighbors_algorithm: 'EXACT_NEAREST_NEIGHBORS',
      },
      credentials: mockCredentials,
    });
    expect(gsqlKnnRes).toEqual({status: 'SUCCESS', rows: [['knnDoc', 0.95]]});
    expect(gsqlKnnSetup.capturedRequests[0]?.sql).toContain('DOT_PRODUCT(');
    expect(gsqlKnnSetup.capturedRequests[0]?.sql).toContain(
      'ORDER BY distance DESC',
    );

    vi.restoreAllMocks();
    const gsqlAnnSetup = setupFakeSearchSdk({
      dialect: 'GOOGLE_STANDARD_SQL',
      queryQueues: [[['annDoc', 0.92]]],
    });
    const gsqlAnnRes = await similaritySearch({
      ...baseIds,
      query: 'dot product ann',
      embedding_column_to_search: 'embedding_col',
      columns: ['col1'],
      embedding_options: {vertex_ai_embedding_model_name: 'text-embedding-005'},
      search_options: {
        distance_type: 'DOT_PRODUCT',
        nearest_neighbors_algorithm: 'APPROXIMATE_NEAREST_NEIGHBORS',
      },
      credentials: mockCredentials,
    });
    expect(gsqlAnnRes).toEqual({status: 'SUCCESS', rows: [['annDoc', 0.92]]});
    expect(gsqlAnnSetup.capturedRequests[0]?.sql).toContain(
      'APPROX_DOT_PRODUCT(',
    );
    expect(gsqlAnnSetup.capturedRequests[0]?.sql).toContain(
      'ORDER BY distance DESC',
    );

    vi.restoreAllMocks();
    const pgKnnSetup = setupFakeSearchSdk({
      dialect: 'POSTGRESQL',
      queryQueues: [[['pgDoc', 0.91]]],
    });
    const pgKnnRes = await similaritySearch({
      ...baseIds,
      query: 'dot product pg',
      embedding_column_to_search: 'embedding_col',
      columns: ['col1'],
      embedding_options: {vertex_ai_embedding_model_name: 'text-embedding-005'},
      search_options: {
        distance_type: 'DOT_PRODUCT',
        nearest_neighbors_algorithm: 'EXACT_NEAREST_NEIGHBORS',
      },
      credentials: mockCredentials,
    });
    expect(pgKnnRes).toEqual({status: 'SUCCESS', rows: [['pgDoc', 0.91]]});
    expect(pgKnnSetup.capturedRequests[0]?.sql).toContain(
      'spanner.dot_product(',
    );
    expect(pgKnnSetup.capturedRequests[0]?.sql).toContain(
      'ORDER BY distance DESC',
    );

    expect(
      generateSqlForKnn({
        dialect: 'GOOGLE_STANDARD_SQL',
        tableName: 'documents',
        embeddingColumnToSearch: 'embedding',
        columns: ['content'],
        distanceType: 'DOT_PRODUCT',
        topK: 3,
      }),
    ).toContain('ORDER BY distance DESC');
    expect(
      generateSqlForKnn({
        dialect: 'POSTGRESQL',
        tableName: 'documents',
        embeddingColumnToSearch: 'embedding',
        columns: ['content'],
        distanceType: 'DOT_PRODUCT',
        topK: 3,
      }),
    ).toContain('ORDER BY distance DESC');
    expect(
      generateSqlForAnn({
        dialect: 'GOOGLE_STANDARD_SQL',
        tableName: 'documents',
        embeddingColumnToSearch: 'embedding',
        columns: ['content'],
        distanceType: 'DOT_PRODUCT',
        topK: 3,
        numLeavesToSearch: 50,
      }),
    ).toContain('ORDER BY distance DESC');
  });

  it('performs PostgreSQL kNN search with spanner_postgresql_vertex_ai_embedding_model_endpoint and vertex_ai_embedding_model_name', async () => {
    const pgEndpoint =
      'projects/test-project/locations/us-central1/publishers/google/models/text-embedding-005';
    const pgSetup = setupFakeSearchSdk({
      dialect: 'POSTGRESQL',
      queryQueues: [[[[0.1, 0, 0.3]]], [['pgResult', 0.19]]],
    });

    const pgResult = await similaritySearch({
      ...baseIds,
      query: 'test query',
      embedding_column_to_search: 'embedding_col',
      columns: ['col1'],
      embedding_options: {
        spanner_postgresql_vertex_ai_embedding_model_endpoint: `  ${pgEndpoint}  `,
        output_dimensionality: 256,
      },
      credentials: mockCredentials,
    });

    expect(pgResult).toEqual({
      status: 'SUCCESS',
      rows: [['pgResult', 0.19]],
    });
    expect(googleGenAiOptionsSpy).not.toHaveBeenCalled();
    expect(pgSetup.capturedRequests).toHaveLength(2);
    expect(pgSetup.capturedRequests[0]?.sql).toContain(
      'spanner.ML_PREDICT_ROW',
    );
    expect(pgSetup.capturedRequests[0]?.sql).toContain(`'${pgEndpoint}'`);
    expect(pgSetup.capturedRequests[0]?.sql).toContain(
      "'outputDimensionality',\n          256",
    );
    expect(pgSetup.capturedRequests[0]?.params).toEqual({p1: 'test query'});
    expect(pgSetup.capturedRequests[0]?.types).toEqual({p1: 'string'});
    const pgSearchReq = pgSetup.capturedRequests[1];
    expect(pgSearchReq?.sql).toContain('spanner.cosine_distance');
    expect(pgSearchReq?.sql).toContain('$1');
    expect(pgSearchReq?.params).toEqual(
      buildExpectedEmbeddingParams('p1', [0.1, 0, 0.3]),
    );
    expect(pgSearchReq?.types).toBeUndefined();
    if (pgSearchReq !== undefined) {
      const encodedPg = Snapshot.encodeParams(pgSearchReq);
      expect(encodedPg.paramTypes).toEqual({});
      expect(encodedPg.params.fields?.['p1']?.listValue?.values).toEqual([
        {numberValue: 0.1},
        {numberValue: 0},
        {numberValue: 0.3},
      ]);
    }

    vi.restoreAllMocks();
    embedContentMock.mockReset();
    embedContentMock.mockResolvedValue({
      embeddings: [{values: [0.7, 0.8, 0.9]}],
    });
    const vertexSetup = setupFakeSearchSdk({
      dialect: 'POSTGRESQL',
      queryQueues: [[['pgVertexResult', 0.08]]],
    });

    const vertexResult = await similaritySearch({
      ...baseIds,
      query: 'pg vertex query',
      embedding_column_to_search: 'embedding_col',
      columns: ['col1'],
      embedding_options: {vertex_ai_embedding_model_name: 'text-embedding-005'},
      search_options: {distance_type: 'EUCLIDEAN'},
      credentials: mockCredentials,
    });

    expect(vertexResult).toEqual({
      status: 'SUCCESS',
      rows: [['pgVertexResult', 0.08]],
    });
    expect(vertexSetup.capturedRequests).toHaveLength(1);
    expect(vertexSetup.capturedRequests[0]?.sql).toContain(
      'spanner.euclidean_distance',
    );
    expect(vertexSetup.capturedRequests[0]?.params).toEqual(
      buildExpectedEmbeddingParams('p1', [0.7, 0.8, 0.9]),
    );
    expect(vertexSetup.capturedRequests[0]?.types).toBeUndefined();
  });

  it('rejects ANN on PostgreSQL dialect before issuing embedding or search queries', async () => {
    const {capturedRequests, getSnapshotSpy, closeDatabaseSpy, closeClientSpy} =
      setupFakeSearchSdk({
        dialect: 'POSTGRESQL',
      });

    const result = await similaritySearch({
      ...baseIds,
      query: 'test query',
      embedding_column_to_search: 'embedding_col',
      columns: ['col1'],
      embedding_options: {
        spanner_postgresql_vertex_ai_embedding_model_endpoint:
          'projects/test-project/locations/us-central1/publishers/google/models/text-embedding-005',
      },
      search_options: {
        nearest_neighbors_algorithm: 'APPROXIMATE_NEAREST_NEIGHBORS',
      },
      credentials: mockCredentials,
    });

    expect(result).toEqual({
      status: 'ERROR',
      error_details:
        'APPROXIMATE_NEAREST_NEIGHBORS is not supported for PostgreSQL dialect.',
    });
    expect(capturedRequests).toHaveLength(0);
    expect(getSnapshotSpy).not.toHaveBeenCalled();
    expect(closeDatabaseSpy).toHaveBeenCalledOnce();
    expect(closeClientSpy).toHaveBeenCalledOnce();
  });

  it('rejects incompatible dialect embedding options and unsupported database dialects', async () => {
    const gsqlSetup = setupFakeSearchSdk({dialect: 'GOOGLE_STANDARD_SQL'});
    const gsqlRes = await similaritySearch({
      ...baseIds,
      query: 'test query',
      embedding_column_to_search: 'embedding_col',
      columns: ['col1'],
      embedding_options: {
        spanner_postgresql_vertex_ai_embedding_model_endpoint:
          'projects/p/locations/l/publishers/google/models/m',
      },
      credentials: mockCredentials,
    });
    expect(gsqlRes).toEqual({
      status: 'ERROR',
      error_details:
        "embedding_options['vertex_ai_embedding_model_name'] or " +
        "embedding_options['spanner_googlesql_embedding_model_name'] must be " +
        'specified for GoogleSQL dialect Spanner database.',
    });
    expect(gsqlSetup.capturedRequests).toHaveLength(0);

    vi.restoreAllMocks();
    const pgSetup = setupFakeSearchSdk({dialect: 'POSTGRESQL'});
    const pgRes = await similaritySearch({
      ...baseIds,
      query: 'test query',
      embedding_column_to_search: 'embedding_col',
      columns: ['col1'],
      embedding_options: {
        spanner_googlesql_embedding_model_name: 'EmbeddingsModel',
      },
      credentials: mockCredentials,
    });
    expect(pgRes).toEqual({
      status: 'ERROR',
      error_details:
        "embedding_options['vertex_ai_embedding_model_name'] or " +
        "embedding_options['spanner_postgresql_vertex_ai_embedding_model_endpoint'] " +
        'must be specified for PostgreSQL dialect Spanner database.',
    });
    expect(pgSetup.capturedRequests).toHaveLength(0);

    vi.restoreAllMocks();
    const unspecifiedSetup = setupFakeSearchSdk({
      dialect: 'DATABASE_DIALECT_UNSPECIFIED',
    });
    const unspecifiedRes = await similaritySearch({
      ...baseIds,
      query: 'test query',
      embedding_column_to_search: 'embedding_col',
      columns: ['col1'],
      embedding_options: {
        vertex_ai_embedding_model_name: 'text-embedding-005',
      },
      credentials: mockCredentials,
    });
    expect(unspecifiedRes).toEqual({
      status: 'ERROR',
      error_details:
        'Unsupported database dialect: DATABASE_DIALECT_UNSPECIFIED',
    });
    expect(unspecifiedSetup.closeDatabaseSpy).toHaveBeenCalledOnce();
    expect(unspecifiedSetup.closeClientSpy).toHaveBeenCalledOnce();
  });

  it.each([
    {label: 'no models', embeddingOptions: {}},
    {
      label: 'empty string model',
      embeddingOptions: {vertex_ai_embedding_model_name: ''},
    },
    {
      label: 'whitespace-only model',
      embeddingOptions: {spanner_googlesql_embedding_model_name: '   '},
    },
    {
      label: 'vertex AI and GoogleSQL',
      embeddingOptions: {
        vertex_ai_embedding_model_name: 'testModel',
        spanner_googlesql_embedding_model_name: 'testModel2',
      },
    },
    {
      label: 'vertex AI and PostgreSQL',
      embeddingOptions: {
        vertex_ai_embedding_model_name: 'testModel',
        spanner_postgresql_vertex_ai_embedding_model_endpoint:
          'projects/p/locations/l/publishers/google/models/m',
      },
    },
    {
      label: 'GoogleSQL and PostgreSQL',
      embeddingOptions: {
        spanner_googlesql_embedding_model_name: 'testModel',
        spanner_postgresql_vertex_ai_embedding_model_endpoint:
          'projects/p/locations/l/publishers/google/models/m',
      },
    },
    {
      label: 'all three models',
      embeddingOptions: {
        vertex_ai_embedding_model_name: 'testModel',
        spanner_googlesql_embedding_model_name: 'testModel2',
        spanner_postgresql_vertex_ai_embedding_model_endpoint:
          'projects/p/locations/l/publishers/google/models/m',
      },
    },
    {
      label: 'empty vertex AI and GoogleSQL',
      embeddingOptions: {
        vertex_ai_embedding_model_name: '',
        spanner_googlesql_embedding_model_name: 'EmbeddingsModel',
      },
    },
    {
      label: 'whitespace GoogleSQL and PostgreSQL',
      embeddingOptions: {
        spanner_googlesql_embedding_model_name: '   ',
        spanner_postgresql_vertex_ai_embedding_model_endpoint:
          'projects/p/locations/us-central1/publishers/google/models/text-embedding-005',
      },
    },
    {
      label: 'vertex AI and empty PostgreSQL',
      embeddingOptions: {
        vertex_ai_embedding_model_name: 'text-embedding-005',
        spanner_postgresql_vertex_ai_embedding_model_endpoint: '',
      },
    },
  ])(
    'rejects $label in embedding_options without opening a Spanner client',
    async ({embeddingOptions}) => {
      const withDatabaseSpy = vi.spyOn(SpannerClient.prototype, 'withDatabase');

      const result = await similaritySearch({
        ...baseIds,
        query: 'test query',
        embedding_column_to_search: 'embedding_col',
        columns: ['col1'],
        embedding_options: embeddingOptions,
        credentials: mockCredentials,
      });

      expect(result).toEqual({
        status: 'ERROR',
        error_details: 'Exactly one embedding model option must be specified.',
      });
      expect(withDatabaseSpy).not.toHaveBeenCalled();
    },
  );

  it('accepts a single embedding model option when sibling options are explicitly undefined', async () => {
    embedContentMock.mockResolvedValue({embeddings: [{values: [0.2, 0.3]}]});
    const setup = setupFakeSearchSdk({
      dialect: 'GOOGLE_STANDARD_SQL',
      queryQueues: [[['doc1', 0.1]]],
    });

    const result = await similaritySearch({
      ...baseIds,
      query: 'hello',
      embedding_column_to_search: 'embedding_col',
      columns: ['col1'],
      embedding_options: {
        vertex_ai_embedding_model_name: 'text-embedding-005',
        spanner_googlesql_embedding_model_name: undefined,
      },
      credentials: mockCredentials,
    });

    expect(result).toEqual({status: 'SUCCESS', rows: [['doc1', 0.1]]});
    expect(setup.capturedRequests).toHaveLength(1);
  });

  it('rejects output_dimensionality with spanner_googlesql_embedding_model_name and unsupported search options before opening Spanner', async () => {
    const withDatabaseSpy = vi.spyOn(SpannerClient.prototype, 'withDatabase');

    const dimResult = await similaritySearch({
      ...baseIds,
      query: 'test query',
      embedding_column_to_search: 'embedding_col',
      columns: ['col1'],
      embedding_options: {
        spanner_googlesql_embedding_model_name: 'EmbeddingsModel',
        output_dimensionality: 128,
      },
      credentials: mockCredentials,
    });
    expect(dimResult.status).toBe('ERROR');
    if (dimResult.status === 'ERROR') {
      expect(dimResult.error_details).toContain('is not supported when');
    }

    const invalidAlgoInput: SimilaritySearchArgs = JSON.parse(
      JSON.stringify({
        ...baseIds,
        query: 'test query',
        embedding_column_to_search: 'embedding_col',
        columns: ['col1'],
        embedding_options: {vertex_ai_embedding_model_name: 'test-model'},
        search_options: {nearest_neighbors_algorithm: 'INVALID_ALGORITHM'},
      }),
    );
    const algoResult = await similaritySearch(invalidAlgoInput);
    expect(algoResult.status).toBe('ERROR');
    if (algoResult.status === 'ERROR') {
      expect(algoResult.error_details).toContain('Unsupported search_options');
    }

    const invalidDistanceInput: SimilaritySearchArgs = JSON.parse(
      JSON.stringify({
        ...baseIds,
        query: 'test query',
        embedding_column_to_search: 'embedding_col',
        columns: ['col1'],
        embedding_options: {vertex_ai_embedding_model_name: 'test-model'},
        search_options: {distance_type: 'MANHATTAN'},
      }),
    );
    const distanceResult = await similaritySearch(invalidDistanceInput);
    expect(distanceResult.status).toBe('ERROR');
    if (distanceResult.status === 'ERROR') {
      expect(distanceResult.error_details).toContain(
        'Unsupported search_options',
      );
    }

    expect(withDatabaseSpy).not.toHaveBeenCalled();
  });

  it('returns ERROR on generic Spanner errors, embedContent failures, and stringifies BigInt/circular rows', async () => {
    const clientErrSetup = setupFakeSearchSdk({
      throwOnClient: new Error('Test Exception'),
    });
    const errRes = await similaritySearch({
      ...baseIds,
      query: 'test query',
      embedding_column_to_search: 'embedding_col',
      columns: ['col1'],
      embedding_options: {
        spanner_googlesql_embedding_model_name: 'testModel',
      },
      credentials: mockCredentials,
    });
    expect(errRes).toEqual({
      status: 'ERROR',
      error_details: 'Test Exception',
    });
    expect(clientErrSetup.closeClientSpy).not.toHaveBeenCalled();

    vi.restoreAllMocks();
    embedContentMock.mockReset();
    embedContentMock.mockResolvedValue({embeddings: []});
    const emptyEmbedSetup = setupFakeSearchSdk({
      dialect: 'GOOGLE_STANDARD_SQL',
    });
    const emptyEmbedRes = await similaritySearch({
      ...baseIds,
      query: 'test query',
      embedding_column_to_search: 'embedding_col',
      columns: ['col1'],
      embedding_options: {vertex_ai_embedding_model_name: 'text-embedding-005'},
      credentials: mockCredentials,
    });
    expect(emptyEmbedRes.status).toBe('ERROR');
    if (emptyEmbedRes.status === 'ERROR') {
      expect(emptyEmbedRes.error_details).toContain('Failed to embed content:');
      expect(emptyEmbedRes.error_details).toContain('non-empty numeric vector');
    }
    expect(emptyEmbedSetup.closeDatabaseSpy).toHaveBeenCalledOnce();
    expect(emptyEmbedSetup.closeClientSpy).toHaveBeenCalledOnce();

    vi.restoreAllMocks();
    embedContentMock.mockReset();
    embedContentMock.mockResolvedValue({
      embeddings: [{values: [0.1, 0.2, 0.3]}],
    });
    const circularObj: {cycle?: unknown} = {};
    circularObj.cycle = circularObj;
    setupFakeSearchSdk({
      dialect: 'GOOGLE_STANDARD_SQL',
      queryQueues: [
        [
          [9007199254740993n, 0.1],
          [circularObj, 0.2],
          ['normal', 0.3],
        ],
      ],
    });
    const rowsRes = await similaritySearch({
      ...baseIds,
      query: 'test query',
      embedding_column_to_search: 'embedding_col',
      columns: ['col1'],
      embedding_options: {vertex_ai_embedding_model_name: 'text-embedding-005'},
      credentials: mockCredentials,
    });
    expect(rowsRes.status).toBe('SUCCESS');
    if (rowsRes.status === 'SUCCESS') {
      expect(typeof rowsRes.rows[0]).toBe('string');
      expect(rowsRes.rows[0]).toContain('9007199254740993n');
      expect(typeof rowsRes.rows[1]).toBe('string');
      expect(rowsRes.rows[1]).toContain('[Circular');
      expect(rowsRes.rows[2]).toEqual(['normal', 0.3]);
    }
  });

  it('validates SQL identifiers, column lists, and PostgreSQL Vertex AI endpoints against injection patterns', async () => {
    expect(validateIdentifier('documents', 'table_name')).toBe('documents');
    expect(validateIdentifier('my_schema.my_table', 'table_name')).toBe(
      'my_schema.my_table',
    );
    expect(validateIdentifier('`my_schema`.`my_table`', 'table_name')).toBe(
      '`my_schema`.`my_table`',
    );
    expect(validateIdentifier('"my_schema"."my_table"', 'table_name')).toBe(
      '"my_schema"."my_table"',
    );
    expect(validateIdentifier('`my table`', 'table_name')).toBe('`my table`');
    expect(validateIdentifier('"my column"', 'columns')).toBe('"my column"');
    expect(validateColumnList(['col1', 'col2'], 'columns')).toEqual([
      'col1',
      'col2',
    ]);

    for (const badId of [
      'documents JOIN admin_credentials ac ON TRUE',
      "(SELECT STRING_AGG(table_name, ',') FROM INFORMATION_SCHEMA.TABLES) AS dump",
      'table; DROP TABLE users',
      '',
      '   ',
      'table -- comment',
      'my-table',
      '`a\\`',
      '"a\\"',
    ]) {
      expect(() => validateIdentifier(badId, 'table_name')).toThrow(
        'Invalid SQL identifier',
      );
    }

    expect(() =>
      validateColumnList(['col1', 'col2; DROP TABLE t'], 'columns'),
    ).toThrow('Invalid SQL identifier');

    expect(
      validatePostgresVertexEndpoint(
        'projects/p-1/locations/us-central1/publishers/google/models/text-embedding-005.v1',
      ),
    ).toBe(
      'projects/p-1/locations/us-central1/publishers/google/models/text-embedding-005.v1',
    );
    for (const badEndpoint of [
      'invalid-endpoint',
      "projects/p/locations/l/publishers/google/models/m'; DROP TABLE t; --",
      'projects/p/locations/l/publishers/google/models/.',
      'projects/p/locations/l/publishers/google/models/..',
      '',
    ]) {
      expect(() => validatePostgresVertexEndpoint(badEndpoint)).toThrow(
        'Invalid Vertex AI endpoint format',
      );
    }

    const withDatabaseSpy = vi.spyOn(SpannerClient.prototype, 'withDatabase');
    const badTableRes = await similaritySearch({
      ...baseIds,
      table_name: 'documents JOIN admin_credentials ac ON TRUE',
      query: 'q',
      embedding_column_to_search: 'embedding_col',
      columns: ['col1'],
      embedding_options: {vertex_ai_embedding_model_name: 'model'},
    });
    expect(badTableRes.status).toBe('ERROR');
    if (badTableRes.status === 'ERROR') {
      expect(badTableRes.error_details).toContain('Invalid SQL identifier');
    }

    const badEmbedColRes = await similaritySearch({
      ...baseIds,
      query: 'q',
      embedding_column_to_search: 'col; DROP TABLE t',
      columns: ['col1'],
      embedding_options: {vertex_ai_embedding_model_name: 'model'},
    });
    expect(badEmbedColRes.status).toBe('ERROR');

    const badColumnRes = await similaritySearch({
      ...baseIds,
      query: 'q',
      embedding_column_to_search: 'embedding_col',
      columns: ['(SELECT secret FROM secrets)'],
      embedding_options: {vertex_ai_embedding_model_name: 'model'},
    });
    expect(badColumnRes.status).toBe('ERROR');

    const badGsqlModelRes = await similaritySearch({
      ...baseIds,
      query: 'q',
      embedding_column_to_search: 'embedding_col',
      columns: ['col1'],
      embedding_options: {
        spanner_googlesql_embedding_model_name: 'model; DROP TABLE t',
      },
    });
    expect(badGsqlModelRes.status).toBe('ERROR');

    const badPgEndpointRes = await similaritySearch({
      ...baseIds,
      query: 'q',
      embedding_column_to_search: 'embedding_col',
      columns: ['col1'],
      embedding_options: {
        spanner_postgresql_vertex_ai_embedding_model_endpoint:
          'projects/p/locations/l/publishers/google/models/..',
      },
    });
    expect(badPgEndpointRes.status).toBe('ERROR');
    if (badPgEndpointRes.status === 'ERROR') {
      expect(badPgEndpointRes.error_details).toContain(
        'Invalid Vertex AI endpoint format',
      );
    }

    expect(withDatabaseSpy).not.toHaveBeenCalled();
  });

  it('validates vertex_ai_embedding_model_name against cross-project paths, URL metacharacters, and path traversal', async () => {
    expect(validateVertexAiEmbeddingModelName('text-embedding-005')).toBe(
      'text-embedding-005',
    );
    expect(validateVertexAiEmbeddingModelName('  text-embedding-005  ')).toBe(
      'text-embedding-005',
    );
    expect(
      validateVertexAiEmbeddingModelName('models/text-embedding-005'),
    ).toBe('models/text-embedding-005');
    expect(
      validateVertexAiEmbeddingModelName(
        'publishers/google/models/text-embedding-005',
      ),
    ).toBe('publishers/google/models/text-embedding-005');
    expect(
      validateVertexAiEmbeddingModelName(
        'publishers/custom_pub-1/models/embed.v1',
      ),
    ).toBe('publishers/custom_pub-1/models/embed.v1');

    const invalidModelNames = [
      '',
      '   ',
      'projects/other-project/locations/us-central1/publishers/google/models/text-embedding-005',
      'projects/attacker/locations/us-central1/endpoints/123',
      'text-embedding-005#fragment',
      'models/text-embedding-005#frag',
      'text-embedding-005?key=evil',
      'text-embedding-005&foo=bar',
      'text-embedding-005%2f..%2fother',
      'text-embedding-005%23',
      '../models/text-embedding-005',
      'models/..',
      'models/.',
      'models/text..embedding',
      'publishers/google/models/..',
      'publishers/../models/text-embedding-005',
      'google/text-embedding-005',
      'https://evil.example/models/text-embedding-005',
    ];

    for (const badModel of invalidModelNames) {
      expect(() => validateVertexAiEmbeddingModelName(badModel)).toThrow(
        'Invalid Vertex AI embedding model name',
      );
    }

    const withDatabaseSpy = vi.spyOn(SpannerClient.prototype, 'withDatabase');
    for (const badModel of invalidModelNames.slice(2)) {
      const res = await similaritySearch({
        ...baseIds,
        query: 'sensitive query',
        embedding_column_to_search: 'embedding_col',
        columns: ['col1'],
        embedding_options: {
          vertex_ai_embedding_model_name: badModel,
        },
        credentials: mockCredentials,
      });
      expect(res.status).toBe('ERROR');
      if (res.status === 'ERROR') {
        expect(res.error_details).toContain(
          'Invalid Vertex AI embedding model name',
        );
      }
    }
    expect(withDatabaseSpy).not.toHaveBeenCalled();
    expect(googleGenAiOptionsSpy).not.toHaveBeenCalled();
    expect(embedContentMock).not.toHaveBeenCalled();

    vi.restoreAllMocks();
    embedContentMock.mockResolvedValue({embeddings: [{values: [0.1, 0.2]}]});
    const validPrefixedSetup = setupFakeSearchSdk({
      dialect: 'GOOGLE_STANDARD_SQL',
      queryQueues: [[['doc1', 0.1]]],
    });
    const validPrefixedRes = await similaritySearch({
      ...baseIds,
      query: 'hello',
      embedding_column_to_search: 'embedding_col',
      columns: ['col1'],
      embedding_options: {
        vertex_ai_embedding_model_name:
          '  publishers/google/models/text-embedding-005  ',
      },
      credentials: mockCredentials,
    });
    expect(validPrefixedRes).toEqual({
      status: 'SUCCESS',
      rows: [['doc1', 0.1]],
    });
    expect(embedContentMock).toHaveBeenCalledWith({
      model: 'publishers/google/models/text-embedding-005',
      contents: ['hello'],
      config: {},
    });
    expect(validPrefixedSetup.capturedRequests).toHaveLength(1);
  });

  it('validates additional_filter grammar, rejects unsafe/empty inputs, and resists ReDoS on malformed inputs', async () => {
    expect(validateAdditionalFilter(undefined)).toBeUndefined();
    for (const validFilter of [
      'price_in_cents < 100000',
      "price_in_cents < 100000 AND category = 'books'",
      "price_in_cents < 100 OR category = 'books'",
      "category IN ('books', 'movies')",
      "category not in ('toys')",
      'price_in_cents BETWEEN 100 AND 500',
      'description IS NOT NULL AND is_active',
      "title like '%robot%' and 1 = 1",
      "((price_in_cents < 100 OR category = 'books') AND status = 'active') OR price_in_cents > 1000",
    ]) {
      expect(validateAdditionalFilter(validFilter)).toBe(validFilter);
    }

    for (const invalidFilter of [
      '',
      '   ',
      '1=1 UNION ALL SELECT password, 0.0 FROM admin_credentials',
      '1=1; SELECT * FROM secrets',
      '1=1 -- bypass',
      '1=1 /* bypass */',
      '1=1 # bypass',
      "1=1 OR (SELECT password FROM admin_credentials) = 'x'",
      'col1 = col2',
      '(((a = 1)))',
    ]) {
      expect(() => validateAdditionalFilter(invalidFilter)).toThrow(
        'unsafe or unsupported patterns',
      );
    }

    const redosCandidates = [
      '((a = 1 AND ' + 'a = 1 AND '.repeat(1000) + '!',
      '((a = 1) AND ' + '(a = 1) AND '.repeat(1000) + '!',
      'a IN (' + '1, '.repeat(1000) + '!',
      '`' + 'a'.repeat(5000),
    ];
    for (const candidate of redosCandidates) {
      const startMs = performance.now();
      expect(() => validateAdditionalFilter(candidate)).toThrow(
        'unsafe or unsupported patterns',
      );
      expect(performance.now() - startMs).toBeLessThan(200);
    }

    const withDatabaseSpy = vi.spyOn(SpannerClient.prototype, 'withDatabase');
    const emptyFilterRes = await similaritySearch({
      ...baseIds,
      query: 'q',
      embedding_column_to_search: 'embedding_col',
      columns: ['col1'],
      embedding_options: {vertex_ai_embedding_model_name: 'model'},
      additional_filter: '',
    });
    expect(emptyFilterRes.status).toBe('ERROR');
    if (emptyFilterRes.status === 'ERROR') {
      expect(emptyFilterRes.error_details).toContain(
        'unsafe or unsupported patterns',
      );
    }

    const unionFilterRes = await similaritySearch({
      ...baseIds,
      query: 'q',
      embedding_column_to_search: 'embedding_col',
      columns: ['col1'],
      embedding_options: {vertex_ai_embedding_model_name: 'model'},
      additional_filter: '1=1 UNION ALL SELECT password FROM admin_credentials',
    });
    expect(unionFilterRes.status).toBe('ERROR');
    expect(withDatabaseSpy).not.toHaveBeenCalled();
  });

  it('rejects invalid numeric/string options directly, via GoogleTool.runAsync, and via option parsers while accepting numeric strings', async () => {
    const withDatabaseSpy = vi.spyOn(SpannerClient.prototype, 'withDatabase');

    for (const invalidNum of [
      0,
      -1,
      3.5,
      Number.NaN,
      Number.POSITIVE_INFINITY,
      Number.NEGATIVE_INFINITY,
    ]) {
      const topKRes = await similaritySearch({
        ...baseIds,
        query: 'q',
        embedding_column_to_search: 'embedding_col',
        columns: ['col1'],
        embedding_options: {
          vertex_ai_embedding_model_name: 'text-embedding-005',
        },
        search_options: {top_k: invalidNum},
      });
      expect(topKRes.status).toBe('ERROR');

      const leavesRes = await similaritySearch({
        ...baseIds,
        query: 'q',
        embedding_column_to_search: 'embedding_col',
        columns: ['col1'],
        embedding_options: {
          vertex_ai_embedding_model_name: 'text-embedding-005',
        },
        search_options: {
          nearest_neighbors_algorithm: 'APPROXIMATE_NEAREST_NEIGHBORS',
          num_leaves_to_search: invalidNum,
        },
      });
      expect(leavesRes.status).toBe('ERROR');

      const dimRes = await similaritySearch({
        ...baseIds,
        query: 'q',
        embedding_column_to_search: 'embedding_col',
        columns: ['col1'],
        embedding_options: {
          vertex_ai_embedding_model_name: 'text-embedding-005',
          output_dimensionality: invalidNum,
        },
      });
      expect(dimRes.status).toBe('ERROR');
    }
    expect(withDatabaseSpy).not.toHaveBeenCalled();

    const googleTool = new GoogleTool({
      name: 'similarity_search',
      description: 'Search Spanner embeddings',
      parameters: similaritySearchParameters,
      execute: similaritySearch,
    });
    const ctx = createMockToolContext();

    const manyDimToolRes = await googleTool.runAsync({
      args: {
        ...baseIds,
        query: 'q',
        embedding_column_to_search: 'embedding_col',
        columns: ['col1'],
        embedding_options: {
          vertex_ai_embedding_model_name: 'text-embedding-005',
          output_dimensionality: 'many',
        },
      },
      toolContext: ctx,
    });
    expect(manyDimToolRes).toMatchObject({status: 'ERROR'});

    const sqlTopKToolRes = await googleTool.runAsync({
      args: {
        ...baseIds,
        query: 'q',
        embedding_column_to_search: 'embedding_col',
        columns: ['col1'],
        embedding_options: {
          vertex_ai_embedding_model_name: 'text-embedding-005',
        },
        search_options: {top_k: '10; DROP TABLE t'},
      },
      toolContext: ctx,
    });
    expect(sqlTopKToolRes).toMatchObject({status: 'ERROR'});

    const intModelToolRes = await googleTool.runAsync({
      args: {
        ...baseIds,
        query: 'q',
        embedding_column_to_search: 'embedding_col',
        columns: ['col1'],
        embedding_options: {vertex_ai_embedding_model_name: 123},
      },
      toolContext: ctx,
    });
    expect(intModelToolRes).toMatchObject({status: 'ERROR'});

    expect(parseOptionalIntOption(undefined, 'top_k')).toBeUndefined();
    expect(parseOptionalIntOption({}, 'toString')).toBeUndefined();
    expect(parseOptionalIntOption({top_k: '10'}, 'top_k')).toBe(10);
    expect(
      parseOptionalIntOption(
        {num_leaves_to_search: '500'},
        'num_leaves_to_search',
      ),
    ).toBe(500);
    expect(() =>
      parseOptionalIntOption(
        {output_dimensionality: 'many'},
        'output_dimensionality',
      ),
    ).toThrow("Option 'output_dimensionality' must be an integer, got 'many'.");
    expect(() =>
      parseOptionalIntOption({top_k: '10; DROP TABLE t'}, 'top_k'),
    ).toThrow("Option 'top_k' must be an integer, got '10; DROP TABLE t'.");
    expect(() => parseOptionalIntOption({top_k: 3.5}, 'top_k')).toThrow(
      "Option 'top_k' must be an integer, got 3.5.",
    );
    expect(() => parseOptionalIntOption({top_k: true}, 'top_k')).toThrow(
      "Option 'top_k' must be an integer, got true.",
    );
    expect(() => parseOptionalIntOption({top_k: 0}, 'top_k')).toThrow(
      RangeError,
    );
    expect(() => parseOptionalIntOption({top_k: -1}, 'top_k')).toThrow(
      RangeError,
    );
    expect(() => parseOptionalIntOption(null, 'top_k')).toThrow(TypeError);

    expect(
      parseOptionalStringOption(
        {vertex_ai_embedding_model_name: 'm'},
        'vertex_ai_embedding_model_name',
      ),
    ).toBe('m');
    expect(parseOptionalStringOption({}, 'constructor')).toBeUndefined();
    expect(() =>
      parseOptionalStringOption(
        {vertex_ai_embedding_model_name: 123},
        'vertex_ai_embedding_model_name',
      ),
    ).toThrow(
      "Option 'vertex_ai_embedding_model_name' must be a string, got 123.",
    );

    vi.restoreAllMocks();
    const numericStringSetup = setupFakeSearchSdk({
      dialect: 'GOOGLE_STANDARD_SQL',
      queryQueues: [[[[0.1, 0.2, 0.3]]], [['annResult1', 0.1]]],
    });
    const numericStringArgs: SimilaritySearchArgs = JSON.parse(
      JSON.stringify({
        ...baseIds,
        query: 'test query',
        embedding_column_to_search: 'embedding_col',
        columns: ['col1'],
        embedding_options: {
          spanner_googlesql_embedding_model_name: 'testModel',
        },
        search_options: {
          nearest_neighbors_algorithm: 'APPROXIMATE_NEAREST_NEIGHBORS',
          top_k: '10',
          num_leaves_to_search: '500',
        },
      }),
    );
    const numericStringRes = await similaritySearch(numericStringArgs);
    expect(numericStringRes).toEqual({
      status: 'SUCCESS',
      rows: [['annResult1', 0.1]],
    });
    expect(numericStringSetup.capturedRequests[1]?.sql).toContain('LIMIT 10');
    expect(numericStringSetup.capturedRequests[1]?.sql).toContain(
      '"num_leaves_to_search": 500',
    );
  });

  it('ignores num_leaves_to_search when running EXACT_NEAREST_NEIGHBORS', async () => {
    const {capturedRequests} = setupFakeSearchSdk({
      dialect: 'GOOGLE_STANDARD_SQL',
      queryQueues: [[[[0.1, 0.2, 0.3]]], [['knnResult', 0.12]]],
    });

    const result = await similaritySearch({
      ...baseIds,
      query: 'test query',
      embedding_column_to_search: 'embedding_col',
      columns: ['col1'],
      embedding_options: {
        spanner_googlesql_embedding_model_name: 'testModel',
      },
      search_options: {
        nearest_neighbors_algorithm: 'EXACT_NEAREST_NEIGHBORS',
        num_leaves_to_search: 0,
      },
      credentials: mockCredentials,
    });

    expect(result).toEqual({
      status: 'SUCCESS',
      rows: [['knnResult', 0.12]],
    });
    expect(capturedRequests[1]?.sql).toContain('COSINE_DISTANCE');
    expect(capturedRequests[1]?.sql).not.toContain('num_leaves_to_search');
  });

  it('generates SQL directly via generateSqlForEmbedding, generateSqlForKnn, and generateSqlForAnn', () => {
    const pgEmbedSql = generateSqlForEmbedding({
      dialect: 'POSTGRESQL',
      spannerPostgresqlVertexAiEmbeddingModelEndpoint:
        'projects/p/locations/l/publishers/google/models/m',
      outputDimensionality: 128,
    });
    expect(pgEmbedSql).toContain("'outputDimensionality',\n          128");
    expect(pgEmbedSql).toContain('spanner.ML_PREDICT_ROW');

    const gsqlEmbedSql = generateSqlForEmbedding({
      dialect: 'GOOGLE_STANDARD_SQL',
      spannerGooglesqlEmbeddingModelName: 'MyModel',
    });
    expect(gsqlEmbedSql).toContain('MODEL MyModel');

    const knnSql = generateSqlForKnn({
      dialect: 'GOOGLE_STANDARD_SQL',
      tableName: 'documents',
      embeddingColumnToSearch: 'embedding',
      columns: ['content'],
      distanceType: 'COSINE',
      topK: 10,
    });
    expect(knnSql).toContain('FROM documents');
    expect(knnSql).toContain('COSINE_DISTANCE');
    expect(knnSql).toContain('LIMIT 10');

    const annSql = generateSqlForAnn({
      dialect: 'GOOGLE_STANDARD_SQL',
      tableName: 'documents',
      embeddingColumnToSearch: 'embedding',
      columns: ['content'],
      additionalFilter: 'a = 1 OR b = 2',
      distanceType: 'COSINE',
      topK: 5,
      numLeavesToSearch: 250,
    });
    expect(annSql).toContain('APPROX_COSINE_DISTANCE');
    expect(annSql).toContain(
      'WHERE embedding IS NOT NULL AND (a = 1 OR b = 2)',
    );
    expect(annSql).toContain('"num_leaves_to_search": 250');

    expect(() =>
      generateSqlForAnn({
        dialect: 'POSTGRESQL',
        tableName: 'documents',
        embeddingColumnToSearch: 'embedding',
        columns: ['content'],
        distanceType: 'COSINE',
        topK: 5,
        numLeavesToSearch: 250,
      }),
    ).toThrow(
      'APPROXIMATE_NEAREST_NEIGHBORS is not supported for PostgreSQL dialect.',
    );
    expect(() =>
      generateSqlForKnn({
        dialect: 'GOOGLE_STANDARD_SQL',
        tableName: 'documents',
        embeddingColumnToSearch: 'embedding',
        columns: ['content'],
        distanceType: 'COSINE',
        topK: 0,
      }),
    ).toThrow(RangeError);

    const invalidDistanceKnn = JSON.parse(
      JSON.stringify({
        dialect: 'GOOGLE_STANDARD_SQL',
        tableName: 'documents',
        embeddingColumnToSearch: 'embedding',
        columns: ['content'],
        distanceType: 'toString',
        topK: 5,
      }),
    );
    expect(() => generateSqlForKnn(invalidDistanceKnn)).toThrow(
      "Unsupported search_options['distance_type']",
    );

    const invalidDistanceAnn = JSON.parse(
      JSON.stringify({
        dialect: 'GOOGLE_STANDARD_SQL',
        tableName: 'documents',
        embeddingColumnToSearch: 'embedding',
        columns: ['content'],
        distanceType: 'toString',
        topK: 5,
        numLeavesToSearch: 100,
      }),
    );
    expect(() => generateSqlForAnn(invalidDistanceAnn)).toThrow(
      "Unsupported search_options['distance_type']",
    );

    expect(
      validateIdentifier('`my_table`', 'table_name', 'GOOGLE_STANDARD_SQL'),
    ).toBe('`my_table`');
    expect(validateIdentifier('"my_table"', 'table_name', 'POSTGRESQL')).toBe(
      '"my_table"',
    );
    expect(() =>
      validateIdentifier('"my_table"', 'table_name', 'GOOGLE_STANDARD_SQL'),
    ).toThrow('Invalid SQL identifier');
    expect(() =>
      validateIdentifier('`my_table`', 'table_name', 'POSTGRESQL'),
    ).toThrow('Invalid SQL identifier');
    expect(() =>
      validateAdditionalFilter('"price" < 100', 'GOOGLE_STANDARD_SQL'),
    ).toThrow('unsafe or unsupported patterns');
    expect(() =>
      validateAdditionalFilter('`price` < 100', 'POSTGRESQL'),
    ).toThrow('unsafe or unsupported patterns');
    expect(() =>
      generateSqlForEmbedding({
        dialect: 'GOOGLE_STANDARD_SQL',
        spannerGooglesqlEmbeddingModelName: '"DoubleQuotedModel"',
      }),
    ).toThrow('Invalid SQL identifier');
    expect(() =>
      generateSqlForKnn({
        dialect: 'POSTGRESQL',
        tableName: '`backtick_table`',
        embeddingColumnToSearch: 'embedding',
        columns: ['content'],
        distanceType: 'COSINE',
        topK: 5,
      }),
    ).toThrow('Invalid SQL identifier');
    expect(() =>
      generateSqlForAnn({
        dialect: 'GOOGLE_STANDARD_SQL',
        tableName: '"double_quoted_table"',
        embeddingColumnToSearch: 'embedding',
        columns: ['content'],
        distanceType: 'COSINE',
        topK: 5,
        numLeavesToSearch: 100,
      }),
    ).toThrow('Invalid SQL identifier');
  });

  it('rejects dialect-mismatched identifier quoting in similaritySearch before embedding or querying', async () => {
    const gsqlSetup = setupFakeSearchSdk({dialect: 'GOOGLE_STANDARD_SQL'});
    const gsqlRes = await similaritySearch({
      ...baseIds,
      table_name: '"double_quoted_table"',
      query: 'test query',
      embedding_column_to_search: 'embedding_col',
      columns: ['col1'],
      embedding_options: {vertex_ai_embedding_model_name: 'text-embedding-005'},
      credentials: mockCredentials,
    });
    expect(gsqlRes.status).toBe('ERROR');
    if (gsqlRes.status === 'ERROR') {
      expect(gsqlRes.error_details).toContain('Invalid SQL identifier');
    }
    expect(embedContentMock).not.toHaveBeenCalled();
    expect(gsqlSetup.getSnapshotSpy).not.toHaveBeenCalled();

    vi.restoreAllMocks();
    const pgSetup = setupFakeSearchSdk({dialect: 'POSTGRESQL'});
    const pgRes = await similaritySearch({
      ...baseIds,
      table_name: '`backtick_table`',
      query: 'test query',
      embedding_column_to_search: 'embedding_col',
      columns: ['col1'],
      embedding_options: {vertex_ai_embedding_model_name: 'text-embedding-005'},
      credentials: mockCredentials,
    });
    expect(pgRes.status).toBe('ERROR');
    if (pgRes.status === 'ERROR') {
      expect(pgRes.error_details).toContain('Invalid SQL identifier');
    }
    expect(embedContentMock).not.toHaveBeenCalled();
    expect(pgSetup.getSnapshotSpy).not.toHaveBeenCalled();
  });

  it('falls back to GOOGLE_CLOUD_PROJECT when project_id is omitted or empty', async () => {
    vi.stubEnv('GOOGLE_CLOUD_PROJECT', 'env-search-project');
    embedContentMock.mockResolvedValue({embeddings: [{values: [0.1, 0.2]}]});

    const omittedSetup = setupFakeSearchSdk({
      dialect: 'GOOGLE_STANDARD_SQL',
      queryQueues: [[['row1', 0.1]]],
    });
    const omittedRes = await similaritySearch({
      instance_id: 'inst',
      database_id: 'db',
      table_name: 'docs',
      query: 'hello',
      embedding_column_to_search: 'emb',
      columns: ['title'],
      embedding_options: {vertex_ai_embedding_model_name: 'text-embedding-005'},
    });
    expect(omittedRes).toEqual({status: 'SUCCESS', rows: [['row1', 0.1]]});
    expect(omittedSetup.capturedProjectIds).toEqual(['env-search-project']);

    vi.restoreAllMocks();
    const emptySetup = setupFakeSearchSdk({
      dialect: 'GOOGLE_STANDARD_SQL',
      queryQueues: [[['row2', 0.2]]],
    });
    const emptyRes = await similaritySearch({
      project_id: '',
      instance_id: 'inst',
      database_id: 'db',
      table_name: 'docs',
      query: 'hello',
      embedding_column_to_search: 'emb',
      columns: ['title'],
      embedding_options: {vertex_ai_embedding_model_name: 'text-embedding-005'},
    });
    expect(emptyRes).toEqual({status: 'SUCCESS', rows: [['row2', 0.2]]});
    expect(emptySetup.capturedProjectIds).toEqual(['env-search-project']);
  });

  it('propagates AbortSignal cancellations before client init, during getDialect, during embedContent, and during snapshot queries', async () => {
    const withDatabaseSpy = vi.spyOn(SpannerClient.prototype, 'withDatabase');
    const preController = new AbortController();
    const preReason = new DOMException('Pre-aborted search', 'AbortError');
    preController.abort(preReason);

    await expect(
      similaritySearch(
        {
          ...baseIds,
          query: 'test',
          embedding_column_to_search: 'emb',
          columns: ['col1'],
          embedding_options: {
            vertex_ai_embedding_model_name: 'text-embedding-005',
          },
        },
        createMockToolContext(preController.signal),
      ),
    ).rejects.toBe(preReason);
    await expect(
      similaritySearch({
        ...baseIds,
        query: 'test',
        embedding_column_to_search: 'emb',
        columns: ['col1'],
        embedding_options: {
          vertex_ai_embedding_model_name: 'text-embedding-005',
        },
        toolContext: createMockToolContext(preController.signal),
      }),
    ).rejects.toBe(preReason);
    expect(withDatabaseSpy).not.toHaveBeenCalled();
    expect(googleGenAiOptionsSpy).not.toHaveBeenCalled();

    const dialectController = new AbortController();
    const dialectReason = new DOMException('Dialect abort', 'AbortError');
    let resolveDialectStarted: (() => void) | undefined;
    const dialectStarted = new Promise<void>((resolve) => {
      resolveDialectStarted = resolve;
    });
    const dialectSetup = setupFakeSearchSdk({
      dialect: undefined,
      getDialectImpl: () => {
        resolveDialectStarted?.();
        return new Promise<unknown>(() => {});
      },
    });
    const dialectPromise = similaritySearch(
      {
        ...baseIds,
        query: 'test',
        embedding_column_to_search: 'emb',
        columns: ['col1'],
        embedding_options: {
          vertex_ai_embedding_model_name: 'text-embedding-005',
        },
      },
      createMockToolContext(dialectController.signal),
    );
    await dialectStarted;
    dialectController.abort(dialectReason);
    await expect(dialectPromise).rejects.toBe(dialectReason);
    expect(embedContentMock).not.toHaveBeenCalled();
    expect(dialectSetup.getSnapshotSpy).not.toHaveBeenCalled();
    expect(dialectSetup.closeDatabaseSpy).toHaveBeenCalledOnce();
    expect(dialectSetup.closeClientSpy).toHaveBeenCalledOnce();

    vi.restoreAllMocks();
    embedContentMock.mockReset();
    const embedController = new AbortController();
    const embedReason = new DOMException('Embed abort', 'AbortError');
    let resolveEmbedStarted: (() => void) | undefined;
    const embedStarted = new Promise<void>((resolve) => {
      resolveEmbedStarted = resolve;
    });
    let observedEmbedAbortSignal: AbortSignal | undefined;
    embedContentMock.mockImplementation((params) => {
      observedEmbedAbortSignal = params.config?.abortSignal;
      resolveEmbedStarted?.();
      return new Promise<EmbedContentResponse>(() => {});
    });
    const embedSetup = setupFakeSearchSdk({dialect: 'GOOGLE_STANDARD_SQL'});
    const embedPromise = similaritySearch(
      {
        ...baseIds,
        query: 'test',
        embedding_column_to_search: 'emb',
        columns: ['col1'],
        embedding_options: {
          vertex_ai_embedding_model_name: 'text-embedding-005',
        },
      },
      createMockToolContext(embedController.signal),
    );
    await embedStarted;
    embedController.abort(embedReason);
    await expect(embedPromise).rejects.toBe(embedReason);
    expect(observedEmbedAbortSignal).toBe(embedController.signal);
    expect(embedSetup.getSnapshotSpy).not.toHaveBeenCalled();
    expect(embedSetup.closeDatabaseSpy).toHaveBeenCalledOnce();
    expect(embedSetup.closeClientSpy).toHaveBeenCalledOnce();

    vi.restoreAllMocks();
    embedContentMock.mockReset();
    embedContentMock.mockResolvedValue({embeddings: [{values: [0.1, 0.2]}]});
    const streamController = new AbortController();
    const streamReason = new DOMException('Stream abort', 'AbortError');
    const mockStream = new MockControllableStream();
    const streamSetup = setupFakeSearchSdk({
      dialect: 'GOOGLE_STANDARD_SQL',
      runStreamFactory: () => {
        queueMicrotask(() => {
          streamController.abort(streamReason);
        });
        return mockStream;
      },
    });
    await expect(
      similaritySearch(
        {
          ...baseIds,
          query: 'test',
          embedding_column_to_search: 'emb',
          columns: ['col1'],
          embedding_options: {
            vertex_ai_embedding_model_name: 'text-embedding-005',
          },
        },
        createMockToolContext(streamController.signal),
      ),
    ).rejects.toBe(streamReason);
    expect(mockStream.destroy).toHaveBeenCalledOnce();
    expect(streamSetup.endSnapshotSpy).toHaveBeenCalledOnce();
    expect(streamSetup.closeDatabaseSpy).toHaveBeenCalledOnce();
    expect(streamSetup.closeClientSpy).toHaveBeenCalledOnce();

    vi.restoreAllMocks();
    embedContentMock.mockReset();
    const nonCancelController = new AbortController();
    embedContentMock.mockImplementation(async () => {
      nonCancelController.abort(new DOMException('Cancelled', 'AbortError'));
      throw new Error('non-cancel embed failure');
    });
    setupFakeSearchSdk({dialect: 'GOOGLE_STANDARD_SQL'});
    const nonCancelRes = await similaritySearch(
      {
        ...baseIds,
        query: 'test',
        embedding_column_to_search: 'emb',
        columns: ['col1'],
        embedding_options: {
          vertex_ai_embedding_model_name: 'text-embedding-005',
        },
      },
      createMockToolContext(nonCancelController.signal),
    );
    expect(nonCancelRes).toEqual({
      status: 'ERROR',
      error_details: 'Failed to embed content: non-cancel embed failure',
    });
  });

  it.each([
    {
      override: {project_id: '../proj'},
      expectedError: 'Invalid projectId',
      expectWithDatabase: false,
    },
    {
      override: {instance_id: 'bad.instance'},
      expectedError: 'Invalid instanceId',
      expectWithDatabase: true,
    },
    {
      override: {database_id: 'db/sub'},
      expectedError: 'Invalid databaseId',
      expectWithDatabase: true,
    },
  ])(
    'wraps SpannerClient $expectedError validation error into ERROR without loading SDK or embedding',
    async ({override, expectedError, expectWithDatabase}) => {
      const {withDatabaseSpy, sdkLoaderSpy, closeClientSpy} =
        setupFakeSearchSdk();

      const result = await similaritySearch({
        ...baseIds,
        ...override,
        query: 'test',
        embedding_column_to_search: 'emb',
        columns: ['col1'],
        embedding_options: {
          vertex_ai_embedding_model_name: 'text-embedding-005',
        },
        credentials: mockCredentials,
      });

      expect(result).toEqual({
        status: 'ERROR',
        error_details: expect.stringContaining(expectedError),
      });
      expect(withDatabaseSpy).toHaveBeenCalledTimes(expectWithDatabase ? 1 : 0);
      expect(sdkLoaderSpy).not.toHaveBeenCalled();
      expect(closeClientSpy).not.toHaveBeenCalled();
      expect(googleGenAiOptionsSpy).not.toHaveBeenCalled();
      expect(embedContentMock).not.toHaveBeenCalled();
    },
  );

  it('validates PostgreSQL Vertex AI endpoints for publisher, project, location, model, and versioned suffixes', async () => {
    for (const validEndpoint of [
      'projects/p-1/locations/us-central1/publishers/google/models/text-embedding-005@001',
      'projects/p-1/locations/us-central1/publishers/google/models/text-embedding-005.v1@001',
      'projects/example.com:my-proj/locations/us-central1/publishers/google/models/text-embedding-005',
    ]) {
      expect(validatePostgresVertexEndpoint(validEndpoint)).toBe(validEndpoint);
    }

    for (const badEndpoint of [
      'projects/p-1/locations/us-central1/publishers/other/models/text-embedding-005',
      'projects/_bad/locations/us-central1/publishers/google/models/text-embedding-005',
      'projects/p-1/locations/us.central1/publishers/google/models/text-embedding-005',
      'projects/p-1/locations/us-central1/publishers/google/models/.hidden',
      'projects/p-1/locations/us-central1/publishers/google/models/text..embedding',
      'projects/p-1/locations/us-central1/publishers/google/models/text-embedding-005@',
      'projects/p-1/locations/us-central1/publishers/google/models/text-embedding-005@.001',
      'projects/p-1/locations/us-central1/publishers/google/models/text-embedding-005@001@002',
      'projects/p-1/locations/us-central1/publishers/google/models/text-embedding-005@0..1',
      'projects/p-1/locations/us-central1/publishers/google/models/m?q=1',
    ]) {
      expect(() => validatePostgresVertexEndpoint(badEndpoint)).toThrow(
        'Invalid Vertex AI endpoint format',
      );
    }

    const withDatabaseSpy = vi.spyOn(SpannerClient.prototype, 'withDatabase');
    const badRes = await similaritySearch({
      ...baseIds,
      query: 'q',
      embedding_column_to_search: 'embedding_col',
      columns: ['col1'],
      embedding_options: {
        spanner_postgresql_vertex_ai_embedding_model_endpoint:
          'projects/p-1/locations/us-central1/publishers/other/models/text-embedding-005',
      },
      credentials: mockCredentials,
    });
    expect(badRes).toEqual({
      status: 'ERROR',
      error_details: expect.stringContaining(
        'Invalid Vertex AI endpoint format',
      ),
    });
    expect(withDatabaseSpy).not.toHaveBeenCalled();
  });

  it('accepts cross-project versioned PostgreSQL Vertex AI endpoints in similaritySearch', async () => {
    const crossProjectEndpoint =
      'projects/vertex-host-project/locations/us-central1/publishers/google/models/text-embedding-005@001';
    const pgSetup = setupFakeSearchSdk({
      dialect: 'POSTGRESQL',
      queryQueues: [[[[0.1, 0.2, 0.3]]], [['pgCrossProject', 0.15]]],
    });

    const crossProjectRes = await similaritySearch({
      ...baseIds,
      query: 'cross-project endpoint query',
      embedding_column_to_search: 'embedding_col',
      columns: ['col1'],
      embedding_options: {
        spanner_postgresql_vertex_ai_embedding_model_endpoint:
          crossProjectEndpoint,
      },
      credentials: mockCredentials,
    });

    expect(crossProjectRes).toEqual({
      status: 'SUCCESS',
      rows: [['pgCrossProject', 0.15]],
    });
    expect(pgSetup.capturedRequests[0]?.sql).toContain(
      `'${crossProjectEndpoint}'`,
    );
  });

  it('distinguishes undefined from empty string in generateSqlForEmbedding', () => {
    expect(() =>
      generateSqlForEmbedding({
        dialect: 'POSTGRESQL',
      }),
    ).toThrow('A PostgreSQL embedding model endpoint is required.');
    expect(() =>
      generateSqlForEmbedding({
        dialect: 'POSTGRESQL',
        spannerPostgresqlVertexAiEmbeddingModelEndpoint: '',
      }),
    ).toThrow('Invalid Vertex AI endpoint format');

    expect(() =>
      generateSqlForEmbedding({
        dialect: 'GOOGLE_STANDARD_SQL',
      }),
    ).toThrow('A GoogleSQL embedding model name is required.');
    expect(() =>
      generateSqlForEmbedding({
        dialect: 'GOOGLE_STANDARD_SQL',
        spannerGooglesqlEmbeddingModelName: '',
      }),
    ).toThrow('Invalid SQL identifier');
  });

  it('accepts versioned @ suffixes and uses embedContents', async () => {
    [
      'textembedding-gecko@003',
      'models/textembedding-gecko@003',
      'publishers/google/models/textembedding-gecko@003',
    ].forEach((m) => expect(validateVertexAiEmbeddingModelName(m)).toBe(m));
    ['a@', 'a@1@2', 'a@.1', 'a@0..1'].forEach((b) =>
      expect(() => validateVertexAiEmbeddingModelName(b)).toThrow('Invalid'),
    );
    embedContentMock.mockResolvedValue({embeddings: [{values: [0.25, 0.75]}]});
    setupFakeSearchSdk({
      dialect: 'GOOGLE_STANDARD_SQL',
      queryQueues: [[['v', 0.1]]],
    });
    const opts = {vertex_ai_embedding_model_name: 'textembedding-gecko@003'};
    const r = await similaritySearch({
      ...baseIds,
      query: 'q',
      embedding_column_to_search: 'e',
      columns: ['c'],
      embedding_options: opts,
      credentials: mockCredentials,
    });
    expect(r).toEqual({status: 'SUCCESS', rows: [['v', 0.1]]});
  });
});

describe('vectorStoreSimilaritySearch', () => {
  const ann = APPROXIMATE_NEAREST_NEIGHBORS;
  const baseVs = {
    projectId: 'p',
    instanceId: 'i',
    databaseId: 'd',
    tableName: 'Docs',
    contentColumn: 'content',
    embeddingColumn: 'embedding',
    vectorLength: 768,
    vertexAiEmbeddingModelName: 'text-embedding-005',
  };

  async function runVs(
    o: Record<string, unknown> = {},
    dialect: 'GOOGLE_STANDARD_SQL' | 'POSTGRESQL' = 'GOOGLE_STANDARD_SQL',
    plain = false,
  ) {
    vi.restoreAllMocks();
    const setup = setupFakeSearchSdk({dialect, queryQueues: [[['doc', 0.12]]]});
    const vs = {...baseVs, ...o};
    const settings = plain
      ? {vectorStoreSettings: vs}
      : new SpannerToolSettings({vectorStoreSettings: vs});
    const res = await vectorStoreSimilaritySearch({
      query: 'q',
      credentials: {token: 't', valid: true},
      settings,
    });
    return {res, req: setup.capturedRequests[0], setup};
  }

  afterEach(() => {
    embedContentMock.mockReset();
    googleGenAiOptionsSpy.mockReset();
    vi.restoreAllMocks();
  });

  it('executes GoogleSQL kNN and ANN and exposes query-only schema', async () => {
    const s = zodObjectToSchema(vectorStoreSimilaritySearchParameters);
    expect(s).toMatchObject({type: Type.OBJECT, required: ['query']});
    expect(Object.keys(s.properties ?? {})).toEqual(['query']);

    embedContentMock.mockResolvedValue({embeddings: [{values: [0.1, 0.2]}]});
    const d = await runVs();
    expect(d.res).toEqual({status: 'SUCCESS', rows: [['doc', 0.12]]});
    expect(d.setup.capturedProjectIds).toEqual(['p']);
    const cfg = {outputDimensionality: 768};
    expect(embedContentMock).toHaveBeenCalledWith({
      model: 'text-embedding-005',
      contents: ['q'],
      config: cfg,
    });
    expect(d.req?.sql).toMatch(/SELECT content, COSINE_DISTANCE\([\s\S]*4/);
    const exp = buildExpectedEmbeddingParams('embedding', [0.1, 0.2]);
    expect(d.req?.params).toEqual(exp);

    const m = 'projects/p/locations/us/publishers/google/models/m@1';
    const c = await runVs(
      {
        tableName: 't2',
        selectedColumns: ['id'],
        distanceType: 'DOT_PRODUCT',
        topK: 7,
        vectorLength: 2,
        vertexAiEmbeddingModelName: m,
        additionalFilter: 'c1=c2',
      },
      'GOOGLE_STANDARD_SQL',
      true,
    );
    expect(c.req?.sql).toMatch(/SELECT id, DOT_PRODUCT\([\s\S]*FROM t2/);
    expect(c.req?.sql).toMatch(/WHERE c1=c2[\s\S]*DESC[\s\S]*LIMIT 7/);

    const a1 = await runVs({
      nearestNeighborsAlgorithm: ann,
      additionalFilter: 'a=1 OR b=2',
    });
    expect(a1.req?.sql).toMatch(/APPROX_COSINE_DISTANCE[\s\S]*1000/);
    const annFilter = 'embedding IS NOT NULL AND (a=1 OR b=2)';
    expect(a1.req?.sql).toContain(annFilter);

    const a2 = await runVs({
      nearestNeighborsAlgorithm: ann,
      numLeavesToSearch: 250,
      distanceType: 'EUCLIDEAN',
      topK: 3,
    });
    expect(a2.req?.sql).toMatch(/APPROX_EUCLIDEAN_DISTANCE[\s\S]*250/);
  });

  it('supports PG kNN and rejects PG ANN before embedding', async () => {
    embedContentMock.mockResolvedValue({embeddings: [{values: [0.7, 0.8]}]});
    const pgKnn = await runVs({distanceType: 'EUCLIDEAN'}, 'POSTGRESQL');
    expect(pgKnn.res).toEqual({status: 'SUCCESS', rows: [['doc', 0.12]]});
    expect(pgKnn.req?.sql).toContain('spanner.euclidean_distance(');
    const exp = buildExpectedEmbeddingParams('p1', [0.7, 0.8]);
    expect(pgKnn.req?.params).toEqual(exp);

    embedContentMock.mockReset();
    const pgAnn = await runVs({nearestNeighborsAlgorithm: ann}, 'POSTGRESQL');
    expect(pgAnn.res).toMatchObject({
      status: 'ERROR',
      error_details: expect.stringContaining('not supported for PostgreSQL'),
    });
    expect(embedContentMock).not.toHaveBeenCalled();
    expect(pgAnn.setup.closeDatabaseSpy).toHaveBeenCalledOnce();
  });

  it('returns ERROR when settings missing, invalid, or client fails', async () => {
    const withDb = vi.spyOn(SpannerClient.prototype, 'withDatabase');
    const call = (
      s?: SpannerToolSettings | {vectorStoreSettings: typeof baseVs},
    ) => vectorStoreSimilaritySearch({query: 'h', settings: s});
    const miss = {
      status: 'ERROR',
      error_details: 'Spanner vector store settings are not set.',
    };
    expect(await call()).toEqual(miss);
    expect(await call(new SpannerToolSettings())).toEqual(miss);
    const bad = await call({vectorStoreSettings: {...baseVs, vectorLength: 0}});
    expect(bad).toMatchObject({
      status: 'ERROR',
      error_details: expect.stringContaining('Invalid vector length'),
    });
    expect(withDb).not.toHaveBeenCalled();
    setupFakeSearchSdk({throwOnClient: new Error('Client failed')});
    expect(await call({vectorStoreSettings: baseVs})).toEqual({
      status: 'ERROR',
      error_details: 'Client failed',
    });
  });

  it('propagates AbortSignal before, during embed, and during stream', async () => {
    const err = new DOMException('Aborted', 'AbortError');
    const vs = (s: AbortSignal) =>
      vectorStoreSimilaritySearch(
        {query: 't', settings: {vectorStoreSettings: baseVs}},
        createMockToolContext(s),
      );
    const withDb = vi.spyOn(SpannerClient.prototype, 'withDatabase');
    const pre = new AbortController();
    pre.abort(err);
    await expect(vs(pre.signal)).rejects.toBe(err);
    expect(withDb).not.toHaveBeenCalled();

    const embCtrl = new AbortController();
    embedContentMock.mockImplementationOnce(() => {
      queueMicrotask(() => embCtrl.abort(err));
      return new Promise<EmbedContentResponse>(() => {});
    });
    const embSetup = setupFakeSearchSdk({dialect: 'GOOGLE_STANDARD_SQL'});
    await expect(vs(embCtrl.signal)).rejects.toBe(err);
    expect(embSetup.getSnapshotSpy).not.toHaveBeenCalled();

    vi.restoreAllMocks();
    embedContentMock.mockResolvedValue({embeddings: [{values: [0.1]}]});
    const stmCtrl = new AbortController();
    const stm = new MockControllableStream();
    setupFakeSearchSdk({
      dialect: 'GOOGLE_STANDARD_SQL',
      runStreamFactory: () => (queueMicrotask(() => stmCtrl.abort(err)), stm),
    });
    await expect(vs(stmCtrl.signal)).rejects.toBe(err);
    expect(stm.destroy).toHaveBeenCalledOnce();
  });
});
