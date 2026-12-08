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
const NOT_CLOSING_QUOTE_LABEL = `(?!${PY_SPACE}*["']${PY_SPACE}*[,}\\]])`;
const UNQUOTED_KEY_VALUE_CHARS = `[^${PY_SPACE_CHARS},;&}"']`;
const MULTI_COLON_EQUALS_LOOKAHEAD = `=(?!=)${PY_SPACE}*(?:["'][^"'\\r\\n]|[^${PY_SPACE_CHARS},;}"'=])`;
const UNQUOTED_STATE_KEY_SUFFIX = `(?:[${UNQUOTED_STATE_KEY_CHAR_CLASS}]+(?::[${UNQUOTED_STATE_KEY_CHAR_CLASS}]+)+(?=${PY_SPACE}*(?:${MULTI_COLON_EQUALS_LOOKAHEAD}|:${NOT_CLOSING_QUOTE_LABEL}(?:${PY_SPACE}+|["'{\\[]))|["']${PY_SPACE}*[:=]${NOT_CLOSING_QUOTE_LABEL}(?:${PY_SPACE}+|["'{\\[]|${UNQUOTED_KEY_VALUE_CHARS}))|[${UNQUOTED_STATE_KEY_CHAR_CLASS}]+)`;
const INTERNAL_STATE_TEXT_KEY_SOURCE = `(?:(?:app|user|temp):)?${ESCAPED_INTERNAL_STATE_PREFIX}${UNQUOTED_STATE_KEY_SUFFIX}`;
const TEMP_STATE_TEXT_KEY_SOURCE = `temp:${UNQUOTED_STATE_KEY_SUFFIX}`;

const KEY_SEPARATOR_SOURCE = `${PY_SPACE}*[:=]${NOT_CLOSING_QUOTE_LABEL}${PY_SPACE}*`;
const DELIMITED_KEY_SEPARATOR_SOURCE = `(?:${PY_SPACE}+[:=]${NOT_CLOSING_QUOTE_LABEL}|[:=]${NOT_CLOSING_QUOTE_LABEL}(?:${PY_SPACE}+|["'{\\[]|(?<=["'][:=])${UNQUOTED_KEY_VALUE_CHARS}))`;
const QUOTED_VALUE_BRANCHES = `"(?:\\\\.|[^"\\\\])*"|'(?:\\\\.|[^'\\\\])*'|"(?:\\\\.|[^"\\\\\\r\\n])*|'(?:\\\\.|[^'\\\\\\r\\n])*`;

function optionallyQuotedKeySource(
  keyAlternatives: string,
  boundaryCharClass: string,
): string {
  return `(?:(?<![${boundaryCharClass}])["']?|(?<=[${boundaryCharClass}])["'])(?:${keyAlternatives})["']?`;
}

function buildNamedSensitiveTextKeySource({
  keyClause,
  unquotedValuePattern,
  prefixGroup = 'prefix',
  valueGroup = 'value',
}: {
  keyClause: string;
  unquotedValuePattern: string;
  prefixGroup?: string;
  valueGroup?: string;
}): string {
  return `(?<${prefixGroup}>${keyClause}${KEY_SEPARATOR_SOURCE})(?<${valueGroup}>${QUOTED_VALUE_BRANCHES}|${unquotedValuePattern})`;
}

function buildSensitiveTextKeySource(
  keyClause: string,
  unquotedValuePattern: string,
): string {
  return buildNamedSensitiveTextKeySource({keyClause, unquotedValuePattern});
}

// Match `auth_response_uri` / `authResponseUri` before `SENSITIVE_TEXT_KEY_SOURCE`
// so unquoted OAuth callback URLs redact across `&` query parameters rather than
// leaking `code=...` after `&`.
const AUTH_RESPONSE_URI_TEXT_KEY_SOURCE = buildSensitiveTextKeySource(
  optionallyQuotedKeySource(
    '(?:(?:app|user):)?auth[-_]?response[-_]?uri',
    'A-Za-z0-9_-',
  ),
  `[^${PY_SPACE_CHARS},;}"']+`,
);

const INTERNAL_OR_TEMP_KEY_CLAUSE = `(?:${QUOTED_INTERNAL_OR_TEMP_KEY_SOURCE}|${optionallyQuotedKeySource(
  `${TEMP_STATE_TEXT_KEY_SOURCE}|${INTERNAL_STATE_TEXT_KEY_SOURCE}`,
  UNQUOTED_STATE_KEY_CHAR_CLASS,
)})`;
const REGULAR_SENSITIVE_KEY_CLAUSE = optionallyQuotedKeySource(
  `(?:(?:app|user):)?(?:${SENSITIVE_TEXT_KEY_ALTERNATION})`,
  'A-Za-z0-9_-',
);
const DEFAULT_UNQUOTED_VALUE_PATTERN = `${UNQUOTED_KEY_VALUE_CHARS}+`;
const URL_REGULAR_BOUNDARY_LOOKAHEAD = `(?!${REGULAR_SENSITIVE_KEY_CLAUSE}${DELIMITED_KEY_SEPARATOR_SOURCE})`;
const URL_BOUNDARY_KEY_LOOKAHEAD = `(?!${INTERNAL_OR_TEMP_KEY_CLAUSE}${DELIMITED_KEY_SEPARATOR_SOURCE}|${REGULAR_SENSITIVE_KEY_CLAUSE}${DELIMITED_KEY_SEPARATOR_SOURCE})`;
// After confirming a `:` does not open a delimited `temp:`/`__adk_internal_`
// key, advance across multi-colon segments up to the last two segments in one
// step so repeated `:temp:a` chains stay O(n) while trailing boundaries remain checked.
const URL_COLON_STATE_KEY_SKIP = `(?:(?:temp:|(?:(?:app|user|temp):)?${ESCAPED_INTERNAL_STATE_PREFIX})[${UNQUOTED_STATE_KEY_CHAR_CLASS}]+(?::[${UNQUOTED_STATE_KEY_CHAR_CLASS}]+)*(?=:[${UNQUOTED_STATE_KEY_CHAR_CLASS}]+:[${UNQUOTED_STATE_KEY_CHAR_CLASS}]+))?`;
const URL_SPAN_BRANCHES = `(?:[A-Za-z0-9_-]|[./]${URL_REGULAR_BOUNDARY_LOOKAHEAD}|:${URL_BOUNDARY_KEY_LOOKAHEAD}${URL_COLON_STATE_KEY_SKIP}|,(?=[^${PY_SPACE_CHARS},;}"'\\]])${URL_BOUNDARY_KEY_LOOKAHEAD}|(?:[^${PY_SPACE_CHARS},;}"'\\\\A-Za-z0-9_./:-]|\\\\["'](?!${PY_SPACE}*[,}\\]:])|\\\\\\\\|\\\\(?!["'\\\\]))${URL_BOUNDARY_KEY_LOOKAHEAD})`;
// Unquoted `https?://` values under `temp:`/`__adk_internal_` keys span `&`
// query parameters (and non-whitespace `,` sub-delims) in the same single pass,
// stopping before a subsequent delimited key at any key boundary (and at raw
// quotes to preserve outer JSON string boundaries).
const INTERNAL_OR_TEMP_UNQUOTED_VALUE_PATTERN = `(?:https?://(?:${URL_REGULAR_BOUNDARY_LOOKAHEAD}(?:${URL_SPAN_BRANCHES})+)?|${DEFAULT_UNQUOTED_VALUE_PATTERN})`;

