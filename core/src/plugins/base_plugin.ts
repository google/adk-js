/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {Content} from '@google/genai';

import {BaseAgent} from '../agents/base_agent.js';
import {Context} from '../agents/context.js';
import {InvocationContext} from '../agents/invocation_context.js';
import type {LlmAgent} from '../agents/llm_agent.js';
import {Event} from '../events/event.js';
import type {BaseLlm} from '../models/base_llm.js';
import {LlmRequest} from '../models/llm_request.js';
import {LlmResponse} from '../models/llm_response.js';
import {BaseTool} from '../tools/base_tool.js';
import {experimental} from '../utils/experimental.js';
import type {BaseNode} from '../workflow/base_node.js';
import type {NodeContext} from '../workflow/node_context.js';

/**
 * Trigger for context compaction.
 */
export enum ContextCompactionTrigger {
  Manual = 'Manual',
  Auto = 'Auto',
  AgentControlled = 'AgentControlled',
}

/**
 * A unique symbol to identify ADK plugin classes across bundle copies.
 */
const BASE_PLUGIN_SIGNATURE_SYMBOL = Symbol.for('google.adk.basePlugin');

/**
 * Type guard to check if an object is a {@link BasePlugin} instance (or a
 * `BasePlugin` subclass prototype).
 *
 * @param obj The object to check.
 * @returns True if the object carries the `BasePlugin` signature symbol.
 */
export function isBasePlugin(obj: unknown): obj is BasePlugin {
  return (
    typeof obj === 'object' &&
    obj !== null &&
    BASE_PLUGIN_SIGNATURE_SYMBOL in obj &&
    obj[BASE_PLUGIN_SIGNATURE_SYMBOL] === true
  );
}

/**
 * Base class for creating plugins.
 *
 * Plugins provide a structured way to intercept and modify agent, tool, and
 * LLM behaviors at critical execution points in a callback manner. While agent
 * callbacks apply to a particular agent, plugins applies globally to all
 * agents added in the runner. Plugins are best used for adding custom behaviors
 * like logging, monitoring, caching, or modifying requests and responses at key
 * stages.
 *
 * A plugin can implement one or more methods of callbacks, but should not
 * implement the same method of callback for multiple times.
 *
 * Relation with [Agent
 * callbacks](https://google.github.io/adk-docs/callbacks/):
 *
 * **Execution Order**
 * Similar to Agent callbacks, Plugins are executed in the order they are
 * registered. However, Plugin and Agent Callbacks are executed sequentially,
 * with Plugins takes precedence over agent callbacks. When the callback in a
 * plugin returns a value, it will short circuit all remaining plugins and
 * agent callbacks, causing all remaining plugins and agent callbacks
 * to be skipped.
 *
 * **Change Propagation**
 * Plugins and agent callbacks can both modify the value of the input
 * parameters, including agent input, tool input, and LLM request/response, etc.
 * They work in the exactly same way. The modifications will be visible and
 * passed to the next callback in the chain. For example, if a plugin modifies
 * the tool input with before_tool_callback, the modified tool input will be
 * passed to the before_tool_callback of the next plugin, and further passed to
 * the agent callbacks if not short circuited.
 *
 * To use a plugin, implement the desired callback methods and pass an instance
 * of your custom plugin class to the ADK Runner.
 *
 * Example:
 * A simple plugin that logs every tool call.
 * ```typescript
 * import {BasePlugin, BaseTool, Context, getLogger} from '@google/adk';
 *
 * const logger = getLogger();
 *
 * class ToolLoggerPlugin extends BasePlugin {
 *   constructor() {
 *     super('tool_logger');
 *   }
 *
 *   override async beforeToolCallback(
 *     {tool, toolArgs}: {
 *       tool: BaseTool,
 *       toolArgs: Record<string, unknown>,
 *       toolContext: Context,
 *     },
 *   ): Promise<Record<string, unknown> | undefined> {
 *     logger.info(
 *       `[${this.name}] calling tool '${tool.name}' with args: ` +
 *         JSON.stringify(toolArgs),
 *     );
 *     return;
 *   }
 *
 *   override async afterToolCallback(
 *     {tool, result}: {
 *       tool: BaseTool,
 *       toolArgs: Record<string, unknown>,
 *       toolContext: Context,
 *       result: Record<string, unknown>,
 *     },
 *   ): Promise<Record<string, unknown> | undefined> {
 *     logger.info(
 *       `[${this.name}] tool '${tool.name}' finished with result: ` +
 *         JSON.stringify(result),
 *     );
 *     return;
 *   }
 * }
 *
 * // Add the plugin to ADK Runner
 * // runner = new Runner({
 * //   ...
 * //   plugins: [new ToolLoggerPlugin(), new AgentPolicyPlugin()],
 * // });
 * ```
 */
