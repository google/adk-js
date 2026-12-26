/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  BaseAgent,
  BaseSummarizer,
  CompactedEvent,
  Event,
  InvocationContext,
  PluginManager,
  Session,
  TokenBasedContextCompactor,
  createEvent,
  createEventActions,
  stringifyContent,
} from '@google/adk';
import {describe, expect, it} from 'vitest';
import {
  applyCompactionRanges,
  getCompactionEndTimestamp,
  getCompactionStartTimestamp,
  isCompactionEvent,
} from '../../src/context/compaction_utils.js';
import {
  createCompactedEvent,
  isCompactedEvent,
} from '../../src/events/compacted_event.js';

class MockSummarizer implements BaseSummarizer {
  async summarize(events: Event[]): Promise<CompactedEvent> {
    return {
      id: 'mock-id',
      invocationId: '',
      author: 'system',
      actions: {
        stateDelta: {},
        artifactDelta: {},
        requestedAuthConfigs: {},
        requestedToolConfirmations: {},
      },
      timestamp: Date.now(),
      isCompacted: true,
      startTime: events[0].timestamp,
      endTime: events[events.length - 1].timestamp,
      compactedContent: `Mock summary of ${events.length} events`,
      content: {
        role: 'model',
        parts: [{text: `Mock summary of ${events.length} events`}],
      },
    };
  }
}

let nextMockTimestamp = 1000;

function createMockEvent(
  id: string,
  tokenCount?: number,
  isFuncCall?: boolean,
  isFuncResp?: boolean,
  text?: string,
): Event {
  const event: Event = {
    id,
    author: 'user',
    timestamp: nextMockTimestamp++,
    content: {role: 'user', parts: []},
  } as unknown as Event;
  if (tokenCount !== undefined) {
    event.usageMetadata = {promptTokenCount: tokenCount};
  }
  if (isFuncCall) {
    event.content!.parts!.push({functionCall: {name: 'mock', args: {}}});
  }
  if (isFuncResp) {
    event.content!.parts!.push({
      functionResponse: {name: 'mock', response: {}},
    });
  }
  if (text !== undefined) {
    event.content!.parts!.push({text});
  }
  return event;
}

function createMockInvocationContext(events: Event[]): InvocationContext {
  const session = {
    id: 'test-session',
    events,
    appName: 'test-app',
    userId: 'test-user',
  } as unknown as Session;
  return new InvocationContext({
    invocationId: 'test-invocation',
    agent: {name: 'test-agent'} as BaseAgent,
    session,
    pluginManager: new PluginManager([]),
  });
}

function createRangeCompactionEvent(
  id: string,
  invocationId: string,
  startTimestamp: number,
  endTimestamp: number,
  text: string,
  timestamp = endTimestamp + 1,
): Event {
  return createEvent({
    id,
    invocationId,
    author: 'user',
    timestamp,
    actions: createEventActions({
      compaction: {
        startTimestamp,
        endTimestamp,
        compactedContent: {role: 'model', parts: [{text}]},
      },
    }),
  });
}

