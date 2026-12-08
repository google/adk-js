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
  createLoopAgentState,
  createResumabilityConfig,
  createSequentialAgentState,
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

const TEST_USER_ID = 'testUser';

interface Deferred {
  readonly promise: Promise<void>;
  readonly resolve: () => void;
}

function createDeferred(): Deferred {
  let resolve: () => void = () => {};
  const promise = new Promise<void>((res) => {
    resolve = res;
  });
  return {promise, resolve};
}

class ScriptedLlm extends BaseLlm {
  callCount = 0;

  constructor(private readonly responses: Array<Part | string>) {
    super({model: 'scripted-llm'});
  }

  override async *generateContentAsync(
    _request: LlmRequest,
  ): AsyncGenerator<LlmResponse, void, void> {
    const item = this.responses[this.callCount++];
    if (item === undefined) {
      return;
    }
    const part: Part = typeof item === 'string' ? {text: item} : item;
    yield {content: {role: 'model', parts: [part]}};
  }

  override async connect(): Promise<BaseLlmConnection> {
    throw new Error('Live connection not used.');
  }
}

class GatedDelayedAgent extends BaseAgent {
  constructor(
    name: string,
    private readonly gate: Promise<void>,
  ) {
    super({name});
  }

  protected override async *runAsyncImpl(
    context: InvocationContext,
  ): AsyncGenerator<Event, void, void> {
    await this.gate;
    yield createEvent({
      invocationId: context.invocationId,
      author: this.name,
      branch: context.branch,
      content: {role: 'model', parts: [{text: 'Delayed message'}]},
    });
  }

  protected override async *runLiveImpl(): AsyncGenerator<Event, void, void> {}
}

type SimplifiedPart =
  | string
  | {functionCall: {name: string; args: Record<string, unknown>}}
  | {functionResponse: {name: string; response: Record<string, unknown>}};

type SimplifiedEvent = [string | undefined, SimplifiedPart];

function simplifyEvents(events: Event[]): SimplifiedEvent[] {
  const simplified: SimplifiedEvent[] = [];
  for (const event of events) {
    for (const part of event.content?.parts ?? []) {
      if (part.text !== undefined) {
        simplified.push([event.author, part.text]);
      } else if (part.functionCall) {
        simplified.push([
          event.author,
          {
            functionCall: {
              name: part.functionCall.name ?? '',
              args: part.functionCall.args ?? {},
            },
          },
        ]);
      } else if (part.functionResponse) {
        simplified.push([
          event.author,
          {
            functionResponse: {
              name: part.functionResponse.name ?? '',
              response: part.functionResponse.response ?? {},
            },
          },
        ]);
      }
    }
  }
  return simplified;
}

function transferCallPart(agentName: string): Part {
  return {
    functionCall: {
      name: 'transfer_to_agent',
      args: {agent_name: agentName},
    },
  };
}

function createQuickTaskTool(): FunctionTool {
  return new FunctionTool({
    name: 'quickTask',
    description: 'Completes immediately with an empty status string.',
    execute: () => '',
  });
}

function createLongRunningTaskTool(): LongRunningFunctionTool {
  return new LongRunningFunctionTool({
    name: 'longRunningTask',
    description: 'Starts a background operation and pauses the invocation.',
    execute: () => undefined,
  });
}

function createResumableApp(rootAgent: BaseAgent): App {
  return new App({
    name: 'pauseInvocationApp',
    rootAgent,
    resumabilityConfig: createResumabilityConfig({isResumable: true}),
  });
}

async function runWithNewSession(
  runner: InMemoryRunner,
  text = 'test',
  onEvent?: (event: Event) => void,
): Promise<Event[]> {
  const session = await runner.sessionService.createSession({
    appName: runner.appName,
    userId: TEST_USER_ID,
  });
  const events: Event[] = [];
  for await (const event of runner.runAsync({
    userId: TEST_USER_ID,
    sessionId: session.id,
    newMessage: {role: 'user', parts: [{text}]},
  })) {
    events.push(event);
    onEvent?.(event);
  }
  return events;
}

