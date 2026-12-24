/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  BaseAgent,
  BaseAgentConfig,
  BaseLlm,
  BaseLlmConnection,
  createEvent,
  createEventActions,
  createLoopAgentState,
  createResumabilityConfig,
  createSession,
  Event,
  InMemoryRunner,
  InvocationContext,
  isLoopAgent,
  LlmAgent,
  LlmResponse,
  logger,
  LoopAgent,
  type LoopAgentState,
  ParallelAgent,
  PluginManager,
  Session,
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
      await new Promise((resolve) => setTimeout(resolve, 0));

      // Ensure the event has the correct invocationId and branch from context
      yield {
        ...event,
        invocationId: context.invocationId,
        branch: context.branch,
      };
    }
  }

  protected async *runLiveImpl(
    context: InvocationContext,
  ): AsyncGenerator<Event, void, void> {
    yield* this.runAsyncImpl(context);
  }
}

describe('LoopAgent', () => {
  it('should be identified as LoopAgent', () => {
    const agent = new LoopAgent({name: 'loop'});
    expect(isLoopAgent(agent)).toBe(true);
  });

  it('should loop through sub-agents and yield events', async () => {
    const event1 = createEvent({
      author: 'sub1',
      content: {role: 'model', parts: [{text: 'hello'}]},
    });
    const event2 = createEvent({
      author: 'sub2',
      content: {role: 'model', parts: [{text: 'world'}]},
    });

    const sub1 = new MockSubAgent({name: 'sub1'}, [event1]);
    const sub2 = new MockSubAgent({name: 'sub2'}, [event2]);

    const loopAgent = new LoopAgent({
      name: 'loop',
      subAgents: [sub1, sub2],
      maxIterations: 1,
    });

    const parentContext = new InvocationContext({
      invocationId: 'test-invocation',
      agent: loopAgent,
      session: {
        id: 'test-session',
        appName: 'test-app',
        userId: 'test-user',
        state: {},
        events: [],
        lastUpdateTime: Date.now(),
      } as unknown as Session,
      pluginManager: new PluginManager(),
    });

    const yieldedEvents: Event[] = [];
    for await (const event of loopAgent.runAsync(parentContext)) {
      yieldedEvents.push(event);
    }

    expect(yieldedEvents.length).toBe(2);
    expect(yieldedEvents[0].author).toBe('sub1');
    expect(yieldedEvents[1].author).toBe('sub2');
  });

  it('should stop after maxIterations', async () => {
    const event = createEvent({
      author: 'sub',
      content: {role: 'model', parts: [{text: 'hello'}]},
    });

    const sub = new MockSubAgent({name: 'sub'}, [event]);

    const loopAgent = new LoopAgent({
      name: 'loop',
      subAgents: [sub],
      maxIterations: 2,
    });

    const parentContext = new InvocationContext({
      invocationId: 'test-invocation',
      agent: loopAgent,
      session: {
        id: 'test-session',
        appName: 'test-app',
        userId: 'test-user',
        state: {},
        events: [],
        lastUpdateTime: Date.now(),
      } as unknown as Session,
      pluginManager: new PluginManager(),
    });

    const yieldedEvents: Event[] = [];
    for await (const event of loopAgent.runAsync(parentContext)) {
      yieldedEvents.push(event);
    }

    expect(yieldedEvents.length).toBe(2);
  });

  it('should stop on escalation', async () => {
    const event1 = createEvent({
      author: 'sub1',
      content: {role: 'model', parts: [{text: 'hello'}]},
    });
    const event2 = createEvent({
      author: 'sub2',
      content: {role: 'model', parts: [{text: 'world'}]},
      actions: createEventActions({escalate: true}),
    });
    const event3 = createEvent({
      author: 'sub1',
      content: {role: 'model', parts: [{text: 'should not reach'}]},
    });

    const sub1 = new MockSubAgent({name: 'sub1'}, [event1, event3]);
    const sub2 = new MockSubAgent({name: 'sub2'}, [event2]);

    const loopAgent = new LoopAgent({
      name: 'loop',
      subAgents: [sub1, sub2],
      maxIterations: 5,
    });

    const parentContext = new InvocationContext({
      invocationId: 'test-invocation',
      agent: loopAgent,
      session: {
        id: 'test-session',
        appName: 'test-app',
        userId: 'test-user',
        state: {},
        events: [],
        lastUpdateTime: Date.now(),
      } as unknown as Session,
      pluginManager: new PluginManager(),
    });

    const yieldedEvents: Event[] = [];
    for await (const event of loopAgent.runAsync(parentContext)) {
      yieldedEvents.push(event);
    }

    expect(yieldedEvents.length).toBe(3);
    expect(yieldedEvents[2].actions?.escalate).toBe(true);
  });

  it('finishes current sub-agent events after escalation and skips subsequent sub-agents', async () => {
    const sub1Event = createEvent({
      author: 'sub1',
      content: {role: 'model', parts: [{text: 'Hello, async sub1!'}]},
    });
    const escalatingEvent = createEvent({
      author: 'sub2',
      content: {role: 'model', parts: [{text: 'Hello, async sub2!'}]},
      actions: createEventActions({escalate: true}),
    });
    const postEscalationEvent = createEvent({
      author: 'sub2',
      content: {
        role: 'model',
        parts: [{text: 'I have done my job after escalation!!'}],
      },
    });
    const ignoredEvent = createEvent({
      author: 'sub3',
      content: {role: 'model', parts: [{text: 'Hello, async sub3!'}]},
    });

    const sub1 = new MockSubAgent({name: 'sub1'}, [sub1Event]);
    const sub2 = new MockSubAgent({name: 'sub2'}, [
      escalatingEvent,
      postEscalationEvent,
    ]);
    const sub3 = new MockSubAgent({name: 'sub3'}, [ignoredEvent]);
    const sub1RunAsyncSpy = vi.spyOn(sub1, 'runAsync');
    const sub2RunAsyncSpy = vi.spyOn(sub2, 'runAsync');
    const sub3RunAsyncSpy = vi.spyOn(sub3, 'runAsync');

    const loopAgent = new LoopAgent({
      name: 'loop',
      subAgents: [sub1, sub2, sub3],
    });

    const parentContext = new InvocationContext({
      invocationId: 'test-invocation',
      agent: loopAgent,
      session: createSession({
        id: 'test-session',
        appName: 'test-app',
        userId: 'test-user',
      }),
      pluginManager: new PluginManager(),
    });

    const yieldedEvents: Event[] = [];
    for await (const event of loopAgent.runAsync(parentContext)) {
      yieldedEvents.push(event);
    }

    expect(yieldedEvents).toHaveLength(3);
    expect(yieldedEvents).toMatchObject([
      {
        author: 'sub1',
        content: {role: 'model', parts: [{text: 'Hello, async sub1!'}]},
      },
      {
        author: 'sub2',
        content: {role: 'model', parts: [{text: 'Hello, async sub2!'}]},
        actions: {escalate: true},
      },
      {
        author: 'sub2',
        content: {
          role: 'model',
          parts: [{text: 'I have done my job after escalation!!'}],
        },
      },
    ]);
    expect(sub1RunAsyncSpy).toHaveBeenCalledTimes(1);
    expect(sub2RunAsyncSpy).toHaveBeenCalledTimes(1);
    expect(sub3RunAsyncSpy).not.toHaveBeenCalled();
  });

  it('should stop on abort signal', async () => {
    const event = createEvent({
      author: 'sub',
      content: {role: 'model', parts: [{text: 'hello'}]},
    });

    const sub = new MockSubAgent({name: 'sub'}, [event]);

    const loopAgent = new LoopAgent({
      name: 'loop',
      subAgents: [sub],
      maxIterations: 5,
    });

    const controller = new AbortController();

    const parentContext = new InvocationContext({
      invocationId: 'test-invocation',
      agent: loopAgent,
      session: {
        id: 'test-session',
        appName: 'test-app',
        userId: 'test-user',
        state: {},
        events: [],
        lastUpdateTime: Date.now(),
      } as unknown as Session,
      pluginManager: new PluginManager(),
      abortSignal: controller.signal,
    });

    controller.abort();

    const yieldedEvents: Event[] = [];
    for await (const event of loopAgent.runAsync(parentContext)) {
      yieldedEvents.push(event);
    }

    expect(yieldedEvents.length).toBe(0);
  });

  it('should loop through sub-agents and yield events in live mode', async () => {
    const event1 = createEvent({
      author: 'sub1',
      content: {role: 'model', parts: [{text: 'hello'}]},
    });
    const event2 = createEvent({
      author: 'sub2',
      content: {role: 'model', parts: [{text: 'world'}]},
    });

    const sub1 = new MockSubAgent({name: 'sub1'}, [event1]);
    const sub2 = new MockSubAgent({name: 'sub2'}, [event2]);

    const loopAgent = new LoopAgent({
      name: 'loop',
      subAgents: [sub1, sub2],
      maxIterations: 1,
    });

    const parentContext = new InvocationContext({
      invocationId: 'test-invocation',
      agent: loopAgent,
      session: {
        id: 'test-session',
        appName: 'test-app',
        userId: 'test-user',
        state: {},
        events: [],
        lastUpdateTime: Date.now(),
      } as unknown as Session,
      pluginManager: new PluginManager(),
    });

    const yieldedEvents: Event[] = [];
    for await (const event of loopAgent.runLive(parentContext)) {
      yieldedEvents.push(event);
    }

    expect(yieldedEvents.length).toBe(2);
    expect(yieldedEvents[0].author).toBe('sub1');
    expect(yieldedEvents[1].author).toBe('sub2');
  });

  it('should stop after maxIterations in live mode', async () => {
    const event = createEvent({
      author: 'sub',
      content: {role: 'model', parts: [{text: 'hello'}]},
    });

    const sub = new MockSubAgent({name: 'sub'}, [event]);

    const loopAgent = new LoopAgent({
      name: 'loop',
      subAgents: [sub],
      maxIterations: 2,
    });

    const parentContext = new InvocationContext({
      invocationId: 'test-invocation',
      agent: loopAgent,
      session: {
        id: 'test-session',
        appName: 'test-app',
        userId: 'test-user',
        state: {},
        events: [],
        lastUpdateTime: Date.now(),
      } as unknown as Session,
      pluginManager: new PluginManager(),
    });

    const yieldedEvents: Event[] = [];
    for await (const event of loopAgent.runLive(parentContext)) {
      yieldedEvents.push(event);
    }

    expect(yieldedEvents.length).toBe(2);
  });

  it('should stop on escalation in live mode', async () => {
    const event1 = createEvent({
      author: 'sub1',
      content: {role: 'model', parts: [{text: 'hello'}]},
    });
    const event2 = createEvent({
      author: 'sub2',
      content: {role: 'model', parts: [{text: 'world'}]},
      actions: createEventActions({escalate: true}),
    });
    const event3 = createEvent({
      author: 'sub1',
      content: {role: 'model', parts: [{text: 'should not reach'}]},
    });

    const sub1 = new MockSubAgent({name: 'sub1'}, [event1, event3]);
    const sub2 = new MockSubAgent({name: 'sub2'}, [event2]);

    const loopAgent = new LoopAgent({
      name: 'loop',
      subAgents: [sub1, sub2],
      maxIterations: 5,
    });

    const parentContext = new InvocationContext({
      invocationId: 'test-invocation',
      agent: loopAgent,
      session: {
        id: 'test-session',
        appName: 'test-app',
        userId: 'test-user',
        state: {},
        events: [],
        lastUpdateTime: Date.now(),
      } as unknown as Session,
      pluginManager: new PluginManager(),
    });

    const yieldedEvents: Event[] = [];
    for await (const event of loopAgent.runLive(parentContext)) {
      yieldedEvents.push(event);
    }

    expect(yieldedEvents.length).toBe(3);
    expect(yieldedEvents[2].actions?.escalate).toBe(true);
  });

  it('should stop on abort signal in live mode', async () => {
    const event = createEvent({
      author: 'sub',
      content: {role: 'model', parts: [{text: 'hello'}]},
    });

    const sub = new MockSubAgent({name: 'sub'}, [event]);

    const loopAgent = new LoopAgent({
      name: 'loop',
      subAgents: [sub],
      maxIterations: 5,
    });

    const controller = new AbortController();

    const parentContext = new InvocationContext({
      invocationId: 'test-invocation',
      agent: loopAgent,
      session: {
        id: 'test-session',
        appName: 'test-app',
        userId: 'test-user',
        state: {},
        events: [],
        lastUpdateTime: Date.now(),
      } as unknown as Session,
      pluginManager: new PluginManager(),
      abortSignal: controller.signal,
    });

    controller.abort();

    const yieldedEvents: Event[] = [];
    for await (const event of loopAgent.runLive(parentContext)) {
      yieldedEvents.push(event);
    }

    expect(yieldedEvents.length).toBe(0);
  });
});

