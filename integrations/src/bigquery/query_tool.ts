/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import type {Context} from '@google/adk';
import {z} from 'zod';

import type {BigQueryCredentials} from './bigquery_credentials.js';
import {
  type BigQueryConnectionProperty,
  type BigQueryQueryOptions,
  getBigQueryClient,
} from './client.js';
import {
  BigQueryToolConfig,
  type BigQueryToolConfigOptions,
  isBigQueryToolConfig,
  resolveMaxQueryResultRows,
  resolveToolSettings,
  WriteMode,
} from './config.js';
import {
  type BigQueryToolErrorResult,
  throwIfAborted,
  toBigQueryToolErrorOrThrowCancellation,
} from './tool_error.js';

const MAX_REMEMBERED_SESSIONS = 1024;

interface BigQuerySessionInfo {
  sessionId: string;
  datasetId?: string;
}

const bqSessionsByKey = new Map<string, BigQuerySessionInfo>();
const bqSessionsByContext = new WeakMap<
  Context,
  Map<string, BigQuerySessionInfo>
>();

function getSessionKey(
  toolContext?: Context,
  projectId?: string,
): string | undefined {
  if (!toolContext) {
    return undefined;
  }
  const session = toolContext.invocationContext?.session;
  const sessionId = session?.id ?? toolContext.sessionId;
  if (!sessionId) {
    return undefined;
  }
  const appName = session?.appName ?? '';
  const userId = session?.userId ?? toolContext.userId ?? '';
  return JSON.stringify([appName, userId, sessionId, projectId ?? '']);
}

function getRememberedBigQuerySession(
  toolContext?: Context,
  projectId?: string,
): BigQuerySessionInfo | undefined {
  const sessionKey = getSessionKey(toolContext, projectId);
  if (sessionKey !== undefined) {
    return bqSessionsByKey.get(sessionKey);
  }
  if (toolContext !== undefined) {
    return bqSessionsByContext.get(toolContext)?.get(projectId ?? '');
  }
  return undefined;
}

function rememberBigQuerySession(
  toolContext: Context | undefined,
  projectId: string | undefined,
  sessionInfo: BigQuerySessionInfo,
): void {
  const sessionKey = getSessionKey(toolContext, projectId);
  if (sessionKey !== undefined) {
    if (bqSessionsByKey.has(sessionKey)) {
      bqSessionsByKey.delete(sessionKey);
    }
    bqSessionsByKey.set(sessionKey, sessionInfo);
    if (bqSessionsByKey.size > MAX_REMEMBERED_SESSIONS) {
      const oldestKey = bqSessionsByKey.keys().next().value;
      if (oldestKey !== undefined) {
        bqSessionsByKey.delete(oldestKey);
      }
    }
    return;
  }
  if (toolContext !== undefined) {
    let sessionsByProject = bqSessionsByContext.get(toolContext);
    if (!sessionsByProject) {
      sessionsByProject = new Map();
      bqSessionsByContext.set(toolContext, sessionsByProject);
    }
    sessionsByProject.set(projectId ?? '', sessionInfo);
  }
}

/**
 * Zod parameter schema for {@link executeSql}.
 */
export const executeSqlParameters = z.object({
  project_id: z
    .string()
    .describe('The GCP project id in which the query should be executed.'),
  query: z.string().describe('The BigQuery SQL query to be executed.'),
});

/**
 * Arguments accepted by {@link executeSql}.
 */
export interface ExecuteSqlArgs {
  /**
   * Google Cloud project ID in which to run the query. Falls back to
   * `GOOGLE_CLOUD_PROJECT` when omitted or empty.
   */
  project_id?: string;

  /**
   * BigQuery SQL query to run.
   */
  query: string;

  /**
   * Credentials injected by `GoogleTool`.
   */
  credentials?: BigQueryCredentials;

  /**
   * Tool settings specifying write mode and query row limits.
   */
  settings?: BigQueryToolConfig | BigQueryToolConfigOptions;

  /**
   * Tool configuration specifying write mode and query settings.
   *
   * @deprecated Use {@link settings} instead.
   */
  config?: BigQueryToolConfig | BigQueryToolConfigOptions;

