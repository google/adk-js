/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import type {Event, Session} from '@google/adk';
import {isDeepStrictEqual} from 'node:util';

/**
 * Result of comparing actual and recorded conformance artifacts.
 */
export interface ComparisonResult {
  /** Whether the actual and recorded artifacts match within ignored fields. */
  success: boolean;
  /** Human-readable mismatch or unified diff when `success` is `false`. */
  errorMessage?: string;
}

const EXCLUDED_CONFIG_STATE_KEYS = new Set([
  '_adk_recordings_config',
  '_adk_replay_config',
]);

const EXCLUDED_EVENT_KEYS = new Set([
  'id',
  'timestamp',
  'invocationId',
  'longRunningToolIds',
  'nodeInfo',
]);

const EXCLUDED_ACTION_KEYS = new Set([
  'requestedAuthConfigs',
  'requestedToolConfirmations',
]);

const EXCLUDED_PART_KEYS = new Set(['thoughtSignature']);

const EXCLUDED_SESSION_KEYS = new Set(['id', 'lastUpdateTime', 'events']);

const DIFF_CONTEXT_LINES = 3;
const MAX_LCS_CELLS = 4_000_000;

interface DiffOp {
  type: 'equal' | 'delete' | 'insert';
  line: string;
  aLine: number;
  bLine: number;
}

interface HunkRange {
  start: number;
  end: number;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return false;
  }
  const proto = Object.getPrototypeOf(value);
  return proto === null || proto === Object.prototype;
}

function setOwnProperty(
  target: Record<string, unknown>,
  key: string,
  value: unknown,
): void {
  Object.defineProperty(target, key, {
    value,
    writable: true,
    enumerable: true,
    configurable: true,
  });
}

function projectPlainValue(
  value: unknown,
  excludedKeys?: ReadonlySet<string>,
): unknown {
  if (Array.isArray(value)) {
    return value.map((item) => projectPlainValue(item));
  }
  if (!isPlainObject(value)) {
    return value;
  }
  const projected: Record<string, unknown> = {};
  const keys = Object.keys(value).sort();
  for (const key of keys) {
    if (!Object.hasOwn(value, key) || excludedKeys?.has(key)) {
      continue;
    }
    const entryValue = value[key];
    if (entryValue === undefined || entryValue === null) {
      continue;
    }
    setOwnProperty(projected, key, projectPlainValue(entryValue));
  }
  return projected;
}

function projectStateRecord(
  value: unknown,
): Record<string, unknown> | undefined {
  if (!isPlainObject(value)) {
    return undefined;
  }
  return projectPlainValue(value, EXCLUDED_CONFIG_STATE_KEYS) as Record<
    string,
    unknown
  >;
}

function projectPart(part: unknown): unknown {
  if (!isPlainObject(part)) {
    return projectPlainValue(part);
  }
  const projected: Record<string, unknown> = {};
  const keys = Object.keys(part).sort();
  for (const key of keys) {
    if (!Object.hasOwn(part, key) || EXCLUDED_PART_KEYS.has(key)) {
      continue;
    }
    const entryValue = part[key];
    if (entryValue === undefined || entryValue === null) {
      continue;
    }
    if (key === 'functionCall' || key === 'functionResponse') {
      setOwnProperty(
        projected,
        key,
        projectPlainValue(entryValue, new Set(['id'])),
      );
    } else {
      setOwnProperty(projected, key, projectPlainValue(entryValue));
    }
  }
  return projected;
}

function projectContent(content: unknown): unknown {
  if (!isPlainObject(content)) {
    return projectPlainValue(content);
  }
  const projected: Record<string, unknown> = {};
  const keys = Object.keys(content).sort();
  for (const key of keys) {
    if (!Object.hasOwn(content, key)) {
      continue;
    }
    const entryValue = content[key];
    if (entryValue === undefined || entryValue === null) {
      continue;
    }
    if (key === 'parts' && Array.isArray(entryValue)) {
      setOwnProperty(
        projected,
        key,
        entryValue.map((part) => projectPart(part)),
      );
    } else {
      setOwnProperty(projected, key, projectPlainValue(entryValue));
    }
  }
  return projected;
}

function projectActions(actions: unknown): Record<string, unknown> {
  const source = isPlainObject(actions) ? actions : {};
  const projected: Record<string, unknown> = {};
  const keys = new Set([...Object.keys(source), 'artifactDelta', 'stateDelta']);
  for (const key of [...keys].sort()) {
    if (EXCLUDED_ACTION_KEYS.has(key)) {
      continue;
    }
    const entryValue = Object.hasOwn(source, key) ? source[key] : undefined;
    if (key === 'stateDelta') {
      setOwnProperty(projected, key, projectStateRecord(entryValue) ?? {});
    } else if (key === 'artifactDelta') {
      setOwnProperty(
        projected,
        key,
        isPlainObject(entryValue) ? projectPlainValue(entryValue) : {},
      );
    } else if (entryValue !== undefined && entryValue !== null) {
      setOwnProperty(projected, key, projectPlainValue(entryValue));
    }
  }
  return projected;
}

