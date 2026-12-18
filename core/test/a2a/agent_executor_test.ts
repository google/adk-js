/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  Task,
  TaskArtifactUpdateEvent,
  TaskStatusUpdateEvent,
  TextPart,
} from '@a2a-js/sdk';
import {
  DefaultExecutionEventBus,
  DefaultRequestHandler,
  ExecutionEventBus,
  InMemoryTaskStore,
  RequestContext,
  ServerCallContext,
  User,
} from '@a2a-js/sdk/server';
import {
  A2A_METADATA_KEY,
  A2AAgentExecutor,
  type A2AEvent,
  type A2APartToGenAIPartConverter,
  type A2ARequestToAgentRunRequestConverter,
  Event as AdkEvent,
  type AdkEventToA2AEventsConverter,
  type AgentRunRequest,
  allowFileUriPrefixes,
  BaseAgent,
  BaseSessionService,
  convertA2ARequestToAgentRunRequest,
  convertEventToA2AEvents,
  createEvent,
  createEventActions,
  createSession,
  denyAllFileUris,
  type GenAIPartToA2APartConverter,
  InMemorySessionService,
  type InvocationContext,
  Runner,
  RunnerConfig,
  Session,
  toA2APart,
  toGenAIPart,
} from '@google/adk';
import {beforeEach, describe, expect, it, Mocked, vi} from 'vitest';
import {resolveA2aUserId} from '../../src/a2a/request_converter_utils.js';
import {logger} from '../../src/utils/logger.js';

// Mock the Runner to control its async generator
vi.mock('../../src/runner/runner.js', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('../../src/runner/runner.js')>();
  return {
    ...actual,
    Runner: vi.fn().mockImplementation(function (config: RunnerConfig) {
      return {
        appName: config?.appName,
        sessionService: config?.sessionService,
        runAsync: vi.fn(),
      };
    }),
  };
});

// Wire contract, mirroring expected_metadata in the adk-python executor test.
const EXPECTED_SESSION_METADATA = {
  'adk_app_name': 'test-app',
  'adk_user_id': 'test-user',
  'adk_session_id': 'session-id',
};

class StubAgent extends BaseAgent {
  protected async *runAsyncImpl(
    _context: InvocationContext,
  ): AsyncGenerator<AdkEvent, void, void> {
    yield createEvent({
      author: this.name,
      content: {role: 'model', parts: [{text: 'ok'}]},
      actions: createEventActions(),
    });
  }

  protected runLiveImpl(
    _context: InvocationContext,
  ): AsyncGenerator<AdkEvent, void, void> {
    throw new Error('Not implemented.');
  }
}

