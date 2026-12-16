/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import type {
  EntityManager,
  FilterQuery,
  LockMode as LockModeEnum,
  MikroORM as MikroORMClass,
} from '@mikro-orm/core';
import type {MikroORMOptions as MikroDBOptions} from './db/operations.js';

import {AlreadyExistsError} from '../errors/already_exists_error.js';
import {Event} from '../events/event.js';
import {createEventActions} from '../events/event_actions.js';
import {formatError} from '../utils/error_utils.js';
import {newId} from '../utils/id_provider.js';
import {logger} from '../utils/logger.js';
import {
  AppendEventRequest,
  BaseSessionService,
  CreateSessionRequest,
  DeleteSessionRequest,
  GetSessionRequest,
  ListSessionsRequest,
  ListSessionsResponse,
  mergeStates,
  upsertSessionEvent,
} from './base_session_service.js';
import {defineStateProperty, withoutInternalState} from './internal_state.js';
import {createSession, Session} from './session.js';
import {extractStateDelta} from './session_util.js';
import {StaleSessionError} from './stale_session_error.js';
import {State} from './state.js';
import {
  carryDeltaStamp,
  getDeltaWriteStamp,
  getStateWriteClock,
  getStateWriteStamp,
  shouldApplyDeltaWrite,
} from './state_write_order.js';

type SchemaModule = typeof import('./db/schema.js');
type OperationsModule = typeof import('./db/operations.js');
type StorageEventEntity = InstanceType<SchemaModule['StorageEvent']>;
type StorageSessionEntity = InstanceType<SchemaModule['StorageSession']>;

let MikroORM: typeof MikroORMClass;
let LockMode: typeof LockModeEnum;
let ENTITIES: SchemaModule['ENTITIES'];
let StorageAppState: SchemaModule['StorageAppState'];
let StorageEvent: SchemaModule['StorageEvent'];
let StorageSession: SchemaModule['StorageSession'];
let StorageUserState: SchemaModule['StorageUserState'];
let ensureDatabaseCreated: OperationsModule['ensureDatabaseCreated'];
let getConnectionOptionsFromUri: OperationsModule['getConnectionOptionsFromUri'];
let validateDatabaseSchemaVersion: OperationsModule['validateDatabaseSchemaVersion'];

let mikroOrmLoad: Promise<void> | undefined;

/**
 * Resolves (and memoizes) MikroORM plus the ADK database modules.
 *
 * These stay off the static import graph so that `@mikro-orm/core` is not
 * evaluated when an agent imports `@google/adk` and never opens a database.
 * A rejected promise stays cached, so a broken install keeps producing the
 * same error instead of retrying module resolution on every call.
 */
function loadMikroOrm(): Promise<void> {
  mikroOrmLoad ??= importMikroOrm();
  return mikroOrmLoad;
}

async function importMikroOrm(): Promise<void> {
  const [core, schema, operations] = await Promise.all([
    import('@mikro-orm/core'),
    import('./db/schema.js'),
    import('./db/operations.js'),
  ]);

  ({MikroORM, LockMode} = core);
  ({ENTITIES, StorageAppState, StorageEvent, StorageSession, StorageUserState} =
    schema);
  ({
    ensureDatabaseCreated,
    getConnectionOptionsFromUri,
    validateDatabaseSchemaVersion,
  } = operations);
}

export {isStaleSessionError, StaleSessionError} from './stale_session_error.js';

const STORAGE_UPDATE_MARKER_SYMBOL = Symbol.for(
  'google.adk.session.storageUpdateMarker',
);

/**
 * The stored `update_time` that a session object was last synced with.
 *
 * `unverifiedWrite` is true when the value came from a write this service made,
 * not from a read. The database can round such a value after the write.
 *
 * `eventsComplete` is true when `session.events` holds every stored event of
 * the session, and false when it can hold only the most recent events.
 *
 * `totalEventCount` is the total number of stored events for this session at the
 * time the marker was recorded, when known.
 */
interface StorageRevisionRecord {
  marker: string;
  recordedLastUpdateTime: number;
  unverifiedWrite: boolean;
  eventsComplete: boolean;
  totalEventCount?: number;
}

function setStorageRevisionMarker(
  session: Session,
  revision: StorageRevisionRecord,
): void {
  Object.defineProperty(session, STORAGE_UPDATE_MARKER_SYMBOL, {
    value: revision,
    writable: true,
    configurable: true,
    enumerable: false,
  });
}

function getStorageRevisionMarker(
  session: Session,
): StorageRevisionRecord | undefined {
  return (session as {[STORAGE_UPDATE_MARKER_SYMBOL]?: StorageRevisionRecord})[
    STORAGE_UPDATE_MARKER_SYMBOL
  ];
}

/**
 * Maximum number of IDs to include in a single SQL `$nin` filter query.
 * Keeps the parameter count safely below driver bind-parameter limits.
 */
const MAX_IN_QUERY_IDS = 500;

/**
 * Returns true when storage holds no event that the session object does not
 * know, and the newest stored event is the last event of the session object.
 *
 * When `eventsComplete` is false, the session object can hold only its most
 * recent events. Then only stored events at or after the timestamp of its first
 * event count as unknown.
 *
 * When `totalEventCount` is provided, storage must hold exactly that many
 * events for the session.
 */
