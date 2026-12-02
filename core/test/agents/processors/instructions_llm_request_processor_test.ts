/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  BaseAgent,
  BaseLlm,
  BaseLlmConnection,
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
import {Schema, Type} from '@google/genai';
import {afterEach, describe, expect, it, vi} from 'vitest';
import {
  INSTRUCTIONS_LLM_REQUEST_PROCESSOR,
  SET_MODEL_RESPONSE_INSTRUCTION,
} from '../../../src/agents/processors/instructions_llm_request_processor.js';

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
});
