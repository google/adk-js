/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

/** Exact nearest-neighbors (kNN) vector similarity search algorithm. */
export const EXACT_NEAREST_NEIGHBORS = 'EXACT_NEAREST_NEIGHBORS';

/** Approximate nearest-neighbors (ANN) vector similarity search algorithm. */
export const APPROXIMATE_NEAREST_NEIGHBORS = 'APPROXIMATE_NEAREST_NEIGHBORS';

/** @internal Not re-exported from the package barrel. */
export const NEAREST_NEIGHBORS_ALGORITHMS = [
  EXACT_NEAREST_NEIGHBORS,
  APPROXIMATE_NEAREST_NEIGHBORS,
] as const;

/** Supported nearest-neighbors algorithms for Spanner vector search. */
export type NearestNeighborsAlgorithm =
  (typeof NEAREST_NEIGHBORS_ALGORITHMS)[number];

/** @internal Not re-exported from the package barrel. */
export const SPANNER_DISTANCE_TYPES = [
  'COSINE',
  'EUCLIDEAN',
  'DOT_PRODUCT',
] as const;

/** Supported distance metrics for Spanner vector similarity search. */
export type SimilaritySearchDistanceType =
  (typeof SPANNER_DISTANCE_TYPES)[number];

/** @internal Not re-exported from the package barrel. */
export function isSimilaritySearchDistanceType(
  value: string,
): value is SimilaritySearchDistanceType {
  return SPANNER_DISTANCE_TYPES.some((v) => v === value);
}

/** @internal Not re-exported from the package barrel. */
export function isNearestNeighborsAlgorithm(
  value: string,
): value is NearestNeighborsAlgorithm {
  return NEAREST_NEIGHBORS_ALGORITHMS.some((v) => v === value);
}

/** @internal Not re-exported from the package barrel. */
export function assertPosInt(
  value: number,
  optionName: string,
  prefix = '',
): number {
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new RangeError(`${prefix}${optionName} must be a positive integer.`);
  }
  return value;
}

function reqStr(value: string, optionName: string): string {
  if (value.trim().length === 0) {
    throw new Error(`${optionName} must be a non-empty string.`);
  }
  return value;
}

/**
 * Capabilities indicating what types of operations Spanner tools are allowed to
 * perform.
 */
export enum SpannerCapabilities {
  /**
   * Read-only data query operations are allowed.
   */
  DATA_READ = 'data_read',
}

const DEFAULT_MAX_EXECUTED_QUERY_RESULT_ROWS = 50;

/**
 * Validates `maxExecutedQueryResultRows` when provided and returns the
 * effective positive integer row limit, defaulting to `50`.
 */
export function resolveMaxExecutedQueryResultRows(value?: number): number {
  if (value !== undefined && (!Number.isInteger(value) || value <= 0)) {
    throw new RangeError(
      'maxExecutedQueryResultRows must be a positive integer.',
    );
  }
  return value ?? DEFAULT_MAX_EXECUTED_QUERY_RESULT_ROWS;
}

/** Configuration options for {@link SpannerVectorStoreSettings}. */
export interface SpannerVectorStoreSettingsOptions {
  /** Google Cloud project ID hosting the Spanner database. */
  projectId: string;
  /** Cloud Spanner instance ID. */
  instanceId: string;
  /** Cloud Spanner database ID. */
  databaseId: string;
  /** Vector store table name for vector similarity search. */
  tableName: string;
  /** Content column name; returned by default when `selectedColumns` is empty. */
  contentColumn: string;
  /** Embedding column name to search in `tableName`. */
  embeddingColumn: string;
  /** Positive integer vector dimension for `embeddingColumn`. */
  vectorLength: number;
  /** Vertex AI embedding model name or path (dimensionality should match `vectorLength`). */
  vertexAiEmbeddingModelName: string;
  /** Table columns returned alongside `distance`. Defaults to `[contentColumn]`. */
  selectedColumns?: readonly string[];
  /** Search algorithm. Defaults to `'EXACT_NEAREST_NEIGHBORS'`. */
  nearestNeighborsAlgorithm?: NearestNeighborsAlgorithm;
  /** Maximum nearest neighbors to return. Defaults to `4`. */
  topK?: number;
  /** Similarity distance metric. Defaults to `'COSINE'`. */
  distanceType?: SimilaritySearchDistanceType;
  /** Optional number of vector index leaves to search in ANN mode. */
  numLeavesToSearch?: number;
  /** Optional SQL `WHERE` filter expression appended to the search query. */
  additionalFilter?: string;
}

const VS_SETTINGS_SYM = Symbol.for('google.adk.spannerVectorStoreSettings');

/** Type guard checking whether an object is a {@link SpannerVectorStoreSettings}. */
export function isSpannerVectorStoreSettings(
  obj: unknown,
): obj is SpannerVectorStoreSettings {
  return (
    typeof obj === 'object' &&
    obj !== null &&
    VS_SETTINGS_SYM in obj &&
    obj[VS_SETTINGS_SYM] === true
  );
}

