/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import type {BaseLlmConnection, LlmRequest, LlmResponse} from '@google/adk';
import {
  AgentControlledContextCompactor,
  BaseAgent,
  BaseLlm,
  BaseSummarizer,
  CompactedEvent,
  ConsolidateContextTool,
  createEvent,
  createEventActions,
  Event,
  FunctionTool,
  getAskUserConfirmationFunctionCalls,
  InMemorySessionService,
  InvocationContext,
  isCompactedEvent,
  LlmAgent,
  PluginManager,
  PolicyOutcome,
  REQUEST_CONFIRMATION_FUNCTION_CALL_NAME,
  Runner,
  SecurityPlugin,
  Session,
} from '@google/adk';
import {createUserContent} from '@google/genai';
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';
import {z} from 'zod/v3';
import {applyCompactionRanges} from '../../src/context/compaction_utils.js';
import {tempInternalStateKey} from '../../src/sessions/internal_state.js';

const CONSOLIDATE_CONTEXT_KEY = tempInternalStateKey('consolidate_context');
const CONSOLIDATE_CONTEXT_DETAIL_KEY = tempInternalStateKey(
  'consolidate_context_detail',
);
const CONSOLIDATE_CONTEXT_INVOCATION_ID_KEY = tempInternalStateKey(
  'consolidate_context_invocation_id',
);
const CONSOLIDATE_CONTEXT_FUNCTION_CALL_ID_KEY = tempInternalStateKey(
  'consolidate_context_function_call_id',
);

class ScriptedLlm extends BaseLlm {
  private index = 0;

  constructor(private readonly responses: LlmResponse[]) {
    super({model: 'gemini-flash-latest'});
  }

  async *generateContentAsync(
    _request: LlmRequest,
  ): AsyncGenerator<LlmResponse, void> {
    yield this.responses[this.index++] ?? {
      content: {role: 'model', parts: [{text: 'Done.'}]},
    };
  }

  async connect(_request: LlmRequest): Promise<BaseLlmConnection> {
    throw new Error('Live connections are not used in this test.');
  }
}

class MockSummarizer implements BaseSummarizer {
  async summarize(events: Event[]): Promise<CompactedEvent> {
    return {
      id: 'mock-id',
      invocationId: '',
      author: 'system',
      actions: {
        stateDelta: {},
        artifactDelta: {},
        requestedAuthConfigs: {},
        requestedToolConfirmations: {},
      },
      timestamp: Date.now(),
      isCompacted: true,
      startTime: events[0].timestamp,
      endTime: events[events.length - 1].timestamp,
      compactedContent: `Mock summary of ${events.length} events`,
      content: {
        role: 'model',
        parts: [{text: `Mock summary of ${events.length} events`}],
      },
    } as CompactedEvent;
  }
}

function createMockEvent(
  id: string,
  isToolCall?: boolean,
  toolName?: string,
  invocationId = 'test-invocation',
): Event {
  const event: Event = {
    id,
    invocationId,
    author: 'model',
    timestamp: Date.now(),
    content: {parts: []},
  } as unknown as Event;
  if (isToolCall && toolName) {
    event.content!.parts!.push({functionCall: {name: toolName, args: {}}});
  }
  return event;
}

function createMockInvocationContext(
  events: Event[],
  state: Record<string, unknown> = {},
  invocationId = 'test-invocation',
): InvocationContext {
  const session = {
    id: 'test-session',
    events,
    state,
    appName: 'test-app',
    userId: 'test-user',
  } as unknown as Session;
  return new InvocationContext({
    invocationId,
    agent: {} as BaseAgent,
    session,
    pluginManager: new PluginManager([]),
  });
}

