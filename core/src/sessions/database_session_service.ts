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
  OrderDefinition,
  QueryOrderMap,
  raw as rawFn,
} from '@mikro-orm/core';
import type {MikroORMOptions as MikroDBOptions} from './db/operations.js';

import {Event} from '../events/event.js';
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
  trimTempDeltaState,
  upsertSessionEvent,
} from './base_session_service.js';
import {defineStateProperty, withoutInternalState} from './internal_state.js';
import {createSession, Session} from './session.js';
import {StaleSessionError} from './stale_session_error.js';
import {State} from './state.js';
import {
  allocateStateWriteStamp,
  carryDeltaStamps,
  carryStateWriteStamp,
  deleteStateWriteStamp,
  getDeltaWriteStamp,
  getStateWriteStamp,
  setStateWriteStamp,
} from './state_write_order.js';

type SchemaModule = typeof import('./db/schema.js');
type OperationsModule = typeof import('./db/operations.js');
type StorageEventEntity = InstanceType<SchemaModule['StorageEvent']>;
type StorageSessionEntity = InstanceType<SchemaModule['StorageSession']>;

let MikroORM: typeof MikroORMClass;
let LockMode: typeof LockModeEnum;
let raw: typeof rawFn;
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

  ({MikroORM, LockMode, raw} = core);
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

