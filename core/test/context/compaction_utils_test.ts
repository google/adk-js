/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {describe, expect, it} from 'vitest';

import {
  calculateRetainStartIndex,
  getActiveEvents,
} from '../../src/context/compaction_utils.js';
import {
  createCompactedEvent,
  isScratchpadEvent,
} from '../../src/events/compacted_event.js';
import {createEvent, Event} from '../../src/events/event.js';

type Tags = Pick<Event, 'branch' | 'isolationScope'>;

function text(id: string, tags: Tags = {}): Event {
  return createEvent({
    id,
    author: 'user',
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
});

describe('getActiveEvents', () => {
  function eventAt(id: string, timestamp: number, tags: Tags = {}): Event {
    return createEvent({
      id,
      author: 'user',
      timestamp,
      content: {role: 'user', parts: [{text: id}]},
      ...tags,
    });
  }

  it('retains events sharing a millisecond with the last summarized event', () => {
    const e1 = eventAt('e1', 1000);
    const e2 = eventAt('e2', 1000);
    const retainedCall = eventAt('call', 1000);
    const retainedResponse = eventAt('response', 1001);
    const summary = createCompactedEvent({
      id: 'c1',
      timestamp: 1001,
      startTime: 1000,
      endTime: 1000,
      endEventId: 'e2',
      compactedContent: 'summary',
    });

    const active = getActiveEvents([
      e1,
      e2,
      retainedCall,
      retainedResponse,
      summary,
    ]);

    expect(active.map((e) => e.id)).toEqual(['c1', 'call', 'response']);
  });

  it('retains events when timestamps move backwards across the boundary', () => {
    const e1 = eventAt('e1', 2000);
    const e2 = eventAt('e2', 1995);
    const summary = createCompactedEvent({
      id: 'c1',
      timestamp: 2000,
      startTime: 2000,
      endTime: 2000,
      endEventId: 'e1',
      compactedContent: 'summary',
    });

    const active = getActiveEvents([e1, e2, summary]);

    expect(active.map((e) => e.id)).toEqual(['c1', 'e2']);
  });

  it('keeps future events added in the same millisecond after zero-retention compaction', () => {
    const e1 = eventAt('e1', 1000);
    const summary = createCompactedEvent({
      id: 'c1',
      timestamp: 1000,
      startTime: 1000,
      endTime: 1000,
      endEventId: 'e1',
      compactedContent: 'summary',
    });
    const next = eventAt('e2', 1000);

    const active = getActiveEvents([e1, summary, next]);

    expect(active.map((e) => e.id)).toEqual(['c1', 'e2']);
  });

  it('skips earlier compacted events after multiple compactions in the same millisecond', () => {
    const e1 = eventAt('e1', 1000);
    const e2 = eventAt('e2', 1000);
    const c1 = createCompactedEvent({
      id: 'c1',
      timestamp: 1000,
      startTime: 1000,
      endTime: 1000,
      endEventId: 'e1',
      compactedContent: 'summary 1',
    });
    const e3 = eventAt('e3', 1000);
    const c2 = createCompactedEvent({
      id: 'c2',
      timestamp: 1000,
      startTime: 1000,
      endTime: 1000,
      endEventId: 'e2',
      compactedContent: 'summary 2',
    });
    const e4 = eventAt('e4', 1000);

    const active = getActiveEvents([e1, e2, c1, e3, c2, e4]);

    expect(active.map((e) => e.id)).toEqual(['c2', 'e3', 'e4']);
  });

  it('retains events placed after a scratchpad whose endEventId was removed in place', () => {
    const shared = eventAt('shared', 1000);
    const scratchpad = createCompactedEvent({
      id: 's1',
      timestamp: 1000,
      startTime: 1000,
      endTime: 1000,
      endEventId: 'removed-event',
      isScratchpad: true,
      isolationScope: 'current',
      compactedContent: 'scratchpad',
    });
    const retained = eventAt('retained', 1000, {isolationScope: 'current'});

    expect(
      getActiveEvents([shared, scratchpad, retained], 'current').map(
        (e) => e.id,
      ),
    ).toEqual(['s1', 'retained']);
    expect(
      getActiveEvents(
        [shared, scratchpad, retained],
        'current',
        isScratchpadEvent,
      ).map((e) => e.id),
    ).toEqual(['s1', 'retained']);
  });

  it('falls back to timestamp filtering when endEventId is absent or rewritten by storage', () => {
    const legacySummary = createCompactedEvent({
      id: 'legacy',
      timestamp: 3000,
      startTime: 1000,
      endTime: 2000,
      compactedContent: 'summary',
    });
    const e1 = eventAt('e1', 1000);
    const e2 = eventAt('e2', 2000);
    const e3 = eventAt('e3', 3000);

    expect(
      getActiveEvents([e1, e2, e3, legacySummary]).map((e) => e.id),
    ).toEqual(['legacy', 'e3']);

    const rewrittenSummary = createCompactedEvent({
      id: 'rewritten',
      timestamp: 4000,
      startTime: 1000,
      endTime: 2000,
      endEventId: 'original-local-id',
      compactedContent: 'summary',
    });
    const e4 = eventAt('e4', 2000);

    expect(
      getActiveEvents([e1, e2, e3, rewrittenSummary, e4]).map((e) => e.id),
    ).toEqual(['rewritten', 'e3', 'e4']);
  });
});
