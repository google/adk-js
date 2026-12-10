/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {cloneDeep} from 'lodash-es';

import {Event} from '../events/event.js';

import {defineStateProperty} from './internal_state.js';
import {CompositeSessionKey, Session} from './session.js';
import {State} from './state.js';
import {carryDeltaStamps, shouldApplyDeltaWrite} from './state_write_order.js';

/**
 * The configuration of getting a session.
 */
export interface GetSessionConfig {
  /** The number of recent events to retrieve. */
  numRecentEvents?: number;
  /** Retrieve events after this timestamp. */
  afterTimestamp?: number;
}

/**
 * The parameters for `createSession`.
 */
export interface CreateSessionRequest {
  /** The name of the application. */
  appName: string;
  /** The ID of the user. */
  userId: string;
  /** The initial state of the session. */
  state?: Record<string, unknown>;
  /** The ID of the session. A new ID will be generated if not provided. */
  sessionId?: string;
}

/**
 * The parameters for `getSession`.
 */
export interface GetSessionRequest extends CompositeSessionKey {
  /** The configurations for getting the session. */
  config?: GetSessionConfig;
}

/**
 * The parameters for `listSessions`.
 */
export interface ListSessionsRequest {
  /** The name of the application. */
  appName: string;
  /** The ID of the user. Sessions of every user are listed if omitted. */
  userId?: string;
  /** Maximum number of sessions to return. */
  limit?: number;
  /** Zero-based index of the first session to return. Ignored if `page` is set. */
  offset?: number;
  /** 1-based page number. Requires `limit`. Takes precedence over `offset`. */
  page?: number;
  /** Sort direction by last update time. No ordering is applied if omitted. */
  order?: 'asc' | 'desc';
}

/**
 * The parameters for `deleteSession`.
 */
export type DeleteSessionRequest = CompositeSessionKey;

/**
 * The parameters for `appendEvent`.
 */
export interface AppendEventRequest {
  /** The session to append the event to. */
  session: Session;
  /** The event to append. */
  event: Event;
}

/**
 * The response of listing sessions.
 *
 * The events and states are not set within each Session object.
 * When no pagination params were requested, `page` is 1, `limit` equals
 * `totalItems`, and `totalPages` is 1 (or 0 when there are no sessions).
 */
export interface ListSessionsResponse {
  /** A list of sessions. */
  sessions: Session[];
  /** Current page number (1-based). */
  page: number;
  /** Page size used. Equals `totalItems` when no limit was requested. */
  limit: number;
  /** Total number of sessions matching the request. */
  totalItems: number;
  /** Total number of pages. */
  totalPages: number;
}

/**
 * Base class for session services.
 *
 * The service provides a set of methods for managing sessions and events.
 */
// TODO - b/425992518: can held session internally to make the API simpler.
export abstract class BaseSessionService {
  /**
   * Creates a new session.
   *
   * @param request The request to create a session.
   * @return A promise that resolves to the newly created session instance.
   */
  abstract createSession(request: CreateSessionRequest): Promise<Session>;

  /**
   * Gets a session.
   *
   * @param request The request to get a session.
   * @return A promise that resolves to the session instance or undefined if not
   *     found.
   */
  abstract getSession(request: GetSessionRequest): Promise<Session | undefined>;

  /**
   * Gets a session or creates one if it doesn't exist.
   *
   * @param request The request to get or create a session.
   * @return A promise that resolves to the session instance.
   */
  async getOrCreateSession(request: CreateSessionRequest): Promise<Session> {
    if (!request.sessionId) {
      return this.createSession(request);
    }
    const session = await this.getSession({
      appName: request.appName,
      userId: request.userId,
      sessionId: request.sessionId,
    });
    if (session) {
      return session;
    }
    return this.createSession(request);
  }

  /**
   * Lists sessions for a user.
   *
   * @param request The request to list sessions.
   * @return A promise that resolves to a list of sessions for the user.
   */
  abstract listSessions(
    request: ListSessionsRequest,
  ): Promise<ListSessionsResponse>;

  /**
   * Deletes a session.
   *
   * @param request The request to delete a session.
   * @return A promise that resolves when the session is deleted.
   */
  abstract deleteSession(request: DeleteSessionRequest): Promise<void>;

  /**
   * Appends an event to a session.
   *
   * @param request The request to append an event.
   * @return A promise that resolves to the event that was appended.
   */
  async appendEvent({session, event}: AppendEventRequest): Promise<Event> {
    if (event.partial) {
      return event;
    }

    // Trim before applying temp: keys so a failed trim never leaves temp: keys
    // in session.state, while keeping them visible for the rest of the
    // invocation as in adk-python.
    const originalStateDelta = event.actions?.stateDelta;
    event = trimTempDeltaState(event);
    this.applyTempState({
      session,
      event: eventWithStateDelta(event, originalStateDelta),
    });
    return this.commitEventToSession({session, event});
  }

  /**
   * Applies temporary (`temp:`) state delta entries to the in-memory session
   * state.
   */
  protected applyTempState(request: AppendEventRequest): void {
    this.applyStateEntries(request, (key) => key.startsWith(State.TEMP_PREFIX));
  }

