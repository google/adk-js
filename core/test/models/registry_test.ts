/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  ApigeeLlm,
  BaseLlm,
  BaseLlmConnection,
  ChromeBuiltInLlm,
  Gemini,
  Gemma,
  LlmAgent,
  LLMRegistry,
  LlmRequest,
  LlmResponse,
} from '@google/adk';
import {beforeAll, describe, expect, it} from 'vitest';

import {
  Blob,
  Content,
  createModelContent,
  GenerateContentResponse,
} from '@google/genai';

class TestLlmConnection implements BaseLlmConnection {
  async sendHistory(_history: Content[]): Promise<void> {
    return Promise.resolve();
  }

  async sendContent(_content: Content): Promise<void> {}

  async sendRealtime(_blob: Blob): Promise<void> {}

  async *receive(): AsyncGenerator<LlmResponse, void, void> {}

  async close(): Promise<void> {}
}

class TestLlmModel extends BaseLlm {
  constructor({model}: {model: string}) {
    super({model});
  }

  static override readonly supportedModels: Array<string | RegExp> = [
    'test-llm-model',
  ];

  async *generateContentAsync(
    _llmRequest: LlmRequest,
    _stream?: boolean,
  ): AsyncGenerator<LlmResponse, void> {
    const generateContentResponse = new GenerateContentResponse();

    generateContentResponse.candidates = [
      {content: createModelContent('test-llm-model-response')},
    ];
    const candidate = generateContentResponse.candidates[0];

    yield {
      content: candidate.content,
      groundingMetadata: candidate.groundingMetadata,
      usageMetadata: generateContentResponse.usageMetadata,
      finishReason: candidate.finishReason,
    };
  }

  async connect(_llmRequest: LlmRequest): Promise<BaseLlmConnection> {
    return new TestLlmConnection();
  }
}

