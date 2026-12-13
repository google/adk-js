/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {Context} from '../agents/context.js';
import type {InvocationContext} from '../agents/invocation_context.js';
import {BaseTool} from '../tools/base_tool.js';
import {
  describeValueType,
  getErrorMessage,
  isInvocationCancellation,
} from '../utils/error_utils.js';
import {logger} from '../utils/logger.js';
import {
  isPausedInvocation,
  type PerItemFailuresCounter,
  REFLECT_AND_RETRY_RESPONSE_TYPE,
  resolveScopeKey,
  ScopedFailureTracker,
  type ToolFailureResponse,
  TrackingScope,
  validateMaxRetries,
} from './_reflect_retry_utils.js';
import {BasePlugin} from './base_plugin.js';

/**
 * A mapping from a tool's name to its consecutive failure count.
 */
export type PerToolFailuresCounter = PerItemFailuresCounter;

/**
 * Context provided to reflection and retry-exceeded guidance providers.
 */
export interface ToolReflectionContext {
  /** Name of the tool that failed. */
  readonly toolName: string;
  /** Arguments passed to the failed tool call. */
  readonly toolArgs: Record<string, unknown>;
  /** The thrown error, or the value returned by `extractErrorFromResult`. */
  readonly error: unknown;
  /** Formatted error details string (`"<ErrorName>: <message>"` for `Error` instances). */
  readonly errorDetails: string;
  /**
   * Consecutive failure count, capped at `maxRetries` once the limit is
   * exceeded (`0` when `maxRetries` is `0`).
   */
  readonly retryCount: number;
  /** The plugin's configured retry limit. */
  readonly maxRetries: number;
  /** The tool execution context of the failed call. */
  readonly toolContext: Context;
  /**
   * The built-in guidance text for this failure, which a provider can return,
   * extend, or ignore.
   */
  readonly defaultGuidance: string;
}

/**
 * Synchronous or asynchronous function returning custom guidance text for a
 * tool failure.
 */
export type ToolReflectionGuidanceProvider = (
  context: ToolReflectionContext,
) => string | Promise<string>;

function stringifyErrorValue(error: unknown): string {
  if (error instanceof Error) {
    return error.message;
  }
  if (typeof error === 'string') {
    return error;
  }
  if (typeof error === 'object' && error !== null) {
    try {
      const serialized = JSON.stringify(error);
      if (serialized !== undefined) {
        return serialized;
      }
    } catch {
      // Fall through when the object contains circular references, BigInt, or
      // throwing getters.
    }
    try {
      const fallback = getErrorMessage(error);
      return fallback === '[object Object]' ? '[unserializable]' : fallback;
    } catch {
      return '[unserializable]';
    }
  }
  return getErrorMessage(error);
}

function safeJsonStringify(value: unknown): string {
  try {
    return JSON.stringify(value ?? {}, null, 2) ?? '{}';
  } catch {
    return '[unserializable]';
  }
}

function validateGuidanceOption(value: unknown): void {
  if (
    value !== undefined &&
    typeof value !== 'string' &&
    typeof value !== 'function'
  ) {
    throw new TypeError(
      `Guidance must be a string or a function, got ${describeValueType(value)}.`,
    );
  }
}

async function resolveGuidance(
  provider: string | ToolReflectionGuidanceProvider,
  reflectionContext: ToolReflectionContext,
): Promise<string> {
  if (typeof provider === 'string') {
    return provider;
  }
  return await provider(reflectionContext);
}

/**
 * Options for configuring {@link ReflectAndRetryToolPlugin}.
 */
export interface ReflectAndRetryToolPluginOptions {
  /**
   * Plugin instance identifier.
   * Defaults to 'reflect_retry_tool_plugin'.
   */
  name?: string;

  /**
   * Maximum consecutive failures before giving up (0 = no retries).
   * Defaults to 3.
   */
  maxRetries?: number;

  /**
   * If true, raises the final exception when the retry limit is reached.
   * If false, returns structured retry-exceeded guidance instead.
   * Defaults to true.
   */
  throwExceptionIfRetryExceeded?: boolean;

