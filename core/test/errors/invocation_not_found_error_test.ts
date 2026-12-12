/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  InvocationNotFoundError,
  isInvocationNotFoundError,
  NotFoundError,
  SessionNotFoundError,
} from '@google/adk';
import {describe, expect, it} from 'vitest';

describe('InvocationNotFoundError', () => {
  it('defaults the message when none is supplied', () => {
    expect(new InvocationNotFoundError().message).toBe(
      'Invocation ID not found.',
    );
    expect(new InvocationNotFoundError(undefined).message).toBe(
      'Invocation ID not found.',
    );
  });

  it('stores a supplied message verbatim and preserves cause', () => {
    expect(new InvocationNotFoundError('Missing inv-123.').message).toBe(
      'Missing inv-123.',
    );
    expect(new InvocationNotFoundError('').message).toBe('');
    expect(new InvocationNotFoundError("a $& b $' c").message).toBe(
      "a $& b $' c",
    );

    const rootCause = new Error('underlying failure');
    const error = new InvocationNotFoundError('Missing inv-123.', {
      cause: rootCause,
    });
    expect(error.cause).toBe(rootCause);
  });

  it('sets name and extends NotFoundError and Error', () => {
    const error = new InvocationNotFoundError();
    expect(error.name).toBe('InvocationNotFoundError');
    expect(error).toBeInstanceOf(InvocationNotFoundError);
    expect(error).toBeInstanceOf(NotFoundError);
    expect(error).toBeInstanceOf(Error);
    expect(error).not.toBeInstanceOf(SessionNotFoundError);
  });

  it('can be thrown and caught as InvocationNotFoundError and NotFoundError', () => {
    expect(() => {
      throw new InvocationNotFoundError('inv-404');
    }).toThrow(InvocationNotFoundError);
    expect(() => {
      throw new InvocationNotFoundError('inv-404');
    }).toThrow(NotFoundError);
  });
});

describe('isInvocationNotFoundError', () => {
  it('returns true for InvocationNotFoundError instances and cross-copy errors', () => {
    expect(isInvocationNotFoundError(new InvocationNotFoundError())).toBe(true);

    const crossCopy = new Error('from another package copy');
    crossCopy.name = 'InvocationNotFoundError';
    expect(isInvocationNotFoundError(crossCopy)).toBe(true);
  });

  it('returns false for other errors, plain objects, null, and primitives', () => {
    expect(isInvocationNotFoundError(new NotFoundError())).toBe(false);
    expect(isInvocationNotFoundError(new SessionNotFoundError())).toBe(false);
    expect(isInvocationNotFoundError(new Error('generic'))).toBe(false);
    expect(
      isInvocationNotFoundError({
        [Symbol.for('google.adk.invocationNotFoundError')]: false,
      }),
    ).toBe(false);
    expect(isInvocationNotFoundError({})).toBe(false);
    expect(isInvocationNotFoundError(null)).toBe(false);
    expect(isInvocationNotFoundError(undefined)).toBe(false);
    expect(isInvocationNotFoundError('InvocationNotFoundError')).toBe(false);
    expect(isInvocationNotFoundError(42)).toBe(false);
  });
});
