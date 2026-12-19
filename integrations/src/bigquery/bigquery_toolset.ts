/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  type BaseTool,
  BaseToolset,
  type ReadonlyContext,
  type ToolPredicate,
} from '@google/adk';

import type {BigQueryCredentialsConfig} from './bigquery_credentials.js';
import {BigQueryTool} from './bigquery_tool.js';
import {
  BigQueryToolConfig,
  type BigQueryToolConfigOptions,
  isBigQueryToolConfig,
} from './config.js';
import {
  ASK_DATA_INSIGHTS_DESCRIPTION,
  askDataInsights,
  askDataInsightsParameters,
} from './data_insights_tool.js';
import {
  getDatasetInfo,
  getDatasetInfoParameters,
  getJobInfo,
  getJobInfoParameters,
  getTableInfo,
  getTableInfoParameters,
  listDatasetIds,
  listDatasetIdsParameters,
  listTableIds,
  listTableIdsParameters,
} from './metadata_tool.js';
import {
  ANALYZE_CONTRIBUTION_DESCRIPTION,
  analyzeContribution,
  analyzeContributionParameters,
  DETECT_ANOMALIES_DESCRIPTION,
  detectAnomalies,
  detectAnomaliesParameters,
  executeSqlParameters,
  forecast,
  FORECAST_DESCRIPTION,
  forecastParameters,
  getExecuteSql,
  getExecuteSqlDescription,
} from './query_tool.js';

/**
 * Configuration options for {@link BigQueryToolset}.
 */
export interface BigQueryToolsetOptions {
  /**
   * Optional filter selecting which BigQuery tools to expose: an array of tool
   * names or a {@link ToolPredicate} function. When omitted or empty, all
   * tools in the toolset are exposed.
   */
  toolFilter?: ToolPredicate | string[];

  /**
   * Optional BigQuery credentials configuration shared across all tools in the toolset.
   */
  credentialsConfig?: BigQueryCredentialsConfig;

  /**
   * Optional BigQuery tool configuration (such as write mode,
   * `maximumBytesBilled`, query row limits, application name, compute project
   * ID, location, and job labels) shared across all tools in the toolset.
   */
  toolConfig?: BigQueryToolConfig | BigQueryToolConfigOptions;

  /**
   * Optional prefix prepended to each tool name by `getToolsWithPrefix()`.
   */
  toolNamePrefix?: string;
}

const BIGQUERY_TOOLSET_SIGNATURE_SYMBOL = Symbol.for(
  'google.adk.bigQueryToolset',
);

/**
 * Type guard to check if an object is an instance of {@link BigQueryToolset}.
 */
export function isBigQueryToolset(obj: unknown): obj is BigQueryToolset {
  return (
    typeof obj === 'object' &&
    obj !== null &&
    BIGQUERY_TOOLSET_SIGNATURE_SYMBOL in obj &&
    obj[BIGQUERY_TOOLSET_SIGNATURE_SYMBOL] === true
  );
}

