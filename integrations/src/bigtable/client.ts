/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  type GoogleAuthClient,
  type GoogleCredentials,
  InputValidationError,
  isGoogleAuthClient,
} from '@google/adk';
import {
  assertSafeGcpProjectId,
  assertSafeGcpResourceId,
} from '@google/adk/internal';

import {version} from '../version.js';
import {resolveBigtableMaxQueryResultRows} from './settings.js';
import {
  createBigtableAbortError,
  throwIfBigtableAborted,
} from './tool_error.js';

/**
 * Default User-Agent string sent on Cloud Bigtable API requests from ADK tools.
 */
export const BIGTABLE_USER_AGENT = `adk-bigtable-tool google-adk/${version}`;

const BIGTABLE_MODULE_SPECIFIER = '@google-cloud/bigtable';

/**
 * Metadata describing a Cloud Bigtable instance.
 */
export interface BigtableInstanceInfo {
  project_id: string;
  instance_id: string;
  display_name: string;
  state: string;
  type: string;
  labels: Record<string, string>;
}

/**
 * Result returned by {@link BigtableAdminClient.listInstances}.
 */
export interface BigtableListInstancesResult {
  instances: BigtableInstanceInfo[];
  failedLocations: string[];
}

/**
 * Metadata summary describing a Cloud Bigtable table.
 */
export interface BigtableTableSummary {
  project_id: string;
  instance_id: string;
  table_id: string;
  table_name: string;
}

/**
 * Detailed metadata describing a Cloud Bigtable table and its column families.
 */
export interface BigtableTableInfo {
  project_id: string;
  instance_id: string;
  table_id: string;
  column_families: string[];
}

/**
 * Request options accepted by {@link BigtableAdminClient} methods.
 */
export interface BigtableRequestOptions {
  /**
   * Optional signal used to cancel the request cooperatively.
   */
  abortSignal?: AbortSignal;
}

/**
 * Options for executing a GoogleSQL query via {@link BigtableDataClient.executeQuery}.
 */
export interface BigtableExecuteQueryOptions {
  /**
   * Cloud Bigtable instance ID.
   */
  instanceId: string;

  /**
   * GoogleSQL query text to execute.
   */
  query: string;

  /**
   * Maximum number of rows to collect before marking the result truncated.
   * Must be a positive integer; defaults to `50`.
   */
  maxRows?: number;

  /**
   * Optional signal used to cancel the query cooperatively.
   */
  abortSignal?: AbortSignal;
}

/**
 * Result returned by {@link BigtableDataClient.executeQuery}.
 */
export interface BigtableExecuteQueryResult {
  rows: Array<Record<string, unknown>>;
  truncated: boolean;
}

/**
 * Options for constructing a {@link BigtableAdminClient} or
 * {@link BigtableDataClient}.
 */
export interface GetBigtableClientOptions {
  /**
   * Google Cloud project ID. Falls back to `process.env['GOOGLE_CLOUD_PROJECT']`
   * when omitted or empty.
   */
  projectId?: string;

  /**
   * Credentials to authenticate Bigtable requests. Objects implementing
   * `GoogleAuthClient` (such as `google-auth-library` clients) are wrapped in a
   * `Headers`-normalizing proxy and passed as `authClient`; objects carrying an
   * access `token` are wrapped in a bearer-token `authClient`. When omitted,
   * the SDK uses Application Default Credentials; when provided without a token
   * or `getRequestHeaders`, client creation throws.
   */
  credentials?: GoogleCredentials;

  /**
   * Optional custom user-agent string or list of strings appended to
   * {@link BIGTABLE_USER_AGENT}.
   */
  userAgent?: string | Array<string | undefined | null>;

  /**
   * Whether to enable `@google-cloud/bigtable`'s client-side Cloud Monitoring
   * metrics exporter. Defaults to `false`.
   */
  metricsEnabled?: boolean;
}

/**
 * Internal options extending {@link GetBigtableClientOptions} with an SDK
 * loader seam for tests. Not re-exported from the package barrel.
 */
export interface InternalGetBigtableClientOptions extends GetBigtableClientOptions {
  sdkLoader?: () => Promise<unknown>;
}

interface BigtableSdkInstanceMetadata {
  name?: string | null;
  displayName?: string | null;
  state?: string | number | null;
  type?: string | number | null;
  labels?: Record<string, string> | null;
}

interface BigtableSdkTableMetadata {
  name?: string | null;
  columnFamilies?: Record<string, unknown> | null;
}

interface BigtableSdkFamily {
  id?: string;
  name?: string;
}

interface BigtableSdkTable {
  id?: string;
  name?: string;
  metadata?: BigtableSdkTableMetadata | null;
  getFamilies: () => Promise<[BigtableSdkFamily[]?, Record<string, unknown>?]>;
}

interface BigtableReadableStream {
  on(event: string, listener: (...args: unknown[]) => void): this;
  once?(event: string, listener: (...args: unknown[]) => void): this;
  removeListener?(event: string, listener: (...args: unknown[]) => void): this;
  off?(event: string, listener: (...args: unknown[]) => void): this;
  destroy?(error?: Error): void;
  end?(): void;
  pause?(): void;
}

