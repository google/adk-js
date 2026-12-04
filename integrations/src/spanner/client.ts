/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  assertSafeGcpProjectId,
  assertSafeGcpResourceId,
  type GoogleAuthClient,
  type GoogleCredentials,
  isGoogleAuthClient,
  logger,
} from '@google/adk';

import {version} from '../version.js';
import {
  createSpannerAbortError,
  isSpannerInvocationCancellation,
  throwIfSpannerAborted,
} from './tool_error.js';

/**
 * Default User-Agent string sent on Cloud Spanner API requests from ADK tools.
 */
export const SPANNER_USER_AGENT = `adk-spanner-tool google-adk/${version}`;

const SPANNER_MODULE_SPECIFIER = '@google-cloud/spanner';

/**
 * Cloud Spanner database SQL dialects.
 */
export type SpannerDatabaseDialect =
  'DATABASE_DIALECT_UNSPECIFIED' | 'GOOGLE_STANDARD_SQL' | 'POSTGRESQL';

/**
 * Options for running a read-only SQL query on a Spanner database or snapshot.
 */
export interface SpannerQueryOptions {
  /**
   * SQL query text to execute.
   */
  sql: string;

  /**
   * Named parameter values bound to placeholders in `sql`.
   */
  params?: Record<string, unknown>;

  /**
   * Explicit parameter type names (such as `'string'`).
   */
  types?: Record<string, string>;

  /**
   * Explicit protobuf parameter type definitions.
   */
  paramTypes?: Record<string, unknown>;

  /**
   * Maximum number of rows to collect from the result stream before stopping.
   */
  maxRows?: number;

  /**
   * Optional signal used to cancel the query cooperatively.
   */
  abortSignal?: AbortSignal;
}

/**
 * Target identifying a Cloud Spanner instance and database.
 */
export interface SpannerDatabaseTarget {
  /**
   * Cloud Spanner instance ID.
   */
  instanceId: string;

  /**
   * Cloud Spanner database ID.
   */
  databaseId: string;
}

/**
 * Options for {@link SpannerClient.runReadOnlyQuery}.
 */
export interface SpannerDatabaseQueryOptions
  extends SpannerQueryOptions, SpannerDatabaseTarget {}

/**
 * Read-only Spanner snapshot handle passed to {@link SpannerDatabaseContext.withSnapshot}.
 */
export interface SpannerSnapshotContext {
  /**
   * Executes a read-only SQL query within the snapshot and returns positional rows.
   */
  runQuery(options: SpannerQueryOptions): Promise<unknown[][]>;
}

/**
 * Database handle passed to {@link SpannerClient.withDatabase}.
 */
export interface SpannerDatabaseContext {
  /**
   * Resolves the database SQL dialect.
   */
  getDialect(options?: {
    abortSignal?: AbortSignal;
  }): Promise<SpannerDatabaseDialect | undefined>;

  /**
   * Executes a single-use read-only SQL query against the database.
   */
  runQuery(options: SpannerQueryOptions): Promise<unknown[][]>;

  /**
   * Acquires a read-only snapshot, executes `fn`, and releases the snapshot in `finally`.
   */
  withSnapshot<T>(
    fn: (snapshot: SpannerSnapshotContext) => Promise<T>,
    options?: {abortSignal?: AbortSignal},
  ): Promise<T>;
}

/**
 * Options for constructing a {@link SpannerClient} via {@link getSpannerClient}.
 */
export interface GetSpannerClientOptions {
  /**
   * Google Cloud project ID. Falls back to `process.env['GOOGLE_CLOUD_PROJECT']`
   * when omitted or empty; non-empty resolved values are validated with
   * `assertSafeGcpProjectId` (legacy colon-separated domain-scoped IDs such as
   * `example.com:my-project` are not supported and throw
   * `InputValidationError`).
   */
  projectId?: string;

  /**
   * Credentials to authenticate Spanner requests. Objects implementing
   * `GoogleAuthClient` (such as `google-auth-library` clients) are wrapped in
   * a `Headers`-normalizing proxy and passed as `authClient`; objects carrying
   * an access `token` are wrapped in a bearer-token `authClient`. When
   * `credentials` is omitted, the SDK uses Application Default Credentials; when
   * `credentials` is provided without a token or `getRequestHeaders`, client
   * creation throws.
   */
  credentials?: GoogleCredentials;

