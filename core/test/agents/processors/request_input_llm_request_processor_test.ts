/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  BasePlugin,
  Context,
  Event,
  InvocationContext,
  LlmAgent,
  NodeContext,
  NodeTool,
  PluginManager,
  PolicyOutcome,
  REQUEST_INPUT_FUNCTION_CALL_NAME,
  RequestInput,
  SecurityPlugin,
  createEvent,
  createSession,
  internalStateKey,
  node,
} from '@google/adk';
import {describe, expect, it} from 'vitest';
import {z} from 'zod/v3';
import {REQUEST_INPUT_LLM_REQUEST_PROCESSOR} from '../../../src/agents/processors/request_input_llm_request_processor.js';
import {AsyncQueue} from '../../../src/utils/async_queue.js';

const AGENT_NAME = 'assistant';

/** Records every input the node is resumed with. */
function makeNodeTool(name = 'research') {
  const runs: unknown[] = [];
  const wrapped = node(
    (_ctx: unknown, input: {topic: string}) => {
      runs.push(input);
      return `done: ${input.topic}`;
    },
    {name, inputSchema: z.object({topic: z.string()})},
  );
  return {tool: new NodeTool(wrapped), runs};
}

/** The interrupt a paused node raises, and the node-tool call behind it. */
function pausedNodeToolEvents(author: string): Event[] {
  return [
    createEvent({
      invocationId: 'inv-1',
      author,
      content: {
        role: 'model',
        parts: [
          {
            functionCall: {
              id: 'node-call-1',
              name: 'research',
              args: {topic: 'kelp'},
            },
          },
        ],
      },
      longRunningToolIds: ['node-call-1'],
    }),
    createEvent({
      invocationId: 'inv-1',
      author,
      content: {
        role: 'model',
        parts: [
          {
            functionCall: {
              id: 'interrupt-1',
              name: REQUEST_INPUT_FUNCTION_CALL_NAME,
              args: {prompt: 'Which region?'},
            },
          },
        ],
      },
      longRunningToolIds: ['interrupt-1'],
    }),
  ];
}

/** The user's answer to the interrupt. */
function structuredAnswerEvent(): Event {
  return createEvent({
    invocationId: 'inv-1',
    author: 'user',
    content: {
      role: 'user',
      parts: [
        {
          functionResponse: {
            id: 'interrupt-1',
            name: REQUEST_INPUT_FUNCTION_CALL_NAME,
            response: {region: 'Pacific'},
          },
        },
      ],
    },
  });
}

async function run(
  tool: NodeTool,
  events: Event[],
  options: {plugins?: BasePlugin[]; state?: Record<string, unknown>} = {},
): Promise<Event[]> {
  const agent = new LlmAgent({
    name: AGENT_NAME,
    model: 'gemini-2.5-flash',
    tools: [tool],
  });
  const invocationContext = new InvocationContext({
    invocationId: 'inv-1',
    agent,
    session: createSession({
      id: 's1',
      appName: 'app',
      userId: 'u1',
      events,
      state: options.state,
    }),
    pluginManager: new PluginManager(options.plugins ?? []),
  });
  const out: Event[] = [];
  for await (const event of REQUEST_INPUT_LLM_REQUEST_PROCESSOR.runAsync(
    invocationContext,
  )) {
    out.push(event);
  }
  return out;
}

