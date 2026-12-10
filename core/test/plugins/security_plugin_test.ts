/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import type {
  BaseLlmConnection,
  BaseTool,
  Event,
  LlmRequest,
  LlmResponse,
  NodeContext,
  RunConfig,
} from '@google/adk';
import {
  BaseLlm,
  BasePlugin,
  createEvent,
  createEventActions,
  createSession,
  FunctionTool,
  getFunctionResponses,
  InMemorySessionService,
  InvocationContext,
  LlmAgent,
  LongRunningFunctionTool,
  node,
  NodeTool,
  PluginManager,
  REQUEST_INPUT_FUNCTION_CALL_NAME,
  RequestInput,
  Runner,
} from '@google/adk';
import type {Content, FunctionCall} from '@google/genai';
import {createUserContent} from '@google/genai';
import {afterEach, describe, expect, it, vi} from 'vitest';
import {z} from 'zod/v3';
import {Context} from '../../src/agents/context.js';
import {
  BasePolicyEngine,
  getAskUserConfirmationFunctionCalls,
  InMemoryPolicyEngine,
  PolicyOutcome,
  REQUEST_CONFIRMATION_FUNCTION_CALL_NAME,
  SecurityPlugin,
} from '../../src/plugins/security_plugin.js';
import {ToolConfirmation} from '../../src/tools/tool_confirmation.js';

const POLICY_HINT_PREFIX = 'Policy engine requires confirmation calling tool: ';
const INTERMEDIATE_ERROR =
  'This tool call needs external confirmation before completion.';
const REJECTED_ERROR = 'Tool call rejected from confirmation flow.';
const UNRECOGNIZED_OUTCOME_ERROR =
  'This tool call is rejected by policy engine due to an unrecognized policy outcome.';
const AGENT_NAME = 'testAgent';

class ScriptedLlm extends BaseLlm {
  private index = 0;

  constructor(private readonly responses: LlmResponse[]) {
    super({model: 'gemini-flash-latest'});
  }

  async *generateContentAsync(
    _request: LlmRequest,
  ): AsyncGenerator<LlmResponse, void> {
    yield this.responses[this.index++] ?? {
      content: {role: 'model', parts: [{text: 'Done.'}]},
    };
  }

  async connect(_request: LlmRequest): Promise<BaseLlmConnection> {
    throw new Error('Live connections are not used in this test.');
  }
}

const confirmPlugin = () =>
  new SecurityPlugin({
    policyEngine: {evaluate: async () => ({outcome: PolicyOutcome.CONFIRM})},
  });

const modelCall = (calls: FunctionCall[]): LlmResponse => ({
  content: {
    role: 'model',
    parts: calls.map((functionCall) => ({functionCall})),
  },
});

const confirmReply = (id: string | undefined, confirmed: boolean) => ({
  functionResponse: {
    id,
    name: REQUEST_CONFIRMATION_FUNCTION_CALL_NAME,
    response: {confirmed},
  },
});

const toolResponseEvent = (
  author: string,
  response: Record<string, unknown>,
  id = 'fc-1',
  name = 'dangerousTool',
) =>
  createEvent({
    invocationId: 'inv-1',
    author,
    content: {role: 'user', parts: [{functionResponse: {id, name, response}}]},
  });

function makeTool(name = 'dangerousTool', requireConfirmation = false) {
  const executed: Array<Record<string, unknown>> = [];
  const tool = new FunctionTool({
    name,
    description: 'Test tool.',
    parameters: z.object({amount: z.number().optional()}),
    requireConfirmation,
    execute: (args) => {
      executed.push(args);
      return {ok: true, args};
    },
  });
  return {tool, executed};
}

function makeNodeTool(name = 'researchNode') {
  const runs: string[] = [];
  const wrapped = node(
    (ctx: NodeContext, input: {topic: string}) => {
      const region = ctx.resumeInputs['int-region'];
      if (region === undefined) {
        return new RequestInput({
          interruptId: 'int-region',
          message: 'Which region?',
        });
      }
      const text = typeof region === 'string' ? region : JSON.stringify(region);
      const label = `${input.topic}:${text}`;
      runs.push(label);
      return {summary: label};
    },
    {name, inputSchema: z.object({topic: z.string()})},
  );
  return {tool: new NodeTool(wrapped), runs};
}

function makeGateEvent(
  options: {
    author?: string;
    branch?: string;
    partial?: boolean;
    confirmationCallId?: string;
    functionCallId?: string;
    toolName?: string;
    args?: unknown;
    omitArgs?: boolean;
    hint?: string;
    omitCallConfirmation?: boolean;
    actionConfirmations?: Record<string, ToolConfirmation>;
  } = {},
): Event {
  const toolName = options.toolName ?? 'dangerousTool';
  const hint =
    'hint' in options ? options.hint : `${POLICY_HINT_PREFIX}${toolName}`;
  const original: Record<string, unknown> = {
    id: options.functionCallId ?? 'fc-1',
    name: toolName,
  };
  if (!options.omitArgs) {
    original['args'] = 'args' in options ? options.args : {amount: 10};
  }
  const fcArgs: Record<string, unknown> = {originalFunctionCall: original};
  if (!options.omitCallConfirmation) {
    fcArgs['toolConfirmation'] =
      hint === undefined ? {} : {hint, confirmed: false};
  }
  return createEvent({
    invocationId: 'inv-1',
    author: options.author ?? AGENT_NAME,
    branch: options.branch,
    partial: options.partial,
    actions: options.actionConfirmations
      ? createEventActions({
          requestedToolConfirmations: options.actionConfirmations,
        })
      : undefined,
    content: modelCall([
      {
        id: options.confirmationCallId ?? 'confirm-1',
        name: REQUEST_CONFIRMATION_FUNCTION_CALL_NAME,
        args: fcArgs,
      },
    ]).content,
  });
}