describe('Runner pause invocation', () => {
  it('pauses a single LlmAgent on a long-running function call', async () => {
    const model = new ScriptedLlm([
      {functionCall: {name: 'longRunningTask', args: {}}},
      'unused follow-up',
    ]);
    const agent = new LlmAgent({
      name: 'rootAgent',
      model,
      tools: [createLongRunningTaskTool()],
    });

    await using runner = new InMemoryRunner({app: createResumableApp(agent)});
    const events = await runWithNewSession(runner);

    expect(model.callCount).toBe(1);
    expect(simplifyEvents(events)).toEqual([
      ['rootAgent', {functionCall: {name: 'longRunningTask', args: {}}}],
    ]);
    const callId = events[0]?.content?.parts?.[0]?.functionCall?.id;
    expect(typeof callId).toBe('string');
    expect(events[0]?.longRunningToolIds).toEqual([callId]);
  });

  describe('with SequentialAgent', () => {
    it('pauses on the first sub-agent when it emits a long-running function call', async () => {
      const firstModel = new ScriptedLlm([
        {functionCall: {name: 'longRunningTask', args: {}}},
      ]);
      const secondModel = new ScriptedLlm([
        {functionCall: {name: 'longRunningTask', args: {}}},
      ]);
      const agent = new SequentialAgent({
        name: 'rootAgent',
        subAgents: [
          new LlmAgent({
            name: 'subAgent1',
            model: firstModel,
            tools: [createLongRunningTaskTool()],
          }),
          new LlmAgent({
            name: 'subAgent2',
            model: secondModel,
            tools: [createLongRunningTaskTool()],
          }),
        ],
      });

      await using runner = new InMemoryRunner({app: createResumableApp(agent)});
      const events = await runWithNewSession(runner);

      expect(firstModel.callCount).toBe(1);
      expect(secondModel.callCount).toBe(0);
      expect(simplifyEvents(events)).toEqual([
        ['subAgent1', {functionCall: {name: 'longRunningTask', args: {}}}],
      ]);
    });

    it('pauses on the second sub-agent after the first sub-agent completes a normal tool call', async () => {
      const firstModel = new ScriptedLlm([
        {functionCall: {name: 'quickTask', args: {}}},
        'model response after tool call',
      ]);
      const secondModel = new ScriptedLlm([
        {functionCall: {name: 'longRunningTask', args: {}}},
        'unused follow-up',
      ]);
      const agent = new SequentialAgent({
        name: 'rootAgent',
        subAgents: [
          new LlmAgent({
            name: 'subAgent1',
            model: firstModel,
            tools: [createQuickTaskTool()],
          }),
          new LlmAgent({
            name: 'subAgent2',
            model: secondModel,
            tools: [createLongRunningTaskTool()],
          }),
        ],
      });

      await using runner = new InMemoryRunner({app: createResumableApp(agent)});
      const events = await runWithNewSession(runner);

      expect(firstModel.callCount).toBe(2);
      expect(secondModel.callCount).toBe(1);
      expect(simplifyEvents(events)).toEqual([
        ['subAgent1', {functionCall: {name: 'quickTask', args: {}}}],
        [
          'subAgent1',
          {functionResponse: {name: 'quickTask', response: {result: ''}}},
        ],
        ['subAgent1', 'model response after tool call'],
        ['subAgent2', {functionCall: {name: 'longRunningTask', args: {}}}],
      ]);
    });
  });

  describe('with ParallelAgent', () => {
    it('pauses the long-running branch while a sibling agent finishes', async () => {
      const siblingGate = createDeferred();
      const firstModel = new ScriptedLlm([
        {functionCall: {name: 'longRunningTask', args: {}}},
        'unused follow-up',
      ]);
      const agent = new ParallelAgent({
        name: 'rootAgent',
        subAgents: [
          new LlmAgent({
            name: 'subAgent1',
            model: firstModel,
            tools: [createLongRunningTaskTool()],
          }),
          new GatedDelayedAgent('subAgent2', siblingGate.promise),
        ],
      });

      await using runner = new InMemoryRunner({app: createResumableApp(agent)});
      const events = await runWithNewSession(runner, 'test', (event) => {
        if (event.author === 'subAgent1') {
          siblingGate.resolve();
        }
      });

      expect(firstModel.callCount).toBe(1);
      expect(simplifyEvents(events)).toEqual([
        ['subAgent1', {functionCall: {name: 'longRunningTask', args: {}}}],
        ['subAgent2', 'Delayed message'],
      ]);
    });
  });

  describe('with nested ParallelAgent', () => {
    it('pauses on a nested long-running function call while sibling branches finish', async () => {
      const siblingsGate = createDeferred();
      const nestedModel = new ScriptedLlm([
        {functionCall: {name: 'longRunningTask', args: {}}},
        'unused follow-up',
      ]);
      const nestedParallel = new ParallelAgent({
        name: 'nestedParallelAgent',
        subAgents: [
          new LlmAgent({
            name: 'nestedSubAgent1',
            model: nestedModel,
            tools: [createLongRunningTaskTool()],
          }),
          new GatedDelayedAgent('nestedSubAgent2', siblingsGate.promise),
        ],
      });
      const rootParallel = new ParallelAgent({
        name: 'rootAgent',
        subAgents: [
          new GatedDelayedAgent('subAgent1', siblingsGate.promise),
          nestedParallel,
        ],
      });

      await using runner = new InMemoryRunner({
        app: createResumableApp(rootParallel),
      });
      const events = await runWithNewSession(runner, 'test', (event) => {
        if (event.author === 'nestedSubAgent1') {
          siblingsGate.resolve();
        }
      });

      expect(nestedModel.callCount).toBe(1);
      const simplified = simplifyEvents(events);
      expect(simplified).toHaveLength(3);
      expect(simplified[0]).toEqual([
        'nestedSubAgent1',
        {functionCall: {name: 'longRunningTask', args: {}}},
      ]);
      expect(simplified).toContainEqual(['subAgent1', 'Delayed message']);
      expect(simplified).toContainEqual(['nestedSubAgent2', 'Delayed message']);
    });

    it('pauses multiple branches that each emit a long-running function call', async () => {
      const siblingGate = createDeferred();
      const topBranchModel = new ScriptedLlm([
        {functionCall: {name: 'longRunningTask', args: {}}},
        {functionCall: {name: 'longRunningTask', args: {}}},
      ]);
      const nestedBranchModel = new ScriptedLlm([
        {functionCall: {name: 'longRunningTask', args: {}}},
        'unused follow-up',
      ]);
      const nestedParallel = new ParallelAgent({
        name: 'nestedParallelAgent',
        subAgents: [
          new LlmAgent({
            name: 'nestedSubAgent1',
            model: nestedBranchModel,
            tools: [createLongRunningTaskTool()],
          }),
          new GatedDelayedAgent('nestedSubAgent2', siblingGate.promise),
        ],
      });
      const rootParallel = new ParallelAgent({
        name: 'rootAgent',
        subAgents: [
          new LlmAgent({
            name: 'subAgent1',
            model: topBranchModel,
            tools: [createLongRunningTaskTool()],
          }),
          nestedParallel,
        ],
      });

      await using runner = new InMemoryRunner({
        app: createResumableApp(rootParallel),
      });
      const pausedBranches = new Set<string>();
      const events = await runWithNewSession(runner, 'test', (event) => {
        if (
          event.author === 'subAgent1' ||
          event.author === 'nestedSubAgent1'
        ) {
          pausedBranches.add(event.author);
        }
        if (pausedBranches.size === 2) {
          siblingGate.resolve();
        }
      });

      expect(topBranchModel.callCount).toBe(1);
      expect(nestedBranchModel.callCount).toBe(1);
      const simplified = simplifyEvents(events);
      expect(simplified).toHaveLength(3);
      expect(simplified).toContainEqual([
        'subAgent1',
        {functionCall: {name: 'longRunningTask', args: {}}},
      ]);
      expect(simplified).toContainEqual([
        'nestedSubAgent1',
        {functionCall: {name: 'longRunningTask', args: {}}},
      ]);
      expect(simplified).toContainEqual(['nestedSubAgent2', 'Delayed message']);
    });
  });

  describe('with LoopAgent', () => {
    it('pauses on a long-running function call before a subsequent exit_loop sub-agent runs', async () => {
      const subModel1 = new ScriptedLlm(['sub agent 1 response']);
      const subModel2 = new ScriptedLlm([
        {functionCall: {name: 'longRunningTask', args: {}}},
      ]);
      const subModel3 = new ScriptedLlm([
        {functionCall: {name: 'exit_loop', args: {}}},
      ]);
      const agent = new LoopAgent({
        name: 'rootAgent',
        subAgents: [
          new LlmAgent({name: 'subAgent1', model: subModel1}),
          new LlmAgent({
            name: 'subAgent2',
            model: subModel2,
            tools: [createLongRunningTaskTool()],
          }),
          new LlmAgent({
            name: 'subAgent3',
            model: subModel3,
            tools: [EXIT_LOOP],
          }),
        ],
        maxIterations: 2,
      });

      await using runner = new InMemoryRunner({app: createResumableApp(agent)});
      const events = await runWithNewSession(runner);

      expect(subModel1.callCount).toBe(1);
      expect(subModel2.callCount).toBe(1);
      expect(subModel3.callCount).toBe(0);
      expect(simplifyEvents(events)).toEqual([
        ['subAgent1', 'sub agent 1 response'],
        ['subAgent2', {functionCall: {name: 'longRunningTask', args: {}}}],
      ]);
    });
  });

  describe('with LlmAgent transfer tree', () => {
    it('pauses after a multi-hop transfer chain reaches a long-running tool', async () => {
      const subModel1 = new ScriptedLlm([
        transferCallPart('subLlmAgent2'),
        'llm response not used',
      ]);
      const subModel2 = new ScriptedLlm([
        {functionCall: {name: 'longRunningTask', args: {}}},
        'llm response not used',
      ]);
      const rootModel = new ScriptedLlm([
        transferCallPart('subLlmAgent1'),
        'llm response not used',
      ]);

      const subLlmAgent1 = new LlmAgent({
        name: 'subLlmAgent1',
        model: subModel1,
      });
      const subLlmAgent2 = new LlmAgent({
        name: 'subLlmAgent2',
        model: subModel2,
        tools: [createLongRunningTaskTool()],
      });
      const rootAgent = new LlmAgent({
        name: 'rootAgent',
        model: rootModel,
        subAgents: [subLlmAgent1, subLlmAgent2],
      });

      await using runner = new InMemoryRunner({
        app: createResumableApp(rootAgent),
      });
      const events = await runWithNewSession(runner);

      expect(rootModel.callCount).toBe(1);
      expect(subModel1.callCount).toBe(1);
      expect(subModel2.callCount).toBe(1);
      expect(simplifyEvents(events)).toEqual([
        ['rootAgent', transferCallPart('subLlmAgent1')],
        [
          'rootAgent',
          {
            functionResponse: {
              name: 'transfer_to_agent',
              response: {result: 'Transfer queued'},
            },
          },
        ],
        ['subLlmAgent1', transferCallPart('subLlmAgent2')],
        [
          'subLlmAgent1',
          {
            functionResponse: {
              name: 'transfer_to_agent',
              response: {result: 'Transfer queued'},
            },
          },
        ],
        ['subLlmAgent2', {functionCall: {name: 'longRunningTask', args: {}}}],
      ]);
    });

    it('pauses when a transfer loop returns to the root agent and calls a long-running tool', async () => {
      const subModel1 = new ScriptedLlm([
        transferCallPart('subLlmAgent2'),
        'llm response not used',
      ]);
      const subModel2 = new ScriptedLlm([
        transferCallPart('rootAgent'),
        'llm response not used',
      ]);
      const rootModel = new ScriptedLlm([
        transferCallPart('subLlmAgent1'),
        {functionCall: {name: 'longRunningTask', args: {}}},
        'llm response not used',
      ]);

      const subLlmAgent1 = new LlmAgent({
        name: 'subLlmAgent1',
        model: subModel1,
      });
      const subLlmAgent2 = new LlmAgent({
        name: 'subLlmAgent2',
        model: subModel2,
      });
      const rootAgent = new LlmAgent({
        name: 'rootAgent',
        model: rootModel,
        subAgents: [subLlmAgent1, subLlmAgent2],
        tools: [createLongRunningTaskTool()],
      });

      await using runner = new InMemoryRunner({
        app: createResumableApp(rootAgent),
      });
      const events = await runWithNewSession(runner);

      expect(rootModel.callCount).toBe(2);
      expect(subModel1.callCount).toBe(1);
      expect(subModel2.callCount).toBe(1);
      expect(simplifyEvents(events)).toEqual([
        ['rootAgent', transferCallPart('subLlmAgent1')],
        [
          'rootAgent',
          {
            functionResponse: {
              name: 'transfer_to_agent',
              response: {result: 'Transfer queued'},
            },
          },
        ],
        ['subLlmAgent1', transferCallPart('subLlmAgent2')],
        [
          'subLlmAgent1',
          {
            functionResponse: {
              name: 'transfer_to_agent',
              response: {result: 'Transfer queued'},
            },
          },
        ],
        ['subLlmAgent2', transferCallPart('rootAgent')],
        [
          'subLlmAgent2',
          {
            functionResponse: {
              name: 'transfer_to_agent',
              response: {result: 'Transfer queued'},
            },
          },
        ],
        ['rootAgent', {functionCall: {name: 'longRunningTask', args: {}}}],
      ]);
    });
  });

  describe('resumable checkpoint events on pause', () => {
    type SimplifiedResumableItem =
      SimplifiedPart | {agentState: Record<string, unknown>} | 'endOfAgent';

    function simplifyResumableEvents(
      events: Event[],
    ): Array<[string | undefined, SimplifiedResumableItem]> {
      const simplified: Array<[string | undefined, SimplifiedResumableItem]> =
        [];
      for (const event of events) {
        if (event.actions.endOfAgent) {
          simplified.push([event.author, 'endOfAgent']);
          continue;
        }
        if (event.actions.agentState != null && !event.content?.parts?.length) {
          simplified.push([
            event.author,
            {agentState: event.actions.agentState},
          ]);
          continue;
        }
        for (const item of simplifyEvents([event])) {
          simplified.push(item);
        }
      }
      return simplified;
    }

    it('omits endOfAgent when a single LlmAgent pauses on a long-running call', async () => {
      const model = new ScriptedLlm([
        {functionCall: {name: 'longRunningTask', args: {}}},
      ]);
      const agent = new LlmAgent({
        name: 'rootAgent',
        model,
        tools: [createLongRunningTaskTool()],
      });

      await using runner = new InMemoryRunner({app: createResumableApp(agent)});
      const events = await runWithNewSession(runner);

      expect(simplifyResumableEvents(events)).toEqual([
        ['rootAgent', {functionCall: {name: 'longRunningTask', args: {}}}],
      ]);
    });

    it('records SequentialAgentState before pausing on the first sub-agent', async () => {
      const agent = new SequentialAgent({
        name: 'rootAgent',
        subAgents: [
          new LlmAgent({
            name: 'subAgent1',
            model: new ScriptedLlm([
              {functionCall: {name: 'longRunningTask', args: {}}},
            ]),
            tools: [createLongRunningTaskTool()],
          }),
          new LlmAgent({
            name: 'subAgent2',
            model: new ScriptedLlm(['unused']),
          }),
        ],
      });

      await using runner = new InMemoryRunner({app: createResumableApp(agent)});
      const events = await runWithNewSession(runner);

      expect(simplifyResumableEvents(events)).toEqual([
        [
          'rootAgent',
          {
            agentState: {
              ...createSequentialAgentState({currentSubAgent: 'subAgent1'}),
            },
          },
        ],
        ['subAgent1', {functionCall: {name: 'longRunningTask', args: {}}}],
      ]);
    });

    it('records endOfAgent for the finished first sub-agent and SequentialAgentState for the paused second sub-agent', async () => {
      const agent = new SequentialAgent({
        name: 'rootAgent',
        subAgents: [
          new LlmAgent({
            name: 'subAgent1',
            model: new ScriptedLlm([
              {functionCall: {name: 'quickTask', args: {}}},
              'model response after tool call',
            ]),
            tools: [createQuickTaskTool()],
          }),
          new LlmAgent({
            name: 'subAgent2',
            model: new ScriptedLlm([
              {functionCall: {name: 'longRunningTask', args: {}}},
            ]),
            tools: [createLongRunningTaskTool()],
          }),
        ],
      });

      await using runner = new InMemoryRunner({app: createResumableApp(agent)});
      const events = await runWithNewSession(runner);

      expect(simplifyResumableEvents(events)).toEqual([
        [
          'rootAgent',
          {
            agentState: {
              ...createSequentialAgentState({currentSubAgent: 'subAgent1'}),
            },
          },
        ],
        ['subAgent1', {functionCall: {name: 'quickTask', args: {}}}],
        [
          'subAgent1',
          {functionResponse: {name: 'quickTask', response: {result: ''}}},
        ],
        ['subAgent1', 'model response after tool call'],
        ['subAgent1', 'endOfAgent'],
        [
          'rootAgent',
          {
            agentState: {
              ...createSequentialAgentState({currentSubAgent: 'subAgent2'}),
            },
          },
        ],
        ['subAgent2', {functionCall: {name: 'longRunningTask', args: {}}}],
      ]);
    });

    it('omits endOfAgent on paused branches of a nested ParallelAgent', async () => {
      const siblingGate = createDeferred();
      const nestedParallel = new ParallelAgent({
        name: 'nestedParallelAgent',
        subAgents: [
          new LlmAgent({
            name: 'nestedSubAgent1',
            model: new ScriptedLlm([
              {functionCall: {name: 'longRunningTask', args: {}}},
            ]),
            tools: [createLongRunningTaskTool()],
          }),
          new GatedDelayedAgent('nestedSubAgent2', siblingGate.promise),
        ],
      });
      const rootParallel = new ParallelAgent({
        name: 'rootAgent',
        subAgents: [
          new LlmAgent({
            name: 'subAgent1',
            model: new ScriptedLlm([
              {functionCall: {name: 'longRunningTask', args: {}}},
            ]),
            tools: [createLongRunningTaskTool()],
          }),
          nestedParallel,
        ],
      });

      await using runner = new InMemoryRunner({
        app: createResumableApp(rootParallel),
      });
      const pausedBranches = new Set<string>();
      const events = await runWithNewSession(runner, 'test', (event) => {
        if (
          event.author === 'subAgent1' ||
          event.author === 'nestedSubAgent1'
        ) {
          pausedBranches.add(event.author);
        }
        if (pausedBranches.size === 2) {
          siblingGate.resolve();
        }
      });

      const simplified = simplifyResumableEvents(events);
      expect(simplified).toContainEqual([
        'subAgent1',
        {functionCall: {name: 'longRunningTask', args: {}}},
      ]);
      expect(simplified).not.toContainEqual(['subAgent1', 'endOfAgent']);
      expect(simplified).toContainEqual([
        'nestedSubAgent1',
        {functionCall: {name: 'longRunningTask', args: {}}},
      ]);
      expect(simplified).not.toContainEqual(['nestedSubAgent1', 'endOfAgent']);
      expect(simplified).not.toContainEqual(['rootAgent', 'endOfAgent']);
    });

    it('records LoopAgentState checkpoints and finished sub-agent endOfAgent before pausing', async () => {
      const agent = new LoopAgent({
        name: 'rootAgent',
        subAgents: [
          new LlmAgent({
            name: 'subAgent1',
            model: new ScriptedLlm(['sub agent 1 response']),
          }),
          new LlmAgent({
            name: 'subAgent2',
            model: new ScriptedLlm([
              {functionCall: {name: 'longRunningTask', args: {}}},
            ]),
            tools: [createLongRunningTaskTool()],
          }),
          new LlmAgent({
            name: 'subAgent3',
            model: new ScriptedLlm([
              {functionCall: {name: 'exit_loop', args: {}}},
            ]),
            tools: [EXIT_LOOP],
          }),
        ],
        maxIterations: 2,
      });

      await using runner = new InMemoryRunner({app: createResumableApp(agent)});
      const events = await runWithNewSession(runner);

      expect(simplifyResumableEvents(events)).toEqual([
        [
          'rootAgent',
          {
            agentState: {
              ...createLoopAgentState({
                currentSubAgent: 'subAgent1',
                timesLooped: 0,
              }),
            },
          },
        ],
        ['subAgent1', 'sub agent 1 response'],
        ['subAgent1', 'endOfAgent'],
        [
          'rootAgent',
          {
            agentState: {
              ...createLoopAgentState({
                currentSubAgent: 'subAgent2',
                timesLooped: 0,
              }),
            },
          },
        ],
        ['subAgent2', {functionCall: {name: 'longRunningTask', args: {}}}],
      ]);
    });
  });
});
