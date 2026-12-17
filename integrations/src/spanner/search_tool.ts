/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import type {Context, GoogleCredentials} from '@google/adk';
import {
  assertSafeGcpLocation,
  assertSafeGcpProjectId,
} from '@google/adk/internal';
import {type EmbedContentConfig, GoogleGenAI} from '@google/genai';
import {inspect} from 'node:util';
import {z} from 'zod';

import {
  type SpannerDatabaseContext,
  type SpannerQueryParameterType,
  getSpannerClient,
} from './client.js';
import {
  type SpannerToolErrorResult,
  isSpannerInvocationCancellation,
  raceWithSpannerAbort,
  throwIfSpannerAborted,
  toSpannerToolErrorResult,
} from './tool_error.js';
import {serializeOrInspect} from './tool_utils.js';

const DISTANCE_TYPES = ['COSINE', 'EUCLIDEAN', 'DOT_PRODUCT'] as const;
const EXACT_NEAREST_NEIGHBORS = 'EXACT_NEAREST_NEIGHBORS';
const APPROXIMATE_NEAREST_NEIGHBORS = 'APPROXIMATE_NEAREST_NEIGHBORS';
const NEAREST_NEIGHBORS_ALGORITHMS = [
  EXACT_NEAREST_NEIGHBORS,
  APPROXIMATE_NEAREST_NEIGHBORS,
] as const;

/**
 * Supported distance metrics for {@link similaritySearch}.
 */
export type SimilaritySearchDistanceType = (typeof DISTANCE_TYPES)[number];

/**
 * Supported nearest-neighbors algorithms for {@link similaritySearch}.
 */
export type SimilaritySearchNearestNeighborsAlgorithm =
  (typeof NEAREST_NEIGHBORS_ALGORITHMS)[number];

/**
 * Embedding configuration for {@link similaritySearch}. Exactly one of
 * `vertex_ai_embedding_model_name`, `spanner_googlesql_embedding_model_name`,
 * or `spanner_postgresql_vertex_ai_embedding_model_endpoint` must be provided.
 */
export interface SimilaritySearchEmbeddingOptions {
  /**
   * Public embedding model name for client-side `@google/genai` calls (for
   * example `'text-embedding-005'` or
   * `'publishers/google/models/text-embedding-005'` for Vertex AI, or
   * `'models/text-embedding-005'` for the Gemini Developer API), supported for
   * both GoogleSQL and PostgreSQL dialects.
   */
  vertex_ai_embedding_model_name?: string;

  /**
   * Registered Spanner GoogleSQL embedding model name created via `CREATE MODEL`,
   * supported only for the GoogleSQL dialect.
   */
  spanner_googlesql_embedding_model_name?: string;

  /**
   * Fully qualified Vertex AI embedding model endpoint in the format
   * `projects/$project/locations/$location/publishers/google/models/$model`,
   * supported only for the PostgreSQL dialect.
   */
  spanner_postgresql_vertex_ai_embedding_model_endpoint?: string;

  /**
   * Optional positive integer output dimensionality for embeddings. Not
   * supported with `spanner_googlesql_embedding_model_name`.
   */
  output_dimensionality?: number;
}

/**
 * Search tuning options for {@link similaritySearch}.
 */
export interface SimilaritySearchOptions {
  /**
   * Maximum number of similar results to return. Must be a positive integer;
   * defaults to `4`.
   */
  top_k?: number;

  /**
   * Distance metric used to rank similarity. Defaults to `'COSINE'`.
   * `'COSINE'` and `'EUCLIDEAN'` sort ascending; `'DOT_PRODUCT'` sorts
   * descending because larger inner products indicate higher similarity.
   */
  distance_type?: SimilaritySearchDistanceType;

  /**
   * Nearest-neighbors search algorithm. Defaults to `'EXACT_NEAREST_NEIGHBORS'`.
   */
  nearest_neighbors_algorithm?: SimilaritySearchNearestNeighborsAlgorithm;

  /**
   * Number of vector index leaves to search when `nearest_neighbors_algorithm`
   * is `'APPROXIMATE_NEAREST_NEIGHBORS'`. Must be a positive integer; defaults
   * to `1000`.
   */
  num_leaves_to_search?: number;
}

/**
 * Arguments accepted by {@link similaritySearch}.
 */
export interface SimilaritySearchArgs {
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
   * Cloud Spanner table name used for vector similarity search.
   */
  table_name: string;

  /**
   * Text query to embed and search against `embedding_column_to_search`.
   */
  query: string;

  /**
   * Name of the column containing the document embeddings to search.
   */
  embedding_column_to_search: string;

  /**
   * Table columns to return alongside the computed `distance` column.
   */
  columns: readonly string[];

  /**
   * Embedding configuration specifying exactly one embedding model or
   * endpoint.
   */
  embedding_options: SimilaritySearchEmbeddingOptions;

  /**
   * Optional SQL `WHERE` filter expression restricted to allowlisted
   * comparisons, `IN`, `BETWEEN`, `AND`/`OR`, and up to two levels of
   * parentheses.
   */
  additional_filter?: string;

