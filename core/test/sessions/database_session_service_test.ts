/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  createEvent,
  createEventActions,
  createSession,
  DatabaseSessionService,
  Event,
  isStaleSessionError,
  StaleSessionError,
  State,
} from '@google/adk';
import {LockMode, MikroORM} from '@mikro-orm/core';
import {SqliteDriver} from '@mikro-orm/sqlite';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';
import {isDatabaseConnectionString} from '../../src/sessions/database_session_service.js';
import {validateDatabaseSchemaVersion} from '../../src/sessions/db/operations.js';
import {
  ENTITIES,
  StorageEvent,
  StorageMetadata,
  StorageSession,
  StorageUserState,
} from '../../src/sessions/db/schema.js';
import {
  getDeltaWriteStamp,
  getStateWriteStamp,
  recordStateWrite,
  shouldApplyDeltaWrite,
} from '../../src/sessions/state_write_order.js';

describe('DatabaseSessionService', () => {
  let service: DatabaseSessionService;

  beforeEach(async () => {
    service = new DatabaseSessionService({
      dbName: ':memory:',
      driver: SqliteDriver,
      allowGlobalContext: true, // simplified for tests
    });
    await service.init();
  });

  afterEach(async () => {
    // MikroORM closing
    const orm = (service as unknown as {orm: MikroORM}).orm;
    if (orm) {
      await orm.close();
    }
  });

  it('should create a session', async () => {
    const session = await service.createSession({
      appName: 'test-app',
      userId: 'test-user',
      state: {'foo': 'bar'},
      sessionId: 'test-session-id',
    });

    expect(session.id).toBe('test-session-id');
    expect(session.appName).toBe('test-app');
    expect(session.userId).toBe('test-user');
    expect(session.state['foo']).toBe('bar');
  });

  it('should filter out temporary state keys prefixed with temp: on creation', async () => {
    const session = await service.createSession({
      appName: 'test-app',
      userId: 'test-user',
      state: {
        'foo': 'bar',
        [`${State.TEMP_PREFIX}temp`]: 'value',
      },
      sessionId: 'test-session-id-2',
    });

    expect(session.id).toBe('test-session-id-2');
    expect(session.state['foo']).toBe('bar');
    expect(session.state[`${State.TEMP_PREFIX}temp`]).toBeUndefined();
  });

  it('persists customMetadata and full event fields across appendEvent and getSession', async () => {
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
      groundingMetadata: {webSearchQueries: ['query-1']},
      customMetadata: {
        customKey: 'customValue',
        nested_key: {trace_id: 'trace-123'},
      },
    });
    await service.appendEvent({session, event});

    const retrieved = await service.getSession({
      appName: 'metadata-app',
      userId: 'user-1',
      sessionId: session.id,
    });

    expect(retrieved?.events).toHaveLength(1);
    expect(retrieved?.events[0]).toEqual({
      id: event.id,
      invocationId: 'inv-full-fields',
      author: 'user',
      actions: event.actions,
      timestamp: event.timestamp,
      content: {role: 'user', parts: [{text: 'hello'}]},
      longRunningToolIds: ['tool-1', 'tool-2'],
      partial: false,
      turnComplete: true,
      errorCode: 'ERROR_CODE',
      errorMessage: 'error message',
      interrupted: true,
      groundingMetadata: {webSearchQueries: ['query-1']},
      customMetadata: {
        customKey: 'customValue',
        nested_key: {trace_id: 'trace-123'},
      },
    });
  });

  describe('internal state boundaries and __proto__ hardening', () => {
    it('strips bare and scoped ADK-internal keys in createSession while preserving them in appendEvent', async () => {
      const session = await service.createSession({
        appName: 'internal-app',
        userId: 'u1',
        sessionId: 's1',
        state: {
          kept: 'yes',
          __adk_internal_bare: 'dropped',
          'app:__adk_internal_app': 'dropped',
          'user:__adk_internal_user': 'dropped',
          'temp:__adk_internal_temp': 'dropped',
        },
      });

      expect(session.state).toEqual({kept: 'yes'});

      await service.appendEvent({
        session,
        event: createEvent({
          timestamp: Date.now(),
          actions: createEventActions({
            stateDelta: {
              __adk_internal_bare: 'persisted',
              'app:__adk_internal_app': 'app-persisted',
              'user:__adk_internal_user': 'user-persisted',
              'temp:__adk_internal_temp': 'ephemeral',
            },
          }),
        }),
      });

      expect(session.state['temp:__adk_internal_temp']).toBe('ephemeral');

      const reloaded = await service.getSession({
        appName: 'internal-app',
        userId: 'u1',
        sessionId: 's1',
      });
      expect(reloaded?.state).toEqual({
        kept: 'yes',
        __adk_internal_bare: 'persisted',
        'app:__adk_internal_app': 'app-persisted',
        'user:__adk_internal_user': 'user-persisted',
      });
    });

    it('strips __proto__, app:__proto__, and user:__proto__ from state and stored eventData while preserving write-order stamps', async () => {
      const initialState = JSON.parse(
        '{"__proto__":{"polluted":true},"app:__proto__":{"polluted":true},"user:__proto__":{"polluted":true},"safe":"init"}',
      ) as Record<string, unknown>;

      const session = await service.createSession({
        appName: 'proto-app',
        userId: 'u1',
        sessionId: 's1',
        state: initialState,
      });

      expect(session.state).toEqual({safe: 'init'});
      expect([Object.prototype, null]).toContain(
        Object.getPrototypeOf(session.state),
      );
      expect(session.state['polluted']).toBeUndefined();
      expect('polluted' in session.state).toBe(false);
      expect(Object.hasOwn(session.state, '__proto__')).toBe(false);
      expect(Object.hasOwn(session.state, 'app:__proto__')).toBe(false);
      expect(Object.hasOwn(session.state, 'user:__proto__')).toBe(false);

      const delta = JSON.parse(
        '{"__proto__":{"polluted":true},"app:__proto__":{"polluted":true},"user:__proto__":{"polluted":true},"safe":"updated"}',
      ) as Record<string, unknown>;
      recordStateWrite(session.state, delta, 'safe');
      const expectedStamp = getDeltaWriteStamp(delta, 'safe');

      const event = createEvent({
        timestamp: Date.now(),
        actions: createEventActions({stateDelta: delta}),
      });
      await service.appendEvent({session, event});

      expect(getDeltaWriteStamp(event.actions.stateDelta, 'safe')).toBe(
        expectedStamp,
      );
      expect([Object.prototype, null]).toContain(
        Object.getPrototypeOf(session.state),
      );
      expect(session.state['polluted']).toBeUndefined();

      const reloaded = await service.getSession({
        appName: 'proto-app',
        userId: 'u1',
        sessionId: 's1',
      });
      expect(reloaded).toBeDefined();
      if (!reloaded) {
        throw new Error('Expected session to be reloaded');
      }
      expect(reloaded.state).toEqual({safe: 'updated'});
      expect([Object.prototype, null]).toContain(
        Object.getPrototypeOf(reloaded.state),
      );
      expect(reloaded.state['polluted']).toBeUndefined();
      expect(Object.hasOwn(reloaded.state, '__proto__')).toBe(false);
      expect(Object.hasOwn(reloaded.state, 'app:__proto__')).toBe(false);
      expect(Object.hasOwn(reloaded.state, 'user:__proto__')).toBe(false);

      const persistedDelta = reloaded.events[0]?.actions.stateDelta;
      expect(persistedDelta).toBeDefined();
      if (!persistedDelta) {
        throw new Error('Expected persisted event stateDelta to be defined');
      }
      expect(persistedDelta).toEqual({safe: 'updated'});
      expect([Object.prototype, null]).toContain(
        Object.getPrototypeOf(persistedDelta),
      );
      expect(persistedDelta['polluted']).toBeUndefined();
      expect(Object.hasOwn(persistedDelta, '__proto__')).toBe(false);
      expect(Object.hasOwn(persistedDelta, 'app:__proto__')).toBe(false);
      expect(Object.hasOwn(persistedDelta, 'user:__proto__')).toBe(false);
    });

    it('skips stale stamped deltas without rolling back live or stored state and preserves write-order stamps', async () => {
      const session = await service.createSession({
        appName: 'write-order-app',
        userId: 'u1',
        sessionId: 's-order',
        state: {
          attempts: 0,
          'app:version': 'v0',
          'user:tier': 'basic',
        },
      });

      const olderDelta: Record<string, unknown> = {};
      const olderState = new State(session.state, olderDelta);
      olderState.set('attempts', 1);
      olderState.set('app:version', 'v1');
      olderState.set('user:tier', 'silver');
      olderState.set('temp:scratch', 'old-temp');

      const newerDelta: Record<string, unknown> = {};
      const newerState = new State(session.state, newerDelta);
      newerState.set('attempts', 2);
      newerState.set('app:version', 'v2');
      newerState.set('user:tier', 'gold');
      newerState.set('temp:scratch', 'new-temp');

      const newerStamp = getStateWriteStamp(session.state, 'attempts');
      expect(newerStamp).toBeDefined();

      // Commit the older stamped event first: storage persists A's commit
      // while live session.state preserves B's newer uncommitted writes.
      const olderEvent = createEvent({
        id: 'evt-older',
        invocationId: 'inv-1',
        timestamp: session.lastUpdateTime + 1000,
        actions: createEventActions({stateDelta: olderDelta}),
      });
      await service.appendEvent({session, event: olderEvent});

      expect(session.state['attempts']).toBe(2);
      expect(session.state['app:version']).toBe('v2');
      expect(session.state['user:tier']).toBe('gold');
      expect(session.state['temp:scratch']).toBe('new-temp');
      expect(getStateWriteStamp(session.state, 'attempts')).toBe(newerStamp);

      const afterOlderStored = await service.getSession({
        appName: 'write-order-app',
        userId: 'u1',
        sessionId: 's-order',
      });
      expect(afterOlderStored?.state['attempts']).toBe(1);
      expect(afterOlderStored?.state['app:version']).toBe('v1');
      expect(afterOlderStored?.state['user:tier']).toBe('silver');

      // An unrelated intermediate commit keeps both the uncommitted live
      // values/stamps and the committed storage values.
      await service.appendEvent({
        session,
        event: createEvent({
          id: 'evt-mid',
          invocationId: 'inv-1',
          timestamp: session.lastUpdateTime + 1000,
          actions: createEventActions({stateDelta: {unrelated: 'ok'}}),
        }),
      });
      expect(session.state['attempts']).toBe(2);
      expect(session.state['app:version']).toBe('v2');
      expect(session.state['user:tier']).toBe('gold');
      expect(session.state['temp:scratch']).toBe('new-temp');
      expect(getStateWriteStamp(session.state, 'attempts')).toBe(newerStamp);

      const afterMidStored = await service.getSession({
        appName: 'write-order-app',
        userId: 'u1',
        sessionId: 's-order',
      });
      expect(afterMidStored?.state['attempts']).toBe(1);
      expect(afterMidStored?.state['app:version']).toBe('v1');
      expect(afterMidStored?.state['user:tier']).toBe('silver');
      expect(afterMidStored?.state['unrelated']).toBe('ok');

      // Committing the newer stamped event updates storage to B's values.
      const newerEvent = createEvent({
        id: 'evt-newer',
        invocationId: 'inv-1',
        timestamp: session.lastUpdateTime + 1000,
        actions: createEventActions({stateDelta: newerDelta}),
      });
      await service.appendEvent({session, event: newerEvent});

      expect(session.state['attempts']).toBe(2);
      expect(session.state['app:version']).toBe('v2');
      expect(session.state['user:tier']).toBe('gold');
      expect(session.state['temp:scratch']).toBe('new-temp');

      const afterNewerStored = await service.getSession({
        appName: 'write-order-app',
        userId: 'u1',
        sessionId: 's-order',
      });
      expect(afterNewerStored?.state['attempts']).toBe(2);
      expect(afterNewerStored?.state['app:version']).toBe('v2');
      expect(afterNewerStored?.state['user:tier']).toBe('gold');
      expect(afterNewerStored?.state['unrelated']).toBe('ok');

      // A late older commit arriving after B committed must be rejected in
      // both live session.state and storage.
      const lateOlderEvent = createEvent({
        id: 'evt-late-older',
        invocationId: 'inv-1',
        timestamp: session.lastUpdateTime + 1000,
        actions: createEventActions({stateDelta: olderDelta}),
      });
      await service.appendEvent({session, event: lateOlderEvent});

      expect(session.state['attempts']).toBe(2);
      expect(session.state['app:version']).toBe('v2');
      expect(session.state['user:tier']).toBe('gold');
      expect(session.state['temp:scratch']).toBe('new-temp');
      expect(getStateWriteStamp(session.state, 'attempts')).toBe(newerStamp);

      const afterLateOlderStored = await service.getSession({
        appName: 'write-order-app',
        userId: 'u1',
        sessionId: 's-order',
      });
      expect(afterLateOlderStored?.state['attempts']).toBe(2);
      expect(afterLateOlderStored?.state['app:version']).toBe('v2');
      expect(afterLateOlderStored?.state['user:tier']).toBe('gold');

      // Unstamped deltas still apply unconditionally and prevent earlier
      // stamped events from rolling them back afterwards.
      await service.appendEvent({
        session,
        event: createEvent({
          id: 'evt-unstamped',
          invocationId: 'inv-2',
          timestamp: session.lastUpdateTime + 1000,
          actions: createEventActions({
            stateDelta: {attempts: 99, 'app:version': 'v99'},
          }),
        }),
      });

      expect(session.state['attempts']).toBe(99);
      expect(session.state['app:version']).toBe('v99');
      const finalStored = await service.getSession({
        appName: 'write-order-app',
        userId: 'u1',
        sessionId: 's-order',
      });
      expect(finalStored?.state['attempts']).toBe(99);
      expect(finalStored?.state['app:version']).toBe('v99');

      await service.appendEvent({
        session,
        event: createEvent({
          id: 'evt-newer-after-unstamped',
          invocationId: 'inv-2',
          timestamp: session.lastUpdateTime + 1000,
          actions: createEventActions({stateDelta: newerDelta}),
        }),
      });
      expect(session.state['attempts']).toBe(99);
      expect(session.state['app:version']).toBe('v99');
      const afterLateNewerStored = await service.getSession({
        appName: 'write-order-app',
        userId: 'u1',
        sessionId: 's-order',
      });
      expect(afterLateNewerStored?.state['attempts']).toBe(99);
      expect(afterLateNewerStored?.state['app:version']).toBe('v99');
    });

    it('preserves live values and write-order stamps when session.state is non-extensible', async () => {
      const session = await service.createSession({
        appName: 'non-extensible-write-order-app',
        userId: 'u1',
        sessionId: 's-sealed',
        state: {
          attempts: 0,
          'app:version': 'v0',
          'user:tier': 'basic',
        },
      });

      const olderDelta: Record<string, unknown> = {};
      const olderState = new State(session.state, olderDelta);
      olderState.set('attempts', 1);
      olderState.set('app:version', 'v1');
      olderState.set('temp:scratch', 'old-temp');

      const newerDelta: Record<string, unknown> = {};
      const newerState = new State(session.state, newerDelta);
      newerState.set('attempts', 2);
      newerState.set('app:version', 'v2');
      newerState.set('temp:scratch', 'new-temp');
      const newerStamp = getStateWriteStamp(session.state, 'attempts');
      const newerAppVersionStamp = getStateWriteStamp(
        session.state,
        'app:version',
      );
      expect(newerStamp).toBeDefined();
      expect(newerAppVersionStamp).toBeDefined();

      Object.preventExtensions(session.state);

      // An unrelated event forces replacement of non-extensible session.state;
      // untouched stamped entries must keep their live values and stamps.
      await service.appendEvent({
        session,
        event: createEvent({
          id: 'evt-sealed-mid',
          invocationId: 'inv-1',
          timestamp: session.lastUpdateTime + 1000,
          actions: createEventActions({stateDelta: {unrelated: 'ok'}}),
        }),
      });

      expect(session.state['attempts']).toBe(2);
      expect(session.state['app:version']).toBe('v2');
      expect(session.state['temp:scratch']).toBe('new-temp');
      expect(session.state['unrelated']).toBe('ok');
      expect(getStateWriteStamp(session.state, 'attempts')).toBe(newerStamp);
      expect(getStateWriteStamp(session.state, 'app:version')).toBe(
        newerAppVersionStamp,
      );

      // Committing A after non-extensible replacement persists A's values in
      // storage while keeping B's newer uncommitted values in live state.
      Object.preventExtensions(session.state);
      await service.appendEvent({
        session,
        event: createEvent({
          id: 'evt-sealed-older',
          invocationId: 'inv-1',
          timestamp: session.lastUpdateTime + 1000,
          actions: createEventActions({stateDelta: olderDelta}),
        }),
      });

      expect(session.state['attempts']).toBe(2);
      expect(session.state['app:version']).toBe('v2');
      expect(session.state['temp:scratch']).toBe('new-temp');
      const stored = await service.getSession({
        appName: 'non-extensible-write-order-app',
        userId: 'u1',
        sessionId: 's-sealed',
      });
      expect(stored?.state['attempts']).toBe(1);
      expect(stored?.state['app:version']).toBe('v1');
      expect(stored?.state['unrelated']).toBe('ok');

      // The preserved logical stamp must remain equal to newerDelta's original
      // stamp so appending newerDelta after evt-sealed-mid is not rejected as stale.
      Object.preventExtensions(session.state);
      await service.appendEvent({
        session,
        event: createEvent({
          id: 'evt-sealed-newer',
          invocationId: 'inv-1',
          timestamp: session.lastUpdateTime + 1000,
          actions: createEventActions({stateDelta: newerDelta}),
        }),
      });

      expect(session.state['attempts']).toBe(2);
      expect(session.state['app:version']).toBe('v2');
      expect(session.state['temp:scratch']).toBe('new-temp');
      const storedAfterNewer = await service.getSession({
        appName: 'non-extensible-write-order-app',
        userId: 'u1',
        sessionId: 's-sealed',
      });
      expect(storedAfterNewer?.state['attempts']).toBe(2);
      expect(storedAfterNewer?.state['app:version']).toBe('v2');
      expect(storedAfterNewer?.state['unrelated']).toBe('ok');

      // Replace non-extensible session.state once more and verify both live
      // and committed write-order stamps still reject a late olderDelta commit.
      Object.preventExtensions(session.state);
      await service.appendEvent({
        session,
        event: createEvent({
          id: 'evt-sealed-mid-2',
          invocationId: 'inv-1',
          timestamp: session.lastUpdateTime + 1000,
          actions: createEventActions({stateDelta: {unrelated2: 'ok'}}),
        }),
      });

      await service.appendEvent({
        session,
        event: createEvent({
          id: 'evt-sealed-late-older',
          invocationId: 'inv-1',
          timestamp: session.lastUpdateTime + 1000,
          actions: createEventActions({stateDelta: olderDelta}),
        }),
      });
      expect(session.state['attempts']).toBe(2);
      expect(session.state['app:version']).toBe('v2');
      const storedAfterLateOlder = await service.getSession({
        appName: 'non-extensible-write-order-app',
        userId: 'u1',
        sessionId: 's-sealed',
      });
      expect(storedAfterLateOlder?.state['attempts']).toBe(2);
      expect(storedAfterLateOlder?.state['app:version']).toBe('v2');

      // A subsequent write on the replaced state supersedes the preserved
      // logical stamp, so re-appending olderDelta remains rejected.
      const latestDelta: Record<string, unknown> = {};
      new State(session.state, latestDelta).set('attempts', 3);
      await service.appendEvent({
        session,
        event: createEvent({
          id: 'evt-sealed-older-after-write',
          invocationId: 'inv-1',
          timestamp: session.lastUpdateTime + 1000,
          actions: createEventActions({stateDelta: olderDelta}),
        }),
      });
      expect(session.state['attempts']).toBe(3);

      await service.appendEvent({
        session,
        event: createEvent({
          id: 'evt-sealed-latest',
          invocationId: 'inv-1',
          timestamp: session.lastUpdateTime + 1000,
          actions: createEventActions({stateDelta: latestDelta}),
        }),
      });
      const storedFinal = await service.getSession({
        appName: 'non-extensible-write-order-app',
        userId: 'u1',
        sessionId: 's-sealed',
      });
      expect(storedFinal?.state['attempts']).toBe(3);
    });

    it('carries exact write-order stamps across non-extensible replacements without advancing writeClock', async () => {
      const session = await service.createSession({
        appName: 'stamp-carry-app',
        userId: 'u1',
        sessionId: 's-carry',
        state: {flag: 'v0'},
      });

      const delta1: Record<string, unknown> = {};
      new State(session.state, delta1).set('flag', 'tick1');
      const tick1 = getStateWriteStamp(session.state, 'flag');
      if (tick1 === undefined) {
        throw new Error('Expected tick1 to be defined');
      }

      // A newer delta records tick2 on the same key before an unrelated tick3
      // event triggers a non-extensible replacement of session.state.
      const delta2: Record<string, unknown> = {};
      recordStateWrite({}, delta2, 'flag');
      const tick2 = getDeltaWriteStamp(delta2, 'flag');
      if (tick2 === undefined) {
        throw new Error('Expected tick2 to be defined');
      }
      expect(tick2).toBeGreaterThan(tick1);

      Object.preventExtensions(session.state);
      await service.appendEvent({
        session,
        event: createEvent({
          id: 'evt-unrelated-tick3',
          invocationId: 'inv-1',
          timestamp: session.lastUpdateTime + 1000,
          actions: createEventActions({stateDelta: {unrelated: 'ok'}}),
        }),
      });

      expect(getStateWriteStamp(session.state, 'flag')).toBe(tick1);
      expect(getStateWriteStamp(session.state, 'flag')).toBeLessThan(tick2);
      expect(shouldApplyDeltaWrite(session.state, delta2, 'flag')).toBe(true);
      expect(getStateWriteStamp(session.state, 'flag')).toBe(tick2);
    });

    it('records a write-order stamp for unstamped deltas across non-extensible session.state replacement', async () => {
      const session = await service.createSession({
        appName: 'unstamped-sealed-app',
        userId: 'u1',
        sessionId: 's-unstamped-sealed',
        state: {attempts: 0},
      });

      const olderDelta: Record<string, unknown> = {};
      new State(session.state, olderDelta).set('attempts', 1);
      const olderTick = getDeltaWriteStamp(olderDelta, 'attempts');
      if (olderTick === undefined) {
        throw new Error('Expected olderTick to be defined');
      }

      Object.preventExtensions(session.state);

      await service.appendEvent({
        session,
        event: createEvent({
          id: 'evt-unstamped-sealed',
          invocationId: 'inv-1',
          timestamp: session.lastUpdateTime + 1000,
          actions: createEventActions({stateDelta: {attempts: 50}}),
        }),
      });

      expect(session.state['attempts']).toBe(50);
      const unstampedTick = getStateWriteStamp(session.state, 'attempts');
      if (unstampedTick === undefined) {
        throw new Error('Expected unstampedTick to be defined');
      }
      expect(unstampedTick).toBeGreaterThan(olderTick);

      await service.appendEvent({
        session,
        event: createEvent({
          id: 'evt-stale-after-unstamped-sealed',
          invocationId: 'inv-1',
          timestamp: session.lastUpdateTime + 2000,
          actions: createEventActions({stateDelta: olderDelta}),
        }),
      });

      expect(session.state['attempts']).toBe(50);
      const stored = await service.getSession({
        appName: 'unstamped-sealed-app',
        userId: 'u1',
        sessionId: 's-unstamped-sealed',
      });
      expect(stored?.state['attempts']).toBe(50);
    });

    it('serializes concurrent appendEvent calls on non-extensible session.state and publishes committed stamps before releasing the lock', async () => {
      const session = await service.createSession({
        appName: 'concurrent-sealed-app',
        userId: 'u1',
        sessionId: 's-concurrent-sealed',
        state: {attempts: 0},
      });

      const olderDelta: Record<string, unknown> = {};
      new State(session.state, olderDelta).set('attempts', 1);

      const newerDelta: Record<string, unknown> = {};
      new State(session.state, newerDelta).set('attempts', 2);

      Object.preventExtensions(session.state);

      const orm = (service as unknown as {orm: MikroORM}).orm;
      const connection = orm.em.getConnection();
      const origCommit = connection.commit.bind(connection);
      let concurrentOlderPromise: Promise<Event> | undefined;
      let interceptedFirstCommit = false;
      const commitSpy = vi
        .spyOn(connection, 'commit')
        .mockImplementation(async (trx, eventBroadcaster, loggerContext) => {
          await origCommit(trx, eventBroadcaster, loggerContext);
          // Once the first transaction commits on the DB, a waiter on
          // PESSIMISTIC_WRITE can wake up before the caller resumes after
          // `await em.transactional(...)`. Ensure committed stamps are already
          // visible on `session.state` right at lock release.
          if (!interceptedFirstCommit) {
            interceptedFirstCommit = true;
            concurrentOlderPromise = service.appendEvent({
              session,
              event: createEvent({
                id: 'evt-concurrent-post-commit-older',
                invocationId: 'inv-1',
                timestamp: session.lastUpdateTime + 2000,
                actions: createEventActions({stateDelta: olderDelta}),
              }),
            });
          }
        });

      try {
        await Promise.all([
          service.appendEvent({
            session,
            event: createEvent({
              id: 'evt-concurrent-newer',
              invocationId: 'inv-1',
              timestamp: session.lastUpdateTime + 1000,
              actions: createEventActions({stateDelta: newerDelta}),
            }),
          }),
          service.appendEvent({
            session,
            event: createEvent({
              id: 'evt-concurrent-older',
              invocationId: 'inv-1',
              timestamp: session.lastUpdateTime + 1500,
              actions: createEventActions({stateDelta: olderDelta}),
            }),
          }),
        ]);
        await concurrentOlderPromise;
      } finally {
        commitSpy.mockRestore();
      }

      expect(session.state['attempts']).toBe(2);
      const stored = await service.getSession({
        appName: 'concurrent-sealed-app',
        userId: 'u1',
        sessionId: 's-concurrent-sealed',
      });
      expect(stored?.state['attempts']).toBe(2);

      // Verify committed stamps survived across all replaced state objects.
      Object.preventExtensions(session.state);
      await service.appendEvent({
        session,
        event: createEvent({
          id: 'evt-concurrent-follow-up-older',
          invocationId: 'inv-1',
          timestamp: session.lastUpdateTime + 3000,
          actions: createEventActions({stateDelta: olderDelta}),
        }),
      });
      expect(session.state['attempts']).toBe(2);
      const storedAfter = await service.getSession({
        appName: 'concurrent-sealed-app',
        userId: 'u1',
        sessionId: 's-concurrent-sealed',
      });
      expect(storedAfter?.state['attempts']).toBe(2);
    });

    it('keeps committedStamps synchronized with stateStamps when an unstamped delta encounters a concurrent write during flush', async () => {
      const session = await service.createSession({
        appName: 'concurrent-flush-app',
        userId: 'u1',
        sessionId: 's-concurrent-flush',
        state: {attempts: 0},
      });

      const orm = (service as unknown as {orm: MikroORM}).orm;
      const origFork = orm.em.fork.bind(orm.em);
      const concurrentDelta: Record<string, unknown> = {};
      let injectedDuringFlush = false;

      const forkSpy = vi.spyOn(orm.em, 'fork').mockImplementation((...args) => {
        const em = origFork(...args);
        const origTransactional = em.transactional.bind(em);
        vi.spyOn(em, 'transactional').mockImplementation((cb, options) =>
          origTransactional(async (txEm) => {
            const origFlush = txEm.flush.bind(txEm);
            vi.spyOn(txEm, 'flush').mockImplementation(async () => {
              await origFlush();
              if (!injectedDuringFlush) {
                injectedDuringFlush = true;
                new State(session.state, concurrentDelta).set('attempts', 77);
              }
            });
            return cb(txEm);
          }, options),
        );
        return em;
      });

      try {
        await service.appendEvent({
          session,
          event: createEvent({
            id: 'evt-unstamped-flush',
            invocationId: 'inv-1',
            timestamp: session.lastUpdateTime + 1000,
            actions: createEventActions({stateDelta: {attempts: 50}}),
          }),
        });
      } finally {
        forkSpy.mockRestore();
      }

      expect(session.state['attempts']).toBe(50);

      // The concurrent write (attempts = 77) was superseded by the unstamped
      // flush commit (50), so committing it afterwards must be skipped in both
      // storage and live session.state without diverging.
      await service.appendEvent({
        session,
        event: createEvent({
          id: 'evt-concurrent-older-after-flush',
          invocationId: 'inv-2',
          timestamp: session.lastUpdateTime + 2000,
          actions: createEventActions({stateDelta: concurrentDelta}),
        }),
      });

      expect(session.state['attempts']).toBe(50);
      const storedAfterConcurrent = await service.getSession({
        appName: 'concurrent-flush-app',
        userId: 'u1',
        sessionId: 's-concurrent-flush',
      });
      expect(storedAfterConcurrent?.state['attempts']).toBe(50);
    });

    it('rolls back in-memory session state, write-order stamps, events, and lastUpdateTime when transaction COMMIT fails after flush', async () => {
      const session = await service.createSession({
        appName: 'commit-rollback-app',
        userId: 'u1',
        sessionId: 's-commit-rollback',
        state: {attempts: 0},
      });
      const initialUpdateTime = session.lastUpdateTime;

      const pendingDelta: Record<string, unknown> = {};
      new State(session.state, pendingDelta).set('attempts', 1);
      const pendingStamp = getStateWriteStamp(session.state, 'attempts');
      if (pendingStamp === undefined) {
        throw new Error('Expected pendingStamp to be defined');
      }

      const orm = (service as unknown as {orm: MikroORM}).orm;
      const connection = orm.em.getConnection();
      const origCommit = connection.commit.bind(connection);
      let failOnce = true;
      const commitSpy = vi
        .spyOn(connection, 'commit')
        .mockImplementation(async (trx, eventBroadcaster, loggerContext) => {
          if (failOnce) {
            failOnce = false;
            throw new Error('simulated commit failure');
          }
          return origCommit(trx, eventBroadcaster, loggerContext);
        });

      try {
        await expect(
          service.appendEvent({
            session,
            event: createEvent({
              id: 'evt-commit-fail',
              invocationId: 'inv-1',
              timestamp: initialUpdateTime + 1000,
              actions: createEventActions({
                stateDelta: {attempts: 2, addedOnFail: 'yes'},
              }),
            }),
          }),
        ).rejects.toThrow('simulated commit failure');
      } finally {
        commitSpy.mockRestore();
      }

      expect(session.state['attempts']).toBe(1);
      expect(Object.hasOwn(session.state, 'addedOnFail')).toBe(false);
      expect(getStateWriteStamp(session.state, 'attempts')).toBe(pendingStamp);
      expect(session.events).toEqual([]);
      expect(session.lastUpdateTime).toBe(initialUpdateTime);

      // Committed stamps were also rolled back, so pendingDelta still commits.
      await service.appendEvent({
        session,
        event: createEvent({
          id: 'evt-after-failed-commit',
          invocationId: 'inv-1',
          timestamp: initialUpdateTime + 2000,
          actions: createEventActions({stateDelta: pendingDelta}),
        }),
      });
      const stored = await service.getSession({
        appName: 'commit-rollback-app',
        userId: 'u1',
        sessionId: 's-commit-rollback',
      });
      expect(stored?.state['attempts']).toBe(1);
    });

    it('preserves concurrent State.set writes and stamps when appendEvent fails on StaleSessionError or txEm.flush()', async () => {
      await service.createSession({
        appName: 'concurrent-failure-app',
        userId: 'u1',
        sessionId: 's-stale-fail',
        state: {existing: 'init'},
      });
      const otherHandle = await service.getSession({
        appName: 'concurrent-failure-app',
        userId: 'u1',
        sessionId: 's-stale-fail',
      });
      if (!otherHandle) {
        throw new Error('Expected otherHandle session');
      }
      const initialStaleUpdateTime = otherHandle.lastUpdateTime;
      await service.appendEvent({
        session: otherHandle,
        event: createEvent({
          id: 'evt-other-advance',
          invocationId: 'inv-other',
          timestamp: initialStaleUpdateTime + 500,
          actions: createEventActions({stateDelta: {fromOther: 'db'}}),
        }),
      });

      // Markerless stale handle forces sessionMatchesStorageRevision (StorageEvent
      // lookup) to run before throwing StaleSessionError.
      const staleSession = createSession({
        appName: 'concurrent-failure-app',
        userId: 'u1',
        id: 's-stale-fail',
        state: {existing: 'init'},
        events: [],
        lastUpdateTime: initialStaleUpdateTime,
      });

      const olderStaleDelta: Record<string, unknown> = {};
      new State(staleSession.state, olderStaleDelta).set('existing', 'older');

      const orm = (service as unknown as {orm: MikroORM}).orm;
      const origFork = orm.em.fork.bind(orm.em);
      const concurrentStaleDelta: Record<string, unknown> = {};
      let injectedBeforeStale = false;
      let staleBrandNewStamp: number | undefined;
      let staleExistingStamp: number | undefined;

      const staleForkSpy = vi
        .spyOn(orm.em, 'fork')
        .mockImplementation((...args) => {
          const em = origFork(...args);
          const origTransactional = em.transactional.bind(em);
          vi.spyOn(em, 'transactional').mockImplementation((cb, options) =>
            origTransactional(async (txEm) => {
              const origFindOne = txEm.findOne.bind(txEm);
              vi.spyOn(txEm, 'findOne').mockImplementation(
                async (entityName, where, opts) => {
                  const res = await origFindOne(entityName, where, opts);
                  if (!injectedBeforeStale && entityName === StorageEvent) {
                    injectedBeforeStale = true;
                    const concurrentState = new State(
                      staleSession.state,
                      concurrentStaleDelta,
                    );
                    concurrentState.set('brandNew', 'live-stale-new');
                    concurrentState.set('existing', 'live-stale-newer');
                    staleBrandNewStamp = getStateWriteStamp(
                      staleSession.state,
                      'brandNew',
                    );
                    staleExistingStamp = getStateWriteStamp(
                      staleSession.state,
                      'existing',
                    );
                  }
                  return res;
                },
              );
              return cb(txEm);
            }, options),
          );
          return em;
        });

      try {
        await expect(
          service.appendEvent({
            session: staleSession,
            event: createEvent({
              id: 'evt-stale-fail',
              invocationId: 'inv-1',
              timestamp: initialStaleUpdateTime + 1000,
              actions: createEventActions({stateDelta: olderStaleDelta}),
            }),
          }),
        ).rejects.toThrow(StaleSessionError);
      } finally {
        staleForkSpy.mockRestore();
      }

      expect(staleSession.state['brandNew']).toBe('live-stale-new');
      expect(staleSession.state['existing']).toBe('live-stale-newer');
      expect(getStateWriteStamp(staleSession.state, 'brandNew')).toBe(
        staleBrandNewStamp,
      );
      expect(getStateWriteStamp(staleSession.state, 'existing')).toBe(
        staleExistingStamp,
      );
      expect(staleSession.lastUpdateTime).toBe(initialStaleUpdateTime);
      expect(staleSession.events).toEqual([]);

      // Test txEm.flush() failure with concurrent State.set during flush.
      const flushSession = await service.createSession({
        appName: 'concurrent-failure-app',
        userId: 'u1',
        sessionId: 's-flush-fail',
        state: {existing: 'init'},
      });
      const initialFlushUpdateTime = flushSession.lastUpdateTime;

      const olderFlushDelta: Record<string, unknown> = {};
      new State(flushSession.state, olderFlushDelta).set('existing', 'older');

      const concurrentFlushDelta: Record<string, unknown> = {};
      let flushBrandNewStamp: number | undefined;
      let flushExistingStamp: number | undefined;

      const flushForkSpy = vi
        .spyOn(orm.em, 'fork')
        .mockImplementation((...args) => {
          const em = origFork(...args);
          const origTransactional = em.transactional.bind(em);
          vi.spyOn(em, 'transactional').mockImplementation((cb, options) =>
            origTransactional(async (txEm) => {
              vi.spyOn(txEm, 'flush').mockImplementation(async () => {
                const concurrentState = new State(
                  flushSession.state,
                  concurrentFlushDelta,
                );
                concurrentState.set('brandNew', 'live-flush-new');
                concurrentState.set('existing', 'live-flush-newer');
                flushBrandNewStamp = getStateWriteStamp(
                  flushSession.state,
                  'brandNew',
                );
                flushExistingStamp = getStateWriteStamp(
                  flushSession.state,
                  'existing',
                );
                throw new Error('simulated flush failure');
              });
              return cb(txEm);
            }, options),
          );
          return em;
        });

      try {
        await expect(
          service.appendEvent({
            session: flushSession,
            event: createEvent({
              id: 'evt-flush-fail',
              invocationId: 'inv-1',
              timestamp: initialFlushUpdateTime + 1000,
              actions: createEventActions({stateDelta: olderFlushDelta}),
            }),
          }),
        ).rejects.toThrow('simulated flush failure');
      } finally {
        flushForkSpy.mockRestore();
      }

      expect(flushSession.state['brandNew']).toBe('live-flush-new');
      expect(flushSession.state['existing']).toBe('live-flush-newer');
      expect(getStateWriteStamp(flushSession.state, 'brandNew')).toBe(
        flushBrandNewStamp,
      );
      expect(getStateWriteStamp(flushSession.state, 'existing')).toBe(
        flushExistingStamp,
      );
      expect(flushSession.lastUpdateTime).toBe(initialFlushUpdateTime);
      expect(flushSession.events).toEqual([]);

      // Verify subsequent commits preserve the concurrent writes and stamps:
      // brandNew must not be deleted and olderFlushDelta must not roll back existing.
      await service.appendEvent({
        session: flushSession,
        event: createEvent({
          id: 'evt-after-flush-fail-unrelated',
          invocationId: 'inv-2',
          timestamp: initialFlushUpdateTime + 2000,
          actions: createEventActions({stateDelta: {unrelated: 'ok'}}),
        }),
      });
      expect(flushSession.state['brandNew']).toBe('live-flush-new');
      expect(flushSession.state['existing']).toBe('live-flush-newer');

      await service.appendEvent({
        session: flushSession,
        event: createEvent({
          id: 'evt-after-flush-fail-older',
          invocationId: 'inv-2',
          timestamp: initialFlushUpdateTime + 3000,
          actions: createEventActions({stateDelta: olderFlushDelta}),
        }),
      });
      expect(flushSession.state['existing']).toBe('live-flush-newer');
    });

    it('preserves concurrent State.set writes and stamps during transaction COMMIT failure while rolling back untouched failed writes', async () => {
      const session = await service.createSession({
        appName: 'concurrent-commit-rollback-app',
        userId: 'u1',
        sessionId: 's-concurrent-commit-rollback',
        state: {attempts: 0, keepBefore: 'before'},
      });
      const initialUpdateTime = session.lastUpdateTime;

      const pendingDelta: Record<string, unknown> = {};
      new State(session.state, pendingDelta).set('attempts', 1);

      const orm = (service as unknown as {orm: MikroORM}).orm;
      const connection = orm.em.getConnection();
      const origCommit = connection.commit.bind(connection);
      const concurrentDelta: Record<string, unknown> = {};
      let concurrentNewStamp: number | undefined;
      let concurrentAttemptsStamp: number | undefined;
      let concurrentOverlapNewStamp: number | undefined;
      let failOnce = true;

      const commitSpy = vi
        .spyOn(connection, 'commit')
        .mockImplementation(async (trx, eventBroadcaster, loggerContext) => {
          if (failOnce) {
            failOnce = false;
            const concurrentState = new State(session.state, concurrentDelta);
            concurrentState.set('concurrentNew', 'keep-new');
            concurrentState.set('attempts', 99);
            concurrentState.set('addedOnFail', 'concurrent-wins');
            concurrentNewStamp = getStateWriteStamp(
              session.state,
              'concurrentNew',
            );
            concurrentAttemptsStamp = getStateWriteStamp(
              session.state,
              'attempts',
            );
            concurrentOverlapNewStamp = getStateWriteStamp(
              session.state,
              'addedOnFail',
            );
            throw new Error('simulated commit failure');
          }
          return origCommit(trx, eventBroadcaster, loggerContext);
        });

      try {
        await expect(
          service.appendEvent({
            session,
            event: createEvent({
              id: 'evt-concurrent-commit-fail',
              invocationId: 'inv-1',
              timestamp: initialUpdateTime + 1000,
              actions: createEventActions({
                stateDelta: {
                  attempts: 2,
                  addedOnFail: 'failed-value',
                  failedOnly: 'should-revert',
                  keepBefore: 'failed-overwrite',
                },
              }),
            }),
          }),
        ).rejects.toThrow('simulated commit failure');
      } finally {
        commitSpy.mockRestore();
      }

      // Concurrent writes during COMMIT and their stamps survive rollback.
      expect(session.state['concurrentNew']).toBe('keep-new');
      expect(session.state['attempts']).toBe(99);
      expect(session.state['addedOnFail']).toBe('concurrent-wins');
      expect(getStateWriteStamp(session.state, 'concurrentNew')).toBe(
        concurrentNewStamp,
      );
      expect(getStateWriteStamp(session.state, 'attempts')).toBe(
        concurrentAttemptsStamp,
      );
      expect(getStateWriteStamp(session.state, 'addedOnFail')).toBe(
        concurrentOverlapNewStamp,
      );

      // Untouched keys changed by the failed commit are rolled back.
      expect(Object.hasOwn(session.state, 'failedOnly')).toBe(false);
      expect(getStateWriteStamp(session.state, 'failedOnly')).toBeUndefined();
      expect(session.state['keepBefore']).toBe('before');
      expect(getStateWriteStamp(session.state, 'keepBefore')).toBeUndefined();
      expect(session.events).toEqual([]);
      expect(session.lastUpdateTime).toBe(initialUpdateTime);

      // Committed stamps were also rolled back so pendingDelta can still write
      // to storage without rolling back live session.state (99), and
      // concurrentNew remains intact across a subsequent appendEvent.
      await service.appendEvent({
        session,
        event: createEvent({
          id: 'evt-after-concurrent-commit-fail-pending',
          invocationId: 'inv-1',
          timestamp: initialUpdateTime + 2000,
          actions: createEventActions({stateDelta: pendingDelta}),
        }),
      });
      expect(session.state['concurrentNew']).toBe('keep-new');
      expect(session.state['attempts']).toBe(99);
      expect(session.state['addedOnFail']).toBe('concurrent-wins');
      const storedAfterPending = await service.getSession({
        appName: 'concurrent-commit-rollback-app',
        userId: 'u1',
        sessionId: 's-concurrent-commit-rollback',
      });
      expect(storedAfterPending?.state['attempts']).toBe(1);

      await service.appendEvent({
        session,
        event: createEvent({
          id: 'evt-after-concurrent-commit-fail-concurrent',
          invocationId: 'inv-2',
          timestamp: initialUpdateTime + 3000,
          actions: createEventActions({stateDelta: concurrentDelta}),
        }),
      });
      const storedAfterConcurrent = await service.getSession({
        appName: 'concurrent-commit-rollback-app',
        userId: 'u1',
        sessionId: 's-concurrent-commit-rollback',
      });
      expect(storedAfterConcurrent?.state['concurrentNew']).toBe('keep-new');
      expect(storedAfterConcurrent?.state['attempts']).toBe(99);
      expect(storedAfterConcurrent?.state['addedOnFail']).toBe(
        'concurrent-wins',
      );
    });

    it('updates and rolls back non-configurable writable properties on extensible session.state without TypeError', async () => {
      const session = await service.createSession({
        appName: 'non-configurable-prop-app',
        userId: 'u1',
        sessionId: 's-non-config',
        state: {fixedWritable: 'initial'},
      });
      Object.defineProperty(session.state, 'fixedWritable', {
        value: 'initial',
        writable: true,
        enumerable: true,
        configurable: false,
      });
      Object.defineProperty(session.state, 'fixedReadOnly', {
        value: 'frozen',
        writable: false,
        enumerable: true,
        configurable: false,
      });

      const orm = (service as unknown as {orm: MikroORM}).orm;
      const connection = orm.em.getConnection();
      const origCommit = connection.commit.bind(connection);
      let failOnce = true;
      const commitSpy = vi
        .spyOn(connection, 'commit')
        .mockImplementation(async (trx, eventBroadcaster, loggerContext) => {
          if (failOnce) {
            failOnce = false;
            throw new Error('simulated commit failure');
          }
          return origCommit(trx, eventBroadcaster, loggerContext);
        });

      try {
        await expect(
          service.appendEvent({
            session,
            event: createEvent({
              id: 'evt-non-config-fail',
              invocationId: 'inv-1',
              timestamp: session.lastUpdateTime + 1000,
              actions: createEventActions({
                stateDelta: {
                  fixedWritable: 'rolled-back',
                  fixedReadOnly: 'ignored',
                },
              }),
            }),
          }),
        ).rejects.toThrow('simulated commit failure');
      } finally {
        commitSpy.mockRestore();
      }

      expect(session.state['fixedWritable']).toBe('initial');
      expect(session.state['fixedReadOnly']).toBe('frozen');

      await service.appendEvent({
        session,
        event: createEvent({
          id: 'evt-non-config-ok',
          invocationId: 'inv-1',
          timestamp: session.lastUpdateTime + 2000,
          actions: createEventActions({
            stateDelta: {
              fixedWritable: 'updated',
              fixedReadOnly: 'ignored',
            },
          }),
        }),
      });

      expect(session.state['fixedWritable']).toBe('updated');
      expect(session.state['fixedReadOnly']).toBe('frozen');
    });

    it('restores non-extensible session.state without polluting its stamps when COMMIT fails', async () => {
      const session = await service.createSession({
        appName: 'sealed-commit-fail-app',
        userId: 'u1',
        sessionId: 's-sealed-commit-fail',
        state: {attempts: 0},
      });
      const initialUpdateTime = session.lastUpdateTime;

      const pendingDelta: Record<string, unknown> = {};
      new State(session.state, pendingDelta).set('attempts', 1);
      const pendingStamp = getStateWriteStamp(session.state, 'attempts');
      if (pendingStamp === undefined) {
        throw new Error('Expected pendingStamp to be defined');
      }
      const originalStateObj = session.state;
      Object.preventExtensions(originalStateObj);

      const orm = (service as unknown as {orm: MikroORM}).orm;
      const connection = orm.em.getConnection();
      const origCommit = connection.commit.bind(connection);
      let failOnce = true;
      const commitSpy = vi
        .spyOn(connection, 'commit')
        .mockImplementation(async (trx, eventBroadcaster, loggerContext) => {
          if (failOnce) {
            failOnce = false;
            throw new Error('simulated commit failure');
          }
          return origCommit(trx, eventBroadcaster, loggerContext);
        });

      try {
        await expect(
          service.appendEvent({
            session,
            event: createEvent({
              id: 'evt-sealed-commit-fail',
              invocationId: 'inv-1',
              timestamp: initialUpdateTime + 1000,
              actions: createEventActions({
                stateDelta: {attempts: 2, newKeyOnFail: 'nope'},
              }),
            }),
          }),
        ).rejects.toThrow('simulated commit failure');
      } finally {
        commitSpy.mockRestore();
      }

      expect(session.state).toBe(originalStateObj);
      expect(session.state['attempts']).toBe(1);
      expect(Object.hasOwn(session.state, 'newKeyOnFail')).toBe(false);
      expect(getStateWriteStamp(session.state, 'attempts')).toBe(pendingStamp);
      expect(getStateWriteStamp(session.state, 'newKeyOnFail')).toBeUndefined();
      expect(session.events).toEqual([]);
      expect(session.lastUpdateTime).toBe(initialUpdateTime);

      // Pending delta still commits cleanly afterwards.
      await service.appendEvent({
        session,
        event: createEvent({
          id: 'evt-sealed-after-fail',
          invocationId: 'inv-1',
          timestamp: initialUpdateTime + 2000,
          actions: createEventActions({stateDelta: pendingDelta}),
        }),
      });
      expect(session.state['attempts']).toBe(1);
      const stored = await service.getSession({
        appName: 'sealed-commit-fail-app',
        userId: 'u1',
        sessionId: 's-sealed-commit-fail',
      });
      expect(stored?.state['attempts']).toBe(1);
    });

    it('preserves legitimate constructor and prototype keys across createSession and appendEvent', async () => {
      const session = await service.createSession({
        appName: 'ctor-app',
        userId: 'u1',
        sessionId: 's1',
        state: {
          constructor: 'sessionCtor',
          prototype: 'sessionProto',
          'app:constructor': 'appCtor',
          'user:prototype': 'userProto',
        },
      });

      expect(session.state).toEqual({
        constructor: 'sessionCtor',
        prototype: 'sessionProto',
        'app:constructor': 'appCtor',
        'user:prototype': 'userProto',
      });

      await service.appendEvent({
        session,
        event: createEvent({
          timestamp: Date.now(),
          actions: createEventActions({
            stateDelta: {
              constructor: 'sessionCtor2',
              'app:prototype': 'appProto2',
              'user:constructor': 'userCtor2',
            },
          }),
        }),
      });

      const reloaded = await service.getSession({
        appName: 'ctor-app',
        userId: 'u1',
        sessionId: 's1',
      });
      expect(reloaded?.state).toEqual({
        constructor: 'sessionCtor2',
        prototype: 'sessionProto',
        'app:constructor': 'appCtor',
        'app:prototype': 'appProto2',
        'user:prototype': 'userProto',
        'user:constructor': 'userCtor2',
      });
      expect(Object.prototype.constructor).toBe(Object);
    });

    it('isolates user state in listSessions for __proto__ and toString userIds', async () => {
      const tmpDir = await fs.mkdtemp(
        path.join(os.tmpdir(), 'adk-db-list-isolation-'),
      );
      const dbPath = path.join(tmpDir, 'sessions.sqlite');
      const fileService = new DatabaseSessionService({
        dbName: dbPath,
        driver: SqliteDriver,
        allowGlobalContext: true,
      });
      const origInit = MikroORM.init.bind(MikroORM);
      let fileOrm: {close(): Promise<void>} | undefined;
      const initSpy = vi
        .spyOn(MikroORM, 'init')
        .mockImplementation(async (...args) => {
          const orm = await origInit(...args);
          fileOrm ??= orm;
          return orm;
        });
      let inspectorOrm: MikroORM | undefined;

      try {
        await fileService.init();
        initSpy.mockRestore();
        await fileService.createSession({
          appName: 'list-isolation-app',
          userId: '__proto__',
          sessionId: 'proto-sess',
          state: {
            'user:secret': 'proto-secret',
            'user:victim': {leaked: true},
          },
        });
        await fileService.createSession({
          appName: 'list-isolation-app',
          userId: 'toString',
          sessionId: 'tostring-sess',
          state: {normal: 'v'},
        });
        await fileService.createSession({
          appName: 'list-isolation-app',
          userId: 'victim',
          sessionId: 'victim-sess',
          state: {normal: 'victim-val'},
        });

        // Remove the StorageUserState rows for victim and toString so that a
        // plain-object userStateMap re-parented by userId '__proto__' would
        // resolve userStateMap['victim'] to {leaked: true} via the prototype
        // and merge 'user:leaked': true into victim's session state.
        inspectorOrm = await MikroORM.init({
          dbName: dbPath,
          driver: SqliteDriver,
          entities: ENTITIES,
          allowGlobalContext: true,
        });
        await inspectorOrm.em.nativeDelete(StorageUserState, {
          appName: 'list-isolation-app',
          userId: {$in: ['victim', 'toString']},
        });

        const response = await fileService.listSessions({
          appName: 'list-isolation-app',
        });

        const byUser = new Map(response.sessions.map((s) => [s.userId, s]));
        expect(byUser.get('__proto__')?.state).toEqual({
          'user:secret': 'proto-secret',
          'user:victim': {leaked: true},
        });
        expect(byUser.get('toString')?.state).toEqual({normal: 'v'});
        expect(byUser.get('victim')?.state).toEqual({normal: 'victim-val'});
        expect(byUser.get('victim')?.state['user:leaked']).toBeUndefined();
      } finally {
        initSpy.mockRestore();
        await inspectorOrm?.close();
        await fileOrm?.close();
        await fs.rm(tmpDir, {recursive: true, force: true});
      }
    });
  });

  it('should get a session', async () => {
    const beforeCreate = Date.now();
    const created = await service.createSession({
      appName: 'test-app',
      userId: 'test-user',
      sessionId: 'test-session-id',
      state: {'key': 'value'},
    });
    expect(created.lastUpdateTime).toBeGreaterThanOrEqual(beforeCreate);
    expect(created.lastUpdateTime).toBeLessThanOrEqual(Date.now());

    const session = await service.getSession({
      appName: 'test-app',
      userId: 'test-user',
      sessionId: 'test-session-id',
    });

    expect(session).toBeDefined();
    expect(session?.id).toBe('test-session-id');
    expect(session?.state['key']).toBe('value');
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

  it('should list sessions', async () => {
    await service.createSession({
      appName: 'test-app',
      userId: 'test-user',
      sessionId: 's1',
    });
    await service.createSession({
      appName: 'test-app',
      userId: 'test-user',
      sessionId: 's2',
    });

    const response = await service.listSessions({
      appName: 'test-app',
      userId: 'test-user',
    });

    expect(response.sessions.length).toBe(2);
    const ids = response.sessions.map((s) => s.id).sort();
    expect(ids).toEqual(['s1', 's2']);
  });

  it('should delete a session', async () => {
    await service.createSession({
      appName: 'test-app',
      userId: 'test-user',
      sessionId: 's1',
    });

    await service.deleteSession({
      appName: 'test-app',
      userId: 'test-user',
      sessionId: 's1',
    });

    const session = await service.getSession({
      appName: 'test-app',
      userId: 'test-user',
      sessionId: 's1',
    });

    expect(session).toBeUndefined();
  });

  it('should append event and update state', async () => {
    const session = await service.createSession({
      appName: 'test-app',
      userId: 'test-user',
      sessionId: 's1',
      state: {'count': 0},
    });

    const event: Event = createEvent({
      timestamp: Date.now(),
      actions: {
        stateDelta: {'count': 1, [State.APP_PREFIX + 'global']: 'value'},
        artifactDelta: {},
        requestedAuthConfigs: {},
        requestedToolConfirmations: {},
      },
    });

    await service.appendEvent({session, event});

    expect(session.state['count']).toBe(1);
    expect(session.state[State.APP_PREFIX + 'global']).toBe('value');

    // Verify persistence
    const loadedSession = await service.getSession({
      appName: 'test-app',
      userId: 'test-user',
      sessionId: 's1',
    });

    expect(loadedSession?.state['count']).toBe(1);
    expect(loadedSession?.state[State.APP_PREFIX + 'global']).toBe('value');
    expect(loadedSession?.events.length).toBe(1);
  });

  it('should persist app state across sessions', async () => {
    // Create first session and update app state
    await service.createSession({
      appName: 'test-app',
      userId: 'user1',
      sessionId: 's1',
      state: {[State.APP_PREFIX + 'config']: 'dark-mode'},
    });

    // Create second session for same app but different user
    const s2 = await service.createSession({
      appName: 'test-app',
      userId: 'user2',
      sessionId: 's2',
    });

    expect(s2.state[State.APP_PREFIX + 'config']).toBe('dark-mode');

    // Update app state in s2 via appendEvent
    const event = createEvent({
      timestamp: Date.now(),
      actions: createEventActions({
        stateDelta: {[State.APP_PREFIX + 'config']: 'light-mode'},
      }),
    });
    await service.appendEvent({session: s2, event});

    // Verify s1 sees the update when re-fetched
    const s1Reloaded = await service.getSession({
      appName: 'test-app',
      userId: 'user1',
      sessionId: 's1',
    });
    expect(s1Reloaded?.state[State.APP_PREFIX + 'config']).toBe('light-mode');
  });

  it('should persist user state across sessions', async () => {
    // Session 1 for user1
    await service.createSession({
      appName: 'test-app',
      userId: 'user1',
      sessionId: 's1',
      state: {[State.USER_PREFIX + 'pref']: 'A'},
    });

    // Session 2 for same user
    const s2 = await service.createSession({
      appName: 'test-app',
      userId: 'user1',
      sessionId: 's2',
    });

    expect(s2.state[State.USER_PREFIX + 'pref']).toBe('A');

    // Update user state in s2
    const event = createEvent({
      timestamp: Date.now(),
      actions: createEventActions({
        stateDelta: {[State.USER_PREFIX + 'pref']: 'B'},
      }),
    });
    await service.appendEvent({session: s2, event});

    // Verify s1 sees update
    const s1Reloaded = await service.getSession({
      appName: 'test-app',
      userId: 'user1',
      sessionId: 's1',
    });
    expect(s1Reloaded?.state[State.USER_PREFIX + 'pref']).toBe('B');

    // Verify another user doesn't see it
    const s3 = await service.createSession({
      appName: 'test-app',
      userId: 'user2',
      sessionId: 's3',
    });
    expect(s3.state[State.USER_PREFIX + 'pref']).toBeUndefined();
  });

  it('should filter events in getSession', async () => {
    const session = await service.createSession({
      appName: 'test-app',
      userId: 'user1',
      sessionId: 's1',
    });

    const now = Date.now();
    const e1 = createEvent({timestamp: now - 1000});
    const e2 = createEvent({timestamp: now});
    const e3 = createEvent({timestamp: now + 1000});

    await service.appendEvent({session, event: e1});
    await service.appendEvent({session, event: e2});
    await service.appendEvent({session, event: e3});

    // Test numRecentEvents
    const recent = await service.getSession({
      appName: 'test-app',
      userId: 'user1',
      sessionId: 's1',
      config: {numRecentEvents: 2},
    });
    expect(recent?.events.length).toBe(2);
    expect(recent?.events[0].id).toBe(e2.id);
    expect(recent?.events[1].id).toBe(e3.id);

    // Test afterTimestamp
    const after = await service.getSession({
      appName: 'test-app',
      userId: 'user1',
      sessionId: 's1',
      config: {afterTimestamp: now - 100},
    });
    expect(after?.events.length).toBe(2);
    expect(after?.events[0].id).toBe(e2.id);
    expect(after?.events[1].id).toBe(e3.id);

    // Test afterTimestamp
    const after2 = await service.getSession({
      appName: 'test-app',
      userId: 'user1',
      sessionId: 's1',
      config: {afterTimestamp: now},
    });
    expect(after2?.events.length).toBe(1);
    expect(after2?.events[0].id).toBe(e3.id);
  });

  it('preserves append order and numRecentEvents for same-millisecond events regardless of event id order', async () => {
    const session = await service.createSession({
      appName: 'test-app',
      userId: 'user1',
      sessionId: 'same-ms-session',
    });

    const ids = ['z-first', 'a-second', 'm-third'];
    for (const id of ids) {
      await service.appendEvent({
        session,
        event: createEvent({
          id,
          invocationId: 'inv-same-ms',
          author: 'user',
          timestamp: 1000,
        }),
      });
    }

    const all = await service.getSession({
      appName: 'test-app',
      userId: 'user1',
      sessionId: 'same-ms-session',
    });
    expect(all?.events.map((e) => e.id)).toEqual(ids);

    const recent = await service.getSession({
      appName: 'test-app',
      userId: 'user1',
      sessionId: 'same-ms-session',
      config: {numRecentEvents: 2},
    });
    expect(recent?.events.map((e) => e.id)).toEqual(['a-second', 'm-third']);

    const afterAndRecent = await service.getSession({
      appName: 'test-app',
      userId: 'user1',
      sessionId: 'same-ms-session',
      config: {afterTimestamp: 999, numRecentEvents: 2},
    });
    expect(afterAndRecent?.events.map((e) => e.id)).toEqual([
      'a-second',
      'm-third',
    ]);

    // Updating an existing event in place preserves its original append order.
    await service.appendEvent({
      session,
      event: createEvent({
        id: 'a-second',
        invocationId: 'inv-same-ms',
        author: 'user',
        content: {role: 'user', parts: [{text: 'updated'}]},
        timestamp: 1000,
      }),
    });
    const afterUpdate = await service.getSession({
      appName: 'test-app',
      userId: 'user1',
      sessionId: 'same-ms-session',
    });
    expect(afterUpdate?.events.map((e) => e.id)).toEqual(ids);
    expect(afterUpdate?.events[1].content?.parts?.[0]?.text).toBe('updated');
  });

  it('preserves append order for same-millisecond events during staleSession reload', async () => {
    const reloadService = new DatabaseSessionService({
      dbName: ':memory:',
      driver: SqliteDriver,
      allowGlobalContext: true,
      staleSession: 'reload',
    });
    await reloadService.init();

    try {
      const session = await reloadService.createSession({
        appName: 'test-app',
        userId: 'user1',
        sessionId: 'stale-same-ms',
      });
      const otherHandle = await reloadService.getSession({
        appName: 'test-app',
        userId: 'user1',
        sessionId: 'stale-same-ms',
      });

      await reloadService.appendEvent({
        session: otherHandle!,
        event: createEvent({
          id: 'z-first',
          invocationId: 'inv-1',
          author: 'user',
          timestamp: 2000,
        }),
      });
      await reloadService.appendEvent({
        session,
        event: createEvent({
          id: 'a-second',
          invocationId: 'inv-2',
          author: 'user',
          timestamp: 2000,
        }),
      });

      expect(session.events.map((e) => e.id)).toEqual(['z-first', 'a-second']);
    } finally {
      const orm = (reloadService as unknown as {orm: MikroORM}).orm;
      if (orm) {
        await orm.close();
      }
    }
  });

  it('accepts a markerless session whose latest same-millisecond event has a lexicographically smaller id', async () => {
    const session = await service.createSession({
      appName: 'test-app',
      userId: 'user1',
      sessionId: 'markerless-same-ms',
    });

    const first = createEvent({
      id: 'z-first',
      invocationId: 'inv-1',
      author: 'user',
      timestamp: 5000,
    });
    const second = createEvent({
      id: 'a-second',
      invocationId: 'inv-1',
      author: 'user',
      timestamp: 5000,
    });
    await service.appendEvent({session, event: first});
    await service.appendEvent({session, event: second});

    // Build a markerless session handle with an earlier lastUpdateTime so
    // appendEvent runs sessionMatchesStorageRevision to verify the latest event.
    const markerlessSession = createSession({
      id: session.id,
      appName: session.appName,
      userId: session.userId,
      state: {...session.state},
      events: [first, second],
      lastUpdateTime: 4000,
    });

    const third = createEvent({
      id: 'm-third',
      invocationId: 'inv-1',
      author: 'user',
      timestamp: 5000,
    });
    await expect(
      service.appendEvent({session: markerlessSession, event: third}),
    ).resolves.toBe(third);

    const reloaded = await service.getSession({
      appName: 'test-app',
      userId: 'user1',
      sessionId: 'markerless-same-ms',
    });
    expect(reloaded?.events.map((e) => e.id)).toEqual([
      'z-first',
      'a-second',
      'm-third',
    ]);
  });

  it('falls back to deterministic id tiebreak when SQLite events table has no rowid', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'adk-no-rowid-'));
    const dbPath = path.join(tmpDir, 'without_rowid.sqlite');
    let noRowIdService: DatabaseSessionService | undefined;

    try {
      const setupOrm = await MikroORM.init({
        dbName: dbPath,
        driver: SqliteDriver,
        entities: ENTITIES,
        allowGlobalContext: true,
      });
      try {
        const conn = setupOrm.driver.getConnection();
        await conn.execute(
          'CREATE TABLE adk_internal_metadata (key TEXT PRIMARY KEY, value TEXT NOT NULL)',
        );
        await conn.execute(
          "INSERT INTO adk_internal_metadata (key, value) VALUES ('schema_version', '1')",
        );
        await conn.execute(
          'CREATE TABLE app_states (app_name TEXT PRIMARY KEY, state JSON NOT NULL, update_time DATETIME NOT NULL)',
        );
        await conn.execute(
          'CREATE TABLE user_states (app_name TEXT NOT NULL, user_id TEXT NOT NULL, state JSON NOT NULL, update_time DATETIME NOT NULL, PRIMARY KEY (app_name, user_id))',
        );
        await conn.execute(
          'CREATE TABLE sessions (id TEXT NOT NULL, app_name TEXT NOT NULL, user_id TEXT NOT NULL, state JSON NOT NULL, create_time DATETIME NOT NULL, update_time DATETIME NOT NULL, PRIMARY KEY (id, app_name, user_id))',
        );
        await conn.execute(
          'CREATE TABLE events (id TEXT NOT NULL, session_id TEXT NOT NULL, app_name TEXT NOT NULL, user_id TEXT NOT NULL, invocation_id TEXT NOT NULL, timestamp DATETIME NOT NULL, event_data JSON NOT NULL, PRIMARY KEY (id, session_id, app_name, user_id)) WITHOUT ROWID',
        );
      } finally {
        await setupOrm.close();
      }

      noRowIdService = new DatabaseSessionService({
        dbName: dbPath,
        driver: SqliteDriver,
        allowGlobalContext: true,
      });
      await noRowIdService.init();

      const session = await noRowIdService.createSession({
        appName: 'test-app',
        userId: 'user1',
        sessionId: 's-no-rowid',
      });
      for (const id of ['e1', 'e2', 'e3']) {
        await noRowIdService.appendEvent({
          session,
          event: createEvent({
            id,
            invocationId: 'inv-1',
            author: 'user',
            timestamp: 1000,
          }),
        });
      }

      const loaded = await noRowIdService.getSession({
        appName: 'test-app',
        userId: 'user1',
        sessionId: 's-no-rowid',
      });
      expect(loaded?.events.map((e) => e.id)).toEqual(['e1', 'e2', 'e3']);

      const recent = await noRowIdService.getSession({
        appName: 'test-app',
        userId: 'user1',
        sessionId: 's-no-rowid',
        config: {numRecentEvents: 2},
      });
      expect(recent?.events.map((e) => e.id)).toEqual(['e2', 'e3']);
    } finally {
      const orm = (noRowIdService as unknown as {orm?: MikroORM} | undefined)
        ?.orm;
      if (orm) {
        await orm.close();
      }
      await fs.rm(tmpDir, {recursive: true, force: true});
    }
  });

  it('should refresh events on a stale session object in appendEvent when configured with staleSession reload', async () => {
    const reloadService = new DatabaseSessionService({
      dbName: ':memory:',
      driver: SqliteDriver,
      allowGlobalContext: true,
      staleSession: 'reload',
    });
    await reloadService.init();

    try {
      const session = await reloadService.createSession({
        appName: 'test-app',
        userId: 'user1',
        sessionId: 's1',
      });

      // A second handle on the same session appends an event, making the
      // first handle stale.
      const otherHandle = await reloadService.getSession({
        appName: 'test-app',
        userId: 'user1',
        sessionId: 's1',
      });
      const now = Date.now();
      const concurrentEvent = createEvent({timestamp: now + 10});
      await reloadService.appendEvent({
        session: otherHandle!,
        event: concurrentEvent,
      });

      // Older than the concurrent event: this is the contended case, where the
      // caller built its event and then waited on the row lock while another
      // handle committed. Reloading after the commit sorts the caller's event
      // into its timestamp position instead of appending it at the tail.
      const ownEvent = createEvent({timestamp: now + 5});
      await reloadService.appendEvent({session, event: ownEvent});

      // The stale handle must see both events in timestamp order, without
      // duplicates, and keep its own event object.
      expect(session.events.map((e) => e.id)).toEqual([
        ownEvent.id,
        concurrentEvent.id,
      ]);
      expect(session.events[0]).toBe(ownEvent);
    } finally {
      const orm = (reloadService as unknown as {orm: MikroORM}).orm;
      if (orm) {
        await orm.close();
      }
    }
  });

  it('should keep a stale session usable when the event reload fails', async () => {
    const reloadService = new DatabaseSessionService({
      dbName: ':memory:',
      driver: SqliteDriver,
      allowGlobalContext: true,
      staleSession: 'reload',
    });
    await reloadService.init();

    try {
      const session = await reloadService.createSession({
        appName: 'test-app',
        userId: 'user1',
        sessionId: 's1',
      });

      const otherHandle = await reloadService.getSession({
        appName: 'test-app',
        userId: 'user1',
        sessionId: 's1',
      });
      const now = Date.now();
      await reloadService.appendEvent({
        session: otherHandle!,
        event: createEvent({timestamp: now + 10}),
      });

      const orm = (reloadService as unknown as {orm: MikroORM}).orm;
      const fork = orm.em.fork.bind(orm.em);
      vi.spyOn(orm.em, 'fork').mockImplementation((...args) => {
        const em = fork(...args);
        vi.spyOn(em, 'find').mockRejectedValue(new Error('reload failed'));
        return em;
      });

      const ownEvent = createEvent({timestamp: now + 20});
      await expect(
        reloadService.appendEvent({session, event: ownEvent}),
      ).resolves.toBe(ownEvent);

      vi.restoreAllMocks();

      // The append committed even though the in-memory reload could not run.
      const reloaded = await reloadService.getSession({
        appName: 'test-app',
        userId: 'user1',
        sessionId: 's1',
      });
      expect(reloaded?.events.map((e) => e.id)).toContain(ownEvent.id);
    } finally {
      const orm = (reloadService as unknown as {orm: MikroORM}).orm;
      if (orm) {
        await orm.close();
      }
    }
  });

  it('should reject a stale session object in appendEvent by default', async () => {
    const session = await service.createSession({
      appName: 'test-app',
      userId: 'user1',
      sessionId: 's1',
    });

    const otherHandle = await service.getSession({
      appName: 'test-app',
      userId: 'user1',
      sessionId: 's1',
    });
    const now = Date.now();
    const concurrentEvent = createEvent({timestamp: now + 10});
    await service.appendEvent({session: otherHandle!, event: concurrentEvent});

    const ownEvent = createEvent({
      timestamp: now + 5,
      actions: createEventActions({stateDelta: {key: 'value'}}),
    });
    await expect(
      service.appendEvent({session, event: ownEvent}),
    ).rejects.toThrow(StaleSessionError);

    // Verify type guard and message
    try {
      await service.appendEvent({session, event: ownEvent});
      expect.fail('Expected StaleSessionError to be thrown');
    } catch (e: unknown) {
      expect(isStaleSessionError(e)).toBe(true);
      expect((e as Error).message).toMatch(
        /is earlier than the update_time in the storage_session/,
      );
    }

    // Verify session in memory was not modified
    expect(session.events).toHaveLength(0);
    expect(session.state['key']).toBeUndefined();

    // Verify storage was not modified by the failed append
    const stored = await service.getSession({
      appName: 'test-app',
      userId: 'user1',
      sessionId: 's1',
    });
    expect(stored?.events.map((e) => e.id)).toEqual([concurrentEvent.id]);
    expect(stored?.state['key']).toBeUndefined();
  });

  it('should reject appending an event to a stale session after a concurrent update', async () => {
    const appName = 'my_app';
    const userId = 'user';
    const currentTime = Date.now();

    const originalSession = await service.createSession({
      appName,
      userId,
    });
    const event1 = createEvent({
      invocationId: 'inv1',
      author: 'user',
      timestamp: currentTime + 1000,
      actions: createEventActions({stateDelta: {sk1: 'v1'}}),
    });
    await service.appendEvent({session: originalSession, event: event1});

    const updatedSession = (await service.getSession({
      appName,
      userId,
      sessionId: originalSession.id,
    }))!;
    const event2 = createEvent({
      invocationId: 'inv2',
      author: 'user',
      timestamp: currentTime + 2000,
      actions: createEventActions({stateDelta: {sk2: 'v2'}}),
    });
    await service.appendEvent({session: updatedSession, event: event2});

    // originalSession is now stale
    expect(originalSession.lastUpdateTime).toBeLessThan(
      updatedSession.lastUpdateTime,
    );
    expect(originalSession.events.length).toBe(1);
    expect(originalSession.state['sk2']).toBeUndefined();

    // Appending another event to stale originalSession should be rejected.
    const event3 = createEvent({
      invocationId: 'inv3',
      author: 'user',
      timestamp: currentTime + 3000,
      actions: createEventActions({stateDelta: {sk3: 'v3'}}),
    });
    await expect(
      service.appendEvent({session: originalSession, event: event3}),
    ).rejects.toThrow(StaleSessionError);

    // If we fetch session from DB, it should only contain the committed events.
    const sessionFinal = (await service.getSession({
      appName,
      userId,
      sessionId: originalSession.id,
    }))!;
    expect(sessionFinal.events.length).toBe(2);
    expect(sessionFinal.state['sk1']).toBe('v1');
    expect(sessionFinal.state['sk2']).toBe('v2');
    expect(sessionFinal.state['sk3']).toBeUndefined();
    expect(sessionFinal.events.map((e) => e.invocationId)).toEqual([
      'inv1',
      'inv2',
    ]);
  });

  it('identifies StaleSessionError with isStaleSessionError', () => {
    const error = new StaleSessionError('stale');
    expect(isStaleSessionError(error)).toBe(true);
    expect(isStaleSessionError(new Error('other'))).toBe(false);
    expect(isStaleSessionError(null)).toBe(false);
    expect(isStaleSessionError(undefined)).toBe(false);
    expect(
      isStaleSessionError({
        [Symbol.for('google.adk.staleSessionError')]: true,
      }),
    ).toBe(true);
  });

  it('should filter sessions by userId in listSessions', async () => {
    await service.createSession({
      appName: 'app1',
      userId: 'u1',
      sessionId: 's1',
    });
    await service.createSession({
      appName: 'app1',
      userId: 'u2',
      sessionId: 's2',
    });
    await service.createSession({
      appName: 'app2', // Diff app
      userId: 'u1',
      sessionId: 's3',
    });

    const listU1 = await service.listSessions({
      appName: 'app1',
      userId: 'u1',
    });
    expect(listU1.sessions.length).toBe(1);
    expect(listU1.sessions[0].id).toBe('s1');

    const listAll = await service.listSessions({
      appName: 'app1',
      userId: 'u1',
    });
    expect(listAll.sessions.length).toBe(1);
  });

  it.each([
    {options: {}, ids: ['empty-1', 'empty-2']},
    {options: {limit: 1}, ids: ['empty-1']},
    {options: {limit: 1, page: 2}, ids: ['empty-2']},
    {options: {limit: 1, offset: 1}, ids: ['empty-2']},
  ])(
    'filters an empty userId with options $options',
    async ({options, ids}) => {
      const appName = 'empty-user-app';
      const stateKey = State.USER_PREFIX + 'owner';
      await service.createSession({
        appName,
        userId: 'other-user',
        sessionId: 'other-session',
        state: {[stateKey]: 'other-user'},
      });
      const created = await service.createSession({
        appName,
        userId: '',
        sessionId: 'empty-1',
        state: {[stateKey]: 'empty-user'},
      });
      await service.createSession({appName, userId: '', sessionId: 'empty-2'});

      const loaded = await service.getSession({
        appName,
        userId: '',
        sessionId: created.id,
      });
      expect(loaded?.userId).toBe('');
      expect(loaded?.state[stateKey]).toBe('empty-user');

      const allUsers = await service.listSessions({appName});
      expect(allUsers.sessions.map((session) => session.id).sort()).toEqual([
        'empty-1',
        'empty-2',
        'other-session',
      ]);
      expect(allUsers.totalItems).toBe(3);
      expect(
        allUsers.sessions.find((session) => session.userId === 'other-user')
          ?.state[stateKey],
      ).toBe('other-user');

      const response = await service.listSessions({
        appName,
        userId: '',
        order: 'asc',
        ...options,
      });
      expect(response.totalItems).toBe(2);
      expect(
        response.sessions.map((session) => [
          session.id,
          session.userId,
          session.state[stateKey],
        ]),
      ).toEqual(ids.map((id) => [id, '', 'empty-user']));
    },
  );

  it('should handle errors', async () => {
    await service.createSession({
      appName: 'app1',
      userId: 'u1',
      sessionId: 's1',
    });

    // Test duplicate creation
    await expect(
      service.createSession({
        appName: 'app1',
        userId: 'u1',
        sessionId: 's1',
      }),
    ).rejects.toThrow('Session with id s1 already exists');

    // Test requesting non-existent session
    const noSession = await service.getSession({
      appName: 'app1',
      userId: 'u1',
      sessionId: 'ghost',
    });
    expect(noSession).toBeUndefined();

    // Test append to non-existent session
    const ghostSession = await service.createSession({
      appName: 'app1',
      userId: 'u1',
      sessionId: 'temp',
    });
    // Manually change ID to simulate object mismatch or stale ref
    ghostSession.id = 'missing';
    const event = createEvent();

    await expect(
      service.appendEvent({session: ghostSession, event}),
    ).rejects.toThrow('Session missing not found');
  });

  it('should fail with incompatible schema version', async () => {
    const internalService = new DatabaseSessionService({
      dbName: ':memory:',
      driver: SqliteDriver,
      allowGlobalContext: true,
    });
    await internalService.init();
    const orm = (internalService as unknown as {orm: MikroORM}).orm as MikroORM;

    // Manually insert bad version
    const em = orm.em.fork();
    await em.nativeDelete(StorageMetadata, {key: 'schema_version'});
    await em.insert(StorageMetadata, {
      key: 'schema_version',
      value: '999',
    });

    // Reuse the same ORM/DB connection if possible or create new one on same DB
    // With :memory:, each new ORM instance is a new DB unless we share the connection.
    // So we must reuse the service or simulate check on the same instance.
    // Re-check schema version
    await expect(validateDatabaseSchemaVersion(orm)).rejects.toThrow(
      'ADK Database schema version 999 is not compatible',
    );

    await orm.close();
  });

  it('preserves sub-second event timestamps, their order and afterTimestamp', async () => {
    const session = await service.createSession({
      appName: 'test-app',
      userId: 'test-user',
      sessionId: 'precision-session',
    });

    // All three land inside one wall-clock second, which is what a datetime
    // column with no fractional-seconds precision collapses onto one value.
    const second = Math.floor(Date.now() / 1000) * 1000;
    const timestamps = [second + 200, second + 400, second + 600];
    for (const [index, timestamp] of timestamps.entries()) {
      await service.appendEvent({
        session,
        event: createEvent({invocationId: `inv-${index}`, timestamp}),
      });
    }

    const loaded = await service.getSession({
      appName: 'test-app',
      userId: 'test-user',
      sessionId: 'precision-session',
    });

    expect(loaded?.events.map((event) => event.timestamp)).toEqual(timestamps);

    const afterFirst = await service.getSession({
      appName: 'test-app',
      userId: 'test-user',
      sessionId: 'precision-session',
      config: {afterTimestamp: second + 300},
    });

    expect(afterFirst?.events.map((event) => event.timestamp)).toEqual(
      timestamps.slice(1),
    );
  });

  describe('listSessions pagination and sorting', () => {
    const appName = 'test-app';
    const userId = 'test-user';

    it('no pagination params → returns all sessions with page=1', async () => {
      await service.createSession({appName, userId, sessionId: 's1'});
      await service.createSession({appName, userId, sessionId: 's2'});

      const response = await service.listSessions({appName, userId});

      expect(response.sessions).toHaveLength(2);
      expect(response.page).toBe(1);
      expect(response.limit).toBe(2);
      expect(response.totalItems).toBe(2);
      expect(response.totalPages).toBe(1);
    });

    it('order desc returns newest-first', async () => {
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
        event: createEvent({timestamp: 3000}),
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

      expect(response.sessions.map((s) => s.id)).toEqual(['s2', 's3', 's1']);
    });

    it('order asc returns oldest-first', async () => {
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
        event: createEvent({timestamp: 3000}),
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

      expect(response.sessions.map((s) => s.id)).toEqual(['s1', 's3', 's2']);
    });

    it('limit returns only N sessions with correct metadata', async () => {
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
        limit: 3,
        order: 'asc',
      });

      expect(response.sessions).toHaveLength(3);
      expect(response.totalItems).toBe(5);
      expect(response.totalPages).toBe(2);
      expect(response.limit).toBe(3);
    });

    it('page + limit returns correct slice', async () => {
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

    it('offset skips N sessions', async () => {
      for (let i = 1; i <= 4; i++) {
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
        limit: 2,
        offset: 2,
        order: 'asc',
      });

      expect(response.sessions.map((s) => s.id)).toEqual(['s3', 's4']);
    });

    it('offset beyond total → empty sessions with correct metadata', async () => {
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
      await service.createSession({appName, userId, sessionId: 's1'});

      const response = await service.listSessions({appName, userId, limit: 0});

      expect(response.sessions).toEqual([]);
      expect(response.totalItems).toBe(1);
      expect(response.totalPages).toBe(0);
    });

    it('order without limit returns all sessions sorted with page=1', async () => {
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
        offset: 0,
        order: 'asc',
      });

      expect(response.sessions.map((s) => s.id)).toEqual(['s3', 's4']);
      expect(response.page).toBe(2);
    });
  });

  describe('Alignment Verification', () => {
    it('should trim temp state from event before persistence', async () => {
      const session = await service.createSession({
        appName: 'test-app',
        userId: 'test-user',
        sessionId: 's-temp',
      });

      const event = createEvent({
        timestamp: Date.now(),
        actions: createEventActions({
          stateDelta: {
            'keep': 'me',
            [State.TEMP_PREFIX + 'hide']: 'me',
          },
        }),
      });

      await service.appendEvent({session, event});

      const em = (service as unknown as {orm: MikroORM}).orm.em.fork();
      const storedEvents = (await em.find(StorageEvent, {
        sessionId: 's-temp',
      })) as {sessionId: string; eventData: Event}[];
      const eventData = storedEvents[0].eventData;

      expect(eventData.actions?.stateDelta?.['keep']).toBe('me');
      expect(
        eventData.actions?.stateDelta?.[State.TEMP_PREFIX + 'hide'],
      ).toBeUndefined();
    });

    it('should keep temp state in the session for the invocation without storing it', async () => {
      const key = {appName: 'test-app', userId: 'test-user', sessionId: 's1'};
      const session = await service.createSession(key);
      const event = createEvent({
        timestamp: Date.now(),
        actions: createEventActions({
          stateDelta: {[State.TEMP_PREFIX + 'draft']: 'text', kept: 'value'},
        }),
      });

      await service.appendEvent({session, event});

      expect(session.state[State.TEMP_PREFIX + 'draft']).toBe('text');
      expect((await service.getSession(key))?.state).toEqual({kept: 'value'});
    });

    it('should keep temp state from an earlier event after a later append', async () => {
      const session = await service.createSession({
        appName: 'test-app',
        userId: 'test-user',
      });
      await service.appendEvent({
        session,
        event: createEvent({
          timestamp: Date.now(),
          actions: createEventActions({
            stateDelta: {[State.TEMP_PREFIX + 'draft']: 'text'},
          }),
        }),
      });

      await service.appendEvent({
        session,
        event: createEvent({
          timestamp: Date.now() + 1,
          actions: createEventActions({stateDelta: {kept: 'value'}}),
        }),
      });

      expect(session.state).toEqual({
        [State.TEMP_PREFIX + 'draft']: 'text',
        kept: 'value',
      });
    });

    it('should align session updateTime with event timestamp', async () => {
      const session = await service.createSession({
        appName: 'test-app',
        userId: 'test-user',
        sessionId: 's-time',
      });

      const timestamp = 1234567890000;
      const event = createEvent({timestamp});

      await service.appendEvent({session, event});

      expect(session.lastUpdateTime).toBe(timestamp);

      const em = (service as unknown as {orm: MikroORM}).orm.em.fork();
      const storedSession = (await em.findOne(StorageSession, {
        id: 's-time',
      })) as {id: string; updateTime: Date};

      expect(storedSession.updateTime.getTime()).toBe(timestamp);
    });
  });

  describe('appendEvent event payload persistence', () => {
    it('should preserve inlineData parts when appending and retrieving events', async () => {
      const session = await service.createSession({
        appName: 'test-app',
        userId: 'test-user',
        sessionId: 's-inline-data',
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

      const loadedSession = await service.getSession({
        appName: 'test-app',
        userId: 'test-user',
        sessionId: session.id,
      });
      expect(loadedSession?.events).toHaveLength(1);
      expect(loadedSession?.events[0].content?.parts?.[0]).toEqual(inlinePart);
    });

    it('should persist and restore event inlineData bytes and groundingMetadata sdkBlob', async () => {
      const session = await service.createSession({
        appName: 'my_app',
        userId: 'user',
      });
      const testContent = {
        role: 'user',
        parts: [
          {
            inlineData: {
              data: Buffer.from('test_image_data').toString('base64'),
              mimeType: 'image/png',
            },
          },
        ],
      };
      const testGroundingMetadata = {
        searchEntryPoint: {
          sdkBlob: Buffer.from('test_sdk_blob').toString('base64'),
        },
      };
      const event = createEvent({
        invocationId: 'invocation',
        author: 'user',
        content: testContent,
        groundingMetadata: testGroundingMetadata,
      });

      await service.appendEvent({session, event});

      expect(session.events[0].content).toEqual(testContent);

      const loadedSession = await service.getSession({
        appName: 'my_app',
        userId: 'user',
        sessionId: session.id,
      });
      const events = loadedSession?.events ?? [];
      expect(events).toHaveLength(1);
      expect(events[0].content).toEqual(testContent);
      expect(events[0].groundingMetadata).toEqual(testGroundingMetadata);
    });

    it('should persist and restore a complete event with all metadata and actions fields', async () => {
      const session = await service.createSession({
        appName: 'test-app',
        userId: 'test-user',
        sessionId: 's-complete-event',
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

      const loadedSession = await service.getSession({
        appName: 'test-app',
        userId: 'test-user',
        sessionId: session.id,
      });

      expect(loadedSession?.events).toHaveLength(1);
      expect(loadedSession?.events[0]).toEqual(
        Object.fromEntries(Object.entries(event)),
      );
    });

    it('should skip persistence when appending a partial event with content', async () => {
      const session = await service.createSession({
        appName: 'test-app',
        userId: 'test-user',
        sessionId: 's-partial-event',
      });
      const event = createEvent({
        invocationId: 'invocation',
        author: 'model',
        content: {
          role: 'model',
          parts: [{text: 'partial_text'}],
        },
        partial: true,
      });

      await service.appendEvent({session, event});

      expect(session.events).toEqual([]);

      const loadedSession = await service.getSession({
        appName: 'test-app',
        userId: 'test-user',
        sessionId: session.id,
      });
      expect(loadedSession?.events).toEqual([]);
    });

    it('should update an existing event in place without converting omitted fields to null', async () => {
      const session = await service.createSession({
        appName: 'test-app',
        userId: 'test-user',
        sessionId: 's-update-existing',
      });
      const initialEvent = createEvent({
        id: 'evt-1',
        invocationId: 'inv-1',
        content: {
          role: 'user',
          parts: [{text: 'initial'}],
        },
        timestamp: 1000,
      });
      await service.appendEvent({session, event: initialEvent});

      const updatedEvent = createEvent({
        id: 'evt-1',
        invocationId: 'inv-1',
        content: {
          role: 'user',
          parts: [{text: 'updated'}],
        },
        customMetadata: {
          retryCount: 1,
          nullableValue: null,
        },
        timestamp: 2000,
      });
      await service.appendEvent({session, event: updatedEvent});

      const loadedSession = await service.getSession({
        appName: 'test-app',
        userId: 'test-user',
        sessionId: session.id,
      });
      expect(loadedSession?.events).toHaveLength(1);
      expect(loadedSession?.events[0].content?.parts?.[0]).toEqual({
        text: 'updated',
      });
      expect(loadedSession?.events[0].timestamp).toBe(2000);
      expect(loadedSession?.events[0].customMetadata).toEqual({
        retryCount: 1,
        nullableValue: null,
      });
      expect(loadedSession?.events[0].author).toBeUndefined();
      expect('author' in (loadedSession?.events[0] ?? {})).toBe(false);
      expect(loadedSession?.events[0].branch).toBeUndefined();
      expect('branch' in (loadedSession?.events[0] ?? {})).toBe(false);

      // A subsequent new event must still succeed with accurate revision counts.
      const followUpEvent = createEvent({
        id: 'evt-2',
        invocationId: 'inv-2',
        content: {
          role: 'model',
          parts: [{text: 'done'}],
        },
        timestamp: 3000,
      });
      await expect(
        service.appendEvent({session, event: followUpEvent}),
      ).resolves.toBe(followUpEvent);

      const reloaded = await service.getSession({
        appName: 'test-app',
        userId: 'test-user',
        sessionId: session.id,
      });
      expect(reloaded?.events.map((e) => e.id)).toEqual(['evt-1', 'evt-2']);
    });
  });
});

describe('DatabaseSessionService entities', () => {
  let service: DatabaseSessionService;

  afterEach(async () => {
    await (service as unknown as {orm?: MikroORM}).orm?.close();
  });

  it('ignores a caller-supplied entities list', async () => {
    service = new DatabaseSessionService({
      dbName: ':memory:',
      driver: SqliteDriver,
      allowGlobalContext: true,
      entities: [],
    });

    await service.init();
    const session = await service.createSession({
      appName: 'test-app',
      userId: 'test-user',
      sessionId: 'entities-override',
    });

    expect(session.id).toBe('entities-override');
  });
});

describe('DatabaseSessionService stale-session reload', () => {
  const key = {appName: 'test-app', userId: 'test-user', sessionId: 's1'};
  let service: DatabaseSessionService;

  beforeEach(async () => {
    service = new DatabaseSessionService({
      dbName: ':memory:',
      driver: SqliteDriver,
      allowGlobalContext: true,
      staleSession: 'reload',
    });
    await service.createSession({...key, state: {count: 0}});
  });

  afterEach(async () => {
    await (service as unknown as {orm?: MikroORM}).orm?.close();
  });

  it('reloads stored events and state into a stale copy before appending', async () => {
    const copyA = (await service.getSession(key))!;
    const copyB = (await service.getSession(key))!;

    const eventA = createEvent({
      timestamp: copyA.lastUpdateTime + 1000,
      actions: createEventActions({
        stateDelta: {
          count: 1,
          fromA: 'yes',
          [`${State.USER_PREFIX}pref`]: 'A',
          [`${State.APP_PREFIX}theme`]: 'dark',
        },
      }),
    });
    await service.appendEvent({session: copyA, event: eventA});

    const eventB = createEvent({
      timestamp: copyA.lastUpdateTime + 2000,
      actions: createEventActions({
        stateDelta: {
          count: 2,
          fromB: 'yes',
        },
      }),
    });
    await service.appendEvent({session: copyB, event: eventB});

    expect(copyB.events.map((event) => event.id)).toEqual([
      eventA.id,
      eventB.id,
    ]);
    expect(copyB.state['count']).toBe(2);
    expect(copyB.state['fromA']).toBe('yes');
    expect(copyB.state['fromB']).toBe('yes');
    expect(copyB.state[`${State.USER_PREFIX}pref`]).toBe('A');
    expect(copyB.state[`${State.APP_PREFIX}theme`]).toBe('dark');
    expect(copyB.lastUpdateTime).toBe(eventB.timestamp);

    const stored = (await service.getSession(key))!;
    expect(stored.events.map((event) => event.id)).toEqual([
      eventA.id,
      eventB.id,
    ]);
    expect(stored.state).toEqual(copyB.state);
  });

  it('reloads stored values for already-committed stamped keys while preserving uncommitted live writes', async () => {
    const copyA = await service.getSession(key);
    const copyB = await service.getSession(key);
    expect(copyA).toBeDefined();
    expect(copyB).toBeDefined();
    if (!copyA || !copyB) {
      throw new Error('Expected sessions copyA and copyB to be loaded');
    }

    // Create an older stamped delta on copyB first, then supersede and commit
    // a newer stamped delta on copyB for `count`.
    const olderDeltaB: Record<string, unknown> = {};
    new State(copyB.state, olderDeltaB).set('count', 1);

    const committedDeltaB: Record<string, unknown> = {};
    new State(copyB.state, committedDeltaB).set('count', 2);
    await service.appendEvent({
      session: copyB,
      event: createEvent({
        id: 'evt-b-committed',
        invocationId: 'inv-b',
        timestamp: copyB.lastUpdateTime + 1000,
        actions: createEventActions({stateDelta: committedDeltaB}),
      }),
    });

    // Another writer concurrently updates `count` in storage.
    await service.appendEvent({
      session: copyA,
      event: createEvent({
        id: 'evt-a-concurrent',
        invocationId: 'inv-a',
        timestamp: copyB.lastUpdateTime + 1000,
        actions: createEventActions({stateDelta: {count: 99}}),
      }),
    });

    // copyB also holds an uncommitted local write on `pending` that has not
    // been appended yet.
    const pendingDeltaB: Record<string, unknown> = {};
    new State(copyB.state, pendingDeltaB).set('pending', 'local');

    // Appending an unrelated event on stale copyB must reload `count` to 99
    // because `count`'s write stamp is already committed, while preserving the
    // uncommitted `pending` write.
    await service.appendEvent({
      session: copyB,
      event: createEvent({
        id: 'evt-b-unrelated',
        invocationId: 'inv-b',
        timestamp: copyA.lastUpdateTime + 1000,
        actions: createEventActions({stateDelta: {fromB: 'yes'}}),
      }),
    });

    expect(copyB.state['count']).toBe(99);
    expect(copyB.state['pending']).toBe('local');
    expect(copyB.state['fromB']).toBe('yes');

    // The write-order stamp for `count` remains intact so a late commit of
    // `olderDeltaB` cannot roll `count` back to 1.
    await service.appendEvent({
      session: copyB,
      event: createEvent({
        id: 'evt-b-late-older',
        invocationId: 'inv-b',
        timestamp: copyB.lastUpdateTime + 1000,
        actions: createEventActions({stateDelta: olderDeltaB}),
      }),
    });

    expect(copyB.state['count']).toBe(99);
    const storedAfter = await service.getSession(key);
    expect(storedAfter?.state['count']).toBe(99);
  });

  it('carries committed state stamps across non-extensible session.state replacement on stale reload', async () => {
    const copyA = await service.getSession(key);
    const copyB = await service.getSession(key);
    if (!copyA || !copyB) {
      throw new Error('Expected sessions copyA and copyB to be loaded');
    }

    const olderDeltaB: Record<string, unknown> = {};
    new State(copyB.state, olderDeltaB).set('count', 1);

    const committedDeltaB: Record<string, unknown> = {};
    new State(copyB.state, committedDeltaB).set('count', 2);
    await service.appendEvent({
      session: copyB,
      event: createEvent({
        id: 'evt-b-sealed-committed',
        invocationId: 'inv-b',
        timestamp: copyB.lastUpdateTime + 1000,
        actions: createEventActions({stateDelta: committedDeltaB}),
      }),
    });

    await service.appendEvent({
      session: copyA,
      event: createEvent({
        id: 'evt-a-sealed-concurrent',
        invocationId: 'inv-a',
        timestamp: copyB.lastUpdateTime + 1000,
        actions: createEventActions({stateDelta: {count: 99}}),
      }),
    });

    Object.preventExtensions(copyB.state);

    // Replacing non-extensible copyB.state must reload committed `count` (99)
    // and carry over its committed stamp so late `olderDeltaB` is still rejected.
    await service.appendEvent({
      session: copyB,
      event: createEvent({
        id: 'evt-b-sealed-reload',
        invocationId: 'inv-b',
        timestamp: copyA.lastUpdateTime + 1000,
        actions: createEventActions({stateDelta: {fromB: 'yes'}}),
      }),
    });
    expect(copyB.state['count']).toBe(99);

    await service.appendEvent({
      session: copyB,
      event: createEvent({
        id: 'evt-b-sealed-late-older',
        invocationId: 'inv-b',
        timestamp: copyB.lastUpdateTime + 1000,
        actions: createEventActions({stateDelta: olderDeltaB}),
      }),
    });
    expect(copyB.state['count']).toBe(99);
    expect((await service.getSession(key))?.state['count']).toBe(99);
  });

  it('reloads stored values after an unstamped flush supersedes a concurrent live write', async () => {
    const copyA = await service.getSession(key);
    const copyB = await service.getSession(key);
    if (!copyA || !copyB) {
      throw new Error('Expected sessions copyA and copyB to be loaded');
    }

    const orm = (service as unknown as {orm: MikroORM}).orm;
    const origFork = orm.em.fork.bind(orm.em);
    const concurrentDelta: Record<string, unknown> = {};
    let injectedDuringFlush = false;

    const forkSpy = vi.spyOn(orm.em, 'fork').mockImplementation((...args) => {
      const em = origFork(...args);
      const origTransactional = em.transactional.bind(em);
      vi.spyOn(em, 'transactional').mockImplementation((cb, options) =>
        origTransactional(async (txEm) => {
          const origFlush = txEm.flush.bind(txEm);
          vi.spyOn(txEm, 'flush').mockImplementation(async () => {
            await origFlush();
            if (!injectedDuringFlush) {
              injectedDuringFlush = true;
              new State(copyA.state, concurrentDelta).set('count', 77);
            }
          });
          return cb(txEm);
        }, options),
      );
      return em;
    });

    try {
      await service.appendEvent({
        session: copyA,
        event: createEvent({
          id: 'evt-a-unstamped-flush',
          invocationId: 'inv-a',
          timestamp: copyA.lastUpdateTime + 1000,
          actions: createEventActions({stateDelta: {count: 50}}),
        }),
      });
    } finally {
      forkSpy.mockRestore();
    }

    expect(copyA.state['count']).toBe(50);

    // Another writer updates `count` to 88 in storage. Because committedStamps
    // on copyA matches stateStamps, copyA reloads 88 instead of keeping 50 as a
    // false uncommitted write.
    await service.appendEvent({
      session: copyB,
      event: createEvent({
        id: 'evt-b-newer-after-flush',
        invocationId: 'inv-b',
        timestamp: copyA.lastUpdateTime + 1000,
        actions: createEventActions({stateDelta: {count: 88}}),
      }),
    });
    await service.appendEvent({
      session: copyA,
      event: createEvent({
        id: 'evt-a-unrelated-reload',
        invocationId: 'inv-a',
        timestamp: copyB.lastUpdateTime + 1000,
        actions: createEventActions({stateDelta: {fromA: 'yes'}}),
      }),
    });

    expect(copyA.state['count']).toBe(88);
    expect(copyA.state['fromA']).toBe('yes');
  });
});

describe('DatabaseSessionService storage revision', () => {
  const key = {appName: 'test-app', userId: 'test-user', sessionId: 's1'};
  // A `.750` millisecond value is rounded up to the next whole second by a
  // `DATETIME(0)` column.
  const baseTime = Date.parse('2026-01-01T00:00:00.750Z');
  let service: DatabaseSessionService;

  async function setStoredUpdateTime(updateTime: number): Promise<void> {
    const em = (service as unknown as {orm: MikroORM}).orm.em.fork();
    await em.nativeUpdate(
      StorageSession,
      {appName: key.appName, userId: key.userId, id: key.sessionId},
      {updateTime: new Date(updateTime)},
    );
  }

  function roundToSecond(time: number): number {
    return Math.round(time / 1000) * 1000;
  }

  beforeEach(async () => {
    vi.useFakeTimers({toFake: ['Date']});
    vi.setSystemTime(baseTime);
    service = new DatabaseSessionService({
      dbName: ':memory:',
      driver: SqliteDriver,
      allowGlobalContext: true,
    });
    await service.init();
  });

  afterEach(async () => {
    vi.useRealTimers();
    await (service as unknown as {orm?: MikroORM}).orm?.close();
  });

  it('accepts the first append when storage rounds update_time up after createSession', async () => {
    const session = await service.createSession(key);
    expect(session.lastUpdateTime).toBe(baseTime);
    await setStoredUpdateTime(roundToSecond(session.lastUpdateTime));

    const event = createEvent({timestamp: baseTime + 500});
    await expect(service.appendEvent({session, event})).resolves.toBe(event);

    const stored = await service.getSession(key);
    expect(stored?.events.map((e) => e.id)).toEqual([event.id]);
  });

  it('accepts the next append when storage rounds update_time up after appendEvent', async () => {
    const session = await service.createSession(key);
    const first = createEvent({timestamp: baseTime + 1000});
    await service.appendEvent({session, event: first});
    expect(session.lastUpdateTime).toBe(baseTime + 1000);
    await setStoredUpdateTime(roundToSecond(session.lastUpdateTime));

    const second = createEvent({timestamp: baseTime + 1500});
    await expect(service.appendEvent({session, event: second})).resolves.toBe(
      second,
    );

    const stored = await service.getSession(key);
    expect(stored?.events.map((e) => e.id)).toEqual([first.id, second.id]);
  });

  it('accepts a marker-less session whose events match storage after rounding', async () => {
    const created = await service.createSession(key);
    const first = createEvent({timestamp: baseTime + 1000});
    await service.appendEvent({session: created, event: first});
    await setStoredUpdateTime(roundToSecond(baseTime + 1000));

    const markerless = createSession({
      id: key.sessionId,
      appName: key.appName,
      userId: key.userId,
      events: [first],
      lastUpdateTime: baseTime + 1000,
    });
    const second = createEvent({timestamp: baseTime + 1500});
    await expect(
      service.appendEvent({session: markerless, event: second}),
    ).resolves.toBe(second);
    expect(markerless.lastUpdateTime).toBe(baseTime + 1500);
  });

  it('rejects a marker-less session whose events do not match storage', async () => {
    const created = await service.createSession(key);
    await service.appendEvent({
      session: created,
      event: createEvent({timestamp: baseTime + 1000}),
    });

    const markerless = createSession({
      id: key.sessionId,
      appName: key.appName,
      userId: key.userId,
      events: [],
      lastUpdateTime: baseTime,
    });
    await expect(
      service.appendEvent({
        session: markerless,
        event: createEvent({timestamp: baseTime + 1500}),
      }),
    ).rejects.toThrow(StaleSessionError);
  });

  it('rejects a concurrent append with an equal timestamp in the same rounded second', async () => {
    const session = await service.createSession(key);
    const otherHandle = (await service.getSession(key))!;
    const concurrentEvent = createEvent({timestamp: baseTime});
    await service.appendEvent({session: otherHandle, event: concurrentEvent});
    await setStoredUpdateTime(roundToSecond(baseTime));

    const ownEvent = createEvent({timestamp: baseTime + 100});
    await expect(
      service.appendEvent({session, event: ownEvent}),
    ).rejects.toThrow(
      /is earlier than the update_time in the storage_session 2026-01-01 00:00:01\.000/,
    );

    const stored = await service.getSession(key);
    expect(stored?.events.map((e) => e.id)).toEqual([concurrentEvent.id]);
  });

  it('rejects a concurrent append with an earlier timestamp', async () => {
    const session = await service.createSession(key);
    const otherHandle = (await service.getSession(key))!;
    const concurrentEvent = createEvent({timestamp: baseTime - 100});
    await service.appendEvent({session: otherHandle, event: concurrentEvent});

    const ownEvent = createEvent({timestamp: baseTime + 100});
    let thrown: unknown;
    try {
      await service.appendEvent({session, event: ownEvent});
    } catch (e: unknown) {
      thrown = e;
    }
    expect(isStaleSessionError(thrown)).toBe(true);
    const message = (thrown as Error).message;
    expect(message).toContain('2026-01-01 00:00:00.750');
    expect(message).toContain('2026-01-01 00:00:00.650');
    expect(message).toMatch(/does not match the storage_session revision/);

    expect(session.events).toHaveLength(0);
    const stored = await service.getSession(key);
    expect(stored?.events.map((e) => e.id)).toEqual([concurrentEvent.id]);
  });

  it('rejects a rounded session when a concurrent event has an earlier timestamp', async () => {
    const session = await service.createSession(key);
    const first = createEvent({timestamp: baseTime + 1000});
    await service.appendEvent({session, event: first});
    await setStoredUpdateTime(roundToSecond(first.timestamp));

    const otherHandle = (await service.getSession(key))!;
    const concurrentEvent = createEvent({timestamp: first.timestamp - 100});
    await service.appendEvent({session: otherHandle, event: concurrentEvent});
    await setStoredUpdateTime(roundToSecond(concurrentEvent.timestamp));

    await expect(
      service.appendEvent({
        session,
        event: createEvent({timestamp: baseTime + 1500}),
      }),
    ).rejects.toThrow(StaleSessionError);

    const stored = await service.getSession(key);
    expect(stored?.events.map((e) => e.id).sort()).toEqual(
      [first.id, concurrentEvent.id].sort(),
    );
  });

  it('rejects a rounded session when a concurrent event has the same timestamp and a smaller id', async () => {
    const session = await service.createSession(key);
    const first = createEvent({
      id: 'ffffffff-event',
      timestamp: baseTime + 1000,
    });
    await service.appendEvent({session, event: first});
    await setStoredUpdateTime(roundToSecond(first.timestamp));

    const otherHandle = (await service.getSession(key))!;
    const concurrentEvent = createEvent({
      id: '00000000-event',
      timestamp: first.timestamp,
    });
    expect(concurrentEvent.id < first.id).toBe(true);
    await service.appendEvent({session: otherHandle, event: concurrentEvent});
    await setStoredUpdateTime(roundToSecond(concurrentEvent.timestamp));

    await expect(
      service.appendEvent({
        session,
        event: createEvent({timestamp: baseTime + 1500}),
      }),
    ).rejects.toThrow(StaleSessionError);
  });

  it('accepts a rounded session loaded with numRecentEvents', async () => {
    const created = await service.createSession(key);
    const oldest = createEvent({timestamp: baseTime + 100});
    const recent = createEvent({timestamp: baseTime + 200});
    await service.appendEvent({session: created, event: oldest});
    await service.appendEvent({session: created, event: recent});

    const session = (await service.getSession({
      ...key,
      config: {numRecentEvents: 1},
    }))!;
    expect(session.events.map((e) => e.id)).toEqual([recent.id]);
    const first = createEvent({timestamp: baseTime + 1000});
    await service.appendEvent({session, event: first});
    await setStoredUpdateTime(roundToSecond(first.timestamp));

    const second = createEvent({timestamp: baseTime + 1500});
    await expect(service.appendEvent({session, event: second})).resolves.toBe(
      second,
    );
  });

  it('rejects a numRecentEvents session when a concurrent event was inserted with an earlier timestamp', async () => {
    const created = await service.createSession(key);
    const middleEvent = createEvent({
      id: 'middle-event',
      timestamp: baseTime + 200,
    });
    const recentEvent = createEvent({
      id: 'recent-event',
      timestamp: baseTime + 300,
    });
    await service.appendEvent({session: created, event: middleEvent});
    await service.appendEvent({session: created, event: recentEvent});

    const session = (await service.getSession({
      ...key,
      config: {numRecentEvents: 1},
    }))!;
    expect(session.events.map((e) => e.id)).toEqual([recentEvent.id]);

    const first = createEvent({
      id: 'first-event',
      timestamp: baseTime + 1000,
    });
    await service.appendEvent({session, event: first});
    await setStoredUpdateTime(roundToSecond(first.timestamp));

    const orm = (service as unknown as {orm: MikroORM}).orm;
    const em = orm.em.fork();
    const concurrentEarly = createEvent({
      id: 'concurrent-early',
      timestamp: baseTime + 100,
    });
    const storageEvent = em.create(StorageEvent, {
      id: concurrentEarly.id,
      session: em.getReference(StorageSession, [
        key.sessionId,
        key.appName,
        key.userId,
      ]),
      invocationId: concurrentEarly.invocationId,
      timestamp: new Date(concurrentEarly.timestamp),
      eventData: concurrentEarly,
    });
    em.persist(storageEvent);
    await em.flush();

    const second = createEvent({
      id: 'second-event',
      timestamp: baseTime + 1500,
    });
    await expect(service.appendEvent({session, event: second})).rejects.toThrow(
      StaleSessionError,
    );
  });

  it('verifies that appendEvent handles marker-less sessions with > 500 events without SQL parameter limit errors', async () => {
    await service.createSession(key);
    const orm = (service as unknown as {orm: MikroORM}).orm;
    const em = orm.em.fork();

    const count = 505;
    const events: Event[] = [];
    const storageEvents: StorageEvent[] = [];
    for (let i = 0; i < count; i++) {
      const event = createEvent({
        id: `bulk-event-${String(i).padStart(5, '0')}`,
        timestamp: baseTime + i + 1,
      });
      events.push(event);
      storageEvents.push(
        em.create(StorageEvent, {
          id: event.id,
          session: em.getReference(StorageSession, [
            key.sessionId,
            key.appName,
            key.userId,
          ]),
          invocationId: event.invocationId,
          timestamp: new Date(event.timestamp),
          eventData: event,
        }),
      );
    }

    for (let i = 0; i < storageEvents.length; i += 200) {
      em.persist(storageEvents.slice(i, i + 200));
      await em.flush();
    }

    const lastEvent = events[events.length - 1];
    const roundedStoredUpdateTime = roundToSecond(lastEvent.timestamp);
    await setStoredUpdateTime(roundedStoredUpdateTime);

    // Marker-less session whose events match storage exactly.
    const session = createSession({
      id: key.sessionId,
      appName: key.appName,
      userId: key.userId,
      state: {},
      events: [...events],
      lastUpdateTime: roundedStoredUpdateTime - 500,
    });

    const nextEvent = createEvent({
      id: 'bulk-next-event',
      timestamp: roundedStoredUpdateTime + 100,
    });
    // Acceptance: all stored events are known to session.events, exercising
    // the > MAX_IN_QUERY_IDS in-memory scan path.
    await expect(
      service.appendEvent({session, event: nextEvent}),
    ).resolves.toBe(nextEvent);

    // Insert a concurrent event into storage with a timestamp before the
    // latest event, so the latest event in storage still matches the session's
    // last event, but storage contains an extra event not in the session.
    const concurrentEvent = createEvent({
      id: 'concurrent-unknown',
      timestamp: baseTime + 50,
    });
    const extraStorageEvent = em.create(StorageEvent, {
      id: concurrentEvent.id,
      session: em.getReference(StorageSession, [
        key.sessionId,
        key.appName,
        key.userId,
      ]),
      invocationId: concurrentEvent.invocationId,
      timestamp: new Date(concurrentEvent.timestamp),
      eventData: concurrentEvent,
    });
    em.persist(extraStorageEvent);
    await em.flush();

    // Now storage has: events (505), nextEvent (1), extraStorageEvent (1).
    // The latest event in storage is nextEvent.
    // Create a marker-less session that includes nextEvent as its last event
    // and >500 events, but omits concurrentEvent.
    const staleSession = createSession({
      id: key.sessionId,
      appName: key.appName,
      userId: key.userId,
      state: {},
      events: [...events, nextEvent],
      lastUpdateTime: nextEvent.timestamp - 500,
    });

    // Rejection: storage holds concurrentEvent which is not in staleSession.events.
    // The in-memory scan path detects the missing event and throws StaleSessionError.
    await expect(
      service.appendEvent({
        session: staleSession,
        event: createEvent({
          id: 'rejected-event',
          timestamp: nextEvent.timestamp + 100,
        }),
      }),
    ).rejects.toThrow(StaleSessionError);
  });

  it('compares timestamps when the caller changed lastUpdateTime', async () => {
    const session = await service.createSession(key);
    session.lastUpdateTime = baseTime - 5000;

    await expect(
      service.appendEvent({
        session,
        event: createEvent({timestamp: baseTime + 100}),
      }),
    ).rejects.toThrow(StaleSessionError);

    session.lastUpdateTime = baseTime + 5000;
    const event = createEvent({timestamp: baseTime + 6000});
    await expect(service.appendEvent({session, event})).resolves.toBe(event);

    const marker = (
      session as unknown as {
        [key: symbol]: {totalEventCount?: number; eventsComplete: boolean};
      }
    )[Symbol.for('google.adk.session.storageUpdateMarker')];
    expect(marker?.totalEventCount).toBeUndefined();
    expect(marker?.eventsComplete).toBe(false);
  });

  it('formats sub-second timestamps in StaleSessionError messages', async () => {
    const session = await service.createSession(key);
    const otherHandle = (await service.getSession(key))!;
    await service.appendEvent({
      session: otherHandle,
      event: createEvent({timestamp: baseTime + 200}),
    });

    await expect(
      service.appendEvent({
        session,
        event: createEvent({timestamp: baseTime + 300}),
      }),
    ).rejects.toThrow(
      'The last_update_time provided in the session object 2026-01-01 00:00:00.750 is earlier than the update_time in the storage_session 2026-01-01 00:00:00.950.',
    );
  });

  it('keeps the revision marker out of the enumerable session shape', async () => {
    const session = await service.createSession(key);
    await service.appendEvent({
      session,
      event: createEvent({timestamp: baseTime + 100}),
    });
    const listed = (await service.listSessions(key)).sessions[0];
    const fetched = (await service.getSession(key))!;

    for (const s of [session, listed, fetched]) {
      expect(Object.keys(s).sort()).toEqual([
        'appName',
        'events',
        'id',
        'lastUpdateTime',
        'state',
        'userId',
      ]);
      expect(Object.keys(JSON.parse(JSON.stringify(s))).sort()).toEqual(
        Object.keys(s).sort(),
      );
      expect(Object.getOwnPropertySymbols(s)).toContain(
        Symbol.for('google.adk.session.storageUpdateMarker'),
      );
    }
  });
});

function isLockedFileError(error: unknown): boolean {
  if (!(error instanceof Error) || !('code' in error)) {
    return false;
  }
  return (
    error.code === 'EBUSY' ||
    error.code === 'EPERM' ||
    error.code === 'ENOTEMPTY'
  );
}

async function removeTempDir(tmpDir: string): Promise<void> {
  try {
    await fs.rm(tmpDir, {
      recursive: true,
      force: true,
      maxRetries: 5,
      retryDelay: 100,
    });
  } catch (error: unknown) {
    if (!isLockedFileError(error)) {
      throw error;
    }
  }
}

describe('DatabaseSessionService with sqlite:///:memory:', () => {
  const services: DatabaseSessionService[] = [];

  afterEach(async () => {
    for (const service of services.splice(0)) {
      await (service as unknown as {orm?: MikroORM}).orm?.close();
    }
  });

  it('opens an in-memory database that is not shared', async () => {
    const first = new DatabaseSessionService('sqlite:///:memory:');
    services.push(first);
    await first.init();
    await first.createSession({
      appName: 'test-app',
      userId: 'test-user',
      sessionId: 'memory-session',
      state: {key: 'value'},
    });

    const readBack = await first.getSession({
      appName: 'test-app',
      userId: 'test-user',
      sessionId: 'memory-session',
    });
    expect(readBack?.state['key']).toBe('value');

    const second = new DatabaseSessionService('sqlite:///:memory:');
    services.push(second);
    await second.init();
    const unseen = await second.getSession({
      appName: 'test-app',
      userId: 'test-user',
      sessionId: 'memory-session',
    });
    expect(unseen).toBeUndefined();
  });

  it('forwards additional MikroORM options when constructed with a URI string', async () => {
    const initSpy = vi.spyOn(MikroORM, 'init');
    const customService = new DatabaseSessionService('sqlite:///:memory:', {
      debug: false,
      allowGlobalContext: true,
      staleSession: 'reload',
    });
    services.push(customService);

    await customService.init();

    expect(initSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        dbName: ':memory:',
        debug: false,
        allowGlobalContext: true,
      }),
    );
    expect(initSpy.mock.calls[0]?.[0]).not.toHaveProperty('staleSession');
    initSpy.mockRestore();
  });

  it('honors second-argument options when the first argument is an options object', async () => {
    const initSpy = vi.spyOn(MikroORM, 'init');
    const customService = new DatabaseSessionService(
      {dbName: ':memory:', driver: SqliteDriver},
      {allowGlobalContext: true, staleSession: 'reload'},
    );
    services.push(customService);

    await customService.init();

    expect(initSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        dbName: ':memory:',
        driver: SqliteDriver,
        allowGlobalContext: true,
      }),
    );
    expect(initSpy.mock.calls[0]?.[0]).not.toHaveProperty('staleSession');
    initSpy.mockRestore();

    const key = {appName: 'test-app', userId: 'test-user', sessionId: 's1'};
    const session = await customService.createSession(key);
    const otherHandle = (await customService.getSession(key))!;
    const now = Date.now();
    const concurrentEvent = createEvent({timestamp: now + 10});
    await customService.appendEvent({
      session: otherHandle,
      event: concurrentEvent,
    });

    const ownEvent = createEvent({timestamp: now + 20});
    await expect(
      customService.appendEvent({session, event: ownEvent}),
    ).resolves.toBe(ownEvent);
    expect(session.events.map((e) => e.id)).toEqual([
      concurrentEvent.id,
      ownEvent.id,
    ]);
  });

  it.each([
    {
      label: 'options object with SqliteDriver',
      createService: (
        onCreateConnection: (connection: unknown) => Promise<void>,
      ) =>
        new DatabaseSessionService({
          dbName: ':memory:',
          driver: SqliteDriver,
          allowGlobalContext: true,
          onCreateConnection,
        }),
    },
    {
      label: 'sqlite:// URI string',
      createService: (
        onCreateConnection: (connection: unknown) => Promise<void>,
      ) =>
        new DatabaseSessionService('sqlite://:memory:', {
          allowGlobalContext: true,
          onCreateConnection,
        }),
    },
  ])(
    'enforces SQLite foreign keys on created connections and sessions/events schema for $label',
    async ({createService}) => {
      const originalInit = MikroORM.init.bind(MikroORM);
      let capturedOrm: Awaited<ReturnType<typeof MikroORM.init>> | undefined;
      let capturedOnCreateConnection:
        ((connection: unknown) => Promise<void>) | undefined;
      const executedSql: string[] = [];
      const initSpy = vi
        .spyOn(MikroORM, 'init')
        .mockImplementation(async (options) => {
          capturedOnCreateConnection = options?.onCreateConnection;
          const orm = await originalInit(options);
          capturedOrm = orm;
          const connection = orm.driver.getConnection();
          const originalExecute = connection.execute.bind(connection);
          vi.spyOn(connection, 'execute').mockImplementation(
            (query, params, method, ctx) => {
              executedSql.push(query);
              return originalExecute(query, params, method, ctx);
            },
          );
          return orm;
        });

      const hookEvents: string[] = [];
      const onCreateConnection = vi.fn(async (_connection: unknown) => {
        hookEvents.push('caller-hook');
      });
      const customService = createService(onCreateConnection);
      services.push(customService);

      try {
        await customService.init();
      } finally {
        initSpy.mockRestore();
      }

      expect(onCreateConnection).toHaveBeenCalledTimes(1);
      expect(executedSql).toContain('PRAGMA foreign_keys = ON');
      expect(capturedOrm).toBeDefined();
      expect(capturedOnCreateConnection).toBeDefined();

      // Verify a new connection runs PRAGMA foreign_keys = ON before the caller hook.
      const pooledConnection = {
        executeQuery: vi.fn(async (compiled: {sql: string}) => {
          hookEvents.push(compiled.sql);
          return {rows: []};
        }),
      };
      await capturedOnCreateConnection?.(pooledConnection);
      expect(hookEvents).toEqual([
        'caller-hook',
        'PRAGMA foreign_keys = ON',
        'caller-hook',
      ]);

      const connection = capturedOrm?.driver.getConnection();
      const pragmaRows = await connection?.execute('PRAGMA foreign_keys');
      expect(pragmaRows).toEqual([{foreign_keys: 1}]);

      const fkRows = (await connection?.execute(
        "PRAGMA foreign_key_list('events')",
      )) as Array<{table: string; from: string; to: string; on_delete: string}>;
      expect(fkRows).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            table: 'sessions',
            from: 'session_id',
            to: 'id',
            on_delete: 'CASCADE',
          }),
          expect.objectContaining({
            table: 'sessions',
            from: 'app_name',
            to: 'app_name',
            on_delete: 'CASCADE',
          }),
          expect.objectContaining({
            table: 'sessions',
            from: 'user_id',
            to: 'user_id',
            on_delete: 'CASCADE',
          }),
        ]),
      );

      // Orphan events referencing a missing session must be rejected by the FK.
      await expect(
        connection?.execute(
          "INSERT INTO events (id, app_name, user_id, session_id, invocation_id, timestamp, event_data) VALUES ('e-orphan', 'app', 'user', 'missing', 'inv', 0, '{}')",
        ),
      ).rejects.toThrow(/FOREIGN KEY constraint failed/);

      // Real sessions -> events cascade when deleting the parent row directly.
      const session = await customService.createSession({
        appName: 'fk-app',
        userId: 'fk-user',
        sessionId: 'fk-sess',
      });
      await customService.appendEvent({
        session,
        event: createEvent({id: 'fk-evt', invocationId: 'inv-fk'}),
      });
      await connection?.execute(
        "DELETE FROM sessions WHERE app_name = 'fk-app' AND user_id = 'fk-user' AND id = 'fk-sess'",
      );
      const remainingEvents = (await connection?.execute(
        "SELECT id FROM events WHERE session_id = 'fk-sess'",
      )) as Array<{id: string}>;
      expect(remainingEvents).toEqual([]);
    },
  );

  async function initCapturingOrm(
    sessionService: DatabaseSessionService,
  ): Promise<Awaited<ReturnType<typeof MikroORM.init>>> {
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
      await sessionService.init();
    } catch (error) {
      await capturedOrm?.close(true);
      throw error;
    } finally {
      initSpy.mockRestore();
    }
    if (!capturedOrm) {
      throw new Error('Expected MikroORM.init to capture an ORM instance.');
    }
    return capturedOrm;
  }

  it('deletes events before sessions transactionally in deleteSession against a non-cascading FK schema', async () => {
    const tmpDir = await fs.mkdtemp(
      path.join(os.tmpdir(), 'adk-db-non-cascade-fk-'),
    );
    const dbPath = path.join(tmpDir, 'non_cascade.sqlite');

    let setupOrm: Awaited<ReturnType<typeof MikroORM.init>> | undefined;
    let fileOrm: Awaited<ReturnType<typeof MikroORM.init>> | undefined;
    try {
      setupOrm = await MikroORM.init({
        dbName: dbPath,
        driver: SqliteDriver,
        entities: ENTITIES,
        allowGlobalContext: true,
      });
      const setupConn = setupOrm.driver.getConnection();
      await setupConn.execute('PRAGMA foreign_keys = ON');
      await setupConn.execute(
        'CREATE TABLE `adk_internal_metadata` (`key` text not null, `value` text not null, primary key (`key`))',
      );
      await setupConn.execute(
        'CREATE TABLE `app_states` (`app_name` text not null, `state` json not null, `update_time` datetime not null, primary key (`app_name`))',
      );
      await setupConn.execute(
        'CREATE TABLE `user_states` (`app_name` text not null, `user_id` text not null, `state` json not null, `update_time` datetime not null, primary key (`app_name`, `user_id`))',
      );
      await setupConn.execute(
        'CREATE TABLE `sessions` (`id` text not null, `app_name` text not null, `user_id` text not null, `state` json not null, `create_time` datetime not null, `update_time` datetime not null, primary key (`id`, `app_name`, `user_id`))',
      );
      await setupConn.execute(
        'CREATE TABLE `events` (`id` text not null, `app_name` text not null, `user_id` text not null, `session_id` text not null, `invocation_id` text not null, `timestamp` datetime not null, `event_data` json not null, primary key (`id`, `app_name`, `user_id`, `session_id`), foreign key (`app_name`, `user_id`, `session_id`) references `sessions` (`app_name`, `user_id`, `id`))',
      );
      await setupOrm.close(true);
      setupOrm = undefined;

      const fileService = new DatabaseSessionService({
        dbName: dbPath,
        driver: SqliteDriver,
        allowGlobalContext: true,
      });
      fileOrm = await initCapturingOrm(fileService);
      const session = await fileService.createSession({
        appName: 'non-cascade-app',
        userId: 'u1',
        sessionId: 's1',
      });
      await fileService.appendEvent({
        session,
        event: createEvent({id: 'e1', invocationId: 'inv-1'}),
      });

      // Verify deleting the parent row first fails under PRAGMA foreign_keys = ON.
      await expect(
        fileOrm.em.fork().nativeDelete(StorageSession, {
          appName: 'non-cascade-app',
          userId: 'u1',
          id: 's1',
        }),
      ).rejects.toThrow(/FOREIGN KEY constraint failed/);

      await expect(
        fileService.deleteSession({
          appName: 'non-cascade-app',
          userId: 'u1',
          sessionId: 's1',
        }),
      ).resolves.toBeUndefined();

      expect(
        await fileService.getSession({
          appName: 'non-cascade-app',
          userId: 'u1',
          sessionId: 's1',
        }),
      ).toBeUndefined();
      expect(
        await fileOrm.em.fork().count(StorageEvent, {
          appName: 'non-cascade-app',
          userId: 'u1',
          sessionId: 's1',
        }),
      ).toBe(0);
    } finally {
      await Promise.allSettled([setupOrm?.close(true), fileOrm?.close(true)]);
      await removeTempDir(tmpDir);
    }
  });

  it('rolls back event deletion in deleteSession when deleting the session fails', async () => {
    const txService = new DatabaseSessionService('sqlite://:memory:', {
      allowGlobalContext: true,
    });
    services.push(txService);
    const orm = await initCapturingOrm(txService);
    const session = await txService.createSession({
      appName: 'tx-app',
      userId: 'u1',
      sessionId: 's1',
    });
    await txService.appendEvent({
      session,
      event: createEvent({id: 'e1', invocationId: 'inv-1'}),
    });

    const origFork = orm.em.fork.bind(orm.em);
    const forkSpy = vi.spyOn(orm.em, 'fork').mockImplementation((...args) => {
      const em = origFork(...args);
      const origTransactional = em.transactional.bind(em);
      vi.spyOn(em, 'transactional').mockImplementation((cb, options) =>
        origTransactional(async (txEm) => {
          const origNativeDelete = txEm.nativeDelete.bind(txEm);
          vi.spyOn(txEm, 'nativeDelete').mockImplementation(
            async (entityName, where, opts) => {
              if (entityName === StorageSession) {
                throw new Error('simulated delete failure');
              }
              return origNativeDelete(entityName, where, opts);
            },
          );
          return cb(txEm);
        }, options),
      );
      return em;
    });

    try {
      await expect(
        txService.deleteSession({
          appName: 'tx-app',
          userId: 'u1',
          sessionId: 's1',
        }),
      ).rejects.toThrow('simulated delete failure');
    } finally {
      forkSpy.mockRestore();
    }

    const loaded = await txService.getSession({
      appName: 'tx-app',
      userId: 'u1',
      sessionId: 's1',
    });
    expect(loaded?.events.map((e) => e.id)).toEqual(['e1']);
  });

  it('acquires a pessimistic write lock on StorageSession before deleting events in deleteSession', async () => {
    const lockService = new DatabaseSessionService('sqlite://:memory:', {
      allowGlobalContext: true,
    });
    services.push(lockService);
    const orm = await initCapturingOrm(lockService);
    const session = await lockService.createSession({
      appName: 'lock-app',
      userId: 'u1',
      sessionId: 's1',
    });
    await lockService.appendEvent({
      session,
      event: createEvent({id: 'e1', invocationId: 'inv-1'}),
    });

    const callOrder: string[] = [];
    const origFork = orm.em.fork.bind(orm.em);
    const forkSpy = vi.spyOn(orm.em, 'fork').mockImplementation((...args) => {
      const em = origFork(...args);
      const origTransactional = em.transactional.bind(em);
      vi.spyOn(em, 'transactional').mockImplementation((cb, options) =>
        origTransactional(async (txEm) => {
          const origFindOne = txEm.findOne.bind(txEm);
          vi.spyOn(txEm, 'findOne').mockImplementation(
            async (entityName, where, opts) => {
              if (
                entityName === StorageSession &&
                opts?.lockMode === LockMode.PESSIMISTIC_WRITE
              ) {
                callOrder.push('lock:StorageSession');
              }
              return origFindOne(entityName, where, opts);
            },
          );
          const origNativeDelete = txEm.nativeDelete.bind(txEm);
          vi.spyOn(txEm, 'nativeDelete').mockImplementation(
            async (entityName, where, opts) => {
              if (entityName === StorageEvent) {
                callOrder.push('delete:StorageEvent');
              } else if (entityName === StorageSession) {
                callOrder.push('delete:StorageSession');
              }
              return origNativeDelete(entityName, where, opts);
            },
          );
          return cb(txEm);
        }, options),
      );
      return em;
    });

    try {
      await lockService.deleteSession({
        appName: 'lock-app',
        userId: 'u1',
        sessionId: 's1',
      });
    } finally {
      forkSpy.mockRestore();
    }

    expect(callOrder).toEqual([
      'lock:StorageSession',
      'delete:StorageEvent',
      'delete:StorageSession',
    ]);
    expect(
      await lockService.getSession({
        appName: 'lock-app',
        userId: 'u1',
        sessionId: 's1',
      }),
    ).toBeUndefined();
  });

  it('does not emit a redundant session update when committing deleteSession on SQLite', async () => {
    const deleteService = new DatabaseSessionService('sqlite://:memory:', {
      allowGlobalContext: true,
    });
    services.push(deleteService);
    const orm = await initCapturingOrm(deleteService);
    const session = await deleteService.createSession({
      appName: 'delete-app',
      userId: 'u1',
      sessionId: 's1',
    });
    await deleteService.appendEvent({
      session,
      event: createEvent({id: 'e1', invocationId: 'inv-1'}),
    });

    const executedSql: string[] = [];
    const connection = orm.driver.getConnection();
    const origExecute = connection.execute.bind(connection);
    const executeSpy = vi
      .spyOn(connection, 'execute')
      .mockImplementation(async (query, params, method, ctx) => {
        executedSql.push(query);
        return origExecute(query, params, method, ctx);
      });

    try {
      await deleteService.deleteSession({
        appName: 'delete-app',
        userId: 'u1',
        sessionId: 's1',
      });
    } finally {
      executeSpy.mockRestore();
    }

    const sessionUpdates = executedSql.filter((sql) =>
      /^update\s+[`"[]?sessions[`"\]]?/i.test(sql.trim()),
    );
    expect(sessionUpdates).toEqual([]);
  });

  it('preserves the updated raw events.timestamp column on SQLite when updating an existing event without a revision marker', async () => {
    const sqliteService = new DatabaseSessionService('sqlite://:memory:', {
      allowGlobalContext: true,
    });
    services.push(sqliteService);
    const orm = await initCapturingOrm(sqliteService);

    const initialTimeMs = Date.parse('2026-01-01T00:00:01.000Z');
    const updatedTimeMs = Date.parse('2026-01-01T00:00:05.000Z');
    const createdSession = await sqliteService.createSession({
      appName: 'sqlite-ts-app',
      userId: 'u1',
      sessionId: 's1',
    });
    const initialEvent = createEvent({
      id: 'evt-1',
      invocationId: 'inv-1',
      content: {role: 'user', parts: [{text: 'initial'}]},
      timestamp: initialTimeMs,
    });
    await sqliteService.appendEvent({
      session: createdSession,
      event: initialEvent,
    });

    // Detached session without a revision marker and an older lastUpdateTime
    // forces sessionMatchesStorageRevision to inspect stored events.
    const detachedSession = createSession({
      id: 's1',
      appName: 'sqlite-ts-app',
      userId: 'u1',
      state: {},
      events: [initialEvent],
      lastUpdateTime: initialTimeMs - 1000,
    });
    const updatedEvent = createEvent({
      id: 'evt-1',
      invocationId: 'inv-1',
      content: {role: 'user', parts: [{text: 'updated'}]},
      timestamp: updatedTimeMs,
    });

    await sqliteService.appendEvent({
      session: detachedSession,
      event: updatedEvent,
    });

    const rows = await orm.driver
      .getConnection()
      .execute<Array<{timestamp: number | string | Date; event_data: string}>>(
        'select timestamp, event_data from events where id = ?',
        ['evt-1'],
      );
    expect(rows).toHaveLength(1);
    const rawTimestamp = rows[0].timestamp;
    const rawTimestampMs =
      rawTimestamp instanceof Date
        ? rawTimestamp.getTime()
        : typeof rawTimestamp === 'number'
          ? rawTimestamp
          : Date.parse(rawTimestamp);
    expect(rawTimestampMs).toBe(updatedTimeMs);
    expect(JSON.parse(rows[0].event_data)).toEqual(
      expect.objectContaining({timestamp: updatedTimeMs}),
    );
  });

  it('does not wrap onCreateConnection with SQLite pragmas for non-SQLite drivers', async () => {
    const {PostgreSqlDriver} = await vi.importActual<
      typeof import('@mikro-orm/postgresql')
    >('@mikro-orm/postgresql');
    const userHook = vi.fn(async () => {});
    const stopAfterInit = new Error('stop after MikroORM.init');
    const initSpy = vi
      .spyOn(MikroORM, 'init')
      .mockRejectedValueOnce(stopAfterInit);

    const pgService = new DatabaseSessionService({
      driver: PostgreSqlDriver,
      dbName: 'adk',
      onCreateConnection: userHook,
    });
    try {
      await expect(pgService.init()).rejects.toThrow(stopAfterInit);
      expect(initSpy).toHaveBeenCalledTimes(1);
      expect(initSpy.mock.calls[0]?.[0]?.onCreateConnection).toBe(userHook);
    } finally {
      initSpy.mockRestore();
    }
  });

  it('initializes cleanly when MikroORM returns a minimal mock without a driver', async () => {
    const originalInit = MikroORM.init.bind(MikroORM);
    let createdOrm: Awaited<ReturnType<typeof MikroORM.init>> | undefined;
    let originalDriverDescriptor: PropertyDescriptor | undefined;
    const initSpy = vi
      .spyOn(MikroORM, 'init')
      .mockImplementation(async (options) => {
        const orm = await originalInit(options);
        createdOrm = orm;
        await orm.schema.create();
        vi.spyOn(orm.getMetadata(), 'getAll').mockReturnValue(new Map());
        originalDriverDescriptor = Object.getOwnPropertyDescriptor(
          orm,
          'driver',
        );
        Object.defineProperty(orm, 'driver', {
          value: undefined,
          configurable: true,
        });
        return orm;
      });

    const minimalService = new DatabaseSessionService('sqlite://:memory:');
    try {
      await expect(minimalService.init()).resolves.toBeUndefined();
    } finally {
      initSpy.mockRestore();
      if (createdOrm) {
        if (originalDriverDescriptor) {
          Object.defineProperty(createdOrm, 'driver', originalDriverDescriptor);
        } else {
          Reflect.deleteProperty(createdOrm, 'driver');
        }
        await createdOrm.close();
      }
    }
  });
});

