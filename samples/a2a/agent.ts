/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * A2A: AgentCard generation, A2AAgentExecutor, and RemoteA2AAgent
 * ../../docs/guides/a2a/index.md
 *
 * A deterministic `BaseAgent` that exercises the A2A surface end to end in
 * memory without calling a live model or opening a network socket:
 * - `getA2AAgentCard` builds the `AgentCard` for a worker agent.
 * - `A2AAgentExecutor` runs the worker agent through `InMemoryRunner` and
 *   converts its tool-call, tool-response, and text `Event` objects into A2A
 *   `Task`, `TaskArtifactUpdateEvent`, and `TaskStatusUpdateEvent` payloads.
 * - `RemoteA2AAgent` consumes that A2A stream via an in-memory `Client` and
 *   reconstructs ADK `Event` objects on the caller side.
 *
 * Run (offline, no API key):
 *   npm run sample -- samples/a2a/agent.ts
 */

import type {MessageSendParams} from '@a2a-js/sdk';
import type {Client} from '@a2a-js/sdk/client';
import {ExecutionEventBus, RequestContext} from '@a2a-js/sdk/server';
import {
  A2AAgentExecutor,
  type A2AEvent,
  type A2APartToGenAIPartConverter,
  type A2ARequestToAgentRunRequestConverter,
  A2AStreamEventData,
  type AdkEventToA2AEventsConverter,
  AGENT_CARD_PATH,
  AgentCardBuilder,
  type AgentRunRequest,
  BaseAgent,
  convertA2ARequestToAgentRunRequest,
  convertEventToA2AEvents,
  createEvent,
  Event,
  type GenAIPartToA2APartConverter,
  getA2AAgentCard,
  getFunctionCalls,
  getFunctionResponses,
  InMemoryRunner,
  InvocationContext,
  RemoteA2AAgent,
  stringifyContent,
  toA2APart,
  toGenAIPart,
} from '@google/adk';

class OrderStatusWorkerAgent extends BaseAgent {
  constructor() {
    super({
      name: 'order_status_worker',
      description: 'Looks up shipping status for an order.',
    });
  }

  protected override async *runAsyncImpl(
    ctx: InvocationContext,
  ): AsyncGenerator<Event, void, void> {
    yield createEvent({
      invocationId: ctx.invocationId,
      author: this.name,
      branch: ctx.branch,
      content: {
        role: 'model',
        parts: [
          {
            functionCall: {
              id: 'call-order-42',
              name: 'fetchOrderStatus',
              args: {orderId: 'ORD-42'},
            },
          },
        ],
      },
    });

    yield createEvent({
      invocationId: ctx.invocationId,
      author: this.name,
      branch: ctx.branch,
      content: {
        role: 'user',
        parts: [
          {
            functionResponse: {
              id: 'call-order-42',
              name: 'fetchOrderStatus',
              response: {orderId: 'ORD-42', status: 'SHIPPED'},
            },
          },
        ],
      },
    });

    const source = ctx.session.state['orderLookupSource'];
    const suffix = typeof source === 'string' ? ` (via ${source})` : '';

    yield createEvent({
      invocationId: ctx.invocationId,
      author: this.name,
      branch: ctx.branch,
      content: {
        role: 'model',
        parts: [{text: `Order ORD-42 has status SHIPPED${suffix}.`}],
      },
    });
  }

  protected override async *runLiveImpl(
    ctx: InvocationContext,
  ): AsyncGenerator<Event, void, void> {
    yield* this.runAsyncImpl(ctx);
  }
}

/**
 * Creates an in-memory A2A `Client` backed directly by `executor.execute(...)`
 * so `RemoteA2AAgent` can stream A2A events without binding a network port.
 */