  /**
   * Optional custom user-agent string or list of strings appended to
   * {@link SPANNER_USER_AGENT}.
   */
  userAgent?: string | Array<string | undefined | null>;

  /**
   * Whether to disable `@google-cloud/spanner`'s built-in Cloud Monitoring
   * metrics exporter. Defaults to `true`.
   */
  disableBuiltInMetrics?: boolean;
}

/**
 * Internal options extending {@link GetSpannerClientOptions} with an SDK loader
 * seam for tests. Not re-exported from the package barrel.
 */
export interface InternalGetSpannerClientOptions extends GetSpannerClientOptions {
  sdkLoader?: () => Promise<unknown>;
}

interface SpannerExecuteSqlRequest {
  sql: string;
  params?: Record<string, unknown>;
  types?: Record<string, string>;
  paramTypes?: Record<string, unknown>;
}

interface SpannerReadableStream {
  on(event: string, listener: (...args: unknown[]) => void): this;
  once?(event: string, listener: (...args: unknown[]) => void): this;
  removeListener?(event: string, listener: (...args: unknown[]) => void): this;
  off?(event: string, listener: (...args: unknown[]) => void): this;
  destroy?(error?: Error): void;
  pause?(): void;
}

interface SpannerQueryTarget {
  runStream?: (request: SpannerExecuteSqlRequest) => SpannerReadableStream;
  run?: (request: SpannerExecuteSqlRequest) => Promise<unknown>;
}

interface SpannerSdkSnapshot extends SpannerQueryTarget {
  end?: () => void | Promise<void>;
  close?: () => void | Promise<void>;
}

interface SpannerSdkDatabase extends SpannerQueryTarget {
  databaseDialect?: unknown;
  getDatabaseDialect?: () => Promise<unknown>;
  getMetadata?: () => Promise<[{databaseDialect?: unknown}?]>;
  getSnapshot?: () => Promise<[SpannerSdkSnapshot]>;
  close?: () => void | Promise<void>;
}

interface SpannerSdkInstance {
  database(databaseId: string): SpannerSdkDatabase;
}

interface SpannerSdkClient {
  instance(instanceId: string): SpannerSdkInstance;
  close?: () => void | Promise<void>;
}

interface SpannerSdkModule {
  Spanner: new (options: Record<string, unknown>) => SpannerSdkClient;
}

function nonEmptyString(value?: string): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

function buildUserAgent(
  customUserAgent?: string | Array<string | undefined | null>,
): string {
  const parts = [SPANNER_USER_AGENT];
  if (typeof customUserAgent === 'string') {
    if (customUserAgent.length > 0) {
      parts.push(customUserAgent);
    }
  } else if (Array.isArray(customUserAgent)) {
    for (const entry of customUserAgent) {
      if (typeof entry === 'string' && entry.length > 0) {
        parts.push(entry);
      }
    }
  }
  return parts.join(' ');
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return false;
  }
  const proto = Object.getPrototypeOf(value);
  return proto === null || proto === Object.prototype;
}

function normalizeRequestHeaders(raw: unknown): Headers {
  if (raw instanceof Headers) {
    return raw;
  }
  const headers = new Headers();
  if (raw === null || typeof raw !== 'object') {
    return headers;
  }
  if ('forEach' in raw && typeof raw.forEach === 'function') {
    (
      raw as {forEach: (cb: (value: unknown, key: string) => void) => void}
    ).forEach((value, key) => {
      if (value !== undefined && value !== null) {
        headers.set(key, String(value));
      }
    });
    return headers;
  }
  for (const [key, value] of Object.entries(raw)) {
    if (typeof value === 'string') {
      headers.set(key, value);
    } else if (value !== undefined && value !== null) {
      headers.set(key, String(value));
    }
  }
  return headers;
}

function isReadOnlyNonConfigurableOwn(
  target: object,
  prop: PropertyKey,
): boolean {
  const desc = Object.getOwnPropertyDescriptor(target, prop);
  return Boolean(
    desc && !desc.configurable && 'value' in desc && !desc.writable,
  );
}

