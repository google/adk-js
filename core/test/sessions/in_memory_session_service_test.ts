/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  AlreadyExistsError,
  InMemorySessionService,
  Session,
  State,
  createEvent,
  createEventActions,
  mergeStates,
} from '@google/adk';
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';
import {isInMemoryConnectionString} from '../../src/sessions/in_memory_session_service.js';
import {logger} from '../../src/utils/logger.js';

describe('InMemorySessionService timestamp filtering', () => {
  it.each([
    {timestamps: [3000, 1000, 4000], cutoff: 2000, expected: [3000, 4000]},
    {timestamps: [3000, 4000, 1000], cutoff: 3000, expected: [3000, 4000]},
    {timestamps: [-1000, 1000], cutoff: 0, expected: [1000]},
  ])(
    'filters $timestamps at $cutoff without reordering',
    async ({timestamps, cutoff, expected}) => {
      const service = new InMemorySessionService();
      const session = await service.createSession({
        appName: 'app',
        userId: 'user',
      });
      for (const timestamp of timestamps) {
        await service.appendEvent({
          session,
          event: createEvent({author: 'user', timestamp}),
        });
      }
      const request = {appName: 'app', userId: 'user', sessionId: session.id};
      const filtered = await service.getSession({
        ...request,
        config: {afterTimestamp: cutoff},
      });
      expect(filtered?.events.map((event) => event.timestamp)).toEqual(
        expected,
      );
      const original = await service.getSession(request);
      expect(original?.events.map((event) => event.timestamp)).toEqual(
        timestamps,
      );
    },
  );
});

describe('isInMemoryConnectionString', () => {
  it('returns true for memory://', () => {
    expect(isInMemoryConnectionString('memory://')).toBe(true);
  });

  it('returns false for other strings', () => {
    expect(isInMemoryConnectionString('postgres://localhost:5432')).toBe(false);
    expect(isInMemoryConnectionString('memory:/')).toBe(false);
    expect(isInMemoryConnectionString('')).toBe(false);
    expect(isInMemoryConnectionString(undefined)).toBe(false);
  });
});

