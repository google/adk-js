/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  Context,
  InvocationContext,
  LlmAgent,
  PluginManager,
  type Skill,
  SkillToolset,
  createSession,
  isGoogleTool,
} from '@google/adk';
import {
  SpannerCapabilities,
  SpannerCredentialsConfig,
  SpannerToolSettings,
  SpannerToolset,
  isSpannerToolset,
} from '@google/adk-integrations';
import {internalStateKey} from '@google/adk/internal';
import {PassThrough} from 'node:stream';
import {afterEach, describe, expect, it, vi} from 'vitest';
import {DEFAULT_SPANNER_TOOL_NAME_PREFIX} from '../../src/spanner/spanner_toolset.js';

import {
  type GetSpannerClientOptions,
  type InternalGetSpannerClientOptions,
  SpannerClient,
  getSpannerClient,
} from '../../src/spanner/client.js';

const realWithDatabase = SpannerClient.prototype.withDatabase;

vi.mock('@google-cloud/spanner', () => {
  throw new Error("Cannot find package '@google-cloud/spanner'");
});

const ALL_TOOL_NAMES = [
  'list_table_names',
  'list_table_indexes',
  'list_table_index_columns',
  'list_named_schemas',
  'get_table_schema',
  'execute_sql',
  'similarity_search',
];

function createMockToolContext(options?: {
  abortSignal?: AbortSignal;
  state?: Record<string, unknown>;
  agentName?: string;
}): Context {
  const session = createSession({
    id: 'session-spanner-toolset',
    appName: 'spannerToolsetApp',
    userId: 'spannerUser',
    state: options?.state ? {...options.state} : {},
  });
  const agent = new LlmAgent({
    name: options?.agentName ?? 'spannerToolsetAgent',
    model: 'gemini-flash-latest',
  });
  const invocationContext = new InvocationContext({
    invocationId: 'inv-spanner-toolset',
    agent,
    session,
    pluginManager: new PluginManager(),
    abortSignal: options?.abortSignal,
  });
  return new Context({invocationContext, functionCallId: 'fc-1'});
}

