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
  InMemoryRunner,
  InvocationContext,
  LiveRequestQueue,
  LlmAgent,
  LLMRegistry,
  LlmRequest,
  LlmResponse,
  PluginManager,
  RunConfig,
} from '@google/adk';
import {
  Content,
  Blob as GenaiBlob,
  GenerateContentConfig,
  Modality,
  type ProactivityConfig,
  Schema,
  Type,
} from '@google/genai';
import {afterEach, beforeAll, describe, expect, it, vi} from 'vitest';
import {
  AGENT_TRANSFER_LLM_REQUEST_PROCESSOR,
  isAgentTransferLlmRequestProcessor,
} from '../../../src/agents/processors/agent_transfer_llm_request_processor.js';
import {BASIC_LLM_REQUEST_PROCESSOR} from '../../../src/agents/processors/basic_llm_request_processor.js';

const VERTEX_ENV_VAR = 'GOOGLE_GENAI_USE_VERTEXAI';

const OUTPUT_SCHEMA: Schema = {
  type: Type.OBJECT,
  properties: {answer: {type: Type.STRING}},
};

interface ProactivityConfigWithVideo extends ProactivityConfig {
  proactiveVideo?: boolean;
}

class TestLlmConnection implements BaseLlmConnection {
  async sendHistory(_history: Content[]): Promise<void> {}
  async sendContent(_content: Content): Promise<void> {}
  async sendRealtime(_blob: GenaiBlob): Promise<void> {}
  async *receive(): AsyncGenerator<LlmResponse, void, void> {}
  async close(): Promise<void> {}
}

class TestLlmModel extends BaseLlm {
  constructor({model}: {model: string}) {
    super({model});
  }
  static override readonly supportedModels = ['test-basic-processor-model'];
  async *generateContentAsync(
    _llmRequest: LlmRequest,
  ): AsyncGenerator<LlmResponse, void> {}
  async connect(_llmRequest: LlmRequest): Promise<BaseLlmConnection> {
    return new TestLlmConnection();
  }
}

class MockRootAgent extends BaseAgent {
  constructor(name: string, subAgents: BaseAgent[] = []) {
    super({name, subAgents});
  }
  protected async *runAsyncImpl(_context: InvocationContext) {}
  protected async *runLiveImpl(_context: InvocationContext) {}
}

function createMockInvocationContext(
  agent: BaseAgent,
  runConfig?: RunConfig,
): InvocationContext {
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
    runConfig,
  });
}

function makeLlmRequest(): LlmRequest {
  return {
    contents: [],
    toolsDict: {},
    liveConnectConfig: {},
  };
}

async function runProcessor(
  invocationContext: InvocationContext,
  llmRequest: LlmRequest,
) {
  for await (const _ of BASIC_LLM_REQUEST_PROCESSOR.runAsync(
    invocationContext,
    llmRequest,
  )) {
    // intentionally empty
  }
}

