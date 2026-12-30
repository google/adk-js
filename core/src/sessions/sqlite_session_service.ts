/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {AlreadyExistsError} from '../errors/already_exists_error.js';
import {SessionNotFoundError} from '../errors/session_not_found_error.js';
import {
  type Event,
  transformToCamelCaseEvent,
  transformToSnakeCaseEvent,
} from '../events/event.js';
import {createEventActions} from '../events/event_actions.js';
import {newId} from '../utils/id_provider.js';
import {isJsonObject} from '../utils/json_utils.js';
import {
  type AppendEventRequest,
  BaseSessionService,
  type CreateSessionRequest,
  type DeleteSessionRequest,
  type GetSessionRequest,
  type ListSessionsRequest,
  type ListSessionsResponse,
  mergeStates,
  upsertSessionEvent,
} from './base_session_service.js';
import {withoutInternalState} from './internal_state.js';
import {
  applyPostCommitStateUpdates,
  computePagination,
  createEmptyStateMap,
  extractTempDelta,
  filterScopedDeltas,
  isPropertyWritable,
  prepareEventForStorage,
  type SessionPaginationMeta,
  withSessionAppendLock,
} from './persistent_session_utils.js';
import {createSession, type Session} from './session.js';
import {extractStateDelta} from './session_util.js';
import {StaleSessionError} from './stale_session_error.js';
import {getStateWriteClock} from './state_write_order.js';

const PRAGMA_FOREIGN_KEYS = 'PRAGMA foreign_keys = ON';

const APP_STATES_TABLE_SCHEMA = `
CREATE TABLE IF NOT EXISTS app_states (
    app_name TEXT PRIMARY KEY,
    state TEXT NOT NULL,
    update_time REAL NOT NULL
);
`;

const USER_STATES_TABLE_SCHEMA = `
CREATE TABLE IF NOT EXISTS user_states (
    app_name TEXT NOT NULL,
    user_id TEXT NOT NULL,
    state TEXT NOT NULL,
    update_time REAL NOT NULL,
    PRIMARY KEY (app_name, user_id)
);
`;

const SESSIONS_TABLE_SCHEMA = `
CREATE TABLE IF NOT EXISTS sessions (
    app_name TEXT NOT NULL,
    user_id TEXT NOT NULL,
    id TEXT NOT NULL,
    state TEXT NOT NULL,
    create_time REAL NOT NULL,
    update_time REAL NOT NULL,
    PRIMARY KEY (app_name, user_id, id)
);
`;

const EVENTS_TABLE_SCHEMA = `
CREATE TABLE IF NOT EXISTS events (
    id TEXT NOT NULL,
    app_name TEXT NOT NULL,
    user_id TEXT NOT NULL,
    session_id TEXT NOT NULL,
    invocation_id TEXT NOT NULL,
    timestamp REAL NOT NULL,
    event_data TEXT NOT NULL,
    PRIMARY KEY (app_name, user_id, session_id, id),
    FOREIGN KEY (app_name, user_id, session_id) REFERENCES sessions(app_name, user_id, id) ON DELETE CASCADE
);
`;

const CREATE_SCHEMA_SQL = [
  APP_STATES_TABLE_SCHEMA,
  USER_STATES_TABLE_SCHEMA,
  SESSIONS_TABLE_SCHEMA,
  EVENTS_TABLE_SCHEMA,
].join('\n');

const PRAGMA_BUSY_TIMEOUT = 'PRAGMA busy_timeout = 30000';
const FILE_URI_PREFIX = 'file:';
const SQLITE_URI_PREFIX = 'sqlite://';
const WINDOWS_DRIVE_PREFIX_RE = /^\/+([A-Za-z]:[/\\])/;
const WINDOWS_DRIVE_PATH_RE = /^[A-Za-z]:[/\\]/;

type NodeSqliteModule = typeof import('node:sqlite');
type NodeDatabaseSync = InstanceType<NodeSqliteModule['DatabaseSync']>;

let nodeSqliteLoad: Promise<NodeSqliteModule> | undefined;

function loadNodeSqlite(): Promise<NodeSqliteModule> {
  nodeSqliteLoad ??= import('node:sqlite').catch((err: unknown) => {
    nodeSqliteLoad = undefined;
    throw new Error(
      'SqliteSessionService requires Node.js with built-in node:sqlite support (Node.js 22.5+, unflagged in 22.13+).',
      {cause: err},
    );
  });
  return nodeSqliteLoad;
}

