/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  Behavior,
  FunctionDeclaration,
  FunctionResponseScheduling,
} from '@google/genai';

import {
  type LlmRequest,
  registerToolDeclaration,
} from '../models/llm_request.js';
import {isPlainObject} from '../utils/content_utils.js';
import {getGoogleLlmVariant} from '../utils/variant_utils.js';

import {Context} from '../agents/context.js';
import {IN_MODEL_TOOL_SYMBOL, isInModelTool} from './in_model_tool.js';

export {IN_MODEL_TOOL_SYMBOL, isInModelTool};

/**
 * The parameters for `runAsync`.
 */
export interface RunAsyncToolRequest {
  args: Record<string, unknown>;
  toolContext: Context;
}

/**
 * The parameters for `processLlmRequest`.
 */
export interface ToolProcessLlmRequest {
  toolContext: Context;
  llmRequest: LlmRequest;
}

/**
 * Parameters for the BaseTool constructor.
 */
export interface BaseToolParams {
  name: string;
  description: string;
  isLongRunning?: boolean;
  /** Optional JSON-serializable key-value metadata associated with the tool. */
  customMetadata?: Record<string, unknown>;
  /**
   * Optional Live API execution behavior (`BLOCKING` or `NON_BLOCKING`)
   * applied to this tool's `FunctionDeclaration` in live mode
   * (`BidiGenerateContent`). Ignored in non-live requests. Note:
   * `NON_BLOCKING` only tells the model not to wait for the response; ADK
   * still awaits tool execution in the live receive loop, so a slow tool
   * delays processing of subsequent model messages.
   */
  behavior?: Behavior;
  /**
   * Optional Live API scheduling policy for this tool's function responses
   * (`SILENT`, `WHEN_IDLE`, or `INTERRUPT`). Applied to `FunctionResponse` in
   * live mode; when `behavior` is omitted, live preprocessing marks the
   * declaration `NON_BLOCKING`. Note: for async-generator streaming tools,
   * this applies only to the initial pending response; subsequent streamed
   * outputs are sent as plain user text.
   */
  responseScheduling?: FunctionResponseScheduling;
}

/**
 * A unique symbol to identify ADK agent classes.
 * Defined once and shared by all BaseTool instances.
 */
const BASE_TOOL_SIGNATURE_SYMBOL = Symbol.for('google.adk.baseTool');

/**
 * Type guard to check if an object is an instance of BaseTool.
 * @param obj The object to check.
 * @returns True if the object is an instance of BaseTool, false otherwise.
 */
export function isBaseTool(obj: unknown): obj is BaseTool {
  return (
    typeof obj === 'object' &&
    obj !== null &&
    BASE_TOOL_SIGNATURE_SYMBOL in obj &&
    obj[BASE_TOOL_SIGNATURE_SYMBOL] === true
  );
}

/**
 * The base class for all tools.
 */
export abstract class BaseTool {
  /** A unique symbol to identify ADK base tool class. */
  readonly [BASE_TOOL_SIGNATURE_SYMBOL] = true;

  readonly name: string;
  readonly description: string;
  readonly isLongRunning: boolean;
  /** Optional JSON-serializable key-value metadata associated with the tool. */
  customMetadata?: Record<string, unknown>;
  /**
   * Optional Live API execution behavior applied to this tool's declaration in
   * live mode (`BidiGenerateContent`).
   */
  readonly behavior?: Behavior;
  /**
   * Optional Live API scheduling policy for this tool's function responses.
   * Only applied in live mode (`BidiGenerateContent`).
   */
  readonly responseScheduling?: FunctionResponseScheduling;

  /**
   * Base constructor for a tool.
   *
   * @param params The parameters for `BaseTool`.
   */
  constructor(params: BaseToolParams) {
    this.name = params.name;
    this.description = params.description;
    this.isLongRunning = params.isLongRunning ?? false;
    this.customMetadata = params.customMetadata;
    this.behavior = params.behavior;
    this.responseScheduling = params.responseScheduling;
  }

  /**
   * Gets the OpenAPI specification of this tool in the form of a
   * FunctionDeclaration.
   *
   * NOTE
   * - Required if subclass uses the default implementation of
   *   `processLlmRequest` to add function declaration to LLM request.
   * - Otherwise, can be skipped, e.g. for a built-in GoogleSearch tool for
   *   Gemini.
   *
   * @return The FunctionDeclaration of this tool, or undefined if it doesn't
   *     need to be added to LlmRequest.config.
   */
  _getDeclaration(): FunctionDeclaration | undefined {
    return undefined;
  }

  /**
   * Runs the tool with the given arguments and context.
   *
   * NOTE
   * - Required if this tool needs to run at the client side.
   * - Otherwise, can be skipped, e.g. for a built-in GoogleSearch tool for
   *   Gemini.
   *
   * @param request The request to run the tool.
   * @return A promise that resolves to the tool response.
   */
  abstract runAsync(request: RunAsyncToolRequest): Promise<unknown>;

  /**
   * Whether this tool needs a human to approve `args` before it runs.
   *
   * The gate itself lives in the tool that owns it (see `FunctionTool`), but
   * the resume path has to ask the same question a turn later, to check that an
   * approval it is about to honour belongs to a tool that gates at all. A tool
   * that never gates returns false here, which is the safe default: an approval
   * naming it is meaningless and gets rejected rather than executed. Mirrors
   * Python's `BaseTool.check_require_confirmation`.
   *
   * @param _args The arguments the tool would run with.
   * @param _toolContext The context of the call, when there is one.
   * @return Whether the call requires confirmation.
   */
  async checkRequireConfirmation(
    _args: Record<string, unknown>,
    _toolContext?: Context,
  ): Promise<boolean> {
    return false;
  }

  /**
   * Processes the outgoing LLM request for this tool.
   *
   * Use cases:
   * - Most common use case is adding this tool to the LLM request.
   * - Some tools may just preprocess the LLM request before it's sent out.
   *
   * @param request The request to process the LLM request.
   */
  async processLlmRequest({llmRequest}: ToolProcessLlmRequest): Promise<void> {
    const functionDeclaration = this._getDeclaration();
    if (!functionDeclaration) {
      return;
    }

    // An in-model tool holds the name only so a call naming it can be routed;
    // a callable tool of the same name displaces it rather than colliding.
    // `Object.hasOwn` rather than a plain lookup, so a tool named after an
    // `Object.prototype` member does not collide with the inherited value.
    const registered = Object.hasOwn(llmRequest.toolsDict, this.name)
      ? llmRequest.toolsDict[this.name]
      : undefined;
    if (registered && !isInModelTool(registered)) {
      throw new Error(`Duplicate tool name: ${this.name}`);
    }

    registerToolDeclaration({
      llmRequest,
      tool: this,
      declaration: functionDeclaration,
    });
  }

  /**
   * Returns `errorType` when `response` is a plain object carrying a truthy own
   * `'error'` property, or `undefined` otherwise.
   *
   * @internal
   */
  protected static detectTruthyErrorField(
    response: unknown,
    errorType: string,
  ): string | undefined {
    return isPlainObject(response) &&
      Object.hasOwn(response, 'error') &&
      response['error']
      ? errorType
      : undefined;
  }

  /**
   * Telemetry hook that returns an error classification when a tool response
   * indicates failure without throwing.
   *
   * @internal
   */
  detectErrorInResponse(_response: unknown): string | undefined {
    return undefined;
  }

  /**
   * The Google API LLM variant to use.
   */
  get apiVariant() {
    return getGoogleLlmVariant();
  }
}
