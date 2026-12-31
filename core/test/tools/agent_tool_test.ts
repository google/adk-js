/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  AgentTool,
  App,
  BaseAgent,
  BaseLlm,
  type BaseLlmConnection,
  BasePlugin,
  type BaseSessionService,
  type BaseTool,
  BaseToolset,
  Context,
  createContextCacheConfig,
  createEvent,
  createEventActions,
  type CreateEventParams,
  createSession,
  type Event,
  FunctionTool,
  InMemoryCredentialService,
  InMemoryRunner,
  InMemorySessionService,
  InvocationContext,
  LlmAgent,
  type LlmRequest,
  type LlmResponse,
  PluginManager,
  Runner,
  type RunnerConfig,
  type SingleAgentCallback,
  State,
} from '@google/adk';
import {Content, Type} from '@google/genai';
import {afterEach, describe, expect, it, vi} from 'vitest';
import {
  internalStateKey,
  tempInternalStateKey,
} from '../../src/sessions/internal_state.js';

import {z} from 'zod/v4';

function createStubRunner(
  config: RunnerConfig | undefined,
  overrides?: {
    runAsync?: Runner['runAsync'];
    sessionService?: BaseSessionService;
  },
): Runner {
  // Partial Runner stub for legacy tests that mock Runner directly.
  return {
    appName: config?.appName,
    sessionService: overrides?.sessionService ?? config?.sessionService,
    pluginManager: new PluginManager(config?.plugins),
    runAsync: overrides?.runAsync ?? vi.fn(),
    close: vi.fn().mockResolvedValue(undefined),
  } as unknown as Runner;
}

vi.mock('../../src/runner/runner.js', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('../../src/runner/runner.js')>();
  return {
    ...actual,
    Runner: vi.fn(function (config) {
      return createStubRunner(config);
    }),
  };
});

afterEach(() => {
  vi.mocked(Runner).mockReset();
});