function projectEvent(event: unknown): Record<string, unknown> {
  const source = isPlainObject(event) ? event : {};
  const projected: Record<string, unknown> = {};
  const keys = new Set([...Object.keys(source), 'actions']);
  for (const key of [...keys].sort()) {
    if (EXCLUDED_EVENT_KEYS.has(key)) {
      continue;
    }
    const entryValue = Object.hasOwn(source, key) ? source[key] : undefined;
    if (key === 'actions') {
      setOwnProperty(projected, key, projectActions(entryValue));
    } else if (key === 'content') {
      if (entryValue !== undefined && entryValue !== null) {
        setOwnProperty(projected, key, projectContent(entryValue));
      }
    } else if (entryValue !== undefined && entryValue !== null) {
      setOwnProperty(projected, key, projectPlainValue(entryValue));
    }
  }
  return projected;
}

function projectSession(session: unknown): Record<string, unknown> {
  const source = isPlainObject(session) ? session : {};
  const projected: Record<string, unknown> = {};
  const keys = new Set([...Object.keys(source), 'state']);
  for (const key of [...keys].sort()) {
    if (EXCLUDED_SESSION_KEYS.has(key)) {
      continue;
    }
    const entryValue = Object.hasOwn(source, key) ? source[key] : undefined;
    if (key === 'state') {
      setOwnProperty(projected, key, projectStateRecord(entryValue) ?? {});
    } else if (entryValue !== undefined && entryValue !== null) {
      setOwnProperty(projected, key, projectPlainValue(entryValue));
    }
  }
  return projected;
}

function generateMismatchMessage(
  context: string,
  actualValue: string,
  recordedValue: string,
): string {
  return (
    `${context} mismatch - \nActual: \n${actualValue} \nRecorded:` +
    ` \n${recordedValue}`
  );
}

function computeDiffOps(
  recordedLines: readonly string[],
  actualLines: readonly string[],
): DiffOp[] {
  let prefixLen = 0;
  while (
    prefixLen < recordedLines.length &&
    prefixLen < actualLines.length &&
    recordedLines[prefixLen] === actualLines[prefixLen]
  ) {
    prefixLen++;
  }

  let suffixLen = 0;
  while (
    suffixLen < recordedLines.length - prefixLen &&
    suffixLen < actualLines.length - prefixLen &&
    recordedLines[recordedLines.length - 1 - suffixLen] ===
      actualLines[actualLines.length - 1 - suffixLen]
  ) {
    suffixLen++;
  }

  const aMid = recordedLines.slice(prefixLen, recordedLines.length - suffixLen);
  const bMid = actualLines.slice(prefixLen, actualLines.length - suffixLen);

  const ops: DiffOp[] = [];
  for (let i = 0; i < prefixLen; i++) {
    ops.push({
      type: 'equal',
      line: recordedLines[i],
      aLine: i + 1,
      bLine: i + 1,
    });
  }

  const m = aMid.length;
  const n = bMid.length;
  if (m * n <= MAX_LCS_CELLS) {
    const stride = n + 1;
    const dp = new Int32Array((m + 1) * stride);
    for (let i = m - 1; i >= 0; i--) {
      for (let j = n - 1; j >= 0; j--) {
        if (aMid[i] === bMid[j]) {
          dp[i * stride + j] = 1 + dp[(i + 1) * stride + (j + 1)];
        } else {
          const down = dp[(i + 1) * stride + j];
          const right = dp[i * stride + (j + 1)];
          dp[i * stride + j] = down >= right ? down : right;
        }
      }
    }

    let i = 0;
    let j = 0;
    while (i < m && j < n) {
      if (aMid[i] === bMid[j]) {
        ops.push({
          type: 'equal',
          line: aMid[i],
          aLine: prefixLen + i + 1,
          bLine: prefixLen + j + 1,
        });
        i++;
        j++;
      } else if (dp[(i + 1) * stride + j] >= dp[i * stride + (j + 1)]) {
        ops.push({
          type: 'delete',
          line: aMid[i],
          aLine: prefixLen + i + 1,
          bLine: prefixLen + j + 1,
        });
        i++;
      } else {
        ops.push({
          type: 'insert',
          line: bMid[j],
          aLine: prefixLen + i + 1,
          bLine: prefixLen + j + 1,
        });
        j++;
      }
    }
    while (i < m) {
      ops.push({
        type: 'delete',
        line: aMid[i],
        aLine: prefixLen + i + 1,
        bLine: prefixLen + j + 1,
      });
      i++;
    }
    while (j < n) {
      ops.push({
        type: 'insert',
        line: bMid[j],
        aLine: prefixLen + i + 1,
        bLine: prefixLen + j + 1,
      });
      j++;
    }
  } else {
    for (let i = 0; i < m; i++) {
      ops.push({
        type: 'delete',
        line: aMid[i],
        aLine: prefixLen + i + 1,
        bLine: prefixLen + 1,
      });
    }
    for (let j = 0; j < n; j++) {
      ops.push({
        type: 'insert',
        line: bMid[j],
        aLine: prefixLen + m + 1,
        bLine: prefixLen + j + 1,
      });
    }
  }

  const aSuffixStart = recordedLines.length - suffixLen;
  const bSuffixStart = actualLines.length - suffixLen;
  for (let i = 0; i < suffixLen; i++) {
    ops.push({
      type: 'equal',
      line: recordedLines[aSuffixStart + i],
      aLine: aSuffixStart + i + 1,
      bLine: bSuffixStart + i + 1,
    });
  }

  return ops;
}

