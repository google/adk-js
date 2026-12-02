/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import type {Event, Session} from '@google/adk';
import {InputValidationError} from '@google/adk';
import {Content, createUserContent} from '@google/genai';

import {
  validateArtifactNameSegment,
  validateRequestPathSegment,
} from './path_validation_utils.js';

function hasControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) {
      return true;
    }
  }
  return false;
}

function stripTrailingSlashes(value: string): string {
  let end = value.length;
  while (end > 0 && value.charCodeAt(end - 1) === 0x2f /* '/' */) {
    end--;
  }
  return end === value.length ? value : value.slice(0, end);
}

function validateBackendUrl(backendUrl: unknown): string {
  if (typeof backendUrl !== 'string' || backendUrl.trim().length === 0) {
    throw new InputValidationError(
      'backendUrl must be a non-empty http or https URL.',
    );
  }
  if (hasControlChar(backendUrl)) {
    throw new InputValidationError(
      'backendUrl must not contain control characters.',
    );
  }
  if (backendUrl.includes('\\')) {
    throw new InputValidationError('backendUrl must not contain backslashes.');
  }
  let parsed: URL;
  try {
    parsed = new URL(backendUrl);
  } catch {
    throw new InputValidationError(
      'backendUrl must be a valid http or https URL.',
    );
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new InputValidationError(
      'backendUrl must use the http: or https: protocol.',
    );
  }
  if (parsed.username !== '' || parsed.password !== '') {
    throw new InputValidationError(
      'backendUrl must not contain embedded credentials.',
    );
  }
  if (
    parsed.search !== '' ||
    parsed.hash !== '' ||
    parsed.href.includes('?') ||
    parsed.href.includes('#')
  ) {
    throw new InputValidationError(
      'backendUrl must not include a query string or fragment.',
    );
  }
  return stripTrailingSlashes(parsed.href);
}

function encodePathSegment(value: string, fieldName: string): string {
  validateRequestPathSegment(value, fieldName);
  return encodeURIComponent(value);
}

function encodeArtifactName(value: string): string {
  validateArtifactNameSegment(value, 'artifactName');
  return encodeURIComponent(value);
}

function validateArtifactVersion(version: number): string {
  if (
    typeof version !== 'number' ||
    !Number.isSafeInteger(version) ||
    version < 0
  ) {
    throw new InputValidationError(
      'version must be a non-negative safe integer.',
    );
  }
  return encodeURIComponent(String(version));
}

/**
 * ADK web client config interface.
 */
export interface AdkApiClientConfig {
  backendUrl: string;
}

/**
 * Run agent request interface.
 *
 * Mirrors the body accepted by the ADK API server's `POST /run` and
 * `POST /run_sse`; omitted optional fields are dropped from the JSON body.
 */
export interface RunAgentRequest {
  appName: string;
  userId: string;
  sessionId: string;
  /**
   * New turn content. Required: the server runs the agent only when a new
   * message is present, so a request without one returns an empty stream.
   */
  newMessage: Content | string;
  /** Whether to stream partial events. Defaults to non-streaming server-side. */
  streaming?: boolean;
  /** State delta to apply before the run. Omit to apply none. */
  stateDelta?: Record<string, unknown>;
}

/**
 * ADK web client class.
 */
export class AdkApiClient {
  private readonly backendUrl: string;

  constructor(config: AdkApiClientConfig) {
    this.backendUrl = validateBackendUrl(config?.backendUrl);
  }

  async listApps(): Promise<string[]> {
    return this.fetch<string[]>(`${this.backendUrl}/list-apps`);
  }

  async getSession(params: {
    appName: string;
    userId: string;
    sessionId: string;
  }): Promise<Session> {
    const appName = encodePathSegment(params.appName, 'appName');
    const userId = encodePathSegment(params.userId, 'userId');
    const sessionId = encodePathSegment(params.sessionId, 'sessionId');
    return this.fetch<Session>(
      `${this.backendUrl}/apps/${appName}/users/${userId}/sessions/${sessionId}`,
      {
        method: 'GET',
        headers: {
          'Content-Type': 'application/json',
        },
      },
    );
  }

