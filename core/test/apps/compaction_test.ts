/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  App,
  BaseAgent,
  BaseEventsSummarizer,
  BaseLlm,
  type BaseLlmConnection,
  BasePlugin,
  type CompactedEvent,
  CONTENT_REQUEST_PROCESSOR,
  createEvent,
  createEventActions,
  createEventsCompactionConfig,
  createSession,
  type Event,
  type EventCompaction,
  InMemoryRunner,
  InvocationContext,
  isCompactedEvent,
  LlmAgent,
  type LlmRequest,
  type LlmResponse,
  PluginManager,
  REQUEST_CONFIRMATION_FUNCTION_CALL_NAME,
  StaleSessionError,
  ToolConfirmation,
} from '@google/adk';
import {afterEach, describe, expect, it, vi} from 'vitest';
import {getContents} from '../../src/agents/processors/content_processor_utils.js';
import {
  longestSelfContainedPrefix,
  runCompactionForSlidingWindow,
  runCompactionForSlidingWindowConfig,
} from '../../src/apps/compaction.js';
import {
  applyCompactionRanges,
  isCompactionEvent,
} from '../../src/context/compaction_utils.js';
import {createCompactedEvent} from '../../src/events/compacted_event.js';
import {logger} from '../../src/utils/logger.js';

class DummyAgent extends BaseAgent {
  constructor(name = 'dummyAgent') {
    super({name});
  }

  protected override async *runAsyncImpl(_context: InvocationContext) {}
  protected override async *runLiveImpl(_context: InvocationContext) {}
}

class ScriptedLlm extends BaseLlm {
  private index = 0;
  readonly requests: LlmRequest[] = [];

  constructor(private readonly responses: readonly LlmResponse[]) {
    super({model: 'gemini-flash-latest'});
  }

  override async *generateContentAsync(
    llmRequest: LlmRequest,
  ): AsyncGenerator<LlmResponse, void> {
    this.requests.push(llmRequest);
    const next = this.responses[this.index++] ?? {
      content: {role: 'model', parts: [{text: 'Default reply'}]},
    };
    yield next;
  }

  override async connect(_llmRequest: LlmRequest): Promise<BaseLlmConnection> {
    throw new Error('Live connections are not used in this test.');
  }
}

class RecordingSummarizer extends BaseEventsSummarizer {
  readonly calls: Array<{
    readonly events: readonly Event[];
    readonly abortSignal: AbortSignal | undefined;
  }> = [];

  constructor(
    private readonly handler: (
      events: readonly Event[],
      abortSignal?: AbortSignal,
    ) => Promise<CompactedEvent | undefined>,
  ) {
    super();
  }

  override maybeSummarizeEvents(
    events: readonly Event[],
    abortSignal?: AbortSignal,
  ): Promise<CompactedEvent | undefined> {
    this.calls.push({events, abortSignal});
    return this.handler(events, abortSignal);
  }
}

function createUserEvent(
  timestamp: number,
  invocationId: string,
  text: string,
  extra: Partial<Event> = {},
): Event {
  const event = createEvent({
    invocationId,
    author: 'user',
    content: {role: 'user', parts: [{text}]},
    ...extra,
  });
  event.timestamp = timestamp;
  return event;
}

function createSummaryEvent(
  startTime: number,
  endTime: number,
  summaryText: string,
): CompactedEvent {
  const compactedContent = {role: 'model', parts: [{text: summaryText}]};
  const event = createCompactedEvent({
    author: 'user',
    invocationId: `compacted-${startTime}-${endTime}`,
    startTime,
    endTime,
    compactedContent: summaryText,
    actions: createEventActions({
      compaction: {
        startTimestamp: startTime,
        endTimestamp: endTime,
        compactedContent,
      },
    }),
  });
  event.timestamp = endTime;
  return event;
}

function createActionCompactionEvent(
  startTimestamp: number,
  endTimestamp: number,
  summaryText: string,
): Event {
  return createEvent({
    author: 'user',
    invocationId: `action-compacted-${startTimestamp}-${endTimestamp}`,
    timestamp: endTimestamp,
    actions: createEventActions({
      compaction: {
        startTimestamp,
        endTimestamp,
        compactedContent: {role: 'model', parts: [{text: summaryText}]},
      },
    }),
  });
}

function createCallEvent({
  timestamp,
  invocationId,
  callId,
  name = 'runTool',
  author = 'agent',
  longRunningToolIds,
}: {
  timestamp: number;
  invocationId: string;
  callId: string;
  name?: string;
  author?: string;
  longRunningToolIds?: string[];
}): Event {
  const event = createEvent({
    invocationId,
    author,
    content: {
      role: 'model',
      parts: [{functionCall: {id: callId, name, args: {}}}],
    },
    ...(longRunningToolIds !== undefined ? {longRunningToolIds} : {}),
  });
  event.timestamp = timestamp;
  return event;
}

function createResponseEvent({
  timestamp,
  invocationId,
  callId,
  name = 'runTool',
  author = 'agent',
  requestedToolConfirmations,
  requestedAuthConfigs,
}: {
  timestamp: number;
  invocationId: string;
  callId: string;
  name?: string;
  author?: string;
  requestedToolConfirmations?: Record<string, ToolConfirmation>;
  requestedAuthConfigs?: Event['actions']['requestedAuthConfigs'];
}): Event {
  const event = createEvent({
    invocationId,
    author,
    content: {
      role: 'user',
      parts: [{functionResponse: {id: callId, name, response: {ok: true}}}],
    },
    actions: {
      ...(requestedToolConfirmations !== undefined
        ? {requestedToolConfirmations}
        : {}),
      ...(requestedAuthConfigs !== undefined ? {requestedAuthConfigs} : {}),
    },
  });
  event.timestamp = timestamp;
  return event;
}

async function collectCompactedEvents(
  generator: AsyncGenerator<CompactedEvent, void, void>,
): Promise<CompactedEvent[]> {
  const results: CompactedEvent[] = [];
  for await (const event of generator) {
    results.push(event);
  }
  return results;
}

