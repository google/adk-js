/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import type {Context} from '@google/adk';
import {z} from 'zod';

import type {BigQueryCredentials} from './bigquery_credentials.js';
import {
  assertSafeBigQueryDatasetId,
  assertSafeBigQueryJobId,
  assertSafeBigQueryTableId,
  getBigQueryClient,
  resolveValidatedProjectId,
} from './client.js';
import {
  type BigQueryToolConfig,
  type BigQueryToolConfigOptions,
  resolveValidatedBigQueryConfig,
} from './config.js';
import {
  type BigQueryToolErrorResult,
  throwIfAborted,
  toBigQueryToolErrorOrThrowCancellation,
} from './tool_error.js';

/**
 * Zod parameter schema for {@link listDatasetIds}.
 */
export const listDatasetIdsParameters = z.object({
  project_id: z.string().describe('The Google Cloud project id.'),
});

/**
 * Arguments accepted by {@link listDatasetIds}.
 */
export interface ListDatasetIdsArgs {
  /**
   * Google Cloud project ID. Falls back to `GOOGLE_CLOUD_PROJECT` when omitted
   * or empty.
   */
  project_id?: string;

  /**
   * Credentials injected by `GoogleTool`.
   */
  credentials?: BigQueryCredentials;

  /**
   * Tool settings specifying options such as `applicationName` and `location`.
   */
  settings?: BigQueryToolConfig | BigQueryToolConfigOptions;

  /**
   * Tool configuration specifying options such as `applicationName` and
   * `location`.
   *
   * @deprecated Use {@link settings} instead.
   */
  config?: BigQueryToolConfig | BigQueryToolConfigOptions;
}

/**
 * Zod parameter schema for {@link getDatasetInfo}.
 */
export const getDatasetInfoParameters = z.object({
  project_id: z
    .string()
    .describe('The Google Cloud project id containing the dataset.'),
  dataset_id: z.string().describe('The BigQuery dataset id.'),
});

/**
 * Arguments accepted by {@link getDatasetInfo}.
 */
export interface GetDatasetInfoArgs extends ListDatasetIdsArgs {
  /**
   * BigQuery dataset ID.
   */
  dataset_id: string;
}

/**
 * Zod parameter schema for {@link listTableIds}.
 */
export const listTableIdsParameters = z.object({
  project_id: z
    .string()
    .describe('The Google Cloud project id containing the dataset.'),
  dataset_id: z.string().describe('The BigQuery dataset id.'),
});

/**
 * Arguments accepted by {@link listTableIds}.
 */
export type ListTableIdsArgs = GetDatasetInfoArgs;

/**
 * Zod parameter schema for {@link getTableInfo}.
 */
export const getTableInfoParameters = z.object({
  project_id: z
    .string()
    .describe('The Google Cloud project id containing the dataset.'),
  dataset_id: z
    .string()
    .describe('The BigQuery dataset id containing the table.'),
  table_id: z.string().describe('The BigQuery table id.'),
});

/**
 * Arguments accepted by {@link getTableInfo}.
 */
export interface GetTableInfoArgs extends GetDatasetInfoArgs {
  /**
   * BigQuery table ID.
   */
  table_id: string;
}

/**
 * Zod parameter schema for {@link getJobInfo}.
 */
export const getJobInfoParameters = z.object({
  project_id: z
    .string()
    .describe('The Google Cloud project id containing the job.'),
  job_id: z.string().describe('The BigQuery job id.'),
});

/**
 * Arguments accepted by {@link getJobInfo}.
 */
export interface GetJobInfoArgs extends ListDatasetIdsArgs {
  /**
   * BigQuery job ID.
   */
  job_id: string;
}

async function executeMetadataCall<T>(
  toolContext: Context | undefined,
  operation: () => Promise<T>,
): Promise<T | BigQueryToolErrorResult> {
  const signal = toolContext?.abortSignal;
  try {
    throwIfAborted(signal);
    const result = await operation();
    throwIfAborted(signal);
    return result;
  } catch (error: unknown) {
    return toBigQueryToolErrorOrThrowCancellation(error, signal);
  }
}

/**
 * Lists BigQuery dataset IDs in a Google Cloud project.
 */
