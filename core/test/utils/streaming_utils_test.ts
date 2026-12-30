/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  BlockedReason,
  Candidate,
  FinishReason,
  FunctionCall,
  GenerateContentResponse,
  Language,
  Part,
} from '@google/genai';
import {describe, expect, it, vi} from 'vitest';
import type {LlmResponse} from '../../src/models/llm_response.js';
import {JsonPathTracker} from '../../src/utils/json_path_tracker.js';
import {
  GeminiStreamingResponseAggregator,
  isEmptyContentPart,
} from '../../src/utils/streaming_utils.js';

// Mock generateClientFunctionCallId to return a fixed adk-prefixed ID for
// deterministic assertions while preserving AF_FUNCTION_CALL_ID_PREFIX.
vi.mock('../../src/events/event.js', async () => {
  const actual = (await vi.importActual(
    '../../src/events/event.js',
  )) as typeof import('../../src/events/event.js');
  return {
    ...actual,
    generateClientFunctionCallId: vi.fn(
      () => `${actual.AF_FUNCTION_CALL_ID_PREFIX}mocked-fc-id`,
    ),
  };
});

function createResponse(candidate: Candidate): GenerateContentResponse {
  const response = new GenerateContentResponse();
  response.candidates = [candidate];

  return response;
}

async function process(
  aggregator: GeminiStreamingResponseAggregator,
  responses: GenerateContentResponse[],
): Promise<LlmResponse[]> {
  const results: LlmResponse[] = [];
  for (const response of responses) {
    for await (const result of aggregator.processResponse(response)) {
      results.push(result);
    }
  }
  return results;
}

