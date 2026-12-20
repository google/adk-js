/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
  type MockInstance,
} from 'vitest';
import {randomUUID as shimRandomUUID} from '../../src/utils/crypto_shim.js';
import {
  base64ByteLength,
  base64Decode,
  base64DecodeToBytes,
  base64Encode,
  getBooleanEnvVar,
  getEnvVar,
  isBase64Encoded,
  isEnvEnabled,
  isExperimentalWarningSuppressed,
  randomUUID,
} from '../../src/utils/env_aware_utils.js';
import type {Logger} from '../../src/utils/logger.js';

describe('env_aware_utils', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  // isBrowser() only checks for a `window` global, and atob and btoa are the
  // only members the browser branches touch. The spies are returned so a test
  // can prove the browser branch ran, rather than the stub silently missing
  // and the Node branch answering instead.
  const stubBrowser = () => {
    const atob = vi.fn(globalThis.atob.bind(globalThis));
    const btoa = vi.fn(globalThis.btoa.bind(globalThis));
    vi.stubGlobal('window', {atob, btoa});
    return {atob, btoa};
  };

  // Browsers have no `process` global at all, so even `process?.env` throws a
  // ReferenceError there. Stubbing it to undefined would not reproduce that,
  // so the global is deleted, and restored before the caller asserts because
  // vitest itself needs it.
  const withoutProcess = <T>(fn: () => T): T => {
    const descriptor = Object.getOwnPropertyDescriptor(globalThis, 'process')!;
    delete (globalThis as {process?: unknown}).process;
    try {
      return fn();
    } finally {
      Object.defineProperty(globalThis, 'process', descriptor);
    }
  };

  // A web worker, an audio worklet and some edge runtimes have no `window`
  // and no `Buffer`, only `atob` and `btoa` on the global scope. Vitest runs
  // on Node, where `window` is already absent, so only `Buffer` is hidden.
  // The spies prove that the global functions did the conversion.
  const createBase64Spies = () => ({
    atob: vi.fn(globalThis.atob.bind(globalThis)),
    btoa: vi.fn(globalThis.btoa.bind(globalThis)),
  });
  const withoutWindowAndBuffer = <T>(
    fn: (spies: ReturnType<typeof createBase64Spies>) => T,
  ): T => {
    const spies = createBase64Spies();
    vi.stubGlobal('atob', spies.atob);
    vi.stubGlobal('btoa', spies.btoa);
    vi.stubGlobal('Buffer', undefined);
    try {
      return fn(spies);
    } finally {
      vi.unstubAllGlobals();
    }
  };

  describe('getEnvVar', () => {
    const originalEnv = process.env;

    afterEach(() => {
      process.env = originalEnv;
    });

    it('returns the value of a set variable', () => {
      process.env = {...originalEnv, 'TEST_VAR': 'value'};
      expect(getEnvVar('TEST_VAR')).toBe('value');
    });

    it('returns undefined for a variable that is not set', () => {
      expect(getEnvVar('NON_EXISTENT_VAR')).toBeUndefined();
    });

    it('returns undefined without a process global', () => {
      process.env = {...originalEnv, 'TEST_VAR': 'value'};
      expect(withoutProcess(() => getEnvVar('TEST_VAR'))).toBeUndefined();
    });
  });

  describe('getBooleanEnvVar', () => {
    const originalEnv = process.env;

    afterEach(() => {
      process.env = originalEnv;
    });

    it('should return true for "true" (case-insensitive)', () => {
      process.env = {...originalEnv, 'TEST_VAR': 'true'};
      expect(getBooleanEnvVar('TEST_VAR')).toBe(true);

      process.env = {...originalEnv, 'TEST_VAR': 'TRUE'};
      expect(getBooleanEnvVar('TEST_VAR')).toBe(true);

      process.env = {...originalEnv, 'TEST_VAR': 'True'};
      expect(getBooleanEnvVar('TEST_VAR')).toBe(true);
    });

    it('should return true for "1"', () => {
      process.env = {...originalEnv, 'TEST_VAR': '1'};
      expect(getBooleanEnvVar('TEST_VAR')).toBe(true);
    });

    it('should return false for "false"', () => {
      process.env = {...originalEnv, 'TEST_VAR': 'false'};
      expect(getBooleanEnvVar('TEST_VAR')).toBe(false);
    });

    it('should return false for "0"', () => {
      process.env = {...originalEnv, 'TEST_VAR': '0'};
      expect(getBooleanEnvVar('TEST_VAR')).toBe(false);
    });

    it('should return false for empty string', () => {
      process.env = {...originalEnv, 'TEST_VAR': ''};
      expect(getBooleanEnvVar('TEST_VAR')).toBe(false);
    });

    it('should return false for undefined', () => {
      expect(getBooleanEnvVar('NON_EXISTENT_VAR')).toBe(false);
    });

    it('should return false without a process global', () => {
      process.env = {...originalEnv, 'TEST_VAR': 'true'};
      expect(withoutProcess(() => getBooleanEnvVar('TEST_VAR'))).toBe(false);
    });
  });

  describe('isEnvEnabled', () => {
    const originalEnv = process.env;

    beforeEach(() => {
      process.env = {...originalEnv};
      delete process.env['ADK_TEST_FLAG'];
    });

    afterEach(() => {
      process.env = originalEnv;
    });

    it.each([
      '1',
      'true',
      'TRUE',
      'True',
      'yes',
      'YES',
      'on',
      'On',
      ' true ',
      '\tyes\n',
      ' 1 ',
    ])('returns true for %j', (value) => {
      process.env['ADK_TEST_FLAG'] = value;

      expect(isEnvEnabled('ADK_TEST_FLAG')).toBe(true);
    });

    it.each(['0', 'false', 'no', 'off', '', '   ', '2', 'enabled'])(
      'returns false for %j',
      (value) => {
        process.env['ADK_TEST_FLAG'] = value;

        expect(isEnvEnabled('ADK_TEST_FLAG')).toBe(false);
      },
    );

    it('returns false for an unset variable when no default is given', () => {
      expect(isEnvEnabled('ADK_TEST_FLAG')).toBe(false);
    });

    it('parses defaultValue when the variable is unset', () => {
      expect(isEnvEnabled('ADK_TEST_FLAG', '1')).toBe(true);
      expect(isEnvEnabled('ADK_TEST_FLAG', ' Yes ')).toBe(true);
      expect(isEnvEnabled('ADK_TEST_FLAG', 'no')).toBe(false);
    });

    it.each(['', 'off'])(
      'ignores defaultValue when the variable is set to %j',
      (value) => {
        process.env['ADK_TEST_FLAG'] = value;

        expect(isEnvEnabled('ADK_TEST_FLAG', '1')).toBe(false);
      },
    );

    it('falls back to defaultValue without a process global', () => {
      process.env['ADK_TEST_FLAG'] = 'true';

      expect(withoutProcess(() => isEnvEnabled('ADK_TEST_FLAG'))).toBe(false);
      expect(withoutProcess(() => isEnvEnabled('ADK_TEST_FLAG', '1'))).toBe(
        true,
      );
    });
  });

  describe('isExperimentalWarningSuppressed', () => {
    const originalEnv = process.env;

    beforeEach(() => {
      process.env = {...originalEnv};
      delete process.env['ADK_SUPPRESS_EXPERIMENTAL_FEATURE_WARNINGS'];
    });

    afterEach(() => {
      process.env = originalEnv;
    });

    it('returns false when ADK_SUPPRESS_EXPERIMENTAL_FEATURE_WARNINGS is unset', () => {
      expect(isExperimentalWarningSuppressed()).toBe(false);
    });

    it.each(['1', 'true', 'yes', ' ON '])(
      'returns true when ADK_SUPPRESS_EXPERIMENTAL_FEATURE_WARNINGS is %j',
      (value) => {
        process.env['ADK_SUPPRESS_EXPERIMENTAL_FEATURE_WARNINGS'] = value;

        expect(isExperimentalWarningSuppressed()).toBe(true);
      },
    );

    it.each(['0', 'false', '', 'off'])(
      'returns false when ADK_SUPPRESS_EXPERIMENTAL_FEATURE_WARNINGS is %j',
      (value) => {
        process.env['ADK_SUPPRESS_EXPERIMENTAL_FEATURE_WARNINGS'] = value;

        expect(isExperimentalWarningSuppressed()).toBe(false);
      },
    );

    it('returns false without a process global', () => {
      process.env['ADK_SUPPRESS_EXPERIMENTAL_FEATURE_WARNINGS'] = 'true';

      expect(withoutProcess(() => isExperimentalWarningSuppressed())).toBe(
        false,
      );
    });
  });

  describe('randomUUID', () => {
    const originalCrypto = globalThis.crypto;

    afterEach(() => {
      Object.defineProperty(globalThis, 'crypto', {
        value: originalCrypto,
        configurable: true,
        writable: true,
      });
    });

    const setCrypto = (value: unknown) => {
      Object.defineProperty(globalThis, 'crypto', {
        value,
        configurable: true,
        writable: true,
      });
    };

    const UUID_V4 =
      /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

    it('uses crypto.randomUUID when it is available', () => {
      setCrypto({
        randomUUID: () => '00000000-0000-4000-8000-000000000000',
        getRandomValues: () => {
          throw new Error('getRandomValues must not be called');
        },
      });

      expect(randomUUID()).toBe('00000000-0000-4000-8000-000000000000');
    });

    it('returns a valid v4 UUID on this runtime', () => {
      expect(randomUUID()).toMatch(UUID_V4);
    });

    // crypto.randomUUID is a secure-context-only API, so it is absent on
    // plain-HTTP origins while crypto.getRandomValues remains available.
    it('falls back to crypto.getRandomValues when randomUUID is absent', () => {
      const getRandomValues =
        originalCrypto.getRandomValues.bind(originalCrypto);
      setCrypto({getRandomValues});

      expect(randomUUID()).toMatch(UUID_V4);
    });

    it('draws every byte from getRandomValues, not Math.random', () => {
      const getRandomValues = (array: Uint8Array) => {
        array.fill(0xab);
        return array;
      };
      setCrypto({getRandomValues});

      // 0xab in every byte, with the RFC 4122 version and variant bits applied.
      expect(randomUUID()).toBe('abababab-abab-4bab-abab-abababababab');
    });

    // globalThis.crypto was added in Node v17.4.0 and stayed behind
    // --experimental-global-webcrypto until v19.0.0, so on a default Node 18 or
    // earlier neither globalThis branch matches.
    it('falls back to node:crypto when globalThis.crypto is absent', () => {
      setCrypto(undefined);

      expect(randomUUID()).toMatch(UUID_V4);
    });

    it('does not repeat itself across calls without globalThis.crypto', () => {
      setCrypto(undefined);

      const ids = new Set(Array.from({length: 1000}, () => randomUUID()));

      expect(ids.size).toBe(1000);
    });

    // The web build aliases node:crypto to this shim, so it stands in for the
    // Node fallback in a browser that has no Web Crypto API at all.
    it('throws instead of degrading in the browser shim', () => {
      expect(() => shimRandomUUID()).toThrow(
        /no cryptographically secure source of randomness/,
      );
    });
  });

  describe('isEnterpriseModeEnabled', () => {
    const originalEnv = process.env;
    let isEnterpriseModeEnabled: () => boolean;
    let warnSpy: MockInstance<Logger['warn']>;

    beforeEach(async () => {
      process.env = {...originalEnv};
      delete process.env['GOOGLE_GENAI_USE_ENTERPRISE'];
      delete process.env['GOOGLE_GENAI_USE_VERTEXAI'];
      // The deprecation warning is emitted once per module instance, so each
      // test needs its own copy of the module and of the logger it warns to.
      vi.resetModules();
      const {logger} = await import('../../src/utils/logger.js');
      warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => {});
      ({isEnterpriseModeEnabled} =
        await import('../../src/utils/env_aware_utils.js'));
    });

    afterEach(() => {
      process.env = originalEnv;
      vi.restoreAllMocks();
    });

    it('should return false and not warn when neither variable is set', () => {
      expect(isEnterpriseModeEnabled()).toBe(false);
      expect(warnSpy).not.toHaveBeenCalled();
    });

    it('should return true when GOOGLE_GENAI_USE_ENTERPRISE is enabled', () => {
      process.env['GOOGLE_GENAI_USE_ENTERPRISE'] = 'true';
      expect(isEnterpriseModeEnabled()).toBe(true);
      expect(warnSpy).not.toHaveBeenCalled();
    });

    it('should prefer an enabled GOOGLE_GENAI_USE_ENTERPRISE over GOOGLE_GENAI_USE_VERTEXAI', () => {
      process.env['GOOGLE_GENAI_USE_ENTERPRISE'] = 'true';
      process.env['GOOGLE_GENAI_USE_VERTEXAI'] = 'false';
      expect(isEnterpriseModeEnabled()).toBe(true);
    });

    it('should not fall back to GOOGLE_GENAI_USE_VERTEXAI when GOOGLE_GENAI_USE_ENTERPRISE is set but disabled', () => {
      process.env['GOOGLE_GENAI_USE_ENTERPRISE'] = '';
      process.env['GOOGLE_GENAI_USE_VERTEXAI'] = 'true';
      expect(isEnterpriseModeEnabled()).toBe(false);
    });

    it('should warn that GOOGLE_GENAI_USE_VERTEXAI is ignored when both variables are set', () => {
      process.env['GOOGLE_GENAI_USE_ENTERPRISE'] = 'true';
      process.env['GOOGLE_GENAI_USE_VERTEXAI'] = 'true';
      expect(isEnterpriseModeEnabled()).toBe(true);
      expect(warnSpy).toHaveBeenCalledOnce();
      expect(warnSpy).toHaveBeenCalledWith(
        expect.stringContaining(
          'GOOGLE_GENAI_USE_VERTEXAI is set but ignored because ' +
            'GOOGLE_GENAI_USE_ENTERPRISE takes precedence',
        ),
      );
    });

    it('should fall back to an enabled GOOGLE_GENAI_USE_VERTEXAI and warn', () => {
      process.env['GOOGLE_GENAI_USE_VERTEXAI'] = 'true';
      expect(isEnterpriseModeEnabled()).toBe(true);
      expect(warnSpy).toHaveBeenCalledOnce();
      expect(warnSpy).toHaveBeenCalledWith(
        expect.stringContaining(
          'GOOGLE_GENAI_USE_VERTEXAI is deprecated, please use ' +
            'GOOGLE_GENAI_USE_ENTERPRISE',
        ),
      );
    });

    it('should warn when GOOGLE_GENAI_USE_VERTEXAI is present but disabled', () => {
      process.env['GOOGLE_GENAI_USE_VERTEXAI'] = 'false';
      expect(isEnterpriseModeEnabled()).toBe(false);
      expect(warnSpy).toHaveBeenCalledOnce();
    });

    it('should warn only once even when read repeatedly', () => {
      process.env['GOOGLE_GENAI_USE_VERTEXAI'] = 'true';
      expect(isEnterpriseModeEnabled()).toBe(true);
      expect(isEnterpriseModeEnabled()).toBe(true);
      expect(warnSpy).toHaveBeenCalledOnce();
    });

    it('should return false and not warn without a process global', () => {
      process.env['GOOGLE_GENAI_USE_VERTEXAI'] = 'true';
      expect(withoutProcess(() => isEnterpriseModeEnabled())).toBe(false);
      expect(warnSpy).not.toHaveBeenCalled();
    });
  });

  describe('base64Encode', () => {
    it('encodes an ASCII string', () => {
      expect(base64Encode('hello world')).toBe('aGVsbG8gd29ybGQ=');
    });

    it('encodes a Uint8Array', () => {
      expect(base64Encode(new Uint8Array([0xde, 0xad, 0xbe, 0xef]))).toBe(
        '3q2+7w==',
      );
    });

    // 'café' is five UTF-8 bytes, not four: the trailing 'é' contributes
    // 0xc3 0xa9.
    it('encodes a non-ASCII string as UTF-8', () => {
      expect(base64Encode('café')).toBe('Y2Fmw6k=');
    });

    it('round-trips through base64Decode', () => {
      expect(base64Decode(base64Encode('hello world'))).toBe('hello world');
    });
  });

  describe('base64DecodeToBytes', () => {
    // 0xff and 0xfe are not valid UTF-8, so base64Decode turns them into
    // U+FFFD. Audio needs the bytes as they are.
    it('returns bytes that are not valid UTF-8 in both environments', () => {
      const nodeResult = base64DecodeToBytes('AP/+gA==');
      const {atob} = stubBrowser();
      const browserResult = base64DecodeToBytes('AP/+gA==');

      expect(atob).toHaveBeenCalledOnce();
      expect(nodeResult).toBeInstanceOf(Uint8Array);
      expect([...nodeResult]).toEqual([0x00, 0xff, 0xfe, 0x80]);
      expect([...browserResult]).toEqual([0x00, 0xff, 0xfe, 0x80]);
    });

    // atob rejects `-` and `_`, so the URL-safe alphabet is mapped to the
    // standard one before either environment decodes.
    it('decodes the URL-safe alphabet in both environments', () => {
      const nodeResult = base64DecodeToBytes('AP_-gA==');
      const {atob} = stubBrowser();
      const browserResult = base64DecodeToBytes('AP_-gA==');

      expect(atob).toHaveBeenCalledExactlyOnceWith('AP/+gA');
      expect([...nodeResult]).toEqual([0x00, 0xff, 0xfe, 0x80]);
      expect([...browserResult]).toEqual([0x00, 0xff, 0xfe, 0x80]);
    });

    it('round-trips with base64Encode in both environments', () => {
      const bytes = Uint8Array.from({length: 256}, (_, index) => index);

      expect(base64DecodeToBytes(base64Encode(bytes))).toEqual(bytes);

      stubBrowser();

      expect(base64DecodeToBytes(base64Encode(bytes))).toEqual(bytes);
    });

    it('decodes the empty string to no bytes in both environments', () => {
      expect(base64DecodeToBytes('')).toHaveLength(0);

      stubBrowser();

      expect(base64DecodeToBytes('')).toHaveLength(0);
    });

    it.each([
      {name: 'data without padding', data: 'AP/+gA'},
      {name: 'data with line breaks and spaces', data: 'AP/+\r\n gA==\t'},
    ])('decodes $name in both environments', ({data}) => {
      const nodeResult = base64DecodeToBytes(data);
      stubBrowser();
      const browserResult = base64DecodeToBytes(data);

      expect([...nodeResult]).toEqual([0x00, 0xff, 0xfe, 0x80]);
      expect([...browserResult]).toEqual([0x00, 0xff, 0xfe, 0x80]);
    });

    // Buffer skips what it cannot decode and returns truncated bytes, and
    // atob throws. Both environments must reject the same data.
    it.each([
      {name: 'characters outside the alphabet', data: '!!!'},
      {name: 'one character outside the alphabet', data: 'AP/+gA=*'},
      {name: 'a length that no bytes encode to', data: 'A'},
      {name: 'padding only', data: '===='},
      {name: 'padding that does not complete a group', data: 'QQ='},
      {name: 'three padding characters', data: 'Q==='},
      {name: 'padding before the end', data: 'QQ==QQ=='},
    ])('throws a SyntaxError for $name in both environments', ({data}) => {
      expect(() => base64DecodeToBytes(data)).toThrow(SyntaxError);

      const {atob} = stubBrowser();

      expect(() => base64DecodeToBytes(data)).toThrow(SyntaxError);
      expect(atob).not.toHaveBeenCalled();
    });

    it('does not put the malformed data in the error message', () => {
      expect(() => base64DecodeToBytes('secret-token!')).toThrow(
        'The base64 data is malformed: 13 characters do not decode to bytes.',
      );
    });
  });

  describe('without a window and without Buffer', () => {
    it('encodes with the global btoa', () => {
      const {encoded, btoaCalls} = withoutWindowAndBuffer(({btoa}) => ({
        encoded: [
          base64Encode('café ✓'),
          base64Encode(new Uint8Array([0x00, 0xff, 0xfe, 0x80])),
        ],
        btoaCalls: btoa.mock.calls.length,
      }));

      expect(encoded).toEqual(['Y2Fmw6kg4pyT', 'AP/+gA==']);
      expect(btoaCalls).toBe(2);
    });

    it('decodes text with the global atob', () => {
      const {decoded, atobCalls} = withoutWindowAndBuffer(({atob}) => ({
        decoded: base64Decode('Y2Fmw6kg4pyT'),
        atobCalls: atob.mock.calls.length,
      }));

      expect(decoded).toBe('café ✓');
      expect(atobCalls).toBe(1);
    });

    it('decodes bytes with the global atob', () => {
      const {bytes, atobCalls} = withoutWindowAndBuffer(({atob}) => ({
        bytes: [...base64DecodeToBytes('AP_-gA==')],
        atobCalls: atob.mock.calls.length,
      }));

      expect(bytes).toEqual([0x00, 0xff, 0xfe, 0x80]);
      expect(atobCalls).toBe(1);
    });

    it('throws a SyntaxError for malformed base64 before it calls atob', () => {
      withoutWindowAndBuffer(({atob}) => {
        expect(() => base64DecodeToBytes('!!!')).toThrow(SyntaxError);
        expect(atob).not.toHaveBeenCalled();
      });
    });
  });

  describe('base64Decode', () => {
    it('decodes UTF-8 text in Node', () => {
      const decoded = base64Decode('Y2Fmw6kg4pyT');

      expect(decoded).toBe('café ✓');
      expect(decoded.length).toBe(6);
    });

    // window.atob yields one code unit per byte, so this input decoded to
    // 'cafÃ© â' (9 code units) before the browser branch decoded UTF-8.
    it('decodes UTF-8 text in the browser', () => {
      const {atob} = stubBrowser();

      const decoded = base64Decode('Y2Fmw6kg4pyT');

      expect(atob).toHaveBeenCalledOnce();
      expect(decoded).toBe('café ✓');
      expect(decoded.length).toBe(6);
    });

    it('returns the same text in both environments', () => {
      const nodeResult = base64Decode('5pel5pys6KqeIOKCrDEwMA==');
      stubBrowser();
      const browserResult = base64Decode('5pel5pys6KqeIOKCrDEwMA==');

      expect(browserResult).toBe(nodeResult);
      expect(browserResult).toBe('日本語 €100');
    });

    it('leaves ASCII text unchanged in the browser', () => {
      stubBrowser();

      expect(base64Decode('aGVsbG8gd29ybGQ=')).toBe('hello world');
    });

    it('decodes the empty string in both environments', () => {
      expect(base64Decode('')).toBe('');

      stubBrowser();

      expect(base64Decode('')).toBe('');
    });

    // Buffer.toString() substitutes U+FFFD instead of throwing, so the browser
    // branch must decode in TextDecoder's default non-fatal mode to match.
    it('substitutes U+FFFD for invalid UTF-8 in both environments', () => {
      expect(base64Decode('//4=')).toBe('\uFFFD\uFFFD');

      stubBrowser();

      expect(base64Decode('//4=')).toBe('\uFFFD\uFFFD');
    });

    // Buffer keeps a leading byte order mark, and TextDecoder drops it unless
    // ignoreBOM is set. Spreadsheets export UTF-8 CSV with a BOM, so this is
    // the common shape of the one mime type that reaches this function.
    it('keeps a leading byte order mark in both environments', () => {
      const nodeResult = base64Decode('77u/Y2Fmw6k=');
      stubBrowser();
      const browserResult = base64Decode('77u/Y2Fmw6k=');

      expect(browserResult).toBe(nodeResult);
      expect(browserResult).toBe('\uFEFFcafé');
      expect(browserResult.length).toBe(5);
    });
  });

  describe('base64Encode', () => {
    // window.btoa throws on any code unit above U+00FF, so a string has to
    // reach it as UTF-8 bytes for the browser to agree with Buffer.
    it('encodes UTF-8 text in the browser', () => {
      const nodeResult = base64Encode('café ✓');
      const {btoa} = stubBrowser();
      const browserResult = base64Encode('café ✓');

      expect(btoa).toHaveBeenCalledOnce();
      expect(browserResult).toBe(nodeResult);
      expect(browserResult).toBe('Y2Fmw6kg4pyT');
    });

    it('encodes a Uint8Array in the browser', () => {
      const bytes = new Uint8Array([104, 105]);
      const nodeResult = base64Encode(bytes);
      stubBrowser();

      expect(base64Encode(bytes)).toBe(nodeResult);
      expect(nodeResult).toBe('aGk=');
    });

    it('encodes the empty string in both environments', () => {
      expect(base64Encode('')).toBe('');

      stubBrowser();

      expect(base64Encode('')).toBe('');
    });
  });

  describe('isBase64Encoded', () => {
    // The round trip only holds while base64Encode and base64Decode share one
    // contract; a byte-oriented btoa would throw here and report false.
    it('recognises a non-ASCII payload in both environments', () => {
      expect(isBase64Encoded('Y2Fmw6kg4pyT')).toBe(true);

      stubBrowser();

      expect(isBase64Encoded('Y2Fmw6kg4pyT')).toBe(true);
    });
  });

  describe('base64ByteLength', () => {
    it('computes decoded byte length across empty, padded, and whitespace-containing inputs', () => {
      expect(base64ByteLength('')).toBe(0);
      expect(base64ByteLength('====')).toBe(0);
      expect(base64ByteLength('   \t\r\n\f\v  ')).toBe(0);
      expect(base64ByteLength('YQ==')).toBe(1);
      expect(base64ByteLength('YWI=')).toBe(2);
      expect(base64ByteLength('YWJj')).toBe(3);
      expect(base64ByteLength('YWJj\nYWJj\r\n\t ')).toBe(6);
      expect(base64ByteLength('YWJj\u00a0\u3000\u2028\ufeff')).toBe(3);
      // Dense alternating whitespace triggers the char-code fallback path.
      expect(base64ByteLength('A '.repeat(1500) + '=\t\u00a0\u3000')).toBe(
        Math.floor((1500 * 3) / 4),
      );
    });
  });
});
