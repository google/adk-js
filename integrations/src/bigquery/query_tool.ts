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
  resolveValidatedProjectId,
} from './client.js';
import {
  BigQueryToolConfig,
  type BigQueryToolConfigOptions,
  DEFAULT_MAX_QUERY_RESULT_ROWS,
  isBigQueryToolConfig,
  resolveToolSettings,
  resolveValidatedBigQueryConfig,
  WriteMode,
} from './config.js';
import {
  type BigQueryToolErrorResult,
  isInvocationCancellation,
  throwIfAborted,
  toBigQueryToolErrorOrThrowCancellation,
  toBigQueryToolErrorResult,
} from './tool_error.js';

const MAX_REMEMBERED_SESSIONS = 1024;
const FORECAST_MODEL = 'TimesFM 2.0';
const FORECAST_CONFIDENCE_LEVEL = 0.95;
const DEFAULT_FORECAST_HORIZON = 10;
const SUBQUERY_PREFIX_RE = /^(?:SELECT|WITH)(?:[\s(*]|\/\*|$)/;
const TABLE_IDENTIFIER_RE = /^[A-Za-z0-9_.:-]+$/;
const COLUMN_IDENTIFIER_RE = /^[A-Za-z0-9_-]+$/;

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
  location?: string,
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
  return JSON.stringify([
    appName,
    userId,
    sessionId,
    projectId ?? '',
    location ?? '',
  ]);
}

function getContextSessionScopeKey(
  projectId?: string,
  location?: string,
): string {
  return JSON.stringify([projectId ?? '', location ?? '']);
}

function getRememberedBigQuerySession(
  toolContext?: Context,
  projectId?: string,
  location?: string,
): BigQuerySessionInfo | undefined {
  const sessionKey = getSessionKey(toolContext, projectId, location);
  if (sessionKey !== undefined) {
    return bqSessionsByKey.get(sessionKey);
  }
  if (toolContext !== undefined) {
    return bqSessionsByContext
      .get(toolContext)
      ?.get(getContextSessionScopeKey(projectId, location));
  }
  return undefined;
}