  /**
   * Optional similarity search parameters.
   */
  search_options?: SimilaritySearchOptions;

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
 * Successful similarity search result returned by {@link similaritySearch}.
 */
export interface SimilaritySearchSuccessResult {
  status: 'SUCCESS';
  rows: Array<unknown[] | string>;
}

/**
 * Result returned by {@link similaritySearch}.
 */
export type SimilaritySearchResult =
  SimilaritySearchSuccessResult | SpannerToolErrorResult;

/**
 * Zod parameter schema for {@link similaritySearch}.
 *
 * Integer options (`output_dimensionality`, `top_k`, and
 * `num_leaves_to_search`) require JSON integers when invoked through
 * `GoogleTool` so generated Gemini tool schemas declare `Type.INTEGER`. Direct
 * calls to {@link similaritySearch} also accept base-10 integer strings via
 * `parseOptionalIntOption`.
 */
export const similaritySearchParameters = z.object({
  project_id: z
    .string()
    .describe('The GCP project id in which the spanner database resides.'),
  instance_id: z.string().describe('The instance id of the spanner database.'),
  database_id: z.string().describe('The database id of the spanner database.'),
  table_name: z
    .string()
    .describe('The name of the table used for vector search.'),
  query: z
    .string()
    .describe(
      'The user query for which the tool will find the top similar content. ' +
        'The query will be embedded and used for vector search.',
    ),
  embedding_column_to_search: z
    .string()
    .describe(
      'The name of the column that contains the embeddings of the documents. ' +
        'The tool will do similarity search on this column.',
    ),
  columns: z
    .array(z.string())
    .describe(
      'An array of column names representing the additional columns to return in the search results.',
    ),
  embedding_options: z
    .object({
      vertex_ai_embedding_model_name: z
        .string()
        .optional()
        .describe(
          'Public Vertex AI embedding model name (for example "text-embedding-005"), supported for both GoogleSQL and PostgreSQL dialects.',
        ),
      spanner_googlesql_embedding_model_name: z
        .string()
        .optional()
        .describe(
          'Name of an embedding model registered in a GoogleSQL Spanner database via CREATE MODEL, used with ML.PREDICT.',
        ),
      spanner_postgresql_vertex_ai_embedding_model_endpoint: z
        .string()
        .optional()
        .describe(
          'Fully qualified Vertex AI embedding model endpoint for a PostgreSQL Spanner database in the format projects/$project/locations/$location/publishers/google/models/$model, used with spanner.ML_PREDICT_ROW.',
        ),
      output_dimensionality: z
        .number()
        .int()
        .optional()
        .describe(
          'Optional positive integer output dimensionality for the embedding vector. Not supported with spanner_googlesql_embedding_model_name.',
        ),
    })
    .describe(
      'Options for the embedding service. Exactly one of vertex_ai_embedding_model_name, spanner_googlesql_embedding_model_name, or spanner_postgresql_vertex_ai_embedding_model_endpoint must be specified.',
    ),
  additional_filter: z
    .string()
    .optional()
    .describe(
      'Optional SQL WHERE filter using simple comparisons (=, !=, <, >, <=, >=, LIKE, IS, IS NOT), IN/NOT IN, BETWEEN ... AND ..., boolean columns, AND/OR, and up to 2 levels of parentheses.',
    ),
  search_options: z
    .object({
      top_k: z
        .number()
        .int()
        .optional()
        .describe(
          'Number of most similar results to return. Must be a positive integer; defaults to 4.',
        ),
      distance_type: z
        .enum(DISTANCE_TYPES)
        .optional()
        .describe(
          'Distance metric used for similarity search: COSINE (default), EUCLIDEAN, or DOT_PRODUCT.',
        ),
      nearest_neighbors_algorithm: z
        .enum(NEAREST_NEIGHBORS_ALGORITHMS)
        .optional()
        .describe(
          'Nearest neighbors algorithm: EXACT_NEAREST_NEIGHBORS (default) or APPROXIMATE_NEAREST_NEIGHBORS (GoogleSQL only).',
        ),
      num_leaves_to_search: z
        .number()
        .int()
        .optional()
        .describe(
          'Number of vector index leaves to search when nearest_neighbors_algorithm is APPROXIMATE_NEAREST_NEIGHBORS. Must be a positive integer; defaults to 1000.',
        ),
    })
    .optional()
    .describe('Optional similarity search configuration.'),
});

const VERTEX_AI_EMBEDDING_MODEL_NAME = 'vertex_ai_embedding_model_name';
const SPANNER_GSQL_EMBEDDING_MODEL_NAME =
  'spanner_googlesql_embedding_model_name';
const SPANNER_PG_VERTEX_AI_EMBEDDING_MODEL_ENDPOINT =
  'spanner_postgresql_vertex_ai_embedding_model_endpoint';
const OUTPUT_DIMENSIONALITY = 'output_dimensionality';

const TOP_K = 'top_k';
const DISTANCE_TYPE = 'distance_type';
const NEAREST_NEIGHBORS_ALGORITHM = 'nearest_neighbors_algorithm';
const NUM_LEAVES_TO_SEARCH = 'num_leaves_to_search';

const DEFAULT_TOP_K = 4;
const DEFAULT_DISTANCE_TYPE: SimilaritySearchDistanceType = 'COSINE';
const DEFAULT_NEAREST_NEIGHBORS_ALGORITHM: SimilaritySearchNearestNeighborsAlgorithm =
  EXACT_NEAREST_NEIGHBORS;
const DEFAULT_NUM_LEAVES_TO_SEARCH = 1000;

const DISTANCE_ALIAS = 'distance';
const GOOGLESQL_PARAMETER_TEXT_QUERY = 'query';
const POSTGRESQL_PARAMETER_TEXT_QUERY = '1';
const GOOGLESQL_PARAMETER_QUERY_EMBEDDING = 'embedding';
const POSTGRESQL_PARAMETER_QUERY_EMBEDDING = '1';

type SupportedSpannerSearchDialect = 'GOOGLE_STANDARD_SQL' | 'POSTGRESQL';

const INTEGER_STRING_RE = /^[+-]?\d+$/;
const VERTEX_AI_EMBEDDING_MODEL_NAME_RE =
  /^(?:(?:publishers\/[A-Za-z0-9_-]+\/)?models\/)?[A-Za-z0-9][A-Za-z0-9._-]*$/;
const POSTGRES_VERTEX_ENDPOINT_RE =
  /^projects\/([^/]+)\/locations\/([^/]+)\/publishers\/google\/models\/([A-Za-z0-9][A-Za-z0-9._-]*(?:@[A-Za-z0-9][A-Za-z0-9._-]*)?)$/;

const UNQUOTED_IDENTIFIER_PART_PATTERN = '[A-Za-z_][A-Za-z0-9_]*';
const BACKTICK_IDENTIFIER_PART_PATTERN = '`[^`\\\\]+`';
const DOUBLE_QUOTE_IDENTIFIER_PART_PATTERN = '"[^"\\\\]+"';

function buildIdentifierPattern(partPattern: string): string {
  return `(?:${partPattern}(?:\\.${partPattern})*)`;
}

const IDENTIFIER_PATTERN = buildIdentifierPattern(
  `(?:${UNQUOTED_IDENTIFIER_PART_PATTERN}|${BACKTICK_IDENTIFIER_PART_PATTERN}|${DOUBLE_QUOTE_IDENTIFIER_PART_PATTERN})`,
);
const GOOGLESQL_IDENTIFIER_PATTERN = buildIdentifierPattern(
  `(?:${UNQUOTED_IDENTIFIER_PART_PATTERN}|${BACKTICK_IDENTIFIER_PART_PATTERN})`,
);
const POSTGRESQL_IDENTIFIER_PATTERN = buildIdentifierPattern(
  `(?:${UNQUOTED_IDENTIFIER_PART_PATTERN}|${DOUBLE_QUOTE_IDENTIFIER_PART_PATTERN})`,
);

const SAFE_IDENTIFIER_RE = new RegExp(`^${IDENTIFIER_PATTERN}$`);
const GOOGLESQL_SAFE_IDENTIFIER_RE = new RegExp(
  `^${GOOGLESQL_IDENTIFIER_PATTERN}$`,
);
const POSTGRESQL_SAFE_IDENTIFIER_RE = new RegExp(
  `^${POSTGRESQL_IDENTIFIER_PATTERN}$`,
);

const ALLOWED_OPERATORS =
  '(?:=|!=|<=|>=|<|>|(?:\\bLIKE\\b|\\bIS\\s+NOT\\b|\\bIS\\b))';
const ALLOWED_VALUES =
  "(?:[+-]?\\d+(?:\\.\\d+)?|'[^'\\\\]*'|(?:\\bTRUE\\b|\\bFALSE\\b|\\bNULL\\b))";
const IN_OPERATOR = '(?:\\bNOT\\s+IN\\b|\\bIN\\b)';
const IN_VALUES = `\\(\\s*${ALLOWED_VALUES}(?:\\s*,\\s*${ALLOWED_VALUES})*\\s*\\)`;
const BETWEEN_OPERATOR = '(?:\\bBETWEEN\\b)';
const BETWEEN_VALUE = `${ALLOWED_VALUES}\\s+\\bAND\\b\\s+${ALLOWED_VALUES}`;
const LOGIC_OP = '\\s+(?:\\bAND\\b|\\bOR\\b)\\s+';

function buildSafeFilterRegex(identifierPattern: string): RegExp {
  // Factor out the leading identifier so the filter regex avoids redundant scans
  // across operator branches while keeping case-insensitive flag compilation ES2018+-safe.
  const baseCond = `(?:${identifierPattern}(?:\\s*${ALLOWED_OPERATORS}\\s*${ALLOWED_VALUES}|\\s*${IN_OPERATOR}\\s*${IN_VALUES}|\\s*${BETWEEN_OPERATOR}\\s*${BETWEEN_VALUE})?|1\\s*=\\s*1)`;
  const block0 = `${baseCond}(?:${LOGIC_OP}${baseCond})*`;
  const cond1 = `(?:${baseCond}|\\(\\s*${block0}\\s*\\))`;
  const block1 = `${cond1}(?:${LOGIC_OP}${cond1})*`;
  const cond2 = `(?:${baseCond}|\\(\\s*${block1}\\s*\\))`;
  return new RegExp(`^\\s*${cond2}(?:${LOGIC_OP}${cond2})*\\s*$`, 'i');
}

const SAFE_FILTER_RE = buildSafeFilterRegex(IDENTIFIER_PATTERN);
const GOOGLESQL_SAFE_FILTER_RE = buildSafeFilterRegex(
  GOOGLESQL_IDENTIFIER_PATTERN,
);
const POSTGRESQL_SAFE_FILTER_RE = buildSafeFilterRegex(
  POSTGRESQL_IDENTIFIER_PATTERN,
);

const POSTGRESQL_DISTANCE_FUNCTIONS: Record<
  SimilaritySearchDistanceType,
  string
> = {
  COSINE: 'spanner.cosine_distance',
  EUCLIDEAN: 'spanner.euclidean_distance',
  DOT_PRODUCT: 'spanner.dot_product',
};

const GOOGLESQL_KNN_DISTANCE_FUNCTIONS: Record<
  SimilaritySearchDistanceType,
  string
> = {
  COSINE: 'COSINE_DISTANCE',
  EUCLIDEAN: 'EUCLIDEAN_DISTANCE',
  DOT_PRODUCT: 'DOT_PRODUCT',
};

const GOOGLESQL_ANN_DISTANCE_FUNCTIONS: Record<
  SimilaritySearchDistanceType,
  string
> = {
  COSINE: 'APPROX_COSINE_DISTANCE',
  EUCLIDEAN: 'APPROX_EUCLIDEAN_DISTANCE',
  DOT_PRODUCT: 'APPROX_DOT_PRODUCT',
};

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return false;
  }
  const proto = Object.getPrototypeOf(value);
  return proto === null || proto === Object.prototype;
}

