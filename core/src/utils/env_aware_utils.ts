/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {randomUUID as nodeRandomUUID} from 'node:crypto';
import {logger} from './logger.js';

const ENTERPRISE_MODE_ENV_VAR = 'GOOGLE_GENAI_USE_ENTERPRISE';
const DEPRECATED_ENTERPRISE_MODE_ENV_VAR = 'GOOGLE_GENAI_USE_VERTEXAI';
const SUPPRESS_EXPERIMENTAL_WARNINGS_ENV_VAR =
  'ADK_SUPPRESS_EXPERIMENTAL_FEATURE_WARNINGS';
const TRUTHY_ENV_VALUES: ReadonlySet<string> = new Set([
  '1',
  'true',
  'yes',
  'on',
]);

/**
 * Returns true if the environment is a browser.
 */
export function isBrowser() {
  return typeof window !== 'undefined';
}

/**
 * Generates a random UUID from a cryptographically secure source.
 *
 * `crypto.randomUUID()` is only exposed in secure contexts, so it is absent on
 * plain-HTTP origins even though `crypto` itself is present.
 * `crypto.getRandomValues()` carries no such restriction, so it is used as the
 * fallback rather than `Math.random()`.
 *
 * In Node the `globalThis.crypto` global was added in v17.4.0 and stayed behind
 * `--experimental-global-webcrypto` until v19.0.0, so neither of those branches
 * matches on a default Node 18 or earlier. `node:crypto` carries no such gate —
 * its `randomUUID` has existed since v14.17.0 — so it is the last resort. In
 * the bundled web build the import is aliased to `crypto_shim.ts`, which
 * throws, because a browser without the Web Crypto API has no secure source
 * left. The non-bundle `dist/web` output that `package.json#browser` points
 * at keeps the import verbatim, as it already does for `node:async_hooks`
 * and `node:path`.
 *
 * Some callers use this value to make security decisions — the OAuth2 `state`
 * parameter in `AuthHandler` and the session identifiers minted by the session
 * services — so this function must not silently degrade to a non-cryptographic
 * generator.
 */
export function randomUUID(): string {
  if (globalThis.crypto?.randomUUID) {
    return globalThis.crypto.randomUUID();
  }

  if (globalThis.crypto?.getRandomValues) {
    const bytes = globalThis.crypto.getRandomValues(new Uint8Array(16));
    // RFC 4122 section 4.4: version 4 in the high nibble of octet 6, variant
    // 10xx in the two high bits of octet 8.
    bytes[6] = (bytes[6] & 0x0f) | 0x40;
    bytes[8] = (bytes[8] & 0x3f) | 0x80;

    const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, '0'));
    return [
      hex.slice(0, 4),
      hex.slice(4, 6),
      hex.slice(6, 8),
      hex.slice(8, 10),
      hex.slice(10, 16),
    ]
      .map((group) => group.join(''))
      .join('-');
  }

  return nodeRandomUUID();
}

/**
 * The scope that provides `atob` and `btoa`, or `undefined` when Node's
 * `Buffer` does the conversion.
 *
 * A browser uses its `window`. A runtime with no `window` and no `Buffer`,
 * such as a web worker, an audio worklet or some edge runtimes, has both
 * functions on its global scope.
 */
function getWebBase64Scope():
  Pick<typeof globalThis, 'atob' | 'btoa'> | undefined {
  if (isBrowser()) {
    // eslint-disable-next-line no-undef
    return window;
  }
  return typeof Buffer === 'undefined' ? globalThis : undefined;
}

/**
 * Encodes the given string or Uint8Array to base64.
 *
 * `btoa` is byte-oriented and throws on any code unit above `U+00FF`, so a
 * string is first encoded to UTF-8 bytes. Node's `Buffer` encodes a string as
 * UTF-8 too, which keeps both environments on one contract and lets
 * `base64Decode` round-trip its output.
 *
 * @param data The data to encode.
 * @return The base64-encoded string.
 */
export function base64Encode(data: string | Uint8Array): string {
  const webScope = getWebBase64Scope();
  if (webScope) {
    const bytes =
      typeof data === 'string' ? new TextEncoder().encode(data) : data;
    let strData = '';
    for (let i = 0; i < bytes.length; i++) {
      strData += String.fromCharCode(bytes[i]);
    }
    return webScope.btoa(strData);
  }

  return Buffer.from(data).toString('base64');
}

/**
 * Decodes the given base64 string to UTF-8 text.
 *
 * `atob` is byte-oriented: it returns a latin1 "binary string" with one code
 * unit per decoded byte, so a multi-byte UTF-8 sequence surfaces as mojibake.
 * Node's `Buffer` decodes the same bytes as UTF-8, so the web branch recovers
 * the bytes from `atob` and decodes them explicitly. That keeps both
 * environments on the single contract `File.content` and `materializeFiles`
 * already assume.
 *
 * `ignoreBOM` keeps a leading byte order mark as `U+FEFF`, which is what
 * `Buffer` does. `TextDecoder` strips it by default, so a spreadsheet CSV
 * exported as UTF-8 with a BOM would otherwise lose a character.
 *
 * @param data The base64-encoded string.
 * @return The decoded UTF-8 string.
 */
