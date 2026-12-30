/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {logger} from '../utils/logger.js';

import {ApigeeLlm} from './apigee_llm.js';
import {BaseLlm} from './base_llm.js';
import {ChromeBuiltInLlm} from './chrome_prompt_llm.js';
import {Gemma} from './gemma_llm.js';
import {Gemini} from './google_llm.js';

/**
 * The constructor of a {@link BaseLlm} subclass, rather than an instance of
 * one: a class that can be `new`-ed with a model name, and that also exposes
 * the static `supportedModels` patterns the registry matches against.
 */
export type BaseLlmType = (new (params: {model: string}) => BaseLlm) & {
  readonly supportedModels: Array<string | RegExp>;
};

/**
 * A simple LRU cache.
 */
// TODO - b/425992518: consider remove this. model resolution is not frequent.
class LRUCache<K, V> {
  private readonly maxSize: number;
  private cache: Map<K, V>;

  constructor(maxSize: number) {
    this.maxSize = maxSize;
    this.cache = new Map<K, V>();
  }

  get(key: K): V | undefined {
    const item = this.cache.get(key);
    if (item) {
      // Map maintians insertion order.
      this.cache.delete(key);
      this.cache.set(key, item);
    }
    return item;
  }

  clear(): void {
    this.cache.clear();
  }

  set(key: K, value: V): void {
    if (this.cache.size >= this.maxSize && !this.cache.has(key)) {
      const lruKey = this.cache.keys().next().value;
      if (lruKey !== undefined) {
        this.cache.delete(lruKey);
      }
    }
    this.cache.set(key, value);
  }
}

interface RegistryEntry {
  readonly pattern: string | RegExp;
  readonly llmCls: BaseLlmType;
}

function normalizeRegistryKey(pattern: string | RegExp): string {
  if (pattern instanceof RegExp) {
    return `regexp:${pattern.source}/${pattern.flags}`;
  }
  try {
    const compiled = new RegExp(pattern);
    return `regexp:${compiled.source}/${compiled.flags}`;
  } catch (error: unknown) {
    if (error instanceof SyntaxError) {
      return `string:${pattern}`;
    }
    throw error;
  }
}

/**
 * Registry for LLMs.
 */
export class LLMRegistry {
  /**
   * Key is the normalized regex pattern string (`regexp:<source>/<flags>` for
   * `RegExp` instances and valid regex strings, or `string:<pattern>` if a
   * string fails regex compilation). Value stores the original pattern and
   * model class.
   */
  private static llmRegistryDict: Map<string, RegistryEntry> = new Map();
  private static resolveCache = new LRUCache<string, BaseLlmType>(32);

  /**
   * Creates a new LLM instance.
   * @param model The model name.
   * @returns The LLM instance.
   */
  static newLlm(model: string): BaseLlm {
    return new (LLMRegistry.resolve(model))({model});
  }

  private static _register(
    modelNameRegex: string | RegExp,
    llmCls: BaseLlmType,
  ) {
    const registryKey = normalizeRegistryKey(modelNameRegex);
    const existing = LLMRegistry.llmRegistryDict.get(registryKey);
    if (existing) {
      logger.info(
        `Updating LLM class for ${modelNameRegex} from ${existing.llmCls.name || '<anonymous>'} to ${llmCls.name || '<anonymous>'}`,
      );
    }
    LLMRegistry.llmRegistryDict.set(registryKey, {
      pattern: modelNameRegex,
      llmCls,
    });
    LLMRegistry.resolveCache.clear();
  }

  /**
   * Registers a new LLM class.
   * @param llmCls The class that implements the model.
   */
  static register<T extends BaseLlm>(
    llmCls: (new (params: {model: string}) => T) & {
      readonly supportedModels: Array<string | RegExp>;
    },
  ) {
    for (const regex of llmCls.supportedModels) {
      LLMRegistry._register(regex, llmCls);
    }
  }

  /**
   * Resolves the model to a BaseLlm subclass.
   * @param model The model name.
   * @returns The BaseLlm subclass.
   * @throws If the model is not found.
   */
  static resolve(model: string): BaseLlmType {
    const cachedLlm = LLMRegistry.resolveCache.get(model);
    if (cachedLlm) {
      return cachedLlm;
    }

    for (const {
      pattern: regex,
      llmCls,
    } of LLMRegistry.llmRegistryDict.values()) {
      // A registered pattern must match the whole model name, so anchor it
      // with ^...$; `RegExp.test` would otherwise match anywhere in the string.
      // TODO - b/425992518: validate it works well.
      const pattern = new RegExp(
        `^(?:${regex instanceof RegExp ? regex.source : regex})$`,
        regex instanceof RegExp ? regex.flags : undefined,
      );
      if (pattern.test(model)) {
        LLMRegistry.resolveCache.set(model, llmCls);
        return llmCls;
      }
    }

    let errorMessage = `Model ${model} not found.`;
    if (/^claude-/.test(model)) {
      errorMessage +=
        '\n\nClaude models are provided by @google/adk-integrations.' +
        '\nInstall it with: npm install @google/adk-integrations @anthropic-ai/sdk' +
        '\nFor Vertex AI, also install @anthropic-ai/vertex-sdk.' +
        '\nPass new AnthropicLlm() or new Claude() to LlmAgent, or call LLMRegistry.register(Claude) to resolve claude-* names.';
    }

    throw new Error(errorMessage);
  }
}

/** Registers default LLM factories, e.g. for Gemini models. */
LLMRegistry.register(Gemini);
LLMRegistry.register(Gemma);
LLMRegistry.register(ApigeeLlm);
LLMRegistry.register(ChromeBuiltInLlm);
