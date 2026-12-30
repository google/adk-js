/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  ComputerUseTool,
  Context,
  type ContextCacheConfig,
  createCacheMetadata,
  createContextCacheConfig,
  createSession,
  EVAL_CLIENT_LABEL,
  Gemini,
  GeminiContextCacheManager,
  geminiInitParams,
  GeminiParams,
  GoogleLLMVariant,
  InMemoryRunner,
  InputValidationError,
  InvocationContext,
  LlmAgent,
  LLMRegistry,
  LlmRequest,
  LlmResponse,
  PluginManager,
  runWithClientLabel,
  StreamingMode,
  version,
} from '@google/adk';
import {
  ApiError,
  BlockedReason,
  type CallableTool,
  type Content,
  type ContentUnion,
  Environment,
  FinishReason,
  FunctionCallingConfigMode,
  type GenerateContentConfig,
  GenerateContentResponse,
  GoogleGenAI,
  HttpOptions,
  Language,
  Modality,
  Part,
  type SpeechConfig,
  type Tool,
  type ToolConfig,
  type ToolUnion,
  Type,
} from '@google/genai';
import {context, trace} from '@opentelemetry/api';
import {AsyncLocalStorageContextManager} from '@opentelemetry/context-async-hooks';
import {
  BasicTracerProvider,
  InMemorySpanExporter,
  SimpleSpanProcessor,
} from '@opentelemetry/sdk-trace-base';
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from 'vitest';
import {generateCacheFingerprint} from '../../src/models/gemini_context_cache_manager.js';
import {
  buildRequestLog,
  RESOURCE_EXHAUSTED_POSSIBLE_FIX_MESSAGE,
  sanitizeForJson,
  type SanitizeForJsonOptions,
} from '../../src/models/google_llm.js';
import {
  getLogger,
  type Logger,
  logger,
  LogLevel,
  setLogger,
  setLogLevel,
} from '../../src/utils/logger.js';
import {GeminiStreamingResponseAggregator} from '../../src/utils/streaming_utils.js';

vi.mock('@google/genai', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@google/genai')>();
  return {
    ...actual,
    GoogleGenAI: vi.fn().mockImplementation(function (options) {
      return {
        apiClient: {
          clientOptions: {
            httpOptions: options.httpOptions,
          },
        },
        models: {
          generateContentStream: vi.fn(),
          generateContent: vi.fn(),
        },
        caches: {
          create: vi.fn(),
          delete: vi.fn().mockResolvedValue({}),
        },
        interactions: {
          create: vi.fn(),
        },
        live: {
          connect: vi.fn().mockResolvedValue({
            sendClientContent: vi.fn(),
            sendToolResponse: vi.fn(),
            sendRealtimeInput: vi.fn(),
            close: vi.fn(),
          }),
        },
        vertexai:
          options.vertexai ??
          (['true', '1'].includes(
            process.env['GOOGLE_GENAI_USE_ENTERPRISE'] ?? '',
          ) ||
            ['true', '1'].includes(
              process.env['GOOGLE_GENAI_USE_VERTEXAI'] ?? '',
            )),
      };
    }),
  };
});

class TestGemini extends Gemini {
  constructor(params: GeminiParams) {
    super(params);
  }
  getTrackingHeaders(): Record<string, string> {
    return this.trackingHeaders;
  }
}

