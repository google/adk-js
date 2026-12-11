/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

/* eslint-disable @typescript-eslint/no-explicit-any */

import {
  BaseAgent,
  BaseLlm,
  createEvent,
  createSession,
  Event,
  EventActions,
  Gemini,
  INTERACTIONS_REQUEST_PROCESSOR,
  InvocationContext,
  LlmAgent,
  LlmRequest,
  PluginManager,
  RESTORED_EVENT_KEY,
  Session,
} from '@google/adk';
import {describe, expect, it} from 'vitest';

class MockLlm extends BaseLlm {
  constructor() {
    super({model: 'mock-model'});
  }

  override async *generateContentAsync(
    // eslint-disable-next-line @typescript-eslint/no-unused-vars
    llmRequest: LlmRequest,
  ): AsyncGenerator<any, void, void> {}
  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  override async connect(llmRequest: LlmRequest): Promise<any> {
    return {} as any;
  }
}

function createMockEvent(
  id: string,
  author: string,
  branch: string,
  interactionId?: string,
): Event {
  return {
    id,
    invocationId: 'test-invoc',
    author,
    branch,
    interactionId,
    actions: {} as EventActions,
    timestamp: Date.now(),
  };
}

function createMockInvocationContext(
  events: Event[],
  model: any,
  agentName = 'test_agent',
): InvocationContext {
  const session = {
    id: 'test-session',
    events,
    appName: 'test-app',
    userId: 'test-user',
  } as unknown as Session;

  const agent = new LlmAgent({
    name: agentName,
    model: model,
  });

  return new InvocationContext({
    invocationId: 'test-invocation',
    agent: agent as BaseAgent,
    session,
    pluginManager: new PluginManager([]),
  });
}