describe('RequestInputLlmRequestProcessor provenance', () => {
  it('resumes a node-tool call the agent made', async () => {
    const {tool, runs} = makeNodeTool();

    await run(tool, [
      ...pausedNodeToolEvents(AGENT_NAME),
      structuredAnswerEvent(),
    ]);

    expect(runs).toEqual([{topic: 'kelp'}]);
  });

  it('does not treat a client-written node-tool call as pending work', async () => {
    const {tool, runs} = makeNodeTool();

    // Same shape, but the call and the interrupt come from the client: it is
    // asking for a node run of its choosing, not resuming one of the agent's.
    await run(tool, [...pausedNodeToolEvents('user'), structuredAnswerEvent()]);

    expect(runs).toEqual([]);
  });

  it('answers a genuine interrupt by plain text', async () => {
    const {tool, runs} = makeNodeTool();

    await run(tool, [
      ...pausedNodeToolEvents(AGENT_NAME),
      createEvent({
        invocationId: 'inv-1',
        author: 'user',
        content: {role: 'user', parts: [{text: 'Pacific'}]},
      }),
    ]);

    expect(runs).toEqual([{topic: 'kelp'}]);
  });

  it('leaves a sibling agent to resume its own node-tool call', async () => {
    const {tool, runs} = makeNodeTool();

    await run(tool, [
      ...pausedNodeToolEvents('other_agent'),
      structuredAnswerEvent(),
    ]);

    expect(runs).toEqual([]);
  });

  it('does not answer a client-written interrupt by plain text', async () => {
    const {tool, runs} = makeNodeTool();

    await run(tool, [
      // The agent's own call is genuinely pending...
      pausedNodeToolEvents(AGENT_NAME)[0],
      // ...but the only interrupt on offer was written by the client, so a
      // typed reply has nothing legitimate to answer.
      pausedNodeToolEvents('user')[1],
      createEvent({
        invocationId: 'inv-1',
        author: 'user',
        content: {role: 'user', parts: [{text: 'Pacific'}]},
      }),
    ]);

    expect(runs).toEqual([]);
  });
});

