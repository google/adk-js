/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {describe, expect, it} from 'vitest';

import {
  applyCompactionRanges,
  calculateRetainStartIndex,
  getActiveEvents,
  getCompactionEndTimestamp,
  getCompactionRanges,
  getCompactionStartTimestamp,
  hasVisibleCompactedParts,
  isCompactionEvent,
  isEventCompaction,
} from '../../src/context/compaction_utils.js';
import {
  type CompactedEvent,
  createCompactedEvent,
} from '../../src/events/compacted_event.js';
import {createEvent, Event} from '../../src/events/event.js';
import {
  createEventActions,
  type EventCompaction,
} from '../../src/events/event_actions.js';

type Tags = Pick<Event, 'branch' | 'isolationScope'> & {timestamp?: number};

let nextEventTimestamp = 1;

function text(id: string, tags: Tags = {}): Event {
  return createEvent({
    id,
    author: 'user',
    timestamp: nextEventTimestamp++,
    content: {role: 'user', parts: [{text: id}]},
    ...tags,
  });
}

function call(
  id: string,
  callIds: Array<string | undefined> = ['c'],
  tags: Tags = {},
): Event {
  return createEvent({
    id,
    author: 'agent',
    timestamp: nextEventTimestamp++,
    content: {
      role: 'model',
      parts: callIds.map((callId) => ({
        functionCall: {id: callId, name: 'work', args: {}},
      })),
    },
    ...tags,
  });
}

function response(
  id: string,
  responseIds: Array<string | undefined> = ['c'],
  tags: Tags = {},
): Event {
  return createEvent({
    id,
    author: 'user',
    timestamp: nextEventTimestamp++,
    content: {
      role: 'user',
      parts: responseIds.map((responseId) => ({
        functionResponse: {
          id: responseId,
          name: 'work',
          response: {result: `result-${responseId}`},
        },
      })),
    },
    ...tags,
  });
}

function state(id: string, tags: Tags = {}): Event {
  return createEvent({
    id,
    author: 'agent',
    timestamp: nextEventTimestamp++,
    actions: {stateDelta: {audit: true}},
    ...tags,
  });
}

