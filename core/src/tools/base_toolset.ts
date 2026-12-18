/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {ReadonlyContext} from '../agents/readonly_context.js';
import {LlmRequest} from '../models/llm_request.js';

import {Context} from '../agents/context.js';
import {BaseTool} from './base_tool.js';

/**
 * Decides whether a tool should be exposed to the LLM based on the tool and
 * optional context.
 */
export type ToolPredicate = {
  bivariance(tool: BaseTool, readonlyContext?: ReadonlyContext): boolean;
}['bivariance'];

/**
 * A unique symbol to identify ADK agent classes.
 * Defined once and shared by all BaseTool instances.
 */
const BASE_TOOLSET_SIGNATURE_SYMBOL = Symbol.for('google.adk.baseToolset');

export function isBaseToolset(obj: unknown): obj is BaseToolset {
  return (
    typeof obj === 'object' &&
    obj !== null &&
    BASE_TOOLSET_SIGNATURE_SYMBOL in obj &&
    obj[BASE_TOOLSET_SIGNATURE_SYMBOL] === true
  );
}

/**
 * Options for configuring a {@link BaseToolset}.
 */
export interface BaseToolsetOptions {
  readonly toolFilter?: ToolPredicate | string[];
  readonly prefix?: string;
  readonly toolNamePrefix?: string;
}

function isBaseToolsetOptions(value: unknown): value is BaseToolsetOptions {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function createPrefixedTool(tool: BaseTool, prefix: string): BaseTool {
  const prefixedName = `${prefix}_${tool.name}`;
  const boundMethods = new Map<PropertyKey, (...args: unknown[]) => unknown>();

  return new Proxy(tool, {
    get(target, prop, receiver) {
      if (prop === 'name') {
        return prefixedName;
      }

      if (prop === '_getDeclaration') {
        let wrappedGetDeclaration = boundMethods.get(prop);
        if (!wrappedGetDeclaration) {
          wrappedGetDeclaration = (...args: unknown[]) => {
            const declaration = Reflect.apply(
              target._getDeclaration,
              receiver,
              args,
            );
            if (!declaration) {
              return declaration;
            }
            return {
              ...declaration,
              name: prefixedName,
            };
          };
          boundMethods.set(prop, wrappedGetDeclaration);
        }
        return wrappedGetDeclaration;
      }

      const value = Reflect.get(target, prop, receiver);
      if (
        !Object.hasOwn(target, prop) &&
        typeof value === 'function' &&
        prop !== 'constructor'
      ) {
        let bound = boundMethods.get(prop);
        if (!bound) {
          bound =
            Object.prototype.toString.call(value) ===
            '[object AsyncGeneratorFunction]'
              ? async function* (...args: unknown[]) {
                  return yield* Reflect.apply(
                    value,
                    receiver,
                    args,
                  ) as AsyncGenerator<unknown, unknown, unknown>;
                }
              : (...args: unknown[]) => Reflect.apply(value, receiver, args);
          boundMethods.set(prop, bound);
        }
        return bound;
      }

      return value;
    },
    getOwnPropertyDescriptor(target, prop) {
      const descriptor = Reflect.getOwnPropertyDescriptor(target, prop);
      if (
        descriptor &&
        prop === 'name' &&
        (descriptor.configurable || descriptor.writable)
      ) {
        return {
          ...descriptor,
          value: prefixedName,
        };
      }
      return descriptor;
    },
  });
}

/**
 * Base class for toolset.
 *
 * A toolset is a collection of tools that can be used by an agent.
 */
export abstract class BaseToolset {
  readonly [BASE_TOOLSET_SIGNATURE_SYMBOL] = true;
  readonly toolFilter: ToolPredicate | string[];
  readonly prefix?: string;
  readonly toolNamePrefix?: string;

  constructor(options?: BaseToolsetOptions);
  constructor(
    toolFilter?: ToolPredicate | string[],
    prefix?: string,
    toolNamePrefix?: string,
  );
  constructor(
    toolFilterOrOptions?: ToolPredicate | string[] | BaseToolsetOptions,
    prefix?: string,
    toolNamePrefix?: string,
  );
  constructor(
    toolFilterOrOptions: ToolPredicate | string[] | BaseToolsetOptions = [],
    prefix?: string,
    toolNamePrefix?: string,
  ) {
    if (isBaseToolsetOptions(toolFilterOrOptions)) {
      const filter = toolFilterOrOptions.toolFilter ?? [];
      this.toolFilter = Array.isArray(filter) ? [...filter] : filter;
      this.prefix = toolFilterOrOptions.prefix ?? prefix;
      this.toolNamePrefix =
        toolFilterOrOptions.toolNamePrefix ?? toolNamePrefix;
    } else {
      this.toolFilter = Array.isArray(toolFilterOrOptions)
        ? [...toolFilterOrOptions]
        : toolFilterOrOptions;
      this.prefix = prefix;
      this.toolNamePrefix = toolNamePrefix;
    }
  }

  /**
   * Returns the tools that should be exposed to LLM.
   *
   * @param context Context used to filter tools available to the agent. If
   *     not defined, all tools in the toolset are returned.
   * @return A Promise that resolves to the list of tools.
   */
  abstract getTools(context?: ReadonlyContext): Promise<BaseTool[]>;

  /**
   * Returns all tools with optional {@link toolNamePrefix} applied to tool
   * names.
   *
   * @param context Context used to filter tools available to the agent. If
   *     not defined, all tools in the toolset are returned.
   * @return A Promise that resolves to the list of tools with prefixed names
   *     when {@link toolNamePrefix} is configured.
   */
  async getToolsWithPrefix(context?: ReadonlyContext): Promise<BaseTool[]> {
    const tools = await this.getTools(context);
    if (!this.toolNamePrefix) {
      return tools;
    }

    const prefix = this.toolNamePrefix;
    return tools.map((tool) => createPrefixedTool(tool, prefix));
  }

  /**
   * Closes the toolset.
   *
   * NOTE: This method is invoked, for example, at the end of an agent server's
   * lifecycle or when the toolset is no longer needed. Implementations
   * should ensure that any open connections, files, or other managed
   * resources are properly released to prevent leaks.
   *
   * @return A Promise that resolves when the toolset is closed.
   */
  async close(): Promise<void> {}

  /**
   * Returns whether the tool should be exposed to LLM.
   *
   * @param tool The tool to check.
   * @param context Context used to filter tools available to the agent.
   * @return Whether the tool should be exposed to LLM.
   */
  protected isToolSelected(tool: BaseTool, context?: ReadonlyContext): boolean {
    // An empty tool filter means no filtering: all tools are selected.
    if (
      !this.toolFilter ||
      (Array.isArray(this.toolFilter) && this.toolFilter.length === 0)
    ) {
      return true;
    }

    if (typeof this.toolFilter === 'function') {
      return this.toolFilter(tool, context);
    }

    if (Array.isArray(this.toolFilter)) {
      return (this.toolFilter as string[]).includes(tool.name);
    }

    return false;
  }

  /**
   * Processes the outgoing LLM request for this toolset. This method will be
   * called before each tool processes the llm request.
   *
   * Use cases:
   * - Instead of let each tool process the llm request, we can let the toolset
   *   process the llm request. e.g. ComputerUseToolset can add computer use
   *   tool to the llm request.
   *
   * @param _toolContext The context of the tool.
   * @param _llmRequest The outgoing LLM request, mutable this method.
   */
  async processLlmRequest(
    _toolContext: Context,
    _llmRequest: LlmRequest,
  ): Promise<void> {}
}
