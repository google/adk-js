/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  type BaseTool,
  BaseToolset,
  GoogleTool,
  type ReadonlyContext,
  type ToolPredicate,
} from '@google/adk';

import type {BigtableCredentialsConfig} from './bigtable_credentials.js';
import {
  getBigtableInstanceInfo,
  getBigtableInstanceInfoParameters,
  getBigtableTableInfo,
  getBigtableTableInfoParameters,
  listBigtableInstances,
  listBigtableInstancesParameters,
  listBigtableTables,
  listBigtableTablesParameters,
} from './metadata_tool.js';
import {
  executeBigtableSql,
  executeBigtableSqlParameters,
  getExecuteBigtableSqlDescription,
} from './query_tool.js';
import {
  BigtableToolSettings,
  type BigtableToolSettingsOptions,
  isBigtableToolSettings,
} from './settings.js';

/**
 * Default tool name prefix applied by `BaseToolset.getToolsWithPrefix()` for
 * {@link BigtableToolset}.
 */
export const DEFAULT_BIGTABLE_TOOL_NAME_PREFIX = 'bigtable';

/**
 * Configuration options for {@link BigtableToolset}.
 */
export interface BigtableToolsetOptions {
  /**
   * Optional filter selecting which Bigtable tools to expose: an array of tool
   * names or a `ToolPredicate` function. When omitted or an empty array, all
   * tools in the toolset are exposed.
   */
  toolFilter?: ToolPredicate | readonly string[];

  /**
   * Prefix prepended by `getToolsWithPrefix()`. Defaults to
   * {@link DEFAULT_BIGTABLE_TOOL_NAME_PREFIX} (`'bigtable'`).
   */
  toolNamePrefix?: string;

  /**
   * Optional Bigtable credentials configuration shared across all tools in the
   * toolset.
   */
  credentialsConfig?: BigtableCredentialsConfig;

  /**
   * Optional Bigtable tool settings controlling query row limits.
   */
  bigtableToolSettings?: BigtableToolSettings | BigtableToolSettingsOptions;
}

const BIGTABLE_TOOLSET_SIGNATURE_SYMBOL = Symbol.for(
  'google.adk.bigtableToolset',
);

/**
 * Type guard checking whether an object is an instance of
 * {@link BigtableToolset}.
 */
export function isBigtableToolset(obj: unknown): obj is BigtableToolset {
  return (
    typeof obj === 'object' &&
    obj !== null &&
    BIGTABLE_TOOLSET_SIGNATURE_SYMBOL in obj &&
    obj[BIGTABLE_TOOLSET_SIGNATURE_SYMBOL] === true
  );
}

function createBigtableTools(
  credentialsConfig: BigtableCredentialsConfig | undefined,
  toolSettings: BigtableToolSettings,
): BaseTool[] {
  return [
    new GoogleTool({
      name: 'list_instances',
      description:
        'List Bigtable instances and their metadata in a Google Cloud project. ' +
        "Returns {status: 'SUCCESS', results} with instance metadata objects, " +
        "or {status: 'ERROR', error_details} on failure.",
      parameters: listBigtableInstancesParameters,
      execute: listBigtableInstances,
      credentialsConfig,
      toolSettings,
    }),
    new GoogleTool({
      name: 'get_instance_info',
      description:
        'Get metadata information about a Bigtable instance. Returns ' +
        "{status: 'SUCCESS', results} with instance properties, or " +
        "{status: 'ERROR', error_details} on failure.",
      parameters: getBigtableInstanceInfoParameters,
      execute: getBigtableInstanceInfo,
      credentialsConfig,
      toolSettings,
    }),
    new GoogleTool({
      name: 'list_tables',
      description:
        'List tables and their metadata in a Bigtable instance. Returns ' +
        "{status: 'SUCCESS', results} with table summary objects, or " +
        "{status: 'ERROR', error_details} on failure.",
      parameters: listBigtableTablesParameters,
      execute: listBigtableTables,
      credentialsConfig,
      toolSettings,
    }),
    new GoogleTool({
      name: 'get_table_info',
      description:
        'Get metadata information about a Bigtable table, including its ' +
        "column families. Returns {status: 'SUCCESS', results} with table " +
        "properties, or {status: 'ERROR', error_details} on failure.",
      parameters: getBigtableTableInfoParameters,
      execute: getBigtableTableInfo,
      credentialsConfig,
      toolSettings,
    }),
    new GoogleTool({
      name: 'execute_sql',
      description: getExecuteBigtableSqlDescription(toolSettings),
      parameters: executeBigtableSqlParameters,
      execute: executeBigtableSql,
      credentialsConfig,
      toolSettings,
    }),
  ];
}

/**
 * Toolset providing first-party Cloud Bigtable metadata inspection and
 * GoogleSQL query tools (`list_instances`, `get_instance_info`, `list_tables`,
 * `get_table_info`, and `execute_sql`).
 */
export class BigtableToolset extends BaseToolset {
  readonly [BIGTABLE_TOOLSET_SIGNATURE_SYMBOL] = true;

  private readonly credentialsConfig?: BigtableCredentialsConfig;

  /**
   * Settings shared across tools created by this toolset.
   */
  readonly bigtableToolSettings: BigtableToolSettings;

  constructor(options: BigtableToolsetOptions = {}) {
    const toolFilter =
      typeof options.toolFilter === 'function'
        ? options.toolFilter
        : options.toolFilter
          ? [...options.toolFilter]
          : undefined;

    super({
      toolFilter,
      toolNamePrefix:
        options.toolNamePrefix ?? DEFAULT_BIGTABLE_TOOL_NAME_PREFIX,
    });

    this.credentialsConfig = options.credentialsConfig;
    this.bigtableToolSettings = options.bigtableToolSettings
      ? isBigtableToolSettings(options.bigtableToolSettings)
        ? options.bigtableToolSettings
        : new BigtableToolSettings(options.bigtableToolSettings)
      : new BigtableToolSettings();
  }

  /**
   * Returns the `GoogleTool` instances selected by `toolFilter`.
   */
  override async getTools(context?: ReadonlyContext): Promise<BaseTool[]> {
    return createBigtableTools(
      this.credentialsConfig,
      this.bigtableToolSettings,
    ).filter((tool) => this.isToolSelected(tool, context));
  }

  /**
   * Releases any resources held by the toolset.
   */
  override async close(): Promise<void> {}
}
