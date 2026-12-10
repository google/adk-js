/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import type {Content, Part} from '@google/genai';

/**
 * The path segment that marks an artifact which a live session saved for its
 * own record, such as the audio of a turn.
 */
export const LIVE_ARTIFACT_PATH_SEGMENT = '/_adk_live/';

/**
 * Returns whether the value is an `audio/*` MIME type. A part can come from
 * JSON that no one validated, so a value that is not a string is not audio.
 */
function isAudioMimeType(mimeType: unknown): boolean {
  return (
    typeof mimeType === 'string' && mimeType.toLowerCase().startsWith('audio/')
  );
}

/** Returns whether the part carries audio, inline or as a file reference. */
export function isAudioPart(part: Part): boolean {
  return (
    isAudioMimeType(part.inlineData?.mimeType) ||
    isAudioMimeType(part.fileData?.mimeType)
  );
}

/**
 * Returns whether the part references an artifact that a live session saved
 * for its own record. A model cannot resolve the `artifact://` URI.
 */
export function isLiveArtifactPart(part: Part): boolean {
  const fileUri = part.fileData?.fileUri;
  return (
    typeof fileUri === 'string' &&
    fileUri.startsWith('artifact://') &&
    fileUri.includes(LIVE_ARTIFACT_PATH_SEGMENT)
  );
}

/**
 * Returns the content without its audio parts and without its references to
 * artifacts that a live session saved. Inline image and video parts stay.
 *
 * The content is not modified. The same content is returned when it has no
 * such part.
 *
 * @returns The remaining content, or `undefined` when no part remains.
 */
export function withoutLiveMediaParts(content: Content): Content | undefined {
  const parts = content.parts?.filter(
    (part) => !isAudioPart(part) && !isLiveArtifactPart(part),
  );
  if (!parts?.length) {
    return undefined;
  }
  return parts.length === content.parts?.length ? content : {...content, parts};
}
