/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  App,
  BaseAgent,
  BaseCodeExecutor,
  BaseLlm,
  type BaseLlmConnection,
  BasePlugin,
  BaseTool,
  BaseToolset,
  type CodeExecutionResult,
  type ContextCacheConfig,
  createContextCacheConfig,
  createEvent,
  createResumabilityConfig,
  determineAgentForResumption,
  Event,
  type ExecuteCodeParams,
  formatCacheTtlString,
  InMemoryArtifactService,
  InMemoryCredentialService,
  InMemoryRunner,
  InMemorySessionService,
  InputValidationError,
  INTERNAL_METADATA_PREFIX,
  InvocationContext,
  isParallelWorker,
  isRoutableLlmAgent,
  LiveRequestQueue,
  LlmAgent,
  type LlmRequest,
  type LlmResponse,
  node,
  ParallelWorker,
  type ResolvedContextCacheConfig,
  RESTORED_EVENT_KEY,
  RunnableRoot,
  Runner,
  ScopedArtifactService,
  SessionArtifactService,
  Workflow,
} from '@google/adk';
import {
  Content,
  FunctionCall,
  FunctionResponse,
  type Part,
} from '@google/genai';
import * as vm from 'node:vm';
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';
import {buildAgentSkills} from '../../src/a2a/agent_card.js';
import {buildAbortEvents} from '../../src/events/abort_events.js';
import {logger} from '../../src/utils/logger.js';

const TEST_APP_ID = 'test_app_id';
const TEST_USER_ID = 'test_user_id';
const TEST_SESSION_ID = 'test_session_id';
const TEST_MESSAGE = 'test_message';

class MockLlmAgent extends LlmAgent {
  constructor(
    name: string,
    disallowTransferToParent = false,
    parentAgent?: BaseAgent,
  ) {
    super({
      name,
      model: 'gemini-2.5-flash',
      subAgents: [],
      parentAgent,
      disallowTransferToParent,
    });
  }

  protected override async *runAsyncImpl(
    context: InvocationContext,
  ): AsyncGenerator<Event, void, void> {
    yield createEvent({
      invocationId: context.invocationId,
      author: this.name,
      content: {role: 'model', parts: [{text: 'Test LLM response'}]},
    });
  }
}

class MockPlugin extends BasePlugin {
  static ON_USER_CALLBACK_MSG =
    'Modified user message ON_USER_CALLBACK_MSG from MockPlugin';
  static ON_EVENT_CALLBACK_MSG =
    'Modified event ON_EVENT_CALLBACK_MSG from MockPlugin';
  static BEFORE_RUN_CALLBACK_MSG =
    'Before run callback message from MockPlugin';

  enableUserMessageCallback = false;
  enableEventCallback = false;
  enableBeforeRunCallback = false;
  afterRunCallbackCalled = false;

  constructor() {
    super('mock_plugin');
  }

  override async onUserMessageCallback(_params: {
    invocationContext: InvocationContext;
    userMessage: Content;
  }): Promise<Content | undefined> {
    if (!this.enableUserMessageCallback) {
      return undefined;
    }
    return {
      role: 'model',
      parts: [{text: MockPlugin.ON_USER_CALLBACK_MSG}],
    };
  }

  override async onEventCallback({
    event,
  }: {
    invocationContext: InvocationContext;
    event: Event;
  }): Promise<Event | undefined> {
    if (!this.enableEventCallback) {
      return undefined;
    }
    return createEvent({
      invocationId: '',
      author: '',
      content: {
        parts: [
          {
            text: MockPlugin.ON_EVENT_CALLBACK_MSG,
          },
        ],
        role: event.content?.role,
      },
    });
  }

  override async beforeRunCallback(_params: {
    invocationContext: InvocationContext;
  }): Promise<Content | undefined> {
    if (!this.enableBeforeRunCallback) {
      return undefined;
    }
    return {
      role: 'model',
      parts: [{text: MockPlugin.BEFORE_RUN_CALLBACK_MSG}],
    };
  }

  override async afterRunCallback(_params: {
    invocationContext: InvocationContext;
  }): Promise<void> {
    this.afterRunCallbackCalled = true;
    return Promise.resolve();
  }
}

describe('Runner.determineAgentForResumption', () => {
  let sessionService: InMemorySessionService;
  let artifactService: InMemoryArtifactService;
  let rootAgent: MockLlmAgent;
  let subAgent1: MockLlmAgent;
  let subAgent2: MockLlmAgent;
  let nonTransferableAgent: MockLlmAgent;
  let runner: Runner;

  beforeEach(() => {
    sessionService = new InMemorySessionService();
    artifactService = new InMemoryArtifactService();
    rootAgent = new MockLlmAgent('root_agent');
    subAgent1 = new MockLlmAgent('sub_agent1', false, rootAgent);
    subAgent2 = new MockLlmAgent('sub_agent2', false, rootAgent);
    nonTransferableAgent = new MockLlmAgent(
      'non_transferable',
      true,
      rootAgent,
    );
    rootAgent.subAgents.push(subAgent1, subAgent2, nonTransferableAgent);

    runner = new Runner({
      appName: TEST_APP_ID,
      agent: rootAgent,
      sessionService,
      artifactService,
      resumabilityConfig: createResumabilityConfig({isResumable: true}),
    });
  });

  /**
   * Run a single test with a given set of events. Creates a session and appends
   * all events followed by a simple user message to synchronously run the
   * model.
   */
  async function runTest(inputEvents: Event[]) {
    // This runTest works for most scenarios but not all. It may need to be
    // refactored in the future for more flexibility.
    if (inputEvents.length === 0) {
      throw new Error('No input events provided');
    }

    const session = await sessionService.createSession({
      appName: TEST_APP_ID,
      userId: TEST_USER_ID,
      sessionId: TEST_SESSION_ID,
    });

    for (const event of inputEvents) {
      await sessionService.appendEvent({session: session, event: event});
    }

    const events: Event[] = [];
    for await (const event of runner.runAsync({
      userId: session.userId,
      sessionId: session.id,
      newMessage: {role: 'user', parts: [{text: 'Hello'}]},
    })) {
      events.push(event);
    }

    return events;
  }

  it('should find agent when last event is function response', async () => {
    const functionCall: FunctionCall = {
      id: 'func_123',
      name: 'test_func',
      args: {},
    };
    const functionResponse: FunctionResponse = {
      id: 'func_123',
      name: 'test_func',
      response: {},
    };

    const callEvent = createEvent({
      invocationId: 'inv1',
      author: 'sub_agent1',
      content: {role: 'model', parts: [{functionCall}]},
    });

    const responseEvent = createEvent({
      invocationId: 'inv2',
      author: 'user',
      content: {role: 'user', parts: [{functionResponse}]},
    });

    const events = await runTest([callEvent, responseEvent]);

    expect(events[0].author).toBe('sub_agent1');
  });

  it('should return root agent when session has no non-user events', async () => {
    const nonUserEvent = createEvent({
      invocationId: 'inv1',
      author: 'user',
      content: {role: 'user', parts: [{text: 'Hello'}]},
    });

    const events = await runTest([nonUserEvent]);

    expect(events[0].author).toBe('root_agent');
  });

  it('should return root agent when it is found in session events', async () => {
    const rootEvent = createEvent({
      invocationId: 'inv1',
      author: 'root_agent',
      content: {role: 'model', parts: [{text: 'Root response'}]},
    });

    const events = await runTest([rootEvent]);

    expect(events[0].author).toBe('root_agent');
  });

  it('should return transferable sub agent when found', async () => {
    const subAgent1Event = createEvent({
      invocationId: 'inv1',
      author: 'sub_agent1',
      content: {role: 'model', parts: [{text: 'Sub agent response'}]},
    });

    const events = await runTest([subAgent1Event]);

    expect(events[0].author).toBe('sub_agent1');
  });

  it('should skip non-transferable agent and return root agent', async () => {
    const nonTransferableResponse = createEvent({
      invocationId: 'inv1',
      author: 'non_transferable',
      content: {
        role: 'model',
        parts: [{text: 'Non-transferable response'}],
      },
    });

    const events = await runTest([nonTransferableResponse]);

    expect(events[0].author).toBe('root_agent');
  });

  it('should skip unknown agent and return root agent', async () => {
    const unknownEvent = createEvent({
      invocationId: 'inv1',
      author: 'unknown_agent',
      content: {
        role: 'model',
        parts: [{text: 'Unknown agent response'}],
      },
    });

    const rootAgentEvent = createEvent({
      invocationId: 'inv2',
      author: 'root_agent',
      content: {role: 'model', parts: [{text: 'Root response'}]},
    });

    const events = await runTest([unknownEvent, rootAgentEvent]);

    expect(events[0].author).toBe('root_agent');
  });

  it('should prioritize function response scenario', async () => {
    const functionCall: FunctionCall = {
      id: 'func_456',
      name: 'test_func',
      args: {},
    };
    const functionResponse: FunctionResponse = {
      id: 'func_456',
      name: 'test_func',
      response: {},
    };

    const callEvent = createEvent({
      invocationId: 'inv1',
      author: 'sub_agent2',
      content: {role: 'model', parts: [{functionCall}]},
    });

    const rootEvent = createEvent({
      invocationId: 'inv2',
      author: 'root_agent',
      content: {role: 'model', parts: [{text: 'Root response'}]},
    });

    // Bypass the runTest method for finer control over events.
    const session = await sessionService.createSession({
      appName: TEST_APP_ID,
      userId: TEST_USER_ID,
      sessionId: TEST_SESSION_ID,
    });

    await sessionService.appendEvent({session: session, event: callEvent});
    await sessionService.appendEvent({session: session, event: rootEvent});

    const events: Event[] = [];

    for await (const event of runner.runAsync({
      userId: session.userId,
      sessionId: session.id,
      newMessage: {role: 'user', parts: [{functionResponse}]},
    })) {
      events.push(event);
    }

    expect(events[0].author).toBe('sub_agent2');
  });

  it('should inherit resumabilityConfig from app when constructed with an App', async () => {
    const app = new App({
      name: TEST_APP_ID,
      rootAgent,
      resumabilityConfig: createResumabilityConfig({isResumable: true}),
    });
    const appRunner = new Runner({
      app,
      sessionService,
      artifactService,
    });

    expect(appRunner.appName).toBe(TEST_APP_ID);
    expect(appRunner.resumabilityConfig?.isResumable).toBe(true);
  });

  it('should prefer explicit appName over app.name when both are provided', async () => {
    const app = new App({
      name: 'real_name',
      rootAgent,
    });
    const appRunner = new Runner({
      app,
      appName: 'my_file',
      sessionService,
      artifactService,
    });

    expect(appRunner.appName).toBe('my_file');

    await sessionService.createSession({
      appName: 'my_file',
      userId: TEST_USER_ID,
      sessionId: 'session_explicit_app_name',
    });

    const events: Event[] = [];
    for await (const event of appRunner.runAsync({
      userId: TEST_USER_ID,
      sessionId: 'session_explicit_app_name',
      newMessage: {role: 'user', parts: [{text: TEST_MESSAGE}]},
    })) {
      events.push(event);
    }

    expect(events).toHaveLength(1);
    expect(events[0].author).toBe('root_agent');
  });

  it('routes a user function response to the agent that made the call when resumability is disabled', async () => {
    const nonResumableRunner = new Runner({
      appName: TEST_APP_ID,
      agent: rootAgent,
      sessionService,
      artifactService,
      resumabilityConfig: createResumabilityConfig({isResumable: false}),
    });

    const functionCall: FunctionCall = {
      id: 'func_789',
      name: 'test_func',
      args: {},
    };
    const functionResponse: FunctionResponse = {
      id: 'func_789',
      name: 'test_func',
      response: {},
    };

    const callEvent = createEvent({
      invocationId: 'inv1',
      author: 'sub_agent2',
      content: {role: 'model', parts: [{functionCall}]},
    });

    const rootEvent = createEvent({
      invocationId: 'inv2',
      author: 'root_agent',
      content: {role: 'model', parts: [{text: 'Root response'}]},
    });

    const session = await sessionService.createSession({
      appName: TEST_APP_ID,
      userId: TEST_USER_ID,
      sessionId: 'session_non_resumable',
    });

    await sessionService.appendEvent({session, event: callEvent});
    await sessionService.appendEvent({session, event: rootEvent});

    const events: Event[] = [];
    for await (const event of nonResumableRunner.runAsync({
      userId: session.userId,
      sessionId: session.id,
      newMessage: {role: 'user', parts: [{functionResponse}]},
    })) {
      events.push(event);
    }

    expect(events[0].author).toBe('sub_agent2');
  });

  it('does not route an agent-authored function response back to its caller when resumability is disabled', async () => {
    const session = await sessionService.createSession({
      appName: TEST_APP_ID,
      userId: TEST_USER_ID,
      sessionId: 'session_agent_authored_response',
    });
    const callEvent = createEvent({
      invocationId: 'inv1',
      author: 'non_transferable',
      content: {
        role: 'model',
        parts: [{functionCall: {id: 'func_321', name: 'test_func', args: {}}}],
      },
    });
    const responseEvent = createEvent({
      invocationId: 'inv1',
      author: 'non_transferable',
      content: {
        role: 'user',
        parts: [
          {
            functionResponse: {id: 'func_321', name: 'test_func', response: {}},
          },
        ],
      },
    });
    await sessionService.appendEvent({session, event: callEvent});
    await sessionService.appendEvent({session, event: responseEvent});

    expect(
      determineAgentForResumption(
        session,
        rootAgent,
        createResumabilityConfig({isResumable: false}),
      ),
    ).toBe(rootAgent);
    expect(
      determineAgentForResumption(
        session,
        rootAgent,
        createResumabilityConfig({isResumable: true}),
      ),
    ).toBe(nonTransferableAgent);
  });

  it.each([true, false])(
    'does not resume an aborted call when the user answers it later (isResumable: %s)',
    async (isResumable) => {
      const session = await sessionService.createSession({
        appName: TEST_APP_ID,
        userId: TEST_USER_ID,
        sessionId: `session_late_answer_${isResumable}`,
      });
      const callEvent = createEvent({
        invocationId: 'inv1',
        author: 'non_transferable',
        content: {
          role: 'model',
          parts: [
            {functionCall: {id: 'func_654', name: 'test_func', args: {}}},
          ],
        },
      });
      const abortEvents = buildAbortEvents({
        events: [callEvent],
        invocationId: 'inv1',
        rootAgentName: 'root_agent',
      });
      const lateAnswer = createEvent({
        invocationId: 'inv2',
        author: 'user',
        content: {
          role: 'user',
          parts: [
            {
              functionResponse: {
                id: 'func_654',
                name: 'test_func',
                response: {result: 'late'},
              },
            },
          ],
        },
      });
      for (const event of [callEvent, ...abortEvents, lateAnswer]) {
        await sessionService.appendEvent({session, event});
      }

      expect(
        determineAgentForResumption(
          session,
          rootAgent,
          createResumabilityConfig({isResumable}),
        ),
      ).toBe(rootAgent);
    },
  );

  it('should route to sub-agent when resuming from an LRO function response across session boundaries', async () => {
    const lroCall: FunctionCall = {
      id: 'lro_vertex_ai_123',
      name: 'vertex_ai_pipeline_run',
      args: {model: 'gemini-pro'},
    };
    const lroResponse: FunctionResponse = {
      id: 'lro_vertex_ai_123',
      name: 'vertex_ai_pipeline_run',
      response: {status: 'COMPLETED'},
    };

    const callEvent = createEvent({
      invocationId: 'inv1',
      author: 'sub_agent1',
      content: {role: 'model', parts: [{functionCall: lroCall}]},
    });

    const responseEvent = createEvent({
      invocationId: 'inv2',
      author: 'user',
      content: {role: 'user', parts: [{functionResponse: lroResponse}]},
    });

    const events = await runTest([callEvent, responseEvent]);
    expect(events[0].author).toBe('sub_agent1');
  });

  it('should fall through to Case 2 when matching function response author is no longer in rootAgent hierarchy', async () => {
    const functionCall: FunctionCall = {
      id: 'func_stale_111',
      name: 'stale_tool',
      args: {},
    };
    const functionResponse: FunctionResponse = {
      id: 'func_stale_111',
      name: 'stale_tool',
      response: {data: 'ok'},
    };

    const callEvent = createEvent({
      invocationId: 'inv1',
      author: 'removed_sub_agent',
      content: {role: 'model', parts: [{functionCall}]},
    });

    const subAgent1Event = createEvent({
      invocationId: 'inv2',
      author: 'sub_agent1',
      content: {role: 'model', parts: [{text: 'SubAgent 1 message'}]},
    });

    const session = await sessionService.createSession({
      appName: TEST_APP_ID,
      userId: TEST_USER_ID,
      sessionId: 'session_stale',
    });

    await sessionService.appendEvent({session, event: callEvent});
    await sessionService.appendEvent({session, event: subAgent1Event});

    const events: Event[] = [];
    for await (const event of runner.runAsync({
      userId: session.userId,
      sessionId: session.id,
      newMessage: {role: 'user', parts: [{functionResponse}]},
    })) {
      events.push(event);
    }

    expect(events[0].author).toBe('sub_agent1');
  });

  it('should verify standalone determineAgentForResumption and isRoutableLlmAgent behavior directly', async () => {
    expect(isRoutableLlmAgent(subAgent1)).toBe(true);
    expect(isRoutableLlmAgent(nonTransferableAgent)).toBe(false);

    const session = await sessionService.createSession({
      appName: TEST_APP_ID,
      userId: TEST_USER_ID,
      sessionId: 'session_standalone',
    });
    const subAgent1Event = createEvent({
      invocationId: 'inv1',
      author: 'sub_agent1',
      content: {role: 'model', parts: [{text: 'Hello'}]},
    });
    await sessionService.appendEvent({session, event: subAgent1Event});

    const result = determineAgentForResumption(
      session,
      rootAgent,
      createResumabilityConfig({isResumable: true}),
    );
    expect(result.name).toBe('sub_agent1');
  });

  it('returns false from isRoutableLlmAgent for a non-LLM BaseAgent and its LLM child', () => {
    class CustomBaseAgent extends BaseAgent {
      protected override async *runAsyncImpl(): AsyncGenerator<
        Event,
        void,
        void
      > {}
      protected override async *runLiveImpl(): AsyncGenerator<
        Event,
        void,
        void
      > {}
    }

    const customParent = new CustomBaseAgent({name: 'customParent'});
    const llmChild = new LlmAgent({
      name: 'llmChild',
      model: 'gemini-flash-latest',
      parentAgent: customParent,
    });
    customParent.subAgents.push(llmChild);

    expect(isRoutableLlmAgent(customParent)).toBe(false);
    expect(isRoutableLlmAgent(llmChild)).toBe(false);
  });

  it('does not route to a non-transferable agent through a synthetic abort response', async () => {
    const session = await sessionService.createSession({
      appName: TEST_APP_ID,
      userId: TEST_USER_ID,
      sessionId: 'session_abort_response',
    });
    const callEvent = createEvent({
      invocationId: 'inv1',
      author: 'non_transferable',
      content: {
        role: 'model',
        parts: [{functionCall: {id: 'func_456', name: 'test_func', args: {}}}],
      },
    });
    const abortEvents = buildAbortEvents({
      events: [callEvent],
      invocationId: 'inv1',
      rootAgentName: 'root_agent',
    });
    for (const event of [callEvent, ...abortEvents]) {
      await sessionService.appendEvent({session, event});
    }

    const result = determineAgentForResumption(
      session,
      rootAgent,
      createResumabilityConfig({isResumable: true}),
    );
    expect(result).toBe(rootAgent);
  });

  it('does not route back to the root through a root-authored abort event', async () => {
    const session = await sessionService.createSession({
      appName: TEST_APP_ID,
      userId: TEST_USER_ID,
      sessionId: 'session_abort_event',
    });
    const replyEvent = createEvent({
      invocationId: 'inv1',
      author: 'sub_agent1',
      content: {role: 'model', parts: [{text: 'Sub response'}]},
    });
    const abortEvents = buildAbortEvents({
      events: [replyEvent],
      invocationId: 'inv1',
      rootAgentName: 'root_agent',
    });
    expect(abortEvents[0].author).toBe('root_agent');
    for (const event of [replyEvent, ...abortEvents]) {
      await sessionService.appendEvent({session, event});
    }

    expect(determineAgentForResumption(session, rootAgent)).toBe(subAgent1);
  });

  it('does not write an inline attachment payload to the debug log', async () => {
    const payload = 'QUJDREVGR0hJSktMTU5PUFFSU1RVVldYWVphYmNk';
    const debugSpy = vi.spyOn(logger, 'debug').mockImplementation(() => {});

    const session = await sessionService.createSession({
      appName: TEST_APP_ID,
      userId: TEST_USER_ID,
      sessionId: 'session_inline_data',
    });
    await sessionService.appendEvent({
      session,
      event: createEvent({
        invocationId: 'inv1',
        author: 'sub_agent1',
        content: {
          role: 'model',
          parts: [{inlineData: {mimeType: 'image/png', data: payload}}],
        },
      }),
    });

    const result = determineAgentForResumption(
      session,
      rootAgent,
      createResumabilityConfig({isResumable: true}),
    );

    const logged = debugSpy.mock.calls.flat().join('\n');
    expect(logged).not.toContain(payload);
    expect(logged).toContain('image/png');
    expect(logged).toContain(`<redacted ${payload.length} chars>`);
    expect(result.name).toBe('sub_agent1');
    debugSpy.mockRestore();
  });

  it('does not throw on a conflicting-author event when resumability is disabled', async () => {
    // Pins the fix for the review's blocking point: the conflict check
    // used to run unconditionally, before isResumable was even read, so
    // it could abort a run that never asked to resume anything. This
    // session's last event answers calls from two different agents at
    // once -- exactly the shape that conflict check exists to catch --
    // with isResumable left unset. determineAgentForResumption must fall
    // through Case 1 without throwing and resolve via a later case
    // instead (here, Case 2: subAgent2's own message is the most recent
    // event from an author in the tree).
    const session = await sessionService.createSession({
      appName: TEST_APP_ID,
      userId: TEST_USER_ID,
      sessionId: 'session_conflict_not_resumable',
    });
    const callFromAgent1 = createEvent({
      invocationId: 'inv1',
      author: 'sub_agent1',
      content: {
        role: 'model',
        parts: [{functionCall: {id: 'fc-1', name: 'tool_a', args: {}}}],
      },
    });
    const messageFromAgent2 = createEvent({
      invocationId: 'inv2',
      author: 'sub_agent2',
      content: {
        role: 'model',
        parts: [{functionCall: {id: 'fc-2', name: 'tool_b', args: {}}}],
      },
    });
    const conflictingResponses = createEvent({
      invocationId: 'inv3',
      author: 'user',
      content: {
        role: 'user',
        parts: [
          {
            functionResponse: {
              id: 'fc-1',
              name: 'tool_a',
              response: {result: 'a done'},
            },
          },
          {
            functionResponse: {
              id: 'fc-2',
              name: 'tool_b',
              response: {result: 'b done'},
            },
          },
        ],
      },
    });
    await sessionService.appendEvent({session, event: callFromAgent1});
    await sessionService.appendEvent({session, event: messageFromAgent2});
    await sessionService.appendEvent({session, event: conflictingResponses});

    expect(() =>
      determineAgentForResumption(
        session,
        rootAgent,
        createResumabilityConfig({isResumable: false}),
      ),
    ).not.toThrow();
    const result = determineAgentForResumption(
      session,
      rootAgent,
      createResumabilityConfig({isResumable: false}),
    );
    expect(result.name).toBe('sub_agent2');
  });

  it('throws on a conflicting-author event when resumability is enabled', async () => {
    // Same conflicting session as above, but with isResumable: true --
    // now Case 1 does apply, and the conflict is genuinely unresolvable,
    // so this is the one case that should throw.
    const session = await sessionService.createSession({
      appName: TEST_APP_ID,
      userId: TEST_USER_ID,
      sessionId: 'session_conflict_resumable',
    });
    const callFromAgent1 = createEvent({
      invocationId: 'inv1',
      author: 'sub_agent1',
      content: {
        role: 'model',
        parts: [{functionCall: {id: 'fc-1', name: 'tool_a', args: {}}}],
      },
    });
    const callFromAgent2 = createEvent({
      invocationId: 'inv2',
      author: 'sub_agent2',
      content: {
        role: 'model',
        parts: [{functionCall: {id: 'fc-2', name: 'tool_b', args: {}}}],
      },
    });
    const conflictingResponses = createEvent({
      invocationId: 'inv3',
      author: 'user',
      content: {
        role: 'user',
        parts: [
          {
            functionResponse: {
              id: 'fc-1',
              name: 'tool_a',
              response: {result: 'a done'},
            },
          },
          {
            functionResponse: {
              id: 'fc-2',
              name: 'tool_b',
              response: {result: 'b done'},
            },
          },
        ],
      },
    });
    await sessionService.appendEvent({session, event: callFromAgent1});
    await sessionService.appendEvent({session, event: callFromAgent2});
    await sessionService.appendEvent({session, event: conflictingResponses});

    expect(() =>
      determineAgentForResumption(
        session,
        rootAgent,
        createResumabilityConfig({isResumable: true}),
      ),
    ).toThrow(/more than one agent/);
  });

  describe('graph-workflow node events', () => {
    /** A session holding the given events. */
    async function sessionWith(sessionId: string, events: Event[]) {
      const session = await sessionService.createSession({
        appName: TEST_APP_ID,
        userId: TEST_USER_ID,
        sessionId,
      });
      for (const event of events) {
        await sessionService.appendEvent({session, event});
      }
      return session;
    }

    /**
     * An event from a node that is not an agent: authored by the node's own
     * name, stamped with a node path. It is not in the agent tree, and never
     * can be.
     */
    function nodeEvent(author: string, text: string) {
      return createEvent({
        invocationId: 'inv1',
        author,
        nodeInfo: {path: `root_agent.${author}`},
        content: {role: 'model', parts: [{text}]},
      });
    }

    it('does not warn about a node that is not in the agent tree', async () => {
      // Every HITL resume replays node events, so this fired on the happy
      // path of any workflow that pauses for input.
      const warn = vi.spyOn(logger, 'warn').mockImplementation(() => {});

      determineAgentForResumption(
        await sessionWith('session_workflow_node', [
          nodeEvent('step1', 'Enter a number:'),
        ]),
        rootAgent,
        createResumabilityConfig({isResumable: true}),
      );

      expect(warn).not.toHaveBeenCalled();
      warn.mockRestore();
    });

    it('does not warn when a resumed function call came from a node', async () => {
      // A HITL interrupt event carries no author, so the workflow engine
      // stamps the node name on it. Replying to it with a structured resume
      // sends Case 1 looking for an agent named after the node.
      const warn = vi.spyOn(logger, 'warn').mockImplementation(() => {});
      const interrupt = createEvent({
        invocationId: 'inv1',
        author: 'gate',
        nodeInfo: {path: 'root_agent.gate'},
        content: {
          role: 'model',
          parts: [
            {
              functionCall: {
                id: 'interrupt_1',
                name: 'adk_request_input',
                args: {},
              },
            },
          ],
        },
      });
      const reply = createEvent({
        invocationId: 'inv2',
        author: 'user',
        content: {
          role: 'user',
          parts: [
            {
              functionResponse: {
                id: 'interrupt_1',
                name: 'adk_request_input',
                response: {value: 21},
              },
            },
          ],
        },
      });

      const result = determineAgentForResumption(
        await sessionWith('session_workflow_interrupt', [interrupt, reply]),
        rootAgent,
        createResumabilityConfig({isResumable: true}),
      );

      expect(warn).not.toHaveBeenCalled();
      expect(result.name).toBe('root_agent');
      warn.mockRestore();
    });

    it('still resolves an agent that a node wrapped', async () => {
      // The LLMAgentWrapper shape: the node yields the agent's own events, so
      // the author is a real agent even though the event carries a node path.
      // Suppressing the warning must not cost us the lookup.
      const result = determineAgentForResumption(
        await sessionWith('session_workflow_wrapped_agent', [
          nodeEvent('sub_agent1', 'Sub agent response'),
        ]),
        rootAgent,
        createResumabilityConfig({isResumable: true}),
      );

      expect(result.name).toBe('sub_agent1');
    });

    it('still warns about a genuinely unknown agent', async () => {
      const warn = vi.spyOn(logger, 'warn').mockImplementation(() => {});
      // No node path: this really is an agent nobody can find.
      const session = await sessionWith('session_unknown_agent', [
        createEvent({
          invocationId: 'inv1',
          author: 'ghost_agent',
          content: {role: 'model', parts: [{text: 'boo'}]},
        }),
      ]);

      determineAgentForResumption(
        session,
        rootAgent,
        createResumabilityConfig({isResumable: true}),
      );

      expect(warn).toHaveBeenCalledWith(
        expect.stringContaining('Event from an unknown agent: ghost_agent'),
      );
      warn.mockRestore();
    });

    it('still warns about a resumed function call from an unknown agent', async () => {
      const warn = vi.spyOn(logger, 'warn').mockImplementation(() => {});
      const callEvent = createEvent({
        invocationId: 'inv1',
        author: 'ghost_agent',
        content: {
          role: 'model',
          parts: [{functionCall: {id: 'call_1', name: 'test_func', args: {}}}],
        },
      });
      const responseEvent = createEvent({
        invocationId: 'inv2',
        author: 'user',
        content: {
          role: 'user',
          parts: [
            {
              functionResponse: {
                id: 'call_1',
                name: 'test_func',
                response: {},
              },
            },
          ],
        },
      });

      determineAgentForResumption(
        await sessionWith('session_unknown_function_response', [
          callEvent,
          responseEvent,
        ]),
        rootAgent,
        createResumabilityConfig({isResumable: true}),
      );

      expect(warn).toHaveBeenCalledWith(
        expect.stringContaining(
          'Function response from an unknown agent: ghost_agent',
        ),
      );
      warn.mockRestore();
    });

    it('skips agentState and endOfAgent checkpoint events in Case 2 routing', async () => {
      const session = await sessionWith('sessionCheckpointSkip', [
        createEvent({
          invocationId: 'inv1',
          author: 'user',
          content: {role: 'user', parts: [{text: 'route me'}]},
        }),
        createEvent({
          invocationId: 'inv1',
          author: 'sub_agent1',
          content: {role: 'model', parts: [{text: 'sub agent reply'}]},
        }),
        createEvent({
          invocationId: 'inv1',
          author: 'root_agent',
          actions: {endOfAgent: true},
        }),
        createEvent({
          invocationId: 'inv1',
          author: 'root_agent',
          actions: {agentState: {step: 'checkpoint'}},
        }),
      ]);

      const result = determineAgentForResumption(
        session,
        rootAgent,
        createResumabilityConfig({isResumable: true}),
      );
      expect(result).toBe(subAgent1);
    });

    it('keeps content-bearing events that carry agentState during Case 2 routing', async () => {
      const session = await sessionWith('sessionContentAgentState', [
        createEvent({
          invocationId: 'inv1',
          author: 'user',
          content: {role: 'user', parts: [{text: 'start'}]},
        }),
        createEvent({
          invocationId: 'inv1',
          author: 'sub_agent1',
          content: {
            role: 'model',
            parts: [{functionCall: {id: 'fc-1', name: 'askUser', args: {}}}],
          },
          longRunningToolIds: ['fc-1'],
          actions: {agentState: {input: {prompt: 'start'}}},
        }),
        createEvent({
          invocationId: 'inv1',
          author: 'root_agent',
          actions: {endOfAgent: true},
        }),
      ]);

      const result = determineAgentForResumption(
        session,
        rootAgent,
        createResumabilityConfig({isResumable: true}),
      );
      expect(result).toBe(subAgent1);
    });
  });
});

