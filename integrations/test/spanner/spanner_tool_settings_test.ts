/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  SpannerCapabilities,
  SpannerToolSettings,
  isSpannerToolSettings,
} from '@google/adk-integrations';
import {describe, expect, it} from 'vitest';
import {resolveMaxExecutedQueryResultRows} from '../../src/spanner/settings.js';

describe('SpannerToolSettings and SpannerCapabilities', () => {
  it('exposes the expected string value for SpannerCapabilities.DATA_READ', () => {
    expect(SpannerCapabilities.DATA_READ).toBe('data_read');
  });

  it('initializes with default DATA_READ capability and 50 row limit', () => {
    const settings = new SpannerToolSettings();

    expect(settings.capabilities).toEqual([SpannerCapabilities.DATA_READ]);
    expect(settings.maxExecutedQueryResultRows).toBe(50);
  });

  it('defensively copies caller-supplied capabilities on construction', () => {
    const inputCapabilities = [SpannerCapabilities.DATA_READ];
    const settings = new SpannerToolSettings({capabilities: inputCapabilities});

    inputCapabilities.pop();

    expect(settings.capabilities).toEqual([SpannerCapabilities.DATA_READ]);
  });

  it('accepts custom valid capabilities and maxExecutedQueryResultRows values', () => {
    const readOnlyEmptyCaps = new SpannerToolSettings({
      capabilities: [],
      maxExecutedQueryResultRows: 1,
    });
    expect(readOnlyEmptyCaps.capabilities).toEqual([]);
    expect(readOnlyEmptyCaps.maxExecutedQueryResultRows).toBe(1);

    const higherLimit = new SpannerToolSettings({
      capabilities: [SpannerCapabilities.DATA_READ],
      maxExecutedQueryResultRows: 100,
    });
    expect(higherLimit.capabilities).toEqual([SpannerCapabilities.DATA_READ]);
    expect(higherLimit.maxExecutedQueryResultRows).toBe(100);
  });

  it('resolves positive integers and defaults undefined in resolveMaxExecutedQueryResultRows', () => {
    expect(resolveMaxExecutedQueryResultRows()).toBe(50);
    expect(resolveMaxExecutedQueryResultRows(1)).toBe(1);
    expect(resolveMaxExecutedQueryResultRows(25)).toBe(25);
  });

  it.each([
    0,
    -1,
    1.5,
    Number.NaN,
    Number.POSITIVE_INFINITY,
    Number.NEGATIVE_INFINITY,
  ])(
    'throws RangeError when maxExecutedQueryResultRows is %s',
    (invalidRows) => {
      expect(() => resolveMaxExecutedQueryResultRows(invalidRows)).toThrow(
        RangeError,
      );
      expect(() => resolveMaxExecutedQueryResultRows(invalidRows)).toThrow(
        'maxExecutedQueryResultRows must be a positive integer.',
      );
      expect(
        () =>
          new SpannerToolSettings({maxExecutedQueryResultRows: invalidRows}),
      ).toThrow(RangeError);
      expect(
        () =>
          new SpannerToolSettings({maxExecutedQueryResultRows: invalidRows}),
      ).toThrow('maxExecutedQueryResultRows must be a positive integer.');
    },
  );

  it('identifies SpannerToolSettings instances via isSpannerToolSettings', () => {
    const settings = new SpannerToolSettings();

    expect(isSpannerToolSettings(settings)).toBe(true);
    expect(
      isSpannerToolSettings({
        capabilities: [SpannerCapabilities.DATA_READ],
        maxExecutedQueryResultRows: 50,
      }),
    ).toBe(false);
    expect(isSpannerToolSettings(null)).toBe(false);
    expect(isSpannerToolSettings(undefined)).toBe(false);
    expect(isSpannerToolSettings('settings')).toBe(false);
  });
});
