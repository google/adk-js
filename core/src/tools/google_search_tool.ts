/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */
import {GenerateContentConfig} from '@google/genai';

import type {BaseLlm} from '../models/base_llm.js';
import {isGemini1Model, isGeminiModel} from '../utils/model_name.js';

import type {BaseTool, ToolProcessLlmRequest} from './base_tool.js';
import {BuiltInTool} from './built_in_tool.js';

const GOOGLE_SEARCH_TOOL_SIGNATURE_SYMBOL = Symbol.for(
  'google.adk.googleSearchTool',
);

const GOOGLE_SEARCH_AGENT_TOOL_FACTORY_SYMBOL = Symbol.for(
  'google.adk.googleSearchAgentToolFactory',
);

/**
 * Factory signature creating a `GoogleSearchAgentTool` wrapper when
 * substituting {@link GoogleSearchTool} under `bypassMultiToolsLimit: true`.
 */
export type GoogleSearchAgentToolFactory = (
  model: string | BaseLlm,
) => BaseTool;

function isGoogleSearchAgentToolFactory(
  value: unknown,
): value is GoogleSearchAgentToolFactory {
  return typeof value === 'function';
}

/**
 * Registers the `GoogleSearchAgentTool` factory in a process-global slot so
 * bundled runtimes resolve it without a dynamic import or a static
 * `LlmAgent` <-> `AgentTool` cycle. Passing `undefined` clears the slot.
 */
export function registerGoogleSearchAgentToolFactory(
  factory: GoogleSearchAgentToolFactory | undefined,
): void {
  if (factory === undefined) {
    Reflect.deleteProperty(globalThis, GOOGLE_SEARCH_AGENT_TOOL_FACTORY_SYMBOL);
    return;
  }
  Reflect.set(globalThis, GOOGLE_SEARCH_AGENT_TOOL_FACTORY_SYMBOL, factory);
}

/**
 * Returns the registered `GoogleSearchAgentTool` factory, if any.
 */
export function getRegisteredGoogleSearchAgentToolFactory():
  GoogleSearchAgentToolFactory | undefined {
  const registered: unknown = Reflect.get(
    globalThis,
    GOOGLE_SEARCH_AGENT_TOOL_FACTORY_SYMBOL,
  );
  return isGoogleSearchAgentToolFactory(registered) ? registered : undefined;
}

/**
 * Configuration options for {@link GoogleSearchTool}.
 */
export interface GoogleSearchToolParams {
  /**
   * Whether to bypass the built-in multi-tools limitation so this tool can be
   * wrapped and used alongside other tools in the same agent.
   */
  bypassMultiToolsLimit?: boolean;
}

/**
 * Type guard checking whether an object is a {@link GoogleSearchTool} instance.
 */
export function isGoogleSearchTool(obj: unknown): obj is GoogleSearchTool {
  return (
    typeof obj === 'object' &&
    obj !== null &&
    GOOGLE_SEARCH_TOOL_SIGNATURE_SYMBOL in obj &&
    obj[GOOGLE_SEARCH_TOOL_SIGNATURE_SYMBOL] === true
  );
}

/**
 * A built-in tool that is automatically invoked by Gemini 2 models to retrieve
 * search results from Google Search.
 *
 * This tool operates internally within the model and does not require or
 * perform local code execution.
 */
export class GoogleSearchTool extends BuiltInTool {
  /** A unique symbol identifying {@link GoogleSearchTool} instances. */
  readonly [GOOGLE_SEARCH_TOOL_SIGNATURE_SYMBOL] = true;

  /**
   * Whether to wrap this tool for multi-tool compatibility inside `LlmAgent`
   * and bypass the Gemini 1.x single-tool guard.
   */
  readonly bypassMultiToolsLimit: boolean;

  constructor(params: GoogleSearchToolParams = {}) {
    super({name: 'google_search', description: 'Google Search Tool'});
    this.bypassMultiToolsLimit = params.bypassMultiToolsLimit ?? false;
  }

  protected override async applyBuiltInConfig({
    llmRequest,
  }: ToolProcessLlmRequest): Promise<void> {
    if (!llmRequest.model) {
      return;
    }

    llmRequest.config = llmRequest.config || ({} as GenerateContentConfig);
    llmRequest.config.tools = llmRequest.config.tools || [];

    if (isGemini1Model(llmRequest.model)) {
      if (!this.bypassMultiToolsLimit && llmRequest.config.tools.length > 0) {
        throw new Error(
          'Google search tool can not be used with other tools in Gemini 1.x.',
        );
      }

      llmRequest.config.tools.push({
        googleSearchRetrieval: {},
      });

      return;
    }

    if (isGeminiModel(llmRequest.model)) {
      llmRequest.config.tools.push({
        googleSearch: {},
      });

      return;
    }

    throw new Error(
      `Google search tool is not supported for model ${llmRequest.model}`,
    );
  }
}

/**
 * A global instance of {@link GoogleSearchTool}.
 */
export const GOOGLE_SEARCH = new GoogleSearchTool();
