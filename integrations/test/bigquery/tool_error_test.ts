/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {describe, expect, it} from 'vitest';

import {
  isInvocationCancellation,
  throwIfAborted,
  toBigQueryToolErrorOrThrowCancellation,
  toBigQueryToolErrorResult,
} from '../../src/bigquery/tool_error.js';

describe('tool_error helpers', () => {
  describe('toBigQueryToolErrorResult', () => {
    it('formats Error instances, strings, plain objects, and circular values', () => {
      expect(toBigQueryToolErrorResult(new Error('query failed'))).toEqual({
        status: 'ERROR',
        error_details: 'query failed',
      });
      expect(toBigQueryToolErrorResult('plain string failure')).toEqual({
        status: 'ERROR',
        error_details: 'plain string failure',
      });
      expect(
        toBigQueryToolErrorResult({message: 'object with message', code: 400}),
      ).toEqual({
        status: 'ERROR',
        error_details: 'object with message',
      });
      expect(
        toBigQueryToolErrorResult({code: 503, reason: 'backendError'}),
      ).toEqual({
        status: 'ERROR',
        error_details: '{"code":503,"reason":"backendError"}',
      });

      const circular: Record<string, unknown> = {label: 'loop'};
      circular['cycle'] = circular;
      expect(toBigQueryToolErrorResult(circular)).toEqual({
        status: 'ERROR',
        error_details: '[object Object]',
      });
    });
  });

  describe('throwIfAborted', () => {
    it('does nothing when signal is omitted or not aborted', () => {
      expect(() => throwIfAborted(undefined)).not.toThrow();
      expect(() => throwIfAborted(new AbortController().signal)).not.toThrow();
    });

    it('throws the exact Error or DOMException reason when aborted', () => {
      const controller = new AbortController();
      const abortReason = new DOMException('cancelled by caller', 'AbortError');
      controller.abort(abortReason);

      let caught: unknown;
      try {
        throwIfAborted(controller.signal);
      } catch (error: unknown) {
        caught = error;
      }
      expect(caught).toBe(abortReason);
    });

    it('wraps non-Error abort reasons in an AbortError preserving cause', () => {
      const stringController = new AbortController();
      stringController.abort('caller cancelled');
      let stringCaught: unknown;
      try {
        throwIfAborted(stringController.signal);
      } catch (error: unknown) {
        stringCaught = error;
      }
      expect(stringCaught).toBeInstanceOf(Error);
      expect((stringCaught as Error).name).toBe('AbortError');
      expect((stringCaught as Error).message).toBe('caller cancelled');
      expect((stringCaught as Error).cause).toBe('caller cancelled');

      const objectReason = {cancelled: true};
      const objectController = new AbortController();
      objectController.abort(objectReason);
      let objectCaught: unknown;
      try {
        throwIfAborted(objectController.signal);
      } catch (error: unknown) {
        objectCaught = error;
      }
      expect(objectCaught).toBeInstanceOf(Error);
      expect((objectCaught as Error).name).toBe('AbortError');
      expect((objectCaught as Error).message).toBe(
        'BigQuery tool execution was aborted.',
      );
      expect((objectCaught as Error).cause).toBe(objectReason);
    });
  });

  describe('isInvocationCancellation', () => {
    it('requires an aborted signal', () => {
      const abortError = new DOMException('cancelled', 'AbortError');
      expect(isInvocationCancellation(abortError)).toBe(false);
      expect(
        isInvocationCancellation(abortError, new AbortController().signal),
      ).toBe(false);
    });

    it.each([
      undefined,
      null,
      0,
      false,
      '',
      NaN,
      'cancelled',
      {cancelled: true},
    ])(
      'recognizes exact signal reason %s directly and through cause wrappers',
      (reason) => {
        const controller = new AbortController();
        controller.abort(reason);
        expect(
          isInvocationCancellation(controller.signal.reason, controller.signal),
        ).toBe(true);
        const wrapped = new Error('outer', {
          cause: new Error('inner', {cause: controller.signal.reason}),
        });
        expect(isInvocationCancellation(wrapped, controller.signal)).toBe(true);
      },
    );

    it('recognizes explicit undefined signal reason on custom signal objects', () => {
      const customSignal = {
        aborted: true,
        reason: undefined,
      } as AbortSignal;
      expect(isInvocationCancellation(undefined, customSignal)).toBe(true);
    });

    it.each(['AbortError', 'InvocationAbortedError'])(
      'recognizes %s error names once signal is aborted',
      (name) => {
        const controller = new AbortController();
        controller.abort();
        const error = Object.assign(new Error('cancelled'), {name});
        expect(isInvocationCancellation(error, controller.signal)).toBe(true);
      },
    );

    it('rejects unrelated values and distinct object identities after abort', () => {
      const controller = new AbortController();
      controller.abort({cancelled: true});
      expect(
        isInvocationCancellation({cancelled: true}, controller.signal),
      ).toBe(false);
      expect(
        isInvocationCancellation(new Error('unrelated'), controller.signal),
      ).toBe(false);
      expect(isInvocationCancellation('other', controller.signal)).toBe(false);
      expect(isInvocationCancellation(null, controller.signal)).toBe(false);
    });

    it.each([
      [31, true],
      [32, false],
    ] as const)(
      'walks cause chain depth %s and returns %s',
      (depth, expected) => {
        const controller = new AbortController();
        controller.abort();
        let error: unknown = controller.signal.reason;
        for (let i = 0; i < depth; i++) {
          error = new Error(`wrapper-${i}`, {cause: error});
        }
        expect(isInvocationCancellation(error, controller.signal)).toBe(
          expected,
        );
      },
    );

    it('terminates on cyclic cause chains', () => {
      const controller = new AbortController();
      controller.abort();
      const first = new Error('first');
      const second = new Error('second', {cause: first});
      first.cause = second;
      expect(isInvocationCancellation(first, controller.signal)).toBe(false);
    });

    it.each(['name', 'cause'])(
      'returns false when reading throwing %s getter',
      (property) => {
        const controller = new AbortController();
        controller.abort();
        const throwingError = Object.defineProperty({}, property, {
          get() {
            throw new Error('getter threw');
          },
        });
        expect(isInvocationCancellation(throwingError, controller.signal)).toBe(
          false,
        );
      },
    );
  });

  describe('toBigQueryToolErrorOrThrowCancellation', () => {
    it('rethrows cancellation errors when signal is aborted', () => {
      const controller = new AbortController();
      const reason = new DOMException('aborted', 'AbortError');
      controller.abort(reason);

      expect(() =>
        toBigQueryToolErrorOrThrowCancellation(reason, controller.signal),
      ).toThrow(reason);
    });

    it('formats non-cancellation errors even when signal is aborted or absent', () => {
      const controller = new AbortController();
      controller.abort();

      expect(
        toBigQueryToolErrorOrThrowCancellation(
          {code: 500, detail: 'internal'},
          controller.signal,
        ),
      ).toEqual({
        status: 'ERROR',
        error_details: '{"code":500,"detail":"internal"}',
      });
      expect(
        toBigQueryToolErrorOrThrowCancellation(new Error('timeout')),
      ).toEqual({
        status: 'ERROR',
        error_details: 'timeout',
      });
    });
  });
});