  /**
   * Tool execution context used to scope BigQuery sessions in
   * {@link WriteMode.PROTECTED}.
   */
  toolContext?: Context;
}

/**
 * Successful query result returned by {@link executeSql}.
 */
export interface ExecuteSqlSuccessResult {
  status: 'SUCCESS';
  rows: Array<Record<string, unknown>>;
  result_is_likely_truncated?: boolean;
}

/**
 * Result returned by {@link executeSql}.
 */
export type ExecuteSqlResult =
  ExecuteSqlSuccessResult | BigQueryToolErrorResult;

function toJsonSerializableValue(val: unknown): unknown {
  try {
    JSON.stringify(val);
    return val;
  } catch {
    return String(val);
  }
}

/**
 * Runs a BigQuery or BigQuery ML SQL query in the specified project and returns
 * up to `settings.maxQueryResultRows` rows (`50` by default).
 *
 * In read-only mode (when `settings.writeMode` is {@link WriteMode.BLOCKED} or
 * omitted), a dry-run check verifies that the query is a SELECT statement before
 * execution. In {@link WriteMode.PROTECTED}, a BigQuery session is created and
 * reused per ADK session, and only SELECT statements or writes targeting that
 * session's anonymous dataset are permitted. When `settings.writeMode` is
 * {@link WriteMode.ALLOWED}, all write statements (including DML and DDL) are
 * permitted.
 */
export async function executeSql(
  args: ExecuteSqlArgs,
  toolContext?: Context,
): Promise<ExecuteSqlResult> {
  const effectiveToolContext = toolContext ?? args.toolContext;
  const signal = effectiveToolContext?.abortSignal;
  try {
    throwIfAborted(signal);
    const resolvedSettings = resolveToolSettings(args);
    const maxQueryResultRows = resolveMaxQueryResultRows(
      resolvedSettings?.maxQueryResultRows,
    );
    const bqClient = getBigQueryClient({
      projectId: args.project_id,
      credentials: args.credentials,
      userAgent: 'execute_sql',
    });

    const writeMode = resolvedSettings?.writeMode ?? WriteMode.BLOCKED;
    let connectionProperties: BigQueryConnectionProperty[] | undefined;

    if (writeMode === WriteMode.PROTECTED) {
      let bqSessionInfo = getRememberedBigQuerySession(
        effectiveToolContext,
        bqClient.projectId,
      );
      if (!bqSessionInfo) {
        const sessionCreatorJob = await bqClient.dryRun({
          query: 'SELECT 1',
          projectId: bqClient.projectId,
          createSession: true,
        });
        throwIfAborted(signal);
        const sessionId = sessionCreatorJob.sessionInfo?.sessionId;
        if (!sessionId) {
          return {
            status: 'ERROR',
            error_details: 'BigQuery did not create a session for the query.',
          };
        }
        bqSessionInfo = {
          sessionId,
          datasetId: sessionCreatorJob.destinationTable?.datasetId,
        };
        rememberBigQuerySession(
          effectiveToolContext,
          bqClient.projectId,
          bqSessionInfo,
        );
      }

      connectionProperties = [
        {key: 'session_id', value: bqSessionInfo.sessionId},
      ];

      const dryRunResult = await bqClient.dryRun({
        query: args.query,
        projectId: bqClient.projectId,
        connectionProperties,
      });
      throwIfAborted(signal);
      if (
        dryRunResult.statementType !== 'SELECT' &&
        (!bqSessionInfo.datasetId ||
          dryRunResult.destinationTable?.datasetId !== bqSessionInfo.datasetId)
      ) {
        return {
          status: 'ERROR',
          error_details:
            'Protected write mode only supports SELECT statements, or write operations in the anonymous dataset of a BigQuery session.',
        };
      }
    } else if (writeMode !== WriteMode.ALLOWED) {
      const dryRunResult = await bqClient.dryRun({
        query: args.query,
        projectId: bqClient.projectId,
      });
      throwIfAborted(signal);
      if (dryRunResult.statementType !== 'SELECT') {
        return {
          status: 'ERROR',
          error_details: 'Read-only mode only supports SELECT statements.',
        };
      }
    }

    const queryOptions: BigQueryQueryOptions = {
      query: args.query,
      projectId: bqClient.projectId,
      maxResults: maxQueryResultRows,
    };
    if (connectionProperties !== undefined) {
      queryOptions.connectionProperties = connectionProperties;
    }

    const rawRows = await bqClient.query(queryOptions);
    throwIfAborted(signal);
    const rows: Array<Record<string, unknown>> = rawRows.map((row) =>
      Object.fromEntries(
        Object.keys(row).map((key) => [key, toJsonSerializableValue(row[key])]),
      ),
    );
    const result: ExecuteSqlSuccessResult = {status: 'SUCCESS', rows};
    if (rows.length === maxQueryResultRows) {
      result.result_is_likely_truncated = true;
    }
    return result;
  } catch (error: unknown) {
    return toBigQueryToolErrorOrThrowCancellation(error, signal);
  }
}

