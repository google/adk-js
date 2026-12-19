/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Helpers for turning arbitrary thrown values into readable, root-cause
 * messages, so that wrapped, aggregated or HTTP-flavoured failures are not
 * reduced to an empty or generic string when they are reported.
 */

/**
 * Maximum number of characters of an HTTP response body surfaced by
 * {@link formatError} before it is truncated. Bounds both log volume and the
 * exposure of potentially sensitive response payloads.
 */
const MAX_RESPONSE_BODY_LENGTH = 1000;

/** Marker appended to a response body that exceeds {@link MAX_RESPONSE_BODY_LENGTH}. */
const TRUNCATION_MARKER = '... [truncated]';

/** Returned by {@link formatError} when the input carries no usable message. */
const UNKNOWN_ERROR = 'Unknown error';

const DEFAULT_UNTRUSTED_VALUE_PREVIEW_LENGTH = 64;
const UNSAFE_ERROR_CHAR_PATTERN = /[\u007f-\u009f\p{Cf}\p{Zl}\p{Zp}]/gu;

/** Options for {@link formatUntrustedValueForError}. */
export interface FormatUntrustedValueOptions {
  /** Maximum characters kept before appending `'...'`. Defaults to `64`. */
  maxLength?: number;
  /** Whether to keep surrounding JSON double quotes. Defaults to `true`. */
  quoted?: boolean;
}

/** Lowest and highest values treated as an HTTP status code. */
const MIN_HTTP_STATUS = 100;
const MAX_HTTP_STATUS = 599;
const MAX_CAUSE_DEPTH = 32;

/**
 * Narrows an arbitrary value to an indexable record, or `undefined` when it is
 * not a non-null object. Used to safely inspect duck-typed error shapes without
 * resorting to `any`.
 */
function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object'
    ? (value as Record<string, unknown>)
    : undefined;
}

/** Normalizes a plugin notification without changing the caller's thrown value. */
export function toError(error: unknown): Error {
  return error instanceof Error
    ? error
    : new Error('Execution threw a non-Error value.', {cause: error});
}

function hasCancellationCause(
  error: unknown,
  matchReason?: {readonly value: unknown},
): boolean {
  const seen = new Set<unknown>();
  for (let depth = 0; depth < MAX_CAUSE_DEPTH && !seen.has(error); depth++) {
    if (matchReason !== undefined && Object.is(error, matchReason.value)) {
      return true;
    }
    seen.add(error);
    const record = asRecord(error);
    if (!record) {
      return false;
    }
    // Custom thrown objects can have getters that fail. Inspection must not
    // replace the original execution failure.
    try {
      const name = record['name'];
      if (name === 'AbortError' || name === 'InvocationAbortedError') {
        return true;
      }
      if (!('cause' in record)) {
        return false;
      }
      error = record['cause'];
    } catch {
      return false;
    }
  }
  return false;
}

/** Recognizes cancellation within 32 cause levels, only after signal abort. */
export function isInvocationCancellation(
  error: unknown,
  signal?: AbortSignal,
): boolean {
  if (!signal?.aborted) {
    return false;
  }
  return hasCancellationCause(error, {value: signal.reason});
}

/**
 * Recognizes cancellation when `signal` is aborted or when `error` carries an
 * `AbortError` or `InvocationAbortedError` within 32 cause levels.
 */
export function isCancellationError(
  error: unknown,
  signal?: AbortSignal,
): boolean {
  if (signal?.aborted) {
    return true;
  }
  return hasCancellationCause(error);
}

/** Returns the first argument that is a string, or `undefined` if none are. */
function firstString(...values: unknown[]): string | undefined {
  for (const value of values) {
    if (typeof value === 'string') {
      return value;
    }
  }
  return undefined;
}

/** Truncates a response body to {@link MAX_RESPONSE_BODY_LENGTH} characters. */
function truncateBody(body: string): string {
  return body.length > MAX_RESPONSE_BODY_LENGTH
    ? body.slice(0, MAX_RESPONSE_BODY_LENGTH) + TRUNCATION_MARKER
    : body;
}

/**
 * Returns the plain, non-recursive message for a single thrown value.
 *
 * Reads `.message` from any object that carries a string `message` property,
 * and falls back to `String(err)` for primitives and other values.
 */
export function getErrorMessage(err: unknown): string {
  const record = asRecord(err);
  if (record !== undefined && typeof record['message'] === 'string') {
    return record['message'];
  }
  return String(err);
}

/**
 * Extracts synchronously-available HTTP details (status, status text and a
 * truncated response body) from a duck-typed error, or `undefined` when none
 * are present. Several shapes are supported: errors carrying `.status`
 * directly, axios-style errors nesting them under `.response`, and
 * errors that expose the status as a numeric `.code` (as the MCP SDK's
 * `StreamableHTTPError` does). A body is only read when it is already a
 * string, so no async `Response.text()` is ever invoked.
 */
