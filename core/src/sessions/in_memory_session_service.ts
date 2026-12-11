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
} from './base_session_service.js';
import {withoutInternalState} from './internal_state.js';
import {createSession, Session} from './session.js';
import {State} from './state.js';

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
    const id = sessionId?.trim() || newId();
    if (this.sessions[appName]?.[userId]?.[id]) {
      throw new AlreadyExistsError(`Session with id ${id} already exists.`);
    }

    const cleanedState = withoutInternalState(state);
    const sessionState: Record<string, unknown> = Object.create(null);
    for (const [key, value] of Object.entries(cleanedState ?? {})) {
      if (key.startsWith(State.APP_PREFIX)) {
        this.appState[appName] ??= Object.create(null);
        this.appState[appName][key.slice(State.APP_PREFIX.length)] = value;
      } else if (key.startsWith(State.USER_PREFIX)) {
        this.userState[appName] ??= Object.create(null);
        this.userState[appName][userId] ??= Object.create(null);
        this.userState[appName][userId][key.slice(State.USER_PREFIX.length)] =
          value;
      } else if (!key.startsWith(State.TEMP_PREFIX)) {
        sessionState[key] = value;
      }
    }
    const session = createSession({
      id,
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
    sessionId = sessionId.trim();
    if (
      !this.sessions[appName] ||
      !this.sessions[appName][userId] ||
      !this.sessions[appName][userId][sessionId]
    ) {
      return Promise.resolve(undefined);
    }

    const session: Session = this.sessions[appName][userId][sessionId];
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
    const session = await this.getSession({appName, userId, sessionId});

    if (!session) {
      return;
    }

    delete this.sessions[appName][userId][session.id];
  }

  override async appendEvent({
    session,
    event,
  }: AppendEventRequest): Promise<Event> {
    await super.appendEvent({session, event});
    session.lastUpdateTime = event.timestamp;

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

    if (!this.sessions[appName][userId][sessionId]) {
      warning(`sessionId ${sessionId} not in sessions[appName][userId]`);
      return event;
    }

    if (event.actions && event.actions.stateDelta) {
      for (const key of Object.keys(event.actions.stateDelta)) {
        if (key.startsWith(State.APP_PREFIX)) {
          this.appState[appName] =
            this.appState[appName] || Object.create(null);
          this.appState[appName][key.replace(State.APP_PREFIX, '')] =
            event.actions.stateDelta[key];
        }

        if (key.startsWith(State.USER_PREFIX)) {
          this.userState[appName] =
            this.userState[appName] || Object.create(null);
          this.userState[appName][userId] =
            this.userState[appName][userId] || Object.create(null);
          this.userState[appName][userId][key.replace(State.USER_PREFIX, '')] =
            event.actions.stateDelta[key];
        }
      }
    }

    const storageSession: Session = this.sessions[appName][userId][sessionId];
    await super.appendEvent({session: storageSession, event});

    storageSession.lastUpdateTime = event.timestamp;

    return event;
  }
}
