/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  BaseSessionService,
  InMemorySessionService,
  createEvent,
  createEventActions,
  createSession,
  trimTempDeltaState,
  trimTempState,
  type ListSessionsResponse,
  type Session,
} from '@google/adk';
import {describe, expect, it} from 'vitest';
import {isEvent} from '../../src/events/event.js';
import {
  getDeltaWriteStamp,
  recordStateWrite,
} from '../../src/sessions/state_write_order.js';

class StubSessionService extends BaseSessionService {
  override createSession(): Promise<Session> {
    throw new Error('Not implemented');
  }

  override getSession(): Promise<Session | undefined> {
    throw new Error('Not implemented');
  }

  override listSessions(): Promise<ListSessionsResponse> {
    throw new Error('Not implemented');
  }

  override deleteSession(): Promise<void> {
    throw new Error('Not implemented');
  }
}

function createJsonPayload(): Record<string, unknown> {
  const payload: Record<string, unknown> = JSON.parse(
    '{"__proto__":{"polluted":true},"temp:ephemeral":"tmp","safe":"ok"}',
  );
  return payload;
}

function createNullProtoPayload(): Record<string, unknown> {
  const payload: Record<string, unknown> = Object.create(null);
  for (const [key, value] of Object.entries(createJsonPayload())) {
    payload[key] = value;
  }
  return payload;
}

function expectPlainProtoSafeRecord(record: Record<string, unknown>): void {
  expect(Object.getPrototypeOf(record)).toBe(Object.prototype);
  expect(Reflect.get(record, 'hasOwnProperty')).toBe(
    Object.prototype.hasOwnProperty,
  );
  expect(String(record)).toBe('[object Object]');
  expect(Object.hasOwn(record, '__proto__')).toBe(true);
  expect(record['__proto__']).toEqual({polluted: true});
  expect(record['safe']).toBe('ok');
  expect('polluted' in record).toBe(false);
  expect('polluted' in Object.prototype).toBe(false);
}