/**
 * Wraps a {@link GoogleAuthClient} in a prototype-preserving `Proxy` so that
 * `getRequestHeaders()` (and nested `getClient()` clients) always resolve to a
 * `Headers` instance, as required by `google-gax` v6 (`headers.forEach(...)`).
 * Uses a prototype-cloned shadow target when `authClient` is frozen or defines
 * read-only non-configurable properties on those methods.
 */
function wrapSpannerAuthClient(authClient: GoogleAuthClient): GoogleAuthClient {
  const needsShadowTarget =
    !Object.isExtensible(authClient) ||
    isReadOnlyNonConfigurableOwn(authClient, 'getRequestHeaders') ||
    isReadOnlyNonConfigurableOwn(authClient, 'getClient');
  const proxyTarget: GoogleAuthClient = needsShadowTarget
    ? (Object.create(Object.getPrototypeOf(authClient)) as GoogleAuthClient)
    : authClient;

  const wrappedGetRequestHeaders = async (
    ...args: unknown[]
  ): Promise<Headers> => {
    const rawFn: unknown = Reflect.get(
      authClient,
      'getRequestHeaders',
      authClient,
    );
    if (typeof rawFn !== 'function') {
      return new Headers();
    }
    const rawHeaders = await Reflect.apply(
      rawFn as (...fnArgs: unknown[]) => unknown,
      authClient,
      args,
    );
    return normalizeRequestHeaders(rawHeaders);
  };

  const wrappedGetClient = async (...args: unknown[]): Promise<unknown> => {
    const rawFn: unknown = Reflect.get(authClient, 'getClient', authClient);
    if (typeof rawFn !== 'function') {
      return undefined;
    }
    const nested = await Reflect.apply(
      rawFn as (...fnArgs: unknown[]) => unknown,
      authClient,
      args,
    );
    return isGoogleAuthClient(nested) ? wrapSpannerAuthClient(nested) : nested;
  };

  const boundMethods = new WeakMap<
    (...fnArgs: unknown[]) => unknown,
    (...fnArgs: unknown[]) => unknown
  >();

  return new Proxy(proxyTarget, {
    get(target, prop) {
      if (target === authClient && isReadOnlyNonConfigurableOwn(target, prop)) {
        return Reflect.get(target, prop, target);
      }
      if (prop === 'getRequestHeaders') {
        const raw: unknown = Reflect.get(
          authClient,
          'getRequestHeaders',
          authClient,
        );
        return typeof raw === 'function' ? wrappedGetRequestHeaders : raw;
      }
      if (prop === 'getClient') {
        const raw: unknown = Reflect.get(authClient, 'getClient', authClient);
        return typeof raw === 'function' ? wrappedGetClient : raw;
      }
      const value: unknown = Reflect.get(authClient, prop, authClient);
      if (typeof value === 'function' && prop !== 'constructor') {
        const rawFn = value as (...fnArgs: unknown[]) => unknown;
        const cached = boundMethods.get(rawFn);
        if (cached !== undefined) {
          return cached;
        }
        const bound = rawFn.bind(authClient);
        boundMethods.set(rawFn, bound);
        return bound;
      }
      return value;
    },
    has(_target, prop) {
      return Reflect.has(authClient, prop);
    },
    set(target, prop, value) {
      if (target === authClient) {
        return Reflect.set(target, prop, value, target);
      }
      return Reflect.set(authClient, prop, value);
    },
    ownKeys() {
      return Reflect.ownKeys(authClient);
    },
    getOwnPropertyDescriptor(target, prop) {
      const desc = Object.getOwnPropertyDescriptor(authClient, prop);
      if (!desc) {
        return undefined;
      }
      return target === authClient ? desc : {...desc, configurable: true};
    },
  });
}

async function importSpannerModule(
  specifier = SPANNER_MODULE_SPECIFIER,
): Promise<unknown> {
  try {
    return await import(specifier);
  } catch (cause: unknown) {
    throw new Error(
      `Spanner integration requires the optional '${SPANNER_MODULE_SPECIFIER}' package. ` +
        `Install it with: npm install ${SPANNER_MODULE_SPECIFIER}`,
      {cause},
    );
  }
}

function isSpannerSdkModule(mod: unknown): mod is SpannerSdkModule {
  return (
    typeof mod === 'object' &&
    mod !== null &&
    'Spanner' in mod &&
    typeof mod.Spanner === 'function'
  );
}

