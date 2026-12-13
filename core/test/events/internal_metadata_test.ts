/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {createEvent, createEventActions, createSession} from '@google/adk';
import {afterEach, describe, expect, it, vi} from 'vitest';
import {
  INTERNAL_METADATA_PREFIX,
  internalMetadata,
  markRestored,
  publicEvent,
  publicMetadata,
  publicSession,
  RESTORED_EVENT_KEY,
  withoutInternalMetadata,
} from '../../src/events/internal_metadata.js';
import {INTERNAL_STATE_PREFIX} from '../../src/sessions/internal_state.js';
import {
  getDeltaWriteStamp,
  recordStateWrite,
} from '../../src/sessions/state_write_order.js';
import {logger} from '../../src/utils/logger.js';

const INTERNAL_KEY = `${INTERNAL_METADATA_PREFIX}anything`;

describe('internal_metadata', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  describe('withoutInternalMetadata', () => {
    it('keeps other keys and does not modify the input', () => {
      const metadata = {
        keep: 1,
        [INTERNAL_KEY]: 'x',
        [RESTORED_EVENT_KEY]: true,
      };

      expect(withoutInternalMetadata(metadata)).toEqual({keep: 1});
      expect(metadata).toHaveProperty(INTERNAL_KEY);
    });

    it('logs the dropped keys only', () => {
      const debug = vi.spyOn(logger, 'debug');

      withoutInternalMetadata({keep: 1, [INTERNAL_KEY]: 'x'});

      expect(debug).toHaveBeenCalledOnce();
      expect(String(debug.mock.calls[0])).toContain(INTERNAL_KEY);
      expect(String(debug.mock.calls[0])).not.toContain('keep');
    });

    it('passes undefined through', () => {
      expect(withoutInternalMetadata(undefined)).toBeUndefined();
    });
  });

  describe('publicMetadata', () => {
    it.each([
      [{keep: 1, [INTERNAL_KEY]: 'x'}, {keep: 1}],
      [{[RESTORED_EVENT_KEY]: true}, undefined],
      [{}, undefined],
      [undefined, undefined],
    ])('maps %o to %o', (metadata, expected) => {
      expect(publicMetadata(metadata)).toEqual(expected);
    });

    it('does not log', () => {
      const debug = vi.spyOn(logger, 'debug');

      publicMetadata({keep: 1, [INTERNAL_KEY]: 'x'});
      publicEvent(createEvent({customMetadata: {[INTERNAL_KEY]: 'x'}}));

      expect(debug).not.toHaveBeenCalled();
    });
  });

  describe('internalMetadata', () => {
    it.each([
      [undefined, {}],
      [{keep: 1}, {}],
      [{keep: 1, [INTERNAL_KEY]: 'x'}, {[INTERNAL_KEY]: 'x'}],
    ])('maps %o to %o', (metadata, expected) => {
      expect(internalMetadata(metadata)).toEqual(expected);
    });
  });

  describe('markRestored', () => {
    it.each([
      undefined,
      {keep: 1},
      {keep: 1, [INTERNAL_KEY]: 'planted', [RESTORED_EVENT_KEY]: false},
    ])('strips internal keys and sets the marker (%o)', (customMetadata) => {
      const event = createEvent({customMetadata});

      expect(markRestored(event)).toBe(event);

      const expected = customMetadata ? {keep: 1} : {};
      expect(event.customMetadata).toEqual({
        ...expected,
        [RESTORED_EVENT_KEY]: true,
      });
    });

    it('strips bare and scoped internal keys from actions.stateDelta while preserving write-order stamps', () => {
      const state: Record<string, unknown> = {};
      const delta: Record<string, unknown> = {
        keep: 'visible',
        'app:shared': 'ok',
        'user:pref': 'dark',
        [`${INTERNAL_STATE_PREFIX}bare`]: 'planted',
        [`app:${INTERNAL_STATE_PREFIX}app`]: 'planted',
        [`user:${INTERNAL_STATE_PREFIX}user`]: 'planted',
        [`temp:${INTERNAL_STATE_PREFIX}temp`]: 'planted',
      };
      recordStateWrite(state, delta, 'keep');
      const expectedStamp = getDeltaWriteStamp(delta, 'keep');
      const event = createEvent({
        actions: createEventActions({stateDelta: delta}),
      });

      expect(markRestored(event)).toBe(event);
      expect(event.actions.stateDelta).toEqual({
        keep: 'visible',
        'app:shared': 'ok',
        'user:pref': 'dark',
      });
      expect(Object.getPrototypeOf(event.actions.stateDelta)).toBeNull();
      expect(getDeltaWriteStamp(event.actions.stateDelta, 'keep')).toBe(
        expectedStamp,
      );
    });

    it('leaves actions.stateDelta untouched when no internal state keys are present', () => {
      const stateDelta = {keep: 1, 'app:shared': 'ok'};
      const event = createEvent({
        actions: createEventActions({stateDelta}),
      });

      markRestored(event);

      expect(event.actions.stateDelta).toBe(stateDelta);
      expect(event.actions.stateDelta).toEqual({keep: 1, 'app:shared': 'ok'});
    });
  });

  describe('publicEvent', () => {
    it.each([undefined, {}, {keep: 1}])(
      'returns an event without internal keys unchanged (%o)',
      (customMetadata) => {
        const event = createEvent({customMetadata});

        expect(publicEvent(event)).toBe(event);
      },
    );

    it.each([
      [{keep: 1, [INTERNAL_KEY]: 'x'}, {keep: 1}],
      [{[RESTORED_EVENT_KEY]: true}, undefined],
    ])('strips internal keys from a copy (%o)', (customMetadata, expected) => {
      const event = createEvent({customMetadata});

      const result = publicEvent(event);

      expect(result).not.toBe(event);
      expect(result.customMetadata).toEqual(expected);
      expect(result.id).toBe(event.id);
      expect(event.customMetadata).toEqual(customMetadata);
    });

    it('returns an event unchanged when stateDelta has no internal keys', () => {
      const event = createEvent({
        actions: createEventActions({
          stateDelta: {keep: 1, 'app:shared': 'ok', 'user:pref': 'dark'},
        }),
      });

      expect(publicEvent(event)).toBe(event);
    });

    it('strips bare and scoped internal keys from actions.stateDelta without mutating the input', () => {
      const debugSpy = vi.spyOn(logger, 'debug').mockImplementation(() => {});
      const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => {});
      const internalStateKey = `${INTERNAL_STATE_PREFIX}secret`;
      const originalDelta = {
        keep: 1,
        [internalStateKey]: 'hidden',
        [`app:${INTERNAL_STATE_PREFIX}appSecret`]: 'hidden',
        [`user:${INTERNAL_STATE_PREFIX}userSecret`]: 'hidden',
        [`temp:${INTERNAL_STATE_PREFIX}tempSecret`]: 'hidden',
      };
      const event = createEvent({
        customMetadata: {keepMeta: true},
        actions: createEventActions({stateDelta: originalDelta}),
      });

      const result = publicEvent(event);

      expect(result).not.toBe(event);
      expect(result.actions).not.toBe(event.actions);
      expect(result.actions.stateDelta).toEqual({keep: 1});
      expect(result.customMetadata).toBe(event.customMetadata);
      expect(event.actions.stateDelta).toBe(originalDelta);
      expect(Object.hasOwn(originalDelta, internalStateKey)).toBe(true);
      expect(debugSpy).not.toHaveBeenCalled();
      expect(warnSpy).not.toHaveBeenCalled();
    });

    it('strips both customMetadata and actions.stateDelta when both have internal keys', () => {
      const event = createEvent({
        customMetadata: {keepMeta: 'yes', [INTERNAL_KEY]: 'hidden'},
        actions: createEventActions({
          stateDelta: {
            keepState: 'yes',
            [`${INTERNAL_STATE_PREFIX}token`]: 'secret',
          },
        }),
      });

      const result = publicEvent(event);

      expect(result).not.toBe(event);
      expect(result.customMetadata).toEqual({keepMeta: 'yes'});
      expect(result.actions.stateDelta).toEqual({keepState: 'yes'});
      expect(event.customMetadata).toHaveProperty(INTERNAL_KEY, 'hidden');
      expect(event.actions.stateDelta).toHaveProperty(
        `${INTERNAL_STATE_PREFIX}token`,
        'secret',
      );
    });
  });

  describe('publicSession', () => {
    it('strips every event and keeps the original', () => {
      const session = createSession({id: 's', appName: 'app', userId: 'u'});
      session.events = [
        createEvent({customMetadata: {[RESTORED_EVENT_KEY]: true}}),
        createEvent({customMetadata: {keep: 1}}),
      ];

      const result = publicSession(session);

      expect(result.events.map((e) => e.customMetadata)).toEqual([
        undefined,
        {keep: 1},
      ]);
      expect(result.events[1]).toBe(session.events[1]);
      expect(session.events[0].customMetadata).toEqual({
        [RESTORED_EVENT_KEY]: true,
      });
    });

    it('returns a session without internal keys unchanged', () => {
      const session = createSession({
        id: 's',
        appName: 'app',
        userId: 'u',
        state: {keep: 1, 'app:shared': true},
      });
      session.events = [createEvent({customMetadata: {keep: 1}})];

      expect(publicSession(session)).toBe(session);
    });

    it('strips internal keys from session.state while preserving events reference when events are clean', () => {
      const debugSpy = vi.spyOn(logger, 'debug').mockImplementation(() => {});
      const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => {});
      const session = createSession({
        id: 's',
        appName: 'app',
        userId: 'u',
        state: {
          keep: 'visible',
          [`${INTERNAL_STATE_PREFIX}hidden`]: 'secret',
          [`app:${INTERNAL_STATE_PREFIX}appHidden`]: 'secret',
          [`user:${INTERNAL_STATE_PREFIX}userHidden`]: 'secret',
          [`temp:${INTERNAL_STATE_PREFIX}tempHidden`]: 'secret',
        },
        events: [createEvent({customMetadata: {keep: 1}})],
      });

      const result = publicSession(session);

      expect(result).not.toBe(session);
      expect(result.state).toEqual({keep: 'visible'});
      expect(result.events).toBe(session.events);
      expect(session.state).toHaveProperty(
        `${INTERNAL_STATE_PREFIX}hidden`,
        'secret',
      );
      expect(debugSpy).not.toHaveBeenCalled();
      expect(warnSpy).not.toHaveBeenCalled();
    });

    it('strips internal keys from both session.state and session.events together', () => {
      const session = createSession({
        id: 's',
        appName: 'app',
        userId: 'u',
        state: {
          keep: 'visible',
          [`${INTERNAL_STATE_PREFIX}hidden`]: 'secret',
        },
        events: [
          createEvent({
            actions: createEventActions({
              stateDelta: {
                keepDelta: 1,
                [`${INTERNAL_STATE_PREFIX}deltaSecret`]: 'secret',
              },
            }),
          }),
        ],
      });

      const result = publicSession(session);

      expect(result).not.toBe(session);
      expect(result.state).toEqual({keep: 'visible'});
      expect(result.events).not.toBe(session.events);
      expect(result.events[0].actions.stateDelta).toEqual({keepDelta: 1});
      expect(session.events[0].actions.stateDelta).toHaveProperty(
        `${INTERNAL_STATE_PREFIX}deltaSecret`,
        'secret',
      );
    });
  });
});