describe('calculateRetainStartIndex', () => {
  it('keeps an id-less adjacent call and response together', () => {
    expect(
      calculateRetainStartIndex(
        [
          text('old'),
          call('call', [undefined]),
          response('response', [undefined]),
        ],
        1,
      ),
    ).toBe(1);
  });

  it('retains a call separated from its response by a state event', () => {
    expect(
      calculateRetainStartIndex(
        [text('old'), call('call'), state('state'), response('response')],
        1,
      ),
    ).toBe(1);
  });

  it('retains a sub-agent call answered by an unbranched user response', () => {
    // A sub-agent call carries the sub-agent branch, while the runner appends
    // user messages without a branch. The content builder pairs them by ID
    // after filtering, so compaction must retain the call.
    expect(
      calculateRetainStartIndex(
        [
          text('old'),
          call('call', ['c'], {branch: 'root.sub'}),
          state('state'),
          response('response', ['c']),
        ],
        1,
      ),
    ).toBe(1);
  });

  it('retains an untagged call whose response carries the caller scope', () => {
    // Regression for the review finding: the content builder sees both events
    // (untagged events are shared history) and pairs them by ID. Keying the
    // match on the scope used to summarize the call away and make the builder
    // throw `No function call event found`.
    expect(
      calculateRetainStartIndex(
        [
          text('old'),
          call('call'),
          state('state'),
          response('response', ['c'], {isolationScope: 'current'}),
        ],
        1,
      ),
    ).toBe(1);
  });

  it('retains all calls from a multi-call event across a state event', () => {
    expect(
      calculateRetainStartIndex(
        [
          text('old'),
          call('calls', ['a', 'b']),
          state('state'),
          response('responses', ['a', 'b']),
        ],
        1,
      ),
    ).toBe(1);
  });

  it('follows chained dependencies exposed by extending the retained tail', () => {
    // Retaining response-b's call (call-b) exposes response-a, whose own call
    // is call-a. The shrinking loop bound must follow that chain.
    expect(
      calculateRetainStartIndex(
        [
          text('old'),
          call('call-a', ['a']),
          call('call-b', ['b']),
          response('response-a', ['a']),
          state('state'),
          response('response-b', ['b']),
        ],
        1,
      ),
    ).toBe(1);
  });

  it('does not match an orphan response to a future call', () => {
    expect(
      calculateRetainStartIndex(
        [
          text('old'),
          response('response'),
          state('state'),
          call('future-call'),
        ],
        3,
      ),
    ).toBe(1);
  });

  it('uses the nearest preceding call when an ID is reused', () => {
    expect(
      calculateRetainStartIndex(
        [
          call('old-call'),
          state('state-a'),
          call('new-call'),
          state('state-b'),
          response('response'),
        ],
        1,
      ),
    ).toBe(2);
  });

  it('does not let a future reuse of the ID shadow the preceding call', () => {
    expect(
      calculateRetainStartIndex(
        [
          text('old'),
          call('original-call'),
          state('state'),
          response('response'),
          call('later-call'),
        ],
        2,
      ),
    ).toBe(1);
  });

  it('moves the split earlier when the boundary shares a millisecond with a retained event', () => {
    expect(
      calculateRetainStartIndex(
        [
          text('e1', {timestamp: 100}),
          text('e2', {timestamp: 101}),
          text('e3', {timestamp: 101}),
          text('e4', {timestamp: 102}),
        ],
        2,
      ),
    ).toBe(1);
  });

  it('returns 0 when every event shares the same millisecond', () => {
    expect(
      calculateRetainStartIndex(
        [
          text('e1', {timestamp: 100}),
          text('e2', {timestamp: 100}),
          text('e3', {timestamp: 100}),
        ],
        1,
      ),
    ).toBe(0);
  });

  it('re-checks tool call dependencies exposed after backing up across a timestamp tie', () => {
    // Initial split at index 3 (e4 @ 102) backs up across the 102 tie to index 1
    // (state + response @ 102), which exposes response(c1) whose call is at index 0.
    expect(
      calculateRetainStartIndex(
        [
          call('c1', ['c1'], {timestamp: 100}),
          state('s1', {timestamp: 102}),
          response('r1', ['c1'], {timestamp: 102}),
          text('e4', {timestamp: 102}),
        ],
        1,
      ),
    ).toBe(0);

    // Chained multi-pass: backing up over a 103 tie exposes response(c1) -> pulls
    // in call(c1) @ 101 -> which ties with e2 @ 101 -> stops cleanly after e1 @ 100.
    expect(
      calculateRetainStartIndex(
        [
          text('e1', {timestamp: 100}),
          text('e2', {timestamp: 101}),
          call('c1', ['c1'], {timestamp: 101}),
          state('s1', {timestamp: 102}),
          response('r1', ['c1'], {timestamp: 103}),
          text('e5', {timestamp: 103}),
        ],
        1,
      ),
    ).toBe(1);
  });

  it('moves the split earlier when a backwards clock step places a retained event at or before the boundary', () => {
    expect(
      calculateRetainStartIndex(
        [
          text('e1', {timestamp: 100}),
          text('e2', {timestamp: 105}),
          text('e3', {timestamp: 102}),
          text('e4', {timestamp: 101}),
        ],
        1,
      ),
    ).toBe(1);
  });

  it('moves the split earlier when a backwards clock step occurs earlier in the compacted prefix', () => {
    expect(
      calculateRetainStartIndex(
        [
          text('e1', {timestamp: 10}),
          text('e2', {timestamp: 200}),
          text('e3', {timestamp: 50}),
          text('e4', {timestamp: 150}),
        ],
        1,
      ),
    ).toBe(1);

    expect(
      calculateRetainStartIndex(
        [
          text('e1', {timestamp: 200}),
          text('e2', {timestamp: 50}),
          text('e3', {timestamp: 100}),
        ],
        1,
      ),
    ).toBe(0);
  });

  it('handles edge-case eventRetentionSize values cleanly', () => {
    const events = [
      text('e1', {timestamp: 100}),
      text('e2', {timestamp: 101}),
      text('e3', {timestamp: 102}),
    ];

    expect(calculateRetainStartIndex(events, 0)).toBe(3);
    expect(calculateRetainStartIndex(events, -2)).toBe(3);
    expect(calculateRetainStartIndex(events, Number.NaN)).toBe(0);
    expect(calculateRetainStartIndex(events, 3)).toBe(0);
    expect(calculateRetainStartIndex(events, 5)).toBe(0);
    expect(calculateRetainStartIndex(events, 1.5)).toBe(1);
  });
});

