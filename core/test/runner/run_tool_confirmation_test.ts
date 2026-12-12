/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  App,
  BaseLlm,
  type BaseLlmConnection,
  createBaseAgentState,
  createResumabilityConfig,
  createSequentialAgentState,
  type Event,
  FunctionTool,
  getFunctionCalls,
  InMemoryRunner,
  LlmAgent,
  type LlmRequest,
  type LlmResponse,
  ParallelAgent,
  REQUEST_CONFIRMATION_FUNCTION_CALL_NAME,
  SequentialAgent,
} from '@google/adk';
import type {Content, Part} from '@google/genai';
import {describe, expect, it} from 'vitest';

const TEST_USER_ID = 'testUser';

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

async function runTurn(
  runner: InMemoryRunner,
  sessionId: string,
  newMessage: Content,
): Promise<Event[]> {
  const events: Event[] = [];
  for await (const event of runner.runAsync({
    userId: TEST_USER_ID,
    sessionId,
    newMessage,
  })) {
    events.push(event);
  }
  return events;
}

describe('Runner tool confirmation', () => {
  it.each([true, false])(
    'pauses for tool confirmation and resumes with confirmed=%s',
    async (toolCallConfirmed) => {
      const confirmationTool = new FunctionTool({
        name: 'requestConfirmationAction',
        description: 'Requests confirmation before returning its status.',
        execute: (_input, toolContext) => {
          if (!toolContext?.toolConfirmation) {
            toolContext?.requestConfirmation({
              hint: 'test hint for requestConfirmation',
            });
            return {error: 'test error for requestConfirmation'};
          }
          return {
            result: `confirmed=${toolContext.toolConfirmation.confirmed}`,
          };
        },
      });
      const model = new ScriptedLlm([
        {functionCall: {name: confirmationTool.name, args: {}}},
        'test llm response after final tool call',
      ]);
      const agent = new LlmAgent({
        name: 'rootAgent',
        model,
        tools: [confirmationTool],
      });

      await using runner = new InMemoryRunner({agent});
      const session = await runner.sessionService.createSession({
        appName: runner.appName,
        userId: TEST_USER_ID,
      });

      const firstTurnEvents = await runTurn(runner, session.id, {
        role: 'user',
        parts: [{text: 'test user query'}],
      });

      expect(model.callCount).toBe(1);
      expect(firstTurnEvents).toHaveLength(2);
      expect(firstTurnEvents[0]?.author).toBe(agent.name);
      expect(firstTurnEvents[0]?.content?.parts).toEqual([
        {
          functionCall: {
            id: expect.any(String),
            name: confirmationTool.name,
            args: {},
          },
        },
      ]);

      const confirmationCall = getFunctionCalls(firstTurnEvents[1])[0];
      expect(firstTurnEvents[1]?.author).toBe(agent.name);
      expect(confirmationCall?.name).toBe(
        REQUEST_CONFIRMATION_FUNCTION_CALL_NAME,
      );
      expect(confirmationCall?.args).toEqual({
        originalFunctionCall: {
          name: confirmationTool.name,
          id: firstTurnEvents[0]?.content?.parts?.[0]?.functionCall?.id,
          args: {},
        },
        toolConfirmation: expect.objectContaining({
          hint: 'test hint for requestConfirmation',
          confirmed: false,
        }),
      });

      const resumedEvents = await runTurn(runner, session.id, {
        role: 'user',
        parts: [
          {
            functionResponse: {
              id: confirmationCall?.id,
              name: REQUEST_CONFIRMATION_FUNCTION_CALL_NAME,
              response: {confirmed: toolCallConfirmed},
            },
          },
        ],
      });

      expect(model.callCount).toBe(2);
      expect(resumedEvents).toHaveLength(2);
      expect(resumedEvents[0]?.author).toBe(agent.name);
      expect(resumedEvents[0]?.content?.parts).toEqual([
        {
          functionResponse: {
            id: firstTurnEvents[0]?.content?.parts?.[0]?.functionCall?.id,
            name: confirmationTool.name,
            response: {result: `confirmed=${toolCallConfirmed}`},
          },
        },
      ]);
      expect(resumedEvents[1]?.author).toBe(agent.name);
      expect(resumedEvents[1]?.content?.parts).toEqual([
        {text: 'test llm response after final tool call'},
      ]);
    },
  );

  it.each([true, false])(
    'round-trips custom confirmation payloads with confirmed=%s',
    async (toolCallConfirmed) => {
      const confirmationTool = new FunctionTool({
        name: 'requestConfirmationWithPayload',
        description: 'Requests confirmation with a custom payload schema.',
        execute: (_input, toolContext) => {
          if (!toolContext?.toolConfirmation) {
            toolContext?.requestConfirmation({
              hint: 'test hint for requestConfirmation with custom payload schema',
              payload: {
                customPayload: {
                  intField: 0,
                  strField: '',
                  boolField: false,
                },
              },
            });
            return {error: 'test error for requestConfirmation'};
          }
          return {
            result: `confirmed=${toolContext.toolConfirmation.confirmed}`,
            customPayload: toolContext.toolConfirmation.payload,
          };
        },
      });
      const model = new ScriptedLlm([
        {functionCall: {name: confirmationTool.name, args: {}}},
        'test llm response after final tool call',
      ]);
      const agent = new LlmAgent({
        name: 'rootAgent',
        model,
        tools: [confirmationTool],
      });

      await using runner = new InMemoryRunner({agent});
      const session = await runner.sessionService.createSession({
        appName: runner.appName,
        userId: TEST_USER_ID,
      });

      const firstTurnEvents = await runTurn(runner, session.id, {
        role: 'user',
        parts: [{text: 'test user query'}],
      });

      expect(model.callCount).toBe(1);
      expect(firstTurnEvents).toHaveLength(2);
      const confirmationCall = getFunctionCalls(firstTurnEvents[1])[0];
      expect(confirmationCall?.args).toEqual({
        originalFunctionCall: {
          name: confirmationTool.name,
          id: firstTurnEvents[0]?.content?.parts?.[0]?.functionCall?.id,
          args: {},
        },
        toolConfirmation: expect.objectContaining({
          hint: 'test hint for requestConfirmation with custom payload schema',
          confirmed: false,
          payload: {
            customPayload: {
              intField: 0,
              strField: '',
              boolField: false,
            },
          },
        }),
      });

      const customPayload = {
        customPayload: {
          intField: 123,
          strField: 'testStr',
          boolField: true,
        },
      };
      const resumedEvents = await runTurn(runner, session.id, {
        role: 'user',
        parts: [
          {
            functionResponse: {
              id: confirmationCall?.id,
              name: REQUEST_CONFIRMATION_FUNCTION_CALL_NAME,
              response: {
                confirmed: toolCallConfirmed,
                payload: customPayload,
              },
            },
          },
        ],
      });

      expect(model.callCount).toBe(2);
      expect(resumedEvents).toHaveLength(2);
      expect(resumedEvents[0]?.content?.parts).toEqual([
        {
          functionResponse: {
            id: firstTurnEvents[0]?.content?.parts?.[0]?.functionCall?.id,
            name: confirmationTool.name,
            response: {
              result: `confirmed=${toolCallConfirmed}`,
              customPayload,
            },
          },
        },
      ]);
      expect(resumedEvents[1]?.content?.parts).toEqual([
        {text: 'test llm response after final tool call'},
      ]);
    },
  );

  it('pauses a resumable App immediately on requestConfirmation without an extra model call', async () => {
    const confirmationTool = new FunctionTool({
      name: 'requestConfirmationAction',
      description: 'Requests confirmation before returning its status.',
      execute: (_input, toolContext) => {
        if (!toolContext?.toolConfirmation) {
          toolContext?.requestConfirmation({
            hint: 'test hint for requestConfirmation',
          });
          return {error: 'test error for requestConfirmation'};
        }
        return {
          result: `confirmed=${toolContext.toolConfirmation.confirmed}`,
        };
      },
    });
    const model = new ScriptedLlm([
      {functionCall: {name: confirmationTool.name, args: {}}},
      'unused llm response after tool call',
    ]);
    const agent = new LlmAgent({
      name: 'rootAgent',
      model,
      tools: [confirmationTool],
    });
    const app = new App({
      name: 'resumableConfirmationApp',
      rootAgent: agent,
      resumabilityConfig: createResumabilityConfig({isResumable: true}),
    });

    await using runner = new InMemoryRunner({app});
    const session = await runner.sessionService.createSession({
      appName: runner.appName,
      userId: TEST_USER_ID,
    });

    const events = await runTurn(runner, session.id, {
      role: 'user',
      parts: [{text: 'test user query'}],
    });

    expect(model.callCount).toBe(1);
    expect(events).toHaveLength(2);
    expect(events[0]?.author).toBe(agent.name);
    expect(events[0]?.content?.parts).toEqual([
      {
        functionCall: {
          id: expect.any(String),
          name: confirmationTool.name,
          args: {},
        },
      },
    ]);
    expect(events[1]?.author).toBe(agent.name);
    expect(getFunctionCalls(events[1])[0]).toEqual({
      id: expect.any(String),
      name: REQUEST_CONFIRMATION_FUNCTION_CALL_NAME,
      args: {
        originalFunctionCall: {
          name: confirmationTool.name,
          id: events[0]?.content?.parts?.[0]?.functionCall?.id,
          args: {},
        },
        toolConfirmation: expect.objectContaining({
          hint: 'test hint for requestConfirmation',
          confirmed: false,
        }),
      },
    });
  });

  it('resumes a single-agent resumable App after requestConfirmation with the same invocationId and emits endOfAgent', async () => {
    const confirmationTool = new FunctionTool({
      name: 'requestConfirmationAction',
      description: 'Requests confirmation before returning its status.',
      execute: (_input, toolContext) => {
        if (!toolContext?.toolConfirmation) {
          toolContext?.requestConfirmation({
            hint: 'test hint for requestConfirmation',
          });
          return {error: 'test error for requestConfirmation'};
        }
        return {
          result: `confirmed=${toolContext.toolConfirmation.confirmed}`,
        };
      },
    });
    const model = new ScriptedLlm([
      {functionCall: {name: confirmationTool.name, args: {}}},
      'test llm response after tool call',
    ]);
    const agent = new LlmAgent({
      name: 'rootAgent',
      model,
      tools: [confirmationTool],
    });
    const app = new App({
      name: 'resumableSingleAgentApp',
      rootAgent: agent,
      resumabilityConfig: createResumabilityConfig({isResumable: true}),
    });

    await using runner = new InMemoryRunner({app});
    const session = await runner.sessionService.createSession({
      appName: runner.appName,
      userId: TEST_USER_ID,
    });

    const pausedEvents = await runTurn(runner, session.id, {
      role: 'user',
      parts: [{text: 'test user query'}],
    });

    expect(model.callCount).toBe(1);
    expect(pausedEvents).toHaveLength(2);
    const confirmationCall = getFunctionCalls(pausedEvents[1])[0];
    const invocationId = pausedEvents[1]?.invocationId;
    expect(typeof invocationId).toBe('string');

    const resumedEvents: Event[] = [];
    for await (const event of runner.runAsync({
      userId: TEST_USER_ID,
      sessionId: session.id,
      invocationId,
      newMessage: {
        role: 'user',
        parts: [
          {
            functionResponse: {
              id: confirmationCall?.id,
              name: REQUEST_CONFIRMATION_FUNCTION_CALL_NAME,
              response: {confirmed: true},
            },
          },
        ],
      },
    })) {
      resumedEvents.push(event);
    }

    expect(model.callCount).toBe(2);
    expect(resumedEvents).toHaveLength(3);
    for (const event of resumedEvents) {
      expect(event.invocationId).toBe(invocationId);
    }
    expect(resumedEvents[0]?.author).toBe(agent.name);
    expect(resumedEvents[0]?.content?.parts).toEqual([
      {
        functionResponse: {
          id: pausedEvents[0]?.content?.parts?.[0]?.functionCall?.id,
          name: confirmationTool.name,
          response: {result: 'confirmed=true'},
        },
      },
    ]);
    expect(resumedEvents[1]?.author).toBe(agent.name);
    expect(resumedEvents[1]?.content?.parts).toEqual([
      {text: 'test llm response after tool call'},
    ]);
    expect(resumedEvents[2]?.author).toBe(agent.name);
    expect(resumedEvents[2]?.actions.endOfAgent).toBe(true);
  });

  it('pauses and resumes a SequentialAgent inside a resumable App across tool confirmation', async () => {
    const confirmationTool = new FunctionTool({
      name: 'requestConfirmationAction',
      description: 'Requests confirmation before returning its status.',
      execute: (_input, toolContext) => {
        if (!toolContext?.toolConfirmation) {
          toolContext?.requestConfirmation({
            hint: 'test hint for requestConfirmation',
          });
          return {error: 'test error for requestConfirmation'};
        }
        return {
          result: `confirmed=${toolContext.toolConfirmation.confirmed}`,
        };
      },
    });
    const firstModel = new ScriptedLlm([
      {functionCall: {name: confirmationTool.name, args: {}}},
      'test llm response after tool call',
    ]);
    const secondModel = new ScriptedLlm([
      'test llm response from second agent',
    ]);
    const subAgent1 = new LlmAgent({
      name: 'agent1',
      model: firstModel,
      tools: [confirmationTool],
    });
    const subAgent2 = new LlmAgent({
      name: 'agent2',
      model: secondModel,
      tools: [],
    });
    const rootAgent = new SequentialAgent({
      name: 'rootAgent',
      subAgents: [subAgent1, subAgent2],
    });
    const app = new App({
      name: 'resumableSequentialApp',
      rootAgent,
      resumabilityConfig: createResumabilityConfig({isResumable: true}),
    });

    await using runner = new InMemoryRunner({app});
    const session = await runner.sessionService.createSession({
      appName: runner.appName,
      userId: TEST_USER_ID,
    });

    const pausedEvents = await runTurn(runner, session.id, {
      role: 'user',
      parts: [{text: 'test user query'}],
    });

    expect(firstModel.callCount).toBe(1);
    expect(secondModel.callCount).toBe(0);
    expect(pausedEvents).toHaveLength(3);
    expect(pausedEvents[0]?.author).toBe(rootAgent.name);
    expect(pausedEvents[0]?.actions.agentState).toEqual({
      ...createSequentialAgentState({currentSubAgent: subAgent1.name}),
    });
    expect(pausedEvents[1]?.author).toBe(subAgent1.name);
    expect(pausedEvents[2]?.author).toBe(subAgent1.name);

    const confirmationCall = getFunctionCalls(pausedEvents[2])[0];
    const invocationId = pausedEvents[2]?.invocationId;
    expect(typeof invocationId).toBe('string');

    const resumedEvents: Event[] = [];
    for await (const event of runner.runAsync({
      userId: TEST_USER_ID,
      sessionId: session.id,
      invocationId,
      newMessage: {
        role: 'user',
        parts: [
          {
            functionResponse: {
              id: confirmationCall?.id,
              name: REQUEST_CONFIRMATION_FUNCTION_CALL_NAME,
              response: {confirmed: true},
            },
          },
        ],
      },
    })) {
      resumedEvents.push(event);
    }

    expect(firstModel.callCount).toBe(2);
    expect(secondModel.callCount).toBe(1);
    expect(resumedEvents).toHaveLength(7);
    for (const event of resumedEvents) {
      expect(event.invocationId).toBe(invocationId);
    }
    expect(resumedEvents[0]?.author).toBe(subAgent1.name);
    expect(resumedEvents[0]?.content?.parts).toEqual([
      {
        functionResponse: {
          id: pausedEvents[1]?.content?.parts?.[0]?.functionCall?.id,
          name: confirmationTool.name,
          response: {result: 'confirmed=true'},
        },
      },
    ]);
    expect(resumedEvents[1]?.author).toBe(subAgent1.name);
    expect(resumedEvents[1]?.content?.parts).toEqual([
      {text: 'test llm response after tool call'},
    ]);
    expect(resumedEvents[2]?.author).toBe(subAgent1.name);
    expect(resumedEvents[2]?.actions.endOfAgent).toBe(true);
    expect(resumedEvents[3]?.author).toBe(rootAgent.name);
    expect(resumedEvents[3]?.actions.agentState).toEqual({
      ...createSequentialAgentState({currentSubAgent: subAgent2.name}),
    });
    expect(resumedEvents[4]?.author).toBe(subAgent2.name);
    expect(resumedEvents[4]?.content?.parts).toEqual([
      {text: 'test llm response from second agent'},
    ]);
    expect(resumedEvents[5]?.author).toBe(subAgent2.name);
    expect(resumedEvents[5]?.actions.endOfAgent).toBe(true);
    expect(resumedEvents[6]?.author).toBe(rootAgent.name);
    expect(resumedEvents[6]?.actions.endOfAgent).toBe(true);
  });

  it('preserves the original invocationId on a non-resumable tool confirmation resume via functionResponse inference', async () => {
    const confirmationTool = new FunctionTool({
      name: 'requestConfirmationAction',
      description: 'Requests confirmation before returning its status.',
      execute: (_input, toolContext) => {
        if (!toolContext?.toolConfirmation) {
          toolContext?.requestConfirmation({
            hint: 'test hint for requestConfirmation',
          });
          return {error: 'test error for requestConfirmation'};
        }
        return {
          result: `confirmed=${toolContext.toolConfirmation.confirmed}`,
        };
      },
    });
    const model = new ScriptedLlm([
      {functionCall: {name: confirmationTool.name, args: {}}},
      'test llm response after final tool call',
    ]);
    const agent = new LlmAgent({
      name: 'rootAgent',
      model,
      tools: [confirmationTool],
    });

    await using runner = new InMemoryRunner({agent});
    const session = await runner.sessionService.createSession({
      appName: runner.appName,
      userId: TEST_USER_ID,
    });

    const firstTurnEvents = await runTurn(runner, session.id, {
      role: 'user',
      parts: [{text: 'test user query'}],
    });
    const confirmationCall = getFunctionCalls(firstTurnEvents[1])[0];
    const originalInvocationId = firstTurnEvents[1]?.invocationId;
    expect(typeof originalInvocationId).toBe('string');

    const resumedEvents = await runTurn(runner, session.id, {
      role: 'user',
      parts: [
        {
          functionResponse: {
            id: confirmationCall?.id,
            name: REQUEST_CONFIRMATION_FUNCTION_CALL_NAME,
            response: {confirmed: true},
          },
        },
      ],
    });

    expect(resumedEvents).toHaveLength(2);
    for (const event of resumedEvents) {
      expect(event.invocationId).toBe(originalInvocationId);
    }
    expect(resumedEvents[1]?.content?.parts).toEqual([
      {text: 'test llm response after final tool call'},
    ]);
  });

  it('pauses and resumes a ParallelAgent inside a resumable App across branch-scoped tool confirmations', async () => {
    const confirmationTool = new FunctionTool({
      name: 'requestConfirmationAction',
      description: 'Requests confirmation before returning its status.',
      execute: (_input, toolContext) => {
        if (!toolContext?.toolConfirmation) {
          toolContext?.requestConfirmation({
            hint: 'test hint for requestConfirmation',
          });
          return {error: 'test error for requestConfirmation'};
        }
        return {
          result: `confirmed=${toolContext.toolConfirmation.confirmed}`,
        };
      },
    });
    const model1 = new ScriptedLlm([
      {functionCall: {name: confirmationTool.name, args: {}}},
      'test llm response after tool call',
    ]);
    const model2 = new ScriptedLlm([
      {functionCall: {name: confirmationTool.name, args: {}}},
      'test llm response after tool call',
    ]);
    const subAgent1 = new LlmAgent({
      name: 'agent1',
      model: model1,
      tools: [confirmationTool],
    });
    const subAgent2 = new LlmAgent({
      name: 'agent2',
      model: model2,
      tools: [confirmationTool],
    });
    const rootAgent = new ParallelAgent({
      name: 'rootAgent',
      subAgents: [subAgent1, subAgent2],
    });
    const app = new App({
      name: 'resumableParallelApp',
      rootAgent,
      resumabilityConfig: createResumabilityConfig({isResumable: true}),
    });

    await using runner = new InMemoryRunner({app});
    const session = await runner.sessionService.createSession({
      appName: runner.appName,
      userId: TEST_USER_ID,
    });

    const pausedEvents = await runTurn(runner, session.id, {
      role: 'user',
      parts: [{text: 'test user query'}],
    });

    expect(model1.callCount).toBe(1);
    expect(model2.callCount).toBe(1);

    const rootEvents = pausedEvents.filter((event) => !event.branch);
    const branch1Events = pausedEvents.filter(
      (event) => event.branch === `${rootAgent.name}.${subAgent1.name}`,
    );
    const branch2Events = pausedEvents.filter(
      (event) => event.branch === `${rootAgent.name}.${subAgent2.name}`,
    );

    expect(rootEvents).toHaveLength(1);
    expect(rootEvents[0]?.author).toBe(rootAgent.name);
    expect(rootEvents[0]?.actions.agentState).toEqual({
      ...createBaseAgentState(),
    });
    expect(rootEvents[0]?.actions.endOfAgent).toBeUndefined();

    expect(branch1Events).toHaveLength(2);
    expect(branch1Events[0]?.author).toBe(subAgent1.name);
    expect(branch1Events[0]?.content?.parts).toEqual([
      {
        functionCall: {
          id: expect.any(String),
          name: confirmationTool.name,
          args: {},
        },
      },
    ]);
    const confirmationCall1 = getFunctionCalls(branch1Events[1])[0];
    expect(branch1Events[1]?.author).toBe(subAgent1.name);
    expect(confirmationCall1).toEqual({
      id: expect.any(String),
      name: REQUEST_CONFIRMATION_FUNCTION_CALL_NAME,
      args: {
        originalFunctionCall: {
          name: confirmationTool.name,
          id: branch1Events[0]?.content?.parts?.[0]?.functionCall?.id,
          args: {},
        },
        toolConfirmation: expect.objectContaining({
          hint: 'test hint for requestConfirmation',
          confirmed: false,
        }),
      },
    });
    expect(branch1Events[1]?.actions.endOfAgent).toBeUndefined();

    expect(branch2Events).toHaveLength(2);
    expect(branch2Events[0]?.author).toBe(subAgent2.name);
    expect(branch2Events[0]?.content?.parts).toEqual([
      {
        functionCall: {
          id: expect.any(String),
          name: confirmationTool.name,
          args: {},
        },
      },
    ]);
    const confirmationCall2 = getFunctionCalls(branch2Events[1])[0];
    expect(branch2Events[1]?.author).toBe(subAgent2.name);
    expect(confirmationCall2).toEqual({
      id: expect.any(String),
      name: REQUEST_CONFIRMATION_FUNCTION_CALL_NAME,
      args: {
        originalFunctionCall: {
          name: confirmationTool.name,
          id: branch2Events[0]?.content?.parts?.[0]?.functionCall?.id,
          args: {},
        },
        toolConfirmation: expect.objectContaining({
          hint: 'test hint for requestConfirmation',
          confirmed: false,
        }),
      },
    });
    expect(branch2Events[1]?.actions.endOfAgent).toBeUndefined();

    const invocationId = branch1Events[1]?.invocationId;
    expect(typeof invocationId).toBe('string');
    expect(branch2Events[1]?.invocationId).toBe(invocationId);

    const resumedBranch1Events: Event[] = [];
    for await (const event of runner.runAsync({
      userId: TEST_USER_ID,
      sessionId: session.id,
      invocationId,
      newMessage: {
        role: 'user',
        parts: [
          {
            functionResponse: {
              id: confirmationCall1?.id,
              name: REQUEST_CONFIRMATION_FUNCTION_CALL_NAME,
              response: {confirmed: true},
            },
          },
        ],
      },
    })) {
      resumedBranch1Events.push(event);
    }

    expect(model1.callCount).toBe(2);
    expect(model2.callCount).toBe(1);
    for (const event of resumedBranch1Events) {
      expect(event.invocationId).toBe(invocationId);
    }

    expect(resumedBranch1Events.filter((event) => !event.branch)).toHaveLength(
      0,
    );
    expect(
      resumedBranch1Events.filter(
        (event) => event.branch === `${rootAgent.name}.${subAgent2.name}`,
      ),
    ).toHaveLength(0);

    const agent1Resumed = resumedBranch1Events.filter(
      (event) => event.branch === `${rootAgent.name}.${subAgent1.name}`,
    );
    expect(agent1Resumed).toHaveLength(3);
    expect(agent1Resumed[0]?.author).toBe(subAgent1.name);
    expect(agent1Resumed[0]?.content?.parts).toEqual([
      {
        functionResponse: {
          id: branch1Events[0]?.content?.parts?.[0]?.functionCall?.id,
          name: confirmationTool.name,
          response: {result: 'confirmed=true'},
        },
      },
    ]);
    expect(agent1Resumed[1]?.author).toBe(subAgent1.name);
    expect(agent1Resumed[1]?.content?.parts).toEqual([
      {text: 'test llm response after tool call'},
    ]);
    expect(agent1Resumed[2]?.author).toBe(subAgent1.name);
    expect(agent1Resumed[2]?.actions.endOfAgent).toBe(true);

    const resumedBranch2Events: Event[] = [];
    for await (const event of runner.runAsync({
      userId: TEST_USER_ID,
      sessionId: session.id,
      invocationId,
      newMessage: {
        role: 'user',
        parts: [
          {
            functionResponse: {
              id: confirmationCall2?.id,
              name: REQUEST_CONFIRMATION_FUNCTION_CALL_NAME,
              response: {confirmed: true},
            },
          },
        ],
      },
    })) {
      resumedBranch2Events.push(event);
    }

    expect(model1.callCount).toBe(2);
    expect(model2.callCount).toBe(2);
    for (const event of resumedBranch2Events) {
      expect(event.invocationId).toBe(invocationId);
    }

    expect(resumedBranch2Events).toHaveLength(4);
    expect(resumedBranch2Events[0]?.author).toBe(subAgent2.name);
    expect(resumedBranch2Events[0]?.content?.parts).toEqual([
      {
        functionResponse: {
          id: branch2Events[0]?.content?.parts?.[0]?.functionCall?.id,
          name: confirmationTool.name,
          response: {result: 'confirmed=true'},
        },
      },
    ]);
    expect(resumedBranch2Events[1]?.author).toBe(subAgent2.name);
    expect(resumedBranch2Events[1]?.content?.parts).toEqual([
      {text: 'test llm response after tool call'},
    ]);
    expect(resumedBranch2Events[2]?.author).toBe(subAgent2.name);
    expect(resumedBranch2Events[2]?.actions.endOfAgent).toBe(true);
    expect(resumedBranch2Events[3]?.author).toBe(rootAgent.name);
    expect(resumedBranch2Events[3]?.actions.endOfAgent).toBe(true);
  });
});
