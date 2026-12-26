/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  BaseContextCompactor,
  BaseLlm,
  BaseLlmConnection,
  ContextCompactorRequestProcessor,
  InMemoryRunner,
  InvocationContext,
  LlmAgent,
  LlmRequest,
  LlmResponse,
  LlmSummarizer,
  TokenBasedContextCompactor,
  TrajectoryThoughtPruningCompactor,
} from '@google/adk';
import {afterEach, describe, expect, it, vi} from 'vitest';
import {ContextCompactionTrigger} from '../../../src/plugins/base_plugin.js';
import {logger} from '../../../src/utils/logger.js';

describe('ContextCompactorRequestProcessor', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('should run compactors in order and stop after first compaction', async () => {
    const mockPluginManager = {
      runBeforeContextCompaction: vi.fn().mockResolvedValue(undefined),
      runAfterContextCompaction: vi.fn().mockResolvedValue(undefined),
    };
    const mockCtx = {
      session: {
        events: [],
      },
      pluginManager: mockPluginManager,
    } as unknown as InvocationContext;
    const mockReq = {} as LlmRequest;

    const compactor1: BaseContextCompactor = {
      shouldCompact: vi.fn().mockReturnValue(false),
      compact: vi.fn(),
    };

    const compactor2: BaseContextCompactor = {
      shouldCompact: vi.fn().mockReturnValue(true),
      compact: vi.fn(),
    };

    const compactor3: BaseContextCompactor = {
      shouldCompact: vi.fn().mockReturnValue(true),
      compact: vi.fn(),
    };

    const processor = new ContextCompactorRequestProcessor([
      compactor1,
      compactor2,
      compactor3,
    ]);

    const generator = processor.runAsync(mockCtx, mockReq);
    for await (const _ of generator) {
      // iterate
    }

    expect(compactor1.shouldCompact).toHaveBeenCalledWith(mockCtx);
    expect(compactor1.compact).not.toHaveBeenCalled();

    expect(compactor2.shouldCompact).toHaveBeenCalledWith(mockCtx);
    expect(compactor2.compact).toHaveBeenCalledWith(mockCtx);

    expect(compactor3.shouldCompact).not.toHaveBeenCalled();
    expect(compactor3.compact).not.toHaveBeenCalled();

    expect(mockPluginManager.runBeforeContextCompaction).toHaveBeenCalledWith({
      invocationContext: mockCtx,
      trigger: ContextCompactionTrigger.Auto,
    });

    expect(mockPluginManager.runAfterContextCompaction).toHaveBeenCalledWith({
      invocationContext: mockCtx,
      trigger: ContextCompactionTrigger.Auto,
    });
  });

  it('logs a failed compaction and keeps the uncompacted history', async () => {
    const warn = vi.spyOn(logger, 'warn').mockImplementation(() => {});
    const mockPluginManager = {
      runBeforeContextCompaction: vi.fn().mockResolvedValue(undefined),
      runAfterContextCompaction: vi.fn().mockResolvedValue(undefined),
    };
    const events = [
      {author: 'user', content: {role: 'user', parts: [{text: 'question'}]}},
      {author: 'agent', content: {role: 'model', parts: [{text: 'answer'}]}},
    ];
    const eventsBefore = structuredClone(events);
    const mockCtx = {
      session: {events},
      pluginManager: mockPluginManager,
    } as unknown as InvocationContext;
    const error = new Error('429 RESOURCE_EXHAUSTED');
    const compactor: BaseContextCompactor = {
      shouldCompact: vi.fn().mockReturnValue(true),
      compact: vi.fn().mockRejectedValue(error),
    };

    const yielded = [];
    for await (const event of new ContextCompactorRequestProcessor([
      compactor,
    ]).runAsync(mockCtx, {} as LlmRequest)) {
      yielded.push(event);
    }

    expect(yielded).toEqual([]);
    expect(mockCtx.session.events).toEqual(eventsBefore);
    expect(mockPluginManager.runAfterContextCompaction).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledWith(
      'Context compaction failed; continuing with the uncompacted history.',
      error,
    );
  });

  it('still ends the run when it is aborted during compaction', async () => {
    const controller = new AbortController();
    const reason = new Error('aborted');
    const mockCtx = {
      session: {events: []},
      pluginManager: {
        runBeforeContextCompaction: vi.fn().mockResolvedValue(undefined),
        runAfterContextCompaction: vi.fn().mockResolvedValue(undefined),
      },
      abortSignal: controller.signal,
    } as unknown as InvocationContext;
    const compactor: BaseContextCompactor = {
      shouldCompact: vi.fn().mockReturnValue(true),
      compact: vi.fn(async () => {
        controller.abort(reason);
        throw reason;
      }),
    };

    const run = async () => {
      for await (const _ of new ContextCompactorRequestProcessor([
        compactor,
      ]).runAsync(mockCtx, {} as LlmRequest)) {
        // iterate
      }
    };

    await expect(run()).rejects.toBe(reason);
  });

  it('answers the turn when the summarizer model call fails', async () => {
    const warn = vi.spyOn(logger, 'warn').mockImplementation(() => {});
    class StubLlm extends BaseLlm {
      readonly requests: string[][] = [];
      constructor(private readonly fail: boolean) {
        super({model: fail ? 'summarizer' : 'agent'});
      }
      async *generateContentAsync(
        llmRequest: LlmRequest,
      ): AsyncGenerator<LlmResponse, void, void> {
        if (this.fail) {
          throw new Error('429 RESOURCE_EXHAUSTED');
        }
        this.requests.push(
          llmRequest.contents.map((c) =>
            (c.parts ?? []).map((p) => p.text ?? '').join(''),
          ),
        );
        yield {
          content: {role: 'model', parts: [{text: 'an answer'}]},
          usageMetadata: {promptTokenCount: 5000},
        };
      }
      async connect(): Promise<BaseLlmConnection> {
        throw new Error('not used');
      }
    }
    const agentLlm = new StubLlm(false);
    const runner = new InMemoryRunner({
      agent: new LlmAgent({
        name: 'assistant',
        model: agentLlm,
        contextCompactors: [
          new TokenBasedContextCompactor({
            tokenThreshold: 1000,
            eventRetentionSize: 1,
            summarizer: new LlmSummarizer({llm: new StubLlm(true)}),
          }),
        ],
      }),
      appName: 'test_app',
    });
    const session = await runner.sessionService.createSession({
      appName: 'test_app',
      userId: 'user',
    });

    const replies: Array<string | undefined> = [];
    // The second turn is over the token threshold, so it compacts first.
    for (const text of ['first question', 'second question']) {
      for await (const event of runner.runAsync({
        userId: 'user',
        sessionId: session.id,
        newMessage: {role: 'user', parts: [{text}]},
      })) {
        replies.push(event.content?.parts?.[0]?.text);
      }
    }

    expect(replies).toEqual(['an answer', 'an answer']);
    // The second call still sees the whole first turn.
    expect(agentLlm.requests.at(-1)).toEqual([
      'first question',
      'an answer',
      'second question',
    ]);
    expect(warn).toHaveBeenCalledWith(
      'Context compaction failed; continuing with the uncompacted history.',
      expect.objectContaining({message: '429 RESOURCE_EXHAUSTED'}),
    );
  });
});

