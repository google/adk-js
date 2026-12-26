/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {InputValidationError} from '@google/adk';

import {resolveValidatedLocation, resolveValidatedProjectId} from './client.js';

/**
 * Write mode indicating what levels of write operations are allowed in BigQuery tools.
 */
export enum WriteMode {
  /**
   * No write operations are allowed. Only read operations (SELECT statements) are permitted.
   */
  BLOCKED = 'blocked',

  /**
   * Only protected write operations are allowed in a BigQuery session.
   *
   * Write operations in the anonymous dataset of a BigQuery session (such as
   * temporary tables and models) are permitted while permanent datasets are
   * protected. Non-SELECT statements with no destination dataset (such as
   * scripts, procedure calls, or exports) or targeting a permanent dataset are
   * rejected.
   */
  PROTECTED = 'protected',

  /**
   * All write operations (including DML and DDL) are permitted.
   */
  ALLOWED = 'allowed',
}

const PRINTABLE_ASCII_NO_SPACE_RE = /^[\x21-\x7e]*$/;

export const DEFAULT_MAX_QUERY_RESULT_ROWS = 50;

/**
 * Minimum `maximumBytesBilled` value (10 MiB) enforced by BigQuery on-demand pricing.
 */
const MIN_MAXIMUM_BYTES_BILLED = 10_485_760;
const MAX_JOB_LABELS = 20;
const RESERVED_JOB_LABEL_PREFIX = 'adk-bigquery-';

/**
 * Validates `maxQueryResultRows` when provided and returns the effective
 * positive integer row limit, defaulting to {@link DEFAULT_MAX_QUERY_RESULT_ROWS}.
 */
export function resolveMaxQueryResultRows(value?: number): number {
  if (value !== undefined && (!Number.isSafeInteger(value) || value <= 0)) {
    throw new RangeError('maxQueryResultRows must be a positive integer.');
  }
  return value ?? DEFAULT_MAX_QUERY_RESULT_ROWS;
}

/**
 * Validates `maximumBytesBilled` when provided, rejecting non-safe integers or
 * values below `10485760` (10 MiB) with `RangeError`.
 */
function validateMaximumBytesBilled(value?: number): number | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (!Number.isSafeInteger(value)) {
    throw new RangeError('maximumBytesBilled must be a safe integer.');
  }
  if (value < MIN_MAXIMUM_BYTES_BILLED) {
    throw new RangeError(
      'In BigQuery on-demand pricing, charges are rounded up to the nearest MB, with a minimum 10 MB data processed per table referenced by the query, and with a minimum 10 MB data processed per query. So maximumBytesBilled must be set >= 10485760.',
    );
  }
  return value;
}

/**
 * Validates `applicationName` when provided, rejecting non-string values with
 * `TypeError` and spaces, other whitespace, control characters, or non-ASCII
 * characters with `InputValidationError`. Empty strings normalize to
 * `undefined`.
 */
export function validateApplicationName(value?: string): string | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (typeof value !== 'string') {
    throw new TypeError('applicationName must be a string.');
  }
  if (value.includes(' ')) {
    throw new InputValidationError(
      'Application name should not contain spaces.',
    );
  }
  if (!PRINTABLE_ASCII_NO_SPACE_RE.test(value)) {
    throw new InputValidationError(
      'Application name must contain only printable ASCII characters without whitespace.',
    );
  }
  return value.length === 0 ? undefined : value;
}

/**
 * Returns `true` when `value` is a plain object (`Object.prototype` or `null`
 * prototype).
 */
export function isPlainObject(
  value: unknown,
): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null) {
    return false;
  }
  const proto = Object.getPrototypeOf(value);
  return proto === null || proto === Object.prototype;
}

/**
 * Validates `jobLabels` when provided, rejecting non-plain objects or
 * non-string values with `TypeError`, and rejecting more than 20 entries,
 * empty keys, or keys starting with `'adk-bigquery-'` with
 * `InputValidationError`. Returns a frozen defensive copy.
 */