async function sessionMatchesStorageRevision(
  txEm: EntityManager,
  session: Session,
  eventsComplete: boolean,
  totalEventCount?: number,
): Promise<boolean> {
  const sessionWhere = {
    appName: session.appName,
    userId: session.userId,
    sessionId: session.id,
  };
  // Keep StorageEvent reads out of txEm's identity map so em.transactional's
  // commit flush never issues spurious UPDATEs against composite-key rows or
  // overwrites nativeUpdate changes.
  const latestStorageEvent = await txEm.findOne(StorageEvent, sessionWhere, {
    fields: ['id'],
    orderBy: {timestamp: 'DESC', id: 'DESC'},
    disableIdentityMap: true,
  });
  if (session.events.length === 0) {
    if (latestStorageEvent !== null) {
      return false;
    }
    if (totalEventCount !== undefined && totalEventCount !== 0) {
      return false;
    }
    return true;
  }
  if (latestStorageEvent?.id !== session.events[session.events.length - 1].id) {
    return false;
  }
  if (totalEventCount !== undefined) {
    const totalStored = await txEm.count(StorageEvent, sessionWhere);
    if (totalStored !== totalEventCount) {
      return false;
    }
  }

  const knownIds = session.events.map((e) => e.id);
  if (knownIds.length <= MAX_IN_QUERY_IDS) {
    const unknownEventWhere: FilterQuery<StorageEventEntity> = {
      ...sessionWhere,
      id: {$nin: knownIds},
    };
    if (!eventsComplete) {
      unknownEventWhere.timestamp = {
        $gte: new Date(session.events[0].timestamp),
      };
    }
    return (await txEm.count(StorageEvent, unknownEventWhere)) === 0;
  }

  const filter: FilterQuery<StorageEventEntity> = {...sessionWhere};
  if (!eventsComplete) {
    filter.timestamp = {$gte: new Date(session.events[0].timestamp)};
  }
  const storedEvents = await txEm.find(StorageEvent, filter, {
    fields: ['id'],
    disableIdentityMap: true,
  });
  const knownSet = new Set(knownIds);
  for (const stored of storedEvents) {
    if (!knownSet.has(stored.id)) {
      return false;
    }
  }
  return true;
}

/**
 * Formats a Date or timestamp into 'YYYY-MM-DD HH:mm:ss.sss' in UTC.
 */
function formatDateTime(dateOrEpochMs: Date | number): string {
  const date =
    typeof dateOrEpochMs === 'number' ? new Date(dateOrEpochMs) : dateOrEpochMs;
  return date.toISOString().replace('T', ' ').replace('Z', '');
}

function createEmptyStateMap(): Record<string, unknown> {
  return Object.create(null);
}

function isStateRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isPlainStateRecord(value: unknown): value is Record<string, unknown> {
  if (!isStateRecord(value)) {
    return false;
  }
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function asPlainStateRecord(value: unknown): Record<string, unknown> {
  return isPlainStateRecord(value) ? value : createEmptyStateMap();
}

/**
 * Recursively clones plain objects and arrays while dropping own object
 * properties whose value is `undefined`.
 *
 * `EntityManager.nativeUpdate` runs `QueryHelper.processObjectParams` on the
 * update payload before custom JSON conversion, which otherwise converts own
 * `undefined` fields (such as `author` and `branch` from `createEvent`) into
 * explicit `null` entries in `event_data`.
 */
function omitUndefinedFields<T>(value: T): T {
  if (Array.isArray(value)) {
    return value.map((item) => omitUndefinedFields(item)) as T;
  }
  if (!isPlainStateRecord(value)) {
    return value;
  }
  const result: Record<string, unknown> =
    Object.getPrototypeOf(value) === null ? Object.create(null) : {};
  for (const [key, entry] of Object.entries(value)) {
    if (entry !== undefined) {
      Object.defineProperty(result, key, {
        value: omitUndefinedFields(entry),
        writable: true,
        enumerable: true,
        configurable: true,
      });
    }
  }
  return result as T;
}

function isUnsafeStorageKey(key: string): boolean {
  return (
    key === '__proto__' ||
    key === `${State.APP_PREFIX}__proto__` ||
    key === `${State.USER_PREFIX}__proto__`
  );
}

function isUniqueConstraintViolation(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'name' in error &&
    error.name === 'UniqueConstraintViolationException'
  );
}

function mergeStateMaps(
  base: unknown,
  delta: Record<string, unknown>,
): Record<string, unknown> {
  const merged = createEmptyStateMap();
  if (isPlainStateRecord(base)) {
    for (const [key, value] of Object.entries(base)) {
      if (key !== '__proto__') {
        merged[key] = value;
      }
    }
  }
  for (const [key, value] of Object.entries(delta)) {
    if (key !== '__proto__') {
      merged[key] = value;
    }
  }
  return merged;
}

function isPropertyWritable(target: object, key: string): boolean {
  let current: object | null = target;
  while (current !== null) {
    const desc = Object.getOwnPropertyDescriptor(current, key);
    if (desc) {
      if ('writable' in desc) {
        return (
          Boolean(desc.writable) &&
          (current === target || Object.isExtensible(target))
        );
      }
      return desc.set !== undefined;
    }
    current = Object.getPrototypeOf(current);
  }
  return Object.isExtensible(target);
}

/**
 * Returns a shallow event copy with `temp:` and prototype-polluting delta keys
 * stripped so `event.actions.stateDelta` is not mutated before commit succeeds.
 * Returns `event` unchanged when no keys need stripping.
 */
function prepareEventForStorage(event: Event): Event {
  const stateDelta = event.actions?.stateDelta;
  if (!isStateRecord(stateDelta)) {
    return event;
  }
  if (
    !Object.keys(stateDelta).some(
      (key) => key.startsWith(State.TEMP_PREFIX) || isUnsafeStorageKey(key),
    )
  ) {
    return event;
  }
  const cleanedDelta = createEmptyStateMap();
  for (const [key, value] of Object.entries(stateDelta)) {
    if (!key.startsWith(State.TEMP_PREFIX) && !isUnsafeStorageKey(key)) {
      cleanedDelta[key] = value;
      carryDeltaStamp(stateDelta, cleanedDelta, key);
    }
  }
  return {
    ...event,
    actions: {
      ...event.actions,
      stateDelta: cleanedDelta,
    },
  };
}