describe('runCompactionForSlidingWindow', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('yields nothing when the session has no events or config is omitted', async () => {
    const summarizer = new RecordingSummarizer(async () => undefined);
    const appWithoutConfig = new App({
      name: 'noConfigApp',
      rootAgent: new DummyAgent(),
    });
    const appWithConfig = new App({
      name: 'emptySessionApp',
      rootAgent: new DummyAgent(),
      eventsCompactionConfig: createEventsCompactionConfig({
        summarizer,
        compactionInterval: 1,
        overlapSize: 0,
      }),
    });
    const emptySession = createSession({
      id: 'sess-1',
      appName: 'noConfigApp',
      userId: 'user-1',
      events: [],
    });
    const populatedSession = createSession({
      id: 'sess-2',
      appName: 'noConfigApp',
      userId: 'user-1',
      events: [createUserEvent(1, 'inv-1', 'hello')],
    });

    expect(
      await collectCompactedEvents(
        runCompactionForSlidingWindow({
          app: appWithoutConfig,
          session: populatedSession,
        }),
      ),
    ).toEqual([]);
    expect(
      await collectCompactedEvents(
        runCompactionForSlidingWindow({
          app: appWithConfig,
          session: emptySession,
        }),
      ),
    ).toEqual([]);
    expect(summarizer.calls).toHaveLength(0);
  });

  it('does not compact when fewer new invocations than compactionInterval exist', async () => {
    const summarizer = new RecordingSummarizer(async () => undefined);
    const app = new App({
      name: 'thresholdApp',
      rootAgent: new DummyAgent(),
      eventsCompactionConfig: createEventsCompactionConfig({
        summarizer,
        compactionInterval: 3,
        overlapSize: 1,
      }),
    });
    const session = createSession({
      id: 'sess-1',
      appName: 'thresholdApp',
      userId: 'user-1',
      events: [
        createUserEvent(1, 'inv-1', 'e1'),
        createUserEvent(2, 'inv-2', 'e2'),
      ],
    });

    const yielded = await collectCompactedEvents(
      runCompactionForSlidingWindow({app, session}),
    );

    expect(yielded).toEqual([]);
    expect(summarizer.calls).toHaveLength(0);
  });

  it('compacts all invocations on first trigger and yields without mutating session.events', async () => {
    const expectedCompacted = createSummaryEvent(
      1,
      4,
      'Summary inv-1 to inv-4',
    );
    const summarizer = new RecordingSummarizer(async () => expectedCompacted);
    const app = new App({
      name: 'firstCompactionApp',
      rootAgent: new DummyAgent(),
      eventsCompactionConfig: createEventsCompactionConfig({
        summarizer,
        compactionInterval: 2,
        overlapSize: 1,
      }),
    });
    const events = [
      createUserEvent(1, 'inv-1', 'e1'),
      createUserEvent(2, 'inv-2', 'e2'),
      createUserEvent(3, 'inv-3', 'e3'),
      createUserEvent(4, 'inv-4', 'e4'),
    ];
    const session = createSession({
      id: 'sess-1',
      appName: 'firstCompactionApp',
      userId: 'user-1',
      events,
    });

    const yielded = await collectCompactedEvents(
      runCompactionForSlidingWindow({app, session}),
    );

    expect(summarizer.calls).toHaveLength(1);
    expect(
      summarizer.calls[0]?.events.map((event) => event.invocationId),
    ).toEqual(['inv-1', 'inv-2', 'inv-3', 'inv-4']);
    expect(yielded).toEqual([expectedCompacted]);
    expect(session.events).toHaveLength(4);
  });

  it('includes overlapSize preceding invocations and excludes existing compacted events', async () => {
    const expectedCompacted = createSummaryEvent(
      2,
      5,
      'Summary inv-2 to inv-5',
    );
    const summarizer = new RecordingSummarizer(async () => expectedCompacted);
    const app = new App({
      name: 'overlapApp',
      rootAgent: new DummyAgent(),
      eventsCompactionConfig: createEventsCompactionConfig({
        summarizer,
        compactionInterval: 2,
        overlapSize: 1,
      }),
    });
    const session = createSession({
      id: 'sess-1',
      appName: 'overlapApp',
      userId: 'user-1',
      events: [
        createUserEvent(1, 'inv-1', 'e1'),
        createUserEvent(2, 'inv-2', 'e2'),
        createSummaryEvent(1, 2, 'Summary inv-1 to inv-2'),
        createUserEvent(3, 'inv-3', 'e3'),
        createUserEvent(4, 'inv-4', 'e4'),
        createUserEvent(5, 'inv-5', 'e5'),
      ],
    });

    const yielded = await collectCompactedEvents(
      runCompactionForSlidingWindow({app, session}),
    );

    expect(summarizer.calls).toHaveLength(1);
    expect(
      summarizer.calls[0]?.events.map((event) => event.invocationId),
    ).toEqual(['inv-2', 'inv-3', 'inv-4', 'inv-5']);
    expect(summarizer.calls[0]?.events.some(isCompactionEvent)).toBe(false);
    expect(yielded).toEqual([expectedCompacted]);
  });

  it('yields nothing when the summarizer returns undefined', async () => {
    const summarizer = new RecordingSummarizer(async () => undefined);
    const app = new App({
      name: 'noSummaryApp',
      rootAgent: new DummyAgent(),
      eventsCompactionConfig: createEventsCompactionConfig({
        summarizer,
        compactionInterval: 1,
        overlapSize: 0,
      }),
    });
    const session = createSession({
      id: 'sess-1',
      appName: 'noSummaryApp',
      userId: 'user-1',
      events: [createUserEvent(1, 'inv-1', 'e1')],
    });

    const yielded = await collectCompactedEvents(
      runCompactionForSlidingWindow({app, session}),
    );

    expect(summarizer.calls).toHaveLength(1);
    expect(yielded).toEqual([]);
  });

  it('handles zero timestamps and zero compacted endTime accurately', async () => {
    const expectedCompacted = createSummaryEvent(0, 0, 'Summary at zero');
    const summarizer = new RecordingSummarizer(async () => expectedCompacted);
    const app = new App({
      name: 'zeroTsApp',
      rootAgent: new DummyAgent(),
      eventsCompactionConfig: createEventsCompactionConfig({
        summarizer,
        compactionInterval: 1,
        overlapSize: 0,
      }),
    });
    const session = createSession({
      id: 'sess-1',
      appName: 'zeroTsApp',
      userId: 'user-1',
      events: [createUserEvent(0, 'inv-0', 'epoch')],
    });

    const first = await collectCompactedEvents(
      runCompactionForSlidingWindow({app, session}),
    );
    expect(first).toEqual([expectedCompacted]);

    session.events.push(expectedCompacted);
    const second = await collectCompactedEvents(
      runCompactionForSlidingWindow({app, session}),
    );
    expect(second).toEqual([]);
  });

  it('builds a default LlmEventSummarizer from an LlmAgent root without mutating config, and throws for non-LlmAgent roots', async () => {
    const llm = new ScriptedLlm([
      {content: {role: 'model', parts: [{text: 'Default LLM summary'}]}},
    ]);
    const llmAgent = new LlmAgent({
      name: 'rootLlmAgent',
      model: llm,
    });
    const config = createEventsCompactionConfig({
      compactionInterval: 1,
      overlapSize: 0,
    });
    const session = createSession({
      id: 'sess-1',
      appName: 'defaultSummarizerApp',
      userId: 'user-1',
      events: [createUserEvent(10, 'inv-1', 'hello')],
    });

    const yielded = await collectCompactedEvents(
      runCompactionForSlidingWindowConfig({
        config,
        session,
        agent: llmAgent,
      }),
    );

    expect(yielded).toHaveLength(1);
    expect(yielded[0]?.compactedContent).toBe('Default LLM summary');
    expect(config.summarizer).toBeUndefined();

    await expect(
      collectCompactedEvents(
        runCompactionForSlidingWindowConfig({
          config,
          session,
          agent: new DummyAgent(),
        }),
      ),
    ).rejects.toThrow(
      'No LlmAgent model available for event compaction summarizer.',
    );
  });

  it('logs and skips operational summarizer errors without throwing', async () => {
    const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => {});
    const summarizer = new RecordingSummarizer(async () => {
      throw new Error('backend unavailable');
    });
    const app = new App({
      name: 'failingSummarizerApp',
      rootAgent: new DummyAgent(),
      eventsCompactionConfig: createEventsCompactionConfig({
        summarizer,
        compactionInterval: 1,
        overlapSize: 0,
      }),
    });
    const session = createSession({
      id: 'sess-1',
      appName: 'failingSummarizerApp',
      userId: 'user-1',
      events: [createUserEvent(1, 'inv-1', 'hello')],
    });

    const yielded = await collectCompactedEvents(
      runCompactionForSlidingWindow({app, session}),
    );

    expect(yielded).toEqual([]);
    expect(warnSpy).toHaveBeenCalledWith(
      'Event compaction failed; continuing with uncompacted history:',
      'backend unavailable',
    );
  });

  it('short-circuits on pre-aborted AbortSignal and propagates cancellation errors', async () => {
    const preAborted = new AbortController();
    preAborted.abort(new Error('already cancelled'));
    const unusedSummarizer = new RecordingSummarizer(async () =>
      createSummaryEvent(1, 1, 'unused'),
    );
    const session = createSession({
      id: 'sess-1',
      appName: 'abortApp',
      userId: 'user-1',
      events: [createUserEvent(1, 'inv-1', 'hello')],
    });

    const preAbortedResult = await collectCompactedEvents(
      runCompactionForSlidingWindowConfig({
        config: createEventsCompactionConfig({
          summarizer: unusedSummarizer,
          compactionInterval: 1,
          overlapSize: 0,
        }),
        session,
        agent: new DummyAgent(),
        abortSignal: preAborted.signal,
      }),
    );
    expect(preAbortedResult).toEqual([]);
    expect(unusedSummarizer.calls).toHaveLength(0);

    const inFlightController = new AbortController();
    const cancelReason = new Error('aborted during summarization');
    const cancellingSummarizer = new RecordingSummarizer(async () => {
      inFlightController.abort(cancelReason);
      throw cancelReason;
    });

    await expect(
      collectCompactedEvents(
        runCompactionForSlidingWindowConfig({
          config: createEventsCompactionConfig({
            summarizer: cancellingSummarizer,
            compactionInterval: 1,
            overlapSize: 0,
          }),
          session,
          agent: new DummyAgent(),
          abortSignal: inFlightController.signal,
        }),
      ),
    ).rejects.toBe(cancelReason);
  });

  it('excludes events with an isolationScope from sliding-window compaction', async () => {
    const expectedCompacted = createSummaryEvent(1, 3, 'Shared only');
    const summarizer = new RecordingSummarizer(async () => expectedCompacted);
    const app = new App({
      name: 'isolatedEventsApp',
      rootAgent: new DummyAgent(),
      eventsCompactionConfig: createEventsCompactionConfig({
        summarizer,
        compactionInterval: 2,
        overlapSize: 0,
      }),
    });
    const session = createSession({
      id: 'sess-1',
      appName: 'isolatedEventsApp',
      userId: 'user-1',
      events: [
        createUserEvent(1, 'inv-1', 'shared-1'),
        createUserEvent(2, 'inv-isolated', 'private-turn', {
          isolationScope: 'worker-a',
        }),
        createUserEvent(3, 'inv-2', 'shared-2'),
      ],
    });

    const yielded = await collectCompactedEvents(
      runCompactionForSlidingWindow({app, session}),
    );

    expect(yielded).toEqual([expectedCompacted]);
    expect(
      summarizer.calls[0]?.events.map((event) => event.invocationId),
    ).toEqual(['inv-1', 'inv-2']);
  });

  it('excludes rewound invocations and rewind markers from sliding-window compaction', async () => {
    const expectedCompacted = createSummaryEvent(3, 4, 'Active only');
    const summarizer = new RecordingSummarizer(async () => expectedCompacted);
    const app = new App({
      name: 'rewoundEventsApp',
      rootAgent: new DummyAgent(),
      eventsCompactionConfig: createEventsCompactionConfig({
        summarizer,
        compactionInterval: 2,
        overlapSize: 0,
      }),
    });
    const rewoundEvent = createUserEvent(1, 'inv-1', 'rewound-turn');
    const rewindMarker = createEvent({
      invocationId: 'inv-rewind',
      author: 'user',
      timestamp: 2,
      actions: createEventActions({rewindBeforeInvocationId: 'inv-1'}),
    });
    const activeTurnOne = createUserEvent(3, 'inv-2', 'kept-1');
    const activeTurnTwo = createUserEvent(4, 'inv-3', 'kept-2');

    const beforeThreshold = await collectCompactedEvents(
      runCompactionForSlidingWindow({
        app,
        session: createSession({
          id: 'sess-1',
          appName: 'rewoundEventsApp',
          userId: 'user-1',
          events: [rewoundEvent, rewindMarker, activeTurnOne],
        }),
      }),
    );
    expect(beforeThreshold).toEqual([]);
    expect(summarizer.calls).toHaveLength(0);

    const afterThreshold = await collectCompactedEvents(
      runCompactionForSlidingWindow({
        app,
        session: createSession({
          id: 'sess-1',
          appName: 'rewoundEventsApp',
          userId: 'user-1',
          events: [rewoundEvent, rewindMarker, activeTurnOne, activeTurnTwo],
        }),
      }),
    );
    expect(afterThreshold).toEqual([expectedCompacted]);
    expect(summarizer.calls).toHaveLength(1);
    expect(
      summarizer.calls[0]?.events.map((event) => event.invocationId),
    ).toEqual(['inv-2', 'inv-3']);
  });

  it('uses the maximum non-NaN compacted endTime across out-of-order and NaN-bounded ranges', async () => {
    const outOfOrderSummarizer = new RecordingSummarizer(async () =>
      createSummaryEvent(10, 40, 'Unexpected re-compaction'),
    );
    const outOfOrderApp = new App({
      name: 'outOfOrderRangesApp',
      rootAgent: new DummyAgent(),
      eventsCompactionConfig: createEventsCompactionConfig({
        summarizer: outOfOrderSummarizer,
        compactionInterval: 2,
        overlapSize: 0,
      }),
    });
    const outOfOrderSession = createSession({
      id: 'sess-out-of-order',
      appName: 'outOfOrderRangesApp',
      userId: 'user-1',
      events: [
        createUserEvent(10, 'inv-1', 'e1'),
        createUserEvent(20, 'inv-2', 'e2'),
        createUserEvent(30, 'inv-3', 'e3'),
        createUserEvent(40, 'inv-4', 'e4'),
        createSummaryEvent(30, 40, 'Summary 30-40'),
        createSummaryEvent(10, 20, 'Summary 10-20'),
      ],
    });

    expect(
      await collectCompactedEvents(
        runCompactionForSlidingWindow({
          app: outOfOrderApp,
          session: outOfOrderSession,
        }),
      ),
    ).toEqual([]);
    expect(outOfOrderSummarizer.calls).toHaveLength(0);

    const nanExpected = createSummaryEvent(30, 40, 'Summary after NaN range');
    const nanSummarizer = new RecordingSummarizer(async () => nanExpected);
    const nanApp = new App({
      name: 'nanRangeApp',
      rootAgent: new DummyAgent(),
      eventsCompactionConfig: createEventsCompactionConfig({
        summarizer: nanSummarizer,
        compactionInterval: 2,
        overlapSize: 0,
      }),
    });
    const nanSession = createSession({
      id: 'sess-nan',
      appName: 'nanRangeApp',
      userId: 'user-1',
      events: [
        createUserEvent(10, 'inv-1', 'e1'),
        createUserEvent(20, 'inv-2', 'e2'),
        createSummaryEvent(10, 20, 'Summary 10-20'),
        createCompactedEvent({
          author: 'user',
          invocationId: 'compacted-nan',
          timestamp: 25,
          startTime: 10,
          endTime: Number.NaN,
          compactedContent: 'Malformed summary',
        }),
        createUserEvent(30, 'inv-3', 'e3'),
        createUserEvent(40, 'inv-4', 'e4'),
      ],
    });

    const yielded = await collectCompactedEvents(
      runCompactionForSlidingWindow({app: nanApp, session: nanSession}),
    );
    expect(yielded).toEqual([nanExpected]);
    expect(
      nanSummarizer.calls[0]?.events.map((event) => event.invocationId),
    ).toEqual(['inv-3', 'inv-4']);
  });

  it('ignores malformed ranges with NaN startTime or startTime greater than endTime when computing lastCompactedEndTimestamp', async () => {
    const expectedCompacted = createSummaryEvent(10, 20, 'Valid summary');
    const summarizer = new RecordingSummarizer(async () => expectedCompacted);
    const app = new App({
      name: 'nanStartRangeApp',
      rootAgent: new DummyAgent(),
      eventsCompactionConfig: createEventsCompactionConfig({
        summarizer,
        compactionInterval: 2,
        overlapSize: 0,
      }),
    });
    const session = createSession({
      id: 'sess-nan-start',
      appName: 'nanStartRangeApp',
      userId: 'user-1',
      events: [
        createUserEvent(10, 'inv-1', 'e1'),
        createUserEvent(20, 'inv-2', 'e2'),
        createActionCompactionEvent(
          Number.NaN,
          100,
          'Malformed NaN start summary',
        ),
        createActionCompactionEvent(
          200,
          150,
          'Malformed inverted range summary',
        ),
      ],
    });

    const yielded = await collectCompactedEvents(
      runCompactionForSlidingWindow({app, session}),
    );
    expect(yielded).toEqual([expectedCompacted]);
    expect(
      summarizer.calls[0]?.events.map((event) => event.invocationId),
    ).toEqual(['inv-1', 'inv-2']);
  });

  it('does not repeatedly re-compact already compacted prefix events while a protected long-running call stays open', async () => {
    const summarizer = new RecordingSummarizer(async (events) =>
      createSummaryEvent(
        events[0].timestamp,
        events[events.length - 1].timestamp,
        `Summary ${events[0].timestamp}-${events[events.length - 1].timestamp}`,
      ),
    );
    const app = new App({
      name: 'lroPrefixProgressApp',
      rootAgent: new DummyAgent(),
      eventsCompactionConfig: createEventsCompactionConfig({
        summarizer,
        compactionInterval: 2,
        overlapSize: 0,
      }),
    });
    const session = createSession({
      id: 'sess-lro-progress',
      appName: 'lroPrefixProgressApp',
      userId: 'user-1',
      events: [
        createUserEvent(10, 'inv-1', 'start job'),
        createCallEvent({
          timestamp: 20,
          invocationId: 'inv-1',
          callId: 'lro-1',
          name: 'backgroundJob',
          longRunningToolIds: ['lro-1'],
        }),
        createUserEvent(30, 'inv-2', 'status check'),
        createUserEvent(40, 'inv-2', 'still running', {author: 'agent'}),
      ],
    });

    const first = await collectCompactedEvents(
      runCompactionForSlidingWindow({app, session}),
    );
    expect(first).toHaveLength(1);
    expect(first[0]?.startTime).toBe(10);
    expect(first[0]?.endTime).toBe(10);
    expect(summarizer.calls).toHaveLength(1);

    session.events.push(
      first[0],
      createUserEvent(50, 'inv-3', 'another turn'),
      createUserEvent(60, 'inv-3', 'another reply', {author: 'agent'}),
    );

    const second = await collectCompactedEvents(
      runCompactionForSlidingWindow({app, session}),
    );
    expect(second).toEqual([]);
    expect(summarizer.calls).toHaveLength(1);
  });

  it('recovers dead calls after an already-compacted overlap window instead of stalling', async () => {
    const expectedCompacted = createSummaryEvent(1, 5, 'Recovered summary');
    const summarizer = new RecordingSummarizer(async () => expectedCompacted);
    const app = new App({
      name: 'overlapDeadCallApp',
      rootAgent: new DummyAgent(),
      eventsCompactionConfig: createEventsCompactionConfig({
        summarizer,
        compactionInterval: 2,
        overlapSize: 1,
      }),
    });
    const session = createSession({
      id: 'sess-overlap-dead',
      appName: 'overlapDeadCallApp',
      userId: 'user-1',
      events: [
        createUserEvent(1, 'inv-1', 'turn 1'),
        createUserEvent(2, 'inv-1', 'reply 1', {author: 'agent'}),
        createSummaryEvent(1, 2, 'Summary 1-2'),
        createCallEvent({
          timestamp: 3,
          invocationId: 'inv-2',
          callId: 'dead-call',
        }),
        createUserEvent(4, 'inv-3', 'turn 3'),
        createUserEvent(5, 'inv-3', 'reply 3', {author: 'agent'}),
      ],
    });

    const yielded = await collectCompactedEvents(
      runCompactionForSlidingWindow({app, session}),
    );

    expect(yielded).toEqual([expectedCompacted]);
    expect(summarizer.calls).toHaveLength(1);
    expect(summarizer.calls[0]?.events.map((event) => event.timestamp)).toEqual(
      [1, 2, 3, 4, 5],
    );
  });

  function createSlidingWindowHarness({
    summarizer,
    events,
    compactionInterval = 1,
    overlapSize = 0,
    appName = 'slidingWindowTestApp',
  }: {
    summarizer: BaseEventsSummarizer;
    events: Event[];
    compactionInterval?: number;
    overlapSize?: number;
    appName?: string;
  }) {
    const app = new App({
      name: appName,
      rootAgent: new DummyAgent(),
      eventsCompactionConfig: createEventsCompactionConfig({
        summarizer,
        compactionInterval,
        overlapSize,
      }),
    });
    const session = createSession({
      id: `sess-${appName}`,
      appName,
      userId: 'user-1',
      events,
    });
    return {
      app,
      session,
      run: () =>
        collectCompactedEvents(runCompactionForSlidingWindow({app, session})),
    };
  }

  it('normalizes a custom summarizer result onto actions.compaction without adkCompactionMode', async () => {
    const customSummarizer = new RecordingSummarizer(async (events) =>
      createCompactedEvent({
        author: 'user',
        invocationId: 'custom-summary',
        startTime: events[0].timestamp,
        endTime: events[events.length - 1].timestamp,
        compactedContent: 'Custom summary text',
      }),
    );
    const {run} = createSlidingWindowHarness({
      summarizer: customSummarizer,
      events: [createUserEvent(10, 'inv-1', 'hello')],
      appName: 'customNormalizeApp',
    });

    const yielded = await run();

    expect(yielded).toHaveLength(1);
    expect(yielded[0]?.content).toBeUndefined();
    expect(yielded[0]?.customMetadata).toBeUndefined();
    expect(yielded[0]?.actions.compaction).toEqual({
      startTimestamp: 10,
      endTimestamp: 10,
      compactedContent: {role: 'model', parts: [{text: 'Custom summary text'}]},
    });
  });

  it('tracks prior actions.compaction summaries without isCompacted or content', async () => {
    const expectedCompacted = createSummaryEvent(2, 4, 'Summary 2 to 4');
    const summarizer = new RecordingSummarizer(async () => expectedCompacted);
    const {run} = createSlidingWindowHarness({
      summarizer,
      compactionInterval: 2,
      overlapSize: 1,
      appName: 'actionOnlyPriorApp',
      events: [
        createUserEvent(1, 'inv-1', 'e1'),
        createUserEvent(2, 'inv-2', 'e2'),
        createActionCompactionEvent(1, 2, 'Prior summary 1-2'),
        createUserEvent(3, 'inv-3', 'e3'),
        createUserEvent(4, 'inv-4', 'e4'),
      ],
    });

    const yielded = await run();

    expect(yielded).toEqual([expectedCompacted]);
    expect(
      summarizer.calls[0]?.events.map((event) => event.invocationId),
    ).toEqual(['inv-2', 'inv-3', 'inv-4']);
    expect(summarizer.calls[0]?.events.some(isCompactionEvent)).toBe(false);
  });

  it('defaults missing custom summarizer bounds to summarized event timestamps without superseding earlier ranges', async () => {
    const missingStartSummarizer = new RecordingSummarizer(async () =>
      createCompactedEvent({
        author: 'user',
        invocationId: 'missing-start-summary',
        endTime: 50,
        compactedContent: 'Window summary 25-50',
      }),
    );
    const {session, run} = createSlidingWindowHarness({
      summarizer: missingStartSummarizer,
      compactionInterval: 2,
      appName: 'missingStartApp',
      events: [
        createUserEvent(1, 'inv-1', 'e1'),
        createUserEvent(20, 'inv-2', 'e2'),
        createActionCompactionEvent(1, 20, 'Earlier summary 1-20'),
        createUserEvent(25, 'inv-3', 'e3'),
        createUserEvent(50, 'inv-4', 'e4'),
      ],
    });

    const yielded = await run();

    expect(yielded).toHaveLength(1);
    const expectedCompaction: EventCompaction = {
      startTimestamp: 25,
      endTimestamp: 50,
      compactedContent: {
        role: 'model',
        parts: [{text: 'Window summary 25-50'}],
      },
    };
    expect(yielded[0]?.startTime).toBe(25);
    expect(yielded[0]?.endTime).toBe(50);
    expect(yielded[0]?.content).toBeUndefined();
    expect(yielded[0]?.actions.compaction).toEqual(expectedCompaction);

    session.events.push(yielded[0]);
    const active = applyCompactionRanges(session.events);
    expect(active.map((event) => event.invocationId)).toEqual([
      'action-compacted-1-20',
      'missing-start-summary',
    ]);
  });

  it('skips custom summarizer output when bounds and summarized event timestamps are missing', async () => {
    const missingStartSummarizer = new RecordingSummarizer(async () =>
      createCompactedEvent({
        author: 'user',
        invocationId: 'missing-start-summary',
        endTime: 50,
        compactedContent: 'Window summary 25-50',
      }),
    );
    const untimedEvent = JSON.parse(
      JSON.stringify({
        ...createUserEvent(10, 'inv-untimed', 'untimed'),
        timestamp: undefined,
      }),
    ) as Event;
    const {run} = createSlidingWindowHarness({
      summarizer: missingStartSummarizer,
      appName: 'untimedBoundsApp',
      events: [untimedEvent, createUserEvent(10, 'inv-untimed', 'timed')],
    });

    expect(await run()).toEqual([]);
    expect(missingStartSummarizer.calls).toHaveLength(1);
  });

  it.each([
    {
      label: 'legacy empty compactedContent without visible content',
      summary: createCompactedEvent({
        author: 'user',
        invocationId: 'empty-legacy-summary',
        startTime: 10,
        endTime: 20,
        compactedContent: '',
      }),
    },
    {
      label: 'actions.compaction with thought-only parts',
      summary: createCompactedEvent({
        author: 'user',
        invocationId: 'thought-only-action-summary',
        startTime: 10,
        endTime: 20,
        compactedContent: '',
        actions: createEventActions({
          compaction: {
            startTimestamp: 10,
            endTimestamp: 20,
            compactedContent: {
              role: 'model',
              parts: [{thought: true, text: 'reasoning only'}],
            },
          },
        }),
      }),
    },
  ])(
    'skips custom summarizer output with no visible summary parts ($label)',
    async ({summary}) => {
      const emptySummarizer = new RecordingSummarizer(async () => summary);
      const {run} = createSlidingWindowHarness({
        summarizer: emptySummarizer,
        appName: 'emptySummaryApp',
        events: [createUserEvent(10, 'inv-1', 'hello')],
      });

      expect(await run()).toEqual([]);
      expect(emptySummarizer.calls).toHaveLength(1);
    },
  );
});