function buildExecuteSqlBaseDescription(maxRows: number): string {
  return (
    'Run a BigQuery or BigQuery ML SQL query in the project and return the result. ' +
    "Returns {status: 'SUCCESS', rows}, where each row is an object that maps column names " +
    `to values. At most ${maxRows} ${maxRows === 1 ? 'row is' : 'rows are'} returned. If the result contains ` +
    'result_is_likely_truncated: true, more rows can match the query than ' +
    'the result contains; use aggregation, filters or LIMIT to get a ' +
    "smaller result. On failure, returns {status: 'ERROR', error_details}."
  );
}

const EXECUTE_SQL_WRITE_EXAMPLES =
  '\n\nExamples of write queries:\n' +
  'Create a table with schema prescribed:\n' +
  'CREATE TABLE my_project.my_dataset.my_table (island STRING, population INT64)\n\n' +
  'Insert data into an existing table:\n' +
  "INSERT INTO my_project.my_dataset.my_table (island, population) VALUES ('Dream', 124), ('Biscoe', 168)\n\n" +
  'Create a table from the result of a query:\n' +
  'CREATE TABLE my_project.my_dataset.my_table AS SELECT island, COUNT(*) AS population FROM bigquery-public-data.ml_datasets.penguins GROUP BY island\n\n' +
  'Delete a table:\n' +
  'DROP TABLE my_project.my_dataset.my_table\n\n' +
  'Copy a table to another table:\n' +
  'CREATE TABLE my_project.my_dataset.my_table_clone CLONE my_project.my_dataset.my_table\n\n' +
  'Create a snapshot table:\n' +
  'CREATE SNAPSHOT TABLE my_project.my_dataset.my_table_snapshot CLONE my_project.my_dataset.my_table\n\n' +
  'Create a BigQuery ML linear regression model:\n' +
  "CREATE MODEL `my_dataset.my_model` OPTIONS (model_type='linear_reg', input_label_cols=['body_mass_g']) AS SELECT * FROM `bigquery-public-data.ml_datasets.penguins` WHERE body_mass_g IS NOT NULL\n\n" +
  'Evaluate BigQuery ML model:\n' +
  'SELECT * FROM ML.EVALUATE(MODEL `my_dataset.my_model`)\n\n' +
  'Evaluate BigQuery ML model on custom data:\n' +
  'SELECT * FROM ML.EVALUATE(MODEL `my_dataset.my_model`, (SELECT * FROM `my_dataset.my_table`))\n\n' +
  'Predict using BigQuery ML model:\n' +
  'SELECT * FROM ML.PREDICT(MODEL `my_dataset.my_model`, (SELECT * FROM `my_dataset.my_table`))\n\n' +
  'Delete a BigQuery ML model:\n' +
  'DROP MODEL `my_dataset.my_model`\n\n' +
  'Notes:\n' +
  '- To overwrite an existing table, use CREATE OR REPLACE TABLE or DROP TABLE followed by CREATE TABLE.\n' +
  '- To overwrite an existing model, use CREATE OR REPLACE MODEL or DROP MODEL followed by CREATE MODEL.\n' +
  '- To insert data into a table, use the INSERT INTO statement.';

