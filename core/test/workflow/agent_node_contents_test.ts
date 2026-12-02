/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * What an `LlmAgent` sees when it runs as a workflow node: the input the graph
 * handed it, and nothing else. The node input is appended as the agent's user
 * turn and predecessor outputs reach it through the instruction scope, so
 * leaving the surrounding conversation in duplicates the one and leaks the
 * other.
 */

import {describe, expect, it} from 'vitest';
import {z} from 'zod/v4';
import {LlmAgent} from '../../src/agents/llm_agent.js';
import {createEvent, Event} from '../../src/events/event.js';
import {BaseLlm} from '../../src/models/base_llm.js';
import type {BaseLlmConnection} from '../../src/models/base_llm_connection.js';
import type {LlmRequest} from '../../src/models/llm_request.js';
import type {LlmResponse} from '../../src/models/llm_response.js';
import {LLMRegistry} from '../../src/models/registry.js';
import {Runner} from '../../src/runner/runner.js';
import {InMemorySessionService} from '../../src/sessions/in_memory_session_service.js';
import {FunctionTool} from '../../src/tools/function_tool.js';
import {AsyncQueue} from '../../src/utils/async_queue.js';
import {node} from '../../src/workflow/node.js';
import {NodeContext} from '../../src/workflow/node_context.js';
import {FunctionNode} from '../../src/workflow/nodes/function_node.js';
import {Workflow} from '../../src/workflow/workflow.js';
import {createIc} from './test_helpers.js';

const requests: LlmRequest[] = [];

/** Captures each request and answers with a fixed reply. */
class CaptureLlm extends BaseLlm {
  static override readonly supportedModels = [/capture-.*/];

  override async *generateContentAsync(
    llmRequest: LlmRequest,
  ): AsyncGenerator<LlmResponse, void> {
    requests.push(
      structuredClone({contents: llmRequest.contents}) as LlmRequest,
    );
    yield {content: {role: 'model', parts: [{text: 'ok'}]}} as LlmResponse;
  }

  override connect(): Promise<BaseLlmConnection> {
    throw new Error('not supported');
  }
}
LLMRegistry.register(CaptureLlm);

async function drive(wf: Workflow, input: unknown): Promise<void> {
  const channel = new AsyncQueue<Event>();
  const root = new NodeContext({
    invocationContext: createIc(),
    channel,
    nodePath: '',
    runId: 'root',
  });
  const run = root.runNode(wf, input, {useAsOutput: true}).then(
    () => channel.close(),
    (err) => channel.fail(err),
  );
  for await (const _event of channel) {
    // drain
  }
  await run;
}

const texts = (request: Pick<LlmRequest, 'contents'>): string[] =>
  (request.contents ?? []).flatMap((c) =>
    (c.parts ?? []).map((p) => p.text ?? ''),
  );

