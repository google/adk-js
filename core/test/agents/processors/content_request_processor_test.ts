/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  appendInstructions,
  BaseAgent,
  BaseLlm,
  BaseLlmConnection,
  CompactedEvent,
  CONTENT_REQUEST_PROCESSOR,
  createEvent,
  createSession,
  Event,
  EventActions,
  Gemini,
  InvocationContext,
  LlmAgent,
  LlmRequest,
  LlmResponse,
  PluginManager,
  Session,
} from '@google/adk';
import type {Content} from '@google/genai';
import {describe, expect, it} from 'vitest';
import {addInstructionsToUserContent} from '../../../src/agents/processors/content_request_processor.js';
import {
  INSTRUCTION_BEGIN,
  INSTRUCTION_END,
  INSTRUCTIONS_LLM_REQUEST_PROCESSOR,
} from '../../../src/agents/processors/instructions_llm_request_processor.js';

function createMockEvent(id: string, timestamp: number, text: string): Event {
  return {
    id,
    invocationId: 'test-invoc',
    author: 'user',
    actions: {} as EventActions,
    timestamp,
    content: {
      role: 'user',
      parts: [{text}],
    },
  };
}

function createCompactedEvent(
  id: string,
  timestamp: number,
  startTime: number,
  endTime: number,
  compactedContent: string,
): CompactedEvent {
  return {
    id,
    invocationId: 'test-invoc',
    author: 'system',
    actions: {} as EventActions,
    timestamp,
    isCompacted: true,
    startTime,
    endTime,
    compactedContent,
  };
}

function createMockInvocationContext(events: Event[]): InvocationContext {
  const session = {
    id: 'test-session',
    events,
    appName: 'test-app',
    userId: 'test-user',
  } as unknown as Session;

  const agent = new LlmAgent({
    name: 'test_agent',
    model: 'gemini-2.5-flash',
  });

  return new InvocationContext({
    invocationId: 'test-invocation',
    agent: agent as BaseAgent,
    session,
    pluginManager: new PluginManager([]),
  });
}

