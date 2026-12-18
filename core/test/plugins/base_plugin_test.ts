/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  BaseAgent,
  BasePlugin,
  BaseTool,
  Context,
  createEvent,
  Event,
  InvocationContext,
  isBasePlugin,
  LlmRequest,
  LlmResponse,
} from '@google/adk';
import {Content} from '@google/genai';
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';
import {ContextCompactionTrigger} from '../../src/plugins/base_plugin.js';
import {resetLogger, setLogger} from '../../src/utils/logger.js';

class TestablePlugin extends BasePlugin {
  constructor(name = 'testable_plugin') {
    super(name);
  }
}

const MOCK_OVERRIDE_EVENT = createEvent({
  id: 'overridden_event_id',
  invocationId: 'overridden_event_invocation_id',
  timestamp: 123,
  actions: {
    stateDelta: {},
    artifactDelta: {},
    requestedAuthConfigs: {},
    requestedToolConfirmations: {},
  },
  content: {parts: [{text: 'overridden_on_event'}]},
});

class FullOverridePlugin extends BasePlugin {
  constructor(name = 'full_override') {
    super(name);
  }

  override async onUserMessageCallback(_params: {
    invocationContext: InvocationContext;
    userMessage: Content;
  }): Promise<Content | undefined> {
    return {parts: [{text: 'overridden_on_user_message'}]};
  }

  override async beforeRunCallback(_params: {
    invocationContext: InvocationContext;
  }): Promise<Content | undefined> {
    return {parts: [{text: 'overridden_before_run'}]};
  }

  override async afterRunCallback(_params: {
    invocationContext: InvocationContext;
  }): Promise<void> {
    return;
  }

  override async onEventCallback(_params: {
    invocationContext: InvocationContext;
    event: Event;
  }): Promise<Event | undefined> {
    return MOCK_OVERRIDE_EVENT;
  }

  override async beforeAgentCallback(_params: {
    agent: BaseAgent;
    callbackContext: Context;
  }): Promise<Content | undefined> {
    return {parts: [{text: 'overridden_before_agent'}]};
  }

  override async afterAgentCallback(_params: {
    agent: BaseAgent;
    callbackContext: Context;
  }): Promise<Content | undefined> {
    return {parts: [{text: 'overridden_after_agent'}]};
  }

  override async beforeToolCallback(_params: {
    tool: BaseTool;
    toolArgs: Record<string, unknown>;
    toolContext: Context;
  }): Promise<Record<string, unknown> | undefined> {
    return {value: 'overridden_before_tool'};
  }

  override async afterToolCallback(_params: {
    tool: BaseTool;
    toolArgs: Record<string, unknown>;
    toolContext: Context;
    result: Record<string, unknown>;
  }): Promise<Record<string, unknown> | undefined> {
    return {value: 'overridden_after_tool'};
  }

  override async onToolErrorCallback(_params: {
    tool: BaseTool;
    toolArgs: Record<string, unknown>;
    toolContext: Context;
    error: Error;
  }): Promise<Record<string, unknown> | undefined> {
    return {value: 'overridden_on_tool_error'};
  }

  override async beforeModelCallback(_params: {
    callbackContext: Context;
    llmRequest: LlmRequest;
  }): Promise<LlmResponse | undefined> {
    return {
      content: {parts: [{text: 'overridden_before_model'}]},
    };
  }

  override async afterModelCallback(_params: {
    callbackContext: Context;
    llmResponse: LlmResponse;
  }): Promise<LlmResponse | undefined> {
    return {
      content: {parts: [{text: 'overridden_after_model'}]},
    };
  }

  override async onModelErrorCallback(_params: {
    callbackContext: Context;
    llmRequest: LlmRequest;
    error: Error;
  }): Promise<LlmResponse | undefined> {
    return {
      content: {parts: [{text: 'overridden_on_model_error'}]},
    };
  }
}

