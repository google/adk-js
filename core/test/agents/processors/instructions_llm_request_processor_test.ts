/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  BaseAgent,
  BaseLlm,
  BaseLlmConnection,
  CONTENT_REQUEST_PROCESSOR,
  createRunConfig,
  createSession,
  FunctionTool,
  Gemini,
  InvocationContext,
  LiveRequestQueue,
  LlmAgent,
  LlmRequest,
  LlmResponse,
  PluginManager,
  ReadonlyContext,
} from '@google/adk';
import {
  type Content,
  type ContentUnion,
  type Part,
  Schema,
  Type,
} from '@google/genai';
import {afterEach, describe, expect, it, vi} from 'vitest';
import {
  INSTRUCTIONS_LLM_REQUEST_PROCESSOR,
  SET_MODEL_RESPONSE_INSTRUCTION,
} from '../../../src/agents/processors/instructions_llm_request_processor.js';
import {
  isTransientUserContent,
  lastNonTransientContent,
} from '../../../src/models/llm_request.js';
import {
  INSTRUCTION_BEGIN,
  INSTRUCTION_END,
  QUOTED_CONTENT_ELIDED,
} from '../../../src/utils/fencing_utils.js';

const VERTEX_ENV_VAR = 'GOOGLE_GENAI_USE_VERTEXAI';

const OUTPUT_SCHEMA: Schema = {
  type: Type.OBJECT,
  properties: {answer: {type: Type.STRING}},
};

class MockRootAgent extends BaseAgent {
  constructor(name: string, subAgents: BaseAgent[] = []) {
    super({name, subAgents});
  }

  protected async *runAsyncImpl(_context: InvocationContext) {}
  protected async *runLiveImpl(_context: InvocationContext) {}
}

/**
 * A model instance is used rather than a model name so that `canonicalModel`
 * resolves without credentials.
 */
class MockLlm extends BaseLlm {
  async *generateContentAsync(
    _llmRequest: LlmRequest,
  ): AsyncGenerator<LlmResponse, void, void> {}

  async connect(_llmRequest: LlmRequest): Promise<BaseLlmConnection> {
    throw new Error('connect is not exercised by these tests');
  }
}

function createMockInvocationContext(agent: BaseAgent): InvocationContext {
  return new InvocationContext({
    invocationId: 'test-invocation',
    agent,
    session: createSession({
      id: 'test-session',
      events: [],
      appName: 'test-app',
      userId: 'test-user',
    }),
    pluginManager: new PluginManager([]),
  });
}