function formatErrorValue(value: unknown): string {
  if (typeof value === 'string') {
    return `'${value}'`;
  }
  if (
    typeof value === 'number' ||
    typeof value === 'boolean' ||
    value === null ||
    value === undefined
  ) {
    return String(value);
  }
  try {
    return JSON.stringify(value) ?? inspect(value, {depth: 2});
  } catch {
    return inspect(value, {depth: 2});
  }
}

function isSimilaritySearchDistanceType(
  value: string,
): value is SimilaritySearchDistanceType {
  return (DISTANCE_TYPES as readonly string[]).includes(value);
}

function isNearestNeighborsAlgorithm(
  value: string,
): value is SimilaritySearchNearestNeighborsAlgorithm {
  return (NEAREST_NEIGHBORS_ALGORITHMS as readonly string[]).includes(value);
}

function getIdentifierValidationRule(dialect?: SupportedSpannerSearchDialect): {
  regex: RegExp;
  quoteHint: string;
} {
  if (dialect === 'GOOGLE_STANDARD_SQL') {
    return {
      regex: GOOGLESQL_SAFE_IDENTIFIER_RE,
      quoteHint: 'be quoted with backticks for GoogleSQL',
    };
  }
  if (dialect === 'POSTGRESQL') {
    return {
      regex: POSTGRESQL_SAFE_IDENTIFIER_RE,
      quoteHint: 'be quoted with double quotes for PostgreSQL',
    };
  }
  return {
    regex: SAFE_IDENTIFIER_RE,
    quoteHint: 'be quoted with backticks or double quotes',
  };
}