describe('GoogleLlm', () => {
  const clearEnv = () => {
    delete process.env['GOOGLE_CLOUD_PROJECT'];
    delete process.env['GOOGLE_CLOUD_LOCATION'];
    delete process.env['GOOGLE_GENAI_API_KEY'];
    delete process.env['GOOGLE_API_KEY'];
    delete process.env['GEMINI_API_KEY'];
    delete process.env['GOOGLE_GENAI_USE_VERTEXAI'];
    delete process.env['GOOGLE_GENAI_USE_ENTERPRISE'];
    delete process.env['GOOGLE_CLOUD_AGENT_ENGINE_ID'];
  };

  beforeEach(clearEnv);
  afterEach(clearEnv);

  it('should throw error if apiKey is missing in constructor', () => {
    expect(() => new TestGemini({model: 'gemini-1.5-flash'})).toThrow(
      /API key must be provided/,
    );
  });

  it('should construct with only GOOGLE_API_KEY set', () => {
    // GOOGLE_API_KEY used to be absent from the Gemini-path order entirely, so
    // setting only it failed at construction rather than picking the key up.
    process.env['GOOGLE_API_KEY'] = 'google-api-key';
    expect(() => new TestGemini({model: 'gemini-1.5-flash'})).not.toThrow();
  });

  it('should set tracking headers correctly when GOOGLE_CLOUD_AGENT_ENGINE_ID is not set', () => {
    const llm = new TestGemini({apiKey: 'test-key'});
    const headers = llm.getTrackingHeaders();
    const expectedValue = `google-adk/${version} gl-typescript/${process.version}`;
    expect(headers['x-goog-api-client']).toEqual(expectedValue);
    expect(headers['user-agent']).toEqual(expectedValue);
  });

  it('should set tracking headers correctly when GOOGLE_CLOUD_AGENT_ENGINE_ID is set', () => {
    process.env['GOOGLE_CLOUD_AGENT_ENGINE_ID'] = 'test-engine';
    const llm = new TestGemini({apiKey: 'test-key'});
    const headers = llm.getTrackingHeaders();
    const expectedValue = `google-adk/${
      version
    }+remote_reasoning_engine gl-typescript/${process.version}`;
    expect(headers['x-goog-api-client']).toEqual(expectedValue);
    expect(headers['user-agent']).toEqual(expectedValue);
  });

  it('should initialize apiClient with merged tracking headers and user headers', () => {
    const userHeaders = {'x-custom-header': 'custom-value'};
    const llm = new TestGemini({apiKey: 'test-key', headers: userHeaders});
    const options = llm.apiClient['apiClient']['clientOptions'][
      'httpOptions'
    ] as HttpOptions;

    expect(options).toBeDefined();
    expect(options.headers!['x-custom-header']).toEqual('custom-value');
    expect(options.headers!['x-goog-api-client']).toContain('google-adk/');
  });

  it('should store retryOptions and forward them on apiClient httpOptions', () => {
    const retryOptions = {initialDelay: 1, attempts: 2};
    const llm = new Gemini({apiKey: 'test-key', retryOptions});
    const spy = vi.mocked(GoogleGenAI);
    spy.mockClear();

    expect(llm.retryOptions).toEqual(retryOptions);
    expect(llm.apiClient).toBeDefined();
    expect(spy).toHaveBeenCalledWith(
      expect.objectContaining({
        httpOptions: expect.objectContaining({
          retryOptions,
        }),
      }),
    );
  });

  it('stores speechConfig when provided and leaves it undefined when omitted', () => {
    const speechConfig: SpeechConfig = {
      voiceConfig: {
        prebuiltVoiceConfig: {
          voiceName: 'Kore',
        },
      },
    };
    const configured = new Gemini({apiKey: 'test-key', speechConfig});
    const unconfigured = new Gemini({apiKey: 'test-key'});

    expect(configured.speechConfig).toEqual(speechConfig);
    expect(unconfigured.speechConfig).toBeUndefined();
  });

  it('should initialize liveApiClient with only tracking headers and apiVersion', () => {
    const userHeaders = {'x-custom-header': 'should-not-be-here'};
    const llm = new TestGemini({apiKey: 'test-key', headers: userHeaders});
    const liveOptions = llm.liveApiClient['apiClient']['clientOptions'][
      'httpOptions'
    ] as HttpOptions;

    expect(liveOptions).toBeDefined();
    expect(liveOptions.headers).toBeDefined();
    expect(liveOptions.headers!['x-custom-header']).toBeUndefined();
    expect(liveOptions.headers!['x-goog-api-client']).toContain('google-adk/');
    expect(liveOptions.apiVersion).toBeDefined();
  });

  it('should respect configured location for Vertex AI liveApiClient', () => {
    const llm = new TestGemini({
      model: 'projects/p/locations/us-central1/models/gemini-2.5-flash',
      vertexai: true,
      project: 'p',
      location: 'us-central1',
    });

    const spy = vi.mocked(GoogleGenAI);
    spy.mockClear();

    const client = llm.liveApiClient;
    expect(client).toBeDefined();

    expect(spy).toHaveBeenCalledWith(
      expect.objectContaining({
        vertexai: true,
        project: 'p',
        location: 'us-central1',
      }),
    );
  });

  describe('generateContentAsync streaming parallel function calls', () => {
    function makeStreamingChunk(
      parts: Record<string, unknown>[],
    ): GenerateContentResponse {
      const response = new GenerateContentResponse();
      response.candidates = [
        {
          content: {
            role: 'model',
            parts: parts as Part[],
          },
        },
      ];
      return response;
    }

    class GeminiWithStreamingChunks extends Gemini {
      private readonly _chunks: GenerateContentResponse[];

      constructor(chunks: GenerateContentResponse[]) {
        super({apiKey: 'test-key'});
        this._chunks = chunks;
      }

      override get apiClient(): GoogleGenAI {
        const chunks = this._chunks;
        return {
          models: {
            generateContentStream: async function () {
              return (async function* () {
                for (const chunk of chunks) {
                  yield chunk;
                }
              })();
            },
          },
          vertexai: false,
        } as unknown as GoogleGenAI;
      }
    }

    it('should emit parallel calls as one response, keeping the signature only on the first call', async () => {
      const signature = 'test-thought-signature-abc123';

      // Gemini streams parallel calls one per chunk and signs only the first.
      const gemini = new GeminiWithStreamingChunks([
        makeStreamingChunk([
          {
            functionCall: {name: 'tool_a', args: {q: '1'}},
            thoughtSignature: signature,
          },
        ]),
        makeStreamingChunk([{functionCall: {name: 'tool_b', args: {q: '2'}}}]),
        makeStreamingChunk([{functionCall: {name: 'tool_c', args: {q: '3'}}}]),
      ]);
      const request: LlmRequest = {
        contents: [{role: 'user', parts: [{text: 'do stuff'}]}],
        config: {},
        liveConnectConfig: {},
        toolsDict: {},
      };

      const responses = [];
      for await (const response of gemini.generateContentAsync(request, true)) {
        responses.push(response);
      }

      const functionCallResponses = responses.filter((r) =>
        r.content?.parts?.some((p) => p.functionCall),
      );
      expect(functionCallResponses).toHaveLength(1);
      expect(functionCallResponses[0].partial).toBeFalsy();
      expect(
        functionCallResponses[0].content!.parts!.map((p) => [
          p.functionCall?.name,
          p.thoughtSignature,
        ]),
      ).toEqual([
        ['tool_a', signature],
        ['tool_b', undefined],
        ['tool_c', undefined],
      ]);
    });
  });

  describe('geminiInitParams', () => {
    it('should initialize params for Gemini', () => {
      const input = {
        model: 'gemini-1.5-flash',
        apiKey: 'test-key',
      };
      const params = geminiInitParams(input);
      expect(params.model).toBe('gemini-1.5-flash');
      expect(params.apiKey).toBe('test-key');
      expect(params.vertexai).toBe(false);
    });

    it('should use GOOGLE_GENAI_API_KEY env var if apiKey is missing', () => {
      process.env['GOOGLE_GENAI_API_KEY'] = 'env-api-key';
      const input = {
        model: 'gemini-1.5-flash',
      };
      const params = geminiInitParams(input);
      expect(params.apiKey).toBe('env-api-key');
    });

    it('should use GOOGLE_API_KEY env var if apiKey is missing', () => {
      process.env['GOOGLE_API_KEY'] = 'google-api-key';
      const params = geminiInitParams({model: 'gemini-1.5-flash'});
      expect(params.apiKey).toBe('google-api-key');
    });

    it('should prefer GOOGLE_API_KEY over GEMINI_API_KEY', () => {
      // Matches @google/genai and adk-python. The SDK warns "Both ... are set.
      // Using GOOGLE_API_KEY."; adk-js must not then use the other one.
      process.env['GOOGLE_API_KEY'] = 'google-api-key';
      process.env['GEMINI_API_KEY'] = 'gemini-api-key';
      const params = geminiInitParams({model: 'gemini-1.5-flash'});
      expect(params.apiKey).toBe('google-api-key');
    });

    it('should prefer GOOGLE_GENAI_API_KEY over GOOGLE_API_KEY', () => {
      process.env['GOOGLE_GENAI_API_KEY'] = 'genai-api-key';
      process.env['GOOGLE_API_KEY'] = 'google-api-key';
      const params = geminiInitParams({model: 'gemini-1.5-flash'});
      expect(params.apiKey).toBe('genai-api-key');
    });

    it('should return undefined apiKey if missing', () => {
      const input = {
        model: 'gemini-1.5-flash',
      };
      const params = geminiInitParams(input);
      expect(params.apiKey).toBeUndefined();
    });

    it('should initialize params for Vertex AI', () => {
      const input = {
        model: 'gemini-1.5-flash',
        vertexai: true,
        project: 'test-project',
        location: 'us-central1',
      };
      const params = geminiInitParams(input);
      expect(params.vertexai).toBe(true);
      expect(params.project).toBe('test-project');
      expect(params.location).toBe('us-central1');
    });

    it('should use env vars for Vertex AI', () => {
      process.env['GOOGLE_CLOUD_PROJECT'] = 'env-project';
      process.env['GOOGLE_CLOUD_LOCATION'] = 'env-location';
      const input = {
        model: 'gemini-1.5-flash',
        vertexai: true,
      };
      const params = geminiInitParams(input);
      expect(params.project).toBe('env-project');
      expect(params.location).toBe('env-location');
    });

    it('should detect Vertex AI from env var', () => {
      process.env['GOOGLE_GENAI_USE_VERTEXAI'] = 'true';
      process.env['GOOGLE_CLOUD_PROJECT'] = 'env-project';
      process.env['GOOGLE_CLOUD_LOCATION'] = 'env-location';
      const input = {
        model: 'gemini-1.5-flash',
      };
      const params = geminiInitParams(input);
      expect(params.vertexai).toBe(true);
    });

    it('should detect Vertex AI from GOOGLE_GENAI_USE_ENTERPRISE', () => {
      process.env['GOOGLE_GENAI_USE_ENTERPRISE'] = 'true';
      process.env['GOOGLE_CLOUD_PROJECT'] = 'env-project';
      process.env['GOOGLE_CLOUD_LOCATION'] = 'env-location';
      const input = {
        model: 'gemini-1.5-flash',
      };
      const params = geminiInitParams(input);
      expect(params.vertexai).toBe(true);
    });

    it('should not use Vertex AI when GOOGLE_GENAI_USE_ENTERPRISE disables it', () => {
      process.env['GOOGLE_GENAI_USE_ENTERPRISE'] = 'false';
      process.env['GOOGLE_GENAI_USE_VERTEXAI'] = 'true';
      const input = {
        model: 'gemini-1.5-flash',
        apiKey: 'test-key',
      };
      const params = geminiInitParams(input);
      expect(params.vertexai).toBe(false);
    });

    it('should not use Vertex AI when vertexai is explicitly false even if GOOGLE_GENAI_USE_ENTERPRISE is set', () => {
      process.env['GOOGLE_GENAI_USE_ENTERPRISE'] = 'true';
      process.env['GOOGLE_CLOUD_PROJECT'] = 'env-project';
      process.env['GOOGLE_CLOUD_LOCATION'] = 'env-location';
      const params = geminiInitParams({
        model: 'gemini-1.5-flash',
        vertexai: false,
        apiKey: 'test-key',
      });
      expect(params.vertexai).toBe(false);
    });

    it('should not use Vertex AI when vertexai is explicitly false even if GOOGLE_GENAI_USE_VERTEXAI is set', () => {
      process.env['GOOGLE_GENAI_USE_VERTEXAI'] = 'true';
      const params = geminiInitParams({
        model: 'gemini-1.5-flash',
        vertexai: false,
        apiKey: 'test-key',
      });
      expect(params.vertexai).toBe(false);
    });

    it('should throw error if project is missing for Vertex AI', () => {
      const input = {
        model: 'gemini-1.5-flash',
        vertexai: true,
        location: 'us-central1',
      };
      expect(() => geminiInitParams(input)).toThrow(/VertexAI project/);
    });
  });

  it('should use GEMINI_API backend and pass vertexai: false to clients when vertexai is explicitly false and GOOGLE_GENAI_USE_ENTERPRISE is set', () => {
    process.env['GOOGLE_GENAI_USE_ENTERPRISE'] = 'true';
    process.env['GOOGLE_CLOUD_PROJECT'] = 'env-project';
    process.env['GOOGLE_CLOUD_LOCATION'] = 'env-location';

    const spy = vi.mocked(GoogleGenAI);
    spy.mockClear();

    const llm = new TestGemini({
      model: 'gemini-2.5-flash',
      vertexai: false,
      apiKey: 'test-key',
    });

    expect(llm.apiBackend).toBe(GoogleLLMVariant.GEMINI_API);
    expect(llm.liveApiVersion).toBe('v1alpha');
    expect(llm.liveApiClient.vertexai).toBe(false);
    expect(spy).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({
        vertexai: false,
        apiKey: 'test-key',
      }),
    );
    expect(spy).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({
        vertexai: false,
        apiKey: 'test-key',
      }),
    );
  });

  describe('generateContentAsync', () => {
    it('should pass abortSignal to generateContentStream', async () => {
      const llm = new TestGemini({apiKey: 'test-key'});
      const abortController = new AbortController();
      const signal = abortController.signal;

      const mockStreamResult = [
        {candidates: [{content: {parts: [{text: 'response'}]}}]},
      ];

      const generateContentStreamMock = vi
        .fn()
        .mockResolvedValue(mockStreamResult);
      llm.apiClient.models.generateContentStream = generateContentStreamMock;

      const llmRequest = {
        contents: [{role: 'user', parts: [{text: 'hello'}]}],
        liveConnectConfig: {},
        toolsDict: {},
      };

      const generator = llm.generateContentAsync(llmRequest, true, signal);
      await generator.next();

      expect(generateContentStreamMock).toHaveBeenCalledWith(
        expect.objectContaining({
          config: expect.objectContaining({
            abortSignal: signal,
          }),
        }),
      );
    });

    it('should throw error when stream is aborted', async () => {
      const llm = new TestGemini({apiKey: 'test-key'});
      const abortController = new AbortController();
      const signal = abortController.signal;

      const generateContentStreamMock = vi
        .fn()
        .mockImplementation(async function* () {
          yield {candidates: [{content: {parts: [{text: 'response1'}]}}]};
          if (signal.aborted) {
            throw new Error('Aborted');
          }
          yield {candidates: [{content: {parts: [{text: 'response2'}]}}]};
        });
      llm.apiClient.models.generateContentStream = generateContentStreamMock;

      const llmRequest = {
        contents: [{role: 'user', parts: [{text: 'hello'}]}],
        liveConnectConfig: {},
        toolsDict: {},
      };

      const generator = llm.generateContentAsync(llmRequest, true, signal);

      await generator.next();

      abortController.abort();

      await expect(generator.next()).rejects.toThrow('Aborted');
    });

    it('should strip config.labels when calling the Gemini API backend', async () => {
      const llm = new TestGemini({apiKey: 'test-key'});
      const generateContentMock = vi.fn().mockResolvedValue({
        candidates: [{content: {parts: [{text: 'response'}]}}],
      });
      llm.apiClient.models.generateContent = generateContentMock;

      const llmRequest: LlmRequest = {
        contents: [{role: 'user', parts: [{text: 'hello'}]}],
        config: {labels: {env: 'prod'}},
        liveConnectConfig: {},
        toolsDict: {},
      };

      for await (const _ of llm.generateContentAsync(llmRequest, false)) {
        // consume response
      }

      expect(llm.apiBackend).toBe(GoogleLLMVariant.GEMINI_API);
      expect(llmRequest.config?.labels).toBeUndefined();
      expect(generateContentMock).toHaveBeenCalledWith(
        expect.objectContaining({
          config: expect.objectContaining({
            labels: undefined,
          }),
        }),
      );
    });

    it('should preserve config.labels when calling the Vertex AI backend', async () => {
      const llm = new TestGemini({
        vertexai: true,
        project: 'test-project',
        location: 'us-central1',
      });
      const generateContentMock = vi.fn().mockResolvedValue({
        candidates: [{content: {parts: [{text: 'response'}]}}],
      });
      llm.apiClient.models.generateContent = generateContentMock;

      const llmRequest: LlmRequest = {
        contents: [{role: 'user', parts: [{text: 'hello'}]}],
        config: {labels: {env: 'prod'}},
        liveConnectConfig: {},
        toolsDict: {},
      };

      for await (const _ of llm.generateContentAsync(llmRequest, false)) {
        // consume response
      }

      expect(llm.apiBackend).toBe(GoogleLLMVariant.VERTEX_AI);
      expect(llmRequest.config?.labels).toEqual({env: 'prod'});
      expect(generateContentMock).toHaveBeenCalledWith(
        expect.objectContaining({
          config: expect.objectContaining({
            labels: {env: 'prod'},
          }),
        }),
      );
    });

    it('should strip displayName from fileData and inlineData when calling the Gemini API backend', async () => {
      const llm = new TestGemini({apiKey: 'test-key'});
      const generateContentMock = vi.fn().mockResolvedValue({
        candidates: [{content: {parts: [{text: 'response'}]}}],
      });
      llm.apiClient.models.generateContent = generateContentMock;

      const originalFileData = {
        fileUri: 'gs://bucket/file.pdf',
        mimeType: 'application/pdf',
        displayName: 'My Test PDF',
      };
      const originalInlineData = {
        data: 'c29tZV9ieXRlcw==',
        mimeType: 'image/png',
        displayName: 'My Test Image',
      };

      const llmRequest: LlmRequest = {
        contents: [
          {
            role: 'user',
            parts: [
              {
                fileData: originalFileData,
              },
              {
                inlineData: originalInlineData,
              },
            ],
          },
        ],
        config: {labels: {env: 'prod'}},
        liveConnectConfig: {},
        toolsDict: {},
      };

      for await (const _ of llm.generateContentAsync(llmRequest, false)) {
        // consume response
      }

      expect(llm.apiBackend).toBe(GoogleLLMVariant.GEMINI_API);
      const parts = llmRequest.contents?.[0]?.parts;
      expect(parts?.[0]?.fileData?.displayName).toBeUndefined();
      expect(parts?.[1]?.inlineData?.displayName).toBeUndefined();
      expect(originalFileData.displayName).toBe('My Test PDF');
      expect(originalInlineData.displayName).toBe('My Test Image');
      expect(parts?.[0]?.fileData).not.toBe(originalFileData);
      expect(parts?.[1]?.inlineData).not.toBe(originalInlineData);
      expect(llmRequest.config?.labels).toBeUndefined();
      expect(generateContentMock).toHaveBeenCalledWith(
        expect.objectContaining({
          contents: expect.arrayContaining([
            expect.objectContaining({
              parts: expect.arrayContaining([
                expect.objectContaining({
                  fileData: expect.objectContaining({
                    fileUri: 'gs://bucket/file.pdf',
                    mimeType: 'application/pdf',
                    displayName: undefined,
                  }),
                }),
                expect.objectContaining({
                  inlineData: expect.objectContaining({
                    data: 'c29tZV9ieXRlcw==',
                    mimeType: 'image/png',
                    displayName: undefined,
                  }),
                }),
              ]),
            }),
          ]),
        }),
      );
    });

    it('should preserve displayName on fileData and inlineData when calling the Vertex AI backend', async () => {
      const llm = new TestGemini({
        vertexai: true,
        project: 'test-project',
        location: 'us-central1',
      });
      const generateContentMock = vi.fn().mockResolvedValue({
        candidates: [{content: {parts: [{text: 'response'}]}}],
      });
      llm.apiClient.models.generateContent = generateContentMock;

      const llmRequest: LlmRequest = {
        contents: [
          {
            role: 'user',
            parts: [
              {
                fileData: {
                  fileUri: 'gs://bucket/file.pdf',
                  mimeType: 'application/pdf',
                  displayName: 'My Test PDF',
                },
              },
              {
                inlineData: {
                  data: 'c29tZV9ieXRlcw==',
                  mimeType: 'image/png',
                  displayName: 'My Test Image',
                },
              },
            ],
          },
        ],
        config: {labels: {env: 'prod'}},
        liveConnectConfig: {},
        toolsDict: {},
      };

      for await (const _ of llm.generateContentAsync(llmRequest, false)) {
        // consume response
      }

      expect(llm.apiBackend).toBe(GoogleLLMVariant.VERTEX_AI);
      const parts = llmRequest.contents?.[0]?.parts;
      expect(parts?.[0]?.fileData?.displayName).toBe('My Test PDF');
      expect(parts?.[1]?.inlineData?.displayName).toBe('My Test Image');
      expect(llmRequest.config?.labels).toEqual({env: 'prod'});
      expect(generateContentMock).toHaveBeenCalledWith(
        expect.objectContaining({
          contents: expect.arrayContaining([
            expect.objectContaining({
              parts: expect.arrayContaining([
                expect.objectContaining({
                  fileData: expect.objectContaining({
                    displayName: 'My Test PDF',
                  }),
                }),
                expect.objectContaining({
                  inlineData: expect.objectContaining({
                    displayName: 'My Test Image',
                  }),
                }),
              ]),
            }),
          ]),
        }),
      );
    });

    it('should merge tracking headers into custom httpOptions headers in non-streaming requests', async () => {
      const llm = new TestGemini({apiKey: 'test-key'});
      const trackingHeaders = llm.getTrackingHeaders();
      const customHeaders: Record<string, string> = {
        'custom-header': 'custom-value',
      };
      for (const [key, value] of Object.entries(trackingHeaders)) {
        customHeaders[key] = `custom ${value}`;
      }
      const generateContentMock = vi.fn().mockResolvedValue({
        candidates: [{content: {parts: [{text: 'response'}]}}],
      });
      llm.apiClient.models.generateContent = generateContentMock;

      const llmRequest: LlmRequest = {
        contents: [{role: 'user', parts: [{text: 'hello'}]}],
        config: {httpOptions: {headers: {...customHeaders}}},
        liveConnectConfig: {},
        toolsDict: {},
      };

      const responses: LlmResponse[] = [];
      for await (const response of llm.generateContentAsync(
        llmRequest,
        false,
      )) {
        responses.push(response);
      }

      const expectedTrackingHeaders = Object.fromEntries(
        Object.entries(trackingHeaders).map(([key, value]) => [
          key,
          `${value} custom`,
        ]),
      );
      expect(responses).toHaveLength(1);
      expect(generateContentMock).toHaveBeenCalledWith(
        expect.objectContaining({
          config: expect.objectContaining({
            httpOptions: {
              headers: {
                'custom-header': 'custom-value',
                ...expectedTrackingHeaders,
              },
            },
          }),
        }),
      );
    });

    it('should merge tracking headers into custom httpOptions headers in streaming requests', async () => {
      const llm = new TestGemini({apiKey: 'test-key'});
      const trackingHeaders = llm.getTrackingHeaders();
      const generateContentStreamMock = vi
        .fn()
        .mockResolvedValue([
          {candidates: [{content: {parts: [{text: 'Hello'}]}}]},
        ]);
      llm.apiClient.models.generateContentStream = generateContentStreamMock;

      const llmRequest: LlmRequest = {
        contents: [{role: 'user', parts: [{text: 'hello'}]}],
        config: {httpOptions: {headers: {'custom-header': 'custom-value'}}},
        liveConnectConfig: {},
        toolsDict: {},
      };

      const responses: LlmResponse[] = [];
      for await (const response of llm.generateContentAsync(llmRequest, true)) {
        responses.push(response);
      }

      expect(responses).toHaveLength(2);
      expect(generateContentStreamMock).toHaveBeenCalledWith(
        expect.objectContaining({
          config: expect.objectContaining({
            httpOptions: {
              headers: {
                'custom-header': 'custom-value',
                ...trackingHeaders,
              },
            },
          }),
        }),
      );
    });

    it.each([true, false])(
      'should patch tracking headers when config.httpOptions is undefined (stream=%s)',
      async (stream) => {
        const llm = new TestGemini({apiKey: 'test-key'});
        const trackingHeaders = llm.getTrackingHeaders();
        const responseChunk = {
          candidates: [{content: {parts: [{text: 'response'}]}}],
        };
        const generateContentMock = vi.fn().mockResolvedValue(responseChunk);
        const generateContentStreamMock = vi
          .fn()
          .mockResolvedValue([responseChunk]);
        llm.apiClient.models.generateContent = generateContentMock;
        llm.apiClient.models.generateContentStream = generateContentStreamMock;

        const llmRequest: LlmRequest = {
          contents: [{role: 'user', parts: [{text: 'hello'}]}],
          config: {},
          liveConnectConfig: {},
          toolsDict: {},
        };

        const responses: LlmResponse[] = [];
        for await (const response of llm.generateContentAsync(
          llmRequest,
          stream,
        )) {
          responses.push(response);
        }

        expect(responses).toHaveLength(stream ? 2 : 1);
        const targetMock = stream
          ? generateContentStreamMock
          : generateContentMock;
        expect(targetMock).toHaveBeenCalledTimes(1);
        expect(targetMock).toHaveBeenCalledWith(
          expect.objectContaining({
            config: expect.objectContaining({
              httpOptions: {
                headers: trackingHeaders,
              },
            }),
          }),
        );
      },
    );

    it('should preserve constructor tracking headers alongside ADK labels and combine per-request headers without duplicating non-tracking headers', async () => {
      const spy = vi.mocked(GoogleGenAI);
      spy.mockClear();
      const llm = new TestGemini({
        apiKey: 'test-key',
        headers: {
          'x-custom-header': 'client-value',
          'User-Agent': 'ctor-agent/1.0',
          'X-Goog-Api-Client': 'ctor-client/1.0',
        },
      });
      const baseTracking = llm.getTrackingHeaders();
      const generateContentMock = vi.fn().mockResolvedValue({
        candidates: [{content: {parts: [{text: 'response'}]}}],
      });
      llm.apiClient.models.generateContent = generateContentMock;

      expect(spy).toHaveBeenCalledWith(
        expect.objectContaining({
          httpOptions: {
            headers: {
              'x-custom-header': 'client-value',
              'x-goog-api-client': `${baseTracking['x-goog-api-client']} ctor-client/1.0`,
              'user-agent': `${baseTracking['user-agent']} ctor-agent/1.0`,
            },
          },
        }),
      );

      const defaultRequest: LlmRequest = {
        contents: [{role: 'user', parts: [{text: 'hello'}]}],
        config: {},
        liveConnectConfig: {},
        toolsDict: {},
      };
      for await (const _ of llm.generateContentAsync(defaultRequest, false)) {
        // consume response
      }

      expect(generateContentMock).toHaveBeenLastCalledWith(
        expect.objectContaining({
          config: expect.objectContaining({
            httpOptions: {
              headers: {
                'x-goog-api-client': `${baseTracking['x-goog-api-client']} ctor-client/1.0`,
                'user-agent': `${baseTracking['user-agent']} ctor-agent/1.0`,
              },
            },
          }),
        }),
      );

      const overrideRequest: LlmRequest = {
        contents: [{role: 'user', parts: [{text: 'hello'}]}],
        config: {
          httpOptions: {
            headers: {
              'x-custom-header': 'request-value',
              'user-agent': 'req-agent/2.0',
              'x-goog-api-client': 'req-client/2.0',
            },
          },
        },
        liveConnectConfig: {},
        toolsDict: {},
      };
      for await (const _ of llm.generateContentAsync(overrideRequest, false)) {
        // consume response
      }

      expect(generateContentMock).toHaveBeenLastCalledWith(
        expect.objectContaining({
          config: expect.objectContaining({
            httpOptions: {
              headers: {
                'x-custom-header': 'request-value',
                'x-goog-api-client': `${baseTracking['x-goog-api-client']} ctor-client/1.0 req-client/2.0`,
                'user-agent': `${baseTracking['user-agent']} ctor-agent/1.0 req-agent/2.0`,
              },
            },
          }),
        }),
      );
    });

    it('evaluates dynamic client labels per request after apiClient is initialized', async () => {
      const llm = new TestGemini({apiKey: 'test-key'});
      const generateContentMock = vi.fn().mockResolvedValue({
        candidates: [{content: {parts: [{text: 'response'}]}}],
      });
      llm.apiClient.models.generateContent = generateContentMock;

      const buildRequest = (): LlmRequest => ({
        contents: [{role: 'user', parts: [{text: 'hello'}]}],
        config: {},
        liveConnectConfig: {},
        toolsDict: {},
      });

      await runWithClientLabel(EVAL_CLIENT_LABEL, async () => {
        for await (const _ of llm.generateContentAsync(buildRequest(), false)) {
          // Consume response.
        }
      });

      expect(generateContentMock).toHaveBeenNthCalledWith(
        1,
        expect.objectContaining({
          config: expect.objectContaining({
            httpOptions: {
              headers: {
                'x-goog-api-client': expect.stringContaining(EVAL_CLIENT_LABEL),
                'user-agent': expect.stringContaining(EVAL_CLIENT_LABEL),
              },
            },
          }),
        }),
      );

      for await (const _ of llm.generateContentAsync(buildRequest(), false)) {
        // Consume response.
      }

      expect(generateContentMock).toHaveBeenNthCalledWith(
        2,
        expect.objectContaining({
          config: expect.objectContaining({
            httpOptions: {
              headers: {
                'x-goog-api-client':
                  expect.not.stringContaining(EVAL_CLIENT_LABEL),
                'user-agent': expect.not.stringContaining(EVAL_CLIENT_LABEL),
              },
            },
          }),
        }),
      );
    });

    it('should honor overridden trackingHeaders on a Gemini subclass in generateContentAsync', async () => {
      class SubclassGemini extends Gemini {
        protected override get trackingHeaders(): Record<string, string> {
          return {
            'x-goog-api-client': 'subclass-client/1.0',
            'user-agent': 'subclass-agent/1.0',
          };
        }
      }

      const spy = vi.mocked(GoogleGenAI);
      spy.mockClear();
      const llm = new SubclassGemini({
        apiKey: 'test-key',
        headers: {'User-Agent': 'ctor-agent/1.0'},
      });
      const generateContentMock = vi.fn().mockResolvedValue({
        candidates: [{content: {parts: [{text: 'response'}]}}],
      });
      llm.apiClient.models.generateContent = generateContentMock;

      expect(spy).toHaveBeenCalledWith(
        expect.objectContaining({
          httpOptions: {
            headers: {
              'x-goog-api-client': 'subclass-client/1.0',
              'user-agent': 'subclass-agent/1.0 ctor-agent/1.0',
            },
          },
        }),
      );

      const llmRequest: LlmRequest = {
        contents: [{role: 'user', parts: [{text: 'hello'}]}],
        config: {
          httpOptions: {
            headers: {'user-agent': 'req-agent/2.0'},
          },
        },
        liveConnectConfig: {},
        toolsDict: {},
      };
      for await (const _ of llm.generateContentAsync(llmRequest, false)) {
        // consume response
      }

      expect(generateContentMock).toHaveBeenCalledWith(
        expect.objectContaining({
          config: expect.objectContaining({
            httpOptions: {
              headers: {
                'x-goog-api-client': 'subclass-client/1.0',
                'user-agent': 'subclass-agent/1.0 ctor-agent/1.0 req-agent/2.0',
              },
            },
          }),
        }),
      );
    });

    describe('stream cleanup on early exit and errors', () => {
      afterEach(() => {
        vi.restoreAllMocks();
      });

      function makeTextRequest(): LlmRequest {
        return {
          contents: [{role: 'user', parts: [{text: 'hello'}]}],
          liveConnectConfig: {},
          toolsDict: {},
        };
      }

      function createMockInteractionsGemini(
        createFn: () => Promise<unknown>,
      ): Gemini {
        const llm = new Gemini({apiKey: 'test-key', useInteractionsApi: true});
        const mockClient = {
          interactions: {create: createFn},
          vertexai: false,
        };
        // Partial fake of the @google/genai GoogleGenAI client for interactions tests.
        Object.defineProperty(llm, 'apiClient', {
          get: () => mockClient as unknown as GoogleGenAI,
        });
        return llm;
      }

      it('awaits return(undefined) on an AsyncGenerator stream when consumer breaks early', async () => {
        const llm = new TestGemini({apiKey: 'test-key'});
        let cleanedUp = false;
        const returnSpy = vi.fn(async () => {
          await Promise.resolve();
          cleanedUp = true;
          return {value: undefined, done: true as const};
        });
        const streamGenerator: AsyncGenerator<
          GenerateContentResponse,
          void,
          void
        > = {
          next: vi
            .fn()
            .mockResolvedValueOnce({
              value: {
                candidates: [{content: {role: 'model', parts: [{text: 'a'}]}}],
              },
              done: false,
            })
            .mockResolvedValueOnce({
              value: {
                candidates: [{content: {role: 'model', parts: [{text: 'b'}]}}],
              },
              done: false,
            }),
          return: returnSpy,
          throw: async (error: unknown) => {
            throw error;
          },
          [Symbol.asyncIterator]() {
            return this;
          },
        };
        llm.apiClient.models.generateContentStream = vi
          .fn()
          .mockResolvedValue(streamGenerator);

        for await (const _response of llm.generateContentAsync(
          makeTextRequest(),
          true,
        )) {
          break;
        }

        expect(returnSpy).toHaveBeenCalledTimes(1);
        expect(returnSpy).toHaveBeenCalledWith(undefined);
        expect(cleanedUp).toBe(true);
      });

      it('awaits return(undefined) on an AsyncGenerator stream when next() rejects', async () => {
        const llm = new TestGemini({apiKey: 'test-key'});
        let cleanedUp = false;
        const returnSpy = vi.fn(async () => {
          await Promise.resolve();
          cleanedUp = true;
          return {value: undefined, done: true as const};
        });
        const streamGenerator: AsyncGenerator<
          GenerateContentResponse,
          void,
          void
        > = {
          next: async () => {
            throw new Error('stream next failed');
          },
          return: returnSpy,
          throw: async (error: unknown) => {
            throw error;
          },
          [Symbol.asyncIterator]() {
            return this;
          },
        };
        llm.apiClient.models.generateContentStream = vi
          .fn()
          .mockResolvedValue(streamGenerator);

        await expect(
          (async () => {
            for await (const _response of llm.generateContentAsync(
              makeTextRequest(),
              true,
            )) {
              // Unreachable because next() rejects.
            }
          })(),
        ).rejects.toThrow('stream next failed');

        expect(returnSpy).toHaveBeenCalledTimes(1);
        expect(returnSpy).toHaveBeenCalledWith(undefined);
        expect(cleanedUp).toBe(true);
      });

      it('forwards early break to aggregator.processResponse via yield* and closes the outer stream', async () => {
        const llm = new TestGemini({apiKey: 'test-key'});
        let streamCleanedUp = false;
        let aggregatorCleanedUp = false;
        const streamReturnSpy = vi.fn(async () => {
          await Promise.resolve();
          streamCleanedUp = true;
          return {value: undefined, done: true as const};
        });
        const aggregatorReturnSpy = vi.fn(async () => {
          await Promise.resolve();
          aggregatorCleanedUp = true;
          return {value: undefined, done: true as const};
        });
        vi.spyOn(
          GeminiStreamingResponseAggregator.prototype,
          'processResponse',
        ).mockImplementation(() => ({
          next: vi
            .fn()
            .mockResolvedValueOnce({
              value: {
                content: {role: 'model', parts: [{text: 'chunk-1'}]},
                partial: true,
              },
              done: false,
            })
            .mockResolvedValueOnce({
              value: {
                content: {role: 'model', parts: [{text: 'chunk-2'}]},
                partial: false,
              },
              done: false,
            }),
          return: aggregatorReturnSpy,
          throw: async (error: unknown) => {
            throw error;
          },
          [Symbol.asyncIterator]() {
            return this;
          },
        }));

        const streamGenerator: AsyncGenerator<
          GenerateContentResponse,
          void,
          void
        > = {
          next: vi
            .fn()
            .mockResolvedValueOnce({
              value: {
                candidates: [{content: {role: 'model', parts: [{text: 'hi'}]}}],
              },
              done: false,
            })
            .mockResolvedValueOnce({value: undefined, done: true}),
          return: streamReturnSpy,
          throw: async (error: unknown) => {
            throw error;
          },
          [Symbol.asyncIterator]() {
            return this;
          },
        };
        llm.apiClient.models.generateContentStream = vi
          .fn()
          .mockResolvedValue(streamGenerator);

        const received: LlmResponse[] = [];
        for await (const response of llm.generateContentAsync(
          makeTextRequest(),
          true,
        )) {
          received.push(response);
          break;
        }

        expect(received).toHaveLength(1);
        expect(aggregatorReturnSpy).toHaveBeenCalledTimes(1);
        expect(aggregatorCleanedUp).toBe(true);
        expect(streamReturnSpy).toHaveBeenCalledTimes(1);
        expect(streamReturnSpy).toHaveBeenCalledWith(undefined);
        expect(streamCleanedUp).toBe(true);
      });

      it('handles plain array stream mocks without throwing TypeError', async () => {
        const llm = new TestGemini({apiKey: 'test-key'});
        llm.apiClient.models.generateContentStream = vi.fn().mockResolvedValue([
          {
            candidates: [
              {
                content: {role: 'model', parts: [{text: 'hello'}]},
                finishReason: FinishReason.STOP,
              },
            ],
          },
        ]);

        const responses: LlmResponse[] = [];
        for await (const response of llm.generateContentAsync(
          makeTextRequest(),
          true,
        )) {
          responses.push(response);
        }

        expect(responses).toHaveLength(2);
        expect(responses[0]?.content?.parts).toEqual([{text: 'hello'}]);
        expect(responses[1]?.content?.parts).toEqual([{text: 'hello'}]);
      });

      it('awaits return(undefined) on interactions streaming when consumer breaks early', async () => {
        let cleanedUp = false;
        const returnSpy = vi.fn(async () => {
          await Promise.resolve();
          cleanedUp = true;
          return {value: undefined, done: true as const};
        });
        const interactionsIterable = {
          [Symbol.asyncIterator]() {
            return {
              next: vi
                .fn()
                .mockResolvedValueOnce({
                  value: {
                    event_type: 'step.delta',
                    delta: {type: 'text', text: 'first'},
                  },
                  done: false,
                })
                .mockResolvedValueOnce({
                  value: {
                    event_type: 'step.delta',
                    delta: {type: 'text', text: 'second'},
                  },
                  done: false,
                }),
              return: returnSpy,
            };
          },
        };
        const llm = createMockInteractionsGemini(
          async () => interactionsIterable,
        );

        const yielded: LlmResponse[] = [];
        for await (const response of llm.generateContentAsync(
          makeTextRequest(),
          true,
        )) {
          yielded.push(response);
          break;
        }

        expect(yielded).toHaveLength(1);
        expect(returnSpy).toHaveBeenCalledTimes(1);
        expect(returnSpy).toHaveBeenCalledWith(undefined);
        expect(cleanedUp).toBe(true);
      });

      it('awaits return(undefined) on an interactions AsyncGenerator stream when next() rejects', async () => {
        let cleanedUp = false;
        const returnSpy = vi.fn(async () => {
          await Promise.resolve();
          cleanedUp = true;
          return {value: undefined, done: true as const};
        });
        const generatorStream = {
          next: async () => {
            throw new Error('interactions generator failed');
          },
          return: returnSpy,
          throw: async (error: unknown) => {
            throw error;
          },
          [Symbol.asyncIterator]() {
            return this;
          },
        };
        const llm = createMockInteractionsGemini(async () => generatorStream);

        await expect(
          (async () => {
            for await (const _response of llm.generateContentAsync(
              makeTextRequest(),
              true,
            )) {
              // Unreachable because next() rejects.
            }
          })(),
        ).rejects.toThrow('interactions generator failed');

        expect(returnSpy).toHaveBeenCalledTimes(1);
        expect(returnSpy).toHaveBeenCalledWith(undefined);
        expect(cleanedUp).toBe(true);
      });

      it('awaits return(undefined) on an interactions AsyncIterable stream when next() rejects', async () => {
        let cleanedUp = false;
        const returnSpy = vi.fn(async () => {
          await Promise.resolve();
          cleanedUp = true;
          return {value: undefined, done: true as const};
        });
        const asyncIterableStream = {
          [Symbol.asyncIterator]() {
            return {
              next: async () => {
                throw new Error('interactions iterable failed');
              },
              return: returnSpy,
            };
          },
        };
        const llm = createMockInteractionsGemini(
          async () => asyncIterableStream,
        );

        await expect(
          (async () => {
            for await (const _response of llm.generateContentAsync(
              makeTextRequest(),
              true,
            )) {
              // Unreachable because next() rejects.
            }
          })(),
        ).rejects.toThrow('interactions iterable failed');

        expect(returnSpy).toHaveBeenCalledTimes(1);
        expect(returnSpy).toHaveBeenCalledWith(undefined);
        expect(cleanedUp).toBe(true);
      });
    });

    describe('HTTP 429 error wrapping', () => {
      afterEach(() => {
        vi.restoreAllMocks();
      });

      function makeRequest(): LlmRequest {
        return {
          contents: [{role: 'user', parts: [{text: 'hello'}]}],
          liveConnectConfig: {},
          toolsDict: {},
        };
      }

      it.each([true, false])(
        'wraps HTTP 429 ApiError with mitigation guidance when stream=%s',
        async (stream) => {
          const llm = new Gemini({apiKey: 'test-key'});
          const originalError = new ApiError({
            status: 429,
            message: 'Quota exceeded for model',
          });
          const generateStreamSpy = vi.fn().mockRejectedValue(originalError);
          const generateContentSpy = vi.fn().mockRejectedValue(originalError);
          llm.apiClient.models.generateContentStream = generateStreamSpy;
          llm.apiClient.models.generateContent = generateContentSpy;

          const rejection = llm
            .generateContentAsync(makeRequest(), stream)
            .next();
          await expect(rejection).rejects.toBeInstanceOf(ApiError);
          await expect(rejection).rejects.toThrow(
            RESOURCE_EXHAUSTED_POSSIBLE_FIX_MESSAGE,
          );
          await expect(rejection).rejects.toThrow('Quota exceeded for model');
          await expect(rejection).rejects.toMatchObject({
            name: 'ResourceExhaustedError',
            status: 429,
            cause: originalError,
          });
          expect(
            stream ? generateStreamSpy : generateContentSpy,
          ).toHaveBeenCalledTimes(1);
          expect(
            stream ? generateContentSpy : generateStreamSpy,
          ).not.toHaveBeenCalled();
        },
      );

      it.each([true, false])(
        'propagates non-429 ApiError unwrapped when stream=%s',
        async (stream) => {
          const llm = new Gemini({apiKey: 'test-key'});
          const serverError = new ApiError({
            status: 500,
            message: 'Internal server error',
          });
          const generateStreamSpy = vi.fn().mockRejectedValue(serverError);
          const generateContentSpy = vi.fn().mockRejectedValue(serverError);
          llm.apiClient.models.generateContentStream = generateStreamSpy;
          llm.apiClient.models.generateContent = generateContentSpy;

          await expect(
            llm.generateContentAsync(makeRequest(), stream).next(),
          ).rejects.toBe(serverError);
          expect(
            stream ? generateStreamSpy : generateContentSpy,
          ).toHaveBeenCalledTimes(1);
        },
      );

      it('wraps Interactions RateLimitError with mitigation guidance', async () => {
        const llm = new Gemini({apiKey: 'test-key', useInteractionsApi: true});
        const rateLimitError = new Error('Interactions quota exceeded');
        rateLimitError.name = 'RateLimitError';
        vi.spyOn(llm.apiClient.interactions, 'create').mockRejectedValue(
          rateLimitError,
        );

        const rejection = llm.generateContentAsync(makeRequest(), false).next();
        await expect(rejection).rejects.toBeInstanceOf(ApiError);
        await expect(rejection).rejects.toThrow(
          RESOURCE_EXHAUSTED_POSSIBLE_FIX_MESSAGE,
        );
        await expect(rejection).rejects.toThrow('Interactions quota exceeded');
        await expect(rejection).rejects.toMatchObject({
          name: 'ResourceExhaustedError',
          status: 429,
          cause: rateLimitError,
        });
      });
    });

    describe('server-side tool invocations', () => {
      afterEach(() => {
        vi.restoreAllMocks();
      });

      const functionTool: Tool = {
        functionDeclarations: [{name: 'getWeather'}],
      };
      const googleSearchTool: Tool = {googleSearch: {}};
      const fileSearchTool: Tool = {
        fileSearch: {fileSearchStoreNames: ['fileSearchStores/test']},
      };
      const singleMixedTool: Tool = {
        googleSearch: {},
        functionDeclarations: [{name: 'getWeather'}],
      };
      const mixedTools: ToolUnion[] = [googleSearchTool, functionTool];
      const callableTool: CallableTool = {
        tool: async () => ({
          functionDeclarations: [{name: 'fromCallable'}],
        }),
        callTool: async () => [],
      };

      interface SendToolConfigRequestOptions {
        model?: string;
        requestModel?: string;
        tools?: ToolUnion[];
        toolConfig?: ToolConfig;
        cacheConfig?: ContextCacheConfig;
        vertexai?: boolean;
        stream?: boolean;
      }

      async function sendToolConfigRequest(
        options: SendToolConfigRequestOptions = {},
      ): Promise<{
        sentConfig: GenerateContentConfig | undefined;
        cachedConfig: GenerateContentConfig | undefined;
        llmRequest: LlmRequest;
      }> {
        const model = options.model ?? 'gemini-3-flash-preview';
        const requestModel =
          'requestModel' in options ? options.requestModel : model;
        const llm = options.vertexai
          ? new Gemini({
              model,
              vertexai: true,
              project: 'test-project',
              location: 'us-central1',
            })
          : new Gemini({model, apiKey: 'test-key'});

        let cachedConfig: GenerateContentConfig | undefined;
        const cacheSpy = options.cacheConfig
          ? vi
              .spyOn(
                GeminiContextCacheManager.prototype,
                'handleContextCaching',
              )
              .mockImplementation(async (req) => {
                cachedConfig = req.config;
                return undefined;
              })
          : undefined;

        let sentConfig: GenerateContentConfig | undefined;
        const spy = options.stream
          ? vi
              .spyOn(llm.apiClient.models, 'generateContentStream')
              .mockImplementation(async (params) => {
                sentConfig = params.config;
                return (async function* () {
                  yield new GenerateContentResponse();
                })();
              })
          : vi
              .spyOn(llm.apiClient.models, 'generateContent')
              .mockImplementation(async (params) => {
                sentConfig = params.config;
                return new GenerateContentResponse();
              });

        const llmRequest: LlmRequest = {
          model: requestModel,
          contents: [{role: 'user', parts: [{text: 'Hello'}]}],
          config: {
            tools: options.tools ?? mixedTools,
            ...(options.toolConfig ? {toolConfig: options.toolConfig} : {}),
          },
          cacheConfig: options.cacheConfig,
          liveConnectConfig: {},
          toolsDict: {},
        };

        for await (const _ of llm.generateContentAsync(
          llmRequest,
          options.stream ?? false,
        )) {
          // Consume responses to complete the request.
        }

        if (cacheSpy) {
          expect(cacheSpy).toHaveBeenCalledTimes(1);
        }
        expect(spy).toHaveBeenCalledTimes(1);
        return {sentConfig, cachedConfig, llmRequest};
      }

      it.each<[string, SendToolConfigRequestOptions]>([
        ['googleSearch', {tools: mixedTools}],
        ['googleMaps', {tools: [{googleMaps: {}}, functionTool]}],
        ['urlContext', {tools: [{urlContext: {}}, functionTool]}],
        ['fileSearch', {tools: [fileSearchTool, functionTool]}],
        ['codeExecution', {tools: [{codeExecution: {}}, functionTool]}],
        ['single Tool with both kinds', {tools: [singleMixedTool]}],
        ['non-Gemini model', {model: 'gemma-4-31b-it'}],
        ['streaming request', {stream: true}],
        ['omitted llmRequest.model on Gemini 3', {requestModel: undefined}],
      ])(
        'enables includeServerSideToolInvocations on Gemini API for %s',
        async (_label, options) => {
          const {sentConfig, llmRequest} = await sendToolConfigRequest(options);

          expect(sentConfig?.toolConfig).toEqual({
            includeServerSideToolInvocations: true,
          });
          expect(llmRequest.config?.toolConfig).toBeUndefined();
        },
      );

      it.each<[string, SendToolConfigRequestOptions]>([
        [
          'omitted llmRequest.model on Gemini 2.5',
          {model: 'gemini-2.5-flash', requestModel: undefined},
        ],
        ['pre-Gemini-3 prerelease model', {model: 'gemini-2.0rc1-flash'}],
        ['built-in tool only', {tools: [googleSearchTool]}],
        ['function declarations only', {tools: [functionTool]}],
        [
          'empty functionDeclarations',
          {tools: [googleSearchTool, {functionDeclarations: []}]},
        ],
        [
          'built-in tool with CallableTool',
          {tools: [googleSearchTool, callableTool]},
        ],
        ['Vertex AI backend', {vertexai: true}],
      ])('leaves toolConfig undefined for %s', async (_label, options) => {
        const {sentConfig} = await sendToolConfigRequest(options);

        expect(sentConfig?.toolConfig).toBeUndefined();
      });

      it.each([false, true])(
        'preserves explicit includeServerSideToolInvocations=%s without copying toolConfig',
        async (explicitValue) => {
          const originalToolConfig: ToolConfig = {
            includeServerSideToolInvocations: explicitValue,
          };

          const {sentConfig, llmRequest} = await sendToolConfigRequest({
            toolConfig: originalToolConfig,
          });

          expect(sentConfig?.toolConfig).toBe(originalToolConfig);
          expect(sentConfig?.toolConfig?.includeServerSideToolInvocations).toBe(
            explicitValue,
          );
          expect(llmRequest.config?.toolConfig).toBe(originalToolConfig);
        },
      );

      it('preserves sibling toolConfig fields on a shallow copy without mutating caller input', async () => {
        const originalToolConfig: ToolConfig = {
          functionCallingConfig: {
            mode: FunctionCallingConfigMode.VALIDATED,
          },
        };

        const {sentConfig, llmRequest} = await sendToolConfigRequest({
          toolConfig: originalToolConfig,
        });

        expect(sentConfig?.toolConfig).toEqual({
          functionCallingConfig: {
            mode: FunctionCallingConfigMode.VALIDATED,
          },
          includeServerSideToolInvocations: true,
        });
        expect(sentConfig?.toolConfig).not.toBe(originalToolConfig);
        expect(llmRequest.config?.toolConfig).toBe(originalToolConfig);
        expect('includeServerSideToolInvocations' in originalToolConfig).toBe(
          false,
        );
      });

      it('preserves includeServerSideToolInvocations into context caching without mutating caller input', async () => {
        const {cachedConfig, sentConfig, llmRequest} =
          await sendToolConfigRequest({
            cacheConfig: createContextCacheConfig(),
          });

        expect(cachedConfig?.toolConfig).toEqual({
          includeServerSideToolInvocations: true,
        });
        expect(sentConfig?.toolConfig).toEqual({
          includeServerSideToolInvocations: true,
        });
        expect(llmRequest.config?.toolConfig).toBeUndefined();
      });

      it('leaves toolConfig unchanged when useInteractionsApi is true', async () => {
        const llm = new Gemini({
          model: 'gemini-3-flash-preview',
          apiKey: 'test-key',
          useInteractionsApi: true,
        });
        const interactionsSpy = vi
          .spyOn(llm.apiClient.interactions, 'create')
          .mockResolvedValue({
            id: 'inter-1',
            status: 'completed',
            steps: [
              {type: 'model_output', content: [{type: 'text', text: 'ok'}]},
            ],
          });
        const generateSpy = vi.spyOn(llm.apiClient.models, 'generateContent');
        const llmRequest: LlmRequest = {
          model: 'gemini-3-flash-preview',
          contents: [{role: 'user', parts: [{text: 'Hello'}]}],
          config: {tools: mixedTools},
          liveConnectConfig: {},
          toolsDict: {},
        };

        for await (const _ of llm.generateContentAsync(llmRequest, false)) {
          // Consume responses to complete the request.
        }

        expect(interactionsSpy).toHaveBeenCalledTimes(1);
        expect(generateSpy).not.toHaveBeenCalled();
        expect(llmRequest.config?.toolConfig).toBeUndefined();
      });
    });
  });

  describe('generateContentAsync streaming', () => {
    /**
     * Creates a Gemini instance with a mock apiClient whose
     * generateContentStream yields the given raw responses as individual
     * streaming chunks.
     */
    function createStreamingGemini(
      rawChunks: Array<{
        candidates?: Array<{
          content?: {role?: string; parts?: Array<Record<string, unknown>>};
          finishReason?: string;
          finishMessage?: string;
        }>;
        usageMetadata?: Record<string, unknown>;
      }>,
    ): Gemini {
      const gemini = new Gemini({apiKey: 'test-key'});

      const chunks = rawChunks.map((raw) => {
        const response = new GenerateContentResponse();
        response.candidates =
          raw.candidates as GenerateContentResponse['candidates'];
        response.usageMetadata =
          raw.usageMetadata as GenerateContentResponse['usageMetadata'];
        return response;
      });

      const mockModels = {
        async generateContentStream(
          _req: unknown,
        ): Promise<AsyncGenerator<GenerateContentResponse>> {
          return (async function* () {
            for (const chunk of chunks) {
              yield chunk;
            }
          })();
        },
        async generateContent(_req: unknown): Promise<GenerateContentResponse> {
          return chunks[0];
        },
      };

      const mockClient = {
        models: mockModels,
        vertexai: false,
      };

      Object.defineProperty(gemini, 'apiClient', {
        get: () => mockClient as unknown as GoogleGenAI,
      });

      return gemini;
    }

    /** Collects all yielded LlmResponses from generateContentAsync. */
    async function collectResponses(
      gemini: Gemini,
      stream: boolean,
    ): Promise<LlmResponse[]> {
      const results: LlmResponse[] = [];
      for await (const response of gemini.generateContentAsync(
        {
          contents: [{role: 'user', parts: [{text: 'hello'}]}],
          liveConnectConfig: {},
          toolsDict: {},
        },
        stream,
      )) {
        results.push(response);
      }
      return results;
    }

    it('should suppress empty finalization chunk after a function call', async () => {
      const gemini = createStreamingGemini([
        // Chunk 1: function call
        {
          candidates: [
            {
              content: {
                role: 'model',
                parts: [
                  {
                    functionCall: {
                      name: 'get_weather',
                      args: {location: 'Seattle'},
                    },
                  },
                ],
              },
              finishReason: 'STOP',
            },
          ],
        },
        // Chunk 2: empty text finalization (the bug trigger)
        {
          candidates: [
            {
              content: {
                role: 'model',
                parts: [{text: ''}],
              },
              finishReason: 'STOP',
            },
          ],
        },
      ]);

      const responses = await collectResponses(gemini, true);

      // Only the function call chunk should be yielded; the empty
      // finalization chunk must be suppressed.
      expect(responses).toHaveLength(1);
      expect(responses[0].content?.parts?.[0]?.functionCall).toBeDefined();
      expect(responses[0].content?.parts?.[0]?.functionCall?.name).toBe(
        'get_weather',
      );
    });

    it('should still yield non-empty text chunks after a function call', async () => {
      const gemini = createStreamingGemini([
        // Chunk 1: function call
        {
          candidates: [
            {
              content: {
                role: 'model',
                parts: [
                  {
                    functionCall: {
                      name: 'get_weather',
                      args: {location: 'Seattle'},
                    },
                  },
                ],
              },
              finishReason: 'STOP',
            },
          ],
        },
        // Chunk 2: real text response (should NOT be suppressed)
        {
          candidates: [
            {
              content: {
                role: 'model',
                parts: [{text: 'The weather in Seattle is sunny.'}],
              },
              finishReason: 'STOP',
            },
          ],
        },
      ]);

      const responses = await collectResponses(gemini, true);

      // Both the function call and the text response should be yielded.
      // The text accumulation logic marks text chunks as partial and then
      // flushes them, so we expect:
      // 1. The function call chunk
      // 2. The text chunk (marked partial)
      // 3. A flush of accumulated text
      expect(responses.length).toBeGreaterThanOrEqual(2);
      expect(responses[0].content?.parts?.[0]?.functionCall?.name).toBe(
        'get_weather',
      );
      // One of the later responses should contain the text
      const textResponses = responses.filter((r) =>
        r.content?.parts?.some(
          (p) => p.text && p.text === 'The weather in Seattle is sunny.',
        ),
      );
      expect(textResponses.length).toBeGreaterThanOrEqual(1);
    });

    it('should yield empty finalization chunk when no function call preceded it', async () => {
      const gemini = createStreamingGemini([
        // Chunk 1: text response
        {
          candidates: [
            {
              content: {
                role: 'model',
                parts: [{text: 'Hello there!'}],
              },
            },
          ],
        },
        // Chunk 2: empty text finalization (no preceding function call)
        {
          candidates: [
            {
              content: {
                role: 'model',
                parts: [{text: ''}],
              },
              finishReason: 'STOP',
            },
          ],
        },
      ]);

      const responses = await collectResponses(gemini, true);

      // Without a preceding function call, the empty finalization should
      // still be yielded (along with the flush of accumulated text).
      // We expect at least the text chunk, the flush, and the finalization.
      expect(responses.length).toBeGreaterThanOrEqual(2);
    });

    describe('text interleaved with inline audio', () => {
      const audioPart = {inlineData: {mimeType: 'audio/pcm', data: 'AAAA'}};

      it('keeps the text buffered across an audio chunk and aggregates it at the end', async () => {
        const gemini = createStreamingGemini([
          {candidates: [{content: {role: 'model', parts: [{text: 'Hello '}]}}]},
          {candidates: [{content: {role: 'model', parts: [audioPart]}}]},
          {
            candidates: [
              {
                content: {role: 'model', parts: [{text: 'world'}]},
                finishReason: 'STOP',
              },
            ],
          },
        ]);

        const responses = await collectResponses(gemini, true);

        expect(responses.map((r) => [r.content?.parts, r.partial])).toEqual([
          [[{text: 'Hello '}], true],
          [[audioPart], false],
          [[{text: 'world'}], true],
          [[{text: 'Hello world'}], false],
        ]);
      });

      it('still flushes the text before a non-audio, non-text chunk', async () => {
        const functionCallPart = {
          functionCall: {id: 'call-1', name: 'lookup', args: {}},
        };
        const gemini = createStreamingGemini([
          {candidates: [{content: {role: 'model', parts: [{text: 'Hello'}]}}]},
          {
            candidates: [
              {
                content: {role: 'model', parts: [functionCallPart]},
                finishReason: 'STOP',
              },
            ],
          },
        ]);

        const responses = await collectResponses(gemini, true);

        expect(responses.map((r) => [r.content?.parts, r.partial])).toEqual([
          [[{text: 'Hello'}], true],
          [[{text: 'Hello'}], false],
          [[functionCallPart], false],
        ]);
      });
    });

    it('preserves usageMetadata on the final aggregated LlmResponse', async () => {
      const finalUsageMetadata = {
        promptTokenCount: 10,
        candidatesTokenCount: 5,
        totalTokenCount: 15,
      };
      const gemini = createStreamingGemini([
        {
          candidates: [
            {
              content: {role: 'model', parts: [{text: 'Hello'}]},
            },
          ],
          usageMetadata: {
            promptTokenCount: 10,
            candidatesTokenCount: 1,
            totalTokenCount: 11,
          },
        },
        {
          candidates: [
            {
              content: {role: 'model', parts: [{text: ', how'}]},
            },
          ],
          usageMetadata: {
            promptTokenCount: 10,
            candidatesTokenCount: 2,
            totalTokenCount: 12,
          },
        },
        {
          candidates: [
            {
              content: {role: 'model', parts: [{text: ' can I help you?'}]},
              finishReason: 'STOP',
            },
          ],
          usageMetadata: finalUsageMetadata,
        },
      ]);

      const responses = await collectResponses(gemini, true);

      expect(responses).toHaveLength(4);
      expect(responses[0].partial).toBe(true);
      expect(responses[1].partial).toBe(true);
      expect(responses[2].partial).toBe(true);
      expect(responses[3].partial).toBe(false);
      expect(responses[3].content?.parts?.[0]?.text).toBe(
        'Hello, how can I help you?',
      );
      expect(responses[3].usageMetadata).toEqual(finalUsageMetadata);
    });

    it('preserves usageMetadata when flushing accumulated text before a function call chunk', async () => {
      const usageMetadata = {
        promptTokenCount: 8,
        candidatesTokenCount: 4,
        totalTokenCount: 12,
      };
      const functionCallPart = {
        functionCall: {id: 'call-1', name: 'lookup', args: {}},
      };
      const gemini = createStreamingGemini([
        {
          candidates: [{content: {role: 'model', parts: [{text: 'Hello'}]}}],
        },
        {
          candidates: [
            {
              content: {role: 'model', parts: [functionCallPart]},
              finishReason: 'STOP',
            },
          ],
          usageMetadata,
        },
      ]);

      const responses = await collectResponses(gemini, true);

      expect(responses).toHaveLength(3);
      expect(responses[1].partial).toBe(false);
      expect(responses[1].content?.parts).toEqual([{text: 'Hello'}]);
      expect(responses[1].usageMetadata).toEqual(usageMetadata);
      // The call is held until the stream ends, in case more calls follow.
      expect(responses[2].partial).toBe(false);
      expect(responses[2].content?.parts).toEqual([functionCallPart]);
      expect(responses[2].usageMetadata).toEqual(usageMetadata);
    });

    it('preserves separate thinking and text parts on the aggregated LlmResponse', async () => {
      const gemini = createStreamingGemini([
        {
          candidates: [
            {
              content: {
                role: 'model',
                parts: [{text: 'Think1', thought: true}],
              },
            },
          ],
        },
        {
          candidates: [
            {
              content: {
                role: 'model',
                parts: [{text: 'Think2', thought: true}],
              },
            },
          ],
        },
        {
          candidates: [
            {
              content: {
                role: 'model',
                parts: [{text: 'Answer.'}],
              },
              finishReason: 'STOP',
            },
          ],
        },
      ]);

      const responses = await collectResponses(gemini, true);

      expect(responses).toHaveLength(4);
      expect(responses[0].partial).toBe(true);
      expect(responses[1].partial).toBe(true);
      expect(responses[2].partial).toBe(true);
      expect(responses[3].partial).toBe(false);
      expect(responses[3].content?.parts).toEqual([
        {text: 'Think1Think2', thought: true},
        {text: 'Answer.'},
      ]);
    });

    function textChunk(
      text: string,
      candidate: {finishReason?: FinishReason; finishMessage?: string} = {},
    ) {
      return {
        candidates: [{content: {role: 'model', parts: [{text}]}, ...candidate}],
      };
    }

    function thoughtChunk(text: string) {
      return {
        candidates: [
          {content: {role: 'model', parts: [{text, thought: true}]}},
        ],
      };
    }

    function functionCallChunk(
      name: string,
      candidate: {finishReason?: FinishReason} = {},
    ) {
      return {
        candidates: [
          {
            content: {role: 'model', parts: [{functionCall: {name, args: {}}}]},
            ...candidate,
          },
        ],
      };
    }

    it.each([
      FinishReason.MAX_TOKENS,
      FinishReason.SAFETY,
      FinishReason.RECITATION,
      FinishReason.OTHER,
    ])(
      'aggregates the text and reports finish reason %s as the error',
      async (finishReason) => {
        const gemini = createStreamingGemini([
          textChunk('Hello'),
          textChunk(' world', {
            finishReason,
            finishMessage: `Finished with ${finishReason}`,
          }),
        ]);

        const responses = await collectResponses(gemini, true);

        expect(responses).toHaveLength(3);
        expect(responses[0].partial).toBe(true);
        expect(responses[1].partial).toBe(true);
        expect(responses[2].partial).toBe(false);
        expect(responses[2].content?.parts).toEqual([{text: 'Hello world'}]);
        expect(responses[2].errorCode).toBe(finishReason);
        expect(responses[2].errorMessage).toBe(`Finished with ${finishReason}`);
      },
    );

    it('keeps thought and text parts apart when the stream stops at MAX_TOKENS', async () => {
      const gemini = createStreamingGemini([
        thoughtChunk('Think1'),
        textChunk('Answer', {
          finishReason: FinishReason.MAX_TOKENS,
          finishMessage: 'Maximum tokens reached',
        }),
      ]);

      const responses = await collectResponses(gemini, true);

      expect(responses).toHaveLength(3);
      expect(responses[0].partial).toBe(true);
      expect(responses[1].partial).toBe(true);
      expect(responses[2].content?.parts).toEqual([
        {text: 'Think1', thought: true},
        {text: 'Answer'},
      ]);
      expect(responses[2].errorCode).toBe(FinishReason.MAX_TOKENS);
      expect(responses[2].errorMessage).toBe('Maximum tokens reached');
    });

    it('leaves errorCode and errorMessage unset when the stream stops normally', async () => {
      const gemini = createStreamingGemini([
        textChunk('Hello'),
        textChunk(' world', {
          finishReason: FinishReason.STOP,
          finishMessage: 'Successfully completed',
        }),
      ]);

      const responses = await collectResponses(gemini, true);

      expect(responses).toHaveLength(3);
      expect(responses[0].partial).toBe(true);
      expect(responses[1].partial).toBe(true);
      expect(responses[2].content?.parts).toEqual([{text: 'Hello world'}]);
      expect(responses[2].finishReason).toBe(FinishReason.STOP);
      expect(responses[2].errorCode).toBeUndefined();
      expect(responses[2].errorMessage).toBeUndefined();
    });

    it('yields only the function call when the stream has no text', async () => {
      const gemini = createStreamingGemini([
        functionCallChunk('lookup', {finishReason: FinishReason.STOP}),
      ]);

      const responses = await collectResponses(gemini, true);

      expect(responses).toHaveLength(1);
      expect(responses[0].content?.parts?.[0]?.functionCall?.name).toBe(
        'lookup',
      );
    });

    it('aggregates text before and after a function call separately', async () => {
      const gemini = createStreamingGemini([
        textChunk('First text'),
        functionCallChunk('lookup'),
        textChunk(' second text', {finishReason: FinishReason.STOP}),
      ]);

      const responses = await collectResponses(gemini, true);

      expect(responses).toHaveLength(5);
      expect(responses[0].partial).toBe(true);
      expect(responses[0].content?.parts).toEqual([{text: 'First text'}]);
      expect(responses[1].partial).toBe(false);
      expect(responses[1].content?.parts).toEqual([{text: 'First text'}]);
      expect(responses[2].content?.parts?.[0]?.functionCall?.name).toBe(
        'lookup',
      );
      expect(responses[3].partial).toBe(true);
      expect(responses[3].content?.parts).toEqual([{text: ' second text'}]);
      expect(responses[4].partial).toBe(false);
      expect(responses[4].content?.parts).toEqual([{text: ' second text'}]);
      expect(responses[4].errorCode).toBeUndefined();
    });

    it('aggregates several text parts of one chunk', async () => {
      const gemini = createStreamingGemini([
        {
          candidates: [
            {
              content: {
                role: 'model',
                parts: [{text: 'First part'}, {text: ' second part'}],
              },
              finishReason: FinishReason.STOP,
            },
          ],
        },
      ]);

      const responses = await collectResponses(gemini, true);

      expect(responses).toHaveLength(2);
      expect(responses[0].partial).toBe(true);
      expect(responses[0].content?.parts?.[0]?.text).toBe('First part');
      expect(responses[1].partial).toBe(false);
      expect(responses[1].content?.parts).toEqual([
        {text: 'First part second part'},
      ]);
    });

    it('aggregates thought and text on each side of a function call', async () => {
      const gemini = createStreamingGemini([
        thoughtChunk('Thinking...'),
        textChunk("Here's my answer"),
        functionCallChunk('lookup'),
        thoughtChunk('More thinking...'),
        textChunk(' and conclusion', {finishReason: FinishReason.STOP}),
      ]);

      const responses = await collectResponses(gemini, true);

      expect(responses).toHaveLength(7);
      expect(responses[2].partial).toBe(false);
      expect(responses[2].content?.parts).toEqual([
        {text: 'Thinking...', thought: true},
        {text: "Here's my answer"},
      ]);
      expect(responses[6].partial).toBe(false);
      expect(responses[6].content?.parts).toEqual([
        {text: 'More thinking...', thought: true},
        {text: ' and conclusion'},
      ]);
      expect(responses[6].errorCode).toBeUndefined();
    });

    it('produces one aggregate for each run of text around a function call', async () => {
      const gemini = createStreamingGemini([
        textChunk('First'),
        textChunk(' chunk'),
        functionCallChunk('divide'),
        textChunk('Second'),
        textChunk(' chunk', {finishReason: FinishReason.STOP}),
      ]);

      const responses = await collectResponses(gemini, true);

      const aggregatedTexts = responses
        .filter(
          (response) => !response.partial && response.content?.parts?.[0]?.text,
        )
        .map((response) => response.content?.parts);
      expect(aggregatedTexts).toEqual([
        [{text: 'First chunk'}],
        [{text: 'Second chunk'}],
      ]);
      expect(responses.at(-1)?.errorCode).toBeUndefined();
      expect(
        responses.flatMap((response) =>
          (response.content?.parts ?? []).flatMap(
            (part) => part.functionCall?.name ?? [],
          ),
        ),
      ).toEqual(['divide']);
    });
  });

  describe('connect', () => {
    it('should connect to live API and return a connection object', async () => {
      const llm = new TestGemini({apiKey: 'test-key'});

      const request: LlmRequest = {
        model: 'gemini-2.5-flash',
        contents: [],
        liveConnectConfig: {
          generationConfig: {responseModalities: [Modality.AUDIO]},
        },
        config: {
          systemInstruction: 'You are a helpful assistant.',
          tools: [{googleSearch: {}}],
        },
        toolsDict: {},
      };

      const connection = await llm.connect(request);
      expect(connection).toBeDefined();
      expect(typeof connection.receive).toBe('function');
      expect(typeof connection.sendContent).toBe('function');
      expect(typeof connection.sendRealtime).toBe('function');

      expect(llm.liveApiClient.live.connect).toHaveBeenCalledWith(
        expect.objectContaining({
          model: 'gemini-2.5-flash',
          config: expect.objectContaining({
            generationConfig: {responseModalities: [Modality.AUDIO]},
            systemInstruction: {
              role: 'system',
              parts: [{text: 'You are a helpful assistant.'}],
            },
            tools: [{googleSearch: {}}],
          }),
        }),
      );
    });

    it('strips sessionResumption.transparent on the Gemini API backend', async () => {
      const llm = new TestGemini({
        apiKey: 'test-key',
        model: 'gemini-2.5-flash',
      });
      const request: LlmRequest = {
        model: 'gemini-2.5-flash',
        contents: [],
        liveConnectConfig: {
          sessionResumption: {handle: 'h-1', transparent: true},
        },
        config: {},
        toolsDict: {},
      };

      await llm.connect(request);

      expect(llm.liveApiClient.live.connect).toHaveBeenCalledWith(
        expect.objectContaining({
          config: expect.objectContaining({
            sessionResumption: {handle: 'h-1'},
          }),
        }),
      );
    });

    it('merges tracking headers and sets apiVersion when liveConnectConfig.httpOptions is provided', async () => {
      const llm = new TestGemini({apiKey: 'test-key'});
      const trackingHeaders = llm.getTrackingHeaders();
      const request: LlmRequest = {
        model: 'gemini-2.5-flash',
        contents: [],
        liveConnectConfig: {
          httpOptions: {
            headers: {'custom-live-header': 'live-value'},
          },
        },
        config: {
          systemInstruction: 'You are a helpful assistant.',
          tools: [{googleSearch: {}}],
        },
        toolsDict: {},
      };

      const connection = await llm.connect(request);
      expect(connection).toBeDefined();

      expect(llm.liveApiClient.live.connect).toHaveBeenCalledWith(
        expect.objectContaining({
          model: 'gemini-2.5-flash',
          config: expect.objectContaining({
            httpOptions: {
              headers: {
                'custom-live-header': 'live-value',
                ...trackingHeaders,
              },
              apiVersion: llm.liveApiVersion,
            },
            systemInstruction: {
              role: 'system',
              parts: [{text: 'You are a helpful assistant.'}],
            },
            tools: [{googleSearch: {}}],
          }),
        }),
      );
    });

    it('leaves liveConnectConfig.httpOptions undefined when no custom headers are provided', async () => {
      const llm = new TestGemini({apiKey: 'test-key'});
      const request: LlmRequest = {
        model: 'gemini-2.5-flash',
        contents: [],
        liveConnectConfig: {},
        config: {
          systemInstruction: 'You are a helpful assistant.',
          tools: [{googleSearch: {}}],
        },
        toolsDict: {},
      };

      const connection = await llm.connect(request);
      expect(connection).toBeDefined();
      expect(request.liveConnectConfig.httpOptions).toBeUndefined();
      expect(
        vi.mocked(llm.liveApiClient.live.connect).mock.calls[0]?.[0]?.config
          ?.httpOptions,
      ).toBeUndefined();

      expect(llm.liveApiClient.live.connect).toHaveBeenCalledWith(
        expect.objectContaining({
          model: 'gemini-2.5-flash',
          config: expect.objectContaining({
            systemInstruction: {
              role: 'system',
              parts: [{text: 'You are a helpful assistant.'}],
            },
            tools: [{googleSearch: {}}],
          }),
        }),
      );
    });

    function voiceConfig(voiceName: string): SpeechConfig {
      return {
        voiceConfig: {
          prebuiltVoiceConfig: {voiceName},
        },
      };
    }

    it.each<{
      label: string;
      geminiVoice?: string;
      requestVoice?: string;
      expectedVoice?: string;
    }>([
      {
        label:
          'uses Gemini speechConfig when liveConnectConfig.speechConfig is unset',
        geminiVoice: 'Kore',
        expectedVoice: 'Kore',
      },
      {
        label:
          'uses liveConnectConfig.speechConfig when Gemini speechConfig is unset',
        requestVoice: 'Kore',
        expectedVoice: 'Kore',
      },
      {
        label:
          'overrides liveConnectConfig.speechConfig with Gemini speechConfig when both are set',
        geminiVoice: 'Puck',
        requestVoice: 'Zephyr',
        expectedVoice: 'Puck',
      },
      {
        label:
          'leaves liveConnectConfig.speechConfig undefined when neither Gemini nor request sets it',
      },
    ])('$label', async ({geminiVoice, requestVoice, expectedVoice}) => {
      const llm = new TestGemini({
        apiKey: 'test-key',
        ...(geminiVoice ? {speechConfig: voiceConfig(geminiVoice)} : {}),
      });
      const request: LlmRequest = {
        model: 'gemini-2.5-flash',
        contents: [],
        liveConnectConfig: requestVoice
          ? {speechConfig: voiceConfig(requestVoice)}
          : {},
        config: {},
        toolsDict: {},
      };

      const connection = await llm.connect(request);

      expect(connection).toBeDefined();
      const connectMock = vi.mocked(llm.liveApiClient.live.connect);
      expect(connectMock).toHaveBeenCalledTimes(1);
      expect(connectMock.mock.calls[0]?.[0]?.config?.speechConfig).toEqual(
        expectedVoice ? voiceConfig(expectedVoice) : undefined,
      );
      expect(request.liveConnectConfig.speechConfig).toEqual(
        requestVoice ? voiceConfig(requestVoice) : undefined,
      );
    });

    it('logs connect metadata and redacted liveConnectConfig without httpOptions', async () => {
      const infoSpy = vi.spyOn(logger, 'info').mockImplementation(() => {});
      const debugSpy = vi.spyOn(logger, 'debug').mockImplementation(() => {});
      setLogLevel(LogLevel.DEBUG);
      try {
        const llm = new TestGemini({apiKey: 'test-key'});
        await llm.connect({
          model: 'gemini-2.5-flash',
          contents: [{role: 'user', parts: [{text: 'Hello'}]}],
          liveConnectConfig: {
            responseModalities: [Modality.AUDIO],
            abortSignal: new AbortController().signal,
            httpOptions: {
              headers: {Authorization: 'Bearer secret-token'},
              baseUrl: 'https://signed.example.com/live?sig=secret-query',
            },
            systemInstruction: {
              role: 'system',
              parts: [
                {inlineData: {mimeType: 'image/png', data: 'secret-bytes'}},
              ],
            },
          },
          config: {},
          toolsDict: {},
        });

        expect(infoSpy).toHaveBeenCalledWith(
          'Connecting to live model: gemini-2.5-flash, backend: GEMINI_API',
        );
        expect(debugSpy).toHaveBeenCalledWith(
          'Connecting to live with model: gemini-2.5-flash, contents: 1, response modalities: ["AUDIO"]',
        );
        const configCall = debugSpy.mock.calls.find((call) =>
          String(call[0]).startsWith('Live connect config: '),
        );
        const configLog = String(configCall?.[0] ?? '');
        expect(configLog).toContain('"responseModalities":["AUDIO"]');
        expect(configLog).toContain('"mimeType":"image/png"');
        expect(configLog).not.toContain('httpOptions');
        expect(configLog).not.toContain('abortSignal');
        expect(configLog).not.toContain('secret-token');
        expect(configLog).not.toContain('secret-query');
        expect(configLog).not.toContain('secret-bytes');
      } finally {
        setLogLevel(LogLevel.ERROR);
        vi.restoreAllMocks();
      }
    });
  });

  describe('liveApiVersion', () => {
    it('uses v1beta1 on the Vertex AI backend', () => {
      const llm = new TestGemini({
        model: 'gemini-2.5-flash',
        vertexai: true,
        project: 'p',
        location: 'us-central1',
      });
      expect(llm.liveApiVersion).toBe('v1beta1');
    });

    it('uses v1alpha on the Gemini API backend', () => {
      const llm = new TestGemini({
        apiKey: 'test-key',
        model: 'gemini-3.1-flash-live-preview',
      });
      expect(llm.liveApiVersion).toBe('v1alpha');
    });
  });

  describe('supportedModels', () => {
    const matchesSupportedModel = (model: string) =>
      Gemini.supportedModels.some((pattern) =>
        typeof pattern === 'string' ? pattern === model : pattern.test(model),
      );

    it('matches Gemini, model-optimizer, dotted/domain-scoped Vertex projects, and @-pinned publisher models', () => {
      const validModels = [
        'gemini-1.5-flash',
        'gemini-1.5-pro',
        'gemini-2.5-flash',
        'model-optimizer-exp-04-09',
        'projects/p/locations/l/endpoints/e',
        'projects/my-project_1/locations/us-central1/endpoints/123456',
        'projects/my.project/locations/us-central1/endpoints/123456',
        'projects/google.com:my-proj/locations/us-central1/endpoints/123456',
        'projects/my-sub.example.com:my-proj/locations/us-central1/endpoints/123456',
        'projects/p/locations/l/publishers/google/models/gemini-1.5-pro',
        'projects/my-project_1/locations/us-central1/publishers/google/models/gemini-1.5-pro',
        'projects/my-project_1/locations/global/publishers/google/models/gemini-2.5-flash',
        'projects/my.project/locations/us-central1/publishers/google/models/gemini-2.0-flash',
        'projects/google.com:my-proj/locations/us-central1/publishers/google/models/gemini-2.0-flash',
        'projects/p/locations/l/publishers/google/models/gemini-2.0-flash@001',
        'projects/p/locations/l/publishers/google/models/gemini-2.0-flash@v1.0',
        'projects/google.com:my-proj/locations/us-central1/publishers/google/models/gemini-2.0-flash@001',
      ];
      for (const model of validModels) {
        expect(matchesSupportedModel(model)).toBe(true);
        expect(LLMRegistry.resolve(model)).toBe(Gemini);
      }

      expect(matchesSupportedModel('custom-model-optimizer-foo')).toBe(false);
      expect(matchesSupportedModel('unsupported-model')).toBe(false);
      expect(() => LLMRegistry.resolve('unsupported-model')).toThrow();
    });

    it('rejects traversal, malformed @-pins, non-domain colons, and delimiter injection across all supportedModels patterns', () => {
      const invalidModels = [
        'prefix/gemini-2.5-flash',
        'gemini-2.5-flash/../../endpoints/123?q=1#frag:predict',
        'gemini-1..5',
        'gemini-2.5-flash.',
        'gemini-2.5-flash?q=1',
        'gemini-2.5-flash#frag',
        'gemini-2.5-flash:generateContent',
        'model-optimizer-exp/../../evil?q=1',
        'model-optimizer-1..2',
        'model-optimizer-exp.',
        'model-optimizer-exp#frag',
        'model-optimizer-exp:predict',
        'prefix/projects/p/locations/l/endpoints/e',
        'projects/p/locations/l/endpoints/e/extra',
        'projects/../locations/l/endpoints/e',
        'projects/p..q/locations/l/endpoints/e',
        'projects/google..com:my-proj/locations/us-central1/endpoints/e',
        'projects/-.-:p/locations/l/endpoints/e',
        'projects/-example.com:my-proj/locations/us-central1/endpoints/e',
        'projects/example-.com:my-proj/locations/us-central1/endpoints/e',
        'projects/my-proj:action/locations/us-central1/endpoints/e',
        'projects/C:evil/locations/us-central1/endpoints/e',
        'projects/-bad/locations/us-central1/endpoints/e',
        'projects/_bad/locations/us-central1/endpoints/e',
        'projects/google.com:-bad/locations/us-central1/endpoints/e',
        'projects/google.com:_bad/locations/us-central1/publishers/google/models/gemini-2.0-flash',
        'projects/p/locations/../endpoints/e',
        'projects/p/locations/l/endpoints/e?foo=1',
        'projects/p/locations/l/endpoints/e#frag',
        'projects/p/locations/l/endpoints/e%20',
        'projects/p/locations/l/endpoints/e:predict',
        'projects/p/locations/l/endpoints/e with space',
        'projects/p/locations/l/endpoints/e\n',
        'projects/p\\evil/locations/l/endpoints/e',
        'prefix/projects/p/locations/l/publishers/google/models/gemini-2.5-flash',
        'projects/p/locations/l/publishers/google/models/gemini-2.5-flash/extra',
        'projects/my-proj:action/locations/us-central1/publishers/google/models/gemini-2.0-flash',
        'projects/google..com:my-proj/locations/us-central1/publishers/google/models/gemini-2.0-flash',
        'projects/example.com-:my-proj/locations/us-central1/publishers/google/models/gemini-2.0-flash',
        'projects/p/locations/../publishers/google/models/gemini-2.5-flash',
        'projects/p/locations/../publishers/google/models/gemini-2.5-flash?q=1',
        'projects/p/locations/l/publishers/google/models/gemini-1..5',
        'projects/p/locations/l/publishers/google/models/gemini-2.5-flash.',
        'projects/p/locations/l/publishers/google/models/gemini-2.5-flash?q=1',
        'projects/p/locations/l/publishers/google/models/gemini-2.5-flash#frag',
        'projects/p/locations/l/publishers/google/models/gemini-2.5-flash%20',
        'projects/p/locations/l/publishers/google/models/gemini-2.5-flash:generateContent',
        'projects/p/locations/l/publishers/google/models/gemini-2.0-flash@',
        'projects/p/locations/l/publishers/google/models/gemini-2.0-flash@001..2',
        'projects/p/locations/l/publishers/google/models/gemini-2.0-flash@001:predict',
      ];
      for (const model of invalidModels) {
        expect(matchesSupportedModel(model)).toBe(false);
        expect(() => LLMRegistry.resolve(model)).toThrow();
      }
    });

    it('matches gemma-4 models and rejects gemma-3 and malformed gemma-4 names', () => {
      for (const model of [
        'gemma-4',
        'gemma-4-31b-it',
        'gemma-4n-e4b-it',
        'gemma-4.1-it',
      ]) {
        expect(matchesSupportedModel(model)).toBe(true);
        expect(LLMRegistry.resolve(model)).toBe(Gemini);
      }

      expect(matchesSupportedModel('gemma-3-27b-it')).toBe(false);
      expect(LLMRegistry.resolve('gemma-3-27b-it')).not.toBe(Gemini);

      for (const invalidGemma4 of [
        'gemma-4/evil',
        'gemma-4..1',
        'gemma-4.',
        'gemma-4?q=1',
        'gemma-4#frag',
        'gemma-4:generateContent',
      ]) {
        expect(matchesSupportedModel(invalidGemma4)).toBe(false);
        expect(() => LLMRegistry.resolve(invalidGemma4)).toThrow();
      }
    });
  });
});

