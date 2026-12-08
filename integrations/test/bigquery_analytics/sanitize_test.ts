/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {logger} from '@google/adk';
import {describe, expect, it, vi} from 'vitest';
import {
  FORMATTER_FAILED_SENTINEL,
  settleFormatterOutcome,
} from '../../src/bigquery_analytics/formatter_outcome.js';
import {
  pythonJsonDumps,
  pythonJsonLoads,
  type PythonJsonValue,
} from '../../src/bigquery_analytics/python_json.js';
import {
  enumLabel,
  MAX_JSON_INSPECT_CHARS,
  MAX_SANITIZE_NODES,
  normalizeJsonNative,
  recursiveSmartTruncate,
  safeGet,
  sanitizeSensitiveText,
  stripBomWs,
} from '../../src/bigquery_analytics/sanitize.js';
import {snakeCaseKeysDeep} from '../../src/bigquery_analytics/snake_case.js';
import {type JsonValue} from '../../src/bigquery_analytics/types.js';

// Ported from adk-python
// tests/unittests/plugins/test_bigquery_agent_analytics_plugin.py.

interface Truncated {
  out: JsonValue;
  truncated: boolean;
}

function truncateWithBudget(
  value: unknown,
  maxLen: number,
  budget: number,
): Truncated {
  const {value: out, isTruncated} = recursiveSmartTruncate({
    value,
    maxLen,
    budget,
  });
  return {out, truncated: isTruncated};
}

function truncate(value: unknown, maxLen: number): Truncated {
  return truncateWithBudget(value, maxLen, MAX_SANITIZE_NODES);
}

function range(count: number): Array<number> {
  const out: Array<number> = [];
  for (let index = 0; index < count; index += 1) {
    out.push(index);
  }
  return out;
}

function field(value: JsonValue, key: string): JsonValue {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new TypeError('expected an object');
  }
  const child = value[key];
  if (child === undefined) {
    throw new TypeError(`missing ${key}`);
  }
  return child;
}

function text(value: JsonValue, key: string): string {
  const child = field(value, key);
  if (typeof child !== 'string') {
    throw new TypeError(`${key} is not a string`);
  }
  return child;
}

function dumps(value: JsonValue): string {
  return pythonJsonDumps(value);
}

