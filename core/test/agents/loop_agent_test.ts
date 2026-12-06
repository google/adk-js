/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  BaseAgent,
  BaseAgentConfig,
  Event,
  InvocationContext,
  LoopAgent,
  PluginManager,
  Session,
  createEvent,
  createEventActions,
  createLoopAgentState,
  createResumabilityConfig,
  createSession,
  isLoopAgent,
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

  it('creates LoopAgentState with default values and pauses mid-iteration on unresolved long-running call', async () => {
    expect(createLoopAgentState()).toEqual({
      currentSubAgent: '',
      timesLooped: 0,
    });
    expect(createLoopAgentState({currentSubAgent: 'step1'})).toEqual({
      currentSubAgent: 'step1',
      timesLooped: 0,
    });
    expect(
      createLoopAgentState({currentSubAgent: 'step2', timesLooped: 3}),
    ).toEqual({
      currentSubAgent: 'step2',
      timesLooped: 3,
    });

    let secondSubRan = false;
    const sub1 = new MockSubAgent({name: 'loopSub1'}, [
      createEvent({
        author: 'loopSub1',
        longRunningToolIds: ['lro-loop-1'],
        content: {
          role: 'model',
          parts: [
            {functionCall: {id: 'lro-loop-1', name: 'waitHuman', args: {}}},
          ],
        },
      }),
    ]);
    const sub2 = new (class extends BaseAgent {
      protected override async *runAsyncImpl(
        ctx: InvocationContext,
      ): AsyncGenerator<Event, void, void> {
        secondSubRan = true;
        yield createEvent({
          invocationId: ctx.invocationId,
          author: this.name,
          content: {role: 'model', parts: [{text: 'sub2'}]},
        });
      }
      protected override async *runLiveImpl(): AsyncGenerator<
        Event,
        void,
        void
      > {
        yield* [];
      }
    })({name: 'loopSub2'});

    const loopAgent = new LoopAgent({
      name: 'resumableLoop',
      maxIterations: 3,
      subAgents: [sub1, sub2],
    });
    const ctx = new InvocationContext({
      invocationId: 'inv-loop-pause',
      agent: loopAgent,
      session: createSession({id: 'sess-loop-pause', appName: 'test-app'}),
      resumabilityConfig: createResumabilityConfig({isResumable: true}),
      pluginManager: new PluginManager(),
    });

    const events: Event[] = [];
    for await (const event of loopAgent.runAsync(ctx)) {
      events.push(event);
    }

    expect(events).toHaveLength(1);
    expect(events[0].author).toBe('loopSub1');
    expect(secondSubRan).toBe(false);
  });
});
