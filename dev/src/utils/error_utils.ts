/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Returns a readable message for a thrown value. Reads a string `message`
 * property when present, so plain error objects do not print as
 * "[object Object]".
 *
 * @param e The thrown value to format.
 * @returns A human-readable error message.
 */
export function getErrorMessage(e: unknown): string {
  if (
    typeof e === 'object' &&
    e !== null &&
    'message' in e &&
    typeof e.message === 'string'
  ) {
    return e.message;
  }
  if (typeof e === 'string') {
    return e;
  }
  try {
    return JSON.stringify(e) ?? String(e);
  } catch {
    return String(e);
  }
}

/**
 * Extracts the string `code` property from an errno-like error object, or
 * returns `undefined` when absent.
 */
export function getErrnoCode(error: unknown): string | undefined {
  if (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    typeof error.code === 'string'
  ) {
    return error.code;
  }
  return undefined;
}