  /**
   * Determines the lifecycle of the error tracking state.
   * Defaults to `TrackingScope.INVOCATION` (tracking per-invocation).
   */
  trackingScope?: TrackingScope;

  /**
   * Custom guidance for retry attempts: a string, or a sync or async function
   * taking a {@link ToolReflectionContext}. `undefined` keeps the built-in
   * text.
   */
  readonly reflectionGuidance?: string | ToolReflectionGuidanceProvider;

  /**
   * Custom guidance once the retry limit is exceeded and
   * `throwExceptionIfRetryExceeded` is `false`: a string, or a sync or async
   * function taking a {@link ToolReflectionContext}. `undefined` keeps the
   * built-in text.
   */
  readonly retryExceededGuidance?: string | ToolReflectionGuidanceProvider;
}

/**
 * Provides self-healing, concurrent-safe error recovery for tool failures.
 *
 * This plugin intercepts tool failures, provides structured guidance to the LLM
 * for reflection and correction, and retries the operation up to a configurable
 * limit.
 *
 * **Key Features:**
 * - **Concurrency Safe:** Uses locking to safely handle parallel tool executions.
 * - **Configurable Scope:** Tracks failures per-invocation (default) or globally
 *   using the {@link TrackingScope} enum.
 * - **Extensible Scoping:** The `getScopeKey` method can be overridden to
 *   implement custom tracking logic (e.g., per-user or per-session).
 * - **Granular Tracking:** Failure counts are tracked per-tool within the defined
 *   scope. A success with one tool resets its counter without affecting others.
 * - **Custom Error Extraction:** Supports detecting errors in normal tool responses
 *   that do not throw exceptions, by overriding `extractErrorFromResult`.
 *
 * @example
 * ```typescript
 * import {ReflectAndRetryToolPlugin, TrackingScope} from '@google/adk';
 *
 * // Example 1: Track failures per invocation (default)
 * const errorPlugin = new ReflectAndRetryToolPlugin({maxRetries: 3});
 *
 * // Example 2: Track failures globally across all turns
 * const globalPlugin = new ReflectAndRetryToolPlugin({
 *   maxRetries: 5,
 *   trackingScope: TrackingScope.GLOBAL,
 * });
 *
 * // Example 3: Do not throw exception when retry limit is exceeded
 * const softFailPlugin = new ReflectAndRetryToolPlugin({
 *   maxRetries: 3,
 *   throwExceptionIfRetryExceeded: false,
 * });
 * ```
 */
export class ReflectAndRetryToolPlugin extends BasePlugin {
  readonly maxRetries: number;
  readonly throwExceptionIfRetryExceeded: boolean;
  readonly scope: TrackingScope;
  readonly reflectionGuidance?: string | ToolReflectionGuidanceProvider;
  readonly retryExceededGuidance?: string | ToolReflectionGuidanceProvider;
  private readonly tracker: ScopedFailureTracker;

  /**
   * Initializes the {@link ReflectAndRetryToolPlugin}.
   *
   * @param options - Configuration options for the plugin.
   */
  constructor(options: ReflectAndRetryToolPluginOptions = {}) {
    super(options.name ?? 'reflect_retry_tool_plugin');

    const retries = validateMaxRetries(options.maxRetries ?? 3);
    validateGuidanceOption(options.reflectionGuidance);
    validateGuidanceOption(options.retryExceededGuidance);

    this.maxRetries = retries;
    this.throwExceptionIfRetryExceeded =
      options.throwExceptionIfRetryExceeded ?? true;
    this.scope = options.trackingScope ?? TrackingScope.INVOCATION;
    this.reflectionGuidance = options.reflectionGuidance;
    this.retryExceededGuidance = options.retryExceededGuidance;
    this.tracker = new ScopedFailureTracker();
  }