describe('longestSelfContainedPrefix', () => {
  it('trims open tool calls and pending confirmation or auth requests', () => {
    const events: Event[] = [
      createUserEvent(1, 'inv-1', 'hi'),
      createCallEvent({timestamp: 2, invocationId: 'inv-1', callId: 'call-1'}),
      createResponseEvent({
        timestamp: 3,
        invocationId: 'inv-1',
        callId: 'call-1',
      }),
      createCallEvent({timestamp: 4, invocationId: 'inv-2', callId: 'call-2'}),
      createResponseEvent({
        timestamp: 5,
        invocationId: 'inv-2',
        callId: 'call-2',
        requestedToolConfirmations: {
          'call-2': new ToolConfirmation({hint: 'confirm', confirmed: false}),
        },
      }),
    ];

    expect(longestSelfContainedPrefix(events).map((e) => e.timestamp)).toEqual([
      1, 2, 3,
    ]);
  });

  it('recovers provably dead calls from older invocations while protecting long-running and answered calls', () => {
    const olderDeadCall = createCallEvent({
      timestamp: 1,
      invocationId: 'inv-1',
      callId: 'dead-call',
    });
    const olderHitlCall = createCallEvent({
      timestamp: 2,
      invocationId: 'inv-1',
      callId: 'dead-hitl',
      name: REQUEST_CONFIRMATION_FUNCTION_CALL_NAME,
      longRunningToolIds: ['dead-hitl'],
    });
    const healthyFollowup = createUserEvent(3, 'inv-2', 'next turn');
    const allEvents = [olderDeadCall, olderHitlCall, healthyFollowup];

    expect(
      longestSelfContainedPrefix(allEvents, {allEvents}).map(
        (e) => e.timestamp,
      ),
    ).toEqual([1, 2, 3]);

    const protectedLongRunning = createCallEvent({
      timestamp: 1,
      invocationId: 'inv-1',
      callId: 'lro-call',
      name: 'backgroundJob',
      longRunningToolIds: ['lro-call'],
    });
    const sessionWithLro = [protectedLongRunning, healthyFollowup];
    expect(
      longestSelfContainedPrefix(sessionWithLro, {allEvents: sessionWithLro}),
    ).toEqual([]);

    const callAnsweredLater = createCallEvent({
      timestamp: 1,
      invocationId: 'inv-1',
      callId: 'late-call',
    });
    const lateResponse = createResponseEvent({
      timestamp: 4,
      invocationId: 'inv-3',
      callId: 'late-call',
    });
    expect(
      longestSelfContainedPrefix([callAnsweredLater, healthyFollowup], {
        allEvents: [callAnsweredLater, healthyFollowup, lateResponse],
      }),
    ).toEqual([]);
  });
});

