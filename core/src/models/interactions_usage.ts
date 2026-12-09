/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */
import {
  GenerateContentResponseUsageMetadata,
  Interactions,
} from '@google/genai';

export function convertUsageToUsageMetadata(
  usage: Interactions.Usage | undefined,
): GenerateContentResponseUsageMetadata | undefined {
  if (!usage) {
    return undefined;
  }
  const inputTokens = usage.total_input_tokens ?? 0;
  const outputTokens = usage.total_output_tokens ?? 0;
  return {
    promptTokenCount: inputTokens,
    candidatesTokenCount: outputTokens,
    cachedContentTokenCount: usage.total_cached_tokens,
    thoughtsTokenCount: usage.total_thought_tokens,
    toolUsePromptTokenCount: usage.total_tool_use_tokens,
    totalTokenCount: usage.total_tokens ?? inputTokens + outputTokens,
  };
}
