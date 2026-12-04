/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {INTERNAL_STATE_PREFIX, isInternalStateKey, State} from '@google/adk';
import {
  PythonJsonDepthError,
  pythonJsonDumps,
  pythonJsonLoads,
  PythonJsonNumber,
  pythonJsonRawDecodeString,
  PythonJsonSyntaxError,
  type DecodedStringPrefix,
  type PythonJsonValue,
} from './python_json.js';
import {exceedsCodePoints, sliceCodePoints} from './python_strings.js';
import {type JsonValue} from './types.js';

const SENSITIVE_KEYS: ReadonlySet<string> = new Set([
  'client_secret',
  'access_token',
  'refresh_token',
  'id_token',
  'api_key',
  'additional_headers',
  'auth_code',
  'auth_response_uri',
  'code_verifier',
  'password',
  'private_key',
  'private_key_id',
  'proxy_authorization',
  'google_access_id',
  'sig',
  'signature',
  'token',
  'secret',
  'authorization',
  'x_api_key',
  'x_amz_credential',
  'x_amz_signature',
  'x_goog_credential',
  'x_goog_security_token',
  'x_goog_signature',
]);

function escapeRegExp(text: string): string {
  return text.replaceAll(/[.*+?^${}()|[\]\\]/g, String.raw`\$&`);
}

const SENSITIVE_TEXT_KEY_ALTERNATION = [...SENSITIVE_KEYS]
  .map((key) => escapeRegExp(key).replaceAll('_', '[-_]?'))
  .sort((a, b) => b.length - a.length)
  .join('|');

// Python's `\s` on `str`, which also matches U+001C–U+001F and U+0085.
const PY_SPACE_CHARS = String.raw`\s\x1c-\x1f\x85`;
const PY_SPACE = `[${PY_SPACE_CHARS}]`;

const ESCAPED_INTERNAL_STATE_PREFIX = escapeRegExp(INTERNAL_STATE_PREFIX);
const QUOTED_INTERNAL_OR_TEMP_KEY_SOURCE =
  `"(?:(?:app|user|temp):)?${ESCAPED_INTERNAL_STATE_PREFIX}[^"\\\\\\r\\n]*"|` +
  `'(?:(?:app|user|temp):)?${ESCAPED_INTERNAL_STATE_PREFIX}[^'\\\\\\r\\n]*'|` +
  String.raw`"temp:[^"\\\r\n]*"|'temp:[^'\\\r\n]*'`;
const UNQUOTED_STATE_KEY_CHAR_CLASS = 'A-Za-z0-9_./-';
const UNQUOTED_STATE_KEY_SUFFIX = `(?:[${UNQUOTED_STATE_KEY_CHAR_CLASS}]+(?::[${UNQUOTED_STATE_KEY_CHAR_CLASS}]+)+(?=${PY_SPACE}*=(?!=)${PY_SPACE}*(?:["'][^"'\\r\\n]|[^${PY_SPACE_CHARS},;}"'=])|:${PY_SPACE}+)|[${UNQUOTED_STATE_KEY_CHAR_CLASS}]+)`;
const INTERNAL_STATE_TEXT_KEY_SOURCE = `(?:(?:app|user|temp):)?${ESCAPED_INTERNAL_STATE_PREFIX}${UNQUOTED_STATE_KEY_SUFFIX}`;
const TEMP_STATE_TEXT_KEY_SOURCE = `temp:${UNQUOTED_STATE_KEY_SUFFIX}`;

const KEY_SEPARATOR_SOURCE = `${PY_SPACE}*[:=](?!${PY_SPACE}*(?:["']|'${PY_SPACE}*"|"${PY_SPACE}*')${PY_SPACE}*[,}\\]])${PY_SPACE}*`;
const QUOTED_VALUE_BRANCHES = `"(?:\\\\.|[^"\\\\])*"|'(?:\\\\.|[^'\\\\])*'|"(?:\\\\.|[^"\\\\\\r\\n])*|'(?:\\\\.|[^'\\\\\\r\\n])*`;

function optionallyQuotedKeySource(
  keyAlternatives: string,
  boundaryCharClass: string,
): string {
  return `(?:(?<![${boundaryCharClass}])["']?|(?<=[${boundaryCharClass}])["'])(?:${keyAlternatives})["']?`;
}

const SENSITIVE_TEXT_BRANCH_IDS = [
  'auth_response_uri',
  'internal_or_temp',
  'sensitive',
] as const;

type SensitiveTextBranchId = (typeof SENSITIVE_TEXT_BRANCH_IDS)[number];

function buildSensitiveTextKeyBranch(
  branchId: SensitiveTextBranchId,
  keyClause: string,
  unquotedValuePattern: string,
): string {
  return `(?<prefix_${branchId}>${keyClause}${KEY_SEPARATOR_SOURCE})(?<value_${branchId}>${QUOTED_VALUE_BRANCHES}|${unquotedValuePattern})`;
}

const UNQUOTED_VALUE_ALLOW_AMP = `[^${PY_SPACE_CHARS},;}"']+`;
const UNQUOTED_VALUE_NO_AMP = `[^${PY_SPACE_CHARS},;&}"']+`;
const AUTH_RESPONSE_URI_KEY_NAMES =
  '(?:(?:app|user|temp):)?auth[-_]?response[-_]?uri';
const AUTH_RESPONSE_URI_TERMINAL_KEY_LOOKBEHIND = `(?<=(?<![A-Za-z0-9_-])auth[-_]?response[-_]?uri["']?${KEY_SEPARATOR_SOURCE})`;
// Allow an unquoted outer sensitive/temp/internal value that contains an
// embedded `auth_response_uri` key-value pair to redact across `&` query
// parameters and quotes without widening ordinary `k=v&safe=1` pairs.
const UNQUOTED_AUTH_RESPONSE_URI_VALUE =
  `[^${PY_SPACE_CHARS},;&}"']*?(?<![A-Za-z0-9_-])${AUTH_RESPONSE_URI_KEY_NAMES}` +
  `${KEY_SEPARATOR_SOURCE}(?:${QUOTED_VALUE_BRANCHES}|${UNQUOTED_VALUE_ALLOW_AMP})`;

// Listed first in `COMBINED_SENSITIVE_TEXT_KEY_SOURCE` so unquoted OAuth
// callback URLs on `auth_response_uri` / `authResponseUri` redact across `&`
// query parameters rather than leaking `code=...` after `&`.
const AUTH_RESPONSE_URI_TEXT_KEY_SOURCE = buildSensitiveTextKeyBranch(
  'auth_response_uri',
  optionallyQuotedKeySource(AUTH_RESPONSE_URI_KEY_NAMES, 'A-Za-z0-9_-'),
  UNQUOTED_VALUE_ALLOW_AMP,
);