  /**
   * Handles successful tool calls or extracts and processes errors.
   *
   * @param params - The tool callback parameters.
   * @returns An optional record containing reflection guidance if an error is
   *   detected, or undefined if the tool call was successful or the response is
   *   already a reflection message.
   */
  override async afterToolCallback({
    tool,
    toolArgs,
    toolContext,
    result,
  }: {
    tool: BaseTool;
    toolArgs: Record<string, unknown>;
    toolContext: Context;
    result?: Record<string, unknown> | null;
  }): Promise<Record<string, unknown> | undefined> {
    if (toolContext.abortSignal?.aborted === true) {
      return undefined;
    }

    if (
      result &&
      typeof result === 'object' &&
      result['response_type'] === REFLECT_AND_RETRY_RESPONSE_TYPE
    ) {
      return undefined;
    }

    // A call that requested confirmation or credentials returns a placeholder
    // before pausing (and confirmation placeholders carry an "error" key); it
    // is neither a tool failure nor a success.
    const callId = toolContext.functionCallId;
    if (
      callId &&
      ((toolContext.actions?.requestedToolConfirmations &&
        Object.hasOwn(
          toolContext.actions.requestedToolConfirmations,
          callId,
        )) ||
        (toolContext.actions?.requestedAuthConfigs &&
          Object.hasOwn(toolContext.actions.requestedAuthConfigs, callId)))
    ) {
      return undefined;
    }

    const error = await this.extractErrorFromResult({
      tool,
      toolArgs,
      toolContext,
      result,
    });

    if (error != null) {
      return await this.handleToolError(tool, toolArgs, toolContext, error);
    }

    // On success, reset the failure count for this specific tool within its scope.
    await this.resetFailuresForTool(toolContext, tool.name);
    return undefined;
  }

  /**
   * Extracts an error from a successful tool result and triggers retry logic.
   *
   * This is useful when a tool call finishes without throwing an exception but
   * the result contains an error payload like `{status: 'error', message: '...'}`
   * that should be handled by the plugin.
   *
   * @param params - Tool execution context and result.
   * @returns The extracted error if any, or undefined if no error was detected.
   */
  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  async extractErrorFromResult(params: {
    tool: BaseTool;
    toolArgs: Record<string, unknown>;
    toolContext: Context;
    result: unknown;
  }): Promise<unknown | undefined> {
    return undefined;
  }

  /**
   * Handles tool exceptions by providing reflection guidance.
   *
   * @param params - The error callback parameters.
   * @returns An optional record containing reflection guidance for the error.
   */
  override async onToolErrorCallback({
    tool,
    toolArgs,
    toolContext,
    error,
  }: {
    tool: BaseTool;
    toolArgs: Record<string, unknown>;
    toolContext: Context;
    error: Error;
  }): Promise<Record<string, unknown> | undefined> {
    if (isInvocationCancellation(error, toolContext.abortSignal)) {
      return undefined;
    }
    return await this.handleToolError(tool, toolArgs, toolContext, error);
  }

  /**
   * Drops invocation-scoped failure counts once a non-paused run ends.
   *
   * Counts for paused runs remain under the invocation ID until the invocation
   * completes or fails; abandoned interrupts—and denied confirmation on a
   * long-running tool in a non-resumable app—stay in memory for the lifetime
   * of the plugin.
   */
  override async afterRunCallback({
    invocationContext,
  }: {
    invocationContext: InvocationContext;
  }): Promise<void> {
    await this.clearInvocationFailures(invocationContext, {keepIfPaused: true});
  }

  /**
   * Drops invocation-scoped failure counts when a run fails.
   */
  override async onRunErrorCallback({
    invocationContext,
  }: {
    invocationContext: InvocationContext;
    error: Error;
  }): Promise<void> {
    await this.clearInvocationFailures(invocationContext, {
      keepIfPaused: false,
    });
  }

  private async clearInvocationFailures(
    invocationContext: InvocationContext,
    options: {keepIfPaused: boolean},
  ): Promise<void> {
    if (this.scope !== TrackingScope.INVOCATION) {
      return;
    }
    const invocationId = invocationContext.invocationId;
    if (!invocationId) {
      return;
    }
    try {
      const scopeKey = this.getScopeKey(new Context({invocationContext}));
      // A paused agent invocation resumes under the same invocation ID, so keep
      // its counts until it completes or fails (bare Workflow roots mint a fresh
      // invocation ID per turn and return false from isPausedInvocation). A key
      // that does not embed the invocation ID (such as a per-session or
      // per-user override) is meant to outlive the run.
      if (!scopeKey.includes(invocationId)) {
        return;
      }
      if (options.keepIfPaused && isPausedInvocation(invocationContext)) {
        return;
      }
      await this.tracker.clearScope(scopeKey);
    } catch (error: unknown) {
      logger.warn(
        `Failed to clear failure counts for invocation ${invocationId}: ${getErrorMessage(error)}`,
      );
    }
  }

