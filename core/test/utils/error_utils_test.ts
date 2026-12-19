/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {describe, expect, it} from 'vitest';
import {
  formatError,
  formatOperationError,
  formatUntrustedValueForError,
  getErrorMessage,
  isCancellationError,
  isInvocationCancellation,
  toError,
} from '../../src/utils/error_utils.js';

const TRUNCATION_MARKER = '... [truncated]';
const MAX_RESPONSE_BODY_LENGTH = 1000;

/** Builds an axios/httpx-style error carrying a `.response` object. */
function httpError(status: number, body: string, statusText?: string): Error {
  return Object.assign(new Error(`request failed with status ${status}`), {
    response: {status, statusText, data: body},
  });
}

describe('getErrorMessage', () => {
  it('returns the message of an Error instance without unwrapping cause', () => {
    const err = new Error('outer message', {cause: new Error('inner cause')});
    expect(getErrorMessage(err)).toBe('outer message');
  });

  it('returns the message property of a plain object', () => {
    expect(getErrorMessage({message: 'plain object message'})).toBe(
      'plain object message',
    );
  });

  it('stringifies primitives and objects without a string message', () => {
    expect(getErrorMessage('direct string')).toBe('direct string');
    expect(getErrorMessage(404)).toBe('404');
    expect(getErrorMessage(null)).toBe('null');
    expect(getErrorMessage({message: 123})).toBe('[object Object]');
  });
});