function normalizeDialect(value: unknown): SpannerDatabaseDialect | undefined {
  if (value === 'GOOGLE_STANDARD_SQL' || value === 1) {
    return 'GOOGLE_STANDARD_SQL';
  }
  if (value === 'POSTGRESQL' || value === 2) {
    return 'POSTGRESQL';
  }
  if (value === 'DATABASE_DIALECT_UNSPECIFIED' || value === 0) {
    return 'DATABASE_DIALECT_UNSPECIFIED';
  }
  return undefined;
}

async function fetchDialectFromMetadata(
  sdkDatabase: SpannerSdkDatabase,
  abortSignal?: AbortSignal,
): Promise<SpannerDatabaseDialect | undefined> {
  const getMetadata = sdkDatabase.getMetadata;
  if (typeof getMetadata !== 'function') {
    return undefined;
  }
  throwIfSpannerAborted(abortSignal);
  const [metadata] = await raceWithAbort(
    getMetadata.call(sdkDatabase),
    abortSignal,
  );
  throwIfSpannerAborted(abortSignal);
  return normalizeDialect(metadata?.databaseDialect);
}

async function resolveDatabaseDialect(
  sdkDatabase: SpannerSdkDatabase,
  abortSignal?: AbortSignal,
): Promise<SpannerDatabaseDialect | undefined> {
  throwIfSpannerAborted(abortSignal);
  const direct = normalizeDialect(sdkDatabase.databaseDialect);
  if (direct !== undefined && direct !== 'DATABASE_DIALECT_UNSPECIFIED') {
    return direct;
  }
  if (typeof sdkDatabase.getDatabaseDialect === 'function') {
    try {
      const resolved = normalizeDialect(
        await raceWithAbort(sdkDatabase.getDatabaseDialect(), abortSignal),
      );
      throwIfSpannerAborted(abortSignal);
      if (resolved !== undefined) {
        return resolved;
      }
    } catch (error: unknown) {
      // `@google-cloud/spanner` Database.getDatabaseDialect() calls an
      // undefined callback in its catch block when an RPC fails without a
      // callback argument, raising a TypeError instead of the underlying error.
      if (
        !isSpannerInvocationCancellation(error, abortSignal) &&
        error instanceof TypeError &&
        typeof sdkDatabase.getMetadata === 'function'
      ) {
        return fetchDialectFromMetadata(sdkDatabase, abortSignal);
      }
      throw error;
    }
  }
  if (typeof sdkDatabase.getMetadata === 'function') {
    return fetchDialectFromMetadata(sdkDatabase, abortSignal);
  }
  return direct;
}

function isWrappedNumber(
  value: unknown,
): value is {value: string | number; valueOf: () => number} {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return false;
  }
  if (Object.getPrototypeOf(value) === Object.prototype) {
    return false;
  }
  if (
    !('value' in value) ||
    (typeof value.value !== 'string' && typeof value.value !== 'number')
  ) {
    return false;
  }
  if (
    typeof value.valueOf !== 'function' ||
    value.valueOf === Object.prototype.valueOf
  ) {
    return false;
  }
  return !('toJSON' in value && typeof value.toJSON === 'function');
}

function unwrapWrappedNumber(wrapped: {
  value: string | number;
}): number | string {
  if (typeof wrapped.value === 'number') {
    return wrapped.value;
  }
  const trimmed = wrapped.value.trim();
  if (/^-?\d+$/.test(trimmed)) {
    const num = Number(trimmed);
    if (Number.isSafeInteger(num)) {
      return num;
    }
  }
  return wrapped.value;
}

function isRowFieldObject(
  value: unknown,
): value is {name: string; value: unknown} {
  if (!isPlainObject(value)) {
    return false;
  }
  const keys = Object.keys(value);
  return (
    keys.length === 2 &&
    'name' in value &&
    'value' in value &&
    typeof value['name'] === 'string'
  );
}

function isSpannerStruct(
  value: unknown,
): value is Array<{name?: unknown; value?: unknown}> {
  return (
    Array.isArray(value) &&
    Object.getPrototypeOf(value) !== Array.prototype &&
    'toJSON' in value &&
    typeof value.toJSON === 'function'
  );
}

