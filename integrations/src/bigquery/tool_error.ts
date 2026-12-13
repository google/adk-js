/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {isInvocationCancellation} from '@google/adk/internal';

export {isInvocationCancellation};

/**
 * Structured error result returned by BigQuery tools on failure.
 */
export interface BigQueryToolErrorResult {
  status: 'ERROR';
  error_details: string;
}

/**
 * Returns a readable message for any thrown value. Plain objects thrown by
 * SDKs or HTTP clients keep their `message`, or are serialized as JSON, so the
 * result is never `'[object Object]'`.
 */
function getErrorMessage(error: unknown): string {
  if (typeof error === 'string') {
    return error;
  }
  if (typeof error === 'object' && error !== null) {
    if ('message' in error && typeof error.message === 'string') {
      return error.message;
    }
    try {
      const json = JSON.stringify(error);
      if (json !== undefined) {
        return json;
      }
    } catch {
      // Fall through to String() for values that JSON cannot serialize.
    }
  }
  return String(error);
}

function createAbortError(signal: AbortSignal): Error {
  if (signal.reason instanceof Error) {
    return signal.reason;
  }
  const message =
    typeof signal.reason === 'string' && signal.reason.length > 0
      ? signal.reason
      : 'BigQuery tool execution was aborted.';
  const error = new Error(message, {cause: signal.reason});
  error.name = 'AbortError';
  return error;
}

/**
 * Throws an abort error if `signal` has already been aborted.
 */
export function throwIfAborted(signal?: AbortSignal): void {
  if (!signal?.aborted) {
    return;
  }
  throw createAbortError(signal);
}

/**
 * Converts a thrown value into the structured error result returned to the
 * model.
 */
export function toBigQueryToolErrorResult(
  error: unknown,
): BigQueryToolErrorResult {
  return {status: 'ERROR', error_details: getErrorMessage(error)};
}

/**
 * Rethrows `error` when it represents a cancellation for an aborted `signal`;
 * otherwise converts it into a structured {@link BigQueryToolErrorResult}.
 */
export function toBigQueryToolErrorOrThrowCancellation(
  error: unknown,
  signal?: AbortSignal,
): BigQueryToolErrorResult {
  if (isInvocationCancellation(error, signal)) {
    throw error;
  }
  return toBigQueryToolErrorResult(error);
}