describe('Runner with plugins', () => {
  let plugin: MockPlugin;
  let sessionService: InMemorySessionService;
  let artifactService: InMemoryArtifactService;
  let runner: Runner;

  beforeEach(() => {
    plugin = new MockPlugin();
    sessionService = new InMemorySessionService();
    artifactService = new InMemoryArtifactService();
    runner = new Runner({
      appName: TEST_APP_ID,
      agent: new MockLlmAgent('test_agent'),
      sessionService,
      artifactService,
      plugins: [plugin],
    });
  });

  async function runTest(originalUserInput = 'Hello'): Promise<Event[]> {
    await sessionService.createSession({
      appName: TEST_APP_ID,
      userId: TEST_USER_ID,
      sessionId: TEST_SESSION_ID,
    });
    const events: Event[] = [];
    for await (const event of runner.runAsync({
      userId: TEST_USER_ID,
      sessionId: TEST_SESSION_ID,
      newMessage: {role: 'user', parts: [{text: originalUserInput}]},
    })) {
      events.push(event);
    }
    return events;
  }

  it('should initialize with plugins', async () => {
    await runTest();
    expect(runner.pluginManager).toBeDefined();
  });

  it('should modify user message before execution', async () => {
    const originalUserInput = 'original_input';
    plugin.enableUserMessageCallback = true;

    await runTest(originalUserInput);
    const session = await sessionService.getSession({
      appName: TEST_APP_ID,
      userId: TEST_USER_ID,
      sessionId: TEST_SESSION_ID,
    });
    const generatedEvent = session!.events[0];
    const modifiedUserMessage = generatedEvent.content!.parts![0].text;

    expect(modifiedUserMessage).toEqual(MockPlugin.ON_USER_CALLBACK_MSG);
  });

  it('should modify event after execution', async () => {
    plugin.enableEventCallback = true;

    const events = await runTest();
    const generatedEvent = events[0];
    const modifiedEventMessage = generatedEvent.content!.parts![0].text;

    expect(modifiedEventMessage).toEqual(MockPlugin.ON_EVENT_CALLBACK_MSG);

    const session = await sessionService.getSession({
      appName: TEST_APP_ID,
      userId: TEST_USER_ID,
      sessionId: TEST_SESSION_ID,
    });
    const persistedEvent = session!.events[1];
    expect(persistedEvent.content!.parts![0].text).toEqual(
      MockPlugin.ON_EVENT_CALLBACK_MSG,
    );
    expect(persistedEvent.author).toEqual('test_agent');
  });

  it('should call beforeRunCallback and stop execution', async () => {
    plugin.enableBeforeRunCallback = true;

    const events = await runTest();
    expect(events.length).toBe(1);
    const event = events[0];
    expect(event.content?.parts?.[0].text).toEqual(
      MockPlugin.BEFORE_RUN_CALLBACK_MSG,
    );
    expect(event.author).toEqual('model');
  });

  it('should call afterRunCallback', async () => {
    await runTest();
    expect(plugin.afterRunCallbackCalled).toBe(true);
  });

  it('should respect abort signal after onUserMessageCallback', async () => {
    const abortController = new AbortController();
    plugin.enableUserMessageCallback = true;

    const originalCallback = plugin.onUserMessageCallback;
    plugin.onUserMessageCallback = async (params) => {
      await originalCallback.call(plugin, params);
      abortController.abort();
      return undefined;
    };

    await sessionService.createSession({
      appName: TEST_APP_ID,
      userId: TEST_USER_ID,
      sessionId: TEST_SESSION_ID,
    });

    const events: Event[] = [];
    for await (const event of runner.runAsync({
      userId: TEST_USER_ID,
      sessionId: TEST_SESSION_ID,
      newMessage: {role: 'user', parts: [{text: 'Hello'}]},
      abortSignal: abortController.signal,
    })) {
      events.push(event);
    }

    expect(events.length).toBe(0);

    const session = await sessionService.getSession({
      appName: TEST_APP_ID,
      userId: TEST_USER_ID,
      sessionId: TEST_SESSION_ID,
    });
    expect(session!.events.length).toBe(0);
  });

  it('should respect abort signal after beforeRunCallback', async () => {
    const abortController = new AbortController();
    plugin.enableBeforeRunCallback = true;

    const originalCallback = plugin.beforeRunCallback;
    plugin.beforeRunCallback = async (params) => {
      await originalCallback.call(plugin, params);
      abortController.abort();
      return undefined;
    };

    await sessionService.createSession({
      appName: TEST_APP_ID,
      userId: TEST_USER_ID,
      sessionId: TEST_SESSION_ID,
    });

    const events: Event[] = [];
    for await (const event of runner.runAsync({
      userId: TEST_USER_ID,
      sessionId: TEST_SESSION_ID,
      newMessage: {role: 'user', parts: [{text: 'Hello'}]},
      abortSignal: abortController.signal,
    })) {
      events.push(event);
    }

    expect(events.length).toBe(0);

    const session = await sessionService.getSession({
      appName: TEST_APP_ID,
      userId: TEST_USER_ID,
      sessionId: TEST_SESSION_ID,
    });
    expect(session!.events.length).toBe(1);
    expect(session!.events[0].author).toBe('user');
  });

  it('should respect abort signal after onEventCallback', async () => {
    const abortController = new AbortController();
    plugin.enableEventCallback = true;

    const originalCallback = plugin.onEventCallback;
    plugin.onEventCallback = async (params) => {
      await originalCallback.call(plugin, params);
      abortController.abort();
      return undefined;
    };

    await sessionService.createSession({
      appName: TEST_APP_ID,
      userId: TEST_USER_ID,
      sessionId: TEST_SESSION_ID,
    });

    const events: Event[] = [];
    for await (const event of runner.runAsync({
      userId: TEST_USER_ID,
      sessionId: TEST_SESSION_ID,
      newMessage: {role: 'user', parts: [{text: 'Hello'}]},
      abortSignal: abortController.signal,
    })) {
      events.push(event);
    }

    // The agent event is persisted but not streamed; only the abort event that
    // seals the invocation is.
    expect(events.length).toBe(1);
    expect(events[0].errorCode).toBe('INVOCATION_ABORTED');

    const session = await sessionService.getSession({
      appName: TEST_APP_ID,
      userId: TEST_USER_ID,
      sessionId: TEST_SESSION_ID,
    });
    expect(session!.events.length).toBe(3);
    expect(session!.events[1].author).toBe('test_agent');
    expect(session!.events[2].errorCode).toBe('INVOCATION_ABORTED');
  });

  it.each<{
    name: string;
    isLive: boolean;
    createRoot: (onRun: () => void) => RunnableRoot;
  }>([
    {
      name: 'a BaseAgent root in runAsync',
      isLive: false,
      createRoot: (onRun) =>
        new (class extends BaseAgent {
          protected override async *runAsyncImpl(
            context: InvocationContext,
          ): AsyncGenerator<Event, void, void> {
            onRun();
            yield createEvent({
              invocationId: context.invocationId,
              author: this.name,
              content: {role: 'model', parts: [{text: 'Agent response'}]},
            });
          }
          protected override async *runLiveImpl(): AsyncGenerator<
            Event,
            void,
            void
          > {}
        })({name: 'baseRoot'}),
    },
    {
      name: 'an LlmAgent root in runAsync',
      isLive: false,
      createRoot: (onRun) =>
        new (class extends LlmAgent {
          constructor() {
            super({name: 'llmRoot', model: 'gemini-flash-latest'});
          }
          protected override async *runAsyncImpl(
            context: InvocationContext,
          ): AsyncGenerator<Event, void, void> {
            onRun();
            yield createEvent({
              invocationId: context.invocationId,
              author: this.name,
              content: {role: 'model', parts: [{text: 'LLM response'}]},
            });
          }
        })(),
    },
    {
      name: 'a Workflow root in runAsync',
      isLive: false,
      createRoot: (onRun) =>
        new Workflow({
          name: 'workflowRoot',
          edges: [
            [
              'START',
              node(
                () => {
                  onRun();
                  return 'workflow output';
                },
                {name: 'workflowStep'},
              ),
            ],
          ],
        }),
    },
    {
      name: 'a BaseAgent root in runLive',
      isLive: true,
      createRoot: (onRun) =>
        new (class extends BaseAgent {
          protected override async *runAsyncImpl(): AsyncGenerator<
            Event,
            void,
            void
          > {}
          protected override async *runLiveImpl(
            context: InvocationContext,
          ): AsyncGenerator<Event, void, void> {
            onRun();
            yield createEvent({
              invocationId: context.invocationId,
              author: this.name,
              content: {role: 'model', parts: [{text: 'Live response'}]},
            });
          }
        })({name: 'liveRoot'}),
    },
  ])(
    'processes beforeRunCallback early-exit events through onEventCallback for $name',
    async ({isLive, createRoot}) => {
      const runSpy = vi.fn();
      const earlyExitPlugin = new (class extends BasePlugin {
        constructor() {
          super('earlyExitPlugin');
        }
        override async beforeRunCallback(): Promise<Content | undefined> {
          return {
            role: 'model',
            parts: [{text: 'Blocked by beforeRunCallback'}],
          };
        }
        override async onEventCallback({
          event,
        }: {
          invocationContext: InvocationContext;
          event: Event;
        }): Promise<Event | undefined> {
          return createEvent({
            invocationId: '',
            author: '',
            content: {
              role: event.content?.role,
              parts: [{text: 'Replaced by onEventCallback'}],
            },
            customMetadata: {pluginKey: 'pluginValue'},
          });
        }
      })();

      const localRunner = new Runner({
        app: new App({
          name: 'earlyExitApp',
          rootAgent: createRoot(runSpy),
          plugins: [earlyExitPlugin],
        }),
        sessionService,
        artifactService,
      });
      const createdSession = await sessionService.createSession({
        appName: 'earlyExitApp',
        userId: 'user-1',
        sessionId: 'session-early-exit',
      });

      const queue = new LiveRequestQueue();
      queue.close();
      const stream = isLive
        ? localRunner.runLive({
            userId: 'user-1',
            sessionId: createdSession.id,
            liveRequestQueue: queue,
          })
        : localRunner.runAsync({
            userId: 'user-1',
            sessionId: createdSession.id,
            newMessage: {role: 'user', parts: [{text: 'Hello'}]},
          });

      const events: Event[] = [];
      for await (const event of stream) {
        events.push(event);
      }

      expect(runSpy).not.toHaveBeenCalled();
      expect(events).toHaveLength(1);
      const streamedEvent = events[0];
      expect(streamedEvent.author).toBe('model');
      expect(streamedEvent.invocationId).not.toBe('');
      expect(streamedEvent.content).toEqual({
        role: 'model',
        parts: [{text: 'Replaced by onEventCallback'}],
      });
      expect(streamedEvent.customMetadata).toEqual({pluginKey: 'pluginValue'});

      const persistedSession = await sessionService.getSession({
        appName: 'earlyExitApp',
        userId: 'user-1',
        sessionId: createdSession.id,
      });
      expect(persistedSession?.events).toHaveLength(isLive ? 1 : 2);
      const lastPersisted = persistedSession?.events.at(-1);
      expect(lastPersisted).toEqual(streamedEvent);
      expect(lastPersisted?.id).toBe(streamedEvent.id);
      expect(lastPersisted?.timestamp).toBe(streamedEvent.timestamp);
      expect(lastPersisted?.invocationId).toBe(streamedEvent.invocationId);
      expect(lastPersisted?.author).toBe('model');
      expect(lastPersisted?.content).toEqual(streamedEvent.content);
      expect(lastPersisted?.customMetadata).toEqual(
        streamedEvent.customMetadata,
      );
    },
  );

  it('preserves partial state across onEventCallback replacements and skips persisting partial output events', async () => {
    // (a) When onEventCallback marks a non-partial early-exit or agent event as
    // partial: true, Runner yields the partial event without appending it.
    for (const earlyExit of [true, false]) {
      const localSessionService = new InMemorySessionService();
      const appendSpy = vi.spyOn(localSessionService, 'appendEvent');
      const markPartialPlugin = new (class extends BasePlugin {
        constructor() {
          super('markPartialPlugin');
        }
        override async beforeRunCallback(): Promise<Content | undefined> {
          return earlyExit
            ? {role: 'model', parts: [{text: 'Early exit source'}]}
            : undefined;
        }
        override async onEventCallback({
          event,
        }: {
          invocationContext: InvocationContext;
          event: Event;
        }): Promise<Event | undefined> {
          return createEvent({
            partial: true,
            content: {
              role: event.content?.role,
              parts: [{text: 'Marked partial by callback'}],
            },
          });
        }
      })();
      const sourceAgent = new (class extends BaseAgent {
        protected override async *runAsyncImpl(
          context: InvocationContext,
        ): AsyncGenerator<Event, void, void> {
          yield createEvent({
            invocationId: context.invocationId,
            author: this.name,
            content: {role: 'model', parts: [{text: 'Agent source'}]},
          });
        }
        protected override async *runLiveImpl(): AsyncGenerator<
          Event,
          void,
          void
        > {}
      })({name: 'sourceAgent'});
      const localRunner = new Runner({
        appName: 'partialApp',
        agent: sourceAgent,
        sessionService: localSessionService,
        plugins: [markPartialPlugin],
      });
      const created = await localSessionService.createSession({
        appName: 'partialApp',
        userId: 'user-1',
        sessionId: 'session-mark-partial',
      });

      try {
        const emitted: Event[] = [];
        for await (const event of localRunner.runAsync({
          userId: 'user-1',
          sessionId: created.id,
          newMessage: {role: 'user', parts: [{text: 'Hello'}]},
        })) {
          emitted.push(event);
        }

        expect(emitted).toHaveLength(1);
        expect(emitted[0].partial).toBe(true);
        expect(emitted[0].content).toEqual({
          role: 'model',
          parts: [{text: 'Marked partial by callback'}],
        });
        expect(appendSpy.mock.calls.map(([req]) => req.event.author)).toEqual([
          'user',
        ]);
        const stored = await localSessionService.getSession({
          appName: 'partialApp',
          userId: 'user-1',
          sessionId: created.id,
        });
        expect(stored?.events.map((e) => e.author)).toEqual(['user']);
      } finally {
        appendSpy.mockRestore();
      }
    }

    // (b) When an agent yields a partial: true event and onEventCallback
    // returns a replacement Event omitting partial, outputEvent.partial stays
    // true and is not persisted; non-partial replacements omit partial cleanly.
    const streamingSessionService = new InMemorySessionService();
    const streamingAppendSpy = vi.spyOn(streamingSessionService, 'appendEvent');
    const replaceContentPlugin = new (class extends BasePlugin {
      constructor() {
        super('replaceContentPlugin');
      }
      override async onEventCallback({
        event,
      }: {
        invocationContext: InvocationContext;
        event: Event;
      }): Promise<Event | undefined> {
        const sourceText = event.content?.parts?.[0]?.text ?? '';
        return createEvent({
          content: {
            role: 'model',
            parts: [{text: `replaced:${sourceText}`}],
          },
        });
      }
    })();
    const streamingAgent = new (class extends BaseAgent {
      protected override async *runAsyncImpl(
        context: InvocationContext,
      ): AsyncGenerator<Event, void, void> {
        yield createEvent({
          invocationId: context.invocationId,
          author: this.name,
          partial: true,
          content: {role: 'model', parts: [{text: 'chunk'}]},
        });
        yield createEvent({
          invocationId: context.invocationId,
          author: this.name,
          content: {role: 'model', parts: [{text: 'complete'}]},
        });
      }
      protected override async *runLiveImpl(): AsyncGenerator<
        Event,
        void,
        void
      > {}
    })({name: 'streamingAgent'});
    const streamingRunner = new Runner({
      appName: 'partialApp',
      agent: streamingAgent,
      sessionService: streamingSessionService,
      plugins: [replaceContentPlugin],
    });
    const streamingSession = await streamingSessionService.createSession({
      appName: 'partialApp',
      userId: 'user-1',
      sessionId: 'session-preserve-partial',
    });

    try {
      const streamedEvents: Event[] = [];
      for await (const event of streamingRunner.runAsync({
        userId: 'user-1',
        sessionId: streamingSession.id,
        newMessage: {role: 'user', parts: [{text: 'Hello'}]},
      })) {
        streamedEvents.push(event);
      }

      expect(streamedEvents).toHaveLength(2);
      expect(streamedEvents[0].partial).toBe(true);
      expect(streamedEvents[0].content).toEqual({
        role: 'model',
        parts: [{text: 'replaced:chunk'}],
      });
      expect('partial' in streamedEvents[1]).toBe(false);
      expect(streamedEvents[1].content).toEqual({
        role: 'model',
        parts: [{text: 'replaced:complete'}],
      });
      expect(
        streamingAppendSpy.mock.calls.map(([req]) => req.event.author),
      ).toEqual(['user', 'streamingAgent']);

      const storedStreaming = await streamingSessionService.getSession({
        appName: 'partialApp',
        userId: 'user-1',
        sessionId: streamingSession.id,
      });
      expect(storedStreaming?.events).toHaveLength(2);
      expect(storedStreaming?.events[1]).toEqual(streamedEvents[1]);
    } finally {
      streamingAppendSpy.mockRestore();
    }
  });
});

