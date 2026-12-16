/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import type {Event, Session} from '@google/adk';
import {InputValidationError} from '@google/adk';
import {Content, createUserContent} from '@google/genai';

import type {ApiCreateSessionRequest} from './adk_api_server.js';
import {
  encodePathSegment,
  validateArtifactNameSegment,
  validateRequestPathSegment,
  validateServerUrl,
} from './path_validation_utils.js';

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

const HEADER_TOKEN_VALUE_RE = /^[\x21-\x7e]+$/;

/**
 * Validates and trims an optional bearer token string for HTTP `Authorization`
 * headers.
 */
export function validateAuthToken(authToken: unknown): string | undefined {
  if (authToken === undefined) {
    return undefined;
  }
  if (typeof authToken !== 'string') {
    throw new InputValidationError('authToken must be a non-empty string.');
  }
  const trimmed = authToken.trim();
  if (trimmed.length === 0) {
    throw new InputValidationError('authToken must be a non-empty string.');
  }
  if (!HEADER_TOKEN_VALUE_RE.test(trimmed)) {
    throw new InputValidationError(
      'authToken must contain only printable non-whitespace ASCII characters.',
    );
  }
  return trimmed;
}

function isHeadersInstance(
  headers: globalThis.HeadersInit,
): headers is Headers {
  return (
    typeof headers === 'object' &&
    headers !== null &&
    !Array.isArray(headers) &&
    'forEach' in headers &&
    typeof headers.forEach === 'function'
  );
}

function headerEntries(
  headers: globalThis.HeadersInit | undefined,
): Array<[string, string]> {
  if (!headers) {
    return [];
  }
  if (Array.isArray(headers)) {
    return headers.map(([name, value]) => [name, value]);
  }
  if (isHeadersInstance(headers)) {
    const entries: Array<[string, string]> = [];
    headers.forEach((value, name) => {
      entries.push([name, value]);
    });
    return entries;
  }
  return Object.entries(headers);
}

/**
 * Returns a plain header object combining `headers` with an
 * `Authorization: Bearer` credential, removing any existing `Authorization`
 * entry case-insensitively without mutating the input.
 */
export function mergeAuthHeaders(
  headers: globalThis.HeadersInit | undefined,
  authToken: string,
): Record<string, string> {
  const otherHeaders = new Headers();
  const originalNames = new Map<string, string>();

  for (const [name, value] of headerEntries(headers)) {
    const lowerName = name.toLowerCase();
    if (lowerName === 'authorization') {
      continue;
    }
    if (!originalNames.has(lowerName)) {
      originalNames.set(lowerName, name);
    }
    otherHeaders.append(name, value);
  }

  const mergedEntries = new Map<string, string>();
  otherHeaders.forEach((value, lowerName) => {
    mergedEntries.set(originalNames.get(lowerName) ?? lowerName, value);
  });
  mergedEntries.set('Authorization', `Bearer ${authToken}`);

  return Object.fromEntries(mergedEntries);
}

/**
 * ADK web client config interface.
 */
export interface AdkApiClientConfig {
  backendUrl: string;
  /**
   * Optional bearer token attached as `Authorization: Bearer <token>` on all
   * HTTP and SSE requests sent by {@link AdkApiClient}.
   */
  authToken?: string;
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
   * New turn content. Optional when resuming a paused invocation by
   * `invocationId`.
   */
  newMessage?: Content | string;
  /** Whether to stream partial events. Defaults to non-streaming server-side. */
  streaming?: boolean;
  /** State delta to apply before the run. Omit to apply none. */
  stateDelta?: Record<string, unknown>;
  /** Optional invocation ID for resuming long-running function calls. */
  invocationId?: string;
}

/**
 * ADK web client class.
 */
export class AdkApiClient {
  private readonly backendUrl: string;
  private readonly authToken?: string;

  constructor(config: AdkApiClientConfig) {
    this.backendUrl = validateServerUrl(config?.backendUrl, 'backendUrl');
    this.authToken = validateAuthToken(config?.authToken);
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

  /**
   * Creates a session by sending `sessionId`, `state`, and `events` in the
   * JSON body of `POST /apps/:appName/users/:userId/sessions`.
   */
  async createSession(
    params: ApiCreateSessionRequest & {appName: string; userId: string},
  ): Promise<Session> {
    const appName = encodePathSegment(params.appName, 'appName');
    const userId = encodePathSegment(params.userId, 'userId');
    if (params.sessionId !== undefined) {
      validateRequestPathSegment(params.sessionId, 'sessionId');
    }
    return this.fetch<Session>(
      `${this.backendUrl}/apps/${appName}/users/${userId}/sessions`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          ...(params.sessionId !== undefined
            ? {sessionId: params.sessionId}
            : {}),
          state: params.state,
          ...(params.events !== undefined ? {events: params.events} : {}),
        }),
      },
    );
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
    const baseHeaders: Record<string, string> = {
      'Content-Type': 'application/json',
    };
    const response = await fetch(`${this.backendUrl}/run_sse`, {
      method: 'POST',
      headers:
        this.authToken !== undefined
          ? mergeAuthHeaders(baseHeaders, this.authToken)
          : baseHeaders,
      body: JSON.stringify({
        appName: params.appName,
        userId: params.userId,
        sessionId: params.sessionId,
        streaming: params.streaming,
        stateDelta: params.stateDelta,
        ...(params.invocationId !== undefined
          ? {invocationId: params.invocationId}
          : {}),
        ...(params.newMessage !== undefined
          ? {
              newMessage:
                typeof params.newMessage === 'string'
                  ? createUserContent(params.newMessage)
                  : params.newMessage,
            }
          : {}),
      }),
    });

    if (!response.ok) {
      let error: {error?: string} | undefined;
      try {
        error = (await response.json()) as {error?: string};
      } catch (_e: unknown) {
        // Body is not json or empty
      }
      throw new Error(
        error?.error || `Request failed with status ${response.status}`,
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
    const requestOptions =
      this.authToken !== undefined
        ? {
            ...options,
            headers: mergeAuthHeaders(options?.headers, this.authToken),
          }
        : options;
    const response = await fetch(url, requestOptions);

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

    if (response.status === 204) {
      return undefined as T;
    }

    return response.json();
  }
}
