/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {InputValidationError, type Event, type Session} from '@google/adk';
import {createUserContent} from '@google/genai';

import {
  mergeAuthHeaders,
  validateAuthToken,
  type RunAgentRequest,
} from '../server/adk_api_client.js';
import {
  encodePathSegment,
  validateRequestPathSegment,
  validateServerUrl,
} from '../server/path_validation_utils.js';

const DEFAULT_BASE_URL = 'http://127.0.0.1:8000';
const DEFAULT_TIMEOUT_MS = 30_000;
/**
 * Largest delay `setTimeout` accepts. A larger delay overflows the signed
 * 32-bit timer value and fires at once.
 */
const MAX_TIMER_DELAY_MS = 2_147_483_647;

/**
 * Configuration options for {@link AdkWebServerClient}.
 */
export interface AdkWebServerClientOptions {
  /** Base URL of the ADK web server. Defaults to `'http://127.0.0.1:8000'`. */
  baseUrl?: string;
  /**
   * Timeout in milliseconds per HTTP request, or per read phase (response
   * headers and each stream chunk read) for
   * {@link AdkWebServerClient.runAgent}. Defaults to `30000`.
   */
  timeoutMs?: number;
  /**
   * Optional bearer token attached as `Authorization: Bearer <token>` on all
   * HTTP and SSE requests sent by {@link AdkWebServerClient}.
   */
  authToken?: string;
}

/**
 * Conformance execution mode forwarded to the ADK web server.
 */
export type ConformanceRunMode = 'record' | 'replay';

/**
 * Conformance options accepted by {@link AdkWebServerClient.runAgent}.
 */
export interface RunAgentConformanceOptions {
  /** Conformance execution mode (`'record'` or `'replay'`). */
  mode?: ConformanceRunMode;
  /** Test case directory path forwarded to the server plugin. */
  testCaseDir?: string;
  /** Zero-based index of the current user message in the test specification. */
  userMessageIndex?: number;
}

interface HttpRequestInit {
  method: string;
  headers?: Record<string, string>;
  body?: string;
}

interface RequestContext {
  signal: AbortSignal;
  clearTimeout: () => void;
  resetTimeout: () => void;
  cleanup: () => void;
}

interface ByteStreamReader {
  read(): Promise<{done: boolean; value?: Uint8Array}>;
  cancel?(reason?: unknown): Promise<void>;
}

function toAbortError(reason: unknown): Error {
  if (reason instanceof Error) {
    return reason;
  }
  if (typeof reason === 'string' && reason.length > 0) {
    return new Error(reason);
  }
  return new Error('Request was aborted.');
}

function extractErrorDetail(parsed: unknown): string | undefined {
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    return undefined;
  }
  if (
    Object.hasOwn(parsed, 'error') &&
    'error' in parsed &&
    typeof parsed.error === 'string' &&
    parsed.error.length > 0
  ) {
    return parsed.error;
  }
  if (
    Object.hasOwn(parsed, 'detail') &&
    'detail' in parsed &&
    typeof parsed.detail === 'string' &&
    parsed.detail.length > 0
  ) {
    return parsed.detail;
  }
  return undefined;
}

async function readResponseErrorMessage(response: Response): Promise<string> {
  let detail: string | undefined;
  try {
    if (typeof response.text === 'function') {
      const bodyText = await response.text();
      const trimmed = bodyText.trim();
      if (trimmed.length > 0) {
        try {
          detail = extractErrorDetail(JSON.parse(trimmed)) ?? trimmed;
        } catch {
          detail = trimmed;
        }
      }
    } else if (typeof response.json === 'function') {
      detail = extractErrorDetail(await response.json());
    }
  } catch {
    // Response body may be empty or unreadable; fall back to HTTP status.
  }
  const base = `Request failed with status ${response.status}`;
  return detail ? `${base}: ${detail}` : base;
}

function formatStreamError(errorValue: unknown): string {
  if (typeof errorValue === 'string') {
    return errorValue || 'Agent run failed with an unknown stream error.';
  }
  if (
    typeof errorValue === 'object' &&
    errorValue !== null &&
    'message' in errorValue &&
    typeof errorValue.message === 'string' &&
    errorValue.message.length > 0
  ) {
    return errorValue.message;
  }
  try {
    return (
      JSON.stringify(errorValue) ??
      'Agent run failed with an unknown stream error.'
    );
  } catch {
    return 'Agent run failed with an unknown stream error.';
  }
}