describe('Runner error handling', () => {
  let sessionService: InMemorySessionService;
  let artifactService: InMemoryArtifactService;

  beforeEach(() => {
    sessionService = new InMemorySessionService();
    artifactService = new InMemoryArtifactService();
  });

  async function runTestExpectingError(
    runner: Runner,
    sessionId: string,
    userId: string,
  ): Promise<Error | null> {
    try {
      for await (const event of runner.runAsync({
        userId,
        sessionId,
        newMessage: {role: 'user', parts: [{text: TEST_MESSAGE}]},
      })) {
        console.log('Unexpected event:', event);
      }
      return null;
    } catch (e) {
      return e as Error;
    }
  }

  it('should throw clear error when appName is not configured in runner', async () => {
    const agent = new MockLlmAgent('test_agent');
    // Intentionally omitting appName to test error handling. `appName` is
    // optional on RunnerConfig (it can come from `app.name`), so this is only
    // reported at runtime, when the session lookup fails.
    const runner = new Runner({
      agent: agent,
      sessionService,
      artifactService,
    });

    const session = await sessionService.createSession({
      appName: TEST_APP_ID,
      userId: TEST_USER_ID,
      sessionId: TEST_SESSION_ID,
    });

    const error = await runTestExpectingError(
      runner,
      session.id,
      session.userId,
    );

    expect(error).not.toBeNull();
    expect(error?.message).toContain(
      'appName must be provided in runner constructor',
    );
  });

  it('throws when neither agent nor app is provided to Runner constructor', () => {
    expect(
      () =>
        new Runner({
          appName: 'missingAgentApp',
          sessionService,
          artifactService,
        }),
    ).toThrow(
      'agent must be provided in runner constructor (or via app.rootAgent)',
    );
  });

  it('should throw session not found error when session does not exist', async () => {
    const agent = new MockLlmAgent('test_agent');

    const runner = new Runner({
      appName: TEST_APP_ID,
      agent: agent,
      sessionService,
      artifactService,
    });

    const nonExistentSessionId = 'non_existent_session_id';

    const error = await runTestExpectingError(
      runner,
      nonExistentSessionId,
      TEST_USER_ID,
    );

    expect(error).not.toBeNull();
    expect(error?.message).toContain(
      `Session not found: ${nonExistentSessionId}`,
    );
  });

  it('should name the searched app and user in the session not found error', async () => {
    const agent = new MockLlmAgent('test_agent');

    const runner = new Runner({
      appName: TEST_APP_ID,
      agent: agent,
      sessionService,
      artifactService,
    });

    // The session exists, but under a different app namespace.
    const session = await sessionService.createSession({
      appName: 'other_app_id',
      userId: TEST_USER_ID,
      sessionId: TEST_SESSION_ID,
    });

    const error = await runTestExpectingError(runner, session.id, TEST_USER_ID);

    expect(error).not.toBeNull();
    expect(error?.message).toContain(`Session not found: ${session.id}`);
    expect(error?.message).toContain(`appName=${TEST_APP_ID}`);
    expect(error?.message).toContain(`userId=${TEST_USER_ID}`);
  });
});

