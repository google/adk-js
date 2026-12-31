/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  Gemini,
  Gemma,
  type GemmaFunctionCallModel,
  type GemmaParams,
  GoogleLLMVariant,
  InputValidationError,
  LLMRegistry,
  type LlmRequest,
  type LlmResponse,
  RoutedLlm,
  isGemma,
} from '@google/adk';
import {
  type Content,
  type ContentUnion,
  FinishReason,
  type GenerateContentConfig,
  GenerateContentResponse,
  Modality,
  Type,
} from '@google/genai';
import {afterEach, describe, expect, it, vi} from 'vitest';

import {
  buildGemmaFunctionSystemInstruction,
  convertContentPartsForGemma,
  extractFunctionCallsFromResponse,
  functionResponseToJson,
  getLastValidJsonSubstring,
  moveFunctionCallsIntoSystemInstruction,
  parseGemmaFunctionCall,
  preprocessGemmaRequest,
} from '../../src/models/gemma_llm.js';
import {isGemini} from '../../src/models/google_llm.js';
import {isContentObject} from '../../src/models/llm_request.js';
import {logger} from '../../src/utils/logger.js';

function createRequest(overrides: Partial<LlmRequest> = {}): LlmRequest {
  return {
    model: 'gemma-3-27b-it',
    contents: [{role: 'user', parts: [{text: 'Hello'}]}],
    liveConnectConfig: {},
    toolsDict: {},
    ...overrides,
  };
}