describe('LoopAgent stream cleanup and abort handling', () => {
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
    'calls return(undefined) on sub-agent generator when next() rejects in %s',
    async (mode) => {
      const returnSpy = vi.fn(
        async (): Promise<IteratorResult<Event, void>> => ({
          value: undefined,
          done: true,
        }),
      );
      const customGenerator: AsyncGenerator<Event, void, void> = {
        next: async () => {
          throw new Error('sub-agent next failed');
        },
        return: returnSpy,
        throw: async (error: unknown) => {
          throw error;
        },
        [Symbol.asyncIterator]() {
          return this;
        },
      };

      const rejectingSub = new (class extends BaseAgent {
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
      })({name: 'rejectingSub'});

      const loopAgent = new LoopAgent({
        name: 'loopCleanup',
        subAgents: [rejectingSub],
        maxIterations: 2,
      });
      const ctx = new InvocationContext({
        invocationId: 'inv-loop-rej',
        agent: loopAgent,
        session: createSession({id: 'sess-loop-rej', appName: 'test-app'}),
        pluginManager: new PluginManager(),
      });

      await expect(
        (async () => {
          for await (const _ of loopAgent[mode](ctx)) {
            // Unreachable because next() rejects.
          }
        })(),
      ).rejects.toThrow('sub-agent next failed');

      expect(returnSpy).toHaveBeenCalledTimes(1);
      expect(returnSpy).toHaveBeenCalledWith(undefined);
    },
  );

  it.each(['runAsync', 'runLive'] as const)(
    'runs sub-agent finally cleanup on early break in %s',
    async (mode) => {
      let finalized = false;

      const sub = new (class extends BaseAgent {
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

      const loopAgent = new LoopAgent({
        name: 'loopEarlyBreak',
        subAgents: [sub],
        maxIterations: 3,
      });
      const ctx = new InvocationContext({
        invocationId: 'inv-loop-break',
        agent: loopAgent,
        session: createSession({id: 'sess-loop-break', appName: 'test-app'}),
        pluginManager: new PluginManager(),
      });

      const collected: Event[] = [];
      for await (const event of loopAgent[mode](ctx)) {
        collected.push(event);
        break;
      }

      expect(collected).toHaveLength(1);
      expect(finalized).toBe(true);
    },
  );

  it.each(['runAsync', 'runLive'] as const)(
    'exits immediately on mid-run abort without calling subsequent sub-agents in %s',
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

      const loopAgent = new LoopAgent({
        name: 'loopMultiAbort',
        subAgents: [sub1, sub2],
        maxIterations: 3,
      });
      const ctx = new InvocationContext({
        invocationId: 'inv-loop-multi-abort',
        agent: loopAgent,
        session: createSession({
          id: 'sess-loop-multi-abort',
          appName: 'test-app',
        }),
        pluginManager: new PluginManager(),
        abortSignal: controller.signal,
      });

      const events: Event[] = [];
      for await (const event of loopAgent[mode](ctx)) {
        events.push(event);
      }

      expect(events).toHaveLength(0);
      expect(sub2BeforeSpy).not.toHaveBeenCalled();
      expect(sub2RunSpy).not.toHaveBeenCalled();
      expect(exporter.getFinishedSpans().map((span) => span.name)).toEqual([
        'invoke_agent sub1',
        'invoke_agent loopMultiAbort',
      ]);
    },
  );

  it.each(['runAsync', 'runLive'] as const)(
    'exits after one iteration when single sub-agent aborts with default maxIterations in %s',
    async (mode) => {
      const controller = new AbortController();
      let entries = 0;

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
      })({name: 'singleSub'});
      const originalSubRun = sub1[mode].bind(sub1);
      vi.spyOn(sub1, mode).mockImplementation((callCtx) => {
        entries++;
        if (entries > 1) {
          throw new Error('LoopAgent spun past aborted iteration');
        }
        return originalSubRun(callCtx);
      });

      const loopAgent = new LoopAgent({
        name: 'loopSingleAbort',
        subAgents: [sub1],
      });
      const ctx = new InvocationContext({
        invocationId: 'inv-loop-single-abort',
        agent: loopAgent,
        session: createSession({
          id: 'sess-loop-single-abort',
          appName: 'test-app',
        }),
        pluginManager: new PluginManager(),
        abortSignal: controller.signal,
      });

      const events: Event[] = [];
      for await (const event of loopAgent[mode](ctx)) {
        events.push(event);
      }

      expect(events).toHaveLength(0);
      expect(entries).toBe(1);
    },
  );

  it.each(['runAsync', 'runLive'] as const)(
    'returns immediately with zero events when subAgents is empty and maxIterations is default in %s',
    async (mode) => {
      const loopAgent = new LoopAgent({
        name: 'emptyLoop',
        subAgents: [],
      });
      const ctx = new InvocationContext({
        invocationId: 'inv-loop-empty',
        agent: loopAgent,
        session: createSession({id: 'sess-loop-empty', appName: 'test-app'}),
        pluginManager: new PluginManager(),
      });

      const events: Event[] = [];
      for await (const event of loopAgent[mode](ctx)) {
        events.push(event);
      }

      expect(events).toHaveLength(0);
    },
  );

  it('creates LoopAgentState with defaults and overrides', () => {
    const defaultState: LoopAgentState = createLoopAgentState();
    expect(defaultState).toEqual({currentSubAgent: '', timesLooped: 0});
    expect(
      createLoopAgentState({currentSubAgent: 'stepA', timesLooped: 2}),
    ).toEqual({currentSubAgent: 'stepA', timesLooped: 2});
  });

  it('pauses after finishing the active sub-agent on an unresolved long-running call without running later sub-agents or iterations', async () => {
    const pauseEvent = createEvent({
      author: 'sub1',
      content: {
        role: 'model',
        parts: [{functionCall: {id: 'fc-loop-1', name: 'waitTool', args: {}}}],
      },
      longRunningToolIds: ['fc-loop-1'],
    });
    const trailingEvent = createEvent({
      author: 'sub1',
      content: {role: 'model', parts: [{text: 'sub1 step complete'}]},
    });
    const sub2Event = createEvent({
      author: 'sub2',
      content: {role: 'model', parts: [{text: 'sub2 should not run'}]},
    });

    const sub1 = new MockSubAgent({name: 'sub1'}, [pauseEvent, trailingEvent]);
    const sub2 = new MockSubAgent({name: 'sub2'}, [sub2Event]);
    const sub1Spy = vi.spyOn(sub1, 'runAsync');
    const sub2Spy = vi.spyOn(sub2, 'runAsync');

    const loopAgent = new LoopAgent({
      name: 'resumableLoop',
      subAgents: [sub1, sub2],
      maxIterations: 3,
    });
    const ctx = new InvocationContext({
      invocationId: 'inv-loop-pause',
      agent: loopAgent,
      session: createSession({id: 'sess-loop-pause', appName: 'loop-app'}),
      pluginManager: new PluginManager(),
      resumabilityConfig: createResumabilityConfig({isResumable: true}),
    });

    const events: Event[] = [];
    for await (const event of loopAgent.runAsync(ctx)) {
      events.push(event);
    }

    expect(events).toHaveLength(3);
    expect(events.map((e) => e.author)).toEqual([
      'resumableLoop',
      'sub1',
      'sub1',
    ]);
    expect(events[0]?.actions.agentState).toEqual({
      currentSubAgent: 'sub1',
      timesLooped: 0,
    });
    expect(events[0]?.actions.endOfAgent).toBeUndefined();
    expect(events.some((e) => e.actions.endOfAgent)).toBe(false);
    expect(sub1Spy).toHaveBeenCalledTimes(1);
    expect(sub2Spy).not.toHaveBeenCalled();
  });

  it.each([true, false])(
    'runs loop iterations with checkpoints=%s',
    async (resumable) => {
      const sub1 = new MockSubAgent({name: 'loopStep'}, [
        createEvent({
          author: 'loopStep',
          content: {role: 'model', parts: [{text: 'tick'}]},
        }),
      ]);
      const loopAgent = new LoopAgent({
        name: 'resumableLoopRun',
        maxIterations: 2,
        subAgents: [sub1],
      });
      const ctx = new InvocationContext({
        invocationId: 'inv-loop-run',
        agent: loopAgent,
        session: createSession({id: 'sess-loop-run', appName: 'loop-app'}),
        pluginManager: new PluginManager(),
        resumabilityConfig: createResumabilityConfig({isResumable: resumable}),
      });

      const events: Event[] = [];
      for await (const event of loopAgent.runAsync(ctx)) {
        events.push(event);
      }

      if (resumable) {
        expect(events).toHaveLength(5);
        expect(events[0]?.author).toBe('resumableLoopRun');
        expect(events[0]?.actions.agentState).toEqual({
          currentSubAgent: 'loopStep',
          timesLooped: 0,
        });
        expect(events[1]?.author).toBe('loopStep');
        expect(events[2]?.author).toBe('resumableLoopRun');
        expect(events[2]?.actions.agentState).toEqual({
          currentSubAgent: 'loopStep',
          timesLooped: 1,
        });
        expect(events[3]?.author).toBe('loopStep');
        expect(events[4]?.author).toBe('resumableLoopRun');
        expect(events[4]?.actions.endOfAgent).toBe(true);
      } else {
        expect(events.map((e) => e.author)).toEqual(['loopStep', 'loopStep']);
      }
    },
  );

  it('resumes at saved currentSubAgent and timesLooped and skips earlier sub-agents', async () => {
    const sub1 = new MockSubAgent({name: 'sub1'}, [
      createEvent({
        author: 'sub1',
        content: {role: 'model', parts: [{text: 'one'}]},
      }),
    ]);
    const sub2 = new MockSubAgent({name: 'sub2'}, [
      createEvent({
        author: 'sub2',
        content: {role: 'model', parts: [{text: 'two'}]},
      }),
    ]);
    const sub1Spy = vi.spyOn(sub1, 'runAsync');

    const loopAgent = new LoopAgent({
      name: 'resumeLoop',
      maxIterations: 2,
      subAgents: [sub1, sub2],
    });
    const ctx = new InvocationContext({
      invocationId: 'inv-loop-resume',
      agent: loopAgent,
      session: createSession({id: 'sess-loop-resume', appName: 'loop-app'}),
      pluginManager: new PluginManager(),
      resumabilityConfig: createResumabilityConfig({isResumable: true}),
    });
    ctx.setAgentState(loopAgent.name, {
      agentState: createLoopAgentState({
        currentSubAgent: 'sub2',
        timesLooped: 1,
      }),
    });

    const events: Event[] = [];
    for await (const event of loopAgent.runAsync(ctx)) {
      events.push(event);
    }

    expect(sub1Spy).not.toHaveBeenCalled();
    expect(events).toHaveLength(2);
    expect(events[0]?.author).toBe('sub2');
    expect(events[1]?.author).toBe('resumeLoop');
    expect(events[1]?.actions.endOfAgent).toBe(true);
  });

  it.each([true, false])(
    'stops on escalate with resumable=%s without running trailing agents',
    async (resumable) => {
      const sub1 = new MockSubAgent({name: 'sub1'}, [
        createEvent({
          author: 'sub1',
          content: {role: 'model', parts: [{text: 'step 1'}]},
        }),
      ]);
      const escalatingSub = new MockSubAgent({name: 'esc'}, [
        createEvent({
          author: 'esc',
          content: {role: 'model', parts: [{text: 'escalating'}]},
          actions: createEventActions({escalate: true}),
        }),
      ]);
      const ignoredSub = new MockSubAgent({name: 'ignored'}, [
        createEvent({
          author: 'ignored',
          content: {role: 'model', parts: [{text: 'never'}]},
        }),
      ]);
      const ignoredSpy = vi.spyOn(ignoredSub, 'runAsync');

      const loopAgent = new LoopAgent({
        name: 'escLoop',
        maxIterations: 3,
        subAgents: [sub1, escalatingSub, ignoredSub],
      });
      const ctx = new InvocationContext({
        invocationId: 'inv-loop-esc',
        agent: loopAgent,
        session: createSession({id: 'sess-loop-esc', appName: 'loop-app'}),
        pluginManager: new PluginManager(),
        resumabilityConfig: createResumabilityConfig({isResumable: resumable}),
      });

      const events: Event[] = [];
      for await (const event of loopAgent.runAsync(ctx)) {
        events.push(event);
      }

      expect(ignoredSpy).not.toHaveBeenCalled();
      if (resumable) {
        expect(events).toHaveLength(5);
        expect(events[0]?.actions.agentState).toEqual({
          currentSubAgent: 'sub1',
          timesLooped: 0,
        });
        expect(events[1]?.author).toBe('sub1');
        expect(events[2]?.actions.agentState).toEqual({
          currentSubAgent: 'esc',
          timesLooped: 0,
        });
        expect(events[3]?.author).toBe('esc');
        expect(events[4]?.author).toBe('escLoop');
        expect(events[4]?.actions.endOfAgent).toBe(true);
      } else {
        expect(events.map((e) => e.author)).toEqual(['sub1', 'esc']);
      }
    },
  );

  it('preserves sub-agent state on pause, resets descendant states after unpaused iterations, and omits endOfAgent when escalate and pause coincide', async () => {
    class PausingStatefulSubAgent extends BaseAgent {
      constructor(
        config: BaseAgentConfig,
        private readonly mode: 'pause' | 'escalateAndPause' | 'normal',
      ) {
        super(config);
      }

      protected async *runAsyncImpl(
        context: InvocationContext,
      ): AsyncGenerator<Event, void, void> {
        yield createEvent({
          invocationId: context.invocationId,
          author: this.name,
          branch: context.branch,
          content: {
            role: 'model',
            parts:
              this.mode === 'normal'
                ? [{text: 'done'}]
                : [
                    {
                      functionCall: {
                        id: 'fc-loop-state',
                        name: 'wait',
                        args: {},
                      },
                    },
                  ],
          },
          longRunningToolIds:
            this.mode === 'normal' ? undefined : ['fc-loop-state'],
          actions:
            this.mode === 'escalateAndPause'
              ? createEventActions({escalate: true})
              : undefined,
        });
      }

      protected async *runLiveImpl(): AsyncGenerator<Event, void, void> {}
    }

    const pausingSub = new PausingStatefulSubAgent(
      {name: 'pausingSub'},
      'pause',
    );
    const pauseLoop = new LoopAgent({
      name: 'pauseStateLoop',
      maxIterations: 2,
      subAgents: [pausingSub],
    });
    const pauseCtx = new InvocationContext({
      invocationId: 'inv-loop-preserve',
      agent: pauseLoop,
      session: createSession({id: 'sess-loop-preserve', appName: 'loop-app'}),
      pluginManager: new PluginManager(),
      resumabilityConfig: createResumabilityConfig({isResumable: true}),
    });
    pauseCtx.setAgentState(pauseLoop.name, {
      agentState: createLoopAgentState({
        currentSubAgent: 'pausingSub',
        timesLooped: 0,
      }),
    });
    pauseCtx.agentStates['pausingSub'] = {saved: 'still-here'};

    const pauseEvents: Event[] = [];
    for await (const event of pauseLoop.runAsync(pauseCtx)) {
      pauseEvents.push(event);
    }

    expect(pauseCtx.agentStates['pausingSub']).toEqual({saved: 'still-here'});
    expect(pauseEvents.some((e) => e.actions.endOfAgent)).toBe(false);

    const seenChildStates: unknown[] = [];
    class StateResetCheckingSubAgent extends BaseAgent {
      private runCount = 0;

      protected async *runAsyncImpl(
        context: InvocationContext,
      ): AsyncGenerator<Event, void, void> {
        this.runCount += 1;
        seenChildStates.push(context.agentStates[this.name]);
        if (this.runCount === 1) {
          context.agentStates[this.name] = {fromIter1: true};
        }
        yield createEvent({
          invocationId: context.invocationId,
          author: this.name,
          branch: context.branch,
          content: {role: 'model', parts: [{text: `pass ${this.runCount}`}]},
        });
      }

      protected async *runLiveImpl(): AsyncGenerator<Event, void, void> {}
    }

    const normalSub = new StateResetCheckingSubAgent({name: 'normalSub'});
    const resetLoop = new LoopAgent({
      name: 'resetChildrenLoop',
      maxIterations: 2,
      subAgents: [normalSub],
    });
    const resetCtx = new InvocationContext({
      invocationId: 'inv-loop-reset',
      agent: resetLoop,
      session: createSession({id: 'sess-loop-reset', appName: 'loop-app'}),
      pluginManager: new PluginManager(),
      resumabilityConfig: createResumabilityConfig({isResumable: true}),
    });

    for await (const _ of resetLoop.runAsync(resetCtx)) {
      // consume stream
    }
    expect(seenChildStates).toEqual([undefined, undefined]);
    expect(resetCtx.agentStates['normalSub']).toBeUndefined();

    const escPauseSub = new PausingStatefulSubAgent(
      {name: 'escPauseSub'},
      'escalateAndPause',
    );
    const escPauseLoop = new LoopAgent({
      name: 'escPauseLoop',
      maxIterations: 3,
      subAgents: [escPauseSub],
    });
    const escPauseCtx = new InvocationContext({
      invocationId: 'inv-loop-esc-pause',
      agent: escPauseLoop,
      session: createSession({id: 'sess-loop-esc-pause', appName: 'loop-app'}),
      pluginManager: new PluginManager(),
      resumabilityConfig: createResumabilityConfig({isResumable: true}),
    });
    const escPauseEvents: Event[] = [];
    for await (const event of escPauseLoop.runAsync(escPauseCtx)) {
      escPauseEvents.push(event);
    }
    expect(escPauseEvents.some((e) => e.actions.endOfAgent)).toBe(false);
  });

  it('warns when saved currentSubAgent is missing and emits endOfAgent when maxIterations is non-positive', async () => {
    const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => {});
    try {
      const sub1 = new MockSubAgent({name: 'step1'}, [
        createEvent({
          author: 'step1',
          content: {role: 'model', parts: [{text: 'ok'}]},
        }),
      ]);
      const loopMissing = new LoopAgent({
        name: 'missingLoop',
        maxIterations: 2,
        subAgents: [sub1],
      });
      const missingCtx = new InvocationContext({
        invocationId: 'inv-loop-missing',
        agent: loopMissing,
        session: createSession({id: 'sess-loop-missing', appName: 'loop-app'}),
        pluginManager: new PluginManager(),
        resumabilityConfig: createResumabilityConfig({isResumable: true}),
      });
      missingCtx.setAgentState(loopMissing.name, {
        agentState: createLoopAgentState({
          currentSubAgent: 'gone',
          timesLooped: 1,
        }),
      });

      const missingEvents: Event[] = [];
      for await (const event of loopMissing.runAsync(missingCtx)) {
        missingEvents.push(event);
      }

      expect(warnSpy).toHaveBeenCalledWith(
        expect.stringContaining('Sub-agent gone was not found'),
      );
      expect(missingEvents.map((e) => e.author)).toEqual([
        'step1',
        'missingLoop',
      ]);
      expect(missingEvents[1]?.actions.endOfAgent).toBe(true);

      const zeroSub = new MockSubAgent({name: 'zeroStep'}, [
        createEvent({
          author: 'zeroStep',
          content: {role: 'model', parts: [{text: 'never'}]},
        }),
      ]);
      const zeroSpy = vi.spyOn(zeroSub, 'runAsync');
      const zeroLoop = new LoopAgent({
        name: 'zeroLoop',
        maxIterations: 0,
        subAgents: [zeroSub],
      });
      const zeroCtx = new InvocationContext({
        invocationId: 'inv-loop-zero',
        agent: zeroLoop,
        session: createSession({id: 'sess-loop-zero', appName: 'loop-app'}),
        pluginManager: new PluginManager(),
        resumabilityConfig: createResumabilityConfig({isResumable: true}),
      });

      const zeroEvents: Event[] = [];
      for await (const event of zeroLoop.runAsync(zeroCtx)) {
        zeroEvents.push(event);
      }

      expect(zeroSpy).not.toHaveBeenCalled();
      expect(zeroEvents).toHaveLength(1);
      expect(zeroEvents[0]?.author).toBe('zeroLoop');
      expect(zeroEvents[0]?.actions.endOfAgent).toBe(true);
    } finally {
      warnSpy.mockRestore();
    }
  });

  it('clears prior-iteration ParallelAgent and child states when resuming an earlier step via populateInvocationAgentStates', async () => {
    let step1Runs = 0;
    let childWithoutEndRuns = 0;
    let childWithEndRuns = 0;

    class PausingStepAgent extends BaseAgent {
      protected override async *runAsyncImpl(
        context: InvocationContext,
      ): AsyncGenerator<Event, void, void> {
        step1Runs++;
        const hasResponse = context.session.events.some((event) =>
          event.content?.parts?.some(
            (part) => part.functionResponse?.id === 'fc-loop-par-pause',
          ),
        );
        const shouldPause = step1Runs === 2 && !hasResponse;
        yield createEvent({
          invocationId: context.invocationId,
          author: this.name,
          branch: context.branch,
          content: {
            role: 'model',
            parts: shouldPause
              ? [
                  {
                    functionCall: {
                      id: 'fc-loop-par-pause',
                      name: 'waitStep',
                      args: {},
                    },
                  },
                ]
              : [{text: `step1 pass ${step1Runs}`}],
          },
          longRunningToolIds: shouldPause ? ['fc-loop-par-pause'] : undefined,
        });
      }

      protected override async *runLiveImpl(): AsyncGenerator<
        Event,
        void,
        void
      > {}
    }

    class ChildWithoutEndOfAgent extends BaseAgent {
      protected override async *runAsyncImpl(
        context: InvocationContext,
      ): AsyncGenerator<Event, void, void> {
        childWithoutEndRuns++;
        yield createEvent({
          invocationId: context.invocationId,
          author: this.name,
          branch: context.branch,
          content: {role: 'model', parts: [{text: 'child without end'}]},
        });
      }

      protected override async *runLiveImpl(): AsyncGenerator<
        Event,
        void,
        void
      > {}
    }

    class ChildWithEndOfAgent extends BaseAgent {
      protected override async *runAsyncImpl(
        context: InvocationContext,
      ): AsyncGenerator<Event, void, void> {
        childWithEndRuns++;
        yield createEvent({
          invocationId: context.invocationId,
          author: this.name,
          branch: context.branch,
          content: {role: 'model', parts: [{text: 'child with end'}]},
        });
        if (context.isResumable) {
          context.setAgentState(this.name, {endOfAgent: true});
          yield this.createAgentStateEvent(context);
        }
      }

      protected override async *runLiveImpl(): AsyncGenerator<
        Event,
        void,
        void
      > {}
    }

    const step1 = new PausingStepAgent({name: 'step1'});
    const childWithoutEnd = new ChildWithoutEndOfAgent({
      name: 'childWithoutEnd',
    });
    const childWithEnd = new ChildWithEndOfAgent({name: 'childWithEnd'});
    const parallelStage = new ParallelAgent({
      name: 'parallelStage',
      subAgents: [childWithoutEnd, childWithEnd],
    });
    const loopAgent = new LoopAgent({
      name: 'loopWithPartialParallel',
      maxIterations: 2,
      subAgents: [step1, parallelStage],
    });

    const session = createSession({
      id: 'sess-loop-par-stale-resume',
      appName: 'loop-app',
    });
    const resumabilityConfig = createResumabilityConfig({isResumable: true});
    const firstCtx = new InvocationContext({
      invocationId: 'inv-loop-par-stale',
      agent: loopAgent,
      session,
      pluginManager: new PluginManager(),
      resumabilityConfig,
    });

    for await (const event of loopAgent.runAsync(firstCtx)) {
      session.events.push(event);
    }

    expect(childWithoutEndRuns).toBe(1);
    expect(childWithEndRuns).toBe(1);
    expect(
      session.events.some(
        (event) =>
          event.author === 'parallelStage' && event.actions.endOfAgent === true,
      ),
    ).toBe(false);

    session.events.push(
      createEvent({
        invocationId: 'inv-loop-par-stale',
        author: 'user',
        content: {
          role: 'user',
          parts: [
            {
              functionResponse: {
                id: 'fc-loop-par-pause',
                name: 'waitStep',
                response: {ok: true},
              },
            },
          ],
        },
      }),
    );

    const resumeCtx = new InvocationContext({
      invocationId: 'inv-loop-par-stale',
      agent: loopAgent,
      session,
      pluginManager: new PluginManager(),
      resumabilityConfig,
    });
    resumeCtx.populateInvocationAgentStates();

    expect(resumeCtx.agentStates['parallelStage']).toEqual({});
    expect(resumeCtx.endOfAgents['childWithEnd']).toBe(true);

    const resumedEvents: Event[] = [];
    for await (const event of loopAgent.runAsync(resumeCtx)) {
      resumedEvents.push(event);
    }

    expect(childWithoutEndRuns).toBe(2);
    expect(childWithEndRuns).toBe(2);
    expect(resumedEvents.at(-1)?.author).toBe('loopWithPartialParallel');
    expect(resumedEvents.at(-1)?.actions.endOfAgent).toBe(true);
  });

  it('stays paused without advancing steps or loop iterations when a resumed child LlmAgent yields zero events', async () => {
    let llmCalls = 0;
    class CountingLlm extends BaseLlm {
      constructor() {
        super({model: 'counting-loop-llm'});
      }

      override async *generateContentAsync(): AsyncGenerator<
        LlmResponse,
        void,
        void
      > {
        llmCalls += 1;
        yield {
          content: {
            role: 'model',
            parts: [{text: `step1 pass ${llmCalls}`}],
          },
        };
      }

      override async connect(): Promise<BaseLlmConnection> {
        throw new Error('Live connection is not supported.');
      }
    }

    const step1 = new LlmAgent({
      name: 'step1',
      model: new CountingLlm(),
    });
    const step2 = new MockSubAgent({name: 'step2'}, [
      createEvent({
        author: 'step2',
        content: {role: 'model', parts: [{text: 'step2 pass'}]},
      }),
    ]);
    const step2Spy = vi.spyOn(step2, 'runAsync');
    const loopAgent = new LoopAgent({
      name: 'silentPauseLoop',
      maxIterations: 2,
      subAgents: [step1, step2],
    });
    const session = createSession({
      id: 'sess-loop-silent-pause',
      appName: 'loop-app',
      events: [
        createEvent({
          invocationId: 'inv-loop-silent-pause',
          author: 'step1',
          content: {
            role: 'model',
            parts: [
              {functionCall: {id: 'lro-loop-1', name: 'asyncJob', args: {}}},
            ],
          },
          longRunningToolIds: ['lro-loop-1'],
        }),
        createEvent({
          invocationId: 'inv-loop-silent-pause',
          author: 'step1',
          content: {
            role: 'user',
            parts: [
              {
                functionResponse: {
                  id: 'lro-loop-1',
                  name: 'asyncJob',
                  response: {status: 'pending'},
                },
              },
            ],
          },
        }),
      ],
    });
    const ctx = new InvocationContext({
      invocationId: 'inv-loop-silent-pause',
      agent: loopAgent,
      session,
      pluginManager: new PluginManager(),
      resumabilityConfig: createResumabilityConfig({isResumable: true}),
    });
    ctx.setAgentState(loopAgent.name, {
      agentState: createLoopAgentState({
        currentSubAgent: 'step1',
        timesLooped: 0,
      }),
    });
    ctx.agentStates[step1.name] = {savedStep1: true};

    const pausedEvents: Event[] = [];
    for await (const event of loopAgent.runAsync(ctx)) {
      session.events.push(event);
      pausedEvents.push(event);
    }

    expect(pausedEvents).toEqual([]);
    expect(llmCalls).toBe(0);
    expect(step2Spy).not.toHaveBeenCalled();
    expect(ctx.agentStates[loopAgent.name]).toEqual({
      currentSubAgent: 'step1',
      timesLooped: 0,
    });
    expect(ctx.agentStates[step1.name]).toEqual({savedStep1: true});
    expect(ctx.endOfAgents[loopAgent.name]).toBeFalsy();

    session.events.push(
      createEvent({
        invocationId: 'inv-loop-silent-pause',
        author: 'user',
        content: {
          role: 'user',
          parts: [
            {
              functionResponse: {
                id: 'lro-loop-1',
                name: 'asyncJob',
                response: {status: 'done'},
              },
            },
          ],
        },
      }),
    );

    const resumedEvents: Event[] = [];
    for await (const event of loopAgent.runAsync(ctx)) {
      session.events.push(event);
      resumedEvents.push(event);
    }

    expect(llmCalls).toBe(2);
    expect(step2Spy).toHaveBeenCalledTimes(2);
    expect(resumedEvents.at(-1)?.author).toBe('silentPauseLoop');
    expect(resumedEvents.at(-1)?.actions.endOfAgent).toBe(true);
  });
});