export abstract class BasePlugin {
  readonly name: string;

  /**
   * Initializes the plugin.
   *
   * @param name A unique identifier for this plugin instance.
   */
  constructor(name: string) {
    this.name = name;
  }

  /**
   * Callback executed when a user message is received before an invocation
   * starts.
   *
   * This callback helps logging and modifying the user message before the
   * runner starts the invocation.
   *
   * @param _params.invocationContext The context for the entire invocation.
   * @param _params.userMessage The message content input by user.
   * @returns An optional `Content` to be returned to the ADK. Returning a
   *     value to replace the user message. Returning `undefined` to proceed
   *     normally.
   */
  async onUserMessageCallback(_params: {
    invocationContext: InvocationContext;
    userMessage: Content;
  }): Promise<Content | undefined> {
    return;
  }

  /**
   * Callback executed before the ADK runner runs.
   *
   * This is the first callback to be called in the lifecycle, ideal for global
   * setup or initialization tasks.
   *
   * @param _params.invocationContext The context for the entire invocation, containing
   *     session information, the root agent, etc.
   * @returns An optional `Content` to be returned to the ADK. Returning a value
   *     halts execution of the runner and ends the run with an event containing
   *     that content. Return `undefined` to proceed normally.
   */
  async beforeRunCallback(_params: {
    invocationContext: InvocationContext;
  }): Promise<Content | undefined> {
    return;
  }

  /**
   * Callback executed after an event is yielded from runner.
   *
   * This is the ideal place to make modification to the event before the event
   * is handled by the underlying agent app.
   *
   * @param _params.invocationContext The context for the entire invocation.
   * @param _params.event The event raised by the runner.
   * @returns An optional value. A non-`undefined` return may be used by the
   *     framework to modify or replace the response. Copy the incoming
   *     `event` when constructing a replacement to preserve fields that are not
   *     being modified, such as event actions. Returning `undefined` allows the
   *     original response to be used.
   */
  async onEventCallback(_params: {
    invocationContext: InvocationContext;
    event: Event;
  }): Promise<Event | undefined> {
    return;
  }

  /**
   * Callback executed after successful completion, abort, or early iterator close.
   *
   * This is the final callback in the ADK lifecycle, suitable for cleanup,
   * final logging, or reporting tasks. It is skipped when execution fails;
   * {@link onRunErrorCallback} is called instead. Receiving this callback does
   * not imply success: recognized cancellation still propagates to the caller.
   *
   * @param _params.invocationContext The context for the entire invocation.
   * @returns undefined
   */
  async afterRunCallback(_params: {
    invocationContext: InvocationContext;
  }): Promise<void> {
    return;
  }

  /**
   * Closes the plugin and releases any resources it holds.
   *
   * Override this method when the plugin owns network connections, timers, or
   * other resources that must be cleaned up on shutdown.
   */
  async close(): Promise<void> {}

  /**
   * Observes an error escaping an agent's execution or lifecycle callbacks.
   *
   * Notification-only: return values are ignored and callback failures are
   * logged. The original execution error always propagates.
   */
  async onAgentErrorCallback(_params: {
    agent: BaseAgent;
    callbackContext: Context;
    error: Error;
  }): Promise<void> {}

  /**
   * Observes an error in the run lifecycle, including before/after-run callbacks.
   *
   * Notification-only: return values are ignored and callback failures are
   * logged. The original execution error always propagates. A completion-hook
   * failure during early iterator close is reported but does not prevent closing.
   */
  async onRunErrorCallback(_params: {
    invocationContext: InvocationContext;
    error: Error;
  }): Promise<void> {}

  /**
   * Callback executed before an agent's primary logic is invoked.
   *
   * This callback can be used for logging, setup, or to short-circuit the
   * agent's execution by returning a value.
   *
   * @param _params.agent The agent that is about to run.
   * @param _params.callbackContext The context for the agent invocation.
   * @returns An optional `Content` object. If a value is returned, it will
   *     bypass the agent's callbacks and its execution, and return this value
   *     directly. Returning `undefined` allows the agent to proceed normally.
   */
  async beforeAgentCallback(_params: {
    agent: BaseAgent;
    callbackContext: Context;
  }): Promise<Content | undefined> {
    return;
  }

  /**
   * Callback executed after an agent's primary logic has completed.
   *
   * This callback can be used to inspect, log, or append an additional event
   * after the agent's execution completes.
   *
   * @param _params.agent The agent that has just run.
   * @param _params.callbackContext The context for the agent invocation.
   * @returns An optional `Content` object. If a value is returned, it will be
   *     emitted as an additional event appended after the agent's execution.
   *     Returning `undefined` emits no additional content event.
   */
  async afterAgentCallback(_params: {
    agent: BaseAgent;
    callbackContext: Context;
  }): Promise<Content | undefined> {
    return;
  }