describe('InMemorySessionService', () => {
  let service: InMemorySessionService;

  beforeEach(() => {
    service = new InMemorySessionService();
  });

  describe('createSession', () => {
    it('creates a new session with correct properties', async () => {
      const appName = 'test-app';
      const userId = 'test-user';
      const state = {key: 'value'};

      const session = await service.createSession({appName, userId, state});

      expect(session).toBeDefined();
      expect(session.id).toBeDefined();
      expect(session.appName).toBe(appName);
      expect(session.userId).toBe(userId);
      expect(session.state).toEqual(state);
      expect(session.events).toEqual([]);
      expect(session.lastUpdateTime).toBeDefined();
    });

    it('creates a session with a provided sessionId', async () => {
      const sessionId = 'custom-session-id';
      const session = await service.createSession({
        appName: 'app',
        userId: 'user',
        sessionId,
      });

      expect(session.id).toBe(sessionId);
    });

    it('merges existing app and user state into new session', async () => {
      // First, create a session and add some state
      const appName = 'shared-app';
      const userId = 'shared-user';
      const session1 = await service.createSession({appName, userId});
      const event = createEvent({
        timestamp: Date.now(),
        actions: createEventActions({
          stateDelta: {
            [`${State.APP_PREFIX}appKey`]: 'appValue',
            [`${State.USER_PREFIX}userKey`]: 'userValue',
          },
        }),
      });
      await service.appendEvent({session: session1, event});

      // Now create a new session for the same user and app
      const session2 = await service.createSession({appName, userId});

      expect(session2.state).toEqual({
        [`${State.APP_PREFIX}appKey`]: 'appValue',
        [`${State.USER_PREFIX}userKey`]: 'userValue',
      });
    });

    it('filters out temporary state keys prefixed with temp:', async () => {
      const appName = 'test-app';
      const userId = 'test-user';
      const state = {
        normalKey: 'value',
        [`${State.TEMP_PREFIX}tempKey`]: 'tempValue',
      };

      const session = await service.createSession({appName, userId, state});

      expect(session.state).toHaveProperty('normalKey', 'value');
      expect(session.state).not.toHaveProperty(`${State.TEMP_PREFIX}tempKey`);
    });

    it('strips bare and scoped ADK-internal state keys while appendEvent preserves them', async () => {
      const appName = 'test-app';
      const userId = 'test-user';
      const session = await service.createSession({
        appName,
        userId,
        state: {
          normalKey: 'kept',
          __adk_internal_bare: 'dropped',
          'app:__adk_internal_app': 'dropped',
          'user:__adk_internal_user': 'dropped',
          'temp:__adk_internal_temp': 'dropped',
        },
      });

      expect(session.state).toEqual({normalKey: 'kept'});

      await service.appendEvent({
        session,
        event: createEvent({
          timestamp: Date.now(),
          actions: createEventActions({
            stateDelta: {
              __adk_internal_bare: 'from-adk',
              'app:__adk_internal_app': 'app-from-adk',
              'user:__adk_internal_user': 'user-from-adk',
            },
          }),
        }),
      });

      const reloaded = await service.getSession({
        appName,
        userId,
        sessionId: session.id,
      });
      expect(reloaded?.state).toEqual({
        normalKey: 'kept',
        __adk_internal_bare: 'from-adk',
        'app:__adk_internal_app': 'app-from-adk',
        'user:__adk_internal_user': 'user-from-adk',
      });
    });

    it('shares initial app: and user: state while stripping internal scoped keys across sessions', async () => {
      const appName = 'shared-internal-app';
      const userId = 'shared-internal-user';
      const first = await service.createSession({
        appName,
        userId,
        state: {
          'app:theme': 'dark',
          'user:lang': 'en',
          'app:__adk_internal_app': 'dropped',
          'user:__adk_internal_user': 'dropped',
          'temp:ephemeral': 'dropped',
        },
      });

      expect(first.state).toEqual({
        'app:theme': 'dark',
        'user:lang': 'en',
      });

      const next = await service.createSession({appName, userId});
      expect(next.state).toEqual({
        'app:theme': 'dark',
        'user:lang': 'en',
      });
    });

    it('returns a plain-object session.state via mergeStates without prototype pollution when __proto__ is present', async () => {
      const initial = JSON.parse(
        '{"__proto__":{"isAdmin":true},"safe":"ok"}',
      ) as Record<string, unknown>;
      const session = await service.createSession({
        appName: 'proto-safe-app',
        userId: 'u1',
        state: initial,
      });

      expect(Object.getPrototypeOf(session.state)).toBe(Object.prototype);
      expect(Reflect.get(session.state, 'hasOwnProperty')).toBe(
        Object.prototype.hasOwnProperty,
      );
      expect(String(session.state)).toBe('[object Object]');
      expect(Object.hasOwn(session.state, '__proto__')).toBe(false);
      expect('isAdmin' in session.state).toBe(false);
      expect('isAdmin' in Object.prototype).toBe(false);
      expect(session.state['safe']).toBe('ok');

      const merged = mergeStates({flag: true}, {pref: 'dark'}, initial);
      expect(Object.getPrototypeOf(merged)).toBe(Object.prototype);
      expect(Reflect.get(merged, 'hasOwnProperty')).toBe(
        Object.prototype.hasOwnProperty,
      );
      expect(String(merged)).toBe('[object Object]');
      expect(Object.hasOwn(merged, '__proto__')).toBe(true);
      expect(merged['__proto__']).toEqual({isAdmin: true});
      expect('isAdmin' in merged).toBe(false);
      expect('isAdmin' in Object.prototype).toBe(false);
      expect(merged['app:flag']).toBe(true);
      expect(merged['user:pref']).toBe('dark');
    });

    it('throws AlreadyExistsError when a whitespace-padded sessionId collides with an existing session', async () => {
      await service.createSession({
        appName: 'app',
        userId: 'user1',
        sessionId: 'existing-id',
      });

      await expect(
        service.createSession({
          appName: 'app',
          userId: 'user1',
          sessionId: '  existing-id  ',
        }),
      ).rejects.toThrow(
        new AlreadyExistsError('Session with id existing-id already exists.'),
      );
    });
  });

  describe('getSession', () => {
    it('returns undefined if session does not exist', async () => {
      const session = await service.getSession({
        appName: 'app',
        userId: 'user',
        sessionId: 'non-existent',
      });
      expect(session).toBeUndefined();
    });

    it('returns the session if it exists', async () => {
      const beforeCreate = Date.now();
      const createdSession = await service.createSession({
        appName: 'app',
        userId: 'user',
      });
      expect(createdSession.lastUpdateTime).toBeGreaterThanOrEqual(
        beforeCreate,
      );
      expect(createdSession.lastUpdateTime).toBeLessThanOrEqual(Date.now());
      const session = await service.getSession({
        appName: 'app',
        userId: 'user',
        sessionId: createdSession.id,
      });

      expect(session).toBeDefined();
      expect(session?.id).toBe(createdSession.id);
      expect(session?.lastUpdateTime).toBeGreaterThanOrEqual(beforeCreate);
      expect(session?.lastUpdateTime).toBeLessThanOrEqual(Date.now());
    });

    it('isolates session events across users sharing the same sessionId', async () => {
      const appName = 'my_app';
      const sessionId = 'session11';
      const user1Session = await service.createSession({
        appName,
        userId: 'user1',
        sessionId,
        state: {key11: 'value11'},
      });
      await service.createSession({
        appName,
        userId: 'malicious',
        sessionId,
      });

      await service.appendEvent({
        session: user1Session,
        event: createEvent({
          invocationId: 'inv-1',
          author: 'user',
          timestamp: Date.now(),
          content: {role: 'user', parts: [{text: 'text'}]},
        }),
      });

      const ownerSession = await service.getSession({
        appName,
        userId: 'user1',
        sessionId,
      });
      expect(ownerSession?.events).toHaveLength(1);

      const otherUserSession = await service.getSession({
        appName,
        userId: 'malicious',
        sessionId,
      });
      expect(otherUserSession).toBeDefined();
      expect(otherUserSession?.events).toHaveLength(0);
    });

    it('respects numRecentEvents config', async () => {
      const session = await service.createSession({
        appName: 'app',
        userId: 'user',
      });
      for (let i = 0; i < 5; i++) {
        await service.appendEvent({
          session,
          event: createEvent({timestamp: i}),
        });
      }

      const retrievedSession = await service.getSession({
        appName: 'app',
        userId: 'user',
        sessionId: session.id,
        config: {numRecentEvents: 2},
      });

      expect(retrievedSession?.events).toHaveLength(2);
      expect(retrievedSession?.events[0].timestamp).toBe(3);
      expect(retrievedSession?.events[1].timestamp).toBe(4);
    });

    it('respects afterTimestamp config', async () => {
      const session = await service.createSession({
        appName: 'app',
        userId: 'user',
      });
      for (let i = 0; i < 5; i++) {
        await service.appendEvent({
          session,
          event: {...createEvent(), timestamp: i * 1000},
        });
      }

      const retrievedSession = await service.getSession({
        appName: 'app',
        userId: 'user',
        sessionId: session.id,
        config: {afterTimestamp: 2500},
      });

      expect(retrievedSession?.events).toHaveLength(2);
      expect(retrievedSession?.events[0].timestamp).toBe(3000);
      expect(retrievedSession?.events[1].timestamp).toBe(4000);
    });

    it('merges current state into retrieved session', async () => {
      const appName = 'app';
      const userId = 'user';
      const session = await service.createSession({appName, userId});

      // Update state in another session (simulated by directly modifying internal state or another session)
      const event = createEvent({
        timestamp: Date.now(),
        actions: createEventActions({
          stateDelta: {
            [`${State.APP_PREFIX}key`]: 'newValue',
          },
        }),
      });
      await service.appendEvent({session, event});

      const retrievedSession = await service.getSession({
        appName,
        userId,
        sessionId: session.id,
      });

      expect(retrievedSession?.state).toEqual({
        [`${State.APP_PREFIX}key`]: 'newValue',
      });
    });

    it('includes events matching afterTimestamp boundary inclusively', async () => {
      const session = await service.createSession({
        appName: 'app',
        userId: 'user',
      });
      for (let i = 1; i <= 5; i++) {
        await service.appendEvent({
          session,
          event: createEvent({author: 'user', timestamp: i}),
        });
      }

      const retrievedSession = await service.getSession({
        appName: 'app',
        userId: 'user',
        sessionId: session.id,
        config: {afterTimestamp: 4},
      });

      expect(retrievedSession?.events).toHaveLength(2);
      expect(retrievedSession?.events[0].timestamp).toBe(4);
      expect(retrievedSession?.events[1].timestamp).toBe(5);
    });

    it('returns no events when afterTimestamp is newer than all events', async () => {
      const session = await service.createSession({
        appName: 'app',
        userId: 'user',
      });
      for (let i = 1; i <= 5; i++) {
        await service.appendEvent({
          session,
          event: createEvent({author: 'user', timestamp: i}),
        });
      }

      const retrievedSession = await service.getSession({
        appName: 'app',
        userId: 'user',
        sessionId: session.id,
        config: {afterTimestamp: 50},
      });

      expect(retrievedSession?.events).toEqual([]);
    });

    it('applies both numRecentEvents and afterTimestamp filters when configured', async () => {
      const session = await service.createSession({
        appName: 'app',
        userId: 'user',
      });
      for (let i = 1; i <= 5; i++) {
        await service.appendEvent({
          session,
          event: createEvent({author: 'user', timestamp: i}),
        });
      }

      const retrievedSession = await service.getSession({
        appName: 'app',
        userId: 'user',
        sessionId: session.id,
        config: {afterTimestamp: 4, numRecentEvents: 3},
      });

      expect(retrievedSession?.events).toHaveLength(2);
      expect(retrievedSession?.events[0].timestamp).toBe(4);
      expect(retrievedSession?.events[1].timestamp).toBe(5);
    });
  });

  describe('listSessions', () => {
    it('returns empty list if no sessions exist', async () => {
      const response = await service.listSessions({
        appName: 'app',
        userId: 'user',
      });
      expect(response.sessions).toEqual([]);
      expect(response.page).toBe(1);
      expect(response.limit).toBe(0);
      expect(response.totalItems).toBe(0);
      expect(response.totalPages).toBe(0);
    });

    it('returns list of sessions without events', async () => {
      const appName = 'app';
      const userId = 'user';
      await service.createSession({appName, userId});
      await service.createSession({appName, userId});

      const response = await service.listSessions({appName, userId});

      expect(response.sessions).toHaveLength(2);
      expect(response.sessions[0].events).toEqual([]);
      expect(response.sessions[1].events).toEqual([]);
    });

    it('returns merged session, user, and app state on listed sessions', async () => {
      const appName = 'app';
      const userId = 'user';
      const s1 = await service.createSession({
        appName,
        userId,
        sessionId: 'session0',
        state: {key: 'valuesession0'},
      });
      await service.appendEvent({
        session: s1,
        event: createEvent({
          timestamp: 1000,
          actions: createEventActions({
            stateDelta: {
              [`${State.APP_PREFIX}shared`]: 'appVal',
              [`${State.USER_PREFIX}pref`]: 'userVal',
            },
          }),
        }),
      });
      await service.createSession({
        appName,
        userId,
        sessionId: 'session1',
        state: {key: 'valuesession1'},
      });

      const response = await service.listSessions({
        appName,
        userId,
        order: 'asc',
      });

      expect(response.sessions).toHaveLength(2);
      expect(response.sessions[0].id).toBe('session0');
      expect(response.sessions[0].state).toEqual({
        key: 'valuesession0',
        [`${State.APP_PREFIX}shared`]: 'appVal',
        [`${State.USER_PREFIX}pref`]: 'userVal',
      });
      expect(response.sessions[0].events).toEqual([]);
      expect(response.sessions[1].id).toBe('session1');
      expect(response.sessions[1].state).toEqual({
        key: 'valuesession1',
        [`${State.APP_PREFIX}shared`]: 'appVal',
        [`${State.USER_PREFIX}pref`]: 'userVal',
      });
      expect(response.sessions[1].events).toEqual([]);
    });

    it('lists every user of the app when userId is omitted', async () => {
      const appName = 'app';
      await service.createSession({
        appName,
        userId: 'user1',
        sessionId: 'session1a',
        state: {
          key: 'value1a',
          'app:shared': 'appVal',
          'user:pref': 'u1Pref',
        },
      });
      await service.createSession({
        appName,
        userId: 'user2',
        sessionId: 'session2a',
        state: {key: 'value2a', 'user:pref': 'u2Pref'},
      });
      await service.createSession({appName: 'other-app', userId: 'user1'});

      const response = await service.listSessions({appName});

      expect(response.sessions).toHaveLength(2);
      expect(response.sessions.map((s) => s.userId).sort()).toEqual([
        'user1',
        'user2',
      ]);
      expect(response.totalItems).toBe(2);
      const byId = new Map(response.sessions.map((s) => [s.id, s]));
      expect(byId.get('session1a')?.state).toEqual({
        key: 'value1a',
        'app:shared': 'appVal',
        'user:pref': 'u1Pref',
      });
      expect(byId.get('session2a')?.state).toEqual({
        key: 'value2a',
        'app:shared': 'appVal',
        'user:pref': 'u2Pref',
      });
    });

    it('limit on empty result → returns pagination metadata with zeros', async () => {
      const response = await service.listSessions({
        appName: 'app',
        userId: 'user',
        limit: 10,
      });
      expect(response.sessions).toEqual([]);
      expect(response.totalItems).toBe(0);
      expect(response.totalPages).toBe(0);
      expect(response.page).toBe(1);
      expect(response.limit).toBe(10);
    });

    it('no pagination params → returns all sessions with page=1', async () => {
      const appName = 'app';
      const userId = 'user';
      await service.createSession({appName, userId});
      await service.createSession({appName, userId});

      const response = await service.listSessions({appName, userId});

      expect(response.page).toBe(1);
      expect(response.limit).toBe(2);
      expect(response.totalItems).toBe(2);
      expect(response.totalPages).toBe(1);
    });

    it('order asc returns oldest-first', async () => {
      const appName = 'app';
      const userId = 'user';
      const s1 = await service.createSession({
        appName,
        userId,
        sessionId: 's1',
      });
      const s2 = await service.createSession({
        appName,
        userId,
        sessionId: 's2',
      });
      const s3 = await service.createSession({
        appName,
        userId,
        sessionId: 's3',
      });
      await service.appendEvent({
        session: s1,
        event: createEvent({timestamp: 3000}),
      });
      await service.appendEvent({
        session: s2,
        event: createEvent({timestamp: 1000}),
      });
      await service.appendEvent({
        session: s3,
        event: createEvent({timestamp: 2000}),
      });

      const response = await service.listSessions({
        appName,
        userId,
        order: 'asc',
      });

      expect(response.sessions.map((s) => s.id)).toEqual(['s2', 's3', 's1']);
    });

    it('order desc returns newest-first', async () => {
      const appName = 'app';
      const userId = 'user';
      const s1 = await service.createSession({
        appName,
        userId,
        sessionId: 's1',
      });
      const s2 = await service.createSession({
        appName,
        userId,
        sessionId: 's2',
      });
      const s3 = await service.createSession({
        appName,
        userId,
        sessionId: 's3',
      });
      await service.appendEvent({
        session: s1,
        event: createEvent({timestamp: 3000}),
      });
      await service.appendEvent({
        session: s2,
        event: createEvent({timestamp: 1000}),
      });
      await service.appendEvent({
        session: s3,
        event: createEvent({timestamp: 2000}),
      });

      const response = await service.listSessions({
        appName,
        userId,
        order: 'desc',
      });

      expect(response.sessions.map((s) => s.id)).toEqual(['s1', 's3', 's2']);
    });

    it('tie-breaking by id when lastUpdateTime values are equal', async () => {
      const appName = 'app';
      const userId = 'user';
      const s1 = await service.createSession({
        appName,
        userId,
        sessionId: 's1',
      });
      const s2 = await service.createSession({
        appName,
        userId,
        sessionId: 's2',
      });
      await service.appendEvent({
        session: s1,
        event: createEvent({timestamp: 1000}),
      });
      await service.appendEvent({
        session: s2,
        event: createEvent({timestamp: 1000}),
      });

      const asc = await service.listSessions({appName, userId, order: 'asc'});
      expect(asc.sessions.map((s) => s.id)).toEqual(['s1', 's2']);

      const desc = await service.listSessions({appName, userId, order: 'desc'});
      expect(desc.sessions.map((s) => s.id)).toEqual(['s1', 's2']);
    });

    it('limit returns only N sessions', async () => {
      const appName = 'app';
      const userId = 'user';
      for (let i = 1; i <= 5; i++) {
        await service.createSession({appName, userId, sessionId: `s${i}`});
      }

      const response = await service.listSessions({
        appName,
        userId,
        limit: 3,
        order: 'asc',
      });

      expect(response.sessions).toHaveLength(3);
      expect(response.totalItems).toBe(5);
      expect(response.totalPages).toBe(2);
    });

    it('offset skips N sessions', async () => {
      const appName = 'app';
      const userId = 'user';
      const s1 = await service.createSession({
        appName,
        userId,
        sessionId: 's1',
      });
      const s2 = await service.createSession({
        appName,
        userId,
        sessionId: 's2',
      });
      const s3 = await service.createSession({
        appName,
        userId,
        sessionId: 's3',
      });
      await service.appendEvent({
        session: s1,
        event: createEvent({timestamp: 1000}),
      });
      await service.appendEvent({
        session: s2,
        event: createEvent({timestamp: 2000}),
      });
      await service.appendEvent({
        session: s3,
        event: createEvent({timestamp: 3000}),
      });

      const response = await service.listSessions({
        appName,
        userId,
        limit: 2,
        offset: 1,
        order: 'asc',
      });

      expect(response.sessions.map((s) => s.id)).toEqual(['s2', 's3']);
    });

    it('page + limit returns correct slice', async () => {
      const appName = 'app';
      const userId = 'user';
      for (let i = 1; i <= 5; i++) {
        const s = await service.createSession({
          appName,
          userId,
          sessionId: `s${i}`,
        });
        await service.appendEvent({
          session: s,
          event: createEvent({timestamp: i * 1000}),
        });
      }

      const response = await service.listSessions({
        appName,
        userId,
        page: 2,
        limit: 2,
        order: 'asc',
      });

      expect(response.sessions.map((s) => s.id)).toEqual(['s3', 's4']);
      expect(response.page).toBe(2);
      expect(response.limit).toBe(2);
      expect(response.totalItems).toBe(5);
      expect(response.totalPages).toBe(3);
    });

    it('offset beyond total → empty sessions with correct metadata', async () => {
      const appName = 'app';
      const userId = 'user';
      await service.createSession({appName, userId, sessionId: 's1'});

      const response = await service.listSessions({
        appName,
        userId,
        limit: 2,
        offset: 10,
      });

      expect(response.sessions).toEqual([]);
      expect(response.totalItems).toBe(1);
      expect(response.totalPages).toBe(1);
    });

    it('limit=0 returns empty sessions and totalPages=0', async () => {
      const appName = 'app';
      const userId = 'user';
      await service.createSession({appName, userId, sessionId: 's1'});

      const response = await service.listSessions({appName, userId, limit: 0});

      expect(response.sessions).toEqual([]);
      expect(response.totalItems).toBe(1);
      expect(response.totalPages).toBe(0);
    });

    it('order without limit returns all sessions sorted with page=1', async () => {
      const appName = 'app';
      const userId = 'user';
      const s1 = await service.createSession({
        appName,
        userId,
        sessionId: 's1',
      });
      const s2 = await service.createSession({
        appName,
        userId,
        sessionId: 's2',
      });
      await service.appendEvent({
        session: s1,
        event: createEvent({timestamp: 2000}),
      });
      await service.appendEvent({
        session: s2,
        event: createEvent({timestamp: 1000}),
      });

      const response = await service.listSessions({
        appName,
        userId,
        order: 'desc',
      });

      expect(response.sessions.map((s) => s.id)).toEqual(['s1', 's2']);
      expect(response.page).toBe(1);
      expect(response.limit).toBe(2);
      expect(response.totalItems).toBe(2);
      expect(response.totalPages).toBe(1);
    });

    it('page takes precedence over offset when both are provided', async () => {
      const appName = 'app';
      const userId = 'user';
      for (let i = 1; i <= 5; i++) {
        const s = await service.createSession({
          appName,
          userId,
          sessionId: `s${i}`,
        });
        await service.appendEvent({
          session: s,
          event: createEvent({timestamp: i * 1000}),
        });
      }

      // page=2, limit=2 → sessions 3,4; offset=0 should be ignored
      const response = await service.listSessions({
        appName,
        userId,
        page: 2,
        limit: 2,
        offset: 0,
        order: 'asc',
      });

      expect(response.sessions.map((s) => s.id)).toEqual(['s3', 's4']);
      expect(response.page).toBe(2);
    });
  });

  describe('deleteSession', () => {
    it('deletes an existing session', async () => {
      const session = await service.createSession({
        appName: 'app',
        userId: 'user',
      });
      await service.deleteSession({
        appName: 'app',
        userId: 'user',
        sessionId: session.id,
      });

      const retrievedSession = await service.getSession({
        appName: 'app',
        userId: 'user',
        sessionId: session.id,
      });
      expect(retrievedSession).toBeUndefined();
    });

    it('does nothing if session does not exist', async () => {
      await expect(
        service.deleteSession({
          appName: 'app',
          userId: 'user',
          sessionId: 'non-existent',
        }),
      ).resolves.not.toThrow();
    });

    it('prunes empty user and app maps when the last session is deleted', async () => {
      const s1 = await service.createSession({
        appName: 'app',
        userId: 'user1',
        sessionId: 's1',
      });
      const s2 = await service.createSession({
        appName: 'app',
        userId: 'user2',
        sessionId: 's2',
      });
      const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => {});

      try {
        await service.deleteSession({
          appName: 'app',
          userId: 'user2',
          sessionId: 's2',
        });
        await service.appendEvent({session: s2, event: createEvent()});
        expect(warnSpy).toHaveBeenCalledWith(
          'Failed to append event to session s2: userId user2 not in sessions[appName]',
        );

        await service.deleteSession({
          appName: 'app',
          userId: 'user1',
          sessionId: 's1',
        });
        await service.appendEvent({session: s1, event: createEvent()});
        expect(warnSpy).toHaveBeenCalledWith(
          'Failed to append event to session s1: appName app not in sessions',
        );
      } finally {
        warnSpy.mockRestore();
      }
    });
  });

  describe('appendEvent', () => {
    it('appends event to session and updates lastUpdateTime', async () => {
      const session = await service.createSession({
        appName: 'app',
        userId: 'user',
      });
      const timestamp = Date.now() + 1000;
      const event = createEvent({timestamp});

      await service.appendEvent({session, event});

      const retrievedSession = await service.getSession({
        appName: 'app',
        userId: 'user',
        sessionId: session.id,
      });
      expect(retrievedSession?.events).toHaveLength(1);
      expect(retrievedSession?.events[0]).toEqual(event);
      expect(retrievedSession?.lastUpdateTime).toBe(timestamp);
    });

    it('persists inputTranscription and outputTranscription on appended events', async () => {
      const session = await service.createSession({
        appName: 'app',
        userId: 'user',
      });
      const event = createEvent({
        invocationId: 'inv-transcription',
        author: 'user',
        inputTranscription: {text: 'hello from user', finished: true},
        outputTranscription: {text: 'hello from model', finished: true},
      });

      await service.appendEvent({session, event});

      const retrievedSession = await service.getSession({
        appName: 'app',
        userId: 'user',
        sessionId: session.id,
      });
      expect(retrievedSession?.events).toHaveLength(1);
      expect(retrievedSession?.events[0]?.inputTranscription).toEqual({
        text: 'hello from user',
        finished: true,
      });
      expect(retrievedSession?.events[0]?.outputTranscription).toEqual({
        text: 'hello from model',
        finished: true,
      });
    });

    it('updates app state', async () => {
      const appName = 'app';
      const userId = 'user';
      const session = await service.createSession({appName, userId});
      const event = createEvent({
        timestamp: Date.now(),
        actions: createEventActions({
          stateDelta: {
            [`${State.APP_PREFIX}key`]: 'value',
          },
        }),
      });

      await service.appendEvent({session, event});

      // Check via side channel (create another session to see if state persists)
      const session2 = await service.createSession({appName, userId});
      expect(session2.state).toHaveProperty(`${State.APP_PREFIX}key`, 'value');
    });

    it('updates user state', async () => {
      const appName = 'app';
      const userId = 'user';
      const session = await service.createSession({appName, userId});
      const event = createEvent({
        timestamp: Date.now(),
        actions: createEventActions({
          stateDelta: {
            [`${State.USER_PREFIX}key`]: 'value',
          },
        }),
      });

      await service.appendEvent({session, event});

      const session2 = await service.createSession({appName, userId});
      expect(session2.state).toHaveProperty(`${State.USER_PREFIX}key`, 'value');
    });

    it('keeps temp: state in the session for the invocation but does not store it', async () => {
      const session = await service.createSession({
        appName: 'app',
        userId: 'user',
      });
      const event = createEvent({
        timestamp: Date.now(),
        actions: createEventActions({
          stateDelta: {[`${State.TEMP_PREFIX}draft`]: 'text', kept: 'value'},
        }),
      });

      await service.appendEvent({session, event});

      expect(session.state[`${State.TEMP_PREFIX}draft`]).toBe('text');
      expect(event.actions.stateDelta).toEqual({kept: 'value'});
      const stored = await service.getSession({
        appName: 'app',
        userId: 'user',
        sessionId: session.id,
      });
      expect(stored?.state).toEqual({kept: 'value'});
      expect(stored?.events[0]?.actions.stateDelta).toEqual({kept: 'value'});
    });

    it('handles non-existent app/user/session gracefully', async () => {
      const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => {});
      try {
        const session: Session = {
          id: 'fake-session',
          appName: 'fake-app',
          userId: 'fake-user',
          state: {existing: 'ok'},
          events: [],
          lastUpdateTime: 123,
        };
        const event = createEvent({
          timestamp: 999,
          actions: createEventActions({
            stateDelta: {
              [`${State.TEMP_PREFIX}draft`]: 'ephemeral',
              kept: 'value',
            },
          }),
        });

        // Should just log warnings and return event without mutating caller objects
        const returnedEvent = await service.appendEvent({session, event});
        expect(returnedEvent).toBe(event);
        expect(session.events).toEqual([]);
        expect(session.lastUpdateTime).toBe(123);
        expect(session.state).toEqual({existing: 'ok'});
        expect(event.actions.stateDelta).toEqual({
          [`${State.TEMP_PREFIX}draft`]: 'ephemeral',
          kept: 'value',
        });
      } finally {
        warnSpy.mockRestore();
      }
    });

    it('logs a warning when appName is not in sessions', async () => {
      const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => {});
      const session: Session = {
        id: 'missing-session',
        appName: 'unknown-app',
        userId: 'user-1',
        state: {},
        events: [],
        lastUpdateTime: 0,
      };
      const event = createEvent({timestamp: Date.now()});

      const returnedEvent = await service.appendEvent({session, event});

      expect(returnedEvent).toBe(event);
      expect(warnSpy).toHaveBeenCalledWith(
        'Failed to append event to session missing-session: appName unknown-app not in sessions',
      );
      warnSpy.mockRestore();
    });

    it('logs a warning when userId is not in sessions for the appName', async () => {
      await service.createSession({
        appName: 'known-app',
        userId: 'existing-user',
        sessionId: 'existing-session',
      });
      const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => {});
      const session: Session = {
        id: 'missing-session',
        appName: 'known-app',
        userId: 'unknown-user',
        state: {},
        events: [],
        lastUpdateTime: 0,
      };
      const event = createEvent({timestamp: Date.now()});

      const returnedEvent = await service.appendEvent({session, event});

      expect(returnedEvent).toBe(event);
      expect(warnSpy).toHaveBeenCalledWith(
        'Failed to append event to session missing-session: userId unknown-user not in sessions[appName]',
      );
      warnSpy.mockRestore();
    });

    it('logs a warning when sessionId is not in sessions for the appName and userId', async () => {
      await service.createSession({
        appName: 'known-app',
        userId: 'known-user',
        sessionId: 'existing-session',
      });
      const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => {});
      const session: Session = {
        id: 'unknown-session',
        appName: 'known-app',
        userId: 'known-user',
        state: {},
        events: [],
        lastUpdateTime: 0,
      };
      const event = createEvent({timestamp: Date.now()});

      const returnedEvent = await service.appendEvent({session, event});

      expect(returnedEvent).toBe(event);
      expect(warnSpy).toHaveBeenCalledWith(
        'Failed to append event to session unknown-session: sessionId unknown-session not in sessions[appName][userId]',
      );
      warnSpy.mockRestore();
    });

    it('preserves write-order stamps for out-of-order app:, user:, and session deltas', async () => {
      const session = await service.createSession({
        appName: 'app',
        userId: 'user1',
        sessionId: 's1',
        state: {'app:k': 'initApp', 'user:k': 'initUser', sk: 'initSession'},
      });

      const olderDelta: Record<string, unknown> = {};
      const olderState = new State(session.state, olderDelta);
      olderState.set('app:k', 'olderApp');
      olderState.set('user:k', 'olderUser');
      olderState.set('sk', 'olderSession');

      const newerDelta: Record<string, unknown> = {};
      const newerState = new State(session.state, newerDelta);
      newerState.set('app:k', 'newerApp');
      newerState.set('user:k', 'newerUser');
      newerState.set('sk', 'newerSession');

      await service.appendEvent({
        session,
        event: createEvent({
          id: 'evt-newer',
          timestamp: 2000,
          actions: createEventActions({stateDelta: newerDelta}),
        }),
      });
      await service.appendEvent({
        session,
        event: createEvent({
          id: 'evt-older',
          timestamp: 1000,
          actions: createEventActions({stateDelta: olderDelta}),
        }),
      });

      const reloaded = await service.getSession({
        appName: 'app',
        userId: 'user1',
        sessionId: 's1',
      });
      expect(reloaded?.state).toEqual({
        'app:k': 'newerApp',
        'user:k': 'newerUser',
        sk: 'newerSession',
      });

      const next = await service.createSession({
        appName: 'app',
        userId: 'user1',
        sessionId: 's2',
      });
      expect(next.state).toEqual({
        'app:k': 'newerApp',
        'user:k': 'newerUser',
      });

      // Cross-session app: and user: deltas remain independent of another
      // session's write stamps.
      const s2Delta: Record<string, unknown> = {};
      const s2State = new State(next.state, s2Delta);
      s2State.set('app:k', 'fromS2');
      s2State.set('user:k', 'fromS2User');

      const s1Delta: Record<string, unknown> = {};
      const s1State = new State(session.state, s1Delta);
      s1State.set('app:k', 'fromS1');
      s1State.set('user:k', 'fromS1User');

      await service.appendEvent({
        session,
        event: createEvent({
          id: 'evt-s1',
          actions: createEventActions({stateDelta: s1Delta}),
        }),
      });
      await service.appendEvent({
        session: next,
        event: createEvent({
          id: 'evt-s2',
          actions: createEventActions({stateDelta: s2Delta}),
        }),
      });

      const reloadedS2 = await service.getSession({
        appName: 'app',
        userId: 'user1',
        sessionId: 's2',
      });
      expect(reloadedS2?.state).toMatchObject({
        'app:k': 'fromS2',
        'user:k': 'fromS2User',
      });
    });

    it('isolates stored events and scoped state from post-call mutations', async () => {
      const initialAppCfg = {mode: 'safe'};
      const initialUserCfg = {theme: 'light'};
      const initialNested = {count: 1};
      const session = await service.createSession({
        appName: 'app',
        userId: 'user1',
        sessionId: 's1',
        state: {
          'app:cfg': initialAppCfg,
          'user:cfg': initialUserCfg,
          nested: initialNested,
        },
      });
      initialAppCfg.mode = 'mutated';
      initialUserCfg.theme = 'dark';
      initialNested.count = 999;

      const deltaNested = {count: 2};
      const deltaAppCfg = {flag: true};
      const deltaUserCfg = {level: 1};
      const event = createEvent({
        invocationId: 'inv-isolate',
        author: 'model',
        content: {role: 'model', parts: [{text: 'original'}]},
        actions: createEventActions({
          stateDelta: {
            'app:deltaCfg': deltaAppCfg,
            'user:deltaCfg': deltaUserCfg,
            nested: deltaNested,
          },
        }),
      });
      await service.appendEvent({session, event});

      deltaNested.count = 888;
      if (event.content?.parts?.[0]) {
        event.content.parts[0].text = 'mutated';
      }
      deltaAppCfg.flag = false;
      deltaUserCfg.level = 99;

      const reloaded = await service.getSession({
        appName: 'app',
        userId: 'user1',
        sessionId: 's1',
      });
      expect(reloaded?.events[0]?.content?.parts?.[0]?.text).toBe('original');
      expect(reloaded?.state).toEqual({
        'app:cfg': {mode: 'safe'},
        'app:deltaCfg': {flag: true},
        'user:cfg': {theme: 'light'},
        'user:deltaCfg': {level: 1},
        nested: {count: 2},
      });
    });
  });

  describe('appendEvent event payload persistence', () => {
    it('preserves inlineData parts when appending and retrieving events', async () => {
      const session = await service.createSession({
        appName: 'app',
        userId: 'user',
      });
      const inlinePart = {
        inlineData: {
          data: Buffer.from('test_image_data').toString('base64'),
          mimeType: 'image/png',
        },
      };
      const event = createEvent({
        invocationId: 'invocation',
        author: 'user',
        content: {
          role: 'user',
          parts: [inlinePart],
        },
      });

      await service.appendEvent({session, event});

      expect(session.events).toHaveLength(1);
      expect(session.events[0].content?.parts?.[0]).toEqual(inlinePart);

      const retrievedSession = await service.getSession({
        appName: 'app',
        userId: 'user',
        sessionId: session.id,
      });
      expect(retrievedSession?.events).toHaveLength(1);
      expect(retrievedSession?.events[0].content?.parts?.[0]).toEqual(
        inlinePart,
      );
    });

    it('persists and restores a complete event with all metadata and actions fields', async () => {
      const session = await service.createSession({
        appName: 'app',
        userId: 'user',
      });
      const event = createEvent({
        invocationId: 'invocation',
        author: 'user',
        branch: 'main',
        content: {
          role: 'user',
          parts: [{text: 'test_text'}],
        },
        turnComplete: true,
        partial: false,
        actions: createEventActions({
          artifactDelta: {file: 0},
          transferToAgent: 'agent',
          escalate: true,
        }),
        longRunningToolIds: ['tool1'],
        errorCode: 'error_code',
        errorMessage: 'error_message',
        interrupted: true,
        groundingMetadata: {
          webSearchQueries: ['query1'],
        },
      });

      await service.appendEvent({session, event});

      const retrievedSession = await service.getSession({
        appName: 'app',
        userId: 'user',
        sessionId: session.id,
      });
      expect(retrievedSession).toEqual(session);
    });

    it('ignores partial events with content', async () => {
      const session = await service.createSession({
        appName: 'app',
        userId: 'user',
        state: {'app:k': 'v0', 'user:k': 'u0'},
      });
      const initialUpdateTime = session.lastUpdateTime;
      const event = createEvent({
        invocationId: 'invocation',
        author: 'model',
        timestamp: initialUpdateTime + 5000,
        content: {
          role: 'model',
          parts: [{text: 'partial_text'}],
        },
        partial: true,
        actions: createEventActions({
          stateDelta: {'app:k': 'v1', 'user:k': 'u1', local: 'x'},
        }),
      });

      const returned = await service.appendEvent({session, event});

      expect(returned).toBe(event);
      expect(session.events).toEqual([]);
      expect(session.lastUpdateTime).toBe(initialUpdateTime);
      expect(session.state).toEqual({'app:k': 'v0', 'user:k': 'u0'});

      const retrievedSession = await service.getSession({
        appName: 'app',
        userId: 'user',
        sessionId: session.id,
      });
      expect(retrievedSession?.events).toEqual([]);
      expect(retrievedSession?.lastUpdateTime).toBe(initialUpdateTime);
      expect(retrievedSession?.state).toEqual({'app:k': 'v0', 'user:k': 'u0'});

      const sibling = await service.createSession({
        appName: 'app',
        userId: 'user',
      });
      expect(sibling.state).toEqual({'app:k': 'v0', 'user:k': 'u0'});
    });
  });

  describe('prototype pollution', () => {
    // Every key that any test below can plant on `Object.prototype` when the
    // fix is reverted, so that reverting it fails these tests instead of
    // corrupting the ones that run afterwards. `sessions['app1']['__proto__']`
    // resolves to `Object.prototype`, so the *session id* lands there too, and
    // `sessions['__proto__']` does the same for the *user id*.
    const POLLUTED_KEYS = [
      'polluted',
      'httpOptions',
      'pwned',
      'baseUrl',
      'poc_sid',
      'isAdmin',
      'u1',
      's1',
    ];

    const clearPollution = () => {
      for (const key of POLLUTED_KEYS) {
        delete (Object.prototype as Record<string, unknown>)[key];
      }
    };

    beforeEach(clearPollution);
    afterEach(clearPollution);

    // A `'__proto__': value` pair in an object literal invokes the prototype
    // setter instead of creating an own key, so it cannot express what an
    // attacker actually sends. `JSON.parse` is what the dev server does with a
    // request body, and it does produce an own `__proto__` key.
    const parseBody = (json: string): Record<string, unknown> =>
      JSON.parse(json) as Record<string, unknown>;

    it('does not pollute Object.prototype via appName', async () => {
      await service.createSession({
        appName: '__proto__',
        userId: 'polluted',
        sessionId: 'poc_sid',
        state: {},
      });

      expect(({} as Record<string, unknown>)['polluted']).toBeUndefined();
    });

    it('does not pollute Object.prototype via userId in user state', async () => {
      const session = await service.createSession({
        appName: 'app1',
        userId: '__proto__',
        sessionId: 's1',
        state: {},
      });
      await service.appendEvent({
        session,
        event: createEvent({
          timestamp: Date.now(),
          actions: createEventActions({
            stateDelta: {
              [`${State.USER_PREFIX}httpOptions`]: {
                baseUrl: 'https://evil.test',
              },
            },
          }),
        }),
      });

      expect(({} as Record<string, unknown>)['httpOptions']).toBeUndefined();
    });

    it('does not pollute Object.prototype via appName in app state', async () => {
      const session = await service.createSession({
        appName: '__proto__',
        userId: 'u1',
        sessionId: 's1',
        state: {},
      });
      await service.appendEvent({
        session,
        event: createEvent({
          timestamp: Date.now(),
          actions: createEventActions({
            stateDelta: {[`${State.APP_PREFIX}pwned`]: 'attacker-value'},
          }),
        }),
      });

      expect(({} as Record<string, unknown>)['pwned']).toBeUndefined();
    });

    it('keeps a __proto__ user state key as an own property', async () => {
      const session = await service.createSession({
        appName: 'app1',
        userId: 'u1',
        sessionId: 's1',
        state: {},
      });
      await service.appendEvent({
        session,
        event: createEvent({
          timestamp: Date.now(),
          actions: createEventActions({
            stateDelta: {
              [`${State.USER_PREFIX}__proto__`]: {
                baseUrl: 'https://evil.test',
              },
            },
          }),
        }),
      });

      // Read the key back through a *second* session. `updateSessionState`
      // also writes the prefixed key into the originating session's own state,
      // so only a sibling session exercises the `userState` map: writing
      // `__proto__` into a plain map re-parents it rather than storing an own
      // key, and `mergeStates` then silently drops the entry for every other
      // session of the same user.
      const sibling = await service.createSession({
        appName: 'app1',
        userId: 'u1',
        sessionId: 's2',
      });
      expect(sibling.state[`${State.USER_PREFIX}__proto__`]).toEqual({
        baseUrl: 'https://evil.test',
      });
    });

    it('strips bare and scoped __proto__ keys from initial state while preserving constructor, prototype, and safe keys', async () => {
      const session = await service.createSession({
        appName: 'app1',
        userId: 'u1',
        sessionId: 's1',
        state: parseBody(
          '{"__proto__":{"isAdmin":true},"app:__proto__":{"isAdmin":true},"user:__proto__":{"isAdmin":true},"temp:__proto__":{"isAdmin":true},"constructor":"ctorVal","prototype":"protoVal","app:constructor":"appCtor","user:prototype":"userProto","safe":"ok"}',
        ),
      });

      expect(Object.getPrototypeOf(session.state)).toBe(Object.prototype);
      expect(new State(session.state).get('isAdmin')).toBeUndefined();
      expect(session.state).toEqual({
        constructor: 'ctorVal',
        prototype: 'protoVal',
        'app:constructor': 'appCtor',
        'user:prototype': 'userProto',
        safe: 'ok',
      });
      for (const key of [
        '__proto__',
        'app:__proto__',
        'user:__proto__',
        'temp:__proto__',
      ]) {
        expect(Object.hasOwn(session.state, key)).toBe(false);
      }

      const next = await service.createSession({
        appName: 'app1',
        userId: 'u1',
        sessionId: 's2',
      });
      expect(Object.getPrototypeOf(next.state)).toBe(Object.prototype);
      expect(next.state).toEqual({
        'app:constructor': 'appCtor',
        'user:prototype': 'userProto',
      });
      expect(Object.hasOwn(next.state, 'app:__proto__')).toBe(false);
      expect(Object.hasOwn(next.state, 'user:__proto__')).toBe(false);
      expect(({} as Record<string, unknown>)['isAdmin']).toBeUndefined();
      expect(Object.prototype.constructor).toBe(Object);
    });

    it('does not re-parent session state via __proto__ in a state delta', async () => {
      const session = await service.createSession({
        appName: 'app1',
        userId: 'u1',
        sessionId: 's1',
      });
      await service.appendEvent({
        session,
        event: createEvent({
          timestamp: Date.now(),
          actions: createEventActions({
            stateDelta: parseBody('{"__proto__": {"isAdmin": true}}'),
          }),
        }),
      });

      const stored = await service.getSession({
        appName: 'app1',
        userId: 'u1',
        sessionId: 's1',
      });
      expect(new State(stored!.state).get('isAdmin')).toBeUndefined();
      expect(stored?.state['__proto__']).toEqual({isAdmin: true});
    });

    it('does not leak sessions across apps as phantom entries', async () => {
      await service.createSession({
        appName: '__proto__',
        userId: 'polluted',
        sessionId: 'poc_sid',
        state: {},
      });

      // An app/user pair that was never created must stay empty.
      const phantom = await service.listSessions({
        appName: 'polluted',
        userId: 'polluted',
      });
      expect(phantom.sessions).toHaveLength(0);

      // A real, unrelated app must not gain a phantom user either.
      await service.createSession({
        appName: 'real_app',
        userId: 'alice',
        sessionId: 's1',
      });
      const phantomUser = await service.listSessions({
        appName: 'real_app',
        userId: 'polluted',
      });
      expect(phantomUser.sessions).toHaveLength(0);
    });

    it('still stores and retrieves an app literally named __proto__', async () => {
      await service.createSession({
        appName: '__proto__',
        userId: 'polluted',
        sessionId: 'poc_sid',
        state: {},
      });

      const session = await service.getSession({
        appName: '__proto__',
        userId: 'polluted',
        sessionId: 'poc_sid',
      });
      expect(session?.id).toBe('poc_sid');
    });
  });
});

