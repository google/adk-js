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
 * Encodes the given string or Uint8Array to base64.
 *
 * `window.btoa` is byte-oriented and throws on any code unit above `U+00FF`,
 * so a string is first encoded to UTF-8 bytes. Node's `Buffer` encodes a
 * string as UTF-8 too, which keeps both environments on one contract and lets
 * `base64Decode` round-trip its output.
 *
 * @param data The data to encode.
 * @return The base64-encoded string.
 */
export function base64Encode(data: string | Uint8Array): string {
  if (isBrowser()) {
    const bytes =
      typeof data === 'string' ? new TextEncoder().encode(data) : data;
    let strData = '';
    for (let i = 0; i < bytes.length; i++) {
      strData += String.fromCharCode(bytes[i]);
    }
    // eslint-disable-next-line no-undef
    return window.btoa(strData);
  }

  return Buffer.from(data).toString('base64');
}

/**
 * Decodes the given base64 string to UTF-8 text.
 *
 * `window.atob` is byte-oriented: it returns a latin1 "binary string" with one
 * code unit per decoded byte, so a multi-byte UTF-8 sequence surfaces as
 * mojibake. Node's `Buffer` decodes the same bytes as UTF-8, so the browser
 * branch recovers the bytes from `atob` and decodes them explicitly. That keeps
 * both environments on the single contract `File.content` and
 * `materializeFiles` already assume.
 *
 * `ignoreBOM` keeps a leading byte order mark as `U+FEFF`, which is what
 * `Buffer` does. `TextDecoder` strips it by default, so a spreadsheet CSV
 * exported as UTF-8 with a BOM would otherwise lose a character.
 *
 * @param data The base64-encoded string.
 * @return The decoded UTF-8 string.
 */
export function base64Decode(data: string): string {
  if (isBrowser()) {
    // eslint-disable-next-line no-undef
    const binary = window.atob(data);
    const bytes = Uint8Array.from(binary, (char) => char.charCodeAt(0));
    return new TextDecoder('utf-8', {ignoreBOM: true}).decode(bytes);
  }

  return Buffer.from(data, 'base64').toString();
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