function buildRunAgentStateDelta(
  stateDelta: Record<string, unknown> | undefined,
  streaming: boolean | undefined,
  options: RunAgentConformanceOptions | undefined,
): Record<string, unknown> | undefined {
  const mode = options?.mode;
  if (mode === undefined) {
    return stateDelta;
  }
  if (mode !== 'record' && mode !== 'replay') {
    throw new InputValidationError(
      `Unsupported conformance mode: ${String(mode)}. Expected 'record' or 'replay'.`,
    );
  }
  if (
    typeof options?.testCaseDir !== 'string' ||
    options.testCaseDir.trim().length === 0 ||
    typeof options?.userMessageIndex !== 'number' ||
    !Number.isSafeInteger(options.userMessageIndex) ||
    options.userMessageIndex < 0
  ) {
    throw new InputValidationError(
      'testCaseDir and non-negative integer userMessageIndex must be provided when mode is specified.',
    );
  }
  const configKey =
    mode === 'replay' ? '_adk_replay_config' : '_adk_recordings_config';
  const nextStateDelta: Record<string, unknown> =
    stateDelta !== undefined ? {...stateDelta} : {};
  nextStateDelta[configKey] = {
    dir: options.testCaseDir,
    user_message_index: options.userMessageIndex,
    streaming_mode: streaming ? 'sse' : 'none',
  };
  return nextStateDelta;
}

function parseSseDataLine(line: string): Event | undefined {
  if (!line.startsWith('data:')) {
    return undefined;
  }
  const data = line.slice(5).trim();
  if (!data) {
    return undefined;
  }
  const parsed: unknown = JSON.parse(data);
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new Error('Expected SSE event payload to be a JSON object.');
  }
  if (Object.hasOwn(parsed, 'error') && 'error' in parsed) {
    throw new Error(formatStreamError(parsed.error));
  }
  // JSON.parse returns an untyped value at the HTTP wire boundary.
  return parsed as Event;
}

async function* yieldSseEventsFromLines(
  lines: readonly string[],
  signal: AbortSignal,
): AsyncGenerator<Event, void, undefined> {
  for (const line of lines) {
    if (signal.aborted) {
      throw toAbortError(signal.reason);
    }
    const event = parseSseDataLine(line);
    if (event !== undefined) {
      yield event;
    }
  }
}

async function readNextChunk(
  reader: ByteStreamReader,
  signal: AbortSignal,
): Promise<{done: boolean; value?: Uint8Array}> {
  if (signal.aborted) {
    throw toAbortError(signal.reason);
  }
  let settled = false;
  let onAbort = () => {};
  const abortPromise = new Promise<never>((_resolve, reject) => {
    onAbort = () => {
      if (!settled) {
        settled = true;
        reject(toAbortError(signal.reason));
      }
    };
    signal.addEventListener('abort', onAbort, {once: true});
  });
  abortPromise.catch(() => {});

  const readPromise = reader.read();
  readPromise.catch(() => {});

  try {
    const result = await Promise.race([readPromise, abortPromise]);
    settled = true;
    if (signal.aborted) {
      throw toAbortError(signal.reason);
    }
    return result;
  } finally {
    settled = true;
    signal.removeEventListener('abort', onAbort);
  }
}

/**
 * HTTP client for interacting with a running ADK web server in conformance
 * tests.
 */
export class AdkWebServerClient implements AsyncDisposable {
  /** Validated base URL of the target ADK web server without trailing slashes. */
  readonly baseUrl: string;
  /**
   * Timeout in milliseconds per HTTP request, or per read phase (response
   * headers and each stream chunk read) in {@link runAgent}.
   */
  readonly timeoutMs: number;
  private readonly authToken?: string;
  private readonly activeControllers = new Set<AbortController>();
  private closed = false;

