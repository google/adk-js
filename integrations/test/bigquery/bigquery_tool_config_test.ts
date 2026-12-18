/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {InputValidationError} from '@google/adk';
import {
  BigQueryToolConfig,
  isBigQueryToolConfig,
  WriteMode,
} from '@google/adk-integrations';
import {describe, expect, it} from 'vitest';

import {
  resolveToolSettings,
  resolveValidatedBigQueryConfig,
  validateApplicationName,
} from '../../src/bigquery/config.js';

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

  it.each([0, -1, 1.5, Number.NaN, Number.MAX_SAFE_INTEGER + 1, 1e21])(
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

  it('defaults applicationName, computeProjectId, and location to undefined', () => {
    const config = new BigQueryToolConfig();
    expect(config.applicationName).toBeUndefined();
    expect(config.computeProjectId).toBeUndefined();
    expect(config.location).toBeUndefined();
  });

  it('stores explicit applicationName, computeProjectId, and location', () => {
    const config = new BigQueryToolConfig({
      applicationName: 'my-agent',
      computeProjectId: 'my-compute-project',
      location: 'us-central1',
    });

    expect(config.applicationName).toBe('my-agent');
    expect(config.computeProjectId).toBe('my-compute-project');
    expect(config.location).toBe('us-central1');
  });

  it('normalizes empty applicationName, computeProjectId, and location strings to undefined', () => {
    const config = new BigQueryToolConfig({
      applicationName: '',
      computeProjectId: '',
      location: '',
    });

    expect(config.applicationName).toBeUndefined();
    expect(config.computeProjectId).toBeUndefined();
    expect(config.location).toBeUndefined();
  });

  it('throws InputValidationError when applicationName contains spaces, control, or non-ASCII characters', () => {
    expect(() => new BigQueryToolConfig({applicationName: 'my agent'})).toThrow(
      InputValidationError,
    );
    expect(() => new BigQueryToolConfig({applicationName: 'my agent'})).toThrow(
      'Application name should not contain spaces.',
    );

    for (const invalid of [
      'my\tagent',
      'my\nagent',
      'my\x00agent',
      'my\u0085agent',
      'my\u00a0agent',
      'agent-é',
      'agent-日本',
    ]) {
      expect(() => new BigQueryToolConfig({applicationName: invalid})).toThrow(
        InputValidationError,
      );
      expect(() => new BigQueryToolConfig({applicationName: invalid})).toThrow(
        'Application name must contain only printable ASCII characters without whitespace.',
      );
    }
  });

  it.each(['bad:proj', 'proj..bad', '   ', 'a'.repeat(129)])(
    'throws InputValidationError when computeProjectId is %j',
    (invalidProjectId) => {
      expect(
        () => new BigQueryToolConfig({computeProjectId: invalidProjectId}),
      ).toThrow(InputValidationError);
    },
  );

  it.each(['bad location', 'us/central1', '   ', 'a'.repeat(65)])(
    'throws InputValidationError when location is %j',
    (invalidLocation) => {
      expect(() => new BigQueryToolConfig({location: invalidLocation})).toThrow(
        InputValidationError,
      );
    },
  );

  it('throws TypeError when BigQueryToolConfig receives non-object options', () => {
    expect(() => Reflect.construct(BigQueryToolConfig, [null])).toThrow(
      TypeError,
    );
    expect(() => Reflect.construct(BigQueryToolConfig, [[]])).toThrow(
      TypeError,
    );
  });

  it('throws InputValidationError when unknown option keys are provided to BigQueryToolConfig', () => {
    const invalidInputs: unknown[] = [
      {nonExistentField: 'some value'},
      {compute_project_id: 'my-compute-project'},
      {computeProjectID: 'my-compute-project'},
      {nonExistentField: undefined},
      JSON.parse('{"__proto__":{"polluted":true}}'),
      JSON.parse('{"constructor":{}}'),
      JSON.parse('{"prototype":{}}'),
    ];

    for (const input of invalidInputs) {
      expect(() => Reflect.construct(BigQueryToolConfig, [input])).toThrow(
        InputValidationError,
      );
      expect(() => Reflect.construct(BigQueryToolConfig, [input])).toThrow(
        /Unknown BigQueryToolConfig option\(s\):/,
      );
      expect(() =>
        Reflect.apply(resolveValidatedBigQueryConfig, undefined, [
          {settings: input},
        ]),
      ).toThrow(InputValidationError);
    }
  });

  it('allows known optional BigQueryToolConfig keys with undefined values', () => {
    const config = new BigQueryToolConfig({
      writeMode: undefined,
      maximumBytesBilled: undefined,
      maxQueryResultRows: undefined,
      applicationName: undefined,
      computeProjectId: undefined,
      location: undefined,
    });

    expect(config.writeMode).toBe(WriteMode.BLOCKED);
    expect(config.maximumBytesBilled).toBeUndefined();
    expect(config.maxQueryResultRows).toBe(50);
    expect(config.applicationName).toBeUndefined();
    expect(config.computeProjectId).toBeUndefined();
    expect(config.location).toBeUndefined();
  });

  it('defaults maximumBytesBilled to undefined and accepts the 10 MiB minimum', () => {
    expect(new BigQueryToolConfig().maximumBytesBilled).toBeUndefined();
    expect(
      new BigQueryToolConfig({maximumBytesBilled: 10_485_760})
        .maximumBytesBilled,
    ).toBe(10_485_760);
  });

  it.each([
    [10_485_759, 'must be set >= 10485760'],
    [0, 'must be set >= 10485760'],
    [-1, 'must be set >= 10485760'],
    [1.5, 'must be a safe integer.'],
    [Number.NaN, 'must be a safe integer.'],
    [Number.MAX_SAFE_INTEGER + 1, 'must be a safe integer.'],
  ])(
    'throws RangeError when maximumBytesBilled is %s',
    (invalidBytes, message) => {
      expect(
        () => new BigQueryToolConfig({maximumBytesBilled: invalidBytes}),
      ).toThrow(RangeError);
      expect(() =>
        resolveValidatedBigQueryConfig({
          settings: {maximumBytesBilled: invalidBytes},
        }),
      ).toThrow(`maximumBytesBilled ${message}`);
    },
  );
});

describe('validateApplicationName', () => {
  it('returns valid application names and normalizes empty or undefined values', () => {
    expect(validateApplicationName()).toBeUndefined();
    expect(validateApplicationName('')).toBeUndefined();
    expect(validateApplicationName('my-agent_1')).toBe('my-agent_1');
  });

  it('throws TypeError for non-string values', () => {
    expect(() =>
      Reflect.apply(validateApplicationName, undefined, [123]),
    ).toThrow(TypeError);
    expect(() =>
      Reflect.apply(validateApplicationName, undefined, [null]),
    ).toThrow(TypeError);
  });

  it('throws InputValidationError for spaces, whitespace, control, and non-ASCII characters', () => {
    expect(() => validateApplicationName('my agent')).toThrow(
      'Application name should not contain spaces.',
    );
    expect(() => validateApplicationName('   ')).toThrow(
      'Application name should not contain spaces.',
    );
    expect(() => validateApplicationName('my\r\nagent')).toThrow(
      'Application name must contain only printable ASCII characters without whitespace.',
    );
    expect(() => validateApplicationName('my\x7fagent')).toThrow(
      'Application name must contain only printable ASCII characters without whitespace.',
    );
    expect(() => validateApplicationName('agent-日本')).toThrow(
      'Application name must contain only printable ASCII characters without whitespace.',
    );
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
