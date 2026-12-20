/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  BaseAgent,
  BasePlugin,
  BaseTool,
  Context,
  InvocationContext,
  LlmAgent,
  LlmRequest,
  PluginManager,
  ReadonlyContext,
  createSession,
} from '@google/adk';
import {describe, expect, it, onTestFinished, vi} from 'vitest';
import {handleFunctionCallsAsync} from '../../../src/agents/functions.js';
import {TOOL_FILTER_REQUEST_PROCESSOR} from '../../../src/agents/processors/tool_filter_request_processor.js';
import {createEvent} from '../../../src/events/event.js';
import {logger} from '../../../src/utils/logger.js';

class MockTool extends BaseTool {
  constructor(name: string) {
    super({name, description: 'Mock tool'});
  }
  async runAsync() {
    return {};
  }
}

class MockPlugin extends BasePlugin {
  filteredTools: Record<string, BaseTool> | undefined;

  constructor(filteredTools?: Record<string, BaseTool>) {
    super('mock_plugin');
    this.filteredTools = filteredTools;
  }

  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  override async beforeToolSelection(params: {
    callbackContext: Context;
    tools: Readonly<Record<string, BaseTool>>;
  }) {
    return this.filteredTools;
  }
}

function createMockInvocationContext(
  agent: BaseAgent,
  plugins: BasePlugin[] = [],
): InvocationContext {
  return new InvocationContext({
    invocationId: 'test-invocation',
    agent,
    session: createSession({
      id: 'test-session',
      events: [],
      appName: 'test-app',
      userId: 'test-user',
    }),
    pluginManager: new PluginManager(plugins),
  });
}