  constructor(options: AdkWebServerClientOptions = {}) {
    const rawBaseUrl = options.baseUrl ?? DEFAULT_BASE_URL;
    const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    if (
      typeof timeoutMs !== 'number' ||
      !Number.isFinite(timeoutMs) ||
      timeoutMs <= 0
    ) {
      throw new RangeError('timeoutMs must be a positive finite number.');
    }
    this.baseUrl = validateServerUrl(rawBaseUrl, 'baseUrl');
    this.timeoutMs = timeoutMs;
    this.authToken = validateAuthToken(options.authToken);
  }

  private createRequestContext(): RequestContext {
    if (this.closed) {
      throw new Error('AdkWebServerClient is closed.');
    }
    const controller = new AbortController();
    this.activeControllers.add(controller);
    let timeoutHandle: ReturnType<typeof setTimeout> | undefined;

    const clearRequestTimeout = () => {
      if (timeoutHandle !== undefined) {
        clearTimeout(timeoutHandle);
        timeoutHandle = undefined;
      }
    };

    const resetTimeout = () => {
      clearRequestTimeout();
      if (!controller.signal.aborted) {
        timeoutHandle = setTimeout(
          () => {
            controller.abort(
              new Error(`Request timed out after ${this.timeoutMs}ms.`),
            );
          },
          Math.min(this.timeoutMs, MAX_TIMER_DELAY_MS),
        );
      }
    };

    const cleanup = () => {
      clearRequestTimeout();
      this.activeControllers.delete(controller);
      controller.signal.removeEventListener('abort', cleanup);
    };
    controller.signal.addEventListener('abort', cleanup, {once: true});
    resetTimeout();
    return {
      signal: controller.signal,
      clearTimeout: clearRequestTimeout,
      resetTimeout,
      cleanup,
    };
  }

  private async sendRequest(
    path: string,
    init: HttpRequestInit,
    signal: AbortSignal,
  ): Promise<Response> {
    if (this.closed) {
      throw new Error('AdkWebServerClient is closed.');
    }
    if (signal.aborted) {
      throw toAbortError(signal.reason);
    }
    const headers =
      this.authToken !== undefined
        ? mergeAuthHeaders(init.headers, this.authToken)
        : init.headers;
    const response = await fetch(`${this.baseUrl}${path}`, {
      ...init,
      ...(headers !== undefined ? {headers} : {}),
      signal,
    });
    if (!response.ok) {
      throw new Error(await readResponseErrorMessage(response));
    }
    return response;
  }

  private async requestJson<T>(
    path: string,
    init: HttpRequestInit,
  ): Promise<T> {
    const {signal, cleanup} = this.createRequestContext();
    try {
      const response = await this.sendRequest(path, init, signal);
      return (await response.json()) as T;
    } finally {
      cleanup();
    }
  }

  /**
   * Retrieves a session from the ADK web server.
   */
  async getSession(params: {
    appName: string;
    userId: string;
    sessionId: string;
  }): Promise<Session> {
    const appName = encodePathSegment(params.appName, 'appName');
    const userId = encodePathSegment(params.userId, 'userId');
    const sessionId = encodePathSegment(params.sessionId, 'sessionId');
    return this.requestJson<Session>(
      `/apps/${appName}/users/${userId}/sessions/${sessionId}`,
      {method: 'GET'},
    );
  }

  /**
   * Creates a new session on the ADK web server.
   */
  async createSession(params: {
    appName: string;
    userId: string;
    state?: Record<string, unknown>;
  }): Promise<Session> {
    const appName = encodePathSegment(params.appName, 'appName');
    const userId = encodePathSegment(params.userId, 'userId');
    const payload = params.state !== undefined ? {state: params.state} : {};
    return this.requestJson<Session>(
      `/apps/${appName}/users/${userId}/sessions`,
      {
        method: 'POST',
        headers: {'Content-Type': 'application/json'},
        body: JSON.stringify(payload),
      },
    );
  }

  /**
   * Deletes a session on the ADK web server.
   */
  async deleteSession(params: {
    appName: string;
    userId: string;
    sessionId: string;
  }): Promise<void> {
    const appName = encodePathSegment(params.appName, 'appName');
    const userId = encodePathSegment(params.userId, 'userId');
    const sessionId = encodePathSegment(params.sessionId, 'sessionId');
    const {signal, cleanup} = this.createRequestContext();
    try {
      const response = await this.sendRequest(
        `/apps/${appName}/users/${userId}/sessions/${sessionId}`,
        {method: 'DELETE'},
        signal,
      );
      await response.body?.cancel().catch(() => {});
    } finally {
      cleanup();
    }
  }