  /**
   * Callback executed before a workflow node runs.
   *
   * @param params.node The node that is about to run.
   * @param params.nodeContext The node's execution context.
   * @param params.input The input the node is about to receive.
   * @returns An optional value. If anything other than `undefined` is returned,
   *     the node's body is skipped and the returned value becomes its output,
   *     which is how a plugin implements a node-level cache or a stub.
   *     Returning `undefined` lets the node run normally.
   */
  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  async beforeNodeCallback(params: {
    node: BaseNode;
    nodeContext: NodeContext;
    input: unknown;
  }): Promise<unknown> {
    return;
  }

  /**
   * Callback executed after a workflow node has run.
   *
   * Not called for a node whose body was skipped by `beforeNodeCallback`, and
   * not called when the node throws.
   *
   * @param params.node The node that has just run.
   * @param params.nodeContext The node's execution context.
   * @param params.output The output the node produced.
   * @returns An optional value replacing the node's output. Returning
   *     `undefined` keeps the original.
   */
  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  async afterNodeCallback(params: {
    node: BaseNode;
    nodeContext: NodeContext;
    output: unknown;
  }): Promise<unknown> {
    return;
  }

  /**
   * Callback executed before a request is sent to the model.
   *
   * This provides an opportunity to inspect, log, or modify the `LlmRequest`
   * object. It can also be used to implement caching by returning a cached
   * `LlmResponse`, which would skip the actual model call.
   *
   * @param _params.callbackContext The context for the current agent call.
   * @param _params.llmRequest The prepared request object to be sent to the model.
   * @returns An optional `LlmResponse`. Returning a non-`undefined` value
   *     triggers an early exit and returns that response immediately. Returning
   *     `undefined` allows the LLM request to proceed normally.
   */
  async beforeModelCallback(_params: {
    callbackContext: Context;
    llmRequest: LlmRequest;
  }): Promise<LlmResponse | undefined> {
    return;
  }

  /**
   * Resolves a replacement {@link BaseLlm} instance for an LLM invocation
   * before `LLMRegistry.newLlm` constructs a live model.
   *
   * Must be idempotent: callers invoke this during request preprocessing as
   * well as model execution, so implementations must not advance per-call
   * state on resolution. When `agent.model` is already a concrete `BaseLlm`
   * instance, request processors still inspect that configured instance for
   * model capabilities (such as `useInteractionsApi` and Vertex output-schema
   * support) while using the override's `model` name and `generateContentAsync`.
   *
   * @internal
   */
  resolveModelOverride?(_params: {
    invocationContext: InvocationContext;
    agent: LlmAgent;
  }): BaseLlm | undefined | Promise<BaseLlm | undefined>;

  /**
   * Notifies plugins immediately before `BaseLlm.generateContentAsync` is
   * called, after all plugin and agent `beforeModelCallback` handlers complete
   * without short-circuiting.
   *
   * @internal
   */
  beforeModelCall?(_params: {
    invocationContext: InvocationContext;
    agent: LlmAgent;
    llmRequest: LlmRequest;
  }): void | Promise<void>;

  /**
   * Callback executed after a response is received from the model.
   *
   * This is the ideal place to log model responses, collect metrics on token
   * usage, or perform post-processing on the raw `LlmResponse`.
   *
   * @param _params.callbackContext The context for the current agent call.
   * @param _params.llmResponse The response object received from the model.
   * @returns An optional value. A non-`undefined` return may be used by the
   *     framework to modify or replace the response. Returning `undefined`
   *     allows the original response to be used.
   */
  async afterModelCallback(_params: {
    callbackContext: Context;
    llmResponse: LlmResponse;
  }): Promise<LlmResponse | undefined> {
    return;
  }

  /**
   * Callback executed when a model call encounters an `Error`.
   *
   * This callback provides an opportunity to handle model errors gracefully,
   * potentially providing alternative responses or recovery mechanisms.
   *
   * @param _params.callbackContext The context for the current agent call.
   * @param _params.llmRequest The request that was sent to the model when the error
   *     occurred.
   * @param _params.error The `Error` instance thrown during model execution.
   * @returns An optional `LlmResponse`. If an `LlmResponse` is returned, it
   *     will be used instead of the default error response. Returning
   *     `undefined` causes an error response/event with `errorCode` and
   *     `errorMessage` derived from `error` to be yielded.
   */
  async onModelErrorCallback(_params: {
    callbackContext: Context;
    llmRequest: LlmRequest;
    error: Error;
  }): Promise<LlmResponse | undefined> {
    return;
  }