function getFilterValidationRegex(
  dialect?: SupportedSpannerSearchDialect,
): RegExp {
  if (dialect === 'GOOGLE_STANDARD_SQL') {
    return GOOGLESQL_SAFE_FILTER_RE;
  }
  if (dialect === 'POSTGRESQL') {
    return POSTGRESQL_SAFE_FILTER_RE;
  }
  return SAFE_FILTER_RE;
}

/**
 * Validates that a SQL identifier contains only safe unquoted or
 * dialect-appropriate quoted schema-qualified parts.
 *
 * @internal Not re-exported from the package barrel.
 */
export function validateIdentifier(
  value: string,
  paramName: string,
  dialect?: SupportedSpannerSearchDialect,
): string {
  const {regex, quoteHint} = getIdentifierValidationRule(dialect);
  if (typeof value !== 'string') {
    throw new Error(
      `Invalid SQL identifier for ${paramName}: ${formatErrorValue(value)}. ` +
        'Identifiers must contain only alphanumeric characters, underscores, ' +
        `and dots, or ${quoteHint}.`,
    );
  }
  const trimmed = value.trim();
  if (!trimmed || !regex.test(trimmed)) {
    throw new Error(
      `Invalid SQL identifier for ${paramName}: ${formatErrorValue(value)}. ` +
        'Identifiers must contain only alphanumeric characters, underscores, ' +
        `and dots, or ${quoteHint}.`,
    );
  }
  return trimmed;
}

/**
 * Validates each column name in a list as a safe SQL identifier.
 *
 * @internal Not re-exported from the package barrel.
 */
export function validateColumnList(
  columns: readonly string[],
  paramName: string,
  dialect?: SupportedSpannerSearchDialect,
): string[] {
  if (!Array.isArray(columns)) {
    throw new TypeError(`${paramName} must be an array of SQL identifiers.`);
  }
  return columns.map((column) =>
    validateIdentifier(column, paramName, dialect),
  );
}

/**
 * Validates that `additional_filter` matches the allowlisted SQL filter
 * grammar, or returns `undefined` when omitted.
 *
 * @internal Not re-exported from the package barrel.
 */
export function validateAdditionalFilter(
  filterValue: string | undefined,
  dialect?: SupportedSpannerSearchDialect,
): string | undefined {
  if (filterValue === undefined) {
    return undefined;
  }
  const filterRegex = getFilterValidationRegex(dialect);
  if (typeof filterValue !== 'string' || !filterRegex.test(filterValue)) {
    throw new Error(
      'additional_filter contains unsafe or unsupported patterns: ' +
        `${formatErrorValue(filterValue)}. Only simple filters using =, !=, <=, >=, <, >, ` +
        'LIKE, IS, IS NOT, IN, BETWEEN joined by AND or OR (with up to 2 ' +
        'levels of nested parentheses) are allowed.',
    );
  }
  return filterValue;
}

/**
 * Validates that a PostgreSQL Vertex AI embedding endpoint follows the
 * `projects/$project/locations/$location/publishers/google/models/$model`
 * resource format, validates project and location segments, supports `@`
 * versioned model suffixes, and rejects `.` or `..` traversal segments.
 *
 * @internal Not re-exported from the package barrel.
 */
export function validatePostgresVertexEndpoint(endpoint: string): string {
  if (typeof endpoint !== 'string') {
    throw new Error(
      `Invalid Vertex AI endpoint format: ${formatErrorValue(endpoint)}. ` +
        'Expected format: projects/$project/locations/$location/publishers/google/models/$model',
    );
  }
  const trimmed = endpoint.trim();
  const match = POSTGRES_VERTEX_ENDPOINT_RE.exec(trimmed);
  if (!match) {
    throw new Error(
      `Invalid Vertex AI endpoint format: ${formatErrorValue(endpoint)}. ` +
        'Expected format: projects/$project/locations/$location/publishers/google/models/$model',
    );
  }
  const [, projectSegment, locationSegment, modelSegment] = match;
  if (modelSegment.includes('..')) {
    throw new Error(
      `Invalid Vertex AI endpoint format: ${formatErrorValue(endpoint)}. ` +
        'Model segment cannot contain "..".',
    );
  }
  try {
    assertSafeGcpProjectId(projectSegment, 'project');
    assertSafeGcpLocation(locationSegment, 'location');
  } catch (error: unknown) {
    const detail = toSpannerToolErrorResult(error).error_details;
    throw new Error(
      `Invalid Vertex AI endpoint format: ${formatErrorValue(endpoint)}. ${detail}`,
      {cause: error},
    );
  }
  return trimmed;
}

/**
 * Validates that a Vertex AI embedding model name is a safe public model
 * identifier without `projects/` routing, URL metacharacters, or `..`
 * traversal segments.
 *
 * @internal Not re-exported from the package barrel.
 */
export function validateVertexAiEmbeddingModelName(modelName: string): string {
  if (typeof modelName !== 'string') {
    throw new Error(
      `Invalid Vertex AI embedding model name: ${formatErrorValue(modelName)}. ` +
        'Expected a model ID such as "text-embedding-005", "models/<id>", or ' +
        '"publishers/<publisher>/models/<id>".',
    );
  }
  const trimmed = modelName.trim();
  if (
    !trimmed ||
    trimmed.includes('..') ||
    !VERTEX_AI_EMBEDDING_MODEL_NAME_RE.test(trimmed)
  ) {
    throw new Error(
      `Invalid Vertex AI embedding model name: ${formatErrorValue(modelName)}. ` +
        'Expected a model ID such as "text-embedding-005", "models/<id>", or ' +
        '"publishers/<publisher>/models/<id>".',
    );
  }
  return trimmed;
}

/**
 * Safely reads an optional string option from a plain options object.
 *
 * @internal Not re-exported from the package barrel.
 */
export function parseOptionalStringOption(
  options: unknown,
  key: string,
): string | undefined {
  if (options === undefined) {
    return undefined;
  }
  if (!isPlainObject(options)) {
    throw new TypeError(`Options object for '${key}' must be a plain object.`);
  }
  if (!Object.hasOwn(options, key)) {
    return undefined;
  }
  const value = options[key];
  if (value === undefined) {
    return undefined;
  }
  if (typeof value !== 'string') {
    throw new Error(
      `Option '${key}' must be a string, got ${formatErrorValue(value)}.`,
    );
  }
  return value;
}

