/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import type {Context, GoogleCredentials} from '@google/adk';
import {z} from 'zod';

import {type SpannerDatabaseContext, getSpannerClient} from './client.js';
import {
  POSTGRES_UNSUPPORTED_ERROR,
  type SpannerToolErrorResult,
  isSpannerInvocationCancellation,
  throwIfSpannerAborted,
  toSpannerToolErrorResult,
} from './tool_error.js';
import {serializeOrInspect} from './tool_utils.js';

/**
 * Shared base arguments accepted by Spanner metadata tools.
 */
export interface SpannerDatabaseToolArgs {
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
   * Credentials injected by `GoogleTool`.
   */
  credentials?: GoogleCredentials;

  /**
   * Optional tool context used for cooperative `AbortSignal` cancellation.
   */
  toolContext?: Context;
}

/**
 * Zod parameter schema for {@link listTableNames}.
 */
export const listTableNamesParameters = z.object({
  project_id: z.string().describe('The Google Cloud project id.'),
  instance_id: z.string().describe('The Spanner instance id.'),
  database_id: z.string().describe('The Spanner database id.'),
  named_schema: z
    .string()
    .optional()
    .describe(
      'The named schema to list tables in. Default is empty string "" to search for tables in the default schema of the database.',
    ),
});

/**
 * Arguments accepted by {@link listTableNames}.
 */
export interface ListTableNamesArgs extends SpannerDatabaseToolArgs {
  /**
   * Named schema to filter tables by. Defaults to `''` for GoogleSQL and
   * `'public'` for PostgreSQL.
   */
  named_schema?: string;
}

/**
 * Successful result returned by {@link listTableNames}.
 */
export interface ListTableNamesSuccessResult {
  status: 'SUCCESS';
  results: string[];
}

/**
 * Result returned by {@link listTableNames}.
 */
export type ListTableNamesResult =
  ListTableNamesSuccessResult | SpannerToolErrorResult;

/**
 * Zod parameter schema for {@link getTableSchema}.
 */
export const getTableSchemaParameters = z.object({
  project_id: z.string().describe('The Google Cloud project id.'),
  instance_id: z.string().describe('The Spanner instance id.'),
  database_id: z.string().describe('The Spanner database id.'),
  table_name: z.string().describe('The Spanner table name.'),
  named_schema: z
    .string()
    .optional()
    .describe(
      'The named schema to search in. Default is empty string "" for the default schema of the database.',
    ),
});

/**
 * Arguments accepted by {@link getTableSchema}.
 */
export interface GetTableSchemaArgs extends SpannerDatabaseToolArgs {
  /**
   * Spanner table name.
   */
  table_name: string;

  /**
   * Named schema containing the table. Defaults to `''`.
   */
  named_schema?: string;
}

/**
 * Key column constraint metadata returned within {@link SpannerTableColumnSchema}.
 */
export interface SpannerKeyColumnUsage {
  CONSTRAINT_NAME: string;
  ORDINAL_POSITION: number | string;
  POSITION_IN_UNIQUE_CONSTRAINT: number | string | null;
}

/**
 * Column schema entry returned by {@link getTableSchema}.
 */
export interface SpannerTableColumnSchema {
  SPANNER_TYPE: string;
  TABLE_SCHEMA: string;
  ORDINAL_POSITION: number | string;
  COLUMN_DEFAULT: string | null;
  IS_NULLABLE: string;
  IS_GENERATED: string;
  GENERATION_EXPRESSION: string | null;
  IS_STORED: string | null;
  KEY_COLUMN_USAGE?: SpannerKeyColumnUsage[];
}

/**
 * Table-level metadata entry returned by {@link getTableSchema}.
 */
export interface SpannerTableMetadata {
  TABLE_SCHEMA: string;
  TABLE_NAME: string;
  TABLE_TYPE: string;
  PARENT_TABLE_NAME: string | null;
  ON_DELETE_ACTION: string | null;
  SPANNER_STATE: string;
  INTERLEAVE_TYPE: string | null;
  ROW_DELETION_POLICY_EXPRESSION: string | null;
}