// Unlike adk-python's pattern: a quote may open the key right after a word
// character (`-H'x-api-key: v'`, `b'api_key=v'`); a separator directly followed
// by a closing quote is a JSON label (`"Token: ", ...`), not a key; a quoted
// value missing its closing quote runs to the end of the line; and an unquoted
// value stops at quotes, so it never eats a JSON string's closing quote.
// Unquoted internal/temp keys align their negative lookbehind with the full
// allowed key character class (`A-Za-z0-9_./-`) to avoid quadratic backtracking.
const SENSITIVE_TEXT_KEY_SOURCE = `(?:${buildNamedSensitiveTextKeySource({
  keyClause: INTERNAL_OR_TEMP_KEY_CLAUSE,
  unquotedValuePattern: INTERNAL_OR_TEMP_UNQUOTED_VALUE_PATTERN,
  prefixGroup: 'internalPrefix',
  valueGroup: 'internalValue',
})}|${buildNamedSensitiveTextKeySource({
  keyClause: REGULAR_SENSITIVE_KEY_CLAUSE,
  unquotedValuePattern: DEFAULT_UNQUOTED_VALUE_PATTERN,
  prefixGroup: 'sensitivePrefix',
  valueGroup: 'sensitiveValue',
})})`;

const AUTH_HEADER_SOURCE = String.raw`(?<prefix>\b(?:authorization|proxy-authorization|x-api-key|api-key)[ \t]*:[ \t]*)[^\r\n]*`;
const BEARER_TOKEN_SOURCE = String.raw`(?<prefix>\bbearer${PY_SPACE}+)(?!of(?:${PY_SPACE}|$))[^${PY_SPACE_CHARS},;"'}]+`;
const BASIC_TOKEN_SOURCE = String.raw`(?<prefix>\bbasic${PY_SPACE}+)(?<value>[A-Za-z0-9+/]+={0,2})(?![A-Za-z0-9+/=])`;

const AUTH_HEADER_PATTERN = new RegExp(AUTH_HEADER_SOURCE, 'gim');
const BEARER_TOKEN_PATTERN = new RegExp(BEARER_TOKEN_SOURCE, 'gi');
const BASIC_TOKEN_PATTERN = new RegExp(BASIC_TOKEN_SOURCE, 'gi');
const AUTH_RESPONSE_URI_PATTERN = new RegExp(
  AUTH_RESPONSE_URI_TEXT_KEY_SOURCE,
  'gi',
);
const SENSITIVE_TEXT_KEY_PATTERN = new RegExp(SENSITIVE_TEXT_KEY_SOURCE, 'gi');
const QUOTED_TAIL_PATTERN = new RegExp(QUOTED_VALUE_BRANCHES, 'y');
const SENSITIVE_KEYWORD_HINT_PATTERN = new RegExp(
  `(?:temp:|${ESCAPED_INTERNAL_STATE_PREFIX}|bearer|basic|${SENSITIVE_TEXT_KEY_ALTERNATION})`,
  'i',
);
const INTERNAL_OR_TEMP_KEY_PREFIX_STICKY = new RegExp(
  `(?:temp:|(?:(?:app|user|temp):)?${ESCAPED_INTERNAL_STATE_PREFIX})`,
  'iy',
);
const MAX_REGULAR_TRAILING_KEY_CHARS =
  Math.max(...[...SENSITIVE_KEYS].map((key) => key.length)) + 6;