/**
 * Safely reads a positive integer option from a plain options object,
 * accepting safe integer numbers and base-10 integer strings for direct
 * callers (calls through `GoogleTool` validate against
 * `similaritySearchParameters`, which requires JSON integers).
 *
 * @internal Not re-exported from the package barrel.
 */
export function parseOptionalIntOption(
  options: unknown,
  key: string,
): number | undefined {
  if (options === undefined) {
    return undefined;
  }
  if (!isPlainObject(options)) {
    throw new TypeError(`Options object for '${key}' must be a plain object.`);
  }
  if (!Object.hasOwn(options, key)) {
    return undefined;
  }
  const value = options[key];
  if (value === undefined) {
    return undefined;
  }

  let parsed: number;
  if (typeof value === 'number') {
    if (!Number.isSafeInteger(value)) {
      throw new Error(
        `Option '${key}' must be an integer, got ${formatErrorValue(value)}.`,
      );
    }
    parsed = value;
  } else if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!INTEGER_STRING_RE.test(trimmed)) {
      throw new Error(
        `Option '${key}' must be an integer, got ${formatErrorValue(value)}.`,
      );
    }
    parsed = Number(trimmed);
    if (!Number.isSafeInteger(parsed)) {
      throw new Error(
        `Option '${key}' must be an integer, got ${formatErrorValue(value)}.`,
      );
    }
  } else {
    throw new Error(
      `Option '${key}' must be an integer, got ${formatErrorValue(value)}.`,
    );
  }

  if (parsed <= 0) {
    throw new RangeError(
      `Option '${key}' must be a positive integer, got ${formatErrorValue(value)}.`,
    );
  }

  return parsed;
}

/**
 * Options for {@link generateSqlForEmbedding}.
 *
 * @internal Not re-exported from the package barrel.
 */
export interface GenerateSqlForEmbeddingOptions {
  dialect: 'GOOGLE_STANDARD_SQL' | 'POSTGRESQL';
  spannerGooglesqlEmbeddingModelName?: string;
  spannerPostgresqlVertexAiEmbeddingModelEndpoint?: string;
  outputDimensionality?: number;
}

/**
 * Generates SQL to compute a query embedding inside Spanner.
 *
 * @internal Not re-exported from the package barrel.
 */
export function generateSqlForEmbedding(
  options: GenerateSqlForEmbeddingOptions,
): string {
  if (options.dialect === 'POSTGRESQL') {
    if (options.spannerPostgresqlVertexAiEmbeddingModelEndpoint === undefined) {
      throw new Error('A PostgreSQL embedding model endpoint is required.');
    }
    const endpoint = validatePostgresVertexEndpoint(
      options.spannerPostgresqlVertexAiEmbeddingModelEndpoint,
    );
    const instancesJson = [
      "      'instances',",
      '      JSONB_BUILD_ARRAY(',
      '          JSONB_BUILD_OBJECT(',
      "              'content',",
      `              $${POSTGRESQL_PARAMETER_TEXT_QUERY}::TEXT`,
      '          )',
      '      )',
    ].join('\n');
    const parts = [instancesJson];
    if (options.outputDimensionality !== undefined) {
      if (
        !Number.isSafeInteger(options.outputDimensionality) ||
        options.outputDimensionality <= 0
      ) {
        throw new RangeError(
          `Option '${OUTPUT_DIMENSIONALITY}' must be a positive integer, got ${formatErrorValue(options.outputDimensionality)}.`,
        );
      }
      parts.push(
        [
          "      'parameters',",
          '      JSONB_BUILD_OBJECT(',
          "          'outputDimensionality',",
          `          ${options.outputDimensionality}`,
          '      )',
        ].join('\n'),
      );
    }
    return `
      SELECT spanner.FLOAT32_ARRAY(
          spanner.ML_PREDICT_ROW(
              '${endpoint}',
              JSONB_BUILD_OBJECT(
${parts.join(',\n')}
              )
          ) -> 'predictions' -> 0 -> 'embeddings' -> 'values'
      )
    `;
  }

  if (options.spannerGooglesqlEmbeddingModelName === undefined) {
    throw new Error('A GoogleSQL embedding model name is required.');
  }
  const modelName = validateIdentifier(
    options.spannerGooglesqlEmbeddingModelName,
    SPANNER_GSQL_EMBEDDING_MODEL_NAME,
    'GOOGLE_STANDARD_SQL',
  );
  return `
    SELECT embeddings.values
    FROM ML.PREDICT(
      MODEL ${modelName},
      (SELECT CAST(@${GOOGLESQL_PARAMETER_TEXT_QUERY} AS STRING) as content)
    )
  `;
}

function getDistanceOrderClause(
  distanceType: SimilaritySearchDistanceType,
): string {
  // Cloud Spanner's DOT_PRODUCT, APPROX_DOT_PRODUCT, and spanner.dot_product
  // return the positive inner product where larger values indicate higher
  // similarity, and ANN vector indexes require DESC for APPROX_DOT_PRODUCT.
  return distanceType === 'DOT_PRODUCT'
    ? `ORDER BY ${DISTANCE_ALIAS} DESC`
    : `ORDER BY ${DISTANCE_ALIAS}`;
}

/**
 * Options for {@link generateSqlForKnn}.
 *
 * @internal Not re-exported from the package barrel.
 */
export interface GenerateSqlForKnnOptions {
  dialect: 'GOOGLE_STANDARD_SQL' | 'POSTGRESQL';
  tableName: string;
  embeddingColumnToSearch: string;
  columns: readonly string[];
  additionalFilter?: string;
  distanceType: SimilaritySearchDistanceType;
  topK: number;
}

/**
 * Generates SQL for exact k-nearest-neighbors vector search.
 *
 * @internal Not re-exported from the package barrel.
 */
