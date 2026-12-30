/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

/* eslint-disable @typescript-eslint/no-explicit-any */

import {
  BaseAgent,
  BaseLlm,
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
import {FinishReason} from '@google/genai';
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
  customMetadata?: Record<string, unknown>,
): Event {
  return {
    id,
    invocationId: 'test-invoc',
    author,
    branch,
    interactionId,
    customMetadata,
    actions: {} as EventActions,
    timestamp: Date.now(),
  };
}

function createMockInvocationContext(
  events: Event[],
  model: any,
  agentName = 'test_agent',
  branch?: string,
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
    branch,
    session,
    pluginManager: new PluginManager([]),
  });
}

async function resolveRequest(events: Event[]): Promise<LlmRequest> {
  const invocationContext = createMockInvocationContext(
    events,
    new Gemini({
      model: 'gemini-2.5-flash',
      apiKey: 'dummy',
      useInteractionsApi: true,
    }),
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
    // drain
  }
  return llmRequest;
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

  it.each<[string, Partial<Event>]>([
    ['cancelled', {errorCode: 'CANCELLED'}],
    ['failed', {errorCode: 'INTERNAL'}],
    ['incomplete', {finishReason: FinishReason.MAX_TOKENS}],
    ['an unknown status', {finishReason: FinishReason.OTHER}],
  ])(
    'should not chain onto the latest interaction when it ended %s',
    async (_status, outcome) => {
      const rawEvents: Event[] = [
        createMockEvent('1', 'test_agent', 'main', 'int-1'),
        {...createMockEvent('2', 'test_agent', 'main', 'int-2'), ...outcome},
      ];
      const llmRequest = await resolveRequest(rawEvents);

      expect(llmRequest.previousInteractionId).toBeUndefined();
    },
  );

  it.each<[string, Partial<Event>]>([
    ['completed', {finishReason: FinishReason.STOP}],
    ['mid turn', {}],
  ])(
    'should chain onto the latest interaction when it is %s',
    async (_status, outcome) => {
      const rawEvents: Event[] = [
        {...createMockEvent('1', 'test_agent', 'main', 'int-1'), ...outcome},
      ];
      const llmRequest = await resolveRequest(rawEvents);

      expect(llmRequest.previousInteractionId).toBe('int-1');
    },
  );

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

  it.each<{
    label: string;
    events: Event[];
    expected: string | undefined;
  }>([
    {
      label: 'restored newest event without interactionId stops scan',
      events: [
        createMockEvent('1', 'testAgent', 'main', 'int-live'),
        createMockEvent('2', 'testAgent', 'main', undefined, {
          [RESTORED_EVENT_KEY]: true,
        }),
      ],
      expected: undefined,
    },
    {
      label: 'restored newest event with interactionId stops scan',
      events: [
        createMockEvent('1', 'testAgent', 'main', 'int-live'),
        createMockEvent('2', 'testAgent', 'main', 'int-restored', {
          [RESTORED_EVENT_KEY]: true,
        }),
      ],
      expected: undefined,
    },
    {
      label: 'live event after restored event chains to new interactionId',
      events: [
        createMockEvent('1', 'testAgent', 'main', 'int-old'),
        createMockEvent('2', 'testAgent', 'main', 'int-restored', {
          [RESTORED_EVENT_KEY]: true,
        }),
        createMockEvent('3', 'testAgent', 'main', 'int-new'),
      ],
      expected: 'int-new',
    },
    {
      label: 'restored events on other author or branch do not block scan',
      events: [
        createMockEvent('1', 'testAgent', 'main', 'int-live'),
        createMockEvent('2', 'otherAgent', 'main', undefined, {
          [RESTORED_EVENT_KEY]: true,
        }),
        createMockEvent('3', 'testAgent', 'other-branch', undefined, {
          [RESTORED_EVENT_KEY]: true,
        }),
      ],
      expected: 'int-live',
    },
    {
      label:
        'non-restored agent event without interactionId scans to prior live event',
      events: [
        createMockEvent('1', 'testAgent', 'main', 'int-live'),
        createMockEvent('2', 'testAgent', 'main', undefined),
      ],
      expected: 'int-live',
    },
    {
      label:
        'non-restored agent event after restored event stops at restored boundary',
      events: [
        createMockEvent('1', 'testAgent', 'main', 'int-live'),
        createMockEvent('2', 'testAgent', 'main', 'int-restored', {
          [RESTORED_EVENT_KEY]: true,
        }),
        createMockEvent('3', 'testAgent', 'main', undefined),
      ],
      expected: undefined,
    },
  ])('$label', async ({events, expected}) => {
    const geminiModel = new Gemini({
      model: 'gemini-2.5-flash',
      apiKey: 'dummy',
      useInteractionsApi: true,
    });
    const invocationContext = createMockInvocationContext(
      events,
      geminiModel,
      'testAgent',
      'main',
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

    expect(llmRequest.previousInteractionId).toBe(expected);
  });
});