interface BigtableSdkInstance {
  id?: string;
  name?: string;
  displayName?: string | null;
  state?: string | number | null;
  type?: string | number | null;
  labels?: Record<string, string> | null;
  metadata?: BigtableSdkInstanceMetadata | null;
  getMetadata: () => Promise<[BigtableSdkInstanceMetadata?]>;
  getTables: () => Promise<[BigtableSdkTable[]?]>;
  table: (tableId: string) => BigtableSdkTable;
  prepareStatement?: (options: {query: string}) => Promise<[unknown]>;
  createExecuteQueryStream?: (options: {
    preparedStatement: unknown;
  }) => BigtableReadableStream;
  executeQuery?: (options: {
    preparedStatement: unknown;
  }) => Promise<[unknown[]?]>;
}

interface BigtableSdkClient {
  projectId?: string;
  getInstances: () => Promise<
    [BigtableSdkInstance[]?, string[]?, {failedLocations?: string[] | null}?]
  >;
  instance: (instanceId: string) => BigtableSdkInstance;
  close?: () => void | Promise<unknown>;
}

interface BigtableSdkModule {
  Bigtable: new (options: Record<string, unknown>) => BigtableSdkClient;
}

interface NamedListLike {
  values: unknown[];
  fieldMapping?: {
    fieldNames?: Array<string | null>;
  };
  getFieldNameAtIndex?: (index: number) => string | null;
}

interface IterableMapLike {
  entries: () => Iterable<[unknown, unknown]>;
}

const MAX_BIGTABLE_TABLE_ID_LENGTH = 128;
const BIGTABLE_TABLE_ID_RE = /^[A-Za-z0-9_][A-Za-z0-9_.-]*$/;

function nonEmptyString(value?: string): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

function resolveValidatedBigtableProjectId(
  projectId: unknown,
): string | undefined {
  if (projectId !== undefined && typeof projectId !== 'string') {
    return assertSafeGcpProjectId(projectId, 'projectId');
  }
  const resolvedProjectId =
    nonEmptyString(projectId) ??
    nonEmptyString(process.env['GOOGLE_CLOUD_PROJECT']);
  return resolvedProjectId !== undefined
    ? assertSafeGcpProjectId(resolvedProjectId, 'projectId')
    : undefined;
}

function assertSafeBigtableTableId(value: unknown, label = 'tableId'): string {
  if (typeof value !== 'string' || value.length === 0) {
    throw new InputValidationError(`${label} must be a non-empty string.`);
  }
  if (value.length > MAX_BIGTABLE_TABLE_ID_LENGTH) {
    throw new InputValidationError(
      `${label} must not exceed ${MAX_BIGTABLE_TABLE_ID_LENGTH} characters.`,
    );
  }
  if (value.includes('..') || !BIGTABLE_TABLE_ID_RE.test(value)) {
    throw new InputValidationError(
      `Invalid ${label}: must match ${BIGTABLE_TABLE_ID_RE.source} without '..'.`,
    );
  }
  return value;
}