export function generateSqlForKnn(options: GenerateSqlForKnnOptions): string {
  if (!Number.isSafeInteger(options.topK) || options.topK <= 0) {
    throw new RangeError(
      `Option '${TOP_K}' must be a positive integer, got ${formatErrorValue(options.topK)}.`,
    );
  }
  if (!isSimilaritySearchDistanceType(options.distanceType)) {
    throw new Error(
      `Unsupported search_options['${DISTANCE_TYPE}']: ${formatErrorValue(options.distanceType)}. ` +
        `Expected one of: ${DISTANCE_TYPES.join(', ')}.`,
    );
  }
  const tableName = validateIdentifier(
    options.tableName,
    'table_name',
    options.dialect,
  );
  const embeddingColumnToSearch = validateIdentifier(
    options.embeddingColumnToSearch,
    'embedding_column_to_search',
    options.dialect,
  );
  const columns = validateColumnList(
    options.columns,
    'columns',
    options.dialect,
  );
  const additionalFilter = validateAdditionalFilter(
    options.additionalFilter,
    options.dialect,
  );

  const isPostgres = options.dialect === 'POSTGRESQL';
  const distanceFunction = isPostgres
    ? POSTGRESQL_DISTANCE_FUNCTIONS[options.distanceType]
    : GOOGLESQL_KNN_DISTANCE_FUNCTIONS[options.distanceType];
  const embeddingParameter = isPostgres
    ? `$${POSTGRESQL_PARAMETER_QUERY_EMBEDDING}`
    : `@${GOOGLESQL_PARAMETER_QUERY_EMBEDDING}`;

  const selectedColumns = [
    ...columns,
    `${distanceFunction}(
      ${embeddingColumnToSearch},
      ${embeddingParameter}) AS ${DISTANCE_ALIAS}`,
  ];
  const whereClause = additionalFilter ?? '1=1';

  return `
    SELECT ${selectedColumns.join(', ')}
    FROM ${tableName}
    WHERE ${whereClause}
    ${getDistanceOrderClause(options.distanceType)}
    LIMIT ${options.topK}
  `;
}

/**
 * Options for {@link generateSqlForAnn}.
 *
 * @internal Not re-exported from the package barrel.
 */
export interface GenerateSqlForAnnOptions {
  dialect: 'GOOGLE_STANDARD_SQL' | 'POSTGRESQL';
  tableName: string;
  embeddingColumnToSearch: string;
  columns: readonly string[];
  additionalFilter?: string;
  distanceType: SimilaritySearchDistanceType;
  topK: number;
  numLeavesToSearch: number;
}

/**
 * Generates SQL for approximate nearest-neighbors vector search.
 *
 * @internal Not re-exported from the package barrel.
 */
export function generateSqlForAnn(options: GenerateSqlForAnnOptions): string {
  if (options.dialect === 'POSTGRESQL') {
    throw new Error(
      `${APPROXIMATE_NEAREST_NEIGHBORS} is not supported for PostgreSQL dialect.`,
    );
  }
  if (!Number.isSafeInteger(options.topK) || options.topK <= 0) {
    throw new RangeError(
      `Option '${TOP_K}' must be a positive integer, got ${formatErrorValue(options.topK)}.`,
    );
  }
  if (
    !Number.isSafeInteger(options.numLeavesToSearch) ||
    options.numLeavesToSearch <= 0
  ) {
    throw new RangeError(
      `Option '${NUM_LEAVES_TO_SEARCH}' must be a positive integer, got ${formatErrorValue(options.numLeavesToSearch)}.`,
    );
  }
  if (!isSimilaritySearchDistanceType(options.distanceType)) {
    throw new Error(
      `Unsupported search_options['${DISTANCE_TYPE}']: ${formatErrorValue(options.distanceType)}. ` +
        `Expected one of: ${DISTANCE_TYPES.join(', ')}.`,
    );
  }
  const tableName = validateIdentifier(
    options.tableName,
    'table_name',
    options.dialect,
  );
  const embeddingColumnToSearch = validateIdentifier(
    options.embeddingColumnToSearch,
    'embedding_column_to_search',
    options.dialect,
  );
  const columns = validateColumnList(
    options.columns,
    'columns',
    options.dialect,
  );
  const additionalFilter = validateAdditionalFilter(
    options.additionalFilter,
    options.dialect,
  );

  const distanceFunction =
    GOOGLESQL_ANN_DISTANCE_FUNCTIONS[options.distanceType];
  const selectedColumns = [
    ...columns,
    `${distanceFunction}(
      ${embeddingColumnToSearch},
      @${GOOGLESQL_PARAMETER_QUERY_EMBEDDING},
      options => JSON '{"num_leaves_to_search": ${options.numLeavesToSearch}}'
    ) AS ${DISTANCE_ALIAS}`,
  ];

  // Parenthesize additionalFilter so OR clauses cannot bypass IS NOT NULL.
  const queryFilter =
    additionalFilter !== undefined
      ? `${embeddingColumnToSearch} IS NOT NULL AND (${additionalFilter})`
      : `${embeddingColumnToSearch} IS NOT NULL`;

  return `
    SELECT ${selectedColumns.join(', ')}
    FROM ${tableName}
    WHERE ${queryFilter}
    ${getDistanceOrderClause(options.distanceType)}
    LIMIT ${options.topK}
  `;
}

function assertValidNumericVector(
  value: unknown,
  sourceDescription: string,
): number[] {
  if (
    !Array.isArray(value) ||
    value.length === 0 ||
    !value.every(
      (element) => typeof element === 'number' && Number.isFinite(element),
    )
  ) {
    throw new Error(
      `${sourceDescription} did not return a non-empty numeric vector.`,
    );
  }
  return value;
}

async function embedQueryText(
  model: string,
  query: string,
  outputDimensionality?: number,
  abortSignal?: AbortSignal,
): Promise<number[]> {
  throwIfSpannerAborted(abortSignal);
  try {
    const validatedModel = validateVertexAiEmbeddingModelName(model);
    const genaiClient = new GoogleGenAI({});
    const config: EmbedContentConfig = {
      ...(outputDimensionality !== undefined ? {outputDimensionality} : {}),
      ...(abortSignal !== undefined ? {abortSignal} : {}),
    };
    const response = await raceWithSpannerAbort(
      genaiClient.models.embedContent({
        model: validatedModel,
        contents: [query],
        config,
      }),
      abortSignal,
    );
    throwIfSpannerAborted(abortSignal);
    return assertValidNumericVector(
      response.embeddings?.[0]?.values,
      `Embedding response from model '${validatedModel}'`,
    );
  } catch (error: unknown) {
    if (isSpannerInvocationCancellation(error, abortSignal)) {
      throw error;
    }
    const detail = toSpannerToolErrorResult(error).error_details;
    throw new Error(`Failed to embed content: ${detail}`, {cause: error});
  }
}