describe('GeminiStreamingResponseAggregator', () => {
  describe('Progressive Mode', () => {
    it('should aggregate text chunks', async () => {
      const aggregator = new GeminiStreamingResponseAggregator({
        isProgressiveMode: true,
      });

      const response1 = createResponse({
        content: {parts: [{text: 'Hello '}]},
        finishReason: FinishReason.STOP,
      });

      const response2 = createResponse({
        content: {parts: [{text: 'World!'}]},
        finishReason: FinishReason.STOP,
      });

      const results = [];
      for await (const res of aggregator.processResponse(response1)) {
        results.push(res);
      }
      for await (const res of aggregator.processResponse(response2)) {
        results.push(res);
      }

      expect(results.length).toBe(2);
      expect(results[0].partial).toBe(true);
      expect(results[1].partial).toBe(true);

      const finalResponse = aggregator.close();
      expect(finalResponse).toBeTruthy();
      expect(finalResponse?.content?.parts).toEqual([{text: 'Hello World!'}]);
      expect(finalResponse?.partial).toBe(false);
    });

    it('should aggregate thought chunks', async () => {
      const aggregator = new GeminiStreamingResponseAggregator({
        isProgressiveMode: true,
      });

      const response1 = createResponse({
        content: {parts: [{text: 'Thinking ', thought: true} as Part]},
        finishReason: FinishReason.STOP,
      });

      const response2 = createResponse({
        content: {parts: [{text: 'hard...', thought: true} as Part]},
        finishReason: FinishReason.STOP,
      });

      for await (const _ of aggregator.processResponse(response1)) {
        // Consume the stream to test it
      }

      for await (const _ of aggregator.processResponse(response2)) {
        // Consume the stream to test it
      }

      const finalResponse = aggregator.close();
      expect(finalResponse).toBeTruthy();
      expect(finalResponse?.content?.parts).toEqual([
        {text: 'Thinking hard...', thought: true},
      ]);
    });

    it('should preserve order of mixed text and thought chunks', async () => {
      const aggregator = new GeminiStreamingResponseAggregator({
        isProgressiveMode: true,
      });

      const response1 = createResponse({
        content: {parts: [{text: 'Thinking...', thought: true} as Part]},
        finishReason: FinishReason.STOP,
      });

      const response2 = createResponse({
        content: {parts: [{text: 'Final Answer'}]},
        finishReason: FinishReason.STOP,
      });

      for await (const _ of aggregator.processResponse(response1)) {
        // Consume the stream to test it
      }
      for await (const _ of aggregator.processResponse(response2)) {
        // Consume the stream to test it
      }

      const finalResponse = aggregator.close();
      expect(finalResponse).toBeTruthy();
      expect(finalResponse?.content?.parts).toEqual([
        {text: 'Thinking...', thought: true},
        {text: 'Final Answer'},
      ]);
    });

    it('should aggregate streaming function calls', async () => {
      const aggregator = new GeminiStreamingResponseAggregator({
        isProgressiveMode: true,
      });

      const response1 = createResponse({
        content: {
          parts: [
            {
              functionCall: {
                name: 'get_weather',
                partialArgs: [
                  {jsonPath: '$.location', stringValue: 'San Fran'},
                ],
                willContinue: true,
              } as unknown as FunctionCall,
            },
          ],
        },
        finishReason: FinishReason.STOP,
      });

      const response2 = createResponse({
        content: {
          parts: [
            {
              functionCall: {
                partialArgs: [{jsonPath: '$.location', stringValue: 'cisco'}],
                willContinue: false,
              } as unknown as FunctionCall,
            },
          ],
        },
        finishReason: FinishReason.STOP,
      });

      for await (const _ of aggregator.processResponse(response1)) {
        // Consume the stream to test it
      }
      for await (const _ of aggregator.processResponse(response2)) {
        // Consume the stream to test it
      }

      const finalResponse = aggregator.close();
      expect(finalResponse).toBeTruthy();
      expect(finalResponse?.content?.parts).toEqual([
        {
          functionCall: {
            name: 'get_weather',
            args: {location: 'San Francisco'},
            id: 'adk-mocked-fc-id',
          },
        },
      ]);
    });

    it('should handle non-streaming function calls', async () => {
      const aggregator = new GeminiStreamingResponseAggregator({
        isProgressiveMode: true,
      });

      const response = createResponse({
        content: {
          parts: [
            {
              functionCall: {
                name: 'get_weather',
                args: {location: 'New York'},
              },
            },
          ],
        },
        finishReason: FinishReason.STOP,
      });

      for await (const _ of aggregator.processResponse(response)) {
        // Consume the stream to test it
      }

      const finalResponse = aggregator.close();
      expect(finalResponse).toBeTruthy();
      expect(finalResponse?.content?.parts).toEqual([
        {
          functionCall: {
            name: 'get_weather',
            args: {location: 'New York'},
            id: 'adk-mocked-fc-id',
          },
        },
      ]);
    });

    it('preserves interleaved thought, text, and function call part order', async () => {
      const aggregator = new GeminiStreamingResponseAggregator({
        isProgressiveMode: true,
      });
      const callA: FunctionCall = {name: 'getWeather', args: {city: 'Tokyo'}};
      const callB: FunctionCall = {name: 'getWeather', args: {city: 'NYC'}};
      const chunks: Part[][] = [
        [{text: 'Thought 1a. ', thought: true}],
        [{text: 'Thought 1b.', thought: true}],
        [{text: 'Checking Tokyo. '}],
        [{text: 'And New York.'}],
        [{functionCall: {...callA}}],
        [{text: 'Thought 2a. ', thought: true}],
        [{text: 'Thought 2b.', thought: true}],
        [{functionCall: {...callB}}],
      ];

      const partials = await process(
        aggregator,
        chunks.map((parts, idx) =>
          createResponse({
            content: {role: 'model', parts},
            finishReason:
              idx === chunks.length - 1 ? FinishReason.STOP : undefined,
          }),
        ),
      );

      expect(partials.map((r) => r.partial)).toEqual(chunks.map(() => true));
      const finalResponse = aggregator.close();
      expect(finalResponse?.partial).toBe(false);
      expect(finalResponse?.content?.parts).toEqual([
        {text: 'Thought 1a. Thought 1b.', thought: true},
        {text: 'Checking Tokyo. And New York.'},
        {functionCall: {...callA, id: 'adk-mocked-fc-id'}},
        {text: 'Thought 2a. Thought 2b.', thought: true},
        {functionCall: {...callB, id: 'adk-mocked-fc-id'}},
      ]);
    });
  });

  describe('Non-Progressive Mode', () => {
    it('should aggregate text chunks in close', async () => {
      const aggregator = new GeminiStreamingResponseAggregator({
        isProgressiveMode: false,
      });

      const response1 = createResponse({
        content: {parts: [{text: 'Hello '}]},
        finishReason: FinishReason.STOP,
      });

      const response2 = createResponse({
        content: {parts: [{text: 'World!'}]},
        finishReason: FinishReason.STOP,
      });

      for await (const _ of aggregator.processResponse(response1)) {
        // Consume the stream to test it
      }
      for await (const _ of aggregator.processResponse(response2)) {
        // Consume the stream to test it
      }

      const finalResponse = aggregator.close();
      expect(finalResponse).toBeTruthy();
      expect(finalResponse?.content?.parts).toEqual([{text: 'Hello World!'}]);
    });

    it('should separate thought and text chunks in close', async () => {
      const aggregator = new GeminiStreamingResponseAggregator({
        isProgressiveMode: false,
      });

      const response1 = createResponse({
        content: {parts: [{text: 'Thinking...', thought: true} as Part]},
        finishReason: FinishReason.STOP,
      });

      const response2 = createResponse({
        content: {parts: [{text: 'Final Answer'}]},
        finishReason: FinishReason.STOP,
      });

      for await (const _ of aggregator.processResponse(response1)) {
        // Consume the stream to test it
      }
      for await (const _ of aggregator.processResponse(response2)) {
        // Consume the stream to test it
      }

      const finalResponse = aggregator.close();
      expect(finalResponse).toBeTruthy();
      expect(finalResponse?.content?.parts).toEqual([
        {text: 'Thinking...', thought: true},
        {text: 'Final Answer'},
      ]);
    });

    it('should yield partial text chunks as they arrive', async () => {
      const aggregator = new GeminiStreamingResponseAggregator({
        isProgressiveMode: false,
      });

      const response1 = createResponse({
        content: {parts: [{text: 'Hello '}]},
        finishReason: FinishReason.STOP,
      });

      const results = [];
      for await (const res of aggregator.processResponse(response1)) {
        results.push(res);
      }

      expect(results.length).toBe(1);
      expect(results[0].partial).toBe(true);
      expect(results[0].content?.parts).toEqual([{text: 'Hello '}]);
    });

    it('should yield partial thought chunks as they arrive', async () => {
      const aggregator = new GeminiStreamingResponseAggregator({
        isProgressiveMode: false,
      });

      const response1 = createResponse({
        content: {parts: [{text: 'Thinking...', thought: true} as Part]},
        finishReason: FinishReason.STOP,
      });

      const results = [];
      for await (const res of aggregator.processResponse(response1)) {
        results.push(res);
      }

      expect(results.length).toBe(1);
      expect(results[0].partial).toBe(true);
      expect(results[0].content?.parts).toEqual([
        {text: 'Thinking...', thought: true},
      ]);
    });

    it('should handle non-text chunks and flush accumulated text', async () => {
      const aggregator = new GeminiStreamingResponseAggregator({
        isProgressiveMode: false,
      });

      const response1 = createResponse({
        content: {parts: [{text: 'Some text '}]},
        finishReason: FinishReason.STOP,
      });

      const response2 = createResponse({
        content: {
          parts: [
            {
              functionCall: {
                name: 'get_weather',
                args: {location: 'San Francisco'},
              },
            },
          ],
        },
        finishReason: FinishReason.STOP,
      });

      const results = [];
      for await (const res of aggregator.processResponse(response1)) {
        results.push(res);
      }
      for await (const res of aggregator.processResponse(response2)) {
        results.push(res);
      }

      expect(results.length).toBe(2);
      expect(results[0].partial).toBe(true);
      expect(results[0].content?.parts).toEqual([{text: 'Some text '}]);

      expect(results[1].partial).toBe(false);
      expect(results[1].content?.parts).toEqual([{text: 'Some text '}]);

      expect(aggregator.close()?.content?.parts).toEqual([
        {
          functionCall: {
            name: 'get_weather',
            args: {location: 'San Francisco'},
            id: 'adk-mocked-fc-id',
          },
        },
      ]);
    });

    it('should emit tool calls once, from close', async () => {
      const aggregator = new GeminiStreamingResponseAggregator({
        isProgressiveMode: false,
      });

      const response1 = createResponse({
        content: {parts: [{text: 'Let me help with that. '}]},
        finishReason: FinishReason.STOP,
      });

      const response2 = createResponse({
        content: {
          parts: [
            {
              functionCall: {
                name: 'showForecastChart',
                args: {location: 'San Francisco'},
              },
            },
            {
              functionCall: {
                name: 'showQuickActions',
                args: {actions: ['Refresh', 'Share']},
              },
            },
          ],
        },
        finishReason: FinishReason.STOP,
      });

      const results = [];
      for await (const res of aggregator.processResponse(response1)) {
        results.push(res);
      }
      for await (const res of aggregator.processResponse(response2)) {
        results.push(res);
      }

      expect(results.length).toBe(2);
      expect(results[1].content?.parts).toEqual([
        {text: 'Let me help with that. '},
      ]);
      expect(results.some((r) => r.content?.parts?.[0]?.functionCall)).toBe(
        false,
      );
      expect(aggregator.close()?.content?.parts).toEqual([
        {
          functionCall: {
            name: 'showForecastChart',
            args: {location: 'San Francisco'},
            id: 'adk-mocked-fc-id',
          },
        },
        {
          functionCall: {
            name: 'showQuickActions',
            args: {actions: ['Refresh', 'Share']},
            id: 'adk-mocked-fc-id',
          },
        },
      ]);

      const finalResponse = aggregator.close();
      expect(finalResponse).toBeUndefined();
    });

    it('should emit parallel calls from separate chunks as one event, keeping the signature only on the first', async () => {
      const aggregator = new GeminiStreamingResponseAggregator({
        isProgressiveMode: false,
      });
      const chunks: Part[][] = [
        [
          {
            functionCall: {name: 'get_weather', args: {city: 'Paris'}},
            thoughtSignature: 'signature-a',
          },
        ],
        [{functionCall: {name: 'get_time', args: {city: 'Paris'}}}],
        [{functionCall: {name: 'get_weather', args: {city: 'Lima'}}}],
        // Trailing signature-only text does not end the run of calls.
        [{text: '', thoughtSignature: 'signature-b'}],
      ];

      const results = [];
      for (const parts of chunks) {
        for await (const res of aggregator.processResponse(
          createResponse({content: {role: 'model', parts}}),
        )) {
          results.push(res);
        }
      }

      expect(
        results.filter((r) => r.content?.parts?.some((p) => p.functionCall)),
      ).toEqual([]);
      expect(aggregator.close()?.content?.parts).toEqual([
        {
          functionCall: {
            name: 'get_weather',
            args: {city: 'Paris'},
            id: 'adk-mocked-fc-id',
          },
          thoughtSignature: 'signature-a',
        },
        {
          functionCall: {
            name: 'get_time',
            args: {city: 'Paris'},
            id: 'adk-mocked-fc-id',
          },
        },
        {
          functionCall: {
            name: 'get_weather',
            args: {city: 'Lima'},
            id: 'adk-mocked-fc-id',
          },
        },
      ]);
    });

    it('should flush held calls before text that follows them', async () => {
      const aggregator = new GeminiStreamingResponseAggregator({
        isProgressiveMode: false,
      });
      const chunks: Part[][] = [
        [{functionCall: {name: 'first', args: {}}, thoughtSignature: 'sig'}],
        [{functionCall: {name: 'second', args: {}}}, {text: 'Done.'}],
      ];

      const results = [];
      for (const parts of chunks) {
        for await (const res of aggregator.processResponse(
          createResponse({content: {role: 'model', parts}}),
        )) {
          results.push(res);
        }
      }

      expect(results.map((r) => [r.partial, r.content?.parts])).toEqual([
        [
          false,
          [
            {
              functionCall: {name: 'first', args: {}, id: 'adk-mocked-fc-id'},
              thoughtSignature: 'sig',
            },
            {functionCall: {name: 'second', args: {}, id: 'adk-mocked-fc-id'}},
          ],
        ],
        [true, [{text: 'Done.'}]],
      ]);
      expect(aggregator.close()?.content?.parts).toEqual([{text: 'Done.'}]);
    });

    it('should split mixed text and tool-call chunks into saveable events', async () => {
      const aggregator = new GeminiStreamingResponseAggregator({
        isProgressiveMode: false,
      });

      const response = createResponse({
        content: {
          parts: [
            {text: 'Let me help with that. '},
            {
              functionCall: {
                name: 'showForecastChart',
                args: {location: 'San Francisco'},
              },
            },
          ],
        },
        finishReason: FinishReason.STOP,
      });

      const results = [];
      for await (const res of aggregator.processResponse(response)) {
        results.push(res);
      }

      expect(results.length).toBe(1);
      expect(results[0].partial).toBe(false);
      expect(results[0].content?.parts).toEqual([
        {text: 'Let me help with that. '},
      ]);
      expect(aggregator.close()?.content?.parts).toEqual([
        {
          functionCall: {
            name: 'showForecastChart',
            args: {location: 'San Francisco'},
            id: 'adk-mocked-fc-id',
          },
        },
      ]);
    });
  });

  describe('JSONPath Plus Integration', () => {
    it('should support bracket notation in paths', async () => {
      const aggregator = new GeminiStreamingResponseAggregator({
        isProgressiveMode: true,
      });
      const response = createResponse({
        content: {
          parts: [
            {
              functionCall: {
                name: 'complex_func',
                partialArgs: [
                  {jsonPath: "$['user']['name']", stringValue: 'Alice'},
                ],
                willContinue: false,
              } as unknown as FunctionCall,
            },
          ],
        },
        finishReason: FinishReason.STOP,
      });

      for await (const _ of aggregator.processResponse(response)) {
        // just consume iterator
      }

      const finalResponse = aggregator.close();
      expect(finalResponse?.content?.parts).toEqual([
        {
          functionCall: {
            name: 'complex_func',
            args: {user: {name: 'Alice'}},
            id: 'adk-mocked-fc-id',
          },
        },
      ]);
    });

    it('should not pollute Object.prototype via a malicious jsonPath', async () => {
      const aggregator = new GeminiStreamingResponseAggregator({
        isProgressiveMode: true,
      });
      const response = createResponse({
        content: {
          parts: [
            {
              functionCall: {
                name: 'evil_func',
                partialArgs: [
                  {jsonPath: '$.__proto__.polluted', stringValue: 'PWNED'},
                  {
                    jsonPath: '$.constructor.prototype.polluted2',
                    stringValue: 'PWNED',
                  },
                ],
                willContinue: false,
              } as unknown as FunctionCall,
            },
          ],
        },
        finishReason: FinishReason.STOP,
      });

      for await (const _ of aggregator.processResponse(response)) {
        // just consume iterator
      }
      aggregator.close();

      expect(({} as Record<string, unknown>)['polluted']).toBeUndefined();
      expect(({} as Record<string, unknown>)['polluted2']).toBeUndefined();
    });

    it('should handle deeply nested structures and mixed notation', async () => {
      const aggregator = new GeminiStreamingResponseAggregator({
        isProgressiveMode: true,
      });
      const response = createResponse({
        content: {
          parts: [
            {
              functionCall: {
                name: 'nested_func',
                partialArgs: [
                  {jsonPath: "$.config['db'].port", numberValue: 5432},
                  {jsonPath: '$.config.db.host', stringValue: 'localhost'},
                  {jsonPath: "$.options['enableRetry']", boolValue: true},
                  {jsonPath: '$.cache', nullValue: true},
                ],
                willContinue: false,
              } as unknown as FunctionCall,
            },
          ],
        },
        finishReason: FinishReason.STOP,
      });

      for await (const _ of aggregator.processResponse(response)) {
        // just consume iterator
      }

      const finalResponse = aggregator.close();
      expect(finalResponse?.content?.parts).toEqual([
        {
          functionCall: {
            name: 'nested_func',
            args: {
              config: {
                db: {
                  port: 5432,
                  host: 'localhost',
                },
              },
              options: {
                enableRetry: true,
              },
              cache: null,
            },
            id: 'adk-mocked-fc-id',
          },
        },
      ]);
    });

    it('should accumulate string chunks across multiple partial updates at the same path', async () => {
      const aggregator = new GeminiStreamingResponseAggregator({
        isProgressiveMode: true,
      });

      const response1 = createResponse({
        content: {
          parts: [
            {
              functionCall: {
                name: 'concat_func',
                partialArgs: [
                  {jsonPath: '$.message.text', stringValue: 'Hello '},
                ],
                willContinue: true,
              } as unknown as FunctionCall,
            },
          ],
        },
        finishReason: FinishReason.STOP,
      });

      const response2 = createResponse({
        content: {
          parts: [
            {
              functionCall: {
                partialArgs: [
                  {jsonPath: '$.message.text', stringValue: 'World!'},
                ],
                willContinue: false,
              } as unknown as FunctionCall,
            },
          ],
        },
        finishReason: FinishReason.STOP,
      });

      for await (const _ of aggregator.processResponse(response1)) {
        // just consume iterator
      }
      for await (const _ of aggregator.processResponse(response2)) {
        // just consume iterator
      }

      const finalResponse = aggregator.close();
      expect(finalResponse?.content?.parts).toEqual([
        {
          functionCall: {
            name: 'concat_func',
            args: {
              message: {
                text: 'Hello World!',
              },
            },
            id: 'adk-mocked-fc-id',
          },
        },
      ]);
    });

    it('should yield final response when last chunk has no candidates (progressive mode)', async () => {
      const aggregator = new GeminiStreamingResponseAggregator({
        isProgressiveMode: true,
      });

      // First chunk: function call with candidates
      const chunkWithCandidate = createResponse({
        content: {
          parts: [
            {
              functionCall: {
                name: 'get_weather',
                args: {city: 'Seattle'},
              } as FunctionCall,
            },
          ],
        },
        finishReason: FinishReason.STOP,
      });

      // Final chunk: no candidates (Gemini stream termination signal)
      const emptyChunk = new GenerateContentResponse();
      emptyChunk.candidates = [];

      for await (const _ of aggregator.processResponse(chunkWithCandidate)) {
        // consume
      }
      for await (const _ of aggregator.processResponse(emptyChunk)) {
        // consume
      }

      const finalResponse = aggregator.close();
      expect(finalResponse).toBeTruthy();
      expect(finalResponse?.partial).toBe(false);
      expect(finalResponse?.content?.parts).toHaveLength(1);
      expect(finalResponse?.content?.parts?.[0]?.functionCall?.name).toBe(
        'get_weather',
      );
    });
  });

  describe('Non-Progressive Mode', () => {
    it('should return undefined from close() when no data accumulated and last chunk has no candidates', async () => {
      const aggregator = new GeminiStreamingResponseAggregator({
        isProgressiveMode: false,
      });

      const emptyChunk = new GenerateContentResponse();
      emptyChunk.candidates = [];

      for await (const _ of aggregator.processResponse(emptyChunk)) {
        // consume
      }

      const finalResponse = aggregator.close();
      expect(finalResponse).toBeUndefined();
    });
  });

  describe('Metadata and Helper checks', () => {
    it('isEmptyContentPart should correctly identify non-empty parts with fileData', () => {
      const filePart: Part = {
        fileData: {
          fileUri: 'https://example.com/img.png',
          mimeType: 'image/png',
        },
      };
      expect(isEmptyContentPart(filePart)).toBe(false);

      const emptyPart: Part = {
        text: '',
      };
      expect(isEmptyContentPart(emptyPart)).toBe(true);
    });

    it('should capture metadata on trailing empty chunk early return', async () => {
      const aggregator = new GeminiStreamingResponseAggregator({
        isProgressiveMode: true,
      });

      // 1. Simulate function call
      const response1 = createResponse({
        content: {
          parts: [
            {
              functionCall: {
                name: 'get_weather',
                args: {location: 'San Francisco'},
              },
            },
          ],
        },
        finishReason: FinishReason.STOP,
      });

      for await (const _ of aggregator.processResponse(response1)) {
        // consume
      }

      // 2. Simulate trailing empty STOP chunk with metadata
      const response2 = createResponse({
        content: {
          parts: [{text: ''}],
        },
        finishReason: FinishReason.STOP,
        groundingMetadata: {
          groundingChunks: [
            {web: {uri: 'https://google.com', title: 'Google'}},
          ],
        },
      });
      response2.usageMetadata = {
        promptTokenCount: 10,
        candidatesTokenCount: 20,
        totalTokenCount: 30,
      };

      const yieldResults = [];
      for await (const res of aggregator.processResponse(response2)) {
        yieldResults.push(res);
      }

      // verify that it returned early (yielded nothing new)
      expect(yieldResults).toHaveLength(0);

      // 3. Close the aggregator and verify metadata was preserved
      const finalResponse = aggregator.close();
      expect(finalResponse).toBeTruthy();
      expect(finalResponse?.usageMetadata).toEqual({
        promptTokenCount: 10,
        candidatesTokenCount: 20,
        totalTokenCount: 30,
      });
      expect(finalResponse?.groundingMetadata).toEqual({
        groundingChunks: [{web: {uri: 'https://google.com', title: 'Google'}}],
      });
    });

    it('should capture metadata on trailing empty chunk with zero parts early return', async () => {
      const aggregator = new GeminiStreamingResponseAggregator({
        isProgressiveMode: true,
      });

      // 1. Simulate function call
      const response1 = createResponse({
        content: {
          parts: [
            {
              functionCall: {
                name: 'get_weather',
                args: {location: 'San Francisco'},
              },
            },
          ],
        },
        finishReason: FinishReason.STOP,
      });

      for await (const _ of aggregator.processResponse(response1)) {
        // consume
      }

      // 2. Simulate trailing empty STOP chunk with no candidates or empty parts
      const response2 = createResponse({
        finishReason: FinishReason.STOP,
      });
      response2.usageMetadata = {
        promptTokenCount: 10,
        candidatesTokenCount: 20,
        totalTokenCount: 30,
      };

      const yieldResults = [];
      for await (const res of aggregator.processResponse(response2)) {
        yieldResults.push(res);
      }

      // verify that it returned early (yielded nothing new)
      expect(yieldResults).toHaveLength(0);

      // 3. Close the aggregator and verify metadata was preserved
      const finalResponse = aggregator.close();
      expect(finalResponse).toBeTruthy();
      expect(finalResponse?.usageMetadata).toEqual({
        promptTokenCount: 10,
        candidatesTokenCount: 20,
        totalTokenCount: 30,
      });
    });

    it('should preserve metadata in close() when no parts are accumulated in non-progressive mode', async () => {
      const aggregator = new GeminiStreamingResponseAggregator({
        isProgressiveMode: false,
      });

      // 1. Simulate a chunk carrying code (flushed as it arrives, so nothing
      // is left for close())
      const response1 = createResponse({
        content: {
          parts: [
            {executableCode: {code: 'print(1)', language: Language.PYTHON}},
          ],
        },
        finishReason: FinishReason.STOP,
      });

      const results1 = [];
      for await (const res of aggregator.processResponse(response1)) {
        results1.push(res);
      }
      expect(results1).toHaveLength(1);

      // 2. Trailing empty STOP chunk with usageMetadata
      const response2 = createResponse({
        finishReason: FinishReason.STOP,
      });
      response2.usageMetadata = {
        promptTokenCount: 15,
        candidatesTokenCount: 25,
        totalTokenCount: 40,
      };

      const results2 = [];
      for await (const res of aggregator.processResponse(response2)) {
        results2.push(res);
      }
      expect(results2).toHaveLength(0); // Suppressed early return

      // 3. Call close() and verify the trailing usage metadata is preserved
      // WITHOUT emitting an empty-parts model content. Emitting
      // `content: { parts: [] }` here corrupts the session history and makes the
      // Vertex AI backend reject the next request with HTTP 400 "must include at
      // least one parts field" (google/adk-js#21, #22); the metadata-only
      // close() response therefore omits `content` entirely.
      const finalResponse = aggregator.close();
      expect(finalResponse).toBeDefined();
      expect(finalResponse?.content).toBeUndefined();
      expect(finalResponse?.usageMetadata).toEqual({
        promptTokenCount: 15,
        candidatesTokenCount: 25,
        totalTokenCount: 40,
      });
    });
  });

  describe('Additional Suppressing Tests in Non-Progressive Mode', () => {
    it('should suppress trailing empty STOP chunk with zero parts after a function call in non-progressive mode', async () => {
      const aggregator = new GeminiStreamingResponseAggregator({
        isProgressiveMode: false,
      });

      // 1. Chunk with a function call
      const response1 = createResponse({
        content: {
          parts: [
            {
              functionCall: {
                name: 'get_weather',
                args: {location: 'San Francisco'},
              },
            },
          ],
        },
        finishReason: FinishReason.STOP,
      });

      const results1 = [];
      for await (const res of aggregator.processResponse(response1)) {
        results1.push(res);
      }
      expect(results1).toHaveLength(0);

      // 2. Trailing empty STOP chunk with zero parts
      const response2 = createResponse({
        finishReason: FinishReason.STOP,
      });

      const results2 = [];
      for await (const res of aggregator.processResponse(response2)) {
        results2.push(res);
      }
      expect(results2).toHaveLength(0); // Should be suppressed/returned early

      const finalResponse = aggregator.close();
      expect(finalResponse?.errorCode).toBeUndefined();
      expect(finalResponse?.content?.parts?.[0]?.functionCall?.name).toBe(
        'get_weather',
      );
    });

    it('should suppress trailing empty STOP chunk for normal text streams in non-progressive mode', async () => {
      const aggregator = new GeminiStreamingResponseAggregator({
        isProgressiveMode: false,
      });

      // 1. Chunk with text
      const response1 = createResponse({
        content: {parts: [{text: 'Hello '}]},
        finishReason: FinishReason.STOP,
      });

      const results1 = [];
      for await (const res of aggregator.processResponse(response1)) {
        results1.push(res);
      }
      expect(results1).toHaveLength(1);

      // 2. Trailing empty STOP chunk
      const response2 = createResponse({
        finishReason: FinishReason.STOP,
      });

      const results2 = [];
      for await (const res of aggregator.processResponse(response2)) {
        results2.push(res);
      }
      expect(results2).toHaveLength(0); // Should be suppressed
    });

    it('should NOT suppress trailing empty chunk with non-STOP finish reason in non-progressive mode', async () => {
      const aggregator = new GeminiStreamingResponseAggregator({
        isProgressiveMode: false,
      });

      // 1. Trailing empty chunk with SAFETY block
      const response = createResponse({
        finishReason: FinishReason.SAFETY,
      });

      const results = [];
      for await (const res of aggregator.processResponse(response)) {
        results.push(res);
      }
      expect(results).toHaveLength(1); // Should NOT be suppressed, because it is an error
      expect(results[0].errorCode).toBe(FinishReason.SAFETY);
    });
  });
});

