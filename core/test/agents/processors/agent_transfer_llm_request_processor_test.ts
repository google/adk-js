/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  AgentTransferLlmRequestProcessor,
  BaseAgent,
  type BaseTool,
  Context,
  createSession,
  EnterpriseWebSearchTool,
  GoogleSearchTool,
  InvocationContext,
  isTransferToAgentTool,
  LlmAgent,
  LlmRequest,
  PluginManager,
  VertexAiSearchTool,
} from '@google/adk';
import {describe, expect, it} from 'vitest';
import {
  buildTransferTool,
  getTransferTargets,
  hasTransferTargets,
  isAgentTransferLlmRequestProcessor,
} from '../../../src/agents/processors/agent_transfer_llm_request_processor.js';

const AGENT_TRANSFER_LLM_REQUEST_PROCESSOR =
  new AgentTransferLlmRequestProcessor();

class MockRootAgent extends BaseAgent {
  constructor(
    name: string,
    description: string = '',
    subAgents: BaseAgent[] = [],
  ) {
    super({name, description, subAgents});
  }
  protected async *runAsyncImpl(_context: InvocationContext) {}
  protected async *runLiveImpl(_context: InvocationContext) {}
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

describe('AgentTransferLlmRequestProcessor', () => {
  it('should do nothing if agent is not an LlmAgent', async () => {
    const agent = new MockRootAgent('test_agent');
    const invocationContext = createMockInvocationContext(agent);
    const llmRequest: LlmRequest = {
      contents: [],
      toolsDict: {},
      liveConnectConfig: {},
    };

    for await (const _ of AGENT_TRANSFER_LLM_REQUEST_PROCESSOR.runAsync(
      invocationContext,
      llmRequest,
    )) {
      // Do nothing
    }

    expect(llmRequest.contents).toHaveLength(0);
    expect(llmRequest.toolsDict['transfer_to_agent']).toBeUndefined();
  });

  it('should do nothing if LlmAgent has no transfer targets', async () => {
    const agent = new LlmAgent({
      name: 'test_agent',
      model: 'gemini-2.5-flash',
      disallowTransferToParent: true,
      disallowTransferToPeers: true,
    });
    const invocationContext = createMockInvocationContext(agent);
    const llmRequest: LlmRequest = {
      contents: [],
      toolsDict: {},
      liveConnectConfig: {},
    };

    for await (const _ of AGENT_TRANSFER_LLM_REQUEST_PROCESSOR.runAsync(
      invocationContext,
      llmRequest,
    )) {
      // Do nothing
    }

    expect(llmRequest.contents).toHaveLength(0);
  });

  it('should append instructions and register tool when sub-agents exist', async () => {
    const subAgent = new LlmAgent({
      name: 'sub_agent',
      model: 'gemini-2.5-flash',
      description: 'Answers sub questions',
    });
    const agent = new LlmAgent({
      name: 'root_agent',
      model: 'gemini-2.5-flash',
      subAgents: [subAgent],
    });

    const invocationContext = createMockInvocationContext(agent);
    const llmRequest: LlmRequest = {
      contents: [],
      toolsDict: {},
      liveConnectConfig: {},
    };

    for await (const _ of AGENT_TRANSFER_LLM_REQUEST_PROCESSOR.runAsync(
      invocationContext,
      llmRequest,
    )) {
      // Do nothing
    }

    // Verify instructions appended
    expect(llmRequest.config?.systemInstruction).toContain(
      'You have a list of other agents to transfer to',
    );
    expect(llmRequest.config?.systemInstruction).toContain(
      'Agent name: sub_agent',
    );

    // Verify tool registered
    expect(llmRequest.toolsDict['transfer_to_agent']).toBeDefined();
    expect(
      isTransferToAgentTool(llmRequest.toolsDict['transfer_to_agent']),
    ).toBe(true);
  });

  it('should respect disallowTransferToParent', async () => {
    const agent = new LlmAgent({
      name: 'test_agent',
      model: 'gemini-2.5-flash',
      disallowTransferToParent: true,
    });
    new LlmAgent({
      name: 'parent_agent',
      model: 'gemini-2.5-flash',
      subAgents: [agent],
    });

    const invocationContext = createMockInvocationContext(agent);
    const llmRequest: LlmRequest = {
      contents: [],
      toolsDict: {},
      liveConnectConfig: {},
    };

    for await (const _ of AGENT_TRANSFER_LLM_REQUEST_PROCESSOR.runAsync(
      invocationContext,
      llmRequest,
    )) {
      // Do nothing
    }

    // Should not include parent agent if disallowTransferToParent is true and no other targets
    expect(llmRequest.contents).toHaveLength(0);
  });

  it('should include parent agent if allowed', async () => {
    const agent = new LlmAgent({
      name: 'test_agent',
      model: 'gemini-2.5-flash',
      disallowTransferToParent: false,
    });
    new LlmAgent({
      name: 'parent_agent',
      model: 'gemini-2.5-flash',
      description: 'Parent agent',
      subAgents: [agent],
    });

    const invocationContext = createMockInvocationContext(agent);
    const llmRequest: LlmRequest = {
      contents: [],
      toolsDict: {},
      liveConnectConfig: {},
    };

    for await (const _ of AGENT_TRANSFER_LLM_REQUEST_PROCESSOR.runAsync(
      invocationContext,
      llmRequest,
    )) {
      // Do nothing
    }

    expect(llmRequest.config?.systemInstruction).toContain(
      'Agent name: parent_agent',
    );
  });

  it('should include peer agents if allowed', async () => {
    const agent = new LlmAgent({
      name: 'test_agent',
      model: 'gemini-2.5-flash',
      disallowTransferToPeers: false,
    });
    const peerAgent = new LlmAgent({
      name: 'peer_agent',
      model: 'gemini-2.5-flash',
      description: 'Peer agent',
    });
    new LlmAgent({
      name: 'parent_agent',
      model: 'gemini-2.5-flash',
      subAgents: [agent, peerAgent],
    });

    const invocationContext = createMockInvocationContext(agent);
    const llmRequest: LlmRequest = {
      contents: [],
      toolsDict: {},
      liveConnectConfig: {},
    };

    for await (const _ of AGENT_TRANSFER_LLM_REQUEST_PROCESSOR.runAsync(
      invocationContext,
      llmRequest,
    )) {
      // Do nothing
    }

    expect(llmRequest.config?.systemInstruction).toContain(
      'Agent name: peer_agent',
    );
  });

  it('should execute transfer_to_agent tool successfully', async () => {
    const subAgent = new LlmAgent({
      name: 'sub_agent',
      model: 'gemini-2.5-flash',
      description: 'Answers sub questions',
    });
    const agent = new LlmAgent({
      name: 'root_agent',
      model: 'gemini-2.5-flash',
      subAgents: [subAgent],
    });

    const invocationContext = createMockInvocationContext(agent);
    const llmRequest: LlmRequest = {
      contents: [],
      toolsDict: {},
      liveConnectConfig: {},
    };

    for await (const _ of AGENT_TRANSFER_LLM_REQUEST_PROCESSOR.runAsync(
      invocationContext,
      llmRequest,
    )) {
      // Do nothing
    }

    const tool = llmRequest.toolsDict['transfer_to_agent'];
    expect(tool).toBeDefined();

    const toolContext = new Context({invocationContext});
    const result = await tool.runAsync({
      args: {agent_name: 'sub_agent'},
      toolContext,
    });

    expect(result).toEqual('Transfer queued');
    expect(toolContext.actions.transferToAgent).toEqual('sub_agent');
  });

  it('declares agent_name as an enum of the reachable agents', async () => {
    const agent = new LlmAgent({
      name: 'root_agent',
      model: 'gemini-2.5-flash',
      subAgents: [
        new LlmAgent({name: 'sub_a', model: 'gemini-2.5-flash'}),
        new LlmAgent({name: 'sub_b', model: 'gemini-2.5-flash'}),
      ],
    });

    const llmRequest: LlmRequest = {
      contents: [],
      toolsDict: {},
      liveConnectConfig: {},
    };
    for await (const _ of AGENT_TRANSFER_LLM_REQUEST_PROCESSOR.runAsync(
      createMockInvocationContext(agent),
      llmRequest,
    )) {
      // Do nothing
    }

    const declaration = (
      llmRequest.config?.tools as Array<{
        functionDeclarations?: Array<{
          name?: string;
          parameters?: {properties?: Record<string, {enum?: string[]}>};
        }>;
      }>
    )?.[0];
    const transfer = declaration?.functionDeclarations?.find(
      (d) => d.name === 'transfer_to_agent',
    );

    // `agent_name`, not `agentName`: this is the wire format adk-python uses,
    // and it is what ends up in persisted events.
    expect(transfer?.parameters?.properties?.['agent_name']?.enum).toEqual([
      'sub_a',
      'sub_b',
    ]);
  });

  it('rejects a transfer to an agent that is not reachable', async () => {
    const agent = new LlmAgent({
      name: 'root_agent',
      model: 'gemini-2.5-flash',
      subAgents: [new LlmAgent({name: 'sub_agent', model: 'gemini-2.5-flash'})],
    });

    const invocationContext = createMockInvocationContext(agent);
    const llmRequest: LlmRequest = {
      contents: [],
      toolsDict: {},
      liveConnectConfig: {},
    };
    for await (const _ of AGENT_TRANSFER_LLM_REQUEST_PROCESSOR.runAsync(
      invocationContext,
      llmRequest,
    )) {
      // Do nothing
    }

    const toolContext = new Context({invocationContext});
    // A hallucinated target must not reach `transferToAgent`. The throw is
    // caught by the function-call runner and handed back to the model as a
    // tool error, so the run continues and the model can pick a real agent.
    await expect(
      llmRequest.toolsDict['transfer_to_agent'].runAsync({
        args: {agent_name: 'no_such_agent'},
        toolContext,
      }),
    ).rejects.toThrow();
    expect(toolContext.actions.transferToAgent).toBeUndefined();
  });

  it('identifies processors via isAgentTransferLlmRequestProcessor and resolves transfer targets', () => {
    expect(
      isAgentTransferLlmRequestProcessor(AGENT_TRANSFER_LLM_REQUEST_PROCESSOR),
    ).toBe(true);
    expect(isAgentTransferLlmRequestProcessor({})).toBe(false);
    expect(isAgentTransferLlmRequestProcessor(null)).toBe(false);

    const isolatedAgent = new LlmAgent({
      name: 'isolatedAgent',
      model: 'gemini-2.5-flash',
      disallowTransferToParent: true,
      disallowTransferToPeers: true,
    });
    expect(getTransferTargets(isolatedAgent)).toEqual([]);
    expect(hasTransferTargets(isolatedAgent)).toBe(false);

    const childAgent = new LlmAgent({
      name: 'childAgent',
      model: 'gemini-2.5-flash',
    });
    const parentAgent = new LlmAgent({
      name: 'parentAgent',
      model: 'gemini-2.5-flash',
      subAgents: [childAgent],
    });
    expect(getTransferTargets(parentAgent)).toEqual([childAgent]);
    expect(hasTransferTargets(parentAgent)).toBe(true);
  });

  it('includes sorted backticked available agent names in the NOTE paragraph across sub-agents, parent, and peers', async () => {
    const zAgent = new LlmAgent({
      name: 'zAgent',
      model: 'gemini-flash-latest',
      description: 'Last agent',
    });
    const aAgent = new LlmAgent({
      name: 'aAgent',
      model: 'gemini-flash-latest',
      description: 'First agent',
    });
    const mAgent = new LlmAgent({
      name: 'mAgent',
      model: 'gemini-flash-latest',
      description: 'Middle agent',
    });
    const peerAgent = new LlmAgent({
      name: 'peerAgent',
      model: 'gemini-flash-latest',
      description: 'Peer agent',
    });
    const mainAgent = new LlmAgent({
      name: 'mainAgent',
      model: 'gemini-flash-latest',
      subAgents: [zAgent, aAgent, mAgent],
      description: 'Main coordinating agent',
    });
    const parent = new LlmAgent({
      name: 'parentAgent',
      model: 'gemini-flash-latest',
      subAgents: [mainAgent, peerAgent],
      description: 'Parent agent',
    });
    expect(mainAgent.parentAgent).toBe(parent);

    const llmRequest: LlmRequest = {
      contents: [],
      toolsDict: {},
      liveConnectConfig: {},
    };
    for await (const _ of AGENT_TRANSFER_LLM_REQUEST_PROCESSOR.runAsync(
      createMockInvocationContext(mainAgent),
      llmRequest,
    )) {
      // Do nothing
    }

    const instructions = llmRequest.config?.systemInstruction;
    expect(instructions).toContain(
      '**NOTE**: the only available agents for `transfer_to_agent` function are\n`aAgent`, `mAgent`, `parentAgent`, `peerAgent`, `zAgent`.',
    );
    expect(instructions).toContain(
      'If neither you nor the other agents are best for the question, transfer to your parent agent parentAgent.',
    );
  });

  it('includes the available-agents NOTE without parent instructions when the agent has no parent', async () => {
    const mainAgent = new LlmAgent({
      name: 'mainAgent',
      model: 'gemini-flash-latest',
      subAgents: [
        new LlmAgent({
          name: 'betaAgent',
          model: 'gemini-flash-latest',
          description: 'Beta sub-agent',
        }),
        new LlmAgent({
          name: 'alphaAgent',
          model: 'gemini-flash-latest',
          description: 'Alpha sub-agent',
        }),
      ],
      description: 'Main agent without parent',
    });

    const llmRequest: LlmRequest = {
      contents: [],
      toolsDict: {},
      liveConnectConfig: {},
    };
    for await (const _ of AGENT_TRANSFER_LLM_REQUEST_PROCESSOR.runAsync(
      createMockInvocationContext(mainAgent),
      llmRequest,
    )) {
      // Do nothing
    }

    const instructions = llmRequest.config?.systemInstruction;
    expect(instructions).toContain(
      '**NOTE**: the only available agents for `transfer_to_agent` function are\n`alphaAgent`, `betaAgent`.',
    );
    expect(instructions).not.toContain('transfer to your parent agent');
  });

  it('uses the concise parent transfer instruction when a parent agent is reachable', async () => {
    const subAgent = new LlmAgent({
      name: 'subAgent',
      model: 'gemini-flash-latest',
      description: 'Sub agent',
    });
    const mainAgent = new LlmAgent({
      name: 'mainAgent',
      model: 'gemini-flash-latest',
      subAgents: [subAgent],
      description: 'Main agent with parent',
    });
    new LlmAgent({
      name: 'parentAgent',
      model: 'gemini-flash-latest',
      subAgents: [mainAgent],
      description: 'Parent agent',
    });

    const llmRequest: LlmRequest = {
      contents: [],
      toolsDict: {},
      liveConnectConfig: {},
    };
    for await (const _ of AGENT_TRANSFER_LLM_REQUEST_PROCESSOR.runAsync(
      createMockInvocationContext(mainAgent),
      llmRequest,
    )) {
      // Do nothing
    }

    const expected = `
You have a list of other agents to transfer to:


Agent name: subAgent
Agent description: Sub agent


Agent name: parentAgent
Agent description: Parent agent


If you are the best to answer the question according to your description, you
can answer it.

If another agent is better for answering the question according to its
description, call \`transfer_to_agent\` function to transfer the
question to that agent. When transferring, do not generate any text other than
the function call.

**NOTE**: the only available agents for \`transfer_to_agent\` function are
\`parentAgent\`, \`subAgent\`.

If neither you nor the other agents are best for the question, transfer to your parent agent parentAgent.
`;
    expect(llmRequest.config?.systemInstruction).toContain(expected);
  });

  it('omits parent transfer instructions when the parent agent is not an LlmAgent', async () => {
    const subAgent = new LlmAgent({
      name: 'subAgent',
      model: 'gemini-flash-latest',
      description: 'Sub agent',
    });
    const mainAgent = new LlmAgent({
      name: 'mainAgent',
      model: 'gemini-flash-latest',
      subAgents: [subAgent],
      description: 'Main agent under a non-LLM parent',
    });
    new MockRootAgent('workflowParent', 'Workflow parent', [mainAgent]);

    const llmRequest: LlmRequest = {
      contents: [],
      toolsDict: {},
      liveConnectConfig: {},
    };
    for await (const _ of AGENT_TRANSFER_LLM_REQUEST_PROCESSOR.runAsync(
      createMockInvocationContext(mainAgent),
      llmRequest,
    )) {
      // Do nothing
    }

    const instructions = llmRequest.config?.systemInstruction;
    expect(instructions).toContain(
      '**NOTE**: the only available agents for `transfer_to_agent` function are\n`subAgent`.',
    );
    expect(instructions).not.toContain('transfer to your parent agent');
    expect(instructions).not.toContain('workflowParent');
  });

  it('adds neither NOTE nor transfer instructions when there are no transfer targets', async () => {
    const isolatedAgent = new LlmAgent({
      name: 'isolatedAgent',
      model: 'gemini-flash-latest',
      description: 'Isolated agent',
    });
    const llmRequest: LlmRequest = {
      contents: [],
      toolsDict: {},
      liveConnectConfig: {},
      config: {systemInstruction: 'Stay focused.'},
    };

    for await (const _ of AGENT_TRANSFER_LLM_REQUEST_PROCESSOR.runAsync(
      createMockInvocationContext(isolatedAgent),
      llmRequest,
    )) {
      // Do nothing
    }

    expect(llmRequest.config?.systemInstruction).toBe('Stay focused.');
    expect(llmRequest.config?.systemInstruction).not.toContain('**NOTE**:');
    expect(llmRequest.config?.systemInstruction).not.toContain(
      'transfer_to_agent',
    );
    expect(llmRequest.toolsDict['transfer_to_agent']).toBeUndefined();
  });

  it('builds a transfer_to_agent tool that queues valid transfers and rejects empty targets, missing toolContext, or unknown targets', async () => {
    expect(() => buildTransferTool([])).toThrow(
      'transferTargets must contain at least one agent.',
    );

    const alphaAgent = new LlmAgent({
      name: 'alphaAgent',
      model: 'gemini-flash-latest',
    });
    const betaAgent = new LlmAgent({
      name: 'betaAgent',
      model: 'gemini-flash-latest',
    });
    const agent = new LlmAgent({
      name: 'rootAgent',
      model: 'gemini-flash-latest',
    });
    const invocationContext = createMockInvocationContext(agent);
    const toolContext = new Context({invocationContext});
    const tool = buildTransferTool([alphaAgent, betaAgent]);

    expect(isTransferToAgentTool(tool)).toBe(true);
    expect(tool.name).toBe('transfer_to_agent');
    expect(
      await tool.runAsync({args: {agent_name: 'betaAgent'}, toolContext}),
    ).toBe('Transfer queued');
    expect(toolContext.actions.transferToAgent).toBe('betaAgent');

    await expect(
      tool.runAsync({args: {agent_name: 'gammaAgent'}, toolContext}),
    ).rejects.toThrow();

    const missingContextCall: Promise<unknown> = Reflect.apply(
      tool.runAsync,
      tool,
      [{args: {agent_name: 'alphaAgent'}}],
    );
    await expect(missingContextCall).rejects.toThrow(
      'toolContext is required.',
    );
  });

  describe('built-in search tool compatibility', () => {
    function createLlmRequest(
      model?: string,
      systemInstruction?: string,
    ): LlmRequest {
      return {
        model,
        contents: [],
        toolsDict: {},
        liveConnectConfig: {},
        ...(systemInstruction !== undefined
          ? {config: {systemInstruction}}
          : {}),
      };
    }

    async function runTransfer(
      agent: BaseAgent,
      llmRequest: LlmRequest,
    ): Promise<LlmRequest> {
      for await (const _ of AGENT_TRANSFER_LLM_REQUEST_PROCESSOR.runAsync(
        createMockInvocationContext(agent),
        llmRequest,
      )) {
        // Do nothing
      }
      return llmRequest;
    }

    function runTransferWithTools({
      model,
      tools,
      llmRequest = createLlmRequest(model),
    }: {
      model?: string;
      tools: BaseTool[];
      llmRequest?: LlmRequest;
    }): Promise<LlmRequest> {
      const rootAgent = new LlmAgent({
        name: 'rootAgent',
        model,
        tools,
        subAgents: [
          new LlmAgent({
            name: 'subAgent',
            description: 'Sub agent',
            model,
          }),
        ],
      });
      return runTransfer(rootAgent, llmRequest);
    }

    it.each([
      {
        model: 'gemini-2.5-flash',
        toolName: 'GoogleSearchTool',
        createTool: () => new GoogleSearchTool(),
        guidance: 'bypassMultiToolsLimit: true',
      },
      {
        model: 'gemini-pro',
        toolName: 'VertexAiSearchTool',
        createTool: () =>
          new VertexAiSearchTool({dataStoreId: 'test-datastore'}),
        guidance: 'bypassMultiToolsLimit: true',
      },
      {
        model: 'gemini-2.5-flash',
        toolName: 'EnterpriseWebSearchTool',
        createTool: () => new EnterpriseWebSearchTool(),
        guidance: 'move EnterpriseWebSearchTool into a sub-agent',
      },
      {
        model: undefined,
        toolName: 'GoogleSearchTool',
        createTool: () => new GoogleSearchTool(),
        guidance: 'bypassMultiToolsLimit: true',
      },
    ])(
      'throws for $model with $toolName when sub-agents are present',
      async ({model, toolName, createTool, guidance}) => {
        const llmRequest = createLlmRequest(model);

        await expect(
          runTransferWithTools({model, tools: [createTool()], llmRequest}),
        ).rejects.toThrow(
          new RegExp(
            `Agent 'rootAgent'.*${toolName}.*Gemini 3\\+.*${guidance}`,
          ),
        );
        expect(llmRequest.toolsDict['transfer_to_agent']).toBeUndefined();
        expect(llmRequest.config?.systemInstruction).toBeUndefined();
      },
    );

    it.each([
      {
        model: 'gemini-2.5-flash',
        toolName: 'bypassed GoogleSearchTool',
        createTool: () => new GoogleSearchTool({bypassMultiToolsLimit: true}),
      },
      {
        model: 'gemini-pro',
        toolName: 'bypassed VertexAiSearchTool',
        createTool: () =>
          new VertexAiSearchTool({
            dataStoreId: 'test-datastore',
            bypassMultiToolsLimit: true,
          }),
      },
      {
        model: 'gemini-3-flash-preview',
        toolName: 'GoogleSearchTool',
        createTool: () => new GoogleSearchTool(),
      },
      {
        model: 'gemini-4-flash',
        toolName: 'VertexAiSearchTool',
        createTool: () =>
          new VertexAiSearchTool({dataStoreId: 'test-datastore'}),
      },
      {
        model: 'gemini-flash-latest',
        toolName: 'EnterpriseWebSearchTool',
        createTool: () => new EnterpriseWebSearchTool(),
      },
    ])(
      'allows sub-agent transfer on $model with $toolName',
      async ({model, createTool}) => {
        const llmRequest = await runTransferWithTools({
          model,
          tools: [createTool()],
        });

        expect(llmRequest.toolsDict['transfer_to_agent']).toBeDefined();
        expect(llmRequest.config?.systemInstruction).toContain(
          'Agent name: subAgent',
        );
      },
    );

    it.each([
      {
        toolName: 'GoogleSearchTool',
        createTool: () => new GoogleSearchTool(),
      },
      {
        toolName: 'VertexAiSearchTool',
        createTool: () =>
          new VertexAiSearchTool({dataStoreId: 'test-datastore'}),
      },
      {
        toolName: 'EnterpriseWebSearchTool',
        createTool: () => new EnterpriseWebSearchTool(),
      },
    ])(
      'skips transfer_to_agent silently on gemini-2.5-flash for a leaf sub-agent using $toolName',
      async ({createTool}) => {
        const searchSubAgent = new LlmAgent({
          name: 'searchSubAgent',
          model: 'gemini-2.5-flash',
          tools: [createTool()],
        });
        new LlmAgent({
          name: 'parentAgent',
          model: 'gemini-2.5-flash',
          subAgents: [
            searchSubAgent,
            new LlmAgent({name: 'peerAgent', model: 'gemini-2.5-flash'}),
          ],
        });

        expect(getTransferTargets(searchSubAgent)).toHaveLength(2);

        const llmRequest = await runTransfer(
          searchSubAgent,
          createLlmRequest('gemini-2.5-flash', 'Stay focused.'),
        );

        expect(llmRequest.toolsDict['transfer_to_agent']).toBeUndefined();
        expect(llmRequest.config?.tools).toBeUndefined();
        expect(llmRequest.config?.systemInstruction).toBe('Stay focused.');
      },
    );

    it('throws for a middle-tier agent on gemini-2.5-flash with both a parent and a direct sub-agent', async () => {
      const middleAgent = new LlmAgent({
        name: 'middleAgent',
        model: 'gemini-2.5-flash',
        tools: [new GoogleSearchTool()],
        subAgents: [
          new LlmAgent({name: 'subAgent', model: 'gemini-2.5-flash'}),
        ],
      });
      new LlmAgent({
        name: 'parentAgent',
        model: 'gemini-2.5-flash',
        subAgents: [middleAgent],
      });
      const llmRequest = createLlmRequest('gemini-2.5-flash');

      await expect(runTransfer(middleAgent, llmRequest)).rejects.toThrow(
        /Agent 'middleAgent'.*GoogleSearchTool/,
      );
      expect(llmRequest.toolsDict['transfer_to_agent']).toBeUndefined();
    });

    it('throws when a bypassed search tool is paired with EnterpriseWebSearchTool on gemini-2.5-flash', async () => {
      const llmRequest = createLlmRequest('gemini-2.5-flash');

      await expect(
        runTransferWithTools({
          model: 'gemini-2.5-flash',
          tools: [
            new GoogleSearchTool({bypassMultiToolsLimit: true}),
            new EnterpriseWebSearchTool(),
          ],
          llmRequest,
        }),
      ).rejects.toThrow(/Agent 'rootAgent'.*EnterpriseWebSearchTool/);
      expect(llmRequest.toolsDict['transfer_to_agent']).toBeUndefined();
    });
  });
});