async function runContentRequestProcessor(
  events: Event[],
): Promise<LlmRequest> {
  const agent = new LlmAgent({
    name: 'testAgent',
    model: 'gemini-flash-latest',
  });
  const session = createSession({
    id: 'sess-contents',
    appName: 'contentsApp',
    userId: 'user-1',
    events,
  });
  const invocationContext = new InvocationContext({
    invocationId: 'inv-contents',
    agent,
    session,
    pluginManager: new PluginManager([]),
  });
  const llmRequest: LlmRequest = {
    contents: [],
    toolsDict: Object.create(null),
    liveConnectConfig: {},
  };
  for await (const _ of CONTENT_REQUEST_PROCESSOR.runAsync(
    invocationContext,
    llmRequest,
  )) {
    // Drain processor generator.
  }
  return llmRequest;
}

async function runUserTurns({
  runner,
  sessionId,
  messages,
  abortSignal,
}: {
  runner: InMemoryRunner;
  sessionId: string;
  messages: readonly string[];
  abortSignal?: AbortSignal;
}): Promise<Event[]> {
  const emitted: Event[] = [];
  for (const message of messages) {
    for await (const event of runner.runAsync({
      userId: 'user-1',
      sessionId,
      newMessage: {role: 'user', parts: [{text: message}]},
      abortSignal,
    })) {
      emitted.push(event);
    }
  }
  return emitted;
}

