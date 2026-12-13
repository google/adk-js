/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import type {Event, Session} from '@google/adk';
import {FILE_HEADERS_ONLY, formatPatch, structuredPatch} from 'diff';
import {isDeepStrictEqual} from 'node:util';
import {isPlainObject, setOwnProperty} from '../integration/recordings_yaml.js';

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

function projectPlainRecord(
  value: Record<string, unknown>,
  excludedKeys?: ReadonlySet<string>,
): Record<string, unknown> {
  const projected: Record<string, unknown> = {};
  for (const key of Object.keys(value).sort()) {
    if (excludedKeys?.has(key)) {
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
  return projectPlainRecord(value, excludedKeys);
}

function projectStateRecord(
  value: unknown,
): Record<string, unknown> | undefined {
  if (!isPlainObject(value)) {
    return undefined;
  }
  return projectPlainRecord(value, EXCLUDED_CONFIG_STATE_KEYS);
}

function projectPart(part: unknown): unknown {
  if (!isPlainObject(part)) {
    return projectPlainValue(part);
  }
  const projected: Record<string, unknown> = {};
  for (const key of Object.keys(part).sort()) {
    if (EXCLUDED_PART_KEYS.has(key)) {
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
  for (const key of Object.keys(content).sort()) {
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
  if (!isPlainObject(actions)) {
    return {};
  }
  const projected: Record<string, unknown> = {};
  for (const key of Object.keys(actions).sort()) {
    if (EXCLUDED_ACTION_KEYS.has(key)) {
      continue;
    }
    const entryValue = actions[key];
    if (key === 'stateDelta') {
      const projectedState = projectStateRecord(entryValue);
      if (projectedState && Object.keys(projectedState).length > 0) {
        setOwnProperty(projected, key, projectedState);
      }
    } else if (key === 'artifactDelta') {
      if (isPlainObject(entryValue)) {
        const projectedArtifacts = projectPlainRecord(entryValue);
        if (Object.keys(projectedArtifacts).length > 0) {
          setOwnProperty(projected, key, projectedArtifacts);
        }
      }
    } else if (entryValue !== undefined && entryValue !== null) {
      setOwnProperty(projected, key, projectPlainValue(entryValue));
    }
  }
  return projected;
}

function projectEvent(event: unknown): Record<string, unknown> {
  if (!isPlainObject(event)) {
    return {};
  }
  const projected: Record<string, unknown> = {};
  for (const key of Object.keys(event).sort()) {
    if (EXCLUDED_EVENT_KEYS.has(key)) {
      continue;
    }
    const entryValue = event[key];
    if (key === 'actions') {
      const projectedActions = projectActions(entryValue);
      if (Object.keys(projectedActions).length > 0) {
        setOwnProperty(projected, key, projectedActions);
      }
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

function formatUnifiedDiff(
  context: string,
  recordedJson: string,
  actualJson: string,
): string | undefined {
  const patch = structuredPatch(
    `recorded ${context}`,
    `actual ${context}`,
    `${recordedJson}\n`,
    `${actualJson}\n`,
    undefined,
    undefined,
    {context: DIFF_CONTEXT_LINES},
  );
  if (patch.hunks.length === 0) {
    return undefined;
  }
  return formatPatch(patch, FILE_HEADERS_ONLY).trimEnd();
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
