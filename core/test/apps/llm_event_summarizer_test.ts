/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  BaseLlm,
  type BaseLlmConnection,
  createEvent,
  createEventActions,
  type Event,
  isBaseEventsSummarizer,
  isCompactedEvent,
  isLlmEventSummarizer,
  LlmEventSummarizer,
  type LlmRequest,
  type LlmResponse,
  REQUEST_CREDENTIAL_FUNCTION_CALL_NAME,
} from '@google/adk';
import {FinishReason, type Part} from '@google/genai';
import {describe, expect, it} from 'vitest';
import {formatEventsForPrompt} from '../../src/apps/llm_event_summarizer.js';
import {createCompactedEvent} from '../../src/events/compacted_event.js';

interface RecordedCall {
  readonly request: LlmRequest;
  readonly stream: boolean | undefined;
  readonly abortSignal: AbortSignal | undefined;
}

class RecordingMockLlm extends BaseLlm {
  readonly calls: RecordedCall[] = [];
  streamClosed = false;

  constructor(
    private readonly responses: readonly LlmResponse[],
    model = 'gemini-flash-latest',
  ) {
    super({model});
  }

  override async *generateContentAsync(
    llmRequest: LlmRequest,
    stream?: boolean,
    abortSignal?: AbortSignal,
  ): AsyncGenerator<LlmResponse, void> {
    this.calls.push({request: llmRequest, stream, abortSignal});
    try {
      for (const response of this.responses) {
        yield response;
      }
    } finally {
      this.streamClosed = true;
    }
  }

  override async connect(_llmRequest: LlmRequest): Promise<BaseLlmConnection> {
    throw new Error('Live connections are not used in this test.');
  }
}

function createTextEvent(
  timestamp: number,
  text: string,
  author = 'user',
): Event {
  const event = createEvent({
    author,
    content: {
      role: author === 'user' ? 'user' : 'model',
      parts: [{text}],
    },
  });
  event.timestamp = timestamp;
  return event;
}

