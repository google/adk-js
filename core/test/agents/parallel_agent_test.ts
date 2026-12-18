/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  BaseAgent,
  BaseAgentConfig,
  BasePlugin,
  Context,
  Event,
  InvocationContext,
  LoopAgent,
  ParallelAgent,
  PluginManager,
  SequentialAgent,
  createEvent,
  createEventActions,
  createResumabilityConfig,
  createSequentialAgentState,
  createSession,
  isParallelAgent,
} from '@google/adk';
import {context, trace} from '@opentelemetry/api';
import {AsyncLocalStorageContextManager} from '@opentelemetry/context-async-hooks';
import {
  BasicTracerProvider,
  InMemorySpanExporter,
  SimpleSpanProcessor,
} from '@opentelemetry/sdk-trace-base';
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';

interface Deferred<T = void> {
  readonly promise: Promise<T>;
  readonly resolve: (value: T | PromiseLike<T>) => void;
  readonly reject: (reason?: unknown) => void;
}

function createDeferred<T = void>(): Deferred<T> {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return {promise, resolve, reject};
}

function nextMacrotask(): Promise<void> {
  return new Promise((resolve) => {
    setImmediate(resolve);
  });
}

function resolveOnAbort(signal?: AbortSignal): Promise<void> {
  if (!signal || signal.aborted) {
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    signal.addEventListener('abort', () => resolve(), {once: true});
  });
}

function rejectOnAbort(signal?: AbortSignal): Promise<never> {
  if (signal?.aborted) {
    return Promise.reject(
      signal.reason ?? new DOMException('Aborted', 'AbortError'),
    );
  }
  return new Promise((_, reject) => {
    if (!signal) {
      reject(new DOMException('Missing abort signal', 'AbortError'));
      return;
    }
    signal.addEventListener(
      'abort',
      () => {
        reject(signal.reason ?? new DOMException('Aborted', 'AbortError'));
      },
      {once: true},
    );
  });
}

async function withUnhandledRejectionTracking<T>(
  fn: (unhandled: unknown[]) => Promise<T>,
): Promise<T> {
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown) => {
    unhandled.push(reason);
  };
  process.on('unhandledRejection', onUnhandled);
  try {
    return await fn(unhandled);
  } finally {
    await nextMacrotask();
    process.off('unhandledRejection', onUnhandled);
  }
}

class MockSubAgent extends BaseAgent {
  private eventsToYield: Event[];
  private delay: number;

  constructor(config: BaseAgentConfig, eventsToYield: Event[], delay = 0) {
    super(config);
    this.eventsToYield = eventsToYield;
    this.delay = delay;
  }

  protected async *runAsyncImpl(
    context: InvocationContext,
  ): AsyncGenerator<Event, void, void> {
    for (const event of this.eventsToYield) {
      await new Promise((resolve) => setTimeout(resolve, this.delay));

      yield {
        ...event,
        invocationId: context.invocationId,
        branch: context.branch,
      };
    }
  }

  protected async *runLiveImpl(
    _context: InvocationContext,
  ): AsyncGenerator<Event, void, void> {
    // Not needed for this test
  }
}

describe('ParallelAgent', () => {
  it('should be identified as ParallelAgent', () => {
    const agent = new ParallelAgent({name: 'parallel'});
    expect(isParallelAgent(agent)).toBe(true);
  });

  it('should run sub-agents in parallel and merge events', async () => {
    const event1 = createEvent({
      author: 'sub1',
      content: {role: 'model', parts: [{text: 'hello'}]},
    });
    const event2 = createEvent({
      author: 'sub2',
      content: {role: 'model', parts: [{text: 'world'}]},
    });

    // sub1 takes longer, so sub2 should yield first
    const sub1 = new MockSubAgent({name: 'sub1'}, [event1], 50);
    const sub2 = new MockSubAgent({name: 'sub2'}, [event2], 10);

    const parallelAgent = new ParallelAgent({
      name: 'parallel',
      subAgents: [sub1, sub2],
    });

    const session = createSession({
      id: 'test-session',
      appName: 'test-app',
    });

    const context = new InvocationContext({
      invocationId: 'test-invocation',
      agent: parallelAgent,
      session,
      pluginManager: new PluginManager(),
    });

    const yieldedEvents: Event[] = [];
    for await (const event of parallelAgent.runAsync(context)) {
      yieldedEvents.push(event);
    }

    expect(yieldedEvents.length).toBe(2);
    // sub2 should be first because it has a shorter delay
    expect(yieldedEvents[0].author).toBe('sub2');
    expect(yieldedEvents[1].author).toBe('sub1');
  });

  it('should create isolated branch context for sub-agents', async () => {
    const event = createEvent({
      author: 'sub',
      content: {role: 'model', parts: [{text: 'hello'}]},
    });

    const sub = new MockSubAgent({name: 'sub'}, [event]);

    const parallelAgent = new ParallelAgent({
      name: 'parallel',
      subAgents: [sub],
    });

    const session = createSession({
      id: 'test-session',
      appName: 'test-app',
    });

    const context = new InvocationContext({
      invocationId: 'test-invocation',
      agent: parallelAgent,
      session,
      pluginManager: new PluginManager(),
    });

    const yieldedEvents: Event[] = [];
    for await (const e of parallelAgent.runAsync(context)) {
      yieldedEvents.push(e);
    }

    expect(yieldedEvents.length).toBe(1);
    expect(yieldedEvents[0].branch).toBe('parallel.sub');
  });

  it('should give descendants of a sub-agent the sub-agent branch', async () => {
    const event1 = createEvent({
      author: 'sub1',
      content: {role: 'model', parts: [{text: 'one'}]},
    });
    const event2 = createEvent({
      author: 'sub2',
      content: {role: 'model', parts: [{text: 'two'}]},
    });
    const event3 = createEvent({
      author: 'sub3',
      content: {role: 'model', parts: [{text: 'three'}]},
    });

    // sub1 is slow, so the sequential branch reports first.
    const sub1 = new MockSubAgent({name: 'sub1'}, [event1], 50);
    const sub2 = new MockSubAgent({name: 'sub2'}, [event2]);
    const sub3 = new MockSubAgent({name: 'sub3'}, [event3]);

    const seq = new SequentialAgent({
      name: 'seq',
      subAgents: [sub2, sub3],
    });

    const parallelAgent = new ParallelAgent({
      name: 'parallel',
      subAgents: [seq, sub1],
    });

    const session = createSession({
      id: 'test-session',
      appName: 'test-app',
    });

    const context = new InvocationContext({
      invocationId: 'test-invocation',
      agent: parallelAgent,
      session,
      pluginManager: new PluginManager(),
    });

    const yieldedEvents: Event[] = [];
    for await (const e of parallelAgent.runAsync(context)) {
      yieldedEvents.push(e);
    }

    expect(yieldedEvents.map((e) => e.author)).toEqual([
      'sub2',
      'sub3',
      'sub1',
    ]);
    expect(yieldedEvents.map((e) => e.branch)).toEqual([
      'parallel.seq',
      'parallel.seq',
      'parallel.sub1',
    ]);
  });

  it('should respect abort signal', async () => {
    const event = createEvent({
      author: 'sub',
      content: {role: 'model', parts: [{text: 'hello'}]},
    });

    // Make it take some time so we can abort
    const sub = new MockSubAgent({name: 'sub'}, [event], 100);

    const parallelAgent = new ParallelAgent({
      name: 'parallel',
      subAgents: [sub],
    });

    const controller = new AbortController();

    const session = createSession({
      id: 'test-session',
      appName: 'test-app',
    });

    const context = new InvocationContext({
      invocationId: 'test-invocation',
      agent: parallelAgent,
      session,
      pluginManager: new PluginManager(),
      abortSignal: controller.signal,
    });

    // Run in background and abort
    const runPromise = (async () => {
      const events: Event[] = [];
      for await (const e of parallelAgent.runAsync(context)) {
        events.push(e);
      }
      return events;
    })();

    controller.abort();

    const yieldedEvents = await runPromise;

    expect(yieldedEvents.length).toBe(0);
  });

  it('should abort after some events are yielded', async () => {
    const event1 = createEvent({
      author: 'sub',
      content: {role: 'model', parts: [{text: 'hello'}]},
    });
    const event2 = createEvent({
      author: 'sub',
      content: {role: 'model', parts: [{text: 'world'}]},
    });

    const sub = new MockSubAgent({name: 'sub'}, [event1, event2], 10);

    const parallelAgent = new ParallelAgent({
      name: 'parallel',
      subAgents: [sub],
    });

    const controller = new AbortController();

    const session = createSession({
      id: 'test-session',
      appName: 'test-app',
    });

    const context = new InvocationContext({
      invocationId: 'test-invocation',
      agent: parallelAgent,
      session,
      pluginManager: new PluginManager(),
      abortSignal: controller.signal,
    });

    const yieldedEvents: Event[] = [];

    const runPromise = (async () => {
      for await (const e of parallelAgent.runAsync(context)) {
        yieldedEvents.push(e);
        controller.abort();
      }
    })();

    await runPromise;

    expect(yieldedEvents.length).toBe(1);
    expect(yieldedEvents[0].content?.parts?.[0]?.text).toBe('hello');
  });

  it('should throw when runLive is called', async () => {
    const parallelAgent = new ParallelAgent({name: 'parallel'});
    const session = createSession({
      id: 'test-session',
      appName: 'test-app',
    });
    const context = new InvocationContext({
      invocationId: 'test-invocation',
      agent: parallelAgent,
      session,
      pluginManager: new PluginManager(),
    });

    await expect(parallelAgent.runLive(context).next()).rejects.toThrow(
      'This is not supported yet for ParallelAgent.',
    );
  });
});