function createErrorObserverPlugin(
  name: string,
  observedErrors: Error[],
): BasePlugin {
  return new (class extends BasePlugin {
    constructor() {
      super(name);
    }

    override async onRunErrorCallback({
      error,
    }: {
      invocationContext: InvocationContext;
      error: Error;
    }): Promise<undefined> {
      observedErrors.push(error);
      return undefined;
    }
  })();
}

describe('range-based content assembly with compacted events', () => {
  async function extractContentTexts(events: Event[]): Promise<string[]> {
    const active = applyCompactionRanges(events);
    const directTexts = getContents(active, 'testAgent').map(
      (content) => content.parts?.[0]?.text ?? '',
    );

    const llmRequest = await runContentRequestProcessor(events);
    const processorTexts = llmRequest.contents.map(
      (content) => content.parts?.[0]?.text ?? '',
    );
    expect(processorTexts).toEqual(directTexts);
    return directTexts;
  }

  it('assembles multiple disjoint compactions while preserving intermediate and trailing events', async () => {
    const events: Event[] = [
      createUserEvent(1, 'inv-1', 'Event 1'),
      createUserEvent(2, 'inv-2', 'Event 2'),
      createUserEvent(3, 'inv-3', 'Event 3'),
      createUserEvent(4, 'inv-4', 'Event 4'),
      createSummaryEvent(1, 4, 'Summary 1-4'),
      createUserEvent(5, 'inv-5', 'Event 5'),
      createUserEvent(6, 'inv-6', 'Event 6'),
      createUserEvent(7, 'inv-7', 'Event 7'),
      createUserEvent(8, 'inv-8', 'Event 8'),
      createUserEvent(9, 'inv-9', 'Event 9'),
      createSummaryEvent(6, 9, 'Summary 6-9'),
      createUserEvent(10, 'inv-10', 'Event 10'),
    ];

    expect(await extractContentTexts(events)).toEqual([
      'Summary 1-4',
      'Event 5',
      'Summary 6-9',
      'Event 10',
    ]);
  });

  it('returns all events unchanged when there are no compactions', async () => {
    const events: Event[] = [
      createUserEvent(1, 'inv-1', 'Event 1'),
      createUserEvent(2, 'inv-2', 'Event 2'),
      createUserEvent(3, 'inv-3', 'Event 3'),
    ];

    expect(await extractContentTexts(events)).toEqual([
      'Event 1',
      'Event 2',
      'Event 3',
    ]);
  });

  it('handles a single compaction at the start of the session', async () => {
    const events: Event[] = [
      createUserEvent(1, 'inv-1', 'Event 1'),
      createUserEvent(2, 'inv-2', 'Event 2'),
      createSummaryEvent(1, 2, 'Summary 1-2'),
      createUserEvent(3, 'inv-3', 'Event 3'),
    ];

    expect(await extractContentTexts(events)).toEqual([
      'Summary 1-2',
      'Event 3',
    ]);
  });

  it('handles back-to-back compactions followed by uncompacted events', async () => {
    const events: Event[] = [
      createUserEvent(1, 'inv-1', 'Event 1'),
      createUserEvent(2, 'inv-2', 'Event 2'),
      createSummaryEvent(1, 2, 'Summary 1-2'),
      createUserEvent(3, 'inv-3', 'Event 3'),
      createUserEvent(4, 'inv-4', 'Event 4'),
      createSummaryEvent(3, 4, 'Summary 3-4'),
      createUserEvent(5, 'inv-5', 'Event 5'),
    ];

    expect(await extractContentTexts(events)).toEqual([
      'Summary 1-2',
      'Summary 3-4',
      'Event 5',
    ]);
  });

  it('preserves earlier raw events when compaction covers only the end of the session', async () => {
    const events: Event[] = [
      createUserEvent(1, 'inv-1', 'Event 1'),
      createUserEvent(2, 'inv-2', 'Event 2'),
      createUserEvent(3, 'inv-3', 'Event 3'),
      createSummaryEvent(2, 3, 'Summary 2-3'),
    ];

    expect(await extractContentTexts(events)).toEqual([
      'Event 1',
      'Summary 2-3',
    ]);
  });

  it('handles a compacted event at the beginning with no earlier raw events', async () => {
    const events: Event[] = [
      createSummaryEvent(1, 2, 'Summary 1-2'),
      createUserEvent(3, 'inv-3', 'Event 3'),
      createUserEvent(4, 'inv-4', 'Event 4'),
    ];

    expect(await extractContentTexts(events)).toEqual([
      'Summary 1-2',
      'Event 3',
      'Event 4',
    ]);
  });

  it('assembles legacy cumulative second compactions without duplicating earlier summaries or raw events', async () => {
    const c1 = createCompactedEvent({
      author: 'system',
      invocationId: 'legacy-c1',
      timestamp: 4.5,
      startTime: 1,
      endTime: 2,
      compactedContent: 'Legacy summary 1',
      content: {role: 'model', parts: [{text: 'Legacy summary 1'}]},
    });
    const c2 = createCompactedEvent({
      author: 'system',
      invocationId: 'legacy-c2',
      timestamp: 6.5,
      startTime: 4.5,
      endTime: 4,
      compactedContent: 'Legacy summary 2',
      content: {role: 'model', parts: [{text: 'Legacy summary 2'}]},
    });
    const events: Event[] = [
      createUserEvent(1, 'inv-1', 'Event 1'),
      createUserEvent(2, 'inv-2', 'Event 2'),
      createUserEvent(3, 'inv-3', 'Event 3'),
      createUserEvent(4, 'inv-4', 'Event 4'),
      c1,
      createUserEvent(5, 'inv-5', 'Event 5'),
      createUserEvent(6, 'inv-6', 'Event 6'),
      c2,
    ];

    expect(await extractContentTexts(events)).toEqual([
      '[Previous Context Summary]:\nLegacy summary 2',
      'Event 5',
      'Event 6',
    ]);
  });

  it('recovers compacted single and parallel long-running tool calls when final responses arrive later', async () => {
    const singleLroEvents: Event[] = [
      createUserEvent(1, 'inv-1', 'Start approval'),
      createCallEvent({
        timestamp: 2,
        invocationId: 'inv-1',
        callId: 'adk-1',
        name: 'requestApproval',
        author: 'testAgent',
        longRunningToolIds: ['adk-1'],
      }),
      createResponseEvent({
        timestamp: 3,
        invocationId: 'inv-1',
        callId: 'adk-1',
        name: 'requestApproval',
        author: 'testAgent',
      }),
      createSummaryEvent(1, 3, 'Turn 1 summary'),
      createEvent({
        invocationId: 'inv-2',
        author: 'user',
        timestamp: 4,
        content: {
          role: 'user',
          parts: [
            {
              functionResponse: {
                id: 'adk-1',
                name: 'requestApproval',
                response: {status: 'approved'},
              },
            },
          ],
        },
      }),
    ];

    const singleRequest = await runContentRequestProcessor(singleLroEvents);
    expect(singleRequest.contents).toHaveLength(3);
    expect(singleRequest.contents[0]).toEqual({
      role: 'model',
      parts: [{text: 'Turn 1 summary'}],
    });
    expect(singleRequest.contents[1]?.parts?.[0]?.functionCall?.name).toBe(
      'requestApproval',
    );
    expect(
      singleRequest.contents[2]?.parts?.[0]?.functionResponse?.response,
    ).toEqual({status: 'approved'});

    const parallelCallEvent = createEvent({
      invocationId: 'inv-1',
      author: 'testAgent',
      timestamp: 2,
      longRunningToolIds: ['lro-1'],
      content: {
        role: 'model',
        parts: [
          {functionCall: {id: 'fast-1', name: 'quickCheck', args: {}}},
          {functionCall: {id: 'lro-1', name: 'slowApproval', args: {}}},
        ],
      },
    });
    const parallelEvents: Event[] = [
      createUserEvent(1, 'inv-1', 'Run both tools'),
      parallelCallEvent,
      createResponseEvent({
        timestamp: 3,
        invocationId: 'inv-1',
        callId: 'fast-1',
        name: 'quickCheck',
        author: 'testAgent',
      }),
      createResponseEvent({
        timestamp: 4,
        invocationId: 'inv-1',
        callId: 'lro-1',
        name: 'slowApproval',
        author: 'testAgent',
      }),
      createSummaryEvent(1, 4, 'Parallel turn summary'),
      createEvent({
        invocationId: 'inv-2',
        author: 'user',
        timestamp: 5,
        content: {
          role: 'user',
          parts: [
            {
              functionResponse: {
                id: 'lro-1',
                name: 'slowApproval',
                response: {status: 'approved'},
              },
            },
          ],
        },
      }),
    ];

    const parallelRequest = await runContentRequestProcessor(parallelEvents);
    expect(parallelRequest.contents).toHaveLength(3);
    expect(
      parallelRequest.contents[1]?.parts?.map((p) => p.functionCall?.name),
    ).toEqual(['quickCheck', 'slowApproval']);
    expect(
      parallelRequest.contents[2]?.parts?.map((p) => ({
        name: p.functionResponse?.name,
        response: p.functionResponse?.response,
      })),
    ).toEqual([
      {name: 'quickCheck', response: {ok: true}},
      {name: 'slowApproval', response: {status: 'approved'}},
    ]);
  });
});