describe('LlmEventSummarizer', () => {
  it('summarizes events into a compacted event with metadata and non-streaming request', async () => {
    const usageMetadata = {
      promptTokenCount: 12,
      candidatesTokenCount: 6,
    };
    const llm = new RecordingMockLlm([
      {
        content: {
          role: 'user',
          parts: [
            {text: 'Internal summary plan', thought: true},
            {text: 'Summary text'},
          ],
        },
        usageMetadata,
      },
    ]);
    const summarizer = new LlmEventSummarizer({llm});
    const events = [
      createTextEvent(100, 'Hello', 'user'),
      createTextEvent(200, 'Hi there!', 'model'),
    ];

    const compacted = await summarizer.maybeSummarizeEvents(events);

    expect(compacted).toBeDefined();
    expect(compacted && isCompactedEvent(compacted)).toBe(true);
    expect(compacted?.author).toBe('user');
    expect(compacted?.invocationId.length).toBeGreaterThan(0);
    expect(compacted?.content).toBeUndefined();
    expect(compacted?.compactedContent).toBe('Summary text');
    expect(compacted?.startTime).toBe(100);
    expect(compacted?.endTime).toBe(200);
    expect(compacted?.usageMetadata).toEqual(usageMetadata);
    expect(compacted?.customMetadata).toBeUndefined();
    expect(compacted?.actions.compaction).toEqual({
      startTimestamp: 100,
      endTimestamp: 200,
      compactedContent: {
        role: 'model',
        parts: [
          {text: 'Internal summary plan', thought: true},
          {text: 'Summary text'},
        ],
      },
    });

    expect(llm.calls).toHaveLength(1);
    const call = llm.calls[0];
    expect(call.stream).toBe(false);
    expect(call.request.model).toBe('gemini-flash-latest');
    expect(Object.getPrototypeOf(call.request.toolsDict)).toBeNull();
    expect(call.request.contents).toHaveLength(1);
    expect(call.request.contents[0]?.role).toBe('user');
    const promptText = call.request.contents[0]?.parts?.[0]?.text ?? '';
    expect(promptText).toContain('Conversation Language: English');
    expect(promptText).toContain('exact tool names');
    expect(promptText).toContain('user: Hello\nmodel: Hi there!');
  });

  it('returns undefined when the LLM yields no content or no non-thought text', async () => {
    const emptyContentLlm = new RecordingMockLlm([{content: undefined}]);
    const thoughtOnlyLlm = new RecordingMockLlm([
      {
        content: {
          role: 'model',
          parts: [{text: 'Only reasoning', thought: true}],
        },
      },
    ]);
    const events = [createTextEvent(100, 'Hello', 'user')];

    expect(
      await new LlmEventSummarizer({llm: emptyContentLlm}).maybeSummarizeEvents(
        events,
      ),
    ).toBeUndefined();
    expect(
      await new LlmEventSummarizer({llm: thoughtOnlyLlm}).maybeSummarizeEvents(
        events,
      ),
    ).toBeUndefined();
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
  ])('discards an incomplete summary with %s', async (_name, metadata) => {
    const llm = new RecordingMockLlm([
      {
        content: {
          role: 'model',
          parts: [{text: 'The delivery '}, {text: 'address is'}],
        },
        usageMetadata: {promptTokenCount: 12, candidatesTokenCount: 6},
        ...metadata,
      },
    ]);

    expect(
      await new LlmEventSummarizer({llm}).maybeSummarizeEvents([
        createTextEvent(100, 'The delivery address is 123 Maple Avenue.'),
      ]),
    ).toBeUndefined();
  });

  it.each([
    undefined,
    FinishReason.STOP,
    FinishReason.FINISH_REASON_UNSPECIFIED,
  ])('keeps a summary that ended with %s', async (finishReason) => {
    const llm = new RecordingMockLlm([
      {content: {role: 'model', parts: [{text: 'Summary'}]}, finishReason},
    ]);

    const compacted = await new LlmEventSummarizer({llm}).maybeSummarizeEvents([
      createTextEvent(100, 'Hello'),
    ]);

    expect(compacted?.compactedContent).toBe('Summary');
  });

  it.each<[string, Part[]]>([
    ['whitespace only', [{text: ' \n'}]],
    ['a function call only', [{functionCall: {name: 'lookup', args: {}}}]],
  ])('discards a summary with %s', async (_name, parts) => {
    const llm = new RecordingMockLlm([
      {content: {role: 'model', parts}, finishReason: FinishReason.STOP},
    ]);

    expect(
      await new LlmEventSummarizer({llm}).maybeSummarizeEvents([
        createTextEvent(100, 'Hello'),
      ]),
    ).toBeUndefined();
  });

  it('returns undefined without invoking the LLM on empty input or pre-aborted signal', async () => {
    const llm = new RecordingMockLlm([
      {content: {role: 'model', parts: [{text: 'Unused'}]}},
    ]);
    const summarizer = new LlmEventSummarizer({llm});

    expect(await summarizer.maybeSummarizeEvents([])).toBeUndefined();

    const controller = new AbortController();
    controller.abort(new Error('cancelled'));
    expect(
      await summarizer.maybeSummarizeEvents(
        [createTextEvent(100, 'Hello', 'user')],
        controller.signal,
      ),
    ).toBeUndefined();

    expect(llm.calls).toHaveLength(0);
  });

  it('closes the LLM async generator on early break after the first content response', async () => {
    const llm = new RecordingMockLlm([
      {content: {role: 'model', parts: [{text: 'First summary'}]}},
      {content: {role: 'model', parts: [{text: 'Extra chunk'}]}},
    ]);
    const summarizer = new LlmEventSummarizer({llm});

    const compacted = await summarizer.maybeSummarizeEvents([
      createTextEvent(100, 'Hello', 'user'),
    ]);

    expect(compacted?.compactedContent).toBe('First summary');
    expect(llm.streamClosed).toBe(true);
  });

  it('supports a custom promptTemplate and falls back to default when empty', async () => {
    const customLlm = new RecordingMockLlm([
      {content: {role: 'model', parts: [{text: 'Custom summary'}]}},
    ]);
    const customSummarizer = new LlmEventSummarizer({
      llm: customLlm,
      promptTemplate: 'Summarize:\n{conversation_history}',
    });
    await customSummarizer.maybeSummarizeEvents([
      createTextEvent(10, 'Hello', 'user'),
    ]);
    expect(customLlm.calls[0]?.request.contents[0]?.parts?.[0]?.text).toBe(
      'Summarize:\nuser: Hello',
    );

    const emptyTemplateLlm = new RecordingMockLlm([
      {content: {role: 'model', parts: [{text: 'Default summary'}]}},
    ]);
    const fallbackSummarizer = new LlmEventSummarizer({
      llm: emptyTemplateLlm,
      promptTemplate: '',
    });
    await fallbackSummarizer.maybeSummarizeEvents([
      createTextEvent(10, 'Hello', 'user'),
    ]);
    expect(
      emptyTemplateLlm.calls[0]?.request.contents[0]?.parts?.[0]?.text,
    ).toContain('Conversation Language: English');
  });

  it('preserves dollar-sign replacement patterns literally in conversation history', async () => {
    const llm = new RecordingMockLlm([
      {content: {role: 'model', parts: [{text: 'Summary'}]}},
    ]);
    const summarizer = new LlmEventSummarizer({
      llm,
      promptTemplate: 'History:\n{conversation_history}\nEnd.',
    });

    await summarizer.maybeSummarizeEvents([
      createTextEvent(1, "Price is $& or $1 or $' or $$", 'user'),
    ]);

    expect(llm.calls[0]?.request.contents[0]?.parts?.[0]?.text).toBe(
      "History:\nuser: Price is $& or $1 or $' or $$\nEnd.",
    );
  });

  it('preserves zero startTime and endTime timestamps', async () => {
    const llm = new RecordingMockLlm([
      {content: {role: 'model', parts: [{text: 'Zero summary'}]}},
    ]);
    const summarizer = new LlmEventSummarizer({llm});

    const compacted = await summarizer.maybeSummarizeEvents([
      createTextEvent(0, 'Epoch event', 'user'),
    ]);

    expect(compacted?.startTime).toBe(0);
    expect(compacted?.endTime).toBe(0);
  });

  it('preserves startTime and endTime from CompactedEvent endpoints instead of their creation timestamp', async () => {
    const llm = new RecordingMockLlm([
      {content: {role: 'model', parts: [{text: 'Merged summary 1'}]}},
      {content: {role: 'model', parts: [{text: 'Merged summary 2'}]}},
    ]);
    const summarizer = new LlmEventSummarizer({llm});

    const priorCompacted = createCompactedEvent({
      author: 'user',
      invocationId: 'compacted-1',
      timestamp: 5000,
      startTime: 1000,
      endTime: 3000,
      compactedContent: 'Prior summary',
      content: {role: 'model', parts: [{text: 'Prior summary'}]},
    });
    const rawEvent = createTextEvent(4000, 'Follow-up turn', 'user');

    const mergedWithRaw = await summarizer.maybeSummarizeEvents([
      priorCompacted,
      rawEvent,
    ]);
    expect(mergedWithRaw?.startTime).toBe(1000);
    expect(mergedWithRaw?.endTime).toBe(4000);

    const trailingCompacted = createCompactedEvent({
      author: 'user',
      invocationId: 'compacted-2',
      timestamp: 9000,
      startTime: 4500,
      endTime: 6000,
      compactedContent: 'Second summary',
      content: {role: 'model', parts: [{text: 'Second summary'}]},
    });
    const mergedCompacted = await summarizer.maybeSummarizeEvents([
      priorCompacted,
      trailingCompacted,
    ]);
    expect(mergedCompacted?.startTime).toBe(1000);
    expect(mergedCompacted?.endTime).toBe(6000);
  });

  it('preserves endpoints and formats prompts for events carrying actions.compaction without top-level content or isCompacted', async () => {
    const llm = new RecordingMockLlm([
      {content: {role: 'model', parts: [{text: 'Rolled-up summary'}]}},
    ]);
    const summarizer = new LlmEventSummarizer({llm});

    const firstCompactionEvent = createEvent({
      author: 'user',
      invocationId: 'compaction-1',
      timestamp: 5000,
      actions: createEventActions({
        compaction: {
          startTimestamp: 0,
          endTimestamp: 1500,
          compactedContent: {
            role: 'model',
            parts: [
              {text: 'Hidden thought', thought: true},
              {text: 'First action summary'},
            ],
          },
        },
      }),
    });
    const lastCompactionEvent = createEvent({
      author: 'user',
      invocationId: 'compaction-2',
      timestamp: 9000,
      actions: createEventActions({
        compaction: {
          startTimestamp: 2000,
          endTimestamp: 4200,
          compactedContent: {
            role: 'model',
            parts: [{text: 'Second action summary'}],
          },
        },
      }),
    });

    const compacted = await summarizer.maybeSummarizeEvents([
      firstCompactionEvent,
      lastCompactionEvent,
    ]);

    expect(compacted?.actions.compaction).toEqual({
      startTimestamp: 0,
      endTimestamp: 4200,
      compactedContent: {
        role: 'model',
        parts: [{text: 'Rolled-up summary'}],
      },
    });
    expect(compacted?.startTime).toBe(0);
    expect(compacted?.endTime).toBe(4200);
    const promptText =
      llm.calls[0]?.request.contents[0]?.parts?.[0]?.text ?? '';
    expect(promptText).toContain('user: First action summary');
    expect(promptText).toContain('user: Second action summary');
    expect(promptText).not.toContain('Hidden thought');
  });

  it('validates constructor options and exposes branded type guards', () => {
    const llm = new RecordingMockLlm([]);
    const summarizer = new LlmEventSummarizer({llm});

    expect(isBaseEventsSummarizer(summarizer)).toBe(true);
    expect(isLlmEventSummarizer(summarizer)).toBe(true);
    expect(isLlmEventSummarizer({})).toBe(false);
    expect(isBaseEventsSummarizer(null)).toBe(false);

    expect(() => Reflect.construct(LlmEventSummarizer, [null])).toThrow(
      TypeError,
    );
    expect(() =>
      Reflect.construct(LlmEventSummarizer, [{llm: {model: 'fake'}}]),
    ).toThrow(TypeError);
    expect(() =>
      Reflect.construct(LlmEventSummarizer, [{llm, promptTemplate: 42}]),
    ).toThrow(TypeError);
  });
});