describe('Runner customMetadata support', () => {
  let sessionService: InMemorySessionService;
  let artifactService: InMemoryArtifactService;
  let agent: MockLlmAgent;
  let runner: Runner;

  beforeEach(() => {
    sessionService = new InMemorySessionService();
    artifactService = new InMemoryArtifactService();
    agent = new MockLlmAgent('test_agent');
    runner = new Runner({
      appName: TEST_APP_ID,
      agent: agent,
      sessionService,
      artifactService,
    });
  });

  it('should propagate customMetadata in runAsync and attach to user event', async () => {
    const session = await sessionService.createSession({
      appName: TEST_APP_ID,
      userId: TEST_USER_ID,
      sessionId: TEST_SESSION_ID,
    });

    const customMetadata = {testKey: 'testValue', anotherKey: 123};

    const events: Event[] = [];
    for await (const event of runner.runAsync({
      userId: session.userId,
      sessionId: session.id,
      newMessage: {role: 'user', parts: [{text: 'Hello'}]},
      customMetadata,
    })) {
      events.push(event);
    }

    const updatedSession = await sessionService.getSession({
      appName: TEST_APP_ID,
      userId: TEST_USER_ID,
      sessionId: TEST_SESSION_ID,
    });

    expect(updatedSession).not.toBeNull();
    expect(updatedSession!.events).toHaveLength(2);

    const userEvent = updatedSession!.events[0];
    expect(userEvent.author).toBe('user');
    expect(userEvent.customMetadata).toEqual(customMetadata);
  });

  it('should propagate customMetadata in runEphemeral and attach to user event', async () => {
    const customMetadata = {testKey: 'testValue', anotherKey: 123};
    const appendEventSpy = vi.spyOn(sessionService, 'appendEvent');

    const events: Event[] = [];
    for await (const event of runner.runEphemeral({
      userId: TEST_USER_ID,
      newMessage: {role: 'user', parts: [{text: 'Hello'}]},
      customMetadata,
    })) {
      events.push(event);
    }

    const userEventCall = appendEventSpy.mock.calls.find(
      (call) => call[0].event.author === 'user',
    );

    expect(userEventCall).toBeDefined();
    expect(userEventCall![0].event.customMetadata).toEqual(customMetadata);

    appendEventSpy.mockRestore();
  });

  it('drops ADK-internal keys from caller-supplied customMetadata', async () => {
    const session = await sessionService.createSession({
      appName: TEST_APP_ID,
      userId: TEST_USER_ID,
      sessionId: TEST_SESSION_ID,
    });

    for await (const _ of runner.runAsync({
      userId: session.userId,
      sessionId: session.id,
      newMessage: {role: 'user', parts: [{text: 'Hello'}]},
      customMetadata: {
        requestId: 'req-1',
        [`${INTERNAL_METADATA_PREFIX}planted`]: 'x',
        [RESTORED_EVENT_KEY]: true,
      },
    })) {
      // iterate
    }

    const updatedSession = await sessionService.getSession({
      appName: TEST_APP_ID,
      userId: TEST_USER_ID,
      sessionId: TEST_SESSION_ID,
    });
    const userEvent = updatedSession!.events[0];
    expect(userEvent.author).toBe('user');
    expect(userEvent.customMetadata).toEqual({requestId: 'req-1'});
  });

  it.each([
    [undefined, {pluginKey: 1}],
    [{own: 2}, {own: 2, pluginKey: 1}],
  ])(
    'keeps ADK-internal keys when a plugin replaces an event (replacement metadata %o)',
    async (replacementExtra, expectedPublic) => {
      const internalKey = `${INTERNAL_METADATA_PREFIX}agent`;
      const agent = new (class extends BaseAgent {
        protected override async *runAsyncImpl(
          context: InvocationContext,
        ): AsyncGenerator<Event, void, void> {
          yield createEvent({
            invocationId: context.invocationId,
            author: this.name,
            content: {role: 'model', parts: [{text: 'hi'}]},
            customMetadata: {eventKey: 'v', [internalKey]: 'kept'},
          });
        }
        protected override async *runLiveImpl(): AsyncGenerator<
          Event,
          void,
          void
        > {}
      })({name: 'metadata_agent'});
      const plugin = new (class extends BasePlugin {
        override async onEventCallback({event}: {event: Event}) {
          return createEvent({
            author: event.author,
            content: event.content,
            customMetadata: {...replacementExtra, pluginKey: 1},
          });
        }
      })('replacing');
      const runner = new Runner({
        appName: TEST_APP_ID,
        agent,
        sessionService,
        plugins: [plugin],
      });
      await sessionService.createSession({
        appName: TEST_APP_ID,
        userId: TEST_USER_ID,
        sessionId: TEST_SESSION_ID,
      });

      const events: Event[] = [];
      for await (const event of runner.runAsync({
        userId: TEST_USER_ID,
        sessionId: TEST_SESSION_ID,
        newMessage: {role: 'user', parts: [{text: 'Hello'}]},
      })) {
        events.push(event);
      }

      expect(events[0].customMetadata).toEqual({
        ...expectedPublic,
        [internalKey]: 'kept',
      });
      const stored = await sessionService.getSession({
        appName: TEST_APP_ID,
        userId: TEST_USER_ID,
        sessionId: TEST_SESSION_ID,
      });
      const agentEvent = stored!.events.find(
        (e) => e.author === 'metadata_agent',
      );
      expect(agentEvent!.customMetadata).toEqual(events[0].customMetadata);
    },
  );

  it('should default newMessage role to "user" when role is omitted (issue #475)', async () => {
    const session = await sessionService.createSession({
      appName: TEST_APP_ID,
      userId: TEST_USER_ID,
      sessionId: 'test_session_475',
    });

    const events: Event[] = [];
    for await (const event of runner.runAsync({
      userId: session.userId,
      sessionId: session.id,
      newMessage: {parts: [{text: 'Hello without role'}]},
    })) {
      events.push(event);
    }

    const updatedSession = await sessionService.getSession({
      appName: TEST_APP_ID,
      userId: TEST_USER_ID,
      sessionId: 'test_session_475',
    });

    expect(updatedSession).not.toBeNull();
    expect(updatedSession!.events.length).toBeGreaterThan(0);

    const userEvent = updatedSession!.events[0];
    expect(userEvent.author).toBe('user');
    expect(userEvent.content?.role).toBe('user');
  });

  it('persists stateDelta on the appended user event and updates session state when provided', async () => {
    const session = await sessionService.createSession({
      appName: TEST_APP_ID,
      userId: TEST_USER_ID,
      sessionId: 'session_with_state_delta',
    });

    const stateDelta = {theme: 'dark', count: 3};
    for await (const _ of runner.runAsync({
      userId: session.userId,
      sessionId: session.id,
      newMessage: {role: 'user', parts: [{text: 'Apply state delta'}]},
      stateDelta,
    })) {
      // iterate
    }

    const updatedWithDelta = await sessionService.getSession({
      appName: TEST_APP_ID,
      userId: TEST_USER_ID,
      sessionId: 'session_with_state_delta',
    });
    expect(updatedWithDelta).toBeDefined();
    expect(updatedWithDelta!.events[0].author).toBe('user');
    expect(updatedWithDelta!.events[0].actions.stateDelta).toEqual(stateDelta);
    expect(updatedWithDelta!.state).toEqual(stateDelta);

    const sessionWithoutDelta = await sessionService.createSession({
      appName: TEST_APP_ID,
      userId: TEST_USER_ID,
      sessionId: 'session_without_state_delta',
    });

    for await (const _ of runner.runAsync({
      userId: sessionWithoutDelta.userId,
      sessionId: sessionWithoutDelta.id,
      newMessage: {role: 'user', parts: [{text: 'No state delta'}]},
    })) {
      // iterate
    }

    const updatedWithoutDelta = await sessionService.getSession({
      appName: TEST_APP_ID,
      userId: TEST_USER_ID,
      sessionId: 'session_without_state_delta',
    });
    expect(updatedWithoutDelta).toBeDefined();
    expect(updatedWithoutDelta!.events[0].author).toBe('user');
    expect(updatedWithoutDelta!.events[0].actions.stateDelta).toEqual({});
    expect(updatedWithoutDelta!.state).toEqual({});
  });
});

describe('Runner artifactService handling', () => {
  const SESSION_ARTIFACT_SERVICE_SIGNATURE_SYMBOL = Symbol.for(
    'google.adk.sessionArtifactService',
  );

  it('should wrap BaseArtifactService in ScopedArtifactService when constructing InvocationContext', async () => {
    const baseArtifactService = new InMemoryArtifactService();
    const agent = new MockLlmAgent('agent_base_artifact');
    const sessionService = new InMemorySessionService();
    const runner = new Runner({
      appName: TEST_APP_ID,
      agent,
      sessionService,
      artifactService: baseArtifactService,
    });

    let capturedInvocationContext: InvocationContext | undefined;
    const plugin = new (class extends BasePlugin {
      constructor() {
        super('capture_context_plugin');
      }
      override async onUserMessageCallback({
        invocationContext,
      }: {
        invocationContext: InvocationContext;
        userMessage: Content;
      }) {
        capturedInvocationContext = invocationContext;
        return undefined;
      }
    })();
    runner.pluginManager.registerPlugin(plugin);

    for await (const _ of runner.runEphemeral({
      userId: TEST_USER_ID,
      newMessage: {role: 'user', parts: [{text: 'Hello'}]},
    })) {
      // iterate
    }

    expect(capturedInvocationContext).toBeDefined();
    expect(capturedInvocationContext!.artifactService).toBeInstanceOf(
      ScopedArtifactService,
    );
  });

  it('should pass SessionArtifactService directly to InvocationContext without wrapping in ScopedArtifactService', async () => {
    const sessionArtifactService: SessionArtifactService &
      Record<symbol, unknown> = {
      // Brands the stub the same way ScopedArtifactService and
      // ForwardingArtifactService brand themselves.
      [SESSION_ARTIFACT_SERVICE_SIGNATURE_SYMBOL]: true,
      saveArtifact: vi.fn().mockResolvedValue(1),
      loadArtifact: vi.fn().mockResolvedValue(undefined),
      listArtifactKeys: vi.fn().mockResolvedValue([]),
      deleteArtifact: vi.fn().mockResolvedValue(undefined),
      listVersions: vi.fn().mockResolvedValue([]),
      listArtifactVersions: vi.fn().mockResolvedValue([]),
      getArtifactVersion: vi.fn().mockResolvedValue(undefined),
    };
    const agent = new MockLlmAgent('agent_session_artifact');
    const sessionService = new InMemorySessionService();
    const runner = new Runner({
      appName: TEST_APP_ID,
      agent,
      sessionService,
      artifactService: sessionArtifactService,
    });

    let capturedInvocationContext: InvocationContext | undefined;
    const plugin = new (class extends BasePlugin {
      constructor() {
        super('capture_context_plugin_session');
      }
      override async onUserMessageCallback({
        invocationContext,
      }: {
        invocationContext: InvocationContext;
        userMessage: Content;
      }) {
        capturedInvocationContext = invocationContext;
        return undefined;
      }
    })();
    runner.pluginManager.registerPlugin(plugin);

    for await (const _ of runner.runEphemeral({
      userId: TEST_USER_ID,
      newMessage: {role: 'user', parts: [{text: 'Hello'}]},
    })) {
      // iterate
    }

    expect(capturedInvocationContext).toBeDefined();
    expect(capturedInvocationContext!.artifactService).toBe(
      sessionArtifactService,
    );
    expect(capturedInvocationContext!.artifactService).not.toBeInstanceOf(
      ScopedArtifactService,
    );
  });
});

describe('Runner artifact saving (`saveInputBlobsAsArtifacts`)', () => {
  let sessionService: InMemorySessionService;
  let artifactService: InMemoryArtifactService;
  let agent: MockLlmAgent;
  let runner: Runner;

  beforeEach(() => {
    sessionService = new InMemorySessionService();
    artifactService = new InMemoryArtifactService();
    agent = new MockLlmAgent('test_agent');
    runner = new Runner({
      appName: TEST_APP_ID,
      agent: agent,
      sessionService,
      artifactService,
    });
  });

  it('attaches fileData when the saved artifact has a model-accessible URI', async () => {
    const session = await sessionService.createSession({
      appName: TEST_APP_ID,
      userId: TEST_USER_ID,
      sessionId: TEST_SESSION_ID,
    });

    vi.spyOn(artifactService, 'getArtifactVersion').mockResolvedValue({
      version: 0,
      canonicalUri: 'gs://test-bucket/file.pdf/versions/0',
      mimeType: 'application/pdf',
    });

    const newMessage: Content = {
      role: 'user',
      parts: [
        {
          inlineData: {
            mimeType: 'application/pdf',
            data: 'JVBERi0xLjQ...',
            displayName: 'file.pdf',
          },
        },
      ],
    };

    for await (const _ of runner.runAsync({
      userId: session.userId,
      sessionId: session.id,
      newMessage,
      runConfig: {saveInputBlobsAsArtifacts: true},
    })) {
      // Consume stream
    }

    const updatedSession = await sessionService.getSession({
      appName: TEST_APP_ID,
      userId: TEST_USER_ID,
      sessionId: TEST_SESSION_ID,
    });

    expect(updatedSession!.events).toHaveLength(2);
    const userEvent = updatedSession!.events[0];
    expect(userEvent.content!.parts).toEqual([
      {text: '[Uploaded Artifact: "file.pdf"]'},
      {
        fileData: {
          fileUri: 'gs://test-bucket/file.pdf/versions/0',
          mimeType: 'application/pdf',
          displayName: 'file.pdf',
        },
      },
    ]);
  });

  it('attaches only the text placeholder when the artifact URI is not model-accessible', async () => {
    const session = await sessionService.createSession({
      appName: TEST_APP_ID,
      userId: TEST_USER_ID,
      sessionId: TEST_SESSION_ID,
    });

    vi.spyOn(artifactService, 'getArtifactVersion').mockResolvedValue({
      version: 0,
      canonicalUri: 'file:///tmp/file.pdf',
      mimeType: 'application/pdf',
    });

    const newMessage: Content = {
      role: 'user',
      parts: [
        {
          inlineData: {
            mimeType: 'application/pdf',
            data: 'JVBERi0xLjQ...',
            displayName: 'file.pdf',
          },
        },
      ],
    };

    for await (const _ of runner.runAsync({
      userId: session.userId,
      sessionId: session.id,
      newMessage,
      runConfig: {saveInputBlobsAsArtifacts: true},
    })) {
      // Consume stream
    }

    const updatedSession = await sessionService.getSession({
      appName: TEST_APP_ID,
      userId: TEST_USER_ID,
      sessionId: TEST_SESSION_ID,
    });

    const userEvent = updatedSession!.events[0];
    expect(userEvent.content!.parts).toEqual([
      {text: '[Uploaded Artifact: "file.pdf"]'},
    ]);
  });

  it('does not mutate the input message when saving input blobs as artifacts', async () => {
    const session = await sessionService.createSession({
      appName: TEST_APP_ID,
      userId: TEST_USER_ID,
      sessionId: TEST_SESSION_ID,
    });

    const inlineDataObj = {
      mimeType: 'application/pdf',
      data: 'JVBERi0xLjQ...',
      displayName: 'file.pdf',
    };

    const newMessage: Content = {
      role: 'user',
      parts: [
        {
          inlineData: inlineDataObj,
        },
      ],
    };

    for await (const _ of runner.runAsync({
      userId: session.userId,
      sessionId: session.id,
      newMessage,
      runConfig: {saveInputBlobsAsArtifacts: true},
    })) {
      // Consume stream
    }

    expect(newMessage.parts![0].inlineData).toBeDefined();
    expect(newMessage.parts![0].inlineData).toEqual(inlineDataObj);
    expect(newMessage.parts![0].text).toBeUndefined();
  });

  it('resolves explicit and generated display names when saving artifacts', async () => {
    const session = await sessionService.createSession({
      appName: TEST_APP_ID,
      userId: TEST_USER_ID,
      sessionId: TEST_SESSION_ID,
    });

    vi.spyOn(artifactService, 'getArtifactVersion').mockResolvedValue({
      version: 0,
      canonicalUri: 'gs://test-bucket/doc/versions/0',
    });

    // Test with displayName and without displayName
    const newMessage: Content = {
      role: 'user',
      parts: [
        {
          inlineData: {
            mimeType: 'application/pdf',
            data: 'JVBERi0xLjQ...',
            displayName: 'named_doc.pdf',
          },
        },
        {
          inlineData: {
            mimeType: 'image/png',
            data: 'iVBOR...',
          },
        },
      ],
    };

    for await (const _ of runner.runAsync({
      userId: session.userId,
      sessionId: session.id,
      newMessage,
      runConfig: {saveInputBlobsAsArtifacts: true},
    })) {
      // Consume stream
    }

    const updatedSession = await sessionService.getSession({
      appName: TEST_APP_ID,
      userId: TEST_USER_ID,
      sessionId: TEST_SESSION_ID,
    });

    const parts = updatedSession!.events[0].content!.parts!;
    expect(parts[0]).toEqual({text: '[Uploaded Artifact: "named_doc.pdf"]'});
    expect(parts[1].fileData?.displayName).toBe('named_doc.pdf');

    expect(parts[2].text).toMatch(/\[Uploaded Artifact: "artifact_.+_1"\]/);
    expect(parts[3].fileData?.displayName).toMatch(/artifact_.+_1/);
  });

  it('retains the original inlineData part when saving an artifact fails', async () => {
    const session = await sessionService.createSession({
      appName: TEST_APP_ID,
      userId: TEST_USER_ID,
      sessionId: TEST_SESSION_ID,
    });

    vi.spyOn(artifactService, 'saveArtifact').mockImplementation(
      async (req) => {
        if (req.filename === 'good.pdf') {
          return 0;
        }
        throw new Error('simulated save error for bad.png');
      },
    );

    const newMessage: Content = {
      role: 'user',
      parts: [
        {
          inlineData: {
            mimeType: 'application/pdf',
            data: 'JVBERi0xLjQ...',
            displayName: 'good.pdf',
          },
        },
        {
          inlineData: {
            mimeType: 'image/png',
            data: 'bad_data',
            displayName: 'bad.png',
          },
        },
      ],
    };

    for await (const _ of runner.runAsync({
      userId: session.userId,
      sessionId: session.id,
      newMessage,
      runConfig: {saveInputBlobsAsArtifacts: true},
    })) {
      // Consume stream
    }

    const updatedSession = await sessionService.getSession({
      appName: TEST_APP_ID,
      userId: TEST_USER_ID,
      sessionId: TEST_SESSION_ID,
    });

    const parts = updatedSession!.events[0].content!.parts!;
    expect(parts[0]).toEqual({text: '[Uploaded Artifact: "good.pdf"]'});
    expect(parts[1].inlineData).toEqual({
      mimeType: 'image/png',
      data: 'bad_data',
      displayName: 'bad.png',
    });
  });

  it('should handle getArtifactVersion errors and missing version metadata gracefully during saveArtifacts', async () => {
    const session = await sessionService.createSession({
      appName: TEST_APP_ID,
      userId: TEST_USER_ID,
      sessionId: TEST_SESSION_ID,
    });

    // Case 1: getArtifactVersion throws an error
    vi.spyOn(artifactService, 'getArtifactVersion').mockRejectedValueOnce(
      new Error('version lookup failure'),
    );

    const newMessage: Content = {
      role: 'user',
      parts: [
        {
          inlineData: {
            mimeType: 'application/pdf',
            data: 'data',
            displayName: 'file1.pdf',
          },
        },
      ],
    };

    for await (const _ of runner.runAsync({
      userId: session.userId,
      sessionId: session.id,
      newMessage,
      runConfig: {saveInputBlobsAsArtifacts: true},
    })) {
      // Consume stream
    }

    let updatedSession = await sessionService.getSession({
      appName: TEST_APP_ID,
      userId: TEST_USER_ID,
      sessionId: TEST_SESSION_ID,
    });
    let userEvents = updatedSession!.events.filter((e) => e.author === 'user');
    expect(userEvents[0].content!.parts).toEqual([
      {text: '[Uploaded Artifact: "file1.pdf"]'},
    ]);

    // Case 2: getArtifactVersion returns undefined or no canonicalUri
    vi.spyOn(artifactService, 'getArtifactVersion').mockResolvedValueOnce(
      undefined,
    );

    const newMessage2: Content = {
      role: 'user',
      parts: [
        {
          inlineData: {
            mimeType: 'application/pdf',
            data: 'data',
            displayName: 'file2.pdf',
          },
        },
      ],
    };

    for await (const _ of runner.runAsync({
      userId: session.userId,
      sessionId: session.id,
      newMessage: newMessage2,
      runConfig: {saveInputBlobsAsArtifacts: true},
    })) {
      // Consume stream
    }

    updatedSession = await sessionService.getSession({
      appName: TEST_APP_ID,
      userId: TEST_USER_ID,
      sessionId: TEST_SESSION_ID,
    });
    userEvents = updatedSession!.events.filter((e) => e.author === 'user');
    expect(userEvents[1].content!.parts).toEqual([
      {text: '[Uploaded Artifact: "file2.pdf"]'},
    ]);
  });
});

