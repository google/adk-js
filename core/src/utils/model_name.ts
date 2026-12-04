/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {isEnvEnabled} from './env_aware_utils.js';

const PATH_BASED_MODEL_NAME_PATTERNS: readonly RegExp[] = [
  /^projects\/[^/]+\/locations\/[^/]+\/publishers\/[^/]+\/models\/(.+)$/,
  /^apigee\/(?:[^/]+\/)?(?:[^/]+\/)?([^/]+)$/,
];

const GEMINI_1_NAME_PATTERN = /^gemini-1\.\d/;

/**
 * Extract the actual model name from either simple or path-based format.
 *
 * @param modelString Either a simple model name like "gemini-2.5-pro" or
 *     a path-based model name like "projects/.../models/gemini-2.0-flash-001",
 *     "apigee/.../gemini-2.5-flash", or "models/gemini-2.5-pro"
 * @return The extracted model name (e.g., "gemini-2.5-pro")
 */
export function extractModelName(modelString: string): string {
  for (const pattern of PATH_BASED_MODEL_NAME_PATTERNS) {
    const match = modelString.match(pattern);
    if (match) {
      return match[1];
    }
  }

  if (modelString.startsWith('models/')) {
    return modelString.slice('models/'.length);
  }

  // If it's not a path-based model, return as-is (simple model name)
  return modelString;
}

/**
 * Check if the model is a Gemini model using regex patterns.
 *
 * @param modelString Either a simple model name or path - based model name
 * @return true if it's a Gemini model, false otherwise.
 */
export function isGeminiModel(modelString: string | undefined): boolean {
  if (!modelString) {
    return false;
  }

  return extractModelName(modelString).startsWith('gemini-');
}

interface ParsedVersion {
  valid: boolean;
  major: number;
  minor: number;
  patch: number;
}

function parseVersion(versionString: string): ParsedVersion {
  if (!/^\d+(\.\d+)*$/.test(versionString)) {
    return {valid: false, major: 0, minor: 0, patch: 0};
  }
  const parts = versionString.split('.').map((part) => parseInt(part, 10));

  return {
    valid: true,
    major: parts[0],
    minor: parts.length > 1 ? parts[1] : 0,
    patch: parts.length > 2 ? parts[2] : 0,
  };
}

/**
 * Returns the major version of a `gemini-*` model.
 *
 * @param modelString Either a simple model name or path-based model name.
 * @return The major version, or `undefined` when the model is not a Gemini
 *     model or its version is not numeric (for example `gemini-flash-latest`).
 */
export function getGeminiMajorVersion(
  modelString: string | undefined,
): number | undefined {
  if (!modelString) {
    return undefined;
  }
  const modelName = extractModelName(modelString);
  if (!modelName.startsWith('gemini-')) {
    return undefined;
  }
  const versionString = modelName.slice('gemini-'.length).split('-', 1)[0];
  const parsedVersion = parseVersion(versionString);
  return parsedVersion.valid ? parsedVersion.major : undefined;
}

/**
 * Check if the model is a Gemini 1.x model.
 *
 * Only a `gemini-1.<digit>` version matches, so `gemini-10.0-pro` and
 * `gemini-1-pro` are not Gemini 1.x models.
 *
 * @param modelString Either a simple model name or path - based model name
 * @return true if it's a Gemini 1.x model, false otherwise.
 */
export function isGemini1Model(modelString: string | undefined): boolean {
  if (!modelString) {
    return false;
  }

  return GEMINI_1_NAME_PATTERN.test(extractModelName(modelString));
}

/**
 * Check if the model is a Gemini 2.x model using regex patterns.
 *
 * @param modelString Either a simple model name or path - based model name
 * @return true if it's a Gemini 2.x model, false otherwise.
 */
export function isGemini2OrAbove(modelString: string | undefined): boolean {
  if (!modelString) {
    return false;
  }

  const modelName = extractModelName(modelString);

  if (!modelName.startsWith('gemini-')) {
    return false;
  }

  const versionString = modelName.slice('gemini-'.length).split('-', 1)[0];

  const parsedVersion = parseVersion(versionString);
  return parsedVersion.valid && parsedVersion.major >= 2;
}

/**
 * Check if the model is a Gemini 3.x Live model.
 *
 * Matches the whole `gemini-3.N-*live*` family, not just the `-flash-live`
 * spelling: ids such as `gemini-3.8-live` and `gemini-3.5-transcribe-live` are
 * Live models too, and they need the same realtime handling. Non-live 3.x
 * models such as `gemini-3.0-flash` are still excluded. Gemini 3.5 Live
 * Translate ids are excluded as well, mirroring adk-python's
 * `_is_gemini_3_x_live`, which handles them through a dedicated translate
 * branch instead.
 *
 * @param modelString Either a simple model name or path-based model name
 * @return true if it's a Gemini 3.x Live model, false otherwise.
 */
export function isGemini3xLive(modelString: string | undefined): boolean {
  if (!modelString) {
    return false;
  }
  const modelName = extractModelName(modelString);
  return (
    modelName.startsWith('gemini-3.') &&
    modelName.includes('-live') &&
    !isGemini35LiveTranslate(modelString)
  );
}

/**
 * Check if the model is a Gemini 3.5 Live Translate model.
 *
 * Live Translate ids contain "-live" but are translation endpoints rather
 * than conversational Live models, so they must not take the Gemini 3.x Live
 * conversational path. Mirrors adk-python's `is_gemini_3_5_live_translate`.
 *
 * @param modelString Either a simple model name or path-based model name
 * @return true if it's a Gemini 3.5 Live Translate model, false otherwise.
 */
export function isGemini35LiveTranslate(
  modelString: string | undefined,
): boolean {
  if (!modelString) {
    return false;
  }
  return extractModelName(modelString).startsWith('gemini-3.5-live-translate');
}

/**
 * Check if the model is a Gemini 3.x Live model.
 *
 * @param modelString Either a simple model name or path-based model name
 * @return true if it's a Gemini 3.x Live model, false otherwise.
 * @deprecated Renamed to {@link isGemini3xLive}, which covers every Gemini 3.x
 *   Live id rather than only those spelled `-flash-live`.
 */
export function isGemini3xFlashLive(modelString: string | undefined): boolean {
  return isGemini3xLive(modelString);
}

/**
 * Returns `true` when Gemini model-id validation should be bypassed.
 *
 * The check is bypassed when `ADK_DISABLE_GEMINI_MODEL_ID_CHECK` is `1`,
 * `true`, `yes` or `on`, ignoring case and surrounding whitespace.
 */
export function isGeminiModelIdCheckDisabled(): boolean {
  return isEnvEnabled('ADK_DISABLE_GEMINI_MODEL_ID_CHECK');
}
