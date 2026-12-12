/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */
import {cloneDeep} from 'lodash-es';

import {AlreadyExistsError} from '../errors/already_exists_error.js';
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
import {extractStateDelta} from './session_util.js';
import {State} from './state.js';
import {shouldApplyDeltaWrite} from './state_write_order.js';

/**
 * Checks if the given URI is an in-memory memory service URI.
 */
export function isInMemoryConnectionString(uri?: string): boolean {
  return uri === 'memory://';
}

/**
 * An in-memory implementation of the session service.
 *
 * It is not suitable for multi-process or persistent production environments.
 * Use it for testing and development only.
 *
 * Every map below is keyed by untrusted input — `appName`, `userId`,
 * `sessionId` and state keys all arrive straight off the request path or body
 * on a dev server — so each is created with `Object.create(null)`. On an
 * ordinary `{}` literal a key of `__proto__` resolves to the inherited
 * `__proto__` accessor instead of creating an own property, so
 * `map[appName][userId] = ...` writes onto `Object.prototype` and pollutes
 * every object in the process. A null-prototype map has no such accessor, so
 * those keys become ordinary own properties.
 */
export class InMemorySessionService extends BaseSessionService {
  /**
   * A map from app name to a map from user ID to a map from session ID to
   * session.
   */
  private sessions: Record<string, Record<string, Record<string, Session>>> =
    Object.create(null);

  /**
   * A map from app name to a map from user ID to a map from key to the value.
   */
  private userState: Record<string, Record<string, Record<string, unknown>>> =
    Object.create(null);

  /**
   * A map from app name to a map from key to the value.
   */
  private appState: Record<string, Record<string, unknown>> =
    Object.create(null);

  async createSession({
    appName,
    userId,
    state,
    sessionId,
  }: CreateSessionRequest): Promise<Session> {
    const normalizedSessionId = sessionId?.trim() || undefined;
    if (
      normalizedSessionId &&
      this.sessions[appName]?.[userId]?.[normalizedSessionId]
    ) {
      throw new AlreadyExistsError(
        `Session with id ${normalizedSessionId} already exists.`,
      );
    }

    const cleanedState = withoutInternalState(state);
    const {
      app: appStateDelta,
      user: userStateDelta,
      session: sessionStateDelta,
    } = extractStateDelta(cleanedState);

    const appDeltaEntries = Object.entries(appStateDelta);
    if (appDeltaEntries.length > 0) {
      const appBucket = (this.appState[appName] ??= Object.create(null));
      for (const [key, value] of appDeltaEntries) {
        appBucket[key] = cloneDeep(value);
      }
    }

    const userDeltaEntries = Object.entries(userStateDelta);
    if (userDeltaEntries.length > 0) {
      this.userState[appName] ??= Object.create(null);
      const userBucket = (this.userState[appName][userId] ??=
        Object.create(null));
      for (const [key, value] of userDeltaEntries) {
        userBucket[key] = cloneDeep(value);
      }
    }

    const sessionState: Record<string, unknown> = Object.create(null);
    for (const [key, value] of Object.entries(sessionStateDelta)) {
      sessionState[key] = cloneDeep(value);
    }

    const session = createSession({
      // Surrounding whitespace is dropped so that a later lookup by the bare
      // id finds the session, and a blank id gets a generated one.
      id: normalizedSessionId ?? newId(),
      appName,
      userId,
      state: sessionState,
      events: [],
      lastUpdateTime: Date.now(),
    });

    if (!this.sessions[appName]) {
      this.sessions[appName] = Object.create(null);
    }
    if (!this.sessions[appName][userId]) {
      this.sessions[appName][userId] = Object.create(null);
    }

    this.sessions[appName][userId][session.id] = session;

    const copiedSession = cloneDeep(session);
    copiedSession.state = mergeStates(
      this.appState[appName],
      this.userState[appName]?.[userId],
      copiedSession.state,
    );

    return copiedSession;
  }

  async getSession({
    appName,
    userId,
    sessionId,
    config,
  }: GetSessionRequest): Promise<Session | undefined> {
    const normalizedSessionId = sessionId.trim();
    if (
      !this.sessions[appName] ||
      !this.sessions[appName][userId] ||
      !this.sessions[appName][userId][normalizedSessionId]
    ) {
      return Promise.resolve(undefined);
    }

    const session: Session =
      this.sessions[appName][userId][normalizedSessionId];
    const copiedSession = cloneDeep(session);

    if (config) {
      if (config.numRecentEvents) {
        copiedSession.events = copiedSession.events.slice(
          -config.numRecentEvents,
        );
      }
      if (config.afterTimestamp) {
        let i = copiedSession.events.length - 1;
        while (i >= 0) {
          if (copiedSession.events[i].timestamp < config.afterTimestamp) {
            break;
          }
          i--;
        }
        if (i >= 0) {
          copiedSession.events = copiedSession.events.slice(i + 1);
        }
      }
    }

    copiedSession.state = mergeStates(
      this.appState[appName],
      this.userState[appName]?.[userId],
      copiedSession.state,
    );

    return copiedSession;
  }

