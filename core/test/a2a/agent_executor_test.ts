/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  Role,
  Task,
  TaskArtifactUpdateEvent,
  TaskState,
  TaskStatusUpdateEvent,
} from '@a2a-js/sdk';
import {
  AgentExecutionEvent,
  ExecutionEventBus,
  RequestContext,
  ServerCallContext,
  User,
} from '@a2a-js/sdk/server';
import {
  A2AAgentExecutor,
  type A2APartToGenAIPartConverter,
  Event as AdkEvent,
  BaseSessionService,
  createEvent,
  createEventActions,
  createSession,
  type GenAIPartToA2APartConverter,
  Runner,
  RunnerConfig,
  Session,
} from '@google/adk';
import {beforeEach, describe, expect, it, Mocked, vi} from 'vitest';
import {
  createMessage,
  createTextPart,
  isFinalTaskStatusUpdateEvent,
} from '../../src/a2a/a2a_event.js';
import {resolveA2aUserId} from '../../src/a2a/agent_executor.js';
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

/** An existing task that waits for the user to answer a function call. */
function inputRequiredTask(): Task {
  return {
    id: 'test-task',
    contextId: 'test-context',
    status: {
      state: TaskState.TASK_STATE_INPUT_REQUIRED,
      message: createMessage({
        role: Role.ROLE_AGENT,
        parts: [
          {
            content: {
              $case: 'data',
              value: {id: 'fc-123', name: 'mockFunction'},
            },
            metadata: {'adk_type': 'function_call'},
            filename: '',
            mediaType: '',
          },
        ],
      }),
      timestamp: undefined,
    },
    artifacts: [],
    history: [],
    metadata: undefined,
  };
}

