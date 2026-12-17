/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  BaseLlm,
  type BaseLlmConnection,
  Context,
  createGoogleSearchAgent,
  getFunctionResponses,
  GOOGLE_SEARCH,
  GoogleSearchAgentTool,
  InMemoryRunner,
  InMemorySessionService,
  InvocationContext,
  isAgentTool,
  isGoogleSearchAgentTool,
  isInModelTool,
  LlmAgent,
  type LlmRequest,
  type LlmResponse,
  PluginManager,
} from '@google/adk';
import type {GroundingMetadata} from '@google/genai';
import {describe, expect, it} from 'vitest';

class ScriptedLlm extends BaseLlm {
  readonly requests: LlmRequest[] = [];
  private step = 0;

  constructor(private readonly responses: readonly LlmResponse[]) {
    super({model: 'gemini-flash-latest'});
  }

  override async *generateContentAsync(
    llmRequest: LlmRequest,
  ): AsyncGenerator<LlmResponse, void, void> {
    this.requests.push(llmRequest);
    const response =
      this.responses[Math.min(this.step, this.responses.length - 1)];
    this.step += 1;
    yield response;
  }

  override async connect(): Promise<BaseLlmConnection> {
    throw new Error('Live connection is not used in ScriptedLlm.');
  }
}

describe('createGoogleSearchAgent', () => {
  it('creates an LlmAgent carrying only GOOGLE_SEARCH', () => {
    const agent = createGoogleSearchAgent('gemini-flash-latest');

    expect(agent.name).toBe('google_search_agent');
    expect(agent.tools).toEqual([GOOGLE_SEARCH]);
  });

  it('uses the supplied BaseLlm instance on the created agent', () => {
    const model = new ScriptedLlm([
      {content: {role: 'model', parts: [{text: 'ignored'}]}},
    ]);

    const agent = createGoogleSearchAgent(model);

    expect(agent.canonicalModel).toBe(model);
  });

  it('attaches built-in Google Search grounding without function calls on turn 1', async () => {
    const model = new ScriptedLlm([
      {content: {role: 'model', parts: [{text: 'grounded search answer'}]}},
    ]);
    const agent = createGoogleSearchAgent(model);
    const runner = new InMemoryRunner({agent, appName: 'search-app'});
    const session = await runner.sessionService.createSession({
      appName: 'search-app',
      userId: 'user-1',
    });

    for await (const _ of runner.runAsync({
      userId: 'user-1',
      sessionId: session.id,
      newMessage: {role: 'user', parts: [{text: 'test search query'}]},
    })) {
      // consume events
    }

    expect(model.requests).toHaveLength(1);
    const turn1Request = model.requests[0];
    expect(
      Object.values(turn1Request?.toolsDict ?? {}).every(isInModelTool),
    ).toBe(true);
    expect(turn1Request?.config?.tools).toEqual([{googleSearch: {}}]);
    expect(
      turn1Request?.config?.tools?.some(
        (tool) =>
          typeof tool === 'object' &&
          tool !== null &&
          'functionDeclarations' in tool &&
          tool.functionDeclarations !== undefined,
      ),
    ).toBe(false);
    const systemInstruction = String(
      turn1Request?.config?.systemInstruction ?? '',
    );
    expect(systemInstruction).toContain('built-in Google Search');
    expect(systemInstruction).toContain(
      'Do not attempt to invoke a client-side function',
    );
    expect(systemInstruction).not.toContain('use the `google_search` tool');
  });
});