export async function listDatasetIds(
  args: ListDatasetIdsArgs,
  toolContext?: Context,
): Promise<string[] | BigQueryToolErrorResult> {
  return executeMetadataCall(toolContext, async () => {
    const settings = resolveValidatedBigQueryConfig(args);
    const projectId = resolveValidatedProjectId(
      args.project_id,
      process.env['GOOGLE_CLOUD_PROJECT'],
      'project_id',
    );
    const bqClient = getBigQueryClient({
      projectId,
      credentials: args.credentials,
      location: settings?.location,
      userAgent: [settings?.applicationName, 'list_dataset_ids'],
    });
    const datasets = await bqClient.listDatasets(bqClient.projectId);
    return datasets.map((dataset) => dataset.datasetId);
  });
}

/**
 * Fetches metadata information about a BigQuery dataset.
 */
export async function getDatasetInfo(
  args: GetDatasetInfoArgs,
  toolContext?: Context,
): Promise<Record<string, unknown> | BigQueryToolErrorResult> {
  return executeMetadataCall(toolContext, async () => {
    const settings = resolveValidatedBigQueryConfig(args);
    const projectId = resolveValidatedProjectId(
      args.project_id,
      process.env['GOOGLE_CLOUD_PROJECT'],
      'project_id',
    );
    const datasetId = assertSafeBigQueryDatasetId(
      args.dataset_id,
      'dataset_id',
    );
    const bqClient = getBigQueryClient({
      projectId,
      credentials: args.credentials,
      location: settings?.location,
      userAgent: [settings?.applicationName, 'get_dataset_info'],
    });
    return await bqClient.getDataset({
      projectId: bqClient.projectId,
      datasetId,
    });
  });
}

/**
 * Lists table IDs in a BigQuery dataset.
 */
export async function listTableIds(
  args: ListTableIdsArgs,
  toolContext?: Context,
): Promise<string[] | BigQueryToolErrorResult> {
  return executeMetadataCall(toolContext, async () => {
    const settings = resolveValidatedBigQueryConfig(args);
    const projectId = resolveValidatedProjectId(
      args.project_id,
      process.env['GOOGLE_CLOUD_PROJECT'],
      'project_id',
    );
    const datasetId = assertSafeBigQueryDatasetId(
      args.dataset_id,
      'dataset_id',
    );
    const bqClient = getBigQueryClient({
      projectId,
      credentials: args.credentials,
      location: settings?.location,
      userAgent: [settings?.applicationName, 'list_table_ids'],
    });
    const tables = await bqClient.listTables({
      projectId: bqClient.projectId,
      datasetId,
    });
    return tables.map((table) => table.tableId);
  });
}

/**
 * Fetches metadata information about a BigQuery table.
 */
export async function getTableInfo(
  args: GetTableInfoArgs,
  toolContext?: Context,
): Promise<Record<string, unknown> | BigQueryToolErrorResult> {
  return executeMetadataCall(toolContext, async () => {
    const settings = resolveValidatedBigQueryConfig(args);
    const projectId = resolveValidatedProjectId(
      args.project_id,
      process.env['GOOGLE_CLOUD_PROJECT'],
      'project_id',
    );
    const datasetId = assertSafeBigQueryDatasetId(
      args.dataset_id,
      'dataset_id',
    );
    const tableId = assertSafeBigQueryTableId(args.table_id, 'table_id');
    const bqClient = getBigQueryClient({
      projectId,
      credentials: args.credentials,
      location: settings?.location,
      userAgent: [settings?.applicationName, 'get_table_info'],
    });
    return await bqClient.getTable({
      projectId: bqClient.projectId,
      datasetId,
      tableId,
    });
  });
}

/**
 * Fetches metadata information about a BigQuery job.
 */
export async function getJobInfo(
  args: GetJobInfoArgs,
  toolContext?: Context,
): Promise<Record<string, unknown> | BigQueryToolErrorResult> {
  return executeMetadataCall(toolContext, async () => {
    const settings = resolveValidatedBigQueryConfig(args);
    const projectId = resolveValidatedProjectId(
      args.project_id,
      process.env['GOOGLE_CLOUD_PROJECT'],
      'project_id',
    );
    const jobId = assertSafeBigQueryJobId(args.job_id, 'job_id');
    const bqClient = getBigQueryClient({
      projectId,
      credentials: args.credentials,
      location: settings?.location,
      userAgent: [settings?.applicationName, 'get_job_info'],
    });
    return await bqClient.getJob({
      projectId: bqClient.projectId,
      jobId,
    });
  });
}