describe('ContentRequestProcessor', () => {
  it('should format CompactedEvent first and elide covered events', async () => {
    const rawEvents: Event[] = [
      createMockEvent('1', 1000, 'Original message 1'),
      createMockEvent('2', 2000, 'Original message 2'),
      createMockEvent('3', 3000, 'Original message 3'), // This should be covered
      createCompactedEvent('c1', 3500, 1000, 3000, 'Summary of messages 1-3'),
      createMockEvent('4', 4000, 'New message 4'),
    ];

    const invocationContext = createMockInvocationContext(rawEvents);
    const llmRequest: LlmRequest = {
      contents: [],
      toolsDict: {},
      liveConnectConfig: {},
    };

    for await (const _ of CONTENT_REQUEST_PROCESSOR.runAsync(
      invocationContext,
      llmRequest,
    )) {
      // intentionally empty
    }

    expect(llmRequest.contents.length).toBe(2);

    // First element in context should be the CompactedEvent, formatted as user context
    const compactedContext = llmRequest.contents[0];
    expect(compactedContext.role).toBe('user');
    expect(compactedContext.parts?.[0]?.text).toContain(
      'Summary of messages 1-3',
    );

    // Second element should be message 4 (event 1-3 are elided)
    const newContext = llmRequest.contents[1];
    expect(newContext.role).toBe('user');
    expect(newContext.parts?.[0]?.text).toBe('New message 4');
  });

  it('should reorder events placing the compacted event first', async () => {
    // A scenario where events 4 and 5 happened before the compact event was written to the session,
    // but the compact event only summarized up to event 3.
    const rawEvents: Event[] = [
      createMockEvent('1', 1000, 'Original message 1'),
      createMockEvent('2', 2000, 'Original message 2'),
      createMockEvent('3', 3000, 'Original message 3'), // This should be covered
      createMockEvent('4', 4000, 'New message 4'),
      createMockEvent('5', 5000, 'New message 5'),
      createCompactedEvent('c1', 6000, 1000, 3000, 'Summary of messages 1-3'),
    ];

    const invocationContext = createMockInvocationContext(rawEvents);
    const llmRequest: LlmRequest = {
      contents: [],
      toolsDict: {},
      liveConnectConfig: {},
    };

    for await (const _ of CONTENT_REQUEST_PROCESSOR.runAsync(
      invocationContext,
      llmRequest,
    )) {
      // intentionally empty
    }

    expect(llmRequest.contents.length).toBe(3);

    // First element in context should be the CompactedEvent, formatted as user context, despite being last in rawEvents
    const compactedContext = llmRequest.contents[0];
    expect(compactedContext.role).toBe('user');
    expect(compactedContext.parts?.[0]?.text).toContain(
      'Summary of messages 1-3',
    );

    // Messages 4 and 5 follow
    expect(llmRequest.contents[1].parts?.[0]?.text).toContain('New message 4');
    expect(llmRequest.contents[2].parts?.[0]?.text).toContain('New message 5');
  });

  it('should only ever produce one compacted event', async () => {
    const rawEvents: Event[] = [
      createMockEvent('1', 1000, 'Original message 1'),
      createMockEvent('2', 2000, 'Original message 2'),
      createCompactedEvent('c1', 3000, 1000, 2000, 'Summary 1-2'),
      createMockEvent('3', 4000, 'Original message 3'),
      createCompactedEvent('c2', 5000, 1000, 4000, 'Summary 1-3'),
      createMockEvent('4', 6000, 'New message 4'),
    ];

    const invocationContext = createMockInvocationContext(rawEvents);
    const llmRequest: LlmRequest = {
      contents: [],
      toolsDict: {},
      liveConnectConfig: {},
    };

    for await (const _ of CONTENT_REQUEST_PROCESSOR.runAsync(
      invocationContext,
      llmRequest,
    )) {
      // intentionally empty
    }

    expect(llmRequest.contents.length).toBe(2);

    // First is the latest compacted event
    expect(llmRequest.contents[0].parts?.[0]?.text).toContain('Summary 1-3');
    // Followed by message 4
    expect(llmRequest.contents[1].parts?.[0]?.text).toContain('New message 4');
  });

  it('should strip adk-* function call IDs for non-Claude models', async () => {
    const events: Event[] = [
      createEvent({
        author: 'user',
        content: {role: 'user', parts: [{text: 'Weather in Paris?'}]},
      }),
      createEvent({
        author: 'test_agent',
        content: {
          role: 'model',
          parts: [
            {
              functionCall: {
                name: 'get_weather',
                id: 'adk-call-1',
                args: {city: 'Paris'},
              },
            },
          ],
        },
      }),
      createEvent({
        author: 'user',
        content: {
          role: 'user',
          parts: [
            {
              functionResponse: {
                name: 'get_weather',
                id: 'adk-call-1',
                response: {result: 'Sunny'},
              },
            },
          ],
        },
      }),
    ];

    const agent = new LlmAgent({
      name: 'test_agent',
      model: 'gemini-flash-latest',
    });
    const session: Session = {
      id: 'test-session',
      events,
      appName: 'test-app',
      userId: 'test-user',
      state: {},
      lastUpdateTime: 0,
    };
    const invocationContext = new InvocationContext({
      invocationId: 'test-invocation',
      agent,
      session,
      pluginManager: new PluginManager([]),
    });
    const llmRequest: LlmRequest = {
      contents: [],
      toolsDict: {},
      liveConnectConfig: {},
    };

    for await (const _ of CONTENT_REQUEST_PROCESSOR.runAsync(
      invocationContext,
      llmRequest,
    )) {
      // consume generator
    }

    expect(llmRequest.contents).toHaveLength(3);
    expect(
      llmRequest.contents[1]?.parts?.[0]?.functionCall?.id,
    ).toBeUndefined();
    expect(
      llmRequest.contents[2]?.parts?.[0]?.functionResponse?.id,
    ).toBeUndefined();
  });

  it.each(['default', 'none'] as const)(
    'preserves Anthropic function call IDs (%s)',
    async (includeContents) => {
      const events: Event[] = [
        createEvent({
          author: 'user',
          content: {
            role: 'user',
            parts: [{text: 'Weather and time in Paris?'}],
          },
        }),
        createEvent({
          author: 'test_agent',
          content: {
            role: 'model',
            parts: [
              {
                functionCall: {
                  name: 'get_weather',
                  id: 'adk-call-1',
                  args: {city: 'Paris'},
                },
              },
              {
                functionCall: {
                  name: 'get_time',
                  id: 'toolu_server_1',
                  args: {city: 'Paris'},
                },
              },
            ],
          },
        }),
        createEvent({
          author: 'test_agent',
          content: {
            role: 'user',
            parts: [
              {
                functionResponse: {
                  name: 'get_weather',
                  id: 'adk-call-1',
                  response: {result: 'Sunny'},
                },
              },
              {
                functionResponse: {
                  name: 'get_time',
                  id: 'toolu_server_1',
                  response: {result: '14:00'},
                },
              },
            ],
          },
        }),
      ];

      const agent = new LlmAgent({
        name: 'test_agent',
        model: 'claude-sonnet-4-6@default',
        includeContents,
      });
      const session: Session = {
        id: 'test-session',
        events,
        appName: 'test-app',
        userId: 'test-user',
        state: {},
        lastUpdateTime: 0,
      };
      const invocationContext = new InvocationContext({
        invocationId: 'test-invocation',
        agent,
        session,
        pluginManager: new PluginManager([]),
      });
      const llmRequest: LlmRequest = {
        contents: [],
        toolsDict: {},
        liveConnectConfig: {},
      };

      for await (const _ of CONTENT_REQUEST_PROCESSOR.runAsync(
        invocationContext,
        llmRequest,
      )) {
        // consume generator
      }

      expect(llmRequest.contents).toHaveLength(3);
      expect(llmRequest.contents[1]?.parts?.[0]?.functionCall?.id).toBe(
        'adk-call-1',
      );
      expect(llmRequest.contents[1]?.parts?.[1]?.functionCall?.id).toBe(
        'toolu_server_1',
      );
      expect(llmRequest.contents[2]?.parts?.[0]?.functionResponse?.id).toBe(
        'adk-call-1',
      );
      expect(llmRequest.contents[2]?.parts?.[1]?.functionResponse?.id).toBe(
        'toolu_server_1',
      );
    },
  );

  it('should preserve adk-* function call IDs when agent or ancestor uses a Claude BaseLlm instance', async () => {
    const claudeSymbol = Symbol.for('google.adk.claudeModel');
    class FakeClaudeLlm extends BaseLlm {
      readonly [claudeSymbol] = true;

      constructor() {
        super({model: 'custom-vertex-endpoint'});
      }

      override async *generateContentAsync(): AsyncGenerator<
        LlmResponse,
        void
      > {}

      override async connect(): Promise<BaseLlmConnection> {
        throw new Error('not supported');
      }
    }

    const events: Event[] = [
      createEvent({
        author: 'user',
        content: {role: 'user', parts: [{text: 'Weather in Paris?'}]},
      }),
      createEvent({
        author: 'child_agent',
        content: {
          role: 'model',
          parts: [
            {
              functionCall: {
                name: 'get_weather',
                id: 'adk-call-2',
                args: {city: 'Paris'},
              },
            },
          ],
        },
      }),
      createEvent({
        author: 'user',
        content: {
          role: 'user',
          parts: [
            {
              functionResponse: {
                name: 'get_weather',
                id: 'adk-call-2',
                response: {result: 'Sunny'},
              },
            },
          ],
        },
      }),
    ];

    const childAgent = new LlmAgent({
      name: 'child_agent',
    });
    new LlmAgent({
      name: 'parent_agent',
      model: new FakeClaudeLlm(),
      subAgents: [childAgent],
    });

    const session: Session = {
      id: 'test-session',
      events,
      appName: 'test-app',
      userId: 'test-user',
      state: {},
      lastUpdateTime: 0,
    };
    const invocationContext = new InvocationContext({
      invocationId: 'test-invocation',
      agent: childAgent,
      session,
      pluginManager: new PluginManager([]),
    });
    const llmRequest: LlmRequest = {
      contents: [],
      toolsDict: {},
      liveConnectConfig: {},
    };

    for await (const _ of CONTENT_REQUEST_PROCESSOR.runAsync(
      invocationContext,
      llmRequest,
    )) {
      // consume generator
    }

    expect(llmRequest.contents).toHaveLength(3);
    expect(llmRequest.contents[1]?.parts?.[0]?.functionCall?.id).toBe(
      'adk-call-2',
    );
    expect(llmRequest.contents[2]?.parts?.[0]?.functionResponse?.id).toBe(
      'adk-call-2',
    );
  });

  const anthropicSymbol = Symbol.for('google.adk.anthropicLlm');
  class FakeAnthropicLlm extends BaseLlm {
    readonly [anthropicSymbol] = true;

    constructor(model = 'custom-anthropic-alias') {
      super({model});
    }

    override async *generateContentAsync(): AsyncGenerator<LlmResponse, void> {}

    override async connect(): Promise<BaseLlmConnection> {
      throw new Error('not supported');
    }
  }

  function createFunctionCallEvents(
    callId = 'adk-call-1',
    agentName = 'test_agent',
  ): Event[] {
    return [
      createEvent({
        author: 'user',
        content: {role: 'user', parts: [{text: 'Weather in Paris?'}]},
      }),
      createEvent({
        author: agentName,
        content: {
          role: 'model',
          parts: [
            {
              functionCall: {
                name: 'get_weather',
                id: callId,
                args: {city: 'Paris'},
              },
            },
          ],
        },
      }),
      createEvent({
        author: 'user',
        content: {
          role: 'user',
          parts: [
            {
              functionResponse: {
                name: 'get_weather',
                id: callId,
                response: {result: 'Sunny'},
              },
            },
          ],
        },
      }),
    ];
  }

  async function runProcessorWithRequest(
    agent: LlmAgent,
    llmRequest: LlmRequest,
    events?: Event[],
  ): Promise<LlmRequest> {
    const sessionEvents =
      events ?? createFunctionCallEvents('adk-call-1', agent.name);
    const session: Session = {
      id: 'test-session',
      events: sessionEvents,
      appName: 'test-app',
      userId: 'test-user',
      state: {},
      lastUpdateTime: 0,
    };
    const invocationContext = new InvocationContext({
      invocationId: 'test-invocation',
      agent,
      session,
      pluginManager: new PluginManager([]),
    });
    for await (const _ of CONTENT_REQUEST_PROCESSOR.runAsync(
      invocationContext,
      llmRequest,
    )) {
      // consume generator
    }
    return llmRequest;
  }

  it('should preserve function call IDs for Vertex AI Claude publisher resource paths', async () => {
    const agentShortPath = new LlmAgent({
      name: 'test_agent',
      model: 'publishers/anthropic/models/claude-3-7-sonnet',
    });
    const req1: LlmRequest = {
      contents: [],
      toolsDict: {},
      liveConnectConfig: {},
    };
    await runProcessorWithRequest(agentShortPath, req1);
    expect(req1.contents).toHaveLength(3);
    expect(req1.contents[1]?.parts?.[0]?.functionCall?.id).toBe('adk-call-1');
    expect(req1.contents[2]?.parts?.[0]?.functionResponse?.id).toBe(
      'adk-call-1',
    );

    const agentFullPath = new LlmAgent({
      name: 'test_agent',
      model:
        'projects/test-proj/locations/us-east5/publishers/anthropic/models/claude-sonnet-4-6@default',
    });
    const req2: LlmRequest = {
      contents: [],
      toolsDict: {},
      liveConnectConfig: {},
    };
    await runProcessorWithRequest(agentFullPath, req2);
    expect(req2.contents).toHaveLength(3);
    expect(req2.contents[1]?.parts?.[0]?.functionCall?.id).toBe('adk-call-1');
    expect(req2.contents[2]?.parts?.[0]?.functionResponse?.id).toBe(
      'adk-call-1',
    );

    const agentEmpty = new LlmAgent({name: 'test_agent'});
    const req3: LlmRequest = {
      model: 'publishers/anthropic/models/claude-3-7-sonnet',
      contents: [],
      toolsDict: {},
      liveConnectConfig: {},
    };
    await runProcessorWithRequest(agentEmpty, req3);
    expect(req3.contents).toHaveLength(3);
    expect(req3.contents[1]?.parts?.[0]?.functionCall?.id).toBe('adk-call-1');
    expect(req3.contents[2]?.parts?.[0]?.functionResponse?.id).toBe(
      'adk-call-1',
    );
  });

  it('should strip function call IDs when model name contains claude- only mid-segment', async () => {
    const agent = new LlmAgent({
      name: 'test_agent',
      model: 'custom-claude-wrapper',
    });
    const req: LlmRequest = {
      contents: [],
      toolsDict: {},
      liveConnectConfig: {},
    };
    await runProcessorWithRequest(agent, req);
    expect(req.contents).toHaveLength(3);
    expect(req.contents[1]?.parts?.[0]?.functionCall?.id).toBeUndefined();
    expect(req.contents[2]?.parts?.[0]?.functionResponse?.id).toBeUndefined();
  });

  it('should preserve function call IDs when agent uses an AnthropicLlm instance with custom model name', async () => {
    const agent = new LlmAgent({
      name: 'test_agent',
      model: new FakeAnthropicLlm('custom-anthropic-alias'),
    });
    const reqUnset: LlmRequest = {
      contents: [],
      toolsDict: {},
      liveConnectConfig: {},
    };
    await runProcessorWithRequest(agent, reqUnset);
    expect(reqUnset.contents).toHaveLength(3);
    expect(reqUnset.contents[1]?.parts?.[0]?.functionCall?.id).toBe(
      'adk-call-1',
    );
    expect(reqUnset.contents[2]?.parts?.[0]?.functionResponse?.id).toBe(
      'adk-call-1',
    );

    const reqPrepopulated: LlmRequest = {
      model: 'custom-anthropic-alias',
      contents: [],
      toolsDict: {},
      liveConnectConfig: {},
    };
    await runProcessorWithRequest(agent, reqPrepopulated);
    expect(reqPrepopulated.contents).toHaveLength(3);
    expect(reqPrepopulated.contents[1]?.parts?.[0]?.functionCall?.id).toBe(
      'adk-call-1',
    );
    expect(reqPrepopulated.contents[2]?.parts?.[0]?.functionResponse?.id).toBe(
      'adk-call-1',
    );
  });

  it('should preserve function call IDs when ancestor uses an AnthropicLlm instance', async () => {
    const childAgent = new LlmAgent({
      name: 'child_agent',
    });
    new LlmAgent({
      name: 'parent_agent',
      model: new FakeAnthropicLlm('custom-anthropic-alias'),
      subAgents: [childAgent],
    });
    const req: LlmRequest = {
      contents: [],
      toolsDict: {},
      liveConnectConfig: {},
    };
    await runProcessorWithRequest(childAgent, req);
    expect(req.contents).toHaveLength(3);
    expect(req.contents[1]?.parts?.[0]?.functionCall?.id).toBe('adk-call-1');
    expect(req.contents[2]?.parts?.[0]?.functionResponse?.id).toBe(
      'adk-call-1',
    );
  });

  it('should preserve function call IDs for Gemini with useInteractionsApi: true', async () => {
    const agent = new LlmAgent({
      name: 'test_agent',
      model: new Gemini({
        model: 'gemini-2.5-flash',
        apiKey: 'dummy',
        useInteractionsApi: true,
      }),
    });

    const reqUnset: LlmRequest = {
      contents: [],
      toolsDict: {},
      liveConnectConfig: {},
    };
    await runProcessorWithRequest(agent, reqUnset);
    expect(reqUnset.contents).toHaveLength(3);
    expect(reqUnset.contents[1]?.parts?.[0]?.functionCall?.id).toBe(
      'adk-call-1',
    );
    expect(reqUnset.contents[2]?.parts?.[0]?.functionResponse?.id).toBe(
      'adk-call-1',
    );

    const reqPrepopulated: LlmRequest = {
      model: 'gemini-2.5-flash',
      contents: [],
      toolsDict: {},
      liveConnectConfig: {},
    };
    await runProcessorWithRequest(agent, reqPrepopulated);
    expect(reqPrepopulated.contents).toHaveLength(3);
    expect(reqPrepopulated.contents[1]?.parts?.[0]?.functionCall?.id).toBe(
      'adk-call-1',
    );
    expect(reqPrepopulated.contents[2]?.parts?.[0]?.functionResponse?.id).toBe(
      'adk-call-1',
    );

    const childAgent = new LlmAgent({
      name: 'child_agent',
    });
    new LlmAgent({
      name: 'parent_agent',
      model: new Gemini({
        model: 'gemini-2.5-flash',
        apiKey: 'dummy',
        useInteractionsApi: true,
      }),
      subAgents: [childAgent],
    });
    const reqChild: LlmRequest = {
      contents: [],
      toolsDict: {},
      liveConnectConfig: {},
    };
    await runProcessorWithRequest(childAgent, reqChild);
    expect(reqChild.contents).toHaveLength(3);
    expect(reqChild.contents[1]?.parts?.[0]?.functionCall?.id).toBe(
      'adk-call-1',
    );
    expect(reqChild.contents[2]?.parts?.[0]?.functionResponse?.id).toBe(
      'adk-call-1',
    );
  });

  it('should strip function call IDs for Gemini with useInteractionsApi: false', async () => {
    const agent = new LlmAgent({
      name: 'test_agent',
      model: new Gemini({
        model: 'gemini-2.5-flash',
        apiKey: 'dummy',
        useInteractionsApi: false,
      }),
    });
    const req: LlmRequest = {
      contents: [],
      toolsDict: {},
      liveConnectConfig: {},
    };
    await runProcessorWithRequest(agent, req);
    expect(req.contents).toHaveLength(3);
    expect(req.contents[1]?.parts?.[0]?.functionCall?.id).toBeUndefined();
    expect(req.contents[2]?.parts?.[0]?.functionResponse?.id).toBeUndefined();
  });

  it('should strip function call IDs when llmRequest.model overrides Claude model to a non-Claude model', async () => {
    const agent = new LlmAgent({
      name: 'test_agent',
      model: 'claude-sonnet-4-6@default',
    });
    const req: LlmRequest = {
      model: 'gemini-2.5-flash',
      contents: [],
      toolsDict: {},
      liveConnectConfig: {},
    };
    await runProcessorWithRequest(agent, req);
    expect(req.contents).toHaveLength(3);
    expect(req.contents[1]?.parts?.[0]?.functionCall?.id).toBeUndefined();
    expect(req.contents[2]?.parts?.[0]?.functionResponse?.id).toBeUndefined();

    const childAgent = new LlmAgent({
      name: 'child_agent',
    });
    new LlmAgent({
      name: 'parent_agent',
      model: 'claude-sonnet-4-6@default',
      subAgents: [childAgent],
    });
    const reqChild: LlmRequest = {
      model: 'gemini-2.5-flash',
      contents: [],
      toolsDict: {},
      liveConnectConfig: {},
    };
    await runProcessorWithRequest(childAgent, reqChild);
    expect(reqChild.contents).toHaveLength(3);
    expect(reqChild.contents[1]?.parts?.[0]?.functionCall?.id).toBeUndefined();
    expect(
      reqChild.contents[2]?.parts?.[0]?.functionResponse?.id,
    ).toBeUndefined();
  });

  it('leaves llmRequest.contents untouched when the agent is not an LlmAgent', async () => {
    class CustomAgent extends BaseAgent {
      protected override async *runAsyncImpl(): AsyncGenerator<
        Event,
        void,
        void
      > {}
      protected override async *runLiveImpl(): AsyncGenerator<
        Event,
        void,
        void
      > {}
    }
    const agent = new CustomAgent({name: 'customAgent'});
    const session: Session = {
      id: 'test-session',
      events: [createMockEvent('1', 1000, 'Hello')],
      appName: 'test-app',
      userId: 'test-user',
      state: {},
      lastUpdateTime: 0,
    };
    const invocationContext = new InvocationContext({
      invocationId: 'test-invocation',
      agent,
      session,
      pluginManager: new PluginManager([]),
    });
    const llmRequest: LlmRequest = {
      contents: [],
      toolsDict: {},
      liveConnectConfig: {},
    };

    for await (const _ of CONTENT_REQUEST_PROCESSOR.runAsync(
      invocationContext,
      llmRequest,
    )) {
      // consume generator
    }

    expect(llmRequest.contents).toEqual([]);
  });

  describe('instruction content preservation and static prefix positioning', () => {
    function extractFencedBody(text: string): string {
      const start = text.lastIndexOf(INSTRUCTION_BEGIN);
      const end = text.lastIndexOf(INSTRUCTION_END);
      expect(start).toBeGreaterThan(-1);
      expect(end).toBeGreaterThan(start);
      return text.slice(start + INSTRUCTION_BEGIN.length, end).trim();
    }

    it.each(['default', 'none'] as const)(
      'preserves pre-populated instruction contents when includeContents is %s',
      async (includeContents) => {
        const agent = new LlmAgent({
          name: 'preserveAgent',
          model: 'gemini-flash-latest',
          includeContents,
          staticInstruction: 'Static policy',
          instruction: 'Dynamic instruction',
        });
        const session = createSession({
          id: 'sess-preserve',
          appName: 'test-app',
          userId: 'user-1',
          events: [
            createEvent({
              invocationId: 'inv-1',
              author: 'user',
              content: {role: 'user', parts: [{text: 'First turn'}]},
            }),
            createEvent({
              invocationId: 'inv-1',
              author: 'preserveAgent',
              content: {role: 'model', parts: [{text: 'First reply'}]},
            }),
            createEvent({
              invocationId: 'inv-2',
              author: 'user',
              content: {role: 'user', parts: [{text: 'Current turn'}]},
            }),
          ],
        });
        const ctx = new InvocationContext({
          invocationId: 'inv-2',
          agent,
          session,
          pluginManager: new PluginManager([]),
        });
        const llmRequest: LlmRequest = {
          model: 'gemini-flash-latest',
          contents: [],
          toolsDict: {},
          liveConnectConfig: {},
        };

        for await (const _ of INSTRUCTIONS_LLM_REQUEST_PROCESSOR.runAsync(
          ctx,
          llmRequest,
        )) {
          // consume generator
        }
        for await (const _ of CONTENT_REQUEST_PROCESSOR.runAsync(
          ctx,
          llmRequest,
        )) {
          // consume generator
        }

        if (includeContents === 'default') {
          expect(llmRequest.contents).toHaveLength(4);
          expect(llmRequest.contents[0]?.parts?.[0]?.text).toBe('First turn');
          expect(llmRequest.contents[1]?.parts?.[0]?.text).toBe('First reply');
          expect(
            extractFencedBody(llmRequest.contents[2]?.parts?.[0]?.text ?? ''),
          ).toBe('Dynamic instruction');
          expect(llmRequest.contents[3]?.parts?.[0]?.text).toBe('Current turn');
        } else {
          expect(llmRequest.contents).toHaveLength(2);
          expect(
            extractFencedBody(llmRequest.contents[0]?.parts?.[0]?.text ?? ''),
          ).toBe('Dynamic instruction');
          expect(llmRequest.contents[1]?.parts?.[0]?.text).toBe('Current turn');
        }
      },
    );

    it('inserts dynamic instructions before the trailing continuous batch of user contents', () => {
      const llmRequest: LlmRequest = {
        contents: [
          {role: 'user', parts: [{text: 'Turn 1 user'}]},
          {role: 'model', parts: [{text: 'Turn 1 model'}]},
          {role: 'user', parts: [{text: 'Turn 2 user part A'}]},
          {role: 'user', parts: [{text: 'Turn 2 user part B'}]},
        ],
        toolsDict: {},
        liveConnectConfig: {},
      };
      const dynamicInstruction: Content = {
        role: 'user',
        parts: [{text: 'Dynamic instruction'}],
      };

      addInstructionsToUserContent(llmRequest, [dynamicInstruction]);

      expect(llmRequest.contents.map((c) => c.parts?.[0]?.text)).toEqual([
        'Turn 1 user',
        'Turn 1 model',
        'Dynamic instruction',
        'Turn 2 user part A',
        'Turn 2 user part B',
      ]);
    });

    it('creates user content when no session contents exist', async () => {
      const agent = new LlmAgent({
        name: 'emptyHistoryAgent',
        model: 'gemini-flash-latest',
        staticInstruction: 'Static instruction',
        instruction: 'Dynamic instruction',
      });
      const ctx = new InvocationContext({
        invocationId: 'inv-empty',
        agent,
        session: createSession({
          id: 'sess-empty',
          appName: 'test-app',
          userId: 'user-1',
        }),
        pluginManager: new PluginManager([]),
      });
      const llmRequest: LlmRequest = {
        contents: [],
        toolsDict: {},
        liveConnectConfig: {},
      };

      for await (const _ of INSTRUCTIONS_LLM_REQUEST_PROCESSOR.runAsync(
        ctx,
        llmRequest,
      )) {
        // consume generator
      }
      for await (const _ of CONTENT_REQUEST_PROCESSOR.runAsync(
        ctx,
        llmRequest,
      )) {
        // consume generator
      }

      expect(llmRequest.contents).toHaveLength(1);
      expect(llmRequest.contents[0]?.role).toBe('user');
      expect(
        extractFencedBody(llmRequest.contents[0]?.parts?.[0]?.text ?? ''),
      ).toBe('Dynamic instruction');
    });

    it('leaves contents unchanged when instructionContents is empty', () => {
      const original: Content = {role: 'user', parts: [{text: 'Hello world'}]};
      const llmRequest: LlmRequest = {
        contents: [original],
        toolsDict: {},
        liveConnectConfig: {},
      };

      addInstructionsToUserContent(llmRequest, []);

      expect(llmRequest.contents).toEqual([original]);
    });

    it('inserts instruction content after a functionResponse without splitting functionCall pairs', () => {
      const llmRequest: LlmRequest = {
        contents: [
          {
            role: 'model',
            parts: [
              {
                functionCall: {
                  name: 'echoTool',
                  args: {echo: 'value'},
                },
              },
            ],
          },
          {
            role: 'user',
            parts: [
              {
                functionResponse: {
                  name: 'echoTool',
                  response: {result: 'value'},
                },
              },
            ],
          },
        ],
        toolsDict: {},
        liveConnectConfig: {},
      };

      addInstructionsToUserContent(llmRequest, [
        {role: 'user', parts: [{text: 'Dynamic instruction'}]},
      ]);

      expect(llmRequest.contents).toHaveLength(3);
      expect(llmRequest.contents[0]?.parts?.[0]?.functionCall).toBeDefined();
      expect(
        llmRequest.contents[1]?.parts?.[0]?.functionResponse,
      ).toBeDefined();
      expect(llmRequest.contents[2]?.parts?.[0]?.text).toBe(
        'Dynamic instruction',
      );
    });

    it('places non-text staticInstruction content at index 0 ahead of multi-turn history', async () => {
      const fileUri = 'gs://test-bucket/reference.pdf';
      const agent = new LlmAgent({
        name: 'prefixAgent',
        model: 'gemini-flash-latest',
        instruction: 'Dynamic instruction',
        staticInstruction: {
          parts: [
            {
              fileData: {
                fileUri,
                mimeType: 'application/pdf',
              },
            },
          ],
        },
      });
      const ctx = new InvocationContext({
        invocationId: 'inv-3',
        agent,
        session: createSession({
          id: 'sess-prefix',
          appName: 'test-app',
          userId: 'user-1',
          events: [
            createEvent({
              invocationId: 'inv-1',
              author: 'user',
              content: {role: 'user', parts: [{text: 'First message'}]},
            }),
            createEvent({
              invocationId: 'inv-2',
              author: 'prefixAgent',
              content: {role: 'model', parts: [{text: 'First response'}]},
            }),
            createEvent({
              invocationId: 'inv-3',
              author: 'user',
              content: {role: 'user', parts: [{text: 'Second message'}]},
            }),
          ],
        }),
        pluginManager: new PluginManager([]),
      });
      const llmRequest: LlmRequest = {
        contents: [],
        toolsDict: {},
        liveConnectConfig: {},
      };

      for await (const _ of INSTRUCTIONS_LLM_REQUEST_PROCESSOR.runAsync(
        ctx,
        llmRequest,
      )) {
        // consume generator
      }
      for await (const _ of CONTENT_REQUEST_PROCESSOR.runAsync(
        ctx,
        llmRequest,
      )) {
        // consume generator
      }

      expect(llmRequest.contents).toHaveLength(5);
      expect(llmRequest.contents[0]?.parts?.[0]?.text).toBe(
        'Referenced file data: file_data_0',
      );
      expect(llmRequest.contents[0]?.parts?.[1]?.fileData?.fileUri).toBe(
        fileUri,
      );
      expect(
        extractFencedBody(llmRequest.contents[1]?.parts?.[0]?.text ?? ''),
      ).toBe('Dynamic instruction');
      expect(llmRequest.contents[2]?.parts?.[0]?.text).toBe('First message');
      expect(llmRequest.contents[3]?.parts?.[0]?.text).toBe('First response');
      expect(llmRequest.contents[4]?.parts?.[0]?.text).toBe('Second message');
    });

    it('keeps the static prefix intact and inserts subsequent tool instructions after the prefix and before the active turn', async () => {
      const fileUri = 'gs://test-bucket/reference.pdf';
      const agent = new LlmAgent({
        name: 'clampedPrefixAgent',
        model: 'gemini-flash-latest',
        instruction: 'Dynamic instruction',
        staticInstruction: {
          parts: [
            {
              fileData: {
                fileUri,
                mimeType: 'application/pdf',
              },
            },
          ],
        },
      });

      // Empty-history case: subsequent insert must be clamped after the 2-item static prefix.
      const emptyCtx = new InvocationContext({
        invocationId: 'inv-empty',
        agent,
        session: createSession({
          id: 'sess-empty',
          appName: 'test-app',
          userId: 'user-1',
        }),
        pluginManager: new PluginManager([]),
      });
      const emptyRequest: LlmRequest = {
        contents: [],
        toolsDict: {},
        liveConnectConfig: {},
      };
      for await (const _ of INSTRUCTIONS_LLM_REQUEST_PROCESSOR.runAsync(
        emptyCtx,
        emptyRequest,
      )) {
        // consume generator
      }
      for await (const _ of CONTENT_REQUEST_PROCESSOR.runAsync(
        emptyCtx,
        emptyRequest,
      )) {
        // consume generator
      }
      addInstructionsToUserContent(emptyRequest, [
        {role: 'user', parts: [{text: 'Relevant memory: user likes pizza'}]},
      ]);
      expect(emptyRequest.contents).toHaveLength(3);
      expect(emptyRequest.contents[0]?.parts?.[0]?.text).toBe(
        'Referenced file data: file_data_0',
      );
      expect(
        extractFencedBody(emptyRequest.contents[1]?.parts?.[0]?.text ?? ''),
      ).toBe('Dynamic instruction');
      expect(emptyRequest.contents[2]?.parts?.[0]?.text).toBe(
        'Relevant memory: user likes pizza',
      );

      // Multi-turn case: subsequent insert must sit before the active user turn, not ahead of Turn 1.
      const multiTurnCtx = new InvocationContext({
        invocationId: 'inv-3',
        agent,
        session: createSession({
          id: 'sess-multi',
          appName: 'test-app',
          userId: 'user-1',
          events: [
            createEvent({
              invocationId: 'inv-1',
              author: 'user',
              content: {role: 'user', parts: [{text: 'First message'}]},
            }),
            createEvent({
              invocationId: 'inv-2',
              author: 'clampedPrefixAgent',
              content: {role: 'model', parts: [{text: 'First response'}]},
            }),
            createEvent({
              invocationId: 'inv-3',
              author: 'user',
              content: {role: 'user', parts: [{text: 'Second message'}]},
            }),
          ],
        }),
        pluginManager: new PluginManager([]),
      });
      const multiTurnRequest: LlmRequest = {
        contents: [],
        toolsDict: {},
        liveConnectConfig: {},
      };
      for await (const _ of INSTRUCTIONS_LLM_REQUEST_PROCESSOR.runAsync(
        multiTurnCtx,
        multiTurnRequest,
      )) {
        // consume generator
      }
      for await (const _ of CONTENT_REQUEST_PROCESSOR.runAsync(
        multiTurnCtx,
        multiTurnRequest,
      )) {
        // consume generator
      }
      addInstructionsToUserContent(multiTurnRequest, [
        {role: 'user', parts: [{text: 'Relevant memory: user likes pizza'}]},
      ]);
      expect(multiTurnRequest.contents).toHaveLength(6);
      expect(multiTurnRequest.contents[0]?.parts?.[0]?.text).toBe(
        'Referenced file data: file_data_0',
      );
      expect(
        extractFencedBody(multiTurnRequest.contents[1]?.parts?.[0]?.text ?? ''),
      ).toBe('Dynamic instruction');
      expect(multiTurnRequest.contents[2]?.parts?.[0]?.text).toBe(
        'First message',
      );
      expect(multiTurnRequest.contents[3]?.parts?.[0]?.text).toBe(
        'First response',
      );
      expect(multiTurnRequest.contents[4]?.parts?.[0]?.text).toBe(
        'Relevant memory: user likes pizza',
      );
      expect(multiTurnRequest.contents[5]?.parts?.[0]?.text).toBe(
        'Second message',
      );
    });

    it('treats a deserialized user part with null functionResponse as ordinary user content', () => {
      const deserializedUserContent: Content = JSON.parse(
        '{"role":"user","parts":[{"text":"Hello","functionResponse":null}]}',
      );
      const llmRequest: LlmRequest = {
        contents: [
          {role: 'model', parts: [{text: 'Prior reply'}]},
          deserializedUserContent,
        ],
        toolsDict: {},
        liveConnectConfig: {},
      };

      addInstructionsToUserContent(llmRequest, [
        {role: 'user', parts: [{text: 'Dynamic instruction'}]},
      ]);

      expect(llmRequest.contents.map((c) => c.parts?.[0]?.text)).toEqual([
        'Prior reply',
        'Dynamic instruction',
        'Hello',
      ]);
    });

    it('pins non-text contents added directly via appendInstructions at index 0 ahead of history', async () => {
      const fileUri = 'gs://test-bucket/custom-processor.pdf';
      const agent = new LlmAgent({
        name: 'customPrefixAgent',
        model: 'gemini-flash-latest',
      });
      const ctx = new InvocationContext({
        invocationId: 'inv-2',
        agent,
        session: createSession({
          id: 'sess-custom-prefix',
          appName: 'test-app',
          userId: 'user-1',
          events: [
            createEvent({
              invocationId: 'inv-1',
              author: 'user',
              content: {role: 'user', parts: [{text: 'First message'}]},
            }),
            createEvent({
              invocationId: 'inv-1',
              author: 'customPrefixAgent',
              content: {role: 'model', parts: [{text: 'First response'}]},
            }),
            createEvent({
              invocationId: 'inv-2',
              author: 'user',
              content: {role: 'user', parts: [{text: 'Second message'}]},
            }),
          ],
        }),
        pluginManager: new PluginManager([]),
      });
      const llmRequest: LlmRequest = {
        contents: [],
        toolsDict: {},
        liveConnectConfig: {},
      };

      appendInstructions(llmRequest, {
        parts: [{fileData: {fileUri, mimeType: 'application/pdf'}}],
      });
      for await (const _ of CONTENT_REQUEST_PROCESSOR.runAsync(
        ctx,
        llmRequest,
      )) {
        // consume generator
      }

      expect(llmRequest.contents).toHaveLength(4);
      expect(llmRequest.contents[0]?.parts?.[0]?.text).toBe(
        'Referenced file data: file_data_0',
      );
      expect(llmRequest.contents[0]?.parts?.[1]?.fileData?.fileUri).toBe(
        fileUri,
      );
      expect(llmRequest.contents[1]?.parts?.[0]?.text).toBe('First message');
      expect(llmRequest.contents[2]?.parts?.[0]?.text).toBe('First response');
      expect(llmRequest.contents[3]?.parts?.[0]?.text).toBe('Second message');
    });
  });
});