function buildUserAgent(
  customUserAgent?: string | Array<string | undefined | null>,
): string {
  const parts = [BIGTABLE_USER_AGENT];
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

function formatHeaderValue(value: unknown): string | undefined {
  if (typeof value === 'string') {
    return value;
  }
  if (typeof value === 'number' || typeof value === 'boolean') {
    return `${value}`;
  }
  return undefined;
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
    const forEachFn = raw.forEach as (
      cb: (value: unknown, key: string) => void,
    ) => void;
    forEachFn.call(raw, (value, key) => {
      const formatted = formatHeaderValue(value);
      if (formatted !== undefined) {
        headers.set(key, formatted);
      }
    });
    return headers;
  }
  for (const [key, value] of Object.entries(raw)) {
    const formatted = formatHeaderValue(value);
    if (formatted !== undefined) {
      headers.set(key, formatted);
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
 * Wraps a `GoogleAuthClient` in a prototype-preserving `Proxy` so that
 * `getRequestHeaders()` (and nested `getClient()` clients) always resolve to a
 * `Headers` instance, as required by `google-gax` v6 (`headers.forEach(...)`).
 * Uses a prototype-cloned shadow target when `authClient` is frozen or defines
 * read-only non-configurable properties on those methods.
 */
function wrapBigtableAuthClient(
  authClient: GoogleAuthClient,
): GoogleAuthClient {
  const needsShadowTarget =
    !Object.isExtensible(authClient) ||
    isReadOnlyNonConfigurableOwn(authClient, 'getRequestHeaders') ||
    isReadOnlyNonConfigurableOwn(authClient, 'getClient');
  // Proxy target matches authClient's prototype so instanceof checks survive.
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
    return isGoogleAuthClient(nested) ? wrapBigtableAuthClient(nested) : nested;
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

function buildBigtableAuthClient(
  credentials: GoogleCredentials,
): GoogleAuthClient {
  if (isGoogleAuthClient(credentials)) {
    return wrapBigtableAuthClient(credentials);
  }
  if (typeof credentials.token === 'string' && credentials.token.length > 0) {
    const token = credentials.token;
    return {
      getRequestHeaders: async () =>
        new Headers({Authorization: `Bearer ${token}`}),
      getAccessToken: async () => ({token}),
    };
  }
  throw new Error(
    'Configured Bigtable credentials must provide a non-empty access token or implement getRequestHeaders().',
  );
}

async function importBigtableModule(
  specifier = BIGTABLE_MODULE_SPECIFIER,
): Promise<unknown> {
  try {
    return await import(specifier);
  } catch (cause: unknown) {
    throw new Error(
      `Bigtable integration requires the optional '${BIGTABLE_MODULE_SPECIFIER}' package. ` +
        `Install it with: npm install ${BIGTABLE_MODULE_SPECIFIER}`,
      {cause},
    );
  }
}

function isBigtableSdkModule(mod: unknown): mod is BigtableSdkModule {
  return (
    typeof mod === 'object' &&
    mod !== null &&
    'Bigtable' in mod &&
    typeof mod.Bigtable === 'function'
  );
}

function keepErrorHandled(): void {}

function raceWithAbort<T>(
  promise: Promise<T>,
  abortSignal?: AbortSignal,
): Promise<T> {
  if (!abortSignal) {
    return promise;
  }
  const racedPromise = Promise.resolve(promise);
  void racedPromise.catch(keepErrorHandled);
  if (abortSignal.aborted) {
    return Promise.reject(createBigtableAbortError(abortSignal));
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => {
      reject(createBigtableAbortError(abortSignal));
    };
    abortSignal.addEventListener('abort', onAbort, {once: true});
    racedPromise.then(
      (value) => {
        abortSignal.removeEventListener('abort', onAbort);
        resolve(value);
      },
      (error: unknown) => {
        abortSignal.removeEventListener('abort', onAbort);
        reject(error);
      },
    );
  });
}

function extractShortId(resourceNameOrId: string, segment: string): string {
  const marker = `/${segment}/`;
  const idx = resourceNameOrId.lastIndexOf(marker);
  if (idx !== -1) {
    return resourceNameOrId.slice(idx + marker.length);
  }
  return resourceNameOrId;
}

const BIGTABLE_PROJECT_ID_PLACEHOLDER = '{{projectId}}';
const MIN_SAFE_BIGINT = BigInt(Number.MIN_SAFE_INTEGER);
const MAX_SAFE_BIGINT = BigInt(Number.MAX_SAFE_INTEGER);

function resolveProjectIdCandidate(value?: string | null): string | undefined {
  if (
    typeof value === 'string' &&
    value.length > 0 &&
    value !== BIGTABLE_PROJECT_ID_PLACEHOLDER
  ) {
    return value;
  }
  return undefined;
}

function nonPlaceholderResourceName(value?: string | null): string | undefined {
  if (
    typeof value === 'string' &&
    value.length > 0 &&
    !value.includes(BIGTABLE_PROJECT_ID_PLACEHOLDER)
  ) {
    return value;
  }
  return undefined;
}

function extractProjectFromResourceName(
  resourceName?: string | null,
): string | undefined {
  if (!resourceName) {
    return undefined;
  }
  const match = /^projects\/([^/]+)/.exec(resourceName);
  return resolveProjectIdCandidate(match?.[1]);
}

function normalizeInstanceState(
  value: string | number | null | undefined,
): string {
  if (value === undefined || value === null) {
    return 'STATE_NOT_KNOWN';
  }
  if (value === 0 || value === 'STATE_NOT_KNOWN' || value === '0') {
    return 'STATE_NOT_KNOWN';
  }
  if (value === 1 || value === 'READY' || value === '1') {
    return 'READY';
  }
  if (value === 2 || value === 'CREATING' || value === '2') {
    return 'CREATING';
  }
  return `UNKNOWN_STATE_${value}`;
}

function normalizeInstanceType(
  value: string | number | null | undefined,
): string {
  if (value === undefined || value === null) {
    return 'TYPE_UNSPECIFIED';
  }
  if (value === 0 || value === 'TYPE_UNSPECIFIED' || value === '0') {
    return 'TYPE_UNSPECIFIED';
  }
  if (value === 1 || value === 'PRODUCTION' || value === '1') {
    return 'PRODUCTION';
  }
  if (value === 2 || value === 'DEVELOPMENT' || value === '2') {
    return 'DEVELOPMENT';
  }
  return `UNKNOWN_TYPE_${value}`;
}

function copyLabels(
  labels?: Record<string, string> | null,
): Record<string, string> {
  const result: Record<string, string> = {};
  if (!labels || typeof labels !== 'object') {
    return result;
  }
  for (const key of Object.keys(labels)) {
    const value = labels[key];
    if (typeof value === 'string') {
      Object.defineProperty(result, key, {
        value,
        enumerable: true,
        writable: true,
        configurable: true,
      });
    }
  }
  return result;
}

function isNamedListLike(value: unknown): value is NamedListLike {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return false;
  }
  if (!('values' in value) || !Array.isArray(value.values)) {
    return false;
  }
  const hasFieldGetter =
    'getFieldNameAtIndex' in value &&
    typeof value.getFieldNameAtIndex === 'function';
  const hasFieldMapping =
    'fieldMapping' in value &&
    typeof value.fieldMapping === 'object' &&
    value.fieldMapping !== null &&
    'fieldNames' in value.fieldMapping &&
    Array.isArray(value.fieldMapping.fieldNames);
  return hasFieldGetter || hasFieldMapping;
}

function isIterableMapLike(value: unknown): value is IterableMapLike {
  if (value instanceof Map) {
    return true;
  }
  if (typeof value !== 'object' || value === null) {
    return false;
  }
  if (!('entries' in value) || typeof value.entries !== 'function') {
    return false;
  }
  return (
    Symbol.toStringTag in value && value[Symbol.toStringTag] === 'EncodedKeyMap'
  );
}

function formatMapKey(key: unknown): string {
  if (typeof key === 'string') {
    return key;
  }
  if (key instanceof Uint8Array) {
    return Buffer.from(key).toString('base64');
  }
  if (key === null) {
    return 'null';
  }
  if (
    typeof key === 'bigint' ||
    typeof key === 'number' ||
    typeof key === 'boolean'
  ) {
    return `${key}`;
  }
  return 'unknown';
}

function normalizeBigInt(value: bigint): number | string {
  if (value >= MIN_SAFE_BIGINT && value <= MAX_SAFE_BIGINT) {
    return Number(value);
  }
  return value.toString();
}

function unwrapBigtableValue(
  value: unknown,
  seen: WeakSet<object> = new WeakSet(),
): unknown {
  if (typeof value === 'bigint') {
    return normalizeBigInt(value);
  }
  if (typeof value !== 'object' || value === null) {
    return value;
  }
  if (value instanceof Uint8Array) {
    return Buffer.from(value).toString('base64');
  }
  if (seen.has(value)) {
    return value;
  }
  if (isNamedListLike(value)) {
    seen.add(value);
    try {
      const record: Record<string, unknown> = {};
      for (let i = 0; i < value.values.length; i += 1) {
        const rawName =
          value.getFieldNameAtIndex?.(i) ?? value.fieldMapping?.fieldNames?.[i];
        const fieldName =
          typeof rawName === 'string' && rawName.length > 0 ? rawName : `_${i}`;
        Object.defineProperty(record, fieldName, {
          value: unwrapBigtableValue(value.values[i], seen),
          enumerable: true,
          writable: true,
          configurable: true,
        });
      }
      return record;
    } finally {
      seen.delete(value);
    }
  }
  if (isIterableMapLike(value)) {
    seen.add(value);
    try {
      const record: Record<string, unknown> = {};
      for (const [k, v] of value.entries()) {
        Object.defineProperty(record, formatMapKey(k), {
          value: unwrapBigtableValue(v, seen),
          enumerable: true,
          writable: true,
          configurable: true,
        });
      }
      return record;
    } finally {
      seen.delete(value);
    }
  }
  if (Array.isArray(value)) {
    seen.add(value);
    try {
      return value.map((item) => unwrapBigtableValue(item, seen));
    } finally {
      seen.delete(value);
    }
  }
  if (isPlainObject(value)) {
    seen.add(value);
    try {
      const record: Record<string, unknown> = {};
      for (const key of Object.keys(value)) {
        Object.defineProperty(record, key, {
          value: unwrapBigtableValue(value[key], seen),
          enumerable: true,
          writable: true,
          configurable: true,
        });
      }
      return record;
    } finally {
      seen.delete(value);
    }
  }
  return value;
}

function normalizeQueryRow(rawRow: unknown): Record<string, unknown> {
  if (isNamedListLike(rawRow)) {
    const unwrapped = unwrapBigtableValue(rawRow);
    if (isPlainObject(unwrapped)) {
      return unwrapped;
    }
  }
  if (
    typeof rawRow === 'object' &&
    rawRow !== null &&
    'fields' in rawRow &&
    (isPlainObject(rawRow.fields) || rawRow.fields instanceof Map)
  ) {
    const unwrapped = unwrapBigtableValue(rawRow.fields);
    if (isPlainObject(unwrapped)) {
      return unwrapped;
    }
  }
  if (isPlainObject(rawRow)) {
    const unwrapped = unwrapBigtableValue(rawRow);
    if (isPlainObject(unwrapped)) {
      return unwrapped;
    }
  }
  const fallback: Record<string, unknown> = {};
  Object.defineProperty(fallback, 'value', {
    value: unwrapBigtableValue(rawRow),
    enumerable: true,
    writable: true,
    configurable: true,
  });
  return fallback;
}

function detachStreamListeners(
  stream: BigtableReadableStream,
  handlers: Array<[string, (...args: unknown[]) => void]>,
): void {
  for (const [event, handler] of handlers) {
    if (typeof stream.off === 'function') {
      stream.off(event, handler);
    } else if (typeof stream.removeListener === 'function') {
      stream.removeListener(event, handler);
    }
  }
}

function stopStream(stream: BigtableReadableStream): void {
  if (typeof stream.pause === 'function') {
    try {
      stream.pause();
    } catch {
      // Ignore stream teardown errors after settling.
    }
  }
  if (typeof stream.end === 'function') {
    try {
      stream.end();
    } catch {
      // Ignore stream teardown errors after settling.
    }
  }
  if (typeof stream.destroy === 'function') {
    try {
      stream.destroy();
    } catch {
      // Ignore stream teardown errors after settling.
    }
  }
}

function collectQueryStream(
  stream: BigtableReadableStream,
  maxRows: number,
  abortSignal?: AbortSignal,
): Promise<BigtableExecuteQueryResult> {
  return new Promise<BigtableExecuteQueryResult>((resolve, reject) => {
    const rows: Array<Record<string, unknown>> = [];
    let truncated = false;
    let settled = false;

    const cleanup = () => {
      detachStreamListeners(stream, [
        ['data', onData],
        ['error', onError],
        ['end', onEnd],
        ['close', onClose],
      ]);
      abortSignal?.removeEventListener('abort', onAbort);
      // Keep a no-op error listener attached so async teardown emissions do
      // not raise an uncaught EventEmitter 'error' event.
      stream.on('error', keepErrorHandled);
    };

    const finishResolve = () => {
      if (settled) {
        return;
      }
      settled = true;
      cleanup();
      resolve({rows, truncated});
    };

    const finishReject = (error: unknown) => {
      if (settled) {
        return;
      }
      settled = true;
      cleanup();
      reject(error);
    };

    const onAbort = () => {
      if (settled) {
        return;
      }
      settled = true;
      cleanup();
      const abortError = createBigtableAbortError(abortSignal);
      stopStream(stream);
      reject(abortError);
    };

    const onData = (rawRow: unknown) => {
      if (settled) {
        return;
      }
      if (abortSignal?.aborted) {
        onAbort();
        return;
      }
      if (rows.length >= maxRows) {
        truncated = true;
        settled = true;
        cleanup();
        stopStream(stream);
        resolve({rows, truncated});
        return;
      }
      let normalizedRow: Record<string, unknown>;
      try {
        normalizedRow = normalizeQueryRow(rawRow);
      } catch (error: unknown) {
        settled = true;
        cleanup();
        stopStream(stream);
        reject(error);
        return;
      }
      rows.push(normalizedRow);
    };

    const onEnd = () => {
      finishResolve();
    };

    const onClose = () => {
      finishResolve();
    };

    const onError = (error: unknown) => {
      finishReject(error);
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

async function createBigtableSdkClient(options: {
  projectId?: string;
  credentials?: GoogleCredentials;
  userAgent: string;
  metricsEnabled: boolean;
  sdkLoader: () => Promise<unknown>;
}): Promise<BigtableSdkClient> {
  const mod = await options.sdkLoader();
  if (!isBigtableSdkModule(mod)) {
    throw new Error(
      `Missing 'Bigtable' export from '${BIGTABLE_MODULE_SPECIFIER}'.`,
    );
  }
  const clientOptions: Record<string, unknown> = {
    userAgent: options.userAgent,
    'grpc.primary_user_agent': options.userAgent,
    metricsEnabled: options.metricsEnabled,
  };
  if (options.projectId !== undefined) {
    clientOptions['projectId'] = options.projectId;
  }
  if (options.credentials !== undefined) {
    clientOptions['authClient'] = buildBigtableAuthClient(options.credentials);
  }
  return new mod.Bigtable(clientOptions);
}

const BIGTABLE_ADMIN_CLIENT_SIGNATURE_SYMBOL = Symbol.for(
  'google.adk.bigtableAdminClient',
);

/**
 * Type guard checking whether an object is an instance of
 * {@link BigtableAdminClient}.
 */
export function isBigtableAdminClient(
  obj: unknown,
): obj is BigtableAdminClient {
  return (
    typeof obj === 'object' &&
    obj !== null &&
    BIGTABLE_ADMIN_CLIENT_SIGNATURE_SYMBOL in obj &&
    obj[BIGTABLE_ADMIN_CLIENT_SIGNATURE_SYMBOL] === true
  );
}

/**
 * Lazy-loading Cloud Bigtable admin client wrapping `@google-cloud/bigtable`
 * for instance and table metadata inspection.
 */
export class BigtableAdminClient {
  readonly [BIGTABLE_ADMIN_CLIENT_SIGNATURE_SYMBOL] = true;

  /**
   * Google Cloud project ID resolved from options or `GOOGLE_CLOUD_PROJECT`.
   */
  readonly projectId?: string;

  /**
   * Credentials configured for Bigtable requests.
   */
  readonly credentials?: GoogleCredentials;

  /**
   * User-Agent string applied to created SDK clients.
   */
  readonly userAgent: string;

  /**
   * Whether `@google-cloud/bigtable` client-side metrics are enabled.
   */
  readonly metricsEnabled: boolean;

  private readonly sdkLoader: () => Promise<unknown>;
  private sdkClientPromise?: Promise<BigtableSdkClient>;

  /**
   * Creates a {@link BigtableAdminClient} configured with project ID,
   * credentials, user agent, and metrics settings.
   *
   * @throws {InputValidationError} If a supplied `options.projectId` is not a
   *     string or if the resolved project ID fails `assertSafeGcpProjectId`.
   */
  constructor(options: GetBigtableClientOptions = {}) {
    this.projectId = resolveValidatedBigtableProjectId(options.projectId);
    this.credentials = options.credentials;
    this.userAgent = buildUserAgent(options.userAgent);
    this.metricsEnabled = options.metricsEnabled ?? false;
    this.sdkLoader =
      (options as InternalGetBigtableClientOptions).sdkLoader ??
      (() => importBigtableModule());
  }

  private getSdkClient(abortSignal?: AbortSignal): Promise<BigtableSdkClient> {
    throwIfBigtableAborted(abortSignal);
    if (!this.sdkClientPromise) {
      const cached = createBigtableSdkClient({
        projectId: this.projectId,
        credentials: this.credentials,
        userAgent: this.userAgent,
        metricsEnabled: this.metricsEnabled,
        sdkLoader: this.sdkLoader,
      }).catch((error: unknown) => {
        if (this.sdkClientPromise === cached) {
          this.sdkClientPromise = undefined;
        }
        throw error;
      });
      this.sdkClientPromise = cached;
    }
    return raceWithAbort(this.sdkClientPromise, abortSignal);
  }

  /**
   * Lists Cloud Bigtable instances in the configured project along with any
   * locations whose instances could not be queried.
   */
  async listInstances(
    options?: BigtableRequestOptions,
  ): Promise<BigtableListInstancesResult> {
    const abortSignal = options?.abortSignal;
    const sdkClient = await this.getSdkClient(abortSignal);
    throwIfBigtableAborted(abortSignal);
    const [rawInstances = [], rawFailedLocations, apiResponse] =
      await raceWithAbort(sdkClient.getInstances(), abortSignal);
    throwIfBigtableAborted(abortSignal);

    const failedLocationsSource =
      rawFailedLocations ?? apiResponse?.failedLocations ?? [];
    const failedLocations = failedLocationsSource.filter(
      (loc): loc is string => typeof loc === 'string',
    );

    const instances: BigtableInstanceInfo[] = rawInstances.map((instance) => {
      const meta = instance.metadata;
      const resourceName = meta?.name ?? instance.name ?? '';
      const instanceId = extractShortId(
        nonEmptyString(instance.id) ?? resourceName,
        'instances',
      );
      const projectId =
        this.projectId ??
        extractProjectFromResourceName(meta?.name) ??
        extractProjectFromResourceName(instance.name) ??
        resolveProjectIdCandidate(sdkClient.projectId) ??
        '';
      return {
        project_id: projectId,
        instance_id: instanceId,
        display_name: meta?.displayName ?? instance.displayName ?? '',
        state: normalizeInstanceState(meta?.state ?? instance.state),
        type: normalizeInstanceType(meta?.type ?? instance.type),
        labels: copyLabels(meta?.labels ?? instance.labels),
      };
    });

    return {instances, failedLocations};
  }

  /**
   * Fetches metadata for a single Cloud Bigtable instance.
   *
   * @throws {InputValidationError} If `instanceId` fails
   *     `assertSafeGcpResourceId`.
   */
  async getInstanceInfo(
    instanceId: string,
    options?: BigtableRequestOptions,
  ): Promise<BigtableInstanceInfo> {
    const abortSignal = options?.abortSignal;
    throwIfBigtableAborted(abortSignal);
    const safeInstanceId = assertSafeGcpResourceId(instanceId, 'instanceId');
    const sdkClient = await this.getSdkClient(abortSignal);
    throwIfBigtableAborted(abortSignal);
    const instance = sdkClient.instance(safeInstanceId);
    const [metadata] = await raceWithAbort(instance.getMetadata(), abortSignal);
    throwIfBigtableAborted(abortSignal);

    const resourceName = metadata?.name ?? instance.name ?? '';
    const resolvedInstanceId = extractShortId(
      nonEmptyString(instance.id) ??
        nonEmptyString(resourceName) ??
        safeInstanceId,
      'instances',
    );
    const projectId =
      this.projectId ??
      extractProjectFromResourceName(metadata?.name) ??
      extractProjectFromResourceName(instance.name) ??
      resolveProjectIdCandidate(sdkClient.projectId) ??
      '';

    return {
      project_id: projectId,
      instance_id: resolvedInstanceId,
      display_name: metadata?.displayName ?? instance.displayName ?? '',
      state: normalizeInstanceState(metadata?.state ?? instance.state),
      type: normalizeInstanceType(metadata?.type ?? instance.type),
      labels: copyLabels(metadata?.labels ?? instance.labels),
    };
  }

  /**
   * Lists tables within a Cloud Bigtable instance.
   *
   * @throws {InputValidationError} If `instanceId` fails
   *     `assertSafeGcpResourceId`.
   */
  async listTables(
    instanceId: string,
    options?: BigtableRequestOptions,
  ): Promise<BigtableTableSummary[]> {
    const abortSignal = options?.abortSignal;
    throwIfBigtableAborted(abortSignal);
    const safeInstanceId = assertSafeGcpResourceId(instanceId, 'instanceId');
    const sdkClient = await this.getSdkClient(abortSignal);
    throwIfBigtableAborted(abortSignal);
    const instance = sdkClient.instance(safeInstanceId);
    const [rawTables = []] = await raceWithAbort(
      instance.getTables(),
      abortSignal,
    );
    throwIfBigtableAborted(abortSignal);

    return rawTables.map((table) => {
      const resourceName = table.metadata?.name ?? table.name ?? '';
      const tableId = extractShortId(
        nonEmptyString(table.id) ?? resourceName,
        'tables',
      );
      const projectId =
        this.projectId ??
        extractProjectFromResourceName(table.metadata?.name) ??
        extractProjectFromResourceName(table.name) ??
        extractProjectFromResourceName(instance.metadata?.name) ??
        extractProjectFromResourceName(instance.name) ??
        resolveProjectIdCandidate(sdkClient.projectId) ??
        '';
      const resolvedResourceName =
        nonPlaceholderResourceName(table.metadata?.name) ??
        nonPlaceholderResourceName(table.name);
      const tableName =
        resolvedResourceName ??
        (projectId
          ? `projects/${projectId}/instances/${safeInstanceId}/tables/${tableId}`
          : tableId);
      return {
        project_id: projectId,
        instance_id: safeInstanceId,
        table_id: tableId,
        table_name: tableName,
      };
    });
  }

  /**
   * Fetches column family metadata for a single Cloud Bigtable table.
   *
   * @throws {InputValidationError} If `instanceId` fails
   *     `assertSafeGcpResourceId` or `tableId` is not a valid Bigtable table ID.
   */
  async getTableInfo(
    instanceId: string,
    tableId: string,
    options?: BigtableRequestOptions,
  ): Promise<BigtableTableInfo> {
    const abortSignal = options?.abortSignal;
    throwIfBigtableAborted(abortSignal);
    const safeInstanceId = assertSafeGcpResourceId(instanceId, 'instanceId');
    const safeTableId = assertSafeBigtableTableId(tableId, 'tableId');
    const sdkClient = await this.getSdkClient(abortSignal);
    throwIfBigtableAborted(abortSignal);
    const instance = sdkClient.instance(safeInstanceId);
    const table = instance.table(safeTableId);
    const [families, rawFamilies] = await raceWithAbort(
      table.getFamilies(),
      abortSignal,
    );
    throwIfBigtableAborted(abortSignal);

    const columnFamilies = Array.isArray(families)
      ? families.map((family) =>
          extractShortId(
            nonEmptyString(family.id) ?? family.name ?? '',
            'columnFamilies',
          ),
        )
      : rawFamilies && typeof rawFamilies === 'object'
        ? Object.keys(rawFamilies)
        : [];

    const projectId =
      this.projectId ??
      extractProjectFromResourceName(table.metadata?.name) ??
      extractProjectFromResourceName(table.name) ??
      extractProjectFromResourceName(instance.metadata?.name) ??
      extractProjectFromResourceName(instance.name) ??
      resolveProjectIdCandidate(sdkClient.projectId) ??
      '';

    return {
      project_id: projectId,
      instance_id: extractShortId(
        nonEmptyString(instance.id) ?? safeInstanceId,
        'instances',
      ),
      table_id: extractShortId(
        nonEmptyString(table.id) ?? safeTableId,
        'tables',
      ),
      column_families: columnFamilies,
    };
  }

  /**
   * Closes the underlying `@google-cloud/bigtable` client if it was created.
   */
  async close(): Promise<void> {
    const pending = this.sdkClientPromise;
    this.sdkClientPromise = undefined;
    if (!pending) {
      return;
    }
    let sdkClient: BigtableSdkClient;
    try {
      sdkClient = await pending;
    } catch {
      return;
    }
    if (typeof sdkClient.close === 'function') {
      await sdkClient.close();
    }
  }
}

/**
 * Creates a {@link BigtableAdminClient} configured with project ID,
 * credentials, and the ADK Bigtable User-Agent.
 *
 * @throws {InputValidationError} If a supplied `options.projectId` is not a
 *     string or if the resolved project ID fails `assertSafeGcpProjectId`.
 */
export function getBigtableAdminClient(
  options: GetBigtableClientOptions = {},
): BigtableAdminClient {
  return new BigtableAdminClient(options);
}

const BIGTABLE_DATA_CLIENT_SIGNATURE_SYMBOL = Symbol.for(
  'google.adk.bigtableDataClient',
);

/**
 * Type guard checking whether an object is an instance of
 * {@link BigtableDataClient}.
 */
export function isBigtableDataClient(obj: unknown): obj is BigtableDataClient {
  return (
    typeof obj === 'object' &&
    obj !== null &&
    BIGTABLE_DATA_CLIENT_SIGNATURE_SYMBOL in obj &&
    obj[BIGTABLE_DATA_CLIENT_SIGNATURE_SYMBOL] === true
  );
}

/**
 * Lazy-loading Cloud Bigtable data client wrapping `@google-cloud/bigtable`
 * for GoogleSQL query execution.
 */
export class BigtableDataClient {
  readonly [BIGTABLE_DATA_CLIENT_SIGNATURE_SYMBOL] = true;

  /**
   * Google Cloud project ID resolved from options or `GOOGLE_CLOUD_PROJECT`.
   */
  readonly projectId?: string;

  /**
   * Credentials configured for Bigtable requests.
   */
  readonly credentials?: GoogleCredentials;

  /**
   * User-Agent string applied to created SDK clients.
   */
  readonly userAgent: string;

  /**
   * Whether `@google-cloud/bigtable` client-side metrics are enabled.
   */
  readonly metricsEnabled: boolean;

  private readonly sdkLoader: () => Promise<unknown>;
  private sdkClientPromise?: Promise<BigtableSdkClient>;

  /**
   * Creates a {@link BigtableDataClient} configured with project ID,
   * credentials, user agent, and metrics settings.
   *
   * @throws {InputValidationError} If a supplied `options.projectId` is not a
   *     string or if the resolved project ID fails `assertSafeGcpProjectId`.
   */
  constructor(options: GetBigtableClientOptions = {}) {
    this.projectId = resolveValidatedBigtableProjectId(options.projectId);
    this.credentials = options.credentials;
    this.userAgent = buildUserAgent(options.userAgent);
    this.metricsEnabled = options.metricsEnabled ?? false;
    this.sdkLoader =
      (options as InternalGetBigtableClientOptions).sdkLoader ??
      (() => importBigtableModule());
  }

  private getSdkClient(abortSignal?: AbortSignal): Promise<BigtableSdkClient> {
    throwIfBigtableAborted(abortSignal);
    if (!this.sdkClientPromise) {
      const cached = createBigtableSdkClient({
        projectId: this.projectId,
        credentials: this.credentials,
        userAgent: this.userAgent,
        metricsEnabled: this.metricsEnabled,
        sdkLoader: this.sdkLoader,
      }).catch((error: unknown) => {
        if (this.sdkClientPromise === cached) {
          this.sdkClientPromise = undefined;
        }
        throw error;
      });
      this.sdkClientPromise = cached;
    }
    return raceWithAbort(this.sdkClientPromise, abortSignal);
  }

  /**
   * Prepares and executes a GoogleSQL query against a Cloud Bigtable instance,
   * capping returned rows at `maxRows` (default `50`) and setting `truncated`
   * to `true` only when more than `maxRows` rows are produced.
   *
   * @throws {InputValidationError} If `options.instanceId` fails
   *     `assertSafeGcpResourceId`.
   */
  async executeQuery(
    options: BigtableExecuteQueryOptions,
  ): Promise<BigtableExecuteQueryResult> {
    const abortSignal = options.abortSignal;
    throwIfBigtableAborted(abortSignal);
    const safeInstanceId = assertSafeGcpResourceId(
      options.instanceId,
      'instanceId',
    );
    const maxRows = resolveBigtableMaxQueryResultRows(options.maxRows);

    const sdkClient = await this.getSdkClient(abortSignal);
    throwIfBigtableAborted(abortSignal);
    const instance = sdkClient.instance(safeInstanceId);

    if (typeof instance.prepareStatement !== 'function') {
      throw new Error(
        `Installed '${BIGTABLE_MODULE_SPECIFIER}' does not support Instance.prepareStatement(). Upgrade to @google-cloud/bigtable >= 7.5.1.`,
      );
    }

    const [preparedStatement] = await raceWithAbort(
      instance.prepareStatement({query: options.query}),
      abortSignal,
    );
    throwIfBigtableAborted(abortSignal);

    if (typeof instance.createExecuteQueryStream === 'function') {
      const stream = instance.createExecuteQueryStream({preparedStatement});
      return collectQueryStream(stream, maxRows, abortSignal);
    }

    if (typeof instance.executeQuery === 'function') {
      const [rawRows = []] = await raceWithAbort(
        instance.executeQuery({preparedStatement}),
        abortSignal,
      );
      throwIfBigtableAborted(abortSignal);
      const truncated = rawRows.length > maxRows;
      const rows = rawRows
        .slice(0, maxRows)
        .map((row) => normalizeQueryRow(row));
      return {rows, truncated};
    }

    throw new Error(
      `Installed '${BIGTABLE_MODULE_SPECIFIER}' does not support SQL query execution on Instance.`,
    );
  }

  /**
   * Closes the underlying `@google-cloud/bigtable` client if it was created.
   */
  async close(): Promise<void> {
    const pending = this.sdkClientPromise;
    this.sdkClientPromise = undefined;
    if (!pending) {
      return;
    }
    let sdkClient: BigtableSdkClient;
    try {
      sdkClient = await pending;
    } catch {
      return;
    }
    if (typeof sdkClient.close === 'function') {
      await sdkClient.close();
    }
  }
}

/**
 * Creates a {@link BigtableDataClient} configured with project ID,
 * credentials, and the ADK Bigtable User-Agent.
 *
 * @throws {InputValidationError} If a supplied `options.projectId` is not a
 *     string or if the resolved project ID fails `assertSafeGcpProjectId`.
 */
export function getBigtableDataClient(
  options: GetBigtableClientOptions = {},
): BigtableDataClient {
  return new BigtableDataClient(options);
}
