/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {formatError} from '../../utils/error_utils.js';

const DEFAULT_MAX_LOG_LENGTH = 64;

const UNSAFE_LOG_CHAR_PATTERN = /[\u007f-\u009f\p{Cf}\p{Zl}\p{Zp}]/gu;

function coerceToLogString(value: unknown): string {
  if (typeof value === 'string') {
    return value;
  }
  try {
    return String(value);
  } catch {
    return '[unserializable]';
  }
}

function escapeCodePointForJson(ch: string): string {
  let out = '';
  for (let i = 0; i < ch.length; i++) {
    out += `\\u${ch.charCodeAt(i).toString(16).padStart(4, '0')}`;
  }
  return out;
}

/**
 * Formats an unknown thrown value into a string without throwing on null,
 * undefined, symbols, null-prototype objects, or throwing getters.
 */
export function safeFormatError(error: unknown): string {
  try {
    return formatError(error);
  } catch {
    return coerceToLogString(error);
  }
}

/**
 * Safely coerces, truncates, and escapes an untrusted value before logging it.
 */
export function sanitizeForLog(
  value: unknown,
  maxLength = DEFAULT_MAX_LOG_LENGTH,
): string {
  const raw = coerceToLogString(value);
  const limit = Number.isFinite(maxLength) && maxLength > 0 ? maxLength : 0;
  const truncated = raw.length > limit ? `${raw.slice(0, limit)}...` : raw;
  return JSON.stringify(truncated).replace(
    UNSAFE_LOG_CHAR_PATTERN,
    escapeCodePointForJson,
  );
}
