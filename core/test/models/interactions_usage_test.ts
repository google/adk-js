/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {describe, expect, it} from 'vitest';
import {convertUsageToUsageMetadata} from '../../src/models/interactions_usage.js';

describe('convertUsageToUsageMetadata', () => {
  it('should return undefined when usage is missing', () => {
    expect(convertUsageToUsageMetadata(undefined)).toBeUndefined();
  });

  it('should map every token total', () => {
    expect(
      convertUsageToUsageMetadata({
        total_input_tokens: 10,
        total_output_tokens: 20,
        total_cached_tokens: 4,
        total_thought_tokens: 5,
        total_tool_use_tokens: 3,
        total_tokens: 38,
      }),
    ).toEqual({
      promptTokenCount: 10,
      candidatesTokenCount: 20,
      cachedContentTokenCount: 4,
      thoughtsTokenCount: 5,
      toolUsePromptTokenCount: 3,
      totalTokenCount: 38,
    });
  });

  it('should sum input and output when total_tokens is missing', () => {
    expect(
      convertUsageToUsageMetadata({
        total_input_tokens: 10,
        total_output_tokens: 20,
      }),
    ).toEqual({
      promptTokenCount: 10,
      candidatesTokenCount: 20,
      totalTokenCount: 30,
    });
  });

  it('should keep a zero total_tokens', () => {
    expect(
      convertUsageToUsageMetadata({
        total_input_tokens: 0,
        total_output_tokens: 0,
        total_tokens: 0,
      }),
    ).toEqual({
      promptTokenCount: 0,
      candidatesTokenCount: 0,
      totalTokenCount: 0,
    });
  });

  it('should default missing counts to zero', () => {
    expect(convertUsageToUsageMetadata({})).toEqual({
      promptTokenCount: 0,
      candidatesTokenCount: 0,
      totalTokenCount: 0,
    });
  });
});