describe('LoopAgent and RunConfig.maxLlmCalls', () => {
  class CountingLlm extends BaseLlm {
    calls = 0;
    constructor() {
      super({model: 'counting-llm'});
    }
    async *generateContentAsync(): AsyncGenerator<LlmResponse, void> {
      this.calls++;
      yield {content: {role: 'model', parts: [{text: 'a better draft'}]}};
    }
    async connect(): Promise<BaseLlmConnection> {
      throw new Error('not used');
    }
  }

  async function run(
    wrap: (loop: LoopAgent) => BaseAgent,
    {maxIterations, resumable = false} = {} as {
      maxIterations?: number;
      resumable?: boolean;
    },
  ) {
    const model = new CountingLlm();
    const loop = new LoopAgent({
      name: 'refine',
      maxIterations,
      subAgents: [new LlmAgent({name: 'writer', model})],
    });
    const runner = new InMemoryRunner({
      agent: wrap(loop),
      appName: 'app',
      resumabilityConfig: createResumabilityConfig({isResumable: resumable}),
    });
    const session = await runner.sessionService.createSession({
      appName: 'app',
      userId: 'user',
    });
    const events: Event[] = [];
    for await (const event of runner.runAsync({
      userId: 'user',
      sessionId: session.id,
      newMessage: {role: 'user', parts: [{text: 'write a poem'}]},
      runConfig: {maxLlmCalls: 3},
    })) {
      events.push(event);
      // The loop has no maxIterations, so do not hang if it fails to stop.
      if (events.length >= 50) break;
    }
    return {events, calls: model.calls};
  }

  it.each([
    ['a loop without maxIterations', (loop: LoopAgent) => loop],
    [
      'a loop inside another loop',
      (loop: LoopAgent) => new LoopAgent({name: 'outer', subAgents: [loop]}),
    ],
  ])('ends %s when the limit is reached', async (_name, wrap) => {
    const {events, calls} = await run(wrap);

    expect(calls).toBe(3);
    expect(events).toHaveLength(4);
    expect(events.at(-1)?.errorMessage).toContain(
      'Max number of llm calls limit of 3 exceeded',
    );
  });

  it('ends a resumable loop with its final state event', async () => {
    const {events, calls} = await run((loop) => loop, {
      maxIterations: 5,
      resumable: true,
    });

    expect(calls).toBe(3);
    expect(events.filter((event) => event.errorMessage)).toHaveLength(1);
    expect(events.at(-1)?.author).toBe('refine');
    expect(events.at(-1)?.actions.endOfAgent).toBe(true);
  });
});
