/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  ActiveStreamingTool,
  AgentTool,
  AsyncQueue,
  AUTH_PREPROCESSOR,
  BaseAgent,
  BaseLlm,
  BaseLlmConnection,
  BaseLlmRequestProcessor,
  BaseLlmResponseProcessor,
  BasePlugin,
  BaseTool,
  BaseToolset,
  BuiltInPlanner,
  CONTENT_REQUEST_PROCESSOR,
  Context,
  CONTEXT_CACHE_REQUEST_PROCESSOR,
  ContextCompactorRequestProcessor,
  createCacheMetadata,
  createContextCacheConfig,
  createEvent,
  createResumabilityConfig,
  createRunConfig,
  createSession,
  DiscoveryEngineSearchTool,
  Event,
  FunctionTool,
  Gemini,
  getFunctionCalls,
  getFunctionResponses,
  GOOGLE_SEARCH,
  GoogleSearchTool,
  InMemoryRunner,
  InMemorySessionService,
  InputValidationError,
  INTERACTIONS_REQUEST_PROCESSOR,
  InvocationContext,
  isDiscoveryEngineSearchTool,
  isFinalResponse,
  isGoogleSearchAgentTool,
  isGoogleSearchTool,
  isVertexAiSearchTool,
  LiveRequestQueue,
  LlmAgent,
  LLMRegistry,
  LlmRequest,
  LlmResponse,
  LongRunningFunctionTool,
  node,
  NodeTool,
  ParallelAgent,
  PlanReActPlanner,
  PluginManager,
  ReadonlyContext,
  ReflectAndRetryModelPlugin,
  REQUEST_CONFIRMATION_FUNCTION_CALL_NAME,
  RunAsyncToolRequest,
  Runner,
  SequentialAgent,
  Session,
  SingleAfterModelCallback,
  SingleAfterToolCallback,
  SingleBeforeModelCallback,
  SingleBeforeToolCallback,
  SkillToolset,
  StreamingMode,
  ToolProcessLlmRequest,
  validateGenerateContentConfig,
  VertexAiSearchTool,
  type LiveRequest,
  type OnModelErrorCallback,
  type OnToolErrorCallback,
  type SingleOnModelErrorCallback,
  type SingleOnToolErrorCallback,
} from '@google/adk';
import {
  Behavior,
  Content,
  ContentUnion,
  FinishReason,
  FunctionResponseScheduling,
  Modality,
  Part,
  Schema,
  Type,
  type GroundingMetadata,
  type ProactivityConfig,
} from '@google/genai';
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  onTestFinished,
  vi,
} from 'vitest';
import {z as z3} from 'zod/v3';
import {z as z4} from 'zod/v4';
import {AGENT_TRANSFER_LLM_REQUEST_PROCESSOR} from '../../src/agents/processors/agent_transfer_llm_request_processor.js';
import {BASIC_LLM_REQUEST_PROCESSOR} from '../../src/agents/processors/basic_llm_request_processor.js';
import {
  CODE_EXECUTION_REQUEST_PROCESSOR,
  responseProcessor as CODE_EXECUTION_RESPONSE_PROCESSOR,
} from '../../src/agents/processors/code_execution_request_processor.js';
import {IDENTITY_LLM_REQUEST_PROCESSOR} from '../../src/agents/processors/identity_llm_request_processor.js';
import {
  INSTRUCTIONS_LLM_REQUEST_PROCESSOR,
  SET_MODEL_RESPONSE_INSTRUCTION,
} from '../../src/agents/processors/instructions_llm_request_processor.js';
import {
  NL_PLANNING_REQUEST_PROCESSOR,
  NL_PLANNING_RESPONSE_PROCESSOR,
} from '../../src/agents/processors/nl_planning_processor.js';
import {REQUEST_CONFIRMATION_LLM_REQUEST_PROCESSOR} from '../../src/agents/processors/request_confirmation_llm_request_processor.js';
import {REQUEST_INPUT_LLM_REQUEST_PROCESSOR} from '../../src/agents/processors/request_input_llm_request_processor.js';
import {TOOL_FILTER_REQUEST_PROCESSOR} from '../../src/agents/processors/tool_filter_request_processor.js';
import {systemInstructionIncludes} from '../../src/models/llm_request.js';
import {
  internalStateKey,
  tempInternalStateKey,
} from '../../src/sessions/internal_state.js';
import {
  getRegisteredGoogleSearchAgentToolFactory,
  registerGoogleSearchAgentToolFactory,
} from '../../src/tools/google_search_tool.js';
import {
  SET_MODEL_RESPONSE_TOOL_NAME,
  SetModelResponseTool,
} from '../../src/tools/set_model_response_tool.js';
import {
  getRegisteredDiscoveryEngineSearchTool,
  registerDiscoveryEngineSearchTool,
  type DiscoveryEngineSearchToolConstructor,
} from '../../src/tools/vertex_ai_search_tool.js';
import {
  INSTRUCTION_BEGIN,
  INSTRUCTION_END,
} from '../../src/utils/fencing_utils.js';
import {LiveResponseAggregator} from '../../src/utils/live_connection_utils.js';
import {logger} from '../../src/utils/logger.js';
import {liveServerMessage} from '../utils/live_server_message_test_utils.js';

class MockLlmConnection implements BaseLlmConnection {
  sendHistory(_history: Content[]): Promise<void> {
    return Promise.resolve();
  }
  sendContent(_content: Content): Promise<void> {
    return Promise.resolve();
  }
  sendRealtime(_blob: {data: string; mimeType: string}): Promise<void> {
    return Promise.resolve();
  }
  async *receive(): AsyncGenerator<LlmResponse, void, void> {
    // No-op for mock.
  }
  async close(): Promise<void> {
    return Promise.resolve();
  }
}

class MockLlm extends BaseLlm {
  response: LlmResponse | null;
  error: Error | null;

  constructor(response: LlmResponse | null, error: Error | null = null) {
    super({model: 'mock-llm'});
    this.response = response;
    this.error = error;
  }

  async *generateContentAsync(
    _request: LlmRequest,
  ): AsyncGenerator<LlmResponse, void, void> {
    if (this.error) {
      throw this.error;
    }
    if (this.response) {
      yield this.response;
    }
  }

  async connect(_llmRequest: LlmRequest): Promise<BaseLlmConnection> {
    return new MockLlmConnection();
  }
}

class StreamingMockLlm extends BaseLlm {
  responseChunks: LlmResponse[];

  constructor(chunks: LlmResponse[]) {
    super({model: 'streaming-mock-llm'});
    this.responseChunks = chunks;
  }

  async *generateContentAsync(
    _request: LlmRequest,
    _stream?: boolean,
    abortSignal?: AbortSignal,
  ): AsyncGenerator<LlmResponse, void, void> {
    for (const chunk of this.responseChunks) {
      if (abortSignal?.aborted) {
        return;
      }
      yield chunk;
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
  }

  async connect(_llmRequest: LlmRequest): Promise<BaseLlmConnection> {
    return new MockLlmConnection();
  }
}

/**
 * Yields the chunks of `turns[n]` on the n-th call, records each request, and
 * counts how many turns the agent asked for.
 */
class CountingMockLlm extends BaseLlm {
  callCount = 0;
  readonly capturedRequests: LlmRequest[] = [];

  constructor(private readonly turns: LlmResponse[][]) {
    super({model: 'counting-mock-llm'});
  }

  async *generateContentAsync(
    request: LlmRequest,
  ): AsyncGenerator<LlmResponse, void, void> {
    this.capturedRequests.push(request);
    yield* this.turns[this.callCount++] ?? [];
  }

  async connect(_llmRequest: LlmRequest): Promise<BaseLlmConnection> {
    return new MockLlmConnection();
  }
}

function functionCallTurn(
  name: string,
  args: Record<string, unknown>,
): LlmResponse[] {
  return [{content: {role: 'model', parts: [{functionCall: {name, args}}]}}];
}

class MockPlugin extends BasePlugin {
  beforeModelResponse?: LlmResponse;
  afterModelResponse?: LlmResponse;
  onModelErrorResponse?: LlmResponse;

  override async beforeModelCallback(_params: {
    callbackContext: Context;
    llmRequest: LlmRequest;
  }): Promise<LlmResponse | undefined> {
    return this.beforeModelResponse;
  }

  override async afterModelCallback(_params: {
    callbackContext: Context;
    llmResponse: LlmResponse;
  }): Promise<LlmResponse | undefined> {
    return this.afterModelResponse;
  }

  override async onModelErrorCallback(_params: {
    callbackContext: Context;
    llmRequest: LlmRequest;
    error: Error;
  }): Promise<LlmResponse | undefined> {
    return this.onModelErrorResponse;
  }
}

class MockRequestProcessor extends BaseLlmRequestProcessor {
  async *runAsync(
    _invocationContext: InvocationContext,
    _llmRequest: LlmRequest,
  ): AsyncGenerator<Event, void, void> {
    yield createEvent({id: 'evt_processor_1', author: 'processor'});
    yield createEvent({id: 'evt_processor_2', author: 'processor'});
  }
}

class MockTool extends BaseTool {
  constructor(
    name: string,
    private controller?: AbortController,
  ) {
    super({name, description: 'mock tool'});
  }
  async runAsync(_request: RunAsyncToolRequest): Promise<unknown> {
    return Promise.resolve({});
  }
  override async processLlmRequest(
    _params: ToolProcessLlmRequest,
  ): Promise<void> {
    if (this.controller) {
      this.controller.abort();
    }
  }
}

class MockToolWithRun extends BaseTool {
  constructor(
    name: string,
    private controller?: AbortController,
  ) {
    super({name, description: 'mock tool with run'});
  }
  async runAsync(_request: RunAsyncToolRequest): Promise<unknown> {
    if (this.controller) {
      this.controller.abort();
    }
    return Promise.resolve({result: 'success'});
  }
  override async processLlmRequest(
    params: ToolProcessLlmRequest,
  ): Promise<void> {
    params.llmRequest.toolsDict[this.name] = this;
  }
}

class MockResponseProcessor extends BaseLlmResponseProcessor {
  async *runAsync(
    _invocationContext: InvocationContext,
    _llmResponse: LlmResponse,
  ): AsyncGenerator<Event, void, void> {
    yield createEvent({id: 'evt_response_processor_1', author: 'processor'});
    yield createEvent({id: 'evt_response_processor_2', author: 'processor'});
  }
}

/**
 * A test subclass of LlmAgent to expose protected methods for testing.
 */
class TestLlmAgent extends LlmAgent {
  /** Publicly expose callLlmAsync for testing. */
  async *testCallLlmAsync(
    invocationContext: InvocationContext,
    llmRequest: LlmRequest,
    modelResponseEvent: Event,
  ): AsyncGenerator<LlmResponse, void, void> {
    yield* this.callLlmAsync(invocationContext, llmRequest, modelResponseEvent);
  }

  /** Publicly expose runAndHandleError for testing. */
  async *testRunAndHandleError<T extends LlmResponse | Event>(
    responseGenerator: AsyncGenerator<T, void, void>,
    invocationContext: InvocationContext,
    llmRequest: LlmRequest,
    modelResponseEvent: Event,
  ): AsyncGenerator<T, void, void> {
    yield* this.runAndHandleError(
      responseGenerator,
      invocationContext,
      llmRequest,
      modelResponseEvent,
    );
  }
}

describe('LlmAgent.callLlm', () => {
  let agent: TestLlmAgent;
  let invocationContext: InvocationContext;
  let llmRequest: LlmRequest;
  let modelResponseEvent: Event;
  let pluginManager: PluginManager;
  let mockPlugin: MockPlugin;

  const originalLlmResponse: LlmResponse = {
    content: {parts: [{text: 'original'}]},
  };
  const beforePluginResponse: LlmResponse = {
    content: {parts: [{text: 'before plugin'}]},
  };
  const beforeCallbackResponse: LlmResponse = {
    content: {parts: [{text: 'before callback'}]},
  };
  const afterPluginResponse: LlmResponse = {
    content: {parts: [{text: 'after plugin'}]},
  };
  const afterCallbackResponse: LlmResponse = {
    content: {parts: [{text: 'after callback'}]},
  };
  const onModelErrorPluginResponse: LlmResponse = {
    content: {parts: [{text: 'on model error plugin'}]},
  };
  const modelError = new Error(
    JSON.stringify({
      error: {
        message: 'LLM error',
        code: 500,
      },
    }),
  );

  beforeEach(() => {
    mockPlugin = new MockPlugin('mock_plugin');
    pluginManager = new PluginManager();
    agent = new TestLlmAgent({name: 'test_agent'});
    invocationContext = new InvocationContext({
      invocationId: 'inv_123',
      session: {} as Session,
      agent: agent,
      pluginManager,
    });
    llmRequest = {contents: [], liveConnectConfig: {}, toolsDict: {}};
    modelResponseEvent = createEvent({
      id: 'evt_123',
      invocationId: 'inv_123',
      author: 'test_agent',
    });
  });

  async function callLlmUnderTest(): Promise<LlmResponse[]> {
    const responses: LlmResponse[] = [];
    for await (const response of agent.testCallLlmAsync(
      invocationContext,
      llmRequest,
      modelResponseEvent,
    )) {
      responses.push(response);
    }
    return responses;
  }

  it('short circuits when before model plugin callback returns a response', async () => {
    pluginManager.registerPlugin(mockPlugin);
    mockPlugin.beforeModelResponse = beforePluginResponse;
    const result = await callLlmUnderTest();
    expect(result).toEqual([beforePluginResponse]);
  });

  it('uses canonical before model callback when plugin returns undefined', async () => {
    agent.beforeModelCallback = async () => beforeCallbackResponse;
    const result = await callLlmUnderTest();
    expect(result).toEqual([beforeCallbackResponse]);
  });

  it('uses plugin after model callback to override response', async () => {
    pluginManager.registerPlugin(mockPlugin);
    agent.model = new MockLlm(originalLlmResponse);
    mockPlugin.afterModelResponse = afterPluginResponse;
    const result = await callLlmUnderTest();
    expect(result).toEqual([afterPluginResponse]);
  });

  it('uses canonical after model callback when plugin returns undefined', async () => {
    agent.afterModelCallback = async () => afterCallbackResponse;
    agent.model = new MockLlm(originalLlmResponse);
    const result = await callLlmUnderTest();
    expect(result).toEqual([afterCallbackResponse]);
  });

  it('uses plugin on model error callback to handle LLM error', async () => {
    pluginManager.registerPlugin(mockPlugin);
    agent.model = new MockLlm(null, modelError);
    mockPlugin.onModelErrorResponse = onModelErrorPluginResponse;
    const result = await callLlmUnderTest();
    expect(result).toEqual([onModelErrorPluginResponse]);
  });

  it('propagates LLM error message when no plugin callback is present', async () => {
    agent.model = new MockLlm(null, modelError);
    const result = await callLlmUnderTest();
    expect(result).toEqual([{errorCode: '500', errorMessage: 'LLM error'}]);
  });

  it('falls back to canonical beforeModelCallback when registered plugin returns undefined', async () => {
    pluginManager.registerPlugin(mockPlugin);
    mockPlugin.beforeModelResponse = undefined;
    agent.model = new MockLlm(originalLlmResponse);
    agent.beforeModelCallback = async () => beforeCallbackResponse;

    const result = await callLlmUnderTest();

    expect(result).toEqual([beforeCallbackResponse]);
  });

  it('falls back to model call when registered plugin and canonical beforeModelCallback return undefined', async () => {
    pluginManager.registerPlugin(mockPlugin);
    mockPlugin.beforeModelResponse = undefined;
    agent.model = new MockLlm(originalLlmResponse);
    agent.beforeModelCallback = async () => undefined;

    const result = await callLlmUnderTest();

    expect(result).toEqual([originalLlmResponse]);
  });

  it('falls back to canonical afterModelCallback when registered plugin returns undefined', async () => {
    pluginManager.registerPlugin(mockPlugin);
    mockPlugin.afterModelResponse = undefined;
    agent.model = new MockLlm(originalLlmResponse);
    agent.afterModelCallback = async () => afterCallbackResponse;

    const result = await callLlmUnderTest();

    expect(result).toEqual([afterCallbackResponse]);
  });

  it('skips canonical afterModelCallback when abortSignal aborts during plugin afterModelCallback', async () => {
    const abortController = new AbortController();
    const abortingPlugin = new (class extends BasePlugin {
      override async afterModelCallback(): Promise<LlmResponse | undefined> {
        abortController.abort();
        return undefined;
      }
    })('abortingPlugin');
    const canonicalAfterSpy = vi.fn<SingleAfterModelCallback>(
      () => afterCallbackResponse,
    );
    pluginManager.registerPlugin(abortingPlugin);
    agent.model = new MockLlm(originalLlmResponse);
    agent.afterModelCallback = canonicalAfterSpy;
    invocationContext = new InvocationContext({
      invocationId: 'inv-abort-after',
      session: {} as Session,
      agent,
      pluginManager,
      abortSignal: abortController.signal,
    });

    const result = await callLlmUnderTest();

    expect(result).toEqual([]);
    expect(canonicalAfterSpy).not.toHaveBeenCalled();
  });

  it('orders plugin before canonical onModelErrorCallback, gates afterModelCallback, respects abortSignal, and rethrows callback errors', async () => {
    const agentRecovery: LlmResponse = {content: {parts: [{text: 'agent'}]}};
    const afterOverride: LlmResponse = {content: {parts: [{text: 'after'}]}};
    const canonicalErrSpy = vi.fn<SingleOnModelErrorCallback>(
      () => agentRecovery,
    );
    const afterSpy = vi.fn<SingleAfterModelCallback>(() => afterOverride);
    pluginManager.registerPlugin(mockPlugin);
    mockPlugin.onModelErrorResponse = onModelErrorPluginResponse;
    agent.model = new MockLlm(null, modelError);
    agent.onModelErrorCallback = canonicalErrSpy;
    agent.afterModelCallback = afterSpy;
    expect(await callLlmUnderTest()).toEqual([afterOverride]);
    expect(canonicalErrSpy).not.toHaveBeenCalled();

    mockPlugin.onModelErrorResponse = undefined;
    expect(await callLlmUnderTest()).toEqual([afterOverride]);
    expect(canonicalErrSpy).toHaveBeenCalledTimes(1);
    expect(afterSpy).toHaveBeenLastCalledWith(
      expect.objectContaining({response: agentRecovery}),
    );

    agent.onModelErrorCallback = undefined;
    afterSpy.mockClear();
    expect(await callLlmUnderTest()).toEqual([
      {errorCode: '500', errorMessage: 'LLM error'},
    ]);
    expect(afterSpy).not.toHaveBeenCalled();

    const ctrl = new AbortController();
    const abortPlugin = new (class extends BasePlugin {
      override async onModelErrorCallback() {
        ctrl.abort();
        return undefined;
      }
    })('abortOnModelErrorPlugin');
    canonicalErrSpy.mockClear();
    agent.onModelErrorCallback = canonicalErrSpy;
    invocationContext = invocationContext.clone({
      pluginManager: new PluginManager([abortPlugin]),
      abortSignal: ctrl.signal,
    });
    expect(await callLlmUnderTest()).toEqual([]);
    expect(canonicalErrSpy).not.toHaveBeenCalled();

    const cbFailure = new Error('callback exploded');
    agent.onModelErrorCallback = () => {
      throw cbFailure;
    };
    invocationContext = invocationContext.clone({
      pluginManager: new PluginManager(),
      abortSignal: undefined,
    });
    await expect(callLlmUnderTest()).rejects.toBe(cbFailure);
  });
});

describe('LlmAgent Schema Initialization', () => {
  it('should initialize inputSchema from Schema object', () => {
    const inputSchema: Schema = {
      type: Type.OBJECT,
      properties: {foo: {type: Type.STRING}},
    };
    const agent = new LlmAgent({name: 'test', inputSchema});
    expect(agent.inputSchema).toEqual(inputSchema);
  });

  it('should initialize inputSchema from Zod v4 object', () => {
    const zodSchema = z4.object({foo: z4.string()});
    const agent = new LlmAgent({
      name: 'test',
      inputSchema: zodSchema,
    });
    expect(agent.inputSchema).toBeDefined();
    expect((agent.inputSchema as Schema).type).toBe('OBJECT');
    expect((agent.inputSchema as Schema).properties?.foo?.type).toBe('STRING');
  });

  it('should initialize inputSchema from Zod v3 object', () => {
    const zodSchema = z3.object({
      foo: z3.string(),
    });
    const agent = new LlmAgent({
      name: 'test',
      inputSchema: zodSchema,
    });
    expect(agent.inputSchema).toBeDefined();
    expect((agent.inputSchema as Schema).type).toBe('OBJECT');
    expect((agent.inputSchema as Schema).properties?.foo?.type).toBe('STRING');
  });

  it('should initialize outputSchema from Schema object', () => {
    const outputSchema: Schema = {
      type: Type.OBJECT,
      properties: {bar: {type: Type.NUMBER}},
    };
    const agent = new LlmAgent({name: 'test', outputSchema});
    expect(agent.outputSchema).toEqual(outputSchema);
  });

  it('should initialize outputSchema from Zod z4 object', () => {
    const zodSchema = z4.object({bar: z4.number()});
    const agent = new LlmAgent({
      name: 'test',
      outputSchema: zodSchema,
    });
    expect(agent.outputSchema).toBeDefined();
    expect((agent.outputSchema as Schema).type).toBe('OBJECT');
    expect((agent.outputSchema as Schema).properties?.bar?.type).toBe('NUMBER');
  });

  it('validates output against a genai outputSchema', () => {
    const agent = new LlmAgent({
      name: 'test',
      outputSchema: {
        type: Type.OBJECT,
        properties: {bar: {type: Type.NUMBER}},
        required: ['bar'],
      },
    });
    expect(agent.validateOutput({bar: 1})).toEqual({bar: 1});
    expect(() => agent.validateOutput({bar: 'no'})).toThrow();
  });

  it('validates output against a Zod outputSchema, keeping its refinements', () => {
    const agent = new LlmAgent({
      name: 'test',
      outputSchema: z4.object({bar: z4.number().refine((n) => n > 10)}),
    });
    expect(agent.validateOutput({bar: 11})).toEqual({bar: 11});
    // The refinement survives only because the original Zod schema is kept;
    // it has no representation in the converted genai Schema.
    expect(() => agent.validateOutput({bar: 1})).toThrow();
  });

  it('keeps the supplied schema alongside the converted genai form', () => {
    const zodSchema = z4.object({bar: z4.number()});
    const agent = new LlmAgent({name: 'test', outputSchema: zodSchema});
    expect(agent.outputSchemaSource).toBe(zodSchema);
    expect((agent.outputSchema as Schema).type).toBe('OBJECT');
  });

  it('should initialize outputSchema from Zod v3 object', () => {
    const zodSchema = z3.object({
      bar: z3.number(),
    });
    const agent = new LlmAgent({
      name: 'test',
      outputSchema: zodSchema,
    });
    expect(agent.outputSchema).toBeDefined();
    expect((agent.outputSchema as Schema).type).toBe('OBJECT');
    expect((agent.outputSchema as Schema).properties?.bar?.type).toBe('NUMBER');
  });

  it.each([
    {
      label: 'by default',
      disallowTransferToParent: undefined,
      disallowTransferToPeers: undefined,
      subAgents: undefined,
    },
    {
      label: 'when explicitly set to false',
      disallowTransferToParent: false,
      disallowTransferToPeers: false,
      subAgents: undefined,
    },
    {
      label: 'when subAgents are present',
      disallowTransferToParent: undefined,
      disallowTransferToPeers: undefined,
      subAgents: [new LlmAgent({name: 'childAgent'})],
    },
  ])(
    'preserves transfer flags as false and logs no warning with outputSchema $label',
    ({disallowTransferToParent, disallowTransferToPeers, subAgents}) => {
      const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => {});
      try {
        const agent = new LlmAgent({
          name: 'schemaAgent',
          outputSchema: {type: Type.OBJECT},
          disallowTransferToParent,
          disallowTransferToPeers,
          subAgents,
        });
        expect(agent.disallowTransferToParent).toBe(false);
        expect(agent.disallowTransferToPeers).toBe(false);
        expect(warnSpy).not.toHaveBeenCalled();
      } finally {
        warnSpy.mockRestore();
      }
    },
  );

  it('respects explicit disallowTransferToParent and disallowTransferToPeers when outputSchema is present', () => {
    const agent = new LlmAgent({
      name: 'restrictedSchemaAgent',
      outputSchema: {type: Type.OBJECT},
      disallowTransferToParent: true,
      disallowTransferToPeers: true,
    });
    expect(agent.disallowTransferToParent).toBe(true);
    expect(agent.disallowTransferToPeers).toBe(true);
  });
});

describe('LlmAgent Output Processing', () => {
  let agent: LlmAgent;
  let invocationContext: InvocationContext;
  let validationSchema: Schema;

  beforeEach(() => {
    validationSchema = {
      type: Type.OBJECT,
      properties: {
        answer: {type: Type.STRING},
      },
    };
    agent = new LlmAgent({
      name: 'test_agent',
      outputSchema: validationSchema,
      outputKey: 'result',
    });
    const mockState = {
      hasDelta: () => false,
      get: () => undefined,
      set: () => {},
    };
    invocationContext = new InvocationContext({
      invocationId: 'inv_123',
      session: {
        id: 'sess_123',
        state: mockState,
        events: [],
      } as unknown as Session,
      agent: agent,
      pluginManager: new PluginManager(),
    });
  });

  it('should save parsed JSON output to state based on outputKey', async () => {
    const jsonOutput = JSON.stringify({answer: '42'});
    const response: LlmResponse = {
      content: {parts: [{text: jsonOutput}]},
    };
    agent.model = new MockLlm(response);

    const generator = agent.runAsync(invocationContext);
    const events: Event[] = [];
    for await (const event of generator) {
      events.push(event);
    }

    const lastEvent = events[events.length - 1];
    expect(lastEvent).toBeDefined();
    expect(lastEvent.content?.parts?.[0].text).toEqual(jsonOutput);
    expect(lastEvent.actions?.stateDelta).toBeDefined();
    expect(lastEvent.actions?.stateDelta?.['result']).toEqual({answer: '42'});
  });

  it('should not save output if invalid JSON', async () => {
    const invalidJson = '{answer: 42'; // Missing closing brace
    const response: LlmResponse = {
      content: {parts: [{text: invalidJson}]},
    };
    agent.model = new MockLlm(response);

    const generator = agent.runAsync(invocationContext);
    const events: Event[] = [];
    for await (const event of generator) {
      events.push(event);
    }

    const lastEvent = events[events.length - 1];
    expect(lastEvent.actions?.stateDelta?.['result']).toEqual(invalidJson);
  });

  it('keeps the parsed object in state when it violates the output schema', async () => {
    // Well-formed JSON, but `answer` is declared STRING. The violation is
    // logged rather than thrown, and state keeps the object the model
    // returned — a consumer of `outputKey` reads the same type either way.
    const response: LlmResponse = {
      content: {parts: [{text: JSON.stringify({answer: 42})}]},
    };
    agent.model = new MockLlm(response);

    const events: Event[] = [];
    for await (const event of agent.runAsync(invocationContext)) {
      events.push(event);
    }

    const lastEvent = events[events.length - 1];
    expect(lastEvent.actions?.stateDelta?.['result']).toEqual({answer: 42});
  });

  it('saves plain text output to stateDelta when outputKey is set without outputSchema', async () => {
    const plainAgent = new LlmAgent({
      name: 'test_agent',
      outputKey: 'result',
      model: new MockLlm({
        content: {role: 'model', parts: [{text: 'Test response'}]},
      }),
    });
    const ctx = new InvocationContext({
      invocationId: 'inv_plain',
      session: createSession({id: 'sess_plain', appName: 'test_app'}),
      agent: plainAgent,
      pluginManager: new PluginManager(),
    });

    const events: Event[] = [];
    for await (const event of plainAgent.runAsync(ctx)) {
      events.push(event);
    }

    expect(events).toHaveLength(1);
    expect(events[0].actions.stateDelta['result']).toBe('Test response');
  });

  it('defines __proto__ outputKey as an own property in stateDelta without mutating prototype', async () => {
    const protoAgent = new LlmAgent({
      name: 'protoAgent',
      outputKey: '__proto__',
      outputSchema: {
        type: Type.OBJECT,
        properties: {polluted: {type: Type.BOOLEAN}},
      },
      model: new MockLlm({
        content: {
          role: 'model',
          parts: [{text: JSON.stringify({polluted: true})}],
        },
      }),
    });
    const ctx = new InvocationContext({
      invocationId: 'inv-proto-json',
      session: createSession({id: 'sess-proto-json', appName: 'test-app'}),
      agent: protoAgent,
      pluginManager: new PluginManager(),
    });

    const events: Event[] = [];
    for await (const event of protoAgent.runAsync(ctx)) {
      events.push(event);
    }

    expect(events).toHaveLength(1);
    const stateDelta = events[0].actions.stateDelta;
    expect(Object.getPrototypeOf(stateDelta)).toBe(Object.prototype);
    expect('polluted' in stateDelta).toBe(false);
    expect(Object.hasOwn(stateDelta, '__proto__')).toBe(true);
    expect(stateDelta['__proto__']).toEqual({polluted: true});
    expect('polluted' in Object.prototype).toBe(false);
  });

  it('defines __proto__ outputKey as an own property in stateDelta when output JSON is malformed', async () => {
    const errorSpy = vi.spyOn(logger, 'error').mockImplementation(() => {});
    onTestFinished(() => errorSpy.mockRestore());

    const malformedJson = '{polluted: true';
    const protoAgent = new LlmAgent({
      name: 'protoMalformedAgent',
      outputKey: '__proto__',
      outputSchema: {
        type: Type.OBJECT,
        properties: {polluted: {type: Type.BOOLEAN}},
      },
      model: new MockLlm({
        content: {role: 'model', parts: [{text: malformedJson}]},
      }),
    });
    const ctx = new InvocationContext({
      invocationId: 'inv-proto-malformed',
      session: createSession({
        id: 'sess-proto-malformed',
        appName: 'test-app',
      }),
      agent: protoAgent,
      pluginManager: new PluginManager(),
    });

    const events: Event[] = [];
    for await (const event of protoAgent.runAsync(ctx)) {
      events.push(event);
    }

    expect(errorSpy).toHaveBeenCalledOnce();
    expect(events).toHaveLength(1);
    const stateDelta = events[0].actions.stateDelta;
    expect(Object.getPrototypeOf(stateDelta)).toBe(Object.prototype);
    expect(Object.hasOwn(stateDelta, '__proto__')).toBe(true);
    expect(stateDelta['__proto__']).toBe(malformedJson);
  });

  it('does not save output when outputKey is not set', async () => {
    const debugSpy = vi.spyOn(logger, 'debug').mockImplementation(() => {});
    onTestFinished(() => debugSpy.mockRestore());

    const noKeyAgent = new LlmAgent({
      name: 'test_agent',
      model: new MockLlm({
        content: {role: 'model', parts: [{text: 'Test response'}]},
      }),
    });
    const ctx = new InvocationContext({
      invocationId: 'inv_no_key',
      session: createSession({id: 'sess_no_key', appName: 'test_app'}),
      agent: noKeyAgent,
      pluginManager: new PluginManager(),
    });

    const events: Event[] = [];
    for await (const event of noKeyAgent.runAsync(ctx)) {
      events.push(event);
    }

    expect(events).toHaveLength(1);
    expect(Object.keys(events[0].actions.stateDelta)).toHaveLength(0);
    expect(debugSpy).toHaveBeenCalledWith(
      'Skipping output save for agent test_agent: outputKey is not set',
    );
  });

  it('does not save output for partial streaming events', async () => {
    const debugSpy = vi.spyOn(logger, 'debug').mockImplementation(() => {});
    onTestFinished(() => debugSpy.mockRestore());

    const streamAgent = new LlmAgent({
      name: 'test_agent',
      outputKey: 'result',
      model: new StreamingMockLlm([
        {
          content: {role: 'model', parts: [{text: 'Partial response'}]},
          partial: true,
        },
        {
          content: {role: 'model', parts: [{text: 'Final response'}]},
          partial: false,
        },
      ]),
    });
    const ctx = new InvocationContext({
      invocationId: 'inv_partial',
      session: createSession({id: 'sess_partial', appName: 'test_app'}),
      agent: streamAgent,
      runConfig: createRunConfig({streamingMode: StreamingMode.SSE}),
      pluginManager: new PluginManager(),
    });

    const generator = streamAgent.runAsync(ctx);
    const firstStep = await generator.next();
    const partialEvent = firstStep.done ? undefined : firstStep.value;
    expect(partialEvent?.partial).toBe(true);
    expect(partialEvent?.actions.stateDelta).toEqual({});
    expect(debugSpy).toHaveBeenCalledWith(
      'Skipping output save for agent test_agent: event is not a final response',
    );

    const secondStep = await generator.next();
    const finalEvent = secondStep.done ? undefined : secondStep.value;
    expect(finalEvent?.partial).toBe(false);
    expect(finalEvent?.actions.stateDelta['result']).toBe('Final response');
  });

  it('does not save output when final event has no content', async () => {
    const noContentAgent = new LlmAgent({
      name: 'test_agent',
      outputKey: 'result',
      model: new MockLlm({
        usageMetadata: {promptTokenCount: 5, totalTokenCount: 5},
      }),
    });
    const ctx = new InvocationContext({
      invocationId: 'inv_no_content',
      session: createSession({id: 'sess_no_content', appName: 'test_app'}),
      agent: noContentAgent,
      pluginManager: new PluginManager(),
    });

    const events: Event[] = [];
    for await (const event of noContentAgent.runAsync(ctx)) {
      events.push(event);
    }

    expect(events).toHaveLength(1);
    expect(events[0].content).toBeUndefined();
    expect(Object.keys(events[0].actions.stateDelta)).toHaveLength(0);
  });

  it('concatenates multiple text parts when saving output to stateDelta', async () => {
    const multiPartAgent = new LlmAgent({
      name: 'test_agent',
      outputKey: 'result',
      model: new MockLlm({
        content: {
          role: 'model',
          parts: [{text: 'Hello '}, {text: 'world'}, {text: '!'}],
        },
      }),
    });
    const ctx = new InvocationContext({
      invocationId: 'inv_multipart',
      session: createSession({id: 'sess_multipart', appName: 'test_app'}),
      agent: multiPartAgent,
      pluginManager: new PluginManager(),
    });

    const events: Event[] = [];
    for await (const event of multiPartAgent.runAsync(ctx)) {
      events.push(event);
    }

    expect(events).toHaveLength(1);
    expect(events[0].actions.stateDelta['result']).toBe('Hello world!');
  });

  it('skips output save and logs debug message when an agent transfers to a sub-agent', async () => {
    const debugSpy = vi.spyOn(logger, 'debug').mockImplementation(() => {});
    onTestFinished(() => debugSpy.mockRestore());

    const billingAgent = new LlmAgent({
      name: 'billing_agent',
      model: new MockLlm({
        content: {role: 'model', parts: [{text: 'Your bill is $100'}]},
      }),
    });
    const supportAgent = new LlmAgent({
      name: 'support_agent',
      outputKey: 'support_result',
      subAgents: [billingAgent],
      model: new MockLlm({
        content: {
          role: 'model',
          parts: [
            {
              functionCall: {
                id: 'call_transfer',
                name: 'transfer_to_agent',
                args: {agent_name: 'billing_agent'},
              },
            },
          ],
        },
      }),
    });
    const ctx = new InvocationContext({
      invocationId: 'inv_transfer',
      session: createSession({id: 'sess_transfer', appName: 'test_app'}),
      agent: supportAgent,
      pluginManager: new PluginManager(),
    });

    const events: Event[] = [];
    for await (const event of supportAgent.runAsync(ctx)) {
      events.push(event);
    }

    const billingEvent = events.find((e) => e.author === 'billing_agent');
    expect(billingEvent).toBeDefined();
    expect(billingEvent?.actions.stateDelta).toEqual({});
    expect(debugSpy).toHaveBeenCalledWith(
      'Skipping output save for agent support_agent: event authored by billing_agent',
    );
  });

  it('skips output save with case-sensitive author comparison when event author differs only by case', async () => {
    const debugSpy = vi.spyOn(logger, 'debug').mockImplementation(() => {});
    onTestFinished(() => debugSpy.mockRestore());

    class CaseMismatchResponseProcessor extends BaseLlmResponseProcessor {
      async *runAsync(): AsyncGenerator<Event, void, void> {
        yield createEvent({
          invocationId: 'inv_case',
          author: 'testagent',
          content: {role: 'model', parts: [{text: 'Test response'}]},
        });
      }
    }

    const caseAgent = new LlmAgent({
      name: 'TestAgent',
      outputKey: 'result',
      responseProcessors: [new CaseMismatchResponseProcessor()],
      model: new MockLlm({
        content: {role: 'model', parts: []},
      }),
    });
    const ctx = new InvocationContext({
      invocationId: 'inv_case',
      session: createSession({id: 'sess_case', appName: 'test_app'}),
      agent: caseAgent,
      pluginManager: new PluginManager(),
    });

    const events: Event[] = [];
    for await (const event of caseAgent.runAsync(ctx)) {
      events.push(event);
    }

    expect(events).toHaveLength(1);
    expect(events[0].author).toBe('testagent');
    expect(Object.keys(events[0].actions.stateDelta)).toHaveLength(0);
    expect(debugSpy).toHaveBeenCalledWith(
      'Skipping output save for agent TestAgent: event authored by testagent',
    );
  });

  it.each([
    {label: 'empty string', emptyContent: ''},
    {label: 'spaces only', emptyContent: '  '},
    {label: 'newline only', emptyContent: '\n'},
  ])(
    'ignores empty or whitespace final chunk ($label) when outputSchema is set without throwing or saving',
    async ({emptyContent}) => {
      const schemaAgent = new LlmAgent({
        name: 'test_agent',
        outputKey: 'result',
        outputSchema: z4.object({
          message: z4.string(),
          confidence: z4.number(),
        }),
        model: new MockLlm({
          content: {role: 'model', parts: [{text: emptyContent}]},
        }),
      });
      const ctx = new InvocationContext({
        invocationId: 'inv_empty_chunk',
        session: createSession({id: 'sess_empty_chunk', appName: 'test_app'}),
        agent: schemaAgent,
        pluginManager: new PluginManager(),
      });

      const events: Event[] = [];
      for await (const event of schemaAgent.runAsync(ctx)) {
        events.push(event);
      }

      expect(events).toHaveLength(1);
      expect(Object.keys(events[0].actions.stateDelta)).toHaveLength(0);
    },
  );
});

describe('LlmAgent Configuration with contextCompactors', () => {
  it('does not add ContextCompactorRequestProcessor if contextCompactors is not provided', () => {
    const agent = new LlmAgent({name: 'test_agent'});
    const compactorProcessors = agent.requestProcessors.filter(
      (p) => p instanceof ContextCompactorRequestProcessor,
    );
    expect(compactorProcessors.length).toBe(0);
  });

  it('does not add ContextCompactorRequestProcessor if contextCompactors is empty array', () => {
    const agent = new LlmAgent({name: 'test_agent', contextCompactors: []});
    const compactorProcessors = agent.requestProcessors.filter(
      (p) => p instanceof ContextCompactorRequestProcessor,
    );
    expect(compactorProcessors.length).toBe(0);
  });

  it('does not add ContextCompactorRequestProcessor if custom requestProcessors are provided', () => {
    const mockCompactor = {
      shouldCompact: () => false,
      compact: () => {},
    };
    const agent = new LlmAgent({
      name: 'test_agent',
      contextCompactors: [mockCompactor],
      requestProcessors: [], // custom processors
    });
    const compactorProcessors = agent.requestProcessors.filter(
      (p) => p instanceof ContextCompactorRequestProcessor,
    );
    expect(compactorProcessors.length).toBe(0);
  });

  it('adds ContextCompactorRequestProcessor immediately before CONTENT_REQUEST_PROCESSOR', () => {
    const mockCompactor = {
      shouldCompact: () => false,
      compact: () => {},
    };
    const agent = new LlmAgent({
      name: 'test_agent',
      contextCompactors: [mockCompactor],
    });

    const processorIndex = agent.requestProcessors.findIndex(
      (p) => p instanceof ContextCompactorRequestProcessor,
    );
    expect(processorIndex).toBeGreaterThanOrEqual(0);

    // Ensure it was placed right before CONTENT_REQUEST_PROCESSOR
    const contentIndex = agent.requestProcessors.indexOf(
      CONTENT_REQUEST_PROCESSOR,
    );
    expect(contentIndex).toBe(processorIndex + 1);
  });
});

describe('LlmAgent Abort Handling', () => {
  it('should stop execution when abortSignal is aborted between steps', async () => {
    const responseChunks: LlmResponse[] = [
      {content: {parts: [{text: 'chunk 1'}]}},
      {content: {parts: [{text: 'chunk 2'}]}},
      {content: {parts: [{text: 'chunk 3'}]}},
      {content: {parts: [{text: 'chunk 4'}]}},
      {content: {parts: [{text: 'chunk 5'}]}},
    ];
    const mockModel = new StreamingMockLlm(responseChunks);
    const agent = new LlmAgent({name: 'test_agent', model: mockModel});

    const mockState = {
      hasDelta: () => false,
      get: () => undefined,
      set: () => {},
    };

    const abortController = new AbortController();
    const invocationContext = new InvocationContext({
      invocationId: 'inv_123',
      session: {
        id: 'sess_123',
        state: mockState,
        events: [],
      } as unknown as Session,
      agent: agent,
      pluginManager: new PluginManager(),
      abortSignal: abortController.signal,
    });

    const generator = agent.runAsync(invocationContext);

    const firstResult = await generator.next();
    expect(firstResult.done).toBe(false);
    expect((firstResult.value as Event).content?.parts?.[0].text).toBe(
      'chunk 1',
    );

    abortController.abort();

    const secondResult = await generator.next();
    expect(secondResult.done).toBe(true);
  });

  it('should stop execution when abortSignal is aborted during request processors', async () => {
    const mockProcessor = new MockRequestProcessor();
    const agent = new LlmAgent({
      name: 'test_agent',
      requestProcessors: [mockProcessor],
    });

    const mockState = {
      hasDelta: () => false,
      get: () => undefined,
      set: () => {},
    };

    const abortController = new AbortController();
    const invocationContext = new InvocationContext({
      invocationId: 'inv_123',
      session: {
        id: 'sess_123',
        state: mockState,
        events: [],
      } as unknown as Session,
      agent: agent,
      pluginManager: new PluginManager(),
      abortSignal: abortController.signal,
    });

    const generator = agent.runAsync(invocationContext);

    const firstResult = await generator.next();
    expect(firstResult.done).toBe(false);
    expect((firstResult.value as Event).author).toBe('processor');

    abortController.abort();

    const secondResult = await generator.next();
    expect(secondResult.done).toBe(true);
  });

  it('should stop execution when abortSignal is aborted during tool processing', async () => {
    const abortController = new AbortController();
    const mockTool = new MockTool('mock_tool', abortController);
    const agent = new LlmAgent({
      name: 'test_agent',
      tools: [mockTool],
      model: new MockLlm(null),
    });

    const mockState = {
      hasDelta: () => false,
      get: () => undefined,
      set: () => {},
    };

    const invocationContext = new InvocationContext({
      invocationId: 'inv_123',
      session: {
        id: 'sess_123',
        state: mockState,
        events: [],
      } as unknown as Session,
      agent: agent,
      pluginManager: new PluginManager(),
      abortSignal: abortController.signal,
    });

    const generator = agent.runAsync(invocationContext);

    const result = await generator.next();
    expect(result.done).toBe(true);
  });

  it('should stop execution when abortSignal is aborted during after model callback', async () => {
    const abortController = new AbortController();
    const mockModel = new MockLlm({
      content: {parts: [{text: 'mock response'}]},
    });
    const agent = new LlmAgent({
      name: 'test_agent',
      model: mockModel,
    });

    agent.afterModelCallback = async () => {
      abortController.abort();
      return undefined;
    };

    const mockState = {
      hasDelta: () => false,
      get: () => undefined,
      set: () => {},
    };

    const invocationContext = new InvocationContext({
      invocationId: 'inv_123',
      session: {
        id: 'sess_123',
        state: mockState,
        events: [],
      } as unknown as Session,
      agent: agent,
      pluginManager: new PluginManager(),
      abortSignal: abortController.signal,
    });

    const generator = agent.runAsync(invocationContext);

    const result = await generator.next();
    expect(result.done).toBe(true);
  });

  it('should stop execution when abortSignal is aborted during tool invocation', async () => {
    const abortController = new AbortController();
    const mockTool = new MockToolWithRun('mock_tool', abortController);

    const functionCallResponse: LlmResponse = {
      content: {
        parts: [
          {
            functionCall: {
              name: 'mock_tool',
              args: {},
            },
          },
        ],
      },
    };

    const mockModel = new MockLlm(functionCallResponse);
    const agent = new LlmAgent({
      name: 'test_agent',
      tools: [mockTool],
      model: mockModel,
    });

    const mockState = {
      hasDelta: () => false,
      get: () => undefined,
      set: () => {},
    };

    const invocationContext = new InvocationContext({
      invocationId: 'inv_123',
      session: {
        id: 'sess_123',
        state: mockState,
        events: [],
      } as unknown as Session,
      agent: agent,
      pluginManager: new PluginManager(),
      abortSignal: abortController.signal,
    });

    const generator = agent.runAsync(invocationContext);

    const firstResult = await generator.next();
    expect(firstResult.done).toBe(false);
    expect(
      (firstResult.value as Event).content?.parts?.[0].functionCall?.name,
    ).toBe('mock_tool');

    const secondResult = await generator.next();
    expect(secondResult.done).toBe(true);
  });

  it('should stop execution when abortSignal is aborted during response processors', async () => {
    const mockProcessor = new MockResponseProcessor();
    const agent = new LlmAgent({
      name: 'test_agent',
      responseProcessors: [mockProcessor],
      model: new MockLlm({content: {parts: [{text: 'mock response'}]}}),
    });

    const mockState = {
      hasDelta: () => false,
      get: () => undefined,
      set: () => {},
    };

    const abortController = new AbortController();
    const invocationContext = new InvocationContext({
      invocationId: 'inv_123',
      session: {
        id: 'sess_123',
        state: mockState,
        events: [],
      } as unknown as Session,
      agent: agent,
      pluginManager: new PluginManager(),
      abortSignal: abortController.signal,
    });

    const generator = agent.runAsync(invocationContext);

    const firstResult = await generator.next();
    expect(firstResult.done).toBe(false);
    expect((firstResult.value as Event).author).toBe('processor');

    abortController.abort();

    const secondResult = await generator.next();
    expect(secondResult.done).toBe(true);
  });
});

describe('LlmAgent postprocess empty parts filtering', () => {
  it('should not yield an event when LLM response has empty parts array', async () => {
    const agent = new LlmAgent({
      name: 'test_agent',
      model: new MockLlm({
        content: {role: 'model', parts: []},
        usageMetadata: {
          promptTokenCount: 10,
          candidatesTokenCount: 0,
          totalTokenCount: 10,
        },
        finishReason: 'STOP' as never,
        partial: false,
      }),
    });
    const mockState = {
      hasDelta: () => false,
      get: () => undefined,
      set: () => {},
    };
    const invocationContext = new InvocationContext({
      invocationId: 'inv_123',
      session: {
        id: 'sess_123',
        state: mockState,
        events: [],
      } as unknown as Session,
      agent,
      pluginManager: new PluginManager(),
    });

    const events: Event[] = [];
    for await (const event of agent.runAsync(invocationContext)) {
      events.push(event);
    }

    expect(events).toHaveLength(0);
  });
});

describe('LlmAgent long running tool termination', () => {
  const startJobCall: LlmResponse = {
    content: {
      role: 'model',
      parts: [{functionCall: {name: 'startJob', args: {}, id: 'call_1'}}],
    },
  };
  const secondTurnText: LlmResponse = {
    content: {role: 'model', parts: [{text: 'second turn'}]},
  };

  function runAgent(model: BaseLlm, startJob: LongRunningFunctionTool) {
    const agent = new LlmAgent({name: 'test_agent', model, tools: [startJob]});
    const invocationContext = new InvocationContext({
      invocationId: 'inv_123',
      session: createSession({id: 'sess_123', appName: 'test_app'}),
      agent,
      pluginManager: new PluginManager(),
    });
    return agent.runAsync(invocationContext);
  }

  function createStartJobTool(mutate?: (toolContext: Context) => void) {
    return new LongRunningFunctionTool({
      name: 'startJob',
      description: 'starts a background job',
      execute: async (_args, toolContext) => {
        mutate?.(toolContext!);
        return undefined;
      },
    });
  }

  it('should stop the step loop after an actions-only event', async () => {
    const model = new CountingMockLlm([[startJobCall], [secondTurnText]]);
    const startJob = createStartJobTool((toolContext) => {
      toolContext.actions.skipSummarization = true;
    });

    const events: Event[] = [];
    for await (const event of runAgent(model, startJob)) {
      events.push(event);
    }

    expect(model.callCount).toBe(1);
    expect(
      events.some((event) =>
        event.content?.parts?.some((part) => part.text === 'second turn'),
      ),
    ).toBe(false);
    const lastEvent = events[events.length - 1];
    expect(lastEvent.content).toBeUndefined();
    expect(lastEvent.actions.skipSummarization).toBe(true);
  });
});

describe('LlmAgent trailing empty chunk continuation', () => {
  it('should keep running the step loop after a trailing empty chunk with default actions', async () => {
    const model = new CountingMockLlm([
      [
        {
          content: {
            role: 'model',
            parts: [{functionCall: {name: 'startJob', args: {}, id: 'call_1'}}],
          },
        },
        {content: {role: 'model'}},
      ],
      [{content: {role: 'model', parts: [{text: 'second turn'}]}}],
    ]);
    const regularStartJob = new FunctionTool({
      name: 'startJob',
      description: 'starts a background job',
      execute: async () => ({started: true}),
    });
    const agent = new LlmAgent({
      name: 'test_agent',
      model,
      tools: [regularStartJob],
    });
    const invocationContext = new InvocationContext({
      invocationId: 'inv_123',
      session: createSession({id: 'sess_123', appName: 'test_app'}),
      agent,
      pluginManager: new PluginManager(),
    });

    const events: Event[] = [];
    for await (const event of agent.runAsync(invocationContext)) {
      events.push(event);
    }

    expect(model.callCount).toBe(2);
    expect(events[events.length - 1].content?.parts?.[0].text).toBe(
      'second turn',
    );
  });
});

describe('LlmAgent partial function call events', () => {
  // Progressive SSE streaming yields a model's function calls in partial events
  // before the final aggregated one. Partial events are not saved to the
  // session, so running their calls ran every tool more than once and left
  // function responses in history before the call they answer.
  const callTurn = (
    callId: string,
    partial: boolean,
    id?: string,
  ): LlmResponse => ({
    content: {
      role: 'model',
      parts: [{functionCall: {id, name: 'track', args: {callId}}}],
    },
    partial,
  });

  async function runTurns(
    firstTurn: LlmResponse[],
    streamingMode: StreamingMode,
  ) {
    const executed: string[] = [];
    const track = new FunctionTool({
      name: 'track',
      description: 'Records each execution.',
      parameters: z4.object({callId: z4.string()}),
      execute: ({callId}) => {
        executed.push(callId);
        return {ok: true};
      },
    });
    const model = new CountingMockLlm([
      firstTurn,
      [{content: {role: 'model', parts: [{text: 'done'}]}}],
    ]);
    const sessionService = new InMemorySessionService();
    const runner = new Runner({
      appName: 'test_app',
      agent: new LlmAgent({name: 'test_agent', model, tools: [track]}),
      sessionService,
    });
    const session = await sessionService.createSession({
      appName: 'test_app',
      userId: 'user',
    });

    const events: Event[] = [];
    for await (const event of runner.runAsync({
      userId: 'user',
      sessionId: session.id,
      newMessage: {role: 'user', parts: [{text: 'go'}]},
      runConfig: createRunConfig({streamingMode}),
    })) {
      events.push(event);
    }

    const stored = await sessionService.getSession({
      appName: 'test_app',
      userId: 'user',
      sessionId: session.id,
    });
    const history = stored!.events.flatMap((event) =>
      (event.content?.parts ?? []).map((part) =>
        part.functionCall
          ? 'call'
          : part.functionResponse
            ? 'response'
            : 'text',
      ),
    );
    return {executed, events, history, callCount: model.callCount};
  }

  it.each([StreamingMode.SSE, StreamingMode.NONE])(
    'runs only the final event function calls in %s mode',
    async (streamingMode) => {
      const {executed, events, history, callCount} = await runTurns(
        [
          callTurn('partial_1', true),
          callTurn('partial_2', true),
          callTurn('final', false),
        ],
        streamingMode,
      );

      expect(executed).toEqual(['final']);
      expect(events.filter((event) => event.partial)).toHaveLength(2);
      expect(callCount).toBe(2);
      expect(history).toEqual(['text', 'call', 'response', 'text']);
    },
  );

  // What progressive streaming sends: the final event repeats the call, with
  // the same id, that the partial event already carried.
  it('runs a call repeated in the final event once', async () => {
    const {executed, history} = await runTurns(
      [callTurn('only', true, 'call_1'), callTurn('only', false, 'call_1')],
      StreamingMode.SSE,
    );

    expect(executed).toEqual(['only']);
    expect(history).toEqual(['text', 'call', 'response', 'text']);
  });

  it('does not set longRunningToolIds or treat partial functionCall chunks as final in SSE mode', async () => {
    const executed: string[] = [];
    const runner = new InMemoryRunner({
      appName: 'testApp',
      agent: new LlmAgent({
        name: 'lroAgent',
        model: new CountingMockLlm([
          [callTurn('partOne', true), callTurn('finalJob', false, 'fc-lro-1')],
        ]),
        tools: [
          new LongRunningFunctionTool({
            name: 'track',
            description: 'Starts lookup.',
            parameters: z4.object({callId: z4.string()}),
            execute: ({callId}) => {
              executed.push(callId);
              return undefined;
            },
          }),
        ],
      }),
    });
    const session = await runner.sessionService.createSession({
      appName: 'testApp',
      userId: 'user-1',
    });

    const events: Event[] = [];
    for await (const event of runner.runAsync({
      userId: 'user-1',
      sessionId: session.id,
      newMessage: {role: 'user', parts: [{text: 'start lookup'}]},
      runConfig: createRunConfig({streamingMode: StreamingMode.SSE}),
    })) {
      events.push(event);
    }

    expect(events[0].content?.parts?.[0]?.functionCall?.id).toMatch(/^adk-/);
    expect(
      events.map((e) => ({
        partial: e.partial,
        ids: e.longRunningToolIds,
        final: isFinalResponse(e),
      })),
    ).toEqual([
      {partial: true, ids: [], final: false},
      {partial: false, ids: ['fc-lro-1'], final: true},
    ]);
    expect(executed).toEqual(['finalJob']);
  });
});

describe('LlmAgent Default Request Processors', () => {
  it('includes AUTH_PREPROCESSOR in default requestProcessors before CONTENT_REQUEST_PROCESSOR', () => {
    const agent = new LlmAgent({
      name: 'test_agent',
    });
    expect(agent.requestProcessors).toContain(AUTH_PREPROCESSOR);
    const authIndex = agent.requestProcessors.indexOf(AUTH_PREPROCESSOR);
    const contentIndex = agent.requestProcessors.indexOf(
      CONTENT_REQUEST_PROCESSOR,
    );
    expect(authIndex).toBeLessThan(contentIndex);
  });
});

describe('LlmAgent outputSchema with tools', () => {
  const VERTEX_ENV_VAR = 'GOOGLE_GENAI_USE_VERTEXAI';

  const OUTPUT_SCHEMA: Schema = {
    type: Type.OBJECT,
    properties: {answer: {type: Type.STRING}},
  };

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  /**
   * Records the single request the agent builds so that all three gated sites
   * can be asserted against one run of the default processor chain.
   */
  class CapturingLlm extends BaseLlm {
    capturedRequest?: LlmRequest;

    async *generateContentAsync(
      request: LlmRequest,
    ): AsyncGenerator<LlmResponse, void, void> {
      this.capturedRequest = request;
      yield {content: {role: 'model', parts: [{text: '{"answer": "42"}'}]}};
    }

    async connect(_llmRequest: LlmRequest): Promise<BaseLlmConnection> {
      return new MockLlmConnection();
    }
  }

  async function captureRequest(options: {
    model: string | BaseLlm;
    withTools: boolean;
  }): Promise<LlmRequest> {
    let capturedRequest: LlmRequest | undefined;
    const llm =
      typeof options.model === 'string'
        ? new CapturingLlm({model: options.model})
        : options.model;
    const agent = new LlmAgent({
      name: 'test_agent',
      model: llm,
      instruction: 'Base instruction',
      outputSchema: OUTPUT_SCHEMA,
      tools: options.withTools
        ? [
            new FunctionTool({
              name: 'some_tool',
              description: 'A test tool',
              execute: () => 'result',
            }),
          ]
        : [],
      beforeModelCallback:
        typeof options.model === 'string'
          ? undefined
          : ({request}) => {
              capturedRequest = request;
              return {
                content: {role: 'model', parts: [{text: '{"answer": "42"}'}]},
              };
            },
    });
    const invocationContext = new InvocationContext({
      invocationId: 'inv_123',
      session: createSession({
        id: 'sess_123',
        events: [],
        appName: 'test-app',
        userId: 'test-user',
      }),
      agent,
      pluginManager: new PluginManager(),
    });

    for await (const _ of agent.runAsync(invocationContext)) {
      // Drain the run so that the request is fully built.
    }

    const request =
      llm instanceof CapturingLlm ? llm.capturedRequest : capturedRequest;
    if (!request) {
      expect.fail('the agent never called the model');
    }
    return request;
  }

  it('uses the native response schema on Vertex AI with a Gemini 2.0+ model', async () => {
    vi.stubEnv(VERTEX_ENV_VAR, 'true');

    const request = await captureRequest({
      model: 'gemini-2.5-flash',
      withTools: true,
    });

    expect(request.config?.responseSchema).toBeDefined();
    expect(request.config?.responseMimeType).toBe('application/json');
    expect(request.toolsDict).not.toHaveProperty('set_model_response');
    expect(request.toolsDict).toHaveProperty('some_tool');
    expect(request.config?.systemInstruction).not.toContain(
      'set_model_response',
    );
  });

  it('uses the native response schema for a Gemini({ vertexai: true }) 2.0+ instance when env var is unset', async () => {
    vi.stubEnv(VERTEX_ENV_VAR, undefined);

    const request = await captureRequest({
      model: new Gemini({
        model: 'gemini-2.5-flash',
        vertexai: true,
        project: 'test-project',
        location: 'us-central1',
      }),
      withTools: true,
    });

    expect(request.config?.responseSchema).toBeDefined();
    expect(request.config?.responseMimeType).toBe('application/json');
    expect(request.toolsDict).not.toHaveProperty('set_model_response');
    expect(request.toolsDict).toHaveProperty('some_tool');
    expect(request.config?.systemInstruction).not.toContain(
      'set_model_response',
    );
  });

  it('uses the set_model_response workaround for a Gemini({ vertexai: false }) instance even when env var is true', async () => {
    vi.stubEnv(VERTEX_ENV_VAR, 'true');

    const request = await captureRequest({
      model: new Gemini({
        model: 'gemini-2.5-flash',
        vertexai: false,
        apiKey: 'test-key',
      }),
      withTools: true,
    });

    expect(request.config?.responseSchema).toBeUndefined();
    expect(request.toolsDict).toHaveProperty('set_model_response');
    expect(request.toolsDict).toHaveProperty('some_tool');
    expect(request.config?.systemInstruction).toContain('set_model_response');
  });

  it('uses the set_model_response workaround outside the Vertex AI variant', async () => {
    vi.stubEnv(VERTEX_ENV_VAR, undefined);

    const request = await captureRequest({
      model: 'gemini-2.5-flash',
      withTools: true,
    });

    expect(request.config?.responseSchema).toBeUndefined();
    expect(request.toolsDict).toHaveProperty('set_model_response');
    expect(request.toolsDict).toHaveProperty('some_tool');
    expect(request.config?.systemInstruction).toContain('set_model_response');
  });

  it('uses the set_model_response workaround on Vertex AI with a pre-2.0 model', async () => {
    vi.stubEnv(VERTEX_ENV_VAR, 'true');

    const request = await captureRequest({
      model: 'gemini-1.5-pro',
      withTools: true,
    });

    expect(request.config?.responseSchema).toBeUndefined();
    expect(request.toolsDict).toHaveProperty('set_model_response');
    expect(request.config?.systemInstruction).toContain('set_model_response');
  });

  it.each(['true', undefined])(
    'uses the native response schema without tools when %s',
    async (vertexEnv) => {
      vi.stubEnv(VERTEX_ENV_VAR, vertexEnv);

      const request = await captureRequest({
        model: 'gemini-2.5-flash',
        withTools: false,
      });

      expect(request.config?.responseSchema).toBeDefined();
      expect(request.toolsDict).not.toHaveProperty('set_model_response');
      expect(request.config?.systemInstruction).not.toContain(
        'set_model_response',
      );
    },
  );

  it('persists state writes made in processLlmRequest across turns', async () => {
    class StateProbeTool extends BaseTool {
      constructor() {
        super({name: 'state_probe_tool', description: 'test probe'});
      }
      override _getDeclaration() {
        return {
          name: this.name,
          description: this.description,
          parameters: {type: Type.OBJECT, properties: {}},
        };
      }
      override async processLlmRequest(
        request: ToolProcessLlmRequest,
      ): Promise<void> {
        await super.processLlmRequest(request);
        const {toolContext} = request;
        const current = toolContext.state.get<number>('probe_counter') ?? 0;
        toolContext.state.set('probe_counter', current + 1);
      }
      async runAsync(_request: RunAsyncToolRequest): Promise<unknown> {
        return Promise.resolve({result: 'ok'});
      }
    }

    const tool = new StateProbeTool();
    const mockLlm = new MockLlm({
      content: {role: 'model', parts: [{text: 'Done'}]},
    });
    const agent = new LlmAgent({
      name: 'probe_agent',
      model: mockLlm,
      tools: [tool],
    });

    const sessionService = new InMemorySessionService();
    const runner = new Runner({
      appName: 'test_app',
      agent,
      sessionService,
    });

    const session = await sessionService.createSession({
      appName: 'test_app',
      userId: 'test_user',
      sessionId: 'test_session',
    });

    for await (const _event of runner.runAsync({
      userId: session.userId,
      sessionId: session.id,
      newMessage: {role: 'user', parts: [{text: 'Turn 1'}]},
    })) {
      // Consume the stream
    }

    const sessionAfterTurn1 = await sessionService.getSession({
      appName: 'test_app',
      userId: 'test_user',
      sessionId: 'test_session',
    });
    expect(sessionAfterTurn1?.state?.['probe_counter']).toBe(1);

    for await (const _event of runner.runAsync({
      userId: session.userId,
      sessionId: session.id,
      newMessage: {role: 'user', parts: [{text: 'Turn 2'}]},
    })) {
      // Consume the stream
    }

    const sessionAfterTurn2 = await sessionService.getSession({
      appName: 'test_app',
      userId: 'test_user',
      sessionId: 'test_session',
    });
    expect(sessionAfterTurn2?.state?.['probe_counter']).toBe(2);
  });

  it('calls BaseToolset.processLlmRequest before tool hooks and persists state writes across turns', async () => {
    const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => {});
    onTestFinished(() => warnSpy.mockRestore());

    const callOrder: string[] = [];

    class OrderProbeTool extends BaseTool {
      constructor() {
        super({name: 'order_probe_tool', description: 'test order'});
      }
      override _getDeclaration() {
        return {
          name: this.name,
          description: this.description,
          parameters: {type: Type.OBJECT, properties: {}},
        };
      }
      override async processLlmRequest(
        request: ToolProcessLlmRequest,
      ): Promise<void> {
        await super.processLlmRequest(request);
        callOrder.push('tool');
      }
      async runAsync(_request: RunAsyncToolRequest): Promise<unknown> {
        return {result: 'ok'};
      }
    }

    class InstructionToolset extends BaseToolset {
      constructor() {
        super([]);
      }
      override async getTools(): Promise<BaseTool[]> {
        return [new OrderProbeTool()];
      }
      override async close(): Promise<void> {}
      override async processLlmRequest(
        toolContext: Context,
        llmRequest: LlmRequest,
      ): Promise<void> {
        callOrder.push('toolset');
        const count = toolContext.state.get<number>('toolset_counter') ?? 0;
        toolContext.state.set('toolset_counter', count + 1);
        llmRequest.config ??= {};
        llmRequest.config.systemInstruction = `${llmRequest.config.systemInstruction ?? ''}\n\nTOOLSET INSTRUCTION`;
      }
    }

    const seenInstructions: Array<string | undefined> = [];
    class RecordingLlm extends BaseLlm {
      constructor() {
        super({model: 'recording-llm'});
      }
      async *generateContentAsync(
        llmRequest: LlmRequest,
      ): AsyncGenerator<LlmResponse, void, void> {
        seenInstructions.push(
          llmRequest.config?.systemInstruction as string | undefined,
        );
        yield {content: {role: 'model', parts: [{text: 'ok'}]}};
      }
      async connect(): Promise<BaseLlmConnection> {
        return new MockLlmConnection();
      }
    }

    const skillToolset = new SkillToolset([
      {
        frontmatter: {name: 'demo', description: 'demo skill'},
        instructions: 'Do the demo.',
      },
    ]);

    const agent = new LlmAgent({
      name: 'a',
      model: new RecordingLlm(),
      instruction: 'Be brief.',
      tools: [new InstructionToolset(), skillToolset],
    });

    const sessionService = new InMemorySessionService();
    const runner = new Runner({
      appName: 'test_app',
      agent,
      sessionService,
    });
    const session = await sessionService.createSession({
      appName: 'test_app',
      userId: 'test_user',
      sessionId: 'test_session',
    });

    for await (const _event of runner.runAsync({
      userId: session.userId,
      sessionId: session.id,
      newMessage: {role: 'user', parts: [{text: 'Turn 1'}]},
    })) {
      // Consume stream
    }

    expect(callOrder).toEqual(['toolset', 'tool']);
    expect(seenInstructions).toHaveLength(1);
    expect(seenInstructions[0]).toContain('TOOLSET INSTRUCTION');
    expect(seenInstructions[0]).toContain('<available_skills>');
    expect(seenInstructions[0]).toContain('<name>demo</name>');

    const sessionAfterTurn1 = await sessionService.getSession({
      appName: 'test_app',
      userId: 'test_user',
      sessionId: 'test_session',
    });
    expect(sessionAfterTurn1?.state?.['toolset_counter']).toBe(1);

    for await (const _event of runner.runAsync({
      userId: session.userId,
      sessionId: session.id,
      newMessage: {role: 'user', parts: [{text: 'Turn 2'}]},
    })) {
      // Consume stream
    }

    const sessionAfterTurn2 = await sessionService.getSession({
      appName: 'test_app',
      userId: 'test_user',
      sessionId: 'test_session',
    });
    expect(sessionAfterTurn2?.state?.['toolset_counter']).toBe(2);
  });

  it('keeps native responseSchema and omits set_model_response on Vertex AI Gemini 2.0+ when subAgents are configured with empty tools', async () => {
    vi.stubEnv(VERTEX_ENV_VAR, 'true');
    let capturedRequest: LlmRequest | undefined;
    const subAgent = new LlmAgent({
      name: 'helperSubAgent',
      model: 'gemini-2.5-flash',
    });
    const agent = new LlmAgent({
      name: 'vertexSubAgentOwner',
      model: new Gemini({
        model: 'gemini-2.5-flash',
        vertexai: true,
        project: 'test-project',
        location: 'us-central1',
      }),
      instruction: 'Delegate or reply.',
      outputSchema: OUTPUT_SCHEMA,
      subAgents: [subAgent],
      beforeModelCallback: ({request}) => {
        capturedRequest = request;
        return {content: {role: 'model', parts: [{text: '{"answer":"ok"}'}]}};
      },
    });
    const ctx = new InvocationContext({
      invocationId: 'inv-vertex-sub',
      session: createSession({id: 'sess-vertex-sub', appName: 'test-app'}),
      agent,
      pluginManager: new PluginManager(),
    });

    for await (const _ of agent.runAsync(ctx)) {
      // drain
    }

    expect(capturedRequest?.config?.responseSchema).toBeDefined();
    expect(capturedRequest?.config?.responseMimeType).toBe('application/json');
    expect(capturedRequest?.toolsDict).toHaveProperty('transfer_to_agent');
    expect(capturedRequest?.toolsDict).not.toHaveProperty('set_model_response');
    expect(
      systemInstructionIncludes(
        capturedRequest?.config?.systemInstruction,
        SET_MODEL_RESPONSE_INSTRUCTION,
      ),
    ).toBe(false);
  });

  it('allows outputSchema agents to combine set_model_response, Runner resumption, and child/peer/parent transfers', async () => {
    vi.stubEnv(VERTEX_ENV_VAR, undefined);

    const coordinatorLlm = new CountingMockLlm([
      functionCallTurn('transfer_to_agent', {agent_name: 'specialist'}),
      functionCallTurn(SET_MODEL_RESPONSE_TOOL_NAME, {summary: 'from-parent'}),
    ]);
    const specialistLlm = new CountingMockLlm([
      functionCallTurn(SET_MODEL_RESPONSE_TOOL_NAME, {
        answer: 'from-specialist',
      }),
      functionCallTurn('transfer_to_agent', {agent_name: 'peerAgent'}),
    ]);
    const peerLlm = new CountingMockLlm([
      functionCallTurn('transfer_to_agent', {agent_name: 'coordinator'}),
    ]);

    const specialist = new LlmAgent({
      name: 'specialist',
      description: 'Answers structured questions',
      model: specialistLlm,
      outputSchema: z4.object({answer: z4.string()}),
      outputKey: 'specialistResult',
    });
    const peerAgent = new LlmAgent({
      name: 'peerAgent',
      description: 'Handles peer escalations',
      model: peerLlm,
      outputSchema: z4.object({answer: z4.string()}),
      outputKey: 'peerResult',
    });
    const coordinator = new LlmAgent({
      name: 'coordinator',
      description: 'Routes requests',
      model: coordinatorLlm,
      outputSchema: z4.object({summary: z4.string()}),
      outputKey: 'coordinatorSummary',
      subAgents: [specialist, peerAgent],
    });

    const runner = new InMemoryRunner({
      agent: coordinator,
      appName: 'transferApp',
    });
    const session = await runner.sessionService.createSession({
      appName: 'transferApp',
      userId: 'user-1',
    });

    const turn1Events: Event[] = [];
    for await (const event of runner.runAsync({
      userId: session.userId,
      sessionId: session.id,
      newMessage: {role: 'user', parts: [{text: 'ask specialist'}]},
    })) {
      turn1Events.push(event);
    }

    expect(coordinatorLlm.capturedRequests[0]?.toolsDict).toHaveProperty(
      'transfer_to_agent',
    );
    expect(coordinatorLlm.capturedRequests[0]?.toolsDict).toHaveProperty(
      SET_MODEL_RESPONSE_TOOL_NAME,
    );
    const specReq = specialistLlm.capturedRequests[0];
    expect(specReq?.config?.responseSchema).toBeUndefined();
    expect(specReq?.toolsDict).toHaveProperty('transfer_to_agent');
    expect(specReq?.toolsDict).toHaveProperty(SET_MODEL_RESPONSE_TOOL_NAME);
    const transferDecl =
      specReq?.toolsDict['transfer_to_agent']._getDeclaration();
    expect(transferDecl?.parameters?.properties?.['agent_name']?.enum).toEqual([
      'coordinator',
      'peerAgent',
    ]);
    expect(
      systemInstructionIncludes(
        specReq?.config?.systemInstruction,
        SET_MODEL_RESPONSE_INSTRUCTION,
      ),
    ).toBe(true);
    expect(turn1Events.at(-1)?.author).toBe('specialist');
    expect(turn1Events.at(-1)?.content?.parts?.[0]?.text).toBe(
      '{"answer":"from-specialist"}',
    );
    const afterTurn1 = await runner.sessionService.getSession({
      appName: 'transferApp',
      userId: session.userId,
      sessionId: session.id,
    });
    expect(afterTurn1?.state['specialistResult']).toEqual({
      answer: 'from-specialist',
    });
    expect(afterTurn1?.state['coordinatorSummary']).toBeUndefined();

    const turn2Events: Event[] = [];
    for await (const event of runner.runAsync({
      userId: session.userId,
      sessionId: session.id,
      newMessage: {role: 'user', parts: [{text: 'escalate'}]},
    })) {
      turn2Events.push(event);
    }

    expect(turn2Events[0]?.author).toBe('specialist');
    expect(coordinatorLlm.callCount).toBe(2);
    expect(specialistLlm.callCount).toBe(2);
    expect(peerLlm.callCount).toBe(1);
    expect(turn2Events.at(-1)?.author).toBe('coordinator');
    expect(turn2Events.at(-1)?.content?.parts?.[0]?.text).toBe(
      '{"summary":"from-parent"}',
    );
    const afterTurn2 = await runner.sessionService.getSession({
      appName: 'transferApp',
      userId: session.userId,
      sessionId: session.id,
    });
    expect(afterTurn2?.state['specialistResult']).toEqual({
      answer: 'from-specialist',
    });
    expect(afterTurn2?.state['peerResult']).toBeUndefined();
    expect(afterTurn2?.state['coordinatorSummary']).toEqual({
      summary: 'from-parent',
    });
  });

  it.each([
    {
      label: 'before BasicLlmRequestProcessor',
      beforeBasic: true,
      configuredMimeType: undefined as string | undefined,
    },
    {
      label:
        'after BasicLlmRequestProcessor without generateContentConfig mimeType',
      beforeBasic: false,
      configuredMimeType: undefined as string | undefined,
    },
    {
      label: 'after BasicLlmRequestProcessor with user responseMimeType',
      beforeBasic: false,
      configuredMimeType: 'text/plain',
    },
  ])(
    'clears responseSchema, restores responseMimeType, and injects SetModelResponseTool when custom requestProcessor adds tools $label',
    async ({beforeBasic, configuredMimeType}) => {
      vi.stubEnv(VERTEX_ENV_VAR, undefined);
      const dynamicTool = new FunctionTool({
        name: 'dynamicProcessorTool',
        description: 'Added by custom processor',
        execute: () => 'ok',
      });

      class DynamicToolRequestProcessor extends BaseLlmRequestProcessor {
        // eslint-disable-next-line require-yield -- mutates llmRequest only
        override async *runAsync(
          invocationContext: InvocationContext,
          llmRequest: LlmRequest,
        ): AsyncGenerator<Event, void, void> {
          await dynamicTool.processLlmRequest({
            toolContext: new Context({invocationContext}),
            llmRequest,
          });
        }
      }

      const customProcessor = new DynamicToolRequestProcessor();
      const llm = new CapturingLlm({model: 'gemini-2.5-flash'});
      const agent = new LlmAgent({
        name: 'dynamicToolsAgent',
        model: llm,
        instruction: 'Use dynamic tools.',
        outputSchema: OUTPUT_SCHEMA,
        generateContentConfig: configuredMimeType
          ? {responseMimeType: configuredMimeType}
          : undefined,
        requestProcessors: beforeBasic
          ? [
              customProcessor,
              BASIC_LLM_REQUEST_PROCESSOR,
              INSTRUCTIONS_LLM_REQUEST_PROCESSOR,
            ]
          : [
              BASIC_LLM_REQUEST_PROCESSOR,
              customProcessor,
              INSTRUCTIONS_LLM_REQUEST_PROCESSOR,
            ],
      });

      const ctx = new InvocationContext({
        invocationId: 'inv-dynamic-tools',
        session: createSession({id: 'sess-dynamic-tools', appName: 'test-app'}),
        agent,
        pluginManager: new PluginManager(),
      });
      for await (const _ of agent.runAsync(ctx)) {
        // drain
      }

      expect(llm.capturedRequest?.config?.responseSchema).toBeUndefined();
      expect(llm.capturedRequest?.config?.responseMimeType).toBe(
        configuredMimeType,
      );
      expect(llm.capturedRequest?.toolsDict).toHaveProperty(
        'dynamicProcessorTool',
      );
      expect(llm.capturedRequest?.toolsDict).toHaveProperty(
        'set_model_response',
      );
      expect(
        systemInstructionIncludes(
          llm.capturedRequest?.config?.systemInstruction,
          SET_MODEL_RESPONSE_INSTRUCTION,
        ),
      ).toBe(true);
    },
  );

  it('injects SET_MODEL_RESPONSE_INSTRUCTION alongside SetModelResponseTool when tools are configured and custom requestProcessors omit INSTRUCTIONS_LLM_REQUEST_PROCESSOR', async () => {
    vi.stubEnv(VERTEX_ENV_VAR, undefined);
    const llm = new CapturingLlm({model: 'gemini-2.5-flash'});
    const agent = new LlmAgent({
      name: 'customNoInstructionsAgent',
      model: llm,
      outputSchema: OUTPUT_SCHEMA,
      tools: [
        new FunctionTool({
          name: 'lookupTool',
          description: 'Looks up data',
          execute: () => 'ok',
        }),
      ],
      requestProcessors: [
        BASIC_LLM_REQUEST_PROCESSOR,
        CONTENT_REQUEST_PROCESSOR,
      ],
    });
    const ctx = new InvocationContext({
      invocationId: 'inv-no-instr-proc',
      session: createSession({id: 'sess-no-instr-proc', appName: 'test-app'}),
      agent,
      pluginManager: new PluginManager(),
    });

    for await (const _ of agent.runAsync(ctx)) {
      // drain
    }

    expect(llm.capturedRequest?.config?.responseSchema).toBeUndefined();
    expect(llm.capturedRequest?.toolsDict).toHaveProperty('set_model_response');
    expect(
      systemInstructionIncludes(
        llm.capturedRequest?.config?.systemInstruction,
        SET_MODEL_RESPONSE_INSTRUCTION,
      ),
    ).toBe(true);
  });

  it.each<{label: string; systemInstruction: ContentUnion}>([
    {
      label: 'Content',
      systemInstruction: {role: 'system', parts: [{text: 'Structured prefix'}]},
    },
    {
      label: 'Part[]',
      systemInstruction: [{text: 'Part array prefix'}],
    },
    {
      label: 'Part',
      systemInstruction: {text: 'Single part prefix'},
    },
  ])(
    'does not duplicate SET_MODEL_RESPONSE_INSTRUCTION when systemInstruction is populated as $label before INSTRUCTIONS_LLM_REQUEST_PROCESSOR',
    async ({systemInstruction}) => {
      vi.stubEnv(VERTEX_ENV_VAR, undefined);

      class SeedInstructionProcessor extends BaseLlmRequestProcessor {
        // eslint-disable-next-line require-yield -- mutates llmRequest only
        override async *runAsync(
          _invocationContext: InvocationContext,
          llmRequest: LlmRequest,
        ): AsyncGenerator<Event, void, void> {
          llmRequest.config ??= {};
          llmRequest.config.systemInstruction =
            structuredClone(systemInstruction);
        }
      }

      const llm = new CapturingLlm({model: 'gemini-2.5-flash'});
      const agent = new LlmAgent({
        name: 'structuredInstructionAgent',
        model: llm,
        instruction: 'Agent instruction',
        outputSchema: OUTPUT_SCHEMA,
        tools: [
          new FunctionTool({
            name: 'helperTool',
            description: 'Helper',
            execute: () => 'ok',
          }),
        ],
        requestProcessors: [
          BASIC_LLM_REQUEST_PROCESSOR,
          new SeedInstructionProcessor(),
          INSTRUCTIONS_LLM_REQUEST_PROCESSOR,
          CONTENT_REQUEST_PROCESSOR,
        ],
      });
      const ctx = new InvocationContext({
        invocationId: 'inv-structured-si',
        session: createSession({id: 'sess-structured-si', appName: 'test-app'}),
        agent,
        pluginManager: new PluginManager(),
      });

      for await (const _ of agent.runAsync(ctx)) {
        // drain
      }

      const finalInstruction = llm.capturedRequest?.config?.systemInstruction;
      let matchCount = 0;
      if (typeof finalInstruction === 'string') {
        matchCount =
          finalInstruction.split(SET_MODEL_RESPONSE_INSTRUCTION).length - 1;
      } else if (Array.isArray(finalInstruction)) {
        for (const item of finalInstruction) {
          const text = typeof item === 'string' ? item : item.text;
          if (text) {
            matchCount += text.split(SET_MODEL_RESPONSE_INSTRUCTION).length - 1;
          }
        }
      } else if (finalInstruction && 'parts' in finalInstruction) {
        for (const part of finalInstruction.parts ?? []) {
          if (part.text) {
            matchCount +=
              part.text.split(SET_MODEL_RESPONSE_INSTRUCTION).length - 1;
          }
        }
      } else if (finalInstruction && 'text' in finalInstruction) {
        const singlePart = finalInstruction as Part;
        if (singlePart.text) {
          matchCount =
            singlePart.text.split(SET_MODEL_RESPONSE_INSTRUCTION).length - 1;
        }
      }
      expect(matchCount).toBe(1);
    },
  );
});

describe('LlmAgent usage metadata on content-less responses', () => {
  let agent: LlmAgent;
  let invocationContext: InvocationContext;

  beforeEach(() => {
    agent = new LlmAgent({name: 'usage_test_agent'});
    const mockState = {
      hasDelta: () => false,
      get: () => undefined,
      set: () => {},
    };
    invocationContext = new InvocationContext({
      invocationId: 'inv_usage',
      session: {
        id: 'sess_usage',
        state: mockState,
        events: [],
      } as unknown as Session,
      agent,
      pluginManager: new PluginManager(),
    });
  });

  async function runAndCollect(): Promise<Event[]> {
    const events: Event[] = [];
    for await (const event of agent.runAsync(invocationContext)) {
      events.push(event);
    }
    return events;
  }

  // In SSE streaming, GeminiStreamingResponseAggregator.close() reports a turn's
  // token counts on a response with no content, because the turn's parts were
  // already yielded. Skipping it loses that turn's usage entirely, and the loss
  // is silent: downstream, "no usage reported" and "zero tokens used" are the
  // same value.
  it('emits an event for a response that carries only usage metadata', async () => {
    const response: LlmResponse = {
      usageMetadata: {
        promptTokenCount: 1234,
        candidatesTokenCount: 56,
        totalTokenCount: 1290,
      },
    };
    agent.model = new MockLlm(response);

    const events = await runAndCollect();

    expect(events.length).toBeGreaterThan(0);
    const usageEvent = events.find((e) => e.usageMetadata);
    expect(usageEvent).toBeDefined();
    expect(usageEvent!.usageMetadata?.promptTokenCount).toEqual(1234);
    expect(usageEvent!.usageMetadata?.candidatesTokenCount).toEqual(56);
  });

  // The event must NOT carry an empty parts array. That is what poisoned
  // session history and made Vertex reject the following request with HTTP 400
  // (#21, #22); buildContents() skips events without `content.role`, so an
  // undefined content keeps the usage out of history while still delivering it.
  it('does not emit empty-parts content alongside the usage', async () => {
    const response: LlmResponse = {
      usageMetadata: {promptTokenCount: 10, totalTokenCount: 10},
    };
    agent.model = new MockLlm(response);

    const events = await runAndCollect();

    const usageEvent = events.find((e) => e.usageMetadata);
    expect(usageEvent).toBeDefined();
    expect(usageEvent!.content?.parts).toBeUndefined();
    expect(usageEvent!.content?.role).toBeUndefined();
  });

  // Control: without usage metadata the guard must still skip, or the fix would
  // start emitting events for genuinely empty responses.
  it('still skips a response with neither content nor usage metadata', async () => {
    agent.model = new MockLlm({} as LlmResponse);

    const events = await runAndCollect();

    expect(events.find((e) => e.usageMetadata)).toBeUndefined();
  });

  it('does not call the parent model again after transfer_to_agent when a trailing usage-only chunk arrives in SSE mode', async () => {
    const usage = {
      promptTokenCount: 10,
      candidatesTokenCount: 2,
      totalTokenCount: 12,
    };
    const childModel = new CountingMockLlm([
      [
        {
          content: {role: 'model', parts: [{text: 'child answer'}]},
          partial: false,
        },
        {usageMetadata: usage},
      ],
    ]);
    const parentModel = new CountingMockLlm([
      [
        {
          content: {
            role: 'model',
            parts: [
              {
                functionCall: {
                  name: 'transfer_to_agent',
                  args: {agent_name: 'child'},
                },
              },
            ],
          },
        },
        {usageMetadata: usage},
      ],
      [
        {
          content: {role: 'model', parts: [{text: 'parent answers again'}]},
        },
      ],
    ]);

    const child = new LlmAgent({name: 'child', model: childModel});
    const parent = new LlmAgent({
      name: 'parent',
      subAgents: [child],
      model: parentModel,
    });

    const sessionService = new InMemorySessionService();
    await sessionService.createSession({
      appName: 'app',
      userId: 'u',
      sessionId: 's',
    });
    const runner = new Runner({appName: 'app', agent: parent, sessionService});

    const texts: Array<[string | undefined, string]> = [];
    for await (const event of runner.runAsync({
      userId: 'u',
      sessionId: 's',
      newMessage: {role: 'user', parts: [{text: 'hi'}]},
      runConfig: {streamingMode: StreamingMode.SSE},
    })) {
      for (const part of event.content?.parts ?? []) {
        if (part.text) {
          texts.push([event.author, part.text]);
        }
      }
    }

    expect(parentModel.callCount).toBe(1);
    expect(childModel.callCount).toBe(1);
    expect(texts).toEqual([['child', 'child answer']]);
  });
});

describe('LlmAgent unresolvable tool calls', () => {
  /**
   * Calls a name that cannot resolve, then reacts to whatever came back — the
   * behaviour a real model has and the stub in the bug report deliberately
   * lacks.
   */
  class GhostCallerLlm extends BaseLlm {
    calls = 0;

    constructor() {
      super({model: 'mock-llm'});
    }

    async *generateContentAsync(
      request: LlmRequest,
    ): AsyncGenerator<LlmResponse, void, void> {
      this.calls++;
      const answered = (request.contents ?? []).some((content) =>
        (content.parts ?? []).some(
          (part) =>
            (part.functionResponse?.response as {error?: string} | undefined)
              ?.error,
        ),
      );
      yield answered
        ? {content: {role: 'model', parts: [{text: 'Recovered.'}]}}
        : {
            content: {
              role: 'model',
              parts: [
                {functionCall: {id: 'call-1', name: 'ghost_tool', args: {}}},
              ],
            },
          };
    }

    async connect(): Promise<BaseLlmConnection> {
      return new MockLlmConnection();
    }
  }

  // The unit tests cover `handleFunctionCallList` directly, but #789 is a
  // whole-invocation symptom: the throw reached `runAndHandleError`, the turn
  // reported UNKNOWN_ERROR, and the unanswered call was re-issued until
  // `maxLlmCalls` tripped. Assert it here so reintroducing the escape one
  // layer up cannot stay green.
  it('completes the invocation instead of erroring and re-issuing the call', async () => {
    const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => {});
    onTestFinished(() => warnSpy.mockRestore());
    const mockLlm = new GhostCallerLlm();
    const agent = new LlmAgent({
      name: 'ghost_agent',
      model: mockLlm,
      tools: [
        new FunctionTool({
          name: 'real_tool',
          description: 'The only registered tool.',
          parameters: z3.object({}),
          execute: async () => ({result: 'ok'}),
        }),
      ],
    });

    const sessionService = new InMemorySessionService();
    const runner = new Runner({appName: 'test_app', agent, sessionService});
    const session = await sessionService.createSession({
      appName: 'test_app',
      userId: 'test_user',
    });

    const events: Event[] = [];
    for await (const event of runner.runAsync({
      userId: session.userId,
      sessionId: session.id,
      newMessage: {role: 'user', parts: [{text: 'go'}]},
    })) {
      events.push(event);
    }

    // No error event: this is a tool failure the turn recovers from, not a
    // model error that fails the invocation.
    expect(events.filter((e) => e.errorMessage)).toHaveLength(0);
    expect(events.filter((e) => e.errorCode)).toHaveLength(0);

    // Two model calls, not `maxLlmCalls` worth.
    expect(mockLlm.calls).toBe(2);

    const parts = events.flatMap((e) => e.content?.parts ?? []);
    const calls = parts.filter((p) => p.functionCall);
    const responses = parts.filter((p) => p.functionResponse);
    // Gemini rejects a dangling functionCall, so the pairing has to balance.
    expect(calls).toHaveLength(1);
    expect(responses).toHaveLength(1);
    expect(responses[0].functionResponse!.id).toBe('call-1');
    expect(responses[0].functionResponse!.name).toBe('ghost_tool');
    expect(responses[0].functionResponse!.response).toHaveProperty('error');

    expect(parts.some((p) => p.text === 'Recovered.')).toBe(true);
  });
});

/**
 * Asserts that `actual` holds exactly the `expected` processor instances, in
 * order. `toEqual` is not enough: it ignores class types, so two stateless
 * processors compare equal.
 */
function expectSameInstances(actual: unknown[], expected: unknown[]) {
  expect(actual).toHaveLength(expected.length);
  actual.forEach((item, i) => expect(item).toBe(expected[i]));
}

describe('LlmAgent planning processor positions', () => {
  const DEFAULT_REQUEST_PROCESSORS = [
    BASIC_LLM_REQUEST_PROCESSOR,
    AUTH_PREPROCESSOR,
    REQUEST_CONFIRMATION_LLM_REQUEST_PROCESSOR,
    REQUEST_INPUT_LLM_REQUEST_PROCESSOR,
    IDENTITY_LLM_REQUEST_PROCESSOR,
    INSTRUCTIONS_LLM_REQUEST_PROCESSOR,
    CONTENT_REQUEST_PROCESSOR,
    CONTEXT_CACHE_REQUEST_PROCESSOR,
    NL_PLANNING_REQUEST_PROCESSOR,
    INTERACTIONS_REQUEST_PROCESSOR,
    CODE_EXECUTION_REQUEST_PROCESSOR,
    TOOL_FILTER_REQUEST_PROCESSOR,
    AGENT_TRANSFER_LLM_REQUEST_PROCESSOR,
  ];

  it('places the context cache and planning request processors right after the content processor', () => {
    const agent = new LlmAgent({name: 'test_agent'});
    const processors = agent.requestProcessors;
    const contentIndex = processors.indexOf(CONTENT_REQUEST_PROCESSOR);
    const cacheIndex = processors.indexOf(CONTEXT_CACHE_REQUEST_PROCESSOR);
    const planningIndex = processors.indexOf(NL_PLANNING_REQUEST_PROCESSOR);

    expect(cacheIndex).toBe(contentIndex + 1);
    expect(planningIndex).toBe(cacheIndex + 1);
    expect(processors.indexOf(INTERACTIONS_REQUEST_PROCESSOR)).toBe(
      planningIndex + 1,
    );
    expectSameInstances(processors, DEFAULT_REQUEST_PROCESSORS);
  });

  it('keeps the compactor before the content processor', () => {
    const agent = new LlmAgent({
      name: 'test_agent',
      contextCompactors: [{shouldCompact: () => false, compact: () => {}}],
    });
    const processors = agent.requestProcessors;
    const contentIndex = processors.indexOf(CONTENT_REQUEST_PROCESSOR);

    expect(processors[contentIndex - 1]).toEqual(
      expect.any(ContextCompactorRequestProcessor),
    );
    expectSameInstances(
      processors.filter((_, i) => i !== contentIndex - 1),
      DEFAULT_REQUEST_PROCESSORS,
    );
  });

  it('uses the planning and code execution response processors as the defaults', () => {
    const agent = new LlmAgent({name: 'test_agent'});

    expectSameInstances(agent.responseProcessors, [
      NL_PLANNING_RESPONSE_PROCESSOR,
      CODE_EXECUTION_RESPONSE_PROCESSOR,
    ]);
  });

  it('lets caller-supplied processor lists replace the defaults', () => {
    const requestProcessor = new MockRequestProcessor();
    const responseProcessor = new MockResponseProcessor();
    const agent = new LlmAgent({
      name: 'test_agent',
      disallowTransferToParent: true,
      disallowTransferToPeers: true,
      planner: new PlanReActPlanner(),
      requestProcessors: [requestProcessor],
      responseProcessors: [responseProcessor],
    });

    expectSameInstances(agent.requestProcessors, [requestProcessor]);
    expectSameInstances(agent.responseProcessors, [responseProcessor]);
    expect(agent.requestProcessors).not.toContain(
      NL_PLANNING_REQUEST_PROCESSOR,
    );
    expect(agent.responseProcessors).not.toContain(
      NL_PLANNING_RESPONSE_PROCESSOR,
    );
  });
});

describe('LlmAgent planner configuration', () => {
  let warnSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => {});
  });

  afterEach(() => {
    warnSpy.mockRestore();
  });

  it('stores the planner', () => {
    const planner = new PlanReActPlanner();
    const agent = new LlmAgent({name: 'test_agent', planner});

    expect(agent.planner).toBe(planner);
  });

  it('warns once when both thinking configs are set', () => {
    const agent = new LlmAgent({
      name: 'test_agent',
      planner: new BuiltInPlanner({thinkingConfig: {thinkingBudget: 1024}}),
      generateContentConfig: {thinkingConfig: {thinkingBudget: 0}},
    });

    expect(warnSpy).toHaveBeenCalledTimes(1);
    expect(warnSpy.mock.calls[0][0]).toContain('test_agent');
    expect(warnSpy.mock.calls[0][0]).toContain('takes precedence');
    expect(agent.generateContentConfig?.thinkingConfig).toEqual({
      thinkingBudget: 0,
    });
  });

  it('does not warn when only the planner has a thinking config', () => {
    new LlmAgent({
      name: 'test_agent',
      planner: new BuiltInPlanner({thinkingConfig: {thinkingBudget: 1024}}),
      generateContentConfig: {temperature: 0.1},
    });

    expect(warnSpy).not.toHaveBeenCalled();
  });

  it('does not warn when only generateContentConfig has a thinking config', () => {
    new LlmAgent({
      name: 'test_agent',
      generateContentConfig: {thinkingConfig: {thinkingBudget: 0}},
    });

    expect(warnSpy).not.toHaveBeenCalled();
  });

  it('does not warn for a PlanReActPlanner with a thinking config', () => {
    new LlmAgent({
      name: 'test_agent',
      planner: new PlanReActPlanner(),
      generateContentConfig: {thinkingConfig: {thinkingBudget: 0}},
    });

    expect(warnSpy).not.toHaveBeenCalled();
  });
});

describe('LlmAgent run with a planner', () => {
  /**
   * Snapshots every request it receives and yields a new response object on
   * each call, so that the planning response processor cannot leak state
   * between calls.
   */
  class PlanningCapturingLlm extends BaseLlm {
    capturedRequests: Array<Pick<LlmRequest, 'contents' | 'config'>> = [];

    constructor() {
      super({model: 'planning-capturing-llm'});
    }

    async *generateContentAsync(
      request: LlmRequest,
    ): AsyncGenerator<LlmResponse, void, void> {
      this.capturedRequests.push(
        structuredClone({contents: request.contents, config: request.config}),
      );
      yield {
        content: {
          role: 'model',
          parts: [
            {text: '/*PLANNING*/1. answer'},
            {text: '/*REASONING*/simple/*FINAL_ANSWER*/42'},
          ],
        },
      };
    }

    async connect(_llmRequest: LlmRequest): Promise<BaseLlmConnection> {
      return new MockLlmConnection();
    }
  }

  function createSeededSession(): Session {
    return createSession({
      id: 'sess_planner',
      appName: 'test-app',
      userId: 'test-user',
      events: [
        createEvent({
          invocationId: 'earlier',
          author: 'user',
          content: {role: 'user', parts: [{text: 'first question'}]},
        }),
        createEvent({
          invocationId: 'earlier',
          author: 'planner_agent',
          content: {
            role: 'model',
            parts: [
              {text: '/*PLANNING*/old plan', thought: true},
              {text: 'old answer'},
            ],
          },
        }),
        createEvent({
          invocationId: 'inv_planner',
          author: 'user',
          content: {role: 'user', parts: [{text: 'second question'}]},
        }),
      ],
    });
  }

  async function runAgent(agent: LlmAgent, session: Session): Promise<Event[]> {
    const events: Event[] = [];
    for await (const event of agent.runAsync(
      new InvocationContext({
        invocationId: 'inv_planner',
        session,
        agent,
        pluginManager: new PluginManager(),
      }),
    )) {
      events.push(event);
    }
    return events;
  }

  it('sends the BuiltInPlanner thinking config instead of generateContentConfig', async () => {
    const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => {});
    onTestFinished(() => warnSpy.mockRestore());
    const llm = new PlanningCapturingLlm();
    const plannerThinkingConfig = {includeThoughts: true, thinkingBudget: 512};
    const agent = new LlmAgent({
      name: 'planner_agent',
      model: llm,
      planner: new BuiltInPlanner({thinkingConfig: plannerThinkingConfig}),
      generateContentConfig: {thinkingConfig: {thinkingBudget: 0}},
    });

    const events = await runAgent(agent, createSeededSession());

    expect(llm.capturedRequests).toHaveLength(1);
    expect(llm.capturedRequests[0].config?.thinkingConfig).toEqual(
      plannerThinkingConfig,
    );
    expect(agent.generateContentConfig?.thinkingConfig).toEqual({
      thinkingBudget: 0,
    });
    const modelEvent = events.find((e) => e.author === 'planner_agent');
    expect(modelEvent?.content?.parts).toEqual([
      {text: '/*PLANNING*/1. answer'},
      {text: '/*REASONING*/simple/*FINAL_ANSWER*/42'},
    ]);
  });

  it('runs a PlanReActPlanner end to end', async () => {
    const llm = new PlanningCapturingLlm();
    const planner = new PlanReActPlanner();
    const agent = new LlmAgent({
      name: 'planner_agent',
      model: llm,
      instruction: 'Answer questions.',
      planner,
    });
    const session = createSeededSession();

    const events = await runAgent(agent, session);

    expect(llm.capturedRequests).toHaveLength(1);
    const request = llm.capturedRequests[0];
    const planningInstruction = planner.buildPlanningInstruction(
      new ReadonlyContext(
        new InvocationContext({
          invocationId: 'inv_planner',
          session,
          agent,
          pluginManager: new PluginManager(),
        }),
      ),
      {contents: [], toolsDict: {}, liveConnectConfig: {}},
    );
    expect(request.config?.systemInstruction).toContain('Answer questions.');
    expect(request.config?.systemInstruction).toContain(planningInstruction);

    const requestParts = request.contents.flatMap((c) => c.parts ?? []);
    expect(requestParts.some((p) => p.text === '/*PLANNING*/old plan')).toBe(
      true,
    );
    for (const part of requestParts) {
      expect(part).not.toHaveProperty('thought');
    }
    expect(session.events[1].content?.parts?.[0]).toEqual({
      text: '/*PLANNING*/old plan',
      thought: true,
    });

    const modelEvent = events.find((e) => e.author === 'planner_agent');
    expect(modelEvent?.content?.parts).toEqual([
      {text: '/*PLANNING*/1. answer', thought: true},
      {text: '/*REASONING*/simple/*FINAL_ANSWER*/', thought: true},
      {text: '42'},
    ]);
  });
});

describe('LlmAgent live streaming tools and supportCfc', () => {
  class ScriptedLiveConnection extends MockLlmConnection {
    sentContents: Content[] = [];
    sentBlobs: Array<{data: string; mimeType: string}> = [];
    closed = false;
    private yielded = false;

    constructor(private readonly responses: LlmResponse[]) {
      super();
    }

    override async sendContent(content: Content): Promise<void> {
      this.sentContents.push(content);
    }

    override async sendRealtime(blob: {
      data: string;
      mimeType: string;
    }): Promise<void> {
      this.sentBlobs.push(blob);
    }

    override async *receive(): AsyncGenerator<LlmResponse, void, void> {
      if (this.closed || this.yielded) {
        return;
      }
      this.yielded = true;
      for (const response of this.responses) {
        if (this.closed) {
          return;
        }
        yield response;
      }
    }

    override async close(): Promise<void> {
      this.closed = true;
    }
  }

  class ScriptedLiveLlm extends BaseLlm {
    lastConnectedRequest?: LlmRequest;

    constructor(
      private readonly connection: ScriptedLiveConnection,
      model = 'gemini-2.0-flash',
    ) {
      super({model});
    }

    async *generateContentAsync(): AsyncGenerator<LlmResponse, void, void> {
      yield* [];
      throw new Error('generateContentAsync should not be called in live/CFC');
    }

    async connect(llmRequest: LlmRequest): Promise<BaseLlmConnection> {
      this.lastConnectedRequest = llmRequest;
      return this.connection;
    }
  }

  it('sets responseModalities to [Modality.TEXT], runs afterModelCallback, filters partial responses unless SSE, and closes queue on turnComplete when supportCfc is true', async () => {
    const connection = new ScriptedLiveConnection([
      {
        content: {role: 'model', parts: [{text: 'partial chunk'}]},
        partial: true,
      },
      {
        content: {role: 'model', parts: [{text: 'final cfc answer'}]},
        partial: false,
        turnComplete: true,
      },
    ]);
    const llm = new ScriptedLiveLlm(connection);
    const afterSeen: string[] = [];
    const agent = new LlmAgent({
      name: 'cfc_agent',
      model: llm,
      afterModelCallback: ({response}) => {
        const text = response.content?.parts?.[0]?.text;
        if (text) {
          afterSeen.push(text);
        }
        if (text === 'final cfc answer') {
          return {
            ...response,
            content: {
              role: 'model',
              parts: [{text: 'final cfc answer (callback)'}],
            },
          };
        }
        return undefined;
      },
    });
    const session = createSession({
      id: 'sess_cfc_none',
      appName: 'test-app',
      userId: 'test-user',
      events: [
        createEvent({
          invocationId: 'inv_cfc_none',
          author: 'user',
          content: {role: 'user', parts: [{text: 'run cfc'}]},
        }),
      ],
    });
    const ctx = new InvocationContext({
      invocationId: 'inv_cfc_none',
      session,
      agent,
      runConfig: createRunConfig({
        supportCfc: true,
        streamingMode: StreamingMode.NONE,
        responseModalities: [Modality.AUDIO],
      }),
      pluginManager: new PluginManager(),
    });

    const events: Event[] = [];
    for await (const event of agent.runAsync(ctx)) {
      events.push(event);
    }

    expect(
      llm.lastConnectedRequest?.liveConnectConfig?.responseModalities,
    ).toEqual([Modality.TEXT]);
    expect(afterSeen).toEqual(['partial chunk', 'final cfc answer']);
    expect(events).toHaveLength(1);
    expect(events[0].content?.parts).toEqual([
      {text: 'final cfc answer (callback)'},
    ]);
    expect(connection.closed).toBe(true);
  });

  it('yields partial events in callLlmAsync when supportCfc is true and streamingMode is SSE', async () => {
    const connection = new ScriptedLiveConnection([
      {
        content: {role: 'model', parts: [{text: 'sse partial'}]},
        partial: true,
      },
      {
        content: {role: 'model', parts: [{text: 'sse final'}]},
        partial: false,
        turnComplete: true,
      },
    ]);
    const llm = new ScriptedLiveLlm(connection);
    const agent = new LlmAgent({
      name: 'cfc_sse_agent',
      model: llm,
    });
    const session = createSession({
      id: 'sess_cfc_sse',
      appName: 'test-app',
      userId: 'test-user',
      events: [
        createEvent({
          invocationId: 'inv_cfc_sse',
          author: 'user',
          content: {role: 'user', parts: [{text: 'stream cfc'}]},
        }),
      ],
    });
    const ctx = new InvocationContext({
      invocationId: 'inv_cfc_sse',
      session,
      agent,
      runConfig: createRunConfig({
        supportCfc: true,
        streamingMode: StreamingMode.SSE,
      }),
      pluginManager: new PluginManager(),
    });

    const events: Event[] = [];
    for await (const event of agent.runAsync(ctx)) {
      events.push(event);
    }

    expect(
      events.map((e) => ({
        partial: e.partial,
        text: e.content?.parts?.[0]?.text,
      })),
    ).toEqual([
      {partial: true, text: 'sse partial'},
      {partial: false, text: 'sse final'},
    ]);
  });

  it('forwards liveRequestQueue items to activeStreamingTools streams and executes streaming tools in postprocessLive', async () => {
    const toolStream = new LiveRequestQueue();
    const streamTool = new FunctionTool({
      name: 'liveStreamTool',
      description: 'yields live updates',
      parameters: z4.object({topic: z4.string()}),
      execute: async function* ({topic}) {
        yield `update:${topic}`;
      },
    });
    const connection = new ScriptedLiveConnection([
      {
        content: {
          role: 'model',
          parts: [
            {
              functionCall: {
                id: 'fc-live-stream-1',
                name: 'liveStreamTool',
                args: {topic: 'weather'},
              },
            },
          ],
        },
      },
    ]);
    const llm = new ScriptedLiveLlm(connection);
    const agent = new LlmAgent({
      name: 'live_stream_agent',
      model: llm,
      tools: [streamTool],
    });
    const session = createSession({
      id: 'sess_live_stream',
      appName: 'test-app',
      userId: 'test-user',
    });
    const liveRequestQueue = new LiveRequestQueue();
    liveRequestQueue.sendRealtime({
      data: 'audio-bytes',
      mimeType: 'audio/pcm',
    });
    liveRequestQueue.close();

    const ctx = new InvocationContext({
      invocationId: 'inv_live_stream',
      session,
      agent,
      liveRequestQueue,
      activeStreamingTools: {
        existingListener: new ActiveStreamingTool({stream: toolStream}),
      },
      pluginManager: new PluginManager(),
    });

    const events: Event[] = [];
    for await (const event of agent.runLive(ctx)) {
      events.push(event);
    }

    const forwardedBlob = await toolStream.get();
    expect(forwardedBlob.blob).toEqual({
      data: 'audio-bytes',
      mimeType: 'audio/pcm',
    });

    const functionResponseEvent = events.find(
      (e) => e.content?.parts?.[0]?.functionResponse !== undefined,
    );
    expect(functionResponseEvent?.content?.parts).toEqual([
      {
        functionResponse: {
          id: 'fc-live-stream-1',
          name: 'liveStreamTool',
          response: {
            status:
              'The function is running asynchronously and the results are pending.',
          },
        },
      },
    ]);
  });

  it('executes a tool call and responseProcessors exactly once when supportCfc is true', async () => {
    const toolExecute = vi.fn().mockResolvedValue({sum: 7});
    const addTool = new FunctionTool({
      name: 'add_numbers',
      description: 'Adds two numbers',
      parameters: z4.object({a: z4.number(), b: z4.number()}),
      execute: toolExecute,
    });
    const connection = new ScriptedLiveConnection([
      {
        content: {
          role: 'model',
          parts: [
            {
              functionCall: {
                id: 'fc-cfc-1',
                name: 'add_numbers',
                args: {a: 3, b: 4},
              },
            },
          ],
        },
      },
      {
        content: {
          role: 'model',
          parts: [{text: 'The sum is 7.'}],
        },
        turnComplete: true,
      },
    ]);
    const llm = new ScriptedLiveLlm(connection);
    let responseProcessorRuns = 0;
    class CountingResponseProcessor extends BaseLlmResponseProcessor {
      async *runAsync(): AsyncGenerator<Event, void, void> {
        responseProcessorRuns += 1;
        yield* [];
      }
    }
    const agent = new LlmAgent({
      name: 'cfc_tool_agent',
      model: llm,
      tools: [addTool],
      responseProcessors: [new CountingResponseProcessor()],
    });
    const session = createSession({
      id: 'sess_cfc_tool',
      appName: 'test-app',
      userId: 'test-user',
      events: [
        createEvent({
          invocationId: 'inv_cfc_tool',
          author: 'user',
          content: {role: 'user', parts: [{text: 'add 3 and 4'}]},
        }),
      ],
    });
    const ctx = new InvocationContext({
      invocationId: 'inv_cfc_tool',
      session,
      agent,
      runConfig: createRunConfig({
        supportCfc: true,
      }),
      pluginManager: new PluginManager(),
    });

    const events: Event[] = [];
    for await (const event of agent.runAsync(ctx)) {
      events.push(event);
    }

    expect(toolExecute).toHaveBeenCalledTimes(1);
    expect(toolExecute).toHaveBeenCalledWith({a: 3, b: 4}, expect.anything());
    expect(responseProcessorRuns).toBe(2);
    expect(events).toHaveLength(3);
    expect(events[0].content?.parts?.[0]?.functionCall?.name).toBe(
      'add_numbers',
    );
    expect(events[1].content?.parts?.[0]?.functionResponse?.response).toEqual({
      sum: 7,
    });
    expect(events[2].content?.parts?.[0]?.text).toBe('The sum is 7.');
  });

  it('enforces maxLlmCalls, preserves an existing liveRequestQueue, and closes the queue on early exit when supportCfc is true', async () => {
    const connection = new ScriptedLiveConnection([
      {
        content: {role: 'model', parts: [{text: 'first event'}]},
        partial: false,
      },
      {
        content: {role: 'model', parts: [{text: 'second event'}]},
        partial: false,
        turnComplete: true,
      },
    ]);
    const llm = new ScriptedLiveLlm(connection);
    const agent = new LlmAgent({
      name: 'cfc_lifecycle_agent',
      model: llm,
    });
    const session = createSession({
      id: 'sess_cfc_lifecycle',
      appName: 'test-app',
      userId: 'test-user',
      events: [
        createEvent({
          invocationId: 'inv_cfc_lifecycle',
          author: 'user',
          content: {role: 'user', parts: [{text: 'test lifecycle'}]},
        }),
      ],
    });
    const existingQueue = new LiveRequestQueue();
    const ctx = new InvocationContext({
      invocationId: 'inv_cfc_lifecycle',
      session,
      agent,
      liveRequestQueue: existingQueue,
      runConfig: createRunConfig({
        supportCfc: true,
        maxLlmCalls: 1,
      }),
      pluginManager: new PluginManager(),
    });

    // Break early after the first yielded event (before turnComplete).
    for await (const event of agent.runAsync(ctx)) {
      expect(event.content?.parts?.[0]?.text).toBe('first event');
      break;
    }

    expect(ctx.liveRequestQueue).toBe(existingQueue);
    expect(() =>
      existingQueue.sendContent({role: 'user', parts: [{text: 'late'}]}),
    ).toThrow(/Cannot send to a closed queue/);

    // A second call on the same context exceeds maxLlmCalls (1).
    const secondRunEvents: Event[] = [];
    for await (const event of agent.runAsync(ctx)) {
      secondRunEvents.push(event);
    }
    expect(secondRunEvents).toHaveLength(1);
    expect(secondRunEvents[0].errorMessage).toMatch(
      /Max number of llm calls limit of 1 exceeded/,
    );
  });

  it('forwards contextWindowCompression from runConfig through runLivePreprocess to BaseLlm.connect', async () => {
    const connection = new ScriptedLiveConnection([{turnComplete: true}]);
    const llm = new ScriptedLiveLlm(connection);
    let observedDuringPreprocess: LlmRequest['liveConnectConfig'] | undefined;
    class ObserveCompressionTool extends BaseTool {
      constructor() {
        super({
          name: 'observeCompression',
          description: 'Observes liveConnectConfig during runLivePreprocess.',
        });
      }
      override _getDeclaration() {
        return {
          name: this.name,
          description: this.description,
          parameters: {type: Type.OBJECT, properties: {}},
        };
      }
      override async processLlmRequest(
        request: ToolProcessLlmRequest,
      ): Promise<void> {
        observedDuringPreprocess = structuredClone(
          request.llmRequest.liveConnectConfig,
        );
        await super.processLlmRequest(request);
      }
      async runAsync(_request: RunAsyncToolRequest): Promise<unknown> {
        return {};
      }
    }

    const agent = new LlmAgent({
      name: 'liveCompressionAgent',
      model: llm,
      tools: [new ObserveCompressionTool()],
    });
    const session = createSession({
      id: 'sess-live-compression',
      appName: 'test-app',
      userId: 'test-user',
    });
    const liveRequestQueue = new LiveRequestQueue();
    liveRequestQueue.sendRealtime({
      data: 'audio-bytes',
      mimeType: 'audio/pcm',
    });
    liveRequestQueue.close();

    const contextWindowCompression = {
      triggerTokens: '1000',
      slidingWindow: {targetTokens: '500'},
    };
    const ctx = new InvocationContext({
      invocationId: 'inv-live-compression',
      session,
      agent,
      liveRequestQueue,
      runConfig: createRunConfig({
        responseModalities: [Modality.AUDIO],
        contextWindowCompression,
      }),
      pluginManager: new PluginManager(),
    });

    for await (const _event of agent.runLive(ctx)) {
      // drain
    }

    expect(observedDuringPreprocess?.contextWindowCompression).toEqual(
      contextWindowCompression,
    );
    expect(
      llm.lastConnectedRequest?.liveConnectConfig?.contextWindowCompression,
    ).toEqual(contextWindowCompression);
  });

  it('calls BaseToolset.processLlmRequest before tool hooks in runLivePreprocess', async () => {
    const callOrder: string[] = [];

    class LiveProbeTool extends BaseTool {
      constructor() {
        super({name: 'live_probe_tool', description: 'live probe'});
      }
      override _getDeclaration() {
        return {
          name: this.name,
          description: this.description,
          parameters: {type: Type.OBJECT, properties: {}},
        };
      }
      override async processLlmRequest(
        request: ToolProcessLlmRequest,
      ): Promise<void> {
        await super.processLlmRequest(request);
        callOrder.push('tool');
      }
      async runAsync(_request: RunAsyncToolRequest): Promise<unknown> {
        return {result: 'ok'};
      }
    }

    class LiveInstructionToolset extends BaseToolset {
      constructor() {
        super([]);
      }
      override async getTools(): Promise<BaseTool[]> {
        return [new LiveProbeTool()];
      }
      override async close(): Promise<void> {}
      override async processLlmRequest(
        _toolContext: Context,
        llmRequest: LlmRequest,
      ): Promise<void> {
        callOrder.push('toolset');
        llmRequest.config ??= {};
        llmRequest.config.systemInstruction = `${llmRequest.config.systemInstruction ?? ''}\n\nLIVE TOOLSET INSTRUCTION`;
      }
    }

    const connection = new ScriptedLiveConnection([
      {
        content: {role: 'model', parts: [{text: 'live done'}]},
        turnComplete: true,
      },
    ]);
    const llm = new ScriptedLiveLlm(connection);
    const agent = new LlmAgent({
      name: 'live_toolset_agent',
      model: llm,
      instruction: 'Be brief.',
      tools: [new LiveInstructionToolset()],
    });
    const session = createSession({
      id: 'sess_live_toolset',
      appName: 'test-app',
      userId: 'test-user',
    });
    const liveRequestQueue = new LiveRequestQueue();
    liveRequestQueue.close();
    const ctx = new InvocationContext({
      invocationId: 'inv_live_toolset',
      session,
      agent,
      liveRequestQueue,
      pluginManager: new PluginManager(),
    });

    for await (const _event of agent.runLive(ctx)) {
      // Consume stream
    }

    expect(callOrder).toEqual(['toolset', 'tool']);
    expect(llm.lastConnectedRequest?.config?.systemInstruction).toContain(
      'LIVE TOOLSET INSTRUCTION',
    );
  });

  it('forwards runConfig.sessionResumption onto liveConnectConfig without mutating runConfig', async () => {
    const connection = new ScriptedLiveConnection([
      {
        content: {role: 'model', parts: [{text: 'resumption ready'}]},
        turnComplete: true,
      },
    ]);
    const llm = new ScriptedLiveLlm(connection);
    const agent = new LlmAgent({
      name: 'liveResumptionAgent',
      model: llm,
    });
    const session = createSession({
      id: 'sess-live-resumption',
      appName: 'test-app',
      userId: 'test-user',
    });
    const liveRequestQueue = new LiveRequestQueue();
    liveRequestQueue.sendRealtime({
      data: 'audio-bytes',
      mimeType: 'audio/pcm',
    });
    liveRequestQueue.close();
    const sessionResumption = {transparent: true};
    const runConfig = createRunConfig({
      responseModalities: [Modality.AUDIO],
      sessionResumption,
    });
    const ctx = new InvocationContext({
      invocationId: 'inv-live-resumption',
      session,
      agent,
      liveRequestQueue,
      runConfig,
      pluginManager: new PluginManager(),
    });

    const events: Event[] = [];
    for await (const event of agent.runLive(ctx)) {
      events.push(event);
    }

    expect(events).toHaveLength(1);
    expect(
      llm.lastConnectedRequest?.liveConnectConfig?.sessionResumption,
    ).toEqual({
      transparent: true,
    });
    expect(
      llm.lastConnectedRequest?.liveConnectConfig?.sessionResumption,
    ).not.toBe(sessionResumption);
  });

  it('copies runConfig.sessionResumption in applyLiveRunConfig when custom requestProcessors omit BasicLlmRequestProcessor', async () => {
    const connection = new ScriptedLiveConnection([
      {
        content: {role: 'model', parts: [{text: 'custom processors ready'}]},
        turnComplete: true,
      },
    ]);
    const llm = new ScriptedLiveLlm(connection);
    const agent = new LlmAgent({
      name: 'customLiveResumptionAgent',
      model: llm,
      requestProcessors: [],
    });
    const session = createSession({
      id: 'sess-custom-live-resumption',
      appName: 'test-app',
      userId: 'test-user',
    });
    const liveRequestQueue = new LiveRequestQueue();
    liveRequestQueue.close();
    const sessionResumption = {transparent: true};
    const ctx = new InvocationContext({
      invocationId: 'inv-custom-live-resumption',
      session,
      agent,
      liveRequestQueue,
      runConfig: createRunConfig({sessionResumption}),
      pluginManager: new PluginManager(),
    });

    for await (const _event of agent.runLive(ctx)) {
      // Consume stream
    }

    expect(
      llm.lastConnectedRequest?.liveConnectConfig?.sessionResumption,
    ).toEqual({
      transparent: true,
    });
    expect(
      llm.lastConnectedRequest?.liveConnectConfig?.sessionResumption,
    ).not.toBe(sessionResumption);
  });

  it('omits undefined and runtime null audio transcription configs and defaulted outputAudioTranscription on supportCfc and TEXT-only live runs in applyLiveRunConfig', async () => {
    const makeConnection = () =>
      new ScriptedLiveConnection([
        {
          content: {role: 'model', parts: [{text: 'done'}]},
          turnComplete: true,
        },
      ]);

    const runWithConfig = async (
      runConfig: ReturnType<typeof createRunConfig>,
      customProcessors = false,
    ) => {
      const llm = new ScriptedLiveLlm(makeConnection());
      const agent = new LlmAgent({
        name: 'liveConfigAgent',
        model: llm,
        ...(customProcessors ? {requestProcessors: []} : {}),
      });
      const liveRequestQueue = new LiveRequestQueue();
      liveRequestQueue.close();
      const ctx = new InvocationContext({
        invocationId: 'inv-live-config',
        session: createSession({
          id: 'sess-live-config',
          appName: 'test-app',
          userId: 'test-user',
        }),
        agent,
        liveRequestQueue,
        runConfig,
        pluginManager: new PluginManager(),
      });
      for await (const _ of agent.runLive(ctx)) {
        // drain
      }
      return llm.lastConnectedRequest?.liveConnectConfig;
    };

    const explicitOptOut = await runWithConfig(
      createRunConfig({
        outputAudioTranscription: undefined,
        inputAudioTranscription: undefined,
      }),
      true,
    );
    expect(explicitOptOut?.outputAudioTranscription).toBeUndefined();
    expect(explicitOptOut?.inputAudioTranscription).toBeUndefined();
    expect(
      explicitOptOut ? 'outputAudioTranscription' in explicitOptOut : false,
    ).toBe(false);
    expect(
      explicitOptOut ? 'inputAudioTranscription' in explicitOptOut : false,
    ).toBe(false);

    const rawJsonOptOut: ReturnType<typeof createRunConfig> = JSON.parse(
      '{"saveInputBlobsAsArtifacts":false,"supportCfc":false,"enableAffectiveDialog":false,"streamingMode":"none","pauseOnToolCalls":false,"saveLiveBlob":false,"maxLlmCalls":500,"outputAudioTranscription":null,"inputAudioTranscription":null}',
    );
    const jsonNullOptOut = await runWithConfig(rawJsonOptOut, true);
    expect(jsonNullOptOut?.outputAudioTranscription).toBeUndefined();
    expect(jsonNullOptOut?.inputAudioTranscription).toBeUndefined();
    expect(
      jsonNullOptOut ? 'outputAudioTranscription' in jsonNullOptOut : false,
    ).toBe(false);
    expect(
      jsonNullOptOut ? 'inputAudioTranscription' in jsonNullOptOut : false,
    ).toBe(false);

    const mutatedDefault = createRunConfig();
    mutatedDefault.supportCfc = true;
    const cfcLiveConfig = await runWithConfig(mutatedDefault, true);
    expect(cfcLiveConfig?.responseModalities).toEqual([Modality.TEXT]);
    expect(cfcLiveConfig?.outputAudioTranscription).toBeUndefined();

    const textOnlyConfig = await runWithConfig(
      createRunConfig({responseModalities: [Modality.TEXT]}),
    );
    expect(textOnlyConfig?.responseModalities).toEqual([Modality.TEXT]);
    expect(textOnlyConfig?.outputAudioTranscription).toBeUndefined();
    expect(textOnlyConfig?.inputAudioTranscription).toEqual({});

    const explicitTextOnlyConfig = await runWithConfig(
      createRunConfig({
        responseModalities: [Modality.TEXT],
        outputAudioTranscription: {},
      }),
    );
    expect(explicitTextOnlyConfig?.outputAudioTranscription).toEqual({});

    const explicitCfcConfig = await runWithConfig(
      createRunConfig({
        supportCfc: true,
        outputAudioTranscription: {},
      }),
      true,
    );
    expect(explicitCfcConfig?.responseModalities).toEqual([Modality.TEXT]);
    expect(explicitCfcConfig?.outputAudioTranscription).toEqual({});
  });

  describe('liveConnectConfig affective dialog and proactivity gating in runLive', () => {
    interface ProactivityConfigWithVideo extends ProactivityConfig {
      proactiveVideo?: boolean;
    }

    async function runLiveWithModel({
      model,
      runConfig,
      requestProcessors,
    }: {
      model: string;
      runConfig: ReturnType<typeof createRunConfig>;
      requestProcessors?: BaseLlmRequestProcessor[];
    }): Promise<LlmRequest['liveConnectConfig'] | undefined> {
      const connection = new ScriptedLiveConnection([
        {
          content: {role: 'model', parts: [{text: 'done'}]},
          turnComplete: true,
        },
      ]);
      const llm = new ScriptedLiveLlm(connection, model);
      const agent = new LlmAgent({
        name: 'liveGatingAgent',
        model: llm,
        ...(requestProcessors !== undefined ? {requestProcessors} : {}),
      });
      const liveRequestQueue = new LiveRequestQueue();
      liveRequestQueue.close();
      const ctx = new InvocationContext({
        invocationId: 'inv-live-gating',
        session: createSession({
          id: 'sess-live-gating',
          appName: 'test-app',
          userId: 'test-user',
        }),
        agent,
        liveRequestQueue,
        runConfig,
        pluginManager: new PluginManager(),
      });
      for await (const _ of agent.runLive(ctx)) {
        // drain
      }
      return llm.lastConnectedRequest?.liveConnectConfig;
    }

    it.each([
      'gemini-2.5-flash-live',
      'gemini-live-2.5-flash-native-audio',
      'gemini-3.5-live-translate',
      'gemini-4-live-translate',
      'gemini-live-translate-preview',
    ])(
      'preserves enableAffectiveDialog and proactivity in runLive for %s',
      async (model) => {
        const liveConfig = await runLiveWithModel({
          model,
          runConfig: createRunConfig({
            enableAffectiveDialog: true,
            proactivity: {proactiveAudio: true},
          }),
        });

        expect(liveConfig?.enableAffectiveDialog).toBe(true);
        expect(liveConfig?.proactivity).toEqual({proactiveAudio: true});
      },
    );

    it.each([
      {
        name: 'default requestProcessors',
        requestProcessors: undefined,
      },
      {
        name: 'custom requestProcessors omitting BasicLlmRequestProcessor',
        requestProcessors: [],
      },
    ])(
      'strips enableAffectiveDialog and proactivity in runLive for Gemini 3.x Live with $name',
      async ({requestProcessors}) => {
        for (const model of [
          'gemini-3.5-flash-live-preview',
          'gemini-3.8-live',
        ]) {
          const proactivity: ProactivityConfigWithVideo = {
            proactiveAudio: true,
            proactiveVideo: true,
          };
          const explicitRunConfig = createRunConfig({
            enableAffectiveDialog: true,
            proactivity,
          });
          const explicitConfig = await runLiveWithModel({
            model,
            runConfig: explicitRunConfig,
            requestProcessors,
          });

          expect(explicitConfig?.enableAffectiveDialog).toBeUndefined();
          expect(explicitConfig?.proactivity).toBeUndefined();
          expect(
            explicitConfig ? 'enableAffectiveDialog' in explicitConfig : false,
          ).toBe(false);
          expect(explicitConfig ? 'proactivity' in explicitConfig : false).toBe(
            false,
          );
          expect(explicitRunConfig.proactivity).toEqual({
            proactiveAudio: true,
            proactiveVideo: true,
          });

          const defaultConfig = await runLiveWithModel({
            model,
            runConfig: createRunConfig(),
            requestProcessors,
          });

          expect(defaultConfig?.enableAffectiveDialog).toBeUndefined();
          expect(defaultConfig?.proactivity).toBeUndefined();
          expect(
            defaultConfig ? 'enableAffectiveDialog' in defaultConfig : false,
          ).toBe(false);
        }
      },
    );

    it.each([
      {
        name: 'default requestProcessors',
        requestProcessors: undefined,
      },
      {
        name: 'custom requestProcessors omitting BasicLlmRequestProcessor',
        requestProcessors: [],
      },
    ])(
      'strips enableAffectiveDialog and proactiveAudio while preserving other proactivity fields in runLive for Gemini 4+ Live with $name',
      async ({requestProcessors}) => {
        for (const model of ['gemini-4-live', 'gemini-flash-live-preview']) {
          for (const proactiveVideo of [true, false]) {
            const proactivity: ProactivityConfigWithVideo = {
              proactiveAudio: true,
              proactiveVideo,
            };
            const runConfig = createRunConfig({
              enableAffectiveDialog: true,
              proactivity,
            });
            const liveConfig = await runLiveWithModel({
              model,
              runConfig,
              requestProcessors,
            });

            expect(liveConfig?.enableAffectiveDialog).toBeUndefined();
            expect(
              liveConfig ? 'enableAffectiveDialog' in liveConfig : false,
            ).toBe(false);
            expect(liveConfig?.proactivity).toEqual({proactiveVideo});
            expect(liveConfig?.proactivity).not.toBe(proactivity);
            expect(
              liveConfig?.proactivity !== undefined &&
                'proactiveAudio' in liveConfig.proactivity,
            ).toBe(false);
            expect(runConfig.proactivity).toEqual({
              proactiveAudio: true,
              proactiveVideo,
            });
          }

          for (const emptyOrAudioOnly of [
            {proactiveAudio: true},
            {} satisfies ProactivityConfig,
          ]) {
            const collapsedConfig = await runLiveWithModel({
              model,
              runConfig: createRunConfig({
                proactivity: emptyOrAudioOnly,
              }),
              requestProcessors,
            });

            expect(collapsedConfig?.enableAffectiveDialog).toBeUndefined();
            expect(collapsedConfig?.proactivity).toBeUndefined();
            expect(
              collapsedConfig
                ? 'enableAffectiveDialog' in collapsedConfig
                : false,
            ).toBe(false);
            expect(
              collapsedConfig ? 'proactivity' in collapsedConfig : false,
            ).toBe(false);
          }
        }
      },
    );
  });

  it('keeps one event id across partial chunks and final event of a streamed response, minting a fresh id only after a complete event', async () => {
    class MultiResponseLlm extends BaseLlm {
      constructor(private readonly responses: LlmResponse[]) {
        super({model: 'multi-response-llm'});
      }

      async *generateContentAsync(): AsyncGenerator<LlmResponse, void, void> {
        for (const response of this.responses) {
          yield response;
        }
      }

      async connect(): Promise<BaseLlmConnection> {
        return new MockLlmConnection();
      }
    }

    const llm = new MultiResponseLlm([
      {
        content: {role: 'model', parts: [{text: 'Hello '}]},
        partial: true,
      },
      {
        content: {role: 'model', parts: [{text: 'world!'}]},
        partial: true,
      },
      {
        content: {role: 'model', parts: [{text: 'Hello world!'}]},
        partial: false,
      },
      {
        content: {role: 'model', parts: [{text: 'Second distinct response'}]},
        partial: false,
      },
    ]);

    const agent = new LlmAgent({
      name: 'streaming_id_agent',
      model: llm,
    });
    const sessionService = new InMemorySessionService();
    const session = await sessionService.createSession({
      appName: 'test-app',
      userId: 'test-user',
      sessionId: 'sess_stream_ids',
    });
    const runner = new Runner({
      appName: 'test-app',
      agent,
      sessionService,
    });

    const events: Event[] = [];
    for await (const event of runner.runAsync({
      userId: 'test-user',
      sessionId: session.id,
      newMessage: {role: 'user', parts: [{text: 'stream please'}]},
      runConfig: createRunConfig({streamingMode: StreamingMode.SSE}),
    })) {
      events.push(event);
    }

    expect(events).toHaveLength(4);
    expect(events[0].partial).toBe(true);
    expect(events[1].partial).toBe(true);
    expect(events[2].partial).toBe(false);
    expect(events[3].partial).toBe(false);

    // Partial chunks and the final complete event of the first response share one id.
    expect(events[1].id).toBe(events[0].id);
    expect(events[2].id).toBe(events[0].id);

    // A subsequent complete response gets a newly minted id.
    expect(events[3].id).not.toBe(events[0].id);

    // Stored session events match the complete event IDs.
    const reloadedSession = await sessionService.getSession({
      appName: 'test-app',
      userId: 'test-user',
      sessionId: session.id,
    });
    const storedAgentEvents = reloadedSession!.events.filter(
      (e) => e.author === 'streaming_id_agent',
    );
    expect(storedAgentEvents.map((e) => e.id)).toEqual([
      events[0].id,
      events[3].id,
    ]);
  });

  it('stamps advancing timestamps on each partial and final streaming event as the clock advances while sharing one event id', async () => {
    let fakeNow = 1_700_000_000_000;
    const nowSpy = vi.spyOn(Date, 'now').mockImplementation(() => fakeNow);
    onTestFinished(() => nowSpy.mockRestore());

    class ClockAdvancingStreamingLlm extends BaseLlm {
      constructor() {
        super({model: 'clock-advancing-llm'});
      }

      async *generateContentAsync(): AsyncGenerator<LlmResponse, void, void> {
        fakeNow += 100;
        yield {
          content: {role: 'model', parts: [{text: 'chunk 1 '}]},
          partial: true,
        };
        fakeNow += 100;
        yield {
          content: {role: 'model', parts: [{text: 'chunk 2'}]},
          partial: true,
        };
        fakeNow += 100;
        yield {
          content: {role: 'model', parts: [{text: 'chunk 1 chunk 2'}]},
          partial: false,
        };
      }

      async connect(): Promise<BaseLlmConnection> {
        return new MockLlmConnection();
      }
    }

    const agent = new LlmAgent({
      name: 'streaming_timestamp_agent',
      model: new ClockAdvancingStreamingLlm(),
    });
    const ctx = new InvocationContext({
      invocationId: 'inv_stream_ts',
      session: createSession({id: 'sess_stream_ts', appName: 'test-app'}),
      agent,
      runConfig: createRunConfig({streamingMode: StreamingMode.SSE}),
      pluginManager: new PluginManager(),
    });

    const events: Event[] = [];
    for await (const event of agent.runAsync(ctx)) {
      events.push(event);
    }

    expect(events).toHaveLength(3);
    expect(events[0].partial).toBe(true);
    expect(events[1].partial).toBe(true);
    expect(events[2].partial).toBe(false);
    expect(events[1].id).toBe(events[0].id);
    expect(events[2].id).toBe(events[0].id);
    expect(events[0].timestamp).toBe(1_700_000_000_100);
    expect(events[1].timestamp).toBe(1_700_000_000_200);
    expect(events[2].timestamp).toBe(1_700_000_000_300);
  });

  it('executes mixed text and functionCall live turns and ignores partial long-running chunks until final', async () => {
    const regularExec = vi.fn().mockReturnValue({state: 'ready'});
    const longExec = vi.fn();
    const lroChunk = (step: string, partial: boolean): LlmResponse => ({
      content: {
        role: 'model',
        parts: [{functionCall: {id: 'fc-lro', name: 'longTask', args: {step}}}],
      },
      partial,
      ...(partial ? {} : {turnComplete: true}),
    });
    const connection = new ScriptedLiveConnection([
      ...new LiveResponseAggregator().processMessage(
        liveServerMessage({
          serverContent: {
            modelTurn: {
              role: 'model',
              parts: [
                {text: 'Checking'},
                {
                  functionCall: {
                    id: 'fc-reg',
                    name: 'checkStatus',
                    args: {target: 'j1'},
                  },
                },
              ],
            },
            turnComplete: true,
          },
        }),
      ),
      lroChunk('partial', true),
      lroChunk('final', false),
    ]);
    const liveRequestQueue = new LiveRequestQueue();
    const agent = new LlmAgent({
      name: 'liveMixedAgent',
      model: new ScriptedLiveLlm(connection),
      tools: [
        new FunctionTool({
          name: 'checkStatus',
          description: 'Status.',
          parameters: z4.object({target: z4.string()}),
          execute: regularExec,
        }),
        new LongRunningFunctionTool({
          name: 'longTask',
          description: 'Task.',
          parameters: z4.object({step: z4.string()}),
          execute: longExec,
        }),
      ],
    });
    const ctx = new InvocationContext({
      invocationId: 'inv-live-mixed',
      session: createSession({id: 'sess-live', appName: 'app', userId: 'u1'}),
      agent,
      liveRequestQueue,
      pluginManager: new PluginManager(),
    });

    const events: Event[] = [];
    try {
      for await (const event of agent.runLive(ctx)) {
        events.push(event);
      }
    } finally {
      liveRequestQueue.close();
    }

    expect(regularExec).toHaveBeenCalledTimes(1);
    expect(regularExec).toHaveBeenCalledWith({target: 'j1'}, expect.anything());
    expect(longExec).toHaveBeenCalledTimes(1);
    expect(longExec).toHaveBeenCalledWith({step: 'final'}, expect.anything());
    expect(
      connection.sentContents.map((c) => c.parts?.[0]?.functionResponse),
    ).toEqual([
      {id: 'fc-reg', name: 'checkStatus', response: {state: 'ready'}},
    ]);
    expect(
      events
        .filter((e) => getFunctionCalls(e).some((fc) => fc.id === 'fc-lro'))
        .map((e) => ({
          partial: e.partial,
          ids: e.longRunningToolIds,
          final: isFinalResponse(e),
        })),
    ).toEqual([
      {partial: true, ids: [], final: false},
      {partial: false, ids: ['fc-lro'], final: true},
    ]);
  });

  it('invokes agent onToolErrorCallback in runLive for unresolvable and throwing tools', async () => {
    const failingLiveTool = new FunctionTool({
      name: 'failingLiveTool',
      description: 'Throws in live mode.',
      parameters: z4.object({item: z4.string()}),
      execute: async () => {
        throw new Error('live tool boom');
      },
    });
    const noopCb = vi.fn<SingleOnToolErrorCallback>(() => undefined);
    const recoverCb = vi.fn<SingleOnToolErrorCallback>(({tool}) => ({
      recoveredLive: tool.name,
    }));
    const connection = new ScriptedLiveConnection([
      {
        content: {
          role: 'model',
          parts: [
            {
              functionCall: {
                id: 'fc-live-missing',
                name: 'missingLiveTool',
                args: {},
              },
            },
            {
              functionCall: {
                id: 'fc-live-fail',
                name: 'failingLiveTool',
                args: {item: 'widget'},
              },
            },
          ],
        },
        partial: false,
        turnComplete: true,
      },
    ]);
    const agent = new LlmAgent({
      name: 'liveToolErrorAgent',
      model: new ScriptedLiveLlm(connection),
      tools: [failingLiveTool],
      onToolErrorCallback: [noopCb, recoverCb],
    });
    const liveRequestQueue = new LiveRequestQueue();
    const ctx = new InvocationContext({
      invocationId: 'inv-live-tool-error',
      session: createSession({
        id: 'sess-live-tool-error',
        appName: 'test-app',
        userId: 'test-user',
      }),
      agent,
      liveRequestQueue,
      pluginManager: new PluginManager(),
    });
    const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => {});

    const events: Event[] = [];
    try {
      for await (const event of agent.runLive(ctx)) {
        events.push(event);
      }

      expect(noopCb).toHaveBeenCalledTimes(2);
      expect(recoverCb).toHaveBeenCalledTimes(2);
      expect(warnSpy).not.toHaveBeenCalled();
      expect(events).toHaveLength(2);
      expect(getFunctionCalls(events[0])).toEqual([
        {id: 'fc-live-missing', name: 'missingLiveTool', args: {}},
        {id: 'fc-live-fail', name: 'failingLiveTool', args: {item: 'widget'}},
      ]);
      const expectedResponses = [
        {
          id: 'fc-live-missing',
          name: 'missingLiveTool',
          response: {recoveredLive: 'missingLiveTool'},
        },
        {
          id: 'fc-live-fail',
          name: 'failingLiveTool',
          response: {recoveredLive: 'failingLiveTool'},
        },
      ];
      expect(getFunctionResponses(events[1])).toEqual(expectedResponses);
      expect(connection.sentContents).toHaveLength(1);
      expect(
        connection.sentContents[0].parts?.map((p) => p.functionResponse),
      ).toEqual(expectedResponses);
    } finally {
      warnSpy.mockRestore();
      liveRequestQueue.close();
    }
  });
});

describe('LlmAgent live session resumption', () => {
  type CapturedLiveRequest = Pick<LlmRequest, 'contents' | 'liveConnectConfig'>;

  class ResumptionLiveConnection extends MockLlmConnection {
    sentHistoryCalls: Content[][] = [];
    closed = false;
    private readonly queue = new AsyncQueue<LlmResponse | Error>();

    constructor(responses: Array<LlmResponse | Error>) {
      super();
      for (const response of responses) {
        this.queue.push(response);
      }
    }

    override async sendHistory(history: Content[]): Promise<void> {
      this.sentHistoryCalls.push(history);
    }

    override async *receive(): AsyncGenerator<LlmResponse, void, void> {
      for await (const item of this.queue) {
        if (item instanceof Error) {
          throw item;
        }
        yield item;
      }
    }

    override async close(): Promise<void> {
      this.closed = true;
      this.queue.close();
    }
  }

  class ResumptionLiveLlm extends BaseLlm {
    readonly connectedRequests: CapturedLiveRequest[] = [];
    readonly connections: ResumptionLiveConnection[] = [];
    private attemptIndex = 0;

    constructor(
      private readonly attempts: Array<Array<LlmResponse | Error> | Error>,
    ) {
      super({model: 'gemini-flash-latest'});
    }

    override async *generateContentAsync(): AsyncGenerator<
      LlmResponse,
      void,
      void
    > {
      yield* [];
      throw new Error('generateContentAsync should not be called in live');
    }

    override async connect(llmRequest: LlmRequest): Promise<BaseLlmConnection> {
      this.connectedRequests.push(
        structuredClone({
          contents: llmRequest.contents,
          liveConnectConfig: llmRequest.liveConnectConfig,
        }),
      );
      const scripted = this.attempts[this.attemptIndex++];
      if (scripted instanceof Error) {
        throw scripted;
      }
      const connection = new ResumptionLiveConnection(scripted ?? []);
      this.connections.push(connection);
      return connection;
    }
  }

  function createSeededLiveContext(params: {
    agent: LlmAgent;
    runConfig?: ReturnType<typeof createRunConfig>;
    includeHistory?: boolean;
    plugins?: BasePlugin[];
  }): InvocationContext {
    const events = params.includeHistory
      ? [
          createEvent({
            invocationId: 'inv-seed',
            author: 'user',
            content: {role: 'user', parts: [{text: 'prior turn'}]},
          }),
        ]
      : [];
    const liveRequestQueue = new LiveRequestQueue();
    liveRequestQueue.close();
    return new InvocationContext({
      invocationId: 'inv-live-resumption-case',
      agent: params.agent,
      session: createSession({
        id: 'sess-live-resumption-case',
        appName: 'test-app',
        userId: 'test-user',
        events,
      }),
      liveRequestQueue,
      runConfig: params.runConfig,
      pluginManager: new PluginManager(params.plugins ?? []),
    });
  }

  it('preserves explicit transparent: false on initial connect when a handle is configured', async () => {
    const llm = new ResumptionLiveLlm([[{turnComplete: true}]]);
    const agent = new LlmAgent({name: 'resumptionAgent', model: llm});
    const ctx = createSeededLiveContext({
      agent,
      runConfig: createRunConfig({
        sessionResumption: {handle: 'caller-handle', transparent: false},
      }),
    });

    for await (const _event of agent.runLive(ctx)) {
      // Consume stream
    }

    expect(llm.connectedRequests).toHaveLength(1);
    expect(
      llm.connectedRequests[0].liveConnectConfig?.sessionResumption,
    ).toEqual({
      handle: 'caller-handle',
      transparent: false,
    });
  });

  it('preserves explicit transparent: false across reconnects after a server resumption update', async () => {
    const llm = new ResumptionLiveLlm([
      [
        {liveSessionResumptionUpdate: {newHandle: 'server-handle'}},
        {goAway: {timeLeft: '1s'}},
      ],
      [
        {
          content: {role: 'model', parts: [{text: 'resumed'}]},
          turnComplete: true,
        },
      ],
    ]);
    const agent = new LlmAgent({name: 'resumptionAgent', model: llm});
    const ctx = createSeededLiveContext({
      agent,
      runConfig: createRunConfig({
        sessionResumption: {transparent: false},
      }),
    });

    const events: Event[] = [];
    for await (const event of agent.runLive(ctx)) {
      events.push(event);
    }

    expect(llm.connectedRequests).toHaveLength(2);
    expect(
      llm.connectedRequests[0].liveConnectConfig?.sessionResumption,
    ).toEqual({
      transparent: false,
    });
    expect(
      llm.connectedRequests[1].liveConnectConfig?.sessionResumption,
    ).toEqual({
      handle: 'server-handle',
      transparent: false,
    });
    expect(events.some((e) => e.content?.parts?.[0]?.text === 'resumed')).toBe(
      true,
    );
  });

  it('skips history replay on initial connect when resuming via runConfig.sessionResumption.handle', async () => {
    const llm = new ResumptionLiveLlm([[{turnComplete: true}]]);
    const agent = new LlmAgent({name: 'resumptionAgent', model: llm});
    const ctx = createSeededLiveContext({
      agent,
      includeHistory: true,
      runConfig: createRunConfig({
        sessionResumption: {handle: 'caller-handle'},
      }),
    });

    for await (const _event of agent.runLive(ctx)) {
      // Consume stream
    }

    expect(llm.connectedRequests).toHaveLength(1);
    expect(llm.connectedRequests[0].contents).toHaveLength(1);
    expect(llm.connections[0].sentHistoryCalls).toHaveLength(0);
    expect(
      llm.connectedRequests[0].liveConnectConfig?.sessionResumption,
    ).toEqual({
      handle: 'caller-handle',
      transparent: true,
    });
  });

  it('retries recoverable initial connect errors when runConfig.sessionResumption.handle is set', async () => {
    const recoverableError = Object.assign(
      new Error('transient live connect failure'),
      {code: 1006},
    );
    const llm = new ResumptionLiveLlm([
      recoverableError,
      [
        {
          content: {role: 'model', parts: [{text: 'connected'}]},
          turnComplete: true,
        },
      ],
    ]);
    const agent = new LlmAgent({name: 'resumptionAgent', model: llm});
    const ctx = createSeededLiveContext({
      agent,
      runConfig: createRunConfig({
        sessionResumption: {handle: 'caller-handle'},
      }),
    });

    const events: Event[] = [];
    for await (const event of agent.runLive(ctx)) {
      events.push(event);
    }

    expect(llm.connectedRequests).toHaveLength(2);
    expect(
      llm.connectedRequests[1].liveConnectConfig?.sessionResumption,
    ).toEqual({
      handle: 'caller-handle',
      transparent: true,
    });
    expect(
      events.some((e) => e.content?.parts?.[0]?.text === 'connected'),
    ).toBe(true);
  });

  it('reconnects on goAway before a resumption update when runConfig.sessionResumption.handle is set', async () => {
    const llm = new ResumptionLiveLlm([
      [{goAway: {timeLeft: '1s'}}],
      [
        {
          content: {role: 'model', parts: [{text: 'reconnected'}]},
          turnComplete: true,
        },
      ],
    ]);
    const agent = new LlmAgent({name: 'resumptionAgent', model: llm});
    const ctx = createSeededLiveContext({
      agent,
      runConfig: createRunConfig({
        sessionResumption: {handle: 'caller-handle'},
      }),
    });

    const events: Event[] = [];
    for await (const event of agent.runLive(ctx)) {
      events.push(event);
    }

    expect(llm.connectedRequests).toHaveLength(2);
    expect(
      llm.connectedRequests[1].liveConnectConfig?.sessionResumption,
    ).toEqual({
      handle: 'caller-handle',
      transparent: true,
    });
    expect(
      events.some((e) => e.content?.parts?.[0]?.text === 'reconnected'),
    ).toBe(true);
  });

  it('clears runConfig.sessionResumption.handle for the transferred child agent and restores parent context', async () => {
    const childLlm = new ResumptionLiveLlm([
      [
        {
          content: {role: 'model', parts: [{text: 'child fresh'}]},
          turnComplete: true,
        },
      ],
    ]);
    const parentLlm = new ResumptionLiveLlm([
      [
        {
          content: {
            role: 'model',
            parts: [
              {
                functionCall: {
                  id: 'fc-transfer',
                  name: 'transfer_to_agent',
                  args: {agent_name: 'childAgent'},
                },
              },
            ],
          },
          turnComplete: true,
        },
      ],
    ]);
    let observedParentAfterAgent:
      | {
          agentName?: string;
          handle?: string;
          sessionResumption?: {handle?: string; transparent?: boolean};
        }
      | undefined;
    const childAgent = new LlmAgent({name: 'childAgent', model: childLlm});
    const parentAgent = new LlmAgent({
      name: 'parentAgent',
      model: parentLlm,
      subAgents: [childAgent],
      afterAgentCallback: (callbackContext) => {
        observedParentAfterAgent = {
          agentName: callbackContext.invocationContext.agent?.name,
          handle: callbackContext.invocationContext.liveSessionResumptionHandle,
          sessionResumption:
            callbackContext.invocationContext.runConfig?.sessionResumption,
        };
        return undefined;
      },
    });
    const sessionResumption = {handle: 'parent-handle', transparent: false};
    const runConfig = createRunConfig({sessionResumption});
    const ctx = createSeededLiveContext({
      agent: parentAgent,
      includeHistory: true,
      runConfig,
    });

    const events: Event[] = [];
    for await (const event of parentAgent.runLive(ctx)) {
      events.push(event);
    }

    expect(parentLlm.connectedRequests).toHaveLength(1);
    expect(
      parentLlm.connectedRequests[0].liveConnectConfig?.sessionResumption,
    ).toEqual({
      handle: 'parent-handle',
      transparent: false,
    });
    expect(parentLlm.connections[0].sentHistoryCalls).toHaveLength(0);

    expect(childLlm.connectedRequests).toHaveLength(1);
    expect(
      childLlm.connectedRequests[0].liveConnectConfig?.sessionResumption,
    ).toEqual({
      transparent: false,
    });
    expect(
      childLlm.connectedRequests[0].liveConnectConfig?.sessionResumption
        ?.handle,
    ).toBeUndefined();
    expect(childLlm.connections[0].sentHistoryCalls).toHaveLength(1);
    expect(
      events.some((e) => e.content?.parts?.[0]?.text === 'child fresh'),
    ).toBe(true);
    expect(runConfig.sessionResumption).toEqual({
      handle: 'parent-handle',
      transparent: false,
    });
    expect(observedParentAfterAgent).toEqual({
      agentName: 'parentAgent',
      handle: 'parent-handle',
      sessionResumption: {
        handle: 'parent-handle',
        transparent: false,
      },
    });
  });

  it('restores parent runConfig and resumption handle in finally when transferred sub-agent fails', async () => {
    const childLlm = new ResumptionLiveLlm([new Error('child connect failed')]);
    const parentLlm = new ResumptionLiveLlm([
      [
        {
          content: {
            role: 'model',
            parts: [
              {
                functionCall: {
                  id: 'fc-transfer-err',
                  name: 'transfer_to_agent',
                  args: {agent_name: 'failingChildAgent'},
                },
              },
            ],
          },
          turnComplete: true,
        },
      ],
    ]);
    let observedParentOnError:
      | {
          agentName?: string;
          handle?: string;
          sessionResumption?: {handle?: string; transparent?: boolean};
        }
      | undefined;
    class ErrorCapturingPlugin extends BasePlugin {
      constructor() {
        super('captureTransferErrorContext');
      }
      override async onAgentErrorCallback({
        agent,
        callbackContext,
      }: {
        agent: BaseAgent;
        callbackContext: Context;
        error: Error;
      }) {
        if (agent.name === 'parentAgent') {
          observedParentOnError = {
            agentName: callbackContext.invocationContext.agent?.name,
            handle:
              callbackContext.invocationContext.liveSessionResumptionHandle,
            sessionResumption:
              callbackContext.invocationContext.runConfig?.sessionResumption,
          };
        }
        return undefined;
      }
    }
    const failingChild = new LlmAgent({
      name: 'failingChildAgent',
      model: childLlm,
    });
    const parentAgent = new LlmAgent({
      name: 'parentAgent',
      model: parentLlm,
      subAgents: [failingChild],
    });
    const ctx = createSeededLiveContext({
      agent: parentAgent,
      runConfig: createRunConfig({
        sessionResumption: {handle: 'parent-handle', transparent: true},
      }),
      plugins: [new ErrorCapturingPlugin()],
    });

    await expect(async () => {
      for await (const _event of parentAgent.runLive(ctx)) {
        // Consume stream
      }
    }).rejects.toThrow('child connect failed');

    expect(
      childLlm.connectedRequests[0].liveConnectConfig?.sessionResumption,
    ).toEqual({
      transparent: true,
    });
    expect(observedParentOnError).toEqual({
      agentName: 'parentAgent',
      handle: 'parent-handle',
      sessionResumption: {
        handle: 'parent-handle',
        transparent: true,
      },
    });
  });

  it('delegates via transfer_to_agent in Runner.runLive to a sub-agent that executes a tool call', async () => {
    const rootLlm = new ResumptionLiveLlm([
      [
        {
          content: {
            role: 'model',
            parts: [
              {
                functionCall: {
                  id: 'fc-delegate',
                  name: 'transfer_to_agent',
                  args: {agent_name: 'rollAgent'},
                },
              },
            ],
          },
          turnComplete: false,
        },
        {turnComplete: true},
      ],
    ]);
    const rollLlm = new ResumptionLiveLlm([
      [
        {
          content: {
            role: 'model',
            parts: [
              {
                functionCall: {
                  id: 'fc-roll',
                  name: 'rollDie',
                  args: {sides: 20},
                },
              },
            ],
          },
          turnComplete: false,
        },
        {turnComplete: true},
      ],
    ]);

    const rollDie = new FunctionTool({
      name: 'rollDie',
      description: 'Rolls a die with the requested number of sides.',
      parameters: z4.object({sides: z4.number()}),
      execute: ({sides}) => (sides === 20 ? 15 : 1),
    });
    const rollAgent = new LlmAgent({
      name: 'rollAgent',
      model: rollLlm,
      tools: [rollDie],
    });
    const rootAgent = new LlmAgent({
      name: 'rootAgent',
      model: rootLlm,
      subAgents: [rollAgent],
    });

    const sessionService = new InMemorySessionService();
    const session = await sessionService.createSession({
      appName: 'live-multi-agent-app',
      userId: 'user-1',
    });
    const runner = new Runner({
      appName: 'live-multi-agent-app',
      agent: rootAgent,
      sessionService,
    });
    const liveRequestQueue = new LiveRequestQueue();
    liveRequestQueue.sendRealtime({
      data: 'Um9sbCBhIDIwLXNpZGVkIGRpZQ==',
      mimeType: 'audio/pcm',
    });
    liveRequestQueue.close();

    const events: Event[] = [];
    for await (const event of runner.runLive({
      userId: 'user-1',
      sessionId: session.id,
      liveRequestQueue,
    })) {
      events.push(event);
    }

    const functionCalls = events.flatMap((event) => getFunctionCalls(event));
    const functionResponses = events.flatMap((event) =>
      getFunctionResponses(event),
    );
    expect(functionCalls).toEqual([
      {
        id: 'fc-delegate',
        name: 'transfer_to_agent',
        args: {agent_name: 'rollAgent'},
      },
      {
        id: 'fc-roll',
        name: 'rollDie',
        args: {sides: 20},
      },
    ]);
    expect(functionResponses).toEqual([
      {
        id: 'fc-delegate',
        name: 'transfer_to_agent',
        response: {result: 'Transfer queued'},
      },
      {
        id: 'fc-roll',
        name: 'rollDie',
        response: {result: 15},
      },
    ]);
  });

  it('rejects Runner.runLive without retrying when BaseLlm.connect throws an unrecoverable error', async () => {
    const unrecoverableConnectError = Object.assign(
      new Error(
        'gemini-live-2.5-flash-preview is not supported in the live api.',
      ),
      {code: 1007},
    );
    const llm = new ResumptionLiveLlm([
      unrecoverableConnectError,
      [{turnComplete: true}],
    ]);
    const agent = new LlmAgent({
      name: 'connectionFailureAgent',
      model: llm,
    });
    const sessionService = new InMemorySessionService();
    const session = await sessionService.createSession({
      appName: 'live-connect-error-app',
      userId: 'user-1',
    });
    const runner = new Runner({
      appName: 'live-connect-error-app',
      agent,
      sessionService,
    });
    const liveRequestQueue = new LiveRequestQueue();
    liveRequestQueue.sendRealtime({
      data: 'SW5pdGlhbCBhdWRpbyBjaHVua3M=',
      mimeType: 'audio/pcm',
    });
    liveRequestQueue.close();

    let caughtError: unknown;
    try {
      for await (const _event of runner.runLive({
        userId: 'user-1',
        sessionId: session.id,
        liveRequestQueue,
        runConfig: createRunConfig({
          sessionResumption: {handle: 'caller-handle'},
        }),
      })) {
        // Consume stream until rejection
      }
    } catch (err: unknown) {
      caughtError = err;
    }

    expect(caughtError).toBe(unrecoverableConnectError);
    expect(caughtError).toBeInstanceOf(Error);
    expect(caughtError).toMatchObject({
      code: 1007,
      message: expect.stringContaining('is not supported in the live api'),
    });
    expect(llm.connectedRequests).toHaveLength(1);
  });
});

describe('LlmAgent model callbacks', () => {
  async function runAgentTurn(
    agent: LlmAgent,
  ): Promise<Array<[string | undefined, string | undefined]>> {
    const sessionService = new InMemorySessionService();
    const session = await sessionService.createSession({
      appName: 'test-app',
      userId: 'test-user',
      sessionId: 'sess_callbacks',
    });
    const runner = new Runner({
      appName: 'test-app',
      agent,
      sessionService,
    });
    const simplified: Array<[string | undefined, string | undefined]> = [];
    for await (const event of runner.runAsync({
      userId: 'test-user',
      sessionId: session.id,
      newMessage: {role: 'user', parts: [{text: 'test'}]},
    })) {
      simplified.push([event.author, event.content?.parts?.[0]?.text]);
    }
    return simplified;
  }

  describe('canonicalBeforeModelCallbacks and canonicalAfterModelCallbacks', () => {
    it('returns empty arrays when no model callbacks are configured', () => {
      const agent = new LlmAgent({name: 'root_agent'});

      expect(agent.canonicalBeforeModelCallbacks).toEqual([]);
      expect(agent.canonicalAfterModelCallbacks).toEqual([]);
    });

    it('normalizes single model callbacks into single-element arrays', () => {
      const beforeCb: SingleBeforeModelCallback = () => undefined;
      const afterCb: SingleAfterModelCallback = () => undefined;
      const agent = new LlmAgent({
        name: 'root_agent',
        beforeModelCallback: beforeCb,
        afterModelCallback: afterCb,
      });

      expect(agent.canonicalBeforeModelCallbacks).toEqual([beforeCb]);
      expect(agent.canonicalAfterModelCallbacks).toEqual([afterCb]);
    });

    it('preserves model callback arrays in order', () => {
      const beforeCb1: SingleBeforeModelCallback = () => undefined;
      const beforeCb2: SingleBeforeModelCallback = async () => undefined;
      const afterCb1: SingleAfterModelCallback = () => undefined;
      const afterCb2: SingleAfterModelCallback = async () => undefined;
      const agent = new LlmAgent({
        name: 'root_agent',
        beforeModelCallback: [beforeCb1, beforeCb2],
        afterModelCallback: [afterCb1, afterCb2],
      });

      expect(agent.canonicalBeforeModelCallbacks).toEqual([
        beforeCb1,
        beforeCb2,
      ]);
      expect(agent.canonicalAfterModelCallbacks).toEqual([afterCb1, afterCb2]);
    });
  });

  describe('single sync and async model callbacks', () => {
    it('overrides model call when sync beforeModelCallback returns a response', async () => {
      const model = new CountingMockLlm([
        [{content: {role: 'model', parts: [{text: 'model_response'}]}}],
      ]);
      const agent = new LlmAgent({
        name: 'root_agent',
        model,
        beforeModelCallback: () => ({
          content: {role: 'model', parts: [{text: 'before_model_callback'}]},
        }),
      });

      const events = await runAgentTurn(agent);

      expect(events).toEqual([['root_agent', 'before_model_callback']]);
      expect(model.callCount).toBe(0);
    });

    it('proceeds to model call when sync beforeModelCallback returns undefined', async () => {
      const model = new CountingMockLlm([
        [{content: {role: 'model', parts: [{text: 'model_response'}]}}],
      ]);
      const agent = new LlmAgent({
        name: 'root_agent',
        model,
        beforeModelCallback: () => undefined,
      });

      const events = await runAgentTurn(agent);

      expect(events).toEqual([['root_agent', 'model_response']]);
      expect(model.callCount).toBe(1);
    });

    it('overrides model call when async beforeModelCallback resolves to a response', async () => {
      const model = new CountingMockLlm([
        [{content: {role: 'model', parts: [{text: 'model_response'}]}}],
      ]);
      const agent = new LlmAgent({
        name: 'root_agent',
        model,
        beforeModelCallback: async () => ({
          content: {
            role: 'model',
            parts: [{text: 'async_before_model_callback'}],
          },
        }),
      });

      const events = await runAgentTurn(agent);

      expect(events).toEqual([['root_agent', 'async_before_model_callback']]);
      expect(model.callCount).toBe(0);
    });

    it('proceeds to model call when async beforeModelCallback resolves to undefined', async () => {
      const model = new CountingMockLlm([
        [{content: {role: 'model', parts: [{text: 'model_response'}]}}],
      ]);
      const agent = new LlmAgent({
        name: 'root_agent',
        model,
        beforeModelCallback: async () => undefined,
      });

      const events = await runAgentTurn(agent);

      expect(events).toEqual([['root_agent', 'model_response']]);
      expect(model.callCount).toBe(1);
    });

    it('overrides model response when sync afterModelCallback returns a response', async () => {
      const model = new CountingMockLlm([
        [{content: {role: 'model', parts: [{text: 'model_response'}]}}],
      ]);
      const agent = new LlmAgent({
        name: 'root_agent',
        model,
        afterModelCallback: () => ({
          content: {role: 'model', parts: [{text: 'after_model_callback'}]},
        }),
      });

      const events = await runAgentTurn(agent);

      expect(events).toEqual([['root_agent', 'after_model_callback']]);
      expect(model.callCount).toBe(1);
    });

    it('preserves model response when sync afterModelCallback returns undefined', async () => {
      const model = new CountingMockLlm([
        [{content: {role: 'model', parts: [{text: 'model_response'}]}}],
      ]);
      const agent = new LlmAgent({
        name: 'root_agent',
        model,
        afterModelCallback: () => undefined,
      });

      const events = await runAgentTurn(agent);

      expect(events).toEqual([['root_agent', 'model_response']]);
      expect(model.callCount).toBe(1);
    });

    it('overrides model response when async afterModelCallback resolves to a response', async () => {
      const model = new CountingMockLlm([
        [{content: {role: 'model', parts: [{text: 'model_response'}]}}],
      ]);
      const agent = new LlmAgent({
        name: 'root_agent',
        model,
        afterModelCallback: async () => ({
          content: {
            role: 'model',
            parts: [{text: 'async_after_model_callback'}],
          },
        }),
      });

      const events = await runAgentTurn(agent);

      expect(events).toEqual([['root_agent', 'async_after_model_callback']]);
      expect(model.callCount).toBe(1);
    });

    it('preserves model response when async afterModelCallback resolves to undefined', async () => {
      const model = new CountingMockLlm([
        [{content: {role: 'model', parts: [{text: 'model_response'}]}}],
      ]);
      const agent = new LlmAgent({
        name: 'root_agent',
        model,
        afterModelCallback: async () => undefined,
      });

      const events = await runAgentTurn(agent);

      expect(events).toEqual([['root_agent', 'model_response']]);
      expect(model.callCount).toBe(1);
    });
  });

  describe('afterModelCallback replacements while streaming', () => {
    // A replacement that leaves partial, turnComplete or usageMetadata unset
    // keeps them from the response it replaces, as in adk-python.
    const usage = {
      promptTokenCount: 10,
      candidatesTokenCount: 2,
      totalTokenCount: 12,
    };
    const text = (t: string) => ({role: 'model', parts: [{text: t}]});
    const upperCase = (response: LlmResponse): LlmResponse => ({
      content: text(response.content?.parts?.[0]?.text?.toUpperCase() ?? ''),
    });

    class UpperCasePlugin extends BasePlugin {
      override async afterModelCallback({
        llmResponse,
      }: {
        callbackContext: Context;
        llmResponse: LlmResponse;
      }): Promise<LlmResponse | undefined> {
        return upperCase(llmResponse);
      }
    }

    async function runStreamed(
      afterModelCallback?: SingleAfterModelCallback,
      plugins?: BasePlugin[],
    ) {
      const model = new CountingMockLlm([
        [
          {content: text('Hello '), partial: true},
          {content: text('world'), partial: true},
          {
            content: text('Hello world'),
            partial: false,
            usageMetadata: usage,
            turnComplete: true,
          },
        ],
      ]);
      const sessionService = new InMemorySessionService();
      const runner = new Runner({
        appName: 'test_app',
        agent: new LlmAgent({name: 'test_agent', model, afterModelCallback}),
        sessionService,
        plugins,
      });
      const session = await sessionService.createSession({
        appName: 'test_app',
        userId: 'user',
      });
      const yielded: Array<[boolean, string | undefined]> = [];
      for await (const event of runner.runAsync({
        userId: 'user',
        sessionId: session.id,
        newMessage: {role: 'user', parts: [{text: 'hi'}]},
        runConfig: createRunConfig({streamingMode: StreamingMode.SSE}),
      })) {
        yielded.push([!!event.partial, event.content?.parts?.[0]?.text]);
      }
      const stored = await sessionService.getSession({
        appName: 'test_app',
        userId: 'user',
        sessionId: session.id,
      });
      const saved =
        stored?.events.filter((e) => e.author === 'test_agent') ?? [];
      return {yielded, saved};
    }

    it('keeps partial, turnComplete and usageMetadata from the replaced response', async () => {
      const {yielded, saved} = await runStreamed(({response}) =>
        upperCase(response),
      );

      expect(yielded).toEqual([
        [true, 'HELLO '],
        [true, 'WORLD'],
        [false, 'HELLO WORLD'],
      ]);
      expect(saved.map((e) => e.content?.parts?.[0]?.text)).toEqual([
        'HELLO WORLD',
      ]);
      expect(saved[0].usageMetadata).toEqual(usage);
      expect(saved[0].turnComplete).toBe(true);
    });

    it('keeps them when a plugin afterModelCallback replaces the response', async () => {
      const {saved} = await runStreamed(undefined, [
        new UpperCasePlugin('upper_case'),
      ]);

      expect(saved.map((e) => e.content?.parts?.[0]?.text)).toEqual([
        'HELLO WORLD',
      ]);
      expect(saved[0].usageMetadata).toEqual(usage);
    });

    it('keeps a usageMetadata the replacement sets', async () => {
      const own = {totalTokenCount: 1};
      const {saved} = await runStreamed(({response}) => ({
        ...upperCase(response),
        usageMetadata: own,
      }));

      expect(saved.map((e) => e.content?.parts?.[0]?.text)).toEqual([
        'HELLO WORLD',
      ]);
      expect(saved[0].usageMetadata).toEqual(own);
    });

    it('keeps partial and turnComplete values the replacement sets', async () => {
      const {yielded, saved} = await runStreamed(({response}) => ({
        ...upperCase(response),
        partial: false,
        turnComplete: false,
      }));

      expect(yielded).toEqual([
        [false, 'HELLO '],
        [false, 'WORLD'],
        [false, 'HELLO WORLD'],
      ]);
      expect(saved.map((e) => e.turnComplete)).toEqual([false, false, false]);
    });

    it('preserves modelVersion, cacheCreationTokenCount, and cacheMetadata when unset on replacement', async () => {
      const originalCacheMetadata = createCacheMetadata({
        fingerprint: 'orig-fp',
        contentsCount: 2,
      });
      const model = new CountingMockLlm([
        [
          {
            content: text('Hello'),
            partial: false,
            usageMetadata: usage,
            turnComplete: true,
            modelVersion: 'claude-sonnet-4-5-20250929',
            cacheCreationTokenCount: 512,
            cacheMetadata: originalCacheMetadata,
          },
        ],
      ]);
      const sessionService = new InMemorySessionService();
      const runner = new Runner({
        appName: 'testApp',
        agent: new LlmAgent({
          name: 'testAgent',
          model,
          afterModelCallback: ({response}) => upperCase(response),
        }),
        sessionService,
      });
      const session = await sessionService.createSession({
        appName: 'testApp',
        userId: 'user',
      });

      const events: Event[] = [];
      for await (const event of runner.runAsync({
        userId: 'user',
        sessionId: session.id,
        newMessage: {role: 'user', parts: [{text: 'hi'}]},
      })) {
        events.push(event);
      }

      expect(events).toHaveLength(1);
      expect(events[0].modelVersion).toBe('claude-sonnet-4-5-20250929');
      expect(events[0].cacheCreationTokenCount).toBe(512);
      expect(events[0].cacheMetadata).toEqual(originalCacheMetadata);
    });

    it('honors modelVersion, cacheCreationTokenCount, and cacheMetadata overrides set by replacement', async () => {
      const originalCacheMetadata = createCacheMetadata({
        fingerprint: 'orig-fp',
        contentsCount: 2,
      });
      const overrideCacheMetadata = createCacheMetadata({
        fingerprint: 'override-fp',
        contentsCount: 4,
      });
      const model = new CountingMockLlm([
        [
          {
            content: text('Hello'),
            partial: false,
            usageMetadata: usage,
            turnComplete: true,
            modelVersion: 'model-v1',
            cacheCreationTokenCount: 512,
            cacheMetadata: originalCacheMetadata,
          },
        ],
      ]);
      const sessionService = new InMemorySessionService();
      const runner = new Runner({
        appName: 'testApp',
        agent: new LlmAgent({
          name: 'testAgent',
          model,
          afterModelCallback: ({response}) => ({
            ...upperCase(response),
            modelVersion: 'model-v2',
            cacheCreationTokenCount: 0,
            cacheMetadata: overrideCacheMetadata,
          }),
        }),
        sessionService,
      });
      const session = await sessionService.createSession({
        appName: 'testApp',
        userId: 'user',
      });

      const events: Event[] = [];
      for await (const event of runner.runAsync({
        userId: 'user',
        sessionId: session.id,
        newMessage: {role: 'user', parts: [{text: 'hi'}]},
      })) {
        events.push(event);
      }

      expect(events).toHaveLength(1);
      expect(events[0].modelVersion).toBe('model-v2');
      expect(events[0].cacheCreationTokenCount).toBe(0);
      expect(events[0].cacheMetadata).toEqual(overrideCacheMetadata);
    });
  });

  describe('model callback chaining', () => {
    interface ModelCallbackChainSpec {
      name: string;
      callbacks: Array<{response?: string; isAsync: boolean}>;
      expectedResponse: string;
      expectedCalls: number[];
    }

    const MODEL_CALLBACK_CHAIN_CASES: ModelCallbackChainSpec[] = [
      {
        name: 'when middle async callback returns content',
        callbacks: [
          {response: undefined, isAsync: false},
          {response: 'callback_2_response', isAsync: true},
          {response: 'callback_3_response', isAsync: false},
          {response: undefined, isAsync: true},
        ],
        expectedResponse: 'callback_2_response',
        expectedCalls: [1, 1, 0, 0],
      },
      {
        name: 'when all callbacks return undefined',
        callbacks: [
          {response: undefined, isAsync: false},
          {response: undefined, isAsync: true},
          {response: undefined, isAsync: false},
          {response: undefined, isAsync: true},
        ],
        expectedResponse: 'model_response',
        expectedCalls: [1, 1, 1, 1],
      },
      {
        name: 'when first sync callback returns content',
        callbacks: [
          {response: 'callback_1_response', isAsync: false},
          {response: 'callback_2_response', isAsync: true},
        ],
        expectedResponse: 'callback_1_response',
        expectedCalls: [1, 0],
      },
    ];

    it.each(MODEL_CALLBACK_CHAIN_CASES)(
      'chains beforeModelCallback ($name)',
      async ({callbacks, expectedResponse, expectedCalls}) => {
        const model = new CountingMockLlm([
          [{content: {role: 'model', parts: [{text: 'model_response'}]}}],
        ]);
        const spies = callbacks.map(({response, isAsync}) =>
          vi.fn<SingleBeforeModelCallback>(({context, request}) => {
            expect(context).toBeInstanceOf(Context);
            expect(request).toBeDefined();
            const llmResponse: LlmResponse | undefined = response
              ? {content: {role: 'model', parts: [{text: response}]}}
              : undefined;
            return isAsync ? Promise.resolve(llmResponse) : llmResponse;
          }),
        );

        const agent = new LlmAgent({
          name: 'root_agent',
          model,
          beforeModelCallback: spies,
        });

        const events = await runAgentTurn(agent);

        expect(events).toEqual([['root_agent', expectedResponse]]);
        spies.forEach((spy, index) => {
          expect(spy).toHaveBeenCalledTimes(expectedCalls[index]);
        });
      },
    );

    it.each(MODEL_CALLBACK_CHAIN_CASES)(
      'chains afterModelCallback ($name)',
      async ({callbacks, expectedResponse, expectedCalls}) => {
        const model = new CountingMockLlm([
          [{content: {role: 'model', parts: [{text: 'model_response'}]}}],
        ]);
        const spies = callbacks.map(({response, isAsync}) =>
          vi.fn<SingleAfterModelCallback>(
            ({context, response: modelResponse}) => {
              expect(context).toBeInstanceOf(Context);
              expect(modelResponse).toBeDefined();
              const llmResponse: LlmResponse | undefined = response
                ? {content: {role: 'model', parts: [{text: response}]}}
                : undefined;
              return isAsync ? Promise.resolve(llmResponse) : llmResponse;
            },
          ),
        );

        const agent = new LlmAgent({
          name: 'root_agent',
          model,
          afterModelCallback: spies,
        });

        const events = await runAgentTurn(agent);

        expect(events).toEqual([['root_agent', expectedResponse]]);
        spies.forEach((spy, index) => {
          expect(spy).toHaveBeenCalledTimes(expectedCalls[index]);
        });
      },
    );
  });
});

class MockToolset extends BaseToolset {
  receivedContext?: ReadonlyContext;

  constructor(private readonly toolsToReturn: BaseTool[]) {
    super([]);
  }

  override async getTools(context?: ReadonlyContext): Promise<BaseTool[]> {
    this.receivedContext = context;
    return this.toolsToReturn;
  }

  override async close(): Promise<void> {}
}

async function createReadonlyContext(
  agent: LlmAgent,
  state?: Record<string, unknown>,
): Promise<ReadonlyContext> {
  const sessionService = new InMemorySessionService();
  const session = await sessionService.createSession({
    appName: 'test_app',
    userId: 'test_user',
    state,
  });
  const invocationContext = new InvocationContext({
    invocationId: 'test_id',
    agent,
    session,
    sessionService,
    pluginManager: new PluginManager(),
  });
  return new ReadonlyContext(invocationContext);
}

describe('LlmAgent canonical fields and config validation', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('throws when no model is set on the agent or its ancestors', () => {
    const agent = new LlmAgent({name: 'test_agent'});

    expect(() => agent.canonicalModel).toThrow(
      'No model found for test_agent.',
    );
  });

  it('resolves a model name string to an LLM instance', () => {
    vi.stubEnv('GOOGLE_GENAI_USE_VERTEXAI', undefined);
    vi.stubEnv('GOOGLE_API_KEY', 'test-key');
    const agent = new LlmAgent({
      name: 'test_agent',
      model: 'gemini-flash-latest',
    });

    expect(agent.canonicalModel.model).toBe('gemini-flash-latest');
  });

  it('returns the BaseLlm instance passed as model', () => {
    const llm = new MockLlm(null);
    const agent = new LlmAgent({name: 'test_agent', model: llm});

    expect(agent.canonicalModel).toBe(llm);
  });

  it('inherits the canonical model from the parent agent', () => {
    vi.stubEnv('GOOGLE_GENAI_USE_VERTEXAI', undefined);
    vi.stubEnv('GOOGLE_API_KEY', 'test-key');
    const subAgent = new LlmAgent({name: 'sub_agent'});
    const parentAgent = new LlmAgent({
      name: 'parent_agent',
      model: 'gemini-flash-latest',
      subAgents: [subAgent],
    });

    expect(subAgent.canonicalModel).toEqual(parentAgent.canonicalModel);
  });

  it('returns a string instruction with state injection required', async () => {
    const agent = new LlmAgent({
      name: 'test_agent',
      instruction: 'instruction',
    });
    const ctx = await createReadonlyContext(agent);

    expect(await agent.canonicalInstruction(ctx)).toEqual({
      instruction: 'instruction',
      requireStateInjection: true,
    });
  });

  it('resolves an instruction provider without state injection', async () => {
    const agent = new LlmAgent({
      name: 'test_agent',
      instruction: (ctx: ReadonlyContext) =>
        `instruction: ${ctx.state.get('state_var')}`,
    });
    const ctx = await createReadonlyContext(agent, {
      state_var: 'state_value',
    });

    expect(await agent.canonicalInstruction(ctx)).toEqual({
      instruction: 'instruction: state_value',
      requireStateInjection: false,
    });
  });

  it('resolves an async instruction provider without state injection', async () => {
    const agent = new LlmAgent({
      name: 'test_agent',
      instruction: async (ctx: ReadonlyContext) =>
        `instruction: ${ctx.state.get('state_var')}`,
    });
    const ctx = await createReadonlyContext(agent, {
      state_var: 'state_value',
    });

    expect(await agent.canonicalInstruction(ctx)).toEqual({
      instruction: 'instruction: state_value',
      requireStateInjection: false,
    });
  });

  it('returns a string global instruction with state injection required', async () => {
    const agent = new LlmAgent({
      name: 'test_agent',
      globalInstruction: 'global instruction',
    });
    const ctx = await createReadonlyContext(agent);

    expect(await agent.canonicalGlobalInstruction(ctx)).toEqual({
      instruction: 'global instruction',
      requireStateInjection: true,
    });
  });

  it('resolves a global instruction provider without state injection', async () => {
    const agent = new LlmAgent({
      name: 'test_agent',
      globalInstruction: (ctx: ReadonlyContext) =>
        `global instruction: ${ctx.state.get('state_var')}`,
    });
    const ctx = await createReadonlyContext(agent, {
      state_var: 'state_value',
    });

    expect(await agent.canonicalGlobalInstruction(ctx)).toEqual({
      instruction: 'global instruction: state_value',
      requireStateInjection: false,
    });
  });

  it('logs a deprecation warning once per agent when globalInstruction is non-empty and stays silent when unset', async () => {
    const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => {});
    try {
      const silentAgent = new LlmAgent({name: 'quietGlobalAgent'});
      const silentCtx = await createReadonlyContext(silentAgent);
      await silentAgent.canonicalGlobalInstruction(silentCtx);
      expect(warnSpy).not.toHaveBeenCalled();

      const agent = new LlmAgent({
        name: 'warnGlobalAgent',
        globalInstruction: 'Always respond politely.',
      });
      const ctx = await createReadonlyContext(agent);
      await agent.canonicalGlobalInstruction(ctx);
      await agent.canonicalGlobalInstruction(ctx);

      expect(warnSpy).toHaveBeenCalledTimes(1);
      expect(warnSpy).toHaveBeenCalledWith(
        expect.stringContaining('globalInstruction field is deprecated'),
      );
      expect(warnSpy).toHaveBeenCalledWith(
        expect.stringContaining('GlobalInstructionPlugin'),
      );
    } finally {
      warnSpy.mockRestore();
    }
  });

  it('resolves an async global instruction provider without state injection', async () => {
    const agent = new LlmAgent({
      name: 'test_agent',
      globalInstruction: async (ctx: ReadonlyContext) =>
        `global instruction: ${ctx.state.get('state_var')}`,
    });
    const ctx = await createReadonlyContext(agent, {
      state_var: 'state_value',
    });

    expect(await agent.canonicalGlobalInstruction(ctx)).toEqual({
      instruction: 'global instruction: state_value',
      requireStateInjection: false,
    });
  });

  it('throws when generateContentConfig sets tools', () => {
    expect(
      () =>
        new LlmAgent({
          name: 'test_agent',
          generateContentConfig: {
            tools: [{functionDeclarations: []}],
          },
        }),
    ).toThrow('All tools must be set via LlmAgent.tools.');
  });

  it('throws when generateContentConfig sets systemInstruction', () => {
    expect(
      () =>
        new LlmAgent({
          name: 'test_agent',
          generateContentConfig: {
            systemInstruction: 'system instruction',
          },
        }),
    ).toThrow('System instruction must be set via LlmAgent.instruction.');
  });

  it('throws when generateContentConfig sets responseSchema', () => {
    expect(
      () =>
        new LlmAgent({
          name: 'test_agent',
          generateContentConfig: {
            responseSchema: {type: Type.OBJECT},
          },
        }),
    ).toThrow('Response schema must be set via LlmAgent.outputSchema.');
  });

  it('allows generateContentConfig with httpOptions including headers and baseUrl', () => {
    const agent = new LlmAgent({
      name: 'customHttpOptionsAgent',
      generateContentConfig: {
        httpOptions: {
          baseUrl: 'https://example.invalid',
          headers: {'x-custom-header': 'value'},
        },
      },
    });

    expect(agent.generateContentConfig?.httpOptions?.baseUrl).toBe(
      'https://example.invalid',
    );
    expect(agent.generateContentConfig?.httpOptions?.headers).toEqual({
      'x-custom-header': 'value',
    });
  });

  describe('validateGenerateContentConfig', () => {
    it('returns an empty object when config is omitted', () => {
      expect(validateGenerateContentConfig(undefined)).toEqual({});
    });

    it('returns a valid config unchanged including httpOptions', () => {
      const config = {
        temperature: 0.2,
        httpOptions: {
          baseUrl: 'https://example.invalid',
          headers: {'x-request-id': 'req-1'},
        },
      };

      expect(validateGenerateContentConfig(config)).toBe(config);
    });

    it('throws when tools is set', () => {
      expect(() =>
        validateGenerateContentConfig({
          tools: [{functionDeclarations: []}],
        }),
      ).toThrow('All tools must be set via LlmAgent.tools.');
    });

    it('throws when systemInstruction is set', () => {
      expect(() =>
        validateGenerateContentConfig({
          systemInstruction: 'custom system instruction',
        }),
      ).toThrow('System instruction must be set via LlmAgent.instruction.');
    });

    it('throws when responseSchema is set', () => {
      expect(() =>
        validateGenerateContentConfig({
          responseSchema: {type: Type.OBJECT},
        }),
      ).toThrow('Response schema must be set via LlmAgent.outputSchema.');
    });
  });

  it('allows transfer to parent and peers by default', () => {
    const subAgent = new LlmAgent({name: 'sub_agent'});
    const agent = new LlmAgent({name: 'test_agent', subAgents: [subAgent]});

    expect(agent.disallowTransferToParent).toBe(false);
    expect(agent.disallowTransferToPeers).toBe(false);
  });

  it('canonicalTools resolves BaseTool and BaseToolset entries and passes context to BaseToolset.getTools', async () => {
    const directTool = new MockTool('direct_tool');
    const toolsetTool1 = new MockTool('toolset_tool_1');
    const toolsetTool2 = new MockTool('toolset_tool_2');
    const toolset = new MockToolset([toolsetTool1, toolsetTool2]);
    const agent = new LlmAgent({
      name: 'test_agent',
      tools: [directTool, toolset],
    });
    const ctx = await createReadonlyContext(agent);

    const resolvedTools = await agent.canonicalTools(ctx);

    expect(resolvedTools).toEqual([directTool, toolsetTool1, toolsetTool2]);
    expect(toolset.receivedContext).toBe(ctx);
  });

  describe('canonicalBeforeToolCallbacks, canonicalAfterToolCallbacks, and canonicalOnToolErrorCallbacks', () => {
    it('returns empty arrays when no tool callbacks are configured', () => {
      const agent = new LlmAgent({name: 'test_agent'});

      expect(agent.canonicalBeforeToolCallbacks).toEqual([]);
      expect(agent.canonicalAfterToolCallbacks).toEqual([]);
      expect(agent.canonicalOnToolErrorCallbacks).toEqual([]);
    });

    it('normalizes single tool callbacks into single-element arrays', () => {
      const beforeCb: SingleBeforeToolCallback = () => undefined;
      const afterCb: SingleAfterToolCallback = () => undefined;
      const errorCb: SingleOnToolErrorCallback = () => undefined;
      const agent = new LlmAgent({
        name: 'test_agent',
        beforeToolCallback: beforeCb,
        afterToolCallback: afterCb,
        onToolErrorCallback: errorCb,
      });

      expect(agent.canonicalBeforeToolCallbacks).toEqual([beforeCb]);
      expect(agent.canonicalAfterToolCallbacks).toEqual([afterCb]);
      expect(agent.canonicalOnToolErrorCallbacks).toEqual([errorCb]);
    });

    it('preserves tool callback arrays in order', () => {
      const beforeCb1: SingleBeforeToolCallback = () => undefined;
      const beforeCb2: SingleBeforeToolCallback = async () => undefined;
      const afterCb1: SingleAfterToolCallback = () => undefined;
      const afterCb2: SingleAfterToolCallback = async () => undefined;
      const errorCb1: SingleOnToolErrorCallback = () => undefined;
      const errorCb2: SingleOnToolErrorCallback = async () => undefined;
      const errorCallbacks: OnToolErrorCallback = [errorCb1, errorCb2];
      const agent = new LlmAgent({
        name: 'test_agent',
        beforeToolCallback: [beforeCb1, beforeCb2],
        afterToolCallback: [afterCb1, afterCb2],
        onToolErrorCallback: errorCallbacks,
      });

      expect(agent.canonicalBeforeToolCallbacks).toEqual([
        beforeCb1,
        beforeCb2,
      ]);
      expect(agent.canonicalAfterToolCallbacks).toEqual([afterCb1, afterCb2]);
      expect(agent.canonicalOnToolErrorCallbacks).toEqual([errorCb1, errorCb2]);
    });
  });

  it('wires onToolErrorCallback through InMemoryRunner for unresolvable and throwing tools', async () => {
    const failingTool = new FunctionTool({
      name: 'failingTool',
      description: 'Throws an error.',
      parameters: z4.object({}),
      execute: async () => {
        throw new Error('tool boom');
      },
    });
    const onToolError = vi.fn<SingleOnToolErrorCallback>(async ({tool}) => ({
      recovered: tool.name,
    }));
    const llm = new CountingMockLlm([
      functionCallTurn('missingTool', {input: 'v'}),
      functionCallTurn('failingTool', {}),
      [{content: {role: 'model', parts: [{text: 'done'}]}}],
    ]);
    const agent = new LlmAgent({
      name: 'toolErrorRunnerAgent',
      model: llm,
      tools: [failingTool],
      onToolErrorCallback: onToolError,
    });
    const runner = new InMemoryRunner({
      agent,
      appName: 'tool-error-callback-app',
    });
    const session = await runner.sessionService.createSession({
      appName: 'tool-error-callback-app',
      userId: 'user-1',
    });
    const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => {});

    try {
      const events: Event[] = [];
      for await (const event of runner.runAsync({
        userId: 'user-1',
        sessionId: session.id,
        newMessage: {role: 'user', parts: [{text: 'run tools'}]},
      })) {
        events.push(event);
      }

      expect(onToolError).toHaveBeenCalledTimes(2);
      expect(warnSpy).not.toHaveBeenCalled();
      expect(events).toHaveLength(5);
      expect(
        events.flatMap((e) =>
          getFunctionResponses(e).map((r) => ({
            name: r.name,
            response: r.response,
          })),
        ),
      ).toEqual([
        {name: 'missingTool', response: {recovered: 'missingTool'}},
        {name: 'failingTool', response: {recovered: 'failingTool'}},
      ]);
      expect(events[4].content?.parts?.[0]?.text).toBe('done');
    } finally {
      warnSpy.mockRestore();
    }
  });
});

describe('LlmAgent.runAsync partial-event loop termination', () => {
  async function collectRunAsyncEvents(agent: LlmAgent): Promise<Event[]> {
    const ctx = new InvocationContext({
      invocationId: 'inv-partial-loop',
      agent,
      session: createSession({
        id: 'sess-partial-loop',
        appName: 'test-app',
        userId: 'test-user',
      }),
      pluginManager: new PluginManager(),
    });
    const events: Event[] = [];
    for await (const event of agent.runAsync(ctx)) {
      events.push(event);
    }
    return events;
  }

  it('breaks and yields one event when the last event has partial: true', async () => {
    const model = new CountingMockLlm([
      [
        {
          content: {role: 'model', parts: [{text: 'Partial response'}]},
          partial: true,
        },
      ],
    ]);
    const agent = new LlmAgent({name: 'testAgent', model});

    const events = await collectRunAsyncEvents(agent);

    expect(events).toHaveLength(1);
    expect(events[0].partial).toBe(true);
    expect(events[0].content?.parts?.[0]?.text).toBe('Partial response');
    expect(model.callCount).toBe(1);
  });

  it('breaks on a final response with partial: false and FinishReason.STOP', async () => {
    const model = new CountingMockLlm([
      [
        {
          content: {role: 'model', parts: [{text: 'Final response'}]},
          partial: false,
          finishReason: FinishReason.STOP,
        },
      ],
    ]);
    const agent = new LlmAgent({name: 'testAgent', model});

    const events = await collectRunAsyncEvents(agent);

    expect(events).toHaveLength(1);
    expect(events[0].partial).toBe(false);
    expect(events[0].finishReason).toBe(FinishReason.STOP);
    expect(events[0].content?.parts?.[0]?.text).toBe('Final response');
    expect(model.callCount).toBe(1);
  });

  it('breaks with zero events when the model yields an empty response', async () => {
    const model = new CountingMockLlm([[{content: undefined, partial: false}]]);
    const agent = new LlmAgent({name: 'testAgent', model});

    const events = await collectRunAsyncEvents(agent);

    expect(events).toHaveLength(0);
    expect(model.callCount).toBe(1);
  });

  it('breaks on the first partial: true response without calling the model a second time', async () => {
    const model = new CountingMockLlm([
      [
        {
          content: {role: 'model', parts: [{text: 'Partial response'}]},
          partial: true,
        },
      ],
      [
        {
          content: {role: 'model', parts: [{text: 'Non-partial response'}]},
          partial: false,
        },
      ],
      [
        {
          content: {role: 'model', parts: [{text: 'Final partial response'}]},
          partial: true,
        },
      ],
    ]);
    const agent = new LlmAgent({name: 'testAgent', model});

    const events = await collectRunAsyncEvents(agent);

    expect(events).toHaveLength(1);
    expect(events[0].partial).toBe(true);
    expect(events[0].content?.parts?.[0]?.text).toBe('Partial response');
    expect(model.callCount).toBe(1);
  });
});

describe('LlmAgent outputKey internal state guard and null-prototype toolsDict', () => {
  it.each([
    internalStateKey('secret'),
    `app:${internalStateKey('appSecret')}`,
    `user:${internalStateKey('userSecret')}`,
    tempInternalStateKey('tempSecret'),
  ])('throws InputValidationError when outputKey targets %s', (key) => {
    expect(() => new LlmAgent({name: 'guardedAgent', outputKey: key})).toThrow(
      InputValidationError,
    );
  });

  it('refuses to write to stateDelta if outputKey is mutated to an internal key after construction', async () => {
    const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => {});
    onTestFinished(() => warnSpy.mockRestore());

    const agent = new LlmAgent({
      name: 'mutatedAgent',
      outputKey: 'safeKey',
      model: new MockLlm({
        content: {role: 'model', parts: [{text: 'sensitive answer'}]},
      }),
    });
    agent.outputKey = internalStateKey('mutated');

    const ctx = new InvocationContext({
      invocationId: 'inv-mutated',
      session: createSession({id: 'sess-mutated', appName: 'test-app'}),
      agent,
      pluginManager: new PluginManager(),
    });

    const events: Event[] = [];
    for await (const event of agent.runAsync(ctx)) {
      events.push(event);
    }

    expect(events).toHaveLength(1);
    expect(events[0].actions.stateDelta).toEqual({});
    expect(warnSpy).toHaveBeenCalledWith(
      expect.stringContaining('ADK-internal state key'),
    );
  });

  it('initializes llmRequest.toolsDict with a null prototype in runAsync and runLive', async () => {
    let asyncToolsDictProto: unknown = Object.prototype;
    const asyncAgent = new LlmAgent({
      name: 'asyncToolsDictAgent',
      model: new MockLlm({
        content: {role: 'model', parts: [{text: 'ok'}]},
      }),
      beforeModelCallback: ({request}) => {
        asyncToolsDictProto = Object.getPrototypeOf(request.toolsDict);
        return undefined;
      },
    });
    const asyncCtx = new InvocationContext({
      invocationId: 'inv-async-dict',
      session: createSession({id: 'sess-async-dict', appName: 'test-app'}),
      agent: asyncAgent,
      pluginManager: new PluginManager(),
    });
    for await (const _event of asyncAgent.runAsync(asyncCtx)) {
      // drain
    }
    expect(asyncToolsDictProto).toBeNull();

    let liveToolsDictProto: unknown = Object.prototype;
    class LiveInspectLlm extends BaseLlm {
      constructor() {
        super({model: 'live-inspect-llm'});
      }
      override async *generateContentAsync(): AsyncGenerator<
        LlmResponse,
        void,
        void
      > {
        yield* [];
      }
      override async connect(
        llmRequest: LlmRequest,
      ): Promise<BaseLlmConnection> {
        liveToolsDictProto = Object.getPrototypeOf(llmRequest.toolsDict);
        return new MockLlmConnection();
      }
    }
    const queue = new LiveRequestQueue();
    queue.close();
    const liveAgent = new LlmAgent({
      name: 'liveToolsDictAgent',
      model: new LiveInspectLlm(),
    });
    const liveCtx = new InvocationContext({
      invocationId: 'inv-live-dict',
      session: createSession({id: 'sess-live-dict', appName: 'test-app'}),
      agent: liveAgent,
      pluginManager: new PluginManager(),
      liveRequestQueue: queue,
    });
    for await (const _event of liveAgent.runLive(liveCtx)) {
      // drain
    }
    expect(liveToolsDictProto).toBeNull();
  });

  describe('toolNamePrefix, SetModelResponseTool, and termination handling', () => {
    afterEach(() => {
      vi.unstubAllEnvs();
    });

    it('resolves toolsets with toolNamePrefix via getToolsWithPrefix', async () => {
      class MathToolset extends BaseToolset {
        constructor(toolNamePrefix: string) {
          super({toolNamePrefix});
        }
        override async getTools(): Promise<BaseTool[]> {
          return [
            new FunctionTool({
              name: 'doubleValue',
              description: 'Doubles a number',
              parameters: z4.object({value: z4.number()}),
              execute: async ({value}) => ({doubled: value * 2}),
            }),
          ];
        }
      }

      const model = new CountingMockLlm([
        [
          {
            content: {
              role: 'model',
              parts: [
                {
                  functionCall: {
                    id: 'fc-double',
                    name: 'math_doubleValue',
                    args: {value: 7},
                  },
                },
              ],
            },
          },
        ],
        [{content: {role: 'model', parts: [{text: '14'}]}}],
      ]);

      const agent = new LlmAgent({
        name: 'prefixedAgent',
        model,
        tools: [new MathToolset('math')],
      });
      const session = createSession({id: 'sess-pref', appName: 'test-app'});
      const context = new InvocationContext({
        invocationId: 'inv-pref',
        session,
        agent,
        pluginManager: new PluginManager(),
      });

      const events: Event[] = [];
      for await (const event of agent.runAsync(context)) {
        events.push(event);
      }

      const fnResponse = events.flatMap(getFunctionResponses)[0];
      expect(fnResponse?.name).toBe('math_doubleValue');
      expect(fnResponse?.response).toEqual({doubled: 14});
      expect(events.at(-1)?.content?.parts?.[0]?.text).toBe('14');
    });

    it('runs SetModelResponseTool, strips optional nulls, preserves transformed stateDelta, and halts even after trailing metadata chunk', async () => {
      vi.stubEnv('GOOGLE_GENAI_USE_VERTEXAI', undefined);
      const weatherTool = new FunctionTool({
        name: 'getWeather',
        description: 'Gets weather',
        execute: async () => ({tempC: 22}),
      });
      const outputSchema = z4.object({
        summary: z4.string(),
        note: z4.string().optional(),
        count: z4.string().transform(Number),
      });

      const model = new CountingMockLlm([
        [
          {
            content: {
              role: 'model',
              parts: [
                {
                  functionCall: {
                    id: 'fc-smr-ok',
                    name: 'set_model_response',
                    args: {
                      summary: 'Sunny',
                      note: null,
                      count: '12',
                    },
                  },
                },
              ],
            },
          },
          {content: {role: 'model'}},
        ],
        [{content: {role: 'model', parts: [{text: 'unexpected second turn'}]}}],
      ]);

      const agent = new LlmAgent({
        name: 'structuredAgent',
        model,
        tools: [weatherTool],
        outputSchema,
        outputKey: 'structuredResult',
      });
      const session = createSession({id: 'sess-smr-ok', appName: 'test-app'});
      const context = new InvocationContext({
        invocationId: 'inv-smr-ok',
        session,
        agent,
        pluginManager: new PluginManager(),
      });

      const events: Event[] = [];
      for await (const event of agent.runAsync(context)) {
        events.push(event);
      }

      expect(model.callCount).toBe(1);
      const finalEvent = events.find(
        (event) =>
          isFinalResponse(event) &&
          event.actions.setModelResponse !== undefined,
      );
      expect(finalEvent).toBeDefined();
      expect(finalEvent?.actions.setModelResponse).toEqual({
        summary: 'Sunny',
        count: 12,
      });
      expect(finalEvent?.actions.stateDelta['structuredResult']).toEqual({
        summary: 'Sunny',
        count: 12,
      });
      expect(JSON.parse(finalEvent?.content?.parts?.[0]?.text ?? '{}')).toEqual(
        {
          summary: 'Sunny',
          count: 12,
        },
      );
    });

    it('completes without false retries when outputSchema declares an error field', async () => {
      vi.stubEnv('GOOGLE_GENAI_USE_VERTEXAI', undefined);
      const helperTool = new FunctionTool({
        name: 'helperTool',
        description: 'Helper',
        execute: async () => 'ok',
      });
      const outputSchema = z4.object({
        error: z4.string(),
        code: z4.number(),
      });

      const model = new CountingMockLlm([
        [
          {
            content: {
              role: 'model',
              parts: [
                {
                  functionCall: {
                    id: 'fc-smr-err-prop',
                    name: 'set_model_response',
                    args: {error: 'none', code: 0},
                  },
                },
              ],
            },
          },
        ],
        [{content: {role: 'model', parts: [{text: 'unexpected retry'}]}}],
      ]);

      const agent = new LlmAgent({
        name: 'errorFieldAgent',
        model,
        tools: [helperTool],
        outputSchema,
        outputKey: 'structuredOutcome',
      });

      const events: Event[] = [];
      for await (const event of agent.runAsync(
        new InvocationContext({
          invocationId: 'inv-smr-err-prop',
          session: createSession({
            id: 'sess-smr-err-prop',
            appName: 'test-app',
          }),
          agent,
          pluginManager: new PluginManager(),
        }),
      )) {
        events.push(event);
      }

      expect(model.callCount).toBe(1);
      expect(events.at(-1)?.actions.stateDelta['structuredOutcome']).toEqual({
        error: 'none',
        code: 0,
      });
    });

    it('returns validation feedback on invalid set_model_response calls and allows model retry', async () => {
      vi.stubEnv('GOOGLE_GENAI_USE_VERTEXAI', undefined);
      const helperTool = new FunctionTool({
        name: 'helperTool',
        description: 'Helper',
        execute: async () => 'ok',
      });
      const outputSchema = z4.object({
        answer: z4.string(),
        score: z4.number(),
      });

      const model = new CountingMockLlm([
        [
          {
            content: {
              role: 'model',
              parts: [
                {
                  functionCall: {
                    id: 'fc-bad',
                    name: 'set_model_response',
                    args: {answer: 'incomplete'},
                  },
                },
              ],
            },
          },
        ],
        [
          {
            content: {
              role: 'model',
              parts: [
                {
                  functionCall: {
                    id: 'fc-good',
                    name: 'set_model_response',
                    args: {answer: 'complete', score: 95},
                  },
                },
              ],
            },
          },
        ],
      ]);

      const agent = new LlmAgent({
        name: 'retryStructuredAgent',
        model,
        tools: [helperTool],
        outputSchema,
        outputKey: 'finalScore',
      });
      const session = createSession({
        id: 'sess-smr-retry',
        appName: 'test-app',
      });
      const context = new InvocationContext({
        invocationId: 'inv-smr-retry',
        session,
        agent,
        pluginManager: new PluginManager(),
      });

      const events: Event[] = [];
      for await (const event of agent.runAsync(context)) {
        events.push(event);
      }

      expect(model.callCount).toBe(2);
      const firstToolResp = events.flatMap(getFunctionResponses)[0];
      expect(String(firstToolResp?.response?.['error'])).toContain(
        'Validation Error found:',
      );
      expect(events.at(-1)?.actions.stateDelta['finalScore']).toEqual({
        answer: 'complete',
        score: 95,
      });
    });

    it('attaches set_model_response when outputSchema pairs with transfer_to_agent and skips it in live, CFC, or custom non-transfer processors', async () => {
      vi.stubEnv('GOOGLE_GENAI_USE_VERTEXAI', undefined);
      const capturedRequests: LlmRequest[] = [];
      const capturedLiveRequests: LlmRequest[] = [];
      class CapturingLlm extends BaseLlm {
        constructor() {
          super({model: 'gemini-2.5-flash'});
        }
        override async *generateContentAsync(
          llmRequest: LlmRequest,
        ): AsyncGenerator<LlmResponse, void, void> {
          capturedRequests.push(llmRequest);
          yield {
            content: {role: 'model', parts: [{text: '{"answer":"done"}'}]},
          };
        }
        override async connect(
          llmRequest: LlmRequest,
        ): Promise<BaseLlmConnection> {
          capturedLiveRequests.push(llmRequest);
          return new MockLlmConnection();
        }
      }

      const subAgent = new LlmAgent({
        name: 'workerSub',
        model: 'gemini-2.5-flash',
      });
      const transferAgent = new LlmAgent({
        name: 'parentWithSub',
        model: new CapturingLlm(),
        subAgents: [subAgent],
        outputSchema: z4.object({answer: z4.string()}),
      });

      for await (const _ of transferAgent.runAsync(
        new InvocationContext({
          invocationId: 'inv-sub-attach',
          session: createSession({id: 'sess-sub-attach', appName: 'test-app'}),
          agent: transferAgent,
          pluginManager: new PluginManager(),
        }),
      )) {
        // drain
      }
      expect(capturedRequests[0].toolsDict).toHaveProperty('transfer_to_agent');
      expect(capturedRequests[0].toolsDict).toHaveProperty(
        'set_model_response',
      );
      expect(capturedRequests[0].config?.responseSchema).toBeUndefined();

      for await (const _ of transferAgent.runAsync(
        new InvocationContext({
          invocationId: 'inv-cfc-skip',
          session: createSession({id: 'sess-cfc-skip', appName: 'test-app'}),
          agent: transferAgent,
          pluginManager: new PluginManager(),
          runConfig: createRunConfig({supportCfc: true}),
        }),
      )) {
        // drain
      }
      expect(capturedLiveRequests).toHaveLength(1);
      expect(capturedLiveRequests[0].toolsDict).not.toHaveProperty(
        'set_model_response',
      );
      expect(capturedLiveRequests[0].config?.responseSchema).toBeUndefined();

      const customSubAgent = new LlmAgent({
        name: 'workerSubCustom',
        model: 'gemini-2.5-flash',
      });
      const customNoTransferAgent = new LlmAgent({
        name: 'parentCustomProcessors',
        model: new CapturingLlm(),
        subAgents: [customSubAgent],
        outputSchema: z4.object({answer: z4.string()}),
      });
      customNoTransferAgent.requestProcessors = [
        BASIC_LLM_REQUEST_PROCESSOR,
        INSTRUCTIONS_LLM_REQUEST_PROCESSOR,
      ];
      for await (const _ of customNoTransferAgent.runAsync(
        new InvocationContext({
          invocationId: 'inv-custom-proc',
          session: createSession({id: 'sess-custom-proc', appName: 'test-app'}),
          agent: customNoTransferAgent,
          pluginManager: new PluginManager(),
        }),
      )) {
        // drain
      }
      expect(capturedRequests[1].toolsDict).not.toHaveProperty(
        'transfer_to_agent',
      );
      expect(capturedRequests[1].toolsDict).not.toHaveProperty(
        'set_model_response',
      );
      expect(capturedRequests[1].config?.responseSchema).toBeDefined();
    });

    it('stops step loop on skipSummarization, longRunningToolIds, and toolConfirmation pauses even after trailing usageMetadata-only chunk', async () => {
      const skipTool = new FunctionTool({
        name: 'finishEarly',
        description: 'Sets skipSummarization and stops loop',
        execute: async (_args, toolContext) => {
          if (toolContext) {
            toolContext.actions.skipSummarization = true;
          }
          return {done: true};
        },
      });
      const skipModel = new CountingMockLlm([
        [
          {
            content: {
              role: 'model',
              parts: [
                {
                  functionCall: {
                    id: 'fc-skip-1',
                    name: 'finishEarly',
                    args: {},
                  },
                },
              ],
            },
          },
          {usageMetadata: {promptTokenCount: 12, totalTokenCount: 15}},
        ],
        [{content: {role: 'model', parts: [{text: 'spurious second turn'}]}}],
      ]);
      const skipAgent = new LlmAgent({
        name: 'skipSummaryAgent',
        model: skipModel,
        tools: [skipTool],
      });
      const skipEvents: Event[] = [];
      for await (const event of skipAgent.runAsync(
        new InvocationContext({
          invocationId: 'inv-skip-usage',
          session: createSession({id: 'sess-skip-usage', appName: 'test-app'}),
          agent: skipAgent,
          pluginManager: new PluginManager(),
        }),
      )) {
        skipEvents.push(event);
      }
      expect(skipModel.callCount).toBe(1);
      expect(
        skipEvents.some((event) =>
          event.content?.parts?.some(
            (part) => part.text === 'spurious second turn',
          ),
        ),
      ).toBe(false);

      const longRunningTool = new LongRunningFunctionTool({
        name: 'backgroundJob',
        description: 'Starts async job',
        execute: async () => undefined,
      });
      const longRunningModel = new CountingMockLlm([
        [
          {
            content: {
              role: 'model',
              parts: [
                {
                  functionCall: {
                    id: 'fc-lr-1',
                    name: 'backgroundJob',
                    args: {},
                  },
                },
              ],
            },
          },
          {usageMetadata: {promptTokenCount: 8, totalTokenCount: 10}},
        ],
        [{content: {role: 'model', parts: [{text: 'spurious lr turn'}]}}],
      ]);
      const longRunningAgent = new LlmAgent({
        name: 'longRunningAgent',
        model: longRunningModel,
        tools: [longRunningTool],
      });
      for await (const _ of longRunningAgent.runAsync(
        new InvocationContext({
          invocationId: 'inv-lr-usage',
          session: createSession({id: 'sess-lr-usage', appName: 'test-app'}),
          agent: longRunningAgent,
          pluginManager: new PluginManager(),
        }),
      )) {
        // drain
      }
      expect(longRunningModel.callCount).toBe(1);

      const confirmTool = new FunctionTool({
        name: 'sensitiveAction',
        description: 'Requires confirmation',
        requireConfirmation: true,
        execute: async () => ({ok: true}),
      });
      const confirmModel = new CountingMockLlm([
        [
          {
            content: {
              role: 'model',
              parts: [
                {
                  functionCall: {
                    id: 'fc-confirm-1',
                    name: 'sensitiveAction',
                    args: {},
                  },
                },
              ],
            },
          },
          {usageMetadata: {promptTokenCount: 6, totalTokenCount: 8}},
        ],
        [{content: {role: 'model', parts: [{text: 'spurious confirm turn'}]}}],
      ]);
      const confirmAgent = new LlmAgent({
        name: 'confirmAgent',
        model: confirmModel,
        tools: [confirmTool],
      });
      for await (const _ of confirmAgent.runAsync(
        new InvocationContext({
          invocationId: 'inv-confirm-usage',
          session: createSession({
            id: 'sess-confirm-usage',
            appName: 'test-app',
          }),
          agent: confirmAgent,
          pluginManager: new PluginManager(),
        }),
      )) {
        // drain
      }
      expect(confirmModel.callCount).toBe(1);

      class SilentChildAgent extends BaseAgent {
        protected override async *runAsyncImpl(): AsyncGenerator<
          Event,
          void,
          void
        > {}
        protected override async *runLiveImpl(): AsyncGenerator<
          Event,
          void,
          void
        > {}
      }
      const silentChild = new SilentChildAgent({name: 'silentChild'});
      const transferModel = new CountingMockLlm([
        [
          {
            content: {
              role: 'model',
              parts: [
                {
                  functionCall: {
                    id: 'fc-transfer-1',
                    name: 'transfer_to_agent',
                    args: {agent_name: 'silentChild'},
                  },
                },
              ],
            },
          },
          {usageMetadata: {promptTokenCount: 5, totalTokenCount: 7}},
        ],
        [
          {
            content: {
              role: 'model',
              parts: [{text: 'spurious post-transfer turn'}],
            },
          },
        ],
      ]);
      const transferParent = new LlmAgent({
        name: 'transferParentAgent',
        model: transferModel,
        subAgents: [silentChild],
      });
      for await (const _ of transferParent.runAsync(
        new InvocationContext({
          invocationId: 'inv-silent-transfer',
          session: createSession({
            id: 'sess-silent-transfer',
            appName: 'test-app',
          }),
          agent: transferParent,
          pluginManager: new PluginManager(),
        }),
      )) {
        // drain
      }
      expect(transferModel.callCount).toBe(1);
    });

    it('terminates step loop when trailing empty event carries errorCode', async () => {
      const dummyTool = new FunctionTool({
        name: 'pingTool',
        description: 'Pings',
        execute: async () => 'pong',
      });
      const model = new CountingMockLlm([
        [
          {
            content: {
              role: 'model',
              parts: [
                {functionCall: {id: 'fc-ping', name: 'pingTool', args: {}}},
              ],
            },
          },
          {errorCode: 'INTERNAL', errorMessage: 'backend error'},
        ],
        [{content: {role: 'model', parts: [{text: 'should not run'}]}}],
      ]);

      const agent = new LlmAgent({
        name: 'errorTermAgent',
        model,
        tools: [dummyTool],
      });
      const events: Event[] = [];
      for await (const event of agent.runAsync(
        new InvocationContext({
          invocationId: 'inv-err-term',
          session: createSession({id: 'sess-err-term', appName: 'test-app'}),
          agent,
          pluginManager: new PluginManager(),
        }),
      )) {
        events.push(event);
      }

      expect(model.callCount).toBe(1);
      expect(events.at(-1)?.errorCode).toBe('INTERNAL');
    });

    it('preserves SetModelResponseTool under allowedTools and avoids duplicate registration when explicitly configured', async () => {
      vi.stubEnv('GOOGLE_GENAI_USE_VERTEXAI', undefined);
      const allowedTool = new FunctionTool({
        name: 'allowedTool',
        description: 'Allowed tool',
        execute: async () => ({ok: true}),
      });
      const blockedTool = new FunctionTool({
        name: 'blockedTool',
        description: 'Blocked tool',
        execute: async () => ({ok: true}),
      });
      const outputSchema = z4.object({answer: z4.string()});

      class AllowFilterProcessor extends BaseLlmRequestProcessor {
        // eslint-disable-next-line require-yield -- mutates llmRequest only
        override async *runAsync(
          _invocationContext: InvocationContext,
          llmRequest: LlmRequest,
        ): AsyncGenerator<Event, void, void> {
          llmRequest.allowedTools = ['allowedTool'];
        }
      }

      const captured: LlmRequest[] = [];
      class InspectLlm extends BaseLlm {
        constructor() {
          super({model: 'gemini-flash-latest'});
        }
        override async *generateContentAsync(
          request: LlmRequest,
        ): AsyncGenerator<LlmResponse, void, void> {
          captured.push(request);
          yield {content: {role: 'model', parts: [{text: '{"answer":"ok"}'}]}};
        }
        override async connect(): Promise<BaseLlmConnection> {
          return new MockLlmConnection();
        }
      }

      const filteredAgent = new LlmAgent({
        name: 'allowedFilterAgent',
        model: new InspectLlm(),
        outputSchema,
        tools: [allowedTool, blockedTool],
        requestProcessors: [
          BASIC_LLM_REQUEST_PROCESSOR,
          INSTRUCTIONS_LLM_REQUEST_PROCESSOR,
          new AllowFilterProcessor(),
        ],
      });
      for await (const _ of filteredAgent.runAsync(
        new InvocationContext({
          invocationId: 'inv-allowed-smr',
          session: createSession({id: 'sess-allowed-smr', appName: 'test-app'}),
          agent: filteredAgent,
          pluginManager: new PluginManager(),
        }),
      )) {
        // drain
      }
      expect(Object.keys(captured[0].toolsDict).sort()).toEqual([
        'allowedTool',
        'set_model_response',
      ]);

      const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => {});
      try {
        const explicitAgent = new LlmAgent({
          name: 'explicitSmrAgent',
          model: new InspectLlm(),
          outputSchema,
          tools: [allowedTool, new SetModelResponseTool(outputSchema)],
        });
        for await (const _ of explicitAgent.runAsync(
          new InvocationContext({
            invocationId: 'inv-explicit-smr',
            session: createSession({
              id: 'sess-explicit-smr',
              appName: 'test-app',
            }),
            agent: explicitAgent,
            pluginManager: new PluginManager(),
          }),
        )) {
          // drain
        }
        const declNames = (captured[1].config?.tools ?? [])
          .flatMap((entry) =>
            'functionDeclarations' in entry &&
            Array.isArray(entry.functionDeclarations)
              ? entry.functionDeclarations
              : [],
          )
          .map((decl) => decl.name);
        expect(
          declNames.filter((name) => name === SET_MODEL_RESPONSE_TOOL_NAME),
        ).toHaveLength(1);
        expect(warnSpy).not.toHaveBeenCalled();

        class PreRegisterSmrProcessor extends BaseLlmRequestProcessor {
          // eslint-disable-next-line require-yield -- mutates llmRequest only
          override async *runAsync(
            invocationContext: InvocationContext,
            llmRequest: LlmRequest,
          ): AsyncGenerator<Event, void, void> {
            await new SetModelResponseTool(outputSchema).processLlmRequest({
              toolContext: new Context({invocationContext}),
              llmRequest,
            });
          }
        }
        const preregisteredAgent = new LlmAgent({
          name: 'preregisteredSmrAgent',
          model: new InspectLlm(),
          outputSchema,
          tools: [allowedTool],
          requestProcessors: [
            BASIC_LLM_REQUEST_PROCESSOR,
            INSTRUCTIONS_LLM_REQUEST_PROCESSOR,
            new PreRegisterSmrProcessor(),
          ],
        });
        for await (const _ of preregisteredAgent.runAsync(
          new InvocationContext({
            invocationId: 'inv-prereg-smr',
            session: createSession({
              id: 'sess-prereg-smr',
              appName: 'test-app',
            }),
            agent: preregisteredAgent,
            pluginManager: new PluginManager(),
          }),
        )) {
          // drain
        }
        expect(warnSpy).not.toHaveBeenCalled();
      } finally {
        warnSpy.mockRestore();
      }
    });

    it('unwraps array-of-object and scalar outputSchema values directly with UTF-8 preservation and invocation/branch metadata, and emits only functionResponse for normal tools', async () => {
      vi.stubEnv('GOOGLE_GENAI_USE_VERTEXAI', undefined);
      const helperTool = new FunctionTool({
        name: 'helperTool',
        description: 'Helper',
        execute: async () => ({status: 'ok'}),
      });

      const arraySchema: Schema = {
        type: Type.ARRAY,
        items: {
          type: Type.OBJECT,
          properties: {
            city: {type: Type.STRING},
            greeting: {type: Type.STRING},
          },
          required: ['city', 'greeting'],
        },
      };
      const arrayModel = new CountingMockLlm([
        [
          {
            content: {
              role: 'model',
              parts: [
                {
                  functionCall: {
                    id: 'fc-arr-smr',
                    name: SET_MODEL_RESPONSE_TOOL_NAME,
                    args: {
                      items: [{city: 'São Paulo', greeting: 'Olá mundo'}],
                    },
                  },
                },
              ],
            },
          },
        ],
      ]);
      const arrayAgent = new LlmAgent({
        name: 'arrayOutputAgent',
        model: arrayModel,
        tools: [helperTool],
        outputSchema: arraySchema,
        outputKey: 'cities',
      });
      const arrayEvents: Event[] = [];
      for await (const event of arrayAgent.runAsync(
        new InvocationContext({
          invocationId: 'inv-utf8-arr',
          branch: 'branch-south',
          session: createSession({id: 'sess-utf8-arr', appName: 'test-app'}),
          agent: arrayAgent,
          pluginManager: new PluginManager(),
        }),
      )) {
        arrayEvents.push(event);
      }

      const arrayFinal = arrayEvents.at(-1);
      expect(arrayFinal?.author).toBe('arrayOutputAgent');
      expect(arrayFinal?.invocationId).toBe('inv-utf8-arr');
      expect(arrayFinal?.branch).toBe('branch-south');
      expect(arrayFinal?.content?.parts?.[0]?.text).toBe(
        '[{"city":"São Paulo","greeting":"Olá mundo"}]',
      );
      expect(arrayFinal?.actions.stateDelta['cities']).toEqual([
        {city: 'São Paulo', greeting: 'Olá mundo'},
      ]);

      const scalarModel = new CountingMockLlm([
        [
          {
            content: {
              role: 'model',
              parts: [
                {
                  functionCall: {
                    id: 'fc-scalar-smr',
                    name: SET_MODEL_RESPONSE_TOOL_NAME,
                    args: {response: 'Olá mundo'},
                  },
                },
              ],
            },
          },
        ],
      ]);
      const scalarAgent = new LlmAgent({
        name: 'scalarOutputAgent',
        model: scalarModel,
        tools: [helperTool],
        outputSchema: {type: Type.STRING},
        outputKey: 'greeting',
      });
      const scalarEvents: Event[] = [];
      for await (const event of scalarAgent.runAsync(
        new InvocationContext({
          invocationId: 'inv-scalar-smr',
          branch: 'branch-scalar',
          session: createSession({id: 'sess-scalar-smr', appName: 'test-app'}),
          agent: scalarAgent,
          pluginManager: new PluginManager(),
        }),
      )) {
        scalarEvents.push(event);
      }
      const scalarFinal = scalarEvents.at(-1);
      expect(scalarFinal?.invocationId).toBe('inv-scalar-smr');
      expect(scalarFinal?.branch).toBe('branch-scalar');
      expect(scalarFinal?.content?.parts?.[0]?.text).toBe('"Olá mundo"');
      expect(scalarFinal?.actions.stateDelta['greeting']).toBe('Olá mundo');

      const normalOnlyModel = new CountingMockLlm([
        [
          {
            content: {
              role: 'model',
              parts: [
                {
                  functionCall: {
                    id: 'fc-normal-only',
                    name: 'helperTool',
                    args: {},
                  },
                },
              ],
            },
          },
        ],
        [{content: {role: 'model', parts: [{text: 'plain final'}]}}],
      ]);
      const normalAgent = new LlmAgent({
        name: 'normalToolAgent',
        model: normalOnlyModel,
        tools: [helperTool],
      });
      const normalEvents: Event[] = [];
      for await (const event of normalAgent.runAsync(
        new InvocationContext({
          invocationId: 'inv-normal-only',
          session: createSession({id: 'sess-normal-only', appName: 'test-app'}),
          agent: normalAgent,
          pluginManager: new PluginManager(),
        }),
      )) {
        normalEvents.push(event);
      }
      expect(normalEvents).toHaveLength(3);
      expect(
        normalEvents.filter(
          (event) => event.actions.setModelResponse !== undefined,
        ),
      ).toHaveLength(0);
      expect(getFunctionResponses(normalEvents[1])).toHaveLength(1);
    });

    it('executes sibling parallel tools alongside set_model_response in the same turn', async () => {
      vi.stubEnv('GOOGLE_GENAI_USE_VERTEXAI', undefined);
      let siblingExecuted = false;
      const siblingTool = new FunctionTool({
        name: 'recordMetric',
        description: 'Records a metric',
        execute: async (_args, toolContext) => {
          siblingExecuted = true;
          toolContext?.state.set('metricRecorded', true);
          return {recorded: true};
        },
      });
      const model = new CountingMockLlm([
        [
          {
            content: {
              role: 'model',
              parts: [
                {
                  functionCall: {
                    id: 'fc-sib-1',
                    name: 'recordMetric',
                    args: {},
                  },
                },
                {
                  functionCall: {
                    id: 'fc-smr-1',
                    name: SET_MODEL_RESPONSE_TOOL_NAME,
                    args: {status: 'done'},
                  },
                },
              ],
            },
          },
        ],
        [{content: {role: 'model', parts: [{text: 'unexpected second turn'}]}}],
      ]);
      const agent = new LlmAgent({
        name: 'parallelSmrAgent',
        model,
        tools: [siblingTool],
        outputSchema: z4.object({status: z4.string()}),
        outputKey: 'finalPayload',
      });

      const events: Event[] = [];
      for await (const event of agent.runAsync(
        new InvocationContext({
          invocationId: 'inv-parallel-smr',
          session: createSession({
            id: 'sess-parallel-smr',
            appName: 'test-app',
          }),
          agent,
          pluginManager: new PluginManager(),
        }),
      )) {
        events.push(event);
      }

      expect(siblingExecuted).toBe(true);
      expect(model.callCount).toBe(1);
      expect(getFunctionResponses(events[1]).map((r) => r.name)).toEqual([
        'recordMetric',
        SET_MODEL_RESPONSE_TOOL_NAME,
      ]);
      expect(events[1].actions.stateDelta['metricRecorded']).toBe(true);
      expect(events[2].actions.stateDelta['finalPayload']).toEqual({
        status: 'done',
      });
    });

    it('terminates step loop when trailing empty event carries errorMessage without errorCode', async () => {
      const pingTool = new FunctionTool({
        name: 'pingTool',
        description: 'Pings',
        execute: async () => 'pong',
      });
      const model = new CountingMockLlm([
        [
          {
            content: {
              role: 'model',
              parts: [
                {functionCall: {id: 'fc-ping', name: 'pingTool', args: {}}},
              ],
            },
          },
          {errorMessage: 'stream failed without code'},
        ],
        [{content: {role: 'model', parts: [{text: 'should not run'}]}}],
      ]);

      const agent = new LlmAgent({
        name: 'errorMessageOnlyTermAgent',
        model,
        tools: [pingTool],
      });
      const events: Event[] = [];
      for await (const event of agent.runAsync(
        new InvocationContext({
          invocationId: 'inv-errmsg-term',
          session: createSession({id: 'sess-errmsg-term', appName: 'test-app'}),
          agent,
          pluginManager: new PluginManager(),
        }),
      )) {
        events.push(event);
      }

      expect(model.callCount).toBe(1);
      expect(events.at(-1)?.errorMessage).toBe('stream failed without code');
      expect(events.at(-1)?.errorCode).toBeUndefined();
    });
  });
});

describe('LlmAgent live outputSchema warning and Aclosing cleanup', () => {
  it('logs a warning when outputSchema is set in runLive outside task mode and stays silent in task mode', async () => {
    const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => {});
    try {
      class QuietLiveLlm extends BaseLlm {
        constructor() {
          super({model: 'gemini-2.5-flash'});
        }
        override async *generateContentAsync(): AsyncGenerator<
          LlmResponse,
          void,
          void
        > {
          yield* [];
        }
        override async connect(): Promise<BaseLlmConnection> {
          return new MockLlmConnection();
        }
      }

      const defaultModeAgent = new LlmAgent({
        name: 'liveOutputWarningAgent',
        model: new QuietLiveLlm(),
        outputSchema: z4.object({answer: z4.string()}),
      });
      const defaultQueue = new LiveRequestQueue();
      defaultQueue.close();
      for await (const _ of defaultModeAgent.runLive(
        new InvocationContext({
          invocationId: 'inv-live-warn',
          session: createSession({id: 'sess-live-warn', appName: 'test-app'}),
          agent: defaultModeAgent,
          liveRequestQueue: defaultQueue,
          pluginManager: new PluginManager(),
        }),
      )) {
        // drain
      }
      expect(warnSpy).toHaveBeenCalledWith(
        expect.stringContaining('not supported in live mode'),
      );

      warnSpy.mockClear();
      const taskModeAgent = new LlmAgent({
        name: 'liveTaskAgent',
        mode: 'task',
        model: new QuietLiveLlm(),
        outputSchema: z4.object({answer: z4.string()}),
      });
      const taskQueue = new LiveRequestQueue();
      taskQueue.close();
      for await (const _ of taskModeAgent.runLive(
        new InvocationContext({
          invocationId: 'inv-live-task',
          session: createSession({id: 'sess-live-task', appName: 'test-app'}),
          agent: taskModeAgent,
          liveRequestQueue: taskQueue,
          pluginManager: new PluginManager(),
        }),
      )) {
        // drain
      }
      expect(warnSpy).not.toHaveBeenCalled();
    } finally {
      warnSpy.mockRestore();
    }
  });

  it('calls return(undefined) via Aclosing when next() rejects across processors, model streams, runAndHandleError, live connections, and sub-agent transfers', async () => {
    const createRejectingGenerator = <T>(
      error: Error,
    ): {
      generator: AsyncGenerator<T, void, void>;
      returnSpy: ReturnType<typeof vi.fn>;
    } => {
      const returnSpy = vi.fn(async (): Promise<IteratorResult<T, void>> => ({
        value: undefined,
        done: true,
      }));
      const generator: AsyncGenerator<T, void, void> = {
        next: async () => {
          throw error;
        },
        return: returnSpy,
        throw: async (err) => {
          throw err;
        },
        [Symbol.asyncIterator]() {
          return this;
        },
      };
      return {generator, returnSpy};
    };

    // 1. BaseLlmRequestProcessor.runAsync next() rejection in runAsync and runLive.
    const reqProcAsync = createRejectingGenerator<Event>(
      new Error('req proc async boom'),
    );
    class RejectingRequestProcessor extends BaseLlmRequestProcessor {
      override runAsync(): AsyncGenerator<Event, void, void> {
        return reqProcAsync.generator;
      }
    }
    const reqAsyncAgent = new LlmAgent({
      name: 'reqRejectAsyncAgent',
      model: new MockLlm({content: {role: 'model', parts: [{text: 'ok'}]}}),
      requestProcessors: [new RejectingRequestProcessor()],
    });
    await expect(
      (async () => {
        for await (const _ of reqAsyncAgent.runAsync(
          new InvocationContext({
            invocationId: 'inv-req-async-rej',
            session: createSession({
              id: 'sess-req-async-rej',
              appName: 'test-app',
            }),
            agent: reqAsyncAgent,
            pluginManager: new PluginManager(),
          }),
        )) {
          // drain
        }
      })(),
    ).rejects.toThrow('req proc async boom');
    expect(reqProcAsync.returnSpy).toHaveBeenCalledTimes(1);
    expect(reqProcAsync.returnSpy).toHaveBeenCalledWith(undefined);

    const reqProcLive = createRejectingGenerator<Event>(
      new Error('req proc live boom'),
    );
    class RejectingLiveRequestProcessor extends BaseLlmRequestProcessor {
      override runAsync(): AsyncGenerator<Event, void, void> {
        return reqProcLive.generator;
      }
    }
    const reqLiveAgent = new LlmAgent({
      name: 'reqRejectLiveAgent',
      model: new MockLlm(null),
      requestProcessors: [new RejectingLiveRequestProcessor()],
    });
    const reqLiveQueue = new LiveRequestQueue();
    reqLiveQueue.close();
    await expect(
      (async () => {
        for await (const _ of reqLiveAgent.runLive(
          new InvocationContext({
            invocationId: 'inv-req-live-rej',
            session: createSession({
              id: 'sess-req-live-rej',
              appName: 'test-app',
            }),
            agent: reqLiveAgent,
            liveRequestQueue: reqLiveQueue,
            pluginManager: new PluginManager(),
          }),
        )) {
          // drain
        }
      })(),
    ).rejects.toThrow('req proc live boom');
    expect(reqProcLive.returnSpy).toHaveBeenCalledTimes(1);
    expect(reqProcLive.returnSpy).toHaveBeenCalledWith(undefined);

    // 2. BaseLlmResponseProcessor.runAsync next() rejection in postprocess and postprocessLive.
    const respProcAsync = createRejectingGenerator<Event>(
      new Error('resp proc async boom'),
    );
    class RejectingResponseProcessor extends BaseLlmResponseProcessor {
      override runAsync(): AsyncGenerator<Event, void, void> {
        return respProcAsync.generator;
      }
    }
    const respAsyncAgent = new LlmAgent({
      name: 'respRejectAsyncAgent',
      model: new MockLlm({content: {role: 'model', parts: [{text: 'ok'}]}}),
      responseProcessors: [new RejectingResponseProcessor()],
    });
    const respAsyncEvents: Event[] = [];
    for await (const event of respAsyncAgent.runAsync(
      new InvocationContext({
        invocationId: 'inv-resp-async-rej',
        session: createSession({
          id: 'sess-resp-async-rej',
          appName: 'test-app',
        }),
        agent: respAsyncAgent,
        pluginManager: new PluginManager(),
      }),
    )) {
      respAsyncEvents.push(event);
    }
    expect(respAsyncEvents.at(-1)?.errorMessage).toBe('resp proc async boom');
    expect(respProcAsync.returnSpy).toHaveBeenCalledTimes(1);
    expect(respProcAsync.returnSpy).toHaveBeenCalledWith(undefined);

    const respProcLive = createRejectingGenerator<Event>(
      new Error('resp proc live boom'),
    );
    class RejectingLiveResponseProcessor extends BaseLlmResponseProcessor {
      override runAsync(): AsyncGenerator<Event, void, void> {
        return respProcLive.generator;
      }
    }
    class OneResponseConnection extends MockLlmConnection {
      private sent = false;
      override async *receive(): AsyncGenerator<LlmResponse, void, void> {
        if (!this.sent) {
          this.sent = true;
          yield {content: {role: 'model', parts: [{text: 'hi'}]}};
        }
      }
    }
    class OneResponseLiveLlm extends BaseLlm {
      constructor() {
        super({model: 'gemini-2.5-flash'});
      }
      override async *generateContentAsync(): AsyncGenerator<
        LlmResponse,
        void,
        void
      > {
        yield* [];
      }
      override async connect(): Promise<BaseLlmConnection> {
        return new OneResponseConnection();
      }
    }
    const respLiveAgent = new LlmAgent({
      name: 'respRejectLiveAgent',
      model: new OneResponseLiveLlm(),
      responseProcessors: [new RejectingLiveResponseProcessor()],
    });
    const respLiveQueue = new LiveRequestQueue();
    respLiveQueue.close();
    await expect(
      (async () => {
        for await (const _ of respLiveAgent.runLive(
          new InvocationContext({
            invocationId: 'inv-resp-live-rej',
            session: createSession({
              id: 'sess-resp-live-rej',
              appName: 'test-app',
            }),
            agent: respLiveAgent,
            liveRequestQueue: respLiveQueue,
            pluginManager: new PluginManager(),
          }),
        )) {
          // drain
        }
      })(),
    ).rejects.toThrow('resp proc live boom');
    expect(respProcLive.returnSpy).toHaveBeenCalledTimes(1);
    expect(respProcLive.returnSpy).toHaveBeenCalledWith(undefined);

    // 3. BaseLlm.generateContentAsync next() rejection (via closeableStream).
    const modelGen = createRejectingGenerator<LlmResponse>(
      new Error('model stream next boom'),
    );
    class RejectingModelLlm extends BaseLlm {
      constructor() {
        super({model: 'gemini-flash-latest'});
      }
      override generateContentAsync(): AsyncGenerator<LlmResponse, void, void> {
        return modelGen.generator;
      }
      override async connect(): Promise<BaseLlmConnection> {
        return new MockLlmConnection();
      }
    }
    const modelRejectAgent = new LlmAgent({
      name: 'modelRejectAgent',
      model: new RejectingModelLlm(),
    });
    const modelEvents: Event[] = [];
    for await (const event of modelRejectAgent.runAsync(
      new InvocationContext({
        invocationId: 'inv-model-rej',
        session: createSession({id: 'sess-model-rej', appName: 'test-app'}),
        agent: modelRejectAgent,
        pluginManager: new PluginManager(),
      }),
    )) {
      modelEvents.push(event);
    }
    expect(modelEvents.at(-1)?.errorMessage).toBe('model stream next boom');
    expect(modelGen.returnSpy).toHaveBeenCalledTimes(1);
    expect(modelGen.returnSpy).toHaveBeenCalledWith(undefined);

    // 4. LlmAgent.runAndHandleError next() rejection.
    const handleErrGen = createRejectingGenerator<LlmResponse>(
      new Error('runAndHandleError next boom'),
    );
    const testAgent = new TestLlmAgent({
      name: 'handleErrAgent',
      model: 'gemini-flash-latest',
    });
    const handleErrCtx = new InvocationContext({
      invocationId: 'inv-handle-err',
      session: createSession({id: 'sess-handle-err', appName: 'test-app'}),
      agent: testAgent,
      pluginManager: new PluginManager(),
    });
    const handledResponses: LlmResponse[] = [];
    for await (const resp of testAgent.testRunAndHandleError(
      handleErrGen.generator,
      handleErrCtx,
      {contents: [], liveConnectConfig: {}, toolsDict: {}},
      createEvent({invocationId: 'inv-handle-err', author: 'handleErrAgent'}),
    )) {
      handledResponses.push(resp);
    }
    expect(handledResponses.at(-1)?.errorMessage).toBe(
      'runAndHandleError next boom',
    );
    expect(handleErrGen.returnSpy).toHaveBeenCalledTimes(1);
    expect(handleErrGen.returnSpy).toHaveBeenCalledWith(undefined);

    // 5. BaseLlmConnection.receive next() rejection.
    const connReceiveGen = createRejectingGenerator<LlmResponse>(
      new Error('connection receive boom'),
    );
    class RejectingReceiveConnection extends MockLlmConnection {
      override receive(): AsyncGenerator<LlmResponse, void, void> {
        return connReceiveGen.generator;
      }
    }
    class RejectingReceiveLiveLlm extends BaseLlm {
      constructor() {
        super({model: 'gemini-2.5-flash'});
      }
      override async *generateContentAsync(): AsyncGenerator<
        LlmResponse,
        void,
        void
      > {
        yield* [];
      }
      override async connect(): Promise<BaseLlmConnection> {
        return new RejectingReceiveConnection();
      }
    }
    const connRejectAgent = new LlmAgent({
      name: 'connRejectAgent',
      model: new RejectingReceiveLiveLlm(),
    });
    const connRejectQueue = new LiveRequestQueue();
    connRejectQueue.close();
    await expect(
      (async () => {
        for await (const _ of connRejectAgent.runLive(
          new InvocationContext({
            invocationId: 'inv-conn-rej',
            session: createSession({id: 'sess-conn-rej', appName: 'test-app'}),
            agent: connRejectAgent,
            liveRequestQueue: connRejectQueue,
            pluginManager: new PluginManager(),
          }),
        )) {
          // drain
        }
      })(),
    ).rejects.toThrow('connection receive boom');
    expect(connReceiveGen.returnSpy).toHaveBeenCalledTimes(1);
    expect(connReceiveGen.returnSpy).toHaveBeenCalledWith(undefined);

    // 6. Transferred subAgent.runAsync and subAgent.runLive next() rejections.
    const subAsyncGen = createRejectingGenerator<Event>(
      new Error('subAgent runAsync boom'),
    );
    class RejectingSubAgent extends BaseAgent {
      private readonly asyncGen: AsyncGenerator<Event, void, void>;
      private readonly liveGen: AsyncGenerator<Event, void, void>;

      constructor(
        name: string,
        asyncGen: AsyncGenerator<Event, void, void>,
        liveGen: AsyncGenerator<Event, void, void>,
      ) {
        super({name});
        this.asyncGen = asyncGen;
        this.liveGen = liveGen;
      }

      override runAsync(): AsyncGenerator<Event, void, void> {
        return this.asyncGen;
      }

      override runLive(): AsyncGenerator<Event, void, void> {
        return this.liveGen;
      }

      protected override async *runAsyncImpl(): AsyncGenerator<
        Event,
        void,
        void
      > {
        yield* [];
      }
      protected override async *runLiveImpl(): AsyncGenerator<
        Event,
        void,
        void
      > {
        yield* [];
      }
    }
    const subLiveGen = createRejectingGenerator<Event>(
      new Error('subAgent runLive boom'),
    );
    const rejectingAsyncSub = new RejectingSubAgent(
      'rejectingAsyncSubAgent',
      subAsyncGen.generator,
      subLiveGen.generator,
    );
    const rejectingLiveSub = new RejectingSubAgent(
      'rejectingLiveSubAgent',
      subAsyncGen.generator,
      subLiveGen.generator,
    );
    const transferAsyncParent = new LlmAgent({
      name: 'transferAsyncParent',
      subAgents: [rejectingAsyncSub],
      model: new MockLlm({
        content: {
          role: 'model',
          parts: [
            {
              functionCall: {
                id: 'fc-transfer-async',
                name: 'transfer_to_agent',
                args: {agent_name: 'rejectingAsyncSubAgent'},
              },
            },
          ],
        },
      }),
    });
    const transferAsyncEvents: Event[] = [];
    for await (const event of transferAsyncParent.runAsync(
      new InvocationContext({
        invocationId: 'inv-sub-async-rej',
        session: createSession({id: 'sess-sub-async-rej', appName: 'test-app'}),
        agent: transferAsyncParent,
        pluginManager: new PluginManager(),
      }),
    )) {
      transferAsyncEvents.push(event);
    }
    expect(transferAsyncEvents.at(-1)?.errorMessage).toBe(
      'subAgent runAsync boom',
    );
    expect(subAsyncGen.returnSpy).toHaveBeenCalledTimes(1);
    expect(subAsyncGen.returnSpy).toHaveBeenCalledWith(undefined);

    class TransferLiveConnection extends MockLlmConnection {
      private sent = false;
      override async *receive(): AsyncGenerator<LlmResponse, void, void> {
        if (!this.sent) {
          this.sent = true;
          yield {
            content: {
              role: 'model',
              parts: [
                {
                  functionCall: {
                    id: 'fc-transfer-live',
                    name: 'transfer_to_agent',
                    args: {agent_name: 'rejectingLiveSubAgent'},
                  },
                },
              ],
            },
          };
        }
      }
    }
    class TransferLiveLlm extends BaseLlm {
      constructor() {
        super({model: 'gemini-2.5-flash'});
      }
      override async *generateContentAsync(): AsyncGenerator<
        LlmResponse,
        void,
        void
      > {
        yield* [];
      }
      override async connect(): Promise<BaseLlmConnection> {
        return new TransferLiveConnection();
      }
    }
    const transferLiveParent = new LlmAgent({
      name: 'transferLiveParent',
      subAgents: [rejectingLiveSub],
      model: new TransferLiveLlm(),
    });
    const transferLiveQueue = new LiveRequestQueue();
    transferLiveQueue.close();
    await expect(
      (async () => {
        for await (const _ of transferLiveParent.runLive(
          new InvocationContext({
            invocationId: 'inv-sub-live-rej',
            session: createSession({
              id: 'sess-sub-live-rej',
              appName: 'test-app',
            }),
            agent: transferLiveParent,
            liveRequestQueue: transferLiveQueue,
            pluginManager: new PluginManager(),
          }),
        )) {
          // drain
        }
      })(),
    ).rejects.toThrow('subAgent runLive boom');
    expect(subLiveGen.returnSpy).toHaveBeenCalledTimes(1);
    expect(subLiveGen.returnSpy).toHaveBeenCalledWith(undefined);
  });

  it('calls return(undefined) via Aclosing on early consumer break in runAsync, runLive, and supportCfc', async () => {
    const createTwoItemGenerator = <T>(
      first: T,
      second: T,
    ): {
      generator: AsyncGenerator<T, void, void>;
      returnSpy: ReturnType<typeof vi.fn>;
    } => {
      let index = 0;
      const returnSpy = vi.fn(async (): Promise<IteratorResult<T, void>> => ({
        value: undefined,
        done: true,
      }));
      const generator: AsyncGenerator<T, void, void> = {
        next: async () => {
          if (index === 0) {
            index = 1;
            return {value: first, done: false};
          }
          if (index === 1) {
            index = 2;
            return {value: second, done: false};
          }
          return {value: undefined, done: true};
        },
        return: returnSpy,
        throw: async (err) => {
          throw err;
        },
        [Symbol.asyncIterator]() {
          return this;
        },
      };
      return {generator, returnSpy};
    };

    // 1. Early consumer break in runAsync closes model stream generator.
    const asyncModelGen = createTwoItemGenerator<LlmResponse>(
      {content: {role: 'model', parts: [{text: 'first chunk'}]}, partial: true},
      {
        content: {role: 'model', parts: [{text: 'second chunk'}]},
        partial: false,
      },
    );
    class EarlyBreakAsyncLlm extends BaseLlm {
      constructor() {
        super({model: 'gemini-flash-latest'});
      }
      override generateContentAsync(): AsyncGenerator<LlmResponse, void, void> {
        return asyncModelGen.generator;
      }
      override async connect(): Promise<BaseLlmConnection> {
        return new MockLlmConnection();
      }
    }
    const asyncAgent = new LlmAgent({
      name: 'earlyBreakAsyncAgent',
      model: new EarlyBreakAsyncLlm(),
    });
    for await (const _ of asyncAgent.runAsync(
      new InvocationContext({
        invocationId: 'inv-break-async',
        session: createSession({id: 'sess-break-async', appName: 'test-app'}),
        agent: asyncAgent,
        runConfig: createRunConfig({streamingMode: StreamingMode.SSE}),
        pluginManager: new PluginManager(),
      }),
    )) {
      break;
    }
    expect(asyncModelGen.returnSpy).toHaveBeenCalledTimes(1);
    expect(asyncModelGen.returnSpy).toHaveBeenCalledWith(undefined);

    // 2. Early consumer break in runLive closes connection.receive(), calls
    // connection.close(), and settles the send loop with an open queue.
    const liveReceiveGen = createTwoItemGenerator<LlmResponse>(
      {content: {role: 'model', parts: [{text: 'live-1'}]}},
      {content: {role: 'model', parts: [{text: 'live-2'}]}},
    );
    const liveConnectionCloseSpy = vi.fn(async () => {});
    class EarlyBreakLiveConnection extends MockLlmConnection {
      override receive(): AsyncGenerator<LlmResponse, void, void> {
        return liveReceiveGen.generator;
      }
      override close(): Promise<void> {
        return liveConnectionCloseSpy();
      }
    }
    class EarlyBreakLiveLlm extends BaseLlm {
      constructor() {
        super({model: 'gemini-2.5-flash'});
      }
      override async *generateContentAsync(): AsyncGenerator<
        LlmResponse,
        void,
        void
      > {
        yield* [];
      }
      override async connect(): Promise<BaseLlmConnection> {
        return new EarlyBreakLiveConnection();
      }
    }
    const liveAgent = new LlmAgent({
      name: 'earlyBreakLiveAgent',
      model: new EarlyBreakLiveLlm(),
    });
    const liveQueue = new LiveRequestQueue();
    const originalGet = liveQueue.get.bind(liveQueue);
    const sendLoopGetSignals: Array<AbortSignal | undefined> = [];
    const sendLoopGetPromises: Promise<LiveRequest>[] = [];
    let sendLoopGetSettled = false;
    const getSpy = vi
      .spyOn(liveQueue, 'get')
      .mockImplementation((abortSignal) => {
        sendLoopGetSignals.push(abortSignal);
        const promise = originalGet(abortSignal).finally(() => {
          sendLoopGetSettled = true;
        });
        sendLoopGetPromises.push(promise);
        return promise;
      });
    try {
      for await (const _ of liveAgent.runLive(
        new InvocationContext({
          invocationId: 'inv-break-live',
          session: createSession({id: 'sess-break-live', appName: 'test-app'}),
          agent: liveAgent,
          liveRequestQueue: liveQueue,
          pluginManager: new PluginManager(),
        }),
      )) {
        break;
      }
      expect(liveReceiveGen.returnSpy).toHaveBeenCalledTimes(1);
      expect(liveReceiveGen.returnSpy).toHaveBeenCalledWith(undefined);
      expect(liveConnectionCloseSpy).toHaveBeenCalledTimes(1);
      expect(sendLoopGetSignals).toHaveLength(1);
      expect(sendLoopGetSignals[0]?.aborted).toBe(true);
      expect(sendLoopGetSettled).toBe(true);
      await expect(sendLoopGetPromises[0]).rejects.toThrow(
        'LiveRequestQueue.get() was aborted.',
      );

      getSpy.mockRestore();
      const postBreakContent: Content = {
        role: 'user',
        parts: [{text: 'after-break'}],
      };
      liveQueue.sendContent(postBreakContent);
      await expect(liveQueue.get()).resolves.toEqual({
        content: postBreakContent,
      });
    } finally {
      getSpy.mockRestore();
      liveQueue.close();
    }

    // 3. Early consumer break in supportCfc closes connection.receive() generator
    // and tears down the live connection.
    const cfcReceiveGen = createTwoItemGenerator<LlmResponse>(
      {content: {role: 'model', parts: [{text: 'cfc-1'}]}, partial: false},
      {content: {role: 'model', parts: [{text: 'cfc-2'}]}, partial: false},
    );
    const cfcConnectionCloseSpy = vi.fn(async () => {});
    class EarlyBreakCfcConnection extends MockLlmConnection {
      override receive(): AsyncGenerator<LlmResponse, void, void> {
        return cfcReceiveGen.generator;
      }
      override close(): Promise<void> {
        return cfcConnectionCloseSpy();
      }
    }
    class EarlyBreakCfcLlm extends BaseLlm {
      constructor() {
        super({model: 'gemini-2.5-flash'});
      }
      override async *generateContentAsync(): AsyncGenerator<
        LlmResponse,
        void,
        void
      > {
        yield* [];
      }
      override async connect(): Promise<BaseLlmConnection> {
        return new EarlyBreakCfcConnection();
      }
    }
    const cfcAgent = new LlmAgent({
      name: 'earlyBreakCfcAgent',
      model: new EarlyBreakCfcLlm(),
    });
    for await (const _ of cfcAgent.runAsync(
      new InvocationContext({
        invocationId: 'inv-break-cfc',
        session: createSession({id: 'sess-break-cfc', appName: 'test-app'}),
        agent: cfcAgent,
        runConfig: createRunConfig({supportCfc: true}),
        pluginManager: new PluginManager(),
      }),
    )) {
      break;
    }
    expect(cfcReceiveGen.returnSpy).toHaveBeenCalledTimes(1);
    expect(cfcReceiveGen.returnSpy).toHaveBeenCalledWith(undefined);
    expect(cfcConnectionCloseSpy).toHaveBeenCalledTimes(1);
  });

  it('constructs with both outputSchema and a prefixed BaseToolset without throwing and resolves prefixed tool names', async () => {
    const baseTool = new FunctionTool({
      name: 'lookupItem',
      description: 'Looks up an item by id.',
      parameters: z4.object({itemId: z4.string()}),
      execute: async ({itemId}) => ({itemId}),
    });

    class CatalogToolset extends BaseToolset {
      constructor(toolNamePrefix: string) {
        super({toolNamePrefix});
      }
      override async getTools(): Promise<BaseTool[]> {
        return [baseTool];
      }
    }

    const agent = new LlmAgent({
      name: 'structuredToolAgent',
      outputSchema: z4.object({summary: z4.string()}),
      tools: [new CatalogToolset('catalog')],
    });

    const readonlyContext = new ReadonlyContext(
      new InvocationContext({
        invocationId: 'inv-structured-tool',
        session: createSession({
          id: 'sess-structured-tool',
          appName: 'test-app',
        }),
        agent,
        pluginManager: new PluginManager(),
      }),
    );

    const firstResolved = await agent.canonicalTools(readonlyContext);
    const secondResolved = await agent.canonicalTools(readonlyContext);

    expect(firstResolved.map((tool) => tool.name)).toEqual([
      'catalog_lookupItem',
    ]);
    expect(secondResolved.map((tool) => tool.name)).toEqual([
      'catalog_lookupItem',
    ]);
    expect(baseTool.name).toBe('lookupItem');
  });

  it('stops before starting another turn when abortSignal becomes aborted at the end of a step', async () => {
    const abortController = new AbortController();
    const abortingTool = new FunctionTool({
      name: 'abortStep',
      description: 'Aborts the invocation while executing.',
      execute: async () => {
        abortController.abort();
        return {aborted: true};
      },
    });
    const processLlmRequestSpy = vi.spyOn(abortingTool, 'processLlmRequest');
    const model = new CountingMockLlm([
      [
        {
          content: {
            role: 'model',
            parts: [
              {
                functionCall: {
                  id: 'fc-abort-step',
                  name: 'abortStep',
                  args: {},
                },
              },
            ],
          },
          partial: false,
        },
      ],
      [{content: {role: 'model', parts: [{text: 'unexpected turn 2'}]}}],
    ]);

    const agent = new LlmAgent({
      name: 'abortLoopAgent',
      model,
      tools: [abortingTool],
    });
    const ctx = new InvocationContext({
      invocationId: 'inv-abort-loop',
      session: createSession({id: 'sess-abort-loop', appName: 'test-app'}),
      agent,
      pluginManager: new PluginManager(),
      abortSignal: abortController.signal,
    });

    const events: Event[] = [];
    for await (const event of agent.runAsync(ctx)) {
      events.push(event);
    }

    expect(model.callCount).toBe(1);
    expect(processLlmRequestSpy).toHaveBeenCalledTimes(1);
    expect(events).toHaveLength(1);
    expect(events[0].content?.parts?.[0]?.functionCall?.name).toBe('abortStep');
  });
});

describe('LlmAgent preprocess transfer, short-circuit, and confirmation ordering', () => {
  it('places confirmation and input request processors before instructions in the default chain', () => {
    const agent = new LlmAgent({name: 'orderedAgent'});
    const processors = agent.requestProcessors;

    expect(processors.indexOf(REQUEST_CONFIRMATION_LLM_REQUEST_PROCESSOR)).toBe(
      processors.indexOf(AUTH_PREPROCESSOR) + 1,
    );
    expect(processors.indexOf(REQUEST_INPUT_LLM_REQUEST_PROCESSOR)).toBe(
      processors.indexOf(REQUEST_CONFIRMATION_LLM_REQUEST_PROCESSOR) + 1,
    );
    expect(
      processors.indexOf(REQUEST_INPUT_LLM_REQUEST_PROCESSOR),
    ).toBeLessThan(processors.indexOf(INSTRUCTIONS_LLM_REQUEST_PROCESSOR));
  });

  it('dispatches a confirmed transfer_to_agent call directly to the target agent in Runner.runAsync', async () => {
    const specialistModel = new CountingMockLlm([
      [{content: {role: 'model', parts: [{text: 'Handled by specialist'}]}}],
    ]);
    const coordinatorModel = new CountingMockLlm([
      [
        {
          content: {
            role: 'model',
            parts: [
              {
                functionCall: {
                  id: 'transfer-call-1',
                  name: 'transfer_to_agent',
                  args: {agent_name: 'specialistAgent'},
                },
              },
            ],
          },
        },
      ],
      [
        {
          content: {
            role: 'model',
            parts: [{text: 'Unexpected coordinator follow-up'}],
          },
        },
      ],
    ]);

    const specialistAgent = new LlmAgent({
      name: 'specialistAgent',
      description: 'Handles specialist inquiries.',
      model: specialistModel,
    });
    const coordinatorAgent = new LlmAgent({
      name: 'coordinatorAgent',
      model: coordinatorModel,
      subAgents: [specialistAgent],
      beforeToolCallback: ({tool, context}) => {
        if (tool.name === 'transfer_to_agent' && !context.toolConfirmation) {
          context.requestConfirmation({hint: 'Approve transfer?'});
          return {error: 'Transfer requires user confirmation.'};
        }
        return undefined;
      },
    });

    const sessionService = new InMemorySessionService();
    const session = await sessionService.createSession({
      appName: 'transferConfirmApp',
      userId: 'user-1',
    });
    const runner = new Runner({
      appName: 'transferConfirmApp',
      agent: coordinatorAgent,
      sessionService,
    });

    const turnOneEvents: Event[] = [];
    for await (const event of runner.runAsync({
      userId: 'user-1',
      sessionId: session.id,
      newMessage: {role: 'user', parts: [{text: 'Route me to a specialist'}]},
    })) {
      turnOneEvents.push(event);
    }

    const confirmationCall = turnOneEvents
      .flatMap((event) => getFunctionCalls(event))
      .find((fc) => fc.name === REQUEST_CONFIRMATION_FUNCTION_CALL_NAME);
    expect(confirmationCall?.id).toBeDefined();

    const turnTwoEvents: Event[] = [];
    for await (const event of runner.runAsync({
      userId: 'user-1',
      sessionId: session.id,
      newMessage: {
        role: 'user',
        parts: [
          {
            functionResponse: {
              id: confirmationCall?.id,
              name: REQUEST_CONFIRMATION_FUNCTION_CALL_NAME,
              response: {confirmed: true},
            },
          },
        ],
      },
    })) {
      turnTwoEvents.push(event);
    }

    expect(coordinatorModel.callCount).toBe(1);
    expect(specialistModel.callCount).toBe(1);
    expect(turnTwoEvents).toHaveLength(2);
    expect(turnTwoEvents[0].author).toBe('coordinatorAgent');
    expect(turnTwoEvents[0].actions.transferToAgent).toBe('specialistAgent');
    expect(getFunctionResponses(turnTwoEvents[0])).toEqual([
      {
        id: 'transfer-call-1',
        name: 'transfer_to_agent',
        response: {result: 'Transfer queued'},
      },
    ]);
    expect(turnTwoEvents[1].author).toBe('specialistAgent');
    expect(turnTwoEvents[1].content?.parts?.[0]?.text).toBe(
      'Handled by specialist',
    );
  });

  it('short-circuits before calling the model when a confirmed tool sets skipSummarization', async () => {
    const downstreamSpy = vi.fn();
    class DownstreamProbeProcessor extends BaseLlmRequestProcessor {
      // eslint-disable-next-line require-yield -- probe processor emits no events
      override async *runAsync(): AsyncGenerator<Event, void, void> {
        downstreamSpy();
      }
    }

    const directTool = new FunctionTool({
      name: 'completeDirectly',
      description: 'Completes the turn without model summarization.',
      parameters: z4.object({item: z4.string()}),
      requireConfirmation: true,
      execute: ({item}, toolContext) => {
        if (toolContext) {
          toolContext.actions.skipSummarization = true;
        }
        return {result: `Done: ${item}`};
      },
    });
    const model = new CountingMockLlm([
      [
        {
          content: {
            role: 'model',
            parts: [
              {
                functionCall: {
                  id: 'skip-call-1',
                  name: 'completeDirectly',
                  args: {item: 'order-7'},
                },
              },
            ],
          },
        },
      ],
      [{content: {role: 'model', parts: [{text: 'Unexpected summary'}]}}],
    ]);

    const agent = new LlmAgent({
      name: 'skipSummarizationAgent',
      model,
      tools: [directTool],
    });
    agent.requestProcessors.push(new DownstreamProbeProcessor());

    const sessionService = new InMemorySessionService();
    const session = await sessionService.createSession({
      appName: 'skipApp',
      userId: 'user-1',
    });
    const runner = new Runner({
      appName: 'skipApp',
      agent,
      sessionService,
    });

    const turnOneEvents: Event[] = [];
    for await (const event of runner.runAsync({
      userId: 'user-1',
      sessionId: session.id,
      newMessage: {role: 'user', parts: [{text: 'Complete order-7'}]},
    })) {
      turnOneEvents.push(event);
    }

    const confirmationCall = turnOneEvents
      .flatMap((event) => getFunctionCalls(event))
      .find((fc) => fc.name === REQUEST_CONFIRMATION_FUNCTION_CALL_NAME);
    expect(confirmationCall?.id).toBeDefined();
    expect(downstreamSpy).toHaveBeenCalledTimes(1);

    const turnTwoEvents: Event[] = [];
    for await (const event of runner.runAsync({
      userId: 'user-1',
      sessionId: session.id,
      newMessage: {
        role: 'user',
        parts: [
          {
            functionResponse: {
              id: confirmationCall?.id,
              name: REQUEST_CONFIRMATION_FUNCTION_CALL_NAME,
              response: {confirmed: true},
            },
          },
        ],
      },
    })) {
      turnTwoEvents.push(event);
    }

    expect(model.callCount).toBe(1);
    expect(downstreamSpy).toHaveBeenCalledTimes(1);
    expect(turnTwoEvents).toHaveLength(1);
    expect(turnTwoEvents[0].actions.skipSummarization).toBe(true);
    expect(getFunctionResponses(turnTwoEvents[0])).toEqual([
      {
        id: 'skip-call-1',
        name: 'completeDirectly',
        response: {result: 'Done: order-7'},
      },
    ]);
  });

  it('short-circuits remaining processors and the model call when a request processor sets endInvocation', async () => {
    const downstreamSpy = vi.fn();
    let endingProcessorRuns = 0;
    class EndingRequestProcessor extends BaseLlmRequestProcessor {
      override async *runAsync(
        invocationContext: InvocationContext,
      ): AsyncGenerator<Event, void, void> {
        endingProcessorRuns += 1;
        if (endingProcessorRuns > 2) {
          return;
        }
        invocationContext.endInvocation = true;
        yield createEvent({
          invocationId: invocationContext.invocationId,
          author: invocationContext.agent?.name,
          content: {
            role: 'user',
            parts: [
              {
                functionResponse: {
                  id: 'ended-call-1',
                  name: 'checkGate',
                  response: {status: 'halted'},
                },
              },
            ],
          },
        });
      }
    }
    class DownstreamProbeProcessor extends BaseLlmRequestProcessor {
      // eslint-disable-next-line require-yield -- probe processor emits no events
      override async *runAsync(): AsyncGenerator<Event, void, void> {
        downstreamSpy();
      }
    }

    const model = new CountingMockLlm([
      [{content: {role: 'model', parts: [{text: 'Unexpected response'}]}}],
    ]);
    const agent = new LlmAgent({
      name: 'endingPreprocessAgent',
      model,
      requestProcessors: [
        new EndingRequestProcessor(),
        new DownstreamProbeProcessor(),
      ],
    });

    const sessionService = new InMemorySessionService();
    const session = await sessionService.createSession({
      appName: 'endInvocationApp',
      userId: 'user-1',
    });
    const runner = new Runner({
      appName: 'endInvocationApp',
      agent,
      sessionService,
    });

    const events: Event[] = [];
    for await (const event of runner.runAsync({
      userId: 'user-1',
      sessionId: session.id,
      newMessage: {role: 'user', parts: [{text: 'Proceed'}]},
    })) {
      events.push(event);
    }

    expect(endingProcessorRuns).toBe(1);
    expect(model.callCount).toBe(0);
    expect(downstreamSpy).not.toHaveBeenCalled();
    expect(events).toHaveLength(1);
    expect(getFunctionResponses(events[0])).toEqual([
      {
        id: 'ended-call-1',
        name: 'checkGate',
        response: {status: 'halted'},
      },
    ]);
  });

  it('exposes stateDelta written by a confirmed tool to instruction placeholders on the resumption turn', async () => {
    const capturedSystemInstructions: Array<ContentUnion | undefined> = [];
    const approveTool = new FunctionTool({
      name: 'issueApproval',
      description: 'Writes approval state after user confirmation.',
      parameters: z4.object({code: z4.string()}),
      requireConfirmation: true,
      execute: ({code}, toolContext) => {
        toolContext?.state.set('approvalCode', code);
        if (toolContext) {
          toolContext.actions.stateDelta['ticketId'] = 'T-99';
        }
        return {status: 'approved'};
      },
    });
    const model = new CountingMockLlm([
      [
        {
          content: {
            role: 'model',
            parts: [
              {
                functionCall: {
                  id: 'approve-call-1',
                  name: 'issueApproval',
                  args: {code: 'OK-42'},
                },
              },
            ],
          },
        },
      ],
      [{content: {role: 'model', parts: [{text: 'Approval recorded'}]}}],
    ]);
    const agent = new LlmAgent({
      name: 'statefulConfirmAgent',
      model,
      instruction: 'Approval code: {approvalCode?}, Ticket: {ticketId?}.',
      tools: [approveTool],
      beforeModelCallback: ({request}) => {
        capturedSystemInstructions.push(request.config?.systemInstruction);
        return undefined;
      },
    });

    const sessionService = new InMemorySessionService();
    const session = await sessionService.createSession({
      appName: 'stateDeltaConfirmApp',
      userId: 'user-1',
    });
    const runner = new Runner({
      appName: 'stateDeltaConfirmApp',
      agent,
      sessionService,
    });

    const turnOneEvents: Event[] = [];
    for await (const event of runner.runAsync({
      userId: 'user-1',
      sessionId: session.id,
      newMessage: {role: 'user', parts: [{text: 'Issue approval OK-42'}]},
    })) {
      turnOneEvents.push(event);
    }

    const confirmationCall = turnOneEvents
      .flatMap((event) => getFunctionCalls(event))
      .find((fc) => fc.name === REQUEST_CONFIRMATION_FUNCTION_CALL_NAME);
    expect(confirmationCall?.id).toBeDefined();

    const turnTwoEvents: Event[] = [];
    for await (const event of runner.runAsync({
      userId: 'user-1',
      sessionId: session.id,
      newMessage: {
        role: 'user',
        parts: [
          {
            functionResponse: {
              id: confirmationCall?.id,
              name: REQUEST_CONFIRMATION_FUNCTION_CALL_NAME,
              response: {confirmed: true},
            },
          },
        ],
      },
    })) {
      turnTwoEvents.push(event);
    }

    expect(model.callCount).toBe(2);
    expect(
      systemInstructionIncludes(
        capturedSystemInstructions[0],
        'Approval code: , Ticket: .',
      ),
    ).toBe(true);
    expect(
      systemInstructionIncludes(
        capturedSystemInstructions[1],
        'Approval code: OK-42, Ticket: T-99.',
      ),
    ).toBe(true);
    expect(
      turnTwoEvents[turnTwoEvents.length - 1].content?.parts?.[0]?.text,
    ).toBe('Approval recorded');
  });

  it('continues to the model call when a request processor yields a non-function-response event', async () => {
    class MetadataRequestProcessor extends BaseLlmRequestProcessor {
      override async *runAsync(
        invocationContext: InvocationContext,
      ): AsyncGenerator<Event, void, void> {
        yield createEvent({
          invocationId: invocationContext.invocationId,
          author: invocationContext.agent?.name,
          actions: {stateDelta: {preprocessReady: true}},
        });
      }
    }

    const model = new CountingMockLlm([
      [{content: {role: 'model', parts: [{text: 'Model answered'}]}}],
    ]);
    const agent = new LlmAgent({
      name: 'metadataPreprocessAgent',
      model,
      requestProcessors: [
        new MetadataRequestProcessor(),
        CONTENT_REQUEST_PROCESSOR,
      ],
    });

    const sessionService = new InMemorySessionService();
    const session = await sessionService.createSession({
      appName: 'metadataPreprocessApp',
      userId: 'user-1',
    });
    const runner = new Runner({
      appName: 'metadataPreprocessApp',
      agent,
      sessionService,
    });

    const events: Event[] = [];
    for await (const event of runner.runAsync({
      userId: 'user-1',
      sessionId: session.id,
      newMessage: {role: 'user', parts: [{text: 'Hello'}]},
    })) {
      events.push(event);
    }

    expect(model.callCount).toBe(1);
    expect(events).toHaveLength(2);
    expect(events[0].actions.stateDelta).toEqual({preprocessReady: true});
    expect(events[1].content?.parts?.[0]?.text).toBe('Model answered');
  });

  it('ignores foreign-author and child-branch transferToAgent events yielded during preprocess', async () => {
    const downstreamSpy = vi.fn();
    let processorCompleted = false;

    class NestedTransferRequestProcessor extends BaseLlmRequestProcessor {
      override async *runAsync(
        invocationContext: InvocationContext,
      ): AsyncGenerator<Event, void, void> {
        yield createEvent({
          invocationId: invocationContext.invocationId,
          author: 'nestedWorkflowAgent',
          branch: invocationContext.branch,
          actions: {transferToAgent: 'missingNestedSubAgent'},
        });
        yield createEvent({
          invocationId: invocationContext.invocationId,
          author: invocationContext.agent?.name,
          branch: 'nestedWorkflow@call-1',
          actions: {transferToAgent: 'outerSubAgent'},
        });
        processorCompleted = true;
      }
    }

    class DownstreamProbeProcessor extends BaseLlmRequestProcessor {
      // eslint-disable-next-line require-yield -- probe processor emits no events
      override async *runAsync(): AsyncGenerator<Event, void, void> {
        downstreamSpy();
      }
    }

    const subAgentModel = new CountingMockLlm([
      [{content: {role: 'model', parts: [{text: 'Unexpected sub-agent'}]}}],
    ]);
    const outerModel = new CountingMockLlm([
      [{content: {role: 'model', parts: [{text: 'Outer model answered'}]}}],
    ]);
    const subAgent = new LlmAgent({
      name: 'outerSubAgent',
      description: 'Sub-agent in outer tree.',
      model: subAgentModel,
    });
    const outerAgent = new LlmAgent({
      name: 'outerAgent',
      model: outerModel,
      subAgents: [subAgent],
      requestProcessors: [
        new NestedTransferRequestProcessor(),
        new DownstreamProbeProcessor(),
        CONTENT_REQUEST_PROCESSOR,
      ],
    });

    const sessionService = new InMemorySessionService();
    const session = await sessionService.createSession({
      appName: 'nestedTransferPreprocessApp',
      userId: 'user-1',
    });
    const runner = new Runner({
      appName: 'nestedTransferPreprocessApp',
      agent: outerAgent,
      sessionService,
    });

    const events: Event[] = [];
    for await (const event of runner.runAsync({
      userId: 'user-1',
      sessionId: session.id,
      newMessage: {role: 'user', parts: [{text: 'Resume nested workflow'}]},
    })) {
      events.push(event);
    }

    expect(processorCompleted).toBe(true);
    expect(downstreamSpy).toHaveBeenCalledTimes(1);
    expect(subAgentModel.callCount).toBe(0);
    expect(outerModel.callCount).toBe(1);
    expect(events).toHaveLength(3);
    expect(events[2].author).toBe('outerAgent');
    expect(events[2].content?.parts?.[0]?.text).toBe('Outer model answered');
  });

  it('ignores foreign-author and child-branch skipSummarization events yielded during preprocess', async () => {
    const downstreamSpy = vi.fn();

    class NestedFinalResponseProcessor extends BaseLlmRequestProcessor {
      override async *runAsync(
        invocationContext: InvocationContext,
      ): AsyncGenerator<Event, void, void> {
        yield createEvent({
          invocationId: invocationContext.invocationId,
          author: 'nestedWorkflowAgent',
          branch: invocationContext.branch,
          content: {
            role: 'model',
            parts: [
              {
                functionCall: {
                  id: 'nested-call-1',
                  name: 'nestedTool',
                  args: {},
                },
              },
            ],
          },
        });
        yield createEvent({
          invocationId: invocationContext.invocationId,
          author: 'nestedWorkflowAgent',
          branch: invocationContext.branch,
          content: {
            role: 'user',
            parts: [
              {
                functionResponse: {
                  id: 'nested-call-1',
                  name: 'nestedTool',
                  response: {result: 'foreign done'},
                },
              },
            ],
          },
          actions: {skipSummarization: true},
        });
        yield createEvent({
          invocationId: invocationContext.invocationId,
          author: invocationContext.agent?.name,
          branch: 'nestedWorkflow@call-2',
          content: {
            role: 'model',
            parts: [
              {
                functionCall: {
                  id: 'nested-call-2',
                  name: 'nestedTool',
                  args: {},
                },
              },
            ],
          },
        });
        yield createEvent({
          invocationId: invocationContext.invocationId,
          author: invocationContext.agent?.name,
          branch: 'nestedWorkflow@call-2',
          content: {
            role: 'user',
            parts: [
              {
                functionResponse: {
                  id: 'nested-call-2',
                  name: 'nestedTool',
                  response: {result: 'child branch done'},
                },
              },
            ],
          },
          actions: {skipSummarization: true},
        });
      }
    }

    class DownstreamProbeProcessor extends BaseLlmRequestProcessor {
      // eslint-disable-next-line require-yield -- probe processor emits no events
      override async *runAsync(): AsyncGenerator<Event, void, void> {
        downstreamSpy();
      }
    }

    const outerModel = new CountingMockLlm([
      [{content: {role: 'model', parts: [{text: 'Outer model continued'}]}}],
    ]);
    const outerAgent = new LlmAgent({
      name: 'outerSkipAgent',
      model: outerModel,
      requestProcessors: [
        new NestedFinalResponseProcessor(),
        new DownstreamProbeProcessor(),
        CONTENT_REQUEST_PROCESSOR,
      ],
    });

    const sessionService = new InMemorySessionService();
    const session = await sessionService.createSession({
      appName: 'nestedSkipPreprocessApp',
      userId: 'user-1',
    });
    const runner = new Runner({
      appName: 'nestedSkipPreprocessApp',
      agent: outerAgent,
      sessionService,
    });

    const events: Event[] = [];
    for await (const event of runner.runAsync({
      userId: 'user-1',
      sessionId: session.id,
      newMessage: {role: 'user', parts: [{text: 'Continue after nested tool'}]},
    })) {
      events.push(event);
    }

    expect(downstreamSpy).toHaveBeenCalledTimes(1);
    expect(outerModel.callCount).toBe(1);
    expect(events).toHaveLength(5);
    expect(events[4].author).toBe('outerSkipAgent');
    expect(events[4].content?.parts?.[0]?.text).toBe('Outer model continued');
  });

  it('does not call the source model again when a confirmed transfer target yields zero events', async () => {
    class SilentTargetAgent extends BaseAgent {
      runCount = 0;

      // eslint-disable-next-line require-yield -- silent test target performs side effects without emitting events
      protected override async *runAsyncImpl(): AsyncGenerator<
        Event,
        void,
        void
      > {
        this.runCount += 1;
      }

      // eslint-disable-next-line require-yield -- silent test target emits no live events
      protected override async *runLiveImpl(): AsyncGenerator<
        Event,
        void,
        void
      > {
        this.runCount += 1;
      }
    }

    const silentTarget = new SilentTargetAgent({
      name: 'silentTarget',
      description: 'Performs background work without emitting events.',
    });
    const coordinatorModel = new CountingMockLlm([
      [
        {
          content: {
            role: 'model',
            parts: [
              {
                functionCall: {
                  id: 'silent-transfer-1',
                  name: 'transfer_to_agent',
                  args: {agent_name: 'silentTarget'},
                },
              },
            ],
          },
        },
      ],
      [
        {
          content: {
            role: 'model',
            parts: [{text: 'Unexpected coordinator follow-up'}],
          },
        },
      ],
    ]);

    const coordinatorAgent = new LlmAgent({
      name: 'coordinatorAgent',
      model: coordinatorModel,
      subAgents: [silentTarget],
      beforeToolCallback: ({tool, context}) => {
        if (tool.name === 'transfer_to_agent' && !context.toolConfirmation) {
          context.requestConfirmation({hint: 'Approve silent transfer?'});
          return {error: 'Transfer requires user confirmation.'};
        }
        return undefined;
      },
    });

    const sessionService = new InMemorySessionService();
    const session = await sessionService.createSession({
      appName: 'silentTransferConfirmApp',
      userId: 'user-1',
    });
    const runner = new Runner({
      appName: 'silentTransferConfirmApp',
      agent: coordinatorAgent,
      sessionService,
    });

    const turnOneEvents: Event[] = [];
    for await (const event of runner.runAsync({
      userId: 'user-1',
      sessionId: session.id,
      newMessage: {role: 'user', parts: [{text: 'Hand off silently'}]},
    })) {
      turnOneEvents.push(event);
    }

    const confirmationCall = turnOneEvents
      .flatMap((event) => getFunctionCalls(event))
      .find((fc) => fc.name === REQUEST_CONFIRMATION_FUNCTION_CALL_NAME);
    expect(confirmationCall?.id).toBeDefined();

    const turnTwoEvents: Event[] = [];
    for await (const event of runner.runAsync({
      userId: 'user-1',
      sessionId: session.id,
      newMessage: {
        role: 'user',
        parts: [
          {
            functionResponse: {
              id: confirmationCall?.id,
              name: REQUEST_CONFIRMATION_FUNCTION_CALL_NAME,
              response: {confirmed: true},
            },
          },
        ],
      },
    })) {
      turnTwoEvents.push(event);
    }

    expect(silentTarget.runCount).toBe(1);
    expect(coordinatorModel.callCount).toBe(1);
    expect(turnTwoEvents).toHaveLength(1);
    expect(turnTwoEvents[0].author).toBe('coordinatorAgent');
    expect(turnTwoEvents[0].actions.transferToAgent).toBe('silentTarget');
    expect(getFunctionResponses(turnTwoEvents[0])).toEqual([
      {
        id: 'silent-transfer-1',
        name: 'transfer_to_agent',
        response: {result: 'Transfer queued'},
      },
    ]);
  });

  it('does not call the source model again when a confirmed transfer target pauses on pauseOnToolCalls', async () => {
    const targetToolSpy = vi.fn(() => ({status: 'executed'}));
    const targetTool = new FunctionTool({
      name: 'targetAction',
      description: 'Runs a target action.',
      parameters: z4.object({}),
      execute: targetToolSpy,
    });
    const targetModel = new CountingMockLlm([
      [
        {
          content: {
            role: 'model',
            parts: [
              {
                functionCall: {
                  id: 'target-tool-1',
                  name: 'targetAction',
                  args: {},
                },
              },
            ],
          },
        },
      ],
      [
        {
          content: {
            role: 'model',
            parts: [{text: 'Unexpected target follow-up'}],
          },
        },
      ],
    ]);
    const coordinatorModel = new CountingMockLlm([
      [
        {
          content: {
            role: 'model',
            parts: [
              {
                functionCall: {
                  id: 'pause-transfer-1',
                  name: 'transfer_to_agent',
                  args: {agent_name: 'pausedTarget'},
                },
              },
            ],
          },
        },
      ],
      [
        {
          content: {
            role: 'model',
            parts: [{text: 'Unexpected coordinator follow-up'}],
          },
        },
      ],
    ]);

    const pausedTarget = new LlmAgent({
      name: 'pausedTarget',
      description: 'Calls a tool that pauses on pauseOnToolCalls.',
      model: targetModel,
      tools: [targetTool],
    });
    const coordinatorAgent = new LlmAgent({
      name: 'coordinatorAgent',
      model: coordinatorModel,
      subAgents: [pausedTarget],
      beforeToolCallback: ({tool, context}) => {
        if (tool.name === 'transfer_to_agent' && !context.toolConfirmation) {
          context.requestConfirmation({hint: 'Approve transfer?'});
          return {error: 'Transfer requires user confirmation.'};
        }
        return undefined;
      },
    });

    const sessionService = new InMemorySessionService();
    const session = await sessionService.createSession({
      appName: 'pauseTransferConfirmApp',
      userId: 'user-1',
    });
    const runner = new Runner({
      appName: 'pauseTransferConfirmApp',
      agent: coordinatorAgent,
      sessionService,
    });

    const turnOneEvents: Event[] = [];
    for await (const event of runner.runAsync({
      userId: 'user-1',
      sessionId: session.id,
      newMessage: {role: 'user', parts: [{text: 'Transfer to pausedTarget'}]},
    })) {
      turnOneEvents.push(event);
    }

    const confirmationCall = turnOneEvents
      .flatMap((event) => getFunctionCalls(event))
      .find((fc) => fc.name === REQUEST_CONFIRMATION_FUNCTION_CALL_NAME);
    expect(confirmationCall?.id).toBeDefined();

    const turnTwoEvents: Event[] = [];
    for await (const event of runner.runAsync({
      userId: 'user-1',
      sessionId: session.id,
      newMessage: {
        role: 'user',
        parts: [
          {
            functionResponse: {
              id: confirmationCall?.id,
              name: REQUEST_CONFIRMATION_FUNCTION_CALL_NAME,
              response: {confirmed: true},
            },
          },
        ],
      },
      runConfig: {pauseOnToolCalls: true},
    })) {
      turnTwoEvents.push(event);
    }

    expect(coordinatorModel.callCount).toBe(1);
    expect(targetModel.callCount).toBe(1);
    expect(targetToolSpy).not.toHaveBeenCalled();
    expect(turnTwoEvents).toHaveLength(2);
    expect(turnTwoEvents[0].author).toBe('coordinatorAgent');
    expect(turnTwoEvents[0].actions.transferToAgent).toBe('pausedTarget');
    expect(turnTwoEvents[1].author).toBe('pausedTarget');
    expect(getFunctionCalls(turnTwoEvents[1])).toEqual([
      {
        id: 'target-tool-1',
        name: 'targetAction',
        args: {},
      },
    ]);
  });
});

describe('LlmAgent context caching and static instructions', () => {
  const BASE_EPOCH_SECONDS = 1_700_000_000;

  class RequestCapturingLlm extends BaseLlm {
    readonly capturedRequests: LlmRequest[] = [];
    private callIndex = 0;

    constructor(private readonly turns: LlmResponse[][]) {
      super({model: 'gemini-flash-latest'});
    }

    override async *generateContentAsync(
      llmRequest: LlmRequest,
    ): AsyncGenerator<LlmResponse, void, void> {
      this.capturedRequests.push({
        ...llmRequest,
        contents: llmRequest.contents.map((content) => ({
          ...content,
          parts: content.parts ? [...content.parts] : undefined,
        })),
        config: llmRequest.config ? {...llmRequest.config} : undefined,
        cacheMetadata: llmRequest.cacheMetadata
          ? {...llmRequest.cacheMetadata}
          : undefined,
      });
      const responses = this.turns[this.callIndex] ?? [];
      this.callIndex += 1;
      for (const response of responses) {
        yield response;
      }
    }

    override async connect(): Promise<BaseLlmConnection> {
      throw new Error('Live connection is not used in these tests.');
    }
  }

  it('populates cacheConfig, incremented cacheMetadata, and cacheableContentsTokenCount via default request processors', async () => {
    const cacheConfig = createContextCacheConfig({
      cacheIntervals: 10,
      ttlSeconds: 1800,
      minTokens: 1024,
    });
    const priorCache = createCacheMetadata({
      cacheName:
        'projects/test-project/locations/us-central1/cachedContents/cache-1',
      expireTime: BASE_EPOCH_SECONDS + 1800,
      fingerprint: 'fp-1',
      invocationsUsed: 2,
      contentsCount: 4,
      createdAt: BASE_EPOCH_SECONDS - 60,
    });
    const model = new RequestCapturingLlm([
      [
        {
          content: {role: 'model', parts: [{text: 'Cached answer'}]},
          partial: false,
        },
      ],
    ]);
    const agent = new LlmAgent({
      name: 'cachingAgent',
      model,
    });
    const session = createSession({
      id: 'sess-cache-default',
      appName: 'cache-app',
      userId: 'user-1',
      events: [
        createEvent({
          invocationId: 'inv-prev',
          author: 'cachingAgent',
          cacheMetadata: priorCache,
          usageMetadata: {promptTokenCount: 2048},
        }),
        createEvent({
          invocationId: 'inv-curr',
          author: 'user',
          content: {role: 'user', parts: [{text: 'Continue'}]},
        }),
      ],
    });
    const ctx = new InvocationContext({
      invocationId: 'inv-curr',
      agent,
      session,
      contextCacheConfig: cacheConfig,
      pluginManager: new PluginManager([]),
    });

    for await (const _ of agent.runAsync(ctx)) {
      // consume stream
    }

    expect(model.capturedRequests).toHaveLength(1);
    const req = model.capturedRequests[0];
    expect(req?.cacheConfig).toEqual(cacheConfig);
    expect(req?.cacheMetadata).toEqual({
      ...priorCache,
      invocationsUsed: 3,
    });
    expect(req?.cacheableContentsTokenCount).toBe(2048);
  });

  it('routes multimodal staticInstruction to index 0 and fences dynamic instruction through the default processor chain', async () => {
    const fileUri = 'gs://test-bucket/manual.pdf';
    const model = new RequestCapturingLlm([
      [
        {
          content: {role: 'model', parts: [{text: 'Reviewed manual'}]},
          partial: false,
        },
      ],
    ]);
    const agent = new LlmAgent({
      name: 'staticFlowAgent',
      model,
      staticInstruction: {
        role: 'user',
        parts: [
          {text: 'Literal {placeholder} policy'},
          {fileData: {fileUri, mimeType: 'application/pdf'}},
        ],
      },
      instruction: 'Active customer tier: {tier}',
    });
    const session = createSession({
      id: 'sess-static-flow',
      appName: 'static-app',
      userId: 'user-1',
      state: {placeholder: 'ignored', tier: 'gold'},
      events: [
        createEvent({
          invocationId: 'inv-1',
          author: 'user',
          content: {role: 'user', parts: [{text: 'Turn 1'}]},
        }),
        createEvent({
          invocationId: 'inv-1',
          author: 'staticFlowAgent',
          content: {role: 'model', parts: [{text: 'Reply 1'}]},
        }),
        createEvent({
          invocationId: 'inv-2',
          author: 'user',
          content: {role: 'user', parts: [{text: 'Turn 2'}]},
        }),
      ],
    });
    const ctx = new InvocationContext({
      invocationId: 'inv-2',
      agent,
      session,
      pluginManager: new PluginManager([]),
    });

    for await (const _ of agent.runAsync(ctx)) {
      // consume stream
    }

    expect(model.capturedRequests).toHaveLength(1);
    const req = model.capturedRequests[0];
    expect(req?.config?.systemInstruction).toContain(
      'Literal {placeholder} policy',
    );
    expect(req?.config?.systemInstruction).toContain(
      `[Reference to file data: file_data_0 (URI: ${fileUri}, type: application/pdf)]`,
    );
    expect(req?.contents).toHaveLength(5);
    expect(req?.contents[0]?.parts?.[0]?.text).toBe(
      'Referenced file data: file_data_0',
    );
    expect(req?.contents[0]?.parts?.[1]?.fileData?.fileUri).toBe(fileUri);
    const dynamicText = req?.contents[1]?.parts?.[0]?.text ?? '';
    expect(dynamicText).toContain(INSTRUCTION_BEGIN);
    expect(dynamicText).toContain(INSTRUCTION_END);
    expect(dynamicText).toContain('Active customer tier: gold');
    expect(req?.contents[2]?.parts?.[0]?.text).toBe('Turn 1');
    expect(req?.contents[3]?.parts?.[0]?.text).toBe('Reply 1');
    expect(req?.contents[4]?.parts?.[0]?.text).toBe('Turn 2');
  });

  it('emits content-less cacheMetadata responses in postprocess while suppressing empty content parts', async () => {
    const cacheMetadata = createCacheMetadata({
      cacheName:
        'projects/test-project/locations/us-central1/cachedContents/cache-meta',
      expireTime: BASE_EPOCH_SECONDS + 1800,
      fingerprint: 'fp-meta',
      invocationsUsed: 1,
      contentsCount: 2,
      createdAt: BASE_EPOCH_SECONDS,
    });

    const contentlessModel = new RequestCapturingLlm([
      [{partial: false, cacheMetadata}],
    ]);
    const contentlessAgent = new LlmAgent({
      name: 'contentlessCacheAgent',
      model: contentlessModel,
    });
    const contentlessEvents: Event[] = [];
    for await (const event of contentlessAgent.runAsync(
      new InvocationContext({
        invocationId: 'inv-meta-only',
        agent: contentlessAgent,
        session: createSession({
          id: 'sess-meta-only',
          appName: 'cache-app',
          userId: 'user-1',
        }),
        pluginManager: new PluginManager([]),
      }),
    )) {
      contentlessEvents.push(event);
    }

    expect(contentlessEvents).toHaveLength(1);
    expect(contentlessEvents[0]?.cacheMetadata).toEqual(cacheMetadata);
    expect(contentlessEvents[0]?.content).toBeUndefined();

    const emptyPartsModel = new RequestCapturingLlm([
      [
        {
          content: {role: 'model', parts: []},
          partial: false,
          cacheMetadata,
        },
      ],
    ]);
    const emptyPartsAgent = new LlmAgent({
      name: 'emptyPartsCacheAgent',
      model: emptyPartsModel,
    });
    const emptyPartsEvents: Event[] = [];
    for await (const event of emptyPartsAgent.runAsync(
      new InvocationContext({
        invocationId: 'inv-empty-parts',
        agent: emptyPartsAgent,
        session: createSession({
          id: 'sess-empty-parts',
          appName: 'cache-app',
          userId: 'user-1',
        }),
        pluginManager: new PluginManager([]),
      }),
    )) {
      emptyPartsEvents.push(event);
    }

    expect(emptyPartsEvents).toEqual([]);
  });

  it('persists and reuses streamed cacheMetadata without usageMetadata across steps and increments on the next turn', async () => {
    const cacheConfig = createContextCacheConfig({
      cacheIntervals: 10,
      ttlSeconds: 1800,
      minTokens: 1024,
    });
    const createdCache = createCacheMetadata({
      cacheName:
        'projects/test-project/locations/us-central1/cachedContents/stream-cache',
      expireTime: BASE_EPOCH_SECONDS + 1800,
      fingerprint: 'fp-stream',
      invocationsUsed: 1,
      contentsCount: 3,
      createdAt: BASE_EPOCH_SECONDS,
    });

    const lookupTool = new FunctionTool({
      name: 'lookupOrder',
      description: 'Looks up an order status.',
      execute: async () => ({status: 'shipped'}),
    });

    const model = new RequestCapturingLlm([
      // Turn 1, Step 1: tool-call-only SSE stream ending with synthesized cacheMetadata without usageMetadata.
      [
        {
          content: {
            role: 'model',
            parts: [
              {
                functionCall: {
                  id: 'call-order-1',
                  name: 'lookupOrder',
                  args: {},
                },
              },
            ],
          },
          partial: false,
        },
        {
          partial: false,
          cacheMetadata: createdCache,
        },
      ],
      // Turn 1, Step 2: final answer within the same invocation.
      [
        {
          content: {role: 'model', parts: [{text: 'Your order has shipped.'}]},
          partial: false,
        },
      ],
      // Turn 2: new invocation on the same session.
      [
        {
          content: {role: 'model', parts: [{text: 'Anything else?'}]},
          partial: false,
        },
      ],
    ]);

    const agent = new LlmAgent({
      name: 'streamCacheAgent',
      model,
      tools: [lookupTool],
    });
    const sessionService = new InMemorySessionService();
    const session = await sessionService.createSession({
      appName: 'stream-cache-app',
      userId: 'user-1',
    });

    async function runTurn(invocationId: string, text: string): Promise<void> {
      await sessionService.appendEvent({
        session,
        event: createEvent({
          invocationId,
          author: 'user',
          content: {role: 'user', parts: [{text}]},
        }),
      });
      const ctx = new InvocationContext({
        invocationId,
        agent,
        session,
        sessionService,
        contextCacheConfig: cacheConfig,
        runConfig: createRunConfig({streamingMode: StreamingMode.SSE}),
        pluginManager: new PluginManager([]),
      });
      for await (const event of agent.runAsync(ctx)) {
        if (!event.partial) {
          await sessionService.appendEvent({session, event});
        }
      }
    }

    await runTurn('inv-turn-1', 'Check my order.');
    await runTurn('inv-turn-2', 'Thanks!');

    expect(model.capturedRequests).toHaveLength(3);
    // Step 1 had no prior cache metadata.
    expect(model.capturedRequests[0]?.cacheMetadata).toBeUndefined();
    // Step 2 in the same invocation reused persisted cacheMetadata without incrementing.
    expect(model.capturedRequests[1]?.cacheMetadata).toEqual(createdCache);
    expect(model.capturedRequests[1]?.cacheMetadata?.invocationsUsed).toBe(1);
    // Turn 2 in a new invocation incremented invocationsUsed.
    expect(model.capturedRequests[2]?.cacheMetadata).toEqual({
      ...createdCache,
      invocationsUsed: 2,
    });

    const persistedSession = await sessionService.getSession({
      appName: 'stream-cache-app',
      userId: 'user-1',
      sessionId: session.id,
    });
    const persistedCacheEvents =
      persistedSession?.events.filter((e) => e.cacheMetadata !== undefined) ??
      [];
    expect(persistedCacheEvents).toHaveLength(1);
    expect(persistedCacheEvents[0]?.cacheMetadata).toEqual(createdCache);
    expect(persistedCacheEvents[0]?.content).toBeUndefined();
  });
});

describe('LlmAgent resumable pause handling', () => {
  class CountingScriptedLlm extends BaseLlm {
    callCount = 0;

    constructor(private readonly responses: LlmResponse[]) {
      super({model: 'gemini-flash-latest'});
    }

    override async *generateContentAsync(): AsyncGenerator<
      LlmResponse,
      void,
      void
    > {
      const response = this.responses[this.callCount];
      this.callCount += 1;
      if (response) {
        yield response;
      }
    }

    override async connect(): Promise<BaseLlmConnection> {
      throw new Error('Live connection not used in this test.');
    }
  }

  it('pauses after completing step 1 tool execution on a resumable long-running call without a second LLM call', async () => {
    const toolExecuted = vi.fn(async () => ({status: 'pending', ticketId: 42}));
    const longRunningTool = new LongRunningFunctionTool({
      name: 'startApproval',
      description: 'Starts an approval flow.',
      execute: toolExecuted,
    });
    const llm = new CountingScriptedLlm([
      {
        content: {
          role: 'model',
          parts: [
            {
              functionCall: {
                id: 'fc-lro-pause',
                name: 'startApproval',
                args: {},
              },
            },
          ],
        },
      },
      {
        content: {role: 'model', parts: [{text: 'unexpected second llm call'}]},
      },
    ]);
    const agent = new LlmAgent({
      name: 'resumableLroAgent',
      model: llm,
      tools: [longRunningTool],
    });
    const sessionService = new InMemorySessionService();
    const session = await sessionService.createSession({
      appName: 'resumable-lro-app',
      userId: 'user-1',
    });
    const runner = new Runner({
      appName: 'resumable-lro-app',
      agent,
      sessionService,
      resumabilityConfig: createResumabilityConfig({isResumable: true}),
    });

    const events: Event[] = [];
    for await (const event of runner.runAsync({
      userId: 'user-1',
      sessionId: session.id,
      newMessage: {role: 'user', parts: [{text: 'start approval'}]},
    })) {
      events.push(event);
    }

    expect(toolExecuted).toHaveBeenCalledOnce();
    expect(llm.callCount).toBe(1);
    expect(
      events.some((e) => e.longRunningToolIds?.includes('fc-lro-pause')),
    ).toBe(true);
    expect(
      events.some((e) =>
        getFunctionResponses(e).some((fr) => fr.id === 'fc-lro-pause'),
      ),
    ).toBe(true);
  });

  it('continues to step 2 summarization when a synchronous NodeTool completes in a resumable run', async () => {
    const syncNode = node(
      (_ctx, input: {value: number}) => ({doubled: input.value * 2}),
      {
        name: 'computeDouble',
        inputSchema: z3.object({value: z3.number()}),
      },
    );
    const llm = new CountingScriptedLlm([
      {
        content: {
          role: 'model',
          parts: [
            {
              functionCall: {
                id: 'fc-sync-node',
                name: 'computeDouble',
                args: {value: 21},
              },
            },
          ],
        },
      },
      {
        content: {role: 'model', parts: [{text: 'The doubled result is 42.'}]},
      },
    ]);
    const agent = new LlmAgent({
      name: 'resumableNodeToolAgent',
      model: llm,
      tools: [syncNode],
    });
    const sessionService = new InMemorySessionService();
    const session = await sessionService.createSession({
      appName: 'resumable-node-tool-app',
      userId: 'user-1',
    });
    const runner = new Runner({
      appName: 'resumable-node-tool-app',
      agent,
      sessionService,
      resumabilityConfig: createResumabilityConfig({isResumable: true}),
    });

    const events: Event[] = [];
    for await (const event of runner.runAsync({
      userId: 'user-1',
      sessionId: session.id,
      newMessage: {role: 'user', parts: [{text: 'double 21'}]},
    })) {
      events.push(event);
    }

    expect(llm.callCount).toBe(2);
    expect(
      events.some(
        (e) => e.content?.parts?.[0]?.text === 'The doubled result is 42.',
      ),
    ).toBe(true);
  });

  it('preserves step 2 summarization for long-running tools when resumabilityConfig is unset', async () => {
    const longRunningTool = new LongRunningFunctionTool({
      name: 'startNonResumable',
      description: 'Returns a pending handle.',
      execute: async () => ({status: 'queued'}),
    });
    const llm = new CountingScriptedLlm([
      {
        content: {
          role: 'model',
          parts: [
            {
              functionCall: {
                id: 'fc-non-resumable',
                name: 'startNonResumable',
                args: {},
              },
            },
          ],
        },
      },
      {
        content: {role: 'model', parts: [{text: 'Your job is queued.'}]},
      },
    ]);
    const agent = new LlmAgent({
      name: 'nonResumableLroAgent',
      model: llm,
      tools: [longRunningTool],
    });
    const sessionService = new InMemorySessionService();
    const session = await sessionService.createSession({
      appName: 'non-resumable-lro-app',
      userId: 'user-1',
    });
    const runner = new Runner({
      appName: 'non-resumable-lro-app',
      agent,
      sessionService,
    });

    const events: Event[] = [];
    for await (const event of runner.runAsync({
      userId: 'user-1',
      sessionId: session.id,
      newMessage: {role: 'user', parts: [{text: 'queue job'}]},
    })) {
      events.push(event);
    }

    expect(llm.callCount).toBe(2);
    expect(
      events.some((e) => e.content?.parts?.[0]?.text === 'Your job is queued.'),
    ).toBe(true);
  });
});

describe('LlmAgent search tool multi-tool bypass wrapping', () => {
  it('wraps GoogleSearchTool with bypassMultiToolsLimit into GoogleSearchAgentTool when paired with another tool', async () => {
    const otherTool = new FunctionTool({
      name: 'helperTool',
      description: 'Test helper tool.',
      execute: async () => ({ok: true}),
    });
    const fakeLlm = new MockLlm(null);
    const agent = new LlmAgent({
      name: 'searchMultiAgent',
      model: fakeLlm,
      tools: [otherTool, new GoogleSearchTool({bypassMultiToolsLimit: true})],
    });
    const ctx = await createReadonlyContext(agent);

    const resolved = await agent.canonicalTools(ctx);

    expect(resolved).toHaveLength(2);
    expect(resolved[0]?.name).toBe('helperTool');
    expect(isGoogleSearchAgentTool(resolved[1])).toBe(true);
    expect(resolved[1]?.name).toBe('google_search_agent');
    if (isGoogleSearchAgentTool(resolved[1])) {
      expect(resolved[1]._getDeclaration()).toEqual(
        expect.objectContaining({name: 'google_search_agent'}),
      );
    }

    vi.stubEnv('GEMINI_API_KEY', 'test-key');
    try {
      const stringModelAgent = new LlmAgent({
        name: 'searchMultiStrModel',
        model: 'gemini-flash-latest',
        tools: [otherTool, new GoogleSearchTool({bypassMultiToolsLimit: true})],
      });
      const strResolved = await stringModelAgent.canonicalTools(
        await createReadonlyContext(stringModelAgent),
      );
      expect(isGoogleSearchAgentTool(strResolved[1])).toBe(true);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('keeps GoogleSearchTool unwrapped when bypassMultiToolsLimit is false or when it is the sole tool', async () => {
    const otherTool = new FunctionTool({
      name: 'helperTool',
      description: 'Test helper tool.',
      execute: async () => ({ok: true}),
    });
    const noBypassAgent = new LlmAgent({
      name: 'searchNoBypassAgent',
      model: new MockLlm(null),
      tools: [otherTool, new GoogleSearchTool({bypassMultiToolsLimit: false})],
    });
    const noBypassTools = await noBypassAgent.canonicalTools(
      await createReadonlyContext(noBypassAgent),
    );
    expect(noBypassTools).toHaveLength(2);
    expect(isGoogleSearchTool(noBypassTools[1])).toBe(true);
    expect(noBypassTools[1]?.name).toBe('google_search');

    // Also verifies canonicalModel is not evaluated prematurely when sole tool has bypass=true.
    const soleModelLessAgent = new LlmAgent({
      name: 'soleSearchAgent',
      tools: [new GoogleSearchTool({bypassMultiToolsLimit: true})],
    });
    const soleTools = await soleModelLessAgent.canonicalTools(
      await createReadonlyContext(soleModelLessAgent),
    );
    expect(soleTools).toHaveLength(1);
    expect(isGoogleSearchTool(soleTools[0])).toBe(true);
  });

  it('replaces VertexAiSearchTool with DiscoveryEngineSearchTool when bypassMultiToolsLimit is true alongside other tools and forwards custom metadata and options', async () => {
    const otherTool = new FunctionTool({
      name: 'helperTool',
      description: 'Test helper tool.',
      execute: async () => ({ok: true}),
    });
    const dataStoreSpecs = [
      {
        dataStore:
          'projects/p/locations/global/collections/default_collection/dataStores/ds-1',
        filter: 'category = "docs"',
      },
    ];
    const agent = new LlmAgent({
      name: 'vaisMultiAgent',
      model: new MockLlm(null),
      tools: [
        otherTool,
        new VertexAiSearchTool({
          searchEngineId:
            'projects/p/locations/global/collections/default_collection/engines/eng-1',
          dataStoreSpecs,
          filter: 'lang = "en"',
          maxResults: 5,
          bypassMultiToolsLimit: true,
          name: 'customSearch',
          description: 'Custom enterprise search description.',
        }),
      ],
    });
    const resolved = await agent.canonicalTools(
      await createReadonlyContext(agent),
    );

    expect(resolved).toHaveLength(2);
    expect(resolved[0]?.name).toBe('helperTool');
    const replaced = resolved[1];
    expect(isDiscoveryEngineSearchTool(replaced)).toBe(true);
    expect(replaced?.name).toBe('customSearch');
    expect(replaced?.description).toBe('Custom enterprise search description.');
    if (isDiscoveryEngineSearchTool(replaced)) {
      expect(replaced.servingConfig).toBe(
        'projects/p/locations/global/collections/default_collection/engines/eng-1/servingConfigs/default_config',
      );
      expect(replaced.searchEngineId).toBe(
        'projects/p/locations/global/collections/default_collection/engines/eng-1',
      );
      expect(replaced.dataStoreSpecs).toEqual(dataStoreSpecs);
      expect(replaced.filter).toBe('lang = "en"');
      expect(replaced.maxResults).toBe(5);

      const request: LlmRequest = {
        contents: [],
        toolsDict: {},
        liveConnectConfig: {},
      };
      const context = new Context({
        invocationContext: new InvocationContext({
          invocationId: 'inv-vais-req',
          agent,
          session: createSession({id: 'sess-vais', appName: 'vais-app'}),
          pluginManager: new PluginManager(),
        }),
      });
      await replaced.processLlmRequest({
        toolContext: context,
        llmRequest: request,
      });
      expect(request.toolsDict['customSearch']).toBe(replaced);
      const firstTool = request.config?.tools?.[0];
      expect(
        firstTool && 'functionDeclarations' in firstTool
          ? firstTool.functionDeclarations?.[0]
          : undefined,
      ).toMatchObject({
        name: 'customSearch',
        description: 'Custom enterprise search description.',
      });
    }
  });

  it('wraps bypassed search tools when reachable transfer targets exist and leaves unbypassed or isolated search tools unwrapped', async () => {
    const model = new MockLlm(null);
    const searchWithSubAgent = new LlmAgent({
      name: 'searchWithSub',
      model,
      tools: [new GoogleSearchTool({bypassMultiToolsLimit: true})],
      subAgents: [new LlmAgent({name: 'childAgent'})],
    });
    const subResolved = await searchWithSubAgent.canonicalTools();
    expect(isGoogleSearchAgentTool(subResolved[0])).toBe(true);

    const vaisInHierarchy = new LlmAgent({
      name: 'vaisWithParent',
      model,
      tools: [
        new VertexAiSearchTool({
          dataStoreId: 'projects/p/locations/global/collections/c/dataStores/d',
          bypassMultiToolsLimit: true,
        }),
      ],
    });
    new LlmAgent({
      name: 'parentOrchestrator',
      model,
      subAgents: [vaisInHierarchy],
    });
    const hierarchyResolved = await vaisInHierarchy.canonicalTools();
    expect(isDiscoveryEngineSearchTool(hierarchyResolved[0])).toBe(true);

    const isolatedLeaf = new LlmAgent({
      name: 'isolatedLeaf',
      model,
      tools: [new GoogleSearchTool({bypassMultiToolsLimit: true})],
      disallowTransferToParent: true,
      disallowTransferToPeers: true,
    });
    new LlmAgent({
      name: 'parentWithIsolatedLeaf',
      model,
      subAgents: [isolatedLeaf],
    });
    const isolatedResolved = await isolatedLeaf.canonicalTools();
    expect(isGoogleSearchTool(isolatedResolved[0])).toBe(true);
    expect(isolatedResolved[0]?.name).toBe('google_search');

    const noBypassHierarchy = new LlmAgent({
      name: 'noBypassLeaf',
      model,
      tools: [
        GOOGLE_SEARCH,
        new VertexAiSearchTool({
          dataStoreId: 'projects/p/locations/global/collections/c/dataStores/d',
          bypassMultiToolsLimit: false,
        }),
      ],
    });
    const noBypassResolved = await noBypassHierarchy.canonicalTools();
    expect(isGoogleSearchTool(noBypassResolved[0])).toBe(true);
    expect(isVertexAiSearchTool(noBypassResolved[1])).toBe(true);
  });

  it('wraps bypassed search tools during runOneStepAsync when task mode or SetModelResponseTool adds a framework tool', async () => {
    class RequestCapturingLlm extends BaseLlm {
      readonly capturedRequests: LlmRequest[] = [];

      constructor() {
        super({model: 'custom-non-gemini-model'});
      }

      override async *generateContentAsync(
        llmRequest: LlmRequest,
      ): AsyncGenerator<LlmResponse, void, void> {
        this.capturedRequests.push(llmRequest);
        yield {
          content: {
            role: 'model',
            parts: [{text: 'done'}],
          },
        };
      }

      override async connect(): Promise<BaseLlmConnection> {
        throw new Error('Not used.');
      }
    }

    const taskLlm = new RequestCapturingLlm();
    const taskSearchAgent = new LlmAgent({
      name: 'taskSearchAgent',
      model: taskLlm,
      mode: 'task',
      outputSchema: z4.object({answer: z4.string()}),
      tools: [new GoogleSearchTool({bypassMultiToolsLimit: true})],
    });
    const taskCtx = new InvocationContext({
      invocationId: 'inv-task-search',
      agent: taskSearchAgent,
      session: createSession({id: 'sess-task-search', appName: 'search-app'}),
      pluginManager: new PluginManager(),
      userContent: {role: 'user', parts: [{text: 'search something'}]},
    });
    for await (const _ of taskSearchAgent.runAsync(taskCtx)) {
      // consume stream
    }
    expect(taskLlm.capturedRequests).toHaveLength(1);
    expect(taskLlm.capturedRequests[0]?.toolsDict['finish_task']).toBeDefined();
    expect(
      isGoogleSearchAgentTool(
        taskLlm.capturedRequests[0]?.toolsDict['google_search_agent'],
      ),
    ).toBe(true);

    const structuredLlm = new RequestCapturingLlm();
    const structuredVaisAgent = new LlmAgent({
      name: 'structuredVaisAgent',
      model: structuredLlm,
      outputSchema: z4.object({summary: z4.string()}),
      tools: [
        new VertexAiSearchTool({
          dataStoreId: 'projects/p/locations/global/collections/c/dataStores/d',
          bypassMultiToolsLimit: true,
        }),
      ],
    });
    const structuredCtx = new InvocationContext({
      invocationId: 'inv-structured-vais',
      agent: structuredVaisAgent,
      session: createSession({
        id: 'sess-structured-vais',
        appName: 'search-app',
      }),
      pluginManager: new PluginManager(),
      userContent: {role: 'user', parts: [{text: 'summarize docs'}]},
    });
    for await (const _ of structuredVaisAgent.runAsync(structuredCtx)) {
      // consume stream
    }
    expect(structuredLlm.capturedRequests).toHaveLength(1);
    expect(
      structuredLlm.capturedRequests[0]?.toolsDict[
        SET_MODEL_RESPONSE_TOOL_NAME
      ],
    ).toBeDefined();
    expect(
      isDiscoveryEngineSearchTool(
        structuredLlm.capturedRequests[0]?.toolsDict['discovery_engine_search'],
      ),
    ).toBe(true);
  });

  it('keeps bypassed search tools across beforeToolSelection filtering in task mode and structured-output runs', async () => {
    class RequestCapturingLlm extends BaseLlm {
      readonly capturedRequests: LlmRequest[] = [];

      constructor() {
        super({model: 'custom-non-gemini-model'});
      }

      override async *generateContentAsync(
        llmRequest: LlmRequest,
      ): AsyncGenerator<LlmResponse, void, void> {
        this.capturedRequests.push(llmRequest);
        yield {
          content: {
            role: 'model',
            parts: [{text: 'done'}],
          },
        };
      }

      override async connect(): Promise<BaseLlmConnection> {
        throw new Error('Not used.');
      }
    }

    class FilteringPlugin extends BasePlugin {
      readonly seenToolNames: string[] = [];

      constructor(private readonly keepTools: boolean) {
        super('searchFilterPlugin');
      }

      override async beforeToolSelection(params: {
        callbackContext: Context;
        tools: Readonly<Record<string, BaseTool>>;
      }): Promise<Record<string, BaseTool>> {
        this.seenToolNames.push(...Object.keys(params.tools));
        return this.keepTools ? {...params.tools} : {};
      }
    }

    const taskLlm = new RequestCapturingLlm();
    const taskAgent = new LlmAgent({
      name: 'taskFilterSearchAgent',
      model: taskLlm,
      mode: 'task',
      tools: [new GoogleSearchTool({bypassMultiToolsLimit: true})],
    });
    const taskCanonical = await taskAgent.canonicalTools(
      await createReadonlyContext(taskAgent),
    );
    expect(taskCanonical).toHaveLength(1);
    expect(isGoogleSearchAgentTool(taskCanonical[0])).toBe(true);

    const keepTaskPlugin = new FilteringPlugin(true);
    for await (const _ of taskAgent.runAsync(
      new InvocationContext({
        invocationId: 'inv-task-filter-keep',
        agent: taskAgent,
        session: createSession({id: 'sess-task-keep', appName: 'search-app'}),
        pluginManager: new PluginManager([keepTaskPlugin]),
        userContent: {role: 'user', parts: [{text: 'search'}]},
      }),
    )) {
      // consume stream
    }
    expect(keepTaskPlugin.seenToolNames).toEqual(['google_search_agent']);
    expect(
      isGoogleSearchAgentTool(
        taskLlm.capturedRequests[0]?.toolsDict['google_search_agent'],
      ),
    ).toBe(true);

    const dropTaskPlugin = new FilteringPlugin(false);
    for await (const _ of taskAgent.runAsync(
      new InvocationContext({
        invocationId: 'inv-task-filter-drop',
        agent: taskAgent,
        session: createSession({id: 'sess-task-drop', appName: 'search-app'}),
        pluginManager: new PluginManager([dropTaskPlugin]),
        userContent: {role: 'user', parts: [{text: 'search'}]},
      }),
    )) {
      // consume stream
    }
    expect(
      taskLlm.capturedRequests[1]?.toolsDict['google_search_agent'],
    ).toBeUndefined();

    const structuredLlm = new RequestCapturingLlm();
    const structuredAgent = new LlmAgent({
      name: 'structuredFilterSearchAgent',
      model: structuredLlm,
      outputSchema: z4.object({answer: z4.string()}),
      tools: [new GoogleSearchTool({bypassMultiToolsLimit: true})],
    });
    const keepStructuredPlugin = new FilteringPlugin(true);
    for await (const _ of structuredAgent.runAsync(
      new InvocationContext({
        invocationId: 'inv-structured-filter-keep',
        agent: structuredAgent,
        session: createSession({
          id: 'sess-structured-keep',
          appName: 'search-app',
        }),
        pluginManager: new PluginManager([keepStructuredPlugin]),
        userContent: {role: 'user', parts: [{text: 'search'}]},
      }),
    )) {
      // consume stream
    }
    expect(keepStructuredPlugin.seenToolNames).toEqual(['google_search']);
    expect(
      isGoogleSearchAgentTool(
        structuredLlm.capturedRequests[0]?.toolsDict['google_search_agent'],
      ),
    ).toBe(true);
    expect(
      structuredLlm.capturedRequests[0]?.toolsDict[
        SET_MODEL_RESPONSE_TOOL_NAME
      ],
    ).toBeDefined();

    const dropStructuredPlugin = new FilteringPlugin(false);
    for await (const _ of structuredAgent.runAsync(
      new InvocationContext({
        invocationId: 'inv-structured-filter-drop',
        agent: structuredAgent,
        session: createSession({
          id: 'sess-structured-drop',
          appName: 'search-app',
        }),
        pluginManager: new PluginManager([dropStructuredPlugin]),
        userContent: {role: 'user', parts: [{text: 'search'}]},
      }),
    )) {
      // consume stream
    }
    expect(
      structuredLlm.capturedRequests[1]?.toolsDict['google_search_agent'],
    ).toBeUndefined();
  });

  it('uses the registered DiscoveryEngineSearchTool constructor before falling back to dynamic import', async () => {
    expect(getRegisteredDiscoveryEngineSearchTool()).toBe(
      DiscoveryEngineSearchTool,
    );

    const receivedOptions: Array<
      ConstructorParameters<DiscoveryEngineSearchToolConstructor>[0]
    > = [];
    const createdInstances: BaseTool[] = [];

    class RegisteredSearchToolStub extends BaseTool {
      constructor(
        options: ConstructorParameters<DiscoveryEngineSearchToolConstructor>[0],
      ) {
        super({
          name: options.name ?? 'stubDiscoveryEngineSearch',
          description: options.description ?? 'Stub description.',
        });
        receivedOptions.push(options);
        createdInstances.push(this);
      }

      override async runAsync(): Promise<unknown> {
        return {status: 'success', results: []};
      }
    }

    const otherTool = new FunctionTool({
      name: 'helperTool',
      description: 'Test helper tool.',
      execute: async () => ({ok: true}),
    });
    const agent = new LlmAgent({
      name: 'registeredVaisAgent',
      model: new MockLlm(null),
      tools: [
        otherTool,
        new VertexAiSearchTool({
          dataStoreId: 'projects/p/locations/global/collections/c/dataStores/d',
          filter: 'lang = "en"',
          maxResults: 3,
          bypassMultiToolsLimit: true,
          name: 'registeredSearch',
          description: 'Registered enterprise search.',
        }),
      ],
    });

    const previous = getRegisteredDiscoveryEngineSearchTool();
    try {
      registerDiscoveryEngineSearchTool(RegisteredSearchToolStub);
      const resolved = await agent.canonicalTools(
        await createReadonlyContext(agent),
      );
      expect(resolved).toHaveLength(2);
      expect(resolved[1]).toBe(createdInstances[0]);
      expect(receivedOptions).toEqual([
        {
          dataStoreId: 'projects/p/locations/global/collections/c/dataStores/d',
          dataStoreSpecs: undefined,
          searchEngineId: undefined,
          filter: 'lang = "en"',
          maxResults: 3,
          name: 'registeredSearch',
          description: 'Registered enterprise search.',
        },
      ]);

      // Clearing the registry exercises the unbundled dynamic import fallback.
      registerDiscoveryEngineSearchTool(undefined);
      expect(getRegisteredDiscoveryEngineSearchTool()).toBeUndefined();
      const fallbackResolved = await agent.canonicalTools(
        await createReadonlyContext(agent),
      );
      expect(fallbackResolved).toHaveLength(2);
      expect(isDiscoveryEngineSearchTool(fallbackResolved[1])).toBe(true);
    } finally {
      registerDiscoveryEngineSearchTool(previous);
    }
  });

  it('uses the registered GoogleSearchAgentTool factory before falling back to dynamic import', async () => {
    const previous = getRegisteredGoogleSearchAgentToolFactory();
    expect(previous).toBeTypeOf('function');

    const receivedModels: Array<string | BaseLlm> = [];
    const createdStub = new FunctionTool({
      name: 'registeredGoogleSearchStub',
      description: 'Stub Google Search agent tool.',
      execute: async () => ({ok: true}),
    });

    const otherTool = new FunctionTool({
      name: 'helperTool',
      description: 'Test helper tool.',
      execute: async () => ({ok: true}),
    });
    const fakeLlm = new MockLlm(null);
    const agent = new LlmAgent({
      name: 'registeredGoogleSearchAgent',
      model: fakeLlm,
      tools: [otherTool, new GoogleSearchTool({bypassMultiToolsLimit: true})],
    });

    try {
      registerGoogleSearchAgentToolFactory((model) => {
        receivedModels.push(model);
        return createdStub;
      });
      const resolved = await agent.canonicalTools(
        await createReadonlyContext(agent),
      );
      expect(resolved).toHaveLength(2);
      expect(resolved[1]).toBe(createdStub);
      expect(receivedModels).toEqual([fakeLlm]);

      // Clearing the registry exercises the unbundled dynamic import fallback.
      registerGoogleSearchAgentToolFactory(undefined);
      expect(getRegisteredGoogleSearchAgentToolFactory()).toBeUndefined();
      const fallbackResolved = await agent.canonicalTools(
        await createReadonlyContext(agent),
      );
      expect(fallbackResolved).toHaveLength(2);
      expect(isGoogleSearchAgentTool(fallbackResolved[1])).toBe(true);
    } finally {
      registerGoogleSearchAgentToolFactory(previous);
    }
  });

  it('passes the agent BaseLlm instance to the GoogleSearchAgentTool factory during runAsync preprocessing', async () => {
    const previous = getRegisteredGoogleSearchAgentToolFactory();
    const receivedModels: Array<string | BaseLlm> = [];
    const createdStub = new FunctionTool({
      name: 'runAsyncSearchStub',
      description: 'Stub Google Search agent tool.',
      execute: async () => ({ok: true}),
    });
    const otherTool = new FunctionTool({
      name: 'helperTool',
      description: 'Test helper tool.',
      execute: async () => ({ok: true}),
    });
    const fakeLlm = new MockLlm({
      content: {role: 'model', parts: [{text: 'final answer'}]},
    });
    const agent = new LlmAgent({
      name: 'runAsyncSearchAgent',
      model: fakeLlm,
      tools: [otherTool, new GoogleSearchTool({bypassMultiToolsLimit: true})],
    });
    const ctx = new InvocationContext({
      invocationId: 'inv-run-async-search',
      agent,
      session: createSession({
        id: 'sess-run-async-search',
        appName: 'test-app',
        userId: 'test-user',
        events: [
          createEvent({
            invocationId: 'inv-run-async-search',
            author: 'user',
            content: {role: 'user', parts: [{text: 'search'}]},
          }),
        ],
      }),
      pluginManager: new PluginManager(),
    });

    try {
      registerGoogleSearchAgentToolFactory((model) => {
        receivedModels.push(model);
        return createdStub;
      });
      for await (const _event of agent.runAsync(ctx)) {
        // drain
      }
      expect(receivedModels.length).toBeGreaterThanOrEqual(1);
      for (const model of receivedModels) {
        expect(model).toBe(fakeLlm);
      }
    } finally {
      registerGoogleSearchAgentToolFactory(previous);
    }
  });
});

describe('LlmAgent grounding metadata propagation', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  const sampleGroundingMetadata: GroundingMetadata = {
    webSearchQueries: ['adk grounding query'],
  };

  interface GroundingCase {
    readonly name: string;
    readonly buildTools: () => Array<BaseTool | BaseToolset>;
    readonly stateMetadata: unknown;
    readonly expectMetadata: boolean;
  }

  function createHelperTool(): FunctionTool {
    return new FunctionTool({
      name: 'helperTool',
      description: 'Helper function tool.',
      execute: async () => ({ok: true}),
    });
  }

  function createPropagatingAgentTool(): AgentTool {
    return new AgentTool({
      agent: new LlmAgent({
        name: 'groundedSubAgent',
        model: new MockLlm({
          content: {role: 'model', parts: [{text: 'sub answer'}]},
        }),
      }),
      propagateGroundingMetadata: true,
    });
  }

  const groundingCases: readonly GroundingCase[] = [
    {
      name: 'with no tools and no grounding metadata',
      buildTools: () => [],
      stateMetadata: undefined,
      expectMetadata: false,
    },
    {
      name: 'with wrapped GoogleSearchTool and valid grounding metadata',
      buildTools: () => [
        new GoogleSearchTool({bypassMultiToolsLimit: true}),
        createHelperTool(),
      ],
      stateMetadata: sampleGroundingMetadata,
      expectMetadata: true,
    },
    {
      name: 'with non-propagating tool and valid grounding metadata',
      buildTools: () => [createHelperTool()],
      stateMetadata: sampleGroundingMetadata,
      expectMetadata: false,
    },
    {
      name: 'with wrapped GoogleSearchTool and missing grounding metadata',
      buildTools: () => [
        new GoogleSearchTool({bypassMultiToolsLimit: true}),
        createHelperTool(),
      ],
      stateMetadata: undefined,
      expectMetadata: false,
    },
    {
      name: 'with wrapped GoogleSearchTool and empty grounding metadata',
      buildTools: () => [
        new GoogleSearchTool({bypassMultiToolsLimit: true}),
        createHelperTool(),
      ],
      stateMetadata: {},
      expectMetadata: false,
    },
    {
      name: 'with propagating AgentTool and valid grounding metadata',
      buildTools: () => [createPropagatingAgentTool()],
      stateMetadata: sampleGroundingMetadata,
      expectMetadata: true,
    },
    {
      name: 'with propagating AgentTool and empty grounding metadata',
      buildTools: () => [createPropagatingAgentTool()],
      stateMetadata: {},
      expectMetadata: false,
    },
  ];

  async function runSingleTurn(options: {
    agent: LlmAgent;
    stateMetadata: unknown;
    plugins?: BasePlugin[];
  }): Promise<Event[]> {
    const state: Record<string, unknown> = {};
    if (options.stateMetadata !== undefined) {
      state['temp:_adk_grounding_metadata'] = options.stateMetadata;
    }
    const session = createSession({
      id: 'sess-grounding',
      appName: 'grounding-app',
      userId: 'user-1',
      state,
      events: [
        createEvent({
          invocationId: 'inv-grounding',
          author: 'user',
          content: {role: 'user', parts: [{text: 'answer with sources'}]},
        }),
      ],
    });
    const ctx = new InvocationContext({
      invocationId: 'inv-grounding',
      agent: options.agent,
      session,
      pluginManager: new PluginManager(options.plugins ?? []),
    });
    const events: Event[] = [];
    for await (const event of options.agent.runAsync(ctx)) {
      events.push(event);
    }
    return events;
  }

  it.each(groundingCases)(
    'propagates grounding metadata without afterModelCallback $name',
    async ({buildTools, stateMetadata, expectMetadata}) => {
      const modelResponse: LlmResponse = {
        content: {role: 'model', parts: [{text: 'model answer'}]},
      };
      const agent = new LlmAgent({
        name: 'groundingAgent',
        model: new MockLlm(modelResponse),
        tools: buildTools(),
      });

      const events = await runSingleTurn({agent, stateMetadata});
      expect(events).toHaveLength(1);
      expect(events[0]?.content?.parts?.[0]?.text).toBe('model answer');
      expect(events[0]?.groundingMetadata).toEqual(
        expectMetadata ? sampleGroundingMetadata : undefined,
      );
      expect(modelResponse.groundingMetadata).toBeUndefined();
    },
  );

  it.each(groundingCases)(
    'propagates grounding metadata with agent afterModelCallback override $name',
    async ({buildTools, stateMetadata, expectMetadata}) => {
      const modelResponse: LlmResponse = {
        content: {role: 'model', parts: [{text: 'original answer'}]},
        usageMetadata: {promptTokenCount: 12, candidatesTokenCount: 4},
        modelVersion: 'gemini-flash-latest',
      };
      const callbackOverride: LlmResponse = {
        content: {role: 'model', parts: [{text: 'callback override'}]},
      };
      const afterModelSpy = vi.fn(() => callbackOverride);
      const agent = new LlmAgent({
        name: 'groundingCallbackAgent',
        model: new MockLlm(modelResponse),
        tools: buildTools(),
        afterModelCallback: afterModelSpy,
      });

      const events = await runSingleTurn({agent, stateMetadata});
      expect(afterModelSpy).toHaveBeenCalledTimes(1);
      expect(events).toHaveLength(1);
      expect(events[0]?.content?.parts?.[0]?.text).toBe('callback override');
      expect(events[0]?.usageMetadata).toEqual(modelResponse.usageMetadata);
      expect(events[0]?.modelVersion).toBe('gemini-flash-latest');
      expect(events[0]?.groundingMetadata).toEqual(
        expectMetadata ? sampleGroundingMetadata : undefined,
      );
      expect(callbackOverride.groundingMetadata).toBeUndefined();
    },
  );

  it.each(groundingCases)(
    'propagates grounding metadata with plugin afterModelCallback override $name',
    async ({buildTools, stateMetadata, expectMetadata}) => {
      const modelResponse: LlmResponse = {
        content: {role: 'model', parts: [{text: 'original answer'}]},
        usageMetadata: {promptTokenCount: 15, candidatesTokenCount: 5},
        modelVersion: 'gemini-flash-latest',
      };
      const pluginOverride: LlmResponse = {
        content: {role: 'model', parts: [{text: 'plugin override'}]},
      };
      const plugin = new MockPlugin('groundingPlugin');
      plugin.afterModelResponse = pluginOverride;
      const pluginSpy = vi.spyOn(plugin, 'afterModelCallback');
      const agent = new LlmAgent({
        name: 'groundingPluginAgent',
        model: new MockLlm(modelResponse),
        tools: buildTools(),
      });

      const events = await runSingleTurn({
        agent,
        stateMetadata,
        plugins: [plugin],
      });
      expect(pluginSpy).toHaveBeenCalledTimes(1);
      expect(events).toHaveLength(1);
      expect(events[0]?.content?.parts?.[0]?.text).toBe('plugin override');
      expect(events[0]?.usageMetadata).toEqual(modelResponse.usageMetadata);
      expect(events[0]?.modelVersion).toBe('gemini-flash-latest');
      expect(events[0]?.groundingMetadata).toEqual(
        expectMetadata ? sampleGroundingMetadata : undefined,
      );
      expect(pluginOverride.groundingMetadata).toBeUndefined();
    },
  );

  it('attaches sub-agent groundingMetadata onto the parent final response via InMemoryRunner without persisting temp state', async () => {
    class GroundingMockLlm extends BaseLlm {
      callCount = 0;

      constructor(private readonly turns: readonly LlmResponse[][]) {
        super({model: 'gemini-flash-latest'});
      }

      override async *generateContentAsync(
        _request: LlmRequest,
      ): AsyncGenerator<LlmResponse, void, void> {
        yield* this.turns[this.callCount++] ?? [];
      }

      override async connect(
        _llmRequest: LlmRequest,
      ): Promise<BaseLlmConnection> {
        return new MockLlmConnection();
      }
    }

    const sharedModel = new GroundingMockLlm([
      [
        {
          content: {
            role: 'model',
            parts: [
              {
                functionCall: {
                  id: 'fc-search-1',
                  name: 'google_search_agent',
                  args: {request: 'latest release notes'},
                },
              },
            ],
          },
        },
      ],
      [
        {
          content: {
            role: 'model',
            parts: [{text: 'search sub-agent summary'}],
          },
          groundingMetadata: sampleGroundingMetadata,
        },
      ],
      [
        {
          content: {
            role: 'model',
            parts: [{text: 'parent grounded final answer'}],
          },
        },
      ],
    ]);

    const parentAgent = new LlmAgent({
      name: 'parentSearchAgent',
      model: sharedModel,
      tools: [
        new GoogleSearchTool({bypassMultiToolsLimit: true}),
        createHelperTool(),
      ],
    });
    const runner = new InMemoryRunner({
      agent: parentAgent,
      appName: 'grounding-e2e-app',
    });
    const session = await runner.sessionService.createSession({
      appName: 'grounding-e2e-app',
      userId: 'user-1',
    });

    const events: Event[] = [];
    for await (const event of runner.runAsync({
      userId: 'user-1',
      sessionId: session.id,
      newMessage: {role: 'user', parts: [{text: 'find latest release notes'}]},
    })) {
      events.push(event);
    }

    const finalEvent = events[events.length - 1];
    expect(finalEvent?.content?.parts?.[0]?.text).toBe(
      'parent grounded final answer',
    );
    expect(finalEvent?.groundingMetadata).toEqual(sampleGroundingMetadata);

    for (const event of events) {
      expect(
        Object.hasOwn(
          event.actions.stateDelta ?? {},
          'temp:_adk_grounding_metadata',
        ),
      ).toBe(false);
    }

    const persistedSession = await runner.sessionService.getSession({
      appName: 'grounding-e2e-app',
      userId: 'user-1',
      sessionId: session.id,
    });
    expect(
      Object.hasOwn(
        persistedSession?.state ?? {},
        'temp:_adk_grounding_metadata',
      ),
    ).toBe(false);
  });

  it('caches canonicalTools fallback across SSE streaming chunks when temp grounding metadata is present', async () => {
    const getToolsSpy = vi.fn(async () => [createHelperTool()]);

    class CountingToolset extends BaseToolset {
      constructor() {
        super([]);
      }

      override async getTools(_context?: ReadonlyContext): Promise<BaseTool[]> {
        return getToolsSpy();
      }

      override async close(): Promise<void> {}
    }

    let getToolsCallsBeforeStream = 0;

    class ObservingStreamingLlm extends StreamingMockLlm {
      override async *generateContentAsync(
        request: LlmRequest,
        stream?: boolean,
        abortSignal?: AbortSignal,
      ): AsyncGenerator<LlmResponse, void, void> {
        getToolsCallsBeforeStream = getToolsSpy.mock.calls.length;
        yield* super.generateContentAsync(request, stream, abortSignal);
      }
    }

    const streamingLlm = new ObservingStreamingLlm([
      {
        content: {role: 'model', parts: [{text: 'chunk 1'}]},
        partial: true,
      },
      {
        content: {role: 'model', parts: [{text: 'chunk 2'}]},
        partial: true,
      },
      {
        content: {role: 'model', parts: [{text: 'chunk 1chunk 2'}]},
        partial: false,
        turnComplete: true,
      },
    ]);

    const agent = new LlmAgent({
      name: 'streamingGroundingAgent',
      model: streamingLlm,
      tools: [new CountingToolset()],
    });
    const session = createSession({
      id: 'sess-sse-grounding',
      appName: 'sse-app',
      userId: 'user-1',
      state: {'temp:_adk_grounding_metadata': sampleGroundingMetadata},
      events: [
        createEvent({
          invocationId: 'inv-sse-grounding',
          author: 'user',
          content: {role: 'user', parts: [{text: 'stream answer'}]},
        }),
      ],
    });
    const ctx = new InvocationContext({
      invocationId: 'inv-sse-grounding',
      agent,
      session,
      runConfig: createRunConfig({streamingMode: StreamingMode.SSE}),
      pluginManager: new PluginManager(),
    });

    const events: Event[] = [];
    for await (const event of agent.runAsync(ctx)) {
      events.push(event);
    }

    expect(events).toHaveLength(3);
    expect(getToolsSpy.mock.calls.length - getToolsCallsBeforeStream).toBe(0);
    for (const event of events) {
      expect(event.groundingMetadata).toBeUndefined();
    }
  });

  it('lazily populates canonicalToolsCache once when callLlmAsync starts with a cold cache', async () => {
    const spy = vi.fn(async () => [createPropagatingAgentTool()]);
    const agent = new TestLlmAgent({
      name: 'coldCacheAgent',
      model: new StreamingMockLlm([
        {content: {role: 'model', parts: [{text: 'c1'}]}, partial: true},
        {content: {role: 'model', parts: [{text: 'c2'}]}, partial: true},
        {content: {role: 'model', parts: [{text: 'c1c2'}]}, partial: false},
      ]),
      tools: [
        new (class extends BaseToolset {
          override getTools = spy;
        })([]),
      ],
    });
    const ctx = new InvocationContext({
      invocationId: 'inv-cold-cache',
      agent,
      session: createSession({
        id: 'sess-cold-cache',
        appName: 'cacheApp',
        state: {'temp:_adk_grounding_metadata': sampleGroundingMetadata},
      }),
      runConfig: createRunConfig({streamingMode: StreamingMode.SSE}),
      pluginManager: new PluginManager(),
    });
    const responses: LlmResponse[] = [];
    for await (const r of agent.testCallLlmAsync(
      ctx,
      {contents: [], liveConnectConfig: {}, toolsDict: {}},
      createEvent({invocationId: 'inv-cold-cache', author: 'coldCacheAgent'}),
    )) {
      responses.push(r);
    }
    expect(responses).toHaveLength(3);
    expect(spy).toHaveBeenCalledTimes(1);
    expect(ctx.canonicalToolsCache).toHaveLength(1);
    for (const r of responses) {
      expect(r.groundingMetadata).toEqual(sampleGroundingMetadata);
    }
  });

  it('resets canonicalToolsCache between steps and isolates caches across transferred sub-agents', async () => {
    const parentCaches: Array<string[] | undefined> = [];
    let childCache: string[] | undefined;
    const mkTool = (name: string) =>
      new FunctionTool({name, description: name, execute: () => ({ok: true})});
    const spyToolset = (getTools: () => Promise<BaseTool[]>) =>
      new (class extends BaseToolset {
        override getTools = getTools;
      })([]);
    const parentAgent = new LlmAgent({
      name: 'parentCacheAgent',
      model: new CountingMockLlm([
        functionCallTurn('helperTool', {}),
        functionCallTurn('triggerTransfer', {}),
      ]),
      tools: [
        spyToolset(async () => [
          createTransferTriggerTool('childCacheAgent'),
          parentCaches.length === 0
            ? createHelperTool()
            : mkTool('stepTwoTool'),
        ]),
      ],
      afterModelCallback: ({context}) => {
        parentCaches.push(
          context.invocationContext.canonicalToolsCache?.map((t) => t.name),
        );
        return undefined;
      },
      subAgents: [
        new LlmAgent({
          name: 'childCacheAgent',
          model: new CountingMockLlm([
            [{content: {role: 'model', parts: [{text: 'child done'}]}}],
          ]),
          tools: [spyToolset(async () => [mkTool('childOnlyTool')])],
          afterModelCallback: ({context}) => {
            childCache = context.invocationContext.canonicalToolsCache?.map(
              (t) => t.name,
            );
            return undefined;
          },
        }),
      ],
    });
    const events = await runSingleTurn({
      agent: parentAgent,
      stateMetadata: sampleGroundingMetadata,
    });
    expect(parentCaches).toEqual([
      ['triggerTransfer', 'helperTool'],
      ['triggerTransfer', 'stepTwoTool'],
    ]);
    expect(childCache).toEqual(['childOnlyTool']);
    expect(events.at(-1)?.content?.parts?.[0]?.text).toBe('child done');
  });
});

function stubOfflineApiKeyEnv(): void {
  vi.stubEnv('GOOGLE_API_KEY', undefined);
  vi.stubEnv('GEMINI_API_KEY', undefined);
  vi.stubEnv('GOOGLE_GENAI_API_KEY', undefined);
  vi.stubEnv('GOOGLE_GENAI_USE_VERTEXAI', undefined);
}

function createDeferred<T = void>() {
  let resolve: (value: T) => void = () => {};
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return {promise, resolve};
}

function snapshotTestRequest(llmRequest: LlmRequest): LlmRequest {
  return {
    ...llmRequest,
    contents: structuredClone(llmRequest.contents),
    config: llmRequest.config
      ? {
          ...llmRequest.config,
          tools: llmRequest.config.tools
            ? structuredClone(llmRequest.config.tools)
            : undefined,
        }
      : undefined,
  };
}

class StubOverrideLlm extends BaseLlm {
  readonly recordedRequests: LlmRequest[] = [];
  private readonly chunksByCall: LlmResponse[][];
  private readonly mutateRequestInPlace?: (request: LlmRequest) => void;
  private readonly onGenerate?: () => Promise<void> | void;
  private callIndex = 0;

  constructor(options: {
    model: string;
    chunksByCall?: LlmResponse[][];
    mutateRequestInPlace?: (request: LlmRequest) => void;
    onGenerate?: () => Promise<void> | void;
  }) {
    super({model: options.model});
    this.chunksByCall = options.chunksByCall ?? [
      [{content: {role: 'model', parts: [{text: 'ok'}]}, partial: false}],
    ];
    this.mutateRequestInPlace = options.mutateRequestInPlace;
    this.onGenerate = options.onGenerate;
  }

  override async *generateContentAsync(
    llmRequest: LlmRequest,
  ): AsyncGenerator<LlmResponse, void, void> {
    this.recordedRequests.push(snapshotTestRequest(llmRequest));
    this.mutateRequestInPlace?.(llmRequest);
    await this.onGenerate?.();
    const chunks =
      this.chunksByCall[
        Math.min(this.callIndex, this.chunksByCall.length - 1)
      ] ?? [];
    this.callIndex++;
    for (const chunk of chunks) {
      yield chunk;
    }
  }

  override async connect(): Promise<BaseLlmConnection> {
    const connection = new MockLlmConnection();
    let yielded = false;
    connection.receive = async function* () {
      if (!yielded) {
        yielded = true;
        yield {
          content: {role: 'model', parts: [{text: 'cfc reply'}]},
          turnComplete: true,
        };
      }
    };
    return connection;
  }
}

class ModelOverrideTestPlugin extends BasePlugin {
  readonly beforeModelCallRequests: LlmRequest[] = [];

  constructor(
    private readonly resolver: (params: {
      invocationContext: InvocationContext;
      agent: LlmAgent;
    }) => BaseLlm | undefined | Promise<BaseLlm | undefined>,
    private readonly onBeforeModelCall?: (params: {
      invocationContext: InvocationContext;
      agent: LlmAgent;
      llmRequest: LlmRequest;
    }) => void,
  ) {
    super('modelOverrideTestPlugin');
  }

  override async resolveModelOverride(params: {
    invocationContext: InvocationContext;
    agent: LlmAgent;
  }): Promise<BaseLlm | undefined> {
    return this.resolver(params);
  }

  override async beforeModelCall(params: {
    invocationContext: InvocationContext;
    agent: LlmAgent;
    llmRequest: LlmRequest;
  }): Promise<void> {
    this.beforeModelCallRequests.push(snapshotTestRequest(params.llmRequest));
    this.onBeforeModelCall?.(params);
  }
}

async function runDirectInvocation(options: {
  agent: LlmAgent;
  plugins: BasePlugin[];
  session?: Session;
  invocationId?: string;
  streamingMode?: StreamingMode;
  text?: string;
}): Promise<Event[]> {
  const sessionService = new InMemorySessionService();
  const session =
    options.session ??
    createSession({
      id: `sess-${options.invocationId ?? '1'}`,
      appName: 'overrideApp',
      userId: 'user-1',
      events: [
        createEvent({
          invocationId: options.invocationId ?? 'inv-1',
          author: 'user',
          content: {role: 'user', parts: [{text: options.text ?? 'hello'}]},
        }),
      ],
    });
  const ctx = new InvocationContext({
    invocationId: options.invocationId ?? 'inv-1',
    agent: options.agent,
    session,
    sessionService,
    pluginManager: new PluginManager(options.plugins),
    runConfig: createRunConfig({
      streamingMode: options.streamingMode ?? StreamingMode.NONE,
    }),
  });
  const events: Event[] = [];
  for await (const event of options.agent.runAsync(ctx)) {
    events.push(event);
  }
  return events;
}

describe('LlmAgent model override hook', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  });

  it('streams partial and final chunks offline on a string-model agent without calling LLMRegistry.newLlm', async () => {
    stubOfflineApiKeyEnv();
    const newLlmSpy = vi.spyOn(LLMRegistry, 'newLlm');
    const overrideLlm = new StubOverrideLlm({
      model: 'gemini-flash-latest',
      chunksByCall: [
        [
          {content: {role: 'model', parts: [{text: 'hel'}]}, partial: true},
          {content: {role: 'model', parts: [{text: 'lo'}]}, partial: true},
          {content: {role: 'model', parts: [{text: 'hello'}]}, partial: false},
        ],
      ],
    });
    const agent = new LlmAgent({
      name: 'offlineAgent',
      model: 'gemini-flash-latest',
    });

    const events = await runDirectInvocation({
      agent,
      plugins: [new ModelOverrideTestPlugin(() => overrideLlm)],
      streamingMode: StreamingMode.SSE,
    });

    expect(newLlmSpy).not.toHaveBeenCalled();
    expect(events.map((e) => e.content?.parts?.[0]?.text)).toEqual([
      'hel',
      'lo',
      'hello',
    ]);
    expect(events.map((e) => e.partial)).toEqual([true, true, false]);
  });

  it('inherits parent configured string model without calling LLMRegistry.newLlm', async () => {
    stubOfflineApiKeyEnv();
    const newLlmSpy = vi.spyOn(LLMRegistry, 'newLlm');
    let overrideLlm: StubOverrideLlm | undefined;
    const childAgent = new LlmAgent({name: 'childAgent'});
    new LlmAgent({
      name: 'parentAgent',
      model: 'gemini-2.5-pro',
      subAgents: [childAgent],
    });

    const plugin = new ModelOverrideTestPlugin(({agent}) => {
      const configured = agent.configuredModel;
      if (typeof configured !== 'string') {
        return undefined;
      }
      overrideLlm ??= new StubOverrideLlm({model: configured});
      return overrideLlm;
    });

    const events = await runDirectInvocation({
      agent: childAgent,
      plugins: [plugin],
    });

    expect(newLlmSpy).not.toHaveBeenCalled();
    expect(events).toHaveLength(1);
    expect(overrideLlm?.recordedRequests[0]?.model).toBe('gemini-2.5-pro');
  });

  it('isolates distinct overrides across concurrent await-interleaved invocations on one agent', async () => {
    stubOfflineApiKeyEnv();
    const startedFirst = createDeferred();
    const releaseFirst = createDeferred();
    const llmOne = new StubOverrideLlm({
      model: 'gemini-flash-latest',
      chunksByCall: [
        [
          {
            content: {role: 'model', parts: [{text: 'reply-1'}]},
            partial: false,
          },
        ],
      ],
      onGenerate: async () => {
        startedFirst.resolve();
        await releaseFirst.promise;
      },
    });
    const llmTwo = new StubOverrideLlm({
      model: 'gemini-flash-latest',
      chunksByCall: [
        [
          {
            content: {role: 'model', parts: [{text: 'reply-2'}]},
            partial: false,
          },
        ],
      ],
    });
    const sharedAgent = new LlmAgent({
      name: 'sharedAgent',
      model: 'gemini-flash-latest',
    });
    const plugin = new ModelOverrideTestPlugin(({invocationContext}) =>
      invocationContext.invocationId === 'inv-1' ? llmOne : llmTwo,
    );

    const runOne = runDirectInvocation({
      agent: sharedAgent,
      plugins: [plugin],
      invocationId: 'inv-1',
    });
    await startedFirst.promise;
    const eventsTwo = await runDirectInvocation({
      agent: sharedAgent,
      plugins: [plugin],
      invocationId: 'inv-2',
    });
    releaseFirst.resolve();
    const eventsOne = await runOne;

    expect(eventsOne[0]?.content?.parts?.[0]?.text).toBe('reply-1');
    expect(eventsTwo[0]?.content?.parts?.[0]?.text).toBe('reply-2');
  });

  it('falls back to canonicalModel when resolveModelOverride returns undefined', async () => {
    const fallbackLlm = new StubOverrideLlm({
      model: 'fallback-model',
      chunksByCall: [
        [
          {
            content: {role: 'model', parts: [{text: 'canonical'}]},
            partial: false,
          },
        ],
      ],
    });
    const agent = new LlmAgent({name: 'fallbackAgent', model: fallbackLlm});

    const events = await runDirectInvocation({
      agent,
      plugins: [new ModelOverrideTestPlugin(() => undefined)],
    });

    expect(events[0]?.content?.parts?.[0]?.text).toBe('canonical');
  });

  it('rejects non-BaseLlm override returns with TypeError', async () => {
    const agent = new LlmAgent({
      name: 'badOverrideAgent',
      model: 'gemini-flash-latest',
    });
    class BadOverridePlugin extends BasePlugin {}
    const badPlugin = new BadOverridePlugin('badPlugin');
    Reflect.defineProperty(badPlugin, 'resolveModelOverride', {
      value: () => ({notAModel: true}),
    });

    const ctx = new InvocationContext({
      invocationId: 'inv-bad-override',
      agent,
      session: createSession({
        id: 'sess-bad-override',
        appName: 'overrideApp',
        userId: 'user-1',
      }),
      sessionService: new InMemorySessionService(),
      pluginManager: new PluginManager([badPlugin]),
    });

    await expect(agent.resolveLlm(ctx)).rejects.toThrow(TypeError);
  });

  it('preserves concrete Gemini useInteractionsApi and Vertex outputSchema-with-tools capabilities during override', async () => {
    stubOfflineApiKeyEnv();
    // Pinned Gemini 2+ model to test Vertex outputSchema-with-tools capability preservation.
    const concreteGemini = new Gemini({
      model: 'gemini-2.5-flash',
      vertexai: true,
      project: 'test-project',
      location: 'us-central1',
      useInteractionsApi: true,
    });
    const overrideLlm = new StubOverrideLlm({
      model: 'gemini-2.5-flash',
      chunksByCall: [
        [
          {
            content: {role: 'model', parts: [{text: '{"answer":"ok"}'}]},
            partial: false,
          },
        ],
      ],
    });
    const agent = new LlmAgent({
      name: 'vertexInteractionsAgent',
      model: concreteGemini,
      outputSchema: z4.object({answer: z4.string()}),
      tools: [
        new FunctionTool({
          name: 'ping',
          description: 'Ping',
          execute: async () => ({ok: true}),
        }),
      ],
    });
    const session = createSession({
      id: 'sess-interactions',
      appName: 'overrideApp',
      userId: 'user-1',
      events: [
        createEvent({
          invocationId: 'inv-prev',
          author: 'vertexInteractionsAgent',
          interactionId: 'interaction-42',
          content: {role: 'model', parts: [{text: 'prior'}]},
        }),
        createEvent({
          invocationId: 'inv-cur',
          author: 'user',
          content: {role: 'user', parts: [{text: 'next'}]},
        }),
      ],
    });

    await runDirectInvocation({
      agent,
      session,
      invocationId: 'inv-cur',
      plugins: [new ModelOverrideTestPlugin(() => overrideLlm)],
    });

    const sentRequest = overrideLlm.recordedRequests[0];
    expect(sentRequest?.previousInteractionId).toBe('interaction-42');
    expect(sentRequest?.config?.responseSchema).toBeDefined();
    expect(
      sentRequest?.config?.tools?.some((tool) =>
        'functionDeclarations' in tool
          ? tool.functionDeclarations?.some(
              (decl) => decl.name === SET_MODEL_RESPONSE_TOOL_NAME,
            )
          : false,
      ),
    ).toBe(false);
  });

  it('resolves GoogleSearchAgentTool offline via configuredModel and via resolveLlm fallback without LLMRegistry.newLlm', async () => {
    stubOfflineApiKeyEnv();
    const newLlmSpy = vi.spyOn(LLMRegistry, 'newLlm');
    const overrideLlm = new StubOverrideLlm({model: 'gemini-flash-latest'});
    const plugin = new ModelOverrideTestPlugin(() => overrideLlm);
    const otherTool = new FunctionTool({
      name: 'helperTool',
      description: 'Helper',
      execute: async () => ({ok: true}),
    });

    const stringModelAgent = new LlmAgent({
      name: 'searchStrAgent',
      model: 'gemini-flash-latest',
      tools: [otherTool, new GoogleSearchTool({bypassMultiToolsLimit: true})],
    });
    const stringTools = await stringModelAgent.canonicalTools(
      new ReadonlyContext(
        new InvocationContext({
          invocationId: 'inv-str-tool',
          agent: stringModelAgent,
          session: createSession({
            id: 'sess-str-tool',
            appName: 'overrideApp',
            userId: 'user-1',
          }),
          sessionService: new InMemorySessionService(),
          pluginManager: new PluginManager([plugin]),
        }),
      ),
    );
    expect(isGoogleSearchAgentTool(stringTools[1])).toBe(true);
    expect(newLlmSpy).not.toHaveBeenCalled();

    const modelLessAgent = new LlmAgent({
      name: 'searchModelLessAgent',
      tools: [otherTool, new GoogleSearchTool({bypassMultiToolsLimit: true})],
    });
    const resolveLlmSpy = vi.spyOn(modelLessAgent, 'resolveLlm');
    const modelLessTools = await modelLessAgent.canonicalTools(
      new ReadonlyContext(
        new InvocationContext({
          invocationId: 'inv-modelless-tool',
          agent: modelLessAgent,
          session: createSession({
            id: 'sess-modelless-tool',
            appName: 'overrideApp',
            userId: 'user-1',
          }),
          sessionService: new InMemorySessionService(),
          pluginManager: new PluginManager([plugin]),
        }),
      ),
    );
    expect(resolveLlmSpy).toHaveBeenCalledOnce();
    expect(isGoogleSearchAgentTool(modelLessTools[1])).toBe(true);
    expect(newLlmSpy).not.toHaveBeenCalled();
  });

  it('supports Runner.runAsync with supportCfc offline on gemini-2.5-flash via override without calling LLMRegistry.newLlm', async () => {
    stubOfflineApiKeyEnv();
    const newLlmSpy = vi.spyOn(LLMRegistry, 'newLlm');
    const overrideLlm = new StubOverrideLlm({model: 'gemini-2.5-flash'});
    const runner = new Runner({
      appName: 'cfcApp',
      agent: new LlmAgent({name: 'cfcAgent', model: 'gemini-2.5-flash'}),
      sessionService: new InMemorySessionService(),
      plugins: [new ModelOverrideTestPlugin(() => overrideLlm)],
    });
    const session = await runner.sessionService.createSession({
      appName: 'cfcApp',
      userId: 'user-1',
    });

    const events: Event[] = [];
    for await (const event of runner.runAsync({
      userId: 'user-1',
      sessionId: session.id,
      newMessage: {role: 'user', parts: [{text: 'hello cfc'}]},
      runConfig: createRunConfig({supportCfc: true}),
    })) {
      events.push(event);
    }

    expect(newLlmSpy).not.toHaveBeenCalled();
    expect(
      events.some((e) => e.content?.parts?.[0]?.text === 'cfc reply'),
    ).toBe(true);
  });

  it('rejects unsupported supportCfc models in Runner before LLMRegistry.newLlm, plugin callbacks, or session append', async () => {
    stubOfflineApiKeyEnv();
    const newLlmSpy = vi.spyOn(LLMRegistry, 'newLlm');
    const callbackSpy = vi.fn();
    class SpyRunPlugin extends BasePlugin {
      constructor() {
        super('spyRunPlugin');
      }
      override async onUserMessageCallback() {
        callbackSpy('onUserMessageCallback');
        return undefined;
      }
      override async beforeRunCallback() {
        callbackSpy('beforeRunCallback');
        return undefined;
      }
    }
    const runner = new Runner({
      appName: 'cfcRejectApp',
      agent: new LlmAgent({name: 'cfcLegacyAgent', model: 'gemini-1.5-flash'}),
      sessionService: new InMemorySessionService(),
      plugins: [new SpyRunPlugin()],
    });
    const session = await runner.sessionService.createSession({
      appName: 'cfcRejectApp',
      userId: 'user-1',
    });

    await expect(
      (async () => {
        for await (const _ of runner.runAsync({
          userId: 'user-1',
          sessionId: session.id,
          newMessage: {role: 'user', parts: [{text: 'hello'}]},
          runConfig: createRunConfig({supportCfc: true}),
        })) {
          // drain
        }
      })(),
    ).rejects.toThrow('CFC is not supported for model: gemini-1.5-flash');

    expect(newLlmSpy).not.toHaveBeenCalled();
    expect(callbackSpy).not.toHaveBeenCalled();
    const persisted = await runner.sessionService.getSession({
      appName: 'cfcRejectApp',
      userId: 'user-1',
      sessionId: session.id,
    });
    expect(persisted?.events).toEqual([]);
  });

  it('invokes beforeModelCall after beforeModelCallback, excludes generateContentAsync mutations, and skips on short-circuit', async () => {
    const overrideLlm = new StubOverrideLlm({
      model: 'gemini-flash-latest',
      mutateRequestInPlace: (req) => {
        req.contents.push({role: 'user', parts: [{text: 'in-place-mutation'}]});
      },
    });
    const plugin = new ModelOverrideTestPlugin(() => overrideLlm);
    const mutatingAgent = new LlmAgent({
      name: 'beforeCallMutateAgent',
      model: 'gemini-flash-latest',
      beforeModelCallback: ({request}) => {
        request.contents.push({role: 'user', parts: [{text: 'from-callback'}]});
        return undefined;
      },
    });

    await runDirectInvocation({agent: mutatingAgent, plugins: [plugin]});

    expect(plugin.beforeModelCallRequests).toHaveLength(1);
    const capturedTexts = plugin.beforeModelCallRequests[0]?.contents.map(
      (c) => c.parts?.[0]?.text,
    );
    expect(capturedTexts).toEqual(['hello', 'from-callback']);

    const shortCircuitPlugin = new ModelOverrideTestPlugin(() => overrideLlm);
    const shortCircuitAgent = new LlmAgent({
      name: 'shortCircuitAgent',
      model: 'gemini-flash-latest',
      beforeModelCallback: () => ({
        content: {role: 'model', parts: [{text: 'short-circuited'}]},
        partial: false,
      }),
    });

    const shortCircuitEvents = await runDirectInvocation({
      agent: shortCircuitAgent,
      plugins: [shortCircuitPlugin],
    });
    expect(shortCircuitEvents[0]?.content?.parts?.[0]?.text).toBe(
      'short-circuited',
    );
    expect(shortCircuitPlugin.beforeModelCallRequests).toHaveLength(0);
  });
});

function createTransferTriggerTool(targetAgentName: string): FunctionTool {
  return new FunctionTool({
    name: 'triggerTransfer',
    description: 'Queues a transfer to a specified agent name.',
    execute: (_args, toolContext) => {
      if (!toolContext) {
        throw new Error('toolContext is required.');
      }
      toolContext.actions.transferToAgent = targetAgentName;
      return {queued: targetAgentName};
    },
  });
}

async function runTransferExpectingErrorEvent(
  rootAgent: LlmAgent,
): Promise<Event | undefined> {
  const runner = new InMemoryRunner({
    agent: rootAgent,
    appName: 'agentNotFoundApp',
  });
  const session = await runner.sessionService.createSession({
    appName: 'agentNotFoundApp',
    userId: 'user-1',
  });
  const events: Event[] = [];
  for await (const event of runner.runAsync({
    userId: session.userId,
    sessionId: session.id,
    newMessage: {role: 'user', parts: [{text: 'transfer'}]},
  })) {
    events.push(event);
  }
  return events.find((event) => event.errorMessage !== undefined);
}

describe('LlmAgent agent-not-found error messages', () => {
  it('includes missing agent name, available agents, possible causes, and suggested fixes', async () => {
    const rootAgent = new LlmAgent({
      name: 'root',
      model: new CountingMockLlm([functionCallTurn('triggerTransfer', {})]),
      tools: [createTransferTriggerTool('nonexistentAgent')],
      subAgents: [
        new LlmAgent({name: 'agentA', model: 'gemini-flash-latest'}),
        new LlmAgent({name: 'agentB', model: 'gemini-flash-latest'}),
      ],
    });

    const errorEvent = await runTransferExpectingErrorEvent(rootAgent);
    const errorMessage = errorEvent?.errorMessage ?? '';

    expect(errorMessage).toContain("Agent 'nonexistentAgent' not found.");
    expect(errorMessage).toContain('Available agents: root, agentA, agentB');
    expect(errorMessage).toContain('Possible causes:');
    expect(errorMessage).toContain('Suggested fixes:');
  });

  it('lists all agents across nested levels in pre-order', async () => {
    const rootAgent = new LlmAgent({
      name: 'orchestrator',
      model: new CountingMockLlm([functionCallTurn('triggerTransfer', {})]),
      tools: [createTransferTriggerTool('missingAgent')],
      subAgents: [
        new LlmAgent({
          name: 'parentAgent',
          model: 'gemini-flash-latest',
          subAgents: [
            new LlmAgent({name: 'childAgent', model: 'gemini-flash-latest'}),
          ],
        }),
        new LlmAgent({name: 'siblingAgent', model: 'gemini-flash-latest'}),
      ],
    });

    const errorEvent = await runTransferExpectingErrorEvent(rootAgent);

    expect(errorEvent?.errorMessage).toContain(
      'Available agents: orchestrator, parentAgent, childAgent, siblingAgent',
    );
  });

  it('shows all agents without truncation when more than 20 sub-agents exist', async () => {
    const subAgents = Array.from(
      {length: 100},
      (_, index) =>
        new LlmAgent({
          name: `agent${index}`,
          model: 'gemini-flash-latest',
        }),
    );
    const rootAgent = new LlmAgent({
      name: 'root',
      model: new CountingMockLlm([functionCallTurn('triggerTransfer', {})]),
      tools: [createTransferTriggerTool('nonexistent')],
      subAgents,
    });

    const errorEvent = await runTransferExpectingErrorEvent(rootAgent);
    const errorMessage = errorEvent?.errorMessage ?? '';

    expect(errorMessage).toContain('agent0');
    expect(errorMessage).toContain('agent99');
    expect(errorMessage).not.toContain('showing first 20 of');
  });
});

const modelText = (text: string, partial?: boolean): LlmResponse => ({
  content: {role: 'model', parts: [{text}]},
  ...(partial !== undefined ? {partial} : {}),
});
const noopTool = new FunctionTool({
  name: 'noopTool',
  description: 'No-op.',
  execute: () => ({ok: true}),
});
const failModel = (msg = 'model failed') => new MockLlm(null, new Error(msg));
const throwFn = (err: unknown) => () => {
  throw err;
};
const transferHost = (name: string, target: BaseAgent) =>
  new LlmAgent({
    name,
    model: new CountingMockLlm([functionCallTurn('triggerTransfer', {})]),
    tools: [createTransferTriggerTool(target.name)],
    subAgents: [target],
  });

class ScriptedModelLlm extends BaseLlm {
  private i = 0;
  constructor(
    private readonly fns: Array<() => AsyncGenerator<LlmResponse>>,
    private readonly onConnect?: () => Promise<BaseLlmConnection>,
  ) {
    super({model: 'gemini-2.5-flash'});
  }
  override async *generateContentAsync(): AsyncGenerator<LlmResponse> {
    const fn = this.fns[Math.min(this.i++, this.fns.length - 1)];
    if (fn) yield* fn();
  }
  override async connect(): Promise<BaseLlmConnection> {
    return this.onConnect ? this.onConnect() : new MockLlmConnection();
  }
}

const throwStream = (err: unknown, before?: () => void) =>
  new ScriptedModelLlm([
    async function* () {
      yield* [];
      before?.();
      throw err;
    },
  ]);

async function runEvents(opts: {
  agent: BaseAgent;
  plugins?: BasePlugin[];
  runConfig?: ReturnType<typeof createRunConfig>;
  abortSignal?: AbortSignal;
}): Promise<Event[]> {
  const runner = new InMemoryRunner({
    agent: opts.agent,
    appName: 'modelErrorApp',
    plugins: opts.plugins ?? [],
  });
  const s = await runner.sessionService.createSession({
    appName: 'modelErrorApp',
    userId: 'user-1',
  });
  const events: Event[] = [];
  for await (const e of runner.runAsync({
    userId: s.userId,
    sessionId: s.id,
    newMessage: {role: 'user', parts: [{text: 'hello'}]},
    runConfig: opts.runConfig,
    abortSignal: opts.abortSignal,
  })) {
    events.push(e);
  }
  return events;
}

describe('LlmAgent onModelErrorCallback', () => {
  afterEach(() => vi.restoreAllMocks());

  it('normalizes canonicalOnModelErrorCallbacks, recovers function calls, and gates responseProcessors', async () => {
    const cb1: SingleOnModelErrorCallback = () => undefined;
    const cb2: SingleOnModelErrorCallback = () => ({
      content: {
        role: 'model',
        parts: [{functionCall: {id: 'fc-rec', name: 'lookupItem', args: {}}}],
      },
    });
    const listConfig: OnModelErrorCallback = [cb1, cb2];
    expect(new LlmAgent({name: 'a'}).canonicalOnModelErrorCallbacks).toEqual(
      [],
    );
    expect(
      new LlmAgent({name: 'b', onModelErrorCallback: cb1})
        .canonicalOnModelErrorCallbacks,
    ).toEqual([cb1]);
    expect(
      new LlmAgent({name: 'c', onModelErrorCallback: listConfig})
        .canonicalOnModelErrorCallbacks,
    ).toEqual([cb1, cb2]);

    const procSpy = vi.fn();
    const proc = new (class extends BaseLlmResponseProcessor {
      override async *runAsync(): AsyncGenerator<Event> {
        procSpy();
        yield* [];
      }
    })();
    const toolSpy = vi.fn(() => ({item: 'recovered-data'}));
    const recovered = await runEvents({
      agent: new LlmAgent({
        name: 'recoverToolAgent',
        model: new ScriptedModelLlm([
          async function* () {
            yield* [];
            throw new Error('transient');
          },
          async function* () {
            yield modelText('final after recovery');
          },
        ]),
        tools: [
          new FunctionTool({
            name: 'lookupItem',
            description: 'Lookup.',
            execute: toolSpy,
          }),
        ],
        onModelErrorCallback: listConfig,
        responseProcessors: [proc],
      }),
    });
    expect(toolSpy).toHaveBeenCalledTimes(1);
    expect(procSpy).toHaveBeenCalledTimes(2);
    expect(recovered.at(-1)?.content?.parts?.[0]?.text).toBe(
      'final after recovery',
    );

    procSpy.mockClear();
    const unrecovered = await runEvents({
      agent: new LlmAgent({
        name: 'unrecoveredAgent',
        model: failModel('fatal model error'),
        onModelErrorCallback: cb1,
        responseProcessors: [proc],
      }),
    });
    expect(procSpy).not.toHaveBeenCalled();
    expect(unrecovered).toEqual([
      expect.objectContaining({
        errorCode: 'UNKNOWN_ERROR',
        errorMessage: 'fatal model error',
      }),
    ]);
  });

  it('recovers through afterModelCallback and postprocess in SSE and supportCfc modes', async () => {
    const suffix =
      (tag: string): SingleAfterModelCallback =>
      ({response}) =>
        modelText(
          `${response.content?.parts?.[0]?.text ?? ''} ${tag}`,
          response.partial,
        );
    const sseEvents = await runEvents({
      agent: new LlmAgent({
        name: 'sseRecoverAgent',
        model: new ScriptedModelLlm([
          async function* () {
            yield modelText('partial', true);
            throw new Error('stream dropped');
          },
        ]),
        onModelErrorCallback: () => modelText('sse recovered', false),
        afterModelCallback: suffix('[after]'),
      }),
      runConfig: createRunConfig({streamingMode: StreamingMode.SSE}),
    });
    expect(sseEvents.map((e) => e.content?.parts?.[0]?.text)).toEqual([
      'partial [after]',
      'sse recovered [after]',
    ]);

    const cfcEvents = await runEvents({
      agent: new LlmAgent({
        name: 'cfcRecoverAgent',
        model: new ScriptedModelLlm([], async () => {
          throw new Error('live connect failed');
        }),
        onModelErrorCallback: () => modelText('cfc recovered'),
        afterModelCallback: suffix('[cfc]'),
      }),
      runConfig: createRunConfig({supportCfc: true}),
    });
    expect(cfcEvents).toEqual([
      expect.objectContaining({
        author: 'cfcRecoverAgent',
        content: {role: 'model', parts: [{text: 'cfc recovered [cfc]'}]},
      }),
    ]);
  });

  it('rethrows AbortError and seals post-abort model or callback throws as INVOCATION_ABORTED', async () => {
    const onErr = vi.fn<SingleOnModelErrorCallback>(() => modelText('unused'));
    const c1 = new AbortController();
    const abortErr = Object.assign(new Error('cancelled'), {
      name: 'AbortError',
    });
    await expect(
      runEvents({
        agent: new LlmAgent({
          name: 'abortErrAgent',
          model: throwStream(abortErr, () => c1.abort()),
          onModelErrorCallback: onErr,
        }),
        abortSignal: c1.signal,
      }),
    ).rejects.toBe(abortErr);

    const c2 = new AbortController();
    const postAbort = await runEvents({
      agent: new LlmAgent({
        name: 'postAbortAgent',
        model: throwStream(new Error('socket closed'), () => c2.abort()),
        onModelErrorCallback: onErr,
      }),
      abortSignal: c2.signal,
    });
    expect(onErr).not.toHaveBeenCalled();
    expect(postAbort.map((e) => e.errorCode)).toEqual(['INVOCATION_ABORTED']);

    const c3 = new AbortController();
    const cbAbort = await runEvents({
      agent: new LlmAgent({
        name: 'postAbortCbAgent',
        model: failModel(),
        onModelErrorCallback: () => {
          c3.abort();
          throw new Error('post-abort callback failure');
        },
      }),
      abortSignal: c3.signal,
    });
    expect(cbAbort.map((e) => e.errorCode)).toEqual(['INVOCATION_ABORTED']);
  });

  it('converts non-model step errors to UNKNOWN_ERROR without invoking onModelErrorCallback', async () => {
    const onErr = vi.fn<SingleOnModelErrorCallback>(() => modelText('unused'));
    const cases = [
      {
        agent: new LlmAgent({
          name: 'beforeErr',
          model: new MockLlm(modelText('ok')),
          beforeModelCallback: throwFn(new Error('before model boom')),
          onModelErrorCallback: onErr,
        }),
        msg: 'before model boom',
      },
      {
        agent: new LlmAgent({
          name: 'reflectErr',
          model: new MockLlm({
            finishReason: FinishReason.MALFORMED_FUNCTION_CALL,
          }),
          onModelErrorCallback: onErr,
        }),
        plugins: [
          new ReflectAndRetryModelPlugin({
            maxRetries: 0,
            throwExceptionIfRetryExceeded: true,
          }),
        ],
        msg: 'retry limit',
      },
      {
        agent: new LlmAgent({
          name: 'limitErr',
          model: new CountingMockLlm([
            functionCallTurn('noopTool', {}),
            [modelText('turn 2')],
          ]),
          tools: [noopTool],
          onModelErrorCallback: onErr,
        }),
        runConfig: createRunConfig({maxLlmCalls: 1}),
        msg: 'Max number of llm calls limit',
      },
      {
        agent: new LlmAgent({
          name: 'postErr',
          model: new CountingMockLlm([functionCallTurn('noopTool', {})]),
          tools: [noopTool],
          afterToolCallback: throwFn(new Error('after tool boom')),
          onModelErrorCallback: onErr,
        }),
        msg: 'after tool boom',
      },
    ];
    for (const c of cases) {
      const events = await runEvents(c);
      expect(events.at(-1)?.errorCode).toBe('UNKNOWN_ERROR');
      expect(events.at(-1)?.errorMessage).toContain(c.msg);
    }
    expect(onErr).not.toHaveBeenCalled();
  });

  it('propagates plugin and agent onModelErrorCallback throws to error hooks and skips after hooks', async () => {
    for (const source of ['agent', 'plugin'] as const) {
      const thrown = new Error(`${source} callback boom`);
      const hooks: string[] = [];
      const observer = new (class extends BasePlugin {
        override async onModelErrorCallback() {
          if (source === 'plugin') throw thrown;
          return undefined;
        }
        override async onAgentErrorCallback() {
          hooks.push('onAgentError');
        }
        override async afterAgentCallback() {
          hooks.push('afterAgent');
          return undefined;
        }
        override async onRunErrorCallback() {
          hooks.push('onRunError');
        }
        override async afterRunCallback() {
          hooks.push('afterRun');
        }
      })('lifecycleObserver');

      const caught = await runEvents({
        agent: new LlmAgent({
          name: `${source}ThrowAgent`,
          model: failModel(),
          onModelErrorCallback:
            source === 'agent' ? throwFn(thrown) : undefined,
        }),
        plugins: [observer],
      }).catch((err: unknown) => err);

      expect(caught).toBeInstanceOf(Error);
      if (source === 'agent') expect(caught).toBe(thrown);
      else if (caught instanceof Error) expect(caught.cause).toBe(thrown);
      expect(hooks).toEqual(['onAgentError', 'onRunError']);
    }
  });

  it.each([
    {topology: 'direct', mode: 'callbackError'},
    {topology: 'direct', mode: 'callbackNonError'},
    {topology: 'direct', mode: 'streamNonError'},
    {topology: 'sequential', mode: 'callbackError'},
    {topology: 'parallel', mode: 'callbackError'},
    {topology: 'chained', mode: 'streamNonError'},
  ] as const)(
    'propagates $mode across $topology agent transfers without double logging',
    async ({topology, mode}) => {
      const errorSpy = vi.spyOn(logger, 'error').mockImplementation(() => {});
      const val: unknown =
        mode === 'callbackError'
          ? new Error('transferred callback boom')
          : `${topology}-${mode}`;
      const leaf = new LlmAgent({
        name: 'leafAgent',
        model: throwStream(
          mode === 'streamNonError' ? val : new Error('leaf failed'),
        ),
        onModelErrorCallback:
          mode === 'streamNonError' ? undefined : throwFn(val),
      });
      const target: BaseAgent =
        topology === 'sequential'
          ? new SequentialAgent({name: 'seqTarget', subAgents: [leaf]})
          : topology === 'parallel'
            ? new ParallelAgent({
                name: 'parTarget',
                subAgents: [
                  leaf,
                  new LlmAgent({
                    name: 'sib',
                    model: new MockLlm(modelText('ok')),
                  }),
                ],
              })
            : topology === 'chained'
              ? transferHost('midAgent', leaf)
              : leaf;
      const root = transferHost('rootTransferAgent', target);
      expect(await runEvents({agent: root}).catch((e: unknown) => e)).toBe(val);
      expect(errorSpy).toHaveBeenCalledTimes(mode === 'streamNonError' ? 1 : 0);
    },
  );

  it('propagates callback errors through a subclass overriding callLlmAsync via super.callLlmAsync', async () => {
    const callbackError = new Error('delegating callback boom');
    class DelegatingLlmAgent extends LlmAgent {
      protected override async *callLlmAsync(
        ctx: InvocationContext,
        req: LlmRequest,
        evt: Event,
      ): AsyncGenerator<LlmResponse> {
        yield* super.callLlmAsync(ctx, req, evt);
      }
    }
    const agent = new DelegatingLlmAgent({
      name: 'delegatingAgent',
      model: failModel(),
      onModelErrorCallback: throwFn(callbackError),
    });
    await expect(runEvents({agent})).rejects.toBe(callbackError);
  });

  it('isolates NodeTool inner callback errors from an outer transfer sink reusing the same Error', async () => {
    const shared = new Error('shared inner and outer error');
    const nested = new LlmAgent({
      name: 'nestedNodeAgent',
      inputSchema: z4.object({query: z4.string()}),
      model: failModel('nested failed'),
      onModelErrorCallback: throwFn(shared),
    });
    const caller = new LlmAgent({
      name: 'nodeToolCaller',
      model: new CountingMockLlm([
        functionCallTurn('nestedNodeAgent', {query: 'hi'}),
        [modelText('caller done')],
      ]),
      tools: [new NodeTool(nested)],
      onToolErrorCallback: () => ({handledInner: true}),
    });
    const outerThrower = new (class extends BaseAgent {
      protected override async *runAsyncImpl(): AsyncGenerator<Event> {
        yield* [];
        throw shared;
      }
      protected override async *runLiveImpl(): AsyncGenerator<Event> {
        yield* [];
      }
    })({name: 'outerThrower'});
    const root = transferHost(
      'isolationRoot',
      new SequentialAgent({
        name: 'isolatedSeq',
        subAgents: [caller, outerThrower],
      }),
    );
    const events = await runEvents({agent: root});
    expect(events.at(-1)?.errorCode).toBe('UNKNOWN_ERROR');
    expect(events.at(-1)?.errorMessage).toBe('shared inner and outer error');
  });

  it('logs non-Error throws once for both model streams and postprocess', async () => {
    const errorSpy = vi.spyOn(logger, 'error').mockImplementation(() => {});
    const streamVal = {reason: 'raw stream failure'};
    expect(
      await runEvents({
        agent: new LlmAgent({
          name: 'streamNonErr',
          model: throwStream(streamVal),
        }),
      }).catch((e: unknown) => e),
    ).toBe(streamVal);
    expect(errorSpy).toHaveBeenCalledTimes(1);

    errorSpy.mockClear();
    const postVal = {reason: 'raw postprocess failure'};
    expect(
      await runEvents({
        agent: new LlmAgent({
          name: 'postNonErr',
          model: new CountingMockLlm([functionCallTurn('noopTool', {})]),
          tools: [noopTool],
          afterToolCallback: throwFn(postVal),
        }),
      }).catch((e: unknown) => e),
    ).toBe(postVal);
    expect(errorSpy).toHaveBeenCalledTimes(1);
  });
});

describe('LlmAgent live tool behavior and responseScheduling', () => {
  it('applies declaration behavior in live mode, respects explicit BLOCKING over responseScheduling, and sends scheduling on FunctionResponse', async () => {
    const endCallTool = new FunctionTool({
      name: 'end_call',
      description: 'Ends the call.',
      execute: () => ({ended: true}),
      behavior: Behavior.NON_BLOCKING,
      responseScheduling: FunctionResponseScheduling.SILENT,
    });
    const lookupTool = new FunctionTool({
      name: 'lookup_order',
      description: 'Looks up an order.',
      execute: () => ({status: 'shipped'}),
      behavior: Behavior.BLOCKING,
    });
    const explicitBlockingWithSchedTool = new FunctionTool({
      name: 'strict_blocking',
      description: 'Explicitly blocking even though responseScheduling is set.',
      execute: () => ({strict: true}),
      behavior: Behavior.BLOCKING,
      responseScheduling: FunctionResponseScheduling.SILENT,
    });
    const alertTool = new FunctionTool({
      name: 'send_alert',
      description: 'Sends an alert.',
      execute: () => ({sent: true}),
      responseScheduling: FunctionResponseScheduling.INTERRUPT,
    });
    const cachedDecl = {
      name: 'cached_scheduled',
      description: 'Uses a cached declaration object.',
      parameters: {type: Type.OBJECT, properties: {}},
    };
    class CachedDeclTool extends BaseTool {
      constructor() {
        super({
          name: 'cached_scheduled',
          description: 'Uses a cached declaration object.',
          responseScheduling: FunctionResponseScheduling.WHEN_IDLE,
        });
      }
      override _getDeclaration() {
        return cachedDecl;
      }
      override async runAsync() {
        return {ok: true};
      }
    }
    const cachedTool = new CachedDeclTool();
    class ExplicitDeclBehaviorTool extends BaseTool {
      constructor() {
        super({
          name: 'decl_behavior_tool',
          description: 'Sets behavior directly on its declaration.',
          behavior: Behavior.NON_BLOCKING,
        });
      }
      override _getDeclaration() {
        return {
          name: 'decl_behavior_tool',
          description: 'Sets behavior directly on its declaration.',
          parameters: {type: Type.OBJECT, properties: {}},
          behavior: Behavior.BLOCKING,
        };
      }
      override async runAsync() {
        return {ok: true};
      }
    }
    const declBehaviorTool = new ExplicitDeclBehaviorTool();

    let capturedRequest: LlmRequest | undefined;
    const sentContents: Content[] = [];
    const liveQueue = new LiveRequestQueue();

    class ScriptedLiveLlm extends BaseLlm {
      constructor() {
        super({model: 'scripted-live'});
      }
      override async *generateContentAsync(): AsyncGenerator<
        LlmResponse,
        void
      > {
        yield {content: {role: 'model', parts: [{text: 'unused'}]}};
      }
      override async connect(
        llmRequest: LlmRequest,
      ): Promise<BaseLlmConnection> {
        capturedRequest = llmRequest;
        const responseQueue = new AsyncQueue<LlmResponse>();
        responseQueue.push({
          content: {
            role: 'model',
            parts: [
              {functionCall: {id: 'fc-end', name: 'end_call', args: {}}},
              {
                functionCall: {
                  id: 'fc-lookup',
                  name: 'lookup_order',
                  args: {},
                },
              },
              {
                functionCall: {
                  id: 'fc-alert',
                  name: 'send_alert',
                  args: {},
                },
              },
            ],
          },
          turnComplete: true,
        });
        return {
          sendHistory: async () => {},
          sendContent: async (content: Content) => {
            sentContents.push(content);
            responseQueue.close();
            liveQueue.close();
          },
          sendRealtime: async () => {},
          receive: async function* (): AsyncGenerator<LlmResponse, void, void> {
            yield* responseQueue;
          },
          close: async () => {
            responseQueue.close();
          },
        };
      }
    }

    const agent = new LlmAgent({
      name: 'live_tool_agent',
      model: new ScriptedLiveLlm(),
      tools: [
        endCallTool,
        lookupTool,
        explicitBlockingWithSchedTool,
        alertTool,
        cachedTool,
        declBehaviorTool,
      ],
    });
    const sessionService = new InMemorySessionService();
    const session = await sessionService.createSession({
      appName: 'live_app',
      userId: 'user-1',
    });
    const invocationContext = new InvocationContext({
      invocationId: 'inv-live-sched',
      agent,
      session,
      sessionService,
      liveRequestQueue: liveQueue,
      pluginManager: new PluginManager(),
    });

    const events: Event[] = [];
    for await (const event of agent.runLive(invocationContext)) {
      events.push(event);
    }

    const decls = (
      capturedRequest?.config?.tools?.[0] as {
        functionDeclarations?: Array<{name?: string; behavior?: Behavior}>;
      }
    )?.functionDeclarations;
    expect(decls).toBeDefined();
    const byName = Object.fromEntries(decls!.map((d) => [d.name, d]));
    expect(byName['end_call']?.behavior).toBe(Behavior.NON_BLOCKING);
    expect(byName['lookup_order']?.behavior).toBe(Behavior.BLOCKING);
    expect(byName['strict_blocking']?.behavior).toBe(Behavior.BLOCKING);
    expect(byName['send_alert']?.behavior).toBe(Behavior.NON_BLOCKING);
    expect(byName['cached_scheduled']?.behavior).toBe(Behavior.NON_BLOCKING);
    expect(byName['decl_behavior_tool']?.behavior).toBe(Behavior.BLOCKING);

    // Applying live behavior must not mutate tool declarations or cached objects.
    expect('behavior' in alertTool._getDeclaration()).toBe(false);
    expect('behavior' in cachedDecl).toBe(false);

    // Verify FunctionResponse scheduling reached both the yielded event and connection.sendContent.
    const fnRespEvent = events.find((e) => getFunctionResponses(e).length > 0);
    expect(fnRespEvent).toBeDefined();
    const responses = getFunctionResponses(fnRespEvent!);
    expect(responses).toHaveLength(3);
    expect(responses[0]).toEqual({
      id: 'fc-end',
      name: 'end_call',
      response: {ended: true},
      scheduling: FunctionResponseScheduling.SILENT,
    });
    expect(responses[1]).toEqual({
      id: 'fc-lookup',
      name: 'lookup_order',
      response: {status: 'shipped'},
    });
    expect('scheduling' in responses[1]).toBe(false);
    expect(responses[2]).toEqual({
      id: 'fc-alert',
      name: 'send_alert',
      response: {sent: true},
      scheduling: FunctionResponseScheduling.INTERRUPT,
    });

    expect(sentContents).toHaveLength(1);
    const sentResponses = sentContents[0].parts
      ?.map((p) => p.functionResponse)
      .filter((fr) => fr !== undefined);
    expect(sentResponses).toEqual(responses);
  });

  it('does not attach live-only behavior to declarations in non-live runAsync requests', async () => {
    const endCallTool = new FunctionTool({
      name: 'end_call',
      description: 'Ends the call.',
      execute: () => ({ended: true}),
      behavior: Behavior.NON_BLOCKING,
      responseScheduling: FunctionResponseScheduling.SILENT,
    });
    const lookupTool = new FunctionTool({
      name: 'lookup_order',
      description: 'Looks up an order.',
      execute: () => ({status: 'shipped'}),
      behavior: Behavior.BLOCKING,
    });

    let capturedRequest: LlmRequest | undefined;
    class CapturingLlm extends BaseLlm {
      constructor() {
        super({model: 'capturing-non-live'});
      }
      override async *generateContentAsync(
        llmRequest: LlmRequest,
      ): AsyncGenerator<LlmResponse, void> {
        capturedRequest = llmRequest;
        yield {
          content: {role: 'model', parts: [{text: 'done'}]},
          turnComplete: true,
        };
      }
      override async connect(): Promise<BaseLlmConnection> {
        throw new Error('not used');
      }
    }

    const agent = new LlmAgent({
      name: 'non_live_tool_agent',
      model: new CapturingLlm(),
      tools: [endCallTool, lookupTool],
    });
    const runner = new InMemoryRunner({agent, appName: 'non_live_app'});
    const session = await runner.sessionService.createSession({
      appName: 'non_live_app',
      userId: 'user-1',
    });

    for await (const _event of runner.runAsync({
      userId: 'user-1',
      sessionId: session.id,
      newMessage: {role: 'user', parts: [{text: 'hello'}]},
    })) {
      // consume stream
    }

    const decls = (
      capturedRequest?.config?.tools?.[0] as {
        functionDeclarations?: Array<{name?: string; behavior?: Behavior}>;
      }
    )?.functionDeclarations;
    expect(decls).toHaveLength(2);
    for (const decl of decls!) {
      expect('behavior' in decl).toBe(false);
    }
  });
});