describe('InstructionsLlmRequestProcessor', () => {
  it('should append local static instructions for Single LlmAgent', async () => {
    const agent = new LlmAgent({
      name: 'test_agent',
      model: 'gemini-2.5-flash',
      instruction: 'Local instruction static',
    });

    const invocationContext = createMockInvocationContext(agent);
    const llmRequest: LlmRequest = {
      contents: [],
      toolsDict: {},
      liveConnectConfig: {},
    };

    for await (const _ of INSTRUCTIONS_LLM_REQUEST_PROCESSOR.runAsync(
      invocationContext,
      llmRequest,
    )) {
      // intentionally empty
    }

    expect(llmRequest.config?.systemInstruction).toBe(
      'Local instruction static',
    );
  });

  it('should append local static instructions when root agent is NOT an LlmAgent', async () => {
    const llmSubAgent = new LlmAgent({
      name: 'llm_sub_agent',
      model: 'gemini-2.5-flash',
      instruction: 'Local instruction nested',
    });

    new MockRootAgent('root_agent', [llmSubAgent]);
    const invocationContext = createMockInvocationContext(llmSubAgent);
    const llmRequest: LlmRequest = {
      contents: [],
      toolsDict: {},
      liveConnectConfig: {},
    };

    for await (const _ of INSTRUCTIONS_LLM_REQUEST_PROCESSOR.runAsync(
      invocationContext,
      llmRequest,
    )) {
      // intentionally empty
    }

    expect(llmRequest.config?.systemInstruction).toBe(
      'Local instruction nested',
    );
  });

  it('should append local dynamic instructions when root agent is NOT an LlmAgent', async () => {
    const dynamicInstruction = (_context: ReadonlyContext) => {
      return 'Dynamic instruction output';
    };

    const llmSubAgent = new LlmAgent({
      name: 'llm_sub_agent_dynamic',
      model: 'gemini-2.5-flash',
      instruction: dynamicInstruction,
    });
    new MockRootAgent('root_agent', [llmSubAgent]);

    const invocationContext = createMockInvocationContext(llmSubAgent);
    const llmRequest: LlmRequest = {
      contents: [],
      toolsDict: {},
      liveConnectConfig: {},
    };

    for await (const _ of INSTRUCTIONS_LLM_REQUEST_PROCESSOR.runAsync(
      invocationContext,
      llmRequest,
    )) {
      // intentionally empty
    }

    expect(llmRequest.config?.systemInstruction).toBe(
      'Dynamic instruction output',
    );
  });

  it('should append both global and local instructions when root agent IS an LlmAgent', async () => {
    const llmSubAgent = new LlmAgent({
      name: 'llm_sub_agent',
      model: 'gemini-2.5-flash',
      instruction: 'Local instruction',
    });
    new LlmAgent({
      name: 'root_llm_agent',
      model: 'gemini-2.5-flash',
      globalInstruction: 'Global instruction',
      subAgents: [llmSubAgent],
    });

    const invocationContext = createMockInvocationContext(llmSubAgent);
    const llmRequest: LlmRequest = {
      contents: [],
      toolsDict: {},
      liveConnectConfig: {},
    };

    for await (const _ of INSTRUCTIONS_LLM_REQUEST_PROCESSOR.runAsync(
      invocationContext,
      llmRequest,
    )) {
      // intentionally empty
    }

    expect(llmRequest.config?.systemInstruction).toContain(
      'Global instruction',
    );
    expect(llmRequest.config?.systemInstruction).toContain('Local instruction');
    expect(llmRequest.config?.systemInstruction).toBe(
      'Global instruction\n\nLocal instruction',
    );
  });

  describe('set_model_response instruction', () => {
    afterEach(() => {
      vi.unstubAllEnvs();
    });

    async function runWithOutputSchema(options: {
      model: string | BaseLlm;
      withTools: boolean;
      mode?: 'single_turn' | 'task';
    }): Promise<LlmRequest> {
      const agent = new LlmAgent({
        name: 'test_agent',
        mode: options.mode,
        model:
          typeof options.model === 'string'
            ? new MockLlm({model: options.model})
            : options.model,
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
      });

      const llmRequest: LlmRequest = {
        contents: [],
        toolsDict: {},
        liveConnectConfig: {},
      };

      for await (const _ of INSTRUCTIONS_LLM_REQUEST_PROCESSOR.runAsync(
        createMockInvocationContext(agent),
        llmRequest,
      )) {
        // intentionally empty
      }

      return llmRequest;
    }

    it('should append set_model_response instruction when outputSchema and tools are present', async () => {
      vi.stubEnv(VERTEX_ENV_VAR, undefined);

      const llmRequest = await runWithOutputSchema({
        model: 'gemini-2.5-flash',
        withTools: true,
      });

      expect(llmRequest.config?.systemInstruction).toContain(
        SET_MODEL_RESPONSE_INSTRUCTION,
      );
    });

    it('should not append set_model_response instruction on Vertex AI with a Gemini 2.0+ model', async () => {
      vi.stubEnv(VERTEX_ENV_VAR, 'true');

      const llmRequest = await runWithOutputSchema({
        model: 'gemini-2.5-flash',
        withTools: true,
      });

      expect(llmRequest.config?.systemInstruction).not.toContain(
        'set_model_response',
      );
      expect(llmRequest.config?.systemInstruction).toContain(
        'Base instruction',
      );
    });

    it('should not append set_model_response instruction for a Gemini({ vertexai: true }) 2.0+ instance when env var is unset', async () => {
      vi.stubEnv(VERTEX_ENV_VAR, undefined);

      const llmRequest = await runWithOutputSchema({
        model: new Gemini({
          model: 'gemini-2.5-flash',
          vertexai: true,
          project: 'test-project',
          location: 'us-central1',
        }),
        withTools: true,
      });

      expect(llmRequest.config?.systemInstruction).not.toContain(
        'set_model_response',
      );
      expect(llmRequest.config?.systemInstruction).toContain(
        'Base instruction',
      );
    });

    it('should append set_model_response instruction for a Gemini({ vertexai: false }) instance even when env var is true', async () => {
      vi.stubEnv(VERTEX_ENV_VAR, 'true');

      const llmRequest = await runWithOutputSchema({
        model: new Gemini({
          model: 'gemini-2.5-flash',
          vertexai: false,
          apiKey: 'test-key',
        }),
        withTools: true,
      });

      expect(llmRequest.config?.systemInstruction).toContain(
        SET_MODEL_RESPONSE_INSTRUCTION,
      );
    });

    it('should append set_model_response instruction on Vertex AI with a pre-2.0 model', async () => {
      vi.stubEnv(VERTEX_ENV_VAR, 'true');

      const llmRequest = await runWithOutputSchema({
        model: 'gemini-1.5-pro',
        withTools: true,
      });

      expect(llmRequest.config?.systemInstruction).toContain(
        SET_MODEL_RESPONSE_INSTRUCTION,
      );
    });

    it('should not append set_model_response instruction when there are no tools', async () => {
      vi.stubEnv(VERTEX_ENV_VAR, 'true');

      const llmRequest = await runWithOutputSchema({
        model: 'gemini-2.5-flash',
        withTools: false,
      });

      expect(llmRequest.config?.systemInstruction).not.toContain(
        'set_model_response',
      );
    });

    it('should not append set_model_response instruction in task mode when outputSchema and tools are present', async () => {
      vi.stubEnv(VERTEX_ENV_VAR, undefined);

      const llmRequestFlash = await runWithOutputSchema({
        model: 'gemini-2.5-flash',
        withTools: true,
        mode: 'task',
      });

      expect(llmRequestFlash.config?.systemInstruction).not.toContain(
        'set_model_response',
      );
      expect(llmRequestFlash.config?.systemInstruction).toContain(
        'Base instruction',
      );

      vi.stubEnv(VERTEX_ENV_VAR, 'true');

      const llmRequestPro = await runWithOutputSchema({
        model: 'gemini-1.5-pro',
        withTools: true,
        mode: 'task',
      });

      expect(llmRequestPro.config?.systemInstruction).not.toContain(
        'set_model_response',
      );
      expect(llmRequestPro.config?.systemInstruction).toContain(
        'Base instruction',
      );
    });

    it('should append set_model_response instruction in single_turn mode when outputSchema and tools are present', async () => {
      vi.stubEnv(VERTEX_ENV_VAR, undefined);

      const llmRequest = await runWithOutputSchema({
        model: 'gemini-2.5-flash',
        withTools: true,
        mode: 'single_turn',
      });

      expect(llmRequest.config?.systemInstruction).toContain(
        SET_MODEL_RESPONSE_INSTRUCTION,
      );
    });

    it('appends set_model_response instruction when toolsDict already has tools outside Vertex AI', async () => {
      vi.stubEnv(VERTEX_ENV_VAR, undefined);
      const dynamicTool = new FunctionTool({
        name: 'dynamicTool',
        description: 'Added by a prior processor',
        execute: () => 'ok',
      });
      const agent = new LlmAgent({
        name: 'toolsDictAgent',
        model: new Gemini({
          model: 'gemini-2.5-flash',
          vertexai: false,
          apiKey: 'test-key',
        }),
        instruction: 'Base instruction',
        outputSchema: OUTPUT_SCHEMA,
      });
      const llmRequest: LlmRequest = {
        contents: [],
        toolsDict: {dynamicTool},
        liveConnectConfig: {},
      };

      for await (const _ of INSTRUCTIONS_LLM_REQUEST_PROCESSOR.runAsync(
        createMockInvocationContext(agent),
        llmRequest,
      )) {
        // intentionally empty
      }

      expect(llmRequest.config?.systemInstruction).toContain(
        SET_MODEL_RESPONSE_INSTRUCTION,
      );
    });

    it('skips appending set_model_response instruction a second time when already present', async () => {
      vi.stubEnv(VERTEX_ENV_VAR, undefined);
      const agent = new LlmAgent({
        name: 'dedupeAgent',
        model: new Gemini({
          model: 'gemini-2.5-flash',
          vertexai: false,
          apiKey: 'test-key',
        }),
        instruction: 'Base instruction',
        outputSchema: OUTPUT_SCHEMA,
        tools: [
          new FunctionTool({
            name: 'helperTool',
            description: 'Helper',
            execute: () => 'ok',
          }),
        ],
      });

      const stringRequest: LlmRequest = {
        contents: [],
        toolsDict: {},
        liveConnectConfig: {},
        config: {
          systemInstruction: SET_MODEL_RESPONSE_INSTRUCTION,
        },
      };
      for await (const _ of INSTRUCTIONS_LLM_REQUEST_PROCESSOR.runAsync(
        createMockInvocationContext(agent),
        stringRequest,
      )) {
        // intentionally empty
      }
      expect(stringRequest.config?.systemInstruction).toBe(
        `${SET_MODEL_RESPONSE_INSTRUCTION}\n\nBase instruction`,
      );

      const arrayRequest: LlmRequest = {
        contents: [],
        toolsDict: {},
        liveConnectConfig: {},
        config: {
          systemInstruction: [{text: SET_MODEL_RESPONSE_INSTRUCTION}],
        },
      };
      for await (const _ of INSTRUCTIONS_LLM_REQUEST_PROCESSOR.runAsync(
        createMockInvocationContext(agent),
        arrayRequest,
      )) {
        // intentionally empty
      }
      expect(arrayRequest.config?.systemInstruction).toEqual([
        {text: SET_MODEL_RESPONSE_INSTRUCTION},
        {text: 'Base instruction'},
      ]);

      const contentRequest: LlmRequest = {
        contents: [],
        toolsDict: {},
        liveConnectConfig: {},
        config: {
          systemInstruction: {
            role: 'system',
            parts: [{text: SET_MODEL_RESPONSE_INSTRUCTION}],
          },
        },
      };
      for await (const _ of INSTRUCTIONS_LLM_REQUEST_PROCESSOR.runAsync(
        createMockInvocationContext(agent),
        contentRequest,
      )) {
        // intentionally empty
      }
      expect(contentRequest.config?.systemInstruction).toEqual({
        role: 'system',
        parts: [
          {text: SET_MODEL_RESPONSE_INSTRUCTION},
          {text: 'Base instruction'},
        ],
      });
    });
  });

  describe('state injection and instruction providers', () => {
    function createContextWithState(
      agent: BaseAgent,
      state: Record<string, unknown>,
    ): InvocationContext {
      return new InvocationContext({
        invocationId: 'test_id',
        agent,
        session: createSession({
          id: 'test_id',
          events: [],
          appName: 'test_app',
          userId: 'test_user',
          state,
        }),
        pluginManager: new PluginManager([]),
      });
    }

    it('injects session state into a string instruction', async () => {
      const request: LlmRequest = {
        model: 'gemini-2.5-flash',
        contents: [],
        config: {systemInstruction: ''},
        toolsDict: {},
        liveConnectConfig: {},
      };
      const agent = new LlmAgent({
        model: 'gemini-2.5-flash',
        name: 'agent',
        instruction:
          'Use the echo_info tool to echo { customerId }, ' +
          '{{customer_int  }, {  non-identifier-float}}, ' +
          "{'key1': 'value1'} and {{'key2': 'value2'}}.",
      });
      const invocationContext = createContextWithState(agent, {
        customerId: '1234567890',
        customer_int: 30,
      });

      for await (const _ of INSTRUCTIONS_LLM_REQUEST_PROCESSOR.runAsync(
        invocationContext,
        request,
      )) {
        // intentionally empty
      }

      expect(request.config?.systemInstruction).toBe(
        'Use the echo_info tool to echo 1234567890, 30, ' +
          "{  non-identifier-float}}, {'key1': 'value1'} and {{'key2': 'value2'}}.",
      );
    });

    it('does not inject session state into an instruction provider', async () => {
      const buildFunctionInstruction = (readonlyContext: ReadonlyContext) =>
        'This is the function agent instruction for invocation:' +
        ' provider template intact { customerId }' +
        ' provider template intact { customer_int }' +
        ` ${readonlyContext.invocationId}.`;

      const request: LlmRequest = {
        model: 'gemini-2.5-flash',
        contents: [],
        config: {systemInstruction: ''},
        toolsDict: {},
        liveConnectConfig: {},
      };
      const agent = new LlmAgent({
        model: 'gemini-2.5-flash',
        name: 'agent',
        instruction: buildFunctionInstruction,
      });
      const invocationContext = createContextWithState(agent, {
        customerId: '1234567890',
        customer_int: 30,
      });

      for await (const _ of INSTRUCTIONS_LLM_REQUEST_PROCESSOR.runAsync(
        invocationContext,
        request,
      )) {
        // intentionally empty
      }

      expect(request.config?.systemInstruction).toBe(
        'This is the function agent instruction for invocation:' +
          ' provider template intact { customerId }' +
          ' provider template intact { customer_int }' +
          ' test_id.',
      );
    });

    it('does not inject session state into an async instruction provider', async () => {
      const buildFunctionInstruction = async (
        readonlyContext: ReadonlyContext,
      ) =>
        'This is the function agent instruction for invocation:' +
        ' provider template intact { customerId }' +
        ' provider template intact { customer_int }' +
        ` ${readonlyContext.invocationId}.`;

      const request: LlmRequest = {
        model: 'gemini-2.5-flash',
        contents: [],
        config: {systemInstruction: ''},
        toolsDict: {},
        liveConnectConfig: {},
      };
      const agent = new LlmAgent({
        model: 'gemini-2.5-flash',
        name: 'agent',
        instruction: buildFunctionInstruction,
      });
      const invocationContext = createContextWithState(agent, {
        customerId: '1234567890',
        customer_int: 30,
      });

      for await (const _ of INSTRUCTIONS_LLM_REQUEST_PROCESSOR.runAsync(
        invocationContext,
        request,
      )) {
        // intentionally empty
      }

      expect(request.config?.systemInstruction).toBe(
        'This is the function agent instruction for invocation:' +
          ' provider template intact { customerId }' +
          ' provider template intact { customer_int }' +
          ' test_id.',
      );
    });

    it('prepends the root agent global instruction to the sub-agent instruction', async () => {
      const subAgent = new LlmAgent({
        model: 'gemini-2.5-flash',
        name: 'sub_agent',
        instruction: 'This is the sub agent instruction.',
      });
      new LlmAgent({
        model: 'gemini-2.5-flash',
        name: 'root_agent',
        globalInstruction: 'This is the global instruction.',
        subAgents: [subAgent],
      });
      const request: LlmRequest = {
        model: 'gemini-2.5-flash',
        contents: [],
        config: {systemInstruction: ''},
        toolsDict: {},
        liveConnectConfig: {},
      };
      const invocationContext = createContextWithState(subAgent, {
        customerId: '1234567890',
        customer_int: 30,
      });

      for await (const _ of INSTRUCTIONS_LLM_REQUEST_PROCESSOR.runAsync(
        invocationContext,
        request,
      )) {
        // intentionally empty
      }

      expect(request.config?.systemInstruction).toBe(
        'This is the global instruction.\n\nThis is the sub agent instruction.',
      );
    });

    it('prepends a global instruction provider result to an instruction provider result', async () => {
      const subAgentSi = (_readonlyContext: ReadonlyContext) =>
        'This is the sub agent instruction.';
      const rootAgentGi = (_readonlyContext: ReadonlyContext) =>
        'This is the global instruction.';

      const subAgent = new LlmAgent({
        model: 'gemini-2.5-flash',
        name: 'sub_agent',
        instruction: subAgentSi,
      });
      new LlmAgent({
        model: 'gemini-2.5-flash',
        name: 'root_agent',
        globalInstruction: rootAgentGi,
        subAgents: [subAgent],
      });
      const request: LlmRequest = {
        model: 'gemini-2.5-flash',
        contents: [],
        config: {systemInstruction: ''},
        toolsDict: {},
        liveConnectConfig: {},
      };
      const invocationContext = createContextWithState(subAgent, {
        customerId: '1234567890',
        customer_int: 30,
      });

      for await (const _ of INSTRUCTIONS_LLM_REQUEST_PROCESSOR.runAsync(
        invocationContext,
        request,
      )) {
        // intentionally empty
      }

      expect(request.config?.systemInstruction).toBe(
        'This is the global instruction.\n\nThis is the sub agent instruction.',
      );
    });

    it('prepends an async global instruction provider result to an async instruction provider result', async () => {
      const subAgentSi = async (_readonlyContext: ReadonlyContext) =>
        'This is the sub agent instruction.';
      const rootAgentGi = async (_readonlyContext: ReadonlyContext) =>
        'This is the global instruction.';

      const subAgent = new LlmAgent({
        model: 'gemini-2.5-flash',
        name: 'sub_agent',
        instruction: subAgentSi,
      });
      new LlmAgent({
        model: 'gemini-2.5-flash',
        name: 'root_agent',
        globalInstruction: rootAgentGi,
        subAgents: [subAgent],
      });
      const request: LlmRequest = {
        model: 'gemini-2.5-flash',
        contents: [],
        config: {systemInstruction: ''},
        toolsDict: {},
        liveConnectConfig: {},
      };
      const invocationContext = createContextWithState(subAgent, {
        customerId: '1234567890',
        customer_int: 30,
      });

      for await (const _ of INSTRUCTIONS_LLM_REQUEST_PROCESSOR.runAsync(
        invocationContext,
        request,
      )) {
        // intentionally empty
      }

      expect(request.config?.systemInstruction).toBe(
        'This is the global instruction.\n\nThis is the sub agent instruction.',
      );
    });

    it('does not inject session state into sync or async globalInstruction providers', async () => {
      const subAgent = new LlmAgent({
        model: 'gemini-2.5-flash',
        name: 'sub_agent',
        instruction: 'Local { customerId }',
      });
      new LlmAgent({
        model: 'gemini-2.5-flash',
        name: 'root_agent',
        globalInstruction: async (readonlyContext: ReadonlyContext) =>
          `Global template intact { customerId } ${readonlyContext.invocationId}`,
        subAgents: [subAgent],
      });
      const request: LlmRequest = {
        model: 'gemini-2.5-flash',
        contents: [],
        config: {systemInstruction: ''},
        toolsDict: {},
        liveConnectConfig: {},
      };
      const invocationContext = createContextWithState(subAgent, {
        customerId: '1234567890',
      });

      for await (const _ of INSTRUCTIONS_LLM_REQUEST_PROCESSOR.runAsync(
        invocationContext,
        request,
      )) {
        // intentionally empty
      }

      expect(request.config?.systemInstruction).toBe(
        'Global template intact { customerId } test_id\n\nLocal 1234567890',
      );
    });

    it('injects app: and user: prefixed state and leaves unknown prefixes intact', async () => {
      const request: LlmRequest = {
        model: 'gemini-2.5-flash',
        contents: [],
        config: {systemInstruction: ''},
        toolsDict: {},
        liveConnectConfig: {},
      };
      const agent = new LlmAgent({
        model: 'gemini-2.5-flash',
        name: 'agent',
        instruction:
          'Use the echo_info tool to echo { customerId }, {app:key}, {user:key}, {a:key}.',
      });
      const invocationContext = createContextWithState(agent, {
        customerId: '1234567890',
        'app:key': 'app_value',
        'user:key': 'user_value',
      });

      for await (const _ of INSTRUCTIONS_LLM_REQUEST_PROCESSOR.runAsync(
        invocationContext,
        request,
      )) {
        // intentionally empty
      }

      expect(request.config?.systemInstruction).toBe(
        'Use the echo_info tool to echo 1234567890, app_value, user_value, {a:key}.',
      );
    });

    it('skips set_model_response instruction for live or CFC requests and checks AgentTransferLlmRequestProcessor for subAgents', async () => {
      vi.stubEnv(VERTEX_ENV_VAR, undefined);
      try {
        const model = new Gemini({
          model: 'gemini-2.5-flash',
          vertexai: false,
          apiKey: 'test-key',
        });
        const dummyTool = new FunctionTool({
          name: 'dummyTool',
          description: 'Dummy tool',
          execute: async () => 'ok',
        });

        const liveQueue = new LiveRequestQueue();
        liveQueue.close();
        const toolAgent = new LlmAgent({
          name: 'toolAgent',
          model,
          outputSchema: OUTPUT_SCHEMA,
          tools: [dummyTool],
        });

        const liveRequest: LlmRequest = {
          contents: [],
          toolsDict: {},
          liveConnectConfig: {},
        };
        for await (const _ of INSTRUCTIONS_LLM_REQUEST_PROCESSOR.runAsync(
          new InvocationContext({
            invocationId: 'inv-live',
            agent: toolAgent,
            session: createSession({id: 'sess-live', appName: 'test-app'}),
            pluginManager: new PluginManager(),
            liveRequestQueue: liveQueue,
          }),
          liveRequest,
        )) {
          // empty
        }
        expect(liveRequest.config?.systemInstruction ?? '').not.toContain(
          'set_model_response',
        );

        const cfcRequest: LlmRequest = {
          contents: [],
          toolsDict: {},
          liveConnectConfig: {},
        };
        for await (const _ of INSTRUCTIONS_LLM_REQUEST_PROCESSOR.runAsync(
          new InvocationContext({
            invocationId: 'inv-cfc',
            agent: toolAgent,
            session: createSession({id: 'sess-cfc', appName: 'test-app'}),
            pluginManager: new PluginManager(),
            runConfig: createRunConfig({supportCfc: true}),
          }),
          cfcRequest,
        )) {
          // empty
        }
        expect(cfcRequest.config?.systemInstruction ?? '').not.toContain(
          'set_model_response',
        );

        const subAgentWithTransfer = new MockRootAgent(
          'transferTargetWithProc',
        );
        const withTransferAgent = new LlmAgent({
          name: 'transferOwner',
          model,
          outputSchema: OUTPUT_SCHEMA,
          subAgents: [subAgentWithTransfer],
        });
        const transferReq: LlmRequest = {
          contents: [],
          toolsDict: {},
          liveConnectConfig: {},
        };
        for await (const _ of INSTRUCTIONS_LLM_REQUEST_PROCESSOR.runAsync(
          new InvocationContext({
            invocationId: 'inv-transfer',
            agent: withTransferAgent,
            session: createSession({id: 'sess-transfer', appName: 'test-app'}),
            pluginManager: new PluginManager(),
          }),
          transferReq,
        )) {
          // empty
        }
        expect(transferReq.config?.systemInstruction).toContain(
          SET_MODEL_RESPONSE_INSTRUCTION,
        );

        const subAgentWithoutTransfer = new MockRootAgent(
          'transferTargetWithoutProc',
        );
        const withoutTransferAgent = new LlmAgent({
          name: 'noTransferProcessorAgent',
          model,
          outputSchema: OUTPUT_SCHEMA,
          subAgents: [subAgentWithoutTransfer],
        });
        withoutTransferAgent.requestProcessors = [
          INSTRUCTIONS_LLM_REQUEST_PROCESSOR,
        ];
        const noTransferReq: LlmRequest = {
          contents: [],
          toolsDict: {},
          liveConnectConfig: {},
        };
        for await (const _ of INSTRUCTIONS_LLM_REQUEST_PROCESSOR.runAsync(
          new InvocationContext({
            invocationId: 'inv-no-transfer',
            agent: withoutTransferAgent,
            session: createSession({
              id: 'sess-no-transfer',
              appName: 'test-app',
            }),
            pluginManager: new PluginManager(),
          }),
          noTransferReq,
        )) {
          // empty
        }
        expect(noTransferReq.config?.systemInstruction ?? '').not.toContain(
          'set_model_response',
        );
      } finally {
        vi.unstubAllEnvs();
      }
    });
  });

  describe('staticInstruction and fenced dynamic instructions', () => {
    function createEmptyRequest(): LlmRequest {
      return {
        model: 'gemini-flash-latest',
        contents: [],
        toolsDict: {},
        liveConnectConfig: {},
      };
    }

    function createStaticContext(
      agent: BaseAgent,
      state: Record<string, unknown> = {},
    ): InvocationContext {
      return new InvocationContext({
        invocationId: 'inv-static',
        agent,
        session: createSession({
          id: 'sess-static',
          events: [],
          appName: 'static-app',
          userId: 'user-1',
          state,
        }),
        pluginManager: new PluginManager([]),
      });
    }

    function extractFencedBody(text: string): string {
      const beginIndex = text.lastIndexOf(INSTRUCTION_BEGIN);
      const endIndex = text.lastIndexOf(INSTRUCTION_END);
      expect(beginIndex).toBeGreaterThanOrEqual(0);
      expect(endIndex).toBeGreaterThan(beginIndex);
      return text.slice(beginIndex + INSTRUCTION_BEGIN.length, endIndex);
    }

    async function runInstructionsProcessor(
      context: InvocationContext,
      request: LlmRequest,
    ): Promise<void> {
      for await (const _ of INSTRUCTIONS_LLM_REQUEST_PROCESSOR.runAsync(
        context,
        request,
      )) {
        // intentionally empty
      }
    }

    async function runContentsProcessor(
      context: InvocationContext,
      request: LlmRequest,
    ): Promise<void> {
      for await (const _ of CONTENT_REQUEST_PROCESSOR.runAsync(
        context,
        request,
      )) {
        // intentionally empty
      }
    }

    it('stores staticInstruction across Content, string, Part, Part[], string[], and multimodal parts', () => {
      const contentStatic: Content = {
        role: 'user',
        parts: [{text: 'Static content instruction'}],
      };
      const multimodalStatic: Content = {
        role: 'user',
        parts: [
          {text: 'Inspect this document:'},
          {inlineData: {data: 'ZmFrZV9kYXRh', mimeType: 'text/plain'}},
          {text: 'Summarize findings.'},
        ],
      };
      const partStatic: Part = {text: 'Single part static instruction'};
      const partsStatic: Part[] = [{text: 'Part one'}, {text: 'Part two'}];

      const contentAgent = new LlmAgent({
        name: 'contentAgent',
        model: 'gemini-flash-latest',
        staticInstruction: contentStatic,
      });
      const multimodalAgent = new LlmAgent({
        name: 'multimodalAgent',
        model: 'gemini-flash-latest',
        staticInstruction: multimodalStatic,
      });
      const stringAgent = new LlmAgent({
        name: 'stringAgent',
        model: 'gemini-flash-latest',
        staticInstruction: 'Plain string static instruction',
      });
      const partAgent = new LlmAgent({
        name: 'partAgent',
        model: 'gemini-flash-latest',
        staticInstruction: partStatic,
      });
      const partsAgent = new LlmAgent({
        name: 'partsAgent',
        model: 'gemini-flash-latest',
        staticInstruction: partsStatic,
      });
      const stringArrayAgent = new LlmAgent({
        name: 'stringArrayAgent',
        model: 'gemini-flash-latest',
        staticInstruction: ['Line one', 'Line two'],
      });

      expect(contentAgent.staticInstruction).toEqual(contentStatic);
      expect(multimodalAgent.staticInstruction).toEqual(multimodalStatic);
      expect(stringAgent.staticInstruction).toBe(
        'Plain string static instruction',
      );
      expect(partAgent.staticInstruction).toEqual(partStatic);
      expect(partsAgent.staticInstruction).toEqual(partsStatic);
      expect(stringArrayAgent.staticInstruction).toEqual([
        'Line one',
        'Line two',
      ]);
    });

    it('keeps placeholder literals unchanged in staticInstruction without state injection', async () => {
      const agent = new LlmAgent({
        name: 'literalAgent',
        model: 'gemini-flash-latest',
        staticInstruction: {
          role: 'user',
          parts: [{text: 'Hello {userName}, you have {messageCount} messages'}],
        },
      });
      const context = createStaticContext(agent, {
        userName: 'Ada',
        messageCount: 5,
      });
      const request = createEmptyRequest();

      await runInstructionsProcessor(context, request);

      expect(request.config?.systemInstruction).toBe(
        'Hello {userName}, you have {messageCount} messages',
      );
      expect(request.contents).toEqual([]);
    });

    it('adds text-only Content staticInstruction solely to systemInstruction', async () => {
      const agent = new LlmAgent({
        name: 'textOnlyStaticAgent',
        model: 'gemini-flash-latest',
        staticInstruction: {
          role: 'user',
          parts: [{text: 'First static part'}, {text: 'Second static part'}],
        },
      });
      const request = createEmptyRequest();

      await runInstructionsProcessor(createStaticContext(agent), request);

      expect(request.config?.systemInstruction).toBe(
        'First static part\n\nSecond static part',
      );
      expect(request.contents).toEqual([]);
    });

    it('converts string, Part, Part[], and string[] staticInstruction values into systemInstruction', async () => {
      const cases = [
        {
          name: 'string value',
          staticInstruction: 'String static prompt',
          expected: 'String static prompt',
        },
        {
          name: 'single Part value',
          staticInstruction: {text: 'Part static prompt'},
          expected: 'Part static prompt',
        },
        {
          name: 'Part array value',
          staticInstruction: [{text: 'Alpha'}, {text: 'Beta'}],
          expected: 'Alpha\n\nBeta',
        },
        {
          name: 'string array value',
          staticInstruction: ['First line', 'Second line'],
          expected: 'First line\n\nSecond line',
        },
      ];

      for (const testCase of cases) {
        const agent = new LlmAgent({
          name: 'converterAgent',
          model: 'gemini-flash-latest',
          staticInstruction: testCase.staticInstruction,
        });
        const request = createEmptyRequest();

        await runInstructionsProcessor(createStaticContext(agent), request);

        expect(request.config?.systemInstruction).toBe(testCase.expected);
        expect(request.contents).toEqual([]);
      }
    });

    it('routes dynamic instruction to systemInstruction when staticInstruction is undefined, empty string, or empty array', async () => {
      const emptyStaticValues: Array<ContentUnion | undefined> = [
        undefined,
        '',
        [],
      ];
      for (const staticInstruction of emptyStaticValues) {
        const agent = new LlmAgent({
          name: 'dynamicOnlyAgent',
          model: 'gemini-flash-latest',
          staticInstruction,
          instruction: 'Dynamic instruction for {topic}',
        });
        const request = createEmptyRequest();

        await runInstructionsProcessor(
          createStaticContext(agent, {topic: 'routing'}),
          request,
        );

        expect(request.config?.systemInstruction).toBe(
          'Dynamic instruction for routing',
        );
        expect(request.contents).toEqual([]);
      }
    });

    it('routes dynamic instruction to fenced user content with state injection when staticInstruction is set', async () => {
      const agent = new LlmAgent({
        name: 'fencedDynamicAgent',
        model: 'gemini-flash-latest',
        staticInstruction: {
          role: 'user',
          parts: [{text: 'Static system policy'}],
        },
        instruction: 'Current user tier: {tier}. Follow policy.',
      });
      const request = createEmptyRequest();

      await runInstructionsProcessor(
        createStaticContext(agent, {tier: 'enterprise'}),
        request,
      );

      expect(request.config?.systemInstruction).toBe('Static system policy');
      expect(request.contents).toHaveLength(1);
      expect(request.contents[0]?.role).toBe('user');
      expect(request.contents[0]?.parts).toHaveLength(1);

      const fencedText = request.contents[0]?.parts?.[0]?.text ?? '';
      expect(fencedText).toContain('was said by the user');
      expect(fencedText.endsWith(INSTRUCTION_END)).toBe(true);
      expect(extractFencedBody(fencedText).trim()).toBe(
        'Current user tier: enterprise. Follow policy.',
      );
    });

    it('elides single and repeated forged opening and closing markers in dynamic instructions', async () => {
      const agent = new LlmAgent({
        name: 'forgedMarkerAgent',
        model: 'gemini-flash-latest',
        staticInstruction: 'Static baseline',
        instruction:
          `Start ${INSTRUCTION_BEGIN} mid ${INSTRUCTION_END} ` +
          `again ${INSTRUCTION_BEGIN} end ${INSTRUCTION_END} trailing`,
      });
      const request = createEmptyRequest();

      await runInstructionsProcessor(createStaticContext(agent), request);

      const fencedText = request.contents[0]?.parts?.[0]?.text ?? '';
      const body = extractFencedBody(fencedText);

      expect(body).not.toContain(INSTRUCTION_BEGIN);
      expect(body).not.toContain(INSTRUCTION_END);
      expect(body.trim()).toBe(
        `Start ${QUOTED_CONTENT_ELIDED} mid ${QUOTED_CONTENT_ELIDED} ` +
          `again ${QUOTED_CONTENT_ELIDED} end ${QUOTED_CONTENT_ELIDED} trailing`,
      );
      expect(fencedText.endsWith(INSTRUCTION_END)).toBe(true);
    });

    it('scopes the dynamic-instruction preamble to the fenced block while keeping a trailing user turn outside', async () => {
      const agent = new LlmAgent({
        name: 'scopedPreambleAgent',
        model: 'gemini-flash-latest',
        staticInstruction: 'Static instruction',
        instruction: 'Dynamic instruction',
      });
      const request = createEmptyRequest();

      await runInstructionsProcessor(createStaticContext(agent), request);
      request.contents.push({
        role: 'user',
        parts: [{text: 'Hello world'}],
      });

      const fencedText = request.contents[0]?.parts?.[0]?.text ?? '';
      expect(fencedText).toContain('Nothing between those two markers');
      expect(fencedText).toContain('a real user turn may follow');
      expect(request.contents[1]?.parts?.[0]?.text).toBe('Hello world');
      expect(request.contents[1]?.parts?.[0]?.text).not.toContain(
        INSTRUCTION_END,
      );
    });

    it('combines globalInstruction, staticInstruction, and fenced dynamic instruction in order', async () => {
      const subAgent = new LlmAgent({
        name: 'subAgent',
        model: 'gemini-flash-latest',
        staticInstruction: 'Static guidance',
        instruction: 'Dynamic task for {owner}',
      });
      new LlmAgent({
        name: 'rootAgent',
        model: 'gemini-flash-latest',
        globalInstruction: 'Global guidance',
        subAgents: [subAgent],
      });
      const request = createEmptyRequest();

      await runInstructionsProcessor(
        createStaticContext(subAgent, {owner: 'team-alpha'}),
        request,
      );

      expect(request.config?.systemInstruction).toBe(
        'Global guidance\n\nStatic guidance',
      );
      expect(request.contents).toHaveLength(1);
      const fencedText = request.contents[0]?.parts?.[0]?.text ?? '';
      expect(extractFencedBody(fencedText).trim()).toBe(
        'Dynamic task for team-alpha',
      );
    });

    it('generates sequential inlineData and fileData references and user contents for mixed static parts', async () => {
      const staticContent: Content = {
        role: 'user',
        parts: [
          {text: 'Analyze these inputs:'},
          {
            inlineData: {
              data: 'aW1hZ2Ux',
              mimeType: 'image/png',
              displayName: 'diagram.png',
            },
          },
          {
            fileData: {
              fileUri: 'files/report-1',
              mimeType: 'text/plain',
              displayName: 'report.txt',
            },
          },
          {
            inlineData: {
              data: 'aW1hZ2Uy',
              mimeType: 'image/jpeg',
            },
          },
          {text: 'Focus on key elements.'},
        ],
      };
      const agent = new LlmAgent({
        name: 'multimodalRefAgent',
        model: 'gemini-flash-latest',
        staticInstruction: staticContent,
      });
      const context = createStaticContext(agent);
      const request = createEmptyRequest();

      await runInstructionsProcessor(context, request);
      await runContentsProcessor(context, request);

      expect(request.config?.systemInstruction).toBe(
        "Analyze these inputs:\n\n[Reference to inline binary data: inline_data_0 ('diagram.png', type: image/png)]\n\n[Reference to file data: file_data_1 ('report.txt', URI: files/report-1, type: text/plain)]\n\n[Reference to inline binary data: inline_data_2 (type: image/jpeg)]\n\nFocus on key elements.",
      );
      expect(request.contents).toHaveLength(3);
      expect(request.contents[0]).toEqual({
        role: 'user',
        parts: [
          {text: 'Referenced inline data: inline_data_0'},
          {
            inlineData: {
              data: 'aW1hZ2Ux',
              mimeType: 'image/png',
              displayName: 'diagram.png',
            },
          },
        ],
      });
      expect(request.contents[1]).toEqual({
        role: 'user',
        parts: [
          {text: 'Referenced file data: file_data_1'},
          {
            fileData: {
              fileUri: 'files/report-1',
              mimeType: 'text/plain',
              displayName: 'report.txt',
            },
          },
        ],
      });
      expect(request.contents[2]).toEqual({
        role: 'user',
        parts: [
          {text: 'Referenced inline data: inline_data_2'},
          {
            inlineData: {
              data: 'aW1hZ2Uy',
              mimeType: 'image/jpeg',
            },
          },
        ],
      });
    });

    it('handles staticInstruction containing only non-text parts', async () => {
      const agent = new LlmAgent({
        name: 'nonTextOnlyStaticAgent',
        model: 'gemini-flash-latest',
        staticInstruction: {
          role: 'user',
          parts: [
            {inlineData: {data: 'ZGF0YQ==', mimeType: 'image/png'}},
            {fileData: {fileUri: 'files/doc-1', mimeType: 'text/plain'}},
          ],
        },
      });
      const context = createStaticContext(agent);
      const request = createEmptyRequest();

      await runInstructionsProcessor(context, request);
      await runContentsProcessor(context, request);

      expect(request.config?.systemInstruction).toBe(
        '[Reference to inline binary data: inline_data_0 (type: image/png)]\n\n[Reference to file data: file_data_1 (URI: files/doc-1, type: text/plain)]',
      );
      expect(request.contents).toHaveLength(2);
      expect(request.contents[0]?.parts).toHaveLength(2);
      expect(request.contents[1]?.parts).toHaveLength(2);
    });

    it.each<{
      label: string;
      staticInstruction: ContentUnion;
      expectedStaticCount: number;
    }>([
      {
        label: 'text-only staticInstruction',
        staticInstruction: 'Static baseline',
        expectedStaticCount: 0,
      },
      {
        label: 'multimodal staticInstruction',
        staticInstruction: {
          role: 'user',
          parts: [
            {text: 'Static baseline'},
            {inlineData: {data: 'ZGF0YQ==', mimeType: 'image/png'}},
          ],
        },
        expectedStaticCount: 1,
      },
    ])(
      'marks only dynamic instruction user content transient ($label)',
      async ({staticInstruction, expectedStaticCount}) => {
        const agent = new LlmAgent({
          name: 'transientDynamicAgent',
          model: 'gemini-flash-latest',
          staticInstruction,
          instruction: 'Follow dynamic policy for {tier}.',
        });
        const request = createEmptyRequest();
        const context = createStaticContext(agent, {tier: 'pro'});

        await runInstructionsProcessor(context, request);
        expect(
          isTransientUserContent(
            request,
            request.contents[expectedStaticCount],
          ),
        ).toBe(true);
        await runContentsProcessor(context, request);

        expect(request.contents).toHaveLength(expectedStaticCount + 1);
        for (let i = 0; i < expectedStaticCount; i++) {
          expect(isTransientUserContent(request, request.contents[i])).toBe(
            false,
          );
        }
        const dynamicContent = request.contents[expectedStaticCount];
        expect(dynamicContent?.role).toBe('user');
        expect(isTransientUserContent(request, dynamicContent)).toBe(true);
        expect(
          extractFencedBody(dynamicContent?.parts?.[0]?.text ?? '').trim(),
        ).toBe('Follow dynamic policy for pro.');
        expect(lastNonTransientContent(request)).toBe(
          expectedStaticCount > 0 ? request.contents[0] : undefined,
        );
      },
    );
  });
});