describe('formatError', () => {
  it('returns the message of a single plain error', () => {
    expect(formatError(new Error('normal error'))).toBe('normal error');
  });

  it('surfaces the leaf message of an error wrapped via cause', () => {
    const err = new Error('outer', {cause: new Error('root cause')});
    expect(formatError(err)).toContain('root cause');
  });

  it('joins an AggregateError of multiple sub-errors with " | "', () => {
    const err = new AggregateError([new Error('err A'), new Error('err B')]);
    const result = formatError(err);
    expect(result).toContain('err A');
    expect(result).toContain('err B');
    expect(result).toContain(' | ');
  });

  it('surfaces every leaf of an AggregateError mixing HTTP and plain errors', () => {
    const err = new AggregateError([
      httpError(403, 'Forbidden access', 'Forbidden'),
      new Error('another error'),
    ]);
    const result = formatError(err);
    expect(result).toContain('403');
    expect(result).toContain('Forbidden access');
    expect(result).toContain('another error');
  });

  it('extracts status and body from an HTTP 403 response shape', () => {
    const err = httpError(403, 'Forbidden access', 'Forbidden');
    const result = formatError(err);
    expect(result).toContain('403');
    expect(result).toContain('Forbidden access');
  });

  it('extracts status and body from an HTTP 401 response shape', () => {
    const err = httpError(401, 'Missing credentials', 'Unauthorized');
    const result = formatError(err);
    expect(result).toContain('401');
    expect(result).toContain('Missing credentials');
  });

  it('extracts the status from a StreamableHTTPError-shaped error', () => {
    const err = Object.assign(
      new Error(
        'Streamable HTTP error: Error POSTing to endpoint: {"error":"forbidden"}',
      ),
      {code: 403},
    );
    const result = formatError(err);
    expect(result).toContain('403');
    expect(result).toContain('forbidden');
  });

  it('truncates a long response body to the configured maximum', () => {
    const err = httpError(500, 'x'.repeat(5000));
    const result = formatError(err);
    expect(result).toContain(TRUNCATION_MARKER);
    expect(result).toContain('x'.repeat(MAX_RESPONSE_BODY_LENGTH));
    expect(result).not.toContain('x'.repeat(MAX_RESPONSE_BODY_LENGTH + 1));
  });

  it('does not truncate a body of exactly the maximum length', () => {
    const err = httpError(500, 'y'.repeat(MAX_RESPONSE_BODY_LENGTH));
    const result = formatError(err);
    expect(result).not.toContain(TRUNCATION_MARKER);
    expect(result).toContain('y'.repeat(MAX_RESPONSE_BODY_LENGTH));
  });

  it('truncates a body one character over the maximum length', () => {
    const err = httpError(500, 'z'.repeat(MAX_RESPONSE_BODY_LENGTH + 1));
    expect(formatError(err)).toContain(TRUNCATION_MARKER);
  });

  it('extracts HTTP details from a leaf error reached via the cause chain', () => {
    const err = new Error('connection failed', {
      cause: httpError(403, 'Forbidden access', 'Forbidden'),
    });
    const result = formatError(err);
    expect(result).toContain('403');
    expect(result).toContain('Forbidden access');
  });

  it('returns a stable constant for null and undefined', () => {
    expect(formatError(null)).toBe('Unknown error');
    expect(formatError(undefined)).toBe('Unknown error');
  });

  it('returns a raw string input verbatim', () => {
    expect(formatError('raw string')).toBe('raw string');
  });

  it('returns a non-empty string for a non-Error object without throwing', () => {
    const result = formatError({foo: 1});
    expect(typeof result).toBe('string');
    expect(result.length).toBeGreaterThan(0);
  });

  it('is safe against a self-referential cause cycle', () => {
    const err = new Error('self');
    err.cause = err;
    expect(formatError(err)).toBe('self');
  });

  it('is safe against an AggregateError that contains itself', () => {
    const err = new AggregateError([new Error('leaf')]);
    err.errors.push(err);
    expect(() => formatError(err)).not.toThrow();
    expect(formatError(err)).toContain('leaf');
  });

  it('does not treat a string Node system code as an HTTP status', () => {
    const err = Object.assign(new Error('conn refused'), {
      code: 'ECONNREFUSED',
    });
    const result = formatError(err);
    expect(result).toBe('conn refused');
    expect(result).not.toContain('HTTP');
  });

  it('reads the status when the response object is null', () => {
    const err = Object.assign(new Error('boom'), {status: 403, response: null});
    expect(formatError(err)).toContain('403');
  });

  it('surfaces a response body even when no status is available', () => {
    const err = Object.assign(new Error('boom'), {
      response: {data: 'body without status'},
    });
    const result = formatError(err);
    expect(result).toContain('body without status');
    expect(result).toContain('HTTP error');
  });

  it('ignores a negative numeric code (e.g. JSON-RPC) as an HTTP status', () => {
    const err = Object.assign(new Error('rpc failure'), {code: -32601});
    const result = formatError(err);
    expect(result).toBe('rpc failure');
    expect(result).not.toContain('HTTP');
  });

  it('ignores an out-of-range numeric code as an HTTP status', () => {
    const err = Object.assign(new Error('weird code'), {code: 9999});
    const result = formatError(err);
    expect(result).toBe('weird code');
    expect(result).not.toContain('9999');
  });

  it('does not invoke or surface a function-valued response text', () => {
    const err = Object.assign(new Error('boom'), {
      response: {status: 500, text: () => 'should not be read'},
    });
    const result = formatError(err);
    expect(result).toContain('500');
    expect(result).not.toContain('should not be read');
  });

  it('returns the unknown-error constant for an empty AggregateError', () => {
    expect(formatError(new AggregateError([]))).toBe('Unknown error');
  });

  it('does not append the cause when the base already has HTTP details', () => {
    const err = Object.assign(new Error('outer'), {
      code: 403,
      cause: new Error('inner detail'),
    });
    const result = formatError(err);
    expect(result).toContain('HTTP 403');
    expect(result).not.toContain('inner detail');
  });

  it('does not duplicate a cause message already present in the base', () => {
    const err = new Error('wrapper failed: boom', {cause: new Error('boom')});
    expect(formatError(err)).toBe('wrapper failed: boom');
  });

  it('reads a string response body from the "body" field', () => {
    const err = Object.assign(new Error('boom'), {
      response: {status: 502, body: 'gateway body'},
    });
    expect(formatError(err)).toContain('gateway body');
  });

  it('reads a string response body from the "text" field', () => {
    const err = Object.assign(new Error('boom'), {
      response: {status: 502, text: 'text body'},
    });
    expect(formatError(err)).toContain('text body');
  });
});

describe('toError', () => {
  it('preserves an existing Error object', () => {
    const failure = new Error('original');
    expect(toError(failure)).toBe(failure);
  });
  it.each([undefined, null, 0, false, '', 'failure', {failed: true}])(
    'keeps %s as the cause without a shared cache',
    (value) => {
      const wrapped = toError(value);
      expect(wrapped).toBeInstanceOf(Error);
      expect(wrapped.cause).toBe(value);
      expect(toError(value)).not.toBe(wrapped);
    },
  );
});