function storageEventToEvent(storageEvent: StorageEventEntity): Event {
  const event = storageEvent.eventData;
  if (!isPlainStateRecord(event)) {
    return event;
  }
  return {
    ...event,
    actions: createEventActions(event.actions),
  };
}

/**
 * Tracks the newest write-order stamp already applied by `appendEvent`
 * (committed storage keys and applied `temp:` keys) per `(state, key)` so
 * stale-session reloads (`staleSession: 'reload'`) and queued appends can
 * distinguish committed/applied writes from newer uncommitted `State.set`
 * writes.
 */
const committedStateStamps = new WeakMap<object, Map<string, number>>();

/**
 * Tracks the highest `writeClock` value observed at `appendEvent` entry when
 * an unstamped commit preserved a newer concurrent `State.set` write on
 * `(state, key)`. Any stamped write with `written <= bound` predated that
 * committed unstamped write and is rejected by `filterScopedDelta`, while the
 * concurrent write (`written > bound`) remains uncommitted and eligible to
 * commit.
 */
const supersededStateStamps = new WeakMap<object, Map<string, number>>();

const sessionAppendLocks = new WeakMap<Session, Promise<void>>();

/**
 * Serializes in-process `appendEvent` calls on the same `Session` handle so
 * revision markers and committed state stamps publish before the next append
 * reads storage.
 */
async function withSessionAppendLock<T>(
  session: Session,
  fn: () => Promise<T>,
): Promise<T> {
  const previous = sessionAppendLocks.get(session);
  let release: () => void = () => {};
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  sessionAppendLocks.set(session, gate);

  if (previous) {
    await previous;
  }
  try {
    return await fn();
  } finally {
    if (sessionAppendLocks.get(session) === gate) {
      sessionAppendLocks.delete(session);
    }
    release();
  }
}

function recordMaxStateStamp(
  registry: WeakMap<object, Map<string, number>>,
  state: object,
  key: string,
  stamp: number,
): void {
  let map = registry.get(state);
  const prevStamp = map?.get(key);
  if (prevStamp !== undefined && stamp <= prevStamp) {
    return;
  }
  if (!map) {
    map = new Map();
    registry.set(state, map);
  }
  map.set(key, stamp);
}

function hasUncommittedStateWrite(state: object, key: string): boolean {
  const liveStamp = getStateWriteStamp(state, key);
  if (liveStamp === undefined) {
    return false;
  }
  const committedStamp = committedStateStamps.get(state)?.get(key);
  if (committedStamp !== undefined && liveStamp <= committedStamp) {
    return false;
  }
  const supersededStamp = supersededStateStamps.get(state)?.get(key);
  return supersededStamp === undefined || liveStamp > supersededStamp;
}

function hasConcurrentUncommittedWrite(
  liveState: object,
  key: string,
  entryWriteClock: number,
): boolean {
  const currentStamp = getStateWriteStamp(liveState, key);
  return (
    currentStamp !== undefined &&
    currentStamp > entryWriteClock &&
    hasUncommittedStateWrite(liveState, key)
  );
}

function extractTempDelta(
  rawStateDelta: unknown,
): Record<string, unknown> | undefined {
  if (!isStateRecord(rawStateDelta)) {
    return undefined;
  }
  let tempDelta: Record<string, unknown> | undefined;
  for (const [key, value] of Object.entries(rawStateDelta)) {
    if (!key.startsWith(State.TEMP_PREFIX)) {
      continue;
    }
    tempDelta ??= createEmptyStateMap();
    tempDelta[key] = value;
    carryDeltaStamp(rawStateDelta, tempDelta, key);
  }
  return tempDelta;
}

function filterScopedDelta(
  scopedDelta: Record<string, unknown>,
  prefix: string,
  liveState: Record<string, unknown> | undefined,
  sourceDelta: Record<string, unknown>,
  rejectedStorageKeys: Set<string>,
): void {
  if (!liveState) {
    return;
  }
  for (const key of Object.keys(scopedDelta)) {
    const fullKey = prefix + key;
    const written = getDeltaWriteStamp(sourceDelta, fullKey);
    if (written === undefined) {
      continue;
    }
    const committedStamp = committedStateStamps.get(liveState)?.get(fullKey);
    const supersededStamp = supersededStateStamps.get(liveState)?.get(fullKey);
    if (
      (committedStamp !== undefined && committedStamp > written) ||
      (supersededStamp !== undefined && supersededStamp >= written)
    ) {
      delete scopedDelta[key];
      rejectedStorageKeys.add(fullKey);
    }
  }
}

function applyPostCommitDeltaEntry(
  liveState: Record<string, unknown>,
  delta: Record<string, unknown>,
  key: string,
  value: unknown,
  entryWriteClock: number,
  isStorageKey: boolean,
): void {
  const written = getDeltaWriteStamp(delta, key);
  if (written !== undefined) {
    if (shouldApplyDeltaWrite(liveState, delta, key)) {
      defineStateProperty(liveState, key, value);
    }
    recordMaxStateStamp(committedStateStamps, liveState, key, written);
    return;
  }
  // Do not let an unstamped commit overwrite a concurrent State.set write or
  // advance committedStateStamps past it while its own event is still pending.
  // Record the entry clock bound so any stamped delta written before entry
  // cannot roll storage back before the concurrent write commits.
  if (hasConcurrentUncommittedWrite(liveState, key, entryWriteClock)) {
    if (isStorageKey && entryWriteClock > 0) {
      recordMaxStateStamp(
        supersededStateStamps,
        liveState,
        key,
        entryWriteClock,
      );
    }
    return;
  }
  if (shouldApplyDeltaWrite(liveState, delta, key)) {
    defineStateProperty(liveState, key, value);
    const appliedStamp = getStateWriteStamp(liveState, key);
    if (appliedStamp !== undefined) {
      recordMaxStateStamp(committedStateStamps, liveState, key, appliedStamp);
    }
  }
}