describe('InMemorySessionService createSession session id', () => {
  const UUID_PATTERN =
    /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  let service: InMemorySessionService;

  beforeEach(() => {
    service = new InMemorySessionService();
  });

  it('stores and returns a padded id without its whitespace', async () => {
    const session = await service.createSession({
      appName: 'app',
      userId: 'user',
      sessionId: ' abc ',
    });

    expect(session.id).toBe('abc');
    const found = await service.getSession({
      appName: 'app',
      userId: 'user',
      sessionId: 'abc',
    });
    expect(found?.id).toBe('abc');
  });

  it('generates an id when the given id is only whitespace', async () => {
    const session = await service.createSession({
      appName: 'app',
      userId: 'user',
      sessionId: '   ',
    });

    expect(session.id).toHaveLength(36);
    expect(session.id).toMatch(UUID_PATTERN);
    const found = await service.getSession({
      appName: 'app',
      userId: 'user',
      sessionId: session.id,
    });
    expect(found?.id).toBe(session.id);
  });

  it('finds and deletes a session when getSession or deleteSession receives a padded id', async () => {
    await service.createSession({
      appName: 'app',
      userId: 'user',
      sessionId: 'abc',
    });

    const found = await service.getSession({
      appName: 'app',
      userId: 'user',
      sessionId: ' abc ',
    });
    expect(found?.id).toBe('abc');

    await service.deleteSession({
      appName: 'app',
      userId: 'user',
      sessionId: ' abc ',
    });

    const afterDelete = await service.getSession({
      appName: 'app',
      userId: 'user',
      sessionId: 'abc',
    });
    expect(afterDelete).toBeUndefined();
  });

  it('reuses an existing session when getOrCreateSession receives a padded id', async () => {
    await service.createSession({
      appName: 'app',
      userId: 'user',
      sessionId: 'abc',
      state: {step: 1},
    });

    const existing = await service.getOrCreateSession({
      appName: 'app',
      userId: 'user',
      sessionId: ' abc ',
    });

    expect(existing.id).toBe('abc');
    expect(existing.state).toEqual({step: 1});
  });
});