export function validateJobLabels(
  value?: unknown,
): Readonly<Record<string, string>> | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (!isPlainObject(value)) {
    throw new TypeError(
      'jobLabels must be a plain object mapping string keys to string values.',
    );
  }
  const entries = Object.entries(value);
  if (entries.length > MAX_JOB_LABELS) {
    throw new InputValidationError(
      `Only up to ${MAX_JOB_LABELS} job labels can be provided.`,
    );
  }
  const validatedEntries: Array<[string, string]> = [];
  for (const [key, entryValue] of entries) {
    if (typeof entryValue !== 'string') {
      throw new TypeError(`Label value for key "${key}" must be a string.`);
    }
    if (key.length === 0) {
      throw new InputValidationError('Label keys cannot be empty.');
    }
    if (key.startsWith(RESERVED_JOB_LABEL_PREFIX)) {
      throw new InputValidationError(
        `Label key cannot start with "${RESERVED_JOB_LABEL_PREFIX}" as it is reserved for internal usage, found "${key}".`,
      );
    }
    validatedEntries.push([key, entryValue]);
  }
  return Object.freeze(Object.fromEntries(validatedEntries));
}

function resolveOptionalComputeProjectId(value?: string): string | undefined {
  return resolveValidatedProjectId(value, undefined, 'computeProjectId');
}

function resolveOptionalLocation(value?: string): string | undefined {
  return resolveValidatedLocation(value, undefined, 'location');
}

/**
 * Configuration options for {@link BigQueryToolConfig}.
 */
export interface BigQueryToolConfigOptions {
  /**
   * Write mode for BigQuery tools. Defaults to {@link WriteMode.BLOCKED}.
   */
  writeMode?: WriteMode;

  /**
   * Maximum number of bytes to bill for a query. Must be a safe integer
   * `>= 10485760` (BigQuery's 10 MiB on-demand pricing minimum); omit or pass
   * `undefined` for no cap (`0` is rejected with `RangeError`).
   */
  maximumBytesBilled?: number;

  /**
   * Maximum number of rows to return from a query. Must be a positive integer;
   * defaults to `50`.
   */
  maxQueryResultRows?: number;

  /**
   * Name of the application using the BigQuery tools, appended to the client
   * `User-Agent` header and added to BigQuery job labels under
   * `'adk-bigquery-application-name'` for usage discovery and tracking only
   * (not for security-sensitive decisions). Must contain only printable ASCII
   * characters without spaces or other whitespace; the label value is the name
   * unchanged, so it should also meet BigQuery's label value requirements
   * (lowercase letters, digits, `_`, and `-`; at most 63 characters).
   */
  applicationName?: string;

  /**
   * Google Cloud project ID used as a compute guardrail so SQL execution,
   * forecast, contribution analysis, and anomaly detection operations run only
   * in this project.
   */
  computeProjectId?: string;

  /**
   * BigQuery geographic location used for metadata, dry-run, and query
   * operations. When omitted, BigQuery determines the location automatically
   * from the referenced data.
   */
  location?: string;

  /**
   * Labels to apply to BigQuery jobs for tracking, billing, and monitoring
   * only (not for security-sensitive decisions). Must be a plain object
   * mapping non-empty string keys to string values, with at most 20 entries
   * and no keys starting with `'adk-bigquery-'` (reserved for internal usage).
   * Stored as a frozen defensive copy; see
   * https://cloud.google.com/bigquery/docs/labels-intro.
   */
  jobLabels?: Readonly<Record<string, string>>;
}

const ALLOWED_BIGQUERY_TOOL_CONFIG_KEYS: ReadonlySet<string> = new Set(
  Object.keys({
    writeMode: undefined,
    maximumBytesBilled: undefined,
    maxQueryResultRows: undefined,
    applicationName: undefined,
    computeProjectId: undefined,
    location: undefined,
    jobLabels: undefined,
  } satisfies Record<keyof BigQueryToolConfigOptions, undefined>),
);

const BIGQUERY_TOOL_CONFIG_SIGNATURE_SYMBOL = Symbol.for(
  'google.adk.bigQueryToolConfig',
);

/**
 * Type guard to check if an object is an instance of {@link BigQueryToolConfig}.
 */
export function isBigQueryToolConfig(obj: unknown): obj is BigQueryToolConfig {
  return (
    typeof obj === 'object' &&
    obj !== null &&
    BIGQUERY_TOOL_CONFIG_SIGNATURE_SYMBOL in obj &&
    obj[BIGQUERY_TOOL_CONFIG_SIGNATURE_SYMBOL] === true
  );
}