  /**
   * Callback executed before a tool is selected.
   *
   * This callback provides an opportunity to inspect, log, or modify the
   * available tools before they are selected.
   *
   * @param _params.callbackContext The context for the current agent call.
   * @param _params.tools The available tools.
   * @returns An optional value. A non-`undefined` return may be used by the
   *     framework to modify or replace the available tools. Returning
   *     `undefined` allows the original tools to be used.
   */
  @experimental
  async beforeToolSelection(_params: {
    callbackContext: Context;
    tools: Readonly<Record<string, BaseTool>>;
  }): Promise<Readonly<Record<string, BaseTool>> | undefined> {
    return;
  }

  /**
   * Callback executed before context compaction.
   *
   * This callback provides an opportunity to inspect or modify the context
   * before it is compacted.
   *
   * @param _params.invocationContext The context for the entire invocation.
   * @param _params.trigger The trigger for the context compaction.
   */
  @experimental
  async beforeContextCompaction(_params: {
    invocationContext: InvocationContext;
    trigger: ContextCompactionTrigger;
  }): Promise<void> {
    return;
  }

  /**
   * Callback executed after context compaction.
   *
   * This callback provides an opportunity to inspect the context
   * after it has been compacted.
   *
   * @param _params.invocationContext The context for the entire invocation.
   * @param _params.trigger The trigger for the context compaction.
   */
  @experimental
  async afterContextCompaction(_params: {
    invocationContext: InvocationContext;
    trigger: ContextCompactionTrigger;
  }): Promise<void> {
    return;
  }

  /**
   * Callback executed before a tool is called.
   *
   * This callback is useful for logging tool usage, input validation, or
   * modifying the arguments before they are passed to the tool.
   *
   * @param _params.tool The tool instance that is about to be executed.
   * @param _params.toolArgs The record of arguments to be used for invoking the
   *     tool.
   * @param _params.toolContext The context specific to the tool execution.
   * @returns An optional record. If a record is returned, it will stop
   *     the tool execution and return this response immediately. Returning
   *     `undefined` uses the original, unmodified arguments.
   */
  async beforeToolCallback(_params: {
    tool: BaseTool;
    toolArgs: Record<string, unknown>;
    toolContext: Context;
  }): Promise<Record<string, unknown> | undefined> {
    return;
  }

  /**
   * Callback executed after a tool has been called.
   *
   * This callback allows for inspecting, logging, or modifying the result
   * returned by a tool.
   *
   * @param _params.tool The tool instance that has just been executed.
   * @param _params.toolArgs The original arguments that were passed to the tool.
   * @param _params.toolContext The context specific to the tool execution.
   * @param _params.result The record returned by the tool invocation.
   * @returns An optional record. If a record is returned, it will
   *     **replace** the original result from the tool. This allows for
   *     post-processing or altering tool outputs. Returning `undefined` uses
   *     the original, unmodified result.
   */
  async afterToolCallback(_params: {
    tool: BaseTool;
    toolArgs: Record<string, unknown>;
    toolContext: Context;
    result: Record<string, unknown>;
  }): Promise<Record<string, unknown> | undefined> {
    return;
  }

  /**
   * Callback executed when a tool call encounters an `Error` or cannot be
   * resolved.
   *
   * This callback provides an opportunity to handle tool errors gracefully,
   * potentially providing alternative responses or recovery mechanisms.
   *
   * @param _params.tool The tool instance that encountered an error.
   * @param _params.toolArgs The arguments that were passed to the tool.
   * @param _params.toolContext The context specific to the tool execution.
   * @param _params.error The `Error` that was raised during tool resolution or
   *     execution.
   * @returns An optional dictionary. If a dictionary is returned, it will be
   *     used as the tool response instead of the default error response.
   *     Returning `undefined` causes `{error: error.message}` to be returned as
   *     the tool response (unlike adk-python, which re-raises). Non-`Error`
   *     throwables bypass this callback and become `{error: thrownValue}`.
   */
  async onToolErrorCallback(_params: {
    tool: BaseTool;
    toolArgs: Record<string, unknown>;
    toolContext: Context;
    error: Error;
  }): Promise<Record<string, unknown> | undefined> {
    return;
  }
}

// Attach the signature as a non-enumerable getter on the prototype instead of
// declaring a private or unique-symbol member on the class so structural
// `implements BasePlugin` classes and cross-copy types remain assignable.
Object.defineProperty(BasePlugin.prototype, BASE_PLUGIN_SIGNATURE_SYMBOL, {
  get(): true {
    return true;
  },
  enumerable: false,
  configurable: true,
});
