/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {Content, Part} from '@google/genai';

import {BaseAgent} from '../agents/base_agent.js';
import {Context} from '../agents/context.js';
import {InvocationContext} from '../agents/invocation_context.js';
import {
  Event,
  getFunctionCalls,
  getFunctionResponses,
  isFinalResponse,
} from '../events/event.js';
import {LlmRequest} from '../models/llm_request.js';
import {LlmResponse} from '../models/llm_response.js';
import {BaseTool} from '../tools/base_tool.js';
import {logger} from '../utils/logger.js';

import {
  classifyToolResultError,
  isDurableNodeError,
  markToolErrorRecorded,
  popToolErrorRecorded,
  type ToolResultClassifier,
  validateToolResultClassifier,
} from './_callback_helpers.js';
import {BasePlugin} from './base_plugin.js';

/**
 * Formats a value with `String()`, returning `'[unserializable]'` if coercion
 * throws (for example on null-prototype objects or revoked proxies).
 */
function safeToString(value: unknown): string {
  try {
    return String(value);
  } catch {
    return '[unserializable]';
  }
}

/**
 * Serializes a value with `JSON.stringify`, falling back to `safeToString` when
 * serialization throws or returns `undefined`.
 */
function safeStringify(value: unknown): string {
  try {
    return JSON.stringify(value) ?? safeToString(value);
  } catch {
    return safeToString(value);
  }
}

/**
 * Options for configuring {@link LoggingPlugin}.
 */
export interface LoggingPluginOptions {
  /**
   * The name of the plugin instance.
   * @defaultValue 'logging_plugin'
   */
  readonly name?: string;

  /**
   * Classifies the results of the application's own tools as a tool error or a
   * completed call; see {@link ToolResultClassifier}. One that throws or
   * returns an unusable verdict at runtime is skipped with a warning that
   * names only the tool, and the built-in rule applies.
   */
  readonly toolResultClassifier?: ToolResultClassifier | null;
}

/**
 * A plugin that logs important information at each callback point.
 *
 * This plugin helps printing all critical events in the console. It is not a
 * replacement of existing logging in ADK. It rather helps terminal based
 * debugging by showing all logs in the console, and serves as a simple demo for
 * everyone to leverage when developing new plugins.
 *
 * This plugin helps users track the invocation status by logging:
 * - User messages and invocation context
 * - Agent execution flow
 * - LLM requests and responses, with the finish reason of a final response
 * - Tool calls with arguments and results
 * - Events and final responses, with the path, output and failure of the
 *   workflow node that emitted them
 * - Errors during invocations, agent execution, model requests and tool calls
 *
 * A tool call is logged as a `TOOL ERROR` when the tool throws, and also when
 * its result reports a failure without throwing: a
 * {@link ReflectAndRetryToolPlugin} answer, an MCP result with `isError` set,
 * or a result that `toolResultClassifier` classifies as an error. A thrown
 * tool error produces one `TOOL ERROR` entry, even when a later plugin's
 * answer reaches `afterToolCallback` as the call's result.
 *
 * Example:
 * ```typescript
 * const loggingPlugin = new LoggingPlugin();
 * const runner = new Runner({
 *   appName: 'my_app',
 *   agent: myAgent,
 *   sessionService: new InMemorySessionService(),
 *   plugins: [loggingPlugin],
 * });
 * ```
 */
export class LoggingPlugin extends BasePlugin {
  private readonly toolResultClassifier: ToolResultClassifier | null;

  /**
   * Initialize the logging plugin.
   *
   * @param nameOrOptions The name of the plugin instance, or configuration options.
   * @param options Configuration options when a custom name is passed first.
   */
  constructor(
    nameOrOptions?: string | LoggingPluginOptions,
    options?: LoggingPluginOptions,
  ) {
    const resolvedOptions =
      typeof nameOrOptions === 'object' && nameOrOptions !== null
        ? nameOrOptions
        : options;
    const name =
      typeof nameOrOptions === 'string'
        ? nameOrOptions
        : (resolvedOptions?.name ?? 'logging_plugin');
    super(name);
    const classifier = resolvedOptions?.toolResultClassifier ?? null;
    validateToolResultClassifier(classifier);
    this.toolResultClassifier = classifier;
  }

