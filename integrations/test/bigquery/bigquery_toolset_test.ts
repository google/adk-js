/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  Context,
  createSession,
  InvocationContext,
  isGoogleTool,
  LlmAgent,
  PluginManager,
} from '@google/adk';
import {
  BIGQUERY_USER_AGENT,
  BigQueryCredentialsConfig,
  BigQueryTool,
  BigQueryToolConfig,
  BigQueryToolset,
  isBigQueryTool,
  isBigQueryToolset,
  WriteMode,
} from '@google/adk-integrations';
import {Type} from '@google/genai';
import {afterEach, describe, expect, it, vi} from 'vitest';

import {BigQueryClient} from '../../src/bigquery/client.js';

function createRealContext(
  options: {
    sessionId?: string;
    state?: Record<string, unknown>;
    abortSignal?: AbortSignal;
  } = {},
): Context {
  const session = createSession({
    id: options.sessionId ?? 'bq-toolset-session',
    appName: 'bq-toolset-app',
    userId: 'bq-toolset-user',
    state: options.state,
  });
  const agent = new LlmAgent({
    name: 'bqToolsetAgent',
    model: 'gemini-flash-latest',
  });
  const invocationContext = new InvocationContext({
    invocationId: 'inv-bq-toolset-1',
    agent,
    session,
    pluginManager: new PluginManager([]),
    abortSignal: options.abortSignal,
  });
  return new Context({
    invocationContext,
    functionCallId: 'fc-bq-toolset-1',
  });
}

const ALL_TOOL_NAMES = [
  'list_dataset_ids',
  'get_dataset_info',
  'list_table_ids',
  'get_table_info',
  'get_job_info',
  'execute_sql',
  'forecast',
  'analyze_contribution',
  'detect_anomalies',
  'ask_data_insights',
];

function createCredentialsConfig(): BigQueryCredentialsConfig {
  return new BigQueryCredentialsConfig({
    clientId: 'abc',
    clientSecret: 'def',
  });
}

function mockProtectedSessionDryRun(sessionId: string) {
  return vi
    .spyOn(BigQueryClient.prototype, 'dryRun')
    .mockImplementation(async (opts) => ({
      statementType: opts.createSession ? 'SELECT' : 'CREATE_MODEL',
      ...(opts.createSession ? {sessionInfo: {sessionId}} : {}),
      destinationTable: {datasetId: '_anonymous_dataset'},
    }));
}