async function getSpannerQueryEmbedding(
  db: SpannerDatabaseContext,
  options: {
    dialect: 'GOOGLE_STANDARD_SQL' | 'POSTGRESQL';
    gsqlModel?: string;
    pgEndpoint?: string;
    query: string;
    outputDimensionality?: number;
    abortSignal?: AbortSignal;
  },
): Promise<number[]> {
  const embeddingSql = generateSqlForEmbedding({
    dialect: options.dialect,
    spannerGooglesqlEmbeddingModelName: options.gsqlModel,
    spannerPostgresqlVertexAiEmbeddingModelEndpoint: options.pgEndpoint,
    outputDimensionality: options.outputDimensionality,
  });
  const isPostgres = options.dialect === 'POSTGRESQL';
  const params = isPostgres
    ? {[`p${POSTGRESQL_PARAMETER_TEXT_QUERY}`]: options.query}
    : {[GOOGLESQL_PARAMETER_TEXT_QUERY]: options.query};
  const types: Record<string, SpannerQueryParameterType> = isPostgres
    ? {[`p${POSTGRESQL_PARAMETER_TEXT_QUERY}`]: 'string'}
    : {[GOOGLESQL_PARAMETER_TEXT_QUERY]: 'string'};

  const rows = await db.withSnapshot(
    (snapshot) =>
      snapshot.runQuery({
        sql: embeddingSql,
        params,
        types,
        abortSignal: options.abortSignal,
      }),
    {abortSignal: options.abortSignal},
  );
  if (rows.length !== 1) {
    throw new Error(
      `Expected 1 row from Spanner embedding query, got ${rows.length}.`,
    );
  }
  return assertValidNumericVector(rows[0]?.[0], 'Spanner embedding query');
}

interface ParsedSimilaritySearchInputs {
  tableName: string;
  embeddingColumnToSearch: string;
  columns: string[];
  additionalFilter?: string;
  vertexAiModel?: string;
  gsqlModel?: string;
  pgEndpoint?: string;
  outputDimensionality?: number;
  distanceType: SimilaritySearchDistanceType;
  topK: number;
  algorithm: SimilaritySearchNearestNeighborsAlgorithm;
  numLeavesToSearch?: number;
}

function parseAndValidateSearchInputs(
  args: SimilaritySearchArgs,
): ParsedSimilaritySearchInputs {
  if (typeof args.query !== 'string') {
    throw new TypeError('query must be a string.');
  }
  const tableName = validateIdentifier(args.table_name, 'table_name');
  const embeddingColumnToSearch = validateIdentifier(
    args.embedding_column_to_search,
    'embedding_column_to_search',
  );
  const columns = validateColumnList(args.columns, 'columns');
  const additionalFilter = validateAdditionalFilter(args.additional_filter);

  if (!isPlainObject(args.embedding_options)) {
    throw new TypeError('embedding_options must be a plain object.');
  }
  if (
    args.search_options !== undefined &&
    !isPlainObject(args.search_options)
  ) {
    throw new TypeError('search_options must be a plain object.');
  }

  const rawVertexModel = parseOptionalStringOption(
    args.embedding_options,
    VERTEX_AI_EMBEDDING_MODEL_NAME,
  );
  const rawGsqlModel = parseOptionalStringOption(
    args.embedding_options,
    SPANNER_GSQL_EMBEDDING_MODEL_NAME,
  );
  const rawPgEndpoint = parseOptionalStringOption(
    args.embedding_options,
    SPANNER_PG_VERTEX_AI_EMBEDDING_MODEL_ENDPOINT,
  );
  const outputDimensionality = parseOptionalIntOption(
    args.embedding_options,
    OUTPUT_DIMENSIONALITY,
  );

  const definedModelOptions = [
    rawVertexModel,
    rawGsqlModel,
    rawPgEndpoint,
  ].filter((value): value is string => value !== undefined);
  if (
    definedModelOptions.length !== 1 ||
    definedModelOptions[0].trim().length === 0
  ) {
    throw new Error('Exactly one embedding model option must be specified.');
  }

  const vertexAiModel =
    rawVertexModel !== undefined
      ? validateVertexAiEmbeddingModelName(rawVertexModel)
      : undefined;
  const gsqlModel =
    rawGsqlModel !== undefined
      ? validateIdentifier(
          rawGsqlModel,
          SPANNER_GSQL_EMBEDDING_MODEL_NAME,
          'GOOGLE_STANDARD_SQL',
        )
      : undefined;
  const pgEndpoint =
    rawPgEndpoint !== undefined
      ? validatePostgresVertexEndpoint(rawPgEndpoint)
      : undefined;

  if (outputDimensionality !== undefined && gsqlModel !== undefined) {
    throw new Error(
      `embedding_options['${OUTPUT_DIMENSIONALITY}'] is not supported when ` +
        `embedding_options['${SPANNER_GSQL_EMBEDDING_MODEL_NAME}'] is specified.`,
    );
  }

  const rawDistanceType = parseOptionalStringOption(
    args.search_options,
    DISTANCE_TYPE,
  );
  const distanceTypeCandidate = rawDistanceType ?? DEFAULT_DISTANCE_TYPE;
  if (!isSimilaritySearchDistanceType(distanceTypeCandidate)) {
    throw new Error(
      `Unsupported search_options['${DISTANCE_TYPE}']: ${distanceTypeCandidate}. ` +
        `Expected one of: ${DISTANCE_TYPES.join(', ')}.`,
    );
  }

  const topK =
    parseOptionalIntOption(args.search_options, TOP_K) ?? DEFAULT_TOP_K;

  const rawAlgorithm = parseOptionalStringOption(
    args.search_options,
    NEAREST_NEIGHBORS_ALGORITHM,
  );
  const algorithmCandidate =
    rawAlgorithm ?? DEFAULT_NEAREST_NEIGHBORS_ALGORITHM;
  if (!isNearestNeighborsAlgorithm(algorithmCandidate)) {
    throw new Error(
      `Unsupported search_options['${NEAREST_NEIGHBORS_ALGORITHM}']: ${algorithmCandidate}`,
    );
  }

  const numLeavesToSearch =
    algorithmCandidate === APPROXIMATE_NEAREST_NEIGHBORS
      ? parseOptionalIntOption(args.search_options, NUM_LEAVES_TO_SEARCH)
      : undefined;

  return {
    tableName,
    embeddingColumnToSearch,
    columns,
    additionalFilter,
    vertexAiModel,
    gsqlModel,
    pgEndpoint,
    outputDimensionality,
    distanceType: distanceTypeCandidate,
    topK,
    algorithm: algorithmCandidate,
    numLeavesToSearch,
  };
}