export function base64Decode(data: string): string {
  const webScope = getWebBase64Scope();
  if (webScope) {
    const binary = webScope.atob(data);
    const bytes = Uint8Array.from(binary, (char) => char.charCodeAt(0));
    return new TextDecoder('utf-8', {ignoreBOM: true}).decode(bytes);
  }

  return Buffer.from(data, 'base64').toString();
}

/** The ASCII whitespace that a base64 decoder ignores. */
const BASE64_WHITESPACE_PATTERN = /[\t\n\f\r ]/g;

/** Base64 data in the standard alphabet, without padding. */
const UNPADDED_BASE64_PATTERN = /^[A-Za-z0-9+/]*$/;

/**
 * Returns base64 data in the standard alphabet, without whitespace and
 * padding.
 *
 * `atob` throws on malformed data, and `Buffer` skips the characters that it
 * does not know and returns truncated bytes. This check gives both
 * environments the rules of `atob`.
 *
 * @throws SyntaxError if the data has a character outside the standard and
 *     the URL-safe alphabet, padding that does not complete a group of four
 *     characters, or a length that no byte sequence encodes to.
 */
function normalizeBase64(data: string): string {
  const compact = data
    .replace(BASE64_WHITESPACE_PATTERN, '')
    .replace(/-/g, '+')
    .replace(/_/g, '/');
  const unpadded =
    compact.length % 4 === 0 ? compact.replace(/={1,2}$/, '') : compact;
  if (unpadded.length % 4 === 1 || !UNPADDED_BASE64_PATTERN.test(unpadded)) {
    throw new SyntaxError(
      `The base64 data is malformed: ${data.length} characters do not decode to bytes.`,
    );
  }
  return unpadded;
}

/**
 * Decodes the given base64 string to its raw bytes.
 *
 * Use this for binary payloads such as audio. {@link base64Decode} reads the
 * bytes as UTF-8 text, which replaces every byte sequence that is not valid
 * UTF-8.
 *
 * The standard and the URL-safe alphabet are accepted, with or without
 * padding, and ASCII whitespace is ignored. Every environment accepts and
 * rejects the same data.
 *
 * @param data The base64-encoded string.
 * @return The decoded bytes.
 * @throws SyntaxError if the data is not valid base64.
 */
export function base64DecodeToBytes(data: string): Uint8Array {
  const normalized = normalizeBase64(data);
  const webScope = getWebBase64Scope();
  if (webScope) {
    return Uint8Array.from(webScope.atob(normalized), (char) =>
      char.charCodeAt(0),
    );
  }

  return new Uint8Array(Buffer.from(normalized, 'base64'));
}

/**
 * Checks if the given string is base64-encoded.
 *
 * @param data The string to check.
 * @return `true` if the string is base64-encoded, `false` otherwise.
 */
export function isBase64Encoded(data: string): boolean {
  try {
    return base64Encode(base64Decode(data)) === data;
  } catch (_e: unknown) {
    return false;
  }
}

function isUnicodeWhitespaceCodeUnit(code: number): boolean {
  return (
    code === 0xa0 ||
    code === 0x1680 ||
    (code >= 0x2000 && code <= 0x200a) ||
    code === 0x2028 ||
    code === 0x2029 ||
    code === 0x202f ||
    code === 0x205f ||
    code === 0x3000 ||
    code === 0xfeff
  );
}

/**
 * Match-count window used by {@link base64ByteLength} to detect dense
 * alternating whitespace/padding inputs (e.g. `'A '.repeat(n)`) where
 * `RegExp.exec` match-array allocations would overtake a direct char-code scan.
 */
const BASE64_REGEX_DENSITY_WINDOW = 1024;
const BASE64_REGEX_MIN_WINDOW_SPAN = 16384;

/**
 * Returns the number of decoded bytes represented by a base64-encoded string
 * in O(1) auxiliary space, ignoring `=` padding and whitespace.
 *
 * @param data The base64-encoded string.
 * @return The decoded byte count.
 */
export function base64ByteLength(data: string): number {
  let ignored = 0;
  const ignoredPattern = /[\s=]+/g;
  let matchesInWindow = 0;
  let windowStart = 0;
  let match: RegExpExecArray | null;

  while ((match = ignoredPattern.exec(data)) !== null) {
    ignored += match[0].length;
    matchesInWindow += 1;
    if (matchesInWindow === BASE64_REGEX_DENSITY_WINDOW) {
      const endIndex = ignoredPattern.lastIndex;
      if (endIndex - windowStart < BASE64_REGEX_MIN_WINDOW_SPAN) {
        for (let i = endIndex; i < data.length; i++) {
          const code = data.charCodeAt(i);
          if (code > 0x20 && code < 0xa0) {
            if (code === 0x3d) {
              ignored += 1;
            }
          } else if (
            code === 0x20 ||
            (code >= 0x09 && code <= 0x0d) ||
            (code >= 0xa0 && isUnicodeWhitespaceCodeUnit(code))
          ) {
            ignored += 1;
          }
        }
        break;
      }
      matchesInWindow = 0;
      windowStart = endIndex;
    }
  }

  return Math.floor(((data.length - ignored) * 3) / 4);
}