// Unlike adk-python's pattern: a quote may open the key right after a word
// character (`-H'x-api-key: v'`, `b'api_key=v'`); a separator directly followed
// by a closing quote is a JSON label (`"Token: ", ...`), not a key; a quoted
// value missing its closing quote runs to the end of the line; and an unquoted
// value stops at quotes, so it never eats a JSON string's closing quote.
// Unquoted internal/temp keys align their negative lookbehind with the full
// allowed key character class (`A-Za-z0-9_./-`) to avoid quadratic backtracking.
// Allow `&` inside unquoted `http(s)://` values for `temp:` and
// `__adk_internal_` keys so query params redact without widening `k=v&safe=1`.
const INTERNAL_OR_TEMP_TEXT_KEY_SOURCE = buildSensitiveTextKeyBranch(
  'internal_or_temp',
  `(?:${QUOTED_INTERNAL_OR_TEMP_KEY_SOURCE}|${optionallyQuotedKeySource(
    `${TEMP_STATE_TEXT_KEY_SOURCE}|${INTERNAL_STATE_TEXT_KEY_SOURCE}`,
    UNQUOTED_STATE_KEY_CHAR_CLASS,
  )})`,
  `https?://${UNQUOTED_VALUE_ALLOW_AMP}|${AUTH_RESPONSE_URI_TERMINAL_KEY_LOOKBEHIND}${UNQUOTED_VALUE_ALLOW_AMP}|${UNQUOTED_AUTH_RESPONSE_URI_VALUE}|${UNQUOTED_VALUE_NO_AMP}`,
);

const SENSITIVE_TEXT_KEY_SOURCE = buildSensitiveTextKeyBranch(
  'sensitive',
  optionallyQuotedKeySource(
    `(?:(?:app|user):)?(?:${SENSITIVE_TEXT_KEY_ALTERNATION})`,
    'A-Za-z0-9_-',
  ),
  `${UNQUOTED_AUTH_RESPONSE_URI_VALUE}|${UNQUOTED_VALUE_NO_AMP}`,
);

// Combine into one left-to-right alternation so an outer sensitive key
// consumes its full quoted or container value before inner text is scanned.
const COMBINED_SENSITIVE_TEXT_KEY_SOURCE = [
  AUTH_RESPONSE_URI_TEXT_KEY_SOURCE,
  INTERNAL_OR_TEMP_TEXT_KEY_SOURCE,
  SENSITIVE_TEXT_KEY_SOURCE,
].join('|');

const AUTH_HEADER_SOURCE = String.raw`(?<prefix>\b(?:authorization|proxy-authorization|x-api-key|api-key)[ \t]*:[ \t]*)[^\r\n]*`;
const BEARER_TOKEN_SOURCE = String.raw`(?<prefix>\bbearer${PY_SPACE}+)(?!of(?:${PY_SPACE}|$))[^${PY_SPACE_CHARS},;"'}]+`;
const BASIC_TOKEN_SOURCE = String.raw`(?<prefix>\bbasic${PY_SPACE}+)(?<value>[A-Za-z0-9+/]+={0,2})(?![A-Za-z0-9+/=])`;

const MAX_BASIC_AUTH_TOKEN_CHARS = 16 * 1024;
const MIN_CONTAINER_LOOKAHEAD_CHARS = 4096;
const ASCII_HEX = /^[0-9a-fA-F]+$/;

// Bounds that keep one sanitizer call from pinning the event loop or recursing
// without end; see the adk-python constants of the same names.
export const MAX_SANITIZE_DEPTH = 50;
export const MAX_SANITIZE_NODES = 100_000;
export const MAX_JSON_INSPECT_CHARS = 4_000_000;
const MAX_JSON_NESTING_DEPTH = 1000;

const REDACTED = '[REDACTED]';
const TRUNCATED_SUFFIX = '...[TRUNCATED]';
const UNPARSEABLE = '[UNPARSEABLE_JSON_BLOB]';
const UNSUPPORTED_OBJECT = '[UNSUPPORTED_OBJECT]';
const BUDGET_EXCEEDED = '[SANITIZE_BUDGET_EXCEEDED]';
export const MAX_DEPTH_EXCEEDED = '[MAX_DEPTH_EXCEEDED]';
export const CIRCULAR_REFERENCE = '[CIRCULAR_REFERENCE]';
const REDACTED_SENSITIVE_TEXT = '[REDACTED_SENSITIVE_TEXT]';

interface Budget {
  remaining: number;
}

type Sanitized = [value: PythonJsonValue, isTruncated: boolean];
type Normalized = [value: JsonValue, isTruncated: boolean];

/**
 * A JSON-native value, and whether anything was redacted, replaced or cut on
 * the way.
 */
export interface SanitizedValue {
  value: JsonValue;
  isTruncated: boolean;
}

// Length bounds count code points, like Python's `len`.
function truncateText(text: string, maxLen: number): string {
  return sliceCodePoints(text, maxLen) + TRUNCATED_SUFFIX;
}

export function isSensitiveKey(key: string): boolean {
  if (isInternalStateKey(key)) {
    return true;
  }
  let normalized = key
    .replaceAll(/([a-z0-9])([A-Z])/g, '$1_$2')
    .replaceAll(/([A-Z])([A-Z][a-z])/g, '$1_$2')
    .toLowerCase()
    .replaceAll('-', '_');
  if (normalized.startsWith(State.TEMP_PREFIX)) {
    return true;
  }
  if (normalized.startsWith(State.APP_PREFIX)) {
    normalized = normalized.slice(State.APP_PREFIX.length);
  } else if (normalized.startsWith(State.USER_PREFIX)) {
    normalized = normalized.slice(State.USER_PREFIX.length);
  }
  return SENSITIVE_KEYS.has(normalized);
}

function defineKey<T extends PythonJsonValue>(
  target: Record<string, T>,
  key: string,
  value: T,
): void {
  Object.defineProperty(target, key, {
    value,
    enumerable: true,
    writable: true,
    configurable: true,
  });
}

/**
 * Reads a property without invoking getters or Proxy-free accessor code: own
 * and inherited data properties only. Returns undefined on any failure (port of
 * `_safe_getattr`).
 */
export function safeGet(obj: unknown, name: string): unknown {
  try {
    let current: unknown = obj;
    while (
      current !== null &&
      (typeof current === 'object' || typeof current === 'function')
    ) {
      const descriptor = Object.getOwnPropertyDescriptor(current, name);
      if (descriptor !== undefined) {
        return 'value' in descriptor ? descriptor.value : undefined;
      }
      current = Object.getPrototypeOf(current);
    }
    return undefined;
  } catch {
    return undefined;
  }
}

/**
 * Returns an enum-like value's label, else `unknown` (port of `_enum_label`).
 */
export function enumLabel(value: unknown): string {
  if (value === null || value === undefined) {
    return 'unknown';
  }
  if (typeof value === 'string') {
    return value === '' ? 'unknown' : value;
  }
  if (
    typeof value === 'number' ||
    typeof value === 'boolean' ||
    typeof value === 'bigint'
  ) {
    return String(value);
  }
  return 'unknown';
}

/**
 * Python `str.isspace()`, which adds U+001C–U+001F and U+0085 to `\s`, or the
 * BOM.
 */
function isPythonSpaceOrBom(char: string): boolean {
  const code = char.charCodeAt(0);
  return /\s/.test(char) || (code >= 0x1c && code <= 0x1f) || code === 0x85;
}

/**
 * Strips BOMs and all Unicode whitespace from the start of a string in one
 * linear scan.
 */
export function stripBomWs(value: string): string {
  let index = 0;
  while (index < value.length && isPythonSpaceOrBom(value.charAt(index))) {
    index += 1;
  }
  return index === 0 ? value : value.slice(index);
}

