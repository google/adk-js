/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  BaseAgent,
  BaseAgentConfig,
  BaseLlm,
  BaseLlmConnection,
  BaseTool,
  BaseToolset,
  Context,
  createBaseAgentState,
  createEvent,
  createEventActions,
  createResumabilityConfig,
  createSequentialAgentState,
  createSession,
  Event,
  InvocationContext,
  isFunctionTool,
  isSequentialAgent,
  LlmAgent,
  LlmAgentConfig,
  LlmResponse,
  logger,
  ParallelAgent,
  PluginManager,
  ReadonlyContext,
  SequentialAgent,
  type SequentialAgentState,
} from '@google/adk';
import {context, trace} from '@opentelemetry/api';
import {AsyncLocalStorageContextManager} from '@opentelemetry/context-async-hooks';
import {
  BasicTracerProvider,
  InMemorySpanExporter,
  SimpleSpanProcessor,
} from '@opentelemetry/sdk-trace-base';
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';

class MockSubAgent extends BaseAgent {
  private eventsToYield: Event[];

  constructor(config: BaseAgentConfig, eventsToYield: Event[]) {
    super(config);
    this.eventsToYield = eventsToYield;
  }

  protected async *runAsyncImpl(
    context: InvocationContext,
  ): AsyncGenerator<Event, void, void> {
    for (const event of this.eventsToYield) {
      yield {
        ...event,
        invocationId: context.invocationId,
        branch: context.branch,
      };
    }
  }

  protected async *runLiveImpl(
    _context: InvocationContext,
  ): AsyncGenerator<Event, void, void> {}
}

function makeContext(agent: BaseAgent): InvocationContext {
  const session = createSession({
    id: 'test-session',
    appName: 'test-app',
  });
  return new InvocationContext({
    invocationId: 'test-invocation',
    agent,
    session,
    pluginManager: new PluginManager(),
  });
}