  override async onUserMessageCallback({
    invocationContext,
    userMessage,
  }: {
    invocationContext: InvocationContext;
    userMessage: Content;
  }): Promise<Content | undefined> {
    this.log('🚀 USER MESSAGE RECEIVED');
    this.log(`   Invocation ID: ${invocationContext.invocationId}`);
    this.log(`   Session ID: ${invocationContext.session.id}`);
    this.log(`   User ID: ${invocationContext.userId}`);
    this.log(`   App Name: ${invocationContext.appName}`);
    this.log(`   Root Agent: ${invocationContext.agent?.name ?? 'Unknown'}`);
    this.log(`   User Content: ${this.formatContent(userMessage)}`);
    if (invocationContext.branch) {
      this.log(`   Branch: ${invocationContext.branch}`);
    }
    return undefined;
  }

  override async beforeRunCallback({
    invocationContext,
  }: {
    invocationContext: InvocationContext;
  }): Promise<Content | undefined> {
    this.log('🏃 INVOCATION STARTING');
    this.log(`   Invocation ID: ${invocationContext.invocationId}`);
    this.log(
      `   Starting Agent: ${invocationContext.agent?.name ?? 'Unknown'}`,
    );
    return undefined;
  }

  override async onEventCallback({
    event,
  }: {
    invocationContext: InvocationContext;
    event: Event;
  }): Promise<Event | undefined> {
    this.log('📢 EVENT YIELDED');
    this.log(`   Event ID: ${event.id}`);
    this.log(`   Author: ${event.author}`);
    this.log(`   Content: ${this.formatContent(event.content)}`);
    this.log(`   Final Response: ${isFinalResponse(event)}`);

    const functionCalls = getFunctionCalls(event);
    if (functionCalls.length > 0) {
      const funcCalls = functionCalls.map((fc) => fc.name);
      this.log(`   Function Calls: ${funcCalls}`);
    }

    const functionResponses = getFunctionResponses(event);
    if (functionResponses.length > 0) {
      const funcResponses = functionResponses.map((fr) => fr.name);
      this.log(`   Function Responses: ${funcResponses}`);
    }

    if (event.longRunningToolIds && event.longRunningToolIds.length > 0) {
      this.log(`   Long Running Tools: ${[...event.longRunningToolIds]}`);
    }

    const nodeInfo = event.nodeInfo;
    if (nodeInfo?.path) {
      this.log(`   Node Path: ${nodeInfo.path}`);
      if (event.partial !== true) {
        if (
          event.output !== undefined &&
          event.output !== null &&
          nodeInfo.messageAsOutput !== true
        ) {
          this.log(`   Node Output: ${this.formatValue(event.output)}`);
        }
        if (isDurableNodeError(event)) {
          this.log(
            `   Node Error: [${event.errorCode}] ${event.errorMessage ?? ''}`.trimEnd(),
          );
        }
      }
    }

    return undefined;
  }

  override async afterRunCallback({
    invocationContext,
  }: {
    invocationContext: InvocationContext;
  }): Promise<void> {
    this.log('✅ INVOCATION COMPLETED');
    this.log(`   Invocation ID: ${invocationContext.invocationId}`);
    this.log(`   Final Agent: ${invocationContext.agent?.name ?? 'Unknown'}`);
    return undefined;
  }

  override async onRunErrorCallback({
    invocationContext,
    error,
  }: {
    invocationContext: InvocationContext;
    error: Error;
  }): Promise<void> {
    this.log('❌ INVOCATION ERROR');
    this.log(`   Invocation ID: ${invocationContext.invocationId}`);
    this.log(`   Agent: ${invocationContext.agent?.name ?? 'Unknown'}`);
    this.log(`   ${safeToString(error)}`);
  }

  override async beforeAgentCallback({
    callbackContext,
  }: {
    agent: BaseAgent;
    callbackContext: Context;
  }): Promise<Content | undefined> {
    this.log('🤖 AGENT STARTING');
    this.log(`   Agent Name: ${callbackContext.agentName}`);
    this.log(`   Invocation ID: ${callbackContext.invocationId}`);
    if (callbackContext.invocationContext.branch) {
      this.log(`   Branch: ${callbackContext.invocationContext.branch}`);
    }
    return undefined;
  }

