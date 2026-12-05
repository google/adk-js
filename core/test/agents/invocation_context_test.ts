/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  BaseAgent,
  BaseAgentConfig,
  type ContextCacheConfig,
  Event,
  InMemoryCredentialService,
  InvocationContext,
  LlmCallsLimitExceededError,
  LoopAgent,
  PluginManager,
  type RealtimeCacheEntry,
  Session,
  createContextCacheConfig,
  createEvent,
  isLlmCallsLimitExceededError,
} from '@google/adk';
import {describe, expect, it} from 'vitest';

function makeSession(): Session {
  return {
    id: 'test-session',
    appName: 'test-app',
    userId: 'test-user',
    state: {},
    events: [],
    lastUpdateTime: Date.now(),
  } as unknown as Session;
}

/**
 * A minimal sub-agent that mirrors what an LlmAgent does per run: it records a
 * single LLM call against the invocation's shared counter (as
 * `LlmAgent.callLlmAsync` does via `invocationContext.incrementLlmCallCount()`)
 * and yields one event. It deliberately goes through `BaseAgent.runAsync`, so
 * each run builds a fresh child context via the real `createInvocationContext`
 * — the exact code path where the counter used to reset.
 */
class LlmCallingAgent extends BaseAgent {
  constructor(config: BaseAgentConfig) {
    super(config);
  }

  protected async *runAsyncImpl(
    context: InvocationContext,
  ): AsyncGenerator<Event, void, void> {
    context.incrementLlmCallCount();
    yield createEvent({
      author: this.name,
      content: {role: 'model', parts: [{text: 'ok'}]},
    });
  }

  protected async *runLiveImpl(
    _context: InvocationContext,
  ): AsyncGenerator<Event, void, void> {
    // Not needed for this test.
  }
}

describe('InvocationContext LLM-call cost tracking', () => {
  it('shares the LLM-call counter across child contexts so maxLlmCalls spans the whole invocation', () => {
    const rootAgent = new LoopAgent({name: 'root'});
    const subAgent = new LoopAgent({name: 'sub'});

    const root = new InvocationContext({
      invocationId: 'inv-1',
      agent: rootAgent,
      session: makeSession(),
      pluginManager: new PluginManager(),
      runConfig: {maxLlmCalls: 2},
    });

    // Mirrors BaseAgent.createInvocationContext: a child context for a
    // sub-agent copies the parent context and swaps the agent. The LLM-call
    // counter must be shared, not reset.
    const child = new InvocationContext({...root, agent: subAgent});

    root.incrementLlmCallCount(); // invocation total = 1
    child.incrementLlmCallCount(); // invocation total = 2 (shared counter)

    // The 3rd call anywhere in the invocation must exceed the limit of 2.
    expect(() => child.incrementLlmCallCount()).toThrowError(
      /Max number of llm calls limit of 2 exceeded/,
    );
  });

  it('shares the counter across a grandchild context (nested sub-agents)', () => {
    const root = new InvocationContext({
      invocationId: 'inv-1',
      agent: new LoopAgent({name: 'root'}),
      session: makeSession(),
      pluginManager: new PluginManager(),
      runConfig: {maxLlmCalls: 1},
    });
    const child = new InvocationContext({
      ...root,
      agent: new LoopAgent({name: 'child'}),
    });
    const grandChild = new InvocationContext({
      ...child,
      agent: new LoopAgent({name: 'grandchild'}),
    });

    root.incrementLlmCallCount(); // total = 1 (at limit)

    expect(() => grandChild.incrementLlmCallCount()).toThrowError(
      /Max number of llm calls limit of 1 exceeded/,
    );
  });

  it('starts a fresh counter for a separate invocation', () => {
    const agent = new LoopAgent({name: 'root'});

    const first = new InvocationContext({
      invocationId: 'inv-1',
      agent,
      session: makeSession(),
      pluginManager: new PluginManager(),
      runConfig: {maxLlmCalls: 1},
    });
    first.incrementLlmCallCount(); // total = 1 (at limit)
    expect(() => first.incrementLlmCallCount()).toThrow();

    // A brand-new invocation context must not inherit the previous counter.
    const second = new InvocationContext({
      invocationId: 'inv-2',
      agent,
      session: makeSession(),
      pluginManager: new PluginManager(),
      runConfig: {maxLlmCalls: 1},
    });
    expect(() => second.incrementLlmCallCount()).not.toThrow();
  });

  it('enforces maxLlmCalls across a real multi-iteration LoopAgent run', async () => {
    // Reproduces the reported runaway scenario end-to-end: a LoopAgent whose
    // sub-agent makes one LLM call per iteration. Before the fix, every
    // iteration built a child context with a fresh counter, so the run made an
    // unbounded number of LLM calls and never tripped `maxLlmCalls`. With the
    // shared cost manager, the counter accumulates across iterations and the
    // limit bounds the whole run.
    const inner = new LlmCallingAgent({name: 'inner'});
    const loop = new LoopAgent({
      name: 'loop',
      subAgents: [inner],
      // Far more iterations than maxLlmCalls; the LLM-call limit — not the
      // iteration count — must stop the run.
      maxIterations: 100,
    });

    const rootContext = new InvocationContext({
      invocationId: 'inv-run',
      agent: loop,
      session: makeSession(),
      pluginManager: new PluginManager(),
      runConfig: {maxLlmCalls: 3},
    });

    const events: Event[] = [];
    const run = async () => {
      for await (const event of loop.runAsync(rootContext)) {
        events.push(event);
      }
    };

    // The 4th call across the run exceeds the limit of 3.
    await expect(run()).rejects.toThrowError(
      /Max number of llm calls limit of 3 exceeded/,
    );
    // Exactly the 3 permitted iterations produced an event before the throw,
    // proving the counter is shared across the per-iteration child contexts.
    expect(events).toHaveLength(3);
  });
});

