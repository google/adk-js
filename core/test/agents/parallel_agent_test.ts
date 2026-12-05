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
  createResumabilityConfig,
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

  it('returns immediately when subAgents is empty and lets sibling branches finish when another branch pauses', async () => {
    const emptyParallel = new ParallelAgent({
      name: 'emptyParallel',
      subAgents: [],
    });
    const emptyCtx = new InvocationContext({
      invocationId: 'inv-parallel-empty',
      agent: emptyParallel,
      session: createSession({id: 'sess-parallel-empty', appName: 'test-app'}),
      pluginManager: new PluginManager(),
    });

    const emptyEvents: Event[] = [];
    for await (const event of emptyParallel.runAsync(emptyCtx)) {
      emptyEvents.push(event);
    }
    expect(emptyEvents).toHaveLength(0);

    class BranchAgent extends BaseAgent {
      constructor(
        name: string,
        private readonly emitEvent: (ctx: InvocationContext) => Event,
      ) {
        super({name});
      }

      protected override async *runAsyncImpl(
        ctx: InvocationContext,
      ): AsyncGenerator<Event, void, void> {
        yield this.emitEvent(ctx);
      }

      protected override async *runLiveImpl(): AsyncGenerator<
        Event,
        void,
        void
      > {
        yield* [];
      }
    }

    const parallelWithPause = new ParallelAgent({
      name: 'parallelWithPause',
      subAgents: [
        new BranchAgent('pausingBranch', (ctx) =>
          createEvent({
            invocationId: ctx.invocationId,
            author: 'pausingBranch',
            branch: ctx.branch,
            longRunningToolIds: ['lro-par-1'],
            content: {
              role: 'model',
              parts: [
                {
                  functionCall: {
                    id: 'lro-par-1',
                    name: 'pauseBranchTool',
                    args: {},
                  },
                },
              ],
            },
          }),
        ),
        new BranchAgent('completingBranch', (ctx) =>
          createEvent({
            invocationId: ctx.invocationId,
            author: 'completingBranch',
            branch: ctx.branch,
            content: {role: 'model', parts: [{text: 'sibling finished'}]},
          }),
        ),
      ],
    });

    let downstreamRan = false;
    const seqParent = new SequentialAgent({
      name: 'seqAfterParallel',
      subAgents: [
        parallelWithPause,
        new (class extends BaseAgent {
          protected override async *runAsyncImpl(
            branchCtx: InvocationContext,
          ): AsyncGenerator<Event, void, void> {
            downstreamRan = true;
            yield createEvent({
              invocationId: branchCtx.invocationId,
              author: 'downstreamAfterParallel',
              content: {role: 'model', parts: [{text: 'should not run'}]},
            });
          }
          protected override async *runLiveImpl(): AsyncGenerator<
            Event,
            void,
            void
          > {
            yield* [];
          }
        })({name: 'downstreamAfterParallel'}),
      ],
    });

    const ctx = new InvocationContext({
      invocationId: 'inv-parallel-pause',
      agent: seqParent,
      session: createSession({id: 'sess-parallel-pause', appName: 'test-app'}),
      resumabilityConfig: createResumabilityConfig({isResumable: true}),
      pluginManager: new PluginManager(),
    });

    const events: Event[] = [];
    for await (const event of seqParent.runAsync(ctx)) {
      events.push(event);
    }

    expect(events.map((e) => e.author).sort()).toEqual([
      'completingBranch',
      'pausingBranch',
    ]);
    expect(downstreamRan).toBe(false);
  });
});
