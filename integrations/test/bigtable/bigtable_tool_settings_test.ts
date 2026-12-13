/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  BigtableToolSettings,
  type BigtableToolSettingsOptions,
  isBigtableToolSettings,
} from '@google/adk-integrations';
import {describe, expect, it} from 'vitest';
import {
  DEFAULT_BIGTABLE_MAX_EXECUTED_QUERY_RESULT_ROWS,
  resolveBigtableMaxQueryResultRows,
} from '../../src/bigtable/settings.js';

describe('BigtableToolSettings', () => {
  it('defaults maxQueryResultRows to 50 and exposes DEFAULT_BIGTABLE_MAX_EXECUTED_QUERY_RESULT_ROWS', () => {
    expect(DEFAULT_BIGTABLE_MAX_EXECUTED_QUERY_RESULT_ROWS).toBe(50);

    const settings = new BigtableToolSettings();
    expect(settings.maxQueryResultRows).toBe(50);
    expect(resolveBigtableMaxQueryResultRows()).toBe(50);
    expect(resolveBigtableMaxQueryResultRows(undefined)).toBe(50);
  });

  it('accepts custom positive integers and identifies instances via isBigtableToolSettings', () => {
    const options: BigtableToolSettingsOptions = {maxQueryResultRows: 120};
    const settings = new BigtableToolSettings(options);

    expect(settings.maxQueryResultRows).toBe(120);
    expect(resolveBigtableMaxQueryResultRows(1)).toBe(1);
    expect(resolveBigtableMaxQueryResultRows(120)).toBe(120);
    expect(isBigtableToolSettings(settings)).toBe(true);
    expect(isBigtableToolSettings({maxQueryResultRows: 50})).toBe(false);
    expect(isBigtableToolSettings(null)).toBe(false);
    expect(isBigtableToolSettings(undefined)).toBe(false);
  });

  it.each([
    {label: 'zero', value: 0},
    {label: 'negative integer', value: -1},
    {label: 'floating-point number', value: 1.5},
    {label: 'NaN', value: Number.NaN},
    {label: 'positive Infinity', value: Number.POSITIVE_INFINITY},
    {label: 'negative Infinity', value: Number.NEGATIVE_INFINITY},
  ])('throws RangeError when maxQueryResultRows is $label', ({value}) => {
    expect(() => resolveBigtableMaxQueryResultRows(value)).toThrow(RangeError);
    expect(() => resolveBigtableMaxQueryResultRows(value)).toThrow(
      'maxQueryResultRows must be a positive integer.',
    );
    expect(() => new BigtableToolSettings({maxQueryResultRows: value})).toThrow(
      RangeError,
    );
  });
});
