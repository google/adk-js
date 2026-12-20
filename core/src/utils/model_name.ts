/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {isEnvEnabled} from './env_aware_utils.js';

const MODEL_NAME_PATTERN =
  '^projects/[^/]+/locations/[^/]+/publishers/[^/]+/models/(.+)$';

const MODELS_PREFIX = 'models/';

const GEMINI_1_NAME_PATTERN = /^gemini-1\.\d/;

const UNNUMBERED_GEMINI_NAME_PATTERN = /^gemini-[a-z]/;

const PRE_GEMINI_3_UNNUMBERED_NAME_PATTERN =
  /^gemini-(?:(?:pro|ultra)(?:-vision)?|exp-\d+|live-2\.5-.+|robotics-er-1\.5-.+)$/;

/**
 * Extract the actual model name from either simple or path-based format.
 *
 * @param modelString Either a simple model name like "gemini-2.5-pro", a
 *     `models/`-prefixed name like "models/gemini-2.5-pro", or a path-based
 *     model name like "projects/.../models/gemini-2.0-flash-001"
 * @return The extracted model name (e.g., "gemini-2.5-pro")
 */
export function extractModelName(modelString: string): string {
  const match = modelString.match(MODEL_NAME_PATTERN);
  if (match) {
    return match[1];
  }

  if (modelString.startsWith(MODELS_PREFIX)) {
    return modelString.slice(MODELS_PREFIX.length);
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

function parseGeminiMajorVersion(modelName: string): number | undefined {
  if (!modelName.startsWith('gemini-')) {
    return undefined;
  }
  const versionString = modelName.slice('gemini-'.length).split('-', 1)[0];
  const parsedVersion = parseVersion(versionString);
  return parsedVersion.valid ? parsedVersion.major : undefined;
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
  return parseGeminiMajorVersion(extractModelName(modelString));
}

/**
 * Returns whether an extracted model name is Gemini version `major` or later.
 *
 * An unnumbered lowercase `gemini-*` name (such as `gemini-flash-latest`)
 * refers to a current model and counts as newer than every numbered version,
 * except legacy `gemini-pro`, `gemini-pro-vision`, `gemini-ultra`,
 * `gemini-ultra-vision`, `gemini-exp-<digits>`, `gemini-live-2.5-*`, and
 * `gemini-robotics-er-1.5-*` names that predate Gemini 3.
 */
function isGeminiMajorOrNewer(modelName: string, major: number): boolean {
  const parsedMajor = parseGeminiMajorVersion(modelName);
  if (parsedMajor !== undefined) {
    return parsedMajor >= major;
  }
  return (
    UNNUMBERED_GEMINI_NAME_PATTERN.test(modelName) &&
    !PRE_GEMINI_3_UNNUMBERED_NAME_PATTERN.test(modelName)
  );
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
 * Checks whether the model is Gemini 2.0 or newer.
 *
 * Unnumbered lowercase `gemini-*` names (such as `gemini-flash-latest`) return
 * `true`, except legacy `gemini-pro`, `gemini-pro-vision`, `gemini-ultra`,
 * `gemini-ultra-vision`, `gemini-exp-<digits>`, `gemini-live-2.5-*`, and
 * `gemini-robotics-er-1.5-*` names that predate Gemini 3.
 *
 * @param modelString Either a simple model name or path-based model name.
 * @return `true` if the model is Gemini 2.0 or newer, `false` otherwise.
 */
export function isGemini2OrAbove(modelString: string | undefined): boolean {
  if (!modelString) {
    return false;
  }
  return isGeminiMajorOrNewer(extractModelName(modelString), 2);
}

/**
 * Returns whether the model is a Gemini 3.0 or newer model.
 *
 * @param modelString Either a simple model name or a path-based model name.
 * @return `true` if the model is Gemini 3.0 or newer, `false` otherwise.
 */
export function isGemini3OrNewer(modelString: string | undefined): boolean {
  if (!modelString) {
    return false;
  }
  return isGeminiMajorOrNewer(extractModelName(modelString), 3);
}

/**
 * Returns whether the model is a Gemini 1.x or 2.x model, including legacy
 * pre-Gemini-3 unnumbered names.
 *
 * @param modelString Either a simple model name or a path-based model name.
 * @return `true` if the model is a pre-Gemini-3 Gemini model, `false` otherwise.
 */
export function isGemini1Or2Model(modelString: string | undefined): boolean {
  if (!modelString) {
    return false;
  }
  const modelName = extractModelName(modelString);
  const major = parseGeminiMajorVersion(modelName);
  if (major !== undefined) {
    return major === 1 || major === 2;
  }
  return PRE_GEMINI_3_UNNUMBERED_NAME_PATTERN.test(modelName);
}

/**
 * Returns whether the model accepts built-in tools alongside function
 * declarations in the same request.
 *
 * @param modelString Either a simple model name or a path-based model name.
 * @return `true` for Gemini 3.0 and newer models, `false` otherwise.
 */
export function supportsBuiltinToolsWithFunctionCalling(
  modelString: string | undefined,
): boolean {
  return isGemini3OrNewer(modelString);
}

function isGeminiLiveTranslateName(modelName: string): boolean {
  return (
    modelName.startsWith('gemini-') && modelName.includes('-live-translate')
  );
}

function isGeminiLiveMajorOrNewer(modelName: string, major: number): boolean {
  return (
    isGeminiMajorOrNewer(modelName, major) &&
    modelName.includes('-live') &&
    !isGeminiLiveTranslateName(modelName)
  );
}

/**
 * Checks whether the model is a Gemini 3.0 or newer Live model.
 *
 * Matches numbered Gemini 3+ and unnumbered current Live models (such as
 * `gemini-3.8-live`, `gemini-3.5-transcribe-live`, `gemini-4-live`, and
 * `gemini-flash-live-preview`), not only `-flash-live` spellings. Non-live
 * models (such as `gemini-3.0-flash`), legacy `gemini-live-2.5-*` models, and
 * Live Translate models (`*-live-translate*`) are excluded.
 *
 * @param modelString Either a simple model name or path-based model name.
 * @return `true` if the model is a Gemini 3.0 or newer Live model, `false`
 *     otherwise.
 */
export function isGemini3xLive(modelString: string | undefined): boolean {
  if (!modelString) {
    return false;
  }
  return isGeminiLiveMajorOrNewer(extractModelName(modelString), 3);
}

/**
 * Checks whether the model is a Gemini Live Translate model of any version.
 *
 * Live Translate ids contain `-live-translate` and are translation endpoints
 * rather than conversational Live models, so they are excluded from
 * {@link isGemini3xLive} while still using realtime `audio`/`video` transport.
 *
 * @param modelString Either a simple model name or path-based model name.
 * @return `true` if it's a Gemini Live Translate model, `false` otherwise.
 */
export function isGeminiLiveTranslate(
  modelString: string | undefined,
): boolean {
  if (!modelString) {
    return false;
  }
  return isGeminiLiveTranslateName(extractModelName(modelString));
}

/**
 * Returns whether the model is a Gemini 4.0 or newer Live model, including
 * unnumbered current Live aliases.
 *
 * @param modelString Either a simple model name or a path-based model name.
 * @return `true` if the model is a Gemini 4.0 or newer Live model, `false` otherwise.
 */
export function isGemini4OrNewerLive(modelString: string | undefined): boolean {
  if (!modelString) {
    return false;
  }
  return isGeminiLiveMajorOrNewer(extractModelName(modelString), 4);
}

/**
 * Returns whether the model is a Gemini 3.5 Live Translate model.
 *
 * Live Translate IDs contain `-live` but are translation endpoints rather
 * than conversational Live models, so they are excluded from the
 * conversational Live path.
 *
 * @param modelString Either a simple model name or a path-based model name.
 * @return `true` if the model is a Gemini 3.5 Live Translate model, `false` otherwise.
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
 * Checks whether the model is a Gemini 3.0 or newer Live model.
 *
 * @param modelString Either a simple model name or path-based model name.
 * @return `true` if the model is a Gemini 3.0 or newer Live model, `false`
 *     otherwise.
 * @deprecated Renamed to {@link isGemini3xLive}, which covers every Gemini 3.0
 *   or newer Live id rather than only those spelled `-flash-live`.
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