function unwrapSpannerValue(
  value: unknown,
  seen: WeakSet<object> = new WeakSet(),
): unknown {
  if (typeof value !== 'object' || value === null) {
    return value;
  }
  if (seen.has(value)) {
    return value;
  }
  if (isWrappedNumber(value)) {
    return unwrapWrappedNumber(value);
  }
  if (isSpannerStruct(value)) {
    seen.add(value);
    try {
      const structObj: Record<string, unknown> = {};
      for (let index = 0; index < value.length; index += 1) {
        const item = value[index];
        if (
          typeof item === 'object' &&
          item !== null &&
          ('name' in item || 'value' in item)
        ) {
          const fieldName =
            'name' in item &&
            typeof item.name === 'string' &&
            item.name.length > 0
              ? item.name
              : `_${index}`;
          Object.defineProperty(structObj, fieldName, {
            value: unwrapSpannerValue(
              'value' in item ? item.value : undefined,
              seen,
            ),
            enumerable: true,
            writable: true,
            configurable: true,
          });
        }
      }
      return structObj;
    } finally {
      seen.delete(value);
    }
  }
  if (Array.isArray(value)) {
    seen.add(value);
    try {
      return value.map((item) => unwrapSpannerValue(item, seen));
    } finally {
      seen.delete(value);
    }
  }
  if (isPlainObject(value)) {
    seen.add(value);
    try {
      const out: Record<string, unknown> = {};
      for (const key of Object.keys(value)) {
        Object.defineProperty(out, key, {
          value: unwrapSpannerValue(value[key], seen),
          enumerable: true,
          writable: true,
          configurable: true,
        });
      }
      return out;
    } finally {
      seen.delete(value);
    }
  }
  return value;
}

function normalizeSpannerRow(rawRow: unknown): unknown[] {
  if (Array.isArray(rawRow)) {
    const isFieldRow =
      ('toJSON' in rawRow && typeof rawRow.toJSON === 'function') ||
      (rawRow.length > 0 && rawRow.every((item) => isRowFieldObject(item)));
    if (isFieldRow) {
      return rawRow.map((field: unknown) =>
        unwrapSpannerValue(
          typeof field === 'object' && field !== null && 'value' in field
            ? field.value
            : undefined,
        ),
      );
    }
    return rawRow.map((cell) => unwrapSpannerValue(cell));
  }
  if (isPlainObject(rawRow)) {
    return Object.values(rawRow).map((cell) => unwrapSpannerValue(cell));
  }
  return [unwrapSpannerValue(rawRow)];
}

function detachStreamListener(
  stream: SpannerReadableStream,
  event: string,
  listener: (...args: unknown[]) => void,
): void {
  if (typeof stream.removeListener === 'function') {
    stream.removeListener(event, listener);
  } else if (typeof stream.off === 'function') {
    stream.off(event, listener);
  }
}

function destroyStreamQuietly(
  stream: SpannerReadableStream,
  error?: Error,
): void {
  if (typeof stream.destroy === 'function') {
    stream.destroy(error);
  } else if (typeof stream.pause === 'function') {
    stream.pause();
  }
}

function keepErrorHandled(): void {}

function readStreamRows(
  stream: SpannerReadableStream,
  maxRows?: number,
  abortSignal?: AbortSignal,
): Promise<unknown[][]> {
  return new Promise((resolve, reject) => {
    const rows: unknown[][] = [];
    let settled = false;

    const cleanup = () => {
      detachStreamListener(stream, 'data', onData);
      detachStreamListener(stream, 'error', onError);
      detachStreamListener(stream, 'end', onEnd);
      detachStreamListener(stream, 'close', onClose);
      abortSignal?.removeEventListener('abort', onAbort);
      // Keep a no-op error listener attached so async teardown emissions do
      // not raise an uncaught EventEmitter 'error' event.
      stream.on('error', keepErrorHandled);
    };

    const onError = (err: unknown) => {
      if (settled) {
        return;
      }
      settled = true;
      cleanup();
      reject(err);
    };

    const onEnd = () => {
      if (settled) {
        return;
      }
      settled = true;
      cleanup();
      resolve(rows);
    };

    const onClose = () => {
      if (settled) {
        return;
      }
      settled = true;
      cleanup();
      resolve(rows);
    };

    const onData = (rawRow: unknown) => {
      if (settled) {
        return;
      }
      let normalizedRow: unknown[];
      try {
        normalizedRow = normalizeSpannerRow(rawRow);
      } catch (err: unknown) {
        onError(err);
        destroyStreamQuietly(stream, err instanceof Error ? err : undefined);
        return;
      }
      rows.push(normalizedRow);
      if (maxRows !== undefined && rows.length >= maxRows) {
        settled = true;
        cleanup();
        destroyStreamQuietly(stream);
        resolve(rows);
      }
    };

    const onAbort = () => {
      if (settled) {
        return;
      }
      settled = true;
      cleanup();
      const abortError = createSpannerAbortError(abortSignal);
      destroyStreamQuietly(
        stream,
        abortError instanceof Error ? abortError : undefined,
      );
      reject(abortError);
    };

    if (abortSignal?.aborted) {
      onAbort();
      return;
    }

    abortSignal?.addEventListener('abort', onAbort, {once: true});
    stream.on('error', onError);
    if (settled) {
      return;
    }
    stream.on('end', onEnd);
    if (settled) {
      return;
    }
    stream.on('close', onClose);
    if (settled) {
      return;
    }
    stream.on('data', onData);
  });
}

