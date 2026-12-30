/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  BaseLlm,
  BaseLlmConnection,
  Event,
  LlmRequest,
  LlmResponse,
  LlmSummarizer,
  createEvent,
  createEventActions,
} from '@google/adk';
import {FinishReason} from '@google/genai';
import {describe, expect, it} from 'vitest';
import {createCompactedEvent} from '../../../src/events/compacted_event.js';

class MockLlm extends BaseLlm {
  constructor(private responses: LlmResponse[]) {
    super({model: 'mock-model'});
  }

  async *generateContentAsync(
    _llmRequest: LlmRequest,
    _stream?: boolean,
  ): AsyncGenerator<LlmResponse, void> {
    for (const response of this.responses) {
      if (response.errorCode) {
        throw new Error(response.errorMessage || 'LLM Error');
      }
      yield response;
    }
  }

  async connect(_llmRequest: LlmRequest): Promise<BaseLlmConnection> {
    throw new Error('Method not implemented.');
  }
}

describe('LlmSummarizer', () => {
  it('should summarize events using the LLM and return a CompactedEvent', async () => {
    const mockLlm = new MockLlm([
      {
        content: {
          role: 'model',
          parts: [{text: 'This is the summarized '}],
        },
      },
      {
        content: {
          role: 'model',
          parts: [{text: 'content from the LLM.'}],
        },
      },
    ]);

    const summarizer = new LlmSummarizer({llm: mockLlm as unknown as BaseLlm});

    const events: Event[] = [
      createEvent({
        author: 'user',
        timestamp: 1000,
        content: {role: 'user', parts: [{text: 'Hello'}]},
      }),
      createEvent({
        author: 'agent',
        timestamp: 2000,
        content: {role: 'model', parts: [{text: 'Hi there'}]},
      }),
    ];

    const compactedEvent = await summarizer.summarize(events);

    expect(compactedEvent.isCompacted).toBe(true);
    expect(compactedEvent.startTime).toBe(1000);
    expect(compactedEvent.endTime).toBe(2000);
    expect(compactedEvent.author).toBe('system');
    expect(compactedEvent.content?.role).toBe('model');
    expect(compactedEvent.compactedContent).toBe(
      'This is the summarized content from the LLM.',
    );
    expect(compactedEvent.content?.parts?.[0]?.text).toBe(
      'This is the summarized content from the LLM.',
    );
    expect(compactedEvent.id).toBeDefined();
  });

  it('joins the text parts of a response and skips thoughts', async () => {
    const mockLlm = new MockLlm([
      {
        content: {
          role: 'model',
          parts: [
            {text: 'Planning the summary.', thought: true},
            {text: 'The user said '},
            {text: 'hello.'},
          ],
        },
      },
    ]);
    const summarizer = new LlmSummarizer({llm: mockLlm});

    const compactedEvent = await summarizer.summarize([
      createEvent({
        author: 'user',
        timestamp: 1000,
        content: {role: 'user', parts: [{text: 'Hello'}]},
      }),
    ]);

    expect(compactedEvent.compactedContent).toBe('The user said hello.');
  });

  it('should throw an error if the LLM fails to return valid summary', async () => {
    const mockLlm = new MockLlm([
      {
        // empty content
        content: {
          role: 'model',
          parts: [],
        },
      },
    ]);

    const summarizer = new LlmSummarizer({llm: mockLlm as unknown as BaseLlm});

    const events: Event[] = [
      createEvent({
        author: 'user',
        timestamp: 1000,
        content: {role: 'user', parts: [{text: 'Hello'}]},
      }),
    ];

    await expect(summarizer.summarize(events)).rejects.toThrow(
      'LLM failed to return a valid summary.',
    );
  });

  it.each<[string, Partial<LlmResponse>]>([
    ['finish reason MAX_TOKENS', {finishReason: FinishReason.MAX_TOKENS}],
    ['finish reason SAFETY', {finishReason: FinishReason.SAFETY}],
    ['finish reason CONTINUATION', {finishReason: FinishReason.CONTINUATION}],
    ['turnComplete false', {turnComplete: false}],
    [
      'turnComplete false and finish reason STOP',
      {turnComplete: false, finishReason: FinishReason.STOP},
    ],
  ])('rejects an incomplete summary with %s', async (_name, metadata) => {
    const summarizer = new LlmSummarizer({
      llm: new MockLlm([
        {
          content: {
            role: 'model',
            parts: [{text: 'The delivery '}, {text: 'address is'}],
          },
          usageMetadata: {promptTokenCount: 12, candidatesTokenCount: 6},
          ...metadata,
        },
      ]),
    });

    await expect(
      summarizer.summarize([createEvent({author: 'user', timestamp: 1000})]),
    ).rejects.toThrow('incomplete summary');
  });

  it('rejects a summary when a later response without content is cut off', async () => {
    const summarizer = new LlmSummarizer({
      llm: new MockLlm([
        {content: {role: 'model', parts: [{text: 'The delivery address is'}]}},
        {finishReason: FinishReason.MAX_TOKENS},
      ]),
    });

    await expect(
      summarizer.summarize([createEvent({author: 'user', timestamp: 1000})]),
    ).rejects.toThrow('incomplete summary');
  });

  it.each([
    undefined,
    FinishReason.STOP,
    FinishReason.FINISH_REASON_UNSPECIFIED,
  ])('keeps a summary that ended with %s', async (finishReason) => {
    const summarizer = new LlmSummarizer({
      llm: new MockLlm([
        {content: {role: 'model', parts: [{text: 'Summary'}]}, finishReason},
      ]),
    });

    const compactedEvent = await summarizer.summarize([
      createEvent({author: 'user', timestamp: 1000}),
    ]);

    expect(compactedEvent.compactedContent).toBe('Summary');
  });

  it('rejects a summary with only whitespace', async () => {
    const summarizer = new LlmSummarizer({
      llm: new MockLlm([{content: {role: 'model', parts: [{text: ' \n'}]}}]),
    });

    await expect(
      summarizer.summarize([createEvent({author: 'user', timestamp: 1000})]),
    ).rejects.toThrow('LLM failed to return a valid summary.');
  });

  it('should throw an error when called with empty events list', async () => {
    const mockLlm = new MockLlm([]);
    const summarizer = new LlmSummarizer({llm: mockLlm as unknown as BaseLlm});

    await expect(summarizer.summarize([])).rejects.toThrow(
      'Cannot summarize an empty list of events.',
    );
  });

  it('initializes request toolsDict with a null prototype', async () => {
    let capturedRequest: LlmRequest | undefined;
    class CapturingLlm extends BaseLlm {
      constructor() {
        super({model: 'mock-model'});
      }

      async *generateContentAsync(
        llmRequest: LlmRequest,
      ): AsyncGenerator<LlmResponse, void> {
        capturedRequest = llmRequest;
        yield {
          content: {
            role: 'model',
            parts: [{text: 'Summary text.'}],
          },
        };
      }

      async connect(): Promise<BaseLlmConnection> {
        throw new Error('Method not implemented.');
      }
    }

    const summarizer = new LlmSummarizer({llm: new CapturingLlm()});
    await summarizer.summarize([
      createEvent({
        author: 'user',
        timestamp: 1000,
        content: {role: 'user', parts: [{text: 'Hello'}]},
      }),
    ]);

    if (!capturedRequest) {
      expect.unreachable('Expected summarize to pass an LlmRequest to the LLM');
    }
    expect(Object.getPrototypeOf(capturedRequest.toolsDict)).toBeNull();
    expect('__proto__' in capturedRequest.toolsDict).toBe(false);
    expect('constructor' in capturedRequest.toolsDict).toBe(false);
    expect('toString' in capturedRequest.toolsDict).toBe(false);
  });

  it('preserves startTime and endTime from leading and trailing CompactedEvents', async () => {
    const mockLlm = new MockLlm([
      {
        content: {
          role: 'model',
          parts: [{text: 'Rolled-up summary.'}],
        },
      },
    ]);
    const summarizer = new LlmSummarizer({llm: mockLlm});
    const priorCompacted = createCompactedEvent({
      author: 'system',
      timestamp: 5000,
      startTime: 1000,
      endTime: 3000,
      compactedContent: 'Earlier summary.',
      content: {role: 'model', parts: [{text: 'Earlier summary.'}]},
    });
    const nextEvent = createEvent({
      author: 'user',
      timestamp: 6000,
      content: {role: 'user', parts: [{text: 'Follow-up question'}]},
    });

    const rolled = await summarizer.summarize([priorCompacted, nextEvent]);

    expect(rolled.startTime).toBe(1000);
    expect(rolled.endTime).toBe(6000);

    const singleCompacted = await summarizer.summarize([priorCompacted]);
    expect(singleCompacted.startTime).toBe(1000);
    expect(singleCompacted.endTime).toBe(3000);
  });

  it('extracts non-thought text and range endpoints from actions.compaction events', async () => {
    let capturedPrompt = '';
    class PromptCapturingLlm extends BaseLlm {
      constructor() {
        super({model: 'mock-model'});
      }

      async *generateContentAsync(
        llmRequest: LlmRequest,
      ): AsyncGenerator<LlmResponse, void> {
        capturedPrompt = llmRequest.contents[0]?.parts?.[0]?.text ?? '';
        yield {
          content: {
            role: 'model',
            parts: [{text: 'Rolled-up summary.'}],
          },
        };
      }

      async connect(): Promise<BaseLlmConnection> {
        throw new Error('Method not implemented.');
      }
    }

    const summarizer = new LlmSummarizer({llm: new PromptCapturingLlm()});
    const priorActionCompaction = createEvent({
      author: 'user',
      timestamp: 5000,
      actions: createEventActions({
        compaction: {
          startTimestamp: 1000,
          endTimestamp: 3000,
          compactedContent: {
            role: 'model',
            parts: [
              {text: 'Hidden thought', thought: true},
              {text: 'Prior action summary.'},
            ],
          },
        },
      }),
    });
    const trailingActionCompaction = createEvent({
      author: 'user',
      timestamp: 9000,
      actions: createEventActions({
        compaction: {
          startTimestamp: 3500,
          endTimestamp: 4500,
          compactedContent: {
            role: 'model',
            parts: [{text: 'Later action summary.'}],
          },
        },
      }),
    });

    const rolled = await summarizer.summarize([
      priorActionCompaction,
      trailingActionCompaction,
    ]);

    expect(rolled.startTime).toBe(1000);
    expect(rolled.endTime).toBe(4500);
    expect(capturedPrompt).toContain('Prior action summary.');
    expect(capturedPrompt).toContain('Later action summary.');
    expect(capturedPrompt).not.toContain('Hidden thought');
  });
});