  override async afterAgentCallback({
    callbackContext,
  }: {
    agent: BaseAgent;
    callbackContext: Context;
  }): Promise<Content | undefined> {
    this.log('🤖 AGENT COMPLETED');
    this.log(`   Agent Name: ${callbackContext.agentName}`);
    this.log(`   Invocation ID: ${callbackContext.invocationId}`);
    return undefined;
  }

  override async onAgentErrorCallback({
    agent,
    callbackContext,
    error,
  }: {
    agent: BaseAgent;
    callbackContext: Context;
    error: Error;
  }): Promise<void> {
    this.log('❌ AGENT ERROR');
    this.log(`   Agent Name: ${agent.name}`);
    this.log(`   Invocation ID: ${callbackContext.invocationId}`);
    this.log(`   ${safeToString(error)}`);
  }

  override async beforeModelCallback({
    callbackContext,
    llmRequest,
  }: {
    callbackContext: Context;
    llmRequest: LlmRequest;
  }): Promise<LlmResponse | undefined> {
    this.log('🧠 LLM REQUEST');
    this.log(`   Model: ${llmRequest.model ?? 'default'}`);
    this.log(`   Agent: ${callbackContext.agentName}`);

    const systemInstruction = llmRequest.config?.systemInstruction;
    if (systemInstruction) {
      const renderedInstruction =
        this.renderSystemInstruction(systemInstruction);
      let sysInstruction = renderedInstruction.slice(0, 200);
      if (renderedInstruction.length > 200) {
        sysInstruction += '...';
      }
      this.log(`   System Instruction: '${sysInstruction}'`);
    }

    if (llmRequest.toolsDict) {
      const toolNames = Object.keys(llmRequest.toolsDict);
      this.log(`   Available Tools: ${toolNames}`);
    }

    return undefined;
  }

  override async afterModelCallback({
    callbackContext,
    llmResponse,
  }: {
    callbackContext: Context;
    llmResponse: LlmResponse;
  }): Promise<LlmResponse | undefined> {
    this.log('🧠 LLM RESPONSE');
    this.log(`   Agent: ${callbackContext.agentName}`);
    const isFinal = llmResponse.partial !== true;

    if (isFinal && llmResponse.errorCode) {
      this.log(`   ❌ ERROR - Code: ${llmResponse.errorCode}`);
      this.log(`   Error Message: ${llmResponse.errorMessage}`);
    } else {
      this.log(`   Content: ${this.formatContent(llmResponse.content)}`);
      if (llmResponse.partial) {
        this.log(`   Partial: ${llmResponse.partial}`);
      }
      if (llmResponse.turnComplete !== undefined) {
        this.log(`   Turn Complete: ${llmResponse.turnComplete}`);
      }
    }

    if (isFinal && llmResponse.finishReason) {
      this.log(`   Finish Reason: ${llmResponse.finishReason}`);
    }

    if (llmResponse.usageMetadata) {
      this.log(
        `   Token Usage - Input: ${llmResponse.usageMetadata.promptTokenCount}, Output: ${llmResponse.usageMetadata.candidatesTokenCount}`,
      );
    }

    return undefined;
  }

  override async beforeToolCallback({
    tool,
    toolArgs,
    toolContext,
  }: {
    tool: BaseTool;
    toolArgs: Record<string, unknown>;
    toolContext: Context;
  }): Promise<Record<string, unknown> | undefined> {
    this.log('🔧 TOOL STARTING');
    this.log(`   Tool Name: ${tool.name}`);
    this.log(`   Agent: ${toolContext.agentName}`);
    this.log(`   Function Call ID: ${toolContext.functionCallId}`);
    this.log(`   Arguments: ${this.formatArgs(toolArgs)}`);
    return undefined;
  }