function jsonNestingExceedsLimit(value: string): boolean {
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (const char of value) {
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (char === '\\') {
        escaped = true;
      } else if (char === '"') {
        inString = false;
      }
      continue;
    }
    if (char === '"') {
      inString = true;
    } else if (char === '[' || char === '{') {
      depth += 1;
      if (depth > MAX_JSON_NESTING_DEPTH) {
        return true;
      }
    } else if (char === ']' || char === '}') {
      depth -= 1;
    }
  }
  return false;
}

function isHexDigits(chars: ReadonlyArray<string>): boolean {
  return ASCII_HEX.test(chars.join(''));
}

/**
 * Decodes nested ASCII (and Unicode whitespace) `\u`, `\x` and percent escapes
 * in O(n), for credential detection only.
 */
export function canonicalizeCommonAsciiEscapes(text: string): string {
  const output: Array<string> = [];
  for (const char of text) {
    output.push(char);
    for (;;) {
      const length = output.length;
      let escapeStart = -1;
      let digits: ReadonlyArray<string> = [];
      let percent = false;
      if (
        length >= 6 &&
        output[length - 6] === '\\' &&
        (output[length - 5] === 'u' || output[length - 5] === 'U') &&
        isHexDigits(output.slice(-4))
      ) {
        escapeStart = length - 6;
        digits = output.slice(-4);
      } else if (
        length >= 4 &&
        output[length - 4] === '\\' &&
        (output[length - 3] === 'x' || output[length - 3] === 'X') &&
        isHexDigits(output.slice(-2))
      ) {
        escapeStart = length - 4;
        digits = output.slice(-2);
      } else if (
        length >= 3 &&
        output[length - 3] === '%' &&
        isHexDigits(output.slice(-2))
      ) {
        escapeStart = length - 3;
        digits = output.slice(-2);
        percent = true;
      }
      if (escapeStart < 0) {
        break;
      }
      const decoded = Number.parseInt(digits.join(''), 16);
      // Unicode whitespace such as U+00A0 can stand in for the spaces around a
      // key's `:` or `=`; a percent escape above 0x7f is a UTF-8 byte instead.
      if (
        decoded > 0x7f &&
        (percent || !isPythonSpaceOrBom(String.fromCharCode(decoded)))
      ) {
        break;
      }
      output.length = escapeStart;
      output.push(String.fromCharCode(decoded));
    }
  }
  return output.join('');
}

interface RedactionGroups {
  prefix: string;
  value: string;
}

/**
 * The `prefix` and `value` named groups from a `String#replaceAll` callback's
 * trailing groups argument.
 */
function groupsOf(args: ReadonlyArray<unknown>): RedactionGroups {
  const last = args.at(-1);
  if (typeof last !== 'object' || last === null) {
    return {prefix: '', value: ''};
  }
  const prefix = safeGet(last, 'prefix');
  const value = safeGet(last, 'value');
  return {
    prefix: typeof prefix === 'string' ? prefix : '',
    value: typeof value === 'string' ? value : '',
  };
}

/**
 * Python `base64.b64decode(encoded, validate=True)`: throws on bad alphabet or
 * padding.
 */
function strictBase64Decode(encoded: string): Buffer {
  if (encoded.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(encoded)) {
    throw new RangeError('Incorrect padding');
  }
  return Buffer.from(encoded, 'base64');
}

interface PatternRedaction {
  text: string;
  changed: boolean;
}

/**
 * Finds the end index of a balanced `{...}` or `[...]` container value
 * starting at `start`, failing closed to end-of-line (or end-of-text when an
 * incomplete multi-line container crosses a line break, a quoted string
 * contains a raw line break, or `budget` runs out) if unbalanced.
 */