describe('recursiveSmartTruncate', () => {
  it('truncates nested strings', () => {
    const long = 'long string'.repeat(10);
    const {out, truncated} = truncate(
      {a: long, b: ['short', long], c: {d: long}},
      10,
    );
    expect(truncated).toBe(true);
    expect(out).toEqual({
      a: 'long strin...[TRUNCATED]',
      b: ['short', 'long strin...[TRUNCATED]'],
      c: {d: 'long strin...[TRUNCATED]'},
    });
  });

  it('walks class instances like dataclasses', () => {
    class MissedKpi {
      constructor(
        public kpi: string,
        public value: number,
      ) {}
    }
    class Incident {
      constructor(
        public id: string,
        public kpiMissed: Array<MissedKpi>,
        public status: string,
      ) {}
    }
    const {out, truncated} = truncate(
      {
        result: new Incident(
          'inc-123',
          [new MissedKpi('latency', 99.9)],
          'active',
        ),
      },
      1000,
    );
    expect(truncated).toBe(false);
    expect(out).toEqual({
      result: {
        id: 'inc-123',
        kpiMissed: [{kpi: 'latency', value: 99.9}],
        status: 'active',
      },
    });
  });

  it('redacts sensitive and temp: keys case-insensitively', () => {
    const {out, truncated} = truncate(
      {
        client_secret: 'super-secret-123',
        access_token: 'sample-access-token',
        refresh_token: 'sample-refresh-token',
        id_token: 'sample-id-token',
        api_key: 'sample-api-key',
        password: 'my-password',
        private_key: 'private-key-material',
        token: 'generic-token',
        secret: 'generic-secret',
        authorization: 'Bearer credential',
        safe_key: 'safe-value',
        'temp:auth_state': 'some-auth-state',
        nested: {CLIENT_SECRET: 'nested-secret', normal: 'value'},
      },
      1000,
    );
    expect(truncated).toBe(false);
    expect(out).toEqual({
      client_secret: '[REDACTED]',
      access_token: '[REDACTED]',
      refresh_token: '[REDACTED]',
      id_token: '[REDACTED]',
      api_key: '[REDACTED]',
      password: '[REDACTED]',
      private_key: '[REDACTED]',
      token: '[REDACTED]',
      secret: '[REDACTED]',
      authorization: '[REDACTED]',
      safe_key: 'safe-value',
      'temp:auth_state': '[REDACTED]',
      nested: {CLIENT_SECRET: '[REDACTED]', normal: 'value'},
    });
  });

  it('redacts JSON blobs through escapes and arrays, and leaves innocent blobs byte-for-byte', () => {
    const escaped = truncate(
      {blob: '{"access\\u005ftoken": "SECRET-A"}'},
      10_000,
    ).out;
    expect(dumps(escaped)).not.toContain('SECRET-A');
    expect(pythonJsonLoads(text(escaped, 'blob')).value).toEqual({
      access_token: '[REDACTED]',
    });

    const array = truncate(
      {blob: '[{"api_key": "SECRET-B"}, {"plain": "ok"}]'},
      10_000,
    ).out;
    expect(dumps(array)).not.toContain('SECRET-B');
    expect(pythonJsonLoads(text(array, 'blob')).value).toEqual([
      {api_key: '[REDACTED]'},
      {plain: 'ok'},
    ]);
    expect(text(array, 'blob')).toBe(
      '[{"api_key": "[REDACTED]"}, {"plain": "ok"}]',
    );

    const innocent = '{"note":  "spacing preserved"}';
    expect(truncate({blob: innocent}, 10_000).out).toEqual({blob: innocent});
  });

  it('always reserializes a blob with duplicate keys', () => {
    const {out} = truncate(
      {blob: '{"access_token": "SECRET-DUP", "access_token": "[REDACTED]"}'},
      10_000,
    );
    expect(dumps(out)).not.toContain('SECRET-DUP');
    expect(pythonJsonLoads(text(out, 'blob')).value).toEqual({
      access_token: '[REDACTED]',
    });
  });

  it('redacts Map entries', () => {
    const {out} = truncate(
      {map: new Map([['access_token', 'SECRET-MAP']])},
      10_000,
    );
    expect(out).toEqual({map: {access_token: '[REDACTED]'}});
  });

  it('fails closed on JSON nested beyond the fixed limit', () => {
    expect(
      truncate({blob: '['.repeat(10_000) + ']'.repeat(10_000)}, 500 * 1024).out,
    ).toEqual({
      blob: '[UNPARSEABLE_JSON_BLOB]',
    });
  });

  it('ignores brackets inside strings when measuring nesting', () => {
    const blob = pythonJsonDumps({
      note: `prose ${'['.repeat(1001)}${']'.repeat(1001)}`,
    });
    expect(truncate({blob}, 500 * 1024)).toEqual({
      out: {blob},
      truncated: false,
    });
  });

  it('fails closed on integers Python cannot materialize', () => {
    const {out} = truncate(
      {blob: `{"access_token": "SECRET-BIGINT", "n": ${'9'.repeat(5000)}}`},
      500 * 1024,
    );
    expect(out).toEqual({blob: '[UNPARSEABLE_JSON_BLOB]'});
  });

  it.each([
    String.raw`{"access\u005ftoken":"SECRET-TRAIL"} trailing`,
    '{"access_token":"SECRET-MALFORMED"',
    '[{"api_key":"SECRET-ARRAY"}, oops]',
  ])('fails closed on malformed container blob %s', (blob) => {
    expect(truncate({blob}, 10_000).out).toEqual({
      blob: '[UNPARSEABLE_JSON_BLOB]',
    });
  });

  it('fails closed on a container blob over the content limit', () => {
    expect(truncate({blob: `{"k": "${'x'.repeat(5000)}"}`}, 100)).toEqual({
      out: {blob: '[UNPARSEABLE_JSON_BLOB]'},
      truncated: true,
    });
  });

  it('classifies the entire emitted value in unlimited mode', () => {
    const raw = `"${'a'.repeat(MAX_JSON_INSPECT_CHARS + 10)}\\u007b\\"access\\u005ftoken\\":\\"R15-UNLIMITED-SECRET\\"\\u007d"`;
    expect(truncate({blob: raw}, -1)).toEqual({
      out: {blob: '[UNPARSEABLE_JSON_BLOB]'},
      truncated: true,
    });

    const prose = `"${'hello world '.repeat(Math.floor(MAX_JSON_INSPECT_CHARS / 12) + 10)}"`;
    const {out, truncated} = truncate({s: prose}, -1);
    expect(text(out, 's')).toBe(prose);
    expect(truncated).toBe(false);
  });

  it('fails closed on an over-limit quoted value hiding an escaped container', () => {
    const raw = `"note \\u007b\\"access\\u005ftoken\\":\\"R14-OVERLIMIT-SECRET\\"\\u007d${'x'.repeat(10_050)}"`;
    expect(truncate({blob: raw}, 10_000)).toEqual({
      out: {blob: '[UNPARSEABLE_JSON_BLOB]'},
      truncated: true,
    });

    const {out, truncated} = truncate(
      {s: `"${'hello world '.repeat(2000)}"`},
      1000,
    );
    expect(text(out, 's').endsWith('...[TRUNCATED]')).toBe(true);
    expect(truncated).toBe(true);
  });

  it('fails closed on prose inside an encoded string hiding a container', () => {
    const raw = String.raw`"note \u007b\"access\u005ftoken\":\"R13-SECRET\"\u007d"`;
    expect(truncate({blob: raw}, 10_000)).toEqual({
      out: {blob: '[UNPARSEABLE_JSON_BLOB]'},
      truncated: true,
    });
    for (const prose of [
      '"just quoted prose"',
      pythonJsonDumps('he said "hi"'),
    ]) {
      expect(truncate({s: prose}, 10_000)).toEqual({
        out: {s: prose},
        truncated: false,
      });
    }
  });

  it('redacts an encoded document after prose in the suffix', () => {
    const {out} = truncate(
      {b: '"note" then "\\u007b\\"access_token\\":\\"R12-SECRET\\"\\u007d"'},
      10_000,
    );
    expect(dumps(out)).not.toContain('R12-SECRET');
    expect(text(out, 'b')).toContain('[REDACTED]');

    const chain = truncate(
      {
        b: '"note" one "plain" two "\\u007b\\"refresh_token\\":\\"R12-CHAIN-SECRET\\"\\u007d"',
      },
      10_000,
    ).out;
    expect(dumps(chain)).not.toContain('R12-CHAIN-SECRET');

    expect(truncate({s: '"note" \\then "x"'}, 10_000)).toEqual({
      out: {s: '[UNPARSEABLE_JSON_BLOB]'},
      truncated: true,
    });
    expect(truncate({s: '"a" and then "b" happened'}, 10_000)).toEqual({
      out: {s: '"a" and then "b" happened'},
      truncated: false,
    });
  });

  it('redacts a trailing unicode-escaped document', () => {
    const {out} = truncate(
      {b: '"note" "\\u007b\\"access_token\\":\\"R11-SECRET\\"\\u007d"'},
      10_000,
    );
    expect(dumps(out)).not.toContain('R11-SECRET');
    expect(text(out, 'b')).toContain('[REDACTED]');

    expect(truncate({s: '"note" \\x'}, 10_000)).toEqual({
      out: {s: '[UNPARSEABLE_JSON_BLOB]'},
      truncated: true,
    });
    for (const prose of [
      '"hello" she said',
      '"a" and then "b" happened',
      '"note" "just more prose"',
    ]) {
      expect(truncate({s: prose}, 10_000)).toEqual({
        out: {s: prose},
        truncated: false,
      });
    }
  });

  it('fails closed on an unterminated quoted container', () => {
    expect(
      truncate({cache: '"{\\"access_token\\":\\"R10-SECRET\\"}'}, 10_000),
    ).toEqual({
      out: {cache: '[UNPARSEABLE_JSON_BLOB]'},
      truncated: true,
    });
    const prose = '"unterminated prose without a container';
    expect(truncate({s: prose}, 10_000)).toEqual({
      out: {s: prose},
      truncated: false,
    });
  });

  it.each(['\u00a0', '\u2003', '\ufeff'])(
    'normalizes Unicode whitespace and BOM %j inside quoted layers',
    (pad) => {
      const under = pythonJsonDumps(
        pad + pythonJsonDumps({access_token: 'R8-WS-SECRET'}),
      );
      expect(dumps(truncate({b: under}, 10_000).out)).not.toContain(
        'R8-WS-SECRET',
      );

      const inner = pythonJsonDumps({
        access_token: `R8-WS-OVER-SECRET-${'x'.repeat(300)}`,
      });
      const over = JSON.stringify(pad + inner);
      const {out, truncated} = truncate({b: over}, 120);
      expect(dumps(out)).not.toContain('R8-WS-OVER-SECRET');
      expect(truncated).toBe(true);
    },
  );

  it('fails closed on credential JSON smuggled after a quoted prefix', () => {
    for (const value of [
      '"note" {"access_token":"R8-SUFFIX-SECRET"}',
      '"note" blah {"refresh_token":"R8-SUFFIX-SECRET-2"}',
    ]) {
      const {out, truncated} = truncate({b: value}, 10_000);
      expect(dumps(out)).not.toContain('R8-SUFFIX-SECRET');
      expect(truncated).toBe(true);
    }
    const prose = '"hello" she said, "twice"';
    expect(truncate({s: prose}, 10_000)).toEqual({
      out: {s: prose},
      truncated: false,
    });
  });

  it('never calls an overridden toString on a safe scalar', () => {
    class SneakyDate extends Date {
      override toString(): string {
        return 'R8-DATE-SECRET';
      }
      override toISOString(): string {
        return 'R8-DATE-SECRET';
      }
    }
    const {out} = truncate({d: new SneakyDate(0)}, 10_000);
    expect(out).toEqual({d: '1970-01-01T00:00:00.000Z'});
  });

  it('reports truncation of an over-limit safe scalar', () => {
    const {out, truncated} = truncate(new Date(0), 8);
    expect(out).toBe('1970-01-...[TRUNCATED]');
    expect(truncated).toBe(true);
  });

  it('fails closed on hostile container protocols without leaking their errors', () => {
    const evilObject = new Proxy(
      {},
      {
        ownKeys: () => {
          throw new Error('R8-OBJECT-SECRET');
        },
      },
    );
    const evilList = new Proxy([1], {
      getOwnPropertyDescriptor: () => {
        throw new Error('R8-LIST-SECRET');
      },
    });
    const {out, truncated} = truncate({m: evilObject, l: evilList}, 10_000);
    expect(out).toEqual({m: '[UNSUPPORTED_OBJECT]', l: '[UNSUPPORTED_OBJECT]'});
    expect(truncated).toBe(true);
  });

  it('never invokes getters', () => {
    let called = false;
    const value = {
      get secret(): string {
        called = true;
        return 'R8-GETTER-SECRET';
      },
    };
    const {out, truncated} = truncate(value, 10_000);
    expect(called).toBe(false);
    expect(out).toEqual({secret: '[REDACTED]'});
    expect(truncated).toBe(false);

    const other = {
      get note(): string {
        called = true;
        return 'R8-GETTER-NOTE';
      },
    };
    expect(truncate(other, 10_000)).toEqual({
      out: {note: '[UNSUPPORTED_OBJECT]'},
      truncated: true,
    });
    expect(called).toBe(false);
  });

  it('normalizes scalar Map keys to their JSON form and marks collisions', () => {
    for (const pair of [
      new Map<unknown, string>([
        [1, 'n'],
        ['1', 's'],
      ]),
      new Map<unknown, string>([
        [true, 'b'],
        ['true', 's'],
      ]),
      new Map<unknown, string>([
        [null, 'x'],
        ['null', 's'],
      ]),
    ]) {
      const {out, truncated} = truncate(pair, 10_000);
      expect(truncated).toBe(true);
      expect(Object.keys(pythonJsonLoads(dumps(out)).value ?? {})).toHaveLength(
        2,
      );
    }

    const {out, truncated} = truncate(
      new Map<unknown, string>([
        ['[KEY_COLLISION_1]1', 'reserved'],
        ['1', 'string'],
        [1, 'numeric'],
      ]),
      10_000,
    );
    expect(truncated).toBe(true);
    expect(field(out, '[KEY_COLLISION_1]1')).toBe('reserved');
    expect(field(out, '1')).toBe('string');
    expect(
      Object.values(out ?? {}).sort((a, b) =>
        String(a).localeCompare(String(b)),
      ),
    ).toEqual(['numeric', 'reserved', 'string']);
  });

  it('charges the budget per instance attribute and terminates self-references', () => {
    class Big {
      readonly kind = 'big';
    }
    const big = new Big();
    for (let index = 0; index < 200; index += 1) {
      Object.defineProperty(big, `attr${index}`, {
        value: index,
        enumerable: true,
      });
    }
    const {out, truncated} = truncateWithBudget({b: big}, 10_000, 50);
    expect(truncated).toBe(true);
    expect(Object.keys(field(out, 'b') ?? {}).length).toBeLessThanOrEqual(51);

    class Node {
      self: Node | null = null;
      access_token = 'R8-SELF-SECRET';
    }
    const node = new Node();
    node.self = node;
    const selfRef = truncate({n: node}, 10_000).out;
    expect(field(field(selfRef, 'n'), 'self')).toBe('[CIRCULAR_REFERENCE]');
    expect(dumps(selfRef)).not.toContain('R8-SELF-SECRET');
  });

  it('bounds JSON materialization in unlimited mode', () => {
    const big = `[${'1,'.repeat(MAX_JSON_INSPECT_CHARS / 2 + 10)}1]`;
    expect(truncate({b: big}, -1)).toEqual({
      out: {b: '[UNPARSEABLE_JSON_BLOB]'},
      truncated: true,
    });
  });

  it('does not republish over-limit multi-layer quoted JSON or a quoted layer with trailing garbage', () => {
    const secret = `ROUND7-TRIPLE-SECRET-${'x'.repeat(300)}`;
    const triple = pythonJsonDumps(
      pythonJsonDumps(pythonJsonDumps({access_token: secret})),
    );
    const tripleOut = truncate({blob: triple}, 64);
    expect(dumps(tripleOut.out)).not.toContain('ROUND7-TRIPLE-SECRET');
    expect(tripleOut.truncated).toBe(true);

    const trailing = `${pythonJsonDumps(pythonJsonDumps({access_token: 'ROUND7-TRAIL-SECRET'}))} trailing`;
    const {out} = truncate({blob: trailing}, 10_000);
    expect(dumps(out)).not.toContain('ROUND7-TRAIL-SECRET');
    expect(text(out, 'blob')).toContain('[REDACTED]');
    expect(text(out, 'blob').endsWith(' trailing')).toBe(true);

    for (const prose of ['"hello" she said', '"just a quote"']) {
      expect(truncate({s: prose}, 10_000)).toEqual({
        out: {s: prose},
        truncated: false,
      });
    }
  });

  it('covers bytes, BOM-prefixed JSON and toJSON converters', () => {
    const encoder = new TextEncoder();
    class Converter {
      toJSON(): Map<string, string> {
        return new Map([['access_token', 'SECRET-MAPPING']]);
      }
    }
    const {out} = truncate(
      {
        bytes: encoder.encode('{"access_token":"SECRET-BYTES"}'),
        buffer: Buffer.from('{"access_token":"SECRET-BUFFER"}'),
        arrayBuffer: encoder.encode('{"access_token":"SECRET-AB"}').buffer,
        bom: '\ufeff{"access_token":"SECRET-BOM"}',
        converter: new Converter(),
      },
      10_000,
    );
    const dumped = dumps(out);
    for (const marker of [
      'SECRET-BYTES',
      'SECRET-BUFFER',
      'SECRET-AB',
      'SECRET-BOM',
      'SECRET-MAPPING',
    ]) {
      expect(dumped).not.toContain(marker);
    }
  });

  it('reports binary data that is not UTF-8 as content loss', () => {
    expect(truncate({b: new Uint8Array([0xff, 0xfe])}, 10_000)).toEqual({
      out: {b: '[BINARY_DATA]'},
      truncated: true,
    });
  });

  it('redacts double- and triple-encoded string layers and string toJSON results', () => {
    const double = pythonJsonDumps(
      pythonJsonDumps({access_token: 'DOUBLE-ENCODED-SECRET'}),
    );
    expect(dumps(truncate({blob: double}, 10_000).out)).not.toContain(
      'DOUBLE-ENCODED-SECRET',
    );
    expect(
      dumps(truncate({blob: pythonJsonDumps(double)}, 10_000).out),
    ).not.toContain('DOUBLE-ENCODED-SECRET');

    class RootModel {
      toJSON(): string {
        return '{"access_token":"ROOT-SECRET"}';
      }
    }
    expect(dumps(truncate({model: new RootModel()}, 10_000).out)).not.toContain(
      'ROOT-SECRET',
    );
  });

  it('reports truncation when a blob is rewritten past the depth cap', () => {
    const {out, truncated} = truncate(
      {blob: '['.repeat(60) + ']'.repeat(60)},
      10_000,
    );
    expect(text(out, 'blob')).toContain('[MAX_DEPTH_EXCEEDED]');
    expect(truncated).toBe(true);
  });

  it('stops at the node budget with one remainder sentinel', () => {
    const wide = range(MAX_SANITIZE_NODES * 2);
    const {out, truncated} = truncate({wide}, 10_000);
    const list = field(out, 'wide');
    if (!Array.isArray(list)) {
      throw new TypeError('expected a list');
    }
    expect(truncated).toBe(true);
    expect(list.at(-1)).toBe('[SANITIZE_BUDGET_EXCEEDED]');
    expect(
      list.filter((item) => item === '[SANITIZE_BUDGET_EXCEEDED]'),
    ).toHaveLength(1);
    expect(list.length).toBeLessThanOrEqual(MAX_SANITIZE_NODES + 1);
  });

  it('charges the budget for directly redacted entries', () => {
    const wideTemp = Object.fromEntries(
      range(MAX_SANITIZE_NODES * 2).map((index) => [`temp:${index}`, index]),
    );
    const {out, truncated} = truncate(wideTemp, 10_000);
    expect(truncated).toBe(true);
    expect(Object.keys(out ?? {}).length).toBeLessThanOrEqual(
      MAX_SANITIZE_NODES + 1,
    );
    expect(field(out, '[SANITIZE_BUDGET_EXCEEDED]')).toBe(
      '[SANITIZE_BUDGET_EXCEEDED]',
    );
  });

  it('redacts dashed and structured signed-URL keys', () => {
    expect(
      truncate(
        {
          'x-amz-signature': 'STRUCTURED-AMZ-SECRET',
          google_access_id: 'STRUCTURED-GOOGLE-SECRET',
          safe: true,
        },
        -1,
      ).out,
    ).toEqual({
      'x-amz-signature': '[REDACTED]',
      google_access_id: '[REDACTED]',
      safe: true,
    });
  });
});

describe('normalizeJsonNative', () => {
  it('redacts sensitive keys and bounds lengths while preserving sentinels and bracketed prose', () => {
    const {value} = normalizeJsonNative({
      value: {prompt: [{role: {access_token: 'R15-NATIVE-SECRET'}}]},
      maxLen: 10_000,
    });
    expect(value).toEqual({prompt: [{role: {access_token: '[REDACTED]'}}]});

    expect(
      normalizeJsonNative({
        value: `R15-ROLE-${'x'.repeat(1_000_000)}`,
        maxLen: 10,
      }),
    ).toEqual({
      value: 'R15-ROLE-x...[TRUNCATED]',
      isTruncated: true,
    });
    for (const preserved of ['[FORMATTER_FAILED]', '[bracketed] prose']) {
      expect(normalizeJsonNative({value: preserved, maxLen: 10_000})).toEqual({
        value: preserved,
        isTruncated: false,
      });
    }
  });

  it('never overwrites an existing key with the budget sentinel', () => {
    expect(
      normalizeJsonNative({
        value: {
          '[SANITIZE_BUDGET_EXCEEDED]': 'reserved',
          '[KEY_COLLISION_1][SANITIZE_BUDGET_EXCEEDED]': 'marker',
          omitted: 'value',
        },
        maxLen: 10_000,
        budget: 3,
      }),
    ).toEqual({
      value: {
        '[SANITIZE_BUDGET_EXCEEDED]': 'reserved',
        '[KEY_COLLISION_1][SANITIZE_BUDGET_EXCEEDED]': 'marker',
        '[KEY_COLLISION_2][SANITIZE_BUDGET_EXCEEDED]':
          '[SANITIZE_BUDGET_EXCEEDED]',
      },
      isTruncated: true,
    });
  });

  it('fails closed on values that are not JSON-native', () => {
    expect(
      normalizeJsonNative({value: {m: new Map([['a', 1]])}, maxLen: 100}),
    ).toEqual({
      value: {m: '[UNSUPPORTED_OBJECT]'},
      isTruncated: true,
    });
  });
});