describe('LlmCallsLimitExceededError', () => {
  it('throws LlmCallsLimitExceededError and matches isLlmCallsLimitExceededError when maxLlmCalls is exceeded', () => {
    const context = new InvocationContext({
      invocationId: 'inv-limit-err',
      agent: new LoopAgent({name: 'root'}),
      session: makeSession(),
      pluginManager: new PluginManager(),
      runConfig: {maxLlmCalls: 1},
    });

    context.incrementLlmCallCount();

    let caughtError: unknown;
    try {
      context.incrementLlmCallCount();
    } catch (e: unknown) {
      caughtError = e;
    }

    expect(caughtError).toBeInstanceOf(LlmCallsLimitExceededError);
    expect(caughtError).toBeInstanceOf(Error);
    expect(isLlmCallsLimitExceededError(caughtError)).toBe(true);
    if (isLlmCallsLimitExceededError(caughtError)) {
      expect(caughtError.name).toBe('LlmCallsLimitExceededError');
      expect(caughtError.message).toBe(
        'Max number of llm calls limit of 1 exceeded',
      );
    }
    expect(isLlmCallsLimitExceededError(new Error('other'))).toBe(false);
    expect(isLlmCallsLimitExceededError(null)).toBe(false);
    expect(isLlmCallsLimitExceededError('limit exceeded')).toBe(false);
  });
});

describe('InvocationContext services', () => {
  it('keeps the credential service passed to the constructor and to clones', () => {
    const credentialService = new InMemoryCredentialService();
    const context = new InvocationContext({
      invocationId: 'inv-credential-service',
      agent: new LoopAgent({name: 'root'}),
      session: makeSession(),
      pluginManager: new PluginManager(),
    });
    const withService = context.clone({credentialService});

    expect(context.credentialService).toBeUndefined();
    expect(withService.credentialService).toBe(credentialService);
    expect(withService.clone().credentialService).toBe(credentialService);
  });

  it('keeps the credential service passed straight to the constructor', () => {
    const credentialService = new InMemoryCredentialService();
    const context = new InvocationContext({
      invocationId: 'inv-credential-service-constructor',
      agent: new LoopAgent({name: 'root'}),
      session: makeSession(),
      pluginManager: new PluginManager(),
      credentialService,
    });

    expect(context.credentialService).toBe(credentialService);
  });
});

