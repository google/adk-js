/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Represents an error raised when user input fails validation.
 */
export class InputValidationError extends Error {
  /**
   * @param message A message describing why the input is invalid.
   * @param options Standard error options, e.g. `{cause}`.
   */
  constructor(message = 'Invalid input.', options?: ErrorOptions) {
    super(message, options);
    this.name = 'InputValidationError';
  }
}

/**
 * Narrows an unknown error to {@link InputValidationError}, tolerating multiple
 * package copies in the same process.
 *
 * @param error The value to inspect.
 * @return `true` if `error` is an `InputValidationError` instance or an
 *     `Error` whose `name` is `'InputValidationError'`.
 */
export function isInputValidationError(
  error: unknown,
): error is InputValidationError {
  return (
    error instanceof InputValidationError ||
    (error instanceof Error && error.name === 'InputValidationError')
  );
}
