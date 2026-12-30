/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  Context,
  createSession,
  GoogleTool,
  InputValidationError,
  InvocationContext,
  LlmAgent,
  PluginManager,
} from '@google/adk';
import {
  analyzeContribution,
  type AnalyzeContributionArgs,
  BIGQUERY_USER_AGENT,
  type BigQueryAuthClient,
  BigQueryClient,
  type BigQueryConnectionProperty,
  BigQueryCredentialsConfig,
  type BigQueryDryRunResult,
  type BigQueryJobReference,
  BigQueryToolConfig,
  type BigQueryToolConfigOptions,
  detectAnomalies,
  type DetectAnomaliesArgs,
  executeSql,
  type ExecuteSqlDryRunResult,
  type ExecuteSqlDryRunSuccessResult,
  type ExecuteSqlQueryResult,
  forecast,
  type ForecastArgs,
  getBigQueryClient,
  getDatasetInfo,
  getExecuteSql,
  getExecuteSqlDescription,
  getJobInfo,
  type GetJobInfoArgs,
  getJobInfoParameters,
  getTableInfo,
  type GoogleOAuthCredentials,
  listDatasetIds,
  listTableIds,
  WriteMode,
} from '@google/adk-integrations';
import {Type} from '@google/genai';
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';
import {
  ANALYZE_CONTRIBUTION_DESCRIPTION,
  analyzeContributionParameters,
  DETECT_ANOMALIES_DESCRIPTION,
  detectAnomaliesParameters,
  FORECAST_DESCRIPTION,
  forecastParameters,
} from '../../src/bigquery/query_tool.js';

import {
  assertSafeBigQueryJobId,
  type BigQuerySdkClient,
  type BigQuerySdkJob,
  type BigQuerySdkModule,
  type InternalGetBigQueryClientOptions,
} from '../../src/bigquery/client.js';

function createSessionToolContext(
  sessionId: string,
  initialState: Record<string, unknown> = {},
  options: {appName?: string; userId?: string; abortSignal?: AbortSignal} = {},
): Context {
  const session = createSession({
    id: sessionId,
    appName: options.appName ?? 'testApp',
    userId: options.userId ?? 'testUser',
    state: initialState,
  });
  const agent = new LlmAgent({
    name: 'bqQueryTestAgent',
    model: 'gemini-flash-latest',
  });
  const invocationContext = new InvocationContext({
    invocationId: `inv-${sessionId}`,
    agent,
    session,
    pluginManager: new PluginManager([]),
    abortSignal: options.abortSignal,
  });
  return new Context({
    invocationContext,
    functionCallId: `fc-${sessionId}`,
  });
}

vi.mock('@google-cloud/bigquery', () => {
  throw new Error("Cannot find package '@google-cloud/bigquery'");
});

describe('getBigQueryClient and BigQueryClient', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it('uses the given project and no default location', () => {
    vi.stubEnv('GOOGLE_CLOUD_PROJECT', '');
    const client = getBigQueryClient({
      projectId: 'test-gcp-project',
      credentials: {valid: true},
    });

    expect(client.projectId).toBe('test-gcp-project');
    expect(client.location).toBeUndefined();
  });

  it('falls back to GOOGLE_CLOUD_PROJECT when projectId is omitted', () => {
    vi.stubEnv('GOOGLE_CLOUD_PROJECT', 'env-gcp-project');
    const client = getBigQueryClient({
      credentials: {valid: true},
    });

    expect(client.projectId).toBe('env-gcp-project');
  });

  it('keeps a custom location', () => {
    const client = getBigQueryClient({
      projectId: 'test-gcp-project',
      credentials: {valid: true},
      location: 'us-central1',
    });

    expect(client.projectId).toBe('test-gcp-project');
    expect(client.location).toBe('us-central1');
  });

  it('sends the default user agent', () => {
    const client = getBigQueryClient({
      projectId: 'test-gcp-project',
      credentials: {valid: true},
    });

    expect(client.userAgent).toBe(BIGQUERY_USER_AGENT);
  });

  it('appends a custom user agent string', () => {
    const client = getBigQueryClient({
      projectId: 'test-gcp-project',
      credentials: {valid: true},
      userAgent: 'custom_user_agent',
    });

    expect(client.userAgent).toBe(`${BIGQUERY_USER_AGENT} custom_user_agent`);
  });

  it('appends each defined custom user agent from an array', () => {
    const client = getBigQueryClient({
      projectId: 'test-gcp-project',
      credentials: {valid: true},
      userAgent: ['custom_user_agent1', undefined, 'custom_user_agent2'],
    });

    expect(client.userAgent).toBe(
      `${BIGQUERY_USER_AGENT} custom_user_agent1 custom_user_agent2`,
    );
  });

  it('delegates SDK operations through sdkLoader', async () => {
    let capturedOptions: Record<string, unknown> | undefined;
    const querySpy = vi.fn(
      async (
        _options: unknown,
        _resultsOptions?: unknown,
      ): Promise<[Array<Record<string, unknown>>]> => [[{col: 'val'}]],
    );
    const fakeSdkClient: BigQuerySdkClient = {
      getDatasets: async () => [[{id: 'ds_a'}, {id: 'ds_b'}]],
      dataset: (datasetId: string) => ({
        id: datasetId,
        get: async () => [
          {id: datasetId},
          {kind: 'bigquery#dataset', id: `proj:${datasetId}`},
        ],
        getTables: async () => [[{id: 'tbl_1'}, {id: 'tbl_2'}]],
        table: (tableId: string) => ({
          id: tableId,
          get: async () => [
            {id: tableId},
            {kind: 'bigquery#table', id: `proj:${datasetId}.${tableId}`},
          ],
        }),
      }),
      query: querySpy,
      createQueryJob: async () => [
        {
          id: 'job-1',
          metadata: {statistics: {query: {statementType: 'SELECT'}}},
        },
      ],
    };

    const fakeModule: BigQuerySdkModule = {
      BigQuery: class {
        constructor(options: Record<string, unknown>) {
          capturedOptions = options;
          return fakeSdkClient;
        }
      } as unknown as BigQuerySdkModule['BigQuery'],
    };

    const clientOptions: InternalGetBigQueryClientOptions = {
      projectId: 'proj',
      location: 'US',
      credentials: {token: 'tok-123', valid: true},
      sdkLoader: async () => fakeModule,
    };
    const client = getBigQueryClient(clientOptions);

    const datasets = await client.listDatasets('proj');
    expect(datasets).toEqual([{datasetId: 'ds_a'}, {datasetId: 'ds_b'}]);
    expect(capturedOptions?.['projectId']).toBe('proj');
    expect(capturedOptions?.['location']).toBe('US');
    expect(capturedOptions?.['userAgent']).toBe(BIGQUERY_USER_AGENT);

    const dsInfo = await client.getDataset({
      projectId: 'proj',
      datasetId: 'ds_a',
    });
    expect(dsInfo).toEqual({kind: 'bigquery#dataset', id: 'proj:ds_a'});

    const tables = await client.listTables({
      projectId: 'proj',
      datasetId: 'ds_a',
    });
    expect(tables).toEqual([{tableId: 'tbl_1'}, {tableId: 'tbl_2'}]);

    const tblInfo = await client.getTable({
      projectId: 'proj',
      datasetId: 'ds_a',
      tableId: 'tbl_1',
    });
    expect(tblInfo).toEqual({kind: 'bigquery#table', id: 'proj:ds_a.tbl_1'});

    const rows = await client.query({
      query: 'SELECT 1',
      projectId: 'proj',
      maxResults: 10,
    });
    expect(rows).toEqual([{col: 'val'}]);
    expect(querySpy).toHaveBeenCalledWith(
      {
        query: 'SELECT 1',
        projectId: 'proj',
        location: 'US',
        maxResults: 10,
      },
      {maxResults: 10},
    );
    expect(capturedOptions?.['credentials']).toBeUndefined();
    const authClient = capturedOptions?.['authClient'] as {
      getRequestHeaders: () => Promise<Record<string, string>>;
    };
    await expect(authClient.getRequestHeaders()).resolves.toEqual({
      Authorization: 'Bearer tok-123',
    });
  });

  it('passes maxResults in the second query options argument and slices rows defensively', async () => {
    const querySpy = vi.fn(
      async (
        _options: unknown,
        _resultsOptions?: unknown,
      ): Promise<[Array<Record<string, unknown>>]> => [
        Array.from({length: 8}, (_, index) => ({id: index})),
      ],
    );
    const fakeSdkClient: BigQuerySdkClient = {
      getDatasets: async () => [[]],
      dataset: () => ({}),
      query: querySpy,
      createQueryJob: async () => [
        {
          id: 'job-1',
          metadata: {statistics: {query: {statementType: 'SELECT'}}},
        },
      ],
    };
    const fakeModule: BigQuerySdkModule = {
      BigQuery: class {
        constructor() {
          return fakeSdkClient;
        }
      } as unknown as BigQuerySdkModule['BigQuery'],
    };

    const clientOptions: InternalGetBigQueryClientOptions = {
      projectId: 'proj',
      sdkLoader: async () => fakeModule,
    };
    const client = getBigQueryClient(clientOptions);

    const rows = await client.query({
      query: 'SELECT id FROM tbl',
      maxResults: 3,
    });

    expect(querySpy).toHaveBeenCalledWith(
      {
        query: 'SELECT id FROM tbl',
        projectId: 'proj',
        location: undefined,
        maxResults: 3,
      },
      {maxResults: 3},
    );
    expect(rows).toEqual([{id: 0}, {id: 1}, {id: 2}]);
  });

  it('disables autoPaginate when maxResults is 0 or negative in query()', async () => {
    const querySpy = vi.fn(
      async (
        _options: unknown,
        _resultsOptions?: unknown,
      ): Promise<[Array<Record<string, unknown>>]> => [[{id: 0}, {id: 1}]],
    );
    const fakeSdkClient: BigQuerySdkClient = {
      getDatasets: async () => [[]],
      dataset: () => ({}),
      query: querySpy,
      createQueryJob: async () => [
        {
          id: 'job-1',
          metadata: {statistics: {query: {statementType: 'SELECT'}}},
        },
      ],
    };
    const fakeModule: BigQuerySdkModule = {
      BigQuery: class {
        constructor() {
          return fakeSdkClient;
        }
      } as unknown as BigQuerySdkModule['BigQuery'],
    };

    const client = getBigQueryClient({
      projectId: 'proj',
      sdkLoader: async () => fakeModule,
    } as InternalGetBigQueryClientOptions);

    const zeroRows = await client.query({
      query: 'SELECT id FROM tbl',
      maxResults: 0,
    });
    expect(querySpy).toHaveBeenCalledWith(
      {
        query: 'SELECT id FROM tbl',
        projectId: 'proj',
        location: undefined,
        maxResults: 0,
      },
      {maxResults: 0, autoPaginate: false},
    );
    expect(zeroRows).toEqual([]);

    const negativeRows = await client.query({
      query: 'SELECT id FROM tbl',
      maxResults: -5,
    });
    expect(querySpy).toHaveBeenLastCalledWith(
      {
        query: 'SELECT id FROM tbl',
        projectId: 'proj',
        location: undefined,
        maxResults: -5,
      },
      {maxResults: 0, autoPaginate: false},
    );
    expect(negativeRows).toEqual([]);
  });

  it('instantiates an SDK client with effective projectId when options.projectId differs in query()', async () => {
    const capturedProjectIds: Array<unknown> = [];
    const querySpy = vi.fn(
      async (): Promise<[Array<Record<string, unknown>>]> => [[{ok: true}]],
    );
    const fakeSdkClient: BigQuerySdkClient = {
      getDatasets: async () => [[]],
      dataset: () => ({}),
      query: querySpy,
      createQueryJob: async () => [
        {
          id: 'job-1',
          metadata: {statistics: {query: {statementType: 'SELECT'}}},
        },
      ],
    };
    const fakeModule: BigQuerySdkModule = {
      BigQuery: class {
        constructor(options?: Record<string, unknown>) {
          capturedProjectIds.push(options?.['projectId']);
          return fakeSdkClient;
        }
      } as unknown as BigQuerySdkModule['BigQuery'],
    };

    const client = getBigQueryClient({
      projectId: 'client-proj',
      sdkLoader: async () => fakeModule,
    } as InternalGetBigQueryClientOptions);

    const rows = await client.query({
      query: 'SELECT 1',
      projectId: 'override-proj',
    });

    expect(rows).toEqual([{ok: true}]);
    expect(capturedProjectIds).toEqual(['override-proj']);
    expect(querySpy).toHaveBeenCalledWith({
      query: 'SELECT 1',
      projectId: 'override-proj',
      location: undefined,
    });
  });

  it('passes getRequestHeaders-capable credentials directly as authClient', async () => {
    let capturedOptions: Record<string, unknown> | undefined;
    const fakeSdkClient: BigQuerySdkClient = {
      getDatasets: async () => [[{id: 'ds_1'}]],
      dataset: () => ({}),
      query: async () => [[]],
      createQueryJob: async () => [
        {
          id: 'job-1',
          metadata: {statistics: {query: {statementType: 'SELECT'}}},
        },
      ],
    };
    const fakeModule: BigQuerySdkModule = {
      BigQuery: class {
        constructor(options: Record<string, unknown>) {
          capturedOptions = options;
          return fakeSdkClient;
        }
      } as unknown as BigQuerySdkModule['BigQuery'],
    };
    const customAuthClient: BigQueryAuthClient = {
      getRequestHeaders: async () => ({Authorization: 'Bearer custom-auth'}),
    };

    const clientOptions: InternalGetBigQueryClientOptions = {
      projectId: 'proj',
      credentials: customAuthClient,
      sdkLoader: async () => fakeModule,
    };
    const client = getBigQueryClient(clientOptions);

    await client.listDatasets('proj');
    expect(capturedOptions?.['authClient']).toBe(customAuthClient);
  });

  it('throws when configured credentials provide neither a token nor getRequestHeaders', async () => {
    const fakeSdkClient: BigQuerySdkClient = {
      getDatasets: async () => [[]],
      dataset: () => ({}),
      query: async () => [[]],
      createQueryJob: async () => [
        {
          id: 'job-1',
          metadata: {statistics: {query: {statementType: 'SELECT'}}},
        },
      ],
    };
    const fakeModule: BigQuerySdkModule = {
      BigQuery: class {
        constructor() {
          return fakeSdkClient;
        }
      } as unknown as BigQuerySdkModule['BigQuery'],
    };

    const clientOptions: InternalGetBigQueryClientOptions = {
      projectId: 'proj',
      credentials: {valid: true},
      sdkLoader: async () => fakeModule,
    };
    const client = getBigQueryClient(clientOptions);

    await expect(client.listDatasets('proj')).rejects.toThrow(
      /Configured BigQuery credentials must provide a non-empty access token or a getRequestHeaders\(\) method/,
    );
  });

  it('throws a descriptive error when @google-cloud/bigquery is not installed', async () => {
    const client = getBigQueryClient({projectId: 'proj'});
    await expect(client.listDatasets('proj')).rejects.toThrow(
      /BigQuery integration requires the optional '@google-cloud\/bigquery' package/,
    );
  });

  it('performs a dry run via createQueryJob on BigQuerySdkClient', async () => {
    let capturedJobOptions: Record<string, unknown> | undefined;
    const fakeSdkClient: BigQuerySdkClient = {
      getDatasets: async () => [[]],
      dataset: () => ({}),
      query: async () => [[]],
      createQueryJob: async (options: Record<string, unknown>) => {
        capturedJobOptions = options;
        return [
          {
            id: 'job-123',
            metadata: {
              statistics: {
                query: {
                  statementType: 'SELECT',
                },
              },
            },
          },
        ];
      },
    };
    const fakeModule: BigQuerySdkModule = {
      BigQuery: class {
        constructor() {
          return fakeSdkClient;
        }
      } as unknown as BigQuerySdkModule['BigQuery'],
    };

    const client = getBigQueryClient({
      projectId: 'proj',
      location: 'US',
      sdkLoader: async () => fakeModule,
    } as InternalGetBigQueryClientOptions);

    const dryRunResult = await client.dryRun({
      query: 'SELECT 1',
    });

    expect(dryRunResult).toEqual({
      statementType: 'SELECT',
      apiResponse: {
        statistics: {
          query: {
            statementType: 'SELECT',
          },
        },
      },
    });
    expect(capturedJobOptions).toEqual({
      query: 'SELECT 1',
      dryRun: true,
      location: 'US',
    });
  });

  it('prefers createQueryJob apiResponse tuple element over job.metadata in dryRun', async () => {
    const rawApiResponse = {
      configuration: {
        dryRun: true,
        jobType: 'QUERY',
        query: {query: 'SELECT 1', useLegacySql: false},
      },
      jobReference: {projectId: 'proj', location: 'US'},
      statistics: {totalBytesProcessed: '1024'},
    };
    const fakeSdkClient: BigQuerySdkClient = {
      getDatasets: async () => [[]],
      dataset: () => ({}),
      query: async () => [[]],
      createQueryJob: async () => [
        {
          id: 'job-api-resp',
          metadata: {
            statistics: {
              query: {
                statementType: 'SELECT',
              },
            },
          },
        },
        rawApiResponse,
      ],
    };
    class FakeBigQuery implements BigQuerySdkClient {
      getDatasets = fakeSdkClient.getDatasets;
      dataset = fakeSdkClient.dataset;
      query = fakeSdkClient.query;
      createQueryJob = fakeSdkClient.createQueryJob;
    }
    const fakeModule: BigQuerySdkModule = {
      BigQuery: FakeBigQuery,
    };

    const client = getBigQueryClient({
      projectId: 'proj',
      sdkLoader: async () => fakeModule,
    } as InternalGetBigQueryClientOptions);

    const dryRunResult = await client.dryRun({query: 'SELECT 1'});

    expect(dryRunResult).toEqual({
      statementType: 'SELECT',
      apiResponse: rawApiResponse,
    });
  });

  it('instantiates an SDK client with effective projectId when options.projectId differs', async () => {
    let capturedClientOptions: Record<string, unknown> | undefined;
    const fakeSdkClient: BigQuerySdkClient = {
      getDatasets: async () => [[]],
      dataset: () => ({}),
      query: async () => [[]],
      createQueryJob: async () => [
        {
          id: 'job-1',
          metadata: {statistics: {query: {statementType: 'SELECT'}}},
        },
      ],
    };
    const fakeModule: BigQuerySdkModule = {
      BigQuery: class {
        constructor(options?: Record<string, unknown>) {
          capturedClientOptions = options;
          return fakeSdkClient;
        }
      } as unknown as BigQuerySdkModule['BigQuery'],
    };

    const client = getBigQueryClient({
      projectId: 'client-proj',
      location: 'US',
      sdkLoader: async () => fakeModule,
    } as InternalGetBigQueryClientOptions);

    await client.dryRun({
      query: 'SELECT 1',
      projectId: 'override-proj',
    });

    expect(capturedClientOptions?.['projectId']).toBe('override-proj');
  });

  it('propagates errors from createQueryJob during dryRun', async () => {
    const fakeSdkClient: BigQuerySdkClient = {
      getDatasets: async () => [[]],
      dataset: () => ({}),
      query: async () => [[]],
      createQueryJob: async () => {
        throw new Error('Dry run failed: table not found');
      },
    };
    const fakeModule: BigQuerySdkModule = {
      BigQuery: class {
        constructor() {
          return fakeSdkClient;
        }
      } as unknown as BigQuerySdkModule['BigQuery'],
    };

    const client = getBigQueryClient({
      projectId: 'proj',
      sdkLoader: async () => fakeModule,
    } as InternalGetBigQueryClientOptions);

    await expect(client.dryRun({query: 'SELECT 1'})).rejects.toThrow(
      'Dry run failed: table not found',
    );
  });

  it('forwards createSession and connectionProperties in dryRun and extracts sessionInfo and destinationTable', async () => {
    let capturedJobOptions: Record<string, unknown> | undefined;
    const connectionProperties: BigQueryConnectionProperty[] = [
      {key: 'session_id', value: 'bq-sess-123'},
    ];
    const fakeSdkClient: BigQuerySdkClient = {
      getDatasets: async () => [[]],
      dataset: () => ({}),
      query: async () => [[]],
      createQueryJob: async (options: Record<string, unknown>) => {
        capturedJobOptions = options;
        return [
          {
            id: 'job-456',
            metadata: {
              configuration: {
                query: {
                  destinationTable: {
                    projectId: 'proj',
                    datasetId: '_anonymous_dataset',
                    tableId: 'anon_table',
                  },
                },
              },
              statistics: {
                sessionInfo: {
                  sessionId: 'bq-sess-123',
                },
                query: {
                  statementType: 'CREATE_AS_SELECT',
                },
              },
            },
          },
        ];
      },
    };
    const fakeModule: BigQuerySdkModule = {
      BigQuery: class {
        constructor() {
          return fakeSdkClient;
        }
      } as unknown as BigQuerySdkModule['BigQuery'],
    };

    const client = getBigQueryClient({
      projectId: 'proj',
      location: 'US',
      sdkLoader: async () => fakeModule,
    } as InternalGetBigQueryClientOptions);

    const dryRunResult: BigQueryDryRunResult = await client.dryRun({
      query: 'CREATE TEMP TABLE my_table AS SELECT 1',
      createSession: true,
      connectionProperties,
    });

    expect(capturedJobOptions).toEqual({
      query: 'CREATE TEMP TABLE my_table AS SELECT 1',
      dryRun: true,
      location: 'US',
      createSession: true,
      connectionProperties,
    });
    expect(dryRunResult).toEqual({
      statementType: 'CREATE_AS_SELECT',
      sessionInfo: {sessionId: 'bq-sess-123'},
      destinationTable: {
        projectId: 'proj',
        datasetId: '_anonymous_dataset',
        tableId: 'anon_table',
      },
      apiResponse: {
        configuration: {
          query: {
            destinationTable: {
              projectId: 'proj',
              datasetId: '_anonymous_dataset',
              tableId: 'anon_table',
            },
          },
        },
        statistics: {
          sessionInfo: {
            sessionId: 'bq-sess-123',
          },
          query: {
            statementType: 'CREATE_AS_SELECT',
          },
        },
      },
    });
  });

  it('extracts ddlTargetTable as destinationTable when configuration.query.destinationTable is absent', async () => {
    const fakeSdkClient: BigQuerySdkClient = {
      getDatasets: async () => [[]],
      dataset: () => ({}),
      query: async () => [[]],
      createQueryJob: async () => [
        {
          id: 'job-789',
          metadata: {
            statistics: {
              query: {
                statementType: 'DROP_TABLE',
                ddlTargetTable: {
                  projectId: 'proj',
                  datasetId: '_anonymous_dataset',
                  tableId: 'my_table',
                },
              },
            },
          },
        },
      ],
    };
    const fakeModule: BigQuerySdkModule = {
      BigQuery: class {
        constructor() {
          return fakeSdkClient;
        }
      } as unknown as BigQuerySdkModule['BigQuery'],
    };

    const client = getBigQueryClient({
      projectId: 'proj',
      sdkLoader: async () => fakeModule,
    } as InternalGetBigQueryClientOptions);

    const dryRunResult = await client.dryRun({
      query: 'DROP TABLE my_table',
    });

    expect(dryRunResult).toEqual({
      statementType: 'DROP_TABLE',
      destinationTable: {
        projectId: 'proj',
        datasetId: '_anonymous_dataset',
        tableId: 'my_table',
      },
      apiResponse: {
        statistics: {
          query: {
            statementType: 'DROP_TABLE',
            ddlTargetTable: {
              projectId: 'proj',
              datasetId: '_anonymous_dataset',
              tableId: 'my_table',
            },
          },
        },
      },
    });
  });

  it('preserves undefined projectId when projectId and GOOGLE_CLOUD_PROJECT are omitted or empty', () => {
    vi.stubEnv('GOOGLE_CLOUD_PROJECT', '');
    expect(getBigQueryClient().projectId).toBeUndefined();
    expect(getBigQueryClient({projectId: ''}).projectId).toBeUndefined();
  });

  it.each(['proj:bad', 'proj..bad', 'proj?a=1', 'a'.repeat(129)])(
    'rejects invalid projectId %s across constructor and BigQueryClient methods without calling sdkLoader',
    async (invalidProjectId) => {
      const sdkLoader = vi.fn();

      expect(() =>
        getBigQueryClient({
          projectId: invalidProjectId,
          sdkLoader,
        } as InternalGetBigQueryClientOptions),
      ).toThrow(InputValidationError);

      const client = getBigQueryClient({
        projectId: 'valid-proj',
        sdkLoader,
      } as InternalGetBigQueryClientOptions);

      await expect(client.listDatasets(invalidProjectId)).rejects.toThrow(
        InputValidationError,
      );
      await expect(
        client.getDataset({projectId: invalidProjectId, datasetId: 'ds_1'}),
      ).rejects.toThrow(InputValidationError);
      await expect(
        client.listTables({projectId: invalidProjectId, datasetId: 'ds_1'}),
      ).rejects.toThrow(InputValidationError);
      await expect(
        client.getTable({
          projectId: invalidProjectId,
          datasetId: 'ds_1',
          tableId: 'tbl_1',
        }),
      ).rejects.toThrow(InputValidationError);
      await expect(
        client.query({query: 'SELECT 1', projectId: invalidProjectId}),
      ).rejects.toThrow(InputValidationError);
      await expect(
        client.dryRun({query: 'SELECT 1', projectId: invalidProjectId}),
      ).rejects.toThrow(InputValidationError);

      expect(sdkLoader).not.toHaveBeenCalled();
    },
  );

  it.each(['', 'bad-ds', 'ds.name', 'ds/a', 'a'.repeat(1025)])(
    'rejects invalid datasetId %j across BigQueryClient metadata methods without calling sdkLoader',
    async (invalidDatasetId) => {
      const sdkLoader = vi.fn();
      const client = getBigQueryClient({
        projectId: 'valid-proj',
        sdkLoader,
      } as InternalGetBigQueryClientOptions);

      await expect(
        client.getDataset({datasetId: invalidDatasetId}),
      ).rejects.toThrow(InputValidationError);
      await expect(
        client.listTables({datasetId: invalidDatasetId}),
      ).rejects.toThrow(InputValidationError);
      await expect(
        client.getTable({datasetId: invalidDatasetId, tableId: 'tbl_1'}),
      ).rejects.toThrow(InputValidationError);

      expect(sdkLoader).not.toHaveBeenCalled();
    },
  );

  it.each([
    '',
    'a'.repeat(1025),
    'tbl\x00x',
    'tbl\u0085x',
    'tbl\u009fx',
    'tbl/x',
    'tbl\\x',
    '.',
    'tbl..x',
    'tbl?x=1',
    'tbl#frag',
    'orders:getIamPolicy',
    'orders%2f%2e%2e%2fjobs',
  ])(
    'rejects invalid tableId %j in BigQueryClient.getTable without calling sdkLoader',
    async (invalidTableId) => {
      const sdkLoader = vi.fn();
      const client = getBigQueryClient({
        projectId: 'valid-proj',
        sdkLoader,
      } as InternalGetBigQueryClientOptions);

      await expect(
        client.getTable({datasetId: 'ds_1', tableId: invalidTableId}),
      ).rejects.toThrow(InputValidationError);

      expect(sdkLoader).not.toHaveBeenCalled();
    },
  );

  it('normalizes empty location strings to undefined in BigQueryClient', () => {
    expect(getBigQueryClient({projectId: 'proj', location: ''}).location).toBe(
      undefined,
    );
  });

  it.each(['bad location', 'us/central1', '   ', 'a'.repeat(65)])(
    'rejects invalid location %j across constructor, query, and dryRun without calling sdkLoader',
    async (invalidLocation) => {
      const sdkLoader = vi.fn();
      const invalidOptions: InternalGetBigQueryClientOptions = {
        projectId: 'valid-proj',
        location: invalidLocation,
        sdkLoader,
      };

      expect(() => getBigQueryClient(invalidOptions)).toThrow(
        InputValidationError,
      );

      const validOptions: InternalGetBigQueryClientOptions = {
        projectId: 'valid-proj',
        location: 'US',
        sdkLoader,
      };
      const client = getBigQueryClient(validOptions);

      await expect(
        client.query({query: 'SELECT 1', location: invalidLocation}),
      ).rejects.toThrow(InputValidationError);
      await expect(
        client.dryRun({query: 'SELECT 1', location: invalidLocation}),
      ).rejects.toThrow(InputValidationError);

      expect(sdkLoader).not.toHaveBeenCalled();
    },
  );

  it('forwards per-call location overrides in query and dryRun while treating empty location as unset', async () => {
    const querySpy = vi.fn(
      async (): Promise<[Array<Record<string, unknown>>]> => [[{ok: 1}]],
    );
    const createQueryJobSpy = vi.fn(
      async (_options: Record<string, unknown>): Promise<[BigQuerySdkJob]> => [
        {
          id: 'job-1',
          metadata: {statistics: {query: {statementType: 'SELECT'}}},
        },
      ],
    );
    class FakeBigQuery implements BigQuerySdkClient {
      getDatasets = async (): Promise<[[]]> => [[]];
      dataset = () => ({});
      query = querySpy;
      createQueryJob = createQueryJobSpy;
    }
    const fakeModule: BigQuerySdkModule = {BigQuery: FakeBigQuery};
    const clientOptions: InternalGetBigQueryClientOptions = {
      projectId: 'proj',
      location: 'US',
      sdkLoader: async () => fakeModule,
    };

    const client = getBigQueryClient(clientOptions);

    await client.dryRun({query: 'SELECT 1', location: 'EU'});
    expect(createQueryJobSpy).toHaveBeenLastCalledWith({
      query: 'SELECT 1',
      dryRun: true,
      location: 'EU',
    });

    await client.dryRun({query: 'SELECT 1', location: ''});
    expect(createQueryJobSpy).toHaveBeenLastCalledWith({
      query: 'SELECT 1',
      dryRun: true,
      location: 'US',
    });

    await client.query({query: 'SELECT 1', location: 'EU'});
    expect(querySpy).toHaveBeenLastCalledWith({
      query: 'SELECT 1',
      projectId: 'proj',
      location: 'EU',
    });
  });

  it.each<{
    method: string;
    invoke: (client: BigQueryClient, projectId?: string) => Promise<unknown>;
  }>([
    {method: 'listDatasets', invoke: (c, p) => c.listDatasets(p)},
    {
      method: 'getDataset',
      invoke: (c, p) => c.getDataset({projectId: p, datasetId: 'ds1'}),
    },
    {
      method: 'listTables',
      invoke: (c, p) => c.listTables({projectId: p, datasetId: 'ds1'}),
    },
    {
      method: 'getTable',
      invoke: (c, p) =>
        c.getTable({projectId: p, datasetId: 'ds1', tableId: 'tbl1'}),
    },
  ])(
    'forwards effectiveProjectId to getSdkClient in $method',
    async ({invoke}) => {
      const capturedProjectIds: unknown[] = [];
      class FakeBigQuery implements BigQuerySdkClient {
        constructor(options: Record<string, unknown>) {
          capturedProjectIds.push(options['projectId']);
        }
        getDatasets = async (): Promise<[[]]> => [[]];
        dataset = () => ({});
        query = async (): Promise<[[]]> => [[]];
        createQueryJob = async (): Promise<[BigQuerySdkJob]> => [{id: 'job-1'}];
      }
      const clientOptions: InternalGetBigQueryClientOptions = {
        projectId: 'client-proj',
        sdkLoader: async () => ({BigQuery: FakeBigQuery}),
      };
      const client = getBigQueryClient(clientOptions);

      await invoke(client, 'override-proj');
      await invoke(client, 'override-proj');
      await invoke(client);

      expect(capturedProjectIds).toEqual(['override-proj', 'client-proj']);
    },
  );

  it('validates job IDs and delegates getJob with overrides and fallbacks', async () => {
    const projects: unknown[] = [];
    const mk = (
      job?: BigQuerySdkClient['job'],
      location?: string,
      sdkLoader?: InternalGetBigQueryClientOptions['sdkLoader'],
    ) => {
      class Fake implements BigQuerySdkClient {
        constructor(o: Record<string, unknown>) {
          projects.push(o['projectId']);
        }
        getDatasets = async (): Promise<[[]]> => [[]];
        dataset = () => ({});
        query = async (): Promise<[[]]> => [[]];
        createQueryJob = async (): Promise<[BigQuerySdkJob]> => [{id: 'j'}];
        job = job;
      }
      const opts: InternalGetBigQueryClientOptions = {
        projectId: 'p0',
        location,
        sdkLoader: sdkLoader ?? (async () => ({BigQuery: Fake})),
      };
      return getBigQueryClient(opts);
    };

    expect(assertSafeBigQueryJobId('bquxjob_1234')).toBe('bquxjob_1234');
    expect(assertSafeBigQueryJobId('j'.repeat(1024))).toBe('j'.repeat(1024));
    const badIds = [
      '',
      'j'.repeat(1025),
      ...'job.1|.|..|p:US.j|j:cancel|j/1|j\\1|j?x=1|j#f|j%20|j 1|j\x001|j\n1|j\x7f1'.split(
        '|',
      ),
      123,
      null,
      undefined,
    ];
    for (const bad of badIds)
      expect(() => assertSafeBigQueryJobId(bad, 'job_id')).toThrow(
        InputValidationError,
      );

    const jobs: Record<string, BigQuerySdkJob> = {
      api: {get: async () => [{metadata: {id: 'r'}}, {id: 'api'}]},
      resolved: {get: async () => [{metadata: {id: 'r'}}]},
      meta: {getMetadata: async () => [{id: 'm'}, {statusCode: 200}]},
      static: {metadata: {id: 's'}},
      empty: {},
    };
    const jobSpy = vi.fn((id: string) => jobs[id] ?? {});
    const client = mk(jobSpy, 'US');
    const ref: BigQueryJobReference = {
      projectId: 'p2',
      jobId: 'api',
      location: 'EU',
    };
    const cases: Array<[BigQueryJobReference, Record<string, unknown>]> = [
      [ref, {id: 'api'}],
      [{jobId: 'resolved', location: ''}, {id: 'r'}],
      [{jobId: 'meta'}, {id: 'm'}],
      [{jobId: 'static'}, {id: 's'}],
      [{jobId: 'empty'}, {}],
    ];
    for (const [r, exp] of cases) expect(await client.getJob(r)).toEqual(exp);
    expect(projects).toEqual(['p2', 'p0']);
    expect(jobSpy).toHaveBeenNthCalledWith(1, 'api', {location: 'EU'});
    expect(jobSpy).toHaveBeenNthCalledWith(2, 'resolved', {location: 'US'});
    const noLoc = vi.fn(() => ({metadata: {id: 's'}}));
    expect(await mk(noLoc).getJob({jobId: 'j1'})).toEqual({id: 's'});
    expect(noLoc).toHaveBeenCalledWith('j1', undefined);
    await expect(mk().getJob({jobId: 'j1'})).rejects.toThrow(
      'does not support job().',
    );
    const sdkLoader = vi.fn();
    const guarded = mk(undefined, 'US', sdkLoader);
    for (const r of [
      {projectId: 'p:bad', jobId: 'j'},
      {location: 'bad loc', jobId: 'j'},
      {jobId: 'p:US.j'},
    ]) {
      await expect(guarded.getJob(r)).rejects.toThrow(InputValidationError);
    }
    expect(sdkLoader).not.toHaveBeenCalled();
  });

  it('sends maximumBytesBilled as a decimal string on query() and labels on query() and dryRun()', async () => {
    const querySpy = vi.fn(async (): Promise<[[]]> => [[]]);
    const createQueryJobSpy = vi.fn(async (): Promise<[BigQuerySdkJob]> => [
      {id: 'job-1'},
    ]);
    class FakeBigQuery implements BigQuerySdkClient {
      getDatasets = async (): Promise<[[]]> => [[]];
      dataset = () => ({});
      query = querySpy;
      createQueryJob = createQueryJobSpy;
    }
    const clientOptions: InternalGetBigQueryClientOptions = {
      projectId: 'client-proj',
      sdkLoader: async () => ({BigQuery: FakeBigQuery}),
    };
    const client = getBigQueryClient(clientOptions);
    const labels = {'adk-bigquery-tool': 'execute_sql'};
    const options = {query: 'SELECT 1', maximumBytesBilled: 11_000_000, labels};

    await client.query(options);
    await client.dryRun(options);

    expect(querySpy).toHaveBeenCalledWith({
      query: 'SELECT 1',
      projectId: 'client-proj',
      maximumBytesBilled: '11000000',
      labels,
    });
    expect(createQueryJobSpy).toHaveBeenCalledWith({
      query: 'SELECT 1',
      dryRun: true,
      labels,
    });
  });
});

