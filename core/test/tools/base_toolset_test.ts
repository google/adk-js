/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  BaseTool,
  BaseToolset,
  Context,
  createSession,
  FunctionTool,
  InMemorySessionService,
  InvocationContext,
  LlmAgent,
  LlmRequest,
  PluginManager,
  ReadonlyContext,
  ToolPredicate,
} from '@google/adk';
import {describe, expect, expectTypeOf, it} from 'vitest';
import {z} from 'zod/v4';

class DummyTool extends BaseTool {
  constructor(name: string) {
    super({name, description: 'Dummy tool'});
  }
  _getDeclaration() {
    return {name: this.name, description: this.description};
  }

  async runAsync(): Promise<unknown> {
    return 'dummy';
  }
}

class DummyToolset extends BaseToolset {
  constructor(prefix?: string) {
    super([], prefix);
  }

  async getTools(): Promise<BaseTool[]> {
    const rawTools = [new DummyTool('tool1'), new DummyTool('tool2')];
    return rawTools.map((tool) => {
      return new DummyTool(
        this.prefix ? `${this.prefix}_${tool.name}` : tool.name,
      );
    });
  }

  async close(): Promise<void> {}
}

class FilteringToolset extends BaseToolset {
  constructor(toolFilter?: ToolPredicate | string[]) {
    super(toolFilter);
  }

  async getTools(context?: ReadonlyContext): Promise<BaseTool[]> {
    const rawTools = [new DummyTool('tool1'), new DummyTool('tool2')];
    return rawTools.filter((tool) => this.isToolSelected(tool, context));
  }

  async close(): Promise<void> {}
}

describe('BaseToolset.isToolSelected', () => {
  const context = {} as unknown as ReadonlyContext;

  it('selects all tools when super() is called with no arguments', async () => {
    const toolset = new FilteringToolset();
    expect(toolset.toolFilter).toEqual([]);
    const tools = await toolset.getTools(context);
    expect(tools.map((tool) => tool.name)).toEqual(['tool1', 'tool2']);
  });

  it('selects all tools when the toolFilter is an empty array', async () => {
    const toolset = new FilteringToolset([]);
    const tools = await toolset.getTools(context);
    expect(tools.map((tool) => tool.name)).toEqual(['tool1', 'tool2']);
  });

  it('selects only the named tools for a non-empty string[] filter', async () => {
    const toolset = new FilteringToolset(['tool2']);
    const tools = await toolset.getTools(context);
    expect(tools.map((tool) => tool.name)).toEqual(['tool2']);
  });

  it('applies a ToolPredicate filter', async () => {
    const toolset = new FilteringToolset((tool) => tool.name === 'tool1');
    const tools = await toolset.getTools(context);
    expect(tools.map((tool) => tool.name)).toEqual(['tool1']);
  });

  it('applies a ToolPredicate filter when called without context', async () => {
    const toolset = new FilteringToolset((tool) => tool.name === 'tool1');
    const tools = await toolset.getTools();
    expect(tools.map((tool) => tool.name)).toEqual(['tool1']);
  });
});

describe('ToolPredicate type compatibility', () => {
  it('accepts one-parameter and two-parameter predicates and callable with or without context', () => {
    const dummy = new DummyTool('tool1');
    const context = {} as unknown as ReadonlyContext;

    const pOne: ToolPredicate = (tool: BaseTool) => tool.name === 'tool1';
    const pTwo: ToolPredicate = (
      tool: BaseTool,
      readonlyContext: ReadonlyContext,
    ) => tool.name === 'tool1' && readonlyContext !== undefined;
    const pOpt: ToolPredicate = (
      tool: BaseTool,
      readonlyContext?: ReadonlyContext,
    ) => tool.name === 'tool1' && readonlyContext !== undefined;

    expect(pOne(dummy)).toBe(true);
    expect(pTwo(dummy, context)).toBe(true);
    expect(pOpt(dummy, context)).toBe(true);

    expect(pOne(dummy)).toBe(true);
    expect(pTwo(dummy)).toBe(false);
    expect(pOpt(dummy)).toBe(false);

    expect(pOne(dummy, undefined)).toBe(true);
    expect(pTwo(dummy, undefined)).toBe(false);
    expect(pOpt(dummy, undefined)).toBe(false);

    expectTypeOf(pOne).toBeCallableWith(dummy);
    expectTypeOf(pTwo).toBeCallableWith(dummy);
    expectTypeOf(pTwo).toBeCallableWith(dummy, context);
    expectTypeOf(pTwo).toBeCallableWith(dummy, undefined);
    expectTypeOf(pOpt).toBeCallableWith(dummy);
    expectTypeOf(pOpt).toBeCallableWith(dummy, context);
    expectTypeOf(pOpt).toBeCallableWith(dummy, undefined);
  });
});