describe('Gemini computer use requests', () => {
  function makeContext(): Context {
    const invocationContext = new InvocationContext({
      invocationId: 'inv-1',
      agent: new LlmAgent({name: 'agent', model: 'gemini-flash-latest'}),
      session: createSession({id: 's1', appName: 'app', userId: 'u1'}),
      pluginManager: new PluginManager([]),
    });
    return new Context({invocationContext, functionCallId: 'fc-1'});
  }

  function makeComputerUseRequest(model: string) {
    const waitCalls: Array<Record<string, unknown>> = [];
    const waitTool = new ComputerUseTool({
      name: 'wait',
      description: 'Waits for the specified number of seconds.',
      screenSize: [1920, 1080],
      execute: (args) => {
        waitCalls.push(args);
        return {screenshot: new Uint8Array([1]), url: 'https://example.com'};
      },
    });
    const llmRequest: LlmRequest = {
      model,
      contents: [{role: 'user', parts: [{text: 'open the page'}]}],
      config: {
        systemInstruction: 'You are a browser agent.',
        tools: [{computerUse: {environment: Environment.ENVIRONMENT_BROWSER}}],
      },
      liveConnectConfig: {},
      toolsDict: {wait: waitTool},
    };
    return {llmRequest, waitTool, waitCalls};
  }

  async function send(llmRequest: LlmRequest) {
    const llm = new TestGemini({apiKey: 'test-key'});
    const generateContent = vi.fn().mockResolvedValue({
      candidates: [{content: {parts: [{text: 'ok'}]}}],
    });
    llm.apiClient.models.generateContent = generateContent;
    for await (const _response of llm.generateContentAsync(llmRequest)) {
      // Drain the generator so the request is sent.
    }
    return generateContent;
  }

  it.each(['gemini-2.5-computer-use-preview-10-2025', 'gemini-3-pro-preview'])(
    'drops the system instruction and adds wait_5_seconds for %s',
    async (model) => {
      const {llmRequest, waitTool, waitCalls} = makeComputerUseRequest(model);

      const generateContent = await send(llmRequest);

      expect(generateContent).toHaveBeenCalledWith(
        expect.objectContaining({
          config: expect.not.objectContaining({
            systemInstruction: expect.anything(),
          }),
        }),
      );
      expect(llmRequest.toolsDict['wait']).toBe(waitTool);
      const waitFiveSeconds = llmRequest.toolsDict['wait_5_seconds'];
      expect(waitFiveSeconds).toBeInstanceOf(ComputerUseTool);
      await waitFiveSeconds.runAsync({args: {}, toolContext: makeContext()});
      expect(waitCalls).toEqual([{seconds: 5}]);
    },
  );

  it('leaves a request without computer use alone', async () => {
    const {llmRequest, waitTool} = makeComputerUseRequest('gemini-2.5-flash');
    llmRequest.config = {systemInstruction: 'You are a browser agent.'};

    await send(llmRequest);

    expect(llmRequest.config.systemInstruction).toBe(
      'You are a browser agent.',
    );
    expect(llmRequest.toolsDict).toEqual({wait: waitTool});
  });

  it('handles a request when config is omitted', async () => {
    const {llmRequest, waitTool} = makeComputerUseRequest('gemini-2.5-flash');
    llmRequest.config = undefined;

    await send(llmRequest);

    expect(llmRequest.config).toEqual({
      httpOptions: {
        headers: new TestGemini({apiKey: 'test-key'}).getTrackingHeaders(),
      },
    });
    expect(llmRequest.toolsDict).toEqual({wait: waitTool});
  });

  it('does not add wait_5_seconds when wait is absent from toolsDict', async () => {
    const {llmRequest} = makeComputerUseRequest('gemini-2.5-flash');
    llmRequest.toolsDict = {};

    await send(llmRequest);

    expect(llmRequest.config?.systemInstruction).toBeUndefined();
    expect(llmRequest.toolsDict).toEqual({});
  });
});

