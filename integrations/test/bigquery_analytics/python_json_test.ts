/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {describe, expect, it} from 'vitest';
import {
  pythonJsonDumps,
  pythonJsonLoads,
} from '../../src/bigquery_analytics/python_json.js';

// Expected strings are CPython 3 `json.dumps(json.loads(text))` output.

function roundTrip(text: string): string {
  return pythonJsonDumps(pythonJsonLoads(text).value);
}

describe('pythonJsonLoads and pythonJsonDumps', () => {
  it.each([
    ['9007199254740993', '9007199254740993'],
    ['-9007199254740993', '-9007199254740993'],
    ['12345678901234567890', '12345678901234567890'],
    ['9007199254740991', '9007199254740991'],
    ['-0', '0'],
    ['2.0', '2.0'],
    ['1.0', '1.0'],
    ['-0.0', '-0.0'],
    ['1E+2', '100.0'],
    ['1e15', '1000000000000000.0'],
    ['1e16', '1e+16'],
    ['1e22', '1e+22'],
    ['1e-4', '0.0001'],
    ['9e-5', '9e-05'],
    ['5e-324', '5e-324'],
    ['0.1', '0.1'],
    ['1.5e300', '1.5e+300'],
    ['1e400', 'Infinity'],
  ])('keeps the number %s as Python prints it', (text, expected) => {
    expect(roundTrip(text)).toBe(expected);
  });

  it('keeps 64-bit integers and float lexemes inside documents', () => {
    expect(
      roundTrip(
        '{"a": [1.0, -0, 1E+2, 9007199254740993, -9007199254740993, 1e400]}',
      ),
    ).toBe(
      '{"a": [1.0, 0, 100.0, 9007199254740993, -9007199254740993, Infinity]}',
    );
  });

  it('keeps the last duplicate at the first position', () => {
    const document = pythonJsonLoads(
      '{"id": 9007199254740993, "x": 1, "id": 2.0}',
    );
    expect(document.sawDuplicateKey).toBe(true);
    expect(pythonJsonDumps(document.value)).toBe('{"id": 2.0, "x": 1}');
  });

  it('escapes non-ASCII as UTF-16 escapes, surrogate pairs included', () => {
    const escaped = String.raw`"\ud83d\ude00\u00e9\u0000"`;
    expect(pythonJsonDumps('\u{1F600}\u00e9\u0000')).toBe(escaped);
    expect(roundTrip(escaped)).toBe(escaped);
  });

  it('serializes non-finite numbers as null when allowNan is false', () => {
    const value = {
      nan: Number.NaN,
      inf: Number.POSITIVE_INFINITY,
      negInf: Number.NEGATIVE_INFINITY,
      nested: [1, Number.NaN, Number.POSITIVE_INFINITY],
    };
    expect(pythonJsonDumps(value)).toBe(
      '{"nan": NaN, "inf": Infinity, "negInf": -Infinity, "nested": [1, NaN, Infinity]}',
    );
    const strict = pythonJsonDumps(value, {allowNan: false});
    expect(strict).toBe(
      '{"nan": null, "inf": null, "negInf": null, "nested": [1, null, null]}',
    );
    expect(JSON.parse(strict)).toEqual({
      nan: null,
      inf: null,
      negInf: null,
      nested: [1, null, null],
    });
  });

  it('replaces lone UTF-16 surrogates with U+FFFD while preserving valid pairs', () => {
    // Lone high surrogate at end and before BMP/ASCII
    expect(pythonJsonDumps('\ud83d')).toBe(String.raw`"\ufffd"`);
    expect(pythonJsonDumps('a\ud83db')).toBe(String.raw`"a\ufffdb"`);
    // Lone low surrogate at start, middle, and reversed pair
    expect(pythonJsonDumps('\ude00')).toBe(String.raw`"\ufffd"`);
    expect(pythonJsonDumps('\ude00\ud83d')).toBe(String.raw`"\ufffd\ufffd"`);
    // Lone high surrogate immediately before a valid surrogate pair
    expect(pythonJsonDumps('\ud83d\ud83d\ude00')).toBe(
      String.raw`"\ufffd\ud83d\ude00"`,
    );
    // Split emoji via UTF-16 .slice() in both object keys and nested values
    const splitHigh = '😀'.slice(0, 1);
    const splitLow = '😀'.slice(1, 2);
    expect(pythonJsonDumps({[splitHigh]: [splitLow, '😀']})).toBe(
      String.raw`{"\ufffd": ["\ufffd", "\ud83d\ude00"]}`,
    );
  });
});