function applyPostCommitStateUpdates(
  session: Session,
  tempDelta: Record<string, unknown> | undefined,
  trimmedDelta: Record<string, unknown> | undefined,
  entryWriteClock: number,
  rejectedStorageKeys: ReadonlySet<string>,
  reloadedStorageState: Record<string, unknown> | undefined,
): void {
  if (!isStateRecord(session.state)) {
    return;
  }
  const liveState = session.state;

  if (tempDelta) {
    for (const [key, value] of Object.entries(tempDelta)) {
      applyPostCommitDeltaEntry(
        liveState,
        tempDelta,
        key,
        value,
        entryWriteClock,
        false,
      );
    }
  }
  const appliedDeltaKeys = new Set<string>();
  if (trimmedDelta) {
    for (const [key, value] of Object.entries(trimmedDelta)) {
      if (rejectedStorageKeys.has(key)) {
        continue;
      }
      appliedDeltaKeys.add(key);
      const nextValue =
        reloadedStorageState && Object.hasOwn(reloadedStorageState, key)
          ? reloadedStorageState[key]
          : value;
      applyPostCommitDeltaEntry(
        liveState,
        trimmedDelta,
        key,
        nextValue,
        entryWriteClock,
        true,
      );
    }
  }
  if (reloadedStorageState) {
    for (const [key, value] of Object.entries(reloadedStorageState)) {
      if (
        !appliedDeltaKeys.has(key) &&
        !hasUncommittedStateWrite(liveState, key)
      ) {
        defineStateProperty(liveState, key, value);
      }
    }
  }
}

async function reloadStaleSessionEvents(
  em: EntityManager,
  session: Session,
  event: Event,
): Promise<void> {
  try {
    const storageEvents = await em.find(
      StorageEvent,
      {
        appName: session.appName,
        userId: session.userId,
        sessionId: session.id,
      },
      {orderBy: {timestamp: 'ASC'}},
    );
    session.events = storageEvents.map(storageEventToEvent);
    upsertSessionEvent(session, event);
    const lastRev = getStorageRevisionMarker(session);
    if (lastRev) {
      setStorageRevisionMarker(session, {
        ...lastRev,
        eventsComplete: true,
        totalEventCount: session.events.length,
      });
    }
  } catch (e: unknown) {
    logger.warn(
      `Failed to reload events for stale session ${session.id} after ` +
        `appendEvent; the event was persisted but session.events may be ` +
        `missing concurrent appends: ${formatError(e)}`,
    );
  }
}

interface AppendTransactionResult {
  committedUpdateTime: number;
  committedUpdateMarker: string;
  isNewEvent: boolean;
  sessionWasStale: boolean;
  callerMutatedLastUpdateTime: boolean;
  rev: StorageRevisionRecord | undefined;
  rejectedStorageKeys: Set<string>;
  reloadedStorageState: Record<string, unknown> | undefined;
}

/**
 * Options for configuring {@link DatabaseSessionService}.
 */
export interface DatabaseSessionServiceOptions extends MikroDBOptions {
  /**
   * How to handle stale sessions in {@link DatabaseSessionService.appendEvent}.
   *
   * - `'reject'` (default): throws a {@link StaleSessionError} without persisting changes.
   * - `'reload'`: reloads stored events and merges stored state keys in place into the session object after writing without deleting live keys absent from storage.
   *
   * @deprecated 'reload' is deprecated and will be removed in a future release. Use 'reject' (the default) and re-read the session with `getSession` to retry.
   */
  staleSession?: 'reject' | 'reload';
}

/**
 * Checks if a URI is a database connection URI.
 *
 * @param uri The URI to check.
 * @returns True if the URI is a database connection URI, false otherwise.
 */
export function isDatabaseConnectionString(uri?: string): boolean {
  if (!uri) {
    return false;
  }

  return (
    uri.startsWith('postgres://') ||
    uri.startsWith('postgresql://') ||
    uri.startsWith('mysql://') ||
    uri.startsWith('mariadb://') ||
    uri.startsWith('mssql://') ||
    uri.startsWith('sqlite://')
  );
}

const SQLITE_FOREIGN_KEYS_PRAGMA = 'PRAGMA foreign_keys = ON';

// Matches Kysely's CompiledQuery shape so SqliteConnection executes it directly.
const SQLITE_COMPILED_FOREIGN_KEYS_QUERY = Object.freeze({
  sql: SQLITE_FOREIGN_KEYS_PRAGMA,
  parameters: Object.freeze([]),
  query: Object.freeze({
    kind: 'RawNode',
    sqlFragments: Object.freeze([SQLITE_FOREIGN_KEYS_PRAGMA]),
    parameters: Object.freeze([]),
  }),
  queryId: Object.freeze({queryId: 'adk-sqlite-foreign-keys'}),
});

function hasExecuteQuery(
  connection: unknown,
): connection is {executeQuery: (query: unknown) => Promise<unknown>} {
  return (
    typeof connection === 'object' &&
    connection !== null &&
    'executeQuery' in connection &&
    typeof connection.executeQuery === 'function'
  );
}

function hasExecute(
  connection: unknown,
): connection is {execute: (sql: string) => Promise<unknown>} {
  return (
    typeof connection === 'object' &&
    connection !== null &&
    'execute' in connection &&
    typeof connection.execute === 'function'
  );
}

function isSqliteOptions(
  options: MikroDBOptions,
  connectionString?: string,
): boolean {
  if (connectionString?.startsWith('sqlite://')) {
    return true;
  }
  return (
    typeof options.driver === 'function' &&
    /sqlite|libsql/i.test(options.driver.name)
  );
}

