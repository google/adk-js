/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  App,
  BaseAgent,
  BaseLlm,
  type BaseLlmConnection,
  BasePlugin,
  createEvent,
  createEventActions,
  createResumabilityConfig,
  createRunConfig,
  determineAgentForResumption,
  type Event,
  FunctionNode,
  FunctionTool,
  getFunctionCalls,
  getFunctionResponses,
  InMemoryRunner,
  InMemorySessionService,
  INTERNAL_METADATA_PREFIX,
  type InvocationContext,
  LiveRequestQueue,
  LlmAgent,
  type LlmRequest,
  type LlmResponse,
  LongRunningFunctionTool,
  LoopAgent,
  node,
  type NodeContext,
  NodeTool,
  ParallelAgent,
  REQUEST_INPUT_FUNCTION_CALL_NAME,
  RequestInput,
  Runner,
  SequentialAgent,
  SessionNotFoundError,
  Workflow,
} from '@google/adk';
import {type Content, type Part, Type} from '@google/genai';
import {afterEach, describe, expect, it, vi} from 'vitest';
import {z} from 'zod';

import {isEvent} from '../../src/events/event.js';
import {logger} from '../../src/utils/logger.js';

const TEST_APP_NAME = 'resumeInvocationApp';
const TEST_USER_ID = 'testUser';

class ScriptedLlm extends BaseLlm {
  callCount = 0;
  readonly seenRequests: LlmRequest[] = [];

  constructor(private readonly responses: Array<Part | string>) {
    super({model: 'scripted-llm'});
  }

  override async *generateContentAsync(
    request: LlmRequest,
  ): AsyncGenerator<LlmResponse, void, void> {
    this.seenRequests.push(request);
    const item = this.responses[this.callCount++];
    if (item === undefined) {
      return;
    }
    const part: Part = typeof item === 'string' ? {text: item} : item;
    yield {content: {role: 'model', parts: [part]}};
  }

  override async connect(): Promise<BaseLlmConnection> {
    throw new Error('Live connection not used.');
  }
}

class CapturingAgent extends BaseAgent {
  readonly seenUserContents: Array<Content | undefined> = [];
  readonly seenBranches: Array<string | undefined> = [];
  callCount = 0;

  constructor(
    name: string,
    private readonly replyText = 'done',
  ) {
    super({name});
  }

  protected override async *runAsyncImpl(
    context: InvocationContext,
  ): AsyncGenerator<Event, void, void> {
    this.callCount++;
    this.seenUserContents.push(context.userContent);
    this.seenBranches.push(context.branch);
    yield createEvent({
      invocationId: context.invocationId,
      author: this.name,
      branch: context.branch,
      content: {role: 'model', parts: [{text: this.replyText}]},
    });
    if (context.isResumable) {
      context.setAgentState(this.name, {endOfAgent: true});
      yield this.createAgentStateEvent(context);
    }
  }

  protected override async *runLiveImpl(): AsyncGenerator<Event, void, void> {}
}

function createLongRunningTaskTool(): LongRunningFunctionTool {
  return new LongRunningFunctionTool({
    name: 'longRunningTask',
    description: 'Starts a background operation and pauses the invocation.',
    execute: () => undefined,
  });
}

function createResumableApp(
  rootAgent: BaseAgent,
  plugins: BasePlugin[] = [],
): App {
  return new App({
    name: TEST_APP_NAME,
    rootAgent,
    plugins,
    resumabilityConfig: createResumabilityConfig({isResumable: true}),
  });
}

async function collectEvents(
  runner: Runner,
  params: Parameters<Runner['runAsync']>[0],
): Promise<Event[]> {
  const events: Event[] = [];
  for await (const event of runner.runAsync(params)) {
    events.push(event);
  }
  return events;
}

