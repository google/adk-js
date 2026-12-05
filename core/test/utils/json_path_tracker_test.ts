/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {JsonPathTracker} from '@google/adk';
import type {PartialArg} from '@google/genai';
import {afterEach, describe, expect, it, vi} from 'vitest';
import {
  UNSAFE_PROPERTY_KEYS,
  appendJsonPathKey,
  getValueByJsonPath,
  parseJsonPath,
  setValueByJsonPath,
} from '../../src/utils/json_path_tracker.js';

function streamChunks(
  tracker: JsonPathTracker,
  chunks: string[],
): PartialArg[] {
  const results: PartialArg[] = [];
  for (const chunk of chunks) {
    results.push(...tracker.handleChunk(chunk));
  }
  return results;
}

describe('JSONPath helpers', () => {
  describe('parseJsonPath', () => {
    it('parses dot, bracket, quoted, and numeric path segments', () => {
      expect(parseJsonPath('$.foo')).toEqual(['foo']);
      expect(parseJsonPath('$foo')).toEqual(['foo']);
      expect(parseJsonPath('foo')).toEqual(['foo']);
      expect(parseJsonPath('$')).toEqual([]);
      expect(parseJsonPath('')).toEqual([]);
      expect(parseJsonPath('$.foo.bar')).toEqual(['foo', 'bar']);
      expect(parseJsonPath('$.foo[0]')).toEqual(['foo', 0]);
      expect(parseJsonPath('$.foo[ 10 ].bar')).toEqual(['foo', 10, 'bar']);
      expect(parseJsonPath('$.foo[0][1]')).toEqual(['foo', 0, 1]);
      expect(parseJsonPath('$.items[20000]')).toEqual(['items', 20000]);
      expect(parseJsonPath('$.items[999999].bar')).toEqual([
        'items',
        999999,
        'bar',
      ]);
      expect(parseJsonPath("$['a.b']")).toEqual(['a.b']);
      expect(parseJsonPath('$["a.b"]')).toEqual(['a.b']);
      expect(parseJsonPath("$.foo['bar.baz']")).toEqual(['foo', 'bar.baz']);
      expect(parseJsonPath("$['foo']['bar']")).toEqual(['foo', 'bar']);
      expect(parseJsonPath("$['x[0]']")).toEqual(['x[0]']);
      expect(parseJsonPath("$['0']")).toEqual(['0']);
      expect(parseJsonPath("$['']")).toEqual(['']);
      expect(parseJsonPath("$['a\\'b']")).toEqual(["a'b"]);
      expect(parseJsonPath('$["a\\"b"]')).toEqual(['a"b']);
      expect(parseJsonPath("$['a\\\\b']")).toEqual(['a\\b']);
      expect(parseJsonPath("$['\\u0041\\n\\r\\t\\b\\f']")).toEqual([
        'A\n\r\t\b\f',
      ]);
    });
  });

  describe('appendJsonPathKey', () => {
    it('uses dot notation for simple identifiers and escapes other keys', () => {
      expect(appendJsonPathKey('$', 'foo')).toBe('$.foo');
      expect(appendJsonPathKey('$', '_private1')).toBe('$._private1');

      const specialKeys = [
        'a.b',
        "a'b",
        'a"b',
        'a\\b',
        'x[0]',
        'hello world',
        '0',
        '',
        'line\n\r\t\b\fbreak',
      ];
      for (const key of specialKeys) {
        const path = appendJsonPathKey('$', key);
        expect(path.startsWith("$['")).toBe(true);
        expect(parseJsonPath(path)).toEqual([key]);
      }
    });
  });

  describe('getValueByJsonPath', () => {
    it('resolves own object keys and in-bounds array indices', () => {
      expect(getValueByJsonPath({foo: 'bar'}, [])).toEqual([
        {foo: 'bar'},
        true,
      ]);
      expect(getValueByJsonPath({foo: 'bar'}, ['foo'])).toEqual(['bar', true]);
      expect(getValueByJsonPath({foo: 'bar'}, ['baz'])).toEqual([
        undefined,
        false,
      ]);
      expect(getValueByJsonPath({foo: {bar: 'baz'}}, ['foo', 'bar'])).toEqual([
        'baz',
        true,
      ]);
      expect(getValueByJsonPath({foo: ['bar', 'baz']}, ['foo', 1])).toEqual([
        'baz',
        true,
      ]);
      expect(getValueByJsonPath({foo: ['bar', 'baz']}, ['foo', 2])).toEqual([
        undefined,
        false,
      ]);
      expect(getValueByJsonPath({foo: ['bar', 'baz']}, ['foo', -1])).toEqual([
        undefined,
        false,
      ]);
      expect(getValueByJsonPath({foo: ['bar', 'baz']}, ['foo', 0.5])).toEqual([
        undefined,
        false,
      ]);
      expect(getValueByJsonPath({foo: ['bar', 'baz']}, ['foo', 'bar'])).toEqual(
        [undefined, false],
      );
      expect(getValueByJsonPath({foo: {'0': 'val'}}, ['foo', 0])).toEqual([
        undefined,
        false,
      ]);
    });

    it('rejects non-plain objects, inherited properties, and unsafe keys', () => {
      expect(getValueByJsonPath(new Date(), ['getTime'])).toEqual([
        undefined,
        false,
      ]);
      expect(getValueByJsonPath({foo: 'bar'}, ['toString'])).toEqual([
        undefined,
        false,
      ]);
      const objWithUnsafeOwn: unknown = JSON.parse(
        '{"__proto__": "a", "constructor": "b", "prototype": "c"}',
      );
      for (const unsafeKey of UNSAFE_PROPERTY_KEYS) {
        expect(getValueByJsonPath(objWithUnsafeOwn, [unsafeKey])).toEqual([
          undefined,
          false,
        ]);
      }
    });
  });

  describe('setValueByJsonPath', () => {
    it('creates nested objects and padded arrays while preserving type safety', () => {
      const target: Record<string, unknown> = {};
      setValueByJsonPath(target, [], 99);
      expect(target).toEqual({});

      setValueByJsonPath(target, ['foo'], 1);
      expect(target).toEqual({foo: 1});

      const nestedExisting: Record<string, unknown> = {foo: {}};
      setValueByJsonPath(nestedExisting, ['foo', 'bar'], 2);
      expect(nestedExisting).toEqual({foo: {bar: 2}});

      const nestedAuto: Record<string, unknown> = {};
      setValueByJsonPath(nestedAuto, ['foo', 'bar'], 2);
      expect(nestedAuto).toEqual({foo: {bar: 2}});

      const arrayAuto: Record<string, unknown> = {};
      setValueByJsonPath(arrayAuto, ['foo', 0], 3);
      expect(arrayAuto).toEqual({foo: [3]});

      const sparseArray: Record<string, unknown> = {};
      setValueByJsonPath(sparseArray, ['foo', 1], 4);
      expect(sparseArray).toEqual({foo: [null, 4]});
      setValueByJsonPath(sparseArray, ['foo', 0, 'name'], 'alice');
      expect(sparseArray).toEqual({foo: [{name: 'alice'}, 4]});

      const existingArray: Record<string, unknown> = {foo: [1]};
      setValueByJsonPath(existingArray, ['foo', 0], 5);
      setValueByJsonPath(existingArray, ['foo', 1], 6);
      expect(existingArray).toEqual({foo: [5, 6]});

      const stringLeaf: Record<string, unknown> = {foo: 'bar'};
      setValueByJsonPath(stringLeaf, ['foo', 'baz'], 1);
      expect(stringLeaf).toEqual({foo: 'bar'});

      const numberLeaf: Record<string, unknown> = {foo: 42};
      setValueByJsonPath(numberLeaf, ['foo', 0], 1);
      expect(numberLeaf).toEqual({foo: 42});

      const dateObj = new Date();
      const nestedNonPlain: Record<string, unknown> = {nested: dateObj};
      setValueByJsonPath(nestedNonPlain, ['nested', 'foo'], 1);
      expect('foo' in dateObj).toBe(false);

      const nonArrayTarget: Record<string, unknown> = {};
      setValueByJsonPath(nonArrayTarget, [0], 'ignored');
      expect(nonArrayTarget).toEqual({});
    });

    it('caps array indices at 10000 and rejects out-of-bounds writes without partial containers', () => {
      const allowed: Record<string, unknown> = {};
      setValueByJsonPath(allowed, ['items', 10_000], 'ok');
      expect((allowed['items'] as unknown[]).length).toBe(10_001);
      expect((allowed['items'] as unknown[])[10_000]).toBe('ok');

      const rejectedNew: Record<string, unknown> = {};
      setValueByJsonPath(rejectedNew, ['items', 20_000], 'scalar');
      setValueByJsonPath(rejectedNew, ['neg', -1], 'scalar');
      setValueByJsonPath(rejectedNew, ['frac', 1.5], 'scalar');
      expect(rejectedNew).toEqual({});

      const existing: Record<string, unknown> = {items: ['first']};
      setValueByJsonPath(existing, parseJsonPath('$.items[20000]'), 'scalar');
      expect(existing).toEqual({items: ['first']});

      setValueByJsonPath(existing, parseJsonPath('$.items[2]'), 'third');
      expect(existing).toEqual({items: ['first', null, 'third']});

      const cumulativeRejected: Record<string, unknown> = {};
      setValueByJsonPath(
        cumulativeRejected,
        parseJsonPath('$.a' + '[10000]'.repeat(50)),
        'overflow',
      );
      setValueByJsonPath(cumulativeRejected, ['a', 10_000, 0], 'overflow');
      setValueByJsonPath(cumulativeRejected, ['a', 5_000, 5_000], 'overflow');
      expect(cumulativeRejected).toEqual({});

      const cumulativeAllowed: Record<string, unknown> = {};
      setValueByJsonPath(cumulativeAllowed, ['a', 5_000, 4_999], 'ok');
      const outer = cumulativeAllowed['a'] as unknown[];
      expect(outer).toHaveLength(5_001);
      expect((outer[5_000] as unknown[])[4_999]).toBe('ok');
    });

    it('blocks unsafe prototype keys without creating intermediate objects', () => {
      const target: Record<string, unknown> = {};
      setValueByJsonPath(target, ['__proto__', 'polluted'], 'pwned');
      setValueByJsonPath(
        target,
        ['constructor', 'prototype', 'polluted2'],
        'pwned',
      );
      setValueByJsonPath(target, ['nested', 'prototype', 'x'], 'pwned');

      expect(target).toEqual({});
      expect('polluted' in {}).toBe(false);
      expect('polluted2' in {}).toBe(false);
    });
  });
});

