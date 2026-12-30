/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  App,
  BaseLlm,
  type BaseLlmConnection,
  createEventsCompactionConfig,
  InMemoryRunner,
  LlmAgent,
  LlmEventSummarizer,
  type LlmRequest,
  type LlmResponse,
  LlmSummarizer,
  TokenBasedContextCompactor,
} from '@google/adk';
import {FinishReason} from '@google/genai';
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';
import {convertInteractionToLlmResponse} from '../../src/models/interactions_utils.js';
import {logger} from '../../src/utils/logger.js';

const SUMMARY = 'The delivery address is';

/** Always answers with `response` and records the text of each prompt. */
class StubLlm extends BaseLlm {
  readonly prompts: string[] = [];

  constructor(private readonly response: LlmResponse) {
    super({model: 'stub'});
  }

  override async *generateContentAsync(
    llmRequest: LlmRequest,
  ): AsyncGenerator<LlmResponse, void> {
    this.prompts.push(JSON.stringify(llmRequest.contents));
    yield this.response;
  }

  override async connect(): Promise<BaseLlmConnection> {
    throw new Error('Live connections are not used in this test.');
  }
}

function interactionResponse(status: 'completed' | 'incomplete'): LlmResponse {
  return convertInteractionToLlmResponse({
    id: 'interaction-1',
    status,
    steps: [{type: 'model_output', content: [{type: 'text', text: SUMMARY}]}],
  } as Parameters<typeof convertInteractionToLlmResponse>[0]);
}

/** Runs three turns and returns the last prompt the agent's model received. */
async function lastPrompt(
  mode: 'sliding window' | 'token based',
  summaryResponse: LlmResponse,
): Promise<string> {
  const llm = new StubLlm({
    content: {role: 'model', parts: [{text: 'ok'}]},
    usageMetadata: {promptTokenCount: 5000},
  });
  const summaryLlm = new StubLlm(summaryResponse);
  const slidingWindow = mode === 'sliding window';
  const app = new App({
    name: 'testApp',
    rootAgent: new LlmAgent({
      name: 'assistant',
      model: llm,
      contextCompactors: slidingWindow
        ? []
        : [
            new TokenBasedContextCompactor({
              tokenThreshold: 1000,
              eventRetentionSize: 1,
              summarizer: new LlmSummarizer({llm: summaryLlm}),
            }),
          ],
    }),
    eventsCompactionConfig: slidingWindow
      ? createEventsCompactionConfig({
          summarizer: new LlmEventSummarizer({llm: summaryLlm}),
          compactionInterval: 2,
          overlapSize: 0,
        })
      : undefined,
  });
  const runner = new InMemoryRunner({app});
  const session = await runner.sessionService.createSession({
    appName: runner.appName,
    userId: 'user',
  });
  for (const text of ['Ship to 123 Maple Avenue.', 'Thanks.', 'Where to?']) {
    for await (const _ of runner.runAsync({
      userId: 'user',
      sessionId: session.id,
      newMessage: {role: 'user', parts: [{text}]},
    })) {
      // Drain the turn.
    }
  }
  expect(summaryLlm.prompts.length).toBeGreaterThan(0);
  return llm.prompts.at(-1) ?? '';
}

describe.each(['sliding window', 'token based'] as const)(
  'incomplete summaries in %s compaction',
  (mode) => {
    beforeEach(() => {
      let clock = 1000;
      vi.spyOn(Date, 'now').mockImplementation(() => ++clock);
      vi.spyOn(logger, 'warn').mockImplementation(() => {});
    });

    afterEach(() => {
      vi.restoreAllMocks();
    });

    it.each<[string, LlmResponse]>([
      [
        'a MAX_TOKENS response',
        {
          content: {role: 'model', parts: [{text: SUMMARY}]},
          finishReason: FinishReason.MAX_TOKENS,
        },
      ],
      [
        'an incomplete Interactions API response',
        interactionResponse('incomplete'),
      ],
    ])('keeps the history in the next prompt after %s', async (_name, res) => {
      const prompt = await lastPrompt(mode, res);

      expect(prompt).toContain('123 Maple Avenue');
      expect(prompt).not.toContain(SUMMARY);
    });

    it('uses a completed Interactions API summary in the next prompt', async () => {
      const prompt = await lastPrompt(mode, interactionResponse('completed'));

      expect(prompt).toContain(SUMMARY);
      expect(prompt).not.toContain('123 Maple Avenue');
    });
  },
);