function makeConfirmResponseEvent({
  confirmationCallId = 'confirm-1',
  response,
}: {
  confirmationCallId?: string;
  response: Record<string, unknown> | ToolConfirmation | undefined;
}): Event {
  const functionResponse: {id: string; name: string} = {
    id: confirmationCallId,
    name: REQUEST_CONFIRMATION_FUNCTION_CALL_NAME,
  };
  Object.defineProperty(functionResponse, 'response', {
    value: response,
    enumerable: true,
    writable: true,
    configurable: true,
  });
  return createEvent({
    invocationId: 'inv-1',
    author: 'user',
    content: {role: 'user', parts: [{functionResponse}]},
  });
}

function makeToolContext(
  options: {
    events?: Event[];
    branch?: string;
    agentName?: string;
    functionCallId?: string;
    toolConfirmation?: ToolConfirmation;
    resumeInputs?: Record<string, unknown>;
    deleteEvents?: boolean;
  } = {},
) {
  const session = createSession({
    id: 'sess-1',
    appName: 'securityApp',
    userId: 'user-1',
    events: options.events ?? [],
  });
  if (options.deleteEvents) {
    Reflect.deleteProperty(session, 'events');
  }
  const invocationContext = new InvocationContext({
    invocationId: 'inv-1',
    branch: options.branch,
    agent: new LlmAgent({
      name: options.agentName ?? AGENT_NAME,
      model: 'gemini-flash-latest',
    }),
    session,
    pluginManager: new PluginManager([]),
  });
  const toolContext = new Context({
    invocationContext,
    functionCallId:
      'functionCallId' in options ? options.functionCallId : 'fc-1',
    toolConfirmation: options.toolConfirmation,
    resumeInputs: options.resumeInputs,
  });
  return {session, toolContext};
}

async function setupRunner({
  tools,
  responses = [],
  policyEngine,
  history = [],
}: {
  tools: BaseTool[];
  responses?: LlmResponse[];
  policyEngine?: BasePolicyEngine;
  history?: Event[];
}) {
  const sessionService = new InMemorySessionService();
  const runner = new Runner({
    appName: 'securityTestApp',
    agent: new LlmAgent({
      name: AGENT_NAME,
      model: new ScriptedLlm(responses),
      tools,
    }),
    sessionService,
    plugins: [new SecurityPlugin(policyEngine ? {policyEngine} : undefined)],
  });
  const session = await sessionService.createSession({
    appName: 'securityTestApp',
    userId: 'user-1',
  });
  for (const event of history) {
    await sessionService.appendEvent({session, event});
  }
  const runTurn = async (
    newMessage: Content,
    runConfig?: RunConfig,
  ): Promise<Event[]> => {
    const events: Event[] = [];
    for await (const event of runner.runAsync({
      userId: 'user-1',
      sessionId: session.id,
      newMessage,
      runConfig,
    })) {
      events.push(event);
    }
    return events;
  };
  return {runTurn, session, sessionService};
}