/**
 * Combined column schema and table metadata payload returned by
 * {@link getTableSchema}.
 */
export interface GetTableSchemaData {
  schema: Record<string, SpannerTableColumnSchema>;
  metadata: SpannerTableMetadata[];
}

/**
 * Successful result returned by {@link getTableSchema}.
 */
export interface GetTableSchemaSuccessResult {
  status: 'SUCCESS';
  results: GetTableSchemaData | string;
}

/**
 * Result returned by {@link getTableSchema}.
 */
export type GetTableSchemaResult =
  GetTableSchemaSuccessResult | SpannerToolErrorResult;

/**
 * Zod parameter schema for {@link listTableIndexes}.
 */
export const listTableIndexesParameters = z.object({
  project_id: z.string().describe('The Google Cloud project id.'),
  instance_id: z.string().describe('The Spanner instance id.'),
  database_id: z.string().describe('The Spanner database id.'),
  table_id: z.string().describe('The Spanner table id.'),
});

/**
 * Arguments accepted by {@link listTableIndexes}.
 */
export interface ListTableIndexesArgs extends SpannerDatabaseToolArgs {
  /**
   * Spanner table name.
   */
  table_id: string;
}

/**
 * Index metadata entry returned by {@link listTableIndexes}.
 */
export interface SpannerTableIndexInfo {
  INDEX_NAME: string;
  TABLE_SCHEMA: string;
  INDEX_TYPE: string;
  PARENT_TABLE_NAME: string | null;
  IS_UNIQUE: boolean;
  IS_NULL_FILTERED: boolean;
  INDEX_STATE: string | null;
}

/**
 * Successful result returned by {@link listTableIndexes}.
 */
export interface ListTableIndexesSuccessResult {
  status: 'SUCCESS';
  results: Array<SpannerTableIndexInfo | string>;
}

/**
 * Result returned by {@link listTableIndexes}.
 */
export type ListTableIndexesResult =
  ListTableIndexesSuccessResult | SpannerToolErrorResult;

/**
 * Zod parameter schema for {@link listTableIndexColumns}.
 */
export const listTableIndexColumnsParameters = z.object({
  project_id: z.string().describe('The Google Cloud project id.'),
  instance_id: z.string().describe('The Spanner instance id.'),
  database_id: z.string().describe('The Spanner database id.'),
  table_id: z.string().describe('The Spanner table id.'),
});

/**
 * Arguments accepted by {@link listTableIndexColumns}.
 */
export type ListTableIndexColumnsArgs = ListTableIndexesArgs;

/**
 * Index column metadata entry returned by {@link listTableIndexColumns}.
 */
export interface SpannerTableIndexColumnInfo {
  INDEX_NAME: string;
  TABLE_SCHEMA: string;
  COLUMN_NAME: string;
  ORDINAL_POSITION: number | string;
  IS_NULLABLE: string;
  SPANNER_TYPE: string;
}

/**
 * Successful result returned by {@link listTableIndexColumns}.
 */
export interface ListTableIndexColumnsSuccessResult {
  status: 'SUCCESS';
  results: Array<SpannerTableIndexColumnInfo | string>;
}

/**
 * Result returned by {@link listTableIndexColumns}.
 */
export type ListTableIndexColumnsResult =
  ListTableIndexColumnsSuccessResult | SpannerToolErrorResult;

/**
 * Zod parameter schema for {@link listNamedSchemas}.
 */
export const listNamedSchemasParameters = z.object({
  project_id: z.string().describe('The Google Cloud project id.'),
  instance_id: z.string().describe('The Spanner instance id.'),
  database_id: z.string().describe('The Spanner database id.'),
});

/**
 * Arguments accepted by {@link listNamedSchemas}.
 */
export type ListNamedSchemasArgs = SpannerDatabaseToolArgs;

/**
 * Successful result returned by {@link listNamedSchemas}.
 */
export interface ListNamedSchemasSuccessResult {
  status: 'SUCCESS';
  results: string[];
}

/**
 * Result returned by {@link listNamedSchemas}.
 */
export type ListNamedSchemasResult =
  ListNamedSchemasSuccessResult | SpannerToolErrorResult;