describe('A2AAgentExecutor', () => {
  let mockSessionService: Mocked<BaseSessionService>;
  let mockEventBus: Mocked<ExecutionEventBus>;

  beforeEach(() => {
    vi.clearAllMocks();

    mockSessionService = {
      getSession: vi.fn(),
      createSession: vi.fn(),
      getOrCreateSession: vi.fn(),
      listSessions: vi.fn(),
      deleteSession: vi.fn(),
      appendEvent: vi.fn(),
    } as unknown as Mocked<BaseSessionService>;

    mockEventBus = {
      publish: vi.fn(),
    } as unknown as Mocked<ExecutionEventBus>;
  });

  /** The events published to the event bus, in order. */
  const publishedEvents = (): AgentExecutionEvent[] =>
    mockEventBus.publish.mock.calls.map(
      ([event]) => event as AgentExecutionEvent,
    );

  /** Unwraps the data of an event published to the event bus. */
  const dataOf = <T>(index: number, kind: AgentExecutionEvent['kind']): T => {
    const event = publishedEvents()[index];
    expect(event.kind).toBe(kind);
    return event.data as T;
  };

  const createRequestContext = (overrides = {}): RequestContext => {
    return {
      contextId: 'test-context',
      taskId: 'test-task',
      userMessage: createMessage({
        role: Role.ROLE_USER,
        parts: [createTextPart('hello')],
      }), // a2a UserMessage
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

    // The run opens with a new task: submitted, with the user message in its history
    const task = dataOf<Task>(0, 'task');
    expect(task.id).toBe('test-task');
    expect(task.contextId).toBe('test-context');
    expect(task.status?.state).toBe(TaskState.TASK_STATE_SUBMITTED);
    expect(task.history).toHaveLength(1);
    expect(task.history[0].role).toBe(Role.ROLE_USER);
    expect(task.history[0].parts[0].content).toEqual({
      $case: 'text',
      value: 'hello',
    });

    // Assert that the second published event is the "Working" event
    expect(publishedEvents()[1].kind).toBe('statusUpdate');
    expect(dataOf<TaskStatusUpdateEvent>(1, 'statusUpdate').status?.state).toBe(
      TaskState.TASK_STATE_WORKING,
    );
    expect(publishedEvents()[2].kind).toBe('artifactUpdate');
    expect(publishedEvents()[3].kind).toBe('artifactUpdate');

    // The run ends with a completed status update
    const finalEvent = dataOf<TaskStatusUpdateEvent>(4, 'statusUpdate');
    expect(finalEvent.status?.state).toBe(TaskState.TASK_STATE_COMPLETED);
  });

  it('creates a streamed artifact with its first chunk and appends only later chunks', async () => {
    mockSessionService.getSession.mockResolvedValue({
      id: 'session-id',
      userId: 'test-user',
      appName: 'test-app',
      events: [],
      state: {},
    } as unknown as Session);

    const chunk = (text: string, partial: boolean) =>
      createEvent({
        author: 'model',
        content: {role: 'model', parts: [{text}]},
        partial,
        actions: createEventActions(),
      });
    const adkEvents = [
      chunk('Hel', true),
      chunk('lo', true),
      chunk('!', true),
      chunk('Hello!', false),
    ];

    vi.mocked(Runner).mockImplementation(function (config: RunnerConfig) {
      return {
        appName: config?.appName,
        sessionService: config?.sessionService,
        runAsync: async function* () {
          yield* adkEvents;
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

    // Task + Working + 4 artifact updates + final status
    const artifactUpdates = publishedEvents()
      .map((event, index) => ({event, index}))
      .filter(({event}) => event.kind === 'artifactUpdate')
      .map(({index}) =>
        dataOf<TaskArtifactUpdateEvent>(index, 'artifactUpdate'),
      );
    expect(artifactUpdates.map((e) => e.append)).toEqual([
      false,
      true,
      true,
      false,
    ]);
    expect(artifactUpdates.map((e) => e.lastChunk)).toEqual([
      false,
      false,
      false,
      true,
    ]);
    expect(
      new Set(artifactUpdates.map((e) => e.artifact?.artifactId)).size,
    ).toBe(1);
  });

  it('opens a continued task with a snapshot of the existing task, not a new task', async () => {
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

    const existingTask: Task = {
      ...inputRequiredTask(),
      id: 'existing-task',
      contextId: 'existing-context',
      // No pending request, so the run proceeds; a state other than WORKING
      // shows the snapshot's state comes from the executor.
      status: {
        state: TaskState.TASK_STATE_SUBMITTED,
        message: undefined,
        timestamp: undefined,
      },
      history: [
        createMessage({
          role: Role.ROLE_USER,
          parts: [createTextPart('earlier turn')],
        }),
      ],
      artifacts: [
        {
          artifactId: 'earlier-artifact',
          name: '',
          description: '',
          parts: [createTextPart('earlier output')],
          metadata: undefined,
          extensions: [],
        },
      ],
    };
    await executor.execute(
      createRequestContext({task: existingTask}),
      mockEventBus,
    );

    // The snapshot carries the id and context of the existing task, a working
    // state, and no history or artifacts of earlier turns.
    const snapshot = dataOf<Task>(0, 'task');
    expect(snapshot.id).toBe('existing-task');
    expect(snapshot.contextId).toBe('existing-context');
    expect(snapshot.status?.state).toBe(TaskState.TASK_STATE_WORKING);
    expect(snapshot.history).toEqual([]);
    expect(snapshot.artifacts).toEqual([]);
    expect(snapshot.metadata).toEqual(EXPECTED_SESSION_METADATA);

    expect(publishedEvents().map((event) => event.kind)).toEqual([
      'task',
      'statusUpdate',
      'artifactUpdate',
      'statusUpdate',
    ]);
    expect(dataOf<TaskStatusUpdateEvent>(1, 'statusUpdate').status?.state).toBe(
      TaskState.TASK_STATE_WORKING,
    );
    expect(dataOf<TaskStatusUpdateEvent>(3, 'statusUpdate').status?.state).toBe(
      TaskState.TASK_STATE_COMPLETED,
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

    const ctx = createRequestContext({task: inputRequiredTask()});

    await executor.execute(ctx, mockEventBus);

    // No runner execution should happen: a snapshot of the existing task, then
    // the input required event
    expect(mockEventBus.publish).toHaveBeenCalledTimes(2);
    const snapshot = dataOf<Task>(0, 'task');
    expect(snapshot.id).toBe('test-task');
    expect(snapshot.contextId).toBe('test-context');
    expect(snapshot.status?.state).toBe(TaskState.TASK_STATE_INPUT_REQUIRED);
    const event = dataOf<TaskStatusUpdateEvent>(1, 'statusUpdate');
    expect(event.status?.state).toBe(TaskState.TASK_STATE_INPUT_REQUIRED);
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

    const task = dataOf<Task>(0, 'task');
    expect(task.metadata).toEqual(EXPECTED_SESSION_METADATA);

    const workingEvent = dataOf<TaskStatusUpdateEvent>(1, 'statusUpdate');
    expect(workingEvent.status?.state).toBe(TaskState.TASK_STATE_WORKING);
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

    const ctx = createRequestContext({task: inputRequiredTask()});

    await executor.execute(ctx, mockEventBus);

    expect(mockEventBus.publish).toHaveBeenCalledTimes(2);
    expect(dataOf<Task>(0, 'task').metadata).toEqual(EXPECTED_SESSION_METADATA);
    const event = dataOf<TaskStatusUpdateEvent>(1, 'statusUpdate');
    expect(event.status?.state).toBe(TaskState.TASK_STATE_INPUT_REQUIRED);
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

    expect(publishedEvents().map((event) => event.kind)).toEqual([
      'task',
      'statusUpdate',
      'artifactUpdate',
      'statusUpdate',
    ]);
    const lastCallArg = dataOf<TaskStatusUpdateEvent>(3, 'statusUpdate');
    expect(lastCallArg.status?.state).toBe(TaskState.TASK_STATE_FAILED);
    const content = lastCallArg.status!.message!.parts[0].content;
    expect(content?.$case).toBe('text');
    expect((content as {value: string}).value).toContain('LLM failed');
  });

  it('publishes the task before the failed status when an error happens before the task is published', async () => {
    mockSessionService.getSession.mockResolvedValue(
      createSession({
        id: 'session-id',
        userId: 'test-user',
        appName: 'test-app',
      }),
    );
    const mockRunAsync = vi.fn(async function* () {});
    vi.mocked(Runner).mockImplementation(function (config: RunnerConfig) {
      return {
        appName: config?.appName,
        sessionService: config?.sessionService,
        runAsync: mockRunAsync,
      } as unknown as Runner;
    });

    const executor = new A2AAgentExecutor({
      runner: {appName: 'test-app', sessionService: mockSessionService},
      beforeExecuteCallback: async () => {
        throw new Error('rejected by callback');
      },
    });

    await executor.execute(createRequestContext(), mockEventBus);

    expect(mockRunAsync).not.toHaveBeenCalled();
    expect(publishedEvents().map((event) => event.kind)).toEqual([
      'task',
      'statusUpdate',
    ]);
    const task = dataOf<Task>(0, 'task');
    expect(task.id).toBe('test-task');
    expect(task.status?.state).toBe(TaskState.TASK_STATE_SUBMITTED);
    expect(task.history).toHaveLength(1);
    const failed = dataOf<TaskStatusUpdateEvent>(1, 'statusUpdate');
    expect(failed.status?.state).toBe(TaskState.TASK_STATE_FAILED);
    const content = failed.status!.message!.parts[0].content;
    expect((content as {value: string}).value).toContain(
      'rejected by callback',
    );
  });

  it('publishes a snapshot of the existing task before the failed status when a continued task fails early', async () => {
    mockSessionService.getSession.mockResolvedValue(
      createSession({
        id: 'session-id',
        userId: 'test-user',
        appName: 'test-app',
      }),
    );
    const executor = new A2AAgentExecutor({
      runner: {appName: 'test-app', sessionService: mockSessionService},
      beforeExecuteCallback: async () => {
        throw new Error('rejected by callback');
      },
    });

    await executor.execute(
      createRequestContext({task: inputRequiredTask()}),
      mockEventBus,
    );

    const snapshot = dataOf<Task>(0, 'task');
    expect(snapshot.id).toBe('test-task');
    expect(snapshot.status?.state).toBe(TaskState.TASK_STATE_INPUT_REQUIRED);
    expect(snapshot.history).toEqual([]);
    expect(snapshot.artifacts).toEqual([]);
    expect(dataOf<TaskStatusUpdateEvent>(1, 'statusUpdate').status?.state).toBe(
      TaskState.TASK_STATE_FAILED,
    );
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

    const finalStates = (): TaskState[] =>
      publishedEvents()
        .filter(
          (event) =>
            event.kind === 'statusUpdate' &&
            isFinalTaskStatusUpdateEvent(event.data),
        )
        .map((event) => (event.data as TaskStatusUpdateEvent).status!.state);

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
        expect(finalStates()).toEqual([
          TaskState.TASK_STATE_COMPLETED,
          TaskState.TASK_STATE_COMPLETED,
        ]);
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
      expect(finalStates()).toEqual([TaskState.TASK_STATE_COMPLETED]);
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

    expect(publishedEvents()[0].kind).toBe('task');
    const lastEvent = publishedEvents().at(-1)!;
    expect(lastEvent.kind).toBe('statusUpdate');
    const finalStatus = lastEvent.data as TaskStatusUpdateEvent;
    expect(finalStatus.status?.state).toBe(TaskState.TASK_STATE_AUTH_REQUIRED);
    expect(isFinalTaskStatusUpdateEvent(finalStatus)).toBe(true);
  });

  describe('resolveA2aUserId and authenticated call context', () => {
    it('returns userName when RequestContext user is authenticated', () => {
      const user: User = {
        isAuthenticated: true,
        userName: 'authenticated_user',
      };
      const ctx = createRequestContext({
        contextId: 'test_context',
        context: new ServerCallContext({user}),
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
        context: new ServerCallContext({user}),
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
        context: new ServerCallContext({user}),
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
          context: new ServerCallContext({user: unverifiedUser}),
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
          context: new ServerCallContext({user: unverifiedUser}),
        }),
        onIgnoredUserName,
      );
      resolveA2aUserId(
        createRequestContext({
          context: new ServerCallContext({user: authenticatedUser}),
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
          context: new ServerCallContext({user: unverifiedUser}),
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
          context: new ServerCallContext({user}),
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
        context: new ServerCallContext({user}),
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
        .filter((event) => event.kind === 'artifactUpdate')
        .map((event) => event.data as TaskArtifactUpdateEvent);

      expect(artifactEvents).toHaveLength(3);
      for (const artifactEvent of artifactEvents) {
        expect(typeof artifactEvent.artifact?.artifactId).toBe('string');
        expect(artifactEvent.artifact?.artifactId.length).toBeGreaterThan(0);
      }
      expect(artifactEvents[0].artifact?.artifactId).toBe(
        artifactEvents[1].artifact?.artifactId,
      );
      expect(artifactEvents[2].artifact?.artifactId).not.toBe(
        artifactEvents[1].artifact?.artifactId,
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
        .filter((event) => event.kind === 'artifactUpdate')
        .map(
          (event) =>
            (event.data as TaskArtifactUpdateEvent).artifact?.artifactId,
        );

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
      .filter((event) => event.kind === 'statusUpdate')
      .map((event) => event.data as TaskStatusUpdateEvent)
      .find((event) => event.status?.state === TaskState.TASK_STATE_FAILED);
    expect(failedEvent).toBeDefined();
    expect(failedEvent?.status?.message?.parts?.[0]).toMatchObject({
      content: {
        $case: 'text',
        value: expect.stringContaining('runner next boom'),
      },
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
      .filter((event) => event.kind === 'statusUpdate')
      .map((event) => event.data as TaskStatusUpdateEvent)
      .find((event) => event.status?.state === TaskState.TASK_STATE_FAILED);
    expect(failedEvent).toBeDefined();
    expect(failedEvent?.status?.message?.parts?.[0]).toMatchObject({
      content: {
        $case: 'text',
        value: expect.stringContaining('afterEventCallback boom'),
      },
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
        if (
          part.content?.$case === 'text' &&
          part.content.value === 'raw-input'
        ) {
          return [{text: 'mapped-1'}, {text: 'mapped-2'}];
        }
        return undefined;
      });
      const genAIPartConverter = vi.fn<GenAIPartToA2APartConverter>((part) => {
        if (part.text === 'drop') {
          return undefined;
        }
        return {
          content: {$case: 'text', value: `custom:${part.text ?? ''}`},
          filename: '',
          mediaType: '',
          metadata: undefined,
        };
      });

      const executor = new A2AAgentExecutor({
        runner: {appName: 'test-app', sessionService: mockSessionService},
        a2aPartConverter,
        genAIPartConverter,
      });

      await executor.execute(
        createRequestContext({
          userMessage: {
            messageId: 'msg-1',
            role: Role.ROLE_USER,
            parts: [
              {
                content: {$case: 'text', value: 'raw-input'},
                filename: '',
                mediaType: '',
                metadata: undefined,
              },
            ],
            extensions: [],
            referenceTaskIds: [],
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
        .filter((event) => event.kind === 'artifactUpdate')
        .map((event) => event.data as TaskArtifactUpdateEvent);
      expect(artifactEvents).toHaveLength(1);
      expect(artifactEvents[0].artifact?.parts).toEqual([
        {
          content: {$case: 'text', value: 'custom:keep'},
          filename: '',
          mediaType: '',
          metadata: undefined,
        },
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
        if (
          part.content?.$case === 'text' &&
          part.content.value === 'encoded-gate'
        ) {
          return {
            functionCall: {id: 'gate-1', name: 'askUser', args: {}},
          };
        }
        return {text: 'ordinary'};
      });
      const genAIPartConverter = vi.fn<GenAIPartToA2APartConverter>((part) => ({
        content: {
          $case: 'data',
          value: {id: part.functionCall?.id, convertedByCustom: true},
        },
        filename: '',
        mediaType: '',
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
            id: 'test-task',
            contextId: 'test-context',
            status: {
              state: TaskState.TASK_STATE_INPUT_REQUIRED,
              message: {
                messageId: 'msg-gate',
                role: Role.ROLE_AGENT,
                parts: [
                  {
                    content: {$case: 'text', value: 'encoded-gate'},
                    filename: '',
                    mediaType: '',
                    metadata: undefined,
                  },
                ],
                extensions: [],
                referenceTaskIds: [],
              },
            },
            artifacts: [],
            history: [],
          },
        }),
        mockEventBus,
      );

      expect(mockEventBus.publish).toHaveBeenCalledTimes(2);
      const unansweredEvent = mockEventBus.publish.mock.calls[1][0]
        .data as TaskStatusUpdateEvent;
      expect(unansweredEvent.status?.state).toBe(
        TaskState.TASK_STATE_INPUT_REQUIRED,
      );
      expect(unansweredEvent.status?.message?.parts[0]).toEqual({
        content: {
          $case: 'data',
          value: {id: 'gate-1', convertedByCustom: true},
        },
        filename: '',
        mediaType: '',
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

      const finalEvent = mockEventBus.publish.mock.calls.at(-1)?.[0]
        .data as TaskStatusUpdateEvent;
      expect(finalEvent.status?.state).toBe(
        TaskState.TASK_STATE_INPUT_REQUIRED,
      );
      expect(finalEvent.status?.message?.parts).toEqual([
        {
          content: {
            $case: 'data',
            value: {id: 'lr-1', convertedByCustom: true},
          },
          filename: '',
          mediaType: '',
          metadata: {adk_type: 'function_call', adk_is_long_running: true},
        },
      ]);
    });

    it('publishes a failed status event when a2aPartConverter throws', async () => {
      mockSessionService.getSession.mockResolvedValue(
        createSession({
          id: 'session-id',
          userId: 'test-user',
          appName: 'test-app',
        }),
      );

      const executor = new A2AAgentExecutor({
        runner: {appName: 'test-app', sessionService: mockSessionService},
        a2aPartConverter: () => {
          throw new Error('bad incoming part');
        },
      });

      await expect(
        executor.execute(createRequestContext(), mockEventBus),
      ).resolves.toBeUndefined();

      expect(mockEventBus.publish).toHaveBeenCalledTimes(2);
      const published = mockEventBus.publish.mock.calls[1][0];
      expect(published).toMatchObject({
        kind: 'statusUpdate',
        data: {
          status: {
            state: TaskState.TASK_STATE_FAILED,
            message: {
              parts: [
                {
                  content: {
                    $case: 'text',
                    value: expect.stringContaining('bad incoming part'),
                  },
                },
              ],
            },
          },
          metadata: EXPECTED_SESSION_METADATA,
        },
      });
    });
  });
});