describe('JsonPathTracker', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('tracks flat object fields across incomplete and complete chunks', () => {
    const tracker = new JsonPathTracker();

    expect(tracker.handleChunk('{"foo":')).toEqual([]);
    expect(tracker.handleChunk('"bar"')).toEqual([
      {jsonPath: '$.foo', stringValue: 'bar', willContinue: false},
    ]);
    expect(tracker.handleChunk('}')).toEqual([]);
  });

  it('tracks nested object fields across chunks', () => {
    const tracker = new JsonPathTracker();

    expect(tracker.handleChunk('{"foo": {')).toEqual([]);
    expect(tracker.handleChunk('"bar":')).toEqual([]);
    expect(tracker.handleChunk('"baz"')).toEqual([
      {jsonPath: '$.foo.bar', stringValue: 'baz', willContinue: false},
    ]);
    expect(tracker.handleChunk('}')).toEqual([]);
    expect(tracker.handleChunk('}')).toEqual([]);
  });

  it('tracks array elements with bracket indices and strips trailing commas', () => {
    const tracker = new JsonPathTracker();

    expect(tracker.handleChunk('{"tags": [')).toEqual([]);
    expect(tracker.handleChunk('"a"')).toEqual([
      {jsonPath: '$.tags[0]', stringValue: 'a', willContinue: false},
    ]);
    expect(tracker.handleChunk(',')).toEqual([]);
    expect(tracker.handleChunk('"b"')).toEqual([
      {jsonPath: '$.tags[1]', stringValue: 'b', willContinue: false},
    ]);
    expect(tracker.handleChunk(']}')).toEqual([]);

    const commaTracker = new JsonPathTracker();
    expect(commaTracker.handleChunk('{"first": 1,   ')).toEqual([
      {jsonPath: '$.first', numberValue: 1, willContinue: false},
    ]);
  });

  it('emits valueless PartialArg entries for empty objects and arrays', () => {
    const tracker = new JsonPathTracker();
    const diffs = tracker.handleChunk('{"emptyObj": {}, "emptyArr": []}');

    expect(diffs).toEqual([
      {jsonPath: '$.emptyObj', willContinue: false},
      {jsonPath: '$.emptyArr', willContinue: false},
    ]);
    for (const diff of diffs) {
      expect(diff.nullValue).toBeUndefined();
    }
  });

  it('emits scalar types including numbers, booleans, and NULL_VALUE for null', () => {
    const tracker = new JsonPathTracker();
    const diffs = tracker.handleChunk(
      '{"intVal": 1, "negVal": -5, "floatVal": 1.5, "boolTrue": true, "boolFalse": false, "nullField": null}',
    );

    expect(diffs).toEqual([
      {jsonPath: '$.intVal', numberValue: 1, willContinue: false},
      {jsonPath: '$.negVal', numberValue: -5, willContinue: false},
      {jsonPath: '$.floatVal', numberValue: 1.5, willContinue: false},
      {jsonPath: '$.boolTrue', boolValue: true, willContinue: false},
      {jsonPath: '$.boolFalse', boolValue: false, willContinue: false},
      {jsonPath: '$.nullField', nullValue: 'NULL_VALUE', willContinue: false},
    ]);
  });

  it('defers dangling numeric literals until a delimiter or brace arrives', () => {
    const tracker = new JsonPathTracker();

    expect(tracker.handleChunk('{"n": 1')).toEqual([]);
    expect(tracker.handleChunk('')).toEqual([]);
    expect(tracker.handleChunk('2')).toEqual([]);
    expect(tracker.handleChunk('3}')).toEqual([
      {jsonPath: '$.n', numberValue: 123, willContinue: false},
    ]);
  });

  it('emits valueless PartialArg entries when numeric values overflow float64', () => {
    const tracker = new JsonPathTracker();

    expect(tracker.handleChunk('{"a": 1e309}')).toEqual([
      {jsonPath: '$.a', willContinue: false},
    ]);
    expect(tracker.handleChunk(`{"b": ${'1'.repeat(5000)}}`)).toEqual([
      {jsonPath: '$.b', willContinue: false},
    ]);
  });

  it('gates fast-path detection while outer objects are pending', () => {
    const tracker = new JsonPathTracker();

    expect(tracker.handleChunk('{"foo": ')).toEqual([]);
    expect(tracker.handleChunk('{"bar": "baz"}')).toEqual([
      {jsonPath: '$.foo.bar', stringValue: 'baz', willContinue: false},
    ]);
    expect(tracker.handleChunk('}')).toEqual([]);
  });

  it('streams large strings across small chunks with correct continuation flags', () => {
    const tracker = new JsonPathTracker();
    const payloadBody = 'x'.repeat(5000);

    expect(tracker.handleChunk('{"code":')).toEqual([]);
    const diffs: PartialArg[] = [];
    diffs.push(...tracker.handleChunk(' "'));
    expect(tracker.handleChunk('')).toEqual([]);

    for (let i = 0; i < payloadBody.length; i += 5) {
      const chunkDiffs = tracker.handleChunk(payloadBody.slice(i, i + 5));
      expect(chunkDiffs).toHaveLength(1);
      expect(chunkDiffs[0].willContinue).toBe(true);
      diffs.push(...chunkDiffs);
    }

    const closing = tracker.handleChunk('"}');
    expect(closing).toEqual([
      {jsonPath: '$.code', stringValue: '', willContinue: false},
    ]);
    diffs.push(...closing);

    const reconstructed = diffs.map((d) => d.stringValue ?? '').join('');
    expect(reconstructed).toBe(payloadBody);
  });

  it('decodes escaped string content and boundary-split escape sequences', () => {
    const tracker = new JsonPathTracker();

    expect(tracker.handleChunk('{"code": "hello \\"world\\" and ')).toEqual([
      {
        jsonPath: '$.code',
        stringValue: 'hello "world" and ',
        willContinue: true,
      },
    ]);
    expect(tracker.handleChunk('backslash \\\\ and brace {}}"}')).toEqual([
      {
        jsonPath: '$.code',
        stringValue: 'backslash \\ and brace {}}',
        willContinue: false,
      },
    ]);

    const boundaryTracker = new JsonPathTracker();
    expect(boundaryTracker.handleChunk('{"text": "line1\\')).toEqual([]);
    expect(boundaryTracker.handleChunk('nline2')).toEqual([
      {jsonPath: '$.text', stringValue: 'line1\nline2', willContinue: true},
    ]);
    expect(boundaryTracker.handleChunk('"}')).toEqual([
      {jsonPath: '$.text', stringValue: '', willContinue: false},
    ]);
  });

  it('emits terminal willContinue=false when a string closes or transitions to another field', () => {
    const tracker = new JsonPathTracker();

    expect(tracker.handleChunk('{"text": "hello ')).toEqual([
      {jsonPath: '$.text', stringValue: 'hello ', willContinue: true},
    ]);
    expect(tracker.handleChunk('world')).toEqual([
      {jsonPath: '$.text', stringValue: 'world', willContinue: true},
    ]);
    expect(tracker.handleChunk('"}')).toEqual([
      {jsonPath: '$.text', stringValue: '', willContinue: false},
    ]);

    const sameChunkTracker = new JsonPathTracker();
    expect(
      sameChunkTracker.handleChunk('{"a": "first", "b": "second '),
    ).toEqual([
      {jsonPath: '$.a', stringValue: 'first', willContinue: false},
      {jsonPath: '$.b', stringValue: 'second ', willContinue: true},
    ]);
    expect(sameChunkTracker.handleChunk('word", "c": "third"}')).toEqual([
      {jsonPath: '$.b', stringValue: 'word', willContinue: false},
      {jsonPath: '$.c', stringValue: 'third', willContinue: false},
    ]);

    const nextKeyTracker = new JsonPathTracker();
    expect(nextKeyTracker.handleChunk('{"key1": "value1')).toEqual([
      {jsonPath: '$.key1', stringValue: 'value1', willContinue: true},
    ]);
    expect(nextKeyTracker.handleChunk('", "key2')).toEqual([]);
    expect(nextKeyTracker.handleChunk('Name')).toEqual([]);
    expect(nextKeyTracker.handleChunk('": "value2"}')).toEqual([
      {jsonPath: '$.key1', stringValue: '', willContinue: false},
      {jsonPath: '$.key2Name', stringValue: 'value2', willContinue: false},
    ]);
  });

  it.each([
    {
      name: 'lowercase high and low surrogate in separate chunks',
      chunks: ['{"text": "hello ', '\\ud83d', '\\ude00', ' world"}'],
    },
    {
      name: 'high surrogate attached to preceding text',
      chunks: ['{"text": "hello \\ud83d', '\\ude00 world"}'],
    },
    {
      name: 'uppercase hex surrogate escapes',
      chunks: ['{"text": "hello ', '\\uD83D', '\\uDE00', ' world"}'],
    },
    {
      name: 'split inside the low surrogate escape',
      chunks: ['{"text": "hello ', '\\ud83d\\u', 'de00', ' world"}'],
    },
  ])('preserves UTF-16 surrogate pairs for $name', ({chunks}) => {
    const tracker = new JsonPathTracker();
    const partialArgs = streamChunks(tracker, chunks);

    const joined = partialArgs.map((arg) => arg.stringValue ?? '').join('');
    expect(joined).toBe('hello 😀 world');

    for (const arg of partialArgs) {
      const text = arg.stringValue ?? '';
      for (let i = 0; i < text.length; i++) {
        const code = text.charCodeAt(i);
        if (code >= 0xd800 && code <= 0xdbff) {
          const next = text.charCodeAt(i + 1);
          expect(next).toBeGreaterThanOrEqual(0xdc00);
          expect(next).toBeLessThanOrEqual(0xdfff);
        }
      }
    }
  });

  it('distinguishes literal escaped backslashes from high surrogate escapes', () => {
    const literalTracker = new JsonPathTracker();
    expect(literalTracker.handleChunk('{"text": "hello \\\\ud83d')).toEqual([
      {
        jsonPath: '$.text',
        stringValue: 'hello \\ud83d',
        willContinue: true,
      },
    ]);

    const realEscapeTracker = new JsonPathTracker();
    expect(
      realEscapeTracker.handleChunk('{"text": "hello \\\\\\ud83d'),
    ).toEqual([]);
    expect(realEscapeTracker.handleChunk('\\ude00"}')).toEqual([
      {
        jsonPath: '$.text',
        stringValue: 'hello \\😀',
        willContinue: false,
      },
    ]);
  });

  it('resumes streaming if a high surrogate closes without a low surrogate', () => {
    const tracker = new JsonPathTracker();

    expect(tracker.handleChunk('{"text": "a')).toEqual([
      {jsonPath: '$.text', stringValue: 'a', willContinue: true},
    ]);
    expect(tracker.handleChunk('\\ud83d')).toEqual([]);
    expect(tracker.handleChunk('b"}')).toEqual([
      {jsonPath: '$.text', stringValue: '\ud83db', willContinue: false},
    ]);
  });

  it('escapes keys containing dots, quotes, backslashes, brackets, and spaces', () => {
    const tracker = new JsonPathTracker();

    expect(tracker.handleChunk('{"a.b": "hel')).toEqual([
      {jsonPath: "$['a.b']", stringValue: 'hel', willContinue: true},
    ]);
    expect(tracker.handleChunk('lo')).toEqual([
      {jsonPath: "$['a.b']", stringValue: 'lo', willContinue: true},
    ]);
    expect(tracker.handleChunk('"}')).toEqual([
      {jsonPath: "$['a.b']", stringValue: '', willContinue: false},
    ]);

    const specialDiffs = tracker.handleChunk(
      '{"a\'b": 1, "a\\\\b": 2, "x[0]": 3, "0": 4, "with space": 5}',
    );
    expect(specialDiffs).toEqual([
      {jsonPath: "$['0']", numberValue: 4, willContinue: false},
      {jsonPath: "$['a\\'b']", numberValue: 1, willContinue: false},
      {jsonPath: "$['a\\\\b']", numberValue: 2, willContinue: false},
      {jsonPath: "$['x[0]']", numberValue: 3, willContinue: false},
      {jsonPath: "$['with space']", numberValue: 5, willContinue: false},
    ]);

    expect(tracker.handleChunk('{"a\\')).toEqual([]);
    expect(tracker.handleChunk('"b": "x')).toEqual([
      {jsonPath: "$['a\"b']", stringValue: 'x', willContinue: true},
    ]);
    expect(tracker.handleChunk('y')).toEqual([
      {jsonPath: "$['a\"b']", stringValue: 'y', willContinue: true},
    ]);
    expect(tracker.handleChunk('"}')).toEqual([
      {jsonPath: "$['a\"b']", stringValue: '', willContinue: false},
    ]);

    expect(tracker.handleChunk('{"\\u0041\\/\\ud83d\\ude00": "em')).toEqual([
      {jsonPath: "$['A/😀']", stringValue: 'em', willContinue: true},
    ]);
    expect(tracker.handleChunk('oji"}')).toEqual([
      {jsonPath: "$['A/😀']", stringValue: 'oji', willContinue: false},
    ]);

    expect(tracker.handleChunk('{"a\\q": "x"}')).toEqual([]);
    expect(tracker.handleChunk('{"a\\u12": "x"}')).toEqual([]);
    expect(tracker.handleChunk('{"a\nb": "x"}')).toEqual([]);
  });

  it('prevents prototype pollution while safely streaming own constructor properties', () => {
    const tracker = new JsonPathTracker();

    const pollutionDiffs = tracker.handleChunk(
      '{"__proto__": {"polluted": "x"}, "constructor": {"prototype": {"polluted2": "y"}}, "safe": "ok"}',
    );
    expect(pollutionDiffs).toEqual([
      {jsonPath: '$.__proto__.polluted', stringValue: 'x', willContinue: false},
      {
        jsonPath: '$.constructor.prototype.polluted2',
        stringValue: 'y',
        willContinue: false,
      },
      {jsonPath: '$.safe', stringValue: 'ok', willContinue: false},
    ]);
    expect('polluted' in {}).toBe(false);
    expect('polluted2' in {}).toBe(false);

    const constructorStringDiffs = streamChunks(tracker, [
      '{"constructor": "hel',
      'lo',
      '"}',
    ]);
    expect(constructorStringDiffs).toEqual([
      {jsonPath: '$.constructor', stringValue: 'hel', willContinue: true},
      {jsonPath: '$.constructor', stringValue: 'lo', willContinue: true},
      {jsonPath: '$.constructor', stringValue: '', willContinue: false},
    ]);
    expect('polluted' in {}).toBe(false);
  });

  it('degrades cleanly to empty diffs on deep nesting and parser errors', () => {
    const tracker = new JsonPathTracker();

    expect(tracker.handleChunk('['.repeat(20_000))).toEqual([]);

    const moderateTracker = new JsonPathTracker();
    const depth = 120;
    const expectedPath = '$.a' + '.a'.repeat(depth - 1) + '.val';
    expect(
      moderateTracker.handleChunk('{"a": '.repeat(depth) + '{"val": "hello'),
    ).toEqual([
      {jsonPath: expectedPath, stringValue: 'hello', willContinue: true},
    ]);
    expect(moderateTracker.handleChunk(' world"}' + '}'.repeat(depth))).toEqual(
      [{jsonPath: expectedPath, stringValue: ' world', willContinue: false}],
    );
    expect(moderateTracker.handleChunk('{"next": "value"}')).toEqual([
      {jsonPath: '$.next', stringValue: 'value', willContinue: false},
    ]);

    const deepTracker = new JsonPathTracker();
    const deepOverflow = 20_000;
    expect(
      deepTracker.handleChunk(
        '{"a":'.repeat(deepOverflow) + '1' + '}'.repeat(deepOverflow),
      ),
    ).toEqual([]);

    const spyTracker = new JsonPathTracker();
    vi.spyOn(JSON, 'parse').mockImplementationOnce(() => {
      throw new RangeError('Maximum call stack size exceeded');
    });
    expect(spyTracker.handleChunk('{"a": 1}')).toEqual([]);

    vi.spyOn(JSON, 'parse').mockImplementationOnce(() => {
      throw new TypeError('Unexpected failure');
    });
    expect(() => spyTracker.handleChunk('{"b": 2}')).toThrow(TypeError);
  });

  it('ignores non-object JSON roots and resets state between complete payloads', () => {
    const tracker = new JsonPathTracker();

    expect(tracker.handleChunk('   ')).toEqual([]);
    expect(tracker.handleChunk('[1, 2, 3]')).toEqual([]);

    const first = tracker.handleChunk('{"val": "hello"}');
    expect(first).toEqual([
      {jsonPath: '$.val', stringValue: 'hello', willContinue: false},
    ]);

    const second = tracker.handleChunk('{"val": "hello"}');
    expect(second).toEqual([
      {jsonPath: '$.val', stringValue: 'hello', willContinue: false},
    ]);

    expect(tracker.handleChunk('{"a": "x"')).toEqual([
      {jsonPath: '$.a', stringValue: 'x', willContinue: false},
    ]);
    expect(tracker.handleChunk('}')).toEqual([]);
    expect(tracker.handleChunk('{"b": "y"}')).toEqual([
      {jsonPath: '$.b', stringValue: 'y', willContinue: false},
    ]);

    expect(tracker.handleChunk('{"foo": "bar"}')).toEqual([
      {jsonPath: '$.foo', stringValue: 'bar', willContinue: false},
    ]);
    expect(tracker.handleChunk('{"foo": "bar", "baz": "qux"}')).toEqual([
      {jsonPath: '$.foo', stringValue: 'bar', willContinue: false},
      {jsonPath: '$.baz', stringValue: 'qux', willContinue: false},
    ]);
  });

  it('tracks open strings accurately when numeric-string keys reorder Object.entries', () => {
    const tracker = new JsonPathTracker();

    expect(
      tracker.handleChunk('{"summary": "Q1 report", "2026": "Revenue '),
    ).toEqual([
      {jsonPath: "$['2026']", stringValue: 'Revenue ', willContinue: true},
      {jsonPath: '$.summary', stringValue: 'Q1 report', willContinue: false},
    ]);
    expect(tracker.handleChunk('grew 20%')).toEqual([
      {jsonPath: "$['2026']", stringValue: 'grew 20%', willContinue: true},
    ]);
    expect(tracker.handleChunk('"}')).toEqual([
      {jsonPath: "$['2026']", stringValue: '', willContinue: false},
    ]);

    expect(
      tracker.handleChunk('{"10": "ten", "0": "zero", "2": "two '),
    ).toEqual([
      {jsonPath: "$['0']", stringValue: 'zero', willContinue: false},
      {jsonPath: "$['2']", stringValue: 'two ', willContinue: true},
      {jsonPath: "$['10']", stringValue: 'ten', willContinue: false},
    ]);
    expect(tracker.handleChunk('more')).toEqual([
      {jsonPath: "$['2']", stringValue: 'more', willContinue: true},
    ]);
    expect(tracker.handleChunk('"}')).toEqual([
      {jsonPath: "$['2']", stringValue: '', willContinue: false},
    ]);

    expect(tracker.handleChunk('{"items": [1, "a')).toEqual([
      {jsonPath: '$.items[0]', numberValue: 1, willContinue: false},
      {jsonPath: '$.items[1]', stringValue: 'a', willContinue: true},
    ]);
    expect(tracker.handleChunk('b", {"summary": "Q1", "2026": "Rev ')).toEqual([
      {jsonPath: '$.items[1]', stringValue: 'b', willContinue: false},
      {jsonPath: "$.items[2]['2026']", stringValue: 'Rev ', willContinue: true},
      {
        jsonPath: '$.items[2].summary',
        stringValue: 'Q1',
        willContinue: false,
      },
    ]);
    expect(tracker.handleChunk('20%')).toEqual([
      {jsonPath: "$.items[2]['2026']", stringValue: '20%', willContinue: true},
    ]);
    expect(tracker.handleChunk('"}]}')).toEqual([
      {jsonPath: "$.items[2]['2026']", stringValue: '', willContinue: false},
    ]);
  });

  it('does not hijack close sentinels or wrong paths on duplicate keys', () => {
    const tracker = new JsonPathTracker();

    expect(tracker.handleChunk('{"a": "hi", "b": "x')).toEqual([
      {jsonPath: '$.a', stringValue: 'hi', willContinue: false},
      {jsonPath: '$.b', stringValue: 'x', willContinue: true},
    ]);
    expect(tracker.handleChunk('", "a": "hi')).toEqual([
      {jsonPath: '$.b', stringValue: '', willContinue: false},
    ]);
    expect(tracker.handleChunk(' there')).toEqual([
      {jsonPath: '$.a', stringValue: ' there', willContinue: true},
    ]);
    expect(tracker.handleChunk('"}')).toEqual([
      {jsonPath: '$.a', stringValue: '', willContinue: false},
    ]);

    expect(tracker.handleChunk('{"a": "hi')).toEqual([
      {jsonPath: '$.a', stringValue: 'hi', willContinue: true},
    ]);
    expect(tracker.handleChunk('", "a": "hi')).toEqual([
      {jsonPath: '$.a', stringValue: '', willContinue: false},
    ]);
    expect(tracker.handleChunk(' there')).toEqual([
      {jsonPath: '$.a', stringValue: ' there', willContinue: true},
    ]);
    expect(tracker.handleChunk('"}')).toEqual([
      {jsonPath: '$.a', stringValue: '', willContinue: false},
    ]);

    expect(tracker.handleChunk('{"a": "hi", "b": "x')).toEqual([
      {jsonPath: '$.a', stringValue: 'hi', willContinue: false},
      {jsonPath: '$.b', stringValue: 'x', willContinue: true},
    ]);
    expect(tracker.handleChunk('", "b": "x2", "a": "hi')).toEqual([
      {jsonPath: '$.b', stringValue: '2', willContinue: false},
    ]);
    expect(tracker.handleChunk(' there')).toEqual([
      {jsonPath: '$.a', stringValue: ' there', willContinue: true},
    ]);
    expect(tracker.handleChunk('"}')).toEqual([
      {jsonPath: '$.a', stringValue: '', willContinue: false},
    ]);

    expect(tracker.handleChunk('{"a": "hi", "b": "x')).toEqual([
      {jsonPath: '$.a', stringValue: 'hi', willContinue: false},
      {jsonPath: '$.b', stringValue: 'x', willContinue: true},
    ]);
    expect(tracker.handleChunk('", "a": "yo')).toEqual([
      {jsonPath: '$.b', stringValue: '', willContinue: false},
      {jsonPath: '$.a', stringValue: 'yo', willContinue: true},
    ]);
    expect(tracker.handleChunk(' there')).toEqual([
      {jsonPath: '$.a', stringValue: ' there', willContinue: true},
    ]);
    expect(tracker.handleChunk('"}')).toEqual([
      {jsonPath: '$.a', stringValue: '', willContinue: false},
    ]);
  });

  it('routes raw C0 control characters through JSON.parse instead of the string fast-path', () => {
    const tracker = new JsonPathTracker();

    expect(tracker.handleChunk('{"a": "hel')).toEqual([
      {jsonPath: '$.a', stringValue: 'hel', willContinue: true},
    ]);
    expect(tracker.handleChunk('lo\nwo')).toEqual([]);
    expect(tracker.handleChunk('rld", "b": 1}')).toEqual([]);
    expect(tracker.handleChunk('{"c": 2}')).toEqual([
      {jsonPath: '$.c', numberValue: 2, willContinue: false},
    ]);

    for (const controlChar of ['\x00', '\t', '\r', '\x1f']) {
      const controlTracker = new JsonPathTracker();
      expect(controlTracker.handleChunk('{"a": "pre')).toEqual([
        {jsonPath: '$.a', stringValue: 'pre', willContinue: true},
      ]);
      expect(controlTracker.handleChunk(`mid${controlChar}post`)).toEqual([]);
      expect(controlTracker.handleChunk('"}')).toEqual([]);
    }

    const delTracker = new JsonPathTracker();
    expect(delTracker.handleChunk('{"a": "pre')).toEqual([
      {jsonPath: '$.a', stringValue: 'pre', willContinue: true},
    ]);
    expect(delTracker.handleChunk('mid\x7fpost')).toEqual([
      {jsonPath: '$.a', stringValue: 'mid\x7fpost', willContinue: true},
    ]);
    expect(delTracker.handleChunk('"}')).toEqual([
      {jsonPath: '$.a', stringValue: '', willContinue: false},
    ]);
  });
});
