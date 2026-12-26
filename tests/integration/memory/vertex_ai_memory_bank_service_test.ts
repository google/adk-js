/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {Client} from '@google-cloud/agentplatform';
import {
  createEvent,
  InMemorySessionService,
  LlmAgent,
  LOAD_MEMORY,
  Runner,
  VertexAiMemoryBankService,
} from '@google/adk';
import {createUserContent} from '@google/genai';
import {beforeEach, describe, expect, it, vi} from 'vitest';
import {GeminiWithMockResponses} from '../test_case_utils.js';

describe('VertexAiMemoryBankService Integration', () => {
  // Stands in for the client's `ApiClient`, so requests go through the real
  // `Memories` module.
  let request: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    request = vi.fn(async ({path}: {path: string}) => ({
      json: async () =>
        path.endsWith('memories:retrieve')
          ? {
              retrievedMemories: [
                {
                  memory: {
                    fact: 'Your favorite color is green.',
                    updateTime: '2026-04-21T12:00:00Z',
                  },
                  distance: 0.1,
                },
              ],
            }
          : {name: 'operations/generate-op', done: true},
    }));
  });

  it('should work with Runner and LOAD_MEMORY tool', async () => {
    const agent = new LlmAgent({
      name: 'memory_agent',
      description: 'Answers questions from memory.',
      instruction: 'Answer questions about the user using memory.',
      tools: [LOAD_MEMORY],
    });

    agent.model = new GeminiWithMockResponses([
      // First model response requests to load memory
      {
        candidates: [
          {
            content: {
              role: 'model',
              parts: [
                {
                  functionCall: {
                    name: 'load_memory',
                    args: {query: 'favorite color'},
                  },
                },
              ],
            },
          },
        ],
      },
      // Second model response happens after the tool provides the content
      {
        candidates: [
          {
            content: {
              role: 'model',
              parts: [{text: 'Your favorite color is green.'}],
            },
          },
        ],
      },
    ]);

    const mockClient = {
      apiClient: {isVertexAI: () => true, request},
    };

    const runner = new Runner({
      appName: 'test_memory_app',
      agent,
      sessionService: new InMemorySessionService(),
      memoryService: new VertexAiMemoryBankService({
        agentEngineId: 'test-engine-id',
        client: mockClient as unknown as Client,
      }),
    });

    const memorySession = await runner.sessionService.createSession({
      appName: 'test_memory_app',
      userId: 'test_user',
    });
    await runner.sessionService.appendEvent({
      session: memorySession,
      event: createEvent({
        author: 'user',
        content: createUserContent('My favorite color is green.'),
      }),
    });

    await runner.memoryService!.addSessionToMemory(memorySession);

    expect(request).toHaveBeenCalledWith(
      expect.objectContaining({
        path: 'reasoningEngines/test-engine-id/memories:generate',
        httpMethod: 'POST',
      }),
    );

    const session = await runner.sessionService.createSession({
      appName: 'test_memory_app',
      userId: 'test_user',
    });

    let finalResponse = '';
    let memoryLoaded = false;

    for await (const event of runner.runAsync({
      userId: 'test_user',
      sessionId: session.id,
      newMessage: createUserContent('What is my favorite color?'),
    })) {
      if (event.author === 'memory_agent') {
        const text = event.content?.parts?.[0]?.text;
        if (text) finalResponse += text;
      }

      // Look for the framework's functionResponse message
      if (event.content?.parts?.[0]?.functionResponse) {
        const functionResponse = event.content.parts[0].functionResponse;
        if (functionResponse.name === 'load_memory') {
          memoryLoaded = true;
        }
      }
    }

    expect(memoryLoaded).toBe(true);
    expect(finalResponse).toContain('Your favorite color is green.');

    const retrieveCall = request.mock.calls.find(
      ([{path}]) =>
        path === 'reasoningEngines/test-engine-id/memories:retrieve',
    );
    expect(JSON.parse(retrieveCall![0].body)).toMatchObject({
      similaritySearchParams: {searchQuery: 'favorite color'},
    });
  });
});