describe('sanitizeSensitiveText', () => {
  it.each([
    ['access_token=[REDACTED]SECRET', 'SECRET'],
    ['access_token=[REDACTED]]SECRET', 'SECRET'],
    ['access_token=[REDACTED]/SECRET', 'SECRET'],
    [
      'Authorization: Digest username="u", response="DIGEST-SECRET"',
      'DIGEST-SECRET',
    ],
    [
      'Authorization: AWS4-HMAC-SHA256 Credential=AWS-SECRET, SignedHeaders=host',
      'AWS-SECRET',
    ],
    ['Proxy-Authorization: Negotiate NEGOTIATE-SECRET', 'NEGOTIATE-SECRET'],
    ['Bearer\nBEARER-SECRET', 'BEARER-SECRET'],
    ['Basic\tdXNlcjpwYXNz', 'dXNlcjpwYXNz'],
    ['Basic dXNlcg==', 'dXNlcg=='],
    ['sig=SIG-SECRET', 'SIG-SECRET'],
    ['x-amz-signature=AMZ-SIGNATURE-SECRET', 'AMZ-SIGNATURE-SECRET'],
    ['x_amz_credential=AMZ-CREDENTIAL-SECRET', 'AMZ-CREDENTIAL-SECRET'],
    ['google-access-id=GOOGLE-ID-SECRET', 'GOOGLE-ID-SECRET'],
    [String.raw`access\u005ftoken=UNICODE-SECRET`, 'UNICODE-SECRET'],
    [String.raw`access\x5ftoken=HEX-SECRET`, 'HEX-SECRET'],
    ['access_token%3DPERCENT-SECRET', 'PERCENT-SECRET'],
    ['access%255Ftoken%253DDOUBLE-SECRET', 'DOUBLE-SECRET'],
  ])('redacts %j', (value, secret) => {
    const {text: sanitized, isTruncated} = sanitizeSensitiveText({
      text: value,
      maxLen: -1,
    });
    expect(isTruncated).toBe(true);
    expect(sanitized).not.toContain(secret);
  });

  it('keeps a complete sentinel value idempotent', () => {
    expect(
      sanitizeSensitiveText({text: 'access_token=[REDACTED]', maxLen: -1}),
    ).toEqual({
      text: 'access_token=[REDACTED]',
      isTruncated: false,
    });
  });

  it.each([
    String.raw`C:\Users\secret\project\file.json`,
    String.raw`Invalid \escape at position 4`,
    String.raw`can't decode \x5c in position 2`,
    'the bearer of bad news',
    'a basic principle',
    'a basic test',
    'design=balanced',
    'signal=strong',
    'progress%3D100%25 complete',
    'literal%2525value',
    '[INFO] bracket-led log line',
  ])('preserves safe text %j exactly', (value) => {
    expect(sanitizeSensitiveText({text: value, maxLen: -1})).toEqual({
      text: value,
      isTruncated: false,
    });
  });

  it('preserves a wide safe input', () => {
    const wide = String.raw`C:\safe\secret\file%25.txt; `
      .repeat(20_000)
      .trimEnd();
    expect(sanitizeSensitiveText({text: wide, maxLen: wide.length})).toEqual({
      text: wide,
      isTruncated: false,
    });
  });

  it('redacts complete JSON documents structurally', () => {
    const {text: sanitized, isTruncated} = sanitizeSensitiveText({
      text: '{"access_token": "JSON-SECRET"}',
      maxLen: -1,
    });
    expect(sanitized).toBe('{"access_token": "[REDACTED]"}');
    expect(isTruncated).toBe(true);
  });

  it('truncates past the length bound', () => {
    expect(sanitizeSensitiveText({text: 'abcdefghij', maxLen: 4})).toEqual({
      text: 'abcd...[TRUNCATED]',
      isTruncated: true,
    });
  });
});

describe('stripBomWs', () => {
  it('strips an alternating whitespace and BOM prefix in linear time', () => {
    const started = performance.now();
    expect(stripBomWs(`${' \ufeff'.repeat(200_000)}{}`)).toBe('{}');
    expect(performance.now() - started).toBeLessThan(2000);
  });
});

describe('settleFormatterOutcome', () => {
  it.each([null, undefined, 'text', {a: 1}, [1, 2]])(
    'logs a native result %j as it is',
    (formatted) => {
      expect(
        settleFormatterOutcome({
          formatted,
          failure: null,
          eventType: 'LLM_REQUEST',
          debug: false,
        }),
      ).toEqual({
        content: formatted,
        errorMessage: null,
      });
    },
  );

  it('normalizes a String object to the primitive', () => {
    // the boxed form is the case under test
    const boxed = new String('boxed');
    expect(
      settleFormatterOutcome({
        formatted: boxed,
        failure: null,
        eventType: 'X',
        debug: false,
      }).content,
    ).toBe('boxed');
  });

  it('names a raised built-in error by its fixed label', () => {
    expect(
      settleFormatterOutcome({
        formatted: null,
        failure: new TypeError('SECRET-MESSAGE'),
        eventType: 'X',
        debug: false,
      }),
    ).toEqual({
      content: FORMATTER_FAILED_SENTINEL,
      errorMessage: 'content_formatter raised TypeError',
    });
  });

  it('names a custom error class only by its nearest built-in ancestor', () => {
    class LeakyNameError extends RangeError {}
    expect(
      settleFormatterOutcome({
        formatted: null,
        failure: new LeakyNameError('x'),
        eventType: 'X',
        debug: true,
      }).errorMessage,
    ).toBe('content_formatter raised <subclass of RangeError>');
  });

  it('rejects class instances and other unsupported results', () => {
    class Secret {
      value = 'SECRET';
    }
    expect(
      settleFormatterOutcome({
        formatted: new Secret(),
        failure: null,
        eventType: 'X',
        debug: false,
      }),
    ).toEqual({
      content: FORMATTER_FAILED_SENTINEL,
      errorMessage:
        'content_formatter returned unsupported type <subclass of Object>',
    });
    expect(
      settleFormatterOutcome({
        formatted: 42,
        failure: null,
        eventType: 'X',
        debug: false,
      }).errorMessage,
    ).toBe('content_formatter returned unsupported type number');
    expect(
      settleFormatterOutcome({
        formatted: new Map(),
        failure: null,
        eventType: 'X',
        debug: false,
      }).errorMessage,
    ).toBe('content_formatter returned unsupported type Map');
  });

  it('releases a rejected promise without an unhandled rejection', async () => {
    const rejected = Promise.reject(new Error('SECRET'));
    const outcome = settleFormatterOutcome({
      formatted: rejected,
      failure: null,
      eventType: 'X',
      debug: false,
    });
    expect(outcome).toEqual({
      content: FORMATTER_FAILED_SENTINEL,
      errorMessage: 'content_formatter returned unsupported type Promise',
    });
    await new Promise((resolve) => {
      setTimeout(resolve, 0);
    });
  });

  it('closes a started async generator and swallows its rejection', async () => {
    let closed = false;
    async function* formatter(): AsyncGenerator<number> {
      try {
        yield 1;
        yield 2;
      } finally {
        closed = true;
        // eslint-disable-next-line no-unsafe-finally
        throw new Error('SECRET');
      }
    }
    const generator = formatter();
    await generator.next();
    expect(
      settleFormatterOutcome({
        formatted: generator,
        failure: null,
        eventType: 'X',
        debug: false,
      }).content,
    ).toBe(FORMATTER_FAILED_SENTINEL);
    await new Promise((resolve) => {
      setTimeout(resolve, 0);
    });
    expect(closed).toBe(true);
  });

  it('cuts the debug traceback by code point', () => {
    const warn = vi.spyOn(logger, 'warn').mockImplementation(() => {});
    try {
      const longLine = new Error('x');
      Object.defineProperty(longLine, 'stack', {
        value: `${'a'.repeat(1023)}😀${'b'.repeat(10)}`,
      });
      const emojiLines = new Error('y');
      Object.defineProperty(emojiLines, 'stack', {
        value: Array.from({length: 6}, () => '😀'.repeat(500)).join('\n'),
      });
      for (const failure of [longLine, emojiLines]) {
        settleFormatterOutcome({
          formatted: null,
          failure,
          eventType: 'X',
          debug: true,
        });
      }
      const [first, second] = warn.mock.calls.map((call) => String(call[0]));
      expect(first).toContain(`${'a'.repeat(1023)}😀...`);
      expect(first).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/);
      expect(second).not.toContain('[traceback truncated]');
    } finally {
      warn.mockRestore();
    }
  });

  it('falls back to <unknown class> for an object without a prototype', () => {
    expect(
      settleFormatterOutcome({
        formatted: null,
        failure: Object.create(null),
        eventType: 'X',
        debug: false,
      }).errorMessage,
    ).toBe('content_formatter raised <unknown class>');
  });
});

describe('snakeCaseKeysDeep', () => {
  it('converts SDK camelCase keys deeply and leaves leaves untouched', () => {
    const date = new Date(0);
    expect(
      snakeCaseKeysDeep({
        promptTokenCount: 1,
        cachedContentTokenCount: 2,
        promptTokensDetails: [{modality: 'TEXT', tokenCount: 3}],
        already_snake: date,
      }),
    ).toEqual({
      prompt_token_count: 1,
      cached_content_token_count: 2,
      prompt_tokens_details: [{modality: 'TEXT', token_count: 3}],
      already_snake: date,
    });
  });

  it('terminates on cycles', () => {
    const node: Record<string, unknown> = {childNode: null};
    node.childNode = node;
    expect(snakeCaseKeysDeep(node)).toEqual({
      child_node: '[CIRCULAR_REFERENCE]',
    });
  });
});

describe('safeGet and enumLabel', () => {
  it('reads inherited data properties but never runs a getter', () => {
    let called = false;
    class Lazy {
      get lazy(): string {
        called = true;
        return 'x';
      }
    }
    Object.defineProperty(Lazy.prototype, 'tag', {value: 'inherited'});
    const value = new Lazy();
    expect(safeGet(value, 'tag')).toBe('inherited');
    expect(safeGet(value, 'lazy')).toBeUndefined();
    expect(called).toBe(false);
  });

  it.each([
    [null, 'unknown'],
    ['', 'unknown'],
    ['STOP', 'STOP'],
    [3, '3'],
    [{}, 'unknown'],
  ])('labels %j as %j', (value, label) => {
    expect(enumLabel(value)).toBe(label);
  });
});

