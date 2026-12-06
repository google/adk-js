/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  App,
  BaseAgent,
  BaseLlm,
  type BaseLlmConnection,
  createEvent,
  createResumabilityConfig,
  type Event,
  EXIT_LOOP,
  FunctionTool,
  InMemoryRunner,
  type InvocationContext,
  LlmAgent,
  type LlmRequest,
  type LlmResponse,
  LongRunningFunctionTool,
  LoopAgent,
  ParallelAgent,
  SequentialAgent,
} from '@google/adk';
import type {Part} from '@google/genai';
import {describe, expect, it} from 'vitest';

class ScriptedLlm extends BaseLlm {
  private index = 0;

  constructor(private readonly responses: readonly Part[]) {
    super({model: 'gemini-flash-latest'});
  }

  override async *generateContentAsync(
    _llmRequest: LlmRequest,
  ): AsyncGenerator<LlmResponse, void, void> {
    const part = this.responses[this.index];
    if (!part) {
      throw new Error(
        `ScriptedLlm exhausted after ${this.responses.length} responses.`,
      );
    }
    this.index += 1;
    yield {
      content: {
        role: 'model',
        parts: [part],
      },
    };
  }

  override async connect(): Promise<BaseLlmConnection> {
    throw new Error('Live connection is not used in pause invocation tests.');
  }
}

class DeferredEventAgent extends BaseAgent {
  private readonly gate: Promise<void>;

  constructor(options: {name: string; gate: Promise<void>}) {
    super({name: options.name});
    this.gate = options.gate;
  }

  protected override async *runAsyncImpl(
    context: InvocationContext,
  ): AsyncGenerator<Event, void, void> {
    await this.gate;
    yield createEvent({
      invocationId: context.invocationId,
      author: this.name,
      branch: context.branch,
      content: {
        role: 'model',
        parts: [{text: 'Delayed message'}],
      },
    });
  }

  protected override async *runLiveImpl(
    _context: InvocationContext,
  ): AsyncGenerator<Event, void, void> {
    yield* [];
  }
}

function createDeferred(): {promise: Promise<void>; resolve: () => void} {
  let resolve: () => void = () => {};
  const promise = new Promise<void>((res) => {
    resolve = res;
  });
  return {promise, resolve};
}

function createLongRunningTaskTool(): LongRunningFunctionTool {
  return new LongRunningFunctionTool({
    name: 'longRunningTask',
    description: 'Starts a long-running task and defers its response.',
    execute: () => undefined,
  });
}

function createQuickTaskTool(): FunctionTool {
  return new FunctionTool({
    name: 'quickTask',
    description: 'Completes immediately with an empty result.',
    execute: () => '',
  });
}

function functionCallPart(
  name: string,
  args: Record<string, unknown> = {},
): Part {
  return {functionCall: {name, args}};
}

function transferCallPart(agentName: string): Part {
  return functionCallPart('transfer_to_agent', {agent_name: agentName});
}

interface SimplifiedEvent {
  readonly author: string;
  readonly text?: string;
  readonly functionCall?: {name?: string; args?: Record<string, unknown>};
  readonly functionResponse?: {
    name?: string;
    response?: Record<string, unknown>;
  };
}

function simplifyEvents(events: readonly Event[]): SimplifiedEvent[] {
  return events.map((event) => {
    const part = event.content?.parts?.[0];
    if (part?.functionCall) {
      return {
        author: event.author ?? '',
        functionCall: {
          name: part.functionCall.name,
          args: part.functionCall.args,
        },
      };
    }
    if (part?.functionResponse) {
      return {
        author: event.author ?? '',
        functionResponse: {
          name: part.functionResponse.name,
          response: part.functionResponse.response,
        },
      };
    }
    return {
      author: event.author ?? '',
      text: part?.text,
    };
  });
}

async function runResumableTurn(options: {
  rootAgent: BaseAgent;
  onEvent?: (event: Event) => void;
}): Promise<Event[]> {
  const app = new App({
    name: 'pauseInvocationApp',
    rootAgent: options.rootAgent,
    resumabilityConfig: createResumabilityConfig({isResumable: true}),
  });
  const runner = new InMemoryRunner({app});
  const session = await runner.sessionService.createSession({
    appName: runner.appName,
    userId: 'user-1',
  });

  const events: Event[] = [];
  for await (const event of runner.runAsync({
    userId: session.userId,
    sessionId: session.id,
    newMessage: {role: 'user', parts: [{text: 'start'}]},
  })) {
    events.push(event);
    options.onEvent?.(event);
  }
  return events;
}

