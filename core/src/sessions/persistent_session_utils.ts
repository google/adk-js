/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import type {Event} from '../events/event.js';
import {isJsonObject} from '../utils/json_utils.js';
import type {ListSessionsResponse} from './base_session_service.js';
import {defineStateProperty} from './internal_state.js';
import type {Session} from './session.js';
import type {ExtractedStateDelta} from './session_util.js';
import {State} from './state.js';
import {
  carryDeltaStamp,
  getDeltaWriteStamp,
  getStateWriteStamp,
  shouldApplyDeltaWrite,
} from './state_write_order.js';

/** Pagination metadata fields included in {@link ListSessionsResponse}. */
export type SessionPaginationMeta = Pick<
  ListSessionsResponse,
  'page' | 'limit' | 'totalItems' | 'totalPages'
>;

/** Parameters for computing session list pagination. */
export interface ComputePaginationParams {
  totalItems: number;
  limit?: number;
  offset?: number;
  page?: number;
}

/** Computed query offset and response metadata for `listSessions`. */
export interface ComputedSessionPagination {
  offset: number;
  meta: SessionPaginationMeta;
}

/** Parameters for filtering stale stamped keys from extracted state deltas. */
export interface FilterScopedDeltasParams {
  deltas: ExtractedStateDelta;
  liveState: Record<string, unknown> | undefined;
  sourceDelta: Record<string, unknown>;
  rejectedStorageKeys: Set<string>;
}

/** Parameters for applying committed event state updates to an in-memory session. */
export interface ApplyPostCommitStateUpdatesParams {
  session: Session;
  tempDelta: Record<string, unknown> | undefined;
  trimmedDelta: Record<string, unknown> | undefined;
  entryWriteClock: number;
  rejectedStorageKeys: ReadonlySet<string>;
  reloadedStorageState?: Record<string, unknown>;
}

/**
 * Tracks the newest write-order stamp already applied by `appendEvent`
 * (committed storage keys and applied `temp:` keys) per `(state, key)` so
 * stale-session reloads and queued appends can distinguish committed/applied
 * writes from newer uncommitted `State.set` writes.
 */
const committedStateStamps = new WeakMap<object, Map<string, number>>();

/**
 * Tracks the highest `writeClock` value observed at `appendEvent` entry when
 * an unstamped commit preserved a newer concurrent `State.set` write on
 * `(state, key)`. Any stamped write with `written <= bound` predated that
 * committed unstamped write and is rejected by `filterScopedDeltas`, while the
 * concurrent write (`written > bound`) remains uncommitted and eligible to
 * commit.
 */
const supersededStateStamps = new WeakMap<object, Map<string, number>>();

const sessionAppendLocks = new WeakMap<Session, Promise<void>>();

/** Creates a null-prototype state record safe against prototype pollution. */
export function createEmptyStateMap(): Record<string, unknown> {
  return Object.create(null);
}

function isUnsafeStorageKey(key: string): boolean {
  return (
    key === '__proto__' ||
    key === `${State.APP_PREFIX}__proto__` ||
    key === `${State.USER_PREFIX}__proto__`
  );
}

/**
 * Returns whether assigning `target[key]` will succeed without throwing in
 * strict mode.
 */
export function isPropertyWritable(target: object, key: string): boolean {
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
export function prepareEventForStorage(event: Event): Event {
  const stateDelta = event.actions?.stateDelta;
  if (!isJsonObject(stateDelta)) {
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

/**
 * Serializes in-process `appendEvent` calls on the same `Session` handle so
 * `session.lastUpdateTime`, revision markers, and committed state stamps
 * publish before the next append reads storage.
 */
export async function withSessionAppendLock<T>(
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

/**
 * Extracts `temp:` keys from an event's raw `stateDelta` while preserving
 * their write-order stamps for post-commit in-memory application.
 */
export function extractTempDelta(
  rawStateDelta: unknown,
): Record<string, unknown> | undefined {
  if (!isJsonObject(rawStateDelta)) {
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

/**
 * Drops superseded stamped keys from extracted `app`, `user`, and `session`
 * deltas and records the dropped full keys in `rejectedStorageKeys`.
 */
export function filterScopedDeltas({
  deltas,
  liveState,
  sourceDelta,
  rejectedStorageKeys,
}: FilterScopedDeltasParams): void {
  filterScopedDelta(
    deltas.app,
    State.APP_PREFIX,
    liveState,
    sourceDelta,
    rejectedStorageKeys,
  );
  filterScopedDelta(
    deltas.user,
    State.USER_PREFIX,
    liveState,
    sourceDelta,
    rejectedStorageKeys,
  );
  filterScopedDelta(
    deltas.session,
    '',
    liveState,
    sourceDelta,
    rejectedStorageKeys,
  );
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

/**
 * Applies committed `temp:` and storage state deltas (and optional reloaded
 * storage state) to `session.state` while preserving newer concurrent writes.
 */
export function applyPostCommitStateUpdates({
  session,
  tempDelta,
  trimmedDelta,
  entryWriteClock,
  rejectedStorageKeys,
  reloadedStorageState,
}: ApplyPostCommitStateUpdatesParams): void {
  if (!isJsonObject(session.state)) {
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

/**
 * Computes effective SQL offset and {@link ListSessionsResponse} pagination
 * metadata from `totalItems` and optional `limit`, `offset`, and `page`.
 */
export function computePagination({
  totalItems,
  limit,
  offset,
  page,
}: ComputePaginationParams): ComputedSessionPagination {
  if (limit === undefined) {
    return {
      offset: offset ?? 0,
      meta: {
        page: 1,
        limit: totalItems,
        totalItems,
        totalPages: totalItems === 0 ? 0 : 1,
      },
    };
  }

  const totalPages = limit <= 0 ? 0 : Math.ceil(totalItems / limit);
  const effectiveOffset =
    page !== undefined ? (page - 1) * limit : (offset ?? 0);
  const effectivePage =
    page !== undefined
      ? page
      : limit <= 0
        ? 1
        : Math.floor(effectiveOffset / limit) + 1;

  return {
    offset: effectiveOffset,
    meta: {
      page: effectivePage,
      limit,
      totalItems,
      totalPages,
    },
  };
}