async function raceWithAbort<T>(
  promise: Promise<T>,
  abortSignal?: AbortSignal,
): Promise<T> {
  if (!abortSignal) {
    return promise;
  }
  // Prevent unhandled rejections if abort settles the race before `promise` rejects.
  void Promise.resolve(promise).catch(keepErrorHandled);
  let onAbort: (() => void) | undefined;
  try {
    const abortPromise = new Promise<never>((_, reject) => {
      if (abortSignal.aborted) {
        reject(createSpannerAbortError(abortSignal));
        return;
      }
      onAbort = () => reject(createSpannerAbortError(abortSignal));
      abortSignal.addEventListener('abort', onAbort, {once: true});
    });
    return await Promise.race([promise, abortPromise]);
  } finally {
    if (onAbort) {
      abortSignal.removeEventListener('abort', onAbort);
    }
  }
}

async function executeQueryOnTarget(
  target: SpannerQueryTarget,
  options: SpannerQueryOptions,
): Promise<unknown[][]> {
  throwIfSpannerAborted(options.abortSignal);
  if (options.maxRows !== undefined && options.maxRows <= 0) {
    return [];
  }

  const request: SpannerExecuteSqlRequest = {
    sql: options.sql,
    ...(options.params !== undefined ? {params: options.params} : {}),
    ...(options.types !== undefined ? {types: options.types} : {}),
    ...(options.paramTypes !== undefined
      ? {paramTypes: options.paramTypes}
      : {}),
  };

  if (typeof target.runStream === 'function') {
    const stream = target.runStream(request);
    return await readStreamRows(stream, options.maxRows, options.abortSignal);
  }

  if (typeof target.run === 'function') {
    const response = await raceWithAbort(
      target.run(request),
      options.abortSignal,
    );
    throwIfSpannerAborted(options.abortSignal);
    const rawRows = Array.isArray(response) ? response[0] : response;
    if (!Array.isArray(rawRows)) {
      return [];
    }
    const bounded =
      options.maxRows !== undefined
        ? rawRows.slice(0, options.maxRows)
        : rawRows;
    return bounded.map((row) => normalizeSpannerRow(row));
  }

  throw new Error(
    'Spanner query target does not support runStream() or run().',
  );
}

async function closeQuietly(
  resource: string,
  closeFn?: () => unknown,
): Promise<void> {
  if (!closeFn) {
    return;
  }
  try {
    await closeFn();
  } catch (error: unknown) {
    logger.warn(`Failed to close the Spanner ${resource}.`, error);
  }
}

async function closeSnapshotQuietly(
  snapshot: SpannerSdkSnapshot,
): Promise<void> {
  if (typeof snapshot.end === 'function') {
    await closeQuietly('snapshot', () => snapshot.end?.());
  } else if (typeof snapshot.close === 'function') {
    await closeQuietly('snapshot', () => snapshot.close?.());
  }
}

async function closeSpannerResources(
  sdkClient?: SpannerSdkClient,
  sdkDatabase?: SpannerSdkDatabase,
): Promise<void> {
  if (sdkDatabase && typeof sdkDatabase.close === 'function') {
    await closeQuietly('database', () => sdkDatabase.close?.());
  }
  if (sdkClient && typeof sdkClient.close === 'function') {
    await closeQuietly('client', () => sdkClient.close?.());
  }
}