describe('BaseToolset integration with LLM Request', () => {
  it('No prefix means the tool names match original names', async () => {
    const toolset = new DummyToolset();
    const tools = await toolset.getTools();
    expect(tools.length).toBe(2);
    expect(tools[0].name).toBe('tool1');
    expect(tools[1].name).toBe('tool2');
  });

  it('Toolsets with a configured prefix correctly prefix names', async () => {
    const toolset = new DummyToolset('myprefix');
    const tools = await toolset.getTools();
    expect(tools.length).toBe(2);
    expect(tools[0].name).toBe('myprefix_tool1');
    expect(tools[1].name).toBe('myprefix_tool2');
  });

  it('Multiple toolsets with no prefix and conflicting tool names cause an error', async () => {
    const toolset1 = new DummyToolset();
    const toolset2 = new DummyToolset(); // will emit tool1 and tool2 again

    const tools1 = await toolset1.getTools();
    const tools2 = await toolset2.getTools();

    const llmRequest: LlmRequest = {
      contents: [],
      toolsDict: {},
      liveConnectConfig: {},
    };
    // Set up dummy context
    const context = new Context({
      invocationContext: {session: {state: {}}} as unknown as InvocationContext,
    });

    for (const tool of tools1) {
      await tool.processLlmRequest({toolContext: context, llmRequest});
    }

    // Attempting to add tools from toolset2 should fail on the first duplicate ('tool1')
    await expect(async () => {
      for (const tool of tools2) {
        await tool.processLlmRequest({toolContext: context, llmRequest});
      }
    }).rejects.toThrow('Duplicate tool name: tool1');
  });

  it('Multiple toolsets with separate prefixes and conflicting tool names do not cause an error', async () => {
    const toolset1 = new DummyToolset('prefixA');
    const toolset2 = new DummyToolset('prefixB');

    const tools1 = await toolset1.getTools();
    const tools2 = await toolset2.getTools();

    const llmRequest: LlmRequest = {
      contents: [],
      toolsDict: {},
      liveConnectConfig: {},
    };
    const context = new Context({
      invocationContext: {session: {state: {}}} as unknown as InvocationContext,
    });

    for (const tool of tools1) {
      await tool.processLlmRequest({toolContext: context, llmRequest});
    }

    for (const tool of tools2) {
      await tool.processLlmRequest({toolContext: context, llmRequest});
    }

    const toolKeys = Object.keys(llmRequest.toolsDict);
    expect(toolKeys.length).toBe(4);
    expect(toolKeys).toContain('prefixA_tool1');
    expect(toolKeys).toContain('prefixA_tool2');
    expect(toolKeys).toContain('prefixB_tool1');
    expect(toolKeys).toContain('prefixB_tool2');
  });

  it('leaves llmRequest unchanged in the default processLlmRequest implementation', async () => {
    const toolset = new DummyToolset();
    const llmRequest: LlmRequest = {
      contents: [],
      toolsDict: {},
      liveConnectConfig: {},
    };
    const context = new Context({
      invocationContext: new InvocationContext({
        invocationId: 'test-invocation',
        agent: new LlmAgent({name: 'testAgent'}),
        session: createSession({
          id: 'test-session',
          appName: 'test-app',
          userId: 'test-user',
        }),
        pluginManager: new PluginManager([]),
        sessionService: new InMemorySessionService(),
      }),
    });

    await toolset.processLlmRequest(context, llmRequest);

    expect(llmRequest).toEqual({
      contents: [],
      toolsDict: {},
      liveConnectConfig: {},
    });
  });

  it('allows subclasses to override processLlmRequest and mutate llmRequest', async () => {
    class CustomToolset extends DummyToolset {
      override async processLlmRequest(
        _toolContext: Context,
        llmRequest: LlmRequest,
      ): Promise<void> {
        llmRequest.contents.push({
          role: 'user',
          parts: [{text: 'Custom processing applied'}],
        });
      }
    }

    const toolset = new CustomToolset();
    const llmRequest: LlmRequest = {
      contents: [],
      toolsDict: {},
      liveConnectConfig: {},
    };
    const context = new Context({
      invocationContext: new InvocationContext({
        invocationId: 'test-invocation',
        agent: new LlmAgent({name: 'testAgent'}),
        session: createSession({
          id: 'test-session',
          appName: 'test-app',
          userId: 'test-user',
        }),
        pluginManager: new PluginManager([]),
        sessionService: new InMemorySessionService(),
      }),
    });

    await toolset.processLlmRequest(context, llmRequest);

    expect(llmRequest.contents).toEqual([
      {
        role: 'user',
        parts: [{text: 'Custom processing applied'}],
      },
    ]);
  });

  it('supports options constructor and default no-op close', async () => {
    class MinimalToolset extends BaseToolset {
      override async getTools(): Promise<BaseTool[]> {
        return [];
      }
    }

    const filter = ['toolA'];
    const toolset = new MinimalToolset({
      toolFilter: filter,
      prefix: 'legacy',
      toolNamePrefix: 'svc',
    });
    filter.push('mutatedAfterConstruction');

    expect(toolset.toolFilter).toEqual(['toolA']);
    expect(toolset.prefix).toBe('legacy');
    expect(toolset.toolNamePrefix).toBe('svc');
    await expect(toolset.close()).resolves.toBeUndefined();
  });

  it('applies toolNamePrefix via non-mutating proxies', async () => {
    const sharedFunctionTool = new FunctionTool({
      name: 'lookup',
      description: 'Looks up an item.',
      parameters: z.object({id: z.string()}),
      execute: async ({id}) => {
        if (id === 'bad') {
          throw new Error('lookup failed');
        }
        return {id};
      },
    });
    class PrefixedStreamingTool extends BaseTool {
      constructor() {
        super({name: 'streamTool', description: 'Streams values'});
      }
      override _getDeclaration() {
        return {name: this.name, description: this.description};
      }
      override async runAsync(): Promise<unknown> {
        return 'ok';
      }
      async *_callLive(): AsyncGenerator<unknown, void, void> {
        yield `chunk:${this.name}`;
      }
    }
    const streamingTool = new PrefixedStreamingTool();

    class PrefixToolset extends BaseToolset {
      override async getTools(): Promise<BaseTool[]> {
        return [sharedFunctionTool, streamingTool];
      }
    }

    const prefixedToolset = new PrefixToolset({
      prefix: 'legacyPrefixIgnored',
      toolNamePrefix: 'orders',
    });
    const unprefixedTools = await prefixedToolset.getTools();
    expect(unprefixedTools.map((tool) => tool.name)).toEqual([
      'lookup',
      'streamTool',
    ]);

    const prefixedTools = await prefixedToolset.getToolsWithPrefix();
    const secondPrefixedTools = await prefixedToolset.getToolsWithPrefix();
    const [prefixedLookup, prefixedStream] = prefixedTools;

    expect(prefixedLookup.name).toBe('orders_lookup');
    expect(prefixedLookup._getDeclaration()?.name).toBe('orders_lookup');
    expect(secondPrefixedTools[0].name).toBe('orders_lookup');
    expect(secondPrefixedTools[0]).not.toBe(prefixedLookup);
    expect(sharedFunctionTool.name).toBe('lookup');
    expect(sharedFunctionTool._getDeclaration().name).toBe('lookup');

    const llmRequest: LlmRequest = {
      contents: [],
      toolsDict: Object.create(null),
      liveConnectConfig: {},
    };
    const context = new Context({
      invocationContext: new InvocationContext({
        invocationId: 'inv-prefix',
        agent: new LlmAgent({name: 'prefixAgent'}),
        session: createSession({id: 'sess-prefix', appName: 'test-app'}),
        pluginManager: new PluginManager([]),
        sessionService: new InMemorySessionService(),
      }),
    });

    await prefixedLookup.processLlmRequest({toolContext: context, llmRequest});
    expect(llmRequest.toolsDict['orders_lookup']).toBe(prefixedLookup);
    const {runAsync: unboundRunAsync, _getDeclaration: unboundGetDeclaration} =
      prefixedLookup;
    expect(unboundGetDeclaration()?.name).toBe('orders_lookup');
    await expect(
      unboundRunAsync({args: {id: 'ok'}, toolContext: context}),
    ).resolves.toEqual({id: 'ok'});
    await expect(
      prefixedLookup.runAsync({args: {id: 'bad'}, toolContext: context}),
    ).rejects.toThrow("Error in tool 'orders_lookup': lookup failed");

    const {_callLive: unboundCallLive} =
      prefixedStream as PrefixedStreamingTool;
    expect(Object.prototype.toString.call(unboundCallLive)).toBe(
      '[object AsyncGeneratorFunction]',
    );
    const streamedChunks: unknown[] = [];
    for await (const chunk of (
      prefixedStream as PrefixedStreamingTool
    )._callLive()) {
      streamedChunks.push(chunk);
    }
    expect(streamedChunks).toEqual(['chunk:orders_streamTool']);

    const unboundChunks: unknown[] = [];
    for await (const chunk of unboundCallLive()) {
      unboundChunks.push(chunk);
    }
    expect(unboundChunks).toEqual(['chunk:orders_streamTool']);

    const emptyPrefixToolset = new PrefixToolset({toolNamePrefix: ''});
    const emptyPrefixTools = await emptyPrefixToolset.getToolsWithPrefix();
    expect(emptyPrefixTools[0]).toBe(sharedFunctionTool);
    expect(emptyPrefixTools[0].name).toBe('lookup');

    const legacyOnlyToolset = new PrefixToolset([], 'legacyPrefix');
    const legacyTools = await legacyOnlyToolset.getToolsWithPrefix();
    expect(legacyTools[0]).toBe(sharedFunctionTool);
    expect(legacyTools[0].name).toBe('lookup');
  });
});