describe('GoogleSearchAgentTool', () => {
  const sampleGroundingMetadata: GroundingMetadata = {
    webSearchQueries: ['test query'],
  };

  it('identifies instances with isGoogleSearchAgentTool and isAgentTool', () => {
    const agent = createGoogleSearchAgent('gemini-flash-latest');
    const tool = new GoogleSearchAgentTool({agent});

    expect(isGoogleSearchAgentTool(tool)).toBe(true);
    expect(isAgentTool(tool)).toBe(true);
    expect(tool.propagateGroundingMetadata).toBe(true);
    expect(isGoogleSearchAgentTool({})).toBe(false);
    expect(isGoogleSearchAgentTool(null)).toBe(false);
  });

  it('stores groundingMetadata in temp state during invocation', async () => {
    const toolAgentModel = new ScriptedLlm([
      {
        content: {role: 'model', parts: [{text: 'response from tool'}]},
        groundingMetadata: sampleGroundingMetadata,
      },
    ]);
    const toolAgent = new LlmAgent({
      name: 'toolAgent',
      model: toolAgentModel,
    });
    const agentTool = new GoogleSearchAgentTool({agent: toolAgent});

    const sessionService = new InMemorySessionService();
    const session = await sessionService.createSession({
      appName: 'test-app',
      userId: 'test-user',
    });
    const invocationContext = new InvocationContext({
      invocationId: 'inv-1',
      agent: toolAgent,
      session,
      sessionService,
      pluginManager: new PluginManager([]),
    });
    const toolContext = new Context({invocationContext});

    const toolResult = await agentTool.runAsync({
      args: {request: 'test1'},
      toolContext,
    });

    expect(toolResult).toBe('response from tool');
    expect(toolContext.state.get('temp:_adk_grounding_metadata')).toEqual(
      sampleGroundingMetadata,
    );
  });

  it('propagates temp grounding metadata to afterToolCallback without persisting it in session state or stateDelta', async () => {
    const toolAgentModel = new ScriptedLlm([
      {
        content: {role: 'model', parts: [{text: 'response from tool'}]},
        groundingMetadata: sampleGroundingMetadata,
      },
    ]);
    const toolAgent = new LlmAgent({
      name: 'toolAgent',
      model: toolAgentModel,
    });

    const rootAgentModel = new ScriptedLlm([
      {
        content: {
          role: 'model',
          parts: [
            {
              functionCall: {
                id: 'fc-1',
                name: 'toolAgent',
                args: {request: 'test1'},
              },
            },
          ],
        },
      },
      {
        content: {role: 'model', parts: [{text: 'Final response from root'}]},
      },
    ]);
    let capturedTempGroundingMetadata: unknown;
    const rootAgent = new LlmAgent({
      name: 'rootAgent',
      model: rootAgentModel,
      tools: [new GoogleSearchAgentTool({agent: toolAgent})],
      afterToolCallback: ({context}) => {
        capturedTempGroundingMetadata = context.state.get(
          'temp:_adk_grounding_metadata',
        );
        return undefined;
      },
    });

    const runner = new InMemoryRunner({agent: rootAgent, appName: 'test-app'});
    const session = await runner.sessionService.createSession({
      appName: 'test-app',
      userId: 'test-user',
    });

    const events = [];
    for await (const event of runner.runAsync({
      userId: 'test-user',
      sessionId: session.id,
      newMessage: {role: 'user', parts: [{text: 'test input'}]},
    })) {
      events.push(event);
    }

    expect(capturedTempGroundingMetadata).toEqual(sampleGroundingMetadata);

    const functionResponseEvent = events.find(
      (event) => getFunctionResponses(event).length > 0,
    );
    if (!functionResponseEvent) {
      throw new Error('Expected a function response event.');
    }
    const functionResponses = getFunctionResponses(functionResponseEvent);
    expect(functionResponses).toHaveLength(1);
    expect(functionResponses[0]?.response).toEqual({
      result: 'response from tool',
    });
    expect(
      Object.hasOwn(
        functionResponseEvent.actions.stateDelta ?? {},
        'temp:_adk_grounding_metadata',
      ),
    ).toBe(false);

    const persistedSession = await runner.sessionService.getSession({
      appName: 'test-app',
      userId: 'test-user',
      sessionId: session.id,
    });
    expect(
      Object.hasOwn(
        persistedSession?.state ?? {},
        'temp:_adk_grounding_metadata',
      ),
    ).toBe(false);
  });
});
