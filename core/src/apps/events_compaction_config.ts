/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  type BaseEventsSummarizer,
  isBaseEventsSummarizer,
} from './base_events_summarizer.js';

/** Allowed option keys on {@link EventsCompactionConfig}. */
const ALLOWED_EVENTS_COMPACTION_CONFIG_KEYS = new Set([
  'summarizer',
  'compactionInterval',
  'overlapSize',
]);

/**
 * Tracks frozen {@link EventsCompactionConfig} instances produced by
 * {@link createEventsCompactionConfig} so repeated normalization across `App`,
 * `Runner`, and `InvocationContext` reuses the validated object directly.
 */
const RESOLVED_EVENTS_COMPACTION_CONFIGS = new WeakMap<
  object,
  EventsCompactionConfig
>();

/**
 * Configuration for sliding-window event compaction on an application or
 * runner.
 */
export interface EventsCompactionConfig {
  /**
   * Optional event summarizer used to produce compacted events. When omitted,
   * sliding-window compaction builds an {@link LlmEventSummarizer} from the
   * root `LlmAgent`'s `canonicalModel`.
   */
  readonly summarizer?: BaseEventsSummarizer;

  /**
   * Number of new completed invocations since the last compacted range that
   * triggers compaction. Must be a finite safe integer greater than or equal
   * to `1`.
   */
  readonly compactionInterval: number;

  /**
   * Number of preceding invocations to include before the first new invocation
   * so consecutive compacted summaries overlap and preserve continuity. Must
   * be a finite safe integer greater than or equal to `0`.
   */
  readonly overlapSize: number;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null) {
    return false;
  }
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function validateIntegerOption(
  value: unknown,
  field: string,
  min: number,
): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value)) {
    throw new RangeError(
      `EventsCompactionConfig.${field} must be a finite safe integer.`,
    );
  }
  if (value < min) {
    throw new RangeError(
      `EventsCompactionConfig.${field} must be greater than or equal to ${min}, got ${value}.`,
    );
  }
  return value;
}

/**
 * Validates and normalizes an {@link EventsCompactionConfig} into a frozen
 * configuration object.
 *
 * @param params Sliding-window event compaction configuration.
 * @returns A frozen, validated {@link EventsCompactionConfig}.
 */
export function createEventsCompactionConfig(
  params: EventsCompactionConfig,
): EventsCompactionConfig {
  if (typeof params === 'object' && params !== null) {
    const existing = RESOLVED_EVENTS_COMPACTION_CONFIGS.get(params);
    if (existing !== undefined) {
      return existing;
    }
  }

  if (!isPlainObject(params)) {
    throw new TypeError('EventsCompactionConfig must be a plain object.');
  }

  for (const key of Object.keys(params)) {
    if (!ALLOWED_EVENTS_COMPACTION_CONFIG_KEYS.has(key)) {
      throw new Error(
        `Unknown EventsCompactionConfig option '${key}'. Allowed options: ${[...ALLOWED_EVENTS_COMPACTION_CONFIG_KEYS].join(', ')}.`,
      );
    }
  }

  const compactionInterval = validateIntegerOption(
    params.compactionInterval,
    'compactionInterval',
    1,
  );
  const overlapSize = validateIntegerOption(
    params.overlapSize,
    'overlapSize',
    0,
  );

  if (
    params.summarizer !== undefined &&
    !isBaseEventsSummarizer(params.summarizer)
  ) {
    throw new TypeError(
      'EventsCompactionConfig.summarizer must be a BaseEventsSummarizer instance.',
    );
  }

  const resolved: EventsCompactionConfig = Object.freeze({
    compactionInterval,
    overlapSize,
    ...(params.summarizer !== undefined ? {summarizer: params.summarizer} : {}),
  });
  RESOLVED_EVENTS_COMPACTION_CONFIGS.set(resolved, resolved);
  return resolved;
}