describe('formatEventsForPrompt', () => {
  it('formats text, thoughts, compacted events, and tool calls/responses while skipping empty content', () => {
    const circular: Record<string, unknown> = {};
    circular['cycle'] = circular;

    const events: Event[] = [
      createTextEvent(1, 'User says...', 'user'),
      createTextEvent(2, 'Model replies...', 'model'),
      createEvent({author: 'user'}),
      createEvent({
        author: 'model',
        content: {role: 'model', parts: [{text: ''}]},
      }),
      createEvent({
        author: 'model',
        content: {
          role: 'model',
          parts: [
            {text: 'Checking tool output.', thought: true},
            {text: 'It is sunny.'},
          ],
        },
      }),
      createCompactedEvent({
        author: 'model',
        startTime: 1,
        endTime: 2,
        compactedContent: 'Prior summary text.',
        content: {
          role: 'model',
          parts: [
            {text: 'Stale summarizer reasoning.', thought: true},
            {text: 'Prior summary text.'},
          ],
        },
      }),
      createCompactedEvent({
        author: 'system',
        startTime: 2,
        endTime: 3,
        compactedContent: 'Fallback summary without parts.',
      }),
      createEvent({
        author: 'model',
        content: {
          role: 'model',
          parts: [
            {
              functionCall: {
                id: 'call-1',
                name: 'lookupWeather',
                args: {city: 'Paris'},
              },
            },
          ],
        },
      }),
      createEvent({
        author: 'model',
        content: {
          role: 'user',
          parts: [
            {
              functionResponse: {
                id: 'call-1',
                name: 'lookupWeather',
                response: {result: 'sunny'},
              },
            },
          ],
        },
      }),
      createEvent({
        author: 'model',
        content: {
          role: 'model',
          parts: [
            {
              functionCall: {
                id: 'call-2',
                name: 'circularTool',
                args: circular,
              },
            },
          ],
        },
      }),
    ];

    expect(formatEventsForPrompt(events)).toBe(
      [
        'user: User says...',
        'model: Model replies...',
        'model (thought): Checking tool output.',
        'model: It is sunny.',
        'model: Prior summary text.',
        'system: Fallback summary without parts.',
        'model called tool: lookupWeather({"city":"Paris"})',
        'Tool response from lookupWeather: {"result":"sunny"}',
        'model called tool: circularTool(<unserializable>)',
      ].join('\n'),
    );
  });

  it('falls back to compactedContent when a CompactedEvent has only thought parts', () => {
    const events: Event[] = [
      createCompactedEvent({
        author: 'model',
        startTime: 1,
        endTime: 2,
        compactedContent: 'Recovered summary text.',
        content: {
          role: 'model',
          parts: [{text: 'Hidden summarizer thought.', thought: true}],
        },
      }),
    ];

    expect(formatEventsForPrompt(events)).toBe(
      'model: Recovered summary text.',
    );
  });

  it('skips credential-request function call and function response events', () => {
    const events: Event[] = [
      createTextEvent(1, 'Read my mail', 'user'),
      createEvent({
        author: 'model',
        content: {
          role: 'model',
          parts: [
            {
              functionCall: {
                id: 'adk-1',
                name: REQUEST_CREDENTIAL_FUNCTION_CALL_NAME,
                args: {
                  codeVerifier: 'sample-pkce-verifier',
                },
              },
            },
          ],
        },
      }),
      createEvent({
        author: 'user',
        content: {
          role: 'user',
          parts: [
            {
              functionResponse: {
                id: 'adk-1',
                name: REQUEST_CREDENTIAL_FUNCTION_CALL_NAME,
                response: {
                  authResponseUri:
                    'https://example.com/callback?code=sample-auth-code',
                  accessToken: 'sample-access-token',
                },
              },
            },
          ],
        },
      }),
      createTextEvent(4, 'Here is your mail.', 'model'),
    ];

    const formatted = formatEventsForPrompt(events);

    expect(formatted).not.toContain('sample-pkce-verifier');
    expect(formatted).not.toContain('sample-auth-code');
    expect(formatted).not.toContain('sample-access-token');
    expect(formatted).toBe('user: Read my mail\nmodel: Here is your mail.');
  });

  it('truncates large tool call arguments and tool responses at 2000 characters', () => {
    const largeValue = 'x'.repeat(2500);
    const events: Event[] = [
      createEvent({
        author: 'model',
        content: {
          role: 'model',
          parts: [
            {
              functionCall: {
                id: 'call-1',
                name: 'searchDocs',
                args: {query: largeValue},
              },
            },
          ],
        },
      }),
      createEvent({
        author: 'model',
        content: {
          role: 'user',
          parts: [
            {
              functionResponse: {
                id: 'call-1',
                name: 'searchDocs',
                response: {data: largeValue},
              },
            },
          ],
        },
      }),
    ];

    const formatted = formatEventsForPrompt(events);
    const lines = formatted.split('\n');

    expect(lines).toHaveLength(2);
    expect(lines[0]).toContain('model called tool: searchDocs(');
    expect(lines[0]).toContain('... [truncated 512 chars])');
    expect(lines[1]).toContain('Tool response from searchDocs:');
    expect(lines[1]).toContain('... [truncated 511 chars]');
    expect(lines[1].length).toBeLessThan(largeValue.length);
  });
});
