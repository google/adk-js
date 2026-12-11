/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {type Context, type GoogleCredentials, logger} from '@google/adk';
import {z} from 'zod';

import {type BigtableDataClient, getBigtableDataClient} from './client.js';
import {
  type BigtableToolSettings,
  type BigtableToolSettingsOptions,
  resolveBigtableMaxQueryResultRows,
} from './settings.js';
import {
  type BigtableToolErrorResult,
  isBigtableInvocationCancellation,
  serializeOrInspect,
  throwIfBigtableAborted,
  toBigtableToolErrorResult,
} from './tool_error.js';

/**
 * Zod parameter schema for {@link executeBigtableSql}.
 */
export const executeBigtableSqlParameters = z.object({
  project_id: z
    .string()
    .describe('The GCP project id in which the query should be executed.'),
  instance_id: z.string().describe('The instance id of the Bigtable database.'),
  query: z.string().describe('The Bigtable SQL query to be executed.'),
});

/**
 * Arguments accepted by {@link executeBigtableSql}.
 */
export interface ExecuteBigtableSqlArgs {
  /**
   * Google Cloud project ID. Falls back to `GOOGLE_CLOUD_PROJECT` when omitted
   * or empty.
   */
  project_id?: string;

  /**
   * Cloud Bigtable instance ID.
   */
  instance_id: string;

  /**
   * Bigtable GoogleSQL query to execute.
   */
  query: string;

  /**
   * Credentials injected by `GoogleTool`.
   */
  credentials?: GoogleCredentials;

  /**
   * Bigtable tool settings controlling the maximum returned rows.
   */
  settings?: BigtableToolSettings | BigtableToolSettingsOptions;

  /**
   * Optional tool context used for cooperative `AbortSignal` cancellation.
   */
  toolContext?: Context;
}

/**
 * Successful query result returned by {@link executeBigtableSql}.
 */
export interface ExecuteBigtableSqlSuccessResult {
  status: 'SUCCESS';
  rows: Array<Record<string, unknown>>;
  result_is_likely_truncated?: boolean;
}

/**
 * Result returned by {@link executeBigtableSql}.
 */
export type ExecuteBigtableSqlResult =
  ExecuteBigtableSqlSuccessResult | BigtableToolErrorResult;

/**
 * Returns the model-facing description for the Bigtable `execute_sql` tool,
 * reflecting the configured `maxQueryResultRows` limit.
 */
export function getExecuteBigtableSqlDescription(
  settings?: BigtableToolSettings | BigtableToolSettingsOptions,
): string {
  const maxRows = resolveBigtableMaxQueryResultRows(
    settings?.maxQueryResultRows,
  );
  return (
    'Execute a GoogleSQL query against a Bigtable table. ' +
    "Returns {status: 'SUCCESS', rows} with an array of row objects. " +
    `At most ${maxRows} ${maxRows === 1 ? 'row is' : 'rows are'} returned. ` +
    'If the result contains result_is_likely_truncated: true, more rows may ' +
    'match the query than the result contains; use filters or LIMIT to ' +
    "get a smaller result. On failure, returns {status: 'ERROR', error_details}."
  );
}

function serializeRowValues(
  row: Record<string, unknown>,
): Record<string, unknown> {
  const safeRow: Record<string, unknown> = {};
  for (const key of Object.keys(row)) {
    Object.defineProperty(safeRow, key, {
      value: serializeOrInspect(row[key]),
      enumerable: true,
      writable: true,
      configurable: true,
    });
  }
  return safeRow;
}

/**
 * Executes a GoogleSQL query against a Cloud Bigtable instance and returns up
 * to `settings.maxQueryResultRows` row objects (`50` by default).
 */
export async function executeBigtableSql(
  args: ExecuteBigtableSqlArgs,
  toolContext?: Context,
): Promise<ExecuteBigtableSqlResult> {
  const abortSignal = toolContext?.abortSignal ?? args.toolContext?.abortSignal;
  let dataClient: BigtableDataClient | undefined;
  try {
    throwIfBigtableAborted(abortSignal);
    const maxRows = resolveBigtableMaxQueryResultRows(
      args.settings?.maxQueryResultRows,
    );
    dataClient = getBigtableDataClient({
      projectId: args.project_id,
      credentials: args.credentials,
    });
    const queryResult = await dataClient.executeQuery({
      instanceId: args.instance_id,
      query: args.query,
      maxRows,
      abortSignal,
    });
    throwIfBigtableAborted(abortSignal);
    const rows = queryResult.rows.map((row) => serializeRowValues(row));
    const result: ExecuteBigtableSqlSuccessResult = {
      status: 'SUCCESS',
      rows,
    };
    if (queryResult.truncated) {
      result.result_is_likely_truncated = true;
    }
    return result;
  } catch (error: unknown) {
    if (isBigtableInvocationCancellation(error, abortSignal)) {
      throw error;
    }
    logger.error('Bigtable query failed:', error);
    return toBigtableToolErrorResult(error);
  } finally {
    if (dataClient !== undefined) {
      try {
        await dataClient.close();
      } catch (closeError: unknown) {
        logger.error('Failed to close the Bigtable data client:', closeError);
      }
    }
  }
}
