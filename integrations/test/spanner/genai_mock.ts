/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import type {
  EmbedContentParameters,
  EmbedContentResponse,
  GoogleGenAIOptions,
} from '@google/genai';
import {vi} from 'vitest';

export const embedContentMock =
  vi.fn<(p: EmbedContentParameters) => Promise<EmbedContentResponse>>();
export const googleGenAiOptionsSpy = vi.fn<(o?: GoogleGenAIOptions) => void>();

export function mockGoogleGenAiModule<T extends Record<string, unknown>>(
  actual: T,
) {
  return {
    ...actual,
    GoogleGenAI: class {
      models = {embedContent: embedContentMock};
      constructor(o?: GoogleGenAIOptions) {
        googleGenAiOptionsSpy(o);
      }
    },
  };
}
