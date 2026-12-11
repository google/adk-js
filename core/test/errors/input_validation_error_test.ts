/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {InputValidationError, NotFoundError} from '@google/adk';
import {describe, expect, it} from 'vitest';
import {isInputValidationError} from '../../src/errors/input_validation_error.js';

describe('InputValidationError', () => {
  it('defaults the message when none is supplied', () => {
    expect(new InputValidationError().message).toBe('Invalid input.');
    expect(new InputValidationError(undefined).message).toBe('Invalid input.');
  });

  it('stores a supplied message verbatim', () => {
    expect(new InputValidationError('appName is required.').message).toBe(
      'appName is required.',
    );
    expect(new InputValidationError('').message).toBe('');
  });

  it('keeps the cause', () => {
    const cause = new Error('inner');
    expect(new InputValidationError('outer', {cause}).cause).toBe(cause);
  });

  it('sets name', () => {
    expect(new InputValidationError().name).toBe('InputValidationError');
  });

  it('is an instance of itself and of Error', () => {
    const error = new InputValidationError();
    expect(error).toBeInstanceOf(InputValidationError);
    expect(error).toBeInstanceOf(Error);
  });

  it('is not an instance of a sibling error class', () => {
    expect(new InputValidationError()).not.toBeInstanceOf(NotFoundError);
  });

  it('can be thrown and caught by type', () => {
    expect(() => {
      throw new InputValidationError('boom');
    }).toThrow(InputValidationError);
  });

  it('detects InputValidationError instances and name-matched Error objects', () => {
    expect(isInputValidationError(new InputValidationError('bad'))).toBe(true);
    const foreignError = new Error('foreign');
    foreignError.name = 'InputValidationError';
    expect(isInputValidationError(foreignError)).toBe(true);
    expect(isInputValidationError(new Error('other'))).toBe(false);
    expect(isInputValidationError('InputValidationError')).toBe(false);
  });
});