describe('Gemma', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  describe('registry resolution, constructor, and type guard', () => {
    it.each([
      'gemma-3-27b-it',
      'gemma-3-12b-it',
      'gemma-3-4b-it',
      'gemma-3-1b-it',
      'gemma-3n-e4b-it',
      'gemma-3.1-it',
    ])('resolves %s to Gemma in LLMRegistry', (modelName) => {
      vi.stubEnv('GOOGLE_GENAI_API_KEY', 'test-api-key');

      expect(LLMRegistry.resolve(modelName)).toBe(Gemma);

      const instance = LLMRegistry.newLlm(modelName);
      expect(isGemma(instance)).toBe(true);
      expect(isGemini(instance)).toBe(true);
      expect(instance.model).toBe(modelName);
    });

    it('does not match invalid or non-gemma-3 model patterns', () => {
      expect(() => LLMRegistry.resolve('gemma-3/evil')).toThrow(
        'Model gemma-3/evil not found.',
      );
      expect(() => LLMRegistry.resolve('prefix-gemma-3-27b-it')).toThrow(
        'Model prefix-gemma-3-27b-it not found.',
      );
    });

    it('defaults model to gemma-3-27b-it and accepts GemmaParams', () => {
      const params: GemmaParams = {
        apiKey: 'test-api-key',
        headers: {'x-custom-header': 'custom-value'},
        retryOptions: {attempts: 2, initialDelay: 1},
      };
      const gemma = new Gemma(params);

      expect(gemma.model).toBe('gemma-3-27b-it');
      expect(gemma.retryOptions).toEqual({attempts: 2, initialDelay: 1});
      expect(gemma.useInteractionsApi).toBe(false);
    });

    it('identifies Gemma instances with isGemma and excludes Gemini and non-objects', () => {
      const gemma = new Gemma({apiKey: 'test-api-key'});
      const gemini = new Gemini({apiKey: 'test-api-key'});

      expect(isGemma(gemma)).toBe(true);
      expect(isGemma(gemini)).toBe(false);
      expect(isGemma(null)).toBe(false);
      expect(isGemma(undefined)).toBe(false);
      expect(isGemma({})).toBe(false);
    });

    it('throws when API key is missing and environment variables are unset', () => {
      vi.stubEnv('GOOGLE_GENAI_API_KEY', undefined);
      vi.stubEnv('GOOGLE_API_KEY', undefined);
      vi.stubEnv('GEMINI_API_KEY', undefined);

      expect(() => new Gemma()).toThrow(/API key must be provided/);
    });

    it.each(['', '   '])(
      'throws InputValidationError when constructor model is %j',
      (emptyModel) => {
        expect(
          () => new Gemma({model: emptyModel, apiKey: 'test-key'}),
        ).toThrow(InputValidationError);
      },
    );

    it('forces GoogleLLMVariant.GEMINI_API even when Vertex AI env vars are set', () => {
      vi.stubEnv('GOOGLE_GENAI_USE_VERTEXAI', 'true');
      vi.stubEnv('GOOGLE_GENAI_USE_ENTERPRISE', 'true');
      vi.stubEnv('GOOGLE_CLOUD_PROJECT', 'test-project');
      vi.stubEnv('GOOGLE_CLOUD_LOCATION', 'us-central1');
      vi.stubEnv('GOOGLE_GENAI_API_KEY', 'test-api-key');

      const gemma = new Gemma();

      expect(gemma.apiBackend).toBe(GoogleLLMVariant.GEMINI_API);
      expect(gemma.apiClient.vertexai).toBe(false);
    });
  });

  describe('generateContentAsync', () => {
    it('rejects requests targeting non-gemma models', async () => {
      const gemma = new Gemma({apiKey: 'test-api-key'});

      await expect(async () => {
        for await (const _ of gemma.generateContentAsync(
          createRequest({model: 'not-a-gemma-model'}),
        )) {
          // unreachable
        }
      }).rejects.toThrow(InputValidationError);

      await expect(async () => {
        for await (const _ of gemma.generateContentAsync(
          createRequest({model: ''}),
        )) {
          // unreachable
        }
      }).rejects.toThrow(InputValidationError);

      const misconfiguredGemma = new Gemma({
        model: 'not-a-gemma-model',
        apiKey: 'test-api-key',
      });
      await expect(async () => {
        for await (const _ of misconfiguredGemma.generateContentAsync(
          createRequest({model: undefined}),
        )) {
          // unreachable
        }
      }).rejects.toThrow(InputValidationError);
    });

    it.each([
      {
        name: 'gemma-4 via request.model',
        constructorModel: undefined,
        requestModel: 'gemma-4-31b-it',
      },
      {
        name: 'gemma-4 via constructor model',
        constructorModel: 'gemma-4-31b-it',
        requestModel: undefined,
      },
      {
        name: 'gemma-2 via constructor model',
        constructorModel: 'gemma-2-27b-it',
        requestModel: undefined,
      },
    ])(
      'rejects non-gemma-3 model ($name) without calling API or mutating request',
      async ({constructorModel, requestModel}) => {
        const gemma = new Gemma({
          model: constructorModel,
          apiKey: 'test-api-key',
        });
        const generateSpy = vi
          .spyOn(gemma.apiClient.models, 'generateContent')
          .mockRejectedValue(new Error('API should not be called'));
        const request = createRequest({
          model: requestModel,
          contents: [{role: 'user', parts: [{text: 'Hello'}]}],
          config: {systemInstruction: 'Be concise.'},
        });

        let thrown: unknown;
        try {
          for await (const _ of gemma.generateContentAsync(request, false)) {
            // unreachable
          }
        } catch (err: unknown) {
          thrown = err;
        }
        expect(thrown).toBeInstanceOf(InputValidationError);
        expect(thrown).toMatchObject({
          message: expect.stringMatching(/Gemini/),
        });
        expect(generateSpy).not.toHaveBeenCalled();
        expect(request.config?.systemInstruction).toBe('Be concise.');
        expect(request.contents).toEqual([
          {role: 'user', parts: [{text: 'Hello'}]},
        ]);
      },
    );

    it('preserves systemInstruction when contents is empty during generateContentAsync', async () => {
      const gemma = new Gemma({apiKey: 'test-api-key'});
      const mockResponse = new GenerateContentResponse();
      mockResponse.candidates = [
        {
          content: {role: 'model', parts: [{text: 'Done.'}]},
          finishReason: FinishReason.STOP,
        },
      ];
      const generateContentSpy = vi
        .spyOn(gemma.apiClient.models, 'generateContent')
        .mockResolvedValue(mockResponse);

      const responses: LlmResponse[] = [];
      for await (const response of gemma.generateContentAsync(
        createRequest({
          contents: [],
          config: {systemInstruction: 'Be brief.'},
        }),
        false,
      )) {
        responses.push(response);
      }

      expect(generateContentSpy).toHaveBeenCalledTimes(1);
      const sentParams = generateContentSpy.mock.calls[0]?.[0];
      expect(sentParams?.config?.systemInstruction).toBeUndefined();
      expect(sentParams?.contents).toEqual([
        {role: 'user', parts: [{text: 'Be brief.'}]},
      ]);
      expect(responses).toHaveLength(1);
    });

    it('preprocesses requests and extracts function calls on non-streaming responses', async () => {
      const gemma = new Gemma({apiKey: 'test-api-key'});
      const generateContentSpy = vi
        .spyOn(gemma.apiClient.models, 'generateContent')
        .mockResolvedValue({
          candidates: [
            {
              content: {
                role: 'model',
                parts: [
                  {
                    text: '```json\n{"name": "searchWeb", "parameters": {"query": "adk"}}\n```',
                  },
                ],
              },
              finishReason: FinishReason.STOP,
            },
          ],
        } as GenerateContentResponse);

      const request = createRequest({
        model: undefined,
        contents: [
          {
            role: 'user',
            parts: [
              {text: 'Find ADK info'},
              {
                inlineData: {
                  data: 'dGVzdA==',
                  mimeType: 'text/plain',
                  displayName: 'notes.txt',
                },
              },
            ],
          },
        ],
        config: {
          systemInstruction: 'Be concise.',
          labels: {env: 'test'},
          tools: [
            {
              functionDeclarations: [
                {
                  name: 'searchWeb',
                  description: 'Search the web.',
                  parameters: {
                    type: Type.OBJECT,
                    properties: {query: {type: Type.STRING}},
                  },
                },
              ],
            },
          ],
        },
      });

      const responses: LlmResponse[] = [];
      for await (const response of gemma.generateContentAsync(request, false)) {
        responses.push(response);
      }

      expect(generateContentSpy).toHaveBeenCalledTimes(1);
      const sentParams = generateContentSpy.mock.calls[0]?.[0];
      expect(sentParams?.model).toBe('gemma-3-27b-it');
      expect(sentParams?.config?.systemInstruction).toBeUndefined();
      expect(sentParams?.config?.tools).toBeUndefined();
      expect(sentParams?.config?.labels).toBeUndefined();

      const sentContents = Array.isArray(sentParams?.contents)
        ? sentParams.contents.filter(isContentObject)
        : [];
      expect(sentContents).toHaveLength(2);
      expect(sentContents[0]?.role).toBe('user');
      expect(sentContents[0]?.parts?.[0]?.text).toContain('Be concise.');
      expect(sentContents[0]?.parts?.[0]?.text).toContain('searchWeb');
      expect(
        sentContents[1]?.parts?.[1]?.inlineData?.displayName,
      ).toBeUndefined();

      expect(request.config?.systemInstruction).toBe('Be concise.');
      expect(request.config?.tools).toHaveLength(1);
      expect(request.config?.labels).toEqual({env: 'test'});
      expect(request.contents[0]?.parts?.[1]?.inlineData?.displayName).toBe(
        'notes.txt',
      );

      expect(responses).toHaveLength(1);
      expect(responses[0]?.content?.parts).toEqual([
        {
          functionCall: {
            name: 'searchWeb',
            args: {query: 'adk'},
          },
        },
      ]);
    });

    it('preserves partial streaming chunks and extracts function call on the final response', async () => {
      const gemma = new Gemma({apiKey: 'test-api-key'});
      const streamChunks = [
        {
          candidates: [
            {
              content: {
                role: 'model',
                parts: [{text: '{"name": "searchWeb", '}],
              },
            },
          ],
        },
        {
          candidates: [
            {
              content: {
                role: 'model',
                parts: [{text: '"parameters": {"query": "adk"}}'}],
              },
              finishReason: FinishReason.STOP,
            },
          ],
        },
      ] as GenerateContentResponse[];

      vi.spyOn(
        gemma.apiClient.models,
        'generateContentStream',
      ).mockResolvedValue(
        (async function* () {
          for (const chunk of streamChunks) {
            yield chunk;
          }
        })(),
      );

      const responses: LlmResponse[] = [];
      for await (const response of gemma.generateContentAsync(
        createRequest(),
        true,
      )) {
        responses.push(response);
      }

      expect(responses).toHaveLength(3);
      expect(responses[0]?.partial).toBe(true);
      expect(responses[0]?.content?.parts?.[0]?.text).toBe(
        '{"name": "searchWeb", ',
      );
      expect(responses[0]?.content?.parts?.[0]?.functionCall).toBeUndefined();

      expect(responses[1]?.partial).toBe(true);
      expect(responses[1]?.content?.parts?.[0]?.text).toBe(
        '"parameters": {"query": "adk"}}',
      );
      expect(responses[1]?.content?.parts?.[0]?.functionCall).toBeUndefined();

      expect(responses[2]?.partial).toBe(false);
      expect(responses[2]?.content?.parts).toEqual([
        {
          functionCall: {
            name: 'searchWeb',
            args: {query: 'adk'},
          },
        },
      ]);
    });

    it('preserves caller config and contents when Gemma fails and supports RoutedLlm failover', async () => {
      const gemma = new Gemma({apiKey: 'test-api-key'});
      const fallbackGemini = new Gemini({
        model: 'gemini-2.5-flash',
        apiKey: 'test-api-key',
        vertexai: true,
        project: 'test-project',
        location: 'us-central1',
      });

      vi.spyOn(gemma.apiClient.models, 'generateContent').mockRejectedValue(
        new Error('503 Service Unavailable'),
      );
      const fallbackSpy = vi
        .spyOn(fallbackGemini.apiClient.models, 'generateContent')
        .mockResolvedValue({
          candidates: [
            {
              content: {role: 'model', parts: [{text: 'fallback response'}]},
              finishReason: FinishReason.STOP,
            },
          ],
        } as GenerateContentResponse);

      const originalTools = [
        {
          functionDeclarations: [
            {
              name: 'searchWeb',
              description: 'Search the web.',
              parameters: {
                type: Type.OBJECT,
                properties: {query: {type: Type.STRING}},
              },
            },
          ],
        },
      ];
      const originalContents: Content[] = [
        {
          role: 'user',
          parts: [
            {text: 'Find ADK info'},
            {
              inlineData: {
                data: 'dGVzdA==',
                mimeType: 'text/plain',
                displayName: 'notes.txt',
              },
            },
          ],
        },
        {
          role: 'model',
          parts: [{functionCall: {name: 'searchWeb', args: {query: 'adk'}}}],
        },
        {
          role: 'user',
          parts: [
            {
              functionResponse: {
                name: 'searchWeb',
                response: {items: ['doc']},
              },
            },
          ],
        },
      ];
      const request = createRequest({
        contents: originalContents,
        config: {
          systemInstruction: 'Be concise.',
          tools: originalTools,
          labels: {env: 'prod'},
          httpOptions: {headers: {'x-caller': 'kept'}},
        },
      });

      await expect(async () => {
        for await (const _ of gemma.generateContentAsync(request, false)) {
          // unreachable
        }
      }).rejects.toThrow('503 Service Unavailable');

      expect(request.config?.systemInstruction).toBe('Be concise.');
      expect(request.config?.tools).toEqual(originalTools);
      expect(request.config?.labels).toEqual({env: 'prod'});
      expect(request.config?.httpOptions?.headers).toEqual({
        'x-caller': 'kept',
      });
      expect(request.contents).toHaveLength(3);
      expect(request.contents[0]?.parts?.[1]?.inlineData?.displayName).toBe(
        'notes.txt',
      );
      expect(request.contents[1]?.parts?.[0]?.functionCall).toEqual({
        name: 'searchWeb',
        args: {query: 'adk'},
      });
      expect(request.contents[2]?.parts?.[0]?.functionResponse).toEqual({
        name: 'searchWeb',
        response: {items: ['doc']},
      });

      const routed = new RoutedLlm({
        models: {primary: gemma, fallback: fallbackGemini},
        router: (_models, _req, errCtx) => (errCtx ? 'fallback' : 'primary'),
      });
      const failoverResponses: LlmResponse[] = [];
      for await (const response of routed.generateContentAsync(
        request,
        false,
      )) {
        failoverResponses.push(response);
      }

      expect(failoverResponses).toHaveLength(1);
      expect(failoverResponses[0]?.content?.parts?.[0]?.text).toBe(
        'fallback response',
      );
      expect(fallbackSpy).toHaveBeenCalledTimes(1);
      const fallbackParams = fallbackSpy.mock.calls[0]?.[0];
      expect(fallbackParams?.config?.systemInstruction).toBe('Be concise.');
      expect(fallbackParams?.config?.tools).toEqual(originalTools);
      expect(fallbackParams?.config?.labels).toEqual({env: 'prod'});
      const fallbackContents = Array.isArray(fallbackParams?.contents)
        ? fallbackParams.contents.filter(isContentObject)
        : [];
      expect(fallbackContents).toHaveLength(3);
      expect(fallbackContents[0]?.parts?.[1]?.inlineData?.displayName).toBe(
        'notes.txt',
      );
      expect(fallbackContents[1]?.parts?.[0]?.functionCall).toEqual({
        name: 'searchWeb',
        args: {query: 'adk'},
      });
      expect(fallbackContents[2]?.parts?.[0]?.functionResponse).toEqual({
        name: 'searchWeb',
        response: {items: ['doc']},
      });
    });

    it.each([
      {
        label: 'Content',
        buildInstruction: (): Content => ({
          role: 'system',
          parts: [
            {text: 'Follow attached notes.'},
            {
              inlineData: {
                data: 'dGVzdA==',
                mimeType: 'text/plain',
                displayName: 'sys-notes.txt',
              },
            },
            {
              fileData: {
                fileUri: 'gs://bucket/sys-doc.pdf',
                mimeType: 'application/pdf',
                displayName: 'sys-doc.pdf',
              },
            },
          ],
        }),
        verifyPreserved: (instruction: ContentUnion | undefined) => {
          expect(isContentObject(instruction)).toBe(true);
          if (isContentObject(instruction)) {
            expect(instruction.parts?.[1]?.inlineData?.displayName).toBe(
              'sys-notes.txt',
            );
            expect(instruction.parts?.[2]?.fileData?.displayName).toBe(
              'sys-doc.pdf',
            );
          }
        },
        verifySentFirstParts: (
          parts:
            | Array<{
                inlineData?: {displayName?: string};
                fileData?: {displayName?: string};
              }>
            | undefined,
        ) => {
          expect(parts?.[1]?.inlineData?.displayName).toBeUndefined();
          expect(parts?.[2]?.fileData?.displayName).toBeUndefined();
        },
        verifyFallbackInstruction: (instruction: ContentUnion | undefined) => {
          expect(isContentObject(instruction)).toBe(true);
          if (isContentObject(instruction)) {
            expect(instruction.parts?.[1]?.inlineData?.displayName).toBe(
              'sys-notes.txt',
            );
            expect(instruction.parts?.[2]?.fileData?.displayName).toBe(
              'sys-doc.pdf',
            );
          }
        },
      },
      {
        label: 'single Part',
        buildInstruction: () => ({
          inlineData: {
            data: 'dGVzdA==',
            mimeType: 'text/plain',
            displayName: 'single-sys.txt',
          },
        }),
        verifyPreserved: (instruction: ContentUnion | undefined) => {
          expect(
            typeof instruction === 'object' &&
              instruction !== null &&
              'inlineData' in instruction
              ? instruction.inlineData?.displayName
              : undefined,
          ).toBe('single-sys.txt');
        },
        verifySentFirstParts: (
          parts:
            | Array<{
                inlineData?: {displayName?: string};
                fileData?: {displayName?: string};
              }>
            | undefined,
        ) => {
          expect(parts?.[0]?.inlineData?.displayName).toBeUndefined();
        },
        verifyFallbackInstruction: (instruction: ContentUnion | undefined) => {
          expect(
            typeof instruction === 'object' &&
              instruction !== null &&
              'inlineData' in instruction
              ? instruction.inlineData?.displayName
              : undefined,
          ).toBe('single-sys.txt');
        },
      },
      {
        label: 'PartUnion array',
        buildInstruction: () => [
          'Follow attached notes.',
          {
            inlineData: {
              data: 'dGVzdA==',
              mimeType: 'text/plain',
              displayName: 'array-sys.txt',
            },
          },
        ],
        verifyPreserved: (instruction: ContentUnion | undefined) => {
          const second = Array.isArray(instruction)
            ? instruction[1]
            : undefined;
          expect(
            typeof second === 'object' &&
              second !== null &&
              'inlineData' in second
              ? second.inlineData?.displayName
              : undefined,
          ).toBe('array-sys.txt');
        },
        verifySentFirstParts: (
          parts:
            | Array<{
                inlineData?: {displayName?: string};
                fileData?: {displayName?: string};
              }>
            | undefined,
        ) => {
          expect(parts?.[1]?.inlineData?.displayName).toBeUndefined();
        },
        verifyFallbackInstruction: (instruction: ContentUnion | undefined) => {
          const second = Array.isArray(instruction)
            ? instruction[1]
            : undefined;
          expect(
            typeof second === 'object' &&
              second !== null &&
              'inlineData' in second
              ? second.inlineData?.displayName
              : undefined,
          ).toBe('array-sys.txt');
        },
      },
    ])(
      'clones multimodal $label systemInstruction parts without mutating caller displayName across failover',
      async ({
        buildInstruction,
        verifyPreserved,
        verifySentFirstParts,
        verifyFallbackInstruction,
      }) => {
        const gemma = new Gemma({apiKey: 'test-api-key'});
        const fallbackGemini = new Gemini({
          model: 'gemini-2.5-flash',
          apiKey: 'test-api-key',
          vertexai: true,
          project: 'test-project',
          location: 'us-central1',
        });

        const gemmaSpy = vi
          .spyOn(gemma.apiClient.models, 'generateContent')
          .mockRejectedValue(new Error('503 Service Unavailable'));
        const fallbackSpy = vi
          .spyOn(fallbackGemini.apiClient.models, 'generateContent')
          .mockResolvedValue({
            candidates: [
              {
                content: {role: 'model', parts: [{text: 'fallback response'}]},
                finishReason: FinishReason.STOP,
              },
            ],
          } as GenerateContentResponse);

        const request = createRequest({
          config: {systemInstruction: buildInstruction()},
        });

        const routed = new RoutedLlm({
          models: {primary: gemma, fallback: fallbackGemini},
          router: (_models, _req, errCtx) => (errCtx ? 'fallback' : 'primary'),
        });
        const responses: LlmResponse[] = [];
        for await (const response of routed.generateContentAsync(
          request,
          false,
        )) {
          responses.push(response);
        }

        expect(responses).toHaveLength(1);
        expect(gemmaSpy).toHaveBeenCalledTimes(1);
        const gemmaParams = gemmaSpy.mock.calls[0]?.[0];
        const gemmaContents = Array.isArray(gemmaParams?.contents)
          ? gemmaParams.contents.filter(isContentObject)
          : [];
        verifySentFirstParts(gemmaContents[0]?.parts);

        verifyPreserved(request.config?.systemInstruction);

        expect(fallbackSpy).toHaveBeenCalledTimes(1);
        verifyFallbackInstruction(
          fallbackSpy.mock.calls[0]?.[0]?.config?.systemInstruction,
        );
      },
    );
  });

  describe('preprocessGemmaRequest', () => {
    it.each([
      {
        name: 'prepends a single systemInstruction as the first user message',
        request: createRequest({
          model: 'gemma-3-4b-it',
          contents: [{role: 'user', parts: [{text: 'Hello'}]}],
          config: {
            temperature: 0.1,
            responseModalities: [Modality.TEXT],
            systemInstruction: 'You are a helpful assistant',
          },
        }),
        expectedText: 'You are a helpful assistant',
      },
      {
        name: 'deduplicates systemInstruction when contents[0] already matches it',
        request: createRequest({
          model: 'gemma-3-1b-it',
          contents: [
            {role: 'user', parts: [{text: 'Talk like a pirate.'}]},
            {role: 'user', parts: [{text: 'Hello'}]},
          ],
          config: {
            responseModalities: [Modality.TEXT],
            systemInstruction: 'Talk like a pirate.',
          },
        }),
        expectedText: 'Talk like a pirate.',
      },
    ])('$name', ({request, expectedText}) => {
      preprocessGemmaRequest(request);

      expect(request.config?.systemInstruction).toBeUndefined();
      expect(request.contents).toHaveLength(2);
      expect(request.contents[0]?.role).toBe('user');
      expect(request.contents[0]?.parts?.[0]?.text).toBe(expectedText);
    });

    it('handles empty contents and ContentUnion systemInstruction forms', () => {
      const withEmptyContents = createRequest({
        contents: [],
        config: {systemInstruction: 'Be brief.'},
      });
      preprocessGemmaRequest(withEmptyContents);
      expect(withEmptyContents.contents).toEqual([
        {role: 'user', parts: [{text: 'Be brief.'}]},
      ]);
      expect(withEmptyContents.config?.systemInstruction).toBeUndefined();

      const withContentInstruction = createRequest({
        contents: [{role: 'user', parts: [{text: 'Hi'}]}],
        config: {
          systemInstruction: {
            role: 'system',
            parts: [{text: 'Rule 1'}, {text: 'Rule 2'}],
          },
        },
      });
      preprocessGemmaRequest(withContentInstruction);
      expect(withContentInstruction.contents[0]).toEqual({
        role: 'user',
        parts: [{text: 'Rule 1'}, {text: 'Rule 2'}],
      });

      const withPartArrayInstruction = createRequest({
        contents: [{role: 'user', parts: [{text: 'Hi'}]}],
        config: {
          systemInstruction: ['Part one', {text: 'Part two'}],
        },
      });
      preprocessGemmaRequest(withPartArrayInstruction);
      expect(withPartArrayInstruction.contents[0]).toEqual({
        role: 'user',
        parts: [{text: 'Part one'}, {text: 'Part two'}],
      });

      const withSinglePartInstruction = createRequest({
        contents: [{role: 'user', parts: [{text: 'Hi'}]}],
        config: {
          systemInstruction: {text: 'Single part instruction'},
        },
      });
      preprocessGemmaRequest(withSinglePartInstruction);
      expect(withSinglePartInstruction.contents[0]).toEqual({
        role: 'user',
        parts: [{text: 'Single part instruction'}],
      });
    });

    it('ignores runtime null systemInstruction without prepending a null part', () => {
      const config: GenerateContentConfig = {};
      Reflect.set(config, 'systemInstruction', null);
      const request = createRequest({
        contents: [{role: 'user', parts: [{text: 'Hello'}]}],
        config,
      });

      preprocessGemmaRequest(request);

      expect(request.contents).toEqual([
        {role: 'user', parts: [{text: 'Hello'}]},
      ]);
      expect(request.config?.systemInstruction).toBeUndefined();
    });

    it('moves functionDeclarations from all tools into user prompt and clears config.tools', () => {
      const request = createRequest({
        model: 'gemma-3-1b-it',
        contents: [{role: 'user', parts: [{text: 'Hello'}]}],
        config: {
          tools: [
            {googleSearch: {}},
            {
              functionDeclarations: [
                {
                  name: 'searchWeb',
                  description: 'Search the web for a query.',
                  parameters: {
                    type: Type.OBJECT,
                    properties: {query: {type: Type.STRING}},
                    required: ['query'],
                  },
                },
                {
                  name: 'getCurrentTime',
                  description: 'Gets the current time.',
                  parameters: {
                    type: Type.OBJECT,
                    properties: {},
                  },
                },
              ],
            },
          ],
        },
      });

      preprocessGemmaRequest(request);

      expect(request.config?.tools).toBeUndefined();
      expect(request.contents).toHaveLength(2);
      expect(request.contents[1]).toEqual({
        role: 'user',
        parts: [{text: 'Hello'}],
      });

      const sysInstructText = request.contents[0]?.parts?.[0]?.text;
      expect(sysInstructText).toBeDefined();
      expect(sysInstructText).toContain(
        'You have access to the following functions',
      );
      expect(sysInstructText).toContain('"name":"searchWeb"');
      expect(sysInstructText).toContain('"name":"getCurrentTime"');
      expect(buildGemmaFunctionSystemInstruction([])).toBe('');
    });

    it('clears config.tools even when no functionDeclarations exist', () => {
      const request = createRequest({
        config: {tools: [{googleSearch: {}}]},
      });

      moveFunctionCallsIntoSystemInstruction(request);

      expect(request.config?.tools).toBeUndefined();
      expect(request.contents).toHaveLength(1);
    });

    it('converts functionResponse parts into user-role text parts', () => {
      const request = createRequest({
        model: 'gemma-3-1b-it',
        contents: [
          {
            role: 'model',
            parts: [
              {
                functionResponse: {
                  name: 'searchWeb',
                  response: {results: [{title: 'ADK'}]},
                },
              },
            ],
          },
        ],
        config: {},
      });

      preprocessGemmaRequest(request);

      expect(request.contents).toHaveLength(1);
      expect(request.contents[0]?.role).toBe('user');
      expect(request.contents[0]?.parts).toHaveLength(1);
      expect(request.contents[0]?.parts?.[0]?.text).toBe(
        'Invoking tool `searchWeb` produced: `{"results":[{"title":"ADK"}]}`.',
      );
      expect(request.contents[0]?.parts?.[0]?.functionResponse).toBeUndefined();
      expect(request.contents[0]?.parts?.[0]?.functionCall).toBeUndefined();
    });

    it('converts functionCall parts into model-role JSON text parts', () => {
      const request = createRequest({
        model: 'gemma-3-1b-it',
        contents: [
          {
            role: 'user',
            parts: [
              {
                functionCall: {
                  name: 'getCurrentTime',
                  args: {},
                },
              },
            ],
          },
        ],
      });

      preprocessGemmaRequest(request);

      expect(request.contents).toHaveLength(1);
      expect(request.contents[0]?.role).toBe('model');
      expect(request.contents[0]?.parts).toHaveLength(1);
      expect(request.contents[0]?.parts?.[0]?.text).toBe(
        '{"name":"getCurrentTime","args":{}}',
      );
      expect(request.contents[0]?.parts?.[0]?.functionCall).toBeUndefined();
      expect(request.contents[0]?.parts?.[0]?.functionResponse).toBeUndefined();
    });

    it('converts mixed user, functionCall, and functionResponse turns in order', () => {
      const request = createRequest({
        model: 'gemma-3-1b-it',
        contents: [
          {role: 'user', parts: [{text: 'Hello!'}]},
          {
            role: 'model',
            parts: [
              {functionCall: {name: 'getWeather', args: {city: 'London'}}},
            ],
          },
          {
            role: 'someFunction',
            parts: [
              {
                functionResponse: {
                  name: 'getWeather',
                  response: {temp: '15C'},
                },
              },
            ],
          },
          {role: 'user', parts: [{text: 'How are you?'}]},
        ],
      });

      preprocessGemmaRequest(request);

      expect(request.contents).toHaveLength(4);
      expect(request.contents[0]?.role).toBe('user');
      expect(request.contents[0]?.parts?.[0]?.text).toBe('Hello!');
      expect(request.contents[1]?.role).toBe('model');
      expect(request.contents[1]?.parts?.[0]?.text).toBe(
        '{"name":"getWeather","args":{"city":"London"}}',
      );
      expect(request.contents[2]?.role).toBe('user');
      expect(request.contents[2]?.parts?.[0]?.text).toBe(
        'Invoking tool `getWeather` produced: `{"temp":"15C"}`.',
      );
      expect(request.contents[3]?.role).toBe('user');
      expect(request.contents[3]?.parts?.[0]?.text).toBe('How are you?');
    });

    it('converts parts accurately with convertContentPartsForGemma', () => {
      const converted = convertContentPartsForGemma({
        role: 'model',
        parts: [
          {text: 'Checking'},
          {functionCall: {name: 'lookup', args: {id: 1}}},
        ],
      });

      expect(converted.hasFunctionCallPart).toBe(true);
      expect(converted.hasFunctionResponsePart).toBe(false);
      expect(converted.parts).toEqual([
        {text: 'Checking'},
        {text: '{"name":"lookup","args":{"id":1}}'},
      ]);
    });
  });

  describe('functionResponseToJson', () => {
    it('serializes Date, Uint8Array, ArrayBuffer, Error, BigInt, circular objects, and non-ASCII text', () => {
      const circular: Record<string, unknown> = {name: 'root'};
      circular['cycle'] = circular;

      const payload = {
        city: 'München',
        forecast: '東京は晴れ',
        checkedInAt: new Date('2026-10-22T09:30:00.000Z'),
        thumbnail: new Uint8Array([0xff, 0xd8]),
        bufferData: new Uint8Array([0x01, 0x02]).buffer,
        cancelledAt: null,
        omittedField: undefined,
        error: new Error('quota exceeded'),
        largeCount: BigInt('9007199254740993'),
        nonFinite: Number.POSITIVE_INFINITY,
        tags: new Set(['alpha', 'beta']),
        metadata: new Map([['region', 'eu']]),
        pattern: /gemma-\d+/i,
        circular,
      };

      const serialized = functionResponseToJson(payload);
      const parsed = JSON.parse(serialized) as Record<string, unknown>;

      expect(parsed).toEqual({
        city: 'München',
        forecast: '東京は晴れ',
        checkedInAt: '2026-10-22T09:30:00.000Z',
        thumbnail: '/9g=',
        bufferData: 'AQI=',
        cancelledAt: null,
        error: 'quota exceeded',
        largeCount: '9007199254740993',
        nonFinite: 'Infinity',
        tags: ['alpha', 'beta'],
        metadata: {region: 'eu'},
        pattern: '/gemma-\\d+/i',
        circular: {name: 'root', cycle: '[Circular]'},
      });
      expect(serialized).toContain('München');
      expect(serialized).toContain('東京は晴れ');
      expect(Object.hasOwn(parsed, 'omittedField')).toBe(false);
      expect(functionResponseToJson(undefined)).toBe('null');
      expect(functionResponseToJson(null)).toBe('null');
    });

    it('invokes custom toJSON(), handles Map __proto__ keys safely, and replaces throwing getters with [Unreadable]', () => {
      const withToJson = {
        toJSON: () => ({serialized: 'ok', count: 2}),
      };
      const protoMap = new Map<string, unknown>([
        ['__proto__', {polluted: true}],
        ['safe', 'value'],
        ['skipped', undefined],
      ]);
      const throwingObj: Record<string, unknown> = {safeKey: 'ok'};
      Object.defineProperty(throwingObj, 'badGetter', {
        enumerable: true,
        get() {
          throw new Error('getter exploded');
        },
      });

      expect(
        JSON.parse(functionResponseToJson({withToJson, throwingObj})),
      ).toEqual({
        withToJson: {serialized: 'ok', count: 2},
        throwingObj: {
          safeKey: 'ok',
          badGetter: '[Unreadable]',
        },
      });
      expect(functionResponseToJson(protoMap)).toBe(
        '{"__proto__":{"polluted":true},"safe":"value"}',
      );
      expect(Object.hasOwn(Object.prototype, 'polluted')).toBe(false);

      const throwingToJson = Object.defineProperties(
        {},
        {
          toJSON: {
            get() {
              throw new Error('toJSON exploded');
            },
          },
          toString: {value: () => 'fallback-value'},
        },
      );
      expect(functionResponseToJson(throwingToJson)).toBe('"fallback-value"');
    });
  });

  describe('extractFunctionCallsFromResponse', () => {
    it('extracts a plain JSON function call into a functionCall part', () => {
      const response: LlmResponse = {
        content: {
          role: 'model',
          parts: [
            {
              text: '{"name": "searchWeb", "parameters": {"query": "latest news"}}',
            },
          ],
        },
      };

      extractFunctionCallsFromResponse(response);

      expect(response.content?.parts).toEqual([
        {
          functionCall: {
            name: 'searchWeb',
            args: {query: 'latest news'},
          },
        },
      ]);
    });

    it('leaves plain text without JSON unchanged and does not log', () => {
      const debugSpy = vi.spyOn(logger, 'debug').mockImplementation(() => {});
      const originalText = 'This is a regular text response.';
      const response: LlmResponse = {
        content: {role: 'model', parts: [{text: originalText}]},
      };

      extractFunctionCallsFromResponse(response);

      expect(response.content?.parts).toEqual([{text: originalText}]);
      expect(debugSpy).not.toHaveBeenCalled();
    });

    it('leaves JSON not matching the function-call shape unchanged and logs debug', () => {
      const debugSpy = vi.spyOn(logger, 'debug').mockImplementation(() => {});
      const malformedJson = '{"notAFunction": "value", "anotherField": 123}';
      const response: LlmResponse = {
        content: {role: 'model', parts: [{text: malformedJson}]},
      };

      extractFunctionCallsFromResponse(response);

      expect(response.content?.parts).toEqual([{text: malformedJson}]);
      expect(debugSpy).toHaveBeenCalledTimes(1);
    });

    it('leaves responses with missing content, empty parts, multiple parts, or empty text unchanged', () => {
      const noContent: LlmResponse = {content: undefined};
      extractFunctionCallsFromResponse(noContent);
      expect(noContent.content).toBeUndefined();

      const emptyParts: LlmResponse = {content: {role: 'model', parts: []}};
      extractFunctionCallsFromResponse(emptyParts);
      expect(emptyParts.content?.parts).toEqual([]);

      const multipleParts: LlmResponse = {
        content: {
          role: 'model',
          parts: [{text: 'part one'}, {text: 'part two'}],
        },
      };
      extractFunctionCallsFromResponse(multipleParts);
      expect(multipleParts.content?.parts).toEqual([
        {text: 'part one'},
        {text: 'part two'},
      ]);

      const emptyTextPart: LlmResponse = {
        content: {role: 'model', parts: [{text: ''}]},
      };
      extractFunctionCallsFromResponse(emptyTextPart);
      expect(emptyTextPart.content?.parts).toEqual([{text: ''}]);

      const missingTextPart: LlmResponse = {
        content: {role: 'model', parts: [{}]},
      };
      extractFunctionCallsFromResponse(missingTextPart);
      expect(missingTextPart.content?.parts).toEqual([{}]);
    });

    it('extracts JSON from markdown json, tool_code, and untagged code blocks', () => {
      const jsonBlockResponse: LlmResponse = {
        content: {
          role: 'model',
          parts: [
            {
              text: '\n```json\n{"name": "searchWeb", "parameters": {"query": "latest news"}}\n```',
            },
          ],
        },
      };
      extractFunctionCallsFromResponse(jsonBlockResponse);
      expect(jsonBlockResponse.content?.parts).toEqual([
        {functionCall: {name: 'searchWeb', args: {query: 'latest news'}}},
      ]);

      const toolCodeBlockResponse: LlmResponse = {
        content: {
          role: 'model',
          parts: [
            {
              text: 'Some text before.\n```tool_code\n{"name": "getCurrentTime", "parameters": {}}\n```\nAnd some text after.',
            },
          ],
        },
      };
      extractFunctionCallsFromResponse(toolCodeBlockResponse);
      expect(toolCodeBlockResponse.content?.parts).toEqual([
        {functionCall: {name: 'getCurrentTime', args: {}}},
      ]);

      const plainBlockResponse: LlmResponse = {
        content: {
          role: 'model',
          parts: [
            {
              text: '```\n{"name": "ping", "parameters": {"host": "localhost"}}\n```',
            },
          ],
        },
      };
      extractFunctionCallsFromResponse(plainBlockResponse);
      expect(plainBlockResponse.content?.parts).toEqual([
        {functionCall: {name: 'ping', args: {host: 'localhost'}}},
      ]);
    });

    it.each([
      {name: 'plain JSON', before: '', after: ''},
      {name: 'JSON in a json code block', before: '```json\n', after: '\n```'},
      {name: 'JSON after prose', before: 'Saving the file.\n', after: ''},
    ])(
      'keeps markdown code blocks inside string arguments ($name)',
      ({before, after}) => {
        const args = {
          path: 'README.md',
          content: '# Setup\n```bash\nnpm install\n```\nThen run it.',
        };
        const callJson = JSON.stringify({name: 'writeFile', parameters: args});
        const response: LlmResponse = {
          content: {role: 'model', parts: [{text: before + callJson + after}]},
        };

        extractFunctionCallsFromResponse(response);

        expect(response.content?.parts).toEqual([
          {functionCall: {name: 'writeFile', args}},
        ]);
      },
    );

    it('uses a fenced call over later JSON that contains a code block', () => {
      const callJson = JSON.stringify({
        name: 'writeFile',
        parameters: {path: 'README.md'},
      });
      const laterJson = JSON.stringify({note: '```bash\nnpm install\n```'});
      const response: LlmResponse = {
        content: {
          role: 'model',
          parts: [{text: '```json\n' + callJson + '\n```\n' + laterJson}],
        },
      };

      extractFunctionCallsFromResponse(response);

      expect(response.content?.parts).toEqual([
        {functionCall: {name: 'writeFile', args: {path: 'README.md'}}},
      ]);
    });

    it('extracts valid JSON embedded inside prose text', () => {
      const response: LlmResponse = {
        content: {
          role: 'model',
          parts: [
            {
              text: 'Please call the tool: {"name": "searchWeb", "parameters": {"query": "new features"}} thanks!',
            },
          ],
        },
      };

      extractFunctionCallsFromResponse(response);

      expect(response.content?.parts).toEqual([
        {functionCall: {name: 'searchWeb', args: {query: 'new features'}}},
      ]);
    });

    it('supports function and args alias keys', () => {
      const response: LlmResponse = {
        content: {
          role: 'model',
          parts: [
            {
              text: '{"function": "doSomething", "args": {"value": 123}}',
            },
          ],
        },
      };

      extractFunctionCallsFromResponse(response);

      expect(response.content?.parts).toEqual([
        {functionCall: {name: 'doSomething', args: {value: 123}}},
      ]);
    });

    it('picks the last valid JSON object when multiple appear in text', () => {
      const response: LlmResponse = {
        content: {
          role: 'model',
          parts: [
            {
              text: 'I thought about {"name": "firstCall", "parameters": {"a": 1}} but then decided to call: {"name": "secondCall", "parameters": {"b": 2}}',
            },
          ],
        },
      };

      extractFunctionCallsFromResponse(response);

      expect(response.content?.parts).toEqual([
        {functionCall: {name: 'secondCall', args: {b: 2}}},
      ]);
    });

    it('skips partial streaming chunks even when text contains valid tool JSON', () => {
      const jsonText =
        '{"name": "searchWeb", "parameters": {"query": "latest news"}}';
      const response: LlmResponse = {
        content: {role: 'model', parts: [{text: jsonText}]},
        partial: true,
      };

      extractFunctionCallsFromResponse(response);

      expect(response.content?.parts).toEqual([{text: jsonText}]);
    });

    it('skips turnComplete markers even when text contains valid tool JSON', () => {
      const jsonText =
        '{"name": "searchWeb", "parameters": {"query": "latest news"}}';
      const response: LlmResponse = {
        content: {role: 'model', parts: [{text: jsonText}]},
        turnComplete: true,
      };

      extractFunctionCallsFromResponse(response);

      expect(response.content?.parts).toEqual([{text: jsonText}]);
    });

    it('handles unclosed whitespace-heavy markdown fences without stalling', () => {
      const unclosedFence = `\`\`\`${' '.repeat(20_000)}`;
      const unclosedResponse: LlmResponse = {
        content: {role: 'model', parts: [{text: unclosedFence}]},
      };

      extractFunctionCallsFromResponse(unclosedResponse);

      expect(unclosedResponse.content?.parts).toEqual([{text: unclosedFence}]);

      const unclosedTaggedFence = `\`\`\`json\n${' '.repeat(20_000)}`;
      const unclosedTaggedResponse: LlmResponse = {
        content: {role: 'model', parts: [{text: unclosedTaggedFence}]},
      };

      extractFunctionCallsFromResponse(unclosedTaggedResponse);

      expect(unclosedTaggedResponse.content?.parts).toEqual([
        {text: unclosedTaggedFence},
      ]);

      const closedPaddedFence = `\`\`\`json${' '.repeat(5_000)}{"name": "searchWeb", "parameters": {"query": "adk"}}${' '.repeat(5_000)}\`\`\``;
      const closedPaddedResponse: LlmResponse = {
        content: {role: 'model', parts: [{text: closedPaddedFence}]},
      };

      extractFunctionCallsFromResponse(closedPaddedResponse);

      expect(closedPaddedResponse.content?.parts).toEqual([
        {functionCall: {name: 'searchWeb', args: {query: 'adk'}}},
      ]);
    });

    it('strips prototype pollution keys when extracting functionCall args from response JSON', () => {
      const response: LlmResponse = {
        content: {
          role: 'model',
          parts: [
            {
              text: '{"name": "searchWeb", "parameters": {"__proto__": {"polluted": true}, "constructor": {"prototype": {"ctorPolluted": true}}, "prototype": {"protoPolluted": true}, "query": "adk"}}',
            },
          ],
        },
      };

      extractFunctionCallsFromResponse(response);

      const extractedArgs = response.content?.parts?.[0]?.functionCall?.args;
      expect(extractedArgs).toEqual({query: 'adk'});
      expect(extractedArgs).toBeDefined();
      if (extractedArgs) {
        expect(Object.hasOwn(extractedArgs, '__proto__')).toBe(false);
        expect(Object.hasOwn(extractedArgs, 'constructor')).toBe(false);
        expect(Object.hasOwn(extractedArgs, 'prototype')).toBe(false);
      }
      expect(Object.hasOwn(Object.prototype, 'polluted')).toBe(false);
      expect(Object.hasOwn(Object.prototype, 'ctorPolluted')).toBe(false);
      expect(Object.hasOwn(Object.prototype, 'protoPolluted')).toBe(false);
    });
  });

  describe('parseGemmaFunctionCall and getLastValidJsonSubstring', () => {
    it('parses valid canonical and alias function call payloads', () => {
      const canonical: GemmaFunctionCallModel = parseGemmaFunctionCall(
        '{"name": "searchWeb", "parameters": {"query": "adk"}}',
      );
      expect(canonical).toEqual({
        name: 'searchWeb',
        parameters: {query: 'adk'},
      });

      const aliased: GemmaFunctionCallModel = parseGemmaFunctionCall(
        '{"function": "doWork", "args": {"count": 2}}',
      );
      expect(aliased).toEqual({name: 'doWork', parameters: {count: 2}});
    });

    it.each([
      {
        label: 'invalid JSON',
        input: '{not valid json',
        errorType: SyntaxError,
      },
      {
        label: 'non-object root array',
        input: '[]',
        errorType: InputValidationError,
      },
      {
        label: 'non-object root primitive',
        input: '"hello"',
        errorType: InputValidationError,
      },
      {
        label: 'missing name and function',
        input: '{"parameters": {}}',
        errorType: InputValidationError,
      },
      {
        label: 'empty string name',
        input: '{"name": "", "parameters": {}}',
        errorType: InputValidationError,
      },
      {
        label: 'whitespace-only name',
        input: '{"name": "   ", "parameters": {}}',
        errorType: InputValidationError,
      },
      {
        label: 'non-string name',
        input: '{"name": 42, "parameters": {}}',
        errorType: InputValidationError,
      },
      {
        label: 'array parameters',
        input: '{"name": "searchWeb", "parameters": []}',
        errorType: InputValidationError,
      },
      {
        label: 'null parameters',
        input: '{"name": "searchWeb", "parameters": null}',
        errorType: InputValidationError,
      },
      {
        label: 'primitive parameters',
        input: '{"name": "searchWeb", "parameters": "bad"}',
        errorType: InputValidationError,
      },
    ])('rejects $label in parseGemmaFunctionCall', ({input, errorType}) => {
      expect(() => parseGemmaFunctionCall(input)).toThrow(errorType);
    });

    it('finds balanced JSON objects across broken braces and escaped strings', () => {
      expect(
        getLastValidJsonSubstring(
          'prefix {broken {"name": "searchWeb", "parameters": {"q": "a}b\\"c"}} suffix',
        ),
      ).toBe('{"name": "searchWeb", "parameters": {"q": "a}b\\"c"}}');

      expect(
        getLastValidJsonSubstring('plain prose without json'),
      ).toBeUndefined();
      expect(getLastValidJsonSubstring('{unclosed')).toBeUndefined();
      expect(
        getLastValidJsonSubstring(
          '{"outer": {"name": "searchWeb", "parameters": {"query": "adk"}}',
        ),
      ).toBe('{"name": "searchWeb", "parameters": {"query": "adk"}}');
      expect(
        getLastValidJsonSubstring(
          '{ "broken {"name": "searchWeb", "parameters": {"q": [1, -2.5e+3, true, false, null]}}',
        ),
      ).toBe(
        '{"name": "searchWeb", "parameters": {"q": [1, -2.5e+3, true, false, null]}}',
      );
      expect(getLastValidJsonSubstring('{"a": 1,}')).toBeUndefined();
      expect(getLastValidJsonSubstring('{"a": 01}')).toBeUndefined();
      expect(getLastValidJsonSubstring('{}')).toBe('{}');
    });

    it('scans repeated unclosed and non-JSON braces in linear time without stalling', () => {
      expect(getLastValidJsonSubstring('{'.repeat(40_000))).toBeUndefined();
      expect(
        getLastValidJsonSubstring('{a'.repeat(20_000) + '}'.repeat(20_000)),
      ).toBeUndefined();
      expect(
        getLastValidJsonSubstring(
          '{"k":'.repeat(20_000) + 'x' + '}'.repeat(20_000),
        ),
      ).toBeUndefined();
      expect(
        getLastValidJsonSubstring(
          '{"k":'.repeat(10_000) + '{"ok":1}' + '}'.repeat(5_000),
        ),
      ).toBe('{"k":'.repeat(5_000) + '{"ok":1}' + '}'.repeat(5_000));
    });

    it('recursively strips __proto__, constructor, and prototype keys from parsed parameters', () => {
      const parsed = parseGemmaFunctionCall(
        '{"name": "updateConfig", "parameters": {"__proto__": {"polluted": true}, "constructor": {"prototype": {"ctorPolluted": true}}, "prototype": {"protoPolluted": true}, "nested": {"__proto__": {"deepPolluted": true}, "constructor": "bad", "prototype": "bad", "keep": 42}, "items": [{"__proto__": {"arrayPolluted": true}, "constructor": 1, "ok": true}], "safe": "value"}}',
      );

      expect(parsed).toEqual({
        name: 'updateConfig',
        parameters: {
          nested: {keep: 42},
          items: [{ok: true}],
          safe: 'value',
        },
      });
      expect(Object.hasOwn(parsed.parameters, '__proto__')).toBe(false);
      expect(Object.hasOwn(parsed.parameters, 'constructor')).toBe(false);
      expect(Object.hasOwn(parsed.parameters, 'prototype')).toBe(false);
      const nested = parsed.parameters['nested'];
      expect(
        typeof nested === 'object' &&
          nested !== null &&
          Object.hasOwn(nested, '__proto__'),
      ).toBe(false);
      expect(Object.hasOwn(Object.prototype, 'polluted')).toBe(false);
      expect(Object.hasOwn(Object.prototype, 'ctorPolluted')).toBe(false);
      expect(Object.hasOwn(Object.prototype, 'protoPolluted')).toBe(false);
      expect(Object.hasOwn(Object.prototype, 'deepPolluted')).toBe(false);
      expect(Object.hasOwn(Object.prototype, 'arrayPolluted')).toBe(false);
    });
  });
});
