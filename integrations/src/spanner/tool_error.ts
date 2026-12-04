/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {inspect} from 'node:util';

/**
 * Error message returned when a Spanner tool that requires GoogleSQL is
 * invoked against a PostgreSQL-dialect database.
 */
export const POSTGRES_UNSUPPORTED_ERROR =
  'PostgreSQL dialect is not supported.';

/**
 * Structured error result returned by Spanner tools on failure.
 */
export interface SpannerToolErrorResult {
  status: 'ERROR';
  error_details: string;
}

const MAX_CAUSE_DEPTH = 32;

/**
 * Creates an abort error matching `signal.reason` when defined, or a standard
 * `AbortError` `DOMException` otherwise.
 */
export function createSpannerAbortError(signal?: AbortSignal): unknown {
  if (signal && 'reason' in signal && signal.reason !== undefined) {
    return signal.reason;
  }
  return new DOMException('The operation was aborted.', 'AbortError');
}

/**
 * Throws an abort error immediately if `signal` is already aborted.
 */
export function throwIfSpannerAborted(signal?: AbortSignal): void {
  if (signal?.aborted) {
    throw createSpannerAbortError(signal);
  }
}

function keepErrorHandled(): void {}

/**
 * Races `promise` against `signal` abort, ignoring late rejections on the
 * losing branch and detaching the abort listener in `finally`.
 */
export async function raceWithSpannerAbort<T>(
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

/**
 * Recognizes an invocation cancellation within 32 cause levels when `signal` is
 * aborted, guarding against throwing property getters and cyclic chains.
 */
export function isSpannerInvocationCancellation(
  error: unknown,
  signal?: AbortSignal,
): boolean {
  if (!signal?.aborted) {
    return false;
  }
  const seen = new Set<unknown>();
  let current: unknown = error;
  for (let depth = 0; depth < MAX_CAUSE_DEPTH && !seen.has(current); depth++) {
    if (Object.is(current, signal.reason)) {
      return true;
    }
    seen.add(current);
    if (typeof current !== 'object' || current === null) {
      return false;
    }
    try {
      if ('name' in current) {
        const name = current.name;
        if (name === 'AbortError' || name === 'InvocationAbortedError') {
          return true;
        }
      }
      if (!('cause' in current)) {
        return false;
      }
      current = current.cause;
    } catch {
      return false;
    }
  }
  return false;
}

function getErrorMessage(error: unknown): string {
  if (typeof error === 'string') {
    return error;
  }
  if (typeof error === 'object' && error !== null) {
    if ('message' in error && typeof error.message === 'string') {
      return error.message;
    }
    try {
      const serialized = JSON.stringify(error);
      if (serialized !== undefined) {
        return serialized;
      }
    } catch {
      return inspect(error, {depth: null});
    }
    return inspect(error, {depth: null});
  }
  return String(error);
}

/**
 * Converts a thrown value into the structured error payload returned to the
 * model.
 */
export function toSpannerToolErrorResult(
  error: unknown,
): SpannerToolErrorResult {
  return {status: 'ERROR', error_details: getErrorMessage(error)};
}