describe('SequentialAgent', () => {
  it('should be identified by isSequentialAgent', () => {
    const agent = new SequentialAgent({name: 'seq'});
    expect(isSequentialAgent(agent)).toBe(true);
  });

  it('should return false for non-SequentialAgent objects', () => {
    expect(isSequentialAgent(null)).toBe(false);
    expect(isSequentialAgent(undefined)).toBe(false);
    expect(isSequentialAgent({})).toBe(false);
    expect(isSequentialAgent('string')).toBe(false);
  });

  it('should run sub-agents in sequential order', async () => {
    const event1 = createEvent({
      author: 'sub1',
      content: {role: 'model', parts: [{text: 'from sub1'}]},
    });
    const event2 = createEvent({
      author: 'sub2',
      content: {role: 'model', parts: [{text: 'from sub2'}]},
    });

    const sub1 = new MockSubAgent({name: 'sub1'}, [event1]);
    const sub2 = new MockSubAgent({name: 'sub2'}, [event2]);

    const seq = new SequentialAgent({
      name: 'seq',
      subAgents: [sub1, sub2],
    });

    const context = makeContext(seq);

    const yieldedEvents: Event[] = [];
    for await (const event of seq.runAsync(context)) {
      yieldedEvents.push(event);
    }

    expect(yieldedEvents.length).toBe(2);
    // sub1 must come before sub2 (sequential order)
    expect(yieldedEvents[0].author).toBe('sub1');
    expect(yieldedEvents[1].author).toBe('sub2');
  });

  it('should yield all events from each sub-agent before moving to the next', async () => {
    const sub1Events = [
      createEvent({
        author: 'sub1',
        content: {role: 'model', parts: [{text: 'sub1 event 1'}]},
      }),
      createEvent({
        author: 'sub1',
        content: {role: 'model', parts: [{text: 'sub1 event 2'}]},
      }),
    ];
    const sub2Events = [
      createEvent({
        author: 'sub2',
        content: {role: 'model', parts: [{text: 'sub2 event 1'}]},
      }),
    ];

    const sub1 = new MockSubAgent({name: 'sub1'}, sub1Events);
    const sub2 = new MockSubAgent({name: 'sub2'}, sub2Events);

    const seq = new SequentialAgent({
      name: 'seq',
      subAgents: [sub1, sub2],
    });

    const context = makeContext(seq);

    const authors: Array<string | undefined> = [];
    for await (const event of seq.runAsync(context)) {
      authors.push(event.author);
    }

    expect(authors).toEqual(['sub1', 'sub1', 'sub2']);
  });

  it('should yield no events when there are no sub-agents', async () => {
    const seq = new SequentialAgent({name: 'seq', subAgents: []});
    const context = makeContext(seq);

    const yieldedEvents: Event[] = [];
    for await (const event of seq.runAsync(context)) {
      yieldedEvents.push(event);
    }

    expect(yieldedEvents.length).toBe(0);
  });

  it('should propagate invocationId to sub-agent events', async () => {
    const event = createEvent({
      author: 'sub1',
      content: {role: 'model', parts: [{text: 'hello'}]},
    });
    const sub1 = new MockSubAgent({name: 'sub1'}, [event]);
    const seq = new SequentialAgent({name: 'seq', subAgents: [sub1]});
    const context = makeContext(seq);

    const yieldedEvents: Event[] = [];
    for await (const e of seq.runAsync(context)) {
      yieldedEvents.push(e);
    }

    expect(yieldedEvents[0].invocationId).toBe('test-invocation');
  });

  it('should handle single sub-agent', async () => {
    const event = createEvent({
      author: 'only_sub',
      content: {role: 'model', parts: [{text: 'only response'}]},
    });
    const sub = new MockSubAgent({name: 'only_sub'}, [event]);
    const seq = new SequentialAgent({name: 'seq', subAgents: [sub]});
    const context = makeContext(seq);

    const yieldedEvents: Event[] = [];
    for await (const e of seq.runAsync(context)) {
      yieldedEvents.push(e);
    }

    expect(yieldedEvents.length).toBe(1);
    expect(yieldedEvents[0].author).toBe('only_sub');
  });

  describe('runLive', () => {
    class MockLiveLlmSubAgent extends LlmAgent {
      private readonly eventsToYield: Event[];

      constructor(config: LlmAgentConfig, eventsToYield: Event[]) {
        super(config);
        this.eventsToYield = eventsToYield;
      }

      protected override async *runLiveImpl(
        context: InvocationContext,
      ): AsyncGenerator<Event, void, void> {
        for (const event of this.eventsToYield) {
          yield {
            ...event,
            invocationId: context.invocationId,
            branch: context.branch,
          };
        }
      }
    }

    class MockLiveBaseSubAgent extends BaseAgent {
      private readonly eventsToYield: Event[];

      constructor(config: BaseAgentConfig, eventsToYield: Event[]) {
        super(config);
        this.eventsToYield = eventsToYield;
      }

      protected async *runAsyncImpl(
        _context: InvocationContext,
      ): AsyncGenerator<Event, void, void> {}

      protected async *runLiveImpl(
        context: InvocationContext,
      ): AsyncGenerator<Event, void, void> {
        for (const event of this.eventsToYield) {
          yield {
            ...event,
            invocationId: context.invocationId,
            branch: context.branch,
          };
        }
      }
    }

    it('injects task_completed tool and completion instruction onto LlmAgent sub-agents and runs them sequentially', async () => {
      const event1 = createEvent({
        author: 'live_sub1',
        content: {role: 'model', parts: [{text: 'live from sub1'}]},
      });
      const event2 = createEvent({
        author: 'live_sub2',
        content: {role: 'model', parts: [{text: 'live from sub2'}]},
      });

      const sub1 = new MockLiveLlmSubAgent(
        {
          name: 'live_sub1',
          model: 'gemini-2.5-flash',
          instruction: 'Handle step 1.',
        },
        [event1],
      );
      const sub2 = new MockLiveLlmSubAgent(
        {
          name: 'live_sub2',
          model: 'gemini-2.5-flash',
          instruction: 'Handle step 2.',
        },
        [event2],
      );

      const seq = new SequentialAgent({
        name: 'seq_live',
        subAgents: [sub1, sub2],
      });
      const context = makeContext(seq);

      const yieldedEvents: Event[] = [];
      for await (const event of seq.runLive(context)) {
        yieldedEvents.push(event);
      }

      expect(yieldedEvents.map((e) => e.author)).toEqual([
        'live_sub1',
        'live_sub2',
      ]);

      for (const [subAgent, baseInstruction] of [
        [sub1, 'Handle step 1.'],
        [sub2, 'Handle step 2.'],
      ] as const) {
        const tools = await subAgent.canonicalTools(
          new ReadonlyContext(context),
        );
        const taskCompletedTools = tools.filter(
          (tool) => tool.name === 'task_completed',
        );
        expect(taskCompletedTools).toHaveLength(1);
        expect(isFunctionTool(taskCompletedTools[0])).toBe(true);

        const toolResult = await taskCompletedTools[0].runAsync({
          args: {},
          toolContext: new Context({invocationContext: context}),
        });
        expect(toolResult).toBe('Task completion signaled.');

        expect(subAgent.instruction).toBe(
          `${baseInstruction}If you finished the user's request according to its description, call the task_completed function to exit so the next agents can take over. When calling this function, do not generate any text other than the function call.`,
        );
      }
    });

    it('does not duplicate task_completed tool or completion instruction when runLive is called multiple times', async () => {
      const sub = new MockLiveLlmSubAgent(
        {
          name: 'live_sub',
          model: 'gemini-2.5-flash',
          instruction: 'Initial instruction.',
        },
        [],
      );
      const seq = new SequentialAgent({
        name: 'seq_live_repeat',
        subAgents: [sub],
      });
      const context = makeContext(seq);

      for await (const _ of seq.runLive(context)) {
        // first live run
      }
      const instructionAfterFirstRun = sub.instruction;

      for await (const _ of seq.runLive(context)) {
        // second live run
      }

      const tools = await sub.canonicalTools(new ReadonlyContext(context));
      const taskCompletedTools = tools.filter(
        (tool) => tool.name === 'task_completed',
      );
      expect(taskCompletedTools).toHaveLength(1);
      expect(sub.instruction).toBe(instructionAfterFirstRun);
    });

    it('runs non-LlmAgent sub-agents sequentially in live mode', async () => {
      const sub1 = new MockLiveBaseSubAgent({name: 'base_sub1'}, [
        createEvent({
          author: 'base_sub1',
          content: {role: 'model', parts: [{text: 'event 1'}]},
        }),
      ]);
      const sub2 = new MockLiveBaseSubAgent({name: 'base_sub2'}, [
        createEvent({
          author: 'base_sub2',
          content: {role: 'model', parts: [{text: 'event 2'}]},
        }),
      ]);

      const seq = new SequentialAgent({
        name: 'seq_live_base',
        subAgents: [sub1, sub2],
      });
      const context = makeContext(seq);

      const authors: Array<string | undefined> = [];
      for await (const event of seq.runLive(context)) {
        authors.push(event.author);
      }

      expect(authors).toEqual(['base_sub1', 'base_sub2']);
    });

    it('describes the injected task_completed tool as signaling agent completion', async () => {
      const sub = new MockLiveLlmSubAgent(
        {
          name: 'liveSubAgent',
          model: 'gemini-flash-latest',
          instruction: 'Complete the task.',
        },
        [],
      );
      const seq = new SequentialAgent({
        name: 'seqLiveDescription',
        subAgents: [sub],
      });
      const context = makeContext(seq);

      for await (const _ of seq.runLive(context)) {
        // drain live events
      }

      const tools = await sub.canonicalTools(new ReadonlyContext(context));
      const taskCompletedTool = tools.find(
        (tool) => tool.name === 'task_completed',
      );
      expect(taskCompletedTool?.description).toBe(
        "Signals that the agent has successfully completed the user's question or task.",
      );
    });
  });

  describe('stream cleanup and abort handling', () => {
    let exporter: InMemorySpanExporter;
    let provider: BasicTracerProvider;
    let contextManager: AsyncLocalStorageContextManager;

    beforeEach(() => {
      exporter = new InMemorySpanExporter();
      provider = new BasicTracerProvider({
        spanProcessors: [new SimpleSpanProcessor(exporter)],
      });
      contextManager = new AsyncLocalStorageContextManager();
      context.setGlobalContextManager(contextManager.enable());
      trace.setGlobalTracerProvider(provider);
    });

    afterEach(async () => {
      vi.restoreAllMocks();
      await provider.shutdown();
      trace.disable();
      context.disable();
      contextManager.disable();
    });

    it.each(['runAsync', 'runLive'] as const)(
      'calls return(undefined) on sub-agent generator when next() rejects and skips remaining sub-agents in %s',
      async (mode) => {
        const returnSpy = vi.fn(
          async (): Promise<IteratorResult<Event, void>> => ({
            value: undefined,
            done: true,
          }),
        );
        const customGenerator: AsyncGenerator<Event, void, void> = {
          next: async () => {
            throw new Error('seq sub-agent next failed');
          },
          return: returnSpy,
          throw: async (error: unknown) => {
            throw error;
          },
          [Symbol.asyncIterator]() {
            return this;
          },
        };

        const sub1 = new (class extends BaseAgent {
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
        })({name: 'sub1'});

        const sub2 = new MockSubAgent({name: 'sub2'}, []);
        const sub2RunSpy = vi.spyOn(sub2, mode);

        const seq = new SequentialAgent({
          name: 'seqReject',
          subAgents: [sub1, sub2],
        });

        await expect(
          (async () => {
            for await (const _ of seq[mode](makeContext(seq))) {
              // Unreachable because sub1 next() rejects.
            }
          })(),
        ).rejects.toThrow('seq sub-agent next failed');

        expect(returnSpy).toHaveBeenCalledTimes(1);
        expect(returnSpy).toHaveBeenCalledWith(undefined);
        expect(sub2RunSpy).not.toHaveBeenCalled();
      },
    );

    it.each(['runAsync', 'runLive'] as const)(
      'runs sub-agent finally cleanup on early break in %s',
      async (mode) => {
        let finalized = false;

        const sub1 = new (class extends BaseAgent {
          protected override async *runAsyncImpl(
            ctx: InvocationContext,
          ): AsyncGenerator<Event, void, void> {
            try {
              yield createEvent({
                invocationId: ctx.invocationId,
                author: this.name,
                content: {role: 'model', parts: [{text: 'first'}]},
              });
              yield createEvent({
                invocationId: ctx.invocationId,
                author: this.name,
                content: {role: 'model', parts: [{text: 'second'}]},
              });
            } finally {
              finalized = true;
            }
          }
          protected override async *runLiveImpl(
            ctx: InvocationContext,
          ): AsyncGenerator<Event, void, void> {
            yield* this.runAsyncImpl(ctx);
          }
        })({name: 'finalizingSub'});

        const seq = new SequentialAgent({
          name: 'seqEarlyBreak',
          subAgents: [sub1],
        });

        const collected: Event[] = [];
        for await (const event of seq[mode](makeContext(seq))) {
          collected.push(event);
          break;
        }

        expect(collected).toHaveLength(1);
        expect(finalized).toBe(true);
      },
    );

    it.each(['runAsync', 'runLive'] as const)(
      'skips subsequent sub-agent callbacks and spans on mid-run abort in %s',
      async (mode) => {
        const controller = new AbortController();

        const sub1 = new (class extends BaseAgent {
          protected override async *runAsyncImpl(): AsyncGenerator<
            Event,
            void,
            void
          > {
            controller.abort();
            yield* [];
          }
          protected override async *runLiveImpl(): AsyncGenerator<
            Event,
            void,
            void
          > {
            controller.abort();
            yield* [];
          }
        })({name: 'sub1'});

        const sub2BeforeSpy = vi.fn(() => undefined);
        const sub2 = new (class extends BaseAgent {
          protected override async *runAsyncImpl(
            ctx: InvocationContext,
          ): AsyncGenerator<Event, void, void> {
            yield createEvent({
              invocationId: ctx.invocationId,
              author: this.name,
              content: {role: 'model', parts: [{text: 'unexpected'}]},
            });
          }
          protected override async *runLiveImpl(
            ctx: InvocationContext,
          ): AsyncGenerator<Event, void, void> {
            yield* this.runAsyncImpl(ctx);
          }
        })({name: 'sub2', beforeAgentCallback: sub2BeforeSpy});
        const sub2RunSpy = vi.spyOn(sub2, mode);

        const seq = new SequentialAgent({
          name: 'seqMidAbort',
          subAgents: [sub1, sub2],
        });
        const ctx = new InvocationContext({
          invocationId: 'inv-seq-mid-abort',
          agent: seq,
          session: createSession({
            id: 'sess-seq-mid-abort',
            appName: 'test-app',
          }),
          pluginManager: new PluginManager(),
          abortSignal: controller.signal,
        });

        const events: Event[] = [];
        for await (const event of seq[mode](ctx)) {
          events.push(event);
        }

        expect(events).toHaveLength(0);
        expect(sub2BeforeSpy).not.toHaveBeenCalled();
        expect(sub2RunSpy).not.toHaveBeenCalled();
        const spanNames = exporter.getFinishedSpans().map((span) => span.name);
        expect(spanNames).not.toContain('invoke_agent sub2');
        expect(spanNames).toEqual([
          'invoke_agent sub1',
          'invoke_agent seqMidAbort',
        ]);
      },
    );

    it('does not mutate LlmAgent sub-agent tools or instruction when runLive is pre-aborted or aborted during canonicalTools', async () => {
      const preAbortedController = new AbortController();
      preAbortedController.abort();

      const preSub = new LlmAgent({
        name: 'preAbortedLlm',
        model: 'gemini-flash-latest',
        instruction: 'Initial instruction.',
      });
      const preSeq = new SequentialAgent({
        name: 'preAbortedSeq',
        subAgents: [preSub],
      });
      const preCtx = new InvocationContext({
        invocationId: 'inv-pre-aborted',
        agent: preSeq,
        session: createSession({id: 'sess-pre-aborted', appName: 'test-app'}),
        pluginManager: new PluginManager(),
        abortSignal: preAbortedController.signal,
      });

      const preEvents: Event[] = [];
      for await (const event of preSeq.runLive(preCtx)) {
        preEvents.push(event);
      }

      expect(preEvents).toHaveLength(0);
      expect(preSub.tools).toHaveLength(0);
      expect(preSub.instruction).toBe('Initial instruction.');

      const midController = new AbortController();
      class AbortingToolset extends BaseToolset {
        override async getTools(): Promise<BaseTool[]> {
          midController.abort();
          return [];
        }
      }
      const midSub = new LlmAgent({
        name: 'midAbortedLlm',
        model: 'gemini-flash-latest',
        instruction: 'Base instruction.',
        tools: [new AbortingToolset()],
      });
      const midSubLiveSpy = vi.spyOn(midSub, 'runLive');
      const midSeq = new SequentialAgent({
        name: 'midAbortedSeq',
        subAgents: [midSub],
      });
      const midCtx = new InvocationContext({
        invocationId: 'inv-mid-aborted',
        agent: midSeq,
        session: createSession({id: 'sess-mid-aborted', appName: 'test-app'}),
        pluginManager: new PluginManager(),
        abortSignal: midController.signal,
      });

      const midEvents: Event[] = [];
      for await (const event of midSeq.runLive(midCtx)) {
        midEvents.push(event);
      }

      expect(midEvents).toHaveLength(0);
      expect(midSub.tools).toHaveLength(1);
      expect(midSub.instruction).toBe('Base instruction.');
      expect(midSubLiveSpy).not.toHaveBeenCalled();
    });
  });

  describe('state factory, empty subAgents in live mode, and resumable pause handling', () => {
    it('creates SequentialAgentState with defaults and overrides', () => {
      const defaultState: SequentialAgentState = createSequentialAgentState();
      expect(defaultState).toEqual({currentSubAgent: ''});
      expect(createSequentialAgentState({currentSubAgent: 'step2'})).toEqual({
        currentSubAgent: 'step2',
      });
    });

    it('returns immediately with zero events when subAgents is empty in runLive', async () => {
      const seq = new SequentialAgent({name: 'emptySeqLive', subAgents: []});
      const events: Event[] = [];
      for await (const event of seq.runLive(makeContext(seq))) {
        events.push(event);
      }
      expect(events).toHaveLength(0);
    });

    it('pauses before subsequent sub-agents when a sub-agent yields an unresolved long-running call in a resumable invocation', async () => {
      const pauseEvent = createEvent({
        author: 'sub1',
        content: {
          role: 'model',
          parts: [{functionCall: {id: 'fc-seq-1', name: 'waitTool', args: {}}}],
        },
        longRunningToolIds: ['fc-seq-1'],
      });
      const trailingEvent = createEvent({
        author: 'sub1',
        content: {role: 'model', parts: [{text: 'sub1 finished step'}]},
      });
      const sub2Event = createEvent({
        author: 'sub2',
        content: {role: 'model', parts: [{text: 'sub2 should not run'}]},
      });

      const sub1 = new MockSubAgent({name: 'sub1'}, [
        pauseEvent,
        trailingEvent,
      ]);
      const sub2 = new MockSubAgent({name: 'sub2'}, [sub2Event]);
      const sub2RunSpy = vi.spyOn(sub2, 'runAsync');

      const seq = new SequentialAgent({
        name: 'resumableSeq',
        subAgents: [sub1, sub2],
      });
      const ctx = new InvocationContext({
        invocationId: 'inv-seq-pause',
        agent: seq,
        session: createSession({id: 'sess-seq-pause', appName: 'seq-app'}),
        pluginManager: new PluginManager(),
        resumabilityConfig: createResumabilityConfig({isResumable: true}),
      });

      const events: Event[] = [];
      for await (const event of seq.runAsync(ctx)) {
        events.push(event);
      }

      expect(events).toHaveLength(3);
      expect(events.map((e) => e.author)).toEqual([
        'resumableSeq',
        'sub1',
        'sub1',
      ]);
      expect(events[0]?.actions.agentState).toEqual({currentSubAgent: 'sub1'});
      expect(events[0]?.actions.endOfAgent).toBeUndefined();
      expect(events.some((e) => e.actions.endOfAgent)).toBe(false);
      expect(ctx.agentStates['resumableSeq']).toEqual({
        currentSubAgent: 'sub1',
      });
      expect(sub2RunSpy).not.toHaveBeenCalled();
    });

    it.each([true, false])(
      'runs sub-agents sequentially with checkpoints=%s',
      async (resumable) => {
        const sub1 = new MockSubAgent({name: 'step1'}, [
          createEvent({
            author: 'step1',
            content: {role: 'model', parts: [{text: 'one'}]},
          }),
        ]);
        const sub2 = new MockSubAgent({name: 'step2'}, [
          createEvent({
            author: 'step2',
            content: {role: 'model', parts: [{text: 'two'}]},
          }),
        ]);
        const seq = new SequentialAgent({
          name: 'seqCheckpoints',
          subAgents: [sub1, sub2],
        });
        const ctx = new InvocationContext({
          invocationId: 'inv-seq-ckpt',
          agent: seq,
          session: createSession({id: 'sess-seq-ckpt', appName: 'seq-app'}),
          pluginManager: new PluginManager(),
          resumabilityConfig: createResumabilityConfig({
            isResumable: resumable,
          }),
        });

        const events: Event[] = [];
        for await (const event of seq.runAsync(ctx)) {
          events.push(event);
        }

        if (resumable) {
          expect(events).toHaveLength(5);
          expect(events[0]?.author).toBe('seqCheckpoints');
          expect(events[0]?.actions.agentState).toEqual({
            currentSubAgent: 'step1',
          });
          expect(events[0]?.actions.endOfAgent).toBeUndefined();
          expect(events[1]?.author).toBe('step1');
          expect(events[2]?.author).toBe('seqCheckpoints');
          expect(events[2]?.actions.agentState).toEqual({
            currentSubAgent: 'step2',
          });
          expect(events[2]?.actions.endOfAgent).toBeUndefined();
          expect(events[3]?.author).toBe('step2');
          expect(events[4]?.author).toBe('seqCheckpoints');
          expect(events[4]?.actions.endOfAgent).toBe(true);
        } else {
          expect(events.map((e) => e.author)).toEqual(['step1', 'step2']);
        }
      },
    );

    it('resumes from saved currentSubAgent, preserves child state, and finishes with endOfAgent', async () => {
      const sub1 = new MockSubAgent({name: 'step1'}, [
        createEvent({
          author: 'step1',
          content: {role: 'model', parts: [{text: 'one'}]},
        }),
      ]);
      class StateInspectingSubAgent extends BaseAgent {
        seenOwnState: unknown;

        protected async *runAsyncImpl(
          context: InvocationContext,
        ): AsyncGenerator<Event, void, void> {
          this.seenOwnState = context.agentStates[this.name];
          yield createEvent({
            invocationId: context.invocationId,
            author: this.name,
            branch: context.branch,
            content: {role: 'model', parts: [{text: 'resumed step2'}]},
          });
        }

        protected async *runLiveImpl(): AsyncGenerator<Event, void, void> {}
      }
      const sub2 = new StateInspectingSubAgent({name: 'step2'});
      const sub3 = new MockSubAgent({name: 'step3'}, [
        createEvent({
          author: 'step3',
          content: {role: 'model', parts: [{text: 'three'}]},
        }),
      ]);
      const sub1Spy = vi.spyOn(sub1, 'runAsync');

      const seq = new SequentialAgent({
        name: 'resumeSeq',
        subAgents: [sub1, sub2, sub3],
      });
      const ctx = new InvocationContext({
        invocationId: 'inv-seq-resume',
        agent: seq,
        session: createSession({id: 'sess-seq-resume', appName: 'seq-app'}),
        pluginManager: new PluginManager(),
        resumabilityConfig: createResumabilityConfig({isResumable: true}),
      });
      ctx.setAgentState(seq.name, {
        agentState: createSequentialAgentState({
          currentSubAgent: 'step2',
        }),
      });
      ctx.agentStates['step2'] = {preserved: 'child-value'};
      ctx.agentStates['step3'] = {stale: 'should-clear'};

      const events: Event[] = [];
      for await (const event of seq.runAsync(ctx)) {
        events.push(event);
      }

      expect(sub1Spy).not.toHaveBeenCalled();
      expect(sub2.seenOwnState).toEqual({preserved: 'child-value'});
      expect(ctx.agentStates['step3']).toBeUndefined();
      expect(events).toHaveLength(4);
      expect(events[0]?.author).toBe('step2');
      expect(events[1]?.author).toBe('resumeSeq');
      expect(events[1]?.actions.agentState).toEqual({currentSubAgent: 'step3'});
      expect(events[2]?.author).toBe('step3');
      expect(events[3]?.author).toBe('resumeSeq');
      expect(events[3]?.actions.endOfAgent).toBe(true);
    });

    it('warns and restarts from index 0 when saved currentSubAgent is missing, and finishes when currentSubAgent is empty', async () => {
      const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => {});
      try {
        const sub1 = new MockSubAgent({name: 'step1'}, [
          createEvent({
            author: 'step1',
            content: {role: 'model', parts: [{text: 'restarted'}]},
          }),
        ]);
        const sub1Spy = vi.spyOn(sub1, 'runAsync');
        const seq = new SequentialAgent({
          name: 'missingChildSeq',
          subAgents: [sub1],
        });

        const missingCtx = new InvocationContext({
          invocationId: 'inv-seq-missing',
          agent: seq,
          session: createSession({id: 'sess-seq-missing', appName: 'seq-app'}),
          pluginManager: new PluginManager(),
          resumabilityConfig: createResumabilityConfig({isResumable: true}),
        });
        missingCtx.agentStates[seq.name] = {currentSubAgent: 'removedStep'};

        const restartedEvents: Event[] = [];
        for await (const event of seq.runAsync(missingCtx)) {
          restartedEvents.push(event);
        }

        expect(warnSpy).toHaveBeenCalledWith(
          expect.stringContaining('Sub-agent removedStep was removed'),
        );
        expect(sub1Spy).toHaveBeenCalledTimes(1);
        expect(restartedEvents.map((e) => e.author)).toEqual([
          'step1',
          'missingChildSeq',
        ]);
        expect(restartedEvents[1]?.actions.endOfAgent).toBe(true);

        const finishedCtx = new InvocationContext({
          invocationId: 'inv-seq-empty-current',
          agent: seq,
          session: createSession({
            id: 'sess-seq-empty-current',
            appName: 'seq-app',
          }),
          pluginManager: new PluginManager(),
          resumabilityConfig: createResumabilityConfig({isResumable: true}),
        });
        finishedCtx.setAgentState(seq.name, {
          agentState: createSequentialAgentState({
            currentSubAgent: '',
          }),
        });

        const emptyEvents: Event[] = [];
        for await (const event of seq.runAsync(finishedCtx)) {
          emptyEvents.push(event);
        }
        expect(emptyEvents).toHaveLength(1);
        expect(emptyEvents[0]?.author).toBe('missingChildSeq');
        expect(emptyEvents[0]?.actions.endOfAgent).toBe(true);
        expect(sub1Spy).toHaveBeenCalledTimes(1);
      } finally {
        warnSpy.mockRestore();
      }
    });

    it('stays paused without advancing when a resumed child LlmAgent or ParallelAgent yields zero events', async () => {
      class SingleTextLlm extends BaseLlm {
        constructor(private readonly replyText: string) {
          super({model: 'single-text-llm'});
        }

        override async *generateContentAsync(): AsyncGenerator<
          LlmResponse,
          void,
          void
        > {
          yield {
            content: {role: 'model', parts: [{text: this.replyText}]},
          };
        }

        override async connect(): Promise<BaseLlmConnection> {
          throw new Error('Live connection is not supported.');
        }
      }

      // Case 1: Active child LlmAgent silently pauses on a pending-response LRO.
      const step1 = new LlmAgent({
        name: 'step1',
        model: new SingleTextLlm('step1 finished'),
      });
      const step2 = new MockSubAgent({name: 'step2'}, [
        createEvent({
          author: 'step2',
          content: {role: 'model', parts: [{text: 'step2 finished'}]},
        }),
      ]);
      const step2Spy = vi.spyOn(step2, 'runAsync');
      const seqWithLlm = new SequentialAgent({
        name: 'seqSilentLlm',
        subAgents: [step1, step2],
      });
      const llmSession = createSession({
        id: 'sess-seq-silent-llm',
        appName: 'seq-app',
        events: [
          createEvent({
            invocationId: 'inv-seq-silent-llm',
            author: 'step1',
            content: {
              role: 'model',
              parts: [
                {functionCall: {id: 'lro-step1', name: 'asyncJob', args: {}}},
              ],
            },
            longRunningToolIds: ['lro-step1'],
          }),
          createEvent({
            invocationId: 'inv-seq-silent-llm',
            author: 'step1',
            content: {
              role: 'user',
              parts: [
                {
                  functionResponse: {
                    id: 'lro-step1',
                    name: 'asyncJob',
                    response: {status: 'pending'},
                  },
                },
              ],
            },
          }),
        ],
      });
      const llmCtx = new InvocationContext({
        invocationId: 'inv-seq-silent-llm',
        agent: seqWithLlm,
        session: llmSession,
        pluginManager: new PluginManager(),
        resumabilityConfig: createResumabilityConfig({isResumable: true}),
      });
      llmCtx.setAgentState(seqWithLlm.name, {
        agentState: createSequentialAgentState({currentSubAgent: 'step1'}),
      });
      llmCtx.agentStates[step1.name] = createBaseAgentState();

      const pausedLlmEvents: Event[] = [];
      for await (const event of seqWithLlm.runAsync(llmCtx)) {
        llmSession.events.push(event);
        pausedLlmEvents.push(event);
      }

      expect(pausedLlmEvents).toEqual([]);
      expect(step2Spy).not.toHaveBeenCalled();
      expect(llmCtx.agentStates[seqWithLlm.name]).toEqual({
        currentSubAgent: 'step1',
      });
      expect(llmCtx.endOfAgents[seqWithLlm.name]).toBeFalsy();

      llmSession.events.push(
        createEvent({
          invocationId: 'inv-seq-silent-llm',
          author: 'user',
          content: {
            role: 'user',
            parts: [
              {
                functionResponse: {
                  id: 'lro-step1',
                  name: 'asyncJob',
                  response: {status: 'done'},
                },
              },
            ],
          },
        }),
      );

      const resumedLlmEvents: Event[] = [];
      for await (const event of seqWithLlm.runAsync(llmCtx)) {
        llmSession.events.push(event);
        resumedLlmEvents.push(event);
      }

      expect(step2Spy).toHaveBeenCalledTimes(1);
      expect(resumedLlmEvents.map((e) => e.author)).toEqual([
        'step1',
        'step1',
        'seqSilentLlm',
        'step2',
        'seqSilentLlm',
      ]);
      expect(resumedLlmEvents.at(-1)?.actions.endOfAgent).toBe(true);

      // Case 2: Active child ParallelAgent silently pauses on a descendant branch.
      const workerA = new LlmAgent({
        name: 'workerA',
        model: new SingleTextLlm('workerA finished'),
      });
      const workerB = new LlmAgent({
        name: 'workerB',
        model: new SingleTextLlm('workerB unused'),
      });
      const parStage = new ParallelAgent({
        name: 'parStage',
        subAgents: [workerA, workerB],
      });
      const afterPar = new MockSubAgent({name: 'afterPar'}, [
        createEvent({
          author: 'afterPar',
          content: {role: 'model', parts: [{text: 'after parallel'}]},
        }),
      ]);
      const afterParSpy = vi.spyOn(afterPar, 'runAsync');
      const seqWithPar = new SequentialAgent({
        name: 'seqSilentPar',
        subAgents: [parStage, afterPar],
      });
      const parSession = createSession({
        id: 'sess-seq-silent-par',
        appName: 'seq-app',
        events: [
          createEvent({
            invocationId: 'inv-seq-silent-par',
            author: 'workerA',
            branch: 'parStage.workerA',
            content: {
              role: 'model',
              parts: [
                {functionCall: {id: 'lro-par-1', name: 'asyncJob', args: {}}},
              ],
            },
            longRunningToolIds: ['lro-par-1'],
          }),
          createEvent({
            invocationId: 'inv-seq-silent-par',
            author: 'workerB',
            branch: 'parStage.workerB',
            actions: createEventActions({endOfAgent: true}),
          }),
        ],
      });
      const parCtx = new InvocationContext({
        invocationId: 'inv-seq-silent-par',
        agent: seqWithPar,
        session: parSession,
        pluginManager: new PluginManager(),
        resumabilityConfig: createResumabilityConfig({isResumable: true}),
      });
      parCtx.setAgentState(seqWithPar.name, {
        agentState: createSequentialAgentState({currentSubAgent: 'parStage'}),
      });
      parCtx.agentStates[parStage.name] = createBaseAgentState();
      parCtx.agentStates[workerA.name] = createBaseAgentState();
      parCtx.endOfAgents[workerB.name] = true;

      const pausedParEvents: Event[] = [];
      for await (const event of seqWithPar.runAsync(parCtx)) {
        parSession.events.push(event);
        pausedParEvents.push(event);
      }

      expect(pausedParEvents).toEqual([]);
      expect(afterParSpy).not.toHaveBeenCalled();
      expect(parCtx.endOfAgents[seqWithPar.name]).toBeFalsy();

      parSession.events.push(
        createEvent({
          invocationId: 'inv-seq-silent-par',
          author: 'user',
          content: {
            role: 'user',
            parts: [
              {
                functionResponse: {
                  id: 'lro-par-1',
                  name: 'asyncJob',
                  response: {status: 'done'},
                },
              },
            ],
          },
        }),
      );

      const resumedParEvents: Event[] = [];
      for await (const event of seqWithPar.runAsync(parCtx)) {
        parSession.events.push(event);
        resumedParEvents.push(event);
      }

      expect(afterParSpy).toHaveBeenCalledTimes(1);
      expect(resumedParEvents.map((e) => e.author)).toEqual([
        'workerA',
        'workerA',
        'parStage',
        'seqSilentPar',
        'afterPar',
        'seqSilentPar',
      ]);
      expect(resumedParEvents.at(-1)?.actions.endOfAgent).toBe(true);
    });
  });
});