describe('Pause invocation with resumable App', () => {
  it('pauses a single LlmAgent on a long-running function call', async () => {
    const rootAgent = new LlmAgent({
      name: 'rootAgent',
      model: new ScriptedLlm([functionCallPart('longRunningTask')]),
      tools: [createLongRunningTaskTool()],
    });

    const events = await runResumableTurn({rootAgent});

    expect(simplifyEvents(events)).toEqual([
      {
        author: 'rootAgent',
        functionCall: {name: 'longRunningTask', args: {}},
      },
    ]);
  });

  it('pauses a SequentialAgent when its first sub-agent issues a long-running function call', async () => {
    const subAgent1 = new LlmAgent({
      name: 'subAgent1',
      model: new ScriptedLlm([functionCallPart('longRunningTask')]),
      tools: [createLongRunningTaskTool()],
    });
    const subAgent2 = new LlmAgent({
      name: 'subAgent2',
      model: new ScriptedLlm([functionCallPart('longRunningTask')]),
      tools: [createLongRunningTaskTool()],
    });
    const rootAgent = new SequentialAgent({
      name: 'rootAgent',
      subAgents: [subAgent1, subAgent2],
    });

    const events = await runResumableTurn({rootAgent});

    expect(simplifyEvents(events)).toEqual([
      {
        author: 'subAgent1',
        functionCall: {name: 'longRunningTask', args: {}},
      },
    ]);
  });

  it('pauses a SequentialAgent on its second sub-agent after the first completes a normal tool call', async () => {
    const subAgent1 = new LlmAgent({
      name: 'subAgent1',
      model: new ScriptedLlm([
        functionCallPart('quickTask'),
        {text: 'model response after tool call'},
      ]),
      tools: [createQuickTaskTool()],
    });
    const subAgent2 = new LlmAgent({
      name: 'subAgent2',
      model: new ScriptedLlm([functionCallPart('longRunningTask')]),
      tools: [createLongRunningTaskTool()],
    });
    const rootAgent = new SequentialAgent({
      name: 'rootAgent',
      subAgents: [subAgent1, subAgent2],
    });

    const events = await runResumableTurn({rootAgent});

    expect(simplifyEvents(events)).toEqual([
      {
        author: 'subAgent1',
        functionCall: {name: 'quickTask', args: {}},
      },
      {
        author: 'subAgent1',
        functionResponse: {name: 'quickTask', response: {result: ''}},
      },
      {
        author: 'subAgent1',
        text: 'model response after tool call',
      },
      {
        author: 'subAgent2',
        functionCall: {name: 'longRunningTask', args: {}},
      },
    ]);
  });

  it('pauses a ParallelAgent branch on a long-running call while its sibling completes', async () => {
    const siblingGate = createDeferred();
    const subAgent1 = new LlmAgent({
      name: 'subAgent1',
      model: new ScriptedLlm([functionCallPart('longRunningTask')]),
      tools: [createLongRunningTaskTool()],
    });
    const subAgent2 = new DeferredEventAgent({
      name: 'subAgent2',
      gate: siblingGate.promise,
    });
    const rootAgent = new ParallelAgent({
      name: 'rootAgent',
      subAgents: [subAgent1, subAgent2],
    });

    const events = await runResumableTurn({
      rootAgent,
      onEvent: (event) => {
        if (event.author === 'subAgent1') {
          siblingGate.resolve();
        }
      },
    });

    expect(simplifyEvents(events)).toEqual([
      {
        author: 'subAgent1',
        functionCall: {name: 'longRunningTask', args: {}},
      },
      {
        author: 'subAgent2',
        text: 'Delayed message',
      },
    ]);
  });

  it('pauses a nested ParallelAgent on a single nested long-running function call', async () => {
    const outerSiblingGate = createDeferred();
    const nestedSiblingGate = createDeferred();
    const nestedSubAgent1 = new LlmAgent({
      name: 'nestedSubAgent1',
      model: new ScriptedLlm([functionCallPart('longRunningTask')]),
      tools: [createLongRunningTaskTool()],
    });
    const nestedSubAgent2 = new DeferredEventAgent({
      name: 'nestedSubAgent2',
      gate: nestedSiblingGate.promise,
    });
    const nestedParallelAgent = new ParallelAgent({
      name: 'nestedParallelAgent',
      subAgents: [nestedSubAgent1, nestedSubAgent2],
    });
    const subAgent1 = new DeferredEventAgent({
      name: 'subAgent1',
      gate: outerSiblingGate.promise,
    });
    const rootAgent = new ParallelAgent({
      name: 'rootAgent',
      subAgents: [subAgent1, nestedParallelAgent],
    });

    const events = await runResumableTurn({
      rootAgent,
      onEvent: (event) => {
        if (event.author === 'nestedSubAgent1') {
          outerSiblingGate.resolve();
        } else if (event.author === 'subAgent1') {
          nestedSiblingGate.resolve();
        }
      },
    });

    expect(simplifyEvents(events)).toEqual([
      {
        author: 'nestedSubAgent1',
        functionCall: {name: 'longRunningTask', args: {}},
      },
      {
        author: 'subAgent1',
        text: 'Delayed message',
      },
      {
        author: 'nestedSubAgent2',
        text: 'Delayed message',
      },
    ]);
  });

  it('pauses a nested ParallelAgent on multiple long-running function calls across branches', async () => {
    const nestedSiblingGate = createDeferred();
    let longRunningSeen = 0;

    const subAgent1 = new LlmAgent({
      name: 'subAgent1',
      model: new ScriptedLlm([
        functionCallPart('longRunningTask'),
        functionCallPart('longRunningTask'),
      ]),
      tools: [createLongRunningTaskTool()],
    });
    const nestedSubAgent1 = new LlmAgent({
      name: 'nestedSubAgent1',
      model: new ScriptedLlm([functionCallPart('longRunningTask')]),
      tools: [createLongRunningTaskTool()],
    });
    const nestedSubAgent2 = new DeferredEventAgent({
      name: 'nestedSubAgent2',
      gate: nestedSiblingGate.promise,
    });
    const nestedParallelAgent = new ParallelAgent({
      name: 'nestedParallelAgent',
      subAgents: [nestedSubAgent1, nestedSubAgent2],
    });
    const rootAgent = new ParallelAgent({
      name: 'rootAgent',
      subAgents: [subAgent1, nestedParallelAgent],
    });

    const events = await runResumableTurn({
      rootAgent,
      onEvent: (event) => {
        if (
          event.author === 'subAgent1' ||
          event.author === 'nestedSubAgent1'
        ) {
          longRunningSeen += 1;
          if (longRunningSeen === 2) {
            nestedSiblingGate.resolve();
          }
        }
      },
    });

    const simplified = simplifyEvents(events);
    expect(simplified).toHaveLength(3);
    expect(simplified).toContainEqual({
      author: 'subAgent1',
      functionCall: {name: 'longRunningTask', args: {}},
    });
    expect(simplified).toContainEqual({
      author: 'nestedSubAgent1',
      functionCall: {name: 'longRunningTask', args: {}},
    });
    expect(simplified).toContainEqual({
      author: 'nestedSubAgent2',
      text: 'Delayed message',
    });
  });

  it('pauses a LoopAgent on a long-running function call before a subsequent exit-loop sub-agent runs', async () => {
    const subAgent1 = new LlmAgent({
      name: 'subAgent1',
      model: new ScriptedLlm([{text: 'sub agent 1 response'}]),
    });
    const subAgent2 = new LlmAgent({
      name: 'subAgent2',
      model: new ScriptedLlm([functionCallPart('longRunningTask')]),
      tools: [createLongRunningTaskTool()],
    });
    const subAgent3 = new LlmAgent({
      name: 'subAgent3',
      model: new ScriptedLlm([functionCallPart('exit_loop')]),
      tools: [EXIT_LOOP],
    });
    const rootAgent = new LoopAgent({
      name: 'rootAgent',
      subAgents: [subAgent1, subAgent2, subAgent3],
      maxIterations: 2,
    });

    const events = await runResumableTurn({rootAgent});

    expect(simplifyEvents(events)).toEqual([
      {
        author: 'subAgent1',
        text: 'sub agent 1 response',
      },
      {
        author: 'subAgent2',
        functionCall: {name: 'longRunningTask', args: {}},
      },
    ]);
  });

  it('pauses an LlmAgent transfer chain on a long-running function call', async () => {
    const subLlmAgent1 = new LlmAgent({
      name: 'subLlmAgent1',
      model: new ScriptedLlm([
        transferCallPart('subLlmAgent2'),
        {text: 'unused llm response'},
      ]),
    });
    const subLlmAgent2 = new LlmAgent({
      name: 'subLlmAgent2',
      model: new ScriptedLlm([
        functionCallPart('longRunningTask'),
        {text: 'unused llm response'},
      ]),
      tools: [createLongRunningTaskTool()],
    });
    const rootAgent = new LlmAgent({
      name: 'rootAgent',
      model: new ScriptedLlm([
        transferCallPart('subLlmAgent1'),
        {text: 'unused llm response'},
      ]),
      subAgents: [subLlmAgent1, subLlmAgent2],
    });

    const events = await runResumableTurn({rootAgent});

    expect(simplifyEvents(events)).toEqual([
      {
        author: 'rootAgent',
        functionCall: {
          name: 'transfer_to_agent',
          args: {agent_name: 'subLlmAgent1'},
        },
      },
      {
        author: 'rootAgent',
        functionResponse: {
          name: 'transfer_to_agent',
          response: {result: 'Transfer queued'},
        },
      },
      {
        author: 'subLlmAgent1',
        functionCall: {
          name: 'transfer_to_agent',
          args: {agent_name: 'subLlmAgent2'},
        },
      },
      {
        author: 'subLlmAgent1',
        functionResponse: {
          name: 'transfer_to_agent',
          response: {result: 'Transfer queued'},
        },
      },
      {
        author: 'subLlmAgent2',
        functionCall: {name: 'longRunningTask', args: {}},
      },
    ]);
  });

  it('pauses an LlmAgent transfer loop when control returns to rootAgent and issues a long-running call', async () => {
    const subLlmAgent1 = new LlmAgent({
      name: 'subLlmAgent1',
      model: new ScriptedLlm([
        transferCallPart('subLlmAgent2'),
        {text: 'unused llm response'},
      ]),
    });
    const subLlmAgent2 = new LlmAgent({
      name: 'subLlmAgent2',
      model: new ScriptedLlm([
        transferCallPart('rootAgent'),
        {text: 'unused llm response'},
      ]),
    });
    const rootAgent = new LlmAgent({
      name: 'rootAgent',
      model: new ScriptedLlm([
        transferCallPart('subLlmAgent1'),
        functionCallPart('longRunningTask'),
        {text: 'unused llm response'},
      ]),
      subAgents: [subLlmAgent1, subLlmAgent2],
      tools: [createLongRunningTaskTool()],
    });

    const events = await runResumableTurn({rootAgent});

    expect(simplifyEvents(events)).toEqual([
      {
        author: 'rootAgent',
        functionCall: {
          name: 'transfer_to_agent',
          args: {agent_name: 'subLlmAgent1'},
        },
      },
      {
        author: 'rootAgent',
        functionResponse: {
          name: 'transfer_to_agent',
          response: {result: 'Transfer queued'},
        },
      },
      {
        author: 'subLlmAgent1',
        functionCall: {
          name: 'transfer_to_agent',
          args: {agent_name: 'subLlmAgent2'},
        },
      },
      {
        author: 'subLlmAgent1',
        functionResponse: {
          name: 'transfer_to_agent',
          response: {result: 'Transfer queued'},
        },
      },
      {
        author: 'subLlmAgent2',
        functionCall: {
          name: 'transfer_to_agent',
          args: {agent_name: 'rootAgent'},
        },
      },
      {
        author: 'subLlmAgent2',
        functionResponse: {
          name: 'transfer_to_agent',
          response: {result: 'Transfer queued'},
        },
      },
      {
        author: 'rootAgent',
        functionCall: {name: 'longRunningTask', args: {}},
      },
    ]);
  });
});
