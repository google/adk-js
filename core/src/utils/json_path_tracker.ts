/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import type {PartialArg} from '@google/genai';

const MAX_ARRAY_INDEX = 10_000;

/**
 * Property keys rejected during JSONPath traversal and assignment to prevent
 * prototype pollution.
 */
export const UNSAFE_PROPERTY_KEYS: ReadonlySet<string> = new Set([
  '__proto__',
  'constructor',
  'prototype',
]);

const JSON_PATH_TOKEN_RE =
  /\[\s*(\d+)\s*\]|\['((?:[^'\\]|\\.)*)'\]|\["((?:[^"\\]|\\.)*)"\]|(?:^|\.)((?:[^.[\]\\]|\\.)+)/gy;

const SIMPLE_IDENTIFIER_KEY_RE = /^[a-zA-Z_][a-zA-Z0-9_]*$/;

const JSON_HIGH_SURROGATE_ESCAPE_RE = /\\u[dD][89aAbB][0-9a-fA-F]{2}$/;

const JSON_PATH_UNESCAPE_RE = /\\u([0-9a-fA-F]{4})|\\(.)/g;

const JSON_PATH_ESCAPE_REPLACEMENTS = new Map<string, string>([
  ['\\', '\\\\'],
  ["'", "\\'"],
  ['\n', '\\n'],
  ['\r', '\\r'],
  ['\t', '\\t'],
  ['\b', '\\b'],
  ['\f', '\\f'],
]);

const JSON_PATH_UNESCAPE_REPLACEMENTS = new Map<string, string>([
  ['n', '\n'],
  ['r', '\r'],
  ['t', '\t'],
  ['b', '\b'],
  ['f', '\f'],
]);

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return false;
  }
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function unescapeJsonPathString(value: string): string {
  return value.replace(
    JSON_PATH_UNESCAPE_RE,
    (_match, hex: string | undefined, escaped: string | undefined) => {
      if (hex !== undefined) {
        return String.fromCharCode(Number.parseInt(hex, 16));
      }
      if (escaped !== undefined) {
        return JSON_PATH_UNESCAPE_REPLACEMENTS.get(escaped) ?? escaped;
      }
      return '';
    },
  );
}

/**
 * Appends an object key to a JSONPath expression using dot notation for
 * simple identifiers and single-quoted bracket notation otherwise.
 */
