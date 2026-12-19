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

import {
  getTableSchema,
  getTableSchemaParameters,
  listNamedSchemas,
  listNamedSchemasParameters,
  listTableIndexColumns,
  listTableIndexColumnsParameters,
  listTableIndexes,
  listTableIndexesParameters,
  listTableNames,
  listTableNamesParameters,
} from './metadata_tool.js';
import {
  executeSpannerSql,
  executeSpannerSqlParameters,
  getExecuteSpannerSqlDescription,
} from './query_tool.js';
import {
  similaritySearch,
  similaritySearchParameters,
  vectorStoreSimilaritySearch,
  vectorStoreSimilaritySearchParameters,
} from './search_tool.js';
import {
  SpannerCapabilities,
  SpannerToolSettings,
  type SpannerToolSettingsOptions,
  isSpannerToolSettings,
} from './settings.js';
import type {SpannerCredentialsConfig} from './spanner_credentials.js';

/**
 * Default tool name prefix applied by `BaseToolset.getToolsWithPrefix()` for
 * {@link SpannerToolset}.
 */
export const DEFAULT_SPANNER_TOOL_NAME_PREFIX = 'spanner';

/**
 * Configuration options for {@link SpannerToolset}.
 */
export interface SpannerToolsetOptions {
  /**
   * Optional filter selecting which Spanner tools to expose: an array of tool
   * names or a `ToolPredicate` function. When omitted or an empty array, all
   * enabled tools in the toolset are exposed.
   */
  toolFilter?: ToolPredicate | readonly string[];

  /**
   * Prefix prepended by `getToolsWithPrefix()`. Defaults to `'spanner'`.
   */
  toolNamePrefix?: string;

  /**
   * Optional Spanner credentials configuration shared across all tools in the
   * toolset.
   */
  credentialsConfig?: SpannerCredentialsConfig;

  /**
   * Optional Spanner tool settings controlling allowed capabilities, query
   * row limits, and vector store similarity search configuration.
   */
  spannerToolSettings?: SpannerToolSettings | SpannerToolSettingsOptions;
}

const SPANNER_TOOLSET_SIGNATURE_SYMBOL = Symbol.for(
  'google.adk.spannerToolset',
);

/**
 * Type guard checking whether an object is an instance of {@link SpannerToolset}.
 */
export function isSpannerToolset(obj: unknown): obj is SpannerToolset {
  return (
    typeof obj === 'object' &&
    obj !== null &&
    SPANNER_TOOLSET_SIGNATURE_SYMBOL in obj &&
    (obj as Record<symbol, unknown>)[SPANNER_TOOLSET_SIGNATURE_SYMBOL] === true
  );
}

