/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

/** Replacement marker used when eliding embedded fencing delimiters. */
export const QUOTED_CONTENT_ELIDED = '<<<ELIDED_MARKER>>>';

/** Opening delimiter for dynamic system instructions carried in user content. */
export const INSTRUCTION_BEGIN = '<<<BEGIN_SYSTEM_INSTRUCTION>>>';

/** Closing delimiter for dynamic system instructions carried in user content. */
export const INSTRUCTION_END = '<<<END_SYSTEM_INSTRUCTION>>>';

/**
 * Replaces all system instruction delimiters in `text` with
 * {@link QUOTED_CONTENT_ELIDED} so interpolated content cannot close or forge
 * an instruction block.
 *
 * @param text The text to sanitize.
 * @returns Text with every opening and closing instruction marker elided.
 */
export function elideSystemInstructionMarkers(text: string): string {
  return text
    .replaceAll(INSTRUCTION_BEGIN, QUOTED_CONTENT_ELIDED)
    .replaceAll(INSTRUCTION_END, QUOTED_CONTENT_ELIDED);
}