// MikroORM 7's BaseSqliteConnection already runs `pragma foreign_keys = on` on
// connect and via getConnectionSetupSql(). These hooks stay as belt-and-braces
// enforcement for custom SQLite or libSQL dialects.
function withSqliteForeignKeysOnCreateConnection(
  options: MikroDBOptions,
  connectionString?: string,
): MikroDBOptions {
  if (!isSqliteOptions(options, connectionString)) {
    return options;
  }
  const userOnCreateConnection = options.onCreateConnection;
  return {
    ...options,
    onCreateConnection: async (connection: unknown) => {
      if (hasExecuteQuery(connection)) {
        await connection.executeQuery(SQLITE_COMPILED_FOREIGN_KEYS_QUERY);
      } else if (hasExecute(connection)) {
        await connection.execute(SQLITE_FOREIGN_KEYS_PRAGMA);
      }
      await userOnCreateConnection?.(connection);
    },
  };
}

function hasEnableForeignKeysSql(
  helper: unknown,
): helper is {enableForeignKeysSQL: () => string} {
  return (
    typeof helper === 'object' &&
    helper !== null &&
    'enableForeignKeysSQL' in helper &&
    typeof helper.enableForeignKeysSQL === 'function'
  );
}

/**
 * Belt-and-braces pragma check on the active connection after schema
 * initialization, complementing MikroORM's connect-time pragma for custom
 * SQLite dialects.
 */
async function ensureSqliteForeignKeys(orm: MikroORMClass): Promise<void> {
  if (
    typeof orm.driver?.getPlatform !== 'function' ||
    typeof orm.driver?.getConnection !== 'function'
  ) {
    return;
  }
  const schemaHelper = orm.driver.getPlatform()?.getSchemaHelper?.();
  if (
    hasEnableForeignKeysSql(schemaHelper) &&
    schemaHelper
      .enableForeignKeysSQL()
      .toLowerCase()
      .includes('pragma foreign_keys = on')
  ) {
    await orm.driver.getConnection().execute(SQLITE_FOREIGN_KEYS_PRAGMA);
  }
}

/**
 * A session service that uses a SQL database for storage via MikroORM.
 */
export class DatabaseSessionService extends BaseSessionService {
  private orm?: MikroORMClass;
  private initialized = false;
  private options?: MikroDBOptions;
  private connectionString?: string;
  private readonly staleSession: 'reject' | 'reload';

  constructor(
    connectionStringOrOptions: DatabaseSessionServiceOptions | string,
    options?: DatabaseSessionServiceOptions,
  ) {
    super();
    if (typeof connectionStringOrOptions === 'string') {
      this.connectionString = connectionStringOrOptions;
      if (options) {
        const {staleSession, ...mikroOptions} = options;
        this.options = mikroOptions;
        this.staleSession = staleSession ?? 'reject';
      } else {
        this.staleSession = 'reject';
      }
    } else {
      const {staleSession: firstStaleSession, ...firstMikroOptions} =
        connectionStringOrOptions;
      const {staleSession: secondStaleSession, ...secondMikroOptions} =
        options ?? {};
      const mergedMikroOptions = {
        ...firstMikroOptions,
        ...secondMikroOptions,
      };
      if (!mergedMikroOptions.driver) {
        throw new Error('Driver is required when passing options object.');
      }

      this.options = mergedMikroOptions;
      this.staleSession = secondStaleSession ?? firstStaleSession ?? 'reject';
    }
  }

  async init() {
    if (this.initialized) {
      return;
    }

    await loadMikroOrm();

    // ENTITIES overrides a caller-supplied `entities`, exactly as the
    // constructor did before the schema module became lazy.
    const baseOptions: MikroDBOptions = this.connectionString
      ? {
          ...(await getConnectionOptionsFromUri(this.connectionString)),
          ...this.options,
          entities: ENTITIES,
        }
      : {...this.options, entities: ENTITIES};
    this.options = baseOptions;
    const initOptions = withSqliteForeignKeysOnCreateConnection(
      baseOptions,
      this.connectionString,
    );

    const orm = await MikroORM.init(initOptions);
    this.orm = orm;
    await ensureDatabaseCreated(orm);
    await ensureSqliteForeignKeys(orm);
    await validateDatabaseSchemaVersion(orm);
    this.initialized = true;
  }

  async createSession({
    appName,
    userId,
    state,
    sessionId,
  }: CreateSessionRequest): Promise<Session> {
    await this.init();
    const orm = this.orm;
    if (!orm) {
      throw new Error('Database ORM is not initialized.');
    }
    const em = orm.em.fork();

    const id = sessionId || newId();
    const now = new Date();
    const existing = await em.findOne(StorageSession, {
      id,
      appName,
      userId,
    });
    if (existing) {
      throw new AlreadyExistsError(`Session with id ${id} already exists.`);
    }

    let appStateModel = await em.findOne(StorageAppState, {appName});
    if (!appStateModel) {
      appStateModel = em.create(StorageAppState, {
        appName,
        state: createEmptyStateMap(),
        updateTime: now,
      });
      em.persist(appStateModel);
    }

    let userStateModel = await em.findOne(StorageUserState, {appName, userId});
    if (!userStateModel) {
      userStateModel = em.create(StorageUserState, {
        appName,
        userId,
        state: createEmptyStateMap(),
      });
      em.persist(userStateModel);
    }

    const cleanedState = withoutInternalState(state);
    const {
      app: appStateDelta,
      user: userStateDelta,
      session: sessionStateDelta,
    } = extractStateDelta(cleanedState);
    const sessionState = mergeStateMaps(undefined, sessionStateDelta);

    if (Object.keys(appStateDelta).length > 0) {
      appStateModel.state = mergeStateMaps(appStateModel.state, appStateDelta);
    }
    if (Object.keys(userStateDelta).length > 0) {
      userStateModel.state = mergeStateMaps(
        userStateModel.state,
        userStateDelta,
      );
    }

    const storageSession = em.create(StorageSession, {
      id,
      appName,
      userId,
      state: sessionState,
      createTime: now,
      updateTime: now,
    });
    em.persist(storageSession);

    try {
      await em.flush();
    } catch (error: unknown) {
      if (isUniqueConstraintViolation(error)) {
        const existingSession = await orm.em.fork().findOne(StorageSession, {
          id,
          appName,
          userId,
        });
        if (existingSession) {
          throw new AlreadyExistsError(`Session with id ${id} already exists.`);
        }
      }
      throw error;
    }

    const mergedState = mergeStates(
      asPlainStateRecord(appStateModel.state),
      asPlainStateRecord(userStateModel.state),
      sessionState,
    );

    const session = createSession({
      id,
      appName,
      userId,
      state: mergedState,
      events: [],
      lastUpdateTime: storageSession.updateTime.getTime(),
    });
    setStorageRevisionMarker(session, {
      marker: storageSession.updateTime.toISOString(),
      recordedLastUpdateTime: session.lastUpdateTime,
      unverifiedWrite: true,
      eventsComplete: true,
      totalEventCount: 0,
    });
    return session;
  }

