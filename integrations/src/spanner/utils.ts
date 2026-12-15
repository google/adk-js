/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import type {Context, GoogleCredentials} from '@google/adk';

import {type SpannerQueryParameterType, getSpannerClient} from './client.js';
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
 * Arguments accepted by {@link executeSpannerQuery}.
 */
export interface ExecuteSpannerQueryArgs {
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

  /**
   * Optional named parameter values bound to placeholders in `query`.
   */
  params?: Record<string, unknown>;

  /**
   * Optional `@google-cloud/spanner` parameter type descriptors keyed by
   * parameter name (such as `'string'` or
   * `{type: 'array', child: {type: 'float64'}}`).
   */
  types?: Record<string, SpannerQueryParameterType>;

  /**
   * Optional protobuf parameter type definitions keyed by parameter name.
   */
  paramTypes?: Record<string, unknown>;
}

/**
 * Successful query result returned by {@link executeSpannerQuery}.
 */
export interface ExecuteSpannerQuerySuccessResult {
  status: 'SUCCESS';
  rows: Array<unknown[] | string>;
  result_is_likely_truncated?: boolean;
}

/**
 * Result returned by {@link executeSpannerQuery}.
 */
export type ExecuteSpannerQueryResult =
  ExecuteSpannerQuerySuccessResult | SpannerToolErrorResult;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return false;
  }
  const proto = Object.getPrototypeOf(value);
  return proto === null || proto === Object.prototype;
}

function assertOptionalPlainObject(value: unknown, optionName: string): void {
  if (value !== undefined && !isPlainObject(value)) {
    throw new TypeError(`${optionName} must be a plain object.`);
  }
}

/**
 * Executes a read-only SQL query in a Cloud Spanner database with optional
 * bound parameters and explicit parameter type definitions, returning up to
 * `settings.maxExecutedQueryResultRows` positional rows (`50` by default).
 */
export async function executeSpannerQuery(
  args: ExecuteSpannerQueryArgs,
  toolContext?: Context,
): Promise<ExecuteSpannerQueryResult> {
  const abortSignal = toolContext?.abortSignal ?? args.toolContext?.abortSignal;
  try {
    throwIfSpannerAborted(abortSignal);
    const maxRows = resolveMaxExecutedQueryResultRows(
      args.settings?.maxExecutedQueryResultRows,
    );
    assertOptionalPlainObject(args.params, 'params');
    assertOptionalPlainObject(args.types, 'types');
    assertOptionalPlainObject(args.paramTypes, 'paramTypes');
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
          ...(args.params !== undefined ? {params: args.params} : {}),
          ...(args.types !== undefined ? {types: args.types} : {}),
          ...(args.paramTypes !== undefined
            ? {paramTypes: args.paramTypes}
            : {}),
          maxRows,
          abortSignal,
        });
        throwIfSpannerAborted(abortSignal);
        const rows = rawRows
          .slice(0, maxRows)
          .map((row) => serializeOrInspect(row));
        const result: ExecuteSpannerQuerySuccessResult = {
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