describe('GeminiStreamingResponseAggregator with inline audio', () => {
  const audioPart: Part = {inlineData: {mimeType: 'audio/pcm', data: 'AAAA'}};

  it('does not flush buffered text before a chunk that starts with inline data', async () => {
    const aggregator = new GeminiStreamingResponseAggregator({
      isProgressiveMode: false,
    });

    const results = await process(aggregator, [
      createResponse({content: {parts: [{text: 'Hello '}]}}),
      createResponse({content: {role: 'model', parts: [audioPart]}}),
      createResponse({content: {parts: [{text: 'world'}]}}),
    ]);

    expect(results.map((r) => [r.content?.parts, r.partial])).toEqual([
      [[{text: 'Hello '}], true],
      [[audioPart], false],
      [[{text: 'world'}], true],
    ]);
    expect(aggregator.close()?.content?.parts).toEqual([{text: 'Hello world'}]);
  });

  it('flushes buffered text when the inline data is not the first part', async () => {
    const aggregator = new GeminiStreamingResponseAggregator({
      isProgressiveMode: false,
    });

    const results = await process(aggregator, [
      createResponse({content: {parts: [{text: 'Hello'}]}}),
      createResponse({
        content: {role: 'model', parts: [{text: ' there'}, audioPart]},
      }),
    ]);

    expect(results.map((r) => [r.content?.parts, r.partial])).toEqual([
      [[{text: 'Hello'}], true],
      [[{text: 'Hello there'}], false],
      [[audioPart], false],
    ]);
    expect(aggregator.close()).toBeUndefined();
  });

  it('keeps flushing buffered text before other non-text parts', async () => {
    const aggregator = new GeminiStreamingResponseAggregator({
      isProgressiveMode: false,
    });
    const filePart: Part = {
      fileData: {mimeType: 'image/png', fileUri: 'gs://bucket/image.png'},
    };

    const results = await process(aggregator, [
      createResponse({content: {parts: [{text: 'See'}]}}),
      createResponse({content: {role: 'model', parts: [filePart]}}),
    ]);

    expect(results.map((r) => [r.content?.parts, r.partial])).toEqual([
      [[{text: 'See'}], true],
      [[{text: 'See'}], false],
      [[filePart], false],
    ]);
  });
});