describe('Gemini context caching integration', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('populates cacheMetadata on non-streaming responses with the right parameter order', async () => {
    const gemini = new Gemini({apiKey: 'test-key', model: 'gemini-2.5-flash'});
    const llmRequest: LlmRequest = {
      model: 'gemini-2.5-flash',
      contents: [
        {role: 'user', parts: [{text: 'Earlier question'}]},
        {role: 'model', parts: [{text: 'Earlier answer'}]},
        {role: 'user', parts: [{text: 'Hello'}]},
      ],
      config: {
        temperature: 0.1,
        systemInstruction: 'You are a helpful assistant.',
        tools: [
          {functionDeclarations: [{name: 'lookup', description: 'Lookup'}]},
        ],
        toolConfig: {
          functionCallingConfig: {mode: FunctionCallingConfigMode.AUTO},
        },
      },
      liveConnectConfig: {},
      toolsDict: {},
      cacheConfig: createContextCacheConfig({
        cacheIntervals: 10,
        ttlSeconds: 3600,
        minTokens: 100,
      }),
    };
    const fingerprint = generateCacheFingerprint(
      llmRequest,
      2,
      gemini.apiClient,
    );
    const nowSeconds = Date.now() / 1000;
    const cacheMetadata = createCacheMetadata({
      cacheName: 'projects/test/locations/us-central1/cachedContents/test123',
      expireTime: nowSeconds + 3600,
      fingerprint,
      invocationsUsed: 2,
      contentsCount: 2,
      createdAt: nowSeconds - 600,
    });
    llmRequest.cacheMetadata = cacheMetadata;

    const generateContentMock = vi.fn().mockResolvedValue({
      candidates: [
        {
          content: {
            role: 'model',
            parts: [{text: 'Hello, how can I help you?'}],
          },
          finishReason: FinishReason.STOP,
        },
      ],
      usageMetadata: {
        promptTokenCount: 1500,
        candidatesTokenCount: 150,
        cachedContentTokenCount: 800,
        totalTokenCount: 1650,
      },
    });
    gemini.apiClient.models.generateContent = generateContentMock;

    const populateSpy = vi.spyOn(
      GeminiContextCacheManager.prototype,
      'populateCacheMetadataInResponse',
    );

    const responses: LlmResponse[] = [];
    for await (const response of gemini.generateContentAsync(
      llmRequest,
      false,
    )) {
      responses.push(response);
    }

    expect(generateContentMock).toHaveBeenCalledTimes(1);
    const sentParams = generateContentMock.mock.calls[0]?.[0];
    expect(sentParams?.config?.cachedContent).toBe(cacheMetadata.cacheName);
    expect(sentParams?.config?.systemInstruction).toBeUndefined();
    expect(sentParams?.config?.tools).toBeUndefined();
    expect(sentParams?.config?.toolConfig).toBeUndefined();
    expect(sentParams?.contents).toEqual([
      {role: 'user', parts: [{text: 'Hello'}]},
    ]);

    expect(responses).toHaveLength(1);
    expect(responses[0].content?.parts?.[0]?.text).toBe(
      'Hello, how can I help you?',
    );
    expect(responses[0].cacheMetadata).toEqual(cacheMetadata);
    expect(responses[0].usageMetadata?.cachedContentTokenCount).toBe(800);
    expect(populateSpy).toHaveBeenCalledTimes(1);
    const [firstArg, secondArg] = populateSpy.mock.calls[0] ?? [];
    expect(firstArg).toBe(responses[0]);
    expect(secondArg).toEqual(cacheMetadata);
    expect(secondArg?.cacheName).toBe(cacheMetadata.cacheName);
    expect(secondArg?.invocationsUsed).toBe(2);
  });

  it('populates cacheMetadata on the final aggregated streaming response', async () => {
    const gemini = new Gemini({apiKey: 'test-key', model: 'gemini-2.5-flash'});
    const llmRequest: LlmRequest = {
      model: 'gemini-2.5-flash',
      contents: [
        {role: 'user', parts: [{text: 'Earlier question'}]},
        {role: 'model', parts: [{text: 'Earlier answer'}]},
        {role: 'user', parts: [{text: 'Hello'}]},
      ],
      config: {
        systemInstruction: 'You are a helpful assistant.',
        tools: [
          {functionDeclarations: [{name: 'lookup', description: 'Lookup'}]},
        ],
        toolConfig: {
          functionCallingConfig: {mode: FunctionCallingConfigMode.AUTO},
        },
      },
      liveConnectConfig: {},
      toolsDict: {},
      cacheConfig: createContextCacheConfig(),
    };
    const fingerprint = generateCacheFingerprint(
      llmRequest,
      2,
      gemini.apiClient,
    );
    const nowSeconds = Date.now() / 1000;
    const cacheMetadata = createCacheMetadata({
      cacheName: 'projects/test/locations/us-central1/cachedContents/stream123',
      expireTime: nowSeconds + 3600,
      fingerprint,
      invocationsUsed: 1,
      contentsCount: 2,
      createdAt: nowSeconds,
    });
    llmRequest.cacheMetadata = cacheMetadata;

    const generateContentStreamMock = vi.fn().mockResolvedValue([
      {
        candidates: [{content: {role: 'model', parts: [{text: 'Hello '}]}}],
      },
      {
        candidates: [
          {
            content: {role: 'model', parts: [{text: 'world'}]},
            finishReason: FinishReason.STOP,
          },
        ],
        usageMetadata: {
          promptTokenCount: 500,
          candidatesTokenCount: 20,
          cachedContentTokenCount: 400,
          totalTokenCount: 520,
        },
      },
    ]);
    gemini.apiClient.models.generateContentStream = generateContentStreamMock;

    const responses: LlmResponse[] = [];
    for await (const response of gemini.generateContentAsync(
      llmRequest,
      true,
    )) {
      responses.push(response);
    }

    expect(generateContentStreamMock).toHaveBeenCalledTimes(1);
    const sentParams = generateContentStreamMock.mock.calls[0]?.[0];
    expect(sentParams?.config?.cachedContent).toBe(cacheMetadata.cacheName);
    expect(sentParams?.config?.systemInstruction).toBeUndefined();
    expect(sentParams?.config?.tools).toBeUndefined();
    expect(sentParams?.config?.toolConfig).toBeUndefined();
    expect(sentParams?.contents).toEqual([
      {role: 'user', parts: [{text: 'Hello'}]},
    ]);

    expect(responses).toHaveLength(3);
    expect(responses[0].partial).toBe(true);
    expect(responses[0].cacheMetadata).toBeUndefined();
    expect(responses[1].partial).toBe(true);
    expect(responses[1].cacheMetadata).toBeUndefined();
    expect(responses[2].partial).toBe(false);
    expect(responses[2].cacheMetadata).toEqual(cacheMetadata);
    expect(responses[2].usageMetadata?.cachedContentTokenCount).toBe(400);
  });

  it('skips explicit context caching when useInteractionsApi is true', async () => {
    const gemini = new Gemini({
      apiKey: 'test-key',
      model: 'gemini-2.5-flash',
      useInteractionsApi: true,
    });
    const interactionsCreate = vi.fn().mockResolvedValue({
      id: 'inter-1',
      status: 'completed',
      steps: [{type: 'model_output', content: [{type: 'text', text: 'ok'}]}],
    });
    Reflect.set(gemini.apiClient.interactions, 'create', interactionsCreate);

    const cacheSpy = vi.spyOn(
      GeminiContextCacheManager.prototype,
      'handleContextCaching',
    );
    const llmRequest: LlmRequest = {
      model: 'gemini-2.5-flash',
      contents: [{role: 'user', parts: [{text: 'Hello'}]}],
      config: {systemInstruction: 'Keep unchanged'},
      liveConnectConfig: {},
      toolsDict: {},
      cacheConfig: createContextCacheConfig(),
    };
    const originalContents = structuredClone(llmRequest.contents);

    const responses: LlmResponse[] = [];
    for await (const response of gemini.generateContentAsync(llmRequest)) {
      responses.push(response);
    }

    expect(responses).toHaveLength(1);
    expect(cacheSpy).not.toHaveBeenCalled();
    expect(llmRequest.contents).toEqual(originalContents);
    expect(llmRequest.config?.systemInstruction).toBe('Keep unchanged');
    expect(llmRequest.config?.cachedContent).toBeUndefined();
  });

  it('preserves caller request config and contents when applying explicit caching for failover safety', async () => {
    const gemini = new Gemini({apiKey: 'test-key', model: 'gemini-2.5-flash'});
    const llmRequest: LlmRequest = {
      model: 'gemini-2.5-flash',
      contents: [
        {role: 'user', parts: [{text: 'Earlier question'}]},
        {role: 'model', parts: [{text: 'Earlier answer'}]},
        {role: 'user', parts: [{text: 'Current question'}]},
      ],
      config: {
        systemInstruction: 'Preserve me across failover.',
        tools: [
          {functionDeclarations: [{name: 'lookup', description: 'Lookup'}]},
        ],
        toolConfig: {
          functionCallingConfig: {mode: FunctionCallingConfigMode.AUTO},
        },
      },
      liveConnectConfig: {},
      toolsDict: {},
      cacheConfig: createContextCacheConfig(),
    };
    const fingerprint = generateCacheFingerprint(
      llmRequest,
      2,
      gemini.apiClient,
    );
    const nowSeconds = Date.now() / 1000;
    llmRequest.cacheMetadata = createCacheMetadata({
      cacheName: 'projects/test/locations/us-central1/cachedContents/active1',
      expireTime: nowSeconds + 3600,
      fingerprint,
      invocationsUsed: 1,
      contentsCount: 2,
      createdAt: nowSeconds,
    });
    const originalContents = structuredClone(llmRequest.contents);

    const generateContentMock = vi
      .fn()
      .mockRejectedValue(new Error('503 Service Unavailable'));
    gemini.apiClient.models.generateContent = generateContentMock;

    await expect(async () => {
      for await (const _ of gemini.generateContentAsync(llmRequest, false)) {
        // consume stream
      }
    }).rejects.toThrow('503 Service Unavailable');

    const sentParams = generateContentMock.mock.calls[0]?.[0];
    expect(sentParams?.config?.cachedContent).toBe(
      'projects/test/locations/us-central1/cachedContents/active1',
    );
    expect(sentParams?.config?.systemInstruction).toBeUndefined();
    expect(sentParams?.contents).toEqual([
      {role: 'user', parts: [{text: 'Current question'}]},
    ]);

    expect(llmRequest.contents).toEqual(originalContents);
    expect(llmRequest.config?.systemInstruction).toBe(
      'Preserve me across failover.',
    );
    expect(llmRequest.config?.tools).toHaveLength(1);
    expect(llmRequest.config?.toolConfig).toBeDefined();
    expect(llmRequest.config?.cachedContent).toBeUndefined();
  });

  it('leaves llmRequest.model undefined when caching runs on a request without an explicit model', async () => {
    const gemini = new Gemini({apiKey: 'test-key', model: 'gemini-2.5-flash'});
    const llmRequest: LlmRequest = {
      contents: [{role: 'user', parts: [{text: 'Hello'}]}],
      config: {systemInstruction: 'Preserve model field.'},
      liveConnectConfig: {},
      toolsDict: {},
      cacheConfig: createContextCacheConfig(),
    };

    const generateContentMock = vi
      .fn()
      .mockRejectedValue(new Error('503 Service Unavailable'));
    gemini.apiClient.models.generateContent = generateContentMock;

    await expect(async () => {
      for await (const _ of gemini.generateContentAsync(llmRequest, false)) {
        // consume stream
      }
    }).rejects.toThrow('503 Service Unavailable');

    const sentParams = generateContentMock.mock.calls[0]?.[0];
    expect(sentParams?.model).toBe('gemini-2.5-flash');
    expect(llmRequest.model).toBeUndefined();
  });

  it('cleans up a newly created cache if abortSignal aborts after handleContextCaching resolves', async () => {
    const gemini = new Gemini({apiKey: 'test-key', model: 'gemini-2.5-flash'});
    const controller = new AbortController();
    const deleteMock = vi.fn().mockResolvedValue(undefined);
    gemini.apiClient.caches.delete = deleteMock;

    const nowSeconds = Date.now() / 1000;
    const newCache = createCacheMetadata({
      cacheName: 'cachedContents/newlyCreated',
      expireTime: nowSeconds + 3600,
      fingerprint: 'a'.repeat(16),
      invocationsUsed: 1,
      contentsCount: 1,
      createdAt: nowSeconds,
    });
    vi.spyOn(
      GeminiContextCacheManager.prototype,
      'handleContextCaching',
    ).mockImplementation(async () => {
      controller.abort();
      return newCache;
    });

    const generateContentMock = vi.fn();
    gemini.apiClient.models.generateContent = generateContentMock;

    const llmRequest: LlmRequest = {
      model: 'gemini-2.5-flash',
      contents: [{role: 'user', parts: [{text: 'Hello'}]}],
      liveConnectConfig: {},
      toolsDict: {},
      cacheConfig: createContextCacheConfig(),
    };

    const responses: LlmResponse[] = [];
    for await (const response of gemini.generateContentAsync(
      llmRequest,
      false,
      controller.signal,
    )) {
      responses.push(response);
    }

    expect(responses).toEqual([]);
    expect(generateContentMock).not.toHaveBeenCalled();
    expect(deleteMock).toHaveBeenCalledTimes(1);
    expect(deleteMock).toHaveBeenCalledWith({
      name: 'cachedContents/newlyCreated',
    });

    deleteMock.mockClear();
    const reuseController = new AbortController();
    const reusedCache = createCacheMetadata({
      cacheName: 'cachedContents/reused',
      expireTime: nowSeconds + 3600,
      fingerprint: 'b'.repeat(16),
      invocationsUsed: 2,
      contentsCount: 1,
      createdAt: nowSeconds - 60,
    });
    vi.spyOn(
      GeminiContextCacheManager.prototype,
      'handleContextCaching',
    ).mockImplementation(async () => {
      reuseController.abort();
      return reusedCache;
    });

    const reusedRequest: LlmRequest = {
      model: 'gemini-2.5-flash',
      contents: [{role: 'user', parts: [{text: 'Hello'}]}],
      liveConnectConfig: {},
      toolsDict: {},
      cacheConfig: createContextCacheConfig(),
      cacheMetadata: reusedCache,
    };
    for await (const _ of gemini.generateContentAsync(
      reusedRequest,
      false,
      reuseController.signal,
    )) {
      // consume
    }
    expect(deleteMock).not.toHaveBeenCalled();
  });

  it('preserves avgLogprobs and logprobsResult on aggregated streaming responses', async () => {
    const gemini = new Gemini({apiKey: 'test-key', model: 'gemini-2.5-flash'});
    const logprobsResult = {
      chosenCandidates: [{token: 'world', tokenId: 7, logProbability: -0.15}],
    };
    gemini.apiClient.models.generateContentStream = vi.fn().mockResolvedValue([
      {
        candidates: [{content: {role: 'model', parts: [{text: 'Hello '}]}}],
      },
      {
        candidates: [{content: {role: 'model', parts: [{text: 'world'}]}}],
      },
      {
        candidates: [
          {
            finishReason: FinishReason.STOP,
            avgLogprobs: -0.15,
            logprobsResult,
          },
        ],
      },
    ]);

    const responses: LlmResponse[] = [];
    for await (const response of gemini.generateContentAsync(
      {
        model: 'gemini-2.5-flash',
        contents: [{role: 'user', parts: [{text: 'Hi'}]}],
        liveConnectConfig: {},
        toolsDict: {},
      },
      true,
    )) {
      responses.push(response);
    }

    expect(responses).toHaveLength(3);
    expect(responses[2].partial).toBe(false);
    expect(responses[2].content?.parts).toEqual([{text: 'Hello world'}]);
    expect(responses[2].avgLogprobs).toBe(-0.15);
    expect(responses[2].logprobsResult).toEqual(logprobsResult);
  });

  it('yields a final cacheMetadata response on a function-call-only stream without usageMetadata', async () => {
    const gemini = new Gemini({apiKey: 'test-key', model: 'gemini-2.5-flash'});
    const deleteMock = vi.fn().mockResolvedValue(undefined);
    gemini.apiClient.caches.delete = deleteMock;

    const nowSeconds = Date.now() / 1000;
    const newCache = createCacheMetadata({
      cacheName: 'cachedContents/fcStreamCache',
      expireTime: nowSeconds + 3600,
      fingerprint: 'c'.repeat(16),
      invocationsUsed: 1,
      contentsCount: 1,
      createdAt: nowSeconds,
    });
    vi.spyOn(
      GeminiContextCacheManager.prototype,
      'handleContextCaching',
    ).mockResolvedValue(newCache);

    gemini.apiClient.models.generateContentStream = vi.fn().mockResolvedValue([
      {
        candidates: [
          {
            content: {
              role: 'model',
              parts: [
                {
                  functionCall: {
                    name: 'lookupWeather',
                    args: {city: 'Boston'},
                  },
                },
              ],
            },
            finishReason: FinishReason.STOP,
          },
        ],
      },
    ]);

    const responses: LlmResponse[] = [];
    for await (const response of gemini.generateContentAsync(
      {
        model: 'gemini-2.5-flash',
        contents: [{role: 'user', parts: [{text: 'Weather?'}]}],
        liveConnectConfig: {},
        toolsDict: {},
        cacheConfig: createContextCacheConfig(),
      },
      true,
    )) {
      responses.push(response);
    }

    expect(responses).toHaveLength(1);
    expect(responses[0].partial).toBe(false);
    expect(responses[0].content?.parts?.[0]?.functionCall?.name).toBe(
      'lookupWeather',
    );
    expect(responses[0].cacheMetadata).toEqual(newCache);
    expect(deleteMock).not.toHaveBeenCalled();
  });

  it('yields a final cacheMetadata response when immediately flushed parts leave aggregator.close() empty', async () => {
    const gemini = new Gemini({apiKey: 'test-key', model: 'gemini-2.5-flash'});
    const deleteMock = vi.fn().mockResolvedValue(undefined);
    gemini.apiClient.caches.delete = deleteMock;

    const nowSeconds = Date.now() / 1000;
    const newCache = createCacheMetadata({
      cacheName: 'cachedContents/codeStreamCache',
      expireTime: nowSeconds + 3600,
      fingerprint: 'c'.repeat(16),
      invocationsUsed: 1,
      contentsCount: 1,
      createdAt: nowSeconds,
    });
    vi.spyOn(
      GeminiContextCacheManager.prototype,
      'handleContextCaching',
    ).mockResolvedValue(newCache);

    gemini.apiClient.models.generateContentStream = vi.fn().mockResolvedValue([
      {
        candidates: [
          {
            content: {
              role: 'model',
              parts: [
                {
                  executableCode: {
                    code: 'print(1)',
                    language: Language.PYTHON,
                  },
                },
              ],
            },
            finishReason: FinishReason.STOP,
          },
        ],
      },
    ]);

    const responses: LlmResponse[] = [];
    for await (const response of gemini.generateContentAsync(
      {
        model: 'gemini-2.5-flash',
        contents: [{role: 'user', parts: [{text: 'Run code'}]}],
        liveConnectConfig: {},
        toolsDict: {},
        cacheConfig: createContextCacheConfig(),
      },
      true,
    )) {
      responses.push(response);
    }

    expect(responses).toHaveLength(2);
    expect(responses[0].content?.parts?.[0]?.executableCode?.code).toBe(
      'print(1)',
    );
    expect(responses[1]).toEqual({
      partial: false,
      cacheMetadata: newCache,
    });
    expect(deleteMock).not.toHaveBeenCalled();
  });

  it('cleans up a newly created cache when generateContent throws, mid-stream aborts, or consumer breaks early', async () => {
    const gemini = new Gemini({apiKey: 'test-key', model: 'gemini-2.5-flash'});
    const deleteMock = vi.fn().mockResolvedValue(undefined);
    gemini.apiClient.caches.delete = deleteMock;

    const nowSeconds = Date.now() / 1000;
    const createdCache = createCacheMetadata({
      cacheName: 'cachedContents/leakedCandidate',
      expireTime: nowSeconds + 3600,
      fingerprint: 'd'.repeat(16),
      invocationsUsed: 1,
      contentsCount: 1,
      createdAt: nowSeconds,
    });
    vi.spyOn(
      GeminiContextCacheManager.prototype,
      'handleContextCaching',
    ).mockResolvedValue(createdCache);

    const makeCacheRequest = (): LlmRequest => ({
      model: 'gemini-2.5-flash',
      contents: [{role: 'user', parts: [{text: 'Hello'}]}],
      liveConnectConfig: {},
      toolsDict: {},
      cacheConfig: createContextCacheConfig(),
    });

    // 1. Non-streaming generateContent throws 503.
    gemini.apiClient.models.generateContent = vi
      .fn()
      .mockRejectedValue(new Error('503 Service Unavailable'));
    await expect(async () => {
      for await (const _ of gemini.generateContentAsync(
        makeCacheRequest(),
        false,
      )) {
        // unreachable
      }
    }).rejects.toThrow('503 Service Unavailable');
    expect(deleteMock).toHaveBeenCalledTimes(1);
    expect(deleteMock).toHaveBeenCalledWith({
      name: 'cachedContents/leakedCandidate',
    });

    // 2. Mid-stream AbortError cleans up without passing the aborted signal.
    deleteMock.mockClear();
    const controller = new AbortController();
    const abortErr = new DOMException('Aborted mid-stream', 'AbortError');
    gemini.apiClient.models.generateContentStream = vi.fn().mockResolvedValue(
      (async function* () {
        yield {
          candidates: [{content: {role: 'model', parts: [{text: 'Part 1'}]}}],
        };
        controller.abort(abortErr);
        throw abortErr;
      })(),
    );
    await expect(async () => {
      for await (const _ of gemini.generateContentAsync(
        makeCacheRequest(),
        true,
        controller.signal,
      )) {
        // consume partial chunk
      }
    }).rejects.toThrow('Aborted mid-stream');
    expect(deleteMock).toHaveBeenCalledTimes(1);
    expect(deleteMock).toHaveBeenCalledWith({
      name: 'cachedContents/leakedCandidate',
    });

    // 3. Consumer breaks early during streaming before cacheMetadata is yielded.
    deleteMock.mockClear();
    gemini.apiClient.models.generateContentStream = vi.fn().mockResolvedValue([
      {
        candidates: [{content: {role: 'model', parts: [{text: 'Part 1'}]}}],
      },
      {
        candidates: [{content: {role: 'model', parts: [{text: 'Part 2'}]}}],
      },
    ]);
    for await (const _ of gemini.generateContentAsync(
      makeCacheRequest(),
      true,
    )) {
      break;
    }
    expect(deleteMock).toHaveBeenCalledTimes(1);
    expect(deleteMock).toHaveBeenCalledWith({
      name: 'cachedContents/leakedCandidate',
    });

    // 4. Empty stream with no yielded chunks cleans up newly created cache.
    deleteMock.mockClear();
    gemini.apiClient.models.generateContentStream = vi
      .fn()
      .mockResolvedValue([]);
    const emptyStreamResponses: LlmResponse[] = [];
    for await (const response of gemini.generateContentAsync(
      makeCacheRequest(),
      true,
    )) {
      emptyStreamResponses.push(response);
    }
    expect(emptyStreamResponses).toEqual([]);
    expect(deleteMock).toHaveBeenCalledTimes(1);
    expect(deleteMock).toHaveBeenCalledWith({
      name: 'cachedContents/leakedCandidate',
    });

    // 5. Reused cache is not deleted when generateContent throws.
    deleteMock.mockClear();
    const reusedReq = makeCacheRequest();
    reusedReq.cacheMetadata = createdCache;
    gemini.apiClient.models.generateContent = vi
      .fn()
      .mockRejectedValue(new Error('503 Service Unavailable'));
    await expect(async () => {
      for await (const _ of gemini.generateContentAsync(reusedReq, false)) {
        // unreachable
      }
    }).rejects.toThrow('503 Service Unavailable');
    expect(deleteMock).not.toHaveBeenCalled();
  });

  it('rejects an invalid explicit config.cachedContent even when cacheConfig is unset', async () => {
    const gemini = new Gemini({apiKey: 'test-key', model: 'gemini-2.5-flash'});
    const generateContentMock = vi.fn();
    gemini.apiClient.models.generateContent = generateContentMock;

    await expect(async () => {
      for await (const _ of gemini.generateContentAsync(
        {
          model: 'gemini-2.5-flash',
          contents: [{role: 'user', parts: [{text: 'Hello'}]}],
          config: {cachedContent: 'cachedContents/../models/evil'},
          liveConnectConfig: {},
          toolsDict: {},
        },
        false,
      )) {
        // unreachable
      }
    }).rejects.toThrow(InputValidationError);
    expect(generateContentMock).not.toHaveBeenCalled();
  });

  it.each([
    'bare-cache-id-123',
    'locations/us-central1/cachedContents/seed456',
  ])(
    'accepts shorthand config.cachedContent %s both without and with cacheConfig',
    async (cachedContentName) => {
      const gemini = new Gemini({
        apiKey: 'test-key',
        model: 'gemini-2.5-flash',
      });
      const generateContentMock = vi.fn().mockResolvedValue({
        candidates: [{content: {role: 'model', parts: [{text: 'ok'}]}}],
      });
      gemini.apiClient.models.generateContent = generateContentMock;

      // Without cacheConfig: shorthand cachedContent is preserved and sent.
      const withoutConfigResponses: LlmResponse[] = [];
      for await (const response of gemini.generateContentAsync(
        {
          model: 'gemini-2.5-flash',
          contents: [{role: 'user', parts: [{text: 'Hello'}]}],
          config: {cachedContent: cachedContentName},
          liveConnectConfig: {},
          toolsDict: {},
        },
        false,
      )) {
        withoutConfigResponses.push(response);
      }

      expect(withoutConfigResponses).toHaveLength(1);
      expect(withoutConfigResponses[0].cacheMetadata).toBeUndefined();
      expect(generateContentMock).toHaveBeenCalledTimes(1);
      expect(
        generateContentMock.mock.calls[0]?.[0]?.config?.cachedContent,
      ).toBe(cachedContentName);

      // With cacheConfig: shorthand cachedContent attaches as a seed cache.
      generateContentMock.mockClear();
      const withConfigResponses: LlmResponse[] = [];
      for await (const response of gemini.generateContentAsync(
        {
          model: 'gemini-2.5-flash',
          contents: [{role: 'user', parts: [{text: 'Hello'}]}],
          config: {
            cachedContent: cachedContentName,
            systemInstruction: 'Seed instruction',
          },
          liveConnectConfig: {},
          toolsDict: {},
          cacheConfig: createContextCacheConfig(),
        },
        false,
      )) {
        withConfigResponses.push(response);
      }

      expect(withConfigResponses).toHaveLength(1);
      expect(withConfigResponses[0].cacheMetadata?.cacheName).toBe(
        cachedContentName,
      );
      expect(withConfigResponses[0].cacheMetadata?.createdAt).toBeUndefined();
      expect(generateContentMock).toHaveBeenCalledTimes(1);
      expect(
        generateContentMock.mock.calls[0]?.[0]?.config?.cachedContent,
      ).toBe(cachedContentName);
      expect(
        generateContentMock.mock.calls[0]?.[0]?.config?.systemInstruction,
      ).toBeUndefined();
    },
  );
});