  /**
   * Applies remaining state delta entries and upserts the event on the
   * in-memory session.
   */
  protected commitEventToSession({session, event}: AppendEventRequest): Event {
    this.updateSessionState({session, event});
    upsertSessionEvent(session, event);
    return event;
  }

  /**
   * Updates the session state based on the event.
   *
   * @param request The request to update the session state.
   */
  private updateSessionState(request: AppendEventRequest): void {
    this.applyStateEntries(request);
  }

  private applyStateEntries(
    {session, event}: AppendEventRequest,
    predicate?: (key: string) => boolean,
  ): void {
    if (!event.actions || !event.actions.stateDelta) {
      return;
    }
    for (const [key, value] of Object.entries(event.actions.stateDelta)) {
      if (predicate && !predicate(key)) {
        continue;
      }
      // Commits lag the writes they carry, and events arrive here in the order
      // they were streamed rather than the order their writes happened.
      // Applying an entry that a newer write already superseded would roll the
      // key back until that newer event commits in turn; skip it instead.
      if (
        !shouldApplyDeltaWrite(session.state, event.actions.stateDelta, key)
      ) {
        continue;
      }
      // On a plain object, `state['__proto__'] = value` invokes the inherited
      // `__proto__` setter instead of storing an own entry.
      // `defineStateProperty` always defines an own data property.
      defineStateProperty(session.state, key, value);
    }
  }
}

/**
 * Places `event` into `session.events`, replacing the entry with the same id
 * if one is already there and appending it otherwise.
 */
export function upsertSessionEvent(session: Session, event: Event): void {
  const index = session.events.findIndex((e) => e.id === event.id);
  if (index >= 0) {
    session.events[index] = event;
  } else {
    session.events.push(event);
  }
}

/**
 * Returns whether assigning `target[key] = value` is permitted without throwing
 * a `TypeError` due to a non-writable, getter-only, or non-extensible object.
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
 * Builds the event argument passed to `applyTempState` after
 * `trimTempDeltaState` has succeeded, restoring `stateDelta` when trimming
 * replaced `event.actions.stateDelta` in place or cloned `event`.
 */
export function eventWithStateDelta(
  event: Event,
  stateDelta: Record<string, unknown> | undefined,
): Event {
  if (stateDelta === undefined || event.actions?.stateDelta === stateDelta) {
    return event;
  }
  return {
    ...event,
    actions: {
      ...event.actions,
      stateDelta,
    },
  };
}

/**
 * Removes temporary state delta keys from the event.
 *
 * Returns `event` unchanged when `stateDelta` is already a plain object with no
 * `temp:` keys. When trimming is needed and `event.actions.stateDelta` is not
 * writable (for example on frozen actions), returns a shallow copy of the event
 * with the trimmed `stateDelta` without mutating the caller's object.
 */
export function trimTempDeltaState(event: Event): Event {
  if (!event.actions || !event.actions.stateDelta) {
    return event;
  }

  const stateDelta = event.actions.stateDelta;
  const hasTempKeys = Object.keys(stateDelta).some((key) =>
    key.startsWith(State.TEMP_PREFIX),
  );
  if (!hasTempKeys && Object.getPrototypeOf(stateDelta) === Object.prototype) {
    return event;
  }

  const filteredStateDelta: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(stateDelta)) {
    if (!key.startsWith(State.TEMP_PREFIX)) {
      defineStateProperty(filteredStateDelta, key, value);
    }
  }

  // The rebuilt map is a different object, so the write order recorded against
  // the old one has to come with it or the commit loses its ordering.
  carryDeltaStamps(stateDelta, filteredStateDelta);

  if (isPropertyWritable(event.actions, 'stateDelta')) {
    event.actions.stateDelta = filteredStateDelta;
    return event;
  }

  return {
    ...event,
    actions: {
      ...event.actions,
      stateDelta: filteredStateDelta,
    },
  };
}

/**
 * Removes temporary state keys from the state.
 *
 * Populates a plain object with `Object.defineProperty` so an own
 * `__proto__` key remains an own data property without mutating
 * `Object.prototype` or re-parenting the returned object.
 */
export function trimTempState(
  state: Record<string, unknown>,
): Record<string, unknown> {
  const filteredState: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(state)) {
    if (!key.startsWith(State.TEMP_PREFIX)) {
      defineStateProperty(filteredState, key, value);
    }
  }
  return filteredState;
}

/**
 * Merges app state, user state, and session state into a plain object.
 *
 * @param appState The application state.
 * @param userState The user state.
 * @param sessionState The session state.
 * @return The merged state object.
 */
export function mergeStates(
  appState: Record<string, unknown> = {},
  userState: Record<string, unknown> = {},
  sessionState: Record<string, unknown> = {},
): Record<string, unknown> {
  const merged: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(sessionState)) {
    defineStateProperty(merged, k, cloneDeep(v));
  }
  for (const [k, v] of Object.entries(appState)) {
    defineStateProperty(merged, State.APP_PREFIX + k, cloneDeep(v));
  }
  for (const [k, v] of Object.entries(userState)) {
    defineStateProperty(merged, State.USER_PREFIX + k, cloneDeep(v));
  }
  return merged;
}