describe('GeminiStreamingResponseAggregator with parallel function calls', () => {
  async function processChunks(
    aggregator: GeminiStreamingResponseAggregator,
    chunks: Array<Part[] | Candidate>,
  ) {
    const results = [];
    for (const chunk of chunks) {
      const candidate: Candidate = Array.isArray(chunk)
        ? {content: {role: 'model', parts: chunk}}
        : chunk;
      for await (const result of aggregator.processResponse(
        createResponse(candidate),
      )) {
        results.push(result);
      }
    }
    return results;
  }

  function call(name: string, thoughtSignature?: string, id?: string): Part {
    return {
      functionCall: {name, args: {}, ...(id ? {id} : {})},
      ...(thoughtSignature ? {thoughtSignature} : {}),
    };
  }

  function summarize(parts: Part[] | undefined) {
    return (parts ?? []).map((p) => {
      const sig = p.thoughtSignature ? `+${p.thoughtSignature}` : '';
      return p.functionCall
        ? `call:${p.functionCall.name}${sig}`
        : `${p.thought ? 'thought' : 'text'}:${p.text ?? ''}${sig}`;
    });
  }

  function nonProgressive() {
    return new GeminiStreamingResponseAggregator({isProgressiveMode: false});
  }

  it('never yields function calls in partial events', async () => {
    const aggregator = nonProgressive();

    const results = await processChunks(aggregator, [
      [{text: 'Checking ', thought: true}],
      [{text: 'Let me look. '}],
      [call('a', 'sig-a')],
      [call('b'), {text: 'Between. '}],
      [{text: 'More. '}, call('c', 'sig-c')],
      [call('d')],
    ]);
    const finalResponse = aggregator.close();

    for (const result of results) {
      if (result.partial) {
        expect(result.content?.parts?.some((p) => p.functionCall)).toBe(false);
      }
    }
    const allCalls = [...results, finalResponse!]
      .filter((r) => !r.partial)
      .flatMap((r) => r.content?.parts ?? [])
      .filter((p) => p.functionCall)
      .map((p) => p.functionCall!.name);
    expect(allCalls).toEqual(['a', 'b', 'c', 'd']);
  });

  it('emits thoughts before the calls and groups the calls, as Gemini 3 streams them with thinking on', async () => {
    const aggregator = nonProgressive();

    const results = await processChunks(aggregator, [
      [{text: 'Planning ', thought: true}],
      [{text: 'the lookups.', thought: true}],
      [call('get_weather', 'sig-1')],
      [call('get_time')],
      [call('get_weather')],
      {
        content: {role: 'model', parts: [{text: ''}]},
        finishReason: FinishReason.STOP,
      },
    ]);
    const finalResponse = aggregator.close();

    expect(
      results.filter((r) => !r.partial).map((r) => summarize(r.content?.parts)),
    ).toEqual([['thought:Planning the lookups.']]);
    expect(summarize(finalResponse?.content?.parts)).toEqual([
      'call:get_weather+sig-1',
      'call:get_time',
      'call:get_weather',
    ]);
    expect(finalResponse?.partial).toBe(false);
    expect(finalResponse?.errorCode).toBeUndefined();
  });

  it('emits the text before the calls as its own event, as Gemini 3 streams text then calls', async () => {
    const aggregator = nonProgressive();

    const results = await processChunks(aggregator, [
      [{text: 'I will check '}],
      [{text: 'both cities.'}],
      [call('get_weather', 'sig-1')],
      [call('get_weather')],
    ]);
    const finalResponse = aggregator.close();

    expect(
      results.map((r) => [r.partial, summarize(r.content?.parts)]),
    ).toEqual([
      [true, ['text:I will check ']],
      [true, ['text:both cities.']],
      [false, ['text:I will check both cities.']],
    ]);
    expect(summarize(finalResponse?.content?.parts)).toEqual([
      'call:get_weather+sig-1',
      'call:get_weather',
    ]);
  });

  it('keeps calls that arrive in one chunk together, as Gemini 2.5 streams them', async () => {
    const aggregator = nonProgressive();

    const results = await processChunks(aggregator, [
      {
        content: {
          role: 'model',
          parts: [call('a', 'sig-a'), call('b'), call('c')],
        },
        finishReason: FinishReason.STOP,
      },
    ]);
    const finalResponse = aggregator.close();

    expect(results).toEqual([]);
    expect(summarize(finalResponse?.content?.parts)).toEqual([
      'call:a+sig-a',
      'call:b',
      'call:c',
    ]);
    expect(finalResponse?.finishReason).toBe(FinishReason.STOP);
  });

  it('keeps a call that follows a signature-only empty text part in the same run', async () => {
    const aggregator = nonProgressive();

    const results = await processChunks(aggregator, [
      [
        call('a', 'sig-a'),
        {text: '', thoughtSignature: 'sig-empty'},
        call('b'),
      ],
    ]);
    const finalResponse = aggregator.close();

    expect(
      results.some((r) => r.content?.parts?.some((p) => p.functionCall)),
    ).toBe(false);
    expect(summarize(finalResponse?.content?.parts)).toEqual([
      'call:a+sig-a',
      'text:+sig-empty',
      'call:b',
    ]);
  });

  it('keeps parallel calls in one run across an intermediate signature-only chunk', async () => {
    const aggregator = nonProgressive();

    const results = await processChunks(aggregator, [
      [call('a', 'sig-a')],
      [{text: '', thoughtSignature: 'sig-empty'}],
      [call('b')],
    ]);
    const finalResponse = aggregator.close();

    expect(results).toEqual([]);
    expect(summarize(finalResponse?.content?.parts)).toEqual([
      'call:a+sig-a',
      'text:+sig-empty',
      'call:b',
    ]);
  });

  it('returns held calls together with the error when the stream ends with a non-STOP finish reason', async () => {
    const aggregator = nonProgressive();

    const results = await processChunks(aggregator, [
      [call('a', 'sig-a')],
      [call('b')],
      {
        content: {role: 'model', parts: [{text: ''}]},
        finishReason: FinishReason.MAX_TOKENS,
        finishMessage: 'Output truncated.',
      },
    ]);
    const finalResponse = aggregator.close();

    expect(
      results.some((r) => r.content?.parts?.some((p) => p.functionCall)),
    ).toBe(false);
    expect(summarize(finalResponse?.content?.parts)).toEqual([
      'call:a+sig-a',
      'call:b',
    ]);
    expect(finalResponse?.partial).toBe(false);
    expect(finalResponse?.finishReason).toBe(FinishReason.MAX_TOKENS);
    expect(finalResponse?.errorCode).toBe(FinishReason.MAX_TOKENS);
    expect(finalResponse?.errorMessage).toBe('Output truncated.');
  });

  it('does not copy a signature onto calls separated from it by text', async () => {
    // Known gap: text between calls ends the run, so the later call lands in
    // its own content without a signature. It must not get a copy of the
    // earlier signature (google/adk-js#1187).
    const aggregator = nonProgressive();

    const results = await processChunks(aggregator, [
      [call('a', 'sig-a')],
      [{text: 'Now the second one.'}],
      [call('b')],
    ]);
    const finalResponse = aggregator.close();

    expect(
      results.filter((r) => !r.partial).map((r) => summarize(r.content?.parts)),
    ).toEqual([['call:a+sig-a'], ['text:Now the second one.']]);
    expect(summarize(finalResponse?.content?.parts)).toEqual(['call:b']);
  });

  it('keeps server-provided call ids and generates the missing ones', async () => {
    const aggregator = nonProgressive();

    await processChunks(aggregator, [
      [call('a', 'sig-a', 'server-id-a')],
      [call('b')],
    ]);
    const finalResponse = aggregator.close();

    expect(
      finalResponse?.content?.parts?.map((p) => p.functionCall?.id),
    ).toEqual(['server-id-a', 'adk-mocked-fc-id']);
  });

  it('does not copy the first signature onto later calls in progressive mode', async () => {
    const aggregator = new GeminiStreamingResponseAggregator({
      isProgressiveMode: true,
    });

    await processChunks(aggregator, [
      [call('a', 'sig-a')],
      [call('b')],
      [call('c')],
    ]);
    const finalResponse = aggregator.close();

    expect(summarize(finalResponse?.content?.parts)).toEqual([
      'call:a+sig-a',
      'call:b',
      'call:c',
    ]);
  });
});

describe('GeminiStreamingResponseAggregator close', () => {
  async function drain(
    aggregator: GeminiStreamingResponseAggregator,
    responses: GenerateContentResponse[],
  ) {
    for (const response of responses) {
      for await (const result of aggregator.processResponse(response)) {
        void result;
      }
    }
  }

  it('returns undefined from close when no responses were processed', () => {
    const aggregator = new GeminiStreamingResponseAggregator({
      isProgressiveMode: false,
    });

    expect(aggregator.close()).toBeUndefined();
  });

  it('clears errorCode and errorMessage on close after FinishReason.STOP', async () => {
    const aggregator = new GeminiStreamingResponseAggregator({
      isProgressiveMode: false,
    });
    await drain(aggregator, [
      createResponse({
        content: {parts: [{text: 'Hello'}]},
        finishReason: FinishReason.STOP,
      }),
    ]);

    const closed = aggregator.close();
    expect(closed).toBeDefined();
    expect(closed?.content?.parts).toEqual([{text: 'Hello'}]);
    expect(closed?.errorCode).toBeUndefined();
    expect(closed?.errorMessage).toBeUndefined();
  });

  it('preserves aggregated text alongside errorCode and errorMessage on close after an error finish reason', async () => {
    const aggregator = new GeminiStreamingResponseAggregator({
      isProgressiveMode: false,
    });
    await drain(aggregator, [
      createResponse({
        content: {parts: [{text: 'Error'}]},
        finishReason: FinishReason.RECITATION,
        finishMessage: 'Recitation error',
      }),
    ]);

    const closed = aggregator.close();
    expect(closed).toBeDefined();
    expect(closed?.content?.parts).toEqual([{text: 'Error'}]);
    expect(closed?.errorCode).toBe(FinishReason.RECITATION);
    expect(closed?.errorMessage).toBe('Recitation error');
  });

  it.each([false, true])(
    'preserves avgLogprobs and logprobsResult from chunks and suppressed empty STOP chunks (progressive=%s)',
    async (isProgressiveMode) => {
      const aggregator = new GeminiStreamingResponseAggregator({
        isProgressiveMode,
      });
      const logprobsResult = {
        chosenCandidates: [{token: 'Hello', tokenId: 1, logProbability: -0.1}],
        topCandidates: [
          {candidates: [{token: 'Hello', tokenId: 1, logProbability: -0.1}]},
        ],
      };

      await drain(aggregator, [
        createResponse({
          content: {parts: [{text: 'Hello'}]},
          avgLogprobs: -0.5,
        }),
        createResponse({
          content: {parts: [{text: ''}]},
          finishReason: FinishReason.STOP,
          avgLogprobs: 0,
          logprobsResult,
        }),
      ]);

      const closed = aggregator.close();
      expect(closed).toBeDefined();
      expect(closed?.content?.parts).toEqual([{text: 'Hello'}]);
      expect(closed?.avgLogprobs).toBe(0);
      expect(closed?.logprobsResult).toEqual(logprobsResult);
    },
  );

  it('emits logprobs on metadata-only close after executableCode and suppressed empty STOP chunk', async () => {
    const aggregator = new GeminiStreamingResponseAggregator({
      isProgressiveMode: false,
    });
    const logprobsResult = {
      chosenCandidates: [{token: 'call', tokenId: 2, logProbability: -0.2}],
    };

    const emitted = [];
    for await (const res of aggregator.processResponse(
      createResponse({
        content: {
          parts: [
            {executableCode: {code: 'print(1)', language: Language.PYTHON}},
          ],
        },
      }),
    )) {
      emitted.push(res);
    }
    for await (const res of aggregator.processResponse(
      createResponse({
        finishReason: FinishReason.STOP,
        avgLogprobs: -0.25,
        logprobsResult,
      }),
    )) {
      emitted.push(res);
    }

    expect(emitted).toHaveLength(1);
    const closed = aggregator.close();
    expect(closed).toBeDefined();
    expect(closed?.content).toBeUndefined();
    expect(closed?.avgLogprobs).toBe(-0.25);
    expect(closed?.logprobsResult).toEqual(logprobsResult);
    expect(closed?.partial).toBe(false);
  });

  it('emits logprobs alongside held function call on close after suppressed empty STOP chunk', async () => {
    const aggregator = new GeminiStreamingResponseAggregator({
      isProgressiveMode: false,
    });
    const logprobsResult = {
      chosenCandidates: [{token: 'call', tokenId: 2, logProbability: -0.2}],
    };

    const emitted = [];
    for await (const res of aggregator.processResponse(
      createResponse({
        content: {
          parts: [
            {
              functionCall: {
                name: 'getWeather',
                args: {city: 'Seattle'},
              },
            },
          ],
        },
      }),
    )) {
      emitted.push(res);
    }
    for await (const res of aggregator.processResponse(
      createResponse({
        finishReason: FinishReason.STOP,
        avgLogprobs: -0.25,
        logprobsResult,
      }),
    )) {
      emitted.push(res);
    }

    expect(emitted).toHaveLength(0);
    const closed = aggregator.close();
    expect(closed).toBeDefined();
    expect(closed?.content?.parts?.[0]?.functionCall?.name).toBe('getWeather');
    expect(closed?.avgLogprobs).toBe(-0.25);
    expect(closed?.logprobsResult).toEqual(logprobsResult);
    expect(closed?.partial).toBe(false);
  });

  it.each([false, true])(
    'accumulates logprobsResult and computes token-weighted avgLogprobs across multiple text chunks (progressive=%s)',
    async (isProgressiveMode) => {
      const aggregator = new GeminiStreamingResponseAggregator({
        isProgressiveMode,
      });
      const chunk1Logprobs = {
        chosenCandidates: [
          {token: 'Hello', tokenId: 1, logProbability: -0.1},
          {token: ' ', tokenId: 2, logProbability: -0.3},
        ],
        topCandidates: [
          {candidates: [{token: 'Hello', tokenId: 1, logProbability: -0.1}]},
          {candidates: [{token: ' ', tokenId: 2, logProbability: -0.3}]},
        ],
        logProbabilitySum: -0.4,
      };
      const chunk2Logprobs = {
        chosenCandidates: [{token: 'world!', tokenId: 3, logProbability: -0.8}],
        topCandidates: [
          {candidates: [{token: 'world!', tokenId: 3, logProbability: -0.8}]},
        ],
        logProbabilitySum: -0.8,
      };

      await drain(aggregator, [
        createResponse({
          content: {parts: [{text: 'Hello '}]},
          avgLogprobs: -0.2,
          logprobsResult: chunk1Logprobs,
        }),
        createResponse({
          content: {parts: [{text: 'world!'}]},
          finishReason: FinishReason.STOP,
          avgLogprobs: -0.8,
          logprobsResult: chunk2Logprobs,
        }),
      ]);

      const closed = aggregator.close();
      expect(closed).toBeDefined();
      expect(closed?.content?.parts).toEqual([{text: 'Hello world!'}]);
      expect(closed?.avgLogprobs).toBeCloseTo(-0.4, 10);
      expect(closed?.logprobsResult?.chosenCandidates).toEqual([
        ...chunk1Logprobs.chosenCandidates,
        ...chunk2Logprobs.chosenCandidates,
      ]);
      expect(closed?.logprobsResult?.topCandidates).toEqual([
        ...chunk1Logprobs.topCandidates,
        ...chunk2Logprobs.topCandidates,
      ]);
      expect(closed?.logprobsResult?.logProbabilitySum).toBeCloseTo(-1.2, 10);
      expect(chunk1Logprobs.chosenCandidates).toHaveLength(2);
      expect(chunk1Logprobs.topCandidates).toHaveLength(2);
    },
  );

  it.each([false, true])(
    'falls back to last-chunk avgLogprobs when chosenCandidates counts are missing on a chunk (progressive=%s)',
    async (isProgressiveMode) => {
      const aggregator = new GeminiStreamingResponseAggregator({
        isProgressiveMode,
      });

      await drain(aggregator, [
        createResponse({
          content: {parts: [{text: 'Hello '}]},
          avgLogprobs: -0.2,
          logprobsResult: {
            chosenCandidates: [
              {token: 'Hello', tokenId: 1, logProbability: -0.2},
            ],
          },
        }),
        createResponse({
          content: {parts: [{text: 'world!'}]},
          finishReason: FinishReason.STOP,
          avgLogprobs: -0.6,
        }),
      ]);

      const closed = aggregator.close();
      expect(closed).toBeDefined();
      expect(closed?.content?.parts).toEqual([{text: 'Hello world!'}]);
      expect(closed?.avgLogprobs).toBe(-0.6);
      expect(closed?.logprobsResult).toEqual({
        chosenCandidates: [{token: 'Hello', tokenId: 1, logProbability: -0.2}],
      });
    },
  );
});