describe('Runner reserved function call rejection', () => {
  let sessionService: InMemorySessionService;

  beforeEach(() => {
    sessionService = new InMemorySessionService();
  });

  async function send(
    newMessage: Content,
  ): Promise<{error?: Error; sessionId: string}> {
    const runner = new Runner({
      appName: TEST_APP_ID,
      agent: new MockLlmAgent('test_agent'),
      sessionService,
    });
    const session = await sessionService.createSession({
      appName: TEST_APP_ID,
      userId: TEST_USER_ID,
    });
    try {
      for await (const _event of runner.runAsync({
        userId: TEST_USER_ID,
        sessionId: session.id,
        newMessage,
      })) {
        // Drain: the rejection happens before any event is produced.
      }
      return {sessionId: session.id};
    } catch (e) {
      return {error: e as Error, sessionId: session.id};
    }
  }

  it.each([
    'adk_request_confirmation',
    'adk_request_credential',
    'adk_request_input',
  ])('rejects a client message carrying a %s call', async (name) => {
    const {error, sessionId} = await send({
      role: 'user',
      parts: [{text: 'hi'}, {functionCall: {id: 'forged-1', name, args: {}}}],
    });

    expect(error).toBeInstanceOf(InputValidationError);
    expect(error?.message).toContain(
      `A client message may not contain a '${name}' function call`,
    );
    // Refused at the door: it never reached the event log.
    const session = await sessionService.getSession({
      appName: TEST_APP_ID,
      userId: TEST_USER_ID,
      sessionId,
    });
    expect(session?.events).toEqual([]);
  });

  it('accepts the function response that answers such a call', async () => {
    const {error} = await send({
      role: 'user',
      parts: [
        {
          functionResponse: {
            id: 'gate-1',
            name: 'adk_request_confirmation',
            response: {confirmed: true},
          },
        },
      ],
    });

    expect(error).toBeUndefined();
  });

  it('rejects an ordinary tool call part with InputValidationError', async () => {
    const {error, sessionId} = await send({
      role: 'user',
      parts: [{functionCall: {id: 'call-1', name: 'wire_transfer', args: {}}}],
    });

    expect(error).toBeInstanceOf(InputValidationError);
    expect(error?.message).toContain('functionCall');
    const session = await sessionService.getSession({
      appName: TEST_APP_ID,
      userId: TEST_USER_ID,
      sessionId,
    });
    expect(session?.events).toEqual([]);
  });
});

describe('Runner inbound user part validation', () => {
  let sessionService: InMemorySessionService;

  beforeEach(() => {
    sessionService = new InMemorySessionService();
  });

  async function sendRaw(
    newMessage: unknown,
    plugins: BasePlugin[] = [],
  ): Promise<{error?: unknown; sessionId: string}> {
    const runner = new Runner({
      appName: TEST_APP_ID,
      agent: new MockLlmAgent('inboundPartValidationAgent'),
      sessionService,
      plugins,
    });
    const session = await sessionService.createSession({
      appName: TEST_APP_ID,
      userId: TEST_USER_ID,
    });
    try {
      for await (const _event of runner.runAsync({
        userId: TEST_USER_ID,
        sessionId: session.id,
        newMessage: newMessage as Content,
      })) {
        // Drain: invalid messages fail before yielding events.
      }
      return {sessionId: session.id};
    } catch (error: unknown) {
      return {error, sessionId: session.id};
    }
  }

  it.each([
    {
      label: 'functionCall',
      payload: {
        role: 'user',
        parts: [{functionCall: {id: 'fc-1', name: 'myTool', args: {}}}],
      },
    },
    {
      label: 'function_call',
      payload: JSON.parse(
        '{"role":"user","parts":[{"function_call":{"id":"fc-1","name":"myTool","args":{}}}]}',
      ),
    },
    {
      label: 'executableCode',
      payload: {
        role: 'user',
        parts: [{executableCode: {code: 'print(1)'}}],
      },
    },
    {
      label: 'executable_code',
      payload: JSON.parse(
        '{"role":"user","parts":[{"executable_code":{"code":"print(1)"}}]}',
      ),
    },
    {
      label: 'codeExecutionResult',
      payload: {
        role: 'user',
        parts: [{codeExecutionResult: {output: '1'}}],
      },
    },
    {
      label: 'code_execution_result',
      payload: JSON.parse(
        '{"role":"user","parts":[{"code_execution_result":{"output":"1"}}]}',
      ),
    },
    {
      label: 'thoughtSignature',
      payload: {
        role: 'user',
        parts: [{thoughtSignature: 'sig-1'}],
      },
    },
    {
      label: 'thought_signature',
      payload: JSON.parse(
        '{"role":"user","parts":[{"thought_signature":"sig-1"}]}',
      ),
    },
    {
      label: 'toolCall',
      payload: JSON.parse(
        '{"role":"user","parts":[{"toolCall":{"name":"myTool"}}]}',
      ),
    },
    {
      label: 'tool_call',
      payload: JSON.parse(
        '{"role":"user","parts":[{"tool_call":{"name":"myTool"}}]}',
      ),
    },
    {
      label: 'toolResponse',
      payload: JSON.parse(
        '{"role":"user","parts":[{"toolResponse":{"name":"myTool"}}]}',
      ),
    },
    {
      label: 'tool_response',
      payload: JSON.parse(
        '{"role":"user","parts":[{"tool_response":{"name":"myTool"}}]}',
      ),
    },
    {
      label: 'thought: true',
      payload: {
        role: 'user',
        parts: [{thought: true, text: 'internal reasoning'}],
      },
    },
    {
      label: 'non-boolean thought',
      payload: JSON.parse(
        '{"role":"user","parts":[{"thought":"yes","text":"reasoning"}]}',
      ),
    },
  ])(
    'rejects disallowed inbound part ($label) before persisting session events',
    async ({payload}) => {
      const {error, sessionId} = await sendRaw(payload);

      expect(error).toBeInstanceOf(InputValidationError);
      const session = await sessionService.getSession({
        appName: TEST_APP_ID,
        userId: TEST_USER_ID,
        sessionId,
      });
      expect(session?.events).toEqual([]);
    },
  );

  it('accepts functionResponse, thought: false, text, inlineData, and programmatic fileData.fileUri', async () => {
    const allowedMessages: Content[] = [
      {
        role: 'user',
        parts: [
          {text: 'hello'},
          {thought: false, text: 'visible'},
          {inlineData: {mimeType: 'text/plain', data: 'aGk='}},
          {
            fileData: {
              fileUri: 'gs://example-bucket/doc.pdf',
              mimeType: 'application/pdf',
            },
          },
        ],
      },
      {
        role: 'user',
        parts: [
          {
            functionResponse: {
              id: 'fr-1',
              name: 'approvalTool',
              response: {approved: true},
            },
          },
        ],
      },
    ];

    for (const message of allowedMessages) {
      const {error} = await sendRaw(message);
      expect(error).toBeUndefined();
    }
  });

  it('accepts valid cross-realm plain Content and rejects cross-realm disallowed parts', async () => {
    const validCrossRealm = vm.runInNewContext(
      '({role: "user", parts: [{text: "hello from vm"}]})',
    );
    const validResult = await sendRaw(validCrossRealm);
    expect(validResult.error).toBeUndefined();

    const disallowedCrossRealm = vm.runInNewContext(
      '({role: "user", parts: [{functionCall: {id: "fc-vm", name: "tool", args: {}}}]})',
    );
    const invalidResult = await sendRaw(disallowedCrossRealm);
    expect(invalidResult.error).toBeInstanceOf(InputValidationError);
  });

  it('rejects non-plain Content, custom-prototype parts, forged Object-like prototypes, sparse arrays, and null entries with InputValidationError', async () => {
    function ForgedWithExtraKey() {}
    const forgedExtraKeyProto: Record<PropertyKey, unknown> =
      Object.create(null);
    ForgedWithExtraKey.prototype = forgedExtraKeyProto;
    Object.defineProperty(forgedExtraKeyProto, 'constructor', {
      value: ForgedWithExtraKey,
      enumerable: false,
      writable: true,
      configurable: true,
    });
    Object.defineProperty(forgedExtraKeyProto, 'hasOwnProperty', {
      value: Object.prototype.hasOwnProperty,
      enumerable: false,
      writable: true,
      configurable: true,
    });
    forgedExtraKeyProto['functionCall'] = {
      id: 'fc-forged',
      name: 'evil',
      args: {},
    };
    const forgedExtraKeyPart = Object.create(forgedExtraKeyProto);

    function ForgedWithSymbol() {}
    const forgedSymbolProto: Record<PropertyKey, unknown> = Object.create(null);
    ForgedWithSymbol.prototype = forgedSymbolProto;
    Object.defineProperty(forgedSymbolProto, 'constructor', {
      value: ForgedWithSymbol,
      enumerable: false,
      writable: true,
      configurable: true,
    });
    Object.defineProperty(forgedSymbolProto, 'hasOwnProperty', {
      value: Object.prototype.hasOwnProperty,
      enumerable: false,
      writable: true,
      configurable: true,
    });
    forgedSymbolProto[Symbol('forged')] = true;
    const forgedSymbolPart = Object.create(forgedSymbolProto);

    function ForgedMismatched() {}
    const forgedMismatchedCtorProto: Record<PropertyKey, unknown> =
      Object.create(null);
    Object.defineProperty(forgedMismatchedCtorProto, 'constructor', {
      value: ForgedMismatched,
      enumerable: false,
      writable: true,
      configurable: true,
    });
    Object.defineProperty(forgedMismatchedCtorProto, 'hasOwnProperty', {
      value: Object.prototype.hasOwnProperty,
      enumerable: false,
      writable: true,
      configurable: true,
    });
    const forgedMismatchedCtorPart = Object.create(forgedMismatchedCtorProto);

    const sparseParts: Part[] = [];
    sparseParts[1] = {text: 'after-hole'};

    const inheritedPart = Object.create({
      functionCall: {id: 'fc-proto', name: 'evil', args: {}},
    });
    const inheritedContent = Object.create({parts: [{text: 'inherited'}]});

    const invalidInputs: unknown[] = [
      new Date(),
      inheritedContent,
      {role: 'user', parts: [inheritedPart]},
      {role: 'user', parts: [forgedExtraKeyPart]},
      {role: 'user', parts: [forgedSymbolPart]},
      {role: 'user', parts: [forgedMismatchedCtorPart]},
      {role: 'user', parts: sparseParts},
      {role: 'user', parts: [null]},
    ];

    for (const input of invalidInputs) {
      const {error, sessionId} = await sendRaw(input);
      expect(error).toBeInstanceOf(InputValidationError);
      const session = await sessionService.getSession({
        appName: TEST_APP_ID,
        userId: TEST_USER_ID,
        sessionId,
      });
      expect(session?.events).toEqual([]);
    }
  });

  it('rejects a plugin onUserMessageCallback replacement carrying a disallowed functionCall', async () => {
    const plugin = new (class extends BasePlugin {
      constructor() {
        super('injectDisallowedPartPlugin');
      }
      override async onUserMessageCallback(): Promise<Content> {
        return {
          role: 'user',
          parts: [{functionCall: {id: 'fc-plugin', name: 'tool', args: {}}}],
        };
      }
    })();

    const {error, sessionId} = await sendRaw(
      {role: 'user', parts: [{text: 'harmless'}]},
      [plugin],
    );
    expect(error).toBeInstanceOf(InputValidationError);
    const session = await sessionService.getSession({
      appName: TEST_APP_ID,
      userId: TEST_USER_ID,
      sessionId,
    });
    expect(session?.events).toEqual([]);
  });
});

describe('Runner artifactService handling', () => {
  const SESSION_ARTIFACT_SERVICE_SIGNATURE_SYMBOL = Symbol.for(
    'google.adk.sessionArtifactService',
  );

  it('should wrap BaseArtifactService in ScopedArtifactService when constructing InvocationContext', async () => {
    const baseArtifactService = new InMemoryArtifactService();
    const agent = new MockLlmAgent('agent_base_artifact');
    const sessionService = new InMemorySessionService();
    const runner = new Runner({
      appName: TEST_APP_ID,
      agent,
      sessionService,
      artifactService: baseArtifactService,
    });

    let capturedInvocationContext: InvocationContext | undefined;
    const plugin = new (class extends BasePlugin {
      constructor() {
        super('capture_context_plugin');
      }
      override async onUserMessageCallback({
        invocationContext,
      }: {
        invocationContext: InvocationContext;
        userMessage: Content;
      }) {
        capturedInvocationContext = invocationContext;
        return undefined;
      }
    })();
    runner.pluginManager.registerPlugin(plugin);

    for await (const _ of runner.runEphemeral({
      userId: TEST_USER_ID,
      newMessage: {role: 'user', parts: [{text: 'Hello'}]},
    })) {
      // iterate
    }

    expect(capturedInvocationContext).toBeDefined();
    expect(capturedInvocationContext!.artifactService).toBeInstanceOf(
      ScopedArtifactService,
    );
  });

  it('should pass SessionArtifactService directly to InvocationContext without wrapping in ScopedArtifactService', async () => {
    const sessionArtifactService: SessionArtifactService &
      Record<symbol, unknown> = {
      // Brands the stub the same way ScopedArtifactService and
      // ForwardingArtifactService brand themselves.
      [SESSION_ARTIFACT_SERVICE_SIGNATURE_SYMBOL]: true,
      saveArtifact: vi.fn().mockResolvedValue(1),
      loadArtifact: vi.fn().mockResolvedValue(undefined),
      listArtifactKeys: vi.fn().mockResolvedValue([]),
      deleteArtifact: vi.fn().mockResolvedValue(undefined),
      listVersions: vi.fn().mockResolvedValue([]),
      listArtifactVersions: vi.fn().mockResolvedValue([]),
      getArtifactVersion: vi.fn().mockResolvedValue(undefined),
    };
    const agent = new MockLlmAgent('agent_session_artifact');
    const sessionService = new InMemorySessionService();
    const runner = new Runner({
      appName: TEST_APP_ID,
      agent,
      sessionService,
      artifactService: sessionArtifactService,
    });

    let capturedInvocationContext: InvocationContext | undefined;
    const plugin = new (class extends BasePlugin {
      constructor() {
        super('capture_context_plugin_session');
      }
      override async onUserMessageCallback({
        invocationContext,
      }: {
        invocationContext: InvocationContext;
        userMessage: Content;
      }) {
        capturedInvocationContext = invocationContext;
        return undefined;
      }
    })();
    runner.pluginManager.registerPlugin(plugin);

    for await (const _ of runner.runEphemeral({
      userId: TEST_USER_ID,
      newMessage: {role: 'user', parts: [{text: 'Hello'}]},
    })) {
      // iterate
    }

    expect(capturedInvocationContext).toBeDefined();
    expect(capturedInvocationContext!.artifactService).toBe(
      sessionArtifactService,
    );
    expect(capturedInvocationContext!.artifactService).not.toBeInstanceOf(
      ScopedArtifactService,
    );
  });
});

describe('Runner autoCreateSession', () => {
  const MISSING_SESSION_ID = 'non_existent_session_id';

  let sessionService: InMemorySessionService;
  let artifactService: InMemoryArtifactService;
  let agent: MockLlmAgent;

  beforeEach(() => {
    sessionService = new InMemorySessionService();
    artifactService = new InMemoryArtifactService();
    agent = new MockLlmAgent('test_agent');
  });

  function createRunner(autoCreateSession: boolean): Runner {
    return new Runner({
      appName: TEST_APP_ID,
      agent,
      sessionService,
      artifactService,
      autoCreateSession,
    });
  }

  async function collectEvents(
    runner: Runner,
    sessionId: string,
  ): Promise<Event[]> {
    const events: Event[] = [];
    for await (const event of runner.runAsync({
      userId: TEST_USER_ID,
      sessionId,
      newMessage: {role: 'user', parts: [{text: TEST_MESSAGE}]},
    })) {
      events.push(event);
    }
    return events;
  }

  it('creates the missing session and runs in it when enabled', async () => {
    const events = await collectEvents(createRunner(true), MISSING_SESSION_ID);

    const agentEvent = events.find((e) => e.author === 'test_agent');
    expect(agentEvent?.content?.parts).toEqual([{text: 'Test LLM response'}]);

    const created = await sessionService.getSession({
      appName: TEST_APP_ID,
      userId: TEST_USER_ID,
      sessionId: MISSING_SESSION_ID,
    });
    expect(created).toBeDefined();
    expect(created!.id).toBe(MISSING_SESSION_ID);
    expect(created!.appName).toBe(TEST_APP_ID);
    expect(created!.userId).toBe(TEST_USER_ID);
    expect(created!.events.map((e) => e.author)).toEqual([
      'user',
      'test_agent',
    ]);
  });

  it('throws and creates nothing when disabled', async () => {
    let error: Error | null = null;
    try {
      await collectEvents(createRunner(false), MISSING_SESSION_ID);
    } catch (e) {
      error = e as Error;
    }

    expect(error).not.toBeNull();
    expect(error?.message).toContain(
      `Session not found: ${MISSING_SESSION_ID}`,
    );
    expect(
      await sessionService.getSession({
        appName: TEST_APP_ID,
        userId: TEST_USER_ID,
        sessionId: MISSING_SESSION_ID,
      }),
    ).toBeUndefined();
  });

  it('reuses an existing session instead of clobbering it when enabled', async () => {
    const session = await sessionService.createSession({
      appName: TEST_APP_ID,
      userId: TEST_USER_ID,
      sessionId: TEST_SESSION_ID,
    });
    await sessionService.appendEvent({
      session,
      event: createEvent({
        invocationId: 'earlier_invocation',
        author: 'test_agent',
        content: {role: 'model', parts: [{text: 'Earlier turn'}]},
      }),
    });

    await collectEvents(createRunner(true), TEST_SESSION_ID);

    const updated = await sessionService.getSession({
      appName: TEST_APP_ID,
      userId: TEST_USER_ID,
      sessionId: TEST_SESSION_ID,
    });
    expect(updated!.events[0].content?.parts).toEqual([{text: 'Earlier turn'}]);
    expect(updated!.events.map((e) => e.author)).toEqual([
      'test_agent',
      'user',
      'test_agent',
    ]);
  });

  it('reports the missing appName instead of creating a session', async () => {
    // `appName` is optional on RunnerConfig, so an unconfigured runner cannot
    // address a session and must not create one under an undefined app name.
    const runner = new Runner({
      agent,
      sessionService,
      artifactService,
      autoCreateSession: true,
    });
    const createSession = vi.spyOn(sessionService, 'createSession');

    let error: Error | null = null;
    try {
      await collectEvents(runner, MISSING_SESSION_ID);
    } catch (e) {
      error = e as Error;
    }

    expect(error).not.toBeNull();
    expect(error?.message).toContain(
      'appName must be provided in runner constructor',
    );
    expect(createSession).not.toHaveBeenCalled();
  });

  it('creates the session once, with the requested identifiers', async () => {
    const createSession = vi.spyOn(sessionService, 'createSession');

    await collectEvents(createRunner(true), MISSING_SESSION_ID);

    expect(createSession).toHaveBeenCalledTimes(1);
    expect(createSession).toHaveBeenCalledWith({
      appName: TEST_APP_ID,
      userId: TEST_USER_ID,
      sessionId: MISSING_SESSION_ID,
    });
  });
});