describe('BasicLlmRequestProcessor', () => {
  beforeAll(() => {
    LLMRegistry.register(TestLlmModel);
  });

  it('should do nothing if agent is not an LlmAgent', async () => {
    const agent = new MockRootAgent('test_agent');
    const invocationContext = createMockInvocationContext(agent);
    const llmRequest = makeLlmRequest();

    await runProcessor(invocationContext, llmRequest);

    expect(llmRequest.model).toBeUndefined();
    expect(llmRequest.config).toBeUndefined();
  });

  it('should set model string from canonicalModel', async () => {
    const agent = new LlmAgent({
      name: 'test_agent',
      model: 'test-basic-processor-model',
    });
    const invocationContext = createMockInvocationContext(agent);
    const llmRequest = makeLlmRequest();

    await runProcessor(invocationContext, llmRequest);

    expect(llmRequest.model).toBe('test-basic-processor-model');
  });

  it('should set config from generateContentConfig', async () => {
    const agent = new LlmAgent({
      name: 'test_agent',
      model: 'test-basic-processor-model',
      generateContentConfig: {temperature: 0.5, maxOutputTokens: 100},
    });
    const invocationContext = createMockInvocationContext(agent);
    const llmRequest = makeLlmRequest();

    await runProcessor(invocationContext, llmRequest);

    expect(llmRequest.config).toMatchObject({
      temperature: 0.5,
      maxOutputTokens: 100,
    });
  });

  it('should set empty config when generateContentConfig is not set', async () => {
    const agent = new LlmAgent({
      name: 'test_agent',
      model: 'test-basic-processor-model',
    });
    const invocationContext = createMockInvocationContext(agent);
    const llmRequest = makeLlmRequest();

    await runProcessor(invocationContext, llmRequest);

    expect(llmRequest.config).toEqual({});
  });

  it('does not let edits to the request config reach the agent generateContentConfig', async () => {
    const generateContentConfig: GenerateContentConfig = {
      temperature: 0.5,
      labels: {team: 'support'},
      stopSequences: ['END'],
      thinkingConfig: {thinkingBudget: 128},
      httpOptions: {headers: {'x-custom': 'value'}},
    };
    const agent = new LlmAgent({
      name: 'test_agent',
      model: 'test-basic-processor-model',
      generateContentConfig,
    });
    const configBefore = structuredClone(generateContentConfig);
    const invocationContext = createMockInvocationContext(agent);
    const llmRequest = makeLlmRequest();

    await runProcessor(invocationContext, llmRequest);
    const config = llmRequest.config!;
    config.labels!['request'] = 'one';
    config.stopSequences!.push('STOP');
    config.thinkingConfig!.thinkingBudget = 0;
    config.httpOptions!.headers!['x-request'] = 'one';

    expect(config).toMatchObject({
      temperature: 0.5,
      labels: {team: 'support', request: 'one'},
      stopSequences: ['END', 'STOP'],
    });
    expect(generateContentConfig).toEqual(configBefore);
  });

  it('labels each request with its own agent name when agents share a generateContentConfig', async () => {
    class RecordingLlm extends BaseLlm {
      readonly requests: LlmRequest[] = [];

      async *generateContentAsync(
        llmRequest: LlmRequest,
      ): AsyncGenerator<LlmResponse, void> {
        this.requests.push(llmRequest);
        yield {content: {role: 'model', parts: [{text: 'done'}]}};
      }

      async connect(_llmRequest: LlmRequest): Promise<BaseLlmConnection> {
        return new TestLlmConnection();
      }
    }
    const sharedConfig: GenerateContentConfig = {labels: {team: 'support'}};
    const labelsByAgent: Record<string, Record<string, string> | undefined> =
      {};

    for (const name of ['researcher', 'writer']) {
      const llm = new RecordingLlm({model: 'recording-llm'});
      const runner = new InMemoryRunner({
        appName: 'test-app',
        agent: new LlmAgent({
          name,
          model: llm,
          generateContentConfig: sharedConfig,
        }),
      });
      const session = await runner.sessionService.createSession({
        appName: 'test-app',
        userId: 'test-user',
      });
      for await (const _ of runner.runAsync({
        userId: 'test-user',
        sessionId: session.id,
        newMessage: {role: 'user', parts: [{text: 'hello'}]},
      })) {
        // intentionally empty
      }
      labelsByAgent[name] = llm.requests[0].config?.labels;
    }

    expect(labelsByAgent).toEqual({
      researcher: {team: 'support', adk_agent_name: 'researcher'},
      writer: {team: 'support', adk_agent_name: 'writer'},
    });
    expect(sharedConfig).toEqual({labels: {team: 'support'}});
  });

  it('should set outputSchema in config when agent has outputSchema', async () => {
    const outputSchema: Schema = {
      type: Type.OBJECT,
      properties: {
        answer: {type: Type.STRING},
      },
    };
    const agent = new LlmAgent({
      name: 'test_agent',
      model: 'test-basic-processor-model',
      outputSchema,
    });
    const invocationContext = createMockInvocationContext(agent);
    const llmRequest = makeLlmRequest();

    await runProcessor(invocationContext, llmRequest);

    expect(llmRequest.config?.responseSchema).toBeDefined();
    expect(llmRequest.config?.responseMimeType).toBe('application/json');
  });

  it('should not set outputSchema in config when agent has outputSchema and tools', async () => {
    const outputSchema: Schema = {
      type: Type.OBJECT,
      properties: {
        answer: {type: Type.STRING},
      },
    };
    const agent = new LlmAgent({
      name: 'test_agent',
      model: 'test-basic-processor-model',
      outputSchema,
      tools: [
        new FunctionTool({
          name: 'some_tool',
          description: 'A test tool',
          execute: () => 'result',
        }),
      ],
    });
    const invocationContext = createMockInvocationContext(agent);
    const llmRequest = makeLlmRequest();

    await runProcessor(invocationContext, llmRequest);

    expect(llmRequest.config?.responseSchema).toBeUndefined();
    expect(llmRequest.config?.responseMimeType).toBeUndefined();
  });

  describe('outputSchema with tools on a model that supports both', () => {
    afterEach(() => {
      vi.unstubAllEnvs();
    });

    async function runWithOutputSchemaAndTools(
      model: string | BaseLlm,
    ): Promise<LlmRequest> {
      const agent = new LlmAgent({
        name: 'test_agent',
        // A model instance is used so that `canonicalModel` resolves without
        // credentials.
        model: typeof model === 'string' ? new TestLlmModel({model}) : model,
        outputSchema: OUTPUT_SCHEMA,
        tools: [
          new FunctionTool({
            name: 'some_tool',
            description: 'A test tool',
            execute: () => 'result',
          }),
        ],
      });
      const llmRequest = makeLlmRequest();

      await runProcessor(createMockInvocationContext(agent), llmRequest);

      return llmRequest;
    }

    it('should set outputSchema on Vertex AI with a Gemini 2.0+ model', async () => {
      vi.stubEnv(VERTEX_ENV_VAR, 'true');

      const llmRequest = await runWithOutputSchemaAndTools('gemini-2.5-flash');

      expect(llmRequest.config?.responseSchema).toBeDefined();
      expect(llmRequest.config?.responseMimeType).toBe('application/json');
    });

    it('should set outputSchema for a Gemini({ vertexai: true }) 2.0+ instance when env var is unset', async () => {
      vi.stubEnv(VERTEX_ENV_VAR, undefined);

      const llmRequest = await runWithOutputSchemaAndTools(
        new Gemini({
          model: 'gemini-2.5-flash',
          vertexai: true,
          project: 'test-project',
          location: 'us-central1',
        }),
      );

      expect(llmRequest.config?.responseSchema).toBeDefined();
      expect(llmRequest.config?.responseMimeType).toBe('application/json');
    });

    it('should not set outputSchema for a Gemini({ vertexai: false }) instance even when env var is true', async () => {
      vi.stubEnv(VERTEX_ENV_VAR, 'true');

      const llmRequest = await runWithOutputSchemaAndTools(
        new Gemini({
          model: 'gemini-2.5-flash',
          vertexai: false,
          apiKey: 'test-key',
        }),
      );

      expect(llmRequest.config?.responseSchema).toBeUndefined();
      expect(llmRequest.config?.responseMimeType).toBeUndefined();
    });

    it('should not set outputSchema on Vertex AI with a pre-2.0 model', async () => {
      vi.stubEnv(VERTEX_ENV_VAR, 'true');

      const llmRequest = await runWithOutputSchemaAndTools('gemini-1.5-pro');

      expect(llmRequest.config?.responseSchema).toBeUndefined();
      expect(llmRequest.config?.responseMimeType).toBeUndefined();
    });

    it('should not set outputSchema outside the Vertex AI variant', async () => {
      vi.stubEnv(VERTEX_ENV_VAR, undefined);

      const llmRequest = await runWithOutputSchemaAndTools('gemini-2.5-flash');

      expect(llmRequest.config?.responseSchema).toBeUndefined();
      expect(llmRequest.config?.responseMimeType).toBeUndefined();
    });
  });

  it('should populate liveConnectConfig from runConfig', async () => {
    const agent = new LlmAgent({
      name: 'test_agent',
      model: 'test-basic-processor-model',
    });
    const runConfig: RunConfig = {
      responseModalities: [Modality.AUDIO],
      speechConfig: {voiceConfig: {prebuiltVoiceConfig: {voiceName: 'Puck'}}},
      outputAudioTranscription: {},
      inputAudioTranscription: {},
      realtimeInputConfig: {automaticActivityDetection: {disabled: true}},
      enableAffectiveDialog: true,
      proactivity: {proactiveAudio: true},
      sessionResumption: {transparent: true},
    };
    const invocationContext = createMockInvocationContext(agent, runConfig);
    const llmRequest = makeLlmRequest();

    await runProcessor(invocationContext, llmRequest);

    expect(llmRequest.liveConnectConfig.responseModalities).toEqual(['AUDIO']);
    expect(llmRequest.liveConnectConfig.speechConfig).toEqual(
      runConfig.speechConfig,
    );
    expect(llmRequest.liveConnectConfig.outputAudioTranscription).toEqual({});
    expect(llmRequest.liveConnectConfig.inputAudioTranscription).toEqual({});
    expect(llmRequest.liveConnectConfig.realtimeInputConfig).toEqual({
      automaticActivityDetection: {disabled: true},
    });
    expect(llmRequest.liveConnectConfig.enableAffectiveDialog).toBe(true);
    expect(llmRequest.liveConnectConfig.proactivity).toEqual({
      proactiveAudio: true,
    });
    expect(llmRequest.liveConnectConfig.sessionResumption).toEqual({
      transparent: true,
    });
    expect(llmRequest.liveConnectConfig.sessionResumption).not.toBe(
      runConfig.sessionResumption,
    );
  });

  it('should clear prior liveConnectConfig.sessionResumption when runConfig omits it', async () => {
    const agent = new LlmAgent({
      name: 'testAgent',
      model: 'test-basic-processor-model',
    });
    const invocationContext = createMockInvocationContext(
      agent,
      createRunConfig(),
    );
    const llmRequest = makeLlmRequest();
    llmRequest.liveConnectConfig.sessionResumption = {
      handle: 'stale-handle',
      transparent: true,
    };

    await runProcessor(invocationContext, llmRequest);

    expect(llmRequest.liveConnectConfig.sessionResumption).toBeUndefined();
  });

  it('populates liveConnectConfig.contextWindowCompression from runConfig', async () => {
    const agent = new LlmAgent({
      name: 'testAgent',
      model: 'test-basic-processor-model',
    });
    const contextWindowCompression = {
      triggerTokens: '1000',
      slidingWindow: {targetTokens: '500'},
    };
    const invocationContext = createMockInvocationContext(
      agent,
      createRunConfig({contextWindowCompression}),
    );
    const llmRequest = makeLlmRequest();

    await runProcessor(invocationContext, llmRequest);

    expect(llmRequest.liveConnectConfig.contextWindowCompression).toEqual(
      contextWindowCompression,
    );
  });

  it('clears prior liveConnectConfig.contextWindowCompression when runConfig omits it', async () => {
    const agent = new LlmAgent({
      name: 'testAgent',
      model: 'test-basic-processor-model',
    });
    const invocationContext = createMockInvocationContext(
      agent,
      createRunConfig(),
    );
    const llmRequest = makeLlmRequest();
    llmRequest.liveConnectConfig.contextWindowCompression = {
      triggerTokens: '2000',
      slidingWindow: {targetTokens: '1000'},
    };

    await runProcessor(invocationContext, llmRequest);

    expect(
      llmRequest.liveConnectConfig.contextWindowCompression,
    ).toBeUndefined();
  });

  it('omits undefined and runtime null audio transcription configs from liveConnectConfig and clears prior values', async () => {
    const agent = new LlmAgent({
      name: 'testAgent',
      model: 'test-basic-processor-model',
    });
    const jsonNullConfig: RunConfig = JSON.parse(
      '{"outputAudioTranscription": null, "inputAudioTranscription": null}',
    );
    for (const runConfig of [
      createRunConfig({
        outputAudioTranscription: undefined,
        inputAudioTranscription: undefined,
      }),
      jsonNullConfig,
    ]) {
      const invocationContext = createMockInvocationContext(agent, runConfig);
      const llmRequest = makeLlmRequest();
      llmRequest.liveConnectConfig.outputAudioTranscription = {};
      llmRequest.liveConnectConfig.inputAudioTranscription = {};

      await runProcessor(invocationContext, llmRequest);

      expect(
        llmRequest.liveConnectConfig.outputAudioTranscription,
      ).toBeUndefined();
      expect(
        llmRequest.liveConnectConfig.inputAudioTranscription,
      ).toBeUndefined();
      expect('outputAudioTranscription' in llmRequest.liveConnectConfig).toBe(
        false,
      );
      expect('inputAudioTranscription' in llmRequest.liveConnectConfig).toBe(
        false,
      );
    }
  });

  it('omits defaulted outputAudioTranscription on TEXT-only or supportCfc runs while keeping explicit configs', async () => {
    const agent = new LlmAgent({
      name: 'testAgent',
      model: 'test-basic-processor-model',
    });

    const defaultRunConfig = createRunConfig();
    defaultRunConfig.responseModalities = [Modality.TEXT];
    const textDefaultReq = makeLlmRequest();
    await runProcessor(
      createMockInvocationContext(agent, defaultRunConfig),
      textDefaultReq,
    );
    expect(
      textDefaultReq.liveConnectConfig.outputAudioTranscription,
    ).toBeUndefined();
    expect(textDefaultReq.liveConnectConfig.inputAudioTranscription).toEqual(
      {},
    );

    const cfcReq = makeLlmRequest();
    await runProcessor(
      createMockInvocationContext(agent, createRunConfig({supportCfc: true})),
      cfcReq,
    );
    expect(cfcReq.liveConnectConfig.outputAudioTranscription).toBeUndefined();

    const explicitTextReq = makeLlmRequest();
    await runProcessor(
      createMockInvocationContext(
        agent,
        createRunConfig({
          responseModalities: [Modality.TEXT],
          outputAudioTranscription: {},
        }),
      ),
      explicitTextReq,
    );
    expect(explicitTextReq.liveConnectConfig.outputAudioTranscription).toEqual(
      {},
    );
  });

  it('should not populate liveConnectConfig when runConfig is not set', async () => {
    const agent = new LlmAgent({
      name: 'test_agent',
      model: 'test-basic-processor-model',
    });
    const invocationContext = createMockInvocationContext(agent);
    const llmRequest = makeLlmRequest();

    await runProcessor(invocationContext, llmRequest);

    expect(llmRequest.liveConnectConfig.responseModalities).toBeUndefined();
    expect(llmRequest.liveConnectConfig.speechConfig).toBeUndefined();
    expect(llmRequest.liveConnectConfig.realtimeInputConfig).toBeUndefined();
    expect(llmRequest.liveConnectConfig.enableAffectiveDialog).toBeUndefined();
    expect(llmRequest.liveConnectConfig.proactivity).toBeUndefined();
    expect(llmRequest.liveConnectConfig.sessionResumption).toBeUndefined();
    expect(
      llmRequest.liveConnectConfig.contextWindowCompression,
    ).toBeUndefined();
  });

  it('should yield no events', async () => {
    const agent = new LlmAgent({
      name: 'test_agent',
      model: 'test-basic-processor-model',
    });
    const invocationContext = createMockInvocationContext(agent);
    const llmRequest = makeLlmRequest();

    const events = [];
    for await (const event of BASIC_LLM_REQUEST_PROCESSOR.runAsync(
      invocationContext,
      llmRequest,
    )) {
      events.push(event);
    }

    expect(events).toHaveLength(0);
  });

  describe('outputSchema gating for live, CFC, and transfer processors', () => {
    afterEach(() => {
      vi.unstubAllEnvs();
    });

    class MockSubAgent extends BaseAgent {
      constructor(name: string) {
        super({name});
      }
      protected async *runAsyncImpl(_context: InvocationContext) {}
      protected async *runLiveImpl(_context: InvocationContext) {}
    }

    it('identifies AgentTransferLlmRequestProcessor via type guard', () => {
      expect(
        isAgentTransferLlmRequestProcessor(
          AGENT_TRANSFER_LLM_REQUEST_PROCESSOR,
        ),
      ).toBe(true);
      expect(isAgentTransferLlmRequestProcessor({})).toBe(false);
    });

    it('skips setOutputSchema when liveRequestQueue or supportCfc is active', async () => {
      vi.stubEnv(VERTEX_ENV_VAR, 'true');
      const agent = new LlmAgent({
        name: 'testAgent',
        model: new Gemini({
          model: 'gemini-2.5-flash',
          vertexai: true,
          project: 'test-project',
          location: 'us-central1',
        }),
        outputSchema: OUTPUT_SCHEMA,
      });

      const liveQueue = new LiveRequestQueue();
      liveQueue.close();
      const liveContext = new InvocationContext({
        invocationId: 'inv-live',
        agent,
        session: createSession({id: 'sess-live', appName: 'test-app'}),
        pluginManager: new PluginManager(),
        liveRequestQueue: liveQueue,
      });
      const liveRequest = makeLlmRequest();
      await runProcessor(liveContext, liveRequest);
      expect(liveRequest.config?.responseSchema).toBeUndefined();

      const cfcContext = new InvocationContext({
        invocationId: 'inv-cfc',
        agent,
        session: createSession({id: 'sess-cfc', appName: 'test-app'}),
        pluginManager: new PluginManager(),
        runConfig: createRunConfig({supportCfc: true}),
      });
      const cfcRequest = makeLlmRequest();
      await runProcessor(cfcContext, cfcRequest);
      expect(cfcRequest.config?.responseSchema).toBeUndefined();
    });

    it('checks AgentTransferLlmRequestProcessor presence when agent has subAgents', async () => {
      vi.stubEnv(VERTEX_ENV_VAR, undefined);
      const model = new Gemini({
        model: 'gemini-2.5-flash',
        vertexai: false,
        apiKey: 'test-key',
      });
      const subAgentWithTransfer = new MockSubAgent('helperSubWithTransfer');

      const withTransferAgent = new LlmAgent({
        name: 'withTransferAgent',
        model,
        outputSchema: OUTPUT_SCHEMA,
        subAgents: [subAgentWithTransfer],
      });
      const withTransferReq = makeLlmRequest();
      await runProcessor(
        new InvocationContext({
          invocationId: 'inv-with-transfer',
          agent: withTransferAgent,
          session: createSession({id: 'sess-1', appName: 'test-app'}),
          pluginManager: new PluginManager(),
        }),
        withTransferReq,
      );
      expect(withTransferReq.config?.responseSchema).toBeUndefined();

      const subAgentWithoutTransfer = new MockSubAgent(
        'helperSubWithoutTransfer',
      );
      const withoutTransferAgent = new LlmAgent({
        name: 'withoutTransferAgent',
        model,
        outputSchema: OUTPUT_SCHEMA,
        subAgents: [subAgentWithoutTransfer],
      });
      withoutTransferAgent.requestProcessors = [BASIC_LLM_REQUEST_PROCESSOR];
      const withoutTransferReq = makeLlmRequest();
      await runProcessor(
        new InvocationContext({
          invocationId: 'inv-without-transfer',
          agent: withoutTransferAgent,
          session: createSession({id: 'sess-2', appName: 'test-app'}),
          pluginManager: new PluginManager(),
        }),
        withoutTransferReq,
      );
      expect(withoutTransferReq.config?.responseSchema).toEqual(OUTPUT_SCHEMA);
    });

    it('skips setOutputSchema when toolsDict already has tools outside Vertex AI and sets it on Vertex AI Gemini 2.0+', async () => {
      const dynamicTool = new FunctionTool({
        name: 'dynamicTool',
        description: 'Registered by an earlier request processor',
        execute: () => 'ok',
      });

      vi.stubEnv(VERTEX_ENV_VAR, undefined);
      const nonVertexAgent = new LlmAgent({
        name: 'toolsDictNonVertexAgent',
        model: new Gemini({
          model: 'gemini-2.5-flash',
          vertexai: false,
          apiKey: 'test-key',
        }),
        outputSchema: OUTPUT_SCHEMA,
      });
      const nonVertexRequest = makeLlmRequest();
      nonVertexRequest.toolsDict['dynamicTool'] = dynamicTool;
      await runProcessor(
        createMockInvocationContext(nonVertexAgent),
        nonVertexRequest,
      );
      expect(nonVertexRequest.config?.responseSchema).toBeUndefined();
      expect(nonVertexRequest.config?.responseMimeType).toBeUndefined();

      vi.stubEnv(VERTEX_ENV_VAR, 'true');
      const vertexAgent = new LlmAgent({
        name: 'toolsDictVertexAgent',
        model: new Gemini({
          model: 'gemini-2.5-flash',
          vertexai: true,
          project: 'test-project',
          location: 'us-central1',
        }),
        outputSchema: OUTPUT_SCHEMA,
      });
      const vertexRequest = makeLlmRequest();
      vertexRequest.toolsDict['dynamicTool'] = dynamicTool;
      await runProcessor(
        createMockInvocationContext(vertexAgent),
        vertexRequest,
      );
      expect(vertexRequest.config?.responseSchema).toEqual(OUTPUT_SCHEMA);
      expect(vertexRequest.config?.responseMimeType).toBe('application/json');
    });

    it.each([
      {
        label:
          'skips native responseSchema on non-Vertex child under LlmAgent parent with default transfer flags',
        disallowTransferToParent: undefined,
        disallowTransferToPeers: undefined,
        expectNativeSchema: false,
      },
      {
        label:
          'keeps native responseSchema when parent and peer transfers are disallowed',
        disallowTransferToParent: true,
        disallowTransferToPeers: true,
        expectNativeSchema: true,
      },
    ])(
      '$label',
      async ({
        disallowTransferToParent,
        disallowTransferToPeers,
        expectNativeSchema,
      }) => {
        vi.stubEnv(VERTEX_ENV_VAR, undefined);
        const model = new Gemini({
          model: 'gemini-2.5-flash',
          vertexai: false,
          apiKey: 'test-key',
        });
        const child = new LlmAgent({
          name: 'schemaChild',
          model,
          outputSchema: OUTPUT_SCHEMA,
          disallowTransferToParent,
          disallowTransferToPeers,
        });
        new LlmAgent({
          name: 'llmParent',
          model,
          subAgents: [child],
        });

        const llmRequest = makeLlmRequest();
        await runProcessor(createMockInvocationContext(child), llmRequest);

        if (expectNativeSchema) {
          expect(llmRequest.config?.responseSchema).toEqual(OUTPUT_SCHEMA);
          expect(llmRequest.config?.responseMimeType).toBe('application/json');
        } else {
          expect(llmRequest.config?.responseSchema).toBeUndefined();
          expect(llmRequest.config?.responseMimeType).toBeUndefined();
        }
      },
    );
  });

  describe('liveConnectConfig affective dialog and proactivity gating', () => {
    async function runLiveConfigGating({
      model,
      runConfig,
      initialLiveConnectConfig,
    }: {
      model: string;
      runConfig: RunConfig;
      initialLiveConnectConfig?: LlmRequest['liveConnectConfig'];
    }): Promise<LlmRequest> {
      const agent = new LlmAgent({
        name: 'testAgent',
        model: new TestLlmModel({model}),
      });
      const llmRequest = makeLlmRequest();
      if (initialLiveConnectConfig) {
        llmRequest.liveConnectConfig = {...initialLiveConnectConfig};
      }
      await runProcessor(
        createMockInvocationContext(agent, runConfig),
        llmRequest,
      );
      return llmRequest;
    }

    it.each([
      'gemini-2.5-flash-live',
      'gemini-live-2.5-flash-native-audio',
      'gemini-3.5-live-translate',
      'gemini-4-live-translate',
      'gemini-live-translate-preview',
    ])(
      'preserves enableAffectiveDialog and proactivity on Gemini 2.5 Live and Live Translate model %s',
      async (model) => {
        const llmRequest = await runLiveConfigGating({
          model,
          runConfig: createRunConfig({
            enableAffectiveDialog: true,
            proactivity: {proactiveAudio: true},
          }),
        });

        expect(llmRequest.liveConnectConfig.enableAffectiveDialog).toBe(true);
        expect(llmRequest.liveConnectConfig.proactivity).toEqual({
          proactiveAudio: true,
        });
      },
    );

    it.each(['gemini-3.5-flash-live-preview', 'gemini-3.8-live'])(
      'drops enableAffectiveDialog and all proactivity fields on Gemini 3.x Live model %s',
      async (model) => {
        const proactivity: ProactivityConfigWithVideo = {
          proactiveAudio: true,
          proactiveVideo: true,
        };
        const runConfig = createRunConfig({
          enableAffectiveDialog: true,
          proactivity,
        });
        const llmRequest = await runLiveConfigGating({model, runConfig});

        expect(
          llmRequest.liveConnectConfig.enableAffectiveDialog,
        ).toBeUndefined();
        expect(llmRequest.liveConnectConfig.proactivity).toBeUndefined();
        expect(runConfig.proactivity).toEqual({
          proactiveAudio: true,
          proactiveVideo: true,
        });
      },
    );

    it.each([
      'gemini-3.5-flash-live-preview',
      'gemini-4-live',
      'gemini-flash-live-preview',
    ])(
      'clears createRunConfig default enableAffectiveDialog false on %s',
      async (model) => {
        const runConfig = createRunConfig();
        expect(runConfig.enableAffectiveDialog).toBe(false);
        const llmRequest = await runLiveConfigGating({model, runConfig});

        expect(
          llmRequest.liveConnectConfig.enableAffectiveDialog,
        ).toBeUndefined();
      },
    );

    it.each(['gemini-4-live', 'gemini-flash-live-preview'])(
      'drops enableAffectiveDialog and collapses proactivity to undefined when no non-audio properties remain on %s',
      async (model) => {
        const onlyAudioFalse: ProactivityConfig = {proactiveAudio: false};
        const audioWithUndefinedVideo: ProactivityConfigWithVideo = {
          proactiveAudio: true,
          proactiveVideo: undefined,
        };
        const emptyProactivity: ProactivityConfig = {};

        for (const proactivity of [
          onlyAudioFalse,
          audioWithUndefinedVideo,
          emptyProactivity,
        ]) {
          const llmRequest = await runLiveConfigGating({
            model,
            runConfig: createRunConfig({
              enableAffectiveDialog: true,
              proactivity,
            }),
          });

          expect(
            llmRequest.liveConnectConfig.enableAffectiveDialog,
          ).toBeUndefined();
          expect(llmRequest.liveConnectConfig.proactivity).toBeUndefined();
        }
        expect(onlyAudioFalse).toEqual({proactiveAudio: false});
        expect(audioWithUndefinedVideo).toEqual({
          proactiveAudio: true,
          proactiveVideo: undefined,
        });
        expect(emptyProactivity).toEqual({});
      },
    );

    it.each(['gemini-4-live', 'gemini-flash-live-preview'])(
      'strips only proactiveAudio while preserving other defined proactivity fields on %s',
      async (model) => {
        for (const proactiveVideo of [true, false]) {
          const proactivity: ProactivityConfigWithVideo = {
            proactiveAudio: false,
            proactiveVideo,
          };
          const runConfig = createRunConfig({
            enableAffectiveDialog: true,
            proactivity,
          });
          const llmRequest = await runLiveConfigGating({model, runConfig});

          expect(
            llmRequest.liveConnectConfig.enableAffectiveDialog,
          ).toBeUndefined();
          expect(llmRequest.liveConnectConfig.proactivity).toEqual({
            proactiveVideo,
          });
          expect(llmRequest.liveConnectConfig.proactivity).not.toBe(
            proactivity,
          );
          expect(
            llmRequest.liveConnectConfig.proactivity !== undefined &&
              'proactiveAudio' in llmRequest.liveConnectConfig.proactivity,
          ).toBe(false);
          expect(runConfig.proactivity).toEqual({
            proactiveAudio: false,
            proactiveVideo,
          });
        }
      },
    );

    it.each(['gemini-3.5-flash-live-preview', 'gemini-4-live'])(
      'clears stale enableAffectiveDialog and proactivity already on liveConnectConfig for %s',
      async (model) => {
        const llmRequest = await runLiveConfigGating({
          model,
          runConfig: createRunConfig(),
          initialLiveConnectConfig: {
            enableAffectiveDialog: true,
            proactivity: {proactiveAudio: true},
          },
        });

        expect(
          llmRequest.liveConnectConfig.enableAffectiveDialog,
        ).toBeUndefined();
        expect(llmRequest.liveConnectConfig.proactivity).toBeUndefined();
      },
    );
  });
});