describe('ProgressiveStrategy path assembly', () => {
  it('assembles array elements, nested matrices, sparse indices, and escaped keys', async () => {
    const aggregator = new GeminiStreamingResponseAggregator({
      isProgressiveMode: true,
    });

    const response1 = createResponse({
      content: {
        parts: [
          {
            functionCall: {
              name: 'complexArgs',
              partialArgs: [
                {jsonPath: '$.items[0]', stringValue: 'first'},
                {jsonPath: '$.items[2]', stringValue: 'third'},
                {jsonPath: '$.items[20000]', stringValue: 'ignored'},
                {
                  jsonPath: '$.excessive' + '[10000]'.repeat(50),
                  stringValue: 'ignored',
                },
                {jsonPath: '$.matrix[0][1]', numberValue: 42},
                {jsonPath: "$['a\\'b']", stringValue: 'singleQuote'},
                {jsonPath: "$['x[0]']", boolValue: true},
                {jsonPath: "$['0']", stringValue: 'numericKey'},
                {jsonPath: "$['a\\\\b']", nullValue: 'NULL_VALUE'},
              ],
              willContinue: false,
            },
          },
        ],
      },
      finishReason: FinishReason.STOP,
    });

    for await (const _ of aggregator.processResponse(response1)) {
      // consume
    }

    const finalResponse = aggregator.close();
    expect(finalResponse?.content?.parts).toEqual([
      {
        functionCall: {
          name: 'complexArgs',
          args: {
            items: ['first', null, 'third'],
            matrix: [[null, 42]],
            "a'b": 'singleQuote',
            'x[0]': true,
            '0': 'numericKey',
            'a\\b': null,
          },
          id: 'adk-mocked-fc-id',
        },
      },
    ]);
  });
});

describe('JsonPathTracker and GeminiStreamingResponseAggregator interoperability', () => {
  async function aggregateTrackedJson(
    toolName: string,
    chunks: string[],
  ): Promise<Record<string, unknown> | undefined> {
    const tracker = new JsonPathTracker();
    const aggregator = new GeminiStreamingResponseAggregator({
      isProgressiveMode: true,
    });

    let sentName = false;
    for (let i = 0; i < chunks.length; i++) {
      const partialArgs = tracker.handleChunk(chunks[i]);
      const isLast = i === chunks.length - 1;
      if (partialArgs.length === 0 && !isLast) {
        continue;
      }

      const functionCall: FunctionCall = {
        name: sentName ? undefined : toolName,
        partialArgs,
        willContinue: !isLast,
      };
      sentName = true;
      const response = createResponse({
        content: {parts: [{functionCall}]},
        finishReason: isLast ? FinishReason.STOP : undefined,
      });

      for await (const _ of aggregator.processResponse(response)) {
        // consume
      }
    }

    return aggregator.close()?.content?.parts?.[0]?.functionCall?.args;
  }

  it('reconstructs nested objects, arrays, escaped keys, scalars, and surrogate pairs', async () => {
    const chunks = [
      '{"location": ',
      '"San ',
      'Francisco", "items": ["a',
      'bc", "def"], "matrix": [[1, ',
      '-2.5]], "a\'b": "qu',
      'ote", "x[0]": true, "0": null, "a\\\\b": "slash", "emoji": "hi \\ud83d',
      '\\ude00!"}',
    ];
    const fullJson = chunks.join('');

    const args = await aggregateTrackedJson('searchPlaces', chunks);

    expect(args).toEqual(JSON.parse(fullJson));
    expect(Array.isArray(args?.['items'])).toBe(true);
    expect(Array.isArray(args?.['matrix'])).toBe(true);
  });

  it('drops valueless empty containers and float64 overflow values during aggregation', async () => {
    const emptyArgs = await aggregateTrackedJson('noopTool', [
      '{"emptyObj": {}, "emptyArr": []}',
    ]);
    expect(emptyArgs).toEqual({});

    const overflowArgs = await aggregateTrackedJson('overflowTool', [
      '{"huge": 1e309}',
    ]);
    expect(overflowArgs).toEqual({});
  });

  it('reconstructs objects with numeric-string keys without cross-field corruption', async () => {
    const chunks = [
      '{"summary": "Q1 report", "2026": "Revenue ',
      'grew 20%',
      '"}',
    ];
    const args = await aggregateTrackedJson('reportTool', chunks);

    expect(args).toEqual(JSON.parse(chunks.join('')));
  });
});

describe('GeminiStreamingResponseAggregator modelVersion propagation', () => {
  it.each([false, true])(
    'preserves modelVersion on partial chunks, close, and suppressed empty STOP chunks (progressive=%s)',
    async (isProgressiveMode) => {
      const aggregator = new GeminiStreamingResponseAggregator({
        isProgressiveMode,
      });

      const chunk1 = createResponse({
        content: {parts: [{text: 'Hello '}]},
      });
      chunk1.modelVersion = 'gemini-flash-latest';

      const chunk2 = createResponse({
        content: {parts: [{text: ''}]},
        finishReason: FinishReason.STOP,
        groundingMetadata: {groundingChunks: []},
      });
      chunk2.modelVersion = 'gemini-flash-latest-001';

      const partials = [];
      for await (const res of aggregator.processResponse(chunk1)) {
        partials.push(res);
      }
      for await (const res of aggregator.processResponse(chunk2)) {
        partials.push(res);
      }

      expect(partials).toHaveLength(1);
      expect(partials[0]?.modelVersion).toBe('gemini-flash-latest');

      const closed = aggregator.close();
      expect(closed).toBeDefined();
      expect(closed?.content?.parts).toEqual([{text: 'Hello '}]);
      expect(closed?.modelVersion).toBe('gemini-flash-latest-001');
    },
  );

  it('preserves modelVersion on non-progressive flushed text and function call responses', async () => {
    const aggregator = new GeminiStreamingResponseAggregator({
      isProgressiveMode: false,
    });

    const textChunk = createResponse({
      content: {parts: [{text: 'Checking '}]},
    });
    textChunk.modelVersion = 'gemini-flash-latest';

    const fcChunk = createResponse({
      content: {
        parts: [
          {
            functionCall: {
              name: 'getWeather',
              args: {city: 'Seattle'},
            },
          },
        ],
      },
      finishReason: FinishReason.STOP,
    });
    fcChunk.modelVersion = 'gemini-flash-latest';

    const emitted = [];
    for await (const res of aggregator.processResponse(textChunk)) {
      emitted.push(res);
    }
    for await (const res of aggregator.processResponse(fcChunk)) {
      emitted.push(res);
    }

    expect(emitted).toHaveLength(2);
    expect(emitted[0]?.modelVersion).toBe('gemini-flash-latest');
    expect(emitted[1]?.partial).toBe(false);
    expect(emitted[1]?.content?.parts).toEqual([{text: 'Checking '}]);
    expect(emitted[1]?.modelVersion).toBe('gemini-flash-latest');
    const closed = aggregator.close();
    expect(closed?.partial).toBe(false);
    expect(closed?.content?.parts?.[0]?.functionCall?.name).toBe('getWeather');
    expect(closed?.modelVersion).toBe('gemini-flash-latest');
  });

  it.each([false, true])(
    'retains modelVersion from a non-empty chunk on close when trailing suppressed STOP chunk omits it (progressive=%s)',
    async (isProgressiveMode) => {
      const aggregator = new GeminiStreamingResponseAggregator({
        isProgressiveMode,
      });

      const chunk1 = createResponse({
        content: {parts: [{text: 'Hello'}]},
      });
      chunk1.modelVersion = 'gemini-flash-latest';

      const chunk2 = createResponse({
        content: {parts: [{text: ''}]},
        finishReason: FinishReason.STOP,
      });

      for await (const res of aggregator.processResponse(chunk1)) {
        void res;
      }
      for await (const res of aggregator.processResponse(chunk2)) {
        void res;
      }

      const closed = aggregator.close();
      expect(closed).toBeDefined();
      expect(closed?.content?.parts).toEqual([{text: 'Hello'}]);
      expect(closed?.modelVersion).toBe('gemini-flash-latest');
    },
  );

  it('returns undefined from close for an empty stream carrying only modelVersion', async () => {
    const aggregator = new GeminiStreamingResponseAggregator({
      isProgressiveMode: false,
    });

    const emptyChunk = createResponse({
      content: {parts: [{text: ''}]},
      finishReason: FinishReason.STOP,
    });
    emptyChunk.modelVersion = 'gemini-flash-latest';

    for await (const res of aggregator.processResponse(emptyChunk)) {
      void res;
    }

    expect(aggregator.close()).toBeUndefined();
  });
});