const TRAILING_REGULAR_OR_AUTH_KEY_PATTERN = new RegExp(
  `(?:(?<![A-Za-z0-9_-])(?:(?:app|user):)?(?:${SENSITIVE_TEXT_KEY_ALTERNATION})|\\b(?:bearer|basic))$`,
  'i',
);
const TRAILING_URL_AUTH_SCHEME_PATTERN = /\b(?:bearer|basic)$/i;
const SEPARATOR_TOKEN_PATTERN = new RegExp(`^[:=][${PY_SPACE_CHARS}]*$`);
const POTENTIAL_TAIL_EXTENSION_PATTERN =
  /(?:[{["']|\b(?:authorization|proxy-authorization|x-api-key|api-key)[ \t]*:|\b(?:bearer|basic)\b)/i;

const MAX_BASIC_AUTH_TOKEN_CHARS = 16 * 1024;
const MAX_BRIDGE_TOKEN_CHARS = 16 * 1024;
const MAX_QUOTED_TAIL_CHARS = 256;
const MAX_BRIDGE_WHITESPACE_CHARS = 64 * 1024;
const MAX_TAIL_INSPECT_CHARS = 320 * 1024;
const MAX_ESCAPE_NEST_BUFFER = 64;
const MIN_CONTAINER_LOOKAHEAD_CHARS = 4096;
const ASCII_HEX = /^[0-9a-fA-F]+$/;
const ESCAPE_CONTINUATION_CHARS = /^[\\uUxX%0-9a-fA-F]$/;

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

interface EscapeSpan {
  start: number;
  end: number;
}

const ESCAPE_INCOMPLETE = -1;
const ESCAPE_REJECTED = -2;

function popDecodedEscape(output: Array<string>): number {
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
    return ESCAPE_INCOMPLETE;
  }
  const decoded = Number.parseInt(digits.join(''), 16);
  // Unicode whitespace such as U+00A0 can stand in for the spaces around a
  // key's `:` or `=`; a percent escape above 0x7f is a UTF-8 byte instead.
  if (
    decoded > 0x7f &&
    (percent || !isPythonSpaceOrBom(String.fromCharCode(decoded)))
  ) {
    return ESCAPE_REJECTED;
  }
  output.length = escapeStart;
  output.push(String.fromCharCode(decoded));
  return escapeStart;
}

function decodeCommonAsciiEscapes(
  text: string,
  trackSpans: boolean,
): {text: string; spans: Array<EscapeSpan>} {
  const output: Array<string> = [];
  const spans: Array<EscapeSpan> = [];
  let utf16Index = 0;
  for (const char of text) {
    output.push(char);
    if (trackSpans) {
      spans.push({start: utf16Index, end: utf16Index + char.length});
      utf16Index += char.length;
    }
    for (;;) {
      const escapeStart = popDecodedEscape(output);
      if (escapeStart < 0) {
        break;
      }
      if (trackSpans) {
        const spanStart = spans[escapeStart]?.start ?? 0;
        const spanEnd = spans.at(-1)?.end ?? 0;
        spans.length = escapeStart;
        spans.push({start: spanStart, end: spanEnd});
      }
    }
  }
  if (!trackSpans) {
    return {text: output.join(''), spans: []};
  }
  const utf16Spans: Array<EscapeSpan> = [];
  for (let i = 0; i < output.length; i += 1) {
    const piece = output[i] ?? '';
    const span = spans[i] ?? {start: 0, end: 0};
    for (let offset = 0; offset < piece.length; offset += 1) {
      utf16Spans.push(span);
    }
  }
  return {text: output.join(''), spans: utf16Spans};
}

/**
 * Decodes nested ASCII (and Unicode whitespace) `\u`, `\x` and percent escapes
 * in O(n), for credential detection only.
 */
export function canonicalizeCommonAsciiEscapes(text: string): string {
  return decodeCommonAsciiEscapes(text, false).text;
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
  failClosed: boolean;
}

/**
 * Finds the end index of a balanced `{...}` or `[...]` container value
 * starting at `start`, failing closed to end-of-line (or end-of-text when an
 * incomplete multi-line container crosses a line break, continues on a
 * leading-comma line, contains a raw line break inside quotes, or exhausts
 * `budget`) if unbalanced.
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
  const rawFirstLineTail = text.slice(start + 1, firstNewline);
  const firstLineTail = rawFirstLineTail.slice(
    0,
    trimRightPythonSpaceEnd(rawFirstLineTail),
  );
  if (
    firstLineTail === '' ||
    firstLineTail.endsWith('{') ||
    firstLineTail.endsWith('[') ||
    firstLineTail.endsWith(',') ||
    firstLineTail.endsWith(':')
  ) {
    return text.length;
  }
  let nextIndex = firstNewline + 1;
  while (
    nextIndex < text.length &&
    isPythonSpaceOrBom(text.charAt(nextIndex))
  ) {
    nextIndex += 1;
  }
  return text.charAt(nextIndex) === ',' ? text.length : firstNewline;
}

interface TextEdit {
  start: number;
  end: number;
  replacement: string;
}

interface TrackedRedactionState {
  text: string;
  origins: Array<number>;
  redacted: Array<boolean>;
}

function skipPythonSpaces(
  text: string,
  from: number,
): {next: number; hint: string} {
  let index = from;
  let sawLineBreak = false;
  while (index < text.length && isPythonSpaceOrBom(text.charAt(index))) {
    const ch = text.charAt(index);
    if (ch === '\r' || ch === '\n') {
      sawLineBreak = true;
    }
    index += 1;
  }
  if (index === from) {
    return {next: index, hint: ''};
  }
  return {next: index, hint: sawLineBreak ? '\n' : ' '};
}

function readClosingQuoteProbe(
  text: string,
  quoteStart: number,
): string | null {
  const {next: probe, hint} = skipPythonSpaces(text, quoteStart + 1);
  if (probe < text.length && ',}]'.includes(text.charAt(probe))) {
    return text.charAt(quoteStart) + hint + text.charAt(probe);
  }
  return null;
}

function readQuotedTail(text: string, quoteStart: number): string {
  const closingProbe = readClosingQuoteProbe(text, quoteStart);
  if (closingProbe !== null) {
    return closingProbe;
  }
  const quote = text.charAt(quoteStart);
  const limit = Math.min(text.length, quoteStart + MAX_QUOTED_TAIL_CHARS);
  let cursor = quoteStart + 1;
  let escaped = false;
  while (cursor < limit) {
    const ch = text.charAt(cursor);
    cursor += 1;
    if (ch === '\r' || ch === '\n') {
      break;
    }
    if (escaped) {
      escaped = false;
    } else if (ch === '\\') {
      escaped = true;
    } else if (ch === quote) {
      break;
    }
  }
  return text.slice(quoteStart, cursor);
}

function canFormEscapePrefix(output: ReadonlyArray<string>): boolean {
  const last = output.at(-1) ?? '';
  if (!ESCAPE_CONTINUATION_CHARS.test(last)) {
    return false;
  }
  if (
    (last === 'u' || last === 'U' || last === 'x' || last === 'X') &&
    output.at(-2) !== '\\'
  ) {
    return false;
  }
  return true;
}

function skipPythonSpacesOrEscapes({
  text,
  from,
  budget,
}: {
  text: string;
  from: number;
  budget: Budget;
}): {next: number; hint: string; truncated: boolean; hadEscape: boolean} {
  let index = from;
  let lastValidEnd = from;
  let sawLineBreak = false;
  let hadEscape = false;
  let scanned = 0;
  const output: Array<string> = [];

  while (index < text.length) {
    if (scanned >= MAX_BRIDGE_WHITESPACE_CHARS || budget.remaining <= 0) {
      return {
        next: lastValidEnd,
        hint: lastValidEnd === from ? '' : sawLineBreak ? '\n' : ' ',
        truncated: true,
        hadEscape,
      };
    }
    const ch = text.charAt(index);
    index += 1;
    scanned += 1;
    budget.remaining -= 1;

    if (output.length === 0 && isPythonSpaceOrBom(ch)) {
      if (ch === '\r' || ch === '\n') {
        sawLineBreak = true;
      }
      lastValidEnd = index;
      continue;
    }

    output.push(ch);
    let rejected = false;
    for (;;) {
      const escapeStart = popDecodedEscape(output);
      if (escapeStart === ESCAPE_REJECTED) {
        rejected = true;
        break;
      }
      if (escapeStart === ESCAPE_INCOMPLETE) {
        break;
      }
    }
    if (rejected) {
      break;
    }
    if (output.length === 1) {
      const decoded = output[0] ?? '';
      if (isPythonSpaceOrBom(decoded)) {
        if (decoded === '\r' || decoded === '\n') {
          sawLineBreak = true;
        }
        hadEscape = true;
        lastValidEnd = index;
        output.length = 0;
        continue;
      }
      if (decoded !== '\\' && decoded !== '%') {
        break;
      }
    }
    if (!canFormEscapePrefix(output)) {
      break;
    }
    if (output.length >= MAX_ESCAPE_NEST_BUFFER) {
      return {
        next: lastValidEnd,
        hint: lastValidEnd === from ? '' : sawLineBreak ? '\n' : ' ',
        truncated: true,
        hadEscape,
      };
    }
  }

  return {
    next: lastValidEnd,
    hint: lastValidEnd === from ? '' : sawLineBreak ? '\n' : ' ',
    truncated: false,
    hadEscape,
  };
}

function isUnquotedStateKeyChar(char: string): boolean {
  const code = char.charCodeAt(0);
  return (
    (code >= 0x41 && code <= 0x5a) ||
    (code >= 0x61 && code <= 0x7a) ||
    (code >= 0x30 && code <= 0x39) ||
    code === 0x5f ||
    code === 0x2e ||
    code === 0x2f ||
    code === 0x2d
  );
}

function trimRightPythonSpaceEnd(text: string): number {
  let end = text.length;
  while (end > 0 && isPythonSpaceOrBom(text.charAt(end - 1))) {
    end -= 1;
  }
  return end;
}

function hasQuotedInternalOrTempKeyFrom({
  text,
  quote,
  searchFrom,
  limit,
}: {
  text: string;
  quote: '"' | "'";
  searchFrom: number;
  limit: number;
}): boolean {
  for (let i = searchFrom; i >= 0; i -= 1) {
    const ch = text.charAt(i);
    if (ch === '\\' || ch === '\r' || ch === '\n') {
      return false;
    }
    if (ch === quote) {
      INTERNAL_OR_TEMP_KEY_PREFIX_STICKY.lastIndex = i + 1;
      const match = INTERNAL_OR_TEMP_KEY_PREFIX_STICKY.exec(text);
      return match !== null && i + 1 + match[0].length <= limit;
    }
  }
  return false;
}

function hasTrailingQuotedInternalOrTempKey(
  text: string,
  end: number,
): boolean {
  if (end < 2) {
    return false;
  }
  const quote = text.charAt(end - 1);
  if (quote !== '"' && quote !== "'") {
    return false;
  }
  return hasQuotedInternalOrTempKeyFrom({
    text,
    quote,
    searchFrom: end - 2,
    limit: end - 1,
  });
}

function hasTrailingUnquotedInternalOrTempKey(
  text: string,
  end: number,
): boolean {
  if (end === 0 || !isUnquotedStateKeyChar(text.charAt(end - 1))) {
    return false;
  }
  let runStart = end - 1;
  while (runStart > 0) {
    const prev = text.charAt(runStart - 1);
    if (prev === ':') {
      if (text.charAt(runStart) === ':') {
        break;
      }
      runStart -= 1;
      continue;
    }
    if (!isUnquotedStateKeyChar(prev)) {
      break;
    }
    runStart -= 1;
  }
  while (runStart < end && text.charAt(runStart) === ':') {
    runStart += 1;
  }
  let pos = runStart;
  while (pos < end) {
    INTERNAL_OR_TEMP_KEY_PREFIX_STICKY.lastIndex = pos;
    const match = INTERNAL_OR_TEMP_KEY_PREFIX_STICKY.exec(text);
    if (match !== null) {
      const afterPrefix = pos + match[0].length;
      if (afterPrefix < end && text.charAt(afterPrefix) !== ':') {
        return true;
      }
    }
    const nextColon = text.indexOf(':', pos);
    if (nextColon === -1 || nextColon >= end) {
      break;
    }
    pos = nextColon + 1;
  }
  return false;
}

function hasTrailingRegularOrAuthKey(text: string, end: number): boolean {
  const windowStart = Math.max(0, end - (MAX_REGULAR_TRAILING_KEY_CHARS + 16));
  return TRAILING_REGULAR_OR_AUTH_KEY_PATTERN.test(
    text.slice(windowStart, end),
  );
}

function hasTrailingUrlKey(
  text: string,
  allowTrailingQuoteAndSpace: boolean,
): boolean {
  let end = allowTrailingQuoteAndSpace
    ? trimRightPythonSpaceEnd(text)
    : text.length;
  if (allowTrailingQuoteAndSpace) {
    if (hasTrailingQuotedInternalOrTempKey(text, end)) {
      return true;
    }
    if (
      end > 0 &&
      (text.charAt(end - 1) === '"' || text.charAt(end - 1) === "'")
    ) {
      end -= 1;
    }
  }
  return (
    hasTrailingUnquotedInternalOrTempKey(text, end) ||
    hasTrailingRegularOrAuthKey(text, end)
  );
}

function endsWithKeySeparator(text: string): boolean {
  const end = trimRightPythonSpaceEnd(text);
  if (end === 0) {
    return false;
  }
  const last = text.charAt(end - 1);
  return last === ':' || last === '=';
}

function hasPotentialTailExtensionHint(canonicalValue: string): boolean {
  return (
    endsWithKeySeparator(canonicalValue) ||
    POTENTIAL_TAIL_EXTENSION_PATTERN.test(canonicalValue)
  );
}

function findUnclosedQuotedInternalOrTempKeyQuotes(
  text: string,
): Array<'"' | "'"> {
  return (['"', "'"] as const).filter((quote) =>
    hasQuotedInternalOrTempKeyFrom({
      text,
      quote,
      searchFrom: text.length - 1,
      limit: text.length,
    }),
  );
}

function pruneIncompleteEscapePrefix(
  output: Array<string>,
  lastChar: string,
): void {
  if (output.length === 0) {
    return;
  }
  if (output.length === 1) {
    const single = output[0] ?? '';
    if (single !== '\\' && single !== '%') {
      output.length = 0;
    }
    return;
  }
  const prev = output.at(-2) ?? '';
  const last = output.at(-1) ?? '';
  if (prev === '\\' && !'uUxX\\%'.includes(last)) {
    output.length = 0;
    if (lastChar === '\\' || lastChar === '%') {
      output.push(lastChar);
    }
    return;
  }
  const first = output[0] ?? '';
  if ((first === '\\' || first === '%') && canFormEscapePrefix(output)) {
    return;
  }
  output.length = 0;
  if (lastChar === '\\' || lastChar === '%') {
    output.push(lastChar);
  }
}

function scanUnclosedQuotedKeyTail({
  text,
  from,
  quoteChar,
  budget,
}: {
  text: string;
  from: number;
  quoteChar: '"' | "'";
  budget: Budget;
}): {
  matched: boolean;
  rawSegment: string;
  nextCursor: number;
  hadEscape: boolean;
  truncated: boolean;
} {
  const limit = Math.min(text.length, from + MAX_QUOTED_TAIL_CHARS);
  let index = from;
  let hadEscape = false;
  const output: Array<string> = [];

  while (index < limit) {
    if (budget.remaining <= 0) {
      return {
        matched: false,
        rawSegment: '',
        nextCursor: from,
        hadEscape,
        truncated: true,
      };
    }
    const ch = text.charAt(index);
    index += 1;
    budget.remaining -= 1;

    if (ch === '\r' || ch === '\n') {
      return {
        matched: false,
        rawSegment: '',
        nextCursor: from,
        hadEscape,
        truncated: false,
      };
    }
    if (ch === '\\' || ch === '%') {
      hadEscape = true;
    }

    output.push(ch);
    for (;;) {
      const escapeStart = popDecodedEscape(output);
      if (escapeStart === ESCAPE_REJECTED) {
        output.length = 0;
        break;
      }
      if (escapeStart === ESCAPE_INCOMPLETE) {
        break;
      }
      hadEscape = true;
    }
    const decodedLast = output.at(-1) ?? '';
    if (decodedLast === quoteChar) {
      return {
        matched: true,
        rawSegment: text.slice(from, index),
        nextCursor: index,
        hadEscape,
        truncated: false,
      };
    }
    if (decodedLast === '\r' || decodedLast === '\n') {
      return {
        matched: false,
        rawSegment: '',
        nextCursor: from,
        hadEscape,
        truncated: false,
      };
    }
    pruneIncompleteEscapePrefix(output, ch);
    if (output.length >= MAX_ESCAPE_NEST_BUFFER) {
      return {
        matched: false,
        rawSegment: '',
        nextCursor: from,
        hadEscape,
        truncated: true,
      };
    }
  }

  return {
    matched: false,
    rawSegment: '',
    nextCursor: from,
    hadEscape,
    truncated: index < text.length,
  };
}

function hasPotentialTailExtension(canonicalValue: string): boolean {
  return (
    hasTrailingUrlKey(canonicalValue, true) ||
    hasPotentialTailExtensionHint(canonicalValue)
  );
}

function canExtendAcrossWhitespace(canonicalValue: string): boolean {
  if (
    hasTrailingUrlKey(canonicalValue, true) ||
    findUnclosedQuotedInternalOrTempKeyQuotes(canonicalValue).length > 0
  ) {
    return true;
  }
  if (!hasPotentialTailExtensionHint(canonicalValue)) {
    return false;
  }
  if (redactTailTracking(canonicalValue, ' _PROBE_').some(Boolean)) {
    return true;
  }
  return (
    (canonicalValue.includes('{') || canonicalValue.includes('[')) &&
    redactTailTracking(canonicalValue, ' ,').some(Boolean)
  );
}

/*
 * Escaped-URL tail inspection (`bridgeKeyClosingQuote`,
 * `sliceTrailingUrlContext`, `hidesEscapedSensitiveMarker`):
 *
 * `sliceTrailingUrlContext` extracts a bounded raw slice immediately after a
 * `temp:` or `__adk_internal_` `https?://` match, covering:
 * - leading whitespace (or escaped whitespace up to
 *   `MAX_BRIDGE_WHITESPACE_CHARS`),
 * - an optional unclosed quoted `temp:`/`__adk_internal_` key continuation up
 *   to its closing quote (`MAX_QUOTED_TAIL_CHARS`, 256 chars) plus trailing
 *   whitespace, or at most one optional closing quote before a separator,
 * - at most one separator token (`:` or `=`) with trailing whitespace, and
 * - one value token (up to `MAX_BRIDGE_TOKEN_CHARS`) or quoted value tail (up
 *   to `MAX_QUOTED_TAIL_CHARS`, 256 chars).
 *
 * This bounded window covers any decoded key whose separator and value start
 * immediately past the raw URL match so `hidesEscapedSensitiveMarker` can
 * compare raw vs. decoded redaction across UTF-16 decode spans; exhausting any
 * budget (`tailBudget`, `whitespaceBudget`, or `lookaheadBudget` inside
 * `redactTailTracking`) or scan cap fails closed to `[REDACTED_SENSITIVE_TEXT]`.
 */

function bridgeKeyClosingQuote({
  text,
  cursor,
  valueHasEscape,
  hadEscape,
  canonicalValue,
  budget,
  whitespaceBudget,
}: {
  text: string;
  cursor: number;
  valueHasEscape: boolean;
  hadEscape: boolean;
  canonicalValue: string;
  budget: Budget;
  whitespaceBudget: Budget;
}): {
  matched: boolean;
  prefix: string;
  nextCursor: number;
  hadEscape: boolean;
  truncated: boolean;
} {
  const quoteChar = text.charAt(cursor);
  if (
    (quoteChar !== '"' && quoteChar !== "'") ||
    !hasTrailingUrlKey(canonicalValue + quoteChar, true)
  ) {
    return {
      matched: false,
      prefix: '',
      nextCursor: cursor,
      hadEscape,
      truncated: false,
    };
  }
  const wsAfterQuote = skipPythonSpacesOrEscapes({
    text,
    from: cursor + 1,
    budget: whitespaceBudget,
  });
  const updatedEscape = hadEscape || wsAfterQuote.hadEscape;
  if (wsAfterQuote.truncated) {
    return {
      matched: false,
      prefix: '',
      nextCursor: cursor,
      hadEscape: updatedEscape,
      truncated: true,
    };
  }
  const afterQuote = text.charAt(wsAfterQuote.next);
  if (
    afterQuote !== ':' &&
    afterQuote !== '=' &&
    afterQuote !== '\\' &&
    afterQuote !== '%'
  ) {
    return {
      matched: false,
      prefix: '',
      nextCursor: cursor,
      hadEscape: updatedEscape,
      truncated: false,
    };
  }
  if (valueHasEscape || updatedEscape) {
    budget.remaining -= 1;
    if (budget.remaining < 0) {
      return {
        matched: false,
        prefix: '',
        nextCursor: cursor,
        hadEscape: updatedEscape,
        truncated: true,
      };
    }
  }
  return {
    matched: true,
    prefix: quoteChar + wsAfterQuote.hint,
    nextCursor: wsAfterQuote.next,
    hadEscape: updatedEscape,
    truncated: false,
  };
}

function sliceTrailingUrlContext({
  text,
  value,
  valueEnd,
  valueHasEscape,
  canonicalValue,
  unclosedQuote,
  budget,
  whitespaceBudget,
}: {
  text: string;
  value: string;
  valueEnd: number;
  valueHasEscape: boolean;
  canonicalValue: string;
  unclosedQuote?: '"' | "'";
  budget: Budget;
  whitespaceBudget: Budget;
}): {tail: string; truncated: boolean; hadEscape: boolean} {
  const initialSpace = skipPythonSpacesOrEscapes({
    text,
    from: valueEnd,
    budget: whitespaceBudget,
  });
  if (initialSpace.truncated) {
    return {
      tail: '',
      truncated: canExtendAcrossWhitespace(canonicalValue),
      hadEscape: initialSpace.hadEscape,
    };
  }
  let cursor = initialSpace.next;
  if (cursor >= text.length) {
    return {tail: '', truncated: false, hadEscape: initialSpace.hadEscape};
  }

  let out = initialSpace.hint;
  let hadEscape = initialSpace.hadEscape;
  let truncated = false;
  let canBridgeKeySeparator = hasTrailingUrlKey(canonicalValue, true);
  let keyClosed = false;

  if (unclosedQuote !== undefined && !initialSpace.hint.includes('\n')) {
    const closedKeyTail = scanUnclosedQuotedKeyTail({
      text,
      from: cursor,
      quoteChar: unclosedQuote,
      budget,
    });
    hadEscape ||= closedKeyTail.hadEscape;
    if (closedKeyTail.truncated) {
      return {tail: '', truncated: true, hadEscape};
    }
    if (closedKeyTail.matched) {
      const wsAfterKey = skipPythonSpacesOrEscapes({
        text,
        from: closedKeyTail.nextCursor,
        budget: whitespaceBudget,
      });
      hadEscape ||= wsAfterKey.hadEscape;
      if (wsAfterKey.truncated) {
        return {tail: '', truncated: true, hadEscape};
      }
      out += closedKeyTail.rawSegment + wsAfterKey.hint;
      cursor = wsAfterKey.next;
      canBridgeKeySeparator = true;
      keyClosed = true;
    }
  }

  if (!keyClosed) {
    if (',;}]'.includes(text.charAt(cursor))) {
      return {
        tail: initialSpace.hint + text.charAt(cursor),
        truncated: false,
        hadEscape: initialSpace.hadEscape,
      };
    }
    if (!valueHasEscape && !initialSpace.hadEscape) {
      const leadChar = text.charAt(cursor);
      if (TRAILING_URL_AUTH_SCHEME_PATTERN.test(value)) {
        if (cursor === valueEnd && leadChar !== '\\' && leadChar !== '%') {
          return {tail: '', truncated: false, hadEscape: false};
        }
      } else if (
        leadChar !== ':' &&
        leadChar !== '=' &&
        leadChar !== '\\' &&
        leadChar !== '%' &&
        !(cursor === valueEnd && (leadChar === '"' || leadChar === "'"))
      ) {
        return {tail: '', truncated: false, hadEscape: false};
      }
    }
    if (cursor === valueEnd) {
      const closingQuote = bridgeKeyClosingQuote({
        text,
        cursor,
        valueHasEscape,
        hadEscape,
        canonicalValue,
        budget,
        whitespaceBudget,
      });
      hadEscape = closingQuote.hadEscape;
      if (closingQuote.truncated) {
        return {tail: '', truncated: true, hadEscape};
      }
      if (closingQuote.matched) {
        out += closingQuote.prefix;
        cursor = closingQuote.nextCursor;
        canBridgeKeySeparator = true;
      }
    }
  }
  for (let step = 0; step <= 1; step += 1) {
    if (cursor >= text.length) {
      break;
    }
    const ch = text.charAt(cursor);
    if (',;}]'.includes(ch)) {
      out += ch;
      break;
    }
    if (ch === '"' || ch === "'") {
      const quoted = readQuotedTail(text, cursor);
      if (
        valueHasEscape ||
        hadEscape ||
        quoted.includes('\\') ||
        quoted.includes('%')
      ) {
        budget.remaining -= quoted.length;
        if (budget.remaining < 0) {
          truncated = true;
          break;
        }
      }
      out += quoted;
      break;
    }
    const tokenLimit = Math.min(
      text.length,
      cursor + MAX_BRIDGE_TOKEN_CHARS + 1,
    );
    let tokenEnd = cursor;
    while (tokenEnd < tokenLimit) {
      const c = text.charAt(tokenEnd);
      if (isPythonSpaceOrBom(c) || ',;}"\']'.includes(c)) {
        break;
      }
      tokenEnd += 1;
    }
    if (tokenEnd === cursor) {
      break;
    }
    const token = text.slice(cursor, tokenEnd);
    const tokenHasEscape = token.includes('\\') || token.includes('%');
    if (valueHasEscape || hadEscape || tokenHasEscape || step > 0) {
      budget.remaining -= token.length;
      if (budget.remaining < 0) {
        truncated = true;
        break;
      }
    }
    const hitTokenCap = tokenEnd === tokenLimit && tokenLimit < text.length;
    out += token;
    cursor = tokenEnd;

    const nextChar = text.charAt(cursor);
    const canonicalToken = tokenHasEscape
      ? canonicalizeCommonAsciiEscapes(token)
      : token;
    const shouldContinue =
      step === 0 &&
      canBridgeKeySeparator &&
      !/https?:\/\//i.test(token) &&
      SEPARATOR_TOKEN_PATTERN.test(canonicalToken);
    if (hitTokenCap && (shouldContinue || step > 0 || tokenHasEscape)) {
      truncated = true;
      break;
    }
    if (!shouldContinue) {
      break;
    }
    if (nextChar === '"' || nextChar === "'") {
      continue;
    }
    const ws = skipPythonSpacesOrEscapes({
      text,
      from: cursor,
      budget: whitespaceBudget,
    });
    hadEscape ||= ws.hadEscape;
    if (ws.truncated) {
      truncated = true;
      break;
    }
    if (ws.next === cursor) {
      break;
    }
    cursor = ws.next;
    out += ws.hint;
  }
  return {tail: out, truncated, hadEscape};
}

function shouldRedactBasicToken(encoded: string): boolean {
  if (encoded.length > MAX_BASIC_AUTH_TOKEN_CHARS) {
    return true;
  }
  let decoded: Buffer;
  try {
    decoded = strictBase64Decode(encoded);
  } catch {
    return false;
  }
  return encoded.includes('=') || decoded.includes(0x3a);
}

function hasClosingQuote(value: string, quote: string): boolean {
  if (value.length < 2 || !value.endsWith(quote)) {
    return false;
  }
  let backslashes = 0;
  for (let i = value.length - 2; i >= 1 && value.charAt(i) === '\\'; i -= 1) {
    backslashes += 1;
  }
  return backslashes % 2 === 0;
}

function applyTrackedEdits(
  state: TrackedRedactionState,
  edits: ReadonlyArray<TextEdit>,
): void {
  if (edits.length === 0) {
    return;
  }
  let nextText = '';
  const nextOrigins: Array<number> = [];
  let cursor = 0;
  for (const edit of edits) {
    if (edit.start > cursor) {
      nextText += state.text.slice(cursor, edit.start);
      for (let i = cursor; i < edit.start; i += 1) {
        nextOrigins.push(state.origins[i] ?? -1);
      }
    }
    for (let i = edit.start; i < edit.end; i += 1) {
      const origin = state.origins[i] ?? -1;
      if (origin >= 0) {
        state.redacted[origin] = true;
      }
    }
    nextText += edit.replacement;
    for (let i = 0; i < edit.replacement.length; i += 1) {
      nextOrigins.push(-1);
    }
    cursor = edit.end;
  }
  if (cursor < state.text.length) {
    nextText += state.text.slice(cursor);
    for (let i = cursor; i < state.text.length; i += 1) {
      nextOrigins.push(state.origins[i] ?? -1);
    }
  }
  state.text = nextText;
  state.origins = nextOrigins;
}

function runTrackedPrefixPass({
  state,
  pattern,
  shouldRedactValue,
}: {
  state: TrackedRedactionState;
  pattern: RegExp;
  shouldRedactValue?: (value: string) => boolean;
}): void {
  const edits: Array<TextEdit> = [];
  const savedLastIndex = pattern.lastIndex;
  pattern.lastIndex = 0;
  try {
    let match = pattern.exec(state.text);
    while (match !== null) {
      const prefix = match.groups?.['prefix'] ?? '';
      const value = match.groups?.['value'] ?? '';
      if (shouldRedactValue === undefined || shouldRedactValue(value)) {
        edits.push({
          start: match.index + prefix.length,
          end: match.index + match[0].length,
          replacement: REDACTED,
        });
      }
      if (match[0].length === 0) {
        pattern.lastIndex += 1;
      }
      match = pattern.exec(state.text);
    }
  } finally {
    pattern.lastIndex = savedLastIndex;
  }
  applyTrackedEdits(state, edits);
}

function redactTailTracking(head: string, tail: string): Array<boolean> {
  const origins = new Array<number>(head.length).fill(-1);
  for (let i = 0; i < tail.length; i += 1) {
    origins.push(i);
  }
  const state: TrackedRedactionState = {
    text: head + tail,
    origins,
    redacted: new Array<boolean>(tail.length).fill(false),
  };
  runTrackedPrefixPass({state, pattern: AUTH_HEADER_PATTERN});
  runTrackedPrefixPass({state, pattern: BEARER_TOKEN_PATTERN});
  runTrackedPrefixPass({
    state,
    pattern: BASIC_TOKEN_PATTERN,
    shouldRedactValue: shouldRedactBasicToken,
  });
  for (const pattern of [
    AUTH_RESPONSE_URI_PATTERN,
    SENSITIVE_TEXT_KEY_PATTERN,
  ]) {
    const edits: Array<TextEdit> = [];
    redactKeyValueMatches({text: state.text, pattern, edits});
    applyTrackedEdits(state, edits);
  }
  return state.redacted;
}

function urlTailHidesSecret({
  text,
  value,
  valueEnd,
  valueHasEscape,
  canonicalValue,
  unclosedQuote,
  budget,
  whitespaceBudget,
  valueCostState,
}: {
  text: string;
  value: string;
  valueEnd: number;
  valueHasEscape: boolean;
  canonicalValue: string;
  unclosedQuote?: '"' | "'";
  budget: Budget;
  whitespaceBudget: Budget;
  valueCostState: {charged: boolean};
}): boolean {
  const {
    tail: rawTail,
    truncated,
    hadEscape: skippedEscape,
  } = sliceTrailingUrlContext({
    text,
    value,
    valueEnd,
    valueHasEscape,
    canonicalValue,
    unclosedQuote,
    budget,
    whitespaceBudget,
  });
  if (truncated) {
    return true;
  }
  if (rawTail === '') {
    return false;
  }
  const tailHasEscape =
    skippedEscape || rawTail.includes('\\') || rawTail.includes('%');
  if (canonicalValue === value && !tailHasEscape) {
    return false;
  }
  const {text: canonicalTail, spans: tailSpans} =
    rawTail.includes('\\') || rawTail.includes('%')
      ? decodeCommonAsciiEscapes(rawTail, true)
      : {
          text: rawTail,
          spans: Array.from({length: rawTail.length}, (_, i) => ({
            start: i,
            end: i + 1,
          })),
        };
  if (canonicalValue === value && !skippedEscape && canonicalTail === rawTail) {
    return false;
  }
  if (!valueCostState.charged) {
    valueCostState.charged = true;
    budget.remaining -= value.length;
    if (budget.remaining < 0) {
      return true;
    }
  }
  const rawRedacted = redactTailTracking(REDACTED, rawTail);
  const decodedRedacted = redactTailTracking(canonicalValue, canonicalTail);
  for (let i = 0; i < canonicalTail.length; i += 1) {
    if (!decodedRedacted[i]) {
      continue;
    }
    const span = tailSpans[i];
    if (span === undefined) {
      continue;
    }
    for (let r = span.start; r < span.end; r += 1) {
      if (!rawRedacted[r]) {
        return true;
      }
    }
  }
  return false;
}

function hidesEscapedSensitiveMarker({
  text,
  value,
  valueEnd,
  budget,
  whitespaceBudget,
}: {
  text: string;
  value: string;
  valueEnd: number;
  budget: Budget;
  whitespaceBudget: Budget;
}): boolean {
  if (!/^https?:\/\//i.test(value)) {
    return false;
  }
  const valueHasEscape = value.includes('\\') || value.includes('%');
  const canonicalValue = valueHasEscape
    ? canonicalizeCommonAsciiEscapes(value)
    : value;
  const schemeEnd = value.indexOf('://') + 3;
  if (!SENSITIVE_KEYWORD_HINT_PATTERN.test(canonicalValue.slice(schemeEnd))) {
    return false;
  }
  if (!valueHasEscape && !hasTrailingUrlKey(value, false)) {
    return false;
  }
  if (!hasPotentialTailExtension(canonicalValue)) {
    return false;
  }
  if (budget.remaining <= 0) {
    return true;
  }
  const valueCostState = {charged: false};
  const unclosedQuotes =
    findUnclosedQuotedInternalOrTempKeyQuotes(canonicalValue);
  if (unclosedQuotes.length <= 1) {
    return urlTailHidesSecret({
      text,
      value,
      valueEnd,
      valueHasEscape,
      canonicalValue,
      unclosedQuote: unclosedQuotes[0],
      budget,
      whitespaceBudget,
      valueCostState,
    });
  }
  return unclosedQuotes.some((unclosedQuote) =>
    urlTailHidesSecret({
      text,
      value,
      valueEnd,
      valueHasEscape,
      canonicalValue,
      unclosedQuote,
      budget,
      whitespaceBudget,
      valueCostState,
    }),
  );
}

function redactKeyValueMatches({
  text,
  pattern,
  checkUrlEscapes = false,
  edits,
}: {
  text: string;
  pattern: RegExp;
  checkUrlEscapes?: boolean;
  edits?: Array<TextEdit>;
}): {text: string; failClosed: boolean} {
  const savedLastIndex = pattern.lastIndex;
  pattern.lastIndex = 0;
  try {
    const lookaheadBudget: Budget = {
      remaining: Math.max(MIN_CONTAINER_LOOKAHEAD_CHARS, text.length * 2),
    };
    const whitespaceBudget: Budget = {
      remaining: Math.max(MIN_CONTAINER_LOOKAHEAD_CHARS, text.length * 2),
    };
    const tailBudget: Budget = {
      remaining: Math.min(
        MAX_TAIL_INSPECT_CHARS,
        Math.max(MIN_CONTAINER_LOOKAHEAD_CHARS, text.length * 2),
      ),
    };
    let result = '';
    let lastIndex = 0;
    let match = pattern.exec(text);
    while (match !== null) {
      const groups = match.groups;
      const prefix =
        groups?.['prefix'] ??
        groups?.['internalPrefix'] ??
        groups?.['sensitivePrefix'] ??
        '';
      const value =
        groups?.['value'] ??
        groups?.['internalValue'] ??
        groups?.['sensitiveValue'] ??
        '';
      const valueStart = match.index + prefix.length;
      const firstChar = text.charAt(valueStart);
      if (
        (firstChar === '{' || firstChar === '[') &&
        !text.startsWith(REDACTED, valueStart)
      ) {
        const containerEnd = scanBalancedContainerEnd(
          text,
          valueStart,
          lookaheadBudget,
        );
        edits?.push({
          start: valueStart,
          end: containerEnd,
          replacement: REDACTED,
        });
        if (edits === undefined) {
          result += text.slice(lastIndex, valueStart) + REDACTED;
          lastIndex = containerEnd;
        }
        pattern.lastIndex = containerEnd;
        match = pattern.exec(text);
        continue;
      }
      if (text.startsWith(REDACTED, valueStart)) {
        const afterRedacted = valueStart + REDACTED.length;
        const trailingChar = text.charAt(afterRedacted);
        if (trailingChar === '{' || trailingChar === '[') {
          const containerEnd = scanBalancedContainerEnd(
            text,
            afterRedacted,
            lookaheadBudget,
          );
          edits?.push({
            start: valueStart,
            end: containerEnd,
            replacement: REDACTED,
          });
          if (edits === undefined) {
            result += text.slice(lastIndex, valueStart) + REDACTED;
            lastIndex = containerEnd;
          }
          pattern.lastIndex = containerEnd;
          match = pattern.exec(text);
          continue;
        }
        if (trailingChar === '"' || trailingChar === "'") {
          const charAfterQuote = text.charAt(afterRedacted + 1);
          if (
            charAfterQuote !== '' &&
            !isPythonSpaceOrBom(charAfterQuote) &&
            !'},];:)'.includes(charAfterQuote)
          ) {
            QUOTED_TAIL_PATTERN.lastIndex = afterRedacted;
            const quotedMatch = QUOTED_TAIL_PATTERN.exec(text);
            if (quotedMatch !== null) {
              const tailEnd = afterRedacted + quotedMatch[0].length;
              edits?.push({
                start: valueStart,
                end: tailEnd,
                replacement: REDACTED,
              });
              if (edits === undefined) {
                result += text.slice(lastIndex, valueStart) + REDACTED;
                lastIndex = tailEnd;
              }
              pattern.lastIndex = tailEnd;
              match = pattern.exec(text);
              continue;
            }
          }
        }
        if (value === REDACTED) {
          match = pattern.exec(text);
          continue;
        }
      }
      const matchEnd = match.index + match[0].length;
      if (
        checkUrlEscapes &&
        groups?.['internalValue'] !== undefined &&
        hidesEscapedSensitiveMarker({
          text,
          value,
          valueEnd: matchEnd,
          budget: tailBudget,
          whitespaceBudget,
        })
      ) {
        return {text: REDACTED_SENSITIVE_TEXT, failClosed: true};
      }
      const quote =
        value.startsWith('"') || value.startsWith("'") ? value.charAt(0) : '';
      if (edits !== undefined) {
        if (quote === '') {
          edits.push({start: valueStart, end: matchEnd, replacement: REDACTED});
        } else if (value !== `${quote}${REDACTED}${quote}`) {
          const closed = hasClosingQuote(value, quote);
          edits.push({
            start: closed ? valueStart + 1 : valueStart,
            end: closed ? matchEnd - 1 : matchEnd,
            replacement: REDACTED,
          });
        }
      } else {
        result +=
          text.slice(lastIndex, valueStart) + `${quote}${REDACTED}${quote}`;
        lastIndex = matchEnd;
      }
      match = pattern.exec(text);
    }
    return {
      text: lastIndex === 0 ? text : result + text.slice(lastIndex),
      failClosed: false,
    };
  } finally {
    pattern.lastIndex = savedLastIndex;
  }
}

function redactSensitivePatterns(text: string): PatternRedaction {
  const sanitized = text
    .replaceAll(
      AUTH_HEADER_PATTERN,
      (...args: Array<unknown>) => `${groupsOf(args).prefix}${REDACTED}`,
    )
    .replaceAll(
      BEARER_TOKEN_PATTERN,
      (...args: Array<unknown>) => `${groupsOf(args).prefix}${REDACTED}`,
    )
    .replaceAll(
      BASIC_TOKEN_PATTERN,
      (match: string, ...args: Array<unknown>) => {
        const {prefix, value: encoded} = groupsOf(args);
        return shouldRedactBasicToken(encoded) ? `${prefix}${REDACTED}` : match;
      },
    );
  const authUriRedaction = redactKeyValueMatches({
    text: sanitized,
    pattern: AUTH_RESPONSE_URI_PATTERN,
  });
  const sensitiveKeyRedaction = redactKeyValueMatches({
    text: authUriRedaction.text,
    pattern: SENSITIVE_TEXT_KEY_PATTERN,
    checkUrlEscapes: true,
  });
  if (sensitiveKeyRedaction.failClosed) {
    return {text: REDACTED_SENSITIVE_TEXT, changed: true, failClosed: true};
  }
  return {
    text: sensitiveKeyRedaction.text,
    changed: sensitiveKeyRedaction.text !== text,
    failClosed: false,
  };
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
  if (patterns.failClosed) {
    return {text: REDACTED_SENSITIVE_TEXT, isTruncated: true};
  }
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