describe('ToolFilterRequestProcessor', () => {
  it('should do nothing if agent is not LlmAgent', async () => {
    class NonLlmAgent extends BaseAgent {
      protected async *runAsyncImpl() {}
      protected async *runLiveImpl() {}
    }
    const agent = new NonLlmAgent({name: 'non_llm'});
    const invocationContext = createMockInvocationContext(agent);
    const llmRequest: LlmRequest = {
      contents: [],
      toolsDict: {},
      liveConnectConfig: {},
    };

    for await (const _ of TOOL_FILTER_REQUEST_PROCESSOR.runAsync(
      invocationContext,
      llmRequest,
    )) {
      // intentionally empty
    }

    expect(llmRequest.allowedTools).toBeUndefined();
  });

  it('should do nothing if agent has no tools', async () => {
    const agent = new LlmAgent({
      name: 'test_agent',
      model: 'gemini-2.5-flash',
    });
    const invocationContext = createMockInvocationContext(agent);
    const llmRequest: LlmRequest = {
      contents: [],
      toolsDict: {},
      liveConnectConfig: {},
    };

    for await (const _ of TOOL_FILTER_REQUEST_PROCESSOR.runAsync(
      invocationContext,
      llmRequest,
    )) {
      // intentionally empty
    }

    expect(llmRequest.allowedTools).toBeUndefined();
  });

  it('should populate allowedTools if plugins return filtered tools', async () => {
    const tool1 = new MockTool('tool1');
    const tool2 = new MockTool('tool2');
    const agent = new LlmAgent({
      name: 'test_agent',
      model: 'gemini-2.5-flash',
      tools: [tool1, tool2],
    });

    const mockPlugin = new MockPlugin({'tool1': tool1});
    const invocationContext = createMockInvocationContext(agent, [mockPlugin]);
    const llmRequest: LlmRequest = {
      contents: [],
      toolsDict: {},
      liveConnectConfig: {},
    };

    for await (const _ of TOOL_FILTER_REQUEST_PROCESSOR.runAsync(
      invocationContext,
      llmRequest,
    )) {
      // intentionally empty
    }

    expect(llmRequest.allowedTools).toBeDefined();
    expect(llmRequest.allowedTools?.includes('tool1')).toBe(true);
    expect(llmRequest.allowedTools?.includes('tool2')).toBe(false);
  });

  it('should not populate allowedTools if plugins return undefined', async () => {
    const tool1 = new MockTool('tool1');
    const agent = new LlmAgent({
      name: 'test_agent',
      model: 'gemini-2.5-flash',
      tools: [tool1],
    });

    const mockPlugin = new MockPlugin(undefined);
    const invocationContext = createMockInvocationContext(agent, [mockPlugin]);
    const llmRequest: LlmRequest = {
      contents: [],
      toolsDict: {},
      liveConnectConfig: {},
    };

    for await (const _ of TOOL_FILTER_REQUEST_PROCESSOR.runAsync(
      invocationContext,
      llmRequest,
    )) {
      // intentionally empty
    }

    expect(llmRequest.allowedTools).toBeUndefined();
  });

  it('should answer with an error if model tries to call a filtered tool', async () => {
    // A filtered tool is an expected resolution failure here; keep the
    // diagnostic out of the suite output. Restored via `onTestFinished` so a
    // failing assertion below cannot leave `logger.warn` stubbed.
    const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => {});
    onTestFinished(() => warnSpy.mockRestore());
    const tool1 = new MockTool('tool1');
    const agent = new LlmAgent({
      name: 'test_agent',
      model: 'gemini-2.5-flash',
      tools: [tool1],
    });

    const mockPlugin = new MockPlugin({});
    const invocationContext = createMockInvocationContext(agent, [mockPlugin]);

    const llmRequest: LlmRequest = {
      contents: [],
      toolsDict: {},
      liveConnectConfig: {},
    };

    for await (const _ of TOOL_FILTER_REQUEST_PROCESSOR.runAsync(
      invocationContext,
      llmRequest,
    )) {
      // intentionally empty
    }

    const toolContext = new Context({invocationContext});
    const tools = await agent.canonicalTools(
      new ReadonlyContext(invocationContext),
    );
    for (const tool of tools) {
      if (
        llmRequest.allowedTools &&
        !llmRequest.allowedTools.includes(tool.name)
      ) {
        continue;
      }
      await tool.processLlmRequest({toolContext, llmRequest});
    }

    const functionCallEvent = createEvent({
      invocationId: 'test-invocation',
      author: 'test_agent',
      content: {
        role: 'model',
        parts: [{functionCall: {name: 'tool1', id: '1'}}],
      },
    });

    const event = await handleFunctionCallsAsync({
      invocationContext,
      functionCallEvent,
      toolsDict: llmRequest.toolsDict,
      beforeToolCallbacks: [],
      afterToolCallbacks: [],
    });

    const functionResponse = event!.content!.parts![0].functionResponse!;
    expect(functionResponse.name).toBe('tool1');
    expect((functionResponse.response as {error: string}).error).toContain(
      'Function tool1 is not found in the toolsDict.',
    );
  });

  it('passes a null-prototype tools record and preserves prototype-named tools', async () => {
    const protoTool = new MockTool('__proto__');
    const constructorTool = new MockTool('constructor');
    const toStringTool = new MockTool('toString');
    const agent = new LlmAgent({
      name: 'test_agent',
      model: 'gemini-2.5-flash',
      tools: [protoTool, constructorTool, toStringTool],
    });

    let seenTools: Readonly<Record<string, BaseTool>> | undefined;
    class ObservingPlugin extends BasePlugin {
      constructor() {
        super('observing_plugin');
      }
      override async beforeToolSelection(params: {
        callbackContext: Context;
        tools: Readonly<Record<string, BaseTool>>;
      }) {
        seenTools = params.tools;
        return params.tools;
      }
    }

    const invocationContext = createMockInvocationContext(agent, [
      new ObservingPlugin(),
    ]);
    const llmRequest: LlmRequest = {
      contents: [],
      toolsDict: {},
      liveConnectConfig: {},
    };

    for await (const _ of TOOL_FILTER_REQUEST_PROCESSOR.runAsync(
      invocationContext,
      llmRequest,
    )) {
      // intentionally empty
    }

    if (!seenTools) {
      expect.unreachable('Expected plugin to observe tools record');
    }
    expect(Object.getPrototypeOf(seenTools)).toBeNull();
    expect(Object.hasOwn(seenTools, '__proto__')).toBe(true);
    expect(Object.hasOwn(seenTools, 'constructor')).toBe(true);
    expect(Object.hasOwn(seenTools, 'toString')).toBe(true);
    expect(seenTools['__proto__']).toBe(protoTool);
    expect(seenTools['constructor']).toBe(constructorTool);
    expect(seenTools['toString']).toBe(toStringTool);
    expect(llmRequest.allowedTools).toEqual([
      '__proto__',
      'constructor',
      'toString',
    ]);
  });

  it('does not inherit Object.prototype keys in the tools record passed to plugins', async () => {
    const regularTool = new MockTool('regularTool');
    const agent = new LlmAgent({
      name: 'test_agent',
      model: 'gemini-2.5-flash',
      tools: [regularTool],
    });

    let seenTools: Readonly<Record<string, BaseTool>> | undefined;
    class ObservingPlugin extends BasePlugin {
      constructor() {
        super('observing_plugin');
      }
      override async beforeToolSelection(params: {
        callbackContext: Context;
        tools: Readonly<Record<string, BaseTool>>;
      }) {
        seenTools = params.tools;
        return undefined;
      }
    }

    const invocationContext = createMockInvocationContext(agent, [
      new ObservingPlugin(),
    ]);
    const llmRequest: LlmRequest = {
      contents: [],
      toolsDict: {},
      liveConnectConfig: {},
    };

    for await (const _ of TOOL_FILTER_REQUEST_PROCESSOR.runAsync(
      invocationContext,
      llmRequest,
    )) {
      // intentionally empty
    }

    if (!seenTools) {
      expect.unreachable('Expected plugin to observe tools record');
    }
    expect(Object.getPrototypeOf(seenTools)).toBeNull();
    expect('__proto__' in seenTools).toBe(false);
    expect('constructor' in seenTools).toBe(false);
    expect('toString' in seenTools).toBe(false);
  });
});