  listSessions({
    appName,
    userId,
    limit,
    offset,
    page,
    order,
  }: ListSessionsRequest): Promise<ListSessionsResponse> {
    const appSessions = this.sessions[appName];
    // An omitted `userId` lists every user's sessions, the same as the
    // filter-less branches in `VertexAiSessionService` and
    // `DatabaseSessionService`.
    const sessionsByUser =
      appSessions === undefined
        ? []
        : userId === undefined
          ? Object.values(appSessions)
          : appSessions[userId]
            ? [appSessions[userId]]
            : [];

    if (sessionsByUser.length === 0) {
      if (limit !== undefined) {
        const effectiveOffset =
          page !== undefined ? (page - 1) * limit : (offset ?? 0);
        const effectivePage =
          page !== undefined
            ? page
            : limit === 0
              ? 1
              : Math.floor(effectiveOffset / limit) + 1;
        return Promise.resolve({
          sessions: [],
          page: effectivePage,
          limit,
          totalItems: 0,
          totalPages: 0,
        });
      }
      return Promise.resolve({
        sessions: [],
        page: 1,
        limit: 0,
        totalItems: 0,
        totalPages: 0,
      });
    }

    const all: Session[] = sessionsByUser.flatMap((sessionsById) =>
      Object.values(sessionsById).map((session) =>
        createSession({
          id: session.id,
          appName: session.appName,
          userId: session.userId,
          state: mergeStates(
            this.appState[appName],
            this.userState[appName]?.[session.userId],
            cloneDeep(session.state),
          ),
          events: [],
          lastUpdateTime: session.lastUpdateTime,
        }),
      ),
    );

    if (order === 'asc') {
      all.sort(
        (a, b) =>
          a.lastUpdateTime - b.lastUpdateTime || a.id.localeCompare(b.id),
      );
    } else if (order === 'desc') {
      all.sort(
        (a, b) =>
          b.lastUpdateTime - a.lastUpdateTime || a.id.localeCompare(b.id),
      );
    }

    if (limit === undefined) {
      const totalItems = all.length;
      const sliced = offset ? all.slice(offset) : all;
      return Promise.resolve({
        sessions: sliced,
        page: 1,
        limit: totalItems,
        totalItems,
        totalPages: totalItems === 0 ? 0 : 1,
      });
    }

    const totalItems = all.length;
    const totalPages = limit === 0 ? 0 : Math.ceil(totalItems / limit);

    let effectiveOffset: number;
    let effectivePage: number;
    if (page !== undefined) {
      effectiveOffset = (page - 1) * limit;
      effectivePage = page;
    } else {
      effectiveOffset = offset ?? 0;
      effectivePage = limit === 0 ? 1 : Math.floor(effectiveOffset / limit) + 1;
    }

    const paginated = all.slice(effectiveOffset, effectiveOffset + limit);

    return Promise.resolve({
      sessions: paginated,
      page: effectivePage,
      limit,
      totalItems,
      totalPages,
    });
  }

  async deleteSession({
    appName,
    userId,
    sessionId,
  }: DeleteSessionRequest): Promise<void> {
    const normalizedSessionId = sessionId.trim();
    const appSessions = this.sessions[appName];
    if (!appSessions) {
      return;
    }
    const userSessions = appSessions[userId];
    if (!userSessions?.[normalizedSessionId]) {
      return;
    }

    delete userSessions[normalizedSessionId];
    if (Object.keys(userSessions).length === 0) {
      delete appSessions[userId];
      if (Object.keys(appSessions).length === 0) {
        delete this.sessions[appName];
      }
    }
  }

  override async appendEvent({
    session,
    event,
  }: AppendEventRequest): Promise<Event> {
    if (event.partial) {
      return event;
    }

    const appName = session.appName;
    const userId = session.userId;
    const sessionId = session.id;

    const warning = (message: string) => {
      logger.warn(`Failed to append event to session ${sessionId}: ${message}`);
    };

    if (!this.sessions[appName]) {
      warning(`appName ${appName} not in sessions`);
      return event;
    }

    if (!this.sessions[appName][userId]) {
      warning(`userId ${userId} not in sessions[appName]`);
      return event;
    }

    const storageSession = this.sessions[appName][userId][sessionId];
    if (!storageSession) {
      warning(`sessionId ${sessionId} not in sessions[appName][userId]`);
      return event;
    }

    this.applyTempState({session, event});
    event = trimTempDeltaState(event);
    event = this.commitEventToSession({session, event});

    session.lastUpdateTime = event.timestamp;
    upsertSessionEvent(storageSession, cloneDeep(event));
    storageSession.lastUpdateTime = event.timestamp;

    const stateDelta = event.actions?.stateDelta;
    if (stateDelta) {
      const {
        app: appStateDelta,
        user: userStateDelta,
        session: sessionStateDelta,
      } = extractStateDelta(stateDelta);

      // Track write order against the per-session map (stored in an external
      // WeakMap without adding properties to storageSession.state) so
      // cross-session app:/user: writes match DatabaseSessionService.
      for (const [key, value] of Object.entries(appStateDelta)) {
        const fullKey = State.APP_PREFIX + key;
        if (shouldApplyDeltaWrite(storageSession.state, stateDelta, fullKey)) {
          const appBucket = (this.appState[appName] ??= Object.create(null));
          appBucket[key] = cloneDeep(value);
        }
      }

      for (const [key, value] of Object.entries(userStateDelta)) {
        const fullKey = State.USER_PREFIX + key;
        if (shouldApplyDeltaWrite(storageSession.state, stateDelta, fullKey)) {
          this.userState[appName] ??= Object.create(null);
          const userBucket = (this.userState[appName][userId] ??=
            Object.create(null));
          userBucket[key] = cloneDeep(value);
        }
      }

      for (const [key, value] of Object.entries(sessionStateDelta)) {
        if (shouldApplyDeltaWrite(storageSession.state, stateDelta, key)) {
          defineStateProperty(storageSession.state, key, cloneDeep(value));
        }
      }
    }

    return event;
  }
}