  /**
   * Central, thread-safe logic for processing tool errors.
   *
   * @param tool - The tool that was called.
   * @param toolArgs - The arguments passed to the tool.
   * @param toolContext - The context of the tool call.
   * @param error - The error to be handled.
   * @returns An optional record containing reflection guidance for the error.
   */
  protected async handleToolError(
    tool: BaseTool,
    toolArgs: Record<string, unknown>,
    toolContext: Context,
    error: unknown,
  ): Promise<Record<string, unknown> | undefined> {
    let currentRetries = 0;
    if (this.maxRetries > 0) {
      const scopeKey = this.getScopeKey(toolContext);
      currentRetries = await this.tracker.increment(scopeKey, tool.name);
    }

    const exceeded = this.maxRetries === 0 || currentRetries > this.maxRetries;
    if (exceeded && this.throwExceptionIfRetryExceeded) {
      throw this.ensureException(error);
    }

    const errorDetails = this.formatErrorDetails(error);
    const retryCount = Math.min(currentRetries, this.maxRetries);
    const provider = exceeded
      ? this.retryExceededGuidance
      : this.reflectionGuidance;
    const defaultGuidance = exceeded
      ? this.getDefaultRetryExceededGuidance(tool.name, toolArgs, errorDetails)
      : this.getDefaultReflectionGuidance(
          tool.name,
          toolArgs,
          errorDetails,
          retryCount,
        );

    let guidance = defaultGuidance;
    if (provider !== undefined) {
      guidance = await resolveGuidance(provider, {
        toolName: tool.name,
        toolArgs,
        error,
        errorDetails,
        retryCount,
        maxRetries: this.maxRetries,
        toolContext,
        defaultGuidance,
      });
    }

    if (typeof guidance !== 'string') {
      throw new TypeError(
        `Guidance must be a string, got ${describeValueType(guidance)}.`,
      );
    }

    if (exceeded) {
      return this.getToolRetryExceedMsg(tool, toolArgs, error, guidance);
    }
    return this.createToolReflectionResponse(
      tool,
      toolArgs,
      error,
      currentRetries,
      guidance,
    );
  }

  /**
   * Returns a unique key for the state tracker based on the configured scope.
   *
   * This method can be overridden in a subclass to implement custom scoping
   * logic, for example tracking failures on a per-user or per-session basis.
   *
   * @param toolContext - The tool context.
   * @returns The resolved scope key.
   */
  protected getScopeKey(toolContext: Context): string {
    return resolveScopeKey(this.scope, toolContext.invocationId);
  }

  /**
   * Atomically resets the failure count for a tool and cleans up state.
   *
   * @param toolContext - The tool context.
   * @param toolName - The name of the tool.
   */
  protected async resetFailuresForTool(
    toolContext: Context,
    toolName: string,
  ): Promise<void> {
    const scopeKey = this.getScopeKey(toolContext);
    await this.tracker.reset(scopeKey, toolName);
  }

  /**
   * Ensures the given error is an Error instance, wrapping if not.
   *
   * @param error - The error object.
   * @returns An Error instance.
   */
  protected ensureException(error: unknown): Error {
    return error instanceof Error
      ? error
      : new Error(stringifyErrorValue(error), {cause: error});
  }

  /**
   * Formats error details for inclusion in the reflection message.
   *
   * @param error - The error object.
   * @returns Formatted error string.
   */
  protected formatErrorDetails(error: unknown): string {
    if (error instanceof Error) {
      const name = error.name || 'Error';
      return `${name}: ${error.message}`;
    }
    return stringifyErrorValue(error);
  }

