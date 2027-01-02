/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  App,
  BaseLlm,
  type BaseLlmConnection,
  createEvent,
  createResumabilityConfig,
  createSession,
  type Event,
  Gemini,
  getFunctionCalls,
  InMemoryRunner,
  InvocationContext,
  LlmAgent,
  LongRunningFunctionTool,
  PluginManager,
  StreamingMode,
} from '@google/adk';
import {
  Content,
  FinishReason,
  FunctionCall,
  GenerateContentResponse,
  GoogleGenAI,
  Part,
} from '@google/genai';
import {afterEach, describe, expect, it, vi} from 'vitest';
import {Context} from '../../src/agents/context.js';
import {LlmRequest} from '../../src/models/llm_request.js';
import {LlmResponse} from '../../src/models/llm_response.js';
import {TrackingScope} from '../../src/plugins/_reflect_retry_utils.js';
import {
  ADK_HANDLE_MODEL_ERROR_TOOL_NAME,
  ReflectAndRetryModelPlugin,
  RESERVED_TOOL_CALL_ERROR_TYPE,
} from '../../src/plugins/reflect_retry_model_plugin.js';
import {logger} from '../../src/utils/logger.js';

function createMockContext(
  invocationId = 'inv-model-01',
  agentName = 'model_agent',
): Context {
  const stateStore: Record<string, unknown> = {};
  return {
    invocationId,
    agentName,
    state: {
      get: (key: string) => stateStore[key],
      set: (key: string, value: unknown) => {
        stateStore[key] = value;
      },
    },
  } as unknown as Context;
}

function createMockRequest(): LlmRequest {
  return {
    contents: [],
    toolsDict: {},
    liveConnectConfig: {},
  };
}

