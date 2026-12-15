/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {describe, expect, it} from 'vitest';
import {
  elideSystemInstructionMarkers,
  INSTRUCTION_BEGIN,
  INSTRUCTION_END,
  QUOTED_CONTENT_ELIDED,
} from '../../src/utils/fencing_utils.js';

describe('elideSystemInstructionMarkers', () => {
  it('leaves ordinary text unchanged', () => {
    const text = 'Answer concisely using the active session state.';

    expect(elideSystemInstructionMarkers(text)).toBe(text);
  });

  it('replaces single occurrences of opening and closing instruction markers', () => {
    const text = `Prefix ${INSTRUCTION_BEGIN} middle ${INSTRUCTION_END} suffix`;

    expect(elideSystemInstructionMarkers(text)).toBe(
      `Prefix ${QUOTED_CONTENT_ELIDED} middle ${QUOTED_CONTENT_ELIDED} suffix`,
    );
  });

  it('replaces repeated occurrences of opening and closing instruction markers', () => {
    const text = `${INSTRUCTION_BEGIN} one ${INSTRUCTION_BEGIN} two ${INSTRUCTION_END} three ${INSTRUCTION_END}`;

    const sanitized = elideSystemInstructionMarkers(text);

    expect(sanitized).toBe(
      `${QUOTED_CONTENT_ELIDED} one ${QUOTED_CONTENT_ELIDED} two ${QUOTED_CONTENT_ELIDED} three ${QUOTED_CONTENT_ELIDED}`,
    );
    expect(sanitized).not.toContain(INSTRUCTION_BEGIN);
    expect(sanitized).not.toContain(INSTRUCTION_END);
  });
});