  async getSession({
    appName,
    userId,
    sessionId,
    config,
  }: GetSessionRequest): Promise<Session | undefined> {
    await this.init();
    const em = this.orm!.em.fork();

    const storageSession = await em.findOne(StorageSession, {
      appName,
      userId,
      id: sessionId,
    });

    if (!storageSession) {
      return undefined;
    }

    const eventWhere: FilterQuery<StorageEventEntity> = {
      appName,
      userId,
      sessionId,
    };

    if (config?.afterTimestamp) {
      eventWhere.timestamp = {$gt: new Date(config.afterTimestamp)};
    }

    // Get latest numRecentEvents events or all events in DESC order
    const storageEvents = await em.find(StorageEvent, eventWhere, {
      orderBy: {timestamp: 'DESC'},
      limit: config?.numRecentEvents,
    });
    // Reverse the events to maintain the original order as we get events in DESC order
    // to get the latest events first.
    storageEvents.reverse();

    const appStateModel = await em.findOne(StorageAppState, {appName});
    const userStateModel = await em.findOne(StorageUserState, {
      appName,
      userId,
    });

    const mergedState = mergeStates(
      asPlainStateRecord(appStateModel?.state),
      asPlainStateRecord(userStateModel?.state),
      asPlainStateRecord(storageSession.state),
    );

    const session = createSession({
      id: sessionId,
      appName,
      userId,
      state: mergedState,
      events: storageEvents.map(storageEventToEvent),
      lastUpdateTime: storageSession.updateTime.getTime(),
    });
    const eventsComplete =
      config?.numRecentEvents === undefined &&
      config?.afterTimestamp === undefined;
    const totalEventCount = eventsComplete
      ? session.events.length
      : await em.count(StorageEvent, {appName, userId, sessionId});

    setStorageRevisionMarker(session, {
      marker: storageSession.updateTime.toISOString(),
      recordedLastUpdateTime: session.lastUpdateTime,
      unverifiedWrite: false,
      eventsComplete,
      totalEventCount,
    });
    return session;
  }

  async listSessions({
    appName,
    userId,
    limit,
    offset,
    page,
    order,
  }: ListSessionsRequest): Promise<ListSessionsResponse> {
    await this.init();
    const em = this.orm!.em.fork();

    const where: FilterQuery<StorageSessionEntity> = {appName};
    if (userId !== undefined) {
      where.userId = userId;
    }

    const orderBy =
      order === 'asc'
        ? {updateTime: 'ASC' as const, id: 'ASC' as const}
        : order === 'desc'
          ? {updateTime: 'DESC' as const, id: 'ASC' as const}
          : undefined;

    let storageSessions;
    let paginationMeta: Pick<
      ListSessionsResponse,
      'page' | 'limit' | 'totalItems' | 'totalPages'
    >;

    if (limit !== undefined) {
      const totalItems = await em.count(StorageSession, where);
      const totalPages = limit === 0 ? 0 : Math.ceil(totalItems / limit);

      let effectiveOffset: number;
      let effectivePage: number;
      if (page !== undefined) {
        effectiveOffset = (page - 1) * limit;
        effectivePage = page;
      } else {
        effectiveOffset = offset ?? 0;
        effectivePage =
          limit === 0 ? 1 : Math.floor(effectiveOffset / limit) + 1;
      }

      storageSessions = await em.find(StorageSession, where, {
        orderBy,
        limit,
        offset: effectiveOffset,
      });
      paginationMeta = {page: effectivePage, limit, totalItems, totalPages};
    } else if (offset) {
      const totalItems = await em.count(StorageSession, where);
      // SQLite rejects OFFSET without LIMIT; totalItems keeps this branch
      // unbounded. A zero limit would make MSSQL emit FETCH NEXT 0 ROWS ONLY,
      // so skip the query when there is nothing to return.
      storageSessions =
        totalItems === 0
          ? []
          : await em.find(StorageSession, where, {
              orderBy,
              limit: totalItems,
              offset,
            });
      paginationMeta = {
        page: 1,
        limit: totalItems,
        totalItems,
        totalPages: totalItems === 0 ? 0 : 1,
      };
    } else {
      storageSessions = await em.find(StorageSession, where, {orderBy});
      const totalItems = storageSessions.length;
      paginationMeta = {
        page: 1,
        limit: totalItems,
        totalItems,
        totalPages: totalItems === 0 ? 0 : 1,
      };
    }

    const appStateModel = await em.findOne(StorageAppState, {appName});
    const appState = asPlainStateRecord(appStateModel?.state);
    const userStateMap = new Map<string, Record<string, unknown>>();

    if (userId !== undefined) {
      const u = await em.findOne(StorageUserState, {appName, userId});
      if (u && isPlainStateRecord(u.state)) {
        userStateMap.set(userId, u.state);
      }
    } else {
      const allUserStates = await em.find(StorageUserState, {appName});
      for (const u of allUserStates) {
        if (isPlainStateRecord(u.state)) {
          userStateMap.set(u.userId, u.state);
        }
      }
    }

    const sessions = storageSessions.map((ss) => {
      const uState = userStateMap.get(ss.userId) ?? createEmptyStateMap();
      const merged = mergeStates(
        appState,
        uState,
        asPlainStateRecord(ss.state),
      );
      const session = createSession({
        id: ss.id,
        appName: ss.appName,
        userId: ss.userId,
        state: merged,
        events: [],
        lastUpdateTime: ss.updateTime.getTime(),
      });
      setStorageRevisionMarker(session, {
        marker: ss.updateTime.toISOString(),
        recordedLastUpdateTime: session.lastUpdateTime,
        unverifiedWrite: false,
        eventsComplete: false,
      });
      return session;
    });

    return {sessions, ...paginationMeta};
  }