describe('LlmAgent as a workflow node — request contents', () => {
  it('sees its node input once, not the user turn as well', async () => {
    requests.length = 0;
    const agent = new LlmAgent({
      name: 'agent',
      model: 'capture-1',
      instruction: 'answer',
    });
    const wf = new Workflow({name: 'wf', edges: [['START', agent]]});

    await drive(wf, 'hello');

    expect(requests).toHaveLength(1);
    expect(texts(requests[0])).toEqual(['hello']);
  });

  it('does not inherit a predecessor node output that emitted no content', async () => {
    requests.length = 0;
    const produce = node(
      (_c: NodeContext, value: string) =>
        createEvent({output: `wrapped:${value}`}),
      {name: 'produce'},
    );
    const agent = new LlmAgent({
      name: 'agent',
      model: 'capture-1',
      instruction: 'answer',
    });
    const wf = new Workflow({name: 'wf', edges: [['START', produce, agent]]});

    await drive(wf, 'hello');

    expect(requests).toHaveLength(1);
    expect(texts(requests[0])).toEqual(['wrapped:hello']);
  });

  it('keeps its node input out of the stored session', async () => {
    requests.length = 0;
    const produce = node(
      (_c: NodeContext, value: string) => ({wrapped: value}),
      {name: 'produce'},
    );
    const agent = new LlmAgent({
      name: 'agent',
      model: 'capture-1',
      instruction: 'answer',
    });
    const wf = new Workflow({name: 'wf', edges: [['START', produce, agent]]});
    const sessionService = new InMemorySessionService();
    const session = await sessionService.createSession({
      appName: 'app',
      userId: 'u1',
    });
    const runner = new Runner({appName: 'app', agent: wf, sessionService});

    for await (const _event of runner.runAsync({
      userId: 'u1',
      sessionId: session.id,
      newMessage: {role: 'user', parts: [{text: 'hello'}]},
    })) {
      // drain
    }

    const stored = await sessionService.getSession({
      appName: 'app',
      userId: 'u1',
      sessionId: session.id,
    });
    const userTexts = stored!.events
      .filter((e) => e.author === 'user')
      .flatMap((e) => (e.content?.parts ?? []).map((p) => p.text));
    expect(userTexts).toEqual(['hello']);
    expect(texts(requests[0])).toEqual(['{"wrapped":"hello"}']);
  });

  it('honours an explicit includeContents', async () => {
    requests.length = 0;
    const agent = new LlmAgent({
      name: 'agent',
      model: 'capture-1',
      instruction: 'answer',
      includeContents: 'default',
    });
    const wf = new Workflow({name: 'wf', edges: [['START', agent]]});

    await drive(wf, 'hello');

    expect(agent.includeContents).toBe('default');
    expect(texts(requests[0])).toContain('hello');
  });

  it('keeps nodeInput when a parent FunctionNode yields concurrently', async () => {
    requests.length = 0;
    let signalChildStarted!: () => void;
    const childStarted = new Promise<void>((resolve) => {
      signalChildStarted = resolve;
    });
    let releaseChild!: () => void;
    const parentEventObserved = new Promise<void>((resolve) => {
      releaseChild = resolve;
    });
    const child = new LlmAgent({
      name: 'child_worker',
      model: 'capture-1',
      mode: 'single_turn',
      includeContents: 'none',
      isolationScope: true,
      instruction: 'answer',
      beforeAgentCallback: async () => {
        signalChildStarted();
        await parentEventObserved;
        return undefined;
      },
    });
    const orchestrator = new FunctionNode('orchestrator', async function* (
      ctx: NodeContext,
    ) {
      const childPromise = ctx.runNode(child, 'Analyze quarterly revenue', {
        useSubBranch: true,
      });
      await childStarted;
      yield createEvent({
        author: 'orchestrator',
        content: {role: 'model', parts: [{text: 'Checking status...'}]},
      });
      const result = await childPromise;
      yield result.output;
    });
    const wf = new Workflow({name: 'wf', edges: [['START', orchestrator]]});
    const sessionService = new InMemorySessionService();
    const session = await sessionService.createSession({
      appName: 'app',
      userId: 'u1',
    });
    const runner = new Runner({appName: 'app', agent: wf, sessionService});

    for await (const event of runner.runAsync({
      userId: 'u1',
      sessionId: session.id,
      newMessage: {role: 'user', parts: [{text: 'Run workflow'}]},
    })) {
      if (event.author === 'orchestrator') {
        releaseChild();
      }
    }

    expect(requests).toHaveLength(1);
    expect(texts(requests[0])).toEqual(['Analyze quarterly revenue']);
  });

  it('keeps nodeInput when a parent emits via ctx.emit concurrently', async () => {
    requests.length = 0;
    let signalChildStarted!: () => void;
    const childStarted = new Promise<void>((resolve) => {
      signalChildStarted = resolve;
    });
    let releaseChild!: () => void;
    const parentEventObserved = new Promise<void>((resolve) => {
      releaseChild = resolve;
    });
    const child = new LlmAgent({
      name: 'child_worker',
      model: 'capture-1',
      mode: 'single_turn',
      includeContents: 'none',
      isolationScope: true,
      instruction: 'answer',
      beforeAgentCallback: async () => {
        signalChildStarted();
        await parentEventObserved;
        return undefined;
      },
    });
    const orchestrator = new FunctionNode(
      'orchestrator',
      async (ctx: NodeContext) => {
        const childPromise = ctx.runNode(child, 'Direct emit prompt', {
          useSubBranch: true,
        });
        await childStarted;
        ctx.emit(
          createEvent({
            author: 'orchestrator',
            content: {role: 'model', parts: [{text: 'Emitted status...'}]},
          }),
        );
        const result = await childPromise;
        return result.output;
      },
    );
    const wf = new Workflow({name: 'wf', edges: [['START', orchestrator]]});
    const sessionService = new InMemorySessionService();
    const session = await sessionService.createSession({
      appName: 'app',
      userId: 'u1',
    });
    const runner = new Runner({appName: 'app', agent: wf, sessionService});

    for await (const event of runner.runAsync({
      userId: 'u1',
      sessionId: session.id,
      newMessage: {role: 'user', parts: [{text: 'Run workflow'}]},
    })) {
      if (event.author === 'orchestrator') {
        releaseChild();
      }
    }

    expect(requests).toHaveLength(1);
    expect(texts(requests[0])).toEqual(['Direct emit prompt']);
  });

  it('isolates prompts across concurrent fan-out children and parent yields', async () => {
    requests.length = 0;
    let startedChildren = 0;
    let signalBothChildrenStarted!: () => void;
    const bothChildrenStarted = new Promise<void>((resolve) => {
      signalBothChildrenStarted = resolve;
    });
    let releaseChildren!: () => void;
    const parentEventObserved = new Promise<void>((resolve) => {
      releaseChildren = resolve;
    });
    const child = new LlmAgent({
      name: 'fan_worker',
      model: 'capture-1',
      mode: 'single_turn',
      includeContents: 'none',
      isolationScope: true,
      instruction: 'answer',
      beforeAgentCallback: async () => {
        startedChildren++;
        if (startedChildren === 2) {
          signalBothChildrenStarted();
        }
        await parentEventObserved;
        return undefined;
      },
    });
    const orchestrator = new FunctionNode('orchestrator', async function* (
      ctx: NodeContext,
    ) {
      const p1 = ctx.runNode(child, 'Prompt Alpha', {useSubBranch: true});
      const p2 = ctx.runNode(child, 'Prompt Beta', {useSubBranch: true});
      await bothChildrenStarted;
      yield createEvent({
        author: 'orchestrator',
        content: {role: 'model', parts: [{text: 'Fanned out work'}]},
      });
      const [r1, r2] = await Promise.all([p1, p2]);
      yield `${r1.output}:${r2.output}`;
    });
    const wf = new Workflow({name: 'wf', edges: [['START', orchestrator]]});
    const sessionService = new InMemorySessionService();
    const session = await sessionService.createSession({
      appName: 'app',
      userId: 'u1',
    });
    const runner = new Runner({appName: 'app', agent: wf, sessionService});

    for await (const event of runner.runAsync({
      userId: 'u1',
      sessionId: session.id,
      newMessage: {role: 'user', parts: [{text: 'Run workflow'}]},
    })) {
      if (event.author === 'orchestrator') {
        releaseChildren();
      }
    }

    expect(requests).toHaveLength(2);
    expect(requests.map((r) => texts(r)).sort()).toEqual([
      ['Prompt Alpha'],
      ['Prompt Beta'],
    ]);
  });

  it('preserves nodeInput and tool exchange when parent yields during tool execution', async () => {
    let signalToolStarted!: () => void;
    const toolStarted = new Promise<void>((resolve) => {
      signalToolStarted = resolve;
    });
    let releaseTool!: () => void;
    const allowToolFinish = new Promise<void>((resolve) => {
      releaseTool = resolve;
    });

    const toolRequests: Pick<LlmRequest, 'contents'>[] = [];
    let callCount = 0;
    class ToolStepLlm extends BaseLlm {
      constructor() {
        super({model: 'tool-step-llm'});
      }

      override async *generateContentAsync(
        llmRequest: LlmRequest,
      ): AsyncGenerator<LlmResponse, void> {
        toolRequests.push({contents: structuredClone(llmRequest.contents)});
        callCount++;
        if (callCount === 1) {
          yield {
            content: {
              role: 'model',
              parts: [
                {
                  functionCall: {
                    id: 'fc-1',
                    name: 'lookup_metric',
                    args: {name: 'mrr'},
                  },
                },
              ],
            },
          } satisfies LlmResponse;
          return;
        }
        yield {
          content: {role: 'model', parts: [{text: 'MRR is 42'}]},
        } satisfies LlmResponse;
      }

      override connect(): Promise<BaseLlmConnection> {
        throw new Error('not supported');
      }
    }

    const lookupTool = new FunctionTool({
      name: 'lookup_metric',
      description: 'Look up a metric',
      parameters: z.object({name: z.string()}),
      execute: async ({name}) => {
        signalToolStarted();
        await allowToolFinish;
        return {value: `${name}:42`};
      },
    });

    const child = new LlmAgent({
      name: 'metric_worker',
      model: new ToolStepLlm(),
      mode: 'single_turn',
      includeContents: 'none',
      isolationScope: true,
      tools: [lookupTool],
    });

    const orchestrator = new FunctionNode('orchestrator', async function* (
      ctx: NodeContext,
    ) {
      const childPromise = ctx.runNode(child, 'Fetch MRR metric', {
        useSubBranch: true,
      });
      await toolStarted;
      yield createEvent({
        author: 'orchestrator',
        content: {
          role: 'model',
          parts: [{text: 'Still fetching metrics...'}],
        },
      });
      releaseTool();
      const result = await childPromise;
      yield result.output;
    });

    const wf = new Workflow({name: 'wf', edges: [['START', orchestrator]]});
    const sessionService = new InMemorySessionService();
    const session = await sessionService.createSession({
      appName: 'app',
      userId: 'u1',
    });
    const runner = new Runner({appName: 'app', agent: wf, sessionService});

    for await (const _event of runner.runAsync({
      userId: 'u1',
      sessionId: session.id,
      newMessage: {role: 'user', parts: [{text: 'Run workflow'}]},
    })) {
      // drain
    }

    expect(toolRequests).toHaveLength(2);
    expect(texts(toolRequests[0])).toEqual(['Fetch MRR metric']);
    expect(toolRequests[1].contents).toHaveLength(3);
    expect(toolRequests[1].contents[0].parts?.[0].text).toBe(
      'Fetch MRR metric',
    );
    expect(toolRequests[1].contents[1].parts?.[0].functionCall?.name).toBe(
      'lookup_metric',
    );
    expect(toolRequests[1].contents[2].parts?.[0].functionResponse?.name).toBe(
      'lookup_metric',
    );
  });
});
