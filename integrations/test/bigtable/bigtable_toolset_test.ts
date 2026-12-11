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
  BigtableCredentialsConfig,
  BigtableToolSettings,
  BigtableToolset,
  isBigtableToolset,
} from '@google/adk-integrations';
import {internalStateKey} from '@google/adk/internal';
import {PassThrough} from 'node:stream';
import {afterEach, describe, expect, it, vi} from 'vitest';
import {DEFAULT_BIGTABLE_TOOL_NAME_PREFIX} from '../../src/bigtable/bigtable_toolset.js';

import {
  BigtableDataClient,
  type GetBigtableClientOptions,
  type InternalGetBigtableClientOptions,
  getBigtableDataClient,
} from '../../src/bigtable/client.js';

const realExecuteQuery = BigtableDataClient.prototype.executeQuery;

const ALL_TOOL_NAMES = [
  'list_instances',
  'get_instance_info',
  'list_tables',
  'get_table_info',
  'execute_sql',
];

function createMockToolContext(options?: {
  abortSignal?: AbortSignal;
  state?: Record<string, unknown>;
  agentName?: string;
}): Context {
  const session = createSession({
    id: 'session-bigtable-toolset',
    appName: 'bigtableToolsetApp',
    userId: 'bigtableUser',
    state: options?.state ? {...options.state} : {},
  });
  const agent = new LlmAgent({
    name: options?.agentName ?? 'bigtableToolsetAgent',
    model: 'gemini-flash-latest',
  });
  const invocationContext = new InvocationContext({
    invocationId: 'inv-bigtable-toolset',
    agent,
    session,
    pluginManager: new PluginManager(),
    abortSignal: options?.abortSignal,
  });
  return new Context({invocationContext, functionCallId: 'fc-1'});
}