const LIST_TABLES_GOOGLESQL_QUERY =
  'SELECT TABLE_NAME FROM INFORMATION_SCHEMA.TABLES ' +
  "WHERE TABLE_CATALOG = '' AND TABLE_SCHEMA = @named_schema AND SPANNER_STATE = 'COMMITTED'";

const LIST_TABLES_POSTGRESQL_QUERY =
  'SELECT table_name AS TABLE_NAME FROM information_schema.tables ' +
  "WHERE table_schema = $1 AND spanner_state = 'COMMITTED'";

const COLUMNS_QUERY = `
  SELECT
    COLUMN_NAME,
    TABLE_SCHEMA,
    SPANNER_TYPE,
    ORDINAL_POSITION,
    COLUMN_DEFAULT,
    IS_NULLABLE,
    IS_GENERATED,
    GENERATION_EXPRESSION,
    IS_STORED
  FROM
    INFORMATION_SCHEMA.COLUMNS
  WHERE
    TABLE_NAME = @table_name
    AND TABLE_SCHEMA = @named_schema
  ORDER BY
    ORDINAL_POSITION
`;

const KEY_COLUMN_USAGE_QUERY = `
  SELECT
    COLUMN_NAME,
    CONSTRAINT_NAME,
    ORDINAL_POSITION,
    POSITION_IN_UNIQUE_CONSTRAINT
  FROM
    INFORMATION_SCHEMA.KEY_COLUMN_USAGE
  WHERE
    TABLE_NAME = @table_name
    AND TABLE_SCHEMA = @named_schema
`;

const TABLE_METADATA_QUERY = `
  SELECT
    TABLE_SCHEMA,
    TABLE_NAME,
    TABLE_TYPE,
    PARENT_TABLE_NAME,
    ON_DELETE_ACTION,
    SPANNER_STATE,
    INTERLEAVE_TYPE,
    ROW_DELETION_POLICY_EXPRESSION
  FROM
    INFORMATION_SCHEMA.TABLES
  WHERE
    TABLE_NAME = @table_name
    AND TABLE_SCHEMA = @named_schema
`;

const LIST_TABLE_INDEXES_QUERY =
  'SELECT INDEX_NAME, TABLE_SCHEMA, INDEX_TYPE, ' +
  'PARENT_TABLE_NAME, IS_UNIQUE, IS_NULL_FILTERED, INDEX_STATE ' +
  'FROM INFORMATION_SCHEMA.INDEXES ' +
  'WHERE TABLE_NAME = @table_id';

const LIST_TABLE_INDEX_COLUMNS_QUERY =
  'SELECT INDEX_NAME, TABLE_SCHEMA, COLUMN_NAME, ' +
  'ORDINAL_POSITION, IS_NULLABLE, SPANNER_TYPE ' +
  'FROM INFORMATION_SCHEMA.INDEX_COLUMNS ' +
  'WHERE TABLE_NAME = @table_id';

const LIST_NAMED_SCHEMAS_QUERY = `
  SELECT
    SCHEMA_NAME
  FROM
    INFORMATION_SCHEMA.SCHEMATA
  WHERE
    SCHEMA_NAME NOT IN ('', 'INFORMATION_SCHEMA', 'SPANNER_SYS')
`;

async function runWithSpannerDatabase<T>(
  args: SpannerDatabaseToolArgs,
  toolContext: Context | undefined,
  fn: (
    db: SpannerDatabaseContext,
    dialect: string | undefined,
    abortSignal: AbortSignal | undefined,
  ) => Promise<T>,
): Promise<T | SpannerToolErrorResult> {
  const abortSignal = toolContext?.abortSignal ?? args.toolContext?.abortSignal;
  try {
    throwIfSpannerAborted(abortSignal);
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
        return await fn(db, dialect, abortSignal);
      },
    );
  } catch (error: unknown) {
    if (isSpannerInvocationCancellation(error, abortSignal)) {
      throw error;
    }
    return toSpannerToolErrorResult(error);
  }
}

/**
 * Lists committed tables within a Cloud Spanner database schema.
 */
