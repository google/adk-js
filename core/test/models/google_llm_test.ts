/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  ComputerUseTool,
  Context,
  Gemini,
  GeminiParams,
  GoogleLLMVariant,
  InvocationContext,
  LLMRegistry,
  LlmAgent,
  LlmRequest,
  LlmResponse,
  PluginManager,
  createSession,
  geminiInitParams,
  version,
} from '@google/adk';
import {
  Environment,
  FinishReason,
  GenerateContentResponse,
  GoogleGenAI,
  HttpOptions,
  Modality,
  Part,
} from '@google/genai';
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';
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

  it('should initialize liveApiClient with merged tracking headers, user headers, and apiVersion', () => {
    const userHeaders = {'x-custom-header': 'custom-value'};
    const llm = new TestGemini({apiKey: 'test-key', headers: userHeaders});
    const liveOptions = llm.liveApiClient['apiClient']['clientOptions'][
      'httpOptions'
    ] as HttpOptions;

    expect(liveOptions).toBeDefined();
    expect(liveOptions.headers).toBeDefined();
    expect(liveOptions.headers!['x-custom-header']).toEqual('custom-value');
    expect(liveOptions.headers!['x-goog-api-client']).toContain('google-adk/');
    expect(liveOptions.headers!['user-agent']).toContain('google-adk/');
    expect(liveOptions.apiVersion).toBe(llm.liveApiVersion);
  });

  it('should merge case-insensitive user tracking headers into liveApiClient without mutating input', () => {
    const userHeaders = {
      'x-custom-auth': 'proxy-token',
      'User-Agent': 'ctor-agent/1.0',
      'X-Goog-Api-Client': 'ctor-client/1.0',
    };
    const originalSnapshot = {...userHeaders};
    const llm = new TestGemini({apiKey: 'test-key', headers: userHeaders});
    const baseTracking = llm.getTrackingHeaders();
    const liveOptions = llm.liveApiClient['apiClient']['clientOptions'][
      'httpOptions'
    ] as HttpOptions;

    expect(liveOptions.headers).toEqual({
      'x-custom-auth': 'proxy-token',
      'x-goog-api-client': `${baseTracking['x-goog-api-client']} ctor-client/1.0`,
      'user-agent': `${baseTracking['user-agent']} ctor-agent/1.0`,
    });
    expect(userHeaders).toEqual(originalSnapshot);
  });

  it('should initialize liveApiClient with tracking headers and apiVersion when user headers are omitted', () => {
    const llm = new TestGemini({apiKey: 'test-key'});
    const baseTracking = llm.getTrackingHeaders();
    const liveOptions = llm.liveApiClient['apiClient']['clientOptions'][
      'httpOptions'
    ] as HttpOptions;

    expect(liveOptions.headers).toEqual(baseTracking);
    expect(liveOptions.apiVersion).toBe(llm.liveApiVersion);
  });

  it('should forward merged user headers to Vertex AI liveApiClient', () => {
    const llm = new TestGemini({
      model: 'projects/p/locations/us-central1/models/gemini-2.5-flash',
      vertexai: true,
      project: 'p',
      location: 'us-central1',
      headers: {'x-custom-auth': 'vertex-proxy-token'},
    });
    const liveOptions = llm.liveApiClient['apiClient']['clientOptions'][
      'httpOptions'
    ] as HttpOptions;

    expect(liveOptions.headers!['x-custom-auth']).toBe('vertex-proxy-token');
    expect(liveOptions.headers!['x-goog-api-client']).toContain('google-adk/');
    expect(liveOptions.apiVersion).toBe('v1beta1');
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

  describe('generateContentAsync streaming thoughtSignature propagation', () => {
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

    it('should propagate thoughtSignature to subsequent function call parts missing it', async () => {
      const signature = 'test-thought-signature-abc123';

      // Chunk 1: function call WITH thoughtSignature
      const chunk1 = makeStreamingChunk([
        {
          functionCall: {name: 'tool_a', args: {q: '1'}},
          thoughtSignature: signature,
        },
      ]);
      // Chunk 2: function call WITHOUT thoughtSignature
      const chunk2 = makeStreamingChunk([
        {functionCall: {name: 'tool_b', args: {q: '2'}}},
      ]);
      // Chunk 3: function call WITHOUT thoughtSignature
      const chunk3 = makeStreamingChunk([
        {functionCall: {name: 'tool_c', args: {q: '3'}}},
      ]);

      const gemini = new GeminiWithStreamingChunks([chunk1, chunk2, chunk3]);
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

      // All function call parts should have the thoughtSignature
      const functionCallResponses = responses.filter((r) =>
        r.content?.parts?.some((p) => p.functionCall),
      );

      expect(functionCallResponses).toHaveLength(3);
      for (const response of functionCallResponses) {
        for (const part of response.content!.parts!) {
          if (part.functionCall) {
            expect(part.thoughtSignature).toBe(signature);
          }
        }
      }
    });

    it('should not set thoughtSignature when no function call has one', async () => {
      // All chunks lack thoughtSignature
      const chunk1 = makeStreamingChunk([
        {functionCall: {name: 'tool_a', args: {q: '1'}}},
      ]);
      const chunk2 = makeStreamingChunk([
        {functionCall: {name: 'tool_b', args: {q: '2'}}},
      ]);

      const gemini = new GeminiWithStreamingChunks([chunk1, chunk2]);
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

      expect(functionCallResponses).toHaveLength(2);
      for (const response of functionCallResponses) {
        for (const part of response.content!.parts!) {
          if (part.functionCall) {
            expect(part.thoughtSignature).toBeUndefined();
          }
        }
      }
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

      expect(responses).toHaveLength(4);
      expect(responses[1].partial).toBe(false);
      expect(responses[1].content?.parts).toEqual([{text: 'Hello'}]);
      expect(responses[1].usageMetadata).toEqual(usageMetadata);
      expect(responses[2].partial).toBe(false);
      expect(responses[2].content?.parts).toEqual([functionCallPart]);
      expect(responses[2].usageMetadata).toEqual(usageMetadata);
      expect(responses[3].partial).toBe(false);
      expect(responses[3].content).toBeUndefined();
      expect(responses[3].usageMetadata).toEqual(usageMetadata);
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
    it('defines regex patterns matching supported Gemini model names and Vertex endpoints', () => {
      expect(Gemini.supportedModels).toEqual(
        expect.arrayContaining([
          /^gemini-[a-zA-Z0-9_-]+(?:\.[a-zA-Z0-9_-]+)*$/,
          /^model-optimizer-[a-zA-Z0-9_-]+(?:\.[a-zA-Z0-9_-]+)*$/,
          /^projects\/[a-zA-Z0-9_-]+\/locations\/[a-zA-Z0-9_-]+\/endpoints\/[a-zA-Z0-9_-]+$/,
          /^projects\/[a-zA-Z0-9_-]+\/locations\/[a-zA-Z0-9_-]+\/publishers\/google\/models\/gemini[a-zA-Z0-9_-]+(?:\.[a-zA-Z0-9_-]+)*$/,
        ]),
      );

      const isSupported = (model: string) =>
        Gemini.supportedModels.some((pattern) =>
          typeof pattern === 'string' ? pattern === model : pattern.test(model),
        );

      expect(isSupported('gemini-1.5-flash')).toBe(true);
      expect(isSupported('gemini-1.5-pro')).toBe(true);
      expect(isSupported('model-optimizer-exp-04-09')).toBe(true);
      expect(isSupported('custom-model-optimizer-foo')).toBe(false);
      expect(LLMRegistry.resolve('model-optimizer-exp-04-09')).toBe(Gemini);
      expect(isSupported('projects/p/locations/l/endpoints/e')).toBe(true);
      expect(
        isSupported(
          'projects/p/locations/l/publishers/google/models/gemini-1.5-pro',
        ),
      ).toBe(true);
      expect(isSupported('unsupported-model')).toBe(false);
    });

    it('accepts valid Gemini, model-optimizer, and Vertex model names and rejects traversal or delimiter injection across all supportedModels patterns', () => {
      const matchesSupportedModel = (model: string) =>
        Gemini.supportedModels.some((pattern) =>
          typeof pattern === 'string' ? pattern === model : pattern.test(model),
        );

      const validModels = [
        'gemini-1.5-flash',
        'gemini-2.5-flash',
        'model-optimizer-exp-04-09',
        'projects/my-project_1/locations/us-central1/endpoints/123456',
        'projects/my-project_1/locations/us-central1/publishers/google/models/gemini-1.5-pro',
        'projects/my-project_1/locations/global/publishers/google/models/gemini-2.5-flash',
      ];
      for (const model of validModels) {
        expect(matchesSupportedModel(model)).toBe(true);
        expect(LLMRegistry.resolve(model)).toBe(Gemini);
      }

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
        'projects/p/locations/../endpoints/e',
        'projects/p/locations/l/endpoints/e?foo=1',
        'projects/p/locations/l/endpoints/e#frag',
        'projects/p/locations/l/endpoints/e:predict',
        'prefix/projects/p/locations/l/publishers/google/models/gemini-2.5-flash',
        'projects/p/locations/l/publishers/google/models/gemini-2.5-flash/extra',
        'projects/p/locations/../publishers/google/models/gemini-2.5-flash',
        'projects/p/locations/../publishers/google/models/gemini-2.5-flash?q=1',
        'projects/p/locations/l/publishers/google/models/gemini-1..5',
        'projects/p/locations/l/publishers/google/models/gemini-2.5-flash.',
        'projects/p/locations/l/publishers/google/models/gemini-2.5-flash?q=1',
        'projects/p/locations/l/publishers/google/models/gemini-2.5-flash#frag',
        'projects/p/locations/l/publishers/google/models/gemini-2.5-flash:generateContent',
      ];
      for (const model of invalidModels) {
        expect(matchesSupportedModel(model)).toBe(false);
        expect(() => LLMRegistry.resolve(model)).toThrow();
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