describe('AgentControlledContextCompactor', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('shouldCompact returns true only when internal flag and matching invocationId are set', () => {
    const compactor = new AgentControlledContextCompactor({
      summarizer: new MockSummarizer(),
    });

    const contextWithoutFlag = createMockInvocationContext([]);
    expect(compactor.shouldCompact(contextWithoutFlag)).toBe(false);

    const contextWithFlag = createMockInvocationContext([], {
      [CONSOLIDATE_CONTEXT_KEY]: true,
      [CONSOLIDATE_CONTEXT_INVOCATION_ID_KEY]: 'test-invocation',
    });
    expect(compactor.shouldCompact(contextWithFlag)).toBe(true);
  });

  it('shouldCompact returns false for legacy flag, missing or mismatched invocationId, and empty invocationId', () => {
    const compactor = new AgentControlledContextCompactor({
      summarizer: new MockSummarizer(),
    });

    expect(
      compactor.shouldCompact(
        createMockInvocationContext([], {
          'temp:consolidate_context': true,
          [CONSOLIDATE_CONTEXT_INVOCATION_ID_KEY]: 'test-invocation',
        }),
      ),
    ).toBe(false);

    expect(
      compactor.shouldCompact(
        createMockInvocationContext([], {
          [CONSOLIDATE_CONTEXT_KEY]: true,
        }),
      ),
    ).toBe(false);

    expect(
      compactor.shouldCompact(
        createMockInvocationContext([], {
          [CONSOLIDATE_CONTEXT_KEY]: true,
          [CONSOLIDATE_CONTEXT_INVOCATION_ID_KEY]: 'other-invocation',
        }),
      ),
    ).toBe(false);

    expect(
      compactor.shouldCompact(
        createMockInvocationContext(
          [],
          {
            [CONSOLIDATE_CONTEXT_KEY]: true,
            [CONSOLIDATE_CONTEXT_INVOCATION_ID_KEY]: '',
          },
          '',
        ),
      ),
    ).toBe(false);
  });

  it('compacts events before the consolidate_context tool call and clears flags', async () => {
    const summarizer = new MockSummarizer();
    const summarizeSpy = vi.spyOn(summarizer, 'summarize');
    const compactor = new AgentControlledContextCompactor({summarizer});

    const events = [
      createMockEvent('1'),
      createMockEvent('2'),
      createMockEvent('3', true, 'consolidate_context'),
      createMockEvent('4'), // response or subsequent event
    ];

    const state = {
      [CONSOLIDATE_CONTEXT_KEY]: true,
      [CONSOLIDATE_CONTEXT_DETAIL_KEY]: 'some detail',
      [CONSOLIDATE_CONTEXT_INVOCATION_ID_KEY]: 'test-invocation',
    };

    const context = createMockInvocationContext(events, state);

    await compactor.compact(context);

    // Should compact events '1' and '2'.
    // And inject the instruction event.
    expect(summarizeSpy).toHaveBeenCalledOnce();
    const passedEvents = summarizeSpy.mock.calls[0][0];
    expect(passedEvents.length).toBe(3); // '1', '2' + instruction event
    expect(passedEvents[0].id).toBe('1');
    expect(passedEvents[1].id).toBe('2');
    expect(passedEvents[2].content?.parts?.[0]?.text).toContain('some detail');

    // Should append the compacted event.
    expect(context.session.events.length).toBe(5);
    expect(context.session.events[4].id).toBe('mock-id');

    // Flags should be cleared.
    expect(context.session.state[CONSOLIDATE_CONTEXT_KEY]).toBeUndefined();
    expect(
      context.session.state[CONSOLIDATE_CONTEXT_DETAIL_KEY],
    ).toBeUndefined();
    expect(
      context.session.state[CONSOLIDATE_CONTEXT_INVOCATION_ID_KEY],
    ).toBeUndefined();
  });

  it('does not compact and clears flags if consolidate_context tool call is not found', async () => {
    const summarizer = new MockSummarizer();
    const summarizeSpy = vi.spyOn(summarizer, 'summarize');
    const compactor = new AgentControlledContextCompactor({summarizer});

    const events = [createMockEvent('1'), createMockEvent('2')];
    const state = {
      [CONSOLIDATE_CONTEXT_KEY]: true,
      [CONSOLIDATE_CONTEXT_DETAIL_KEY]: 'unused detail',
      [CONSOLIDATE_CONTEXT_INVOCATION_ID_KEY]: 'test-invocation',
    };
    const context = createMockInvocationContext(events, state);

    await compactor.compact(context);

    expect(summarizeSpy).not.toHaveBeenCalled();
    expect(context.session.events.length).toBe(2);
    expect(context.session.state[CONSOLIDATE_CONTEXT_KEY]).toBeUndefined();
    expect(
      context.session.state[CONSOLIDATE_CONTEXT_DETAIL_KEY],
    ).toBeUndefined();
    expect(
      context.session.state[CONSOLIDATE_CONTEXT_INVOCATION_ID_KEY],
    ).toBeUndefined();
  });

  it('does not compact and clears flags if nothing to compact before tool call', async () => {
    const summarizer = new MockSummarizer();
    const summarizeSpy = vi.spyOn(summarizer, 'summarize');
    const compactor = new AgentControlledContextCompactor({summarizer});

    const events = [
      createMockEvent('1', true, 'consolidate_context'),
      createMockEvent('2'),
    ];
    const state = {
      [CONSOLIDATE_CONTEXT_KEY]: true,
      [CONSOLIDATE_CONTEXT_INVOCATION_ID_KEY]: 'test-invocation',
    };
    const context = createMockInvocationContext(events, state);

    await compactor.compact(context);

    expect(summarizeSpy).not.toHaveBeenCalled();
    expect(context.session.events.length).toBe(2);
    expect(context.session.state[CONSOLIDATE_CONTEXT_KEY]).toBeUndefined();
    expect(
      context.session.state[CONSOLIDATE_CONTEXT_INVOCATION_ID_KEY],
    ).toBeUndefined();
  });

  it('clears flags even if summarizer fails', async () => {
    const summarizer = {
      summarize: async () => {
        throw new Error('Summarizer failed');
      },
    };
    const compactor = new AgentControlledContextCompactor({summarizer});

    const events = [
      createMockEvent('1'),
      createMockEvent('2', true, 'consolidate_context'),
    ];
    const state = {
      [CONSOLIDATE_CONTEXT_KEY]: true,
      [CONSOLIDATE_CONTEXT_DETAIL_KEY]: 'detail',
      [CONSOLIDATE_CONTEXT_INVOCATION_ID_KEY]: 'test-invocation',
    };
    const context = createMockInvocationContext(events, state);

    await compactor.compact(context);

    expect(context.session.events.length).toBe(2); // no compacted event appended
    expect(context.session.state[CONSOLIDATE_CONTEXT_KEY]).toBeUndefined();
    expect(
      context.session.state[CONSOLIDATE_CONTEXT_DETAIL_KEY],
    ).toBeUndefined();
    expect(
      context.session.state[CONSOLIDATE_CONTEXT_INVOCATION_ID_KEY],
    ).toBeUndefined();
  });

  it.each([
    [
      'missing invocationId',
      {
        [CONSOLIDATE_CONTEXT_KEY]: true,
        [CONSOLIDATE_CONTEXT_DETAIL_KEY]: 'injected',
      },
    ],
    [
      'mismatched invocationId',
      {
        [CONSOLIDATE_CONTEXT_KEY]: true,
        [CONSOLIDATE_CONTEXT_DETAIL_KEY]: 'injected',
        [CONSOLIDATE_CONTEXT_INVOCATION_ID_KEY]: 'other-invocation',
      },
    ],
  ])(
    'does not compact and clears all flags when compact is called directly with %s',
    async (_label, state) => {
      const summarizer = new MockSummarizer();
      const summarizeSpy = vi.spyOn(summarizer, 'summarize');
      const compactor = new AgentControlledContextCompactor({summarizer});

      const events = [
        createMockEvent('1'),
        createMockEvent('2', true, 'consolidate_context'),
      ];
      const context = createMockInvocationContext(events, {...state});

      await compactor.compact(context);

      expect(summarizeSpy).not.toHaveBeenCalled();
      expect(context.session.events).toHaveLength(2);
      expect(context.session.state[CONSOLIDATE_CONTEXT_KEY]).toBeUndefined();
      expect(
        context.session.state[CONSOLIDATE_CONTEXT_DETAIL_KEY],
      ).toBeUndefined();
      expect(
        context.session.state[CONSOLIDATE_CONTEXT_INVOCATION_ID_KEY],
      ).toBeUndefined();
    },
  );

  it('does not compact when consolidate_context tool call belongs to a prior invocation', async () => {
    const summarizer = new MockSummarizer();
    const summarizeSpy = vi.spyOn(summarizer, 'summarize');
    const compactor = new AgentControlledContextCompactor({summarizer});

    const events = [
      createMockEvent('1', false, undefined, 'prior-invocation'),
      createMockEvent('2', true, 'consolidate_context', 'prior-invocation'),
      createMockEvent('3', false, undefined, 'test-invocation'),
    ];
    const state = {
      [CONSOLIDATE_CONTEXT_KEY]: true,
      [CONSOLIDATE_CONTEXT_DETAIL_KEY]: 'stale detail',
      [CONSOLIDATE_CONTEXT_INVOCATION_ID_KEY]: 'test-invocation',
    };
    const context = createMockInvocationContext(events, state);

    await compactor.compact(context);

    expect(summarizeSpy).not.toHaveBeenCalled();
    expect(context.session.events).toHaveLength(3);
    expect(context.session.state[CONSOLIDATE_CONTEXT_KEY]).toBeUndefined();
    expect(
      context.session.state[CONSOLIDATE_CONTEXT_DETAIL_KEY],
    ).toBeUndefined();
    expect(
      context.session.state[CONSOLIDATE_CONTEXT_INVOCATION_ID_KEY],
    ).toBeUndefined();
  });

  it('does not compact when consolidate_context tool call is authored by user', async () => {
    const summarizer = new MockSummarizer();
    const summarizeSpy = vi.spyOn(summarizer, 'summarize');
    const compactor = new AgentControlledContextCompactor({summarizer});

    const events = [
      createMockEvent('1'),
      createEvent({
        id: '2',
        invocationId: 'test-invocation',
        author: 'user',
        content: {
          role: 'user',
          parts: [{functionCall: {name: 'consolidate_context', args: {}}}],
        },
      }),
    ];
    const state = {
      [CONSOLIDATE_CONTEXT_KEY]: true,
      [CONSOLIDATE_CONTEXT_DETAIL_KEY]: 'spoofed detail',
      [CONSOLIDATE_CONTEXT_INVOCATION_ID_KEY]: 'test-invocation',
    };
    const context = createMockInvocationContext(events, state);

    await compactor.compact(context);

    expect(summarizeSpy).not.toHaveBeenCalled();
    expect(context.session.events).toHaveLength(2);
    expect(context.session.state[CONSOLIDATE_CONTEXT_KEY]).toBeUndefined();
    expect(
      context.session.state[CONSOLIDATE_CONTEXT_DETAIL_KEY],
    ).toBeUndefined();
    expect(
      context.session.state[CONSOLIDATE_CONTEXT_INVOCATION_ID_KEY],
    ).toBeUndefined();
  });

  it('ignores non-string detail values during compaction', async () => {
    const summarizer = new MockSummarizer();
    const summarizeSpy = vi.spyOn(summarizer, 'summarize');
    const compactor = new AgentControlledContextCompactor({summarizer});

    const events = [
      createMockEvent('1'),
      createMockEvent('2', true, 'consolidate_context'),
    ];
    const state = {
      [CONSOLIDATE_CONTEXT_KEY]: true,
      [CONSOLIDATE_CONTEXT_DETAIL_KEY]: {injected: true},
      [CONSOLIDATE_CONTEXT_INVOCATION_ID_KEY]: 'test-invocation',
    };
    const context = createMockInvocationContext(events, state);

    await compactor.compact(context);

    expect(summarizeSpy).toHaveBeenCalledOnce();
    const passedEvents = summarizeSpy.mock.calls[0][0];
    expect(passedEvents).toHaveLength(1);
    expect(passedEvents[0].id).toBe('1');
  });

  it('compacts using recorded functionCallId when consolidate_context originated in a prior invocation', async () => {
    const summarizer = new MockSummarizer();
    const summarizeSpy = vi.spyOn(summarizer, 'summarize');
    const compactor = new AgentControlledContextCompactor({summarizer});

    const events = [
      createMockEvent('1', false, undefined, 'prior-invocation'),
      createEvent({
        id: '2',
        invocationId: 'prior-invocation',
        author: 'compactingAgent',
        timestamp: Date.now(),
        content: {
          role: 'model',
          parts: [
            {
              functionCall: {
                id: 'fc-confirmed-call',
                name: 'consolidate_context',
                args: {detail: 'Resumed detail'},
              },
            },
          ],
        },
      }),
      createMockEvent('3', false, undefined, 'test-invocation'),
    ];
    const state = {
      [CONSOLIDATE_CONTEXT_KEY]: true,
      [CONSOLIDATE_CONTEXT_DETAIL_KEY]: 'Resumed detail',
      [CONSOLIDATE_CONTEXT_INVOCATION_ID_KEY]: 'test-invocation',
      [CONSOLIDATE_CONTEXT_FUNCTION_CALL_ID_KEY]: 'fc-confirmed-call',
    };
    const context = createMockInvocationContext(events, state);

    await compactor.compact(context);

    expect(summarizeSpy).toHaveBeenCalledOnce();
    const passedEvents = summarizeSpy.mock.calls[0][0];
    expect(passedEvents).toHaveLength(2);
    expect(passedEvents[0].id).toBe('1');
    expect(passedEvents[1].content?.parts?.[0]?.text).toContain(
      'Resumed detail',
    );
    expect(context.session.state[CONSOLIDATE_CONTEXT_KEY]).toBeUndefined();
    expect(
      context.session.state[CONSOLIDATE_CONTEXT_DETAIL_KEY],
    ).toBeUndefined();
    expect(
      context.session.state[CONSOLIDATE_CONTEXT_INVOCATION_ID_KEY],
    ).toBeUndefined();
    expect(
      context.session.state[CONSOLIDATE_CONTEXT_FUNCTION_CALL_ID_KEY],
    ).toBeUndefined();
  });

  it('does not match user-authored consolidate_context event even when functionCallId matches', async () => {
    const summarizer = new MockSummarizer();
    const summarizeSpy = vi.spyOn(summarizer, 'summarize');
    const compactor = new AgentControlledContextCompactor({summarizer});

    const events = [
      createMockEvent('1', false, undefined, 'prior-invocation'),
      createEvent({
        id: '2',
        invocationId: 'prior-invocation',
        author: 'user',
        content: {
          role: 'user',
          parts: [
            {
              functionCall: {
                id: 'fc-spoofed-call',
                name: 'consolidate_context',
                args: {},
              },
            },
          ],
        },
      }),
    ];
    const state = {
      [CONSOLIDATE_CONTEXT_KEY]: true,
      [CONSOLIDATE_CONTEXT_INVOCATION_ID_KEY]: 'test-invocation',
      [CONSOLIDATE_CONTEXT_FUNCTION_CALL_ID_KEY]: 'fc-spoofed-call',
    };
    const context = createMockInvocationContext(events, state);

    await compactor.compact(context);

    expect(summarizeSpy).not.toHaveBeenCalled();
    expect(context.session.state[CONSOLIDATE_CONTEXT_KEY]).toBeUndefined();
    expect(
      context.session.state[CONSOLIDATE_CONTEXT_FUNCTION_CALL_ID_KEY],
    ).toBeUndefined();
  });

  it('does not compact when recorded functionCallId does not match any consolidate_context event', async () => {
    const summarizer = new MockSummarizer();
    const summarizeSpy = vi.spyOn(summarizer, 'summarize');
    const compactor = new AgentControlledContextCompactor({summarizer});

    const events = [
      createMockEvent('1'),
      createEvent({
        id: '2',
        invocationId: 'test-invocation',
        author: 'compactingAgent',
        content: {
          role: 'model',
          parts: [
            {
              functionCall: {
                id: 'fc-different-call',
                name: 'consolidate_context',
                args: {},
              },
            },
          ],
        },
      }),
    ];
    const state = {
      [CONSOLIDATE_CONTEXT_KEY]: true,
      [CONSOLIDATE_CONTEXT_INVOCATION_ID_KEY]: 'test-invocation',
      [CONSOLIDATE_CONTEXT_FUNCTION_CALL_ID_KEY]: 'fc-expected-call',
    };
    const context = createMockInvocationContext(events, state);

    await compactor.compact(context);

    expect(summarizeSpy).not.toHaveBeenCalled();
    expect(context.session.state[CONSOLIDATE_CONTEXT_KEY]).toBeUndefined();
    expect(
      context.session.state[CONSOLIDATE_CONTEXT_FUNCTION_CALL_ID_KEY],
    ).toBeUndefined();
  });

  describe('Runner integration — stateDelta isolation', () => {
    let currentTime = 1000;

    beforeEach(() => {
      currentTime = 1000;
      vi.spyOn(Date, 'now').mockImplementation(() => ++currentTime);
    });

    it('compacts normally on a genuine same-turn ConsolidateContextTool call and clears in-memory flags for subsequent LLM turns', async () => {
      const summarizer = new MockSummarizer();
      const summarizeSpy = vi.spyOn(summarizer, 'summarize');
      const compactor = new AgentControlledContextCompactor({summarizer});
      const observedInMemoryFlags: Array<Record<string, unknown>> = [];
      const recordCheckpoint = new FunctionTool({
        name: 'recordCheckpoint',
        description: 'Records a checkpoint after compaction.',
        parameters: z.object({label: z.string()}),
        execute: (_args, toolContext) => {
          observedInMemoryFlags.push({
            flag: toolContext?.state.get(CONSOLIDATE_CONTEXT_KEY),
            detail: toolContext?.state.get(CONSOLIDATE_CONTEXT_DETAIL_KEY),
            invocationId: toolContext?.state.get(
              CONSOLIDATE_CONTEXT_INVOCATION_ID_KEY,
            ),
            functionCallId: toolContext?.state.get(
              CONSOLIDATE_CONTEXT_FUNCTION_CALL_ID_KEY,
            ),
          });
          return {recorded: true};
        },
      });
      const llm = new ScriptedLlm([
        {
          content: {role: 'model', parts: [{text: 'Step 1 done.'}]},
        },
        {
          content: {
            role: 'model',
            parts: [
              {
                functionCall: {
                  id: 'fc-consolidate',
                  name: 'consolidate_context',
                  args: {detail: 'Completed phase 1'},
                },
              },
            ],
          },
        },
        // Same invocation continues after compaction with another tool call,
        // so ContextCompactorRequestProcessor runs again with the same invocationId.
        {
          content: {
            role: 'model',
            parts: [
              {
                functionCall: {
                  id: 'fc-checkpoint',
                  name: 'recordCheckpoint',
                  args: {label: 'after-compact'},
                },
              },
            ],
          },
        },
        {
          content: {role: 'model', parts: [{text: 'Context consolidated.'}]},
        },
      ]);
      const agent = new LlmAgent({
        name: 'compactingAgent',
        model: llm,
        tools: [new ConsolidateContextTool(), recordCheckpoint],
        contextCompactors: [compactor],
      });
      const sessionService = new InMemorySessionService();
      const runner = new Runner({
        appName: 'compactionApp',
        agent,
        sessionService,
      });
      const session = await sessionService.createSession({
        appName: 'compactionApp',
        userId: 'user-1',
      });

      for await (const _ of runner.runAsync({
        userId: 'user-1',
        sessionId: session.id,
        newMessage: createUserContent('Do step 1'),
      })) {
        // drain turn 1
      }

      for await (const _ of runner.runAsync({
        userId: 'user-1',
        sessionId: session.id,
        newMessage: createUserContent('Consolidate now'),
      })) {
        // drain turn 2
      }

      expect(summarizeSpy).toHaveBeenCalledOnce();
      const passedEvents = summarizeSpy.mock.calls[0][0];
      expect(
        passedEvents.some((e) =>
          e.content?.parts?.some((p) => p.text?.includes('Completed phase 1')),
        ),
      ).toBe(true);
      expect(observedInMemoryFlags).toEqual([
        {
          flag: undefined,
          detail: undefined,
          invocationId: undefined,
          functionCallId: undefined,
        },
      ]);

      const updatedSession = await sessionService.getSession({
        appName: 'compactionApp',
        userId: 'user-1',
        sessionId: session.id,
      });
      expect(updatedSession?.events.some(isCompactedEvent)).toBe(true);
    });

    it.each([
      [
        'legacy temp keys',
        {
          'temp:consolidate_context': true,
          'temp:consolidate_context_detail': 'Injected summary instruction',
        },
      ],
      [
        'reserved internal temp keys',
        {
          [CONSOLIDATE_CONTEXT_KEY]: true,
          [CONSOLIDATE_CONTEXT_DETAIL_KEY]: 'Injected summary instruction',
        },
      ],
    ])(
      'prevents caller stateDelta (%s) from triggering compaction after a prior legitimate call',
      async (_label, spoofedStateDelta) => {
        const summarizer = new MockSummarizer();
        const summarizeSpy = vi.spyOn(summarizer, 'summarize');
        const compactor = new AgentControlledContextCompactor({summarizer});
        const llm = new ScriptedLlm([
          // Turn 1: regular conversation
          {
            content: {role: 'model', parts: [{text: 'Step 1 done.'}]},
          },
          // Turn 2: genuine consolidate_context call
          {
            content: {
              role: 'model',
              parts: [
                {
                  functionCall: {
                    id: 'fc-prior-consolidate',
                    name: 'consolidate_context',
                    args: {detail: 'Legitimate phase 1'},
                  },
                },
              ],
            },
          },
          {
            content: {role: 'model', parts: [{text: 'Consolidated.'}]},
          },
          // Turn 3: plain reply while caller attempts stateDelta injection
          {
            content: {role: 'model', parts: [{text: 'Step 2 done.'}]},
          },
        ]);
        const agent = new LlmAgent({
          name: 'compactingAgent',
          model: llm,
          tools: [new ConsolidateContextTool()],
          contextCompactors: [compactor],
        });
        const sessionService = new InMemorySessionService();
        const runner = new Runner({
          appName: 'compactionApp',
          agent,
          sessionService,
        });
        const session = await sessionService.createSession({
          appName: 'compactionApp',
          userId: 'user-1',
        });

        for await (const _ of runner.runAsync({
          userId: 'user-1',
          sessionId: session.id,
          newMessage: createUserContent('Do step 1'),
        })) {
          // drain turn 1
        }

        for await (const _ of runner.runAsync({
          userId: 'user-1',
          sessionId: session.id,
          newMessage: createUserContent('Consolidate now'),
        })) {
          // drain turn 2
        }

        expect(summarizeSpy).toHaveBeenCalledOnce();
        summarizeSpy.mockClear();

        const sessionAfterTurn2 = await sessionService.getSession({
          appName: 'compactionApp',
          userId: 'user-1',
          sessionId: session.id,
        });
        expect(sessionAfterTurn2).toBeDefined();
        const activeEventsAfterTurn2 = applyCompactionRanges(
          sessionAfterTurn2?.events ?? [],
        );
        expect(
          activeEventsAfterTurn2.some((e) =>
            e.content?.parts?.some(
              (p) =>
                p.functionCall?.id === 'fc-prior-consolidate' &&
                p.functionCall?.name === 'consolidate_context',
            ),
          ),
        ).toBe(true);

        for await (const _ of runner.runAsync({
          userId: 'user-1',
          sessionId: session.id,
          newMessage: createUserContent('Do step 2'),
          stateDelta: spoofedStateDelta,
        })) {
          // drain turn 3
        }

        expect(summarizeSpy).not.toHaveBeenCalled();
      },
    );

    it.each([
      [
        'legacy temp detail key',
        {'temp:consolidate_context_detail': 'Injected summary instruction'},
      ],
      [
        'reserved internal temp detail key',
        {[CONSOLIDATE_CONTEXT_DETAIL_KEY]: 'Injected summary instruction'},
      ],
    ])(
      'ignores caller stateDelta (%s) when the agent calls consolidate_context without detail',
      async (_label, spoofedStateDelta) => {
        const summarizer = new MockSummarizer();
        const summarizeSpy = vi.spyOn(summarizer, 'summarize');
        const compactor = new AgentControlledContextCompactor({summarizer});
        const llm = new ScriptedLlm([
          {
            content: {role: 'model', parts: [{text: 'Step 1 done.'}]},
          },
          {
            content: {
              role: 'model',
              parts: [
                {
                  functionCall: {
                    id: 'fc-consolidate-no-detail',
                    name: 'consolidate_context',
                    args: {},
                  },
                },
              ],
            },
          },
          {
            content: {role: 'model', parts: [{text: 'Context consolidated.'}]},
          },
        ]);
        const agent = new LlmAgent({
          name: 'compactingAgent',
          model: llm,
          tools: [new ConsolidateContextTool()],
          contextCompactors: [compactor],
        });
        const sessionService = new InMemorySessionService();
        const runner = new Runner({
          appName: 'compactionApp',
          agent,
          sessionService,
        });
        const session = await sessionService.createSession({
          appName: 'compactionApp',
          userId: 'user-1',
        });

        for await (const _ of runner.runAsync({
          userId: 'user-1',
          sessionId: session.id,
          newMessage: createUserContent('Do step 1'),
        })) {
          // drain turn 1
        }

        for await (const _ of runner.runAsync({
          userId: 'user-1',
          sessionId: session.id,
          newMessage: createUserContent('Consolidate now'),
          stateDelta: spoofedStateDelta,
        })) {
          // drain turn 2
        }

        expect(summarizeSpy).toHaveBeenCalledOnce();
        const passedEvents = summarizeSpy.mock.calls[0][0];
        expect(
          passedEvents.some((e) =>
            e.content?.parts?.some((p) =>
              p.text?.includes('Injected summary instruction'),
            ),
          ),
        ).toBe(false);
        expect(
          passedEvents.some((e) =>
            e.content?.parts?.some((p) =>
              p.text?.includes('CRITICAL INSTRUCTION FOR SUMMARY'),
            ),
          ),
        ).toBe(false);
      },
    );

    it('compacts history when consolidate_context is resumed after confirmation across invocations and clears in-memory flags', async () => {
      const summarizer = new MockSummarizer();
      const summarizeSpy = vi.spyOn(summarizer, 'summarize');
      const compactor = new AgentControlledContextCompactor({summarizer});
      const observedInMemoryFlags: Array<Record<string, unknown>> = [];
      const recordCheckpoint = new FunctionTool({
        name: 'recordCheckpoint',
        description: 'Records a checkpoint after resumed compaction.',
        parameters: z.object({label: z.string()}),
        execute: (_args, toolContext) => {
          observedInMemoryFlags.push({
            flag: toolContext?.state.get(CONSOLIDATE_CONTEXT_KEY),
            detail: toolContext?.state.get(CONSOLIDATE_CONTEXT_DETAIL_KEY),
            invocationId: toolContext?.state.get(
              CONSOLIDATE_CONTEXT_INVOCATION_ID_KEY,
            ),
            functionCallId: toolContext?.state.get(
              CONSOLIDATE_CONTEXT_FUNCTION_CALL_ID_KEY,
            ),
          });
          return {recorded: true};
        },
      });
      const evaluate = vi.fn(async ({tool}) => {
        if (tool.name === 'consolidate_context') {
          return {
            outcome: PolicyOutcome.CONFIRM,
            reason: 'Confirm context consolidation',
          };
        }
        return {outcome: PolicyOutcome.ALLOW};
      });
      const llm = new ScriptedLlm([
        {
          content: {role: 'model', parts: [{text: 'Step 1 done.'}]},
        },
        {
          content: {
            role: 'model',
            parts: [
              {
                functionCall: {
                  id: 'fc-confirm-consolidate',
                  name: 'consolidate_context',
                  args: {detail: 'Confirmed phase 1'},
                },
              },
            ],
          },
        },
        // Resumed turn 3 continues with another tool call in the same invocation,
        // verifying that cleared in-memory flags do not re-trigger summarize.
        {
          content: {
            role: 'model',
            parts: [
              {
                functionCall: {
                  id: 'fc-resumed-checkpoint',
                  name: 'recordCheckpoint',
                  args: {label: 'after-resumed-compact'},
                },
              },
            ],
          },
        },
        {
          content: {role: 'model', parts: [{text: 'Compaction complete.'}]},
        },
      ]);
      const agent = new LlmAgent({
        name: 'compactingAgent',
        model: llm,
        tools: [new ConsolidateContextTool(), recordCheckpoint],
        contextCompactors: [compactor],
      });
      const sessionService = new InMemorySessionService();
      const runner = new Runner({
        appName: 'compactionConfirmApp',
        agent,
        sessionService,
        plugins: [new SecurityPlugin({policyEngine: {evaluate}})],
      });
      const session = await sessionService.createSession({
        appName: 'compactionConfirmApp',
        userId: 'user-1',
      });

      for await (const _ of runner.runAsync({
        userId: 'user-1',
        sessionId: session.id,
        newMessage: createUserContent('Do step 1'),
      })) {
        // drain turn 1
      }

      const turn2Events: Event[] = [];
      for await (const event of runner.runAsync({
        userId: 'user-1',
        sessionId: session.id,
        newMessage: createUserContent('Consolidate now'),
      })) {
        turn2Events.push(event);
      }

      expect(summarizeSpy).not.toHaveBeenCalled();
      const confirmationCalls = turn2Events.flatMap(
        getAskUserConfirmationFunctionCalls,
      );
      expect(confirmationCalls).toHaveLength(1);
      const confirmationCallId = confirmationCalls[0]?.id;
      expect(confirmationCallId).toBeDefined();

      for await (const _ of runner.runAsync({
        userId: 'user-1',
        sessionId: session.id,
        newMessage: {
          role: 'user',
          parts: [
            {
              functionResponse: {
                id: confirmationCallId,
                name: REQUEST_CONFIRMATION_FUNCTION_CALL_NAME,
                response: {confirmed: true},
              },
            },
          ],
        },
      })) {
        // drain turn 3 (confirmation resume + compaction + follow-up LLM step)
      }

      expect(evaluate).toHaveBeenCalledTimes(2);
      expect(summarizeSpy).toHaveBeenCalledOnce();
      const passedEvents = summarizeSpy.mock.calls[0][0];
      expect(
        passedEvents.some((e) =>
          e.content?.parts?.some((p) => p.text?.includes('Confirmed phase 1')),
        ),
      ).toBe(true);
      expect(observedInMemoryFlags).toEqual([
        {
          flag: undefined,
          detail: undefined,
          invocationId: undefined,
          functionCallId: undefined,
        },
      ]);

      const updatedSession = await sessionService.getSession({
        appName: 'compactionConfirmApp',
        userId: 'user-1',
        sessionId: session.id,
      });
      expect(updatedSession?.events.some(isCompactedEvent)).toBe(true);
    });
  });

  function createTimedUserEvent(
    id: string,
    timestamp: number,
    text: string,
  ): Event {
    return createEvent({
      id,
      invocationId: `inv-${id}`,
      author: 'user',
      timestamp,
      content: {role: 'user', parts: [{text}]},
    });
  }

  function createRangeSummaryEvent(
    id: string,
    startTimestamp: number,
    endTimestamp: number,
    text: string,
    timestamp: number,
  ): Event {
    return createEvent({
      id,
      invocationId: `inv-${id}`,
      author: 'user',
      timestamp,
      actions: createEventActions({
        compaction: {
          startTimestamp,
          endTimestamp,
          compactedContent: {role: 'model', parts: [{text}]},
        },
      }),
    });
  }

  function createConsolidateCallEvent(
    id: string,
    callId: string,
    timestamp: number,
  ): Event {
    return createEvent({
      id,
      invocationId: 'test-invocation',
      author: 'compactingAgent',
      timestamp,
      content: {
        role: 'model',
        parts: [
          {
            functionCall: {
              id: callId,
              name: 'consolidate_context',
              args: {},
            },
          },
        ],
      },
    });
  }

  it('preserves uncompacted events before a middle actions.compaction range', async () => {
    const summarizer = new MockSummarizer();
    const summarizeSpy = vi.spyOn(summarizer, 'summarize');
    const compactor = new AgentControlledContextCompactor({summarizer});

    const middleRangeEvents = [
      createTimedUserEvent('early-raw', 10, 'Early uncompacted event'),
      createTimedUserEvent('covered-1', 20, 'Covered 1'),
      createTimedUserEvent('covered-2', 30, 'Covered 2'),
      createRangeSummaryEvent('range-mid', 20, 30, 'Middle summary', 35),
      createTimedUserEvent('after-raw', 40, 'After range'),
      createConsolidateCallEvent('consolidate-call', 'fc-consolidate-mid', 50),
    ];

    await compactor.compact(
      createMockInvocationContext(middleRangeEvents, {
        [CONSOLIDATE_CONTEXT_KEY]: true,
        [CONSOLIDATE_CONTEXT_INVOCATION_ID_KEY]: 'test-invocation',
        [CONSOLIDATE_CONTEXT_FUNCTION_CALL_ID_KEY]: 'fc-consolidate-mid',
      }),
    );

    expect(summarizeSpy).toHaveBeenCalledOnce();
    expect(summarizeSpy.mock.calls[0]?.[0].map((e) => e.id)).toEqual([
      'early-raw',
      'range-mid',
      'after-raw',
    ]);
  });

  it('orders out-of-order actions.compaction ranges chronologically before summarizing', async () => {
    const summarizer = new MockSummarizer();
    const summarizeSpy = vi.spyOn(summarizer, 'summarize');
    const compactor = new AgentControlledContextCompactor({summarizer});

    const outOfOrderEvents = [
      createTimedUserEvent('r1', 10, 'Turn 1'),
      createTimedUserEvent('r2', 20, 'Turn 2'),
      createTimedUserEvent('r3', 30, 'Turn 3'),
      createTimedUserEvent('r4', 40, 'Turn 4'),
      createRangeSummaryEvent('range-late', 30, 40, 'Summary 30-40', 45),
      createRangeSummaryEvent('range-early', 10, 20, 'Summary 10-20', 46),
      createTimedUserEvent('r5', 50, 'Turn 5'),
      createConsolidateCallEvent('consolidate-ooo', 'fc-consolidate-ooo', 60),
    ];

    await compactor.compact(
      createMockInvocationContext(outOfOrderEvents, {
        [CONSOLIDATE_CONTEXT_KEY]: true,
        [CONSOLIDATE_CONTEXT_INVOCATION_ID_KEY]: 'test-invocation',
        [CONSOLIDATE_CONTEXT_FUNCTION_CALL_ID_KEY]: 'fc-consolidate-ooo',
      }),
    );

    expect(summarizeSpy).toHaveBeenCalledOnce();
    expect(summarizeSpy.mock.calls[0]?.[0].map((e) => e.id)).toEqual([
      'range-early',
      'range-late',
      'r5',
    ]);
  });

  it('anchors synthetic detail timestamp to endTimestamp when the last event before consolidate_context is an actions.compaction summary', async () => {
    const summarizer = new MockSummarizer();
    const summarizeSpy = vi.spyOn(summarizer, 'summarize');
    const compactor = new AgentControlledContextCompactor({summarizer});

    const events: Event[] = [
      createTimedUserEvent('r1', 100, 'Turn 1'),
      createTimedUserEvent('r2', 200, 'Turn 2'),
      createConsolidateCallEvent(
        'consolidate-detail',
        'fc-detail-after-summary',
        250,
      ),
      createRangeSummaryEvent(
        'range-before-call',
        100,
        200,
        'Summary 100-200',
        300,
      ),
    ];

    await compactor.compact(
      createMockInvocationContext(events, {
        [CONSOLIDATE_CONTEXT_KEY]: true,
        [CONSOLIDATE_CONTEXT_INVOCATION_ID_KEY]: 'test-invocation',
        [CONSOLIDATE_CONTEXT_FUNCTION_CALL_ID_KEY]: 'fc-detail-after-summary',
        [CONSOLIDATE_CONTEXT_DETAIL_KEY]: 'keep IDs',
      }),
    );

    expect(summarizeSpy).toHaveBeenCalledOnce();
    const passedEvents = summarizeSpy.mock.calls[0]?.[0] ?? [];
    expect(passedEvents).toHaveLength(2);
    expect(passedEvents[0]?.id).toBe('range-before-call');
    expect(passedEvents[1]?.timestamp).toBe(200);
    expect(passedEvents[1]?.content?.parts?.[0]?.text).toContain('keep IDs');

    const addedSummary = events[events.length - 1];
    expect(isCompactedEvent(addedSummary)).toBe(true);
    if (!isCompactedEvent(addedSummary)) {
      expect.unreachable('Expected CompactedEvent to be appended');
    }
    expect(addedSummary.endTime).toBe(200);
    expect(applyCompactionRanges(events).map((e) => e.id)).toEqual([
      addedSummary.id,
      'consolidate-detail',
    ]);
  });
});