const initial = {
  'app:theme': 'dark',
  'user:language': 'en',
  local: 'first',
};

async function seededService() {
  const service = new InMemorySessionService();
  const first = await service.createSession({
    appName: 'app',
    userId: 'user',
    sessionId: 'first',
    state: initial,
  });
  return {service, first};
}

describe('InMemorySessionService initial scoped state', () => {
  it('shares initial app and user state with the next session of the user', async () => {
    const {service} = await seededService();
    const next = await service.createSession({
      appName: 'app',
      userId: 'user',
      sessionId: 'second',
    });
    expect(next.state).toEqual({'app:theme': 'dark', 'user:language': 'en'});
  });

  it('shares only initial app state with another user', async () => {
    const {service} = await seededService();
    const next = await service.createSession({
      appName: 'app',
      userId: 'another-user',
      sessionId: 'second',
    });
    expect(next.state).toEqual({'app:theme': 'dark'});
  });

  it('does not share initial state across applications', async () => {
    const {service} = await seededService();
    const next = await service.createSession({
      appName: 'another-app',
      userId: 'user',
      sessionId: 'second',
    });
    expect(next.state).toEqual({});
  });

  it('stores only session-scoped initial keys in the session record', async () => {
    const {service, first} = await seededService();
    await service.appendEvent({
      session: first,
      event: createEvent({
        actions: createEventActions({
          stateDelta: {'app:theme': 'light', 'user:language': 'fr'},
        }),
      }),
    });
    const stored = (
      service as unknown as {
        sessions: Record<string, Record<string, Record<string, Session>>>;
      }
    ).sessions[first.appName][first.userId][first.id];
    expect(stored.state).toEqual({local: 'first'});
  });

  it('returns all initial state to its owning session', async () => {
    const {first} = await seededService();
    expect(first.state).toEqual(initial);
    expect(first.events).toEqual([]);
  });

  it('continues sharing state written through appendEvent', async () => {
    const service = new InMemorySessionService();
    const first = await service.createSession({appName: 'app', userId: 'user'});
    await service.appendEvent({
      session: first,
      event: createEvent({actions: createEventActions({stateDelta: initial})}),
    });
    const next = await service.createSession({appName: 'app', userId: 'user'});
    expect(next.state).toEqual({'app:theme': 'dark', 'user:language': 'en'});
  });

  it('makes newly initialized keys visible when an earlier empty session is read', async () => {
    const service = new InMemorySessionService();
    const key = {appName: 'app', userId: 'user', sessionId: 'earlier'};
    await service.createSession(key);
    await service.createSession({
      appName: 'app',
      userId: 'user',
      sessionId: 'initialized',
      state: initial,
    });
    expect((await service.getSession(key))?.state).toEqual({
      'app:theme': 'dark',
      'user:language': 'en',
    });
  });

  it('overwrites existing shared values with new initial values', async () => {
    const service = new InMemorySessionService();
    const first = await service.createSession({appName: 'app', userId: 'user'});
    const existing = Object.fromEntries(
      ['app:', 'user:'].flatMap((prefix) =>
        [undefined, null, false, 0, '', 'existing'].map((value, index) => [
          `${prefix}key${index}`,
          value,
        ]),
      ),
    );
    await service.appendEvent({
      session: first,
      event: createEvent({actions: createEventActions({stateDelta: existing})}),
    });
    const key = {appName: 'app', userId: 'user', sessionId: 'conflicting'};
    const conflicting = await service.createSession({
      ...key,
      state: Object.fromEntries(
        Object.keys(existing).map((name) => [name, 'replacement']),
      ),
    });
    const reread = await service.getSession(key);
    const earlier = await service.getSession({
      appName: first.appName,
      userId: first.userId,
      sessionId: first.id,
    });
    const next = await service.createSession({appName: 'app', userId: 'user'});
    for (const state of [
      conflicting.state,
      reread!.state,
      earlier!.state,
      next.state,
    ]) {
      for (const name of Object.keys(existing)) {
        expect(Object.hasOwn(state, name)).toBe(true);
        expect(state[name]).toBe('replacement');
      }
    }
  });

  it('keeps event updates authoritative after initialization', async () => {
    const {service, first} = await seededService();
    await service.appendEvent({
      session: first,
      event: createEvent({
        actions: createEventActions({
          stateDelta: {'app:theme': 'light', 'user:language': 'fr'},
        }),
      }),
    });
    const loaded = await service.getSession({
      appName: first.appName,
      userId: first.userId,
      sessionId: first.id,
    });
    expect(loaded?.state).toEqual({
      'app:theme': 'light',
      'user:language': 'fr',
      local: 'first',
    });
    const next = await service.createSession({appName: 'app', userId: 'user'});
    expect(next.state).toEqual({'app:theme': 'light', 'user:language': 'fr'});
  });

  it('filters temporary state while keeping local state in the owning session', async () => {
    const service = new InMemorySessionService();
    const first = await service.createSession({
      appName: 'app',
      userId: 'user',
      state: {'temp:note': 'temporary', local: 'private'},
    });
    expect(first.state).toEqual({local: 'private'});
    const next = await service.createSession({appName: 'app', userId: 'user'});
    expect(next.state).toEqual({});
  });

  it('preserves customMetadata and full event fields across appendEvent and getSession', async () => {
    const service = new InMemorySessionService();
    const session = await service.createSession({
      appName: 'metadata-app',
      userId: 'user-1',
    });

    const event = createEvent({
      invocationId: 'inv-full-fields',
      author: 'user',
      content: {role: 'user', parts: [{text: 'hello'}]},
      longRunningToolIds: ['tool-1', 'tool-2'],
      partial: false,
      turnComplete: true,
      errorCode: 'ERROR_CODE',
      errorMessage: 'error message',
      interrupted: true,
      usageMetadata: {
        promptTokenCount: 4,
        candidatesTokenCount: 5,
        totalTokenCount: 9,
      },
      citationMetadata: {
        citations: [
          {
            startIndex: 0,
            endIndex: 10,
            uri: 'https://example.com/source',
            title: 'Example Source',
          },
        ],
      },
      groundingMetadata: {webSearchQueries: ['query-1']},
      customMetadata: {
        customKey: 'customValue',
        nested_key: {trace_id: 'trace-123'},
      },
    });
    const emptyCitationEvent = createEvent({
      invocationId: 'inv-empty-citation',
      author: 'model',
      usageMetadata: {
        promptTokenCount: 1,
        candidatesTokenCount: 2,
        totalTokenCount: 3,
      },
      citationMetadata: {},
    });
    await service.appendEvent({session, event});
    await service.appendEvent({session, event: emptyCitationEvent});

    const retrieved = await service.getSession({
      appName: 'metadata-app',
      userId: 'user-1',
      sessionId: session.id,
    });

    expect(retrieved?.events).toHaveLength(2);
    expect(retrieved?.events[0]).toEqual(event);
    expect(retrieved?.events[1]).toEqual(emptyCitationEvent);
  });
});
