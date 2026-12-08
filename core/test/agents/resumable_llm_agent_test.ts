/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  BaseAgent,
  BaseContextCompactor,
  BaseLlm,
  BaseLlmConnection,
  BaseLlmRequestProcessor,
  BaseTool,
  BaseToolset,
  CONTENT_REQUEST_PROCESSOR,
  CONTEXT_CACHE_REQUEST_PROCESSOR,
  createBaseAgentState,
  createContextCacheConfig,
  createEvent,
  createEventActions,
  createResumabilityConfig,
  createRunConfig,
  createSequentialAgentState,
  createSession,
  Event,
  FunctionTool,
  InMemoryRunner,
  InMemorySessionService,
  InvocationContext,
  LlmAgent,
  LlmRequest,
  LlmResponse,
  node,
  NodeContext,
  NodeTool,
  ParallelAgent,
  PluginManager,
  REQUEST_CONFIRMATION_FUNCTION_CALL_NAME,
  REQUEST_INPUT_FUNCTION_CALL_NAME,
  RequestInput,
  SequentialAgent,
  START,
  Workflow,
} from '@google/adk';
import {Part} from '@google/genai';
import {afterEach, describe, expect, it, vi} from 'vitest';
import {z} from 'zod';

class ScriptedLlm extends BaseLlm {
  private readonly responses: LlmResponse[];
  private callIndex = 0;

  constructor(partsList: Array<Part | string>) {
    super({model: 'scripted-resumable-llm'});
    this.responses = partsList.map((item) => ({
      content: {
        role: 'model',
        parts: [typeof item === 'string' ? {text: item} : item],
      },
    }));
  }

  override async *generateContentAsync(
    _llmRequest: LlmRequest,
  ): AsyncGenerator<LlmResponse, void, void> {
    const response = this.responses[this.callIndex];
    this.callIndex += 1;
    if (!response) {
      throw new Error(
        `ScriptedLlm exhausted after ${this.responses.length} call(s).`,
      );
    }
    yield response;
  }

  override async connect(): Promise<BaseLlmConnection> {
    throw new Error('Live connection is not supported in ScriptedLlm.');
  }
}

function transferCallPart(agentName: string): Part {
  return {
    functionCall: {
      id: `transfer-${agentName}`,
      name: 'transfer_to_agent',
      args: {agent_name: agentName},
    },
  };
}

function transferResponsePart(): Part {
  return {
    functionResponse: {
      id: 'transfer-resp',
      name: 'transfer_to_agent',
      response: {result: null},
    },
  };
}

function toolCallPart(toolName: string): Part {
  return {
    functionCall: {
      id: `${toolName}-id`,
      name: toolName,
      args: {},
    },
  };
}

function toolResponsePart(toolName: string): Part {
  return {
    functionResponse: {
      id: `${toolName}-id`,
      name: toolName,
      response: {result: 'ok'},
    },
  };
}

async function createResumableInvocationContext(
  agent: BaseAgent,
  pastEvents: Event[],
  invocationId = 'test-invocation',
): Promise<InvocationContext> {
  const sessionService = new InMemorySessionService();
  const session = await sessionService.createSession({
    appName: 'test-app',
    userId: 'test-user',
  });
  for (const event of pastEvents) {
    await sessionService.appendEvent({session, event});
  }
  return new InvocationContext({
    invocationId,
    agent,
    session,
    sessionService,
    pluginManager: new PluginManager(),
    resumabilityConfig: createResumabilityConfig({isResumable: true}),
    runConfig: createRunConfig(),
  });
}

async function resumeAndCollect(
  agent: BaseAgent,
  ctx: InvocationContext,
): Promise<Event[]> {
  const collected: Event[] = [];
  for await (const event of agent.runAsync(ctx)) {
    if (ctx.sessionService) {
      await ctx.sessionService.appendEvent({session: ctx.session, event});
    }
    collected.push(event);
  }
  return collected;
}

type SimplifiedEvent = {
  author: string | undefined;
  text?: string;
  functionCallName?: string;
  functionResponseName?: string;
  endOfAgent?: boolean;
};

function simplifyEvents(events: Event[]): SimplifiedEvent[] {
  return events
    .filter(
      (event) =>
        event.actions.endOfAgent ||
        (event.content?.parts !== undefined && event.content.parts.length > 0),
    )
    .map((event) => {
      const part = event.content?.parts?.[0];
      return {
        author: event.author,
        ...(part?.text !== undefined ? {text: part.text} : {}),
        ...(part?.functionCall?.name !== undefined
          ? {functionCallName: part.functionCall.name}
          : {}),
        ...(part?.functionResponse?.name !== undefined
          ? {functionResponseName: part.functionResponse.name}
          : {}),
        ...(event.actions.endOfAgent ? {endOfAgent: true} : {}),
      };
    });
}