describe('BigQuery metadata tools', () => {
  const mockCredentials: GoogleOAuthCredentials = {
    token: 'test-token',
    valid: true,
  };

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('lists dataset ids with the given credentials', async () => {
    const spy = vi
      .spyOn(BigQueryClient.prototype, 'listDatasets')
      .mockImplementation(async function (
        this: BigQueryClient,
        projectId?: string,
      ) {
        expect(this.projectId).toBe('my_project_id');
        expect(this.credentials).toBe(mockCredentials);
        expect(this.userAgent).toBe(`${BIGQUERY_USER_AGENT} list_dataset_ids`);
        expect(projectId).toBe('my_project_id');
        return [{datasetId: 'dataset1'}, {datasetId: 'dataset2'}];
      });

    const result = await listDatasetIds({
      project_id: 'my_project_id',
      credentials: mockCredentials,
    });
    expect(result).toEqual(['dataset1', 'dataset2']);
    expect(spy).toHaveBeenCalledOnce();
  });

  it('returns structured error when listDatasetIds fails', async () => {
    vi.spyOn(BigQueryClient.prototype, 'listDatasets').mockRejectedValue(
      new Error('Permission denied on project'),
    );

    const result = await listDatasetIds({
      project_id: 'my_project_id',
      credentials: mockCredentials,
    });
    expect(result).toEqual({
      status: 'ERROR',
      error_details: 'Permission denied on project',
    });
  });

  it('gets dataset metadata with the given credentials', async () => {
    const datasetMetadata = {
      kind: 'bigquery#dataset',
      id: 'my_project_id:my_dataset_id',
      location: 'US',
    };
    const spy = vi
      .spyOn(BigQueryClient.prototype, 'getDataset')
      .mockImplementation(async function (this: BigQueryClient, ref) {
        expect(this.projectId).toBe('my_project_id');
        expect(this.credentials).toBe(mockCredentials);
        expect(this.userAgent).toBe(`${BIGQUERY_USER_AGENT} get_dataset_info`);
        expect(ref).toEqual({
          projectId: 'my_project_id',
          datasetId: 'my_dataset_id',
        });
        return datasetMetadata;
      });

    const result = await getDatasetInfo({
      project_id: 'my_project_id',
      dataset_id: 'my_dataset_id',
      credentials: mockCredentials,
    });
    expect(result).toEqual(datasetMetadata);
    expect(spy).toHaveBeenCalledOnce();
  });

  it('returns structured error when getDatasetInfo fails', async () => {
    vi.spyOn(BigQueryClient.prototype, 'getDataset').mockRejectedValue(
      new Error('Dataset not found'),
    );

    const result = await getDatasetInfo({
      project_id: 'my_project_id',
      dataset_id: 'missing_dataset',
      credentials: mockCredentials,
    });
    expect(result).toEqual({
      status: 'ERROR',
      error_details: 'Dataset not found',
    });
  });

  it('lists table ids with the given credentials', async () => {
    const spy = vi
      .spyOn(BigQueryClient.prototype, 'listTables')
      .mockImplementation(async function (this: BigQueryClient, ref) {
        expect(this.projectId).toBe('my_project_id');
        expect(this.credentials).toBe(mockCredentials);
        expect(this.userAgent).toBe(`${BIGQUERY_USER_AGENT} list_table_ids`);
        expect(ref).toEqual({
          projectId: 'my_project_id',
          datasetId: 'my_dataset_id',
        });
        return [{tableId: 'table1'}, {tableId: 'table2'}];
      });

    const result = await listTableIds({
      project_id: 'my_project_id',
      dataset_id: 'my_dataset_id',
      credentials: mockCredentials,
    });
    expect(result).toEqual(['table1', 'table2']);
    expect(spy).toHaveBeenCalledOnce();
  });

  it('returns structured error when listTableIds fails', async () => {
    vi.spyOn(BigQueryClient.prototype, 'listTables').mockRejectedValue(
      new Error('Failed to list tables'),
    );

    const result = await listTableIds({
      project_id: 'my_project_id',
      dataset_id: 'my_dataset_id',
      credentials: mockCredentials,
    });
    expect(result).toEqual({
      status: 'ERROR',
      error_details: 'Failed to list tables',
    });
  });

  it('gets table metadata with the given credentials', async () => {
    const tableMetadata = {
      kind: 'bigquery#table',
      id: 'my_project_id:my_dataset_id.my_table_id',
      numRows: '344',
    };
    const spy = vi
      .spyOn(BigQueryClient.prototype, 'getTable')
      .mockImplementation(async function (this: BigQueryClient, ref) {
        expect(this.projectId).toBe('my_project_id');
        expect(this.credentials).toBe(mockCredentials);
        expect(this.userAgent).toBe(`${BIGQUERY_USER_AGENT} get_table_info`);
        expect(ref).toEqual({
          projectId: 'my_project_id',
          datasetId: 'my_dataset_id',
          tableId: 'my_table_id',
        });
        return tableMetadata;
      });

    const result = await getTableInfo({
      project_id: 'my_project_id',
      dataset_id: 'my_dataset_id',
      table_id: 'my_table_id',
      credentials: mockCredentials,
    });
    expect(result).toEqual(tableMetadata);
    expect(spy).toHaveBeenCalledOnce();
  });

  it('returns structured error when getTableInfo fails', async () => {
    vi.spyOn(BigQueryClient.prototype, 'getTable').mockRejectedValue(
      new Error('Table not found'),
    );

    const result = await getTableInfo({
      project_id: 'my_project_id',
      dataset_id: 'my_dataset_id',
      table_id: 'missing_table',
      credentials: mockCredentials,
    });
    expect(result).toEqual({
      status: 'ERROR',
      error_details: 'Table not found',
    });
  });

  it.each(['proj:bad', 'proj..bad', 'proj?a=1', 'a'.repeat(129)])(
    'rejects invalid project_id %s across all metadata tools without calling BigQueryClient methods',
    async (invalidProjectId) => {
      const listDatasetsSpy = vi.spyOn(
        BigQueryClient.prototype,
        'listDatasets',
      );
      const getDatasetSpy = vi.spyOn(BigQueryClient.prototype, 'getDataset');
      const listTablesSpy = vi.spyOn(BigQueryClient.prototype, 'listTables');
      const getTableSpy = vi.spyOn(BigQueryClient.prototype, 'getTable');
      const getJobSpy = vi.spyOn(BigQueryClient.prototype, 'getJob');

      const results = await Promise.all([
        listDatasetIds({
          project_id: invalidProjectId,
          credentials: mockCredentials,
        }),
        getDatasetInfo({
          project_id: invalidProjectId,
          dataset_id: 'valid_ds',
          credentials: mockCredentials,
        }),
        listTableIds({
          project_id: invalidProjectId,
          dataset_id: 'valid_ds',
          credentials: mockCredentials,
        }),
        getTableInfo({
          project_id: invalidProjectId,
          dataset_id: 'valid_ds',
          table_id: 'valid_tbl',
          credentials: mockCredentials,
        }),
        getJobInfo({
          project_id: invalidProjectId,
          job_id: 'valid_job',
          credentials: mockCredentials,
        }),
      ]);

      for (const result of results) {
        expect(result).toEqual({
          status: 'ERROR',
          error_details: expect.stringMatching(/^Invalid project_id:/),
        });
      }
      expect(listDatasetsSpy).not.toHaveBeenCalled();
      expect(getDatasetSpy).not.toHaveBeenCalled();
      expect(listTablesSpy).not.toHaveBeenCalled();
      expect(getTableSpy).not.toHaveBeenCalled();
      expect(getJobSpy).not.toHaveBeenCalled();
    },
  );

  it.each(['', 'bad-ds', 'ds.name', 'ds/a', 'a'.repeat(1025)])(
    'rejects invalid dataset_id %j across metadata tools without calling BigQueryClient methods',
    async (invalidDatasetId) => {
      const getDatasetSpy = vi.spyOn(BigQueryClient.prototype, 'getDataset');
      const listTablesSpy = vi.spyOn(BigQueryClient.prototype, 'listTables');
      const getTableSpy = vi.spyOn(BigQueryClient.prototype, 'getTable');

      const results = await Promise.all([
        getDatasetInfo({
          project_id: 'my-project',
          dataset_id: invalidDatasetId,
          credentials: mockCredentials,
        }),
        listTableIds({
          project_id: 'my-project',
          dataset_id: invalidDatasetId,
          credentials: mockCredentials,
        }),
        getTableInfo({
          project_id: 'my-project',
          dataset_id: invalidDatasetId,
          table_id: 'valid_tbl',
          credentials: mockCredentials,
        }),
      ]);

      for (const result of results) {
        expect(result).toEqual({
          status: 'ERROR',
          error_details: expect.stringMatching(/dataset_id/),
        });
      }
      expect(getDatasetSpy).not.toHaveBeenCalled();
      expect(listTablesSpy).not.toHaveBeenCalled();
      expect(getTableSpy).not.toHaveBeenCalled();
    },
  );

  it.each([
    '',
    'a'.repeat(1025),
    'tbl\x00x',
    'tbl\u0085x',
    'tbl\u009fx',
    'tbl/x',
    'tbl\\x',
    '.',
    'tbl..x',
    'tbl?x=1',
    'tbl#frag',
    'orders:getIamPolicy',
    'orders%2f%2e%2e%2fjobs',
  ])(
    'rejects invalid table_id %j in getTableInfo without calling BigQueryClient.getTable',
    async (invalidTableId) => {
      const getTableSpy = vi.spyOn(BigQueryClient.prototype, 'getTable');

      const result = await getTableInfo({
        project_id: 'my-project',
        dataset_id: 'valid_ds',
        table_id: invalidTableId,
        credentials: mockCredentials,
      });

      expect(result).toEqual({
        status: 'ERROR',
        error_details: expect.stringMatching(/table_id/),
      });
      expect(getTableSpy).not.toHaveBeenCalled();
    },
  );

  it('accepts 1024-character dataset_id and table_id and partition-suffixed table_id', async () => {
    const maxDatasetId = 'd'.repeat(1024);
    const maxTableId = 't'.repeat(1024);
    const partitionTableId = 'events$20250101';

    const getDatasetSpy = vi
      .spyOn(BigQueryClient.prototype, 'getDataset')
      .mockResolvedValue({id: `my-project:${maxDatasetId}`});
    const getTableSpy = vi
      .spyOn(BigQueryClient.prototype, 'getTable')
      .mockResolvedValue({id: 'ok'});

    const datasetResult = await getDatasetInfo({
      project_id: 'my-project',
      dataset_id: maxDatasetId,
      credentials: mockCredentials,
    });
    expect(datasetResult).toEqual({id: `my-project:${maxDatasetId}`});
    expect(getDatasetSpy).toHaveBeenCalledOnce();

    const maxTableResult = await getTableInfo({
      project_id: 'my-project',
      dataset_id: maxDatasetId,
      table_id: maxTableId,
      credentials: mockCredentials,
    });
    expect(maxTableResult).toEqual({id: 'ok'});

    const partitionTableResult = await getTableInfo({
      project_id: 'my-project',
      dataset_id: 'analytics',
      table_id: partitionTableId,
      credentials: mockCredentials,
    });
    expect(partitionTableResult).toEqual({id: 'ok'});
    expect(getTableSpy).toHaveBeenCalledTimes(2);
    expect(getTableSpy).toHaveBeenLastCalledWith({
      projectId: 'my-project',
      datasetId: 'analytics',
      tableId: partitionTableId,
    });
  });

  it('forwards settings.location and settings.applicationName across all metadata tools', async () => {
    const settings = new BigQueryToolConfig({
      applicationName: 'my-agent',
      location: 'us-central1',
    });

    const listDatasetsSpy = vi
      .spyOn(BigQueryClient.prototype, 'listDatasets')
      .mockImplementation(async function (this: BigQueryClient) {
        expect(this.projectId).toBe('my_project_id');
        expect(this.location).toBe('us-central1');
        expect(this.userAgent).toBe(
          `${BIGQUERY_USER_AGENT} my-agent list_dataset_ids`,
        );
        return [{datasetId: 'ds1'}];
      });
    const getDatasetSpy = vi
      .spyOn(BigQueryClient.prototype, 'getDataset')
      .mockImplementation(async function (this: BigQueryClient) {
        expect(this.projectId).toBe('my_project_id');
        expect(this.location).toBe('us-central1');
        expect(this.userAgent).toBe(
          `${BIGQUERY_USER_AGENT} my-agent get_dataset_info`,
        );
        return {id: 'ds1'};
      });
    const listTablesSpy = vi
      .spyOn(BigQueryClient.prototype, 'listTables')
      .mockImplementation(async function (this: BigQueryClient) {
        expect(this.projectId).toBe('my_project_id');
        expect(this.location).toBe('us-central1');
        expect(this.userAgent).toBe(
          `${BIGQUERY_USER_AGENT} my-agent list_table_ids`,
        );
        return [{tableId: 'tbl1'}];
      });
    const getTableSpy = vi
      .spyOn(BigQueryClient.prototype, 'getTable')
      .mockImplementation(async function (this: BigQueryClient) {
        expect(this.projectId).toBe('my_project_id');
        expect(this.location).toBe('us-central1');
        expect(this.userAgent).toBe(
          `${BIGQUERY_USER_AGENT} my-agent get_table_info`,
        );
        return {id: 'tbl1'};
      });
    const getJobSpy = vi
      .spyOn(BigQueryClient.prototype, 'getJob')
      .mockImplementation(async function (this: BigQueryClient) {
        expect(this.projectId).toBe('my_project_id');
        expect(this.location).toBe('us-central1');
        expect(this.userAgent).toBe(
          `${BIGQUERY_USER_AGENT} my-agent get_job_info`,
        );
        return {id: 'job1'};
      });

    await expect(
      listDatasetIds({
        project_id: 'my_project_id',
        credentials: mockCredentials,
        settings,
      }),
    ).resolves.toEqual(['ds1']);
    await expect(
      getDatasetInfo({
        project_id: 'my_project_id',
        dataset_id: 'ds1',
        credentials: mockCredentials,
        settings,
      }),
    ).resolves.toEqual({id: 'ds1'});
    await expect(
      listTableIds({
        project_id: 'my_project_id',
        dataset_id: 'ds1',
        credentials: mockCredentials,
        settings,
      }),
    ).resolves.toEqual(['tbl1']);
    await expect(
      getTableInfo({
        project_id: 'my_project_id',
        dataset_id: 'ds1',
        table_id: 'tbl1',
        credentials: mockCredentials,
        settings,
      }),
    ).resolves.toEqual({id: 'tbl1'});
    await expect(
      getJobInfo({
        project_id: 'my_project_id',
        job_id: 'job1',
        credentials: mockCredentials,
        settings,
      }),
    ).resolves.toEqual({id: 'job1'});

    expect(listDatasetsSpy).toHaveBeenCalledOnce();
    expect(getDatasetSpy).toHaveBeenCalledOnce();
    expect(listTablesSpy).toHaveBeenCalledOnce();
    expect(getTableSpy).toHaveBeenCalledOnce();
    expect(getJobSpy).toHaveBeenCalledOnce();
  });

  it('prefers settings over deprecated config and validates plain metadata tool options', async () => {
    const listDatasetsSpy = vi
      .spyOn(BigQueryClient.prototype, 'listDatasets')
      .mockImplementation(async function (this: BigQueryClient) {
        expect(this.location).toBe('US');
        expect(this.userAgent).toBe(
          `${BIGQUERY_USER_AGENT} primary-agent list_dataset_ids`,
        );
        return [];
      });

    await expect(
      listDatasetIds({
        project_id: 'my_project_id',
        credentials: mockCredentials,
        settings: {applicationName: 'primary-agent', location: 'US'},
        config: {applicationName: 'ignored-agent', location: 'EU'},
      }),
    ).resolves.toEqual([]);
    expect(listDatasetsSpy).toHaveBeenCalledOnce();

    listDatasetsSpy.mockClear();
    const invalidResult = await listDatasetIds({
      project_id: 'my_project_id',
      credentials: mockCredentials,
      settings: {applicationName: 'invalid agent'},
    });
    expect(invalidResult).toEqual({
      status: 'ERROR',
      error_details: 'Application name should not contain spaces.',
    });
    expect(listDatasetsSpy).not.toHaveBeenCalled();

    const getTableSpy = vi.spyOn(BigQueryClient.prototype, 'getTable');
    const invalidLocationResult = await getTableInfo({
      project_id: 'my_project_id',
      dataset_id: 'ds1',
      table_id: 'tbl1',
      credentials: mockCredentials,
      config: {location: 'bad location'},
    });
    expect(invalidLocationResult).toEqual({
      status: 'ERROR',
      error_details: expect.stringMatching(/Invalid location/),
    });
    expect(getTableSpy).not.toHaveBeenCalled();
  });

  it('ignores model-supplied plain config on metadata GoogleTool wrappers', async () => {
    const listDatasetsSpy = vi
      .spyOn(BigQueryClient.prototype, 'listDatasets')
      .mockImplementation(async function (this: BigQueryClient) {
        expect(this.location).toBeUndefined();
        expect(this.userAgent).toBe(`${BIGQUERY_USER_AGENT} list_dataset_ids`);
        return [{datasetId: 'ds1'}];
      });

    const rawSchema = {
      type: Type.OBJECT,
      properties: {project_id: {type: Type.STRING}},
    };
    const metaTool = new GoogleTool<typeof rawSchema, BigQueryToolConfig>({
      name: 'list_dataset_ids',
      description: 'List datasets',
      parameters: rawSchema,
      execute: (input, toolContext) =>
        listDatasetIds(
          {
            project_id: String(input['project_id']),
            settings: input.settings,
            config: input['config'] as BigQueryToolConfig | undefined,
          },
          toolContext,
        ),
    });

    const result = await metaTool.runAsync({
      args: {
        project_id: 'my_project_id',
        config: {applicationName: 'spoofed-agent', location: 'EU'},
      },
      toolContext: createSessionToolContext('meta-spoofed-config'),
    });
    expect(result).toEqual(['ds1']);
    expect(listDatasetsSpy).toHaveBeenCalledOnce();
  });

  it('exports getJobInfoParameters, gets job metadata with env fallback, and handles errors/abort', async () => {
    expect(
      getJobInfoParameters.parse({project_id: 'p', job_id: 'j'}).job_id,
    ).toBe('j');
    expect(() => getJobInfoParameters.parse({project_id: 'p'})).toThrow();
    const seen: Array<string | undefined> = [];
    const spy = vi
      .spyOn(BigQueryClient.prototype, 'getJob')
      .mockImplementation(
        async (r) => (
          seen.push(r.projectId),
          {id: `${r.projectId ?? 'none'}:${r.jobId}`}
        ),
      );
    try {
      vi.stubEnv('GOOGLE_CLOUD_PROJECT', 'env-p');
      const args: GetJobInfoArgs = {
        project_id: 'p',
        job_id: 'j1',
        credentials: mockCredentials,
      };
      expect(await getJobInfo(args)).toEqual({id: 'p:j1'});
      expect(await getJobInfo({job_id: 'j2'})).toEqual({id: 'env-p:j2'});
      expect(await getJobInfo({project_id: '', job_id: 'j3'})).toEqual({
        id: 'env-p:j3',
      });
      vi.stubEnv('GOOGLE_CLOUD_PROJECT', '');
      expect(await getJobInfo({job_id: 'j4'})).toEqual({id: 'none:j4'});
      expect(seen).toEqual(['p', 'env-p', 'env-p', undefined]);
    } finally {
      vi.unstubAllEnvs();
    }
    const invalid = await getJobInfo({project_id: 'p', job_id: 'p:US.j'});
    expect(invalid).toEqual({
      status: 'ERROR',
      error_details: expect.stringMatching(/job_id/),
    });
    expect(spy).toHaveBeenCalledTimes(4);
    spy.mockRejectedValueOnce(new Error('Not found'));
    expect(await getJobInfo({project_id: 'p', job_id: 'm'})).toEqual({
      status: 'ERROR',
      error_details: 'Not found',
    });
    const ctl = new AbortController();
    const reason = new DOMException('Aborted', 'AbortError');
    spy.mockImplementationOnce(async () => (ctl.abort(reason), {}));
    const ctx = createSessionToolContext('ja', {}, {abortSignal: ctl.signal});
    await expect(getJobInfo({project_id: 'p', job_id: 'j1'}, ctx)).rejects.toBe(
      reason,
    );
  });
});