describe('DatabaseSessionService MSSQL query compilation', () => {
  it('compiles scalar WHERE predicates without unbound aliases when updating an existing event on MsSqlDriver', async () => {
    const {MsSqlDriver} =
      await vi.importActual<typeof import('@mikro-orm/mssql')>(
        '@mikro-orm/mssql',
      );
    const originalInit = MikroORM.init.bind(MikroORM);
    let capturedOrm: Awaited<ReturnType<typeof MikroORM.init>> | undefined;
    const executedQueries: Array<{sql: string; params: readonly unknown[]}> =
      [];
    const initialTime = new Date('2026-01-01T00:00:01.000Z');
    const updatedTimeMs = Date.parse('2026-01-01T00:00:02.000Z');

    const initSpy = vi
      .spyOn(MikroORM, 'init')
      .mockImplementation(async (options) => {
        const orm = await originalInit(options);
        capturedOrm = orm;
        vi.spyOn(orm.schema, 'ensureDatabase').mockResolvedValue(true);
        vi.spyOn(orm.schema, 'create').mockResolvedValue();

        const connection = orm.driver.getConnection();
        vi.spyOn(connection, 'transactional').mockImplementation((cb) =>
          cb({}),
        );
        vi.spyOn(connection, 'execute').mockImplementation(
          async (query, params = [], method) => {
            const sql = query;
            executedQueries.push({sql, params});

            if (sql.includes('sys.tables')) {
              return [
                'adk_internal_metadata',
                'app_states',
                'events',
                'sessions',
                'user_states',
              ].map((tableName) => ({
                table_name: tableName,
                schema_name: 'dbo',
              }));
            }
            if (sql.includes('[adk_internal_metadata]')) {
              const row = {key: 'schema_version', value: '1'};
              return method === 'get' ? row : [row];
            }
            if (/^select\b/i.test(sql) && sql.includes('from [sessions]')) {
              const row = {
                id: 's1',
                app_name: 'test-app',
                user_id: 'test-user',
                state: '{}',
                create_time: initialTime,
                update_time: initialTime,
              };
              return method === 'get' ? row : [row];
            }
            if (/^select\b/i.test(sql) && sql.includes('from [app_states]')) {
              const row = {
                app_name: 'test-app',
                state: '{}',
                update_time: initialTime,
              };
              return method === 'get' ? row : [row];
            }
            if (/^select\b/i.test(sql) && sql.includes('from [user_states]')) {
              const row = {
                app_name: 'test-app',
                user_id: 'test-user',
                state: '{}',
                update_time: initialTime,
              };
              return method === 'get' ? row : [row];
            }
            if (
              /^select count\(\*\)/i.test(sql) &&
              sql.includes('from [events]')
            ) {
              const row = {count: 1};
              return method === 'get' ? row : [row];
            }
            if (/^select\b/i.test(sql) && sql.includes('from [events]')) {
              const row = {
                id: 'evt-1',
                session_id: 's1',
                app_name: 'test-app',
                user_id: 'test-user',
                invocation_id: 'inv-1',
                timestamp: initialTime,
                event_data: JSON.stringify({
                  id: 'evt-1',
                  invocation_id: 'inv-1',
                  actions: {},
                  timestamp: initialTime.getTime(),
                }),
              };
              return method === 'get' ? row : [row];
            }
            return {affectedRows: 1, insertId: 0, row: {}, rows: []};
          },
        );
        return orm;
      });

    const mssqlService = new DatabaseSessionService({
      driver: MsSqlDriver,
      dbName: 'adk',
      allowGlobalContext: true,
    });
    const session = createSession({
      id: 's1',
      appName: 'test-app',
      userId: 'test-user',
      state: {},
      events: [
        createEvent({
          id: 'evt-1',
          invocationId: 'inv-1',
          timestamp: initialTime.getTime(),
        }),
      ],
      lastUpdateTime: initialTime.getTime(),
    });
    const updatedEvent = createEvent({
      id: 'evt-1',
      invocationId: 'inv-1',
      content: {
        role: 'user',
        parts: [{text: 'updated on mssql'}],
      },
      customMetadata: {
        retryCount: 2,
      },
      timestamp: updatedTimeMs,
    });

    try {
      await mssqlService.appendEvent({session, event: updatedEvent});

      const eventUpdates = executedQueries.filter((entry) =>
        /^update \[events\]/i.test(entry.sql),
      );
      expect(eventUpdates).toHaveLength(1);

      const [{sql: updateSql, params: updateParams}] = eventUpdates;
      expect(updateSql).not.toMatch(/\[[a-z]\d+\]\./i);
      expect(updateSql).toContain(
        'where [id] = ? and [app_name] = ? and [user_id] = ? and [session_id] = ?',
      );
      const unwrappedParams = updateParams.map((param) =>
        typeof param === 'object' && param !== null && 'value' in param
          ? param.value
          : param,
      );
      expect(unwrappedParams.slice(-4)).toEqual([
        'evt-1',
        'test-app',
        'test-user',
        's1',
      ]);

      const serializedEventParam = unwrappedParams.find(
        (param): param is string =>
          typeof param === 'string' && param.includes('updated on mssql'),
      );
      expect(serializedEventParam).toBeDefined();
      const parsedEventData: unknown = JSON.parse(serializedEventParam ?? '{}');
      expect(parsedEventData).toEqual(
        expect.objectContaining({
          custom_metadata: {retryCount: 2},
        }),
      );
      expect(parsedEventData).not.toHaveProperty('author');
      expect(parsedEventData).not.toHaveProperty('branch');
    } finally {
      initSpy.mockRestore();
      await capturedOrm?.close(true);
    }
  });

  it.each([
    {
      name: 'updating an existing event',
      existingEventCount: 1,
      knownEventCount: 1,
      eventId: 'evt-1',
      expectedEventUpdateCount: 1,
    },
    {
      name: 'inserting a new event',
      existingEventCount: 0,
      knownEventCount: 1,
      eventId: 'evt-2',
      expectedEventUpdateCount: 0,
    },
    {
      name: 'inserting a new event with more than 500 known events',
      existingEventCount: 0,
      knownEventCount: 501,
      eventId: 'evt-502',
      expectedEventUpdateCount: 0,
    },
  ])(
    'emits no unbound alias in update [events] when sessionMatchesStorageRevision runs while $name on MsSqlDriver',
    async ({
      existingEventCount,
      knownEventCount,
      eventId,
      expectedEventUpdateCount,
    }) => {
      const {MsSqlDriver} =
        await vi.importActual<typeof import('@mikro-orm/mssql')>(
          '@mikro-orm/mssql',
        );
      const originalInit = MikroORM.init.bind(MikroORM);
      let capturedOrm: Awaited<ReturnType<typeof MikroORM.init>> | undefined;
      const executedQueries: Array<{sql: string; params: readonly unknown[]}> =
        [];
      const initialTime = new Date('2026-01-01T00:00:05.000Z');
      const olderTimeMs = Date.parse('2026-01-01T00:00:01.000Z');
      const updatedTimeMs = Date.parse('2026-01-01T00:00:06.000Z');
      const knownEvents = Array.from({length: knownEventCount}, (_, index) =>
        createEvent({
          id: `evt-${index + 1}`,
          invocationId: 'inv-1',
          timestamp: initialTime.getTime(),
        }),
      );
      const latestEventId = knownEvents[knownEvents.length - 1].id;

      const initSpy = vi
        .spyOn(MikroORM, 'init')
        .mockImplementation(async (options) => {
          const orm = await originalInit(options);
          capturedOrm = orm;
          vi.spyOn(orm.schema, 'ensureDatabase').mockResolvedValue(true);
          vi.spyOn(orm.schema, 'create').mockResolvedValue();

          const connection = orm.driver.getConnection();
          vi.spyOn(connection, 'transactional').mockImplementation((cb) =>
            cb({}),
          );
          vi.spyOn(connection, 'execute').mockImplementation(
            async (query, params = [], method) => {
              const sql = query;
              executedQueries.push({sql, params});

              if (sql.includes('sys.tables')) {
                return [
                  'adk_internal_metadata',
                  'app_states',
                  'events',
                  'sessions',
                  'user_states',
                ].map((tableName) => ({
                  table_name: tableName,
                  schema_name: 'dbo',
                }));
              }
              if (sql.includes('[adk_internal_metadata]')) {
                const row = {key: 'schema_version', value: '1'};
                return method === 'get' ? row : [row];
              }
              if (/^select\b/i.test(sql) && sql.includes('from [sessions]')) {
                const row = {
                  id: 's1',
                  app_name: 'test-app',
                  user_id: 'test-user',
                  state: '{}',
                  create_time: initialTime,
                  update_time: initialTime,
                };
                return method === 'get' ? row : [row];
              }
              if (/^select\b/i.test(sql) && sql.includes('from [app_states]')) {
                const row = {
                  app_name: 'test-app',
                  state: '{}',
                  update_time: initialTime,
                };
                return method === 'get' ? row : [row];
              }
              if (
                /^select\b/i.test(sql) &&
                sql.includes('from [user_states]')
              ) {
                const row = {
                  app_name: 'test-app',
                  user_id: 'test-user',
                  state: '{}',
                  update_time: initialTime,
                };
                return method === 'get' ? row : [row];
              }
              if (
                /^select count\(\*\)/i.test(sql) &&
                sql.includes('from [events]')
              ) {
                const count = /\bnot in\b/i.test(sql) ? 0 : existingEventCount;
                const row = {count};
                return method === 'get' ? row : [row];
              }
              if (/^select\b/i.test(sql) && sql.includes('from [events]')) {
                const latestRow = {
                  id: latestEventId,
                  session_id: 's1',
                  app_name: 'test-app',
                  user_id: 'test-user',
                  invocation_id: 'inv-1',
                  timestamp: initialTime,
                  event_data: JSON.stringify({
                    id: latestEventId,
                    invocation_id: 'inv-1',
                    actions: {},
                    timestamp: initialTime.getTime(),
                  }),
                };
                if (
                  method === 'get' ||
                  /\border by\b/i.test(sql) ||
                  /\btop\s*\(\s*1\s*\)/i.test(sql) ||
                  /\bfetch next 1\b/i.test(sql)
                ) {
                  return method === 'get' ? latestRow : [latestRow];
                }
                return knownEvents.map((knownEvent) => ({
                  id: knownEvent.id,
                  session_id: 's1',
                  app_name: 'test-app',
                  user_id: 'test-user',
                }));
              }
              return {affectedRows: 1, insertId: 0, row: {}, rows: []};
            },
          );
          return orm;
        });

      const mssqlService = new DatabaseSessionService({
        driver: MsSqlDriver,
        dbName: 'adk',
        allowGlobalContext: true,
      });
      const session = createSession({
        id: 's1',
        appName: 'test-app',
        userId: 'test-user',
        state: {},
        events: knownEvents,
        lastUpdateTime: olderTimeMs,
      });
      const event = createEvent({
        id: eventId,
        invocationId: 'inv-2',
        content: {
          role: 'user',
          parts: [{text: `mssql revision check ${eventId}`}],
        },
        timestamp: updatedTimeMs,
      });

      try {
        await mssqlService.appendEvent({session, event});

        const revisionSelects = executedQueries.filter(
          (entry) =>
            /^select\b/i.test(entry.sql) &&
            entry.sql.includes('from [events]') &&
            !/^select count\(\*\)/i.test(entry.sql),
        );
        expect(revisionSelects.length).toBeGreaterThanOrEqual(
          knownEventCount > 500 ? 2 : 1,
        );

        const eventUpdates = executedQueries.filter((entry) =>
          /^update \[events\]/i.test(entry.sql),
        );
        for (const {sql} of eventUpdates) {
          expect(sql).not.toMatch(/\[[a-z]\d+\]\./i);
        }
        expect(eventUpdates).toHaveLength(expectedEventUpdateCount);
      } finally {
        initSpy.mockRestore();
        await capturedOrm?.close(true);
      }
    },
  );

  it('orders events deterministically by timestamp and id without probing rowid on MsSqlDriver', async () => {
    const {MsSqlDriver} =
      await vi.importActual<typeof import('@mikro-orm/mssql')>(
        '@mikro-orm/mssql',
      );
    const originalInit = MikroORM.init.bind(MikroORM);
    let capturedOrm: Awaited<ReturnType<typeof MikroORM.init>> | undefined;
    const executedQueries: Array<{sql: string; params: readonly unknown[]}> =
      [];
    const initialTime = new Date('2026-01-01T00:00:01.000Z');

    const initSpy = vi
      .spyOn(MikroORM, 'init')
      .mockImplementation(async (options) => {
        const orm = await originalInit(options);
        capturedOrm = orm;
        vi.spyOn(orm.schema, 'ensureDatabase').mockResolvedValue(true);
        vi.spyOn(orm.schema, 'create').mockResolvedValue();

        const connection = orm.driver.getConnection();
        vi.spyOn(connection, 'execute').mockImplementation(
          async (query, params = [], method) => {
            const sql = query;
            executedQueries.push({sql, params});

            if (sql.includes('sys.tables')) {
              return [
                'adk_internal_metadata',
                'app_states',
                'events',
                'sessions',
                'user_states',
              ].map((tableName) => ({
                table_name: tableName,
                schema_name: 'dbo',
              }));
            }
            if (sql.includes('[adk_internal_metadata]')) {
              const row = {key: 'schema_version', value: '1'};
              return method === 'get' ? row : [row];
            }
            if (/^select\b/i.test(sql) && sql.includes('from [sessions]')) {
              const row = {
                id: 's1',
                app_name: 'test-app',
                user_id: 'test-user',
                state: '{}',
                create_time: initialTime,
                update_time: initialTime,
              };
              return method === 'get' ? row : [row];
            }
            if (/^select\b/i.test(sql) && sql.includes('from [app_states]')) {
              const row = {
                app_name: 'test-app',
                state: '{}',
                update_time: initialTime,
              };
              return method === 'get' ? row : [row];
            }
            if (/^select\b/i.test(sql) && sql.includes('from [user_states]')) {
              const row = {
                app_name: 'test-app',
                user_id: 'test-user',
                state: '{}',
                update_time: initialTime,
              };
              return method === 'get' ? row : [row];
            }
            if (/^select\b/i.test(sql) && sql.includes('from [events]')) {
              return [
                {
                  id: 'e2',
                  session_id: 's1',
                  app_name: 'test-app',
                  user_id: 'test-user',
                  invocation_id: 'inv-1',
                  timestamp: initialTime,
                  event_data: JSON.stringify({
                    id: 'e2',
                    invocation_id: 'inv-1',
                    actions: {},
                    timestamp: initialTime.getTime(),
                  }),
                },
                {
                  id: 'e1',
                  session_id: 's1',
                  app_name: 'test-app',
                  user_id: 'test-user',
                  invocation_id: 'inv-1',
                  timestamp: initialTime,
                  event_data: JSON.stringify({
                    id: 'e1',
                    invocation_id: 'inv-1',
                    actions: {},
                    timestamp: initialTime.getTime(),
                  }),
                },
              ];
            }
            return {affectedRows: 1, insertId: 0, row: {}, rows: []};
          },
        );
        return orm;
      });

    const mssqlService = new DatabaseSessionService({
      driver: MsSqlDriver,
      dbName: 'adk',
      allowGlobalContext: true,
    });

    try {
      const loaded = await mssqlService.getSession({
        appName: 'test-app',
        userId: 'test-user',
        sessionId: 's1',
      });
      expect(loaded?.events.map((e) => e.id)).toEqual(['e1', 'e2']);

      expect(
        executedQueries.some((entry) => /\browid\b/i.test(entry.sql)),
      ).toBe(false);

      const eventSelects = executedQueries.filter(
        (entry) =>
          /^select\b/i.test(entry.sql) && entry.sql.includes('from [events]'),
      );
      expect(eventSelects).toHaveLength(1);
      expect(eventSelects[0].sql).toMatch(
        /order by \[s0\]\.\[timestamp\] desc, \[s0\]\.\[id\] desc/i,
      );
    } finally {
      initSpy.mockRestore();
      await capturedOrm?.close(true);
    }
  });
});

