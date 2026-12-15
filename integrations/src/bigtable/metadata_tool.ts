/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {type Context, type GoogleCredentials, logger} from '@google/adk';
import {z} from 'zod';

import {
  type BigtableAdminClient,
  type BigtableInstanceInfo,
  type BigtableTableInfo,
  type BigtableTableSummary,
  getBigtableAdminClient,
} from './client.js';
import {
  type BigtableToolErrorResult,
  isBigtableInvocationCancellation,
  throwIfBigtableAborted,
  toBigtableToolErrorResult,
} from './tool_error.js';

/**
 * Shared base arguments accepted by Bigtable metadata tools.
 */
export interface BigtableProjectToolArgs {
  /**
   * Google Cloud project ID. Falls back to `GOOGLE_CLOUD_PROJECT` when omitted
   * or empty.
   */
  project_id?: string;

  /**
   * Credentials injected by `GoogleTool`.
   */
  credentials?: GoogleCredentials;

  /**
   * Optional tool context used for cooperative `AbortSignal` cancellation.
   */
  toolContext?: Context;
}

/**
 * Zod parameter schema for {@link listBigtableInstances}.
 */
export const listBigtableInstancesParameters = z.object({
  project_id: z.string().describe('The Google Cloud project id.'),
});

/**
 * Arguments accepted by {@link listBigtableInstances}.
 */
export type ListBigtableInstancesArgs = BigtableProjectToolArgs;

/**
 * Successful result returned by {@link listBigtableInstances}.
 */
export interface ListBigtableInstancesSuccessResult {
  status: 'SUCCESS';
  results: BigtableInstanceInfo[];
}

/**
 * Result returned by {@link listBigtableInstances}.
 */
export type ListBigtableInstancesResult =
  ListBigtableInstancesSuccessResult | BigtableToolErrorResult;

/**
 * Zod parameter schema for {@link getBigtableInstanceInfo}.
 */
export const getBigtableInstanceInfoParameters = z.object({
  project_id: z
    .string()
    .describe('The Google Cloud project id containing the instance.'),
  instance_id: z.string().describe('The Bigtable instance id.'),
});

/**
 * Arguments accepted by {@link getBigtableInstanceInfo}.
 */
export interface GetBigtableInstanceInfoArgs extends BigtableProjectToolArgs {
  /**
   * Cloud Bigtable instance ID.
   */
  instance_id: string;
}

/**
 * Successful result returned by {@link getBigtableInstanceInfo}.
 */
export interface GetBigtableInstanceInfoSuccessResult {
  status: 'SUCCESS';
  results: BigtableInstanceInfo;
}

/**
 * Result returned by {@link getBigtableInstanceInfo}.
 */
export type GetBigtableInstanceInfoResult =
  GetBigtableInstanceInfoSuccessResult | BigtableToolErrorResult;

/**
 * Zod parameter schema for {@link listBigtableTables}.
 */
export const listBigtableTablesParameters = z.object({
  project_id: z
    .string()
    .describe('The Google Cloud project id containing the instance.'),
  instance_id: z.string().describe('The Bigtable instance id.'),
});

/**
 * Arguments accepted by {@link listBigtableTables}.
 */
export interface ListBigtableTablesArgs extends BigtableProjectToolArgs {
  /**
   * Cloud Bigtable instance ID.
   */
  instance_id: string;
}

/**
 * Successful result returned by {@link listBigtableTables}.
 */
export interface ListBigtableTablesSuccessResult {
  status: 'SUCCESS';
  results: BigtableTableSummary[];
}

/**
 * Result returned by {@link listBigtableTables}.
 */
export type ListBigtableTablesResult =
  ListBigtableTablesSuccessResult | BigtableToolErrorResult;

/**
 * Zod parameter schema for {@link getBigtableTableInfo}.
 */
export const getBigtableTableInfoParameters = z.object({
  project_id: z
    .string()
    .describe('The Google Cloud project id containing the instance.'),
  instance_id: z
    .string()
    .describe('The Bigtable instance id containing the table.'),
  table_id: z.string().describe('The Bigtable table id.'),
});

/**
 * Arguments accepted by {@link getBigtableTableInfo}.
 */
export interface GetBigtableTableInfoArgs extends BigtableProjectToolArgs {
  /**
   * Cloud Bigtable instance ID.
   */
  instance_id: string;

  /**
   * Cloud Bigtable table ID.
   */
  table_id: string;
}

/**
 * Successful result returned by {@link getBigtableTableInfo}.
 */
export interface GetBigtableTableInfoSuccessResult {
  status: 'SUCCESS';
  results: BigtableTableInfo;
}

/**
 * Result returned by {@link getBigtableTableInfo}.
 */
export type GetBigtableTableInfoResult =
  GetBigtableTableInfoSuccessResult | BigtableToolErrorResult;

