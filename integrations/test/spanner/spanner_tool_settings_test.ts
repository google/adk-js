/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  APPROXIMATE_NEAREST_NEIGHBORS,
  EXACT_NEAREST_NEIGHBORS,
  SpannerCapabilities,
  SpannerToolSettings,
  type SpannerToolSettingsOptions,
  SpannerVectorStoreSettings,
  type SpannerVectorStoreSettingsOptions,
  isSpannerToolSettings,
  isSpannerVectorStoreSettings,
} from '@google/adk-integrations';
import {describe, expect, it} from 'vitest';
import {resolveMaxExecutedQueryResultRows} from '../../src/spanner/settings.js';

const BASE_VS: SpannerVectorStoreSettingsOptions = {
  projectId: 'test-project',
  instanceId: 'test-instance',
  databaseId: 'test-database',
  tableName: 'test-table',
  contentColumn: 'test-content-column',
  embeddingColumn: 'test-embedding-column',
  vectorLength: 128,
  vertexAiEmbeddingModelName: 'text-embedding-005',
};
const makeVs = (o: Partial<SpannerVectorStoreSettingsOptions> = {}) =>
  new SpannerVectorStoreSettings({...BASE_VS, ...o});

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

  it('resolves SpannerVectorStoreSettings instances and plain options on SpannerToolSettings', () => {
    const t = (v?: SpannerToolSettingsOptions['vectorStoreSettings']) =>
      new SpannerToolSettings({vectorStoreSettings: v});
    expect(t().vectorStoreSettings).toBeUndefined();
    const vs = makeVs();
    expect(t(vs).vectorStoreSettings).toBe(vs);
    const o = t({...BASE_VS, topK: 10}).vectorStoreSettings;
    expect(isSpannerVectorStoreSettings(o) && o.topK).toBe(10);
    expect(() => t({...BASE_VS, vectorLength: 0})).toThrow(RangeError);
  });
});

describe('SpannerVectorStoreSettings', () => {
  it('initializes defaults, copies selectedColumns, and normalizes blank filter', () => {
    const def = makeVs();
    expect(isSpannerVectorStoreSettings(def)).toBe(true);
    expect(isSpannerVectorStoreSettings(BASE_VS)).toBe(false);
    expect(def).toMatchObject({
      selectedColumns: ['test-content-column'],
      nearestNeighborsAlgorithm: EXACT_NEAREST_NEIGHBORS,
      topK: 4,
      distanceType: 'COSINE',
      numLeavesToSearch: undefined,
      additionalFilter: undefined,
    });
    const cols = ['title', 'body'];
    const customOpts: Partial<SpannerVectorStoreSettingsOptions> = {
      selectedColumns: cols,
      nearestNeighborsAlgorithm: APPROXIMATE_NEAREST_NEIGHBORS,
      topK: 8,
      distanceType: 'DOT_PRODUCT',
      numLeavesToSearch: 250,
      additionalFilter: '  a = 1  ',
    };
    const custom = makeVs(customOpts);
    cols.push('mutated');
    expect(custom).toMatchObject({
      ...customOpts,
      selectedColumns: ['title', 'body'],
    });
    const norm = makeVs({selectedColumns: [], additionalFilter: '   '});
    expect(norm.selectedColumns).toEqual(['test-content-column']);
    expect(norm.additionalFilter).toBeUndefined();
  });

  it('rejects empty required strings and invalid numeric bounds', () => {
    for (const f of [
      'projectId',
      'instanceId',
      'databaseId',
      'tableName',
      'contentColumn',
      'embeddingColumn',
      'vertexAiEmbeddingModelName',
    ] as const) {
      expect(() => makeVs({[f]: ' '})).toThrow(
        `${f} must be a non-empty string.`,
      );
    }
    expect(() => makeVs({selectedColumns: ['ok', ' ']})).toThrow(
      'selectedColumns[1] must be a non-empty string.',
    );
    for (const n of [0, -1, 1.5, NaN, Infinity]) {
      expect(() => makeVs({vectorLength: n})).toThrow('Invalid vector length');
      expect(() => makeVs({topK: n})).toThrow(RangeError);
      expect(() => makeVs({numLeavesToSearch: n})).toThrow(RangeError);
    }
  });
});