  override async afterToolCallback({
    tool,
    toolArgs,
    toolContext,
    result,
  }: {
    tool: BaseTool;
    toolArgs: Record<string, unknown>;
    toolContext: Context;
    result: Record<string, unknown>;
  }): Promise<Record<string, unknown> | undefined> {
    if (popToolErrorRecorded(this, toolContext)) {
      return undefined;
    }
    const errorMessage = classifyToolResultError({
      tool,
      toolArgs,
      toolContext,
      result,
      toolResultClassifier: this.toolResultClassifier,
    });
    if (errorMessage !== null) {
      this.log('🔧 TOOL ERROR');
      this.log(`   Tool Name: ${tool.name}`);
      this.log(`   Agent: ${toolContext.agentName}`);
      this.log(`   Function Call ID: ${toolContext.functionCallId}`);
      this.log(`   Arguments: ${this.formatArgs(toolArgs)}`);
      this.log(`   Result: ${this.formatArgs(result)}`);
      this.log(`   Error: ${errorMessage}`);
      return undefined;
    }
    this.log('🔧 TOOL COMPLETED');
    this.log(`   Tool Name: ${tool.name}`);
    this.log(`   Agent: ${toolContext.agentName}`);
    this.log(`   Function Call ID: ${toolContext.functionCallId}`);
    this.log(`   Result: ${this.formatArgs(result)}`);
    return undefined;
  }

  override async onModelErrorCallback({
    callbackContext,
    error,
  }: {
    callbackContext: Context;
    llmRequest: LlmRequest;
    error: Error;
  }): Promise<LlmResponse | undefined> {
    this.log('🧠 LLM ERROR');
    this.log(`   Agent: ${callbackContext.agentName}`);
    this.log(`   Error: ${error}`);

    return undefined;
  }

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
    const lines = [
      '🔧 TOOL ERROR',
      `   Tool Name: ${tool.name}`,
      `   Agent: ${toolContext.agentName}`,
      `   Function Call ID: ${toolContext.functionCallId}`,
      `   Arguments: ${this.formatArgs(toolArgs)}`,
      `   Error: ${error}`,
    ];
    markToolErrorRecorded(this, toolContext);
    for (const line of lines) {
      this.log(line);
    }
    return undefined;
  }

  private log(message: string): void {
    const formattedMessage = `\u001b[90m[${this.name}] ${message}\u001b[0m`;
    logger.info(formattedMessage);
  }

  private renderSystemInstruction(systemInstruction: unknown): string {
    if (typeof systemInstruction === 'string') {
      return systemInstruction;
    }
    if (Array.isArray(systemInstruction)) {
      return systemInstruction
        .map((entry) => this.renderSystemInstruction(entry))
        .join(' | ');
    }
    if (typeof systemInstruction === 'object' && systemInstruction !== null) {
      if ('parts' in systemInstruction) {
        return this.formatContent(systemInstruction as Content);
      }
      return this.formatContent({parts: [systemInstruction as Part]});
    }
    return String(systemInstruction);
  }

  private formatContent(content?: Content, maxLength = 200): string {
    if (!content || !content.parts) {
      return 'None';
    }

    const parts: string[] = [];
    for (const part of content.parts) {
      if (part.text) {
        let text = part.text.trim();
        if (text.length > maxLength) {
          text = text.substring(0, maxLength) + '...';
        }
        parts.push(`text: '${text}'`);
      } else if (part.functionCall) {
        parts.push(`function_call: ${part.functionCall.name}`);
      } else if (part.functionResponse) {
        parts.push(`function_response: ${part.functionResponse.name}`);
      } else if (part.codeExecutionResult) {
        parts.push('code_execution_result');
      } else {
        parts.push('other_part');
      }
    }

    return parts.join(' | ');
  }

  private formatArgs(args: unknown, maxLength = 300): string {
    if (args === null || args === undefined) {
      return '{}';
    }

    let formatted = safeStringify(args);
    if (formatted.length > maxLength) {
      formatted = formatted.substring(0, maxLength) + '...}';
    }
    return formatted;
  }

  private formatValue(value: unknown, maxLength = 300): string {
    let formatted =
      typeof value === 'string' ? `'${value}'` : safeStringify(value);
    if (formatted.length > maxLength) {
      formatted = formatted.slice(0, maxLength) + '...';
    }
    return formatted;
  }
}