describe('GeminiStreamingResponseAggregator thought signatures', () => {
  const STOP = FinishReason.STOP;
  const SAFETY = FinishReason.SAFETY;
  const fcBase = {name: 'getWeather', args: {city: 'Seattle'}};
  const fc = (s?: string, id?: string): Part => ({
    functionCall: {...fcBase, ...(id ? {id} : {})},
    ...(s ? {thoughtSignature: s} : {}),
  });
  const fcId = (s?: string): Part => fc(s, 'adk-mocked-fc-id');
  const audioPart: Part = {inlineData: {mimeType: 'audio/pcm', data: 'AAAA'}};
  const codePart: Part = {
    executableCode: {code: 'print(1)', language: Language.PYTHON},
  };
  const sig = (thoughtSignature: string): Part => ({thoughtSignature});
  const sigParts: Array<[string, Part]> = [
    ['content-free', sig('call-context')],
    ['empty-text', {text: '', thoughtSignature: 'call-context'}],
  ];
  const chunk = (parts: Part[], finishReason?: FinishReason) =>
    createResponse({content: {role: 'model', parts}, finishReason});
  const textChunk = (text: string, p: Part = {}, finishReason?: FinishReason) =>
    chunk([{text, ...p}], finishReason);
  const summary = (rs: LlmResponse[]) =>
    rs.map((r) => [r.content?.parts, r.partial]);
  const aggregate = async (
    prog: boolean,
    chunks: GenerateContentResponse[],
  ) => {
    const a = new GeminiStreamingResponseAggregator({isProgressiveMode: prog});
    return {yielded: await process(a, chunks), closed: a.close()};
  };

  it('treats non-empty thoughtSignature parts as non-empty in isEmptyContentPart', () => {
    expect(isEmptyContentPart(sig('call-context'))).toBe(false);
    expect(isEmptyContentPart({text: '', thoughtSignature: 's'})).toBe(false);
    expect(isEmptyContentPart({text: '', thoughtSignature: ''})).toBe(true);
  });

  describe.each([
    {mode: 'progressive', isProgressiveMode: true},
    {mode: 'non-progressive', isProgressiveMode: false},
  ])('$mode mode', ({isProgressiveMode}) => {
    it.each<[string, string | undefined, string | undefined, string]>([
      ['from first chunk', 'sig-1', undefined, 'sig-1'],
      ['from later chunk', undefined, 'sig-2', 'sig-2'],
      ['from first of two', 'first-sig', 'second-sig', 'first-sig'],
    ])(
      'keeps the thought signature %s when merging text',
      async (_l, s1, s2, expected) => {
        const {closed} = await aggregate(isProgressiveMode, [
          textChunk('Hello ', {thoughtSignature: s1}),
          textChunk('world.', {thoughtSignature: s2}, STOP),
        ]);
        expect(closed?.content?.parts).toStrictEqual([
          {text: 'Hello world.', thoughtSignature: expected},
        ]);
      },
    );

    it.each([
      ['keeps separate signatures per run', 'answer-sig'],
      ['resets on flush and omits when absent', undefined],
    ] as const)('%s for thought and answer runs', async (_l, answerSig) => {
      const {closed} = await aggregate(isProgressiveMode, [
        textChunk('A', {thought: true, thoughtSignature: 't-sig'}),
        textChunk('B', {thoughtSignature: answerSig}, STOP),
      ]);
      expect(closed?.content?.parts).toStrictEqual([
        {text: 'A', thought: true, thoughtSignature: 't-sig'},
        answerSig ? {text: 'B', thoughtSignature: answerSig} : {text: 'B'},
      ]);
    });

    it.each(sigParts)(
      'keeps a signature part (%s) verbatim before a trailing empty STOP chunk',
      async (_l, part) => {
        const first = textChunk('Hello.');
        first.usageMetadata = {promptTokenCount: 10, totalTokenCount: 18};
        const {yielded, closed} = await aggregate(isProgressiveMode, [
          first,
          chunk([part]),
          textChunk('', {}, STOP),
        ]);
        expect(yielded.map((r) => r.partial)).toStrictEqual([true]);
        expect(closed?.content?.parts).toStrictEqual([{text: 'Hello.'}, part]);
        expect(closed?.usageMetadata).toEqual(first.usageMetadata);
      },
    );

    it('preserves a thought-tagged empty-text signature verbatim before answer text', async () => {
      const {yielded, closed} = await aggregate(isProgressiveMode, [
        textChunk('', {thought: true, thoughtSignature: 'opaque'}),
        textChunk('Ans.', {}, STOP),
      ]);
      expect(yielded).toHaveLength(1);
      expect(closed?.content?.parts).toStrictEqual([
        {text: '', thought: true, thoughtSignature: 'opaque'},
        {text: 'Ans.'},
      ]);
    });

    it('preserves a standalone signature-only STOP turn', async () => {
      const {yielded, closed} = await aggregate(isProgressiveMode, [
        chunk([sig('sig-only')], STOP),
      ]);
      expect(yielded).toHaveLength(0);
      expect(closed).toMatchObject({partial: false, finishReason: STOP});
      expect(closed?.content?.parts).toStrictEqual([sig('sig-only')]);
    });

    it.each(sigParts)(
      'keeps a preceding %s signature-only chunk without duplicating it onto a function call',
      async (_l, part) => {
        const {yielded, closed} = await aggregate(isProgressiveMode, [
          chunk([part]),
          chunk([fc()], STOP),
        ]);
        expect(yielded).toHaveLength(isProgressiveMode ? 1 : 0);
        expect(closed?.partial).toBe(false);
        expect(closed?.content?.parts).toStrictEqual([part, fcId()]);
      },
    );

    it('does not copy a text signature onto an unsigned function call', async () => {
      const textPart: Part = {text: 'Note', thoughtSignature: 'text-sig'};
      const {yielded, closed} = await aggregate(isProgressiveMode, [
        chunk([textPart, fc()], STOP),
      ]);
      if (isProgressiveMode) {
        expect(closed?.content?.parts).toStrictEqual([textPart, fcId()]);
      } else {
        expect(summary(yielded)).toStrictEqual([[[textPart], false]]);
        expect(closed?.partial).toBe(false);
        expect(closed?.content?.parts).toStrictEqual([fcId()]);
      }
    });

    it('still yields a signature-only chunk with a non-STOP error finish reason', async () => {
      const {yielded, closed} = await aggregate(isProgressiveMode, [
        chunk([sig('blocked-sig')], SAFETY),
      ]);
      expect(yielded).toHaveLength(1);
      expect(yielded[0]).toMatchObject({finishReason: SAFETY, partial: true});
      expect(closed).toMatchObject({partial: false, errorCode: SAFETY});
      expect(closed?.content?.parts).toStrictEqual([sig('blocked-sig')]);
    });
  });

  it('preserves and resets buffered thought signatures on non-progressive pre-tool flush', async () => {
    const {yielded, closed} = await aggregate(false, [
      textChunk('T1', {thought: true, thoughtSignature: 't-sig'}),
      textChunk('A1', {thoughtSignature: 'text-sig'}),
      chunk([fc('fc-sig')]),
      textChunk('T2', {thought: true}),
      textChunk('A2', {}, STOP),
    ]);
    expect(yielded.slice(2, 4).map((r) => r.content?.parts)).toStrictEqual([
      [
        {text: 'T1', thought: true, thoughtSignature: 't-sig'},
        {text: 'A1', thoughtSignature: 'text-sig'},
      ],
      [fcId('fc-sig')],
    ]);
    expect(closed?.content?.parts).toStrictEqual([
      {text: 'T2', thought: true},
      {text: 'A2'},
    ]);
  });

  it.each([
    ['content-free', sigParts[0][1], undefined],
    ['empty-text with metadata', sigParts[1][1], {promptTokenCount: 10}],
  ] as const)(
    'drops a trailing %s signature-only STOP chunk after a non-progressive function call',
    async (_l, part, usage) => {
      const trailing = chunk([part], STOP);
      trailing.usageMetadata = usage;
      const {yielded, closed} = await aggregate(false, [
        chunk([fc()]),
        trailing,
      ]);
      expect(yielded).toHaveLength(0);
      expect(closed?.partial).toBe(false);
      expect(closed?.content?.parts).toStrictEqual([fcId()]);
      expect(closed?.usageMetadata).toEqual(usage);
    },
  );

  it.each([
    ['content-free', sigParts[0][1], undefined],
    ['empty-text with metadata', sigParts[1][1], {promptTokenCount: 10}],
  ] as const)(
    'drops a trailing %s signature-only STOP chunk after non-progressive executableCode',
    async (_l, part, usage) => {
      const trailing = chunk([part], STOP);
      trailing.usageMetadata = usage;
      const {yielded, closed} = await aggregate(false, [
        chunk([codePart]),
        trailing,
      ]);
      expect(summary(yielded)).toStrictEqual([[[codePart], false]]);
      expect(closed?.content).toBeUndefined();
      expect(closed?.usageMetadata).toEqual(usage);
      expect(Boolean(closed)).toBe(Boolean(usage));
    },
  );

  it('preserves a signature-only chunk after a non-progressive function call on SAFETY', async () => {
    const {yielded, closed} = await aggregate(false, [
      chunk([fc()]),
      chunk([sig('blocked')]),
      createResponse({finishReason: SAFETY, finishMessage: 'Blocked'}),
    ]);
    expect(yielded).toHaveLength(1);
    expect(yielded[0]?.finishReason).toBe(SAFETY);
    expect(closed).toMatchObject({
      partial: false,
      errorCode: SAFETY,
      errorMessage: 'Blocked',
    });
    expect(closed?.content?.parts).toStrictEqual([fcId(), sig('blocked')]);
  });

  it('keeps a trailing signature-only STOP chunk after inline audio in non-progressive mode', async () => {
    const {yielded, closed} = await aggregate(false, [
      chunk([audioPart]),
      chunk([sig('post')], STOP),
    ]);
    expect(summary(yielded)).toStrictEqual([[[audioPart], false]]);
    expect(closed?.partial).toBe(false);
    expect(closed?.content?.parts).toStrictEqual([sig('post')]);
  });

  it('preserves part order in mixed non-progressive text/signature/functionCall chunks', async () => {
    const r1 = await aggregate(false, [
      chunk([{text: 'A'}, sig('mid'), {text: 'B'}, fc()], STOP),
    ]);
    expect(summary(r1.yielded)).toStrictEqual([
      [[{text: 'A'}, sig('mid'), {text: 'B'}], false],
    ]);
    expect(r1.closed?.partial).toBe(false);
    expect(r1.closed?.content?.parts).toStrictEqual([fcId()]);

    const r2 = await aggregate(false, [chunk([fc(), sig('post')], STOP)]);
    expect(r2.yielded).toHaveLength(0);
    expect(r2.closed?.partial).toBe(false);
    expect(r2.closed?.content?.parts).toStrictEqual([fcId(), sig('post')]);
  });

  it('prepends leading signature-only parts without buffered text (separate chunk before inline audio)', async () => {
    const {yielded, closed} = await aggregate(false, [
      chunk([sig('s1')]),
      chunk([audioPart], STOP),
    ]);
    expect(summary(yielded)).toStrictEqual([[[sig('s1'), audioPart], false]]);
    expect(yielded[0]?.finishReason).toBe(STOP);
    expect(closed).toBeUndefined();
  });

  it('prepends leading signature-only parts and keeps inline audio before function call in a mixed chunk', async () => {
    const {yielded, closed} = await aggregate(false, [
      chunk([sig('s1'), audioPart, fc()], STOP),
    ]);
    expect(summary(yielded)).toStrictEqual([[[sig('s1'), audioPart], false]]);
    expect(yielded[0]?.finishReason).toBe(STOP);
    expect(closed?.partial).toBe(false);
    expect(closed?.finishReason).toBe(STOP);
    expect(closed?.content?.parts).toStrictEqual([fcId()]);
  });

  it('keeps buffered text un-flushed across a signature-only chunk before inline audio', async () => {
    const {yielded, closed} = await aggregate(false, [
      textChunk('Hi '),
      chunk([sig('mid')]),
      chunk([audioPart]),
      textChunk('bye', {}, STOP),
    ]);
    expect(summary(yielded)).toStrictEqual([
      [[{text: 'Hi '}], true],
      [[audioPart], false],
      [[{text: 'bye'}], true],
    ]);
    expect(closed?.content?.parts).toStrictEqual([
      {text: 'Hi '},
      sig('mid'),
      {text: 'bye'},
    ]);
  });
});