function clearStorageRevisionMarker(session: Session): void {
  Reflect.deleteProperty(session, STORAGE_UPDATE_MARKER_SYMBOL);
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
  eventOrderDesc: OrderDefinition<StorageEventEntity>,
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
    orderBy: eventOrderDesc,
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

function isPlainStateRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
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

interface ExtractedStateDeltas {
  appDelta: Record<string, unknown>;
  userDelta: Record<string, unknown>;
  sessionDelta: Record<string, unknown>;
}

function extractStateDeltas(state: unknown): ExtractedStateDeltas {
  const appDelta = createEmptyStateMap();
  const userDelta = createEmptyStateMap();
  const sessionDelta = createEmptyStateMap();

  if (!isPlainStateRecord(state)) {
    return {appDelta, userDelta, sessionDelta};
  }

  for (const [key, value] of Object.entries(state)) {
    if (key.startsWith(State.APP_PREFIX)) {
      const stripped = key.slice(State.APP_PREFIX.length);
      if (stripped !== '__proto__') {
        appDelta[stripped] = value;
      }
    } else if (key.startsWith(State.USER_PREFIX)) {
      const stripped = key.slice(State.USER_PREFIX.length);
      if (stripped !== '__proto__') {
        userDelta[stripped] = value;
      }
    } else if (!key.startsWith(State.TEMP_PREFIX) && key !== '__proto__') {
      sessionDelta[key] = value;
    }
  }

  return {appDelta, userDelta, sessionDelta};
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

function stripUnsafeStorageDelta(event: Event): Event {
  const stateDelta = event.actions?.stateDelta;
  if (!isPlainStateRecord(stateDelta)) {
    return event;
  }
  if (!Object.keys(stateDelta).some(isUnsafeStorageKey)) {
    return event;
  }
  const cleanedDelta = createEmptyStateMap();
  for (const [key, value] of Object.entries(stateDelta)) {
    if (!isUnsafeStorageKey(key)) {
      cleanedDelta[key] = value;
    }
  }
  carryDeltaStamps(stateDelta, cleanedDelta);
  event.actions.stateDelta = cleanedDelta;
  return event;
}

/**
 * Tracks the newest write-order stamp already committed to storage per
 * `(state, key)` so concurrent DB reloads can update committed keys while
 * preserving newer uncommitted in-memory writes.
 */
const committedStateStamps = new WeakMap<object, Map<string, number>>();

interface LiveStateJournalEntry {
  key: string;
  hadKey: boolean;
  prevValue: unknown;
  prevStamp: number | undefined;
  newStamp: number | undefined;
  propertyWritten: boolean;
}

interface CommittedStampJournalEntry {
  key: string;
  prevStamp: number | undefined;
  newStamp: number;
}

function getCommittedStateStamp(
  state: object,
  key: string,
): number | undefined {
  return committedStateStamps.get(state)?.get(key);
}

function setCommittedStateStamp(
  state: object,
  key: string,
  stamp: number,
): void {
  let map = committedStateStamps.get(state);
  if (!map) {
    map = new Map();
    committedStateStamps.set(state, map);
  }
  map.set(key, stamp);
}

function deleteCommittedStateStamp(state: object, key: string): void {
  const map = committedStateStamps.get(state);
  if (!map) {
    return;
  }
  map.delete(key);
  if (map.size === 0) {
    committedStateStamps.delete(state);
  }
}

function recordCommittedStateStamps(
  state: object,
  stamps: ReadonlyMap<string, number>,
): CommittedStampJournalEntry[] {
  const journal: CommittedStampJournalEntry[] = [];
  if (stamps.size === 0) {
    return journal;
  }
  let map = committedStateStamps.get(state);
  for (const [key, stamp] of stamps) {
    const prevStamp = map?.get(key);
    if (prevStamp === undefined || stamp > prevStamp) {
      if (!map) {
        map = new Map();
        committedStateStamps.set(state, map);
      }
      map.set(key, stamp);
      journal.push({key, prevStamp, newStamp: stamp});
    }
  }
  return journal;
}

function hasUncommittedStateWrite(state: object, key: string): boolean {
  const liveStamp = getStateWriteStamp(state, key);
  if (liveStamp === undefined) {
    return false;
  }
  const committedStamp = getCommittedStateStamp(state, key);
  return committedStamp === undefined || liveStamp > committedStamp;
}

function writeLiveStateProperty(
  target: Record<string, unknown>,
  key: string,
  value: unknown,
): boolean {
  const desc = Object.getOwnPropertyDescriptor(target, key);
  if (!desc || desc.configurable) {
    defineStateProperty(target, key, value);
    return true;
  }
  if (desc.writable) {
    Object.defineProperty(target, key, {value});
    return true;
  }
  return false;
}

interface ApplyExtensibleLiveStateParams {
  liveState: Record<string, unknown>;
  newMergedState: Record<string, unknown>;
  appliedLiveKeyStamps: ReadonlyMap<string, number>;
}

function applyExtensibleLiveStateUpdates({
  liveState,
  newMergedState,
  appliedLiveKeyStamps,
}: ApplyExtensibleLiveStateParams): LiveStateJournalEntry[] {
  const journal: LiveStateJournalEntry[] = [];
  for (const key of Object.keys(liveState)) {
    if (
      !Object.hasOwn(newMergedState, key) &&
      !hasUncommittedStateWrite(liveState, key)
    ) {
      const desc = Object.getOwnPropertyDescriptor(liveState, key);
      if (desc?.configurable) {
        const prevStamp = getStateWriteStamp(liveState, key);
        journal.push({
          key,
          hadKey: true,
          prevValue: 'value' in desc ? desc.value : liveState[key],
          prevStamp,
          newStamp: prevStamp,
          propertyWritten: true,
        });
        delete liveState[key];
      }
    }
  }
  for (const [key, value] of Object.entries(newMergedState)) {
    const hasAppliedStamp = appliedLiveKeyStamps.has(key);
    // Keep uncommitted live writes that this event did not apply so
    // unrelated or out-of-order commits cannot roll back pending local
    // writes, while allowing already-committed keys to reload newer
    // stored values.
    if (
      !hasAppliedStamp &&
      Object.hasOwn(liveState, key) &&
      hasUncommittedStateWrite(liveState, key)
    ) {
      continue;
    }
    const desc = Object.getOwnPropertyDescriptor(liveState, key);
    const hadKey = desc !== undefined;
    const prevValue = desc
      ? 'value' in desc
        ? desc.value
        : liveState[key]
      : undefined;
    const prevStamp = getStateWriteStamp(liveState, key);
    const nextStamp = hasAppliedStamp
      ? appliedLiveKeyStamps.get(key)
      : prevStamp;
    const propertyWritten = writeLiveStateProperty(liveState, key, value);
    if (hasAppliedStamp && nextStamp !== undefined) {
      setStateWriteStamp(liveState, key, nextStamp);
    }
    if (propertyWritten || (hasAppliedStamp && nextStamp !== prevStamp)) {
      journal.push({
        key,
        hadKey,
        prevValue,
        prevStamp,
        newStamp: nextStamp,
        propertyWritten,
      });
    }
  }
  for (const [key, nextStamp] of appliedLiveKeyStamps) {
    if (Object.hasOwn(newMergedState, key)) {
      continue;
    }
    const prevStamp = getStateWriteStamp(liveState, key);
    setStateWriteStamp(liveState, key, nextStamp);
    if (nextStamp !== prevStamp) {
      journal.push({
        key,
        hadKey: Object.hasOwn(liveState, key),
        prevValue: undefined,
        prevStamp,
        newStamp: nextStamp,
        propertyWritten: false,
      });
    }
  }
  return journal;
}

type StateRollbackTarget =
  | {
      kind: 'extensible';
      liveState: Record<string, unknown>;
      liveStateJournal: readonly LiveStateJournalEntry[];
      committedStampJournal: readonly CommittedStampJournalEntry[];
    }
  | {
      kind: 'replaced';
      previousSessionState: Record<string, unknown>;
      replacedState: object;
    };

interface SessionRollbackSnapshot {
  session: Session;
  previousEvents: readonly Event[];
  previousLastUpdateTime: number;
  previousRev: StorageRevisionRecord | undefined;
  stateTarget: StateRollbackTarget;
}

function restoreSessionSnapshot(snapshot: SessionRollbackSnapshot): void {
  const {
    session,
    previousEvents,
    previousLastUpdateTime,
    previousRev,
    stateTarget,
  } = snapshot;
  session.events.splice(0, session.events.length, ...previousEvents);
  session.lastUpdateTime = previousLastUpdateTime;
  if (previousRev) {
    setStorageRevisionMarker(session, previousRev);
  } else {
    clearStorageRevisionMarker(session);
  }
  switch (stateTarget.kind) {
    case 'extensible': {
      for (let i = stateTarget.liveStateJournal.length - 1; i >= 0; i--) {
        const change = stateTarget.liveStateJournal[i];
        if (
          getStateWriteStamp(stateTarget.liveState, change.key) !==
          change.newStamp
        ) {
          continue;
        }
        if (change.propertyWritten) {
          if (change.hadKey) {
            writeLiveStateProperty(
              stateTarget.liveState,
              change.key,
              change.prevValue,
            );
          } else {
            const desc = Object.getOwnPropertyDescriptor(
              stateTarget.liveState,
              change.key,
            );
            if (desc?.configurable) {
              delete stateTarget.liveState[change.key];
            }
          }
        }
        if (change.prevStamp === undefined) {
          deleteStateWriteStamp(stateTarget.liveState, change.key);
        } else {
          setStateWriteStamp(
            stateTarget.liveState,
            change.key,
            change.prevStamp,
          );
        }
      }
      for (let i = stateTarget.committedStampJournal.length - 1; i >= 0; i--) {
        const change = stateTarget.committedStampJournal[i];
        if (
          getCommittedStateStamp(stateTarget.liveState, change.key) !==
          change.newStamp
        ) {
          continue;
        }
        if (change.prevStamp === undefined) {
          deleteCommittedStateStamp(stateTarget.liveState, change.key);
        } else {
          setCommittedStateStamp(
            stateTarget.liveState,
            change.key,
            change.prevStamp,
          );
        }
      }
      return;
    }
    case 'replaced': {
      session.state = stateTarget.previousSessionState;
      committedStateStamps.delete(stateTarget.replacedState);
      return;
    }
    default: {
      const exhaustive: never = stateTarget;
      throw new Error(`Unknown rollback target: ${JSON.stringify(exhaustive)}`);
    }
  }
}

interface FilterScopedDeltaParams {
  scopedDelta: Record<string, unknown>;
  prefix: string;
  liveState: Record<string, unknown> | undefined;
  sourceDelta: Record<string, unknown>;
  appliedStorageStamps: Map<string, number>;
  rejectedStorageKeys: Set<string>;
}

function filterScopedDelta({
  scopedDelta,
  prefix,
  liveState,
  sourceDelta,
  appliedStorageStamps,
  rejectedStorageKeys,
}: FilterScopedDeltaParams): void {
  for (const key of Object.keys(scopedDelta)) {
    const fullKey = prefix + key;
    const written = getDeltaWriteStamp(sourceDelta, fullKey);
    const committedStamp = liveState
      ? getCommittedStateStamp(liveState, fullKey)
      : undefined;
    if (
      written !== undefined &&
      committedStamp !== undefined &&
      committedStamp > written
    ) {
      delete scopedDelta[key];
      rejectedStorageKeys.add(fullKey);
      continue;
    }
    appliedStorageStamps.set(fullKey, written ?? allocateStateWriteStamp());
  }
}

/**
 * Options for configuring {@link DatabaseSessionService}.
 */
export interface DatabaseSessionServiceOptions extends MikroDBOptions {
  /**
   * How to handle stale sessions in {@link DatabaseSessionService.appendEvent}.
   *
   * - `'reject'` (default): throws a {@link StaleSessionError} without persisting changes.
   * - `'reload'`: reloads stored events and state into the session object after writing.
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

function isSqliteOrm(orm: MikroORMClass): boolean {
  if (
    typeof orm.driver?.getPlatform !== 'function' ||
    typeof orm.driver?.getConnection !== 'function'
  ) {
    return false;
  }
  const schemaHelper = orm.driver.getPlatform()?.getSchemaHelper?.();
  return (
    hasEnableForeignKeysSql(schemaHelper) &&
    schemaHelper
      .enableForeignKeysSQL()
      .toLowerCase()
      .includes('pragma foreign_keys = on')
  );
}

/**
 * Belt-and-braces pragma check on the active connection after schema
 * initialization, complementing MikroORM's connect-time pragma for custom
 * SQLite dialects.
 */
async function ensureSqliteForeignKeys(orm: MikroORMClass): Promise<void> {
  if (isSqliteOrm(orm)) {
    await orm.driver.getConnection().execute(SQLITE_FOREIGN_KEYS_PRAGMA);
  }
}

/**
 * Checks whether SQLite's implicit `rowid` column is available on the `events`
 * table so same-millisecond events can break ties in exact append order without
 * altering the v1 database schema.
 */
async function supportsSqliteEventRowId(orm: MikroORMClass): Promise<boolean> {
  if (!isSqliteOrm(orm)) {
    return false;
  }
  try {
    const eventMeta = orm.getMetadata().find(StorageEvent);
    const tableName = eventMeta?.tableName ?? 'events';
    const schemaName = eventMeta?.schema ?? orm.config.get('schema');
    const platform = orm.driver.getPlatform();
    const qualifiedTable = schemaName
      ? `${platform.quoteIdentifier(schemaName)}.${platform.quoteIdentifier(tableName)}`
      : platform.quoteIdentifier(tableName);
    await orm.driver
      .getConnection()
      .execute(`SELECT rowid FROM ${qualifiedTable} LIMIT 0`);
    return true;
  } catch {
    return false;
  }
}

/**
 * A session service that uses a SQL database for storage via MikroORM.
 */
export class DatabaseSessionService extends BaseSessionService {
  private orm?: MikroORMClass;
  private initialized = false;
  private useSqliteRowIdOrder = false;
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
    this.useSqliteRowIdOrder = await supportsSqliteEventRowId(orm);
    await validateDatabaseSchemaVersion(orm);
    this.initialized = true;
  }

  /**
   * Builds a deterministic `orderBy` for `StorageEvent` queries.
   *
   * On SQLite tables with `rowid`, ties on `timestamp` break by `rowid` so
   * same-millisecond events reload in append order. On other SQL dialects,
   * ties break deterministically by `id` while preserving v1 schema
   * compatibility.
   */
  private getEventOrderBy(
    direction: 'ASC' | 'DESC',
  ): OrderDefinition<StorageEventEntity> {
    if (this.useSqliteRowIdOrder) {
      return [
        {timestamp: direction},
        {
          [raw((alias) => `${alias}.rowid`)]: direction,
        } as QueryOrderMap<StorageEventEntity>,
      ];
    }
    return {timestamp: direction, id: direction};
  }

  async createSession({
    appName,
    userId,
    state,
    sessionId,
  }: CreateSessionRequest): Promise<Session> {
    await this.init();
    const em = this.orm!.em.fork();

    const id = sessionId || newId();
    const now = new Date();
    const existing = await em.findOne(StorageSession, {
      id,
      appName,
      userId,
    });
    if (existing) {
      throw new Error(`Session with id ${id} already exists.`);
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
      appDelta: appStateDelta,
      userDelta: userStateDelta,
      sessionDelta: sessionState,
    } = extractStateDeltas(cleanedState);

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

    await em.flush();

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
      orderBy: this.getEventOrderBy('DESC'),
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
      events: storageEvents.map((se) => se.eventData),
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
      storageSessions = await em.find(StorageSession, where, {
        orderBy,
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

  override async appendEvent({
    session,
    event,
  }: AppendEventRequest): Promise<Event> {
    await this.init();
    const em = this.orm!.em.fork();

    if (event.partial) {
      return event;
    }

    const stateDelta = event.actions?.stateDelta;
    const trimmedEvent = stripUnsafeStorageDelta(trimTempDeltaState(event));
    let sessionWasStale = false;
    let rollbackSnapshot: SessionRollbackSnapshot | undefined;

    try {
      await em.transactional(async (txEm) => {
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

        // Capture liveState after acquiring PESSIMISTIC_WRITE so concurrent
        // appendEvent calls on a replaced non-extensible session.state observe
        // the preceding transaction's committed state and stamps. Delay building
        // `rollbackSnapshot` until after `await txEm.flush()` so staleness and
        // DB write errors never touch `session.state` or `stateStamps`.
        const liveState = isPlainStateRecord(session.state)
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
              this.getEventOrderBy('DESC'),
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
          if (
            await sessionMatchesStorageRevision(
              txEm,
              session,
              false,
              this.getEventOrderBy('DESC'),
            )
          ) {
            effectiveLastUpdateTime = storageUpdateTime;
          } else {
            isStale = true;
          }
        }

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

        const appliedStorageStamps = new Map<string, number>();
        const rejectedStorageKeys = new Set<string>();
        const trimmedDelta = trimmedEvent.actions?.stateDelta;

        if (trimmedDelta) {
          const {appDelta, userDelta, sessionDelta} =
            extractStateDeltas(trimmedDelta);

          filterScopedDelta({
            scopedDelta: appDelta,
            prefix: State.APP_PREFIX,
            liveState,
            sourceDelta: trimmedDelta,
            appliedStorageStamps,
            rejectedStorageKeys,
          });
          filterScopedDelta({
            scopedDelta: userDelta,
            prefix: State.USER_PREFIX,
            liveState,
            sourceDelta: trimmedDelta,
            appliedStorageStamps,
            rejectedStorageKeys,
          });
          filterScopedDelta({
            scopedDelta: sessionDelta,
            prefix: '',
            liveState,
            sourceDelta: trimmedDelta,
            appliedStorageStamps,
            rejectedStorageKeys,
          });

          if (Object.keys(appDelta).length > 0) {
            appStateModel.state = mergeStateMaps(appStateModel.state, appDelta);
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
          id: trimmedEvent.id,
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
            eventData: omitUndefinedFields(trimmedEvent),
            timestamp: new Date(trimmedEvent.timestamp),
          });
        } else {
          const newStorageEvent = txEm.create(StorageEvent, {
            id: trimmedEvent.id,
            session: storageSession,
            invocationId: trimmedEvent.invocationId,
            timestamp: new Date(trimmedEvent.timestamp),
            eventData: trimmedEvent,
          });
          txEm.persist(newStorageEvent);
        }

        storageSession.updateTime = new Date(event.timestamp);

        // `em.transactional` owns the single commit for this block, so every
        // mutation has to be staged before the callback returns. MikroORM v7 no
        // longer picks up scalar and JSON mutations on its own either, so the
        // three models edited above are persisted explicitly. Flush before
        // updating the in-memory `session` and stamp WeakMaps so flush failures
        // never leave dirty in-memory state, and rely on `rollbackSnapshot` to
        // restore values, stamps, and metadata if COMMIT fails after return.
        // Recording committed stamps inside the transaction keeps them visible
        // as soon as the transaction lock releases.
        txEm.persist([appStateModel, userStateModel, storageSession]);
        await txEm.flush();

        const newMergedState = mergeStates(
          asPlainStateRecord(appStateModel.state),
          asPlainStateRecord(userStateModel.state),
          asPlainStateRecord(storageSession.state),
        );
        const appliedLiveKeyStamps = new Map<string, number>();
        if (isPlainStateRecord(trimmedDelta)) {
          for (const key of Object.keys(trimmedDelta)) {
            if (rejectedStorageKeys.has(key)) {
              continue;
            }
            const written = getDeltaWriteStamp(trimmedDelta, key);
            if (written === undefined) {
              const storageStamp = appliedStorageStamps.get(key);
              if (storageStamp !== undefined) {
                const currentStamp = liveState
                  ? getStateWriteStamp(liveState, key)
                  : undefined;
                const nextStamp =
                  currentStamp !== undefined && currentStamp > storageStamp
                    ? allocateStateWriteStamp()
                    : storageStamp;
                appliedStorageStamps.set(key, nextStamp);
                appliedLiveKeyStamps.set(key, nextStamp);
              }
            } else {
              const currentStamp = liveState
                ? getStateWriteStamp(liveState, key)
                : undefined;
              if (currentStamp === undefined || written >= currentStamp) {
                appliedLiveKeyStamps.set(key, written);
              }
            }
          }
        }
        // temp: keys are never stored, but stay in the in-memory session for the
        // rest of the invocation: carry over earlier ones, then this event's
        if (liveState) {
          for (const [key, value] of Object.entries(liveState)) {
            if (key.startsWith(State.TEMP_PREFIX)) {
              defineStateProperty(newMergedState, key, value);
            }
          }
        }
        if (isPlainStateRecord(stateDelta)) {
          for (const [key, value] of Object.entries(stateDelta)) {
            if (!key.startsWith(State.TEMP_PREFIX)) {
              continue;
            }
            const written = getDeltaWriteStamp(stateDelta, key);
            const currentStamp = liveState
              ? getStateWriteStamp(liveState, key)
              : undefined;
            if (
              written === undefined ||
              currentStamp === undefined ||
              written >= currentStamp
            ) {
              defineStateProperty(newMergedState, key, value);
              appliedLiveKeyStamps.set(
                key,
                written ?? allocateStateWriteStamp(),
              );
            }
          }
        }

        const previousEvents = [...session.events];
        const previousLastUpdateTime = session.lastUpdateTime;
        if (liveState && Object.isExtensible(liveState)) {
          const liveStateJournal = applyExtensibleLiveStateUpdates({
            liveState,
            newMergedState,
            appliedLiveKeyStamps,
          });
          const committedStampJournal = recordCommittedStateStamps(
            liveState,
            appliedStorageStamps,
          );
          rollbackSnapshot = {
            session,
            previousEvents,
            previousLastUpdateTime,
            previousRev: rev,
            stateTarget: {
              kind: 'extensible',
              liveState,
              liveStateJournal,
              committedStampJournal,
            },
          };
        } else {
          rollbackSnapshot = {
            session,
            previousEvents,
            previousLastUpdateTime,
            previousRev: rev,
            stateTarget: {
              kind: 'replaced',
              previousSessionState: session.state,
              replacedState: newMergedState,
            },
          };
          for (const [key, stamp] of appliedLiveKeyStamps) {
            setStateWriteStamp(newMergedState, key, stamp);
          }
          if (liveState) {
            for (const [key, value] of Object.entries(liveState)) {
              if (appliedLiveKeyStamps.has(key)) {
                continue;
              }
              if (hasUncommittedStateWrite(liveState, key)) {
                defineStateProperty(newMergedState, key, value);
                carryStateWriteStamp(liveState, newMergedState, key);
              } else if (Object.hasOwn(newMergedState, key)) {
                carryStateWriteStamp(liveState, newMergedState, key);
              }
            }
          }
          const existingCommittedStamps = liveState
            ? committedStateStamps.get(liveState)
            : undefined;
          if (existingCommittedStamps) {
            recordCommittedStateStamps(newMergedState, existingCommittedStamps);
          }
          recordCommittedStateStamps(newMergedState, appliedStorageStamps);
          session.state = newMergedState;
        }

        const isNewEvent = existingEventCount === 0;
        upsertSessionEvent(session, event);
        session.lastUpdateTime = storageSession.updateTime.getTime();

        let nextTotalEventCount: number | undefined;
        if (!callerMutatedLastUpdateTime && !isStale) {
          if (rev?.totalEventCount !== undefined) {
            nextTotalEventCount = rev.totalEventCount + (isNewEvent ? 1 : 0);
          } else if (rev?.eventsComplete === true) {
            nextTotalEventCount = session.events.length;
          }
        }

        setStorageRevisionMarker(session, {
          marker: storageSession.updateTime.toISOString(),
          recordedLastUpdateTime: session.lastUpdateTime,
          unverifiedWrite: true,
          eventsComplete:
            !callerMutatedLastUpdateTime &&
            rev?.eventsComplete === true &&
            !isStale,
          totalEventCount: nextTotalEventCount,
        });
      });
    } catch (e: unknown) {
      if (rollbackSnapshot) {
        restoreSessionSnapshot(rollbackSnapshot);
      }
      throw e;
    }

    if (sessionWasStale) {
      try {
        const storageEvents = await em.find(
          StorageEvent,
          {
            appName: session.appName,
            userId: session.userId,
            sessionId: session.id,
          },
          {orderBy: this.getEventOrderBy('ASC')},
        );
        session.events = storageEvents.map((se) => se.eventData);
        upsertSessionEvent(session, event);
        const lastRev = getStorageRevisionMarker(session);
        if (lastRev) {
          setStorageRevisionMarker(session, {
            ...lastRev,
            eventsComplete: true,
            totalEventCount: session.events.length,
          });
        }
      } catch (e) {
        const message = e instanceof Error ? e.message : String(e);
        logger.warn(
          `Failed to reload events for stale session ${session.id} after ` +
            `appendEvent; the event was persisted but session.events may be ` +
            `missing concurrent appends: ${message}`,
        );
      }
    }

    return event;
  }
}