export async function listTableNames(
  args: ListTableNamesArgs,
  toolContext?: Context,
): Promise<ListTableNamesResult> {
  return runWithSpannerDatabase(
    args,
    toolContext,
    async (db, dialect, abortSignal) => {
      const isPostgres = dialect === 'POSTGRESQL';
      const namedSchema = isPostgres
        ? args.named_schema || 'public'
        : (args.named_schema ?? '');
      const rows = await db.withSnapshot(
        (snapshot) =>
          snapshot.runQuery({
            sql: isPostgres
              ? LIST_TABLES_POSTGRESQL_QUERY
              : LIST_TABLES_GOOGLESQL_QUERY,
            params: isPostgres
              ? {p1: namedSchema}
              : {named_schema: namedSchema},
            types: isPostgres ? {p1: 'string'} : {named_schema: 'string'},
            abortSignal,
          }),
        {abortSignal},
      );
      const tables = rows
        .filter(
          (row) => row.length > 0 && row[0] !== null && row[0] !== undefined,
        )
        .map((row) => String(row[0]));
      return {status: 'SUCCESS', results: tables};
    },
  );
}

/**
 * Retrieves column schema, key constraint usage, and table metadata for a
 * Cloud Spanner table.
 */
export async function getTableSchema(
  args: GetTableSchemaArgs,
  toolContext?: Context,
): Promise<GetTableSchemaResult> {
  return runWithSpannerDatabase(
    args,
    toolContext,
    async (db, dialect, abortSignal) => {
      if (dialect === 'POSTGRESQL') {
        return {status: 'ERROR', error_details: POSTGRES_UNSUPPORTED_ERROR};
      }

      const params = {
        table_name: args.table_name,
        named_schema: args.named_schema ?? '',
      };
      const types = {
        table_name: 'string',
        named_schema: 'string',
      };

      const schema: Record<string, SpannerTableColumnSchema> = {};
      const metadata: SpannerTableMetadata[] = [];

      await db.withSnapshot(
        async (snapshot) => {
          const columnRows = await snapshot.runQuery({
            sql: COLUMNS_QUERY,
            params,
            types,
            abortSignal,
          });
          for (const row of columnRows) {
            const columnName = String(row[0] ?? '');
            const columnMetadata: SpannerTableColumnSchema = {
              SPANNER_TYPE: row[2] as string,
              TABLE_SCHEMA: row[1] as string,
              ORDINAL_POSITION: row[3] as number | string,
              COLUMN_DEFAULT: (row[4] as string | null) ?? null,
              IS_NULLABLE: row[5] as string,
              IS_GENERATED: row[6] as string,
              GENERATION_EXPRESSION: (row[7] as string | null) ?? null,
              IS_STORED: (row[8] as string | null) ?? null,
            };
            Object.defineProperty(schema, columnName, {
              value: columnMetadata,
              enumerable: true,
              writable: true,
              configurable: true,
            });
          }

          const keyColumnRows = await snapshot.runQuery({
            sql: KEY_COLUMN_USAGE_QUERY,
            params,
            types,
            abortSignal,
          });
          for (const row of keyColumnRows) {
            const columnName = String(row[0] ?? '');
            if (Object.hasOwn(schema, columnName)) {
              const entry = schema[columnName];
              const keyColumnProperties: SpannerKeyColumnUsage = {
                CONSTRAINT_NAME: row[1] as string,
                ORDINAL_POSITION: row[2] as number | string,
                POSITION_IN_UNIQUE_CONSTRAINT:
                  (row[3] as number | string | null) ?? null,
              };
              (entry.KEY_COLUMN_USAGE ??= []).push(keyColumnProperties);
            }
          }

          const tableMetadataRows = await snapshot.runQuery({
            sql: TABLE_METADATA_QUERY,
            params,
            types,
            abortSignal,
          });
          for (const row of tableMetadataRows) {
            metadata.push({
              TABLE_SCHEMA: row[0] as string,
              TABLE_NAME: row[1] as string,
              TABLE_TYPE: row[2] as string,
              PARENT_TABLE_NAME: (row[3] as string | null) ?? null,
              ON_DELETE_ACTION: (row[4] as string | null) ?? null,
              SPANNER_STATE: row[5] as string,
              INTERLEAVE_TYPE: (row[6] as string | null) ?? null,
              ROW_DELETION_POLICY_EXPRESSION: (row[7] as string | null) ?? null,
            });
          }
        },
        {abortSignal},
      );

      return {
        status: 'SUCCESS',
        results: serializeOrInspect({schema, metadata}),
      };
    },
  );
}

