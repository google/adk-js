/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import type {Anthropic} from '@anthropic-ai/sdk';
import {
  App,
  type Event,
  FunctionTool,
  InMemoryRunner,
  LlmAgent,
  LLMRegistry,
  RoutedLlm,
  type RunConfig,
  StreamingMode,
} from '@google/adk';
import {AnthropicLlm, Claude} from '@google/adk-integrations';
import {createUserContent, FinishReason} from '@google/genai';
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';
import {z} from 'zod';
import {getOrCreateTelemetryHarness} from '../../telemetry/telemetry_test_utils.js';
import {
  createRunner,
  GeminiWithMockResponses,
  type RawGenerateContentResponse,
} from '../../test_case_utils.js';

const {mockMessagesCreate, mockAnthropicCtor, mockAnthropicVertexCtor} =
  vi.hoisted(() => {
    const createFn =
      vi.fn<
        (
          body: Anthropic.MessageCreateParams,
          options?: Anthropic.RequestOptions,
        ) => Promise<
          Anthropic.Message | AsyncIterable<Anthropic.RawMessageStreamEvent>
        >
      >();
    const anthropicCtor = vi.fn(function (this: {
      apiKey?: string | null;
      authToken?: string | null;
      credentials?: unknown;
      messages: {create: typeof createFn};
    }) {
      this.apiKey = process.env['ANTHROPIC_API_KEY'] || null;
      this.authToken = process.env['ANTHROPIC_AUTH_TOKEN'] || null;
      this.credentials = null;
      this.messages = {create: createFn};
    });
    const vertexCtor = vi.fn(function (
      this: {
        options?: unknown;
        messages: {create: typeof createFn};
      },
      options: unknown,
    ) {
      this.options = options;
      this.messages = {create: createFn};
    });
    return {
      mockMessagesCreate: createFn,
      mockAnthropicCtor: anthropicCtor,
      mockAnthropicVertexCtor: vertexCtor,
    };
  });

vi.mock('@anthropic-ai/sdk', () => ({
  Anthropic: mockAnthropicCtor,
}));

vi.mock('@anthropic-ai/vertex-sdk', () => ({
  AnthropicVertex: mockAnthropicVertexCtor,
}));

function createMockAnthropicStream(
  events: Anthropic.RawMessageStreamEvent[],
): AsyncIterable<Anthropic.RawMessageStreamEvent> {
  return {
    async *[Symbol.asyncIterator]() {
      for (const event of events) {
        yield event;
      }
    },
  };
}

function createAnthropicMessage(
  overrides: Partial<Anthropic.Message> = {},
): Anthropic.Message {
  return {
    id: 'msg_01',
    type: 'message',
    role: 'assistant',
    model: 'claude-sonnet-5-5',
    container: null,
    content: [{type: 'text', text: 'Hello from Claude!', citations: null}],
    diagnostics: null,
    stop_details: null,
    stop_reason: 'end_turn',
    stop_sequence: null,
    usage: {
      input_tokens: 15,
      output_tokens: 8,
      cache_creation_input_tokens: null,
      cache_read_input_tokens: null,
      cache_creation: null,
      inference_geo: null,
      output_tokens_details: null,
      server_tool_use: null,
      service_tier: null,
      speed: null,
    },
    ...overrides,
  };
}

const getWeatherTool = new FunctionTool({
  name: 'get_weather',
  description: 'Retrieves the current weather report for a specified city.',
  parameters: z.object({
    city: z.string().describe('The name of the city.'),
  }),
  execute: async ({city}: {city: string}) => {
    if (city.toLowerCase() === 'new york') {
      return {
        status: 'success',
        report:
          'The weather in New York is sunny with a temperature of 25 degrees Celsius (77 degrees Fahrenheit).',
      };
    }
    return {
      status: 'error',
      errorMessage: `Weather information for '${city}' is not available.`,
    };
  },
});

const getCurrentTimeTool = new FunctionTool({
  name: 'get_current_time',
  description: 'Returns the current time in a specified city.',
  parameters: z.object({
    city: z.string().describe('The name of the city.'),
  }),
  execute: async ({city}: {city: string}) => {
    if (city.toLowerCase() === 'new york') {
      return {
        status: 'success',
        report:
          'The current time in New York is 1/30/2026, 1:56:20 AM America/New_York',
      };
    }
    return {
      status: 'error',
      errorMessage: `Sorry, I don't have timezone information for ${city}.`,
    };
  },
});