describe('SecurityPlugin', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  describe('public surface and statelessness', () => {
    it('defaults to InMemoryPolicyEngine and implements only beforeToolCallback', () => {
      const plugin = new SecurityPlugin();
      expect(plugin.name).toBe('security_plugin');
      expect(
        Object.hasOwn(SecurityPlugin.prototype, 'beforeToolCallback'),
      ).toBe(true);
      for (const hook of [
        'beforeAgentCallback',
        'afterToolCallback',
        'onEventCallback',
      ] as const) {
        expect(Object.hasOwn(SecurityPlugin.prototype, hook)).toBe(false);
        expect(plugin[hook]).toBe(BasePlugin.prototype[hook]);
      }
    });

    it('permits calls with InMemoryPolicyEngine and writes nothing to session.state or stateDelta', async () => {
      const {tool} = makeTool();
      expect(
        await new InMemoryPolicyEngine().evaluate({
          tool,
          toolArgs: {amount: 1},
        }),
      ).toMatchObject({outcome: PolicyOutcome.ALLOW});

      for (const outcome of [
        PolicyOutcome.ALLOW,
        PolicyOutcome.DENY,
        PolicyOutcome.CONFIRM,
      ]) {
        const plugin = new SecurityPlugin({
          policyEngine: {evaluate: async () => ({outcome})},
        });
        const {session, toolContext} = makeToolContext();
        await plugin.beforeToolCallback({
          tool,
          toolArgs: {amount: 5},
          toolContext,
        });
        expect(session.state).toEqual({});
        expect(toolContext.actions.stateDelta).toEqual({});
      }
    });

    it('extracts confirmation calls with getAskUserConfirmationFunctionCalls', () => {
      expect(getAskUserConfirmationFunctionCalls(makeGateEvent())).toHaveLength(
        1,
      );
      expect(
        getAskUserConfirmationFunctionCalls(
          createEvent({invocationId: 'inv-1', author: AGENT_NAME}),
        ),
      ).toEqual([]);
    });
  });

  describe('policy outcomes', () => {
    it.each([
      {
        name: 'ALLOW',
        result: {outcome: PolicyOutcome.ALLOW},
        expected: undefined,
      },
      {
        name: 'DENY with reason',
        result: {outcome: PolicyOutcome.DENY, reason: 'Blocked by rule'},
        expected: {
          error:
            'This tool call is rejected by policy engine. Reason: Blocked by rule',
        },
      },
      {
        name: 'DENY without reason',
        result: {outcome: PolicyOutcome.DENY},
        expected: {error: 'This tool call is rejected by policy engine.'},
      },
      {
        name: 'unrecognized outcome',
        result: {outcome: 'UNKNOWN'},
        expected: {error: UNRECOGNIZED_OUTCOME_ERROR},
      },
      {
        name: 'empty outcome',
        result: {outcome: ''},
        expected: {error: UNRECOGNIZED_OUTCOME_ERROR},
      },
    ])('handles $name', async ({result, expected}) => {
      const evaluate = vi.fn(async () => result);
      const plugin = new SecurityPlugin({policyEngine: {evaluate}});
      const {tool} = makeTool();
      const {toolContext} = makeToolContext();

      expect(
        await plugin.beforeToolCallback({
          tool,
          toolArgs: {amount: 10},
          toolContext,
        }),
      ).toEqual(expected);
      expect(evaluate).toHaveBeenCalledWith({tool, toolArgs: {amount: 10}});
    });

    it('requests confirmation with prefix, optional reason, and tool payload under CONFIRM', async () => {
      const {tool} = makeTool('wireFunds');
      const evaluate = vi
        .fn<BasePolicyEngine['evaluate']>()
        .mockResolvedValueOnce({outcome: PolicyOutcome.CONFIRM})
        .mockResolvedValueOnce({
          outcome: PolicyOutcome.CONFIRM,
          reason: 'High value transfer',
        });
      const plugin = new SecurityPlugin({policyEngine: {evaluate}});

      const first = makeToolContext({functionCallId: 'fc-a'});
      expect(
        await plugin.beforeToolCallback({
          tool,
          toolArgs: {amount: 99},
          toolContext: first.toolContext,
        }),
      ).toEqual({partial: INTERMEDIATE_ERROR});
      expect(
        first.toolContext.actions.requestedToolConfirmations['fc-a'],
      ).toEqual(
        new ToolConfirmation({
          hint: `${POLICY_HINT_PREFIX}wireFunds`,
          confirmed: false,
          payload: {toolName: 'wireFunds', toolArgs: {amount: 99}},
        }),
      );

      const second = makeToolContext({functionCallId: 'fc-b'});
      await plugin.beforeToolCallback({
        tool,
        toolArgs: {amount: 200},
        toolContext: second.toolContext,
      });
      expect(
        second.toolContext.actions.requestedToolConfirmations['fc-b'],
      ).toEqual(
        new ToolConfirmation({
          hint: `${POLICY_HINT_PREFIX}wireFunds. Reason: High value transfer`,
          confirmed: false,
          payload: {toolName: 'wireFunds', toolArgs: {amount: 200}},
        }),
      );
    });

    it('allows CONFIRM when approved against a verified gate and clears toolConfirmation', async () => {
      const {tool} = makeTool();
      const {toolContext} = makeToolContext({
        events: [makeGateEvent()],
        toolConfirmation: new ToolConfirmation({confirmed: true}),
      });

      expect(
        await confirmPlugin().beforeToolCallback({
          tool,
          toolArgs: {amount: 10},
          toolContext,
        }),
      ).toBeUndefined();
      expect(toolContext.toolConfirmation).toBeUndefined();
    });

    it.each([
      {
        name: 'confirmed=false',
        confirmation: new ToolConfirmation({confirmed: false}),
      },
      {name: 'string "true"', confirmation: {confirmed: 'true'}},
      {
        name: 'inherited prototype confirmed=true',
        confirmation: Object.assign(Object.create({confirmed: true}), {}),
      },
      {name: 'null confirmation', confirmation: null},
    ])(
      'rejects and clears $name under CONFIRM without a session gate',
      async ({confirmation}) => {
        const {tool} = makeTool();
        const {toolContext} = makeToolContext();
        Object.assign(toolContext, {toolConfirmation: confirmation});

        expect(
          await confirmPlugin().beforeToolCallback({
            tool,
            toolArgs: {amount: 10},
            toolContext,
          }),
        ).toEqual({error: REJECTED_ERROR});
        expect(toolContext.toolConfirmation).toBeUndefined();
      },
    );
  });

  describe('self-confirming tools and dynamic policy transitions', () => {
    it.each([true, false])(
      'preserves self-confirming FunctionTool confirmation under ALLOW when confirmed=%s',
      async (approved) => {
        const {tool, executed} = makeTool('sensitiveAction', true);
        const {runTurn} = await setupRunner({
          tools: [tool],
          responses: [
            modelCall([
              {id: 'fc-self', name: 'sensitiveAction', args: {amount: 50}},
            ]),
          ],
        });

        const turn1 = await runTurn(createUserContent('Run sensitive action'));
        const [gate] = turn1.flatMap(getAskUserConfirmationFunctionCalls);
        const turn2 = await runTurn({
          role: 'user',
          parts: [confirmReply(gate?.id, approved)],
        });

        expect(executed).toEqual(approved ? [{amount: 50}] : []);
        expect(turn2.flatMap(getFunctionResponses)[0]?.response).toEqual(
          approved
            ? {ok: true, args: {amount: 50}}
            : {error: 'This tool call is rejected.'},
        );
      },
    );

    it('lets self-confirming FunctionTool raise its own gate after SecurityPlugin CONFIRM approval', async () => {
      const {tool, executed} = makeTool('sensitiveAction', true);
      const evaluate = vi.fn(async () => ({outcome: PolicyOutcome.CONFIRM}));
      const {runTurn} = await setupRunner({
        tools: [tool],
        responses: [
          modelCall([
            {id: 'fc-dual', name: 'sensitiveAction', args: {amount: 75}},
          ]),
        ],
        policyEngine: {evaluate},
      });

      const turn1 = await runTurn(createUserContent('Run dual confirmation'));
      const [gate] = turn1.flatMap(getAskUserConfirmationFunctionCalls);
      const turn2 = await runTurn({
        role: 'user',
        parts: [confirmReply(gate?.id, true)],
      });

      expect(evaluate).toHaveBeenCalledTimes(2);
      expect(executed).toEqual([]);
      expect(
        turn2[0]?.actions.requestedToolConfirmations['fc-dual']?.hint,
      ).toContain('Please approve or reject');
      expect(turn2.flatMap(getFunctionResponses)[0]?.response).toEqual({
        error:
          'This tool call requires confirmation, please approve or reject.',
      });
    });

    it('clears SecurityPlugin approval on dynamic CONFIRM-to-ALLOW so self-confirming FunctionTool still prompts', async () => {
      const {tool, executed} = makeTool('sensitiveAction', true);
      const evaluate = vi
        .fn<BasePolicyEngine['evaluate']>()
        .mockResolvedValueOnce({outcome: PolicyOutcome.CONFIRM})
        .mockResolvedValue({outcome: PolicyOutcome.ALLOW});
      const {runTurn} = await setupRunner({
        tools: [tool],
        responses: [
          modelCall([
            {id: 'fc-dyn-allow', name: 'sensitiveAction', args: {amount: 75}},
          ]),
        ],
        policyEngine: {evaluate},
      });

      const turn1 = await runTurn(createUserContent('Run dynamic transition'));
      const [policyGate] = turn1.flatMap(getAskUserConfirmationFunctionCalls);
      const turn2 = await runTurn({
        role: 'user',
        parts: [confirmReply(policyGate?.id, true)],
      });

      expect(evaluate).toHaveBeenCalledTimes(2);
      expect(executed).toEqual([]);
      expect(
        turn2[0]?.actions.requestedToolConfirmations['fc-dyn-allow']?.hint,
      ).toContain('Please approve or reject');
      expect(turn2.flatMap(getFunctionResponses)[0]?.response).toEqual({
        error:
          'This tool call requires confirmation, please approve or reject.',
      });
    });

    it('rejects dynamic CONFIRM-to-ALLOW rejection only when latest gate belongs to SecurityPlugin', async () => {
      const {tool} = makeTool();
      const plugin = new SecurityPlugin();

      const policyCtx = makeToolContext({
        events: [makeGateEvent()],
        toolConfirmation: new ToolConfirmation({confirmed: false}),
      });
      expect(
        await plugin.beforeToolCallback({
          tool,
          toolArgs: {amount: 10},
          toolContext: policyCtx.toolContext,
        }),
      ).toEqual({error: REJECTED_ERROR});
      expect(policyCtx.toolContext.toolConfirmation).toBeUndefined();

      const toolCtx = makeToolContext({
        events: [
          makeGateEvent(),
          makeGateEvent({hint: 'Please approve or reject tool call.'}),
        ],
        toolConfirmation: new ToolConfirmation({confirmed: false}),
      });
      expect(
        await plugin.beforeToolCallback({
          tool,
          toolArgs: {amount: 10},
          toolContext: toolCtx.toolContext,
        }),
      ).toBeUndefined();
      expect(toolCtx.toolContext.toolConfirmation?.confirmed).toBe(false);
    });
  });

  describe('fail-closed gate verification under CONFIRM', () => {
    it('fails closed when functionCallId is missing on real Context', async () => {
      const plugin = confirmPlugin();
      const {tool} = makeTool();

      const direct = makeToolContext({
        events: [makeGateEvent()],
        functionCallId: undefined,
        toolConfirmation: new ToolConfirmation({confirmed: true}),
      });
      await expect(
        plugin.beforeToolCallback({
          tool,
          toolArgs: {amount: 10},
          toolContext: direct.toolContext,
        }),
      ).rejects.toThrow('functionCallId is not set.');
      expect(direct.toolContext.toolConfirmation).toBeUndefined();

      const spied = makeToolContext({
        events: [makeGateEvent()],
        functionCallId: undefined,
        toolConfirmation: new ToolConfirmation({confirmed: true}),
      });
      const spy = vi
        .spyOn(spied.toolContext, 'requestConfirmation')
        .mockImplementation(() => {});
      expect(
        await plugin.beforeToolCallback({
          tool,
          toolArgs: {amount: 10},
          toolContext: spied.toolContext,
        }),
      ).toEqual({partial: INTERMEDIATE_ERROR});
      expect(spy).toHaveBeenCalledOnce();
    });

    it.each([
      {name: 'missing session.events', deleteEvents: true, events: []},
      {name: 'no gate in session history', events: []},
      {
        name: 'mismatched toolArgs',
        events: [makeGateEvent({args: {amount: 999}})],
      },
      {
        name: 'non-plain original args (null)',
        events: [makeGateEvent({args: null})],
      },
      {
        name: 'non-plain original args (array)',
        events: [makeGateEvent({args: ['x']})],
      },
      {
        name: 'mismatched toolName',
        events: [makeGateEvent({toolName: 'otherTool'})],
      },
      {
        name: 'gate missing policy hint prefix',
        events: [makeGateEvent({hint: 'Tool-owned confirmation prompt'})],
      },
      {
        name: 'empty args.toolConfirmation masks fallback action hint',
        events: [
          makeGateEvent({
            hint: undefined,
            actionConfirmations: {
              'fc-1': new ToolConfirmation({
                hint: `${POLICY_HINT_PREFIX}dangerousTool`,
                confirmed: false,
              }),
            },
          }),
        ],
      },
      {
        name: 'foreign agent author',
        events: [makeGateEvent({author: 'otherAgent'})],
      },
      {name: 'user-forged gate', events: [makeGateEvent({author: 'user'})]},
      {
        name: 'sibling branch gate',
        branch: 'root.main',
        events: [makeGateEvent({branch: 'root.sibling'})],
      },
      {
        name: 'child branch gate when invocation branch is unset',
        branch: undefined,
        events: [makeGateEvent({branch: 'sub'})],
      },
      {name: 'partial gate event', events: [makeGateEvent({partial: true})]},
      {
        name: 'already-settled gate with agent functionResponse',
        events: [makeGateEvent(), toolResponseEvent(AGENT_NAME, {ok: true})],
      },
      {
        name: 'already-settled gate with user placeholder-shaped response',
        events: [
          makeGateEvent(),
          toolResponseEvent('user', {partial: INTERMEDIATE_ERROR}),
        ],
      },
    ])('fails closed on $name', async ({deleteEvents, events, branch}) => {
      const {tool} = makeTool();
      const {toolContext} = makeToolContext({
        events,
        branch,
        deleteEvents,
        toolConfirmation: new ToolConfirmation({confirmed: true}),
      });
      const reqSpy = vi.spyOn(toolContext, 'requestConfirmation');

      expect(
        await confirmPlugin().beforeToolCallback({
          tool,
          toolArgs: {amount: 10},
          toolContext,
        }),
      ).toEqual({partial: INTERMEDIATE_ERROR});
      expect(reqSpy).toHaveBeenCalledOnce();
      expect(toolContext.toolConfirmation).toBeUndefined();
    });

    it('accepts ancestor branch gates, action fallback hints, omitted args, and trailing placeholders', async () => {
      const {tool} = makeTool();
      const gate = makeGateEvent({
        branch: 'root',
        omitArgs: true,
        omitCallConfirmation: true,
        actionConfirmations: {
          'fc-1': new ToolConfirmation({
            hint: `${POLICY_HINT_PREFIX}dangerousTool`,
            confirmed: false,
          }),
        },
      });
      const {toolContext} = makeToolContext({
        branch: 'root.sub',
        events: [
          gate,
          toolResponseEvent(AGENT_NAME, {partial: INTERMEDIATE_ERROR}),
        ],
        toolConfirmation: new ToolConfirmation({confirmed: true}),
      });

      expect(
        await confirmPlugin().beforeToolCallback({
          tool,
          toolArgs: {},
          toolContext,
        }),
      ).toBeUndefined();
      expect(toolContext.toolConfirmation).toBeUndefined();
    });
  });

  describe('NodeTool resume and LongRunningFunctionTool replay protection', () => {
    it('resumes NodeTool via RequestInputLlmRequestProcessor when confirmed in session.events', async () => {
      const {tool, runs} = makeNodeTool();
      const {runTurn} = await setupRunner({
        tools: [tool],
        policyEngine: {
          evaluate: async () => ({outcome: PolicyOutcome.CONFIRM}),
        },
        history: [
          createEvent({
            invocationId: 'inv-1',
            author: 'user',
            content: createUserContent('Start node'),
          }),
          createEvent({
            invocationId: 'inv-1',
            author: AGENT_NAME,
            content: modelCall([
              {id: 'fc-node', name: 'researchNode', args: {topic: 'kelp'}},
            ]).content,
            longRunningToolIds: ['fc-node'],
          }),
          makeGateEvent({
            functionCallId: 'fc-node',
            toolName: 'researchNode',
            args: {topic: 'kelp'},
          }),
          makeConfirmResponseEvent({response: {confirmed: true}}),
          createEvent({
            invocationId: 'inv-1',
            author: AGENT_NAME,
            content: modelCall([
              {
                id: 'int-region',
                name: REQUEST_INPUT_FUNCTION_CALL_NAME,
                args: {prompt: 'Which region?'},
              },
            ]).content,
            longRunningToolIds: ['int-region'],
          }),
        ],
      });

      const events = await runTurn({
        role: 'user',
        parts: [
          {
            functionResponse: {
              id: 'int-region',
              name: REQUEST_INPUT_FUNCTION_CALL_NAME,
              response: {result: 'Pacific'},
            },
          },
        ],
      });

      expect(runs).toEqual(['kelp:Pacific']);
      expect(events.flatMap(getFunctionResponses)[0]?.response).toEqual({
        summary: 'kelp:Pacific',
      });
    });

    it.each([
      {name: 'plain object', response: {confirmed: true}},
      {
        name: 'JSON-encoded wrapper',
        response: {response: JSON.stringify({confirmed: true})},
      },
      {
        name: 'ToolConfirmation instance',
        response: new ToolConfirmation({confirmed: true}),
      },
    ])('accepts NodeTool resume with $name response', async ({response}) => {
      const {tool} = makeNodeTool();
      const {toolContext} = makeToolContext({
        events: [
          makeGateEvent({toolName: 'researchNode', args: {topic: 'kelp'}}),
          makeConfirmResponseEvent({response}),
        ],
        resumeInputs: {'int-region': 'Pacific'},
      });

      expect(
        await confirmPlugin().beforeToolCallback({
          tool,
          toolArgs: {topic: 'kelp'},
          toolContext,
        }),
      ).toBeUndefined();
    });

    it.each([true, false])(
      'handles plainTextToolConfirmation when approved=%s for FunctionTool under CONFIRM',
      async (approved) => {
        const {tool, executed} = makeTool();
        const {runTurn} = await setupRunner({
          tools: [tool],
          responses: [
            modelCall([
              {id: 'fc-plain', name: 'dangerousTool', args: {amount: 12}},
            ]),
          ],
          policyEngine: {
            evaluate: async () => ({outcome: PolicyOutcome.CONFIRM}),
          },
        });

        await runTurn(createUserContent('Run tool'), {
          plainTextToolConfirmation: true,
        });
        const turn2 = await runTurn(
          createUserContent(approved ? 'yes' : 'no'),
          {plainTextToolConfirmation: true},
        );

        expect(executed).toEqual(approved ? [{amount: 12}] : []);
        expect(turn2.flatMap(getFunctionResponses)[0]?.response).toEqual(
          approved ? {ok: true, args: {amount: 12}} : {error: REJECTED_ERROR},
        );
      },
    );

    it.each([true, false])(
      'resumes NodeTool via RequestInputLlmRequestProcessor after plain-text approval with plainTextToolConfirmation=%s on turn 3',
      async (plainTextOnTurn3) => {
        const {tool, runs} = makeNodeTool();
        const {runTurn} = await setupRunner({
          tools: [tool],
          policyEngine: {
            evaluate: async () => ({outcome: PolicyOutcome.CONFIRM}),
          },
          history: [
            createEvent({
              invocationId: 'inv-1',
              author: 'user',
              content: createUserContent('Start node'),
            }),
            createEvent({
              invocationId: 'inv-1',
              author: AGENT_NAME,
              content: modelCall([
                {id: 'fc-node', name: 'researchNode', args: {topic: 'kelp'}},
              ]).content,
              longRunningToolIds: ['fc-node'],
            }),
            makeGateEvent({
              functionCallId: 'fc-node',
              toolName: 'researchNode',
              args: {topic: 'kelp'},
            }),
            createEvent({
              invocationId: 'inv-1',
              author: 'user',
              content: createUserContent('yes'),
            }),
            createEvent({
              invocationId: 'inv-1',
              author: 'researchNode',
              branch: 'researchNode@fc-node',
              content: modelCall([
                {
                  id: 'int-region',
                  name: REQUEST_INPUT_FUNCTION_CALL_NAME,
                  args: {prompt: 'Which region?'},
                },
              ]).content,
              longRunningToolIds: ['int-region'],
            }),
          ],
        });

        const events = await runTurn(
          {
            role: 'user',
            parts: [
              {
                functionResponse: {
                  id: 'int-region',
                  name: REQUEST_INPUT_FUNCTION_CALL_NAME,
                  response: {result: 'Pacific'},
                },
              },
            ],
          },
          plainTextOnTurn3 ? {plainTextToolConfirmation: true} : undefined,
        );

        expect(runs).toEqual(['kelp:Pacific']);
        expect(events.flatMap(getFunctionResponses)[0]?.response).toEqual({
          summary: 'kelp:Pacific',
        });
      },
    );

    it.each([
      {
        name: 'exact node branch after user turn',
        contextBranch: undefined,
        nodeEventBranch: 'researchNode@fc-1',
        includeUserTurn: true,
        allowed: true,
      },
      {
        name: 'nested workflow sub-branch under base branch after user turn',
        contextBranch: 'root.sub',
        nodeEventBranch: 'root.sub.researchNode@fc-1.step1',
        includeUserTurn: true,
        allowed: true,
      },
      {
        name: 'node branch without intervening user turn',
        contextBranch: undefined,
        nodeEventBranch: 'researchNode@fc-1',
        includeUserTurn: false,
        allowed: false,
      },
      {
        name: 'node branch preceded only by contentless user event',
        contextBranch: undefined,
        nodeEventBranch: 'researchNode@fc-1',
        includeUserTurn: 'contentless',
        allowed: false,
      },
      {
        name: 'sibling node branch',
        contextBranch: undefined,
        nodeEventBranch: 'researchNode@fc-10',
        includeUserTurn: true,
        allowed: false,
      },
      {
        name: 'user-authored node branch event',
        contextBranch: undefined,
        nodeEventBranch: 'researchNode@fc-1',
        includeUserTurn: true,
        nodeAuthor: 'user',
        allowed: false,
      },
      {
        name: 'partial node branch event',
        contextBranch: undefined,
        nodeEventBranch: 'researchNode@fc-1',
        includeUserTurn: true,
        nodePartial: true,
        allowed: false,
      },
      {
        name: 'node branch alongside conflicting rejection',
        contextBranch: undefined,
        nodeEventBranch: 'researchNode@fc-1',
        includeUserTurn: true,
        includeRejection: true,
        allowed: false,
      },
    ])(
      'NodeTool branch resume guard ($name)',
      async ({
        contextBranch,
        nodeEventBranch,
        includeUserTurn,
        nodeAuthor = 'researchNode',
        nodePartial = false,
        includeRejection = false,
        allowed,
      }) => {
        const {tool} = makeNodeTool();
        const events: Event[] = [
          makeGateEvent({
            branch: contextBranch,
            toolName: 'researchNode',
            args: {topic: 'kelp'},
          }),
        ];
        if (includeUserTurn === true) {
          events.push(
            createEvent({
              invocationId: 'inv-1',
              author: 'user',
              branch: contextBranch,
              content: createUserContent('yes'),
            }),
          );
        } else if (includeUserTurn === 'contentless') {
          events.push(
            createEvent({
              invocationId: 'inv-1',
              author: 'user',
              branch: contextBranch,
              actions: createEventActions({stateDelta: {note: 'audit'}}),
            }),
          );
        }
        events.push(
          createEvent({
            invocationId: 'inv-1',
            author: nodeAuthor,
            branch: nodeEventBranch,
            partial: nodePartial,
            content: modelCall([
              {
                id: 'int-region',
                name: REQUEST_INPUT_FUNCTION_CALL_NAME,
                args: {prompt: 'Which region?'},
              },
            ]).content,
          }),
        );
        if (includeRejection) {
          events.push(makeConfirmResponseEvent({response: {confirmed: false}}));
        }

        const {toolContext} = makeToolContext({
          branch: contextBranch,
          events,
          resumeInputs: {'int-region': 'Pacific'},
        });
        const result = await confirmPlugin().beforeToolCallback({
          tool,
          toolArgs: {topic: 'kelp'},
          toolContext,
        });
        expect(result).toEqual(
          allowed ? undefined : {partial: INTERMEDIATE_ERROR},
        );
      },
    );

    it('blocks NodeTool with empty resumeInputs, conflicting rejection, and LongRunningFunctionTool bypass', async () => {
      const plugin = confirmPlugin();
      const {tool: nodeTool} = makeNodeTool();
      const lroTool = new LongRunningFunctionTool({
        name: 'asyncJob',
        description: 'Long running tool.',
        parameters: z.object({topic: z.string()}),
        execute: () => undefined,
      });
      const gate = makeGateEvent({
        toolName: 'researchNode',
        args: {topic: 'kelp'},
      });

      const emptyCtx = makeToolContext({
        events: [gate, makeConfirmResponseEvent({response: {confirmed: true}})],
      });
      expect(
        await plugin.beforeToolCallback({
          tool: nodeTool,
          toolArgs: {topic: 'kelp'},
          toolContext: emptyCtx.toolContext,
        }),
      ).toEqual({partial: INTERMEDIATE_ERROR});

      const conflictCtx = makeToolContext({
        events: [
          gate,
          makeConfirmResponseEvent({response: {confirmed: true}}),
          makeConfirmResponseEvent({response: {confirmed: false}}),
        ],
        resumeInputs: {'int-region': 'Pacific'},
      });
      expect(
        await plugin.beforeToolCallback({
          tool: nodeTool,
          toolArgs: {topic: 'kelp'},
          toolContext: conflictCtx.toolContext,
        }),
      ).toEqual({partial: INTERMEDIATE_ERROR});

      const lroCtx = makeToolContext({
        events: [
          makeGateEvent({toolName: 'asyncJob', args: {topic: 'kelp'}}),
          makeConfirmResponseEvent({response: {confirmed: true}}),
        ],
        resumeInputs: {'int-region': 'Pacific'},
      });
      expect(
        await plugin.beforeToolCallback({
          tool: lroTool,
          toolArgs: {topic: 'kelp'},
          toolContext: lroCtx.toolContext,
        }),
      ).toEqual({partial: INTERMEDIATE_ERROR});
    });
  });

  describe('prototype-named call IDs and parallel tool calls', () => {
    it.each(['__proto__', 'constructor', 'toString'])(
      'handles prototype-named functionCallId %s through confirm, execute, and replay block',
      async (protoId) => {
        const {tool, executed} = makeTool();
        const plugin = confirmPlugin();
        const {runTurn, session, sessionService} = await setupRunner({
          tools: [tool],
          responses: [
            modelCall([
              {id: protoId, name: 'dangerousTool', args: {amount: 33}},
            ]),
            {content: {role: 'model', parts: [{text: 'Completed.'}]}},
            {content: {role: 'model', parts: [{text: 'No-op.'}]}},
            modelCall([
              {id: protoId, name: 'dangerousTool', args: {amount: 33}},
            ]),
          ],
          policyEngine: {
            evaluate: async () => ({outcome: PolicyOutcome.CONFIRM}),
          },
        });

        const turn1 = await runTurn(createUserContent('Call tool'));
        const [gate] = turn1.flatMap(getAskUserConfirmationFunctionCalls);
        await runTurn({role: 'user', parts: [confirmReply(gate?.id, true)]});
        expect(executed).toEqual([{amount: 33}]);

        await runTurn({role: 'user', parts: [confirmReply(gate?.id, true)]});
        expect(executed).toEqual([{amount: 33}]);

        const persistedSession = await sessionService.getSession({
          appName: session.appName,
          userId: session.userId,
          sessionId: session.id,
        });
        const settledReplayCtx = makeToolContext({
          events: persistedSession?.events ?? [],
          functionCallId: protoId,
          toolConfirmation: new ToolConfirmation({confirmed: true}),
        });
        expect(
          await plugin.beforeToolCallback({
            tool,
            toolArgs: {amount: 33},
            toolContext: settledReplayCtx.toolContext,
          }),
        ).toEqual({partial: INTERMEDIATE_ERROR});

        const turn4 = await runTurn(createUserContent('Replay same ID'));
        expect(turn4.flatMap(getAskUserConfirmationFunctionCalls)).toHaveLength(
          1,
        );
        expect(executed).toEqual([{amount: 33}]);
      },
    );

    it('handles mixed ALLOW/CONFIRM and multi-call CONFIRM approve/reject in parallel', async () => {
      const {tool: fastTool, executed: fastExecuted} = makeTool('fastTool');
      const {tool: gatedToolA, executed: gatedAExecuted} =
        makeTool('gatedToolA');
      const {tool: gatedToolB, executed: gatedBExecuted} =
        makeTool('gatedToolB');
      const {runTurn} = await setupRunner({
        tools: [fastTool, gatedToolA, gatedToolB],
        responses: [
          modelCall([
            {id: 'fc-fast', name: 'fastTool', args: {amount: 1}},
            {id: 'fc-gate-a', name: 'gatedToolA', args: {amount: 2}},
            {id: 'fc-gate-b', name: 'gatedToolB', args: {amount: 3}},
          ]),
        ],
        policyEngine: {
          evaluate: async ({tool}) =>
            tool.name === 'fastTool'
              ? {outcome: PolicyOutcome.ALLOW}
              : {outcome: PolicyOutcome.CONFIRM},
        },
      });

      const turn1 = await runTurn(createUserContent('Run parallel tools'));
      expect(fastExecuted).toEqual([{amount: 1}]);
      const confirmCalls = turn1.flatMap(getAskUserConfirmationFunctionCalls);
      const idFor = (targetId: string) =>
        confirmCalls.find((c) => {
          const orig = c.args?.['originalFunctionCall'];
          return (
            typeof orig === 'object' &&
            orig !== null &&
            'id' in orig &&
            orig.id === targetId
          );
        })?.id;

      const turn2 = await runTurn({
        role: 'user',
        parts: [
          confirmReply(idFor('fc-gate-a'), true),
          confirmReply(idFor('fc-gate-b'), false),
        ],
      });

      expect(gatedAExecuted).toEqual([{amount: 2}]);
      expect(gatedBExecuted).toEqual([]);
      const responses = turn2.flatMap(getFunctionResponses);
      expect(responses.find((r) => r.id === 'fc-gate-a')?.response).toEqual({
        ok: true,
        args: {amount: 2},
      });
      expect(responses.find((r) => r.id === 'fc-gate-b')?.response).toEqual({
        error: REJECTED_ERROR,
      });
    });
  });
});