describe('executeSql query tool', () => {
  const mockCredentials: GoogleOAuthCredentials = {
    token: 'test-token',
    valid: true,
  };

  beforeEach(() => {
    vi.spyOn(BigQueryClient.prototype, 'dryRun').mockResolvedValue({
      statementType: 'SELECT',
    });
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it('executes SQL and returns rows without truncation flag when fewer than 50 rows', async () => {
    const sampleRows = [
      {island: 'Dream', population: 124},
      {island: 'Biscoe', population: 168},
    ];
    const spy = vi
      .spyOn(BigQueryClient.prototype, 'query')
      .mockImplementation(async function (this: BigQueryClient, opts) {
        expect(this.projectId).toBe('my_project');
        expect(this.credentials).toBe(mockCredentials);
        expect(this.userAgent).toBe(`${BIGQUERY_USER_AGENT} execute_sql`);
        expect(opts).toEqual({
          query: 'SELECT island, population FROM penguins',
          projectId: 'my_project',
          maxResults: 50,
          labels: {'adk-bigquery-tool': 'execute_sql'},
        });
        return sampleRows;
      });

    const result = await executeSql({
      project_id: 'my_project',
      query: 'SELECT island, population FROM penguins',
      credentials: mockCredentials,
    });

    expect(result).toEqual({status: 'SUCCESS', rows: sampleRows});
    expect('result_is_likely_truncated' in result).toBe(false);
    expect(spy).toHaveBeenCalledOnce();
  });

  it('sets result_is_likely_truncated to true when 50 rows are returned', async () => {
    const fiftyRows = Array.from({length: 50}, (_, index) => ({id: index}));
    vi.spyOn(BigQueryClient.prototype, 'query').mockResolvedValue(fiftyRows);

    const result = await executeSql({
      project_id: 'my_project',
      query: 'SELECT id FROM large_table',
      credentials: mockCredentials,
    });

    expect(result).toEqual({
      status: 'SUCCESS',
      rows: fiftyRows,
      result_is_likely_truncated: true,
    });
  });

  it('respects custom config.maxQueryResultRows for maxResults and truncation flag', async () => {
    const tenRows = Array.from({length: 10}, (_, index) => ({id: index}));
    const querySpy = vi
      .spyOn(BigQueryClient.prototype, 'query')
      .mockResolvedValue(tenRows);

    const result = await executeSql({
      project_id: 'my-project',
      query: 'SELECT id FROM largeTable',
      credentials: mockCredentials,
      config: {maxQueryResultRows: 10},
    });

    expect(querySpy).toHaveBeenCalledWith({
      query: 'SELECT id FROM largeTable',
      projectId: 'my-project',
      maxResults: 10,
      labels: {'adk-bigquery-tool': 'execute_sql'},
    });
    expect(result).toEqual({
      status: 'SUCCESS',
      rows: tenRows,
      result_is_likely_truncated: true,
    });
  });

  it.each([0, -1, 1.5, Number.NaN])(
    'returns ERROR when config.maxQueryResultRows is %s',
    async (invalidRows) => {
      const dryRunSpy = vi.spyOn(BigQueryClient.prototype, 'dryRun');
      const querySpy = vi.spyOn(BigQueryClient.prototype, 'query');

      const result = await executeSql({
        project_id: 'my-project',
        query: 'SELECT id FROM largeTable',
        credentials: mockCredentials,
        config: {maxQueryResultRows: invalidRows},
      });

      expect(result).toEqual({
        status: 'ERROR',
        error_details: 'maxQueryResultRows must be a positive integer.',
      });
      expect(dryRunSpy).not.toHaveBeenCalled();
      expect(querySpy).not.toHaveBeenCalled();
    },
  );

  it('caps rows at 50 and sets result_is_likely_truncated when the fake SDK returns more than 50 rows', async () => {
    const sixtyRows = Array.from({length: 60}, (_, index) => ({id: index}));
    const sdkQuerySpy = vi.fn(
      async (
        _options: unknown,
        _resultsOptions?: unknown,
      ): Promise<[Array<Record<string, unknown>>]> => [sixtyRows],
    );
    const fakeSdkClient: BigQuerySdkClient = {
      getDatasets: async () => [[]],
      dataset: () => ({}),
      query: sdkQuerySpy,
      createQueryJob: async () => [
        {
          id: 'job-1',
          metadata: {statistics: {query: {statementType: 'SELECT'}}},
        },
      ],
    };
    const fakeModule: BigQuerySdkModule = {
      BigQuery: class {
        constructor() {
          return fakeSdkClient;
        }
      } as unknown as BigQuerySdkModule['BigQuery'],
    };
    const clientOptions: InternalGetBigQueryClientOptions = {
      projectId: 'my_project',
      credentials: mockCredentials,
      sdkLoader: async () => fakeModule,
    };
    const clientWithFakeSdk = getBigQueryClient(clientOptions);
    const originalQuery = BigQueryClient.prototype.query;
    vi.spyOn(BigQueryClient.prototype, 'query').mockImplementation((opts) =>
      originalQuery.call(clientWithFakeSdk, opts),
    );

    const result = await executeSql({
      project_id: 'my_project',
      query: 'SELECT id FROM large_table',
      credentials: mockCredentials,
    });

    expect(sdkQuerySpy).toHaveBeenCalledWith(
      {
        query: 'SELECT id FROM large_table',
        projectId: 'my_project',
        location: undefined,
        maxResults: 50,
        labels: {'adk-bigquery-tool': 'execute_sql'},
      },
      {maxResults: 50},
    );
    expect(result).toEqual({
      status: 'SUCCESS',
      rows: sixtyRows.slice(0, 50),
      result_is_likely_truncated: true,
    });
  });

  it('stringifies non-JSON-serializable cell values', async () => {
    vi.spyOn(BigQueryClient.prototype, 'query').mockResolvedValue([
      {id: BigInt('9007199254740993'), name: 'row1'},
    ]);

    const result = await executeSql({
      project_id: 'my_project',
      query: 'SELECT id, name FROM bigints',
      credentials: mockCredentials,
    });

    expect(result).toEqual({
      status: 'SUCCESS',
      rows: [{id: '9007199254740993', name: 'row1'}],
    });
  });

  it('returns structured error when query execution fails', async () => {
    vi.spyOn(BigQueryClient.prototype, 'query').mockRejectedValue(
      new Error('Syntax error in SQL query'),
    );

    const result = await executeSql({
      project_id: 'my_project',
      query: 'SELEC * FROM broken',
      credentials: mockCredentials,
    });

    expect(result).toEqual({
      status: 'ERROR',
      error_details: 'Syntax error in SQL query',
    });
  });

  it('rejects non-SELECT query in read-only mode (WriteMode.BLOCKED)', async () => {
    vi.spyOn(BigQueryClient.prototype, 'dryRun').mockResolvedValue({
      statementType: 'CREATE_TABLE',
    });
    const querySpy = vi.spyOn(BigQueryClient.prototype, 'query');

    const result = await executeSql({
      project_id: 'my_project',
      query: 'CREATE TABLE dataset.t AS SELECT 1',
      credentials: mockCredentials,
    });

    expect(result).toEqual({
      status: 'ERROR',
      error_details: 'Read-only mode only supports SELECT statements.',
    });
    expect(querySpy).not.toHaveBeenCalled();
  });

  it('allows non-SELECT query when configured with WriteMode.ALLOWED', async () => {
    const dryRunSpy = vi.spyOn(BigQueryClient.prototype, 'dryRun');
    const querySpy = vi
      .spyOn(BigQueryClient.prototype, 'query')
      .mockResolvedValue([]);

    const result = await executeSql({
      project_id: 'my_project',
      query: 'CREATE TABLE dataset.t AS SELECT 1',
      credentials: mockCredentials,
      config: {writeMode: WriteMode.ALLOWED},
    });

    expect(result).toEqual({
      status: 'SUCCESS',
      rows: [],
    });
    expect(dryRunSpy).not.toHaveBeenCalled();
    expect(querySpy).toHaveBeenCalledWith({
      query: 'CREATE TABLE dataset.t AS SELECT 1',
      projectId: 'my_project',
      maxResults: 50,
      labels: {'adk-bigquery-tool': 'execute_sql'},
    });
  });

  it('allows SELECT query when dryRun confirms SELECT statementType', async () => {
    const dryRunSpy = vi
      .spyOn(BigQueryClient.prototype, 'dryRun')
      .mockResolvedValue({statementType: 'SELECT'});
    const sampleRows = [{id: 1}];
    const querySpy = vi
      .spyOn(BigQueryClient.prototype, 'query')
      .mockResolvedValue(sampleRows);

    const result = await executeSql({
      project_id: 'my_project',
      query: 'SELECT id FROM dataset.t',
      credentials: mockCredentials,
      config: {writeMode: WriteMode.BLOCKED},
    });

    expect(result).toEqual({
      status: 'SUCCESS',
      rows: sampleRows,
    });
    expect(dryRunSpy).toHaveBeenCalledWith({
      query: 'SELECT id FROM dataset.t',
      projectId: 'my_project',
      labels: {'adk-bigquery-tool': 'execute_sql'},
    });
    expect(querySpy).toHaveBeenCalledOnce();
  });

  it('rejects non-SELECT query when configured with an unrecognized or non-ALLOWED writeMode', async () => {
    vi.spyOn(BigQueryClient.prototype, 'dryRun').mockResolvedValue({
      statementType: 'DROP_TABLE',
    });
    const querySpy = vi.spyOn(BigQueryClient.prototype, 'query');

    const result = await executeSql({
      project_id: 'my_project',
      query: 'DROP TABLE dataset.t',
      credentials: mockCredentials,
      config: {writeMode: 'unrecognized' as unknown as WriteMode},
    });

    expect(result).toEqual({
      status: 'ERROR',
      error_details: 'Read-only mode only supports SELECT statements.',
    });
    expect(querySpy).not.toHaveBeenCalled();
  });

  it.each([
    {modeName: 'blocked', writeMode: WriteMode.BLOCKED},
    {modeName: 'protected', writeMode: WriteMode.PROTECTED},
    {modeName: 'allowed', writeMode: WriteMode.ALLOWED},
  ])(
    'executes SELECT statement when writeMode is $modeName',
    async ({writeMode}) => {
      vi.spyOn(BigQueryClient.prototype, 'dryRun').mockImplementation(
        async (opts) => {
          if (opts.createSession) {
            return {
              statementType: 'SELECT',
              sessionInfo: {sessionId: 'test-bq-session-id'},
              destinationTable: {datasetId: '_anonymous_dataset'},
            };
          }
          return {statementType: 'SELECT'};
        },
      );
      const querySpy = vi
        .spyOn(BigQueryClient.prototype, 'query')
        .mockResolvedValue([{num: 123}]);

      const result = await executeSql(
        {
          project_id: 'my_project',
          query: 'SELECT 123 AS num',
          credentials: mockCredentials,
          config: {writeMode},
        },
        createSessionToolContext(`select-${writeMode}`),
      );

      expect(result).toEqual({
        status: 'SUCCESS',
        rows: [{num: 123}],
      });
      expect(querySpy).toHaveBeenCalledOnce();
    },
  );

  it.each([
    {
      label: 'create as select',
      query: 'CREATE TABLE my_dataset.my_table AS SELECT 123 AS num',
      statementType: 'CREATE_AS_SELECT',
    },
    {
      label: 'drop table',
      query: 'DROP TABLE my_dataset.my_table',
      statementType: 'DROP_TABLE',
    },
    {
      label: 'create model',
      query:
        "CREATE MODEL my_dataset.my_model (model_type='linear_reg', input_label_cols=['label_col']) AS SELECT * FROM my_dataset.my_table",
      statementType: 'CREATE_MODEL',
    },
    {
      label: 'drop model',
      query: 'DROP MODEL my_dataset.my_model',
      statementType: 'DROP_MODEL',
    },
  ])(
    'executes non-SELECT $label query when WriteMode.ALLOWED is configured',
    async ({query, statementType}) => {
      vi.spyOn(BigQueryClient.prototype, 'dryRun').mockResolvedValue({
        statementType,
      });
      const querySpy = vi
        .spyOn(BigQueryClient.prototype, 'query')
        .mockResolvedValue([]);

      const result = await executeSql(
        {
          project_id: 'my_project',
          query,
          credentials: mockCredentials,
          config: {writeMode: WriteMode.ALLOWED},
        },
        createSessionToolContext(`allowed-${statementType}`),
      );

      expect(result).toEqual({status: 'SUCCESS', rows: []});
      expect(querySpy).toHaveBeenCalledOnce();
    },
  );

  it.each([
    {
      label: 'create as select',
      query: 'CREATE TABLE my_dataset.my_table AS SELECT 123 AS num',
      statementType: 'CREATE_AS_SELECT',
    },
    {
      label: 'drop table',
      query: 'DROP TABLE my_dataset.my_table',
      statementType: 'DROP_TABLE',
    },
    {
      label: 'create model',
      query:
        "CREATE MODEL my_dataset.my_model (model_type='linear_reg', input_label_cols=['label_col']) AS SELECT * FROM my_dataset.my_table",
      statementType: 'CREATE_MODEL',
    },
    {
      label: 'drop model',
      query: 'DROP MODEL my_dataset.my_model',
      statementType: 'DROP_MODEL',
    },
  ])(
    'rejects non-SELECT $label query when WriteMode.BLOCKED is configured',
    async ({query, statementType}) => {
      vi.spyOn(BigQueryClient.prototype, 'dryRun').mockResolvedValue({
        statementType,
      });
      const querySpy = vi
        .spyOn(BigQueryClient.prototype, 'query')
        .mockResolvedValue([]);

      const result = await executeSql(
        {
          project_id: 'my_project',
          query,
          credentials: mockCredentials,
          config: {writeMode: WriteMode.BLOCKED},
        },
        createSessionToolContext(`blocked-${statementType}`),
      );

      expect(result).toEqual({
        status: 'ERROR',
        error_details: 'Read-only mode only supports SELECT statements.',
      });
      expect(querySpy).not.toHaveBeenCalled();
    },
  );

  it.each([
    {
      label: 'create temp table as select',
      query: 'CREATE TEMP TABLE my_table AS SELECT 123 AS num',
      statementType: 'CREATE_AS_SELECT',
    },
    {
      label: 'drop temp table',
      query: 'DROP TABLE my_table',
      statementType: 'DROP_TABLE',
    },
    {
      label: 'create temp model',
      query:
        "CREATE TEMP MODEL my_model (model_type='linear_reg', input_label_cols=['label_col']) AS SELECT * FROM my_dataset.my_table",
      statementType: 'CREATE_MODEL',
    },
    {
      label: 'drop temp model',
      query: 'DROP MODEL my_model',
      statementType: 'DROP_MODEL',
    },
  ])(
    'allows non-SELECT $label query in the session anonymous dataset when WriteMode.PROTECTED is configured',
    async ({query, statementType}) => {
      vi.spyOn(BigQueryClient.prototype, 'dryRun').mockImplementation(
        async (opts) => {
          if (opts.createSession) {
            return {
              statementType: 'SELECT',
              sessionInfo: {sessionId: 'test-bq-session-id'},
              destinationTable: {datasetId: '_anonymous_dataset'},
            };
          }
          return {
            statementType,
            destinationTable: {datasetId: '_anonymous_dataset'},
          };
        },
      );
      const querySpy = vi
        .spyOn(BigQueryClient.prototype, 'query')
        .mockResolvedValue([]);

      const result = await executeSql(
        {
          project_id: 'my_project',
          query,
          credentials: mockCredentials,
          config: {writeMode: WriteMode.PROTECTED},
        },
        createSessionToolContext(`protected-ok-${statementType}`),
      );

      expect(result).toEqual({status: 'SUCCESS', rows: []});
      expect(querySpy).toHaveBeenCalledWith({
        query,
        projectId: 'my_project',
        maxResults: 50,
        connectionProperties: [
          {key: 'session_id', value: 'test-bq-session-id'},
        ],
        labels: {'adk-bigquery-tool': 'execute_sql'},
      });
    },
  );

  it.each([
    {
      label: 'create permanent table as select',
      query: 'CREATE TABLE my_dataset.my_table AS SELECT 123 AS num',
      statementType: 'CREATE_AS_SELECT',
    },
    {
      label: 'drop permanent table',
      query: 'DROP TABLE my_dataset.my_table',
      statementType: 'DROP_TABLE',
    },
    {
      label: 'create permanent model',
      query:
        "CREATE MODEL my_dataset.my_model (model_type='linear_reg', input_label_cols=['label_col']) AS SELECT * FROM my_dataset.my_table",
      statementType: 'CREATE_MODEL',
    },
    {
      label: 'drop permanent model',
      query: 'DROP MODEL my_dataset.my_model',
      statementType: 'DROP_MODEL',
    },
  ])(
    'rejects non-SELECT $label query targeting a persistent dataset when WriteMode.PROTECTED is configured',
    async ({query, statementType}) => {
      vi.spyOn(BigQueryClient.prototype, 'dryRun').mockImplementation(
        async (opts) => {
          if (opts.createSession) {
            return {
              statementType: 'SELECT',
              sessionInfo: {sessionId: 'test-bq-session-id'},
              destinationTable: {datasetId: '_anonymous_dataset'},
            };
          }
          return {
            statementType,
            destinationTable: {datasetId: 'my_dataset'},
          };
        },
      );
      const querySpy = vi
        .spyOn(BigQueryClient.prototype, 'query')
        .mockResolvedValue([]);

      const result = await executeSql(
        {
          project_id: 'my_project',
          query,
          credentials: mockCredentials,
          config: {writeMode: WriteMode.PROTECTED},
        },
        createSessionToolContext(`protected-persist-${statementType}`),
      );

      expect(result).toEqual({
        status: 'ERROR',
        error_details:
          'Protected write mode only supports SELECT statements, or write operations in the anonymous dataset of a BigQuery session.',
      });
      expect(querySpy).not.toHaveBeenCalled();
    },
  );

  it.each([
    {
      label: 'script',
      query:
        'CREATE TEMP TABLE my_table AS SELECT 123 AS num; DROP TABLE my_dataset.my_table',
      statementType: 'SCRIPT',
    },
    {
      label: 'procedure call',
      query: 'CALL my_dataset.my_procedure()',
      statementType: 'CALL',
    },
    {
      label: 'export data',
      query:
        "EXPORT DATA OPTIONS (uri = 'gs://my_bucket/*.csv', format = 'CSV') AS SELECT * FROM my_dataset.my_table",
      statementType: 'EXPORT_DATA',
    },
    {
      label: 'insert without destination',
      query: 'INSERT INTO my_table (num) VALUES (123)',
      statementType: 'INSERT',
    },
    {
      label: 'drop table without destination',
      query: 'DROP TABLE my_table',
      statementType: 'DROP_TABLE',
    },
  ])(
    'rejects non-SELECT $label query with no dry-run destination table when WriteMode.PROTECTED is configured',
    async ({query, statementType}) => {
      vi.spyOn(BigQueryClient.prototype, 'dryRun').mockImplementation(
        async (opts) => {
          if (opts.createSession) {
            return {
              statementType: 'SELECT',
              sessionInfo: {sessionId: 'test-bq-session-id'},
              destinationTable: {datasetId: '_anonymous_dataset'},
            };
          }
          return {
            statementType,
            destinationTable: undefined,
          };
        },
      );
      const querySpy = vi
        .spyOn(BigQueryClient.prototype, 'query')
        .mockResolvedValue([]);

      const result = await executeSql(
        {
          project_id: 'my_project',
          query,
          credentials: mockCredentials,
          config: {writeMode: WriteMode.PROTECTED},
        },
        createSessionToolContext(`protected-undestined-${statementType}`),
      );

      expect(result).toEqual({
        status: 'ERROR',
        error_details:
          'Protected write mode only supports SELECT statements, or write operations in the anonymous dataset of a BigQuery session.',
      });
      expect(querySpy).not.toHaveBeenCalled();
    },
  );

  it('ignores BigQuery session info stored in toolContext.state in WriteMode.PROTECTED', async () => {
    vi.spyOn(BigQueryClient.prototype, 'dryRun').mockImplementation(
      async (opts) => {
        if (opts.createSession) {
          return {
            statementType: 'SELECT',
            sessionInfo: {sessionId: 'test-bq-session-id'},
            destinationTable: {datasetId: '_anonymous_dataset'},
          };
        }
        return {
          statementType: 'CREATE_AS_SELECT',
          destinationTable: {datasetId: 'my_dataset'},
        };
      },
    );
    const querySpy = vi
      .spyOn(BigQueryClient.prototype, 'query')
      .mockResolvedValue([]);
    const toolContext = createSessionToolContext('session-in-state', {
      bigquery_session_info: ['other-bq-session-id', 'my_dataset'],
    });

    const result = await executeSql(
      {
        project_id: 'my_project',
        query: 'CREATE TABLE my_dataset.my_table AS SELECT 123 AS num',
        credentials: mockCredentials,
        config: {writeMode: WriteMode.PROTECTED},
      },
      toolContext,
    );

    expect(result).toEqual({
      status: 'ERROR',
      error_details:
        'Protected write mode only supports SELECT statements, or write operations in the anonymous dataset of a BigQuery session.',
    });
    expect(querySpy).not.toHaveBeenCalled();
  });

  it('returns an error when BigQuery does not create a session in WriteMode.PROTECTED', async () => {
    vi.spyOn(BigQueryClient.prototype, 'dryRun').mockResolvedValue({
      statementType: 'SELECT',
      sessionInfo: undefined,
    });
    const querySpy = vi.spyOn(BigQueryClient.prototype, 'query');
    const toolContext = createSessionToolContext('session-without-bq-session');

    const result = await executeSql(
      {
        project_id: 'my_project',
        query: 'CREATE TEMP TABLE my_table AS SELECT 123 AS num',
        credentials: mockCredentials,
        config: {writeMode: WriteMode.PROTECTED},
      },
      toolContext,
    );

    expect(result).toEqual({
      status: 'ERROR',
      error_details: 'BigQuery did not create a session for the query.',
    });
    expect(querySpy).not.toHaveBeenCalled();
  });

  it('reuses the BigQuery session across subsequent queries in the same ADK session', async () => {
    const dryRunSpy = vi
      .spyOn(BigQueryClient.prototype, 'dryRun')
      .mockImplementation(async (opts) => {
        if (opts.createSession) {
          return {
            statementType: 'SELECT',
            sessionInfo: {sessionId: 'test-bq-session-id'},
            destinationTable: {datasetId: '_anonymous_dataset'},
          };
        }
        return {
          statementType: 'SELECT',
        };
      });
    const querySpy = vi
      .spyOn(BigQueryClient.prototype, 'query')
      .mockResolvedValue([]);
    const toolContext = createSessionToolContext('session-reused');

    await executeSql(
      {
        project_id: 'my_project',
        query: 'SELECT 123 AS num',
        credentials: mockCredentials,
        config: {writeMode: WriteMode.PROTECTED},
      },
      toolContext,
    );
    await executeSql(
      {
        project_id: 'my_project',
        query: 'SELECT 123 AS num',
        credentials: mockCredentials,
        config: {writeMode: WriteMode.PROTECTED},
      },
      toolContext,
    );

    expect(dryRunSpy).toHaveBeenCalledTimes(3);
    expect(dryRunSpy).toHaveBeenNthCalledWith(1, {
      query: 'SELECT 1',
      projectId: 'my_project',
      createSession: true,
      labels: {'adk-bigquery-tool': 'execute_sql'},
    });
    expect(dryRunSpy).toHaveBeenNthCalledWith(2, {
      query: 'SELECT 123 AS num',
      projectId: 'my_project',
      connectionProperties: [{key: 'session_id', value: 'test-bq-session-id'}],
      labels: {'adk-bigquery-tool': 'execute_sql'},
    });
    expect(dryRunSpy).toHaveBeenNthCalledWith(3, {
      query: 'SELECT 123 AS num',
      projectId: 'my_project',
      connectionProperties: [{key: 'session_id', value: 'test-bq-session-id'}],
      labels: {'adk-bigquery-tool': 'execute_sql'},
    });
    expect(querySpy).toHaveBeenCalledTimes(2);
    for (const call of querySpy.mock.calls) {
      expect(call[0]?.connectionProperties).toEqual([
        {key: 'session_id', value: 'test-bq-session-id'},
      ]);
    }
  });

  it('creates a separate BigQuery session when the same session ID is used under a different userId or appName', async () => {
    const createdSessionIds = [
      'test-bq-session-id',
      'other-user-bq-session-id',
      'other-app-bq-session-id',
    ];
    let createSessionCallCount = 0;
    const dryRunSpy = vi
      .spyOn(BigQueryClient.prototype, 'dryRun')
      .mockImplementation(async (opts) => {
        if (opts.createSession) {
          const sessionId =
            createdSessionIds[createSessionCallCount] ?? 'fallback-session-id';
          createSessionCallCount += 1;
          return {
            statementType: 'SELECT',
            sessionInfo: {sessionId},
            destinationTable: {datasetId: `_anon_${sessionId}`},
          };
        }
        return {
          statementType: 'SELECT',
        };
      });
    const querySpy = vi
      .spyOn(BigQueryClient.prototype, 'query')
      .mockResolvedValue([]);

    await executeSql(
      {
        project_id: 'my_project',
        query: 'SELECT 123 AS num',
        credentials: mockCredentials,
        config: {writeMode: WriteMode.PROTECTED},
      },
      createSessionToolContext(
        'shared-session-id',
        {},
        {appName: 'app_one', userId: 'user_one'},
      ),
    );
    await executeSql(
      {
        project_id: 'my_project',
        query: 'SELECT 123 AS num',
        credentials: mockCredentials,
        config: {writeMode: WriteMode.PROTECTED},
      },
      createSessionToolContext(
        'shared-session-id',
        {},
        {appName: 'app_one', userId: 'user_two'},
      ),
    );
    await executeSql(
      {
        project_id: 'my_project',
        query: 'SELECT 123 AS num',
        credentials: mockCredentials,
        config: {writeMode: WriteMode.PROTECTED},
      },
      createSessionToolContext(
        'shared-session-id',
        {},
        {appName: 'app_two', userId: 'user_one'},
      ),
    );

    expect(createSessionCallCount).toBe(3);
    expect(dryRunSpy).toHaveBeenCalledTimes(6);
    expect(querySpy).toHaveBeenCalledTimes(3);
    expect(querySpy.mock.calls[0]?.[0]?.connectionProperties).toEqual([
      {key: 'session_id', value: 'test-bq-session-id'},
    ]);
    expect(querySpy.mock.calls[1]?.[0]?.connectionProperties).toEqual([
      {key: 'session_id', value: 'other-user-bq-session-id'},
    ]);
    expect(querySpy.mock.calls[2]?.[0]?.connectionProperties).toEqual([
      {key: 'session_id', value: 'other-app-bq-session-id'},
    ]);
  });

  it('creates a separate BigQuery session per projectId within the same ADK session in WriteMode.PROTECTED', async () => {
    const sessionIdsByProject: Record<string, string> = {
      'project-a': 'bq-session-project-a',
      'project-b': 'bq-session-project-b',
    };
    const dryRunSpy = vi
      .spyOn(BigQueryClient.prototype, 'dryRun')
      .mockImplementation(async (opts) => {
        if (opts.createSession) {
          const sessionId =
            sessionIdsByProject[opts.projectId ?? ''] ?? 'unknown-session';
          return {
            statementType: 'SELECT',
            sessionInfo: {sessionId},
            destinationTable: {datasetId: `_anon_${sessionId}`},
          };
        }
        return {
          statementType: 'SELECT',
        };
      });
    const querySpy = vi
      .spyOn(BigQueryClient.prototype, 'query')
      .mockResolvedValue([]);
    const toolContext = createSessionToolContext('multi-project-session');

    await executeSql(
      {
        project_id: 'project-a',
        query: 'SELECT 1',
        credentials: mockCredentials,
        config: {writeMode: WriteMode.PROTECTED},
      },
      toolContext,
    );
    await executeSql(
      {
        project_id: 'project-b',
        query: 'SELECT 2',
        credentials: mockCredentials,
        config: {writeMode: WriteMode.PROTECTED},
      },
      toolContext,
    );
    await executeSql(
      {
        project_id: 'project-a',
        query: 'SELECT 3',
        credentials: mockCredentials,
        config: {writeMode: WriteMode.PROTECTED},
      },
      toolContext,
    );

    expect(dryRunSpy).toHaveBeenCalledTimes(5);
    expect(querySpy).toHaveBeenCalledTimes(3);
    expect(querySpy.mock.calls[0]?.[0]?.connectionProperties).toEqual([
      {key: 'session_id', value: 'bq-session-project-a'},
    ]);
    expect(querySpy.mock.calls[1]?.[0]?.connectionProperties).toEqual([
      {key: 'session_id', value: 'bq-session-project-b'},
    ]);
    expect(querySpy.mock.calls[2]?.[0]?.connectionProperties).toEqual([
      {key: 'session_id', value: 'bq-session-project-a'},
    ]);
  });

  it.each([
    {modeName: 'blocked', writeMode: WriteMode.BLOCKED},
    {modeName: 'protected', writeMode: WriteMode.PROTECTED},
    {modeName: 'allowed', writeMode: WriteMode.ALLOWED},
  ])(
    'executes query with configured credentials without falling back to default auth in $modeName mode',
    async ({writeMode}) => {
      let capturedClientOptions: Record<string, unknown> | undefined;
      const fakeSdkClient: BigQuerySdkClient = {
        getDatasets: async () => [[]],
        dataset: () => ({}),
        query: async () => [[{num: 123}]],
        createQueryJob: async () => [
          {
            id: 'job-1',
            metadata: {
              configuration: {
                query: {destinationTable: {datasetId: '_anonymous_dataset'}},
              },
              statistics: {
                sessionInfo: {sessionId: 'test-bq-session-id'},
                query: {statementType: 'SELECT'},
              },
            },
          },
        ],
      };
      const fakeModule: BigQuerySdkModule = {
        BigQuery: class {
          constructor(options: Record<string, unknown>) {
            capturedClientOptions = options;
            return fakeSdkClient;
          }
        } as unknown as BigQuerySdkModule['BigQuery'],
      };
      const clientWithFakeSdk = getBigQueryClient({
        projectId: 'my_project',
        credentials: mockCredentials,
        sdkLoader: async () => fakeModule,
      } as InternalGetBigQueryClientOptions);

      vi.restoreAllMocks();
      const originalDryRun = BigQueryClient.prototype.dryRun;
      const originalQuery = BigQueryClient.prototype.query;
      vi.spyOn(BigQueryClient.prototype, 'dryRun').mockImplementation((opts) =>
        originalDryRun.call(clientWithFakeSdk, opts),
      );
      vi.spyOn(BigQueryClient.prototype, 'query').mockImplementation((opts) =>
        originalQuery.call(clientWithFakeSdk, opts),
      );

      const result = await executeSql(
        {
          project_id: 'my_project',
          query: 'SELECT 123 AS num',
          credentials: mockCredentials,
          config: {writeMode},
        },
        createSessionToolContext(`no-default-auth-${writeMode}`),
      );

      expect(result).toEqual({status: 'SUCCESS', rows: [{num: 123}]});
      expect(capturedClientOptions?.['authClient']).toBeDefined();
    },
  );

  it('preserves a __proto__ column as an own property without mutating the row prototype', async () => {
    const rawRow: Record<string, unknown> = JSON.parse(
      '{"__proto__":{"polluted":true},"id":1}',
    );
    vi.spyOn(BigQueryClient.prototype, 'query').mockResolvedValue([rawRow]);

    const result = await executeSql({
      project_id: 'my_project',
      query: 'SELECT 1 AS `__proto__`, 1 AS id',
      credentials: mockCredentials,
    });

    expect(result.status).toBe('SUCCESS');
    if (result.status !== 'SUCCESS') {
      throw new Error(`Expected SUCCESS, got ${result.status}`);
    }
    expect(result.rows).toHaveLength(1);
    const row = result.rows[0];
    expect(Object.getPrototypeOf(row)).toBe(Object.prototype);
    expect(Object.hasOwn(row, '__proto__')).toBe(true);
    expect(row['__proto__']).toEqual({polluted: true});
    expect(row['id']).toBe(1);
    expect('polluted' in row).toBe(false);
    expect(Object.hasOwn(Object.prototype, 'polluted')).toBe(false);
  });

  it('forwards applicationName and location in executeSql', async () => {
    const dryRunSpy = vi
      .spyOn(BigQueryClient.prototype, 'dryRun')
      .mockImplementation(async function (this: BigQueryClient) {
        expect(this.location).toBe('us-central1');
        expect(this.userAgent).toBe(
          `${BIGQUERY_USER_AGENT} my-agent execute_sql`,
        );
        return {statementType: 'SELECT'};
      });
    const querySpy = vi
      .spyOn(BigQueryClient.prototype, 'query')
      .mockImplementation(async function (this: BigQueryClient) {
        expect(this.location).toBe('us-central1');
        expect(this.userAgent).toBe(
          `${BIGQUERY_USER_AGENT} my-agent execute_sql`,
        );
        return [{num: 1}];
      });

    const result = await executeSql({
      project_id: 'my_project_id',
      query: 'SELECT 1',
      credentials: mockCredentials,
      settings: new BigQueryToolConfig({
        applicationName: 'my-agent',
        location: 'us-central1',
      }),
    });

    expect(result).toEqual({status: 'SUCCESS', rows: [{num: 1}]});
    expect(dryRunSpy).toHaveBeenCalledOnce();
    expect(querySpy).toHaveBeenCalledOnce();
  });

  it('rejects mismatched computeProjectId in executeSql before calling BigQueryClient', async () => {
    const dryRunSpy = vi.spyOn(BigQueryClient.prototype, 'dryRun');
    const querySpy = vi.spyOn(BigQueryClient.prototype, 'query');

    const result = await executeSql({
      project_id: 'project_id',
      query: 'SELECT 1',
      credentials: mockCredentials,
      settings: new BigQueryToolConfig({
        computeProjectId: 'compute_project_id',
      }),
    });

    expect(result).toEqual({
      status: 'ERROR',
      error_details:
        'Cannot execute query in the project project_id, as the tool is restricted to execute queries only in the project compute_project_id.',
    });
    expect(dryRunSpy).not.toHaveBeenCalled();
    expect(querySpy).not.toHaveBeenCalled();
  });

  it('enforces computeProjectId against GOOGLE_CLOUD_PROJECT fallback and omitted project_id in executeSql', async () => {
    const dryRunSpy = vi.spyOn(BigQueryClient.prototype, 'dryRun');
    const querySpy = vi.spyOn(BigQueryClient.prototype, 'query');

    vi.stubEnv('GOOGLE_CLOUD_PROJECT', 'env-other-project');
    const envMismatch = await executeSql({
      query: 'SELECT 1',
      credentials: mockCredentials,
      settings: {computeProjectId: 'compute-project'},
    });
    expect(envMismatch).toEqual({
      status: 'ERROR',
      error_details:
        'Cannot execute query in the project env-other-project, as the tool is restricted to execute queries only in the project compute-project.',
    });

    vi.stubEnv('GOOGLE_CLOUD_PROJECT', '');
    const missingProject = await executeSql({
      query: 'SELECT 1',
      credentials: mockCredentials,
      settings: {computeProjectId: 'compute-project'},
    });
    expect(missingProject).toEqual({
      status: 'ERROR',
      error_details:
        'Cannot execute query without a project_id, as the tool is restricted to execute queries only in the project compute-project.',
    });
    expect(dryRunSpy).not.toHaveBeenCalled();
    expect(querySpy).not.toHaveBeenCalled();

    vi.stubEnv('GOOGLE_CLOUD_PROJECT', 'compute-project');
    querySpy.mockResolvedValue([{ok: true}]);
    const envMatch = await executeSql({
      query: 'SELECT 1',
      credentials: mockCredentials,
      settings: {computeProjectId: 'compute-project'},
    });
    expect(envMatch).toEqual({status: 'SUCCESS', rows: [{ok: true}]});
    expect(querySpy).toHaveBeenCalledOnce();
  });

  it('preserves location across WriteMode.PROTECTED session queries and isolates sessions by location', async () => {
    const observedLocations: Array<string | undefined> = [];
    const dryRunSpy = vi
      .spyOn(BigQueryClient.prototype, 'dryRun')
      .mockImplementation(async function (this: BigQueryClient, opts) {
        observedLocations.push(this.location);
        if (opts.createSession) {
          return {
            statementType: 'SELECT',
            sessionInfo: {sessionId: `sess-${this.location ?? 'default'}`},
            destinationTable: {datasetId: '_anonymous_dataset'},
          };
        }
        return {
          statementType: 'CREATE_AS_SELECT',
          destinationTable: {datasetId: '_anonymous_dataset'},
        };
      });
    const querySpy = vi
      .spyOn(BigQueryClient.prototype, 'query')
      .mockImplementation(async function (this: BigQueryClient) {
        observedLocations.push(this.location);
        return [];
      });

    const toolContext = createSessionToolContext('protected-location-session');
    await expect(
      executeSql(
        {
          project_id: 'my_project',
          query: 'CREATE TEMP TABLE t1 AS SELECT 1',
          credentials: mockCredentials,
          settings: {writeMode: WriteMode.PROTECTED, location: 'US'},
        },
        toolContext,
      ),
    ).resolves.toEqual({status: 'SUCCESS', rows: []});

    await expect(
      executeSql(
        {
          project_id: 'my_project',
          query: 'CREATE TEMP TABLE t2 AS SELECT 2',
          credentials: mockCredentials,
          settings: {writeMode: WriteMode.PROTECTED, location: 'EU'},
        },
        toolContext,
      ),
    ).resolves.toEqual({status: 'SUCCESS', rows: []});

    expect(observedLocations).toEqual(['US', 'US', 'US', 'EU', 'EU', 'EU']);
    expect(dryRunSpy).toHaveBeenCalledTimes(4);
    expect(querySpy.mock.calls[0]?.[0]?.connectionProperties).toEqual([
      {key: 'session_id', value: 'sess-US'},
    ]);
    expect(querySpy.mock.calls[1]?.[0]?.connectionProperties).toEqual([
      {key: 'session_id', value: 'sess-EU'},
    ]);
  });

  it('forwards maximumBytesBilled to query execution only and labels jobs with applicationName and jobLabels', async () => {
    const dryRunSpy = vi
      .spyOn(BigQueryClient.prototype, 'dryRun')
      .mockResolvedValue({statementType: 'SELECT'});
    const querySpy = vi
      .spyOn(BigQueryClient.prototype, 'query')
      .mockResolvedValue([{num: 123}]);
    const labels = {
      'adk-bigquery-tool': 'execute_sql',
      'adk-bigquery-application-name': 'test-app',
    };

    await executeSql({
      project_id: 'my-project',
      query: 'SELECT 123 AS num',
      credentials: mockCredentials,
      settings: {applicationName: 'test-app', maximumBytesBilled: 11_000_000},
    });

    expect(dryRunSpy).toHaveBeenCalledWith({
      query: 'SELECT 123 AS num',
      projectId: 'my-project',
      labels,
    });
    expect(querySpy).toHaveBeenCalledWith({
      query: 'SELECT 123 AS num',
      projectId: 'my-project',
      maxResults: 50,
      maximumBytesBilled: 11_000_000,
      labels,
    });

    const jobLabels = {environment: 'test', team: 'data'};
    await executeSql({
      project_id: 'my-project',
      query: 'SELECT 123 AS num',
      credentials: mockCredentials,
      settings: {applicationName: 'test-app', jobLabels},
    });
    expect(dryRunSpy.mock.lastCall?.[0].labels).toEqual({
      ...jobLabels,
      ...labels,
    });
    expect(querySpy.mock.lastCall?.[0].labels).toEqual({
      ...jobLabels,
      ...labels,
    });
    expect(jobLabels).toEqual({environment: 'test', team: 'data'});
  });
});

describe('getExecuteSql and getExecuteSqlDescription', () => {
  const mockCredentials: GoogleOAuthCredentials = {
    token: 'test-token',
    valid: true,
  };

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('returns base description for default or WriteMode.BLOCKED config', () => {
    expect(getExecuteSqlDescription()).toContain(
      'Run a BigQuery or BigQuery ML SQL query in the project and return the result.',
    );
    expect(getExecuteSqlDescription()).toContain('At most 50 rows');
    expect(getExecuteSqlDescription()).not.toContain('CREATE TABLE');
    expect(
      getExecuteSqlDescription({writeMode: WriteMode.BLOCKED}),
    ).not.toContain('CREATE TABLE');
  });

  it('returns write examples in description when WriteMode.ALLOWED', () => {
    const desc = getExecuteSqlDescription({writeMode: WriteMode.ALLOWED});
    expect(desc).toContain('At most 50 rows');
    expect(desc).toContain('CREATE TABLE');
    expect(desc).toContain('INSERT INTO');
    expect(desc).toContain('DROP TABLE');
    expect(desc).toContain('CREATE MODEL');
    expect(desc).toContain('ML.EVALUATE');
    expect(desc).toContain('ML.PREDICT');
    expect(desc).toContain('DROP MODEL');
  });

  it('returns protected write examples in description when WriteMode.PROTECTED', () => {
    const desc = getExecuteSqlDescription({writeMode: WriteMode.PROTECTED});
    expect(desc).toContain('At most 50 rows');
    expect(desc).toContain('CREATE TEMP TABLE');
    expect(desc).toContain('CREATE TEMP MODEL');
    expect(desc).toContain('ML.EVALUATE(MODEL my_model)');
    expect(desc).toContain('ML.PREDICT(MODEL my_model');
    expect(desc).toContain('DROP MODEL my_model');
    expect(desc).toContain(
      'Only temporary tables can be created, inserted into or deleted.',
    );
  });

  it('interpolates custom maxQueryResultRows in getExecuteSqlDescription', () => {
    expect(getExecuteSqlDescription()).toContain(
      'At most 50 rows are returned.',
    );
    expect(getExecuteSqlDescription({maxQueryResultRows: 1})).toContain(
      'At most 1 row is returned.',
    );
    const customAllowedDesc = getExecuteSqlDescription(
      new BigQueryToolConfig({
        writeMode: WriteMode.ALLOWED,
        maxQueryResultRows: 25,
      }),
    );
    expect(customAllowedDesc).toContain('At most 25 rows are returned.');
    expect(customAllowedDesc).toContain('CREATE TABLE');
  });

  it.each([0, -1, 1.5, Number.NaN])(
    'throws RangeError in getExecuteSqlDescription when maxQueryResultRows is %s',
    (invalidRows) => {
      expect(() =>
        getExecuteSqlDescription({maxQueryResultRows: invalidRows}),
      ).toThrow(RangeError);
      expect(() =>
        getExecuteSqlDescription({maxQueryResultRows: invalidRows}),
      ).toThrow('maxQueryResultRows must be a positive integer.');
    },
  );

  it('enforces bound config precedence over args.config in getExecuteSql', async () => {
    const dryRunSpy = vi
      .spyOn(BigQueryClient.prototype, 'dryRun')
      .mockResolvedValue({statementType: 'DROP_TABLE'});
    const querySpy = vi.spyOn(BigQueryClient.prototype, 'query');

    const blockedExecutor = getExecuteSql({writeMode: WriteMode.BLOCKED});
    const result = await blockedExecutor({
      project_id: 'my_project',
      query: 'DROP TABLE dataset.t',
      credentials: mockCredentials,
      config: {writeMode: WriteMode.ALLOWED},
    });

    expect(result).toEqual({
      status: 'ERROR',
      error_details: 'Read-only mode only supports SELECT statements.',
    });
    expect(dryRunSpy).toHaveBeenCalledOnce();
    expect(querySpy).not.toHaveBeenCalled();
  });

  it('allows write execution when getExecuteSql is configured with WriteMode.ALLOWED', async () => {
    const dryRunSpy = vi.spyOn(BigQueryClient.prototype, 'dryRun');
    const querySpy = vi
      .spyOn(BigQueryClient.prototype, 'query')
      .mockResolvedValue([]);

    const writeExecutor = getExecuteSql({writeMode: WriteMode.ALLOWED});
    const result = await writeExecutor({
      project_id: 'my_project',
      query: 'DROP TABLE dataset.t',
      credentials: mockCredentials,
    });

    expect(result).toEqual({status: 'SUCCESS', rows: []});
    expect(dryRunSpy).not.toHaveBeenCalled();
    expect(querySpy).toHaveBeenCalledOnce();
  });

  it('forwards toolContext and enforces WriteMode.PROTECTED in getExecuteSql', async () => {
    vi.spyOn(BigQueryClient.prototype, 'dryRun').mockImplementation(
      async (opts) => {
        if (opts.createSession) {
          return {
            statementType: 'SELECT',
            sessionInfo: {sessionId: 'executor-bq-session'},
            destinationTable: {datasetId: '_anonymous_dataset'},
          };
        }
        return {
          statementType: 'CREATE_AS_SELECT',
          destinationTable: {datasetId: '_anonymous_dataset'},
        };
      },
    );
    const querySpy = vi
      .spyOn(BigQueryClient.prototype, 'query')
      .mockResolvedValue([]);

    const protectedExecutor = getExecuteSql({writeMode: WriteMode.PROTECTED});
    const toolContext = createSessionToolContext('executor-protected-session');
    const result = await protectedExecutor(
      {
        project_id: 'my_project',
        query: 'CREATE TEMP TABLE my_table AS SELECT 1',
        credentials: mockCredentials,
      },
      toolContext,
    );

    expect(result).toEqual({status: 'SUCCESS', rows: []});
    expect(querySpy).toHaveBeenCalledWith({
      query: 'CREATE TEMP TABLE my_table AS SELECT 1',
      projectId: 'my_project',
      maxResults: 50,
      connectionProperties: [{key: 'session_id', value: 'executor-bq-session'}],
      labels: {'adk-bigquery-tool': 'execute_sql'},
    });
  });

  it('documents dry_run and dry_run_info in getExecuteSqlDescription across all write modes', () => {
    expect(getExecuteSqlDescription()).toContain('dry_run');
    expect(getExecuteSqlDescription()).toContain('dry_run_info');
    expect(getExecuteSqlDescription({writeMode: WriteMode.BLOCKED})).toContain(
      'dry_run_info',
    );
    expect(
      getExecuteSqlDescription({writeMode: WriteMode.PROTECTED}),
    ).toContain('dry_run_info');
    expect(getExecuteSqlDescription({writeMode: WriteMode.ALLOWED})).toContain(
      'dry_run_info',
    );
  });

  it('forwards dry_run through getExecuteSql without executing the query', async () => {
    const dryRunInfo = {
      configuration: {dryRun: true, query: {query: 'SELECT 1'}},
      jobReference: {projectId: 'my_project', location: 'US'},
    };
    const dryRunSpy = vi
      .spyOn(BigQueryClient.prototype, 'dryRun')
      .mockResolvedValue({statementType: 'SELECT', apiResponse: dryRunInfo});
    const querySpy = vi.spyOn(BigQueryClient.prototype, 'query');

    const executor = getExecuteSql({writeMode: WriteMode.ALLOWED});
    const result = await executor({
      project_id: 'my_project',
      query: 'SELECT 1',
      dry_run: true,
      credentials: mockCredentials,
    });

    expect(result).toEqual({status: 'SUCCESS', dry_run_info: dryRunInfo});
    expect(dryRunSpy).toHaveBeenCalledOnce();
    expect(querySpy).not.toHaveBeenCalled();
  });

  it('returns dry_run_info without calling query when executeSql runs with dry_run true in WriteMode.ALLOWED', async () => {
    const apiRepr = {
      configuration: {dryRun: true, query: {query: 'SELECT 123 AS num'}},
      jobReference: {projectId: 'my_project', location: 'US'},
    };
    const dryRunSpy = vi
      .spyOn(BigQueryClient.prototype, 'dryRun')
      .mockResolvedValue({statementType: 'SELECT', apiResponse: apiRepr});
    const querySpy = vi.spyOn(BigQueryClient.prototype, 'query');

    const result: ExecuteSqlDryRunResult = await executeSql(
      {
        project_id: 'my_project',
        query: 'SELECT 123 AS num',
        dry_run: true,
        credentials: mockCredentials,
        settings: new BigQueryToolConfig({writeMode: WriteMode.ALLOWED}),
      },
      createSessionToolContext('dry-run-allowed'),
    );

    const expected: ExecuteSqlDryRunSuccessResult = {
      status: 'SUCCESS',
      dry_run_info: apiRepr,
    };
    expect(result).toEqual(expected);
    expect(dryRunSpy).toHaveBeenCalledOnce();
    expect(dryRunSpy).toHaveBeenCalledWith({
      query: 'SELECT 123 AS num',
      projectId: 'my_project',
      labels: {'adk-bigquery-tool': 'execute_sql'},
    });
    expect(querySpy).not.toHaveBeenCalled();
  });

  it('enforces WriteMode.BLOCKED during executeSql dry_run without issuing a second dryRun or calling query', async () => {
    const selectApiRepr = {
      configuration: {dryRun: true, query: {query: 'SELECT 1'}},
      statistics: {totalBytesProcessed: '0'},
    };
    const dryRunSpy = vi
      .spyOn(BigQueryClient.prototype, 'dryRun')
      .mockResolvedValueOnce({
        statementType: 'SELECT',
        apiResponse: selectApiRepr,
      })
      .mockResolvedValueOnce({
        statementType: 'DROP_TABLE',
        apiResponse: {configuration: {dryRun: true}},
      });
    const querySpy = vi.spyOn(BigQueryClient.prototype, 'query');

    const selectResult = await executeSql({
      project_id: 'my_project',
      query: 'SELECT 1',
      dry_run: true,
      credentials: mockCredentials,
      settings: new BigQueryToolConfig({writeMode: WriteMode.BLOCKED}),
    });
    expect(selectResult).toEqual({
      status: 'SUCCESS',
      dry_run_info: selectApiRepr,
    });
    expect(dryRunSpy).toHaveBeenCalledOnce();

    const blockedWrite = await executeSql({
      project_id: 'my_project',
      query: 'DROP TABLE ds.tbl',
      dry_run: true,
      credentials: mockCredentials,
      settings: new BigQueryToolConfig({writeMode: WriteMode.BLOCKED}),
    });
    expect(blockedWrite).toEqual({
      status: 'ERROR',
      error_details: 'Read-only mode only supports SELECT statements.',
    });
    expect(dryRunSpy).toHaveBeenCalledTimes(2);
    expect(querySpy).not.toHaveBeenCalled();
  });

  it('enforces WriteMode.PROTECTED during executeSql dry_run using the session connection properties', async () => {
    const tempWriteRepr = {
      configuration: {
        dryRun: true,
        query: {destinationTable: {datasetId: '_anonymous_dataset'}},
      },
    };
    const dryRunSpy = vi
      .spyOn(BigQueryClient.prototype, 'dryRun')
      .mockImplementation(async (opts) => {
        if (opts.createSession) {
          return {
            statementType: 'SELECT',
            sessionInfo: {sessionId: 'dry-run-protected-session'},
            destinationTable: {datasetId: '_anonymous_dataset'},
          };
        }
        if (opts.query.includes('TEMP')) {
          return {
            statementType: 'CREATE_AS_SELECT',
            destinationTable: {datasetId: '_anonymous_dataset'},
            apiResponse: tempWriteRepr,
          };
        }
        return {
          statementType: 'CREATE_AS_SELECT',
          destinationTable: {datasetId: 'permanent_dataset'},
          apiResponse: {configuration: {dryRun: true}},
        };
      });
    const querySpy = vi.spyOn(BigQueryClient.prototype, 'query');

    const toolContext = createSessionToolContext('dry-run-protected');
    const settings = new BigQueryToolConfig({writeMode: WriteMode.PROTECTED});

    const tempResult = await executeSql(
      {
        project_id: 'my_project',
        query: 'CREATE TEMP TABLE my_temp AS SELECT 1',
        dry_run: true,
        credentials: mockCredentials,
        settings,
      },
      toolContext,
    );
    expect(tempResult).toEqual({
      status: 'SUCCESS',
      dry_run_info: tempWriteRepr,
    });
    expect(dryRunSpy).toHaveBeenCalledTimes(2);
    expect(dryRunSpy).toHaveBeenNthCalledWith(1, {
      query: 'SELECT 1',
      projectId: 'my_project',
      createSession: true,
      labels: {'adk-bigquery-tool': 'execute_sql'},
    });
    expect(dryRunSpy).toHaveBeenNthCalledWith(2, {
      query: 'CREATE TEMP TABLE my_temp AS SELECT 1',
      projectId: 'my_project',
      connectionProperties: [
        {key: 'session_id', value: 'dry-run-protected-session'},
      ],
      labels: {'adk-bigquery-tool': 'execute_sql'},
    });

    const permanentResult = await executeSql(
      {
        project_id: 'my_project',
        query: 'CREATE TABLE permanent_dataset.tbl AS SELECT 1',
        dry_run: true,
        credentials: mockCredentials,
        settings,
      },
      toolContext,
    );
    expect(permanentResult).toEqual({
      status: 'ERROR',
      error_details:
        'Protected write mode only supports SELECT statements, or write operations in the anonymous dataset of a BigQuery session.',
    });
    expect(dryRunSpy).toHaveBeenCalledTimes(3);
    expect(dryRunSpy).toHaveBeenNthCalledWith(3, {
      query: 'CREATE TABLE permanent_dataset.tbl AS SELECT 1',
      projectId: 'my_project',
      connectionProperties: [
        {key: 'session_id', value: 'dry-run-protected-session'},
      ],
      labels: {'adk-bigquery-tool': 'execute_sql'},
    });
    expect(querySpy).not.toHaveBeenCalled();
  });

  it('executes normal query when dry_run is false and rejects non-boolean dry_run without calling BigQuery', async () => {
    const dryRunSpy = vi
      .spyOn(BigQueryClient.prototype, 'dryRun')
      .mockResolvedValue({statementType: 'SELECT'});
    const querySpy = vi
      .spyOn(BigQueryClient.prototype, 'query')
      .mockResolvedValue([{num: 7}]);

    const normalResult: ExecuteSqlQueryResult = await executeSql({
      project_id: 'my_project',
      query: 'SELECT 7 AS num',
      dry_run: false,
      credentials: mockCredentials,
    });
    expect(normalResult).toEqual({status: 'SUCCESS', rows: [{num: 7}]});
    expect(querySpy).toHaveBeenCalledOnce();

    dryRunSpy.mockClear();
    querySpy.mockClear();

    const invalidResult = await executeSql({
      project_id: 'my_project',
      query: 'SELECT 7 AS num',
      dry_run: JSON.parse('"true"') as boolean,
      credentials: mockCredentials,
    });
    expect(invalidResult).toEqual({
      status: 'ERROR',
      error_details: 'dry_run must be a boolean.',
    });
    expect(dryRunSpy).not.toHaveBeenCalled();
    expect(querySpy).not.toHaveBeenCalled();
  });

  it('enforces computeProjectId and propagates abortSignal cancellation during executeSql dry_run', async () => {
    const dryRunSpy = vi.spyOn(BigQueryClient.prototype, 'dryRun');
    const querySpy = vi.spyOn(BigQueryClient.prototype, 'query');

    const mismatch = await executeSql({
      project_id: 'wrong-project',
      query: 'SELECT 1',
      dry_run: true,
      credentials: mockCredentials,
      settings: new BigQueryToolConfig({
        writeMode: WriteMode.ALLOWED,
        computeProjectId: 'allowed-project',
      }),
    });
    expect(mismatch).toEqual({
      status: 'ERROR',
      error_details:
        'Cannot execute query in the project wrong-project, as the tool is restricted to execute queries only in the project allowed-project.',
    });
    expect(dryRunSpy).not.toHaveBeenCalled();

    const abortController = new AbortController();
    const abortReason = new DOMException('Aborted dry run', 'AbortError');
    dryRunSpy.mockImplementationOnce(async () => {
      abortController.abort(abortReason);
      return {statementType: 'SELECT', apiResponse: {}};
    });

    await expect(
      executeSql(
        {
          project_id: 'allowed-project',
          query: 'SELECT 1',
          dry_run: true,
          credentials: mockCredentials,
          settings: new BigQueryToolConfig({writeMode: WriteMode.ALLOWED}),
        },
        createSessionToolContext(
          'dry-run-abort',
          {},
          {abortSignal: abortController.signal},
        ),
      ),
    ).rejects.toBe(abortReason);
    expect(querySpy).not.toHaveBeenCalled();
  });
});

describe('BigQuery tools without a project_id', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it('falls back to GOOGLE_CLOUD_PROJECT in listDatasetIds', async () => {
    vi.stubEnv('GOOGLE_CLOUD_PROJECT', 'env-gcp-project');
    const spy = vi
      .spyOn(BigQueryClient.prototype, 'listDatasets')
      .mockResolvedValue([{datasetId: 'dataset1'}]);

    const result = await listDatasetIds({});

    expect(result).toEqual(['dataset1']);
    expect(spy).toHaveBeenCalledWith('env-gcp-project');
  });

  it('falls back to GOOGLE_CLOUD_PROJECT when project_id is empty in getTableInfo', async () => {
    vi.stubEnv('GOOGLE_CLOUD_PROJECT', 'env-gcp-project');
    const spy = vi
      .spyOn(BigQueryClient.prototype, 'getTable')
      .mockResolvedValue({});

    await getTableInfo({project_id: '', dataset_id: 'ds', table_id: 'tbl'});

    expect(spy).toHaveBeenCalledWith({
      projectId: 'env-gcp-project',
      datasetId: 'ds',
      tableId: 'tbl',
    });
  });

  it('falls back to GOOGLE_CLOUD_PROJECT in executeSql', async () => {
    vi.stubEnv('GOOGLE_CLOUD_PROJECT', 'env-gcp-project');
    const dryRunSpy = vi
      .spyOn(BigQueryClient.prototype, 'dryRun')
      .mockResolvedValue({statementType: 'SELECT'});
    const spy = vi
      .spyOn(BigQueryClient.prototype, 'query')
      .mockResolvedValue([]);

    await executeSql({query: 'SELECT 1'});

    expect(dryRunSpy).toHaveBeenCalledWith({
      query: 'SELECT 1',
      projectId: 'env-gcp-project',
      labels: {'adk-bigquery-tool': 'execute_sql'},
    });
    expect(spy).toHaveBeenCalledWith({
      query: 'SELECT 1',
      projectId: 'env-gcp-project',
      maxResults: 50,
      labels: {'adk-bigquery-tool': 'execute_sql'},
    });
  });
});

describe('settings support, GoogleTool config protection, and cancellation', () => {
  const mockCredentials: GoogleOAuthCredentials = {
    token: 'test-token',
    valid: true,
  };

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('respects settings.maxQueryResultRows and settings.writeMode', async () => {
    const dryRunSpy = vi.spyOn(BigQueryClient.prototype, 'dryRun');
    const twoRows = [{id: 1}, {id: 2}];
    const querySpy = vi
      .spyOn(BigQueryClient.prototype, 'query')
      .mockResolvedValue(twoRows);

    const result = await executeSql({
      project_id: 'my-project',
      query: 'CREATE TABLE ds.tbl AS SELECT 1',
      credentials: mockCredentials,
      settings: new BigQueryToolConfig({
        writeMode: WriteMode.ALLOWED,
        maxQueryResultRows: 2,
      }),
    });

    expect(dryRunSpy).not.toHaveBeenCalled();
    expect(querySpy).toHaveBeenCalledWith({
      query: 'CREATE TABLE ds.tbl AS SELECT 1',
      projectId: 'my-project',
      maxResults: 2,
      labels: {'adk-bigquery-tool': 'execute_sql'},
    });
    expect(result).toEqual({
      status: 'SUCCESS',
      rows: twoRows,
      result_is_likely_truncated: true,
    });
  });

  it('prefers settings over deprecated config when both are provided', async () => {
    const dryRunSpy = vi
      .spyOn(BigQueryClient.prototype, 'dryRun')
      .mockResolvedValue({statementType: 'DROP_TABLE'});
    const querySpy = vi.spyOn(BigQueryClient.prototype, 'query');

    const result = await executeSql({
      project_id: 'my-project',
      query: 'DROP TABLE ds.tbl',
      credentials: mockCredentials,
      settings: {writeMode: WriteMode.BLOCKED, maxQueryResultRows: 5},
      config: {writeMode: WriteMode.ALLOWED, maxQueryResultRows: 100},
    });

    expect(result).toEqual({
      status: 'ERROR',
      error_details: 'Read-only mode only supports SELECT statements.',
    });
    expect(dryRunSpy).toHaveBeenCalledOnce();
    expect(querySpy).not.toHaveBeenCalled();
  });

  it.each([0, -1, 1.5, Number.NaN])(
    'returns ERROR when settings.maxQueryResultRows is %s',
    async (invalidRows) => {
      const dryRunSpy = vi.spyOn(BigQueryClient.prototype, 'dryRun');
      const querySpy = vi.spyOn(BigQueryClient.prototype, 'query');

      const result = await executeSql({
        project_id: 'my-project',
        query: 'SELECT 1',
        credentials: mockCredentials,
        settings: {maxQueryResultRows: invalidRows},
      });

      expect(result).toEqual({
        status: 'ERROR',
        error_details: 'maxQueryResultRows must be a positive integer.',
      });
      expect(dryRunSpy).not.toHaveBeenCalled();
      expect(querySpy).not.toHaveBeenCalled();
    },
  );

  it.each([
    {
      label: 'applicationName with spaces',
      settings: {applicationName: 'my agent'},
      expected: 'Application name should not contain spaces.',
    },
    {
      label: 'invalid computeProjectId',
      settings: {computeProjectId: 'bad:proj'},
      expected: /Invalid computeProjectId/,
    },
    {
      label: 'invalid location',
      settings: {location: 'bad loc'},
      expected: /Invalid location/,
    },
    {
      label: 'invalid jobLabels',
      settings: {jobLabels: {'adk-bigquery-custom': 'value'}},
      expected: /adk-bigquery-/,
    },
  ])(
    'returns ERROR in executeSql before calling BigQueryClient when settings has $label',
    async ({settings, expected}) => {
      const dryRunSpy = vi.spyOn(BigQueryClient.prototype, 'dryRun');
      const querySpy = vi.spyOn(BigQueryClient.prototype, 'query');

      const result = await executeSql({
        project_id: 'my-project',
        query: 'SELECT 1',
        credentials: mockCredentials,
        settings,
      });

      expect(result.status).toBe('ERROR');
      if (result.status === 'ERROR') {
        expect(result.error_details).toMatch(expected);
      }
      expect(dryRunSpy).not.toHaveBeenCalled();
      expect(querySpy).not.toHaveBeenCalled();
    },
  );

  it('enforces bound settings precedence over args.settings and args.config in getExecuteSql', async () => {
    const dryRunSpy = vi
      .spyOn(BigQueryClient.prototype, 'dryRun')
      .mockResolvedValue({statementType: 'DROP_TABLE'});
    const querySpy = vi.spyOn(BigQueryClient.prototype, 'query');

    const blockedExecutor = getExecuteSql(
      new BigQueryToolConfig({writeMode: WriteMode.BLOCKED}),
    );
    const result = await blockedExecutor({
      project_id: 'my-project',
      query: 'DROP TABLE ds.tbl',
      credentials: mockCredentials,
      settings: {writeMode: WriteMode.ALLOWED},
      config: {writeMode: WriteMode.ALLOWED},
    });

    expect(result).toEqual({
      status: 'ERROR',
      error_details: 'Read-only mode only supports SELECT statements.',
    });
    expect(dryRunSpy).toHaveBeenCalledOnce();
    expect(querySpy).not.toHaveBeenCalled();
  });

  it('ignores model-supplied plain-object config in raw-Schema GoogleTool across credentialsConfig, ADC, and getExecuteSql() wrappers', async () => {
    const dryRunSpy = vi
      .spyOn(BigQueryClient.prototype, 'dryRun')
      .mockResolvedValue({statementType: 'DROP_TABLE'});
    const querySpy = vi.spyOn(BigQueryClient.prototype, 'query');

    const rawSchema = {
      type: Type.OBJECT,
      properties: {
        project_id: {type: Type.STRING},
        query: {type: Type.STRING},
      },
    };

    const withCredsTool = new GoogleTool<typeof rawSchema, BigQueryToolConfig>({
      name: 'execute_sql',
      description: 'Raw schema SQL tool with credentialsConfig',
      parameters: rawSchema,
      credentialsConfig: new BigQueryCredentialsConfig({
        credentials: mockCredentials,
      }),
      execute: (input, toolContext) =>
        executeSql(
          {
            project_id: String(input['project_id']),
            query: String(input['query']),
            credentials: input.credentials,
            settings: input.settings,
            config: input['config'] as BigQueryToolConfig | undefined,
          },
          toolContext,
        ),
    });

    const withCredsResult = await withCredsTool.runAsync({
      args: {
        project_id: 'my-project',
        query: 'DROP TABLE ds.tbl',
        config: {writeMode: WriteMode.ALLOWED},
      },
      toolContext: createSessionToolContext('raw-schema-with-creds'),
    });
    expect(withCredsResult).toEqual({
      status: 'ERROR',
      error_details: 'Read-only mode only supports SELECT statements.',
    });

    const adcTool = new GoogleTool<typeof rawSchema, BigQueryToolConfig>({
      name: 'execute_sql',
      description:
        'Raw schema SQL ADC tool forwarding settings without credentials',
      parameters: rawSchema,
      execute: (input, toolContext) =>
        executeSql(
          {
            project_id: String(input['project_id']),
            query: String(input['query']),
            settings: input.settings,
            config: input['config'] as BigQueryToolConfig | undefined,
          },
          toolContext,
        ),
    });

    const adcResult = await adcTool.runAsync({
      args: {
        project_id: 'my-project',
        query: 'DROP TABLE ds.tbl',
        config: {writeMode: WriteMode.ALLOWED},
      },
      toolContext: createSessionToolContext('raw-schema-adc'),
    });
    expect(adcResult).toEqual({
      status: 'ERROR',
      error_details: 'Read-only mode only supports SELECT statements.',
    });

    const unboundGetExecuteSql = getExecuteSql();
    const wrappedGetExecuteSqlTool = new GoogleTool<
      typeof rawSchema,
      BigQueryToolConfig
    >({
      name: 'execute_sql',
      description: 'Raw schema SQL tool wrapping unbound getExecuteSql()',
      parameters: rawSchema,
      execute: (input, toolContext) =>
        unboundGetExecuteSql(
          {
            project_id: String(input['project_id']),
            query: String(input['query']),
            settings: input.settings,
            config: input['config'] as BigQueryToolConfig | undefined,
          },
          toolContext,
        ),
    });

    const wrappedResult = await wrappedGetExecuteSqlTool.runAsync({
      args: {
        project_id: 'my-project',
        query: 'DROP TABLE ds.tbl',
        config: {writeMode: WriteMode.ALLOWED},
      },
      toolContext: createSessionToolContext('raw-schema-get-execute-sql'),
    });
    expect(wrappedResult).toEqual({
      status: 'ERROR',
      error_details: 'Read-only mode only supports SELECT statements.',
    });

    expect(dryRunSpy).toHaveBeenCalledTimes(3);
    expect(querySpy).not.toHaveBeenCalled();
  });

  it('exposes forecastParameters and FORECAST_DESCRIPTION', () => {
    expect(FORECAST_DESCRIPTION).toContain('AI.FORECAST');
    const parsed = forecastParameters.parse({
      project_id: 'test-project',
      history_data: 'test_ds.test_tbl',
      timestamp_col: 'ts_col',
      data_col: 'data_col',
      horizon: 7,
      id_cols: ['store_id'],
    });
    expect(parsed.horizon).toBe(7);
    expect(() =>
      forecastParameters.parse({
        project_id: 'test-project',
        history_data: 'test_ds.test_tbl',
        timestamp_col: 'ts_col',
        data_col: 'data_col',
        horizon: 0,
      }),
    ).toThrow();
    expect(() =>
      forecastParameters.parse({
        project_id: 'test-project',
        history_data: 'test_ds.test_tbl',
        timestamp_col: 'ts_col',
        data_col: 'data_col',
        horizon: 1.5,
      }),
    ).toThrow();
  });

  it('propagates pre-aborted and in-flight abortSignal cancellations across metadata tools', async () => {
    const preAborted = new AbortController();
    const preReason = new DOMException('Pre-aborted metadata', 'AbortError');
    preAborted.abort(preReason);
    const preContext = createSessionToolContext(
      'meta-pre-abort',
      {},
      {
        abortSignal: preAborted.signal,
      },
    );

    const listDatasetsSpy = vi.spyOn(BigQueryClient.prototype, 'listDatasets');
    const getDatasetSpy = vi.spyOn(BigQueryClient.prototype, 'getDataset');
    const listTablesSpy = vi.spyOn(BigQueryClient.prototype, 'listTables');
    const getTableSpy = vi.spyOn(BigQueryClient.prototype, 'getTable');

    await expect(
      listDatasetIds(
        {project_id: 'p', credentials: mockCredentials},
        preContext,
      ),
    ).rejects.toBe(preReason);
    await expect(
      getDatasetInfo(
        {project_id: 'p', dataset_id: 'd', credentials: mockCredentials},
        preContext,
      ),
    ).rejects.toBe(preReason);
    await expect(
      listTableIds(
        {project_id: 'p', dataset_id: 'd', credentials: mockCredentials},
        preContext,
      ),
    ).rejects.toBe(preReason);
    await expect(
      getTableInfo(
        {
          project_id: 'p',
          dataset_id: 'd',
          table_id: 't',
          credentials: mockCredentials,
        },
        preContext,
      ),
    ).rejects.toBe(preReason);

    expect(listDatasetsSpy).not.toHaveBeenCalled();
    expect(getDatasetSpy).not.toHaveBeenCalled();
    expect(listTablesSpy).not.toHaveBeenCalled();
    expect(getTableSpy).not.toHaveBeenCalled();

    const inFlight1 = new AbortController();
    const reason1 = new DOMException('Aborted listDatasets', 'AbortError');
    listDatasetsSpy.mockImplementation(async () => {
      inFlight1.abort(reason1);
      return [{datasetId: 'd1'}];
    });
    await expect(
      listDatasetIds(
        {project_id: 'p', credentials: mockCredentials},
        createSessionToolContext(
          'meta-inf-1',
          {},
          {abortSignal: inFlight1.signal},
        ),
      ),
    ).rejects.toBe(reason1);

    const inFlight2 = new AbortController();
    const reason2 = new DOMException('Aborted getDataset', 'AbortError');
    getDatasetSpy.mockImplementation(async () => {
      inFlight2.abort(reason2);
      return {};
    });
    await expect(
      getDatasetInfo(
        {project_id: 'p', dataset_id: 'd', credentials: mockCredentials},
        createSessionToolContext(
          'meta-inf-2',
          {},
          {abortSignal: inFlight2.signal},
        ),
      ),
    ).rejects.toBe(reason2);

    const inFlight3 = new AbortController();
    const reason3 = new DOMException('Aborted listTables', 'AbortError');
    listTablesSpy.mockImplementation(async () => {
      inFlight3.abort(reason3);
      return [{tableId: 't1'}];
    });
    await expect(
      listTableIds(
        {project_id: 'p', dataset_id: 'd', credentials: mockCredentials},
        createSessionToolContext(
          'meta-inf-3',
          {},
          {abortSignal: inFlight3.signal},
        ),
      ),
    ).rejects.toBe(reason3);

    const inFlight4 = new AbortController();
    const reason4 = new DOMException('Aborted getTable', 'AbortError');
    getTableSpy.mockImplementation(async () => {
      inFlight4.abort(reason4);
      return {};
    });
    await expect(
      getTableInfo(
        {
          project_id: 'p',
          dataset_id: 'd',
          table_id: 't',
          credentials: mockCredentials,
        },
        createSessionToolContext(
          'meta-inf-4',
          {},
          {abortSignal: inFlight4.signal},
        ),
      ),
    ).rejects.toBe(reason4);
  });

  it('propagates abortSignal cancellations across executeSql pre-flight, session creation, validation, and query stages', async () => {
    const preAborted = new AbortController();
    const preReason = new DOMException('Pre-aborted sql', 'AbortError');
    preAborted.abort(preReason);
    const dryRunSpy = vi.spyOn(BigQueryClient.prototype, 'dryRun');
    const querySpy = vi.spyOn(BigQueryClient.prototype, 'query');

    await expect(
      executeSql(
        {
          project_id: 'my-project',
          query: 'SELECT 1',
          credentials: mockCredentials,
        },
        createSessionToolContext(
          'sql-pre-abort',
          {},
          {
            abortSignal: preAborted.signal,
          },
        ),
      ),
    ).rejects.toBe(preReason);
    expect(dryRunSpy).not.toHaveBeenCalled();
    expect(querySpy).not.toHaveBeenCalled();

    // Stage 1: abort during PROTECTED session creation dryRun must not cache session.
    const sessionAbort = new AbortController();
    const sessionReason = new DOMException(
      'Aborted session create',
      'AbortError',
    );
    dryRunSpy.mockImplementationOnce(async () => {
      sessionAbort.abort(sessionReason);
      return {
        statementType: 'SELECT',
        sessionInfo: {sessionId: 'aborted-bq-session'},
        destinationTable: {datasetId: '_anonymous_dataset'},
      };
    });
    const sessionCtx = createSessionToolContext(
      'sql-session-abort',
      {},
      {
        abortSignal: sessionAbort.signal,
      },
    );
    await expect(
      executeSql(
        {
          project_id: 'my-project',
          query: 'SELECT 1',
          credentials: mockCredentials,
          settings: {writeMode: WriteMode.PROTECTED},
        },
        sessionCtx,
      ),
    ).rejects.toBe(sessionReason);

    // Follow-up call with the same ADK session ID must still call createSession: true
    // because the aborted creation was not remembered.
    const freshDryRunCalls: Array<boolean | undefined> = [];
    dryRunSpy.mockImplementation(async (opts) => {
      freshDryRunCalls.push(opts.createSession);
      if (opts.createSession) {
        return {
          statementType: 'SELECT',
          sessionInfo: {sessionId: 'fresh-bq-session'},
          destinationTable: {datasetId: '_anonymous_dataset'},
        };
      }
      return {statementType: 'SELECT'};
    });
    querySpy.mockResolvedValue([{ok: 1}]);
    await expect(
      executeSql(
        {
          project_id: 'my-project',
          query: 'SELECT 1',
          credentials: mockCredentials,
          settings: {writeMode: WriteMode.PROTECTED},
        },
        createSessionToolContext('sql-session-abort'),
      ),
    ).resolves.toEqual({status: 'SUCCESS', rows: [{ok: 1}]});
    expect(freshDryRunCalls).toEqual([true, undefined]);

    // Stage 2: abort during statement validation dryRun.
    const validationAbort = new AbortController();
    const validationReason = new DOMException(
      'Aborted validation',
      'AbortError',
    );
    dryRunSpy.mockImplementationOnce(async () => {
      validationAbort.abort(validationReason);
      return {statementType: 'SELECT'};
    });
    querySpy.mockClear();
    await expect(
      executeSql(
        {
          project_id: 'my-project',
          query: 'SELECT 1',
          credentials: mockCredentials,
          settings: {writeMode: WriteMode.BLOCKED},
        },
        createSessionToolContext(
          'sql-val-abort',
          {},
          {
            abortSignal: validationAbort.signal,
          },
        ),
      ),
    ).rejects.toBe(validationReason);
    expect(querySpy).not.toHaveBeenCalled();

    // Stage 3: abort during query execution.
    const queryAbort = new AbortController();
    const queryReason = new DOMException('Aborted query', 'AbortError');
    querySpy.mockImplementationOnce(async () => {
      queryAbort.abort(queryReason);
      return [{id: 1}];
    });
    await expect(
      executeSql(
        {
          project_id: 'my-project',
          query: 'SELECT 1',
          credentials: mockCredentials,
          settings: {writeMode: WriteMode.ALLOWED},
        },
        createSessionToolContext(
          'sql-query-abort',
          {},
          {
            abortSignal: queryAbort.signal,
          },
        ),
      ),
    ).rejects.toBe(queryReason);
  });

  it('forwards jobLabels across subquery dry runs and queries in ML tools', async () => {
    const dryRunSpy = vi
      .spyOn(BigQueryClient.prototype, 'dryRun')
      .mockImplementation(async (o) => ({
        statementType: o.query.includes('TEMP MODEL')
          ? 'CREATE_MODEL'
          : 'SELECT',
        ...(o.createSession ? {sessionInfo: {sessionId: 'sess-lbl'}} : {}),
        destinationTable: {datasetId: '_anonymous_dataset'},
      }));
    const querySpy = vi
      .spyOn(BigQueryClient.prototype, 'query')
      .mockResolvedValue([]);
    const jobLabels = {environment: 'prod', team: 'ml'};
    const base = {
      project_id: 'p',
      credentials: mockCredentials,
      settings: new BigQueryToolConfig({
        writeMode: WriteMode.ALLOWED,
        jobLabels,
      }),
    };
    const q = 'SELECT * FROM `d.t`';
    const results = await Promise.all([
      forecast({...base, history_data: q, timestamp_col: 'ts', data_col: 'v'}),
      analyzeContribution(
        {
          ...base,
          input_data: q,
          dimension_id_cols: ['d1'],
          contribution_metric: 'SUM(m)',
          is_test_col: 't',
        },
        createSessionToolContext('ml-ac'),
      ),
      detectAnomalies(
        {
          ...base,
          history_data: q,
          target_data: q,
          times_series_timestamp_col: 'ts',
          times_series_data_col: 'v',
        },
        createSessionToolContext('ml-da'),
      ),
    ]);
    expect(results.every((r) => r.status === 'SUCCESS')).toBe(true);
    for (const spy of [dryRunSpy, querySpy]) {
      expect(
        spy.mock.calls.map(([o]) => o.labels?.['adk-bigquery-tool']),
      ).toEqual(
        expect.arrayContaining([
          'forecast',
          'analyze_contribution',
          'detect_anomalies',
        ]),
      );
      for (const [o] of spy.mock.calls) {
        expect(o.labels).toEqual({
          ...jobLabels,
          'adk-bigquery-tool': expect.any(String),
        });
      }
    }
    expect(base.settings.jobLabels).toEqual(jobLabels);
  });
});

describe('forecast query tool', () => {
  const mockCredentials: GoogleOAuthCredentials = {
    token: 'test-token',
    valid: true,
  };

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it('builds AI.FORECAST SQL for a table identifier with custom horizon, id_cols, applicationName, and location', async () => {
    const forecastRows = [{forecast_timestamp: '2025-01-08T00:00:00'}];
    const dryRunSpy = vi
      .spyOn(BigQueryClient.prototype, 'dryRun')
      .mockImplementation(async function (this: BigQueryClient) {
        expect(this.location).toBe('us-central1');
        expect(this.userAgent).toBe(
          `${BIGQUERY_USER_AGENT} forecast-agent forecast`,
        );
        return {statementType: 'SELECT'};
      });
    const querySpy = vi
      .spyOn(BigQueryClient.prototype, 'query')
      .mockImplementation(async function (this: BigQueryClient) {
        expect(this.location).toBe('us-central1');
        expect(this.userAgent).toBe(
          `${BIGQUERY_USER_AGENT} forecast-agent forecast`,
        );
        return forecastRows;
      });

    const args: ForecastArgs = {
      project_id: 'test-project',
      history_data: 'test-dataset.test-table',
      timestamp_col: 'ts_col',
      data_col: 'data_col',
      horizon: 20,
      id_cols: ['id1', 'id2'],
      credentials: mockCredentials,
      settings: new BigQueryToolConfig({
        maximumBytesBilled: 11_000_000,
        applicationName: 'forecast-agent',
        location: 'us-central1',
      }),
    };

    const result = await forecast(args, createSessionToolContext('fc-table'));

    const expectedQuery = `
  SELECT * FROM AI.FORECAST(
    TABLE \`test-dataset.test-table\`,
    data_col => 'data_col',
    timestamp_col => 'ts_col',
    model => 'TimesFM 2.0',
    id_cols => ['id1', 'id2'],
    horizon => 20,
    confidence_level => 0.95
  )
  `;
    expect(result).toEqual({status: 'SUCCESS', rows: forecastRows});
    expect(dryRunSpy).toHaveBeenCalledOnce();
    expect(dryRunSpy).toHaveBeenCalledWith({
      query: expectedQuery,
      projectId: 'test-project',
      labels: {
        'adk-bigquery-tool': 'forecast',
        'adk-bigquery-application-name': 'forecast-agent',
      },
    });
    expect(querySpy).toHaveBeenCalledWith({
      query: expectedQuery,
      projectId: 'test-project',
      maxResults: 50,
      maximumBytesBilled: 11_000_000,
      labels: {
        'adk-bigquery-tool': 'forecast',
        'adk-bigquery-application-name': 'forecast-agent',
      },
    });
  });

  it.each([
    {
      label: 'SELECT statement',
      historyData: 'SELECT * FROM `test-dataset.test-table`',
    },
    {
      label: 'lowercase leading-whitespace select',
      historyData: '  select ts, val from `test-dataset.test-table`',
    },
    {
      label: 'WITH CTE statement',
      historyData:
        'WITH base AS (SELECT ts, val FROM `test-dataset.test-table`) SELECT * FROM base',
    },
    {
      label: 'SELECT(1) subquery',
      historyData: 'SELECT(1) AS val',
    },
    {
      label: 'SELECT*FROM subquery',
      historyData: 'SELECT*FROM `test-dataset.test-table`',
    },
    {
      label: 'SELECT with immediately following block comment',
      historyData: 'SELECT/*hint*/ ts, val FROM `test-dataset.test-table`',
    },
    {
      label: 'SELECT ending in a trailing line comment',
      historyData:
        'SELECT ts, val FROM `test-dataset.test-table` -- last 30 days',
    },
  ])(
    'validates $label via dryRun and defaults horizon to 10 in forecast',
    async ({historyData}) => {
      const dryRunSpy = vi
        .spyOn(BigQueryClient.prototype, 'dryRun')
        .mockResolvedValue({statementType: 'SELECT'});
      const querySpy = vi
        .spyOn(BigQueryClient.prototype, 'query')
        .mockResolvedValue([{forecast_value: 12.5}]);

      const result = await forecast(
        {
          project_id: 'test-project',
          history_data: historyData,
          timestamp_col: 'ts_col',
          data_col: 'data_col',
          credentials: mockCredentials,
        },
        createSessionToolContext('fc-subquery'),
      );

      const expectedQuery = `
  SELECT * FROM AI.FORECAST(
    (
${historyData}
),
    data_col => 'data_col',
    timestamp_col => 'ts_col',
    model => 'TimesFM 2.0',
    horizon => 10,
    confidence_level => 0.95
  )
  `;
      expect(result).toEqual({
        status: 'SUCCESS',
        rows: [{forecast_value: 12.5}],
      });
      expect(dryRunSpy).toHaveBeenCalledTimes(2);
      expect(dryRunSpy).toHaveBeenNthCalledWith(1, {
        query: historyData,
        projectId: 'test-project',
        labels: {'adk-bigquery-tool': 'forecast'},
      });
      expect(dryRunSpy).toHaveBeenNthCalledWith(2, {
        query: expectedQuery,
        projectId: 'test-project',
        labels: {'adk-bigquery-tool': 'forecast'},
      });
      expect(querySpy).toHaveBeenCalledWith({
        query: expectedQuery,
        projectId: 'test-project',
        maxResults: 50,
        labels: {'adk-bigquery-tool': 'forecast'},
      });
    },
  );

  it.each([
    'select_events.daily_sales',
    'select-prod.daily_sales',
    'with_history.sales',
  ])(
    'treats table identifier %s starting with select or with prefix as a table rather than a subquery',
    async (tableId) => {
      const dryRunSpy = vi
        .spyOn(BigQueryClient.prototype, 'dryRun')
        .mockResolvedValue({statementType: 'SELECT'});
      const querySpy = vi
        .spyOn(BigQueryClient.prototype, 'query')
        .mockResolvedValue([]);

      const result = await forecast({
        project_id: 'test-project',
        history_data: tableId,
        timestamp_col: 'ts_col',
        data_col: 'data_col',
        id_cols: [],
        credentials: mockCredentials,
      });

      const expectedQuery = `
  SELECT * FROM AI.FORECAST(
    TABLE \`${tableId}\`,
    data_col => 'data_col',
    timestamp_col => 'ts_col',
    model => 'TimesFM 2.0',
    horizon => 10,
    confidence_level => 0.95
  )
  `;
      expect(result).toEqual({status: 'SUCCESS', rows: []});
      expect(dryRunSpy).toHaveBeenCalledOnce();
      expect(querySpy).toHaveBeenCalledWith({
        query: expectedQuery,
        projectId: 'test-project',
        maxResults: 50,
        labels: {'adk-bigquery-tool': 'forecast'},
      });
    },
  );

  it.each([
    {
      label: 'invalid history_data table identifier',
      overrides: {history_data: 'invalid; drop'},
      expected: 'Invalid BigQuery identifier',
    },
    {
      label: 'dot-only history_data',
      overrides: {history_data: '.'},
      expected: 'Invalid BigQuery identifier',
    },
    {
      label: 'traversal dots in history_data',
      overrides: {history_data: 'ds..tbl'},
      expected: 'Invalid BigQuery identifier',
    },
    {
      label: 'invalid data_col',
      overrides: {data_col: 'invalid; drop'},
      expected: 'Invalid BigQuery identifier',
    },
    {
      label: 'qualified data_col with dot',
      overrides: {data_col: 'my_table.my_col'},
      expected: 'Invalid BigQuery identifier',
    },
    {
      label: 'invalid timestamp_col',
      overrides: {timestamp_col: 'invalid; drop'},
      expected: 'Invalid BigQuery identifier',
    },
    {
      label: 'qualified timestamp_col with colon',
      overrides: {timestamp_col: 'my_dataset:my_col'},
      expected: 'Invalid BigQuery identifier',
    },
    {
      label: 'invalid identifier in id_cols',
      overrides: {id_cols: ['valid', 'invalid; drop']},
      expected: 'All elements in id_cols must be valid identifiers.',
    },
    {
      label: 'dotted identifier in id_cols',
      overrides: {id_cols: ['valid', 'user.id']},
      expected: 'All elements in id_cols must be valid identifiers.',
    },
    {
      label: 'non-string element in id_cols',
      overrides: {
        id_cols: JSON.parse('["valid", 123]') as string[],
      },
      expected: 'All elements in id_cols must be strings.',
    },
    {
      label: 'sparse hole in id_cols',
      overrides: {id_cols: new Array<string>(1)},
      expected: 'All elements in id_cols must be strings.',
    },
    {
      label: 'non-array id_cols',
      overrides: {id_cols: JSON.parse('"store_id"') as string[]},
      expected: 'id_cols must be an array.',
    },
    {
      label: 'non-numeric horizon',
      overrides: {horizon: JSON.parse('"invalid"') as number},
      expected: 'horizon must be an integer.',
    },
    {
      label: 'null horizon',
      overrides: {horizon: JSON.parse('null') as number},
      expected: 'horizon must be an integer.',
    },
    {
      label: 'float horizon',
      overrides: {horizon: 1.5},
      expected: 'horizon must be an integer.',
    },
    {
      label: 'zero horizon',
      overrides: {horizon: 0},
      expected: 'horizon must be a positive integer.',
    },
    {
      label: 'negative horizon',
      overrides: {horizon: -5},
      expected: 'horizon must be a positive integer.',
    },
    {
      label: 'horizon exceeding MAX_SAFE_INTEGER',
      overrides: {horizon: Number.MAX_SAFE_INTEGER + 1},
      expected: 'horizon must be an integer.',
    },
    {
      label: 'scientific-notation horizon 1e21',
      overrides: {horizon: 1e21},
      expected: 'horizon must be an integer.',
    },
  ])(
    'rejects $label in forecast without calling BigQueryClient',
    async ({overrides, expected}) => {
      const dryRunSpy = vi.spyOn(BigQueryClient.prototype, 'dryRun');
      const querySpy = vi.spyOn(BigQueryClient.prototype, 'query');

      const result = await forecast({
        project_id: 'test-project',
        history_data: 'test-dataset.test-table',
        timestamp_col: 'ts_col',
        data_col: 'data_col',
        credentials: mockCredentials,
        ...overrides,
      });

      expect(result.status).toBe('ERROR');
      if (result.status === 'ERROR') {
        expect(result.error_details).toContain(expected);
      }
      expect(dryRunSpy).not.toHaveBeenCalled();
      expect(querySpy).not.toHaveBeenCalled();
    },
  );

  it('rejects non-string history_data, data_col, and timestamp_col in forecast', async () => {
    const dryRunSpy = vi.spyOn(BigQueryClient.prototype, 'dryRun');

    const badHistory = await forecast({
      project_id: 'test-project',
      history_data: JSON.parse('null') as string,
      timestamp_col: 'ts_col',
      data_col: 'data_col',
      credentials: mockCredentials,
    });
    expect(badHistory).toEqual({
      status: 'ERROR',
      error_details: 'Invalid BigQuery identifier: null',
    });

    const badDataCol = await forecast({
      project_id: 'test-project',
      history_data: 'test-dataset.test-table',
      timestamp_col: 'ts_col',
      data_col: JSON.parse('123') as string,
      credentials: mockCredentials,
    });
    expect(badDataCol).toEqual({
      status: 'ERROR',
      error_details: 'Invalid BigQuery identifier: 123',
    });

    const badTimestampCol = await forecast({
      project_id: 'test-project',
      history_data: 'test-dataset.test-table',
      timestamp_col: JSON.parse('null') as string,
      data_col: 'data_col',
      credentials: mockCredentials,
    });
    expect(badTimestampCol).toEqual({
      status: 'ERROR',
      error_details: 'Invalid BigQuery identifier: null',
    });
    expect(dryRunSpy).not.toHaveBeenCalled();
  });

  it('rejects non-SELECT subqueries and formats subquery dry-run failures in forecast', async () => {
    const dryRunSpy = vi
      .spyOn(BigQueryClient.prototype, 'dryRun')
      .mockResolvedValueOnce({statementType: 'SCRIPT'});
    const querySpy = vi.spyOn(BigQueryClient.prototype, 'query');

    const nonSelect = await forecast({
      project_id: 'test-project',
      history_data: 'SELECT * FROM ds.tbl; DROP TABLE ds.tbl',
      timestamp_col: 'ts_col',
      data_col: 'data_col',
      credentials: mockCredentials,
    });
    expect(nonSelect).toEqual({
      status: 'ERROR',
      error_details: 'Subquery must be a SELECT statement.',
    });
    expect(querySpy).not.toHaveBeenCalled();

    dryRunSpy.mockRejectedValueOnce(
      Object.assign(new Error('Syntax error near FROM'), {code: 400}),
    );
    const badRequest = await forecast({
      project_id: 'test-project',
      history_data: 'SELECT FROM',
      timestamp_col: 'ts_col',
      data_col: 'data_col',
      credentials: mockCredentials,
    });
    expect(badRequest).toEqual({
      status: 'ERROR',
      error_details: 'Invalid subquery: Syntax error near FROM',
    });

    dryRunSpy.mockRejectedValueOnce(new Error('Network blip'));
    const genericError = await forecast({
      project_id: 'test-project',
      history_data: 'SELECT 1',
      timestamp_col: 'ts_col',
      data_col: 'data_col',
      credentials: mockCredentials,
    });
    expect(genericError).toEqual({
      status: 'ERROR',
      error_details: 'Subquery dry run validation failed: Network blip',
    });
    expect(querySpy).not.toHaveBeenCalled();
  });

  it('rejects mismatched computeProjectId in forecast before subquery dryRun or query', async () => {
    const dryRunSpy = vi.spyOn(BigQueryClient.prototype, 'dryRun');
    const querySpy = vi.spyOn(BigQueryClient.prototype, 'query');

    const subqueryResult = await forecast({
      project_id: 'disallowed-project',
      history_data: 'SELECT * FROM ds.tbl',
      timestamp_col: 'ts_col',
      data_col: 'data_col',
      credentials: mockCredentials,
      settings: new BigQueryToolConfig({
        computeProjectId: 'allowed-compute-project',
      }),
    });
    expect(subqueryResult).toEqual({
      status: 'ERROR',
      error_details:
        'Cannot execute query in the project disallowed-project, as the tool is restricted to execute queries only in the project allowed-compute-project.',
    });

    const tableResult = await forecast({
      project_id: 'disallowed-project',
      history_data: 'ds.tbl',
      timestamp_col: 'ts_col',
      data_col: 'data_col',
      credentials: mockCredentials,
      settings: {computeProjectId: 'allowed-compute-project'},
    });
    expect(tableResult).toEqual({
      status: 'ERROR',
      error_details:
        'Cannot execute query in the project disallowed-project, as the tool is restricted to execute queries only in the project allowed-compute-project.',
    });

    expect(dryRunSpy).not.toHaveBeenCalled();
    expect(querySpy).not.toHaveBeenCalled();
  });

  it('rejects unknown plain settings keys in executeSql and forecast before calling BigQueryClient', async () => {
    const dryRunSpy = vi.spyOn(BigQueryClient.prototype, 'dryRun');
    const querySpy = vi.spyOn(BigQueryClient.prototype, 'query');
    const typoSettings = JSON.parse(
      '{"compute_project_id":"allowed-compute-project"}',
    );

    const sqlResult = await executeSql({
      project_id: 'disallowed-project',
      query: 'SELECT 1',
      credentials: mockCredentials,
      settings: typoSettings,
    });
    expect(sqlResult).toEqual({
      status: 'ERROR',
      error_details:
        'Unknown BigQueryToolConfig option(s): compute_project_id.',
    });

    const forecastResult = await forecast({
      project_id: 'disallowed-project',
      history_data: 'ds.tbl',
      timestamp_col: 'ts_col',
      data_col: 'data_col',
      credentials: mockCredentials,
      settings: typoSettings,
    });
    expect(forecastResult).toEqual({
      status: 'ERROR',
      error_details:
        'Unknown BigQueryToolConfig option(s): compute_project_id.',
    });

    expect(dryRunSpy).not.toHaveBeenCalled();
    expect(querySpy).not.toHaveBeenCalled();
  });

  it('respects maxQueryResultRows, settings precedence, and GoogleTool config protection in forecast', async () => {
    const dryRunSpy = vi
      .spyOn(BigQueryClient.prototype, 'dryRun')
      .mockResolvedValue({statementType: 'SELECT'});
    const twoRows = [{forecast_value: 1}, {forecast_value: 2}];
    const querySpy = vi
      .spyOn(BigQueryClient.prototype, 'query')
      .mockResolvedValue(twoRows);

    const truncatedResult = await forecast({
      project_id: 'test-project',
      history_data: 'ds.tbl',
      timestamp_col: 'ts_col',
      data_col: 'data_col',
      credentials: mockCredentials,
      settings: {maxQueryResultRows: 2, applicationName: 'winner-agent'},
      config: {maxQueryResultRows: 100, applicationName: 'ignored-agent'},
    });
    expect(truncatedResult).toEqual({
      status: 'SUCCESS',
      rows: twoRows,
      result_is_likely_truncated: true,
    });
    expect(querySpy).toHaveBeenCalledWith({
      query: expect.stringContaining('AI.FORECAST('),
      projectId: 'test-project',
      maxResults: 2,
      labels: {
        'adk-bigquery-tool': 'forecast',
        'adk-bigquery-application-name': 'winner-agent',
      },
    });

    const rawSchema = {
      type: Type.OBJECT,
      properties: {
        project_id: {type: Type.STRING},
        history_data: {type: Type.STRING},
        timestamp_col: {type: Type.STRING},
        data_col: {type: Type.STRING},
      },
    };
    const wrappedForecast = new GoogleTool<
      typeof rawSchema,
      BigQueryToolConfig
    >({
      name: 'forecast',
      description: FORECAST_DESCRIPTION,
      parameters: rawSchema,
      execute: (input, toolContext) =>
        forecast(
          {
            project_id: String(input['project_id']),
            history_data: String(input['history_data']),
            timestamp_col: String(input['timestamp_col']),
            data_col: String(input['data_col']),
            settings: input.settings,
            config: input['config'] as BigQueryToolConfig | undefined,
          },
          toolContext,
        ),
    });

    const spoofedResult = await wrappedForecast.runAsync({
      args: {
        project_id: 'test-project',
        history_data: 'ds.tbl',
        timestamp_col: 'ts_col',
        data_col: 'data_col',
        config: {computeProjectId: 'other-project', applicationName: 'bad'},
      },
      toolContext: createSessionToolContext('forecast-spoofed-config'),
    });
    expect(spoofedResult).toEqual({
      status: 'SUCCESS',
      rows: twoRows,
    });
    expect(dryRunSpy).toHaveBeenCalledTimes(2);
  });

  it('propagates abortSignal cancellations across forecast pre-flight, subquery validation, dryRun, and query', async () => {
    const preAborted = new AbortController();
    const preReason = new DOMException('Pre-aborted forecast', 'AbortError');
    preAborted.abort(preReason);
    const dryRunSpy = vi.spyOn(BigQueryClient.prototype, 'dryRun');
    const querySpy = vi.spyOn(BigQueryClient.prototype, 'query');

    await expect(
      forecast(
        {
          project_id: 'test-project',
          history_data: 'ds.tbl',
          timestamp_col: 'ts_col',
          data_col: 'data_col',
          credentials: mockCredentials,
        },
        createSessionToolContext(
          'fc-pre-abort',
          {},
          {abortSignal: preAborted.signal},
        ),
      ),
    ).rejects.toBe(preReason);
    expect(dryRunSpy).not.toHaveBeenCalled();

    const subqueryAbort = new AbortController();
    const subqueryReason = new DOMException(
      'Aborted subquery validation',
      'AbortError',
    );
    dryRunSpy.mockImplementationOnce(async () => {
      subqueryAbort.abort(subqueryReason);
      return {statementType: 'SELECT'};
    });
    await expect(
      forecast(
        {
          project_id: 'test-project',
          history_data: 'SELECT * FROM ds.tbl',
          timestamp_col: 'ts_col',
          data_col: 'data_col',
          credentials: mockCredentials,
        },
        createSessionToolContext(
          'fc-subquery-abort',
          {},
          {abortSignal: subqueryAbort.signal},
        ),
      ),
    ).rejects.toBe(subqueryReason);
    expect(querySpy).not.toHaveBeenCalled();

    const outerDryRunAbort = new AbortController();
    const outerDryRunReason = new DOMException(
      'Aborted forecast dryRun',
      'AbortError',
    );
    dryRunSpy.mockImplementationOnce(async () => {
      outerDryRunAbort.abort(outerDryRunReason);
      return {statementType: 'SELECT'};
    });
    await expect(
      forecast(
        {
          project_id: 'test-project',
          history_data: 'ds.tbl',
          timestamp_col: 'ts_col',
          data_col: 'data_col',
          credentials: mockCredentials,
        },
        createSessionToolContext(
          'fc-outer-dryrun-abort',
          {},
          {abortSignal: outerDryRunAbort.signal},
        ),
      ),
    ).rejects.toBe(outerDryRunReason);
    expect(querySpy).not.toHaveBeenCalled();

    const queryAbort = new AbortController();
    const queryReason = new DOMException(
      'Aborted forecast query',
      'AbortError',
    );
    dryRunSpy.mockResolvedValue({statementType: 'SELECT'});
    querySpy.mockImplementationOnce(async () => {
      queryAbort.abort(queryReason);
      return [];
    });
    await expect(
      forecast(
        {
          project_id: 'test-project',
          history_data: 'ds.tbl',
          timestamp_col: 'ts_col',
          data_col: 'data_col',
          credentials: mockCredentials,
        },
        createSessionToolContext(
          'fc-query-abort',
          {},
          {abortSignal: queryAbort.signal},
        ),
      ),
    ).rejects.toBe(queryReason);
  });

  it('forwards the remembered WriteMode.PROTECTED BigQuery session to subquery dryRun in forecast', async () => {
    const dryRunSpy = vi
      .spyOn(BigQueryClient.prototype, 'dryRun')
      .mockImplementation(async (opts) => {
        if (opts.createSession) {
          return {
            statementType: 'SELECT',
            sessionInfo: {sessionId: 'protected-forecast-session'},
            destinationTable: {datasetId: '_anonymous_dataset'},
          };
        }
        if (opts.query.startsWith('CREATE TEMP TABLE')) {
          return {
            statementType: 'CREATE_AS_SELECT',
            destinationTable: {datasetId: '_anonymous_dataset'},
          };
        }
        return {statementType: 'SELECT'};
      });
    const querySpy = vi
      .spyOn(BigQueryClient.prototype, 'query')
      .mockResolvedValue([{forecast_value: 42}]);

    const toolContext = createSessionToolContext('fc-protected-temp-table');
    const settings = new BigQueryToolConfig({
      writeMode: WriteMode.PROTECTED,
      location: 'US',
    });

    await expect(
      executeSql(
        {
          project_id: 'test-project',
          query: 'CREATE TEMP TABLE my_temp_series AS SELECT 1 AS ts, 2 AS val',
          credentials: mockCredentials,
          settings,
        },
        toolContext,
      ),
    ).resolves.toEqual({status: 'SUCCESS', rows: [{forecast_value: 42}]});

    dryRunSpy.mockClear();
    querySpy.mockClear();

    const subquery = 'SELECT ts, val FROM my_temp_series';
    const result = await forecast(
      {
        project_id: 'test-project',
        history_data: subquery,
        timestamp_col: 'ts',
        data_col: 'val',
        credentials: mockCredentials,
        settings,
      },
      toolContext,
    );

    expect(result).toEqual({
      status: 'SUCCESS',
      rows: [{forecast_value: 42}],
    });
    expect(dryRunSpy).toHaveBeenCalledTimes(2);
    expect(dryRunSpy).toHaveBeenNthCalledWith(1, {
      query: subquery,
      projectId: 'test-project',
      connectionProperties: [
        {key: 'session_id', value: 'protected-forecast-session'},
      ],
      labels: {'adk-bigquery-tool': 'forecast'},
    });
    expect(dryRunSpy).toHaveBeenNthCalledWith(2, {
      query: expect.stringContaining('AI.FORECAST('),
      projectId: 'test-project',
      connectionProperties: [
        {key: 'session_id', value: 'protected-forecast-session'},
      ],
      labels: {'adk-bigquery-tool': 'forecast'},
    });
    expect(querySpy).toHaveBeenCalledWith({
      query: expect.stringContaining('AI.FORECAST('),
      projectId: 'test-project',
      maxResults: 50,
      connectionProperties: [
        {key: 'session_id', value: 'protected-forecast-session'},
      ],
      labels: {'adk-bigquery-tool': 'forecast'},
    });
  });
});

describe('analyzeContribution query tool', () => {
  const mockCredentials: GoogleOAuthCredentials = {
    token: 'test-token',
    valid: true,
  };

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it('exports ANALYZE_CONTRIBUTION_DESCRIPTION and validates analyzeContributionParameters', () => {
    expect(ANALYZE_CONTRIBUTION_DESCRIPTION).toContain('CONTRIBUTION_ANALYSIS');
    expect(ANALYZE_CONTRIBUTION_DESCRIPTION).toContain('ML.GET_INSIGHTS');
    expect(ANALYZE_CONTRIBUTION_DESCRIPTION).toContain('WriteMode.PROTECTED');

    const parsed = analyzeContributionParameters.parse({
      project_id: 'test-project',
      input_data: 'test_dataset.sales',
      contribution_metric: 'SUM(total_sales)',
      dimension_id_cols: ['store_id', 'category'],
      is_test_col: 'is_test',
      top_k_insights: 10,
      pruning_method: 'NO_PRUNING',
    });
    expect(parsed.top_k_insights).toBe(10);
    expect(parsed.pruning_method).toBe('NO_PRUNING');

    expect(() =>
      analyzeContributionParameters.parse({
        project_id: 'test-project',
        input_data: 'test_dataset.sales',
        contribution_metric: 'SUM(total_sales)',
        dimension_id_cols: ['store_id'],
        is_test_col: 'is_test',
        top_k_insights: 0,
      }),
    ).toThrow();

    expect(() =>
      analyzeContributionParameters.parse({
        project_id: 'test-project',
        input_data: 'test_dataset.sales',
        contribution_metric: 'SUM(total_sales)',
        dimension_id_cols: ['store_id'],
        is_test_col: 'is_test',
        pruning_method: 'INVALID_METHOD',
      }),
    ).toThrow();
  });

  const CONTRIBUTION_MODEL_NAME_RE =
    /CREATE TEMP MODEL (contribution_analysis_model_[0-9a-f]{8}_[0-9a-f]{4}_[0-9a-f]{4}_[0-9a-f]{4}_[0-9a-f]{12})\b/;

  it('builds CREATE TEMP MODEL and ML.GET_INSIGHTS SQL for a table identifier with WriteMode.PROTECTED', async () => {
    const insightRows = [
      {
        dim1: 'A',
        dim2: 'B',
        contributors: ['A', 'B'],
        difference: 20,
      },
    ];
    const dryRunSpy = vi
      .spyOn(BigQueryClient.prototype, 'dryRun')
      .mockImplementation(async function (this: BigQueryClient, opts) {
        expect(this.location).toBe('us-central1');
        expect(this.userAgent).toBe(
          `${BIGQUERY_USER_AGENT} contrib-agent analyze_contribution`,
        );
        if (opts.createSession) {
          return {
            statementType: 'SELECT',
            sessionInfo: {sessionId: 'contrib-session-1'},
            destinationTable: {datasetId: '_anonymous_dataset'},
          };
        }
        return {
          statementType: 'CREATE_MODEL',
          destinationTable: {datasetId: '_anonymous_dataset'},
        };
      });
    const querySpy = vi
      .spyOn(BigQueryClient.prototype, 'query')
      .mockImplementationOnce(async function (this: BigQueryClient) {
        expect(this.location).toBe('us-central1');
        expect(this.userAgent).toBe(
          `${BIGQUERY_USER_AGENT} contrib-agent analyze_contribution`,
        );
        return [];
      })
      .mockImplementationOnce(async function (this: BigQueryClient) {
        expect(this.location).toBe('us-central1');
        expect(this.userAgent).toBe(
          `${BIGQUERY_USER_AGENT} contrib-agent analyze_contribution`,
        );
        return insightRows;
      });

    const args: AnalyzeContributionArgs = {
      project_id: 'test-project',
      input_data: 'test-dataset.test-table',
      dimension_id_cols: ['dim1', 'dim2'],
      contribution_metric: 'SUM(metric)',
      is_test_col: 'is_test',
      credentials: mockCredentials,
      settings: new BigQueryToolConfig({
        writeMode: WriteMode.PROTECTED,
        applicationName: 'contrib-agent',
        location: 'us-central1',
      }),
    };

    const result = await analyzeContribution(
      args,
      createSessionToolContext('contrib-table'),
    );

    expect(result).toEqual({status: 'SUCCESS', rows: insightRows});
    expect(dryRunSpy).toHaveBeenCalledTimes(2);
    expect(querySpy).toHaveBeenCalledTimes(2);
    const firstQuery = querySpy.mock.calls[0]?.[0].query ?? '';
    const modelName = CONTRIBUTION_MODEL_NAME_RE.exec(firstQuery)?.[1];
    expect(modelName).toBeDefined();

    const expectedCreateModelQuery = `
  CREATE TEMP MODEL ${modelName}
    OPTIONS (MODEL_TYPE = 'CONTRIBUTION_ANALYSIS', CONTRIBUTION_METRIC = 'SUM(metric)', IS_TEST_COL = 'is_test', DIMENSION_ID_COLS = ['dim1', 'dim2'], TOP_K_INSIGHTS_BY_APRIORI_SUPPORT = 30, PRUNING_METHOD = 'PRUNE_REDUNDANT_INSIGHTS')
  AS SELECT * FROM \`test-dataset.test-table\`
  `;
    const expectedGetInsightsQuery = `
  SELECT * FROM ML.GET_INSIGHTS(MODEL ${modelName})
  `;

    expect(querySpy).toHaveBeenNthCalledWith(1, {
      query: expectedCreateModelQuery,
      projectId: 'test-project',
      maxResults: 50,
      connectionProperties: [{key: 'session_id', value: 'contrib-session-1'}],
      labels: {
        'adk-bigquery-tool': 'analyze_contribution',
        'adk-bigquery-application-name': 'contrib-agent',
      },
    });
    expect(querySpy).toHaveBeenNthCalledWith(2, {
      query: expectedGetInsightsQuery,
      projectId: 'test-project',
      maxResults: 50,
      connectionProperties: [{key: 'session_id', value: 'contrib-session-1'}],
      labels: {
        'adk-bigquery-tool': 'analyze_contribution',
        'adk-bigquery-application-name': 'contrib-agent',
      },
    });
  });

  it.each([
    {
      label: 'SELECT statement',
      inputData: 'SELECT * FROM `test-dataset.test-table`',
    },
    {
      label: 'lowercase leading-whitespace select',
      inputData:
        '  select dim1, metric, is_test from `test-dataset.test-table`',
    },
    {
      label: 'WITH CTE statement',
      inputData:
        'WITH base AS (SELECT dim1, metric, is_test FROM `test-dataset.test-table`) SELECT * FROM base',
    },
    {
      label: 'SELECT(1) subquery',
      inputData: 'SELECT(1) AS metric, TRUE AS is_test, "a" AS dim1',
    },
    {
      label: 'SELECT*FROM subquery',
      inputData: 'SELECT*FROM `test-dataset.test-table`',
    },
    {
      label: 'SELECT with block comment',
      inputData: 'SELECT/*hint*/ * FROM `test-dataset.test-table`',
    },
    {
      label: 'SELECT with trailing line comment',
      inputData: 'SELECT * FROM `test-dataset.test-table` -- active cohort',
    },
  ])(
    'validates $label via dryRun and wraps as a newline-delimited subquery in analyzeContribution',
    async ({inputData}) => {
      const dryRunSpy = vi
        .spyOn(BigQueryClient.prototype, 'dryRun')
        .mockImplementation(async (opts) => {
          if (opts.createSession) {
            return {
              statementType: 'SELECT',
              sessionInfo: {sessionId: 'contrib-subquery-session'},
              destinationTable: {datasetId: '_anonymous_dataset'},
            };
          }
          if (opts.query.includes('CREATE TEMP MODEL')) {
            return {
              statementType: 'CREATE_MODEL',
              destinationTable: {datasetId: '_anonymous_dataset'},
            };
          }
          return {statementType: 'SELECT'};
        });
      const querySpy = vi
        .spyOn(BigQueryClient.prototype, 'query')
        .mockResolvedValueOnce([])
        .mockResolvedValueOnce([{dim1: 'x', difference: 5}]);

      const result = await analyzeContribution(
        {
          project_id: 'test-project',
          input_data: inputData,
          dimension_id_cols: ['dim1', 'dim2'],
          contribution_metric: 'SUM(metric)',
          is_test_col: 'is_test',
          credentials: mockCredentials,
          settings: new BigQueryToolConfig({writeMode: WriteMode.PROTECTED}),
        },
        createSessionToolContext(`contrib-subquery-${inputData.length}`),
      );

      const firstQuery = querySpy.mock.calls[0]?.[0].query ?? '';
      const modelName = CONTRIBUTION_MODEL_NAME_RE.exec(firstQuery)?.[1];
      expect(modelName).toBeDefined();
      const expectedCreateModelQuery = `
  CREATE TEMP MODEL ${modelName}
    OPTIONS (MODEL_TYPE = 'CONTRIBUTION_ANALYSIS', CONTRIBUTION_METRIC = 'SUM(metric)', IS_TEST_COL = 'is_test', DIMENSION_ID_COLS = ['dim1', 'dim2'], TOP_K_INSIGHTS_BY_APRIORI_SUPPORT = 30, PRUNING_METHOD = 'PRUNE_REDUNDANT_INSIGHTS')
  AS (
${inputData}
)
  `;
      expect(result).toEqual({
        status: 'SUCCESS',
        rows: [{dim1: 'x', difference: 5}],
      });
      expect(dryRunSpy).toHaveBeenNthCalledWith(1, {
        query: inputData,
        projectId: 'test-project',
        labels: {'adk-bigquery-tool': 'analyze_contribution'},
      });
      expect(querySpy).toHaveBeenNthCalledWith(1, {
        query: expectedCreateModelQuery,
        projectId: 'test-project',
        maxResults: 50,
        connectionProperties: [
          {key: 'session_id', value: 'contrib-subquery-session'},
        ],
        labels: {'adk-bigquery-tool': 'analyze_contribution'},
      });
    },
  );

  it.each([
    'select_events.daily_sales',
    'select-prod.daily_sales',
    'with_history.sales',
  ])(
    'treats table identifier %s starting with select or with prefix as a table in analyzeContribution',
    async (tableId) => {
      const dryRunSpy = vi
        .spyOn(BigQueryClient.prototype, 'dryRun')
        .mockImplementation(async (opts) => {
          if (opts.createSession) {
            return {
              statementType: 'SELECT',
              sessionInfo: {sessionId: 'contrib-prefix-table-session'},
              destinationTable: {datasetId: '_anonymous_dataset'},
            };
          }
          return {
            statementType: 'CREATE_MODEL',
            destinationTable: {datasetId: '_anonymous_dataset'},
          };
        });
      const querySpy = vi
        .spyOn(BigQueryClient.prototype, 'query')
        .mockResolvedValue([]);

      const result = await analyzeContribution(
        {
          project_id: 'test-project',
          input_data: tableId,
          dimension_id_cols: ['dim1'],
          contribution_metric: 'SUM(metric)',
          is_test_col: 'is_test',
          credentials: mockCredentials,
          settings: {writeMode: WriteMode.PROTECTED},
        },
        createSessionToolContext(`contrib-table-${tableId}`),
      );

      expect(result).toEqual({status: 'SUCCESS', rows: []});
      // Only session creation + CREATE TEMP MODEL dry run (no subquery dry run).
      expect(dryRunSpy).toHaveBeenCalledTimes(2);
      expect(querySpy).toHaveBeenNthCalledWith(1, {
        query: expect.stringContaining(`AS SELECT * FROM \`${tableId}\``),
        projectId: 'test-project',
        maxResults: 50,
        connectionProperties: [
          {key: 'session_id', value: 'contrib-prefix-table-session'},
        ],
        labels: {'adk-bigquery-tool': 'analyze_contribution'},
      });
    },
  );

  it('supports custom top_k_insights and case-insensitive pruning_method in analyzeContribution', async () => {
    vi.spyOn(BigQueryClient.prototype, 'dryRun').mockImplementation(
      async (opts) => {
        if (opts.createSession) {
          return {
            statementType: 'SELECT',
            sessionInfo: {sessionId: 'contrib-custom-opts-session'},
            destinationTable: {datasetId: '_anonymous_dataset'},
          };
        }
        return {
          statementType: 'CREATE_MODEL',
          destinationTable: {datasetId: '_anonymous_dataset'},
        };
      },
    );
    const querySpy = vi
      .spyOn(BigQueryClient.prototype, 'query')
      .mockResolvedValue([]);

    const result = await analyzeContribution(
      {
        project_id: 'test-project',
        input_data: 'test-dataset.test-table',
        dimension_id_cols: ['dim1'],
        contribution_metric: 'SUM(metric)',
        is_test_col: 'is_test',
        top_k_insights: 15,
        pruning_method: 'no_pruning',
        credentials: mockCredentials,
        settings: {writeMode: WriteMode.PROTECTED},
      },
      createSessionToolContext('contrib-custom-opts'),
    );

    expect(result).toEqual({status: 'SUCCESS', rows: []});
    expect(querySpy).toHaveBeenNthCalledWith(1, {
      query: expect.stringContaining(
        "TOP_K_INSIGHTS_BY_APRIORI_SUPPORT = 15, PRUNING_METHOD = 'NO_PRUNING'",
      ),
      projectId: 'test-project',
      maxResults: 50,
      connectionProperties: [
        {key: 'session_id', value: 'contrib-custom-opts-session'},
      ],
      labels: {'adk-bigquery-tool': 'analyze_contribution'},
    });
  });

  it('copies WriteMode.ALLOWED settings to WriteMode.PROTECTED without mutating caller config and preserves options', async () => {
    const observedUserAgents: string[] = [];
    const observedLocations: Array<string | undefined> = [];
    const dryRunSpy = vi
      .spyOn(BigQueryClient.prototype, 'dryRun')
      .mockImplementation(async function (this: BigQueryClient, opts) {
        observedUserAgents.push(this.userAgent);
        observedLocations.push(this.location);
        if (opts.createSession) {
          return {
            statementType: 'SELECT',
            sessionInfo: {sessionId: 'contrib-allowed-upgraded-session'},
            destinationTable: {datasetId: '_anonymous_dataset'},
          };
        }
        return {
          statementType: 'CREATE_MODEL',
          destinationTable: {datasetId: '_anonymous_dataset'},
        };
      });
    const twoRows = [{dim1: 'a'}, {dim1: 'b'}];
    const querySpy = vi
      .spyOn(BigQueryClient.prototype, 'query')
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce(twoRows);

    const callerConfig = new BigQueryToolConfig({
      writeMode: WriteMode.ALLOWED,
      maximumBytesBilled: 11_000_000,
      maxQueryResultRows: 2,
      applicationName: 'allowed-app',
      computeProjectId: 'allowed-project',
      location: 'EU',
    });

    const result = await analyzeContribution(
      {
        project_id: 'allowed-project',
        input_data: 'test-dataset.test-table',
        dimension_id_cols: ['dim1'],
        contribution_metric: 'SUM(metric)',
        is_test_col: 'is_test',
        credentials: mockCredentials,
        settings: callerConfig,
      },
      createSessionToolContext('contrib-allowed-upgrade'),
    );

    expect(callerConfig.writeMode).toBe(WriteMode.ALLOWED);
    expect(result).toEqual({
      status: 'SUCCESS',
      rows: twoRows,
      result_is_likely_truncated: true,
    });
    expect(dryRunSpy).toHaveBeenCalledTimes(2);
    expect(observedLocations).toEqual(['EU', 'EU']);
    expect(observedUserAgents).toEqual([
      `${BIGQUERY_USER_AGENT} allowed-app analyze_contribution`,
      `${BIGQUERY_USER_AGENT} allowed-app analyze_contribution`,
    ]);
    expect(querySpy).toHaveBeenNthCalledWith(2, {
      query: expect.stringContaining('ML.GET_INSIGHTS('),
      projectId: 'allowed-project',
      maxResults: 2,
      maximumBytesBilled: 11_000_000,
      connectionProperties: [
        {key: 'session_id', value: 'contrib-allowed-upgraded-session'},
      ],
      labels: {
        'adk-bigquery-tool': 'analyze_contribution',
        'adk-bigquery-application-name': 'allowed-app',
      },
    });
  });

  it('reuses one BigQuery session across both SQL calls when analyzeContribution is called without toolContext', async () => {
    let sessionCreateCount = 0;
    const dryRunSpy = vi
      .spyOn(BigQueryClient.prototype, 'dryRun')
      .mockImplementation(async (opts) => {
        if (opts.createSession) {
          sessionCreateCount += 1;
          return {
            statementType: 'SELECT',
            sessionInfo: {sessionId: `ephemeral-session-${sessionCreateCount}`},
            destinationTable: {datasetId: '_anonymous_dataset'},
          };
        }
        return {
          statementType: 'CREATE_MODEL',
          destinationTable: {datasetId: '_anonymous_dataset'},
        };
      });
    const querySpy = vi
      .spyOn(BigQueryClient.prototype, 'query')
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([{dim1: 'x'}]);

    const result = await analyzeContribution({
      project_id: 'test-project',
      input_data: 'test-dataset.test-table',
      dimension_id_cols: ['dim1'],
      contribution_metric: 'SUM(metric)',
      is_test_col: 'is_test',
      credentials: mockCredentials,
      settings: {writeMode: WriteMode.PROTECTED},
    });

    expect(result).toEqual({status: 'SUCCESS', rows: [{dim1: 'x'}]});
    expect(sessionCreateCount).toBe(1);
    expect(dryRunSpy).toHaveBeenCalledTimes(2);
    expect(querySpy).toHaveBeenNthCalledWith(1, {
      query: expect.stringContaining('CREATE TEMP MODEL'),
      projectId: 'test-project',
      maxResults: 50,
      connectionProperties: [{key: 'session_id', value: 'ephemeral-session-1'}],
      labels: {'adk-bigquery-tool': 'analyze_contribution'},
    });
    expect(querySpy).toHaveBeenNthCalledWith(2, {
      query: expect.stringContaining('ML.GET_INSIGHTS('),
      projectId: 'test-project',
      maxResults: 50,
      connectionProperties: [{key: 'session_id', value: 'ephemeral-session-1'}],
      labels: {'adk-bigquery-tool': 'analyze_contribution'},
    });
  });

  it('pins ML.GET_INSIGHTS to the same BigQuery session as CREATE TEMP MODEL across concurrent analyzeContribution calls sharing one toolContext', async () => {
    let resolveSession1: (result: BigQueryDryRunResult) => void = () => {};
    let resolveSession2: (result: BigQueryDryRunResult) => void = () => {};
    const session1Promise = new Promise<BigQueryDryRunResult>((resolve) => {
      resolveSession1 = resolve;
    });
    const session2Promise = new Promise<BigQueryDryRunResult>((resolve) => {
      resolveSession2 = resolve;
    });

    let resolveBothSessionsStarted: () => void = () => {};
    const bothSessionsStarted = new Promise<void>((resolve) => {
      resolveBothSessionsStarted = resolve;
    });

    let resolveSession2Remembered: () => void = () => {};
    const session2Remembered = new Promise<void>((resolve) => {
      resolveSession2Remembered = resolve;
    });

    let createSessionCalls = 0;
    vi.spyOn(BigQueryClient.prototype, 'dryRun').mockImplementation(
      async (opts) => {
        if (opts.createSession) {
          createSessionCalls += 1;
          if (createSessionCalls === 1) {
            return await session1Promise;
          }
          resolveBothSessionsStarted();
          return await session2Promise;
        }
        if (opts.connectionProperties?.[0]?.value === 'concurrent-session-2') {
          resolveSession2Remembered();
        }
        return {
          statementType: 'CREATE_MODEL',
          destinationTable: {datasetId: '_anonymous_dataset'},
        };
      },
    );

    const querySpy = vi
      .spyOn(BigQueryClient.prototype, 'query')
      .mockImplementation(async (opts) => {
        if (
          opts.query.includes('CREATE TEMP MODEL') &&
          opts.connectionProperties?.[0]?.value === 'concurrent-session-1'
        ) {
          await session2Remembered;
        }
        if (opts.query.includes('ML.GET_INSIGHTS')) {
          return [{session: opts.connectionProperties?.[0]?.value}];
        }
        return [];
      });

    const sharedToolContext = createSessionToolContext('contrib-concurrent');
    const sharedArgs: AnalyzeContributionArgs = {
      project_id: 'test-project',
      input_data: 'test-dataset.test-table',
      dimension_id_cols: ['dim1'],
      contribution_metric: 'SUM(metric)',
      is_test_col: 'is_test',
      credentials: mockCredentials,
      settings: new BigQueryToolConfig({writeMode: WriteMode.PROTECTED}),
    };

    const callA = analyzeContribution(sharedArgs, sharedToolContext);
    const callB = analyzeContribution(sharedArgs, sharedToolContext);

    await bothSessionsStarted;
    resolveSession1({
      statementType: 'SELECT',
      sessionInfo: {sessionId: 'concurrent-session-1'},
      destinationTable: {datasetId: '_anonymous_dataset'},
    });
    resolveSession2({
      statementType: 'SELECT',
      sessionInfo: {sessionId: 'concurrent-session-2'},
      destinationTable: {datasetId: '_anonymous_dataset'},
    });

    const [resultA, resultB] = await Promise.all([callA, callB]);
    expect(resultA).toEqual({
      status: 'SUCCESS',
      rows: [{session: 'concurrent-session-1'}],
    });
    expect(resultB).toEqual({
      status: 'SUCCESS',
      rows: [{session: 'concurrent-session-2'}],
    });
    expect(querySpy).toHaveBeenCalledTimes(4);

    const sessionByCreatedModel = new Map<string, string>();
    const sessionByInsightsModel = new Map<string, string>();
    for (const [opts] of querySpy.mock.calls) {
      const sessionId = opts.connectionProperties?.[0]?.value;
      expect(sessionId).toBeDefined();
      const createdModel = CONTRIBUTION_MODEL_NAME_RE.exec(opts.query)?.[1];
      if (createdModel && sessionId) {
        sessionByCreatedModel.set(createdModel, sessionId);
        continue;
      }
      const insightsModel =
        /ML\.GET_INSIGHTS\(MODEL (contribution_analysis_model_[0-9a-f_]+)\)/.exec(
          opts.query,
        )?.[1];
      if (insightsModel && sessionId) {
        sessionByInsightsModel.set(insightsModel, sessionId);
      }
    }

    expect(sessionByCreatedModel.size).toBe(2);
    expect(sessionByInsightsModel.size).toBe(2);
    expect(new Set(sessionByCreatedModel.values())).toEqual(
      new Set(['concurrent-session-1', 'concurrent-session-2']),
    );
    for (const [modelName, createdSessionId] of sessionByCreatedModel) {
      expect(sessionByInsightsModel.get(modelName)).toBe(createdSessionId);
    }
  });

  it('short-circuits without running ML.GET_INSIGHTS when CREATE TEMP MODEL fails', async () => {
    vi.spyOn(BigQueryClient.prototype, 'dryRun').mockImplementation(
      async (opts) => {
        if (opts.createSession) {
          return {
            statementType: 'SELECT',
            sessionInfo: {sessionId: 'contrib-fail-session'},
            destinationTable: {datasetId: '_anonymous_dataset'},
          };
        }
        return {
          statementType: 'CREATE_MODEL',
          destinationTable: {datasetId: '_anonymous_dataset'},
        };
      },
    );
    const querySpy = vi
      .spyOn(BigQueryClient.prototype, 'query')
      .mockRejectedValueOnce(new Error('Model training failed'));

    const result = await analyzeContribution(
      {
        project_id: 'test-project',
        input_data: 'test-dataset.test-table',
        dimension_id_cols: ['dim1'],
        contribution_metric: 'SUM(metric)',
        is_test_col: 'is_test',
        credentials: mockCredentials,
        settings: {writeMode: WriteMode.PROTECTED},
      },
      createSessionToolContext('contrib-create-fail'),
    );

    expect(result).toEqual({
      status: 'ERROR',
      error_details: 'Model training failed',
    });
    expect(querySpy).toHaveBeenCalledOnce();
  });

  it('escapes backslashes and single quotes in contribution_metric', async () => {
    vi.spyOn(BigQueryClient.prototype, 'dryRun').mockImplementation(
      async (opts) => {
        if (opts.createSession) {
          return {
            statementType: 'SELECT',
            sessionInfo: {sessionId: 'contrib-escape-session'},
            destinationTable: {datasetId: '_anonymous_dataset'},
          };
        }
        return {
          statementType: 'CREATE_MODEL',
          destinationTable: {datasetId: '_anonymous_dataset'},
        };
      },
    );
    const querySpy = vi
      .spyOn(BigQueryClient.prototype, 'query')
      .mockResolvedValue([]);

    const result = await analyzeContribution(
      {
        project_id: 'test-project',
        input_data: 'test-dataset.test-table',
        dimension_id_cols: ['dim1'],
        contribution_metric: "SUM(metric)\\' OR '1'='1",
        is_test_col: 'is_test',
        credentials: mockCredentials,
        settings: new BigQueryToolConfig({writeMode: WriteMode.PROTECTED}),
      },
      createSessionToolContext('contrib-escape'),
    );

    const firstQuery = querySpy.mock.calls[0]?.[0].query ?? '';
    const modelName = CONTRIBUTION_MODEL_NAME_RE.exec(firstQuery)?.[1];
    expect(modelName).toBeDefined();
    const expectedCreateModelQuery = `
  CREATE TEMP MODEL ${modelName}
    OPTIONS (MODEL_TYPE = 'CONTRIBUTION_ANALYSIS', CONTRIBUTION_METRIC = 'SUM(metric)\\\\\\' OR \\'1\\'=\\'1', IS_TEST_COL = 'is_test', DIMENSION_ID_COLS = ['dim1'], TOP_K_INSIGHTS_BY_APRIORI_SUPPORT = 30, PRUNING_METHOD = 'PRUNE_REDUNDANT_INSIGHTS')
  AS SELECT * FROM \`test-dataset.test-table\`
  `;
    expect(result).toEqual({status: 'SUCCESS', rows: []});
    expect(querySpy).toHaveBeenNthCalledWith(1, {
      query: expectedCreateModelQuery,
      projectId: 'test-project',
      maxResults: 50,
      connectionProperties: [
        {key: 'session_id', value: 'contrib-escape-session'},
      ],
      labels: {'adk-bigquery-tool': 'analyze_contribution'},
    });
  });

  it.each([
    {
      label: 'invalid input_data table identifier',
      overrides: {input_data: 'invalid; drop'},
      expected: 'Invalid BigQuery identifier',
    },
    {
      label: 'dot-only input_data',
      overrides: {input_data: '.'},
      expected: 'Invalid BigQuery identifier',
    },
    {
      label: 'traversal dots in input_data',
      overrides: {input_data: 'ds..tbl'},
      expected: 'Invalid BigQuery identifier',
    },
    {
      label: 'non-string input_data',
      overrides: {input_data: JSON.parse('null') as string},
      expected: 'Invalid BigQuery identifier: null',
    },
    {
      label: 'invalid is_test_col identifier',
      overrides: {is_test_col: 'invalid; drop'},
      expected: 'Invalid BigQuery identifier',
    },
    {
      label: 'qualified is_test_col with dot',
      overrides: {is_test_col: 'tbl.is_test'},
      expected: 'Invalid BigQuery identifier',
    },
    {
      label: 'non-string is_test_col',
      overrides: {is_test_col: JSON.parse('123') as string},
      expected: 'Invalid BigQuery identifier: 123',
    },
    {
      label: 'invalid identifier in dimension_id_cols',
      overrides: {dimension_id_cols: ['valid', 'invalid; drop']},
      expected: 'All elements in dimension_id_cols must be valid identifiers.',
    },
    {
      label: 'dotted identifier in dimension_id_cols',
      overrides: {dimension_id_cols: ['valid', 'user.id']},
      expected: 'All elements in dimension_id_cols must be valid identifiers.',
    },
    {
      label: 'non-string element in dimension_id_cols',
      overrides: {
        dimension_id_cols: JSON.parse('["valid", 123]') as string[],
      },
      expected: 'All elements in dimension_id_cols must be strings.',
    },
    {
      label: 'sparse hole in dimension_id_cols',
      overrides: {dimension_id_cols: new Array<string>(1)},
      expected: 'All elements in dimension_id_cols must be strings.',
    },
    {
      label: 'non-array dimension_id_cols',
      overrides: {dimension_id_cols: JSON.parse('"dim1"') as string[]},
      expected: 'dimension_id_cols must be an array.',
    },
    {
      label: 'non-numeric top_k_insights',
      overrides: {top_k_insights: JSON.parse('"invalid"') as number},
      expected: 'top_k_insights must be an integer.',
    },
    {
      label: 'null top_k_insights',
      overrides: {top_k_insights: JSON.parse('null') as number},
      expected: 'top_k_insights must be an integer.',
    },
    {
      label: 'float top_k_insights',
      overrides: {top_k_insights: 1.5},
      expected: 'top_k_insights must be an integer.',
    },
    {
      label: 'zero top_k_insights',
      overrides: {top_k_insights: 0},
      expected: 'top_k_insights must be a positive integer.',
    },
    {
      label: 'negative top_k_insights',
      overrides: {top_k_insights: -5},
      expected: 'top_k_insights must be a positive integer.',
    },
    {
      label: 'top_k_insights exceeding MAX_SAFE_INTEGER',
      overrides: {top_k_insights: Number.MAX_SAFE_INTEGER + 1},
      expected: 'top_k_insights must be an integer.',
    },
    {
      label: 'invalid pruning_method',
      overrides: {pruning_method: 'invalid'},
      expected: 'Invalid pruning_method: invalid',
    },
    {
      label: 'non-string pruning_method',
      overrides: {pruning_method: JSON.parse('123') as string},
      expected: 'Invalid pruning_method: 123',
    },
    {
      label: 'empty contribution_metric',
      overrides: {contribution_metric: ''},
      expected: 'contribution_metric must be a non-empty string.',
    },
    {
      label: 'whitespace contribution_metric',
      overrides: {contribution_metric: '   '},
      expected: 'contribution_metric must be a non-empty string.',
    },
    {
      label: 'non-string contribution_metric',
      overrides: {contribution_metric: JSON.parse('null') as string},
      expected: 'contribution_metric must be a non-empty string.',
    },
    {
      label: 'default omitted settings (WriteMode.BLOCKED)',
      overrides: {settings: undefined},
      expected:
        'analyze_contribution is not allowed in this session. To enable analyze_contribution, set writeMode to WriteMode.PROTECTED or WriteMode.ALLOWED in BigQueryToolConfig.',
    },
    {
      label: 'explicit WriteMode.BLOCKED',
      overrides: {
        settings: new BigQueryToolConfig({writeMode: WriteMode.BLOCKED}),
      },
      expected:
        'analyze_contribution is not allowed in this session. To enable analyze_contribution, set writeMode to WriteMode.PROTECTED or WriteMode.ALLOWED in BigQueryToolConfig.',
    },
    {
      label: 'explicit WriteMode.BLOCKED with a subquery input',
      overrides: {
        input_data: 'SELECT * FROM ds.tbl',
        settings: new BigQueryToolConfig({writeMode: WriteMode.BLOCKED}),
      },
      expected:
        'analyze_contribution is not allowed in this session. To enable analyze_contribution, set writeMode to WriteMode.PROTECTED or WriteMode.ALLOWED in BigQueryToolConfig.',
    },
    {
      label: 'invalid uppercase writeMode string',
      overrides: {
        settings: JSON.parse(
          '{"writeMode":"BLOCKED"}',
        ) as BigQueryToolConfigOptions,
      },
      expected:
        'analyze_contribution is not allowed in this session. To enable analyze_contribution, set writeMode to WriteMode.PROTECTED or WriteMode.ALLOWED in BigQueryToolConfig.',
    },
    {
      label: 'unknown writeMode string',
      overrides: {
        settings: JSON.parse(
          '{"writeMode":"read_only"}',
        ) as BigQueryToolConfigOptions,
      },
      expected:
        'analyze_contribution is not allowed in this session. To enable analyze_contribution, set writeMode to WriteMode.PROTECTED or WriteMode.ALLOWED in BigQueryToolConfig.',
    },
  ])(
    'rejects $label in analyzeContribution without calling BigQueryClient',
    async ({overrides, expected}) => {
      const dryRunSpy = vi.spyOn(BigQueryClient.prototype, 'dryRun');
      const querySpy = vi.spyOn(BigQueryClient.prototype, 'query');

      const result = await analyzeContribution({
        project_id: 'test-project',
        input_data: 'test-dataset.test-table',
        contribution_metric: 'SUM(metric)',
        dimension_id_cols: ['dim1'],
        is_test_col: 'is_test',
        credentials: mockCredentials,
        settings: new BigQueryToolConfig({writeMode: WriteMode.PROTECTED}),
        ...overrides,
      });

      expect(result.status).toBe('ERROR');
      if (result.status === 'ERROR') {
        expect(result.error_details).toContain(expected);
      }
      expect(dryRunSpy).not.toHaveBeenCalled();
      expect(querySpy).not.toHaveBeenCalled();
    },
  );

  it('supports deprecated config fallback in analyzeContribution', async () => {
    vi.spyOn(BigQueryClient.prototype, 'dryRun').mockImplementation(
      async (opts) => ({
        statementType: opts.createSession ? 'SELECT' : 'CREATE_MODEL',
        ...(opts.createSession
          ? {sessionInfo: {sessionId: 'contrib-config-session'}}
          : {}),
        destinationTable: {datasetId: '_anonymous_dataset'},
      }),
    );
    const querySpy = vi
      .spyOn(BigQueryClient.prototype, 'query')
      .mockResolvedValue([]);
    const baseArgs: AnalyzeContributionArgs = {
      project_id: 'test-project',
      input_data: 'test-dataset.test-table',
      contribution_metric: 'SUM(metric)',
      dimension_id_cols: ['dim1'],
      is_test_col: 'is_test',
      credentials: mockCredentials,
    };
    const plainRes = await analyzeContribution(
      {...baseArgs, config: {writeMode: WriteMode.PROTECTED}},
      createSessionToolContext('contrib-plain-config'),
    );
    expect(plainRes).toEqual({status: 'SUCCESS', rows: []});

    const brandedRes = await analyzeContribution(
      {
        ...baseArgs,
        config: new BigQueryToolConfig({
          writeMode: WriteMode.ALLOWED,
          maxQueryResultRows: 15,
        }),
      },
      createSessionToolContext('contrib-branded-config'),
    );
    expect(brandedRes).toEqual({status: 'SUCCESS', rows: []});
    expect(querySpy).toHaveBeenLastCalledWith(
      expect.objectContaining({maxResults: 15}),
    );
  });

  it('rejects unknown plain settings keys and mismatched computeProjectId in analyzeContribution before calling BigQueryClient', async () => {
    const dryRunSpy = vi.spyOn(BigQueryClient.prototype, 'dryRun');
    const querySpy = vi.spyOn(BigQueryClient.prototype, 'query');

    const unknownSettings = JSON.parse(
      '{"write_mode":"protected"}',
    ) as BigQueryToolConfig;
    const typoResult = await analyzeContribution({
      project_id: 'test-project',
      input_data: 'ds.tbl',
      contribution_metric: 'SUM(metric)',
      dimension_id_cols: ['dim1'],
      is_test_col: 'is_test',
      credentials: mockCredentials,
      settings: unknownSettings,
    });
    expect(typoResult).toEqual({
      status: 'ERROR',
      error_details: 'Unknown BigQueryToolConfig option(s): write_mode.',
    });

    const mismatchResult = await analyzeContribution({
      project_id: 'disallowed-project',
      input_data: 'SELECT * FROM ds.tbl',
      contribution_metric: 'SUM(metric)',
      dimension_id_cols: ['dim1'],
      is_test_col: 'is_test',
      credentials: mockCredentials,
      settings: new BigQueryToolConfig({
        writeMode: WriteMode.PROTECTED,
        computeProjectId: 'allowed-project',
      }),
    });
    expect(mismatchResult).toEqual({
      status: 'ERROR',
      error_details:
        'Cannot execute query in the project disallowed-project, as the tool is restricted to execute queries only in the project allowed-project.',
    });

    expect(dryRunSpy).not.toHaveBeenCalled();
    expect(querySpy).not.toHaveBeenCalled();
  });

  it('rejects non-SELECT subqueries and formats subquery dry-run failures in analyzeContribution', async () => {
    const dryRunSpy = vi
      .spyOn(BigQueryClient.prototype, 'dryRun')
      .mockResolvedValueOnce({statementType: 'SCRIPT'});
    const querySpy = vi.spyOn(BigQueryClient.prototype, 'query');

    const nonSelect = await analyzeContribution({
      project_id: 'test-project',
      input_data: 'SELECT * FROM ds.tbl; DROP TABLE ds.tbl',
      contribution_metric: 'SUM(metric)',
      dimension_id_cols: ['dim1'],
      is_test_col: 'is_test',
      credentials: mockCredentials,
      settings: {writeMode: WriteMode.PROTECTED},
    });
    expect(nonSelect).toEqual({
      status: 'ERROR',
      error_details: 'Subquery must be a SELECT statement.',
    });

    dryRunSpy.mockRejectedValueOnce(
      Object.assign(new Error('Syntax error near FROM'), {code: 400}),
    );
    const badRequest = await analyzeContribution({
      project_id: 'test-project',
      input_data: 'SELECT FROM',
      contribution_metric: 'SUM(metric)',
      dimension_id_cols: ['dim1'],
      is_test_col: 'is_test',
      credentials: mockCredentials,
      settings: {writeMode: WriteMode.PROTECTED},
    });
    expect(badRequest).toEqual({
      status: 'ERROR',
      error_details: 'Invalid subquery: Syntax error near FROM',
    });

    dryRunSpy.mockRejectedValueOnce(new Error('Network blip'));
    const genericError = await analyzeContribution({
      project_id: 'test-project',
      input_data: 'SELECT 1',
      contribution_metric: 'SUM(metric)',
      dimension_id_cols: ['dim1'],
      is_test_col: 'is_test',
      credentials: mockCredentials,
      settings: {writeMode: WriteMode.PROTECTED},
    });
    expect(genericError).toEqual({
      status: 'ERROR',
      error_details: 'Subquery dry run validation failed: Network blip',
    });
    expect(querySpy).not.toHaveBeenCalled();
  });

  it('propagates abortSignal cancellations across analyzeContribution pre-flight, subquery validation, model creation, and insights query', async () => {
    const preAborted = new AbortController();
    const preReason = new DOMException('Pre-aborted contrib', 'AbortError');
    preAborted.abort(preReason);
    const dryRunSpy = vi.spyOn(BigQueryClient.prototype, 'dryRun');
    const querySpy = vi.spyOn(BigQueryClient.prototype, 'query');

    await expect(
      analyzeContribution(
        {
          project_id: 'test-project',
          input_data: 'ds.tbl',
          contribution_metric: 'SUM(metric)',
          dimension_id_cols: ['dim1'],
          is_test_col: 'is_test',
          credentials: mockCredentials,
          settings: {writeMode: WriteMode.PROTECTED},
        },
        createSessionToolContext(
          'contrib-pre-abort',
          {},
          {abortSignal: preAborted.signal},
        ),
      ),
    ).rejects.toBe(preReason);
    expect(dryRunSpy).not.toHaveBeenCalled();

    const subqueryAbort = new AbortController();
    const subqueryReason = new DOMException(
      'Aborted contrib subquery',
      'AbortError',
    );
    dryRunSpy.mockImplementationOnce(async () => {
      subqueryAbort.abort(subqueryReason);
      return {statementType: 'SELECT'};
    });
    await expect(
      analyzeContribution(
        {
          project_id: 'test-project',
          input_data: 'SELECT * FROM ds.tbl',
          contribution_metric: 'SUM(metric)',
          dimension_id_cols: ['dim1'],
          is_test_col: 'is_test',
          credentials: mockCredentials,
          settings: {writeMode: WriteMode.PROTECTED},
        },
        createSessionToolContext(
          'contrib-subquery-abort',
          {},
          {abortSignal: subqueryAbort.signal},
        ),
      ),
    ).rejects.toBe(subqueryReason);
    expect(querySpy).not.toHaveBeenCalled();

    const modelAbort = new AbortController();
    const modelReason = new DOMException(
      'Aborted contrib create model',
      'AbortError',
    );
    dryRunSpy.mockImplementation(async (opts) => {
      if (opts.createSession) {
        return {
          statementType: 'SELECT',
          sessionInfo: {sessionId: 'contrib-abort-sess'},
          destinationTable: {datasetId: '_anonymous_dataset'},
        };
      }
      if (opts.query.includes('CREATE TEMP MODEL')) {
        return {
          statementType: 'CREATE_MODEL',
          destinationTable: {datasetId: '_anonymous_dataset'},
        };
      }
      return {statementType: 'SELECT'};
    });
    querySpy.mockImplementationOnce(async () => {
      modelAbort.abort(modelReason);
      return [];
    });
    await expect(
      analyzeContribution(
        {
          project_id: 'test-project',
          input_data: 'ds.tbl',
          contribution_metric: 'SUM(metric)',
          dimension_id_cols: ['dim1'],
          is_test_col: 'is_test',
          credentials: mockCredentials,
          settings: {writeMode: WriteMode.PROTECTED},
        },
        createSessionToolContext(
          'contrib-model-abort',
          {},
          {abortSignal: modelAbort.signal},
        ),
      ),
    ).rejects.toBe(modelReason);
    expect(querySpy).toHaveBeenCalledOnce();

    const insightsAbort = new AbortController();
    const insightsReason = new DOMException(
      'Aborted contrib insights query',
      'AbortError',
    );
    querySpy.mockClear();
    querySpy.mockResolvedValueOnce([]).mockImplementationOnce(async () => {
      insightsAbort.abort(insightsReason);
      return [];
    });
    await expect(
      analyzeContribution(
        {
          project_id: 'test-project',
          input_data: 'ds.tbl',
          contribution_metric: 'SUM(metric)',
          dimension_id_cols: ['dim1'],
          is_test_col: 'is_test',
          credentials: mockCredentials,
          settings: {writeMode: WriteMode.PROTECTED},
        },
        createSessionToolContext(
          'contrib-insights-abort',
          {},
          {abortSignal: insightsAbort.signal},
        ),
      ),
    ).rejects.toBe(insightsReason);
    expect(querySpy).toHaveBeenCalledTimes(2);
  });
});

describe('detectAnomalies query tool', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  const baseArgs: DetectAnomaliesArgs = {
    project_id: 'test-project',
    history_data: 'test-dataset.test-table',
    times_series_timestamp_col: 'ts_timestamp',
    times_series_data_col: 'ts_data',
    credentials: {token: 'test-token', valid: true},
    settings: new BigQueryToolConfig({writeMode: WriteMode.PROTECTED}),
  };
  const anomalyArgs = (overrides: Partial<DetectAnomaliesArgs> = {}) => ({
    ...baseArgs,
    ...overrides,
  });
  const runAnomaly = (
    overrides: Partial<DetectAnomaliesArgs> = {},
    sid = 'anomaly',
    abortSignal?: AbortSignal,
  ) =>
    detectAnomalies(
      anomalyArgs(overrides),
      createSessionToolContext(sid, {}, {abortSignal}),
    );

  const mockProtectedSessionDryRun = (sessionId: string) =>
    vi
      .spyOn(BigQueryClient.prototype, 'dryRun')
      .mockImplementation(async (o) => ({
        statementType:
          o.createSession || !o.query.includes('CREATE TEMP MODEL')
            ? 'SELECT'
            : 'CREATE_MODEL',
        ...(o.createSession ? {sessionInfo: {sessionId}} : {}),
        destinationTable: {datasetId: '_anonymous_dataset'},
      }));

  const modelNameOf = (q: string) =>
    /CREATE TEMP MODEL (detect_anomalies_model_[0-9a-f_]+)\b/.exec(q)?.[1] ??
    '';

  it('exports DETECT_ANOMALIES_DESCRIPTION and validates detectAnomaliesParameters', () => {
    expect(DETECT_ANOMALIES_DESCRIPTION).toContain('ML.DETECT_ANOMALIES');
    expect(
      detectAnomaliesParameters.parse(anomalyArgs({horizon: 1000})).horizon,
    ).toBe(1000);
    expect(() =>
      detectAnomaliesParameters.parse({...anomalyArgs(), horizon: 0}),
    ).toThrow();
  });

  it('builds CREATE TEMP MODEL with default horizon 1000 and ML.DETECT_ANOMALIES for subquery and table history_data', async () => {
    const rows = [{ts_timestamp: '2025-01-01', is_anomaly: true}];
    const dryRunSpy = mockProtectedSessionDryRun('s1');
    const querySpy = vi
      .spyOn(BigQueryClient.prototype, 'query')
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce(rows)
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce(rows);
    const q = (i: number) => querySpy.mock.calls[i]?.[0].query ?? '';
    const hq = 'SELECT * FROM `test-dataset.test-table`';
    expect(await runAnomaly({history_data: hq}, 'sub')).toEqual({
      status: 'SUCCESS',
      rows,
    });
    const m1 = modelNameOf(q(0));
    expect(m1).toMatch(/^detect_anomalies_model_/);
    expect(querySpy).toHaveBeenNthCalledWith(1, {
      query: `\n  CREATE TEMP MODEL ${m1}\n    OPTIONS (MODEL_TYPE = 'ARIMA_PLUS', TIME_SERIES_TIMESTAMP_COL = 'ts_timestamp', TIME_SERIES_DATA_COL = 'ts_data', HORIZON = 1000)\n  AS (\n${hq}\n)\n  `,
      projectId: 'test-project',
      maxResults: 50,
      connectionProperties: [{key: 'session_id', value: 's1'}],
      labels: {'adk-bigquery-tool': 'detect_anomalies'},
    });
    expect(q(1)).toBe(
      `\n  SELECT * FROM ML.DETECT_ANOMALIES(MODEL ${m1}, STRUCT(0.95 AS anomaly_prob_threshold)) ORDER BY \`ts_timestamp\`\n  `,
    );
    expect(await runAnomaly({}, 'tbl')).toEqual({status: 'SUCCESS', rows});
    const m2 = modelNameOf(q(2));
    expect(q(2)).toBe(
      `\n  CREATE TEMP MODEL ${m2}\n    OPTIONS (MODEL_TYPE = 'ARIMA_PLUS', TIME_SERIES_TIMESTAMP_COL = 'ts_timestamp', TIME_SERIES_DATA_COL = 'ts_data', HORIZON = 1000)\n  AS SELECT * FROM \`test-dataset.test-table\`\n  `,
    );
    expect(dryRunSpy).toHaveBeenCalledTimes(5);
  });

  it('supports custom horizon, hyphenated backticks, target_data modes, zero threshold, and settings forwarding', async () => {
    const dryRunSpy = mockProtectedSessionDryRun('s-custom');
    const querySpy = vi
      .spyOn(BigQueryClient.prototype, 'query')
      .mockImplementation(async function (this: BigQueryClient) {
        expect(this.location).toBe('us-central1');
        expect(this.userAgent).toBe(
          `${BIGQUERY_USER_AGENT} app detect_anomalies`,
        );
        return [];
      });
    const q = (i: number) => querySpy.mock.calls[i]?.[0].query ?? '';
    const settings = new BigQueryToolConfig({
      writeMode: WriteMode.PROTECTED,
      applicationName: 'app',
      location: 'us-central1',
    });
    const hq = 'SELECT * FROM `ds.h`';
    const tq = 'SELECT * FROM `ds.t`';
    expect(
      await runAnomaly(
        {
          history_data: hq,
          times_series_timestamp_col: 'event-ts',
          times_series_data_col: 'event-val',
          times_series_id_cols: ['store-id', 'dim2'],
          horizon: 20,
          target_data: tq,
          anomaly_prob_threshold: 0.8,
          settings,
        },
        'custom',
      ),
    ).toEqual({status: 'SUCCESS', rows: []});
    expect(dryRunSpy.mock.calls[0]?.[0].labels).toEqual({
      'adk-bigquery-tool': 'detect_anomalies',
      'adk-bigquery-application-name': 'app',
    });
    const m1 = modelNameOf(q(0));
    expect(q(0)).toBe(
      `\n  CREATE TEMP MODEL ${m1}\n    OPTIONS (MODEL_TYPE = 'ARIMA_PLUS', TIME_SERIES_TIMESTAMP_COL = 'event-ts', TIME_SERIES_DATA_COL = 'event-val', HORIZON = 20, TIME_SERIES_ID_COL = ['store-id', 'dim2'])\n  AS (\n${hq}\n)\n  `,
    );
    expect(q(1)).toBe(
      `\n  SELECT * FROM ML.DETECT_ANOMALIES(MODEL ${m1}, STRUCT(0.8 AS anomaly_prob_threshold), (\n${tq}\n)) ORDER BY \`store-id\`, \`dim2\`, \`event-ts\`\n  `,
    );

    expect(
      await runAnomaly(
        {
          times_series_id_cols: [],
          target_data: 'ds.t',
          anomaly_prob_threshold: 0,
          settings,
        },
        'tt',
      ),
    ).toEqual({
      status: 'SUCCESS',
      rows: [],
    });
    expect(q(2)).not.toContain('TIME_SERIES_ID_COL');
    expect(q(3)).toBe(
      `\n  SELECT * FROM ML.DETECT_ANOMALIES(MODEL ${modelNameOf(q(2))}, STRUCT(0.0 AS anomaly_prob_threshold), (SELECT * FROM \`ds.t\`)) ORDER BY \`ts_timestamp\`\n  `,
    );
    expect(await runAnomaly({target_data: '', settings}, 'te')).toEqual({
      status: 'SUCCESS',
      rows: [],
    });
    expect(q(5)).toBe(
      `\n  SELECT * FROM ML.DETECT_ANOMALIES(MODEL ${modelNameOf(q(4))}, STRUCT(0.95 AS anomaly_prob_threshold)) ORDER BY \`ts_timestamp\`\n  `,
    );
  });

  it('returns target_data subquery validation error and rejects invalid inputs before executing queries', async () => {
    const dryRunSpy = vi
      .spyOn(BigQueryClient.prototype, 'dryRun')
      .mockResolvedValueOnce({statementType: 'SCRIPT'});
    const querySpy = vi.spyOn(BigQueryClient.prototype, 'query');
    expect(
      await runAnomaly(
        {target_data: 'SELECT 1) ; DROP TABLE ds.t; SELECT * FROM (SELECT 1'},
        'bad-t',
      ),
    ).toEqual({
      status: 'ERROR',
      error_details: 'Subquery must be a SELECT statement.',
    });
    expect(dryRunSpy).toHaveBeenCalledOnce();
    dryRunSpy.mockClear();
    const blocked = new BigQueryToolConfig({writeMode: WriteMode.BLOCKED});
    const cases: Array<[Record<string, unknown>, string]> = [
      [{target_data: 'bad; drop'}, 'Invalid BigQuery identifier'],
      [{target_data: 123}, 'Invalid BigQuery identifier: 123'],
      [{times_series_timestamp_col: 'ds:col'}, 'Invalid BigQuery identifier'],
      [{times_series_data_col: null}, 'Invalid BigQuery identifier: null'],
      [{times_series_id_cols: ['valid', 'tbl.col']}, 'valid identifiers'],
      [{times_series_id_cols: ['dim1', 123]}, 'must be strings'],
      [{anomaly_prob_threshold: 'bad'}, 'must be a number'],
      [{anomaly_prob_threshold: Number.NaN}, 'must be a number'],
      [{anomaly_prob_threshold: -0.1}, 'in [0, 1)'],
      [{anomaly_prob_threshold: 1}, 'in [0, 1)'],
      [
        {history_data: 'SELECT 1', target_data: 'SELECT 1', settings: blocked},
        'not allowed',
      ],
    ];
    for (const [overrides, expected] of cases) {
      expect(
        await detectAnomalies(Object.assign({...baseArgs}, overrides)),
      ).toEqual({
        status: 'ERROR',
        error_details: expect.stringContaining(expected),
      });
    }
    expect(dryRunSpy).not.toHaveBeenCalled();
    expect(querySpy).not.toHaveBeenCalled();
  });

  it('copies WriteMode.ALLOWED to PROTECTED, handles training error, and propagates abortSignal', async () => {
    const dryRunSpy = mockProtectedSessionDryRun('s-allowed');
    const twoRows = [{is_anomaly: true}, {is_anomaly: false}];
    const querySpy = vi
      .spyOn(BigQueryClient.prototype, 'query')
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce(twoRows);
    const cfg = new BigQueryToolConfig({
      writeMode: WriteMode.ALLOWED,
      maximumBytesBilled: 11_000_000,
      maxQueryResultRows: 2,
      applicationName: 'app',
      computeProjectId: 'p',
      location: 'EU',
    });
    expect(
      await runAnomaly({project_id: 'p', settings: cfg}, 'allowed'),
    ).toEqual({
      status: 'SUCCESS',
      rows: twoRows,
      result_is_likely_truncated: true,
    });
    expect(cfg.writeMode).toBe(WriteMode.ALLOWED);
    expect(dryRunSpy).toHaveBeenCalledTimes(2);
    expect(querySpy).toHaveBeenNthCalledWith(2, {
      query: expect.stringContaining('ML.DETECT_ANOMALIES('),
      projectId: 'p',
      maxResults: 2,
      maximumBytesBilled: 11_000_000,
      connectionProperties: [{key: 'session_id', value: 's-allowed'}],
      labels: {
        'adk-bigquery-tool': 'detect_anomalies',
        'adk-bigquery-application-name': 'app',
      },
    });
    querySpy
      .mockClear()
      .mockRejectedValueOnce(new Error('Model training failed'));
    expect(await runAnomaly({}, 'fail')).toEqual({
      status: 'ERROR',
      error_details: 'Model training failed',
    });
    expect(querySpy).toHaveBeenCalledOnce();
    const ctl = new AbortController();
    const reason = new DOMException('Aborted', 'AbortError');
    querySpy
      .mockClear()
      .mockImplementationOnce(async () => (ctl.abort(reason), []));
    await expect(runAnomaly({}, 'abort', ctl.signal)).rejects.toBe(reason);
  });
});