function createSpannerTools(
  credentialsConfig: SpannerCredentialsConfig | undefined,
  toolSettings: SpannerToolSettings,
): BaseTool[] {
  const tools: BaseTool[] = [
    new GoogleTool({
      name: 'list_table_names',
      description:
        'List tables within a Spanner database. Returns ' +
        "{status: 'SUCCESS', results: string[]} with table names, or " +
        "{status: 'ERROR', error_details} on failure.",
      parameters: listTableNamesParameters,
      execute: listTableNames,
      credentialsConfig,
      toolSettings,
    }),
    new GoogleTool({
      name: 'list_table_indexes',
      description:
        'Get index information about a Spanner table. Returns ' +
        "{status: 'SUCCESS', results} with index metadata entries, or " +
        "{status: 'ERROR', error_details} on failure.",
      parameters: listTableIndexesParameters,
      execute: listTableIndexes,
      credentialsConfig,
      toolSettings,
    }),
    new GoogleTool({
      name: 'list_table_index_columns',
      description:
        'Get the columns in each index of a Spanner table. Returns ' +
        "{status: 'SUCCESS', results} with index column entries, or " +
        "{status: 'ERROR', error_details} on failure.",
      parameters: listTableIndexColumnsParameters,
      execute: listTableIndexColumns,
      credentialsConfig,
      toolSettings,
    }),
    new GoogleTool({
      name: 'list_named_schemas',
      description:
        'Get the named schemas in a Spanner database. Returns ' +
        "{status: 'SUCCESS', results: string[]} with schema names, or " +
        "{status: 'ERROR', error_details} on failure.",
      parameters: listNamedSchemasParameters,
      execute: listNamedSchemas,
      credentialsConfig,
      toolSettings,
    }),
    new GoogleTool({
      name: 'get_table_schema',
      description:
        'Get schema and metadata information about a Spanner table. Returns ' +
        "{status: 'SUCCESS', results: {schema, metadata}}, or " +
        "{status: 'ERROR', error_details} on failure.",
      parameters: getTableSchemaParameters,
      execute: getTableSchema,
      credentialsConfig,
      toolSettings,
    }),
  ];

  if (toolSettings.capabilities.includes(SpannerCapabilities.DATA_READ)) {
    tools.push(
      new GoogleTool({
        name: 'execute_sql',
        description: getExecuteSpannerSqlDescription(toolSettings),
        parameters: executeSpannerSqlParameters,
        execute: executeSpannerSql,
        credentialsConfig,
        toolSettings,
      }),
      new GoogleTool({
        name: 'similarity_search',
        description:
          'Perform vector similarity search in a Cloud Spanner table using a text query. ' +
          'Embeds the query with the model or endpoint configured in embedding_options and ' +
          "returns {status: 'SUCCESS', rows} with selected columns followed by similarity distance, " +
          "or {status: 'ERROR', error_details} on failure.",
        parameters: similaritySearchParameters,
        execute: similaritySearch,
        credentialsConfig,
        toolSettings,
      }),
    );

    if (toolSettings.vectorStoreSettings) {
      tools.push(
        new GoogleTool({
          name: 'vector_store_similarity_search',
          description:
            'Perform semantic similarity search against the configured Cloud Spanner vector store table. ' +
            "Embeds the query and returns {status: 'SUCCESS', rows} with the configured columns followed by similarity distance, " +
            "or {status: 'ERROR', error_details} on failure.",
          parameters: vectorStoreSimilaritySearchParameters,
          execute: vectorStoreSimilaritySearch,
          credentialsConfig,
          toolSettings,
        }),
      );
    }
  }

  return tools;
}

/**
 * Toolset providing first-party Cloud Spanner schema inspection, read-only
 * SQL query, and vector similarity search tools (`list_table_names`,
 * `list_table_indexes`, `list_table_index_columns`, `list_named_schemas`,
 * `get_table_schema`, `execute_sql`, `similarity_search`, and optionally
 * `vector_store_similarity_search` when `vectorStoreSettings` is configured).
 */
export class SpannerToolset extends BaseToolset {
  readonly [SPANNER_TOOLSET_SIGNATURE_SYMBOL] = true;

  private readonly credentialsConfig?: SpannerCredentialsConfig;

  /**
   * Settings shared across tools created by this toolset.
   */
  readonly spannerToolSettings: SpannerToolSettings;

  constructor(options: SpannerToolsetOptions = {}) {
    const toolFilter =
      typeof options.toolFilter === 'function'
        ? options.toolFilter
        : options.toolFilter
          ? [...options.toolFilter]
          : undefined;

    super({
      toolFilter,
      toolNamePrefix:
        options.toolNamePrefix ?? DEFAULT_SPANNER_TOOL_NAME_PREFIX,
    });

    this.credentialsConfig = options.credentialsConfig;
    this.spannerToolSettings = options.spannerToolSettings
      ? isSpannerToolSettings(options.spannerToolSettings)
        ? options.spannerToolSettings
        : new SpannerToolSettings(options.spannerToolSettings)
      : new SpannerToolSettings();
  }

  /**
   * Returns the `GoogleTool` instances enabled by `spannerToolSettings` and
   * selected by `toolFilter`.
   */
  override async getTools(context?: ReadonlyContext): Promise<BaseTool[]> {
    return createSpannerTools(
      this.credentialsConfig,
      this.spannerToolSettings,
    ).filter((tool) => this.isToolSelected(tool, context));
  }

  /**
   * Releases any resources held by the toolset.
   */
  override async close(): Promise<void> {}
}
