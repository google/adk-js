/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import type {Part} from '@google/genai';
import {isEqual} from 'lodash-es';

import type {Context} from '../agents/context.js';
import {
  lastNonTransientContent,
  type LlmRequest,
} from '../models/llm_request.js';
import type {LlmResponse} from '../models/llm_response.js';
import type {State} from '../sessions/state.js';
import type {BaseTool} from '../tools/base_tool.js';
import {isGenAiPart, isPlainObject} from '../utils/content_utils.js';
import {formatUntrustedValueForError} from '../utils/error_utils.js';
import {BasePlugin} from './base_plugin.js';

/** Temp state key storing tool-returned `Part`s in `'next_model_call'` mode. */
export const PARTS_RETURNED_BY_TOOLS_ID = 'temp:PARTS_RETURNED_BY_TOOLS_ID';

/** Session state key storing retained `Part`s across turns in `'session'` mode. */
export const SESSION_PARTS_RETURNED_BY_TOOLS_ID =
  'multimodal_tool_results_plugin:PARTS_RETURNED_BY_TOOLS_ID';

const DEFAULT_PLUGIN_NAME = 'multimodal_tool_results_plugin';
const CURRENT_TURN_KEY =
  'temp:multimodal_tool_results_plugin:current_turn_parts';
const SESSION_UPDATED_KEY =
  'temp:multimodal_tool_results_plugin:updated_in_invocation';

/** How long tool-returned `Part` values stay attached to model requests. */
export type MultimodalToolResultsRetention = 'next_model_call' | 'session';

/** Configuration options for {@link MultimodalToolResultsPlugin}. */
export interface MultimodalToolResultsPluginOptions {
  /** Plugin instance name. Defaults to `'multimodal_tool_results_plugin'`. */
  name?: string;
  /** Part retention mode. Defaults to `'next_model_call'`. */
  retention?: MultimodalToolResultsRetention;
}

function extractToolResultParts(result: unknown): readonly Part[] | undefined {
  if (Array.isArray(result)) {
    return result.length > 0 && result.every(isGenAiPart) ? result : undefined;
  }
  if (isGenAiPart(result)) {
    return [result];
  }
  if (!isPlainObject(result)) {
    return undefined;
  }
  const keys = Object.keys(result);
  const wrapped =
    keys.length === 1 && keys[0] === 'results' ? result['results'] : undefined;
  return Array.isArray(wrapped) &&
    wrapped.length > 0 &&
    wrapped.every(isGenAiPart)
    ? wrapped
    : undefined;
}

function getStoredParts(state: State, key: string): readonly Part[] {
  const value = state.get<Part[]>(key);
  return Array.isArray(value) ? value : [];
}

function appendStoredParts(
  state: State,
  key: string,
  parts: readonly Part[],
): void {
  state.set(key, [...getStoredParts(state, key), ...parts]);
}

/**
 * Captures `@google/genai` `Part` values returned by tools (direct `Part`,
 * `Part[]`, or `{results: Part[]}`) and attaches them to outgoing
 * `LlmRequest` contents.
 *
 * Parts are detected by shape, so plain tool results whose own keys are all
 * `Part` fields (for example `{text: '...'}` or `{results: [{text: '...'}]}`)
 * are also captured and, in `'session'` retention mode, persisted to session
 * state; include a non-`Part` key on ordinary results to avoid capture.
 */
export class MultimodalToolResultsPlugin extends BasePlugin {
  private readonly retention: MultimodalToolResultsRetention;

  constructor(options: MultimodalToolResultsPluginOptions = {}) {
    super(options.name ?? DEFAULT_PLUGIN_NAME);
    const retention = options.retention ?? 'next_model_call';
    if (retention !== 'next_model_call' && retention !== 'session') {
      throw new RangeError(
        `MultimodalToolResultsPluginOptions.retention must be 'next_model_call' or 'session', got ${formatUntrustedValueForError(retention)}.`,
      );
    }
    this.retention = retention;
  }

  /** Saves tool-returned `Part` values into state for upcoming model calls. */
  override async afterToolCallback({
    toolContext: {state},
    result,
  }: {
    tool: BaseTool;
    toolArgs: Record<string, unknown>;
    toolContext: Context;
    result: Record<string, unknown> | Part | readonly Part[];
  }): Promise<Record<string, unknown> | undefined> {
    const extracted = extractToolResultParts(result);
    if (!extracted) {
      return undefined;
    }

    const parts = extracted.map((part) => structuredClone(part));
    if (this.retention === 'session') {
      // Keep inlineData one-shot while persisting non-inlineData parts across turns.
      const sessionParts = parts.filter(
        (part) => part.inlineData === undefined,
      );
      if (sessionParts.length > 0) {
        if (!state.has(SESSION_UPDATED_KEY)) {
          state.set(SESSION_UPDATED_KEY, true);
          state.set(SESSION_PARTS_RETURNED_BY_TOOLS_ID, sessionParts);
        } else {
          appendStoredParts(
            state,
            SESSION_PARTS_RETURNED_BY_TOOLS_ID,
            sessionParts,
          );
        }
      }
      appendStoredParts(state, CURRENT_TURN_KEY, parts);
    } else {
      appendStoredParts(state, PARTS_RETURNED_BY_TOOLS_ID, parts);
    }
    return undefined;
  }

  /** Attaches saved tool parts to the last non-transient `Content`. */
  override async beforeModelCallback({
    callbackContext: {state},
    llmRequest,
  }: {
    callbackContext: Context;
    llmRequest: LlmRequest;
  }): Promise<LlmResponse | undefined> {
    if (llmRequest.contents.length === 0) {
      return undefined;
    }

    let partsToAttach: readonly Part[];
    if (this.retention === 'session') {
      const sessionParts = getStoredParts(
        state,
        SESSION_PARTS_RETURNED_BY_TOOLS_ID,
      );
      const currentParts = getStoredParts(state, CURRENT_TURN_KEY);
      partsToAttach = [
        ...sessionParts.filter((p) => !currentParts.some((c) => isEqual(c, p))),
        ...currentParts,
      ];
      if (currentParts.length > 0) state.set(CURRENT_TURN_KEY, []);
    } else {
      partsToAttach = getStoredParts(state, PARTS_RETURNED_BY_TOOLS_ID);
      if (partsToAttach.length > 0) state.set(PARTS_RETURNED_BY_TOOLS_ID, []);
    }

    if (partsToAttach.length > 0) {
      const target =
        lastNonTransientContent(llmRequest) ??
        llmRequest.contents[llmRequest.contents.length - 1];
      target.parts ??= [];
      target.parts.push(...partsToAttach.map((part) => structuredClone(part)));
    }
    return undefined;
  }
}