describe('ParallelAgent cooperative cancellation and stream cleanup', () => {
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

  it('aborts sibling branch AbortSignal without aborting parent signal on early break and closes all spans', async () => {
    let fastFinalized = false;
    let slowFinalized = false;
    let capturedSlowSignal: AbortSignal | undefined;
    const slowStarted = createDeferred();

    class FastBranchAgent extends BaseAgent {
      protected override async *runAsyncImpl(
        ctx: InvocationContext,
      ): AsyncGenerator<Event, void, void> {
        try {
          yield createEvent({
            invocationId: ctx.invocationId,
            author: this.name,
            branch: ctx.branch,
            content: {role: 'model', parts: [{text: 'fast-1'}]},
          });
          await resolveOnAbort(ctx.abortSignal);
          yield createEvent({
            invocationId: ctx.invocationId,
            author: this.name,
            branch: ctx.branch,
            content: {role: 'model', parts: [{text: 'fast-2'}]},
          });
        } finally {
          fastFinalized = true;
        }
      }

      protected override async *runLiveImpl(
        _ctx: InvocationContext,
      ): AsyncGenerator<Event, void, void> {
        yield* [];
      }
    }

    class SlowBranchAgent extends BaseAgent {
      protected override async *runAsyncImpl(
        ctx: InvocationContext,
      ): AsyncGenerator<Event, void, void> {
        capturedSlowSignal = ctx.abortSignal;
        slowStarted.resolve();
        try {
          await resolveOnAbort(ctx.abortSignal);
          if (ctx.abortSignal?.aborted) {
            return;
          }
          yield createEvent({
            invocationId: ctx.invocationId,
            author: this.name,
            branch: ctx.branch,
            content: {role: 'model', parts: [{text: 'slow-1'}]},
          });
        } finally {
          slowFinalized = true;
        }
      }

      protected override async *runLiveImpl(
        _ctx: InvocationContext,
      ): AsyncGenerator<Event, void, void> {
        yield* [];
      }
    }

    const onAgentErrorSpy = vi.fn();
    const errorPlugin = new (class extends BasePlugin {
      constructor() {
        super('parallelErrorObserver');
      }
      override async onAgentErrorCallback(params: {
        agent: BaseAgent;
        callbackContext: Context;
        error: Error;
      }): Promise<void> {
        onAgentErrorSpy(params.agent.name, params.error);
      }
    })();

    const parallelAgent = new ParallelAgent({
      name: 'parallel',
      subAgents: [
        new FastBranchAgent({name: 'fastSub'}),
        new SlowBranchAgent({name: 'slowSub'}),
      ],
    });

    const parentAbortController = new AbortController();
    const contextInput = new InvocationContext({
      invocationId: 'inv-early-break',
      agent: parallelAgent,
      session: createSession({id: 'sess-early-break', appName: 'test-app'}),
      pluginManager: new PluginManager([errorPlugin]),
      abortSignal: parentAbortController.signal,
    });

    await withUnhandledRejectionTracking(async (unhandled) => {
      const collected: Event[] = [];
      for await (const event of parallelAgent.runAsync(contextInput)) {
        collected.push(event);
        await slowStarted.promise;
        break;
      }
      await nextMacrotask();

      expect(collected).toHaveLength(1);
      expect(collected[0].author).toBe('fastSub');
      expect(capturedSlowSignal?.aborted).toBe(true);
      expect(parentAbortController.signal.aborted).toBe(false);
      expect(fastFinalized).toBe(true);
      expect(slowFinalized).toBe(true);
      expect(onAgentErrorSpy).not.toHaveBeenCalled();
      expect(unhandled).toEqual([]);

      const spanNames = exporter
        .getFinishedSpans()
        .map((span) => span.name)
        .sort();
      expect(spanNames).toEqual([
        'invoke_agent fastSub',
        'invoke_agent parallel',
        'invoke_agent slowSub',
      ]);
    });
  });

  it('cancels siblings cleanly on sibling error without unhandled rejections or error callbacks on cancelled branches', async () => {
    let startedBranches = 0;
    const allBranchesStarted = createDeferred();
    const markBranchStarted = () => {
      startedBranches++;
      if (startedBranches === 4) {
        allBranchesStarted.resolve();
      }
    };

    const lateFailureGate = createDeferred();
    let abortGatedFinalized = false;
    let capturedAbortGatedSignal: AbortSignal | undefined;

    class PrimaryFailingSub extends BaseAgent {
      protected override async *runAsyncImpl(): AsyncGenerator<
        Event,
        void,
        void
      > {
        markBranchStarted();
        await allBranchesStarted.promise;
        yield* [];
        throw new Error('primary sub-agent failure');
      }

      protected override async *runLiveImpl(): AsyncGenerator<
        Event,
        void,
        void
      > {
        yield* [];
      }
    }

    class LateFailingSub extends BaseAgent {
      protected override async *runAsyncImpl(): AsyncGenerator<
        Event,
        void,
        void
      > {
        markBranchStarted();
        await lateFailureGate.promise;
        yield* [];
        throw new Error('late sibling failure');
      }

      protected override async *runLiveImpl(): AsyncGenerator<
        Event,
        void,
        void
      > {
        yield* [];
      }
    }

    class AbortGatedSub extends BaseAgent {
      protected override async *runAsyncImpl(
        ctx: InvocationContext,
      ): AsyncGenerator<Event, void, void> {
        capturedAbortGatedSignal = ctx.abortSignal;
        markBranchStarted();
        try {
          await rejectOnAbort(ctx.abortSignal);
          yield* [];
        } finally {
          abortGatedFinalized = true;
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

    const customReturnSpy = vi.fn(
      async (): Promise<IteratorResult<Event, void>> => ({
        value: undefined,
        done: true,
      }),
    );

    class CustomGeneratorSub extends BaseAgent {
      protected override runAsyncImpl(
        ctx: InvocationContext,
      ): AsyncGenerator<Event, void, void> {
        return {
          next: async () => {
            markBranchStarted();
            await resolveOnAbort(ctx.abortSignal);
            return {value: undefined, done: true};
          },
          return: customReturnSpy,
          throw: async (error: unknown) => {
            throw error;
          },
          [Symbol.asyncIterator]() {
            return this;
          },
        };
      }

      protected override async *runLiveImpl(): AsyncGenerator<
        Event,
        void,
        void
      > {
        yield* [];
      }
    }

    const errorAgentNames: string[] = [];
    const observerPlugin = new (class extends BasePlugin {
      constructor() {
        super('siblingFailureObserver');
      }
      override async onAgentErrorCallback({
        agent,
      }: {
        agent: BaseAgent;
        callbackContext: Context;
        error: Error;
      }): Promise<void> {
        errorAgentNames.push(agent.name);
        if (agent.name === 'primaryFailingSub') {
          lateFailureGate.resolve();
        }
      }
    })();

    const parallelAgent = new ParallelAgent({
      name: 'parallel',
      subAgents: [
        new PrimaryFailingSub({name: 'primaryFailingSub'}),
        new LateFailingSub({name: 'lateFailingSub'}),
        new AbortGatedSub({name: 'abortGatedSub'}),
        new CustomGeneratorSub({name: 'customGenSub'}),
      ],
    });

    const parentController = new AbortController();
    const ctx = new InvocationContext({
      invocationId: 'inv-sibling-fail',
      agent: parallelAgent,
      session: createSession({id: 'sess-sibling-fail', appName: 'test-app'}),
      pluginManager: new PluginManager([observerPlugin]),
      abortSignal: parentController.signal,
    });

    await withUnhandledRejectionTracking(async (unhandled) => {
      await expect(
        (async () => {
          for await (const _ of parallelAgent.runAsync(ctx)) {
            // Unreachable because primaryFailingSub rejects first.
          }
        })(),
      ).rejects.toThrow('primary sub-agent failure');
      await nextMacrotask();

      expect(unhandled).toEqual([]);
      expect(parentController.signal.aborted).toBe(false);
      expect(capturedAbortGatedSignal?.aborted).toBe(true);
      expect(abortGatedFinalized).toBe(true);
      expect(errorAgentNames).toContain('primaryFailingSub');
      expect(errorAgentNames).toContain('parallel');
      expect(errorAgentNames).not.toContain('abortGatedSub');
      expect(errorAgentNames).not.toContain('customGenSub');
      expect(customReturnSpy).toHaveBeenCalledTimes(1);
      expect(customReturnSpy).toHaveBeenCalledWith(undefined);

      const spanNames = exporter
        .getFinishedSpans()
        .map((span) => span.name)
        .sort();
      expect(spanNames).toEqual([
        'invoke_agent abortGatedSub',
        'invoke_agent customGenSub',
        'invoke_agent lateFailingSub',
        'invoke_agent parallel',
        'invoke_agent primaryFailingSub',
      ]);
    });
  });

  it('keeps branch AbortSignal unaborted on normal completion and detaches the parent abort listener', async () => {
    let capturedBranchSignal: AbortSignal | undefined;

    class NormalSub extends BaseAgent {
      protected override async *runAsyncImpl(
        ctx: InvocationContext,
      ): AsyncGenerator<Event, void, void> {
        capturedBranchSignal = ctx.abortSignal;
        yield createEvent({
          invocationId: ctx.invocationId,
          author: this.name,
          branch: ctx.branch,
          content: {role: 'model', parts: [{text: 'done'}]},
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

    const parallelAgent = new ParallelAgent({
      name: 'parallel',
      subAgents: [new NormalSub({name: 'normalSub'})],
    });
    const parentController = new AbortController();
    const ctx = new InvocationContext({
      invocationId: 'inv-normal',
      agent: parallelAgent,
      session: createSession({id: 'sess-normal', appName: 'test-app'}),
      pluginManager: new PluginManager(),
      abortSignal: parentController.signal,
    });

    const events: Event[] = [];
    for await (const event of parallelAgent.runAsync(ctx)) {
      events.push(event);
    }

    expect(events).toHaveLength(1);
    expect(capturedBranchSignal).toBeDefined();
    expect(capturedBranchSignal?.aborted).toBe(false);

    parentController.abort();
    expect(capturedBranchSignal?.aborted).toBe(false);
  });

  it('prevents unhandledRejection when a sibling rejects while suspended at yield or closing a finished branch', async () => {
    // 1. Sibling rejects while mergeAgentRuns is suspended at yield.
    await withUnhandledRejectionTracking(async (unhandled) => {
      const rejectGate = createDeferred();

      class FastYieldAgent extends BaseAgent {
        protected override async *runAsyncImpl(
          ctx: InvocationContext,
        ): AsyncGenerator<Event, void, void> {
          yield createEvent({
            invocationId: ctx.invocationId,
            author: this.name,
            branch: ctx.branch,
            content: {role: 'model', parts: [{text: 'fast-event'}]},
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

      class SuspendedRejectAgent extends BaseAgent {
        protected override async *runAsyncImpl(): AsyncGenerator<
          Event,
          void,
          void
        > {
          await rejectGate.promise;
          yield* [];
          throw new Error('rejected while suspended at yield');
        }

        protected override async *runLiveImpl(): AsyncGenerator<
          Event,
          void,
          void
        > {
          yield* [];
        }
      }

      const parallelAgent = new ParallelAgent({
        name: 'parallelYieldWindow',
        subAgents: [
          new FastYieldAgent({name: 'fastYieldSub'}),
          new SuspendedRejectAgent({name: 'suspendedRejectSub'}),
        ],
      });
      const stream = parallelAgent.runAsync(
        new InvocationContext({
          invocationId: 'inv-yield-window',
          agent: parallelAgent,
          session: createSession({
            id: 'sess-yield-window',
            appName: 'test-app',
          }),
          pluginManager: new PluginManager(),
        }),
      );

      const first = await stream.next();
      expect(first.done).toBe(false);
      expect(first.value?.author).toBe('fastYieldSub');

      rejectGate.resolve();
      await nextMacrotask();
      expect(unhandled).toEqual([]);

      await expect(stream.next()).rejects.toThrow(
        'rejected while suspended at yield',
      );
      await nextMacrotask();
      expect(unhandled).toEqual([]);
    });

    // 2. Sibling rejects while closing an already-finished branch.
    await withUnhandledRejectionTracking(async (unhandled) => {
      const siblingGate = createDeferred();

      class FinishingCustomCloseAgent extends BaseAgent {
        protected override runAsyncImpl(): AsyncGenerator<Event, void, void> {
          return {
            next: async () => ({value: undefined, done: true}),
            return: async () => {
              siblingGate.resolve();
              await nextMacrotask();
              return {value: undefined, done: true};
            },
            throw: async (error: unknown) => {
              throw error;
            },
            [Symbol.asyncIterator]() {
              return this;
            },
          };
        }

        protected override async *runLiveImpl(): AsyncGenerator<
          Event,
          void,
          void
        > {
          yield* [];
        }
      }

      class CloseWindowRejectAgent extends BaseAgent {
        protected override async *runAsyncImpl(): AsyncGenerator<
          Event,
          void,
          void
        > {
          await siblingGate.promise;
          yield* [];
          throw new Error('rejected during close window');
        }

        protected override async *runLiveImpl(): AsyncGenerator<
          Event,
          void,
          void
        > {
          yield* [];
        }
      }

      const parallelAgent = new ParallelAgent({
        name: 'parallelCloseWindow',
        subAgents: [
          new FinishingCustomCloseAgent({name: 'finishingCloseSub'}),
          new CloseWindowRejectAgent({name: 'closeWindowRejectSub'}),
        ],
      });

      const ctx = new InvocationContext({
        invocationId: 'inv-close-window',
        agent: parallelAgent,
        session: createSession({id: 'sess-close-window', appName: 'test-app'}),
        pluginManager: new PluginManager(),
      });

      await expect(
        (async () => {
          for await (const _ of parallelAgent.runAsync(ctx)) {
            // Unreachable because closeWindowRejectSub rejects.
          }
        })(),
      ).rejects.toThrow('rejected during close window');
      await nextMacrotask();
      expect(unhandled).toEqual([]);
    });
  });

  it('exits an aborted LoopAgent branch immediately on early break without spinning or starting later sub-agents', async () => {
    const loopFirstStarted = createDeferred();
    let loopFirstFinalized = false;
    let loopFirstEntries = 0;

    class LoopFirstAgent extends BaseAgent {
      protected override async *runAsyncImpl(
        ctx: InvocationContext,
      ): AsyncGenerator<Event, void, void> {
        loopFirstStarted.resolve();
        try {
          await resolveOnAbort(ctx.abortSignal);
          yield* [];
        } finally {
          loopFirstFinalized = true;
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

    class LoopSecondAgent extends BaseAgent {
      protected override async *runAsyncImpl(
        ctx: InvocationContext,
      ): AsyncGenerator<Event, void, void> {
        yield createEvent({
          invocationId: ctx.invocationId,
          author: this.name,
          branch: ctx.branch,
          content: {role: 'model', parts: [{text: 'unexpected'}]},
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

    class FastSiblingAgent extends BaseAgent {
      protected override async *runAsyncImpl(
        ctx: InvocationContext,
      ): AsyncGenerator<Event, void, void> {
        await loopFirstStarted.promise;
        yield createEvent({
          invocationId: ctx.invocationId,
          author: this.name,
          branch: ctx.branch,
          content: {role: 'model', parts: [{text: 'fast-done'}]},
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

    const loopFirstSub = new LoopFirstAgent({
      name: 'loopFirstSub',
    });
    const originalLoopFirstRunAsync = loopFirstSub.runAsync.bind(loopFirstSub);
    vi.spyOn(loopFirstSub, 'runAsync').mockImplementation((callCtx) => {
      loopFirstEntries++;
      if (loopFirstEntries > 1) {
        throw new Error('LoopAgent entered unexpected second iteration');
      }
      return originalLoopFirstRunAsync(callCtx);
    });
    const loopSecondBeforeSpy = vi.fn(() => undefined);
    const loopSecondSub = new LoopSecondAgent({
      name: 'loopSecondSub',
      beforeAgentCallback: loopSecondBeforeSpy,
    });
    const loopSecondRunSpy = vi.spyOn(loopSecondSub, 'runAsync');

    // Default maxIterations is omitted (Number.MAX_SAFE_INTEGER) to guard
    // against spinning when BaseAgent exits early on branch abort.
    const loopBranch = new LoopAgent({
      name: 'loopBranch',
      subAgents: [loopFirstSub, loopSecondSub],
    });
    const parallelAgent = new ParallelAgent({
      name: 'parallelWithLoop',
      subAgents: [loopBranch, new FastSiblingAgent({name: 'fastSub'})],
    });

    const ctx = new InvocationContext({
      invocationId: 'inv-parallel-loop',
      agent: parallelAgent,
      session: createSession({id: 'sess-parallel-loop', appName: 'test-app'}),
      pluginManager: new PluginManager(),
    });

    await withUnhandledRejectionTracking(async (unhandled) => {
      const collected: Event[] = [];
      for await (const event of parallelAgent.runAsync(ctx)) {
        collected.push(event);
        break;
      }
      await nextMacrotask();

      expect(collected).toHaveLength(1);
      expect(collected[0].author).toBe('fastSub');
      expect(loopFirstEntries).toBe(1);
      expect(loopFirstFinalized).toBe(true);
      expect(loopSecondBeforeSpy).not.toHaveBeenCalled();
      expect(loopSecondRunSpy).not.toHaveBeenCalled();
      expect(unhandled).toEqual([]);

      const spanNames = exporter.getFinishedSpans().map((span) => span.name);
      expect(spanNames).not.toContain('invoke_agent loopSecondSub');
      expect(spanNames.sort()).toEqual([
        'invoke_agent fastSub',
        'invoke_agent loopBranch',
        'invoke_agent loopFirstSub',
        'invoke_agent parallelWithLoop',
      ]);
    });
  });

  it('exits an aborted SequentialAgent branch on early break without invoking subsequent sub-agents', async () => {
    const seqFirstStarted = createDeferred();
    let seqFirstFinalized = false;

    class SeqFirstAgent extends BaseAgent {
      protected override async *runAsyncImpl(
        ctx: InvocationContext,
      ): AsyncGenerator<Event, void, void> {
        seqFirstStarted.resolve();
        try {
          await resolveOnAbort(ctx.abortSignal);
          yield* [];
        } finally {
          seqFirstFinalized = true;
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

    class SeqSecondAgent extends BaseAgent {
      protected override async *runAsyncImpl(
        ctx: InvocationContext,
      ): AsyncGenerator<Event, void, void> {
        yield createEvent({
          invocationId: ctx.invocationId,
          author: this.name,
          branch: ctx.branch,
          content: {role: 'model', parts: [{text: 'unexpected'}]},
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

    class FastSiblingAgent extends BaseAgent {
      protected override async *runAsyncImpl(
        ctx: InvocationContext,
      ): AsyncGenerator<Event, void, void> {
        await seqFirstStarted.promise;
        yield createEvent({
          invocationId: ctx.invocationId,
          author: this.name,
          branch: ctx.branch,
          content: {role: 'model', parts: [{text: 'fast-done'}]},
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

    const seqSecondBeforeSpy = vi.fn(() => undefined);
    const seqSecondSub = new SeqSecondAgent({
      name: 'seqSecondSub',
      beforeAgentCallback: seqSecondBeforeSpy,
    });
    const seqSecondRunSpy = vi.spyOn(seqSecondSub, 'runAsync');

    const seqBranch = new SequentialAgent({
      name: 'seqBranch',
      subAgents: [new SeqFirstAgent({name: 'seqFirstSub'}), seqSecondSub],
    });
    const parallelAgent = new ParallelAgent({
      name: 'parallelWithSeq',
      subAgents: [seqBranch, new FastSiblingAgent({name: 'fastSub'})],
    });

    const ctx = new InvocationContext({
      invocationId: 'inv-parallel-seq',
      agent: parallelAgent,
      session: createSession({id: 'sess-parallel-seq', appName: 'test-app'}),
      pluginManager: new PluginManager(),
    });

    await withUnhandledRejectionTracking(async (unhandled) => {
      const collected: Event[] = [];
      for await (const event of parallelAgent.runAsync(ctx)) {
        collected.push(event);
        break;
      }
      await nextMacrotask();

      expect(collected).toHaveLength(1);
      expect(collected[0].author).toBe('fastSub');
      expect(seqFirstFinalized).toBe(true);
      expect(seqSecondBeforeSpy).not.toHaveBeenCalled();
      expect(seqSecondRunSpy).not.toHaveBeenCalled();
      expect(unhandled).toEqual([]);

      const spanNames = exporter.getFinishedSpans().map((span) => span.name);
      expect(spanNames).not.toContain('invoke_agent seqSecondSub');
      expect(spanNames.sort()).toEqual([
        'invoke_agent fastSub',
        'invoke_agent parallelWithSeq',
        'invoke_agent seqBranch',
        'invoke_agent seqFirstSub',
      ]);
    });
  });

  it('generates at most one event per sub-agent before the consumer processes it', async () => {
    class MultiEventBackpressureAgent extends BaseAgent {
      protected override async *runAsyncImpl(
        ctx: InvocationContext,
      ): AsyncGenerator<Event, void, void> {
        for (let i = 0; i < 3; i++) {
          const event = createEvent({
            invocationId: ctx.invocationId,
            author: this.name,
            branch: ctx.branch,
            content: {role: 'model', parts: [{text: `${this.name}-${i}`}]},
          });
          yield event;
          expect(event.customMetadata?.['processed']).toBe(true);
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

    const parallelAgent = new ParallelAgent({
      name: 'parallelBackpressure',
      subAgents: [
        new MultiEventBackpressureAgent({name: 'agentOne'}),
        new MultiEventBackpressureAgent({name: 'agentTwo'}),
      ],
    });
    const ctx = new InvocationContext({
      invocationId: 'inv-backpressure',
      agent: parallelAgent,
      session: createSession({id: 'sess-backpressure', appName: 'test-app'}),
      pluginManager: new PluginManager(),
    });

    const events: Event[] = [];
    for await (const event of parallelAgent.runAsync(ctx)) {
      event.customMetadata = {processed: true};
      events.push(event);
    }

    expect(events).toHaveLength(6);
  });

  it('stops an infinite sibling and propagates errors when a sub-agent throws', async () => {
    let infiniteFinalized = false;

    class ThrowingSubAgent extends BaseAgent {
      protected override async *runAsyncImpl(
        ctx: InvocationContext,
      ): AsyncGenerator<Event, void, void> {
        yield createEvent({
          invocationId: ctx.invocationId,
          author: this.name,
          branch: ctx.branch,
          content: {role: 'model', parts: [{text: 'before-error'}]},
        });
        throw new Error('sub-agent failure');
      }

      protected override async *runLiveImpl(): AsyncGenerator<
        Event,
        void,
        void
      > {
        yield* [];
      }
    }

    class InfiniteSubAgent extends BaseAgent {
      protected override async *runAsyncImpl(
        ctx: InvocationContext,
      ): AsyncGenerator<Event, void, void> {
        try {
          while (true) {
            yield createEvent({
              invocationId: ctx.invocationId,
              author: this.name,
              branch: ctx.branch,
              content: {role: 'model', parts: [{text: 'infinite-tick'}]},
            });
          }
        } finally {
          infiniteFinalized = true;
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

    const parallelAgent = new ParallelAgent({
      name: 'parallelInfiniteError',
      subAgents: [
        new ThrowingSubAgent({name: 'throwingAgent'}),
        new InfiniteSubAgent({name: 'infiniteAgent'}),
      ],
    });
    const ctx = new InvocationContext({
      invocationId: 'inv-infinite-error',
      agent: parallelAgent,
      session: createSession({id: 'sess-infinite-error', appName: 'test-app'}),
      pluginManager: new PluginManager(),
    });

    await withUnhandledRejectionTracking(async (unhandled) => {
      await expect(
        (async () => {
          for await (const _ of parallelAgent.runAsync(ctx)) {
            // Drain until the throwing sub-agent fails the parallel run.
          }
        })(),
      ).rejects.toThrow('sub-agent failure');

      await nextMacrotask();
      expect(infiniteFinalized).toBe(true);
      expect(unhandled).toEqual([]);
    });
  });

  it('returns immediately with zero events when subAgents is empty', async () => {
    const parallelAgent = new ParallelAgent({
      name: 'emptyParallel',
      subAgents: [],
    });
    const ctx = new InvocationContext({
      invocationId: 'inv-parallel-empty',
      agent: parallelAgent,
      session: createSession({id: 'sess-parallel-empty', appName: 'test-app'}),
      pluginManager: new PluginManager(),
    });

    const events: Event[] = [];
    for await (const event of parallelAgent.runAsync(ctx)) {
      events.push(event);
    }

    expect(events).toHaveLength(0);
  });

  it('drains all parallel sibling branches on pause while causing a parent SequentialAgent to skip downstream agents', async () => {
    const pausingBranch = new MockSubAgent(
      {name: 'pausingBranch'},
      [
        createEvent({
          author: 'pausingBranch',
          content: {
            role: 'model',
            parts: [
              {
                functionCall: {
                  id: 'fc-par-1',
                  name: 'longTask',
                  args: {},
                },
              },
            ],
          },
          longRunningToolIds: ['fc-par-1'],
        }),
      ],
      5,
    );
    const siblingBranch = new MockSubAgent(
      {name: 'siblingBranch'},
      [
        createEvent({
          author: 'siblingBranch',
          content: {role: 'model', parts: [{text: 'sibling completed'}]},
        }),
      ],
      15,
    );
    const downstreamAgent = new MockSubAgent({name: 'downstreamAgent'}, [
      createEvent({
        author: 'downstreamAgent',
        content: {role: 'model', parts: [{text: 'should not run'}]},
      }),
    ]);
    const downstreamSpy = vi.spyOn(downstreamAgent, 'runAsync');

    const parallelAgent = new ParallelAgent({
      name: 'parallelStage',
      subAgents: [pausingBranch, siblingBranch],
    });
    const parentSeq = new SequentialAgent({
      name: 'parentSeq',
      subAgents: [parallelAgent, downstreamAgent],
    });
    const ctx = new InvocationContext({
      invocationId: 'inv-parallel-pause',
      agent: parentSeq,
      session: createSession({id: 'sess-parallel-pause', appName: 'test-app'}),
      pluginManager: new PluginManager(),
      resumabilityConfig: createResumabilityConfig({isResumable: true}),
    });

    const events: Event[] = [];
    for await (const event of parentSeq.runAsync(ctx)) {
      events.push(event);
    }

    expect(events.map((e) => e.author).sort()).toEqual([
      'parallelStage',
      'parentSeq',
      'pausingBranch',
      'siblingBranch',
    ]);
    expect(events.some((e) => e.actions.endOfAgent)).toBe(false);
    expect(downstreamSpy).not.toHaveBeenCalled();
  });

  describe('resumability and escalation short-circuiting', () => {
    interface ResumableBranchOptions {
      readonly waitBeforeYield?: Promise<void>;
      readonly afterYield?: () => void;
    }

    class ResumableBranchAgent extends BaseAgent {
      constructor(
        config: BaseAgentConfig,
        private readonly eventsToYield: Event[],
        private readonly options: ResumableBranchOptions = {},
      ) {
        super(config);
      }

      protected override async *runAsyncImpl(
        context: InvocationContext,
      ): AsyncGenerator<Event, void, void> {
        for (const event of this.eventsToYield) {
          if (this.options.waitBeforeYield) {
            await this.options.waitBeforeYield;
          }
          if (context.abortSignal?.aborted) {
            return;
          }
          yield {
            ...event,
            invocationId: context.invocationId,
            branch: context.branch,
          };
          this.options.afterYield?.();
        }
        if (context.isResumable && !context.abortSignal?.aborted) {
          context.setAgentState(this.name, {endOfAgent: true});
        }
      }

      protected override async *runLiveImpl(): AsyncGenerator<
        Event,
        void,
        void
      > {}
    }

    afterEach(() => {
      vi.restoreAllMocks();
    });

    it.each([true, false])(
      'emits BaseAgentState checkpoints when resumable=%s',
      async (resumable) => {
        const fastYielded = createDeferred<void>();
        const fastAgent = new ResumableBranchAgent(
          {name: 'fast'},
          [
            createEvent({
              author: 'fast',
              content: {role: 'model', parts: [{text: 'fast done'}]},
            }),
          ],
          {afterYield: () => fastYielded.resolve()},
        );
        const slowAgent = new ResumableBranchAgent(
          {name: 'slow'},
          [
            createEvent({
              author: 'slow',
              content: {role: 'model', parts: [{text: 'slow done'}]},
            }),
          ],
          {waitBeforeYield: fastYielded.promise},
        );
        const parallelAgent = new ParallelAgent({
          name: 'parallelCkpt',
          subAgents: [slowAgent, fastAgent],
        });
        const ctx = new InvocationContext({
          invocationId: 'inv-par-ckpt',
          agent: parallelAgent,
          session: createSession({id: 'sess-par-ckpt', appName: 'par-app'}),
          pluginManager: new PluginManager(),
          resumabilityConfig: createResumabilityConfig({
            isResumable: resumable,
          }),
        });

        const events: Event[] = [];
        for await (const event of parallelAgent.runAsync(ctx)) {
          events.push(event);
        }

        if (resumable) {
          expect(events).toHaveLength(4);
          expect(events[0]?.author).toBe('parallelCkpt');
          expect(events[0]?.actions.agentState).toEqual({});
          expect(events[0]?.actions.endOfAgent).toBeUndefined();
          expect(events[1]?.author).toBe('fast');
          expect(events[1]?.branch).toBe('parallelCkpt.fast');
          expect(events[2]?.author).toBe('slow');
          expect(events[2]?.branch).toBe('parallelCkpt.slow');
          expect(events[3]?.author).toBe('parallelCkpt');
          expect(events[3]?.actions.endOfAgent).toBe(true);
        } else {
          expect(events.map((e) => e.author)).toEqual(['fast', 'slow']);
        }
      },
    );

    it('skips finished branches on resume and continues SequentialAgent child from saved currentSubAgent', async () => {
      const seqDone = createDeferred<void>();
      const a1 = new ResumableBranchAgent(
        {name: 'a1'},
        [
          createEvent({
            author: 'a1',
            content: {role: 'model', parts: [{text: 'a1 done'}]},
          }),
        ],
        {waitBeforeYield: seqDone.promise},
      );
      const a2 = new ResumableBranchAgent({name: 'a2'}, [
        createEvent({
          author: 'a2',
          content: {role: 'model', parts: [{text: 'a2 skipped'}]},
        }),
      ]);
      const a3 = new ResumableBranchAgent({name: 'a3'}, [
        createEvent({
          author: 'a3',
          content: {role: 'model', parts: [{text: 'a3 resumed'}]},
        }),
      ]);
      const finishedAgent = new ResumableBranchAgent({name: 'doneChild'}, [
        createEvent({
          author: 'doneChild',
          content: {role: 'model', parts: [{text: 'already finished'}]},
        }),
      ]);
      const a2Spy = vi.spyOn(a2, 'runAsync');
      const doneSpy = vi.spyOn(finishedAgent, 'runAsync');

      const seq = new SequentialAgent({
        name: 'nestedSeq',
        subAgents: [a2, a3],
      });
      const seqOriginalRun = seq.runAsync.bind(seq);
      vi.spyOn(seq, 'runAsync').mockImplementation(async function* (runCtx) {
        yield* seqOriginalRun(runCtx);
        seqDone.resolve();
      });
      const parallelAgent = new ParallelAgent({
        name: 'resumePar',
        subAgents: [seq, a1, finishedAgent],
      });
      const ctx = new InvocationContext({
        invocationId: 'inv-par-resume',
        agent: parallelAgent,
        session: createSession({id: 'sess-par-resume', appName: 'par-app'}),
        pluginManager: new PluginManager(),
        resumabilityConfig: createResumabilityConfig({isResumable: true}),
      });
      ctx.setAgentState('resumePar', {agentState: {}});
      ctx.setAgentState('nestedSeq', {
        agentState: createSequentialAgentState({
          currentSubAgent: 'a3',
        }),
      });
      ctx.endOfAgents['doneChild'] = true;

      const events: Event[] = [];
      for await (const event of parallelAgent.runAsync(ctx)) {
        events.push(event);
      }

      expect(a2Spy).not.toHaveBeenCalled();
      expect(doneSpy).not.toHaveBeenCalled();
      expect(events.map((e) => e.author)).toEqual([
        'a3',
        'nestedSeq',
        'a1',
        'resumePar',
      ]);
      expect(events[1]?.actions.endOfAgent).toBe(true);
      expect(events[3]?.actions.endOfAgent).toBe(true);
    });

    it('clears stale child endOfAgents when LoopAgent re-enters ParallelAgent fresh after a prior pause', async () => {
      let step1Runs = 0;
      let childARuns = 0;
      let childBRuns = 0;

      class Step1Agent extends BaseAgent {
        protected override async *runAsyncImpl(
          context: InvocationContext,
        ): AsyncGenerator<Event, void, void> {
          step1Runs++;
          const shouldPause = step1Runs === 2;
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
                        id: 'fc-step1-pause',
                        name: 'waitStep1',
                        args: {},
                      },
                    },
                  ]
                : [{text: `step1 run ${step1Runs}`}],
            },
            longRunningToolIds: shouldPause ? ['fc-step1-pause'] : undefined,
          });
        }

        protected override async *runLiveImpl(): AsyncGenerator<
          Event,
          void,
          void
        > {}
      }

      class CountingParallelChild extends BaseAgent {
        constructor(
          config: BaseAgentConfig,
          private readonly onRun: () => void,
        ) {
          super(config);
        }

        protected override async *runAsyncImpl(
          context: InvocationContext,
        ): AsyncGenerator<Event, void, void> {
          this.onRun();
          yield createEvent({
            invocationId: context.invocationId,
            author: this.name,
            branch: context.branch,
            content: {role: 'model', parts: [{text: `${this.name} output`}]},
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

      const step1 = new Step1Agent({name: 'step1'});
      const childA = new CountingParallelChild({name: 'childA'}, () => {
        childARuns++;
      });
      const childB = new CountingParallelChild({name: 'childB'}, () => {
        childBRuns++;
      });
      const par = new ParallelAgent({
        name: 'loopPar',
        subAgents: [childA, childB],
      });
      const loop = new LoopAgent({
        name: 'outerLoop',
        maxIterations: 2,
        subAgents: [step1, par],
      });

      const session = createSession({
        id: 'sess-loop-par-stale',
        appName: 'par-app',
      });
      const resumabilityConfig = createResumabilityConfig({isResumable: true});
      const firstCtx = new InvocationContext({
        invocationId: 'inv-loop-par',
        agent: loop,
        session,
        pluginManager: new PluginManager(),
        resumabilityConfig,
      });

      for await (const event of loop.runAsync(firstCtx)) {
        session.events.push(event);
      }

      // Iteration 1 completed both parallel children, and iteration 2 paused at step1.
      expect(childARuns).toBe(1);
      expect(childBRuns).toBe(1);

      // User answers step1's long-running call and resumes the same invocation.
      session.events.push(
        createEvent({
          invocationId: 'inv-loop-par',
          author: 'user',
          content: {
            role: 'user',
            parts: [
              {
                functionResponse: {
                  id: 'fc-step1-pause',
                  name: 'waitStep1',
                  response: {ok: true},
                },
              },
            ],
          },
        }),
      );

      const resumeCtx = new InvocationContext({
        invocationId: 'inv-loop-par',
        agent: loop,
        session,
        pluginManager: new PluginManager(),
        resumabilityConfig,
      });
      resumeCtx.populateInvocationAgentStates();

      const resumedEvents: Event[] = [];
      for await (const event of loop.runAsync(resumeCtx)) {
        resumedEvents.push(event);
      }

      expect(childARuns).toBe(2);
      expect(childBRuns).toBe(2);
      expect(resumedEvents.at(-1)?.author).toBe('outerLoop');
      expect(resumedEvents.at(-1)?.actions.endOfAgent).toBe(true);
    });

    it.each([true, false])(
      'short-circuits sibling branches when a direct sub-agent escalates (resumable=%s)',
      async (resumable) => {
        const fastDone = createDeferred<void>();
        const slowStarted = createDeferred<void>();
        let slowAborted = false;

        class DirectEscalatingAgent extends BaseAgent {
          protected override async *runAsyncImpl(
            context: InvocationContext,
          ): AsyncGenerator<Event, void, void> {
            await fastDone.promise;
            await slowStarted.promise;
            yield createEvent({
              invocationId: context.invocationId,
              author: this.name,
              branch: context.branch,
              content: {role: 'model', parts: [{text: 'escalate now'}]},
              actions: createEventActions({escalate: true}),
            });
            yield createEvent({
              invocationId: context.invocationId,
              author: this.name,
              branch: context.branch,
              content: {role: 'model', parts: [{text: 'must not yield'}]},
            });
          }

          protected override async *runLiveImpl(): AsyncGenerator<
            Event,
            void,
            void
          > {}
        }

        class SlowAbortableAgent extends BaseAgent {
          protected override async *runAsyncImpl(
            context: InvocationContext,
          ): AsyncGenerator<Event, void, void> {
            slowStarted.resolve();
            try {
              await rejectOnAbort(context.abortSignal);
            } catch {
              slowAborted = true;
              return;
            }
            yield* [];
          }

          protected override async *runLiveImpl(): AsyncGenerator<
            Event,
            void,
            void
          > {}
        }

        const fast = new ResumableBranchAgent({name: 'fastSibling'}, [
          createEvent({
            author: 'fastSibling',
            content: {role: 'model', parts: [{text: 'fast'}]},
          }),
        ]);
        const fastOriginalRun = fast.runAsync.bind(fast);
        vi.spyOn(fast, 'runAsync').mockImplementation(async function* (ctx) {
          yield* fastOriginalRun(ctx);
          fastDone.resolve();
        });

        const esc = new DirectEscalatingAgent({name: 'escChild'});
        const slow = new SlowAbortableAgent({name: 'slowChild'});
        const par = new ParallelAgent({
          name: 'escPar',
          subAgents: [fast, esc, slow],
        });
        const ctx = new InvocationContext({
          invocationId: 'inv-par-esc',
          agent: par,
          session: createSession({id: 'sess-par-esc', appName: 'par-app'}),
          pluginManager: new PluginManager(),
          resumabilityConfig: createResumabilityConfig({
            isResumable: resumable,
          }),
        });

        const events: Event[] = [];
        for await (const event of par.runAsync(ctx)) {
          events.push(event);
        }

        expect(slowAborted).toBe(true);
        expect(
          events.some((e) => e.content?.parts?.[0]?.text === 'must not yield'),
        ).toBe(false);
        expect(events.some((e) => e.author === 'slowChild')).toBe(false);
        if (resumable) {
          expect(events.at(-1)?.author).toBe('escPar');
          expect(events.at(-1)?.actions.endOfAgent).toBe(true);
        } else {
          expect(events.map((e) => e.author)).toEqual([
            'fastSibling',
            'escChild',
          ]);
        }
      },
    );

    it('keeps sibling branches running when a nested LoopAgent child escalates to exit only its own loop', async () => {
      let slowRuns = 0;
      const fastLoopDone = createDeferred<void>();

      class CountingLoopChild extends BaseAgent {
        constructor(
          config: BaseAgentConfig,
          private readonly escalateOnRun: number,
          private readonly isSlow = false,
        ) {
          super(config);
        }

        protected override async *runAsyncImpl(
          context: InvocationContext,
        ): AsyncGenerator<Event, void, void> {
          if (this.isSlow) {
            if (slowRuns === 0) {
              await fastLoopDone.promise;
            }
            slowRuns++;
          }
          const runNum = this.isSlow ? slowRuns : 1;
          const escalating = runNum >= this.escalateOnRun;
          yield createEvent({
            invocationId: context.invocationId,
            author: this.name,
            branch: context.branch,
            content: {
              role: 'model',
              parts: [{text: `${this.name}#${runNum}`}],
            },
            actions: escalating
              ? createEventActions({escalate: true})
              : undefined,
          });
          if (!this.isSlow && escalating) {
            fastLoopDone.resolve();
          }
        }

        protected override async *runLiveImpl(): AsyncGenerator<
          Event,
          void,
          void
        > {}
      }

      const fastChild = new CountingLoopChild({name: 'fastLoopChild'}, 1);
      const slowChild = new CountingLoopChild({name: 'slowLoopChild'}, 3, true);
      const par = new ParallelAgent({
        name: 'nestedLoopPar',
        subAgents: [
          new LoopAgent({
            name: 'fastLoop',
            maxIterations: 5,
            subAgents: [fastChild],
          }),
          new LoopAgent({
            name: 'slowLoop',
            maxIterations: 5,
            subAgents: [slowChild],
          }),
        ],
      });
      const ctx = new InvocationContext({
        invocationId: 'inv-nested-loop-par',
        agent: par,
        session: createSession({id: 'sess-nested-loop', appName: 'par-app'}),
        pluginManager: new PluginManager(),
      });

      const events: Event[] = [];
      for await (const event of par.runAsync(ctx)) {
        events.push(event);
      }

      expect(events.map((e) => e.content?.parts?.[0]?.text)).toEqual([
        'fastLoopChild#1',
        'slowLoopChild#1',
        'slowLoopChild#2',
        'slowLoopChild#3',
      ]);
    });

    it('omits endOfAgent when a sub-agent both escalates and yields an unresolved LRO pause', async () => {
      const escPauseChild = new ResumableBranchAgent({name: 'escPauseChild'}, [
        createEvent({
          author: 'escPauseChild',
          content: {
            role: 'model',
            parts: [{functionCall: {id: 'fc-par-ep', name: 'wait', args: {}}}],
          },
          longRunningToolIds: ['fc-par-ep'],
          actions: createEventActions({escalate: true}),
        }),
      ]);
      const par = new ParallelAgent({
        name: 'escPausePar',
        subAgents: [escPauseChild],
      });
      const ctx = new InvocationContext({
        invocationId: 'inv-par-esc-pause',
        agent: par,
        session: createSession({id: 'sess-par-esc-pause', appName: 'par-app'}),
        pluginManager: new PluginManager(),
        resumabilityConfig: createResumabilityConfig({isResumable: true}),
      });

      const events: Event[] = [];
      for await (const event of par.runAsync(ctx)) {
        events.push(event);
      }

      expect(events.map((e) => e.author)).toEqual([
        'escPausePar',
        'escPauseChild',
      ]);
      expect(events.some((e) => e.actions.endOfAgent)).toBe(false);
    });
  });
});