describe('InvocationContext realtime caches', () => {
  it('defaults inputRealtimeCache and outputRealtimeCache to undefined', () => {
    const context = new InvocationContext({
      invocationId: 'inv-realtime-default',
      agent: new LoopAgent({name: 'root'}),
      session: makeSession(),
      pluginManager: new PluginManager(),
    });

    expect(context.inputRealtimeCache).toBeUndefined();
    expect(context.outputRealtimeCache).toBeUndefined();
  });

  it('creates both caches when runConfig.saveLiveBlob is true, and shares them with a copy', () => {
    const context = new InvocationContext({
      invocationId: 'inv-realtime-save',
      agent: new LoopAgent({name: 'root'}),
      session: makeSession(),
      pluginManager: new PluginManager(),
      runConfig: {saveLiveBlob: true},
    });

    expect(context.inputRealtimeCache).toEqual([]);
    expect(context.outputRealtimeCache).toEqual([]);
    expect(context.inputRealtimeCache).not.toBe(context.outputRealtimeCache);

    const copy = context.clone();

    expect(copy.inputRealtimeCache).toBe(context.inputRealtimeCache);
    expect(copy.outputRealtimeCache).toBe(context.outputRealtimeCache);
  });

  it('does not create the caches when runConfig.saveLiveBlob is false', () => {
    const context = new InvocationContext({
      invocationId: 'inv-realtime-off',
      agent: new LoopAgent({name: 'root'}),
      session: makeSession(),
      pluginManager: new PluginManager(),
      runConfig: {saveLiveBlob: false},
    });

    expect(context.inputRealtimeCache).toBeUndefined();
    expect(context.outputRealtimeCache).toBeUndefined();
  });

  it('stores and propagates realtime caches across clone and child agent contexts', async () => {
    const inputEntry: RealtimeCacheEntry = {
      role: 'user',
      data: {mimeType: 'audio/pcm', data: 'AQID'},
      timestamp: 1000,
    };
    const outputEntry: RealtimeCacheEntry = {
      role: 'model',
      data: {mimeType: 'audio/pcm', data: 'BAUG'},
      timestamp: 2000,
    };
    const inputRealtimeCache: RealtimeCacheEntry[] = [inputEntry];
    const outputRealtimeCache: RealtimeCacheEntry[] = [outputEntry];

    let capturedChildInputCache: RealtimeCacheEntry[] | undefined;
    let capturedChildOutputCache: RealtimeCacheEntry[] | undefined;

    class CacheInspectingAgent extends BaseAgent {
      protected override async *runAsyncImpl(
        ctx: InvocationContext,
      ): AsyncGenerator<Event, void, void> {
        capturedChildInputCache = ctx.inputRealtimeCache;
        capturedChildOutputCache = ctx.outputRealtimeCache;
        yield createEvent({
          invocationId: ctx.invocationId,
          author: this.name,
          content: {role: 'model', parts: [{text: 'inspected'}]},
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

    const agent = new CacheInspectingAgent({name: 'cacheInspectingAgent'});
    const context = new InvocationContext({
      invocationId: 'inv-realtime-caches',
      agent,
      session: makeSession(),
      pluginManager: new PluginManager(),
      inputRealtimeCache,
      outputRealtimeCache,
    });

    expect(context.inputRealtimeCache).toBe(inputRealtimeCache);
    expect(context.outputRealtimeCache).toBe(outputRealtimeCache);

    const cloned = context.clone();
    expect(cloned.inputRealtimeCache).toBe(inputRealtimeCache);
    expect(cloned.outputRealtimeCache).toBe(outputRealtimeCache);

    const updatedEntry: RealtimeCacheEntry = {
      role: 'user',
      data: {mimeType: 'audio/pcm', data: 'BwgJ'},
      timestamp: 3000,
    };
    const overridden = context.clone({inputRealtimeCache: [updatedEntry]});
    expect(overridden.inputRealtimeCache).toEqual([updatedEntry]);
    expect(overridden.outputRealtimeCache).toBe(outputRealtimeCache);

    for await (const _ of agent.runAsync(context)) {
      // Consumes the single event emitted by CacheInspectingAgent.
    }

    expect(capturedChildInputCache).toBe(inputRealtimeCache);
    expect(capturedChildOutputCache).toBe(outputRealtimeCache);
  });
});

describe('InvocationContext contextCacheConfig', () => {
  it('defaults contextCacheConfig to undefined', () => {
    const context = new InvocationContext({
      invocationId: 'inv-cache-default',
      agent: new LoopAgent({name: 'root'}),
      session: makeSession(),
      pluginManager: new PluginManager(),
    });

    expect(context.contextCacheConfig).toBeUndefined();
  });

  it('normalizes contextCacheConfig and preserves it across clone and child contexts', async () => {
    let childCapturedConfig: ContextCacheConfig | undefined;

    class CacheConfigInspectingAgent extends BaseAgent {
      protected override async *runAsyncImpl(
        ctx: InvocationContext,
      ): AsyncGenerator<Event, void, void> {
        childCapturedConfig = ctx.contextCacheConfig;
        yield createEvent({
          invocationId: ctx.invocationId,
          author: this.name,
          content: {role: 'model', parts: [{text: 'ok'}]},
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

    const agent = new CacheConfigInspectingAgent({name: 'cacheInspectAgent'});
    const rawContext = new InvocationContext({
      invocationId: 'inv-cache-raw',
      agent,
      session: makeSession(),
      pluginManager: new PluginManager(),
      contextCacheConfig: {ttlSeconds: 900, minTokens: 512},
    });
    expect(rawContext.contextCacheConfig).toEqual(
      createContextCacheConfig({ttlSeconds: 900, minTokens: 512}),
    );
    expect(Object.isFrozen(rawContext.contextCacheConfig)).toBe(true);

    const expected = createContextCacheConfig({
      ttlSeconds: 900,
      minTokens: 512,
      createHttpOptions: {timeout: 5000},
    });
    const context = new InvocationContext({
      invocationId: 'inv-cache-set',
      agent,
      session: makeSession(),
      pluginManager: new PluginManager(),
      contextCacheConfig: expected,
    });

    expect(context.contextCacheConfig).toBe(expected);
    expect(Object.isFrozen(context.contextCacheConfig)).toBe(true);
    expect(context.clone().contextCacheConfig).toBe(expected);
    expect(
      context.clone({contextCacheConfig: {ttlSeconds: 300}}).contextCacheConfig,
    ).toEqual(createContextCacheConfig({ttlSeconds: 300}));
    expect(
      context.clone({contextCacheConfig: undefined}).contextCacheConfig,
    ).toBeUndefined();

    for await (const _ of agent.runAsync(context)) {
      // Consumes event emitted by CacheConfigInspectingAgent.
    }
    expect(childCapturedConfig).toBe(expected);
  });
});