function createInMemoryA2AClient(
  executor: A2AAgentExecutor,
  recordedA2AEvents?: A2AStreamEventData[],
): Client {
  const streamAdapter = {
    async *sendMessageStream(
      params: MessageSendParams,
    ): AsyncGenerator<A2AStreamEventData, void, undefined> {
      const busEvents: A2AStreamEventData[] = [];
      const eventBus: ExecutionEventBus = {
        publish(event) {
          busEvents.push(event);
          recordedA2AEvents?.push(event);
        },
        on() {
          return this;
        },
        off() {
          return this;
        },
        once() {
          return this;
        },
        removeAllListeners() {
          return this;
        },
        finished() {},
      };
      const requestContext = new RequestContext(
        params.message,
        params.message.taskId ?? 'task-ord-42',
        params.message.contextId ?? 'ctx-ord-42',
      );

      await executor.execute(requestContext, eventBus);
      for (const item of busEvents) {
        yield item;
      }
    },
  };
  return streamAdapter as unknown as Client;
}

class CustomConverterWorkerAgent extends BaseAgent {
  constructor() {
    super({
      name: 'customConverterWorker',
      description: 'Emits public and internal parts for custom conversion.',
    });
  }

  protected override async *runAsyncImpl(
    ctx: InvocationContext,
  ): AsyncGenerator<Event, void, void> {
    yield createEvent({
      invocationId: ctx.invocationId,
      author: this.name,
      branch: ctx.branch,
      content: {
        role: 'model',
        parts: [
          {text: 'internal:omit-from-peer'},
          {text: 'Order ORD-42 packed'},
          {inlineData: {data: 'T1JELTQ2', mimeType: 'text/plain'}},
        ],
      },
    });
  }

  protected override async *runLiveImpl(
    ctx: InvocationContext,
  ): AsyncGenerator<Event, void, void> {
    yield* this.runAsyncImpl(ctx);
  }
}

async function runCustomPartConverterDemo(): Promise<string> {
  const customWorker = new CustomConverterWorkerAgent();
  const customCard = await getA2AAgentCard(customWorker, [
    {url: 'http://localhost:8000/jsonrpc', transport: 'JSONRPC'},
  ]);

  const genAIPartConverter: GenAIPartToA2APartConverter = (part) => {
    if (part.text?.startsWith('internal:')) {
      return undefined;
    }
    if (part.text) {
      return [toA2APart(part), {kind: 'data', data: {tag: 'audited'}}];
    }
    return toA2APart(part);
  };

  const a2aPartConverter: A2APartToGenAIPartConverter = (a2aPart) => {
    if (a2aPart.kind === 'data' && 'tag' in a2aPart.data) {
      return {text: `[tag:${String(a2aPart.data['tag'])}]`};
    }
    return toGenAIPart(a2aPart);
  };

  const executor = new A2AAgentExecutor({
    runner: new InMemoryRunner({
      agent: customWorker,
      appName: customWorker.name,
    }),
    a2aPartConverter,
    genAIPartConverter,
  });
  const remoteAgent = new RemoteA2AAgent({
    name: 'customConverterPeer',
    agentCard: customCard,
    client: createInMemoryA2AClient(executor),
    genAIPartConverter,
    a2aPartConverter,
  });

  const runner = new InMemoryRunner({
    agent: remoteAgent,
    appName: 'custom-converter-app',
  });
  const session = await runner.sessionService.createSession({
    appName: 'custom-converter-app',
    userId: 'caller-user',
  });

  const texts: string[] = [];
  for await (const event of runner.runAsync({
    userId: session.userId,
    sessionId: session.id,
    newMessage: {role: 'user', parts: [{text: 'Pack order ORD-42'}]},
  })) {
    const content = stringifyContent(event);
    if (content) {
      texts.push(content);
    }
  }
  return texts.join(' ');
}

class A2AShowcaseAgent extends BaseAgent {
  constructor() {
    super({
      name: 'a2a_showcase_agent',
      description:
        'Demonstrates AgentCard generation, A2AAgentExecutor event conversion, and RemoteA2AAgent streaming in memory.',
    });
  }

