/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  BigQueryToolConfig,
  isBigQueryToolConfig,
  WriteMode,
} from '@google/adk-integrations';
import {describe, expect, it} from 'vitest';

import {resolveToolSettings} from '../../src/bigquery/config.js';

describe('BigQueryToolConfig and WriteMode', () => {
  it('exposes the expected string values for WriteMode', () => {
    expect(WriteMode.BLOCKED).toBe('blocked');
    expect(WriteMode.PROTECTED).toBe('protected');
    expect(WriteMode.ALLOWED).toBe('allowed');
  });

  it('initializes with default WriteMode.BLOCKED and maxQueryResultRows 50', () => {
    const config = new BigQueryToolConfig();
    expect(config.writeMode).toBe(WriteMode.BLOCKED);
    expect(config.maxQueryResultRows).toBe(50);
  });

  it('accepts a custom writeMode and maxQueryResultRows', () => {
    const protectedConfig = new BigQueryToolConfig({
      writeMode: WriteMode.PROTECTED,
      maxQueryResultRows: 25,
    });
    expect(protectedConfig.writeMode).toBe(WriteMode.PROTECTED);
    expect(protectedConfig.maxQueryResultRows).toBe(25);

    const allowedConfig = new BigQueryToolConfig({
      writeMode: WriteMode.ALLOWED,
      maxQueryResultRows: 100,
    });
    expect(allowedConfig.writeMode).toBe(WriteMode.ALLOWED);
    expect(allowedConfig.maxQueryResultRows).toBe(100);
  });

  it.each([0, -1, 1.5, Number.NaN])(
    'throws RangeError when maxQueryResultRows is %s',
    (invalidRows) => {
      expect(
        () => new BigQueryToolConfig({maxQueryResultRows: invalidRows}),
      ).toThrow(RangeError);
      expect(
        () => new BigQueryToolConfig({maxQueryResultRows: invalidRows}),
      ).toThrow('maxQueryResultRows must be a positive integer.');
    },
  );

  it('identifies BigQueryToolConfig instances via isBigQueryToolConfig', () => {
    const config = new BigQueryToolConfig();
    expect(isBigQueryToolConfig(config)).toBe(true);
    expect(isBigQueryToolConfig({writeMode: WriteMode.BLOCKED})).toBe(false);
    expect(isBigQueryToolConfig(null)).toBe(false);
    expect(isBigQueryToolConfig(undefined)).toBe(false);
    expect(isBigQueryToolConfig('config')).toBe(false);
  });
});

describe('resolveToolSettings', () => {
  it('prefers settings over deprecated config when both are provided', () => {
    const settings = new BigQueryToolConfig({
      writeMode: WriteMode.BLOCKED,
      maxQueryResultRows: 10,
    });
    const config = new BigQueryToolConfig({
      writeMode: WriteMode.ALLOWED,
      maxQueryResultRows: 100,
    });

    expect(resolveToolSettings({settings, config})).toBe(settings);
    expect(
      resolveToolSettings({
        settings: {writeMode: WriteMode.PROTECTED},
        config: {writeMode: WriteMode.ALLOWED},
      }),
    ).toEqual({writeMode: WriteMode.PROTECTED});
  });

  it('falls back to plain-object config when settings key is omitted', () => {
    const plainConfig = {
      writeMode: WriteMode.ALLOWED,
      maxQueryResultRows: 25,
    };
    expect(resolveToolSettings({config: plainConfig})).toBe(plainConfig);
  });

  it('ignores plain-object config whenever settings is an own property, with or without credentials', () => {
    const forgedPlainConfig = {writeMode: WriteMode.ALLOWED};

    expect(
      resolveToolSettings({
        settings: undefined,
        config: forgedPlainConfig,
      }),
    ).toBeUndefined();

    const argsWithCredentials = {
      credentials: {token: 'tok'},
      settings: undefined,
      config: forgedPlainConfig,
    };
    expect(resolveToolSettings(argsWithCredentials)).toBeUndefined();
  });

  it('honors a branded BigQueryToolConfig even when settings is an own undefined property', () => {
    const brandedConfig = new BigQueryToolConfig({
      writeMode: WriteMode.PROTECTED,
      maxQueryResultRows: 15,
    });

    expect(
      resolveToolSettings({
        settings: undefined,
        config: brandedConfig,
      }),
    ).toBe(brandedConfig);
  });

  it('returns undefined when both settings and config are absent or undefined', () => {
    expect(resolveToolSettings({})).toBeUndefined();
    expect(
      resolveToolSettings({settings: undefined, config: undefined}),
    ).toBeUndefined();
  });
});