describe('InMemoryRunner sliding-window event compaction integration', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('appends a compacted event after compactionInterval turns and feeds it to the next prompt', async () => {
    let clock = 1000;
    vi.spyOn(Date, 'now').mockImplementation(() => ++clock);

    const llm = new ScriptedLlm([
      {content: {role: 'model', parts: [{text: 'Reply 1'}]}},
      {content: {role: 'model', parts: [{text: 'Reply 2'}]}},
      {content: {role: 'model', parts: [{text: 'Reply 3'}]}},
    ]);
    const summarizer = new RecordingSummarizer(async (events) =>
      createCompactedEvent({
        author: 'user',
        invocationId: 'compacted-turn-1-2',
        startTime: events[0].timestamp,
        endTime: events[events.length - 1].timestamp,
        compactedContent: 'Compact summary of turns 1 and 2',
        content: {
          role: 'model',
          parts: [{text: 'Compact summary of turns 1 and 2'}],
        },
      }),
    );
    const agent = new LlmAgent({name: 'compactAgent', model: llm});
    const app = new App({
      name: 'runnerCompactionApp',
      rootAgent: agent,
      eventsCompactionConfig: createEventsCompactionConfig({
        summarizer,
        compactionInterval: 2,
        overlapSize: 1,
      }),
    });
    const runner = new InMemoryRunner({app});
    const session = await runner.sessionService.createSession({
      appName: runner.appName,
      userId: 'user-1',
    });

    await runUserTurns({
      runner,
      sessionId: session.id,
      messages: ['Turn 1', 'Turn 2'],
    });

    expect(summarizer.calls).toHaveLength(1);
    const afterTurn2 = await runner.sessionService.getSession({
      appName: runner.appName,
      userId: 'user-1',
      sessionId: session.id,
    });
    const compactedEvents = afterTurn2?.events.filter(isCompactedEvent) ?? [];
    expect(compactedEvents).toHaveLength(1);
    expect(compactedEvents[0]?.compactedContent).toBe(
      'Compact summary of turns 1 and 2',
    );
    expect(compactedEvents[0]?.content).toBeUndefined();
    expect(compactedEvents[0]?.actions.compaction).toEqual({
      startTimestamp: summarizer.calls[0]?.events[0]?.timestamp,
      endTimestamp: summarizer.calls[0]?.events.at(-1)?.timestamp,
      compactedContent: {
        role: 'model',
        parts: [{text: 'Compact summary of turns 1 and 2'}],
      },
    });
    expect(compactedEvents[0]?.customMetadata).toBeUndefined();

    await runUserTurns({
      runner,
      sessionId: session.id,
      messages: ['Turn 3'],
    });

    expect(llm.requests[2]?.contents).toEqual([
      {role: 'model', parts: [{text: 'Compact summary of turns 1 and 2'}]},
      {role: 'user', parts: [{text: 'Turn 3'}]},
    ]);
  });

  it('allows beforeRunCallback to override invocationContext.eventsCompactionConfig', async () => {
    let clock = 2000;
    vi.spyOn(Date, 'now').mockImplementation(() => ++clock);

    const llm = new ScriptedLlm([
      {content: {role: 'model', parts: [{text: 'Reply 1'}]}},
    ]);
    const overrideSummarizer = new RecordingSummarizer(async (events) =>
      createCompactedEvent({
        author: 'user',
        invocationId: 'override-summary',
        startTime: events[0].timestamp,
        endTime: events[events.length - 1].timestamp,
        compactedContent: 'Override summary',
        content: {role: 'model', parts: [{text: 'Override summary'}]},
      }),
    );

    class OverrideCompactionPlugin extends BasePlugin {
      constructor() {
        super('overrideCompactionPlugin');
      }

      override async beforeRunCallback({
        invocationContext,
      }: {
        invocationContext: InvocationContext;
      }): Promise<undefined> {
        invocationContext.eventsCompactionConfig = {
          summarizer: overrideSummarizer,
          compactionInterval: 1,
          overlapSize: 0,
        };
        return undefined;
      }
    }

    const runner = new InMemoryRunner({
      agent: new LlmAgent({name: 'overrideAgent', model: llm}),
      plugins: [new OverrideCompactionPlugin()],
    });
    const session = await runner.sessionService.createSession({
      appName: runner.appName,
      userId: 'user-1',
    });

    await runUserTurns({runner, sessionId: session.id, messages: ['Hello']});

    expect(overrideSummarizer.calls).toHaveLength(1);
    const updated = await runner.sessionService.getSession({
      appName: runner.appName,
      userId: 'user-1',
      sessionId: session.id,
    });
    expect(updated?.events.filter(isCompactedEvent)).toHaveLength(1);
  });

  it('discards StaleSessionError when persisting a post-invocation compaction summary', async () => {
    let clock = 3000;
    vi.spyOn(Date, 'now').mockImplementation(() => ++clock);

    const infoSpy = vi.spyOn(logger, 'info').mockImplementation(() => {});
    const llm = new ScriptedLlm([
      {content: {role: 'model', parts: [{text: 'Reply 1'}]}},
    ]);
    const summarizer = new RecordingSummarizer(async (events) =>
      createCompactedEvent({
        author: 'user',
        invocationId: 'stale-summary',
        startTime: events[0].timestamp,
        endTime: events[events.length - 1].timestamp,
        compactedContent: 'Stale summary',
        content: {role: 'model', parts: [{text: 'Stale summary'}]},
      }),
    );
    const runner = new InMemoryRunner({
      agent: new LlmAgent({name: 'staleAgent', model: llm}),
      eventsCompactionConfig: createEventsCompactionConfig({
        summarizer,
        compactionInterval: 1,
        overlapSize: 0,
      }),
    });
    const session = await runner.sessionService.createSession({
      appName: runner.appName,
      userId: 'user-1',
    });

    const originalAppend = runner.sessionService.appendEvent.bind(
      runner.sessionService,
    );
    vi.spyOn(runner.sessionService, 'appendEvent').mockImplementation(
      async (req) => {
        if (isCompactedEvent(req.event)) {
          throw new StaleSessionError('session updated concurrently');
        }
        return originalAppend(req);
      },
    );

    const emitted = await runUserTurns({
      runner,
      sessionId: session.id,
      messages: ['Hello'],
    });

    expect(emitted).toHaveLength(1);
    expect(summarizer.calls).toHaveLength(1);
    expect(infoSpy).toHaveBeenCalledWith(
      'Skipping stale post-invocation compaction summary because the session changed concurrently.',
    );
  });

  it('skips post-invocation compaction when the caller closes the stream early', async () => {
    const llm = new ScriptedLlm([
      {content: {role: 'model', parts: [{text: 'Reply 1'}]}},
    ]);
    const summarizer = new RecordingSummarizer(async (events) =>
      createCompactedEvent({
        author: 'user',
        invocationId: 'unused-summary',
        startTime: events[0].timestamp,
        endTime: events[events.length - 1].timestamp,
        compactedContent: 'Should not run',
        content: {role: 'model', parts: [{text: 'Should not run'}]},
      }),
    );
    const runner = new InMemoryRunner({
      agent: new LlmAgent({name: 'earlyBreakAgent', model: llm}),
      eventsCompactionConfig: createEventsCompactionConfig({
        summarizer,
        compactionInterval: 1,
        overlapSize: 0,
      }),
    });
    const session = await runner.sessionService.createSession({
      appName: runner.appName,
      userId: 'user-1',
    });

    for await (const _ of runner.runAsync({
      userId: 'user-1',
      sessionId: session.id,
      newMessage: {role: 'user', parts: [{text: 'Hello'}]},
    })) {
      break;
    }

    expect(summarizer.calls).toHaveLength(0);
  });

  it('notifies onRunErrorCallback when post-invocation compaction throws a non-cancellation error', async () => {
    const observedErrors: Error[] = [];
    const runner = new InMemoryRunner({
      agent: new DummyAgent('nonLlmRoot'),
      plugins: [
        createErrorObserverPlugin('errorObserverPlugin', observedErrors),
      ],
      eventsCompactionConfig: createEventsCompactionConfig({
        compactionInterval: 1,
        overlapSize: 0,
      }),
    });
    const session = await runner.sessionService.createSession({
      appName: runner.appName,
      userId: 'user-1',
    });

    await expect(
      runUserTurns({runner, sessionId: session.id, messages: ['Hello']}),
    ).rejects.toThrow(
      'No LlmAgent model available for event compaction summarizer.',
    );

    expect(observedErrors).toHaveLength(1);
    expect(observedErrors[0]?.message).toBe(
      'No LlmAgent model available for event compaction summarizer.',
    );
  });

  it('does not notify onRunErrorCallback when post-invocation compaction is aborted', async () => {
    const observedErrors: Error[] = [];
    const controller = new AbortController();
    const cancelReason = new Error('aborted during compaction');
    const summarizer = new RecordingSummarizer(async () => {
      controller.abort(cancelReason);
      throw cancelReason;
    });
    const runner = new InMemoryRunner({
      agent: new LlmAgent({
        name: 'abortCompactionAgent',
        model: new ScriptedLlm([
          {content: {role: 'model', parts: [{text: 'Reply 1'}]}},
        ]),
      }),
      plugins: [
        createErrorObserverPlugin('abortObserverPlugin', observedErrors),
      ],
      eventsCompactionConfig: createEventsCompactionConfig({
        summarizer,
        compactionInterval: 1,
        overlapSize: 0,
      }),
    });
    const session = await runner.sessionService.createSession({
      appName: runner.appName,
      userId: 'user-1',
    });

    await expect(
      runUserTurns({
        runner,
        sessionId: session.id,
        messages: ['Hello'],
        abortSignal: controller.signal,
      }),
    ).rejects.toBe(cancelReason);

    expect(observedErrors).toHaveLength(0);
  });

  it('skips post-invocation compaction during runEphemeral even with compactionInterval 1', async () => {
    const summarizer = new RecordingSummarizer(async (events) =>
      createCompactedEvent({
        author: 'user',
        invocationId: 'ephemeral-summary',
        startTime: events[0].timestamp,
        endTime: events[events.length - 1].timestamp,
        compactedContent: 'Unused ephemeral summary',
        content: {role: 'model', parts: [{text: 'Unused ephemeral summary'}]},
      }),
    );
    const runner = new InMemoryRunner({
      agent: new LlmAgent({
        name: 'ephemeralAgent',
        model: new ScriptedLlm([
          {content: {role: 'model', parts: [{text: 'Ephemeral reply'}]}},
        ]),
      }),
      eventsCompactionConfig: createEventsCompactionConfig({
        summarizer,
        compactionInterval: 1,
        overlapSize: 0,
      }),
    });

    const emitted: Event[] = [];
    for await (const event of runner.runEphemeral({
      userId: 'user-1',
      newMessage: {role: 'user', parts: [{text: 'One-off prompt'}]},
    })) {
      emitted.push(event);
    }

    expect(emitted).toHaveLength(1);
    expect(summarizer.calls).toHaveLength(0);
  });
});