describe('TokenBasedContextCompactor', () => {
  it('does not summarize events from another isolation scope', async () => {
    const summarized: Event[][] = [];
    const summarizer: BaseSummarizer = {
      async summarize(events) {
        summarized.push(events);
        return {
          id: 'summary',
          invocationId: '',
          author: 'system',
          timestamp: Date.now(),
          isCompacted: true,
          startTime: events[0].timestamp,
          endTime: events[events.length - 1].timestamp,
          compactedContent: 'summary',
          content: {role: 'model', parts: [{text: 'summary'}]},
        } as CompactedEvent;
      },
    };
    const current = createMockEvent(
      'current',
      undefined,
      false,
      false,
      'current',
    );
    current.isolationScope = 'current';
    const current2 = createMockEvent(
      'current2',
      undefined,
      false,
      false,
      'current2',
    );
    current2.isolationScope = 'current';
    const peer = createMockEvent('peer', undefined, false, false, 'peer');
    peer.isolationScope = 'peer';
    const context = createMockInvocationContext([current, peer, current2]);
    context.isolationScope = 'current';
    const compactor = new TokenBasedContextCompactor({
      tokenThreshold: 0,
      eventRetentionSize: 1,
      summarizer,
    });

    await compactor.compact(context);

    expect(summarized).toHaveLength(1);
    expect(summarized[0]).toEqual([current]);
    expect(context.session.events.at(-1)?.isolationScope).toBe('current');
  });
  it('should not compact if event count is within retention size', async () => {
    const compactor = new TokenBasedContextCompactor({
      tokenThreshold: 10,
      eventRetentionSize: 3,
      summarizer: new MockSummarizer(),
    });

    const context = createMockInvocationContext([
      createMockEvent('1', 5),
      createMockEvent('2', 5),
      createMockEvent('3', 5),
    ]);

    expect(await compactor.shouldCompact(context)).toBe(false);

    await compactor.compact(context);
    expect(context.session.events.length).toBe(3);
  });

  it('should compact if token threshold exceeded and retention size met', async () => {
    const compactor = new TokenBasedContextCompactor({
      tokenThreshold: 10,
      eventRetentionSize: 2,
      summarizer: new MockSummarizer(),
    });

    // Latest observed prompt token count: 15 > 10. Length = 4 > 2.
    const context = createMockInvocationContext([
      createMockEvent('1', 5),
      createMockEvent('2', 8),
      createMockEvent('3', 12),
      createMockEvent('4', 15),
    ]);

    expect(await compactor.shouldCompact(context)).toBe(true);

    await compactor.compact(context);

    // Should append 1 compacted event and keep all 4 initial events.
    // Resulting length = 4 (initial) + 1 (compacted) = 5
    expect(context.session.events.length).toBe(5);
    const compacted = context.session.events[4];
    expect((compacted as unknown as {isCompacted: boolean}).isCompacted).toBe(
      true,
    );
    expect(
      (compacted as unknown as {compactedContent: string}).compactedContent,
    ).toBe('Mock summary of 2 events');
    expect(context.session.events[2].id).toBe('3');
    expect(context.session.events[3].id).toBe('4');
  });

  it('should not split tool call and responses', async () => {
    const compactor = new TokenBasedContextCompactor({
      tokenThreshold: 10,
      eventRetentionSize: 2,
      summarizer: new MockSummarizer(),
    });

    // Suppose we have 4 events. Retention = 2 implies events[2] and events[3] retained.
    // If events[2] is a response, and events[1] is the call, then events[1] should safely be retained too.
    const context = createMockInvocationContext([
      createMockEvent('0', 5), // text
      createMockEvent('1', 5, true, false), // call
      createMockEvent('2', 5, false, true), // response
      createMockEvent('3', 5), // text
    ]);

    await compactor.compact(context);

    // Initial split index would be 2. Since events[1] is a call and events[2] is a resp, it drops split index to 1.
    // So only events[0] is compacted, and the new CompactedEvent is appended.
    expect(context.session.events.length).toBe(5); // 4 initial + 1 compacted
    const compacted = context.session.events[4];
    expect((compacted as unknown as {isCompacted: boolean}).isCompacted).toBe(
      true,
    );
    expect(
      (compacted as unknown as {compactedContent: string}).compactedContent,
    ).toBe('Mock summary of 1 events');
    expect(context.session.events[1].id).toBe('1');
    expect(context.session.events[2].id).toBe('2');
    expect(context.session.events[3].id).toBe('3');
  });

  it('should use the latest prompt token count, not the sum across events', async () => {
    const compactor = new TokenBasedContextCompactor({
      tokenThreshold: 10,
      eventRetentionSize: 2,
      summarizer: new MockSummarizer(),
    });

    // Each event's promptTokenCount is the full request size of the call that
    // produced it, so summing re-counts history: 6 + 7 + 8 + 9 = 30 > 10, but
    // the actual latest request was only 9 tokens — must NOT compact.
    const context = createMockInvocationContext([
      createMockEvent('1', 6),
      createMockEvent('2', 7),
      createMockEvent('3', 8),
      createMockEvent('4', 9),
    ]);

    expect(await compactor.shouldCompact(context)).toBe(false);
  });

  it('uses the initial prompt token count of a resumed generation', async () => {
    const compactor = new TokenBasedContextCompactor({
      tokenThreshold: 10,
      eventRetentionSize: 2,
      summarizer: new MockSummarizer(),
    });
    const resumed = createMockEvent('3');
    resumed.usageMetadata = {promptTokenCount: 27, initialPromptTokenCount: 9};
    const context = createMockInvocationContext([
      createMockEvent('1', 6),
      createMockEvent('2', 7),
      resumed,
    ]);

    expect(await compactor.shouldCompact(context)).toBe(false);
  });

  it('should prefer the newest usage metadata over older events', async () => {
    const compactor = new TokenBasedContextCompactor({
      tokenThreshold: 10,
      eventRetentionSize: 2,
      summarizer: new MockSummarizer(),
    });

    // Newest event with metadata reads 4 (< 10); an older event reads 15.
    // The latest observation wins - must NOT compact.
    const context = createMockInvocationContext([
      createMockEvent('1', 15),
      createMockEvent('2', 4),
      createMockEvent('3'), // no usage metadata (e.g. user message)
      createMockEvent('4'),
    ]);

    expect(await compactor.shouldCompact(context)).toBe(false);
  });

  it('should fall back to a character estimate when no usage metadata exists', async () => {
    const compactor = new TokenBasedContextCompactor({
      tokenThreshold: 10,
      eventRetentionSize: 2,
      summarizer: new MockSummarizer(),
    });

    // No event has usageMetadata; text totals 80 chars -> ~20 tokens > 10.
    const bigText = 'x'.repeat(80);
    const overThreshold = createMockInvocationContext([
      createMockEvent('1', undefined, false, false, bigText),
      createMockEvent('2', undefined, false, false, 'hi'),
      createMockEvent('3', undefined, false, false, 'hi'),
      createMockEvent('4', undefined, false, false, 'hi'),
    ]);
    expect(await compactor.shouldCompact(overThreshold)).toBe(true);

    // Text totals 8 chars -> ~2 tokens < 10.
    const underThreshold = createMockInvocationContext([
      createMockEvent('1', undefined, false, false, 'hi'),
      createMockEvent('2', undefined, false, false, 'hi'),
      createMockEvent('3', undefined, false, false, 'hi'),
      createMockEvent('4', undefined, false, false, 'hi'),
    ]);
    expect(await compactor.shouldCompact(underThreshold)).toBe(false);
  });

  it('should not compact when no token count or estimate is available', async () => {
    const compactor = new TokenBasedContextCompactor({
      tokenThreshold: 10,
      eventRetentionSize: 2,
      summarizer: new MockSummarizer(),
    });

    // No usage metadata and no measurable content.
    const context = createMockInvocationContext([
      createMockEvent('1'),
      createMockEvent('2'),
      createMockEvent('3'),
      createMockEvent('4'),
    ]);

    expect(await compactor.shouldCompact(context)).toBe(false);
  });

  it('ignores summarizer usageMetadata on a CompactedEvent and falls back to estimating active events', async () => {
    const compactor = new TokenBasedContextCompactor({
      tokenThreshold: 100,
      eventRetentionSize: 1,
      summarizer: new MockSummarizer(),
    });

    const summaryEvent: CompactedEvent = {
      id: 'summary-1',
      invocationId: 'inv-summary',
      author: 'user',
      actions: {
        stateDelta: {},
        artifactDelta: {},
        requestedAuthConfigs: {},
        requestedToolConfirmations: {},
      },
      timestamp: 10,
      isCompacted: true,
      startTime: 1,
      endTime: 5,
      compactedContent: 'Short summary',
      content: {role: 'model', parts: [{text: 'Short summary'}]},
      usageMetadata: {promptTokenCount: 50000},
    };
    const e1 = createMockEvent('e1', undefined, false, false, 'hi');
    e1.timestamp = 20;
    const e2 = createMockEvent('e2', undefined, false, false, 'ok');
    e2.timestamp = 30;

    const context = createMockInvocationContext([summaryEvent, e1, e2]);

    expect(await compactor.shouldCompact(context)).toBe(false);
  });

  it('preserves earlier range summaries and intermediate raw events across token-based compaction', async () => {
    const summarizedBatches: Event[][] = [];
    const summarizer: BaseSummarizer = {
      async summarize(events: Event[]): Promise<CompactedEvent> {
        summarizedBatches.push([...events]);
        const firstEvent = events[0];
        const lastEvent = events[events.length - 1];
        const summaryText = events
          .map((event) => {
            if (event.actions?.compaction?.compactedContent?.parts?.length) {
              return event.actions.compaction.compactedContent.parts
                .map((part) => part.text ?? '')
                .join('');
            }
            return isCompactedEvent(event)
              ? event.compactedContent
              : stringifyContent(event);
          })
          .join(' | ');
        return createCompactedEvent({
          id: 'token-summary',
          author: 'system',
          timestamp: 100,
          startTime:
            getCompactionStartTimestamp(firstEvent) ?? firstEvent.timestamp,
          endTime: getCompactionEndTimestamp(lastEvent) ?? lastEvent.timestamp,
          compactedContent: summaryText,
          content: {role: 'model', parts: [{text: summaryText}]},
        });
      },
    };

    const earlierRaw = createEvent({
      id: 'raw-1',
      invocationId: 'inv-1',
      author: 'user',
      timestamp: 10,
      content: {role: 'user', parts: [{text: 'compacted earlier turn'}]},
    });
    const firstRangeSummary = createRangeCompactionEvent(
      'range-1',
      'inv-range-1',
      10,
      20,
      'earlier range context',
      21,
    );
    const intermediateRaw = createEvent({
      id: 'raw-mid',
      invocationId: 'inv-mid',
      author: 'user',
      timestamp: 25,
      content: {role: 'user', parts: [{text: 'intermediate raw context'}]},
    });
    const secondWindowRaw = createEvent({
      id: 'raw-2',
      invocationId: 'inv-2',
      author: 'user',
      timestamp: 30,
      content: {role: 'user', parts: [{text: 'compacted later turn'}]},
    });
    const secondRangeSummary = createRangeCompactionEvent(
      'range-2',
      'inv-range-2',
      30,
      40,
      'later range context',
      41,
    );
    const trailingRaw1 = createEvent({
      id: 'raw-tail-1',
      invocationId: 'inv-3',
      author: 'user',
      timestamp: 50,
      content: {role: 'user', parts: [{text: 'trailing turn 1'}]},
    });
    const trailingRaw2 = createEvent({
      id: 'raw-tail-2',
      invocationId: 'inv-4',
      author: 'model',
      timestamp: 60,
      content: {role: 'model', parts: [{text: 'trailing turn 2'}]},
      usageMetadata: {promptTokenCount: 500},
    });

    const context = createMockInvocationContext([
      earlierRaw,
      firstRangeSummary,
      intermediateRaw,
      secondWindowRaw,
      secondRangeSummary,
      trailingRaw1,
      trailingRaw2,
    ]);
    const compactor = new TokenBasedContextCompactor({
      tokenThreshold: 100,
      eventRetentionSize: 1,
      summarizer,
    });

    expect(await compactor.shouldCompact(context)).toBe(true);
    await compactor.compact(context);

    expect(summarizedBatches).toHaveLength(1);
    expect(summarizedBatches[0].map((event) => event.id)).toEqual([
      'range-1',
      'raw-mid',
      'range-2',
      'raw-tail-1',
    ]);

    const activeAfterCompaction = applyCompactionRanges(context.session.events);
    expect(activeAfterCompaction.map((event) => event.id)).toEqual([
      'token-summary',
      'raw-tail-2',
    ]);
    const newSummary = activeAfterCompaction[0];
    expect(isCompactedEvent(newSummary)).toBe(true);
    if (isCompactedEvent(newSummary)) {
      expect(newSummary.startTime).toBe(10);
      expect(newSummary.endTime).toBe(50);
      expect(newSummary.compactedContent).toContain('earlier range context');
      expect(newSummary.compactedContent).toContain('intermediate raw context');
      expect(newSummary.compactedContent).toContain('later range context');
      expect(newSummary.compactedContent).toContain('trailing turn 1');
    }
  });

  it('includes earlier range summaries when estimating prompt tokens without usageMetadata', async () => {
    const firstRangeSummary = createRangeCompactionEvent(
      'range-1',
      'inv-range-1',
      10,
      20,
      'x'.repeat(200),
      21,
    );
    const secondRangeSummary = createRangeCompactionEvent(
      'range-2',
      'inv-range-2',
      30,
      40,
      'ok',
      41,
    );
    const raw1 = createEvent({
      id: 'raw-1',
      invocationId: 'inv-3',
      author: 'user',
      timestamp: 50,
      content: {role: 'user', parts: [{text: 'hi'}]},
    });
    const raw2 = createEvent({
      id: 'raw-2',
      invocationId: 'inv-4',
      author: 'model',
      timestamp: 60,
      content: {role: 'model', parts: [{text: 'hi'}]},
    });

    const context = createMockInvocationContext([
      firstRangeSummary,
      secondRangeSummary,
      raw1,
      raw2,
    ]);
    const compactor = new TokenBasedContextCompactor({
      tokenThreshold: 20,
      eventRetentionSize: 1,
      summarizer: new MockSummarizer(),
    });

    expect(await compactor.shouldCompact(context)).toBe(true);
  });

  it('stops usageMetadata lookback at actions.compaction events', async () => {
    const actionCompaction = createRangeCompactionEvent(
      'action-summary',
      'inv-summary',
      2,
      5,
      'Short summary',
      10,
    );
    actionCompaction.usageMetadata = {promptTokenCount: 50000};

    const rawBefore = createMockEvent('raw-0', 9000, false, false, 'hi');
    rawBefore.timestamp = 1;
    const rawCovered = createMockEvent('raw-covered', 9000, false, false, 'c');
    rawCovered.timestamp = 3;
    const raw2 = createMockEvent('raw-2', undefined, false, false, 'ok');
    raw2.timestamp = 20;
    const raw3 = createMockEvent('raw-3', undefined, false, false, 'done');
    raw3.timestamp = 30;

    const lookbackContext = createMockInvocationContext([
      rawBefore,
      rawCovered,
      actionCompaction,
      raw2,
      raw3,
    ]);
    const lookbackCompactor = new TokenBasedContextCompactor({
      tokenThreshold: 100,
      eventRetentionSize: 1,
      summarizer: new MockSummarizer(),
    });

    expect(isCompactionEvent(actionCompaction)).toBe(true);
    expect(await lookbackCompactor.shouldCompact(lookbackContext)).toBe(false);
  });

  it('excludes actions.compaction events from rawEvents when checking eventRetentionSize', async () => {
    const actionCompaction = createRangeCompactionEvent(
      'action-summary',
      'inv-summary',
      2,
      5,
      'Short summary',
      10,
    );
    const rawWithUsage = createMockEvent('raw-2', 50000, false, false, 'ok');
    rawWithUsage.timestamp = 20;
    const raw3 = createMockEvent('raw-3', undefined, false, false, 'done');
    raw3.timestamp = 30;

    const retentionContext = createMockInvocationContext([
      actionCompaction,
      rawWithUsage,
      raw3,
    ]);
    const retentionCompactor = new TokenBasedContextCompactor({
      tokenThreshold: 100,
      eventRetentionSize: 2,
      summarizer: new MockSummarizer(),
    });

    expect(await retentionCompactor.shouldCompact(retentionContext)).toBe(
      false,
    );
  });

  it('moves the compaction boundary earlier so retained events sharing a millisecond remain active', async () => {
    const compactor = new TokenBasedContextCompactor({
      tokenThreshold: 10,
      eventRetentionSize: 2,
      summarizer: new MockSummarizer(),
    });

    const e1 = createMockEvent('1', 5, false, false, 'first');
    e1.timestamp = 100;
    const e2 = createMockEvent('2', 8, false, false, 'second');
    e2.timestamp = 101;
    const e3 = createMockEvent('3', 12, false, false, 'third');
    e3.timestamp = 101;
    const e4 = createMockEvent('4', 15, false, false, 'fourth');
    e4.timestamp = 102;

    const context = createMockInvocationContext([e1, e2, e3, e4]);
    expect(await compactor.shouldCompact(context)).toBe(true);

    await compactor.compact(context);

    const active = applyCompactionRanges(context.session.events);
    expect(active.map((e) => e.id)).toEqual(['mock-id', '2', '3', '4']);
  });

  it('skips compaction when all raw events share the same millisecond', async () => {
    const compactor = new TokenBasedContextCompactor({
      tokenThreshold: 10,
      eventRetentionSize: 2,
      summarizer: new MockSummarizer(),
    });

    const events = [
      createMockEvent('1', 5, false, false, 'a'),
      createMockEvent('2', 8, false, false, 'b'),
      createMockEvent('3', 12, false, false, 'c'),
      createMockEvent('4', 15, false, false, 'd'),
    ];
    for (const event of events) {
      event.timestamp = 500;
    }

    const context = createMockInvocationContext(events);
    expect(await compactor.shouldCompact(context)).toBe(false);

    await compactor.compact(context);
    expect(context.session.events.map((e) => e.id)).toEqual([
      '1',
      '2',
      '3',
      '4',
    ]);
  });
});
