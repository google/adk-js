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
  Event,
  FunctionTool,
  getAskUserConfirmationFunctionCalls,
  InMemorySessionService,
  InvocationContext,
  isCompactedEvent,
  LlmAgent,
  ParallelAgent,
  PluginManager,
  PolicyOutcome,
  REQUEST_CONFIRMATION_FUNCTION_CALL_NAME,
  Runner,
  SecurityPlugin,
  SequentialAgent,
  Session,
  tempInternalStateKey,
} from '@google/adk';
import {createUserContent} from '@google/genai';
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';
import {z} from 'zod/v3';
import {getContents} from '../../src/agents/processors/content_processor_utils.js';
import {getActiveEvents} from '../../src/context/compaction_utils.js';
import {getConsolidateContextStateKeys} from '../../src/tools/consolidate_context_tool.js';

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

class EchoSummarizer implements BaseSummarizer {
  async summarize(events: Event[]): Promise<CompactedEvent> {
    const summary = events
      .map((event) =>
        JSON.stringify({
          id: event.id,
          author: event.author,
          branch: event.branch,
          parts: event.content?.parts,
        }),
      )
      .join('\n');
    return {
      id: 'echo-compacted-id',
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
      compactedContent: summary,
      content: {
        role: 'model',
        parts: [{text: summary}],
      },
    } as CompactedEvent;
  }
}

let nextMockTimestamp = 1000;