describe('BasePlugin', () => {
  const mockInvocationContext = {} as InvocationContext;
  const mockUserMessage = {} as Content;
  const mockCallbackContext = {} as Context;
  const mockAgent = {} as BaseAgent;
  const mockTool = {} as BaseTool;
  const mockToolContext = {} as Context;
  const mockLlmRequest = {} as LlmRequest;
  const mockLlmResponse = {} as LlmResponse;
  const mockEvent = {} as Event;
  const mockError = new Error('mock error');

  beforeEach(() => {
    vi.stubEnv('ADK_SUPPRESS_EXPERIMENTAL_FEATURE_WARNINGS', undefined);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('should initialize with the correct name', () => {
    const pluginName = 'my_test_plugin';
    const plugin = new TestablePlugin(pluginName);
    expect(plugin.name).toEqual(pluginName);
  });

  it('default callbacks should return undefined', async () => {
    const plugin = new TestablePlugin('default_plugin');

    expect(
      await plugin.onUserMessageCallback({
        userMessage: mockUserMessage,
        invocationContext: mockInvocationContext,
      }),
    ).toBeUndefined();
    expect(
      await plugin.beforeRunCallback({
        invocationContext: mockInvocationContext,
      }),
    ).toBeUndefined();
    expect(
      await plugin.afterRunCallback({
        invocationContext: mockInvocationContext,
      }),
    ).toBeUndefined();
    expect(
      await plugin.onEventCallback({
        invocationContext: mockInvocationContext,
        event: mockEvent,
      }),
    ).toBeUndefined();
    expect(
      await plugin.beforeAgentCallback({
        agent: mockAgent,
        callbackContext: mockCallbackContext,
      }),
    ).toBeUndefined();
    expect(
      await plugin.afterAgentCallback({
        agent: mockAgent,
        callbackContext: mockCallbackContext,
      }),
    ).toBeUndefined();
    expect(
      await plugin.beforeToolCallback({
        tool: mockTool,
        toolArgs: {},
        toolContext: mockToolContext,
      }),
    ).toBeUndefined();
    expect(
      await plugin.afterToolCallback({
        tool: mockTool,
        toolArgs: {},
        toolContext: mockToolContext,
        result: {},
      }),
    ).toBeUndefined();
    expect(
      await plugin.onToolErrorCallback({
        tool: mockTool,
        toolArgs: {},
        toolContext: mockToolContext,
        error: mockError,
      }),
    ).toBeUndefined();
    expect(
      await plugin.beforeModelCallback({
        callbackContext: mockCallbackContext,
        llmRequest: mockLlmRequest,
      }),
    ).toBeUndefined();
    expect(
      await plugin.afterModelCallback({
        callbackContext: mockCallbackContext,
        llmResponse: mockLlmResponse,
      }),
    ).toBeUndefined();
    expect(
      await plugin.onModelErrorCallback({
        callbackContext: mockCallbackContext,
        llmRequest: mockLlmRequest,
        error: mockError,
      }),
    ).toBeUndefined();
  });

  it('provides no-op lifecycle error hooks for existing plugins', async () => {
    const plugin = new TestablePlugin();
    await expect(
      plugin.onAgentErrorCallback({
        agent: mockAgent,
        callbackContext: mockCallbackContext,
        error: mockError,
      }),
    ).resolves.toBeUndefined();
    await expect(
      plugin.onRunErrorCallback({
        invocationContext: mockInvocationContext,
        error: mockError,
      }),
    ).resolves.toBeUndefined();
  });

  it('provides a default no-op close hook', async () => {
    const plugin = new TestablePlugin();
    await expect(plugin.close()).resolves.toBeUndefined();
  });

  it('all callbacks can be overridden', async () => {
    const plugin = new FullOverridePlugin();

    expect(
      await plugin.onUserMessageCallback({
        userMessage: mockUserMessage,
        invocationContext: mockInvocationContext,
      }),
    ).toEqual({parts: [{text: 'overridden_on_user_message'}]});
    expect(
      await plugin.beforeRunCallback({
        invocationContext: mockInvocationContext,
      }),
    ).toEqual({parts: [{text: 'overridden_before_run'}]});
    expect(
      await plugin.afterRunCallback({
        invocationContext: mockInvocationContext,
      }),
    ).toBeUndefined();
    expect(
      await plugin.onEventCallback({
        invocationContext: mockInvocationContext,
        event: mockEvent,
      }),
    ).toEqual(MOCK_OVERRIDE_EVENT);
    expect(
      await plugin.beforeAgentCallback({
        agent: mockAgent,
        callbackContext: mockCallbackContext,
      }),
    ).toEqual({parts: [{text: 'overridden_before_agent'}]});
    expect(
      await plugin.afterAgentCallback({
        agent: mockAgent,
        callbackContext: mockCallbackContext,
      }),
    ).toEqual({parts: [{text: 'overridden_after_agent'}]});
    expect(
      await plugin.beforeModelCallback({
        callbackContext: mockCallbackContext,
        llmRequest: mockLlmRequest,
      }),
    ).toEqual({
      content: {parts: [{text: 'overridden_before_model'}]},
    });
    expect(
      await plugin.afterModelCallback({
        callbackContext: mockCallbackContext,
        llmResponse: mockLlmResponse,
      }),
    ).toEqual({
      content: {parts: [{text: 'overridden_after_model'}]},
    });
    expect(
      await plugin.beforeToolCallback({
        tool: mockTool,
        toolArgs: {},
        toolContext: mockToolContext,
      }),
    ).toEqual({value: 'overridden_before_tool'});
    expect(
      await plugin.afterToolCallback({
        tool: mockTool,
        toolArgs: {},
        toolContext: mockToolContext,
        result: {},
      }),
    ).toEqual({value: 'overridden_after_tool'});
    expect(
      await plugin.onToolErrorCallback({
        tool: mockTool,
        toolArgs: {},
        toolContext: mockToolContext,
        error: mockError,
      }),
    ).toEqual({value: 'overridden_on_tool_error'});
    expect(
      await plugin.onModelErrorCallback({
        callbackContext: mockCallbackContext,
        llmRequest: mockLlmRequest,
        error: mockError,
      }),
    ).toEqual({
      content: {parts: [{text: 'overridden_on_model_error'}]},
    });
  });

  it('should warn that beforeToolSelection is experimental', async () => {
    const warnCalls: string[] = [];
    const mockLogger = {
      setLogLevel: () => {},
      log: () => {},
      debug: () => {},
      info: () => {},
      warn: (...args: unknown[]) => {
        warnCalls.push(args.map((a) => String(a)).join(' '));
      },
      error: () => {},
    };

    setLogger(mockLogger);
    try {
      const plugin = new TestablePlugin('test_plugin');
      await plugin.beforeToolSelection({
        callbackContext: mockCallbackContext,
        tools: {},
      });
      expect(warnCalls).toHaveLength(1);
      expect(warnCalls[0]).toContain(
        'Method BasePlugin.beforeToolSelection is experimental',
      );
    } finally {
      resetLogger();
    }
  });

  it('should warn that beforeContextCompaction is experimental', async () => {
    const warnCalls: string[] = [];
    const mockLogger = {
      setLogLevel: () => {},
      log: () => {},
      debug: () => {},
      info: () => {},
      warn: (...args: unknown[]) => {
        warnCalls.push(args.map((a) => String(a)).join(' '));
      },
      error: () => {},
    };

    setLogger(mockLogger);
    try {
      const plugin = new TestablePlugin('test_plugin');
      await plugin.beforeContextCompaction({
        invocationContext: mockInvocationContext,
        trigger: ContextCompactionTrigger.Auto,
      });
      expect(warnCalls).toHaveLength(1);
      expect(warnCalls[0]).toContain(
        'Method BasePlugin.beforeContextCompaction is experimental',
      );
    } finally {
      resetLogger();
    }
  });

  it('should warn that afterContextCompaction is experimental', async () => {
    const warnCalls: string[] = [];
    const mockLogger = {
      setLogLevel: () => {},
      log: () => {},
      debug: () => {},
      info: () => {},
      warn: (...args: unknown[]) => {
        warnCalls.push(args.map((a) => String(a)).join(' '));
      },
      error: () => {},
    };

    setLogger(mockLogger);
    try {
      const plugin = new TestablePlugin('test_plugin');
      await plugin.afterContextCompaction({
        invocationContext: mockInvocationContext,
        trigger: ContextCompactionTrigger.Auto,
      });
      expect(warnCalls).toHaveLength(1);
      expect(warnCalls[0]).toContain(
        'Method BasePlugin.afterContextCompaction is experimental',
      );
    } finally {
      resetLogger();
    }
  });
});

describe('isBasePlugin', () => {
  it('returns true for BasePlugin subclass instances', () => {
    expect(isBasePlugin(new TestablePlugin('myPlugin'))).toBe(true);
    expect(isBasePlugin(new FullOverridePlugin('overridePlugin'))).toBe(true);
  });

  it('returns true for BasePlugin subclass prototypes', () => {
    expect(isBasePlugin(TestablePlugin.prototype)).toBe(true);
    expect(isBasePlugin(FullOverridePlugin.prototype)).toBe(true);
  });

  it('returns true for cross-copy objects carrying the shared signature symbol', () => {
    const crossCopyPlugin = {
      name: 'crossCopyPlugin',
      [Symbol.for('google.adk.basePlugin')]: true,
    };
    expect(isBasePlugin(crossCopyPlugin)).toBe(true);
  });

  it('defines a non-enumerable signature getter on BasePlugin.prototype and keeps BasePlugin structurally implementable', () => {
    const plugin = new TestablePlugin('nonEnumerablePlugin');
    const descriptor = Object.getOwnPropertyDescriptor(
      BasePlugin.prototype,
      Symbol.for('google.adk.basePlugin'),
    );

    expect(descriptor?.enumerable).toBe(false);
    expect(typeof descriptor?.get).toBe('function');
    expect(Object.keys(plugin)).toEqual(['name']);

    class StructuralPlugin implements BasePlugin {
      readonly name = 'structuralPlugin';
      async onUserMessageCallback() {
        return undefined;
      }
      async beforeRunCallback() {
        return undefined;
      }
      async onEventCallback() {
        return undefined;
      }
      async afterRunCallback() {}
      async close() {}
      async onAgentErrorCallback() {}
      async onRunErrorCallback() {}
      async beforeAgentCallback() {
        return undefined;
      }
      async afterAgentCallback() {
        return undefined;
      }
      async beforeNodeCallback() {
        return undefined;
      }
      async afterNodeCallback() {
        return undefined;
      }
      async beforeModelCallback() {
        return undefined;
      }
      async afterModelCallback() {
        return undefined;
      }
      async onModelErrorCallback() {
        return undefined;
      }
      async beforeToolSelection() {
        return undefined;
      }
      async beforeContextCompaction() {}
      async afterContextCompaction() {}
      async beforeToolCallback() {
        return undefined;
      }
      async afterToolCallback() {
        return undefined;
      }
      async onToolErrorCallback() {
        return undefined;
      }
    }

    const structural: BasePlugin = new StructuralPlugin();
    expect(structural.name).toBe('structuralPlugin');
  });

  it('returns false for null, undefined, primitives, plain objects, and wrong symbol values', () => {
    expect(isBasePlugin(null)).toBe(false);
    expect(isBasePlugin(undefined)).toBe(false);
    expect(isBasePlugin('plugin')).toBe(false);
    expect(isBasePlugin(42)).toBe(false);
    expect(isBasePlugin(true)).toBe(false);
    expect(isBasePlugin(() => {})).toBe(false);
    expect(isBasePlugin({name: 'plainPlugin'})).toBe(false);
    expect(
      isBasePlugin({
        name: 'badSignaturePlugin',
        [Symbol.for('google.adk.basePlugin')]: false,
      }),
    ).toBe(false);
  });
});