const EXECUTE_SQL_PROTECTED_WRITE_EXAMPLES =
  '\n\nExamples of protected write queries:\n' +
  'Create a temporary table with schema prescribed:\n' +
  'CREATE TEMP TABLE my_table (island STRING, population INT64)\n\n' +
  'Insert data into an existing temporary table:\n' +
  "INSERT INTO my_table (island, population) VALUES ('Dream', 124), ('Biscoe', 168)\n\n" +
  'Create a temporary table from the result of a query:\n' +
  'CREATE TEMP TABLE my_table AS SELECT island, COUNT(*) AS population FROM bigquery-public-data.ml_datasets.penguins GROUP BY island\n\n' +
  'Delete a temporary table:\n' +
  'DROP TABLE my_table\n\n' +
  'Copy a temporary table to another temporary table:\n' +
  'CREATE TEMP TABLE my_table_clone CLONE my_table\n\n' +
  'Create a temporary BigQuery ML linear regression model:\n' +
  "CREATE TEMP MODEL my_model OPTIONS (model_type='linear_reg', input_label_cols=['body_mass_g']) AS SELECT * FROM `bigquery-public-data.ml_datasets.penguins` WHERE body_mass_g IS NOT NULL\n\n" +
  'Evaluate BigQuery ML model:\n' +
  'SELECT * FROM ML.EVALUATE(MODEL my_model)\n\n' +
  'Evaluate BigQuery ML model on custom data:\n' +
  'SELECT * FROM ML.EVALUATE(MODEL my_model, (SELECT * FROM `my_dataset.my_table`))\n\n' +
  'Predict using BigQuery ML model:\n' +
  'SELECT * FROM ML.PREDICT(MODEL my_model, (SELECT * FROM `my_dataset.my_table`))\n\n' +
  'Delete a BigQuery ML model:\n' +
  'DROP MODEL my_model\n\n' +
  'Notes:\n' +
  '- To overwrite an existing temporary table, use CREATE OR REPLACE TEMP TABLE or DROP TABLE followed by CREATE TEMP TABLE.\n' +
  '- Only temporary tables can be created, inserted into or deleted. Do not try creating a permanent table (non-TEMP table), inserting into or deleting one.\n' +
  '- To overwrite an existing temporary model, use CREATE OR REPLACE TEMP MODEL or DROP MODEL followed by CREATE TEMP MODEL.\n' +
  '- Only temporary models can be created or deleted. Do not try creating a permanent model (non-TEMP model) or deleting one.';

/**
 * Returns the description for the `execute_sql` tool based on the configured
 * write mode and `maxQueryResultRows` limit in `settings`.
 */
export function getExecuteSqlDescription(
  settings?: BigQueryToolConfig | BigQueryToolConfigOptions,
): string {
  const maxRows = resolveMaxQueryResultRows(settings?.maxQueryResultRows);
  const baseDescription = buildExecuteSqlBaseDescription(maxRows);
  if (settings?.writeMode === WriteMode.PROTECTED) {
    return `${baseDescription}${EXECUTE_SQL_PROTECTED_WRITE_EXAMPLES}`;
  }
  if (settings?.writeMode === WriteMode.ALLOWED) {
    return `${baseDescription}${EXECUTE_SQL_WRITE_EXAMPLES}`;
  }
  return baseDescription;
}

/**
 * Returns a configured `execute_sql` function respecting the provided
 * {@link BigQueryToolConfig} `settings`. Bound `settings` take precedence over
 * call-time `args.settings` and deprecated `args.config`.
 */
export function getExecuteSql(
  settings?: BigQueryToolConfig | BigQueryToolConfigOptions,
): (args: ExecuteSqlArgs, toolContext?: Context) => Promise<ExecuteSqlResult> {
  const resolvedSettings = settings
    ? isBigQueryToolConfig(settings)
      ? settings
      : new BigQueryToolConfig(settings)
    : undefined;
  return async function execute_sql(
    args: ExecuteSqlArgs,
    toolContext?: Context,
  ): Promise<ExecuteSqlResult> {
    return executeSql(
      {
        ...args,
        settings: resolvedSettings ?? resolveToolSettings(args),
      },
      toolContext,
    );
  };
}