describe('thought pruning and session state', () => {
  class ThinkingLlm extends BaseLlm {
    constructor() {
      super({model: 'thinking-llm'});
    }
    async *generateContentAsync(): AsyncGenerator<LlmResponse, void> {
      yield {
        content: {
          role: 'model',
          parts: [{text: 'thinking', thought: true}, {text: 'answer'}],
        },
      };
    }
    async connect(): Promise<BaseLlmConnection> {
      throw new Error('not used');
    }
  }

  it('does not store pruned events again or bring back their old state', async () => {
    const runner = new InMemoryRunner({
      appName: 'app',
      agent: new LlmAgent({
        name: 'assistant',
        model: new ThinkingLlm(),
        afterModelCallback: ({context}) => {
          const turns = (context.state.get('user:turns') as number) ?? 0;
          context.state.set('user:turns', turns + 1);
          return undefined;
        },
        contextCompactors: [
          new TrajectoryThoughtPruningCompactor({eventRetentionSize: 2}),
        ],
      }),
    });
    const key = {appName: 'app', userId: 'user'};
    const {id: sessionId} = await runner.sessionService.createSession(key);

    const turns: unknown[] = [];
    let eventIds: string[] = [];
    for (let turn = 1; turn <= 4; turn++) {
      for await (const _ of runner.runAsync({
        userId: 'user',
        sessionId,
        newMessage: {role: 'user', parts: [{text: `question ${turn}`}]},
      })) {
        // consume
      }
      const session = await runner.sessionService.getSession({
        ...key,
        sessionId,
      });
      turns.push(session?.state['user:turns']);
      eventIds = session?.events.map((event) => event.id) ?? [];
    }

    expect(turns).toEqual([1, 2, 3, 4]);
    expect(eventIds).toHaveLength(8);
    expect(new Set(eventIds).size).toBe(8);
  });
});