function createBigQueryTools(
  credentialsConfig?: BigQueryCredentialsConfig,
  toolSettings?: BigQueryToolConfig,
): BaseTool[] {
  return [
    new BigQueryTool({
      name: 'get_dataset_info',
      description:
        'Get metadata information about a BigQuery dataset. Returns an object ' +
        'with the properties of the dataset, such as datasetReference, ' +
        'description, location, creationTime and access. On failure, returns ' +
        "{status: 'ERROR', error_details}.",
      parameters: getDatasetInfoParameters,
      execute: getDatasetInfo,
      credentialsConfig,
      toolSettings,
    }),
    new BigQueryTool({
      name: 'get_table_info',
      description:
        'Get metadata information about a BigQuery table. Returns an object ' +
        'with the properties of the table, such as tableReference, description, schema ' +
        '(the table fields with their name, type and mode), numRows, ' +
        'numBytes, type and location. On failure, returns ' +
        "{status: 'ERROR', error_details}.",
      parameters: getTableInfoParameters,
      execute: getTableInfo,
      credentialsConfig,
      toolSettings,
    }),
    new BigQueryTool({
      name: 'list_dataset_ids',
      description:
        'List BigQuery dataset ids in a Google Cloud project. Returns an ' +
        "array of dataset ids, for example ['austin_311', 'baseball']. On " +
        "failure, returns {status: 'ERROR', error_details}.",
      parameters: listDatasetIdsParameters,
      execute: listDatasetIds,
      credentialsConfig,
      toolSettings,
    }),
    new BigQueryTool({
      name: 'list_table_ids',
      description:
        'List table ids in a BigQuery dataset. Returns an array of table ' +
        "ids, for example ['chronic_disease_indicators', 'local_data_for_better_health_county_data']. On failure, returns " +
        "{status: 'ERROR', error_details}.",
      parameters: listTableIdsParameters,
      execute: listTableIds,
      credentialsConfig,
      toolSettings,
    }),
    new BigQueryTool({
      name: 'get_job_info',
      description:
        'Get metadata information about a BigQuery job, including job ' +
        'configuration, job statistics (such as slot usage and bytes ' +
        'processed), job status, and original query. If given a job reference ' +
        "like 'project:LOCATION.job_id', pass project as project_id and only " +
        'the trailing job id as job_id. On failure, returns ' +
        "{status: 'ERROR', error_details}.",
      parameters: getJobInfoParameters,
      execute: getJobInfo,
      credentialsConfig,
      toolSettings,
    }),
    new BigQueryTool({
      name: 'execute_sql',
      description: getExecuteSqlDescription(toolSettings),
      parameters: executeSqlParameters,
      execute: getExecuteSql(toolSettings),
      credentialsConfig,
      toolSettings,
    }),
    new BigQueryTool({
      name: 'forecast',
      description: FORECAST_DESCRIPTION,
      parameters: forecastParameters,
      execute: forecast,
      credentialsConfig,
      toolSettings,
    }),
    new BigQueryTool({
      name: 'analyze_contribution',
      description: ANALYZE_CONTRIBUTION_DESCRIPTION,
      parameters: analyzeContributionParameters,
      execute: analyzeContribution,
      credentialsConfig,
      toolSettings,
    }),
    new BigQueryTool({
      name: 'detect_anomalies',
      description: DETECT_ANOMALIES_DESCRIPTION,
      parameters: detectAnomaliesParameters,
      execute: detectAnomalies,
      credentialsConfig,
      toolSettings,
    }),
    new BigQueryTool({
      name: 'ask_data_insights',
      description: ASK_DATA_INSIGHTS_DESCRIPTION,
      parameters: askDataInsightsParameters,
      execute: askDataInsights,
      credentialsConfig,
      toolSettings,
    }),
  ];
}

/**
 * Toolset providing first-party BigQuery metadata, SQL execution, time-series
 * forecasting, contribution analysis, anomaly detection, and data insights
 * tools: `get_dataset_info`, `get_table_info`, `list_dataset_ids`,
 * `list_table_ids`, `get_job_info`, `execute_sql`, `forecast`,
 * `analyze_contribution`, `detect_anomalies`, and `ask_data_insights`.
 *
 * In default read-only mode, `execute_sql` verifies that queries are SELECT
 * statements before running and `analyze_contribution` and `detect_anomalies`
 * are disabled. Configure `toolConfig` with `writeMode: WriteMode.PROTECTED`
 * to allow session-scoped anonymous dataset writes (and enable
 * `analyze_contribution` and `detect_anomalies`), or `writeMode: WriteMode.ALLOWED`
 * to permit all DDL and DML write queries.
 */
export class BigQueryToolset extends BaseToolset {
  readonly [BIGQUERY_TOOLSET_SIGNATURE_SYMBOL] = true;

  private readonly credentialsConfig?: BigQueryCredentialsConfig;
  readonly toolConfig: BigQueryToolConfig;

  constructor(options: BigQueryToolsetOptions = {}) {
    super({
      toolFilter: options.toolFilter,
      toolNamePrefix: options.toolNamePrefix,
    });
    this.credentialsConfig = options.credentialsConfig;
    this.toolConfig = options.toolConfig
      ? isBigQueryToolConfig(options.toolConfig)
        ? options.toolConfig
        : new BigQueryToolConfig(options.toolConfig)
      : new BigQueryToolConfig();
  }

  /**
   * Returns the {@link BigQueryTool} instances (extending `GoogleTool`)
   * selected by `toolFilter`.
   */
  override async getTools(context?: ReadonlyContext): Promise<BaseTool[]> {
    return createBigQueryTools(this.credentialsConfig, this.toolConfig).filter(
      (tool) => this.isToolSelected(tool, context),
    );
  }

  /**
   * Releases any resources held by the toolset.
   */
  override async close(): Promise<void> {}
}