function extractHttpDetails(err: unknown): string | undefined {
  const record = asRecord(err);
  if (record === undefined) {
    return undefined;
  }
  const response = asRecord(record['response']);
  const rawStatus = record['status'] ?? record['code'] ?? response?.['status'];
  const status =
    typeof rawStatus === 'number' &&
    rawStatus >= MIN_HTTP_STATUS &&
    rawStatus <= MAX_HTTP_STATUS
      ? rawStatus
      : undefined;
  const statusText = firstString(
    record['statusText'],
    response?.['statusText'],
  );
  const body = firstString(
    response?.['data'],
    response?.['body'],
    response?.['text'],
  );
  if (status === undefined && body === undefined) {
    return undefined;
  }
  const head =
    status === undefined
      ? 'HTTP error'
      : `HTTP ${status}${statusText === undefined ? '' : ` ${statusText}`}`;
  return body === undefined ? head : `${head}: ${truncateBody(body)}`;
}

/**
 * Recursively flattens aggregate and wrapped errors into a single message.
 * `seen` guards against cyclic `cause`/`errors` graphs.
 */
function formatErrorRecursive(err: unknown, seen: Set<unknown>): string {
  if (err === null || err === undefined) {
    return UNKNOWN_ERROR;
  }
  if (typeof err === 'object') {
    if (seen.has(err)) {
      return getErrorMessage(err);
    }
    seen.add(err);
  }
  if (err instanceof AggregateError && err.errors.length > 0) {
    return err.errors.map((sub) => formatErrorRecursive(sub, seen)).join(' | ');
  }
  const http = extractHttpDetails(err);
  const base = getErrorMessage(err);
  // Cycles (including a direct `err.cause === err`) are handled by `seen`.
  const cause = asRecord(err)?.['cause'];
  const causeMessage =
    cause !== undefined ? formatErrorRecursive(cause, seen) : undefined;
  let message = base.length > 0 ? base : UNKNOWN_ERROR;
  if (http !== undefined) {
    message = `${message} (${http})`;
  }
  if (
    causeMessage !== undefined &&
    http === undefined &&
    !message.includes(causeMessage)
  ) {
    message = `${message}: ${causeMessage}`;
  }
  return message;
}

/**
 * Formats an arbitrary thrown value into a readable, root-cause message.
 *
 * Recursively flattens `AggregateError.errors` (joining leaves with ` | `) and
 * unwraps the `Error.cause` chain, and — when HTTP details are synchronously
 * available — appends the status code and a response-body snippet truncated to
 * 1000 characters with a `... [truncated]` marker. It never throws and is safe
 * on `null`/`undefined` and cyclic error graphs.
 *
 * @param err The thrown or rejected value to format.
 * @return A single human-readable message describing the root cause(s).
 */
export function formatError(err: unknown): string {
  return formatErrorRecursive(err, new Set<unknown>());
}

/**
 * Names the runtime type of `value` for an error message: its constructor name
 * for an object, `typeof` otherwise.
 */
export function describeValueType(value: unknown): string {
  if (value === null) {
    return 'null';
  }
  if (typeof value === 'object') {
    return (
      (value as {constructor?: {name?: string}}).constructor?.name ?? 'object'
    );
  }
  return typeof value;
}

function escapeCodePointForJson(ch: string): string {
  let out = '';
  for (let i = 0; i < ch.length; i++) {
    out += `\\u${ch.charCodeAt(i).toString(16).padStart(4, '0')}`;
  }
  return out;
}

function safeDescribeValueType(value: unknown): string {
  try {
    const typeName = describeValueType(value);
    return typeof typeName === 'string' && typeName.length > 0
      ? typeName
      : 'object';
  } catch {
    return 'object';
  }
}

/**
 * Formats an untrusted value into a truncated, control-character-escaped
 * preview safe for error messages without throwing on symbols, BigInt,
 * circular objects, null-prototype objects, or throwing getters.
 *
 * @throws {RangeError} If `options.maxLength` is not a positive integer.
 */
export function formatUntrustedValueForError(
  value: unknown,
  options?: FormatUntrustedValueOptions,
): string {
  const maxLength =
    options?.maxLength ?? DEFAULT_UNTRUSTED_VALUE_PREVIEW_LENGTH;
  if (
    typeof maxLength !== 'number' ||
    !Number.isInteger(maxLength) ||
    maxLength <= 0
  ) {
    throw new RangeError('maxLength must be a positive integer.');
  }

  const raw =
    typeof value === 'string' ? value : `<${safeDescribeValueType(value)}>`;
  const truncated =
    raw.length > maxLength ? `${raw.slice(0, maxLength)}...` : raw;
  const jsonEncoded = JSON.stringify(truncated);
  const preview =
    options?.quoted === false ? jsonEncoded.slice(1, -1) : jsonEncoded;
  return preview.replace(UNSAFE_ERROR_CHAR_PATTERN, escapeCodePointForJson);
}

/**
 * Formats an operation error payload for error messages, falling back to
 * truncated JSON serialization when {@link formatError} returns a generic
 * placeholder (`'[object Object]'` or `'Unknown error'`).
 */
export function formatOperationError(error: unknown): string {
  let formatted: string;
  try {
    formatted = formatError(error);
  } catch {
    formatted = UNKNOWN_ERROR;
  }
  if (
    (formatted !== '[object Object]' && formatted !== UNKNOWN_ERROR) ||
    asRecord(error) === undefined
  ) {
    return formatted;
  }
  try {
    const serialized = JSON.stringify(error);
    if (serialized && serialized !== '{}' && serialized !== '[]') {
      return truncateBody(serialized);
    }
  } catch {
    // Keep `formatted` when JSON serialization fails (cycles or throwing getters).
  }
  return formatted;
}