describe('ReflectAndRetryModelPlugin', () => {
  describe('constructor and configuration', () => {
    it('should initialize with default parameters', () => {
      const plugin = new ReflectAndRetryModelPlugin();
      expect(plugin.name).toBe('reflect_retry_model_plugin');
      expect(plugin.maxRetries).toBe(3);
      expect(plugin.throwExceptionIfRetryExceeded).toBe(true);
      expect(plugin.scope).toBe(TrackingScope.INVOCATION);
      expect(plugin.onModelErrors).toEqual([
        FinishReason.MALFORMED_FUNCTION_CALL,
      ]);
    });

    it('should initialize with options object', () => {
      const plugin = new ReflectAndRetryModelPlugin({
        name: 'custom_model_retry',
        maxRetries: 5,
        throwExceptionIfRetryExceeded: false,
        trackingScope: TrackingScope.GLOBAL,
        onModelErrors: [
          FinishReason.SAFETY,
          FinishReason.MALFORMED_FUNCTION_CALL,
        ],
      });
      expect(plugin.name).toBe('custom_model_retry');
      expect(plugin.maxRetries).toBe(5);
      expect(plugin.throwExceptionIfRetryExceeded).toBe(false);
      expect(plugin.scope).toBe(TrackingScope.GLOBAL);
      expect(plugin.onModelErrors).toContain(FinishReason.SAFETY);
    });

    it('should throw error for negative maxRetries', () => {
      expect(() => new ReflectAndRetryModelPlugin({maxRetries: -1})).toThrow(
        'maxRetries must be a non-negative integer.',
      );
    });
  });

  describe('beforeModelCallback', () => {
    it('should provide the reflection tool in llmRequest.toolsDict', async () => {
      const plugin = new ReflectAndRetryModelPlugin();
      const llmRequest = createMockRequest();
      const callbackContext = createMockContext();

      const result = await plugin.beforeModelCallback({
        callbackContext,
        llmRequest,
      });

      expect(result).toBeUndefined();
      expect(
        llmRequest.toolsDict[ADK_HANDLE_MODEL_ERROR_TOOL_NAME],
      ).toBeDefined();
      expect(llmRequest.toolsDict[ADK_HANDLE_MODEL_ERROR_TOOL_NAME].name).toBe(
        ADK_HANDLE_MODEL_ERROR_TOOL_NAME,
      );
    });

    it('initializes toolsDict with a null prototype when absent', async () => {
      const plugin = new ReflectAndRetryModelPlugin();
      const llmRequest = createMockRequest();
      Reflect.deleteProperty(llmRequest, 'toolsDict');
      const callbackContext = createMockContext();

      await plugin.beforeModelCallback({
        callbackContext,
        llmRequest,
      });

      expect(Object.getPrototypeOf(llmRequest.toolsDict)).toBeNull();
      expect(
        Object.hasOwn(llmRequest.toolsDict, ADK_HANDLE_MODEL_ERROR_TOOL_NAME),
      ).toBe(true);
    });
  });

  describe('afterModelCallback and retry flow', () => {
    it('should catch malformed function call error and return reflection retry part', async () => {
      const plugin = new ReflectAndRetryModelPlugin({maxRetries: 3});
      const callbackContext = createMockContext('inv-malformed');
      const malformedResponse: LlmResponse = {
        errorCode: 'MALFORMED_FUNCTION_CALL',
        errorMessage: 'Invalid JSON payload from model',
        finishReason: FinishReason.MALFORMED_FUNCTION_CALL,
      };

      const retryResponse = await plugin.afterModelCallback({
        callbackContext,
        llmResponse: malformedResponse,
      });

      expect(retryResponse).toBeDefined();
      expect(retryResponse!.content).toBeDefined();
      expect(retryResponse!.content!.role).toBe('model');
      expect(retryResponse!.content!.parts).toHaveLength(1);

      const part = retryResponse!.content!.parts![0];
      expect(part.functionCall).toBeDefined();
      expect(part.functionCall!.name).toBe(ADK_HANDLE_MODEL_ERROR_TOOL_NAME);
      expect(part.functionCall!.args).toBeDefined();
      expect(
        (part.functionCall!.args as Record<string, unknown>)['retry_count'],
      ).toBe(1);
    });

    it('should throw exception when model error exceeds maxRetries and throwException is true', async () => {
      const plugin = new ReflectAndRetryModelPlugin({
        maxRetries: 2,
        throwExceptionIfRetryExceeded: true,
      });
      const callbackContext = createMockContext('inv-exceed');
      const malformedResponse: LlmResponse = {
        errorCode: 'MALFORMED_FUNCTION_CALL',
        finishReason: FinishReason.MALFORMED_FUNCTION_CALL,
      };

      // 1st retry
      await plugin.afterModelCallback({
        callbackContext,
        llmResponse: malformedResponse,
      });
      // 2nd retry
      await plugin.afterModelCallback({
        callbackContext,
        llmResponse: malformedResponse,
      });

      // 3rd attempt exceeds maxRetries (2) -> throws exception
      await expect(
        plugin.afterModelCallback({
          callbackContext,
          llmResponse: malformedResponse,
        }),
      ).rejects.toThrow(
        'The model has failed consecutively 2 times and the retry limit has been exceeded.',
      );
    });

    it('should intercept reserved tool calls from the model', async () => {
      const plugin = new ReflectAndRetryModelPlugin({maxRetries: 3});
      const callbackContext = createMockContext('inv-reserved');
      const reservedResponse: LlmResponse = {
        content: {
          role: 'model',
          parts: [
            {
              functionCall: {
                id: 'fc-res-1',
                name: ADK_HANDLE_MODEL_ERROR_TOOL_NAME,
                args: {},
              } as FunctionCall,
            } as Part,
          ],
        } as Content,
      };

      const retryRes = await plugin.afterModelCallback({
        callbackContext,
        llmResponse: reservedResponse,
      });

      expect(retryRes).toBeDefined();
      const part = retryRes!.content!.parts![0];
      expect(
        (part.functionCall!.args as Record<string, unknown>)['error_type'],
      ).toBe(RESERVED_TOOL_CALL_ERROR_TYPE);
    });

    it('should reset model failure count on successful turn', async () => {
      const plugin = new ReflectAndRetryModelPlugin({maxRetries: 3});
      const callbackContext = createMockContext('inv-success');

      // First failure
      await plugin.afterModelCallback({
        callbackContext,
        llmResponse: {
          errorCode: 'MALFORMED_FUNCTION_CALL',
          finishReason: FinishReason.MALFORMED_FUNCTION_CALL,
        },
      });

      // Subsequent successful response
      const successResponse: LlmResponse = {
        content: {
          role: 'model',
          parts: [{text: 'Task complete!'}],
        } as Content,
        finishReason: FinishReason.STOP,
      };

      const result = await plugin.afterModelCallback({
        callbackContext,
        llmResponse: successResponse,
      });

      expect(result).toBeUndefined();
    });
  });

  describe('streamed model errors', () => {
    const usageMetadata = {
      promptTokenCount: 10,
      candidatesTokenCount: 5,
      totalTokenCount: 15,
    };
    const thoughtChunk = {
      candidates: [
        {content: {role: 'model', parts: [{text: 'thinking', thought: true}]}},
      ],
      usageMetadata,
    } as GenerateContentResponse;
    const malformedChunk = {
      candidates: [
        {
          finishReason: FinishReason.MALFORMED_FUNCTION_CALL,
          finishMessage: 'Malformed function call',
        },
      ],
      usageMetadata,
    } as GenerateContentResponse;
    const answerChunk = {
      candidates: [
        {
          content: {role: 'model', parts: [{text: 'Done'}]},
          finishReason: FinishReason.STOP,
        },
      ],
      usageMetadata,
    } as GenerateContentResponse;

    function stripUsage(chunks: GenerateContentResponse[]) {
      return chunks.map((c) => ({...c, usageMetadata: undefined}));
    }

    async function runStreamed(
      maxRetries: number,
      replies: GenerateContentResponse[][],
      withUsage: boolean,
    ) {
      let modelCalls = 0;
      class ScriptedGemini extends Gemini {
        override get apiClient(): GoogleGenAI {
          return {
            models: {
              generateContentStream: async () => {
                const scripted = replies[modelCalls++] ?? [answerChunk];
                const chunks = withUsage ? scripted : stripUsage(scripted);
                return (async function* () {
                  for (const chunk of chunks) yield structuredClone(chunk);
                })();
              },
            },
            vertexai: false,
          } as unknown as GoogleGenAI;
        }
      }
      const runner = new InMemoryRunner({
        agent: new LlmAgent({
          name: 'agent',
          model: new ScriptedGemini({model: 'gemini-2.5-flash', apiKey: 'k'}),
        }),
        appName: 'streamed-model-errors',
        plugins: [
          new ReflectAndRetryModelPlugin({
            maxRetries,
            throwExceptionIfRetryExceeded: false,
          }),
        ],
      });
      const session = await runner.sessionService.createSession({
        appName: 'streamed-model-errors',
        userId: 'user',
      });
      const events: Event[] = [];
      for await (const event of runner.runAsync({
        userId: 'user',
        sessionId: session.id,
        newMessage: {role: 'user', parts: [{text: 'Hello'}]},
        runConfig: {streamingMode: StreamingMode.SSE},
      })) {
        if (!event.partial) events.push(event);
      }
      const retryCalls = events
        .flatMap(getFunctionCalls)
        .filter((fc) => fc.name === ADK_HANDLE_MODEL_ERROR_TOOL_NAME);
      return {modelCalls, events, retryCalls};
    }

    it.each([true, false])(
      'counts one streamed error once (usage=%s)',
      async (withUsage) => {
        const {modelCalls, events, retryCalls} = await runStreamed(
          1,
          [[thoughtChunk, malformedChunk]],
          withUsage,
        );

        expect(retryCalls).toHaveLength(1);
        expect(modelCalls).toBe(2);
        expect(events.some((e) => e.errorCode !== undefined)).toBe(false);
      },
    );

    it.each([true, false])(
      'keeps the count across partial chunks (usage=%s)',
      async (withUsage) => {
        const {modelCalls, retryCalls} = await runStreamed(
          2,
          [
            [thoughtChunk, malformedChunk],
            [thoughtChunk, malformedChunk],
            [thoughtChunk, malformedChunk],
          ],
          withUsage,
        );

        expect(retryCalls).toHaveLength(2);
        expect(modelCalls).toBe(3);
      },
    );
  });

  describe('adkHandleModelError reflection tool execution', () => {
    it('should return reflection guidance string', () => {
      const plugin = new ReflectAndRetryModelPlugin({maxRetries: 3});
      const output = plugin.adkHandleModelError({retryCount: 2});
      expect(output.reflection_guidance).toContain(
        'The call to the model failed.',
      );
      expect(output.reflection_guidance).toContain(
        'retry attempt **2** of **3**',
      );
    });

    it('should report the actual retryCount when executing the injected reflection tool with snake_case retry part args', async () => {
      const plugin = new ReflectAndRetryModelPlugin({maxRetries: 3});
      const callbackContext = createMockContext('inv-snake-retry-count');
      const llmRequest = createMockRequest();
      await plugin.beforeModelCallback({callbackContext, llmRequest});

      const malformedResponse: LlmResponse = {
        errorCode: 'MALFORMED_FUNCTION_CALL',
        errorMessage: 'Bad tool call',
        finishReason: FinishReason.MALFORMED_FUNCTION_CALL,
      };

      await plugin.afterModelCallback({
        callbackContext,
        llmResponse: malformedResponse,
      });
      await plugin.afterModelCallback({
        callbackContext,
        llmResponse: malformedResponse,
      });
      const thirdRetryResponse = await plugin.afterModelCallback({
        callbackContext,
        llmResponse: malformedResponse,
      });

      const retryArgs = thirdRetryResponse!.content!.parts![0].functionCall!
        .args as Record<string, unknown>;
      expect(retryArgs['retry_count']).toBe(3);

      const reflectionTool =
        llmRequest.toolsDict[ADK_HANDLE_MODEL_ERROR_TOOL_NAME];
      const toolResult = (await reflectionTool.runAsync({
        args: retryArgs,
        toolContext: callbackContext,
      })) as {reflection_guidance: string};

      expect(toolResult.reflection_guidance).toContain(
        'retry attempt **3** of **3**',
      );
      expect(toolResult.reflection_guidance).not.toContain(
        'retry attempt **1** of **3**',
      );
    });
  });

  describe('maxRetries validation and invocation cleanup', () => {
    function createRealModelContext(options?: {
      invocationId?: string;
      userId?: string;
      events?: ReturnType<typeof createEvent>[];
      abortSignal?: AbortSignal;
    }): {invocationContext: InvocationContext; callbackContext: Context} {
      const session = createSession({
        id: 'sess-model-1',
        appName: 'model-retry-app',
        userId: options?.userId ?? 'user-1',
        events: options?.events ?? [],
      });
      const invocationContext = new InvocationContext({
        invocationId: options?.invocationId ?? 'inv-model-clean-1',
        agent: new LlmAgent({
          name: 'modelAgent',
          model: 'gemini-flash-latest',
        }),
        session,
        pluginManager: new PluginManager(),
        abortSignal: options?.abortSignal,
      });
      const callbackContext = new Context({invocationContext});
      return {invocationContext, callbackContext};
    }

    afterEach(() => {
      vi.restoreAllMocks();
    });

    const malformedResponse: LlmResponse = {
      errorCode: 'MALFORMED_FUNCTION_CALL',
      finishReason: FinishReason.MALFORMED_FUNCTION_CALL,
    };

    it.each([-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY])(
      'rejects invalid maxRetries value %s with RangeError',
      (invalidRetries) => {
        expect(
          () => new ReflectAndRetryModelPlugin({maxRetries: invalidRetries}),
        ).toThrow(RangeError);
        expect(
          () => new ReflectAndRetryModelPlugin({maxRetries: invalidRetries}),
        ).toThrow('maxRetries must be a non-negative integer.');
      },
    );

    it('drops invocation-scoped counts on afterRunCallback and onRunErrorCallback', async () => {
      const plugin = new ReflectAndRetryModelPlugin({maxRetries: 2});

      const run1 = createRealModelContext({invocationId: 'inv-model-after'});
      await plugin.afterModelCallback({
        callbackContext: run1.callbackContext,
        llmResponse: malformedResponse,
      });
      await plugin.afterRunCallback({
        invocationContext: run1.invocationContext,
      });

      const afterClear = await plugin.afterModelCallback({
        callbackContext: run1.callbackContext,
        llmResponse: malformedResponse,
      });
      expect(
        afterClear?.content?.parts?.[0]?.functionCall?.args?.['retry_count'],
      ).toBe(1);

      const run2 = createRealModelContext({invocationId: 'inv-model-error'});
      await plugin.afterModelCallback({
        callbackContext: run2.callbackContext,
        llmResponse: malformedResponse,
      });
      await plugin.onRunErrorCallback({
        invocationContext: run2.invocationContext,
        error: new Error('run failed'),
      });

      const afterErrorClear = await plugin.afterModelCallback({
        callbackContext: run2.callbackContext,
        llmResponse: malformedResponse,
      });
      expect(
        afterErrorClear?.content?.parts?.[0]?.functionCall?.args?.[
          'retry_count'
        ],
      ).toBe(1);
    });

    it('preserves GLOBAL, custom user, and paused INVOCATION scopes until the resumed run completes', async () => {
      // GLOBAL scope survives afterRunCallback.
      const globalPlugin = new ReflectAndRetryModelPlugin({
        maxRetries: 3,
        trackingScope: TrackingScope.GLOBAL,
      });
      const globalRun = createRealModelContext({
        invocationId: 'inv-model-global',
      });
      await globalPlugin.afterModelCallback({
        callbackContext: globalRun.callbackContext,
        llmResponse: malformedResponse,
      });
      await globalPlugin.afterRunCallback({
        invocationContext: globalRun.invocationContext,
      });
      const secondGlobal = await globalPlugin.afterModelCallback({
        callbackContext: globalRun.callbackContext,
        llmResponse: malformedResponse,
      });
      expect(
        secondGlobal?.content?.parts?.[0]?.functionCall?.args?.['retry_count'],
      ).toBe(2);

      // Custom user scope without invocationId survives afterRunCallback.
      class UserScopedModelPlugin extends ReflectAndRetryModelPlugin {
        protected override getModelScopeKey(callbackContext: Context): string {
          return `user:${callbackContext.invocationContext.userId}`;
        }
      }
      const userPlugin = new UserScopedModelPlugin({maxRetries: 3});
      const userRun = createRealModelContext({
        invocationId: 'inv-model-user-1',
        userId: 'user-1',
      });
      await userPlugin.afterModelCallback({
        callbackContext: userRun.callbackContext,
        llmResponse: malformedResponse,
      });
      await userPlugin.afterRunCallback({
        invocationContext: userRun.invocationContext,
      });
      const secondUser = await userPlugin.afterModelCallback({
        callbackContext: createRealModelContext({
          invocationId: 'inv-model-user-2',
          userId: 'user-1',
        }).callbackContext,
        llmResponse: malformedResponse,
      });
      expect(
        secondUser?.content?.parts?.[0]?.functionCall?.args?.['retry_count'],
      ).toBe(2);

      // Paused invocation with a pending agent LRO response keeps INVOCATION
      // scope on afterRunCallback until a user response answers it.
      const pausedPlugin = new ReflectAndRetryModelPlugin({maxRetries: 3});
      const pausedRun = createRealModelContext({
        invocationId: 'inv-model-paused',
        events: [
          createEvent({
            invocationId: 'inv-model-paused',
            author: 'rootAgent',
            longRunningToolIds: ['lro-1'],
            content: {
              role: 'model',
              parts: [
                {functionCall: {id: 'lro-1', name: 'waitTool', args: {}}},
              ],
            },
          }),
          createEvent({
            invocationId: 'inv-model-paused',
            author: 'rootAgent',
            content: {
              role: 'user',
              parts: [
                {
                  functionResponse: {
                    id: 'lro-1',
                    name: 'waitTool',
                    response: {status: 'pending'},
                  },
                },
              ],
            },
          }),
        ],
      });
      await pausedPlugin.afterModelCallback({
        callbackContext: pausedRun.callbackContext,
        llmResponse: malformedResponse,
      });
      await pausedPlugin.afterRunCallback({
        invocationContext: pausedRun.invocationContext,
      });
      const whilePaused = await pausedPlugin.afterModelCallback({
        callbackContext: pausedRun.callbackContext,
        llmResponse: malformedResponse,
      });
      expect(
        whilePaused?.content?.parts?.[0]?.functionCall?.args?.['retry_count'],
      ).toBe(2);

      pausedRun.invocationContext.session.events.push(
        createEvent({
          invocationId: 'inv-model-paused',
          author: 'user',
          content: {
            role: 'user',
            parts: [
              {
                functionResponse: {
                  id: 'lro-1',
                  name: 'waitTool',
                  response: {approved: true},
                },
              },
            ],
          },
        }),
      );
      await pausedPlugin.afterRunCallback({
        invocationContext: pausedRun.invocationContext,
      });
      const afterClear = await pausedPlugin.afterModelCallback({
        callbackContext: pausedRun.callbackContext,
        llmResponse: malformedResponse,
      });
      expect(
        afterClear?.content?.parts?.[0]?.functionCall?.args?.['retry_count'],
      ).toBe(1);
    });

    it.each([true, false])(
      'retains INVOCATION retry counts across LRO pause and clears after resumed completion (isResumable=%s)',
      async (isResumable) => {
        class ScriptedModelLlm extends BaseLlm {
          private index = 0;
          constructor(private readonly responses: readonly LlmResponse[]) {
            super({model: 'gemini-flash-latest'});
          }
          override async *generateContentAsync(): AsyncGenerator<
            LlmResponse,
            void,
            void
          > {
            yield this.responses[this.index++] ?? {
              content: {role: 'model', parts: [{text: 'done'}]},
            };
          }
          override async connect(): Promise<BaseLlmConnection> {
            throw new Error('Live connection not used in this test.');
          }
        }
        const plugin = new ReflectAndRetryModelPlugin({maxRetries: 1});
        const waitForApproval = new LongRunningFunctionTool({
          name: 'waitForApproval',
          description: 'Pauses.',
          execute: () => undefined,
        });
        let step = 0;
        const runner = new InMemoryRunner({
          app: new App({
            name: 'model-lro-pause-app',
            rootAgent: new LlmAgent({
              name: 'rootAgent',
              model: new ScriptedModelLlm([
                malformedResponse,
                malformedResponse,
              ]),
              tools: [waitForApproval],
              beforeModelCallback: () =>
                ++step === 2
                  ? {
                      content: {
                        role: 'model',
                        parts: [
                          {functionCall: {name: 'waitForApproval', args: {}}},
                        ],
                      },
                    }
                  : undefined,
            }),
            plugins: [plugin],
            resumabilityConfig: isResumable
              ? createResumabilityConfig({isResumable: true})
              : undefined,
          }),
        });
        const session = await runner.sessionService.createSession({
          appName: 'model-lro-pause-app',
          userId: 'user-1',
        });
        const collect = async (s: AsyncGenerator<Event, void, undefined>) => {
          const out: Event[] = [];
          for await (const e of s) out.push(e);
          return out;
        };
        const turn1 = await collect(
          runner.runAsync({
            userId: 'user-1',
            sessionId: session.id,
            newMessage: {role: 'user', parts: [{text: 'go'}]},
          }),
        );
        const invId = turn1[0]?.invocationId ?? '';
        const waitFc = turn1
          .flatMap(getFunctionCalls)
          .find((fc) => fc.name === 'waitForApproval');
        const turn2 = await collect(
          runner.runAsync({
            userId: 'user-1',
            sessionId: session.id,
            newMessage: {
              role: 'user',
              parts: [
                {
                  functionResponse: {
                    id: waitFc?.id,
                    name: 'waitForApproval',
                    response: {approved: true},
                  },
                },
              ],
            },
          }),
        );
        expect(turn2[0]?.invocationId).toBe(invId);
        expect(turn2.find((e) => e.errorCode !== undefined)?.errorCode).toBe(
          'UNKNOWN_ERROR',
        );

        const probe = await plugin.afterModelCallback({
          callbackContext: createRealModelContext({invocationId: invId})
            .callbackContext,
          llmResponse: malformedResponse,
        });
        expect(
          probe?.content?.parts?.[0]?.functionCall?.args?.['retry_count'],
        ).toBe(1);
      },
    );

    it('linearizes afterRunCallback cleanup behind a queued increment on the same invocation scope', async () => {
      const plugin = new ReflectAndRetryModelPlugin({maxRetries: 3});
      const run = createRealModelContext({
        invocationId: 'inv-model-queued-cleanup',
      });

      const modelErrorPromise = plugin.afterModelCallback({
        callbackContext: run.callbackContext,
        llmResponse: malformedResponse,
      });
      const cleanupPromise = plugin.afterRunCallback({
        invocationContext: run.invocationContext,
      });
      await Promise.all([modelErrorPromise, cleanupPromise]);

      const nextFailure = await plugin.afterModelCallback({
        callbackContext: run.callbackContext,
        llmResponse: malformedResponse,
      });
      expect(
        nextFailure?.content?.parts?.[0]?.functionCall?.args?.['retry_count'],
      ).toBe(1);
    });

    it('logs and swallows subclass getModelScopeKey errors during run cleanup', async () => {
      const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => {});

      class StrictModelScopePlugin extends ReflectAndRetryModelPlugin {
        protected override getModelScopeKey(): string {
          throw new TypeError('missing model context field');
        }
      }

      const plugin = new StrictModelScopePlugin();
      const run = createRealModelContext({
        invocationId: 'inv-model-cleanup-error',
      });

      await expect(
        plugin.afterRunCallback({invocationContext: run.invocationContext}),
      ).resolves.toBeUndefined();
      expect(warnSpy).toHaveBeenCalledWith(
        expect.stringContaining('missing model context field'),
      );

      warnSpy.mockClear();
      await expect(
        plugin.onRunErrorCallback({
          invocationContext: run.invocationContext,
          error: new Error('run failed'),
        }),
      ).resolves.toBeUndefined();
      expect(warnSpy).toHaveBeenCalledWith(
        expect.stringContaining('missing model context field'),
      );
    });
  });
});