interface ParsedDbPath {
  filePath: string;
  connectPath: string;
  isMemory: boolean;
}

function safeDecodeUriComponent(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

function toSqliteFileUri(filePath: string, query: string): string {
  const slashPath = filePath.replace(/\\/g, '/');
  const uriPath = WINDOWS_DRIVE_PATH_RE.test(slashPath)
    ? `/${slashPath}`
    : slashPath;
  const encodedPath = uriPath
    .replace(/%/g, '%25')
    .replace(/#/g, '%23')
    .replace(/\?/g, '%3F');
  return `file:${encodedPath}?${query}`;
}

function isMemoryModeQuery(query: string): boolean {
  if (!query) {
    return false;
  }
  const hashIndex = query.indexOf('#');
  const cleanQuery = hashIndex === -1 ? query : query.slice(0, hashIndex);
  return new URLSearchParams(cleanQuery).getAll('mode').at(-1) === 'memory';
}

function parseDbPath(dbPath: string): ParsedDbPath {
  if (dbPath === '' || dbPath === ':memory:') {
    return {filePath: dbPath, connectPath: ':memory:', isMemory: true};
  }
  if (dbPath.startsWith(FILE_URI_PREFIX)) {
    const remainder = dbPath.slice(FILE_URI_PREFIX.length);
    const hashIndex = remainder.indexOf('#');
    const withoutFragment =
      hashIndex === -1 ? remainder : remainder.slice(0, hashIndex);
    const queryIndex = withoutFragment.indexOf('?');
    const rawPath =
      queryIndex === -1
        ? withoutFragment
        : withoutFragment.slice(0, queryIndex);
    const query =
      queryIndex === -1 ? '' : withoutFragment.slice(queryIndex + 1);
    const decodedPath = safeDecodeUriComponent(rawPath);
    const isMemory =
      decodedPath === '' ||
      decodedPath === ':memory:' ||
      isMemoryModeQuery(query);
    return {filePath: dbPath, connectPath: dbPath, isMemory};
  }
  if (!dbPath.startsWith(SQLITE_URI_PREFIX)) {
    return {filePath: dbPath, connectPath: dbPath, isMemory: false};
  }

  const remainder = dbPath.slice(SQLITE_URI_PREFIX.length);
  const queryIndex = remainder.indexOf('?');
  const rawPath =
    queryIndex === -1 ? remainder : remainder.slice(0, queryIndex);
  const query = queryIndex === -1 ? '' : remainder.slice(queryIndex + 1);
  const decodedPath = safeDecodeUriComponent(rawPath);

  if (
    decodedPath === '' ||
    decodedPath === '/' ||
    decodedPath === ':memory:' ||
    decodedPath === '/:memory:'
  ) {
    return {
      filePath: decodedPath === '' || decodedPath === '/' ? '' : ':memory:',
      connectPath: query ? `file::memory:?${query}` : ':memory:',
      isMemory: true,
    };
  }

  let filePath: string;
  if (decodedPath.startsWith('/./') || decodedPath.startsWith('/../')) {
    filePath = decodedPath.slice(1);
  } else if (WINDOWS_DRIVE_PREFIX_RE.test(decodedPath)) {
    filePath = decodedPath.replace(WINDOWS_DRIVE_PREFIX_RE, '$1');
  } else if (decodedPath.startsWith('//')) {
    filePath = decodedPath.slice(1);
  } else {
    filePath = decodedPath;
  }

  const connectPath = query ? toSqliteFileUri(filePath, query) : filePath;
  return {filePath, connectPath, isMemory: isMemoryModeQuery(query)};
}

/**
 * Builds a shallow-merge SQL expression with object-overwrite semantics rather
 * than SQLite's `json_patch()` (which deletes `null` keys and deep-merges
 * nested objects). Keys listed in `removedKeysExpr` (whose delta value was
 * `undefined`) are removed from the persisted object.
 */
function buildMergeStateSql(
  deltaExpr: string,
  stateExpr: string,
  removedKeysExpr: string,
): string {
  return `
    SELECT json_group_object(
             key,
             CASE
               WHEN type IN ('object','array') THEN json(value)
               WHEN type IN ('true','false') THEN json(type)
               WHEN type = 'real' THEN json(
                 CASE
                   WHEN CAST(printf('%!.15g', value) AS REAL) = value
                     THEN printf('%!.15g', value)
                   ELSE printf('%!.17g', value)
                 END)
               WHEN type = 'integer' AND typeof(value) = 'real'
                 AND raw_json IS NOT NULL THEN json(raw_json)
               ELSE value
             END)
    FROM (
      SELECT key, value, type,
             CASE WHEN type = 'integer' AND typeof(value) = 'real'
               THEN ${deltaExpr} -> fullkey END AS raw_json
        FROM json_each(${deltaExpr})
      UNION ALL
      SELECT key, value, type,
             CASE WHEN type = 'integer' AND typeof(value) = 'real'
               THEN ${stateExpr} -> fullkey END
        FROM json_each(${stateExpr})
       WHERE key NOT IN (SELECT key FROM json_each(${deltaExpr}))
         AND key NOT IN (SELECT value FROM json_each(${removedKeysExpr}))
    )
  `;
}

const UPSERT_APP_STATE_SQL = `
  INSERT INTO app_states (app_name, state, update_time) VALUES (:appName, :delta, :timestamp)
  ON CONFLICT(app_name) DO UPDATE SET
    state = (${buildMergeStateSql('excluded.state', 'state', ':removedKeys')}),
    update_time = excluded.update_time
`;

const UPSERT_USER_STATE_SQL = `
  INSERT INTO user_states (app_name, user_id, state, update_time)
  VALUES (:appName, :userId, :delta, :timestamp)
  ON CONFLICT(app_name, user_id) DO UPDATE SET
    state = (${buildMergeStateSql('excluded.state', 'state', ':removedKeys')}),
    update_time = excluded.update_time
`;

const UPDATE_SESSION_STATE_SQL = `
  UPDATE sessions
     SET state = (${buildMergeStateSql(':delta', 'state', ':removedKeys')}),
         update_time = :timestamp
   WHERE app_name = :appName AND user_id = :userId AND id = :sessionId
`;

const UPSERT_EVENT_SQL = `
  INSERT INTO events (id, app_name, user_id, session_id, invocation_id, timestamp, event_data)
  VALUES (?, ?, ?, ?, ?, ?, ?)
  ON CONFLICT(app_name, user_id, session_id, id) DO UPDATE SET
    invocation_id = excluded.invocation_id,
    timestamp = excluded.timestamp,
    event_data = excluded.event_data
`;

function parseJsonObject(
  raw: unknown,
  context: string,
): Record<string, unknown> {
  if (typeof raw !== 'string') {
    throw new Error(`Persisted ${context} must be a JSON string.`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err: unknown) {
    throw new Error(`Failed to parse persisted ${context}.`, {cause: err});
  }
  if (!isJsonObject(parsed)) {
    throw new Error(`Persisted ${context} must be a JSON object.`);
  }
  return parsed;
}

function decodeState(raw: unknown, context: string): Record<string, unknown> {
  const parsed = parseJsonObject(raw, context);
  const state = createEmptyStateMap();
  for (const [key, value] of Object.entries(parsed)) {
    if (key !== '__proto__') {
      state[key] = value;
    }
  }
  return state;
}

function decodeEvent(raw: unknown): Event {
  const event = transformToCamelCaseEvent(
    parseJsonObject(raw, 'event payload'),
  );
  return {
    ...event,
    actions: createEventActions(event.actions),
  };
}

function checkSchemaCompatibility(db: NodeDatabaseSync, dbPath: string): void {
  const eventsTable = db
    .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?")
    .get('events');
  if (!eventsTable) {
    return;
  }
  const columns = db.prepare('PRAGMA table_info(events)').all();
  const hasEventData = columns.some(
    (column) => column['name'] === 'event_data',
  );
  if (!hasEventData) {
    throw new Error(
      `Database '${dbPath}' uses an incompatible legacy events table schema missing the 'event_data' column.`,
    );
  }
}

function runInTransaction<T>(
  db: NodeDatabaseSync,
  mode: 'DEFERRED' | 'IMMEDIATE',
  fn: () => T,
): T {
  db.exec(mode === 'IMMEDIATE' ? 'BEGIN IMMEDIATE' : 'BEGIN');
  let committed = false;
  try {
    const result = fn();
    db.exec('COMMIT');
    committed = true;
    return result;
  } finally {
    if (!committed) {
      try {
        db.exec('ROLLBACK');
      } catch {
        // Ignore rollback failure when SQLite already rolled back the transaction.
      }
    }
  }
}

function resolveSessionId(
  db: NodeDatabaseSync,
  appName: string,
  userId: string,
  sessionId: string,
): string {
  const trimmed = sessionId.trim();
  if (!sessionId || sessionId === trimmed) {
    return sessionId;
  }
  const existing = db
    .prepare(
      'SELECT 1 FROM sessions WHERE app_name = ? AND user_id = ? AND id = ?',
    )
    .get(appName, userId, sessionId);
  return existing ? sessionId : trimmed;
}

function getAppState(
  db: NodeDatabaseSync,
  appName: string,
): Record<string, unknown> {
  const row = db
    .prepare('SELECT state FROM app_states WHERE app_name = ?')
    .get(appName);
  return row ? decodeState(row['state'], 'app state') : createEmptyStateMap();
}

function getUserState(
  db: NodeDatabaseSync,
  appName: string,
  userId: string,
): Record<string, unknown> {
  const row = db
    .prepare('SELECT state FROM user_states WHERE app_name = ? AND user_id = ?')
    .get(appName, userId);
  return row ? decodeState(row['state'], 'user state') : createEmptyStateMap();
}

interface SerializedStateDelta {
  deltaJson: string;
  removedKeysJson: string;
}

function serializeStateDelta(
  delta: Record<string, unknown>,
): SerializedStateDelta | undefined {
  const entries = Object.entries(delta);
  if (entries.length === 0) {
    return undefined;
  }
  const removedKeys: string[] = [];
  for (const [key, value] of entries) {
    if (value === undefined) {
      removedKeys.push(key);
    }
  }
  return {
    deltaJson: JSON.stringify(delta),
    removedKeysJson: JSON.stringify(removedKeys),
  };
}

function upsertAppState(
  db: NodeDatabaseSync,
  appName: string,
  delta: SerializedStateDelta,
  timestamp: number,
): void {
  db.prepare(UPSERT_APP_STATE_SQL).run({
    appName,
    delta: delta.deltaJson,
    timestamp,
    removedKeys: delta.removedKeysJson,
  });
}

function upsertUserState(
  db: NodeDatabaseSync,
  appName: string,
  userId: string,
  delta: SerializedStateDelta,
  timestamp: number,
): void {
  db.prepare(UPSERT_USER_STATE_SQL).run({
    appName,
    userId,
    delta: delta.deltaJson,
    timestamp,
    removedKeys: delta.removedKeysJson,
  });
}

function updateSessionState(
  db: NodeDatabaseSync,
  appName: string,
  userId: string,
  sessionId: string,
  delta: SerializedStateDelta,
  timestamp: number,
): void {
  db.prepare(UPDATE_SESSION_STATE_SQL).run({
    delta: delta.deltaJson,
    removedKeys: delta.removedKeysJson,
    timestamp,
    appName,
    userId,
    sessionId,
  });
}

const SQLITE_SESSION_SERVICE_SIGNATURE_SYMBOL = Symbol.for(
  'google.adk.sqliteSessionService',
);

/**
 * Type guard for {@link SqliteSessionService}.
 */
export function isSqliteSessionService(
  obj: unknown,
): obj is SqliteSessionService {
  return (
    typeof obj === 'object' &&
    obj !== null &&
    SQLITE_SESSION_SERVICE_SIGNATURE_SYMBOL in obj &&
    obj[SQLITE_SESSION_SERVICE_SIGNATURE_SYMBOL] === true
  );
}

/**
 * A session service backed by Node.js's built-in `node:sqlite` module.
 *
 * Stores sessions, scoped state, and JSON-serialized events in SQLite without
 * external ORM dependencies. Because `node:sqlite` `DatabaseSync` executes
 * synchronously on the Node.js event loop, `PRAGMA busy_timeout = 30000`
 * blocks the event loop while waiting on cross-process write locks (up to 30
 * seconds), so this service is best suited for single-process or
 * low-contention workloads.
 */
export class SqliteSessionService extends BaseSessionService {
  readonly [SQLITE_SESSION_SERVICE_SIGNATURE_SYMBOL] = true;

  private readonly dbPath: string;
  private readonly connectPath: string;
  private readonly isMemory: boolean;
  private memoryDb?: NodeDatabaseSync;
  private schemaReady = false;

  /**
   * Creates a SQLite session service targeting the given file path, `:memory:`,
   * or `sqlite://` URI.
   */
  constructor(dbPath: string) {
    super();
    const parsed = parseDbPath(dbPath);
    this.dbPath = parsed.filePath;
    this.connectPath = parsed.connectPath;
    this.isMemory = parsed.isMemory;
  }

  private async withDb<T>(fn: (db: NodeDatabaseSync) => T): Promise<T> {
    const {DatabaseSync} = await loadNodeSqlite();

    if (this.isMemory) {
      if (!this.memoryDb) {
        const db = new DatabaseSync(this.connectPath);
        try {
          db.exec(PRAGMA_BUSY_TIMEOUT);
          db.exec(PRAGMA_FOREIGN_KEYS);
          checkSchemaCompatibility(db, this.dbPath);
          db.exec(CREATE_SCHEMA_SQL);
          this.memoryDb = db;
          this.schemaReady = true;
        } catch (err: unknown) {
          try {
            db.close();
          } catch {
            // Preserve the setup error when closing fails.
          }
          throw err;
        }
      }
      return fn(this.memoryDb);
    }

    const db = new DatabaseSync(this.connectPath);
    try {
      db.exec(PRAGMA_BUSY_TIMEOUT);
      db.exec(PRAGMA_FOREIGN_KEYS);
      if (!this.schemaReady) {
        checkSchemaCompatibility(db, this.dbPath);
        db.exec(CREATE_SCHEMA_SQL);
        this.schemaReady = true;
      }
      return fn(db);
    } finally {
      db.close();
    }
  }

  /**
   * Initializes the SQLite connection and ensures the database schema exists.
   */
  async init(): Promise<void> {
    if (this.schemaReady) {
      return;
    }
    await this.withDb(() => undefined);
  }

  /**
   * Closes any persistent in-memory SQLite connection and resets schema state.
   */
  async close(): Promise<void> {
    if (this.memoryDb) {
      this.memoryDb.close();
      this.memoryDb = undefined;
    }
    this.schemaReady = false;
  }

  /**
   * Creates a new session and persists any initial app, user, and session state.
   */
  async createSession({
    appName,
    userId,
    state,
    sessionId,
  }: CreateSessionRequest): Promise<Session> {
    const now = Date.now();
    const cleanedState = withoutInternalState(state);
    const {
      app: appStateDelta,
      user: userStateDelta,
      session: sessionState,
    } = extractStateDelta(cleanedState);

    const appDelta = serializeStateDelta(appStateDelta);
    const userDelta = serializeStateDelta(userStateDelta);
    const sessionStateJson = JSON.stringify(sessionState);

    return this.withDb((db) =>
      runInTransaction(db, 'IMMEDIATE', () => {
        let resolvedId = sessionId
          ? resolveSessionId(db, appName, userId, sessionId)
          : '';
        if (!resolvedId) {
          resolvedId = newId();
        }

        const existing = db
          .prepare(
            'SELECT 1 FROM sessions WHERE app_name = ? AND user_id = ? AND id = ?',
          )
          .get(appName, userId, resolvedId);
        if (existing) {
          throw new AlreadyExistsError(
            `Session with id ${resolvedId} already exists.`,
          );
        }

        if (appDelta) {
          upsertAppState(db, appName, appDelta, now);
        }
        if (userDelta) {
          upsertUserState(db, appName, userId, userDelta, now);
        }

        const storageAppState = getAppState(db, appName);
        const storageUserState = getUserState(db, appName, userId);

        db.prepare(
          'INSERT INTO sessions (app_name, user_id, id, state, create_time, update_time) VALUES (?, ?, ?, ?, ?, ?)',
        ).run(appName, userId, resolvedId, sessionStateJson, now, now);

        return createSession({
          id: resolvedId,
          appName,
          userId,
          state: mergeStates(storageAppState, storageUserState, sessionState),
          events: [],
          lastUpdateTime: now,
        });
      }),
    );
  }

  /**
   * Retrieves a session by composite key, optionally filtering returned events.
   */
  async getSession({
    appName,
    userId,
    sessionId,
    config,
  }: GetSessionRequest): Promise<Session | undefined> {
    return this.withDb((db) =>
      runInTransaction(db, 'DEFERRED', () => {
        const resolvedId = resolveSessionId(db, appName, userId, sessionId);
        const sessionRow = db
          .prepare(
            'SELECT state, update_time FROM sessions WHERE app_name = ? AND user_id = ? AND id = ?',
          )
          .get(appName, userId, resolvedId);
        if (!sessionRow) {
          return undefined;
        }

        const sessionState = decodeState(sessionRow['state'], 'session state');
        const lastUpdateTime = Number(sessionRow['update_time']);

        let events: Event[] = [];
        if (
          config?.numRecentEvents === undefined ||
          config.numRecentEvents > 0
        ) {
          const queryParts = [
            'SELECT event_data FROM events',
            'WHERE app_name = ? AND user_id = ? AND session_id = ?',
          ];
          const params: Array<string | number> = [appName, userId, resolvedId];

          if (config?.afterTimestamp !== undefined) {
            queryParts.push('AND timestamp >= ?');
            params.push(config.afterTimestamp);
          }

          // Break timestamp ties on rowid so equal-millisecond events reload in append order.
          queryParts.push('ORDER BY timestamp DESC, rowid DESC');

          if (config?.numRecentEvents !== undefined) {
            queryParts.push('LIMIT ?');
            params.push(config.numRecentEvents);
          }

          const eventRows = db.prepare(queryParts.join(' ')).all(...params);
          eventRows.reverse();
          events = eventRows.map((row) => decodeEvent(row['event_data']));
        }

        const appState = getAppState(db, appName);
        const userState = getUserState(db, appName, userId);

        return createSession({
          id: resolvedId,
          appName,
          userId,
          state: mergeStates(appState, userState, sessionState),
          events,
          lastUpdateTime,
        });
      }),
    );
  }

  /**
   * Lists sessions for an application, optionally filtered by user and paginated.
   */
  async listSessions({
    appName,
    userId,
    limit,
    offset,
    page,
    order,
  }: ListSessionsRequest): Promise<ListSessionsResponse> {
    return this.withDb((db) =>
      runInTransaction(db, 'DEFERRED', () => {
        const whereSql =
          userId !== undefined
            ? 'app_name = ? AND user_id = ?'
            : 'app_name = ?';
        const whereParams: string[] =
          userId !== undefined ? [appName, userId] : [appName];

        const orderSql =
          order === 'asc'
            ? 'ORDER BY update_time ASC, id ASC'
            : order === 'desc'
              ? 'ORDER BY update_time DESC, id ASC'
              : 'ORDER BY update_time ASC, user_id ASC, id ASC';

        const baseSelect = `SELECT id, user_id, state, update_time FROM sessions WHERE ${whereSql} ${orderSql}`;

        let sessionRows: Array<Record<string, unknown>>;
        let paginationMeta: SessionPaginationMeta;

        if (limit !== undefined || offset) {
          const countRow = db
            .prepare(`SELECT COUNT(*) AS count FROM sessions WHERE ${whereSql}`)
            .get(...whereParams);
          const totalItems = Number(countRow?.['count'] ?? 0);
          const pagination = computePagination({
            totalItems,
            limit,
            offset,
            page,
          });
          paginationMeta = pagination.meta;

          if (limit !== undefined) {
            sessionRows =
              limit <= 0
                ? []
                : db
                    .prepare(`${baseSelect} LIMIT ? OFFSET ?`)
                    .all(...whereParams, limit, pagination.offset);
          } else {
            sessionRows = db
              .prepare(`${baseSelect} LIMIT -1 OFFSET ?`)
              .all(...whereParams, pagination.offset);
          }
        } else {
          sessionRows = db.prepare(baseSelect).all(...whereParams);
          paginationMeta = computePagination({
            totalItems: sessionRows.length,
          }).meta;
        }

        const appState = getAppState(db, appName);
        const userStateMap = new Map<string, Record<string, unknown>>();
        if (userId !== undefined) {
          const userState = getUserState(db, appName, userId);
          if (Object.keys(userState).length > 0) {
            userStateMap.set(userId, userState);
          }
        } else {
          const userStateRows = db
            .prepare(
              'SELECT user_id, state FROM user_states WHERE app_name = ?',
            )
            .all(appName);
          for (const row of userStateRows) {
            const rowUserId = row['user_id'];
            if (typeof rowUserId === 'string') {
              userStateMap.set(
                rowUserId,
                decodeState(row['state'], 'user state'),
              );
            }
          }
        }

        const sessions = sessionRows.map((row) => {
          const rowUserId = String(row['user_id']);
          const sessionState = decodeState(row['state'], 'session state');
          const userState =
            userStateMap.get(rowUserId) ?? createEmptyStateMap();
          return createSession({
            id: String(row['id']),
            appName,
            userId: rowUserId,
            state: mergeStates(appState, userState, sessionState),
            events: [],
            lastUpdateTime: Number(row['update_time']),
          });
        });

        return {sessions, ...paginationMeta};
      }),
    );
  }

  /**
   * Deletes a session and its associated events via foreign-key cascade.
   */
  async deleteSession({
    appName,
    userId,
    sessionId,
  }: DeleteSessionRequest): Promise<void> {
    await this.withDb((db) =>
      runInTransaction(db, 'IMMEDIATE', () => {
        const resolvedId = resolveSessionId(db, appName, userId, sessionId);
        db.prepare(
          'DELETE FROM sessions WHERE app_name = ? AND user_id = ? AND id = ?',
        ).run(appName, userId, resolvedId);
      }),
    );
  }

  /**
   * Appends a non-partial event to a session and updates persisted state
   * transactionally.
   */
  override async appendEvent({
    session,
    event,
  }: AppendEventRequest): Promise<Event> {
    if (event.partial) {
      return event;
    }

    const entryWriteClock = getStateWriteClock();
    const tempDelta = extractTempDelta(event.actions?.stateDelta);
    const eventForStorage = prepareEventForStorage(event);
    const eventDataJson = JSON.stringify(
      transformToSnakeCaseEvent(eventForStorage),
    );
    const trimmedDelta = isJsonObject(eventForStorage.actions?.stateDelta)
      ? eventForStorage.actions.stateDelta
      : undefined;

    return withSessionAppendLock(session, async () => {
      const liveState = isJsonObject(session.state) ? session.state : undefined;
      const rejectedStorageKeys = new Set<string>();
      const deltas = extractStateDelta(trimmedDelta);
      if (trimmedDelta) {
        filterScopedDeltas({
          deltas,
          liveState,
          sourceDelta: trimmedDelta,
          rejectedStorageKeys,
        });
      }
      const appDelta = serializeStateDelta(deltas.app);
      const userDelta = serializeStateDelta(deltas.user);
      const sessionDelta = serializeStateDelta(deltas.session);

      await this.withDb((db) =>
        runInTransaction(db, 'IMMEDIATE', () => {
          const sessionRow = db
            .prepare(
              'SELECT update_time FROM sessions WHERE app_name = ? AND user_id = ? AND id = ?',
            )
            .get(session.appName, session.userId, session.id);
          if (!sessionRow) {
            throw new SessionNotFoundError(`Session ${session.id} not found.`);
          }

          const storageUpdateTime = Number(sessionRow['update_time']);
          if (storageUpdateTime > session.lastUpdateTime) {
            throw new StaleSessionError(
              'The lastUpdateTime provided in the session object is earlier than the updateTime in storage. Please check if it is a stale session.',
            );
          }

          if (appDelta) {
            upsertAppState(db, session.appName, appDelta, event.timestamp);
          }
          if (userDelta) {
            upsertUserState(
              db,
              session.appName,
              session.userId,
              userDelta,
              event.timestamp,
            );
          }
          if (sessionDelta) {
            updateSessionState(
              db,
              session.appName,
              session.userId,
              session.id,
              sessionDelta,
              event.timestamp,
            );
          } else {
            db.prepare(
              'UPDATE sessions SET update_time = ? WHERE app_name = ? AND user_id = ? AND id = ?',
            ).run(event.timestamp, session.appName, session.userId, session.id);
          }

          db.prepare(UPSERT_EVENT_SQL).run(
            eventForStorage.id,
            session.appName,
            session.userId,
            session.id,
            eventForStorage.invocationId,
            eventForStorage.timestamp,
            eventDataJson,
          );
        }),
      );

      const canMutateEventDelta =
        event.actions !== undefined &&
        eventForStorage !== event &&
        isPropertyWritable(event.actions, 'stateDelta');
      const committedEvent =
        eventForStorage !== event && !canMutateEventDelta
          ? eventForStorage
          : event;

      upsertSessionEvent(session, committedEvent);
      session.lastUpdateTime = event.timestamp;
      if (canMutateEventDelta && event.actions) {
        event.actions.stateDelta = eventForStorage.actions.stateDelta;
      }
      applyPostCommitStateUpdates({
        session,
        tempDelta,
        trimmedDelta,
        entryWriteClock,
        rejectedStorageKeys,
      });
      return committedEvent;
    });
  }
}