describe('GeminiStreamingResponseAggregator promptFeedback errors', () => {
  describe.each([false, true])('isProgressiveMode=%s', (isProgressiveMode) => {
    it('surfaces promptFeedback blockReason from close() without usage', async () => {
      const aggregator = new GeminiStreamingResponseAggregator({
        isProgressiveMode,
      });

      const blockedChunk = new GenerateContentResponse();
      blockedChunk.promptFeedback = {
        blockReason: BlockedReason.PROHIBITED_CONTENT,
        blockReasonMessage: 'Prompt was blocked.',
      };

      const yielded: LlmResponse[] = [];
      for await (const res of aggregator.processResponse(blockedChunk)) {
        yielded.push(res);
      }
      expect(yielded).toHaveLength(0);

      const finalResponse = aggregator.close();
      expect(finalResponse).toBeDefined();
      expect(finalResponse?.content).toBeUndefined();
      expect(finalResponse?.partial).toBe(false);
      expect(finalResponse?.errorCode).toBe(BlockedReason.PROHIBITED_CONTENT);
      expect(finalResponse?.errorMessage).toBe('Prompt was blocked.');
      expect(finalResponse?.usageMetadata).toBeUndefined();
    });

    it('surfaces promptFeedback blockReason without blockReasonMessage', async () => {
      const aggregator = new GeminiStreamingResponseAggregator({
        isProgressiveMode,
      });

      const blockedChunk = new GenerateContentResponse();
      blockedChunk.promptFeedback = {
        blockReason: BlockedReason.SAFETY,
      };

      const yielded: LlmResponse[] = [];
      for await (const res of aggregator.processResponse(blockedChunk)) {
        yielded.push(res);
      }
      expect(yielded).toHaveLength(0);

      const finalResponse = aggregator.close();
      expect(finalResponse).toBeDefined();
      expect(finalResponse?.errorCode).toBe(BlockedReason.SAFETY);
      expect(finalResponse?.errorMessage).toBeUndefined();
    });

    it('preserves promptFeedback error alongside usageMetadata', async () => {
      const aggregator = new GeminiStreamingResponseAggregator({
        isProgressiveMode,
      });

      const blockedChunk = new GenerateContentResponse();
      blockedChunk.promptFeedback = {
        blockReason: BlockedReason.SAFETY,
        blockReasonMessage: 'Blocked by safety filter.',
      };
      blockedChunk.usageMetadata = {
        promptTokenCount: 7,
        totalTokenCount: 7,
      };
      blockedChunk.modelVersion = 'gemini-2.5-flash';

      const yielded: LlmResponse[] = [];
      for await (const res of aggregator.processResponse(blockedChunk)) {
        yielded.push(res);
      }
      expect(yielded).toHaveLength(0);

      const finalResponse = aggregator.close();
      expect(finalResponse).toBeDefined();
      expect(finalResponse?.content).toBeUndefined();
      expect(finalResponse?.partial).toBe(false);
      expect(finalResponse?.errorCode).toBe(BlockedReason.SAFETY);
      expect(finalResponse?.errorMessage).toBe('Blocked by safety filter.');
      expect(finalResponse?.usageMetadata).toEqual({
        promptTokenCount: 7,
        totalTokenCount: 7,
      });
      expect(finalResponse?.modelVersion).toBe('gemini-2.5-flash');
    });

    it('preserves promptFeedback error when usageMetadata arrives in a trailing chunk', async () => {
      const aggregator = new GeminiStreamingResponseAggregator({
        isProgressiveMode,
      });

      const blockedChunk = new GenerateContentResponse();
      blockedChunk.promptFeedback = {
        blockReason: BlockedReason.PROHIBITED_CONTENT,
        blockReasonMessage: 'Prompt was blocked.',
      };

      const usageChunk = new GenerateContentResponse();
      usageChunk.candidates = [];
      usageChunk.usageMetadata = {
        promptTokenCount: 12,
        totalTokenCount: 12,
      };

      const yielded: LlmResponse[] = [];
      for await (const res of aggregator.processResponse(blockedChunk)) {
        yielded.push(res);
      }
      for await (const res of aggregator.processResponse(usageChunk)) {
        yielded.push(res);
      }
      expect(yielded).toHaveLength(0);

      const finalResponse = aggregator.close();
      expect(finalResponse).toBeDefined();
      expect(finalResponse?.errorCode).toBe(BlockedReason.PROHIBITED_CONTENT);
      expect(finalResponse?.errorMessage).toBe('Prompt was blocked.');
      expect(finalResponse?.usageMetadata).toEqual({
        promptTokenCount: 12,
        totalTokenCount: 12,
      });
    });

    it('preserves partial text and sets error when a prompt block follows streamed text', async () => {
      const aggregator = new GeminiStreamingResponseAggregator({
        isProgressiveMode,
      });

      const textChunk = new GenerateContentResponse();
      textChunk.candidates = [
        {
          content: {role: 'model', parts: [{text: 'Partial reply'}]},
        },
      ];

      const blockedChunk = new GenerateContentResponse();
      blockedChunk.promptFeedback = {
        blockReason: BlockedReason.PROHIBITED_CONTENT,
        blockReasonMessage: 'Prompt was blocked.',
      };

      for await (const _ of aggregator.processResponse(textChunk)) {
        // consume
      }
      for await (const _ of aggregator.processResponse(blockedChunk)) {
        // consume
      }

      const finalResponse = aggregator.close();
      expect(finalResponse).toBeDefined();
      expect(finalResponse?.content?.parts).toEqual([{text: 'Partial reply'}]);
      expect(finalResponse?.errorCode).toBe(BlockedReason.PROHIBITED_CONTENT);
      expect(finalResponse?.errorMessage).toBe('Prompt was blocked.');
    });

    it('lets an empty STOP candidate win over promptFeedback on the same chunk', async () => {
      const aggregator = new GeminiStreamingResponseAggregator({
        isProgressiveMode,
      });

      const chunk = new GenerateContentResponse();
      chunk.candidates = [
        {
          content: {role: 'model', parts: []},
          finishReason: FinishReason.STOP,
        },
      ];
      chunk.promptFeedback = {
        blockReason: BlockedReason.PROHIBITED_CONTENT,
        blockReasonMessage: 'Should not override candidate.',
      };

      for await (const _ of aggregator.processResponse(chunk)) {
        // consume
      }

      expect(aggregator.close()).toBeUndefined();
    });

    it('clears a prior prompt block when a later chunk carries candidates', async () => {
      const aggregator = new GeminiStreamingResponseAggregator({
        isProgressiveMode,
      });

      const blockedChunk = new GenerateContentResponse();
      blockedChunk.promptFeedback = {
        blockReason: BlockedReason.SAFETY,
        blockReasonMessage: 'Initial block.',
      };

      const candidateChunk = new GenerateContentResponse();
      candidateChunk.candidates = [
        {
          content: {role: 'model', parts: [{text: 'Hello'}]},
          finishReason: FinishReason.STOP,
        },
      ];

      for await (const _ of aggregator.processResponse(blockedChunk)) {
        // consume
      }
      for await (const _ of aggregator.processResponse(candidateChunk)) {
        // consume
      }

      const finalResponse = aggregator.close();
      expect(finalResponse).toBeDefined();
      expect(finalResponse?.content?.parts).toEqual([{text: 'Hello'}]);
      expect(finalResponse?.errorCode).toBeUndefined();
      expect(finalResponse?.errorMessage).toBeUndefined();
    });

    it('ignores promptFeedback without a blockReason', async () => {
      const aggregator = new GeminiStreamingResponseAggregator({
        isProgressiveMode,
      });

      const nonBlockedChunk = new GenerateContentResponse();
      nonBlockedChunk.promptFeedback = {
        safetyRatings: [],
      };

      for await (const _ of aggregator.processResponse(nonBlockedChunk)) {
        // consume
      }

      expect(aggregator.close()).toBeUndefined();
    });

    it('does not overwrite candidate response when promptFeedback is also present', async () => {
      const aggregator = new GeminiStreamingResponseAggregator({
        isProgressiveMode,
      });

      const chunk = new GenerateContentResponse();
      chunk.candidates = [
        {
          content: {role: 'model', parts: [{text: 'Hello'}]},
          finishReason: FinishReason.STOP,
        },
      ];
      chunk.promptFeedback = {
        blockReason: BlockedReason.SAFETY,
        blockReasonMessage: 'Should not override candidate.',
      };

      for await (const _ of aggregator.processResponse(chunk)) {
        // consume
      }

      const finalResponse = aggregator.close();
      expect(finalResponse).toBeDefined();
      expect(finalResponse?.content?.parts).toEqual([{text: 'Hello'}]);
      expect(finalResponse?.errorCode).toBeUndefined();
      expect(finalResponse?.errorMessage).toBeUndefined();
    });
  });
});