const SPANNER_CLIENT_SIGNATURE_SYMBOL = Symbol.for('google.adk.spannerClient');

/**
 * Type guard checking whether an object is an instance of {@link SpannerClient}.
 */
export function isSpannerClient(obj: unknown): obj is SpannerClient {
  return (
    typeof obj === 'object' &&
    obj !== null &&
    SPANNER_CLIENT_SIGNATURE_SYMBOL in obj &&
    (obj as Record<symbol, unknown>)[SPANNER_CLIENT_SIGNATURE_SYMBOL] === true
  );
}

/**
 * Client wrapper around `@google-cloud/spanner` used by ADK Spanner tools.
 */
export class SpannerClient {
  readonly [SPANNER_CLIENT_SIGNATURE_SYMBOL] = true;

  /**
   * Google Cloud project ID resolved from options or `GOOGLE_CLOUD_PROJECT`.
   */
  readonly projectId?: string;

  /**
   * Credentials configured for authenticating Spanner requests.
   */
  readonly credentials?: GoogleCredentials;

  /**
   * User-Agent string applied to created SDK clients.
   */
  readonly userAgent: string;

  /**
   * Whether built-in Cloud Monitoring metrics are disabled on the SDK client.
   */
  readonly disableBuiltInMetrics: boolean;

  private readonly sdkLoader: () => Promise<unknown>;

  constructor(options: GetSpannerClientOptions = {}) {
    if (
      options.projectId !== undefined &&
      typeof options.projectId !== 'string'
    ) {
      assertSafeGcpProjectId(options.projectId, 'projectId');
    }
    const resolvedProjectId =
      nonEmptyString(options.projectId) ??
      nonEmptyString(process.env['GOOGLE_CLOUD_PROJECT']);
    this.projectId =
      resolvedProjectId !== undefined
        ? assertSafeGcpProjectId(resolvedProjectId, 'projectId')
        : undefined;
    this.credentials = options.credentials;
    this.userAgent = buildUserAgent(options.userAgent);
    this.disableBuiltInMetrics = options.disableBuiltInMetrics ?? true;
    this.sdkLoader =
      (options as InternalGetSpannerClientOptions).sdkLoader ??
      (() => importSpannerModule());
  }

  /**
   * Opens a Spanner client and database handle, passes a
   * {@link SpannerDatabaseContext} to `fn`, and closes both handles in `finally`.
   *
   * Validates `target.instanceId` and `target.databaseId` with
   * `assertSafeGcpResourceId` before loading `@google-cloud/spanner`.
   */
  async withDatabase<T>(
    target: SpannerDatabaseTarget,
    fn: (database: SpannerDatabaseContext) => Promise<T>,
  ): Promise<T> {
    const instanceId = assertSafeGcpResourceId(target.instanceId, 'instanceId');
    const databaseId = assertSafeGcpResourceId(target.databaseId, 'databaseId');
    let sdkClient: SpannerSdkClient | undefined;
    let sdkDatabase: SpannerSdkDatabase | undefined;
    try {
      sdkClient = await this.createSdkClient();
      const sdkInstance = sdkClient.instance(instanceId);
      sdkDatabase = sdkInstance.database(databaseId);
      const dbContext = this.createDatabaseContext(sdkDatabase);
      return await fn(dbContext);
    } finally {
      await closeSpannerResources(sdkClient, sdkDatabase);
    }
  }

  /**
   * Returns the SQL dialect of the target Spanner database.
   */
  async getDatabaseDialect(
    target: SpannerDatabaseTarget,
    options?: {abortSignal?: AbortSignal},
  ): Promise<SpannerDatabaseDialect | undefined> {
    throwIfSpannerAborted(options?.abortSignal);
    return this.withDatabase(target, (db) => db.getDialect(options));
  }

  /**
   * Executes a single-use read-only SQL query against the target Spanner
   * database and returns normalized positional rows.
   */
  async runReadOnlyQuery(
    options: SpannerDatabaseQueryOptions,
  ): Promise<unknown[][]> {
    throwIfSpannerAborted(options.abortSignal);
    return this.withDatabase(
      {instanceId: options.instanceId, databaseId: options.databaseId},
      (db) => db.runQuery(options),
    );
  }