  /**
   * Updates session state without running the agent.
   */
  async updateSession(params: {
    appName: string;
    userId: string;
    sessionId: string;
    stateDelta: Record<string, unknown>;
  }): Promise<Session> {
    const appName = encodePathSegment(params.appName, 'appName');
    const userId = encodePathSegment(params.userId, 'userId');
    const sessionId = encodePathSegment(params.sessionId, 'sessionId');
    return this.requestJson<Session>(
      `/apps/${appName}/users/${userId}/sessions/${sessionId}`,
      {
        method: 'PATCH',
        headers: {'Content-Type': 'application/json'},
        body: JSON.stringify({stateDelta: params.stateDelta}),
      },
    );
  }

  /**
   * Runs an agent over `POST /run_sse` and yields streamed {@link Event}
   * payloads.
   */
  async *runAgent(
    request: RunAgentRequest,
    options?: RunAgentConformanceOptions,
  ): AsyncGenerator<Event, void, undefined> {
    validateRequestPathSegment(request.appName, 'appName');
    validateRequestPathSegment(request.userId, 'userId');
    validateRequestPathSegment(request.sessionId, 'sessionId');
    const stateDelta = buildRunAgentStateDelta(
      request.stateDelta,
      request.streaming,
      options,
    );

    const {
      signal,
      clearTimeout: clearRequestTimeout,
      resetTimeout,
      cleanup,
    } = this.createRequestContext();
    let reader: ByteStreamReader | undefined;
    const onAbort = () => {
      if (reader && typeof reader.cancel === 'function') {
        void reader.cancel(signal.reason).catch(() => {});
      }
    };
    signal.addEventListener('abort', onAbort, {once: true});

    try {
      const response = await this.sendRequest(
        '/run_sse',
        {
          method: 'POST',
          headers: {'Content-Type': 'application/json'},
          body: JSON.stringify({
            appName: request.appName,
            userId: request.userId,
            sessionId: request.sessionId,
            ...(request.streaming !== undefined
              ? {streaming: request.streaming}
              : {}),
            ...(stateDelta !== undefined ? {stateDelta} : {}),
            ...(request.invocationId !== undefined
              ? {invocationId: request.invocationId}
              : {}),
            ...(request.newMessage !== undefined
              ? {
                  newMessage:
                    typeof request.newMessage === 'string'
                      ? createUserContent(request.newMessage)
                      : request.newMessage,
                }
              : {}),
          }),
        },
        signal,
      );
      clearRequestTimeout();

      if (!response.body) {
        return;
      }

      reader = response.body.getReader();
      const decoder = new TextDecoder();
      let buffer = '';

      while (true) {
        resetTimeout();
        const {done, value} = await readNextChunk(reader, signal);
        clearRequestTimeout();
        if (done) {
          break;
        }
        if (value !== undefined) {
          buffer += decoder.decode(value, {stream: true});
          const lines = buffer.split(/\r?\n/);
          buffer = lines.pop() ?? '';
          yield* yieldSseEventsFromLines(lines, signal);
        }
      }

      buffer += decoder.decode();
      if (buffer.length > 0) {
        yield* yieldSseEventsFromLines(buffer.split(/\r?\n/), signal);
      }
    } finally {
      signal.removeEventListener('abort', onAbort);
      if (reader && typeof reader.cancel === 'function') {
        try {
          await reader.cancel();
        } catch {
          // Ignore stream cancellation errors during cleanup.
        }
      }
      cleanup();
    }
  }

  /**
   * Aborts any in-flight requests and marks this client as closed. Safe to call
   * multiple times.
   */
  async close(): Promise<void> {
    if (this.closed) {
      return;
    }
    this.closed = true;
    const controllers = [...this.activeControllers];
    this.activeControllers.clear();
    for (const controller of controllers) {
      controller.abort(new Error('AdkWebServerClient is closed.'));
    }
  }

  /**
   * Disposes this client by delegating to {@link close}.
   */
  async [Symbol.asyncDispose](): Promise<void> {
    return this.close();
  }
}