function createCredentialsConfig(): SpannerCredentialsConfig {
  return new SpannerCredentialsConfig({
    clientId: 'abc',
    clientSecret: 'def',
  });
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

describe('SpannerToolset', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('identifies SpannerToolset instances via isSpannerToolset and defaults toolNamePrefix', () => {
    const toolset = new SpannerToolset();

    expect(DEFAULT_SPANNER_TOOL_NAME_PREFIX).toBe('spanner');
    expect(isSpannerToolset(toolset)).toBe(true);
    expect(toolset.toolNamePrefix).toBe('spanner');
    expect(toolset.spannerToolSettings).toBeInstanceOf(SpannerToolSettings);
    expect(toolset.spannerToolSettings.capabilities).toEqual([
      SpannerCapabilities.DATA_READ,
    ]);
    expect(isSpannerToolset({})).toBe(false);
    expect(isSpannerToolset(null)).toBe(false);
    expect(isSpannerToolset(undefined)).toBe(false);
  });

  it('exposes seven unprefixed GoogleTool instances by default and prefixes them via getToolsWithPrefix', async () => {
    const toolset = new SpannerToolset({
      credentialsConfig: createCredentialsConfig(),
    });

    const coldPrefixedTools = await toolset.getToolsWithPrefix();
    const repeatedPrefixedTools = await toolset.getToolsWithPrefix();
    const unprefixedTools = await toolset.getTools();

    expect(unprefixedTools).toHaveLength(7);
    expect(unprefixedTools.every((tool) => isGoogleTool(tool))).toBe(true);
    expect(new Set(unprefixedTools.map((tool) => tool.name))).toEqual(
      new Set(ALL_TOOL_NAMES),
    );

    const expectedPrefixedNames = new Set(
      ALL_TOOL_NAMES.map((name) => `spanner_${name}`),
    );
    expect(new Set(coldPrefixedTools.map((tool) => tool.name))).toEqual(
      expectedPrefixedNames,
    );
    expect(new Set(repeatedPrefixedTools.map((tool) => tool.name))).toEqual(
      expectedPrefixedNames,
    );
    expect(
      coldPrefixedTools.map((tool) => tool._getDeclaration()?.name),
    ).toEqual(coldPrefixedTools.map((tool) => tool.name));
    expect(unprefixedTools.map((tool) => tool._getDeclaration()?.name)).toEqual(
      unprefixedTools.map((tool) => tool.name),
    );

    await toolset.close();
  });

  it.each([
    {selectedTools: ['list_table_names', 'get_table_schema']},
    {selectedTools: ['execute_sql']},
    {selectedTools: ['similarity_search']},
  ])(
    'exposes only the tools named in toolFilter $selectedTools',
    async ({selectedTools}) => {
      const toolset = new SpannerToolset({
        credentialsConfig: createCredentialsConfig(),
        toolFilter: selectedTools,
        spannerToolSettings: new SpannerToolSettings(),
      });

      const tools = await toolset.getTools();
      expect(tools).toHaveLength(selectedTools.length);
      expect(tools.every((tool) => isGoogleTool(tool))).toBe(true);
      expect(new Set(tools.map((tool) => tool.name))).toEqual(
        new Set(selectedTools),
      );
    },
  );

  it('treats an empty toolFilter array as exposing all enabled tools', async () => {
    const toolset = new SpannerToolset({
      credentialsConfig: createCredentialsConfig(),
      toolFilter: [],
    });

    const tools = await toolset.getTools();
    expect(tools).toHaveLength(7);
    expect(new Set(tools.map((tool) => tool.name))).toEqual(
      new Set(ALL_TOOL_NAMES),
    );
  });

  it('defensively copies caller-supplied toolFilter and accepts readonly string arrays', async () => {
    const mutableFilter = ['list_table_names'];
    const mutableToolset = new SpannerToolset({toolFilter: mutableFilter});
    mutableFilter.push('execute_sql');

    const mutableTools = await mutableToolset.getTools();
    expect(mutableTools.map((t) => t.name)).toEqual(['list_table_names']);

    const readonlyFilter: readonly string[] = ['get_table_schema'];
    const readonlyToolset = new SpannerToolset({toolFilter: readonlyFilter});
    const readonlyTools = await readonlyToolset.getTools();
    expect(readonlyTools.map((t) => t.name)).toEqual(['get_table_schema']);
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
      const toolset = new SpannerToolset({
        credentialsConfig: createCredentialsConfig(),
        toolFilter: selectedTools,
        spannerToolSettings: new SpannerToolSettings(),
      });

      const tools = await toolset.getTools();
      expect(tools).toHaveLength(returnedTools.length);
      expect(tools.every((tool) => isGoogleTool(tool))).toBe(true);
      expect(new Set(tools.map((tool) => tool.name))).toEqual(
        new Set(returnedTools),
      );
    },
  );

  it.each([
    {
      selectedTools: ['execute_sql', 'list_table_names'],
      returnedTools: ['list_table_names'],
    },
    {
      selectedTools: ['similarity_search', 'list_table_names'],
      returnedTools: ['list_table_names'],
    },
    {
      selectedTools: ['execute_sql', 'similarity_search'],
      returnedTools: [] as string[],
    },
    {
      selectedTools: ['list_table_names', 'list_table_indexes'],
      returnedTools: ['list_table_names', 'list_table_indexes'],
    },
  ])(
    'excludes execute_sql and similarity_search when DATA_READ capability is disabled for $selectedTools',
    async ({selectedTools, returnedTools}) => {
      const toolset = new SpannerToolset({
        credentialsConfig: createCredentialsConfig(),
        toolFilter: selectedTools,
        spannerToolSettings: new SpannerToolSettings({capabilities: []}),
      });

      const tools = await toolset.getTools();
      expect(tools).toHaveLength(returnedTools.length);
      expect(tools.every((tool) => isGoogleTool(tool))).toBe(true);
      expect(new Set(tools.map((tool) => tool.name))).toEqual(
        new Set(returnedTools),
      );
    },
  );

  it('supports ToolPredicate filtering and custom toolNamePrefix options', async () => {
    const customPrefixedToolset = new SpannerToolset({
      toolFilter: (tool) => tool.name.startsWith('list_'),
      toolNamePrefix: 'customSpanner',
    });

    const unprefixed = await customPrefixedToolset.getTools();
    expect(new Set(unprefixed.map((t) => t.name))).toEqual(
      new Set([
        'list_table_names',
        'list_table_indexes',
        'list_table_index_columns',
        'list_named_schemas',
      ]),
    );

    const prefixed = await customPrefixedToolset.getToolsWithPrefix();
    expect(new Set(prefixed.map((t) => t.name))).toEqual(
      new Set([
        'customSpanner_list_table_names',
        'customSpanner_list_table_indexes',
        'customSpanner_list_table_index_columns',
        'customSpanner_list_named_schemas',
      ]),
    );

    const noPrefixToolset = new SpannerToolset({
      toolFilter: ['execute_sql'],
      toolNamePrefix: '',
    });
    const noPrefixTools = await noPrefixToolset.getToolsWithPrefix();
    expect(noPrefixTools.map((t) => t.name)).toEqual(['execute_sql']);
  });

  it('strips credentials and settings from FunctionDeclaration and interpolates row-limit wording', async () => {
    const defaultToolset = new SpannerToolset();
    const defaultTools = await defaultToolset.getTools();
    const getSchemaTool = defaultTools.find(
      (t) => t.name === 'get_table_schema',
    );
    const schemaDecl = getSchemaTool?._getDeclaration();
    expect(schemaDecl?.parameters?.required).toEqual([
      'project_id',
      'instance_id',
      'database_id',
      'table_name',
    ]);
    expect(schemaDecl?.parameters?.properties?.['credentials']).toBeUndefined();
    expect(schemaDecl?.parameters?.properties?.['settings']).toBeUndefined();

    const defaultExecSql = defaultTools.find((t) => t.name === 'execute_sql');
    expect(defaultExecSql?._getDeclaration()?.description).toContain(
      'At most 50 rows are returned.',
    );

    const singleRowToolset = new SpannerToolset({
      spannerToolSettings: {maxExecutedQueryResultRows: 1},
    });
    const singleRowTools = await singleRowToolset.getTools();
    const singleExecSql = singleRowTools.find((t) => t.name === 'execute_sql');
    expect(singleExecSql?._getDeclaration()?.description).toContain(
      'At most 1 row is returned.',
    );

    const customRowToolset = new SpannerToolset({
      spannerToolSettings: new SpannerToolSettings({
        maxExecutedQueryResultRows: 15,
      }),
    });
    const customRowTools = await customRowToolset.getTools();
    const customExecSql = customRowTools.find((t) => t.name === 'execute_sql');
    expect(customExecSql?._getDeclaration()?.description).toContain(
      'At most 15 rows are returned.',
    );

    const searchTool = defaultTools.find((t) => t.name === 'similarity_search');
    const searchDecl = searchTool?._getDeclaration();
    expect(searchDecl?.parameters?.required).toEqual([
      'project_id',
      'instance_id',
      'database_id',
      'table_name',
      'query',
      'embedding_column_to_search',
      'columns',
      'embedding_options',
    ]);
    expect(searchDecl?.parameters?.properties?.['credentials']).toBeUndefined();
    expect(searchDecl?.parameters?.properties?.['settings']).toBeUndefined();
    expect(
      searchDecl?.parameters?.properties?.['embedding_options'],
    ).toBeDefined();
    expect(
      searchDecl?.parameters?.properties?.['search_options'],
    ).toBeDefined();
  });

  it('executes tools end-to-end through GoogleTool.runAsync while overwriting forged credentials and settings', async () => {
    const trustedCreds = {token: 'trusted-token', valid: true};
    let observedCreds: unknown;
    const sixtyRows = Array.from({length: 60}, (_, idx) => [idx]);

    const fakeModule = {
      Spanner: class {
        instance() {
          return {
            database: () => ({
              databaseDialect: 'GOOGLE_STANDARD_SQL',
              runStream: () => {
                const stream = new PassThrough({objectMode: true});
                queueMicrotask(() => {
                  for (const row of sixtyRows) {
                    stream.push(row);
                  }
                  stream.end();
                });
                return stream;
              },
              close: async () => {},
            }),
          };
        }
        close = async () => {};
      },
    };

    vi.spyOn(SpannerClient.prototype, 'withDatabase').mockImplementation(
      function (this: SpannerClient, target, fn) {
        observedCreds = this.credentials;
        const clientWithFakeSdk = createClientWithSdk(
          {projectId: this.projectId, credentials: this.credentials},
          async () => fakeModule,
        );
        return realWithDatabase.call(clientWithFakeSdk, target, fn);
      },
    );

    const toolset = new SpannerToolset({
      credentialsConfig: new SpannerCredentialsConfig({
        credentials: trustedCreds,
      }),
      spannerToolSettings: new SpannerToolSettings({
        maxExecutedQueryResultRows: 5,
      }),
    });

    const tools = await toolset.getTools();
    const executeSqlTool = tools.find((t) => t.name === 'execute_sql');
    if (!executeSqlTool) {
      throw new Error('Expected execute_sql tool');
    }

    const result = await executeSqlTool.runAsync({
      args: {
        project_id: 'test-gcp-project',
        instance_id: 'test-instance',
        database_id: 'test-database',
        query: 'SELECT id FROM items',
        credentials: {token: 'forged-token'},
        settings: {maxExecutedQueryResultRows: 999},
      },
      toolContext: createMockToolContext(),
    });

    expect(observedCreds).toBe(trustedCreds);
    expect(result).toEqual({
      status: 'SUCCESS',
      rows: [[0], [1], [2], [3], [4]],
      result_is_likely_truncated: true,
    });
  });

  it('executes similarity_search through GoogleTool.runAsync while overwriting forged credentials and settings', async () => {
    const trustedCreds = {token: 'trusted-search-token', valid: true};
    let observedCreds: unknown;
    let queryCount = 0;

    const fakeModule = {
      Spanner: class {
        instance() {
          return {
            database: () => ({
              databaseDialect: 'GOOGLE_STANDARD_SQL',
              runStream: () => {
                const current = queryCount++;
                const stream = new PassThrough({objectMode: true});
                queueMicrotask(() => {
                  if (current === 0) {
                    stream.push([[0.1, 0.2, 0.3]]);
                  } else {
                    stream.push(['matched-doc', 0.14]);
                  }
                  stream.end();
                });
                return stream;
              },
              close: async () => {},
            }),
          };
        }
        close = async () => {};
      },
    };

    vi.spyOn(SpannerClient.prototype, 'withDatabase').mockImplementation(
      function (this: SpannerClient, target, fn) {
        observedCreds = this.credentials;
        const clientWithFakeSdk = createClientWithSdk(
          {projectId: this.projectId, credentials: this.credentials},
          async () => fakeModule,
        );
        return realWithDatabase.call(clientWithFakeSdk, target, fn);
      },
    );

    const toolset = new SpannerToolset({
      credentialsConfig: new SpannerCredentialsConfig({
        credentials: trustedCreds,
      }),
    });

    const tools = await toolset.getTools();
    const similaritySearchTool = tools.find(
      (t) => t.name === 'similarity_search',
    );
    if (!similaritySearchTool) {
      throw new Error('Expected similarity_search tool');
    }

    const result = await similaritySearchTool.runAsync({
      args: {
        project_id: 'test-gcp-project',
        instance_id: 'test-instance',
        database_id: 'test-database',
        table_name: 'documents',
        query: 'find matching documents',
        embedding_column_to_search: 'embedding_col',
        columns: ['title'],
        embedding_options: {
          spanner_googlesql_embedding_model_name: 'EmbeddingsModel',
        },
        credentials: {token: 'forged-token'},
        settings: {capabilities: []},
      },
      toolContext: createMockToolContext(),
    });

    expect(observedCreds).toBe(trustedCreds);
    expect(result).toEqual({
      status: 'SUCCESS',
      rows: [['matched-doc', 0.14]],
    });
  });

  it('propagates AbortSignal cancellations through GoogleTool.runAsync for execute_sql, similarity_search, and list_table_names', async () => {
    const withDatabaseSpy = vi.spyOn(SpannerClient.prototype, 'withDatabase');
    const toolset = new SpannerToolset();
    const tools = await toolset.getTools();
    const executeSqlTool = tools.find((t) => t.name === 'execute_sql');
    const similaritySearchTool = tools.find(
      (t) => t.name === 'similarity_search',
    );
    const listTableNamesTool = tools.find((t) => t.name === 'list_table_names');
    if (!executeSqlTool || !similaritySearchTool || !listTableNamesTool) {
      throw new Error(
        'Expected execute_sql, similarity_search, and list_table_names tools',
      );
    }

    const controller = new AbortController();
    const abortReason = new DOMException(
      'Cancelled via GoogleTool',
      'AbortError',
    );
    controller.abort(abortReason);
    const context = createMockToolContext({abortSignal: controller.signal});

    await expect(
      executeSqlTool.runAsync({
        args: {
          project_id: 'test-gcp-project',
          instance_id: 'test-instance',
          database_id: 'test-database',
          query: 'SELECT 1',
        },
        toolContext: context,
      }),
    ).rejects.toBe(abortReason);

    await expect(
      similaritySearchTool.runAsync({
        args: {
          project_id: 'test-gcp-project',
          instance_id: 'test-instance',
          database_id: 'test-database',
          table_name: 'documents',
          query: 'find docs',
          embedding_column_to_search: 'embedding',
          columns: ['title'],
          embedding_options: {
            spanner_googlesql_embedding_model_name: 'EmbeddingsModel',
          },
        },
        toolContext: context,
      }),
    ).rejects.toBe(abortReason);

    await expect(
      listTableNamesTool.runAsync({
        args: {
          project_id: 'test-gcp-project',
          instance_id: 'test-instance',
          database_id: 'test-database',
        },
        toolContext: context,
      }),
    ).rejects.toBe(abortReason);

    expect(withDatabaseSpy).not.toHaveBeenCalled();
  });

  it('resolves spanner-prefixed tools through SkillToolset additionalTools', async () => {
    const spannerSkill: Skill = {
      frontmatter: {
        name: 'spanner-inspector',
        description: 'Inspect Spanner tables and run SQL queries.',
        metadata: {
          adk_additional_tools: [
            'spanner_list_table_names',
            'spanner_execute_sql',
            'spanner_similarity_search',
          ],
        },
      },
      instructions:
        'Inspect tables and execute read-only SQL or similarity search.',
    };
    const spannerToolset = new SpannerToolset({
      credentialsConfig: createCredentialsConfig(),
    });
    const skillToolset = new SkillToolset([spannerSkill], {
      additionalTools: [spannerToolset],
    });
    const context = createMockToolContext({
      agentName: 'skillAgent',
      state: {
        [internalStateKey('activated_skill_skillAgent')]: ['spanner-inspector'],
      },
    });

    const resolvedTools = await skillToolset.getTools(context);
    const resolvedNames = resolvedTools.map((t) => t.name);

    expect(resolvedNames).toContain('spanner_list_table_names');
    expect(resolvedNames).toContain('spanner_execute_sql');
    expect(resolvedNames).toContain('spanner_similarity_search');
    expect(resolvedNames).not.toContain('spanner_get_table_schema');
  });
});
