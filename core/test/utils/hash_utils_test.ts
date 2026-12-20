/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {createHash} from 'node:crypto';
import {describe, expect, it} from 'vitest';
import {
  sha256Hex,
  stableHash,
  stableStringify,
} from '../../src/utils/hash_utils.js';

describe('stableStringify', () => {
  it('sorts top-level keys, so assignment order does not matter', () => {
    expect(stableStringify({a: 1, b: 2})).toBe(stableStringify({b: 2, a: 1}));
    expect(stableStringify({b: 2, a: 1})).toBe('{"a":1,"b":2}');
  });

  it('sorts keys of nested objects too', () => {
    expect(stableStringify({outer: {z: 1, a: {y: 2, b: 3}}})).toBe(
      '{"outer":{"a":{"b":3,"y":2},"z":1}}',
    );
  });

  it('keeps array order, which is meaningful', () => {
    expect(stableStringify([3, 1, 2])).toBe('[3,1,2]');
    expect(stableStringify([3, 1, 2])).not.toBe(stableStringify([1, 2, 3]));
  });

  it('sorts the keys of objects inside an array', () => {
    expect(stableStringify([{b: 1, a: 2}])).toBe('[{"a":2,"b":1}]');
  });

  it('passes primitives and null through', () => {
    expect(stableStringify(null)).toBe('null');
    expect(stableStringify(7)).toBe('7');
    expect(stableStringify('x')).toBe('"x"');
    expect(stableStringify(true)).toBe('true');
  });

  it('returns a string for a value JSON cannot represent', () => {
    // JSON.stringify returns undefined for these, and stableHash needs a
    // string to iterate over.
    expect(stableStringify(undefined)).toBe('undefined');
    expect(stableStringify(() => 1)).toBe('undefined');
  });

  it('preserves __proto__, constructor, and toString keys in sorted output without polluting prototypes', () => {
    const input: unknown = JSON.parse(
      '{"toString": 2, "a": 3, "__proto__": {"polluted": true}, "constructor": 1}',
    );

    expect(stableStringify(input)).toBe(
      '{"__proto__":{"polluted":true},"a":3,"constructor":1,"toString":2}',
    );
    expect(Object.hasOwn(Object.prototype, 'polluted')).toBe(false);
  });
});

describe('stableHash', () => {
  it('gives structurally equal values the same digest', () => {
    expect(stableHash({a: 1, b: {c: 2}})).toBe(stableHash({b: {c: 2}, a: 1}));
  });

  it('gives distinct values distinct digests', () => {
    const digests = new Set([
      stableHash({type: 'apiKey', name: 'X-Api-Key'}),
      stableHash({type: 'apiKey', name: 'X-Other-Key'}),
      stableHash({type: 'http'}),
      stableHash(''),
    ]);
    expect(digests.size).toBe(4);
  });

  it('returns lowercase hexadecimal', () => {
    expect(stableHash({a: 1})).toMatch(/^[0-9a-f]+$/);
  });

  it('does not throw on a value JSON cannot represent', () => {
    expect(stableHash(undefined)).toMatch(/^[0-9a-f]+$/);
  });

  it('hashes __proto__, constructor, and toString keys consistently without colliding with objects lacking __proto__', () => {
    const first: unknown = JSON.parse(
      '{"__proto__": {"polluted": true}, "constructor": 1, "toString": 2, "a": 3}',
    );
    const second: unknown = JSON.parse(
      '{"a": 3, "toString": 2, "constructor": 1, "__proto__": {"polluted": true}}',
    );
    const withoutProto: unknown = JSON.parse(
      '{"constructor": 1, "toString": 2, "a": 3}',
    );

    expect(stableHash(first)).toBe(stableHash(second));
    expect(stableHash(first)).not.toBe(stableHash(withoutProto));
    expect(Object.hasOwn(Object.prototype, 'polluted')).toBe(false);
  });
});

describe('sha256Hex', () => {
  it.each([
    [
      'empty string',
      '',
      'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855',
    ],
    [
      'short ASCII vector',
      'abc',
      'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad',
    ],
    [
      '448-bit padding boundary (56 ASCII bytes)',
      'abcdbcdecdefdefgefghfghighijhijkijkljklmklmnlmnomnopnopq',
      '248d6a61d20638b8e5c026930c3e6039a33ce45964ff2167f6ecedd419db06c1',
    ],
  ])('matches FIPS 180-4 test vector for %s', (_label, input, expected) => {
    expect(sha256Hex(input)).toBe(expected);
  });

  it.each([
    ['55-byte boundary', 'a'.repeat(55)],
    ['64-byte single block', 'a'.repeat(64)],
    ['65-byte multi-block', 'a'.repeat(65)],
    ['multi-block UTF-8', '€🔑'.repeat(30)],
  ])('matches Node crypto SHA-256 on %s', (_label, input) => {
    const expected = createHash('sha256').update(input, 'utf8').digest('hex');
    expect(sha256Hex(input)).toBe(expected);
    expect(sha256Hex(input)).toMatch(/^[0-9a-f]{64}$/);
  });
});