function formatRangeUnified(start: number, count: number): string {
  if (count === 1) {
    return String(start);
  }
  return `${count === 0 ? start - 1 : start},${count}`;
}

function formatUnifiedDiff(
  context: string,
  recordedJson: string,
  actualJson: string,
): string | undefined {
  const recordedLines = recordedJson.split('\n');
  const actualLines = actualJson.split('\n');
  const ops = computeDiffOps(recordedLines, actualLines);

  const changeRanges: HunkRange[] = [];
  for (let idx = 0; idx < ops.length; idx++) {
    if (ops[idx].type === 'equal') {
      continue;
    }
    const start = Math.max(0, idx - DIFF_CONTEXT_LINES);
    const end = Math.min(ops.length, idx + DIFF_CONTEXT_LINES + 1);
    const previous = changeRanges[changeRanges.length - 1];
    if (previous && start <= previous.end) {
      previous.end = Math.max(previous.end, end);
    } else {
      changeRanges.push({start, end});
    }
  }

  if (changeRanges.length === 0) {
    return undefined;
  }

  const outputLines: string[] = [
    `--- recorded ${context}`,
    `+++ actual ${context}`,
  ];

  for (const range of changeRanges) {
    const slice = ops.slice(range.start, range.end);
    const first = slice[0];
    let aCount = 0;
    let bCount = 0;
    for (const op of slice) {
      if (op.type === 'equal' || op.type === 'delete') {
        aCount++;
      }
      if (op.type === 'equal' || op.type === 'insert') {
        bCount++;
      }
    }
    outputLines.push(
      `@@ -${formatRangeUnified(first.aLine, aCount)} +${formatRangeUnified(first.bLine, bCount)} @@`,
    );
    for (const op of slice) {
      const prefix =
        op.type === 'delete' ? '-' : op.type === 'insert' ? '+' : ' ';
      outputLines.push(`${prefix}${op.line}`);
    }
  }

  return outputLines.join('\n');
}

function generateDiffMessage(
  context: string,
  actualProjected: Record<string, unknown>,
  recordedProjected: Record<string, unknown>,
): string {
  const actualJson = JSON.stringify(actualProjected, null, 2);
  const recordedJson = JSON.stringify(recordedProjected, null, 2);
  const unifiedDiff = formatUnifiedDiff(context, recordedJson, actualJson);
  if (unifiedDiff !== undefined) {
    return `${context} mismatch:\n${unifiedDiff}`;
  }
  return generateMismatchMessage(context, actualJson, recordedJson);
}

function compareEvent(
  actualEvent: Event,
  recordedEvent: Event,
  index: number,
): ComparisonResult {
  const actualProjected = projectEvent(actualEvent);
  const recordedProjected = projectEvent(recordedEvent);
  if (!isDeepStrictEqual(actualProjected, recordedProjected)) {
    return {
      success: false,
      errorMessage: generateDiffMessage(
        `event ${index}`,
        actualProjected,
        recordedProjected,
      ),
    };
  }
  return {success: true};
}

/**
 * Compares actual and recorded `Event` lists, ignoring per-run volatile
 * identifiers and conformance plugin config entries.
 */
export function compareEvents(
  actualEvents: readonly Event[],
  recordedEvents: readonly Event[],
): ComparisonResult {
  if (actualEvents.length !== recordedEvents.length) {
    return {
      success: false,
      errorMessage: generateMismatchMessage(
        'Event count',
        String(actualEvents.length),
        String(recordedEvents.length),
      ),
    };
  }

  for (let i = 0; i < actualEvents.length; i++) {
    const result = compareEvent(actualEvents[i], recordedEvents[i], i);
    if (!result.success) {
      return result;
    }
  }

  return {success: true};
}

/**
 * Compares actual and recorded `Session` objects, ignoring session IDs, update
 * timestamps, events, and conformance plugin state entries.
 */
export function compareSession(
  actualSession: Session,
  recordedSession: Session,
): ComparisonResult {
  const actualProjected = projectSession(actualSession);
  const recordedProjected = projectSession(recordedSession);
  if (!isDeepStrictEqual(actualProjected, recordedProjected)) {
    return {
      success: false,
      errorMessage: generateDiffMessage(
        'session',
        actualProjected,
        recordedProjected,
      ),
    };
  }
  return {success: true};
}