describe('credential redaction regressions', () => {
  function redact(value: string): string {
    return sanitizeSensitiveText({text: value, maxLen: -1}).text;
  }

  it.each([
    [`-H'api_key: QUOTED-FLAG-SECRET'`, 'QUOTED-FLAG-SECRET'],
    [`-H"x_api_key=DQUOTED-FLAG-SECRET"`, 'DQUOTED-FLAG-SECRET'],
    [`b'api_key=BYTES-LITERAL-SECRET'`, 'BYTES-LITERAL-SECRET'],
    ['Error: access_token="my unclosed secret token', 'unclosed secret token'],
    ["Error: password='my unclosed secret", 'unclosed secret'],
    [String.raw`api_key\u00a0=\u00a0NBSP-SECRET`, 'NBSP-SECRET'],
    [String.raw`Authorization:\u00a0Bearer\u00a0NBSP-BEARER`, 'NBSP-BEARER'],
  ])('redacts %j', (value, secret) => {
    expect(redact(value)).not.toContain(secret);
  });

  it.each(['0085', '001c', '001d', '001e', '001f'])(
    'treats U+%s as whitespace around a credential key',
    (hex) => {
      const space = String.fromCharCode(Number.parseInt(hex, 16));
      for (const value of [
        `api_key\\u${hex}=\\u${hex}PY-SPACE-SECRET`,
        `api_key\\x${hex.slice(2)}=\\x${hex.slice(2)}PY-SPACE-SECRET`,
        `api_key${space}=${space}PY-SPACE-SECRET`,
        `Bearer${space}PY-SPACE-SECRET`,
      ]) {
        expect(redact(value)).not.toContain('PY-SPACE-SECRET');
      }
    },
  );

  it('keeps a JSON document valid around an unquoted query value', () => {
    const sanitized = redact(
      '{"url":"https://example.com?access_token=QUERY-SECRET","ok":true}',
    );
    expect(sanitized).not.toContain('QUERY-SECRET');
    expect(pythonJsonLoads(sanitized).value).toEqual({
      url: 'https://example.com?access_token=[REDACTED]',
      ok: true,
    });
  });

  it('keeps a JSON document valid around a bearer token', () => {
    const sanitized = redact('{"auth":"Bearer BEARER-JSON-SECRET"}');
    expect(sanitized).not.toContain('BEARER-JSON-SECRET');
    expect(pythonJsonLoads(sanitized).value).toEqual({
      auth: 'Bearer [REDACTED]',
    });
  });

  it('does not read a colon-terminated JSON label as a key', () => {
    const sanitized = redact('{"label": "Token: ", "password": "hunter2"}');
    expect(sanitized).not.toContain('hunter2');
    expect(pythonJsonLoads(sanitized).value).toEqual({
      label: 'Token: ',
      password: '[REDACTED]',
    });
  });

  it.each([
    String.raw`"prefix \u007b\"access_token\":\"PROSE-ESCAPED-SECRET\"\u007d`,
    '"prefix {"access_token":"PROSE-RAW-SECRET"}',
    '"prefix [{"access_token":"PROSE-ARRAY-SECRET"}',
  ])(
    'fails closed on an unterminated quoted value after prose: %s',
    (value) => {
      const {out, truncated} = truncate({v: value}, -1);
      expect(dumps(out)).not.toMatch(/PROSE-[A-Z]+-SECRET/);
      expect(truncated).toBe(true);
    },
  );

  it('walks sibling quoted fragments without spending depth', () => {
    const columns = range(60)
      .map((index) => `"col${index}"`)
      .join(' ');
    expect(truncate({v: columns}, -1)).toEqual({
      out: {v: columns},
      truncated: false,
    });

    const encoded = String.raw`"\u007b\"access_token\": \"SIBLING-SECRET\"\u007d"`;
    const {out} = truncate({v: `${columns} ${encoded}`}, -1);
    expect(dumps(out)).not.toContain('SIBLING-SECRET');
    expect(text(out, 'v')).toContain('"col59"');
    expect(text(out, 'v')).not.toBe('[UNPARSEABLE_JSON_BLOB]');
  });
});

