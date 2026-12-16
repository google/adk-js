/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  AlreadyExistsError,
  BaseSessionService,
  DatabaseSessionService,
  InMemorySessionService,
  createEvent,
  createEventActions,
  createSession,
  trimTempDeltaState,
  trimTempState,
  type ListSessionsResponse,
  type Session,
} from '@google/adk';
import {MikroORM} from '@mikro-orm/core';
import {SqliteDriver} from '@mikro-orm/sqlite';
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';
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

  it('getOrCreateSession rethrows AlreadyExistsError when the follow-up getSession returns undefined', async () => {
    const service = new StubSessionService();
    const getSpy = vi.spyOn(service, 'getSession').mockResolvedValue(undefined);
    const createSpy = vi
      .spyOn(service, 'createSession')
      .mockRejectedValueOnce(
        new AlreadyExistsError('Session with id ghost already exists.'),
      );

    try {
      await expect(
        service.getOrCreateSession({
          appName: 'app',
          userId: 'u1',
          sessionId: 'ghost',
        }),
      ).rejects.toMatchObject({
        name: 'AlreadyExistsError',
        message: 'Session with id ghost already exists.',
      });
      expect(getSpy).toHaveBeenCalledTimes(2);
    } finally {
      createSpy.mockRestore();
      getSpy.mockRestore();
    }
  });
});

interface SessionServiceFixture {
  service: BaseSessionService;
  cleanup: () => Promise<void>;
}

async function createInMemoryFixture(): Promise<SessionServiceFixture> {
  return {
    service: new InMemorySessionService(),
    cleanup: async () => {},
  };
}

async function createDatabaseFixture(): Promise<SessionServiceFixture> {
  const service = new DatabaseSessionService({
    dbName: ':memory:',
    driver: SqliteDriver,
    allowGlobalContext: true,
  });
  const originalInit = MikroORM.init.bind(MikroORM);
  let capturedOrm: Awaited<ReturnType<typeof MikroORM.init>> | undefined;
  const initSpy = vi
    .spyOn(MikroORM, 'init')
    .mockImplementation(async (options) => {
      const orm = await originalInit(options);
      capturedOrm = orm;
      return orm;
    });
  try {
    await service.init();
  } catch (error) {
    await capturedOrm?.close(true);
    throw error;
  } finally {
    initSpy.mockRestore();
  }
  return {
    service,
    cleanup: async () => {
      await capturedOrm?.close();
    },
  };
}

describe.each([
  {name: 'InMemorySessionService', createFixture: createInMemoryFixture},
  {name: 'DatabaseSessionService', createFixture: createDatabaseFixture},
])('BaseSessionService contract ($name)', ({createFixture}) => {
  let service: BaseSessionService;
  let cleanup: () => Promise<void>;

  beforeEach(async () => {
    ({service, cleanup} = await createFixture());
  });

  afterEach(async () => {
    await cleanup();
  });

  it('throws AlreadyExistsError on duplicate sessionId without mutating state while allowing the same id for another user or app', async () => {
    await service.createSession({
      appName: 'app',
      userId: 'user1',
      sessionId: 'existing-session',
      state: {
        'app:theme': 'dark',
        'user:lang': 'en',
        local: 'first',
      },
    });

    const duplicate = service.createSession({
      appName: 'app',
      userId: 'user1',
      sessionId: 'existing-session',
      state: {
        'app:theme': 'light',
        'user:lang': 'fr',
        local: 'overwritten',
      },
    });

    await expect(duplicate).rejects.toBeInstanceOf(AlreadyExistsError);
    await expect(duplicate).rejects.toMatchObject({
      name: 'AlreadyExistsError',
      message: 'Session with id existing-session already exists.',
    });

    const original = await service.getSession({
      appName: 'app',
      userId: 'user1',
      sessionId: 'existing-session',
    });
    expect(original?.state).toEqual({
      'app:theme': 'dark',
      'user:lang': 'en',
      local: 'first',
    });

    const otherUser = await service.createSession({
      appName: 'app',
      userId: 'user2',
      sessionId: 'existing-session',
    });
    expect(otherUser.id).toBe('existing-session');

    const otherApp = await service.createSession({
      appName: 'other-app',
      userId: 'user1',
      sessionId: 'existing-session',
    });
    expect(otherApp.id).toBe('existing-session');
  });

  it('returns the winning session when concurrent getOrCreateSession calls race on the same new id', async () => {
    const [first, second] = await Promise.all([
      service.getOrCreateSession({
        appName: 'app',
        userId: 'u1',
        sessionId: 's1',
        state: {local: 'first', 'app:owner': 'first'},
      }),
      service.getOrCreateSession({
        appName: 'app',
        userId: 'u1',
        sessionId: 's1',
        state: {local: 'second', 'app:owner': 'second'},
      }),
    ]);

    expect(first.id).toBe('s1');
    expect(second.id).toBe('s1');
    expect(['first', 'second']).toContain(first.state['local']);
    expect(second.state).toEqual(first.state);

    const stored = await service.getSession({
      appName: 'app',
      userId: 'u1',
      sessionId: 's1',
    });
    expect(stored?.state).toEqual(first.state);

    const listed = await service.listSessions({appName: 'app', userId: 'u1'});
    expect(listed.sessions).toHaveLength(1);
  });

  it('does not share session-scoped state from createSession or appendEvent across sessions of the same user', async () => {
    const first = await service.createSession({
      appName: 'app',
      userId: 'user1',
      sessionId: 's1',
      state: {initialKey: 'v1'},
    });
    await service.appendEvent({
      session: first,
      event: createEvent({
        invocationId: 'inv-1',
        author: 'user',
        actions: createEventActions({stateDelta: {deltaKey: 'v2'}}),
      }),
    });

    const reloaded = await service.getSession({
      appName: 'app',
      userId: 'user1',
      sessionId: 's1',
    });
    expect(reloaded?.state).toEqual({initialKey: 'v1', deltaKey: 'v2'});

    const sibling = await service.createSession({
      appName: 'app',
      userId: 'user1',
      sessionId: 's2',
    });
    expect(sibling.state).toEqual({});
  });
});