/**
 * Retrieves index metadata for a Cloud Spanner table.
 */
export async function listTableIndexes(
  args: ListTableIndexesArgs,
  toolContext?: Context,
): Promise<ListTableIndexesResult> {
  return runWithSpannerDatabase(
    args,
    toolContext,
    async (db, dialect, abortSignal) => {
      if (dialect === 'POSTGRESQL') {
        return {status: 'ERROR', error_details: POSTGRES_UNSUPPORTED_ERROR};
      }

      const rows = await db.withSnapshot(
        (snapshot) =>
          snapshot.runQuery({
            sql: LIST_TABLE_INDEXES_QUERY,
            params: {table_id: args.table_id},
            types: {table_id: 'string'},
            abortSignal,
          }),
        {abortSignal},
      );

      const indexes = rows.map((row) =>
        serializeOrInspect({
          INDEX_NAME: row[0] as string,
          TABLE_SCHEMA: row[1] as string,
          INDEX_TYPE: row[2] as string,
          PARENT_TABLE_NAME: (row[3] as string | null) ?? null,
          IS_UNIQUE: row[4] as boolean,
          IS_NULL_FILTERED: row[5] as boolean,
          INDEX_STATE: (row[6] as string | null) ?? null,
        }),
      );
      return {status: 'SUCCESS', results: indexes};
    },
  );
}

/**
 * Retrieves index column metadata for each index of a Cloud Spanner table.
 */
export async function listTableIndexColumns(
  args: ListTableIndexColumnsArgs,
  toolContext?: Context,
): Promise<ListTableIndexColumnsResult> {
  return runWithSpannerDatabase(
    args,
    toolContext,
    async (db, dialect, abortSignal) => {
      if (dialect === 'POSTGRESQL') {
        return {status: 'ERROR', error_details: POSTGRES_UNSUPPORTED_ERROR};
      }

      const rows = await db.withSnapshot(
        (snapshot) =>
          snapshot.runQuery({
            sql: LIST_TABLE_INDEX_COLUMNS_QUERY,
            params: {table_id: args.table_id},
            types: {table_id: 'string'},
            abortSignal,
          }),
        {abortSignal},
      );

      const indexColumns = rows.map((row) =>
        serializeOrInspect({
          INDEX_NAME: row[0] as string,
          TABLE_SCHEMA: row[1] as string,
          COLUMN_NAME: row[2] as string,
          ORDINAL_POSITION: row[3] as number | string,
          IS_NULLABLE: row[4] as string,
          SPANNER_TYPE: row[5] as string,
        }),
      );
      return {status: 'SUCCESS', results: indexColumns};
    },
  );
}

/**
 * Lists user-defined named schemas in a Cloud Spanner database.
 */
export async function listNamedSchemas(
  args: ListNamedSchemasArgs,
  toolContext?: Context,
): Promise<ListNamedSchemasResult> {
  return runWithSpannerDatabase(
    args,
    toolContext,
    async (db, dialect, abortSignal) => {
      if (dialect === 'POSTGRESQL') {
        return {status: 'ERROR', error_details: POSTGRES_UNSUPPORTED_ERROR};
      }

      const rows = await db.withSnapshot(
        (snapshot) =>
          snapshot.runQuery({
            sql: LIST_NAMED_SCHEMAS_QUERY,
            abortSignal,
          }),
        {abortSignal},
      );

      const namedSchemas = rows
        .filter(
          (row) => row.length > 0 && row[0] !== null && row[0] !== undefined,
        )
        .map((row) => String(row[0]));
      return {status: 'SUCCESS', results: namedSchemas};
    },
  );
}
