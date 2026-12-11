/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  createEvent,
  createEventActions,
  createSession,
  type Event,
} from '@google/adk';
import {describe, expect, it} from 'vitest';
import {
  compareEvents,
  compareSession,
  type ComparisonResult,
} from '../../src/conformance/replay_validators.js';

function textEvent(text: string, overrides: Partial<Event> = {}): Event {
  return createEvent({
    author: 'agent',
    content: {role: 'model', parts: [{text}]},
    ...overrides,
  });
}

describe('replay_validators', () => {
  describe('compareEvents', () => {
    it('succeeds with no errorMessage for equal or empty event lists', () => {
      const result: ComparisonResult = compareEvents(
        [textEvent('hi')],
        [textEvent('hi')],
      );
      expect(result.success).toBe(true);
      expect(result.errorMessage).toBeUndefined();

      expect(compareEvents([], []).success).toBe(true);
    });

    it('reports both counts when event list lengths differ', () => {
      const actual = [textEvent('a'), textEvent('b')];
      const recorded = [textEvent('a')];

      const result = compareEvents(actual, recorded);

      expect(result.success).toBe(false);
      expect(result.errorMessage).toContain('Event count mismatch');
      expect(result.errorMessage).toContain('Actual: \n2');
      expect(result.errorMessage).toContain('Recorded: \n1');
    });

    it('ignores per-run identity, timing, nodeInfo, thoughtSignature, auth/confirmation, and config stateDelta fields', () => {
      const actual = textEvent('same', {
        id: 'id-actual',
        timestamp: 100,
        invocationId: 'inv-actual',
        longRunningToolIds: ['tool-1'],
        nodeInfo: {path: 'wf.step1', outputFor: ['wf'], messageAsOutput: true},
        content: {
          role: 'model',
          parts: [
            {
              text: 'same',
              thoughtSignature: 'sig-actual',
              functionResponse: {
                id: 'resp-actual',
                name: 'fetchWeather',
                response: {temp: 72},
              },
            },
          ],
        },
        actions: createEventActions({
          stateDelta: {
            _adk_replay_config: {dir: '/a', user_message_index: 0},
            _adk_recordings_config: {dir: '/a', user_message_index: 0},
            keptKey: 1,
          },
          requestedAuthConfigs: {
            'call-1': {
              authScheme: {type: 'apiKey', name: 'X-Api-Key', in: 'header'},
              credentialKey: 'cred-key-1',
            },
          },
          requestedToolConfirmations: {
            'call-1': {hint: 'approve?', confirmed: false},
          },
        }),
      });
      const recorded = textEvent('same', {
        id: 'id-recorded',
        timestamp: 200,
        invocationId: 'inv-recorded',
        longRunningToolIds: [],
        content: {
          role: 'model',
          parts: [
            {
              text: 'same',
              thoughtSignature: 'sig-recorded',
              functionResponse: {
                id: 'resp-recorded',
                name: 'fetchWeather',
                response: {temp: 72},
              },
            },
          ],
        },
        actions: createEventActions({
          stateDelta: {keptKey: 1},
        }),
      });

      const beforeJson = JSON.stringify(actual);
      expect(compareEvents([actual], [recorded]).success).toBe(true);
      expect(JSON.stringify(actual)).toBe(beforeJson);
    });

    it('aligns EventActions default maps between minimal HTTP events and createEvent defaults', () => {
      const minimalHttpEvent = createEvent({
        author: 'agent',
        content: {role: 'model', parts: [{text: 'hi'}]},
      });
      Reflect.deleteProperty(minimalHttpEvent, 'actions');
      const normalizedEvent = createEvent({
        author: 'agent',
        content: {role: 'model', parts: [{text: 'hi'}]},
      });

      expect(compareEvents([minimalHttpEvent], [normalizedEvent]).success).toBe(
        true,
      );
    });

    it('ignores functionCall.id while detecting functionCall.name, args, and stateDelta differences', () => {
      const actualCall = createEvent({
        author: 'agent',
        content: {
          role: 'model',
          parts: [
            {
              functionCall: {
                id: 'call-actual',
                name: 'roll',
                args: {sides: 6},
              },
            },
          ],
        },
      });
      const matchingRecordedCall = createEvent({
        author: 'agent',
        content: {
          role: 'model',
          parts: [
            {
              functionCall: {
                id: 'call-recorded',
                name: 'roll',
                args: {sides: 6},
              },
            },
          ],
        },
      });
      const renamedRecordedCall = createEvent({
        author: 'agent',
        content: {
          role: 'model',
          parts: [
            {
              functionCall: {
                id: 'call-recorded',
                name: 'flip',
                args: {sides: 6},
              },
            },
          ],
        },
      });
      const emptyArgsCall = createEvent({
        author: 'agent',
        content: {
          role: 'model',
          parts: [{functionCall: {id: 'c1', name: 'ping', args: {}}}],
        },
      });
      const omittedArgsCall = createEvent({
        author: 'agent',
        content: {
          role: 'model',
          parts: [{functionCall: {id: 'c2', name: 'ping'}}],
        },
      });

      expect(compareEvents([actualCall], [matchingRecordedCall]).success).toBe(
        true,
      );
      expect(compareEvents([actualCall], [renamedRecordedCall]).success).toBe(
        false,
      );
      expect(compareEvents([emptyArgsCall], [omittedArgsCall]).success).toBe(
        false,
      );

      const stateActual = textEvent('x', {
        actions: createEventActions({
          stateDelta: {_adk_replay_config: {on: true}, kept: 1},
        }),
      });
      const stateDiff = textEvent('x', {
        actions: createEventActions({stateDelta: {kept: 2}}),
      });
      expect(compareEvents([stateActual], [stateDiff]).success).toBe(false);
    });

    it('reports only the first mismatching event index', () => {
      const actual = [textEvent('a'), textEvent('b'), textEvent('c')];
      const recorded = [textEvent('a'), textEvent('B'), textEvent('C')];

      const result = compareEvents(actual, recorded);

      expect(result.success).toBe(false);
      expect(result.errorMessage?.startsWith('event 1 mismatch')).toBe(true);
      expect(result.errorMessage).not.toContain('event 2 mismatch');
    });

    it('formats mismatch details as a unified diff from recorded to actual', () => {
      const result = compareEvents(
        [textEvent('actual-text')],
        [textEvent('rec')],
      );

      expect(result.success).toBe(false);
      expect(result.errorMessage).toContain('--- recorded event 0');
      expect(result.errorMessage).toContain('+++ actual event 0');
      expect(result.errorMessage).toContain('-        "text": "rec"');
      expect(result.errorMessage).toContain('+        "text": "actual-text"');
    });

    it('omits empty and post-redaction-empty stateDelta, artifactDelta, and actions from diffs', () => {
      const actual = textEvent('same', {
        actions: createEventActions({
          stateDelta: {_adk_replay_config: {dir: '/tmp'}},
          artifactDelta: {},
        }),
      });
      const recorded = textEvent('different', {
        actions: createEventActions(),
      });

      const result = compareEvents([actual], [recorded]);

      expect(result.success).toBe(false);
      expect(result.errorMessage).not.toContain('stateDelta');
      expect(result.errorMessage).not.toContain('artifactDelta');
      expect(result.errorMessage).not.toContain('"actions"');
    });

    it('emits separate compact hunks for widely separated mismatches', () => {
      const makeSessionState = (first: string, last: string) =>
        createSession({
          id: 's1',
          appName: 'app',
          userId: 'u1',
          state: {
            k00: first,
            k01: '1',
            k02: '2',
            k03: '3',
            k04: '4',
            k05: '5',
            k06: '6',
            k07: '7',
            k08: '8',
            k09: '9',
            k10: '10',
            k11: last,
          },
        });

      const result = compareSession(
        makeSessionState('actual-first', 'actual-last'),
        makeSessionState('recorded-first', 'recorded-last'),
      );

      expect(result.success).toBe(false);
      expect(result.errorMessage?.match(/^@@ /gm)).toHaveLength(2);
      expect(result.errorMessage).not.toContain('"k05"');
    });
  });

  describe('compareSession', () => {
    it('ignores id, lastUpdateTime, events, and internal conformance config state keys', () => {
      const actual = createSession({
        id: 'actual-id',
        appName: 'app',
        userId: 'u1',
        lastUpdateTime: 1,
        events: [textEvent('x')],
        state: {
          locale: 'en-US',
          _adk_recordings_config: {mode: 'record'},
          _adk_replay_config: {mode: 'replay'},
        },
      });
      const recorded = createSession({
        id: 'recorded-id',
        appName: 'app',
        userId: 'u1',
        lastUpdateTime: 99,
        events: [],
        state: {locale: 'en-US'},
      });

      const beforeJson = JSON.stringify(actual);
      expect(compareSession(actual, recorded).success).toBe(true);
      expect(JSON.stringify(actual)).toBe(beforeJson);
    });

    it('detects user state differences and formats session diff from recorded to actual', () => {
      const actual = createSession({
        id: 's1',
        appName: 'app',
        userId: 'u1',
        state: {locale: 'en-US'},
      });
      const recorded = createSession({
        id: 's1',
        appName: 'app',
        userId: 'u1',
        state: {locale: 'fr-FR'},
      });

      const result = compareSession(actual, recorded);

      expect(result.success).toBe(false);
      expect(result.errorMessage?.startsWith('session mismatch')).toBe(true);
      expect(result.errorMessage).toContain('--- recorded session');
      expect(result.errorMessage).toContain('+++ actual session');
      expect(result.errorMessage).toContain('-    "locale": "fr-FR"');
      expect(result.errorMessage).toContain('+    "locale": "en-US"');
    });
  });
});