async function closeAdminClient(
  adminClient: BigtableAdminClient | undefined,
): Promise<void> {
  if (!adminClient) {
    return;
  }
  try {
    await adminClient.close();
  } catch (closeError: unknown) {
    logger.warn('Failed to close the Bigtable admin client:', closeError);
  }
}

/**
 * Lists Cloud Bigtable instances and their metadata in a Google Cloud project.
 */
export async function listBigtableInstances(
  args: ListBigtableInstancesArgs,
  toolContext?: Context,
): Promise<ListBigtableInstancesResult> {
  const abortSignal = toolContext?.abortSignal ?? args.toolContext?.abortSignal;
  let adminClient: BigtableAdminClient | undefined;
  try {
    throwIfBigtableAborted(abortSignal);
    adminClient = getBigtableAdminClient({
      projectId: args.project_id,
      credentials: args.credentials,
    });
    const {instances, failedLocations} = await adminClient.listInstances({
      abortSignal,
    });
    throwIfBigtableAborted(abortSignal);
    if (failedLocations.length > 0) {
      logger.warn(
        'Failed to list instances from the following locations:',
        failedLocations,
      );
    }
    return {status: 'SUCCESS', results: instances};
  } catch (error: unknown) {
    if (isBigtableInvocationCancellation(error, abortSignal)) {
      throw error;
    }
    logger.error('Bigtable metadata tool failed:', error);
    return toBigtableToolErrorResult(error);
  } finally {
    await closeAdminClient(adminClient);
  }
}

/**
 * Gets metadata information about a Cloud Bigtable instance.
 */
export async function getBigtableInstanceInfo(
  args: GetBigtableInstanceInfoArgs,
  toolContext?: Context,
): Promise<GetBigtableInstanceInfoResult> {
  const abortSignal = toolContext?.abortSignal ?? args.toolContext?.abortSignal;
  let adminClient: BigtableAdminClient | undefined;
  try {
    throwIfBigtableAborted(abortSignal);
    adminClient = getBigtableAdminClient({
      projectId: args.project_id,
      credentials: args.credentials,
    });
    const info = await adminClient.getInstanceInfo(args.instance_id, {
      abortSignal,
    });
    throwIfBigtableAborted(abortSignal);
    return {status: 'SUCCESS', results: info};
  } catch (error: unknown) {
    if (isBigtableInvocationCancellation(error, abortSignal)) {
      throw error;
    }
    logger.error('Bigtable metadata tool failed:', error);
    return toBigtableToolErrorResult(error);
  } finally {
    await closeAdminClient(adminClient);
  }
}

/**
 * Lists tables and their metadata in a Cloud Bigtable instance.
 */
export async function listBigtableTables(
  args: ListBigtableTablesArgs,
  toolContext?: Context,
): Promise<ListBigtableTablesResult> {
  const abortSignal = toolContext?.abortSignal ?? args.toolContext?.abortSignal;
  let adminClient: BigtableAdminClient | undefined;
  try {
    throwIfBigtableAborted(abortSignal);
    adminClient = getBigtableAdminClient({
      projectId: args.project_id,
      credentials: args.credentials,
    });
    const tables = await adminClient.listTables(args.instance_id, {
      abortSignal,
    });
    throwIfBigtableAborted(abortSignal);
    return {status: 'SUCCESS', results: tables};
  } catch (error: unknown) {
    if (isBigtableInvocationCancellation(error, abortSignal)) {
      throw error;
    }
    logger.error('Bigtable metadata tool failed:', error);
    return toBigtableToolErrorResult(error);
  } finally {
    await closeAdminClient(adminClient);
  }
}

/**
 * Gets metadata information about a Cloud Bigtable table, including its column
 * families.
 */
export async function getBigtableTableInfo(
  args: GetBigtableTableInfoArgs,
  toolContext?: Context,
): Promise<GetBigtableTableInfoResult> {
  const abortSignal = toolContext?.abortSignal ?? args.toolContext?.abortSignal;
  let adminClient: BigtableAdminClient | undefined;
  try {
    throwIfBigtableAborted(abortSignal);
    adminClient = getBigtableAdminClient({
      projectId: args.project_id,
      credentials: args.credentials,
    });
    const tableInfo = await adminClient.getTableInfo(
      args.instance_id,
      args.table_id,
      {abortSignal},
    );
    throwIfBigtableAborted(abortSignal);
    return {status: 'SUCCESS', results: tableInfo};
  } catch (error: unknown) {
    if (isBigtableInvocationCancellation(error, abortSignal)) {
      throw error;
    }
    logger.error('Bigtable metadata tool failed:', error);
    return toBigtableToolErrorResult(error);
  } finally {
    await closeAdminClient(adminClient);
  }
}