/** Validated vector store settings matching {@link SpannerVectorStoreSettingsOptions}. */
export class SpannerVectorStoreSettings implements SpannerVectorStoreSettingsOptions {
  readonly [VS_SETTINGS_SYM] = true;
  readonly projectId: string;
  readonly instanceId: string;
  readonly databaseId: string;
  readonly tableName: string;
  readonly contentColumn: string;
  readonly embeddingColumn: string;
  readonly vectorLength: number;
  readonly vertexAiEmbeddingModelName: string;
  readonly selectedColumns: readonly string[];
  readonly nearestNeighborsAlgorithm: NearestNeighborsAlgorithm;
  readonly topK: number;
  readonly distanceType: SimilaritySearchDistanceType;
  readonly numLeavesToSearch?: number;
  readonly additionalFilter?: string;

  constructor(options: SpannerVectorStoreSettingsOptions) {
    this.projectId = reqStr(options.projectId, 'projectId');
    this.instanceId = reqStr(options.instanceId, 'instanceId');
    this.databaseId = reqStr(options.databaseId, 'databaseId');
    this.tableName = reqStr(options.tableName, 'tableName');
    this.contentColumn = reqStr(options.contentColumn, 'contentColumn');
    this.embeddingColumn = reqStr(options.embeddingColumn, 'embeddingColumn');
    this.vectorLength = assertPosInt(
      options.vectorLength,
      'vectorLength',
      'Invalid vector length in the Spanner vector store settings. ',
    );
    this.vertexAiEmbeddingModelName = reqStr(
      options.vertexAiEmbeddingModelName,
      'vertexAiEmbeddingModelName',
    );
    this.selectedColumns = options.selectedColumns?.length
      ? options.selectedColumns.map((c, i) =>
          reqStr(c, `selectedColumns[${i}]`),
        )
      : [this.contentColumn];
    this.nearestNeighborsAlgorithm =
      options.nearestNeighborsAlgorithm ?? EXACT_NEAREST_NEIGHBORS;
    this.topK = assertPosInt(options.topK ?? 4, 'topK');
    this.distanceType = options.distanceType ?? 'COSINE';
    this.numLeavesToSearch =
      options.numLeavesToSearch === undefined
        ? undefined
        : assertPosInt(options.numLeavesToSearch, 'numLeavesToSearch');
    this.additionalFilter = options.additionalFilter?.trim()
      ? options.additionalFilter
      : undefined;
  }
}

/** @internal Not re-exported from the package barrel. */
export function resolveSpannerVectorStoreSettings(
  value?: SpannerVectorStoreSettings | SpannerVectorStoreSettingsOptions,
): SpannerVectorStoreSettings | undefined {
  return value === undefined || isSpannerVectorStoreSettings(value)
    ? value
    : new SpannerVectorStoreSettings(value);
}

/**
 * Configuration options for {@link SpannerToolSettings}.
 */
export interface SpannerToolSettingsOptions {
  /**
   * Allowed capabilities for Spanner tools. Defaults to
   * `[SpannerCapabilities.DATA_READ]`.
   */
  capabilities?: readonly SpannerCapabilities[];

  /**
   * Maximum number of rows to return from a query result. Must be a positive
   * integer; defaults to `50`.
   */
  maxExecutedQueryResultRows?: number;

  /** Optional vector store configuration enabling `vector_store_similarity_search`. */
  vectorStoreSettings?:
    SpannerVectorStoreSettings | SpannerVectorStoreSettingsOptions;
}

const SPANNER_TOOL_SETTINGS_SIGNATURE_SYMBOL = Symbol.for(
  'google.adk.spannerToolSettings',
);

/**
 * Type guard checking whether an object is an instance of
 * {@link SpannerToolSettings}.
 */
export function isSpannerToolSettings(
  obj: unknown,
): obj is SpannerToolSettings {
  return (
    typeof obj === 'object' &&
    obj !== null &&
    SPANNER_TOOL_SETTINGS_SIGNATURE_SYMBOL in obj &&
    (obj as Record<symbol, unknown>)[SPANNER_TOOL_SETTINGS_SIGNATURE_SYMBOL] ===
      true
  );
}

/**
 * Configuration settings for Spanner tools.
 */
export class SpannerToolSettings {
  readonly [SPANNER_TOOL_SETTINGS_SIGNATURE_SYMBOL] = true;

  /**
   * Allowed capabilities for Spanner tools.
   */
  readonly capabilities: readonly SpannerCapabilities[];

  /**
   * Maximum number of rows to return from an executed query result.
   */
  readonly maxExecutedQueryResultRows: number;

  /** Optional settings for Spanner vector store similarity search. */
  readonly vectorStoreSettings?: SpannerVectorStoreSettings;

  constructor(options: SpannerToolSettingsOptions = {}) {
    this.capabilities = options.capabilities
      ? [...options.capabilities]
      : [SpannerCapabilities.DATA_READ];
    this.maxExecutedQueryResultRows = resolveMaxExecutedQueryResultRows(
      options.maxExecutedQueryResultRows,
    );
    this.vectorStoreSettings = resolveSpannerVectorStoreSettings(
      options.vectorStoreSettings,
    );
  }
}
