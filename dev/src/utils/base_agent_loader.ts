/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  type App,
  isApp,
  isComputerUseToolset,
  isLlmAgent,
  logger,
  type RunnableRoot,
} from '@google/adk';
import {getErrorMessage} from './error_utils.js';

const BASE_AGENT_LOADER_SIGNATURE_SYMBOL = Symbol.for(
  'google.adk.baseAgentLoader',
);

/** Source language reported for an agent entry in detailed app listings. */
export type AppLanguage = 'typescript' | 'javascript';

/** Detailed metadata describing a discoverable ADK application. */
export interface AppInfo {
  /** Logical application name served by the loader. */
  name: string;
  /** Name of the root agent or workflow node. */
  rootAgentName: string;
  /** Human-readable description of the root agent or workflow node. */
  description: string;
  /** Source language inferred from the agent entry file. */
  language: AppLanguage;
  /** Whether the root `LlmAgent` configures a `ComputerUseToolset`. */
  isComputerUse: boolean;
}

/**
 * Handle to a loadable agent, workflow, or {@link App} managed by a
 * {@link BaseAgentLoader}.
 */
export interface AgentFileHandle extends AsyncDisposable {
  /** Loads and returns the root agent, workflow, or {@link App}. */
  load(): Promise<RunnableRoot | App>;
  /**
   * Acquires a lease keeping any underlying bundle or resource alive until the
   * returned disposable is released.
   */
  retain(): AsyncDisposable;
  /**
   * Reads optional README documentation associated with the agent, or returns
   * `undefined` when none is available.
   */
  readReadme?(): Promise<string | undefined>;
  /**
   * Returns the optional reset hook exported by the loaded agent module, or
   * `undefined` when none was exported.
   */
  getResetFunc?(): (() => void | Promise<void>) | undefined;
  /**
   * Returns the source language of the loaded agent entry file. When omitted,
   * {@link BaseAgentLoader.listAgentsDetailed} defaults to `'typescript'`.
   */
  getLanguage?(): AppLanguage;
}

/**
 * Type guard that checks whether `value` is a {@link BaseAgentLoader}.
 */
export function isBaseAgentLoader(value: unknown): value is BaseAgentLoader {
  return (
    typeof value === 'object' &&
    value !== null &&
    BASE_AGENT_LOADER_SIGNATURE_SYMBOL in value &&
    value[BASE_AGENT_LOADER_SIGNATURE_SYMBOL] === true
  );
}

/**
 * Abstract base class for agent loaders consumed by `AdkApiServer`.
 */
export abstract class BaseAgentLoader {
  readonly [BASE_AGENT_LOADER_SIGNATURE_SYMBOL] = true;

  /**
   * Resolves the {@link AgentFileHandle} for `agentName`.
   */
  abstract getAgentFile(agentName: string): Promise<AgentFileHandle>;

  /**
   * Lists available agent names in alphabetical order.
   */
  abstract listAgents(): Promise<string[]>;

  /** Lists available agents with detailed metadata, skipping entries that fail to load. */
  async listAgentsDetailed(): Promise<AppInfo[]> {
    const apps: AppInfo[] = [];
    for (const agentName of await this.listAgents()) {
      try {
        const handle = await this.getAgentFile(agentName);
        await using _lease = handle.retain();
        const loaded = await handle.load();
        const root = isApp(loaded) ? loaded.rootAgent : loaded;
        apps.push({
          name: agentName,
          rootAgentName: root.name,
          description: root.description ?? '',
          language: handle.getLanguage?.() ?? 'typescript',
          isComputerUse:
            isLlmAgent(root) && root.tools.some((t) => isComputerUseToolset(t)),
        });
      } catch (e: unknown) {
        logger.error(
          `Failed to load agent '${agentName}': ${getErrorMessage(e)}`,
        );
      }
    }
    return apps;
  }

  /**
   * Releases any resources held by the loader. Defaults to a no-op for
   * in-memory loaders.
   */
  async disposeAll(): Promise<void> {}
}