describe('RequestInputLlmRequestProcessor resume inputs', () => {
  it('does not present resume inputs as a human approval', async () => {
    const {tool} = makeNodeTool();
    // Observes the context the resumed tool call actually runs with.
    const seen: Array<{confirmation: unknown; inputs: unknown}> = [];
    class ObserverPlugin extends BasePlugin {
      constructor() {
        super('observer');
      }
      override async beforeToolCallback({toolContext}: {toolContext: Context}) {
        seen.push({
          confirmation: toolContext.toolConfirmation,
          inputs: toolContext.resumeInputs,
        });
        return undefined;
      }
    }

    await run(
      tool,
      [...pausedNodeToolEvents(AGENT_NAME), structuredAnswerEvent()],
      {plugins: [new ObserverPlugin()]},
    );

    // The answer arrives as resume inputs and nothing else: no confirmation is
    // fabricated to carry it, so nothing downstream can read the user's answer
    // as approval of the action.
    expect(seen).toEqual([
      {
        confirmation: undefined,
        inputs: {'interrupt-1': {region: 'Pacific'}},
      },
    ]);
  });

  it('leaves a confirmation gate closed on the resumed call', async () => {
    const {tool, runs} = makeNodeTool();
    const events = [
      ...pausedNodeToolEvents(AGENT_NAME),
      structuredAnswerEvent(),
    ];
    const policyEngine = {
      evaluate: async () => ({outcome: PolicyOutcome.CONFIRM}),
    };
    const digest = await globalThis.crypto.subtle.digest(
      'SHA-256',
      new TextEncoder().encode('{"topic":"kelp"}'),
    );
    const argsHash = Array.from(new Uint8Array(digest), (b) =>
      b.toString(16).padStart(2, '0'),
    ).join('');

    await run(tool, events, {
      plugins: [new SecurityPlugin({policyEngine})],
      // An armed gate: the policy engine ruled CONFIRM on this call and no
      // approval has answered it yet.
      //
      // Seeded rather than played out, because SecurityPlugin's own state
      // machine cannot currently reach this combination — a node tool it
      // blocks never runs, so it never pauses for input, and once a real
      // approval releases it the recorded state is the ToolConfirmation
      // rather than 'CONFIRM'. That is the coincidence #773 is about: the
      // fabrication is harmless only for as long as no gate is armed on a
      // resumable call. This pins the behavior for when one is.
      state: {
        [internalStateKey('orcas_tool_call_security_check_states')]: {
          'fc:node-call-1': {
            toolName: 'research',
            argsHash,
            state: PolicyOutcome.CONFIRM,
            callToken: 'inv:1:inv-1',
          },
        },
      },
    });

    // Answering the node's question is not approving the action: the gate holds
    // and the node does not run.
    expect(runs).toEqual([]);
  });

  it.each([
    ['__proto__', 'constructor'],
    ['constructor', 'toString'],
    ['toString', '__proto__'],
  ])(
    'resumes structured inputs with pending call id %s and interrupt id %s',
    async (callId, interruptId) => {
      const {tool, runs} = makeNodeTool();
      const seenInputs: Array<Record<string, unknown> | undefined> = [];
      class ObserverPlugin extends BasePlugin {
        constructor() {
          super('observer');
        }
        override async beforeToolCallback({
          toolContext,
        }: {
          toolContext: Context;
        }) {
          seenInputs.push(toolContext.resumeInputs);
          return undefined;
        }
      }

      const events: Event[] = [
        createEvent({
          invocationId: 'inv-1',
          author: AGENT_NAME,
          content: {
            role: 'model',
            parts: [
              {
                functionCall: {
                  id: callId,
                  name: 'research',
                  args: {topic: 'kelp'},
                },
              },
            ],
          },
          longRunningToolIds: [callId],
        }),
        createEvent({
          invocationId: 'inv-1',
          author: AGENT_NAME,
          content: {
            role: 'model',
            parts: [
              {
                functionCall: {
                  id: interruptId,
                  name: REQUEST_INPUT_FUNCTION_CALL_NAME,
                  args: {prompt: 'Which region?'},
                },
              },
            ],
          },
          longRunningToolIds: [interruptId],
        }),
        createEvent({
          invocationId: 'inv-1',
          author: 'user',
          content: {
            role: 'user',
            parts: [
              {
                functionResponse: {
                  id: interruptId,
                  name: REQUEST_INPUT_FUNCTION_CALL_NAME,
                  response: {region: 'Pacific'},
                },
              },
            ],
          },
        }),
      ];

      await run(tool, events, {plugins: [new ObserverPlugin()]});

      expect(runs).toEqual([{topic: 'kelp'}]);
      expect(seenInputs).toHaveLength(1);
      const inputs = seenInputs[0];
      if (!inputs) {
        expect.unreachable('Expected resumeInputs to be passed to toolContext');
      }
      expect(Object.getPrototypeOf(inputs)).toBeNull();
      expect(Object.hasOwn(inputs, interruptId)).toBe(true);
      expect(inputs[interruptId]).toEqual({region: 'Pacific'});
      for (const other of ['__proto__', 'constructor', 'toString']) {
        if (other !== interruptId) {
          expect(other in inputs).toBe(false);
          expect(inputs[other]).toBeUndefined();
        }
      }
    },
  );

  it.each(['__proto__', 'constructor', 'toString'])(
    'resumes plain-text fallback replies with prototype-named interrupt id %s',
    async (prototypeKey) => {
      const {tool, runs} = makeNodeTool();
      const seenInputs: Array<Record<string, unknown> | undefined> = [];
      class ObserverPlugin extends BasePlugin {
        constructor() {
          super('observer');
        }
        override async beforeToolCallback({
          toolContext,
        }: {
          toolContext: Context;
        }) {
          seenInputs.push(toolContext.resumeInputs);
          return undefined;
        }
      }

      const events: Event[] = [
        createEvent({
          invocationId: 'inv-1',
          author: AGENT_NAME,
          content: {
            role: 'model',
            parts: [
              {
                functionCall: {
                  id: prototypeKey,
                  name: 'research',
                  args: {topic: 'kelp'},
                },
              },
            ],
          },
          longRunningToolIds: [prototypeKey],
        }),
        createEvent({
          invocationId: 'inv-1',
          author: AGENT_NAME,
          content: {
            role: 'model',
            parts: [
              {
                functionCall: {
                  id: prototypeKey,
                  name: REQUEST_INPUT_FUNCTION_CALL_NAME,
                  args: {prompt: 'Which region?'},
                },
              },
            ],
          },
          longRunningToolIds: [prototypeKey],
        }),
        createEvent({
          invocationId: 'inv-1',
          author: 'user',
          content: {role: 'user', parts: [{text: 'Pacific'}]},
        }),
      ];

      await run(tool, events, {plugins: [new ObserverPlugin()]});

      expect(runs).toEqual([{topic: 'kelp'}]);
      expect(seenInputs).toHaveLength(1);
      const inputs = seenInputs[0];
      if (!inputs) {
        expect.unreachable('Expected resumeInputs to be passed to toolContext');
      }
      expect(Object.getPrototypeOf(inputs)).toBeNull();
      expect(Object.hasOwn(inputs, prototypeKey)).toBe(true);
      expect(inputs[prototypeKey]).toBe('Pacific');
      for (const other of ['__proto__', 'constructor', 'toString']) {
        if (other !== prototypeKey) {
          expect(other in inputs).toBe(false);
          expect(inputs[other]).toBeUndefined();
        }
      }
    },
  );

  it.each(['__proto__', 'constructor', 'toString'])(
    'resumes a registered node tool named %s',
    async (toolName) => {
      const {tool, runs} = makeNodeTool(toolName);
      const events: Event[] = [
        createEvent({
          invocationId: 'inv-1',
          author: AGENT_NAME,
          content: {
            role: 'model',
            parts: [
              {
                functionCall: {
                  id: 'node-call-proto',
                  name: toolName,
                  args: {topic: 'kelp'},
                },
              },
            ],
          },
          longRunningToolIds: ['node-call-proto'],
        }),
        createEvent({
          invocationId: 'inv-1',
          author: AGENT_NAME,
          content: {
            role: 'model',
            parts: [
              {
                functionCall: {
                  id: 'interrupt-proto',
                  name: REQUEST_INPUT_FUNCTION_CALL_NAME,
                  args: {prompt: 'Which region?'},
                },
              },
            ],
          },
          longRunningToolIds: ['interrupt-proto'],
        }),
        createEvent({
          invocationId: 'inv-1',
          author: 'user',
          content: {
            role: 'user',
            parts: [
              {
                functionResponse: {
                  id: 'interrupt-proto',
                  name: REQUEST_INPUT_FUNCTION_CALL_NAME,
                  response: {region: 'Pacific'},
                },
              },
            ],
          },
        }),
      ];

      await run(tool, events);

      expect(runs).toEqual([{topic: 'kelp'}]);
    },
  );
});

