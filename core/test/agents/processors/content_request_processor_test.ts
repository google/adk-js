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
  createEventActions,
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
import {filterRewoundEvents} from '../../../src/agents/processors/content_processor_utils.js';
import {addInstructionsToUserContent} from '../../../src/agents/processors/content_request_processor.js';
import {INSTRUCTIONS_LLM_REQUEST_PROCESSOR} from '../../../src/agents/processors/instructions_llm_request_processor.js';
import {isTransientUserContent} from '../../../src/models/llm_request.js';
import {
  INSTRUCTION_BEGIN,
  INSTRUCTION_END,
} from '../../../src/utils/fencing_utils.js';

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
    function createEmptyRequest(): LlmRequest {
      return {
        model: 'gemini-flash-latest',
        contents: [],
        toolsDict: {},
        liveConnectConfig: {},
      };
    }

    async function runInstructionsAndContents(
      agent: LlmAgent,
      events: Event[],
      llmRequest: LlmRequest,
    ): Promise<void> {
      const invocationContext = new InvocationContext({
        invocationId: 'inv-content-positioning',
        agent,
        session: createSession({
          id: 'sess-content-positioning',
          appName: 'content-app',
          userId: 'user-1',
          events,
        }),
        pluginManager: new PluginManager([]),
      });

      for await (const _ of INSTRUCTIONS_LLM_REQUEST_PROCESSOR.runAsync(
        invocationContext,
        llmRequest,
      )) {
        // intentionally empty
      }
      for await (const _ of CONTENT_REQUEST_PROCESSOR.runAsync(
        invocationContext,
        llmRequest,
      )) {
        // intentionally empty
      }
    }

    function expectFencedInstruction(
      text: string | undefined,
      expected: string,
    ): void {
      expect(text).toBeDefined();
      expect(text).toContain(INSTRUCTION_BEGIN);
      expect(text).toContain(INSTRUCTION_END);
      expect(text).toContain(expected);
    }

    it.each(['default', 'none'] as const)(
      'preserves pre-populated instruction contents when includeContents is %s',
      async (includeContents) => {
        const agent = new LlmAgent({
          name: 'preserveAgent',
          model: 'gemini-flash-latest',
          includeContents,
          staticInstruction: 'Static baseline',
          instruction: 'Dynamic guidance',
        });
        const events = [
          createEvent({
            invocationId: 'inv-1',
            author: 'user',
            content: {role: 'user', parts: [{text: 'Earlier question'}]},
          }),
          createEvent({
            invocationId: 'inv-1',
            author: 'preserveAgent',
            content: {role: 'model', parts: [{text: 'Earlier answer'}]},
          }),
          createEvent({
            invocationId: 'inv-2',
            author: 'user',
            content: {role: 'user', parts: [{text: 'Current question'}]},
          }),
        ];
        const request = createEmptyRequest();

        await runInstructionsAndContents(agent, events, request);

        if (includeContents === 'default') {
          expect(request.contents).toHaveLength(4);
          expect(request.contents[0]?.parts?.[0]?.text).toBe(
            'Earlier question',
          );
          expect(request.contents[1]?.parts?.[0]?.text).toBe('Earlier answer');
          expectFencedInstruction(
            request.contents[2]?.parts?.[0]?.text,
            'Dynamic guidance',
          );
          expect(request.contents[3]?.parts?.[0]?.text).toBe(
            'Current question',
          );
        } else {
          expect(request.contents).toHaveLength(2);
          expectFencedInstruction(
            request.contents[0]?.parts?.[0]?.text,
            'Dynamic guidance',
          );
          expect(request.contents[1]?.parts?.[0]?.text).toBe(
            'Current question',
          );
        }
      },
    );

    it('inserts dynamic instructions before a trailing continuous batch of user contents', () => {
      const request = createEmptyRequest();
      request.contents = [
        {role: 'user', parts: [{text: 'Turn 1'}]},
        {role: 'model', parts: [{text: 'Reply 1'}]},
        {role: 'user', parts: [{text: 'Turn 2a'}]},
        {role: 'user', parts: [{text: 'Turn 2b'}]},
      ];
      const dynamicInstruction: Content = {
        role: 'user',
        parts: [{text: 'Dynamic instruction'}],
      };

      addInstructionsToUserContent(request, [dynamicInstruction]);

      expect(request.contents.map((c) => c.parts?.[0]?.text)).toEqual([
        'Turn 1',
        'Reply 1',
        'Dynamic instruction',
        'Turn 2a',
        'Turn 2b',
      ]);
    });

    it('creates user content from dynamic instructions when session history is empty', async () => {
      const agent = new LlmAgent({
        name: 'emptyHistoryAgent',
        model: 'gemini-flash-latest',
        staticInstruction: 'Static instruction',
        instruction: 'Dynamic instruction',
      });
      const request = createEmptyRequest();

      await runInstructionsAndContents(agent, [], request);

      expect(request.contents).toHaveLength(1);
      expect(request.contents[0]?.role).toBe('user');
      expectFencedInstruction(
        request.contents[0]?.parts?.[0]?.text,
        'Dynamic instruction',
      );
    });

    it('leaves llmRequest.contents unchanged when instructionContents is empty', () => {
      const request = createEmptyRequest();
      request.contents = [{role: 'user', parts: [{text: 'Hello world'}]}];

      addInstructionsToUserContent(request, []);

      expect(request.contents).toEqual([
        {role: 'user', parts: [{text: 'Hello world'}]},
      ]);
    });

    it('inserts instructions after a functionResponse without splitting functionCall and functionResponse pairs', () => {
      const request = createEmptyRequest();
      request.contents = [
        {role: 'user', parts: [{text: 'Look up status'}]},
        {
          role: 'model',
          parts: [{functionCall: {name: 'checkStatus', args: {}}}],
        },
        {
          role: 'user',
          parts: [
            {
              functionResponse: {
                name: 'checkStatus',
                response: {status: 'ok'},
              },
            },
          ],
        },
      ];
      const dynamicInstruction: Content = {
        role: 'user',
        parts: [{text: 'Dynamic instruction'}],
      };

      addInstructionsToUserContent(request, [dynamicInstruction]);

      expect(request.contents).toHaveLength(4);
      expect(request.contents[1]?.parts?.[0]?.functionCall?.name).toBe(
        'checkStatus',
      );
      expect(request.contents[2]?.parts?.[0]?.functionResponse?.name).toBe(
        'checkStatus',
      );
      expect(request.contents[3]).toEqual(dynamicInstruction);
    });

    it('treats deserialized null functionResponse fields as ordinary user content', () => {
      const request = createEmptyRequest();
      const deserializedUserTurn: Content = JSON.parse(
        '{"role":"user","parts":[{"text":"Follow-up question","functionResponse":null}]}',
      );
      request.contents = [
        {role: 'model', parts: [{text: 'Previous answer'}]},
        deserializedUserTurn,
      ];
      const dynamicInstruction: Content = {
        role: 'user',
        parts: [{text: 'Dynamic instruction'}],
      };

      addInstructionsToUserContent(request, [dynamicInstruction]);

      expect(request.contents).toHaveLength(3);
      expect(request.contents[0]?.parts?.[0]?.text).toBe('Previous answer');
      expect(request.contents[1]).toEqual(dynamicInstruction);
      expect(request.contents[2]?.parts?.[0]?.text).toBe('Follow-up question');
    });

    it('places non-text staticInstruction content at index 0 ahead of multi-turn history', async () => {
      const fileUri = 'gs://test-bucket/reference.pdf';
      const agent = new LlmAgent({
        name: 'prefixAgent',
        model: 'gemini-flash-latest',
        instruction: 'Dynamic instruction',
        staticInstruction: {
          role: 'user',
          parts: [{fileData: {fileUri, mimeType: 'application/pdf'}}],
        },
      });
      const events = [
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
      ];
      const request = createEmptyRequest();

      await runInstructionsAndContents(agent, events, request);

      expect(request.contents).toHaveLength(5);
      expect(request.contents[0]?.parts?.[0]?.text).toBe(
        'Referenced file data: file_data_0',
      );
      expect(request.contents[0]?.parts?.[1]?.fileData?.fileUri).toBe(fileUri);
      expectFencedInstruction(
        request.contents[1]?.parts?.[0]?.text,
        'Dynamic instruction',
      );
      expect(request.contents[2]?.parts?.[0]?.text).toBe('First message');
      expect(request.contents[3]?.parts?.[0]?.text).toBe('First response');
      expect(request.contents[4]?.parts?.[0]?.text).toBe('Second message');
    });

    it('keeps the static prefix at index 0 and clamps subsequent tool-instruction inserts after it when history is empty', async () => {
      const fileUri = 'gs://test-bucket/reference.pdf';
      const agent = new LlmAgent({
        name: 'clampedEmptyHistoryAgent',
        model: 'gemini-flash-latest',
        instruction: 'Dynamic instruction',
        staticInstruction: {
          role: 'user',
          parts: [{fileData: {fileUri, mimeType: 'application/pdf'}}],
        },
      });
      const request = createEmptyRequest();

      await runInstructionsAndContents(agent, [], request);

      const toolInstruction: Content = {
        role: 'user',
        parts: [{text: 'Relevant memory: user prefers dark mode'}],
      };
      addInstructionsToUserContent(request, [toolInstruction]);

      expect(request.contents).toHaveLength(3);
      expect(request.contents[0]?.parts?.[0]?.text).toBe(
        'Referenced file data: file_data_0',
      );
      expect(request.contents[0]?.parts?.[1]?.fileData?.fileUri).toBe(fileUri);
      expectFencedInstruction(
        request.contents[1]?.parts?.[0]?.text,
        'Dynamic instruction',
      );
      expect(request.contents[2]).toEqual(toolInstruction);
    });

    it('keeps the static prefix intact and inserts subsequent tool instructions before the current user turn in multi-turn history', async () => {
      const fileUri = 'gs://test-bucket/reference.pdf';
      const agent = new LlmAgent({
        name: 'clampedMultiTurnAgent',
        model: 'gemini-flash-latest',
        instruction: 'Dynamic instruction',
        staticInstruction: {
          role: 'user',
          parts: [{fileData: {fileUri, mimeType: 'application/pdf'}}],
        },
      });
      const events = [
        createEvent({
          invocationId: 'inv-1',
          author: 'user',
          content: {role: 'user', parts: [{text: 'First message'}]},
        }),
        createEvent({
          invocationId: 'inv-2',
          author: 'clampedMultiTurnAgent',
          content: {role: 'model', parts: [{text: 'First response'}]},
        }),
        createEvent({
          invocationId: 'inv-3',
          author: 'user',
          content: {role: 'user', parts: [{text: 'Second message'}]},
        }),
      ];
      const request = createEmptyRequest();

      await runInstructionsAndContents(agent, events, request);

      const toolInstruction: Content = {
        role: 'user',
        parts: [{text: 'Relevant memory: user prefers dark mode'}],
      };
      addInstructionsToUserContent(request, [toolInstruction]);

      expect(request.contents).toHaveLength(6);
      expect(request.contents[0]?.parts?.[0]?.text).toBe(
        'Referenced file data: file_data_0',
      );
      expectFencedInstruction(
        request.contents[1]?.parts?.[0]?.text,
        'Dynamic instruction',
      );
      expect(request.contents[2]?.parts?.[0]?.text).toBe('First message');
      expect(request.contents[3]?.parts?.[0]?.text).toBe('First response');
      expect(request.contents[4]).toEqual(toolInstruction);
      expect(request.contents[5]?.parts?.[0]?.text).toBe('Second message');
    });

    it('pins non-text contents added directly via appendInstructions at index 0 ahead of history', async () => {
      const request = createEmptyRequest();
      appendInstructions(request, {
        role: 'user',
        parts: [
          {
            fileData: {
              fileUri: 'gs://test-bucket/direct.pdf',
              mimeType: 'application/pdf',
            },
          },
        ],
      });

      const agent = new LlmAgent({
        name: 'directAppendAgent',
        model: 'gemini-flash-latest',
      });
      const invocationContext = new InvocationContext({
        invocationId: 'inv-direct',
        agent,
        session: createSession({
          id: 'sess-direct',
          appName: 'direct-app',
          userId: 'user-1',
          events: [
            createEvent({
              invocationId: 'inv-1',
              author: 'user',
              content: {role: 'user', parts: [{text: 'Turn 1'}]},
            }),
            createEvent({
              invocationId: 'inv-2',
              author: 'directAppendAgent',
              content: {role: 'model', parts: [{text: 'Reply 1'}]},
            }),
            createEvent({
              invocationId: 'inv-3',
              author: 'user',
              content: {role: 'user', parts: [{text: 'Turn 2'}]},
            }),
          ],
        }),
        pluginManager: new PluginManager([]),
      });

      for await (const _ of CONTENT_REQUEST_PROCESSOR.runAsync(
        invocationContext,
        request,
      )) {
        // intentionally empty
      }

      expect(request.contents).toHaveLength(4);
      expect(request.contents[0]?.parts?.[0]?.text).toBe(
        'Referenced file data: file_data_0',
      );
      expect(request.contents[0]?.parts?.[1]?.fileData?.fileUri).toBe(
        'gs://test-bucket/direct.pdf',
      );
      expect(request.contents[1]?.parts?.[0]?.text).toBe('Turn 1');
      expect(request.contents[2]?.parts?.[0]?.text).toBe('Reply 1');
      expect(request.contents[3]?.parts?.[0]?.text).toBe('Turn 2');
    });

    it('leaves leading static-prefix contents non-transient while marking dynamic instructions transient', () => {
      const request = createEmptyRequest();
      const staticContents = appendInstructions(request, {
        role: 'user',
        parts: [{inlineData: {data: 'ZGF0YQ==', mimeType: 'image/png'}}],
      });
      request.contents = [{role: 'user', parts: [{text: 'Current turn'}]}];
      const dynamicContent: Content = {
        role: 'user',
        parts: [{text: 'Dynamic instruction'}],
      };

      addInstructionsToUserContent(request, staticContents);
      addInstructionsToUserContent(request, [dynamicContent]);

      expect(isTransientUserContent(request, staticContents[0])).toBe(false);
      expect(isTransientUserContent(request, dynamicContent)).toBe(true);
    });
  });

  it('renders actions.compaction events as native model content while preserving uncompacted history outside the range', async () => {
    const events: Event[] = [
      createMockEvent('early', 100, 'Early uncompacted message'),
      createMockEvent('covered1', 200, 'Covered message 1'),
      createMockEvent('covered2', 300, 'Covered message 2'),
      createEvent({
        id: 'c-range',
        invocationId: 'inv-compact',
        author: 'user',
        timestamp: 350,
        actions: createEventActions({
          compaction: {
            startTimestamp: 200,
            endTimestamp: 300,
            compactedContent: {
              role: 'model',
              parts: [{text: 'Range summary 200-300'}],
            },
          },
        }),
      }),
      createMockEvent('trailing', 400, 'Trailing message'),
    ];

    const invocationContext = createMockInvocationContext(events);
    const llmRequest: LlmRequest = {
      contents: [],
      toolsDict: {},
      liveConnectConfig: {},
    };

    for await (const _ of CONTENT_REQUEST_PROCESSOR.runAsync(
      invocationContext,
      llmRequest,
    )) {
      // Drain generator.
    }

    expect(llmRequest.contents).toEqual([
      {role: 'user', parts: [{text: 'Early uncompacted message'}]},
      {role: 'model', parts: [{text: 'Range summary 200-300'}]},
      {role: 'user', parts: [{text: 'Trailing message'}]},
    ]);
  });

  describe('rewind event filtering', () => {
    async function runContentProcessor(
      events: Event[],
      includeContents: 'default' | 'none' = 'default',
    ): Promise<Content[]> {
      const agent = new LlmAgent({
        name: 'rewindAgent',
        model: 'gemini-flash-latest',
        includeContents,
      });
      const invocationContext = new InvocationContext({
        invocationId: 'inv-current',
        agent,
        session: createSession({
          id: 'sess-rewind',
          appName: 'test-app',
          userId: 'test-user',
          events,
        }),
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
        // intentionally empty
      }
      return llmRequest.contents;
    }

    it('drops events from the target invocation through the rewind marker', async () => {
      const contents = await runContentProcessor([
        createEvent({
          invocationId: 'inv-1',
          author: 'user',
          content: {role: 'user', parts: [{text: 'First message'}]},
        }),
        createEvent({
          invocationId: 'inv-1',
          author: 'rewindAgent',
          content: {role: 'model', parts: [{text: 'First response'}]},
        }),
        createEvent({
          invocationId: 'inv-2',
          author: 'user',
          content: {role: 'user', parts: [{text: 'Second message'}]},
        }),
        createEvent({
          invocationId: 'inv-2',
          author: 'rewindAgent',
          content: {role: 'model', parts: [{text: 'Second response'}]},
        }),
        createEvent({
          invocationId: 'inv-rewind',
          author: 'rewindAgent',
          actions: createEventActions({rewindBeforeInvocationId: 'inv-2'}),
        }),
        createEvent({
          invocationId: 'inv-3',
          author: 'user',
          content: {role: 'user', parts: [{text: 'Third message'}]},
        }),
      ]);

      expect(contents).toEqual([
        {role: 'user', parts: [{text: 'First message'}]},
        {role: 'model', parts: [{text: 'First response'}]},
        {role: 'user', parts: [{text: 'Third message'}]},
      ]);
    });

    it('handles nested and disjoint multiple rewinds', async () => {
      const contents = await runContentProcessor([
        createEvent({
          invocationId: 'inv-1',
          author: 'user',
          content: {role: 'user', parts: [{text: 'Keep 1'}]},
        }),
        createEvent({
          invocationId: 'inv-2',
          author: 'user',
          content: {role: 'user', parts: [{text: 'Drop 2'}]},
        }),
        createEvent({
          invocationId: 'inv-2-rewind',
          author: 'user',
          actions: createEventActions({rewindBeforeInvocationId: 'inv-2'}),
        }),
        createEvent({
          invocationId: 'inv-3',
          author: 'user',
          content: {role: 'user', parts: [{text: 'Drop 3 by outer'}]},
        }),
        createEvent({
          invocationId: 'inv-4',
          author: 'user',
          content: {role: 'user', parts: [{text: 'Drop 4 by inner'}]},
        }),
        createEvent({
          invocationId: 'inv-4-rewind',
          author: 'user',
          actions: createEventActions({rewindBeforeInvocationId: 'inv-4'}),
        }),
        createEvent({
          invocationId: 'inv-3-rewind',
          author: 'user',
          actions: createEventActions({rewindBeforeInvocationId: 'inv-3'}),
        }),
        createEvent({
          invocationId: 'inv-5',
          author: 'user',
          content: {role: 'user', parts: [{text: 'Keep 5'}]},
        }),
      ]);

      expect(contents).toEqual([
        {role: 'user', parts: [{text: 'Keep 1'}]},
        {role: 'user', parts: [{text: 'Keep 5'}]},
      ]);
    });

    it('drops only the rewind marker when target invocation is unknown or appears later', async () => {
      const events = [
        createEvent({
          invocationId: 'inv-1',
          author: 'user',
          content: {role: 'user', parts: [{text: 'Message 1'}]},
        }),
        createEvent({
          invocationId: 'inv-rewind-unknown',
          author: 'user',
          content: {
            role: 'user',
            parts: [{text: 'Rewind marker for missing invocation'}],
          },
          actions: createEventActions({
            rewindBeforeInvocationId: 'inv-missing',
          }),
        }),
        createEvent({
          invocationId: 'inv-rewind-future',
          author: 'user',
          content: {
            role: 'user',
            parts: [{text: 'Rewind marker for future invocation'}],
          },
          actions: createEventActions({rewindBeforeInvocationId: 'inv-2'}),
        }),
        createEvent({
          invocationId: 'inv-2',
          author: 'user',
          content: {role: 'user', parts: [{text: 'Message 2'}]},
        }),
      ];

      expect(filterRewoundEvents(events).map((e) => e.invocationId)).toEqual([
        'inv-1',
        'inv-2',
      ]);

      const contents = await runContentProcessor(events);

      expect(contents).toEqual([
        {role: 'user', parts: [{text: 'Message 1'}]},
        {role: 'user', parts: [{text: 'Message 2'}]},
      ]);
    });

    it('anchors includeContents none before a rewound turn rather than a rewound user event', async () => {
      const contents = await runContentProcessor(
        [
          createEvent({
            invocationId: 'inv-1',
            author: 'user',
            content: {role: 'user', parts: [{text: 'Surviving user turn'}]},
          }),
          createEvent({
            invocationId: 'inv-1',
            author: 'rewindAgent',
            content: {role: 'model', parts: [{text: 'Surviving model reply'}]},
          }),
          createEvent({
            invocationId: 'inv-2',
            author: 'user',
            content: {role: 'user', parts: [{text: 'Rewound user turn'}]},
          }),
          createEvent({
            invocationId: 'inv-rewind',
            author: 'user',
            actions: createEventActions({rewindBeforeInvocationId: 'inv-2'}),
          }),
        ],
        'none',
      );

      expect(contents).toEqual([
        {role: 'user', parts: [{text: 'Surviving user turn'}]},
        {role: 'model', parts: [{text: 'Surviving model reply'}]},
      ]);
    });

    it('annuls a compaction summary created inside a rewound range', async () => {
      const contents = await runContentProcessor([
        createEvent({
          invocationId: 'inv-1',
          author: 'user',
          timestamp: 100,
          content: {role: 'user', parts: [{text: 'Early surviving turn'}]},
        }),
        createEvent({
          invocationId: 'inv-2',
          author: 'user',
          timestamp: 200,
          content: {role: 'user', parts: [{text: 'Rewound turn'}]},
        }),
        createEvent({
          invocationId: 'inv-2',
          author: 'user',
          timestamp: 250,
          actions: createEventActions({
            compaction: {
              startTimestamp: 100,
              endTimestamp: 200,
              compactedContent: {
                role: 'model',
                parts: [{text: 'Rewound summary'}],
              },
            },
          }),
        }),
        createEvent({
          invocationId: 'inv-rewind',
          author: 'user',
          timestamp: 300,
          actions: createEventActions({rewindBeforeInvocationId: 'inv-2'}),
        }),
        createEvent({
          invocationId: 'inv-3',
          author: 'user',
          timestamp: 400,
          content: {role: 'user', parts: [{text: 'Latest turn'}]},
        }),
      ]);

      expect(contents).toEqual([
        {role: 'user', parts: [{text: 'Early surviving turn'}]},
        {role: 'user', parts: [{text: 'Latest turn'}]},
      ]);
    });

    it('rewinds prototype-named invocationIds safely without colliding with Object.prototype', async () => {
      const protoInvocationId = '__proto__';
      const constructorInvocationId = 'constructor';
      const contents = await runContentProcessor([
        createEvent({
          invocationId: 'inv-keep',
          author: 'user',
          content: {role: 'user', parts: [{text: 'Keep me'}]},
        }),
        createEvent({
          invocationId: protoInvocationId,
          author: 'user',
          content: {role: 'user', parts: [{text: 'Drop proto'}]},
        }),
        createEvent({
          invocationId: constructorInvocationId,
          author: 'user',
          content: {role: 'user', parts: [{text: 'Drop constructor'}]},
        }),
        createEvent({
          invocationId: 'inv-rewind-proto',
          author: 'user',
          actions: createEventActions({
            rewindBeforeInvocationId: protoInvocationId,
          }),
        }),
        createEvent({
          invocationId: 'inv-rewind-to-string',
          author: 'user',
          content: {
            role: 'user',
            parts: [{text: 'Rewind marker for toString'}],
          },
          actions: createEventActions({
            rewindBeforeInvocationId: 'toString',
          }),
        }),
      ]);

      expect(contents).toEqual([{role: 'user', parts: [{text: 'Keep me'}]}]);
    });
  });

  it('anchors current turn on the latest visible branch event when includeContents is none in multi-branch history', async () => {
    const msg = (
      branch: string,
      author: string,
      role: 'user' | 'model',
      text: string,
    ) =>
      createEvent({
        invocationId: 'inv-1',
        branch,
        author,
        content: {role, parts: [{text}]},
      });
    const session = createSession({
      id: 'sess-multi-branch',
      appName: 'test-app',
      userId: 'user-1',
      events: [
        msg('root', 'user', 'user', 'First user message'),
        msg('root.parentAgent', 'siblingAgent', 'model', 'Sibling response'),
        msg('root.uncleAgent', 'cousinAgent', 'model', 'Cousin response'),
      ],
    });
    const ctx = new InvocationContext({
      invocationId: 'inv-1',
      branch: 'root.parentAgent',
      agent: new LlmAgent({
        name: 'currentAgent',
        model: 'gemini-flash-latest',
        includeContents: 'none',
      }),
      session,
      pluginManager: new PluginManager([]),
    });
    const llmRequest: LlmRequest = {
      model: 'gemini-flash-latest',
      contents: [],
      toolsDict: {},
      liveConnectConfig: {},
    };

    for await (const _ of CONTENT_REQUEST_PROCESSOR.runAsync(ctx, llmRequest)) {
      /* empty */
    }

    expect(llmRequest.contents).toEqual([
      {
        role: 'user',
        parts: [
          {text: 'For context:'},
          {text: '[siblingAgent] said: Sibling response'},
        ],
      },
    ]);
  });
});
