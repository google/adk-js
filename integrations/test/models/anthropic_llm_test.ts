/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import type {Anthropic} from '@anthropic-ai/sdk';
import {
  BaseLlm,
  Context,
  type ContextCacheConfig,
  createEvent,
  createSession,
  FunctionTool,
  InMemoryArtifactService,
  InvocationContext,
  LlmAgent,
  LLMRegistry,
  type LlmRequest,
  type LlmResponse,
  LOAD_ARTIFACTS,
  logger,
  PluginManager,
  ScopedArtifactService,
} from '@google/adk';
import {
  AnthropicLlm,
  type AnthropicLlmParams,
  Claude,
  isAnthropicLlm,
  isClaude,
  MAX_TOKEN,
} from '@google/adk-integrations';
import {
  type ContentUnion,
  FinishReason,
  FunctionCallingConfigMode,
  Type,
} from '@google/genai';
import {
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from 'vitest';
import {
  contentToMessageParam,
  TRUNCATED_TOOL_USE_ERROR_MESSAGE,
} from '../../src/models/anthropic_utils.js';

const {mockMessagesCreate, mockAnthropicVertexCtor, mockImportState} =
  vi.hoisted(() => {
    const createFn = vi.fn<
      (
        body: Anthropic.MessageCreateParams,
        options?: Anthropic.RequestOptions,
      ) => Promise<
        | Anthropic.Message
        | (AsyncIterable<Anthropic.RawMessageStreamEvent> & {
            controller?: {abort?: () => void};
          })
      >
    >();
    const importState = {shouldFailImport: false};
    const ctorFn = vi.fn(function (
      this: {options?: unknown; messages?: {create: typeof createFn}},
      options: unknown,
    ) {
      this.options = options;
      this.messages = {
        create: createFn,
      };
    });
    return {
      mockMessagesCreate: createFn,
      mockAnthropicVertexCtor: ctorFn,
      mockImportState: importState,
    };
  });

const {mockAnthropicCtor, mockAnthropicSdkState} = vi.hoisted(() => {
  const anthropicSdkState: {
    shouldFailImport: boolean;
    ctorError?: Error;
    credentials?: unknown;
    authStateFactory?: (client: {
      credentials?: unknown;
    }) => {resolution?: Promise<unknown> | null; error?: unknown} | undefined;
  } = {
    shouldFailImport: false,
  };
  const anthropicCtorFn = vi.fn(function (
    this: {
      options?: unknown;
      apiKey?: string | null;
      authToken?: string | null;
      credentials?: unknown;
      _authState?: {resolution?: Promise<unknown> | null; error?: unknown};
      messages?: {create: typeof mockMessagesCreate};
    },
    options: unknown,
  ) {
    if (anthropicSdkState.ctorError) {
      throw anthropicSdkState.ctorError;
    }
    this.options = options;
    this.apiKey = process.env['ANTHROPIC_API_KEY'] || null;
    this.authToken = process.env['ANTHROPIC_AUTH_TOKEN'] || null;
    this.credentials = anthropicSdkState.credentials ?? null;
    if (anthropicSdkState.authStateFactory) {
      this._authState = anthropicSdkState.authStateFactory(this);
    }
    this.messages = {
      create: mockMessagesCreate,
    };
  });
  return {
    mockAnthropicCtor: anthropicCtorFn,
    mockAnthropicSdkState: anthropicSdkState,
  };
});

function extractSentToolIds(): {useIds: string[]; resultIds: string[]} {
  const sentMessages = mockMessagesCreate.mock.calls[0]?.[0]?.messages ?? [];
  const useIds: string[] = [];
  const resultIds: string[] = [];
  for (const message of sentMessages) {
    if (!Array.isArray(message.content)) {
      continue;
    }
    for (const block of message.content) {
      if (block.type === 'tool_use') {
        useIds.push(block.id);
      } else if (block.type === 'tool_result') {
        resultIds.push(block.tool_use_id);
      }
    }
  }
  return {useIds, resultIds};
}

vi.mock('@anthropic-ai/sdk', () => ({
  get Anthropic() {
    if (mockAnthropicSdkState.shouldFailImport) {
      return undefined;
    }
    return mockAnthropicCtor;
  },
}));

vi.mock('@anthropic-ai/vertex-sdk', () => ({
  get AnthropicVertex() {
    if (mockImportState.shouldFailImport) {
      return undefined;
    }
    return mockAnthropicVertexCtor;
  },
}));

function createMockStream(
  events: Anthropic.RawMessageStreamEvent[],
  options: {
    controller?: {abort: () => void};
    onBeforeYield?: (
      event: Anthropic.RawMessageStreamEvent,
      index: number,
    ) => void;
    onAfterYield?: (
      event: Anthropic.RawMessageStreamEvent,
      index: number,
    ) => void;
  } = {},
): AsyncIterable<Anthropic.RawMessageStreamEvent> & {
  controller?: {abort: () => void};
} {
  return {
    ...(options.controller ? {controller: options.controller} : {}),
    async *[Symbol.asyncIterator]() {
      for (let i = 0; i < events.length; i++) {
        options.onBeforeYield?.(events[i], i);
        yield events[i];
        options.onAfterYield?.(events[i], i);
      }
    },
  };
}

function createMessageStartEvent(
  overrides: Partial<Anthropic.Message> = {},
): Anthropic.RawMessageStartEvent {
  return {
    type: 'message_start',
    message: createSampleAnthropicMessage({
      content: [],
      stop_reason: null,
      ...overrides,
    }),
  };
}

function createMessageDeltaEvent({
  stopReason = 'end_turn',
  outputTokens = 10,
  inputTokens = null,
  cacheReadInputTokens = null,
  cacheCreationInputTokens = null,
  thinkingTokens = null,
}: {
  stopReason?: Anthropic.StopReason | null;
  outputTokens?: number;
  inputTokens?: number | null;
  cacheReadInputTokens?: number | null;
  cacheCreationInputTokens?: number | null;
  thinkingTokens?: number | null;
} = {}): Anthropic.RawMessageDeltaEvent {
  return {
    type: 'message_delta',
    delta: {
      container: null,
      stop_details: null,
      stop_reason: stopReason,
      stop_sequence: null,
    },
    usage: {
      input_tokens: inputTokens,
      output_tokens: outputTokens,
      cache_creation_input_tokens: cacheCreationInputTokens,
      cache_read_input_tokens: cacheReadInputTokens,
      output_tokens_details:
        thinkingTokens === null ? null : {thinking_tokens: thinkingTokens},
      server_tool_use: null,
    },
  };
}

function createSampleAnthropicMessage(
  overrides: Partial<Anthropic.Message> = {},
): Anthropic.Message {
  return {
    id: 'msg_01',
    type: 'message',
    role: 'assistant',
    model: 'claude-sonnet-4-6@default',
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

describe('Claude model family matching', () => {
  beforeAll(() => {
    LLMRegistry.register(Claude);
  });

  const supportedModelNames = [
    'claude-3-5-haiku@20241022',
    'claude-3-5-sonnet-v2@20241022',
    'claude-3-5-sonnet@20240620',
    'claude-3-haiku@20240307',
    'claude-3-opus@20240229',
    'claude-3-sonnet@20240229',
    'claude-sonnet-4@20250514',
    'claude-opus-4@20250514',
    'claude-haiku-4-5',
    'claude-haiku-4-5@20251001',
    'claude-haiku-5-5@default',
    'claude-sonnet-4-6@default',
    'claude-opus-4-6@default',
    'claude-opus-4-7@default',
    'claude-opus-4-8@default',
    'claude-opus-5@default',
  ];

  it.each(supportedModelNames)(
    'resolves %s to Claude in LLMRegistry',
    (modelName) => {
      expect(LLMRegistry.resolve(modelName)).toBe(Claude);
    },
  );

  it('instantiates Claude via LLMRegistry.newLlm', () => {
    const llm = LLMRegistry.newLlm('claude-sonnet-4-6@default');
    expect(llm).toBeInstanceOf(Claude);
    expect(llm.model).toBe('claude-sonnet-4-6@default');
  });
});

describe('Claude', () => {
  beforeEach(() => {
    mockMessagesCreate.mockReset();
    mockAnthropicVertexCtor.mockClear();
    mockImportState.shouldFailImport = false;
    vi.stubEnv('GOOGLE_CLOUD_PROJECT', 'test-gcp-project');
    vi.stubEnv('GOOGLE_CLOUD_LOCATION', 'us-east5');
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('uses claude-sonnet-4-6@default and 8192 maxTokens when no options are specified', () => {
    const llm = new Claude();
    expect(llm.model).toBe('claude-sonnet-4-6@default');
    expect(llm.maxTokens).toBe(8192);
    expect(MAX_TOKEN).toBe(1024);
  });

  it('accepts a custom model identifier and custom maxTokens', () => {
    const llm = new Claude({
      model: 'claude-opus-4-7@default',
      maxTokens: 4096,
    });
    expect(llm.model).toBe('claude-opus-4-7@default');
    expect(llm.maxTokens).toBe(4096);
  });

  it('identifies Claude instances via isClaude', () => {
    const claude = new Claude();
    expect(isClaude(claude)).toBe(true);
    expect(isClaude({})).toBe(false);
    expect(isClaude(null)).toBe(false);
    expect(isClaude('claude-sonnet-4-6@default')).toBe(false);

    class OtherLlm extends BaseLlm {
      constructor() {
        super({model: 'other'});
      }
      override async *generateContentAsync(): AsyncGenerator<
        LlmResponse,
        void
      > {}
      override async connect(): Promise<never> {
        throw new Error('not supported');
      }
    }
    expect(isClaude(new OtherLlm())).toBe(false);
  });

  it('rejects connect() because live connections are not supported', async () => {
    const llm = new Claude();
    const request: LlmRequest = {
      contents: [],
      liveConnectConfig: {},
      toolsDict: {},
    };
    await expect(llm.connect(request)).rejects.toThrow(
      'Live connection is not supported for claude-sonnet-4-6@default.',
    );
  });

  it('builds the Vertex AI request across all config.tools entries and yields a single response', async () => {
    mockMessagesCreate.mockResolvedValue(createSampleAnthropicMessage());

    const llm = new Claude();
    const abortController = new AbortController();
    const request: LlmRequest = {
      contents: [
        {
          role: 'user',
          parts: [{text: 'What is the weather and time in Paris?'}],
        },
      ],
      config: {
        systemInstruction: 'You are a concise travel assistant.',
        tools: [
          {
            functionDeclarations: [
              {
                name: 'get_weather',
                description: 'Gets weather by city.',
                parameters: {
                  type: Type.OBJECT,
                  properties: {city: {type: Type.STRING}},
                  required: ['city'],
                },
              },
            ],
          },
          {
            functionDeclarations: [
              {
                name: 'get_time',
                description: 'Gets local time by city.',
                parametersJsonSchema: {
                  type: 'object',
                  properties: {city: {type: 'string'}},
                  required: ['city'],
                },
              },
            ],
          },
        ],
      },
      liveConnectConfig: {},
      toolsDict: {
        get_weather: new FunctionTool({
          name: 'get_weather',
          description: 'Gets weather by city.',
          execute: () => 'sunny',
        }),
        get_time: new FunctionTool({
          name: 'get_time',
          description: 'Gets local time by city.',
          execute: () => '12:00',
        }),
      },
    };

    const responses: LlmResponse[] = [];
    for await (const response of llm.generateContentAsync(
      request,
      false,
      abortController.signal,
    )) {
      responses.push(response);
    }

    expect(responses).toHaveLength(1);
    expect(responses[0]?.partial).toBeUndefined();
    expect(responses[0]).toEqual({
      content: {
        role: 'model',
        parts: [{text: 'Hello from Claude!'}],
      },
      finishReason: FinishReason.STOP,
      modelVersion: 'claude-sonnet-4-6@default',
      usageMetadata: {
        promptTokenCount: 15,
        candidatesTokenCount: 8,
        totalTokenCount: 23,
      },
    });

    expect(mockAnthropicVertexCtor).toHaveBeenCalledTimes(1);
    expect(mockAnthropicVertexCtor).toHaveBeenCalledWith({
      projectId: 'test-gcp-project',
      region: 'us-east5',
    });

    expect(mockMessagesCreate).toHaveBeenCalledTimes(1);
    expect(mockMessagesCreate).toHaveBeenCalledWith(
      {
        model: 'claude-sonnet-4-6@default',
        system: 'You are a concise travel assistant.',
        messages: [
          {
            role: 'user',
            content: [
              {type: 'text', text: 'What is the weather and time in Paris?'},
            ],
          },
        ],
        tools: [
          {
            name: 'get_weather',
            description: 'Gets weather by city.',
            input_schema: {
              type: 'object',
              properties: {city: {type: 'string'}},
              required: ['city'],
            },
          },
          {
            name: 'get_time',
            description: 'Gets local time by city.',
            input_schema: {
              type: 'object',
              properties: {city: {type: 'string'}},
              required: ['city'],
            },
          },
        ],
        tool_choice: {
          type: 'auto',
        },
        max_tokens: 8192,
      },
      {signal: abortController.signal},
    );
  });

  it('extracts system instruction text from a Content object and omits tool_choice when toolsDict is empty', async () => {
    mockMessagesCreate.mockResolvedValue(createSampleAnthropicMessage());

    const llm = new Claude({model: 'claude-haiku-4-5@20251001'});
    const request: LlmRequest = {
      contents: [{role: 'user', parts: [{text: 'Hello'}]}],
      config: {
        systemInstruction: {
          role: 'system',
          parts: [{text: 'First rule.'}, {text: 'Second rule.'}],
        },
      },
      liveConnectConfig: {},
      toolsDict: {},
    };

    const responses: LlmResponse[] = [];
    for await (const response of llm.generateContentAsync(request, false)) {
      responses.push(response);
    }

    expect(responses).toHaveLength(1);
    expect(mockMessagesCreate).toHaveBeenCalledWith(
      {
        model: 'claude-haiku-4-5@20251001',
        system: 'First rule.\nSecond rule.',
        messages: [{role: 'user', content: [{type: 'text', text: 'Hello'}]}],
        tools: undefined,
        tool_choice: undefined,
        max_tokens: 8192,
      },
      undefined,
    );
  });

  it('passes constructor maxTokens as max_tokens in the Anthropic request', async () => {
    mockMessagesCreate.mockResolvedValue(createSampleAnthropicMessage());

    const llm = new Claude({maxTokens: 4096});
    const request: LlmRequest = {
      contents: [{role: 'user', parts: [{text: 'Hello'}]}],
      liveConnectConfig: {},
      toolsDict: {},
    };

    for await (const _ of llm.generateContentAsync(request)) {
      // consume response
    }

    expect(mockMessagesCreate).toHaveBeenCalledWith(
      expect.objectContaining({
        max_tokens: 4096,
      }),
      undefined,
    );
  });

  it('overrides constructor maxTokens when llmRequest.config.maxOutputTokens is set', async () => {
    mockMessagesCreate.mockResolvedValue(createSampleAnthropicMessage());

    const llm = new Claude({maxTokens: 4096});
    const request: LlmRequest = {
      contents: [{role: 'user', parts: [{text: 'Hello'}]}],
      config: {
        maxOutputTokens: 2048,
      },
      liveConnectConfig: {},
      toolsDict: {},
    };

    for await (const _ of llm.generateContentAsync(request)) {
      // consume response
    }

    expect(mockMessagesCreate).toHaveBeenCalledWith(
      expect.objectContaining({
        max_tokens: 2048,
      }),
      undefined,
    );
  });

  it.each<[Anthropic.StopReason, FinishReason]>([
    ['end_turn', FinishReason.STOP],
    ['max_tokens', FinishReason.MAX_TOKENS],
    ['refusal', FinishReason.SAFETY],
  ])(
    'maps Anthropic stop_reason %s to FinishReason in non-streaming responses',
    async (stopReason, expectedFinishReason) => {
      mockMessagesCreate.mockResolvedValue(
        createSampleAnthropicMessage({stop_reason: stopReason}),
      );

      const llm = new Claude();
      const request: LlmRequest = {
        contents: [{role: 'user', parts: [{text: 'Hi'}]}],
        config: {systemInstruction: 'Test'},
        liveConnectConfig: {},
        toolsDict: {},
      };

      const responses: LlmResponse[] = [];
      for await (const response of llm.generateContentAsync(request, false)) {
        responses.push(response);
      }

      expect(responses).toHaveLength(1);
      expect(responses[0]?.finishReason).toBe(expectedFinishReason);
    },
  );

  it('sanitizes and pairs invalid or missing tool use IDs across messages in a single request', async () => {
    mockMessagesCreate.mockResolvedValue(createSampleAnthropicMessage());

    const llm = new Claude();
    const request: LlmRequest = {
      contents: [
        {
          role: 'user',
          parts: [{text: 'Check weather and time'}],
        },
        {
          role: 'model',
          parts: [
            {
              functionCall: {
                id: 'bad id 1',
                name: 'get_weather',
                args: {city: 'Paris'},
              },
            },
            {
              functionCall: {
                name: 'get_time',
                args: {city: 'Paris'},
              },
            },
          ],
        },
        {
          role: 'user',
          parts: [
            {
              functionResponse: {
                name: 'get_time',
                response: {result: '14:00'},
              },
            },
            {
              functionResponse: {
                id: 'bad id 1',
                name: 'get_weather',
                response: {result: 'Sunny'},
              },
            },
          ],
        },
      ],
      liveConnectConfig: {},
      toolsDict: {},
    };

    for await (const _ of llm.generateContentAsync(request)) {
      // consume first response
    }

    expect(mockMessagesCreate).toHaveBeenCalledWith(
      expect.objectContaining({
        messages: [
          {
            role: 'user',
            content: [{type: 'text', text: 'Check weather and time'}],
          },
          {
            role: 'assistant',
            content: [
              {
                type: 'tool_use',
                id: 'toolu_fallback_0',
                name: 'get_weather',
                input: {city: 'Paris'},
              },
              {
                type: 'tool_use',
                id: 'toolu_fallback_1',
                name: 'get_time',
                input: {city: 'Paris'},
              },
            ],
          },
          {
            role: 'user',
            content: [
              {
                type: 'tool_result',
                tool_use_id: 'toolu_fallback_1',
                content: '14:00',
                is_error: false,
              },
              {
                type: 'tool_result',
                tool_use_id: 'toolu_fallback_0',
                content: 'Sunny',
                is_error: false,
              },
            ],
          },
        ],
      }),
      undefined,
    );
  });

  it.each<
    [string, Array<string | undefined>, Array<string | undefined>, number]
  >([
    [
      'distinct invalid IDs pair uniquely',
      ['bad A!', 'bad B!'],
      ['bad A!', 'bad B!'],
      2,
    ],
    ['matching empty IDs pair', [''], [''], 1],
    ['multiple empty IDs pair distinctly', ['', ''], ['', ''], 2],
    [
      'multiple undefined IDs pair distinctly',
      [undefined, undefined],
      [undefined, undefined],
      2,
    ],
    ['undefined and empty IDs collapse', [undefined], [''], 1],
    ['repeated invalid IDs stay consistent', ['bad!'], ['bad!'], 1],
  ])(
    'pairs sanitized fallback tool IDs across call and response parts (%s)',
    async (_caseId, callIds, responseIds, expectedUnique) => {
      mockMessagesCreate.mockResolvedValue(createSampleAnthropicMessage());

      const llm = new Claude();
      const request: LlmRequest = {
        contents: [
          {role: 'user', parts: [{text: 'Hi'}]},
          {
            role: 'model',
            parts: callIds.map((id, i) => ({
              functionCall: {
                id,
                name: `tool_${i}`,
                args: {},
              },
            })),
          },
          {
            role: 'user',
            parts: responseIds.map((id, i) => ({
              functionResponse: {
                id,
                name: `tool_${i}`,
                response: {result: 'ok'},
              },
            })),
          },
        ],
        liveConnectConfig: {},
        toolsDict: {},
      };

      for await (const _ of llm.generateContentAsync(request)) {
        // consume response
      }

      const {useIds, resultIds} = extractSentToolIds();
      expect(new Set(useIds).size).toBe(expectedUnique);
      expect(new Set(useIds)).toEqual(new Set(resultIds));
      expect(useIds).toEqual(resultIds);
    },
  );

  it('assigns unique fallback tool IDs to empty IDs across multi-turn requests', async () => {
    mockMessagesCreate.mockResolvedValue(createSampleAnthropicMessage());

    const llm = new Claude();
    const request: LlmRequest = {
      contents: [
        {role: 'user', parts: [{text: 'Question 1'}]},
        {
          role: 'model',
          parts: [{functionCall: {id: '', name: 'execute_sql', args: {}}}],
        },
        {
          role: 'user',
          parts: [
            {
              functionResponse: {
                id: '',
                name: 'execute_sql',
                response: {result: 'ok'},
              },
            },
          ],
        },
        {role: 'user', parts: [{text: 'Question 2'}]},
        {
          role: 'model',
          parts: [{functionCall: {id: '', name: 'execute_sql', args: {}}}],
        },
        {
          role: 'user',
          parts: [
            {
              functionResponse: {
                id: '',
                name: 'execute_sql',
                response: {result: 'ok'},
              },
            },
          ],
        },
      ],
      liveConnectConfig: {},
      toolsDict: {},
    };

    for await (const _ of llm.generateContentAsync(request)) {
      // consume response
    }

    const {useIds, resultIds} = extractSentToolIds();
    expect(useIds).toEqual(['toolu_fallback_0', 'toolu_fallback_1']);
    expect(resultIds).toEqual(['toolu_fallback_0', 'toolu_fallback_1']);
    expect(new Set(useIds).size).toBe(2);
    expect(useIds).toEqual(resultIds);
  });

  it('removes a named tool response from the fallback queue so a subsequent unnamed response gets the remaining ID', async () => {
    mockMessagesCreate.mockResolvedValue(createSampleAnthropicMessage());

    const llm = new Claude();
    const request: LlmRequest = {
      contents: [
        {role: 'user', parts: [{text: 'Question 1'}]},
        {
          role: 'model',
          parts: [
            {functionCall: {id: '', name: 'fetch_schema', args: {}}},
            {functionCall: {id: '', name: 'execute_sql', args: {}}},
          ],
        },
        {
          role: 'user',
          parts: [
            {
              functionResponse: {
                id: '',
                name: 'fetch_schema',
                response: {result: 'ok'},
              },
            },
            {
              functionResponse: {
                id: '',
                name: '',
                response: {result: 'ok'},
              },
            },
          ],
        },
      ],
      liveConnectConfig: {},
      toolsDict: {},
    };

    for await (const _ of llm.generateContentAsync(request)) {
      // consume response
    }

    const {useIds, resultIds} = extractSentToolIds();
    expect(useIds).toEqual(['toolu_fallback_0', 'toolu_fallback_1']);
    expect(resultIds).toEqual(['toolu_fallback_0', 'toolu_fallback_1']);
    expect(new Set(useIds).size).toBe(2);
    expect(new Set(resultIds).size).toBe(2);
    expect(useIds).toEqual(resultIds);
  });

  it('removes an unnamed tool response from the named map so a subsequent named response gets the remaining ID', async () => {
    mockMessagesCreate.mockResolvedValue(createSampleAnthropicMessage());

    const llm = new Claude();
    const request: LlmRequest = {
      contents: [
        {role: 'user', parts: [{text: 'Question 1'}]},
        {
          role: 'model',
          parts: [
            {functionCall: {id: '', name: 'fetch_schema', args: {}}},
            {functionCall: {id: '', name: 'fetch_schema', args: {}}},
          ],
        },
        {
          role: 'user',
          parts: [
            {
              functionResponse: {
                id: '',
                name: '',
                response: {result: 'ok'},
              },
            },
            {
              functionResponse: {
                id: '',
                name: 'fetch_schema',
                response: {result: 'ok'},
              },
            },
          ],
        },
      ],
      liveConnectConfig: {},
      toolsDict: {},
    };

    for await (const _ of llm.generateContentAsync(request)) {
      // consume response
    }

    const {useIds, resultIds} = extractSentToolIds();
    expect(useIds).toEqual(['toolu_fallback_0', 'toolu_fallback_1']);
    expect(resultIds).toEqual(['toolu_fallback_0', 'toolu_fallback_1']);
    expect(new Set(useIds).size).toBe(2);
    expect(new Set(resultIds).size).toBe(2);
    expect(useIds).toEqual(resultIds);
  });

  it('caches the AnthropicVertex client across calls on the same Claude instance', async () => {
    mockMessagesCreate.mockResolvedValue(createSampleAnthropicMessage());

    const llm = new Claude();
    const request: LlmRequest = {
      contents: [{role: 'user', parts: [{text: 'First'}]}],
      liveConnectConfig: {},
      toolsDict: {},
    };

    for await (const _ of llm.generateContentAsync(request)) {
      // consume first call
    }
    for await (const _ of llm.generateContentAsync(request)) {
      // consume second call
    }

    expect(mockAnthropicVertexCtor).toHaveBeenCalledTimes(1);
    expect(mockMessagesCreate).toHaveBeenCalledTimes(2);
  });

  it('throws when GOOGLE_CLOUD_PROJECT or GOOGLE_CLOUD_LOCATION is missing', async () => {
    vi.stubEnv('GOOGLE_CLOUD_PROJECT', '');
    vi.stubEnv('GOOGLE_CLOUD_LOCATION', '');

    const llm = new Claude();
    const request: LlmRequest = {
      contents: [{role: 'user', parts: [{text: 'Hi'}]}],
      liveConnectConfig: {},
      toolsDict: {},
    };

    await expect(async () => {
      for await (const _ of llm.generateContentAsync(request)) {
        // should fail before yielding
      }
    }).rejects.toThrow(
      'GOOGLE_CLOUD_PROJECT and GOOGLE_CLOUD_LOCATION must be set for using Anthropic on Vertex.',
    );
  });

  it('retries client creation after a failed first call on the same instance', async () => {
    mockMessagesCreate.mockResolvedValue(createSampleAnthropicMessage());
    vi.stubEnv('GOOGLE_CLOUD_LOCATION', '');

    const llm = new Claude();
    const request: LlmRequest = {
      contents: [{role: 'user', parts: [{text: 'Hi'}]}],
      liveConnectConfig: {},
      toolsDict: {},
    };

    await expect(async () => {
      for await (const _ of llm.generateContentAsync(request)) {
        // should fail before yielding
      }
    }).rejects.toThrow(
      'GOOGLE_CLOUD_PROJECT and GOOGLE_CLOUD_LOCATION must be set for using Anthropic on Vertex.',
    );
    expect(mockAnthropicVertexCtor).not.toHaveBeenCalled();

    vi.stubEnv('GOOGLE_CLOUD_LOCATION', 'global');
    const responses: LlmResponse[] = [];
    for await (const response of llm.generateContentAsync(request)) {
      responses.push(response);
    }

    expect(responses).toHaveLength(1);
    expect(mockAnthropicVertexCtor).toHaveBeenCalledTimes(1);
    expect(mockAnthropicVertexCtor).toHaveBeenCalledWith({
      projectId: 'test-gcp-project',
      region: 'global',
    });
    expect(mockMessagesCreate).toHaveBeenCalledTimes(1);
  });

  it('throws an installation error when @anthropic-ai/vertex-sdk is unavailable', async () => {
    mockImportState.shouldFailImport = true;

    const llm = new Claude();
    const request: LlmRequest = {
      contents: [{role: 'user', parts: [{text: 'Hi'}]}],
      liveConnectConfig: {},
      toolsDict: {},
    };

    await expect(async () => {
      for await (const _ of llm.generateContentAsync(request)) {
        // should fail before yielding
      }
    }).rejects.toThrow(
      'Install it with: npm install @anthropic-ai/sdk @anthropic-ai/vertex-sdk',
    );
  });

  it('creates an AnthropicVertex client from GOOGLE_CLOUD_PROJECT and GOOGLE_CLOUD_LOCATION', async () => {
    mockMessagesCreate.mockResolvedValue(createSampleAnthropicMessage());
    vi.stubEnv('GOOGLE_CLOUD_PROJECT', 'env-project');
    vi.stubEnv('GOOGLE_CLOUD_LOCATION', 'env-location');

    const llm = new Claude({model: 'claude-sonnet-4-6@default'});
    const request: LlmRequest = {
      contents: [{role: 'user', parts: [{text: 'Hello'}]}],
      liveConnectConfig: {},
      toolsDict: {},
    };

    for await (const _ of llm.generateContentAsync(request)) {
      // consume response
    }

    expect(mockAnthropicVertexCtor).toHaveBeenCalledTimes(1);
    expect(mockAnthropicVertexCtor).toHaveBeenCalledWith({
      projectId: 'env-project',
      region: 'env-location',
    });
    expect(mockAnthropicCtor).not.toHaveBeenCalled();
  });

  it('exposes the supported Claude model regex pattern on supportedModels', () => {
    expect(Claude.supportedModels).toEqual([/claude-.*/]);
    expect(AnthropicLlm.supportedModels).toEqual([/claude-.*/]);
  });

  it('generates a non-streaming response from Claude for a text prompt', async () => {
    mockMessagesCreate.mockResolvedValue(
      createSampleAnthropicMessage({
        content: [
          {
            type: 'text',
            text: 'Hello, how can I help you?',
            citations: null,
          },
        ],
      }),
    );

    const llm = new Claude({model: 'claude-sonnet-4-6@default'});
    const request: LlmRequest = {
      model: 'claude-sonnet-4-6@default',
      contents: [{role: 'user', parts: [{text: 'Hello'}]}],
      config: {systemInstruction: 'You are a helpful assistant'},
      liveConnectConfig: {},
      toolsDict: {},
    };

    const responses: LlmResponse[] = [];
    for await (const response of llm.generateContentAsync(request, false)) {
      responses.push(response);
    }

    expect(responses).toHaveLength(1);
    expect(responses[0]?.content?.parts?.[0]?.text).toBe(
      'Hello, how can I help you?',
    );
  });

  it('explains the direct AnthropicLlm alternative when Vertex AI env vars are missing', async () => {
    vi.stubEnv('GOOGLE_CLOUD_PROJECT', '');
    vi.stubEnv('GOOGLE_CLOUD_LOCATION', '');

    const llm = new Claude({model: 'claude-sonnet-4-6@default'});
    const request: LlmRequest = {
      contents: [{role: 'user', parts: [{text: 'Hi'}]}],
      liveConnectConfig: {},
      toolsDict: {},
    };

    let thrownError: unknown;
    try {
      for await (const _ of llm.generateContentAsync(request)) {
        // should fail before yielding
      }
    } catch (err: unknown) {
      thrownError = err;
    }

    if (!(thrownError instanceof Error)) {
      throw new Error('Expected generateContentAsync to reject with an Error.');
    }
    expect(thrownError.message).toContain('GOOGLE_CLOUD_PROJECT');
    expect(thrownError.message).toContain('GOOGLE_CLOUD_LOCATION');
    expect(thrownError.message).toContain('Vertex');
    expect(thrownError.message).toContain('Anthropic API');
    expect(thrownError.message).toContain('ANTHROPIC_API_KEY');
    expect(thrownError.message).toContain('AnthropicLlm');
  });

  it('succeeds when @anthropic-ai/sdk fails to import because Claude only loads @anthropic-ai/vertex-sdk', async () => {
    mockAnthropicSdkState.shouldFailImport = true;
    mockMessagesCreate.mockResolvedValue(createSampleAnthropicMessage());

    const llm = new Claude();
    const request: LlmRequest = {
      contents: [{role: 'user', parts: [{text: 'Hello'}]}],
      liveConnectConfig: {},
      toolsDict: {},
    };

    const responses: LlmResponse[] = [];
    for await (const response of llm.generateContentAsync(request)) {
      responses.push(response);
    }

    expect(responses).toHaveLength(1);
    expect(mockAnthropicVertexCtor).toHaveBeenCalledTimes(1);
    expect(mockAnthropicCtor).not.toHaveBeenCalled();
  });

  it('streams text, thinking, tool calls, and usage on Claude (Vertex AI)', async () => {
    mockMessagesCreate.mockResolvedValue(
      createMockStream([
        createMessageStartEvent({
          model: 'claude-sonnet-4-6@default',
          usage: {
            input_tokens: 18,
            output_tokens: 0,
            cache_creation_input_tokens: 4,
            cache_read_input_tokens: 6,
            cache_creation: null,
            inference_geo: null,
            output_tokens_details: null,
            server_tool_use: null,
            service_tier: null,
            speed: null,
          },
        }),
        {
          type: 'content_block_start',
          index: 0,
          content_block: {type: 'thinking', thinking: '', signature: ''},
        },
        {
          type: 'content_block_delta',
          index: 0,
          delta: {type: 'thinking_delta', thinking: 'Checking weather.'},
        },
        {
          type: 'content_block_delta',
          index: 0,
          delta: {type: 'signature_delta', signature: 'sig_vertex_1'},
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
          delta: {type: 'text_delta', text: 'Checking '},
        },
        {
          type: 'content_block_delta',
          index: 1,
          delta: {type: 'text_delta', text: 'Paris.'},
        },
        {type: 'content_block_stop', index: 1},
        {
          type: 'content_block_start',
          index: 2,
          content_block: {
            type: 'tool_use',
            id: 'toolu_vertex_stream',
            name: 'getWeather',
            input: {},
            caller: {type: 'direct'},
          },
        },
        {
          type: 'content_block_delta',
          index: 2,
          delta: {type: 'input_json_delta', partial_json: '{"city": "Paris"}'},
        },
        {type: 'content_block_stop', index: 2},
        createMessageDeltaEvent({
          stopReason: 'tool_use',
          outputTokens: 17,
          thinkingTokens: 5,
        }),
        {type: 'message_stop'},
      ]),
    );

    const llm = new Claude({model: 'claude-sonnet-4-6@default'});
    const abortController = new AbortController();
    const request: LlmRequest = {
      contents: [{role: 'user', parts: [{text: 'Weather in Paris?'}]}],
      liveConnectConfig: {},
      toolsDict: {},
    };

    const responses: LlmResponse[] = [];
    for await (const response of llm.generateContentAsync(
      request,
      true,
      abortController.signal,
    )) {
      responses.push(response);
    }

    expect(mockMessagesCreate).toHaveBeenCalledWith(
      expect.objectContaining({
        model: 'claude-sonnet-4-6@default',
        stream: true,
      }),
      {signal: abortController.signal},
    );
    expect(responses).toHaveLength(6);
    expect(responses.slice(0, 5).every((r) => r.partial === true)).toBe(true);
    expect(
      responses.slice(0, 5).every((r) => r.finishReason === undefined),
    ).toBe(true);
    expect(responses[0]).toEqual({
      partial: true,
      content: {
        role: 'model',
        parts: [{text: 'Checking weather.', thought: true}],
      },
      modelVersion: 'claude-sonnet-4-6@default',
    });
    expect(responses[5]).toEqual({
      content: {
        role: 'model',
        parts: [
          {
            text: 'Checking weather.',
            thought: true,
            thoughtSignature: 'sig_vertex_1',
          },
          {text: 'Checking Paris.'},
          {
            functionCall: {
              id: 'toolu_vertex_stream',
              name: 'getWeather',
              args: {city: 'Paris'},
            },
          },
        ],
      },
      finishReason: FinishReason.STOP,
      modelVersion: 'claude-sonnet-4-6@default',
      cacheCreationTokenCount: 4,
      usageMetadata: {
        promptTokenCount: 28,
        candidatesTokenCount: 12,
        thoughtsTokenCount: 5,
        cachedContentTokenCount: 6,
        totalTokenCount: 45,
      },
      partial: false,
    });
  });
});

describe('AnthropicLlm', () => {
  beforeEach(() => {
    mockMessagesCreate.mockReset();
    mockAnthropicCtor.mockClear();
    mockAnthropicVertexCtor.mockClear();
    mockImportState.shouldFailImport = false;
    mockAnthropicSdkState.shouldFailImport = false;
    mockAnthropicSdkState.ctorError = undefined;
    mockAnthropicSdkState.credentials = undefined;
    mockAnthropicSdkState.authStateFactory = undefined;
    vi.stubEnv('ANTHROPIC_API_KEY', 'placeholder-not-a-real-key');
    vi.stubEnv('ANTHROPIC_AUTH_TOKEN', '');
    vi.stubEnv('GOOGLE_CLOUD_PROJECT', '');
    vi.stubEnv('GOOGLE_CLOUD_LOCATION', '');
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('uses claude-sonnet-5-5 and 8192 maxTokens when no options are specified', () => {
    const llm = new AnthropicLlm();
    expect(llm.model).toBe('claude-sonnet-5-5');
    expect(llm.maxTokens).toBe(8192);
  });

  it('accepts a custom model identifier and custom maxTokens', () => {
    const params: AnthropicLlmParams = {
      model: 'claude-opus-5-5',
      maxTokens: 4096,
    };
    const llm = new AnthropicLlm(params);
    expect(llm.model).toBe('claude-opus-5-5');
    expect(llm.maxTokens).toBe(4096);
  });

  it('distinguishes AnthropicLlm and Claude instances via isAnthropicLlm and isClaude', () => {
    const anthropicLlm = new AnthropicLlm();
    const claude = new Claude();

    expect(isAnthropicLlm(anthropicLlm)).toBe(true);
    expect(isClaude(anthropicLlm)).toBe(false);
    expect(isAnthropicLlm(claude)).toBe(true);
    expect(isClaude(claude)).toBe(true);
    expect(claude).toBeInstanceOf(AnthropicLlm);

    expect(isAnthropicLlm({})).toBe(false);
    expect(isAnthropicLlm(null)).toBe(false);
    expect(isAnthropicLlm('claude-sonnet-5-5')).toBe(false);

    class OtherLlm extends BaseLlm {
      constructor() {
        super({model: 'other'});
      }
      override async *generateContentAsync(): AsyncGenerator<
        LlmResponse,
        void
      > {}
      override async connect(): Promise<never> {
        throw new Error('not supported');
      }
    }
    expect(isAnthropicLlm(new OtherLlm())).toBe(false);
  });

  it('rejects connect() because live connections are not supported', async () => {
    const llm = new AnthropicLlm();
    const request: LlmRequest = {
      contents: [],
      liveConnectConfig: {},
      toolsDict: {},
    };
    await expect(llm.connect(request)).rejects.toThrow(
      'Live connection is not supported for claude-sonnet-5-5.',
    );
  });

  it('generates a non-streaming response via the direct Anthropic client', async () => {
    const sampleMessage = createSampleAnthropicMessage({
      model: 'claude-sonnet-5-5',
      content: [
        {
          type: 'text',
          text: 'Hello, how can I help you?',
          citations: null,
        },
      ],
    });
    mockMessagesCreate.mockResolvedValue(sampleMessage);
    const debugSpy = vi.spyOn(logger, 'debug').mockImplementation(() => {});

    const anthropicLlmInstance = new AnthropicLlm({
      model: 'claude-sonnet-5-5',
    });
    const abortController = new AbortController();
    const request: LlmRequest = {
      contents: [{role: 'user', parts: [{text: 'Hello'}]}],
      config: {systemInstruction: 'You are a helpful assistant'},
      liveConnectConfig: {},
      toolsDict: {},
    };

    const responses: LlmResponse[] = [];
    try {
      for await (const response of anthropicLlmInstance.generateContentAsync(
        request,
        false,
        abortController.signal,
      )) {
        responses.push(response);
      }

      expect(debugSpy).toHaveBeenCalledWith(
        'Claude response:',
        JSON.stringify(sampleMessage, null, 2),
      );
    } finally {
      debugSpy.mockRestore();
    }

    expect(responses).toHaveLength(1);
    expect(responses[0]).toEqual({
      content: {
        role: 'model',
        parts: [{text: 'Hello, how can I help you?'}],
      },
      finishReason: FinishReason.STOP,
      modelVersion: 'claude-sonnet-5-5',
      usageMetadata: {
        promptTokenCount: 15,
        candidatesTokenCount: 8,
        totalTokenCount: 23,
      },
    });
    expect(mockAnthropicCtor).toHaveBeenCalledTimes(1);
    expect(mockAnthropicCtor).toHaveBeenCalledWith();
    expect(mockAnthropicVertexCtor).not.toHaveBeenCalled();
    expect(mockMessagesCreate).toHaveBeenCalledWith(
      {
        model: 'claude-sonnet-5-5',
        system: 'You are a helpful assistant',
        messages: [{role: 'user', content: [{type: 'text', text: 'Hello'}]}],
        tools: undefined,
        tool_choice: undefined,
        max_tokens: 8192,
      },
      {signal: abortController.signal},
    );
  });

  it('collects function declarations across all config.tools entries', async () => {
    mockMessagesCreate.mockResolvedValue(
      createSampleAnthropicMessage({model: 'claude-sonnet-5-5'}),
    );

    const llm = new AnthropicLlm({model: 'claude-sonnet-5-5'});
    const request: LlmRequest = {
      contents: [{role: 'user', parts: [{text: 'Run both'}]}],
      config: {
        tools: [
          {
            functionDeclarations: [{name: 'first_tool'}],
          },
          {
            functionDeclarations: [{name: 'second_tool'}],
          },
        ],
      },
      liveConnectConfig: {},
      toolsDict: {
        first_tool: new FunctionTool({
          name: 'first_tool',
          description: 'First tool.',
          execute: () => 'ok',
        }),
        second_tool: new FunctionTool({
          name: 'second_tool',
          description: 'Second tool.',
          execute: () => 'ok',
        }),
      },
    };

    for await (const _ of llm.generateContentAsync(request, false)) {
      // consume response
    }

    const sentTools = mockMessagesCreate.mock.calls[0]?.[0]?.tools ?? [];
    expect(
      sentTools.map((tool) => ('name' in tool ? tool.name : undefined)),
    ).toEqual(['first_tool', 'second_tool']);
    expect(mockMessagesCreate.mock.calls[0]?.[0]?.tool_choice).toEqual({
      type: 'auto',
    });
  });

  it.each([undefined, FunctionCallingConfigMode.NONE])(
    'honors tool choice %s for streaming and non-streaming requests',
    async (mode) => {
      mockMessagesCreate
        .mockResolvedValueOnce(createSampleAnthropicMessage())
        .mockResolvedValueOnce(
          createMockStream([
            createMessageStartEvent({model: 'claude-sonnet-5-5'}),
            createMessageDeltaEvent({stopReason: 'end_turn', outputTokens: 0}),
            {type: 'message_stop'},
          ]),
        );
      const llm = new AnthropicLlm({model: 'claude-sonnet-5-5'});
      const request: LlmRequest = {
        contents: [{role: 'user', parts: [{text: 'Hello'}]}],
        config: {
          tools: [{functionDeclarations: [{name: 'lookup'}]}],
          toolConfig: {functionCallingConfig: {mode}},
        },
        liveConnectConfig: {},
        toolsDict: {},
      };

      for (const stream of [false, true]) {
        for await (const _ of llm.generateContentAsync(request, stream)) {
          // Consume both request paths.
        }
      }

      expect(mockMessagesCreate).toHaveBeenCalledTimes(2);
      for (const [body] of mockMessagesCreate.mock.calls) {
        expect(body.tools).toMatchObject([{name: 'lookup'}]);
        expect(body.tool_choice).toEqual({type: mode ? 'none' : 'auto'});
      }
    },
  );

  it('sets tool_choice to auto when config.tools has declarations even if toolsDict is empty', async () => {
    mockMessagesCreate.mockResolvedValue(
      createSampleAnthropicMessage({model: 'claude-sonnet-5-5'}),
    );

    const llm = new AnthropicLlm({model: 'claude-sonnet-5-5'});
    const request: LlmRequest = {
      contents: [{role: 'user', parts: [{text: 'Call a tool'}]}],
      config: {
        tools: [
          {
            functionDeclarations: [{name: 'declared_only_tool'}],
          },
        ],
      },
      liveConnectConfig: {},
      toolsDict: {},
    };

    for await (const _ of llm.generateContentAsync(request, false)) {
      // consume response
    }

    expect(mockMessagesCreate.mock.calls[0]?.[0]?.tool_choice).toEqual({
      type: 'auto',
    });
  });

  it('supports a multi-tool_use parallel tool call and tool_result round-trip', async () => {
    mockMessagesCreate
      .mockResolvedValueOnce(
        createSampleAnthropicMessage({
          model: 'claude-sonnet-5-5',
          stop_reason: 'tool_use',
          content: [
            {
              type: 'tool_use',
              id: 'toolu_parallel_1',
              name: 'get_weather',
              input: {city: 'Paris'},
              caller: {type: 'direct'},
            },
            {
              type: 'tool_use',
              id: 'toolu_parallel_2',
              name: 'get_time',
              input: {city: 'Paris'},
              caller: {type: 'direct'},
            },
          ],
        }),
      )
      .mockResolvedValueOnce(
        createSampleAnthropicMessage({
          model: 'claude-sonnet-5-5',
          stop_reason: 'end_turn',
          content: [
            {
              type: 'text',
              text: 'In Paris it is sunny and 14:00.',
              citations: null,
            },
          ],
        }),
      );

    const llm = new AnthropicLlm({model: 'claude-sonnet-5-5'});
    const firstTurnRequest: LlmRequest = {
      contents: [{role: 'user', parts: [{text: 'Weather and time in Paris?'}]}],
      config: {
        tools: [
          {
            functionDeclarations: [{name: 'get_weather'}, {name: 'get_time'}],
          },
        ],
      },
      liveConnectConfig: {},
      toolsDict: {},
    };

    const firstTurnResponses: LlmResponse[] = [];
    for await (const response of llm.generateContentAsync(firstTurnRequest)) {
      firstTurnResponses.push(response);
    }

    expect(firstTurnResponses).toHaveLength(1);
    expect(firstTurnResponses[0]?.content?.parts).toEqual([
      {
        functionCall: {
          id: 'toolu_parallel_1',
          name: 'get_weather',
          args: {city: 'Paris'},
        },
      },
      {
        functionCall: {
          id: 'toolu_parallel_2',
          name: 'get_time',
          args: {city: 'Paris'},
        },
      },
    ]);

    if (firstTurnResponses[0]?.content === undefined) {
      throw new Error('Expected first turn response to contain content.');
    }

    const secondTurnRequest: LlmRequest = {
      contents: [
        ...firstTurnRequest.contents,
        firstTurnResponses[0].content,
        {
          role: 'user',
          parts: [
            {
              functionResponse: {
                id: 'toolu_parallel_1',
                name: 'get_weather',
                response: {result: 'Sunny'},
              },
            },
            {
              functionResponse: {
                id: 'toolu_parallel_2',
                name: 'get_time',
                response: {result: '14:00'},
              },
            },
          ],
        },
      ],
      config: firstTurnRequest.config,
      liveConnectConfig: {},
      toolsDict: {},
    };

    const secondTurnResponses: LlmResponse[] = [];
    for await (const response of llm.generateContentAsync(secondTurnRequest)) {
      secondTurnResponses.push(response);
    }

    expect(secondTurnResponses).toHaveLength(1);
    expect(secondTurnResponses[0]?.content?.parts).toEqual([
      {text: 'In Paris it is sunny and 14:00.'},
    ]);
    expect(mockMessagesCreate.mock.calls[1]?.[0]?.messages).toEqual([
      {
        role: 'user',
        content: [{type: 'text', text: 'Weather and time in Paris?'}],
      },
      {
        role: 'assistant',
        content: [
          {
            type: 'tool_use',
            id: 'toolu_parallel_1',
            name: 'get_weather',
            input: {city: 'Paris'},
          },
          {
            type: 'tool_use',
            id: 'toolu_parallel_2',
            name: 'get_time',
            input: {city: 'Paris'},
          },
        ],
      },
      {
        role: 'user',
        content: [
          {
            type: 'tool_result',
            tool_use_id: 'toolu_parallel_1',
            content: 'Sunny',
            is_error: false,
          },
          {
            type: 'tool_result',
            tool_use_id: 'toolu_parallel_2',
            content: '14:00',
            is_error: false,
          },
        ],
      },
    ]);
  });

  it('forwards constructor maxTokens and allows llmRequest.config.maxOutputTokens to override it', async () => {
    mockMessagesCreate.mockResolvedValue(createSampleAnthropicMessage());

    const llm = new AnthropicLlm({maxTokens: 4096});
    const baseRequest: LlmRequest = {
      contents: [{role: 'user', parts: [{text: 'Hello'}]}],
      liveConnectConfig: {},
      toolsDict: {},
    };

    for await (const _ of llm.generateContentAsync(baseRequest)) {
      // consume first response
    }

    expect(mockMessagesCreate).toHaveBeenLastCalledWith(
      expect.objectContaining({max_tokens: 4096}),
      undefined,
    );

    for await (const _ of llm.generateContentAsync({
      ...baseRequest,
      config: {maxOutputTokens: 1024},
    })) {
      // consume second response
    }

    expect(mockMessagesCreate).toHaveBeenLastCalledWith(
      expect.objectContaining({max_tokens: 1024}),
      undefined,
    );
  });

  it('caches the Anthropic client across calls on the same AnthropicLlm instance', async () => {
    mockMessagesCreate.mockResolvedValue(createSampleAnthropicMessage());

    const llm = new AnthropicLlm();
    const request: LlmRequest = {
      contents: [{role: 'user', parts: [{text: 'First'}]}],
      liveConnectConfig: {},
      toolsDict: {},
    };

    for await (const _ of llm.generateContentAsync(request)) {
      // consume first call
    }
    for await (const _ of llm.generateContentAsync(request)) {
      // consume second call
    }

    expect(mockAnthropicCtor).toHaveBeenCalledTimes(1);
    expect(mockMessagesCreate).toHaveBeenCalledTimes(2);
  });

  it('retries client creation after a failed first call on the same AnthropicLlm instance', async () => {
    mockMessagesCreate.mockResolvedValue(createSampleAnthropicMessage());
    vi.stubEnv('ANTHROPIC_API_KEY', '');

    const llm = new AnthropicLlm();
    const request: LlmRequest = {
      contents: [{role: 'user', parts: [{text: 'Hi'}]}],
      liveConnectConfig: {},
      toolsDict: {},
    };

    await expect(async () => {
      for await (const _ of llm.generateContentAsync(request)) {
        // should fail before yielding
      }
    }).rejects.toThrow('ANTHROPIC_API_KEY');
    expect(mockAnthropicCtor).toHaveBeenCalledTimes(1);

    vi.stubEnv('ANTHROPIC_API_KEY', 'placeholder-not-a-real-key');
    const responses: LlmResponse[] = [];
    for await (const response of llm.generateContentAsync(request)) {
      responses.push(response);
    }

    expect(responses).toHaveLength(1);
    expect(mockAnthropicCtor).toHaveBeenCalledTimes(2);
    expect(mockMessagesCreate).toHaveBeenCalledTimes(1);
  });

  it('throws a credential error when the SDK resolves no credential', async () => {
    vi.stubEnv('ANTHROPIC_API_KEY', '');
    vi.stubEnv('ANTHROPIC_AUTH_TOKEN', '');

    const llm = new AnthropicLlm({model: 'claude-sonnet-5-5'});
    const request: LlmRequest = {
      contents: [{role: 'user', parts: [{text: 'Hi'}]}],
      liveConnectConfig: {},
      toolsDict: {},
    };

    let thrownError: unknown;
    try {
      for await (const _ of llm.generateContentAsync(request)) {
        // should fail before yielding
      }
    } catch (err: unknown) {
      thrownError = err;
    }

    if (!(thrownError instanceof Error)) {
      throw new Error('Expected generateContentAsync to reject with an Error.');
    }
    expect(thrownError.message).toContain('ANTHROPIC_API_KEY');
    expect(thrownError.message).toContain('export ANTHROPIC_API_KEY=');
    expect(thrownError.message).toContain('Claude');
    expect(thrownError.message).toContain('Vertex AI');

    mockAnthropicSdkState.authStateFactory = () => ({
      resolution: Promise.resolve(),
      error: null,
    });
    await expect(async () => {
      for await (const _ of llm.generateContentAsync(request)) {
        // should fail before yielding
      }
    }).rejects.toThrow('ANTHROPIC_API_KEY');
  });

  it('creates an Anthropic client from ANTHROPIC_API_KEY', async () => {
    mockMessagesCreate.mockResolvedValue(createSampleAnthropicMessage());
    vi.stubEnv('ANTHROPIC_API_KEY', 'placeholder-not-a-real-key');
    vi.stubEnv('ANTHROPIC_AUTH_TOKEN', '');

    const llm = new AnthropicLlm({model: 'claude-sonnet-5-5'});
    const request: LlmRequest = {
      contents: [{role: 'user', parts: [{text: 'Hi'}]}],
      liveConnectConfig: {},
      toolsDict: {},
    };

    const responses: LlmResponse[] = [];
    for await (const response of llm.generateContentAsync(request)) {
      responses.push(response);
    }

    expect(responses).toHaveLength(1);
    expect(mockAnthropicCtor).toHaveBeenCalledTimes(1);
    expect(mockAnthropicCtor.mock.instances[0]?.apiKey).toBe(
      'placeholder-not-a-real-key',
    );
  });

  it('creates an Anthropic client from ANTHROPIC_AUTH_TOKEN', async () => {
    mockMessagesCreate.mockResolvedValue(createSampleAnthropicMessage());
    vi.stubEnv('ANTHROPIC_API_KEY', '');
    vi.stubEnv('ANTHROPIC_AUTH_TOKEN', 'placeholder-not-a-real-token');

    const llm = new AnthropicLlm({model: 'claude-sonnet-5-5'});
    const request: LlmRequest = {
      contents: [{role: 'user', parts: [{text: 'Hi'}]}],
      liveConnectConfig: {},
      toolsDict: {},
    };

    const responses: LlmResponse[] = [];
    for await (const response of llm.generateContentAsync(request)) {
      responses.push(response);
    }

    expect(responses).toHaveLength(1);
    expect(mockAnthropicCtor).toHaveBeenCalledTimes(1);
    expect(mockAnthropicCtor.mock.instances[0]?.authToken).toBe(
      'placeholder-not-a-real-token',
    );
  });

  it('creates an Anthropic client from an SDK credential provider', async () => {
    mockMessagesCreate.mockResolvedValue(createSampleAnthropicMessage());
    vi.stubEnv('ANTHROPIC_API_KEY', '');
    vi.stubEnv('ANTHROPIC_AUTH_TOKEN', '');
    const provider = {getAccessToken: vi.fn()};
    mockAnthropicSdkState.credentials = provider;

    const llm = new AnthropicLlm({model: 'claude-sonnet-5-5'});
    const request: LlmRequest = {
      contents: [{role: 'user', parts: [{text: 'Hi'}]}],
      liveConnectConfig: {},
      toolsDict: {},
    };

    const responses: LlmResponse[] = [];
    for await (const response of llm.generateContentAsync(request)) {
      responses.push(response);
    }

    expect(responses).toHaveLength(1);
    const createdClient = mockAnthropicCtor.mock.instances[0];
    expect(createdClient?.apiKey).toBeNull();
    expect(createdClient?.authToken).toBeNull();
    expect(createdClient?.credentials).toBe(provider);
  });

  it('accepts credentials resolved by the SDK without environment variables', async () => {
    mockMessagesCreate.mockResolvedValue(createSampleAnthropicMessage());
    vi.stubEnv('ANTHROPIC_API_KEY', '');
    vi.stubEnv('ANTHROPIC_AUTH_TOKEN', '');
    const resolvedCredentials = {getAccessToken: vi.fn()};
    mockAnthropicSdkState.credentials = resolvedCredentials;

    const llm = new AnthropicLlm({model: 'claude-sonnet-5-5'});
    const request: LlmRequest = {
      contents: [{role: 'user', parts: [{text: 'Hi'}]}],
      liveConnectConfig: {},
      toolsDict: {},
    };

    const responses: LlmResponse[] = [];
    for await (const response of llm.generateContentAsync(request)) {
      responses.push(response);
    }

    expect(responses).toHaveLength(1);
    expect(mockAnthropicCtor).toHaveBeenCalledTimes(1);
    const createdClient = mockAnthropicCtor.mock.instances[0];
    expect(createdClient?.apiKey).toBeNull();
    expect(createdClient?.authToken).toBeNull();
    expect(createdClient?.credentials).toBe(resolvedCredentials);
  });

  it('awaits async SDK credential resolution when generating a response', async () => {
    mockMessagesCreate.mockResolvedValue(createSampleAnthropicMessage());
    vi.stubEnv('ANTHROPIC_API_KEY', '');
    vi.stubEnv('ANTHROPIC_AUTH_TOKEN', '');
    const provider = vi.fn();
    mockAnthropicSdkState.authStateFactory = (client) => ({
      resolution: Promise.resolve().then(() => {
        client.credentials = provider;
      }),
      error: null,
    });

    const llm = new AnthropicLlm({model: 'claude-sonnet-5-5'});
    const request: LlmRequest = {
      contents: [{role: 'user', parts: [{text: 'Hi'}]}],
      liveConnectConfig: {},
      toolsDict: {},
    };

    const responses: LlmResponse[] = [];
    for await (const response of llm.generateContentAsync(request)) {
      responses.push(response);
    }

    expect(responses).toHaveLength(1);
    expect(mockAnthropicCtor.mock.instances[0]?.credentials).toBe(provider);
  });

  it('propagates Anthropic constructor errors directly without masking them', async () => {
    const browserError = new Error(
      "It looks like you're running in a browser-like environment.\n\n" +
        'This is disabled by default, as it risks exposing your secret API credentials to attackers.\n' +
        'you can set the `dangerouslyAllowBrowser` option to `true`.',
    );
    mockAnthropicSdkState.ctorError = browserError;

    const llm = new AnthropicLlm({model: 'claude-sonnet-5-5'});
    const request: LlmRequest = {
      contents: [{role: 'user', parts: [{text: 'Hi'}]}],
      liveConnectConfig: {},
      toolsDict: {},
    };

    await expect(async () => {
      for await (const _ of llm.generateContentAsync(request)) {
        // should fail before yielding
      }
    }).rejects.toBe(browserError);

    const conflictingOptionsError = new TypeError(
      'Pass at most one of apiKey, authToken, credentials, or none',
    );
    mockAnthropicSdkState.ctorError = conflictingOptionsError;

    await expect(async () => {
      for await (const _ of llm.generateContentAsync(request)) {
        // should fail before yielding
      }
    }).rejects.toBe(conflictingOptionsError);
  });

  it('throws an installation error when @anthropic-ai/sdk is unavailable', async () => {
    mockAnthropicSdkState.shouldFailImport = true;

    const llm = new AnthropicLlm();
    const request: LlmRequest = {
      contents: [{role: 'user', parts: [{text: 'Hi'}]}],
      liveConnectConfig: {},
      toolsDict: {},
    };

    await expect(async () => {
      for await (const _ of llm.generateContentAsync(request)) {
        // should fail before yielding
      }
    }).rejects.toThrow('Install it with: npm install @anthropic-ai/sdk');
  });

  it('succeeds when @anthropic-ai/vertex-sdk fails to import because AnthropicLlm only loads @anthropic-ai/sdk', async () => {
    mockImportState.shouldFailImport = true;
    mockMessagesCreate.mockResolvedValue(createSampleAnthropicMessage());

    const llm = new AnthropicLlm();
    const request: LlmRequest = {
      contents: [{role: 'user', parts: [{text: 'Hello'}]}],
      liveConnectConfig: {},
      toolsDict: {},
    };

    const responses: LlmResponse[] = [];
    for await (const response of llm.generateContentAsync(request)) {
      responses.push(response);
    }

    expect(responses).toHaveLength(1);
    expect(mockAnthropicCtor).toHaveBeenCalledTimes(1);
    expect(mockAnthropicVertexCtor).not.toHaveBeenCalled();
  });

  it('passes the thinking parameter in non-streaming requests', async () => {
    mockMessagesCreate.mockResolvedValue(createSampleAnthropicMessage());

    const llm = new AnthropicLlm({model: 'claude-sonnet-4-6'});
    const request: LlmRequest = {
      contents: [{role: 'user', parts: [{text: 'Think carefully'}]}],
      config: {
        thinkingConfig: {
          thinkingBudget: 8000,
        },
      },
      liveConnectConfig: {},
      toolsDict: {},
    };

    const responses: LlmResponse[] = [];
    for await (const response of llm.generateContentAsync(request)) {
      responses.push(response);
    }

    expect(responses).toHaveLength(1);
    expect(mockMessagesCreate).toHaveBeenCalledWith(
      expect.objectContaining({
        thinking: {
          type: 'enabled',
          budget_tokens: 8000,
        },
      }),
      undefined,
    );
  });

  it('omits the thinking parameter when thinkingConfig is unset', async () => {
    mockMessagesCreate.mockResolvedValue(createSampleAnthropicMessage());

    const llm = new AnthropicLlm({model: 'claude-sonnet-4-6'});
    const request: LlmRequest = {
      contents: [{role: 'user', parts: [{text: 'Hello'}]}],
      config: {},
      liveConnectConfig: {},
      toolsDict: {},
    };

    for await (const _ of llm.generateContentAsync(request)) {
      // consume generator
    }

    expect(mockMessagesCreate).toHaveBeenCalledTimes(1);
    const callPayload = mockMessagesCreate.mock.calls[0]?.[0];
    expect(callPayload).toBeDefined();
    expect(callPayload !== undefined && 'thinking' in callPayload).toBe(false);
  });

  it('omits a turn containing only dropped parts instead of sending an empty message', async () => {
    mockMessagesCreate.mockResolvedValue(createSampleAnthropicMessage());

    const llm = new AnthropicLlm({model: 'claude-sonnet-4-6'});
    const request: LlmRequest = {
      contents: [
        {role: 'user', parts: [{text: 'Question'}]},
        {role: 'model', parts: [{thoughtSignature: 'foreign_sig'}]},
      ],
      liveConnectConfig: {},
      toolsDict: {},
    };

    const responses: LlmResponse[] = [];
    for await (const response of llm.generateContentAsync(request)) {
      responses.push(response);
    }

    expect(responses).toHaveLength(1);
    expect(mockMessagesCreate).toHaveBeenCalledWith(
      expect.objectContaining({
        messages: [
          {
            role: 'user',
            content: [{type: 'text', text: 'Question'}],
          },
        ],
      }),
      undefined,
    );
  });

  it('retains a user turn with a lone empty text part using a placeholder block', async () => {
    mockMessagesCreate.mockResolvedValue(createSampleAnthropicMessage());

    const llm = new AnthropicLlm({model: 'claude-sonnet-4-6'});
    const request: LlmRequest = {
      contents: [
        {role: 'user', parts: [{text: 'run it'}]},
        {role: 'model', parts: [{text: 'running'}]},
        {role: 'user', parts: [{text: ''}]},
      ],
      liveConnectConfig: {},
      toolsDict: {},
    };

    const responses: LlmResponse[] = [];
    for await (const response of llm.generateContentAsync(request)) {
      responses.push(response);
    }

    expect(responses).toHaveLength(1);
    expect(mockMessagesCreate).toHaveBeenCalledWith(
      expect.objectContaining({
        messages: [
          {
            role: 'user',
            content: [{type: 'text', text: 'run it'}],
          },
          {
            role: 'assistant',
            content: [{type: 'text', text: 'running'}],
          },
          {
            role: 'user',
            content: [{type: 'text', text: '.'}],
          },
        ],
      }),
      undefined,
    );
  });

  it('converts thought parts with text and drops bare thought signatures in history', async () => {
    mockMessagesCreate.mockResolvedValue(createSampleAnthropicMessage());

    const llm = new AnthropicLlm({model: 'claude-sonnet-4-6'});
    const request: LlmRequest = {
      contents: [
        {role: 'user', parts: [{text: 'First question'}]},
        {
          role: 'model',
          parts: [
            {
              thought: true,
              text: 'Earlier reasoning',
              thoughtSignature: 'sig_1',
            },
            {thoughtSignature: 'sig_2'},
            {text: 'First answer', thoughtSignature: 'sig_3'},
          ],
        },
        {role: 'user', parts: [{text: 'Follow-up question'}]},
      ],
      liveConnectConfig: {},
      toolsDict: {},
    };

    const responses: LlmResponse[] = [];
    for await (const response of llm.generateContentAsync(request)) {
      responses.push(response);
    }

    expect(responses).toHaveLength(1);
    expect(mockMessagesCreate).toHaveBeenCalledWith(
      expect.objectContaining({
        messages: [
          {
            role: 'user',
            content: [{type: 'text', text: 'First question'}],
          },
          {
            role: 'assistant',
            content: [
              {
                type: 'thinking',
                thinking: 'Earlier reasoning',
                signature: 'sig_1',
              },
              {type: 'text', text: 'First answer'},
            ],
          },
          {
            role: 'user',
            content: [{type: 'text', text: 'Follow-up question'}],
          },
        ],
      }),
      undefined,
    );
  });

  describe('streaming', () => {
    it('passes stream: true with abortSignal when streaming and omits stream when non-streaming', async () => {
      mockMessagesCreate
        .mockResolvedValueOnce(createSampleAnthropicMessage())
        .mockResolvedValueOnce(
          createMockStream([
            createMessageStartEvent({model: 'claude-sonnet-5-5'}),
            {
              type: 'content_block_start',
              index: 0,
              content_block: {type: 'text', text: '', citations: null},
            },
            {
              type: 'content_block_delta',
              index: 0,
              delta: {type: 'text_delta', text: 'Hi'},
            },
            {type: 'content_block_stop', index: 0},
            createMessageDeltaEvent({stopReason: 'end_turn', outputTokens: 2}),
            {type: 'message_stop'},
          ]),
        );

      const llm = new AnthropicLlm({model: 'claude-sonnet-5-5'});
      const abortController = new AbortController();
      const request: LlmRequest = {
        contents: [{role: 'user', parts: [{text: 'Hello'}]}],
        liveConnectConfig: {},
        toolsDict: {},
      };

      for await (const _ of llm.generateContentAsync(
        request,
        false,
        abortController.signal,
      )) {
        // consume non-streaming
      }
      const nonStreamBody = mockMessagesCreate.mock.calls[0]?.[0];
      expect(nonStreamBody).toBeDefined();
      expect(nonStreamBody !== undefined && 'stream' in nonStreamBody).toBe(
        false,
      );
      expect(mockMessagesCreate.mock.calls[0]?.[1]).toEqual({
        signal: abortController.signal,
      });

      for await (const _ of llm.generateContentAsync(
        request,
        true,
        abortController.signal,
      )) {
        // consume streaming
      }
      expect(mockMessagesCreate.mock.calls[1]?.[0]).toMatchObject({
        stream: true,
      });
      expect(mockMessagesCreate.mock.calls[1]?.[1]).toEqual({
        signal: abortController.signal,
      });
    });

    it('buffers leading text whitespace until visible text arrives, streams subsequent whitespace verbatim without finishReason, and omits whitespace-only blocks', async () => {
      mockMessagesCreate.mockResolvedValue(
        createMockStream([
          createMessageStartEvent({
            model: 'claude-sonnet-5-5',
            usage: {
              input_tokens: 10,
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
          {
            type: 'content_block_start',
            index: 0,
            content_block: {type: 'text', text: ' ', citations: null},
          },
          {
            type: 'content_block_delta',
            index: 0,
            delta: {type: 'text_delta', text: '\n'},
          },
          {
            type: 'content_block_delta',
            index: 0,
            delta: {type: 'text_delta', text: 'Hello '},
          },
          {
            type: 'content_block_delta',
            index: 0,
            delta: {type: 'text_delta', text: ''},
          },
          {
            type: 'content_block_delta',
            index: 0,
            delta: {type: 'text_delta', text: '   '},
          },
          {
            type: 'content_block_delta',
            index: 0,
            delta: {type: 'text_delta', text: 'world!'},
          },
          {type: 'content_block_stop', index: 0},
          {
            type: 'content_block_start',
            index: 1,
            content_block: {type: 'text', text: '   \n', citations: null},
          },
          {type: 'content_block_stop', index: 1},
          {
            type: 'content_block_start',
            index: 2,
            content_block: {type: 'text', text: 'Done.', citations: null},
          },
          {type: 'content_block_stop', index: 2},
          createMessageDeltaEvent({stopReason: 'end_turn', outputTokens: 5}),
          {type: 'message_stop'},
        ]),
      );

      const llm = new AnthropicLlm({model: 'claude-sonnet-5-5'});
      const responses: LlmResponse[] = [];
      for await (const response of llm.generateContentAsync(
        {
          contents: [{role: 'user', parts: [{text: 'Hi'}]}],
          liveConnectConfig: {},
          toolsDict: {},
        },
        true,
      )) {
        responses.push(response);
      }

      // Block 0 flushes buffered leading whitespace with 'Hello ', then '   ',
      // then 'world!'; whitespace-only block 1 emits nothing; visible block 2
      // emits 'Done.'; followed by 1 final partial: false response.
      expect(responses).toHaveLength(5);
      expect(responses.slice(0, 4)).toEqual([
        {
          partial: true,
          content: {role: 'model', parts: [{text: ' \nHello '}]},
          modelVersion: 'claude-sonnet-5-5',
        },
        {
          partial: true,
          content: {role: 'model', parts: [{text: '   '}]},
          modelVersion: 'claude-sonnet-5-5',
        },
        {
          partial: true,
          content: {role: 'model', parts: [{text: 'world!'}]},
          modelVersion: 'claude-sonnet-5-5',
        },
        {
          partial: true,
          content: {role: 'model', parts: [{text: 'Done.'}]},
          modelVersion: 'claude-sonnet-5-5',
        },
      ]);
      expect(responses.slice(0, 4).every((r) => !('finishReason' in r))).toBe(
        true,
      );

      // Final response skips whitespace-only whole block 1 while keeping blocks 0 and 2
      expect(responses[4]).toEqual({
        content: {
          role: 'model',
          parts: [{text: ' \nHello    world!'}, {text: 'Done.'}],
        },
        finishReason: FinishReason.STOP,
        modelVersion: 'claude-sonnet-5-5',
        usageMetadata: {
          promptTokenCount: 10,
          candidatesTokenCount: 5,
          totalTokenCount: 15,
        },
        partial: false,
      });
    });

    it('emits no partial responses for a whitespace-only end_turn stream', async () => {
      mockMessagesCreate.mockResolvedValue(
        createMockStream([
          createMessageStartEvent({model: 'claude-sonnet-5-5'}),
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
          {
            type: 'content_block_delta',
            index: 0,
            delta: {type: 'text_delta', text: '\n\t'},
          },
          {type: 'content_block_stop', index: 0},
          createMessageDeltaEvent({stopReason: 'end_turn', outputTokens: 1}),
          {type: 'message_stop'},
        ]),
      );

      const llm = new AnthropicLlm({model: 'claude-sonnet-5-5'});
      const responses: LlmResponse[] = [];
      for await (const response of llm.generateContentAsync(
        {
          contents: [{role: 'user', parts: [{text: 'Hi'}]}],
          liveConnectConfig: {},
          toolsDict: {},
        },
        true,
      )) {
        responses.push(response);
      }

      expect(responses).toHaveLength(1);
      expect(responses[0]).toEqual({
        finishReason: FinishReason.STOP,
        modelVersion: 'claude-sonnet-5-5',
        usageMetadata: {
          promptTokenCount: 15,
          candidatesTokenCount: 1,
          totalTokenCount: 16,
        },
        partial: false,
      });
      expect(responses[0]?.content).toBeUndefined();
    });

    it.each<[string[]]>([[['Step 1: ', 'analyze.']], [[]]])(
      'streams extended thinking without signature partials and attaches thoughtSignature on final (%j)',
      async (thinkingChunks) => {
        const events: Anthropic.RawMessageStreamEvent[] = [
          createMessageStartEvent({
            model: 'claude-sonnet-5-5',
            usage: {
              input_tokens: 15,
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
          {
            type: 'content_block_start',
            index: 0,
            content_block: {type: 'thinking', thinking: '', signature: ''},
          },
          ...thinkingChunks.map(
            (chunk): Anthropic.RawContentBlockDeltaEvent => ({
              type: 'content_block_delta',
              index: 0,
              delta: {type: 'thinking_delta', thinking: chunk},
            }),
          ),
          {
            type: 'content_block_delta',
            index: 0,
            delta: {type: 'signature_delta', signature: 'sig_stream_123'},
          },
          {type: 'content_block_stop', index: 0},
          {
            type: 'content_block_start',
            index: 1,
            content_block: {
              type: 'redacted_thinking',
              data: 'encrypted_blob',
            },
          },
          {type: 'content_block_stop', index: 1},
          {
            type: 'content_block_start',
            index: 2,
            content_block: {type: 'text', text: '', citations: null},
          },
          {
            type: 'content_block_delta',
            index: 2,
            delta: {type: 'text_delta', text: 'Done.'},
          },
          {type: 'content_block_stop', index: 2},
          createMessageDeltaEvent({
            stopReason: 'end_turn',
            outputTokens: 30,
            thinkingTokens: 20,
          }),
          {type: 'message_stop'},
        ];
        mockMessagesCreate.mockResolvedValue(createMockStream(events));

        const llm = new AnthropicLlm({model: 'claude-sonnet-5-5'});
        const responses: LlmResponse[] = [];
        for await (const response of llm.generateContentAsync(
          {
            contents: [{role: 'user', parts: [{text: 'Think'}]}],
            config: {thinkingConfig: {thinkingBudget: 4096}},
            liveConnectConfig: {},
            toolsDict: {},
          },
          true,
        )) {
          responses.push(response);
        }

        const expectedPartialsCount = thinkingChunks.length + 1;
        expect(responses).toHaveLength(expectedPartialsCount + 1);
        for (let i = 0; i < thinkingChunks.length; i++) {
          expect(responses[i]).toEqual({
            partial: true,
            content: {
              role: 'model',
              parts: [{text: thinkingChunks[i], thought: true}],
            },
            modelVersion: 'claude-sonnet-5-5',
          });
        }
        expect(responses[thinkingChunks.length]).toEqual({
          partial: true,
          content: {role: 'model', parts: [{text: 'Done.'}]},
          modelVersion: 'claude-sonnet-5-5',
        });

        const final = responses.at(-1);
        expect(final).toEqual({
          partial: false,
          finishReason: FinishReason.STOP,
          modelVersion: 'claude-sonnet-5-5',
          usageMetadata: {
            promptTokenCount: 15,
            candidatesTokenCount: 10,
            thoughtsTokenCount: 20,
            totalTokenCount: 45,
          },
          content: {
            role: 'model',
            parts: [
              {
                text: thinkingChunks.join(''),
                thought: true,
                thoughtSignature: 'sig_stream_123',
              },
              {
                thought: true,
                thoughtSignature: 'encrypted_blob',
              },
              {text: 'Done.'},
            ],
          },
        });

        expect(
          final?.content !== undefined
            ? contentToMessageParam(final.content)
            : undefined,
        ).toEqual({
          role: 'assistant',
          content: [
            {
              type: 'thinking',
              thinking: thinkingChunks.join(''),
              signature: 'sig_stream_123',
            },
            {
              type: 'redacted_thinking',
              data: 'encrypted_blob',
            },
            {type: 'text', text: 'Done.'},
          ],
        });
      },
    );

    it('does not yield empty partial thought chunks for empty thinking_delta events', async () => {
      mockMessagesCreate.mockResolvedValue(
        createMockStream([
          createMessageStartEvent({model: 'claude-sonnet-5-5'}),
          {
            type: 'content_block_start',
            index: 0,
            content_block: {type: 'thinking', thinking: '', signature: ''},
          },
          {
            type: 'content_block_delta',
            index: 0,
            delta: {type: 'thinking_delta', thinking: ''},
          },
          {
            type: 'content_block_delta',
            index: 0,
            delta: {type: 'signature_delta', signature: 'sig_empty_delta'},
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
            delta: {type: 'text_delta', text: 'Done.'},
          },
          {type: 'content_block_stop', index: 1},
          createMessageDeltaEvent({stopReason: 'end_turn', outputTokens: 3}),
          {type: 'message_stop'},
        ]),
      );

      const llm = new AnthropicLlm({model: 'claude-sonnet-5-5'});
      const responses: LlmResponse[] = [];
      for await (const response of llm.generateContentAsync(
        {
          contents: [{role: 'user', parts: [{text: 'Hi'}]}],
          liveConnectConfig: {},
          toolsDict: {},
        },
        true,
      )) {
        responses.push(response);
      }

      expect(responses).toHaveLength(2);
      expect(responses[0]).toEqual({
        partial: true,
        content: {role: 'model', parts: [{text: 'Done.'}]},
        modelVersion: 'claude-sonnet-5-5',
      });
      expect(responses[1]?.content?.parts).toEqual([
        {text: '', thought: true, thoughtSignature: 'sig_empty_delta'},
        {text: 'Done.'},
      ]);
    });

    it('streams initial non-empty thinking block and handles deltas arriving without block start', async () => {
      mockMessagesCreate.mockResolvedValue(
        createMockStream([
          createMessageStartEvent({model: 'claude-sonnet-5-5'}),
          {
            type: 'content_block_start',
            index: 0,
            content_block: {
              type: 'thinking',
              thinking: 'Initial ',
              signature: '',
            },
          },
          {
            type: 'content_block_delta',
            index: 1,
            delta: {type: 'thinking_delta', thinking: 'Orphan thought.'},
          },
          {
            type: 'content_block_delta',
            index: 2,
            delta: {type: 'signature_delta', signature: 'sig_orphan'},
          },
          {
            type: 'content_block_delta',
            index: 3,
            delta: {type: 'text_delta', text: 'Answer.'},
          },
          createMessageDeltaEvent({stopReason: 'end_turn', outputTokens: 8}),
          {type: 'message_stop'},
        ]),
      );

      const llm = new AnthropicLlm({model: 'claude-sonnet-5-5'});
      const responses: LlmResponse[] = [];
      for await (const response of llm.generateContentAsync(
        {
          contents: [{role: 'user', parts: [{text: 'Hi'}]}],
          liveConnectConfig: {},
          toolsDict: {},
        },
        true,
      )) {
        responses.push(response);
      }

      expect(responses).toHaveLength(4);
      expect(responses[0]?.content?.parts?.[0]).toEqual({
        text: 'Initial ',
        thought: true,
      });
      expect(responses[3]?.content?.parts).toEqual([
        {text: 'Initial ', thought: true},
        {text: 'Orphan thought.', thought: true},
        {text: '', thought: true, thoughtSignature: 'sig_orphan'},
        {text: 'Answer.'},
      ]);
    });

    it('streams progressive tool_use partialArgs with fallback modelVersion, empty args, and numeric block sorting across 11+ blocks', async () => {
      const parallelToolEvents: Anthropic.RawMessageStreamEvent[] = [
        createMessageStartEvent({model: ''}),
        {
          type: 'content_block_start',
          index: 0,
          content_block: {
            type: 'tool_use',
            id: 'toolu_0',
            name: 'checkStatus',
            input: {},
            caller: {type: 'direct'},
          },
        },
        {type: 'content_block_stop', index: 0},
        {
          type: 'content_block_start',
          index: 2,
          content_block: {
            type: 'tool_use',
            id: 'toolu_2',
            name: 'getWeather',
            input: {},
            caller: {type: 'direct'},
          },
        },
        {
          type: 'content_block_delta',
          index: 2,
          delta: {type: 'input_json_delta', partial_json: '{"ci'},
        },
        {
          type: 'content_block_delta',
          index: 2,
          delta: {type: 'input_json_delta', partial_json: 'ty": "Par'},
        },
        {
          type: 'content_block_delta',
          index: 2,
          delta: {type: 'input_json_delta', partial_json: 'is"}'},
        },
        {
          type: 'content_block_delta',
          index: 2,
          delta: {type: 'input_json_delta', partial_json: ''},
        },
        {type: 'content_block_stop', index: 2},
        // Block index 10 must sort after index 2 numerically, not before
        {
          type: 'content_block_start',
          index: 10,
          content_block: {
            type: 'tool_use',
            id: 'toolu_10',
            name: 'getTime',
            input: {},
            caller: {type: 'direct'},
          },
        },
        {
          type: 'content_block_delta',
          index: 10,
          delta: {type: 'input_json_delta', partial_json: '{"zone": "UTC"}'},
        },
        {type: 'content_block_stop', index: 10},
        createMessageDeltaEvent({stopReason: 'tool_use', outputTokens: 25}),
        {type: 'message_stop'},
      ];
      mockMessagesCreate.mockResolvedValue(
        createMockStream(parallelToolEvents),
      );

      const llm = new AnthropicLlm({model: 'claude-sonnet-5-5'});
      const responses: LlmResponse[] = [];
      for await (const response of llm.generateContentAsync(
        {
          contents: [{role: 'user', parts: [{text: 'Run tools'}]}],
          liveConnectConfig: {},
          toolsDict: {},
        },
        true,
      )) {
        responses.push(response);
      }

      const partials = responses.slice(0, -1);
      expect(partials.every((r) => r.partial === true)).toBe(true);
      expect(partials.every((r) => r.finishReason === undefined)).toBe(true);
      expect(partials[0]).toEqual({
        partial: true,
        content: {
          role: 'model',
          parts: [
            {
              functionCall: {
                id: 'toolu_0',
                name: 'checkStatus',
                willContinue: true,
              },
            },
          ],
        },
        modelVersion: 'claude-sonnet-5-5',
      });
      expect(partials[1]).toEqual({
        partial: true,
        content: {
          role: 'model',
          parts: [
            {
              functionCall: {
                id: 'toolu_2',
                name: 'getWeather',
                willContinue: true,
              },
            },
          ],
        },
        modelVersion: 'claude-sonnet-5-5',
      });
      expect(partials[2]?.content?.parts?.[0]?.functionCall).toEqual({
        id: 'toolu_2',
        name: 'getWeather',
        willContinue: true,
      });
      expect(partials[3]?.content?.parts?.[0]?.functionCall).toEqual({
        id: 'toolu_2',
        name: 'getWeather',
        partialArgs: [
          {jsonPath: '$.city', stringValue: 'Par', willContinue: true},
        ],
        willContinue: true,
      });
      expect(partials[4]?.content?.parts?.[0]?.functionCall).toEqual({
        id: 'toolu_2',
        name: 'getWeather',
        partialArgs: [
          {jsonPath: '$.city', stringValue: 'is', willContinue: false},
        ],
        willContinue: true,
      });
      expect(partials[5]?.content?.parts?.[0]?.functionCall).toEqual({
        id: 'toolu_2',
        name: 'getWeather',
        willContinue: true,
      });

      const final = responses.at(-1);
      expect(final?.partial).toBe(false);
      expect(final?.finishReason).toBe(FinishReason.STOP);
      expect(final?.content?.parts).toEqual([
        {
          functionCall: {
            id: 'toolu_0',
            name: 'checkStatus',
            args: {},
          },
        },
        {
          functionCall: {
            id: 'toolu_2',
            name: 'getWeather',
            args: {city: 'Paris'},
          },
        },
        {
          functionCall: {
            id: 'toolu_10',
            name: 'getTime',
            args: {zone: 'UTC'},
          },
        },
      ]);
    });

    it('throws a descriptive error on malformed or non-object tool JSON on normal stop', async () => {
      const llm = new AnthropicLlm({model: 'claude-sonnet-5-5'});
      const request: LlmRequest = {
        contents: [{role: 'user', parts: [{text: 'Call tool'}]}],
        liveConnectConfig: {},
        toolsDict: {},
      };

      mockMessagesCreate.mockResolvedValueOnce(
        createMockStream([
          createMessageStartEvent({model: 'claude-sonnet-5-5'}),
          {
            type: 'content_block_start',
            index: 0,
            content_block: {
              type: 'tool_use',
              id: 'toolu_bad_json',
              name: 'getWeather',
              input: {},
              caller: {type: 'direct'},
            },
          },
          {
            type: 'content_block_delta',
            index: 0,
            delta: {type: 'input_json_delta', partial_json: '{"city":'},
          },
          createMessageDeltaEvent({stopReason: 'tool_use', outputTokens: 4}),
          {type: 'message_stop'},
        ]),
      );

      await expect(async () => {
        for await (const _ of llm.generateContentAsync(request, true)) {
          // consume stream
        }
      }).rejects.toThrow('Invalid JSON arguments for tool "getWeather".');

      mockMessagesCreate.mockResolvedValueOnce(
        createMockStream([
          createMessageStartEvent({model: 'claude-sonnet-5-5'}),
          {
            type: 'content_block_start',
            index: 0,
            content_block: {
              type: 'tool_use',
              id: 'toolu_non_obj',
              name: 'getWeather',
              input: {},
              caller: {type: 'direct'},
            },
          },
          {
            type: 'content_block_delta',
            index: 0,
            delta: {type: 'input_json_delta', partial_json: '["Paris"]'},
          },
          createMessageDeltaEvent({stopReason: 'tool_use', outputTokens: 4}),
          {type: 'message_stop'},
        ]),
      );

      await expect(async () => {
        for await (const _ of llm.generateContentAsync(request, true)) {
          // consume stream
        }
      }).rejects.toThrow(
        'ToolUseBlock input for "getWeather" must be a JSON object.',
      );
    });

    it.each(['max_tokens', 'model_context_window_exceeded'] as const)(
      'omits truncated tool_use without parsing incomplete JSON and reports MAX_TOKENS (%s)',
      async (stopReason) => {
        const llm = new AnthropicLlm({model: 'claude-sonnet-5-5'});
        const request: LlmRequest = {
          contents: [{role: 'user', parts: [{text: 'Write'}]}],
          liveConnectConfig: {},
          toolsDict: {},
        };

        const rawIncompleteJson = '{"path": "app.ts", "content": "unterminated';
        mockMessagesCreate.mockResolvedValueOnce(
          createMockStream([
            createMessageStartEvent({
              model: 'claude-sonnet-5-5',
              usage: {
                input_tokens: 5,
                output_tokens: 0,
                cache_creation_input_tokens: 7,
                cache_read_input_tokens: 2,
                cache_creation: null,
                inference_geo: null,
                output_tokens_details: null,
                server_tool_use: null,
                service_tier: null,
                speed: null,
              },
            }),
            {
              type: 'content_block_start',
              index: 0,
              content_block: {
                type: 'tool_use',
                id: 'toolu_trunc',
                name: 'writeFile',
                input: {},
                caller: {type: 'direct'},
              },
            },
            {
              type: 'content_block_delta',
              index: 0,
              delta: {
                type: 'input_json_delta',
                partial_json: rawIncompleteJson,
              },
            },
            createMessageDeltaEvent({stopReason, outputTokens: 1}),
            {type: 'message_stop'},
          ]),
        );

        const parseSpy = vi.spyOn(JSON, 'parse');
        const responses: LlmResponse[] = [];
        try {
          for await (const response of llm.generateContentAsync(
            request,
            true,
          )) {
            responses.push(response);
          }
          expect(parseSpy).not.toHaveBeenCalledWith(rawIncompleteJson);
        } finally {
          parseSpy.mockRestore();
        }

        const final = responses.at(-1);
        expect(final).toEqual({
          finishReason: FinishReason.MAX_TOKENS,
          errorCode: FinishReason.MAX_TOKENS,
          errorMessage: TRUNCATED_TOOL_USE_ERROR_MESSAGE,
          cacheCreationTokenCount: 7,
          modelVersion: 'claude-sonnet-5-5',
          usageMetadata: {
            promptTokenCount: 14,
            candidatesTokenCount: 1,
            cachedContentTokenCount: 2,
            totalTokenCount: 15,
          },
          partial: false,
        });
        expect(final?.content).toBeUndefined();
      },
    );

    it('retains preceding text when a streamed tool_use block is truncated', async () => {
      mockMessagesCreate.mockResolvedValue(
        createMockStream([
          createMessageStartEvent({model: 'claude-sonnet-5-5'}),
          {
            type: 'content_block_start',
            index: 0,
            content_block: {type: 'text', text: '', citations: null},
          },
          {
            type: 'content_block_delta',
            index: 0,
            delta: {type: 'text_delta', text: 'Starting file write.'},
          },
          {type: 'content_block_stop', index: 0},
          {
            type: 'content_block_start',
            index: 1,
            content_block: {
              type: 'tool_use',
              id: 'toolu_trunc_with_text',
              name: 'writeFile',
              input: {},
              caller: {type: 'direct'},
            },
          },
          {
            type: 'content_block_delta',
            index: 1,
            delta: {type: 'input_json_delta', partial_json: '{"incomplete":'},
          },
          createMessageDeltaEvent({stopReason: 'max_tokens', outputTokens: 6}),
          {type: 'message_stop'},
        ]),
      );

      const llm = new AnthropicLlm({model: 'claude-sonnet-5-5'});
      const responses: LlmResponse[] = [];
      for await (const response of llm.generateContentAsync(
        {
          contents: [{role: 'user', parts: [{text: 'Write'}]}],
          liveConnectConfig: {},
          toolsDict: {},
        },
        true,
      )) {
        responses.push(response);
      }

      const final = responses.at(-1);
      expect(final?.finishReason).toBe(FinishReason.MAX_TOKENS);
      expect(final?.errorCode).toBe(FinishReason.MAX_TOKENS);
      expect(final?.errorMessage).toBe(TRUNCATED_TOOL_USE_ERROR_MESSAGE);
      expect(final?.content?.parts).toEqual([{text: 'Starting file write.'}]);
    });

    it('keeps a completed tool_use block when max_tokens truncates a later text block', async () => {
      mockMessagesCreate.mockResolvedValue(
        createMockStream([
          createMessageStartEvent({model: 'claude-sonnet-5-5'}),
          {
            type: 'content_block_start',
            index: 0,
            content_block: {
              type: 'tool_use',
              id: 'toolu_complete',
              name: 'getWeather',
              input: {},
              caller: {type: 'direct'},
            },
          },
          {
            type: 'content_block_delta',
            index: 0,
            delta: {
              type: 'input_json_delta',
              partial_json: '{"city": "Paris"}',
            },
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
            delta: {type: 'text_delta', text: 'Truncated explanation'},
          },
          createMessageDeltaEvent({stopReason: 'max_tokens', outputTokens: 12}),
          {type: 'message_stop'},
        ]),
      );

      const llm = new AnthropicLlm({model: 'claude-sonnet-5-5'});
      const responses: LlmResponse[] = [];
      for await (const response of llm.generateContentAsync(
        {
          contents: [{role: 'user', parts: [{text: 'Weather'}]}],
          liveConnectConfig: {},
          toolsDict: {},
        },
        true,
      )) {
        responses.push(response);
      }

      const final = responses.at(-1);
      expect(final?.finishReason).toBe(FinishReason.MAX_TOKENS);
      expect(final?.errorCode).toBeUndefined();
      expect(final?.errorMessage).toBeUndefined();
      expect(final?.content?.parts).toEqual([
        {
          functionCall: {
            id: 'toolu_complete',
            name: 'getWeather',
            args: {city: 'Paris'},
          },
        },
        {text: 'Truncated explanation'},
      ]);
    });

    it('keeps a completed tool_use block when max_tokens truncates a later server_tool_use block', async () => {
      mockMessagesCreate.mockResolvedValue(
        createMockStream([
          createMessageStartEvent({model: 'claude-sonnet-5-5'}),
          {
            type: 'content_block_start',
            index: 0,
            content_block: {
              type: 'tool_use',
              id: 'toolu_complete_before_server',
              name: 'getWeather',
              input: {},
              caller: {type: 'direct'},
            },
          },
          {
            type: 'content_block_delta',
            index: 0,
            delta: {
              type: 'input_json_delta',
              partial_json: '{"city": "Paris"}',
            },
          },
          {type: 'content_block_stop', index: 0},
          {
            type: 'content_block_start',
            index: 1,
            content_block: {
              type: 'server_tool_use',
              id: 'srvtoolu_trunc',
              name: 'web_search',
              input: {query: 'paris'},
              caller: {type: 'direct'},
            },
          },
          createMessageDeltaEvent({stopReason: 'max_tokens', outputTokens: 12}),
          {type: 'message_stop'},
        ]),
      );

      const llm = new AnthropicLlm({model: 'claude-sonnet-5-5'});
      const responses: LlmResponse[] = [];
      for await (const response of llm.generateContentAsync(
        {
          contents: [{role: 'user', parts: [{text: 'Weather'}]}],
          liveConnectConfig: {},
          toolsDict: {},
        },
        true,
      )) {
        responses.push(response);
      }

      const final = responses.at(-1);
      expect(final?.finishReason).toBe(FinishReason.MAX_TOKENS);
      expect(final?.errorCode).toBeUndefined();
      expect(final?.errorMessage).toBeUndefined();
      expect(final?.content?.parts).toEqual([
        {
          functionCall: {
            id: 'toolu_complete_before_server',
            name: 'getWeather',
            args: {city: 'Paris'},
          },
        },
      ]);
    });

    it('omits incomplete tool_use on streamed refusal without throwing and reports SAFETY', async () => {
      const llm = new AnthropicLlm({model: 'claude-sonnet-5-5'});
      const request: LlmRequest = {
        contents: [{role: 'user', parts: [{text: 'Write'}]}],
        liveConnectConfig: {},
        toolsDict: {},
      };
      const rawIncompleteJson = '{"path": "a';

      mockMessagesCreate.mockResolvedValueOnce(
        createMockStream([
          createMessageStartEvent({model: 'claude-sonnet-5-5'}),
          {
            type: 'content_block_start',
            index: 0,
            content_block: {
              type: 'tool_use',
              id: 'toolu_refused',
              name: 'writeFile',
              input: {},
              caller: {type: 'direct'},
            },
          },
          {
            type: 'content_block_delta',
            index: 0,
            delta: {type: 'input_json_delta', partial_json: rawIncompleteJson},
          },
          createMessageDeltaEvent({stopReason: 'refusal', outputTokens: 3}),
          {type: 'message_stop'},
        ]),
      );

      const parseSpy = vi.spyOn(JSON, 'parse');
      const noTextResponses: LlmResponse[] = [];
      try {
        for await (const r of llm.generateContentAsync(request, true)) {
          noTextResponses.push(r);
        }
        expect(parseSpy).not.toHaveBeenCalledWith(rawIncompleteJson);
      } finally {
        parseSpy.mockRestore();
      }
      expect(noTextResponses.at(-1)).toEqual({
        finishReason: FinishReason.SAFETY,
        errorCode: FinishReason.SAFETY,
        errorMessage:
          'Claude stopped with SAFETY (refusal), so tool calls were not returned.',
        modelVersion: 'claude-sonnet-5-5',
        usageMetadata: {
          promptTokenCount: 15,
          candidatesTokenCount: 3,
          totalTokenCount: 18,
        },
        partial: false,
      });

      mockMessagesCreate.mockResolvedValueOnce(
        createMockStream([
          createMessageStartEvent({model: 'claude-sonnet-5-5'}),
          {
            type: 'content_block_start',
            index: 0,
            content_block: {type: 'text', text: '', citations: null},
          },
          {
            type: 'content_block_delta',
            index: 0,
            delta: {type: 'text_delta', text: 'Let me check.'},
          },
          {type: 'content_block_stop', index: 0},
          {
            type: 'content_block_start',
            index: 1,
            content_block: {
              type: 'tool_use',
              id: 'toolu_refused_with_text',
              name: 'writeFile',
              input: {},
              caller: {type: 'direct'},
            },
          },
          {
            type: 'content_block_delta',
            index: 1,
            delta: {type: 'input_json_delta', partial_json: rawIncompleteJson},
          },
          createMessageDeltaEvent({stopReason: 'refusal', outputTokens: 5}),
          {type: 'message_stop'},
        ]),
      );

      const withTextResponses: LlmResponse[] = [];
      for await (const r of llm.generateContentAsync(request, true)) {
        withTextResponses.push(r);
      }
      const finalWithText = withTextResponses.at(-1);
      expect(finalWithText?.finishReason).toBe(FinishReason.SAFETY);
      expect(finalWithText?.errorCode).toBe(FinishReason.SAFETY);
      expect(finalWithText?.errorMessage).toBe(
        'Claude stopped with SAFETY (refusal), so tool calls were not returned.',
      );
      expect(finalWithText?.content?.parts).toEqual([{text: 'Let me check.'}]);
    });

    it('sets errorCode on streamed refusal and max_tokens with only thinking and whitespace', async () => {
      const llm = new AnthropicLlm({model: 'claude-sonnet-5-5'});
      const request: LlmRequest = {
        contents: [{role: 'user', parts: [{text: 'Hi'}]}],
        liveConnectConfig: {},
        toolsDict: {},
      };

      mockMessagesCreate.mockResolvedValueOnce(
        createMockStream([
          createMessageStartEvent({model: 'claude-sonnet-5-5'}),
          createMessageDeltaEvent({stopReason: 'refusal', outputTokens: 1}),
          {type: 'message_stop'},
        ]),
      );
      const refusalResponses: LlmResponse[] = [];
      for await (const r of llm.generateContentAsync(request, true)) {
        refusalResponses.push(r);
      }
      expect(refusalResponses).toHaveLength(1);
      expect(refusalResponses[0]).toEqual({
        finishReason: FinishReason.SAFETY,
        errorCode: FinishReason.SAFETY,
        errorMessage: 'Claude stopped with SAFETY (refusal) and no content.',
        modelVersion: 'claude-sonnet-5-5',
        usageMetadata: {
          promptTokenCount: 15,
          candidatesTokenCount: 1,
          totalTokenCount: 16,
        },
        partial: false,
      });

      mockMessagesCreate.mockResolvedValueOnce(
        createMockStream([
          createMessageStartEvent({model: 'claude-sonnet-5-5'}),
          {
            type: 'content_block_start',
            index: 0,
            content_block: {type: 'thinking', thinking: '', signature: ''},
          },
          {
            type: 'content_block_delta',
            index: 0,
            delta: {type: 'thinking_delta', thinking: 'Reason.'},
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
            delta: {type: 'text_delta', text: '   '},
          },
          {type: 'content_block_stop', index: 1},
          createMessageDeltaEvent({stopReason: 'max_tokens', outputTokens: 4}),
          {type: 'message_stop'},
        ]),
      );
      const thinkingOnlyResponses: LlmResponse[] = [];
      for await (const r of llm.generateContentAsync(request, true)) {
        thinkingOnlyResponses.push(r);
      }
      const finalThinkingOnly = thinkingOnlyResponses.at(-1);
      expect(finalThinkingOnly?.content?.parts).toEqual([
        {text: 'Reason.', thought: true},
      ]);
      expect(finalThinkingOnly?.errorCode).toBe(FinishReason.MAX_TOKENS);
      expect(finalThinkingOnly?.errorMessage).toBe(
        'Claude stopped with MAX_TOKENS (max_tokens) and no content.',
      );
    });

    it('handles mid-stream abortSignal clean exit without throwing or emitting a final response', async () => {
      const abortController = new AbortController();
      const streamControllerAbort = vi.fn();
      const events: Anthropic.RawMessageStreamEvent[] = [
        createMessageStartEvent({model: 'claude-sonnet-5-5'}),
        {
          type: 'content_block_start',
          index: 0,
          content_block: {
            type: 'tool_use',
            id: 'toolu_abort',
            name: 'writeFile',
            input: {},
            caller: {type: 'direct'},
          },
        },
        {
          type: 'content_block_delta',
          index: 0,
          delta: {type: 'input_json_delta', partial_json: '{"path": "a'},
        },
      ];

      // Simulate @anthropic-ai/sdk fromSSEResponse catching AbortError and
      // returning cleanly after the consumer aborts mid-stream.
      mockMessagesCreate.mockResolvedValue({
        controller: {abort: streamControllerAbort},
        async *[Symbol.asyncIterator]() {
          for (const event of events) {
            yield event;
          }
          abortController.abort();
        },
      });

      const parseSpy = vi.spyOn(JSON, 'parse');
      const responses: LlmResponse[] = [];
      try {
        const llm = new AnthropicLlm({model: 'claude-sonnet-5-5'});
        for await (const response of llm.generateContentAsync(
          {
            contents: [{role: 'user', parts: [{text: 'Write'}]}],
            liveConnectConfig: {},
            toolsDict: {},
          },
          true,
          abortController.signal,
        )) {
          responses.push(response);
        }
        expect(parseSpy).not.toHaveBeenCalledWith('{"path": "a');
      } finally {
        parseSpy.mockRestore();
      }

      expect(responses).toHaveLength(2);
      expect(responses.every((r) => r.partial === true)).toBe(true);
    });

    it('breaks out of an uncooperative stream and aborts controller when abortSignal fires mid-stream', async () => {
      const abortController = new AbortController();
      const streamControllerAbort = vi.fn();
      const events: Anthropic.RawMessageStreamEvent[] = [
        createMessageStartEvent({model: 'claude-sonnet-5-5'}),
        {
          type: 'content_block_start',
          index: 0,
          content_block: {type: 'text', text: '', citations: null},
        },
        {
          type: 'content_block_delta',
          index: 0,
          delta: {type: 'text_delta', text: 'First'},
        },
        {
          type: 'content_block_delta',
          index: 0,
          delta: {type: 'text_delta', text: 'Second'},
        },
        createMessageDeltaEvent({stopReason: 'end_turn', outputTokens: 2}),
        {type: 'message_stop'},
      ];

      mockMessagesCreate.mockResolvedValue(
        createMockStream(events, {
          controller: {abort: streamControllerAbort},
          onAfterYield(_event, idx) {
            if (idx === 2) {
              abortController.abort();
            }
          },
        }),
      );

      const llm = new AnthropicLlm({model: 'claude-sonnet-5-5'});
      const responses: LlmResponse[] = [];
      for await (const response of llm.generateContentAsync(
        {
          contents: [{role: 'user', parts: [{text: 'Hi'}]}],
          liveConnectConfig: {},
          toolsDict: {},
        },
        true,
        abortController.signal,
      )) {
        responses.push(response);
      }

      expect(responses).toHaveLength(1);
      expect(responses[0]?.content?.parts?.[0]?.text).toBe('First');
      expect(streamControllerAbort).toHaveBeenCalledTimes(1);
    });

    it('aborts stream controller on early consumer break and tolerates streams without controller', async () => {
      const abortSpy = vi.fn();
      const events: Anthropic.RawMessageStreamEvent[] = [
        createMessageStartEvent({model: 'claude-sonnet-5-5'}),
        {
          type: 'content_block_start',
          index: 0,
          content_block: {type: 'text', text: '', citations: null},
        },
        {
          type: 'content_block_delta',
          index: 0,
          delta: {type: 'text_delta', text: 'Chunk 1'},
        },
        {
          type: 'content_block_delta',
          index: 0,
          delta: {type: 'text_delta', text: 'Chunk 2'},
        },
        createMessageDeltaEvent({stopReason: 'end_turn', outputTokens: 2}),
        {type: 'message_stop'},
      ];

      mockMessagesCreate.mockResolvedValueOnce(
        createMockStream(events, {controller: {abort: abortSpy}}),
      );
      const llm = new AnthropicLlm({model: 'claude-sonnet-5-5'});
      const request: LlmRequest = {
        contents: [{role: 'user', parts: [{text: 'Hi'}]}],
        liveConnectConfig: {},
        toolsDict: {},
      };

      for await (const _ of llm.generateContentAsync(request, true)) {
        break;
      }
      expect(abortSpy).toHaveBeenCalledTimes(1);

      mockMessagesCreate.mockResolvedValueOnce(createMockStream(events));
      for await (const _ of llm.generateContentAsync(request, true)) {
        break;
      }
    });

    it('returns immediately without calling create when abortSignal is already aborted', async () => {
      const abortController = new AbortController();
      abortController.abort();

      const llm = new AnthropicLlm({model: 'claude-sonnet-5-5'});
      const responses: LlmResponse[] = [];
      for await (const response of llm.generateContentAsync(
        {
          contents: [{role: 'user', parts: [{text: 'Hi'}]}],
          liveConnectConfig: {},
          toolsDict: {},
        },
        true,
        abortController.signal,
      )) {
        responses.push(response);
      }

      expect(responses).toEqual([]);
      expect(mockMessagesCreate).not.toHaveBeenCalled();
    });

    it('treats unexpected stream EOF without message_stop or stop_reason as truncated tool_use with FINISH_REASON_UNSPECIFIED', async () => {
      mockMessagesCreate.mockResolvedValue(
        createMockStream([
          createMessageStartEvent({
            model: 'claude-sonnet-5-5',
            usage: {
              input_tokens: 15,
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
          {
            type: 'content_block_start',
            index: 0,
            content_block: {
              type: 'tool_use',
              id: 'toolu_eof',
              name: 'writeFile',
              input: {},
              caller: {type: 'direct'},
            },
          },
          {
            type: 'content_block_delta',
            index: 0,
            delta: {type: 'input_json_delta', partial_json: '{"path": "un'},
          },
        ]),
      );

      const parseSpy = vi.spyOn(JSON, 'parse');
      const responses: LlmResponse[] = [];
      try {
        const llm = new AnthropicLlm({model: 'claude-sonnet-5-5'});
        for await (const response of llm.generateContentAsync(
          {
            contents: [{role: 'user', parts: [{text: 'Hi'}]}],
            liveConnectConfig: {},
            toolsDict: {},
          },
          true,
        )) {
          responses.push(response);
        }
        expect(parseSpy).not.toHaveBeenCalledWith('{"path": "un');
      } finally {
        parseSpy.mockRestore();
      }

      const final = responses.at(-1);
      expect(final).toEqual({
        finishReason: FinishReason.FINISH_REASON_UNSPECIFIED,
        errorCode: FinishReason.FINISH_REASON_UNSPECIFIED,
        errorMessage:
          'The stream ended unexpectedly before completion, so tool calls were not returned.',
        modelVersion: 'claude-sonnet-5-5',
        usageMetadata: {
          promptTokenCount: 15,
          candidatesTokenCount: 0,
          totalTokenCount: 15,
        },
        partial: false,
      });
    });

    it('sets FINISH_REASON_UNSPECIFIED errorCode when unexpected EOF ends a text-only stream', async () => {
      mockMessagesCreate.mockResolvedValue(
        createMockStream([
          createMessageStartEvent({
            model: 'claude-sonnet-5-5',
            usage: {
              input_tokens: 15,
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
          {
            type: 'content_block_start',
            index: 0,
            content_block: {type: 'text', text: '', citations: null},
          },
          {
            type: 'content_block_delta',
            index: 0,
            delta: {type: 'text_delta', text: 'Partial ans'},
          },
        ]),
      );

      const llm = new AnthropicLlm({model: 'claude-sonnet-5-5'});
      const responses: LlmResponse[] = [];
      for await (const response of llm.generateContentAsync(
        {
          contents: [{role: 'user', parts: [{text: 'Hi'}]}],
          liveConnectConfig: {},
          toolsDict: {},
        },
        true,
      )) {
        responses.push(response);
      }

      expect(responses).toHaveLength(2);
      expect(responses[0]).toEqual({
        partial: true,
        content: {role: 'model', parts: [{text: 'Partial ans'}]},
        modelVersion: 'claude-sonnet-5-5',
      });
      expect(responses[1]).toEqual({
        content: {role: 'model', parts: [{text: 'Partial ans'}]},
        finishReason: FinishReason.FINISH_REASON_UNSPECIFIED,
        errorCode: FinishReason.FINISH_REASON_UNSPECIFIED,
        errorMessage: 'The stream ended unexpectedly before completion.',
        modelVersion: 'claude-sonnet-5-5',
        usageMetadata: {
          promptTokenCount: 15,
          candidatesTokenCount: 0,
          totalTokenCount: 15,
        },
        partial: false,
      });
    });

    it('sets FINISH_REASON_UNSPECIFIED errorCode when unexpected EOF drops tool_use after preceding text', async () => {
      const rawIncompleteJson = '{"path": "un';
      mockMessagesCreate.mockResolvedValue(
        createMockStream([
          createMessageStartEvent({model: 'claude-sonnet-5-5'}),
          {
            type: 'content_block_start',
            index: 0,
            content_block: {type: 'text', text: '', citations: null},
          },
          {
            type: 'content_block_delta',
            index: 0,
            delta: {type: 'text_delta', text: 'Let me check.'},
          },
          {type: 'content_block_stop', index: 0},
          {
            type: 'content_block_start',
            index: 1,
            content_block: {
              type: 'tool_use',
              id: 'toolu_eof_with_text',
              name: 'writeFile',
              input: {},
              caller: {type: 'direct'},
            },
          },
          {
            type: 'content_block_delta',
            index: 1,
            delta: {type: 'input_json_delta', partial_json: rawIncompleteJson},
          },
        ]),
      );

      const parseSpy = vi.spyOn(JSON, 'parse');
      const responses: LlmResponse[] = [];
      try {
        const llm = new AnthropicLlm({model: 'claude-sonnet-5-5'});
        for await (const response of llm.generateContentAsync(
          {
            contents: [{role: 'user', parts: [{text: 'Hi'}]}],
            liveConnectConfig: {},
            toolsDict: {},
          },
          true,
        )) {
          responses.push(response);
        }
        expect(parseSpy).not.toHaveBeenCalledWith(rawIncompleteJson);
      } finally {
        parseSpy.mockRestore();
      }

      const final = responses.at(-1);
      expect(final?.finishReason).toBe(FinishReason.FINISH_REASON_UNSPECIFIED);
      expect(final?.errorCode).toBe(FinishReason.FINISH_REASON_UNSPECIFIED);
      expect(final?.errorMessage).toBe(
        'The stream ended unexpectedly before completion, so tool calls were not returned.',
      );
      expect(final?.content?.parts).toEqual([{text: 'Let me check.'}]);
    });

    it('ignores server-tool content_block_start types and citations_delta gracefully', async () => {
      mockMessagesCreate.mockResolvedValue(
        createMockStream([
          createMessageStartEvent({model: 'claude-sonnet-5-5'}),
          {
            type: 'content_block_start',
            index: 0,
            content_block: {
              type: 'server_tool_use',
              id: 'srvtoolu_1',
              name: 'web_search',
              input: {query: 'adk'},
              caller: {type: 'direct'},
            },
          },
          {type: 'content_block_stop', index: 0},
          {
            type: 'content_block_start',
            index: 1,
            content_block: {
              type: 'web_search_tool_result',
              tool_use_id: 'srvtoolu_1',
              caller: {type: 'direct'},
              content: [],
            },
          },
          {type: 'content_block_stop', index: 1},
          {
            type: 'content_block_start',
            index: 2,
            content_block: {type: 'text', text: '', citations: null},
          },
          {
            type: 'content_block_delta',
            index: 2,
            delta: {type: 'text_delta', text: 'Found it.'},
          },
          {
            type: 'content_block_delta',
            index: 2,
            delta: {
              type: 'citations_delta',
              citation: {
                type: 'char_location',
                cited_text: 'Found',
                document_index: 0,
                document_title: null,
                start_char_index: 0,
                end_char_index: 5,
                file_id: null,
              },
            },
          },
          {type: 'content_block_stop', index: 2},
          createMessageDeltaEvent({stopReason: 'end_turn', outputTokens: 4}),
          {type: 'message_stop'},
        ]),
      );

      const llm = new AnthropicLlm({model: 'claude-sonnet-5-5'});
      const responses: LlmResponse[] = [];
      for await (const response of llm.generateContentAsync(
        {
          contents: [{role: 'user', parts: [{text: 'Search'}]}],
          liveConnectConfig: {},
          toolsDict: {},
        },
        true,
      )) {
        responses.push(response);
      }

      expect(responses).toHaveLength(2);
      expect(responses[0]?.content?.parts).toEqual([{text: 'Found it.'}]);
      expect(responses[1]?.content?.parts).toEqual([{text: 'Found it.'}]);
    });

    it.each<{
      label: string;
      startCacheRead: number | null;
      startCacheCreation: number | null;
      deltaInput: number | null;
      deltaCacheRead: number | null;
      deltaCacheCreation: number | null;
      deltaThinking: number | null;
      expectedPrompt: number;
      expectedCached: number | undefined;
      expectedCreation: number | undefined;
      expectedCandidates: number;
      expectedThoughts: number | undefined;
    }>([
      {
        label: 'delta overrides start input and cache counts',
        startCacheRead: 25,
        startCacheCreation: 5,
        deltaInput: 120,
        deltaCacheRead: 30,
        deltaCacheCreation: 10,
        deltaThinking: 4,
        expectedPrompt: 160,
        expectedCached: 30,
        expectedCreation: 10,
        expectedCandidates: 6,
        expectedThoughts: 4,
      },
      {
        label: 'delta null preserves start input, cache, and thinking counts',
        startCacheRead: 25,
        startCacheCreation: 5,
        deltaInput: 120,
        deltaCacheRead: null,
        deltaCacheCreation: null,
        deltaThinking: null,
        expectedPrompt: 150,
        expectedCached: 25,
        expectedCreation: 5,
        expectedCandidates: 8,
        expectedThoughts: 2,
      },
      {
        label: 'delta explicit zero overrides non-zero start counts',
        startCacheRead: 25,
        startCacheCreation: 5,
        deltaInput: 0,
        deltaCacheRead: 0,
        deltaCacheCreation: 0,
        deltaThinking: 0,
        expectedPrompt: 0,
        expectedCached: 0,
        expectedCreation: 0,
        expectedCandidates: 10,
        expectedThoughts: 0,
      },
    ])(
      'merges streaming usage across message_start and message_delta ($label)',
      async ({
        startCacheRead,
        startCacheCreation,
        deltaInput,
        deltaCacheRead,
        deltaCacheCreation,
        deltaThinking,
        expectedPrompt,
        expectedCached,
        expectedCreation,
        expectedCandidates,
        expectedThoughts,
      }) => {
        mockMessagesCreate.mockResolvedValue(
          createMockStream([
            createMessageStartEvent({
              model: 'claude-sonnet-5-5',
              usage: {
                input_tokens: 3,
                output_tokens: 1,
                cache_read_input_tokens: startCacheRead,
                cache_creation_input_tokens: startCacheCreation,
                cache_creation: null,
                inference_geo: null,
                output_tokens_details: {thinking_tokens: 2},
                server_tool_use: null,
                service_tier: null,
                speed: null,
              },
            }),
            {
              type: 'content_block_start',
              index: 0,
              content_block: {type: 'text', text: '', citations: null},
            },
            {
              type: 'content_block_delta',
              index: 0,
              delta: {type: 'text_delta', text: 'Hi'},
            },
            {type: 'content_block_stop', index: 0},
            createMessageDeltaEvent({
              stopReason: 'end_turn',
              outputTokens: 10,
              inputTokens: deltaInput,
              cacheReadInputTokens: deltaCacheRead,
              cacheCreationInputTokens: deltaCacheCreation,
              thinkingTokens: deltaThinking,
            }),
            {type: 'message_stop'},
          ]),
        );

        const llm = new AnthropicLlm({model: 'claude-sonnet-5-5'});
        const responses: LlmResponse[] = [];
        for await (const response of llm.generateContentAsync(
          {
            contents: [{role: 'user', parts: [{text: 'Hi'}]}],
            liveConnectConfig: {},
            toolsDict: {},
          },
          true,
        )) {
          responses.push(response);
        }

        const final = responses.at(-1);
        expect(final?.usageMetadata?.promptTokenCount).toBe(expectedPrompt);
        expect(final?.usageMetadata?.cachedContentTokenCount).toBe(
          expectedCached,
        );
        expect(final?.cacheCreationTokenCount).toBe(expectedCreation);
        expect(final?.usageMetadata?.candidatesTokenCount).toBe(
          expectedCandidates,
        );
        expect(final?.usageMetadata?.thoughtsTokenCount).toBe(expectedThoughts);
        expect(final?.usageMetadata?.totalTokenCount).toBe(expectedPrompt + 10);
      },
    );

    it('preserves thinkingTokens from message_start and earlier message_delta when a later message_delta reports null output_tokens_details', async () => {
      const llm = new AnthropicLlm({model: 'claude-sonnet-5-5'});
      const request: LlmRequest = {
        contents: [{role: 'user', parts: [{text: 'Think'}]}],
        liveConnectConfig: {},
        toolsDict: {},
      };

      mockMessagesCreate.mockResolvedValueOnce(
        createMockStream([
          createMessageStartEvent({
            model: 'claude-sonnet-5-5',
            usage: {
              input_tokens: 10,
              output_tokens: 0,
              cache_read_input_tokens: null,
              cache_creation_input_tokens: null,
              cache_creation: null,
              inference_geo: null,
              output_tokens_details: {thinking_tokens: 30},
              server_tool_use: null,
              service_tier: null,
              speed: null,
            },
          }),
          {
            type: 'content_block_start',
            index: 0,
            content_block: {type: 'text', text: '', citations: null},
          },
          {
            type: 'content_block_delta',
            index: 0,
            delta: {type: 'text_delta', text: 'Done'},
          },
          {type: 'content_block_stop', index: 0},
          createMessageDeltaEvent({
            stopReason: 'end_turn',
            outputTokens: 50,
            thinkingTokens: null,
          }),
          {type: 'message_stop'},
        ]),
      );

      const startResponses: LlmResponse[] = [];
      for await (const response of llm.generateContentAsync(request, true)) {
        startResponses.push(response);
      }
      expect(startResponses.at(-1)?.usageMetadata).toEqual({
        promptTokenCount: 10,
        candidatesTokenCount: 20,
        thoughtsTokenCount: 30,
        totalTokenCount: 60,
      });

      mockMessagesCreate.mockResolvedValueOnce(
        createMockStream([
          createMessageStartEvent({
            model: 'claude-sonnet-5-5',
            usage: {
              input_tokens: 10,
              output_tokens: 0,
              cache_read_input_tokens: null,
              cache_creation_input_tokens: null,
              cache_creation: null,
              inference_geo: null,
              output_tokens_details: null,
              server_tool_use: null,
              service_tier: null,
              speed: null,
            },
          }),
          {
            type: 'content_block_start',
            index: 0,
            content_block: {type: 'text', text: '', citations: null},
          },
          {
            type: 'content_block_delta',
            index: 0,
            delta: {type: 'text_delta', text: 'Done'},
          },
          {type: 'content_block_stop', index: 0},
          createMessageDeltaEvent({
            stopReason: null,
            outputTokens: 35,
            thinkingTokens: 30,
          }),
          createMessageDeltaEvent({
            stopReason: 'end_turn',
            outputTokens: 50,
            thinkingTokens: null,
          }),
          {type: 'message_stop'},
        ]),
      );

      const deltaResponses: LlmResponse[] = [];
      for await (const response of llm.generateContentAsync(request, true)) {
        deltaResponses.push(response);
      }
      expect(deltaResponses.at(-1)?.usageMetadata).toEqual({
        promptTokenCount: 10,
        candidatesTokenCount: 20,
        thoughtsTokenCount: 30,
        totalTokenCount: 60,
      });
    });
  });

  describe('prompt caching breakpoints', () => {
    const ephemeralDefault: Anthropic.CacheControlEphemeral = {
      type: 'ephemeral',
    };

    function createCacheTestRequest(
      options: {
        cacheConfig?: ContextCacheConfig | undefined;
        contents?: LlmRequest['contents'];
        systemInstruction?: string | undefined;
        includeTools?: boolean;
        cacheableContentsTokenCount?: number;
      } = {},
    ): LlmRequest {
      const cacheConfig = Object.hasOwn(options, 'cacheConfig')
        ? options.cacheConfig
        : {};
      const systemInstruction = Object.hasOwn(options, 'systemInstruction')
        ? options.systemInstruction
        : 'You are a helpful assistant';
      const includeTools = options.includeTools ?? true;
      return {
        model: 'claude-sonnet-5-5',
        contents: options.contents ?? [
          {role: 'user', parts: [{text: 'Cache this'}]},
          {role: 'model', parts: [{text: 'Sure'}]},
          {role: 'user', parts: [{text: 'And this'}]},
        ],
        config: {
          ...(systemInstruction !== undefined ? {systemInstruction} : {}),
          ...(includeTools
            ? {
                tools: [
                  {
                    functionDeclarations: [
                      {name: 'firstTool', description: 'First tool'},
                      {name: 'secondTool', description: 'Second tool'},
                    ],
                  },
                ],
              }
            : {}),
        },
        toolsDict: {},
        liveConnectConfig: {},
        ...(cacheConfig !== undefined ? {cacheConfig} : {}),
        ...(options.cacheableContentsTokenCount !== undefined
          ? {cacheableContentsTokenCount: options.cacheableContentsTokenCount}
          : {}),
      };
    }

    async function sendAndCaptureParams({
      llm = new AnthropicLlm({model: 'claude-sonnet-5-5'}),
      llmRequest,
      stream = false,
    }: {
      llm?: AnthropicLlm;
      llmRequest: LlmRequest;
      stream?: boolean;
    }): Promise<Anthropic.MessageCreateParams> {
      mockMessagesCreate.mockReset();
      if (stream) {
        mockMessagesCreate.mockResolvedValueOnce(
          createMockStream([
            createMessageStartEvent({model: llm.model}),
            {
              type: 'content_block_start',
              index: 0,
              content_block: {type: 'text', text: '', citations: null},
            },
            {
              type: 'content_block_delta',
              index: 0,
              delta: {type: 'text_delta', text: 'Ok'},
            },
            {type: 'content_block_stop', index: 0},
            createMessageDeltaEvent({stopReason: 'end_turn', outputTokens: 2}),
            {type: 'message_stop'},
          ]),
        );
      } else {
        mockMessagesCreate.mockResolvedValueOnce(
          createSampleAnthropicMessage({model: llm.model}),
        );
      }

      for await (const _response of llm.generateContentAsync(
        llmRequest,
        stream,
      )) {
        // Consume all yielded responses.
      }

      expect(mockMessagesCreate).toHaveBeenCalledTimes(1);
      const sentParams = mockMessagesCreate.mock.calls[0]?.[0];
      expect(sentParams).toBeDefined();
      return sentParams;
    }

    function collectBreakpoints(
      params: Anthropic.MessageCreateParams,
    ): Record<string, Anthropic.CacheControlEphemeral | null> {
      const found: Record<string, Anthropic.CacheControlEphemeral | null> = {};
      if (Array.isArray(params.system)) {
        params.system.forEach((block, index) => {
          if (block.cache_control !== undefined) {
            found[`system[${index}]`] = block.cache_control;
          }
        });
      }
      if (Array.isArray(params.tools)) {
        params.tools.forEach((tool, index) => {
          if ('cache_control' in tool && tool.cache_control !== undefined) {
            found[`tools[${index}]`] = tool.cache_control;
          }
        });
      }
      params.messages.forEach((message, messageIndex) => {
        if (!Array.isArray(message.content)) {
          return;
        }
        message.content.forEach((block, blockIndex) => {
          if ('cache_control' in block && block.cache_control !== undefined) {
            found[`messages[${messageIndex}][${blockIndex}]`] =
              block.cache_control;
          }
        });
      });
      return found;
    }

    beforeEach(() => {
      mockMessagesCreate.mockReset();
      mockAnthropicCtor.mockClear();
      mockAnthropicVertexCtor.mockClear();
      mockImportState.shouldFailImport = false;
      mockAnthropicSdkState.shouldFailImport = false;
      mockAnthropicSdkState.ctorError = undefined;
      mockAnthropicSdkState.credentials = undefined;
      mockAnthropicSdkState.authStateFactory = undefined;
      vi.stubEnv('ANTHROPIC_API_KEY', 'placeholder-not-a-real-key');
      vi.stubEnv('GOOGLE_CLOUD_PROJECT', 'test-gcp-project');
      vi.stubEnv('GOOGLE_CLOUD_LOCATION', 'us-east5');
    });

    afterEach(() => {
      vi.unstubAllEnvs();
    });

    it('sends no cache_control and keeps system as a plain string when cacheConfig is unset', async () => {
      const sentParams = await sendAndCaptureParams({
        llmRequest: createCacheTestRequest({cacheConfig: undefined}),
      });

      expect(sentParams.system).toBe('You are a helpful assistant');
      expect(collectBreakpoints(sentParams)).toEqual({});
    });

    it('marks the last tool, system block, and last cacheable message block when cacheConfig is set', async () => {
      const sentParams = await sendAndCaptureParams({
        llmRequest: createCacheTestRequest(),
      });

      expect(sentParams.system).toEqual([
        {
          type: 'text',
          text: 'You are a helpful assistant',
          cache_control: ephemeralDefault,
        },
      ]);
      expect(collectBreakpoints(sentParams)).toEqual({
        'system[0]': ephemeralDefault,
        'tools[1]': ephemeralDefault,
        'messages[2][0]': ephemeralDefault,
      });
    });

    it.each([
      {label: 'AnthropicLlm non-streaming', useClaude: false, stream: false},
      {label: 'AnthropicLlm streaming', useClaude: false, stream: true},
      {label: 'Claude non-streaming', useClaude: true, stream: false},
      {label: 'Claude streaming', useClaude: true, stream: true},
    ])(
      'applies identical cache breakpoints for $label',
      async ({useClaude, stream}) => {
        const llm = useClaude
          ? new Claude({model: 'claude-sonnet-4-6@default'})
          : new AnthropicLlm({model: 'claude-sonnet-5-5'});
        const sentParams = await sendAndCaptureParams({
          llm,
          llmRequest: createCacheTestRequest(),
          stream,
        });

        expect(sentParams.stream).toBe(stream ? true : undefined);
        expect(collectBreakpoints(sentParams)).toEqual({
          'system[0]': ephemeralDefault,
          'tools[1]': ephemeralDefault,
          'messages[2][0]': ephemeralDefault,
        });
      },
    );

    it.each([undefined, ''])(
      'leaves system undefined when systemInstruction is %j and still marks tools and messages',
      async (systemInstruction) => {
        const sentParams = await sendAndCaptureParams({
          llmRequest: createCacheTestRequest({systemInstruction}),
        });

        expect(sentParams.system).toBeUndefined();
        expect(collectBreakpoints(sentParams)).toEqual({
          'tools[1]': ephemeralDefault,
          'messages[2][0]': ephemeralDefault,
        });
      },
    );

    it('marks system and messages when tools are absent', async () => {
      const sentParams = await sendAndCaptureParams({
        llmRequest: createCacheTestRequest({includeTools: false}),
      });

      expect(sentParams.tools).toBeUndefined();
      expect(collectBreakpoints(sentParams)).toEqual({
        'system[0]': ephemeralDefault,
        'messages[2][0]': ephemeralDefault,
      });
    });

    it('does not throw on empty contents and still marks tools and system', async () => {
      const sentParams = await sendAndCaptureParams({
        llmRequest: createCacheTestRequest({contents: []}),
      });

      expect(sentParams.messages).toEqual([]);
      expect(collectBreakpoints(sentParams)).toEqual({
        'system[0]': ephemeralDefault,
        'tools[1]': ephemeralDefault,
      });
    });

    it.each<{
      ttlSeconds: number;
      expected: Anthropic.CacheControlEphemeral;
      expectTtlKey: boolean;
    }>([
      {ttlSeconds: 300, expected: {type: 'ephemeral'}, expectTtlKey: false},
      {ttlSeconds: 1800, expected: {type: 'ephemeral'}, expectTtlKey: false},
      {ttlSeconds: 3599, expected: {type: 'ephemeral'}, expectTtlKey: false},
      {
        ttlSeconds: 3600,
        expected: {type: 'ephemeral', ttl: '1h'},
        expectTtlKey: true,
      },
      {
        ttlSeconds: 7200,
        expected: {type: 'ephemeral', ttl: '1h'},
        expectTtlKey: true,
      },
      {
        ttlSeconds: 86400,
        expected: {type: 'ephemeral', ttl: '1h'},
        expectTtlKey: true,
      },
    ])(
      'maps ttlSeconds=$ttlSeconds onto expected cache_control',
      async ({ttlSeconds, expected, expectTtlKey}) => {
        const sentParams = await sendAndCaptureParams({
          llmRequest: createCacheTestRequest({cacheConfig: {ttlSeconds}}),
        });

        expect(Array.isArray(sentParams.system)).toBe(true);
        const systemCacheControl = Array.isArray(sentParams.system)
          ? sentParams.system[0]?.cache_control
          : undefined;
        expect(systemCacheControl).toEqual(expected);
        expect(systemCacheControl != null && 'ttl' in systemCacheControl).toBe(
          expectTtlKey,
        );
        expect(collectBreakpoints(sentParams)).toEqual({
          'system[0]': expected,
          'tools[1]': expected,
          'messages[2][0]': expected,
        });
      },
    );

    it.each([
      {
        label: 'thinking',
        trailingPart: {
          text: 'reasoning',
          thought: true,
          thoughtSignature: 'sig-1',
        },
        expectedBlockType: 'thinking',
      },
      {
        label: 'redacted_thinking',
        trailingPart: {thought: true, thoughtSignature: 'opaque-sig'},
        expectedBlockType: 'redacted_thinking',
      },
    ])(
      'skips a trailing $label block within a turn and marks the preceding block',
      async ({trailingPart, expectedBlockType}) => {
        const sentParams = await sendAndCaptureParams({
          llmRequest: createCacheTestRequest({
            contents: [
              {role: 'user', parts: [{text: 'Question'}]},
              {role: 'model', parts: [{text: 'Answer'}, trailingPart]},
            ],
          }),
        });

        const assistantContent = sentParams.messages[1]?.content;
        expect(Array.isArray(assistantContent)).toBe(true);
        if (Array.isArray(assistantContent)) {
          expect(assistantContent[1]?.type).toBe(expectedBlockType);
          expect('cache_control' in assistantContent[1]).toBe(false);
        }
        expect(collectBreakpoints(sentParams)).toEqual({
          'system[0]': ephemeralDefault,
          'tools[1]': ephemeralDefault,
          'messages[1][0]': ephemeralDefault,
        });
      },
    );

    it.each([
      {
        label: 'thinking-only turn',
        reasoningPart: {
          text: 'internal reasoning',
          thought: true,
          thoughtSignature: 'sig-2',
        },
      },
      {
        label: 'redacted_thinking-only turn',
        reasoningPart: {thought: true, thoughtSignature: 'opaque-sig-2'},
      },
    ])(
      'skips a trailing $label and marks the previous turn',
      async ({reasoningPart}) => {
        const sentParams = await sendAndCaptureParams({
          llmRequest: createCacheTestRequest({
            contents: [
              {role: 'user', parts: [{text: 'Question'}]},
              {role: 'model', parts: [reasoningPart]},
            ],
          }),
        });

        expect(sentParams.messages).toHaveLength(2);
        expect(collectBreakpoints(sentParams)).toEqual({
          'system[0]': ephemeralDefault,
          'tools[1]': ephemeralDefault,
          'messages[0][0]': ephemeralDefault,
        });
      },
    );

    it('skips turns dropped because all parts were unsupported or empty', async () => {
      const sentParams = await sendAndCaptureParams({
        llmRequest: createCacheTestRequest({
          contents: [
            {role: 'user', parts: [{text: 'Question'}]},
            {
              role: 'model',
              parts: [
                {
                  inlineData: {
                    mimeType: 'image/png',
                    data: 'aGVsbG8=',
                  },
                },
              ],
            },
          ],
        }),
      });

      expect(sentParams.messages.map((message) => message.role)).toEqual([
        'user',
      ]);
      expect(collectBreakpoints(sentParams)).toEqual({
        'system[0]': ephemeralDefault,
        'tools[1]': ephemeralDefault,
        'messages[0][0]': ephemeralDefault,
      });
    });

    it('marks breakpoints on the first turn when cacheableContentsTokenCount is undefined', async () => {
      const request = createCacheTestRequest({
        cacheConfig: {minTokens: 5000},
      });
      expect(request.cacheableContentsTokenCount).toBeUndefined();

      const sentParams = await sendAndCaptureParams({llmRequest: request});

      expect(collectBreakpoints(sentParams)).toEqual({
        'system[0]': ephemeralDefault,
        'tools[1]': ephemeralDefault,
        'messages[2][0]': ephemeralDefault,
      });
    });

    it.each([0, 4999])(
      'sends no breakpoints when cacheableContentsTokenCount=%i is below minTokens',
      async (cacheableContentsTokenCount) => {
        const sentParams = await sendAndCaptureParams({
          llmRequest: createCacheTestRequest({
            cacheConfig: {minTokens: 5000},
            cacheableContentsTokenCount,
          }),
        });

        expect(sentParams.system).toBe('You are a helpful assistant');
        expect(collectBreakpoints(sentParams)).toEqual({});
      },
    );

    it.each([5000, 6000])(
      'sends breakpoints when cacheableContentsTokenCount=%i meets minTokens',
      async (cacheableContentsTokenCount) => {
        const sentParams = await sendAndCaptureParams({
          llmRequest: createCacheTestRequest({
            cacheConfig: {minTokens: 5000},
            cacheableContentsTokenCount,
          }),
        });

        expect(collectBreakpoints(sentParams)).toEqual({
          'system[0]': ephemeralDefault,
          'tools[1]': ephemeralDefault,
          'messages[2][0]': ephemeralDefault,
        });
      },
    );

    it('does not mutate the caller LlmRequest when applying cache breakpoints', async () => {
      const request = createCacheTestRequest({cacheConfig: {ttlSeconds: 3600}});
      const snapshot = structuredClone(request);

      await sendAndCaptureParams({llmRequest: request});

      expect(request).toEqual(snapshot);
    });

    const testImagePart = {
      inlineData: {mimeType: 'image/png', data: 'aGVsbG8='},
    };

    async function runAgentCacheParams({
      turnCount,
      staticInstruction = 'Static baseline',
    }: {
      turnCount: 0 | 2 | 3;
      staticInstruction?: ContentUnion;
    }): Promise<Anthropic.MessageCreateParams> {
      const llm = new AnthropicLlm({model: 'claude-sonnet-5-5'});
      mockMessagesCreate.mockReset();
      mockMessagesCreate.mockResolvedValueOnce(
        createSampleAnthropicMessage({model: llm.model}),
      );
      const events = (
        [
          ['user', 'user', 'Turn 1'],
          ['cachedAgent', 'model', 'Reply 1'],
          ['user', 'user', 'Turn 2'],
        ] as const
      )
        .slice(0, turnCount)
        .map(([author, role, text], i) =>
          createEvent({
            invocationId: `i${i + 1}`,
            author,
            content: {role, parts: [{text}]},
          }),
        );
      const agent = new LlmAgent({
        name: 'cachedAgent',
        model: llm,
        staticInstruction,
        instruction: 'Dynamic guidance',
        tools: [
          new FunctionTool({
            name: 'lookupPolicy',
            description: 'Look up policy.',
            execute: () => 'ok',
          }),
        ],
        disallowTransferToParent: true,
        disallowTransferToPeers: true,
      });
      const ctx = new InvocationContext({
        invocationId: 'inv-cache-agent',
        agent,
        session: createSession({
          id: 'sess-cache',
          appName: 'cache-app',
          userId: 'user-1',
          events,
        }),
        contextCacheConfig: {},
        pluginManager: new PluginManager([]),
      });
      for await (const _event of agent.runAsync(ctx)) {
        // Consume all emitted events.
      }
      expect(mockMessagesCreate).toHaveBeenCalledTimes(1);
      return mockMessagesCreate.mock.calls[0]?.[0];
    }

    it.each([
      {
        label: 'mid-conversation dynamic instruction',
        turnCount: 3 as const,
        expectedRoles: ['user', 'assistant', 'user', 'user'],
        messageBreakpoint: 'messages[1][0]',
      },
      {
        label: 'trailing dynamic instruction after model turn',
        turnCount: 2 as const,
        expectedRoles: ['user', 'assistant', 'user'],
        messageBreakpoint: 'messages[1][0]',
      },
      {
        label: 'transient-only contents',
        turnCount: 0 as const,
        expectedRoles: ['user'],
      },
      {
        label: 'multimodal staticInstruction paired with dynamic instruction',
        staticInstruction: {
          role: 'user',
          parts: [{text: 'Static baseline'}, testImagePart],
        },
        turnCount: 3 as const,
        expectedRoles: ['user', 'user', 'user', 'assistant', 'user'],
        messageBreakpoint: 'messages[0][1]',
      },
    ])(
      'excludes transient dynamic instructions from message breakpoints for $label',
      async ({
        staticInstruction,
        turnCount,
        expectedRoles,
        messageBreakpoint,
      }) => {
        const sentParams = await runAgentCacheParams({
          staticInstruction,
          turnCount,
        });
        expect(sentParams.messages.map((m) => m.role)).toEqual(expectedRoles);
        expect(collectBreakpoints(sentParams)).toEqual({
          'system[0]': ephemeralDefault,
          'tools[0]': ephemeralDefault,
          ...(messageBreakpoint ? {[messageBreakpoint]: ephemeralDefault} : {}),
        });
      },
    );

    it.each([false, true])(
      'excludes trailing LoadArtifactsTool content after a dropped turn (frozenRequest=%s)',
      async (freezeRequest) => {
        const session = createSession({
          id: 'sess-artifacts',
          appName: 'cache-app',
          userId: 'user-1',
        });
        const scopedArtifacts = new ScopedArtifactService(
          new InMemoryArtifactService(),
          session.appName,
          session.userId,
          session.id,
        );
        await scopedArtifacts.saveArtifact({
          filename: 'notes.txt',
          artifact: {text: 'artifact notes'},
        });
        const ctx = new InvocationContext({
          invocationId: 'inv-artifacts',
          session,
          artifactService: scopedArtifacts,
          pluginManager: new PluginManager([]),
        });
        const callBase = {id: 'call-load', name: 'load_artifacts'};
        const responsePart = {
          functionResponse: {
            ...callBase,
            response: {artifact_names: ['notes.txt']},
          },
        };
        const request = createCacheTestRequest({
          contents: [
            {role: 'user', parts: [{text: 'Load notes'}]},
            {role: 'model', parts: [testImagePart]},
            {role: 'model', parts: [{functionCall: {...callBase, args: {}}}]},
            {role: 'user', parts: [responsePart]},
          ],
        });
        if (freezeRequest) {
          Object.freeze(request);
        }

        await LOAD_ARTIFACTS.processLlmRequest({
          toolContext: new Context({invocationContext: ctx}),
          llmRequest: request,
        });
        const sentParams = await sendAndCaptureParams({llmRequest: request});

        const roles = sentParams.messages.map((m) => m.role);
        expect(roles).toEqual(['user', 'assistant', 'user', 'user']);
        expect(collectBreakpoints(sentParams)).toEqual({
          'system[0]': ephemeralDefault,
          'tools[2]': ephemeralDefault,
          'messages[2][0]': ephemeralDefault,
        });
      },
    );
  });
});