describe('isDatabaseConnectionString', () => {
  it('should identify valid URI connection strings', () => {
    expect(
      isDatabaseConnectionString('postgres://user:pass@localhost:5432/db'),
    ).toBe(true);
    expect(
      isDatabaseConnectionString('postgresql://user:pass@localhost:5432/db'),
    ).toBe(true);
    expect(
      isDatabaseConnectionString('mysql://user:pass@localhost:3306/db'),
    ).toBe(true);
    expect(
      isDatabaseConnectionString('mariadb://user:pass@localhost:3306/db'),
    ).toBe(true);
    expect(isDatabaseConnectionString('sqlite://:memory:')).toBe(true);
    expect(isDatabaseConnectionString('sqlite:///path/to/db.sqlite')).toBe(
      true,
    );
    expect(
      isDatabaseConnectionString('mssql://user:pass@localhost:1433/db'),
    ).toBe(true);
  });

  it('should reject invalid strings', () => {
    expect(isDatabaseConnectionString('')).toBe(false);
    expect(isDatabaseConnectionString(undefined)).toBe(false);
    expect(isDatabaseConnectionString('http://google.com')).toBe(false);
    expect(isDatabaseConnectionString('https://google.com')).toBe(false);
    expect(isDatabaseConnectionString('/path/to/file')).toBe(false);
    expect(isDatabaseConnectionString('C:\\path\\to\\file')).toBe(false);
    expect(isDatabaseConnectionString('just some text')).toBe(false);
    expect(isDatabaseConnectionString('random=text;with=semicolons')).toBe(
      false,
    ); // Has = and ; but no common keys
    expect(isDatabaseConnectionString('Server=myServer')).toBe(false); // Missing semicolon implies not a full connection string or just a weird config
  });
});

describe('StaleSessionError exports', () => {
  it('exports StaleSessionError and isStaleSessionError from the common and web entry points', async () => {
    const common = await import('../../src/common.js');
    const web = await import('../../src/index_web.js');

    for (const entry of [common, web]) {
      expect(entry.StaleSessionError).toBe(StaleSessionError);
      expect(entry.isStaleSessionError).toBe(isStaleSessionError);
      expect(
        entry.isStaleSessionError(new entry.StaleSessionError('stale')),
      ).toBe(true);
    }
  });
});