function timedEvent(id: string, timestamp: number, tags: Tags = {}): Event {
  const event = createEvent({
    id,
    author: 'user',
    content: {role: 'user', parts: [{text: id}]},
    ...tags,
  });
  event.timestamp = timestamp;
  return event;
}

function compactedRange(
  id: string,
  startTime: number,
  endTime: number,
  tags: Tags = {},
): Event {
  const event = createEvent({
    id,
    author: 'user',
    timestamp: endTime,
    actions: createEventActions({
      compaction: {
        startTimestamp: startTime,
        endTimestamp: endTime,
        compactedContent: {role: 'model', parts: [{text: id}]},
      },
    }),
    ...tags,
  });
  event.timestamp = endTime;
  return event;
}

function legacyCompacted(
  id: string,
  startTime: number,
  endTime: number,
  timestamp: number,
  tags: Tags = {},
): CompactedEvent {
  return createCompactedEvent({
    id,
    author: 'system',
    timestamp,
    startTime,
    endTime,
    compactedContent: id,
    ...tags,
  });
}

describe('getCompactionRanges and applyCompactionRanges', () => {
  it('keeps disjoint and partially overlapping ranges while dropping subsumed ranges', () => {
    const events: Event[] = [
      timedEvent('e1', 1),
      timedEvent('e2', 2),
      compactedRange('c-subsumed', 1, 2),
      timedEvent('e3', 3),
      compactedRange('c-wide', 1, 3),
      timedEvent('e4', 4),
      compactedRange('c-overlap', 2, 4),
      timedEvent('e5', 5),
      timedEvent('e6', 6),
      compactedRange('c-disjoint', 6, 6),
    ];

    expect(getCompactionRanges(events)).toEqual([
      {index: 4, startTime: 1, endTime: 3},
      {index: 6, startTime: 2, endTime: 4},
      {index: 9, startTime: 6, endTime: 6},
    ]);

    expect(applyCompactionRanges(events).map((event) => event.id)).toEqual([
      'c-wide',
      'c-overlap',
      'e5',
      'c-disjoint',
    ]);
  });

  it('keeps the latest compacted event when two ranges have identical bounds', () => {
    const events: Event[] = [
      timedEvent('e1', 1),
      timedEvent('e2', 2),
      compactedRange('c-first', 1, 2),
      compactedRange('c-second', 1, 2),
      timedEvent('e3', 3),
    ];

    expect(applyCompactionRanges(events).map((event) => event.id)).toEqual([
      'c-second',
      'e3',
    ]);
  });

  it('orders out-of-order compacted summaries by endTime and preserves earlier uncompacted events', () => {
    const events: Event[] = [
      timedEvent('e1', 1),
      timedEvent('e2', 2),
      timedEvent('e3', 3),
      timedEvent('e4', 4),
      compactedRange('c-mid', 2, 3),
    ];

    expect(applyCompactionRanges(events).map((event) => event.id)).toEqual([
      'e1',
      'c-mid',
      'e4',
    ]);
  });

  it('handles zero timestamps and NaN compaction bounds safely', () => {
    const events: Event[] = [
      timedEvent('e0', 0),
      compactedRange('c-zero', 0, 0),
      timedEvent('e1', 1),
      compactedRange('c-nan', Number.NaN, 2),
    ];

    expect(getCompactionRanges(events)).toEqual([
      {index: 1, startTime: 0, endTime: 0},
      {index: 3, startTime: Number.NaN, endTime: 2},
    ]);
    expect(applyCompactionRanges(events).map((event) => event.id)).toEqual([
      'c-zero',
      'e1',
      'c-nan',
    ]);
  });

  it('filters compacted and raw events by isolationScope', () => {
    const events: Event[] = [
      timedEvent('shared-1', 1),
      timedEvent('peer-2', 2, {isolationScope: 'peer'}),
      compactedRange('peer-compacted', 1, 2, {isolationScope: 'peer'}),
      timedEvent('current-3', 3, {isolationScope: 'current'}),
    ];

    expect(
      applyCompactionRanges(events, 'current').map((event) => event.id),
    ).toEqual(['shared-1', 'current-3']);
  });

  it('preserves the single-latest-compacted contract on getActiveEvents', () => {
    const events: Event[] = [
      timedEvent('e1', 1),
      compactedRange('c-first', 1, 2),
      timedEvent('e3', 3),
      compactedRange('c-second', 3, 4),
      timedEvent('e5', 5),
    ];

    expect(getActiveEvents(events).map((event) => event.id)).toEqual([
      'c-second',
      'e5',
    ]);
  });

  it('keeps backward compatibility for legacy cumulative second compactions', () => {
    const invertedLegacyEvents: Event[] = [
      timedEvent('e1', 1),
      timedEvent('e2', 2),
      timedEvent('e3', 3),
      timedEvent('e4', 4),
      legacyCompacted('c1', 1, 2, 4.5),
      timedEvent('e5', 5),
      timedEvent('e6', 6),
      legacyCompacted('c2', 4.5, 4, 6.5),
    ];

    expect(
      applyCompactionRanges(invertedLegacyEvents).map((event) => event.id),
    ).toEqual(['c2', 'e5', 'e6']);

    const gapLegacyEvents: Event[] = [
      timedEvent('e1', 1),
      timedEvent('e2', 2),
      timedEvent('e3', 3),
      timedEvent('e4', 4),
      legacyCompacted('c1', 1, 2, 4.5),
      timedEvent('e5', 5),
      timedEvent('e6', 6),
      timedEvent('e7', 7),
      legacyCompacted('c2', 4.5, 5, 7.5),
    ];

    expect(
      applyCompactionRanges(gapLegacyEvents).map((event) => event.id),
    ).toEqual(['c2', 'e6', 'e7']);
  });

  it('prevents unscoped summaries from eliding scoped events or subsuming scoped summaries', () => {
    const eventsWithScopedTurn: Event[] = [
      timedEvent('shared-1', 1),
      timedEvent('private-turn', 2, {isolationScope: 'worker-a'}),
      timedEvent('shared-2', 3),
      compactedRange('unscoped-summary', 1, 3),
      timedEvent('private-next', 5, {isolationScope: 'worker-a'}),
    ];

    expect(
      applyCompactionRanges(eventsWithScopedTurn, 'worker-a').map(
        (event) => event.id,
      ),
    ).toEqual(['private-turn', 'unscoped-summary', 'private-next']);

    const eventsWithNestedSummaries: Event[] = [
      timedEvent('shared-1', 1),
      timedEvent('private-2', 2, {isolationScope: 'worker-a'}),
      compactedRange('scoped-summary', 2, 4, {isolationScope: 'worker-a'}),
      timedEvent('shared-5', 5),
      compactedRange('unscoped-wide', 1, 5),
    ];

    expect(
      applyCompactionRanges(eventsWithNestedSummaries, 'worker-a').map(
        (event) => event.id,
      ),
    ).toEqual(['scoped-summary', 'unscoped-wide']);

    const eventsWithWideScopedSummary: Event[] = [
      timedEvent('shared-1', 1),
      timedEvent('private-2', 2, {isolationScope: 'worker-a'}),
      compactedRange('unscoped-narrow', 1, 2),
      timedEvent('shared-3', 3),
      compactedRange('scoped-wide', 1, 3, {isolationScope: 'worker-a'}),
      timedEvent('private-4', 4, {isolationScope: 'worker-a'}),
    ];

    expect(
      applyCompactionRanges(eventsWithWideScopedSummary, 'worker-a').map(
        (event) => event.id,
      ),
    ).toEqual(['scoped-wide', 'private-4']);
  });

  it('recovers compacted function calls and parallel sibling responses for surviving responses', () => {
    const callSingle = call('call-lro', ['adk-1']);
    callSingle.timestamp = 2;
    const pendingSingle = response('resp-pending', ['adk-1']);
    pendingSingle.timestamp = 3;
    const finalSingle = response('resp-final', ['adk-1']);
    finalSingle.timestamp = 6;

    const singleEvents: Event[] = [
      timedEvent('u1', 1),
      callSingle,
      pendingSingle,
      compactedRange('c1', 1, 4),
      finalSingle,
    ];

    expect(
      applyCompactionRanges(singleEvents).map((event) => event.id),
    ).toEqual(['c1', 'call-lro', 'resp-final']);

    const callParallel = call('call-parallel', ['fast-1', 'lro-1']);
    callParallel.timestamp = 2;
    const respFast = response('resp-fast', ['fast-1']);
    respFast.timestamp = 3;
    const respLroPending = response('resp-lro-pending', ['lro-1']);
    respLroPending.timestamp = 4;
    const respLroFinal = response('resp-lro-final', ['lro-1']);
    respLroFinal.timestamp = 7;

    const parallelEvents: Event[] = [
      timedEvent('u1', 1),
      callParallel,
      respFast,
      respLroPending,
      compactedRange('c1', 1, 5),
      respLroFinal,
    ];

    expect(
      applyCompactionRanges(parallelEvents).map((event) => event.id),
    ).toEqual(['c1', 'call-parallel', 'resp-fast', 'resp-lro-final']);
  });

  it('resolves reused function call IDs to the latest preceding call in source order', () => {
    const firstCall = call('call-first', ['dup-1']);
    firstCall.timestamp = 1;
    const firstResp = response('resp-first', ['dup-1']);
    firstResp.timestamp = 2;
    const secondCall = call('call-second', ['dup-1']);
    secondCall.timestamp = 3;
    const secondPending = response('resp-second-pending', ['dup-1']);
    secondPending.timestamp = 4;
    const secondFinal = response('resp-second-final', ['dup-1']);
    secondFinal.timestamp = 6;

    const reuseLaterEvents: Event[] = [
      firstCall,
      firstResp,
      compactedRange('c1', 1, 2),
      secondCall,
      secondPending,
      compactedRange('c2', 3, 4),
      secondFinal,
    ];

    expect(
      applyCompactionRanges(reuseLaterEvents).map((event) => event.id),
    ).toEqual(['c1', 'c2', 'call-second', 'resp-second-final']);

    const earlyCall = call('call-early', ['dup-2']);
    earlyCall.timestamp = 1;
    const survivingResp = response('resp-early', ['dup-2']);
    survivingResp.timestamp = 4;
    const laterSurvivingCall = call('call-later', ['dup-2']);
    laterSurvivingCall.timestamp = 5;

    const reuseAfterSurvivingResponse: Event[] = [
      earlyCall,
      compactedRange('c-early', 1, 2),
      survivingResp,
      laterSurvivingCall,
    ];

    expect(
      applyCompactionRanges(reuseAfterSurvivingResponse).map(
        (event) => event.id,
      ),
    ).toEqual(['c-early', 'call-early', 'resp-early', 'call-later']);
  });

  function createRawActionsWithCompaction(
    rawCompaction: unknown,
  ): Event['actions'] {
    return createEventActions({
      compaction: JSON.parse(JSON.stringify(rawCompaction)) as EventCompaction,
    });
  }

  it.each([
    {
      label: 'actions.compaction event',
      event: compactedRange('c-action', 0, 10),
      expectedIsCompaction: true,
      expectedStart: 0,
      expectedEnd: 10,
    },
    {
      label: 'legacy CompactedEvent',
      event: legacyCompacted('c-legacy', 5, 15, 20),
      expectedIsCompaction: true,
      expectedStart: 5,
      expectedEnd: 15,
    },
    {
      label: 'raw Event',
      event: timedEvent('raw', 25),
      expectedIsCompaction: false,
      expectedStart: undefined,
      expectedEnd: undefined,
    },
  ])(
    'extracts compaction status and bounds for $label',
    ({event, expectedIsCompaction, expectedStart, expectedEnd}) => {
      expect(isCompactionEvent(event)).toBe(expectedIsCompaction);
      expect(getCompactionStartTimestamp(event)).toBe(expectedStart);
      expect(getCompactionEndTimestamp(event)).toBe(expectedEnd);
    },
  );

  it.each([
    {
      label: 'missing compactedContent',
      rawCompaction: {startTimestamp: 1, endTimestamp: 2},
    },
    {
      label: 'non-numeric startTimestamp',
      rawCompaction: {
        startTimestamp: '1',
        endTimestamp: 2,
        compactedContent: {role: 'model', parts: [{text: 'bad'}]},
      },
    },
    {
      label: 'non-array compactedContent.parts',
      rawCompaction: {
        startTimestamp: 1,
        endTimestamp: 2,
        compactedContent: {role: 'model', parts: 'not-an-array'},
      },
    },
    {
      label: 'null entry in compactedContent.parts',
      rawCompaction: {
        startTimestamp: 1,
        endTimestamp: 2,
        compactedContent: {role: 'model', parts: [null, {text: 'ok'}]},
      },
    },
    {
      label: 'non-string compactedContent.role',
      rawCompaction: {
        startTimestamp: 1,
        endTimestamp: 2,
        compactedContent: {role: 123, parts: [{text: 'ok'}]},
      },
    },
  ])('skips malformed actions.compaction with $label', ({rawCompaction}) => {
    const malformedEvent = createEvent({
      id: 'c-malformed',
      author: 'user',
      timestamp: 5,
      actions: createRawActionsWithCompaction(rawCompaction),
    });
    const events = [timedEvent('e1', 1), malformedEvent];

    expect(isEventCompaction(malformedEvent.actions.compaction)).toBe(false);
    expect(getCompactionStartTimestamp(malformedEvent)).toBeUndefined();
    expect(getCompactionEndTimestamp(malformedEvent)).toBeUndefined();
    expect(getCompactionRanges(events)).toEqual([]);
    expect(applyCompactionRanges(events).map((e) => e.id)).toEqual(['e1']);
    expect(getActiveEvents(events).map((e) => e.id)).toEqual(['e1']);
  });

  it('skips a trailing malformed actions.compaction event on getActiveEvents', () => {
    const malformedTrailing = createEvent({
      id: 'c-malformed-trailing',
      author: 'user',
      timestamp: 4,
      actions: createRawActionsWithCompaction({
        startTimestamp: 3,
        endTimestamp: 4,
        compactedContent: {role: 'model', parts: 'not-an-array'},
      }),
    });
    const events = [
      timedEvent('e1', 1),
      compactedRange('c-valid', 1, 2),
      timedEvent('e2', 3),
      malformedTrailing,
    ];

    expect(getActiveEvents(events).map((e) => e.id)).toEqual(['c-valid', 'e2']);
  });

  it('combines legacy cumulative summaries and actions.compaction range summaries', () => {
    const mixedHistory = [
      timedEvent('e1', 1),
      timedEvent('e2', 2),
      legacyCompacted('c-legacy', 1, 2, 2.5),
      timedEvent('e3', 3),
      timedEvent('e4', 4),
      compactedRange('c-range', 4, 4),
      timedEvent('e5', 5),
    ];

    expect(applyCompactionRanges(mixedHistory).map((e) => e.id)).toEqual([
      'c-legacy',
      'e3',
      'c-range',
      'e5',
    ]);
  });

  it('preserves legacy adkCompactionMode range semantics and skips ranges missing startTime', () => {
    const legacyRange = (
      id: string,
      startTime: number,
      endTime: number,
    ): CompactedEvent =>
      createCompactedEvent({
        id,
        author: 'user',
        timestamp: endTime,
        startTime,
        endTime,
        compactedContent: id,
        customMetadata: {adkCompactionMode: 'range'},
      });

    const eventsWithLegacyRanges: Event[] = [
      timedEvent('e0', 0),
      timedEvent('e1', 1),
      timedEvent('e2', 2),
      legacyRange('s1', 1, 2),
      timedEvent('e25', 2.5),
      timedEvent('e3', 3),
      timedEvent('e4', 4),
      legacyRange('s2', 3, 4),
    ];

    expect(getCompactionRanges(eventsWithLegacyRanges)).toEqual([
      {index: 3, startTime: 1, endTime: 2},
      {index: 7, startTime: 3, endTime: 4},
    ]);
    expect(
      applyCompactionRanges(eventsWithLegacyRanges).map((e) => e.id),
    ).toEqual(['e0', 's1', 'e25', 's2']);

    const legacyRangeMissingStart = JSON.parse(
      JSON.stringify({
        ...legacyRange('s-bad-start', 1, 2),
        startTime: undefined,
      }),
    ) as Event;
    expect(
      getCompactionRanges([timedEvent('e1', 1), legacyRangeMissingStart]),
    ).toEqual([]);
  });

  it.each([
    {
      label: 'legacy startTime/endTime string payload',
      rawCompaction: {
        startTime: 10,
        endTime: 20,
        compactedContent: 'Legacy vertex summary',
      },
    },
    {
      label: 'string compactedContent with startTimestamp/endTimestamp',
      rawCompaction: {
        startTimestamp: 10,
        endTimestamp: 20,
        compactedContent: 'Legacy string summary',
      },
    },
  ])(
    'falls back to cumulative CompactedEvent semantics for $label',
    ({rawCompaction}) => {
      const dualEvent = createCompactedEvent({
        id: 'c-legacy-fallback',
        author: 'user',
        timestamp: 20,
        startTime: 10,
        endTime: 20,
        compactedContent: 'Legacy summary',
        actions: createRawActionsWithCompaction(rawCompaction),
      });
      const events = [timedEvent('raw0', 5), timedEvent('raw1', 15), dualEvent];

      expect(isCompactionEvent(dualEvent)).toBe(true);
      expect(getCompactionStartTimestamp(dualEvent)).toBe(10);
      expect(getCompactionEndTimestamp(dualEvent)).toBe(20);
      expect(getCompactionRanges(events)).toEqual([
        {index: 2, startTime: Number.NEGATIVE_INFINITY, endTime: 20},
      ]);
      expect(applyCompactionRanges(events).map((e) => e.id)).toEqual([
        'c-legacy-fallback',
      ]);
    },
  );

  it.each([
    {
      label: 'non-empty text part',
      content: {role: 'model', parts: [{text: 'summary'}]},
      expected: true,
    },
    {
      label: 'functionCall part',
      content: {
        role: 'model',
        parts: [{functionCall: {name: 'work', args: {}}}],
      },
      expected: true,
    },
    {
      label: 'non-live fileData part',
      content: {
        role: 'model',
        parts: [
          {
            fileData: {
              fileUri: 'gs://bucket/doc.pdf',
              mimeType: 'application/pdf',
            },
          },
        ],
      },
      expected: true,
    },
    {
      label: 'inlineData part',
      content: {
        role: 'model',
        parts: [{inlineData: {mimeType: 'image/png', data: 'abc'}}],
      },
      expected: true,
    },
    {
      label: 'undefined content',
      content: undefined,
      expected: false,
    },
    {
      label: 'omitted parts',
      content: {role: 'model'},
      expected: false,
    },
    {
      label: 'empty parts array',
      content: {role: 'model', parts: []},
      expected: false,
    },
    {
      label: 'empty text part',
      content: {role: 'model', parts: [{text: ''}]},
      expected: false,
    },
    {
      label: 'thought-only part',
      content: {role: 'model', parts: [{thought: true, text: 'hidden'}]},
      expected: false,
    },
    {
      label: 'signature-only part',
      content: {role: 'model', parts: [{thoughtSignature: 'sig-1'}]},
      expected: false,
    },
    {
      label: 'partMetadata-only part',
      content: {role: 'model', parts: [{partMetadata: {source: 'internal'}}]},
      expected: false,
    },
    {
      label: 'live-artifact fileData part',
      content: {
        role: 'model',
        parts: [
          {
            fileData: {
              fileUri: 'artifact://app/user/sess/_adk_live/audio.pcm',
              mimeType: 'audio/pcm',
            },
          },
        ],
      },
      expected: false,
    },
  ])(
    'hasVisibleCompactedParts returns $expected for $label',
    ({content, expected}) => {
      expect(hasVisibleCompactedParts(content)).toBe(expected);
    },
  );
});
