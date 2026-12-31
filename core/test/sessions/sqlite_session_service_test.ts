/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  AlreadyExistsError,
  InMemorySessionService,
  type ListSessionsRequest,
  type Session,
  SessionNotFoundError,
  SqliteSessionService,
  StaleSessionError,
  State,
  createEvent,
  createEventActions,
  isSqliteSessionService,
} from '@google/adk';
import {type Part, ToolType} from '@google/genai';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import {afterEach, beforeEach, describe, expect, it} from 'vitest';

type NodeSqliteModule = typeof import('node:sqlite');

async function tryLoadNodeSqlite(): Promise<NodeSqliteModule | undefined> {
  try {
    return await import('node:sqlite');
  } catch {
    return undefined;
  }
}

const sqliteModule = await tryLoadNodeSqlite();

function withRawDb<T>(
  dbPath: string,
  fn: (db: InstanceType<NodeSqliteModule['DatabaseSync']>) => T,
): T {
  if (!sqliteModule) {
    throw new Error('node:sqlite is unavailable in this Node.js runtime.');
  }
  const db = new sqliteModule.DatabaseSync(dbPath);
  try {
    return fn(db);
  } finally {
    db.close();
  }
}

function toFileUri(filePath: string, query: string): string {
  const posix = filePath.replace(/\\/g, '/');
  return `file:${/^[A-Za-z]:\//.test(posix) ? '/' : ''}${posix}?${query}`;
}

function sessionKey(
  overrides: {appName?: string; userId?: string; sessionId?: string} = {},
) {
  return {
    appName: overrides.appName ?? 'myApp',
    userId: overrides.userId ?? 'u1',
    sessionId: overrides.sessionId ?? 's1',
  };
}

function appendDelta({
  service,
  session,
  stateDelta,
  id,
  timestamp,
}: {
  service: SqliteSessionService;
  session: Session;
  stateDelta: Record<string, unknown>;
  id?: string;
  timestamp?: number;
}) {
  return service.appendEvent({
    session,
    event: createEvent({
      invocationId: 'inv-1',
      author: 'user',
      ...(id !== undefined ? {id} : {}),
      ...(timestamp !== undefined ? {timestamp} : {}),
      actions: createEventActions({stateDelta}),
    }),
  });
}

