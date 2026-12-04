/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import type {Context, GoogleCredentials} from '@google/adk';
import {z} from 'zod';

import {getSpannerClient} from './client.js';
import {
  type SpannerToolSettings,
  type SpannerToolSettingsOptions,
  resolveMaxExecutedQueryResultRows,
} from './settings.js';
import {
  POSTGRES_UNSUPPORTED_ERROR,
  type SpannerToolErrorResult,
  isSpannerInvocationCancellation,
  throwIfSpannerAborted,
  toSpannerToolErrorResult,
} from './tool_error.js';
import {serializeOrInspect} from './tool_utils.js';

/**
 * Zod parameter schema for {@link executeSpannerSql}.
 */
export const executeSpannerSqlParameters = z.object({
  project_id: z
    .string()
    .describe('The GCP project id in which the spanner database resides.'),
  instance_id: z.string().describe('The instance id of the spanner database.'),
  database_id: z.string().describe('The database id of the spanner database.'),
  query: z.string().describe('The Spanner SQL query to be executed.'),
});

/**
 * Arguments accepted by {@link executeSpannerSql}.
 */
export interface ExecuteSpannerSqlArgs {
  /**
   * Google Cloud project ID. Falls back to `GOOGLE_CLOUD_PROJECT` when omitted
   * or empty.
   */
  project_id?: string;

  /**
   * Cloud Spanner instance ID.
   */
  instance_id: string;

  /**
   * Cloud Spanner database ID.
   */
  database_id: string;

  /**
   * Read-only Spanner SQL query to execute.
   */
  query: string;

  /**
   * Credentials injected by `GoogleTool`.
   */
  credentials?: GoogleCredentials;

  /**
   * Spanner tool settings controlling the maximum returned rows.
   */
  settings?: SpannerToolSettings | SpannerToolSettingsOptions;

  /**
   * Optional tool context used for cooperative `AbortSignal` cancellation.
   */
  toolContext?: Context;
}

/**
 * Successful query result returned by {@link executeSpannerSql}.
 */
export interface ExecuteSpannerSqlSuccessResult {
  status: 'SUCCESS';
  rows: Array<unknown[] | string>;
  result_is_likely_truncated?: boolean;
}

/**
 * Result returned by {@link executeSpannerSql}.
 */
export type ExecuteSpannerSqlResult =
  ExecuteSpannerSqlSuccessResult | SpannerToolErrorResult;

/**
 * Returns the model-facing description for the Spanner `execute_sql` tool,
 * reflecting the configured `maxExecutedQueryResultRows` limit.
 */
export function getExecuteSpannerSqlDescription(
  settings?: SpannerToolSettings | SpannerToolSettingsOptions,
): string {
  const maxRows = resolveMaxExecutedQueryResultRows(
    settings?.maxExecutedQueryResultRows,
  );
  return (
    'Run a read-only SQL query in the Spanner database and return the result. ' +
    "Returns {status: 'SUCCESS', rows}, where each row is an array of column values. " +
    `At most ${maxRows} ${maxRows === 1 ? 'row is' : 'rows are'} returned. ` +
    'If the result contains result_is_likely_truncated: true, more rows may ' +
    'match the query than the result contains; use aggregation, filters, or LIMIT ' +
    "to get a smaller result. On failure, returns {status: 'ERROR', error_details}."
  );
}

/**
 * Executes a read-only SQL query in a Cloud Spanner database and returns up to
 * `settings.maxExecutedQueryResultRows` positional rows (`50` by default).
 */
export async function executeSpannerSql(
  args: ExecuteSpannerSqlArgs,
  toolContext?: Context,
): Promise<ExecuteSpannerSqlResult> {
  const abortSignal = toolContext?.abortSignal ?? args.toolContext?.abortSignal;
  try {
    throwIfSpannerAborted(abortSignal);
    const maxRows = resolveMaxExecutedQueryResultRows(
      args.settings?.maxExecutedQueryResultRows,
    );
    const spannerClient = getSpannerClient({
      projectId: args.project_id,
      credentials: args.credentials,
    });
    return await spannerClient.withDatabase(
      {instanceId: args.instance_id, databaseId: args.database_id},
      async (db) => {
        throwIfSpannerAborted(abortSignal);
        const dialect = await db.getDialect({abortSignal});
        throwIfSpannerAborted(abortSignal);
        if (dialect === 'POSTGRESQL') {
          return {status: 'ERROR', error_details: POSTGRES_UNSUPPORTED_ERROR};
        }
        const rawRows = await db.runQuery({
          sql: args.query,
          maxRows,
          abortSignal,
        });
        throwIfSpannerAborted(abortSignal);
        const rows = rawRows
          .slice(0, maxRows)
          .map((row) => serializeOrInspect(row));
        const result: ExecuteSpannerSqlSuccessResult = {
          status: 'SUCCESS',
          rows,
        };
        if (rawRows.length >= maxRows) {
          result.result_is_likely_truncated = true;
        }
        return result;
      },
    );
  } catch (error: unknown) {
    if (isSpannerInvocationCancellation(error, abortSignal)) {
      throw error;
    }
    return toSpannerToolErrorResult(error);
  }
}