describe('AnthropicLlm and Claude Integration', () => {
  beforeEach(() => {
    mockMessagesCreate.mockReset();
    mockAnthropicCtor.mockClear();
    mockAnthropicVertexCtor.mockClear();
    vi.stubEnv('ANTHROPIC_API_KEY', 'placeholder-not-a-real-key');
    vi.stubEnv('GOOGLE_CLOUD_PROJECT', 'test-gcp-project');
    vi.stubEnv('GOOGLE_CLOUD_LOCATION', 'us-east5');
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('executes a multi-turn LlmAgent tool and thinking workflow with AnthropicLlm', async () => {
    mockMessagesCreate
      .mockResolvedValueOnce(
        createAnthropicMessage({
          id: 'msg_turn1_call',
          content: [
            {
              type: 'thinking',
              thinking: 'The user wants the weather in New York.',
              signature: 'sig_weather_1',
            },
            {
              type: 'text',
              text: '\n\n',
              citations: null,
            },
            {
              type: 'tool_use',
              id: 'toolu_weather_1',
              name: 'get_weather',
              input: {city: 'New York'},
              caller: {type: 'direct'},
            },
          ],
          stop_reason: 'tool_use',
          usage: {
            input_tokens: 162,
            output_tokens: 73,
            cache_creation_input_tokens: null,
            cache_read_input_tokens: null,
            cache_creation: null,
            inference_geo: null,
            output_tokens_details: {thinking_tokens: 57},
            server_tool_use: null,
            service_tier: null,
            speed: null,
          },
        }),
      )
      .mockResolvedValueOnce(
        createAnthropicMessage({
          id: 'msg_turn1_answer',
          content: [
            {
              type: 'text',
              text: 'The weather in New York is sunny with a temperature of 25 degrees Celsius (77 degrees Fahrenheit).',
              citations: null,
            },
          ],
          stop_reason: 'end_turn',
          usage: {
            input_tokens: 220,
            output_tokens: 22,
            cache_creation_input_tokens: null,
            cache_read_input_tokens: null,
            cache_creation: null,
            inference_geo: null,
            output_tokens_details: null,
            server_tool_use: null,
            service_tier: null,
            speed: null,
          },
        }),
      )
      .mockResolvedValueOnce(
        createAnthropicMessage({
          id: 'msg_turn2_call',
          content: [
            {
              type: 'redacted_thinking',
              data: 'encrypted_thinking_turn2',
            },
            {
              type: 'tool_use',
              id: 'toolu_time_1',
              name: 'get_current_time',
              input: {city: 'New York'},
              caller: {type: 'direct'},
            },
          ],
          stop_reason: 'tool_use',
          usage: {
            input_tokens: 260,
            output_tokens: 65,
            cache_creation_input_tokens: null,
            cache_read_input_tokens: null,
            cache_creation: null,
            inference_geo: null,
            output_tokens_details: {thinking_tokens: 47},
            server_tool_use: null,
            service_tier: null,
            speed: null,
          },
        }),
      )
      .mockResolvedValueOnce(
        createAnthropicMessage({
          id: 'msg_turn2_answer',
          content: [
            {
              type: 'text',
              text: 'The current time in New York is 1/30/2026, 1:56:20 AM America/New_York',
              citations: null,
            },
          ],
          stop_reason: 'end_turn',
          usage: {
            input_tokens: 310,
            output_tokens: 33,
            cache_creation_input_tokens: null,
            cache_read_input_tokens: null,
            cache_creation: null,
            inference_geo: null,
            output_tokens_details: null,
            server_tool_use: null,
            service_tier: null,
            speed: null,
          },
        }),
      );

    const agent = new LlmAgent({
      name: 'weather_time_agent',
      model: new AnthropicLlm({model: 'claude-sonnet-5-5'}),
      description:
        'Agent to answer questions about the time and weather in a city.',
      instruction:
        'You are a helpful agent who can answer user questions about the time and weather in a city.',
      generateContentConfig: {
        thinkingConfig: {
          thinkingBudget: 4096,
        },
      },
      tools: [getWeatherTool, getCurrentTimeTool],
    });

    const runner = await createRunner(agent);

    const turn1Events: Event[] = [];
    for await (const event of runner.run(
      'What is the weather like in New York?',
    )) {
      turn1Events.push(event);
    }

    expect(turn1Events).toHaveLength(3);
    expect(turn1Events[0]).toMatchObject({
      author: 'weather_time_agent',
      finishReason: FinishReason.STOP,
      content: {
        role: 'model',
        parts: [
          {
            text: 'The user wants the weather in New York.',
            thought: true,
            thoughtSignature: 'sig_weather_1',
          },
          {
            functionCall: {
              id: 'toolu_weather_1',
              name: 'get_weather',
              args: {city: 'New York'},
            },
          },
        ],
      },
      usageMetadata: {
        promptTokenCount: 162,
        candidatesTokenCount: 16,
        totalTokenCount: 235,
        thoughtsTokenCount: 57,
      },
    });
    expect(turn1Events[1]).toMatchObject({
      author: 'weather_time_agent',
      content: {
        role: 'user',
        parts: [
          {
            functionResponse: {
              id: 'toolu_weather_1',
              name: 'get_weather',
              response: {
                status: 'success',
                report:
                  'The weather in New York is sunny with a temperature of 25 degrees Celsius (77 degrees Fahrenheit).',
              },
            },
          },
        ],
      },
    });
    expect(turn1Events[2]).toMatchObject({
      author: 'weather_time_agent',
      finishReason: FinishReason.STOP,
      content: {
        role: 'model',
        parts: [
          {
            text: 'The weather in New York is sunny with a temperature of 25 degrees Celsius (77 degrees Fahrenheit).',
          },
        ],
      },
      usageMetadata: {
        promptTokenCount: 220,
        candidatesTokenCount: 22,
        totalTokenCount: 242,
      },
    });

    const turn2Events: Event[] = [];
    for await (const event of runner.run('What time is it in New York?')) {
      turn2Events.push(event);
    }

    expect(turn2Events).toHaveLength(3);
    expect(turn2Events[0]).toMatchObject({
      author: 'weather_time_agent',
      finishReason: FinishReason.STOP,
      content: {
        role: 'model',
        parts: [
          {
            thought: true,
            thoughtSignature: 'encrypted_thinking_turn2',
          },
          {
            functionCall: {
              id: 'toolu_time_1',
              name: 'get_current_time',
              args: {city: 'New York'},
            },
          },
        ],
      },
      usageMetadata: {
        promptTokenCount: 260,
        candidatesTokenCount: 18,
        totalTokenCount: 325,
        thoughtsTokenCount: 47,
      },
    });
    expect(turn2Events[2]).toMatchObject({
      author: 'weather_time_agent',
      finishReason: FinishReason.STOP,
      content: {
        role: 'model',
        parts: [
          {
            text: 'The current time in New York is 1/30/2026, 1:56:20 AM America/New_York',
          },
        ],
      },
    });

    expect(mockMessagesCreate).toHaveBeenCalledTimes(4);
    const fourthCall = mockMessagesCreate.mock.calls[3]?.[0];
    expect(fourthCall?.thinking).toEqual({
      type: 'enabled',
      budget_tokens: 4096,
    });
    expect(fourthCall?.messages).toEqual([
      {
        role: 'user',
        content: [
          {type: 'text', text: 'What is the weather like in New York?'},
        ],
      },
      {
        role: 'assistant',
        content: [
          {
            type: 'thinking',
            thinking: 'The user wants the weather in New York.',
            signature: 'sig_weather_1',
          },
          {
            type: 'tool_use',
            id: 'toolu_weather_1',
            name: 'get_weather',
            input: {city: 'New York'},
          },
        ],
      },
      {
        role: 'user',
        content: [
          {
            type: 'tool_result',
            tool_use_id: 'toolu_weather_1',
            content: JSON.stringify({
              status: 'success',
              report:
                'The weather in New York is sunny with a temperature of 25 degrees Celsius (77 degrees Fahrenheit).',
            }),
            is_error: false,
          },
        ],
      },
      {
        role: 'assistant',
        content: [
          {
            type: 'text',
            text: 'The weather in New York is sunny with a temperature of 25 degrees Celsius (77 degrees Fahrenheit).',
          },
        ],
      },
      {
        role: 'user',
        content: [{type: 'text', text: 'What time is it in New York?'}],
      },
      {
        role: 'assistant',
        content: [
          {
            type: 'redacted_thinking',
            data: 'encrypted_thinking_turn2',
          },
          {
            type: 'tool_use',
            id: 'toolu_time_1',
            name: 'get_current_time',
            input: {city: 'New York'},
          },
        ],
      },
      {
        role: 'user',
        content: [
          {
            type: 'tool_result',
            tool_use_id: 'toolu_time_1',
            content: JSON.stringify({
              status: 'success',
              report:
                'The current time in New York is 1/30/2026, 1:56:20 AM America/New_York',
            }),
            is_error: false,
          },
        ],
      },
    ]);
  });

  it('resolves Claude from LLMRegistry with adaptive thinking in InMemoryRunner', async () => {
    LLMRegistry.register(Claude);
    mockMessagesCreate.mockResolvedValueOnce(
      createAnthropicMessage({
        model: 'claude-opus-4-7@default',
        content: [
          {
            type: 'thinking',
            thinking: 'Adaptive reasoning.',
            signature: 'sig_adaptive',
          },
          {
            type: 'text',
            text: 'Resolved via Vertex AI Claude.',
            citations: null,
          },
        ],
      }),
    );

    const agent = new LlmAgent({
      name: 'vertex_claude_agent',
      model: 'claude-opus-4-7@default',
      instruction: 'Answer concisely.',
      generateContentConfig: {
        thinkingConfig: {
          thinkingBudget: -1,
        },
      },
    });

    const runner = await createRunner(agent);
    const events: Event[] = [];
    for await (const event of runner.run('Hello Claude')) {
      events.push(event);
    }

    expect(events).toHaveLength(1);
    expect(events[0]?.content?.parts).toEqual([
      {
        text: 'Adaptive reasoning.',
        thought: true,
        thoughtSignature: 'sig_adaptive',
      },
      {
        text: 'Resolved via Vertex AI Claude.',
      },
    ]);
    expect(mockAnthropicVertexCtor).toHaveBeenCalledWith({
      projectId: 'test-gcp-project',
      region: 'us-east5',
    });
    expect(mockMessagesCreate).toHaveBeenCalledWith(
      expect.objectContaining({
        model: 'claude-opus-4-7@default',
        thinking: {
          type: 'adaptive',
          display: 'summarized',
        },
      }),
      undefined,
    );
  });

  it('continues a session on Claude after a Gemini turn with thought parts, bare thought signatures, and empty text', async () => {
    const geminiResponses: RawGenerateContentResponse[] = [
      {
        candidates: [
          {
            content: {
              role: 'model',
              parts: [
                {
                  text: 'Gemini thinking about New York weather.',
                  thought: true,
                  thoughtSignature: 'gemini_thought_sig',
                },
                {
                  functionCall: {
                    name: 'get_weather',
                    args: {city: 'New York'},
                  },
                  thoughtSignature: 'gemini_fc_sig',
                },
              ],
            },
            finishReason: FinishReason.STOP,
          },
        ],
      },
      {
        candidates: [
          {
            content: {
              role: 'model',
              parts: [
                {text: 'Sunny and 25C in New York.'},
                {text: '', thoughtSignature: 'gemini_trailing_sig'},
                {text: ''},
              ],
            },
            finishReason: FinishReason.STOP,
          },
        ],
      },
    ];

    mockMessagesCreate.mockResolvedValueOnce(
      createAnthropicMessage({
        model: 'claude-sonnet-4-6@default',
        content: [
          {
            type: 'text',
            text: 'Claude follow-up based on the New York forecast.',
            citations: null,
          },
        ],
      }),
    );

    let activeModel = 'gemini';
    const routedLlm = new RoutedLlm({
      models: {
        gemini: new GeminiWithMockResponses(geminiResponses),
        claude: new Claude({model: 'claude-sonnet-4-6@default'}),
      },
      router: async () => activeModel,
    });

    const agent = new LlmAgent({
      name: 'handoff_agent',
      model: routedLlm,
      instruction: 'Help the user with travel weather.',
      tools: [getWeatherTool],
    });

    const runner = new InMemoryRunner({
      agent,
      appName: agent.name,
    });
    const session = await runner.sessionService.createSession({
      appName: agent.name,
      userId: 'test_user',
    });

    const turn1Events: Event[] = [];
    for await (const event of runner.runAsync({
      userId: 'test_user',
      sessionId: session.id,
      newMessage: createUserContent('Check New York weather.'),
    })) {
      turn1Events.push(event);
    }
    expect(turn1Events).toHaveLength(3);

    activeModel = 'claude';
    const turn2Events: Event[] = [];
    for await (const event of runner.runAsync({
      userId: 'test_user',
      sessionId: session.id,
      newMessage: createUserContent('What should I pack?'),
    })) {
      turn2Events.push(event);
    }

    expect(turn2Events).toHaveLength(1);
    expect(turn2Events[0]?.content?.parts).toEqual([
      {text: 'Claude follow-up based on the New York forecast.'},
    ]);

    expect(mockMessagesCreate).toHaveBeenCalledTimes(1);
    const claudeMessages = mockMessagesCreate.mock.calls[0]?.[0]?.messages;
    expect(claudeMessages).toEqual([
      {
        role: 'user',
        content: [{type: 'text', text: 'Check New York weather.'}],
      },
      {
        role: 'assistant',
        content: [
          {
            type: 'thinking',
            thinking: 'Gemini thinking about New York weather.',
            signature: 'gemini_thought_sig',
          },
          {
            type: 'tool_use',
            id: 'toolu_fallback_0',
            name: 'get_weather',
            input: {city: 'New York'},
          },
        ],
      },
      {
        role: 'user',
        content: [
          {
            type: 'tool_result',
            tool_use_id: 'toolu_fallback_0',
            content: JSON.stringify({
              status: 'success',
              report:
                'The weather in New York is sunny with a temperature of 25 degrees Celsius (77 degrees Fahrenheit).',
            }),
            is_error: false,
          },
        ],
      },
      {
        role: 'assistant',
        content: [{type: 'text', text: 'Sunny and 25C in New York.'}],
      },
      {
        role: 'user',
        content: [{type: 'text', text: 'What should I pack?'}],
      },
    ]);
  });

  it('streams multi-turn thinking, chunked tool calls, redacted thinking, and usage under StreamingMode.SSE with AnthropicLlm', async () => {
    const weatherExecuteSpy = vi.fn(async ({city}: {city: string}) => ({
      status: 'success',
      report: `Weather in ${city}: sunny, 25C.`,
    }));
    const timeExecuteSpy = vi.fn(async ({city}: {city: string}) => ({
      status: 'success',
      report: `Time in ${city}: 14:00.`,
    }));

    const sseWeatherTool = new FunctionTool({
      name: 'getWeather',
      description: 'Gets weather for a city.',
      parameters: z.object({city: z.string()}),
      execute: weatherExecuteSpy,
    });
    const sseTimeTool = new FunctionTool({
      name: 'getCurrentTime',
      description: 'Gets current time for a city.',
      parameters: z.object({city: z.string()}),
      execute: timeExecuteSpy,
    });

    mockMessagesCreate
      .mockResolvedValueOnce(
        createMockAnthropicStream([
          {
            type: 'message_start',
            message: createAnthropicMessage({
              id: 'msg_sse_turn1_call',
              model: 'claude-sonnet-5-5',
              content: [],
              stop_reason: null,
              usage: {
                input_tokens: 100,
                output_tokens: 0,
                cache_creation_input_tokens: 12,
                cache_read_input_tokens: 40,
                cache_creation: null,
                inference_geo: null,
                output_tokens_details: null,
                server_tool_use: null,
                service_tier: null,
                speed: null,
              },
            }),
          },
          {
            type: 'content_block_start',
            index: 0,
            content_block: {type: 'thinking', thinking: '', signature: ''},
          },
          {
            type: 'content_block_delta',
            index: 0,
            delta: {type: 'thinking_delta', thinking: 'Checking '},
          },
          {
            type: 'content_block_delta',
            index: 0,
            delta: {type: 'thinking_delta', thinking: 'weather.'},
          },
          {
            type: 'content_block_delta',
            index: 0,
            delta: {type: 'signature_delta', signature: 'sig_sse_1'},
          },
          {type: 'content_block_stop', index: 0},
          {
            type: 'content_block_start',
            index: 1,
            content_block: {type: 'text', text: '', citations: null},
          },
          {
            type: 'content_block_delta',
            index: 1,
            delta: {type: 'text_delta', text: '\n\n'},
          },
          {type: 'content_block_stop', index: 1},
          {
            type: 'content_block_start',
            index: 2,
            content_block: {
              type: 'tool_use',
              id: 'toolu-sse-weather',
              name: 'getWeather',
              input: {},
              caller: {type: 'direct'},
            },
          },
          {
            type: 'content_block_delta',
            index: 2,
            delta: {type: 'input_json_delta', partial_json: '{"city": "New '},
          },
          {
            type: 'content_block_delta',
            index: 2,
            delta: {type: 'input_json_delta', partial_json: 'York"}'},
          },
          {type: 'content_block_stop', index: 2},
          {
            type: 'message_delta',
            delta: {
              container: null,
              stop_details: null,
              stop_reason: 'tool_use',
              stop_sequence: null,
            },
            usage: {
              input_tokens: null,
              output_tokens: 73,
              cache_creation_input_tokens: null,
              cache_read_input_tokens: null,
              output_tokens_details: {thinking_tokens: 50},
              server_tool_use: null,
            },
          },
          {type: 'message_stop'},
        ]),
      )
      .mockResolvedValueOnce(
        createMockAnthropicStream([
          {
            type: 'message_start',
            message: createAnthropicMessage({
              id: 'msg_sse_turn1_answer',
              model: 'claude-sonnet-5-5',
              content: [],
              stop_reason: null,
              usage: {
                input_tokens: 200,
                output_tokens: 0,
                cache_creation_input_tokens: 0,
                cache_read_input_tokens: 80,
                cache_creation: null,
                inference_geo: null,
                output_tokens_details: null,
                server_tool_use: null,
                service_tier: null,
                speed: null,
              },
            }),
          },
          {
            type: 'content_block_start',
            index: 0,
            content_block: {type: 'text', text: '', citations: null},
          },
          {
            type: 'content_block_delta',
            index: 0,
            delta: {type: 'text_delta', text: 'It is sunny '},
          },
          {
            type: 'content_block_delta',
            index: 0,
            delta: {type: 'text_delta', text: 'in New York.'},
          },
          {type: 'content_block_stop', index: 0},
          {
            type: 'message_delta',
            delta: {
              container: null,
              stop_details: null,
              stop_reason: 'end_turn',
              stop_sequence: null,
            },
            usage: {
              input_tokens: null,
              output_tokens: 18,
              cache_creation_input_tokens: null,
              cache_read_input_tokens: null,
              output_tokens_details: null,
              server_tool_use: null,
            },
          },
          {type: 'message_stop'},
        ]),
      )
      .mockResolvedValueOnce(
        createMockAnthropicStream([
          {
            type: 'message_start',
            message: createAnthropicMessage({
              id: 'msg_sse_turn2_call',
              model: 'claude-sonnet-5-5',
              content: [],
              stop_reason: null,
              usage: {
                input_tokens: 240,
                output_tokens: 0,
                cache_creation_input_tokens: null,
                cache_read_input_tokens: null,
                cache_creation: null,
                inference_geo: null,
                output_tokens_details: null,
                server_tool_use: null,
                service_tier: null,
                speed: null,
              },
            }),
          },
          {
            type: 'content_block_start',
            index: 0,
            content_block: {
              type: 'redacted_thinking',
              data: 'redacted_sse_blob',
            },
          },
          {type: 'content_block_stop', index: 0},
          {
            type: 'content_block_start',
            index: 1,
            content_block: {
              type: 'tool_use',
              id: 'toolu-sse-time',
              name: 'getCurrentTime',
              input: {},
              caller: {type: 'direct'},
            },
          },
          {
            type: 'content_block_delta',
            index: 1,
            delta: {
              type: 'input_json_delta',
              partial_json: '{"city":"New York"}',
            },
          },
          {type: 'content_block_stop', index: 1},
          {
            type: 'message_delta',
            delta: {
              container: null,
              stop_details: null,
              stop_reason: 'tool_use',
              stop_sequence: null,
            },
            usage: {
              input_tokens: null,
              output_tokens: 30,
              cache_creation_input_tokens: null,
              cache_read_input_tokens: null,
              output_tokens_details: null,
              server_tool_use: null,
            },
          },
          {type: 'message_stop'},
        ]),
      )
      .mockResolvedValueOnce(
        createMockAnthropicStream([
          {
            type: 'message_start',
            message: createAnthropicMessage({
              id: 'msg_sse_turn2_answer',
              model: 'claude-sonnet-5-5',
              content: [],
              stop_reason: null,
              usage: {
                input_tokens: 290,
                output_tokens: 0,
                cache_creation_input_tokens: null,
                cache_read_input_tokens: null,
                cache_creation: null,
                inference_geo: null,
                output_tokens_details: null,
                server_tool_use: null,
                service_tier: null,
                speed: null,
              },
            }),
          },
          {
            type: 'content_block_start',
            index: 0,
            content_block: {type: 'text', text: '', citations: null},
          },
          {
            type: 'content_block_delta',
            index: 0,
            delta: {type: 'text_delta', text: 'It is 14:00 in New York.'},
          },
          {type: 'content_block_stop', index: 0},
          {
            type: 'message_delta',
            delta: {
              container: null,
              stop_details: null,
              stop_reason: 'end_turn',
              stop_sequence: null,
            },
            usage: {
              input_tokens: null,
              output_tokens: 12,
              cache_creation_input_tokens: null,
              cache_read_input_tokens: null,
              output_tokens_details: null,
              server_tool_use: null,
            },
          },
          {type: 'message_stop'},
        ]),
      );

    const agent = new LlmAgent({
      name: 'sseAnthropicAgent',
      model: new AnthropicLlm({model: 'claude-sonnet-5-5'}),
      instruction: 'Use tools to answer weather and time questions.',
      generateContentConfig: {
        thinkingConfig: {thinkingBudget: 4096},
      },
      tools: [sseWeatherTool, sseTimeTool],
    });

    const runner = new InMemoryRunner({agent, appName: agent.name});
    const session = await runner.sessionService.createSession({
      appName: agent.name,
      userId: 'sseUser',
    });

    const turn1Events: Event[] = [];
    let sawFinalToolCall = false;
    for await (const event of runner.runAsync({
      userId: 'sseUser',
      sessionId: session.id,
      newMessage: createUserContent('Weather in New York?'),
      runConfig: {streamingMode: StreamingMode.SSE},
    })) {
      turn1Events.push(event);
      if (
        !event.partial &&
        event.content?.parts?.some((p) => Boolean(p.functionCall))
      ) {
        sawFinalToolCall = true;
      } else if (!sawFinalToolCall) {
        expect(weatherExecuteSpy).not.toHaveBeenCalled();
      }
    }

    expect(weatherExecuteSpy).toHaveBeenCalledTimes(1);
    const turn1PartialFcEvents = turn1Events.filter(
      (e) =>
        e.partial === true &&
        e.content?.parts?.some((p) => Boolean(p.functionCall)),
    );
    expect(turn1PartialFcEvents.length).toBeGreaterThanOrEqual(2);
    expect(
      turn1PartialFcEvents[0]?.content?.parts?.[0]?.functionCall?.willContinue,
    ).toBe(true);
    expect(
      turn1PartialFcEvents.some((e) =>
        Boolean(e.content?.parts?.[0]?.functionCall?.partialArgs?.length),
      ),
    ).toBe(true);

    const turn1FinalToolEvent = turn1Events.find(
      (e) =>
        e.partial === false &&
        e.content?.parts?.some((p) => Boolean(p.functionCall)),
    );
    expect(turn1FinalToolEvent).toMatchObject({
      finishReason: FinishReason.STOP,
      modelVersion: 'claude-sonnet-5-5',
      cacheCreationTokenCount: 12,
      usageMetadata: {
        promptTokenCount: 152,
        candidatesTokenCount: 23,
        thoughtsTokenCount: 50,
        cachedContentTokenCount: 40,
        totalTokenCount: 225,
      },
      content: {
        role: 'model',
        parts: [
          {
            text: 'Checking weather.',
            thought: true,
            thoughtSignature: 'sig_sse_1',
          },
          {
            functionCall: {
              id: 'toolu-sse-weather',
              name: 'getWeather',
              args: {city: 'New York'},
            },
          },
        ],
      },
    });

    const turn2Events: Event[] = [];
    for await (const event of runner.runAsync({
      userId: 'sseUser',
      sessionId: session.id,
      newMessage: createUserContent('And the time?'),
      runConfig: {streamingMode: StreamingMode.SSE},
    })) {
      turn2Events.push(event);
    }

    expect(timeExecuteSpy).toHaveBeenCalledTimes(1);
    expect(turn2Events.at(-1)).toMatchObject({
      partial: false,
      finishReason: FinishReason.STOP,
      modelVersion: 'claude-sonnet-5-5',
      content: {
        role: 'model',
        parts: [{text: 'It is 14:00 in New York.'}],
      },
    });

    const persistedSession = await runner.sessionService.getSession({
      appName: agent.name,
      userId: 'sseUser',
      sessionId: session.id,
    });
    expect(persistedSession).toBeDefined();
    expect(persistedSession?.events.every((e) => e.partial !== true)).toBe(
      true,
    );

    const persistedToolCall = persistedSession?.events.find((e) =>
      e.content?.parts?.some((p) => p.functionCall?.id === 'toolu-sse-weather'),
    );
    expect(persistedToolCall?.content?.parts?.[0]).toEqual({
      text: 'Checking weather.',
      thought: true,
      thoughtSignature: 'sig_sse_1',
    });
    expect(persistedToolCall?.cacheCreationTokenCount).toBe(12);
    expect(persistedToolCall?.modelVersion).toBe('claude-sonnet-5-5');

    expect(mockMessagesCreate).toHaveBeenCalledTimes(4);
    for (const call of mockMessagesCreate.mock.calls) {
      expect(call[0]).toMatchObject({stream: true});
    }
    const fourthCallMessages = mockMessagesCreate.mock.calls[3]?.[0]?.messages;
    expect(fourthCallMessages).toEqual([
      {role: 'user', content: [{type: 'text', text: 'Weather in New York?'}]},
      {
        role: 'assistant',
        content: [
          {
            type: 'thinking',
            thinking: 'Checking weather.',
            signature: 'sig_sse_1',
          },
          {
            type: 'tool_use',
            id: 'toolu-sse-weather',
            name: 'getWeather',
            input: {city: 'New York'},
          },
        ],
      },
      {
        role: 'user',
        content: [
          {
            type: 'tool_result',
            tool_use_id: 'toolu-sse-weather',
            content: JSON.stringify({
              status: 'success',
              report: 'Weather in New York: sunny, 25C.',
            }),
            is_error: false,
          },
        ],
      },
      {
        role: 'assistant',
        content: [{type: 'text', text: 'It is sunny in New York.'}],
      },
      {role: 'user', content: [{type: 'text', text: 'And the time?'}]},
      {
        role: 'assistant',
        content: [
          {type: 'redacted_thinking', data: 'redacted_sse_blob'},
          {
            type: 'tool_use',
            id: 'toolu-sse-time',
            name: 'getCurrentTime',
            input: {city: 'New York'},
          },
        ],
      },
      {
        role: 'user',
        content: [
          {
            type: 'tool_result',
            tool_use_id: 'toolu-sse-time',
            content: JSON.stringify({
              status: 'success',
              report: 'Time in New York: 14:00.',
            }),
            is_error: false,
          },
        ],
      },
    ]);
  });

  it('streams multi-turn tool calls under StreamingMode.SSE with Claude on Vertex AI', async () => {
    mockMessagesCreate
      .mockResolvedValueOnce(
        createMockAnthropicStream([
          {
            type: 'message_start',
            message: createAnthropicMessage({
              model: 'claude-sonnet-4-6@default',
              content: [],
              stop_reason: null,
              usage: {
                input_tokens: 30,
                output_tokens: 0,
                cache_creation_input_tokens: 0,
                cache_read_input_tokens: 10,
                cache_creation: null,
                inference_geo: null,
                output_tokens_details: null,
                server_tool_use: null,
                service_tier: null,
                speed: null,
              },
            }),
          },
          {
            type: 'content_block_start',
            index: 0,
            content_block: {
              type: 'tool_use',
              id: 'toolu_vertex_1',
              name: 'get_weather',
              input: {},
              caller: {type: 'direct'},
            },
          },
          {
            type: 'content_block_delta',
            index: 0,
            delta: {
              type: 'input_json_delta',
              partial_json: '{"city":"New York"}',
            },
          },
          {type: 'content_block_stop', index: 0},
          {
            type: 'message_delta',
            delta: {
              container: null,
              stop_details: null,
              stop_reason: 'tool_use',
              stop_sequence: null,
            },
            usage: {
              input_tokens: null,
              output_tokens: 14,
              cache_creation_input_tokens: null,
              cache_read_input_tokens: null,
              output_tokens_details: null,
              server_tool_use: null,
            },
          },
          {type: 'message_stop'},
        ]),
      )
      .mockResolvedValueOnce(
        createMockAnthropicStream([
          {
            type: 'message_start',
            message: createAnthropicMessage({
              model: 'claude-sonnet-4-6@default',
              content: [],
              stop_reason: null,
            }),
          },
          {
            type: 'content_block_start',
            index: 0,
            content_block: {type: 'text', text: '', citations: null},
          },
          {
            type: 'content_block_delta',
            index: 0,
            delta: {type: 'text_delta', text: 'Vertex Claude SSE answer.'},
          },
          {type: 'content_block_stop', index: 0},
          {
            type: 'message_delta',
            delta: {
              container: null,
              stop_details: null,
              stop_reason: 'end_turn',
              stop_sequence: null,
            },
            usage: {
              input_tokens: 55,
              output_tokens: 6,
              cache_creation_input_tokens: 0,
              cache_read_input_tokens: 20,
              output_tokens_details: null,
              server_tool_use: null,
            },
          },
          {type: 'message_stop'},
        ]),
      );

    const agent = new LlmAgent({
      name: 'sseVertexClaudeAgent',
      model: new Claude({model: 'claude-sonnet-4-6@default'}),
      instruction: 'Answer weather questions.',
      tools: [getWeatherTool],
    });
    const runner = new InMemoryRunner({agent, appName: agent.name});
    const session = await runner.sessionService.createSession({
      appName: agent.name,
      userId: 'vertexUser',
    });

    const events: Event[] = [];
    for await (const event of runner.runAsync({
      userId: 'vertexUser',
      sessionId: session.id,
      newMessage: createUserContent('Weather in New York?'),
      runConfig: {streamingMode: StreamingMode.SSE},
    })) {
      events.push(event);
    }

    expect(mockAnthropicVertexCtor).toHaveBeenCalledTimes(1);
    expect(mockMessagesCreate).toHaveBeenCalledTimes(2);
    expect(events.some((e) => e.partial === true)).toBe(true);

    const finalEvent = events.at(-1);
    expect(finalEvent).toMatchObject({
      partial: false,
      finishReason: FinishReason.STOP,
      modelVersion: 'claude-sonnet-4-6@default',
      cacheCreationTokenCount: 0,
      usageMetadata: {
        promptTokenCount: 75,
        candidatesTokenCount: 6,
        cachedContentTokenCount: 20,
        totalTokenCount: 81,
      },
      content: {
        role: 'model',
        parts: [{text: 'Vertex Claude SSE answer.'}],
      },
    });

    const storedSession = await runner.sessionService.getSession({
      appName: agent.name,
      userId: 'vertexUser',
      sessionId: session.id,
    });
    expect(storedSession?.events.every((e) => e.partial !== true)).toBe(true);
    expect(storedSession?.events).toHaveLength(4);
  });

  it('persists truncated tool_use error and usage metadata without empty parts in session history under StreamingMode.SSE', async () => {
    const toolExecuteSpy = vi.fn(async () => ({result: 'should not run'}));
    const dummyTool = new FunctionTool({
      name: 'writeNote',
      description: 'Writes a note.',
      parameters: z.object({text: z.string()}),
      execute: toolExecuteSpy,
    });

    mockMessagesCreate.mockResolvedValueOnce(
      createMockAnthropicStream([
        {
          type: 'message_start',
          message: createAnthropicMessage({
            model: 'claude-sonnet-5-5',
            content: [],
            stop_reason: null,
            usage: {
              input_tokens: 20,
              output_tokens: 0,
              cache_creation_input_tokens: 9,
              cache_read_input_tokens: 4,
              cache_creation: null,
              inference_geo: null,
              output_tokens_details: null,
              server_tool_use: null,
              service_tier: null,
              speed: null,
            },
          }),
        },
        {
          type: 'content_block_start',
          index: 0,
          content_block: {
            type: 'tool_use',
            id: 'toolu-cut-off',
            name: 'writeNote',
            input: {},
            caller: {type: 'direct'},
          },
        },
        {
          type: 'content_block_delta',
          index: 0,
          delta: {type: 'input_json_delta', partial_json: '{"text": "incomp'},
        },
        {
          type: 'message_delta',
          delta: {
            container: null,
            stop_details: null,
            stop_reason: 'max_tokens',
            stop_sequence: null,
          },
          usage: {
            input_tokens: null,
            output_tokens: 10,
            cache_creation_input_tokens: null,
            cache_read_input_tokens: null,
            output_tokens_details: null,
            server_tool_use: null,
          },
        },
        {type: 'message_stop'},
      ]),
    );

    const agent = new LlmAgent({
      name: 'sseTruncatedAgent',
      model: new AnthropicLlm({model: 'claude-sonnet-5-5'}),
      instruction: 'Write a note.',
      tools: [dummyTool],
    });
    const runner = new InMemoryRunner({agent, appName: agent.name});
    const session = await runner.sessionService.createSession({
      appName: agent.name,
      userId: 'sseUser',
    });

    const events: Event[] = [];
    for await (const event of runner.runAsync({
      userId: 'sseUser',
      sessionId: session.id,
      newMessage: createUserContent('Write a very long note.'),
      runConfig: {streamingMode: StreamingMode.SSE},
    })) {
      events.push(event);
    }

    expect(toolExecuteSpy).not.toHaveBeenCalled();
    const finalErrorEvent = events.at(-1);
    expect(finalErrorEvent).toMatchObject({
      partial: false,
      finishReason: FinishReason.MAX_TOKENS,
      errorCode: FinishReason.MAX_TOKENS,
      cacheCreationTokenCount: 9,
      usageMetadata: {
        promptTokenCount: 33,
        candidatesTokenCount: 10,
        cachedContentTokenCount: 4,
        totalTokenCount: 43,
      },
    });
    expect(finalErrorEvent?.content).toBeUndefined();

    const storedSession = await runner.sessionService.getSession({
      appName: agent.name,
      userId: 'sseUser',
      sessionId: session.id,
    });
    expect(storedSession?.events).toHaveLength(2);
    expect(storedSession?.events[1]).toMatchObject({
      errorCode: FinishReason.MAX_TOKENS,
      cacheCreationTokenCount: 9,
    });
    expect(storedSession?.events[1]?.content).toBeUndefined();
  });

  it('stops after one LLM call on a whitespace-only end_turn stream under StreamingMode.SSE', async () => {
    mockMessagesCreate.mockImplementation(async () =>
      createMockAnthropicStream([
        {
          type: 'message_start',
          message: createAnthropicMessage({
            model: 'claude-sonnet-5-5',
            content: [],
            stop_reason: null,
          }),
        },
        {
          type: 'content_block_start',
          index: 0,
          content_block: {type: 'text', text: '', citations: null},
        },
        {
          type: 'content_block_delta',
          index: 0,
          delta: {type: 'text_delta', text: '   '},
        },
        {type: 'content_block_stop', index: 0},
        {
          type: 'message_delta',
          delta: {
            container: null,
            stop_details: null,
            stop_reason: 'end_turn',
            stop_sequence: null,
          },
          usage: {
            input_tokens: null,
            output_tokens: 1,
            cache_creation_input_tokens: null,
            cache_read_input_tokens: null,
            output_tokens_details: null,
            server_tool_use: null,
          },
        },
        {type: 'message_stop'},
      ]),
    );

    const agent = new LlmAgent({
      name: 'sseWhitespaceOnlyAgent',
      model: new AnthropicLlm({model: 'claude-sonnet-5-5'}),
      instruction: 'Answer concisely.',
    });
    const runner = new InMemoryRunner({agent, appName: agent.name});
    const session = await runner.sessionService.createSession({
      appName: agent.name,
      userId: 'sseUser',
    });

    const events: Event[] = [];
    for await (const event of runner.runAsync({
      userId: 'sseUser',
      sessionId: session.id,
      newMessage: createUserContent('Hello'),
      runConfig: {streamingMode: StreamingMode.SSE, maxLlmCalls: 5},
    })) {
      events.push(event);
    }

    expect(mockMessagesCreate).toHaveBeenCalledTimes(1);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      partial: false,
      finishReason: FinishReason.STOP,
      modelVersion: 'claude-sonnet-5-5',
    });
    expect(events[0]?.content).toBeUndefined();
    expect(events[0]?.errorCode).toBeUndefined();
  });

  it.each([
    {label: 'non-streaming', streamingMode: StreamingMode.NONE},
    {label: 'StreamingMode.SSE', streamingMode: StreamingMode.SSE},
  ])(
    'applies 1h prompt caching breakpoints and tracks cache creation/read tokens across turns in $label mode',
    async ({streamingMode}) => {
      const isStreaming = streamingMode === StreamingMode.SSE;
      if (isStreaming) {
        mockMessagesCreate
          .mockResolvedValueOnce(
            createMockAnthropicStream([
              {
                type: 'message_start',
                message: createAnthropicMessage({
                  id: 'msg-cache-sse-1',
                  model: 'claude-sonnet-5-5',
                  content: [],
                  stop_reason: null,
                  usage: {
                    input_tokens: 200,
                    output_tokens: 0,
                    cache_creation_input_tokens: 1500,
                    cache_read_input_tokens: 0,
                    cache_creation: null,
                    inference_geo: null,
                    output_tokens_details: null,
                    server_tool_use: null,
                    service_tier: null,
                    speed: null,
                  },
                }),
              },
              {
                type: 'content_block_start',
                index: 0,
                content_block: {type: 'text', text: '', citations: null},
              },
              {
                type: 'content_block_delta',
                index: 0,
                delta: {type: 'text_delta', text: 'Turn 1 '},
              },
              {
                type: 'content_block_delta',
                index: 0,
                delta: {type: 'text_delta', text: 'cached.'},
              },
              {type: 'content_block_stop', index: 0},
              {
                type: 'message_delta',
                delta: {
                  container: null,
                  stop_details: null,
                  stop_reason: 'end_turn',
                  stop_sequence: null,
                },
                usage: {
                  input_tokens: null,
                  output_tokens: 20,
                  cache_creation_input_tokens: null,
                  cache_read_input_tokens: null,
                  output_tokens_details: null,
                  server_tool_use: null,
                },
              },
              {type: 'message_stop'},
            ]),
          )
          .mockResolvedValueOnce(
            createMockAnthropicStream([
              {
                type: 'message_start',
                message: createAnthropicMessage({
                  id: 'msg-cache-sse-2',
                  model: 'claude-sonnet-5-5',
                  content: [],
                  stop_reason: null,
                  usage: {
                    input_tokens: 120,
                    output_tokens: 0,
                    cache_creation_input_tokens: 0,
                    cache_read_input_tokens: 1500,
                    cache_creation: null,
                    inference_geo: null,
                    output_tokens_details: null,
                    server_tool_use: null,
                    service_tier: null,
                    speed: null,
                  },
                }),
              },
              {
                type: 'content_block_start',
                index: 0,
                content_block: {type: 'text', text: '', citations: null},
              },
              {
                type: 'content_block_delta',
                index: 0,
                delta: {type: 'text_delta', text: 'Turn 2 '},
              },
              {
                type: 'content_block_delta',
                index: 0,
                delta: {type: 'text_delta', text: 'hit.'},
              },
              {type: 'content_block_stop', index: 0},
              {
                type: 'message_delta',
                delta: {
                  container: null,
                  stop_details: null,
                  stop_reason: 'end_turn',
                  stop_sequence: null,
                },
                usage: {
                  input_tokens: null,
                  output_tokens: 25,
                  cache_creation_input_tokens: null,
                  cache_read_input_tokens: null,
                  output_tokens_details: null,
                  server_tool_use: null,
                },
              },
              {type: 'message_stop'},
            ]),
          );
      } else {
        mockMessagesCreate
          .mockResolvedValueOnce(
            createAnthropicMessage({
              id: 'msg-cache-1',
              content: [
                {type: 'text', text: 'Turn 1 cached.', citations: null},
              ],
              usage: {
                input_tokens: 200,
                output_tokens: 20,
                cache_creation_input_tokens: 1500,
                cache_read_input_tokens: 0,
                cache_creation: null,
                inference_geo: null,
                output_tokens_details: null,
                server_tool_use: null,
                service_tier: null,
                speed: null,
              },
            }),
          )
          .mockResolvedValueOnce(
            createAnthropicMessage({
              id: 'msg-cache-2',
              content: [{type: 'text', text: 'Turn 2 hit.', citations: null}],
              usage: {
                input_tokens: 120,
                output_tokens: 25,
                cache_creation_input_tokens: 0,
                cache_read_input_tokens: 1500,
                cache_creation: null,
                inference_geo: null,
                output_tokens_details: null,
                server_tool_use: null,
                service_tier: null,
                speed: null,
              },
            }),
          );
      }

      const lookupTool = new FunctionTool({
        name: 'lookupDoc',
        description: 'Looks up a document.',
        parameters: z.object({topic: z.string()}),
        execute: async ({topic}: {topic: string}) => ({result: topic}),
      });

      const agent = new LlmAgent({
        name: 'cachedAgent',
        model: new AnthropicLlm({model: 'claude-sonnet-5-5'}),
        instruction: 'Use cached instructions carefully.',
        tools: [lookupTool],
      });

      const app = new App({
        name: 'cachedApp',
        rootAgent: agent,
        contextCacheConfig: {
          minTokens: 100,
          ttlSeconds: 3600,
        },
      });
      const runner = new InMemoryRunner({app});
      const session = await runner.sessionService.createSession({
        appName: app.name,
        userId: 'cacheUser',
      });

      const turn1Events: Event[] = [];
      for await (const event of runner.runAsync({
        userId: 'cacheUser',
        sessionId: session.id,
        newMessage: createUserContent('First cached question'),
        runConfig: {streamingMode},
      })) {
        turn1Events.push(event);
      }

      const turn2Events: Event[] = [];
      for await (const event of runner.runAsync({
        userId: 'cacheUser',
        sessionId: session.id,
        newMessage: createUserContent('Second cached question'),
        runConfig: {streamingMode},
      })) {
        turn2Events.push(event);
      }

      expect(mockMessagesCreate).toHaveBeenCalledTimes(2);
      const expectedCacheControl = {type: 'ephemeral', ttl: '1h'};

      const turn1Request = mockMessagesCreate.mock.calls[0]?.[0];
      expect(turn1Request?.system).toEqual([
        {
          type: 'text',
          text: expect.stringContaining('Use cached instructions carefully.'),
          cache_control: expectedCacheControl,
        },
      ]);
      expect(turn1Request?.tools?.at(-1)).toMatchObject({
        name: 'lookupDoc',
        cache_control: expectedCacheControl,
      });
      expect(turn1Request?.messages).toEqual([
        {
          role: 'user',
          content: [
            {
              type: 'text',
              text: 'First cached question',
              cache_control: expectedCacheControl,
            },
          ],
        },
      ]);

      const turn2Request = mockMessagesCreate.mock.calls[1]?.[0];
      expect(turn2Request?.system).toEqual([
        {
          type: 'text',
          text: expect.stringContaining('Use cached instructions carefully.'),
          cache_control: expectedCacheControl,
        },
      ]);
      expect(turn2Request?.tools?.at(-1)).toMatchObject({
        name: 'lookupDoc',
        cache_control: expectedCacheControl,
      });
      expect(turn2Request?.messages).toEqual([
        {
          role: 'user',
          content: [{type: 'text', text: 'First cached question'}],
        },
        {
          role: 'assistant',
          content: [{type: 'text', text: 'Turn 1 cached.'}],
        },
        {
          role: 'user',
          content: [
            {
              type: 'text',
              text: 'Second cached question',
              cache_control: expectedCacheControl,
            },
          ],
        },
      ]);

      const storedSession = await runner.sessionService.getSession({
        appName: app.name,
        userId: 'cacheUser',
        sessionId: session.id,
      });
      const agentEvents = (storedSession?.events ?? []).filter(
        (event) => event.author === 'cachedAgent',
      );
      expect(agentEvents).toHaveLength(2);
      expect(agentEvents[0]).toMatchObject({
        cacheCreationTokenCount: 1500,
        usageMetadata: {
          promptTokenCount: 1700,
          cachedContentTokenCount: 0,
          candidatesTokenCount: 20,
          totalTokenCount: 1720,
        },
      });
      expect(agentEvents[1]).toMatchObject({
        cacheCreationTokenCount: 0,
        usageMetadata: {
          promptTokenCount: 1620,
          cachedContentTokenCount: 1500,
          candidatesTokenCount: 25,
          totalTokenCount: 1645,
        },
      });

      expect(turn1Events.at(-1)?.cacheCreationTokenCount).toBe(1500);
      expect(turn2Events.at(-1)?.usageMetadata?.cachedContentTokenCount).toBe(
        1500,
      );
    },
  );

  it('omits breakpoints on turn 2 when turn 1 promptTokenCount falls below minTokens', async () => {
    mockMessagesCreate
      .mockResolvedValueOnce(
        createAnthropicMessage({
          id: 'msg-small-1',
          content: [{type: 'text', text: 'Short reply.', citations: null}],
          usage: {
            input_tokens: 50,
            output_tokens: 5,
            cache_creation_input_tokens: 0,
            cache_read_input_tokens: 0,
            cache_creation: null,
            inference_geo: null,
            output_tokens_details: null,
            server_tool_use: null,
            service_tier: null,
            speed: null,
          },
        }),
      )
      .mockResolvedValueOnce(
        createAnthropicMessage({
          id: 'msg-small-2',
          content: [
            {type: 'text', text: 'Second short reply.', citations: null},
          ],
          usage: {
            input_tokens: 75,
            output_tokens: 6,
            cache_creation_input_tokens: null,
            cache_read_input_tokens: null,
            cache_creation: null,
            inference_geo: null,
            output_tokens_details: null,
            server_tool_use: null,
            service_tier: null,
            speed: null,
          },
        }),
      );

    const smallTool = new FunctionTool({
      name: 'ping',
      description: 'Returns pong.',
      parameters: z.object({}),
      execute: async () => ({result: 'pong'}),
    });
    const agent = new LlmAgent({
      name: 'minTokensAgent',
      model: new AnthropicLlm({model: 'claude-sonnet-5-5'}),
      instruction: 'Be brief.',
      tools: [smallTool],
    });
    const app = new App({
      name: 'minTokensApp',
      rootAgent: agent,
      contextCacheConfig: {minTokens: 10000, ttlSeconds: 300},
    });
    const runner = new InMemoryRunner({app});
    const session = await runner.sessionService.createSession({
      appName: app.name,
      userId: 'smallPromptUser',
    });

    for await (const _event of runner.runAsync({
      userId: 'smallPromptUser',
      sessionId: session.id,
      newMessage: createUserContent('Hi'),
    })) {
      // Drain turn 1.
    }

    for await (const _event of runner.runAsync({
      userId: 'smallPromptUser',
      sessionId: session.id,
      newMessage: createUserContent('Again'),
    })) {
      // Drain turn 2.
    }

    expect(mockMessagesCreate).toHaveBeenCalledTimes(2);
    const turn1Request = mockMessagesCreate.mock.calls[0]?.[0];
    expect(Array.isArray(turn1Request?.system)).toBe(true);
    expect(turn1Request?.tools?.[0]).toMatchObject({
      cache_control: {type: 'ephemeral'},
    });

    const turn2Request = mockMessagesCreate.mock.calls[1]?.[0];
    expect(typeof turn2Request?.system).toBe('string');
    expect(turn2Request?.tools?.[0]).not.toHaveProperty('cache_control');
    for (const message of turn2Request?.messages ?? []) {
      if (Array.isArray(message.content)) {
        for (const block of message.content) {
          expect('cache_control' in block).toBe(false);
        }
      }
    }
  });

  it('records cache creation/read token attributes and deduplicated gen_ai.output.messages on OpenTelemetry spans under StreamingMode.SSE', async () => {
    const harness = getOrCreateTelemetryHarness();
    try {
      mockMessagesCreate
        .mockResolvedValueOnce(
          createMockAnthropicStream([
            {
              type: 'message_start',
              message: createAnthropicMessage({
                id: 'msg-otel-1',
                model: 'claude-sonnet-5-5',
                content: [],
                stop_reason: null,
                usage: {
                  input_tokens: 150,
                  output_tokens: 0,
                  cache_creation_input_tokens: 1500,
                  cache_read_input_tokens: 0,
                  cache_creation: null,
                  inference_geo: null,
                  output_tokens_details: null,
                  server_tool_use: null,
                  service_tier: null,
                  speed: null,
                },
              }),
            },
            {
              type: 'content_block_start',
              index: 0,
              content_block: {type: 'text', text: '', citations: null},
            },
            {
              type: 'content_block_delta',
              index: 0,
              delta: {type: 'text_delta', text: 'First '},
            },
            {
              type: 'content_block_delta',
              index: 0,
              delta: {type: 'text_delta', text: 'streamed '},
            },
            {
              type: 'content_block_delta',
              index: 0,
              delta: {type: 'text_delta', text: 'answer.'},
            },
            {type: 'content_block_stop', index: 0},
            {
              type: 'message_delta',
              delta: {
                container: null,
                stop_details: null,
                stop_reason: 'end_turn',
                stop_sequence: null,
              },
              usage: {
                input_tokens: null,
                output_tokens: 18,
                cache_creation_input_tokens: null,
                cache_read_input_tokens: null,
                output_tokens_details: null,
                server_tool_use: null,
              },
            },
            {type: 'message_stop'},
          ]),
        )
        .mockResolvedValueOnce(
          createMockAnthropicStream([
            {
              type: 'message_start',
              message: createAnthropicMessage({
                id: 'msg-otel-2',
                model: 'claude-sonnet-5-5',
                content: [],
                stop_reason: null,
                usage: {
                  input_tokens: 90,
                  output_tokens: 0,
                  cache_creation_input_tokens: 0,
                  cache_read_input_tokens: 1500,
                  cache_creation: null,
                  inference_geo: null,
                  output_tokens_details: null,
                  server_tool_use: null,
                  service_tier: null,
                  speed: null,
                },
              }),
            },
            {
              type: 'content_block_start',
              index: 0,
              content_block: {type: 'text', text: '', citations: null},
            },
            {
              type: 'content_block_delta',
              index: 0,
              delta: {type: 'text_delta', text: 'Second '},
            },
            {
              type: 'content_block_delta',
              index: 0,
              delta: {type: 'text_delta', text: 'streamed '},
            },
            {
              type: 'content_block_delta',
              index: 0,
              delta: {type: 'text_delta', text: 'answer.'},
            },
            {type: 'content_block_stop', index: 0},
            {
              type: 'message_delta',
              delta: {
                container: null,
                stop_details: null,
                stop_reason: 'end_turn',
                stop_sequence: null,
              },
              usage: {
                input_tokens: null,
                output_tokens: 22,
                cache_creation_input_tokens: null,
                cache_read_input_tokens: null,
                output_tokens_details: null,
                server_tool_use: null,
              },
            },
            {type: 'message_stop'},
          ]),
        );

      const agent = new LlmAgent({
        name: 'otelCachedAgent',
        model: new AnthropicLlm({model: 'claude-sonnet-5-5'}),
        instruction: 'Answer with telemetry enabled.',
      });
      const app = new App({
        name: 'otelCachedApp',
        rootAgent: agent,
        contextCacheConfig: {minTokens: 100, ttlSeconds: 3600},
      });
      const runner = new InMemoryRunner({app});
      const session = await runner.sessionService.createSession({
        appName: app.name,
        userId: 'otelUser',
      });

      const runConfig: RunConfig = {
        streamingMode: StreamingMode.SSE,
        telemetry: {captureMessageContent: 'SPAN_ONLY'},
      };

      for await (const _event of runner.runAsync({
        userId: 'otelUser',
        sessionId: session.id,
        newMessage: createUserContent('Turn 1 prompt'),
        runConfig,
      })) {
        // Drain turn 1.
      }

      for await (const _event of runner.runAsync({
        userId: 'otelUser',
        sessionId: session.id,
        newMessage: createUserContent('Turn 2 prompt'),
        runConfig,
      })) {
        // Drain turn 2.
      }

      await harness.tracerProvider.forceFlush();

      const generateSpans = harness.spanExporter
        .getFinishedSpans()
        .filter((span) => span.name.startsWith('generate_content'));
      expect(generateSpans).toHaveLength(2);

      const [turn1Span, turn2Span] = generateSpans;
      expect(turn1Span.attributes).toMatchObject({
        'gen_ai.usage.input_tokens': 1650,
        'gen_ai.usage.output_tokens': 18,
        'gen_ai.usage.cache_creation.input_tokens': 1500,
        'gen_ai.usage.cache_read.input_tokens': 0,
      });
      expect(turn2Span.attributes).toMatchObject({
        'gen_ai.usage.input_tokens': 1590,
        'gen_ai.usage.output_tokens': 22,
        'gen_ai.usage.cache_creation.input_tokens': 0,
        'gen_ai.usage.cache_read.input_tokens': 1500,
      });

      const rawTurn1Outputs = turn1Span.attributes['gen_ai.output.messages'];
      const rawTurn2Outputs = turn2Span.attributes['gen_ai.output.messages'];
      if (
        typeof rawTurn1Outputs !== 'string' ||
        typeof rawTurn2Outputs !== 'string'
      ) {
        throw new Error(
          'Expected gen_ai.output.messages span attributes to be JSON strings.',
        );
      }
      const turn1Outputs: unknown = JSON.parse(rawTurn1Outputs);
      const turn2Outputs: unknown = JSON.parse(rawTurn2Outputs);
      expect(turn1Outputs).toEqual([
        {
          role: 'assistant',
          parts: [{type: 'text', content: 'First streamed answer.'}],
          finish_reason: 'stop',
        },
      ]);
      expect(turn2Outputs).toEqual([
        {
          role: 'assistant',
          parts: [{type: 'text', content: 'Second streamed answer.'}],
          finish_reason: 'stop',
        },
      ]);
    } finally {
      await harness.shutdown();
    }
  });
});