describe('isInvocationCancellation', () => {
  it('requires an aborted invocation signal', () => {
    const error = new DOMException('cancelled', 'AbortError');
    expect(isInvocationCancellation(error)).toBe(false);
    expect(isInvocationCancellation(error, new AbortController().signal)).toBe(
      false,
    );
  });
  it.each([undefined, null, 0, false, '', NaN, 'cancelled', {cancelled: true}])(
    'recognizes the exact signal reason %s, including through wrappers',
    (reason) => {
      const controller = new AbortController();
      controller.abort(reason);
      expect(
        isInvocationCancellation(controller.signal.reason, controller.signal),
      ).toBe(true);
      const wrapped = new Error('plugin wrapper', {
        cause: new Error('inner', {cause: controller.signal.reason}),
      });
      expect(isInvocationCancellation(wrapped, controller.signal)).toBe(true);
    },
  );
  it.each(['AbortError', 'InvocationAbortedError'])(
    'recognizes %s after abort',
    (name) => {
      const controller = new AbortController();
      controller.abort();
      expect(
        isInvocationCancellation(
          Object.assign(new Error('cancelled'), {name}),
          controller.signal,
        ),
      ).toBe(true);
    },
  );
  it.each([
    new Error('unrelated'),
    undefined,
    null,
    0,
    false,
    '',
    {},
    {cause: undefined},
  ])('does not classify unrelated %s as cancellation', (error) => {
    const controller = new AbortController();
    controller.abort();
    expect(isInvocationCancellation(error, controller.signal)).toBe(false);
  });
  it('does not equate different reason objects', () => {
    const controller = new AbortController();
    controller.abort({cancelled: true});
    expect(isInvocationCancellation({cancelled: true}, controller.signal)).toBe(
      false,
    );
  });
  it('terminates when a cause chain contains a cycle', () => {
    const controller = new AbortController();
    controller.abort();
    const first = new Error('first');
    const second = new Error('second', {cause: first});
    first.cause = second;
    expect(isInvocationCancellation(first, controller.signal)).toBe(false);
  });
  it('bounds a cause getter that keeps returning fresh objects', () => {
    const controller = new AbortController();
    controller.abort();
    let reads = 0;
    const freshCause = (): object => ({
      get cause() {
        // Fail safely if the classifier ever loses its bound.
        if (++reads > 32) {
          throw new Error('Cause walk exceeded its limit.');
        }
        return freshCause();
      },
    });
    expect(isInvocationCancellation(freshCause(), controller.signal)).toBe(
      false,
    );
    expect(reads).toBe(32);
  });
  it.each([
    [31, true],
    [32, false],
  ] as const)('checks the reason under %s wrappers: %s', (depth, expected) => {
    const controller = new AbortController();
    controller.abort();
    let error: unknown = controller.signal.reason;
    for (let index = 0; index < depth; index++) {
      error = new Error('wrapper', {cause: error});
    }
    expect(isInvocationCancellation(error, controller.signal)).toBe(expected);
  });
  it('accepts AbortError from a different controller once the invocation aborts', () => {
    const invocation = new AbortController();
    const nested = new AbortController();
    invocation.abort(new Error('invocation cancelled'));
    nested.abort();
    expect(nested.signal.reason).not.toBe(invocation.signal.reason);
    expect(
      isInvocationCancellation(nested.signal.reason, invocation.signal),
    ).toBe(true);
  });
  it.each(['name', 'cause'])(
    'does not let a throwing %s getter replace the original failure',
    (property) => {
      const controller = new AbortController();
      controller.abort();
      const error = Object.defineProperty({}, property, {
        get() {
          throw new Error('getter');
        },
      });
      expect(isInvocationCancellation(error, controller.signal)).toBe(false);
    },
  );
});

describe('isCancellationError', () => {
  it('detects aborted signals and AbortError or InvocationAbortedError causes', () => {
    const controller = new AbortController();
    controller.abort();
    expect(isCancellationError(new Error('reset'), controller.signal)).toBe(
      true,
    );
    for (const name of ['AbortError', 'InvocationAbortedError']) {
      const cause = Object.assign(new Error('cancelled'), {name});
      expect(isCancellationError(cause)).toBe(true);
      expect(isCancellationError(new Error('outer', {cause}))).toBe(true);
    }
    expect(isCancellationError(new Error('unrelated'))).toBe(false);
    expect(isCancellationError(null)).toBe(false);
  });
});