describe('BigQueryToolset', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('identifies BigQueryToolset instances via isBigQueryToolset', () => {
    const toolset = new BigQueryToolset();
    expect(isBigQueryToolset(toolset)).toBe(true);
    expect(isBigQueryToolset({})).toBe(false);
    expect(isBigQueryToolset(null)).toBe(false);
  });

  it('defaults toolConfig to WriteMode.BLOCKED when omitted', () => {
    const toolset = new BigQueryToolset();
    expect(toolset.toolConfig).toBeInstanceOf(BigQueryToolConfig);
    expect(toolset.toolConfig.writeMode).toBe(WriteMode.BLOCKED);
  });

  it('exposes all ten BigQuery tools by default', async () => {
    const toolset = new BigQueryToolset({
      credentialsConfig: createCredentialsConfig(),
    });

    const tools = await toolset.getTools();
    expect(tools).toHaveLength(10);
    expect(
      tools.every(
        (tool) =>
          isGoogleTool(tool) &&
          isBigQueryTool(tool) &&
          tool instanceof BigQueryTool,
      ),
    ).toBe(true);
    expect(new Set(tools.map((tool) => tool.name))).toEqual(
      new Set(ALL_TOOL_NAMES),
    );

    await toolset.close();
  });

  it('assigns toolset toolConfig to returned BigQueryTool toolConfig and toolSettings', async () => {
    const customConfig = new BigQueryToolConfig({
      writeMode: WriteMode.PROTECTED,
      maxQueryResultRows: 25,
    });
    const toolset = new BigQueryToolset({
      credentialsConfig: createCredentialsConfig(),
      toolConfig: customConfig,
    });

    const tools = await toolset.getTools();
    expect(tools).toHaveLength(10);
    for (const tool of tools) {
      expect(isGoogleTool(tool)).toBe(true);
      expect(isBigQueryTool(tool)).toBe(true);
      if (isBigQueryTool(tool)) {
        expect(tool.toolSettings).toBe(toolset.toolConfig);
        expect(tool.toolConfig).toBe(toolset.toolConfig);
      }
    }
  });

  it.each([
    {selectedTools: ['list_dataset_ids', 'get_dataset_info']},
    {selectedTools: ['list_table_ids', 'get_table_info']},
    {selectedTools: ['get_job_info']},
    {selectedTools: ['execute_sql']},
    {selectedTools: ['forecast']},
    {selectedTools: ['analyze_contribution']},
    {selectedTools: ['detect_anomalies']},
    {selectedTools: ['ask_data_insights']},
  ])(
    'exposes only the tools named in toolFilter $selectedTools',
    async ({selectedTools}) => {
      const toolset = new BigQueryToolset({
        credentialsConfig: createCredentialsConfig(),
        toolFilter: selectedTools,
      });

      const tools = await toolset.getTools();
      expect(tools).toHaveLength(selectedTools.length);
      expect(
        tools.every(
          (tool) =>
            isGoogleTool(tool) &&
            isBigQueryTool(tool) &&
            tool instanceof BigQueryTool,
        ),
      ).toBe(true);
      expect(new Set(tools.map((tool) => tool.name))).toEqual(
        new Set(selectedTools),
      );
    },
  );

  it('treats an empty toolFilter as no filter', async () => {
    const toolset = new BigQueryToolset({
      credentialsConfig: createCredentialsConfig(),
      toolFilter: [],
    });

    const tools = await toolset.getTools();
    expect(new Set(tools.map((tool) => tool.name))).toEqual(
      new Set(ALL_TOOL_NAMES),
    );
  });

  it.each([
    {selectedTools: ['unknown'], returnedTools: [] as string[]},
    {
      selectedTools: ['unknown', 'execute_sql'],
      returnedTools: ['execute_sql'],
    },
  ])(
    'skips unknown tool names in toolFilter $selectedTools',
    async ({selectedTools, returnedTools}) => {
      const toolset = new BigQueryToolset({
        credentialsConfig: createCredentialsConfig(),
        toolFilter: selectedTools,
      });

      const tools = await toolset.getTools();
      expect(tools).toHaveLength(returnedTools.length);
      expect(
        tools.every(
          (tool) =>
            isGoogleTool(tool) &&
            isBigQueryTool(tool) &&
            tool instanceof BigQueryTool,
        ),
      ).toBe(true);
      expect(new Set(tools.map((tool) => tool.name))).toEqual(
        new Set(returnedTools),
      );
    },
  );

  it('supports ToolPredicate function filtering', async () => {
    const toolset = new BigQueryToolset({
      toolFilter: (tool) => tool.name.startsWith('list_'),
    });

    const tools = await toolset.getTools();
    expect(new Set(tools.map((t) => t.name))).toEqual(
      new Set(['list_dataset_ids', 'list_table_ids']),
    );
  });

  it('forwards toolNamePrefix via getToolsWithPrefix without double-prefixing or mutating getTools', async () => {
    const toolset = new BigQueryToolset({
      toolFilter: ['execute_sql', 'list_dataset_ids'],
      toolNamePrefix: 'analytics',
    });

    const firstPrefixed = await toolset.getToolsWithPrefix();
    expect(new Set(firstPrefixed.map((tool) => tool.name))).toEqual(
      new Set(['analytics_execute_sql', 'analytics_list_dataset_ids']),
    );
    expect(
      new Set(firstPrefixed.map((tool) => tool._getDeclaration()?.name)),
    ).toEqual(new Set(['analytics_execute_sql', 'analytics_list_dataset_ids']));

    const secondPrefixed = await toolset.getToolsWithPrefix();
    expect(new Set(secondPrefixed.map((tool) => tool.name))).toEqual(
      new Set(['analytics_execute_sql', 'analytics_list_dataset_ids']),
    );

    const unprefixed = await toolset.getTools();
    expect(new Set(unprefixed.map((tool) => tool.name))).toEqual(
      new Set(['execute_sql', 'list_dataset_ids']),
    );
  });

  it('declares snake_case parameters without credentials, config, or settings', async () => {
    const toolset = new BigQueryToolset();
    const tools = await toolset.getTools();
    const getTableInfo = tools.find((tool) => tool.name === 'get_table_info');

    const declaration = getTableInfo?._getDeclaration();
    expect(declaration?.parameters?.required).toEqual([
      'project_id',
      'dataset_id',
      'table_id',
    ]);
    expect(declaration?.parameters?.properties?.['credentials']).toBe(
      undefined,
    );
    expect(declaration?.parameters?.properties?.['settings']).toBe(undefined);

    const askDataInsightsTool = tools.find(
      (tool) => tool.name === 'ask_data_insights',
    );
    const insightsDeclaration = askDataInsightsTool?._getDeclaration();
    expect(insightsDeclaration?.parameters?.required).toEqual([
      'project_id',
      'user_query_with_context',
      'table_references',
    ]);
    expect(insightsDeclaration?.parameters?.properties?.['credentials']).toBe(
      undefined,
    );
    expect(insightsDeclaration?.parameters?.properties?.['config']).toBe(
      undefined,
    );
    expect(insightsDeclaration?.parameters?.properties?.['settings']).toBe(
      undefined,
    );
  });

  it('describes the row limit and truncation flag of execute_sql', async () => {
    const toolset = new BigQueryToolset();
    const tools = await toolset.getTools();
    const executeSql = tools.find((tool) => tool.name === 'execute_sql');

    const description = executeSql?._getDeclaration()?.description;
    expect(description).toContain("{status: 'SUCCESS', rows}");
    expect(description).toContain('At most 50 rows are returned.');
    expect(description).toContain('result_is_likely_truncated');

    const singleRowToolset = new BigQueryToolset({
      toolConfig: new BigQueryToolConfig({maxQueryResultRows: 1}),
    });
    const singleRowTools = await singleRowToolset.getTools();
    const singleRowExecuteSql = singleRowTools.find(
      (tool) => tool.name === 'execute_sql',
    );
    expect(singleRowExecuteSql?._getDeclaration()?.description).toContain(
      'At most 1 row is returned.',
    );

    const customRowToolset = new BigQueryToolset({
      toolConfig: new BigQueryToolConfig({maxQueryResultRows: 15}),
    });
    const customRowTools = await customRowToolset.getTools();
    const customRowExecuteSql = customRowTools.find(
      (tool) => tool.name === 'execute_sql',
    );
    expect(customRowExecuteSql?._getDeclaration()?.description).toContain(
      'At most 15 rows are returned.',
    );
  });

  it('applies toolConfig.maxQueryResultRows to execute_sql and ask_data_insights', async () => {
    vi.spyOn(BigQueryClient.prototype, 'dryRun').mockResolvedValue({
      statementType: 'SELECT',
    });
    const querySpy = vi
      .spyOn(BigQueryClient.prototype, 'query')
      .mockResolvedValue([{id: 1}, {id: 2}]);
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(
        [
          '[{',
          '"systemMessage": {"data": {"result": {"data": [{"id": 1}, {"id": 2}, {"id": 3}], "schema": {"fields": [{"name": "id"}]}}}}',
          '}]',
        ].join('\n'),
        {status: 200},
      ),
    );

    const toolset = new BigQueryToolset({
      credentialsConfig: new BigQueryCredentialsConfig({
        credentials: {token: 'toolset-tok', valid: true},
      }),
      toolConfig: {maxQueryResultRows: 2},
    });
    const tools = await toolset.getTools();
    const executeSqlTool = tools.find((tool) => tool.name === 'execute_sql');
    const insightsTool = tools.find(
      (tool) => tool.name === 'ask_data_insights',
    );
    if (!executeSqlTool || !insightsTool) {
      throw new Error('Expected execute_sql and ask_data_insights tools.');
    }

    const sqlResult = await executeSqlTool.runAsync({
      args: {project_id: 'my-project', query: 'SELECT id FROM tbl'},
      toolContext: createRealContext(),
    });
    expect(querySpy).toHaveBeenCalledWith({
      query: 'SELECT id FROM tbl',
      projectId: 'my-project',
      maxResults: 2,
      labels: {'adk-bigquery-tool': 'execute_sql'},
    });
    expect(sqlResult).toEqual({
      status: 'SUCCESS',
      rows: [{id: 1}, {id: 2}],
      result_is_likely_truncated: true,
    });

    const insightsResult = await insightsTool.runAsync({
      args: {
        project_id: 'my-project',
        user_query_with_context: 'List ids',
        table_references: [],
      },
      toolContext: createRealContext(),
    });
    expect(insightsResult).toEqual({
      status: 'SUCCESS',
      response: [
        {
          'Data Retrieved': {
            headers: ['id'],
            rows: [[1], [2]],
            summary: 'Showing the first 2 of 3 total rows.',
          },
        },
      ],
    });
  });

  it('describes metadata tools with updated property notes and examples', async () => {
    const toolset = new BigQueryToolset();
    const tools = await toolset.getTools();
    const getDatasetInfo = tools.find((t) => t.name === 'get_dataset_info');
    const getTableInfo = tools.find((t) => t.name === 'get_table_info');
    const listTableIds = tools.find((t) => t.name === 'list_table_ids');

    expect(getDatasetInfo?._getDeclaration()?.description).toContain(
      'description',
    );
    expect(getTableInfo?._getDeclaration()?.description).toContain(
      'description',
    );
    expect(listTableIds?._getDeclaration()?.description).toContain(
      'chronic_disease_indicators',
    );
    expect(listTableIds?._getDeclaration()?.description).toContain(
      'local_data_for_better_health_county_data',
    );
  });

  it.each([
    {
      configDesc: 'no config',
      toolConfig: undefined,
    },
    {
      configDesc: 'default config',
      toolConfig: new BigQueryToolConfig(),
    },
    {
      configDesc: 'explicit WriteMode.BLOCKED',
      toolConfig: new BigQueryToolConfig({writeMode: WriteMode.BLOCKED}),
    },
  ])(
    'describes execute_sql in read-only mode when configured with $configDesc',
    async ({toolConfig}) => {
      const toolset = new BigQueryToolset({toolConfig});
      const tools = await toolset.getTools();
      const executeSql = tools.find((tool) => tool.name === 'execute_sql');

      const description = executeSql?._getDeclaration()?.description;
      expect(description).toContain("{status: 'SUCCESS', rows}");
      expect(description).toContain('At most 50 rows');
      expect(description).toContain('result_is_likely_truncated');
      expect(description).not.toContain('CREATE TABLE');
      expect(description).not.toContain('DROP TABLE');
    },
  );

  it('describes execute_sql with write examples when configured with WriteMode.ALLOWED', async () => {
    const toolset = new BigQueryToolset({
      toolConfig: new BigQueryToolConfig({writeMode: WriteMode.ALLOWED}),
    });
    const tools = await toolset.getTools();
    const executeSql = tools.find((tool) => tool.name === 'execute_sql');

    const description = executeSql?._getDeclaration()?.description;
    expect(description).toContain(
      'Run a BigQuery or BigQuery ML SQL query in the project and return the result.',
    );
    expect(description).toContain("{status: 'SUCCESS', rows}");
    expect(description).toContain('At most 50 rows');
    expect(description).toContain('result_is_likely_truncated');
    expect(description).toContain('CREATE TABLE');
    expect(description).toContain('INSERT INTO');
    expect(description).toContain('DROP TABLE');
    expect(description).toContain('CLONE');
    expect(description).toContain('CREATE MODEL');
    expect(description).toContain('ML.EVALUATE');
    expect(description).toContain('ML.PREDICT');
    expect(description).toContain('DROP MODEL');
  });

  it('describes execute_sql with protected write examples when configured with WriteMode.PROTECTED', async () => {
    const toolset = new BigQueryToolset({
      toolConfig: new BigQueryToolConfig({writeMode: WriteMode.PROTECTED}),
    });
    const tools = await toolset.getTools();
    const executeSql = tools.find((tool) => tool.name === 'execute_sql');

    const description = executeSql?._getDeclaration()?.description;
    expect(description).toContain(
      'Run a BigQuery or BigQuery ML SQL query in the project and return the result.',
    );
    expect(description).toContain("{status: 'SUCCESS', rows}");
    expect(description).toContain('At most 50 rows');
    expect(description).toContain('result_is_likely_truncated');
    expect(description).toContain('CREATE TEMP TABLE');
    expect(description).toContain('CREATE TEMP MODEL');
    expect(description).toContain('ML.EVALUATE(MODEL my_model)');
    expect(description).toContain('ML.PREDICT(MODEL my_model');
    expect(description).toContain('DROP MODEL my_model');
    expect(description).toContain(
      'Only temporary tables can be created, inserted into or deleted.',
    );
  });

  it('executes execute_sql through BigQueryToolset in default read-only mode', async () => {
    const dryRunSpy = vi
      .spyOn(BigQueryClient.prototype, 'dryRun')
      .mockResolvedValue({statementType: 'SELECT'});
    const querySpy = vi
      .spyOn(BigQueryClient.prototype, 'query')
      .mockResolvedValue([{count: 42}]);

    const toolset = new BigQueryToolset();
    const tools = await toolset.getTools();
    const executeSql = tools.find((t) => t.name === 'execute_sql');
    if (!executeSql) {
      throw new Error('Expected execute_sql tool');
    }

    const result = await executeSql.runAsync({
      args: {
        project_id: 'my-project',
        query: 'SELECT COUNT(*) FROM my_dataset.my_table',
      },
      toolContext: createRealContext(),
    });

    expect(result).toEqual({status: 'SUCCESS', rows: [{count: 42}]});
    expect(dryRunSpy).toHaveBeenCalledWith({
      query: 'SELECT COUNT(*) FROM my_dataset.my_table',
      projectId: 'my-project',
      labels: {'adk-bigquery-tool': 'execute_sql'},
    });
    expect(querySpy).toHaveBeenCalledOnce();
  });

  it('executes execute_sql through BigQueryToolset in WriteMode.PROTECTED with session connection properties', async () => {
    const dryRunSpy = vi
      .spyOn(BigQueryClient.prototype, 'dryRun')
      .mockImplementation(async (opts) => {
        if (opts.createSession) {
          return {
            statementType: 'SELECT',
            sessionInfo: {sessionId: 'toolset-bq-session'},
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
      .mockResolvedValue([]);

    const toolset = new BigQueryToolset({
      toolConfig: {writeMode: WriteMode.PROTECTED},
    });
    const tools = await toolset.getTools();
    const executeSql = tools.find((t) => t.name === 'execute_sql');
    if (!executeSql) {
      throw new Error('Expected execute_sql tool');
    }

    const toolContext = createRealContext();
    const result = await executeSql.runAsync({
      args: {
        project_id: 'my-project',
        query: 'CREATE TEMP TABLE my_table AS SELECT 1',
      },
      toolContext,
    });

    expect(result).toEqual({status: 'SUCCESS', rows: []});
    expect(dryRunSpy).toHaveBeenCalledTimes(2);
    expect(dryRunSpy).toHaveBeenNthCalledWith(1, {
      query: 'SELECT 1',
      projectId: 'my-project',
      createSession: true,
      labels: {'adk-bigquery-tool': 'execute_sql'},
    });
    expect(dryRunSpy).toHaveBeenNthCalledWith(2, {
      query: 'CREATE TEMP TABLE my_table AS SELECT 1',
      projectId: 'my-project',
      connectionProperties: [{key: 'session_id', value: 'toolset-bq-session'}],
      labels: {'adk-bigquery-tool': 'execute_sql'},
    });
    expect(querySpy).toHaveBeenCalledWith({
      query: 'CREATE TEMP TABLE my_table AS SELECT 1',
      projectId: 'my-project',
      maxResults: 50,
      connectionProperties: [{key: 'session_id', value: 'toolset-bq-session'}],
      labels: {'adk-bigquery-tool': 'execute_sql'},
    });
  });

  it('executes execute_sql through BigQueryToolset in WriteMode.ALLOWED without dry-run check', async () => {
    const dryRunSpy = vi.spyOn(BigQueryClient.prototype, 'dryRun');
    const querySpy = vi
      .spyOn(BigQueryClient.prototype, 'query')
      .mockResolvedValue([]);

    const toolset = new BigQueryToolset({
      toolConfig: {writeMode: WriteMode.ALLOWED},
    });
    const tools = await toolset.getTools();
    const executeSql = tools.find((t) => t.name === 'execute_sql');
    if (!executeSql) {
      throw new Error('Expected execute_sql tool');
    }

    const result = await executeSql.runAsync({
      args: {
        project_id: 'my-project',
        query: 'CREATE TABLE my_dataset.new_table AS SELECT 1',
      },
      toolContext: createRealContext(),
    });

    expect(result).toEqual({status: 'SUCCESS', rows: []});
    expect(dryRunSpy).not.toHaveBeenCalled();
    expect(querySpy).toHaveBeenCalledWith({
      query: 'CREATE TABLE my_dataset.new_table AS SELECT 1',
      projectId: 'my-project',
      maxResults: 50,
      labels: {'adk-bigquery-tool': 'execute_sql'},
    });
  });

  it('propagates abortSignal cancellations through tools returned by BigQueryToolset', async () => {
    const abortController = new AbortController();
    const abortReason = new DOMException('Cancelled by user', 'AbortError');
    const listDatasetsSpy = vi
      .spyOn(BigQueryClient.prototype, 'listDatasets')
      .mockImplementation(async () => {
        abortController.abort(abortReason);
        return [{datasetId: 'ds1'}];
      });

    const toolset = new BigQueryToolset({
      toolFilter: ['list_dataset_ids'],
    });
    const [listTool] = await toolset.getTools();
    if (!listTool) {
      throw new Error('Expected list_dataset_ids tool.');
    }

    await expect(
      listTool.runAsync({
        args: {project_id: 'my-project'},
        toolContext: createRealContext({abortSignal: abortController.signal}),
      }),
    ).rejects.toBe(abortReason);
    expect(listDatasetsSpy).toHaveBeenCalledOnce();
  });

  it('declares forecast parameters with required fields, optional horizon and id_cols, and no internal fields', async () => {
    const toolset = new BigQueryToolset({toolFilter: ['forecast']});
    const [forecastTool] = await toolset.getTools();
    const declaration = forecastTool?._getDeclaration();

    expect(declaration?.name).toBe('forecast');
    expect(declaration?.parameters?.required).toEqual([
      'project_id',
      'history_data',
      'timestamp_col',
      'data_col',
    ]);
    const properties = declaration?.parameters?.properties ?? {};
    expect(properties['horizon']?.type).toBe(Type.INTEGER);
    expect(properties['horizon']?.minimum).toBe(1);
    expect(properties['id_cols']?.type).toBe(Type.ARRAY);
    expect(properties['credentials']).toBeUndefined();
    expect(properties['config']).toBeUndefined();
    expect(properties['settings']).toBeUndefined();
  });

  it('validates plain toolConfig options on BigQueryToolset construction', () => {
    expect(
      () =>
        new BigQueryToolset({
          toolConfig: {applicationName: 'my agent'},
        }),
    ).toThrow('Application name should not contain spaces.');
  });

  it('forwards applicationName, location, and computeProjectId across tools returned by BigQueryToolset', async () => {
    const listDatasetsSpy = vi
      .spyOn(BigQueryClient.prototype, 'listDatasets')
      .mockImplementation(async function (this: BigQueryClient) {
        expect(this.location).toBe('us-central1');
        expect(this.userAgent).toBe(
          `${BIGQUERY_USER_AGENT} my-agent list_dataset_ids`,
        );
        return [{datasetId: 'ds1'}];
      });
    const dryRunSpy = vi
      .spyOn(BigQueryClient.prototype, 'dryRun')
      .mockImplementation(async function (this: BigQueryClient) {
        expect(this.location).toBe('us-central1');
        expect(this.userAgent).toBe(`${BIGQUERY_USER_AGENT} my-agent forecast`);
        return {statementType: 'SELECT'};
      });
    const querySpy = vi
      .spyOn(BigQueryClient.prototype, 'query')
      .mockImplementation(async function (this: BigQueryClient) {
        expect(this.location).toBe('us-central1');
        expect(this.userAgent).toBe(`${BIGQUERY_USER_AGENT} my-agent forecast`);
        return [{forecast_value: 42}];
      });

    const toolset = new BigQueryToolset({
      toolConfig: {
        applicationName: 'my-agent',
        computeProjectId: 'allowed-compute-project',
        location: 'us-central1',
      },
    });
    const tools = await toolset.getTools();
    const listTool = tools.find((tool) => tool.name === 'list_dataset_ids');
    const executeSqlTool = tools.find((tool) => tool.name === 'execute_sql');
    const forecastTool = tools.find((tool) => tool.name === 'forecast');
    if (!listTool || !executeSqlTool || !forecastTool) {
      throw new Error(
        'Expected list_dataset_ids, execute_sql, and forecast tools.',
      );
    }

    const listResult = await listTool.runAsync({
      args: {project_id: 'data-project'},
      toolContext: createRealContext(),
    });
    expect(listResult).toEqual(['ds1']);
    expect(listDatasetsSpy).toHaveBeenCalledOnce();

    const blockedSqlResult = await executeSqlTool.runAsync({
      args: {project_id: 'other-project', query: 'SELECT 1'},
      toolContext: createRealContext(),
    });
    expect(blockedSqlResult).toEqual({
      status: 'ERROR',
      error_details:
        'Cannot execute query in the project other-project, as the tool is restricted to execute queries only in the project allowed-compute-project.',
    });

    const blockedForecastResult = await forecastTool.runAsync({
      args: {
        project_id: 'other-project',
        history_data: 'SELECT * FROM ds.tbl',
        timestamp_col: 'ts',
        data_col: 'val',
      },
      toolContext: createRealContext(),
    });
    expect(blockedForecastResult).toEqual({
      status: 'ERROR',
      error_details:
        'Cannot execute query in the project other-project, as the tool is restricted to execute queries only in the project allowed-compute-project.',
    });
    expect(dryRunSpy).not.toHaveBeenCalled();
    expect(querySpy).not.toHaveBeenCalled();

    const forecastResult = await forecastTool.runAsync({
      args: {
        project_id: 'allowed-compute-project',
        history_data: 'ds.tbl',
        timestamp_col: 'ts',
        data_col: 'val',
      },
      toolContext: createRealContext(),
    });
    expect(forecastResult).toEqual({
      status: 'SUCCESS',
      rows: [{forecast_value: 42}],
    });
    expect(dryRunSpy).toHaveBeenCalledOnce();
    expect(querySpy).toHaveBeenCalledOnce();
  });

  it('declares optional boolean dry_run on execute_sql and executes dry_run through BigQueryToolset', async () => {
    const dryRunInfo = {
      configuration: {
        dryRun: true,
        query: {query: 'SELECT 123 AS num'},
      },
      jobReference: {projectId: 'my-project', location: 'US'},
    };
    const dryRunSpy = vi
      .spyOn(BigQueryClient.prototype, 'dryRun')
      .mockResolvedValue({
        statementType: 'SELECT',
        apiResponse: dryRunInfo,
      });
    const querySpy = vi.spyOn(BigQueryClient.prototype, 'query');

    const toolset = new BigQueryToolset({
      toolFilter: ['execute_sql'],
      toolConfig: {writeMode: WriteMode.ALLOWED},
    });
    const [executeSqlTool] = await toolset.getTools();
    if (!executeSqlTool) {
      throw new Error('Expected execute_sql tool.');
    }

    const declaration = executeSqlTool._getDeclaration();
    expect(declaration?.parameters?.required).toEqual(['project_id', 'query']);
    expect(declaration?.parameters?.properties?.['dry_run']?.type).toBe(
      Type.BOOLEAN,
    );
    expect(declaration?.description).toContain('dry_run');
    expect(declaration?.description).toContain('dry_run_info');

    const result = await executeSqlTool.runAsync({
      args: {
        project_id: 'my-project',
        query: 'SELECT 123 AS num',
        dry_run: true,
      },
      toolContext: createRealContext(),
    });

    expect(result).toEqual({status: 'SUCCESS', dry_run_info: dryRunInfo});
    expect(dryRunSpy).toHaveBeenCalledOnce();
    expect(querySpy).not.toHaveBeenCalled();
  });

  it('declares analyze_contribution parameters and executes analyze_contribution through BigQueryToolset', async () => {
    const dryRunSpy = mockProtectedSessionDryRun('toolset-contrib-session');
    const insightRows = [{store_id: 'S1', difference: 20}];
    const querySpy = vi
      .spyOn(BigQueryClient.prototype, 'query')
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce(insightRows);

    const blockedToolset = new BigQueryToolset({
      toolFilter: ['analyze_contribution'],
    });
    const [blockedTool] = await blockedToolset.getTools();
    if (!blockedTool) {
      throw new Error('Expected analyze_contribution tool.');
    }

    const declaration = blockedTool._getDeclaration();
    expect(declaration?.name).toBe('analyze_contribution');
    expect(declaration?.parameters?.required).toEqual([
      'project_id',
      'input_data',
      'contribution_metric',
      'dimension_id_cols',
      'is_test_col',
    ]);
    const properties = declaration?.parameters?.properties ?? {};
    expect(properties['top_k_insights']?.type).toBe(Type.INTEGER);
    expect(properties['top_k_insights']?.minimum).toBe(1);
    expect(properties['pruning_method']?.type).toBe(Type.STRING);
    expect(properties['pruning_method']?.enum).toEqual([
      'NO_PRUNING',
      'PRUNE_REDUNDANT_INSIGHTS',
    ]);
    expect(properties['credentials']).toBeUndefined();
    expect(properties['config']).toBeUndefined();
    expect(properties['settings']).toBeUndefined();

    const blockedResult = await blockedTool.runAsync({
      args: {
        project_id: 'my-project',
        input_data: 'my_dataset.my_sales',
        contribution_metric: 'SUM(total_sales)',
        dimension_id_cols: ['store_id'],
        is_test_col: 'is_test',
      },
      toolContext: createRealContext(),
    });
    expect(blockedResult).toEqual({
      status: 'ERROR',
      error_details:
        'analyze_contribution is not allowed in this session. To enable analyze_contribution, set writeMode to WriteMode.PROTECTED or WriteMode.ALLOWED in BigQueryToolConfig.',
    });
    expect(dryRunSpy).not.toHaveBeenCalled();

    const protectedToolset = new BigQueryToolset({
      toolFilter: ['analyze_contribution'],
      toolConfig: {writeMode: WriteMode.PROTECTED},
    });
    const [protectedTool] = await protectedToolset.getTools();
    if (!protectedTool) {
      throw new Error('Expected analyze_contribution tool.');
    }

    const result = await protectedTool.runAsync({
      args: {
        project_id: 'my-project',
        input_data: 'my_dataset.my_sales',
        contribution_metric: 'SUM(total_sales)',
        dimension_id_cols: ['store_id'],
        is_test_col: 'is_test',
      },
      toolContext: createRealContext({sessionId: 'bq-toolset-contrib-session'}),
    });
    expect(result).toEqual({status: 'SUCCESS', rows: insightRows});
    expect(querySpy).toHaveBeenCalledTimes(2);
    const firstQuery = querySpy.mock.calls[0]?.[0].query ?? '';
    const modelName =
      /CREATE TEMP MODEL (contribution_analysis_model_[0-9a-f]{8}_[0-9a-f]{4}_[0-9a-f]{4}_[0-9a-f]{4}_[0-9a-f]{12})\b/.exec(
        firstQuery,
      )?.[1];
    expect(modelName).toBeDefined();
    expect(querySpy).toHaveBeenNthCalledWith(1, {
      query: expect.stringContaining(`CREATE TEMP MODEL ${modelName}`),
      projectId: 'my-project',
      maxResults: 50,
      connectionProperties: [
        {key: 'session_id', value: 'toolset-contrib-session'},
      ],
      labels: {'adk-bigquery-tool': 'analyze_contribution'},
    });
    expect(querySpy).toHaveBeenNthCalledWith(2, {
      query: expect.stringContaining(
        `SELECT * FROM ML.GET_INSIGHTS(MODEL ${modelName})`,
      ),
      projectId: 'my-project',
      maxResults: 50,
      connectionProperties: [
        {key: 'session_id', value: 'toolset-contrib-session'},
      ],
      labels: {'adk-bigquery-tool': 'analyze_contribution'},
    });
  });

  it('declares get_job_info and executes through BigQueryToolset', async () => {
    const meta = {kind: 'bigquery#job', id: 'p:US.bquxjob_123'};
    const spy = vi
      .spyOn(BigQueryClient.prototype, 'getJob')
      .mockImplementation(async function (this: BigQueryClient, ref) {
        expect(this.location).toBe('US');
        expect(this.userAgent).toBe(`${BIGQUERY_USER_AGENT} job get_job_info`);
        expect(ref).toEqual({projectId: 'p', jobId: 'bquxjob_123'});
        return meta;
      });
    const [tool] = await new BigQueryToolset({
      toolFilter: ['get_job_info'],
      toolConfig: {applicationName: 'job', location: 'US'},
    }).getTools();
    expect(tool?._getDeclaration()?.parameters?.required).toEqual([
      'project_id',
      'job_id',
    ]);
    const res = await tool?.runAsync({
      args: {project_id: 'p', job_id: 'bquxjob_123'},
      toolContext: createRealContext(),
    });
    expect(res).toEqual(meta);
    expect(spy).toHaveBeenCalledOnce();
  });

  it('declares detect_anomalies and executes through BigQueryToolset', async () => {
    const dryRunSpy = mockProtectedSessionDryRun('toolset-anomaly-session');
    const rows = [{ts_timestamp: '2025-01-01', is_anomaly: true}];
    const querySpy = vi
      .spyOn(BigQueryClient.prototype, 'query')
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce(rows);
    const [blocked] = await new BigQueryToolset({
      toolFilter: ['detect_anomalies'],
    }).getTools();
    const decl = blocked?._getDeclaration();
    expect(decl?.name).toBe('detect_anomalies');
    expect(decl?.parameters?.required).toEqual([
      'project_id',
      'history_data',
      'times_series_timestamp_col',
      'times_series_data_col',
    ]);
    const p = decl?.parameters?.properties ?? {};
    expect([
      p['horizon']?.type,
      p['target_data']?.type,
      p['times_series_id_cols']?.type,
      p['anomaly_prob_threshold']?.type,
    ]).toEqual([Type.INTEGER, Type.STRING, Type.ARRAY, Type.NUMBER]);
    const args = {
      project_id: 'p',
      history_data: 'ds.h',
      times_series_timestamp_col: 'ts',
      times_series_data_col: 'val',
    };
    const ctx = createRealContext({sessionId: 'bq-toolset-anomaly'});
    expect(await blocked?.runAsync({args, toolContext: ctx})).toEqual({
      status: 'ERROR',
      error_details: expect.stringContaining(
        'anomaly detection is not allowed',
      ),
    });
    expect(dryRunSpy).not.toHaveBeenCalled();

    const [tool] = await new BigQueryToolset({
      toolFilter: ['detect_anomalies'],
      toolConfig: {writeMode: WriteMode.PROTECTED},
    }).getTools();
    const ok = await tool?.runAsync({
      args: {...args, target_data: 'ds.t'},
      toolContext: ctx,
    });
    expect(ok).toEqual({status: 'SUCCESS', rows});
    expect(querySpy.mock.calls[1]?.[0]).toMatchObject({
      query: expect.stringContaining(
        'ML.DETECT_ANOMALIES(MODEL detect_anomalies_model_',
      ),
      connectionProperties: [
        {key: 'session_id', value: 'toolset-anomaly-session'},
      ],
    });
  });
});
