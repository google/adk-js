/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  BaseAgent,
  BaseAgentConfig,
  Event,
  InMemoryCredentialService,
  InvocationContext,
  LlmCallsLimitExceededError,
  LoopAgent,
  PluginManager,
  type RealtimeCacheEntry,
  Session,
  createBaseAgentState,
  createEvent,
  createLoopAgentState,
  createResumabilityConfig,
  createSequentialAgentState,
  isLlmCallsLimitExceededError,
} from '@google/adk';
import {afterEach, describe, expect, it, vi} from 'vitest';
import {PauseTracker} from '../../src/agents/invocation_context.js';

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

  describe('resumability and agent states', () => {
    afterEach(() => {
      vi.restoreAllMocks();
    });

    class MinimalAgent extends BaseAgent {
      protected override async *runAsyncImpl(): AsyncGenerator<
        Event,
        void,
        void
      > {
        yield* [];
      }
      protected override async *runLiveImpl(): AsyncGenerator<
        Event,
        void,
        void
      > {
        yield* [];
      }
    }

    it('exposes isResumable based on resumabilityConfig and clones across contexts', () => {
      const agent = new MinimalAgent({name: 'root'});
      const nonResumable = new InvocationContext({
        invocationId: 'inv-1',
        agent,
        session: makeSession(),
        pluginManager: new PluginManager(),
      });
      expect(nonResumable.isResumable).toBe(false);

      const resumable = nonResumable.clone({
        resumabilityConfig: createResumabilityConfig({isResumable: true}),
      });
      expect(resumable.isResumable).toBe(true);
      expect(resumable.clone().isResumable).toBe(true);
    });

    it('manages agentStates, resetSubAgentStates, and populateInvocationAgentStates', () => {
      const grandChild = new MinimalAgent({name: 'grandChild'});
      const child = new MinimalAgent({
        name: 'child',
        subAgents: [grandChild],
      });
      const root = new MinimalAgent({
        name: 'root',
        subAgents: [child],
      });
      const session = makeSession();
      session.events.push(
        createEvent({
          invocationId: 'inv-other',
          author: 'unrelated',
          content: {role: 'model', parts: [{text: 'skip'}]},
        }),
        createEvent({
          invocationId: 'inv-pop',
          author: 'root',
          content: {role: 'model', parts: [{text: 'started'}]},
        }),
        createEvent({
          invocationId: 'inv-pop',
          author: 'child',
          actions: {agentState: {step: 1}, endOfAgent: true},
        }),
        createEvent({
          invocationId: 'inv-pop',
          author: 'grandChild',
          content: {role: 'model', parts: [{text: 'done'}]},
        }),
      );

      const ctx = new InvocationContext({
        invocationId: 'inv-pop',
        agent: root,
        session,
        pluginManager: new PluginManager(),
        resumabilityConfig: createResumabilityConfig({isResumable: true}),
      });

      ctx.populateInvocationAgentStates();
      expect(ctx.agentStates['root']).toEqual(createBaseAgentState());
      expect(ctx.endOfAgents['root']).toBe(false);
      expect(ctx.endOfAgents['child']).toBe(true);
      expect(ctx.agentStates['child']).toBeUndefined();
      expect(ctx.agentStates['grandChild']).toEqual(createBaseAgentState());
      expect(ctx.endOfAgents['grandChild']).toBe(false);
      // `unrelated` belonged to another invocation.
      expect(ctx.agentStates['unrelated']).toBeUndefined();

      // Null serialized agentState (e.g. from JSON) is ignored rather than stored.
      const nullStateSession = makeSession();
      nullStateSession.events.push(
        createEvent({
          invocationId: 'inv-null',
          author: 'root',
          actions: JSON.parse('{"agentState": null}'),
        }),
      );
      const nullStateCtx = ctx.clone({
        invocationId: 'inv-null',
        session: nullStateSession,
        agentStates: {},
        endOfAgents: {},
      });
      nullStateCtx.populateInvocationAgentStates();
      expect(nullStateCtx.agentStates['root']).toBeUndefined();
      expect(nullStateCtx.endOfAgents['root']).toBeUndefined();

      ctx.setAgentState('root', {
        agentState: createSequentialAgentState({currentSubAgent: 'child'}),
      });
      ctx.setAgentState('child', {
        agentState: createLoopAgentState({
          currentSubAgent: 'grandChild',
          timesLooped: 2,
        }),
        endOfAgent: false,
      });
      ctx.setAgentState('grandChild', {agentState: {index: 2}});
      ctx.setAgentState('sibling', {agentState: {keep: true}});

      ctx.resetSubAgentStates('root');
      expect(ctx.agentStates['root']).toEqual({currentSubAgent: 'child'});
      expect(ctx.agentStates['child']).toBeUndefined();
      expect(ctx.endOfAgents['child']).toBeUndefined();
      expect(ctx.agentStates['grandChild']).toBeUndefined();
      expect(ctx.agentStates['sibling']).toEqual({keep: true});

      ctx.setAgentState('sibling', {agentState: null});
      expect(ctx.agentStates['sibling']).toBeUndefined();
      expect(ctx.endOfAgents['sibling']).toBeUndefined();
    });

    it('filters events with getEvents across default, invocation, branch, empty, and no-match cases', () => {
      const agent = new MinimalAgent({name: 'branchAgent'});
      const session = makeSession();
      const e1 = createEvent({
        id: 'e1',
        invocationId: 'inv-1',
        author: 'branchAgent',
        branch: 'agent1',
      });
      const e2 = createEvent({
        id: 'e2',
        invocationId: 'inv-1',
        author: 'branchAgent',
        branch: 'agent2',
      });
      const e3 = createEvent({
        id: 'e3',
        invocationId: 'inv-2',
        author: 'branchAgent',
        branch: 'agent1',
      });
      const e4 = createEvent({
        id: 'e4',
        invocationId: 'inv-2',
        author: 'branchAgent',
        branch: 'agent2',
      });
      session.events.push(e1, e2, e3, e4);

      const ctx = new InvocationContext({
        invocationId: 'inv-1',
        agent,
        session,
        branch: 'agent1',
        pluginManager: new PluginManager(),
      });

      expect(ctx.getEvents().map((e) => e.id)).toEqual([
        'e1',
        'e2',
        'e3',
        'e4',
      ]);
      expect(ctx.getEvents({currentInvocation: true}).map((e) => e.id)).toEqual(
        ['e1', 'e2'],
      );
      expect(ctx.getEvents({currentBranch: true}).map((e) => e.id)).toEqual([
        'e1',
        'e3',
      ]);
      expect(
        ctx
          .getEvents({currentInvocation: true, currentBranch: true})
          .map((e) => e.id),
      ).toEqual(['e1']);

      const noMatchCtx = ctx.clone({
        invocationId: 'inv-3',
        branch: 'branchC',
      });
      expect(noMatchCtx.getEvents({currentInvocation: true})).toEqual([]);
      expect(noMatchCtx.getEvents({currentBranch: true})).toEqual([]);
      expect(
        noMatchCtx.getEvents({currentInvocation: true, currentBranch: true}),
      ).toEqual([]);

      session.events = [];
      expect(ctx.getEvents()).toEqual([]);
    });

    it('filters events by invocation and branch including sub-branch user functionResponses', () => {
      const agent = new MinimalAgent({name: 'branchAgent'});
      const session = makeSession();
      const parentFc = createEvent({
        id: 'e1',
        invocationId: 'inv-1',
        author: 'branchAgent',
        branch: 'root.branchA',
        content: {
          role: 'model',
          parts: [{functionCall: {id: 'call-a', name: 'toolA', args: {}}}],
        },
      });
      const childFr = createEvent({
        id: 'e2',
        invocationId: 'inv-1',
        author: 'user',
        branch: 'root.branchA.sub@call-a',
        content: {
          role: 'user',
          parts: [
            {functionResponse: {id: 'call-a', name: 'toolA', response: {}}},
          ],
        },
      });
      const peerFr = createEvent({
        id: 'e3',
        invocationId: 'inv-1',
        author: 'user',
        branch: 'root.branchB',
        content: {
          role: 'user',
          parts: [
            {functionResponse: {id: 'call-b', name: 'toolB', response: {}}},
          ],
        },
      });
      const otherInvEvent = createEvent({
        id: 'e4',
        invocationId: 'inv-2',
        author: 'branchAgent',
        branch: 'root.branchA',
        content: {role: 'model', parts: [{text: 'later'}]},
      });
      session.events.push(parentFc, childFr, peerFr, otherInvEvent);

      const ctx = new InvocationContext({
        invocationId: 'inv-1',
        agent,
        session,
        branch: 'root.branchA',
        pluginManager: new PluginManager(),
      });

      const branchEvents = ctx.getEvents({
        currentInvocation: true,
        currentBranch: true,
      });
      expect(branchEvents.map((e) => e.id)).toEqual(['e1', 'e2']);
    });

    it('evaluates shouldPauseInvocation and PauseTracker resolution rules', () => {
      const agent = new MinimalAgent({name: 'pauseAgent'});
      const session = makeSession();
      const lroEvent = createEvent({
        id: 'e-lro',
        invocationId: 'inv-pause',
        author: 'pauseAgent',
        longRunningToolIds: ['lro-1'],
        content: {
          role: 'model',
          parts: [{functionCall: {id: 'lro-1', name: 'askHuman', args: {}}}],
        },
      });
      session.events.push(lroEvent);

      const nonResumableCtx = new InvocationContext({
        invocationId: 'inv-pause',
        agent,
        session,
        pluginManager: new PluginManager(),
      });
      expect(nonResumableCtx.shouldPauseInvocation(lroEvent)).toBe(false);

      const resumableCtx = nonResumableCtx.clone({
        resumabilityConfig: createResumabilityConfig({isResumable: true}),
      });
      expect(resumableCtx.shouldPauseInvocation(lroEvent)).toBe(true);

      // Returns false when partial, empty longRunningToolIds, unmatched IDs, or no function calls.
      expect(
        resumableCtx.shouldPauseInvocation(
          createEvent({...lroEvent, partial: true}),
        ),
      ).toBe(false);
      expect(
        resumableCtx.shouldPauseInvocation(
          createEvent({...lroEvent, longRunningToolIds: []}),
        ),
      ).toBe(false);
      expect(
        resumableCtx.shouldPauseInvocation(
          createEvent({...lroEvent, longRunningToolIds: ['other-id']}),
        ),
      ).toBe(false);
      expect(
        resumableCtx.shouldPauseInvocation(
          createEvent({
            ...lroEvent,
            content: {role: 'user', parts: [{text: 'no calls'}]},
          }),
        ),
      ).toBe(false);

      // LongRunningFunctionTool intermediate responses (regardless of payload shape) keep pausing.
      const lroTracker = new PauseTracker();
      lroTracker.observe(resumableCtx, lroEvent);
      lroTracker.observe(
        resumableCtx,
        createEvent({
          invocationId: 'inv-pause',
          author: 'pauseAgent',
          content: {
            role: 'user',
            parts: [
              {
                functionResponse: {
                  id: 'lro-1',
                  name: 'askHuman',
                  response: {ticketId: 't-1', accepted: true},
                },
              },
            ],
          },
        }),
      );
      expect(lroTracker.shouldPause).toBe(true);

      // Partial events never record stale client function call IDs in PauseTracker.
      const partialTracker = new PauseTracker();
      partialTracker.observe(
        resumableCtx,
        createEvent({
          ...lroEvent,
          partial: true,
          longRunningToolIds: ['adk-partial-chunk'],
          content: {
            role: 'model',
            parts: [
              {
                functionCall: {
                  id: 'adk-partial-chunk',
                  name: 'askHuman',
                  args: {},
                },
              },
            ],
          },
        }),
      );
      expect(partialTracker.shouldPause).toBe(false);

      // Synchronous NodeTool completion clears its pending call ID on functionResponse.
      const nodeCallEvent = createEvent({
        id: 'e-node',
        invocationId: 'inv-pause',
        author: 'pauseAgent',
        longRunningToolIds: ['node-1'],
        content: {
          role: 'model',
          parts: [{functionCall: {id: 'node-1', name: 'syncNode', args: {}}}],
        },
      });
      const nodeTracker = new PauseTracker();
      nodeTracker.observe(resumableCtx, nodeCallEvent);
      expect(nodeTracker.shouldPause).toBe(true);
      resumableCtx.markCompletedNodeToolCall('node-1');
      nodeTracker.observe(
        resumableCtx,
        createEvent({
          invocationId: 'inv-pause',
          author: 'pauseAgent',
          content: {
            role: 'user',
            parts: [
              {
                functionResponse: {
                  id: 'node-1',
                  name: 'syncNode',
                  response: {result: 'ok'},
                },
              },
            ],
          },
        }),
      );
      expect(nodeTracker.shouldPause).toBe(false);

      // A subsequent user event with `@lro-1` in branch resolves the call.
      session.events.push(
        createEvent({
          id: 'e-subbranch',
          invocationId: 'inv-pause',
          author: 'user',
          branch: 'agent.node@lro-1',
          content: {role: 'user', parts: [{text: 'approved'}]},
        }),
      );
      expect(resumableCtx.shouldPauseInvocation(lroEvent)).toBe(false);

      // PauseTracker short-circuits on non-resumable runs and skips response scans when no pending IDs exist.
      const nonResumableUnresolvedSpy = vi.spyOn(
        nonResumableCtx,
        'getUnresolvedLongRunningCallIds',
      );
      const nonResumableNodeSpy = vi.spyOn(
        nonResumableCtx,
        'isCompletedNodeToolCall',
      );
      const nonResumableTracker = new PauseTracker();
      nonResumableTracker.observe(
        nonResumableCtx,
        createEvent({
          invocationId: 'inv-pause',
          author: 'pauseAgent',
          content: {
            role: 'user',
            parts: [
              {functionResponse: {id: 'c-1', name: 'tool', response: {}}},
            ],
          },
        }),
      );
      expect(nonResumableUnresolvedSpy).not.toHaveBeenCalled();
      expect(nonResumableNodeSpy).not.toHaveBeenCalled();

      const emptyPendingNodeSpy = vi.spyOn(
        resumableCtx,
        'isCompletedNodeToolCall',
      );
      const emptyPendingTracker = new PauseTracker();
      emptyPendingTracker.observe(
        resumableCtx,
        createEvent({
          invocationId: 'inv-pause',
          author: 'pauseAgent',
          content: {
            role: 'user',
            parts: [
              {functionResponse: {id: 'c-2', name: 'tool', response: {}}},
            ],
          },
        }),
      );
      expect(emptyPendingNodeSpy).not.toHaveBeenCalled();
    });
  });
});