function scanBalancedContainerEnd(
  text: string,
  start: number,
  budget: Budget,
): number {
  const stack: Array<'}' | ']'> = [];
  let inQuote: '"' | "'" | null = null;
  let escaped = false;
  let firstNewline = -1;

  for (let i = start; i < text.length; i += 1) {
    if (budget.remaining <= 0) {
      return text.length;
    }
    budget.remaining -= 1;
    const ch = text.charAt(i);
    if (ch === '\r' || ch === '\n') {
      if (firstNewline === -1) {
        firstNewline = i;
      }
      if (inQuote !== null) {
        return text.length;
      }
      continue;
    }
    if (inQuote !== null) {
      if (escaped) {
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === inQuote) {
        inQuote = null;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      inQuote = ch;
    } else if (ch === '{') {
      stack.push('}');
    } else if (ch === '[') {
      stack.push(']');
    } else if (ch === '}' || ch === ']') {
      if (stack.pop() !== ch) {
        break;
      }
      if (stack.length === 0) {
        return i + 1;
      }
    }
  }

  if (firstNewline === -1) {
    return text.length;
  }
  const firstLineTail = text.slice(start + 1, firstNewline).trimEnd();
  if (
    firstLineTail === '' ||
    firstLineTail.endsWith('{') ||
    firstLineTail.endsWith('[') ||
    firstLineTail.endsWith(',') ||
    firstLineTail.endsWith(':')
  ) {
    return text.length;
  }
  // Only inspect the immediately following line for a structural continuation
  // delimiter (`,`, `:`, `}`, or `]`); stopping at a blank line avoids
  // scanning across paragraph breaks into unrelated subsequent text.
  let cursor =
    text.charAt(firstNewline) === '\r' && text.charAt(firstNewline + 1) === '\n'
      ? firstNewline + 2
      : firstNewline + 1;
  while (
    cursor < text.length &&
    (text.charAt(cursor) === ' ' || text.charAt(cursor) === '\t')
  ) {
    cursor += 1;
  }
  const nextLineChar = text.charAt(cursor);
  if (
    nextLineChar === ',' ||
    nextLineChar === ':' ||
    ((nextLineChar === '}' || nextLineChar === ']') && stack.length > 0)
  ) {
    return text.length;
  }
  return firstNewline;
}

interface KeyValueMatchGroups extends RedactionGroups {
  branchId: SensitiveTextBranchId | null;
}

function extractKeyValueGroups(
  groups: Record<string, string> | undefined,
): KeyValueMatchGroups {
  if (groups === undefined) {
    return {branchId: null, prefix: '', value: ''};
  }
  for (const branchId of SENSITIVE_TEXT_BRANCH_IDS) {
    const prefix = groups[`prefix_${branchId}`];
    if (prefix !== undefined) {
      return {
        branchId,
        prefix,
        value: groups[`value_${branchId}`] ?? '',
      };
    }
  }
  return {branchId: null, prefix: '', value: ''};
}

function sanitizeQuotedInternalPrefix(
  prefix: string,
  branchId: SensitiveTextBranchId | null,
): string {
  if (branchId !== 'internal_or_temp') {
    return prefix;
  }
  const openQuote = prefix.charAt(0);
  if (openQuote !== '"' && openQuote !== "'") {
    return prefix;
  }
  const closeQuoteIndex = prefix.indexOf(openQuote, 1);
  if (closeQuoteIndex === -1) {
    return prefix;
  }
  const innerKey = prefix.slice(1, closeQuoteIndex);
  // Only run `AUTH_RESPONSE_URI_TEXT_KEY_SOURCE` on the quoted key body so
  // embedded `auth_response_uri=...` values redact without mutating benign
  // quoted key names such as `"temp:a=b"`.
  const sanitizedInner = redactKeyValueMatches(
    innerKey,
    AUTH_RESPONSE_URI_TEXT_KEY_SOURCE,
  );
  if (sanitizedInner === innerKey) {
    return prefix;
  }
  return `${openQuote}${sanitizedInner}${prefix.slice(closeQuoteIndex)}`;
}

const QUOTED_VALUE_STICKY_PATTERN = new RegExp(QUOTED_VALUE_BRANCHES, 'y');

function countBackslashesAt(text: string, startIndex: number): number {
  let count = 0;
  while (
    startIndex + count < text.length &&
    text.charAt(startIndex + count) === '\\'
  ) {
    count += 1;
  }
  return count;
}

function countTrailingBackslashes(value: string): number {
  let count = 0;
  for (let i = value.length - 1; i >= 0 && value.charAt(i) === '\\'; i -= 1) {
    count += 1;
  }
  return count;
}

function scanEscapedQuotedEnd(text: string, quotePos: number): number {
  const quoteChar = text.charAt(quotePos);
  let pos = quotePos + 1;
  while (pos < text.length) {
    const ch = text.charAt(pos);
    if (ch === '\r' || ch === '\n') {
      return pos;
    }
    if (ch === '\\') {
      const bsCount = countBackslashesAt(text, pos);
      const afterBs = text.charAt(pos + bsCount);
      if (afterBs === quoteChar) {
        if (bsCount % 2 === 0) {
          // Even backslashes leave the quote unescaped (e.g. closing an outer string).
          return pos + bsCount;
        }
        if (bsCount % 4 === 1) {
          // Matching escaped-quote closing delimiter (`\"` or `\\\\\"`).
          return pos + bsCount + 1;
        }
        // `\\\"` (3 mod 4 backslashes) is an escaped quote inside the value.
        pos += bsCount + 1;
        continue;
      }
      pos += bsCount;
      continue;
    }
    if (ch === quoteChar) {
      return pos;
    }
    pos += 1;
  }
  return text.length;
}

function isClosingQuoteDelimiter(
  text: string,
  quotePos: number,
  skipLeadingWhitespace: boolean,
  allowOppositeQuote = true,
): boolean {
  let pos = quotePos + 1;
  if (pos >= text.length) {
    return true;
  }
  const nextChar = text.charAt(pos);
  if (!skipLeadingWhitespace && isPythonSpaceOrBom(nextChar)) {
    return true;
  }
  if (skipLeadingWhitespace) {
    while (pos < text.length && isPythonSpaceOrBom(text.charAt(pos))) {
      pos += 1;
    }
    if (pos >= text.length) {
      return true;
    }
  }
  const quoteChar = text.charAt(quotePos);
  const delimiter = text.charAt(pos);
  if (
    allowOppositeQuote &&
    ((quoteChar === "'" && delimiter === '"') ||
      (quoteChar === '"' && delimiter === "'")) &&
    isClosingQuoteDelimiter(text, pos, true, false)
  ) {
    return true;
  }
  return '},];:)'.includes(delimiter);
}

function extendRedactionTail(
  text: string,
  startIndex: number,
  lookaheadBudget: Budget,
  skipLeadingWhitespaceOnQuote: boolean,
): number {
  const nextChar = text.charAt(startIndex);
  if (nextChar === '{' || nextChar === '[') {
    return scanBalancedContainerEnd(text, startIndex, lookaheadBudget);
  }
  if (nextChar === '\\') {
    const bsCount = countBackslashesAt(text, startIndex);
    const afterBs = text.charAt(startIndex + bsCount);
    if (bsCount % 2 === 1 && (afterBs === '"' || afterBs === "'")) {
      return scanEscapedQuotedEnd(text, startIndex + bsCount);
    }
    return -1;
  }
  if (
    (nextChar === '"' || nextChar === "'") &&
    !isClosingQuoteDelimiter(text, startIndex, skipLeadingWhitespaceOnQuote)
  ) {
    QUOTED_VALUE_STICKY_PATTERN.lastIndex = startIndex;
    const quotedMatch = QUOTED_VALUE_STICKY_PATTERN.exec(text);
    if (quotedMatch !== null) {
      return startIndex + quotedMatch[0].length;
    }
  }
  return -1;
}

function findEmbeddedContainerStart(value: string, valueStart: number): number {
  const braceIndex = value.indexOf('{');
  const bracketIndex = value.indexOf('[');
  let containerRelStart = -1;
  if (braceIndex !== -1 && bracketIndex !== -1) {
    containerRelStart = Math.min(braceIndex, bracketIndex);
  } else {
    containerRelStart = braceIndex !== -1 ? braceIndex : bracketIndex;
  }
  if (containerRelStart <= 0) {
    return -1;
  }
  const singleQuoteIndex = value.indexOf("'");
  const doubleQuoteIndex = value.indexOf('"');
  if (
    (singleQuoteIndex !== -1 && singleQuoteIndex < containerRelStart) ||
    (doubleQuoteIndex !== -1 && doubleQuoteIndex < containerRelStart)
  ) {
    return -1;
  }
  let pos = containerRelStart - 1;
  while (pos >= 0 && isPythonSpaceOrBom(value.charAt(pos))) {
    pos -= 1;
  }
  if (pos <= 0) {
    return -1;
  }
  const sep = value.charAt(pos);
  if (sep !== ':' && (sep !== '=' || value.charAt(pos - 1) === '=')) {
    return -1;
  }
  const beforeDelimiter = value.slice(0, pos);
  if (beforeDelimiter.includes('://') || beforeDelimiter.includes('?')) {
    return -1;
  }
  return valueStart + containerRelStart;
}

// Treat a trailing single `=` (or `:`) as a possible nested key delimiter and
// fail closed across the following same-line value: single-`=` base64 padding
// (e.g. `YWJjZGU=`) cannot be reliably distinguished lexically from a key name
// like `authKey=`, whereas `==` cannot begin a nested key-value pair.
function hasUnquotedNestedDelimiter(value: string): boolean {
  return (
    !value.startsWith('"') &&
    !value.startsWith("'") &&
    !value.includes('"') &&
    !value.includes("'") &&
    !value.includes('://') &&
    !value.includes('?') &&
    (value.endsWith(':') || (value.endsWith('=') && !value.endsWith('==')))
  );
}

function redactKeyValueMatches(
  text: string,
  source: string = COMBINED_SENSITIVE_TEXT_KEY_SOURCE,
): string {
  const pattern = new RegExp(source, 'gi');
  const lookaheadBudget: Budget = {
    remaining: Math.max(MIN_CONTAINER_LOOKAHEAD_CHARS, text.length * 2),
  };
  let result = '';
  let lastIndex = 0;
  let match = pattern.exec(text);
  while (match !== null) {
    const {branchId, prefix, value} = extractKeyValueGroups(match.groups);
    const sanitizedPrefix = sanitizeQuotedInternalPrefix(prefix, branchId);
    const valueStart = match.index + prefix.length;
    const firstChar = text.charAt(valueStart);
    const matchEnd = match.index + match[0].length;
    let extendedEnd = -1;

    if (
      (firstChar === '{' || firstChar === '[') &&
      !text.startsWith(REDACTED, valueStart)
    ) {
      extendedEnd = scanBalancedContainerEnd(text, valueStart, lookaheadBudget);
    } else if (text.startsWith(REDACTED, valueStart)) {
      extendedEnd = extendRedactionTail(
        text,
        valueStart + REDACTED.length,
        lookaheadBudget,
        false,
      );
      if (extendedEnd === -1 && value === REDACTED) {
        if (sanitizedPrefix !== prefix) {
          result +=
            text.slice(lastIndex, match.index) + sanitizedPrefix + REDACTED;
          lastIndex = matchEnd;
        }
        match = pattern.exec(text);
        continue;
      }
    } else {
      const embeddedContainerStart = findEmbeddedContainerStart(
        value,
        valueStart,
      );
      if (embeddedContainerStart !== -1) {
        const containerEnd = scanBalancedContainerEnd(
          text,
          embeddedContainerStart,
          lookaheadBudget,
        );
        if (containerEnd > matchEnd) {
          extendedEnd = containerEnd;
        }
      } else if (hasUnquotedNestedDelimiter(value)) {
        let cursor = matchEnd;
        while (cursor < text.length) {
          const ch = text.charAt(cursor);
          if (ch === '\r' || ch === '\n' || !isPythonSpaceOrBom(ch)) {
            break;
          }
          cursor += 1;
        }
        const tailEnd = extendRedactionTail(
          text,
          cursor,
          lookaheadBudget,
          true,
        );
        if (tailEnd > matchEnd) {
          extendedEnd = tailEnd;
        }
      }
      if (extendedEnd === -1) {
        const nextAfterMatch = text.charAt(matchEnd);
        if (
          (nextAfterMatch === '"' || nextAfterMatch === "'") &&
          countTrailingBackslashes(value) % 2 === 1
        ) {
          extendedEnd = scanEscapedQuotedEnd(text, matchEnd);
        }
      }
    }

    if (extendedEnd !== -1) {
      result += text.slice(lastIndex, match.index) + sanitizedPrefix + REDACTED;
      lastIndex = extendedEnd;
      pattern.lastIndex = extendedEnd;
      match = pattern.exec(text);
      continue;
    }

    const quote =
      value.startsWith('"') || value.startsWith("'") ? value.charAt(0) : '';
    result +=
      text.slice(lastIndex, match.index) +
      sanitizedPrefix +
      `${quote}${REDACTED}${quote}`;
    lastIndex = matchEnd;
    match = pattern.exec(text);
  }
  return lastIndex === 0 ? text : result + text.slice(lastIndex);
}

function redactSensitivePatterns(text: string): PatternRedaction {
  let sanitized = text
    .replaceAll(
      new RegExp(AUTH_HEADER_SOURCE, 'gim'),
      (...args: Array<unknown>) => `${groupsOf(args).prefix}${REDACTED}`,
    )
    .replaceAll(
      new RegExp(BEARER_TOKEN_SOURCE, 'gi'),
      (...args: Array<unknown>) => `${groupsOf(args).prefix}${REDACTED}`,
    )
    .replaceAll(
      new RegExp(BASIC_TOKEN_SOURCE, 'gi'),
      (match: string, ...args: Array<unknown>) => {
        const {prefix, value: encoded} = groupsOf(args);
        if (encoded.length > MAX_BASIC_AUTH_TOKEN_CHARS) {
          return `${prefix}${REDACTED}`;
        }
        let decoded: Buffer;
        try {
          decoded = strictBase64Decode(encoded);
        } catch {
          return match;
        }
        if (!encoded.includes('=') && !decoded.includes(0x3a)) {
          return match;
        }
        return `${prefix}${REDACTED}`;
      },
    );
  sanitized = redactKeyValueMatches(sanitized);
  return {text: sanitized, changed: sanitized !== text};
}

export function containsSensitiveTextMarker(text: string): boolean {
  if (redactSensitivePatterns(text).changed) {
    return true;
  }
  const canonical = canonicalizeCommonAsciiEscapes(text);
  return canonical !== text && redactSensitivePatterns(canonical).changed;
}

function parsesAsJson(text: string): boolean {
  try {
    pythonJsonLoads(text);
    return true;
  } catch {
    return false;
  }
}

/** Sanitized text, and whether anything was redacted, replaced or cut. */
export interface SanitizedText {
  text: string;
  isTruncated: boolean;
}

/**
 * Redacts bounded credential material embedded in diagnostic text, preserving
 * ordinary prose byte-for-byte (port of `_sanitize_sensitive_text`).
 */
export function sanitizeSensitiveText({
  text,
  maxLen,
}: {
  text: string;
  maxLen: number;
}): SanitizedText {
  let source = text;
  let lengthTruncated = false;
  if (exceedsCodePoints(source, MAX_JSON_INSPECT_CHARS)) {
    if (maxLen === -1 || maxLen > MAX_JSON_INSPECT_CHARS) {
      return {text: REDACTED_SENSITIVE_TEXT, isTruncated: true};
    }
    source = sliceCodePoints(source, maxLen);
    lengthTruncated = true;
  }

  let sanitized = source;
  const stripped = stripBomWs(source);
  if (
    (stripped.startsWith('{') ||
      stripped.startsWith('[') ||
      stripped.startsWith('"')) &&
    parsesAsJson(stripped)
  ) {
    const [structured] = truncateNode(source, -1, new Set(), 0, {
      remaining: MAX_SANITIZE_NODES,
    });
    sanitized =
      typeof structured === 'string' ? structured : pythonJsonDumps(structured);
  }

  let changed = sanitized !== source;
  const patterns = redactSensitivePatterns(sanitized);
  sanitized = patterns.text;
  changed ||= patterns.changed;

  const canonical = canonicalizeCommonAsciiEscapes(sanitized);
  if (canonical !== sanitized && containsSensitiveTextMarker(canonical)) {
    return {text: REDACTED_SENSITIVE_TEXT, isTruncated: true};
  }

  if (exceedsCodePoints(sanitized, maxLen)) {
    sanitized = truncateText(sanitized, maxLen);
    lengthTruncated = true;
  }
  return {text: sanitized, isTruncated: changed || lengthTruncated};
}

type BlobResult = [text: string, changed: boolean, truncated: boolean];

const UNPARSEABLE_RESULT: BlobResult = [UNPARSEABLE, true, true];

/**
 * Whether an unterminated string literal could still encode a container or a
 * nested layer anywhere after its opening quote, so it fails closed.
 */
function mayHideContainer(fromQuote: string): boolean {
  const rest = fromQuote.slice(1);
  return (
    rest.includes('{') ||
    rest.includes('[') ||
    rest.includes('\\') ||
    stripBomWs(rest).startsWith('"')
  );
}

/**
 * Sanitizes a decoded string layer; null means the whole value fails closed.
 */
function sanitizeDecodedLayer(
  decoded: string,
  seen: Set<unknown>,
  depth: number,
  maxLen: number,
  budget: Budget,
): BlobResult | null {
  const inner = stripBomWs(decoded);
  if (inner.startsWith('{') || inner.startsWith('[') || inner.startsWith('"')) {
    return sanitizeJsonBlob(decoded, seen, depth, maxLen, budget);
  }
  const result = sanitizeFreeText(decoded, seen, depth, maxLen, budget);
  return result[1] && result[0] === UNPARSEABLE ? null : result;
}

/**
 * Port of `_sanitize_free_text`: walks every quoted fragment in prose through
 * the blob sanitizer. Sibling fragments share one depth; only a decoded layer
 * goes one level deeper.
 */
function sanitizeFreeText(
  text: string,
  seen: Set<unknown>,
  depth: number,
  maxLen: number,
  budget: Budget,
): BlobResult {
  if (text.includes('{') || text.includes('[')) {
    return UNPARSEABLE_RESULT;
  }
  let out = '';
  let rest = text;
  let changed = false;
  let truncated = false;
  for (;;) {
    const quoteIndex = rest.indexOf('"');
    if (quoteIndex === -1) {
      out += rest;
      break;
    }
    const gap = rest.slice(0, quoteIndex);
    if (gap.includes('\\')) {
      return UNPARSEABLE_RESULT;
    }
    budget.remaining -= 1;
    if (budget.remaining < 0 || depth + 1 >= MAX_SANITIZE_DEPTH) {
      return UNPARSEABLE_RESULT;
    }
    const fromQuote = rest.slice(quoteIndex);
    let literal: DecodedStringPrefix;
    try {
      literal = pythonJsonRawDecodeString(fromQuote);
    } catch {
      if (mayHideContainer(fromQuote)) {
        return UNPARSEABLE_RESULT;
      }
      out += rest;
      break;
    }
    const layer = sanitizeDecodedLayer(
      literal.value,
      seen,
      depth + 1,
      maxLen,
      budget,
    );
    if (layer === null) {
      return UNPARSEABLE_RESULT;
    }
    const [sanitized, layerChanged, layerTruncated] = layer;
    out +=
      gap +
      (layerChanged
        ? pythonJsonDumps(sanitized)
        : fromQuote.slice(0, literal.end));
    changed ||= layerChanged;
    truncated ||= layerTruncated;
    rest = fromQuote.slice(literal.end);
  }
  return changed ? [out, true, truncated] : [text, false, false];
}

/**
 * Redacts sensitive keys inside a JSON-encoded string blob, decoding first so
 * escaped keys and nested string layers cannot hide credentials (port of
 * `_sanitize_json_blob`).
 */
function sanitizeJsonBlob(
  value: string,
  seen: Set<unknown>,
  depth: number,
  maxLen: number,
  budget: Budget,
): BlobResult {
  const stripped = stripBomWs(value);
  const inspectLimit =
    maxLen === -1
      ? MAX_JSON_INSPECT_CHARS
      : Math.min(maxLen, MAX_JSON_INSPECT_CHARS);

  if (stripped.startsWith('"')) {
    if (depth >= MAX_SANITIZE_DEPTH) {
      return UNPARSEABLE_RESULT;
    }
    if (exceedsCodePoints(stripped, inspectLimit)) {
      const emitted =
        maxLen === -1 ? stripped : sliceCodePoints(stripped, maxLen);
      if (
        emitted.includes('{') ||
        emitted.includes('[') ||
        emitted.includes('\\')
      ) {
        return UNPARSEABLE_RESULT;
      }
      return [value, false, false];
    }
    let decoded: PythonJsonValue;
    let end = stripped.length;
    let suffix = '';
    try {
      decoded = pythonJsonLoads(stripped).value;
    } catch (error) {
      if (!(error instanceof PythonJsonSyntaxError)) {
        return UNPARSEABLE_RESULT;
      }
      try {
        const leading = pythonJsonRawDecodeString(stripped);
        decoded = leading.value;
        end = leading.end;
      } catch {
        return mayHideContainer(stripped)
          ? UNPARSEABLE_RESULT
          : [value, false, false];
      }
      suffix = stripped.slice(end);
    }
    if (typeof decoded !== 'string') {
      return [value, false, false];
    }
    if (
      suffix.includes('{') ||
      suffix.includes('[') ||
      stripBomWs(suffix).startsWith('\\')
    ) {
      return UNPARSEABLE_RESULT;
    }
    const [suffixSanitized, suffixChanged, suffixTruncated] = sanitizeFreeText(
      suffix,
      seen,
      depth,
      maxLen,
      budget,
    );
    if (suffixChanged && suffixSanitized === UNPARSEABLE) {
      return UNPARSEABLE_RESULT;
    }
    const layer = sanitizeDecodedLayer(
      decoded,
      seen,
      depth + 1,
      maxLen,
      budget,
    );
    if (layer === null) {
      return UNPARSEABLE_RESULT;
    }
    const [prefixSanitized, prefixChanged, prefixTruncated] = layer;
    if (!prefixChanged && !suffixChanged) {
      return [value, false, false];
    }
    const prefixText = prefixChanged
      ? pythonJsonDumps(prefixSanitized)
      : stripped.slice(0, end);
    const suffixText = suffixChanged ? suffixSanitized : suffix;
    return [prefixText + suffixText, true, prefixTruncated || suffixTruncated];
  }

  if (!stripped.startsWith('{') && !stripped.startsWith('[')) {
    return [value, false, false];
  }
  if (
    exceedsCodePoints(stripped, inspectLimit) ||
    jsonNestingExceedsLimit(stripped)
  ) {
    return UNPARSEABLE_RESULT;
  }
  try {
    const {value: parsed, sawDuplicateKey} = pythonJsonLoads(stripped);
    if (typeof parsed !== 'object' || parsed === null) {
      return [value, false, false];
    }
    const [sanitized, nestedTruncated] = truncateNode(
      parsed,
      -1,
      seen,
      depth + 1,
      budget,
    );
    if (!sawDuplicateKey && !nestedTruncated && jsonEqual(sanitized, parsed)) {
      return [value, false, false];
    }
    return [pythonJsonDumps(sanitized), true, nestedTruncated];
  } catch (error) {
    if (
      error instanceof PythonJsonSyntaxError ||
      error instanceof PythonJsonDepthError ||
      error instanceof RangeError
    ) {
      return UNPARSEABLE_RESULT;
    }
    throw error;
  }
}

function jsonEqual(a: PythonJsonValue, b: PythonJsonValue): boolean {
  if (a === b) {
    return true;
  }
  if (typeof a === 'number' && typeof b === 'number') {
    return Number.isNaN(a) && Number.isNaN(b);
  }
  if (a instanceof PythonJsonNumber || b instanceof PythonJsonNumber) {
    return (
      a instanceof PythonJsonNumber &&
      b instanceof PythonJsonNumber &&
      a.text === b.text
    );
  }
  if (Array.isArray(a) || Array.isArray(b)) {
    return (
      Array.isArray(a) &&
      Array.isArray(b) &&
      a.length === b.length &&
      a.every((item, index) => jsonEqual(item, b[index] ?? null))
    );
  }
  if (
    typeof a !== 'object' ||
    typeof b !== 'object' ||
    a === null ||
    b === null
  ) {
    return false;
  }
  const keysA = Object.keys(a);
  const keysB = Object.keys(b);
  return (
    keysA.length === keysB.length &&
    keysA.every(
      (key) =>
        Object.hasOwn(b, key) && jsonEqual(a[key] ?? null, b[key] ?? null),
    )
  );
}

export function isPlainObject(value: object): boolean {
  const prototype: unknown = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

export function objectTag(value: object): string {
  return Object.prototype.toString.call(value);
}

export function isBytes(value: object): value is Uint8Array | ArrayBuffer {
  return (
    value instanceof Uint8Array ||
    value instanceof ArrayBuffer ||
    objectTag(value) === '[object ArrayBuffer]'
  );
}

function bigintToJson(value: bigint): JsonValue {
  const asNumber = Number(value);
  return Number.isSafeInteger(asNumber) ? asNumber : value.toString();
}

interface OwnEntry {
  key: string;
  value: unknown;
  accessor: boolean;
}

function* iterateOwnEntries(obj: object): Generator<OwnEntry> {
  for (const key of Reflect.ownKeys(obj)) {
    if (typeof key !== 'string') {
      continue;
    }
    const descriptor = Object.getOwnPropertyDescriptor(obj, key);
    if (descriptor?.enumerable !== true) {
      continue;
    }
    yield 'value' in descriptor
      ? {key, value: descriptor.value, accessor: false}
      : {key, value: undefined, accessor: true};
  }
}

/**
 * Own enumerable string-keyed properties, read through descriptors so no getter
 * runs. Stops after `maxEntries`, so a huge object costs no more than the
 * caller's budget.
 */
export function ownEntries(
  obj: object,
  maxEntries = Number.POSITIVE_INFINITY,
): Array<OwnEntry> {
  const entries: Array<OwnEntry> = [];
  if (maxEntries <= 0) {
    return entries;
  }
  for (const entry of iterateOwnEntries(obj)) {
    entries.push(entry);
    if (entries.length >= maxEntries) {
      break;
    }
  }
  return entries;
}

function mapKeyToJson(key: unknown): string | null {
  if (typeof key === 'string') {
    return key;
  }
  if (key === true) {
    return 'true';
  }
  if (key === false) {
    return 'false';
  }
  if (key === null || key === undefined) {
    return 'null';
  }
  if (typeof key === 'number') {
    return pythonJsonDumps(key);
  }
  if (typeof key === 'bigint') {
    return key.toString();
  }
  return null;
}

function allocateCollisionKey(
  target: Record<string, PythonJsonValue>,
  key: string,
  counter: {value: number},
): string {
  counter.value += 1;
  let candidate = `[KEY_COLLISION_${counter.value}]${key}`;
  while (Object.hasOwn(target, candidate)) {
    counter.value += 1;
    candidate = `[KEY_COLLISION_${counter.value}]${key}`;
  }
  return candidate;
}

function truncateMapping(
  entries: Iterable<readonly [unknown, unknown]>,
  maxLen: number,
  seen: Set<unknown>,
  depth: number,
  budget: Budget,
): Sanitized {
  let truncatedAny = false;
  const out: Record<string, PythonJsonValue> = {};
  const counter = {value: 0};
  for (const [rawKey, value] of entries) {
    if (budget.remaining <= 0) {
      defineKey(out, BUDGET_EXCEEDED, BUDGET_EXCEEDED);
      truncatedAny = true;
      break;
    }
    const jsonKey = mapKeyToJson(rawKey);
    const redactValue = typeof rawKey === 'string' && isSensitiveKey(rawKey);
    let key: string;
    if (jsonKey === null) {
      counter.value += 1;
      budget.remaining -= 1;
      key =
        counter.value === 1
          ? '[UNSUPPORTED_KEY]'
          : `[UNSUPPORTED_KEY_${counter.value}]`;
      truncatedAny = true;
    } else {
      key = jsonKey;
    }
    if (Object.hasOwn(out, key)) {
      key = allocateCollisionKey(out, key, counter);
      truncatedAny = true;
    }
    if (redactValue) {
      budget.remaining -= 1;
      defineKey(out, key, REDACTED);
      continue;
    }
    const [sanitized, truncated] = truncateNode(
      value === undefined ? null : value,
      maxLen,
      seen,
      depth + 1,
      budget,
    );
    truncatedAny ||= truncated;
    defineKey(out, key, sanitized);
  }
  return [out, truncatedAny];
}

// An enumerable getter on a plain object is never invoked; it fails closed like
// an unsupported value.
const ACCESSOR_PLACEHOLDER = Symbol('accessor');

/**
 * A plain object's entries, skipping `undefined` values like `JSON.stringify`.
 * Stops after `maxEntries` kept entries.
 */
function plainObjectEntries(
  obj: object,
  maxEntries: number,
): Array<readonly [string, unknown]> {
  const entries: Array<readonly [string, unknown]> = [];
  if (maxEntries <= 0) {
    return entries;
  }
  for (const {key, value, accessor} of iterateOwnEntries(obj)) {
    if (accessor) {
      entries.push([key, ACCESSOR_PLACEHOLDER]);
    } else if (value !== undefined) {
      entries.push([key, value]);
    }
    if (entries.length >= maxEntries) {
      break;
    }
  }
  return entries;
}

function isConversionProgress(value: unknown): boolean {
  return (
    typeof value === 'string' ||
    Array.isArray(value) ||
    (typeof value === 'object' &&
      value !== null &&
      (value instanceof Map || isBytes(value) || isPlainObject(value)))
  );
}

/**
 * Port of `_recursive_smart_truncate` over JavaScript values; see {@link
 * recursiveSmartTruncate}.
 */
function truncateNode(
  obj: unknown,
  maxLen: number,
  seen: Set<unknown>,
  depth: number,
  budget: Budget,
): Sanitized {
  budget.remaining -= 1;
  if (budget.remaining < 0) {
    return [BUDGET_EXCEEDED, true];
  }
  if (depth >= MAX_SANITIZE_DEPTH) {
    return [MAX_DEPTH_EXCEEDED, true];
  }
  if (seen.has(obj)) {
    return [CIRCULAR_REFERENCE, false];
  }
  if (typeof obj === 'string') {
    const [text, blobReplaced, blobTruncated] = sanitizeJsonBlob(
      obj,
      seen,
      depth,
      maxLen,
      budget,
    );
    if (blobReplaced && text === UNPARSEABLE) {
      return [text, true];
    }
    if (exceedsCodePoints(text, maxLen)) {
      return [truncateText(text, maxLen), true];
    }
    return [text, blobTruncated];
  }
  if (obj === null || obj === undefined) {
    return [null, false];
  }
  if (typeof obj === 'number' || typeof obj === 'boolean') {
    return [obj, false];
  }
  if (typeof obj === 'bigint') {
    return [bigintToJson(obj), false];
  }
  if (typeof obj !== 'object') {
    return [UNSUPPORTED_OBJECT, true];
  }
  if (obj instanceof PythonJsonNumber) {
    return [obj, false];
  }

  seen.add(obj);
  try {
    if (isBytes(obj)) {
      const bytes = obj instanceof Uint8Array ? obj : new Uint8Array(obj);
      let decoded: string;
      try {
        decoded = new TextDecoder('utf-8', {
          fatal: true,
          ignoreBOM: true,
        }).decode(bytes);
      } catch {
        return ['[BINARY_DATA]', true];
      }
      return truncateNode(decoded, maxLen, seen, depth + 1, budget);
    }
    if (obj instanceof Map) {
      const entries: Array<readonly [unknown, unknown]> = [];
      const iterator = Map.prototype.entries.call(obj) as Iterator<
        [unknown, unknown]
      >;
      while (entries.length <= budget.remaining) {
        const next = iterator.next();
        if (next.done === true) {
          break;
        }
        entries.push(next.value);
      }
      return truncateMapping(entries, maxLen, seen, depth, budget);
    }
    if (Array.isArray(obj)) {
      let truncatedAny = false;
      const out: Array<PythonJsonValue> = [];
      const lengthDescriptor = Object.getOwnPropertyDescriptor(obj, 'length');
      const length =
        lengthDescriptor !== undefined && 'value' in lengthDescriptor
          ? Number(lengthDescriptor.value)
          : 0;
      for (let index = 0; index < length; index += 1) {
        if (budget.remaining <= 0) {
          out.push(BUDGET_EXCEEDED);
          truncatedAny = true;
          break;
        }
        const descriptor = Object.getOwnPropertyDescriptor(obj, index);
        const item: unknown =
          descriptor !== undefined && 'value' in descriptor
            ? descriptor.value
            : null;
        const [sanitized, truncated] = truncateNode(
          item,
          maxLen,
          seen,
          depth + 1,
          budget,
        );
        truncatedAny ||= truncated;
        out.push(sanitized);
      }
      return [out, truncatedAny];
    }
    if (isPlainObject(obj)) {
      return truncateMapping(
        plainObjectEntries(obj, budget.remaining + 1),
        maxLen,
        seen,
        depth,
        budget,
      );
    }
    if (ArrayBuffer.isView(obj)) {
      return [UNSUPPORTED_OBJECT, true];
    }
    if (obj instanceof Date) {
      return truncateNode(
        Date.prototype.toISOString.call(obj),
        maxLen,
        seen,
        depth + 1,
        budget,
      );
    }
    // The JavaScript counterpart of Python's model_dump() converter: a
    // converter that throws or makes no progress fails closed rather than
    // exposing the fields it was written to replace.
    const toJson = safeGet(obj, 'toJSON');
    if (typeof toJson === 'function') {
      try {
        const dumped: unknown = Reflect.apply(toJson, obj, []);
        if (isConversionProgress(dumped)) {
          return truncateNode(dumped, maxLen, seen, depth + 1, budget);
        }
        if (
          dumped === null ||
          typeof dumped === 'number' ||
          typeof dumped === 'boolean'
        ) {
          return [dumped, false];
        }
      } catch {
        // Falls through to the sentinel below.
      }
      return [UNSUPPORTED_OBJECT, true];
    }
    const publicAttrs: Array<readonly [string, unknown]> = [];
    let overflow = false;
    for (const {key, value, accessor} of ownEntries(
      obj,
      budget.remaining + 1,
    )) {
      if (budget.remaining <= 0) {
        overflow = true;
        break;
      }
      budget.remaining -= 1;
      if (!key.startsWith('_') && !accessor) {
        publicAttrs.push([key, value]);
      }
    }
    if (publicAttrs.length > 0 || overflow) {
      // Every visited attribute paid for the scan; the kept ones are refunded
      // so that sanitizing their values is not charged twice.
      budget.remaining += publicAttrs.length;
      const [sanitized, truncated] = truncateMapping(
        publicAttrs,
        maxLen,
        seen,
        depth + 1,
        budget,
      );
      if (
        overflow &&
        typeof sanitized === 'object' &&
        sanitized !== null &&
        !Array.isArray(sanitized) &&
        !(sanitized instanceof PythonJsonNumber)
      ) {
        defineKey(sanitized, BUDGET_EXCEEDED, BUDGET_EXCEEDED);
        return [sanitized, true];
      }
      return [sanitized, truncated];
    }
    return [UNSUPPORTED_OBJECT, true];
  } catch {
    return [UNSUPPORTED_OBJECT, true];
  } finally {
    seen.delete(obj);
  }
}

/**
 * Recursively bounds string lengths and redacts credential-bearing keys and
 * JSON blobs, failing closed to sentinels on anything it cannot verify (port of
 * `_recursive_smart_truncate`).
 *
 * Keys are kept verbatim. Plain objects and `Map`s are mappings; class
 * instances contribute their own enumerable, non-`_` data properties (or a
 * `toJSON()` result); getters never run.
 */
export function recursiveSmartTruncate({
  value,
  maxLen,
  budget = MAX_SANITIZE_NODES,
}: {
  value: unknown;
  maxLen: number;
  budget?: number;
}): SanitizedValue {
  const [sanitized, isTruncated] = truncateNode(value, maxLen, new Set(), 0, {
    remaining: budget,
  });
  // A PythonJsonNumber only comes from parsing a JSON blob, which is
  // re-serialized to a string before the walk returns.
  return {value: sanitized as JsonValue, isTruncated};
}

function normalizeNode(
  obj: unknown,
  maxLen: number,
  depth: number,
  budget: Budget,
): Normalized {
  budget.remaining -= 1;
  if (budget.remaining < 0) {
    return [BUDGET_EXCEEDED, true];
  }
  if (depth >= MAX_SANITIZE_DEPTH) {
    return [MAX_DEPTH_EXCEEDED, true];
  }
  try {
    if (typeof obj === 'string') {
      return exceedsCodePoints(obj, maxLen)
        ? [truncateText(obj, maxLen), true]
        : [obj, false];
    }
    if (obj === null || obj === undefined) {
      return [null, false];
    }
    if (typeof obj === 'number' || typeof obj === 'boolean') {
      return [obj, false];
    }
    if (typeof obj === 'bigint') {
      return [bigintToJson(obj), false];
    }
    if (Array.isArray(obj)) {
      let replaced = false;
      const out: Array<JsonValue> = [];
      for (const item of obj) {
        if (budget.remaining <= 0) {
          out.push(BUDGET_EXCEEDED);
          replaced = true;
          break;
        }
        const [normalized, itemReplaced] = normalizeNode(
          item,
          maxLen,
          depth + 1,
          budget,
        );
        replaced ||= itemReplaced;
        out.push(normalized);
      }
      return [out, replaced];
    }
    if (typeof obj === 'object' && isPlainObject(obj)) {
      let replaced = false;
      const out: Record<string, JsonValue> = {};
      const counter = {value: 0};
      for (const [rawKey, value] of plainObjectEntries(
        obj,
        budget.remaining + 1,
      )) {
        if (budget.remaining <= 0) {
          const budgetKey = Object.hasOwn(out, BUDGET_EXCEEDED)
            ? allocateCollisionKey(out, BUDGET_EXCEEDED, counter)
            : BUDGET_EXCEEDED;
          defineKey(out, budgetKey, BUDGET_EXCEEDED);
          replaced = true;
          break;
        }
        const key = Object.hasOwn(out, rawKey)
          ? allocateCollisionKey(out, rawKey, counter)
          : rawKey;
        if (isSensitiveKey(rawKey)) {
          budget.remaining -= 1;
          defineKey(out, key, REDACTED);
          continue;
        }
        if (value === ACCESSOR_PLACEHOLDER) {
          budget.remaining -= 1;
          defineKey(out, key, UNSUPPORTED_OBJECT);
          replaced = true;
          continue;
        }
        const [normalized, valueReplaced] = normalizeNode(
          value,
          maxLen,
          depth + 1,
          budget,
        );
        replaced ||= valueReplaced;
        defineKey(out, key, normalized);
      }
      return [out, replaced];
    }
    return [UNSUPPORTED_OBJECT, true];
  } catch {
    return [UNSUPPORTED_OBJECT, true];
  }
}

/**
 * Coerces already-sanitized parser output to strictly JSON-native values,
 * re-applying key redaction and the length bound but not JSON-blob inspection
 * (port of `_normalize_json_native`).
 */
export function normalizeJsonNative({
  value,
  maxLen,
  budget = MAX_SANITIZE_NODES,
}: {
  value: unknown;
  maxLen: number;
  budget?: number;
}): SanitizedValue {
  const [normalized, isTruncated] = normalizeNode(value, maxLen, 0, {
    remaining: budget,
  });
  return {value: normalized, isTruncated};
}