  async createSession(params: {
    appName: string;
    userId: string;
    sessionId?: string;
    state?: Record<string, unknown>;
    events?: Event[];
  }): Promise<Session> {
    const appName = encodePathSegment(params.appName, 'appName');
    const userId = encodePathSegment(params.userId, 'userId');
    let url = `${this.backendUrl}/apps/${appName}/users/${userId}/sessions`;
    if (params.sessionId !== undefined) {
      url += `/${encodePathSegment(params.sessionId, 'sessionId')}`;
    }
    return this.fetch<Session>(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        state: params.state,
        ...(params.events !== undefined ? {events: params.events} : {}),
      }),
    });
  }

  async deleteSession(params: {
    appName: string;
    userId: string;
    sessionId: string;
  }): Promise<void> {
    const appName = encodePathSegment(params.appName, 'appName');
    const userId = encodePathSegment(params.userId, 'userId');
    const sessionId = encodePathSegment(params.sessionId, 'sessionId');
    return this.fetch<void>(
      `${this.backendUrl}/apps/${appName}/users/${userId}/sessions/${sessionId}`,
      {
        method: 'DELETE',
        headers: {
          'Content-Type': 'application/json',
        },
      },
    );
  }

  async listAllSessions(params: {userId: string}): Promise<Session[]> {
    validateRequestPathSegment(params.userId, 'userId');
    const apps = await this.listApps();

    return Promise.all(
      apps.map((appName) =>
        this.listSessions({appName, userId: params.userId}),
      ),
    ).then((sessions) => sessions.flat());
  }

  async listSessions(params: {
    appName: string;
    userId: string;
  }): Promise<Session[]> {
    const appName = encodePathSegment(params.appName, 'appName');
    const userId = encodePathSegment(params.userId, 'userId');
    const sessions = await this.fetch<Session[] | {sessions: Session[]}>(
      `${this.backendUrl}/apps/${appName}/users/${userId}/sessions`,
      {
        method: 'GET',
        headers: {
          'Content-Type': 'application/json',
        },
      },
    );

    if ('sessions' in sessions) {
      return sessions.sessions;
    }

    return sessions;
  }

  async *runAsync(
    params: RunAgentRequest,
  ): AsyncGenerator<Event, void, undefined> {
    validateRequestPathSegment(params.appName, 'appName');
    validateRequestPathSegment(params.userId, 'userId');
    validateRequestPathSegment(params.sessionId, 'sessionId');
    const response = await fetch(`${this.backendUrl}/run_sse`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        appName: params.appName,
        userId: params.userId,
        sessionId: params.sessionId,
        streaming: params.streaming,
        stateDelta: params.stateDelta,
        newMessage:
          typeof params.newMessage === 'string'
            ? createUserContent(params.newMessage)
            : params.newMessage,
      }),
    });

    if (!response.ok) {
      const error = await response.json();
      throw new Error(
        error.error || `Request failed with status ${response.status}`,
      );
    }

    if (!response.body) {
      return;
    }

    const reader = response.body.getReader();
    const decoder = new TextDecoder();

    let buffer = '';
    while (true) {
      const {done, value} = await reader.read();
      if (done) {
        break;
      }

      buffer += decoder.decode(value, {stream: true});
      const lines = buffer.split('\n\n');
      buffer = lines.pop() ?? ''; // The last part might be incomplete.

      for (const line of lines) {
        if (line.startsWith('data: ')) {
          const data = JSON.parse(line.substring('data: '.length));

          if ((data as {error: string}).error) {
            throw new Error((data as {error: string}).error);
          }

          yield data as Event;
        }
      }
    }
  }

  async listArtifacts(params: {
    appName: string;
    userId: string;
    sessionId: string;
  }): Promise<Array<{filename: string}>> {
    const appName = encodePathSegment(params.appName, 'appName');
    const userId = encodePathSegment(params.userId, 'userId');
    const sessionId = encodePathSegment(params.sessionId, 'sessionId');
    return this.fetch<Array<{filename: string}>>(
      `${this.backendUrl}/apps/${appName}/users/${userId}/sessions/${sessionId}/artifacts`,
      {
        method: 'GET',
        headers: {
          'Content-Type': 'application/json',
        },
      },
    );
  }

  async loadArtifact(params: {
    appName: string;
    userId: string;
    sessionId: string;
    artifactName: string;
    version?: number;
  }): Promise<unknown> {
    const appName = encodePathSegment(params.appName, 'appName');
    const userId = encodePathSegment(params.userId, 'userId');
    const sessionId = encodePathSegment(params.sessionId, 'sessionId');
    const artifactName = encodeArtifactName(params.artifactName);
    let url = `${this.backendUrl}/apps/${appName}/users/${userId}/sessions/${sessionId}/artifacts/${artifactName}`;
    if (params.version !== undefined) {
      url += `/versions/${validateArtifactVersion(params.version)}`;
    }
    return this.fetch<unknown>(url, {
      method: 'GET',
      headers: {
        'Content-Type': 'application/json',
      },
    });
  }

  async listArtifactVersions(params: {
    appName: string;
    userId: string;
    sessionId: string;
    artifactName: string;
  }): Promise<number[]> {
    const appName = encodePathSegment(params.appName, 'appName');
    const userId = encodePathSegment(params.userId, 'userId');
    const sessionId = encodePathSegment(params.sessionId, 'sessionId');
    const artifactName = encodeArtifactName(params.artifactName);
    const url = `${this.backendUrl}/apps/${appName}/users/${userId}/sessions/${sessionId}/artifacts/${artifactName}/versions`;
    return this.fetch<number[]>(url, {
      method: 'GET',
      headers: {
        'Content-Type': 'application/json',
      },
    });
  }

  async deleteArtifact(params: {
    appName: string;
    userId: string;
    sessionId: string;
    artifactName: string;
  }): Promise<void> {
    const appName = encodePathSegment(params.appName, 'appName');
    const userId = encodePathSegment(params.userId, 'userId');
    const sessionId = encodePathSegment(params.sessionId, 'sessionId');
    const artifactName = encodeArtifactName(params.artifactName);
    const url = `${this.backendUrl}/apps/${appName}/users/${userId}/sessions/${sessionId}/artifacts/${artifactName}`;
    return this.fetch<void>(url, {
      method: 'DELETE',
      headers: {
        'Content-Type': 'application/json',
      },
    });
  }

  private async fetch<T = unknown>(
    url: string,
    // eslint-disable-next-line no-undef
    options?: RequestInit,
  ): Promise<T> {
    const response = await fetch(url, options);

    if (!response.ok) {
      let error;
      try {
        error = await response.json();
      } catch (_e: unknown) {
        // Body is not json or empty
      }
      throw new Error(
        error?.error ?? `Request failed with status ${response.status}`,
      );
    }

    return response.json();
  }
}