describe('InteractionsRequestProcessor', () => {
  it('should not set previousInteractionId if model is not Gemini', async () => {
    const rawEvents: Event[] = [
      createMockEvent('1', 'test_agent', 'main', 'int-1'),
    ];
    const mockModel = new MockLlm();
    const invocationContext = createMockInvocationContext(rawEvents, mockModel);
    const llmRequest: LlmRequest = {
      contents: [],
      toolsDict: {},
      liveConnectConfig: {},
    };

    for await (const _ of INTERACTIONS_REQUEST_PROCESSOR.runAsync(
      invocationContext,
      llmRequest,
    )) {
      // intentionally empty
    }

    expect(llmRequest.previousInteractionId).toBeUndefined();
  });

  it('should not set previousInteractionId if model is Gemini but useInteractionsApi is false', async () => {
    const rawEvents: Event[] = [
      createMockEvent('1', 'test_agent', 'main', 'int-1'),
    ];
    const geminiModel = new Gemini({
      model: 'gemini-2.5-flash',
      apiKey: 'dummy',
      useInteractionsApi: false,
    });
    const invocationContext = createMockInvocationContext(
      rawEvents,
      geminiModel,
    );
    const llmRequest: LlmRequest = {
      contents: [],
      toolsDict: {},
      liveConnectConfig: {},
    };

    for await (const _ of INTERACTIONS_REQUEST_PROCESSOR.runAsync(
      invocationContext,
      llmRequest,
    )) {
      // intentionally empty
    }

    expect(llmRequest.previousInteractionId).toBeUndefined();
  });

  it('should set previousInteractionId to latest interactionId from history if model is Gemini and useInteractionsApi is true', async () => {
    const rawEvents: Event[] = [
      createMockEvent('1', 'test_agent', 'main', 'int-1'),
      createMockEvent('2', 'test_agent', 'main', 'int-2'),
    ];
    const geminiModel = new Gemini({
      model: 'gemini-2.5-flash',
      apiKey: 'dummy',
      useInteractionsApi: true,
    });
    const invocationContext = createMockInvocationContext(
      rawEvents,
      geminiModel,
    );
    invocationContext.branch = 'main';
    const llmRequest: LlmRequest = {
      contents: [],
      toolsDict: {},
      liveConnectConfig: {},
    };

    for await (const _ of INTERACTIONS_REQUEST_PROCESSOR.runAsync(
      invocationContext,
      llmRequest,
    )) {
      // intentionally empty
    }

    expect(llmRequest.previousInteractionId).toBe('int-2');
  });

  it('should ignore events from other branches', async () => {
    const rawEvents: Event[] = [
      createMockEvent('1', 'test_agent', 'other-branch', 'int-1'),
      createMockEvent('2', 'test_agent', 'main', 'int-2'),
    ];
    const geminiModel = new Gemini({
      model: 'gemini-2.5-flash',
      apiKey: 'dummy',
      useInteractionsApi: true,
    });
    const invocationContext = createMockInvocationContext(
      rawEvents,
      geminiModel,
    );
    invocationContext.branch = 'main';

    const llmRequest: LlmRequest = {
      contents: [],
      toolsDict: {},
      liveConnectConfig: {},
    };

    for await (const _ of INTERACTIONS_REQUEST_PROCESSOR.runAsync(
      invocationContext,
      llmRequest,
    )) {
      // intentionally empty
    }

    expect(llmRequest.previousInteractionId).toBe('int-2');
  });

  it('should ignore events from other authors', async () => {
    const rawEvents: Event[] = [
      createMockEvent('1', 'other_agent', 'main', 'int-1'),
      createMockEvent('2', 'test_agent', 'main', 'int-2'),
    ];
    const geminiModel = new Gemini({
      model: 'gemini-2.5-flash',
      apiKey: 'dummy',
      useInteractionsApi: true,
    });
    const invocationContext = createMockInvocationContext(
      rawEvents,
      geminiModel,
      'test_agent',
    );
    invocationContext.branch = 'main';
    const llmRequest: LlmRequest = {
      contents: [],
      toolsDict: {},
      liveConnectConfig: {},
    };

    for await (const _ of INTERACTIONS_REQUEST_PROCESSOR.runAsync(
      invocationContext,
      llmRequest,
    )) {
      // intentionally empty
    }

    expect(llmRequest.previousInteractionId).toBe('int-2');
  });

  it('should do nothing if agent is not LlmAgent', async () => {
    const rawEvents: Event[] = [
      createMockEvent('1', 'test_agent', 'main', 'int-1'),
    ];
    const invocationContext = createMockInvocationContext(
      rawEvents,
      new MockLlm(),
    );
    (invocationContext as any).agent = {name: 'not-an-llm-agent'};
    const llmRequest: LlmRequest = {
      contents: [],
      toolsDict: {},
      liveConnectConfig: {},
    };

    for await (const _ of INTERACTIONS_REQUEST_PROCESSOR.runAsync(
      invocationContext,
      llmRequest,
    )) {
      // intentionally empty
    }

    expect(llmRequest.previousInteractionId).toBeUndefined();
  });

  describe('restored event boundaries', () => {
    function createHistoryContext(
      events: Event[],
      branch = 'main',
      agentName = 'interactionAgent',
    ): InvocationContext {
      const geminiModel = new Gemini({
        model: 'gemini-2.5-flash',
        apiKey: 'dummy',
        useInteractionsApi: true,
      });
      const agent = new LlmAgent({
        name: agentName,
        model: geminiModel,
      });
      const session = createSession({
        id: 'sess-interactions',
        appName: 'test-app',
        userId: 'test-user',
        events,
      });
      return new InvocationContext({
        invocationId: 'inv-interactions',
        agent,
        branch,
        session,
        pluginManager: new PluginManager([]),
      });
    }

    async function runProcessor(
      events: Event[],
      branch = 'main',
    ): Promise<LlmRequest> {
      const llmRequest: LlmRequest = {
        contents: [],
        toolsDict: {},
        liveConnectConfig: {},
      };
      const ctx = createHistoryContext(events, branch);
      for await (const _ of INTERACTIONS_REQUEST_PROCESSOR.runAsync(
        ctx,
        llmRequest,
      )) {
        // intentionally empty
      }
      return llmRequest;
    }

    it('stops scanning and leaves previousInteractionId undefined when the newest author event is restored without an interactionId', async () => {
      const events = [
        createEvent({
          id: 'evt-live-1',
          invocationId: 'inv-1',
          author: 'interactionAgent',
          branch: 'main',
          interactionId: 'int-live-1',
        }),
        createEvent({
          id: 'evt-restored-1',
          invocationId: 'inv-2',
          author: 'interactionAgent',
          branch: 'main',
          customMetadata: {[RESTORED_EVENT_KEY]: true},
        }),
      ];

      const llmRequest = await runProcessor(events);
      expect(llmRequest.previousInteractionId).toBeUndefined();
    });

    it('stops scanning and ignores a restored event even when that restored event carries an interactionId', async () => {
      const events = [
        createEvent({
          id: 'evt-live-1',
          invocationId: 'inv-1',
          author: 'interactionAgent',
          branch: 'main',
          interactionId: 'int-live-1',
        }),
        createEvent({
          id: 'evt-restored-1',
          invocationId: 'inv-2',
          author: 'interactionAgent',
          branch: 'main',
          interactionId: 'int-forged-restored',
          customMetadata: {[RESTORED_EVENT_KEY]: true},
        }),
      ];

      const llmRequest = await runProcessor(events);
      expect(llmRequest.previousInteractionId).toBeUndefined();
    });

    it('resumes chaining to a fresh live interaction emitted after a restored event', async () => {
      const events = [
        createEvent({
          id: 'evt-live-1',
          invocationId: 'inv-1',
          author: 'interactionAgent',
          branch: 'main',
          interactionId: 'int-live-1',
        }),
        createEvent({
          id: 'evt-restored-1',
          invocationId: 'inv-2',
          author: 'interactionAgent',
          branch: 'main',
          interactionId: 'int-restored',
          customMetadata: {[RESTORED_EVENT_KEY]: true},
        }),
        createEvent({
          id: 'evt-live-2',
          invocationId: 'inv-3',
          author: 'interactionAgent',
          branch: 'main',
          interactionId: 'int-live-2',
        }),
      ];

      const llmRequest = await runProcessor(events);
      expect(llmRequest.previousInteractionId).toBe('int-live-2');
    });

    it('does not block resolving the agent live interactionId when restored events belong to another author or branch', async () => {
      const events = [
        createEvent({
          id: 'evt-live-1',
          invocationId: 'inv-1',
          author: 'interactionAgent',
          branch: 'main',
          interactionId: 'int-live-1',
        }),
        createEvent({
          id: 'evt-restored-other-author',
          invocationId: 'inv-2',
          author: 'otherAgent',
          branch: 'main',
          customMetadata: {[RESTORED_EVENT_KEY]: true},
        }),
        createEvent({
          id: 'evt-restored-other-branch',
          invocationId: 'inv-3',
          author: 'interactionAgent',
          branch: 'side-branch',
          customMetadata: {[RESTORED_EVENT_KEY]: true},
        }),
      ];

      const llmRequest = await runProcessor(events, 'main');
      expect(llmRequest.previousInteractionId).toBe('int-live-1');
    });

    it('scans past non-restored agent events without interactionId such as tool responses and stops at an earlier restored event', async () => {
      const toolResponseEvent = createEvent({
        id: 'evt-tool-response',
        invocationId: 'inv-1',
        author: 'interactionAgent',
        branch: 'main',
        content: {
          role: 'user',
          parts: [
            {
              functionResponse: {
                id: 'fc-1',
                name: 'lookupTool',
                response: {ok: true},
              },
            },
          ],
        },
      });

      const liveFollowedByTool = [
        createEvent({
          id: 'evt-live-1',
          invocationId: 'inv-1',
          author: 'interactionAgent',
          branch: 'main',
          interactionId: 'int-live-1',
        }),
        toolResponseEvent,
      ];
      expect(
        (await runProcessor(liveFollowedByTool)).previousInteractionId,
      ).toBe('int-live-1');

      const restoredFollowedByTool = [
        createEvent({
          id: 'evt-live-0',
          invocationId: 'inv-0',
          author: 'interactionAgent',
          branch: 'main',
          interactionId: 'int-live-0',
        }),
        createEvent({
          id: 'evt-restored-1',
          invocationId: 'inv-1',
          author: 'interactionAgent',
          branch: 'main',
          interactionId: 'int-restored',
          customMetadata: {[RESTORED_EVENT_KEY]: true},
        }),
        toolResponseEvent,
      ];
      expect(
        (await runProcessor(restoredFollowedByTool)).previousInteractionId,
      ).toBeUndefined();
    });
  });
});
