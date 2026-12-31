/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  AnchoredContextCompactor,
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
  TruncatingContextCompactor,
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

describe('compaction after Runner.rewindAsync', () => {
  const textsOf = (request: LlmRequest) =>
    request.contents
      .flatMap((content) => content.parts ?? [])
      .map((part) => part.text ?? '')
      .join('\n');

  class ChatLlm extends BaseLlm {
    readonly prompts: string[] = [];
    constructor() {
      super({model: 'chat-llm'});
    }
    async *generateContentAsync(
      request: LlmRequest,
    ): AsyncGenerator<LlmResponse, void> {
      this.prompts.push(textsOf(request));
      yield {
        content: {role: 'model', parts: [{text: 'ok'}]},
        usageMetadata: {promptTokenCount: 2000, totalTokenCount: 2000},
      };
    }
    async connect(): Promise<BaseLlmConnection> {
      throw new Error('not used');
    }
  }

  /** Repeats what it was asked to summarize. */
  class EchoLlm extends ChatLlm {
    override async *generateContentAsync(
      request: LlmRequest,
    ): AsyncGenerator<LlmResponse, void> {
      yield {content: {role: 'model', parts: [{text: textsOf(request)}]}};
    }
  }

  const summarizing = {
    tokenThreshold: 1000,
    eventRetentionSize: 1,
    summarizer: new LlmSummarizer({llm: new EchoLlm()}),
  };

  it.each([
    ['TokenBasedContextCompactor', new TokenBasedContextCompactor(summarizing)],
    ['AnchoredContextCompactor', new AnchoredContextCompactor(summarizing)],
    [
      'TruncatingContextCompactor',
      new TruncatingContextCompactor({threshold: 4}),
    ],
  ])('%s does not bring back undone turns', async (_name, compactor) => {
    const model = new ChatLlm();
    const runner = new InMemoryRunner({
      appName: 'app',
      agent: new LlmAgent({
        name: 'assistant',
        model,
        contextCompactors: [compactor],
      }),
    });
    const {id: sessionId} = await runner.sessionService.createSession({
      appName: 'app',
      userId: 'user',
    });
    const ask = async (text: string) => {
      // Compaction ranges compare timestamps in milliseconds.
      await new Promise((resolve) => setTimeout(resolve, 5));
      let invocationId = '';
      for await (const event of runner.runAsync({
        userId: 'user',
        sessionId,
        newMessage: {role: 'user', parts: [{text}]},
      })) {
        invocationId = event.invocationId;
      }
      return invocationId;
    };

    await ask('My name is Alice.');
    const undone = await ask('A wrong turn.');
    await ask('My card number is 4111.');
    await runner.rewindAsync({
      userId: 'user',
      sessionId,
      rewindBeforeInvocationId: undone,
    });
    await ask('What do you know about me?');

    expect(model.prompts.at(-1)).toContain('My name is Alice.');
    expect(model.prompts.at(-1)).not.toContain('A wrong turn.');
    expect(model.prompts.at(-1)).not.toContain('4111');
  });
});