describe('sanitizer bounds and fallbacks', () => {
  it('reads no more own properties than the budget allows', () => {
    const target: Record<string, number> = {};
    for (let index = 0; index < 10_000; index += 1) {
      target[`k${index}`] = index;
    }
    let reads = 0;
    const counted = new Proxy(target, {
      getOwnPropertyDescriptor(object, key) {
        reads += 1;
        return Reflect.getOwnPropertyDescriptor(object, key);
      },
    });
    const {out, truncated} = truncateWithBudget({p: counted}, -1, 20);
    expect(truncated).toBe(true);
    expect(field(field(out, 'p'), '[SANITIZE_BUDGET_EXCEEDED]')).toBe(
      '[SANITIZE_BUDGET_EXCEEDED]',
    );
    expect(reads).toBeLessThanOrEqual(25);
  });

  it('charges a class instance attribute once', () => {
    class Three {
      x = 1;
      y = 2;
      z = 3;
    }
    expect(truncateWithBudget({b: new Three()}, -1, 6)).toEqual({
      out: {b: {x: 1, y: 2, z: 3}},
      truncated: false,
    });
  });

  it('keeps the collected attributes of an instance over budget', () => {
    class Big {
      readonly kind = 'big';
    }
    const big = new Big();
    for (let index = 0; index < 200; index += 1) {
      Object.defineProperty(big, `attr${index}`, {
        value: index,
        enumerable: true,
      });
    }
    const {out, truncated} = truncateWithBudget({b: big}, -1, 50);
    expect(truncated).toBe(true);
    const sanitized = field(out, 'b');
    expect(typeof sanitized).toBe('object');
    expect(field(sanitized, 'kind')).toBe('big');
    expect(field(sanitized, '[SANITIZE_BUDGET_EXCEEDED]')).toBe(
      '[SANITIZE_BUDGET_EXCEEDED]',
    );
  });

  it.each([
    [
      'throws',
      () => {
        throw new Error('boom');
      },
    ],
    ['returns itself', undefined],
    ['returns undefined', () => undefined],
  ])('fails closed when toJSON %s', (_label, toJSON) => {
    class Model {
      note = 'PUBLIC-FIELD-LEAK';
      toJSON(): unknown {
        return toJSON === undefined ? this : toJSON();
      }
    }
    expect(truncate({m: new Model()}, -1)).toEqual({
      out: {m: '[UNSUPPORTED_OBJECT]'},
      truncated: true,
    });
  });

  it('bounds lengths in code points', () => {
    expect(truncate({s: '😀a'}, 2)).toEqual({
      out: {s: '😀a'},
      truncated: false,
    });
    expect(truncate({s: '😀ab'}, 2)).toEqual({
      out: {s: '😀a...[TRUNCATED]'},
      truncated: true,
    });
    expect(normalizeJsonNative({value: {s: '😀a'}, maxLen: 2})).toEqual({
      value: {s: '😀a'},
      isTruncated: false,
    });
    expect(sanitizeSensitiveText({text: '😀a', maxLen: 2})).toEqual({
      text: '😀a',
      isTruncated: false,
    });
  });

  it('keeps large integers and float lexemes in a redacted blob', () => {
    const blob =
      '{"id": 9007199254740993, "big": 12345678901234567890, "ratio": 2.0, "zero": -0.0, "api_key": "x"}';
    const {out, truncated} = truncate({v: blob}, -1);
    expect(truncated).toBe(false);
    expect(text(out, 'v')).toBe(
      '{"id": 9007199254740993, "big": 12345678901234567890, "ratio": 2.0, "zero": -0.0, "api_key": "[REDACTED]"}',
    );
  });

  it('reserializes a duplicate-key blob with the last lossless value', () => {
    const {out} = truncate(
      {v: '{"id": 9007199254740993, "id": 2.0, "n": 1e16}'},
      -1,
    );
    expect(text(out, 'v')).toBe('{"id": 2.0, "n": 1e+16}');
  });

  it('leaves an unchanged blob with lossless numbers byte for byte', () => {
    const blob = '{"id":9007199254740993,"ratio":2.0}';
    const parsed: PythonJsonValue = pythonJsonLoads(blob).value;
    expect(pythonJsonDumps(parsed)).toBe(
      '{"id": 9007199254740993, "ratio": 2.0}',
    );
    expect(truncate({v: blob}, -1)).toEqual({out: {v: blob}, truncated: false});
  });

  it('redacts __adk_internal_* keys and camelCase AuthCredential secret fields', () => {
    const {out, truncated} = truncate(
      {
        __adk_internal_cred_oauth: {
          authType: 'oauth2',
          oauth2: {accessToken: 'secret-at'},
        },
        'user:__adk_internal_tool_cred_x': 'secret-tool-cred',
        'app:__adk_internal_flag': 'secret-app-flag',
        'temp:__adk_internal_auth_k': 'secret-temp-auth',
        camelCredential: {
          accessToken: 'camel-access-token',
          refreshToken: 'camel-refresh-token',
          idToken: 'camel-id-token',
          apiKey: 'camel-api-key',
          clientSecret: 'camel-client-secret',
          privateKey: 'camel-private-key',
          safeField: 'kept',
        },
      },
      1000,
    );
    expect(truncated).toBe(false);
    expect(out).toEqual({
      __adk_internal_cred_oauth: '[REDACTED]',
      'user:__adk_internal_tool_cred_x': '[REDACTED]',
      'app:__adk_internal_flag': '[REDACTED]',
      'temp:__adk_internal_auth_k': '[REDACTED]',
      camelCredential: {
        accessToken: '[REDACTED]',
        refreshToken: '[REDACTED]',
        idToken: '[REDACTED]',
        apiKey: '[REDACTED]',
        clientSecret: '[REDACTED]',
        privateKey: '[REDACTED]',
        safeField: 'kept',
      },
    });
  });

  it('redacts OAuth2 PKCE/callback fields and app:/user:-scoped sensitive keys', () => {
    const {out, truncated} = truncate(
      {
        auth_code: 'secret-auth-code',
        authCode: 'secret-camel-auth-code',
        auth_response_uri: 'https://example.com/cb?code=secret-callback-code',
        authResponseUri: 'https://example.com/cb#access_token=secret-hash-tok',
        code_verifier: 'secret-pkce-verifier',
        codeVerifier: 'secret-camel-pkce-verifier',
        private_key_id: 'secret-private-key-id',
        privateKeyId: 'secret-camel-private-key-id',
        'user:accessToken': 'secret-user-at',
        'user:api_key': 'secret-user-apikey',
        'app:clientSecret': 'secret-app-cs',
        'app:authResponseUri': 'https://example.com/cb?code=app-cb-secret',
        'user:safePreference': 'dark',
        'app:safeFlag': true,
        httpAuth: {
          additionalHeaders: {'X-Api-Key': 'secret-camel-header'},
          additional_headers: {'X-Api-Key': 'secret-snake-header'},
        },
        '__adk_internal_cred_google/bq': 'slash-secret',
        '__adk_internal_cred_google:bq': 'colon-secret',
      },
      1000,
    );
    expect(truncated).toBe(false);
    expect(out).toEqual({
      auth_code: '[REDACTED]',
      authCode: '[REDACTED]',
      auth_response_uri: '[REDACTED]',
      authResponseUri: '[REDACTED]',
      code_verifier: '[REDACTED]',
      codeVerifier: '[REDACTED]',
      private_key_id: '[REDACTED]',
      privateKeyId: '[REDACTED]',
      'user:accessToken': '[REDACTED]',
      'user:api_key': '[REDACTED]',
      'app:clientSecret': '[REDACTED]',
      'app:authResponseUri': '[REDACTED]',
      'user:safePreference': 'dark',
      'app:safeFlag': true,
      httpAuth: {
        additionalHeaders: '[REDACTED]',
        additional_headers: '[REDACTED]',
      },
      '__adk_internal_cred_google/bq': '[REDACTED]',
      '__adk_internal_cred_google:bq': '[REDACTED]',
    });
  });

  it.each([
    ['accessToken=CAMEL-AT-SECRET', 'CAMEL-AT-SECRET'],
    ['clientSecret: CAMEL-CS-SECRET', 'CAMEL-CS-SECRET'],
    ['codeVerifier=CAMEL-PKCE-SECRET', 'CAMEL-PKCE-SECRET'],
    ['authCode=CAMEL-AUTH-CODE', 'CAMEL-AUTH-CODE'],
    [
      'authResponseUri=https://example.com/cb?code=CAMEL-URI-SECRET',
      'CAMEL-URI-SECRET',
    ],
    [
      'authResponseUri=https://example.com/cb?state=abc&code=SECRET_OAUTH_CODE',
      'SECRET_OAUTH_CODE',
    ],
    [
      'auth_response_uri=https://example.com/cb?state=abc&code=SECRET_OAUTH_CODE&scope=read',
      'SECRET_OAUTH_CODE',
    ],
    [
      'app:authResponseUri=https://example.com/cb?state=abc&code=APP_OAUTH_CODE',
      'APP_OAUTH_CODE',
    ],
    [
      'user:auth_response_uri: https://example.com/cb?state=abc&code=USER_OAUTH_CODE',
      'USER_OAUTH_CODE',
    ],
    [
      '{"url":"https://example.com?authResponseUri=https://cb.example.com/cb?state=abc&code=EMBEDDED_CODE","ok":true}',
      'EMBEDDED_CODE',
    ],
    ['privateKeyId=CAMEL-PKID-SECRET', 'CAMEL-PKID-SECRET'],
    [
      'additionalHeaders={"X-Custom-Auth":"HDR-CAMEL-SECRET"}',
      'HDR-CAMEL-SECRET',
    ],
    [
      'additionalHeaders=[{"X-Custom-Auth":"HDR-ARRAY-SECRET"}]',
      'HDR-ARRAY-SECRET',
    ],
    [
      'additional_headers={"X-Custom-Auth":"HDR-SNAKE-OBJ-SECRET"}',
      'HDR-SNAKE-OBJ-SECRET',
    ],
    ['additional_headers=HDR-SNAKE-SECRET', 'HDR-SNAKE-SECRET'],
    [
      'Error persisting {"__adk_internal_cred_custom":{"customField":"MY-SECRET"}}',
      'MY-SECRET',
    ],
    ['obj.accessToken=OBJ-DOT-SECRET', 'OBJ-DOT-SECRET'],
    ['user:accessToken=SCOPED-USER-SECRET', 'SCOPED-USER-SECRET'],
    ['app:clientSecret=SCOPED-APP-SECRET', 'SCOPED-APP-SECRET'],
    ['__adk_internal_bigquery_token_cache=BQ-CACHE-SECRET', 'BQ-CACHE-SECRET'],
    [
      'user:__adk_internal_cred_oauth=USER-INTERNAL-SECRET',
      'USER-INTERNAL-SECRET',
    ],
    ['app:__adk_internal_flag=APP-INTERNAL-SECRET', 'APP-INTERNAL-SECRET'],
    ['temp:__adk_internal_auth_k=TEMP-INTERNAL-SECRET', 'TEMP-INTERNAL-SECRET'],
    [
      '{"__adk_internal_cred_google/bq": "SLASH-JSON-SECRET"}',
      'SLASH-JSON-SECRET',
    ],
    ["{'__adk_internal_cred_google:bq': 'COLON-PY-SECRET'}", 'COLON-PY-SECRET'],
    [
      '__adk_internal_cred_google/bq=SLASH-UNQUOTED-SECRET',
      'SLASH-UNQUOTED-SECRET',
    ],
    [
      '__adk_internal_cred_google:bq: COLON-UNQUOTED-SECRET',
      'COLON-UNQUOTED-SECRET',
    ],
    ['__adk_internal_cred_google:bq=COLON-EQ-SECRET', 'COLON-EQ-SECRET'],
    [
      'temp:__adk_internal_auth_google/bq=TEMP-SLASH-SECRET',
      'TEMP-SLASH-SECRET',
    ],
    ['{"temp:cred/with space": "TEMP-QUOTED-SECRET"}', 'TEMP-QUOTED-SECRET'],
  ])(
    'redacts camelCase, scoped, and internal keys in diagnostic text: %j',
    (value, secret) => {
      const {text: sanitized, isTruncated} = sanitizeSensitiveText({
        text: value,
        maxLen: -1,
      });
      expect(isTruncated).toBe(true);
      expect(sanitized).not.toContain(secret);
      expect(sanitized).toContain('[REDACTED]');
    },
  );

  it('redacts unquoted colon-delimited values without leaking them in the key prefix', () => {
    const internalColon = sanitizeSensitiveText({
      text: '__adk_internal_cred_aws:AKIAEXAMPLE:SECRETKEY123:us-east-1',
      maxLen: -1,
    });
    expect(internalColon.isTruncated).toBe(true);
    expect(internalColon.text).toBe('__adk_internal_cred_aws:[REDACTED]');

    const tempColon = sanitizeSensitiveText({
      text: 'temp:session:MY_SECRET_TOKEN:v2',
      maxLen: -1,
    });
    expect(tempColon.isTruncated).toBe(true);
    expect(tempColon.text).toBe('temp:session:[REDACTED]');

    const tempInternalColon = sanitizeSensitiveText({
      text: 'temp:__adk_internal_auth_k:SECRET_VAL:v2',
      maxLen: -1,
    });
    expect(tempInternalColon.isTruncated).toBe(true);
    expect(tempInternalColon.text).toBe(
      'temp:__adk_internal_auth_k:[REDACTED]',
    );

    const base64DoublePadding = sanitizeSensitiveText({
      text: '__adk_internal_cred:user:secret==',
      maxLen: -1,
    });
    expect(base64DoublePadding.isTruncated).toBe(true);
    expect(base64DoublePadding.text).toBe('__adk_internal_cred:[REDACTED]');

    const base64SinglePadding = sanitizeSensitiveText({
      text: '{"msg":"__adk_internal_cred:user:secret="}',
      maxLen: -1,
    });
    expect(base64SinglePadding.isTruncated).toBe(true);
    expect(base64SinglePadding.text).toBe(
      '{"msg":"__adk_internal_cred:[REDACTED]"}',
    );

    const colonKeySpacedEquals = sanitizeSensitiveText({
      text: '__adk_internal_cred_google:bq = "COLON-EQ-QUOTED"',
      maxLen: -1,
    });
    expect(colonKeySpacedEquals.isTruncated).toBe(true);
    expect(colonKeySpacedEquals.text).toBe(
      '__adk_internal_cred_google:bq = "[REDACTED]"',
    );

    const colonValueWithEquals = sanitizeSensitiveText({
      text: '__adk_internal_cred:user:secret=1',
      maxLen: -1,
    });
    expect(colonValueWithEquals.isTruncated).toBe(true);
    expect(colonValueWithEquals.text).toBe(
      '__adk_internal_cred:user:secret=[REDACTED]',
    );

    const colonValueFollowedByColonSpace = sanitizeSensitiveText({
      text: '__adk_internal_cred:user:note: hello',
      maxLen: -1,
    });
    expect(colonValueFollowedByColonSpace.isTruncated).toBe(true);
    expect(colonValueFollowedByColonSpace.text).toBe(
      '__adk_internal_cred:user:note: [REDACTED]',
    );
  });

  it('redacts balanced and unbalanced object or array diagnostic values while preserving adjacent text', () => {
    const singleLine = sanitizeSensitiveText({
      text: 'Error persisting {"__adk_internal_cred_custom":{"customField":"MY-SECRET"}, "publicKey": "kept"}',
      maxLen: -1,
    });
    expect(singleLine).toEqual({
      text: 'Error persisting {"__adk_internal_cred_custom":[REDACTED], "publicKey": "kept"}',
      isTruncated: true,
    });

    const multiLineBalanced = sanitizeSensitiveText({
      text: 'additionalHeaders={\n  "X-Custom-Auth": "HDR-MULTI-SECRET"\n}\nnext=ok',
      maxLen: -1,
    });
    expect(multiLineBalanced).toEqual({
      text: 'additionalHeaders=[REDACTED]\nnext=ok',
      isTruncated: true,
    });

    const singleLineUnbalanced = sanitizeSensitiveText({
      text: 'additionalHeaders={"X-Custom-Auth":"HDR-UNBALANCED-SECRET"\nnext=ok',
      maxLen: -1,
    });
    expect(singleLineUnbalanced).toEqual({
      text: 'additionalHeaders=[REDACTED]\nnext=ok',
      isTruncated: true,
    });

    const multiLineUnbalanced = sanitizeSensitiveText({
      text: 'additionalHeaders={\n  "X-Custom-Auth": "HDR-TRUNCATED-SECRET"',
      maxLen: -1,
    });
    expect(multiLineUnbalanced).toEqual({
      text: 'additionalHeaders=[REDACTED]',
      isTruncated: true,
    });
  });

  it.each([
    '/__adk_internal_a'.repeat(20_000),
    '.__adk_internal_a'.repeat(20_000),
    '/temp:a'.repeat(20_000),
    '.temp:a'.repeat(20_000),
    '__adk_internal_a/b'.repeat(10_000),
  ])('scans repeated unquoted key prefixes in linear time: %s', (input) => {
    const started = performance.now();
    const result = sanitizeSensitiveText({text: input, maxLen: -1});
    expect(performance.now() - started).toBeLessThan(1000);
    expect(result).toEqual({text: input, isTruncated: false});
  });

  it('scans long colon-delimited internal values in linear time', () => {
    const input = `__adk_internal_a${':b'.repeat(10_000)}`;
    const started = performance.now();
    const result = sanitizeSensitiveText({text: input, maxLen: -1});
    expect(performance.now() - started).toBeLessThan(1000);
    expect(result).toEqual({
      text: '__adk_internal_a:[REDACTED]',
      isTruncated: true,
    });
  });

  it.each([
    ['api_key={a\n', '={a'],
    ['token=[a\n', '=[a'],
    ['authResponseUri={a\n', '={a'],
  ])(
    'scans repeated unbalanced container lines in linear time: %j',
    (line, secretFragment) => {
      const input = line.repeat(20_000);
      const started = performance.now();
      const result = sanitizeSensitiveText({text: input, maxLen: -1});
      expect(performance.now() - started).toBeLessThan(1000);
      expect(result.isTruncated).toBe(true);
      expect(result.text).toContain('[REDACTED]');
      expect(result.text).not.toContain(secretFragment);
    },
  );

  it('redacts balanced multi-line containers without trailing punctuation and preserves multiple short unbalanced lines', () => {
    const multiLineLeadingComma = sanitizeSensitiveText({
      text: 'additionalHeaders={"X-Header-1": "HDR-LINE1"\n, "X-Header-2": "HDR-LINE2"}\nnext=ok',
      maxLen: -1,
    });
    expect(multiLineLeadingComma).toEqual({
      text: 'additionalHeaders=[REDACTED]\nnext=ok',
      isTruncated: true,
    });

    const multipleShortUnbalanced = sanitizeSensitiveText({
      text: 'api_key={a\nsafe1=ok\ntoken=[b\nsafe2=ok',
      maxLen: -1,
    });
    expect(multipleShortUnbalanced).toEqual({
      text: 'api_key=[REDACTED]\nsafe1=ok\ntoken=[REDACTED]\nsafe2=ok',
      isTruncated: true,
    });
  });

  it('redacts unquoted internal and temp: keys containing two or more colons in linear time', () => {
    expect(
      sanitizeSensitiveText({
        text: '__adk_internal_cred_urn:oauth:google="MULTI-COLON-QUOTED-SECRET"',
        maxLen: -1,
      }),
    ).toEqual({
      text: '__adk_internal_cred_urn:oauth:google="[REDACTED]"',
      isTruncated: true,
    });

    expect(
      sanitizeSensitiveText({
        text: '__adk_internal_cred_urn:oauth:google={"custom":"MULTI-COLON-OBJ-SECRET"}',
        maxLen: -1,
      }),
    ).toEqual({
      text: '__adk_internal_cred_urn:oauth:google=[REDACTED]',
      isTruncated: true,
    });

    expect(
      sanitizeSensitiveText({
        text: '__adk_internal_cred_https://api.example.com:8443/v1="PORT-URL-SECRET"',
        maxLen: -1,
      }),
    ).toEqual({
      text: '__adk_internal_cred_https://api.example.com:8443/v1="[REDACTED]"',
      isTruncated: true,
    });

    expect(
      sanitizeSensitiveText({
        text: '__adk_internal_cred_urn:oauth:google: MULTI-COLON-COLON-SECRET',
        maxLen: -1,
      }),
    ).toEqual({
      text: '__adk_internal_cred_urn:oauth:google: [REDACTED]',
      isTruncated: true,
    });

    expect(
      sanitizeSensitiveText({
        text: 'temp:mcp:server:tool="TEMP-MULTI-COLON-SECRET"',
        maxLen: -1,
      }),
    ).toEqual({
      text: 'temp:mcp:server:tool="[REDACTED]"',
      isTruncated: true,
    });

    expect(
      sanitizeSensitiveText({
        text: 'user:__adk_internal_cred_urn:oauth:google={"token":"USER-MULTI-COLON-SECRET"}',
        maxLen: -1,
      }),
    ).toEqual({
      text: 'user:__adk_internal_cred_urn:oauth:google=[REDACTED]',
      isTruncated: true,
    });

    const longMultiColonKey = `__adk_internal_a${':b'.repeat(5_000)}`;
    const started = performance.now();
    const longResult = sanitizeSensitiveText({
      text: `${longMultiColonKey}="LONG-MULTI-COLON-SECRET"`,
      maxLen: -1,
    });
    expect(performance.now() - started).toBeLessThan(1000);
    expect(longResult).toEqual({
      text: `${longMultiColonKey}="[REDACTED]"`,
      isTruncated: true,
    });
  });

  it('fails closed when a quoted string inside an unquoted container contains a raw newline', () => {
    const doubleQuoted = sanitizeSensitiveText({
      text: 'additional_headers={"X-Custom": "line1\nSECRET_LINE2", "X-Two": "SECRET2"}',
      maxLen: -1,
    });
    expect(doubleQuoted).toEqual({
      text: 'additional_headers=[REDACTED]',
      isTruncated: true,
    });
    expect(doubleQuoted.text).not.toContain('SECRET_LINE2');
    expect(doubleQuoted.text).not.toContain('SECRET2');

    const crlfQuoted = sanitizeSensitiveText({
      text: 'additionalHeaders={"X-Custom": "line1\r\nSECRET_CRLF", "X-Two": "SECRET2"}',
      maxLen: -1,
    });
    expect(crlfQuoted).toEqual({
      text: 'additionalHeaders=[REDACTED]',
      isTruncated: true,
    });
    expect(crlfQuoted.text).not.toContain('SECRET_CRLF');

    const singleQuotedArray = sanitizeSensitiveText({
      text: "api_key=['line1\nSECRET_SQ', 'SECRET2']",
      maxLen: -1,
    });
    expect(singleQuotedArray).toEqual({
      text: 'api_key=[REDACTED]',
      isTruncated: true,
    });
    expect(singleQuotedArray.text).not.toContain('SECRET_SQ');
  });

  it('redacts secrets appended directly after a [REDACTED] prefix while keeping valid delimiters idempotent', () => {
    expect(
      sanitizeSensitiveText({
        text: 'additional_headers=[REDACTED]{"X-Custom":"SECRET_OBJ"}',
        maxLen: -1,
      }),
    ).toEqual({
      text: 'additional_headers=[REDACTED]',
      isTruncated: true,
    });

    expect(
      sanitizeSensitiveText({
        text: 'additional_headers=[REDACTED][{"X-Custom":"SECRET_ARR"}]',
        maxLen: -1,
      }),
    ).toEqual({
      text: 'additional_headers=[REDACTED]',
      isTruncated: true,
    });

    expect(
      sanitizeSensitiveText({
        text: 'api_key=[REDACTED]"SECRET_DQUOTED"',
        maxLen: -1,
      }),
    ).toEqual({
      text: 'api_key=[REDACTED]',
      isTruncated: true,
    });

    expect(
      sanitizeSensitiveText({
        text: "api_key=[REDACTED]'SECRET_SQUOTED'",
        maxLen: -1,
      }),
    ).toEqual({
      text: 'api_key=[REDACTED]',
      isTruncated: true,
    });

    for (const safe of [
      '{"msg":"api_key=[REDACTED]"}',
      'he said "api_key=[REDACTED]" today',
      'api_key=[REDACTED]&next=ok',
    ]) {
      expect(sanitizeSensitiveText({text: safe, maxLen: -1})).toEqual({
        text: safe,
        isTruncated: false,
      });
    }
  });

  it('redacts query params on unquoted https?:// values for temp: and __adk_internal_ keys while stopping at delimited keys', () => {
    const cases: ReadonlyArray<readonly [string, string]> = [
      ['temp:k=https://h/cb?x=1&code=SECRET', 'temp:k=[REDACTED]'],
      ['temp:k=http://h/cb?x=1&code=SECRET', 'temp:k=[REDACTED]'],
      [
        '__adk_internal_k=https://h/cb?x=1&code=SECRET',
        '__adk_internal_k=[REDACTED]',
      ],
      [
        'user:__adk_internal_k=https://h/cb?x=1&code=SECRET&state=xyz',
        'user:__adk_internal_k=[REDACTED]',
      ],
      [
        '{"url":"temp:k=https://h/cb?x=1&code=SECRET","ok":true}',
        '{"url":"temp:k=[REDACTED]","ok":true}',
      ],
      ['temp:k=https://', 'temp:k=[REDACTED]'],
      ['temp:k=v&safe=1', 'temp:k=[REDACTED]&safe=1'],
      ['__adk_internal_k=v&safe=1', '__adk_internal_k=[REDACTED]&safe=1'],
      ['api_key=https://h/cb?x=1&safe=1', 'api_key=[REDACTED]&safe=1'],
      [
        'temp:k=https://h/cb?x=1&password: hunter2',
        'temp:k=[REDACTED]&password: [REDACTED]',
      ],
      [
        'temp:k=https://h/cb?x=1&secret= s3cr3t',
        'temp:k=[REDACTED]&secret= [REDACTED]',
      ],
      [
        'temp:k=https://h/cb?x=1&password = hunter2',
        'temp:k=[REDACTED]&password = [REDACTED]',
      ],
      [
        'temp:k=https://h/cb?x=1&password="hunter2"',
        'temp:k=[REDACTED]&password="[REDACTED]"',
      ],
      [
        'temp:k=https://h/cb?x=1&additional_headers={"a":"hunter2"}',
        'temp:k=[REDACTED]&additional_headers=[REDACTED]',
      ],
      [
        'temp:k=https://h/cb?x=1&temp:other= s3cr3t',
        'temp:k=[REDACTED]&temp:other= [REDACTED]',
      ],
      [
        '__adk_internal_k=https://h/cb?x=1&__adk_internal_other: s3cr3t',
        '__adk_internal_k=[REDACTED]&__adk_internal_other: [REDACTED]',
      ],
      [
        'temp:k=https://h/cb?x=1&a=password: SECRET',
        'temp:k=[REDACTED]=password: [REDACTED]',
      ],
      [
        'temp:k=https://h/cb?x=1&next=/api_key= SECRET',
        'temp:k=[REDACTED]/api_key= [REDACTED]',
      ],
      [
        '__adk_internal_k=https://h/cb?x=1&msg=token: SECRET',
        '__adk_internal_k=[REDACTED]=token: [REDACTED]',
      ],
      [
        'temp:k=https://h/cb%20?x=1&a=password: SECRET',
        'temp:k=[REDACTED]=password: [REDACTED]',
      ],
      [
        'temp:k=https://h/cb?x=1:temp:other= SECRET',
        'temp:k=[REDACTED]:temp:other= [REDACTED]',
      ],
      [
        'temp:k=https://password: SECRET',
        'temp:k=[REDACTED]password: [REDACTED]',
      ],
      [
        'temp:k=https://h/cb?x=1&a=password="SECRET"',
        'temp:k=[REDACTED]=password="[REDACTED]"',
      ],
      [
        'temp:k=https://h/cb?x=1&a=temp:mcp:server:tool: SECRET',
        'temp:k=[REDACTED]=temp:mcp:server:tool: [REDACTED]',
      ],
      [
        'temp:k=https://h/cb?x=1:temp:mcp:server:tool: SECRET',
        'temp:k=[REDACTED]:temp:mcp:server:tool: [REDACTED]',
      ],
      [
        'temp:k=https://h/cb?x=1:temp:mcp:server:tool="SECRET"',
        'temp:k=[REDACTED]:temp:mcp:server:tool="[REDACTED]"',
      ],
      [
        'temp:k=https://h/cb?x=1:temp:mcp:server:tool : SECRET',
        'temp:k=[REDACTED]:temp:mcp:server:tool : [REDACTED]',
      ],
      [
        'temp:k=https://h/cb?x=1:__adk_internal_mcp:server:tool: SECRET',
        'temp:k=[REDACTED]:__adk_internal_mcp:server:tool: [REDACTED]',
      ],
      [
        'temp:k=https://h/cb?x=1:user:__adk_internal_mcp:server:tool="SECRET"',
        'temp:k=[REDACTED]:user:__adk_internal_mcp:server:tool="[REDACTED]"',
      ],
      [
        'temp:k=https://h/cb?x=1&a=temp:mcp:server:tool:"SECRET"',
        'temp:k=[REDACTED]=temp:mcp:server:tool:"[REDACTED]"',
      ],
      [
        'temp:k=https://h/cb?x=1&a=temp:mcp:server:tool:{"a":"SECRET"}',
        'temp:k=[REDACTED]=temp:mcp:server:tool:[REDACTED]',
      ],
      [
        'temp:k=https://h/cb?x=1:temp:mcp:server:tool:"SECRET"',
        'temp:k=[REDACTED]:temp:mcp:server:tool:"[REDACTED]"',
      ],
      [
        'temp:k=https://h/cb?x=1:temp:mcp:server:tool:{"a":"SECRET"}',
        'temp:k=[REDACTED]:temp:mcp:server:tool:[REDACTED]',
      ],
      [
        'temp:k=https://h/cb?x=1&a=__adk_internal_mcp:server:tool:["SECRET"]',
        'temp:k=[REDACTED]=__adk_internal_mcp:server:tool:[REDACTED]',
      ],
      [
        '{"url":"temp:k=https://h/cb?x=1&a=temp:mcp:server:tool:"}',
        '{"url":"temp:k=[REDACTED]"}',
      ],
      [
        'temp:k=https://h/cb?scope=openid,email&code=SECRET',
        'temp:k=[REDACTED]',
      ],
      [
        '__adk_internal_k=https://h/cb?scope=openid,email&code=SECRET',
        '__adk_internal_k=[REDACTED]',
      ],
      ['temp:k=https://h/cb?x=1, next=ok', 'temp:k=[REDACTED], next=ok'],
      [
        'temp:k=https://h/cb?x=1,password: hunter2',
        'temp:k=[REDACTED],password: [REDACTED]',
      ],
      [
        'temp:k=https://h/cb?x=1,password="hunter2"',
        'temp:k=[REDACTED],password="[REDACTED]"',
      ],
      ['temp:k=https://h/cb?x=1,', 'temp:k=[REDACTED],'],
      ['temp:k=https://h/cb?x=1,]', 'temp:k=[REDACTED],]'],
      [
        'api_key=https://h/cb?scope=openid,email&safe=1',
        'api_key=[REDACTED],email&safe=1',
      ],
      [
        'temp:k=https://h/cb?x=1&password":SECRET',
        'temp:k=[REDACTED]&password":[REDACTED]',
      ],
      [
        'temp:k=https://h/cb?x=1&password"=SECRET',
        'temp:k=[REDACTED]&password"=[REDACTED]',
      ],
      [
        "temp:k=https://h/cb?x=1&password':SECRET",
        "temp:k=[REDACTED]&password':[REDACTED]",
      ],
      [
        "temp:k=https://h/cb?x=1&password'=SECRET",
        "temp:k=[REDACTED]&password'=[REDACTED]",
      ],
      [
        'temp:k=https://h/cb?x=1&temp:other":SECRET',
        'temp:k=[REDACTED]&temp:other":[REDACTED]',
      ],
      [
        'temp:k=https://h/cb?x=1&__adk_internal_other":SECRET',
        'temp:k=[REDACTED]&__adk_internal_other":[REDACTED]',
      ],
      [
        'temp:k=https://h/cb?x=1&temp:mcp:server:tool":SECRET',
        'temp:k=[REDACTED]&temp:mcp:server:tool":[REDACTED]',
      ],
      [
        'temp:k=https://h/cb?x=1:temp:mcp:server:tool"=SECRET',
        'temp:k=[REDACTED]:temp:mcp:server:tool"=[REDACTED]',
      ],
      [
        'temp:k=https://h/cb?x=1&next=/password":SECRET',
        'temp:k=[REDACTED]/password":[REDACTED]',
      ],
      [
        'temp:k=https://password":SECRET',
        'temp:k=[REDACTED]password":[REDACTED]',
      ],
      ['temp:k=https://h/cb?x=1&password":}', 'temp:k=[REDACTED]":}'],
      ['temp:k=https://h/cb?x=1&password":, ok=1', 'temp:k=[REDACTED]":, ok=1'],
    ];
    for (const [input, expected] of cases) {
      expect(sanitizeSensitiveText({text: input, maxLen: -1})).toEqual({
        text: expected,
        isTruncated: true,
      });
    }

    expect(
      sanitizeSensitiveText({text: 'temp:k=[REDACTED]&next=ok', maxLen: -1}),
    ).toEqual({
      text: 'temp:k=[REDACTED]&next=ok',
      isTruncated: false,
    });
  });

  it('fails closed on obfuscated sensitive keys or separators inside unquoted internal or temp: https?:// values while preserving valid URL escapes', () => {
    for (const input of [
      'temp:k=https://h/cb?password%3d"SECRET"',
      'temp:k=https://h/cb?x=1&password%3d"SECRET"',
      'temp:k=https://h/cb?x=1&password%3d SECRET',
      String.raw`temp:k=https://h/cb?x=1&password\u003d"SECRET"`,
      String.raw`temp:k=https://h/cb?x=1&password\x3d SECRET`,
      'temp:k=https://h/cb?x=1&%70assword="SECRET"',
      'temp:k=https://h/cb?x=1&password%20= SECRET',
      'temp:k=https://h/cb?x=1&password%3a%20 SECRET',
      'temp:k=https://h/cb?x=1&password %3d "SECRET"',
      String.raw`temp:k=https://h/cb?x=1&password \u003d "SECRET"`,
      'temp:k=https://h/cb?x=1&basic %20dXNlcjpzZWNyZXQ=',
      'temp:k=https://h/cb?x=1&basic%20 dXNlcmFtZTEyMzQ1Njc4OnNlY3JldA==',
      `temp:k=https://h/cb?x=1&basic%20 ${'A'.repeat(16 * 1024 + 1)}`,
      'temp:k=https://h/cb?x=1&%70assword :               "SECRET"',
      '__adk_internal_k=https://h/cb?x=1&password%3d"SECRET"',
      'temp:k=https://h/cb?x=1&temp%3aother= SECRET',
      'temp:k=https://h/cb?x=1&__adk_internal_other%3d"SECRET"',
      'temp:k=https://h/cb?x=1%26password%3d"SECRET"',
      'temp:k=https://h/cb?x=1&code=a%26password%3d"SECRET"',
      'temp:k=https://h/cb?x=1&Bearer%20 SECRET',
      'temp:k=https://h/cb?x=1&password%3d{"a":"SECRET"}',
      'temp:k=https://h/cb?x=1&password%3d{a:1, b:"SECRET"}',
      'temp:k=https://h/cb?x=1&password%3d[1, "SECRET"]',
      'temp:k=https://h/cb?x=1&authorization%3a%20foo, SECRET',
      'temp:k=https://h/cb?x=1&password%3d{a:1; b:"SECRET"}',
      'temp:k=https://h/cb?x=1&authorization%3a%20foo; SECRET',
      'temp:k=https://h/cb?x=1&password%3d{a:1\n, b:"SECRET"',
      `temp:k=https://h/cb?x=1&password ${'%20 '.repeat(16)}%3d "SECRET"`,
      `temp:k=https://h/cb?x=1&password ${'%20'.repeat(5500)}%3d "SECRET"`,
      `temp:k=https://h/cb?x=1&password ${'%20 '.repeat(16)}= "SECRET"`,
      `temp:k=https://h/cb?x=1&password ${'%20'.repeat(25_000)}%3d "SECRET"`,
      `temp:k=https://h/password${' '.repeat(70_000)}%3d SECRET`,
      `temp:k=https://h/password${' '.repeat(70_000)}x`,
      `temp:k=https://h/cb?x=1&password%20=${' '.repeat(70_000)}SECRET`,
      'temp:k=https://h/cb%20?x=1&a=password%3a SECRET',
      'temp:k=https://h/cb%20?x=1&a=bearer%20 SECRET',
      'temp:k=https://h/cb?x=1&password %3d %22 SECRET%22',
      String.raw`temp:k=https://h/cb?x=1&password %3d \u0022 SECRET\u0022`,
      'temp:k=https://h/cb?x=1&%70assword= %22 SECRET%22',
      'temp:k=https://h/cb?x=1&%70assword: %27 SECRET%27',
      'temp:k=https://h/cb?x=1&%70assword= "\nSECRET"',
      'temp:k=https://h/cb?x=1&%70assword" : "SECRET"',
      'temp:k=https://h/cb?x=1&%70assword"\n: SECRET',
      "temp:k=https://h/cb?x=1&%70assword' : 'SECRET'",
      'temp:k=https://h/cb?x=1&%70assword" %3d %22 SECRET%22',
      String.raw`temp:k=https://h/cb?x=1&%70assword"\u0020:\u0020SECRET`,
      `temp:k=https://h/cb?x=1&%70assword"${' '.repeat(70_000)}: SECRET`,
      'temp:k=https://h/cb?x=1&%70assword": {"a":"SECRET"}',
      'temp:k=https://h/cb?x=1&%22temp:foo%20bar%22 : SECRET',
      'temp:k=https://h/cb?x=1&%27temp:foo%20bar%27 : SECRET',
      'temp:k=https://h/cb?x=1&%22__adk_internal_foo%20bar%22 = SECRET',
      'temp:k=https://h/cb?x=1&%22app:__adk_internal_foo%20bar%22 : SECRET',
      'temp:k=https://h/cb?x=1&%22temp:foo!bar%22 : SECRET',
      `temp:k=https://h/cb?x=1&%22temp:foo%20bar%22${' '.repeat(70_000)}: SECRET`,
      'temp:k=https://h/cb?x=1&%22temp:foo%20bar" : "SECRET"',
      'temp:k=https://h/cb?x=1&%22temp:foo%20bar"\n: SECRET',
      `temp:k=https://h/cb?x=1&%22temp:foo%20bar"${' '.repeat(70_000)}: SECRET`,
      'temp:k=https://h/cb?x=1&%22temp:foo%20bar%22 : %22 SECRET%22',
      'temp:k=https://h/cb?x=1&%22temp:foo bar%22 : SECRET',
      'temp:k=https://h/cb?x=1&%22temp: foo%22 : SECRET',
      'temp:k=https://h/cb?x=1&%27temp:foo bar%27 : SECRET',
      String.raw`temp:k=https://h/cb?x=1&\u0022temp:foo bar\u0022 : SECRET`,
      'temp:k=https://h/cb?x=1&%22__adk_internal_foo bar%22 : SECRET',
      'temp:k=https://h/cb?x=1&%22temp:foo;bar%22 : SECRET',
      'temp:k=https://h/cb?x=1&%22temp:foo bar%22=SECRET',
      'temp:k=https://h/cb?x=1&%22temp:foo bar%22%3a%20SECRET',
      'temp:k=https://h/cb?x=1&%22temp:foo, bar%22 : SECRET',
      'temp:k=https://h/cb?x=1&%22temp:foo}bar%22 : SECRET',
      `temp:k=https://h/cb?x=1&%22temp:foo bar%22${' '.repeat(70_000)}: SECRET`,
      `temp:k=https://h/cb?x=1&%22temp:foo ${'a'.repeat(300)}%22 : SECRET`,
    ]) {
      expect(sanitizeSensitiveText({text: input, maxLen: -1})).toEqual({
        text: '[REDACTED_SENSITIVE_TEXT]',
        isTruncated: true,
      });
    }

    const safePercentCases: ReadonlyArray<readonly [string, string]> = [
      [
        'temp:k=https://h/cb?x=1&redirect_uri=https%3A%2F%2Fh%2Fcb&code=SECRET',
        'temp:k=[REDACTED]',
      ],
      ['temp:k=https://h/cb?x=1&code=SECRET%3D', 'temp:k=[REDACTED]'],
      ['temp:k=https://h/cb?x=1&code=a%20b', 'temp:k=[REDACTED]'],
      [
        'temp:k=https://h/cb?x=1&token=abc%3Ddef&code=SECRET',
        'temp:k=[REDACTED]',
      ],
      [
        '{"url":"temp:k=https://h/cb?x=1&code=a%20b","ok":true}',
        '{"url":"temp:k=[REDACTED]","ok":true}',
      ],
      ['temp:k=https://h/cb?x=1&%70assword=SECRET', 'temp:k=[REDACTED]'],
      ['temp:k=https://h/cb?x=1&password%20=SECRET', 'temp:k=[REDACTED]'],
      ['temp:k=https://h/cb?x=1&password%3a%20SECRET', 'temp:k=[REDACTED]'],
      [
        'Upload failed for temp:k=https://h/cb?x=1&token=a%20b: 403 Forbidden',
        'Upload failed for temp:k=[REDACTED] 403 Forbidden',
      ],
      [
        'Upload failed for temp:k=https://h/cb?sig=abc%2Cdef: 403 Forbidden',
        'Upload failed for temp:k=[REDACTED] 403 Forbidden',
      ],
      [
        'temp:k=https://h/cb?state=%7B%22token%22%3A%22x%22%7D',
        'temp:k=[REDACTED]',
      ],
      [
        'temp:k=https://h/cb?redirect=https%3A%2F%2Fh%2F%3Ftoken%3Dabc',
        'temp:k=[REDACTED]',
      ],
      [
        'temp:k=https://h/cb?x=1&token=a%20b&password= SECRET',
        'temp:k=[REDACTED]&password= [REDACTED]',
      ],
      [
        'temp:k=https://h/cb?x=1%20&password= SECRET',
        'temp:k=[REDACTED]&password= [REDACTED]',
      ],
      [
        '{"url":"temp:k=https://h/cb?x=1&%70assword :               ", "ok": true}',
        '{"url":"temp:k=[REDACTED] :               ", "ok": true}',
      ],
      [
        'temp:k=https://h/cb?x=1&token=a%20b, next=ok',
        'temp:k=[REDACTED], next=ok',
      ],
      [
        'temp:k=https://h/cb?x=1&%70assword=SECRET, next=ok',
        'temp:k=[REDACTED], next=ok',
      ],
      [
        'temp:k=https://h/cb?x=1&token=a%20b%c2%a0, next=ok',
        'temp:k=[REDACTED], next=ok',
      ],
      [
        `temp:k=https://h/cb?x=1&token=1 ${'%20 '.repeat(16)}password="SECRET"`,
        `temp:k=[REDACTED] ${'%20 '.repeat(16)}password="[REDACTED]"`,
      ],
      [
        `temp:k=https://h/cb?x=1&password ${'a: '.repeat(18)}%3d "SECRET"`,
        `temp:k=[REDACTED] ${'a: '.repeat(18)}%3d "SECRET"`,
      ],
      [
        `temp:k=https://h/cb?token=1 a: ${'b'.repeat(17_000)}`,
        `temp:k=[REDACTED] a: ${'b'.repeat(17_000)}`,
      ],
      [
        `temp:k=https://h/cb?sig=1 ${'x= '.repeat(20)}`,
        `temp:k=[REDACTED] ${'x= '.repeat(20)}`,
      ],
      [
        `temp:k=https://h/cb?token=1${' '.repeat(70_000)}x`,
        `temp:k=[REDACTED]${' '.repeat(70_000)}x`,
      ],
      [
        `temp:k=https://h/password${' '.repeat(20)}`.repeat(10_000),
        `temp:k=[REDACTED]${' '.repeat(20)}`.repeat(10_000),
      ],
      [
        `temp:k=https://h/cb?token=1%20 a: ${'b'.repeat(17_000)}`,
        `temp:k=[REDACTED] a: ${'b'.repeat(17_000)}`,
      ],
      [
        `temp:k=https://h/cb?sig=1%20 ${'x= '.repeat(20)}`,
        `temp:k=[REDACTED] ${'x= '.repeat(20)}`,
      ],
      [
        `temp:k=https://h/cb?token=1%20${' '.repeat(70_000)}x`,
        `temp:k=[REDACTED]${' '.repeat(70_000)}x`,
      ],
      [
        '{"url":"temp:k=https://h/cb?x=1&%70assword", "ok": true}',
        '{"url":"temp:k=[REDACTED]", "ok": true}',
      ],
      [
        '{"temp:k=https://h/cb?x=1&%70assword":"SECRET"}',
        '{"temp:k=https://h/cb?x=1&%70assword": "[REDACTED]"}',
      ],
      [
        'temp:k=https://h/cb?x=1&%70assword": "[REDACTED]"',
        'temp:k=[REDACTED]": "[REDACTED]"',
      ],
      [
        'temp:k=https://h/cb?x=1&%22temp:foo%20bar%22, next=ok',
        'temp:k=[REDACTED], next=ok',
      ],
      [
        'temp:k=https://h/cb?x=1&%22temp:foo bar%22, next=ok',
        'temp:k=[REDACTED] bar%22, next=ok',
      ],
      [
        'temp:k=https://h/cb?x=1&%22temp:foo bar%22 x',
        'temp:k=[REDACTED] bar%22 x',
      ],
      [
        'temp:k=https://h/cb?x=1&%22temp:foo\nsafe=ok',
        'temp:k=[REDACTED]\nsafe=ok',
      ],
    ];
    for (const [input, expected] of safePercentCases) {
      expect(sanitizeSensitiveText({text: input, maxLen: -1})).toEqual({
        text: expected,
        isTruncated: true,
      });
    }
  });

  it('keeps outer JSON valid when embedded internal or temp: URLs contain escaped quotes or trailing escaped backslashes', () => {
    const jsonCases: ReadonlyArray<readonly [string, Record<string, unknown>]> =
      [
        [
          String.raw`{"url":"temp:k=https://h/cb?x=1&code=\"SECRET\"","ok":true}`,
          {url: 'temp:k=[REDACTED]', ok: true},
        ],
        [
          String.raw`{"url":"temp:k=https://h/cb?x=1&code=\\\"SECRET\\\"","ok":true}`,
          {url: 'temp:k=[REDACTED]', ok: true},
        ],
        [
          String.raw`{"url":"temp:k=https://h/cb?x=1\\","ok":true}`,
          {url: 'temp:k=[REDACTED]', ok: true},
        ],
        [
          String.raw`{"url":"__adk_internal_k=https://h/cb?x=1&code=\"SECRET\"","ok":true}`,
          {url: '__adk_internal_k=[REDACTED]', ok: true},
        ],
      ];
    for (const [input, expectedObj] of jsonCases) {
      const result = sanitizeSensitiveText({text: input, maxLen: -1});
      expect(result.isTruncated).toBe(true);
      expect(result.text).not.toContain('SECRET');
      expect(pythonJsonLoads(result.text).value).toEqual(expectedObj);
    }

    expect(
      sanitizeSensitiveText({
        text: String.raw`{'url':'temp:k=https://h/cb?x=1&code=\'SECRET\'','ok':true}`,
        maxLen: -1,
      }),
    ).toEqual({
      text: "{'url':'temp:k=[REDACTED]','ok':true}",
      isTruncated: true,
    });

    for (const [input, expected] of [
      [
        String.raw`log: {\"url\": \"temp:k=https://h/cb?x=1&code=S\",\"ok\": true}`,
        String.raw`log: {\"url\": \"temp:k=[REDACTED]\",\"ok\": true}`,
      ],
      [
        String.raw`log: {\"url\": \"temp:k=https://h/cb?x=1&code=S\" , \"ok\": true}`,
        String.raw`log: {\"url\": \"temp:k=[REDACTED]\" , \"ok\": true}`,
      ],
      [
        String.raw`log: {\"temp:k=https://h/cb?x=1&code=S\": \"ok\"}`,
        String.raw`log: {\"temp:k=[REDACTED]\": \"ok\"}`,
      ],
    ] as const) {
      expect(sanitizeSensitiveText({text: input, maxLen: -1})).toEqual({
        text: expected,
        isTruncated: true,
      });
    }

    for (const [input, expectedNested] of [
      [
        JSON.stringify({
          m: '{"url": "temp:k=https://h/cb?x=1&code=S", "ok": true}',
        }),
        {url: 'temp:k=[REDACTED]', ok: true},
      ],
      [
        JSON.stringify({
          m: '{"url": "temp:k=https://h/cb?x=1&code=S"}',
        }),
        {url: 'temp:k=[REDACTED]'},
      ],
      [
        JSON.stringify({
          m: '["temp:k=https://h/cb?x=1&code=S"]',
        }),
        ['temp:k=[REDACTED]'],
      ],
    ] as const) {
      const result = sanitizeSensitiveText({text: input, maxLen: -1});
      expect(result.isTruncated).toBe(true);
      const outer = pythonJsonLoads(result.text).value;
      const inner = safeGet(outer, 'm');
      if (typeof inner !== 'string') {
        throw new TypeError('expected string field m');
      }
      expect(pythonJsonLoads(inner).value).toEqual(expectedNested);
    }
  });

  it('scans long internal and temp: URL query strings in linear time', () => {
    for (const segment of [
      '&safe=1',
      '&temp:a',
      '&code=a%20b',
      ':temp:a',
      ':__adk_internal_a',
      ':app:__adk_internal_a',
      '=temp:a',
      '/api_key',
      '/password',
    ]) {
      const input = `temp:k=https://h/cb?x=1${segment.repeat(10_000)}`;
      const started = performance.now();
      const result = sanitizeSensitiveText({text: input, maxLen: -1});
      expect(performance.now() - started).toBeLessThan(1000);
      expect(result).toEqual({
        text: 'temp:k=[REDACTED]',
        isTruncated: true,
      });
    }

    const nonTrailingKeyCases: ReadonlyArray<readonly [string, string]> = [
      [
        `temp:k=https://h/cb?x=1${':temp:a'.repeat(10_000)}&`,
        'temp:k=[REDACTED]',
      ],
      [
        `temp:k=https://h/cb?x=1${':__adk_internal_a'.repeat(10_000)}!`,
        'temp:k=[REDACTED]',
      ],
      [
        `temp:k=https://h/?x=${'__adk_internal_a:'.repeat(10_000)}`,
        'temp:k=[REDACTED]',
      ],
      [`temp:k=https://h/?x=${'temp:a:'.repeat(15_000)}`, 'temp:k=[REDACTED]'],
      [
        `temp:k=https://h/cb?x=1${':temp:a'.repeat(10_000)}%20; ok`,
        'temp:k=[REDACTED]; ok',
      ],
      [
        `temp:k=https://h/cb?x=1${'%22temp:a%22'.repeat(10_000)} !`,
        'temp:k=[REDACTED] !',
      ],
    ];
    for (const [input, expected] of nonTrailingKeyCases) {
      const started = performance.now();
      const result = sanitizeSensitiveText({text: input, maxLen: -1});
      expect(performance.now() - started).toBeLessThan(1000);
      expect(result).toEqual({
        text: expected,
        isTruncated: true,
      });
    }

    for (const prefix of [
      'temp:k=https://h/cb?x=1%20 ',
      'temp:k=https://h/cb?token=1%20 ',
    ]) {
      const manyEscapedUrls = prefix.repeat(5_000);
      const startedMany = performance.now();
      const manyResult = sanitizeSensitiveText({
        text: manyEscapedUrls,
        maxLen: -1,
      });
      expect(performance.now() - startedMany).toBeLessThan(1000);
      expect(manyResult).toEqual({
        text: 'temp:k=[REDACTED] '.repeat(5_000),
        isTruncated: true,
      });
    }

    const tailBudgetFlood =
      `temp:k=https://h/%70assword=${'B'.repeat(16_000)}= `.repeat(240);
    const startedFlood = performance.now();
    const floodResult = sanitizeSensitiveText({
      text: tailBudgetFlood,
      maxLen: -1,
    });
    expect(performance.now() - startedFlood).toBeLessThan(1000);
    expect(floodResult).toEqual({
      text: '[REDACTED_SENSITIVE_TEXT]',
      isTruncated: true,
    });

    const repeatedUnclosedQuotedKeyUrls =
      'temp:k=https://h/cb?x=1&%22temp:foo bar%22 '.repeat(3_000);
    const startedUnclosed = performance.now();
    const unclosedResult = sanitizeSensitiveText({
      text: repeatedUnclosedQuotedKeyUrls,
      maxLen: -1,
    });
    expect(performance.now() - startedUnclosed).toBeLessThan(1000);
    expect(unclosedResult).toEqual({
      text: 'temp:k=[REDACTED] bar%22 '.repeat(3_000),
      isTruncated: true,
    });

    const unclosedBudgetFlood =
      'temp:k=https://h/cb?x=1&%22temp:foo bar%22 '.repeat(5_000);
    const startedUnclosedFlood = performance.now();
    const unclosedFloodResult = sanitizeSensitiveText({
      text: unclosedBudgetFlood,
      maxLen: -1,
    });
    expect(performance.now() - startedUnclosedFlood).toBeLessThan(1000);
    expect(unclosedFloodResult).toEqual({
      text: '[REDACTED_SENSITIVE_TEXT]',
      isTruncated: true,
    });
  });

  // Regression guard: fails if internal/temp keys are moved into a separate
  // pass ahead of regular sensitive keys, splitting escaped or mismatched outer quotes.
  it('preserves single-pass redaction for outer quoted and container values containing internal or temp: keys with escaped or mismatched quotes', () => {
    const cases: ReadonlyArray<readonly [string, string]> = [
      [
        String.raw`Failed to save: {"token": "temp:k=\" SECRET_TAIL", "ok": true}`,
        'Failed to save: {"token": "[REDACTED]", "ok": true}',
      ],
      [
        String.raw`additional_headers={"a": "temp:x=\"}" , "b": "SECRET"}`,
        'additional_headers=[REDACTED]',
      ],
      [
        String.raw`api_key='prefix temp:k=\' SECRET_TAIL'`,
        "api_key='[REDACTED]'",
      ],
      [
        String.raw`token="prefix temp:k='val" safe=ok`,
        'token="[REDACTED]" safe=ok',
      ],
      [
        String.raw`Failed to save: {"token": "__adk_internal_k=\" SECRET_TAIL", "ok": true}`,
        'Failed to save: {"token": "[REDACTED]", "ok": true}',
      ],
      [
        String.raw`additional_headers={"a": "__adk_internal_x=\"}" , "b": "SECRET"}`,
        'additional_headers=[REDACTED]',
      ],
      [
        String.raw`api_key='prefix __adk_internal_k=\' SECRET_TAIL'`,
        "api_key='[REDACTED]'",
      ],
      [
        String.raw`token="prefix __adk_internal_k='val" safe=ok`,
        'token="[REDACTED]" safe=ok',
      ],
    ];
    for (const [input, expected] of cases) {
      const result = sanitizeSensitiveText({text: input, maxLen: -1});
      expect(result).toEqual({text: expected, isTruncated: true});
      expect(result.text).not.toContain('SECRET');
    }
  });

  it('fails closed on unbalanced multi-line containers with leading-comma continuations while bounding non-comma prose', () => {
    for (const input of [
      'additionalHeaders={"X-Header-1": "HDR-LINE1"\n  , "X-Header-2": "HDR-LINE2"',
      'additionalHeaders=[{"X-Header-1": "HDR-LINE1"}\n  , {"X-Header-2": "HDR-LINE2"}',
      'additionalHeaders={"X-Header-1": "HDR-LINE1"\n\n  , "X-Header-2": "HDR-LINE2"',
      'additionalHeaders=[{"X-Header-1": "HDR-LINE1"}\n\n  , {"X-Header-2": "HDR-LINE2"}',
      'additionalHeaders={"X-Header-1": "HDR-LINE1"\r\n\r\n  , "X-Header-2": "HDR-LINE2"',
      'additionalHeaders=[{"X-Header-1": "HDR-LINE1"}\r\n\r\n  , {"X-Header-2": "HDR-LINE2"}',
      'additionalHeaders={"X-Header-1": "HDR-LINE1"\n\u00a0\ufeff, "X-Header-2": "HDR-LINE2"',
      'additionalHeaders={"X-Header-1": "HDR-LINE1"\n\x85, "X-Header-2": "HDR-LINE2"',
    ]) {
      expect(sanitizeSensitiveText({text: input, maxLen: -1})).toEqual({
        text: 'additionalHeaders=[REDACTED]',
        isTruncated: true,
      });
    }

    const boundedCases: ReadonlyArray<readonly [string, string]> = [
      [
        'additionalHeaders={"X-Header-1": "HDR-LINE1"\nsafe=ok',
        'additionalHeaders=[REDACTED]\nsafe=ok',
      ],
      [
        'additionalHeaders={"X-Header-1": "HDR-LINE1"\n\nsafe=ok',
        'additionalHeaders=[REDACTED]\n\nsafe=ok',
      ],
      [
        'additionalHeaders={"X-Header-1": "HDR-LINE1"\r\n\r\nsafe=ok',
        'additionalHeaders=[REDACTED]\r\n\r\nsafe=ok',
      ],
    ];
    for (const [input, expected] of boundedCases) {
      expect(sanitizeSensitiveText({text: input, maxLen: -1})).toEqual({
        text: expected,
        isTruncated: true,
      });
    }

    for (const [input, expected] of [
      ['password=[1,\x85\n"SECRET"', 'password=[REDACTED]'],
      ['password=[1,\x1c\n"SECRET"', 'password=[REDACTED]'],
      ['password={\x85\n"SECRET"', 'password=[REDACTED]'],
    ] as const) {
      expect(sanitizeSensitiveText({text: input, maxLen: -1})).toEqual({
        text: expected,
        isTruncated: true,
      });
    }
  });
});