describe('formatUntrustedValueForError', () => {
  it('formats quoted and unquoted string previews with truncation and control escaping', () => {
    expect(formatUntrustedValueForError('bad-value')).toBe('"bad-value"');
    expect(formatUntrustedValueForError('bad-value', {quoted: false})).toBe(
      'bad-value',
    );
    expect(
      formatUntrustedValueForError(
        'bad\r\n\u001b\u007f\u0085\u2028\u2029\u202e\u2066\u200bname',
      ),
    ).toBe(
      '"bad\\r\\n\\u001b\\u007f\\u0085\\u2028\\u2029\\u202e\\u2066\\u200bname"',
    );
    expect(formatUntrustedValueForError('bad\r\nname', {quoted: false})).toBe(
      'bad\\r\\nname',
    );

    const longValue = 'a'.repeat(80);
    expect(formatUntrustedValueForError(longValue)).toBe(
      `"${'a'.repeat(64)}..."`,
    );
    expect(
      formatUntrustedValueForError(longValue, {maxLength: 8, quoted: false}),
    ).toBe('aaaaaaaa...');
  });

  it.each([0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY])(
    'throws RangeError for invalid maxLength %j',
    (maxLength) => {
      expect(() => formatUntrustedValueForError('value', {maxLength})).toThrow(
        RangeError,
      );
    },
  );

  it('safely formats non-string, circular, null-prototype, and hostile-getter values', () => {
    const circular: Record<string, unknown> = {};
    circular['self'] = circular;
    const nullProto = Object.create(null);
    const throwingGetter = Object.defineProperty({}, 'constructor', {
      get() {
        throw new Error('boom');
      },
    });
    const nonStringCtorName = {constructor: {name: 123}};

    expect(formatUntrustedValueForError(null)).toBe('"<null>"');
    expect(formatUntrustedValueForError(undefined, {quoted: false})).toBe(
      '<undefined>',
    );
    expect(formatUntrustedValueForError(Symbol('x'))).toBe('"<symbol>"');
    expect(formatUntrustedValueForError(BigInt(42))).toBe('"<bigint>"');
    expect(formatUntrustedValueForError(circular)).toBe('"<Object>"');
    expect(formatUntrustedValueForError(nullProto)).toBe('"<object>"');
    expect(formatUntrustedValueForError(throwingGetter)).toBe('"<object>"');
    expect(formatUntrustedValueForError(nonStringCtorName)).toBe('"<object>"');
  });
});

describe('formatOperationError', () => {
  it('returns formatError output for errors, messages, custom toString, and nullish values', () => {
    expect(formatOperationError({code: 7, message: 'quota exceeded'})).toBe(
      'quota exceeded',
    );
    expect(formatOperationError(new Error('boom'))).toBe('boom');
    expect(
      formatOperationError({code: 7, toString: () => 'custom summary'}),
    ).toBe('custom summary');
    expect(formatOperationError(null)).toBe('Unknown error');
    expect(formatOperationError(undefined)).toBe('Unknown error');
    expect(formatOperationError('')).toBe('Unknown error');
  });

  it('preserves formatError HTTP body truncation for message-less HTTP-shaped objects', () => {
    for (const payload of [
      {status: 500, response: {body: 'x'.repeat(5000)}},
      {code: 400, message: '', response: {body: 'x'.repeat(5000)}},
    ]) {
      const formatted = formatOperationError(payload);
      expect(formatted).toContain(TRUNCATION_MARKER);
      expect(formatted).toContain('x'.repeat(MAX_RESPONSE_BODY_LENGTH));
      expect(formatted).not.toContain('x'.repeat(MAX_RESPONSE_BODY_LENGTH + 1));
    }
  });

  it('falls back to bounded JSON for message-less objects and preserves fallback on unserializable inputs', () => {
    expect(formatOperationError({code: 7, detail: 'missing'})).toBe(
      '{"code":7,"detail":"missing"}',
    );

    const longPayload = formatOperationError({
      code: 7,
      detail: 'x'.repeat(5000),
    });
    expect(longPayload.endsWith(TRUNCATION_MARKER)).toBe(true);
    expect(longPayload).toHaveLength(
      MAX_RESPONSE_BODY_LENGTH + TRUNCATION_MARKER.length,
    );

    expect(formatOperationError({})).toBe('[object Object]');
    expect(formatOperationError([])).toBe('Unknown error');
    expect(formatOperationError(new Error(''))).toBe('Unknown error');

    const circular: Record<string, unknown> = {};
    circular['self'] = circular;
    expect(formatOperationError(circular)).toBe('[object Object]');

    const nullProto = Object.assign(Object.create(null), {code: 7});
    expect(formatOperationError(nullProto)).toBe('{"code":7}');

    const throwingGetter = Object.defineProperty({}, 'message', {
      enumerable: true,
      get() {
        throw new Error('boom');
      },
    });
    expect(formatOperationError(throwingGetter)).toBe('Unknown error');
  });
});
