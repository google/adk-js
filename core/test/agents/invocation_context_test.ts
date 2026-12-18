/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  BaseAgent,
  BaseAgentConfig,
  type BaseTool,
  type ContextCacheConfig,
  createContextCacheConfig,
  createEvent,
  createEventActions,
  createResumabilityConfig,
  createRunConfig,
  createSession,
  Event,
  FunctionTool,
  InMemoryCredentialService,
  InvocationContext,
  isLlmCallsLimitExceededError,
  LlmAgent,
  LlmCallsLimitExceededError,
  LoopAgent,
  node,
  NodeTool,
  PluginManager,
  type RealtimeCacheEntry,
  REQUEST_CONFIRMATION_FUNCTION_CALL_NAME,
  REQUEST_CREDENTIAL_FUNCTION_CALL_NAME,
  REQUEST_INPUT_FUNCTION_CALL_NAME,
  Session,
} from '@google/adk';
import {describe, expect, it} from 'vitest';
import {z} from 'zod';
import {
  getTrailingCallPauseState,
  hasPausedTrailingEvent,
  isLastBranchEventPaused,
  PauseTracker,
} from '../../src/agents/invocation_context.js';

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

describe('InvocationContext resumability, agent states, getEvents, and pause detection', () => {
  it('exposes isResumable and preserves resumabilityConfig across clone', () => {
    const defaultCtx = new InvocationContext({
      invocationId: 'inv-res-default',
      session: createSession({id: 'sess-res-default', appName: 'res-app'}),
      pluginManager: new PluginManager(),
    });
    expect(defaultCtx.isResumable).toBe(false);

    const resumableConfig = createResumabilityConfig({isResumable: true});
    const resumableCtx = new InvocationContext({
      invocationId: 'inv-res-enabled',
      session: createSession({id: 'sess-res-enabled', appName: 'res-app'}),
      pluginManager: new PluginManager(),
      resumabilityConfig: resumableConfig,
    });
    expect(resumableCtx.isResumable).toBe(true);
    expect(resumableCtx.clone().isResumable).toBe(true);
    expect(resumableCtx.clone().resumabilityConfig).toBe(resumableConfig);
  });

  it('sets, resets, and populates invocation agent states safely', () => {
    const grandChild = new LoopAgent({name: 'grandChild'});
    const child = new LoopAgent({name: 'child', subAgents: [grandChild]});
    const root = new LoopAgent({name: 'root', subAgents: [child]});

    const ctx = new InvocationContext({
      invocationId: 'inv-states',
      agent: root,
      session: createSession({id: 'sess-states', appName: 'states-app'}),
      pluginManager: new PluginManager(),
      resumabilityConfig: createResumabilityConfig({isResumable: true}),
    });

    const sourceState = {currentSubAgent: 'child'};
    ctx.setAgentState('root', {agentState: sourceState});
    expect(ctx.agentStates['root']).toEqual({currentSubAgent: 'child'});
    expect(ctx.agentStates['root']).not.toBe(sourceState);
    expect(ctx.endOfAgents['root']).toBe(false);

    ctx.setAgentState('child', {agentState: {step: 1}});
    ctx.setAgentState('grandChild', {endOfAgent: true});
    expect(ctx.endOfAgents['grandChild']).toBe(true);
    expect(Object.hasOwn(ctx.agentStates, 'grandChild')).toBe(false);

    ctx.resetSubAgentStates('root');
    expect(Object.hasOwn(ctx.agentStates, 'root')).toBe(true);
    expect(Object.hasOwn(ctx.agentStates, 'child')).toBe(false);
    expect(Object.hasOwn(ctx.endOfAgents, 'child')).toBe(false);
    expect(Object.hasOwn(ctx.endOfAgents, 'grandChild')).toBe(false);

    // populateInvocationAgentStates replays current-invocation events and isolates copies.
    const storedState = {step: 2};
    const protoKey = '__proto__';
    const session = createSession({
      id: 'sess-populate',
      appName: 'states-app',
      events: [
        createEvent({
          invocationId: 'inv-other',
          author: 'ignoredAgent',
          actions: createEventActions({agentState: {step: 99}}),
        }),
        createEvent({
          invocationId: 'inv-pop',
          author: 'workerA',
          actions: createEventActions({agentState: storedState}),
        }),
        createEvent({
          invocationId: 'inv-pop',
          author: 'workerB',
          content: {role: 'model', parts: [{text: 'hello'}]},
        }),
        createEvent({
          invocationId: 'inv-pop',
          author: 'workerC',
          actions: createEventActions({endOfAgent: true}),
        }),
        createEvent({
          invocationId: 'inv-pop',
          author: protoKey,
          actions: createEventActions({agentState: {safe: true}}),
        }),
      ],
    });
    const popCtx = new InvocationContext({
      invocationId: 'inv-pop',
      session,
      pluginManager: new PluginManager(),
      resumabilityConfig: createResumabilityConfig({isResumable: true}),
    });
    popCtx.populateInvocationAgentStates();

    expect(popCtx.agentStates['workerA']).toEqual({step: 2});
    expect(popCtx.agentStates['workerA']).not.toBe(storedState);
    expect(popCtx.endOfAgents['workerA']).toBe(false);
    expect(popCtx.agentStates['workerB']).toEqual({});
    expect(popCtx.endOfAgents['workerB']).toBe(false);
    expect(popCtx.endOfAgents['workerC']).toBe(true);
    expect(Object.hasOwn(popCtx.agentStates, 'ignoredAgent')).toBe(false);
    expect(Object.hasOwn(popCtx.agentStates, protoKey)).toBe(true);
    expect(Object.getPrototypeOf(popCtx.agentStates)).toBe(Object.prototype);

    // Non-resumable context skips population.
    const nonResumableCtx = new InvocationContext({
      invocationId: 'inv-pop',
      session,
      pluginManager: new PluginManager(),
    });
    nonResumableCtx.populateInvocationAgentStates();
    expect(nonResumableCtx.agentStates).toEqual({});
  });

  it('filters session events by invocation, branch, descendant user branch, and branch-scoped function responses', () => {
    const e1 = createEvent({
      invocationId: 'inv-1',
      author: 'agentA',
      branch: 'branchA',
      content: {
        role: 'model',
        parts: [{functionCall: {id: 'call-a', name: 'toolA', args: {}}}],
      },
    });
    const e2 = createEvent({
      invocationId: 'inv-1',
      author: 'agentB',
      branch: 'branchB',
      content: {
        role: 'model',
        parts: [{functionCall: {id: 'call-b', name: 'toolB', args: {}}}],
      },
    });
    const e3 = createEvent({
      invocationId: 'inv-2',
      author: 'agentA',
      branch: 'branchA',
    });
    const e4 = createEvent({
      invocationId: 'inv-2',
      author: 'agentB',
      branch: 'branchB',
    });

    const ctx = new InvocationContext({
      invocationId: 'inv-1',
      branch: 'branchA',
      session: createSession({
        id: 'sess-events',
        appName: 'events-app',
        events: [e1, e2, e3, e4],
      }),
      pluginManager: new PluginManager(),
    });

    expect(ctx.getEvents()).toEqual([e1, e2, e3, e4]);
    expect(ctx.getEvents({currentInvocation: true})).toEqual([e1, e2]);
    expect(ctx.getEvents({currentBranch: true})).toEqual([e1, e3]);
    expect(
      ctx.getEvents({currentInvocation: true, currentBranch: true}),
    ).toEqual([e1]);

    // Empty session and no-match filters.
    const emptyCtx = new InvocationContext({
      invocationId: 'inv-3',
      branch: 'branchC',
      session: createSession({
        id: 'sess-empty',
        appName: 'events-app',
        events: [],
      }),
      pluginManager: new PluginManager(),
    });
    expect(emptyCtx.getEvents()).toEqual([]);

    const noMatchCtx = ctx.clone({invocationId: 'inv-3', branch: 'branchC'});
    expect(noMatchCtx.getEvents({currentInvocation: true})).toEqual([]);
    expect(noMatchCtx.getEvents({currentBranch: true})).toEqual([]);
    expect(
      noMatchCtx.getEvents({currentInvocation: true, currentBranch: true}),
    ).toEqual([]);

    // Descendant user event matching branch call is included, while cross-branch functionResponse is isolated.
    const descendantUserReply = createEvent({
      invocationId: 'inv-1',
      author: 'user',
      branch: 'branchA.toolNode@call-a',
      content: {
        role: 'user',
        parts: [
          {functionResponse: {id: 'call-a', name: 'toolA', response: {ok: 1}}},
        ],
      },
    });
    const leakedCrossBranchReply = createEvent({
      invocationId: 'inv-1',
      author: 'user',
      branch: 'branchA',
      content: {
        role: 'user',
        parts: [
          {functionResponse: {id: 'call-b', name: 'toolB', response: {ok: 2}}},
        ],
      },
    });
    const branchSession = createSession({
      id: 'sess-branch-isolation',
      appName: 'events-app',
      events: [e1, e2, descendantUserReply, leakedCrossBranchReply],
    });
    const branchCtx = new InvocationContext({
      invocationId: 'inv-1',
      branch: 'branchA',
      session: branchSession,
      pluginManager: new PluginManager(),
    });
    expect(branchCtx.getEvents({currentBranch: true})).toEqual([
      e1,
      descendantUserReply,
    ]);
  });

  it('detects when to pause an invocation and tracks unresolved calls with PauseTracker', () => {
    const longRunningEvent = createEvent({
      id: 'evt-lro-1',
      invocationId: 'inv-pause',
      author: 'agent',
      content: {
        role: 'model',
        parts: [{functionCall: {id: 'fc-lro-1', name: 'slowTool', args: {}}}],
      },
      longRunningToolIds: ['fc-lro-1'],
    });

    const resumableCtx = new InvocationContext({
      invocationId: 'inv-pause',
      session: createSession({id: 'sess-pause', appName: 'pause-app'}),
      pluginManager: new PluginManager(),
      resumabilityConfig: createResumabilityConfig({isResumable: true}),
    });
    const nonResumableCtx = new InvocationContext({
      invocationId: 'inv-pause',
      session: createSession({id: 'sess-pause', appName: 'pause-app'}),
      pluginManager: new PluginManager(),
      resumabilityConfig: createResumabilityConfig({isResumable: false}),
    });
    const defaultCtx = new InvocationContext({
      invocationId: 'inv-pause',
      session: createSession({id: 'sess-pause', appName: 'pause-app'}),
      pluginManager: new PluginManager(),
    });

    expect(resumableCtx.shouldPauseInvocation(longRunningEvent)).toBe(true);
    expect(nonResumableCtx.shouldPauseInvocation(longRunningEvent)).toBe(true);
    expect(defaultCtx.shouldPauseInvocation(longRunningEvent)).toBe(true);
    expect(
      resumableCtx.shouldPauseInvocation({
        ...longRunningEvent,
        longRunningToolIds: [],
      }),
    ).toBe(false);
    expect(
      resumableCtx.shouldPauseInvocation({
        ...longRunningEvent,
        longRunningToolIds: ['fc-other'],
      }),
    ).toBe(false);
    expect(
      resumableCtx.shouldPauseInvocation({
        ...longRunningEvent,
        content: {role: 'user', parts: [{text: 'plain text'}]},
      }),
    ).toBe(false);
    expect(
      resumableCtx.shouldPauseInvocation({...longRunningEvent, partial: true}),
    ).toBe(false);

    // Legacy adk_request_input and adk_request_credential calls pause even when
    // longRunningToolIds was omitted on serialized events.
    const legacyRequestInputEvent = createEvent({
      id: 'evt-legacy-input',
      invocationId: 'inv-pause',
      author: 'agent',
      content: {
        role: 'model',
        parts: [
          {
            functionCall: {
              id: 'fc-legacy-input',
              name: REQUEST_INPUT_FUNCTION_CALL_NAME,
              args: {},
            },
          },
        ],
      },
    });
    const legacyRequestCredentialEvent = createEvent({
      id: 'evt-legacy-cred',
      invocationId: 'inv-pause',
      author: 'agent',
      content: {
        role: 'model',
        parts: [
          {
            functionCall: {
              id: 'fc-legacy-cred',
              name: REQUEST_CREDENTIAL_FUNCTION_CALL_NAME,
              args: {},
            },
          },
        ],
      },
    });
    expect(resumableCtx.shouldPauseInvocation(legacyRequestInputEvent)).toBe(
      true,
    );
    expect(nonResumableCtx.shouldPauseInvocation(legacyRequestInputEvent)).toBe(
      true,
    );
    expect(
      resumableCtx.shouldPauseInvocation({
        ...legacyRequestInputEvent,
        partial: true,
      }),
    ).toBe(false);
    expect(
      resumableCtx.shouldPauseInvocation(legacyRequestCredentialEvent),
    ).toBe(true);
    expect(
      nonResumableCtx.shouldPauseInvocation(legacyRequestCredentialEvent),
    ).toBe(true);
    expect(
      nonResumableCtx.shouldPauseInvocation({
        ...legacyRequestCredentialEvent,
        partial: true,
      }),
    ).toBe(false);

    // Resolved by a later user event on a sub-branch whose run ID matches fc-lro-1.
    const subBranchEvents = [
      longRunningEvent,
      createEvent({
        invocationId: 'inv-pause',
        author: 'user',
        branch: 'agent.nodeTool@fc-lro-1',
        content: {role: 'user', parts: [{text: 'resumed input'}]},
      }),
    ];
    const subBranchCtx = new InvocationContext({
      invocationId: 'inv-pause',
      session: createSession({
        id: 'sess-sub-branch',
        appName: 'pause-app',
        events: subBranchEvents,
      }),
      pluginManager: new PluginManager(),
      resumabilityConfig: createResumabilityConfig({isResumable: true}),
    });
    const subBranchNonResumableCtx = new InvocationContext({
      invocationId: 'inv-pause',
      session: createSession({
        id: 'sess-sub-branch-non-resumable',
        appName: 'pause-app',
        events: subBranchEvents,
      }),
      pluginManager: new PluginManager(),
      resumabilityConfig: createResumabilityConfig({isResumable: false}),
    });
    expect(subBranchCtx.shouldPauseInvocation(longRunningEvent)).toBe(false);
    expect(
      subBranchNonResumableCtx.shouldPauseInvocation(longRunningEvent),
    ).toBe(false);

    // PauseTracker pauses only for resumable contexts and clears synchronously completed NodeTool calls.
    const nonResumableTracker = new PauseTracker();
    nonResumableTracker.observe(nonResumableCtx, longRunningEvent);
    expect(nonResumableTracker.shouldPause).toBe(false);

    const defaultTracker = new PauseTracker();
    defaultTracker.observe(defaultCtx, longRunningEvent);
    expect(defaultTracker.shouldPause).toBe(false);

    const tracker = new PauseTracker();
    tracker.observe(resumableCtx, longRunningEvent);
    expect(tracker.shouldPause).toBe(true);

    const childCtx = resumableCtx.clone({branch: 'child'});
    childCtx.markCompletedNodeToolCall('fc-lro-1');
    expect(resumableCtx.shouldPauseInvocation(longRunningEvent)).toBe(false);
    expect(tracker.shouldPause).toBe(false);

    nonResumableCtx.markCompletedNodeToolCall('fc-lro-1');
    expect(nonResumableCtx.shouldPauseInvocation(longRunningEvent)).toBe(false);
  });

  it('detects paused trailing events across single, mixed, pending, user-resolved, and descendant-branch LROs', () => {
    const lroCall = createEvent({
      id: 'evt-lro-call',
      invocationId: 'inv-trail',
      author: 'worker',
      content: {
        role: 'model',
        parts: [
          {functionCall: {id: 'fast-1', name: 'fastTool', args: {}}},
          {functionCall: {id: 'lro-1', name: 'slowTool', args: {}}},
        ],
      },
      longRunningToolIds: ['lro-1'],
    });
    const agentFastResponse = createEvent({
      id: 'evt-agent-fast-resp',
      invocationId: 'inv-trail',
      author: 'worker',
      content: {
        role: 'user',
        parts: [
          {
            functionResponse: {
              id: 'fast-1',
              name: 'fastTool',
              response: {ok: true},
            },
          },
        ],
      },
    });
    const agentPendingLroResponse = createEvent({
      id: 'evt-agent-pending-resp',
      invocationId: 'inv-trail',
      author: 'worker',
      content: {
        role: 'user',
        parts: [
          {
            functionResponse: {
              id: 'lro-1',
              name: 'slowTool',
              response: {status: 'pending'},
            },
          },
        ],
      },
    });
    const userLroAnswer = createEvent({
      id: 'evt-user-lro-answer',
      invocationId: 'inv-trail',
      author: 'user',
      content: {
        role: 'user',
        parts: [
          {
            functionResponse: {
              id: 'lro-1',
              name: 'slowTool',
              response: {status: 'done'},
            },
          },
        ],
      },
    });

    const makeCtx = (events: Event[], isResumable = true, branch?: string) =>
      new InvocationContext({
        invocationId: 'inv-trail',
        branch,
        session: createSession({
          id: 'sess-trail',
          appName: 'trail-app',
          events,
        }),
        pluginManager: new PluginManager(),
        resumabilityConfig: createResumabilityConfig({isResumable}),
      });

    // Non-resumable invocations never pause.
    expect(hasPausedTrailingEvent(makeCtx([lroCall], false))).toBe(false);
    expect(isLastBranchEventPaused(makeCtx([lroCall], false))).toBe(false);

    // Trailing LRO at -1, mixed fast-tool response at -1, and pending agent response at -1 all stay paused.
    expect(hasPausedTrailingEvent(makeCtx([lroCall]))).toBe(true);
    expect(hasPausedTrailingEvent(makeCtx([lroCall, agentFastResponse]))).toBe(
      true,
    );
    expect(
      hasPausedTrailingEvent(makeCtx([lroCall, agentPendingLroResponse])),
    ).toBe(true);

    // User-authored functionResponse matching the unresolved LRO resolves the pause.
    expect(hasPausedTrailingEvent(makeCtx([lroCall, userLroAnswer]))).toBe(
      false,
    );
    expect(
      hasPausedTrailingEvent(
        makeCtx([lroCall, agentFastResponse, userLroAnswer]),
      ),
    ).toBe(false);

    // Partially answered multi-LRO stays paused until every unresolved ID is answered.
    const twoLroCall = createEvent({
      id: 'evt-two-lro',
      invocationId: 'inv-trail',
      author: 'worker',
      content: {
        role: 'model',
        parts: [
          {functionCall: {id: 'lro-1', name: 'slowA', args: {}}},
          {functionCall: {id: 'lro-2', name: 'slowB', args: {}}},
        ],
      },
      longRunningToolIds: ['lro-1', 'lro-2'],
    });
    expect(hasPausedTrailingEvent(makeCtx([twoLroCall, userLroAnswer]))).toBe(
      true,
    );

    // Descendant branch ending on [lroCall, agentPendingLroResponse] pauses the ancestor context.
    const branchLroCall = {...lroCall, branch: 'par.worker'};
    const branchPendingResp = {
      ...agentPendingLroResponse,
      branch: 'par.worker',
    };
    expect(
      isLastBranchEventPaused(makeCtx([branchLroCall, branchPendingResp])),
    ).toBe(true);
    expect(
      isLastBranchEventPaused(
        makeCtx([branchLroCall, branchPendingResp, userLroAnswer]),
      ),
    ).toBe(false);

    // Partially answered mixed [fast-1, lro-1, lro-2] keeps call at -3 paused until lro-2 is answered.
    const mixedThreeCall = createEvent({
      id: 'evt-mixed-three',
      invocationId: 'inv-trail',
      author: 'worker',
      content: {
        role: 'model',
        parts: [
          {functionCall: {id: 'fast-1', name: 'fastTool', args: {}}},
          {functionCall: {id: 'lro-1', name: 'slowA', args: {}}},
          {functionCall: {id: 'lro-2', name: 'slowB', args: {}}},
        ],
      },
      longRunningToolIds: ['lro-1', 'lro-2'],
    });
    const userSecondLroAnswer = createEvent({
      id: 'evt-user-lro-2-answer',
      invocationId: 'inv-trail',
      author: 'user',
      content: {
        role: 'user',
        parts: [
          {
            functionResponse: {
              id: 'lro-2',
              name: 'slowB',
              response: {status: 'done'},
            },
          },
        ],
      },
    });
    expect(
      getTrailingCallPauseState(makeCtx([mixedThreeCall, agentFastResponse])),
    ).toEqual({isPaused: true, hasUserEventAfterCall: false});
    expect(
      getTrailingCallPauseState(
        makeCtx([mixedThreeCall, agentFastResponse, userLroAnswer]),
      ),
    ).toEqual({isPaused: true, hasUserEventAfterCall: true});
    expect(
      hasPausedTrailingEvent(
        makeCtx([
          mixedThreeCall,
          agentFastResponse,
          userLroAnswer,
          userSecondLroAnswer,
        ]),
      ),
    ).toBe(false);

    // Backward scan skips partial/contentless events but stops at an earlier non-partial model turn response.
    const partialModelChunk = createEvent({
      id: 'evt-partial-text',
      invocationId: 'inv-trail',
      author: 'worker',
      partial: true,
      content: {role: 'model', parts: [{text: 'streaming...'}]},
    });
    const stateOnlyEvent = createEvent({
      id: 'evt-state-only',
      invocationId: 'inv-trail',
      author: 'worker',
      actions: createEventActions({stateDelta: {step: 1}}),
    });
    const completedModelTurn = createEvent({
      id: 'evt-model-text-turn',
      invocationId: 'inv-trail',
      author: 'worker',
      content: {role: 'model', parts: [{text: 'Completed turn'}]},
    });
    const laterUserText = createEvent({
      id: 'evt-user-followup',
      invocationId: 'inv-trail',
      author: 'user',
      content: {role: 'user', parts: [{text: 'next question'}]},
    });
    expect(
      hasPausedTrailingEvent(
        makeCtx([lroCall, partialModelChunk, stateOnlyEvent]),
      ),
    ).toBe(true);
    expect(
      hasPausedTrailingEvent(
        makeCtx([lroCall, completedModelTurn, laterUserText]),
      ),
    ).toBe(false);

    // Plain-text confirmation resolves adk_request_confirmation once the agent
    // or user emits the pinned call response.
    const gateCall = createEvent({
      id: 'evt-gate-call',
      invocationId: 'inv-trail',
      author: 'worker',
      content: {
        role: 'user',
        parts: [
          {
            functionCall: {
              id: 'gate-1',
              name: REQUEST_CONFIRMATION_FUNCTION_CALL_NAME,
              args: {
                originalFunctionCall: {
                  id: 'orig-1',
                  name: 'deleteFile',
                  args: {path: '/tmp/a'},
                },
              },
            },
          },
        ],
      },
      longRunningToolIds: ['gate-1'],
    });
    const userPlainYes = createEvent({
      id: 'evt-user-yes',
      invocationId: 'inv-trail',
      author: 'user',
      content: {role: 'user', parts: [{text: 'yes'}]},
    });
    const agentPinnedResponse = createEvent({
      id: 'evt-agent-pinned-resp',
      invocationId: 'inv-trail',
      author: 'worker',
      content: {
        role: 'user',
        parts: [
          {
            functionResponse: {
              id: 'orig-1',
              name: 'deleteFile',
              response: {deleted: '/tmp/a'},
            },
          },
        ],
      },
    });
    const userPinnedResponse = createEvent({
      id: 'evt-user-pinned-resp',
      invocationId: 'inv-trail',
      author: 'user',
      content: {
        role: 'user',
        parts: [
          {
            functionResponse: {
              id: 'orig-1',
              name: 'deleteFile',
              response: {deleted: '/tmp/a'},
            },
          },
        ],
      },
    });
    const userGateApproval = createEvent({
      id: 'evt-user-gate-approval',
      invocationId: 'inv-trail',
      author: 'user',
      content: {
        role: 'user',
        parts: [
          {
            functionResponse: {
              id: 'gate-1',
              name: REQUEST_CONFIRMATION_FUNCTION_CALL_NAME,
              response: {confirmed: true},
            },
          },
        ],
      },
    });
    expect(
      getTrailingCallPauseState(makeCtx([gateCall, userPlainYes])),
    ).toEqual({isPaused: true, hasUserEventAfterCall: true});
    // Answering gate-1 structurally still stays paused until orig-1 receives a response.
    expect(
      getTrailingCallPauseState(makeCtx([gateCall, userGateApproval])),
    ).toEqual({isPaused: true, hasUserEventAfterCall: true});
    expect(
      hasPausedTrailingEvent(
        makeCtx([gateCall, userPlainYes, agentPinnedResponse]),
      ),
    ).toBe(false);
    expect(
      getTrailingCallPauseState(
        makeCtx([gateCall, userGateApproval, agentPinnedResponse]),
      ),
    ).toEqual({isPaused: false, hasUserEventAfterCall: true});
    expect(
      getTrailingCallPauseState(
        makeCtx([gateCall, userPlainYes, userPinnedResponse]),
      ),
    ).toEqual({isPaused: false, hasUserEventAfterCall: true});

    // Mixed earlier LRO plus later confirmation gate stays paused after gate
    // approval until the earlier LRO is also answered; an earlier LRO answered
    // before a later trailing LRO reports hasUserEventAfterCall: false.
    const mixedConfirmAndLroCall = createEvent({
      id: 'evt-mixed-confirm-lro',
      invocationId: 'inv-trail',
      author: 'worker',
      content: {
        role: 'model',
        parts: [
          {
            functionCall: {
              id: 'orig-1',
              name: 'deleteFile',
              args: {path: '/tmp/a'},
            },
          },
          {functionCall: {id: 'lro-2', name: 'slowB', args: {}}},
        ],
      },
      longRunningToolIds: ['lro-2'],
    });
    expect(
      hasPausedTrailingEvent(
        makeCtx([
          mixedConfirmAndLroCall,
          gateCall,
          userGateApproval,
          agentPinnedResponse,
        ]),
      ),
    ).toBe(true);
    expect(
      hasPausedTrailingEvent(
        makeCtx([
          mixedConfirmAndLroCall,
          gateCall,
          userGateApproval,
          agentPinnedResponse,
          userSecondLroAnswer,
        ]),
      ),
    ).toBe(false);
    const secondLroCall = createEvent({
      id: 'evt-second-lro',
      invocationId: 'inv-trail',
      author: 'worker',
      content: {
        role: 'model',
        parts: [{functionCall: {id: 'lro-2', name: 'slowB', args: {}}}],
      },
      longRunningToolIds: ['lro-2'],
    });
    expect(
      getTrailingCallPauseState(
        makeCtx([lroCall, userLroAnswer, secondLroCall]),
      ),
    ).toEqual({isPaused: true, hasUserEventAfterCall: false});

    // Completed NodeTool call clears its sub-branch in isLastBranchEventPaused,
    // both via in-memory markCompletedNodeToolCall and via an ancestor-branch
    // functionResponse in a fresh InvocationContext.
    const nodeToolBranchInterrupt = createEvent({
      id: 'evt-node-int',
      invocationId: 'inv-trail',
      author: 'researchNode',
      branch: 'par.worker.researchNode@fc-node-1',
      content: {
        role: 'model',
        parts: [
          {
            functionCall: {
              id: 'int-1',
              name: 'adk_request_input',
              args: {prompt: 'region?'},
            },
          },
        ],
      },
      longRunningToolIds: ['int-1'],
    });
    const branchCtx = makeCtx([nodeToolBranchInterrupt, userPlainYes]);
    expect(isLastBranchEventPaused(branchCtx)).toBe(true);
    branchCtx.markCompletedNodeToolCall('fc-node-1');
    expect(isLastBranchEventPaused(branchCtx)).toBe(false);

    const parentNodeCall = createEvent({
      id: 'evt-parent-node-call',
      invocationId: 'inv-trail',
      author: 'worker',
      branch: 'par.worker',
      content: {
        role: 'model',
        parts: [
          {
            functionCall: {
              id: 'fc-node-1',
              name: 'researchNode',
              args: {topic: 'kelp'},
            },
          },
        ],
      },
      longRunningToolIds: ['fc-node-1'],
    });
    const parentNodeResponse = createEvent({
      id: 'evt-parent-node-resp',
      invocationId: 'inv-trail',
      author: 'worker',
      branch: 'par.worker',
      content: {
        role: 'user',
        parts: [
          {
            functionResponse: {
              id: 'fc-node-1',
              name: 'researchNode',
              response: {result: null},
            },
          },
        ],
      },
    });
    const freshAfterPlainResumeCtx = makeCtx([
      parentNodeCall,
      nodeToolBranchInterrupt,
      userPlainYes,
      parentNodeResponse,
    ]);
    expect(isLastBranchEventPaused(freshAfterPlainResumeCtx)).toBe(false);
    expect(
      hasPausedTrailingEvent(
        freshAfterPlainResumeCtx.clone({branch: 'par.worker'}),
      ),
    ).toBe(false);

    // Denied confirmation on a long-running requireConfirmation tool resolves
    // both the gate and original call once the agent emits the rejection
    // response, while approved-and-pending responses stay paused for user input.
    const origLroCall = createEvent({
      id: 'evt-orig-lro-call',
      invocationId: 'inv-trail',
      author: 'worker',
      content: {
        role: 'model',
        parts: [
          {
            functionCall: {
              id: 'orig-1',
              name: 'slowDelete',
              args: {path: '/tmp/a'},
            },
          },
        ],
      },
      longRunningToolIds: ['orig-1'],
    });
    const userGateDenial = createEvent({
      id: 'evt-user-gate-denial',
      invocationId: 'inv-trail',
      author: 'user',
      content: {
        role: 'user',
        parts: [
          {
            functionResponse: {
              id: 'gate-1',
              name: REQUEST_CONFIRMATION_FUNCTION_CALL_NAME,
              response: {confirmed: false},
            },
          },
        ],
      },
    });
    const userPlainNo = createEvent({
      id: 'evt-user-no',
      invocationId: 'inv-trail',
      author: 'user',
      content: {role: 'user', parts: [{text: 'no'}]},
    });
    const agentRejectionResponse = createEvent({
      id: 'evt-agent-rejection',
      invocationId: 'inv-trail',
      author: 'worker',
      content: {
        role: 'user',
        parts: [
          {
            functionResponse: {
              id: 'orig-1',
              name: 'slowDelete',
              response: {error: 'This tool call is rejected.'},
            },
          },
        ],
      },
    });
    const agentPendingOrigResponse = createEvent({
      id: 'evt-agent-pending-orig',
      invocationId: 'inv-trail',
      author: 'worker',
      content: {
        role: 'user',
        parts: [
          {
            functionResponse: {
              id: 'orig-1',
              name: 'slowDelete',
              response: {status: 'pending'},
            },
          },
        ],
      },
    });
    expect(
      getTrailingCallPauseState(
        makeCtx([
          origLroCall,
          gateCall,
          userGateDenial,
          agentRejectionResponse,
        ]),
      ),
    ).toEqual({isPaused: false, hasUserEventAfterCall: true});
    expect(
      getTrailingCallPauseState(
        makeCtx([origLroCall, gateCall, userPlainNo, agentRejectionResponse]),
      ),
    ).toEqual({isPaused: false, hasUserEventAfterCall: true});
    expect(
      getTrailingCallPauseState(
        new InvocationContext({
          invocationId: 'inv-trail',
          session: createSession({
            id: 'sess-trail-plain-off',
            appName: 'trail-app',
            events: [
              origLroCall,
              gateCall,
              userPlainNo,
              agentRejectionResponse,
            ],
          }),
          pluginManager: new PluginManager(),
          resumabilityConfig: createResumabilityConfig({isResumable: true}),
          runConfig: createRunConfig({plainTextToolConfirmation: false}),
        }),
      ),
    ).toEqual({isPaused: false, hasUserEventAfterCall: true});
    expect(
      getTrailingCallPauseState(
        makeCtx([
          origLroCall,
          gateCall,
          userGateApproval,
          agentPendingOrigResponse,
        ]),
      ),
    ).toEqual({isPaused: true, hasUserEventAfterCall: true});
    expect(
      getTrailingCallPauseState(
        makeCtx([
          origLroCall,
          gateCall,
          userPlainYes,
          agentPendingOrigResponse,
        ]),
      ),
    ).toEqual({isPaused: true, hasUserEventAfterCall: true});

    // Pre-gate placeholder responses emitted alongside settled parallel tools
    // must not clear the gate or original LRO before post-gate resumption.
    const mixedPreGateCall = createEvent({
      id: 'evt-mixed-pre-gate',
      invocationId: 'inv-trail',
      author: 'worker',
      content: {
        role: 'model',
        parts: [
          {functionCall: {id: 'fast-1', name: 'fastTool', args: {}}},
          {
            functionCall: {
              id: 'orig-1',
              name: 'slowDelete',
              args: {path: '/tmp/a'},
            },
          },
        ],
      },
      longRunningToolIds: ['orig-1'],
    });
    const preGateResponse = createEvent({
      id: 'evt-pre-gate-resp',
      invocationId: 'inv-trail',
      author: 'worker',
      content: {
        role: 'user',
        parts: [
          {
            functionResponse: {
              id: 'fast-1',
              name: 'fastTool',
              response: {ok: true},
            },
          },
          {
            functionResponse: {
              id: 'orig-1',
              name: 'slowDelete',
              response: {
                error:
                  'This tool call requires confirmation, please approve or reject.',
              },
            },
          },
        ],
      },
    });
    expect(
      getTrailingCallPauseState(
        makeCtx([mixedPreGateCall, preGateResponse, gateCall]),
      ),
    ).toEqual({isPaused: true, hasUserEventAfterCall: false});
    expect(
      getTrailingCallPauseState(
        makeCtx([
          mixedPreGateCall,
          preGateResponse,
          gateCall,
          userGateApproval,
        ]),
      ),
    ).toEqual({isPaused: true, hasUserEventAfterCall: true});

    // A silent NodeTool emitting zero sub-branch events still resolves across
    // fresh InvocationContexts when context.agent exposes that NodeTool.
    const silentNode = node(() => undefined, {
      name: 'silentNode',
      inputSchema: z.object({topic: z.string()}),
    });
    const silentNodeAgentWithWrapper = new LlmAgent({
      name: 'worker',
      tools: [new NodeTool(silentNode)],
    });
    const silentNodeAgentWithBareNode = new LlmAgent({
      name: 'worker',
      tools: [silentNode],
    });
    const silentNodeAndLroCall = createEvent({
      id: 'evt-silent-node-lro',
      invocationId: 'inv-trail',
      author: 'worker',
      content: {
        role: 'model',
        parts: [
          {
            functionCall: {
              id: 'fc-silent-node',
              name: 'silentNode',
              args: {topic: 'kelp'},
            },
          },
          {functionCall: {id: 'lro-1', name: 'slowA', args: {}}},
        ],
      },
      longRunningToolIds: ['fc-silent-node', 'lro-1'],
    });
    const agentSilentNodeResponse = createEvent({
      id: 'evt-silent-node-resp',
      invocationId: 'inv-trail',
      author: 'worker',
      content: {
        role: 'user',
        parts: [
          {
            functionResponse: {
              id: 'fc-silent-node',
              name: 'silentNode',
              response: {result: null},
            },
          },
        ],
      },
    });
    const silentNodeEvents = [
      silentNodeAndLroCall,
      agentSilentNodeResponse,
      userLroAnswer,
    ];
    expect(hasPausedTrailingEvent(makeCtx(silentNodeEvents))).toBe(true);
    expect(
      hasPausedTrailingEvent(
        new InvocationContext({
          invocationId: 'inv-trail',
          agent: silentNodeAgentWithWrapper,
          session: createSession({
            id: 'sess-silent-node',
            appName: 'trail-app',
            events: silentNodeEvents,
          }),
          pluginManager: new PluginManager(),
          resumabilityConfig: createResumabilityConfig({isResumable: true}),
        }),
      ),
    ).toBe(false);
    expect(
      hasPausedTrailingEvent(
        new InvocationContext({
          invocationId: 'inv-trail',
          agent: silentNodeAgentWithBareNode,
          session: createSession({
            id: 'sess-silent-node-bare',
            appName: 'trail-app',
            events: silentNodeEvents,
          }),
          pluginManager: new PluginManager(),
          resumabilityConfig: createResumabilityConfig({isResumable: true}),
        }),
      ),
    ).toBe(false);

    // Content-less stateDelta-only user events do not count as user replies in
    // getTrailingCallPauseState and do not mask a preceding plain-text denial.
    const stateDeltaOnlyUserEvent = createEvent({
      id: 'evt-user-state-delta-only',
      invocationId: 'inv-trail',
      author: 'user',
      actions: createEventActions({stateDelta: {note: 'metadata'}}),
    });
    expect(
      getTrailingCallPauseState(makeCtx([lroCall, stateDeltaOnlyUserEvent])),
    ).toEqual({isPaused: true, hasUserEventAfterCall: false});
    expect(
      getTrailingCallPauseState(
        makeCtx([
          origLroCall,
          gateCall,
          userPlainNo,
          stateDeltaOnlyUserEvent,
          agentRejectionResponse,
        ]),
      ),
    ).toEqual({isPaused: false, hasUserEventAfterCall: true});
  });

  it('resets states of sibling and nested sub-agents without clearing root state or failing on missing agents', () => {
    const subSubAgent1 = new LoopAgent({name: 'subSubAgent1'});
    const subAgent1 = new LoopAgent({
      name: 'subAgent1',
      subAgents: [subSubAgent1],
    });
    const subAgent2 = new LoopAgent({name: 'subAgent2'});
    const rootAgent = new LoopAgent({
      name: 'rootAgent',
      subAgents: [subAgent1, subAgent2],
    });

    const ctx = new InvocationContext({
      invocationId: 'inv-reset-sub',
      agent: rootAgent,
      session: createSession({id: 'sess-reset-sub', appName: 'states-app'}),
      pluginManager: new PluginManager(),
      resumabilityConfig: createResumabilityConfig({isResumable: true}),
    });

    ctx.setAgentState('rootAgent', {agentState: {step: 0}});
    ctx.setAgentState('subAgent1', {agentState: {step: 1}});
    ctx.setAgentState('subAgent2', {endOfAgent: true});
    ctx.setAgentState('subSubAgent1', {agentState: {step: 2}});

    ctx.resetSubAgentStates('rootAgent');

    expect(Object.hasOwn(ctx.agentStates, 'rootAgent')).toBe(true);
    expect(Object.hasOwn(ctx.agentStates, 'subAgent1')).toBe(false);
    expect(Object.hasOwn(ctx.endOfAgents, 'subAgent1')).toBe(false);
    expect(Object.hasOwn(ctx.agentStates, 'subAgent2')).toBe(false);
    expect(Object.hasOwn(ctx.endOfAgents, 'subAgent2')).toBe(false);
    expect(Object.hasOwn(ctx.agentStates, 'subSubAgent1')).toBe(false);
    expect(Object.hasOwn(ctx.endOfAgents, 'subSubAgent1')).toBe(false);

    ctx.setAgentState('rootAgent', {agentState: {step: 3}});
    ctx.resetSubAgentStates('unknownAgent');
    expect(ctx.agentStates['rootAgent']).toEqual({step: 3});

    const agentLessCtx = new InvocationContext({
      invocationId: 'inv-no-agent',
      session: createSession({id: 'sess-no-agent', appName: 'states-app'}),
      pluginManager: new PluginManager(),
      resumabilityConfig: createResumabilityConfig({isResumable: true}),
    });
    expect(() => agentLessCtx.resetSubAgentStates('rootAgent')).not.toThrow();
  });

  it('excludes rewound events from getEvents, getUnresolvedLongRunningCallIds, and pause-state helpers', () => {
    const inv1Call = createEvent({
      id: 'evt-inv1-call',
      invocationId: 'inv-1',
      author: 'worker',
      branch: 'branchA',
      content: {
        role: 'model',
        parts: [{functionCall: {id: 'fc-lro-1', name: 'longTask', args: {}}}],
      },
      longRunningToolIds: ['fc-lro-1'],
    });
    const inv2BranchCall = createEvent({
      id: 'evt-inv2-branch-call',
      invocationId: 'inv-2',
      author: 'worker',
      branch: 'branchA',
      content: {
        role: 'model',
        parts: [{functionCall: {id: 'fc-rewound', name: 'toolA', args: {}}}],
      },
    });
    const inv2EndOfAgent = createEvent({
      id: 'evt-inv2-end',
      invocationId: 'inv-1',
      author: 'worker',
      branch: 'branchA',
      content: {role: 'model', parts: [{text: 'completed wrong'}]},
      actions: createEventActions({endOfAgent: true}),
    });
    const inv2SubBranchUser = createEvent({
      id: 'evt-inv2-sub-user',
      invocationId: 'inv-2',
      author: 'user',
      branch: 'agent.nodeTool@fc-lro-1',
      content: {role: 'user', parts: [{text: 'rewound sub-branch input'}]},
    });
    const rewindMarker = createEvent({
      id: 'evt-rewind-marker',
      invocationId: 'inv-rewind',
      author: 'user',
      actions: createEventActions({rewindBeforeInvocationId: 'inv-2'}),
    });
    const inv3UserResponseForRewoundCall = createEvent({
      id: 'evt-inv3-user-fr',
      invocationId: 'inv-3',
      author: 'user',
      branch: 'branchA',
      content: {
        role: 'user',
        parts: [
          {
            functionResponse: {
              id: 'fc-rewound',
              name: 'toolA',
              response: {ok: true},
            },
          },
        ],
      },
    });

    const ctx = new InvocationContext({
      invocationId: 'inv-1',
      branch: 'branchA',
      session: createSession({
        id: 'sess-rewind-ctx',
        appName: 'rewind-ctx-app',
        events: [
          inv1Call,
          inv2BranchCall,
          inv2EndOfAgent,
          inv2SubBranchUser,
          rewindMarker,
          inv3UserResponseForRewoundCall,
        ],
      }),
      pluginManager: new PluginManager(),
      resumabilityConfig: createResumabilityConfig({isResumable: true}),
    });

    expect(ctx.getEvents()).toEqual([inv1Call, inv3UserResponseForRewoundCall]);
    expect(ctx.getEvents({currentInvocation: true})).toEqual([inv1Call]);
    expect(ctx.getEvents({currentBranch: true})).toEqual([inv1Call]);
    expect(
      ctx.getEvents({currentInvocation: true, currentBranch: true}),
    ).toEqual([inv1Call]);

    ctx.populateInvocationAgentStates();
    expect(Object.hasOwn(ctx.endOfAgents, 'worker')).toBe(true);
    expect(ctx.endOfAgents['worker']).toBe(false);

    expect(ctx.getUnresolvedLongRunningCallIds(inv1Call)).toEqual(['fc-lro-1']);
    expect(ctx.shouldPauseInvocation(inv1Call)).toBe(true);

    const rootCtx = ctx.clone({branch: undefined});
    expect(getTrailingCallPauseState(ctx)).toEqual({
      isPaused: true,
      hasUserEventAfterCall: false,
    });
    expect(hasPausedTrailingEvent(ctx)).toBe(true);
    expect(isLastBranchEventPaused(rootCtx)).toBe(true);
  });

  it('manages canonicalToolsCache defaults, clone clearing on agent change, and child context isolation', async () => {
    const toolA = new FunctionTool({
      name: 'toolA',
      description: 'Tool A',
      execute: () => ({ok: true}),
    });
    const toolB = new FunctionTool({
      name: 'toolB',
      description: 'Tool B',
      execute: () => ({ok: true}),
    });
    let observedChildCache: BaseTool[] | undefined = [toolA];

    class CacheObserverAgent extends BaseAgent {
      protected override async *runAsyncImpl(
        context: InvocationContext,
      ): AsyncGenerator<Event, void, void> {
        observedChildCache = context.canonicalToolsCache;
        yield createEvent({
          invocationId: context.invocationId,
          author: this.name,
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

    const agentA = new LlmAgent({name: 'agentA'});
    const agentB = new LlmAgent({name: 'agentB'});
    const childObserver = new CacheObserverAgent({name: 'childObserver'});

    const emptyCtx = new InvocationContext({
      invocationId: 'inv-cache-default',
      agent: agentA,
      session: makeSession(),
      pluginManager: new PluginManager(),
    });
    expect(emptyCtx.canonicalToolsCache).toBeUndefined();

    const cachedTools: BaseTool[] = [toolA];
    const cachedCtx = new InvocationContext({
      invocationId: 'inv-cache-populated',
      agent: agentA,
      session: makeSession(),
      pluginManager: new PluginManager(),
      canonicalToolsCache: cachedTools,
    });
    expect(cachedCtx.canonicalToolsCache).toBe(cachedTools);
    expect(cachedCtx.clone().canonicalToolsCache).toBe(cachedTools);
    expect(cachedCtx.clone({agent: agentA}).canonicalToolsCache).toBe(
      cachedTools,
    );
    expect(
      cachedCtx.clone({agent: agentB}).canonicalToolsCache,
    ).toBeUndefined();
    expect(
      cachedCtx.clone({agent: agentB, canonicalToolsCache: [toolB]})
        .canonicalToolsCache,
    ).toEqual([toolB]);

    for await (const _ of childObserver.runAsync(cachedCtx)) {
      // drain
    }
    expect(observedChildCache).toBeUndefined();
  });
});