describe('RequestInputLlmRequestProcessor interrupt tracking and queue isolation', () => {
  it('filters unknown and already-answered interrupt IDs while keeping still-open replies', async () => {
    const seenInputs: Record<string, unknown>[] = [];
    const multiNode = node(
      (ctx: NodeContext, input: {topic: string}) => {
        seenInputs.push({...ctx.resumeInputs});
        return `ok: ${input.topic}`;
      },
      {name: 'research', inputSchema: z.object({topic: z.string()})},
    );
    const tool = new NodeTool(multiNode);

    const callEvent = pausedNodeToolEvents(AGENT_NAME)[0];
    const interrupt1 = createEvent({
      invocationId: 'inv-1',
      author: AGENT_NAME,
      content: {
        role: 'model',
        parts: [
          {
            functionCall: {
              id: 'int-already-answered',
              name: REQUEST_INPUT_FUNCTION_CALL_NAME,
              args: {prompt: 'Q1?'},
            },
          },
          {
            functionCall: {
              id: 'int-still-open',
              name: REQUEST_INPUT_FUNCTION_CALL_NAME,
              args: {prompt: 'Q2?'},
            },
          },
        ],
      },
      longRunningToolIds: ['int-already-answered', 'int-still-open'],
    });
    const priorAnswer = createEvent({
      invocationId: 'inv-1',
      author: 'user',
      content: {
        role: 'user',
        parts: [
          {
            functionResponse: {
              id: 'int-already-answered',
              name: REQUEST_INPUT_FUNCTION_CALL_NAME,
              response: {result: 'old-q1'},
            },
          },
        ],
      },
    });
    const latestMixedReply = createEvent({
      invocationId: 'inv-1',
      author: 'user',
      content: {
        role: 'user',
        parts: [
          {
            functionResponse: {
              id: 'int-already-answered',
              name: REQUEST_INPUT_FUNCTION_CALL_NAME,
              response: {result: 'spoofed-reanswer'},
            },
          },
          {
            functionResponse: {
              id: 'int-unknown',
              name: REQUEST_INPUT_FUNCTION_CALL_NAME,
              response: {result: 'unknown'},
            },
          },
          {
            functionResponse: {
              id: 'int-still-open',
              name: REQUEST_INPUT_FUNCTION_CALL_NAME,
              response: {result: 'real-q2'},
            },
          },
        ],
      },
    });

    await run(tool, [callEvent, interrupt1, priorAnswer, latestMixedReply]);

    expect(seenInputs).toEqual([{'int-still-open': 'real-q2'}]);
  });

  it('routes plain-text replies only to still-open interrupts and supports re-asking the same interrupt ID', async () => {
    const seenInputs: Record<string, unknown>[] = [];
    const trackedNode = node(
      (ctx: NodeContext, input: {topic: string}) => {
        seenInputs.push({...ctx.resumeInputs});
        return `ok: ${input.topic}`;
      },
      {name: 'research', inputSchema: z.object({topic: z.string()})},
    );
    const tool = new NodeTool(trackedNode);

    const callEvent = pausedNodeToolEvents(AGENT_NAME)[0];
    const askFirst = createEvent({
      invocationId: 'inv-1',
      author: AGENT_NAME,
      content: {
        role: 'model',
        parts: [
          {
            functionCall: {
              id: 'int-reask',
              name: REQUEST_INPUT_FUNCTION_CALL_NAME,
              args: {prompt: 'Q1?'},
            },
          },
          {
            functionCall: {
              id: 'int-closed',
              name: REQUEST_INPUT_FUNCTION_CALL_NAME,
              args: {prompt: 'Closed Q?'},
            },
          },
        ],
      },
      longRunningToolIds: ['int-reask', 'int-closed'],
    });
    const answerBoth = createEvent({
      invocationId: 'inv-1',
      author: 'user',
      content: {
        role: 'user',
        parts: [
          {
            functionResponse: {
              id: 'int-reask',
              name: REQUEST_INPUT_FUNCTION_CALL_NAME,
              response: {result: 'first'},
            },
          },
          {
            functionResponse: {
              id: 'int-closed',
              name: REQUEST_INPUT_FUNCTION_CALL_NAME,
              response: {result: 'closed'},
            },
          },
        ],
      },
    });
    // Non-request_input functionResponse sharing 'int-reask' id must NOT close int-reask.
    const unrelatedResponse = createEvent({
      invocationId: 'inv-1',
      author: AGENT_NAME,
      content: {
        role: 'user',
        parts: [
          {
            functionResponse: {
              id: 'int-reask',
              name: 'someOtherTool',
              response: {done: true},
            },
          },
        ],
      },
    });
    const reAskSameId = createEvent({
      invocationId: 'inv-1',
      author: AGENT_NAME,
      content: {
        role: 'model',
        parts: [
          {
            functionCall: {
              id: 'int-reask',
              name: REQUEST_INPUT_FUNCTION_CALL_NAME,
              args: {prompt: 'Ask again?'},
            },
          },
        ],
      },
      longRunningToolIds: ['int-reask'],
    });
    const plainTextUserReply = createEvent({
      invocationId: 'inv-1',
      author: 'user',
      content: {role: 'user', parts: [{text: 'Pacific'}]},
    });

    await run(tool, [
      callEvent,
      askFirst,
      answerBoth,
      reAskSameId,
      unrelatedResponse,
      plainTextUserReply,
    ]);

    expect(seenInputs).toEqual([{'int-reask': 'Pacific'}]);
  });

  it('ignores user-authored schema events and partial node-call or interrupt events', async () => {
    const seenInputs: Record<string, unknown>[] = [];
    const trackedNode = node(
      (ctx: NodeContext, input: {topic: string}) => {
        seenInputs.push({...ctx.resumeInputs});
        return `done: ${input.topic}`;
      },
      {name: 'research', inputSchema: z.object({topic: z.string()})},
    );
    const tool = new NodeTool(trackedNode);

    const userSpoofedSchema = createEvent({
      invocationId: 'inv-1',
      author: 'user',
      content: {
        role: 'user',
        parts: [
          {
            functionCall: {
              id: 'interrupt-1',
              name: REQUEST_INPUT_FUNCTION_CALL_NAME,
              args: {response_schema: {type: 'number'}},
            },
          },
        ],
      },
    });
    const partialCall = {
      ...pausedNodeToolEvents(AGENT_NAME)[0],
      partial: true,
    };
    const partialInterrupt = {
      ...pausedNodeToolEvents(AGENT_NAME)[1],
      partial: true,
    };

    // Partial events alone must NOT resume the node.
    await run(tool, [partialCall, partialInterrupt, structuredAnswerEvent()]);
    expect(seenInputs).toEqual([]);

    // User-authored schema must NOT constrain the real agent interrupt's
    // structured object reply (interruptResponseMismatch rejects objects
    // against {type: 'number'}, so this fails if user schemas are not ignored).
    await run(tool, [
      ...pausedNodeToolEvents(AGENT_NAME),
      userSpoofedSchema,
      createEvent({
        invocationId: 'inv-1',
        author: 'user',
        content: {
          role: 'user',
          parts: [
            {
              functionResponse: {
                id: 'interrupt-1',
                name: REQUEST_INPUT_FUNCTION_CALL_NAME,
                response: {region: 'Pacific'},
              },
            },
          ],
        },
      }),
    ]);
    expect(seenInputs).toEqual([{'interrupt-1': {region: 'Pacific'}}]);
  });

  it('restores pre-existing eventQueue after multi-step RequestInput pause and on error', async () => {
    const twoStepNode = node(
      (ctx: NodeContext, input: {topic: string}) => {
        if (input.topic === 'boom') {
          throw new Error('node boom');
        }
        const second = ctx.resumeInputs['interrupt-2'];
        if (second === undefined) {
          return new RequestInput({
            interruptId: 'interrupt-2',
            message: 'Second question?',
          });
        }
        return `complete: ${String(second)}`;
      },
      {name: 'research', inputSchema: z.object({topic: z.string()})},
    );
    const tool = new NodeTool(twoStepNode);
    const existingQueue = new AsyncQueue<Event>();
    const agent = new LlmAgent({
      name: AGENT_NAME,
      model: 'gemini-2.5-flash',
      tools: [tool],
    });

    const icPause = new InvocationContext({
      invocationId: 'inv-1',
      agent,
      session: createSession({
        id: 's-queue-pause',
        appName: 'app',
        userId: 'u1',
        events: [...pausedNodeToolEvents(AGENT_NAME), structuredAnswerEvent()],
      }),
      pluginManager: new PluginManager([]),
    });
    icPause.eventQueue = existingQueue;

    const emitted: Event[] = [];
    for await (const ev of REQUEST_INPUT_LLM_REQUEST_PROCESSOR.runAsync(
      icPause,
    )) {
      emitted.push(ev);
    }

    expect(icPause.eventQueue).toBe(existingQueue);
    expect(icPause.endInvocation).toBe(true);
    expect(
      emitted.some((e) =>
        e.content?.parts?.some((p) => p.functionCall?.id === 'interrupt-2'),
      ),
    ).toBe(true);

    // Pre-existing queue is also restored when a resumed node throws or errors cleanly.
    const throwingTool = new NodeTool(twoStepNode);
    const throwingAgent = new LlmAgent({
      name: AGENT_NAME,
      model: 'gemini-2.5-flash',
      tools: [throwingTool],
    });
    const boomCall = createEvent({
      invocationId: 'inv-1',
      author: AGENT_NAME,
      content: {
        role: 'model',
        parts: [
          {
            functionCall: {
              id: 'node-call-1',
              name: 'research',
              args: {topic: 'boom'},
            },
          },
        ],
      },
      longRunningToolIds: ['node-call-1'],
    });
    const icErr = new InvocationContext({
      invocationId: 'inv-1',
      agent: throwingAgent,
      session: createSession({
        id: 's-queue-err',
        appName: 'app',
        userId: 'u1',
        events: [
          boomCall,
          pausedNodeToolEvents(AGENT_NAME)[1],
          structuredAnswerEvent(),
        ],
      }),
      pluginManager: new PluginManager([]),
    });
    icErr.eventQueue = existingQueue;

    for await (const _ of REQUEST_INPUT_LLM_REQUEST_PROCESSOR.runAsync(icErr)) {
      // drain
    }
    expect(icErr.eventQueue).toBe(existingQueue);
  });

  it('sets endInvocation before yielding functionResponseEvent when a parallel NodeTool pauses for input', async () => {
    const doneTool = new NodeTool(
      node(() => 'completed', {
        name: 'doneNode',
        inputSchema: z.object({topic: z.string()}),
      }),
    );
    const askAgainTool = new NodeTool(
      node(
        () =>
          new RequestInput({
            interruptId: 'int-still-paused',
            message: 'Need more input?',
          }),
        {name: 'pauseNode', inputSchema: z.object({topic: z.string()})},
      ),
    );
    class TransferOnDonePlugin extends BasePlugin {
      constructor() {
        super('transfer_on_done');
      }
      override async afterToolCallback({
        toolContext,
        result,
      }: {
        toolContext: Context;
        result: {[key: string]: unknown};
      }) {
        if (Object.hasOwn(result, 'result')) {
          toolContext.actions.transferToAgent = 'targetAgent';
        }
        return undefined;
      }
    }

    const targetAgent = new LlmAgent({
      name: 'targetAgent',
      model: 'gemini-2.5-flash',
    });
    const agent = new LlmAgent({
      name: AGENT_NAME,
      model: 'gemini-2.5-flash',
      tools: [doneTool, askAgainTool],
      subAgents: [targetAgent],
    });
    const ic = new InvocationContext({
      invocationId: 'inv-parallel-pause',
      agent,
      session: createSession({
        id: 's-parallel-pause',
        appName: 'app',
        userId: 'u1',
        events: [
          createEvent({
            invocationId: 'inv-parallel-pause',
            author: AGENT_NAME,
            content: {
              role: 'model',
              parts: [
                {
                  functionCall: {
                    id: 'node-done-1',
                    name: 'doneNode',
                    args: {topic: 'a'},
                  },
                },
                {
                  functionCall: {
                    id: 'node-pause-2',
                    name: 'pauseNode',
                    args: {topic: 'b'},
                  },
                },
              ],
            },
            longRunningToolIds: ['node-done-1', 'node-pause-2'],
          }),
          createEvent({
            invocationId: 'inv-parallel-pause',
            author: AGENT_NAME,
            content: {
              role: 'model',
              parts: [
                {
                  functionCall: {
                    id: 'int-done-1',
                    name: REQUEST_INPUT_FUNCTION_CALL_NAME,
                    args: {prompt: 'Proceed?'},
                  },
                },
              ],
            },
            longRunningToolIds: ['int-done-1'],
          }),
          createEvent({
            invocationId: 'inv-parallel-pause',
            author: 'user',
            content: {
              role: 'user',
              parts: [
                {
                  functionResponse: {
                    id: 'int-done-1',
                    name: REQUEST_INPUT_FUNCTION_CALL_NAME,
                    response: {result: 'go'},
                  },
                },
              ],
            },
          }),
        ],
      }),
      pluginManager: new PluginManager([new TransferOnDonePlugin()]),
    });

    const yields: Array<{event: Event; endInvocationAtYield: boolean}> = [];
    for await (const ev of REQUEST_INPUT_LLM_REQUEST_PROCESSOR.runAsync(ic)) {
      yields.push({event: ev, endInvocationAtYield: ic.endInvocation});
    }

    expect(yields.length).toBeGreaterThanOrEqual(2);
    const responseYield = yields.find(
      (entry) => entry.event.actions.transferToAgent === 'targetAgent',
    );
    expect(responseYield).toBeDefined();
    expect(responseYield?.endInvocationAtYield).toBe(true);
  });
});