describe('ProgressiveStrategy streaming function calls', () => {
  const progressiveAggregator = () =>
    new GeminiStreamingResponseAggregator({isProgressiveMode: true});

  const fcChunk = (
    functionCall: FunctionCall,
    {
      thoughtSignature,
      finishReason,
    }: {thoughtSignature?: string; finishReason?: FinishReason} = {},
  ): GenerateContentResponse =>
    createResponse({
      content: {
        role: 'model',
        parts: [
          thoughtSignature ? {functionCall, thoughtSignature} : {functionCall},
        ],
      },
      finishReason,
    });

  it('preserves thoughtSignature on a streaming function call part', async () => {
    const aggregator = progressiveAggregator();
    const partials = await process(aggregator, [
      fcChunk(
        {
          name: 'getWeather',
          id: 'fc-sig-1',
          partialArgs: [{jsonPath: '$.city', stringValue: 'Sea'}],
          willContinue: true,
        },
        {thoughtSignature: 'call-thought-sig'},
      ),
      fcChunk(
        {
          partialArgs: [{jsonPath: '$.city', stringValue: 'ttle'}],
          willContinue: false,
        },
        {finishReason: FinishReason.STOP},
      ),
    ]);

    expect(partials).toHaveLength(2);
    expect(aggregator.close()?.content?.parts).toEqual([
      {
        functionCall: {
          name: 'getWeather',
          id: 'fc-sig-1',
          args: {city: 'Seattle'},
        },
        thoughtSignature: 'call-thought-sig',
      },
    ]);
  });

  it('keeps opening call id immutable across continuations for model and generated ids', async () => {
    const modelIdAggregator = progressiveAggregator();
    const modelPartials = await process(modelIdAggregator, [
      fcChunk({
        name: 'myTool',
        id: 'explicit-fc-id-123',
        partialArgs: [{jsonPath: '$.first', stringValue: 'a'}],
        willContinue: true,
      }),
      fcChunk(
        {
          partialArgs: [{jsonPath: '$.second', stringValue: 'b'}],
          willContinue: false,
        },
        {finishReason: FinishReason.STOP},
      ),
    ]);

    expect(
      modelPartials.map((p) => p.content?.parts?.[0]?.functionCall?.id),
    ).toEqual(['explicit-fc-id-123', 'explicit-fc-id-123']);
    expect(
      modelIdAggregator.close()?.content?.parts?.[0]?.functionCall?.id,
    ).toBe('explicit-fc-id-123');

    const generatedIdAggregator = progressiveAggregator();
    const generatedPartials = await process(generatedIdAggregator, [
      fcChunk({
        name: 'myTool',
        partialArgs: [{jsonPath: '$.first', stringValue: 'a'}],
        willContinue: true,
      }),
      fcChunk({
        partialArgs: [{jsonPath: '$.second', stringValue: 'b'}],
        willContinue: true,
      }),
      fcChunk(
        {
          id: 'late-fc-id',
          partialArgs: [{jsonPath: '$.third', stringValue: 'c'}],
          willContinue: false,
        },
        {finishReason: FinishReason.STOP},
      ),
    ]);

    expect(
      generatedPartials.map((p) => p.content?.parts?.[0]?.functionCall?.id),
    ).toEqual(['adk-mocked-fc-id', 'adk-mocked-fc-id', 'adk-mocked-fc-id']);
    expect(generatedIdAggregator.close()?.content?.parts).toEqual([
      {
        functionCall: {
          name: 'myTool',
          id: 'adk-mocked-fc-id',
          args: {first: 'a', second: 'b', third: 'c'},
        },
      },
    ]);
  });

  it('flushes active calls on empty closing chunks, omitted willContinue, new named calls, and non-streaming calls', async () => {
    const emptyCloseAggregator = progressiveAggregator();
    await process(emptyCloseAggregator, [
      fcChunk({
        name: 'myTool',
        id: 'fc-empty-finish',
        partialArgs: [{jsonPath: '$.msg', stringValue: 'hello'}],
        willContinue: true,
      }),
      fcChunk({willContinue: false}),
      fcChunk({}),
      fcChunk(
        {name: 'followUp', id: 'fc-followup', args: {ok: true}},
        {finishReason: FinishReason.STOP},
      ),
    ]);

    expect(emptyCloseAggregator.close()?.content?.parts).toEqual([
      {
        functionCall: {
          name: 'myTool',
          id: 'fc-empty-finish',
          args: {msg: 'hello'},
        },
      },
      {functionCall: {name: 'followUp', id: 'fc-followup', args: {ok: true}}},
    ]);

    const omittedWillContinueAggregator = progressiveAggregator();
    await process(omittedWillContinueAggregator, [
      fcChunk({name: 'findHotels', id: 'fc-1', willContinue: true}),
      fcChunk({
        partialArgs: [{jsonPath: '$.amenities[0]', stringValue: 'POOL'}],
      }),
      fcChunk({name: 'bookHotels', id: 'fc-2', willContinue: true}),
      fcChunk({
        partialArgs: [{jsonPath: '$.lengthOfStay', numberValue: 10}],
        willContinue: true,
      }),
      fcChunk({}, {finishReason: FinishReason.STOP}),
    ]);

    expect(omittedWillContinueAggregator.close()?.content?.parts).toEqual([
      {
        functionCall: {
          name: 'findHotels',
          id: 'fc-1',
          args: {amenities: ['POOL']},
        },
      },
      {
        functionCall: {
          name: 'bookHotels',
          id: 'fc-2',
          args: {lengthOfStay: 10},
        },
      },
    ]);

    const switchedCallAggregator = progressiveAggregator();
    await process(switchedCallAggregator, [
      fcChunk({
        name: 'toolA',
        id: 'fc-a',
        partialArgs: [{jsonPath: '$.firstArg', stringValue: 'one'}],
        willContinue: true,
      }),
      fcChunk(
        {
          name: 'toolB',
          id: 'fc-b',
          partialArgs: [{jsonPath: '$.secondArg', stringValue: 'two'}],
          willContinue: false,
        },
        {finishReason: FinishReason.STOP},
      ),
    ]);

    expect(switchedCallAggregator.close()?.content?.parts).toEqual([
      {functionCall: {name: 'toolA', id: 'fc-a', args: {firstArg: 'one'}}},
      {functionCall: {name: 'toolB', id: 'fc-b', args: {secondArg: 'two'}}},
    ]);
  });

  it('preserves args on a non-streaming function call with an empty partialArgs array', async () => {
    const aggregator = progressiveAggregator();
    await process(aggregator, [
      fcChunk(
        {
          name: 'getWeather',
          id: 'fc-standard',
          args: {city: 'Tokyo'},
          partialArgs: [],
        },
        {finishReason: FinishReason.STOP},
      ),
    ]);

    expect(aggregator.close()?.content?.parts).toEqual([
      {
        functionCall: {
          name: 'getWeather',
          id: 'fc-standard',
          args: {city: 'Tokyo'},
          partialArgs: [],
        },
      },
    ]);
  });

  it('preserves arrival key order, clears buffered strings on scalar overwrite, and keeps preceding text order', async () => {
    const aggregator = progressiveAggregator();
    await process(aggregator, [
      createResponse({
        content: {
          role: 'model',
          parts: [
            {text: 'Thinking...', thought: true},
            {
              functionCall: {
                name: 'myTool',
                id: 'fc-order',
                partialArgs: [
                  {jsonPath: '$.firstKey', stringValue: 'start-'},
                  {jsonPath: '$.secondKey', stringValue: 'stale'},
                  {jsonPath: '$.thirdKey', numberValue: 1},
                ],
                willContinue: true,
              },
            },
          ],
        },
      }),
      fcChunk({
        partialArgs: [
          {jsonPath: '$.firstKey', stringValue: 'end'},
          {jsonPath: '$.secondKey', numberValue: 42},
        ],
        willContinue: false,
      }),
      createResponse({
        content: {role: 'model', parts: [{text: 'Done.'}]},
        finishReason: FinishReason.STOP,
      }),
    ]);

    const parts = aggregator.close()?.content?.parts;
    expect(parts).toHaveLength(3);
    expect(parts?.[0]).toEqual({text: 'Thinking...', thought: true});
    expect(parts?.[1]).toEqual({
      functionCall: {
        name: 'myTool',
        id: 'fc-order',
        args: {firstKey: 'start-end', secondKey: 42, thirdKey: 1},
      },
    });
    expect(Object.keys(parts?.[1]?.functionCall?.args ?? {})).toEqual([
      'firstKey',
      'secondKey',
      'thirdKey',
    ]);
    expect(parts?.[2]).toEqual({text: 'Done.'});
  });

  it('populates empty container markers without overwriting filled values or null fields', async () => {
    const aggregator = progressiveAggregator();
    await process(aggregator, [
      fcChunk({
        name: 'recordOrder',
        id: 'fc-containers',
        partialArgs: [
          {jsonPath: '$.items[]'},
          {jsonPath: '$.meta{}'},
          {jsonPath: '$.filledList[0]', numberValue: 1},
          {jsonPath: '$.filledList[1]', numberValue: 2},
          {jsonPath: '$.filledRecord.flag', boolValue: true},
          {jsonPath: '$.lineItems[0].sku', stringValue: 'A1'},
          {jsonPath: '$.lineItems[0].tags[]'},
          {jsonPath: '$.lineItems[0].metadata{}'},
          {jsonPath: '$.matrix[1][0]', numberValue: 9},
          {jsonPath: '$.matrix[0][]'},
          {jsonPath: '$.nullField', nullValue: 'NULL_VALUE'},
        ],
        willContinue: true,
      }),
      fcChunk(
        {
          partialArgs: [
            {jsonPath: '$.filledList[]'},
            {jsonPath: '$.filledRecord{}'},
            {jsonPath: '$.nullField{}'},
            {jsonPath: '$[]'},
            {jsonPath: '${}'},
          ],
          willContinue: false,
        },
        {finishReason: FinishReason.STOP},
      ),
    ]);

    expect(aggregator.close()?.content?.parts?.[0]?.functionCall?.args).toEqual(
      {
        items: [],
        meta: {},
        filledList: [1, 2],
        filledRecord: {flag: true},
        lineItems: [{sku: 'A1', tags: [], metadata: {}}],
        matrix: [[], [9]],
        nullField: null,
      },
    );
  });

  it('deduplicates repeated model-provided call ids on close while keeping all client-generated call ids', async () => {
    const modelIdAggregator = progressiveAggregator();
    await process(modelIdAggregator, [
      fcChunk({name: 'toolA', args: {a: 1}, id: 'fc-123'}),
      fcChunk({name: 'toolA', args: {a: 1}, id: 'fc-123'}),
      fcChunk(
        {name: 'toolB', args: {b: 2}, id: 'fc-456'},
        {finishReason: FinishReason.STOP},
      ),
    ]);

    expect(modelIdAggregator.close()?.content?.parts).toEqual([
      {functionCall: {name: 'toolA', args: {a: 1}, id: 'fc-123'}},
      {functionCall: {name: 'toolB', args: {b: 2}, id: 'fc-456'}},
    ]);

    const clientIdAggregator = progressiveAggregator();
    await process(clientIdAggregator, [
      fcChunk({
        name: 'streamingTool',
        partialArgs: [{jsonPath: '$.a', numberValue: 1}],
        willContinue: false,
      }),
      fcChunk({
        name: 'streamingTool',
        partialArgs: [{jsonPath: '$.a', numberValue: 1}],
        willContinue: false,
      }),
      fcChunk({name: 'nonStreamingTool', args: {a: 1}}),
      fcChunk({name: 'adkPrefixedTool', args: {b: 2}, id: 'adk-dup'}),
      fcChunk(
        {name: 'adkPrefixedTool', args: {b: 2}, id: 'adk-dup'},
        {finishReason: FinishReason.STOP},
      ),
    ]);

    expect(
      clientIdAggregator
        .close()
        ?.content?.parts?.map((part) => part.functionCall?.name),
    ).toEqual([
      'streamingTool',
      'streamingTool',
      'nonStreamingTool',
      'adkPrefixedTool',
      'adkPrefixedTool',
    ]);
  });
});