function createMockEvent(
  id: string,
  isToolCall?: boolean,
  toolName?: string,
  invocationId = 'test-invocation',
  timestamp = ++nextMockTimestamp,
): Event {
  const event: Event = {
    id,
    invocationId,
    author: 'model',
    timestamp,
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
  beforeEach(() => {
    nextMockTimestamp = 1000;
  });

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
        timestamp: ++nextMockTimestamp,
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
        const activeEventsAfterTurn2 = getActiveEvents(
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

  describe('agent and branch flag isolation', () => {
    it('falls back to unscoped keys only when unbranched', () => {
      const compactor = new AgentControlledContextCompactor({
        summarizer: new MockSummarizer(),
      });

      const unagentedIc = createMockInvocationContext([], {
        [CONSOLIDATE_CONTEXT_KEY]: true,
        [CONSOLIDATE_CONTEXT_INVOCATION_ID_KEY]: 'test-invocation',
      });
      expect(compactor.shouldCompact(unagentedIc)).toBe(true);

      const unbranchedSession = createMockInvocationContext([], {
        [CONSOLIDATE_CONTEXT_KEY]: true,
        [CONSOLIDATE_CONTEXT_INVOCATION_ID_KEY]: 'test-invocation',
      }).session;
      const unbranchedNamedIc = new InvocationContext({
        invocationId: 'test-invocation',
        agent: new LlmAgent({name: 'namedRoot', model: 'gemini-flash-latest'}),
        session: unbranchedSession,
        pluginManager: new PluginManager([]),
      });
      expect(compactor.shouldCompact(unbranchedNamedIc)).toBe(true);

      // Even with matching invocationId, a branched invocation does not treat
      // unscoped flags as its own.
      const branchedSession = createMockInvocationContext([], {
        [CONSOLIDATE_CONTEXT_KEY]: true,
        [CONSOLIDATE_CONTEXT_INVOCATION_ID_KEY]: 'test-invocation',
      }).session;
      const branchedAgent = new LlmAgent({
        name: 'branchB',
        model: 'gemini-flash-latest',
      });
      const branchedIc = new InvocationContext({
        invocationId: 'test-invocation',
        agent: branchedAgent,
        branch: 'parRoot.branchB',
        session: branchedSession,
        pluginManager: new PluginManager([]),
      });
      expect(compactor.shouldCompact(branchedIc)).toBe(false);
    });

    it('prevents branch-mismatched flags and consolidate_context events from triggering or leaking into another branch', async () => {
      const summarizer = new EchoSummarizer();
      const summarizeSpy = vi.spyOn(summarizer, 'summarize');
      const compactor = new AgentControlledContextCompactor({summarizer});

      const branchAKeys = getConsolidateContextStateKeys({
        agentName: 'branchA',
        branch: 'par.branchA',
      });
      const branchBKeys = getConsolidateContextStateKeys({
        agentName: 'branchB',
        branch: 'par.branchB',
      });

      const userB = createEvent({
        id: 'ev-b-user',
        invocationId: 'inv-other',
        author: 'user',
        timestamp: 1000,
        content: {role: 'user', parts: [{text: 'Work on B'}]},
      });
      const callB = createEvent({
        id: 'ev-b-call',
        invocationId: 'inv-shared',
        author: 'branchB',
        branch: 'par.branchB',
        timestamp: 2000,
        content: {
          role: 'model',
          parts: [
            {
              functionCall: {
                id: 'fc-shared',
                name: 'consolidate_context',
                args: {detail: 'Beta detail'},
              },
            },
          ],
        },
      });
      const respB = createEvent({
        id: 'ev-b-resp',
        invocationId: 'inv-shared',
        author: 'branchB',
        branch: 'par.branchB',
        timestamp: 2010,
        content: {
          role: 'user',
          parts: [
            {
              functionResponse: {
                id: 'fc-shared',
                name: 'consolidate_context',
                response: {status: 'ok'},
              },
            },
          ],
        },
      });
      const userA = createEvent({
        id: 'ev-a-user',
        invocationId: 'inv-other-a',
        author: 'user',
        timestamp: 3000,
        content: {role: 'user', parts: [{text: 'Work on A'}]},
      });
      const callA = createEvent({
        id: 'ev-a-call',
        invocationId: 'inv-shared',
        author: 'branchA',
        branch: 'par.branchA',
        timestamp: 4000,
        content: {
          role: 'model',
          parts: [
            {
              functionCall: {
                id: 'fc-shared',
                name: 'consolidate_context',
                args: {detail: 'Alpha secret'},
              },
            },
          ],
        },
      });
      const respA = createEvent({
        id: 'ev-a-resp',
        invocationId: 'inv-shared',
        author: 'branchA',
        branch: 'par.branchA',
        timestamp: 4010,
        content: {
          role: 'user',
          parts: [
            {
              functionResponse: {
                id: 'fc-shared',
                name: 'consolidate_context',
                response: {status: 'ok'},
              },
            },
          ],
        },
      });

      const state: Record<string, unknown> = {
        [branchAKeys.flag]: true,
        [branchAKeys.invocationId]: 'inv-shared',
        [branchAKeys.functionCallId]: 'fc-shared',
        [branchAKeys.detail]: 'Alpha secret',
        [branchBKeys.flag]: true,
        [branchBKeys.invocationId]: 'inv-shared',
        [branchBKeys.functionCallId]: 'fc-shared',
        [branchBKeys.detail]: 'Beta detail',
      };
      const session = createMockInvocationContext(
        [userB, callB, respB, userA, callA, respA],
        state,
        'inv-shared',
      ).session;

      const branchAAgent = new LlmAgent({
        name: 'branchA',
        model: 'gemini-flash-latest',
      });
      const branchBAgent = new LlmAgent({
        name: 'branchB',
        model: 'gemini-flash-latest',
      });

      // Branch B without its own flag must NOT compact from Branch A's flags.
      delete state[branchBKeys.flag];
      const icBNoFlag = new InvocationContext({
        invocationId: 'inv-shared',
        agent: branchBAgent,
        branch: 'par.branchB',
        session,
        pluginManager: new PluginManager([]),
      });
      expect(compactor.shouldCompact(icBNoFlag)).toBe(false);

      // Even when Branch B triggers its own consolidation sharing fc-shared,
      // Branch B does NOT see Branch A's event/detail and Branch A's flags survive intact.
      state[branchBKeys.flag] = true;
      await compactor.compact(icBNoFlag);

      expect(summarizeSpy).toHaveBeenCalledOnce();
      const compactedByB = summarizeSpy.mock.calls[0][0];
      expect(JSON.stringify(compactedByB)).toContain('Beta detail');
      expect(JSON.stringify(compactedByB)).not.toContain('Alpha secret');
      expect(compactedByB.some((e) => e.id === 'ev-b-user')).toBe(true);
      expect(state[branchBKeys.flag]).toBeUndefined();
      expect(state[branchAKeys.flag]).toBe(true);
      expect(state[branchAKeys.detail]).toBe('Alpha secret');

      // Branch A sees Branch B's earlier call/response ahead of callA, so it
      // clears its flags without advancing endTime past Branch B's events.
      const icA = new InvocationContext({
        invocationId: 'inv-shared',
        agent: branchAAgent,
        branch: 'par.branchA',
        session,
        pluginManager: new PluginManager([]),
      });
      expect(compactor.shouldCompact(icA)).toBe(true);
      await compactor.compact(icA);
      expect(summarizeSpy).toHaveBeenCalledOnce();
      expect(state[branchAKeys.flag]).toBeUndefined();
      const activeAfterBoth = getActiveEvents(session.events);
      expect(activeAfterBoth.some((e) => e.id === 'ev-b-call')).toBe(true);
      expect(activeAfterBoth.some((e) => e.id === 'ev-b-resp')).toBe(true);
      expect(activeAfterBoth.some((e) => e.id === 'ev-a-call')).toBe(true);
    });

    it('isolates sequential agents sharing the same invocationId', async () => {
      const summarizerA = new MockSummarizer();
      const summarizeASpy = vi.spyOn(summarizerA, 'summarize');
      const summarizerB = new MockSummarizer();
      const summarizeBSpy = vi.spyOn(summarizerB, 'summarize');

      const compactorA = new AgentControlledContextCompactor({
        summarizer: summarizerA,
      });
      const compactorB = new AgentControlledContextCompactor({
        summarizer: summarizerB,
      });
      const shouldCompactBSpy = vi.spyOn(compactorB, 'shouldCompact');

      const aKeys = getConsolidateContextStateKeys({agentName: 'plannerA'});
      const bKeys = getConsolidateContextStateKeys({agentName: 'specialistB'});
      let observedAFlagDuringB: unknown;
      let observedADetailDuringB: unknown;

      const agentB = new LlmAgent({
        name: 'specialistB',
        model: new ScriptedLlm([
          {
            content: {
              role: 'model',
              parts: [
                {
                  functionCall: {
                    id: 'fc-transfer-back-a',
                    name: 'transfer_to_agent',
                    args: {agent_name: 'plannerA'},
                  },
                },
              ],
            },
          },
        ]),
        beforeModelCallback: ({context}) => {
          observedAFlagDuringB = context.state.get(aKeys.flag);
          observedADetailDuringB = context.state.get(aKeys.detail);
          return undefined;
        },
        contextCompactors: [compactorB],
      });
      const agentA = new LlmAgent({
        name: 'plannerA',
        model: new ScriptedLlm([
          // Emit consolidate_context and transfer_to_agent in the same turn so
          // plannerA's consolidation flag is still active under the same
          // invocationId when specialistB runs.
          {
            content: {
              role: 'model',
              parts: [
                {
                  functionCall: {
                    id: 'fc-plan-consolidate',
                    name: 'consolidate_context',
                    args: {detail: 'Planner A summary'},
                  },
                },
                {
                  functionCall: {
                    id: 'fc-transfer-b',
                    name: 'transfer_to_agent',
                    args: {agent_name: 'specialistB'},
                  },
                },
              ],
            },
          },
          {content: {role: 'model', parts: [{text: 'Followup after B'}]}},
        ]),
        subAgents: [agentB],
        tools: [new ConsolidateContextTool()],
        contextCompactors: [compactorA],
      });

      const sessionService = new InMemorySessionService();
      const runner = new Runner({
        appName: 'seqIsolationApp',
        agent: agentA,
        sessionService,
      });
      const session = await sessionService.createSession({
        appName: 'seqIsolationApp',
        userId: 'user-1',
      });

      let currentTime = 10_000;
      const nowSpy = vi
        .spyOn(Date, 'now')
        .mockImplementation(() => ++currentTime);
      try {
        for await (const _ of runner.runAsync({
          userId: 'user-1',
          sessionId: session.id,
          newMessage: createUserContent('Plan and hand off'),
        })) {
          // drain turn 1
        }
      } finally {
        nowSpy.mockRestore();
      }

      // specialistB saw plannerA's pending flag intact, did not compact, and
      // did not clear plannerA's scoped keys; plannerA compacted when control
      // returned in the same invocation.
      expect(shouldCompactBSpy).toHaveBeenCalled();
      expect(shouldCompactBSpy).toHaveReturnedWith(false);
      expect(summarizeBSpy).not.toHaveBeenCalled();
      expect(observedAFlagDuringB).toBe(true);
      expect(observedADetailDuringB).toBe('Planner A summary');
      expect(summarizeASpy).toHaveBeenCalledOnce();

      const finalSession = await sessionService.getSession({
        appName: 'seqIsolationApp',
        userId: 'user-1',
        sessionId: session.id,
      });
      expect(finalSession?.state[aKeys.flag]).toBeUndefined();
      expect(finalSession?.state[bKeys.flag]).toBeUndefined();
      expect(finalSession?.state[CONSOLIDATE_CONTEXT_KEY]).toBeUndefined();
    });

    it('isolates ParallelAgent concurrent compactions sharing the same consolidate_context call ID', async () => {
      let tick = 10_000;
      const nowSpy = vi.spyOn(Date, 'now').mockImplementation(() => {
        tick += 10;
        return tick;
      });
      try {
        const summarizerA = new EchoSummarizer();
        const summarizeASpy = vi.spyOn(summarizerA, 'summarize');
        const summarizerB = new EchoSummarizer();
        const summarizeBSpy = vi.spyOn(summarizerB, 'summarize');

        const sharedCallId = 'fc-par-shared-consolidate';
        const branchA = new LlmAgent({
          name: 'parBranchA',
          model: new ScriptedLlm([
            {
              content: {
                role: 'model',
                parts: [
                  {
                    functionCall: {
                      id: sharedCallId,
                      name: 'consolidate_context',
                      args: {detail: 'Detail A'},
                    },
                  },
                ],
              },
            },
            {content: {role: 'model', parts: [{text: 'Branch A compacted.'}]}},
          ]),
          tools: [new ConsolidateContextTool()],
          contextCompactors: [
            new AgentControlledContextCompactor({summarizer: summarizerA}),
          ],
        });
        const branchB = new LlmAgent({
          name: 'parBranchB',
          model: new ScriptedLlm([
            {
              content: {
                role: 'model',
                parts: [
                  {
                    functionCall: {
                      id: sharedCallId,
                      name: 'consolidate_context',
                      args: {detail: 'Detail B'},
                    },
                  },
                ],
              },
            },
            {content: {role: 'model', parts: [{text: 'Branch B compacted.'}]}},
          ]),
          tools: [new ConsolidateContextTool()],
          contextCompactors: [
            new AgentControlledContextCompactor({summarizer: summarizerB}),
          ],
        });

        const parallel = new ParallelAgent({
          name: 'parCompactorRoot',
          subAgents: [branchA, branchB],
        });
        const sessionService = new InMemorySessionService();
        const runner = new Runner({
          appName: 'parCompactorApp',
          agent: parallel,
          sessionService,
        });
        const session = await sessionService.createSession({
          appName: 'parCompactorApp',
          userId: 'user-1',
        });

        for await (const _ of runner.runAsync({
          userId: 'user-1',
          sessionId: session.id,
          newMessage: createUserContent('Consolidate both branches'),
        })) {
          // drain
        }

        // Branch A compacts the shared user turn; Branch B sees Branch A's
        // already-emitted call ahead of its own and skips advancing endTime so
        // Branch A's events are never silently dropped from getActiveEvents.
        expect(summarizeASpy).toHaveBeenCalledOnce();
        expect(summarizeBSpy).not.toHaveBeenCalled();
        const eventsA = summarizeASpy.mock.calls[0][0];
        expect(JSON.stringify(eventsA)).toContain('Detail A');
        expect(JSON.stringify(eventsA)).not.toContain('Detail B');

        const afterSession = await sessionService.getSession({
          appName: 'parCompactorApp',
          userId: 'user-1',
          sessionId: session.id,
        });
        const activeEvents = getActiveEvents(afterSession?.events ?? []);
        expect(
          activeEvents.some(
            (e) =>
              e.author === 'parBranchA' &&
              e.branch === 'parCompactorRoot.parBranchA',
          ),
        ).toBe(true);
        expect(
          activeEvents.some(
            (e) =>
              e.author === 'parBranchB' &&
              e.branch === 'parCompactorRoot.parBranchB',
          ),
        ).toBe(true);

        const scopeA = getConsolidateContextStateKeys({
          agentName: 'parBranchA',
          branch: 'parCompactorRoot.parBranchA',
        });
        const scopeB = getConsolidateContextStateKeys({
          agentName: 'parBranchB',
          branch: 'parCompactorRoot.parBranchB',
        });
        expect(afterSession?.state[scopeA.flag]).toBeUndefined();
        expect(afterSession?.state[scopeB.flag]).toBeUndefined();
        expect(afterSession?.state[CONSOLIDATE_CONTEXT_KEY]).toBeUndefined();
      } finally {
        nowSpy.mockRestore();
      }
    });

    it('preserves earlier sibling-branch events in getActiveEvents when compacting an interleaved ParallelAgent history', async () => {
      const summarizer = new EchoSummarizer();
      const summarizeSpy = vi.spyOn(summarizer, 'summarize');
      const compactor = new AgentControlledContextCompactor({summarizer});
      const keysA = getConsolidateContextStateKeys({
        agentName: 'branchA',
        branch: 'parRoot.branchA',
      });
      const agentA = new LlmAgent({
        name: 'branchA',
        model: 'gemini-flash-latest',
      });

      const userEvent = createEvent({
        id: 'ev-user-100',
        invocationId: 'inv-interleaved',
        author: 'user',
        timestamp: 100,
        content: {role: 'user', parts: [{text: 'Shared prompt'}]},
      });
      const branchBCall = createEvent({
        id: 'ev-b-call-110',
        invocationId: 'inv-interleaved',
        author: 'branchB',
        branch: 'parRoot.branchB',
        timestamp: 110,
        content: {
          role: 'model',
          parts: [
            {
              functionCall: {
                id: 'fc-b-1',
                name: 'lookupBeta',
                args: {secret: 'Branch B payload'},
              },
            },
          ],
        },
      });
      const branchAText = createEvent({
        id: 'ev-a-text-120',
        invocationId: 'inv-interleaved',
        author: 'branchA',
        branch: 'parRoot.branchA',
        timestamp: 120,
        content: {role: 'model', parts: [{text: 'Branch A draft'}]},
      });
      const branchAConsolidate = createEvent({
        id: 'ev-a-consolidate-130',
        invocationId: 'inv-interleaved',
        author: 'branchA',
        branch: 'parRoot.branchA',
        timestamp: 130,
        content: {
          role: 'model',
          parts: [
            {
              functionCall: {
                id: 'fc-a-consolidate',
                name: 'consolidate_context',
                args: {detail: 'Keep A focus'},
              },
            },
          ],
        },
      });
      const branchBResponse = createEvent({
        id: 'ev-b-resp-150',
        invocationId: 'inv-interleaved',
        author: 'branchB',
        branch: 'parRoot.branchB',
        timestamp: 150,
        content: {
          role: 'user',
          parts: [
            {
              functionResponse: {
                id: 'fc-b-1',
                name: 'lookupBeta',
                response: {result: 'Beta ok'},
              },
            },
          ],
        },
      });

      const state: Record<string, unknown> = {
        [keysA.flag]: true,
        [keysA.invocationId]: 'inv-interleaved',
        [keysA.functionCallId]: 'fc-a-consolidate',
        [keysA.detail]: 'Keep A focus',
      };
      const session = createMockInvocationContext(
        [
          userEvent,
          branchBCall,
          branchAText,
          branchAConsolidate,
          branchBResponse,
        ],
        state,
        'inv-interleaved',
      ).session;

      const icA = new InvocationContext({
        invocationId: 'inv-interleaved',
        agent: agentA,
        branch: 'parRoot.branchA',
        session,
        pluginManager: new PluginManager([]),
      });

      await compactor.compact(icA);

      expect(summarizeSpy).toHaveBeenCalledOnce();
      const compactedEvent = session.events.find(isCompactedEvent);
      expect(compactedEvent).toBeDefined();
      expect(compactedEvent?.endTime).toBe(100);
      expect(compactedEvent?.compactedContent).toContain('Shared prompt');
      expect(compactedEvent?.compactedContent).toContain('Keep A focus');
      expect(compactedEvent?.compactedContent).not.toContain(
        'Branch B payload',
      );
      expect(compactedEvent?.compactedContent).not.toContain('Branch A draft');

      const activeAfter = getActiveEvents(session.events);
      expect(activeAfter.map((e) => e.id)).toEqual([
        'echo-compacted-id',
        'ev-b-call-110',
        'ev-a-text-120',
        'ev-a-consolidate-130',
        'ev-b-resp-150',
      ]);
      expect(state[keysA.flag]).toBeUndefined();

      // When no uncompacted event precedes B's t=110 call, compact() returns
      // early without advancing endTime or dropping B's call.
      summarizeSpy.mockClear();
      const noPrefixState: Record<string, unknown> = {
        [keysA.flag]: true,
        [keysA.invocationId]: 'inv-interleaved',
        [keysA.functionCallId]: 'fc-a-consolidate',
      };
      const noPrefixSession = createMockInvocationContext(
        [branchBCall, branchAText, branchAConsolidate, branchBResponse],
        noPrefixState,
        'inv-interleaved',
      ).session;
      await compactor.compact(
        new InvocationContext({
          invocationId: 'inv-interleaved',
          agent: agentA,
          branch: 'parRoot.branchA',
          session: noPrefixSession,
          pluginManager: new PluginManager([]),
        }),
      );
      expect(summarizeSpy).not.toHaveBeenCalled();
      expect(getActiveEvents(noPrefixSession.events).map((e) => e.id)).toEqual([
        'ev-b-call-110',
        'ev-a-text-120',
        'ev-a-consolidate-130',
        'ev-b-resp-150',
      ]);
      expect(noPrefixState[keysA.flag]).toBeUndefined();

      // Equal timestamp between an earlier unbranched event and B's call also
      // skips compaction because getActiveEvents filters with strict `>`.
      const equalTsState: Record<string, unknown> = {
        [keysA.flag]: true,
        [keysA.invocationId]: 'inv-interleaved',
        [keysA.functionCallId]: 'fc-a-consolidate',
      };
      const equalTsSession = createMockInvocationContext(
        [
          {...userEvent, id: 'ev-user-110', timestamp: 110},
          branchBCall,
          branchAText,
          branchAConsolidate,
          branchBResponse,
        ],
        equalTsState,
        'inv-interleaved',
      ).session;
      await compactor.compact(
        new InvocationContext({
          invocationId: 'inv-interleaved',
          agent: agentA,
          branch: 'parRoot.branchA',
          session: equalTsSession,
          pluginManager: new PluginManager([]),
        }),
      );
      expect(summarizeSpy).not.toHaveBeenCalled();
      expect(getActiveEvents(equalTsSession.events).map((e) => e.id)).toContain(
        'ev-b-call-110',
      );
      expect(equalTsState[keysA.flag]).toBeUndefined();
    });

    it('matches a Turn-1 branched consolidate_context call when a ParallelAgent sub-agent resumes directly unbranched', async () => {
      const summarizer = new EchoSummarizer();
      const summarizeSpy = vi.spyOn(summarizer, 'summarize');
      const compactor = new AgentControlledContextCompactor({summarizer});

      const userEvent = createEvent({
        id: 'ev-resume-user-100',
        invocationId: 'inv-1',
        author: 'user',
        timestamp: 100,
        content: {role: 'user', parts: [{text: 'Start parallel task'}]},
      });
      const siblingB = createEvent({
        id: 'ev-resume-b-110',
        invocationId: 'inv-1',
        author: 'branchB',
        branch: 'parRoot.branchB',
        timestamp: 110,
        content: {role: 'model', parts: [{text: 'Sibling B work'}]},
      });
      const branchACall = createEvent({
        id: 'ev-resume-a-call-120',
        invocationId: 'inv-1',
        author: 'branchA',
        branch: 'parRoot.branchA',
        timestamp: 120,
        content: {
          role: 'model',
          parts: [
            {
              functionCall: {
                id: 'fc-par-confirmed',
                name: 'consolidate_context',
                args: {detail: 'Confirmed parallel resume'},
              },
            },
          ],
        },
      });

      // A different unbranched agent must not match parRoot.branchA's call.
      const otherKeys = getConsolidateContextStateKeys({
        agentName: 'otherAgent',
      });
      const otherState: Record<string, unknown> = {
        [otherKeys.flag]: true,
        [otherKeys.invocationId]: 'inv-2',
        [otherKeys.functionCallId]: 'fc-par-confirmed',
      };
      const otherSession = createMockInvocationContext(
        [userEvent, siblingB, branchACall],
        otherState,
        'inv-2',
      ).session;
      await compactor.compact(
        new InvocationContext({
          invocationId: 'inv-2',
          agent: new LlmAgent({
            name: 'otherAgent',
            model: 'gemini-flash-latest',
          }),
          session: otherSession,
          pluginManager: new PluginManager([]),
        }),
      );
      expect(summarizeSpy).not.toHaveBeenCalled();

      // Direct resumption of branchA (branch === undefined) matches its Turn-1
      // branched call via functionCallId while preserving siblingB's event.
      const resumedKeys = getConsolidateContextStateKeys({
        agentName: 'branchA',
      });
      const resumedState: Record<string, unknown> = {
        [resumedKeys.flag]: true,
        [resumedKeys.invocationId]: 'inv-2',
        [resumedKeys.functionCallId]: 'fc-par-confirmed',
        [resumedKeys.detail]: 'Confirmed parallel resume',
      };
      const resumedSession = createMockInvocationContext(
        [userEvent, siblingB, branchACall],
        resumedState,
        'inv-2',
      ).session;
      await compactor.compact(
        new InvocationContext({
          invocationId: 'inv-2',
          agent: new LlmAgent({name: 'branchA', model: 'gemini-flash-latest'}),
          session: resumedSession,
          pluginManager: new PluginManager([]),
        }),
      );

      expect(summarizeSpy).toHaveBeenCalledOnce();
      const compactedEvent = resumedSession.events.find(isCompactedEvent);
      expect(compactedEvent?.endTime).toBe(100);
      expect(compactedEvent?.compactedContent).toContain('Start parallel task');
      expect(compactedEvent?.compactedContent).not.toContain('Sibling B work');
      expect(getActiveEvents(resumedSession.events).map((e) => e.id)).toEqual([
        'echo-compacted-id',
        'ev-resume-b-110',
        'ev-resume-a-call-120',
      ]);
      expect(resumedState[resumedKeys.flag]).toBeUndefined();
    });

    it('compacts a confirmed consolidate_context call resumed directly in a nested ParallelAgent -> SequentialAgent -> LlmAgent tree', async () => {
      let currentTime = 1000;
      vi.spyOn(Date, 'now').mockImplementation(() => ++currentTime);

      const summarizer = new EchoSummarizer();
      const summarizeSpy = vi.spyOn(summarizer, 'summarize');
      const compactor = new AgentControlledContextCompactor({summarizer});
      const evaluate = vi.fn(async ({tool}) => {
        if (tool.name === 'consolidate_context') {
          return {
            outcome: PolicyOutcome.CONFIRM,
            reason: 'Confirm nested compaction',
          };
        }
        return {outcome: PolicyOutcome.ALLOW};
      });

      const workerA = new LlmAgent({
        name: 'workerA',
        model: new ScriptedLlm([
          {
            content: {
              role: 'model',
              parts: [
                {
                  functionCall: {
                    id: 'fc-nested-consolidate',
                    name: 'consolidate_context',
                    args: {detail: 'Nested parallel phase 1'},
                  },
                },
              ],
            },
          },
          {
            content: {
              role: 'model',
              parts: [{text: 'Nested workerA compacted.'}],
            },
          },
        ]),
        tools: [new ConsolidateContextTool()],
        contextCompactors: [compactor],
      });
      const seqA = new SequentialAgent({
        name: 'seqA',
        subAgents: [workerA],
      });
      const workerB = new LlmAgent({
        name: 'workerB',
        model: new ScriptedLlm([
          {
            content: {
              role: 'model',
              parts: [{text: 'Sibling seqB output'}],
            },
          },
        ]),
      });
      const seqB = new SequentialAgent({
        name: 'seqB',
        subAgents: [workerB],
      });
      const parRoot = new ParallelAgent({
        name: 'parRoot',
        subAgents: [seqA, seqB],
      });

      const sessionService = new InMemorySessionService();
      const runner = new Runner({
        appName: 'nestedParallelCompactApp',
        agent: parRoot,
        sessionService,
        plugins: [new SecurityPlugin({policyEngine: {evaluate}})],
      });
      const session = await sessionService.createSession({
        appName: 'nestedParallelCompactApp',
        userId: 'user-1',
      });

      const turn1Events: Event[] = [];
      for await (const event of runner.runAsync({
        userId: 'user-1',
        sessionId: session.id,
        newMessage: createUserContent('Kick off nested parallel compaction'),
      })) {
        turn1Events.push(event);
      }

      expect(summarizeSpy).not.toHaveBeenCalled();
      const confirmCalls = turn1Events.flatMap(
        getAskUserConfirmationFunctionCalls,
      );
      expect(confirmCalls).toHaveLength(1);
      const confirmationCallId = confirmCalls[0]?.id;
      expect(confirmationCallId).toBeDefined();

      // Turn 2: Runner resumes workerA directly without a branch, even though
      // the Turn-1 consolidate_context call was recorded under 'parRoot.seqA'.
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
        // drain turn 2
      }

      expect(summarizeSpy).toHaveBeenCalledOnce();
      const updatedSession = await sessionService.getSession({
        appName: 'nestedParallelCompactApp',
        userId: 'user-1',
        sessionId: session.id,
      });
      expect(updatedSession).toBeDefined();
      const compactedEvent = updatedSession?.events.find(isCompactedEvent);
      expect(compactedEvent).toBeDefined();
      expect(compactedEvent?.compactedContent).toContain(
        'Kick off nested parallel compaction',
      );
      expect(compactedEvent?.compactedContent).toContain(
        'Nested parallel phase 1',
      );
      expect(compactedEvent?.compactedContent).not.toContain(
        'Sibling seqB output',
      );
      const activeEvents = getActiveEvents(updatedSession?.events ?? []);
      expect(
        activeEvents.some((e) =>
          e.content?.parts?.some((p) =>
            p.text?.includes('Sibling seqB output'),
          ),
        ),
      ).toBe(true);

      // With parentAgent set, a foreign parallel branch ending in '.workerA'
      // does not falsely match on branchless resumption.
      summarizeSpy.mockClear();
      const mismatchKeys = getConsolidateContextStateKeys({
        agentName: 'workerA',
      });
      const mismatchState: Record<string, unknown> = {
        [mismatchKeys.flag]: true,
        [mismatchKeys.invocationId]: 'inv-mismatch',
        [mismatchKeys.functionCallId]: 'fc-foreign-branch',
      };
      const mismatchSession = createMockInvocationContext(
        [
          createEvent({
            id: 'ev-mismatch-user',
            invocationId: 'inv-1',
            author: 'user',
            timestamp: 100,
            content: {role: 'user', parts: [{text: 'Foreign prompt'}]},
          }),
          createEvent({
            id: 'ev-mismatch-call',
            invocationId: 'inv-1',
            author: 'workerA',
            branch: 'otherPar.workerA',
            timestamp: 120,
            content: {
              role: 'model',
              parts: [
                {
                  functionCall: {
                    id: 'fc-foreign-branch',
                    name: 'consolidate_context',
                    args: {},
                  },
                },
              ],
            },
          }),
        ],
        mismatchState,
        'inv-mismatch',
      ).session;
      await compactor.compact(
        new InvocationContext({
          invocationId: 'inv-mismatch',
          agent: workerA,
          session: mismatchSession,
          pluginManager: new PluginManager([]),
        }),
      );
      expect(summarizeSpy).not.toHaveBeenCalled();
    });

    it('isolates named agents sharing a branch and skips partial consolidate_context events', async () => {
      const summarizer = new EchoSummarizer();
      const summarizeSpy = vi.spyOn(summarizer, 'summarize');
      const compactor = new AgentControlledContextCompactor({summarizer});

      const agentA = new LlmAgent({
        name: 'agentA',
        model: 'gemini-flash-latest',
      });
      const agentB = new LlmAgent({
        name: 'agentB',
        model: 'gemini-flash-latest',
      });

      // 1. Two named agents share a branch ('parRoot.seqA') and share a
      // consolidate_context functionCallId (and invocationId). agentA must
      // match only its own non-partial call, not agentB's later call.
      const sharedBranchEvents: Event[] = [
        createEvent({
          id: 'ev-user',
          invocationId: 'inv-shared',
          author: 'user',
          timestamp: 100,
          content: {role: 'user', parts: [{text: 'Start'}]},
        }),
        createEvent({
          id: 'ev-a-call',
          invocationId: 'inv-shared',
          author: 'agentA',
          branch: 'parRoot.seqA',
          timestamp: 110,
          content: {
            role: 'model',
            parts: [
              {
                functionCall: {
                  id: 'fc-shared',
                  name: 'consolidate_context',
                  args: {},
                },
              },
            ],
          },
        }),
        createEvent({
          id: 'ev-a-after',
          invocationId: 'inv-shared',
          author: 'agentA',
          branch: 'parRoot.seqA',
          timestamp: 120,
          content: {role: 'model', parts: [{text: 'After agentA call'}]},
        }),
        createEvent({
          id: 'ev-a-partial',
          invocationId: 'inv-shared',
          author: 'agentA',
          branch: 'parRoot.seqA',
          partial: true,
          timestamp: 125,
          content: {
            role: 'model',
            parts: [
              {
                functionCall: {
                  id: 'fc-shared',
                  name: 'consolidate_context',
                  args: {},
                },
              },
            ],
          },
        }),
        createEvent({
          id: 'ev-b-call',
          invocationId: 'inv-shared',
          author: 'agentB',
          branch: 'parRoot.seqA',
          timestamp: 130,
          content: {
            role: 'model',
            parts: [
              {
                functionCall: {
                  id: 'fc-shared',
                  name: 'consolidate_context',
                  args: {},
                },
              },
            ],
          },
        }),
      ];

      const agentAKeys = getConsolidateContextStateKeys({
        branch: 'parRoot.seqA',
        agentName: 'agentA',
      });
      const sharedBranchSession = createMockInvocationContext(
        sharedBranchEvents,
        {
          [agentAKeys.flag]: true,
          [agentAKeys.invocationId]: 'inv-shared',
          [agentAKeys.functionCallId]: 'fc-shared',
        },
        'inv-shared',
      ).session;

      await compactor.compact(
        new InvocationContext({
          invocationId: 'inv-shared',
          agent: agentA,
          branch: 'parRoot.seqA',
          session: sharedBranchSession,
          pluginManager: new PluginManager([]),
        }),
      );

      expect(summarizeSpy).toHaveBeenCalledOnce();
      const compactedIds = summarizeSpy.mock.calls[0][0].map((e) => e.id);
      expect(compactedIds).toEqual(['ev-user']);

      // 2. Unbranched agents sharing an invocationId (with functionCallId
      // omitted): agentA must not compact when only agentB called
      // consolidate_context.
      summarizeSpy.mockClear();
      const unbranchedAKeys = getConsolidateContextStateKeys({
        agentName: 'agentA',
      });
      const unbranchedSession = createMockInvocationContext(
        [
          createEvent({
            id: 'ev-u-1',
            invocationId: 'inv-seq',
            author: 'user',
            timestamp: 200,
            content: {role: 'user', parts: [{text: 'Hi'}]},
          }),
          createEvent({
            id: 'ev-b-only',
            invocationId: 'inv-seq',
            author: 'agentB',
            timestamp: 210,
            content: {
              role: 'model',
              parts: [
                {
                  functionCall: {
                    name: 'consolidate_context',
                    args: {},
                  },
                },
              ],
            },
          }),
        ],
        {
          [unbranchedAKeys.flag]: true,
          [unbranchedAKeys.invocationId]: 'inv-seq',
        },
        'inv-seq',
      ).session;

      await compactor.compact(
        new InvocationContext({
          invocationId: 'inv-seq',
          agent: agentA,
          session: unbranchedSession,
          pluginManager: new PluginManager([]),
        }),
      );
      expect(summarizeSpy).not.toHaveBeenCalled();

      // And agentB on the same unbranched session matches its own call.
      const unbranchedBKeys = getConsolidateContextStateKeys({
        agentName: 'agentB',
      });
      unbranchedSession.state[unbranchedBKeys.flag] = true;
      unbranchedSession.state[unbranchedBKeys.invocationId] = 'inv-seq';
      await compactor.compact(
        new InvocationContext({
          invocationId: 'inv-seq',
          agent: agentB,
          session: unbranchedSession,
          pluginManager: new PluginManager([]),
        }),
      );
      expect(summarizeSpy).toHaveBeenCalledOnce();
    });

    it('keeps branch-private history out of CompactedEvent so sibling branches never see it', async () => {
      const summarizer = new EchoSummarizer();
      const summarizeSpy = vi.spyOn(summarizer, 'summarize');
      const compactor = new AgentControlledContextCompactor({summarizer});
      const keysA = getConsolidateContextStateKeys({
        agentName: 'branchA',
        branch: 'par.branchA',
      });
      const agentA = new LlmAgent({
        name: 'branchA',
        model: 'gemini-flash-latest',
      });

      const session = createMockInvocationContext(
        [
          createEvent({
            id: 'ev-shared-user',
            invocationId: 'inv-leak',
            author: 'user',
            timestamp: 100,
            content: {role: 'user', parts: [{text: 'Shared root prompt'}]},
          }),
          createEvent({
            id: 'ev-a-private',
            invocationId: 'inv-leak',
            author: 'branchA',
            branch: 'par.branchA',
            timestamp: 110,
            content: {role: 'model', parts: [{text: 'Branch A private note'}]},
          }),
          createEvent({
            id: 'ev-a-consolidate',
            invocationId: 'inv-leak',
            author: 'branchA',
            branch: 'par.branchA',
            timestamp: 120,
            content: {
              role: 'model',
              parts: [
                {
                  functionCall: {
                    id: 'fc-a-cons',
                    name: 'consolidate_context',
                    args: {},
                  },
                },
              ],
            },
          }),
        ],
        {
          [keysA.flag]: true,
          [keysA.invocationId]: 'inv-leak',
          [keysA.functionCallId]: 'fc-a-cons',
        },
        'inv-leak',
      ).session;

      await compactor.compact(
        new InvocationContext({
          invocationId: 'inv-leak',
          agent: agentA,
          branch: 'par.branchA',
          session,
          pluginManager: new PluginManager([]),
        }),
      );

      expect(summarizeSpy).toHaveBeenCalledOnce();
      const compactedEvent = session.events.find(isCompactedEvent);
      expect(compactedEvent).toBeDefined();
      expect(compactedEvent?.endTime).toBe(100);
      expect(compactedEvent?.compactedContent).toContain('Shared root prompt');
      expect(compactedEvent?.compactedContent).not.toContain(
        'Branch A private note',
      );

      // Sibling branch B sees the shared summary but none of branch A's private text.
      const activeEvents = getActiveEvents(session.events);
      const siblingContents = getContents(
        activeEvents,
        'branchB',
        'par.branchB',
      );
      expect(JSON.stringify(siblingContents)).toContain('Shared root prompt');
      expect(JSON.stringify(siblingContents)).not.toContain(
        'Branch A private note',
      );

      // Branch A retains its own private event alongside the compacted summary.
      const branchAContents = getContents(
        activeEvents,
        'branchA',
        'par.branchA',
      );
      expect(JSON.stringify(branchAContents)).toContain(
        'Branch A private note',
      );
    });

    it('never splits a functionCall from its functionResponse across a branched compaction cutoff', async () => {
      const summarizer = new EchoSummarizer();
      const summarizeSpy = vi.spyOn(summarizer, 'summarize');
      const compactor = new AgentControlledContextCompactor({summarizer});
      const keysA = getConsolidateContextStateKeys({
        agentName: 'branchA',
        branch: 'par.branchA',
      });
      const agentA = new LlmAgent({
        name: 'branchA',
        model: 'gemini-flash-latest',
      });

      // Scenario 1: par.branchA call (t=110), par.branchB event (t=120),
      // par.branchA response (t=130), par.branchA consolidate (t=140).
      const branchedPairSession = createMockInvocationContext(
        [
          createEvent({
            id: 'ev-user-100',
            invocationId: 'inv-split-1',
            author: 'user',
            timestamp: 100,
            content: {role: 'user', parts: [{text: 'Start split test'}]},
          }),
          createEvent({
            id: 'ev-a-call-110',
            invocationId: 'inv-split-1',
            author: 'branchA',
            branch: 'par.branchA',
            timestamp: 110,
            content: {
              role: 'model',
              parts: [{functionCall: {id: 'fc-1', name: 'lookup', args: {}}}],
            },
          }),
          createEvent({
            id: 'ev-b-event-120',
            invocationId: 'inv-split-1',
            author: 'branchB',
            branch: 'par.branchB',
            timestamp: 120,
            content: {role: 'model', parts: [{text: 'Sibling B event'}]},
          }),
          createEvent({
            id: 'ev-a-resp-130',
            invocationId: 'inv-split-1',
            author: 'branchA',
            branch: 'par.branchA',
            timestamp: 130,
            content: {
              role: 'user',
              parts: [
                {
                  functionResponse: {
                    id: 'fc-1',
                    name: 'lookup',
                    response: {result: 'ok'},
                  },
                },
              ],
            },
          }),
          createEvent({
            id: 'ev-a-cons-140',
            invocationId: 'inv-split-1',
            author: 'branchA',
            branch: 'par.branchA',
            timestamp: 140,
            content: {
              role: 'model',
              parts: [
                {
                  functionCall: {
                    id: 'fc-cons-1',
                    name: 'consolidate_context',
                    args: {},
                  },
                },
              ],
            },
          }),
        ],
        {
          [keysA.flag]: true,
          [keysA.invocationId]: 'inv-split-1',
          [keysA.functionCallId]: 'fc-cons-1',
        },
        'inv-split-1',
      ).session;

      await compactor.compact(
        new InvocationContext({
          invocationId: 'inv-split-1',
          agent: agentA,
          branch: 'par.branchA',
          session: branchedPairSession,
          pluginManager: new PluginManager([]),
        }),
      );

      expect(summarizeSpy).toHaveBeenCalledOnce();
      const active1 = getActiveEvents(branchedPairSession.events);
      expect(active1.map((e) => e.id)).toEqual([
        'echo-compacted-id',
        'ev-a-call-110',
        'ev-b-event-120',
        'ev-a-resp-130',
        'ev-a-cons-140',
      ]);

      // Scenario 2: unbranched call (t=110) before sibling par.branchB (t=120),
      // answered by an unbranched response (t=130) after the cutoff.
      // calculateRetainStartIndex backs the split off before the call so the
      // retained response is never orphaned.
      summarizeSpy.mockClear();
      const unbranchedPairSession = createMockInvocationContext(
        [
          createEvent({
            id: 'ev-u-100',
            invocationId: 'inv-split-2',
            author: 'user',
            timestamp: 100,
            content: {role: 'user', parts: [{text: 'Before tool call'}]},
          }),
          createEvent({
            id: 'ev-shared-call-110',
            invocationId: 'inv-split-2',
            author: 'rootAgent',
            timestamp: 110,
            content: {
              role: 'model',
              parts: [
                {functionCall: {id: 'fc-shared-1', name: 'fetch', args: {}}},
              ],
            },
          }),
          createEvent({
            id: 'ev-b-120',
            invocationId: 'inv-split-2',
            author: 'branchB',
            branch: 'par.branchB',
            timestamp: 120,
            content: {role: 'model', parts: [{text: 'Sibling B work'}]},
          }),
          createEvent({
            id: 'ev-shared-resp-130',
            invocationId: 'inv-split-2',
            author: 'user',
            timestamp: 130,
            content: {
              role: 'user',
              parts: [
                {
                  functionResponse: {
                    id: 'fc-shared-1',
                    name: 'fetch',
                    response: {ok: true},
                  },
                },
              ],
            },
          }),
          createEvent({
            id: 'ev-a-cons-2-140',
            invocationId: 'inv-split-2',
            author: 'branchA',
            branch: 'par.branchA',
            timestamp: 140,
            content: {
              role: 'model',
              parts: [
                {
                  functionCall: {
                    id: 'fc-cons-2',
                    name: 'consolidate_context',
                    args: {},
                  },
                },
              ],
            },
          }),
        ],
        {
          [keysA.flag]: true,
          [keysA.invocationId]: 'inv-split-2',
          [keysA.functionCallId]: 'fc-cons-2',
        },
        'inv-split-2',
      ).session;

      await compactor.compact(
        new InvocationContext({
          invocationId: 'inv-split-2',
          agent: agentA,
          branch: 'par.branchA',
          session: unbranchedPairSession,
          pluginManager: new PluginManager([]),
        }),
      );

      expect(summarizeSpy).toHaveBeenCalledOnce();
      const compacted2 = unbranchedPairSession.events.find(isCompactedEvent);
      expect(compacted2?.endTime).toBe(100);
      const active2 = getActiveEvents(unbranchedPairSession.events);
      expect(active2.map((e) => e.id)).toEqual([
        'echo-compacted-id',
        'ev-shared-call-110',
        'ev-b-120',
        'ev-shared-resp-130',
        'ev-a-cons-2-140',
      ]);

      // Scenario 3: equal timestamps between the event before a backed-off call
      // and the call itself must also skip compaction so getActiveEvents' strict
      // `>` filter does not drop the protected call.
      summarizeSpy.mockClear();
      const tiedTsSession = createMockInvocationContext(
        [
          createEvent({
            id: 'ev-tied-user-110',
            invocationId: 'inv-split-3',
            author: 'user',
            timestamp: 110,
            content: {role: 'user', parts: [{text: 'Tied timestamp'}]},
          }),
          createEvent({
            id: 'ev-tied-call-110',
            invocationId: 'inv-split-3',
            author: 'rootAgent',
            timestamp: 110,
            content: {
              role: 'model',
              parts: [
                {functionCall: {id: 'fc-tied-1', name: 'fetch', args: {}}},
              ],
            },
          }),
          createEvent({
            id: 'ev-tied-b-120',
            invocationId: 'inv-split-3',
            author: 'branchB',
            branch: 'par.branchB',
            timestamp: 120,
            content: {role: 'model', parts: [{text: 'Sibling B'}]},
          }),
          createEvent({
            id: 'ev-tied-resp-130',
            invocationId: 'inv-split-3',
            author: 'user',
            timestamp: 130,
            content: {
              role: 'user',
              parts: [
                {
                  functionResponse: {
                    id: 'fc-tied-1',
                    name: 'fetch',
                    response: {ok: true},
                  },
                },
              ],
            },
          }),
          createEvent({
            id: 'ev-tied-cons-140',
            invocationId: 'inv-split-3',
            author: 'branchA',
            branch: 'par.branchA',
            timestamp: 140,
            content: {
              role: 'model',
              parts: [
                {
                  functionCall: {
                    id: 'fc-cons-3',
                    name: 'consolidate_context',
                    args: {},
                  },
                },
              ],
            },
          }),
        ],
        {
          [keysA.flag]: true,
          [keysA.invocationId]: 'inv-split-3',
          [keysA.functionCallId]: 'fc-cons-3',
        },
        'inv-split-3',
      ).session;

      await compactor.compact(
        new InvocationContext({
          invocationId: 'inv-split-3',
          agent: agentA,
          branch: 'par.branchA',
          session: tiedTsSession,
          pluginManager: new PluginManager([]),
        }),
      );

      expect(summarizeSpy).not.toHaveBeenCalled();
      expect(getActiveEvents(tiedTsSession.events).map((e) => e.id)).toContain(
        'ev-tied-call-110',
      );
    });

    it('keeps the consolidate_context call and response in getActiveEvents under equal boundary timestamps', async () => {
      const summarizer = new EchoSummarizer();
      const summarizeSpy = vi.spyOn(summarizer, 'summarize');
      const compactor = new AgentControlledContextCompactor({summarizer});
      const keys = getConsolidateContextStateKeys({
        agentName: 'compactingAgent',
      });
      const agent = new LlmAgent({
        name: 'compactingAgent',
        model: 'gemini-flash-latest',
      });

      const makeCall = (id: string, callId: string, timestamp: number) =>
        createEvent({
          id,
          invocationId: 'inv-eq-boundary',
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
      const makeResp = (id: string, callId: string, timestamp: number) =>
        createEvent({
          id,
          invocationId: 'inv-eq-boundary',
          author: 'user',
          timestamp,
          content: {
            role: 'user',
            parts: [
              {
                functionResponse: {
                  id: callId,
                  name: 'consolidate_context',
                  response: {status: 'ok'},
                },
              },
            ],
          },
        });

      // 1. retainStartIndex === candidateSplitIndex with equal timestamp on
      // the preceding event: compaction skips so getActiveEvents preserves both
      // the consolidate_context call and its response.
      const unsplitSession = createMockInvocationContext(
        [
          createEvent({
            id: 'ev-user-1000',
            invocationId: 'inv-eq-boundary',
            author: 'user',
            timestamp: 1000,
            content: {role: 'user', parts: [{text: 'Start'}]},
          }),
          makeCall('ev-cons-call-1000', 'fc-eq-1', 1000),
          makeResp('ev-cons-resp-1001', 'fc-eq-1', 1001),
        ],
        {
          [keys.flag]: true,
          [keys.invocationId]: 'inv-eq-boundary',
          [keys.functionCallId]: 'fc-eq-1',
        },
        'inv-eq-boundary',
      ).session;

      await compactor.compact(
        new InvocationContext({
          invocationId: 'inv-eq-boundary',
          agent,
          session: unsplitSession,
          pluginManager: new PluginManager([]),
        }),
      );

      expect(summarizeSpy).not.toHaveBeenCalled();
      expect(getActiveEvents(unsplitSession.events).map((e) => e.id)).toEqual([
        'ev-user-1000',
        'ev-cons-call-1000',
        'ev-cons-resp-1001',
      ]);

      // 2. With an earlier strictly older event (ts=900), compaction stops at
      // 900 so getActiveEvents keeps the boundary event and the call/response pair.
      const backedOffSession = createMockInvocationContext(
        [
          createEvent({
            id: 'ev-user-900',
            invocationId: 'inv-eq-boundary',
            author: 'user',
            timestamp: 900,
            content: {role: 'user', parts: [{text: 'Earlier'}]},
          }),
          createEvent({
            id: 'ev-user-1000',
            invocationId: 'inv-eq-boundary',
            author: 'user',
            timestamp: 1000,
            content: {role: 'user', parts: [{text: 'Boundary'}]},
          }),
          makeCall('ev-cons-call-1000', 'fc-eq-2', 1000),
          makeResp('ev-cons-resp-1001', 'fc-eq-2', 1001),
        ],
        {
          [keys.flag]: true,
          [keys.invocationId]: 'inv-eq-boundary',
          [keys.functionCallId]: 'fc-eq-2',
        },
        'inv-eq-boundary',
      ).session;

      await compactor.compact(
        new InvocationContext({
          invocationId: 'inv-eq-boundary',
          agent,
          session: backedOffSession,
          pluginManager: new PluginManager([]),
        }),
      );

      expect(summarizeSpy).toHaveBeenCalledOnce();
      const compacted = backedOffSession.events.find(isCompactedEvent);
      expect(compacted?.endTime).toBe(900);
      expect(getActiveEvents(backedOffSession.events).map((e) => e.id)).toEqual(
        [
          'echo-compacted-id',
          'ev-user-1000',
          'ev-cons-call-1000',
          'ev-cons-resp-1001',
        ],
      );

      // 3. When retainStartIndex < candidateSplitIndex and an event at
      // i >= candidateSplitIndex shares the boundary timestamp, scanning the
      // full retained tail still protects that event from getActiveEvents.
      summarizeSpy.mockClear();
      const tailTimestampSession = createMockInvocationContext(
        [
          createEvent({
            id: 'ev-tail-900',
            invocationId: 'inv-tail-ts',
            author: 'user',
            timestamp: 900,
            content: {role: 'user', parts: [{text: 'Earlier'}]},
          }),
          createEvent({
            id: 'ev-tail-1000',
            invocationId: 'inv-tail-ts',
            author: 'user',
            timestamp: 1000,
            content: {role: 'user', parts: [{text: 'Boundary'}]},
          }),
          createEvent({
            id: 'ev-tail-lookup-call-1010',
            invocationId: 'inv-tail-ts',
            author: 'compactingAgent',
            timestamp: 1010,
            content: {
              role: 'model',
              parts: [
                {functionCall: {id: 'fc-lookup', name: 'lookup', args: {}}},
              ],
            },
          }),
          createEvent({
            id: 'ev-tail-cons-call-1000',
            invocationId: 'inv-tail-ts',
            author: 'compactingAgent',
            timestamp: 1000,
            content: {
              role: 'model',
              parts: [
                {
                  functionCall: {
                    id: 'fc-tail-cons',
                    name: 'consolidate_context',
                    args: {},
                  },
                },
              ],
            },
          }),
          createEvent({
            id: 'ev-tail-lookup-resp-1020',
            invocationId: 'inv-tail-ts',
            author: 'user',
            timestamp: 1020,
            content: {
              role: 'user',
              parts: [
                {
                  functionResponse: {
                    id: 'fc-lookup',
                    name: 'lookup',
                    response: {ok: true},
                  },
                },
              ],
            },
          }),
          createEvent({
            id: 'ev-tail-cons-resp-1030',
            invocationId: 'inv-tail-ts',
            author: 'user',
            timestamp: 1030,
            content: {
              role: 'user',
              parts: [
                {
                  functionResponse: {
                    id: 'fc-tail-cons',
                    name: 'consolidate_context',
                    response: {status: 'ok'},
                  },
                },
              ],
            },
          }),
        ],
        {
          [keys.flag]: true,
          [keys.invocationId]: 'inv-tail-ts',
          [keys.functionCallId]: 'fc-tail-cons',
        },
        'inv-tail-ts',
      ).session;

      await compactor.compact(
        new InvocationContext({
          invocationId: 'inv-tail-ts',
          agent,
          session: tailTimestampSession,
          pluginManager: new PluginManager([]),
        }),
      );

      expect(summarizeSpy).toHaveBeenCalledOnce();
      const tailCompacted = tailTimestampSession.events.find(isCompactedEvent);
      expect(tailCompacted?.endTime).toBe(900);
      expect(
        getActiveEvents(tailTimestampSession.events).map((e) => e.id),
      ).toEqual([
        'echo-compacted-id',
        'ev-tail-1000',
        'ev-tail-lookup-call-1010',
        'ev-tail-cons-call-1000',
        'ev-tail-lookup-resp-1020',
        'ev-tail-cons-resp-1030',
      ]);
    });
  });
});
