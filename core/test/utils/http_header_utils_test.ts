/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {InputValidationError} from '@google/adk';
import {describe, expect, it} from 'vitest';
import {
  assertSafeHeaderName,
  assertSafeHeaderValue,
  sanitizeHeaderValue,
  setHeaderCaseInsensitive,
} from '../../src/utils/http_header_utils.js';

describe('HTTP header utilities', () => {
  describe('assertSafeHeaderName', () => {
    it('accepts valid RFC 9110 header names', () => {
      expect(() => assertSafeHeaderName('X-Custom-Header')).not.toThrow();
      expect(() => assertSafeHeaderName('User-Agent')).not.toThrow();
    });

    it.each([
      '',
      'X-Bad\r\nHeader',
      'X Bad',
      'X:Bad',
      '__proto__',
      'constructor',
      'prototype',
      null,
      undefined,
      123,
      {},
    ])('rejects invalid, non-string, or prototype header name %j', (name) => {
      expect(() => assertSafeHeaderName(name)).toThrow(InputValidationError);
    });

    it('allows prototype keys only when allowPrototypeKeys is true', () => {
      expect(() =>
        assertSafeHeaderName('__proto__', {allowPrototypeKeys: true}),
      ).not.toThrow();
      expect(() =>
        assertSafeHeaderName('X-Bad\r\nHeader', {allowPrototypeKeys: true}),
      ).toThrow(InputValidationError);
    });
  });

  describe('assertSafeHeaderValue', () => {
    it('accepts printable ASCII, horizontal tabs, and ISO-8859-1 characters', () => {
      expect(() =>
        assertSafeHeaderValue('valid\tvalue caf\u00e9', 'X-Test'),
      ).not.toThrow();
    });

    it.each([
      'val\r\nX-Injected: evil',
      'val\rnext',
      'val\nnext',
      'val\0null',
      'val\x01ctrl',
      'val\x7fdel',
      'val\u0085c1',
      'val\u{1F680}',
      'val\u4e2d',
    ])('rejects invalid header value %j', (value) => {
      expect(() => assertSafeHeaderValue(value, 'X-Test')).toThrow(
        InputValidationError,
      );
    });

    it.each([
      ['null', null],
      ['undefined', undefined],
      ['number', 123],
      ['boolean', true],
      ['object with custom toString', {toString: () => 'ok\r\nX-Evil: 1'}],
      ['array', ['ok']],
    ])(
      'rejects non-string header value (%s) with InputValidationError',
      (_label, value) => {
        expect(() => assertSafeHeaderValue(value, 'X-Test')).toThrow(
          InputValidationError,
        );
      },
    );
  });

  describe('sanitizeHeaderValue', () => {
    it('strips control characters and non-ISO-8859-1 code units while keeping ISO-8859-1', () => {
      expect(
        sanitizeHeaderValue('my\r\n\0\tTool\u{1F680}\u4e2dcaf\u00e9'),
      ).toBe('myToolcaf\u00e9');
    });
  });

  describe('setHeaderCaseInsensitive', () => {
    it('replaces differently cased headers and stores __proto__ as an own property', () => {
      const headers: Record<string, string> = {
        'user-agent': 'old-agent',
        'X-Keep': 'yes',
      };

      setHeaderCaseInsensitive(headers, 'User-Agent', 'new-agent');
      setHeaderCaseInsensitive(headers, '__proto__', 'proto-value');

      expect(Object.keys(headers)).toEqual([
        'X-Keep',
        'User-Agent',
        '__proto__',
      ]);
      expect(headers['X-Keep']).toBe('yes');
      expect(headers['User-Agent']).toBe('new-agent');
      expect(Object.hasOwn(headers, '__proto__')).toBe(true);
      expect(headers['__proto__']).toBe('proto-value');
      expect(Object.getPrototypeOf(headers)).toBe(Object.prototype);
    });

    it.each([
      ['null', null],
      ['undefined', undefined],
      ['number', 42],
      ['object with CRLF toString', {toString: () => 'ok\r\nX-Injected: evil'}],
    ])(
      'rejects non-string value (%s) with InputValidationError without mutating headers',
      (_label, badValue) => {
        const headers: Record<string, string> = {'user-agent': 'existing'};

        expect(() =>
          Reflect.apply(setHeaderCaseInsensitive, undefined, [
            headers,
            'User-Agent',
            badValue,
          ]),
        ).toThrow(InputValidationError);
        expect(headers).toEqual({'user-agent': 'existing'});
      },
    );
  });
});