/**
 * Gets the value of the given environment variable.
 *
 * Browsers have no `process` global, and there even `process?.env` throws a
 * ReferenceError, so this checks `typeof process` first and treats every
 * variable as unset.
 *
 * @param envVar The environment variable to get the value of.
 * @return The value of the environment variable, or undefined if it is unset.
 */
export function getEnvVar(envVar: string): string | undefined {
  if (typeof process === 'undefined') {
    return undefined;
  }

  return process.env?.[envVar];
}

/**
 * Gets the boolean value of the given environment variable.
 *
 * This is the strict reader for the `GOOGLE_GENAI_USE_*` variables: only `1`
 * and `true` count as true, ignoring case, and whitespace is not trimmed. Other
 * flags are read with {@link isEnvEnabled}.
 *
 * @param envVar The environment variable to get the value of.
 * @return The boolean value of the environment variable.
 */
export function getBooleanEnvVar(envVar: string): boolean {
  const envVarValue = (getEnvVar(envVar) || '').toLowerCase();

  return ['true', '1'].includes(envVarValue);
}

/**
 * Returns whether the given environment variable holds `1`, `true`, `yes` or
 * `on`, ignoring case and surrounding whitespace.
 *
 * @param envVar The environment variable to read.
 * @param defaultValue The value to parse when the variable is unset. A
 *     variable that is set to an empty string does not use it.
 * @return `true` if the value is one of the accepted truthy values.
 */
export function isEnvEnabled(envVar: string, defaultValue = '0'): boolean {
  return TRUTHY_ENV_VALUES.has(
    (getEnvVar(envVar) ?? defaultValue).trim().toLowerCase(),
  );
}

/**
 * Returns whether `ADK_SUPPRESS_EXPERIMENTAL_FEATURE_WARNINGS` silences the
 * one-time warnings from the `experimental` decorator and the one-time
 * `[EXPERIMENTAL]` warning from the feature registry.
 */
export function isExperimentalWarningSuppressed(): boolean {
  return isEnvEnabled(SUPPRESS_EXPERIMENTAL_WARNINGS_ENV_VAR);
}

let warnedDeprecatedEnterpriseModeEnvVar = false;

function warnDeprecatedEnterpriseModeEnvVar(message: string): void {
  if (warnedDeprecatedEnterpriseModeEnvVar) {
    return;
  }
  warnedDeprecatedEnterpriseModeEnvVar = true;
  logger.warn(message);
}

/**
 * Returns whether Google GenAI enterprise mode is enabled.
 *
 * `GOOGLE_GENAI_USE_ENTERPRISE` takes precedence whenever it is set, even when
 * it is set to a falsy value. `GOOGLE_GENAI_USE_VERTEXAI` is only consulted
 * when `GOOGLE_GENAI_USE_ENTERPRISE` is absent.
 *
 * Setting the deprecated `GOOGLE_GENAI_USE_VERTEXAI` logs a deprecation
 * warning, whether it is used or overridden. When both variables are set the
 * warning also states that `GOOGLE_GENAI_USE_VERTEXAI` is ignored, so a stale
 * value silently overridden by the new variable is still surfaced. This is
 * read per request, so the warning is logged only once.
 *
 * @return `true` if enterprise mode is enabled, `false` otherwise.
 */
export function isEnterpriseModeEnabled(): boolean {
  const deprecatedIsSet =
    getEnvVar(DEPRECATED_ENTERPRISE_MODE_ENV_VAR) !== undefined;

  if (getEnvVar(ENTERPRISE_MODE_ENV_VAR) !== undefined) {
    if (deprecatedIsSet) {
      warnDeprecatedEnterpriseModeEnvVar(
        `${DEPRECATED_ENTERPRISE_MODE_ENV_VAR} is set but ignored because ` +
          `${ENTERPRISE_MODE_ENV_VAR} takes precedence. ` +
          `${DEPRECATED_ENTERPRISE_MODE_ENV_VAR} is deprecated, please use ` +
          `${ENTERPRISE_MODE_ENV_VAR} instead.`,
      );
    }
    return getBooleanEnvVar(ENTERPRISE_MODE_ENV_VAR);
  }

  if (deprecatedIsSet) {
    warnDeprecatedEnterpriseModeEnvVar(
      `${DEPRECATED_ENTERPRISE_MODE_ENV_VAR} is deprecated, please use ` +
        `${ENTERPRISE_MODE_ENV_VAR} instead`,
    );
    return getBooleanEnvVar(DEPRECATED_ENTERPRISE_MODE_ENV_VAR);
  }

  return false;
}