describe('Resumable LlmAgent', () => {
  it('resumes the target sub-agent directly from a transfer response event', async () => {
    const subAgent1 = new LlmAgent({
      name: 'subAgent1',
      model: new ScriptedLlm(['response from subAgent1']),
    });
    const rootAgent = new LlmAgent({
      name: 'rootAgent',
      model: new ScriptedLlm(['response from root']),
      subAgents: [subAgent1],
    });
    const pastEvents = [
      createEvent({
        author: 'rootAgent',
        invocationId: 'test-invocation',
        content: {role: 'model', parts: [transferResponsePart()]},
        actions: createEventActions({transferToAgent: 'subAgent1'}),
      }),
    ];
    const ctx = await createResumableInvocationContext(rootAgent, pastEvents);
    ctx.agentStates[rootAgent.name] = createBaseAgentState();

    const events = await resumeAndCollect(rootAgent, ctx);
    expect(simplifyEvents(events)).toEqual([
      {author: 'subAgent1', text: 'response from subAgent1'},
      {author: 'subAgent1', endOfAgent: true},
      {author: 'rootAgent', endOfAgent: true},
    ]);
  });

  it('continues on the current agent when no transfer occurred after a model response', async () => {
    const rootAgent = new LlmAgent({
      name: 'rootAgent',
      model: new ScriptedLlm(['second response from root']),
    });
    const pastEvents = [
      createEvent({
        author: 'rootAgent',
        invocationId: 'test-invocation',
        content: {role: 'model', parts: [{text: 'initial response from root'}]},
      }),
    ];
    const ctx = await createResumableInvocationContext(rootAgent, pastEvents);
    ctx.agentStates[rootAgent.name] = createBaseAgentState();

    const events = await resumeAndCollect(rootAgent, ctx);
    expect(simplifyEvents(events)).toEqual([
      {author: 'rootAgent', text: 'second response from root'},
      {author: 'rootAgent', endOfAgent: true},
    ]);
  });

  it('continues on the current agent after a self-authored tool response', async () => {
    const someTool = new FunctionTool({
      name: 'someTool',
      description: 'Runs a simple tool.',
      execute: async () => ({result: 'ok'}),
    });
    const rootAgent = new LlmAgent({
      name: 'rootAgent',
      model: new ScriptedLlm(['response after tool call']),
      tools: [someTool],
    });
    const pastEvents = [
      createEvent({
        author: 'rootAgent',
        invocationId: 'test-invocation',
        content: {role: 'model', parts: [toolCallPart('someTool')]},
      }),
      createEvent({
        author: 'rootAgent',
        invocationId: 'test-invocation',
        content: {role: 'user', parts: [toolResponsePart('someTool')]},
      }),
    ];
    const ctx = await createResumableInvocationContext(rootAgent, pastEvents);
    ctx.agentStates[rootAgent.name] = createBaseAgentState();

    const events = await resumeAndCollect(rootAgent, ctx);
    expect(simplifyEvents(events)).toEqual([
      {author: 'rootAgent', text: 'response after tool call'},
      {author: 'rootAgent', endOfAgent: true},
    ]);
  });

  it('resumes rootAgent when the user provides a functionResponse to rootAgent call', async () => {
    const someTool = new FunctionTool({
      name: 'someTool',
      description: 'Root tool.',
      execute: async () => ({result: 'ok'}),
    });
    const subTool = new FunctionTool({
      name: 'subAgentTool',
      description: 'Sub tool.',
      execute: async () => ({result: 'ok'}),
    });
    const subAgent1 = new LlmAgent({
      name: 'subAgent1',
      model: new ScriptedLlm(['response from subAgent1 after tool call']),
      tools: [subTool],
    });
    const rootAgent = new LlmAgent({
      name: 'rootAgent',
      model: new ScriptedLlm(['response from root after tool call']),
      subAgents: [subAgent1],
      tools: [someTool],
    });
    const pastEvents = [
      createEvent({
        author: 'rootAgent',
        invocationId: 'test-invocation',
        actions: createEventActions({transferToAgent: 'subAgent1'}),
      }),
      createEvent({
        author: 'rootAgent',
        invocationId: 'test-invocation',
        content: {role: 'model', parts: [transferCallPart('subAgent1')]},
      }),
      createEvent({
        author: 'rootAgent',
        invocationId: 'test-invocation',
        content: {role: 'user', parts: [transferResponsePart()]},
        actions: createEventActions({transferToAgent: 'subAgent1'}),
      }),
      createEvent({
        author: 'rootAgent',
        invocationId: 'test-invocation',
        content: {role: 'model', parts: [toolCallPart('someTool')]},
      }),
      createEvent({
        author: 'subAgent1',
        invocationId: 'test-invocation',
        content: {role: 'model', parts: [toolCallPart('subAgentTool')]},
      }),
      createEvent({
        author: 'user',
        invocationId: 'test-invocation',
        content: {role: 'user', parts: [toolResponsePart('someTool')]},
      }),
    ];
    const ctx = await createResumableInvocationContext(rootAgent, pastEvents);
    ctx.agentStates[rootAgent.name] = createBaseAgentState();
    ctx.agentStates[subAgent1.name] = createBaseAgentState();

    const events = await resumeAndCollect(rootAgent, ctx);
    expect(simplifyEvents(events)).toEqual([
      {author: 'rootAgent', text: 'response from root after tool call'},
      {author: 'rootAgent', endOfAgent: true},
    ]);
  });

  it('resumes subAgent1 when the user provides a functionResponse to subAgent1 call', async () => {
    const subTool = new FunctionTool({
      name: 'subAgentTool',
      description: 'Sub tool.',
      execute: async () => ({result: 'ok'}),
    });
    const subAgent1 = new LlmAgent({
      name: 'subAgent1',
      model: new ScriptedLlm(['response from subAgent1 after tool call']),
      tools: [subTool],
    });
    const rootAgent = new LlmAgent({
      name: 'rootAgent',
      model: new ScriptedLlm(['response from root after tool call']),
      subAgents: [subAgent1],
    });
    const pastEvents = [
      createEvent({
        author: 'rootAgent',
        invocationId: 'test-invocation',
        actions: createEventActions({transferToAgent: 'subAgent1'}),
      }),
      createEvent({
        author: 'rootAgent',
        invocationId: 'test-invocation',
        content: {role: 'model', parts: [transferCallPart('subAgent1')]},
      }),
      createEvent({
        author: 'rootAgent',
        invocationId: 'test-invocation',
        content: {role: 'user', parts: [transferResponsePart()]},
        actions: createEventActions({transferToAgent: 'subAgent1'}),
      }),
      createEvent({
        author: 'subAgent1',
        invocationId: 'test-invocation',
        content: {role: 'model', parts: [toolCallPart('subAgentTool')]},
      }),
      createEvent({
        author: 'user',
        invocationId: 'test-invocation',
        content: {role: 'user', parts: [toolResponsePart('subAgentTool')]},
      }),
    ];
    const ctx = await createResumableInvocationContext(rootAgent, pastEvents);
    ctx.agentStates[rootAgent.name] = createBaseAgentState();
    ctx.agentStates[subAgent1.name] = createBaseAgentState();

    const events = await resumeAndCollect(rootAgent, ctx);
    expect(simplifyEvents(events)).toEqual([
      {
        author: 'subAgent1',
        text: 'response from subAgent1 after tool call',
      },
      {author: 'subAgent1', endOfAgent: true},
      {author: 'rootAgent', endOfAgent: true},
    ]);
  });

  it('routes follow-up runner turns to sub-agent after transfer and emits endOfAgent checkpoints', async () => {
    const subAgent1 = new LlmAgent({
      name: 'subAgent1',
      model: new ScriptedLlm([
        'response from subAgent1',
        'second response from subAgent1',
      ]),
    });
    const rootAgent = new LlmAgent({
      name: 'rootAgent',
      model: new ScriptedLlm([transferCallPart('subAgent1')]),
      subAgents: [subAgent1],
    });
    const runner = new InMemoryRunner({
      appName: 'resumableRunnerTransferApp',
      agent: rootAgent,
      resumabilityConfig: createResumabilityConfig({isResumable: true}),
    });
    const session = await runner.sessionService.createSession({
      appName: 'resumableRunnerTransferApp',
      userId: 'user-1',
    });

    const turn1Events: Event[] = [];
    for await (const event of runner.runAsync({
      userId: session.userId,
      sessionId: session.id,
      newMessage: {role: 'user', parts: [{text: 'turn 1'}]},
    })) {
      turn1Events.push(event);
    }

    expect(simplifyEvents(turn1Events)).toEqual([
      {author: 'rootAgent', functionCallName: 'transfer_to_agent'},
      {author: 'rootAgent', functionResponseName: 'transfer_to_agent'},
      {author: 'subAgent1', text: 'response from subAgent1'},
      {author: 'subAgent1', endOfAgent: true},
      {author: 'rootAgent', endOfAgent: true},
    ]);

    const turn2Events: Event[] = [];
    for await (const event of runner.runAsync({
      userId: session.userId,
      sessionId: session.id,
      newMessage: {role: 'user', parts: [{text: 'turn 2'}]},
    })) {
      turn2Events.push(event);
    }

    expect(simplifyEvents(turn2Events)).toEqual([
      {author: 'subAgent1', text: 'second response from subAgent1'},
      {author: 'subAgent1', endOfAgent: true},
    ]);
  });

  it('preserves active sub-agent routing across multi-turn tool calls in InMemoryRunner', async () => {
    const subTool = new FunctionTool({
      name: 'subAgentTool',
      description: 'Sub tool.',
      execute: async () => ({result: 'ok'}),
    });
    const subAgent1 = new LlmAgent({
      name: 'subAgent1',
      model: new ScriptedLlm([
        toolCallPart('subAgentTool'),
        'response from subAgent1 after tool',
        'follow-up from subAgent1',
      ]),
      tools: [subTool],
    });
    const rootAgent = new LlmAgent({
      name: 'rootAgent',
      model: new ScriptedLlm([transferCallPart('subAgent1')]),
      subAgents: [subAgent1],
    });
    const runner = new InMemoryRunner({
      appName: 'resumableRunnerSubtoolApp',
      agent: rootAgent,
      resumabilityConfig: createResumabilityConfig({isResumable: true}),
    });
    const session = await runner.sessionService.createSession({
      appName: 'resumableRunnerSubtoolApp',
      userId: 'user-1',
    });

    const turn1Events: Event[] = [];
    for await (const event of runner.runAsync({
      userId: session.userId,
      sessionId: session.id,
      newMessage: {role: 'user', parts: [{text: 'start'}]},
    })) {
      turn1Events.push(event);
    }

    expect(simplifyEvents(turn1Events)).toEqual([
      {author: 'rootAgent', functionCallName: 'transfer_to_agent'},
      {author: 'rootAgent', functionResponseName: 'transfer_to_agent'},
      {author: 'subAgent1', functionCallName: 'subAgentTool'},
      {author: 'subAgent1', functionResponseName: 'subAgentTool'},
      {author: 'subAgent1', text: 'response from subAgent1 after tool'},
      {author: 'subAgent1', endOfAgent: true},
      {author: 'rootAgent', endOfAgent: true},
    ]);

    const turn2Events: Event[] = [];
    for await (const event of runner.runAsync({
      userId: session.userId,
      sessionId: session.id,
      newMessage: {role: 'user', parts: [{text: 'continue'}]},
    })) {
      turn2Events.push(event);
    }

    expect(simplifyEvents(turn2Events)).toEqual([
      {author: 'subAgent1', text: 'follow-up from subAgent1'},
      {author: 'subAgent1', endOfAgent: true},
    ]);
  });

  it('omits parent endOfAgent and restores parent state when resumed sub-agent pauses on LRO', async () => {
    class PausingSubAgent extends BaseAgent {
      protected override async *runAsyncImpl(
        context: InvocationContext,
      ): AsyncGenerator<Event, void, void> {
        yield createEvent({
          invocationId: context.invocationId,
          author: this.name,
          branch: context.branch,
          content: {
            role: 'model',
            parts: [{functionCall: {id: 'lro-sub-1', name: 'lro', args: {}}}],
          },
          longRunningToolIds: ['lro-sub-1'],
        });
      }

      protected override async *runLiveImpl(): AsyncGenerator<
        Event,
        void,
        void
      > {}
    }

    const subAgent1 = new PausingSubAgent({name: 'subAgent1'});
    const rootAgent = new LlmAgent({
      name: 'rootAgent',
      model: new ScriptedLlm([]),
      subAgents: [subAgent1],
    });
    const pastEvents = [
      createEvent({
        author: 'rootAgent',
        invocationId: 'test-invocation',
        content: {role: 'model', parts: [transferResponsePart()]},
        actions: createEventActions({transferToAgent: 'subAgent1'}),
      }),
    ];
    const ctx = await createResumableInvocationContext(rootAgent, pastEvents);
    ctx.agentStates[rootAgent.name] = {resumedMarker: 'keep-me'};

    const events: Event[] = [];
    for await (const event of rootAgent.runAsync(ctx)) {
      events.push(event);
    }

    expect(events.some((e) => (e.longRunningToolIds?.length ?? 0) > 0)).toBe(
      true,
    );
    expect(events.some((e) => e.actions.endOfAgent)).toBe(false);
    expect(ctx.agentStates[rootAgent.name]).toEqual({resumedMarker: 'keep-me'});
    expect(ctx.endOfAgents[rootAgent.name]).toBe(false);
  });

  it('prefers declared transfer targets over same-named agents elsewhere in the tree', async () => {
    let unrelatedRan = false;
    class ThrowingAgent extends BaseAgent {
      protected override async *runAsyncImpl(): AsyncGenerator<
        Event,
        void,
        void
      > {
        unrelatedRan = true;
        yield* [];
        throw new Error('Unrelated branch agent should not be called.');
      }

      protected override async *runLiveImpl(): AsyncGenerator<
        Event,
        void,
        void
      > {}
    }

    const undeclared = new ThrowingAgent({name: 'sharedName'});
    const otherBranch = new LlmAgent({
      name: 'otherBranch',
      subAgents: [undeclared],
    });
    const declared = new LlmAgent({
      name: 'sharedName',
      model: new ScriptedLlm(['response from declared target']),
    });
    const caller = new LlmAgent({
      name: 'caller',
      model: new ScriptedLlm(['caller model fallback']),
      subAgents: [declared],
      disallowTransferToParent: true,
      disallowTransferToPeers: true,
    });
    const rootAgent = new LlmAgent({
      name: 'rootAgent',
      model: new ScriptedLlm([]),
      subAgents: [otherBranch, caller],
    });
    const pastEvents = [
      createEvent({
        author: 'caller',
        invocationId: 'inv-shared',
        content: {role: 'model', parts: [transferResponsePart()]},
        actions: createEventActions({transferToAgent: 'sharedName'}),
      }),
    ];
    const ctx = await createResumableInvocationContext(
      rootAgent,
      pastEvents,
      'inv-shared',
    );
    ctx.agentStates[caller.name] = createBaseAgentState();

    const events = await resumeAndCollect(caller, ctx);
    expect(unrelatedRan).toBe(false);
    expect(simplifyEvents(events)).toEqual([
      {author: 'sharedName', text: 'response from declared target'},
      {author: 'sharedName', endOfAgent: true},
      {author: 'caller', endOfAgent: true},
    ]);
  });

  it('allows a resumed sub-agent to transfer back to the parent without re-entering delegation or duplicating endOfAgent', async () => {
    const subAgent = new LlmAgent({
      name: 'subAgent1',
      model: new ScriptedLlm([transferCallPart('parentAgent')]),
    });
    const parentAgent = new LlmAgent({
      name: 'parentAgent',
      model: new ScriptedLlm(['parent handled control back']),
      subAgents: [subAgent],
    });
    const pastEvents = [
      createEvent({
        author: 'parentAgent',
        invocationId: 'inv-transfer-back',
        content: {role: 'model', parts: [transferResponsePart()]},
        actions: createEventActions({transferToAgent: 'subAgent1'}),
      }),
    ];
    const ctx = await createResumableInvocationContext(
      parentAgent,
      pastEvents,
      'inv-transfer-back',
    );
    ctx.agentStates[parentAgent.name] = createBaseAgentState();

    const events = await resumeAndCollect(parentAgent, ctx);
    expect(simplifyEvents(events)).toEqual([
      {author: 'subAgent1', functionCallName: 'transfer_to_agent'},
      {author: 'subAgent1', functionResponseName: 'transfer_to_agent'},
      {author: 'parentAgent', text: 'parent handled control back'},
      {author: 'parentAgent', endOfAgent: true},
      {author: 'subAgent1', endOfAgent: true},
    ]);
    expect(
      events.filter((e) => e.author === 'parentAgent' && e.actions.endOfAgent),
    ).toHaveLength(1);
  });

  it('stops reverse transfer scan at incoming transfers and safely handles prototype-named agents', async () => {
    const protoNamedParent = new LlmAgent({
      name: 'toString',
      model: new ScriptedLlm(['toString final answer']),
      subAgents: [
        new LlmAgent({
          name: 'worker',
          model: new ScriptedLlm(['worker should not run']),
        }),
      ],
    });
    const incomingTransferEvents = [
      createEvent({
        author: 'toString',
        invocationId: 'inv-proto',
        content: {role: 'model', parts: [transferResponsePart()]},
        actions: createEventActions({transferToAgent: 'worker'}),
      }),
      createEvent({
        author: 'worker',
        invocationId: 'inv-proto',
        content: {role: 'model', parts: [transferResponsePart()]},
        actions: createEventActions({transferToAgent: 'toString'}),
      }),
    ];
    const ctx = await createResumableInvocationContext(
      protoNamedParent,
      incomingTransferEvents,
      'inv-proto',
    );
    ctx.agentStates[protoNamedParent.name] = createBaseAgentState();

    const events = await resumeAndCollect(protoNamedParent, ctx);
    expect(simplifyEvents(events)).toEqual([
      {author: 'toString', text: 'toString final answer'},
      {author: 'toString', endOfAgent: true},
    ]);
    expect(Object.hasOwn(ctx.endOfAgents, 'toString')).toBe(true);
    expect(ctx.endOfAgents['toString']).toBe(true);
    expect(Object.hasOwn(ctx.agentStates, 'toString')).toBe(false);
  });

  it('throws when active agent state encounters an unmatched user function response', async () => {
    const rootAgent = new LlmAgent({
      name: 'rootAgent',
      model: new ScriptedLlm(['unreachable']),
    });
    const ctx = new InvocationContext({
      invocationId: 'inv-unmatched-user',
      agent: rootAgent,
      session: createSession({
        id: 'sess-unmatched-user',
        appName: 'test-app',
        events: [
          createEvent({
            invocationId: 'inv-unmatched-user',
            author: 'user',
            content: {
              role: 'user',
              parts: [
                {
                  functionResponse: {
                    id: 'unmatched-call-1',
                    name: 'missingTool',
                    response: {},
                  },
                },
              ],
            },
          }),
        ],
      }),
      pluginManager: new PluginManager(),
      resumabilityConfig: createResumabilityConfig({isResumable: true}),
    });
    ctx.agentStates[rootAgent.name] = createBaseAgentState();

    await expect(resumeAndCollect(rootAgent, ctx)).rejects.toThrow(
      'No agent to transfer to for resuming agent from function response rootAgent',
    );
  });

  it('falls through to transfer-history scan when active agent state sees plain-text user input or contentless stateDelta events', async () => {
    const subAgent = new LlmAgent({
      name: 'subAgent',
      model: new ScriptedLlm(['subAgent handled plain reply']),
    });
    const rootAgent = new LlmAgent({
      name: 'rootAgent',
      model: new ScriptedLlm(['rootAgent handled plain reply']),
      subAgents: [subAgent],
    });

    const singleAgentCtx = await createResumableInvocationContext(
      rootAgent,
      [
        createEvent({
          invocationId: 'inv-plain-root',
          author: 'user',
          content: {role: 'user', parts: [{text: 'plain user input'}]},
        }),
        createEvent({
          invocationId: 'inv-plain-root',
          author: 'user',
          actions: createEventActions({stateDelta: {marker: 'kept'}}),
        }),
      ],
      'inv-plain-root',
    );
    singleAgentCtx.agentStates[rootAgent.name] = createBaseAgentState();

    const singleEvents = await resumeAndCollect(rootAgent, singleAgentCtx);
    expect(simplifyEvents(singleEvents)).toEqual([
      {author: 'rootAgent', text: 'rootAgent handled plain reply'},
      {author: 'rootAgent', endOfAgent: true},
    ]);

    const delegatedCtx = await createResumableInvocationContext(
      rootAgent,
      [
        createEvent({
          invocationId: 'inv-plain-delegated',
          author: 'rootAgent',
          content: {role: 'model', parts: [transferResponsePart()]},
          actions: createEventActions({transferToAgent: 'subAgent'}),
        }),
        createEvent({
          invocationId: 'inv-plain-delegated',
          author: 'user',
          content: {role: 'user', parts: [{text: 'yes'}]},
        }),
        createEvent({
          invocationId: 'inv-plain-delegated',
          author: 'user',
          actions: createEventActions({stateDelta: {audit: true}}),
        }),
      ],
      'inv-plain-delegated',
    );
    delegatedCtx.agentStates[rootAgent.name] = createBaseAgentState();
    delegatedCtx.agentStates[subAgent.name] = createBaseAgentState();

    const delegatedEvents = await resumeAndCollect(rootAgent, delegatedCtx);
    expect(simplifyEvents(delegatedEvents)).toEqual([
      {author: 'subAgent', text: 'subAgent handled plain reply'},
      {author: 'subAgent', endOfAgent: true},
      {author: 'rootAgent', endOfAgent: true},
    ]);
  });

  it('omits endOfAgent when exiting early while one of the last two events has an unresolved long-running tool call', async () => {
    class EmptyLlm extends BaseLlm {
      constructor() {
        super({model: 'empty-resumable-llm'});
      }

      override async *generateContentAsync(): AsyncGenerator<
        LlmResponse,
        void,
        void
      > {}

      override async connect(): Promise<BaseLlmConnection> {
        throw new Error('Live connection is not supported in EmptyLlm.');
      }
    }

    class EndInvocationProcessor extends BaseLlmRequestProcessor {
      // eslint-disable-next-line require-yield -- intentionally sets endInvocation without yielding events
      override async *runAsync(
        invocationContext: InvocationContext,
      ): AsyncGenerator<Event, void, void> {
        invocationContext.endInvocation = true;
      }
    }

    // Case 1: !lastEvent early exit while unresolved LRO is the last event.
    const agentAtLast = new LlmAgent({
      name: 'lroLastAgent',
      model: new EmptyLlm(),
    });
    const lroAtLastCtx = await createResumableInvocationContext(
      agentAtLast,
      [
        createEvent({
          invocationId: 'inv-lro-last',
          author: 'lroLastAgent',
          content: {
            role: 'model',
            parts: [{functionCall: {id: 'lro-1', name: 'asyncJob', args: {}}}],
          },
          longRunningToolIds: ['lro-1'],
        }),
      ],
      'inv-lro-last',
    );
    const lastEvents = await resumeAndCollect(agentAtLast, lroAtLastCtx);
    expect(lastEvents).toEqual([]);
    expect(lroAtLastCtx.endOfAgents['lroLastAgent']).toBeFalsy();

    // Case 2: endInvocation early exit while unresolved LRO is the second-to-last event.
    const agentAtSecondLast = new LlmAgent({
      name: 'lroSecondLastAgent',
      model: new ScriptedLlm(['unreachable']),
    });
    agentAtSecondLast.requestProcessors = [new EndInvocationProcessor()];
    const lroAtSecondLastCtx = await createResumableInvocationContext(
      agentAtSecondLast,
      [
        createEvent({
          invocationId: 'inv-lro-second-last',
          author: 'lroSecondLastAgent',
          content: {
            role: 'model',
            parts: [{functionCall: {id: 'lro-2', name: 'asyncJob', args: {}}}],
          },
          longRunningToolIds: ['lro-2'],
        }),
        createEvent({
          invocationId: 'inv-lro-second-last',
          author: 'lroSecondLastAgent',
          content: {
            role: 'user',
            parts: [
              {
                functionResponse: {
                  id: 'lro-2',
                  name: 'asyncJob',
                  response: {status: 'pending'},
                },
              },
            ],
          },
        }),
      ],
      'inv-lro-second-last',
    );
    const secondLastEvents = await resumeAndCollect(
      agentAtSecondLast,
      lroAtSecondLastCtx,
    );
    expect(secondLastEvents).toEqual([]);
    expect(lroAtSecondLastCtx.endOfAgents['lroSecondLastAgent']).toBeFalsy();

    // Case 3: unresolved LRO in a different invocation or branch does not suppress endOfAgent.
    const unaffectedAgent = new LlmAgent({
      name: 'unaffectedAgent',
      model: new ScriptedLlm(['completed cleanly']),
    });
    const unaffectedCtx = await createResumableInvocationContext(
      unaffectedAgent,
      [
        createEvent({
          invocationId: 'other-invocation',
          author: 'unaffectedAgent',
          content: {
            role: 'model',
            parts: [
              {functionCall: {id: 'lro-old', name: 'asyncJob', args: {}}},
            ],
          },
          longRunningToolIds: ['lro-old'],
        }),
        createEvent({
          invocationId: 'inv-unaffected',
          author: 'otherAgent',
          branch: 'parallel.otherAgent',
          content: {
            role: 'model',
            parts: [
              {functionCall: {id: 'lro-branch', name: 'asyncJob', args: {}}},
            ],
          },
          longRunningToolIds: ['lro-branch'],
        }),
      ],
      'inv-unaffected',
    );
    const unaffectedEvents = await resumeAndCollect(
      unaffectedAgent,
      unaffectedCtx,
    );
    expect(simplifyEvents(unaffectedEvents)).toEqual([
      {author: 'unaffectedAgent', text: 'completed cleanly'},
      {author: 'unaffectedAgent', endOfAgent: true},
    ]);
  });

  describe('trailing function-call replay and delegated pause preservation', () => {
    afterEach(() => {
      vi.restoreAllMocks();
    });

    it('replays an unexecuted trailing functionCall event on resume without calling the LLM again', async () => {
      const executeSpy = vi.fn(async (args: unknown) => ({
        echoed: args,
      }));
      const lookupTool = new FunctionTool({
        name: 'lookupTool',
        description: 'Looks up a value.',
        execute: executeSpy,
      });
      const llm = new ScriptedLlm(['final answer after replayed tool']);
      const generateSpy = vi.spyOn(llm, 'generateContentAsync');
      const rootAgent = new LlmAgent({
        name: 'rootAgent',
        model: llm,
        tools: [lookupTool],
      });
      const pastEvents = [
        createEvent({
          invocationId: 'inv-replay',
          author: 'user',
          content: {role: 'user', parts: [{text: 'look up item'}]},
        }),
        createEvent({
          invocationId: 'inv-replay',
          author: 'rootAgent',
          content: {
            role: 'model',
            parts: [
              {
                functionCall: {
                  id: 'fc-replay-1',
                  name: 'lookupTool',
                  args: {value: 'alpha'},
                },
              },
            ],
          },
        }),
      ];
      const ctx = await createResumableInvocationContext(
        rootAgent,
        pastEvents,
        'inv-replay',
      );
      ctx.agentStates[rootAgent.name] = createBaseAgentState();

      const events = await resumeAndCollect(rootAgent, ctx);
      expect(executeSpy).toHaveBeenCalledTimes(1);
      expect(executeSpy).toHaveBeenCalledWith(
        {value: 'alpha'},
        expect.anything(),
      );
      expect(generateSpy).toHaveBeenCalledTimes(1);
      expect(simplifyEvents(events)).toEqual([
        {author: 'rootAgent', functionResponseName: 'lookupTool'},
        {author: 'rootAgent', text: 'final answer after replayed tool'},
        {author: 'rootAgent', endOfAgent: true},
      ]);
    });

    it('replays a trailing transfer_to_agent functionCall event and runs the target sub-agent without re-calling the parent LLM', async () => {
      const subAgent = new LlmAgent({
        name: 'subAgent',
        model: new ScriptedLlm(['handled by subAgent']),
      });
      const parentLlm = new ScriptedLlm([]);
      const parentGenerateSpy = vi.spyOn(parentLlm, 'generateContentAsync');
      const rootAgent = new LlmAgent({
        name: 'rootAgent',
        model: parentLlm,
        subAgents: [subAgent],
      });
      const pastEvents = [
        createEvent({
          invocationId: 'inv-transfer-replay',
          author: 'user',
          content: {role: 'user', parts: [{text: 'delegate this'}]},
        }),
        createEvent({
          invocationId: 'inv-transfer-replay',
          author: 'rootAgent',
          content: {role: 'model', parts: [transferCallPart('subAgent')]},
        }),
      ];
      const ctx = await createResumableInvocationContext(
        rootAgent,
        pastEvents,
        'inv-transfer-replay',
      );
      ctx.agentStates[rootAgent.name] = createBaseAgentState();

      const events = await resumeAndCollect(rootAgent, ctx);
      expect(parentGenerateSpy).not.toHaveBeenCalled();
      expect(simplifyEvents(events)).toEqual([
        {author: 'rootAgent', functionResponseName: 'transfer_to_agent'},
        {author: 'subAgent', text: 'handled by subAgent'},
        {author: 'subAgent', endOfAgent: true},
        {author: 'rootAgent', endOfAgent: true},
      ]);
    });

    it('does not replay a trailing functionCall event when isResumable is false', async () => {
      const executeSpy = vi.fn(async () => ({result: 'ran'}));
      const lookupTool = new FunctionTool({
        name: 'lookupTool',
        description: 'Looks up a value.',
        execute: executeSpy,
      });
      const llm = new ScriptedLlm(['fresh non-resumable response']);
      const rootAgent = new LlmAgent({
        name: 'rootAgent',
        model: llm,
        tools: [lookupTool],
      });
      const sessionService = new InMemorySessionService();
      const session = await sessionService.createSession({
        appName: 'test-app',
        userId: 'test-user',
      });
      await sessionService.appendEvent({
        session,
        event: createEvent({
          invocationId: 'inv-non-resumable',
          author: 'rootAgent',
          content: {role: 'model', parts: [toolCallPart('lookupTool')]},
        }),
      });
      const ctx = new InvocationContext({
        invocationId: 'inv-non-resumable',
        agent: rootAgent,
        session,
        sessionService,
        pluginManager: new PluginManager(),
        resumabilityConfig: createResumabilityConfig({isResumable: false}),
        runConfig: createRunConfig(),
      });

      const events = await resumeAndCollect(rootAgent, ctx);
      expect(executeSpy).not.toHaveBeenCalled();
      expect(simplifyEvents(events)).toEqual([
        {author: 'rootAgent', text: 'fresh non-resumable response'},
      ]);
    });

    it.each(['user', 'otherAgent'] as const)(
      'does not replay a trailing functionCall event authored by %s',
      async (author) => {
        const executeSpy = vi.fn(async () => ({result: 'should-not-run'}));
        const lookupTool = new FunctionTool({
          name: 'lookupTool',
          description: 'Looks up a value.',
          execute: executeSpy,
        });
        const llm = new ScriptedLlm(['fresh response after foreign call']);
        const rootAgent = new LlmAgent({
          name: 'rootAgent',
          model: llm,
          tools: [lookupTool],
        });
        const pastEvents = [
          createEvent({
            invocationId: 'inv-foreign-call',
            author,
            content: {
              role: author === 'user' ? 'user' : 'model',
              parts: [toolCallPart('lookupTool')],
            },
          }),
        ];
        const ctx = await createResumableInvocationContext(
          rootAgent,
          pastEvents,
          'inv-foreign-call',
        );

        const events = await resumeAndCollect(rootAgent, ctx);
        expect(executeSpy).not.toHaveBeenCalled();
        expect(simplifyEvents(events)).toEqual([
          {author: 'rootAgent', text: 'fresh response after foreign call'},
          {author: 'rootAgent', endOfAgent: true},
        ]);
      },
    );

    it('does not replay a trailing functionCall event marked partial', async () => {
      const executeSpy = vi.fn(async () => ({result: 'should-not-run'}));
      const lookupTool = new FunctionTool({
        name: 'lookupTool',
        description: 'Looks up a value.',
        execute: executeSpy,
      });
      const llm = new ScriptedLlm(['fresh response after partial call']);
      const rootAgent = new LlmAgent({
        name: 'rootAgent',
        model: llm,
        tools: [lookupTool],
      });
      const sessionService = new InMemorySessionService();
      const session = await sessionService.createSession({
        appName: 'test-app',
        userId: 'test-user',
      });
      session.events.push(
        createEvent({
          invocationId: 'inv-partial-call',
          author: 'rootAgent',
          partial: true,
          content: {role: 'model', parts: [toolCallPart('lookupTool')]},
        }),
      );
      const ctx = new InvocationContext({
        invocationId: 'inv-partial-call',
        agent: rootAgent,
        session,
        sessionService,
        pluginManager: new PluginManager(),
        resumabilityConfig: createResumabilityConfig({isResumable: true}),
        runConfig: createRunConfig(),
      });

      const events = await resumeAndCollect(rootAgent, ctx);
      expect(executeSpy).not.toHaveBeenCalled();
      expect(simplifyEvents(events)).toEqual([
        {author: 'rootAgent', text: 'fresh response after partial call'},
        {author: 'rootAgent', endOfAgent: true},
      ]);
    });

    it('pauses cleanly without executing the tool or calling the LLM when a trailing functionCall has unresolved longRunningToolIds', async () => {
      const executeSpy = vi.fn(async () => ({status: 'pending'}));
      const asyncTool = new FunctionTool({
        name: 'asyncTool',
        description: 'Long-running async tool.',
        execute: executeSpy,
      });
      const llm = new ScriptedLlm([]);
      const generateSpy = vi.spyOn(llm, 'generateContentAsync');
      const rootAgent = new LlmAgent({
        name: 'rootAgent',
        model: llm,
        tools: [asyncTool],
      });
      const pastEvents = [
        createEvent({
          invocationId: 'inv-lro-trailing',
          author: 'rootAgent',
          content: {
            role: 'model',
            parts: [{functionCall: {id: 'lro-1', name: 'asyncTool', args: {}}}],
          },
          longRunningToolIds: ['lro-1'],
        }),
      ];
      const ctx = await createResumableInvocationContext(
        rootAgent,
        pastEvents,
        'inv-lro-trailing',
      );
      ctx.agentStates[rootAgent.name] = createBaseAgentState();

      const events = await resumeAndCollect(rootAgent, ctx);
      expect(events).toEqual([]);
      expect(executeSpy).not.toHaveBeenCalled();
      expect(generateSpy).not.toHaveBeenCalled();
      expect(ctx.endOfAgents[rootAgent.name]).toBeFalsy();
    });

    it('does not replay a trailing functionCall event from a prior invocationId or a sibling branch', async () => {
      const executeSpy = vi.fn(async () => ({result: 'should-not-run'}));
      const lookupTool = new FunctionTool({
        name: 'lookupTool',
        description: 'Looks up a value.',
        execute: executeSpy,
      });

      const priorInvAgent = new LlmAgent({
        name: 'priorInvAgent',
        model: new ScriptedLlm(['fresh turn for new invocation']),
        tools: [lookupTool],
      });
      const priorInvCtx = await createResumableInvocationContext(
        priorInvAgent,
        [
          createEvent({
            invocationId: 'inv-old',
            author: 'priorInvAgent',
            content: {role: 'model', parts: [toolCallPart('lookupTool')]},
          }),
        ],
        'inv-new',
      );
      const priorInvEvents = await resumeAndCollect(priorInvAgent, priorInvCtx);
      expect(executeSpy).not.toHaveBeenCalled();
      expect(simplifyEvents(priorInvEvents)).toEqual([
        {author: 'priorInvAgent', text: 'fresh turn for new invocation'},
        {author: 'priorInvAgent', endOfAgent: true},
      ]);

      const siblingBranchAgent = new LlmAgent({
        name: 'siblingBranchAgent',
        model: new ScriptedLlm(['fresh turn for active branch']),
        tools: [lookupTool],
      });
      const siblingBranchCtx = await createResumableInvocationContext(
        siblingBranchAgent,
        [
          createEvent({
            invocationId: 'inv-branch-check',
            author: 'siblingBranchAgent',
            branch: 'parallel.siblingBranch',
            content: {role: 'model', parts: [toolCallPart('lookupTool')]},
          }),
        ],
        'inv-branch-check',
      );
      siblingBranchCtx.branch = 'parallel.activeBranch';
      const siblingBranchEvents = await resumeAndCollect(
        siblingBranchAgent,
        siblingBranchCtx,
      );
      expect(executeSpy).not.toHaveBeenCalled();
      expect(simplifyEvents(siblingBranchEvents)).toEqual([
        {author: 'siblingBranchAgent', text: 'fresh turn for active branch'},
        {author: 'siblingBranchAgent', endOfAgent: true},
      ]);
    });

    it('preserves parent agentState and omits endOfAgent while a delegated LlmAgent stays silently paused on an unresolved LRO', async () => {
      const subLlm = new ScriptedLlm(['completed after user response']);
      const subAgent = new LlmAgent({
        name: 'subAgent',
        model: subLlm,
      });
      const rootLlm = new ScriptedLlm([]);
      const rootAgent = new LlmAgent({
        name: 'rootAgent',
        model: rootLlm,
        subAgents: [subAgent],
      });
      const pastEvents = [
        createEvent({
          invocationId: 'inv-delegated-lro',
          author: 'rootAgent',
          content: {role: 'model', parts: [transferResponsePart()]},
          actions: createEventActions({transferToAgent: 'subAgent'}),
        }),
        createEvent({
          invocationId: 'inv-delegated-lro',
          author: 'subAgent',
          content: {
            role: 'model',
            parts: [
              {functionCall: {id: 'lro-sub-1', name: 'asyncJob', args: {}}},
            ],
          },
          longRunningToolIds: ['lro-sub-1'],
        }),
      ];
      const ctx = await createResumableInvocationContext(
        rootAgent,
        pastEvents,
        'inv-delegated-lro',
      );
      ctx.agentStates[rootAgent.name] = createBaseAgentState();
      ctx.agentStates[subAgent.name] = createBaseAgentState();

      const pausedEvents = await resumeAndCollect(rootAgent, ctx);
      expect(pausedEvents).toEqual([]);
      expect(Object.hasOwn(ctx.agentStates, rootAgent.name)).toBe(true);
      expect(ctx.endOfAgents[rootAgent.name]).toBeFalsy();

      await ctx.sessionService?.appendEvent({
        session: ctx.session,
        event: createEvent({
          invocationId: 'inv-delegated-lro',
          author: 'user',
          content: {
            role: 'user',
            parts: [
              {
                functionResponse: {
                  id: 'lro-sub-1',
                  name: 'asyncJob',
                  response: {status: 'done'},
                },
              },
            ],
          },
        }),
      });

      const resumedEvents = await resumeAndCollect(rootAgent, ctx);
      expect(simplifyEvents(resumedEvents)).toEqual([
        {author: 'subAgent', text: 'completed after user response'},
        {author: 'subAgent', endOfAgent: true},
        {author: 'rootAgent', endOfAgent: true},
      ]);
      expect(ctx.endOfAgents[rootAgent.name]).toBe(true);
    });

    it('preserves parent agentState and omits endOfAgent while a delegated ParallelAgent sub-branch stays silently paused on an unresolved LRO', async () => {
      const workerA = new LlmAgent({
        name: 'workerA',
        model: new ScriptedLlm(['workerA finished after LRO']),
      });
      const workerB = new LlmAgent({
        name: 'workerB',
        model: new ScriptedLlm([]),
      });
      const parallelGroup = new ParallelAgent({
        name: 'parallelGroup',
        subAgents: [workerA, workerB],
      });
      const rootAgent = new LlmAgent({
        name: 'rootAgent',
        model: new ScriptedLlm([]),
        subAgents: [parallelGroup],
      });
      const pastEvents = [
        createEvent({
          invocationId: 'inv-delegated-parallel-lro',
          author: 'rootAgent',
          content: {role: 'model', parts: [transferResponsePart()]},
          actions: createEventActions({transferToAgent: 'parallelGroup'}),
        }),
        createEvent({
          invocationId: 'inv-delegated-parallel-lro',
          author: 'workerA',
          branch: 'parallelGroup.workerA',
          content: {
            role: 'model',
            parts: [
              {
                functionCall: {
                  id: 'lro-parallel-1',
                  name: 'asyncJob',
                  args: {},
                },
              },
            ],
          },
          longRunningToolIds: ['lro-parallel-1'],
        }),
        createEvent({
          invocationId: 'inv-delegated-parallel-lro',
          author: 'workerB',
          branch: 'parallelGroup.workerB',
          actions: createEventActions({endOfAgent: true}),
        }),
      ];
      const ctx = await createResumableInvocationContext(
        rootAgent,
        pastEvents,
        'inv-delegated-parallel-lro',
      );
      ctx.agentStates[rootAgent.name] = createBaseAgentState();
      ctx.agentStates[parallelGroup.name] = createBaseAgentState();
      ctx.agentStates[workerA.name] = createBaseAgentState();
      ctx.endOfAgents[workerB.name] = true;

      const pausedEvents = await resumeAndCollect(rootAgent, ctx);
      expect(pausedEvents).toEqual([]);
      expect(Object.hasOwn(ctx.agentStates, rootAgent.name)).toBe(true);
      expect(ctx.endOfAgents[rootAgent.name]).toBeFalsy();

      // A branch-less user functionResponse resolves the sub-branch's LRO.
      await ctx.sessionService?.appendEvent({
        session: ctx.session,
        event: createEvent({
          invocationId: 'inv-delegated-parallel-lro',
          author: 'user',
          content: {
            role: 'user',
            parts: [
              {
                functionResponse: {
                  id: 'lro-parallel-1',
                  name: 'asyncJob',
                  response: {status: 'done'},
                },
              },
            ],
          },
        }),
      });

      const resumedEvents = await resumeAndCollect(rootAgent, ctx);
      expect(simplifyEvents(resumedEvents)).toEqual([
        {author: 'workerA', text: 'workerA finished after LRO'},
        {author: 'workerA', endOfAgent: true},
        {author: 'parallelGroup', endOfAgent: true},
        {author: 'rootAgent', endOfAgent: true},
      ]);
      expect(ctx.endOfAgents[rootAgent.name]).toBe(true);
    });

    it('skips request processors and toolset resolution when resuming on an unresolved trailing LRO', async () => {
      const processorSpy = vi.fn();
      class TrackingRequestProcessor extends BaseLlmRequestProcessor {
        override async *runAsync(): AsyncGenerator<Event, void, void> {
          processorSpy();
          yield* [];
        }
      }

      const getToolsSpy = vi.fn(async (): Promise<BaseTool[]> => []);
      class TrackingToolset extends BaseToolset {
        constructor() {
          super([]);
        }

        override async getTools(): Promise<BaseTool[]> {
          return getToolsSpy();
        }

        override async close(): Promise<void> {}
      }

      const rootAgent = new LlmAgent({
        name: 'rootAgent',
        model: new ScriptedLlm([]),
        tools: [new TrackingToolset()],
      });
      rootAgent.requestProcessors = [
        new TrackingRequestProcessor(),
        ...rootAgent.requestProcessors,
      ];
      const pastEvents = [
        createEvent({
          invocationId: 'inv-lro-skip-preprocess',
          author: 'rootAgent',
          content: {
            role: 'model',
            parts: [{functionCall: {id: 'lro-skip-1', name: 'job', args: {}}}],
          },
          longRunningToolIds: ['lro-skip-1'],
        }),
      ];
      const ctx = await createResumableInvocationContext(
        rootAgent,
        pastEvents,
        'inv-lro-skip-preprocess',
      );
      ctx.agentStates[rootAgent.name] = createBaseAgentState();

      const events = await resumeAndCollect(rootAgent, ctx);
      expect(events).toEqual([]);
      expect(processorSpy).not.toHaveBeenCalled();
      expect(getToolsSpy).not.toHaveBeenCalled();
      expect(ctx.endOfAgents[rootAgent.name]).toBeFalsy();
    });

    it('keeps a paused ParallelAgent sibling paused when a branch-less user functionResponse resolves the other worker', async () => {
      const workerA = new LlmAgent({
        name: 'workerA',
        model: new ScriptedLlm(['workerA finished after LRO']),
      });
      const workerB = new LlmAgent({
        name: 'workerB',
        model: new ScriptedLlm(['workerB finished after LRO']),
      });
      const parallelGroup = new ParallelAgent({
        name: 'parallelGroup',
        subAgents: [workerA, workerB],
      });
      const rootAgent = new LlmAgent({
        name: 'rootAgent',
        model: new ScriptedLlm([]),
        subAgents: [parallelGroup],
      });
      const pastEvents = [
        createEvent({
          invocationId: 'inv-parallel-two-lros',
          author: 'user',
          content: {role: 'user', parts: [{text: 'start both workers'}]},
        }),
        createEvent({
          invocationId: 'inv-parallel-two-lros',
          author: 'rootAgent',
          content: {role: 'model', parts: [transferResponsePart()]},
          actions: createEventActions({transferToAgent: 'parallelGroup'}),
        }),
        createEvent({
          invocationId: 'inv-parallel-two-lros',
          author: 'workerA',
          branch: 'parallelGroup.workerA',
          content: {
            role: 'model',
            parts: [
              {functionCall: {id: 'lro-worker-a', name: 'asyncJobA', args: {}}},
            ],
          },
          longRunningToolIds: ['lro-worker-a'],
        }),
        createEvent({
          invocationId: 'inv-parallel-two-lros',
          author: 'workerB',
          branch: 'parallelGroup.workerB',
          content: {
            role: 'model',
            parts: [
              {functionCall: {id: 'lro-worker-b', name: 'asyncJobB', args: {}}},
            ],
          },
          longRunningToolIds: ['lro-worker-b'],
        }),
        // Branch-less user functionResponse resolves only workerA's LRO.
        createEvent({
          invocationId: 'inv-parallel-two-lros',
          author: 'user',
          content: {
            role: 'user',
            parts: [
              {
                functionResponse: {
                  id: 'lro-worker-a',
                  name: 'asyncJobA',
                  response: {status: 'done'},
                },
              },
            ],
          },
        }),
      ];
      const ctx = await createResumableInvocationContext(
        rootAgent,
        pastEvents,
        'inv-parallel-two-lros',
      );
      ctx.agentStates[rootAgent.name] = createBaseAgentState();
      ctx.agentStates[parallelGroup.name] = createBaseAgentState();
      ctx.agentStates[workerA.name] = createBaseAgentState();
      ctx.agentStates[workerB.name] = createBaseAgentState();

      const partialResumeEvents = await resumeAndCollect(rootAgent, ctx);
      expect(simplifyEvents(partialResumeEvents)).toEqual([
        {author: 'workerA', text: 'workerA finished after LRO'},
        {author: 'workerA', endOfAgent: true},
      ]);
      expect(ctx.endOfAgents[workerA.name]).toBe(true);
      expect(ctx.endOfAgents[workerB.name]).toBeFalsy();
      expect(ctx.endOfAgents[parallelGroup.name]).toBeFalsy();
      expect(ctx.endOfAgents[rootAgent.name]).toBeFalsy();
      expect(Object.hasOwn(ctx.agentStates, rootAgent.name)).toBe(true);

      // Resolving workerB's LRO completes the remaining worker, parallel group, and parent.
      await ctx.sessionService?.appendEvent({
        session: ctx.session,
        event: createEvent({
          invocationId: 'inv-parallel-two-lros',
          author: 'user',
          content: {
            role: 'user',
            parts: [
              {
                functionResponse: {
                  id: 'lro-worker-b',
                  name: 'asyncJobB',
                  response: {status: 'done'},
                },
              },
            ],
          },
        }),
      });

      const finalResumeEvents = await resumeAndCollect(rootAgent, ctx);
      expect(simplifyEvents(finalResumeEvents)).toEqual([
        {author: 'workerB', text: 'workerB finished after LRO'},
        {author: 'workerB', endOfAgent: true},
        {author: 'parallelGroup', endOfAgent: true},
        {author: 'rootAgent', endOfAgent: true},
      ]);
      expect(ctx.endOfAgents[rootAgent.name]).toBe(true);
    });

    it('does not replay the same trailing functionCall event twice when the caller does not append yielded events to the session', async () => {
      const executeSpy = vi.fn(async () => ({result: 'ok'}));
      const lookupTool = new FunctionTool({
        name: 'lookupTool',
        description: 'Looks up a value.',
        execute: executeSpy,
      });
      const llm = new ScriptedLlm(['final answer without session append']);
      const generateSpy = vi.spyOn(llm, 'generateContentAsync');
      const rootAgent = new LlmAgent({
        name: 'rootAgent',
        model: llm,
        tools: [lookupTool],
      });
      const pastEvents = [
        createEvent({
          invocationId: 'inv-no-append',
          author: 'user',
          content: {role: 'user', parts: [{text: 'look up item'}]},
        }),
        createEvent({
          invocationId: 'inv-no-append',
          author: 'rootAgent',
          content: {
            role: 'model',
            parts: [
              {
                functionCall: {
                  id: 'fc-no-append-1',
                  name: 'lookupTool',
                  args: {value: 'beta'},
                },
              },
            ],
          },
        }),
      ];
      const ctx = await createResumableInvocationContext(
        rootAgent,
        pastEvents,
        'inv-no-append',
      );
      ctx.agentStates[rootAgent.name] = createBaseAgentState();

      // Iterate runAsync directly without calling sessionService.appendEvent.
      const events: Event[] = [];
      for await (const event of rootAgent.runAsync(ctx)) {
        events.push(event);
        if (events.length > 5) {
          break;
        }
      }

      expect(executeSpy).toHaveBeenCalledTimes(1);
      expect(generateSpy).toHaveBeenCalledTimes(1);
      expect(simplifyEvents(events)).toEqual([
        {author: 'rootAgent', functionResponseName: 'lookupTool'},
        {author: 'rootAgent', text: 'final answer without session append'},
        {author: 'rootAgent', endOfAgent: true},
      ]);
    });

    it('stays paused on resume for mixed [fastTool, lroTool] calls until a user functionResponse arrives', async () => {
      const fastSpy = vi.fn(async () => ({fastResult: 'done'}));
      const lroSpy = vi.fn(async () => ({status: 'pending'}));
      const fastTool = new FunctionTool({
        name: 'fastTool',
        description: 'Completes immediately.',
        execute: fastSpy,
      });
      const lroTool = new FunctionTool({
        name: 'lroTool',
        description: 'Completes asynchronously.',
        isLongRunning: true,
        execute: lroSpy,
      });

      const processorSpy = vi.fn();
      class TrackingProcessor extends BaseLlmRequestProcessor {
        override async *runAsync(): AsyncGenerator<Event, void, void> {
          processorSpy();
          yield* [];
        }
      }

      const scriptedResponses: LlmResponse[] = [
        {
          content: {
            role: 'model',
            parts: [
              {functionCall: {id: 'fast-1', name: 'fastTool', args: {}}},
              {functionCall: {id: 'lro-1', name: 'lroTool', args: {}}},
            ],
          },
        },
        {
          content: {
            role: 'model',
            parts: [{text: 'final answer after mixed LRO'}],
          },
        },
      ];
      let callCount = 0;
      class MixedCallLlm extends BaseLlm {
        constructor() {
          super({model: 'mixed-call-llm'});
        }

        override async *generateContentAsync(): AsyncGenerator<
          LlmResponse,
          void,
          void
        > {
          const response = scriptedResponses[callCount];
          callCount += 1;
          if (!response) {
            throw new Error('Unexpected extra LLM call.');
          }
          yield response;
        }

        override async connect(): Promise<BaseLlmConnection> {
          throw new Error('Live connection is not supported.');
        }
      }

      const llm = new MixedCallLlm();
      const generateSpy = vi.spyOn(llm, 'generateContentAsync');
      const rootAgent = new LlmAgent({
        name: 'rootAgent',
        model: llm,
        tools: [fastTool, lroTool],
      });
      rootAgent.requestProcessors = [
        new TrackingProcessor(),
        ...rootAgent.requestProcessors,
      ];

      const ctx = await createResumableInvocationContext(
        rootAgent,
        [
          createEvent({
            invocationId: 'inv-mixed-lro',
            author: 'user',
            content: {role: 'user', parts: [{text: 'run fast and slow'}]},
          }),
        ],
        'inv-mixed-lro',
      );

      // Initial run executes fastTool, yields the mixed call and agent-authored
      // functionResponse event, and pauses without emitting endOfAgent.
      const initialEvents = await resumeAndCollect(rootAgent, ctx);
      expect(fastSpy).toHaveBeenCalledTimes(1);
      expect(lroSpy).toHaveBeenCalledTimes(1);
      expect(generateSpy).toHaveBeenCalledTimes(1);
      expect(processorSpy).toHaveBeenCalledTimes(1);
      expect(initialEvents.some((e) => e.actions.endOfAgent)).toBe(false);
      expect(ctx.endOfAgents[rootAgent.name]).toBeFalsy();
      expect(ctx.session.events.at(-1)?.author).toBe('rootAgent');

      // Resuming while lro-1 is still unanswered must pause before preprocessing
      // or calling the LLM again.
      const stillPausedEvents = await resumeAndCollect(rootAgent, ctx);
      expect(stillPausedEvents).toEqual([]);
      expect(processorSpy).toHaveBeenCalledTimes(1);
      expect(generateSpy).toHaveBeenCalledTimes(1);
      expect(fastSpy).toHaveBeenCalledTimes(1);
      expect(lroSpy).toHaveBeenCalledTimes(1);
      expect(ctx.endOfAgents[rootAgent.name]).toBeFalsy();

      // Appending the user's functionResponse for lro-1 unblocks the agent.
      await ctx.sessionService?.appendEvent({
        session: ctx.session,
        event: createEvent({
          invocationId: 'inv-mixed-lro',
          author: 'user',
          content: {
            role: 'user',
            parts: [
              {
                functionResponse: {
                  id: 'lro-1',
                  name: 'lroTool',
                  response: {status: 'completed'},
                },
              },
            ],
          },
        }),
      });

      const completedEvents = await resumeAndCollect(rootAgent, ctx);
      expect(generateSpy).toHaveBeenCalledTimes(2);
      expect(simplifyEvents(completedEvents)).toEqual([
        {author: 'rootAgent', text: 'final answer after mixed LRO'},
        {author: 'rootAgent', endOfAgent: true},
      ]);
      expect(ctx.endOfAgents[rootAgent.name]).toBe(true);
    });

    it('preserves parent LlmAgent state when a delegated SequentialAgent resumes a silently paused child', async () => {
      const step1 = new LlmAgent({
        name: 'step1',
        model: new ScriptedLlm(['step1 done']),
      });
      const step2 = new LlmAgent({
        name: 'step2',
        model: new ScriptedLlm(['step2 done']),
      });
      const step2Spy = vi.spyOn(step2, 'runAsync');
      const seq = new SequentialAgent({
        name: 'seqPipeline',
        subAgents: [step1, step2],
      });
      const rootAgent = new LlmAgent({
        name: 'rootAgent',
        model: new ScriptedLlm([]),
        subAgents: [seq],
      });
      const pastEvents = [
        createEvent({
          invocationId: 'inv-delegated-seq-pause',
          author: 'rootAgent',
          content: {role: 'model', parts: [transferResponsePart()]},
          actions: createEventActions({transferToAgent: 'seqPipeline'}),
        }),
        createEvent({
          invocationId: 'inv-delegated-seq-pause',
          author: 'step1',
          content: {
            role: 'model',
            parts: [{functionCall: {id: 'lro-seq-1', name: 'job', args: {}}}],
          },
          longRunningToolIds: ['lro-seq-1'],
        }),
      ];
      const ctx = await createResumableInvocationContext(
        rootAgent,
        pastEvents,
        'inv-delegated-seq-pause',
      );
      ctx.agentStates[rootAgent.name] = createBaseAgentState();
      ctx.setAgentState(seq.name, {
        agentState: createSequentialAgentState({currentSubAgent: 'step1'}),
      });
      ctx.agentStates[step1.name] = createBaseAgentState();

      const pausedEvents = await resumeAndCollect(rootAgent, ctx);
      expect(pausedEvents).toEqual([]);
      expect(step2Spy).not.toHaveBeenCalled();
      expect(Object.hasOwn(ctx.agentStates, rootAgent.name)).toBe(true);
      expect(ctx.agentStates[seq.name]).toEqual({currentSubAgent: 'step1'});
      expect(ctx.endOfAgents[seq.name]).toBeFalsy();
      expect(ctx.endOfAgents[rootAgent.name]).toBeFalsy();

      await ctx.sessionService?.appendEvent({
        session: ctx.session,
        event: createEvent({
          invocationId: 'inv-delegated-seq-pause',
          author: 'user',
          content: {
            role: 'user',
            parts: [
              {
                functionResponse: {
                  id: 'lro-seq-1',
                  name: 'job',
                  response: {status: 'done'},
                },
              },
            ],
          },
        }),
      });

      const resumedEvents = await resumeAndCollect(rootAgent, ctx);
      expect(step2Spy).toHaveBeenCalledTimes(1);
      expect(simplifyEvents(resumedEvents)).toEqual([
        {author: 'step1', text: 'step1 done'},
        {author: 'step1', endOfAgent: true},
        {author: 'step2', text: 'step2 done'},
        {author: 'step2', endOfAgent: true},
        {author: 'seqPipeline', endOfAgent: true},
        {author: 'rootAgent', endOfAgent: true},
      ]);
      expect(ctx.endOfAgents[rootAgent.name]).toBe(true);
    });

    it('keeps partially answered mixed [fast, lro1, lro2] calls paused before compaction, content, cache, and toolsets until all LRO IDs are answered', async () => {
      const fastSpy = vi.fn(async () => ({fastResult: 'done'}));
      const lroASpy = vi.fn(async () => ({status: 'pending-a'}));
      const lroBSpy = vi.fn(async () => ({status: 'pending-b'}));
      const fastTool = new FunctionTool({
        name: 'fastTool',
        description: 'Completes immediately.',
        execute: fastSpy,
      });
      const lroToolA = new FunctionTool({
        name: 'lroToolA',
        description: 'First long-running tool.',
        isLongRunning: true,
        execute: lroASpy,
      });
      const lroToolB = new FunctionTool({
        name: 'lroToolB',
        description: 'Second long-running tool.',
        isLongRunning: true,
        execute: lroBSpy,
      });

      const getToolsSpy = vi.fn(async (): Promise<BaseTool[]> => []);
      class CountingToolset extends BaseToolset {
        constructor() {
          super([]);
        }
        override async getTools(): Promise<BaseTool[]> {
          return getToolsSpy();
        }
        override async close(): Promise<void> {}
      }

      const shouldCompactSpy = vi.fn(() => false);
      const compactSpy = vi.fn();
      const trackingCompactor: BaseContextCompactor = {
        shouldCompact: shouldCompactSpy,
        compact: compactSpy,
      };
      const contentProcessorSpy = vi.spyOn(
        CONTENT_REQUEST_PROCESSOR,
        'runAsync',
      );
      const cacheProcessorSpy = vi.spyOn(
        CONTEXT_CACHE_REQUEST_PROCESSOR,
        'runAsync',
      );

      const scriptedResponses: LlmResponse[] = [
        {
          content: {
            role: 'model',
            parts: [
              {functionCall: {id: 'fast-1', name: 'fastTool', args: {}}},
              {functionCall: {id: 'lro-1', name: 'lroToolA', args: {}}},
              {functionCall: {id: 'lro-2', name: 'lroToolB', args: {}}},
            ],
          },
        },
        {
          content: {
            role: 'model',
            parts: [{text: 'final answer after both LROs'}],
          },
        },
      ];
      let callCount = 0;
      class MultiLroLlm extends BaseLlm {
        constructor() {
          super({model: 'multi-lro-llm'});
        }
        override async *generateContentAsync(): AsyncGenerator<
          LlmResponse,
          void,
          void
        > {
          const response = scriptedResponses[callCount];
          callCount += 1;
          if (!response) {
            throw new Error('Unexpected extra LLM call.');
          }
          yield response;
        }
        override async connect(): Promise<BaseLlmConnection> {
          throw new Error('Live connection is not supported.');
        }
      }

      const llm = new MultiLroLlm();
      const generateSpy = vi.spyOn(llm, 'generateContentAsync');
      const rootAgent = new LlmAgent({
        name: 'rootAgent',
        model: llm,
        tools: [fastTool, lroToolA, lroToolB, new CountingToolset()],
        contextCompactors: [trackingCompactor],
      });

      const sessionService = new InMemorySessionService();
      const session = await sessionService.createSession({
        appName: 'test-app',
        userId: 'test-user',
      });
      await sessionService.appendEvent({
        session,
        event: createEvent({
          invocationId: 'inv-mixed-two-lros',
          author: 'user',
          content: {role: 'user', parts: [{text: 'run fast and two LROs'}]},
        }),
      });
      const makeCtx = () =>
        new InvocationContext({
          invocationId: 'inv-mixed-two-lros',
          agent: rootAgent,
          session,
          sessionService,
          pluginManager: new PluginManager(),
          resumabilityConfig: createResumabilityConfig({isResumable: true}),
          contextCacheConfig: createContextCacheConfig({}),
          runConfig: createRunConfig(),
        });

      const turn1Events = await resumeAndCollect(rootAgent, makeCtx());
      expect(fastSpy).toHaveBeenCalledTimes(1);
      expect(lroASpy).toHaveBeenCalledTimes(1);
      expect(lroBSpy).toHaveBeenCalledTimes(1);
      expect(generateSpy).toHaveBeenCalledTimes(1);
      expect(shouldCompactSpy).toHaveBeenCalledTimes(1);
      expect(contentProcessorSpy).toHaveBeenCalledTimes(1);
      expect(cacheProcessorSpy).toHaveBeenCalledTimes(1);
      const turn1GetToolsCalls = getToolsSpy.mock.calls.length;
      expect(turn1GetToolsCalls).toBeGreaterThan(0);
      expect(turn1Events.some((e) => e.actions.endOfAgent)).toBe(false);

      // Partial user reply answering only lro-1 places call event at -3 behind
      // agentFastResponse and userAnswer; lro-2 remains unresolved so downstream
      // compaction, content, cache, toolset resolution, and LLM must stay skipped.
      await sessionService.appendEvent({
        session,
        event: createEvent({
          invocationId: 'inv-mixed-two-lros',
          author: 'user',
          content: {
            role: 'user',
            parts: [
              {
                functionResponse: {
                  id: 'lro-1',
                  name: 'lroToolA',
                  response: {status: 'done-a'},
                },
              },
            ],
          },
        }),
      });

      const partialResumeCtx = makeCtx();
      const partialResumeEvents = await resumeAndCollect(
        rootAgent,
        partialResumeCtx,
      );
      expect(partialResumeEvents).toEqual([]);
      expect(shouldCompactSpy).toHaveBeenCalledTimes(1);
      expect(compactSpy).not.toHaveBeenCalled();
      expect(contentProcessorSpy).toHaveBeenCalledTimes(1);
      expect(cacheProcessorSpy).toHaveBeenCalledTimes(1);
      expect(getToolsSpy).toHaveBeenCalledTimes(turn1GetToolsCalls);
      expect(generateSpy).toHaveBeenCalledTimes(1);
      expect(partialResumeCtx.endOfAgents[rootAgent.name]).toBeFalsy();

      // Answering lro-2 unblocks the turn and completes cleanly.
      await sessionService.appendEvent({
        session,
        event: createEvent({
          invocationId: 'inv-mixed-two-lros',
          author: 'user',
          content: {
            role: 'user',
            parts: [
              {
                functionResponse: {
                  id: 'lro-2',
                  name: 'lroToolB',
                  response: {status: 'done-b'},
                },
              },
            ],
          },
        }),
      });

      const finalResumeCtx = makeCtx();
      const finalEvents = await resumeAndCollect(rootAgent, finalResumeCtx);
      expect(generateSpy).toHaveBeenCalledTimes(2);
      expect(simplifyEvents(finalEvents)).toEqual([
        {author: 'rootAgent', text: 'final answer after both LROs'},
        {author: 'rootAgent', endOfAgent: true},
      ]);
      expect(finalResumeCtx.endOfAgents[rootAgent.name]).toBe(true);
    });

    it('resumes same-invocation plainTextToolConfirmation approvals and keeps unrecognized plain text paused before content processing', async () => {
      const deletedPaths: string[] = [];
      const deleteTool = new FunctionTool({
        name: 'deleteFile',
        description: 'Deletes a file.',
        parameters: z.object({path: z.string()}),
        requireConfirmation: true,
        execute: ({path}) => {
          deletedPaths.push(path);
          return {deleted: path};
        },
      });
      const contentProcessorSpy = vi.spyOn(
        CONTENT_REQUEST_PROCESSOR,
        'runAsync',
      );
      const llm = new ScriptedLlm([
        {
          functionCall: {
            id: 'delete-1',
            name: 'deleteFile',
            args: {path: '/tmp/notes.txt'},
          },
        },
        'Deleted /tmp/notes.txt.',
      ]);
      const generateSpy = vi.spyOn(llm, 'generateContentAsync');
      const rootAgent = new LlmAgent({
        name: 'rootAgent',
        model: llm,
        tools: [deleteTool],
      });

      const sessionService = new InMemorySessionService();
      const session = await sessionService.createSession({
        appName: 'test-app',
        userId: 'test-user',
      });
      await sessionService.appendEvent({
        session,
        event: createEvent({
          invocationId: 'inv-plain-confirm',
          author: 'user',
          content: {role: 'user', parts: [{text: 'delete /tmp/notes.txt'}]},
        }),
      });
      const makeCtx = () =>
        new InvocationContext({
          invocationId: 'inv-plain-confirm',
          agent: rootAgent,
          session,
          sessionService,
          pluginManager: new PluginManager(),
          resumabilityConfig: createResumabilityConfig({isResumable: true}),
          runConfig: createRunConfig({plainTextToolConfirmation: true}),
        });

      const turn1Events = await resumeAndCollect(rootAgent, makeCtx());
      expect(deletedPaths).toEqual([]);
      expect(generateSpy).toHaveBeenCalledTimes(1);
      expect(contentProcessorSpy).toHaveBeenCalledTimes(1);
      expect(turn1Events.some((e) => e.actions.endOfAgent)).toBe(false);
      expect(
        turn1Events
          .flatMap((e) => e.content?.parts ?? [])
          .some(
            (p) =>
              p.functionCall?.name === REQUEST_CONFIRMATION_FUNCTION_CALL_NAME,
          ),
      ).toBe(true);

      // An unrelated question on a branch with unrecognized text stays paused
      // without invoking CONTENT_REQUEST_PROCESSOR or the LLM again.
      const pendingSession = await sessionService.createSession({
        appName: 'test-app',
        userId: 'test-user',
      });
      for (const evt of session.events) {
        await sessionService.appendEvent({session: pendingSession, event: evt});
      }
      await sessionService.appendEvent({
        session: pendingSession,
        event: createEvent({
          invocationId: 'inv-plain-confirm',
          author: 'user',
          content: {role: 'user', parts: [{text: 'what does that do?'}]},
        }),
      });
      const unrecognizedCtx = new InvocationContext({
        invocationId: 'inv-plain-confirm',
        agent: rootAgent,
        session: pendingSession,
        sessionService,
        pluginManager: new PluginManager(),
        resumabilityConfig: createResumabilityConfig({isResumable: true}),
        runConfig: createRunConfig({plainTextToolConfirmation: true}),
      });
      const unrecognizedEvents = await resumeAndCollect(
        rootAgent,
        unrecognizedCtx,
      );
      expect(unrecognizedEvents).toEqual([]);
      expect(deletedPaths).toEqual([]);
      expect(contentProcessorSpy).toHaveBeenCalledTimes(1);
      expect(generateSpy).toHaveBeenCalledTimes(1);
      expect(unrecognizedCtx.endOfAgents[rootAgent.name]).toBeFalsy();

      // Plain-text approval in the same invocation unlocks confirmation and finishes.
      await sessionService.appendEvent({
        session,
        event: createEvent({
          invocationId: 'inv-plain-confirm',
          author: 'user',
          content: {role: 'user', parts: [{text: 'yes'}]},
        }),
      });
      const approvedCtx = makeCtx();
      const approvedEvents = await resumeAndCollect(rootAgent, approvedCtx);
      expect(deletedPaths).toEqual(['/tmp/notes.txt']);
      expect(contentProcessorSpy).toHaveBeenCalledTimes(2);
      expect(generateSpy).toHaveBeenCalledTimes(2);
      expect(simplifyEvents(approvedEvents)).toEqual([
        {author: 'rootAgent', functionResponseName: 'deleteFile'},
        {author: 'rootAgent', text: 'Deleted /tmp/notes.txt.'},
        {author: 'rootAgent', endOfAgent: true},
      ]);
      expect(approvedCtx.endOfAgents[rootAgent.name]).toBe(true);
    });

    it('resumes a long-running requireConfirmation tool after plain-text approval and a later user functionResponse', async () => {
      const executeSpy = vi.fn(() => undefined);
      const slowDeleteTool = new FunctionTool({
        name: 'slowDelete',
        description: 'Starts a long-running deletion.',
        parameters: z.object({path: z.string()}),
        isLongRunning: true,
        requireConfirmation: true,
        execute: executeSpy,
      });
      const contentProcessorSpy = vi.spyOn(
        CONTENT_REQUEST_PROCESSOR,
        'runAsync',
      );
      const llm = new ScriptedLlm([
        {
          functionCall: {
            id: 'orig-1',
            name: 'slowDelete',
            args: {path: '/tmp/notes.txt'},
          },
        },
        'Slow deletion finished.',
      ]);
      const generateSpy = vi.spyOn(llm, 'generateContentAsync');
      const rootAgent = new LlmAgent({
        name: 'rootAgent',
        model: llm,
        tools: [slowDeleteTool],
      });

      const sessionService = new InMemorySessionService();
      const session = await sessionService.createSession({
        appName: 'test-app',
        userId: 'test-user',
      });
      await sessionService.appendEvent({
        session,
        event: createEvent({
          invocationId: 'inv-lro-plain-confirm',
          author: 'user',
          content: {role: 'user', parts: [{text: 'delete /tmp/notes.txt'}]},
        }),
      });
      const makeCtx = () =>
        new InvocationContext({
          invocationId: 'inv-lro-plain-confirm',
          agent: rootAgent,
          session,
          sessionService,
          pluginManager: new PluginManager(),
          resumabilityConfig: createResumabilityConfig({isResumable: true}),
          runConfig: createRunConfig({plainTextToolConfirmation: true}),
        });

      const turn1Events = await resumeAndCollect(rootAgent, makeCtx());
      expect(executeSpy).not.toHaveBeenCalled();
      expect(generateSpy).toHaveBeenCalledTimes(1);
      expect(contentProcessorSpy).toHaveBeenCalledTimes(1);
      expect(turn1Events.some((e) => e.actions.endOfAgent)).toBe(false);
      expect(
        turn1Events
          .flatMap((e) => e.content?.parts ?? [])
          .some(
            (p) =>
              p.functionCall?.name === REQUEST_CONFIRMATION_FUNCTION_CALL_NAME,
          ),
      ).toBe(true);

      // Plain-text approval runs the long-running tool, which returns
      // undefined (deferred result), so no response event is emitted and the
      // invocation remains paused before content processing and LLM call.
      await sessionService.appendEvent({
        session,
        event: createEvent({
          invocationId: 'inv-lro-plain-confirm',
          author: 'user',
          content: {role: 'user', parts: [{text: 'yes'}]},
        }),
      });
      const turn2Ctx = makeCtx();
      const turn2Events = await resumeAndCollect(rootAgent, turn2Ctx);
      expect(executeSpy).toHaveBeenCalledTimes(1);
      expect(executeSpy).toHaveBeenCalledWith(
        {path: '/tmp/notes.txt'},
        expect.anything(),
      );
      expect(turn2Events).toEqual([]);
      expect(contentProcessorSpy).toHaveBeenCalledTimes(1);
      expect(generateSpy).toHaveBeenCalledTimes(1);
      expect(turn2Ctx.endOfAgents[rootAgent.name]).toBeFalsy();

      // A later user functionResponse answering the pinned original call ID
      // unblocks the gate and allows the invocation to finish.
      await sessionService.appendEvent({
        session,
        event: createEvent({
          invocationId: 'inv-lro-plain-confirm',
          author: 'user',
          content: {
            role: 'user',
            parts: [
              {
                functionResponse: {
                  id: 'orig-1',
                  name: 'slowDelete',
                  response: {deleted: '/tmp/notes.txt'},
                },
              },
            ],
          },
        }),
      });
      const turn3Ctx = makeCtx();
      const turn3Events = await resumeAndCollect(rootAgent, turn3Ctx);
      expect(executeSpy).toHaveBeenCalledTimes(1);
      expect(contentProcessorSpy).toHaveBeenCalledTimes(2);
      expect(generateSpy).toHaveBeenCalledTimes(2);
      expect(simplifyEvents(turn3Events)).toEqual([
        {author: 'rootAgent', text: 'Slow deletion finished.'},
        {author: 'rootAgent', endOfAgent: true},
      ]);
      expect(turn3Ctx.endOfAgents[rootAgent.name]).toBe(true);
    });

    it.each([
      {
        mode: 'structured functionResponse',
        expectedRegion: 'Pacific',
        buildUserReply: (interruptId: string) =>
          createEvent({
            invocationId: 'inv-node-resumable',
            author: 'user',
            content: {
              role: 'user',
              parts: [
                {
                  functionResponse: {
                    id: interruptId,
                    name: REQUEST_INPUT_FUNCTION_CALL_NAME,
                    response: {result: 'Pacific'},
                  },
                },
              ],
            },
          }),
      },
      {
        mode: 'plain-text reply',
        expectedRegion: 'Atlantic',
        buildUserReply: () =>
          createEvent({
            invocationId: 'inv-node-resumable',
            author: 'user',
            content: {role: 'user', parts: [{text: 'Atlantic'}]},
          }),
      },
    ])(
      'resumes same-invocation NodeTool adk_request_input via branch-less $mode',
      async ({expectedRegion, buildUserReply}) => {
        const completedSummaries: string[] = [];
        const researchNode = node(
          (ctx: NodeContext, input: {topic: string}) => {
            const region = ctx.resumeInputs['int-region'];
            if (region === undefined) {
              return new RequestInput({
                interruptId: 'int-region',
                message: 'Which region?',
              });
            }
            const summary = `${input.topic}:${String(region)}`;
            completedSummaries.push(summary);
            return {summary};
          },
          {name: 'researchNode', inputSchema: z.object({topic: z.string()})},
        );
        const llm = new ScriptedLlm([
          {
            functionCall: {
              id: 'fc-node-1',
              name: 'researchNode',
              args: {topic: 'kelp'},
            },
          },
          `Completed research for ${expectedRegion}.`,
        ]);
        const generateSpy = vi.spyOn(llm, 'generateContentAsync');
        const rootAgent = new LlmAgent({
          name: 'rootAgent',
          model: llm,
          tools: [new NodeTool(researchNode)],
        });

        const sessionService = new InMemorySessionService();
        const session = await sessionService.createSession({
          appName: 'test-app',
          userId: 'test-user',
        });
        await sessionService.appendEvent({
          session,
          event: createEvent({
            invocationId: 'inv-node-resumable',
            author: 'user',
            content: {role: 'user', parts: [{text: 'Research kelp'}]},
          }),
        });
        const makeCtx = () =>
          new InvocationContext({
            invocationId: 'inv-node-resumable',
            agent: rootAgent,
            session,
            sessionService,
            pluginManager: new PluginManager(),
            resumabilityConfig: createResumabilityConfig({isResumable: true}),
            runConfig: createRunConfig(),
          });

        const turn1Events = await resumeAndCollect(rootAgent, makeCtx());
        expect(completedSummaries).toEqual([]);
        expect(generateSpy).toHaveBeenCalledTimes(1);
        expect(turn1Events.some((e) => e.actions.endOfAgent)).toBe(false);
        const interruptCalls = turn1Events
          .flatMap((e) => e.content?.parts ?? [])
          .filter(
            (p) => p.functionCall?.name === REQUEST_INPUT_FUNCTION_CALL_NAME,
          );
        expect(interruptCalls).toHaveLength(1);
        const interruptId = interruptCalls[0]?.functionCall?.id;
        expect(interruptId).toBe('int-region');

        // Re-entering before user replies stays paused without running the node or LLM.
        const pausedAgainCtx = makeCtx();
        expect(await resumeAndCollect(rootAgent, pausedAgainCtx)).toEqual([]);
        expect(completedSummaries).toEqual([]);
        expect(generateSpy).toHaveBeenCalledTimes(1);
        expect(pausedAgainCtx.endOfAgents[rootAgent.name]).toBeFalsy();

        // Branch-less user reply runs RequestInputLlmRequestProcessor and completes the turn.
        await sessionService.appendEvent({
          session,
          event: buildUserReply(interruptId ?? 'int-region'),
        });
        const turn2Ctx = makeCtx();
        const turn2Events = await resumeAndCollect(rootAgent, turn2Ctx);
        expect(completedSummaries).toEqual([`kelp:${expectedRegion}`]);
        expect(generateSpy).toHaveBeenCalledTimes(2);
        expect(simplifyEvents(turn2Events)).toEqual([
          {
            author: 'researchNode',
            text: JSON.stringify({summary: `kelp:${expectedRegion}`}),
          },
          {author: 'rootAgent', functionResponseName: 'researchNode'},
          {
            author: 'rootAgent',
            text: `Completed research for ${expectedRegion}.`,
          },
          {author: 'rootAgent', endOfAgent: true},
        ]);
        expect(turn2Ctx.endOfAgents[rootAgent.name]).toBe(true);
      },
    );

    it('keeps a resumed NodeTool paused before content processing when it raises a second RequestInput', async () => {
      const askRegion = node(
        (ctx: NodeContext, input: {topic: string}) => {
          const region = ctx.resumeInputs['int-1'];
          if (region === undefined) {
            return new RequestInput({
              interruptId: 'int-1',
              message: 'Which region?',
            });
          }
          return `${input.topic}:${String(region)}`;
        },
        {name: 'askRegion', rerunOnResume: true},
      );
      const askDepth = node(
        (ctx: NodeContext, prev: string) => {
          const depth = ctx.resumeInputs['int-2'];
          if (depth === undefined) {
            return new RequestInput({
              interruptId: 'int-2',
              message: 'Which depth?',
            });
          }
          return {summary: `${prev}:${String(depth)}`};
        },
        {name: 'askDepth', rerunOnResume: true},
      );
      const surveyWorkflow = new Workflow({
        name: 'surveyWorkflow',
        inputSchema: z.object({topic: z.string()}),
        edges: [[START, askRegion, askDepth]],
      });
      const contentProcessorSpy = vi.spyOn(
        CONTENT_REQUEST_PROCESSOR,
        'runAsync',
      );
      const llm = new ScriptedLlm([
        {
          functionCall: {
            id: 'fc-node-multi',
            name: 'surveyWorkflow',
            args: {topic: 'kelp'},
          },
        },
        'All depths surveyed.',
      ]);
      const generateSpy = vi.spyOn(llm, 'generateContentAsync');
      const rootAgent = new LlmAgent({
        name: 'rootAgent',
        model: llm,
        tools: [new NodeTool(surveyWorkflow)],
      });

      const sessionService = new InMemorySessionService();
      const session = await sessionService.createSession({
        appName: 'test-app',
        userId: 'test-user',
      });
      await sessionService.appendEvent({
        session,
        event: createEvent({
          invocationId: 'inv-node-two-interrupts',
          author: 'user',
          content: {role: 'user', parts: [{text: 'Survey kelp'}]},
        }),
      });
      const makeCtx = () =>
        new InvocationContext({
          invocationId: 'inv-node-two-interrupts',
          agent: rootAgent,
          session,
          sessionService,
          pluginManager: new PluginManager(),
          resumabilityConfig: createResumabilityConfig({isResumable: true}),
          runConfig: createRunConfig(),
        });

      await resumeAndCollect(rootAgent, makeCtx());
      expect(contentProcessorSpy).toHaveBeenCalledTimes(1);
      expect(generateSpy).toHaveBeenCalledTimes(1);

      // Answering int-1 completes askRegion and triggers int-2 in askDepth;
      // the step yields the new interrupt and pauses before CONTENT_REQUEST_PROCESSOR.
      await sessionService.appendEvent({
        session,
        event: createEvent({
          invocationId: 'inv-node-two-interrupts',
          author: 'user',
          content: {
            role: 'user',
            parts: [
              {
                functionResponse: {
                  id: 'int-1',
                  name: REQUEST_INPUT_FUNCTION_CALL_NAME,
                  response: {result: 'Pacific'},
                },
              },
            ],
          },
        }),
      });

      const turn2Ctx = makeCtx();
      const turn2Events = await resumeAndCollect(rootAgent, turn2Ctx);
      expect(
        turn2Events.some(
          (e) =>
            e.author === 'askDepth' &&
            e.content?.parts?.some(
              (p) =>
                p.functionCall?.name === REQUEST_INPUT_FUNCTION_CALL_NAME &&
                p.functionCall?.id === 'int-2',
            ),
        ),
      ).toBe(true);
      expect(contentProcessorSpy).toHaveBeenCalledTimes(1);
      expect(generateSpy).toHaveBeenCalledTimes(1);
      expect(turn2Ctx.endOfAgents[rootAgent.name]).toBeFalsy();

      // Answering int-2 completes surveyWorkflow and finishes the invocation.
      await sessionService.appendEvent({
        session,
        event: createEvent({
          invocationId: 'inv-node-two-interrupts',
          author: 'user',
          content: {
            role: 'user',
            parts: [
              {
                functionResponse: {
                  id: 'int-2',
                  name: REQUEST_INPUT_FUNCTION_CALL_NAME,
                  response: {result: '20m'},
                },
              },
            ],
          },
        }),
      });

      const turn3Ctx = makeCtx();
      const turn3Events = await resumeAndCollect(rootAgent, turn3Ctx);
      expect(contentProcessorSpy).toHaveBeenCalledTimes(2);
      expect(generateSpy).toHaveBeenCalledTimes(2);
      expect(
        turn3Events
          .flatMap((e) => e.content?.parts ?? [])
          .find((p) => p.functionResponse)?.functionResponse,
      ).toEqual({
        id: 'fc-node-multi',
        name: 'surveyWorkflow',
        response: {summary: 'kelp:Pacific:20m'},
      });
      expect(simplifyEvents(turn3Events)).toEqual([
        {author: 'askRegion', text: 'kelp:Pacific'},
        {
          author: 'askDepth',
          text: JSON.stringify({summary: 'kelp:Pacific:20m'}),
        },
        {author: 'rootAgent', functionResponseName: 'surveyWorkflow'},
        {author: 'rootAgent', text: 'All depths surveyed.'},
        {author: 'rootAgent', endOfAgent: true},
      ]);
      expect(turn3Ctx.endOfAgents[rootAgent.name]).toBe(true);
    });

    it('stays paused after structured confirmation on a deferred long-running requireConfirmation tool and on remoteDelivered confirmations', async () => {
      const executeSpy = vi.fn(() => undefined);
      const slowDeleteTool = new FunctionTool({
        name: 'slowDelete',
        description: 'Starts a long-running deletion.',
        parameters: z.object({path: z.string()}),
        isLongRunning: true,
        requireConfirmation: true,
        execute: executeSpy,
      });
      const contentProcessorSpy = vi.spyOn(
        CONTENT_REQUEST_PROCESSOR,
        'runAsync',
      );
      const llm = new ScriptedLlm([
        {
          functionCall: {
            id: 'orig-1',
            name: 'slowDelete',
            args: {path: '/tmp/notes.txt'},
          },
        },
        'Slow deletion finished.',
      ]);
      const generateSpy = vi.spyOn(llm, 'generateContentAsync');
      const rootAgent = new LlmAgent({
        name: 'rootAgent',
        model: llm,
        tools: [slowDeleteTool],
      });

      const sessionService = new InMemorySessionService();
      const session = await sessionService.createSession({
        appName: 'test-app',
        userId: 'test-user',
      });
      await sessionService.appendEvent({
        session,
        event: createEvent({
          invocationId: 'inv-lro-struct-confirm',
          author: 'user',
          content: {role: 'user', parts: [{text: 'delete /tmp/notes.txt'}]},
        }),
      });
      const makeCtx = (remoteDelivered = false) =>
        new InvocationContext({
          invocationId: 'inv-lro-struct-confirm',
          agent: rootAgent,
          session,
          sessionService,
          pluginManager: new PluginManager(),
          resumabilityConfig: createResumabilityConfig({isResumable: true}),
          runConfig: createRunConfig({remoteDelivered}),
        });

      const turn1Events = await resumeAndCollect(rootAgent, makeCtx());
      expect(executeSpy).not.toHaveBeenCalled();
      expect(generateSpy).toHaveBeenCalledTimes(1);
      expect(contentProcessorSpy).toHaveBeenCalledTimes(1);
      const gateCall = turn1Events
        .flatMap((e) => e.content?.parts ?? [])
        .find(
          (p) =>
            p.functionCall?.name === REQUEST_CONFIRMATION_FUNCTION_CALL_NAME,
        )?.functionCall;
      expect(gateCall?.id).toBeDefined();
      const gateId = gateCall?.id ?? 'gate-1';

      // Structured approval arrives with remoteDelivered: true; the gate is
      // ignored and the invocation must stay paused without calling the LLM.
      await sessionService.appendEvent({
        session,
        event: createEvent({
          invocationId: 'inv-lro-struct-confirm',
          author: 'user',
          content: {
            role: 'user',
            parts: [
              {
                functionResponse: {
                  id: gateId,
                  name: REQUEST_CONFIRMATION_FUNCTION_CALL_NAME,
                  response: {confirmed: true},
                },
              },
            ],
          },
        }),
      });
      const remoteIgnoredCtx = makeCtx(true);
      expect(await resumeAndCollect(rootAgent, remoteIgnoredCtx)).toEqual([]);
      expect(executeSpy).not.toHaveBeenCalled();
      expect(contentProcessorSpy).toHaveBeenCalledTimes(1);
      expect(generateSpy).toHaveBeenCalledTimes(1);
      expect(remoteIgnoredCtx.endOfAgents[rootAgent.name]).toBeFalsy();

      // When delivered normally, structured approval runs slowDelete once
      // (deferred undefined return) and stays paused before CONTENT_REQUEST_PROCESSOR.
      const turn2Ctx = makeCtx(false);
      const turn2Events = await resumeAndCollect(rootAgent, turn2Ctx);
      expect(executeSpy).toHaveBeenCalledTimes(1);
      expect(turn2Events).toEqual([]);
      expect(contentProcessorSpy).toHaveBeenCalledTimes(1);
      expect(generateSpy).toHaveBeenCalledTimes(1);
      expect(turn2Ctx.endOfAgents[rootAgent.name]).toBeFalsy();

      // A later user functionResponse for orig-1 completes the invocation.
      await sessionService.appendEvent({
        session,
        event: createEvent({
          invocationId: 'inv-lro-struct-confirm',
          author: 'user',
          content: {
            role: 'user',
            parts: [
              {
                functionResponse: {
                  id: 'orig-1',
                  name: 'slowDelete',
                  response: {deleted: '/tmp/notes.txt'},
                },
              },
            ],
          },
        }),
      });
      const turn3Ctx = makeCtx(false);
      const turn3Events = await resumeAndCollect(rootAgent, turn3Ctx);
      expect(executeSpy).toHaveBeenCalledTimes(1);
      expect(contentProcessorSpy).toHaveBeenCalledTimes(2);
      expect(generateSpy).toHaveBeenCalledTimes(2);
      expect(simplifyEvents(turn3Events)).toEqual([
        {author: 'rootAgent', text: 'Slow deletion finished.'},
        {author: 'rootAgent', endOfAgent: true},
      ]);
      expect(turn3Ctx.endOfAgents[rootAgent.name]).toBe(true);
    });

    it('stays paused when remoteDelivered ignores structured confirmation on a non-long-running requireConfirmation tool', async () => {
      const executeSpy = vi.fn(() => ({deleted: '/tmp/notes.txt'}));
      const deleteTool = new FunctionTool({
        name: 'deleteFile',
        description: 'Deletes a file.',
        parameters: z.object({path: z.string()}),
        requireConfirmation: true,
        execute: executeSpy,
      });
      const contentProcessorSpy = vi.spyOn(
        CONTENT_REQUEST_PROCESSOR,
        'runAsync',
      );
      const llm = new ScriptedLlm([
        {
          functionCall: {
            id: 'orig-fast-1',
            name: 'deleteFile',
            args: {path: '/tmp/notes.txt'},
          },
        },
        'Deleted.',
      ]);
      const generateSpy = vi.spyOn(llm, 'generateContentAsync');
      const rootAgent = new LlmAgent({
        name: 'rootAgent',
        model: llm,
        tools: [deleteTool],
      });

      const sessionService = new InMemorySessionService();
      const session = await sessionService.createSession({
        appName: 'test-app',
        userId: 'test-user',
      });
      await sessionService.appendEvent({
        session,
        event: createEvent({
          invocationId: 'inv-remote-confirm',
          author: 'user',
          content: {role: 'user', parts: [{text: 'delete /tmp/notes.txt'}]},
        }),
      });
      const makeCtx = (remoteDelivered = false) =>
        new InvocationContext({
          invocationId: 'inv-remote-confirm',
          agent: rootAgent,
          session,
          sessionService,
          pluginManager: new PluginManager(),
          resumabilityConfig: createResumabilityConfig({isResumable: true}),
          runConfig: createRunConfig({remoteDelivered}),
        });

      const turn1Events = await resumeAndCollect(rootAgent, makeCtx());
      const gateId =
        turn1Events
          .flatMap((e) => e.content?.parts ?? [])
          .find(
            (p) =>
              p.functionCall?.name === REQUEST_CONFIRMATION_FUNCTION_CALL_NAME,
          )?.functionCall?.id ?? 'gate-fast-1';

      await sessionService.appendEvent({
        session,
        event: createEvent({
          invocationId: 'inv-remote-confirm',
          author: 'user',
          content: {
            role: 'user',
            parts: [
              {
                functionResponse: {
                  id: gateId,
                  name: REQUEST_CONFIRMATION_FUNCTION_CALL_NAME,
                  response: {confirmed: true},
                },
              },
            ],
          },
        }),
      });
      const remoteCtx = makeCtx(true);
      expect(await resumeAndCollect(rootAgent, remoteCtx)).toEqual([]);
      expect(executeSpy).not.toHaveBeenCalled();
      expect(contentProcessorSpy).toHaveBeenCalledTimes(1);
      expect(generateSpy).toHaveBeenCalledTimes(1);
      expect(remoteCtx.endOfAgents[rootAgent.name]).toBeFalsy();
    });

    it('keeps a mixed requireConfirmation plus LRO turn paused after gate approval until the LRO is answered', async () => {
      const confirmSpy = vi.fn(({target}: {target: string}) => ({
        confirmedTarget: target,
      }));
      const lroSpy = vi.fn(() => undefined);
      const confirmTool = new FunctionTool({
        name: 'confirmAction',
        description: 'Requires confirmation before acting.',
        parameters: z.object({target: z.string()}),
        requireConfirmation: true,
        execute: confirmSpy,
      });
      const deferredTool = new FunctionTool({
        name: 'deferredJob',
        description: 'Long-running deferred job.',
        isLongRunning: true,
        execute: lroSpy,
      });
      const contentProcessorSpy = vi.spyOn(
        CONTENT_REQUEST_PROCESSOR,
        'runAsync',
      );
      const llm = new ScriptedLlm([]);
      const scriptedResponses: LlmResponse[] = [
        {
          content: {
            role: 'model',
            parts: [
              {
                functionCall: {
                  id: 'call-confirm-1',
                  name: 'confirmAction',
                  args: {target: 'prod'},
                },
              },
              {
                functionCall: {
                  id: 'call-lro-2',
                  name: 'deferredJob',
                  args: {},
                },
              },
            ],
          },
        },
        {
          content: {
            role: 'model',
            parts: [{text: 'Both confirmAction and deferredJob finished.'}],
          },
        },
      ];
      let llmIndex = 0;
      const generateSpy = vi
        .spyOn(llm, 'generateContentAsync')
        .mockImplementation(async function* () {
          const next = scriptedResponses[llmIndex++];
          if (!next) {
            throw new Error('Unexpected extra LLM call.');
          }
          yield next;
        });

      const rootAgent = new LlmAgent({
        name: 'rootAgent',
        model: llm,
        tools: [confirmTool, deferredTool],
      });
      const sessionService = new InMemorySessionService();
      const session = await sessionService.createSession({
        appName: 'test-app',
        userId: 'test-user',
      });
      await sessionService.appendEvent({
        session,
        event: createEvent({
          invocationId: 'inv-mixed-confirm-lro',
          author: 'user',
          content: {role: 'user', parts: [{text: 'run confirm and lro'}]},
        }),
      });
      const makeCtx = () =>
        new InvocationContext({
          invocationId: 'inv-mixed-confirm-lro',
          agent: rootAgent,
          session,
          sessionService,
          pluginManager: new PluginManager(),
          resumabilityConfig: createResumabilityConfig({isResumable: true}),
          runConfig: createRunConfig(),
        });

      const turn1Events = await resumeAndCollect(rootAgent, makeCtx());
      expect(confirmSpy).not.toHaveBeenCalled();
      expect(lroSpy).toHaveBeenCalledTimes(1);
      expect(contentProcessorSpy).toHaveBeenCalledTimes(1);
      expect(generateSpy).toHaveBeenCalledTimes(1);
      expect(turn1Events.some((e) => e.actions.endOfAgent)).toBe(false);
      const gateId =
        turn1Events
          .flatMap((e) => e.content?.parts ?? [])
          .find(
            (p) =>
              p.functionCall?.name === REQUEST_CONFIRMATION_FUNCTION_CALL_NAME,
          )?.functionCall?.id ?? 'gate-mixed-1';

      // Structured approval executes confirmAction and emits its response,
      // then stays paused before CONTENT_REQUEST_PROCESSOR because call-lro-2
      // from the earlier model turn is still unanswered.
      await sessionService.appendEvent({
        session,
        event: createEvent({
          invocationId: 'inv-mixed-confirm-lro',
          author: 'user',
          content: {
            role: 'user',
            parts: [
              {
                functionResponse: {
                  id: gateId,
                  name: REQUEST_CONFIRMATION_FUNCTION_CALL_NAME,
                  response: {confirmed: true},
                },
              },
            ],
          },
        }),
      });
      const turn2Ctx = makeCtx();
      const turn2Events = await resumeAndCollect(rootAgent, turn2Ctx);
      expect(confirmSpy).toHaveBeenCalledTimes(1);
      expect(contentProcessorSpy).toHaveBeenCalledTimes(1);
      expect(generateSpy).toHaveBeenCalledTimes(1);
      expect(simplifyEvents(turn2Events)).toEqual([
        {author: 'rootAgent', functionResponseName: 'confirmAction'},
      ]);
      expect(turn2Ctx.endOfAgents[rootAgent.name]).toBeFalsy();

      // Answering call-lro-2 unblocks CONTENT_REQUEST_PROCESSOR and completes.
      await sessionService.appendEvent({
        session,
        event: createEvent({
          invocationId: 'inv-mixed-confirm-lro',
          author: 'user',
          content: {
            role: 'user',
            parts: [
              {
                functionResponse: {
                  id: 'call-lro-2',
                  name: 'deferredJob',
                  response: {status: 'done'},
                },
              },
            ],
          },
        }),
      });
      const turn3Ctx = makeCtx();
      const turn3Events = await resumeAndCollect(rootAgent, turn3Ctx);
      expect(contentProcessorSpy).toHaveBeenCalledTimes(2);
      expect(generateSpy).toHaveBeenCalledTimes(2);
      expect(simplifyEvents(turn3Events)).toEqual([
        {
          author: 'rootAgent',
          text: 'Both confirmAction and deferredJob finished.',
        },
        {author: 'rootAgent', endOfAgent: true},
      ]);
      expect(turn3Ctx.endOfAgents[rootAgent.name]).toBe(true);
    });

    it('completes workflow resumption across fresh InvocationContexts after a NodeTool finishes via plain-text resume with undefined output', async () => {
      const researchNode = node(
        (ctx: NodeContext) => {
          const region = ctx.resumeInputs['int-region'];
          if (region === undefined) {
            return new RequestInput({
              interruptId: 'int-region',
              message: 'Which region?',
            });
          }
          return undefined;
        },
        {name: 'researchNode', inputSchema: z.object({topic: z.string()})},
      );
      const deferredJob = new FunctionTool({
        name: 'deferredJob',
        description: 'Long-running deferred job.',
        isLongRunning: true,
        execute: () => undefined,
      });
      const worker = new LlmAgent({
        name: 'worker',
        model: new ScriptedLlm([]),
        tools: [new NodeTool(researchNode), deferredJob],
      });
      const workerResponses: LlmResponse[] = [
        {
          content: {
            role: 'model',
            parts: [
              {
                functionCall: {
                  id: 'fc-node-worker',
                  name: 'researchNode',
                  args: {topic: 'kelp'},
                },
              },
              {
                functionCall: {
                  id: 'lro-worker-2',
                  name: 'deferredJob',
                  args: {},
                },
              },
            ],
          },
        },
        {
          content: {
            role: 'model',
            parts: [{text: 'worker finished after node and LRO'}],
          },
        },
      ];
      let workerCallIdx = 0;
      vi.spyOn(
        worker.canonicalModel,
        'generateContentAsync',
      ).mockImplementation(async function* () {
        const next = workerResponses[workerCallIdx++];
        if (!next) {
          throw new Error('Unexpected extra worker LLM call.');
        }
        yield next;
      });

      const parStage = new ParallelAgent({
        name: 'parStage',
        subAgents: [worker],
      });
      const afterPar = new LlmAgent({
        name: 'afterPar',
        model: new ScriptedLlm(['after parallel done']),
      });
      const seqRoot = new SequentialAgent({
        name: 'seqRoot',
        subAgents: [parStage, afterPar],
      });

      const sessionService = new InMemorySessionService();
      const session = await sessionService.createSession({
        appName: 'test-app',
        userId: 'test-user',
      });
      await sessionService.appendEvent({
        session,
        event: createEvent({
          invocationId: 'inv-node-seq-plain',
          author: 'user',
          content: {role: 'user', parts: [{text: 'run kelp research'}]},
        }),
      });
      const makeCtx = (resuming = false) => {
        const ctx = new InvocationContext({
          invocationId: 'inv-node-seq-plain',
          agent: seqRoot,
          session,
          sessionService,
          pluginManager: new PluginManager(),
          resumabilityConfig: createResumabilityConfig({isResumable: true}),
          runConfig: createRunConfig(),
        });
        if (resuming) {
          ctx.setAgentState(seqRoot.name, {
            agentState: createSequentialAgentState({
              currentSubAgent: parStage.name,
            }),
          });
          ctx.setAgentState(parStage.name, {
            agentState: createBaseAgentState(),
          });
        }
        return ctx;
      };

      const turn1Events = await resumeAndCollect(seqRoot, makeCtx());
      expect(turn1Events.some((e) => e.actions.endOfAgent)).toBe(false);

      // Turn 2 resumes researchNode with plain text in a fresh InvocationContext;
      // the node returns undefined (no non-call content on its sub-branch) and
      // emits fr('fc-node-worker'), while lro-worker-2 keeps the pipeline paused.
      await sessionService.appendEvent({
        session,
        event: createEvent({
          invocationId: 'inv-node-seq-plain',
          author: 'user',
          content: {role: 'user', parts: [{text: 'Pacific'}]},
        }),
      });
      const turn2Ctx = makeCtx(true);
      const turn2Events = await resumeAndCollect(seqRoot, turn2Ctx);
      expect(
        turn2Events.some(
          (e) =>
            e.author === 'worker' &&
            e.content?.parts?.[0]?.functionResponse?.id === 'fc-node-worker',
        ),
      ).toBe(true);
      expect(turn2Ctx.endOfAgents[seqRoot.name]).toBeFalsy();

      // Turn 3 uses another fresh InvocationContext (empty completedNodeToolCallIds)
      // when lro-worker-2 is answered; the already-emitted functionResponse for
      // fc-node-worker keeps worker, parStage, and seqRoot from stalling on the
      // NodeTool sub-branch.
      await sessionService.appendEvent({
        session,
        event: createEvent({
          invocationId: 'inv-node-seq-plain',
          author: 'user',
          content: {
            role: 'user',
            parts: [
              {
                functionResponse: {
                  id: 'lro-worker-2',
                  name: 'deferredJob',
                  response: {status: 'done'},
                },
              },
            ],
          },
        }),
      });
      const turn3Ctx = makeCtx(true);
      const turn3Events = await resumeAndCollect(seqRoot, turn3Ctx);
      expect(simplifyEvents(turn3Events)).toEqual([
        {author: 'worker', text: 'worker finished after node and LRO'},
        {author: 'worker', endOfAgent: true},
        {author: 'parStage', endOfAgent: true},
        {author: 'afterPar', text: 'after parallel done'},
        {author: 'afterPar', endOfAgent: true},
        {author: 'seqRoot', endOfAgent: true},
      ]);
      expect(turn3Ctx.endOfAgents[seqRoot.name]).toBe(true);
    });

    it.each(['structured', 'plainText'] as const)(
      'reaches the LLM and finishes with endOfAgent when rejecting a long-running requireConfirmation tool via %s confirmation',
      async (mode) => {
        const executeSpy = vi.fn(() => undefined);
        const slowDeleteTool = new FunctionTool({
          name: 'slowDelete',
          description: 'Starts a long-running deletion.',
          parameters: z.object({path: z.string()}),
          isLongRunning: true,
          requireConfirmation: true,
          execute: executeSpy,
        });
        const contentProcessorSpy = vi.spyOn(
          CONTENT_REQUEST_PROCESSOR,
          'runAsync',
        );
        const llm = new ScriptedLlm([
          {
            functionCall: {
              id: 'orig-reject-1',
              name: 'slowDelete',
              args: {path: '/tmp/notes.txt'},
            },
          },
          'Understood, I did not delete /tmp/notes.txt.',
        ]);
        const generateSpy = vi.spyOn(llm, 'generateContentAsync');
        const rootAgent = new LlmAgent({
          name: 'rootAgent',
          model: llm,
          tools: [slowDeleteTool],
        });

        const sessionService = new InMemorySessionService();
        const session = await sessionService.createSession({
          appName: 'test-app',
          userId: 'test-user',
        });
        await sessionService.appendEvent({
          session,
          event: createEvent({
            invocationId: `inv-lro-reject-${mode}`,
            author: 'user',
            content: {role: 'user', parts: [{text: 'delete /tmp/notes.txt'}]},
          }),
        });
        const makeCtx = () =>
          new InvocationContext({
            invocationId: `inv-lro-reject-${mode}`,
            agent: rootAgent,
            session,
            sessionService,
            pluginManager: new PluginManager(),
            resumabilityConfig: createResumabilityConfig({isResumable: true}),
            runConfig: createRunConfig({
              plainTextToolConfirmation: mode === 'plainText',
            }),
          });

        const turn1Events = await resumeAndCollect(rootAgent, makeCtx());
        expect(executeSpy).not.toHaveBeenCalled();
        expect(generateSpy).toHaveBeenCalledTimes(1);
        expect(contentProcessorSpy).toHaveBeenCalledTimes(1);
        expect(turn1Events.some((e) => e.actions.endOfAgent)).toBe(false);
        const gateId =
          turn1Events
            .flatMap((e) => e.content?.parts ?? [])
            .find(
              (p) =>
                p.functionCall?.name ===
                REQUEST_CONFIRMATION_FUNCTION_CALL_NAME,
            )?.functionCall?.id ?? 'gate-reject-1';

        await sessionService.appendEvent({
          session,
          event: createEvent({
            invocationId: `inv-lro-reject-${mode}`,
            author: 'user',
            content:
              mode === 'structured'
                ? {
                    role: 'user',
                    parts: [
                      {
                        functionResponse: {
                          id: gateId,
                          name: REQUEST_CONFIRMATION_FUNCTION_CALL_NAME,
                          response: {confirmed: false},
                        },
                      },
                    ],
                  }
                : {role: 'user', parts: [{text: 'no'}]},
          }),
        });

        const turn2Ctx = makeCtx();
        const turn2Events = await resumeAndCollect(rootAgent, turn2Ctx);
        expect(executeSpy).not.toHaveBeenCalled();
        expect(contentProcessorSpy).toHaveBeenCalledTimes(2);
        expect(generateSpy).toHaveBeenCalledTimes(2);
        expect(
          turn2Events
            .flatMap((e) => e.content?.parts ?? [])
            .find((p) => p.functionResponse?.id === 'orig-reject-1')
            ?.functionResponse,
        ).toEqual({
          id: 'orig-reject-1',
          name: 'slowDelete',
          response: {error: 'This tool call is rejected.'},
        });
        expect(simplifyEvents(turn2Events)).toEqual([
          {author: 'rootAgent', functionResponseName: 'slowDelete'},
          {
            author: 'rootAgent',
            text: 'Understood, I did not delete /tmp/notes.txt.',
          },
          {author: 'rootAgent', endOfAgent: true},
        ]);
        expect(turn2Ctx.endOfAgents[rootAgent.name]).toBe(true);
      },
    );

    it.each([
      {
        caseName:
          'when plainTextToolConfirmation remains true across all turns',
        turn1PlainText: true,
        turn3PlainText: true,
      },
      {
        caseName:
          'when turn 2 rejects via plain-text no with plainTextToolConfirmation true and turn 3 answers deferredJob with plainTextToolConfirmation false',
        turn1PlainText: false,
        turn3PlainText: false,
      },
    ])(
      'finishes a mixed [slowDelete, deferredJob] turn and sets endOfAgent on turn 3 $caseName',
      async ({turn1PlainText, turn3PlainText}) => {
        const slowDeleteSpy = vi.fn(() => undefined);
        const deferredSpy = vi.fn(() => undefined);
        const slowDeleteTool = new FunctionTool({
          name: 'slowDelete',
          description: 'Requires confirmation and is long-running.',
          parameters: z.object({path: z.string()}),
          isLongRunning: true,
          requireConfirmation: true,
          execute: slowDeleteSpy,
        });
        const deferredJob = new FunctionTool({
          name: 'deferredJob',
          description: 'Long-running deferred job.',
          isLongRunning: true,
          execute: deferredSpy,
        });
        const contentProcessorSpy = vi.spyOn(
          CONTENT_REQUEST_PROCESSOR,
          'runAsync',
        );
        const llm = new ScriptedLlm([]);
        const responses: LlmResponse[] = [
          {
            content: {
              role: 'model',
              parts: [
                {
                  functionCall: {
                    id: 'orig-del-1',
                    name: 'slowDelete',
                    args: {path: '/tmp/a'},
                  },
                },
                {
                  functionCall: {
                    id: 'lro-other-2',
                    name: 'deferredJob',
                    args: {},
                  },
                },
              ],
            },
          },
          {
            content: {
              role: 'model',
              parts: [{text: 'Delete rejected and deferred job finished.'}],
            },
          },
        ];
        let callIdx = 0;
        const generateSpy = vi
          .spyOn(llm, 'generateContentAsync')
          .mockImplementation(async function* () {
            const next = responses[callIdx++];
            if (!next) {
              throw new Error('Unexpected extra LLM call.');
            }
            yield next;
          });

        const rootAgent = new LlmAgent({
          name: 'rootAgent',
          model: llm,
          tools: [slowDeleteTool, deferredJob],
        });
        const sessionService = new InMemorySessionService();
        const session = await sessionService.createSession({
          appName: 'test-app',
          userId: 'test-user',
        });
        const invocationId = `inv-mixed-lro-plain-reject-${String(turn3PlainText)}`;
        await sessionService.appendEvent({
          session,
          event: createEvent({
            invocationId,
            author: 'user',
            content: {role: 'user', parts: [{text: 'run delete and job'}]},
          }),
        });
        const makeCtx = (plainTextToolConfirmation: boolean) =>
          new InvocationContext({
            invocationId,
            agent: rootAgent,
            session,
            sessionService,
            pluginManager: new PluginManager(),
            resumabilityConfig: createResumabilityConfig({isResumable: true}),
            runConfig: createRunConfig({plainTextToolConfirmation}),
          });

        await resumeAndCollect(rootAgent, makeCtx(turn1PlainText));
        expect(slowDeleteSpy).not.toHaveBeenCalled();
        expect(deferredSpy).toHaveBeenCalledTimes(1);
        expect(contentProcessorSpy).toHaveBeenCalledTimes(1);
        expect(generateSpy).toHaveBeenCalledTimes(1);

        // Plain-text 'no' rejects slowDelete while lro-other-2 stays paused.
        await sessionService.appendEvent({
          session,
          event: createEvent({
            invocationId,
            author: 'user',
            content: {role: 'user', parts: [{text: 'no'}]},
          }),
        });
        const turn2Ctx = makeCtx(true);
        const turn2Events = await resumeAndCollect(rootAgent, turn2Ctx);
        expect(slowDeleteSpy).not.toHaveBeenCalled();
        expect(contentProcessorSpy).toHaveBeenCalledTimes(1);
        expect(generateSpy).toHaveBeenCalledTimes(1);
        expect(simplifyEvents(turn2Events)).toEqual([
          {author: 'rootAgent', functionResponseName: 'slowDelete'},
        ]);
        expect(turn2Ctx.endOfAgents[rootAgent.name]).toBeFalsy();

        // Answering lro-other-2 reaches the model and sets endOfAgent.
        await sessionService.appendEvent({
          session,
          event: createEvent({
            invocationId,
            author: 'user',
            content: {
              role: 'user',
              parts: [
                {
                  functionResponse: {
                    id: 'lro-other-2',
                    name: 'deferredJob',
                    response: {status: 'done'},
                  },
                },
              ],
            },
          }),
        });
        const turn3Ctx = makeCtx(turn3PlainText);
        const turn3Events = await resumeAndCollect(rootAgent, turn3Ctx);
        expect(contentProcessorSpy).toHaveBeenCalledTimes(2);
        expect(generateSpy).toHaveBeenCalledTimes(2);
        expect(simplifyEvents(turn3Events)).toEqual([
          {
            author: 'rootAgent',
            text: 'Delete rejected and deferred job finished.',
          },
          {author: 'rootAgent', endOfAgent: true},
        ]);
        expect(turn3Ctx.endOfAgents[rootAgent.name]).toBe(true);
      },
    );

    it('replays unexecuted non-long-running calls on a crashed mixed [fastTool, lroTool] turn once the LRO is answered', async () => {
      const fastSpy = vi.fn(async () => ({fastResult: 'recovered'}));
      const lroSpy = vi.fn(async () => ({status: 'should-not-reexecute'}));
      const fastTool = new FunctionTool({
        name: 'fastTool',
        description: 'Fast synchronous tool.',
        execute: fastSpy,
      });
      const lroTool = new FunctionTool({
        name: 'lroTool',
        description: 'Long-running tool.',
        isLongRunning: true,
        execute: lroSpy,
      });

      const recordedContents: Array<LlmRequest['contents']> = [];
      class CapturingLlm extends BaseLlm {
        constructor() {
          super({model: 'capturing-crash-llm'});
        }

        override async *generateContentAsync(
          request: LlmRequest,
        ): AsyncGenerator<LlmResponse, void, void> {
          recordedContents.push(request.contents);
          yield {
            content: {
              role: 'model',
              parts: [{text: 'final answer with recovered fast tool'}],
            },
          };
        }

        override async connect(): Promise<BaseLlmConnection> {
          throw new Error('Live connection is not supported.');
        }
      }

      const llm = new CapturingLlm();
      const generateSpy = vi.spyOn(llm, 'generateContentAsync');
      const rootAgent = new LlmAgent({
        name: 'rootAgent',
        model: llm,
        tools: [fastTool, lroTool],
      });
      const sessionService = new InMemorySessionService();
      const session = await sessionService.createSession({
        appName: 'test-app',
        userId: 'test-user',
      });
      // Simulate crash right after saving fc[fast-1, lro-1] before postprocessing ran.
      await sessionService.appendEvent({
        session,
        event: createEvent({
          invocationId: 'inv-crash-mixed',
          author: 'user',
          content: {role: 'user', parts: [{text: 'run fast and lro'}]},
        }),
      });
      await sessionService.appendEvent({
        session,
        event: createEvent({
          invocationId: 'inv-crash-mixed',
          author: 'rootAgent',
          content: {
            role: 'model',
            parts: [
              {functionCall: {id: 'fast-1', name: 'fastTool', args: {}}},
              {functionCall: {id: 'lro-1', name: 'lroTool', args: {}}},
            ],
          },
          longRunningToolIds: ['lro-1'],
        }),
      });
      const makeCtx = () =>
        new InvocationContext({
          invocationId: 'inv-crash-mixed',
          agent: rootAgent,
          session,
          sessionService,
          pluginManager: new PluginManager(),
          resumabilityConfig: createResumabilityConfig({isResumable: true}),
          runConfig: createRunConfig(),
        });

      // Resuming while lro-1 is unresolved stays paused without calling tools or LLM.
      expect(await resumeAndCollect(rootAgent, makeCtx())).toEqual([]);
      expect(fastSpy).not.toHaveBeenCalled();
      expect(lroSpy).not.toHaveBeenCalled();
      expect(generateSpy).not.toHaveBeenCalled();

      // Once user answers lro-1, fast-1 replays without re-running lro-1, then LLM receives both responses.
      await sessionService.appendEvent({
        session,
        event: createEvent({
          invocationId: 'inv-crash-mixed',
          author: 'user',
          content: {
            role: 'user',
            parts: [
              {
                functionResponse: {
                  id: 'lro-1',
                  name: 'lroTool',
                  response: {status: 'done'},
                },
              },
            ],
          },
        }),
      });
      const resumedCtx = makeCtx();
      const resumedEvents = await resumeAndCollect(rootAgent, resumedCtx);
      expect(fastSpy).toHaveBeenCalledTimes(1);
      expect(lroSpy).not.toHaveBeenCalled();
      expect(generateSpy).toHaveBeenCalledTimes(1);
      expect(recordedContents[0]?.at(-1)?.parts).toEqual([
        {
          functionResponse: {
            id: 'lro-1',
            name: 'lroTool',
            response: {status: 'done'},
          },
        },
        {
          functionResponse: {
            id: 'fast-1',
            name: 'fastTool',
            response: {fastResult: 'recovered'},
          },
        },
      ]);
      expect(simplifyEvents(resumedEvents)).toEqual([
        {author: 'rootAgent', functionResponseName: 'fastTool'},
        {
          author: 'rootAgent',
          text: 'final answer with recovered fast tool',
        },
        {author: 'rootAgent', endOfAgent: true},
      ]);
      expect(resumedCtx.endOfAgents[rootAgent.name]).toBe(true);
    });

    it('completes across fresh InvocationContexts when a silent NodeTool with zero sub-branch events is paired with another LRO', async () => {
      const silentNode = node(() => undefined, {
        name: 'silentNode',
        inputSchema: z.object({topic: z.string()}),
      });
      const deferredJob = new FunctionTool({
        name: 'deferredJob',
        description: 'Long-running deferred job.',
        isLongRunning: true,
        execute: () => undefined,
      });
      const llm = new ScriptedLlm([]);
      const responses: LlmResponse[] = [
        {
          content: {
            role: 'model',
            parts: [
              {
                functionCall: {
                  id: 'fc-silent-node',
                  name: 'silentNode',
                  args: {topic: 'kelp'},
                },
              },
              {
                functionCall: {
                  id: 'lro-paired-2',
                  name: 'deferredJob',
                  args: {},
                },
              },
            ],
          },
        },
        {
          content: {
            role: 'model',
            parts: [{text: 'Completed after silent NodeTool and LRO.'}],
          },
        },
      ];
      let callIdx = 0;
      const generateSpy = vi
        .spyOn(llm, 'generateContentAsync')
        .mockImplementation(async function* () {
          const next = responses[callIdx++];
          if (!next) {
            throw new Error('Unexpected extra LLM call.');
          }
          yield next;
        });
      const rootAgent = new LlmAgent({
        name: 'rootAgent',
        model: llm,
        tools: [new NodeTool(silentNode), deferredJob],
      });
      const sessionService = new InMemorySessionService();
      const session = await sessionService.createSession({
        appName: 'test-app',
        userId: 'test-user',
      });
      await sessionService.appendEvent({
        session,
        event: createEvent({
          invocationId: 'inv-silent-node-paired',
          author: 'user',
          content: {role: 'user', parts: [{text: 'run silent node and lro'}]},
        }),
      });
      const makeCtx = () =>
        new InvocationContext({
          invocationId: 'inv-silent-node-paired',
          agent: rootAgent,
          session,
          sessionService,
          pluginManager: new PluginManager(),
          resumabilityConfig: createResumabilityConfig({isResumable: true}),
          runConfig: createRunConfig(),
        });

      const turn1Events = await resumeAndCollect(rootAgent, makeCtx());
      expect(generateSpy).toHaveBeenCalledTimes(1);
      expect(turn1Events.some((e) => e.actions.endOfAgent)).toBe(false);
      // Confirm silentNode emitted zero events on any sub-branch.
      expect(session.events.some((e) => Boolean(e.branch))).toBe(false);

      // Fresh InvocationContext has empty completedNodeToolCallIds when lro-paired-2 is answered.
      await sessionService.appendEvent({
        session,
        event: createEvent({
          invocationId: 'inv-silent-node-paired',
          author: 'user',
          content: {
            role: 'user',
            parts: [
              {
                functionResponse: {
                  id: 'lro-paired-2',
                  name: 'deferredJob',
                  response: {status: 'done'},
                },
              },
            ],
          },
        }),
      });
      const turn2Ctx = makeCtx();
      const turn2Events = await resumeAndCollect(rootAgent, turn2Ctx);
      expect(generateSpy).toHaveBeenCalledTimes(2);
      expect(simplifyEvents(turn2Events)).toEqual([
        {
          author: 'rootAgent',
          text: 'Completed after silent NodeTool and LRO.',
        },
        {author: 'rootAgent', endOfAgent: true},
      ]);
      expect(turn2Ctx.endOfAgents[rootAgent.name]).toBe(true);
    });

    it('replays unexecuted non-long-running calls when a contentless stateDelta user event trails the LRO response', async () => {
      const fastSpy = vi.fn(async () => ({fastResult: 'recovered'}));
      const lroSpy = vi.fn(async () => ({status: 'pending'}));
      const fastTool = new FunctionTool({
        name: 'fastTool',
        description: 'Fast synchronous tool.',
        execute: fastSpy,
      });
      const lroTool = new FunctionTool({
        name: 'lroTool',
        description: 'Long-running tool.',
        isLongRunning: true,
        execute: lroSpy,
      });

      const llm = new ScriptedLlm(['completed after trailing stateDelta']);
      const rootAgent = new LlmAgent({
        name: 'rootAgent',
        model: llm,
        tools: [fastTool, lroTool],
      });
      const ctx = await createResumableInvocationContext(
        rootAgent,
        [
          createEvent({
            invocationId: 'inv-crash-state-delta',
            author: 'user',
            content: {role: 'user', parts: [{text: 'run fast and lro'}]},
          }),
          createEvent({
            invocationId: 'inv-crash-state-delta',
            author: 'rootAgent',
            content: {
              role: 'model',
              parts: [
                {functionCall: {id: 'fast-1', name: 'fastTool', args: {}}},
                {functionCall: {id: 'lro-1', name: 'lroTool', args: {}}},
              ],
            },
            longRunningToolIds: ['lro-1'],
          }),
          createEvent({
            invocationId: 'inv-crash-state-delta',
            author: 'user',
            content: {
              role: 'user',
              parts: [
                {
                  functionResponse: {
                    id: 'lro-1',
                    name: 'lroTool',
                    response: {status: 'done'},
                  },
                },
              ],
            },
          }),
          createEvent({
            invocationId: 'inv-crash-state-delta',
            author: 'user',
            actions: createEventActions({stateDelta: {resumedNote: 'ok'}}),
          }),
        ],
        'inv-crash-state-delta',
      );
      ctx.agentStates[rootAgent.name] = createBaseAgentState();

      const resumedEvents = await resumeAndCollect(rootAgent, ctx);
      expect(fastSpy).toHaveBeenCalledTimes(1);
      expect(lroSpy).not.toHaveBeenCalled();
      expect(simplifyEvents(resumedEvents)).toEqual([
        {author: 'rootAgent', functionResponseName: 'fastTool'},
        {
          author: 'rootAgent',
          text: 'completed after trailing stateDelta',
        },
        {author: 'rootAgent', endOfAgent: true},
      ]);
    });
  });
});
