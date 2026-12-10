/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Default maximum number of rows returned from an executed Bigtable SQL query.
 */
export const DEFAULT_BIGTABLE_MAX_EXECUTED_QUERY_RESULT_ROWS = 50;

/**
 * Validates `maxQueryResultRows` when provided and returns the effective
 * positive integer row limit, defaulting to `50`.
 */
export function resolveBigtableMaxQueryResultRows(value?: number): number {
  if (value !== undefined && (!Number.isInteger(value) || value <= 0)) {
    throw new RangeError('maxQueryResultRows must be a positive integer.');
  }
  return value ?? DEFAULT_BIGTABLE_MAX_EXECUTED_QUERY_RESULT_ROWS;
}

/**
 * Configuration options for {@link BigtableToolSettings}.
 */
export interface BigtableToolSettingsOptions {
  /**
   * Maximum number of rows to return from a query result. Must be a positive
   * integer; defaults to `50`.
   */
  maxQueryResultRows?: number;
}

const BIGTABLE_TOOL_SETTINGS_SIGNATURE_SYMBOL = Symbol.for(
  'google.adk.bigtableToolSettings',
);

/**
 * Type guard checking whether an object is an instance of
 * {@link BigtableToolSettings}.
 */
export function isBigtableToolSettings(
  obj: unknown,
): obj is BigtableToolSettings {
  return (
    typeof obj === 'object' &&
    obj !== null &&
    BIGTABLE_TOOL_SETTINGS_SIGNATURE_SYMBOL in obj &&
    obj[BIGTABLE_TOOL_SETTINGS_SIGNATURE_SYMBOL] === true
  );
}

/**
 * Configuration settings for Bigtable tools.
 */
export class BigtableToolSettings {
  readonly [BIGTABLE_TOOL_SETTINGS_SIGNATURE_SYMBOL] = true;

  /**
   * Maximum number of rows to return from an executed query result.
   */
  readonly maxQueryResultRows: number;

  constructor(options: BigtableToolSettingsOptions = {}) {
    this.maxQueryResultRows = resolveBigtableMaxQueryResultRows(
      options.maxQueryResultRows,
    );
  }
}
