/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  App,
  BaseLlm,
  type BaseLlmConnection,
  createResumabilityConfig,
  type Event,
  FunctionTool,
  InMemoryRunner,
  LlmAgent,
  type LlmRequest,
  type LlmResponse,
  REQUEST_CONFIRMATION_FUNCTION_CALL_NAME,
  type ToolContext,
} from '@google/adk';
import type {Content, Part} from '@google/genai';
import {describe, expect, it} from 'vitest';

class ScriptedLlm extends BaseLlm {
  callCount = 0;

  constructor(private readonly responses: readonly Part[]) {
    super({model: 'gemini-flash-latest'});
  }

  override async *generateContentAsync(
    _llmRequest: LlmRequest,
  ): AsyncGenerator<LlmResponse, void, void> {
    const part = this.responses[this.callCount];
    if (!part) {
      throw new Error(
        `ScriptedLlm exhausted after ${this.responses.length} responses.`,
      );
    }
    this.callCount += 1;
    yield {
      content: {
        role: 'model',
        parts: [part],
      },
    };
  }

  override async connect(): Promise<BaseLlmConnection> {
    throw new Error('Live connection is not used in tool confirmation tests.');
  }
}

async function collectTurnEvents(options: {
  runner: InMemoryRunner;
  userId: string;
  sessionId: string;
  newMessage: Content;
}): Promise<Event[]> {
  const events: Event[] = [];
  for await (const event of options.runner.runAsync({
    userId: options.userId,
    sessionId: options.sessionId,
    newMessage: options.newMessage,
  })) {
    events.push(event);
  }
  return events;
}

function createConfirmActionTool(): FunctionTool {
  return new FunctionTool({
    name: 'confirmAction',
    description: 'Requests confirmation before executing an action.',
    execute: (_args, toolContext?: ToolContext) => {
      if (!toolContext) {
        throw new Error('toolContext is required.');
      }
      if (!toolContext.toolConfirmation) {
        toolContext.requestConfirmation({
          hint: 'Confirm running the action',
        });
        return {error: 'Confirmation required before running the action'};
      }
      return {
        result: `confirmed=${toolContext.toolConfirmation.confirmed}`,
      };
    },
  });
}

function createCustomPayloadConfirmTool(): FunctionTool {
  return new FunctionTool({
    name: 'confirmWithPayload',
    description: 'Requests confirmation with a custom payload schema.',
    execute: (_args, toolContext?: ToolContext) => {
      if (!toolContext) {
        throw new Error('toolContext is required.');
      }
      if (!toolContext.toolConfirmation) {
        toolContext.requestConfirmation({
          hint: 'Confirm with custom payload',
          payload: {
            customPayload: {
              count: 0,
              label: '',
              enabled: false,
            },
          },
        });
        return {error: 'Confirmation required before running the action'};
      }
      return {
        result: `confirmed=${toolContext.toolConfirmation.confirmed}`,
        customPayload: toolContext.toolConfirmation.payload,
      };
    },
  });
}