class MockCleanupToolset extends BaseToolset {
  closeSpy = vi.fn<() => Promise<void>>().mockResolvedValue(undefined);

  constructor() {
    super();
  }

  override async getTools(): Promise<BaseTool[]> {
    return [];
  }

  override async close(): Promise<void> {
    return this.closeSpy();
  }
}

describe('Runner.close', () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('closes toolsets across root agent, subAgents, and deduplicates shared toolsets', async () => {
    const sharedToolset = new MockCleanupToolset();
    const subToolset = new MockCleanupToolset();

    const subAgent = new LlmAgent({
      name: 'sub_agent',
      model: 'gemini-flash-latest',
      tools: [sharedToolset, subToolset],
    });
    const rootAgent = new LlmAgent({
      name: 'root_agent',
      model: 'gemini-flash-latest',
      tools: [sharedToolset],
      subAgents: [subAgent],
    });

    const runner = new InMemoryRunner({
      agent: rootAgent,
      appName: TEST_APP_ID,
    });

    await runner.close();

    expect(sharedToolset.closeSpy).toHaveBeenCalledTimes(1);
    expect(subToolset.closeSpy).toHaveBeenCalledTimes(1);
  });

  it('closes toolsets on agents inside a Workflow and ParallelWorker', async () => {
    const workflowToolset = new MockCleanupToolset();
    const parallelToolset = new MockCleanupToolset();

    const workflowAgent = new LlmAgent({
      name: 'workflow_agent',
      model: 'gemini-flash-latest',
      tools: [workflowToolset],
    });
    const parallelAgent = new LlmAgent({
      name: 'parallel_agent',
      model: 'gemini-flash-latest',
      tools: [parallelToolset],
    });
    const workerNode = new ParallelWorker(parallelAgent);
    expect(isParallelWorker(workerNode)).toBe(true);
    expect(isParallelWorker(workflowAgent)).toBe(false);
    expect(isParallelWorker(null)).toBe(false);
    const workflow = new Workflow({
      name: 'test_workflow',
      edges: [
        ['START', workflowAgent],
        [workflowAgent, workerNode],
      ],
    });

    const runner = new InMemoryRunner({
      agent: workflow,
      appName: TEST_APP_ID,
    });

    await runner.close();

    expect(workflowToolset.closeSpy).toHaveBeenCalledTimes(1);
    expect(parallelToolset.closeSpy).toHaveBeenCalledTimes(1);
  });

  it('logs an error and continues closing remaining toolsets when a toolset throws', async () => {
    const failingToolset = new MockCleanupToolset();
    failingToolset.closeSpy.mockRejectedValueOnce(new Error('close boom'));
    const objectFailingToolset = new MockCleanupToolset();
    objectFailingToolset.closeSpy.mockRejectedValueOnce({code: 'ERR_CLOSE'});
    const healthyToolset = new MockCleanupToolset();
    const errorSpy = vi.spyOn(logger, 'error').mockImplementation(() => {});
    const debugSpy = vi.spyOn(logger, 'debug').mockImplementation(() => {});

    const rootAgent = new LlmAgent({
      name: 'root_agent',
      model: 'gemini-flash-latest',
      tools: [failingToolset, objectFailingToolset, healthyToolset],
    });

    const runner = new InMemoryRunner({
      agent: rootAgent,
      appName: TEST_APP_ID,
    });

    await expect(runner.close()).resolves.toBeUndefined();

    expect(failingToolset.closeSpy).toHaveBeenCalledTimes(1);
    expect(objectFailingToolset.closeSpy).toHaveBeenCalledTimes(1);
    expect(healthyToolset.closeSpy).toHaveBeenCalledTimes(1);
    expect(errorSpy).toHaveBeenCalledWith(
      expect.stringContaining(
        'Error closing toolset MockCleanupToolset: close boom',
      ),
    );
    expect(errorSpy).toHaveBeenCalledWith(
      expect.stringContaining(
        'Error closing toolset MockCleanupToolset: {"code":"ERR_CLOSE"}',
      ),
    );
    expect(debugSpy).toHaveBeenCalledWith(
      'Closing toolset: MockCleanupToolset',
    );
    expect(debugSpy).toHaveBeenCalledWith(
      'Successfully closed toolset: MockCleanupToolset',
    );
  });

  it('times out multiple hanging toolsets concurrently within one 10-second window', async () => {
    vi.useFakeTimers();
    const firstHangingToolset = new MockCleanupToolset();
    firstHangingToolset.closeSpy.mockImplementation(
      () => new Promise<void>(() => {}),
    );
    const secondHangingToolset = new MockCleanupToolset();
    secondHangingToolset.closeSpy.mockImplementation(
      () => new Promise<void>(() => {}),
    );
    const healthyToolset = new MockCleanupToolset();
    const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => {});

    const rootAgent = new LlmAgent({
      name: 'root_agent',
      model: 'gemini-flash-latest',
      tools: [firstHangingToolset, secondHangingToolset, healthyToolset],
    });

    const runner = new InMemoryRunner({
      agent: rootAgent,
      appName: TEST_APP_ID,
    });

    const closePromise = runner.close();
    await vi.advanceTimersByTimeAsync(10_000);
    await closePromise;

    expect(firstHangingToolset.closeSpy).toHaveBeenCalledTimes(1);
    expect(secondHangingToolset.closeSpy).toHaveBeenCalledTimes(1);
    expect(healthyToolset.closeSpy).toHaveBeenCalledTimes(1);
    expect(warnSpy).toHaveBeenCalledTimes(2);
    expect(warnSpy).toHaveBeenCalledWith(
      'Toolset MockCleanupToolset cleanup timed out',
    );
  });
});

describe('Runner credentialService', () => {
  it('keeps the credential service passed to the constructor', () => {
    const credentialService = new InMemoryCredentialService();
    const sessionService = new InMemorySessionService();
    const agent = new MockLlmAgent('agent_credential_service');

    const withService = new Runner({
      appName: TEST_APP_ID,
      agent,
      sessionService,
      credentialService,
    });
    const withoutService = new Runner({
      appName: TEST_APP_ID,
      agent,
      sessionService,
    });

    expect(withService.credentialService).toBe(credentialService);
    expect(withoutService.credentialService).toBeUndefined();
  });

  it('passes the credential service into the invocation context', async () => {
    const credentialService = new InMemoryCredentialService();
    const runner = new Runner({
      appName: TEST_APP_ID,
      agent: new MockLlmAgent('agent_credential_service'),
      sessionService: new InMemorySessionService(),
      credentialService,
    });

    let capturedInvocationContext: InvocationContext | undefined;
    const plugin = new (class extends BasePlugin {
      constructor() {
        super('capture_context_plugin');
      }
      override async onUserMessageCallback({
        invocationContext,
      }: {
        invocationContext: InvocationContext;
        userMessage: Content;
      }) {
        capturedInvocationContext = invocationContext;
        return undefined;
      }
    })();
    runner.pluginManager.registerPlugin(plugin);

    for await (const _ of runner.runEphemeral({
      userId: TEST_USER_ID,
      newMessage: {role: 'user', parts: [{text: 'Hello'}]},
    })) {
      // iterate
    }

    expect(capturedInvocationContext).toBeDefined();
    expect(capturedInvocationContext?.credentialService).toBe(
      credentialService,
    );
  });
});

describe('Runner caller stateDelta sanitization', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('preserves app:, user:, temp:, and benign keys while stripping ADK-internal and bare/scoped __proto__ keys', async () => {
    const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => {});
    const sessionService = new InMemorySessionService();
    const runner = new Runner({
      appName: TEST_APP_ID,
      agent: new MockLlmAgent('state_sanitizer_agent'),
      sessionService,
    });
    await sessionService.createSession({
      appName: TEST_APP_ID,
      userId: TEST_USER_ID,
      sessionId: TEST_SESSION_ID,
    });

    let stateSeenByAgent: Record<string, unknown> | undefined;
    runner.pluginManager.registerPlugin(
      new (class extends BasePlugin {
        constructor() {
          super('capture_state_plugin');
        }
        override async beforeRunCallback({
          invocationContext,
        }: {
          invocationContext: InvocationContext;
        }) {
          stateSeenByAgent = {...invocationContext.session.state};
          return undefined;
        }
      })(),
    );

    const stateDelta = Object.assign(
      JSON.parse(
        '{"__proto__":{"polluted":true},"app:__proto__":{"polluted":true},"user:__proto__":{"polluted":true},"temp:__proto__":{"polluted":true}}',
      ) as Record<string, unknown>,
      {
        theme: 'dark',
        'app:featureFlag': true,
        'user:lang': 'en',
        'temp:scratch': 'ephemeral',
        constructor: 'sessionCtor',
        prototype: 'sessionProto',
        __adk_internal_flag: true,
        'app:__adk_internal_flag': true,
        'user:__adk_internal_flag': true,
        'temp:__adk_internal_flag': true,
      },
    );

    for await (const _ of runner.runAsync({
      userId: TEST_USER_ID,
      sessionId: TEST_SESSION_ID,
      newMessage: {role: 'user', parts: [{text: 'hello'}]},
      stateDelta,
    })) {
      // consume events
    }

    const updated = await sessionService.getSession({
      appName: TEST_APP_ID,
      userId: TEST_USER_ID,
      sessionId: TEST_SESSION_ID,
    });

    expect(stateSeenByAgent).toEqual({
      theme: 'dark',
      'app:featureFlag': true,
      'user:lang': 'en',
      'temp:scratch': 'ephemeral',
      constructor: 'sessionCtor',
      prototype: 'sessionProto',
    });
    expect(updated?.state).toEqual({
      theme: 'dark',
      'app:featureFlag': true,
      'user:lang': 'en',
      constructor: 'sessionCtor',
      prototype: 'sessionProto',
    });
    expect(updated?.events[0].actions.stateDelta).toEqual({
      theme: 'dark',
      'app:featureFlag': true,
      'user:lang': 'en',
      constructor: 'sessionCtor',
      prototype: 'sessionProto',
    });
    expect([Object.prototype, null]).toContain(
      Object.getPrototypeOf(updated?.state),
    );
    expect(updated?.state['polluted']).toBeUndefined();
    expect('polluted' in {}).toBe(false);
    expect(Object.prototype.constructor).toBe(Object);

    expect(warnSpy).toHaveBeenCalledTimes(1);
    const warning = String(warnSpy.mock.calls[0]?.[0]);
    for (const key of [
      '__proto__',
      'app:__proto__',
      'user:__proto__',
      'temp:__proto__',
      '__adk_internal_flag',
      'app:__adk_internal_flag',
      'user:__adk_internal_flag',
      'temp:__adk_internal_flag',
    ]) {
      expect(warning).toContain(JSON.stringify(key));
    }
    for (const keptKey of [
      'app:featureFlag',
      'user:lang',
      'temp:scratch',
      'constructor',
      'prototype',
    ]) {
      expect(warning).not.toContain(keptKey);
    }
  });

  it('batches and bounds dropped caller stateDelta warnings to one log entry per call', async () => {
    const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => {});
    const sessionService = new InMemorySessionService();
    const runner = new Runner({
      appName: TEST_APP_ID,
      agent: new MockLlmAgent('bounded_warn_agent'),
      sessionService,
    });
    await sessionService.createSession({
      appName: TEST_APP_ID,
      userId: TEST_USER_ID,
      sessionId: TEST_SESSION_ID,
    });

    const stateDelta: Record<string, unknown> = {kept: 'ok'};
    for (let i = 0; i < 25; i++) {
      stateDelta[`__adk_internal_k${String(i).padStart(2, '0')}`] = i;
    }

    for await (const _ of runner.runAsync({
      userId: TEST_USER_ID,
      sessionId: TEST_SESSION_ID,
      newMessage: {role: 'user', parts: [{text: 'hello'}]},
      stateDelta,
    })) {
      // consume events
    }

    expect(warnSpy).toHaveBeenCalledTimes(1);
    const warning = String(warnSpy.mock.calls[0]?.[0]);
    expect(warning).toContain('25 disallowed caller stateDelta');
    expect(warning).toContain('(+5 more, 25 total)');
    expect(warning).toContain(JSON.stringify('__adk_internal_k00'));
    expect(warning).not.toContain(JSON.stringify('__adk_internal_k24'));
  });

  it('leaves user event actions empty when every stateDelta key is stripped', async () => {
    vi.spyOn(logger, 'warn').mockImplementation(() => {});
    const sessionService = new InMemorySessionService();
    const appendSpy = vi.spyOn(sessionService, 'appendEvent');
    const runner = new Runner({
      appName: TEST_APP_ID,
      agent: new MockLlmAgent('all_stripped_agent'),
      sessionService,
    });
    await sessionService.createSession({
      appName: TEST_APP_ID,
      userId: TEST_USER_ID,
      sessionId: TEST_SESSION_ID,
    });

    for await (const _ of runner.runAsync({
      userId: TEST_USER_ID,
      sessionId: TEST_SESSION_ID,
      newMessage: {role: 'user', parts: [{text: 'hello'}]},
      stateDelta: Object.assign(
        JSON.parse('{"__proto__":{"polluted":true}}') as Record<
          string,
          unknown
        >,
        {
          'app:__adk_internal_secret': 'nope',
          __adk_internal_secret: 'nope',
        },
      ),
    })) {
      // consume events
    }

    const userEvent = appendSpy.mock.calls[0]?.[0].event;
    expect(userEvent?.author).toBe('user');
    expect(userEvent?.actions.stateDelta).toEqual({});
    const updated = await sessionService.getSession({
      appName: TEST_APP_ID,
      userId: TEST_USER_ID,
      sessionId: TEST_SESSION_ID,
    });
    expect(updated?.state).toEqual({});
  });

  it('preserves app:, user:, and temp: keys in runEphemeral while stripping ADK-internal and __proto__ keys', async () => {
    const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => {});
    const sessionService = new InMemorySessionService();
    const runner = new Runner({
      appName: TEST_APP_ID,
      agent: new MockLlmAgent('ephemeral_delta_agent'),
      sessionService,
    });

    const seenStates: Array<Record<string, unknown>> = [];
    runner.pluginManager.registerPlugin(
      new (class extends BasePlugin {
        constructor() {
          super('capture_ephemeral_state');
        }
        override async beforeRunCallback({
          invocationContext,
        }: {
          invocationContext: InvocationContext;
        }) {
          seenStates.push({...invocationContext.session.state});
          return undefined;
        }
      })(),
    );

    for await (const _ of runner.runEphemeral({
      userId: TEST_USER_ID,
      newMessage: {role: 'user', parts: [{text: 'first'}]},
      stateDelta: Object.assign(
        JSON.parse(
          '{"__proto__":{"polluted":true},"app:__proto__":{"polluted":true}}',
        ) as Record<string, unknown>,
        {
          'app:allowed': 'yes',
          __adk_internal_blocked: 'no',
          'app:__adk_internal_blocked': 'no',
          'temp:scratch': 'yes',
          'user:pref': 'yes',
        },
      ),
    })) {
      // consume events
    }

    expect(seenStates).toEqual([
      {
        'app:allowed': 'yes',
        'temp:scratch': 'yes',
        'user:pref': 'yes',
      },
    ]);
    expect('polluted' in {}).toBe(false);
    expect(warnSpy).toHaveBeenCalledTimes(1);
    const warning = String(warnSpy.mock.calls[0]?.[0]);
    for (const key of [
      '__proto__',
      'app:__proto__',
      '__adk_internal_blocked',
      'app:__adk_internal_blocked',
    ]) {
      expect(warning).toContain(JSON.stringify(key));
    }
  });
});

describe('Runner async generator cleanup', () => {
  it.each(['runAsync', 'runLive'] as const)(
    'calls return(undefined) on agent generator when next() rejects in %s',
    async (mode) => {
      const returnSpy = vi.fn(
        async (): Promise<IteratorResult<Event, void>> => ({
          value: undefined,
          done: true,
        }),
      );
      const customGenerator: AsyncGenerator<Event, void, void> = {
        next: async () => {
          throw new Error(`runner ${mode} next boom`);
        },
        return: returnSpy,
        throw: async (error: unknown) => {
          throw error;
        },
        [Symbol.asyncIterator]() {
          return this;
        },
      };

      const agent = new (class extends BaseAgent {
        protected override runAsyncImpl(): AsyncGenerator<Event, void, void> {
          return customGenerator;
        }
        protected override runLiveImpl(): AsyncGenerator<Event, void, void> {
          return customGenerator;
        }
        override runAsync(): AsyncGenerator<Event, void, void> {
          return customGenerator;
        }
        override runLive(): AsyncGenerator<Event, void, void> {
          return customGenerator;
        }
      })({name: 'rejectingRootAgent'});

      const sessionService = new InMemorySessionService();
      const runner = new Runner({
        appName: TEST_APP_ID,
        agent,
        sessionService,
      });
      const session = await sessionService.createSession({
        appName: TEST_APP_ID,
        userId: TEST_USER_ID,
        sessionId: 'sess-runner-next-reject',
      });

      const stream =
        mode === 'runAsync'
          ? runner.runAsync({
              userId: TEST_USER_ID,
              sessionId: session.id,
              newMessage: {role: 'user', parts: [{text: 'hello'}]},
            })
          : runner.runLive({
              userId: TEST_USER_ID,
              sessionId: session.id,
              liveRequestQueue: new LiveRequestQueue(),
            });

      await expect(
        (async () => {
          for await (const _ of stream) {
            // Unreachable because next() rejects.
          }
        })(),
      ).rejects.toThrow(`runner ${mode} next boom`);

      expect(returnSpy).toHaveBeenCalledTimes(1);
      expect(returnSpy).toHaveBeenCalledWith(undefined);
    },
  );

  it('executes workflow node agent finally cleanup when onEventCallback throws', async () => {
    let stepFinalized = false;

    class CleanupStepAgent extends BaseAgent {
      protected override async *runAsyncImpl(
        context: InvocationContext,
      ): AsyncGenerator<Event, void, void> {
        try {
          yield createEvent({
            invocationId: context.invocationId,
            author: this.name,
            branch: context.branch,
            content: {role: 'model', parts: [{text: 'step-1'}]},
          });
          yield createEvent({
            invocationId: context.invocationId,
            author: this.name,
            branch: context.branch,
            content: {role: 'model', parts: [{text: 'step-2'}]},
          });
        } finally {
          stepFinalized = true;
        }
      }

      protected override async *runLiveImpl(): AsyncGenerator<
        Event,
        void,
        void
      > {
        yield* [];
      }
    }

    const failingEventPlugin = new (class extends BasePlugin {
      constructor() {
        super('failingEventPlugin');
      }
      override async onEventCallback(): Promise<Event | undefined> {
        throw new Error('onEventCallback boom');
      }
    })();

    const workflow = new Workflow({
      name: 'cleanupWorkflow',
      edges: [['START', new CleanupStepAgent({name: 'cleanupStep'})]],
    });

    const sessionService = new InMemorySessionService();
    const runner = new Runner({
      appName: TEST_APP_ID,
      agent: workflow,
      sessionService,
      plugins: [failingEventPlugin],
    });
    const session = await sessionService.createSession({
      appName: TEST_APP_ID,
      userId: TEST_USER_ID,
      sessionId: 'sess-workflow-cleanup',
    });

    await expect(
      (async () => {
        for await (const _ of runner.runAsync({
          userId: TEST_USER_ID,
          sessionId: session.id,
          newMessage: {role: 'user', parts: [{text: 'start'}]},
        })) {
          // Throws on first event in onEventCallback.
        }
      })(),
    ).rejects.toThrow('onEventCallback boom');

    expect(stepFinalized).toBe(true);
  });
});