describe('Runner invocation resumption', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('rejects calls with neither invocationId nor newMessage', async () => {
    const agent = new CapturingAgent('rootAgent');
    await using runner = new InMemoryRunner({app: createResumableApp(agent)});
    const session = await runner.sessionService.createSession({
      appName: runner.appName,
      userId: TEST_USER_ID,
    });

    await expect(
      collectEvents(runner, {
        userId: TEST_USER_ID,
        sessionId: session.id,
      }),
    ).rejects.toThrow(
      `Running an agent requires either a newMessage or an invocationId to resume a previous invocation. Session: ${session.id}, User: ${TEST_USER_ID}`,
    );
    expect(agent.callCount).toBe(0);
  });

  it('rejects invocationId without newMessage on a non-resumable runner', async () => {
    const agent = new CapturingAgent('rootAgent');
    await using runner = new InMemoryRunner({agent, appName: TEST_APP_NAME});
    const session = await runner.sessionService.createSession({
      appName: runner.appName,
      userId: TEST_USER_ID,
    });

    await expect(
      collectEvents(runner, {
        userId: TEST_USER_ID,
        sessionId: session.id,
        invocationId: 'inv-non-resumable',
      }),
    ).rejects.toThrow(
      `Running an agent requires a newMessage or a resumable app. Session: ${session.id}, User: ${TEST_USER_ID}`,
    );
    expect(agent.callCount).toBe(0);
  });

  it('rejects resuming an empty session', async () => {
    const agent = new CapturingAgent('rootAgent');
    await using runner = new InMemoryRunner({app: createResumableApp(agent)});
    const session = await runner.sessionService.createSession({
      appName: runner.appName,
      userId: TEST_USER_ID,
    });

    await expect(
      collectEvents(runner, {
        userId: TEST_USER_ID,
        sessionId: session.id,
        invocationId: 'inv-empty',
      }),
    ).rejects.toThrow(`Session ${session.id} has no events to resume.`);
  });

  it('rejects resuming when no starting user message exists for the invocationId', async () => {
    const agent = new CapturingAgent('rootAgent');
    await using runner = new InMemoryRunner({app: createResumableApp(agent)});
    const session = await runner.sessionService.createSession({
      appName: runner.appName,
      userId: TEST_USER_ID,
    });
    await runner.sessionService.appendEvent({
      session,
      event: createEvent({
        invocationId: 'inv-no-user-msg',
        author: 'user',
        content: {
          role: 'user',
          parts: [
            {
              functionResponse: {
                id: 'fc-1',
                name: 'longRunningTask',
                response: {result: 'ok'},
              },
            },
          ],
        },
      }),
    });

    await expect(
      collectEvents(runner, {
        userId: TEST_USER_ID,
        sessionId: session.id,
        invocationId: 'inv-no-user-msg',
      }),
    ).rejects.toThrow(
      'No user message available for resuming invocation: inv-no-user-msg',
    );
  });

  it('resumes without newMessage when the initial user message leads with inlineData', async () => {
    const agent = new CapturingAgent('rootAgent', 'resumed multimodal');
    await using runner = new InMemoryRunner({app: createResumableApp(agent)});
    const session = await runner.sessionService.createSession({
      appName: runner.appName,
      userId: TEST_USER_ID,
    });
    const multimodalContent: Content = {
      role: 'user',
      parts: [
        {inlineData: {mimeType: 'image/png', data: 'AQID'}},
        {text: 'Describe this image'},
      ],
    };
    await runner.sessionService.appendEvent({
      session,
      event: createEvent({
        invocationId: 'inv-multimodal',
        author: 'user',
        content: multimodalContent,
      }),
    });

    const events = await collectEvents(runner, {
      userId: TEST_USER_ID,
      sessionId: session.id,
      invocationId: 'inv-multimodal',
    });

    expect(agent.callCount).toBe(1);
    expect(agent.seenUserContents[0]).toEqual(multimodalContent);
    expect(events).toHaveLength(2);
    expect(events[0]?.invocationId).toBe('inv-multimodal');
    expect(events[0]?.content?.parts?.[0]?.text).toBe('resumed multimodal');
    expect(events[1]?.actions.endOfAgent).toBe(true);
  });

  it('preserves app: keys and strips ADK-internal and __proto__ keys in stateDelta when resuming without newMessage', async () => {
    const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => {});
    const agent = new CapturingAgent('rootAgent', 'continued');
    await using runner = new InMemoryRunner({app: createResumableApp(agent)});
    const session = await runner.sessionService.createSession({
      appName: runner.appName,
      userId: TEST_USER_ID,
    });
    await runner.sessionService.appendEvent({
      session,
      event: createEvent({
        invocationId: 'inv-state',
        author: 'user',
        content: {role: 'user', parts: [{text: 'start'}]},
      }),
    });

    const events = await collectEvents(runner, {
      userId: TEST_USER_ID,
      sessionId: session.id,
      invocationId: 'inv-state',
      stateDelta: Object.assign(
        JSON.parse('{"app:__proto__":{"polluted":true}}') as Record<
          string,
          unknown
        >,
        {
          resumeFlag: 'enabled',
          'app:sharedFlag': 'allowed',
          __adk_internal_blocked: 'blocked',
          'app:__adk_internal_secret': 'blocked',
        },
      ),
      customMetadata: {
        traceId: 'trace-1',
        [`${INTERNAL_METADATA_PREFIX}secret`]: 'stripped',
      },
    });

    expect(events).toHaveLength(2);
    expect(warnSpy).toHaveBeenCalledOnce();
    const warning = String(warnSpy.mock.calls[0]?.[0]);
    for (const droppedKey of [
      'app:__proto__',
      '__adk_internal_blocked',
      'app:__adk_internal_secret',
    ]) {
      expect(warning).toContain(JSON.stringify(droppedKey));
    }

    const updatedSession = await runner.sessionService.getSession({
      appName: runner.appName,
      userId: TEST_USER_ID,
      sessionId: session.id,
    });
    if (!updatedSession) {
      throw new Error('Expected updated session to be defined');
    }
    expect(updatedSession.state['resumeFlag']).toBe('enabled');
    expect(updatedSession.state['app:sharedFlag']).toBe('allowed');
    expect(updatedSession.state['__adk_internal_blocked']).toBeUndefined();
    expect(updatedSession.state['app:__adk_internal_secret']).toBeUndefined();
    expect(Object.hasOwn(updatedSession.state, 'app:__proto__')).toBe(false);
    expect('polluted' in {}).toBe(false);

    const stateDeltaEvent = updatedSession?.events[1];
    expect(stateDeltaEvent?.author).toBe('user');
    expect(stateDeltaEvent?.invocationId).toBe('inv-state');
    expect(stateDeltaEvent?.content).toBeUndefined();
    expect(stateDeltaEvent?.actions.stateDelta).toEqual({
      resumeFlag: 'enabled',
      'app:sharedFlag': 'allowed',
    });
    expect(stateDeltaEvent?.customMetadata).toEqual({traceId: 'trace-1'});
  });

  it('returns zero events without invoking the agent or plugins when the active agent already ended', async () => {
    let beforeRunCount = 0;
    let afterRunCount = 0;
    class CountingPlugin extends BasePlugin {
      constructor() {
        super('countingPlugin');
      }

      override async beforeRunCallback(): Promise<Content | undefined> {
        beforeRunCount++;
        return undefined;
      }

      override async afterRunCallback(): Promise<void> {
        afterRunCount++;
      }
    }

    const agent = new CapturingAgent('rootAgent', 'completed');
    await using runner = new InMemoryRunner({
      app: createResumableApp(agent, [new CountingPlugin()]),
    });
    const session = await runner.sessionService.createSession({
      appName: runner.appName,
      userId: TEST_USER_ID,
    });

    const firstEvents = await collectEvents(runner, {
      userId: TEST_USER_ID,
      sessionId: session.id,
      newMessage: {role: 'user', parts: [{text: 'hello'}]},
    });
    const completedInvocationId = firstEvents[0]?.invocationId;
    expect(typeof completedInvocationId).toBe('string');
    expect(firstEvents.at(-1)?.actions.endOfAgent).toBe(true);
    expect(agent.callCount).toBe(1);
    expect(beforeRunCount).toBe(1);
    expect(afterRunCount).toBe(1);

    const resumedEvents = await collectEvents(runner, {
      userId: TEST_USER_ID,
      sessionId: session.id,
      invocationId: completedInvocationId,
    });

    expect(resumedEvents).toEqual([]);
    expect(agent.callCount).toBe(1);
    expect(beforeRunCount).toBe(1);
    expect(afterRunCount).toBe(1);
  });

  it('runs onUserMessageCallback before returning zero events when resuming an ended invocation with a functionResponse', async () => {
    let onUserMessageCount = 0;
    let beforeRunCount = 0;
    let afterRunCount = 0;
    class LifecyclePlugin extends BasePlugin {
      constructor() {
        super('lifecyclePlugin');
      }

      override async onUserMessageCallback(): Promise<Content | undefined> {
        onUserMessageCount++;
        return undefined;
      }

      override async beforeRunCallback(): Promise<Content | undefined> {
        beforeRunCount++;
        return undefined;
      }

      override async afterRunCallback(): Promise<void> {
        afterRunCount++;
      }
    }

    const agent = new CapturingAgent('rootAgent', 'completed');
    await using runner = new InMemoryRunner({
      app: createResumableApp(agent, [new LifecyclePlugin()]),
    });
    const session = await runner.sessionService.createSession({
      appName: runner.appName,
      userId: TEST_USER_ID,
    });

    const completedInvocationId = 'inv-ended-with-fc';
    const currentSession = await runner.sessionService.getSession({
      appName: runner.appName,
      userId: TEST_USER_ID,
      sessionId: session.id,
    });
    expect(currentSession).toBeDefined();
    if (currentSession) {
      await runner.sessionService.appendEvent({
        session: currentSession,
        event: createEvent({
          invocationId: completedInvocationId,
          author: 'user',
          content: {role: 'user', parts: [{text: 'hello'}]},
        }),
      });
      await runner.sessionService.appendEvent({
        session: currentSession,
        event: createEvent({
          invocationId: completedInvocationId,
          author: 'rootAgent',
          content: {
            role: 'model',
            parts: [
              {functionCall: {id: 'fc-after-end', name: 'toolOne', args: {}}},
            ],
          },
        }),
      });
      await runner.sessionService.appendEvent({
        session: currentSession,
        event: createEvent({
          invocationId: completedInvocationId,
          author: 'rootAgent',
          actions: {endOfAgent: true},
        }),
      });
    }

    const resumedEvents = await collectEvents(runner, {
      userId: TEST_USER_ID,
      sessionId: session.id,
      newMessage: {
        role: 'user',
        parts: [
          {
            functionResponse: {
              id: 'fc-after-end',
              name: 'toolOne',
              response: {ok: true},
            },
          },
        ],
      },
    });

    expect(resumedEvents).toEqual([]);
    expect(onUserMessageCount).toBe(1);
    expect(agent.callCount).toBe(0);
    expect(beforeRunCount).toBe(0);
    expect(afterRunCount).toBe(0);
  });

  it('infers invocationId from a functionResponse on a resumable app without passing invocationId', async () => {
    const model = new ScriptedLlm([
      {functionCall: {name: 'longRunningTask', args: {}}},
      'task finished',
    ]);
    const agent = new LlmAgent({
      name: 'rootAgent',
      model,
      tools: [createLongRunningTaskTool()],
    });
    await using runner = new InMemoryRunner({app: createResumableApp(agent)});
    const session = await runner.sessionService.createSession({
      appName: runner.appName,
      userId: TEST_USER_ID,
    });

    const pauseEvents = await collectEvents(runner, {
      userId: TEST_USER_ID,
      sessionId: session.id,
      newMessage: {role: 'user', parts: [{text: 'run task'}]},
    });
    const pausedInvocationId = pauseEvents[0]?.invocationId;
    const callId = getFunctionCalls(pauseEvents[0])[0]?.id;
    expect(typeof pausedInvocationId).toBe('string');
    expect(typeof callId).toBe('string');

    const resumeEvents = await collectEvents(runner, {
      userId: TEST_USER_ID,
      sessionId: session.id,
      newMessage: {
        role: 'user',
        parts: [
          {
            functionResponse: {
              id: callId,
              name: 'longRunningTask',
              response: {status: 'done'},
            },
          },
        ],
      },
    });

    expect(model.callCount).toBe(2);
    expect(resumeEvents).toHaveLength(2);
    for (const event of resumeEvents) {
      expect(event.invocationId).toBe(pausedInvocationId);
    }
    expect(resumeEvents[0]?.content?.parts?.[0]?.text).toBe('task finished');
    expect(resumeEvents[1]?.actions.endOfAgent).toBe(true);
  });

  it('enforces strict functionResponse validation on a resumable app', async () => {
    const agent = new CapturingAgent('rootAgent');
    await using runner = new InMemoryRunner({app: createResumableApp(agent)});
    const session = await runner.sessionService.createSession({
      appName: runner.appName,
      userId: TEST_USER_ID,
    });
    await runner.sessionService.appendEvent({
      session,
      event: createEvent({
        invocationId: 'inv-first',
        author: 'rootAgent',
        content: {
          role: 'model',
          parts: [{functionCall: {id: 'fc-1', name: 'toolOne', args: {}}}],
        },
      }),
    });
    await runner.sessionService.appendEvent({
      session,
      event: createEvent({
        invocationId: 'inv-second',
        author: 'rootAgent',
        content: {
          role: 'model',
          parts: [{functionCall: {id: 'fc-2', name: 'toolTwo', args: {}}}],
        },
      }),
    });

    await expect(
      collectEvents(runner, {
        userId: TEST_USER_ID,
        sessionId: session.id,
        newMessage: {
          role: 'user',
          parts: [
            {
              functionResponse: {
                id: 'fc-1',
                name: 'toolOne',
                response: {ok: true},
              },
            },
            {
              functionResponse: {
                name: 'toolTwo',
                response: {ok: true},
              },
            },
          ],
        },
      }),
    ).rejects.toThrow(
      'Function response id is required to resume an invocation.',
    );

    await expect(
      collectEvents(runner, {
        userId: TEST_USER_ID,
        sessionId: session.id,
        newMessage: {
          role: 'user',
          parts: [
            {
              functionResponse: {
                id: 'fc-unknown',
                name: 'toolOne',
                response: {ok: true},
              },
            },
          ],
        },
      }),
    ).rejects.toThrow(
      'Function call not found for function response IDs: fc-unknown.',
    );

    await expect(
      collectEvents(runner, {
        userId: TEST_USER_ID,
        sessionId: session.id,
        newMessage: {
          role: 'user',
          parts: [
            {
              functionResponse: {
                id: 'fc-1',
                name: 'toolOne',
                response: {ok: true},
              },
            },
            {
              functionResponse: {
                id: 'fc-2',
                name: 'toolTwo',
                response: {ok: true},
              },
            },
          ],
        },
      }),
    ).rejects.toThrow('Function responses resolve to multiple invocations:');
  });

  it('warns and prefers the inferred invocationId when explicit invocationId disagrees on a resumable app', async () => {
    const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => {});
    const model = new ScriptedLlm([
      {functionCall: {name: 'longRunningTask', args: {}}},
      'resolved',
    ]);
    const agent = new LlmAgent({
      name: 'rootAgent',
      model,
      tools: [createLongRunningTaskTool()],
    });
    await using runner = new InMemoryRunner({app: createResumableApp(agent)});
    const session = await runner.sessionService.createSession({
      appName: runner.appName,
      userId: TEST_USER_ID,
    });

    const pauseEvents = await collectEvents(runner, {
      userId: TEST_USER_ID,
      sessionId: session.id,
      newMessage: {role: 'user', parts: [{text: 'start'}]},
    });
    const pausedInvocationId = pauseEvents[0]?.invocationId;
    const callId = getFunctionCalls(pauseEvents[0])[0]?.id;

    const resumeEvents = await collectEvents(runner, {
      userId: TEST_USER_ID,
      sessionId: session.id,
      invocationId: 'inv-mismatched',
      newMessage: {
        role: 'user',
        parts: [
          {
            functionResponse: {
              id: callId,
              name: 'longRunningTask',
              response: {ok: true},
            },
          },
        ],
      },
    });

    expect(warnSpy).toHaveBeenCalledWith(
      `Provided invocationId inv-mismatched is ignored because newMessage has a function response with invocationId ${pausedInvocationId}.`,
    );
    expect(resumeEvents[0]?.invocationId).toBe(pausedInvocationId);
    expect(resumeEvents[0]?.content?.parts?.[0]?.text).toBe('resolved');
  });

  it('resolves invocationId leniently for functionResponses on a non-resumable runner', async () => {
    const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => {});
    const agent = new CapturingAgent('rootAgent', 'handled');
    await using runner = new InMemoryRunner({agent, appName: TEST_APP_NAME});
    const session = await runner.sessionService.createSession({
      appName: runner.appName,
      userId: TEST_USER_ID,
    });
    await runner.sessionService.appendEvent({
      session,
      event: createEvent({
        invocationId: 'inv-call-1',
        author: 'rootAgent',
        content: {
          role: 'model',
          parts: [{functionCall: {id: 'fc-1', name: 'toolOne', args: {}}}],
        },
      }),
    });
    await runner.sessionService.appendEvent({
      session,
      event: createEvent({
        invocationId: 'inv-call-2',
        author: 'rootAgent',
        content: {
          role: 'model',
          parts: [{functionCall: {id: 'fc-2', name: 'toolTwo', args: {}}}],
        },
      }),
    });

    const matchedEvents = await collectEvents(runner, {
      userId: TEST_USER_ID,
      sessionId: session.id,
      invocationId: 'inv-ignored',
      newMessage: {
        role: 'user',
        parts: [
          {
            functionResponse: {
              id: 'fc-1',
              name: 'toolOne',
              response: {ok: true},
            },
          },
        ],
      },
    });
    expect(matchedEvents[0]?.invocationId).toBe('inv-call-1');
    expect(warnSpy).toHaveBeenCalledWith(
      'Provided invocationId inv-ignored is ignored because newMessage has a function response with invocationId inv-call-1.',
    );

    const unmatchedEvents = await collectEvents(runner, {
      userId: TEST_USER_ID,
      sessionId: session.id,
      newMessage: {
        role: 'user',
        parts: [
          {
            functionResponse: {
              id: 'fc-missing',
              name: 'toolOne',
              response: {ok: true},
            },
          },
        ],
      },
    });
    expect(unmatchedEvents[0]?.invocationId).not.toBe('inv-call-1');
    expect(unmatchedEvents[0]?.invocationId).not.toBe('inv-call-2');

    const crossInvocationEvents = await collectEvents(runner, {
      userId: TEST_USER_ID,
      sessionId: session.id,
      newMessage: {
        role: 'user',
        parts: [
          {
            functionResponse: {
              id: 'fc-1',
              name: 'toolOne',
              response: {ok: true},
            },
          },
          {
            functionResponse: {
              id: 'fc-2',
              name: 'toolTwo',
              response: {ok: true},
            },
          },
        ],
      },
    });
    expect(crossInvocationEvents[0]?.invocationId).not.toBe('inv-call-1');
    expect(crossInvocationEvents[0]?.invocationId).not.toBe('inv-call-2');
  });

  it('treats matched function calls with an empty invocationId as unresolved in strict and lenient modes', async () => {
    const resumableAgent = new CapturingAgent('rootAgent', 'ok');
    await using resumableRunner = new InMemoryRunner({
      app: createResumableApp(resumableAgent),
    });
    const resumableSession = await resumableRunner.sessionService.createSession(
      {
        appName: resumableRunner.appName,
        userId: TEST_USER_ID,
      },
    );
    await resumableRunner.sessionService.appendEvent({
      session: resumableSession,
      event: createEvent({
        invocationId: 'inv-known',
        author: 'rootAgent',
        content: {
          role: 'model',
          parts: [{functionCall: {id: 'fc-known', name: 'toolOne', args: {}}}],
        },
      }),
    });
    await resumableRunner.sessionService.appendEvent({
      session: resumableSession,
      event: createEvent({
        invocationId: '',
        author: 'rootAgent',
        content: {
          role: 'model',
          parts: [
            {functionCall: {id: 'fc-empty-inv', name: 'toolTwo', args: {}}},
          ],
        },
      }),
    });

    await expect(
      collectEvents(resumableRunner, {
        userId: TEST_USER_ID,
        sessionId: resumableSession.id,
        newMessage: {
          role: 'user',
          parts: [
            {
              functionResponse: {
                id: 'fc-known',
                name: 'toolOne',
                response: {ok: true},
              },
            },
            {
              functionResponse: {
                id: 'fc-empty-inv',
                name: 'toolTwo',
                response: {ok: true},
              },
            },
          ],
        },
      }),
    ).rejects.toThrow(
      'Function call event for function response IDs (fc-empty-inv) has no invocationId; cannot resolve a single invocation to resume.',
    );
    await expect(
      collectEvents(resumableRunner, {
        userId: TEST_USER_ID,
        sessionId: resumableSession.id,
        newMessage: {
          role: 'user',
          parts: [
            {
              functionResponse: {
                id: 'fc-empty-inv',
                name: 'toolTwo',
                response: {ok: true},
              },
            },
          ],
        },
      }),
    ).rejects.toThrow(
      'Function call event for function response IDs (fc-empty-inv) has no invocationId; cannot resolve a single invocation to resume.',
    );

    const nonResumableAgent = new CapturingAgent('rootAgent', 'handled');
    await using nonResumableRunner = new InMemoryRunner({
      agent: nonResumableAgent,
      appName: TEST_APP_NAME,
    });
    const nonResumableSession =
      await nonResumableRunner.sessionService.createSession({
        appName: nonResumableRunner.appName,
        userId: TEST_USER_ID,
      });
    await nonResumableRunner.sessionService.appendEvent({
      session: nonResumableSession,
      event: createEvent({
        invocationId: 'inv-known',
        author: 'rootAgent',
        content: {
          role: 'model',
          parts: [{functionCall: {id: 'fc-known', name: 'toolOne', args: {}}}],
        },
      }),
    });
    await nonResumableRunner.sessionService.appendEvent({
      session: nonResumableSession,
      event: createEvent({
        invocationId: '',
        author: 'rootAgent',
        content: {
          role: 'model',
          parts: [
            {functionCall: {id: 'fc-empty-inv', name: 'toolTwo', args: {}}},
          ],
        },
      }),
    });

    const mixedEvents = await collectEvents(nonResumableRunner, {
      userId: TEST_USER_ID,
      sessionId: nonResumableSession.id,
      newMessage: {
        role: 'user',
        parts: [
          {
            functionResponse: {
              id: 'fc-known',
              name: 'toolOne',
              response: {ok: true},
            },
          },
          {
            functionResponse: {
              id: 'fc-empty-inv',
              name: 'toolTwo',
              response: {ok: true},
            },
          },
        ],
      },
    });
    expect(mixedEvents[0]?.invocationId).toBeTruthy();
    expect(mixedEvents[0]?.invocationId).not.toBe('inv-known');

    const singleEmptyEvents = await collectEvents(nonResumableRunner, {
      userId: TEST_USER_ID,
      sessionId: nonResumableSession.id,
      newMessage: {
        role: 'user',
        parts: [
          {
            functionResponse: {
              id: 'fc-empty-inv',
              name: 'toolTwo',
              response: {ok: true},
            },
          },
        ],
      },
    });
    expect(singleEmptyEvents[0]?.invocationId).toBeTruthy();
    expect(singleEmptyEvents[0]?.invocationId).not.toBe('inv-known');
  });

  it('skips duplicating the user message when resuming with a non-function-response message', async () => {
    let userCallbackCount = 0;
    class TrackingPlugin extends BasePlugin {
      constructor() {
        super('trackingPlugin');
      }

      override async onUserMessageCallback(): Promise<Content | undefined> {
        userCallbackCount++;
        return undefined;
      }
    }

    const agent = new CapturingAgent('rootAgent', 'finished');
    await using runner = new InMemoryRunner({
      app: createResumableApp(agent, [new TrackingPlugin()]),
    });
    const session = await runner.sessionService.createSession({
      appName: runner.appName,
      userId: TEST_USER_ID,
    });
    await runner.sessionService.appendEvent({
      session,
      event: createEvent({
        invocationId: 'inv-dedup',
        author: 'user',
        content: {role: 'user', parts: [{text: 'original prompt'}]},
      }),
    });

    const events = await collectEvents(runner, {
      userId: TEST_USER_ID,
      sessionId: session.id,
      invocationId: 'inv-dedup',
      newMessage: {role: 'user', parts: [{text: 'duplicate prompt'}]},
    });

    expect(events).toHaveLength(2);
    expect(userCallbackCount).toBe(0);
    const updatedSession = await runner.sessionService.getSession({
      appName: runner.appName,
      userId: TEST_USER_ID,
      sessionId: session.id,
    });
    const userEvents = (updatedSession?.events ?? []).filter(
      (event) => event.author === 'user',
    );
    expect(userEvents).toHaveLength(1);
    expect(userEvents[0]?.content?.parts?.[0]?.text).toBe('original prompt');
  });

  it('persists sanitized stateDelta and warns when resuming with an invocationId, duplicate user message, and stateDelta', async () => {
    const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => {});
    let userCallbackCount = 0;
    class TrackingPlugin extends BasePlugin {
      constructor() {
        super('trackingPlugin');
      }

      override async onUserMessageCallback(): Promise<Content | undefined> {
        userCallbackCount++;
        return undefined;
      }
    }

    const agent = new CapturingAgent('rootAgent', 'finished');
    await using runner = new InMemoryRunner({
      app: createResumableApp(agent, [new TrackingPlugin()]),
    });
    const session = await runner.sessionService.createSession({
      appName: runner.appName,
      userId: TEST_USER_ID,
    });
    await runner.sessionService.appendEvent({
      session,
      event: createEvent({
        invocationId: 'inv-dedup-state',
        author: 'user',
        content: {role: 'user', parts: [{text: 'original prompt'}]},
      }),
    });

    const events = await collectEvents(runner, {
      userId: TEST_USER_ID,
      sessionId: session.id,
      invocationId: 'inv-dedup-state',
      newMessage: {role: 'user', parts: [{text: 'duplicate prompt'}]},
      stateDelta: {
        resumeFlag: 'kept',
        'app:sharedFlag': 'allowed',
        __adk_internal_blocked: 'blocked',
      },
      customMetadata: {
        traceId: 'trace-dedup',
        [`${INTERNAL_METADATA_PREFIX}secret`]: 'stripped',
      },
    });

    expect(events).toHaveLength(2);
    expect(userCallbackCount).toBe(0);
    expect(warnSpy).toHaveBeenCalledWith(
      'Invocation inv-dedup-state already has a user message; skipping duplicate user message append.',
    );
    expect(warnSpy).toHaveBeenCalledWith(
      expect.stringContaining('__adk_internal_blocked'),
    );

    const updatedSession = await runner.sessionService.getSession({
      appName: runner.appName,
      userId: TEST_USER_ID,
      sessionId: session.id,
    });
    expect(updatedSession?.state['resumeFlag']).toBe('kept');
    expect(updatedSession?.state['app:sharedFlag']).toBe('allowed');
    expect(updatedSession?.state['__adk_internal_blocked']).toBeUndefined();

    const contentUserEvents = (updatedSession?.events ?? []).filter(
      (event) => event.author === 'user' && Boolean(event.content),
    );
    expect(contentUserEvents).toHaveLength(1);
    expect(contentUserEvents[0]?.content?.parts?.[0]?.text).toBe(
      'original prompt',
    );

    const stateDeltaEvents = (updatedSession?.events ?? []).filter(
      (event) =>
        event.author === 'user' &&
        !event.content &&
        Boolean(event.actions.stateDelta),
    );
    expect(stateDeltaEvents).toHaveLength(1);
    expect(stateDeltaEvents[0]?.actions.stateDelta).toEqual({
      resumeFlag: 'kept',
      'app:sharedFlag': 'allowed',
    });
    expect(stateDeltaEvents[0]?.customMetadata).toEqual({
      traceId: 'trace-dedup',
    });
  });

  it('warns, skips duplicate user message append, and persists stateDelta when reusing an explicit invocationId on a non-resumable runner', async () => {
    const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => {});
    let userCallbackCount = 0;
    class TrackingPlugin extends BasePlugin {
      constructor() {
        super('trackingPlugin');
      }

      override async onUserMessageCallback(): Promise<Content | undefined> {
        userCallbackCount++;
        return undefined;
      }
    }

    const agent = new CapturingAgent('rootAgent', 'ok');
    await using runner = new InMemoryRunner({
      agent,
      appName: TEST_APP_NAME,
      plugins: [new TrackingPlugin()],
    });
    const session = await runner.sessionService.createSession({
      appName: runner.appName,
      userId: TEST_USER_ID,
    });

    await collectEvents(runner, {
      userId: TEST_USER_ID,
      sessionId: session.id,
      invocationId: 'inv-explicit-reuse',
      newMessage: {role: 'user', parts: [{text: 'first message'}]},
    });

    await collectEvents(runner, {
      userId: TEST_USER_ID,
      sessionId: session.id,
      invocationId: 'inv-explicit-reuse',
      newMessage: {role: 'user', parts: [{text: 'second message'}]},
      stateDelta: {reusedKey: 1},
    });

    expect(userCallbackCount).toBe(1);
    expect(warnSpy).toHaveBeenCalledWith(
      'Invocation inv-explicit-reuse already has a user message; skipping duplicate user message append.',
    );

    const updatedSession = await runner.sessionService.getSession({
      appName: runner.appName,
      userId: TEST_USER_ID,
      sessionId: session.id,
    });
    expect(updatedSession?.state['reusedKey']).toBe(1);
    const contentUserEvents = (updatedSession?.events ?? []).filter(
      (event) => event.author === 'user' && Boolean(event.content),
    );
    expect(contentUserEvents).toHaveLength(1);
    expect(contentUserEvents[0]?.content?.parts?.[0]?.text).toBe(
      'first message',
    );
  });

  it('leaves event.branch unset when a single user message answers function calls from multiple ParallelAgent branches', async () => {
    class BranchCheckingAgent extends BaseAgent {
      readonly observedUserResponseCounts: number[] = [];

      constructor(
        name: string,
        private readonly callId: string,
        private readonly scope: string,
      ) {
        super({name});
      }

      protected override async *runAsyncImpl(
        context: InvocationContext,
      ): AsyncGenerator<Event, void, void> {
        const branchEvents = context.getEvents({
          currentInvocation: true,
          currentBranch: true,
        });
        const matchingUserResponses = branchEvents.filter(
          (event) =>
            event.author === 'user' &&
            getFunctionResponses(event).some(
              (response) => response.id === this.callId,
            ),
        );
        this.observedUserResponseCounts.push(matchingUserResponses.length);

        if (matchingUserResponses.length > 0) {
          yield createEvent({
            invocationId: context.invocationId,
            author: this.name,
            branch: context.branch,
            content: {role: 'model', parts: [{text: `${this.name} resumed`}]},
          });
          context.setAgentState(this.name, {endOfAgent: true});
          yield this.createAgentStateEvent(context);
          return;
        }

        yield createEvent({
          invocationId: context.invocationId,
          author: this.name,
          branch: context.branch,
          isolationScope: this.scope,
          longRunningToolIds: [this.callId],
          content: {
            role: 'model',
            parts: [
              {
                functionCall: {
                  id: this.callId,
                  name: 'longRunningTask',
                  args: {},
                },
              },
            ],
          },
        });
      }

      protected override async *runLiveImpl(): AsyncGenerator<
        Event,
        void,
        void
      > {}
    }

    const subAgent1 = new BranchCheckingAgent(
      'subAgent1',
      'fc-parallel-1',
      'scope-1',
    );
    const subAgent2 = new BranchCheckingAgent(
      'subAgent2',
      'fc-parallel-2',
      'scope-2',
    );
    const subAgent3 = new BranchCheckingAgent(
      'subAgent3',
      'fc-parallel-3',
      'scope-3',
    );
    const parallelAgent = new ParallelAgent({
      name: 'rootAgent',
      subAgents: [subAgent1, subAgent2, subAgent3],
    });
    await using runner = new InMemoryRunner({
      app: createResumableApp(parallelAgent),
    });
    const session = await runner.sessionService.createSession({
      appName: runner.appName,
      userId: TEST_USER_ID,
    });

    await collectEvents(runner, {
      userId: TEST_USER_ID,
      sessionId: session.id,
      newMessage: {role: 'user', parts: [{text: 'start parallel branches'}]},
    });

    const resumedEvents = await collectEvents(runner, {
      userId: TEST_USER_ID,
      sessionId: session.id,
      newMessage: {
        role: 'user',
        parts: [
          {
            functionResponse: {
              id: 'fc-parallel-1',
              name: 'longRunningTask',
              response: {ok: 1},
            },
          },
          {
            functionResponse: {
              id: 'fc-parallel-2',
              name: 'longRunningTask',
              response: {ok: 2},
            },
          },
        ],
      },
    });

    expect(subAgent1.observedUserResponseCounts).toEqual([0, 1]);
    expect(subAgent2.observedUserResponseCounts).toEqual([0, 1]);
    expect(subAgent3.observedUserResponseCounts).toEqual([0, 0]);
    expect(
      resumedEvents.some(
        (event) => event.author === 'subAgent1' && event.actions.endOfAgent,
      ),
    ).toBe(true);
    expect(
      resumedEvents.some(
        (event) => event.author === 'subAgent2' && event.actions.endOfAgent,
      ),
    ).toBe(true);
    expect(
      resumedEvents.some(
        (event) => event.author === 'subAgent3' && event.actions.endOfAgent,
      ),
    ).toBe(false);

    const updatedSession = await runner.sessionService.getSession({
      appName: runner.appName,
      userId: TEST_USER_ID,
      sessionId: session.id,
    });
    const sharedUserEvent = updatedSession?.events.find(
      (event) =>
        event.author === 'user' &&
        getFunctionResponses(event).some(
          (response) => response.id === 'fc-parallel-1',
        ),
    );
    expect(sharedUserEvent).toBeDefined();
    expect(sharedUserEvent?.branch).toBeUndefined();
    expect(sharedUserEvent?.isolationScope).toBeUndefined();
  });

  it('stamps branch from the matching functionCall onto a resumed user functionResponse inside a ParallelAgent', async () => {
    const firstModel = new ScriptedLlm([
      {functionCall: {name: 'longRunningTask', args: {}}},
      'branch one resumed',
    ]);
    const secondModel = new ScriptedLlm(['branch two finished']);
    const parallelAgent = new ParallelAgent({
      name: 'rootAgent',
      subAgents: [
        new LlmAgent({
          name: 'subAgent1',
          model: firstModel,
          tools: [createLongRunningTaskTool()],
        }),
        new LlmAgent({
          name: 'subAgent2',
          model: secondModel,
        }),
      ],
    });
    await using runner = new InMemoryRunner({
      app: createResumableApp(parallelAgent),
    });
    const session = await runner.sessionService.createSession({
      appName: runner.appName,
      userId: TEST_USER_ID,
    });

    const firstEvents = await collectEvents(runner, {
      userId: TEST_USER_ID,
      sessionId: session.id,
      newMessage: {role: 'user', parts: [{text: 'run parallel'}]},
    });
    const callEvent = firstEvents.find(
      (event) => getFunctionCalls(event).length > 0,
    );
    const callId = callEvent ? getFunctionCalls(callEvent)[0]?.id : undefined;
    expect(callEvent?.branch).toBe('rootAgent.subAgent1');
    expect(typeof callId).toBe('string');
    expect(firstModel.callCount).toBe(1);
    expect(secondModel.callCount).toBe(1);

    const resumedEvents = await collectEvents(runner, {
      userId: TEST_USER_ID,
      sessionId: session.id,
      newMessage: {
        role: 'user',
        parts: [
          {
            functionResponse: {
              id: callId,
              name: 'longRunningTask',
              response: {result: 'complete'},
            },
          },
        ],
      },
    });

    expect(firstModel.callCount).toBe(2);
    expect(secondModel.callCount).toBe(1);

    const updatedSession = await runner.sessionService.getSession({
      appName: runner.appName,
      userId: TEST_USER_ID,
      sessionId: session.id,
    });
    const userFrEvent = updatedSession?.events.find(
      (event) =>
        event.author === 'user' &&
        event.content?.parts?.some(
          (part) => part.functionResponse?.id === callId,
        ),
    );
    expect(userFrEvent?.branch).toBe('rootAgent.subAgent1');

    const textEvent = resumedEvents.find(
      (event) => event.content?.parts?.[0]?.text === 'branch one resumed',
    );
    expect(textEvent?.author).toBe('subAgent1');
    expect(textEvent?.branch).toBe('rootAgent.subAgent1');
    expect(
      resumedEvents.some(
        (event) => event.author === 'subAgent1' && event.actions.endOfAgent,
      ),
    ).toBe(true);
    expect(
      resumedEvents.some(
        (event) => event.author === 'rootAgent' && event.actions.endOfAgent,
      ),
    ).toBe(true);
  });

  it('stamps isolationScope from the matching functionCall onto a resumed user functionResponse', async () => {
    const agent = new CapturingAgent('rootAgent', 'scoped reply');
    await using runner = new InMemoryRunner({app: createResumableApp(agent)});
    const session = await runner.sessionService.createSession({
      appName: runner.appName,
      userId: TEST_USER_ID,
    });
    await runner.sessionService.appendEvent({
      session,
      event: createEvent({
        invocationId: 'inv-scoped',
        author: 'user',
        content: {role: 'user', parts: [{text: 'start scoped'}]},
      }),
    });
    await runner.sessionService.appendEvent({
      session,
      event: createEvent({
        invocationId: 'inv-scoped',
        author: 'rootAgent',
        branch: 'rootAgent.worker',
        isolationScope: 'scope-branch-1',
        longRunningToolIds: ['fc-scoped-1'],
        content: {
          role: 'model',
          parts: [
            {
              functionCall: {
                id: 'fc-scoped-1',
                name: 'longRunningTask',
                args: {},
              },
            },
          ],
        },
      }),
    });

    await collectEvents(runner, {
      userId: TEST_USER_ID,
      sessionId: session.id,
      newMessage: {
        role: 'user',
        parts: [
          {
            functionResponse: {
              id: 'fc-scoped-1',
              name: 'longRunningTask',
              response: {result: 'ok'},
            },
          },
        ],
      },
    });

    const updatedSession = await runner.sessionService.getSession({
      appName: runner.appName,
      userId: TEST_USER_ID,
      sessionId: session.id,
    });
    const userFrEvent = updatedSession?.events.find(
      (event) =>
        event.author === 'user' &&
        event.content?.parts?.some(
          (part) => part.functionResponse?.id === 'fc-scoped-1',
        ),
    );
    expect(userFrEvent?.branch).toBe('rootAgent.worker');
    expect(userFrEvent?.isolationScope).toBe('scope-branch-1');
  });

  it('routes a sub-agent-started paused invocation via determineAgentForResumption and restores its non-tool branch', async () => {
    let observedBranch: string | undefined;
    const subModel = new ScriptedLlm([
      'initial sub reply',
      {functionCall: {name: 'longRunningTask', args: {}}},
      'sub resumed reply',
    ]);
    const rootModel = new ScriptedLlm([
      {functionCall: {name: 'transfer_to_agent', args: {agent_name: 'subLlm'}}},
    ]);
    const subLlm = new LlmAgent({
      name: 'subLlm',
      model: subModel,
      tools: [createLongRunningTaskTool()],
      beforeAgentCallback: (ctx) => {
        observedBranch = ctx.invocationContext.branch;
        return undefined;
      },
    });
    const rootAgent = new LlmAgent({
      name: 'rootAgent',
      model: rootModel,
      subAgents: [subLlm],
    });
    await using runner = new InMemoryRunner({
      app: createResumableApp(rootAgent),
    });
    const session = await runner.sessionService.createSession({
      appName: runner.appName,
      userId: TEST_USER_ID,
    });

    // Turn 1: rootAgent transfers to subLlm and completes.
    await collectEvents(runner, {
      userId: TEST_USER_ID,
      sessionId: session.id,
      newMessage: {role: 'user', parts: [{text: 'transfer me'}]},
    });
    expect(rootModel.callCount).toBe(1);
    expect(subModel.callCount).toBe(1);

    // Turn 2: starts directly on subLlm (rootAgent is absent from endOfAgents) and pauses.
    const turn2Events = await collectEvents(runner, {
      userId: TEST_USER_ID,
      sessionId: session.id,
      newMessage: {role: 'user', parts: [{text: 'start long task'}]},
    });
    const turn2InvocationId = turn2Events[0]?.invocationId;
    const callEvent = turn2Events.find(
      (event) => getFunctionCalls(event).length > 0,
    );
    const callId = callEvent ? getFunctionCalls(callEvent)[0]?.id : undefined;
    expect(typeof turn2InvocationId).toBe('string');
    expect(typeof callId).toBe('string');
    expect(rootModel.callCount).toBe(1);
    expect(subModel.callCount).toBe(2);

    // Append a non-tool branched event for subLlm followed by a tool-branch
    // event (`helperTool@<fcId>`) that restoreBranchFromHistory must skip.
    const currentSession = await runner.sessionService.getSession({
      appName: runner.appName,
      userId: TEST_USER_ID,
      sessionId: session.id,
    });
    expect(currentSession).toBeDefined();
    if (currentSession) {
      await runner.sessionService.appendEvent({
        session: currentSession,
        event: createEvent({
          invocationId: turn2InvocationId,
          author: 'subLlm',
          branch: 'rootAgent.subLlm',
          content: {role: 'model', parts: [{text: 'sub branch progress'}]},
        }),
      });
      await runner.sessionService.appendEvent({
        session: currentSession,
        event: createEvent({
          invocationId: turn2InvocationId,
          author: 'subLlm',
          branch: `rootAgent.subLlm.helperTool@${callId}`,
          content: {role: 'model', parts: [{text: 'tool progress'}]},
        }),
      });
    }

    observedBranch = undefined;
    const resumedEvents = await collectEvents(runner, {
      userId: TEST_USER_ID,
      sessionId: session.id,
      invocationId: turn2InvocationId,
      newMessage: {
        role: 'user',
        parts: [
          {
            functionResponse: {
              id: callId,
              name: 'longRunningTask',
              response: {done: true},
            },
          },
        ],
      },
    });

    expect(rootModel.callCount).toBe(1);
    expect(subModel.callCount).toBe(3);
    expect(observedBranch).toBe('rootAgent.subLlm');
    expect(resumedEvents[0]?.author).toBe('subLlm');
    expect(resumedEvents[0]?.content?.parts?.[0]?.text).toBe(
      'sub resumed reply',
    );
    expect(resumedEvents[1]?.actions.endOfAgent).toBe(true);
  });

  it('updates invocationContext.userContent when onUserMessageCallback replaces the message', async () => {
    const replacementMessage: Content = {
      role: 'user',
      parts: [{text: 'replaced by plugin'}],
    };
    class ReplacingPlugin extends BasePlugin {
      constructor() {
        super('replacingPlugin');
      }

      override async onUserMessageCallback(): Promise<Content | undefined> {
        return replacementMessage;
      }
    }

    const agent = new CapturingAgent('rootAgent', 'ack');
    await using runner = new InMemoryRunner({
      agent,
      appName: TEST_APP_NAME,
      plugins: [new ReplacingPlugin()],
    });
    const session = await runner.sessionService.createSession({
      appName: runner.appName,
      userId: TEST_USER_ID,
    });

    await collectEvents(runner, {
      userId: TEST_USER_ID,
      sessionId: session.id,
      newMessage: {role: 'user', parts: [{text: 'original'}]},
    });

    expect(agent.seenUserContents[0]).toEqual(replacementMessage);
  });

  it('throws SessionNotFoundError when the session is missing and autoCreateSession is false', async () => {
    const agent = new CapturingAgent('rootAgent');
    await using runner = new Runner({
      appName: TEST_APP_NAME,
      agent,
      sessionService: new InMemorySessionService(),
    });

    let caught: unknown;
    try {
      await collectEvents(runner, {
        userId: TEST_USER_ID,
        sessionId: 'missing-session',
        newMessage: {role: 'user', parts: [{text: 'hello'}]},
      });
    } catch (error: unknown) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(SessionNotFoundError);
    expect(caught).toBeInstanceOf(Error);
    if (caught instanceof SessionNotFoundError) {
      expect(caught.name).toBe('SessionNotFoundError');
      expect(caught.message).toBe(
        `Session not found: missing-session (appName=${TEST_APP_NAME}, userId=${TEST_USER_ID})`,
      );
    }
  });

  it('keeps a resumable SequentialAgent paused across invocationId-only resume on mixed fast and long-running calls until user functionResponse arrives', async () => {
    const fastSpy = vi.fn(async () => ({fastStatus: 'done'}));
    const fastTool = new FunctionTool({
      name: 'fastStep',
      description: 'Completes synchronously alongside a long-running call.',
      execute: fastSpy,
    });
    const lroTool = createLongRunningTaskTool();

    let step1Calls = 0;
    class MixedTurnLlm extends BaseLlm {
      constructor() {
        super({model: 'mixed-turn-llm'});
      }

      override async *generateContentAsync(): AsyncGenerator<
        LlmResponse,
        void,
        void
      > {
        step1Calls++;
        if (step1Calls === 1) {
          yield {
            content: {
              role: 'model',
              parts: [
                {functionCall: {id: 'fast-seq-1', name: 'fastStep', args: {}}},
                {
                  functionCall: {
                    id: 'lro-seq-1',
                    name: 'longRunningTask',
                    args: {},
                  },
                },
              ],
            },
          };
          return;
        }
        yield {
          content: {
            role: 'model',
            parts: [{text: 'step1 completed'}],
          },
        };
      }

      override async connect(): Promise<BaseLlmConnection> {
        throw new Error('Live connection not used.');
      }
    }

    const step1 = new LlmAgent({
      name: 'step1',
      model: new MixedTurnLlm(),
      tools: [fastTool, lroTool],
    });
    const step2Model = new ScriptedLlm(['step2 completed']);
    const step2 = new LlmAgent({
      name: 'step2',
      model: step2Model,
    });
    const seqAgent = new SequentialAgent({
      name: 'seqRoot',
      subAgents: [step1, step2],
    });

    await using runner = new InMemoryRunner({
      app: createResumableApp(seqAgent),
    });
    const session = await runner.sessionService.createSession({
      appName: runner.appName,
      userId: TEST_USER_ID,
    });

    const initialEvents = await collectEvents(runner, {
      userId: TEST_USER_ID,
      sessionId: session.id,
      newMessage: {role: 'user', parts: [{text: 'run sequence'}]},
    });
    const pausedInvocationId = initialEvents[0]?.invocationId;
    expect(typeof pausedInvocationId).toBe('string');
    expect(fastSpy).toHaveBeenCalledTimes(1);
    expect(step1Calls).toBe(1);
    expect(step2Model.callCount).toBe(0);
    expect(initialEvents.some((event) => event.actions.endOfAgent)).toBe(false);

    // Resuming with invocationId alone before the user answers lro-seq-1 must
    // yield zero events without advancing to step2.
    const stillPausedEvents = await collectEvents(runner, {
      userId: TEST_USER_ID,
      sessionId: session.id,
      invocationId: pausedInvocationId,
    });
    expect(stillPausedEvents).toEqual([]);
    expect(step1Calls).toBe(1);
    expect(step2Model.callCount).toBe(0);

    // Answering lro-seq-1 resumes step1, advances to step2, and ends seqRoot.
    const completedEvents = await collectEvents(runner, {
      userId: TEST_USER_ID,
      sessionId: session.id,
      newMessage: {
        role: 'user',
        parts: [
          {
            functionResponse: {
              id: 'lro-seq-1',
              name: 'longRunningTask',
              response: {status: 'done'},
            },
          },
        ],
      },
    });
    expect(step1Calls).toBe(2);
    expect(step2Model.callCount).toBe(1);
    expect(
      completedEvents.every(
        (event) => event.invocationId === pausedInvocationId,
      ),
    ).toBe(true);
    expect(completedEvents.at(-1)?.author).toBe('seqRoot');
    expect(completedEvents.at(-1)?.actions.endOfAgent).toBe(true);
  });

  it.each([false, true])(
    'starts a fresh Workflow turn after a structured functionResponse resume without replaying the finished run (isResumable: %s)',
    async (isResumable) => {
      const runs: string[] = [];
      const ask = new FunctionNode(
        'ask',
        (ctx: NodeContext) => {
          runs.push('ask');
          const reply = ctx.resumeInputs['gate-1'];
          if (reply === undefined) {
            return new RequestInput({
              interruptId: 'gate-1',
              message: 'Approve this workflow run?',
              responseSchema: {
                type: Type.OBJECT,
                properties: {approved: {type: Type.BOOLEAN}},
                required: ['approved'],
              },
            });
          }
          return JSON.stringify(reply);
        },
        {rerunOnResume: true},
      );
      const after = new FunctionNode(
        'after',
        (_ctx: NodeContext, input: unknown) => {
          runs.push('after');
          const serialized =
            typeof input === 'string' ? input : JSON.stringify(input);
          return `after:${serialized}`;
        },
      );
      const workflow = new Workflow({
        name: 'hitlWorkflow',
        edges: [['START', ask, after]],
      });

      await using runner = isResumable
        ? new InMemoryRunner({
            app: new App({
              name: TEST_APP_NAME,
              rootAgent: workflow,
              resumabilityConfig: createResumabilityConfig({isResumable: true}),
            }),
          })
        : new InMemoryRunner({agent: workflow, appName: TEST_APP_NAME});
      const session = await runner.sessionService.createSession({
        appName: runner.appName,
        userId: TEST_USER_ID,
      });

      const turn1 = await collectEvents(runner, {
        userId: TEST_USER_ID,
        sessionId: session.id,
        newMessage: {role: 'user', parts: [{text: 'first'}]},
      });
      const turn1InvocationId = turn1[0]?.invocationId;
      expect(typeof turn1InvocationId).toBe('string');
      expect(
        turn1.some((event) =>
          getFunctionCalls(event).some(
            (call) =>
              call.name === REQUEST_INPUT_FUNCTION_CALL_NAME &&
              call.id === 'gate-1',
          ),
        ),
      ).toBe(true);
      expect(runs).toEqual(['ask']);

      const turn2 = await collectEvents(runner, {
        userId: TEST_USER_ID,
        sessionId: session.id,
        newMessage: {
          role: 'user',
          parts: [
            {
              functionResponse: {
                id: 'gate-1',
                name: REQUEST_INPUT_FUNCTION_CALL_NAME,
                response: {approved: true},
              },
            },
          ],
        },
      });
      const turn2InvocationId = turn2[0]?.invocationId;
      expect(typeof turn2InvocationId).toBe('string');
      expect(turn2InvocationId).not.toBe(turn1InvocationId);
      expect(
        turn2.some((event) => event.output === 'after:{"approved":true}'),
      ).toBe(true);
      expect(runs).toEqual(['ask', 'ask', 'after']);

      const turn3 = await collectEvents(runner, {
        userId: TEST_USER_ID,
        sessionId: session.id,
        newMessage: {role: 'user', parts: [{text: 'second'}]},
      });
      const turn3InvocationId = turn3[0]?.invocationId;
      expect(typeof turn3InvocationId).toBe('string');
      expect(turn3InvocationId).not.toBe(turn1InvocationId);
      expect(turn3InvocationId).not.toBe(turn2InvocationId);
      expect(runs).toEqual(['ask', 'ask', 'after', 'ask']);
      expect(
        turn3.some((event) =>
          getFunctionCalls(event).some(
            (call) =>
              call.name === REQUEST_INPUT_FUNCTION_CALL_NAME &&
              call.id === 'gate-1',
          ),
        ),
      ).toBe(true);
      expect(turn3.some((event) => event.output !== undefined)).toBe(false);
    },
  );

  it.each([false, true])(
    'ignores explicit invocationId with functionResponse on a Workflow root and starts a fresh text turn afterward (isResumable: %s)',
    async (isResumable) => {
      const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => {});
      const runs: string[] = [];
      const ask = new FunctionNode(
        'ask',
        (ctx: NodeContext) => {
          runs.push('ask');
          const reply = ctx.resumeInputs['gate-1'];
          if (reply === undefined) {
            return new RequestInput({
              interruptId: 'gate-1',
              message: 'Approve this workflow run?',
              responseSchema: {
                type: Type.OBJECT,
                properties: {approved: {type: Type.BOOLEAN}},
                required: ['approved'],
              },
            });
          }
          return JSON.stringify(reply);
        },
        {rerunOnResume: true},
      );
      const after = new FunctionNode(
        'after',
        (_ctx: NodeContext, input: unknown) => {
          runs.push('after');
          const serialized =
            typeof input === 'string' ? input : JSON.stringify(input);
          return `after:${serialized}`;
        },
      );
      const workflow = new Workflow({
        name: 'hitlWorkflowExplicitId',
        edges: [['START', ask, after]],
      });

      await using runner = isResumable
        ? new InMemoryRunner({
            app: new App({
              name: TEST_APP_NAME,
              rootAgent: workflow,
              resumabilityConfig: createResumabilityConfig({isResumable: true}),
            }),
          })
        : new InMemoryRunner({agent: workflow, appName: TEST_APP_NAME});
      const session = await runner.sessionService.createSession({
        appName: runner.appName,
        userId: TEST_USER_ID,
      });

      const turn1 = await collectEvents(runner, {
        userId: TEST_USER_ID,
        sessionId: session.id,
        newMessage: {role: 'user', parts: [{text: 'first'}]},
      });
      const turn1InvocationId = turn1[0]?.invocationId;
      expect(typeof turn1InvocationId).toBe('string');
      expect(runs).toEqual(['ask']);

      const turn2 = await collectEvents(runner, {
        userId: TEST_USER_ID,
        sessionId: session.id,
        invocationId: turn1InvocationId,
        newMessage: {
          role: 'user',
          parts: [
            {
              functionResponse: {
                id: 'gate-1',
                name: REQUEST_INPUT_FUNCTION_CALL_NAME,
                response: {approved: true},
              },
            },
          ],
        },
      });
      const turn2InvocationId = turn2[0]?.invocationId;
      expect(typeof turn2InvocationId).toBe('string');
      expect(turn2InvocationId).not.toBe(turn1InvocationId);
      expect(warnSpy).toHaveBeenCalledWith(
        `Provided invocationId ${turn1InvocationId} is ignored for workflow roots; generating a fresh invocationId.`,
      );
      expect(
        turn2.some((event) => event.output === 'after:{"approved":true}'),
      ).toBe(true);
      expect(runs).toEqual(['ask', 'ask', 'after']);

      const turn3 = await collectEvents(runner, {
        userId: TEST_USER_ID,
        sessionId: session.id,
        newMessage: {role: 'user', parts: [{text: 'second'}]},
      });
      const turn3InvocationId = turn3[0]?.invocationId;
      expect(typeof turn3InvocationId).toBe('string');
      expect(turn3InvocationId).not.toBe(turn1InvocationId);
      expect(turn3InvocationId).not.toBe(turn2InvocationId);
      expect(runs).toEqual(['ask', 'ask', 'after', 'ask']);
      expect(
        turn3.some((event) =>
          getFunctionCalls(event).some(
            (call) =>
              call.name === REQUEST_INPUT_FUNCTION_CALL_NAME &&
              call.id === 'gate-1',
          ),
        ),
      ).toBe(true);
      expect(turn3.some((event) => event.output !== undefined)).toBe(false);
    },
  );

  it.each([false, true])(
    'keeps a paused Workflow root waiting on an invocationId-only resume (isResumable: %s)',
    async (isResumable) => {
      const runs: string[] = [];
      const ask = new FunctionNode(
        'ask',
        (ctx: NodeContext) => {
          runs.push('ask');
          const reply = ctx.resumeInputs['gate-1'];
          if (reply === undefined) {
            return new RequestInput({
              interruptId: 'gate-1',
              message: 'Reply to workflow?',
            });
          }
          return `got:${reply}`;
        },
        {rerunOnResume: true},
      );
      const after = new FunctionNode(
        'after',
        (_ctx: NodeContext, input: unknown) => {
          runs.push('after');
          return `after:${input}`;
        },
      );
      const workflow = new Workflow({
        name: 'hitlWorkflowIdOnly',
        edges: [['START', ask, after]],
      });

      await using runner = isResumable
        ? new InMemoryRunner({
            app: new App({
              name: TEST_APP_NAME,
              rootAgent: workflow,
              resumabilityConfig: createResumabilityConfig({isResumable: true}),
            }),
          })
        : new InMemoryRunner({agent: workflow, appName: TEST_APP_NAME});
      const session = await runner.sessionService.createSession({
        appName: runner.appName,
        userId: TEST_USER_ID,
      });

      const turn1 = await collectEvents(runner, {
        userId: TEST_USER_ID,
        sessionId: session.id,
        newMessage: {role: 'user', parts: [{text: 'first'}]},
      });
      const turn1InvocationId = turn1[0]?.invocationId;
      expect(typeof turn1InvocationId).toBe('string');
      expect(runs).toEqual(['ask']);
      const sessionBefore = await runner.sessionService.getSession({
        appName: runner.appName,
        userId: TEST_USER_ID,
        sessionId: session.id,
      });
      const eventCountBefore = sessionBefore?.events.length ?? 0;

      // The run is waiting for a person, so resuming it by id alone keeps it
      // waiting. The original message must not be taken as the answer.
      await collectEvents(runner, {
        userId: TEST_USER_ID,
        sessionId: session.id,
        invocationId: turn1InvocationId,
      });

      expect(runs).toEqual(['ask']);
      const sessionAfter = await runner.sessionService.getSession({
        appName: runner.appName,
        userId: TEST_USER_ID,
        sessionId: session.id,
      });
      const added = sessionAfter?.events.slice(eventCountBefore) ?? [];
      expect(added.every((event) => event.output === undefined)).toBe(true);
    },
  );

  it('stamps the active invocationId on custom BaseAgent events omitting invocationId so functionResponse resumption succeeds', async () => {
    const callbackInvocationIds: string[] = [];
    class InspectingPlugin extends BasePlugin {
      constructor() {
        super('inspectingPlugin');
      }

      override async onEventCallback({
        event,
      }: {
        invocationContext: InvocationContext;
        event: Event;
      }): Promise<Event | undefined> {
        callbackInvocationIds.push(event.invocationId);
        return undefined;
      }
    }

    class WorkerAgent extends BaseAgent {
      constructor() {
        super({name: 'workerAgent'});
      }

      protected override async *runAsyncImpl(
        context: InvocationContext,
      ): AsyncGenerator<Event, void, void> {
        const lastEvent = context.session.events.at(-1);
        const lroReply = getFunctionResponses(lastEvent ?? createEvent()).find(
          (fr) => fr.id === 'fc-omitted-inv',
        );
        if (lroReply) {
          yield createEvent({
            author: this.name,
            content: {
              role: 'model',
              parts: [{text: `completed:${String(lroReply.response?.['ok'])}`}],
            },
          });
          return;
        }
        yield createEvent({
          author: this.name,
          longRunningToolIds: ['fc-omitted-inv'],
          content: {
            role: 'model',
            parts: [
              {
                functionCall: {
                  id: 'fc-omitted-inv',
                  name: 'lroTask',
                  args: {},
                },
              },
            ],
          },
        });
      }

      protected override async *runLiveImpl(): AsyncGenerator<
        Event,
        void,
        void
      > {}
    }

    class OrchestratorAgent extends BaseAgent {
      constructor(subAgents: BaseAgent[]) {
        super({name: 'rootAgent', subAgents});
      }

      protected override async *runAsyncImpl(
        context: InvocationContext,
      ): AsyncGenerator<Event, void, void> {
        const worker = this.findSubAgent('workerAgent');
        if (worker) {
          yield* worker.runAsync(context);
        }
      }

      protected override async *runLiveImpl(): AsyncGenerator<
        Event,
        void,
        void
      > {}
    }

    const rootAgent = new OrchestratorAgent([new WorkerAgent()]);
    await using runner = new InMemoryRunner({
      app: createResumableApp(rootAgent, [new InspectingPlugin()]),
    });
    const session = await runner.sessionService.createSession({
      appName: runner.appName,
      userId: TEST_USER_ID,
    });

    const initialEvents = await collectEvents(runner, {
      userId: TEST_USER_ID,
      sessionId: session.id,
      newMessage: {role: 'user', parts: [{text: 'start lro'}]},
    });

    expect(initialEvents).toHaveLength(1);
    const callEvent = initialEvents[0];
    expect(isEvent(callEvent)).toBe(true);
    expect(callEvent?.invocationId).toBeTruthy();
    expect(callbackInvocationIds).toEqual([callEvent?.invocationId]);

    const storedAfterPause = await runner.sessionService.getSession({
      appName: runner.appName,
      userId: TEST_USER_ID,
      sessionId: session.id,
    });
    expect(storedAfterPause?.events).toHaveLength(2);
    expect(storedAfterPause?.events[1]?.invocationId).toBe(
      storedAfterPause?.events[0]?.invocationId,
    );

    const resumedEvents = await collectEvents(runner, {
      userId: TEST_USER_ID,
      sessionId: session.id,
      newMessage: {
        role: 'user',
        parts: [
          {
            functionResponse: {
              id: 'fc-omitted-inv',
              name: 'lroTask',
              response: {ok: true},
            },
          },
        ],
      },
    });

    expect(resumedEvents).toHaveLength(1);
    expect(resumedEvents[0]?.author).toBe('workerAgent');
    expect(resumedEvents[0]?.invocationId).toBe(callEvent?.invocationId);
    expect(resumedEvents[0]?.content?.parts?.[0]?.text).toBe('completed:true');
  });

  it('stamps the active invocationId on custom BaseAgent events omitting invocationId in runLive', async () => {
    class LiveOmittedInvocationAgent extends BaseAgent {
      constructor() {
        super({name: 'liveWorker'});
      }

      protected override async *runAsyncImpl(): AsyncGenerator<
        Event,
        void,
        void
      > {}

      protected override async *runLiveImpl(): AsyncGenerator<
        Event,
        void,
        void
      > {
        yield createEvent({
          author: this.name,
          content: {role: 'model', parts: [{text: 'live ok'}]},
        });
      }
    }

    await using runner = new InMemoryRunner({
      agent: new LiveOmittedInvocationAgent(),
      appName: TEST_APP_NAME,
    });
    const session = await runner.sessionService.createSession({
      appName: runner.appName,
      userId: TEST_USER_ID,
    });
    const queue = new LiveRequestQueue();
    queue.close();

    const liveEvents: Event[] = [];
    for await (const event of runner.runLive({
      userId: TEST_USER_ID,
      sessionId: session.id,
      liveRequestQueue: queue,
    })) {
      liveEvents.push(event);
    }

    expect(liveEvents).toHaveLength(1);
    expect(isEvent(liveEvents[0])).toBe(true);
    expect(liveEvents[0]?.invocationId).toBeTruthy();

    const storedSession = await runner.sessionService.getSession({
      appName: runner.appName,
      userId: TEST_USER_ID,
      sessionId: session.id,
    });
    expect(storedSession?.events).toHaveLength(1);
    expect(storedSession?.events[0]?.invocationId).toBe(
      liveEvents[0]?.invocationId,
    );
  });

  it('resumes a paused root LlmAgent with invocationId and stateDelta (or duplicate message plus stateDelta) without calling the model until functionResponse arrives', async () => {
    const model = new ScriptedLlm([
      {functionCall: {name: 'longRunningTask', args: {}}},
      'root completed after stateDelta',
    ]);
    const agent = new LlmAgent({
      name: 'rootAgent',
      model,
      tools: [createLongRunningTaskTool()],
    });
    await using runner = new InMemoryRunner({app: createResumableApp(agent)});
    const session = await runner.sessionService.createSession({
      appName: runner.appName,
      userId: TEST_USER_ID,
    });

    const pauseEvents = await collectEvents(runner, {
      userId: TEST_USER_ID,
      sessionId: session.id,
      newMessage: {role: 'user', parts: [{text: 'run task'}]},
    });
    const pausedInvocationId = pauseEvents[0]?.invocationId;
    const callId = getFunctionCalls(pauseEvents[0])[0]?.id;
    expect(typeof pausedInvocationId).toBe('string');
    expect(typeof callId).toBe('string');
    expect(model.callCount).toBe(1);

    const stateOnlyEvents = await collectEvents(runner, {
      userId: TEST_USER_ID,
      sessionId: session.id,
      invocationId: pausedInvocationId,
      stateDelta: {progress: 'halfway'},
    });
    expect(stateOnlyEvents).toEqual([]);
    expect(model.callCount).toBe(1);

    const duplicateWithDeltaEvents = await collectEvents(runner, {
      userId: TEST_USER_ID,
      sessionId: session.id,
      invocationId: pausedInvocationId,
      newMessage: {role: 'user', parts: [{text: 'duplicate prompt'}]},
      stateDelta: {secondMarker: true},
    });
    expect(duplicateWithDeltaEvents).toEqual([]);
    expect(model.callCount).toBe(1);

    const updatedSession = await runner.sessionService.getSession({
      appName: runner.appName,
      userId: TEST_USER_ID,
      sessionId: session.id,
    });
    expect(updatedSession?.state['progress']).toBe('halfway');
    expect(updatedSession?.state['secondMarker']).toBe(true);

    const finalEvents = await collectEvents(runner, {
      userId: TEST_USER_ID,
      sessionId: session.id,
      invocationId: pausedInvocationId,
      newMessage: {
        role: 'user',
        parts: [
          {
            functionResponse: {
              id: callId,
              name: 'longRunningTask',
              response: {status: 'done'},
            },
          },
        ],
      },
    });
    expect(model.callCount).toBe(2);
    expect(finalEvents[0]?.content?.parts?.[0]?.text).toBe(
      'root completed after stateDelta',
    );
    expect(finalEvents.at(-1)?.actions.endOfAgent).toBe(true);
  });

  it('keeps transferred sub-LlmAgent, SequentialAgent, and ParallelAgent invocations paused on stateDelta-only resumes until functionResponse arrives', async () => {
    // Transferred sub-LlmAgent.
    const subModel = new ScriptedLlm([
      {functionCall: {name: 'longRunningTask', args: {}}},
      'sub completed',
    ]);
    const rootModel = new ScriptedLlm([
      {
        functionCall: {
          name: 'transfer_to_agent',
          args: {agent_name: 'subAgent'},
        },
      },
    ]);
    const transferredRoot = new LlmAgent({
      name: 'rootAgent',
      model: rootModel,
      subAgents: [
        new LlmAgent({
          name: 'subAgent',
          model: subModel,
          tools: [createLongRunningTaskTool()],
        }),
      ],
    });
    await using transferRunner = new InMemoryRunner({
      app: createResumableApp(transferredRoot),
    });
    const transferSession = await transferRunner.sessionService.createSession({
      appName: transferRunner.appName,
      userId: TEST_USER_ID,
    });
    const transferPause = await collectEvents(transferRunner, {
      userId: TEST_USER_ID,
      sessionId: transferSession.id,
      newMessage: {role: 'user', parts: [{text: 'delegate'}]},
    });
    const transferInvId = transferPause[0]?.invocationId;
    const transferCallId = transferPause
      .flatMap((e) => getFunctionCalls(e))
      .find((fc) => fc.name === 'longRunningTask')?.id;
    expect(typeof transferInvId).toBe('string');
    expect(typeof transferCallId).toBe('string');

    expect(
      await collectEvents(transferRunner, {
        userId: TEST_USER_ID,
        sessionId: transferSession.id,
        invocationId: transferInvId,
        stateDelta: {transferNote: 'waiting'},
      }),
    ).toEqual([]);
    expect(rootModel.callCount).toBe(1);
    expect(subModel.callCount).toBe(1);
    const storedTransfer = await transferRunner.sessionService.getSession({
      appName: transferRunner.appName,
      userId: TEST_USER_ID,
      sessionId: transferSession.id,
    });
    expect(storedTransfer?.state['transferNote']).toBe('waiting');

    const transferDone = await collectEvents(transferRunner, {
      userId: TEST_USER_ID,
      sessionId: transferSession.id,
      invocationId: transferInvId,
      newMessage: {
        role: 'user',
        parts: [
          {
            functionResponse: {
              id: transferCallId,
              name: 'longRunningTask',
              response: {ok: true},
            },
          },
        ],
      },
    });
    expect(subModel.callCount).toBe(2);
    expect(transferDone.at(-1)?.actions.endOfAgent).toBe(true);

    // SequentialAgent with real LlmAgents.
    const seq1Model = new ScriptedLlm([
      {functionCall: {name: 'longRunningTask', args: {}}},
      'step1 done',
    ]);
    const seq2Model = new ScriptedLlm(['step2 done']);
    const seqRoot = new SequentialAgent({
      name: 'seqRoot',
      subAgents: [
        new LlmAgent({
          name: 'step1',
          model: seq1Model,
          tools: [createLongRunningTaskTool()],
        }),
        new LlmAgent({name: 'step2', model: seq2Model}),
      ],
    });
    await using seqRunner = new InMemoryRunner({
      app: createResumableApp(seqRoot),
    });
    const seqSession = await seqRunner.sessionService.createSession({
      appName: seqRunner.appName,
      userId: TEST_USER_ID,
    });
    const seqPause = await collectEvents(seqRunner, {
      userId: TEST_USER_ID,
      sessionId: seqSession.id,
      newMessage: {role: 'user', parts: [{text: 'start sequence'}]},
    });
    const seqInvId = seqPause[0]?.invocationId;
    const seqCallId = seqPause
      .flatMap((e) => getFunctionCalls(e))
      .find((fc) => fc.name === 'longRunningTask')?.id;
    expect(
      await collectEvents(seqRunner, {
        userId: TEST_USER_ID,
        sessionId: seqSession.id,
        invocationId: seqInvId,
        stateDelta: {seqNote: 'paused'},
      }),
    ).toEqual([]);
    expect(seq1Model.callCount).toBe(1);
    expect(seq2Model.callCount).toBe(0);
    const storedSeq = await seqRunner.sessionService.getSession({
      appName: seqRunner.appName,
      userId: TEST_USER_ID,
      sessionId: seqSession.id,
    });
    expect(storedSeq?.state['seqNote']).toBe('paused');

    const seqDone = await collectEvents(seqRunner, {
      userId: TEST_USER_ID,
      sessionId: seqSession.id,
      invocationId: seqInvId,
      newMessage: {
        role: 'user',
        parts: [
          {
            functionResponse: {
              id: seqCallId,
              name: 'longRunningTask',
              response: {ok: true},
            },
          },
        ],
      },
    });
    expect(seq1Model.callCount).toBe(2);
    expect(seq2Model.callCount).toBe(1);
    expect(seqDone.at(-1)?.author).toBe('seqRoot');
    expect(seqDone.at(-1)?.actions.endOfAgent).toBe(true);

    // ParallelAgent with real LlmAgents.
    const par1Model = new ScriptedLlm([
      {functionCall: {name: 'longRunningTask', args: {}}},
      'branch1 done',
    ]);
    const par2Model = new ScriptedLlm(['branch2 done']);
    const parRoot = new ParallelAgent({
      name: 'parRoot',
      subAgents: [
        new LlmAgent({
          name: 'branch1',
          model: par1Model,
          tools: [createLongRunningTaskTool()],
        }),
        new LlmAgent({name: 'branch2', model: par2Model}),
      ],
    });
    await using parRunner = new InMemoryRunner({
      app: createResumableApp(parRoot),
    });
    const parSession = await parRunner.sessionService.createSession({
      appName: parRunner.appName,
      userId: TEST_USER_ID,
    });
    const parPause = await collectEvents(parRunner, {
      userId: TEST_USER_ID,
      sessionId: parSession.id,
      newMessage: {role: 'user', parts: [{text: 'start parallel'}]},
    });
    const parInvId = parPause[0]?.invocationId;
    const parCallId = parPause
      .flatMap((e) => getFunctionCalls(e))
      .find((fc) => fc.name === 'longRunningTask')?.id;
    expect(
      await collectEvents(parRunner, {
        userId: TEST_USER_ID,
        sessionId: parSession.id,
        invocationId: parInvId,
        stateDelta: {parNote: 'paused'},
      }),
    ).toEqual([]);
    expect(par1Model.callCount).toBe(1);
    expect(par2Model.callCount).toBe(1);
    const storedPar = await parRunner.sessionService.getSession({
      appName: parRunner.appName,
      userId: TEST_USER_ID,
      sessionId: parSession.id,
    });
    expect(storedPar?.state['parNote']).toBe('paused');

    const parDone = await collectEvents(parRunner, {
      userId: TEST_USER_ID,
      sessionId: parSession.id,
      invocationId: parInvId,
      newMessage: {
        role: 'user',
        parts: [
          {
            functionResponse: {
              id: parCallId,
              name: 'longRunningTask',
              response: {ok: true},
            },
          },
        ],
      },
    });
    expect(par1Model.callCount).toBe(2);
    expect(par2Model.callCount).toBe(1);
    expect(parDone.at(-1)?.author).toBe('parRoot');
    expect(parDone.at(-1)?.actions.endOfAgent).toBe(true);
  });

  it('keeps LoopAgent invocations paused on stateDelta-only resumes until functionResponse arrives', async () => {
    const loop1Model = new ScriptedLlm([
      {functionCall: {name: 'longRunningTask', args: {}}},
      'iter0 step1',
      'iter1 step1',
    ]);
    const loop2Model = new ScriptedLlm(['iter0 step2', 'iter1 step2']);
    const loopRoot = new LoopAgent({
      name: 'loopRoot',
      maxIterations: 2,
      subAgents: [
        new LlmAgent({
          name: 'loopStep1',
          model: loop1Model,
          tools: [createLongRunningTaskTool()],
        }),
        new LlmAgent({name: 'loopStep2', model: loop2Model}),
      ],
    });
    await using loopRunner = new InMemoryRunner({
      app: createResumableApp(loopRoot),
    });
    const loopSession = await loopRunner.sessionService.createSession({
      appName: loopRunner.appName,
      userId: TEST_USER_ID,
    });
    const loopPause = await collectEvents(loopRunner, {
      userId: TEST_USER_ID,
      sessionId: loopSession.id,
      newMessage: {role: 'user', parts: [{text: 'start loop'}]},
    });
    const loopInvId = loopPause[0]?.invocationId;
    const loopCallId = loopPause
      .flatMap((e) => getFunctionCalls(e))
      .find((fc) => fc.name === 'longRunningTask')?.id;
    expect(typeof loopInvId).toBe('string');
    expect(typeof loopCallId).toBe('string');

    expect(
      await collectEvents(loopRunner, {
        userId: TEST_USER_ID,
        sessionId: loopSession.id,
        invocationId: loopInvId,
        stateDelta: {loopNote: 'paused'},
      }),
    ).toEqual([]);
    expect(loop1Model.callCount).toBe(1);
    expect(loop2Model.callCount).toBe(0);
    const storedLoop = await loopRunner.sessionService.getSession({
      appName: loopRunner.appName,
      userId: TEST_USER_ID,
      sessionId: loopSession.id,
    });
    expect(storedLoop?.state['loopNote']).toBe('paused');

    const loopDone = await collectEvents(loopRunner, {
      userId: TEST_USER_ID,
      sessionId: loopSession.id,
      invocationId: loopInvId,
      newMessage: {
        role: 'user',
        parts: [
          {
            functionResponse: {
              id: loopCallId,
              name: 'longRunningTask',
              response: {ok: true},
            },
          },
        ],
      },
    });
    expect(loop1Model.callCount).toBe(3);
    expect(loop2Model.callCount).toBe(2);
    expect(loopDone.at(-1)?.author).toBe('loopRoot');
    expect(loopDone.at(-1)?.actions.endOfAgent).toBe(true);
  });

  it('preserves current-turn contents for includeContents none across an intervening stateDelta resume', async () => {
    const model = new ScriptedLlm([
      {
        functionCall: {
          id: 'lro-include-none-1',
          name: 'longRunningTask',
          args: {},
        },
      },
      'finished without truncation',
    ]);
    const agent = new LlmAgent({
      name: 'rootAgent',
      model,
      includeContents: 'none',
      tools: [createLongRunningTaskTool()],
    });
    await using runner = new InMemoryRunner({app: createResumableApp(agent)});
    const session = await runner.sessionService.createSession({
      appName: runner.appName,
      userId: TEST_USER_ID,
    });

    const pauseEvents = await collectEvents(runner, {
      userId: TEST_USER_ID,
      sessionId: session.id,
      newMessage: {role: 'user', parts: [{text: 'start task'}]},
    });
    const invId = pauseEvents[0]?.invocationId;
    const callId = getFunctionCalls(pauseEvents[0])[0]?.id;
    expect(callId).toBe('lro-include-none-1');

    expect(
      await collectEvents(runner, {
        userId: TEST_USER_ID,
        sessionId: session.id,
        invocationId: invId,
        stateDelta: {audit: 'checked'},
      }),
    ).toEqual([]);

    const finalEvents = await collectEvents(runner, {
      userId: TEST_USER_ID,
      sessionId: session.id,
      invocationId: invId,
      newMessage: {
        role: 'user',
        parts: [
          {
            functionResponse: {
              id: callId,
              name: 'longRunningTask',
              response: {ok: true},
            },
          },
        ],
      },
    });

    expect(model.callCount).toBe(2);
    const secondCallParts = model.seenRequests[1]?.contents.flatMap(
      (c) => c.parts ?? [],
    );
    expect(secondCallParts?.some((p) => p.functionCall?.id === callId)).toBe(
      true,
    );
    expect(
      secondCallParts?.some((p) => p.functionResponse?.id === callId),
    ).toBe(true);
    expect(finalEvents.at(-1)?.actions.endOfAgent).toBe(true);
  });

  it('resumes a real LlmAgent and SequentialAgent through Runner.runAsync using plainTextToolConfirmation', async () => {
    const deletedPaths: string[] = [];
    const deleteFileTool = new FunctionTool({
      name: 'deleteFile',
      description: 'Deletes a file after confirmation.',
      parameters: z.object({path: z.string()}),
      requireConfirmation: true,
      execute: ({path}) => {
        deletedPaths.push(path);
        return {deleted: path};
      },
    });
    const rootModel = new ScriptedLlm([
      {
        functionCall: {
          id: 'del-call-1',
          name: 'deleteFile',
          args: {path: '/tmp/notes.txt'},
        },
      },
      'Deleted /tmp/notes.txt.',
    ]);
    const rootAgent = new LlmAgent({
      name: 'rootAgent',
      model: rootModel,
      tools: [deleteFileTool],
    });
    await using runner = new InMemoryRunner({
      app: createResumableApp(rootAgent),
    });
    const session = await runner.sessionService.createSession({
      appName: runner.appName,
      userId: TEST_USER_ID,
    });

    const pauseEvents = await collectEvents(runner, {
      userId: TEST_USER_ID,
      sessionId: session.id,
      newMessage: {role: 'user', parts: [{text: 'delete /tmp/notes.txt'}]},
      runConfig: createRunConfig({plainTextToolConfirmation: true}),
    });
    const invId = pauseEvents[0]?.invocationId;
    expect(typeof invId).toBe('string');
    expect(deletedPaths).toEqual([]);

    // Unrecognized plain text keeps the confirmation gate paused without extra
    // LLM calls (tested on a separate session so it does not become an
    // intervening user turn blocking the later confirmation below).
    const unrecognizedModel = new ScriptedLlm([
      {
        functionCall: {
          id: 'del-call-unrecognized',
          name: 'deleteFile',
          args: {path: '/tmp/notes.txt'},
        },
      },
      'unused',
    ]);
    const unrecognizedAgent = new LlmAgent({
      name: 'unrecognizedRoot',
      model: unrecognizedModel,
      tools: [deleteFileTool],
    });
    await using unrecognizedRunner = new InMemoryRunner({
      app: createResumableApp(unrecognizedAgent),
    });
    const unrecognizedSession =
      await unrecognizedRunner.sessionService.createSession({
        appName: unrecognizedRunner.appName,
        userId: TEST_USER_ID,
      });
    const unrecognizedPause = await collectEvents(unrecognizedRunner, {
      userId: TEST_USER_ID,
      sessionId: unrecognizedSession.id,
      newMessage: {role: 'user', parts: [{text: 'delete /tmp/notes.txt'}]},
      runConfig: createRunConfig({plainTextToolConfirmation: true}),
    });
    expect(
      await collectEvents(unrecognizedRunner, {
        userId: TEST_USER_ID,
        sessionId: unrecognizedSession.id,
        invocationId: unrecognizedPause[0]?.invocationId,
        newMessage: {role: 'user', parts: [{text: 'what does that do?'}]},
        runConfig: createRunConfig({plainTextToolConfirmation: true}),
      }),
    ).toEqual([]);
    expect(deletedPaths).toEqual([]);
    expect(unrecognizedModel.callCount).toBe(1);

    // Intervening stateDelta-only resume must stay paused without blocking plain-text confirmation.
    expect(
      await collectEvents(runner, {
        userId: TEST_USER_ID,
        sessionId: session.id,
        invocationId: invId,
        stateDelta: {checkedBy: 'auditor'},
        runConfig: createRunConfig({plainTextToolConfirmation: true}),
      }),
    ).toEqual([]);
    expect(deletedPaths).toEqual([]);

    // Plain-text 'yes' unlocks the gate and finishes the invocation.
    const confirmedEvents = await collectEvents(runner, {
      userId: TEST_USER_ID,
      sessionId: session.id,
      invocationId: invId,
      newMessage: {role: 'user', parts: [{text: 'yes'}]},
      runConfig: createRunConfig({plainTextToolConfirmation: true}),
    });
    expect(deletedPaths).toEqual(['/tmp/notes.txt']);
    expect(rootModel.callCount).toBe(2);
    for (const event of confirmedEvents) {
      expect(event.invocationId).toBe(invId);
    }
    expect(
      confirmedEvents.some(
        (event) =>
          event.content?.parts?.[0]?.text === 'Deleted /tmp/notes.txt.',
      ),
    ).toBe(true);
    expect(confirmedEvents.at(-1)?.actions.endOfAgent).toBe(true);

    // SequentialAgent with a confirmation-gated LlmAgent resumes via plain-text confirmation.
    const seqDeletedPaths: string[] = [];
    const seqDeleteTool = new FunctionTool({
      name: 'deleteFile',
      description: 'Deletes a file after confirmation.',
      parameters: z.object({path: z.string()}),
      requireConfirmation: true,
      execute: ({path}) => {
        seqDeletedPaths.push(path);
        return {deleted: path};
      },
    });
    const seq1Model = new ScriptedLlm([
      {
        functionCall: {
          id: 'seq-del-1',
          name: 'deleteFile',
          args: {path: '/tmp/seq.txt'},
        },
      },
      'step1 deleted',
    ]);
    const seq2Model = new ScriptedLlm(['step2 completed']);
    const seqAgent = new SequentialAgent({
      name: 'seqRoot',
      subAgents: [
        new LlmAgent({
          name: 'step1',
          model: seq1Model,
          tools: [seqDeleteTool],
        }),
        new LlmAgent({name: 'step2', model: seq2Model}),
      ],
    });
    await using seqRunner = new InMemoryRunner({
      app: createResumableApp(seqAgent),
    });
    const seqSession = await seqRunner.sessionService.createSession({
      appName: seqRunner.appName,
      userId: TEST_USER_ID,
    });
    const seqPause = await collectEvents(seqRunner, {
      userId: TEST_USER_ID,
      sessionId: seqSession.id,
      newMessage: {role: 'user', parts: [{text: 'delete /tmp/seq.txt'}]},
      runConfig: createRunConfig({plainTextToolConfirmation: true}),
    });
    const seqInvId = seqPause[0]?.invocationId;
    expect(seq2Model.callCount).toBe(0);

    const seqConfirmed = await collectEvents(seqRunner, {
      userId: TEST_USER_ID,
      sessionId: seqSession.id,
      invocationId: seqInvId,
      newMessage: {role: 'user', parts: [{text: 'yes'}]},
      runConfig: createRunConfig({plainTextToolConfirmation: true}),
    });
    expect(seqDeletedPaths).toEqual(['/tmp/seq.txt']);
    expect(seq1Model.callCount).toBe(2);
    expect(seq2Model.callCount).toBe(1);
    expect(seqConfirmed.at(-1)?.author).toBe('seqRoot');
    expect(seqConfirmed.at(-1)?.actions.endOfAgent).toBe(true);

    // Transferred sub-LlmAgent paused on adk_request_confirmation resumes via plain-text confirmation.
    const subDeletedPaths: string[] = [];
    const subDeleteTool = new FunctionTool({
      name: 'deleteFile',
      description: 'Deletes a file after confirmation.',
      parameters: z.object({path: z.string()}),
      requireConfirmation: true,
      execute: ({path}) => {
        subDeletedPaths.push(path);
        return {deleted: path};
      },
    });
    const transferRootModel = new ScriptedLlm([
      {
        functionCall: {
          name: 'transfer_to_agent',
          args: {agent_name: 'subAgent'},
        },
      },
    ]);
    const transferSubModel = new ScriptedLlm([
      {
        functionCall: {
          id: 'sub-del-1',
          name: 'deleteFile',
          args: {path: '/tmp/sub.txt'},
        },
      },
      'subAgent deleted',
    ]);
    const transferRoot = new LlmAgent({
      name: 'rootAgent',
      model: transferRootModel,
      subAgents: [
        new LlmAgent({
          name: 'subAgent',
          model: transferSubModel,
          tools: [subDeleteTool],
        }),
      ],
    });
    await using transferRunner = new InMemoryRunner({
      app: createResumableApp(transferRoot),
    });
    const transferSession = await transferRunner.sessionService.createSession({
      appName: transferRunner.appName,
      userId: TEST_USER_ID,
    });
    const transferPause = await collectEvents(transferRunner, {
      userId: TEST_USER_ID,
      sessionId: transferSession.id,
      newMessage: {role: 'user', parts: [{text: 'delegate delete'}]},
      runConfig: createRunConfig({plainTextToolConfirmation: true}),
    });
    const transferInvId = transferPause[0]?.invocationId;
    expect(subDeletedPaths).toEqual([]);

    const transferConfirmed = await collectEvents(transferRunner, {
      userId: TEST_USER_ID,
      sessionId: transferSession.id,
      invocationId: transferInvId,
      newMessage: {role: 'user', parts: [{text: 'yes'}]},
      runConfig: createRunConfig({plainTextToolConfirmation: true}),
    });
    expect(subDeletedPaths).toEqual(['/tmp/sub.txt']);
    expect(transferSubModel.callCount).toBe(2);
    expect(transferConfirmed.at(-1)?.actions.endOfAgent).toBe(true);
  });

  it('resumes a NodeTool adk_request_input interrupt with a plain-text reply through Runner.runAsync', async () => {
    const regionNode = node(
      (ctx: NodeContext, args: {topic: string}) => {
        const reply = ctx.resumeInputs['regionGate'];
        if (reply === undefined) {
          return new RequestInput({
            interruptId: 'regionGate',
            message: 'Which region?',
          });
        }
        return `${args.topic}:${String(reply)}`;
      },
      {
        name: 'regionLookup',
        inputSchema: z.object({topic: z.string()}),
        rerunOnResume: true,
      },
    );
    const askModel = new ScriptedLlm([
      {
        functionCall: {
          id: 'node-call-1',
          name: 'regionLookup',
          args: {topic: 'kelp'},
        },
      },
      'lookup done',
    ]);
    const followUpModel = new ScriptedLlm(['follow-up done']);
    const seqAgent = new SequentialAgent({
      name: 'seqRoot',
      subAgents: [
        new LlmAgent({
          name: 'askAgent',
          model: askModel,
          tools: [new NodeTool(regionNode)],
        }),
        new LlmAgent({
          name: 'summaryAgent',
          model: followUpModel,
        }),
      ],
    });
    await using runner = new InMemoryRunner({
      app: createResumableApp(seqAgent),
    });
    const session = await runner.sessionService.createSession({
      appName: runner.appName,
      userId: TEST_USER_ID,
    });

    const pauseEvents = await collectEvents(runner, {
      userId: TEST_USER_ID,
      sessionId: session.id,
      newMessage: {role: 'user', parts: [{text: 'lookup kelp'}]},
    });
    const invId = pauseEvents[0]?.invocationId;
    expect(
      pauseEvents
        .flatMap((e) => getFunctionCalls(e))
        .some((fc) => fc.name === REQUEST_INPUT_FUNCTION_CALL_NAME),
    ).toBe(true);
    expect(followUpModel.callCount).toBe(0);

    // State delta while paused keeps waiting for input.
    expect(
      await collectEvents(runner, {
        userId: TEST_USER_ID,
        sessionId: session.id,
        invocationId: invId,
        stateDelta: {pendingNote: 'waitingForRegion'},
      }),
    ).toEqual([]);
    expect(followUpModel.callCount).toBe(0);

    const resumedEvents = await collectEvents(runner, {
      userId: TEST_USER_ID,
      sessionId: session.id,
      invocationId: invId,
      newMessage: {role: 'user', parts: [{text: 'Pacific'}]},
    });
    expect(askModel.callCount).toBe(2);
    expect(followUpModel.callCount).toBe(1);
    const nodeResponse = resumedEvents
      .flatMap((e) => getFunctionResponses(e))
      .find((fr) => fr.name === 'regionLookup');
    expect(nodeResponse?.response).toEqual({result: 'kelp:Pacific'});
    expect(resumedEvents.at(-1)?.author).toBe('seqRoot');
    expect(resumedEvents.at(-1)?.actions.endOfAgent).toBe(true);
  });

  it('routes determineAgentForResumption to a non-routable sub-agent even when a contentless stateDelta user event trails the functionResponse', async () => {
    const subAgent = new LlmAgent({
      name: 'subAgent',
      model: new ScriptedLlm(['done']),
      disallowTransferToParent: true,
    });
    const rootAgent = new LlmAgent({
      name: 'rootAgent',
      model: new ScriptedLlm(['root']),
      subAgents: [subAgent],
    });
    const sessionService = new InMemorySessionService();
    const session = await sessionService.createSession({
      appName: TEST_APP_NAME,
      userId: TEST_USER_ID,
    });
    await sessionService.appendEvent({
      session,
      event: createEvent({
        invocationId: 'inv-1',
        author: 'subAgent',
        content: {
          role: 'model',
          parts: [
            {functionCall: {id: 'fc-non-routable', name: 'lroTask', args: {}}},
          ],
        },
        longRunningToolIds: ['fc-non-routable'],
      }),
    });
    await sessionService.appendEvent({
      session,
      event: createEvent({
        invocationId: 'inv-1',
        author: 'user',
        content: {
          role: 'user',
          parts: [
            {
              functionResponse: {
                id: 'fc-non-routable',
                name: 'lroTask',
                response: {ok: true},
              },
            },
          ],
        },
      }),
    });
    await sessionService.appendEvent({
      session,
      event: createEvent({
        invocationId: 'inv-1',
        author: 'user',
        actions: createEventActions({stateDelta: {trailFlag: true}}),
      }),
    });

    const selected = determineAgentForResumption(
      session,
      rootAgent,
      createResumabilityConfig({isResumable: true}),
    );
    expect(selected).toBe(subAgent);
  });

  it('resumes a paused invocation that started on a sub-agent and no-ops once that sub-agent finishes', async () => {
    const subModel = new ScriptedLlm([
      'first response from subAgent',
      'second response from subAgent',
      'third response from subAgent',
    ]);
    const rootModel = new ScriptedLlm([
      {
        functionCall: {
          name: 'transfer_to_agent',
          args: {agent_name: 'subAgent'},
        },
      },
    ]);
    const subAgent = new LlmAgent({
      name: 'subAgent',
      model: subModel,
    });
    const rootAgent = new LlmAgent({
      name: 'rootAgent',
      model: rootModel,
      subAgents: [subAgent],
    });
    await using runner = new InMemoryRunner({
      app: createResumableApp(rootAgent),
    });
    const session = await runner.sessionService.createSession({
      appName: runner.appName,
      userId: TEST_USER_ID,
    });

    const invocation1Events = await collectEvents(runner, {
      userId: TEST_USER_ID,
      sessionId: session.id,
      newMessage: {role: 'user', parts: [{text: 'test user query'}]},
    });
    expect(rootModel.callCount).toBe(1);
    expect(subModel.callCount).toBe(1);
    expect(invocation1Events).toHaveLength(5);
    expect(invocation1Events[0]?.author).toBe('rootAgent');
    expect(invocation1Events[1]?.author).toBe('rootAgent');
    expect(invocation1Events[2]?.author).toBe('subAgent');
    expect(invocation1Events[2]?.content?.parts?.[0]?.text).toBe(
      'first response from subAgent',
    );
    expect(invocation1Events[3]?.author).toBe('subAgent');
    expect(invocation1Events[3]?.actions.endOfAgent).toBe(true);
    expect(invocation1Events[4]?.author).toBe('rootAgent');
    expect(invocation1Events[4]?.actions.endOfAgent).toBe(true);

    const invocation2Events = await collectEvents(runner, {
      userId: TEST_USER_ID,
      sessionId: session.id,
      newMessage: {role: 'user', parts: [{text: 'test user query 2'}]},
    });
    const invocation2Id = invocation2Events[0]?.invocationId;
    expect(typeof invocation2Id).toBe('string');
    expect(rootModel.callCount).toBe(1);
    expect(subModel.callCount).toBe(2);
    expect(invocation2Events).toHaveLength(2);
    expect(invocation2Events[0]?.author).toBe('subAgent');
    expect(invocation2Events[0]?.content?.parts?.[0]?.text).toBe(
      'second response from subAgent',
    );
    expect(invocation2Events[1]?.author).toBe('subAgent');
    expect(invocation2Events[1]?.actions.endOfAgent).toBe(true);

    const noopEvents = await collectEvents(runner, {
      userId: TEST_USER_ID,
      sessionId: session.id,
      invocationId: invocation2Id,
    });
    expect(noopEvents).toEqual([]);
    expect(rootModel.callCount).toBe(1);
    expect(subModel.callCount).toBe(2);

    const persistedSession = await runner.sessionService.getSession({
      appName: runner.appName,
      userId: TEST_USER_ID,
      sessionId: session.id,
    });
    expect(persistedSession).toBeDefined();
    if (!persistedSession) {
      return;
    }

    const pausedSession = await runner.sessionService.createSession({
      appName: persistedSession.appName,
      userId: persistedSession.userId,
    });
    for (const event of persistedSession.events.slice(0, -1)) {
      await runner.sessionService.appendEvent({
        session: pausedSession,
        event,
      });
    }

    const resumedEvents = await collectEvents(runner, {
      userId: TEST_USER_ID,
      sessionId: pausedSession.id,
      invocationId: invocation2Id,
    });
    expect(rootModel.callCount).toBe(1);
    expect(subModel.callCount).toBe(3);
    expect(resumedEvents).toHaveLength(2);
    expect(resumedEvents[0]?.author).toBe('subAgent');
    expect(resumedEvents[0]?.content?.parts?.[0]?.text).toBe(
      'third response from subAgent',
    );
    expect(resumedEvents[1]?.author).toBe('subAgent');
    expect(resumedEvents[1]?.actions.endOfAgent).toBe(true);
  });

  it('resumes an earlier paused invocation after later invocations complete or pause on the same long-running tool', async () => {
    const longRunningStatusTask = new LongRunningFunctionTool({
      name: 'longRunningStatusTask',
      description:
        'Starts a background operation and returns an initial status.',
      execute: () => ({result: 'test tool result'}),
    });
    const model = new ScriptedLlm([
      {functionCall: {name: 'longRunningStatusTask', args: {}}},
      'llm response in invocation 2',
      {functionCall: {name: 'longRunningStatusTask', args: {}}},
      'llm response after resuming invocation 1',
    ]);
    const rootAgent = new LlmAgent({
      name: 'rootAgent',
      model,
      tools: [longRunningStatusTask],
    });
    await using runner = new InMemoryRunner({
      app: createResumableApp(rootAgent),
    });
    const session = await runner.sessionService.createSession({
      appName: runner.appName,
      userId: TEST_USER_ID,
    });

    const invocation1Events = await collectEvents(runner, {
      userId: TEST_USER_ID,
      sessionId: session.id,
      newMessage: {role: 'user', parts: [{text: 'test user query'}]},
    });
    expect(invocation1Events).toHaveLength(2);
    const inv1Call = getFunctionCalls(invocation1Events[0])[0];
    const inv1Id = invocation1Events[0]?.invocationId;
    expect(typeof inv1Id).toBe('string');
    expect(inv1Call?.name).toBe('longRunningStatusTask');
    expect(getFunctionResponses(invocation1Events[1])[0]?.response).toEqual({
      result: 'test tool result',
    });

    const invocation2Events = await collectEvents(runner, {
      userId: TEST_USER_ID,
      sessionId: session.id,
      newMessage: {role: 'user', parts: [{text: 'test user query 2'}]},
    });
    expect(invocation2Events).toHaveLength(2);
    expect(invocation2Events[0]?.content?.parts?.[0]?.text).toBe(
      'llm response in invocation 2',
    );
    expect(invocation2Events[1]?.actions.endOfAgent).toBe(true);

    const invocation3Events = await collectEvents(runner, {
      userId: TEST_USER_ID,
      sessionId: session.id,
      newMessage: {role: 'user', parts: [{text: 'test user query 3'}]},
    });
    expect(invocation3Events).toHaveLength(2);
    expect(getFunctionCalls(invocation3Events[0])[0]?.name).toBe(
      'longRunningStatusTask',
    );
    expect(getFunctionResponses(invocation3Events[1])[0]?.response).toEqual({
      result: 'test tool result',
    });

    const resumedInvocation1Events = await collectEvents(runner, {
      userId: TEST_USER_ID,
      sessionId: session.id,
      invocationId: inv1Id,
      newMessage: {
        role: 'user',
        parts: [
          {
            functionResponse: {
              id: inv1Call?.id,
              name: 'longRunningStatusTask',
              response: {result: 'test tool update'},
            },
          },
        ],
      },
    });
    expect(resumedInvocation1Events).toHaveLength(2);
    expect(resumedInvocation1Events[0]?.invocationId).toBe(inv1Id);
    expect(resumedInvocation1Events[0]?.content?.parts?.[0]?.text).toBe(
      'llm response after resuming invocation 1',
    );
    expect(resumedInvocation1Events[1]?.invocationId).toBe(inv1Id);
    expect(resumedInvocation1Events[1]?.actions.endOfAgent).toBe(true);
  });
});
