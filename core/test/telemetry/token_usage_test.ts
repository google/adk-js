/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import type {GenerateContentResponseUsageMetadata} from '@google/genai';
import {describe, expect, it} from 'vitest';

import {GenAiAttr} from '../../src/telemetry/api/internal/common/attributes.js';
import {TokenUsage} from '../../src/telemetry/api/internal/common/token_usage.js';

describe('TokenUsage', () => {
  it('aggregates input and output buckets from Gemini usage metadata', () => {
    const usageMetadata: GenerateContentResponseUsageMetadata = {
      promptTokenCount: 10,
      toolUsePromptTokenCount: 5,
      candidatesTokenCount: 20,
      thoughtsTokenCount: 8,
      cachedContentTokenCount: 100,
      totalTokenCount: 9999,
    };

    const usage = new TokenUsage(usageMetadata);

    expect(usage.input).toBe(15);
    expect(usage.output).toBe(28);
    expect(usage.cacheRead).toBe(100);
    expect(usage.reasoning).toBe(8);
    expect(usage.toolInput).toBe(5);
    expect(usage.cacheCreation).toBeUndefined();
    expect(usage.totalTokenUsage()).toBe(43);
    expect(usage.asAttributes()).toEqual({
      [GenAiAttr.USAGE_INPUT_TOKENS]: 15,
      [GenAiAttr.USAGE_OUTPUT_TOKENS]: 28,
      [GenAiAttr.USAGE_CACHE_READ_INPUT_TOKENS]: 100,
      [GenAiAttr.USAGE_REASONING_OUTPUT_TOKENS]: 8,
    });
  });

  it('records positive and zero cacheCreationTokenCount alongside usage metadata', () => {
    const usageMetadata: GenerateContentResponseUsageMetadata = {
      promptTokenCount: 10,
      candidatesTokenCount: 4,
    };

    const positive = new TokenUsage(usageMetadata, 50);
    expect(positive.cacheCreation).toBe(50);
    expect(positive.totalTokenUsage()).toBe(14);
    expect(positive.asAttributes()).toEqual({
      [GenAiAttr.USAGE_INPUT_TOKENS]: 10,
      [GenAiAttr.USAGE_OUTPUT_TOKENS]: 4,
      [GenAiAttr.USAGE_CACHE_CREATION_INPUT_TOKENS]: 50,
    });

    const zero = new TokenUsage(usageMetadata, 0);
    expect(zero.cacheCreation).toBe(0);
    expect(zero.asAttributes()).toEqual({
      [GenAiAttr.USAGE_INPUT_TOKENS]: 10,
      [GenAiAttr.USAGE_OUTPUT_TOKENS]: 4,
      [GenAiAttr.USAGE_CACHE_CREATION_INPUT_TOKENS]: 0,
    });
  });

  it('preserves positive and zero cacheCreation when usageMetadata is undefined', () => {
    const zeroOnly = new TokenUsage(undefined, 0);
    expect(zeroOnly.cacheCreation).toBe(0);
    expect(zeroOnly.input).toBeUndefined();
    expect(zeroOnly.output).toBeUndefined();
    expect(zeroOnly.asAttributes()).toEqual({
      [GenAiAttr.USAGE_CACHE_CREATION_INPUT_TOKENS]: 0,
    });

    const positiveOnly = new TokenUsage(undefined, 50);
    expect(positiveOnly.cacheCreation).toBe(50);
    expect(positiveOnly.asAttributes()).toEqual({
      [GenAiAttr.USAGE_CACHE_CREATION_INPUT_TOKENS]: 50,
    });

    const empty = new TokenUsage(undefined, undefined);
    expect(empty.cacheCreation).toBeUndefined();
    expect(empty.asAttributes()).toEqual({});
  });

  it('sums cacheCreation in add() and initializes from undefined when reported later', () => {
    const totals = new TokenUsage();
    totals.add(new TokenUsage({promptTokenCount: 10, candidatesTokenCount: 4}));
    expect(totals.cacheCreation).toBeUndefined();
    expect(totals.asAttributes()).not.toHaveProperty(
      GenAiAttr.USAGE_CACHE_CREATION_INPUT_TOKENS,
    );

    totals.add(new TokenUsage(undefined, 0));
    expect(totals.cacheCreation).toBe(0);
    expect(
      totals.asAttributes()[GenAiAttr.USAGE_CACHE_CREATION_INPUT_TOKENS],
    ).toBe(0);

    totals.add(new TokenUsage({promptTokenCount: 5}, 30));
    totals.add(new TokenUsage({promptTokenCount: 5}, 20));
    expect(totals.cacheCreation).toBe(50);
    expect(totals.input).toBe(20);
    expect(totals.output).toBe(4);
    expect(totals.totalTokenUsage()).toBe(24);
  });
});