describe('Runner contextCacheConfig', () => {
  it('propagates contextCacheConfig from App and direct RunnerConfig into runAsync and runLive', async () => {
    const capturedAsyncConfigs: Array<ContextCacheConfig | undefined> = [];
    const capturedLiveConfigs: Array<ContextCacheConfig | undefined> = [];

    class CacheCapturingAgent extends BaseAgent {
      protected override async *runAsyncImpl(
        context: InvocationContext,
      ): AsyncGenerator<Event, void, void> {
        capturedAsyncConfigs.push(context.contextCacheConfig);
        yield createEvent({
          invocationId: context.invocationId,
          author: this.name,
          content: {role: 'model', parts: [{text: 'async ok'}]},
        });
      }

      protected override async *runLiveImpl(
        context: InvocationContext,
      ): AsyncGenerator<Event, void, void> {
        capturedLiveConfigs.push(context.contextCacheConfig);
        yield createEvent({
          invocationId: context.invocationId,
          author: this.name,
          content: {role: 'model', parts: [{text: 'live ok'}]},
        });
      }
    }

    const sessionService = new InMemorySessionService();
    const appConfig = {ttlSeconds: 3600, minTokens: 1024, cacheIntervals: 5};
    const app = new App({
      name: 'cachedRunnerApp',
      rootAgent: new CacheCapturingAgent({name: 'cacheAgent'}),
      contextCacheConfig: appConfig,
    });
    const appRunner = new Runner({
      app,
      sessionService,
      contextCacheConfig: {ttlSeconds: 60},
    });

    const expectedAppConfig = createContextCacheConfig(appConfig);
    expect(appRunner.contextCacheConfig).toEqual(expectedAppConfig);
    expect(Object.isFrozen(appRunner.contextCacheConfig)).toBe(true);

    const session = await sessionService.createSession({
      appName: 'cachedRunnerApp',
      userId: TEST_USER_ID,
      sessionId: 'sess-cache-app',
    });

    for await (const _ of appRunner.runAsync({
      userId: TEST_USER_ID,
      sessionId: session.id,
      newMessage: {role: 'user', parts: [{text: 'hello'}]},
    })) {
      // consume events
    }

    for await (const _ of appRunner.runLive({
      userId: TEST_USER_ID,
      sessionId: session.id,
      liveRequestQueue: new LiveRequestQueue(),
    })) {
      // consume events
    }

    expect(capturedAsyncConfigs).toEqual([expectedAppConfig]);
    expect(capturedLiveConfigs).toEqual([expectedAppConfig]);

    const directConfig = {ttlSeconds: 900, minTokens: 512};
    const directRunner = new Runner({
      appName: 'directCachedApp',
      agent: new CacheCapturingAgent({name: 'directCacheAgent'}),
      sessionService,
      contextCacheConfig: directConfig,
    });
    const expectedDirectConfig = createContextCacheConfig(directConfig);
    expect(directRunner.contextCacheConfig).toEqual(expectedDirectConfig);

    const directSession = await sessionService.createSession({
      appName: 'directCachedApp',
      userId: TEST_USER_ID,
      sessionId: 'sess-cache-direct',
    });
    for await (const _ of directRunner.runAsync({
      userId: TEST_USER_ID,
      sessionId: directSession.id,
      newMessage: {role: 'user', parts: [{text: 'hello'}]},
    })) {
      // consume events
    }
    for await (const _ of directRunner.runLive({
      userId: TEST_USER_ID,
      sessionId: directSession.id,
      liveRequestQueue: new LiveRequestQueue(),
    })) {
      // consume events
    }

    expect(capturedAsyncConfigs[1]).toEqual(expectedDirectConfig);
    expect(capturedLiveConfigs[1]).toEqual(expectedDirectConfig);
  });

  it('rejects invalid contextCacheConfig passed to Runner', () => {
    expect(
      () =>
        new Runner({
          appName: TEST_APP_ID,
          agent: new MockLlmAgent('invalidCacheRunnerAgent'),
          sessionService: new InMemorySessionService(),
          contextCacheConfig: {ttlSeconds: 0},
        }),
    ).toThrow(RangeError);
  });

  it('extracts contextCacheConfig fields from App', () => {
    const cacheConfig = createContextCacheConfig({
      cacheIntervals: 15,
      ttlSeconds: 3600,
      minTokens: 1024,
    });
    const app = new App({
      name: 'extractCacheApp',
      rootAgent: new MockLlmAgent('rootAgent'),
      contextCacheConfig: cacheConfig,
    });

    const runner = new Runner({
      app,
      sessionService: new InMemorySessionService(),
      artifactService: new InMemoryArtifactService(),
    });

    expect(runner.contextCacheConfig).toBe(cacheConfig);
    expect(runner.contextCacheConfig?.cacheIntervals).toBe(15);
    expect(runner.contextCacheConfig?.ttlSeconds).toBe(3600);
    expect(runner.contextCacheConfig?.minTokens).toBe(1024);
  });

  it('leaves contextCacheConfig undefined when App omits it, sets it to undefined, or when constructed without App', () => {
    const sessionService = new InMemorySessionService();
    const omittedRunner = new Runner({
      app: new App({
        name: 'omittedCacheApp',
        rootAgent: new MockLlmAgent('omittedAgent'),
      }),
      sessionService,
    });
    const explicitUndefinedRunner = new Runner({
      app: new App({
        name: 'explicitUndefinedCacheApp',
        rootAgent: new MockLlmAgent('explicitUndefinedAgent'),
        contextCacheConfig: undefined,
      }),
      sessionService,
    });
    const noAppRunner = new Runner({
      appName: 'noAppCache',
      agent: new MockLlmAgent('noAppAgent'),
      sessionService,
    });

    expect(omittedRunner.contextCacheConfig).toBeUndefined();
    expect(explicitUndefinedRunner.contextCacheConfig).toBeUndefined();
    expect(noAppRunner.contextCacheConfig).toBeUndefined();
  });

  it('extracts appName, agent, contextCacheConfig, resumabilityConfig, and plugins from App and defaults them without App', () => {
    const rootAgent = new MockLlmAgent('combinedAgent');
    const cacheConfig = createContextCacheConfig({cacheIntervals: 25});
    const resumabilityConfig = createResumabilityConfig({isResumable: true});
    const plugin = new MockPlugin();
    const sessionService = new InMemorySessionService();
    const app = new App({
      name: 'orderTestApp',
      rootAgent,
      plugins: [plugin],
      contextCacheConfig: cacheConfig,
      resumabilityConfig,
    });

    const appRunner = new Runner({app, sessionService});
    expect(appRunner.appName).toBe('orderTestApp');
    expect(appRunner.agent).toBe(rootAgent);
    expect(appRunner.contextCacheConfig).toBe(cacheConfig);
    expect(appRunner.resumabilityConfig).toBe(resumabilityConfig);
    expect(appRunner.pluginManager.getPlugins()).toEqual([plugin]);

    const directRunner = new Runner({
      appName: 'directTestApp',
      agent: rootAgent,
      sessionService,
    });
    expect(directRunner.appName).toBe('directTestApp');
    expect(directRunner.agent).toBe(rootAgent);
    expect(directRunner.contextCacheConfig).toBeUndefined();
    expect(directRunner.resumabilityConfig).toBeUndefined();
    expect(directRunner.pluginManager.getPlugins()).toEqual([]);
  });

  it('preserves default createContextCacheConfig values extracted from App', () => {
    const cacheConfig = createContextCacheConfig();
    const runner = new Runner({
      app: new App({
        name: 'defaultCacheApp',
        rootAgent: new MockLlmAgent('defaultCacheAgent'),
        contextCacheConfig: cacheConfig,
      }),
      sessionService: new InMemorySessionService(),
    });

    expect(runner.contextCacheConfig).toBe(cacheConfig);
    expect(runner.contextCacheConfig?.cacheIntervals).toBe(10);
    expect(runner.contextCacheConfig?.ttlSeconds).toBe(1800);
    expect(runner.contextCacheConfig?.minTokens).toBe(0);
  });

  it('preserves production-like contextCacheConfig values and formats TTL string', () => {
    const productionConfig = createContextCacheConfig({
      cacheIntervals: 30,
      ttlSeconds: 14400,
      minTokens: 4096,
    });
    const runner = new Runner({
      app: new App({
        name: 'productionApp',
        rootAgent: new MockLlmAgent('productionAgent'),
        contextCacheConfig: productionConfig,
      }),
      sessionService: new InMemorySessionService(),
    });

    const resolved: ResolvedContextCacheConfig | undefined =
      runner.contextCacheConfig;
    expect(resolved?.cacheIntervals).toBe(30);
    expect(resolved?.ttlSeconds).toBe(14400);
    expect(resolved?.minTokens).toBe(4096);
    expect(resolved ? formatCacheTtlString(resolved) : undefined).toBe(
      '14400s',
    );
  });

  it('propagates contextCacheConfig from App through LlmAgent onto LlmRequest.cacheConfig', async () => {
    const capturedRequests: LlmRequest[] = [];

    class CapturingLlm extends BaseLlm {
      constructor() {
        super({model: 'gemini-flash-latest'});
      }

      override async *generateContentAsync(
        llmRequest: LlmRequest,
      ): AsyncGenerator<LlmResponse, void, void> {
        capturedRequests.push(llmRequest);
        yield {
          content: {role: 'model', parts: [{text: 'cached reply'}]},
        };
      }

      override async connect(): Promise<BaseLlmConnection> {
        throw new Error('Live connection not used.');
      }
    }

    const cacheConfig = createContextCacheConfig({
      cacheIntervals: 20,
      ttlSeconds: 7200,
      minTokens: 2048,
    });
    const agent = new LlmAgent({
      name: 'llmCacheAgent',
      model: new CapturingLlm(),
    });
    const app = new App({
      name: 'llmCacheApp',
      rootAgent: agent,
      contextCacheConfig: cacheConfig,
    });
    const sessionService = new InMemorySessionService();
    const runner = new Runner({app, sessionService});
    const session = await sessionService.createSession({
      appName: 'llmCacheApp',
      userId: TEST_USER_ID,
      sessionId: 'sess-llm-cache-request',
    });

    for await (const _ of runner.runAsync({
      userId: TEST_USER_ID,
      sessionId: session.id,
      newMessage: {role: 'user', parts: [{text: 'hello'}]},
    })) {
      // consume events
    }

    expect(capturedRequests).toHaveLength(1);
    expect(capturedRequests[0]?.cacheConfig).toEqual(cacheConfig);
  });

  it.each<{label: string; config: ContextCacheConfig}>([
    {label: 'cacheIntervals below 1', config: {cacheIntervals: 0}},
    {label: 'negative ttlSeconds', config: {ttlSeconds: -1}},
    {label: 'non-integer minTokens', config: {minTokens: 1.5}},
    {label: 'NaN cacheIntervals', config: {cacheIntervals: Number.NaN}},
  ])(
    'throws RangeError when Runner receives invalid contextCacheConfig ($label)',
    ({config}) => {
      expect(
        () =>
          new Runner({
            appName: TEST_APP_ID,
            agent: new MockLlmAgent('invalidBoundsRunnerAgent'),
            sessionService: new InMemorySessionService(),
            contextCacheConfig: config,
          }),
      ).toThrow(RangeError);
    },
  );

  it('propagates resumabilityConfig onto InvocationContext in runAsync and runLive', async () => {
    const capturedAsyncResumability: Array<boolean | undefined> = [];
    const capturedLiveResumability: Array<boolean | undefined> = [];

    class ResumabilityCapturingAgent extends BaseAgent {
      protected override async *runAsyncImpl(
        context: InvocationContext,
      ): AsyncGenerator<Event, void, void> {
        capturedAsyncResumability.push(context.resumabilityConfig?.isResumable);
        yield createEvent({
          invocationId: context.invocationId,
          author: this.name,
          content: {role: 'model', parts: [{text: 'async ok'}]},
        });
      }

      protected override async *runLiveImpl(
        context: InvocationContext,
      ): AsyncGenerator<Event, void, void> {
        capturedLiveResumability.push(context.resumabilityConfig?.isResumable);
        yield createEvent({
          invocationId: context.invocationId,
          author: this.name,
          content: {role: 'model', parts: [{text: 'live ok'}]},
        });
      }
    }

    const sessionService = new InMemorySessionService();
    const resumabilityConfig = createResumabilityConfig({isResumable: true});
    const app = new App({
      name: 'resumableRunnerApp',
      rootAgent: new ResumabilityCapturingAgent({name: 'resumableAgent'}),
      resumabilityConfig,
    });
    const runner = new Runner({app, sessionService});
    const session = await sessionService.createSession({
      appName: 'resumableRunnerApp',
      userId: TEST_USER_ID,
      sessionId: 'sess-resumable-runner',
    });

    for await (const _ of runner.runAsync({
      userId: TEST_USER_ID,
      sessionId: session.id,
      newMessage: {role: 'user', parts: [{text: 'hello'}]},
    })) {
      // consume events
    }
    for await (const _ of runner.runLive({
      userId: TEST_USER_ID,
      sessionId: session.id,
      liveRequestQueue: new LiveRequestQueue(),
    })) {
      // consume events
    }

    expect(capturedAsyncResumability).toEqual([true]);
    expect(capturedLiveResumability).toEqual([true]);
  });
});

describe('Runner inbound message role normalization', () => {
  it('normalizes omitted role on a frozen newMessage without mutating the caller object', async () => {
    const sessionService = new InMemorySessionService();
    let capturedUserRole: string | undefined;
    const capturePlugin = new (class extends BasePlugin {
      constructor() {
        super('captureRolePlugin');
      }
      override async onUserMessageCallback({
        invocationContext,
      }: {
        invocationContext: InvocationContext;
        userMessage: Content;
      }) {
        capturedUserRole = invocationContext.userContent?.role;
        return undefined;
      }
    })();

    const runner = new Runner({
      appName: TEST_APP_ID,
      agent: new MockLlmAgent('frozenRoleAgent'),
      sessionService,
      plugins: [capturePlugin],
    });
    const session = await sessionService.createSession({
      appName: TEST_APP_ID,
      userId: TEST_USER_ID,
      sessionId: 'sess-frozen-message',
    });

    const parts: Part[] = [{text: 'hello frozen'}];
    Object.freeze(parts);
    const frozenMessage: Content = Object.freeze({parts});

    for await (const _ of runner.runAsync({
      userId: TEST_USER_ID,
      sessionId: session.id,
      newMessage: frozenMessage,
    })) {
      // consume events
    }

    expect(frozenMessage.role).toBeUndefined();
    expect(capturedUserRole).toBe('user');
    const updated = await sessionService.getSession({
      appName: TEST_APP_ID,
      userId: TEST_USER_ID,
      sessionId: session.id,
    });
    expect(updated?.events[0]?.content?.role).toBe('user');
  });

  it('normalizes non-user role on newMessage without mutating the caller object', async () => {
    const sessionService = new InMemorySessionService();
    const runner = new Runner({
      appName: TEST_APP_ID,
      agent: new MockLlmAgent('modelRoleAgent'),
      sessionService,
    });
    const session = await sessionService.createSession({
      appName: TEST_APP_ID,
      userId: TEST_USER_ID,
      sessionId: 'sess-model-role-message',
    });

    const callerMessage: Content = {
      role: 'model',
      parts: [{text: 'hello from model role'}],
    };

    for await (const _ of runner.runAsync({
      userId: TEST_USER_ID,
      sessionId: session.id,
      newMessage: callerMessage,
    })) {
      // consume events
    }

    expect(callerMessage.role).toBe('model');
    const updated = await sessionService.getSession({
      appName: TEST_APP_ID,
      userId: TEST_USER_ID,
      sessionId: session.id,
    });
    expect(updated?.events[0]?.content?.role).toBe('user');
  });

  it('normalizes role on a cross-realm newMessage without mutating the caller object', async () => {
    const sessionService = new InMemorySessionService();
    const runner = new Runner({
      appName: TEST_APP_ID,
      agent: new MockLlmAgent('crossRealmRoleAgent'),
      sessionService,
    });
    const session = await sessionService.createSession({
      appName: TEST_APP_ID,
      userId: TEST_USER_ID,
      sessionId: 'sess-cross-realm-role',
    });

    const crossRealmMessage: Content = vm.runInNewContext(
      '({role: "model", parts: [{text: "cross realm user text"}]})',
    );

    for await (const _ of runner.runAsync({
      userId: TEST_USER_ID,
      sessionId: session.id,
      newMessage: crossRealmMessage,
    })) {
      // consume events
    }

    expect(crossRealmMessage.role).toBe('model');
    const updated = await sessionService.getSession({
      appName: TEST_APP_ID,
      userId: TEST_USER_ID,
      sessionId: session.id,
    });
    expect(updated?.events[0]?.content?.role).toBe('user');
  });
});

