/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  Candidate,
  FinishReason,
  FunctionCall,
  GenerateContentResponse,
  Part,
  PartialArg,
} from '@google/genai';
import {describe, expect, it, vi} from 'vitest';
import {JsonPathTracker} from '../../src/utils/json_path_tracker.js';
import {
  GeminiStreamingResponseAggregator,
  isEmptyContentPart,
} from '../../src/utils/streaming_utils.js';

// Mock generateClientFunctionCallId to return a fixed ID for testing
vi.mock('../../src/events/event.js', async () => {
  const actual = (await vi.importActual(
    '../../src/events/event.js',
  )) as typeof import('../../src/events/event.js');
  return {
    ...actual,
    generateClientFunctionCallId: () => 'mocked-fc-id',
  };
});

function createResponse(candidate: Candidate): GenerateContentResponse {
  const response = new GenerateContentResponse();
  response.candidates = [candidate];

  return response;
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
            id: 'mocked-fc-id',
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
            id: 'mocked-fc-id',
          },
        },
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

      expect(results.length).toBe(3);
      expect(results[0].partial).toBe(true);
      expect(results[0].content?.parts).toEqual([{text: 'Some text '}]);

      expect(results[1].partial).toBe(false);
      expect(results[1].content?.parts).toEqual([{text: 'Some text '}]);

      expect(results[2].content?.parts).toEqual([
        {
          functionCall: {
            name: 'get_weather',
            args: {location: 'San Francisco'},
            id: 'mocked-fc-id',
          },
        },
      ]);
    });

    it('should preserve tool calls without replaying them from close', async () => {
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

      expect(results.length).toBe(3);
      expect(results[1].content?.parts).toEqual([
        {text: 'Let me help with that. '},
      ]);
      expect(results[2].content?.parts).toEqual([
        {
          functionCall: {
            name: 'showForecastChart',
            args: {location: 'San Francisco'},
            id: 'mocked-fc-id',
          },
        },
        {
          functionCall: {
            name: 'showQuickActions',
            args: {actions: ['Refresh', 'Share']},
            id: 'mocked-fc-id',
          },
        },
      ]);

      const finalResponse = aggregator.close();
      expect(finalResponse).toBeUndefined();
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

      expect(results.length).toBe(2);
      expect(results[0].partial).toBe(false);
      expect(results[0].content?.parts).toEqual([
        {text: 'Let me help with that. '},
      ]);
      expect(results[1].partial).toBe(false);
      expect(results[1].content?.parts).toEqual([
        {
          functionCall: {
            name: 'showForecastChart',
            args: {location: 'San Francisco'},
            id: 'mocked-fc-id',
          },
        },
      ]);
    });
  });

  describe('JSON path arguments', () => {
    async function aggregateArguments(chunks: PartialArg[][]) {
      const aggregator = new GeminiStreamingResponseAggregator({
        isProgressiveMode: true,
      });
      for (const [index, partialArgs] of chunks.entries()) {
        const response = createResponse({
          content: {
            parts: [
              {
                functionCall: {
                  name: 'collect',
                  partialArgs,
                  willContinue: index < chunks.length - 1,
                },
              },
            ],
          },
        });
        for await (const _ of aggregator.processResponse(response)) {
          // Consume the public streaming interface before closing it.
        }
      }
      return aggregator.close()?.content?.parts?.[0]?.functionCall?.args;
    }

    const argumentCases: Array<{
      name: string;
      partialArgs: PartialArg[];
      expected: Record<string, unknown>;
    }> = [
      {
        name: 'out-of-order array elements',
        partialArgs: [
          {jsonPath: '$.items[1]', stringValue: 'beta'},
          {jsonPath: '$.items[0]', stringValue: 'alpha'},
        ],
        expected: {items: ['alpha', 'beta']},
      },
      {
        name: 'sparse object arrays',
        partialArgs: [{jsonPath: '$.items[2].name', stringValue: 'third'}],
        expected: {items: [null, null, {name: 'third'}]},
      },
      {
        name: 'nested arrays',
        partialArgs: [{jsonPath: '$.matrix[1][0]', numberValue: 7}],
        expected: {matrix: [null, [7]]},
      },
      {
        name: 'quoted and dotted numeric object keys',
        partialArgs: [
          {jsonPath: "$.quoted['0']", stringValue: 'zero'},
          {jsonPath: '$.quoted["1"]', stringValue: 'one'},
          {jsonPath: '$.dotted.0', boolValue: true},
        ],
        expected: {quoted: {'0': 'zero', '1': 'one'}, dotted: {'0': true}},
      },
      {
        name: 'whitespace and leading zeros in array indices',
        partialArgs: [{jsonPath: '$.items[ 001 ]', stringValue: 'second'}],
        expected: {items: [null, 'second']},
      },
      {
        name: 'escaped property names',
        partialArgs: [
          {jsonPath: String.raw`$['a.b']['quote\'key']`, stringValue: 'quote'},
          {
            jsonPath: String.raw`$.escaped\.dot['\u006b\ne y']`,
            boolValue: true,
          },
        ],
        expected: {
          'a.b': {"quote'key": 'quote'},
          'escaped.dot': {'k\ne y': true},
        },
      },
      {
        name: 'relative paths with and without a leading dot',
        partialArgs: [
          {jsonPath: 'items[0]', stringValue: 'first'},
          {jsonPath: '.items[1]', stringValue: 'second'},
        ],
        expected: {items: ['first', 'second']},
      },
      {
        name: 'quoted fields containing empty names and path punctuation',
        partialArgs: [
          {jsonPath: "$[''][0]", stringValue: 'empty'},
          {jsonPath: "$['bracket[0].name'][0]", stringValue: 'punctuation'},
          {jsonPath: String.raw`$["quote\"name"][0]`, stringValue: 'quote'},
        ],
        expected: {
          '': ['empty'],
          'bracket[0].name': ['punctuation'],
          'quote"name': ['quote'],
        },
      },
      {
        name: 'falsy primitive array values',
        partialArgs: [
          {jsonPath: '$.items[0]', numberValue: 0},
          {jsonPath: '$.items[1]', boolValue: false},
          {jsonPath: '$.items[2]', nullValue: 'NULL_VALUE'},
          {jsonPath: '$.items[3]', stringValue: ''},
        ],
        expected: {items: [0, false, null, '']},
      },
      {
        name: 'named array properties are ignored',
        partialArgs: [
          {jsonPath: '$.items[0]', stringValue: 'first'},
          {jsonPath: '$.items.length', numberValue: 999},
          {jsonPath: "$.items['1']", stringValue: 'named'},
          {jsonPath: '$.items[-1]', stringValue: 'negative'},
        ],
        expected: {items: ['first']},
      },
      {
        name: 'numeric indices do not overwrite object containers',
        partialArgs: [
          {jsonPath: "$.items['0']", stringValue: 'object'},
          {jsonPath: '$.items[1]', stringValue: 'array'},
        ],
        expected: {items: {'0': 'object'}},
      },
      {
        name: 'scalar parents are preserved',
        partialArgs: [
          {jsonPath: '$.value', numberValue: 7},
          {jsonPath: '$.value.child', stringValue: 'ignored'},
        ],
        expected: {value: 7},
      },
      {
        name: 'empty paths and absent values',
        partialArgs: [
          {jsonPath: '$', stringValue: 'ignored'},
          {jsonPath: '[]', stringValue: 'ignored'},
          {jsonPath: '$.empty'},
          JSON.parse('{"jsonPath":17,"stringValue":"ignored"}'),
          JSON.parse('{"jsonPath":null,"stringValue":"ignored"}'),
          JSON.parse('{"jsonPath":{},"stringValue":"ignored"}'),
        ],
        expected: {},
      },
    ];
    it.each(argumentCases)(
      'should aggregate $name',
      async ({partialArgs, expected}) => {
        expect(await aggregateArguments([partialArgs])).toEqual(expected);
      },
    );

    it.each([
      '$.items[-1]',
      '$.items[1.5]',
      '$.items[one]',
      '$.items[',
      '$.items[]',
      '$.items[0',
      '$.items[0]]',
      "$.items['name]",
      '$.items["name]',
      '$.items[0].',
      '$.items..name',
      '$..items[0]',
      '$.items.[0]',
      '$.items[0]name',
      "$['items']name",
      '$.items[0]\\',
      '$.items[0].[1]',
      '$.items[0][1.5]',
    ])('should ignore malformed argument path %s', async (jsonPath) => {
      expect(
        await aggregateArguments([[{jsonPath, stringValue: 'ignored'}]]),
      ).toEqual({});
    });

    it.each(['$.items[-1]', '$.items[1.5]'])(
      'should preserve valid array updates around malformed path %s',
      async (jsonPath) => {
        const invalid = {jsonPath, stringValue: 'ignored'};
        const valid = {jsonPath: '$.items[0]', stringValue: 'first'};
        expect(await aggregateArguments([[invalid, valid]])).toEqual({
          items: ['first'],
        });
        expect(await aggregateArguments([[invalid], [valid]])).toEqual({
          items: ['first'],
        });
        expect(
          await aggregateArguments([
            [valid],
            [invalid],
            [{...valid, stringValue: ' second'}],
          ]),
        ).toEqual({items: ['first second']});
      },
    );

    it('should append string chunks inside nested arrays', async () => {
      expect(
        await aggregateArguments([
          [{jsonPath: '$.items[1].name', stringValue: 'hello '}],
          [{jsonPath: '$.items[1].name', stringValue: 'world'}],
        ]),
      ).toEqual({items: [null, {name: 'hello world'}]});
    });

    it('should bound array allocation at index 10000', async () => {
      const args = await aggregateArguments([
        [
          {jsonPath: '$.items[10000]', boolValue: true},
          {jsonPath: '$.items[10001]', stringValue: 'ignored'},
          {jsonPath: `$.huge[${'9'.repeat(100_000)}]`, boolValue: true},
          {jsonPath: '$.deep[10001]' + '[0]'.repeat(10_000), boolValue: true},
        ],
      ]);
      expect(args?.items).toEqual([...Array(10_000).fill(null), true]);
      expect(args?.huge).toBeUndefined();
      expect(args?.deep).toBeUndefined();
    });

    it('should aggregate deeply nested paths without recursive traversal', async () => {
      const depth = 256;
      const args = await aggregateArguments([
        [{jsonPath: '$' + '.nested'.repeat(depth), boolValue: true}],
      ]);
      let expected: unknown = true;
      for (let i = 0; i < depth; i++) expected = {nested: expected};
      expect(args).toEqual(expected);
    });

    it('should ignore paths beyond the snapshot depth limit', async () => {
      expect(
        await aggregateArguments([
          [{jsonPath: '$' + '.nested'.repeat(257), boolValue: true}],
        ]),
      ).toEqual({});
    });

    it('should reject excessive nested padding without creating a prefix', async () => {
      expect(
        await aggregateArguments([
          [{jsonPath: '$.items' + '[10000]'.repeat(100), boolValue: true}],
        ]),
      ).toEqual({});
    });

    it('should charge only new array slots across chunks of one call', async () => {
      const args = await aggregateArguments([
        Array.from({length: 9}, (_, index) => ({
          jsonPath: `$.items${index}[9999]`,
          boolValue: true,
        })),
        // 90,000 + 5,000 + 4,999 slots leave room for one more.
        [{jsonPath: '$.grid[4999][4998]', boolValue: true}],
        [
          {jsonPath: '$.tooLarge[0][0]', boolValue: true},
          {jsonPath: '$.grid[4999][4999]', stringValue: 'last'},
          {jsonPath: '$.grid[4999][4999]', stringValue: ' slot'},
          {jsonPath: '$.over[0]', boolValue: true},
          {jsonPath: '$.done', boolValue: true},
        ],
      ]);
      expect(args?.tooLarge).toBeUndefined();
      expect(args?.over).toBeUndefined();
      expect(args?.done).toBe(true);
      const grid = args?.grid as unknown[][];
      expect(grid[4999][4998]).toBe(true);
      expect(grid[4999][4999]).toBe('last slot');
    });

    it('should share the padding budget across arguments and reset it for each call', async () => {
      const aggregator = new GeminiStreamingResponseAggregator({
        isProgressiveMode: true,
      });
      const partialArgs = Array.from({length: 11}, (_, index) => ({
        jsonPath: `$.items${index}[9999]`,
        boolValue: true,
      }));
      for (const id of ['first', 'second']) {
        for await (const _ of aggregator.processResponse(
          createResponse({
            content: {
              parts: [
                {
                  functionCall: {
                    name: 'collect',
                    id,
                    partialArgs,
                    willContinue: false,
                  },
                },
              ],
            },
          }),
        )) {
          // Consume both calls through the public interface.
        }
      }
      const calls = aggregator.close()?.content?.parts;
      expect(calls).toHaveLength(2);
      for (const part of calls ?? []) {
        for (let index = 0; index < 10; index++) {
          const items = part.functionCall?.args?.[`items${index}`];
          expect(items).toHaveLength(10_000);
          expect((items as unknown[])[9999]).toBe(true);
        }
        expect(part.functionCall?.args?.items10).toBeUndefined();
      }
    });

    it.each([
      String.raw`$['\u005f_proto__'].polluted`,
      String.raw`$.constr\uctor.prototype.polluted`,
      '$["constructor"]["prototype"].polluted',
      '$.items[0].__proto__.polluted',
    ])('should reject unsafe decoded path %s', async (jsonPath) => {
      expect(
        await aggregateArguments([[{jsonPath, stringValue: 'sentinel'}]]),
      ).toEqual({});
      expect(Object.prototype).not.toHaveProperty('polluted');
    });

    it.each([true, false])(
      'should preserve complete array arguments and call IDs (progressive=%s)',
      async (isProgressiveMode) => {
        const aggregator = new GeminiStreamingResponseAggregator({
          isProgressiveMode,
        });
        const calls = [
          {name: 'collect', id: 'first', args: {items: ['alpha', 'beta']}},
          {name: 'collect', id: 'second', args: {items: [0, false, null]}},
        ];
        const response = createResponse({
          content: {parts: calls.map((functionCall) => ({functionCall}))},
        });
        const emittedCalls = [];
        for await (const chunk of aggregator.processResponse(response)) {
          if (!chunk.partial) {
            emittedCalls.push(
              ...(chunk.content?.parts ?? []).map((part) => part.functionCall),
            );
          }
        }
        emittedCalls.push(
          ...(aggregator.close()?.content?.parts ?? []).map(
            (part) => part.functionCall,
          ),
        );
        expect(emittedCalls).toEqual(calls);
      },
    );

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
            id: 'mocked-fc-id',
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
            id: 'mocked-fc-id',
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
            id: 'mocked-fc-id',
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

    it('should preserve metadata in close() when no text parts are accumulated in non-progressive mode', async () => {
      const aggregator = new GeminiStreamingResponseAggregator({
        isProgressiveMode: false,
      });

      // 1. Simulate a chunk carrying a function call (no text parts)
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
      expect(results1).toHaveLength(1);
      expect(results1[0].content?.parts?.[0]?.functionCall?.name).toBe(
        'get_weather',
      );

      // 2. Trailing empty STOP chunk with zero parts
      const response2 = createResponse({
        finishReason: FinishReason.STOP,
      });

      const results2 = [];
      for await (const res of aggregator.processResponse(response2)) {
        results2.push(res);
      }
      expect(results2).toHaveLength(0); // Should be suppressed/returned early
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
  async function process(
    aggregator: GeminiStreamingResponseAggregator,
    responses: GenerateContentResponse[],
  ) {
    const results = [];
    for (const response of responses) {
      for await (const result of aggregator.processResponse(response)) {
        results.push(result);
      }
    }
    return results;
  }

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

  it('emits logprobs on metadata-only close after a function call and suppressed empty STOP chunk', async () => {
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

    expect(emitted).toHaveLength(1);
    const closed = aggregator.close();
    expect(closed).toBeDefined();
    expect(closed?.content).toBeUndefined();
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
          id: 'mocked-fc-id',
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