describe('buildRequestLog', () => {
  let savedLogger: Logger;

  beforeEach(() => {
    savedLogger = getLogger();
  });

  afterEach(() => {
    setLogger(savedLogger);
    setLogLevel(LogLevel.INFO);
    vi.restoreAllMocks();
  });

  it('includes config with multiple tool types while excluding functionDeclarations and systemInstruction', () => {
    const tool: Tool = {
      functionDeclarations: [
        {
          name: 'testFunction',
          description: 'A test function',
          parameters: {type: Type.OBJECT, properties: {}},
        },
      ],
      googleSearch: {},
      codeExecution: {},
    };
    const request: LlmRequest = {
      model: 'gemini-2.5-flash',
      contents: [{role: 'user', parts: [{text: 'Hello'}]}],
      config: {
        temperature: 0.7,
        maxOutputTokens: 500,
        systemInstruction: 'You are a helpful assistant',
        tools: [tool],
      },
      liveConnectConfig: {},
      toolsDict: {},
    };

    const logOutput = buildRequestLog(request);

    expect(logOutput).toContain('Config:');
    expect(logOutput).toContain('"temperature":0.7');
    expect(logOutput).toContain('"maxOutputTokens":500');
    expect(logOutput).toContain('"googleSearch"');
    expect(logOutput).toContain('"codeExecution"');

    const configSection = logOutput.split('Config:')[1]?.split('Contents:')[0];
    expect(configSection).toBeDefined();
    expect(configSection).not.toContain('"functionDeclarations"');
    expect(configSection).not.toContain('"systemInstruction"');

    const functionsSection = logOutput.split('Functions:')[1];
    expect(functionsSection).toContain('testFunction');
  });

  it('extracts functionDeclarations from a non-first tool entry', () => {
    const tool1: Tool = {googleSearch: {}};
    const tool2: Tool = {
      functionDeclarations: [
        {
          name: 'myFunction',
          description: 'A test function',
          parametersJsonSchema: {type: 'object', properties: {}},
        },
      ],
      codeExecution: {},
    };
    const request: LlmRequest = {
      model: 'gemini-2.5-flash',
      contents: [{role: 'user', parts: [{text: 'Hello'}]}],
      config: {
        temperature: 0.5,
        systemInstruction: 'You are a helpful assistant',
        tools: [tool1, tool2],
      },
      liveConnectConfig: {},
      toolsDict: {},
    };

    const logOutput = buildRequestLog(request);

    expect(logOutput.split('Functions:')[1]).toContain('myFunction');

    const configSection = logOutput.split('Config:')[1]?.split('---')[0];
    expect(configSection).toContain('"googleSearch"');
    expect(configSection).toContain('"codeExecution"');
    expect(configSection).not.toContain('"functionDeclarations"');
  });

  it('handles CallableTool, omitted config, omitted content parts, inlineData bytes, BigInt, and cycles safely', () => {
    const callableTool: CallableTool = {
      tool: async () => ({}),
      callTool: async () => [],
    };
    const circular: Record<string, unknown> = {label: 'loop'};
    circular['cycle'] = circular;

    const requestWithMocks: LlmRequest = {
      model: 'gemini-2.5-flash',
      contents: [
        {role: 'user'},
        {
          role: 'user',
          parts: [
            {
              inlineData: {
                data: 'secret-inline-bytes',
                mimeType: 'image/png',
              },
            },
          ],
        },
      ],
      config: {
        temperature: 0.2,
        responseJsonSchema: {
          count: BigInt(42),
          circular,
        },
        tools: [
          callableTool,
          {
            functionDeclarations: [
              {
                name: 'inspectItem',
                description: 'Inspect an item.',
                responseJsonSchema: {type: 'object'},
              },
            ],
          },
        ],
      },
      liveConnectConfig: {},
      toolsDict: {},
    };

    const logOutput = buildRequestLog(requestWithMocks);
    expect(logOutput).toContain('[CallableTool]');
    expect(logOutput).toContain('"mimeType":"image/png"');
    expect(logOutput).not.toContain('secret-inline-bytes');
    expect(logOutput).toContain('"42"');
    expect(logOutput).toContain('[Circular]');
    expect(logOutput).toContain('inspectItem');

    const noConfigLog = buildRequestLog({
      model: 'gemini-2.5-flash',
      contents: [{role: 'user', parts: [{text: 'Hi'}]}],
      config: undefined,
      liveConnectConfig: {},
      toolsDict: {},
    });
    expect(noConfigLog).toContain('Config:\n{}\n');

    const toolsWithoutDeclsLog = buildRequestLog({
      model: 'gemini-2.5-flash',
      contents: [{role: 'user', parts: [{text: 'Hi'}]}],
      config: {temperature: 0.4, tools: [{googleSearch: {}}]},
      liveConnectConfig: {},
      toolsDict: {},
    });
    const toolsConfigSection = toolsWithoutDeclsLog
      .split('Config:')[1]
      ?.split('---')[0];
    expect(toolsConfigSection).toContain('"temperature":0.4');
    expect(toolsConfigSection).not.toContain('"tools"');
  });

  it('omits all httpOptions fields and abortSignal from the log', () => {
    const controller = new AbortController();
    const request: LlmRequest = {
      model: 'gemini-2.5-flash',
      contents: [{role: 'user', parts: [{text: 'Hello'}]}],
      config: {
        temperature: 0.7,
        abortSignal: controller.signal,
        httpOptions: {
          headers: {Authorization: 'Bearer secret-token'},
          extraBody: {secretKey: 'some-secret'},
          baseUrl: 'https://signed.example.com/api?sig=url-secret',
          apiVersion: 'v1beta',
          timeout: 1234,
          retryOptions: {attempts: 3},
        },
      },
      liveConnectConfig: {},
      toolsDict: {},
    };

    const logOutput = buildRequestLog(request);

    expect(logOutput).toContain('"temperature":0.7');
    expect(logOutput).not.toContain('httpOptions');
    expect(logOutput).not.toContain('abortSignal');
    expect(logOutput).not.toContain('secret-token');
    expect(logOutput).not.toContain('some-secret');
    expect(logOutput).not.toContain('signed.example.com');
    expect(logOutput).not.toContain('url-secret');
    expect(logOutput).not.toContain('1234');
    expect(logOutput).not.toContain('apiVersion');
    expect(logOutput).not.toContain('retryOptions');
  });

  it('returns <error building config log> when config access or JSON.stringify throws', () => {
    const throwingConfig: Record<string, unknown> = {
      httpOptions: {headers: {Authorization: 'Bearer never-leak'}},
    };
    Object.defineProperty(throwingConfig, 'temperature', {
      enumerable: true,
      get() {
        throw new Error('getter failed');
      },
    });

    const getterErrorLog = buildRequestLog({
      model: 'gemini-2.5-flash',
      contents: [{role: 'user', parts: [{text: 'Hello'}]}],
      config: throwingConfig,
      liveConnectConfig: {},
      toolsDict: {},
    });

    expect(getterErrorLog).toContain('<error building config log>');
    expect(getterErrorLog).not.toContain('never-leak');

    const originalStringify = JSON.stringify;
    let calls = 0;
    vi.spyOn(JSON, 'stringify').mockImplementation((...args) => {
      calls += 1;
      if (calls === 2) {
        throw new Error('stringify failed');
      }
      return originalStringify(...args);
    });

    const stringifyErrorLog = buildRequestLog({
      model: 'gemini-2.5-flash',
      contents: [{role: 'user', parts: [{text: 'Hello'}]}],
      config: {
        temperature: 0.7,
        httpOptions: {headers: {Authorization: 'Bearer never-leak'}},
      },
      liveConnectConfig: {},
      toolsDict: {},
    });

    expect(stringifyErrorLog).toContain('<error building config log>');
    expect(stringifyErrorLog).not.toContain('never-leak');
  });

  it('logs sanitized request via logger.debug in Gemini.generateContentAsync', async () => {
    const debugSpy = vi.spyOn(logger, 'debug').mockImplementation(() => {});
    const gemini = new Gemini({apiKey: 'test-key', model: 'gemini-2.5-flash'});
    gemini.apiClient.models.generateContent = vi.fn().mockResolvedValue({
      candidates: [
        {
          content: {role: 'model', parts: [{text: 'ok'}]},
          finishReason: FinishReason.STOP,
        },
      ],
    });

    const request: LlmRequest = {
      model: 'gemini-2.5-flash',
      contents: [{role: 'user', parts: [{text: 'Hello'}]}],
      config: {
        temperature: 0.1,
        httpOptions: {
          headers: {Authorization: 'Bearer sentinel-request-credential'},
        },
      },
      liveConnectConfig: {},
      toolsDict: {},
    };

    setLogLevel(LogLevel.DEBUG);
    for await (const _ of gemini.generateContentAsync(request, false)) {
      // consume response
    }

    expect(debugSpy).toHaveBeenCalledTimes(1);
    const loggedMessage = String(debugSpy.mock.calls[0]?.[0] ?? '');
    expect(loggedMessage).toContain('LLM Request:');
    expect(loggedMessage).toContain('"temperature":0.1');
    expect(loggedMessage).not.toContain('sentinel-request-credential');
  });

  it('handles malformed contents, parts, and functionDeclarations entries without throwing', () => {
    const malformedContent: Record<string, unknown> = {role: 'user'};
    Reflect.set(malformedContent, 'parts', 'not-an-array');

    const throwingPartsContent: Record<string, unknown> = {role: 'user'};
    Object.defineProperty(throwingPartsContent, 'parts', {
      enumerable: true,
      get() {
        throw new Error('parts getter failed');
      },
    });

    const throwingDecl: Record<string, unknown> = {name: 'brokenTool'};
    Object.defineProperty(throwingDecl, 'parameters', {
      enumerable: true,
      get() {
        throw new Error('parameters getter failed');
      },
    });

    const contentsWithUndefined: unknown[] = [
      undefined,
      malformedContent,
      throwingPartsContent,
      {role: 'user', parts: [undefined, {text: 'ok'}]},
    ];
    const request: LlmRequest = {
      model: 'gemini-2.5-flash',
      contents: [],
      config: {
        tools: [{functionDeclarations: []}],
      },
      liveConnectConfig: {},
      toolsDict: {},
    };
    Reflect.set(request, 'contents', contentsWithUndefined);
    Reflect.set(request.config?.tools?.[0] ?? {}, 'functionDeclarations', [
      undefined,
      throwingDecl,
    ]);

    const logOutput = buildRequestLog(request);

    expect(logOutput).toContain('LLM Request:');
    expect(logOutput).toContain('<error building content log>');
    expect(logOutput).toContain('<error building function declaration log>');
    expect(logOutput).toContain('"text":"ok"');

    const throwingConfigRequest: LlmRequest = {
      model: 'gemini-2.5-flash',
      contents: [{role: 'user', parts: [{text: 'Hi'}]}],
      liveConnectConfig: {},
      toolsDict: {},
    };
    Object.defineProperty(throwingConfigRequest, 'config', {
      enumerable: true,
      get() {
        throw new Error('config getter failed');
      },
    });

    expect(buildRequestLog(throwingConfigRequest)).toContain(
      '<error building config log>',
    );
  });

  it('does not fail Gemini.generateContentAsync when debug logging throws', async () => {
    const debugSpy = vi.spyOn(logger, 'debug').mockImplementation(() => {
      throw new Error('debug logger unavailable');
    });
    const gemini = new Gemini({apiKey: 'test-key', model: 'gemini-2.5-flash'});
    gemini.apiClient.models.generateContent = vi.fn().mockResolvedValue({
      candidates: [
        {
          content: {role: 'model', parts: [{text: 'ok'}]},
          finishReason: FinishReason.STOP,
        },
      ],
    });

    const responses: LlmResponse[] = [];
    setLogLevel(LogLevel.DEBUG);
    for await (const response of gemini.generateContentAsync(
      {
        model: 'gemini-2.5-flash',
        contents: [{role: 'user', parts: [{text: 'Hello'}]}],
        liveConnectConfig: {},
        toolsDict: {},
      },
      false,
    )) {
      responses.push(response);
    }

    expect(debugSpy).toHaveBeenCalledTimes(2);
    expect(debugSpy).toHaveBeenCalledWith(
      expect.stringContaining('LLM Request:'),
    );
    expect(debugSpy).toHaveBeenCalledWith(
      expect.stringContaining(
        'Failed to build request log: debug logger unavailable',
      ),
    );
    expect(responses).toHaveLength(1);
    expect(responses[0]?.content?.parts?.[0]?.text).toBe('ok');
  });

  const inlineSystemData = {
    data: 'secret-system-inline-bytes',
    mimeType: 'image/png',
    displayName: 'system-diagram.png',
  };

  it.each<{label: string; systemInstruction: ContentUnion}>([
    {
      label: 'Content',
      systemInstruction: {
        role: 'system',
        parts: [{text: 'Follow diagram.'}, {inlineData: inlineSystemData}],
      },
    },
    {label: 'single Part', systemInstruction: {inlineData: inlineSystemData}},
    {
      label: 'PartUnion array',
      systemInstruction: ['Follow diagram.', {inlineData: inlineSystemData}],
    },
  ])(
    'redacts inlineData.data in buildSystemInstructionLog for $label systemInstruction',
    ({systemInstruction}) => {
      const logOutput = buildRequestLog({
        model: 'gemini-2.5-flash',
        contents: [{role: 'user', parts: [{text: 'Hello'}]}],
        config: {systemInstruction},
        liveConnectConfig: {},
        toolsDict: {},
      });

      const sysSection = logOutput
        .split('System Instruction:')[1]
        ?.split('---')[0];
      expect(sysSection).toContain('"mimeType":"image/png"');
      expect(sysSection).toContain('"displayName":"system-diagram.png"');
      expect(sysSection).not.toContain('secret-system-inline-bytes');
      expect(inlineSystemData.data).toBe('secret-system-inline-bytes');
    },
  );

  it.each<{label: string; systemInstruction: ContentUnion}>([
    {
      label: 'Content.parts',
      systemInstruction: Object.defineProperty<Content>(
        {role: 'system'},
        'parts',
        {
          enumerable: true,
          get() {
            throw new Error('parts getter failed');
          },
        },
      ),
    },
    {
      label: 'Part.inlineData',
      systemInstruction: [
        Object.defineProperty<Part>({}, 'inlineData', {
          enumerable: true,
          get() {
            throw new Error('inlineData getter failed');
          },
        }),
      ],
    },
  ])(
    'returns <error building system instruction log> when $label getter throws',
    ({systemInstruction}) => {
      const logOutput = buildRequestLog({
        model: 'gemini-2.5-flash',
        contents: [{role: 'user', parts: [{text: 'Hello'}]}],
        config: {systemInstruction},
        liveConnectConfig: {},
        toolsDict: {},
      });
      expect(logOutput).toContain('<error building system instruction log>');
    },
  );

  function createMockGeminiWithSchemaProbe() {
    const gemini = new Gemini({
      apiKey: 'test-key',
      model: 'gemini-2.5-flash',
    });
    gemini.apiClient.models.generateContent = vi.fn().mockResolvedValue({
      candidates: [
        {
          content: {role: 'model', parts: [{text: 'ok'}]},
          finishReason: FinishReason.STOP,
        },
      ],
    });
    const schemaGetterSpy = vi.fn(() => ({type: 'object'}));
    const config: NonNullable<LlmRequest['config']> = {};
    Object.defineProperty(config, 'responseJsonSchema', {
      enumerable: true,
      get: schemaGetterSpy,
    });
    const request: LlmRequest = {
      model: 'gemini-2.5-flash',
      contents: [{role: 'user', parts: [{text: 'Hello'}]}],
      config,
      liveConnectConfig: {},
      toolsDict: {},
    };
    return {gemini, request, schemaGetterSpy};
  }

  const customLoggerWithoutIsLevelEnabled: Logger = {
    setLogLevel: () => {},
    log: () => {},
    debug: () => {},
    info: () => {},
    warn: () => {},
    error: () => {},
  };

  it.each([
    {
      label: 'LogLevel.INFO',
      configure: () => setLogLevel(LogLevel.INFO),
      expectedCalls: 0,
    },
    {
      label: 'setLogger(null)',
      configure: () => setLogger(null),
      expectedCalls: 0,
    },
    {
      label: 'custom logger without isLevelEnabled',
      configure: () => setLogger(customLoggerWithoutIsLevelEnabled),
      expectedCalls: 1,
    },
  ])(
    'gates buildRequestLog and logger.debug ($label)',
    async ({configure, expectedCalls}) => {
      const debugSpy = vi.spyOn(logger, 'debug').mockImplementation(() => {});
      const {gemini, request, schemaGetterSpy} =
        createMockGeminiWithSchemaProbe();

      configure();
      for await (const _ of gemini.generateContentAsync(request, false)) {
        // consume response
      }

      expect(debugSpy).toHaveBeenCalledTimes(expectedCalls);
      expect(schemaGetterSpy).toHaveBeenCalledTimes(expectedCalls);
    },
  );

  it('formats function declarations with Schema, JSON schema, empty properties fallback, and null schemas', () => {
    const logOutput = buildRequestLog({
      model: 'gemini-2.5-flash',
      contents: [{role: 'user', parts: [{text: 'Hello'}]}],
      config: {
        tools: [
          {
            functionDeclarations: [
              {
                name: 'fn1',
                parameters: {
                  type: Type.OBJECT,
                  properties: {p1: {type: Type.STRING}},
                },
                response: {type: Type.BOOLEAN},
              },
              {
                name: 'fn2',
                parameters: {type: Type.OBJECT, properties: {}},
                parametersJsonSchema: {
                  type: 'object',
                  properties: {p2: {type: 'integer'}},
                },
                responseJsonSchema: {type: 'string'},
              },
              {
                name: 'fn3',
                parametersJsonSchema: null,
                responseJsonSchema: null,
              },
            ],
          },
        ],
      },
      liveConnectConfig: {},
      toolsDict: {},
    });

    const functionsSection = logOutput.split('Functions:')[1] ?? '';
    expect(functionsSection).toContain(
      'fn1: {"p1":{"type":"STRING"}} -> {"type":"BOOLEAN"}',
    );
    expect(functionsSection).toContain(
      'fn2: {"type":"object","properties":{"p2":{"type":"integer"}}} -> {"type":"string"}',
    );
    expect(functionsSection).toContain('fn3: {} ');
    expect(functionsSection).not.toContain('null');
  });
});