describe('BaseSessionService', () => {
  it.each([
    {label: 'plain JSON object', buildInput: createJsonPayload},
    {label: 'null-prototype object', buildInput: createNullProtoPayload},
  ])(
    'trimTempState returns a plain prototype-safe object ($label)',
    ({buildInput}) => {
      const trimmed = trimTempState(buildInput());

      expectPlainProtoSafeRecord(trimmed);
      expect(Object.hasOwn(trimmed, 'temp:ephemeral')).toBe(false);
    },
  );

  it.each([
    {label: 'plain JSON object', buildInput: createJsonPayload},
    {label: 'null-prototype object', buildInput: createNullProtoPayload},
  ])(
    'trimTempDeltaState returns a plain prototype-safe stateDelta and carries write stamps ($label)',
    ({buildInput}) => {
      const state: Record<string, unknown> = {};
      const stateDelta = buildInput();
      recordStateWrite(state, stateDelta, 'safe');
      const expectedStamp = getDeltaWriteStamp(stateDelta, 'safe');

      const event = createEvent({
        actions: createEventActions({stateDelta}),
      });
      const trimmed = trimTempDeltaState(event);

      expectPlainProtoSafeRecord(trimmed.actions.stateDelta);
      expect(Object.hasOwn(trimmed.actions.stateDelta, 'temp:ephemeral')).toBe(
        false,
      );
      expect(getDeltaWriteStamp(trimmed.actions.stateDelta, 'safe')).toBe(
        expectedStamp,
      );
    },
  );

  it('BaseSessionService.appendEvent keeps stateDelta and session.state as plain prototype-safe objects', async () => {
    const service = new StubSessionService();
    const session = createSession({
      id: 's1',
      appName: 'app',
      userId: 'u1',
      state: {},
    });
    const event = createEvent({
      actions: createEventActions({stateDelta: createJsonPayload()}),
    });

    const appended = await service.appendEvent({session, event});

    expectPlainProtoSafeRecord(appended.actions.stateDelta);
    expect(Object.hasOwn(appended.actions.stateDelta, 'temp:ephemeral')).toBe(
      false,
    );
    expectPlainProtoSafeRecord(session.events[0].actions.stateDelta);
    expectPlainProtoSafeRecord(session.state);
    expect(session.state['temp:ephemeral']).toBe('tmp');
  });

  it('InMemorySessionService.appendEvent returns and stores plain prototype-safe stateDelta', async () => {
    const service = new InMemorySessionService();
    const session = await service.createSession({
      appName: 'app',
      userId: 'u1',
      sessionId: 's1',
    });
    const event = createEvent({
      actions: createEventActions({stateDelta: createJsonPayload()}),
    });

    const appended = await service.appendEvent({session, event});
    const reloaded = await service.getSession({
      appName: 'app',
      userId: 'u1',
      sessionId: 's1',
    });

    expectPlainProtoSafeRecord(appended.actions.stateDelta);
    expect(Object.hasOwn(appended.actions.stateDelta, 'temp:ephemeral')).toBe(
      false,
    );
    expect(reloaded).toBeDefined();
    if (!reloaded) {
      return;
    }
    expectPlainProtoSafeRecord(reloaded.events[0].actions.stateDelta);
    expectPlainProtoSafeRecord(reloaded.state);
  });

  it.each([
    {label: 'empty default delta', stateDelta: {} as Record<string, unknown>},
    {label: 'plain non-temp delta', stateDelta: {k: 'v1'}},
  ])(
    'trimTempDeltaState returns the original event unchanged for frozen actions with $label',
    ({stateDelta}) => {
      const event = createEvent({
        actions: createEventActions({stateDelta}),
      });
      Object.freeze(event.actions.stateDelta);
      Object.freeze(event.actions);
      Object.freeze(event);

      const trimmed = trimTempDeltaState(event);

      expect(trimmed).toBe(event);
      expect(trimmed.actions.stateDelta).toEqual(stateDelta);
    },
  );

  it.each([
    {label: 'frozen actions', mode: 'freeze' as const},
    {
      label: 'non-writable stateDelta descriptor',
      mode: 'non-writable' as const,
    },
    {label: 'getter-only stateDelta', mode: 'getter' as const},
  ])(
    'trimTempDeltaState returns a shallow copy without mutating caller actions for $label',
    ({mode}) => {
      const state: Record<string, unknown> = {};
      const stateDelta: Record<string, unknown> = {
        'temp:ephemeral': 't1',
        safe: 'ok',
      };
      recordStateWrite(state, stateDelta, 'safe');
      const expectedStamp = getDeltaWriteStamp(stateDelta, 'safe');

      const event = createEvent({
        actions: createEventActions({stateDelta}),
      });
      if (mode === 'freeze') {
        Object.freeze(event.actions.stateDelta);
        Object.freeze(event.actions);
        Object.freeze(event);
      } else if (mode === 'non-writable') {
        Object.defineProperty(event.actions, 'stateDelta', {
          value: stateDelta,
          writable: false,
          enumerable: true,
          configurable: true,
        });
      } else {
        Object.defineProperty(event.actions, 'stateDelta', {
          get: () => stateDelta,
          enumerable: true,
          configurable: true,
        });
      }

      const trimmed = trimTempDeltaState(event);

      expect(trimmed).not.toBe(event);
      expect(isEvent(trimmed)).toBe(true);
      expect(trimmed.actions.stateDelta).toEqual({safe: 'ok'});
      expect(Object.hasOwn(trimmed.actions.stateDelta, 'temp:ephemeral')).toBe(
        false,
      );
      expect(getDeltaWriteStamp(trimmed.actions.stateDelta, 'safe')).toBe(
        expectedStamp,
      );
      expect(event.actions.stateDelta).toEqual({
        'temp:ephemeral': 't1',
        safe: 'ok',
      });
    },
  );

  it('trimTempDeltaState normalizes a null-prototype stateDelta on frozen actions without prototype pollution', () => {
    const stateDelta: Record<string, unknown> = Object.create(null);
    stateDelta['__proto__'] = {polluted: true};
    stateDelta['safe'] = 'ok';
    const event = createEvent({
      actions: createEventActions({stateDelta}),
    });
    Object.freeze(event.actions);

    const trimmed = trimTempDeltaState(event);

    expect(trimmed).not.toBe(event);
    expectPlainProtoSafeRecord(trimmed.actions.stateDelta);
    expect(Object.getPrototypeOf(event.actions.stateDelta)).toBeNull();
  });

  it('BaseSessionService.appendEvent does not leave temp: keys in session.state when trimming throws', async () => {
    const service = new StubSessionService();
    const session = createSession({
      id: 's-throw',
      appName: 'app',
      userId: 'u1',
      state: {existing: 'ok'},
    });
    const delta: Record<string, unknown> = {'temp:leak': 'nope', kept: 'v1'};
    const event = createEvent();
    Object.defineProperty(event.actions, 'stateDelta', {
      get: () => delta,
      set: () => {
        throw new Error('stateDelta setter failed');
      },
      enumerable: true,
      configurable: true,
    });

    await expect(service.appendEvent({session, event})).rejects.toThrow(
      'stateDelta setter failed',
    );
    expect(session.state).toEqual({existing: 'ok'});
    expect(Object.hasOwn(session.state, 'temp:leak')).toBe(false);
    expect(session.events).toEqual([]);
  });
});
