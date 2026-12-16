/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */
import {afterAll, afterEach, beforeAll, describe, expect, it, vi} from 'vitest';

import {
  GoogleGenAI,
  HttpOptions,
  Session,
  type SpeechConfig,
} from '@google/genai';

import {
  ApigeeLlm,
  ApigeeLlmParams,
  BaseLlmConnection,
  Gemini,
  InputValidationError,
  LLMRegistry,
  LlmRequest,
} from '@google/adk';

const geminiModelString = 'apigee/gemini/gemini-1.5-flash';
const vertexModelString = 'apigee/vertex_ai/model-id';
const defaultProxyUrl = 'https://proxy.example.com';

describe('ApigeeLlm', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    delete process.env['APIGEE_PROXY_URL'];
    delete process.env['GOOGLE_GENAI_API_KEY'];
    delete process.env['GOOGLE_GENAI_USE_VERTEXAI'];
    delete process.env['GOOGLE_GENAI_USE_ENTERPRISE'];
    delete process.env['GOOGLE_CLOUD_PROJECT'];
    delete process.env['GOOGLE_CLOUD_LOCATION'];
  });

  describe('constructor', () => {
    it('simple gemini model', () => {
      const llm = new ApigeeLlm({
        model: geminiModelString,
        proxyUrl: defaultProxyUrl,
      });
      expect(llm).toBeInstanceOf(ApigeeLlm);
    });

    it('models that do not start with apigee are invalid', () => {
      expect(() => {
        new ApigeeLlm({model: 'invalid/model', proxyUrl: defaultProxyUrl});
      }).toThrowError(/Model invalid\/model is not a valid Apigee model/);
    });

    it('gemini throws error if if proxy URL is not provided', () => {
      expect(() => {
        new ApigeeLlm({model: geminiModelString});
      }).toThrowError(/Proxy URL must be provided/);
    });

    it('gemini uses APIGEE_PROXY_URL env variable if proxyUrl is not provided', () => {
      process.env['APIGEE_PROXY_URL'] = 'https://env-proxy.example.com';
      const llm = new ApigeeLlm({
        model: geminiModelString,
      });
      expect(llm['proxyUrl']).toBe('https://env-proxy.example.com');
    });

    it('vertexai is used if the model starts with apigee/vertex_ai/', () => {
      process.env['GOOGLE_CLOUD_PROJECT'] = 'test-project';
      process.env['GOOGLE_CLOUD_LOCATION'] = 'us-central1';
      const llm = new ApigeeLlm({
        model: vertexModelString,
        proxyUrl: defaultProxyUrl,
      });
      expect(llm['vertexai']).toBe(true);
    });

    it('vertexai is used if GOOGLE_GENAI_USE_VERTEXAI is true', () => {
      process.env['GOOGLE_GENAI_USE_VERTEXAI'] = 'true';
      process.env['GOOGLE_CLOUD_PROJECT'] = 'test-project';
      process.env['GOOGLE_CLOUD_LOCATION'] = 'us-central1';
      const llm = new ApigeeLlm({
        model: 'apigee/unknown-model',
        proxyUrl: defaultProxyUrl,
      });
      expect(llm['vertexai']).toBe(true);
    });

    interface EnvVarTestCase {
      description: string;
      envVars: Record<string, string>;
      expectedError: RegExp;
    }

    const envVarTestCases: EnvVarTestCase[] = [
      {
        description:
          'vertexai with no project throws an error about missing GOOGLE_CLOUD_PROJECT',
        envVars: {},
        expectedError: /GOOGLE_CLOUD_PROJECT/,
      },
      {
        description:
          'vertexai with project but no location throws an error about missing GOOGLE_CLOUD_LOCATION',
        envVars: {
          'GOOGLE_CLOUD_PROJECT': 'test-project',
        },
        expectedError: /GOOGLE_CLOUD_LOCATION/,
      },
      {
        description:
          'vertexai with project and location but no proxy url throws an error about missing APIGEE_PROXY_URL',
        envVars: {
          'GOOGLE_CLOUD_LOCATION': 'us-central1',
          'GOOGLE_CLOUD_PROJECT': 'test-project',
        },
        expectedError: /APIGEE_PROXY_URL/,
      },
    ];

    envVarTestCases.forEach(({description, envVars, expectedError}) => {
      it(description, () => {
        Object.entries(envVars).forEach(([key, value]) => {
          process.env[key] = value;
        });

        expect(() => {
          new ApigeeLlm({model: vertexModelString});
        }).toThrowError(expectedError);
      });
    });
  });

  describe('apiClient', () => {
    it('should configure apiClient with proxyUrl', () => {
      const llm = new ApigeeLlm({
        model: geminiModelString,
        proxyUrl: defaultProxyUrl,
      });
      const apiClient = llm.apiClient;
      const httpOptions = apiClient['apiClient']['clientOptions'][
        'httpOptions'
      ] as HttpOptions;
      expect(httpOptions.baseUrl).toBe('https://proxy.example.com');
    });

    it('should store retryOptions and forward them to apiClient httpOptions', () => {
      const retryOptions = {initialDelay: 1, attempts: 2};
      const llm = new ApigeeLlm({
        model: geminiModelString,
        proxyUrl: defaultProxyUrl,
        retryOptions,
      });

      expect(llm.retryOptions).toEqual(retryOptions);
      const httpOptions: HttpOptions | undefined =
        llm.apiClient['apiClient']['clientOptions']['httpOptions'];
      expect(httpOptions?.retryOptions).toEqual(retryOptions);
    });
  });

  describe('liveApiClient', () => {
    it('should return a GoogleGenAI instance', () => {
      const llm = new ApigeeLlm({
        model: geminiModelString,
        proxyUrl: defaultProxyUrl,
      });
      expect(llm.liveApiClient).toBeInstanceOf(GoogleGenAI);
    });

    it('should configure liveApiClient with proxyUrl', () => {
      const llm = new ApigeeLlm({
        model: geminiModelString,
        proxyUrl: defaultProxyUrl,
      });
      const liveApiClient = llm.liveApiClient;
      const httpOptions = liveApiClient['apiClient']['clientOptions'][
        'httpOptions'
      ] as HttpOptions;
      expect(httpOptions.baseUrl).toBe('https://proxy.example.com');
    });

    it('should include apiVersion and exclude user headers in liveApiClient', () => {
      const userHeaders = {'x-custom-header': 'should-not-be-here'};
      const llm = new ApigeeLlm({
        model: geminiModelString,
        proxyUrl: defaultProxyUrl,
        headers: userHeaders,
      });
      const liveApiClient = llm.liveApiClient;
      const httpOptions = liveApiClient['apiClient']['clientOptions'][
        'httpOptions'
      ] as HttpOptions;

      expect(httpOptions.apiVersion).toBe(llm.liveApiVersion);
      expect(httpOptions.headers).toBeDefined();
      expect(httpOptions.headers!['x-goog-api-client']).toContain(
        'google-adk/',
      );
      // user headers should not be included in live api client calls.
      expect(httpOptions.headers!['x-custom-header']).toBeUndefined();
      expect(httpOptions.baseUrl).toBe(defaultProxyUrl);
    });
  });

  describe('generateContentAsync', () => {
    it('should use the modified model in the base path', async () => {
      const llm = new ApigeeLlm({
        model: geminiModelString,
        proxyUrl: defaultProxyUrl,
      });
      const request: LlmRequest = {
        contents: [
          {
            parts: [{text: 'Hello'}],
          },
        ],
        liveConnectConfig: {},
        toolsDict: {},
      };

      const fetchSpy = vi
        .spyOn(globalThis, 'fetch')
        .mockResolvedValue(
          new Response(JSON.stringify({candidates: []}), {status: 200}),
        );

      const generator = llm.generateContentAsync(request);
      await generator.next();

      expect(fetchSpy).toHaveBeenCalledTimes(1);
      const fetchArgs = fetchSpy.mock.lastCall!;
      const url = fetchArgs[0];
      expect(url).toContain('https://proxy.example.com');
      expect(url).toContain('gemini-1.5-flash');
    });

    it('should use model from request if provided', async () => {
      const llm = new ApigeeLlm({
        model: geminiModelString,
        proxyUrl: defaultProxyUrl,
      });
      const request: LlmRequest = {
        contents: [
          {
            parts: [{text: 'Hello'}],
          },
        ],
        model: 'apigee/gemini/other-model',
        liveConnectConfig: {},
        toolsDict: {},
      };

      const fetchSpy = vi
        .spyOn(globalThis, 'fetch')
        .mockResolvedValue(
          new Response(JSON.stringify({candidates: []}), {status: 200}),
        );

      const generator = llm.generateContentAsync(request);
      await generator.next();

      expect(fetchSpy).toHaveBeenCalledTimes(1);
      const fetchArgs = fetchSpy.mock.lastCall!;
      const url = fetchArgs[0];
      expect(url).toContain('https://proxy.example.com');
      expect(url).toContain('other-model');
    });
  });

  describe('connect', () => {
    it('should call super.connect with modified model ID', async () => {
      const llm = new ApigeeLlm({
        model: geminiModelString,
        proxyUrl: defaultProxyUrl,
      });
      const request: LlmRequest = {
        contents: [
          {
            parts: [{text: 'Hello'}],
          },
        ],
        liveConnectConfig: {},
        toolsDict: {},
      };

      // Spy on super.connect (Gemini.prototype.connect)
      const connectSpy = vi
        .spyOn(Gemini.prototype, 'connect')
        .mockResolvedValue({} as BaseLlmConnection);

      await llm.connect(request);

      expect(connectSpy).toHaveBeenCalledTimes(1);
      const calledRequest = connectSpy.mock.lastCall![0];
      // Original model is 'apigee/gemini/gemini-1.5-flash'
      // Expected model passed to super.connect is 'gemini-1.5-flash'
      expect(calledRequest.model).toBe('gemini-1.5-flash');
    });

    it('should call super.connect with modified model ID from request override', async () => {
      const llm = new ApigeeLlm({
        model: geminiModelString,
        proxyUrl: defaultProxyUrl,
      });
      const request: LlmRequest = {
        contents: [
          {
            parts: [{text: 'Hello'}],
          },
        ],
        model: 'apigee/gemini/other-model-connect',
        liveConnectConfig: {},
        toolsDict: {},
      };

      // Spy on super.connect (Gemini.prototype.connect)
      const connectSpy = vi
        .spyOn(Gemini.prototype, 'connect')
        .mockResolvedValue({} as BaseLlmConnection);

      await llm.connect(request);

      expect(connectSpy).toHaveBeenCalledTimes(1);
      const calledRequest = connectSpy.mock.lastCall![0];
      expect(calledRequest.model).toBe('other-model-connect');
    });

    it('stores speechConfig and applies it to liveApiClient.live.connect', async () => {
      const speechConfig: SpeechConfig = {
        voiceConfig: {
          prebuiltVoiceConfig: {
            voiceName: 'Puck',
          },
        },
      };
      const llm = new ApigeeLlm({
        model: geminiModelString,
        proxyUrl: defaultProxyUrl,
        speechConfig,
      });
      expect(llm.speechConfig).toEqual(speechConfig);

      const fakeSession: Session = Object.create(Session.prototype);
      const liveConnectSpy = vi
        .spyOn(llm.liveApiClient.live, 'connect')
        .mockResolvedValue(fakeSession);

      const request: LlmRequest = {
        contents: [{parts: [{text: 'Hello'}]}],
        liveConnectConfig: {
          speechConfig: {
            voiceConfig: {
              prebuiltVoiceConfig: {
                voiceName: 'Zephyr',
              },
            },
          },
        },
        toolsDict: {},
      };

      const connection = await llm.connect(request);

      expect(connection).toBeDefined();
      expect(liveConnectSpy).toHaveBeenCalledTimes(1);
      const connectParams = liveConnectSpy.mock.lastCall?.[0];
      expect(connectParams?.model).toBe('gemini-1.5-flash');
      expect(
        connectParams?.config?.speechConfig?.voiceConfig?.prebuiltVoiceConfig
          ?.voiceName,
      ).toBe('Puck');
      expect(
        request.liveConnectConfig.speechConfig?.voiceConfig?.prebuiltVoiceConfig
          ?.voiceName,
      ).toBe('Zephyr');
    });
  });

  describe('validateModel (implicit via constructor)', () => {
    const validModels = [
      'apigee/model-id',
      'apigee/gemini/model-id',
      'apigee/v1/model-id',
      'apigee/vertex_ai/v1beta/model-id',
    ];

    validModels.forEach((model) => {
      it(`should accept valid model: ${model}`, () => {
        // Mock env vars for vertexai models to avoid other errors
        process.env['GOOGLE_CLOUD_PROJECT'] = 'test-project';
        process.env['GOOGLE_CLOUD_LOCATION'] = 'us-central1';
        expect(() => {
          new ApigeeLlm({model, proxyUrl: defaultProxyUrl});
        }).not.toThrowError(/not a valid Apigee model/);
      });
    });

    const invalidModels = [
      'apigee/',
      'model-id',
      'apigee/invalid_provider/model-id',
      'apigee/gemini/v1beta1/',
      'apigee/gemini/v1beta1/model-id/extra',
      'apigee/provider/version/model-id/extra',
    ];

    invalidModels.forEach((model) => {
      it(`should throw for invalid model: ${model}`, () => {
        expect(() => {
          new ApigeeLlm({model, proxyUrl: defaultProxyUrl});
        }).toThrowError(/not a valid Apigee model/);
      });
    });

    it('accepts dotted model IDs such as gemini-1.5-flash', () => {
      expect(
        () =>
          new ApigeeLlm({
            model: 'apigee/v1/gemini-1.5-flash',
            proxyUrl: defaultProxyUrl,
          }),
      ).not.toThrow();
    });

    it.each([
      'apigee/.',
      'apigee/..',
      'apigee/foo..bar',
      'apigee/gemini/.',
      'apigee/gemini/..',
      'apigee/gemini/foo..bar',
      'apigee/gemini/model?q=1',
      'apigee/gemini/model#frag',
      'apigee/gemini/model:generate',
      'apigee/gemini/model%2e%2e',
      'apigee/gemini/model name',
      'apigee/gemini/model\r\n',
      'apigee/v1..2/gemini-1.5-flash',
      'apigee/v1?q=1/gemini-1.5-flash',
      'apigee/v1#frag/gemini-1.5-flash',
      'apigee/v1:beta/gemini-1.5-flash',
      'apigee/v1%2e%2e/gemini-1.5-flash',
      'apigee/v1 beta/gemini-1.5-flash',
      'apigee/v1\n/gemini-1.5-flash',
      'apigee/gemini/v1..2/gemini-1.5-flash',
      'apigee/vertex_ai/v1%2e%2e/gemini-1.5-flash',
    ])(
      'rejects unsafe model segment %j in constructor and request override',
      async (badModel) => {
        expect(() => {
          new ApigeeLlm({model: badModel, proxyUrl: defaultProxyUrl});
        }).toThrowError(/not a valid Apigee model/);

        const llm = new ApigeeLlm({
          model: geminiModelString,
          proxyUrl: defaultProxyUrl,
        });
        const request: LlmRequest = {
          contents: [],
          model: badModel,
          liveConnectConfig: {},
          toolsDict: {},
        };
        await expect(
          llm.generateContentAsync(request).next(),
        ).rejects.toThrowError(/not a valid Apigee model/);
      },
    );

    it.each([
      'not-a-url',
      'ftp://proxy.example.com',
      'file:///etc/passwd',
      'javascript:alert(1)',
      'https://proxy.example.com\r\nX-Injected: 1',
      'https://proxy.example.com\t/v1',
      'https://proxy.example.com\x1f/v1',
      'https://proxy.example.com/v1?x=1',
      'https://proxy.example.com/v1?',
      'https://proxy.example.com/v1#frag',
      'https://proxy.example.com/v1#',
      'https://user@proxy.example.com/v1',
      'https://proxy.example.com\\@evil.com',
      'https://proxy.example.com\\@evil.com/v1',
      'http://169.254.169.254',
      'http://169.254.169.254/computeMetadata/v1',
      'http://[fe80::1]/v1',
      'http://[::ffff:169.254.169.254]/v1',
      'http://metadata.google.internal',
      'http://metadata.google.internal./v1',
      'https://metadata.goog/v1',
      'http://metadata/v1',
      'https://./v1',
    ])(
      'rejects invalid or unsafe proxyUrl %j via constructor and APIGEE_PROXY_URL env',
      (badProxyUrl) => {
        expect(
          () =>
            new ApigeeLlm({
              model: geminiModelString,
              proxyUrl: badProxyUrl,
            }),
        ).toThrow(InputValidationError);

        process.env['APIGEE_PROXY_URL'] = badProxyUrl;
        expect(() => new ApigeeLlm({model: geminiModelString})).toThrow(
          InputValidationError,
        );
      },
    );

    it('still allows localhost and loopback proxyUrl values for local development', () => {
      expect(
        () =>
          new ApigeeLlm({
            model: geminiModelString,
            proxyUrl: 'http://localhost:8080/v1',
          }),
      ).not.toThrow();
      expect(
        () =>
          new ApigeeLlm({
            model: geminiModelString,
            proxyUrl: 'http://127.0.0.1:8080/v1',
          }),
      ).not.toThrow();
    });

    it('rejects proxyUrl containing a NUL byte in constructor', () => {
      expect(
        () =>
          new ApigeeLlm({
            model: geminiModelString,
            proxyUrl: 'https://proxy.example.com\x00/v1',
          }),
      ).toThrow(InputValidationError);
    });

    it('does not leak URL credentials in proxyUrl validation error messages', () => {
      const secretPass = ['secret', 'pass'].join('-');
      for (const badProxyUrl of [
        `ftp://user:${secretPass}@proxy.example.com`,
        `https://user:${secretPass}@proxy.example.com`,
      ]) {
        expect(
          () =>
            new ApigeeLlm({
              model: geminiModelString,
              proxyUrl: badProxyUrl,
            }),
        ).toThrow(InputValidationError);
        try {
          new ApigeeLlm({
            model: geminiModelString,
            proxyUrl: badProxyUrl,
          });
        } catch (err: unknown) {
          expect(err).toBeInstanceOf(InputValidationError);
          expect((err as Error).message).not.toContain(secretPass);
        }
      }
    });
  });

  describe('getModelId (implicit via generateContentAsync)', () => {
    const modelIdTestCases = [
      {model: 'apigee/model-id1', expected: 'model-id1'},
      {model: 'apigee/gemini/model-id2', expected: 'model-id2'},
      {model: 'apigee/vertex_ai/model-id3', expected: 'model-id3'},
      {model: 'apigee/v1/model-id4', expected: 'model-id4'},
      {model: 'apigee/gemini/v1beta1/model-id5', expected: 'model-id5'},
      {model: 'apigee/vertex_ai/v1beta/model-id6', expected: 'model-id6'},
    ];

    modelIdTestCases.forEach(({model, expected}) => {
      it(`should extract model ID correctly for ${model} in request`, async () => {
        const llm = new ApigeeLlm({
          model: geminiModelString,
          proxyUrl: defaultProxyUrl,
        });

        const fetchSpy = vi
          .spyOn(globalThis, 'fetch')
          .mockResolvedValue(
            new Response(JSON.stringify({candidates: []}), {status: 200}),
          );

        const request: LlmRequest = {
          contents: [{parts: [{text: 'Hello'}]}],
          model: model, // Override model in request
          liveConnectConfig: {},
          toolsDict: {},
        };

        const generator = llm.generateContentAsync(request);
        await generator.next();

        expect(fetchSpy).toHaveBeenCalledTimes(1);
        const url = fetchSpy.mock.lastCall![0] as string;
        // Verify the URL contains the expected model ID
        expect(url).toContain(expected);
      });
    });

    it('should throw error for invalid model string in request', async () => {
      const llm = new ApigeeLlm({
        model: geminiModelString,
        proxyUrl: defaultProxyUrl,
      });
      const request: LlmRequest = {
        contents: [],
        model: 'invalid/model',
        liveConnectConfig: {},
        toolsDict: {},
      };

      const generator = llm.generateContentAsync(request);
      await expect(generator.next()).rejects.toThrowError(
        /not a valid Apigee model/,
      );
    });
  });

  describe('supportedModels', () => {
    it('should have a single regex', () => {
      expect(ApigeeLlm.supportedModels.length).toBe(1);
    });

    const modelRegex = ApigeeLlm.supportedModels[0];

    it('should match valid models', () => {
      expect('apigee/model-id').toMatch(modelRegex);
      expect('apigee/gemini/model-id').toMatch(modelRegex);
      expect('apigee/vertex_ai/model-id').toMatch(modelRegex);
      expect('apigee/v1/model-id').toMatch(modelRegex);
      expect('apigee/gemini/v1beta1/model-id').toMatch(modelRegex);
      expect('apigee/vertex_ai/v1beta/model-id').toMatch(modelRegex);
    });

    it('should not match invalid models', () => {
      expect('model-id').not.toMatch(modelRegex);
      expect('').not.toMatch(modelRegex);
    });
  });

  describe('liveApiVersion', () => {
    interface ApiVersionTestCase {
      description: string;
      llmParams: ApigeeLlmParams;
      expectedVersion: string;
      setupEnv?: Record<string, string>;
    }

    const geminiApiVersionCases: ApiVersionTestCase[] = [
      {
        description: 'geminiModelString (no version defaults to v1alpha)',
        llmParams: {model: geminiModelString, proxyUrl: defaultProxyUrl},
        expectedVersion: 'v1alpha',
      },
      {
        description: 'apigee/v1/gemini-1.5-flash uses v1',
        llmParams: {
          model: 'apigee/v1/gemini-1.5-flash',
          proxyUrl: defaultProxyUrl,
        },
        expectedVersion: 'v1',
      },
      {
        description: 'apigee/gemini/v2/gemini-1.5-flash uses v2',
        llmParams: {
          model: 'apigee/gemini/v2/gemini-1.5-flash',
          proxyUrl: defaultProxyUrl,
        },
        expectedVersion: 'v2',
      },
    ];

    geminiApiVersionCases.forEach(
      ({description, llmParams, expectedVersion}) => {
        it(description, () => {
          const llm = new ApigeeLlm(llmParams);
          expect(llm.liveApiVersion).toBe(expectedVersion);
        });
      },
    );

    const vertexApiVersionCases: ApiVersionTestCase[] = [
      {
        description:
          'apigee/vertex_ai/model-id (no version defaults to v1beta1)',
        llmParams: {model: vertexModelString, proxyUrl: defaultProxyUrl},
        expectedVersion: 'v1beta1',
        setupEnv: {
          'GOOGLE_GENAI_USE_VERTEXAI': 'true',
          'GOOGLE_CLOUD_PROJECT': 'test-project',
          'GOOGLE_CLOUD_LOCATION': 'us-central1',
        },
      },
      {
        description: 'apigee/vertex_ai/v3/model-id uses v3',
        llmParams: {
          model: 'apigee/vertex_ai/v3/model-id',
          proxyUrl: defaultProxyUrl,
        },
        expectedVersion: 'v3',
        setupEnv: {
          'GOOGLE_GENAI_USE_VERTEXAI': 'true',
          'GOOGLE_CLOUD_PROJECT': 'test-project',
          'GOOGLE_CLOUD_LOCATION': 'us-central1',
        },
      },
    ];

    vertexApiVersionCases.forEach(
      ({description, llmParams, expectedVersion, setupEnv}) => {
        it(description, () => {
          if (setupEnv) {
            Object.entries(setupEnv).forEach(([key, value]) => {
              process.env[key] = value;
            });
          }
          const llm = new ApigeeLlm(llmParams);
          expect(llm.liveApiVersion).toBe(expectedVersion);
        });
      },
    );
  });

  describe('API version routing and provider precedence', () => {
    it('routes non-streaming Gemini calls with explicit version and custom headers', async () => {
      const llm = new ApigeeLlm({
        model: 'apigee/gemini/v1/gemini-flash-latest',
        proxyUrl: defaultProxyUrl,
        headers: {'X-Custom-Header': 'custom-value'},
      });
      const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
        new Response(
          JSON.stringify({
            candidates: [{content: {role: 'model', parts: [{text: 'ok'}]}}],
          }),
          {status: 200},
        ),
      );

      const responses = [];
      for await (const resp of llm.generateContentAsync({
        model: 'apigee/gemini/v1/gemini-flash-latest',
        contents: [{role: 'user', parts: [{text: 'Test prompt'}]}],
        liveConnectConfig: {},
        toolsDict: {},
      })) {
        responses.push(resp);
      }

      expect(llm.apiClient.vertexai).toBe(false);
      expect(responses).toHaveLength(1);
      expect(responses[0]?.content).toEqual({
        role: 'model',
        parts: [{text: 'ok'}],
      });
      expect(fetchSpy).toHaveBeenCalledTimes(1);
      const [input, init] = fetchSpy.mock.lastCall ?? [];
      expect(input).toBe(
        'https://proxy.example.com/v1/models/gemini-flash-latest:generateContent',
      );
      expect(new Headers(init?.headers).get('X-Custom-Header')).toBe(
        'custom-value',
      );
    });

    const ent = 'GOOGLE_GENAI_USE_ENTERPRISE';
    const vtx = 'GOOGLE_GENAI_USE_VERTEXAI';

    it.each([
      ['apigee/gemini-flash-latest', {}, false, 'v1beta'],
      ['apigee/gemini-flash-latest', {[ent]: 'true'}, true, 'v1beta1'],
      ['apigee/gemini-flash-latest', {[vtx]: '1'}, true, 'v1beta1'],
      ['apigee/gemini-flash-latest', {[ent]: 'false'}, false, 'v1beta'],
      ['apigee/gemini-flash-latest', {[vtx]: '0'}, false, 'v1beta'],
      ['apigee/v1/gemini-flash-latest', {}, false, 'v1'],
      ['apigee/v1/gemini-flash-latest', {[ent]: 'true'}, true, 'v1'],
      ['apigee/vertex_ai/gemini-flash-latest', {}, true, 'v1beta1'],
      [
        'apigee/vertex_ai/gemini-flash-latest',
        {[vtx]: 'false'},
        true,
        'v1beta1',
      ],
      ['apigee/gemini/v1/gemini-flash-latest', {[ent]: 'true'}, false, 'v1'],
      ['apigee/gemini/v1/gemini-flash-latest', {[vtx]: 'true'}, false, 'v1'],
      [
        'apigee/vertex_ai/v1beta/gemini-flash-latest',
        {[ent]: 'false'},
        true,
        'v1beta',
      ],
    ] as Array<[string, Record<string, string>, boolean, string]>)(
      'resolves %s (env %j) to vertexai=%s and apiVersion=%s',
      (model, env, expectedVertexai, expectedApiVersion) => {
        vi.stubEnv(ent, undefined);
        vi.stubEnv(vtx, undefined);
        for (const [key, value] of Object.entries(env)) {
          vi.stubEnv(key, value);
        }
        vi.stubEnv(
          'GOOGLE_CLOUD_PROJECT',
          expectedVertexai ? 'test-project' : undefined,
        );
        vi.stubEnv(
          'GOOGLE_CLOUD_LOCATION',
          expectedVertexai ? 'us-central1' : undefined,
        );

        const llm = new ApigeeLlm({model, proxyUrl: defaultProxyUrl});
        const httpOptions: HttpOptions | undefined =
          llm.apiClient['apiClient']['clientOptions']['httpOptions'];
        expect(llm.apiClient.vertexai).toBe(expectedVertexai);
        expect(httpOptions?.apiVersion).toBe(expectedApiVersion);
      },
    );

    it('lets explicit apigee/gemini/ override vertexai option and env vars without Vertex credentials', () => {
      vi.stubEnv('GOOGLE_GENAI_USE_ENTERPRISE', 'true');
      vi.stubEnv('GOOGLE_GENAI_USE_VERTEXAI', 'true');
      vi.stubEnv('GOOGLE_CLOUD_PROJECT', undefined);
      vi.stubEnv('GOOGLE_CLOUD_LOCATION', undefined);

      const llm = new ApigeeLlm({
        model: 'apigee/gemini/v1/gemini-flash-latest',
        proxyUrl: defaultProxyUrl,
        vertexai: true,
      });

      expect(llm.apiClient.vertexai).toBe(false);
    });
  });
});

describe('ApigeeLlm LLMRegistry integration', () => {
  beforeAll(() => {
    process.env['APIGEE_PROXY_URL'] = defaultProxyUrl;
    process.env['GOOGLE_CLOUD_PROJECT'] = 'test-project';
    process.env['GOOGLE_CLOUD_LOCATION'] = 'us-central1';
  });

  afterAll(() => {
    delete process.env['APIGEE_PROXY_URL'];
    delete process.env['GOOGLE_CLOUD_PROJECT'];
    delete process.env['GOOGLE_CLOUD_LOCATION'];
  });

  it('ApigeeLlm is registered by default', () => {
    expect(LLMRegistry.newLlm('apigee/gemini/gemini-1.5-flash')).toBeInstanceOf(
      ApigeeLlm,
    );
  });
});
