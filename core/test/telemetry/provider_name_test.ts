/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';
import {resolveProviderName} from '../../src/telemetry/api/internal/common/provider_name.js';

describe('resolveProviderName', () => {
  beforeEach(() => {
    vi.stubEnv('GOOGLE_GENAI_USE_ENTERPRISE', undefined);
    vi.stubEnv('GOOGLE_GENAI_USE_VERTEXAI', undefined);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it.each([
    ['constructor/model', 'constructor'],
    ['__proto__/model', '__proto__'],
  ])(
    'returns the literal provider name for prototype-key prefix %s',
    (model, expected) => {
      expect(resolveProviderName(model)).toBe(expected);
    },
  );

  it('maps Google provider prefixes to gcp provider names', () => {
    expect(resolveProviderName('gemini/foo')).toBe('gcp.gemini');
    expect(resolveProviderName('vertex_ai/foo')).toBe('gcp.vertex_ai');
  });

  it('returns non-Google provider prefixes as-is', () => {
    expect(resolveProviderName('openai/gpt-4o')).toBe('openai');
  });

  it('uses GOOGLE_GENAI_USE_ENTERPRISE for Gemini and omitted models', () => {
    expect(resolveProviderName('gemini-flash-latest')).toBe('gcp.gemini');
    expect(resolveProviderName(undefined)).toBe('gcp.gemini');

    vi.stubEnv('GOOGLE_GENAI_USE_ENTERPRISE', 'true');
    expect(resolveProviderName('gemini-flash-latest')).toBe('gcp.vertex_ai');
    expect(resolveProviderName(undefined)).toBe('gcp.vertex_ai');
  });
});
