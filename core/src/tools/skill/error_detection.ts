/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {isPlainObject} from '../../utils/content_utils.js';

/**
 * Detects a telemetry error classification from a skill script
 * `CodeExecutionResult`-shaped response with non-empty trimmed `stderr` and
 * empty trimmed `stdout`.
 *
 * `CodeExecutionResult` does not carry `exitCode` yet, so the `stderr`/`stdout`
 * fallback detects script failures when no exit code is available; it can
 * classify a stderr-only successful run as failed or miss a crash after
 * `stdout` was written.
 */
export function detectSkillScriptErrorInResponse(
  response: unknown,
): string | undefined {
  if (
    isPlainObject(response) &&
    Object.hasOwn(response, 'stderr') &&
    Object.hasOwn(response, 'stdout') &&
    typeof response['stderr'] === 'string' &&
    typeof response['stdout'] === 'string' &&
    response['stderr'].trim().length > 0 &&
    response['stdout'].trim().length === 0
  ) {
    return 'SKILL_SCRIPT_EXECUTION_ERROR';
  }
  return undefined;
}
