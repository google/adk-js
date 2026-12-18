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
import {type BaseLlm, isBaseLlm} from '../models/base_llm.js';
import {LlmRequest} from '../models/llm_request.js';
import {LlmResponse} from '../models/llm_response.js';
import {BaseTool} from '../tools/base_tool.js';
import {
  describeValueType,
  formatError,
  formatOperationError,
} from '../utils/error_utils.js';
import {logger} from '../utils/logger.js';
import type {BaseNode} from '../workflow/base_node.js';
import type {NodeContext} from '../workflow/node_context.js';

import {BasePlugin, ContextCompactionTrigger} from './base_plugin.js';

/**
 * The name of a {@link BasePlugin} callback method that {@link PluginManager}
 * dispatches to each registered plugin.
 */
export type PluginCallbackName =
  | 'onUserMessageCallback'
  | 'beforeRunCallback'
  | 'afterRunCallback'
  | 'onEventCallback'
  | 'beforeAgentCallback'
  | 'afterAgentCallback'
  | 'beforeToolCallback'
  | 'afterToolCallback'
  | 'beforeModelCallback'
  | 'resolveModelOverride'
  | 'beforeModelCall'
  | 'afterModelCallback'
  | 'onToolErrorCallback'
  | 'onModelErrorCallback'
  | 'onAgentErrorCallback'
  | 'onRunErrorCallback'
  | 'beforeNodeCallback'
  | 'afterNodeCallback'
  | 'beforeToolSelection'
  | 'beforeContextCompaction'
  | 'afterContextCompaction';

const DEFAULT_PLUGIN_CLOSE_TIMEOUT_MS = 5_000;

/** Configuration options for {@link PluginManager}. */
export interface PluginManagerOptions {
  /** Optional plugins to register upon initialization, in registration order. */
  plugins?: readonly BasePlugin[];
  /** Timeout in ms for {@link PluginManager.close} (up to `2147483647`). Defaults to `5000`. */
  closeTimeoutMs?: number;
}

function isReadonlyArray(value: unknown): value is readonly unknown[] {
  return Array.isArray(value);
}