  async deleteSession({
    appName,
    userId,
    sessionId,
  }: DeleteSessionRequest): Promise<void> {
    await this.init();
    const em = this.orm!.em.fork();

    await em.transactional(async (txEm) => {
      // Lock the session row before deleting events so deleteSession and
      // appendEvent acquire locks in the same sessions-then-events order.
      // Disabling the identity map prevents the commit flush from issuing a
      // redundant UPDATE against the row deleted below.
      await txEm.findOne(
        StorageSession,
        {appName, userId, id: sessionId},
        {
          fields: ['id'],
          lockMode: LockMode.PESSIMISTIC_WRITE,
          disableIdentityMap: true,
        },
      );
      await txEm.nativeDelete(StorageEvent, {appName, userId, sessionId});
      await txEm.nativeDelete(StorageSession, {appName, userId, id: sessionId});
    });
  }

  /**
   * Appends an event to a session and persists state deltas transactionally.
   *
   * On a non-stale append, only the event's own `stateDelta` entries are
   * applied in place to `session.state` after commit (remote `app:`/`user:`
   * changes are not reloaded; call {@link DatabaseSessionService.getSession}
   * to refresh them). When `staleSession` is `'reload'`, stored state keys are
   * merged in place without deleting live keys absent from storage.
   *
   * `session.state` must be extensible and properties written by state deltas
   * must be configurable, consistent with {@link State.set} and
   * {@link BaseSessionService.appendEvent}.
   *
   * @param request The request to append an event.
   * @return A promise that resolves to the event that was appended.
   */
  override async appendEvent({
    session,
    event,
  }: AppendEventRequest): Promise<Event> {
    if (event.partial) {
      return event;
    }

    // Snapshot the write clock and extract temp: keys before any await or
    // commit so temp: state applies only after commit, failed appends leave
    // event.actions.stateDelta intact, and concurrent State.set writes during
    // async work are preserved.
    const entryWriteClock = getStateWriteClock();
    const tempDelta = extractTempDelta(event.actions?.stateDelta);
    const eventForStorage = prepareEventForStorage(event);
    const trimmedDelta = isStateRecord(eventForStorage.actions?.stateDelta)
      ? eventForStorage.actions.stateDelta
      : undefined;

    return withSessionAppendLock(session, async () => {
      await this.init();
      const orm = this.orm;
      if (!orm) {
        throw new Error('Database ORM is not initialized.');
      }
      const em = orm.em.fork();

      const txResult: AppendTransactionResult = await em.transactional(
        async (txEm) => {
          const storageSession = await txEm.findOne(
            StorageSession,
            {
              appName: session.appName,
              userId: session.userId,
              id: session.id,
            },
            {lockMode: LockMode.PESSIMISTIC_WRITE},
          );

          if (!storageSession) {
            throw new Error(`Session ${session.id} not found for appendEvent`);
          }

          const liveState = isStateRecord(session.state)
            ? session.state
            : undefined;

          const storageUpdateTime = storageSession.updateTime.getTime();
          const storageUpdateMarker = storageSession.updateTime.toISOString();
          const rev = getStorageRevisionMarker(session);
          const callerMutatedLastUpdateTime =
            rev !== undefined &&
            rev.recordedLastUpdateTime !== session.lastUpdateTime;
          let effectiveLastUpdateTime = session.lastUpdateTime;
          let isStale = false;

          if (rev !== undefined && !callerMutatedLastUpdateTime) {
            if (rev.marker === storageUpdateMarker) {
              effectiveLastUpdateTime = storageUpdateTime;
            } else if (
              rev.unverifiedWrite &&
              storageUpdateTime % 1000 === 0 &&
              Math.abs(storageUpdateTime - rev.recordedLastUpdateTime) < 1000 &&
              (await sessionMatchesStorageRevision(
                txEm,
                session,
                rev.eventsComplete,
                rev.totalEventCount,
              ))
            ) {
              effectiveLastUpdateTime = storageUpdateTime;
            } else {
              isStale = true;
            }
          } else if (rev !== undefined) {
            isStale = storageUpdateTime > effectiveLastUpdateTime;
          } else if (storageUpdateTime > effectiveLastUpdateTime) {
            if (await sessionMatchesStorageRevision(txEm, session, false)) {
              effectiveLastUpdateTime = storageUpdateTime;
            } else {
              isStale = true;
            }
          }

          let sessionWasStale = false;
          if (isStale) {
            if (this.staleSession === 'reject') {
              const message =
                storageUpdateTime > effectiveLastUpdateTime
                  ? `The last_update_time provided in the session object ${formatDateTime(effectiveLastUpdateTime)} is earlier than the update_time in the storage_session ${formatDateTime(storageSession.updateTime)}. Please check if it is a stale session.`
                  : `The session object with last_update_time ${formatDateTime(effectiveLastUpdateTime)} does not match the storage_session revision with update_time ${formatDateTime(storageSession.updateTime)}. Please check if it is a stale session.`;
              throw new StaleSessionError(message);
            }
            sessionWasStale = true;
          }

          let appStateModel = await txEm.findOne(StorageAppState, {
            appName: session.appName,
          });
          if (!appStateModel) {
            appStateModel = txEm.create(StorageAppState, {
              appName: session.appName,
              state: createEmptyStateMap(),
              updateTime: new Date(),
            });
            txEm.persist(appStateModel);
          }

          let userStateModel = await txEm.findOne(StorageUserState, {
            appName: session.appName,
            userId: session.userId,
          });
          if (!userStateModel) {
            userStateModel = txEm.create(StorageUserState, {
              appName: session.appName,
              userId: session.userId,
              state: createEmptyStateMap(),
            });
            txEm.persist(userStateModel);
          }

          const rejectedStorageKeys = new Set<string>();
          if (trimmedDelta) {
            const {
              app: appDelta,
              user: userDelta,
              session: sessionDelta,
            } = extractStateDelta(trimmedDelta);

            filterScopedDelta(
              appDelta,
              State.APP_PREFIX,
              liveState,
              trimmedDelta,
              rejectedStorageKeys,
            );
            filterScopedDelta(
              userDelta,
              State.USER_PREFIX,
              liveState,
              trimmedDelta,
              rejectedStorageKeys,
            );
            filterScopedDelta(
              sessionDelta,
              '',
              liveState,
              trimmedDelta,
              rejectedStorageKeys,
            );

            if (Object.keys(appDelta).length > 0) {
              appStateModel.state = mergeStateMaps(
                appStateModel.state,
                appDelta,
              );
            }
            if (Object.keys(userDelta).length > 0) {
              userStateModel.state = mergeStateMaps(
                userStateModel.state,
                userDelta,
              );
            }
            if (Object.keys(sessionDelta).length > 0) {
              storageSession.state = mergeStateMaps(
                storageSession.state,
                sessionDelta,
              );
            }
          }

          const eventWhere = {
            id: eventForStorage.id,
            appName: session.appName,
            userId: session.userId,
            sessionId: session.id,
          };
          const existingEventCount = await txEm.count(StorageEvent, eventWhere);

          if (existingEventCount > 0) {
            // Update via scalar WHERE columns rather than mutating a managed
            // StorageEvent in the UnitOfWork: on MsSqlDriver, flushing an entity
            // whose composite primary key includes a m:1 relation emits an unbound
            // `[s0].*` table alias in the UPDATE WHERE clause.
            await txEm.nativeUpdate(StorageEvent, eventWhere, {
              eventData: omitUndefinedFields(eventForStorage),
              timestamp: new Date(eventForStorage.timestamp),
            });
          } else {
            const newStorageEvent = txEm.create(StorageEvent, {
              id: eventForStorage.id,
              session: storageSession,
              invocationId: eventForStorage.invocationId,
              timestamp: new Date(eventForStorage.timestamp),
              eventData: eventForStorage,
            });
            txEm.persist(newStorageEvent);
          }

          storageSession.updateTime = new Date(eventForStorage.timestamp);

          // MikroORM v7 does not automatically track JSON mutations, so persist
          // all three state-bearing models explicitly before returning.
          txEm.persist([appStateModel, userStateModel, storageSession]);
          await txEm.flush();

          const reloadedStorageState = sessionWasStale
            ? mergeStates(
                asPlainStateRecord(appStateModel.state),
                asPlainStateRecord(userStateModel.state),
                asPlainStateRecord(storageSession.state),
              )
            : undefined;

          return {
            committedUpdateTime: storageSession.updateTime.getTime(),
            committedUpdateMarker: storageSession.updateTime.toISOString(),
            isNewEvent: existingEventCount === 0,
            sessionWasStale,
            callerMutatedLastUpdateTime,
            rev,
            rejectedStorageKeys,
            reloadedStorageState,
          };
        },
      );

      const canMutateEventDelta =
        event.actions !== undefined &&
        eventForStorage !== event &&
        isPropertyWritable(event.actions, 'stateDelta');
      const committedEvent =
        eventForStorage !== event && !canMutateEventDelta
          ? eventForStorage
          : event;

      // Publish session revision metadata before updating session.state so a
      // TypeError on non-extensible or non-configurable state properties never
      // leaves session.events, lastUpdateTime, or the revision marker behind DB.
      upsertSessionEvent(session, committedEvent);
      session.lastUpdateTime = txResult.committedUpdateTime;

      let nextTotalEventCount: number | undefined;
      if (!txResult.callerMutatedLastUpdateTime && !txResult.sessionWasStale) {
        if (txResult.rev?.totalEventCount !== undefined) {
          nextTotalEventCount =
            txResult.rev.totalEventCount + (txResult.isNewEvent ? 1 : 0);
        } else if (txResult.rev?.eventsComplete === true) {
          nextTotalEventCount = session.events.length;
        }
      }

      setStorageRevisionMarker(session, {
        marker: txResult.committedUpdateMarker,
        recordedLastUpdateTime: session.lastUpdateTime,
        unverifiedWrite: true,
        eventsComplete:
          !txResult.callerMutatedLastUpdateTime &&
          txResult.rev?.eventsComplete === true &&
          !txResult.sessionWasStale,
        totalEventCount: nextTotalEventCount,
      });

      if (txResult.sessionWasStale) {
        await reloadStaleSessionEvents(em, session, committedEvent);
      }

      if (canMutateEventDelta && event.actions) {
        event.actions.stateDelta = eventForStorage.actions.stateDelta;
      }

      applyPostCommitStateUpdates(
        session,
        tempDelta,
        trimmedDelta,
        entryWriteClock,
        txResult.rejectedStorageKeys,
        txResult.reloadedStorageState,
      );

      return committedEvent;
    });
  }
}