describe('LLMRegistry', () => {
  beforeAll(() => {
    LLMRegistry.register(TestLlmModel);
  });

  it('resolves model to LLM class', () => {
    expect(LLMRegistry.newLlm('test-llm-model')).toBeInstanceOf(TestLlmModel);
  });

  it('resolves the provided as a string model correctly in LlmAgent', () => {
    const agent = new LlmAgent({name: 'test_agent', model: 'test-llm-model'});

    expect(agent.canonicalModel).toBeInstanceOf(TestLlmModel);
  });

  it('resolves the provided as class model correctly in LlmAgent', () => {
    const agent = new LlmAgent({
      name: 'test_agent',
      model: new TestLlmModel({model: 'test-llm-model'}),
    });

    expect(agent.canonicalModel).toBeInstanceOf(TestLlmModel);
  });

  it.each([
    {pattern: 'replaceable-string-.*', model: 'replaceable-string-v1'},
    {pattern: /replaceable-regexp-.*/, model: 'replaceable-regexp-v1'},
  ])('uses a replacement class after resolving $model', ({pattern, model}) => {
    class OriginalLlm extends TestLlmModel {
      static override readonly supportedModels = [pattern];
    }
    class ReplacementLlm extends TestLlmModel {
      static override readonly supportedModels = [pattern];
    }

    LLMRegistry.register(OriginalLlm);
    expect(LLMRegistry.resolve(model)).toBe(OriginalLlm);

    LLMRegistry.register(ReplacementLlm);

    expect(LLMRegistry.resolve(model)).toBe(ReplacementLlm);
    expect(LLMRegistry.newLlm(model)).toBeInstanceOf(ReplacementLlm);
  });

  it('overrides a registered RegExp pattern when given a separate RegExp literal with matching source and flags', () => {
    class OriginalRegExpLlm extends TestLlmModel {
      static override readonly supportedModels = [/separate-regexp-.*/i];
    }
    class ReplacementRegExpLlm extends TestLlmModel {
      static override readonly supportedModels = [/separate-regexp-.*/i];
    }

    LLMRegistry.register(OriginalRegExpLlm);
    expect(LLMRegistry.resolve('SEPARATE-REGEXP-V1')).toBe(OriginalRegExpLlm);

    LLMRegistry.register(ReplacementRegExpLlm);

    expect(LLMRegistry.resolve('SEPARATE-REGEXP-V1')).toBe(
      ReplacementRegExpLlm,
    );
    expect(LLMRegistry.newLlm('SEPARATE-REGEXP-V1')).toBeInstanceOf(
      ReplacementRegExpLlm,
    );
  });

  it('keeps RegExp patterns with different flags and slash-containing strings distinct', () => {
    class CaseSensitiveLlm extends TestLlmModel {
      static override readonly supportedModels = [/flag-distinct-.*/];
    }
    class CaseInsensitiveLlm extends TestLlmModel {
      static override readonly supportedModels = [/flag-distinct-.*/i];
    }
    class SlashStringLlm extends TestLlmModel {
      static override readonly supportedModels = ['slash-literal/i'];
    }
    class SlashRegExpLlm extends TestLlmModel {
      static override readonly supportedModels = [/slash-literal/i];
    }

    LLMRegistry.register(CaseSensitiveLlm);
    LLMRegistry.register(CaseInsensitiveLlm);
    LLMRegistry.register(SlashStringLlm);
    LLMRegistry.register(SlashRegExpLlm);

    expect(LLMRegistry.resolve('flag-distinct-v1')).toBe(CaseSensitiveLlm);
    expect(LLMRegistry.resolve('FLAG-DISTINCT-V1')).toBe(CaseInsensitiveLlm);
    expect(LLMRegistry.resolve('slash-literal/i')).toBe(SlashStringLlm);
    expect(LLMRegistry.resolve('SLASH-LITERAL')).toBe(SlashRegExpLlm);
  });

  it('overrides a built-in model class using a new RegExp literal instance and restores it', () => {
    expect(LLMRegistry.resolve('chrome-on-device')).toBe(ChromeBuiltInLlm);
    expect(LLMRegistry.resolve('gemini-flash-latest')).toBe(Gemini);

    class OverrideChromeLlm extends TestLlmModel {
      static override readonly supportedModels = [/chrome-on-device/];
    }
    class OverrideGeminiLlm extends TestLlmModel {
      static override readonly supportedModels = [
        /^gemini-[a-zA-Z0-9_-]+(?:\.[a-zA-Z0-9_-]+)*$/,
      ];
    }

    try {
      LLMRegistry.register(OverrideChromeLlm);
      expect(LLMRegistry.resolve('chrome-on-device')).toBe(OverrideChromeLlm);
      expect(LLMRegistry.newLlm('chrome-on-device')).toBeInstanceOf(
        OverrideChromeLlm,
      );

      LLMRegistry.register(OverrideGeminiLlm);
      expect(LLMRegistry.resolve('gemini-flash-latest')).toBe(
        OverrideGeminiLlm,
      );
      expect(LLMRegistry.newLlm('gemini-flash-latest')).toBeInstanceOf(
        OverrideGeminiLlm,
      );
    } finally {
      LLMRegistry.register(ChromeBuiltInLlm);
      LLMRegistry.register(Gemini);
    }

    expect(LLMRegistry.resolve('chrome-on-device')).toBe(ChromeBuiltInLlm);
    expect(LLMRegistry.resolve('gemini-flash-latest')).toBe(Gemini);
  });

  it('overrides built-in RegExp models using string patterns and overrides between string and RegExp', () => {
    expect(LLMRegistry.resolve('chrome-on-device')).toBe(ChromeBuiltInLlm);
    expect(LLMRegistry.resolve('chrome/nano')).toBe(ChromeBuiltInLlm);
    expect(LLMRegistry.resolve('apigee/gemini-flash-latest')).toBe(ApigeeLlm);

    class StringChromeOverrideLlm extends TestLlmModel {
      static override readonly supportedModels = [
        'chrome-on-device',
        'chrome/.*',
      ];
    }
    class StringApigeeOverrideLlm extends TestLlmModel {
      static override readonly supportedModels = ['apigee/.*'];
    }

    try {
      LLMRegistry.register(StringChromeOverrideLlm);
      expect(LLMRegistry.resolve('chrome-on-device')).toBe(
        StringChromeOverrideLlm,
      );
      expect(LLMRegistry.resolve('chrome/nano')).toBe(StringChromeOverrideLlm);
      expect(LLMRegistry.newLlm('chrome-on-device')).toBeInstanceOf(
        StringChromeOverrideLlm,
      );

      LLMRegistry.register(StringApigeeOverrideLlm);
      expect(LLMRegistry.resolve('apigee/gemini-flash-latest')).toBe(
        StringApigeeOverrideLlm,
      );
    } finally {
      LLMRegistry.register(ChromeBuiltInLlm);
      LLMRegistry.register(ApigeeLlm);
    }

    expect(LLMRegistry.resolve('chrome-on-device')).toBe(ChromeBuiltInLlm);
    expect(LLMRegistry.resolve('chrome/nano')).toBe(ChromeBuiltInLlm);
    expect(LLMRegistry.resolve('apigee/gemini-flash-latest')).toBe(ApigeeLlm);

    class StringFirstLlm extends TestLlmModel {
      static override readonly supportedModels = [
        'cross-repr-.*',
        'cross-repr-slash/.*',
      ];
    }
    class RegExpOverrideLlm extends TestLlmModel {
      static override readonly supportedModels = [
        /cross-repr-.*/,
        /cross-repr-slash\/.*/,
      ];
    }

    LLMRegistry.register(StringFirstLlm);
    expect(LLMRegistry.resolve('cross-repr-v1')).toBe(StringFirstLlm);
    expect(LLMRegistry.resolve('cross-repr-slash/v1')).toBe(StringFirstLlm);

    LLMRegistry.register(RegExpOverrideLlm);
    expect(LLMRegistry.resolve('cross-repr-v1')).toBe(RegExpOverrideLlm);
    expect(LLMRegistry.resolve('cross-repr-slash/v1')).toBe(RegExpOverrideLlm);
  });

  it('resolves gemma-4 models to Gemini and gemma-3 models to Gemma', () => {
    expect(LLMRegistry.resolve('gemma-4-31b-it')).toBe(Gemini);
    expect(LLMRegistry.resolve('gemma-3-27b-it')).toBe(Gemma);
  });

  it('includes installation and registration guidance when an unresolved model starts with claude-', () => {
    let caughtMessage = '';
    try {
      LLMRegistry.resolve('claude-nonexistent-model-xyz');
    } catch (error: unknown) {
      caughtMessage = error instanceof Error ? error.message : '';
    }

    expect(caughtMessage).toContain(
      'Model claude-nonexistent-model-xyz not found.',
    );
    expect(caughtMessage).toContain('@google/adk-integrations');
    expect(caughtMessage).toContain('npm install');
    expect(caughtMessage).toContain('AnthropicLlm');
    expect(caughtMessage).toContain('new Claude()');
    expect(caughtMessage).toContain('@anthropic-ai/vertex-sdk');
    expect(caughtMessage).toContain('LLMRegistry.register(Claude)');
  });

  it.each(['non-exist-model', 'my-claude-model'])(
    'throws only the base not-found error for non-Claude unknown model %s',
    (modelName) => {
      expect(() => LLMRegistry.resolve(modelName)).toThrow(
        new RegExp(`^Model ${modelName} not found\\.$`),
      );
    },
  );
});

class AlternationLlmModel extends TestLlmModel {
  static override readonly supportedModels = ['model-a|model-b'];
}

describe('LLMRegistry.resolve with alternation patterns', () => {
  beforeAll(() => {
    LLMRegistry.register(AlternationLlmModel);
  });

  it('resolves every alternative of the pattern', () => {
    expect(LLMRegistry.resolve('model-a')).toBe(AlternationLlmModel);
    expect(LLMRegistry.resolve('model-b')).toBe(AlternationLlmModel);
  });

  it('rejects a name that only starts or ends with an alternative', () => {
    expect(() => LLMRegistry.resolve('model-a-extra')).toThrow(
      'Model model-a-extra not found.',
    );
    expect(() => LLMRegistry.resolve('prefix-model-b')).toThrow(
      'Model prefix-model-b not found.',
    );
  });
});