  protected override async *runAsyncImpl(
    ctx: InvocationContext,
  ): AsyncGenerator<Event, void, void> {
    const worker = new OrderStatusWorkerAgent();
    const builderCard = await new AgentCardBuilder({
      agent: worker,
      rpcUrl: 'http://localhost:8000/a2a/',
      agentVersion: '1.0.0',
      defaultSkillSecurity: [{bearer: []}],
      securitySchemes: {
        bearer: {type: 'http', scheme: 'Bearer'},
      },
    }).build();
    const card = await getA2AAgentCard(worker, [
      {url: 'http://localhost:8000/jsonrpc', transport: 'JSONRPC'},
    ]);

    const workerRunner = new InMemoryRunner({
      agent: worker,
      appName: worker.name,
    });
    const requestConverter: A2ARequestToAgentRunRequestConverter = (
      request,
      partConverter,
    ): AgentRunRequest => ({
      ...convertA2ARequestToAgentRunRequest(request, partConverter),
      stateDelta: {orderLookupSource: 'a2a'},
    });
    const eventConverter: AdkEventToA2AEventsConverter = (
      params,
    ): readonly A2AEvent[] => {
      const calls = getFunctionCalls(params.adkEvent);
      const events = convertEventToA2AEvents(params);
      if (calls.length === 0) {
        return events;
      }
      const workingUpdate: A2AEvent = {
        kind: 'status-update',
        taskId: params.taskId,
        contextId: params.contextId,
        final: false,
        status: {
          state: 'working',
          message: {
            kind: 'message',
            messageId: `status-${params.adkEvent.id}`,
            role: 'agent',
            parts: [{kind: 'text', text: `Running ${calls[0].name}...`}],
          },
        },
      };
      return [workingUpdate, ...events];
    };
    const executor = new A2AAgentExecutor({
      runner: workerRunner,
      requestConverter,
      eventConverter,
    });
    const a2aEvents: A2AStreamEventData[] = [];
    const client = createInMemoryA2AClient(executor, a2aEvents);

    const remoteAgent = new RemoteA2AAgent({
      name: 'remote_order_agent',
      agentCard: card,
      client,
    });

    const callerRunner = new InMemoryRunner({
      agent: remoteAgent,
      appName: 'a2a_caller_app',
    });
    const callerSession = await callerRunner.sessionService.createSession({
      appName: 'a2a_caller_app',
      userId: 'caller-user',
    });

    const reconstructedEvents: Event[] = [];
    for await (const event of callerRunner.runAsync({
      userId: callerSession.userId,
      sessionId: callerSession.id,
      newMessage: {
        role: 'user',
        parts: [{text: 'Check order ORD-42'}],
      },
    })) {
      reconstructedEvents.push(event);
    }

    const callNames = reconstructedEvents.flatMap((event) =>
      getFunctionCalls(event).map((call) => call.name),
    );
    const responseNames = reconstructedEvents.flatMap((event) =>
      getFunctionResponses(event).map((resp) => resp.name),
    );
    const progressThoughts = reconstructedEvents.flatMap((event) =>
      (event.content?.parts ?? [])
        .filter((part) => part.thought && part.text)
        .map((part) => part.text ?? ''),
    );
    const finalText = reconstructedEvents
      .map((event) => stringifyContent(event))
      .filter((text) => text.length > 0)
      .join(' ');
    const customConverterReply = await runCustomPartConverterDemo();

    const lines = [
      `Agent card path constant: ${AGENT_CARD_PATH}`,
      `AgentCardBuilder card: ${builderCard.name} v${builderCard.version} @ ${builderCard.url}`,
      `Agent card: ${card.name} (${card.preferredTransport}, skills: ${card.skills.map((s) => s.id).join(', ')})`,
      `A2A stream events published: ${a2aEvents.map((e) => e.kind).join(', ')}`,
      `Reconstructed ADK events: ${reconstructedEvents.length} (calls: ${callNames.join(', ')}; responses: ${responseNames.join(', ')})`,
      `In-progress thoughts: ${progressThoughts.join(', ')}`,
      `Remote reply: ${finalText}`,
      `Custom converter reply: ${customConverterReply}`,
    ];

    yield createEvent({
      invocationId: ctx.invocationId,
      author: this.name,
      branch: ctx.branch,
      content: {
        role: 'model',
        parts: [{text: lines.join('\n')}],
      },
    });
  }

  protected override async *runLiveImpl(
    ctx: InvocationContext,
  ): AsyncGenerator<Event, void, void> {
    yield* this.runAsyncImpl(ctx);
  }
}

export const rootAgent = new A2AShowcaseAgent();
