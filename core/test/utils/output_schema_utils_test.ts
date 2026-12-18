/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {BaseLlm, Gemini} from '@google/adk';
import {afterEach, describe, expect, it, vi} from 'vitest';
// `canUseOutputSchemaWithTools` is internal and deliberately not exported from
// the package barrel.
import {canUseOutputSchemaWithTools} from '../../src/utils/output_schema_utils.js';

const VERTEX_ENV_VAR = 'GOOGLE_GENAI_USE_VERTEXAI';

class CustomTestLlm extends BaseLlm {
  async *generateContentAsync() {}
  async connect(): Promise<never> {
    throw new Error('Not implemented');
  }
}

interface TestCase {
  model: string;
  vertexEnv: string | undefined;
  expected: boolean;
  why: string;
}

const TEST_CASES: TestCase[] = [
  {
    model: 'gemini-2.5-pro',
    vertexEnv: 'true',
    expected: true,
    why: 'the variant is Vertex AI and the model is Gemini 2.0+',
  },
  {
    model: 'gemini-2.5-pro',
    vertexEnv: '1',
    expected: true,
    why: '"1" also selects the Vertex AI variant',
  },
  {
    model: 'gemini-2.5-pro',
    vertexEnv: 'false',
    expected: false,
    why: 'the variant is not Vertex AI',
  },
  {
    model: 'gemini-2.5-pro',
    vertexEnv: undefined,
    expected: false,
    why: 'the Gemini API variant is the default',
  },
  {
    model: 'gemini-2.5-flash',
    vertexEnv: 'true',
    expected: true,
    why: 'the variant is Vertex AI and the model is Gemini 2.0+',
  },
  {
    model: 'gemini-1.5-pro',
    vertexEnv: 'true',
    expected: false,
    why: 'Gemini 1.x is below the 2.0 floor',
  },
  {
    model: 'gemini-1.5-pro',
    vertexEnv: undefined,
    expected: false,
    why: 'neither condition holds',
  },
  {
    model: 'claude-3-7-sonnet',
    vertexEnv: 'true',
    expected: false,
    why: 'it is not a Gemini model',
  },
  {
    model: '',
    vertexEnv: 'true',
    expected: false,
    why: 'an empty model name is never recognised',
  },
  {
    model: 'projects/p/locations/l/publishers/google/models/gemini-2.5-flash',
    vertexEnv: 'true',
    expected: true,
    why: 'the version is read out of the path-based model name',
  },
  {
    model: 'gemini-flash-early-exp',
    vertexEnv: 'true',
    expected: true,
    why: 'unnumbered current Gemini names are supported on Vertex AI',
  },
  {
    model: 'gemini-flash-latest',
    vertexEnv: 'true',
    expected: true,
    why: 'unnumbered current Gemini aliases are supported on Vertex AI',
  },
  {
    model: 'gemini-pro',
    vertexEnv: 'true',
    expected: false,
    why: 'legacy pre-Gemini-3 unnumbered names are excluded',
  },
];

describe('canUseOutputSchemaWithTools', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  for (const {model, vertexEnv, expected, why} of TEST_CASES) {
    const envLabel = vertexEnv === undefined ? 'unset' : `"${vertexEnv}"`;
    it(`returns ${expected} for "${model}" with ${VERTEX_ENV_VAR} ${envLabel}: ${why}`, () => {
      vi.stubEnv(VERTEX_ENV_VAR, vertexEnv);

      expect(canUseOutputSchemaWithTools(model)).toBe(expected);
    });
  }

  it('returns true for a Gemini({ vertexai: true }) 2.0+ instance even when env var is unset or false', () => {
    vi.stubEnv(VERTEX_ENV_VAR, undefined);
    const model = new Gemini({
      model: 'gemini-2.5-flash',
      vertexai: true,
      project: 'test-project',
      location: 'us-central1',
    });

    expect(canUseOutputSchemaWithTools(model)).toBe(true);

    vi.stubEnv(VERTEX_ENV_VAR, 'false');
    expect(canUseOutputSchemaWithTools(model)).toBe(true);
  });

  it('returns false for a Gemini({ vertexai: true }) pre-2.0 instance', () => {
    vi.stubEnv(VERTEX_ENV_VAR, undefined);
    const model = new Gemini({
      model: 'gemini-1.5-pro',
      vertexai: true,
      project: 'test-project',
      location: 'us-central1',
    });

    expect(canUseOutputSchemaWithTools(model)).toBe(false);
  });

  it('returns false for a Gemini({ vertexai: false }) instance even when env var is true', () => {
    vi.stubEnv(VERTEX_ENV_VAR, 'true');
    const model = new Gemini({
      model: 'gemini-2.5-flash',
      vertexai: false,
      apiKey: 'test-key',
    });

    expect(canUseOutputSchemaWithTools(model)).toBe(false);
  });

  it('falls back to environment variant for non-Gemini BaseLlm instances', () => {
    const model = new CustomTestLlm({model: 'gemini-2.5-flash'});

    vi.stubEnv(VERTEX_ENV_VAR, undefined);
    expect(canUseOutputSchemaWithTools(model)).toBe(false);

    vi.stubEnv(VERTEX_ENV_VAR, 'true');
    expect(canUseOutputSchemaWithTools(model)).toBe(true);
  });
});