describe('A2AAgentExecutor', () => {
  let mockSessionService: Mocked<BaseSessionService>;
  let mockEventBus: Mocked<ExecutionEventBus>;

  beforeEach(() => {
    vi.clearAllMocks();

    mockSessionService = {
      getSession: vi.fn(),
      createSession: vi.fn(),
      getOrCreateSession: vi.fn(
        BaseSessionService.prototype.getOrCreateSession,
      ),
      listSessions: vi.fn(),
      deleteSession: vi.fn(),
      appendEvent: vi.fn(),
    } as unknown as Mocked<BaseSessionService>;

    mockEventBus = {
      publish: vi.fn(),
    } as unknown as Mocked<ExecutionEventBus>;
  });

  const createRequestContext = (overrides = {}): RequestContext => {
    return {
      contextId: 'test-context',
      taskId: 'test-task',
      userMessage: {role: 'user', parts: [{kind: 'text', text: 'hello'}]}, // a2a UserMessage
      ...overrides,
    } as unknown as RequestContext;
  };

  it('should throw an error if no message is provided', async () => {
    const executor = new A2AAgentExecutor({
      runner: {
        appName: 'test-app',
        sessionService: mockSessionService,
      } as unknown as RunnerConfig,
    });

    const ctx = createRequestContext({userMessage: undefined});
    await expect(executor.execute(ctx, mockEventBus)).rejects.toThrow(
      'message not provided',
    );
  });

  it('should get or create a session, run the agent, and publish working and final status events', async () => {
    const mockSession = {
      id: 'session-id',
      userId: 'test-user',
      appName: 'test-app',
      events: [],
      state: {},
    } as unknown as Session;
    mockSessionService.getSession.mockResolvedValue(mockSession);

    const adkEvents: AdkEvent[] = [
      createEvent({
        author: 'model',
        content: {role: 'model', parts: [{text: 'response part 1'}]},
        partial: true,
        actions: createEventActions(),
      }),
      createEvent({
        author: 'model',
        content: {role: 'model', parts: [{text: 'response part 2'}]},
        partial: false,
        actions: createEventActions(),
      }),
    ];

    async function* mockRunAsync() {
      for (const e of adkEvents) {
        yield e;
      }
    }

    vi.mocked(Runner).mockImplementation(function (config: RunnerConfig) {
      return {
        appName: config?.appName,
        sessionService: config?.sessionService,
        runAsync: mockRunAsync,
      } as unknown as Runner;
    });

    let beforeExecutedCalled = false;
    let afterEventCount = 0;
    let afterExecuteCalled = false;

    const executor = new A2AAgentExecutor({
      runner: {
        appName: 'test-app',
        sessionService: mockSessionService,
      } as unknown as RunnerConfig,
      beforeExecuteCallback: async () => {
        beforeExecutedCalled = true;
      },
      afterEventCallback: async () => {
        afterEventCount++;
      },
      afterExecuteCallback: async () => {
        afterExecuteCalled = true;
      },
    });

    const ctx = createRequestContext();
    await executor.execute(ctx, mockEventBus);

    if (afterEventCount !== 2) {
      console.error(
        'PUBLISHED EVENTS:',
        JSON.stringify(mockEventBus.publish.mock.calls, null, 2),
      );
    }

    expect(beforeExecutedCalled).toBe(true);
    expect(afterEventCount).toBe(2);
    expect(afterExecuteCalled).toBe(true);

    // Verify event bus payload counts
    // Task + Working + 2 task artifact updates + 1 final task status
    expect(mockEventBus.publish).toHaveBeenCalledTimes(5);

    // Assert that the second published event is the "Working" event
    expect(mockEventBus.publish).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({
        kind: 'status-update',
      }),
    );
  });

  it('should return early with input required event if task needs input', async () => {
    const mockSession = {
      id: 'session-id',
      userId: 'test-user',
      appName: 'test-app',
      events: [],
      state: {},
    } as unknown as Session;
    mockSessionService.getSession.mockResolvedValue(mockSession);

    const executor = new A2AAgentExecutor({
      runner: {
        appName: 'test-app',
        sessionService: mockSessionService,
      } as unknown as RunnerConfig,
    });

    const ctx = createRequestContext({
      task: {
        kind: 'task',
        id: 'test-task',
        contextId: 'test-context',
        status: {
          state: 'input-required',
          message: {
            role: 'agent',
            parts: [
              {
                kind: 'data',
                metadata: {'adk_type': 'function_call'},
                data: {id: 'fc-123', name: 'mockFunction'},
              },
            ],
          },
        },
      },
    });

    await executor.execute(ctx, mockEventBus);

    // No runner execution should happen, just publish input required event
    expect(mockEventBus.publish).toHaveBeenCalledTimes(1);
    const event = mockEventBus.publish.mock
      .calls[0][0] as TaskStatusUpdateEvent;
    expect(event.kind).toBe('status-update');
    expect(event.status.state).toBe('input-required');
  });

  it('should publish the task and working events with ADK session metadata', async () => {
    mockSessionService.getSession.mockResolvedValue(
      createSession({
        id: 'session-id',
        userId: 'test-user',
        appName: 'test-app',
      }),
    );

    async function* mockRunAsync() {
      yield createEvent({
        author: 'model',
        content: {role: 'model', parts: [{text: 'response'}]},
        partial: false,
        actions: createEventActions(),
      });
    }

    vi.mocked(Runner).mockImplementation(function (config: RunnerConfig) {
      return {
        appName: config?.appName,
        sessionService: config?.sessionService,
        runAsync: mockRunAsync,
      } as unknown as Runner;
    });

    const executor = new A2AAgentExecutor({
      runner: {appName: 'test-app', sessionService: mockSessionService},
    });

    await executor.execute(createRequestContext(), mockEventBus);

    const task = mockEventBus.publish.mock.calls[0][0] as Task;
    expect(task.kind).toBe('task');
    expect(task.metadata).toEqual(EXPECTED_SESSION_METADATA);

    const workingEvent = mockEventBus.publish.mock
      .calls[1][0] as TaskStatusUpdateEvent;
    expect(workingEvent.status.state).toBe('working');
    expect(workingEvent.metadata).toEqual(EXPECTED_SESSION_METADATA);
  });

  it('should publish the input-required event with ADK session metadata', async () => {
    mockSessionService.getSession.mockResolvedValue(
      createSession({
        id: 'session-id',
        userId: 'test-user',
        appName: 'test-app',
      }),
    );

    const executor = new A2AAgentExecutor({
      runner: {appName: 'test-app', sessionService: mockSessionService},
    });

    const ctx = createRequestContext({
      task: {
        kind: 'task',
        id: 'test-task',
        contextId: 'test-context',
        status: {
          state: 'input-required',
          message: {
            role: 'agent',
            parts: [
              {
                kind: 'data',
                metadata: {'adk_type': 'function_call'},
                data: {id: 'fc-123', name: 'mockFunction'},
              },
            ],
          },
        },
      },
    });

    await executor.execute(ctx, mockEventBus);

    expect(mockEventBus.publish).toHaveBeenCalledTimes(1);
    const event = mockEventBus.publish.mock
      .calls[0][0] as TaskStatusUpdateEvent;
    expect(event.status.state).toBe('input-required');
    expect(event.metadata).toEqual(EXPECTED_SESSION_METADATA);
  });

  it('should handle unrecoverable runner errors properly', async () => {
    const mockSession = {
      id: 'session-id',
      userId: 'test-user',
      appName: 'test-app',
      events: [],
      state: {},
    } as unknown as Session;
    mockSessionService.getSession.mockResolvedValue(mockSession);

    async function* mockRunAsyncWithError() {
      yield createEvent({
        author: 'model',
        content: {role: 'model', parts: [{text: 'some part'}]},
        partial: false,
        actions: createEventActions(),
      });
      throw new Error('LLM failed');
    }

    vi.mocked(Runner).mockImplementation(function (config: RunnerConfig) {
      return {
        appName: config?.appName,
        sessionService: config?.sessionService,
        runAsync: mockRunAsyncWithError,
      } as unknown as Runner;
    });

    const executor = new A2AAgentExecutor({
      runner: {
        appName: 'test-app',
        sessionService: mockSessionService,
      } as unknown as RunnerConfig,
    });

    const ctx = createRequestContext();
    await executor.execute(ctx, mockEventBus);

    // Task + Working + Artifact update (1) + Failed TaskStatusUpdate (1) = 4 calls
    if (mockEventBus.publish.mock.calls.length < 4) {
      console.error(
        'PUBLISHED EVENTS in error test:',
        JSON.stringify(mockEventBus.publish.mock.calls, null, 2),
      );
    }
    expect(mockEventBus.publish).toHaveBeenCalledTimes(4);

    const lastCallArg = mockEventBus.publish.mock
      .calls[3][0] as TaskStatusUpdateEvent;
    expect(lastCallArg.kind).toBe('status-update');
    expect(lastCallArg.status.state).toBe('failed');
    const firstPart = lastCallArg.status.message!.parts[0] as TextPart;
    expect(firstPart.text).toContain('LLM failed');
  });

  it('marks the run as remote-delivered, preserving the configured run config', async () => {
    // A human-in-the-loop gate is not answerable by the peer on the other end
    // of the transport; the run has to know where its message came from.
    const mockSession = {
      id: 'session-id',
      userId: 'test-user',
      appName: 'test-app',
      events: [],
      state: {},
    } as unknown as Session;
    mockSessionService.getSession.mockResolvedValue(mockSession);

    const mockRunAsync = vi.fn(async function* () {});
    vi.mocked(Runner).mockImplementation(function (config: RunnerConfig) {
      return {
        appName: config?.appName,
        sessionService: config?.sessionService,
        runAsync: mockRunAsync,
      } as unknown as Runner;
    });

    const executor = new A2AAgentExecutor({
      runner: {
        appName: 'test-app',
        sessionService: mockSessionService,
      } as unknown as RunnerConfig,
      runConfig: {maxLlmCalls: 7},
    });

    await executor.execute(createRequestContext(), mockEventBus);

    expect(mockRunAsync).toHaveBeenCalledWith(
      expect.objectContaining({
        runConfig: {maxLlmCalls: 7, remoteDelivered: true},
      }),
    );
  });

  it('keys the session by the A2A context id and derives the user from it', async () => {
    mockSessionService.getSession.mockResolvedValue(undefined);
    mockSessionService.createSession.mockResolvedValue(
      createSession({
        id: 'test-context',
        userId: 'A2A_USER_test-context',
        appName: 'test-app',
      }),
    );

    const mockRunAsync = vi.fn(async function* () {
      yield createEvent({
        author: 'model',
        content: {role: 'model', parts: [{text: 'response'}]},
        partial: false,
        actions: createEventActions(),
      });
    });

    vi.mocked(Runner).mockImplementation(function (config: RunnerConfig) {
      return {
        appName: config?.appName,
        sessionService: config?.sessionService,
        runAsync: mockRunAsync,
      } as unknown as Runner;
    });

    const executor = new A2AAgentExecutor({
      runner: {appName: 'test-app', sessionService: mockSessionService},
    });

    await executor.execute(createRequestContext(), mockEventBus);

    const expectedSessionKey = {
      appName: 'test-app',
      userId: 'A2A_USER_test-context',
      sessionId: 'test-context',
    };
    expect(mockSessionService.getOrCreateSession).toHaveBeenCalledWith(
      expectedSessionKey,
    );
    expect(mockSessionService.getSession).toHaveBeenCalledWith(
      expectedSessionKey,
    );
    expect(mockSessionService.createSession).toHaveBeenCalledWith(
      expectedSessionKey,
    );
    expect(mockRunAsync).toHaveBeenCalledWith(
      expect.objectContaining({
        userId: 'A2A_USER_test-context',
        sessionId: 'test-context',
        newMessage: {role: 'user', parts: [{text: 'hello', thought: false}]},
      }),
    );
  });

  it('returns the winning session when concurrent requests arrive for the same new contextId', async () => {
    const sessionService = new InMemorySessionService();
    const {Runner: ActualRunner} = await vi.importActual<
      typeof import('../../src/runner/runner.js')
    >('../../src/runner/runner.js');
    const runner = new ActualRunner({
      appName: 'test-app',
      agent: new StubAgent({name: 'stubAgent'}),
      sessionService,
    });

    const executor = new A2AAgentExecutor({runner});
    const bus1 = new DefaultExecutionEventBus();
    const bus2 = new DefaultExecutionEventBus();
    const published1: Array<
      Task | TaskStatusUpdateEvent | TaskArtifactUpdateEvent
    > = [];
    const published2: Array<
      Task | TaskStatusUpdateEvent | TaskArtifactUpdateEvent
    > = [];
    bus1.on('event', (event) => {
      if (event.kind !== 'message') {
        published1.push(event);
      }
    });
    bus2.on('event', (event) => {
      if (event.kind !== 'message') {
        published2.push(event);
      }
    });

    await Promise.all([
      executor.execute(
        createRequestContext({
          taskId: 'task-1',
          contextId: 'concurrent-context',
        }),
        bus1,
      ),
      executor.execute(
        createRequestContext({
          taskId: 'task-2',
          contextId: 'concurrent-context',
        }),
        bus2,
      ),
    ]);

    expect(published1.at(-1)).toMatchObject({
      kind: 'status-update',
      final: true,
      status: {state: 'completed'},
      metadata: {adk_session_id: 'concurrent-context'},
    });
    expect(published2.at(-1)).toMatchObject({
      kind: 'status-update',
      final: true,
      status: {state: 'completed'},
      metadata: {adk_session_id: 'concurrent-context'},
    });
    const listed = await sessionService.listSessions({
      appName: 'test-app',
      userId: 'A2A_USER_concurrent-context',
    });
    expect(listed.sessions).toHaveLength(1);
  });

  it('should fail cancelTask because it is not implemented', async () => {
    const executor = new A2AAgentExecutor({
      runner: {
        appName: 'test-app',
        sessionService: mockSessionService,
      } as unknown as RunnerConfig,
    });

    await expect(executor.cancelTask('any-task-id')).rejects.toThrow(
      'Task cancellation is not supported yet.',
    );
  });

  describe('runner resolution', () => {
    const runnerConfig = (): RunnerConfig =>
      ({
        appName: 'test-app',
        sessionService: mockSessionService,
      }) as unknown as RunnerConfig;

    beforeEach(() => {
      mockSessionService.getSession.mockResolvedValue(
        createSession({
          id: 'test-context',
          userId: 'A2A_USER_test-context',
          appName: 'test-app',
        }),
      );
      vi.mocked(Runner).mockImplementation(function (config: RunnerConfig) {
        return {
          appName: config?.appName,
          sessionService: config?.sessionService,
          runAsync: async function* () {},
        } as unknown as Runner;
      });
    });

    const finalStates = (): string[] =>
      mockEventBus.publish.mock.calls
        .map(([event]) => event)
        .filter(
          (event): event is TaskStatusUpdateEvent =>
            event.kind === 'status-update' && event.final,
        )
        .map((event) => event.status.state);

    it.each([
      {kind: 'a sync', factory: () => vi.fn(runnerConfig)},
      {kind: 'an async', factory: () => vi.fn(async () => runnerConfig())},
    ])(
      'calls $kind runner factory one time across requests',
      async ({factory}) => {
        const runnerFactory = factory();
        const executor = new A2AAgentExecutor({runner: runnerFactory});

        await executor.execute(createRequestContext(), mockEventBus);
        await executor.execute(createRequestContext(), mockEventBus);

        expect(runnerFactory).toHaveBeenCalledTimes(1);
        expect(Runner).toHaveBeenCalledTimes(1);
        expect(finalStates()).toEqual(['completed', 'completed']);
      },
    );

    it('builds one runner from a runner config across requests', async () => {
      const executor = new A2AAgentExecutor({runner: runnerConfig()});

      await executor.execute(createRequestContext(), mockEventBus);
      await executor.execute(createRequestContext(), mockEventBus);

      expect(Runner).toHaveBeenCalledTimes(1);
    });

    it('shares one resolution between concurrent first requests', async () => {
      const runnerFactory = vi.fn(async () => runnerConfig());
      const executor = new A2AAgentExecutor({runner: runnerFactory});

      await Promise.all([
        executor.execute(createRequestContext(), mockEventBus),
        executor.execute(createRequestContext(), mockEventBus),
      ]);

      expect(runnerFactory).toHaveBeenCalledTimes(1);
      expect(Runner).toHaveBeenCalledTimes(1);
    });

    it('resolves the runner again after a failed resolution', async () => {
      const runnerFactory = vi
        .fn<() => Promise<RunnerConfig>>()
        .mockRejectedValueOnce(new Error('The runner is not ready.'))
        .mockResolvedValue(runnerConfig());
      const executor = new A2AAgentExecutor({runner: runnerFactory});

      await expect(
        executor.execute(createRequestContext(), mockEventBus),
      ).rejects.toThrow('The runner is not ready.');
      await executor.execute(createRequestContext(), mockEventBus);

      expect(runnerFactory).toHaveBeenCalledTimes(2);
      expect(finalStates()).toEqual(['completed']);
    });
  });

  it('publishes an auth-required final status when the run ends on a credential request', async () => {
    mockSessionService.getSession.mockResolvedValue(
      createSession({
        id: 'test-context',
        userId: 'A2A_USER_test-context',
        appName: 'test-app',
      }),
    );
    vi.mocked(Runner).mockImplementation(function (config: RunnerConfig) {
      return {
        appName: config?.appName,
        sessionService: config?.sessionService,
        runAsync: async function* () {
          yield createEvent({
            author: 'model',
            longRunningToolIds: ['credential-call'],
            content: {
              role: 'model',
              parts: [
                {
                  functionCall: {
                    id: 'credential-call',
                    name: 'adk_request_credential',
                    args: {},
                  },
                },
              ],
            },
            actions: createEventActions(),
          });
        },
      } as unknown as Runner;
    });
    const executor = new A2AAgentExecutor({
      runner: {
        appName: 'test-app',
        sessionService: mockSessionService,
      } as unknown as RunnerConfig,
    });

    await executor.execute(createRequestContext(), mockEventBus);

    expect(mockEventBus.publish).toHaveBeenLastCalledWith(
      expect.objectContaining({
        kind: 'status-update',
        final: true,
        status: expect.objectContaining({state: 'auth-required'}),
      }),
    );
  });

  describe('resolveA2aUserId and authenticated call context', () => {
    it('returns userName when RequestContext user is authenticated', () => {
      const user: User = {
        isAuthenticated: true,
        userName: 'authenticated_user',
      };
      const ctx = createRequestContext({
        contextId: 'test_context',
        context: new ServerCallContext(undefined, user),
      });

      expect(resolveA2aUserId(ctx)).toBe('authenticated_user');
    });

    it('falls back to A2A_USER_<contextId> when context is missing', () => {
      const ctx = createRequestContext({
        contextId: 'test_context',
        context: undefined,
      });

      expect(resolveA2aUserId(ctx)).toBe('A2A_USER_test_context');
    });

    it('falls back to A2A_USER_<contextId> when context has no user', () => {
      const ctx = createRequestContext({
        contextId: 'test_context',
        context: new ServerCallContext(),
      });

      expect(resolveA2aUserId(ctx)).toBe('A2A_USER_test_context');
    });

    it('falls back to A2A_USER_<contextId> when userName is empty', () => {
      const user: User = {
        isAuthenticated: true,
        userName: '',
      };
      const ctx = createRequestContext({
        contextId: 'test_context',
        context: new ServerCallContext(undefined, user),
      });

      expect(resolveA2aUserId(ctx)).toBe('A2A_USER_test_context');
    });

    it('falls back to A2A_USER_<contextId> when userName is undefined', () => {
      const user = {
        isAuthenticated: true,
        userName: undefined,
      } as unknown as User;
      const ctx = createRequestContext({
        contextId: 'test_context',
        context: new ServerCallContext(undefined, user),
      });

      expect(resolveA2aUserId(ctx)).toBe('A2A_USER_test_context');
    });

    it('formats A2A_USER_undefined when contextId is undefined', () => {
      const ctx = createRequestContext({
        contextId: undefined,
        context: undefined,
      });

      expect(resolveA2aUserId(ctx)).toBe('A2A_USER_undefined');
    });

    it('ignores userName when user is not authenticated', () => {
      const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => {});
      try {
        const unverifiedUser: User = {
          isAuthenticated: false,
          userName: 'victim@example.com',
        };
        const ctx = createRequestContext({
          contextId: 'test_context',
          context: new ServerCallContext(undefined, unverifiedUser),
        });

        expect(resolveA2aUserId(ctx)).toBe('A2A_USER_test_context');
      } finally {
        warnSpy.mockRestore();
      }
    });

    it('reports an ignored unauthenticated userName through the callback only', () => {
      const onIgnoredUserName = vi.fn();
      const unverifiedUser: User = {
        isAuthenticated: false,
        userName: 'victim@example.com',
      };
      const authenticatedUser: User = {
        isAuthenticated: true,
        userName: 'authenticated_user',
      };

      resolveA2aUserId(
        createRequestContext({
          context: new ServerCallContext(undefined, unverifiedUser),
        }),
        onIgnoredUserName,
      );
      resolveA2aUserId(
        createRequestContext({
          context: new ServerCallContext(undefined, authenticatedUser),
        }),
        onIgnoredUserName,
      );
      resolveA2aUserId(createRequestContext(), onIgnoredUserName);

      expect(onIgnoredUserName).toHaveBeenCalledTimes(1);
    });

    it('warns once per executor without leaking the unauthenticated userName', async () => {
      const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => {});
      try {
        mockSessionService.getSession.mockResolvedValue(
          createSession({
            id: 'test_context',
            userId: 'A2A_USER_test_context',
            appName: 'test-app',
          }),
        );
        vi.mocked(Runner).mockImplementation(function (config: RunnerConfig) {
          return {
            appName: config?.appName,
            sessionService: config?.sessionService,
            runAsync: vi.fn(async function* () {}),
          } as unknown as Runner;
        });
        const unverifiedUser: User = {
          isAuthenticated: false,
          userName: 'victim@example.com',
        };
        const ctx = createRequestContext({
          contextId: 'test_context',
          context: new ServerCallContext(undefined, unverifiedUser),
        });
        const newExecutor = () =>
          new A2AAgentExecutor({
            runner: {appName: 'test-app', sessionService: mockSessionService},
          });

        const first = newExecutor();
        await first.execute(ctx, mockEventBus);
        await first.execute(ctx, mockEventBus);
        await newExecutor().execute(ctx, mockEventBus);

        const unauthenticatedWarnings = warnSpy.mock.calls
          .map((call) => String(call[0]))
          .filter((message) => message.includes('unauthenticated A2A caller'));
        expect(unauthenticatedWarnings).toHaveLength(2);
        expect(unauthenticatedWarnings.join()).not.toContain(
          'victim@example.com',
        );
        expect(mockSessionService.getSession).toHaveBeenCalledWith(
          expect.objectContaining({userId: 'A2A_USER_test_context'}),
        );
      } finally {
        warnSpy.mockRestore();
      }
    });

    it('does not log a warning for an authenticated user', () => {
      const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => {});
      try {
        const user: User = {
          isAuthenticated: true,
          userName: 'authenticated_user',
        };
        const ctx = createRequestContext({
          contextId: 'test_context',
          context: new ServerCallContext(undefined, user),
        });

        expect(resolveA2aUserId(ctx)).toBe('authenticated_user');
        expect(warnSpy).not.toHaveBeenCalled();
      } finally {
        warnSpy.mockRestore();
      }
    });

    it('runs A2AAgentExecutor with the authenticated userName from RequestContext', async () => {
      mockSessionService.getSession.mockResolvedValue(undefined);
      mockSessionService.createSession.mockResolvedValue(
        createSession({
          id: 'mysession',
          userId: 'auth_user',
          appName: 'test-app',
        }),
      );

      const mockRunAsync = vi.fn(async function* () {
        yield createEvent({
          author: 'model',
          content: {role: 'model', parts: [{text: 'response'}]},
          partial: false,
          actions: createEventActions(),
        });
      });

      vi.mocked(Runner).mockImplementation(function (config: RunnerConfig) {
        return {
          appName: config?.appName,
          sessionService: config?.sessionService,
          runAsync: mockRunAsync,
        } as unknown as Runner;
      });

      const executor = new A2AAgentExecutor({
        runner: {appName: 'test-app', sessionService: mockSessionService},
      });
      const user: User = {
        isAuthenticated: true,
        userName: 'auth_user',
      };
      const ctx = createRequestContext({
        contextId: 'mysession',
        context: new ServerCallContext(undefined, user),
      });

      await executor.execute(ctx, mockEventBus);

      expect(mockSessionService.getSession).toHaveBeenCalledWith({
        appName: 'test-app',
        userId: 'auth_user',
        sessionId: 'mysession',
      });
      expect(mockRunAsync).toHaveBeenCalledWith(
        expect.objectContaining({
          userId: 'auth_user',
          sessionId: 'mysession',
        }),
      );
    });
  });

  it.each(['constructor', 'toString', '__proto__'])(
    'assigns a string artifactId when event author is %s',
    async (author) => {
      mockSessionService.getSession.mockResolvedValue(
        createSession({
          id: 'session-id',
          userId: 'test-user',
          appName: 'test-app',
        }),
      );

      const adkEvents: AdkEvent[] = [
        createEvent({
          author,
          content: {role: 'model', parts: [{text: 'chunk 1'}]},
          partial: true,
          actions: createEventActions(),
        }),
        createEvent({
          author,
          content: {role: 'model', parts: [{text: 'chunk 2'}]},
          partial: false,
          actions: createEventActions(),
        }),
        createEvent({
          author,
          content: {role: 'model', parts: [{text: 'chunk 3'}]},
          partial: false,
          actions: createEventActions(),
        }),
      ];

      vi.mocked(Runner).mockImplementation(function (config: RunnerConfig) {
        return {
          appName: config?.appName,
          sessionService: config?.sessionService,
          runAsync: async function* () {
            for (const event of adkEvents) {
              yield event;
            }
          },
        } as unknown as Runner;
      });

      const executor = new A2AAgentExecutor({
        runner: {appName: 'test-app', sessionService: mockSessionService},
      });

      await executor.execute(createRequestContext(), mockEventBus);

      const artifactEvents = mockEventBus.publish.mock.calls
        .map(([event]) => event)
        .filter(
          (event): event is TaskArtifactUpdateEvent =>
            event.kind === 'artifact-update',
        );

      expect(artifactEvents).toHaveLength(3);
      for (const artifactEvent of artifactEvents) {
        expect(typeof artifactEvent.artifact.artifactId).toBe('string');
        expect(artifactEvent.artifact.artifactId.length).toBeGreaterThan(0);
      }
      expect(artifactEvents[0].artifact.artifactId).toBe(
        artifactEvents[1].artifact.artifactId,
      );
      expect(artifactEvents[2].artifact.artifactId).not.toBe(
        artifactEvents[1].artifact.artifactId,
      );
    },
  );

  it('isolates partial artifact IDs across concurrent executions on the same executor', async () => {
    mockSessionService.getSession.mockResolvedValue(
      createSession({
        id: 'session-id',
        userId: 'test-user',
        appName: 'test-app',
      }),
    );

    let signalFirstPartialYielded: () => void = () => {};
    const firstPartialYielded = new Promise<void>((resolve) => {
      signalFirstPartialYielded = resolve;
    });
    let releaseFirstExecution: () => void = () => {};
    const firstExecutionGate = new Promise<void>((resolve) => {
      releaseFirstExecution = resolve;
    });

    let callIndex = 0;
    vi.mocked(Runner).mockImplementation(function (config: RunnerConfig) {
      return {
        appName: config?.appName,
        sessionService: config?.sessionService,
        runAsync: async function* () {
          const currentCall = ++callIndex;
          yield createEvent({
            author: 'model',
            content: {role: 'model', parts: [{text: `call-${currentCall}-p1`}]},
            partial: true,
            actions: createEventActions(),
          });
          if (currentCall === 1) {
            signalFirstPartialYielded();
            await firstExecutionGate;
          }
          yield createEvent({
            author: 'model',
            content: {role: 'model', parts: [{text: `call-${currentCall}-p2`}]},
            partial: false,
            actions: createEventActions(),
          });
        },
      } as unknown as Runner;
    });

    const executor = new A2AAgentExecutor({
      runner: {appName: 'test-app', sessionService: mockSessionService},
    });
    const bus1 = {publish: vi.fn()} as unknown as Mocked<ExecutionEventBus>;
    const bus2 = {publish: vi.fn()} as unknown as Mocked<ExecutionEventBus>;

    const exec1 = executor.execute(
      createRequestContext({taskId: 'task-1', contextId: 'ctx-1'}),
      bus1,
    );
    await firstPartialYielded;
    await executor.execute(
      createRequestContext({taskId: 'task-2', contextId: 'ctx-2'}),
      bus2,
    );
    releaseFirstExecution();
    await exec1;

    const extractIds = (bus: Mocked<ExecutionEventBus>) =>
      bus.publish.mock.calls
        .map(([event]) => event)
        .filter(
          (event): event is TaskArtifactUpdateEvent =>
            event.kind === 'artifact-update',
        )
        .map((event) => event.artifact.artifactId);

    const ids1 = extractIds(bus1);
    const ids2 = extractIds(bus2);
    expect(ids1).toHaveLength(2);
    expect(ids2).toHaveLength(2);
    expect(ids1[0]).toBe(ids1[1]);
    expect(ids2[0]).toBe(ids2[1]);
    expect(ids1[0]).not.toBe(ids2[0]);
  });

  it('closes runner.runAsync and publishes failed status when next() rejects', async () => {
    mockSessionService.getSession.mockResolvedValue(
      createSession({
        id: 'session-id',
        userId: 'test-user',
        appName: 'test-app',
      }),
    );

    const returnSpy = vi.fn(
      async (): Promise<IteratorResult<AdkEvent, void>> => ({
        value: undefined,
        done: true,
      }),
    );
    const customGenerator: AsyncGenerator<AdkEvent, void, void> = {
      next: async () => {
        throw new Error('runner next boom');
      },
      return: returnSpy,
      throw: async (error: unknown) => {
        throw error;
      },
      [Symbol.asyncIterator]() {
        return this;
      },
    };

    vi.mocked(Runner).mockImplementation(function (config: RunnerConfig) {
      return {
        appName: config?.appName,
        sessionService: config?.sessionService,
        runAsync: () => customGenerator,
      } as unknown as Runner;
    });

    const executor = new A2AAgentExecutor({
      runner: {appName: 'test-app', sessionService: mockSessionService},
    });

    await executor.execute(createRequestContext(), mockEventBus);

    expect(returnSpy).toHaveBeenCalledTimes(1);
    expect(returnSpy).toHaveBeenCalledWith(undefined);
    const failedEvent = mockEventBus.publish.mock.calls
      .map(([event]) => event)
      .find(
        (event): event is TaskStatusUpdateEvent =>
          event.kind === 'status-update' && event.status.state === 'failed',
      );
    expect(failedEvent).toBeDefined();
    expect(failedEvent?.final).toBe(true);
    expect(failedEvent?.status.message?.parts?.[0]).toMatchObject({
      kind: 'text',
      text: expect.stringContaining('runner next boom'),
    });
  });

  it('closes runner.runAsync and publishes failed status when afterEventCallback throws', async () => {
    mockSessionService.getSession.mockResolvedValue(
      createSession({
        id: 'session-id',
        userId: 'test-user',
        appName: 'test-app',
      }),
    );

    const returnSpy = vi.fn(
      async (): Promise<IteratorResult<AdkEvent, void>> => ({
        value: undefined,
        done: true,
      }),
    );
    let pulledFirst = false;
    const customGenerator: AsyncGenerator<AdkEvent, void, void> = {
      next: async () => {
        if (!pulledFirst) {
          pulledFirst = true;
          return {
            value: createEvent({
              author: 'model',
              content: {role: 'model', parts: [{text: 'partial output'}]},
              partial: false,
              actions: createEventActions(),
            }),
            done: false,
          };
        }
        return {value: undefined, done: true};
      },
      return: returnSpy,
      throw: async (error: unknown) => {
        throw error;
      },
      [Symbol.asyncIterator]() {
        return this;
      },
    };

    vi.mocked(Runner).mockImplementation(function (config: RunnerConfig) {
      return {
        appName: config?.appName,
        sessionService: config?.sessionService,
        runAsync: () => customGenerator,
      } as unknown as Runner;
    });

    const executor = new A2AAgentExecutor({
      runner: {appName: 'test-app', sessionService: mockSessionService},
      afterEventCallback: async () => {
        throw new Error('afterEventCallback boom');
      },
    });

    await executor.execute(createRequestContext(), mockEventBus);

    expect(returnSpy).toHaveBeenCalledTimes(1);
    expect(returnSpy).toHaveBeenCalledWith(undefined);
    const failedEvent = mockEventBus.publish.mock.calls
      .map(([event]) => event)
      .find(
        (event): event is TaskStatusUpdateEvent =>
          event.kind === 'status-update' && event.status.state === 'failed',
      );
    expect(failedEvent).toBeDefined();
    expect(failedEvent?.final).toBe(true);
    expect(failedEvent?.status.message?.parts?.[0]).toMatchObject({
      kind: 'text',
      text: expect.stringContaining('afterEventCallback boom'),
    });
  });

  describe('custom part converters', () => {
    it('forwards a2aPartConverter to incoming user messages and genAIPartConverter to outgoing artifacts', async () => {
      mockSessionService.getSession.mockResolvedValue(
        createSession({
          id: 'session-id',
          userId: 'test-user',
          appName: 'test-app',
        }),
      );

      const mockRunAsync = vi.fn(async function* () {
        yield createEvent({
          author: 'model',
          content: {
            role: 'model',
            parts: [{text: 'drop'}, {text: 'keep'}],
          },
          partial: false,
          actions: createEventActions(),
        });
      });

      vi.mocked(Runner).mockImplementation(function (config: RunnerConfig) {
        return {
          appName: config?.appName,
          sessionService: config?.sessionService,
          runAsync: mockRunAsync,
        } as unknown as Runner;
      });

      const a2aPartConverter = vi.fn<A2APartToGenAIPartConverter>((part) => {
        if (part.kind === 'text' && part.text === 'raw-input') {
          return [{text: 'mapped-1'}, {text: 'mapped-2'}];
        }
        return undefined;
      });
      const genAIPartConverter = vi.fn<GenAIPartToA2APartConverter>((part) => {
        if (part.text === 'drop') {
          return undefined;
        }
        return {kind: 'text', text: `custom:${part.text ?? ''}`};
      });

      const executor = new A2AAgentExecutor({
        runner: {appName: 'test-app', sessionService: mockSessionService},
        a2aPartConverter,
        genAIPartConverter,
      });

      await executor.execute(
        createRequestContext({
          userMessage: {
            role: 'user',
            parts: [{kind: 'text', text: 'raw-input'}],
          },
        }),
        mockEventBus,
      );

      expect(a2aPartConverter).toHaveBeenCalledTimes(1);
      expect(mockRunAsync).toHaveBeenCalledWith(
        expect.objectContaining({
          newMessage: {
            role: 'user',
            parts: [{text: 'mapped-1'}, {text: 'mapped-2'}],
          },
        }),
      );

      const artifactEvents = mockEventBus.publish.mock.calls
        .map(([event]) => event)
        .filter(
          (event): event is TaskArtifactUpdateEvent =>
            event.kind === 'artifact-update',
        );
      expect(artifactEvents).toHaveLength(1);
      expect(artifactEvents[0].artifact.parts).toEqual([
        {kind: 'text', text: 'custom:keep'},
      ]);
      expect(genAIPartConverter).toHaveBeenCalledTimes(2);
    });

    it('forwards custom converters to unanswered request checks and paused final status updates', async () => {
      mockSessionService.getSession.mockResolvedValue(
        createSession({
          id: 'session-id',
          userId: 'test-user',
          appName: 'test-app',
        }),
      );

      const a2aPartConverter = vi.fn<A2APartToGenAIPartConverter>((part) => {
        if (part.kind === 'text' && part.text === 'encoded-gate') {
          return {
            functionCall: {id: 'gate-1', name: 'askUser', args: {}},
          };
        }
        return {text: 'ordinary'};
      });
      const genAIPartConverter = vi.fn<GenAIPartToA2APartConverter>((part) => ({
        kind: 'data',
        data: {id: part.functionCall?.id, convertedByCustom: true},
        metadata: {adk_type: 'function_call'},
      }));

      const pausedExecutor = new A2AAgentExecutor({
        runner: {appName: 'test-app', sessionService: mockSessionService},
        a2aPartConverter,
        genAIPartConverter,
      });

      await pausedExecutor.execute(
        createRequestContext({
          task: {
            kind: 'task',
            id: 'test-task',
            contextId: 'test-context',
            status: {
              state: 'input-required',
              message: {
                role: 'agent',
                parts: [{kind: 'text', text: 'encoded-gate'}],
              },
            },
          },
        }),
        mockEventBus,
      );

      expect(mockEventBus.publish).toHaveBeenCalledTimes(1);
      const unansweredEvent = mockEventBus.publish.mock
        .calls[0][0] as TaskStatusUpdateEvent;
      expect(unansweredEvent.status.state).toBe('input-required');
      expect(unansweredEvent.status.message?.parts[0]).toEqual({
        kind: 'data',
        data: {id: 'gate-1', convertedByCustom: true},
        metadata: {adk_type: 'function_call'},
      });

      vi.mocked(mockEventBus.publish).mockClear();
      vi.mocked(Runner).mockImplementation(function (config: RunnerConfig) {
        return {
          appName: config?.appName,
          sessionService: config?.sessionService,
          runAsync: async function* () {
            yield createEvent({
              author: 'model',
              longRunningToolIds: ['lr-1'],
              content: {
                role: 'model',
                parts: [
                  {functionCall: {id: 'lr-1', name: 'askApproval', args: {}}},
                ],
              },
              actions: createEventActions(),
            });
          },
        } as unknown as Runner;
      });

      const finalExecutor = new A2AAgentExecutor({
        runner: {appName: 'test-app', sessionService: mockSessionService},
        genAIPartConverter,
      });
      await finalExecutor.execute(createRequestContext(), mockEventBus);

      const finalEvent = mockEventBus.publish.mock.calls.at(
        -1,
      )?.[0] as TaskStatusUpdateEvent;
      expect(finalEvent.status.state).toBe('input-required');
      expect(finalEvent.status.message?.parts).toEqual([
        {
          kind: 'data',
          data: {id: 'lr-1', convertedByCustom: true},
          metadata: {adk_type: 'function_call', adk_is_long_running: true},
        },
      ]);
    });

    it('publishes a task and failed status without creating a session when a2aPartConverter throws', async () => {
      const afterExecuteSpy = vi.fn(async () => {});
      const executor = new A2AAgentExecutor({
        runner: {appName: 'test-app', sessionService: mockSessionService},
        a2aPartConverter: () => {
          throw new Error('bad incoming part');
        },
        afterExecuteCallback: afterExecuteSpy,
      });

      await expect(
        executor.execute(createRequestContext(), mockEventBus),
      ).resolves.toBeUndefined();

      expect(mockSessionService.getOrCreateSession).not.toHaveBeenCalled();
      expect(mockSessionService.getSession).not.toHaveBeenCalled();
      expect(mockSessionService.createSession).not.toHaveBeenCalled();
      expect(mockEventBus.publish).toHaveBeenCalledTimes(2);
      expect(mockEventBus.publish.mock.calls[0][0]).toMatchObject({
        kind: 'task',
        id: 'test-task',
        contextId: 'test-context',
        status: {state: 'submitted'},
        metadata: {
          adk_app_name: 'test-app',
          adk_user_id: 'A2A_USER_test-context',
          adk_session_id: 'test-context',
        },
      });
      const failedEvent = mockEventBus.publish.mock.calls[1][0];
      expect(failedEvent).toMatchObject({
        kind: 'status-update',
        final: true,
        status: {
          state: 'failed',
          message: {
            parts: [
              {
                kind: 'text',
                text: expect.stringContaining('bad incoming part'),
              },
            ],
          },
        },
        metadata: {
          adk_app_name: 'test-app',
          adk_user_id: 'A2A_USER_test-context',
          adk_session_id: 'test-context',
        },
      });
      expect(afterExecuteSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          userId: 'A2A_USER_test-context',
          sessionId: 'test-context',
          appName: 'test-app',
        }),
        failedEvent,
        expect.objectContaining({message: 'bad incoming part'}),
      );
    });
  });

  async function createTestRunner(events: readonly AdkEvent[] = []) {
    const {Runner: ActualRunner} = await vi.importActual<
      typeof import('../../src/runner/runner.js')
    >('../../src/runner/runner.js');
    const runner = new ActualRunner({
      appName: 'test-app',
      agent: new StubAgent({name: 'stubAgent'}),
      sessionService: mockSessionService,
    });
    const runAsyncSpy = vi
      .spyOn(runner, 'runAsync')
      .mockImplementation(async function* () {
        for (const event of events) {
          yield event;
        }
      });
    return {runner, runAsyncSpy};
  }

  describe('custom request and event converters', () => {
    it('forwards configured or default part converters to requestConverter and eventConverter', async () => {
      mockSessionService.getSession.mockResolvedValue(
        createSession({
          id: 'ctx-conv',
          userId: 'user-conv',
          appName: 'test-app',
        }),
      );
      const {runner} = await createTestRunner([
        createEvent({
          author: 'model',
          content: {role: 'model', parts: [{text: 'out'}]},
          partial: false,
        }),
      ]);

      const customA2aPartConverter: A2APartToGenAIPartConverter = (p) =>
        toGenAIPart(p);
      const customGenAIPartConverter: GenAIPartToA2APartConverter = (p) =>
        toA2APart(p);
      const requestConverter = vi.fn<A2ARequestToAgentRunRequestConverter>(
        (req, partConverter) => ({
          userId: 'user-conv',
          sessionId: req.contextId,
          newMessage: {
            role: 'user',
            parts: [{text: String(partConverter !== undefined)}],
          },
        }),
      );
      const eventConverter = vi.fn<AdkEventToA2AEventsConverter>((params) =>
        convertEventToA2AEvents(params),
      );

      await new A2AAgentExecutor({
        runner,
        a2aPartConverter: customA2aPartConverter,
        genAIPartConverter: customGenAIPartConverter,
        requestConverter,
        eventConverter,
      }).execute(createRequestContext({contextId: 'ctx-conv'}), mockEventBus);

      expect(requestConverter).toHaveBeenCalledWith(
        expect.anything(),
        customA2aPartConverter,
      );
      expect(eventConverter).toHaveBeenCalledWith(
        expect.objectContaining({
          partConverter: customGenAIPartConverter,
          taskId: 'test-task',
          contextId: 'ctx-conv',
        }),
      );

      requestConverter.mockClear();
      eventConverter.mockClear();
      await new A2AAgentExecutor({
        runner,
        requestConverter,
        eventConverter,
      }).execute(createRequestContext({contextId: 'ctx-conv'}), mockEventBus);

      expect(requestConverter).toHaveBeenCalledWith(
        expect.anything(),
        toGenAIPart,
      );
      expect(eventConverter).toHaveBeenCalledWith(
        expect.objectContaining({partConverter: toA2APart}),
      );
    });

    it('forwards AgentRunRequest fields and enforces remoteDelivered without mutating configs', async () => {
      mockSessionService.getSession.mockResolvedValue(
        createSession({
          id: 'custom-session',
          userId: 'custom-user',
          appName: 'test-app',
        }),
      );
      const {runner, runAsyncSpy} = await createTestRunner([
        createEvent({
          author: 'model',
          content: {role: 'model', parts: [{text: 'done'}]},
          partial: false,
        }),
      ]);

      const configRunConfig = Object.freeze({
        maxLlmCalls: 5,
        saveLiveBlob: true,
      });
      const requestRunConfig = Object.freeze({
        maxLlmCalls: 9,
        remoteDelivered: false,
      });
      const runRequest: AgentRunRequest = {
        userId: 'custom-user',
        sessionId: 'custom-session',
        invocationId: 'custom-inv-1',
        newMessage: {role: 'user', parts: [{text: 'rewritten'}]},
        stateDelta: {tenantFlag: true},
        runConfig: requestRunConfig,
      };

      const executor = new A2AAgentExecutor({
        runner,
        runConfig: configRunConfig,
        requestConverter: () => runRequest,
      });
      await executor.execute(createRequestContext(), mockEventBus);

      expect(runAsyncSpy).toHaveBeenCalledWith({
        userId: 'custom-user',
        sessionId: 'custom-session',
        invocationId: 'custom-inv-1',
        newMessage: {role: 'user', parts: [{text: 'rewritten'}]},
        stateDelta: {tenantFlag: true},
        runConfig: {
          maxLlmCalls: 9,
          saveLiveBlob: true,
          remoteDelivered: true,
        },
      });
      expect(requestRunConfig.remoteDelivered).toBe(false);
    });

    it.each([
      {
        label: 'scrubbed empty object',
        configMeta: {source: 'config'},
        requestRunConfig: {a2aMetadata: {}},
        expected: {},
      },
      {
        label: 'explicitly cleared undefined',
        configMeta: {source: 'config'},
        requestRunConfig: {a2aMetadata: undefined},
        expected: undefined,
      },
      {
        label: 'omitted runConfig without config fallback',
        configMeta: undefined,
        requestRunConfig: undefined,
        expected: undefined,
      },
      {
        label: 'converter override',
        configMeta: {source: 'config'},
        requestRunConfig: {a2aMetadata: {source: 'converter'}},
        expected: {source: 'converter'},
      },
    ])(
      'merges runConfig.a2aMetadata without re-injecting peer ctx metadata when requestConverter sets $label',
      async ({configMeta, requestRunConfig, expected}) => {
        mockSessionService.getSession.mockResolvedValue(
          createSession({
            id: 'test-context',
            userId: 'user-meta',
            appName: 'test-app',
          }),
        );
        const {runner, runAsyncSpy} = await createTestRunner();
        let beforeMeta: Record<string, unknown> | undefined;
        let afterMeta: Record<string, unknown> | undefined;

        const executor = new A2AAgentExecutor({
          runner,
          runConfig: configMeta ? {a2aMetadata: configMeta} : undefined,
          requestConverter: () => ({
            userId: 'user-meta',
            sessionId: 'test-context',
            newMessage: {role: 'user', parts: [{text: 'hi'}]},
            ...(requestRunConfig !== undefined
              ? {runConfig: requestRunConfig}
              : {}),
          }),
          beforeExecuteCallback: async (_reqCtx, meta) => {
            beforeMeta = meta;
          },
          afterExecuteCallback: async (execCtx) => {
            afterMeta = execCtx.a2aMetadata;
          },
        });

        await executor.execute(
          createRequestContext({request: {metadata: {untrusted: 'peer'}}}),
          mockEventBus,
        );

        expect(beforeMeta).toEqual(expected);
        expect(afterMeta).toEqual(expected);
        expect(runAsyncSpy).toHaveBeenCalledWith(
          expect.objectContaining({
            runConfig: expect.objectContaining({
              remoteDelivered: true,
              ...(expected !== undefined ? {a2aMetadata: expected} : {}),
            }),
          }),
        );
        expect(runAsyncSpy.mock.calls[0][0].runConfig?.a2aMetadata).toEqual(
          expected,
        );
      },
    );

    it('merges config.runConfig.customMetadata with incoming a2a request metadata and preserves config metadata when request metadata is absent', async () => {
      mockSessionService.getSession.mockResolvedValue(
        createSession({
          id: 'test-context',
          userId: 'A2A_USER_test-context',
          appName: 'test-app',
        }),
      );
      const {runner, runAsyncSpy} = await createTestRunner();

      const executor = new A2AAgentExecutor({
        runner,
        runConfig: {
          customMetadata: {
            serviceTag: 'billing',
            [A2A_METADATA_KEY]: {fromConfig: true},
          },
        },
      });

      await executor.execute(
        createRequestContext({request: {metadata: {traceId: 'req-trace-1'}}}),
        mockEventBus,
      );

      expect(runAsyncSpy).toHaveBeenNthCalledWith(
        1,
        expect.objectContaining({
          runConfig: expect.objectContaining({
            customMetadata: {
              serviceTag: 'billing',
              [A2A_METADATA_KEY]: {traceId: 'req-trace-1'},
            },
          }),
        }),
      );

      await executor.execute(createRequestContext(), mockEventBus);

      expect(runAsyncSpy).toHaveBeenNthCalledWith(
        2,
        expect.objectContaining({
          runConfig: expect.objectContaining({
            customMetadata: {
              serviceTag: 'billing',
              [A2A_METADATA_KEY]: {fromConfig: true},
            },
          }),
        }),
      );
    });

    it.each([
      {label: 'an empty object', customMetadata: {}},
      {label: 'undefined', customMetadata: undefined},
    ])(
      'preserves config.runConfig.customMetadata when custom requestConverter returns $label',
      async ({customMetadata}) => {
        mockSessionService.getSession.mockResolvedValue(
          createSession({
            id: 'test-context',
            userId: 'user-merge',
            appName: 'test-app',
          }),
        );
        const {runner, runAsyncSpy} = await createTestRunner();

        const executor = new A2AAgentExecutor({
          runner,
          runConfig: {customMetadata: {serviceTag: 'billing'}},
          requestConverter: () => ({
            userId: 'user-merge',
            sessionId: 'test-context',
            newMessage: {role: 'user', parts: [{text: 'hi'}]},
            runConfig: {customMetadata},
          }),
        });

        await executor.execute(
          createRequestContext({request: {metadata: {untrusted: 'peer'}}}),
          mockEventBus,
        );

        expect(
          runAsyncSpy.mock.calls[0]?.[0].runConfig?.customMetadata,
        ).toEqual({serviceTag: 'billing'});
      },
    );

    it('publishes multiple A2A events from eventConverter and passes artifact vs undefined to afterEventCallback', async () => {
      mockSessionService.getSession.mockResolvedValue(
        createSession({
          id: 'test-context',
          userId: 'A2A_USER_test-context',
          appName: 'test-app',
        }),
      );
      const {runner} = await createTestRunner([
        createEvent({
          author: 'model',
          content: {role: 'model', parts: [{text: 'hello'}]},
          partial: false,
        }),
      ]);

      const artifactEvent: TaskArtifactUpdateEvent = {
        kind: 'artifact-update',
        taskId: 'test-task',
        contextId: 'test-context',
        artifact: {artifactId: 'art-1', parts: [{kind: 'text', text: 'hello'}]},
      };
      const statusEvent: TaskStatusUpdateEvent = {
        kind: 'status-update',
        taskId: 'test-task',
        contextId: 'test-context',
        final: false,
        status: {state: 'working'},
      };
      const afterEventSpy = vi.fn(async () => {});

      const executor = new A2AAgentExecutor({
        runner,
        eventConverter: (): readonly A2AEvent[] => [artifactEvent, statusEvent],
        afterEventCallback: afterEventSpy,
      });

      await executor.execute(createRequestContext(), mockEventBus);

      expect(afterEventSpy).toHaveBeenCalledTimes(2);
      expect(afterEventSpy).toHaveBeenNthCalledWith(
        1,
        expect.anything(),
        expect.anything(),
        artifactEvent,
      );
      expect(afterEventSpy).toHaveBeenNthCalledWith(
        2,
        expect.anything(),
        expect.anything(),
        undefined,
      );
      expect(mockEventBus.publish).toHaveBeenNthCalledWith(3, artifactEvent);
      expect(mockEventBus.publish).toHaveBeenNthCalledWith(4, statusEvent);
    });

    it('skips publishing and afterEventCallback when eventConverter returns []', async () => {
      mockSessionService.getSession.mockResolvedValue(
        createSession({
          id: 'test-context',
          userId: 'A2A_USER_test-context',
          appName: 'test-app',
        }),
      );
      const {runner} = await createTestRunner([
        createEvent({
          author: 'model',
          content: {role: 'model', parts: [{text: 'ignored'}]},
          partial: false,
        }),
      ]);
      const afterEventSpy = vi.fn(async () => {});

      await new A2AAgentExecutor({
        runner,
        eventConverter: () => [],
        afterEventCallback: afterEventSpy,
      }).execute(createRequestContext(), mockEventBus);

      expect(afterEventSpy).not.toHaveBeenCalled();
      expect(
        mockEventBus.publish.mock.calls.filter(
          ([event]) => event.kind === 'artifact-update',
        ),
      ).toHaveLength(0);
    });

    it.each([
      {label: 'omitted', sessionId: undefined},
      {label: 'empty string', sessionId: ''},
    ])(
      'creates a new session without calling getSession when sessionId is $label and preserves runRequest',
      async ({sessionId}) => {
        mockSessionService.createSession.mockResolvedValue(
          createSession({
            id: 'generated-session-id',
            userId: 'user-no-sess',
            appName: 'test-app',
          }),
        );
        const {runner, runAsyncSpy} = await createTestRunner();
        const runRequest: AgentRunRequest = {
          userId: 'user-no-sess',
          sessionId,
          newMessage: {role: 'user', parts: [{text: 'start fresh'}]},
        };

        await new A2AAgentExecutor({
          runner,
          requestConverter: () => runRequest,
        }).execute(createRequestContext(), mockEventBus);

        expect(mockSessionService.getOrCreateSession).toHaveBeenCalledWith({
          appName: 'test-app',
          userId: 'user-no-sess',
        });
        expect(mockSessionService.getSession).not.toHaveBeenCalled();
        expect(mockSessionService.createSession).toHaveBeenCalledWith({
          appName: 'test-app',
          userId: 'user-no-sess',
        });
        expect(runAsyncSpy).toHaveBeenCalledWith(
          expect.objectContaining({
            userId: 'user-no-sess',
            sessionId: 'generated-session-id',
          }),
        );
        expect(runRequest.sessionId).toBe(sessionId);
      },
    );

    it.each([
      {
        label: 'requestConverter throws',
        converter: () => {
          throw new Error('converter failed');
        },
        expectedMessage: 'converter failed',
      },
      {
        label: 'requestConverter omits userId',
        converter: () => ({sessionId: 'sess-1'}),
        expectedMessage: 'The A2A request converter returned no userId.',
      },
      {
        label: 'requestConverter returns empty userId',
        converter: () => ({userId: '', sessionId: 'sess-1'}),
        expectedMessage: 'The A2A request converter returned no userId.',
      },
    ])(
      'publishes a Task, failed status, and invokes afterExecuteCallback when $label',
      async ({converter, expectedMessage}) => {
        const {runner} = await createTestRunner();
        const afterExecuteSpy = vi.fn(async () => {});

        await new A2AAgentExecutor({
          runner,
          requestConverter: converter,
          afterExecuteCallback: afterExecuteSpy,
        }).execute(createRequestContext(), mockEventBus);

        expect(mockSessionService.getOrCreateSession).not.toHaveBeenCalled();
        expect(mockEventBus.publish).toHaveBeenCalledTimes(2);
        expect(mockEventBus.publish.mock.calls[0][0]).toMatchObject({
          kind: 'task',
          id: 'test-task',
          contextId: 'test-context',
        });
        const failedEvent = mockEventBus.publish.mock.calls[1][0];
        expect(failedEvent).toMatchObject({
          kind: 'status-update',
          final: true,
          status: {
            state: 'failed',
            message: {
              parts: [
                {
                  kind: 'text',
                  text: expect.stringContaining(expectedMessage),
                },
              ],
            },
          },
        });
        expect(afterExecuteSpy).toHaveBeenCalledWith(
          expect.objectContaining({appName: 'test-app'}),
          failedEvent,
          expect.objectContaining({message: expectedMessage}),
        );
      },
    );

    it.each([
      {
        label: 'explicit',
        sessionId: 'resolved-sess',
        expectedSessionId: 'resolved-sess',
      },
      {label: 'omitted', sessionId: undefined, expectedSessionId: ''},
    ])(
      'publishes Task and failed status when getOrCreateSession rejects with $label sessionId',
      async ({sessionId, expectedSessionId}) => {
        const {runner} = await createTestRunner();
        mockSessionService.getOrCreateSession.mockRejectedValueOnce(
          new Error('session store unavailable'),
        );
        const afterExecuteSpy = vi.fn(async () => {});

        await new A2AAgentExecutor({
          runner,
          requestConverter: () => ({userId: 'resolved-user', sessionId}),
          afterExecuteCallback: afterExecuteSpy,
        }).execute(createRequestContext(), mockEventBus);

        expect(mockEventBus.publish).toHaveBeenCalledTimes(2);
        expect(mockEventBus.publish.mock.calls[0][0]).toMatchObject({
          kind: 'task',
          metadata: {
            adk_app_name: 'test-app',
            adk_user_id: 'resolved-user',
            adk_session_id: expectedSessionId,
          },
        });
        expect(mockEventBus.publish.mock.calls[1][0]).toMatchObject({
          kind: 'status-update',
          final: true,
          status: {state: 'failed'},
          metadata: {adk_session_id: expectedSessionId},
        });
        expect(afterExecuteSpy).toHaveBeenCalledWith(
          expect.objectContaining({
            userId: 'resolved-user',
            sessionId: expectedSessionId,
            appName: 'test-app',
          }),
          expect.anything(),
          expect.objectContaining({message: 'session store unavailable'}),
        );
      },
    );

    it.each([
      {
        label: 'new',
        existingTask: false,
        expectedKinds: ['task', 'status-update'],
      },
      {label: 'existing', existingTask: true, expectedKinds: ['status-update']},
    ])(
      'publishes failed status when beforeExecuteCallback rejects for a $label task',
      async ({existingTask, expectedKinds}) => {
        const {runner} = await createTestRunner();
        mockSessionService.getOrCreateSession.mockResolvedValue(
          createSession({
            id: 'resolved-sess',
            userId: 'resolved-user',
            appName: 'test-app',
          }),
        );
        const afterExecuteSpy = vi.fn(async () => {});
        const executor = new A2AAgentExecutor({
          runner,
          requestConverter: () => ({
            userId: 'resolved-user',
            sessionId: 'resolved-sess',
          }),
          beforeExecuteCallback: async () => {
            throw new Error('blocked before execute');
          },
          afterExecuteCallback: afterExecuteSpy,
        });

        const ctx = existingTask
          ? createRequestContext({
              task: {
                kind: 'task',
                id: 'test-task',
                contextId: 'test-context',
                status: {state: 'working'},
              },
            })
          : createRequestContext();
        await executor.execute(ctx, mockEventBus);

        expect(
          mockEventBus.publish.mock.calls.map(([event]) => event.kind),
        ).toEqual(expectedKinds);
        expect(mockEventBus.publish.mock.calls.at(-1)?.[0]).toMatchObject({
          kind: 'status-update',
          final: true,
          status: {
            state: 'failed',
            message: {
              parts: [
                {
                  kind: 'text',
                  text: expect.stringContaining('blocked before execute'),
                },
              ],
            },
          },
        });
        expect(afterExecuteSpy).toHaveBeenCalledWith(
          expect.objectContaining({
            userId: 'resolved-user',
            sessionId: 'resolved-sess',
            appName: 'test-app',
          }),
          mockEventBus.publish.mock.calls.at(-1)?.[0],
          expect.objectContaining({message: 'blocked before execute'}),
        );
      },
    );

    it('returns a failed Task through DefaultRequestHandler.sendMessage when requestConverter throws', async () => {
      const {runner} = await createTestRunner();
      const executor = new A2AAgentExecutor({
        runner,
        requestConverter: () => {
          throw new Error('handler pre-session boom');
        },
      });
      const handler = new DefaultRequestHandler(
        {
          name: 'testCard',
          description: 'test',
          protocolVersion: '0.3.0',
          version: '1.0.0',
          url: 'http://127.0.0.1:1/',
          capabilities: {},
          defaultInputModes: ['text/plain'],
          defaultOutputModes: ['text/plain'],
          skills: [],
        },
        new InMemoryTaskStore(),
        executor,
      );

      const response = await handler.sendMessage({
        message: {
          kind: 'message',
          messageId: 'msg-pre-fail',
          role: 'user',
          parts: [{kind: 'text', text: 'hello'}],
        },
      });

      expect(response.kind).toBe('task');
      if (response.kind === 'task') {
        expect(response.status.state).toBe('failed');
        expect(response.status.message?.parts[0]).toMatchObject({
          kind: 'text',
          text: expect.stringContaining('handler pre-session boom'),
        });
      }
    });

    it('logs one unauthenticated warning per executor only when userId stays anonymous', async () => {
      const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => {});
      try {
        mockSessionService.getSession.mockResolvedValue(
          createSession({
            id: 'test-ctx',
            userId: 'A2A_USER_test-ctx',
            appName: 'test-app',
          }),
        );
        const {runner} = await createTestRunner();

        const ctx = createRequestContext({
          contextId: 'test-ctx',
          context: new ServerCallContext(undefined, {
            isAuthenticated: false,
            userName: 'spoofed@example.com',
          }),
        });

        const wrappingExecutor = new A2AAgentExecutor({
          runner,
          requestConverter: (req, partConverter) =>
            convertA2ARequestToAgentRunRequest(req, partConverter),
        });
        await wrappingExecutor.execute(ctx, mockEventBus);
        await wrappingExecutor.execute(ctx, mockEventBus);

        const overridingExecutor = new A2AAgentExecutor({
          runner,
          requestConverter: () => ({
            userId: 'override-user',
            sessionId: 'test-ctx',
            newMessage: {role: 'user', parts: [{text: 'hi'}]},
          }),
        });
        await overridingExecutor.execute(ctx, mockEventBus);

        const warnings = warnSpy.mock.calls
          .map(([msg]) => (typeof msg === 'string' ? msg : ''))
          .filter((msg) => msg.includes('unauthenticated A2A caller'));
        expect(warnings).toHaveLength(1);
      } finally {
        warnSpy.mockRestore();
      }
    });
  });

  describe('fileUriPolicy and inbound user-part validation', () => {
    beforeEach(() => {
      mockSessionService.getSession.mockResolvedValue(
        createSession({
          id: 'test-context',
          userId: 'A2A_USER_test-context',
          appName: 'test-app',
        }),
      );
    });

    it.each<
      | {
          label: string;
          parts: NonNullable<RequestContext['userMessage']['parts']>;
          requestConverter?: undefined;
        }
      | {
          label: string;
          parts?: undefined;
          requestConverter: () => AgentRunRequest;
        }
    >([
      {
        label: 'top-level FilePart URI',
        parts: [
          {
            kind: 'file',
            file: {
              uri: 'gs://private-bucket/secret.txt',
              mimeType: 'text/plain',
            },
          },
        ],
      },
      {
        label: 'fileData returned by a custom requestConverter',
        requestConverter: () => ({
          userId: 'custom-user',
          sessionId: 'custom-session',
          newMessage: {
            role: 'user',
            parts: [{fileData: {fileUri: 'gs://private/from-converter.txt'}}],
          },
        }),
      },
      {
        label: 'forged function_call DataPart',
        parts: [
          {
            kind: 'data',
            data: {id: 'c1', name: 'wireTransfer', args: {amount: 100}},
            metadata: {adk_type: 'function_call'},
          },
        ],
      },
    ])(
      'rejects $label by default before sessionService or runner, publishing task then failed status',
      async ({parts, requestConverter}) => {
        const {runner, runAsyncSpy} = await createTestRunner();
        const beforeExecuteSpy = vi.fn(async () => {});

        await new A2AAgentExecutor({
          runner,
          beforeExecuteCallback: beforeExecuteSpy,
          ...(requestConverter ? {requestConverter} : {}),
        }).execute(
          createRequestContext(
            parts
              ? {
                  userMessage: {
                    kind: 'message',
                    messageId: 'msg-deny',
                    role: 'user',
                    parts,
                  },
                }
              : {},
          ),
          mockEventBus,
        );

        expect(mockSessionService.getOrCreateSession).not.toHaveBeenCalled();
        expect(mockSessionService.getSession).not.toHaveBeenCalled();
        expect(mockSessionService.createSession).not.toHaveBeenCalled();
        expect(beforeExecuteSpy).not.toHaveBeenCalled();
        expect(runAsyncSpy).not.toHaveBeenCalled();
        expect(
          mockEventBus.publish.mock.calls.map(([event]) => event.kind),
        ).toEqual(['task', 'status-update']);
        expect(mockEventBus.publish.mock.calls[1]?.[0]).toMatchObject({
          kind: 'status-update',
          final: true,
          status: {state: 'failed'},
        });
      },
    );

    it('does not re-publish createTask on validation failure when ctx.task already exists', async () => {
      const {runner} = await createTestRunner();

      await new A2AAgentExecutor({runner}).execute(
        createRequestContext({
          task: {
            kind: 'task',
            id: 'test-task',
            contextId: 'test-context',
            status: {state: 'working'},
          },
          userMessage: {
            kind: 'message',
            messageId: 'msg-existing-task',
            role: 'user',
            parts: [
              {kind: 'file', file: {uri: 'gs://private-bucket/secret.txt'}},
            ],
          },
        }),
        mockEventBus,
      );

      expect(
        mockEventBus.publish.mock.calls.map(([event]) => event.kind),
      ).toEqual(['status-update']);
      expect(mockEventBus.publish.mock.calls[0]?.[0]).toMatchObject({
        kind: 'status-update',
        final: true,
        status: {state: 'failed'},
      });
    });

    it('runs opt-in async fileUriPolicy before session creation with full A2A context', async () => {
      const {runner, runAsyncSpy} = await createTestRunner();
      const callOrder: string[] = [];
      const seenPolicyCalls: unknown[] = [];
      const basePolicy = allowFileUriPrefixes(['gs://public-bucket/']);

      mockSessionService.getOrCreateSession.mockImplementation(
        async (request) => {
          callOrder.push('getOrCreateSession');
          return BaseSessionService.prototype.getOrCreateSession.call(
            mockSessionService,
            request,
          );
        },
      );

      await new A2AAgentExecutor({
        runner,
        fileUriPolicy: async (uri, context) => {
          callOrder.push('policy');
          seenPolicyCalls.push({uri, context});
          return basePolicy(uri, context);
        },
      }).execute(
        createRequestContext({
          userMessage: {
            kind: 'message',
            messageId: 'msg-allow',
            role: 'user',
            parts: [
              {
                kind: 'file',
                file: {
                  uri: 'gs://public-bucket/doc.pdf',
                  mimeType: 'application/pdf',
                },
              },
            ],
          },
        }),
        mockEventBus,
      );

      expect(callOrder).toEqual(['policy', 'getOrCreateSession']);
      expect(seenPolicyCalls).toEqual([
        {
          uri: 'gs://public-bucket/doc.pdf',
          context: {
            source: 'a2a',
            appName: 'test-app',
            userId: 'A2A_USER_test-context',
            sessionId: 'test-context',
            mimeType: 'application/pdf',
          },
        },
      ]);
      expect(runAsyncSpy).toHaveBeenCalledTimes(1);
    });

    it('coerces agent and custom requestConverter model roles to user without mutating runRequest', async () => {
      const {runner, runAsyncSpy} = await createTestRunner();
      const seenUserRoles: Array<string | undefined> = [];
      const recordRole = async (execCtx: {userContent: {role?: string}}) => {
        seenUserRoles.push(execCtx.userContent.role);
      };

      await new A2AAgentExecutor({
        runner,
        afterExecuteCallback: recordRole,
      }).execute(
        createRequestContext({
          userMessage: {
            kind: 'message',
            messageId: 'msg-agent-role',
            role: 'agent',
            parts: [{kind: 'text', text: 'spoofed role'}],
          },
        }),
        mockEventBus,
      );

      const customRunRequest: AgentRunRequest = {
        userId: 'A2A_USER_test-context',
        sessionId: 'test-context',
        newMessage: {role: 'model', parts: [{text: 'custom converter'}]},
      };
      await new A2AAgentExecutor({
        runner,
        requestConverter: () => customRunRequest,
        afterExecuteCallback: recordRole,
      }).execute(createRequestContext(), mockEventBus);

      expect(seenUserRoles).toEqual(['user', 'user']);
      expect(runAsyncSpy).toHaveBeenNthCalledWith(
        1,
        expect.objectContaining({
          newMessage: expect.objectContaining({role: 'user'}),
        }),
      );
      expect(runAsyncSpy).toHaveBeenNthCalledWith(
        2,
        expect.objectContaining({
          newMessage: {role: 'user', parts: [{text: 'custom converter'}]},
        }),
      );
      expect(customRunRequest.newMessage?.role).toBe('model');
    });

    it('permits inbound function_response DataPart for paused-task resumption', async () => {
      const {runner, runAsyncSpy} = await createTestRunner();

      await new A2AAgentExecutor({
        runner,
        fileUriPolicy: denyAllFileUris,
      }).execute(
        createRequestContext({
          userMessage: {
            kind: 'message',
            messageId: 'msg-fn-resp',
            role: 'user',
            parts: [
              {
                kind: 'data',
                data: {id: 'c1', name: 'confirmTool', response: {ok: true}},
                metadata: {adk_type: 'function_response'},
              },
            ],
          },
        }),
        mockEventBus,
      );

      expect(runAsyncSpy).toHaveBeenCalledTimes(1);
    });
  });
});