  private createDatabaseContext(
    sdkDatabase: SpannerSdkDatabase,
  ): SpannerDatabaseContext {
    const withSnapshot = async <T>(
      fn: (snapshot: SpannerSnapshotContext) => Promise<T>,
      options?: {abortSignal?: AbortSignal},
    ): Promise<T> => {
      throwIfSpannerAborted(options?.abortSignal);
      if (typeof sdkDatabase.getSnapshot !== 'function') {
        return fn({
          runQuery: (queryOptions: SpannerQueryOptions) =>
            executeQueryOnTarget(sdkDatabase, queryOptions),
        });
      }

      const getSnapshotPromise = sdkDatabase.getSnapshot();
      let resolvedSnapshot: SpannerSdkSnapshot | undefined;
      let raceRejected = false;
      let lateCleanupStarted = false;

      const cleanupLateSnapshot = (
        candidate: SpannerSdkSnapshot,
      ): Promise<void> => {
        if (lateCleanupStarted) {
          return Promise.resolve();
        }
        lateCleanupStarted = true;
        return closeSnapshotQuietly(candidate);
      };

      void getSnapshotPromise.then(
        (result) => {
          const candidate = Array.isArray(result) ? result[0] : undefined;
          if (!candidate) {
            return;
          }
          resolvedSnapshot = candidate;
          if (raceRejected) {
            void cleanupLateSnapshot(candidate);
          }
        },
        () => {
          // Rejections are surfaced through raceWithAbort or ignored after abort.
        },
      );

      let snapshot: SpannerSdkSnapshot;
      try {
        const [acquired] = await raceWithAbort(
          getSnapshotPromise,
          options?.abortSignal,
        );
        snapshot = acquired;
      } catch (error: unknown) {
        raceRejected = true;
        if (resolvedSnapshot) {
          await cleanupLateSnapshot(resolvedSnapshot);
        }
        throw error;
      }

      try {
        throwIfSpannerAborted(options?.abortSignal);
        return await fn({
          runQuery: (queryOptions: SpannerQueryOptions) =>
            executeQueryOnTarget(snapshot, queryOptions),
        });
      } finally {
        await closeSnapshotQuietly(snapshot);
      }
    };

    return {
      getDialect: (options?: {abortSignal?: AbortSignal}) =>
        resolveDatabaseDialect(sdkDatabase, options?.abortSignal),
      runQuery: (options: SpannerQueryOptions) =>
        withSnapshot((snapshot) => snapshot.runQuery(options), {
          abortSignal: options.abortSignal,
        }),
      withSnapshot,
    };
  }

  private async createSdkClient(): Promise<SpannerSdkClient> {
    const mod = await this.sdkLoader();
    if (!isSpannerSdkModule(mod)) {
      throw new Error(
        `Missing 'Spanner' export from '${SPANNER_MODULE_SPECIFIER}'.`,
      );
    }

    const clientOptions: Record<string, unknown> = {
      userAgent: this.userAgent,
      disableBuiltInMetrics: this.disableBuiltInMetrics,
    };
    if (this.projectId !== undefined) {
      clientOptions['projectId'] = this.projectId;
    }

    if (this.credentials !== undefined) {
      if (isGoogleAuthClient(this.credentials)) {
        clientOptions['authClient'] = wrapSpannerAuthClient(this.credentials);
      } else if (
        typeof this.credentials.token === 'string' &&
        this.credentials.token.length > 0
      ) {
        const token = this.credentials.token;
        clientOptions['authClient'] = {
          getRequestHeaders: async () =>
            new Headers({Authorization: `Bearer ${token}`}),
          getAccessToken: async () => ({token}),
        };
      } else {
        throw new Error(
          'Configured Spanner credentials must provide a non-empty access token or a getRequestHeaders() method.',
        );
      }
    }

    return new mod.Spanner(clientOptions);
  }
}

/**
 * Creates a {@link SpannerClient} configured with the given project,
 * credentials, user agent, and metrics settings.
 */
export function getSpannerClient(
  options: GetSpannerClientOptions = {},
): SpannerClient {
  return new SpannerClient(options);
}