describe('Runner tool confirmation flows', () => {
  it.each([true, false])(
    'pauses for tool confirmation and resumes with confirmed=%s',
    async (confirmed) => {
      const tool = createConfirmActionTool();
      const model = new ScriptedLlm([
        {functionCall: {name: tool.name, args: {}}},
        {text: 'Final model response after confirmation'},
      ]);
      const agent = new LlmAgent({
        name: 'rootAgent',
        model,
        tools: [tool],
      });
      const runner = new InMemoryRunner({agent});
      const session = await runner.sessionService.createSession({
        appName: runner.appName,
        userId: 'user-1',
      });

      const firstTurnEvents = await collectTurnEvents({
        runner,
        userId: session.userId,
        sessionId: session.id,
        newMessage: {role: 'user', parts: [{text: 'Run the action'}]},
      });

      expect(firstTurnEvents).toHaveLength(2);
      expect(firstTurnEvents[0]?.author).toBe('rootAgent');
      expect(firstTurnEvents[0]?.content?.parts?.[0]?.functionCall).toEqual({
        name: 'confirmAction',
        id: expect.any(String),
        args: {},
      });

      const confirmationCall =
        firstTurnEvents[1]?.content?.parts?.[0]?.functionCall;
      expect(firstTurnEvents[1]?.author).toBe('rootAgent');
      expect(confirmationCall).toEqual({
        name: REQUEST_CONFIRMATION_FUNCTION_CALL_NAME,
        id: expect.any(String),
        args: {
          originalFunctionCall: {
            name: 'confirmAction',
            id: expect.any(String),
            args: {},
          },
          toolConfirmation: expect.objectContaining({
            hint: 'Confirm running the action',
            confirmed: false,
          }),
        },
      });
      expect(model.callCount).toBe(1);

      const confirmationCallId = confirmationCall?.id;
      expect(confirmationCallId).toBeDefined();

      const secondTurnEvents = await collectTurnEvents({
        runner,
        userId: session.userId,
        sessionId: session.id,
        newMessage: {
          role: 'user',
          parts: [
            {
              functionResponse: {
                id: confirmationCallId,
                name: REQUEST_CONFIRMATION_FUNCTION_CALL_NAME,
                response: {confirmed},
              },
            },
          ],
        },
      });

      expect(secondTurnEvents).toHaveLength(2);
      expect(secondTurnEvents[0]?.author).toBe('rootAgent');
      expect(
        secondTurnEvents[0]?.content?.parts?.[0]?.functionResponse,
      ).toEqual({
        id: expect.any(String),
        name: 'confirmAction',
        response: {result: `confirmed=${confirmed}`},
      });
      expect(secondTurnEvents[1]?.author).toBe('rootAgent');
      expect(secondTurnEvents[1]?.content?.parts?.[0]?.text).toBe(
        'Final model response after confirmation',
      );
      expect(model.callCount).toBe(2);
    },
  );

  it.each([true, false])(
    'round-trips custom confirmation payloads with confirmed=%s',
    async (confirmed) => {
      const tool = createCustomPayloadConfirmTool();
      const model = new ScriptedLlm([
        {functionCall: {name: tool.name, args: {}}},
        {text: 'Final model response after custom payload confirmation'},
      ]);
      const agent = new LlmAgent({
        name: 'rootAgent',
        model,
        tools: [tool],
      });
      const runner = new InMemoryRunner({agent});
      const session = await runner.sessionService.createSession({
        appName: runner.appName,
        userId: 'user-1',
      });

      const firstTurnEvents = await collectTurnEvents({
        runner,
        userId: session.userId,
        sessionId: session.id,
        newMessage: {role: 'user', parts: [{text: 'Run with custom payload'}]},
      });

      expect(firstTurnEvents).toHaveLength(2);
      expect(firstTurnEvents[0]?.content?.parts?.[0]?.functionCall).toEqual({
        name: 'confirmWithPayload',
        id: expect.any(String),
        args: {},
      });

      const confirmationCall =
        firstTurnEvents[1]?.content?.parts?.[0]?.functionCall;
      expect(confirmationCall).toEqual({
        name: REQUEST_CONFIRMATION_FUNCTION_CALL_NAME,
        id: expect.any(String),
        args: {
          originalFunctionCall: {
            name: 'confirmWithPayload',
            id: expect.any(String),
            args: {},
          },
          toolConfirmation: expect.objectContaining({
            hint: 'Confirm with custom payload',
            confirmed: false,
            payload: {
              customPayload: {
                count: 0,
                label: '',
                enabled: false,
              },
            },
          }),
        },
      });

      const submittedPayload = {
        customPayload: {
          count: 123,
          label: 'approvedValue',
          enabled: true,
        },
      };
      const secondTurnEvents = await collectTurnEvents({
        runner,
        userId: session.userId,
        sessionId: session.id,
        newMessage: {
          role: 'user',
          parts: [
            {
              functionResponse: {
                id: confirmationCall?.id,
                name: REQUEST_CONFIRMATION_FUNCTION_CALL_NAME,
                response: {
                  confirmed,
                  payload: submittedPayload,
                },
              },
            },
          ],
        },
      });

      expect(secondTurnEvents).toHaveLength(2);
      expect(
        secondTurnEvents[0]?.content?.parts?.[0]?.functionResponse,
      ).toEqual({
        id: expect.any(String),
        name: 'confirmWithPayload',
        response: {
          result: `confirmed=${confirmed}`,
          customPayload: submittedPayload,
        },
      });
      expect(secondTurnEvents[1]?.content?.parts?.[0]?.text).toBe(
        'Final model response after custom payload confirmation',
      );
    },
  );

  it('pauses a resumable App on adk_request_confirmation with only the original and confirmation calls emitted', async () => {
    const tool = createConfirmActionTool();
    const model = new ScriptedLlm([
      {functionCall: {name: tool.name, args: {}}},
      {text: 'Unused follow-up response'},
    ]);
    const agent = new LlmAgent({
      name: 'rootAgent',
      model,
      tools: [tool],
    });
    const app = new App({
      name: 'resumableConfirmApp',
      rootAgent: agent,
      resumabilityConfig: createResumabilityConfig({isResumable: true}),
    });
    const runner = new InMemoryRunner({app});
    const session = await runner.sessionService.createSession({
      appName: runner.appName,
      userId: 'user-1',
    });

    const events = await collectTurnEvents({
      runner,
      userId: session.userId,
      sessionId: session.id,
      newMessage: {role: 'user', parts: [{text: 'Run resumable confirmation'}]},
    });

    expect(events).toHaveLength(2);
    expect(events[0]?.author).toBe('rootAgent');
    expect(events[0]?.content?.parts?.[0]?.functionCall).toEqual({
      name: 'confirmAction',
      id: expect.any(String),
      args: {},
    });
    expect(events[1]?.author).toBe('rootAgent');
    expect(events[1]?.content?.parts?.[0]?.functionCall).toEqual({
      name: REQUEST_CONFIRMATION_FUNCTION_CALL_NAME,
      id: expect.any(String),
      args: {
        originalFunctionCall: {
          name: 'confirmAction',
          id: expect.any(String),
          args: {},
        },
        toolConfirmation: expect.objectContaining({
          hint: 'Confirm running the action',
          confirmed: false,
        }),
      },
    });
    expect(model.callCount).toBe(1);
  });
});
