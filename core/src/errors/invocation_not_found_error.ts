/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {NotFoundError} from './not_found_error.js';

const INVOCATION_NOT_FOUND_ERROR_SIGNATURE_SYMBOL = Symbol.for(
  'google.adk.invocationNotFoundError',
);

/**
 * Error thrown when a target invocation ID cannot be found in a session.
 */
export class InvocationNotFoundError extends NotFoundError {
  readonly [INVOCATION_NOT_FOUND_ERROR_SIGNATURE_SYMBOL] = true;

  /**
   * Creates an {@link InvocationNotFoundError}.
   *
   * @param message An optional custom message describing the missing invocation.
   * @param options Standard `ErrorOptions`, such as `{cause}`.
   */
  constructor(message = 'Invocation ID not found.', options?: ErrorOptions) {
    super(message, options);
    this.name = 'InvocationNotFoundError';
    Object.setPrototypeOf(this, InvocationNotFoundError.prototype);
  }
}

/**
 * Type guard for {@link InvocationNotFoundError}.
 *
 * @param obj The value to check.
 * @returns True if `obj` is an {@link InvocationNotFoundError}.
 */
export function isInvocationNotFoundError(
  obj: unknown,
): obj is InvocationNotFoundError {
  return (
    typeof obj === 'object' &&
    obj !== null &&
    ((INVOCATION_NOT_FOUND_ERROR_SIGNATURE_SYMBOL in obj &&
      obj[INVOCATION_NOT_FOUND_ERROR_SIGNATURE_SYMBOL] === true) ||
      (obj instanceof Error && obj.name === 'InvocationNotFoundError'))
  );
}