describe('AgentTool', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('propagates session context and state delta', async () => {
    const mockAgent = {
      name: 'sub-agent',
    } as unknown as LlmAgent;

    const tool = new AgentTool({agent: mockAgent});

    const mockSessionService = new InMemorySessionService();
    vi.spyOn(mockSessionService, 'getOrCreateSession');
    vi.spyOn(mockSessionService, 'createSession');

    const session = createSession({
      id: 'parent-session',
      appName: 'parent-app',
      userId: 'parent-user',
    });

    const invocationContext = new InvocationContext({
      invocationId: 'test-invocation',
      agent: mockAgent,
      session,
      pluginManager: new PluginManager([]),
      sessionService: mockSessionService,
    });

    const toolContext = new Context({
      invocationContext,
    });

    vi.spyOn(toolContext.state, 'update');

    // Setup Runner mock to return some events
    const mockRunAsync = async function* () {
      yield createEvent({
        author: 'sub-agent',
        content: {role: 'model', parts: [{text: 'hello'}]},
        actions: createEventActions({
          stateDelta: {someKey: 'someValue'},
        }),
      });
    };

    const previousRunnerImpl = vi.mocked(Runner).getMockImplementation();
    let capturedAppName: string | undefined;
    let capturedSessionService: BaseSessionService | undefined;
    vi.mocked(Runner).mockImplementation(function (config) {
      capturedAppName = config?.appName;
      capturedSessionService = config?.sessionService;
      return createStubRunner(config, {runAsync: mockRunAsync});
    });

    try {
      const result = await tool.runAsync({
        args: {request: 'hello'},
        toolContext,
      });

      expect(result).toBe('hello');
      expect(capturedAppName).toBe('parent-app');
      expect(capturedSessionService).toBeInstanceOf(InMemorySessionService);
      expect(capturedSessionService).not.toBe(mockSessionService);
      expect(mockSessionService.getOrCreateSession).not.toHaveBeenCalled();
      expect(mockSessionService.createSession).not.toHaveBeenCalled();

      const childSessions = await capturedSessionService?.listSessions({
        appName: 'parent-app',
        userId: 'parent-user',
      });
      expect(childSessions?.sessions).toHaveLength(1);
      expect(childSessions?.sessions[0]?.appName).toBe('parent-app');
      expect(childSessions?.sessions[0]?.userId).toBe('parent-user');

      // Verify state update called with sub-agent's state delta
      expect(toolContext.state.update).toHaveBeenCalledWith({
        someKey: 'someValue',
      });
    } finally {
      if (previousRunnerImpl) {
        vi.mocked(Runner).mockImplementation(previousRunnerImpl);
      }
    }
  });

  it('falls back to the wrapped agent name when parent appName is absent', async () => {
    const subAgent = new LlmAgent({
      name: 'sub-agent',
    });

    const tool = new AgentTool({agent: subAgent});
    const session = createSession({
      id: 'parent-session',
      appName: '',
      userId: 'parent-user',
    });
    const invocationContext = new InvocationContext({
      invocationId: 'test-invocation',
      agent: subAgent,
      session,
      pluginManager: new PluginManager([]),
    });
    const toolContext = new Context({invocationContext});

    const mockRunAsync = async function* () {
      yield createEvent({
        author: 'sub-agent',
        content: {role: 'model', parts: [{text: 'fallback'}]},
      });
    };

    const previousRunnerImpl = vi.mocked(Runner).getMockImplementation();
    let capturedAppName: string | undefined;
    let capturedSessionService: BaseSessionService | undefined;
    vi.mocked(Runner).mockImplementation(function (config) {
      capturedAppName = config?.appName;
      capturedSessionService = config?.sessionService;
      return createStubRunner(config, {runAsync: mockRunAsync});
    });

    try {
      const result = await tool.runAsync({
        args: {request: 'hello'},
        toolContext,
      });

      expect(result).toBe('fallback');
      expect(capturedAppName).toBe('sub-agent');
      const childSessions = await capturedSessionService?.listSessions({
        appName: 'sub-agent',
        userId: 'parent-user',
      });
      expect(childSessions?.sessions).toHaveLength(1);
    } finally {
      if (previousRunnerImpl) {
        vi.mocked(Runner).mockImplementation(previousRunnerImpl);
      }
    }
  });

  it('creates a fresh in-memory session service and ephemeral session on each invocation', async () => {
    const mockAgent = {
      name: 'sub-agent',
    } as unknown as LlmAgent;

    const tool = new AgentTool({agent: mockAgent});

    const mockSessionService = new InMemorySessionService();
    vi.spyOn(mockSessionService, 'getOrCreateSession');
    vi.spyOn(mockSessionService, 'createSession');

    const session = createSession({
      id: 'parent-session',
      appName: 'sub-agent',
      userId: 'parent-user',
    });

    const invocationContext = new InvocationContext({
      invocationId: 'test-invocation',
      agent: mockAgent,
      session,
      pluginManager: new PluginManager([]),
      sessionService: mockSessionService,
    });

    const toolContext = new Context({invocationContext});

    const capturedServices: Array<BaseSessionService | undefined> = [];
    const capturedSessionIds: string[] = [];
    const mockRunAsync = async function* (params: {sessionId: string}) {
      capturedSessionIds.push(params.sessionId);
      yield createEvent({
        author: 'sub-agent',
        content: {role: 'model', parts: [{text: 'result'}]},
      });
    };

    const previousRunnerImpl = vi.mocked(Runner).getMockImplementation();
    vi.mocked(Runner).mockImplementation(function (config) {
      capturedServices.push(config?.sessionService);
      return createStubRunner(config, {runAsync: mockRunAsync});
    });

    try {
      // Invoke twice simulating two turns in the same parent session.
      await tool.runAsync({args: {request: 'first'}, toolContext});
      await tool.runAsync({args: {request: 'second'}, toolContext});

      expect(capturedServices).toHaveLength(2);
      expect(capturedServices[0]).toBeInstanceOf(InMemorySessionService);
      expect(capturedServices[1]).toBeInstanceOf(InMemorySessionService);
      expect(capturedServices[0]).not.toBe(mockSessionService);
      expect(capturedServices[1]).not.toBe(mockSessionService);
      expect(capturedServices[0]).not.toBe(capturedServices[1]);

      expect(capturedSessionIds).toHaveLength(2);
      expect(capturedSessionIds[0]).not.toBe('parent-session');
      expect(capturedSessionIds[1]).not.toBe('parent-session');
      expect(capturedSessionIds[0]).not.toBe(capturedSessionIds[1]);

      expect(mockSessionService.getOrCreateSession).not.toHaveBeenCalled();
      expect(mockSessionService.createSession).not.toHaveBeenCalled();
    } finally {
      if (previousRunnerImpl) {
        vi.mocked(Runner).mockImplementation(previousRunnerImpl);
      }
    }
  });

  it('strips thought parts from the merged result', async () => {
    const mockAgent = {
      name: 'sub-agent',
    } as unknown as LlmAgent;

    const tool = new AgentTool({agent: mockAgent});

    const session = createSession({
      id: 'parent-session',
      appName: 'sub-agent',
      userId: 'parent-user',
    });

    const invocationContext = new InvocationContext({
      invocationId: 'test-invocation',
      agent: mockAgent,
      session,
      pluginManager: new PluginManager([]),
    });

    const toolContext = new Context({invocationContext});

    const mockRunAsync = async function* () {
      yield createEvent({
        author: 'sub-agent',
        content: {
          role: 'model',
          parts: [
            {text: 'reasoning about the user request', thought: true},
            {text: 'final answer'},
          ],
        },
      });
    };

    vi.mocked(Runner).mockImplementation(function (config) {
      return createStubRunner(config, {runAsync: mockRunAsync});
    });

    const result = await tool.runAsync({
      args: {request: 'hello'},
      toolContext,
    });

    expect(result).toBe('final answer');
  });

  it('handles abort signal before execution', async () => {
    const mockAgent = {
      name: 'sub-agent',
    } as unknown as LlmAgent;

    const tool = new AgentTool({agent: mockAgent});

    const controller = new AbortController();

    const session = createSession({
      id: 'parent-session',
      appName: 'sub-agent',
      userId: 'parent-user',
    });

    const invocationContext = new InvocationContext({
      invocationId: 'test-invocation',
      agent: mockAgent,
      session,
      pluginManager: new PluginManager([]),
      abortSignal: controller.signal,
    });

    const toolContext = new Context({
      invocationContext,
    });
    controller.abort();
    vi.mocked(Runner).mockClear();

    const result = await tool.runAsync({
      args: {request: 'hello'},
      toolContext,
    });

    expect(result).toBe('');
    expect(Runner).not.toHaveBeenCalled();
  });

  it('does not set skipSummarization on toolContext actions when skipSummarization is true', async () => {
    const mockAgent = {
      name: 'sub-agent',
    } as unknown as LlmAgent;

    const tool = new AgentTool({agent: mockAgent, skipSummarization: true});

    const session = createSession({
      id: 'parent-session',
      appName: 'sub-agent',
      userId: 'parent-user',
    });

    const invocationContext = new InvocationContext({
      invocationId: 'test-invocation',
      agent: mockAgent,
      session,
      pluginManager: new PluginManager([]),
    });

    const toolContext = new Context({
      invocationContext,
    });

    const mockRunAsync = async function* () {
      yield createEvent({
        author: 'sub-agent',
        content: {role: 'model', parts: [{text: 'result'}]},
      });
    };

    vi.mocked(Runner).mockImplementation(function (config) {
      return createStubRunner(config, {runAsync: mockRunAsync});
    });

    await tool.runAsync({args: {request: 'hello'}, toolContext});

    // skipSummarization must NOT be set on the parent's EventActions.
    // Setting it would cause isFinalResponse() to treat the tool-response
    // event as terminal, prematurely breaking the parent agent's run loop.
    expect(toolContext.actions.skipSummarization).toBeFalsy();
  });

  it('handles abort signal during execution', async () => {
    const mockAgent = {
      name: 'sub-agent',
    } as unknown as LlmAgent;

    const tool = new AgentTool({agent: mockAgent});

    const controller = new AbortController();

    const session = createSession({
      id: 'parent-session',
      appName: 'sub-agent',
      userId: 'parent-user',
    });

    const invocationContext = new InvocationContext({
      invocationId: 'test-invocation',
      agent: mockAgent,
      session,
      pluginManager: new PluginManager([]),
      abortSignal: controller.signal,
    });

    const toolContext = new Context({
      invocationContext,
    });

    // Setup Runner mock to yield an event and then abort
    const mockRunAsync = async function* () {
      yield createEvent({
        author: 'sub-agent',
        content: {role: 'model', parts: [{text: 'hello'}]},
      });
      controller.abort();
      yield createEvent({
        author: 'sub-agent',
        content: {role: 'model', parts: [{text: 'world'}]},
      });
    };

    vi.mocked(Runner).mockImplementation(function (config) {
      return createStubRunner(config, {runAsync: mockRunAsync});
    });

    const result = await tool.runAsync({
      args: {request: 'hello'},
      toolContext,
    });

    // The method should return undefined (void) when aborted during loop
    expect(result).toBeUndefined();
  });

  it('does not propagate temp: keys from sub-agent state delta to parent', async () => {
    const mockAgent = {name: 'sub-agent'} as unknown as LlmAgent;
    const tool = new AgentTool({agent: mockAgent});

    const mockSessionService = new InMemorySessionService();
    const updateMock = vi.fn();

    const toolContext = {
      invocationContext: {
        userId: 'parent-user',
        session: {id: 'parent-session'},
        sessionService: mockSessionService,
      },
      state: {
        toRecord: () => ({}),
        update: updateMock,
      },
    } as unknown as Context;

    const mockRunAsync = async function* () {
      yield createEvent({
        author: 'sub-agent',
        content: {role: 'model', parts: [{text: 'done'}]},
        actions: createEventActions({
          stateDelta: {
            normalKey: 'persistMe',
            [`${State.TEMP_PREFIX}ephemeral`]: 'dropMe',
          },
        }),
      });
    };

    vi.mocked(Runner).mockImplementation(function (config) {
      return createStubRunner(config, {runAsync: mockRunAsync});
    });

    await tool.runAsync({args: {request: 'go'}, toolContext});

    // Only the non-temp key must reach the parent state
    expect(updateMock).toHaveBeenCalledWith({normalKey: 'persistMe'});
    expect(updateMock).not.toHaveBeenCalledWith(
      expect.objectContaining({[`${State.TEMP_PREFIX}ephemeral`]: 'dropMe'}),
    );
  });

  it('skips state.update entirely when all delta keys are temp:', async () => {
    const mockAgent = {name: 'sub-agent'} as unknown as LlmAgent;
    const tool = new AgentTool({agent: mockAgent});

    const mockSessionService = new InMemorySessionService();
    const updateMock = vi.fn();

    const toolContext = {
      invocationContext: {
        userId: 'parent-user',
        session: {id: 'parent-session'},
        sessionService: mockSessionService,
      },
      state: {
        toRecord: () => ({}),
        update: updateMock,
      },
    } as unknown as Context;

    const mockRunAsync = async function* () {
      yield createEvent({
        author: 'sub-agent',
        content: {role: 'model', parts: [{text: 'done'}]},
        actions: createEventActions({
          stateDelta: {
            [`${State.TEMP_PREFIX}only`]: 'dropMe',
          },
        }),
      });
    };

    vi.mocked(Runner).mockImplementation(function (config) {
      return createStubRunner(config, {runAsync: mockRunAsync});
    });

    await tool.runAsync({args: {request: 'go'}, toolContext});

    expect(updateMock).not.toHaveBeenCalled();
  });

  it('does not propagate temp: keys from parent state when creating sub-agent session', async () => {
    const mockAgent = {
      name: 'sub-agent',
    } as unknown as LlmAgent;

    const tool = new AgentTool({agent: mockAgent});

    const mockSessionService = new InMemorySessionService();

    const session = createSession({
      id: 'parent-session',
      appName: 'parent-app',
      userId: 'parent-user',
      state: {
        normalKey: 'parentValue',
        [`${State.TEMP_PREFIX}tempKey`]: 'tempValue',
      },
    });

    const invocationContext = new InvocationContext({
      invocationId: 'test-invocation',
      agent: mockAgent,
      session,
      pluginManager: new PluginManager([]),
      sessionService: mockSessionService,
    });

    const toolContext = new Context({
      invocationContext,
    });

    const previousRunnerImpl = vi.mocked(Runner).getMockImplementation();
    let capturedChildSessionService: BaseSessionService | undefined;
    let capturedSessionId = '';
    const mockRunAsync = async function* (params: {sessionId: string}) {
      capturedSessionId = params.sessionId;
      yield createEvent({
        author: 'sub-agent',
        content: {role: 'model', parts: [{text: 'hello'}]},
      });
    };

    vi.mocked(Runner).mockImplementation(function (config) {
      capturedChildSessionService = config?.sessionService;
      return createStubRunner(config, {runAsync: mockRunAsync});
    });

    try {
      await tool.runAsync({
        args: {request: 'hello'},
        toolContext,
      });

      const subAgentSession = await capturedChildSessionService?.getSession({
        appName: 'parent-app',
        userId: 'parent-user',
        sessionId: capturedSessionId,
      });

      expect(subAgentSession).toBeDefined();
      expect(subAgentSession?.state).toHaveProperty('normalKey', 'parentValue');
      expect(subAgentSession?.state).not.toHaveProperty(
        `${State.TEMP_PREFIX}tempKey`,
      );
      const parentSessions = await mockSessionService.listSessions({
        appName: 'parent-app',
        userId: 'parent-user',
      });
      expect(parentSessions.sessions).toHaveLength(0);
    } finally {
      if (previousRunnerImpl) {
        vi.mocked(Runner).mockImplementation(previousRunnerImpl);
      }
    }
  });

  it('forwards credentialService from parent invocationContext to the child Runner', async () => {
    const subAgent = new LlmAgent({name: 'sub-agent'});
    const tool = new AgentTool({agent: subAgent});
    const credentialService = new InMemoryCredentialService();

    const session = createSession({
      id: 'parent-session',
      appName: 'sub-agent',
      userId: 'parent-user',
    });

    const invocationContext = new InvocationContext({
      invocationId: 'test-invocation',
      agent: subAgent,
      session,
      pluginManager: new PluginManager([]),
      credentialService,
    });

    const toolContext = new Context({invocationContext});

    let capturedCredentialService: unknown;
    const mockRunAsync = async function* () {
      yield createEvent({
        author: 'sub-agent',
        content: {role: 'model', parts: [{text: 'done'}]},
      });
    };

    vi.mocked(Runner).mockImplementation(function (config) {
      capturedCredentialService = config?.credentialService;
      return createStubRunner(config, {runAsync: mockRunAsync});
    });

    const result = await tool.runAsync({
      args: {request: 'hello'},
      toolContext,
    });

    expect(result).toBe('done');
    expect(capturedCredentialService).toBe(credentialService);
  });

  describe('inputSchema and outputSchema validation', () => {
    it('sends input as JSON and parses the output against custom input and output schemas', async () => {
      const subAgent = new LlmAgent({
        name: 'custom_schema_agent',
        description: 'Agent with custom input and output schemas',
        inputSchema: z.object({
          query: z.string(),
          optionalNote: z.string().nullable().optional(),
        }),
        outputSchema: z.object({
          answer: z.string(),
          confidence: z.number(),
          debugInfo: z.string().nullable().optional(),
        }),
      });

      const tool = new AgentTool({agent: subAgent});
      const session = createSession({
        id: 'parent-session',
        appName: 'custom_schema_agent',
        userId: 'parent-user',
      });
      const invocationContext = new InvocationContext({
        invocationId: 'test-invocation',
        agent: subAgent,
        session,
        pluginManager: new PluginManager([]),
      });
      const toolContext = new Context({invocationContext});

      let capturedMessageText = '';
      const mockRunAsync = vi.fn().mockImplementation(async function* (params: {
        newMessage?: {parts?: Array<{text?: string}>};
      }) {
        capturedMessageText = params.newMessage?.parts?.[0]?.text ?? '';
        yield createEvent({
          author: 'custom_schema_agent',
          content: {
            role: 'model',
            parts: [
              {
                text: JSON.stringify({
                  answer: 'validated response',
                  confidence: 0.95,
                  debugInfo: null,
                }),
              },
            ],
          },
        });
      });

      vi.mocked(Runner).mockImplementation(function (config) {
        return createStubRunner(config, {runAsync: mockRunAsync});
      });

      const result = await tool.runAsync({
        args: {query: 'test query', optionalNote: null},
        toolContext,
      });

      expect(JSON.parse(capturedMessageText)).toEqual({query: 'test query'});
      expect(result).toEqual({
        answer: 'validated response',
        confidence: 0.95,
      });
    });

    it('rejects invalid input args against inputSchema and invalid output JSON against outputSchema', async () => {
      const subAgent = new LlmAgent({
        name: 'strict_schema_agent',
        inputSchema: z.object({
          count: z.number(),
        }),
        outputSchema: z.object({
          total: z.number(),
        }),
      });

      const tool = new AgentTool({agent: subAgent});
      const session = createSession({
        id: 'parent-session',
        appName: 'strict_schema_agent',
        userId: 'parent-user',
      });
      const invocationContext = new InvocationContext({
        invocationId: 'test-invocation',
        agent: subAgent,
        session,
        pluginManager: new PluginManager([]),
      });
      const toolContext = new Context({invocationContext});

      await expect(
        tool.runAsync({
          args: {count: 'not-a-number'},
          toolContext,
        }),
      ).rejects.toThrow();

      const invalidOutputRunAsync = async function* () {
        yield createEvent({
          author: 'strict_schema_agent',
          content: {
            role: 'model',
            parts: [{text: JSON.stringify({total: 'invalid-total'})}],
          },
        });
      };

      vi.mocked(Runner).mockImplementation(function (config) {
        return createStubRunner(config, {runAsync: invalidOutputRunAsync});
      });

      await expect(
        tool.runAsync({
          args: {count: 3},
          toolContext,
        }),
      ).rejects.toThrow();
    });

    it('sends the request arg as plain text and returns the text response when the agent has no schemas', async () => {
      const toolAgent = new LlmAgent({
        name: 'tool_agent',
        description: 'Agent without explicit input or output schema',
      });
      const tool = new AgentTool({agent: toolAgent});
      const session = createSession({
        id: 'parent-session',
        appName: 'tool_agent',
        userId: 'parent-user',
      });
      const invocationContext = new InvocationContext({
        invocationId: 'test-invocation',
        agent: toolAgent,
        session,
        pluginManager: new PluginManager([]),
      });
      const toolContext = new Context({invocationContext});

      let capturedRequestText = '';
      const mockRunAsync = vi.fn().mockImplementation(async function* (params: {
        newMessage?: {parts?: Array<{text?: string}>};
      }) {
        capturedRequestText = params.newMessage?.parts?.[0]?.text ?? '';
        yield createEvent({
          author: 'tool_agent',
          content: {
            role: 'model',
            parts: [{text: 'response1'}],
          },
        });
      });

      vi.mocked(Runner).mockImplementation(function (config) {
        return createStubRunner(config, {runAsync: mockRunAsync});
      });

      const result = await tool.runAsync({
        args: {request: 'test1'},
        toolContext,
      });

      expect(capturedRequestText).toBe('test1');
      expect(result).toBe('response1');
    });

    it('shares parent session state with the sub-agent and applies its state delta back to the parent', async () => {
      const toolAgent = new LlmAgent({
        name: 'tool_agent',
        instruction: 'input: {state_1}',
      });
      const tool = new AgentTool({agent: toolAgent});
      const sessionService = new InMemorySessionService();
      const session = createSession({
        id: 'parent-session',
        appName: 'parent-app',
        userId: 'parent-user',
        state: {state_1: 'state1_value'},
      });
      const invocationContext = new InvocationContext({
        invocationId: 'test-invocation',
        agent: toolAgent,
        session,
        pluginManager: new PluginManager([]),
        sessionService,
      });
      const toolContext = new Context({invocationContext});

      const previousRunnerImpl = vi.mocked(Runner).getMockImplementation();
      let capturedChildSessionService: BaseSessionService | undefined;
      const mockRunAsync = async function* (params: {sessionId: string}) {
        const subSession = await capturedChildSessionService?.getSession({
          appName: 'parent-app',
          userId: 'parent-user',
          sessionId: params.sessionId,
        });
        expect(subSession?.state['state_1']).toBe('state1_value');
        yield createEvent({
          author: 'tool_agent',
          content: {
            role: 'model',
            parts: [{text: '{"custom_output": "response1"}'}],
          },
          actions: createEventActions({
            stateDelta: {state_1: 'changed_value'},
          }),
        });
      };

      vi.mocked(Runner).mockImplementation(function (config) {
        capturedChildSessionService = config?.sessionService;
        return createStubRunner(config, {runAsync: mockRunAsync});
      });

      try {
        const result = await tool.runAsync({
          args: {request: 'test1'},
          toolContext,
        });

        expect(result).toBe('{"custom_output": "response1"}');
        expect(toolContext.state.get('state_1')).toBe('changed_value');
        const parentSessions = await sessionService.listSessions({
          appName: 'parent-app',
          userId: 'parent-user',
        });
        expect(parentSessions.sessions).toHaveLength(0);
      } finally {
        if (previousRunnerImpl) {
          vi.mocked(Runner).mockImplementation(previousRunnerImpl);
        }
      }
    });

    it('concatenates multiple non-thought text parts from the final event', async () => {
      const plainAgent = new LlmAgent({
        name: 'multi_part_plain_agent',
      });
      const plainTool = new AgentTool({agent: plainAgent});
      const session = createSession({
        id: 'parent-session',
        appName: 'multi_part_plain_agent',
        userId: 'parent-user',
      });
      const invocationContext = new InvocationContext({
        invocationId: 'test-invocation',
        agent: plainAgent,
        session,
        pluginManager: new PluginManager([]),
      });
      const toolContext = new Context({invocationContext});

      const multiPartPlainRun = async function* () {
        yield createEvent({
          author: 'multi_part_plain_agent',
          content: {
            role: 'model',
            parts: [
              {text: 'thought chunk', thought: true},
              {text: 'line one'},
              {text: 'line two'},
            ],
          },
        });
      };

      vi.mocked(Runner).mockImplementation(function (config) {
        return createStubRunner(config, {runAsync: multiPartPlainRun});
      });

      const plainResult = await plainTool.runAsync({
        args: {request: 'combine lines'},
        toolContext,
      });
      expect(plainResult).toBe('line one\nline two');

      const schemaAgent = new LlmAgent({
        name: 'multi_part_schema_agent',
        outputSchema: z.object({
          status: z.string(),
          count: z.number(),
        }),
      });
      const schemaTool = new AgentTool({agent: schemaAgent});

      const multiPartSchemaRun = async function* () {
        yield createEvent({
          author: 'multi_part_schema_agent',
          content: {
            role: 'model',
            parts: [
              {executableCode: {code: 'print(2)'}},
              {codeExecutionResult: {output: '2\n'}},
              {text: '{"status": "ok",'},
              {text: '"count": 2}'},
            ],
          },
        });
      };

      vi.mocked(Runner).mockImplementation(function (config) {
        return createStubRunner(config, {runAsync: multiPartSchemaRun});
      });

      const schemaResult = await schemaTool.runAsync({
        args: {request: 'combine json'},
        toolContext,
      });
      expect(schemaResult).toEqual({status: 'ok', count: 2});
    });

    it('uses the agent description in the declaration when inputSchema is configured', () => {
      const agentDescription =
        'This is the agent description that should be used';
      const toolAgent = new LlmAgent({
        name: 'describedSchemaAgent',
        description: agentDescription,
        inputSchema: z
          .object({customInput: z.string()})
          .describe('Schema description'),
      });

      const declaration = new AgentTool({agent: toolAgent})._getDeclaration();

      expect(declaration.name).toBe('describedSchemaAgent');
      expect(declaration.description).toBe(agentDescription);
    });
  });

  describe('_getDeclaration response schema', () => {
    afterEach(() => {
      vi.unstubAllEnvs();
    });

    it('sets a string response schema on Vertex AI when outputSchema is omitted', () => {
      vi.stubEnv('GOOGLE_GENAI_USE_VERTEXAI', 'true');
      vi.stubEnv('GOOGLE_GENAI_USE_ENTERPRISE', undefined);
      const toolAgent = new LlmAgent({
        name: 'toolAgent',
        description: 'Agent without output schema',
      });
      const agentTool = new AgentTool({agent: toolAgent});
      const declaration = agentTool._getDeclaration();

      expect(declaration.name).toBe('toolAgent');
      expect(declaration.parameters).toEqual({
        type: Type.OBJECT,
        properties: {
          request: {
            type: Type.STRING,
          },
        },
        required: ['request'],
      });
      expect(declaration.response).toEqual({type: Type.STRING});
    });

    it('sets an object response schema on Vertex AI when outputSchema is configured', () => {
      vi.stubEnv('GOOGLE_GENAI_USE_VERTEXAI', 'true');
      vi.stubEnv('GOOGLE_GENAI_USE_ENTERPRISE', undefined);
      const toolAgent = new LlmAgent({
        name: 'toolAgent',
        outputSchema: z.object({
          customOutput: z.string(),
        }),
      });
      const agentTool = new AgentTool({agent: toolAgent});
      const declaration = agentTool._getDeclaration();

      expect(declaration.name).toBe('toolAgent');
      expect(declaration.response).toEqual({type: Type.OBJECT});
    });

    it('omits the response schema on the Gemini API variant even when outputSchema is configured', () => {
      vi.stubEnv('GOOGLE_GENAI_USE_VERTEXAI', 'false');
      vi.stubEnv('GOOGLE_GENAI_USE_ENTERPRISE', undefined);
      const toolAgent = new LlmAgent({
        name: 'toolAgent',
        outputSchema: z.object({
          customOutput: z.string(),
        }),
      });
      const agentTool = new AgentTool({agent: toolAgent});
      const declaration = agentTool._getDeclaration();

      expect(declaration.name).toBe('toolAgent');
      expect(declaration.response).toBeUndefined();
    });

    it('sets inputSchema parameters and an object response schema on Vertex AI when both schemas are configured', () => {
      vi.stubEnv('GOOGLE_GENAI_USE_VERTEXAI', 'true');
      vi.stubEnv('GOOGLE_GENAI_USE_ENTERPRISE', undefined);
      const toolAgent = new LlmAgent({
        name: 'toolAgent',
        inputSchema: z.object({
          customInput: z.string(),
        }),
        outputSchema: z.object({
          customOutput: z.string(),
        }),
      });
      const agentTool = new AgentTool({agent: toolAgent});
      const declaration = agentTool._getDeclaration();

      expect(declaration.name).toBe('toolAgent');
      expect(declaration.parameters).toEqual({
        type: Type.OBJECT,
        properties: {
          customInput: {type: Type.STRING},
        },
        required: ['customInput'],
      });
      expect(declaration.response).toEqual({type: Type.OBJECT});
    });

    it('sets inputSchema parameters and a string response schema on Vertex AI when only inputSchema is configured', () => {
      vi.stubEnv('GOOGLE_GENAI_USE_VERTEXAI', 'true');
      vi.stubEnv('GOOGLE_GENAI_USE_ENTERPRISE', undefined);
      const toolAgent = new LlmAgent({
        name: 'toolAgent',
        inputSchema: z.object({
          customInput: z.string(),
        }),
      });
      const agentTool = new AgentTool({agent: toolAgent});
      const declaration = agentTool._getDeclaration();

      expect(declaration.name).toBe('toolAgent');
      expect(declaration.parameters).toEqual({
        type: Type.OBJECT,
        properties: {
          customInput: {type: Type.STRING},
        },
        required: ['customInput'],
      });
      expect(declaration.response).toEqual({type: Type.STRING});
    });
  });

  describe('internal state isolation and prototype hardening', () => {
    it('syncs non-internal app: updates across multi-turn real Runner calls while isolating ADK-internal and temp: keys', async () => {
      const actualRunnerModule = await vi.importActual<
        typeof import('../../src/runner/runner.js')
      >('../../src/runner/runner.js');
      const previousRunnerImpl = vi.mocked(Runner).getMockImplementation();
      vi.mocked(Runner).mockImplementation(function (config) {
        return new actualRunnerModule.Runner(config);
      });

      try {
        const childObservedStates: Array<Record<string, unknown>> = [];
        let childTurn = 0;

        class ChildStateTool extends FunctionTool {
          constructor() {
            super({
              name: 'record_child_state',
              description: 'Captures child state and writes child deltas.',
              execute: async (_args, toolContext) => {
                childTurn += 1;
                childObservedStates.push(toolContext?.state.toRecord() ?? {});
                toolContext?.state.set('app:fromChild', `child-${childTurn}`);
                toolContext?.state.set(
                  internalStateKey('childSecret'),
                  `c-secret-${childTurn}`,
                );
                toolContext?.state.set(
                  `app:${internalStateKey('childAppSecret')}`,
                  `ca-secret-${childTurn}`,
                );
                toolContext?.state.set(
                  tempInternalStateKey('childTempInternal'),
                  `ct-${childTurn}`,
                );
                toolContext?.state.set('temp:childTemp', `t-${childTurn}`);
                return {turn: childTurn};
              },
            });
          }
        }

        class ScriptedChildLlm extends BaseLlm {
          private step = 0;
          constructor() {
            super({model: 'scripted-child-llm'});
          }
          override async *generateContentAsync(): AsyncGenerator<
            LlmResponse,
            void,
            void
          > {
            this.step += 1;
            if (this.step % 2 === 1) {
              yield {
                content: {
                  role: 'model',
                  parts: [
                    {
                      functionCall: {
                        id: `call-${this.step}`,
                        name: 'record_child_state',
                        args: {},
                      },
                    },
                  ],
                },
              };
            } else {
              yield {
                content: {
                  role: 'model',
                  parts: [{text: `child done ${this.step / 2}`}],
                },
              };
            }
          }
          override async connect(): Promise<BaseLlmConnection> {
            throw new Error('Live not used');
          }
        }

        const childAgent = new LlmAgent({
          name: 'isolatedChildAgent',
          model: new ScriptedChildLlm(),
          tools: [new ChildStateTool()],
        });
        const agentTool = new AgentTool({agent: childAgent});
        const sessionService = new InMemorySessionService();

        const parentSession = await sessionService.createSession({
          appName: 'parentApp',
          userId: 'u1',
          sessionId: 'shared-sess',
          state: {
            'app:mode': 'v1',
            'user:pref': 'dark',
          },
        });
        await sessionService.appendEvent({
          session: parentSession,
          event: createEvent({
            author: 'parentAgent',
            actions: createEventActions({
              stateDelta: {
                [internalStateKey('parentSecret')]: 'p-secret-1',
                [`app:${internalStateKey('parentAppSecret')}`]: 'pa-secret-1',
                [`user:${internalStateKey('parentUserSecret')}`]: 'pu-secret-1',
                [tempInternalStateKey('parentTempInternal')]: 'pti-1',
                'temp:parentTemp': 'pt-1',
              },
            }),
          }),
        });

        const parentContext = new Context({
          invocationContext: new InvocationContext({
            invocationId: 'parent-inv-1',
            agent: new LlmAgent({name: 'parentAgent'}),
            session: parentSession,
            sessionService,
            pluginManager: new PluginManager([]),
          }),
        });

        const reply1 = await agentTool.runAsync({
          args: {request: 'turn 1'},
          toolContext: parentContext,
        });
        expect(reply1).toBe('child done 1');

        expect(childObservedStates[0]).toEqual({
          'app:mode': 'v1',
          'user:pref': 'dark',
        });
        expect(parentContext.state.get('app:fromChild')).toBe('child-1');
        expect(
          parentContext.state.get(internalStateKey('childSecret')),
        ).toBeUndefined();
        expect(
          parentContext.state.get(`app:${internalStateKey('childAppSecret')}`),
        ).toBeUndefined();
        expect(
          parentContext.state.get(tempInternalStateKey('childTempInternal')),
        ).toBeUndefined();
        expect(parentContext.state.get('temp:childTemp')).toBeUndefined();

        // Update app:mode and parent internal keys before turn 2 on the reused session.
        parentContext.state.set('app:mode', 'v2');
        parentContext.state.set(internalStateKey('parentSecret'), 'p-secret-2');
        parentContext.state.set('temp:parentTemp', 'pt-2');

        const reply2 = await agentTool.runAsync({
          args: {request: 'turn 2'},
          toolContext: parentContext,
        });
        expect(reply2).toBe('child done 2');

        expect(childObservedStates[1]['app:mode']).toBe('v2');
        expect(childObservedStates[1]['app:fromChild']).toBe('child-1');
        expect(
          childObservedStates[1][internalStateKey('parentSecret')],
        ).toBeUndefined();
        expect(
          childObservedStates[1][`app:${internalStateKey('parentAppSecret')}`],
        ).toBeUndefined();
        expect(childObservedStates[1]['temp:parentTemp']).toBeUndefined();
        expect(
          childObservedStates[1][internalStateKey('childSecret')],
        ).toBeUndefined();
      } finally {
        if (previousRunnerImpl) {
          vi.mocked(Runner).mockImplementation(previousRunnerImpl);
        }
      }
    });

    it('excludeNone preserves JSON-parsed __proto__ as an own property without mutating prototypes', async () => {
      const schemaAgent = new LlmAgent({
        name: 'protoExcludeNoneAgent',
        inputSchema: z.object({nested: z.unknown()}),
        outputSchema: z.object({nested: z.unknown()}),
      });
      const tool = new AgentTool({agent: schemaAgent});
      const session = createSession({
        id: 'proto-sess',
        appName: 'protoExcludeNoneAgent',
        userId: 'u1',
      });
      const toolContext = new Context({
        invocationContext: new InvocationContext({
          invocationId: 'inv-proto',
          agent: schemaAgent,
          session,
          pluginManager: new PluginManager([]),
        }),
      });

      const previousRunnerImpl = vi.mocked(Runner).getMockImplementation();
      let capturedInputText = '';
      const mockRunAsync = vi.fn().mockImplementation(async function* (params: {
        newMessage?: {parts?: Array<{text?: string}>};
      }) {
        capturedInputText = params.newMessage?.parts?.[0]?.text ?? '';
        yield createEvent({
          author: 'protoExcludeNoneAgent',
          content: {
            role: 'model',
            parts: [
              {
                text: '{"nested":{"__proto__":{"polluted":true},"keep":"ok","drop":null}}',
              },
            ],
          },
        });
      });

      vi.mocked(Runner).mockImplementation(function (config) {
        return createStubRunner(config, {runAsync: mockRunAsync});
      });

      try {
        const inputArgs = JSON.parse(
          '{"nested":{"__proto__":{"polluted":true},"valid":"yes","ignored":null}}',
        ) as Record<string, unknown>;
        const output = (await tool.runAsync({
          args: inputArgs,
          toolContext,
        })) as {nested: Record<string, unknown>};

        const forwardedInput = JSON.parse(capturedInputText) as {
          nested: Record<string, unknown>;
        };
        expect(Object.getPrototypeOf(forwardedInput.nested)).toBe(
          Object.prototype,
        );
        expect(Object.hasOwn(forwardedInput.nested, '__proto__')).toBe(true);
        expect(forwardedInput.nested['valid']).toBe('yes');
        expect(Object.hasOwn(forwardedInput.nested, 'ignored')).toBe(false);

        expect(Object.getPrototypeOf(output.nested)).toBe(Object.prototype);
        expect('polluted' in output.nested).toBe(false);
        expect(Object.hasOwn(output.nested, '__proto__')).toBe(true);
        expect(output.nested['__proto__']).toEqual({polluted: true});
        expect(output.nested['keep']).toBe('ok');
        expect(Object.hasOwn(output.nested, 'drop')).toBe(false);
        expect('polluted' in ({} as Record<string, unknown>)).toBe(false);
      } finally {
        if (previousRunnerImpl) {
          vi.mocked(Runner).mockImplementation(previousRunnerImpl);
        }
      }
    });
  });

  describe('async generator cleanup', () => {
    function createSpyEventStream(options: {
      onSecondNext: () => Promise<IteratorResult<Event, void>>;
    }): {
      generator: AsyncGenerator<Event, void, void>;
      returnSpy: ReturnType<typeof vi.fn>;
    } {
      let step = 0;
      const returnSpy = vi.fn(async () => ({
        done: true as const,
        value: undefined,
      }));
      const generator: AsyncGenerator<Event, void, void> = {
        next: async () => {
          step += 1;
          if (step === 1) {
            return {
              done: false,
              value: createEvent({
                invocationId: 'inv-cleanup',
                author: 'child',
                content: {role: 'model', parts: [{text: 'first'}]},
              }),
            };
          }
          return options.onSecondNext();
        },
        return: returnSpy,
        throw: async (error?: unknown) => {
          throw error;
        },
        [Symbol.asyncIterator]() {
          return this;
        },
      };
      return {generator, returnSpy};
    }

    it('closes runner.runAsync via Aclosing on normal completion, next() rejection, and early abort return', async () => {
      const previousRunnerImpl = vi.mocked(Runner).getMockImplementation();
      const subAgent = new LlmAgent({
        name: 'closableChild',
        model: 'gemini-2.5-flash',
      });
      const tool = new AgentTool({agent: subAgent});
      const parentAgent = new LlmAgent({
        name: 'parentAgent',
        model: 'gemini-2.5-flash',
      });
      const sessionService = new InMemorySessionService();
      const session = await sessionService.createSession({
        appName: 'test-app',
        userId: 'test-user',
      });

      const createContext = (abortSignal?: AbortSignal) =>
        new Context({
          invocationContext: new InvocationContext({
            invocationId: 'inv-parent',
            agent: parentAgent,
            session,
            pluginManager: new PluginManager(),
            sessionService,
            abortSignal,
          }),
          functionCallId: 'fc-close',
        });

      let currentStream:
        | {
            generator: AsyncGenerator<Event, void, void>;
            returnSpy: ReturnType<typeof vi.fn>;
          }
        | undefined;

      vi.mocked(Runner).mockImplementation(function (config) {
        return createStubRunner(config, {
          sessionService:
            config?.sessionService ?? new InMemorySessionService(),
          runAsync: () => {
            if (!currentStream) {
              throw new Error('Expected test stream to be initialized.');
            }
            return currentStream.generator;
          },
        });
      });

      try {
        currentStream = createSpyEventStream({
          onSecondNext: async () => ({done: true, value: undefined}),
        });
        await expect(
          tool.runAsync({
            args: {request: 'normal'},
            toolContext: createContext(),
          }),
        ).resolves.toBe('first');
        expect(currentStream.returnSpy).toHaveBeenCalledTimes(1);

        const streamError = new Error('stream failed mid-turn');
        currentStream = createSpyEventStream({
          onSecondNext: async () => {
            throw streamError;
          },
        });
        await expect(
          tool.runAsync({
            args: {request: 'reject'},
            toolContext: createContext(),
          }),
        ).rejects.toBe(streamError);
        expect(currentStream.returnSpy).toHaveBeenCalledTimes(1);

        const abortController = new AbortController();
        currentStream = createSpyEventStream({
          onSecondNext: async () => {
            abortController.abort(new DOMException('stop', 'AbortError'));
            return {
              done: false,
              value: createEvent({
                invocationId: 'inv-cleanup',
                author: 'child',
                content: {role: 'model', parts: [{text: 'second'}]},
              }),
            };
          },
        });
        await tool.runAsync({
          args: {request: 'abort'},
          toolContext: createContext(abortController.signal),
        });
        expect(currentStream.returnSpy).toHaveBeenCalledTimes(1);
      } finally {
        if (previousRunnerImpl) {
          vi.mocked(Runner).mockImplementation(previousRunnerImpl);
        }
      }
    });
  });

  class ScriptedResponseLlm extends BaseLlm {
    private step = 0;

    constructor(private readonly responses: readonly LlmResponse[]) {
      super({model: 'scripted-trailing-llm'});
    }

    override async *generateContentAsync(): AsyncGenerator<
      LlmResponse,
      void,
      void
    > {
      const response =
        this.responses[Math.min(this.step, this.responses.length - 1)];
      this.step += 1;
      yield response;
    }

    override async connect(): Promise<BaseLlmConnection> {
      throw new Error('Live connection is not used in ScriptedResponseLlm.');
    }
  }

  async function runWithRealRunner<T>(
    fn: () => Promise<T>,
    onCreateRunner?: (runner: Runner) => void,
  ): Promise<T> {
    const actualRunnerModule = await vi.importActual<
      typeof import('../../src/runner/runner.js')
    >('../../src/runner/runner.js');
    const previousRunnerImpl = vi.mocked(Runner).getMockImplementation();
    vi.mocked(Runner).mockImplementation(function (config) {
      const runner = new actualRunnerModule.Runner(config);
      onCreateRunner?.(runner);
      return runner;
    });
    try {
      return await fn();
    } finally {
      if (previousRunnerImpl) {
        vi.mocked(Runner).mockImplementation(previousRunnerImpl);
      }
    }
  }

  describe('child responses', () => {
    async function createParentToolContext(
      invocationId: string,
    ): Promise<Context> {
      const sessionService = new InMemorySessionService();
      const session = await sessionService.createSession({
        appName: 'parentApp',
        userId: 'parentUser',
      });
      return new Context({
        invocationContext: new InvocationContext({
          invocationId,
          agent: new LlmAgent({name: 'parentAgent'}),
          session,
          pluginManager: new PluginManager(),
          sessionService,
        }),
      });
    }

    it.each([
      {
        name: 'execution output without its trailing newlines',
        parts: [{codeExecutionResult: {output: '\n 42 \n\n'}}],
        expected: '\n 42 ',
      },
      {
        name: 'executable code verbatim',
        parts: [{executableCode: {code: 'print(42)\n'}}],
        expected: 'print(42)\n',
      },
      {
        name: 'visible text, code and output in order',
        parts: [
          {text: 'Calculating.'},
          {thought: true, executableCode: {code: 'hidden'}},
          {executableCode: {code: 'print(42)'}},
          {thought: true, codeExecutionResult: {output: 'hidden'}},
          {codeExecutionResult: {output: '\n\n'}},
          {codeExecutionResult: {output: '42\n'}},
          {text: 'Done.'},
        ],
        expected: 'Calculating.\nprint(42)\n42\nDone.',
      },
    ])('returns $name', async ({parts, expected}) => {
      await runWithRealRunner(async () => {
        const agent = new LlmAgent({
          name: 'calculator',
          beforeAgentCallback: async () => ({role: 'model', parts}),
        });
        const result = await new AgentTool({agent}).runAsync({
          args: {request: 'calculate'},
          toolContext: await createParentToolContext('inv-code'),
        });

        expect(result).toBe(expected);
      });
    });

    it('returns the text from the last event with content when followed by a content-less event', async () => {
      await runWithRealRunner(async () => {
        const pingTool = new FunctionTool({
          name: 'ping',
          description: 'Returns pong.',
          execute: async () => ({status: 'pong'}),
        });
        const subAgent = new LlmAgent({
          name: 'trailingStateAgent',
          description: 'Emits content followed by a state-only event.',
          model: new ScriptedResponseLlm([
            {
              content: {
                role: 'model',
                parts: [{functionCall: {id: 'fc-1', name: 'ping', args: {}}}],
              },
            },
            {
              content: {
                role: 'model',
                parts: [{text: 'final reply'}],
              },
            },
          ]),
          tools: [pingTool],
          afterAgentCallback: async (callbackContext) => {
            callbackContext.state.set('trailingFlag', true);
            return undefined;
          },
        });
        const tool = new AgentTool({agent: subAgent});
        const toolContext = await createParentToolContext('inv-trailing-text');

        const result = await tool.runAsync({
          args: {request: 'run'},
          toolContext,
        });

        expect(result).toBe('final reply');
        expect(toolContext.state.get('trailingFlag')).toBe(true);
      });
    });

    it('returns the validated outputSchema result when a content-less event follows the output event', async () => {
      await runWithRealRunner(async () => {
        const subAgent = new LlmAgent({
          name: 'trailingStructuredAgent',
          description:
            'Emits structured JSON followed by a content-less event.',
          model: new ScriptedResponseLlm([
            {
              content: {
                role: 'model',
                parts: [{text: JSON.stringify({status: 'ok', count: 2})}],
              },
            },
          ]),
          outputSchema: z.object({
            status: z.string(),
            count: z.number(),
          }),
          afterAgentCallback: async (callbackContext) => {
            callbackContext.state.set('completed', true);
            return undefined;
          },
        });
        const tool = new AgentTool({agent: subAgent});
        const toolContext = await createParentToolContext(
          'inv-trailing-schema',
        );

        const result = await tool.runAsync({
          args: {request: 'run'},
          toolContext,
        });

        expect(result).toEqual({status: 'ok', count: 2});
        expect(toolContext.state.get('completed')).toBe(true);
      });
    });

    it('returns an empty string when all emitted events lack content', async () => {
      await runWithRealRunner(async () => {
        class ContentlessAgent extends BaseAgent {
          protected override async *runAsyncImpl(
            ctx: InvocationContext,
          ): AsyncGenerator<Event, void, void> {
            yield createEvent({
              invocationId: ctx.invocationId,
              author: this.name,
              actions: createEventActions({stateDelta: {step: 1}}),
            });
          }

          protected override async *runLiveImpl(): AsyncGenerator<
            Event,
            void,
            void
          > {
            yield* [];
          }
        }

        const subAgent = new ContentlessAgent({
          name: 'emptyContentAgent',
          description: 'Emits only content-less events.',
        });
        const tool = new AgentTool({agent: subAgent});
        const toolContext = await createParentToolContext('inv-empty-content');

        const result = await tool.runAsync({
          args: {request: 'run'},
          toolContext,
        });

        expect(result).toBe('');
        expect(toolContext.state.get('step')).toBe(1);
      });
    });

    it('preserves text from the last non-empty content event when a trailing event has empty parts', async () => {
      await runWithRealRunner(async () => {
        const subAgent = new LlmAgent({
          name: 'trailingEmptyPartsAgent',
          description:
            'Emits text followed by a trailing event with empty parts.',
          model: new ScriptedResponseLlm([
            {
              content: {
                role: 'model',
                parts: [{text: 'final reply'}],
              },
            },
          ]),
          afterAgentCallback: async () => ({role: 'model', parts: []}),
        });
        const tool = new AgentTool({agent: subAgent});
        const toolContext = await createParentToolContext(
          'inv-trailing-empty-parts',
        );

        const result = await tool.runAsync({
          args: {request: 'run'},
          toolContext,
        });

        expect(result).toBe('final reply');
      });
    });

    it('returns the validated outputSchema object when a trailing event has empty parts', async () => {
      await runWithRealRunner(async () => {
        const subAgent = new LlmAgent({
          name: 'trailingEmptyPartsStructuredAgent',
          description:
            'Emits structured JSON followed by a trailing event with empty parts.',
          model: new ScriptedResponseLlm([
            {
              content: {
                role: 'model',
                parts: [{text: JSON.stringify({status: 'ok', count: 2})}],
              },
            },
          ]),
          outputSchema: z.object({
            status: z.string(),
            count: z.number(),
          }),
          afterAgentCallback: async () => ({role: 'model', parts: []}),
        });
        const tool = new AgentTool({agent: subAgent});
        const toolContext = await createParentToolContext(
          'inv-trailing-empty-parts-schema',
        );

        const result = await tool.runAsync({
          args: {request: 'run'},
          toolContext,
        });

        expect(result).toEqual({status: 'ok', count: 2});
      });
    });
  });

  describe('plugin inheritance', () => {
    it('forwards parent plugins to the child runner by default and when includePlugins is true', async () => {
      await runWithRealRunner(async () => {
        class TrackingPlugin extends BasePlugin {
          constructor(name: string) {
            super(name);
          }
        }

        const pluginOne = new TrackingPlugin('pluginOne');
        const pluginTwo = new TrackingPlugin('pluginTwo');
        const subAgent = new LlmAgent({
          name: 'childAgent',
          description: 'Child agent.',
          model: new ScriptedResponseLlm([
            {content: {role: 'model', parts: [{text: 'done'}]}},
            {content: {role: 'model', parts: [{text: 'done again'}]}},
          ]),
        });
        const sessionService = new InMemorySessionService();
        const session = await sessionService.createSession({
          appName: 'parentApp',
          userId: 'parentUser',
        });
        const toolContext = new Context({
          invocationContext: new InvocationContext({
            invocationId: 'inv-plugins-default',
            agent: new LlmAgent({name: 'parentAgent'}),
            session,
            pluginManager: new PluginManager([pluginOne, pluginTwo]),
            sessionService,
          }),
        });

        vi.mocked(Runner).mockClear();
        await new AgentTool({agent: subAgent}).runAsync({
          args: {request: 'hi'},
          toolContext,
        });
        await new AgentTool({agent: subAgent, includePlugins: true}).runAsync({
          args: {request: 'hi again'},
          toolContext,
        });

        expect(vi.mocked(Runner).mock.calls).toHaveLength(2);
        expect(vi.mocked(Runner).mock.calls[0]?.[0]?.plugins).toEqual([
          pluginOne,
          pluginTwo,
        ]);
        expect(vi.mocked(Runner).mock.calls[1]?.[0]?.plugins).toEqual([
          pluginOne,
          pluginTwo,
        ]);
      });
    });

    it('omits parent plugins when includePlugins is false', async () => {
      await runWithRealRunner(async () => {
        class TrackingPlugin extends BasePlugin {
          constructor(name: string) {
            super(name);
          }
        }

        const pluginOne = new TrackingPlugin('pluginOne');
        const subAgent = new LlmAgent({
          name: 'isolatedChildAgent',
          description: 'Isolated child agent.',
          model: new ScriptedResponseLlm([
            {content: {role: 'model', parts: [{text: 'isolated'}]}},
          ]),
        });
        const sessionService = new InMemorySessionService();
        const session = await sessionService.createSession({
          appName: 'parentApp',
          userId: 'parentUser',
        });
        const toolContext = new Context({
          invocationContext: new InvocationContext({
            invocationId: 'inv-plugins-isolated',
            agent: new LlmAgent({name: 'parentAgent'}),
            session,
            pluginManager: new PluginManager([pluginOne]),
            sessionService,
          }),
        });

        vi.mocked(Runner).mockClear();
        const result = await new AgentTool({
          agent: subAgent,
          includePlugins: false,
        }).runAsync({
          args: {request: 'hi'},
          toolContext,
        });

        expect(result).toBe('isolated');
        expect(vi.mocked(Runner).mock.calls).toHaveLength(1);
        expect(vi.mocked(Runner).mock.calls[0]?.[0]?.plugins).toBeUndefined();
      });
    });

    it('handles a missing pluginManager on invocationContext without throwing', async () => {
      await runWithRealRunner(async () => {
        const subAgent = new LlmAgent({
          name: 'noPluginManagerChild',
          description: 'Child agent.',
          model: new ScriptedResponseLlm([
            {content: {role: 'model', parts: [{text: 'ok'}]}},
          ]),
        });
        const sessionService = new InMemorySessionService();
        const session = await sessionService.createSession({
          appName: 'parentApp',
          userId: 'parentUser',
        });
        const invocationContext = new InvocationContext({
          invocationId: 'inv-no-plugin-manager',
          agent: new LlmAgent({name: 'parentAgent'}),
          session,
          pluginManager: new PluginManager(),
          sessionService,
        });
        Object.defineProperty(invocationContext, 'pluginManager', {
          value: undefined,
          configurable: true,
        });
        const toolContext = new Context({invocationContext});

        vi.mocked(Runner).mockClear();
        const result = await new AgentTool({agent: subAgent}).runAsync({
          args: {request: 'hi'},
          toolContext,
        });

        expect(result).toBe('ok');
        expect(vi.mocked(Runner).mock.calls).toHaveLength(1);
        expect(vi.mocked(Runner).mock.calls[0]?.[0]?.plugins).toEqual([]);
      });
    });
  });

  describe('contextCacheConfig propagation', () => {
    class CapturingMockLlm extends BaseLlm {
      readonly requests: LlmRequest[] = [];
      private step = 0;

      constructor(private readonly responses: readonly LlmResponse[]) {
        super({model: 'gemini-flash-latest'});
      }

      override async *generateContentAsync(
        llmRequest: LlmRequest,
      ): AsyncGenerator<LlmResponse, void, void> {
        this.requests.push(llmRequest);
        const response =
          this.responses[Math.min(this.step, this.responses.length - 1)];
        this.step += 1;
        yield response;
      }

      override async connect(): Promise<BaseLlmConnection> {
        throw new Error('Live connection is not used in CapturingMockLlm.');
      }
    }

    it.each([
      {
        label: 'caps parent TTL above 300s down to 300s',
        parentTtlSeconds: 1800,
        expectedChildTtlSeconds: 300,
      },
      {
        label: 'preserves parent TTL at or below 300s',
        parentTtlSeconds: 120,
        expectedChildTtlSeconds: 120,
      },
      {
        label: 'leaves child cacheConfig undefined when parent has none',
        parentTtlSeconds: undefined,
        expectedChildTtlSeconds: undefined,
      },
    ])('$label', async ({parentTtlSeconds, expectedChildTtlSeconds}) => {
      await runWithRealRunner(async () => {
        const httpOptions = {timeout: 5000};
        const childModel = new CapturingMockLlm([
          {content: {role: 'model', parts: [{text: 'child result'}]}},
        ]);
        const childAgent = new LlmAgent({
          name: 'toolAgent',
          description: 'Child agent.',
          model: childModel,
        });
        const parentModel = new CapturingMockLlm([
          {
            content: {
              role: 'model',
              parts: [
                {
                  functionCall: {
                    id: 'fc-cache-1',
                    name: 'toolAgent',
                    args: {request: 'check cache'},
                  },
                },
              ],
            },
          },
          {content: {role: 'model', parts: [{text: 'done'}]}},
        ]);
        const parentAgent = new LlmAgent({
          name: 'rootAgent',
          model: parentModel,
          tools: [new AgentTool({agent: childAgent})],
        });
        const cacheConfig =
          parentTtlSeconds !== undefined
            ? createContextCacheConfig({
                minTokens: 1024,
                ttlSeconds: parentTtlSeconds,
                cacheIntervals: 5,
                createHttpOptions: httpOptions,
              })
            : undefined;
        const app = new App({
          name: 'cachedParentApp',
          rootAgent: parentAgent,
          contextCacheConfig: cacheConfig,
        });
        const runner = new InMemoryRunner({app});
        const session = await runner.sessionService.createSession({
          appName: app.name,
          userId: 'parentUser',
        });

        for await (const _ of runner.runAsync({
          userId: 'parentUser',
          sessionId: session.id,
          newMessage: {role: 'user', parts: [{text: 'go'}]},
        })) {
          // consume events
        }

        expect(childModel.requests).toHaveLength(1);
        const childRequest = childModel.requests[0];
        if (expectedChildTtlSeconds === undefined) {
          expect(parentModel.requests.map((r) => r.cacheConfig)).toEqual([
            undefined,
            undefined,
          ]);
          expect(childRequest.cacheConfig).toBeUndefined();
        } else {
          expect(
            parentModel.requests.map((r) => r.cacheConfig?.ttlSeconds),
          ).toEqual([parentTtlSeconds, parentTtlSeconds]);
          expect(childRequest.cacheConfig).toEqual({
            ttlSeconds: expectedChildTtlSeconds,
            minTokens: 1024,
            cacheIntervals: 5,
            createHttpOptions: httpOptions,
          });
        }
      });
    });

    it('uses a fresh ephemeral child session across repeated AgentTool calls while capping TTL at 300s', async () => {
      await runWithRealRunner(async () => {
        const childModel = new CapturingMockLlm([
          {
            content: {role: 'model', parts: [{text: 'first child reply'}]},
            usageMetadata: {promptTokenCount: 2048},
          },
          {
            content: {role: 'model', parts: [{text: 'second child reply'}]},
            usageMetadata: {promptTokenCount: 4096},
          },
        ]);
        const childAgent = new LlmAgent({
          name: 'reusedChildAgent',
          description: 'Child agent.',
          model: childModel,
        });
        const parentModel = new CapturingMockLlm([
          {
            content: {
              role: 'model',
              parts: [
                {
                  functionCall: {
                    id: 'fc-child-1',
                    name: 'reusedChildAgent',
                    args: {request: 'turn one'},
                  },
                },
              ],
            },
          },
          {content: {role: 'model', parts: [{text: 'parent turn 1'}]}},
          {
            content: {
              role: 'model',
              parts: [
                {
                  functionCall: {
                    id: 'fc-child-2',
                    name: 'reusedChildAgent',
                    args: {request: 'turn two'},
                  },
                },
              ],
            },
          },
          {content: {role: 'model', parts: [{text: 'parent turn 2'}]}},
        ]);
        const parentAgent = new LlmAgent({
          name: 'parentAgent',
          model: parentModel,
          tools: [new AgentTool({agent: childAgent})],
        });
        const app = new App({
          name: 'reusedChildCacheApp',
          rootAgent: parentAgent,
          contextCacheConfig: {ttlSeconds: 3600, minTokens: 1024},
        });
        const runner = new InMemoryRunner({app});
        const session = await runner.sessionService.createSession({
          appName: app.name,
          userId: 'parentUser',
        });

        for await (const _ of runner.runAsync({
          userId: 'parentUser',
          sessionId: session.id,
          newMessage: {role: 'user', parts: [{text: 'first'}]},
        })) {
          // consume events
        }
        for await (const _ of runner.runAsync({
          userId: 'parentUser',
          sessionId: session.id,
          newMessage: {role: 'user', parts: [{text: 'second'}]},
        })) {
          // consume events
        }

        expect(childModel.requests).toHaveLength(2);
        expect(childModel.requests[0].cacheConfig?.ttlSeconds).toBe(300);
        expect(
          childModel.requests[0].cacheableContentsTokenCount,
        ).toBeUndefined();
        expect(childModel.requests[1].cacheConfig?.ttlSeconds).toBe(300);
        expect(
          childModel.requests[1].cacheableContentsTokenCount,
        ).toBeUndefined();
      });
    });
  });

  describe('groundingMetadata propagation', () => {
    it('does not propagate groundingMetadata to temp state by default', async () => {
      await runWithRealRunner(async () => {
        const subAgent = new LlmAgent({
          name: 'searchSubAgent',
          description: 'Returns response with grounding metadata.',
          model: new ScriptedResponseLlm([
            {
              content: {role: 'model', parts: [{text: 'grounded reply'}]},
              groundingMetadata: {webSearchQueries: ['adk query']},
            },
          ]),
        });
        const tool = new AgentTool({agent: subAgent});
        expect(tool.propagateGroundingMetadata).toBe(false);
        const sessionService = new InMemorySessionService();
        const session = await sessionService.createSession({
          appName: 'parentApp',
          userId: 'parentUser',
        });
        const toolContext = new Context({
          invocationContext: new InvocationContext({
            invocationId: 'inv-no-propagate-grounding',
            agent: new LlmAgent({name: 'parentAgent'}),
            session,
            pluginManager: new PluginManager([]),
            sessionService,
          }),
        });

        const result = await tool.runAsync({
          args: {request: 'search'},
          toolContext,
        });

        expect(result).toBe('grounded reply');
        expect(
          toolContext.state.get('temp:_adk_grounding_metadata'),
        ).toBeUndefined();
      });
    });

    it('propagates groundingMetadata from the last content event when propagateGroundingMetadata is true', async () => {
      await runWithRealRunner(async () => {
        const metadata = {webSearchQueries: ['adk grounding query']};
        const subAgent = new LlmAgent({
          name: 'groundingSubAgent',
          description: 'Returns response with grounding metadata.',
          model: new ScriptedResponseLlm([
            {
              content: {role: 'model', parts: [{text: 'grounded reply'}]},
              groundingMetadata: metadata,
            },
          ]),
          afterAgentCallback: async (callbackContext) => {
            callbackContext.state.set('completed', true);
            return undefined;
          },
        });
        const tool = new AgentTool({
          agent: subAgent,
          propagateGroundingMetadata: true,
        });
        expect(tool.propagateGroundingMetadata).toBe(true);
        const sessionService = new InMemorySessionService();
        const session = await sessionService.createSession({
          appName: 'parentApp',
          userId: 'parentUser',
        });
        const toolContext = new Context({
          invocationContext: new InvocationContext({
            invocationId: 'inv-propagate-grounding',
            agent: new LlmAgent({name: 'parentAgent'}),
            session,
            pluginManager: new PluginManager([]),
            sessionService,
          }),
        });

        const result = await tool.runAsync({
          args: {request: 'search'},
          toolContext,
        });

        expect(result).toBe('grounded reply');
        expect(toolContext.state.get('temp:_adk_grounding_metadata')).toEqual(
          metadata,
        );
        expect(toolContext.state.get('completed')).toBe(true);
      });
    });
  });

  describe('runner cleanup', () => {
    class TrackingToolset extends BaseToolset {
      readonly closeSpy = vi.fn().mockResolvedValue(undefined);
      override async getTools(): Promise<BaseTool[]> {
        return [];
      }
      override async close(): Promise<void> {
        await this.closeSpy();
      }
    }

    class TrackingPlugin extends BasePlugin {
      readonly closeSpy = vi.fn<() => Promise<void>>().mockResolvedValue();
      constructor() {
        super('parentPlugin');
      }
      override async close(): Promise<void> {
        await this.closeSpy();
      }
    }

    async function createParentContext(
      abortSignal?: AbortSignal,
      plugins?: BasePlugin[],
    ): Promise<Context> {
      const sessionService = new InMemorySessionService();
      const session = await sessionService.createSession({
        appName: 'parentApp',
        userId: 'parentUser',
      });
      return new Context({
        invocationContext: new InvocationContext({
          invocationId: 'inv-cleanup',
          agent: new LlmAgent({name: 'parentAgent'}),
          session,
          pluginManager: new PluginManager(plugins),
          sessionService,
          abortSignal,
        }),
      });
    }

    const createDoneModel = () =>
      new ScriptedResponseLlm([
        {content: {role: 'model', parts: [{text: 'done'}]}},
      ]);
    const sessionError = new Error('session setup failed');

    it.each<{
      name: string;
      abortMidRun?: boolean;
      onCreateRunner?: (runner: Runner) => void;
      expected?: unknown;
      expectedError?: Error;
      expectedToolCloseCount: number;
    }>([
      {
        name: 'normal completion',
        expected: 'done',
        expectedToolCloseCount: 2,
      },
      {
        name: 'non-closing runAsync',
        onCreateRunner: (runner) => {
          vi.spyOn(runner, 'runAsync').mockImplementation(async function* () {
            yield createEvent({
              invocationId: 'inv-non-closing',
              author: 'cleanupChild',
            });
          });
        },
        expected: '',
        expectedToolCloseCount: 1,
      },
      {
        name: 'createSession rejection',
        onCreateRunner: (runner) => {
          vi.spyOn(runner.sessionService, 'createSession').mockRejectedValue(
            sessionError,
          );
        },
        expectedError: sessionError,
        expectedToolCloseCount: 1,
      },
      {
        name: 'mid-run abort',
        abortMidRun: true,
        expected: undefined,
        expectedToolCloseCount: 2,
      },
    ])(
      'closes child toolsets without closing inherited parent plugins on $name',
      async ({
        abortMidRun,
        onCreateRunner,
        expected,
        expectedError,
        expectedToolCloseCount,
      }) => {
        await runWithRealRunner(async () => {
          const toolset = new TrackingToolset();
          const parentPlugin = new TrackingPlugin();
          const controller = abortMidRun ? new AbortController() : undefined;
          const agent = new LlmAgent({
            name: 'cleanupChild',
            model: createDoneModel(),
            tools: [toolset],
            afterModelCallback: controller
              ? async () => {
                  controller.abort();
                  return undefined;
                }
              : undefined,
          });
          const run = new AgentTool({agent}).runAsync({
            args: {request: 'run'},
            toolContext: await createParentContext(controller?.signal, [
              parentPlugin,
            ]),
          });
          if (expectedError) {
            await expect(run).rejects.toBe(expectedError);
          } else {
            await expect(run).resolves.toBe(expected);
          }
          expect(toolset.closeSpy).toHaveBeenCalledTimes(
            expectedToolCloseCount,
          );
          expect(parentPlugin.closeSpy).not.toHaveBeenCalled();
        }, onCreateRunner);
      },
    );

    it('sets skipClosingPlugins on the child pluginManager only when includePlugins is enabled', async () => {
      const skipSpy = vi.spyOn(
        PluginManager.prototype,
        'setSkipClosingPlugins',
      );
      let childRunner: Runner | undefined;
      await runWithRealRunner(
        async () => {
          const agent = new LlmAgent({
            name: 'pluginCleanupChild',
            model: createDoneModel(),
          });
          await new AgentTool({agent}).runAsync({
            args: {request: 'with plugins'},
            toolContext: await createParentContext(),
          });
          expect(skipSpy).toHaveBeenCalledTimes(1);
          expect(skipSpy).toHaveBeenCalledWith(true);
          expect(childRunner).toBeDefined();
          expect(skipSpy.mock.instances[0]).toBe(childRunner?.pluginManager);

          skipSpy.mockClear();
          await new AgentTool({agent, includePlugins: false}).runAsync({
            args: {request: 'without plugins'},
            toolContext: await createParentContext(),
          });
          expect(skipSpy).not.toHaveBeenCalled();
        },
        (runner) => {
          childRunner = runner;
        },
      );
    });
  });
});