/**
 * Resolves tool settings from a BigQuery tool argument bag, preferring
 * `settings` over the deprecated `config` property. When `settings` is an own
 * property (such as when injected by `GoogleTool`), unbranded plain-object
 * `config` values are ignored so model-supplied `config` cannot override tool
 * settings, while branded {@link BigQueryToolConfig} instances remain honored.
 */
export function resolveToolSettings(args: {
  settings?: BigQueryToolConfig | BigQueryToolConfigOptions;
  config?: BigQueryToolConfig | BigQueryToolConfigOptions;
}): BigQueryToolConfig | BigQueryToolConfigOptions | undefined {
  if (args.settings !== undefined) {
    return args.settings;
  }
  if (args.config === undefined) {
    return undefined;
  }
  if (Object.hasOwn(args, 'settings') && !isBigQueryToolConfig(args.config)) {
    return undefined;
  }
  return args.config;
}

/**
 * Resolves and validates BigQuery tool settings from an argument bag,
 * converting plain {@link BigQueryToolConfigOptions} into a validated
 * {@link BigQueryToolConfig} instance.
 */
export function resolveValidatedBigQueryConfig(args: {
  settings?: BigQueryToolConfig | BigQueryToolConfigOptions;
  config?: BigQueryToolConfig | BigQueryToolConfigOptions;
}): BigQueryToolConfig | undefined {
  const resolved = resolveToolSettings(args);
  if (resolved === undefined) {
    return undefined;
  }
  return isBigQueryToolConfig(resolved)
    ? resolved
    : new BigQueryToolConfig(resolved);
}

/**
 * Configuration settings for BigQuery tools.
 */
export class BigQueryToolConfig {
  readonly [BIGQUERY_TOOL_CONFIG_SIGNATURE_SYMBOL] = true;

  /**
   * Write mode specifying whether write queries are blocked, protected, or allowed.
   */
  readonly writeMode: WriteMode;

  /**
   * Maximum number of bytes to bill for a query when set (safe integer
   * `>= 10485760`; `undefined` means no cap).
   */
  readonly maximumBytesBilled?: number;

  /**
   * Maximum number of rows to return from a query. Must be a positive integer;
   * defaults to `50`.
   */
  readonly maxQueryResultRows: number;

  /**
   * Name of the application using the BigQuery tools, appended to the client
   * `User-Agent` header and added to BigQuery job labels under
   * `'adk-bigquery-application-name'` for usage discovery and tracking only
   * (not for security-sensitive decisions).
   */
  readonly applicationName?: string;

  /**
   * Google Cloud project ID restricting where SQL execution, forecast,
   * contribution analysis, and anomaly detection operations may run.
   */
  readonly computeProjectId?: string;

  /**
   * BigQuery geographic location used for metadata, dry-run, and query
   * operations when set.
   */
  readonly location?: string;

  /**
   * Frozen defensive copy of custom BigQuery job labels applied to jobs for
   * tracking and monitoring only.
   */
  readonly jobLabels?: Readonly<Record<string, string>>;

  constructor(options: BigQueryToolConfigOptions = {}) {
    if (
      typeof options !== 'object' ||
      options === null ||
      Array.isArray(options)
    ) {
      throw new TypeError('BigQueryToolConfig options must be a plain object.');
    }
    const unknownKeys = Object.keys(options).filter(
      (key) => !ALLOWED_BIGQUERY_TOOL_CONFIG_KEYS.has(key),
    );
    if (unknownKeys.length > 0) {
      throw new InputValidationError(
        `Unknown BigQueryToolConfig option(s): ${unknownKeys.join(', ')}.`,
      );
    }
    this.writeMode = options.writeMode ?? WriteMode.BLOCKED;
    this.maximumBytesBilled = validateMaximumBytesBilled(
      options.maximumBytesBilled,
    );
    this.maxQueryResultRows = resolveMaxQueryResultRows(
      options.maxQueryResultRows,
    );
    this.applicationName = validateApplicationName(options.applicationName);
    this.computeProjectId = resolveOptionalComputeProjectId(
      options.computeProjectId,
    );
    this.location = resolveOptionalLocation(options.location);
    this.jobLabels = validateJobLabels(options.jobLabels);
  }
}