  /**
   * Generates the default reflection guidance message for a retry attempt.
   */
  protected getDefaultReflectionGuidance(
    toolName: string,
    toolArgs: Record<string, unknown>,
    errorDetails: string,
    retryCount: number,
  ): string {
    const argsSummary = safeJsonStringify(toolArgs);
    return `
The call to tool \`${toolName}\` failed.

**Error Details:**
\`\`\`
${errorDetails}
\`\`\`

**Tool Arguments Used:**
\`\`\`json
${argsSummary}
\`\`\`

**Reflection Guidance:**
This is retry attempt **${retryCount} of ${this.maxRetries}**. Analyze the error and the arguments you provided. Do not repeat the exact same call. Consider the following before your next attempt:

1.  **Invalid Parameters**: Does the error suggest that one or more arguments are incorrect, badly formatted, or missing? Review the tool's schema and your arguments.
2.  **State or Preconditions**: Did a previous step fail or not produce the necessary state/resource for this tool to succeed?
3.  **Alternative Approach**: Is this the right tool for the job? Could another tool or a different sequence of steps achieve the goal?
4.  **Simplify the Task**: Can you break the problem down into smaller, simpler steps?
5.  **Wrong Function Name**: Does the error indicates the tool is not found? Please check again and only use available tools.

Formulate a new plan based on your analysis and try a corrected or different approach.
`.trim();
  }

  /**
   * Generates the default guidance message once the retry limit is exceeded.
   */
  protected getDefaultRetryExceededGuidance(
    toolName: string,
    toolArgs: Record<string, unknown>,
    errorDetails: string,
  ): string {
    const argsSummary = safeJsonStringify(toolArgs);
    return `
The tool \`${toolName}\` has failed consecutively ${this.maxRetries} times and the retry limit has been exceeded.

**Last Error:**
\`\`\`
${errorDetails}
\`\`\`

**Last Arguments Used:**
\`\`\`json
${argsSummary}
\`\`\`

**Final Instruction:**
**Do not attempt to use the \`${toolName}\` tool again for this task.** You must now try a different approach. Acknowledge the failure and devise a new strategy, potentially using other available tools or informing the user that the task cannot be completed.
`.trim();
  }

  /**
   * Generates structured reflection guidance for tool failures.
   *
   * @param tool - The tool that failed.
   * @param toolArgs - The arguments supplied to the tool.
   * @param error - The error encountered.
   * @param retryCount - The current retry count.
   * @param reflectionGuidance - Optional custom guidance text overriding the
   *   default message.
   * @returns The structured tool failure response record.
   */
  protected createToolReflectionResponse(
    tool: BaseTool,
    toolArgs: Record<string, unknown>,
    error: unknown,
    retryCount: number,
    reflectionGuidance?: string,
  ): Record<string, unknown> {
    const guidance =
      reflectionGuidance ??
      this.getDefaultReflectionGuidance(
        tool.name,
        toolArgs,
        this.formatErrorDetails(error),
        retryCount,
      );

    const response: ToolFailureResponse = {
      response_type: REFLECT_AND_RETRY_RESPONSE_TYPE,
      error_type: error instanceof Error ? error.name || 'Error' : 'ToolError',
      error_details: stringifyErrorValue(error),
      retry_count: retryCount,
      reflection_guidance: guidance,
    };

    return response;
  }

  /**
   * Generates guidance when the maximum retry limit is exceeded.
   *
   * @param tool - The tool that failed.
   * @param toolArgs - The arguments supplied to the tool.
   * @param error - The error encountered.
   * @param retryExceededGuidance - Optional custom guidance text overriding the
   *   default message.
   * @returns The structured retry-exceeded failure response record.
   */
  protected getToolRetryExceedMsg(
    tool: BaseTool,
    toolArgs: Record<string, unknown>,
    error: unknown,
    retryExceededGuidance?: string,
  ): Record<string, unknown> {
    const guidance =
      retryExceededGuidance ??
      this.getDefaultRetryExceededGuidance(
        tool.name,
        toolArgs,
        this.formatErrorDetails(error),
      );

    const response: ToolFailureResponse = {
      response_type: REFLECT_AND_RETRY_RESPONSE_TYPE,
      error_type: error instanceof Error ? error.name || 'Error' : 'ToolError',
      error_details: stringifyErrorValue(error),
      retry_count: this.maxRetries,
      reflection_guidance: guidance,
    };

    return response;
  }
}