class OneResponseModel extends BaseLlm {
  calls = 0;

  constructor(private readonly text = 'hello') {
    super({model: 'test-agent-tool'});
  }

  async *generateContentAsync(
    _request: LlmRequest,
  ): AsyncGenerator<LlmResponse, void, void> {
    this.calls++;
    if (this.calls > 1) throw new Error('Unexpected second model call.');
    yield {content: {role: 'model', parts: [{text: this.text}]}};
  }

  async connect(_request: LlmRequest): Promise<BaseLlmConnection> {
    throw new Error('Live mode is not used.');
  }
}

/** A custom agent exercising terminal events through the real Runner. */
class EventSequenceAgent extends BaseAgent {
  constructor(private readonly events: CreateEventParams[]) {
    super({name: 'event_agent'});
  }

  protected async *runAsyncImpl(
    ctx: InvocationContext,
  ): AsyncGenerator<Event, void, void> {
    for (const event of this.events) {
      yield createEvent({
        ...event,
        author: this.name,
        invocationId: ctx.invocationId,
      });
    }
  }

  // eslint-disable-next-line require-yield
  protected async *runLiveImpl(): AsyncGenerator<Event, void, void> {
    throw new Error('Live mode is not used.');
  }
}

async function runTool(
  agent: BaseAgent,
  abortSignal?: AbortSignal,
  propagateGroundingMetadata = false,
) {
  const {Runner: ActualRunner} = await vi.importActual<
    typeof import('../../src/runner/runner.js')
  >('../../src/runner/runner.js');
  vi.mocked(Runner).mockImplementation(function (config) {
    return new ActualRunner(config);
  });
  const sessions = new InMemorySessionService();
  const session = await sessions.createSession({
    appName: 'parent',
    userId: 'user',
    sessionId: 'session',
  });
  const toolContext = new Context({
    invocationContext: new InvocationContext({
      agent,
      session,
      sessionService: sessions,
      invocationId: 'parent-invocation',
      pluginManager: new PluginManager([]),
      abortSignal,
    }),
  });
  const alreadyAborted = abortSignal?.aborted;
  const result = await new AgentTool({
    agent,
    propagateGroundingMetadata,
  }).runAsync({
    args: {request: 'go'},
    toolContext,
  });
  if (alreadyAborted) {
    expect(Runner).not.toHaveBeenCalled();
    return {result, toolContext, childSession: undefined};
  }
  // AgentTool creates a fresh session in the child runner's own store.
  const childService = vi.mocked(Runner).mock.calls[0]?.[0]?.sessionService;
  if (!childService) expect.fail('Expected a child session service');
  expect(childService).not.toBe(sessions);
  const scope = {appName: session.appName, userId: session.userId};
  const {sessions: children} = await childService.listSessions(scope);
  expect(children).toHaveLength(1);
  // listSessions omits events, so reload the child to check its trailing event.
  const childSession = await childService.getSession({
    ...scope,
    sessionId: children[0].id,
  });
  return {result, toolContext, childSession};
}