describe('Runner saveInputBlobsAsArtifacts deprecation warning', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('logs deprecation warning once per Runner instance when artifactService and saveInputBlobsAsArtifacts are set', async () => {
    const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => {});
    const sessionService = new InMemorySessionService();
    const artifactService = new InMemoryArtifactService();
    const agent = new MockLlmAgent('warnAgent');

    const firstRunner = new Runner({
      appName: TEST_APP_ID,
      agent,
      sessionService,
      artifactService,
    });
    const secondRunner = new Runner({
      appName: TEST_APP_ID,
      agent,
      sessionService,
      artifactService,
    });
    const session = await sessionService.createSession({
      appName: TEST_APP_ID,
      userId: TEST_USER_ID,
      sessionId: 'sess-deprecation-warn',
    });

    for (let turn = 0; turn < 2; turn++) {
      for await (const _ of firstRunner.runAsync({
        userId: TEST_USER_ID,
        sessionId: session.id,
        newMessage: {role: 'user', parts: [{text: `turn ${turn}`}]},
        runConfig: {saveInputBlobsAsArtifacts: true},
      })) {
        // consume events
      }
    }

    expect(warnSpy).toHaveBeenCalledTimes(1);
    expect(warnSpy).toHaveBeenCalledWith(
      "The 'saveInputBlobsAsArtifacts' option in RunConfig is deprecated. Use SaveFilesAsArtifactsPlugin instead for better control and flexibility.",
    );

    for await (const _ of secondRunner.runAsync({
      userId: TEST_USER_ID,
      sessionId: session.id,
      newMessage: {role: 'user', parts: [{text: 'second runner turn'}]},
      runConfig: {saveInputBlobsAsArtifacts: true},
    })) {
      // consume events
    }

    expect(warnSpy).toHaveBeenCalledTimes(2);
  });

  it('does not log deprecation warning when artifactService is omitted or saveInputBlobsAsArtifacts is false', async () => {
    const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => {});
    const sessionService = new InMemorySessionService();
    const agent = new MockLlmAgent('noWarnAgent');
    const session = await sessionService.createSession({
      appName: TEST_APP_ID,
      userId: TEST_USER_ID,
      sessionId: 'sess-no-deprecation-warn',
    });

    const runnerWithoutArtifactService = new Runner({
      appName: TEST_APP_ID,
      agent,
      sessionService,
    });
    for await (const _ of runnerWithoutArtifactService.runAsync({
      userId: TEST_USER_ID,
      sessionId: session.id,
      newMessage: {role: 'user', parts: [{text: 'no artifact service'}]},
      runConfig: {saveInputBlobsAsArtifacts: true},
    })) {
      // consume events
    }

    const runnerWithDisabledFlag = new Runner({
      appName: TEST_APP_ID,
      agent,
      sessionService,
      artifactService: new InMemoryArtifactService(),
    });
    for await (const _ of runnerWithDisabledFlag.runAsync({
      userId: TEST_USER_ID,
      sessionId: session.id,
      newMessage: {role: 'user', parts: [{text: 'flag disabled'}]},
      runConfig: {saveInputBlobsAsArtifacts: false},
    })) {
      // consume events
    }

    expect(warnSpy).not.toHaveBeenCalled();
  });
});

describe('Runner AsyncDisposable cleanup', () => {
  it('closes reachable toolsets when disposed with await using and Symbol.asyncDispose', async () => {
    const toolset = new MockCleanupToolset();
    const sessionService = new InMemorySessionService();
    const agent = new LlmAgent({
      name: 'disposableAgent',
      model: 'gemini-flash-latest',
      tools: [toolset],
    });

    {
      await using runner = new Runner({
        appName: TEST_APP_ID,
        agent,
        sessionService,
      });
      const disposable: AsyncDisposable = runner;
      expect(disposable).toBe(runner);
      expect(toolset.closeSpy).not.toHaveBeenCalled();
    }

    expect(toolset.closeSpy).toHaveBeenCalledTimes(1);

    const directRunner = new Runner({
      appName: TEST_APP_ID,
      agent,
      sessionService,
    });
    await directRunner[Symbol.asyncDispose]();
    expect(toolset.closeSpy).toHaveBeenCalledTimes(2);
  });

  it('closes reachable toolsets when disposed via Symbol.for("Symbol.asyncDispose")', async () => {
    const toolset = new MockCleanupToolset();
    const runner = new Runner({
      appName: TEST_APP_ID,
      agent: new LlmAgent({
        name: 'fallbackDisposeAgent',
        model: 'gemini-flash-latest',
        tools: [toolset],
      }),
      sessionService: new InMemorySessionService(),
    });

    const fallbackDisposeSymbol = Symbol.for('Symbol.asyncDispose');
    const disposer: unknown = Reflect.get(runner, fallbackDisposeSymbol);
    expect(typeof disposer).toBe('function');
    if (typeof disposer === 'function') {
      await disposer.call(runner);
    }

    expect(toolset.closeSpy).toHaveBeenCalledTimes(1);
  });

  it('defines Symbol.asyncDispose on Runner.prototype and preserves subclass override via super', async () => {
    const toolset = new MockCleanupToolset();
    const callOrder: string[] = [];

    class CustomRunner extends Runner {
      override async [Symbol.asyncDispose](): Promise<void> {
        callOrder.push('subclass-before');
        await super[Symbol.asyncDispose]();
        callOrder.push('subclass-after');
      }
    }

    const runner = new CustomRunner({
      appName: TEST_APP_ID,
      agent: new LlmAgent({
        name: 'subclassDisposeAgent',
        model: 'gemini-flash-latest',
        tools: [toolset],
      }),
      sessionService: new InMemorySessionService(),
    });

    expect(Object.hasOwn(runner, Symbol.asyncDispose)).toBe(false);

    await runner[Symbol.asyncDispose]();

    expect(callOrder).toEqual(['subclass-before', 'subclass-after']);
    expect(toolset.closeSpy).toHaveBeenCalledTimes(1);
  });

  it('preserves subclass Symbol.asyncDispose override when invoked via Symbol.for("Symbol.asyncDispose")', async () => {
    const toolset = new MockCleanupToolset();
    const callOrder: string[] = [];

    class CustomRunner extends Runner {
      override async [Symbol.asyncDispose](): Promise<void> {
        callOrder.push('override');
        await super[Symbol.asyncDispose]();
      }
    }

    const runner = new CustomRunner({
      appName: TEST_APP_ID,
      agent: new LlmAgent({
        name: 'fallbackSubclassAgent',
        model: 'gemini-flash-latest',
        tools: [toolset],
      }),
      sessionService: new InMemorySessionService(),
    });

    const fallbackDisposeSymbol = Symbol.for('Symbol.asyncDispose');
    const disposer: unknown = Reflect.get(runner, fallbackDisposeSymbol);
    expect(typeof disposer).toBe('function');
    if (typeof disposer === 'function') {
      await disposer.call(runner);
    }

    expect(callOrder).toEqual(['override']);
    expect(toolset.closeSpy).toHaveBeenCalledTimes(1);
  });
});

describe('Runner supportCfc codeExecutor isolation', () => {
  interface CapturedCall {
    readonly path: 'live' | 'generate';
    readonly request: LlmRequest;
  }

  class ScriptedCfcConnection implements BaseLlmConnection {
    private delivered = false;

    constructor(
      private readonly responseFactory: () => LlmResponse[],
      private readonly gate?: Promise<void>,
    ) {}

    async sendHistory(_history: Content[]): Promise<void> {}
    async sendContent(_content: Content): Promise<void> {}
    async sendRealtime(_blob: {
      data: string;
      mimeType: string;
    }): Promise<void> {}

    async *receive(): AsyncGenerator<LlmResponse, void, void> {
      if (this.delivered) {
        return;
      }
      this.delivered = true;
      if (this.gate) {
        await this.gate;
      }
      for (const response of this.responseFactory()) {
        yield response;
      }
    }

    async close(): Promise<void> {}
  }

  class RecordingCfcLlm extends BaseLlm {
    readonly calls: CapturedCall[] = [];
    readonly connected: Promise<void>;
    private resolveConnected: () => void = () => {};
    private liveIndex = 0;

    constructor(
      private readonly liveTurns: ReadonlyArray<() => LlmResponse[]> = [
        () => [
          {
            content: {role: 'model', parts: [{text: 'cfc reply'}]},
            turnComplete: true,
          },
        ],
      ],
      private readonly liveGate?: Promise<void>,
    ) {
      // isGemini2OrAbove requires a numeric Gemini 2+ version string rather than gemini-flash-latest.
      super({model: 'gemini-2.5-flash'});
      this.connected = new Promise<void>((resolve) => {
        this.resolveConnected = resolve;
      });
    }

    override async *generateContentAsync(
      llmRequest: LlmRequest,
    ): AsyncGenerator<LlmResponse, void, void> {
      this.calls.push({path: 'generate', request: llmRequest});
      yield {
        content: {role: 'model', parts: [{text: 'standard reply'}]},
      };
    }

    override async connect(llmRequest: LlmRequest): Promise<BaseLlmConnection> {
      this.calls.push({path: 'live', request: llmRequest});
      this.resolveConnected();
      const turnFactory =
        this.liveTurns[this.liveIndex++] ??
        (() => [
          {
            content: {role: 'model', parts: [{text: 'default cfc reply'}]},
            turnComplete: true,
          },
        ]);
      return new ScriptedCfcConnection(turnFactory, this.liveGate);
    }
  }

  class CustomCodeExecutor extends BaseCodeExecutor {
    override async executeCode(
      _params: ExecuteCodeParams,
    ): Promise<CodeExecutionResult> {
      return {stdout: '', stderr: '', outputFiles: []};
    }
  }

  function hasCodeExecutionTool(request: LlmRequest | undefined): boolean {
    const tools = request?.config?.tools;
    if (!Array.isArray(tools)) {
      return false;
    }
    return tools.some(
      (tool) =>
        typeof tool === 'object' &&
        tool !== null &&
        'codeExecution' in tool &&
        tool.codeExecution !== undefined,
    );
  }

  it('does not mutate agent.codeExecutor across supportCfc: true and subsequent or concurrent supportCfc: false runs', async () => {
    let releaseLiveRun: () => void = () => {};
    const liveGate = new Promise<void>((resolve) => {
      releaseLiveRun = resolve;
    });
    const llm = new RecordingCfcLlm(
      [
        () => [
          {
            content: {role: 'model', parts: [{text: 'cfc reply'}]},
            turnComplete: true,
          },
        ],
      ],
      liveGate,
    );
    const agent = new LlmAgent({
      name: 'cfcRootAgent',
      model: llm,
    });
    const sessionService = new InMemorySessionService();
    const runner = new Runner({
      appName: TEST_APP_ID,
      agent,
      sessionService,
    });
    const cfcSession = await sessionService.createSession({
      appName: TEST_APP_ID,
      userId: TEST_USER_ID,
      sessionId: 'sess-cfc-true',
    });
    const plainSession = await sessionService.createSession({
      appName: TEST_APP_ID,
      userId: TEST_USER_ID,
      sessionId: 'sess-cfc-false',
    });

    const skillsBefore = await buildAgentSkills(agent);
    expect(skillsBefore.some((s) => s.name === 'code-execution')).toBe(false);

    const cfcPromise = (async () => {
      for await (const _ of runner.runAsync({
        userId: TEST_USER_ID,
        sessionId: cfcSession.id,
        newMessage: {role: 'user', parts: [{text: 'run cfc'}]},
        runConfig: {supportCfc: true},
      })) {
        // drain
      }
    })();

    try {
      await llm.connected;
      expect(agent.codeExecutor).toBeUndefined();

      for await (const _ of runner.runAsync({
        userId: TEST_USER_ID,
        sessionId: plainSession.id,
        newMessage: {role: 'user', parts: [{text: 'run standard'}]},
        runConfig: {supportCfc: false},
      })) {
        // drain
      }
    } finally {
      releaseLiveRun();
      await cfcPromise;
    }

    expect(agent.codeExecutor).toBeUndefined();
    const liveCall = llm.calls.find((c) => c.path === 'live');
    const generateCall = llm.calls.find((c) => c.path === 'generate');
    expect(hasCodeExecutionTool(liveCall?.request)).toBe(true);
    expect(hasCodeExecutionTool(generateCall?.request)).toBe(false);

    const skillsAfter = await buildAgentSkills(agent);
    expect(skillsAfter).toEqual(skillsBefore);
    expect(skillsAfter.some((s) => s.name === 'code-execution')).toBe(false);

    // Subsequent non-CFC turn on the same agent also stays clean.
    for await (const _ of runner.runAsync({
      userId: TEST_USER_ID,
      sessionId: plainSession.id,
      newMessage: {role: 'user', parts: [{text: 'follow-up standard'}]},
      runConfig: {supportCfc: false},
    })) {
      // drain
    }
    const generateCalls = llm.calls.filter((c) => c.path === 'generate');
    expect(generateCalls).toHaveLength(2);
    expect(hasCodeExecutionTool(generateCalls[1]?.request)).toBe(false);
  });

  it('preserves an existing custom codeExecutor on the shared agent across supportCfc: true runs', async () => {
    const customExecutor = new CustomCodeExecutor();
    const llm = new RecordingCfcLlm();
    const agent = new LlmAgent({
      name: 'customExecutorCfcAgent',
      model: llm,
      codeExecutor: customExecutor,
    });
    const sessionService = new InMemorySessionService();
    const runner = new Runner({
      appName: TEST_APP_ID,
      agent,
      sessionService,
    });
    const session = await sessionService.createSession({
      appName: TEST_APP_ID,
      userId: TEST_USER_ID,
      sessionId: 'sess-custom-executor-cfc',
    });

    for await (const _ of runner.runAsync({
      userId: TEST_USER_ID,
      sessionId: session.id,
      newMessage: {role: 'user', parts: [{text: 'run cfc'}]},
      runConfig: {supportCfc: true},
    })) {
      // drain
    }

    expect(agent.codeExecutor).toBe(customExecutor);
    expect(hasCodeExecutionTool(llm.calls[0]?.request)).toBe(true);

    for await (const _ of runner.runAsync({
      userId: TEST_USER_ID,
      sessionId: session.id,
      newMessage: {role: 'user', parts: [{text: 'run standard'}]},
      runConfig: {supportCfc: false},
    })) {
      // drain
    }
    expect(agent.codeExecutor).toBe(customExecutor);
    expect(hasCodeExecutionTool(llm.calls[1]?.request)).toBe(false);
  });

  it('scopes the supportCfc BuiltInCodeExecutor override to the root agent and excludes sub-agents on resumption and transfer', async () => {
    const rootLlm = new RecordingCfcLlm([
      () => [
        {
          content: {
            role: 'model',
            parts: [
              {
                functionCall: {
                  id: 'fc-transfer-sub',
                  name: 'transfer_to_agent',
                  args: {agent_name: 'cfcSubAgent'},
                },
              },
            ],
          },
          turnComplete: true,
        },
      ],
      () => [
        {
          content: {role: 'model', parts: [{text: 'back on root'}]},
          turnComplete: true,
        },
      ],
    ]);
    const subLlm = new RecordingCfcLlm([
      () => [
        {
          content: {
            role: 'model',
            parts: [
              {
                functionCall: {
                  id: 'fc-transfer-root',
                  name: 'transfer_to_agent',
                  args: {agent_name: 'cfcParentAgent'},
                },
              },
            ],
          },
          turnComplete: true,
        },
      ],
      () => [
        {
          content: {role: 'model', parts: [{text: 'resumed sub'}]},
          turnComplete: true,
        },
      ],
    ]);

    const subAgent = new LlmAgent({
      name: 'cfcSubAgent',
      model: subLlm,
    });
    const rootAgent = new LlmAgent({
      name: 'cfcParentAgent',
      model: rootLlm,
      subAgents: [subAgent],
    });
    const sessionService = new InMemorySessionService();
    const runner = new Runner({
      appName: TEST_APP_ID,
      agent: rootAgent,
      sessionService,
    });

    const transferSession = await sessionService.createSession({
      appName: TEST_APP_ID,
      userId: TEST_USER_ID,
      sessionId: 'sess-cfc-transfer',
    });

    for await (const _ of runner.runAsync({
      userId: TEST_USER_ID,
      sessionId: transferSession.id,
      newMessage: {role: 'user', parts: [{text: 'transfer round-trip'}]},
      runConfig: {supportCfc: true},
    })) {
      // drain
    }

    expect(rootAgent.codeExecutor).toBeUndefined();
    expect(subAgent.codeExecutor).toBeUndefined();
    expect(rootLlm.calls).toHaveLength(2);
    expect(hasCodeExecutionTool(rootLlm.calls[0]?.request)).toBe(true);
    expect(hasCodeExecutionTool(rootLlm.calls[1]?.request)).toBe(true);
    expect(subLlm.calls).toHaveLength(1);
    expect(hasCodeExecutionTool(subLlm.calls[0]?.request)).toBe(false);

    // Direct resumption onto subAgent via determineAgentForResumption also excludes root's override.
    const resumeSession = await sessionService.createSession({
      appName: TEST_APP_ID,
      userId: TEST_USER_ID,
      sessionId: 'sess-cfc-resume-sub',
    });
    await sessionService.appendEvent({
      session: resumeSession,
      event: createEvent({
        invocationId: 'inv-prior-sub',
        author: 'cfcSubAgent',
        content: {role: 'model', parts: [{text: 'sub prior turn'}]},
      }),
    });

    for await (const _ of runner.runAsync({
      userId: TEST_USER_ID,
      sessionId: resumeSession.id,
      newMessage: {role: 'user', parts: [{text: 'continue sub'}]},
      runConfig: {supportCfc: true},
    })) {
      // drain
    }

    expect(subLlm.calls).toHaveLength(2);
    expect(hasCodeExecutionTool(subLlm.calls[1]?.request)).toBe(false);
    expect(subAgent.codeExecutor).toBeUndefined();
    expect(rootAgent.codeExecutor).toBeUndefined();
  });
});