describe('sanitizeForJson', () => {
  const paddedBuffer = new Uint8Array([0, 1, 2, 3]).buffer;

  it.each<{
    name: string;
    input: () => unknown;
    options?: SanitizeForJsonOptions;
    expected: unknown;
  }>([
    {
      name: 'masks binary views as [Binary] in log mode',
      input: () => new Int16Array(paddedBuffer, 2, 1),
      expected: '[Binary]',
    },
    {
      name: 'base64-encodes sliced ArrayBufferView honoring byteOffset in functionResponse mode',
      input: () => new Int16Array(paddedBuffer, 2, 1),
      options: {mode: 'functionResponse'},
      expected: 'AgM=',
    },
    {
      name: 'falls back to error name for empty-message Error in log mode',
      input: () => new Error(''),
      expected: 'Error',
    },
    {
      name: 'formats Error via formatError in functionResponse mode',
      input: () => new Error(''),
      options: {mode: 'functionResponse'},
      expected: 'Unknown error',
    },
    {
      name: 'formats AbortSignal and CallableTool placeholders in log mode',
      input: () => ({
        signal: new AbortController().signal,
        tool: {tool: async () => ({}), callTool: async () => []},
      }),
      expected: {signal: '[AbortSignal]', tool: '[CallableTool]'},
    },
    {
      name: 'serializes Map as entry tuples in log mode',
      input: () => new Map([['a', 1]]),
      expected: [['a', 1]],
    },
    {
      name: 'ignores toJSON in log mode',
      input: () =>
        new (class {
          raw = 'kept';
          toJSON() {
            return {ignored: true};
          }
        })(),
      expected: {raw: 'kept'},
    },
    {
      name: 'maps undefined toJSON return value to null in functionResponse mode',
      input: () => ({toJSON: () => undefined}),
      options: {mode: 'functionResponse'},
      expected: null,
    },
    {
      name: 'falls through when toJSON returns this in functionResponse mode',
      input: () =>
        new (class {
          kept = 'value';
          toJSON() {
            return this;
          }
        })(),
      options: {mode: 'functionResponse'},
      expected: {kept: 'value'},
    },
  ])('$name', ({input, options, expected}) => {
    expect(sanitizeForJson(input(), options)).toEqual(expected);
  });

  it('replaces throwing getters by default, rethrows when configured, and propagates throwing toJSON in functionResponse mode', () => {
    const throwingObj: Record<string, unknown> = {ok: 1};
    Object.defineProperty(throwingObj, 'bad', {
      enumerable: true,
      get() {
        throw new Error('getter boom');
      },
    });
    const throwingToJson = Object.defineProperty({}, 'toJSON', {
      get() {
        throw new Error('toJSON boom');
      },
    });

    expect(sanitizeForJson(throwingObj)).toEqual({ok: 1, bad: '[Unreadable]'});
    expect(() =>
      sanitizeForJson(throwingObj, {rethrowGetterErrors: true}),
    ).toThrow('getter boom');
    expect(sanitizeForJson(throwingToJson)).toEqual({});
    expect(() =>
      sanitizeForJson(throwingToJson, {mode: 'functionResponse'}),
    ).toThrow('toJSON boom');
  });
});

