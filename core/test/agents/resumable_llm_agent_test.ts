/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  BaseAgent,
  BaseLlm,
  BaseLlmConnection,
  BaseLlmRequestProcessor,
  createBaseAgentState,
  createEvent,
  createEventActions,
  createResumabilityConfig,
  createRunConfig,
  createSession,
  Event,
  FunctionTool,
  InMemoryRunner,
  InMemorySessionService,
  InvocationContext,
  LlmAgent,
  LlmRequest,
  LlmResponse,
  PluginManager,
} from '@google/adk';
import {Part} from '@google/genai';
import {describe, expect, it} from 'vitest';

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

  it('throws when active agent state encounters an unmatched user message', async () => {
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
            content: {role: 'user', parts: [{text: 'plain user input'}]},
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
});