function rememberBigQuerySession(
  toolContext: Context | undefined,
  projectId: string | undefined,
  location: string | undefined,
  sessionInfo: BigQuerySessionInfo,
): void {
  const sessionKey = getSessionKey(toolContext, projectId, location);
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
    let sessionsByScope = bqSessionsByContext.get(toolContext);
    if (!sessionsByScope) {
      sessionsByScope = new Map();
      bqSessionsByContext.set(toolContext, sessionsByScope);
    }
    sessionsByScope.set(
      getContextSessionScopeKey(projectId, location),
      sessionInfo,
    );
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

function checkComputeProjectId(
  effectiveProjectId: string | undefined,
  computeProjectId: string | undefined,
): BigQueryToolErrorResult | undefined {
  if (
    computeProjectId !== undefined &&
    effectiveProjectId !== computeProjectId
  ) {
    const projectScope =
      effectiveProjectId !== undefined
        ? `in the project ${effectiveProjectId}`
        : 'without a project_id';
    return {
      status: 'ERROR',
      error_details:
        `Cannot execute query ${projectScope}, as the tool ` +
        `is restricted to execute queries only in the project ${computeProjectId}.`,
    };
  }
  return undefined;
}

async function runExecuteSql(
  args: ExecuteSqlArgs,
  toolContext: Context | undefined,
  callerId: string,
): Promise<ExecuteSqlResult> {
  const effectiveToolContext = toolContext ?? args.toolContext;
  const signal = effectiveToolContext?.abortSignal;
  try {
    throwIfAborted(signal);
    const validatedSettings = resolveValidatedBigQueryConfig(args);
    const maxQueryResultRows =
      validatedSettings?.maxQueryResultRows ?? DEFAULT_MAX_QUERY_RESULT_ROWS;
    const effectiveProjectId = resolveValidatedProjectId(
      args.project_id,
      process.env['GOOGLE_CLOUD_PROJECT'],
      'project_id',
    );
    const computeProjectError = checkComputeProjectId(
      effectiveProjectId,
      validatedSettings?.computeProjectId,
    );
    if (computeProjectError) {
      return computeProjectError;
    }

    const location = validatedSettings?.location;
    const bqClient = getBigQueryClient({
      projectId: effectiveProjectId,
      credentials: args.credentials,
      location,
      userAgent: [validatedSettings?.applicationName, callerId],
    });

    const writeMode = validatedSettings?.writeMode ?? WriteMode.BLOCKED;
    let connectionProperties: BigQueryConnectionProperty[] | undefined;

    if (writeMode === WriteMode.PROTECTED) {
      let bqSessionInfo = getRememberedBigQuerySession(
        effectiveToolContext,
        bqClient.projectId,
        location,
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
          location,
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
  return await runExecuteSql(args, toolContext, 'execute_sql');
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
  const validated = settings
    ? isBigQueryToolConfig(settings)
      ? settings
      : new BigQueryToolConfig(settings)
    : undefined;
  const maxRows =
    validated?.maxQueryResultRows ?? DEFAULT_MAX_QUERY_RESULT_ROWS;
  const baseDescription = buildExecuteSqlBaseDescription(maxRows);
  if (validated?.writeMode === WriteMode.PROTECTED) {
    return `${baseDescription}${EXECUTE_SQL_PROTECTED_WRITE_EXAMPLES}`;
  }
  if (validated?.writeMode === WriteMode.ALLOWED) {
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

/**
 * Model-facing description for the `forecast` tool.
 */
export const FORECAST_DESCRIPTION =
  'Run a BigQuery AI time series forecast using AI.FORECAST. ' +
  "Returns {status: 'SUCCESS', rows} containing the forecasted values along " +
  'with prediction intervals (forecast_timestamp, forecast_value, ' +
  'confidence_level, prediction_interval_lower_bound, ' +
  "prediction_interval_upper_bound, ai_forecast_status), or {status: 'ERROR', error_details} on failure.";

/**
 * Zod parameter schema for {@link forecast}.
 */
export const forecastParameters = z.object({
  project_id: z
    .string()
    .describe('The GCP project id in which the query should be executed.'),
  history_data: z
    .string()
    .describe(
      'The table id of the BigQuery table containing the history time series data or a query statement that selects the history data.',
    ),
  timestamp_col: z
    .string()
    .describe(
      'The name of the column containing the timestamp for each data point.',
    ),
  data_col: z
    .string()
    .describe(
      'The name of the column containing the numerical values to be forecasted.',
    ),
  horizon: z
    .number()
    .int()
    .min(1)
    .optional()
    .describe(
      'The number of time steps to forecast into the future. Defaults to 10.',
    ),
  id_cols: z
    .array(z.string())
    .optional()
    .describe(
      'The column names of the id columns to indicate each time series when there are multiple time series in the table.',
    ),
});

/**
 * Arguments accepted by {@link forecast}.
 */
export interface ForecastArgs {
  /**
   * Google Cloud project ID in which to run the forecast query. Falls back to
   * `GOOGLE_CLOUD_PROJECT` when omitted or empty.
   */
  project_id?: string;

  /**
   * BigQuery table identifier or `SELECT`/`WITH` query providing the
   * historical time-series data.
   */
  history_data: string;

  /**
   * Name of the column containing timestamps for each data point.
   */
  timestamp_col: string;

  /**
   * Name of the column containing numerical values to be forecasted.
   */
  data_col: string;

  /**
   * Number of time steps to forecast into the future. Must be a positive
   * integer; defaults to `10`.
   */
  horizon?: number;

  /**
   * Optional column names identifying separate time series when forecasting
   * multiple series in the table.
   */
  id_cols?: readonly string[];

  /**
   * Credentials injected by `GoogleTool`.
   */
  credentials?: BigQueryCredentials;

  /**
   * Tool settings specifying options such as `applicationName`,
   * `computeProjectId`, `location`, `writeMode`, and `maxQueryResultRows`.
   */
  settings?: BigQueryToolConfig | BigQueryToolConfigOptions;

  /**
   * Tool configuration specifying settings such as `writeMode` and query
   * limits.
   *
   * @deprecated Use {@link settings} instead.
   */
  config?: BigQueryToolConfig | BigQueryToolConfigOptions;

  /**
   * Tool execution context used for cancellation and session scoping.
   */
  toolContext?: Context;
}

function isValidTableIdentifier(name: unknown): name is string {
  return (
    typeof name === 'string' &&
    TABLE_IDENTIFIER_RE.test(name) &&
    name !== '.' &&
    !name.includes('..')
  );
}

function isValidColumnIdentifier(name: unknown): name is string {
  return typeof name === 'string' && COLUMN_IDENTIFIER_RE.test(name);
}

function isSubqueryClientError(error: unknown): boolean {
  if (typeof error !== 'object' || error === null || !('code' in error)) {
    return false;
  }
  const code = error.code;
  return code === 400 || code === 404;
}

async function validateSubquery(options: {
  subquery: string;
  projectId?: string;
  credentials?: BigQueryCredentials;
  settings?: BigQueryToolConfig;
  callerId: string;
  toolContext?: Context;
  signal?: AbortSignal;
}): Promise<BigQueryToolErrorResult | undefined> {
  try {
    throwIfAborted(options.signal);
    const bqClient = getBigQueryClient({
      projectId: options.projectId,
      credentials: options.credentials,
      location: options.settings?.location,
      userAgent: [options.settings?.applicationName, options.callerId],
    });
    const dryRunOptions: BigQueryQueryOptions = {
      query: options.subquery,
      projectId: bqClient.projectId,
    };
    if (options.settings?.writeMode === WriteMode.PROTECTED) {
      const bqSessionInfo = getRememberedBigQuerySession(
        options.toolContext,
        bqClient.projectId,
        options.settings.location,
      );
      if (bqSessionInfo) {
        dryRunOptions.connectionProperties = [
          {key: 'session_id', value: bqSessionInfo.sessionId},
        ];
      }
    }
    const dryRunResult = await bqClient.dryRun(dryRunOptions);
    throwIfAborted(options.signal);
    if (dryRunResult.statementType !== 'SELECT') {
      return {
        status: 'ERROR',
        error_details: 'Subquery must be a SELECT statement.',
      };
    }
    return undefined;
  } catch (error: unknown) {
    if (isInvocationCancellation(error, options.signal)) {
      throw error;
    }
    const toolError = toBigQueryToolErrorResult(error);
    const prefix = isSubqueryClientError(error)
      ? 'Invalid subquery'
      : 'Subquery dry run validation failed';
    return {
      status: 'ERROR',
      error_details: `${prefix}: ${toolError.error_details}`,
    };
  }
}

/**
 * Runs a BigQuery AI time-series forecast using `AI.FORECAST` (`TimesFM 2.0`
 * with `confidence_level` `0.95`). Accepts either a BigQuery table identifier
 * or a `SELECT`/`WITH` query verified via dry run.
 */
export async function forecast(
  args: ForecastArgs,
  toolContext?: Context,
): Promise<ExecuteSqlResult> {
  const effectiveToolContext = toolContext ?? args.toolContext;
  const signal = effectiveToolContext?.abortSignal;
  try {
    throwIfAborted(signal);
    const validatedSettings = resolveValidatedBigQueryConfig(args);
    const effectiveProjectId = resolveValidatedProjectId(
      args.project_id,
      process.env['GOOGLE_CLOUD_PROJECT'],
      'project_id',
    );
    const computeProjectError = checkComputeProjectId(
      effectiveProjectId,
      validatedSettings?.computeProjectId,
    );
    if (computeProjectError) {
      return computeProjectError;
    }

    const rawHorizon: unknown = args.horizon;
    const horizon =
      rawHorizon === undefined ? DEFAULT_FORECAST_HORIZON : rawHorizon;
    if (typeof horizon !== 'number' || !Number.isSafeInteger(horizon)) {
      return {
        status: 'ERROR',
        error_details: 'horizon must be an integer.',
      };
    }
    if (horizon <= 0) {
      return {
        status: 'ERROR',
        error_details: 'horizon must be a positive integer.',
      };
    }

    if (!isValidColumnIdentifier(args.data_col)) {
      return {
        status: 'ERROR',
        error_details: `Invalid BigQuery identifier: ${String(args.data_col)}`,
      };
    }
    if (!isValidColumnIdentifier(args.timestamp_col)) {
      return {
        status: 'ERROR',
        error_details: `Invalid BigQuery identifier: ${String(args.timestamp_col)}`,
      };
    }

    const rawIdCols: unknown = args.id_cols;
    let validatedIdCols: string[] | undefined;
    if (rawIdCols !== undefined) {
      if (!Array.isArray(rawIdCols)) {
        return {
          status: 'ERROR',
          error_details: 'id_cols must be an array.',
        };
      }
      validatedIdCols = [];
      for (const item of rawIdCols) {
        if (typeof item !== 'string') {
          return {
            status: 'ERROR',
            error_details: 'All elements in id_cols must be strings.',
          };
        }
        if (!isValidColumnIdentifier(item)) {
          return {
            status: 'ERROR',
            error_details: 'All elements in id_cols must be valid identifiers.',
          };
        }
        validatedIdCols.push(item);
      }
    }

    const rawHistoryData: unknown = args.history_data;
    if (typeof rawHistoryData !== 'string') {
      return {
        status: 'ERROR',
        error_details: `Invalid BigQuery identifier: ${String(rawHistoryData)}`,
      };
    }
    const trimmedUpperHistoryData = rawHistoryData.trim().toUpperCase();
    let historyDataSource: string;
    if (SUBQUERY_PREFIX_RE.test(trimmedUpperHistoryData)) {
      const validationError = await validateSubquery({
        subquery: rawHistoryData,
        projectId: effectiveProjectId,
        credentials: args.credentials,
        settings: validatedSettings,
        callerId: 'forecast',
        toolContext: effectiveToolContext,
        signal,
      });
      if (validationError) {
        return validationError;
      }
      historyDataSource = `(\n${rawHistoryData}\n)`;
    } else {
      if (!isValidTableIdentifier(rawHistoryData)) {
        return {
          status: 'ERROR',
          error_details: `Invalid BigQuery identifier: ${rawHistoryData}`,
        };
      }
      historyDataSource = `TABLE \`${rawHistoryData}\``;
    }

    const queryLines = [
      '  SELECT * FROM AI.FORECAST(',
      `    ${historyDataSource},`,
      `    data_col => '${args.data_col}',`,
      `    timestamp_col => '${args.timestamp_col}',`,
      `    model => '${FORECAST_MODEL}',`,
    ];
    if (validatedIdCols && validatedIdCols.length > 0) {
      const idColsStr = `[${validatedIdCols.map((col) => `'${col}'`).join(', ')}]`;
      queryLines.push(`    id_cols => ${idColsStr},`);
    }
    queryLines.push(
      `    horizon => ${horizon},`,
      `    confidence_level => ${FORECAST_CONFIDENCE_LEVEL}`,
      '  )',
    );
    const query = `\n${queryLines.join('\n')}\n  `;

    return await runExecuteSql(
      {
        project_id: effectiveProjectId,
        query,
        credentials: args.credentials,
        settings: validatedSettings,
        toolContext: effectiveToolContext,
      },
      effectiveToolContext,
      'forecast',
    );
  } catch (error: unknown) {
    return toBigQueryToolErrorOrThrowCancellation(error, signal);
  }
}