describe('Gemini context caching telemetry', () => {
  const spanExporter = new InMemorySpanExporter();
  const contextManager = new AsyncLocalStorageContextManager();
  const tracerProvider = new BasicTracerProvider({
    spanProcessors: [new SimpleSpanProcessor(spanExporter)],
  });

  beforeAll(() => {
    context.setGlobalContextManager(contextManager.enable());
    trace.setGlobalTracerProvider(tracerProvider);
  });

  afterAll(async () => {
    await tracerProvider.shutdown();
    trace.disable();
    context.disable();
    contextManager.disable();
  });

  beforeEach(() => {
    spanExporter.reset();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  function createCachingRequest(
    cacheMetadata?: LlmRequest['cacheMetadata'],
  ): LlmRequest {
    return {
      model: 'gemini-2.5-flash',
      contents: [
        {role: 'user', parts: [{text: 'Earlier question'}]},
        {role: 'model', parts: [{text: 'Earlier answer'}]},
        {role: 'user', parts: [{text: 'Current question'}]},
      ],
      config: {
        systemInstruction: 'You are a helpful assistant.',
        tools: [
          {functionDeclarations: [{name: 'lookup', description: 'Lookup'}]},
        ],
      },
      liveConnectConfig: {},
      toolsDict: {},
      cacheConfig: createContextCacheConfig({
        cacheIntervals: 10,
        ttlSeconds: 1800,
        minTokens: 100,
      }),
      cacheMetadata,
    };
  }

  function createStubbedGemini(useInteractionsApi = false): Gemini {
    const gemini = new Gemini({
      apiKey: 'test-key',
      model: 'gemini-2.5-flash',
      useInteractionsApi,
    });
    gemini.apiClient.models.generateContent = vi.fn().mockResolvedValue({
      candidates: [
        {
          content: {role: 'model', parts: [{text: 'ok'}]},
          finishReason: FinishReason.STOP,
        },
      ],
    });
    return gemini;
  }

  it('emits fingerprint_only on turn 1 and nests create_cache under active_cache handle_context_caching on turn 2', async () => {
    const gemini = createStubbedGemini();
    const createdCacheName =
      'projects/test/locations/us-central1/cachedContents/created123';
    gemini.apiClient.caches.create = vi
      .fn()
      .mockResolvedValue({name: createdCacheName});

    const turn1Responses: LlmResponse[] = [];
    for await (const response of gemini.generateContentAsync(
      createCachingRequest(),
      false,
    )) {
      turn1Responses.push(response);
    }

    const turn1HandleSpans = spanExporter
      .getFinishedSpans()
      .filter((span) => span.name === 'handle_context_caching');
    expect(turn1HandleSpans).toHaveLength(1);
    expect(turn1HandleSpans[0].attributes['cache_action']).toBe(
      'fingerprint_only',
    );
    expect(turn1HandleSpans[0].attributes).not.toHaveProperty('cache_name');
    expect(
      spanExporter
        .getFinishedSpans()
        .filter((span) => span.name === 'create_cache'),
    ).toHaveLength(0);

    spanExporter.reset();
    const turn2Request = createCachingRequest(turn1Responses[0]?.cacheMetadata);
    turn2Request.cacheableContentsTokenCount = 30_000;

    for await (const _ of gemini.generateContentAsync(turn2Request, false)) {
      // consume response
    }

    const spans = spanExporter.getFinishedSpans();
    const handleSpans = spans.filter(
      (span) => span.name === 'handle_context_caching',
    );
    const createSpans = spans.filter((span) => span.name === 'create_cache');
    expect(handleSpans).toHaveLength(1);
    expect(createSpans).toHaveLength(1);
    expect(handleSpans[0].attributes['cache_action']).toBe('active_cache');
    expect(handleSpans[0].attributes['cache_name']).toBe(createdCacheName);
    expect(createSpans[0].parentSpanContext?.spanId).toBe(
      handleSpans[0].spanContext().spanId,
    );
    expect(createSpans[0].attributes['cache_contents_count']).toBe(2);
    expect(createSpans[0].attributes['model']).toBe('gemini-2.5-flash');
    expect(createSpans[0].attributes['ttl_seconds']).toBe(1800);
    expect(createSpans[0].attributes['cache_name']).toBe(createdCacheName);
  });

  it('does not emit handle_context_caching when cacheConfig is unset or useInteractionsApi is true', async () => {
    const gemini = createStubbedGemini();
    const requestWithoutCacheConfig: LlmRequest = {
      model: 'gemini-2.5-flash',
      contents: [{role: 'user', parts: [{text: 'Hello'}]}],
      liveConnectConfig: {},
      toolsDict: {},
    };
    for await (const _ of gemini.generateContentAsync(
      requestWithoutCacheConfig,
      false,
    )) {
      // consume response
    }

    const interactionsGemini = createStubbedGemini(true);
    Reflect.set(
      interactionsGemini.apiClient.interactions,
      'create',
      vi.fn().mockResolvedValue({
        id: 'inter-1',
        status: 'completed',
        steps: [{type: 'model_output', content: [{type: 'text', text: 'ok'}]}],
      }),
    );
    for await (const _ of interactionsGemini.generateContentAsync(
      createCachingRequest(),
      false,
    )) {
      // consume response
    }

    const spans = spanExporter.getFinishedSpans();
    expect(
      spans.filter((span) => span.name === 'handle_context_caching'),
    ).toHaveLength(0);
    expect(spans.filter((span) => span.name === 'create_cache')).toHaveLength(
      0,
    );
  });
});

describe('Gemini StreamingMode.SSE promptFeedback end-to-end', () => {
  it.each([
    {
      label: 'without usageMetadata',
      usageMetadata: undefined,
    },
    {
      label: 'with usageMetadata',
      usageMetadata: {promptTokenCount: 7, totalTokenCount: 7},
    },
  ])(
    'emits one error event and invokes afterModelCallback once ($label)',
    async ({usageMetadata}) => {
      const blockedChunk = new GenerateContentResponse();
      blockedChunk.promptFeedback = {
        blockReason: BlockedReason.PROHIBITED_CONTENT,
        blockReasonMessage: 'Prompt was blocked.',
      };
      if (usageMetadata) {
        blockedChunk.usageMetadata = usageMetadata;
      }

      const model = new Gemini({model: 'gemini-2.5-flash', apiKey: 'test-key'});
      vi.spyOn(model, 'apiClient', 'get').mockReturnValue({
        models: {
          generateContentStream: vi.fn().mockResolvedValue(
            (async function* () {
              yield blockedChunk;
            })(),
          ),
        },
      } as unknown as GoogleGenAI);

      let afterModelCallbacks = 0;
      const agent = new LlmAgent({
        name: 'test_agent',
        model,
        afterModelCallback: () => {
          afterModelCallbacks++;
          return undefined;
        },
      });

      const runner = new InMemoryRunner({agent, appName: 'test_app'});
      const session = await runner.sessionService.createSession({
        appName: 'test_app',
        userId: 'user_1',
      });

      const events = [];
      for await (const event of runner.runAsync({
        userId: 'user_1',
        sessionId: session.id,
        newMessage: {role: 'user', parts: [{text: 'hi'}]},
        runConfig: {streamingMode: StreamingMode.SSE},
      })) {
        events.push(event);
      }

      expect(events).toHaveLength(1);
      expect(events[0].errorCode).toBe(BlockedReason.PROHIBITED_CONTENT);
      expect(events[0].errorMessage).toBe('Prompt was blocked.');
      expect(events[0].usageMetadata).toEqual(usageMetadata);
      expect(afterModelCallbacks).toBe(1);

      const saved = await runner.sessionService.getSession({
        appName: 'test_app',
        userId: 'user_1',
        sessionId: session.id,
      });
      expect(saved?.events.map((e) => e.author)).toEqual([
        'user',
        'test_agent',
      ]);
    },
  );
});