function createCredentialsConfig(): BigtableCredentialsConfig {
  return new BigtableCredentialsConfig({
    clientId: 'abc',
    clientSecret: 'def',
  });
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

describe('BigtableToolset', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('defaults toolNamePrefix to DEFAULT_BIGTABLE_TOOL_NAME_PREFIX and identifies instances via isBigtableToolset', () => {
    const toolset = new BigtableToolset({
      credentialsConfig: createCredentialsConfig(),
    });

    expect(DEFAULT_BIGTABLE_TOOL_NAME_PREFIX).toBe('bigtable');
    expect(toolset.toolNamePrefix).toBe(DEFAULT_BIGTABLE_TOOL_NAME_PREFIX);
    expect(toolset.bigtableToolSettings).toBeInstanceOf(BigtableToolSettings);
    expect(toolset.bigtableToolSettings.maxQueryResultRows).toBe(50);
    expect(isBigtableToolset(toolset)).toBe(true);
    expect(isBigtableToolset({})).toBe(false);
    expect(isBigtableToolset(null)).toBe(false);
    expect(isBigtableToolset(undefined)).toBe(false);
  });

  it('exposes five unprefixed GoogleTool instances by default and prefixes them via getToolsWithPrefix', async () => {
    const toolset = new BigtableToolset({
      credentialsConfig: createCredentialsConfig(),
    });

    const coldPrefixedTools = await toolset.getToolsWithPrefix();
    const repeatedPrefixedTools = await toolset.getToolsWithPrefix();
    const unprefixedTools = await toolset.getTools();

    expect(unprefixedTools).toHaveLength(5);
    expect(unprefixedTools.every((tool) => isGoogleTool(tool))).toBe(true);
    expect(new Set(unprefixedTools.map((tool) => tool.name))).toEqual(
      new Set(ALL_TOOL_NAMES),
    );

    const expectedPrefixedNames = new Set(
      ALL_TOOL_NAMES.map((name) => `bigtable_${name}`),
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
    {
      label: 'instance metadata tools',
      selectedTools: ['list_instances', 'get_instance_info'],
    },
    {
      label: 'table metadata tools',
      selectedTools: ['list_tables', 'get_table_info'],
    },
    {label: 'query tool', selectedTools: ['execute_sql']},
  ])(
    'exposes only the selected $label when toolFilter is a non-empty array',
    async ({selectedTools}) => {
      const toolset = new BigtableToolset({
        credentialsConfig: createCredentialsConfig(),
        toolFilter: selectedTools,
      });

      const tools = await toolset.getTools();
      expect(tools).toHaveLength(selectedTools.length);
      expect(tools.every((tool) => isGoogleTool(tool))).toBe(true);
      expect(new Set(tools.map((tool) => tool.name))).toEqual(
        new Set(selectedTools),
      );
    },
  );

  it('follows BaseToolset empty-array semantics and defensively copies caller toolFilter arrays', async () => {
    const emptyFilterToolset = new BigtableToolset({
      credentialsConfig: createCredentialsConfig(),
      toolFilter: [],
    });
    const allTools = await emptyFilterToolset.getTools();
    expect(allTools).toHaveLength(5);

    const callerFilter = ['execute_sql'];
    const copiedFilterToolset = new BigtableToolset({
      credentialsConfig: createCredentialsConfig(),
      toolFilter: callerFilter,
    });
    callerFilter.push('list_instances');

    const filteredTools = await copiedFilterToolset.getTools();
    expect(filteredTools.map((tool) => tool.name)).toEqual(['execute_sql']);
  });

  it.each([
    {
      label: 'all unknown names',
      selectedTools: ['unknown'],
      expectedTools: [],
    },
    {
      label: 'mixed known and unknown names',
      selectedTools: ['unknown', 'execute_sql'],
      expectedTools: ['execute_sql'],
    },
  ])(
    'skips unknown tool names in toolFilter for $label',
    async ({selectedTools, expectedTools}) => {
      const toolset = new BigtableToolset({
        credentialsConfig: createCredentialsConfig(),
        toolFilter: selectedTools,
      });

      const tools = await toolset.getTools();
      expect(tools).toHaveLength(expectedTools.length);
      expect(tools.every((tool) => isGoogleTool(tool))).toBe(true);
      expect(new Set(tools.map((tool) => tool.name))).toEqual(
        new Set(expectedTools),
      );
    },
  );

  it('supports ToolPredicate filters and custom or empty toolNamePrefix values', async () => {
    const predicateToolset = new BigtableToolset({
      toolFilter: (tool) => tool.name.startsWith('list_'),
      toolNamePrefix: 'customBigtable',
    });

    const unprefixed = await predicateToolset.getTools();
    expect(new Set(unprefixed.map((t) => t.name))).toEqual(
      new Set(['list_instances', 'list_tables']),
    );

    const prefixed = await predicateToolset.getToolsWithPrefix();
    expect(new Set(prefixed.map((t) => t.name))).toEqual(
      new Set(['customBigtable_list_instances', 'customBigtable_list_tables']),
    );

    const noPrefixToolset = new BigtableToolset({
      toolFilter: ['execute_sql'],
      toolNamePrefix: '',
    });
    const noPrefixTools = await noPrefixToolset.getToolsWithPrefix();
    expect(noPrefixTools.map((t) => t.name)).toEqual(['execute_sql']);
  });

  it('strips credentials and settings from FunctionDeclaration and interpolates maxQueryResultRows', async () => {
    const defaultToolset = new BigtableToolset();
    const defaultTools = await defaultToolset.getTools();
    const tableInfoTool = defaultTools.find((t) => t.name === 'get_table_info');
    const tableDecl = tableInfoTool?._getDeclaration();
    expect(tableDecl?.parameters?.required).toEqual([
      'project_id',
      'instance_id',
      'table_id',
    ]);
    expect(tableDecl?.parameters?.properties?.['credentials']).toBeUndefined();
    expect(tableDecl?.parameters?.properties?.['settings']).toBeUndefined();

    const defaultExecSql = defaultTools.find((t) => t.name === 'execute_sql');
    expect(defaultExecSql?._getDeclaration()?.description).toContain(
      'At most 50 rows are returned.',
    );

    const singleRowToolset = new BigtableToolset({
      bigtableToolSettings: {maxQueryResultRows: 1},
    });
    const singleRowTools = await singleRowToolset.getTools();
    const singleExecSql = singleRowTools.find((t) => t.name === 'execute_sql');
    expect(singleExecSql?._getDeclaration()?.description).toContain(
      'At most 1 row is returned.',
    );
  });

  it('executes tools through GoogleTool.runAsync while overwriting forged credentials and settings', async () => {
    const trustedCreds = {token: 'trusted-bt-token', valid: true};
    let observedCreds: unknown;
    const tenRows = Array.from({length: 10}, (_, idx) => ({idx}));

    const fakeModule = {
      Bigtable: class {
        instance() {
          return {
            prepareStatement: async () => [{id: 'stmt'}],
            createExecuteQueryStream: () => {
              const stream = new PassThrough({objectMode: true});
              queueMicrotask(() => {
                for (const row of tenRows) {
                  stream.push(row);
                }
                stream.end();
              });
              return stream;
            },
          };
        }
        close = async () => {};
      },
    };

    vi.spyOn(BigtableDataClient.prototype, 'executeQuery').mockImplementation(
      function (this: BigtableDataClient, opts) {
        observedCreds = this.credentials;
        const delegate = createDataClientWithSdk(
          {projectId: this.projectId, credentials: this.credentials},
          async () => fakeModule,
        );
        return realExecuteQuery.call(delegate, opts);
      },
    );

    const toolset = new BigtableToolset({
      credentialsConfig: new BigtableCredentialsConfig({
        credentials: trustedCreds,
      }),
      bigtableToolSettings: new BigtableToolSettings({maxQueryResultRows: 3}),
    });

    const tools = await toolset.getTools();
    const executeSqlTool = tools.find((t) => t.name === 'execute_sql');
    if (!executeSqlTool) {
      throw new Error('Expected execute_sql tool');
    }

    const result = await executeSqlTool.runAsync({
      args: {
        project_id: 'test-project',
        instance_id: 'test-instance',
        query: 'SELECT idx FROM items',
        credentials: {token: 'forged-token'},
        settings: {maxQueryResultRows: 999},
      },
      toolContext: createMockToolContext(),
    });

    expect(observedCreds).toBe(trustedCreds);
    expect(result).toEqual({
      status: 'SUCCESS',
      rows: [{idx: 0}, {idx: 1}, {idx: 2}],
      result_is_likely_truncated: true,
    });
  });

  it('propagates AbortSignal cancellations through GoogleTool.runAsync', async () => {
    const executeQuerySpy = vi.spyOn(
      BigtableDataClient.prototype,
      'executeQuery',
    );
    const toolset = new BigtableToolset();
    const tools = await toolset.getTools();
    const executeSqlTool = tools.find((t) => t.name === 'execute_sql');
    const listInstancesTool = tools.find((t) => t.name === 'list_instances');
    if (!executeSqlTool || !listInstancesTool) {
      throw new Error('Expected execute_sql and list_instances tools');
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
          project_id: 'test-project',
          instance_id: 'test-instance',
          query: 'SELECT 1',
        },
        toolContext: context,
      }),
    ).rejects.toBe(abortReason);

    await expect(
      listInstancesTool.runAsync({
        args: {project_id: 'test-project'},
        toolContext: context,
      }),
    ).rejects.toBe(abortReason);

    expect(executeQuerySpy).not.toHaveBeenCalled();
  });

  it('resolves bigtable-prefixed tools through SkillToolset additionalTools', async () => {
    const bigtableSkill: Skill = {
      frontmatter: {
        name: 'bigtable-inspector',
        description: 'Inspect Bigtable instances and run SQL queries.',
        metadata: {
          adk_additional_tools: [
            'bigtable_list_instances',
            'bigtable_execute_sql',
          ],
        },
      },
      instructions: 'Inspect Bigtable instances and execute GoogleSQL queries.',
    };
    const bigtableToolset = new BigtableToolset({
      credentialsConfig: createCredentialsConfig(),
    });
    const skillToolset = new SkillToolset([bigtableSkill], {
      additionalTools: [bigtableToolset],
    });
    const context = createMockToolContext({
      agentName: 'skillAgent',
      state: {
        [internalStateKey('activated_skill_skillAgent')]: [
          'bigtable-inspector',
        ],
      },
    });

    const resolvedTools = await skillToolset.getTools(context);
    const resolvedNames = resolvedTools.map((t) => t.name);

    expect(resolvedNames).toContain('bigtable_list_instances');
    expect(resolvedNames).toContain('bigtable_execute_sql');
    expect(resolvedNames).not.toContain('bigtable_get_table_info');
  });
});