describe('SqliteSessionService', () => {
  let tempDir: string;
  let openServices: SqliteSessionService[];

  function trackService(service: SqliteSessionService): SqliteSessionService {
    openServices.push(service);
    return service;
  }

  function createTempDbService(filename = 'sessions.db'): SqliteSessionService {
    return trackService(new SqliteSessionService(path.join(tempDir, filename)));
  }

  beforeEach(async () => {
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'adk-sqlite-session-'));
    openServices = [];
  });

  afterEach(async () => {
    await Promise.allSettled(openServices.map((service) => service.close()));
    await fs.rm(tempDir, {recursive: true, force: true});
  });

  it('identifies instances with isSqliteSessionService', () => {
    const sqliteService = trackService(new SqliteSessionService(':memory:'));
    expect(isSqliteSessionService(sqliteService)).toBe(true);
    expect(isSqliteSessionService(new InMemorySessionService())).toBe(false);
    expect(
      isSqliteSessionService({
        [Symbol.for('google.adk.sqliteSessionService')]: false,
      }),
    ).toBe(false);
    expect(isSqliteSessionService({})).toBe(false);
    expect(isSqliteSessionService(null)).toBe(false);
    expect(isSqliteSessionService(undefined)).toBe(false);
  });

  describe.skipIf(!sqliteModule)(
    'schema initialization and read-only URIs',
    () => {
      it('rejects a pre-existing legacy events table lacking event_data and keeps schema unready', async () => {
        const legacyDbPath = path.join(tempDir, 'legacy.db');
        withRawDb(legacyDbPath, (db) => {
          db.exec(
            'CREATE TABLE events (id TEXT PRIMARY KEY, app_name TEXT, user_id TEXT, session_id TEXT)',
          );
        });

        const service = trackService(new SqliteSessionService(legacyDbPath));
        const expected =
          "incompatible legacy events table schema missing the 'event_data' column";
        await expect(service.init()).rejects.toThrow(expected);
        await expect(service.getSession(sessionKey())).rejects.toThrow(
          expected,
        );
      });

      it('does not mark schemaReady when initialization fails on a read-only empty database', async () => {
        const emptyDbPath = path.join(tempDir, 'empty-readonly.db');
        withRawDb(emptyDbPath, () => undefined);

        const service = trackService(
          new SqliteSessionService(`sqlite://${emptyDbPath}?mode=ro`),
        );
        await expect(service.init()).rejects.toThrow(/readonly/i);
        await expect(service.getSession(sessionKey())).rejects.toThrow(
          /readonly/i,
        );
      });

      it('allows read-only URI queries against an initialized database and makes init idempotent', async () => {
        const dbPath = path.join(tempDir, 'initialized.db');
        const writer = trackService(new SqliteSessionService(dbPath));
        await writer.init();
        await writer.init();
        const created = await writer.createSession({
          ...sessionKey({sessionId: 'session-ro'}),
          state: {role: 'reader'},
        });

        const reader = trackService(
          new SqliteSessionService(`sqlite://${dbPath}?mode=ro`),
        );
        expect(
          (await reader.getSession(sessionKey({sessionId: created.id})))?.state,
        ).toEqual({role: 'reader'});
        expect(
          (await reader.listSessions({appName: 'myApp'})).sessions.map(
            (s) => s.id,
          ),
        ).toEqual(['session-ro']);
      });
    },
  );

  describe.skipIf(!sqliteModule)('session service contract', () => {
    it('returns undefined when getting a missing session', async () => {
      const service = createTempDbService();
      expect(await service.getSession(sessionKey())).toBeUndefined();
    });

    it('creates, gets, and deletes a session', async () => {
      const service = createTempDbService();
      const beforeCreate = Date.now();
      const session = await service.createSession({
        appName: 'myApp',
        userId: 'testUser',
        state: {key: 'value'},
      });
      const afterCreate = Date.now();

      expect(session.appName).toBe('myApp');
      expect(session.userId).toBe('testUser');
      expect(session.id).toBeTruthy();
      expect(session.state).toEqual({key: 'value'});
      expect(session.lastUpdateTime).toBeGreaterThanOrEqual(beforeCreate);
      expect(session.lastUpdateTime).toBeLessThanOrEqual(afterCreate);

      const key = sessionKey({userId: 'testUser', sessionId: session.id});
      expect(await service.getSession(key)).toEqual(session);
      await service.deleteSession(key);
      expect(await service.getSession(key)).toBeUndefined();
    });

    it('creates and lists sessions with merged state', async () => {
      const service = createTempDbService();
      const ids = ['s-0', 's-1', 's-2', 's-3', 's-4'];
      for (const sessionId of ids) {
        await service.createSession({
          ...sessionKey({sessionId}),
          state: {key: `value-${sessionId}`},
        });
      }

      const response = await service.listSessions({
        appName: 'myApp',
        userId: 'u1',
      });
      expect(response.sessions).toHaveLength(ids.length);
      expect(new Set(response.sessions.map((s) => s.id))).toEqual(new Set(ids));
      for (const session of response.sessions) {
        expect(session.state).toEqual({key: `value-${session.id}`});
      }
    });

    it('lists sessions for one user and across all users', async () => {
      const service = createTempDbService();
      const fixtures: Array<[string, string, string]> = [
        ['u1', 's-1a', 'v-1a'],
        ['u1', 's-1b', 'v-1b'],
        ['u2', 's-2a', 'v-2a'],
      ];
      for (const [userId, sessionId, key] of fixtures) {
        await service.createSession({
          ...sessionKey({userId, sessionId}),
          state: {key},
        });
      }

      const listStates = async (userId?: string) =>
        new Map(
          (await service.listSessions({appName: 'myApp', userId})).sessions.map(
            (s) => [s.id, s.state],
          ),
        );

      expect(await listStates('u1')).toEqual(
        new Map([
          ['s-1a', {key: 'v-1a'}],
          ['s-1b', {key: 'v-1b'}],
        ]),
      );
      expect(await listStates('u2')).toEqual(
        new Map([['s-2a', {key: 'v-2a'}]]),
      );
      expect(await listStates()).toEqual(
        new Map([
          ['s-1a', {key: 'v-1a'}],
          ['s-1b', {key: 'v-1b'}],
          ['s-2a', {key: 'v-2a'}],
        ]),
      );
      const listIds = async (req: ListSessionsRequest) =>
        (await service.listSessions(req)).sessions.map((s) => s.id);
      const u1 = {appName: 'myApp', userId: 'u1'};
      expect(await listIds({...u1, order: 'asc', limit: 1, offset: 1})).toEqual(
        ['s-1b'],
      );
      expect(await listIds({...u1, order: 'asc', offset: 1})).toEqual(['s-1b']);
      expect(await listIds({...u1, limit: 0})).toEqual([]);
    });

    it('shares app state across all users of an application', async () => {
      const service = createTempDbService();
      const s1 = await service.createSession({
        ...sessionKey(),
        state: {'app:k1': 'v1'},
      });
      await appendDelta({service, session: s1, stateDelta: {'app:k2': 'v2'}});

      const s2 = await service.createSession(
        sessionKey({userId: 'u2', sessionId: 's2'}),
      );
      expect(s2.state).toEqual({'app:k1': 'v1', 'app:k2': 'v2'});
      expect((await service.getSession(sessionKey()))?.state).toEqual({
        'app:k1': 'v1',
        'app:k2': 'v2',
      });
    });

    it('isolates user state per user across sessions', async () => {
      const service = createTempDbService();
      const s1 = await service.createSession({
        ...sessionKey(),
        state: {'user:k1': 'v1'},
      });
      await appendDelta({service, session: s1, stateDelta: {'user:k2': 'v2'}});

      expect(
        (await service.createSession(sessionKey({sessionId: 's1b'}))).state,
      ).toEqual({'user:k1': 'v1', 'user:k2': 'v2'});
      expect(
        (
          await service.createSession(
            sessionKey({userId: 'u2', sessionId: 's2'}),
          )
        ).state,
      ).toEqual({});
    });

    it('isolates session state to a single session', async () => {
      const service = createTempDbService();
      const s1 = await service.createSession({
        ...sessionKey(),
        state: {sk1: 'v1'},
      });
      await appendDelta({service, session: s1, stateDelta: {sk2: 'v2'}});

      expect((await service.getSession(sessionKey()))?.state).toEqual({
        sk1: 'v1',
        sk2: 'v2',
      });
      expect(
        (await service.createSession(sessionKey({sessionId: 's1b'}))).state,
      ).toEqual({});
    });

    it('omits temp state from persisted state and stored event deltas while keeping it in memory during the invocation', async () => {
      const service = createTempDbService();
      const session = await service.createSession({
        ...sessionKey(),
        state: {[`${State.TEMP_PREFIX}init`]: 'ephemeral'},
      });
      expect(session.state[`${State.TEMP_PREFIX}init`]).toBeUndefined();

      const event = createEvent({
        invocationId: 'inv-1',
        author: 'user',
        actions: createEventActions({stateDelta: {'temp:k1': 'v1', sk: 'v2'}}),
      });
      await service.appendEvent({session, event});

      expect(session.state).toEqual({'temp:k1': 'v1', sk: 'v2'});
      expect(event.actions.stateDelta).toEqual({sk: 'v2'});

      const reloaded = await service.getSession(sessionKey());
      expect(reloaded?.state).toEqual({sk: 'v2'});
      expect(reloaded?.events[0]?.actions.stateDelta).toEqual({sk: 'v2'});
    });

    it('isolates sessions sharing the same sessionId across different users', async () => {
      const service = createTempDbService();
      const s1 = await service.createSession(sessionKey());
      await service.appendEvent({
        session: s1,
        event: createEvent({invocationId: 'inv-1', author: 'user'}),
      });
      await service.createSession(sessionKey({userId: 'u2'}));

      const s2 = await service.getSession(sessionKey({userId: 'u2'}));
      expect(s2?.userId).toBe('u2');
      expect(s2?.events).toHaveLength(0);
    });

    it('throws AlreadyExistsError when creating a session with an existing id', async () => {
      const service = createTempDbService();
      await service.createSession(sessionKey());

      await expect(
        service.createSession({
          ...sessionKey(),
          state: {'app:shouldNotPersist': 'bad'},
        }),
      ).rejects.toThrow(AlreadyExistsError);
      expect(
        Object.hasOwn(
          (await service.getSession(sessionKey()))?.state ?? {},
          'app:shouldNotPersist',
        ),
      ).toBe(false);
    });

    it('persists inlineData and groundingMetadata sdkBlob payloads', async () => {
      const service = createTempDbService();
      const session = await service.createSession(sessionKey());
      const event = createEvent({
        invocationId: 'inv-bytes',
        author: 'user',
        content: {
          role: 'user',
          parts: [
            {
              inlineData: {
                data: Buffer.from('test-image-data').toString('base64'),
                mimeType: 'image/png',
              },
            },
          ],
        },
        groundingMetadata: {
          searchEntryPoint: {
            sdkBlob: Buffer.from('test-sdk-blob').toString('base64'),
          },
        },
      });
      await service.appendEvent({session, event});

      const reloaded = await service.getSession(sessionKey());
      expect(reloaded?.events).toHaveLength(1);
      expect(reloaded?.events[0]?.content).toEqual(event.content);
      expect(reloaded?.events[0]?.groundingMetadata).toEqual(
        event.groundingMetadata,
      );
    });

    it('persists server-side tool payloads and partMetadata with their original keys', async () => {
      const service = createTempDbService();
      const session = await service.createSession(sessionKey());
      const parts: Part[] = [
        {
          toolCall: {
            id: 'st-1',
            toolType: ToolType.GOOGLE_SEARCH_WEB,
            args: {search_queries: ['adk'], maxResults: 3},
          },
        },
        {
          toolResponse: {
            id: 'st-1',
            toolType: ToolType.GOOGLE_SEARCH_WEB,
            response: {search_suggestions: '<div></div>', nextPage: 2},
          },
        },
        {
          text: 'answer',
          partMetadata: {source_file: 'a.pdf', pageNumber: 4},
        },
      ];
      await service.appendEvent({
        session,
        event: createEvent({author: 'agent', content: {role: 'model', parts}}),
      });

      const reloaded = await service.getSession(sessionKey());
      expect(reloaded?.events[0]?.content?.parts).toEqual(parts);
    });

    it('persists complete event fields including inputTranscription and outputTranscription', async () => {
      const service = createTempDbService();
      const session = await service.createSession(sessionKey());
      const event = createEvent({
        invocationId: 'inv-complete',
        author: 'user',
        content: {role: 'user', parts: [{text: 'hello'}]},
        turnComplete: true,
        partial: false,
        actions: createEventActions({
          artifactDelta: {file: 0},
          transferToAgent: 'targetAgent',
          escalate: true,
        }),
        longRunningToolIds: ['tool-1'],
        errorCode: 'ERROR_CODE',
        errorMessage: 'error message',
        interrupted: true,
        groundingMetadata: {webSearchQueries: ['query-1']},
        usageMetadata: {
          promptTokenCount: 1,
          candidatesTokenCount: 1,
          totalTokenCount: 2,
        },
        citationMetadata: {citations: []},
        customMetadata: {customKey: 'customValue'},
        inputTranscription: {text: 'input transcription', finished: true},
        outputTranscription: {text: 'output transcription', finished: true},
      });
      await service.appendEvent({session, event});

      const reloaded = await service.getSession(sessionKey());
      expect(reloaded?.events).toHaveLength(1);
      expect(reloaded?.events[0]).toEqual(
        Object.fromEntries(
          Object.entries(event).filter(([, value]) => value !== undefined),
        ),
      );
    });

    it('filters events in getSession with numRecentEvents, afterTimestamp, combined filters, and zero bounds', async () => {
      const service = createTempDbService();
      const created = await service.createSession(sessionKey());
      for (let i = 1; i <= 5; i++) {
        await service.appendEvent({
          session: created,
          event: createEvent({author: 'user', timestamp: i * 1000}),
        });
      }

      const loadTimestamps = async (config?: {
        numRecentEvents?: number;
        afterTimestamp?: number;
      }) =>
        (await service.getSession({...sessionKey(), config}))?.events.map(
          (e) => e.timestamp,
        );

      expect(await loadTimestamps()).toEqual([1000, 2000, 3000, 4000, 5000]);
      expect(await loadTimestamps({numRecentEvents: 3})).toEqual([
        3000, 4000, 5000,
      ]);
      expect(await loadTimestamps({afterTimestamp: 4000})).toEqual([
        4000, 5000,
      ]);
      expect(await loadTimestamps({afterTimestamp: 50000})).toEqual([]);
      expect(
        await loadTimestamps({afterTimestamp: 4000, numRecentEvents: 3}),
      ).toEqual([4000, 5000]);
      expect(await loadTimestamps({numRecentEvents: 0})).toEqual([]);
      expect(await loadTimestamps({afterTimestamp: 0})).toEqual([
        1000, 2000, 3000, 4000, 5000,
      ]);
    });

    it('skips partial events without mutating in-memory or persisted session', async () => {
      const service = createTempDbService();
      const session = await service.createSession(sessionKey());
      await service.appendEvent({
        session,
        event: createEvent({author: 'user', partial: true}),
      });

      expect(session.events).toHaveLength(0);
      expect((await service.getSession(sessionKey()))?.events).toHaveLength(0);
    });

    it('updates in-memory and persisted lastUpdateTime to event timestamp on appendEvent', async () => {
      const service = createTempDbService();
      const session = await service.createSession(sessionKey());
      const firstTimestamp = session.lastUpdateTime + 10_000;
      await service.appendEvent({
        session,
        event: createEvent({author: 'user', timestamp: firstTimestamp}),
      });
      expect(session.lastUpdateTime).toBe(firstTimestamp);
      expect((await service.getSession(sessionKey()))?.lastUpdateTime).toBe(
        firstTimestamp,
      );

      const secondTimestamp = firstTimestamp + 10_000;
      await appendDelta({
        service,
        session,
        stateDelta: {step: 'two'},
        timestamp: secondTimestamp,
      });
      expect(session.lastUpdateTime).toBe(secondTimestamp);
      const reloaded = await service.getSession(sessionKey());
      expect(reloaded?.lastUpdateTime).toBe(secondTimestamp);
      expect(reloaded?.state['step']).toBe('two');
    });
  });

  describe.skipIf(!sqliteModule)(
    'SQLite lifecycle, URIs, shallow merge, transactions, and storage specifics',
    () => {
      it.each([
        ['empty string', ''],
        ['colon memory', ':memory:'],
        ['two-slash memory URI', 'sqlite://:memory:'],
        ['three-slash memory URI', 'sqlite:///:memory:'],
        ['three-slash empty path URI', 'sqlite:///'],
        [
          'sqlite mode=memory URI',
          'sqlite://adk-named-sqlite-mem?mode=memory&cache=shared',
        ],
        ['file :memory: URI', 'file::memory:'],
        ['file :memory: shared URI', 'file::memory:?cache=shared'],
        ['file empty mode=memory URI', 'file:?mode=memory'],
        [
          'file named mode=memory URI',
          'file:adk-named-file-mem?mode=memory&cache=shared',
        ],
      ])(
        'retains in-memory state for %s until close() and resets afterwards',
        async (_label, dbPath) => {
          const service = trackService(new SqliteSessionService(dbPath));
          await service.createSession({...sessionKey(), state: {count: 1}});
          expect((await service.getSession(sessionKey()))?.state).toEqual({
            count: 1,
          });
          await service.close();
          expect(await service.getSession(sessionKey())).toBeUndefined();
        },
      );

      it('uses the last mode query parameter when classifying memory vs file URIs', async () => {
        const memPath = path.join(tempDir, 'last-mode-memory.db');
        const memService = trackService(
          new SqliteSessionService(toFileUri(memPath, 'mode=rwc&mode=memory')),
        );
        await memService.createSession({...sessionKey(), state: {v: 1}});
        expect((await memService.getSession(sessionKey()))?.state).toEqual({
          v: 1,
        });
        await expect(fs.access(memPath)).rejects.toThrow();

        const filePath = path.join(tempDir, 'last-mode-file.db');
        const otherPath = path.join(tempDir, 'last-mode-other.db');
        const fileService = trackService(
          new SqliteSessionService(toFileUri(filePath, 'mode=memory&mode=rwc')),
        );
        await fileService.createSession({...sessionKey(), state: {v: 2}});
        await trackService(new SqliteSessionService(otherPath)).createSession({
          ...sessionKey(),
          state: {v: 99},
        });
        await fs.rename(otherPath, filePath);
        expect((await fileService.getSession(sessionKey()))?.state).toEqual({
          v: 99,
        });
      });

      it('persists sessions across instances for file paths and sqlite:// URI forms', async () => {
        const readState = async (uri: string, sessionId: string) =>
          (
            await trackService(new SqliteSessionService(uri)).getSession(
              sessionKey({sessionId}),
            )
          )?.state;

        const plainPath = path.join(tempDir, 'plain.db');
        await trackService(new SqliteSessionService(plainPath)).createSession({
          ...sessionKey({sessionId: 's-plain'}),
          state: {source: 'plain'},
        });
        expect(await readState(`sqlite://${plainPath}`, 's-plain')).toEqual({
          source: 'plain',
        });
        expect(await readState(`sqlite:///${plainPath}`, 's-plain')).toEqual({
          source: 'plain',
        });

        const encodedPath = path.join(tempDir, 'spaced#file.db');
        await trackService(
          new SqliteSessionService(
            `sqlite://${encodedPath.replace(/ /g, '%20').replace(/#/g, '%23')}`,
          ),
        ).createSession({
          ...sessionKey({sessionId: 's-encoded'}),
          state: {source: 'encoded'},
        });
        expect(await readState(encodedPath, 's-encoded')).toEqual({
          source: 'encoded',
        });

        const isCrossDrive = path.isAbsolute(
          path.relative(process.cwd(), tempDir),
        );
        let relTempDir: string | undefined;
        if (isCrossDrive) {
          const cacheRoot = path.join(process.cwd(), 'node_modules', '.cache');
          await fs.mkdir(cacheRoot, {recursive: true});
          relTempDir = await fs.mkdtemp(
            path.join(cacheRoot, 'adk-sqlite-rel-'),
          );
        }
        const relativeToCwd = path
          .relative(
            process.cwd(),
            path.join(relTempDir ?? tempDir, 'relative.db'),
          )
          .replace(/\\/g, '/');
        try {
          await trackService(
            new SqliteSessionService(`sqlite://${relativeToCwd}`),
          ).createSession({
            ...sessionKey({sessionId: 's-rel'}),
            state: {source: 'relative'},
          });
          expect(
            await readState(`sqlite:///./${relativeToCwd}`, 's-rel'),
          ).toEqual({source: 'relative'});
        } finally {
          if (relTempDir) {
            await fs.rm(relTempDir, {recursive: true, force: true});
          }
        }
      });

      it('shallow-merges app, user, and session state preserving null, nested replacements, floats, falsy values, and constructor/prototype keys', async () => {
        const service = createTempDbService();
        const session = await service.createSession({
          ...sessionKey(),
          state: {
            'app:keep': 'appInit',
            'app:nested': {a: 1, b: 2},
            'app:nullable': 'present',
            'user:keep': 'userInit',
            'user:nested': {x: 1, y: 2},
            keep: 'sessionInit',
            nested: {oldKey: 'oldVal', dropKey: 'gone'},
            nullable: 'willBecomeNull',
            constructor: 'ctorInit',
            prototype: 'protoInit',
          },
        });

        const delta = {
          'app:nested': {c: 3},
          'app:nullable': null,
          'user:nested': {z: 9},
          'user:floatVal': 0.1 + 0.2,
          nested: {newKey: 'newVal'},
          nullable: null,
          zero: 0,
          empty: '',
          boolTrue: true,
          boolFalse: false,
          arr: [1, 'two', null, false],
          floatVal: 0.1 + 0.2,
          constructor: 'ctorUpdated',
          prototype: {replaced: true},
        };
        await appendDelta({service, session, stateDelta: delta});

        expect((await service.getSession(sessionKey()))?.state).toEqual({
          'app:keep': 'appInit',
          'user:keep': 'userInit',
          keep: 'sessionInit',
          ...delta,
        });
      });

      it('removes keys set to undefined across reload while keeping explicit null values', async () => {
        const service = createTempDbService();
        const s1 = await service.createSession({
          ...sessionKey(),
          state: {
            'app:secret': 'a1',
            'app:keep': 'a2',
            'user:secret': 'u1',
            'user:keep': 'u2',
            secret: 's1',
            nullable: 'x',
            keep: 's2',
          },
        });

        await appendDelta({
          service,
          session: s1,
          stateDelta: {
            'app:secret': undefined,
            'user:secret': undefined,
            secret: undefined,
            nullable: null,
          },
        });

        const reloaded = await service.getSession(sessionKey());
        expect(reloaded?.state).toEqual({
          'app:keep': 'a2',
          'user:keep': 'u2',
          nullable: null,
          keep: 's2',
        });
        expect(Object.hasOwn(reloaded?.state ?? {}, 'secret')).toBe(false);
        expect(Object.hasOwn(reloaded?.state ?? {}, 'nullable')).toBe(true);

        const s2 = await service.createSession({
          ...sessionKey({sessionId: 's2'}),
          state: {'app:keep': undefined, 'user:keep': undefined},
        });
        expect(s2.state).toEqual({});
        expect(
          (await service.getSession(sessionKey({sessionId: 's2'})))?.state,
        ).toEqual({});
      });

      it('throws StaleSessionError without mutating state and keeps :memory: reusable after rollback', async () => {
        const service = trackService(new SqliteSessionService(':memory:'));
        const fresh = await service.createSession({
          ...sessionKey(),
          state: {count: 0},
        });
        const stale = await service.getSession(sessionKey());
        if (!stale) {
          throw new Error('Expected stale handle to load.');
        }

        await appendDelta({
          service,
          session: fresh,
          stateDelta: {count: 1},
          id: 'evt-1',
          timestamp: fresh.lastUpdateTime + 1000,
        });

        const initialUpdateTime = stale.lastUpdateTime;
        const staleEvent = createEvent({
          id: 'evt-stale',
          invocationId: 'inv-2',
          author: 'user',
          timestamp: initialUpdateTime + 2000,
          actions: createEventActions({
            stateDelta: {count: 2, [`${State.TEMP_PREFIX}scratch`]: 'temp'},
          }),
        });

        await expect(
          service.appendEvent({session: stale, event: staleEvent}),
        ).rejects.toThrow(StaleSessionError);
        expect(stale.events).toHaveLength(0);
        expect(stale.lastUpdateTime).toBe(initialUpdateTime);
        expect(stale.state).toEqual({count: 0});
        expect(staleEvent.actions.stateDelta).toEqual({
          count: 2,
          [`${State.TEMP_PREFIX}scratch`]: 'temp',
        });

        await appendDelta({
          service,
          session: fresh,
          stateDelta: {count: 2},
          id: 'evt-2',
          timestamp: fresh.lastUpdateTime + 1000,
        });
        const reloaded = await service.getSession(sessionKey());
        expect(reloaded?.state['count']).toBe(2);
        expect(reloaded?.events.map((e) => e.id)).toEqual(['evt-1', 'evt-2']);
      });

      it('throws SessionNotFoundError when appending to a missing session without mutating session or event', async () => {
        const service = createTempDbService();
        const missing = await service.createSession(sessionKey());
        await service.deleteSession(sessionKey());

        const originalLastUpdate = missing.lastUpdateTime;
        const event = createEvent({
          invocationId: 'inv-missing',
          author: 'user',
          actions: createEventActions({
            stateDelta: {kept: 'no', [`${State.TEMP_PREFIX}scratch`]: 'temp'},
          }),
        });

        await expect(
          service.appendEvent({session: missing, event}),
        ).rejects.toThrow(SessionNotFoundError);
        expect(missing.events).toHaveLength(0);
        expect(missing.lastUpdateTime).toBe(originalLastUpdate);
        expect(missing.state).toEqual({});
        expect(event.actions.stateDelta).toEqual({
          kept: 'no',
          [`${State.TEMP_PREFIX}scratch`]: 'temp',
        });
      });

      it('updates an existing event in place when re-appended with the same id', async () => {
        const service = createTempDbService();
        const session = await service.createSession(sessionKey());
        const events = [
          createEvent({
            id: 'evt-1',
            invocationId: 'inv-1',
            content: {role: 'user', parts: [{text: 'initial'}]},
            timestamp: 1000,
          }),
          createEvent({
            id: 'evt-1',
            invocationId: 'inv-1',
            content: {role: 'user', parts: [{text: 'updated'}]},
            customMetadata: {retryCount: 1, nullableValue: null},
            timestamp: 2000,
          }),
          createEvent({
            id: 'evt-2',
            invocationId: 'inv-2',
            content: {role: 'model', parts: [{text: 'done'}]},
            timestamp: 3000,
          }),
        ];
        for (const event of events) {
          await service.appendEvent({session, event});
        }

        const loaded = await service.getSession(sessionKey());
        expect(loaded?.events.map((e) => e.id)).toEqual(['evt-1', 'evt-2']);
        expect(loaded?.events[0]?.content?.parts?.[0]).toEqual({
          text: 'updated',
        });
        expect(loaded?.events[0]?.customMetadata).toEqual({
          retryCount: 1,
          nullableValue: null,
        });
        expect('author' in (loaded?.events[0] ?? {})).toBe(false);
        expect('branch' in (loaded?.events[0] ?? {})).toBe(false);
      });

      it('reloads events sharing the same timestamp in append order', async () => {
        const service = createTempDbService();
        const session = await service.createSession(sessionKey());
        const eventIds = ['event-1', 'event-2', 'event-3', 'event-4'];
        for (const id of eventIds) {
          await service.appendEvent({
            session,
            event: createEvent({
              id,
              invocationId: 'inv-tie',
              author: 'user',
              timestamp: 1_700_000_000_000,
            }),
          });
        }

        expect(
          (await service.getSession(sessionKey()))?.events.map((e) => e.id),
        ).toEqual(eventIds);
        expect(
          (
            await service.getSession({
              ...sessionKey(),
              config: {numRecentEvents: 2},
            })
          )?.events.map((e) => e.id),
        ).toEqual(['event-3', 'event-4']);
      });

      it('cascades deleteSession to stored events', async () => {
        const dbPath = path.join(tempDir, 'cascade.db');
        const service = trackService(new SqliteSessionService(dbPath));
        const session = await service.createSession(sessionKey());
        await service.appendEvent({
          session,
          event: createEvent({invocationId: 'inv-1', author: 'user'}),
        });

        const countEvents = () =>
          withRawDb(
            dbPath,
            (db) => db.prepare('SELECT COUNT(*) AS c FROM events').get()?.['c'],
          );

        expect(countEvents()).toBe(1);
        await service.deleteSession(sessionKey());
        expect(countEvents()).toBe(0);
      });

      it('trims whitespace on sessionId and preserves pre-existing padded rows', async () => {
        const dbPath = path.join(tempDir, 'padded.db');
        const service = trackService(new SqliteSessionService(dbPath));

        const trimmedKey = sessionKey({sessionId: '  trimmed-id  '});
        expect((await service.createSession(trimmedKey)).id).toBe('trimmed-id');
        expect((await service.getSession(trimmedKey))?.id).toBe('trimmed-id');
        expect(
          (
            await service.createSession(sessionKey({sessionId: '   '}))
          ).id.trim().length,
        ).toBeGreaterThan(0);

        withRawDb(dbPath, (db) => {
          const now = Date.now();
          db.prepare(
            'INSERT INTO sessions (app_name, user_id, id, state, create_time, update_time) VALUES (?, ?, ?, ?, ?, ?)',
          ).run('myApp', 'u1', '  padded-id  ', '{"legacy":true}', now, now);
        });

        const paddedKey = sessionKey({sessionId: '  padded-id  '});
        const loadedPadded = await service.getSession(paddedKey);
        expect(loadedPadded?.id).toBe('  padded-id  ');
        expect(loadedPadded?.state).toEqual({legacy: true});
        await expect(service.createSession(paddedKey)).rejects.toThrow(
          AlreadyExistsError,
        );
        await service.deleteSession(paddedKey);
        expect(await service.getSession(paddedKey)).toBeUndefined();
      });
    },
  );
});