async function closePluginWithTimeout(
  plugin: BasePlugin,
  closeTimeoutMs: number,
): Promise<{reason: unknown; timedOut: boolean} | undefined> {
  const closePromise = Promise.resolve().then(() => plugin.close());
  void closePromise.catch(() => {});
  let timeoutError: Error | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeoutPromise = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      timeoutError = new Error(
        `Timed out after ${closeTimeoutMs}ms while closing plugin '${plugin.name}'.`,
      );
      timeoutError.name = 'TimeoutError';
      reject(timeoutError);
    }, closeTimeoutMs);
  });
  try {
    await Promise.race([closePromise, timeoutPromise]);
    return undefined;
  } catch (reason: unknown) {
    return {
      reason,
      timedOut: timeoutError !== undefined && reason === timeoutError,
    };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Manages the registration and execution of plugins.
 *
 * The PluginManager is an internal class that orchestrates the invocation of
 * plugin callbacks at key points in the SDK's execution lifecycle. It maintains
 * a list of registered plugins and ensures they are called in the order they
 * were registered.
 *
 * The core execution logic implements an "early exit" strategy: if any plugin
 * callback returns a non-`undefined` value, the execution of subsequent plugins
 * for that specific event is halted, and the returned value is propagated up
 * the call stack. This allows plugins to short-circuit operations like agent
 * runs, tool calls, or model requests.
 */
export class PluginManager {
  private readonly plugins: Set<BasePlugin> = new Set();
  private readonly closeTimeoutMs: number;
  private skipClosingPlugins = false;

  /** Whether any plugin is registered. */
  get hasPlugins(): boolean {
    return this.plugins.size > 0;
  }

  /** Initializes the plugin manager. */
  constructor(
    plugins?: readonly BasePlugin[],
    options?: Pick<PluginManagerOptions, 'closeTimeoutMs'>,
  );
  constructor(options: PluginManagerOptions);
  constructor(
    pluginsOrOptions?: readonly BasePlugin[] | PluginManagerOptions,
    options?: Pick<PluginManagerOptions, 'closeTimeoutMs'>,
  ) {
    const [plugins, resolvedOptions] = isReadonlyArray(pluginsOrOptions)
      ? [pluginsOrOptions, options]
      : [pluginsOrOptions?.plugins, pluginsOrOptions ?? options];
    const timeout =
      resolvedOptions?.closeTimeoutMs ?? DEFAULT_PLUGIN_CLOSE_TIMEOUT_MS;
    if (!Number.isFinite(timeout) || timeout <= 0 || timeout > 2_147_483_647) {
      throw new RangeError(
        'PluginManagerOptions.closeTimeoutMs must be a positive finite number <= 2147483647.',
      );
    }
    this.closeTimeoutMs = timeout;
    plugins?.forEach((plugin) => this.registerPlugin(plugin));
  }

  /** Skips closing plugins when owned by another component (`true`), or re-enables (`false`). */
  setSkipClosingPlugins(value: boolean): void {
    this.skipClosingPlugins = value;
  }

  /**
   * Registers a new plugin.
   *
   * @param plugin The plugin instance to register.
   * @throws If the same exact plugin or a plugin with the same name is already
   *     registered.
   */
  registerPlugin(plugin: BasePlugin): void {
    // Short circuit for duplicate objects or duplicate names
    if (this.plugins.has(plugin)) {
      throw new Error(`Plugin '${plugin.name}' already registered.`);
    }
    if (Array.from(this.plugins).some((p) => p.name === plugin.name)) {
      throw new Error(`Plugin with name '${plugin.name}' already registered.`);
    }

    this.plugins.add(plugin);

    logger.info(`Plugin '${plugin.name}' registered.`);
  }

  /**
   * Retrieves a registered plugin by its name.
   *
   * @param pluginName The name of the plugin to retrieve.
   * @returns The plugin instance if found, otherwise `undefined`.
   */
  getPlugin(pluginName: string): BasePlugin | undefined {
    // Set operates on strict equality, we only want to match by name
    return Array.from(this.plugins).find((p) => p.name === pluginName);
  }

  /**
   * Returns a shallow copy of all registered plugins in registration order.
   */
  getPlugins(): readonly BasePlugin[] {
    return Array.from(this.plugins);
  }

  /**
   * Runs the same callback for all plugins. This is a utility method to reduce
   * duplication below.
   *
   * @param plugins The set of plugins to run
   * @param callback A closure containing the callback method to run on each
   *     plugin
   * @param callbackName The name of the function being called in the closure
   *     above. Used for logging purposes.
   * @returns A promise containing the plugin method result. Must be casted to
   *     the proper type for the plugin method.
   */
  private async runCallbacks(
    plugins: Set<BasePlugin>,
    callback: (plugin: BasePlugin) => Promise<unknown>,
    callbackName: PluginCallbackName,
  ): Promise<unknown> {
    for (const plugin of plugins) {
      try {
        const result = await callback(plugin);
        if (result !== undefined) {
          logger.debug(
            `Plugin '${plugin.name}' returned a value for callback '${callbackName}', exiting early.`,
          );
          return result;
        }
      } catch (e) {
        const errorMessage = `Error in plugin '${plugin.name}' during '${callbackName}' callback: ${e}`;
        logger.error(errorMessage);
        throw new Error(errorMessage, {cause: e});
      }
    }
    return undefined;
  }

  /** Notifies every plugin without allowing one failure to hide another. */
  private async runNotificationCallbacks(
    callback: (plugin: BasePlugin) => Promise<void>,
    callbackName: PluginCallbackName,
  ): Promise<void> {
    for (const plugin of this.plugins) {
      try {
        await callback(plugin);
      } catch (error) {
        logger.error(
          `Error in plugin '${plugin.name}' during '${callbackName}' callback:`,
          error,
        );
      }
    }
  }

  /** Runs the notification-only agent error callback for every plugin. */
  async runOnAgentErrorCallback(params: {
    agent: BaseAgent;
    callbackContext: Context;
    error: Error;
  }): Promise<void> {
    await this.runNotificationCallbacks(
      (plugin) => plugin.onAgentErrorCallback(params),
      'onAgentErrorCallback',
    );
  }

  /** Runs the notification-only run error callback for every plugin. */
  async runOnRunErrorCallback(params: {
    invocationContext: InvocationContext;
    error: Error;
  }): Promise<void> {
    await this.runNotificationCallbacks(
      (plugin) => plugin.onRunErrorCallback(params),
      'onRunErrorCallback',
    );
  }

  /**
   * Runs the `onUserMessageCallback` for all plugins.
   */
  async runOnUserMessageCallback({
    userMessage,
    invocationContext,
  }: {
    userMessage: Content;
    invocationContext: InvocationContext;
  }): Promise<Content | undefined> {
    return (await this.runCallbacks(
      this.plugins,
      (plugin: BasePlugin) =>
        plugin.onUserMessageCallback({userMessage, invocationContext}),
      'onUserMessageCallback',
    )) as Content | undefined;
  }

  /**
   * Runs the `beforeRunCallback` for all plugins.
   */
  async runBeforeRunCallback({
    invocationContext,
  }: {
    invocationContext: InvocationContext;
  }): Promise<Content | undefined> {
    return (await this.runCallbacks(
      this.plugins,
      (plugin: BasePlugin) => plugin.beforeRunCallback({invocationContext}),
      'beforeRunCallback',
    )) as Content | undefined;
  }

  /**
   * Runs the `afterRunCallback` for all plugins.
   */
  async runAfterRunCallback({
    invocationContext,
  }: {
    invocationContext: InvocationContext;
  }): Promise<void> {
    await this.runCallbacks(
      this.plugins,
      (plugin: BasePlugin) => plugin.afterRunCallback({invocationContext}),
      'afterRunCallback',
    );
  }

  /**
   * Runs the `onEventCallback` for all plugins.
   */
  async runOnEventCallback({
    invocationContext,
    event,
  }: {
    invocationContext: InvocationContext;
    event: Event;
  }): Promise<Event | undefined> {
    return (await this.runCallbacks(
      this.plugins,
      (plugin: BasePlugin) =>
        plugin.onEventCallback({invocationContext, event}),
      'onEventCallback',
    )) as Event | undefined;
  }

  /**
   * Runs the `beforeAgentCallback` for all plugins.
   */
  async runBeforeAgentCallback({
    agent,
    callbackContext,
  }: {
    agent: BaseAgent;
    callbackContext: Context;
  }): Promise<Content | undefined> {
    return (await this.runCallbacks(
      this.plugins,
      (plugin: BasePlugin) =>
        plugin.beforeAgentCallback({agent, callbackContext}),
      'beforeAgentCallback',
    )) as Content | undefined;
  }

  /**
   * Runs the `afterAgentCallback` for all plugins.
   */
  async runAfterAgentCallback({
    agent,
    callbackContext,
  }: {
    agent: BaseAgent;
    callbackContext: Context;
  }): Promise<Content | undefined> {
    return (await this.runCallbacks(
      this.plugins,
      (plugin: BasePlugin) =>
        plugin.afterAgentCallback({agent, callbackContext}),
      'afterAgentCallback',
    )) as Content | undefined;
  }

  /**
   * Runs the `beforeNodeCallback` for all plugins.
   */
  async runBeforeNodeCallback({
    node,
    nodeContext,
    input,
  }: {
    node: BaseNode;
    nodeContext: NodeContext;
    input: unknown;
  }): Promise<unknown> {
    return this.runCallbacks(
      this.plugins,
      (plugin: BasePlugin) =>
        plugin.beforeNodeCallback({node, nodeContext, input}),
      'beforeNodeCallback',
    );
  }

  /**
   * Runs the `afterNodeCallback` for all plugins.
   */
  async runAfterNodeCallback({
    node,
    nodeContext,
    output,
  }: {
    node: BaseNode;
    nodeContext: NodeContext;
    output: unknown;
  }): Promise<unknown> {
    return this.runCallbacks(
      this.plugins,
      (plugin: BasePlugin) =>
        plugin.afterNodeCallback({node, nodeContext, output}),
      'afterNodeCallback',
    );
  }

  /**
   * Runs the `beforeToolSelection` for all plugins.
   */
  async runBeforeToolSelection({
    callbackContext,
    tools,
  }: {
    callbackContext: Context;
    tools: Readonly<Record<string, BaseTool>>;
  }): Promise<Readonly<Record<string, BaseTool>> | undefined> {
    return (await this.runCallbacks(
      this.plugins,
      (plugin: BasePlugin) =>
        plugin.beforeToolSelection({callbackContext, tools}),
      'beforeToolSelection',
    )) as Readonly<Record<string, BaseTool>> | undefined;
  }

  /**
   * Runs the `beforeContextCompaction` for all plugins.
   */
  async runBeforeContextCompaction({
    invocationContext,
    trigger,
  }: {
    invocationContext: InvocationContext;
    trigger: ContextCompactionTrigger;
  }): Promise<void> {
    await this.runCallbacks(
      this.plugins,
      (plugin: BasePlugin) =>
        plugin.beforeContextCompaction({invocationContext, trigger}),
      'beforeContextCompaction',
    );
  }

  /**
   * Runs the `afterContextCompaction` for all plugins.
   */
  async runAfterContextCompaction({
    invocationContext,
    trigger,
  }: {
    invocationContext: InvocationContext;
    trigger: ContextCompactionTrigger;
  }): Promise<void> {
    await this.runCallbacks(
      this.plugins,
      (plugin: BasePlugin) =>
        plugin.afterContextCompaction({invocationContext, trigger}),
      'afterContextCompaction',
    );
  }

  /**
   * Runs the `beforeToolCallback` for all plugins.
   */
  async runBeforeToolCallback({
    tool,
    toolArgs,
    toolContext,
  }: {
    tool: BaseTool;
    toolArgs: Record<string, unknown>;
    toolContext: Context;
  }): Promise<Record<string, unknown> | undefined> {
    return (await this.runCallbacks(
      this.plugins,
      (plugin: BasePlugin) =>
        plugin.beforeToolCallback({tool, toolArgs, toolContext}),
      'beforeToolCallback',
    )) as Record<string, unknown> | undefined;
  }

  /**
   * Runs the `afterToolCallback` for all plugins.
   */
  async runAfterToolCallback({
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
    return (await this.runCallbacks(
      this.plugins,
      (plugin: BasePlugin) =>
        plugin.afterToolCallback({tool, toolArgs, toolContext, result}),
      'afterToolCallback',
    )) as Record<string, unknown> | undefined;
  }

  /**
   * Runs the `onModelErrorCallback` for all plugins.
   */
  async runOnModelErrorCallback({
    callbackContext,
    llmRequest,
    error,
  }: {
    callbackContext: Context;
    llmRequest: LlmRequest;
    error: Error;
  }): Promise<LlmResponse | undefined> {
    return (await this.runCallbacks(
      this.plugins,
      (plugin: BasePlugin) =>
        plugin.onModelErrorCallback({callbackContext, llmRequest, error}),
      'onModelErrorCallback',
    )) as LlmResponse | undefined;
  }

  /**
   * Runs `resolveModelOverride` across plugins in registration order and
   * returns the first non-`undefined` replacement `BaseLlm`.
   *
   * @internal
   */
  async runResolveModelOverride({
    invocationContext,
    agent,
  }: {
    invocationContext: InvocationContext;
    agent: LlmAgent;
  }): Promise<BaseLlm | undefined> {
    for (const plugin of this.plugins) {
      const hook = plugin.resolveModelOverride;
      if (!hook) {
        continue;
      }
      let result: BaseLlm | undefined;
      try {
        result = await hook.call(plugin, {invocationContext, agent});
      } catch (e: unknown) {
        const errorMessage = `Error in plugin '${plugin.name}' during 'resolveModelOverride' callback: ${formatError(e)}`;
        logger.error(errorMessage);
        throw new Error(errorMessage, {cause: e});
      }
      if (result !== undefined) {
        if (!isBaseLlm(result)) {
          throw new TypeError(
            `Plugin '${plugin.name}' returned a non-BaseLlm value from 'resolveModelOverride'.`,
          );
        }
        logger.debug(
          `Plugin '${plugin.name}' returned a value for callback 'resolveModelOverride', exiting early.`,
        );
        return result;
      }
    }
    return undefined;
  }

  /**
   * Runs `beforeModelCall` across all registered plugins immediately before
   * `BaseLlm.generateContentAsync`.
   *
   * @internal
   */
  async runBeforeModelCall({
    invocationContext,
    agent,
    llmRequest,
  }: {
    invocationContext: InvocationContext;
    agent: LlmAgent;
    llmRequest: LlmRequest;
  }): Promise<void> {
    await this.runCallbacks(
      this.plugins,
      async (plugin: BasePlugin) => {
        if (invocationContext.abortSignal?.aborted || !plugin.beforeModelCall) {
          return undefined;
        }
        await plugin.beforeModelCall({invocationContext, agent, llmRequest});
        return undefined;
      },
      'beforeModelCall',
    );
  }

  /**
   * Runs the `beforeModelCallback` for all plugins.
   */
  async runBeforeModelCallback({
    callbackContext,
    llmRequest,
  }: {
    callbackContext: Context;
    llmRequest: LlmRequest;
  }): Promise<LlmResponse | undefined> {
    return (await this.runCallbacks(
      this.plugins,
      (plugin: BasePlugin) =>
        plugin.beforeModelCallback({callbackContext, llmRequest}),
      'beforeModelCallback',
    )) as LlmResponse | undefined;
  }

  /**
   * Runs the `afterModelCallback` for all plugins.
   */
  async runAfterModelCallback({
    callbackContext,
    llmResponse,
  }: {
    callbackContext: Context;
    llmResponse: LlmResponse;
  }): Promise<LlmResponse | undefined> {
    return (await this.runCallbacks(
      this.plugins,
      (plugin: BasePlugin) =>
        plugin.afterModelCallback({callbackContext, llmResponse}),
      'afterModelCallback',
    )) as LlmResponse | undefined;
  }

  /**
   * Runs the `onToolErrorCallback` for all plugins.
   */
  async runOnToolErrorCallback({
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
    return (await this.runCallbacks(
      this.plugins,
      (plugin: BasePlugin) =>
        plugin.onToolErrorCallback({tool, toolArgs, toolContext, error}),
      'onToolErrorCallback',
    )) as Record<string, unknown> | undefined;
  }

  /** Closes all registered plugins concurrently within `closeTimeoutMs`. */
  async close(): Promise<void> {
    if (this.skipClosingPlugins) {
      logger.debug(
        'Skipping plugin close; plugins are owned by another component.',
      );
      return;
    }
    const plugins = Array.from(this.plugins);
    const outcomes = await Promise.all(
      plugins.map((p) => closePluginWithTimeout(p, this.closeTimeoutMs)),
    );
    const summaries: string[] = [];
    const reasons: unknown[] = [];
    for (const [i, outcome] of outcomes.entries()) {
      if (!outcome) continue;
      const {name} = plugins[i];
      const {reason, timedOut} = outcome;
      if (timedOut) {
        logger.warn(`Timeout while closing plugin '${name}'.`);
      } else {
        logger.error(
          `Error during close of plugin '${name}': ${formatOperationError(reason)}`,
        );
      }
      const failureLabel =
        reason instanceof Error
          ? reason.name || reason.constructor?.name || 'Error'
          : describeValueType(reason);
      summaries.push(`'${name}': ${failureLabel}`);
      reasons.push(reason);
    }
    if (reasons.length > 0) {
      const message = `Failed to close plugins: ${summaries.join(', ')}`;
      throw new Error(message, {
        cause:
          reasons.length === 1
            ? reasons[0]
            : new AggregateError(reasons, message),
      });
    }
  }
}
