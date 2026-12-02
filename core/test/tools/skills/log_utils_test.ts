/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {describe, expect, it} from 'vitest';
import {
  safeFormatError,
  sanitizeForLog,
} from '../../../src/tools/skill/log_utils.js';

describe('sanitizeForLog', () => {
  it('escapes C0, DEL, C1, line separators, bidi, and invisible format characters', () => {
    const raw =
      'a\r\n\u001b\u007f\u0085\u200b\u200e\u200f\u2028\u2029\u202a\u202e\u2066\u2069\ufeff\u{e0001}z';

    const sanitized = sanitizeForLog(raw);

    for (const forbidden of [
      '\r',
      '\n',
      '\u001b',
      '\u007f',
      '\u0085',
      '\u200b',
      '\u200e',
      '\u200f',
      '\u2028',
      '\u2029',
      '\u202a',
      '\u202e',
      '\u2066',
      '\u2069',
      '\ufeff',
      '\u{e0001}',
    ]) {
      expect(sanitized.includes(forbidden)).toBe(false);
    }
    expect(sanitized).toBe(
      '"a\\r\\n\\u001b\\u007f\\u0085\\u200b\\u200e\\u200f\\u2028\\u2029\\u202a\\u202e\\u2066\\u2069\\ufeff\\udb40\\udc01z"',
    );
    expect(JSON.parse(sanitized)).toBe(raw);
  });

  it('truncates strings to default and custom maxLength limits', () => {
    const longText = `${'a'.repeat(80)}tail`;
    expect(sanitizeForLog(longText)).toBe(`"${'a'.repeat(64)}..."`);
    expect(sanitizeForLog(longText, 10)).toBe(`"${'a'.repeat(10)}..."`);
  });

  it('bounds and safely serializes non-string inputs without throwing', () => {
    const hugeObj = {a: 'x'.repeat(50000)};
    expect(sanitizeForLog(hugeObj)).toBe('"[object Object]"');

    const hugeArr = ['x'.repeat(50000)];
    expect(sanitizeForLog(hugeArr)).toBe(`"${'x'.repeat(64)}..."`);

    expect(sanitizeForLog(null)).toBe('"null"');
    expect(sanitizeForLog(undefined)).toBe('"undefined"');
    expect(sanitizeForLog(BigInt(12345))).toBe('"12345"');

    const circular: Record<string, unknown> = {};
    circular['self'] = circular;
    expect(sanitizeForLog(circular)).toBe('"[object Object]"');

    expect(sanitizeForLog(Object.create(null))).toBe('"[unserializable]"');
    expect(
      sanitizeForLog({
        toString() {
          throw new Error('boom');
        },
      }),
    ).toBe('"[unserializable]"');
  });
});

describe('safeFormatError', () => {
  it('formats standard errors, primitives, and non-serializable thrown values without throwing', () => {
    expect(safeFormatError(new Error('boom'))).toBe('boom');
    expect(safeFormatError('plain failure')).toBe('plain failure');
    expect(safeFormatError(null)).toBe('Unknown error');
    expect(safeFormatError(undefined)).toBe('Unknown error');
    expect(safeFormatError(Symbol('err'))).toBe('Symbol(err)');
    expect(safeFormatError(Object.create(null))).toBe('[unserializable]');
    expect(
      safeFormatError({
        get message() {
          throw new Error('getter failed');
        },
        toString() {
          throw new Error('toString failed');
        },
      }),
    ).toBe('[unserializable]');
  });
});
