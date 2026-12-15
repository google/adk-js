/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {resolveTelemetryConfig, type TelemetryConfig} from './config.js';

/**
 * Convert any JavaScript object to a JSON-serializable string.
 *
 * @param obj The object to serialize.
 * @returns The JSON-serialized object string or '<not serializable>' if the object cannot be serialized.
 */
export function safeJsonSerialize(obj: unknown): string {
  try {
    return JSON.stringify(obj, (_key, value: unknown) =>
      typeof value === 'bigint' ? '<not serializable>' : value,
    );
  } catch (_e: unknown) {
    return '<not serializable>';
  }
}

/**
 * Determines whether to add live request content to the `send_data` span.
 *
 * Defaults to `true` unless `ADK_CAPTURE_MESSAGE_CONTENT_IN_SPANS` trims and
 * lowercases to `'false'` or `'0'`, or `overrides.captureMessageContent` is
 * set when `ADK_TELEMETRY_IGNORE_RUN_CONFIG` is not enabled.
 */
export function shouldAddRequestResponseToSpans(
  overrides?: TelemetryConfig,
): boolean {
  return resolveTelemetryConfig(overrides).addContentToLegacySpans;
}