function stateOnly(ctx: Context) {
  ctx.state.set('audit', true);
  return undefined;
}

describe('AgentTool response selection through the real Runner', () => {
  for (const structured of [false, true]) {
    describe(structured ? 'structured output' : 'plain output', () => {
      for (const stateKey of [undefined, 'audit', 'temp:audit']) {
        it(
          stateKey === undefined
            ? 'returns the answer without a callback'
            : `preserves the answer after a callback writes ${stateKey}`,
          async () => {
            const text = structured ? '{"answer":"hello"}' : 'hello';
            const model = new OneResponseModel(text);
            const agent = new LlmAgent({
              name: 'child',
              model,
              ...(structured
                ? {outputSchema: z.object({answer: z.string()})}
                : {}),
              ...(stateKey === undefined
                ? {}
                : {
                    afterAgentCallback: (ctx: Context) => {
                      ctx.state.set(stateKey, true);
                      return undefined;
                    },
                  }),
            });
            const {result, toolContext, childSession} = await runTool(agent);

            expect(model.calls).toBe(1);
            const persistedAudit = stateKey === 'audit' ? true : undefined;
            expect(toolContext.state.get('audit')).toBe(persistedAudit);
            if (!childSession) expect.fail('Expected a child session');
            expect(childSession.state['audit']).toBe(persistedAudit);
            expect(toolContext.state.has('temp:audit')).toBe(false);
            expect(childSession.state['temp:audit']).toBeUndefined();
            if (stateKey !== undefined) {
              const tail = childSession.events.at(-1);
              if (!tail) expect.fail('Expected a trailing state event');
              expect(tail.content).toBeUndefined();
              expect(tail.actions.stateDelta).toEqual(
                stateKey === 'audit' ? {audit: true} : {},
              );
            }
            expect(result).toEqual(structured ? {answer: 'hello'} : 'hello');
          },
        );
      }
    });
  }

  it.each<{name: string; content: Content; expected: string}>([
    {
      name: 'replacement text',
      content: {parts: [{text: 'replacement'}]},
      expected: 'replacement',
    },
    {name: 'explicit empty Content', content: {parts: []}, expected: 'hello'},
    {
      name: 'thought-only Content',
      content: {parts: [{text: 'thought', thought: true}]},
      expected: '',
    },
  ])('preserves override behavior for $name', async ({content, expected}) => {
    const agent = new LlmAgent({
      name: 'child',
      model: new OneResponseModel(),
      afterAgentCallback: (ctx) => {
        ctx.state.set('audit', true);
        return content;
      },
    });
    const {result, toolContext} = await runTool(agent);
    expect(toolContext.state.get('audit')).toBe(true);
    expect(result).toBe(expected);
  });

  it.each<SingleAgentCallback>([
    (ctx) => {
      stateOnly(ctx);
      ctx.actions.escalate = true;
      return undefined;
    },
    (ctx) => {
      stateOnly(ctx);
      ctx.actions.skipSummarization = false;
      return undefined;
    },
    (ctx) => {
      stateOnly(ctx);
      ctx.actions.endOfAgent = true;
      return undefined;
    },
  ])(
    'preserves content when the callback emits a control action (%#)',
    async (afterAgentCallback) => {
      const agent = new LlmAgent({
        name: 'child',
        model: new OneResponseModel(),
        afterAgentCallback,
      });
      const {result, toolContext} = await runTool(agent);
      expect(toolContext.state.get('audit')).toBe(true);
      expect(result).toBe('hello');
    },
  );

  it.each<CreateEventParams>([
    {errorCode: 'TEST_ERROR'},
    {errorMessage: 'failed'},
    {errorMessage: 'failed', content: {parts: []}},
  ])(
    'preserves content after an error event with a state delta (%#)',
    async (error) => {
      const agent = new EventSequenceAgent([
        {content: {role: 'model', parts: [{text: 'hello'}]}},
        {...error, actions: {stateDelta: {audit: true}}},
      ]);
      const {result, toolContext} = await runTool(agent);
      expect(toolContext.state.get('audit')).toBe(true);
      expect(result).toBe('hello');
    },
  );

  it.each<CreateEventParams>([
    {output: {answer: 42}},
    {route: 'next'},
    {nodeInfo: {path: 'node'}},
  ])('preserves content after a workflow event (%#)', async (event) => {
    const {result} = await runTool(
      new EventSequenceAgent([{content: {parts: [{text: 'hello'}]}}, event]),
    );
    expect(result).toBe('hello');
  });

  it('preserves code output before a trailing error', async () => {
    const {result} = await runTool(
      new EventSequenceAgent([
        {content: {parts: [{codeExecutionResult: {output: '42\n'}}]}},
        {errorMessage: 'failed'},
      ]),
    );
    expect(result).toBe('42');
  });

  it.each<Content | undefined>([
    undefined,
    {},
    {parts: []},
    {parts: [{text: 'private reasoning', thought: true}]},
    {parts: [{functionCall: {name: 'tool', args: {}}}]},
  ])(
    'returns the latest error when there is no answer (%#)',
    async (content) => {
      const {result} = await runTool(
        new EventSequenceAgent([
          {errorMessage: 'first error'},
          {content},
          {errorMessage: 'latest error'},
        ]),
      );
      expect(result).toBe('latest error');
    },
  );

  it('propagates grounding metadata when falling back to an error', async () => {
    const metadata = {webSearchQueries: ['query']};
    const {result, toolContext} = await runTool(
      new EventSequenceAgent([
        {
          content: {parts: [{text: 'private', thought: true}]},
          groundingMetadata: metadata,
        },
        {errorMessage: 'failed'},
      ]),
      undefined,
      true,
    );
    expect(result).toBe('failed');
    expect(toolContext.state.get('temp:_adk_grounding_metadata')).toEqual(
      metadata,
    );
  });

  it('does not return an earlier answer when the callback aborts the run', async () => {
    const controller = new AbortController();
    const model = new OneResponseModel();
    const agent = new LlmAgent({
      name: 'child',
      model,
      afterAgentCallback: (ctx) => {
        ctx.state.set('audit', true);
        controller.abort();
        return undefined;
      },
    });
    const {result, childSession} = await runTool(agent, controller.signal);
    expect(model.calls).toBe(1);
    expect(
      childSession?.events.some(
        (event) => event.content?.parts?.[0]?.text === 'hello',
      ),
    ).toBe(true);
    expect(result).toBeUndefined();
  });

  it('keeps the empty result when already aborted', async () => {
    const controller = new AbortController();
    controller.abort();
    const model = new OneResponseModel();
    const {result} = await runTool(
      new LlmAgent({name: 'child', model}),
      controller.signal,
    );
    expect(model.calls).toBe(0);
    expect(result).toBe('');
  });

  it('keeps the empty result when the agent only emits state', async () => {
    const {result, toolContext} = await runTool(
      new EventSequenceAgent([{actions: {stateDelta: {audit: true}}}]),
    );
    expect(toolContext.state.get('audit')).toBe(true);
    expect(result).toBe('');
  });
});