export function appendJsonPathKey(path: string, key: string): string {
  if (SIMPLE_IDENTIFIER_KEY_RE.test(key)) {
    return `${path}.${key}`;
  }
  const escaped = key.replace(
    /[\\'\n\r\t\b\f]/g,
    (ch) => JSON_PATH_ESCAPE_REPLACEMENTS.get(ch) ?? ch,
  );
  return `${path}['${escaped}']`;
}

/**
 * Parses a JSONPath string into an ordered sequence of object keys and array
 * indices. Returns an empty path if a token is malformed or too deep.
 */
export function parseJsonPath(
  jsonPath: string,
  maxDepth = Infinity,
): Array<string | number> {
  const path = jsonPath.startsWith('$') ? jsonPath.slice(1) : jsonPath;
  const result: Array<string | number> = [];
  // The sticky matcher stops at the first gap instead of skipping bad tokens.
  let consumed = 0;
  for (const match of path.matchAll(JSON_PATH_TOKEN_RE)) {
    if (result.length >= maxDepth) {
      return [];
    }
    consumed += match[0].length;
    if (match[1] !== undefined) {
      result.push(Number.parseInt(match[1], 10));
    } else if (match[2] !== undefined) {
      result.push(unescapeJsonPathString(match[2]));
    } else if (match[3] !== undefined) {
      result.push(unescapeJsonPathString(match[3]));
    } else if (match[4] !== undefined) {
      result.push(unescapeJsonPathString(match[4]));
    }
  }
  return consumed === path.length ? result : [];
}

/**
 * Retrieves the value at `parsedPath` from `target`, returning
 * `[value, true]` when found or `[undefined, false]` otherwise.
 */
export function getValueByJsonPath(
  target: unknown,
  parsedPath: ReadonlyArray<string | number>,
): [unknown, boolean] {
  let current: unknown = target;
  for (const part of parsedPath) {
    if (typeof part === 'string') {
      if (
        !UNSAFE_PROPERTY_KEYS.has(part) &&
        isPlainObject(current) &&
        Object.hasOwn(current, part)
      ) {
        current = current[part];
      } else {
        return [undefined, false];
      }
    } else if (
      Array.isArray(current) &&
      Number.isInteger(part) &&
      part >= 0 &&
      part < current.length
    ) {
      current = current[part];
    } else {
      return [undefined, false];
    }
  }
  return [current, true];
}

function isSafeWritablePath(
  parsedPath: ReadonlyArray<string | number>,
): boolean {
  if (parsedPath.length === 0) {
    return false;
  }
  let totalArraySlots = 0;
  for (const part of parsedPath) {
    if (typeof part === 'string') {
      if (UNSAFE_PROPERTY_KEYS.has(part)) {
        return false;
      }
    } else if (!Number.isInteger(part) || part < 0 || part > MAX_ARRAY_INDEX) {
      return false;
    } else {
      totalArraySlots += part + 1;
      if (totalArraySlots > MAX_ARRAY_INDEX + 1) {
        return false;
      }
    }
  }
  return true;
}

/**
 * Sets `value` at `parsedPath` inside `target`, creating intermediate objects
 * or arrays and ignoring unsafe keys or out-of-bounds array indices.
 * An optional shared budget limits newly allocated slots across writes.
 */
export function setValueByJsonPath(
  target: Record<string, unknown> | unknown[],
  parsedPath: ReadonlyArray<string | number>,
  value: unknown,
  arrayBudget?: {remaining: number},
): void {
  if (!isSafeWritablePath(parsedPath)) {
    return;
  }

  // Check growth before creating any containers. Reusing an existing array
  // slot costs nothing, including when appending another string chunk.
  let newSlots = 0;
  if (arrayBudget) {
    let existing: unknown = target;
    for (const part of parsedPath) {
      if (typeof part === 'number') {
        const length = Array.isArray(existing) ? existing.length : 0;
        newSlots += Math.max(0, part + 1 - length);
        if (newSlots > arrayBudget.remaining) {
          return;
        }
      }
      if (existing !== undefined) {
        [existing] = getValueByJsonPath(existing, [part]);
      }
    }
  }

  let current: unknown = target;
  for (let i = 0; i < parsedPath.length - 1; i++) {
    const part = parsedPath[i];
    const nextPart = parsedPath[i + 1];

    if (typeof part === 'string') {
      if (!isPlainObject(current)) {
        return;
      }
      if (!Object.hasOwn(current, part)) {
        current[part] = typeof nextPart === 'number' ? [] : {};
      }
      current = current[part];
    } else {
      if (!Array.isArray(current)) {
        return;
      }
      while (current.length <= part) {
        current.push(null);
      }
      if (current[part] === null || current[part] === undefined) {
        current[part] = typeof nextPart === 'number' ? [] : {};
      }
      current = current[part];
    }
  }

  const lastPart = parsedPath[parsedPath.length - 1];
  if (typeof lastPart === 'string') {
    if (!isPlainObject(current)) {
      return;
    }
    current[lastPart] = value;
  } else {
    if (!Array.isArray(current)) {
      return;
    }
    while (current.length <= lastPart) {
      current.push(null);
    }
    current[lastPart] = value;
  }
  if (arrayBudget) {
    arrayBudget.remaining -= newSlots;
  }
}

/**
 * Builds a `PartialArg` for a leaf value, leaving empty containers and
 * non-finite numbers valueless because `PartialArg` only encodes finite scalar
 * values.
 */
function createPartialArg(path: string, val: unknown): PartialArg {
  if (typeof val === 'string') {
    return {jsonPath: path, stringValue: val, willContinue: false};
  }
  if (typeof val === 'number') {
    if (!Number.isFinite(val)) {
      return {jsonPath: path, willContinue: false};
    }
    return {jsonPath: path, numberValue: val, willContinue: false};
  }
  if (typeof val === 'boolean') {
    return {jsonPath: path, boolValue: val, willContinue: false};
  }
  if (val === null) {
    return {jsonPath: path, nullValue: 'NULL_VALUE', willContinue: false};
  }
  return {jsonPath: path, willContinue: false};
}

function collectDiffNewValue(
  path: string,
  val: unknown,
  diffs: PartialArg[],
): void {
  if (isPlainObject(val)) {
    const entries = Object.entries(val);
    if (entries.length > 0) {
      for (const [k, v] of entries) {
        collectDiffNewValue(appendJsonPathKey(path, k), v, diffs);
      }
      return;
    }
  } else if (Array.isArray(val) && val.length > 0) {
    for (let i = 0; i < val.length; i++) {
      collectDiffNewValue(`${path}[${i}]`, val[i], diffs);
    }
    return;
  }
  diffs.push(createPartialArg(path, val));
}

function collectDiff(
  prev: unknown,
  curr: unknown,
  path: string,
  diffs: PartialArg[],
): void {
  if (isPlainObject(curr) && isPlainObject(prev)) {
    for (const [k, v] of Object.entries(curr)) {
      const currPath = appendJsonPathKey(path, k);
      if (!Object.hasOwn(prev, k)) {
        collectDiffNewValue(currPath, v, diffs);
      } else {
        collectDiff(prev[k], v, currPath, diffs);
      }
    }
    return;
  }
  if (Array.isArray(curr) && Array.isArray(prev)) {
    for (let i = 0; i < curr.length; i++) {
      const currPath = `${path}[${i}]`;
      if (i >= prev.length) {
        collectDiffNewValue(currPath, curr[i], diffs);
      } else {
        collectDiff(prev[i], curr[i], currPath, diffs);
      }
    }
    return;
  }
  if (prev !== curr) {
    if (typeof curr === 'string' && typeof prev === 'string') {
      if (curr.startsWith(prev)) {
        const delta = curr.slice(prev.length);
        if (delta) {
          diffs.push({
            jsonPath: path,
            stringValue: delta,
            willContinue: false,
          });
        }
      } else {
        diffs.push({
          jsonPath: path,
          stringValue: curr,
          willContinue: false,
        });
      }
    } else {
      collectDiffNewValue(path, curr, diffs);
    }
  }
}

function getDiff(prev: unknown, curr: unknown, path = '$'): PartialArg[] {
  const diffs: PartialArg[] = [];
  collectDiff(prev, curr, path, diffs);
  return diffs;
}

type ObjectFrameState =
  | 'expectingKeyOrEnd'
  | 'inKey'
  | 'expectingColon'
  | 'expectingValue'
  | 'inValue'
  | 'afterValue';

type ArrayFrameState = 'expectingValueOrEnd' | 'inValue' | 'afterValue';

type LexerFrame =
  | {
      kind: '{';
      state: ObjectFrameState;
      rawKey: string;
      currentKey?: string;
    }
  | {
      kind: '[';
      state: ArrayFrameState;
      index: number;
    };

function isJsonWhitespace(char: string): boolean {
  return char === ' ' || char === '\t' || char === '\n' || char === '\r';
}

function isFastPathPlainStringChunk(chunk: string): boolean {
  for (let i = 0; i < chunk.length; i++) {
    const code = chunk.charCodeAt(i);
    if (code <= 0x1f || code === 0x22 || code === 0x5c) {
      return false;
    }
  }
  return true;
}

function decodeJsonKey(raw: string): string | undefined {
  let result = '';
  for (let i = 0; i < raw.length; i++) {
    const code = raw.charCodeAt(i);
    if (code <= 0x1f) {
      return undefined;
    }
    if (code !== 0x5c) {
      result += raw[i];
      continue;
    }
    i++;
    if (i >= raw.length) {
      return undefined;
    }
    const esc = raw[i];
    if (esc === '"' || esc === '\\' || esc === '/') {
      result += esc;
    } else if (esc === 'u') {
      const hex = raw.slice(i + 1, i + 5);
      if (!/^[0-9a-fA-F]{4}$/.test(hex)) {
        return undefined;
      }
      result += String.fromCharCode(Number.parseInt(hex, 16));
      i += 4;
    } else {
      const mapped = JSON_PATH_UNESCAPE_REPLACEMENTS.get(esc);
      if (mapped === undefined) {
        return undefined;
      }
      result += mapped;
    }
  }
  return result;
}

function buildClosingSuffix(stack: ReadonlyArray<LexerFrame>): string {
  let suffix = '';
  for (let i = stack.length - 1; i >= 0; i--) {
    suffix += stack[i].kind === '{' ? '}' : ']';
  }
  return suffix;
}

/**
 * Tracks JSON paths and incremental `PartialArg` diffs across streamed JSON
 * argument fragments.
 */
export class JsonPathTracker {
  private accumulatedParts: string[] = [];
  private previousObject: Record<string, unknown> = {};
  private previousCompleted = '';
  private needReset = false;
  private stack: LexerFrame[] = [];
  private inString = false;
  private escaped = false;
  private seenOpen = false;
  private currentPath?: string;
  private parsedCurrentPath?: Array<string | number>;
  private openStringPath?: string;

  private reset(): void {
    this.accumulatedParts = [];
    this.previousObject = {};
    this.previousCompleted = '';
    this.needReset = false;
    this.stack = [];
    this.inString = false;
    this.escaped = false;
    this.seenOpen = false;
    this.currentPath = undefined;
    this.parsedCurrentPath = undefined;
    this.openStringPath = undefined;
  }

  private advanceFrameAfterValue(): void {
    const parent = this.stack[this.stack.length - 1];
    if (parent) {
      parent.state = 'afterValue';
    }
  }

  private scanChunk(chunk: string): void {
    for (let i = 0; i < chunk.length; i++) {
      const char = chunk[i];
      const top = this.stack[this.stack.length - 1];

      if (this.inString) {
        if (this.escaped) {
          this.escaped = false;
          if (top?.kind === '{' && top.state === 'inKey') {
            top.rawKey += char;
          }
        } else if (char === '\\') {
          this.escaped = true;
          if (top?.kind === '{' && top.state === 'inKey') {
            top.rawKey += char;
          }
        } else if (char === '"') {
          this.inString = false;
          if (top?.kind === '{' && top.state === 'inKey') {
            top.currentKey = decodeJsonKey(top.rawKey);
            top.rawKey = '';
            top.state = 'expectingColon';
          } else if (top && top.state === 'inValue') {
            top.state = 'afterValue';
          }
        } else if (top?.kind === '{' && top.state === 'inKey') {
          top.rawKey += char;
        }
        continue;
      }

      if (isJsonWhitespace(char)) {
        continue;
      }

      if (char === '"') {
        this.inString = true;
        if (top?.kind === '{') {
          if (top.state === 'expectingKeyOrEnd') {
            top.state = 'inKey';
            top.rawKey = '';
            top.currentKey = undefined;
          } else if (top.state === 'expectingValue') {
            top.state = 'inValue';
          }
        } else if (top?.kind === '[' && top.state === 'expectingValueOrEnd') {
          top.state = 'inValue';
        }
      } else if (char === '{') {
        this.stack.push({kind: '{', state: 'expectingKeyOrEnd', rawKey: ''});
        this.seenOpen = true;
      } else if (char === '[') {
        this.stack.push({kind: '[', state: 'expectingValueOrEnd', index: 0});
        this.seenOpen = true;
      } else if (char === '}') {
        if (top?.kind === '{') {
          this.stack.pop();
          this.advanceFrameAfterValue();
        }
      } else if (char === ']') {
        if (top?.kind === '[') {
          this.stack.pop();
          this.advanceFrameAfterValue();
        }
      } else if (char === ':') {
        if (top?.kind === '{' && top.state === 'expectingColon') {
          top.state = 'expectingValue';
        }
      } else if (char === ',') {
        if (top?.kind === '{' && top.state === 'afterValue') {
          top.state = 'expectingKeyOrEnd';
          top.currentKey = undefined;
        } else if (top?.kind === '[' && top.state === 'afterValue') {
          top.index++;
          top.state = 'expectingValueOrEnd';
        }
      } else if (top?.kind === '{' && top.state === 'expectingValue') {
        top.state = 'afterValue';
      } else if (top?.kind === '[' && top.state === 'expectingValueOrEnd') {
        top.state = 'afterValue';
      }
    }
  }

  private getActiveOpenStringPath(): string | undefined {
    if (!this.inString || this.stack.length === 0) {
      return undefined;
    }
    const top = this.stack[this.stack.length - 1];
    if (top.state !== 'inValue') {
      return undefined;
    }
    let path = '$';
    for (const frame of this.stack) {
      if (frame.kind === '{') {
        if (frame.currentKey === undefined) {
          return undefined;
        }
        path = appendJsonPathKey(path, frame.currentKey);
      } else {
        path = `${path}[${frame.index}]`;
      }
    }
    return path;
  }

  private completeJson(): string {
    if (!this.seenOpen) {
      return '';
    }

    if (this.inString) {
      if (this.escaped) {
        return '';
      }
      const prefix = this.accumulatedParts.join('');
      // A high surrogate escape needs the following low surrogate before
      // emitting UTF-8 text; only inspect the tail so long strings stay O(1).
      const escapeStart = prefix.length - 6;
      if (
        escapeStart >= 0 &&
        JSON_HIGH_SURROGATE_ESCAPE_RE.test(prefix.slice(escapeStart))
      ) {
        let i = escapeStart - 1;
        while (i >= 0 && prefix[i] === '\\') {
          i--;
        }
        if ((escapeStart - 1 - i) % 2 === 0) {
          return '';
        }
      }
      return `${prefix}"${buildClosingSuffix(this.stack)}`;
    }

    let lastNonWs = '';
    let lastPartIdx = -1;
    let lastCharIdx = -1;
    for (let i = this.accumulatedParts.length - 1; i >= 0; i--) {
      const stripped = this.accumulatedParts[i].trimEnd();
      if (stripped) {
        lastNonWs = stripped[stripped.length - 1];
        lastPartIdx = i;
        lastCharIdx = stripped.length - 1;
        break;
      }
    }

    if (!lastNonWs) {
      return '';
    }

    // Do not prematurely close a dangling colon, unterminated numeric literal,
    // or empty nested container.
    if (lastNonWs === ':' || (lastNonWs >= '0' && lastNonWs <= '9')) {
      return '';
    }
    if ((lastNonWs === '{' && this.stack.length > 1) || lastNonWs === '[') {
      return '';
    }
    if (lastNonWs === ',') {
      const prefix =
        this.accumulatedParts.slice(0, lastPartIdx).join('') +
        this.accumulatedParts[lastPartIdx].slice(0, lastCharIdx);
      return prefix + buildClosingSuffix(this.stack);
    }
    return this.accumulatedParts.join('') + buildClosingSuffix(this.stack);
  }

  /**
   * Consumes a streamed JSON fragment and returns the resulting `PartialArg`
   * updates.
   */
  handleChunk(chunk: string): PartialArg[] {
    if (!chunk) {
      return [];
    }

    if (this.needReset) {
      this.reset();
    }

    // Fast-path for plain characters inside an active string value to avoid
    // quadratic re-joining and re-parsing across small chunks.
    if (
      this.inString &&
      !this.escaped &&
      this.currentPath !== undefined &&
      this.parsedCurrentPath !== undefined &&
      isFastPathPlainStringChunk(chunk)
    ) {
      this.accumulatedParts.push(chunk);
      const [existingVal, found] = getValueByJsonPath(
        this.previousObject,
        this.parsedCurrentPath,
      );
      const baseVal =
        found && typeof existingVal === 'string' ? existingVal : '';
      setValueByJsonPath(
        this.previousObject,
        this.parsedCurrentPath,
        baseVal + chunk,
      );
      return [
        {
          jsonPath: this.currentPath,
          stringValue: chunk,
          willContinue: true,
        },
      ];
    }

    this.accumulatedParts.push(chunk);
    this.currentPath = undefined;
    this.parsedCurrentPath = undefined;

    this.scanChunk(chunk);

    if (this.seenOpen && this.stack.length === 0 && !this.inString) {
      this.needReset = true;
    }

    const completed = this.completeJson();
    if (!completed) {
      return [];
    }

    if (completed === this.previousCompleted) {
      if (!this.inString && this.openStringPath !== undefined) {
        const closedPath = this.openStringPath;
        this.openStringPath = undefined;
        return [
          {
            jsonPath: closedPath,
            stringValue: '',
            willContinue: false,
          },
        ];
      }
      return [];
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(completed);
    } catch (err: unknown) {
      if (err instanceof SyntaxError || err instanceof RangeError) {
        return [];
      }
      throw err;
    }

    if (!isPlainObject(parsed)) {
      return [];
    }

    let diffs: PartialArg[];
    try {
      diffs = getDiff(this.previousObject, parsed);
    } catch (err: unknown) {
      if (err instanceof RangeError) {
        return [];
      }
      throw err;
    }
    this.previousCompleted = completed;
    this.previousObject = parsed;

    let hasCloseSentinel = false;
    if (
      this.openStringPath !== undefined &&
      !diffs.some((diff) => diff.jsonPath === this.openStringPath)
    ) {
      diffs.unshift({
        jsonPath: this.openStringPath,
        stringValue: '',
        willContinue: false,
      });
      hasCloseSentinel = true;
    }
    this.openStringPath = undefined;

    const activeOpenPath = this.getActiveOpenStringPath();
    if (activeOpenPath !== undefined) {
      const startIndex = hasCloseSentinel ? 1 : 0;
      for (let i = startIndex; i < diffs.length; i++) {
        const diff = diffs[i];
        if (
          diff.jsonPath === activeOpenPath &&
          diff.stringValue !== undefined
        ) {
          diff.willContinue = true;
          this.openStringPath = activeOpenPath;
          const parsedPath = parseJsonPath(activeOpenPath);
          if (isSafeWritablePath(parsedPath)) {
            this.currentPath = activeOpenPath;
            this.parsedCurrentPath = parsedPath;
          }
          break;
        }
      }
    }

    return diffs;
  }
}