/**
 * Performs vector similarity search in Cloud Spanner using a text query.
 *
 * Embeds `args.query` using the configured source in `args.embedding_options`,
 * executes either exact kNN or approximate ANN vector search against
 * `args.table_name`, and returns `{status: 'SUCCESS', rows}` ordered by
 * similarity distance (descending for `'DOT_PRODUCT'`, ascending otherwise,
 * with non-JSON values formatted via `util.inspect`) or
 * `{status: 'ERROR', error_details}` on failure.
 */
export async function similaritySearch(
  args: SimilaritySearchArgs,
  toolContext?: Context,
): Promise<SimilaritySearchResult> {
  const abortSignal = toolContext?.abortSignal ?? args.toolContext?.abortSignal;
  try {
    throwIfSpannerAborted(abortSignal);
    const parsed = parseAndValidateSearchInputs(args);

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

        if (dialect !== 'GOOGLE_STANDARD_SQL' && dialect !== 'POSTGRESQL') {
          return {
            status: 'ERROR',
            error_details: `Unsupported database dialect: ${String(dialect)}`,
          };
        }

        if (
          dialect === 'GOOGLE_STANDARD_SQL' &&
          parsed.vertexAiModel === undefined &&
          parsed.gsqlModel === undefined
        ) {
          return {
            status: 'ERROR',
            error_details:
              `embedding_options['${VERTEX_AI_EMBEDDING_MODEL_NAME}'] or ` +
              `embedding_options['${SPANNER_GSQL_EMBEDDING_MODEL_NAME}'] must be ` +
              'specified for GoogleSQL dialect Spanner database.',
          };
        }

        if (
          dialect === 'POSTGRESQL' &&
          parsed.vertexAiModel === undefined &&
          parsed.pgEndpoint === undefined
        ) {
          return {
            status: 'ERROR',
            error_details:
              `embedding_options['${VERTEX_AI_EMBEDDING_MODEL_NAME}'] or ` +
              `embedding_options['${SPANNER_PG_VERTEX_AI_EMBEDDING_MODEL_ENDPOINT}'] ` +
              'must be specified for PostgreSQL dialect Spanner database.',
          };
        }

        if (
          dialect === 'POSTGRESQL' &&
          parsed.algorithm === APPROXIMATE_NEAREST_NEIGHBORS
        ) {
          return {
            status: 'ERROR',
            error_details: `${APPROXIMATE_NEAREST_NEIGHBORS} is not supported for PostgreSQL dialect.`,
          };
        }

        // Enforce dialect-specific identifier quoting before generating embeddings.
        validateIdentifier(parsed.tableName, 'table_name', dialect);
        validateIdentifier(
          parsed.embeddingColumnToSearch,
          'embedding_column_to_search',
          dialect,
        );
        validateColumnList(parsed.columns, 'columns', dialect);
        validateAdditionalFilter(parsed.additionalFilter, dialect);

        throwIfSpannerAborted(abortSignal);
        const embedding =
          parsed.vertexAiModel !== undefined
            ? await embedQueryText(
                parsed.vertexAiModel,
                args.query,
                parsed.outputDimensionality,
                abortSignal,
              )
            : await getSpannerQueryEmbedding(db, {
                dialect,
                gsqlModel: parsed.gsqlModel,
                pgEndpoint: parsed.pgEndpoint,
                query: args.query,
                outputDimensionality: parsed.outputDimensionality,
                abortSignal,
              });
        throwIfSpannerAborted(abortSignal);

        const sql =
          parsed.algorithm === EXACT_NEAREST_NEIGHBORS
            ? generateSqlForKnn({
                dialect,
                tableName: parsed.tableName,
                embeddingColumnToSearch: parsed.embeddingColumnToSearch,
                columns: parsed.columns,
                additionalFilter: parsed.additionalFilter,
                distanceType: parsed.distanceType,
                topK: parsed.topK,
              })
            : generateSqlForAnn({
                dialect,
                tableName: parsed.tableName,
                embeddingColumnToSearch: parsed.embeddingColumnToSearch,
                columns: parsed.columns,
                additionalFilter: parsed.additionalFilter,
                distanceType: parsed.distanceType,
                topK: parsed.topK,
                numLeavesToSearch:
                  parsed.numLeavesToSearch ?? DEFAULT_NUM_LEAVES_TO_SEARCH,
              });

        const isPostgres = dialect === 'POSTGRESQL';
        const embeddingParamName = isPostgres
          ? `p${POSTGRESQL_PARAMETER_QUERY_EMBEDDING}`
          : GOOGLESQL_PARAMETER_QUERY_EMBEDDING;
        // Bind pre-encoded protobuf params without paramTypes so finite integers
        // stay numberValue and Spanner infers ARRAY<FLOAT32> or ARRAY<FLOAT64>.
        const params = {
          fields: {
            [embeddingParamName]: {
              listValue: {
                values: embedding.map((value) => ({numberValue: value})),
              },
            },
          },
        };

        const rawRows = await db.withSnapshot(
          (snapshot) =>
            snapshot.runQuery({
              sql,
              params,
              abortSignal,
            }),
          {abortSignal},
        );
        throwIfSpannerAborted(abortSignal);
        return {
          status: 'SUCCESS',
          rows: rawRows.map((row) => serializeOrInspect(row)),
        };
      },
    );
  } catch (error: unknown) {
    if (isSpannerInvocationCancellation(error, abortSignal)) {
      throw error;
    }
    return toSpannerToolErrorResult(error);
  }
}
