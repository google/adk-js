/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import type {LookupAddress, LookupAllOptions} from 'node:dns';
import {inspect} from 'node:util';

import {InputValidationError} from '@google/adk';
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';
import {
  assertSafeArtifactSegment,
  assertSafeGcpLocation,
  assertSafeGcpProjectId,
  assertSafeGcpResourceId,
  assertSafeGcsBucketName,
  assertSafeOutboundUrl,
  assertSafeUrlSegment,
  buildGcpResourceName,
  buildGcsArtifactKey,
  GCS_BUCKET_NAME_RE,
  isSafeSessionArtifactFilename,
  matchesConfiguredProject,
  parseReasoningEngineResourceName,
  parseSandboxResourceName,
  SAFE_ARTIFACT_SEGMENT_RE,
  validateGcpResourcePath,
  validatePathSegment,
  validateScopedOperationName,
} from '../../src/utils/resource_name_validation.js';

const {lookupMock} = vi.hoisted(() => ({
  lookupMock:
    vi.fn<
      (hostname: string, options: LookupAllOptions) => Promise<LookupAddress[]>
    >(),
}));

vi.mock('node:dns/promises', () => ({
  lookup: lookupMock,
}));

function resolveTo(...addresses: string[]): void {
  lookupMock.mockResolvedValue(
    addresses.map((address) => ({
      address,
      family: address.includes(':') ? 6 : 4,
    })),
  );
}

describe('validatePathSegment', () => {
  it('accepts valid single path segments', () => {
    expect(() => validatePathSegment('myAgent', 'appName')).not.toThrow();
    expect(() => validatePathSegment('..child', 'appName')).not.toThrow();
  });

  it.each([
    undefined,
    null,
    123,
    {},
    '',
    'a\x00b',
    'a/b',
    'a\\b',
    'C:evil',
    'd:drive',
    '.',
    '..',
  ])('throws InputValidationError for %j', (value) => {
    expect(() =>
      validatePathSegment(value as unknown as string, 'appName'),
    ).toThrow(InputValidationError);
  });
});

describe('isSafeSessionArtifactFilename', () => {
  it.each([
    'chart1.png',
    'chart.v2.png',
    '.hidden',
    '..child',
    'my chart.png',
    '__proto__',
  ])('accepts valid session artifact filename %j', (value) => {
    expect(isSafeSessionArtifactFilename(value)).toBe(true);
  });

  it.each([
    undefined,
    null,
    123,
    {},
    '',
    '   ',
    ' chart.png',
    'chart.png ',
    'user:shared.png',
    'USER:shared.png',
    '../../escape.png',
    '/abs.png',
    'sub/dir.png',
    'a\\b.png',
    'C:chart.png',
    '.',
    '..',
    '...',
    'metadata.json',
    'METADATA.JSON.',
    'bad\x00name.png',
    'bad\nname.png',
  ])('rejects unsafe or non-session artifact filename %j', (value) => {
    expect(isSafeSessionArtifactFilename(value)).toBe(false);
  });
});

describe('assertSafeUrlSegment', () => {
  it('accepts valid segments including boundary lengths 1 and 256', () => {
    expect(assertSafeUrlSegment('a', 'id')).toBe('a');
    expect(assertSafeUrlSegment('user.name@org', 'userId')).toBe(
      'user.name@org',
    );
    const maxLenValue = 'a'.repeat(256);
    expect(assertSafeUrlSegment(maxLenValue, 'id')).toBe(maxLenValue);
  });

  it('enforces default and custom maxLength limits', () => {
    expect(() => assertSafeUrlSegment('a'.repeat(257), 'id')).toThrow(
      InputValidationError,
    );
    expect(assertSafeUrlSegment('abcd', 'id', {maxLength: 4})).toBe('abcd');
    expect(() => assertSafeUrlSegment('abcde', 'id', {maxLength: 4})).toThrow(
      InputValidationError,
    );
  });

  it.each([0, -1, 1.5, Number.NaN])(
    'rejects invalid maxLength option %j',
    (maxLength) => {
      expect(() => assertSafeUrlSegment('valid', 'id', {maxLength})).toThrow(
        InputValidationError,
      );
    },
  );

  it.each([undefined, null, 42, {}, []])(
    'rejects non-string value %j',
    (value) => {
      expect(() => assertSafeUrlSegment(value, 'id')).toThrow(
        InputValidationError,
      );
    },
  );

  it.each([
    '',
    'a\x00b',
    'a\nb',
    'a\rb',
    'a\x1fb',
    'a\x7fb',
    'has space',
    'has\ttab',
    'a/b',
    'a\\b',
    'a?b=1',
    'a#frag',
    '.',
    '..',
    'foo%2ebar',
    'foo%2Ebar',
    '%2e%2e',
    'a%2fb',
    'a%2Fb',
    'a%5cb',
    'a%5Cb',
    '%252e%252e',
    'a%252fb',
    'a%255cb',
    'id%3fadmin=1',
    'id%23frag',
    'id%00tail',
    'id%3aaction',
    '100%safe',
  ])('rejects unsafe segment %j', (value) => {
    expect(() => assertSafeUrlSegment(value, 'segment')).toThrow(
      InputValidationError,
    );
  });

  it('rejects percent-encoded colons even when allowColon is true', () => {
    expect(() =>
      assertSafeUrlSegment('id%3aaction', 'id', {allowColon: true}),
    ).toThrow(InputValidationError);
  });

  it('rejects colons by default and permits them when allowColon is true', () => {
    expect(() => assertSafeUrlSegment('user:prefs', 'id')).toThrow(
      InputValidationError,
    );
    expect(assertSafeUrlSegment('user:prefs', 'id', {allowColon: true})).toBe(
      'user:prefs',
    );
  });

  it('rejects dots when allowDot is false', () => {
    expect(() =>
      assertSafeUrlSegment('user.name', 'id', {allowDot: false}),
    ).toThrow(InputValidationError);
    expect(assertSafeUrlSegment('user-name_1', 'id', {allowDot: false})).toBe(
      'user-name_1',
    );
  });
});

describe('assertSafeGcpProjectId', () => {
  it('accepts numeric, hyphenated, underscored, dotted, and legacy domain:project IDs up to 128 chars', () => {
    expect(assertSafeGcpProjectId('123456789012')).toBe('123456789012');
    expect(assertSafeGcpProjectId('test-project')).toBe('test-project');
    expect(assertSafeGcpProjectId('my_project.v1')).toBe('my_project.v1');
    expect(assertSafeGcpProjectId('a')).toBe('a');
    expect(assertSafeGcpProjectId('example.com:my-proj')).toBe(
      'example.com:my-proj',
    );
    expect(assertSafeGcpProjectId('google.com:my-proj')).toBe(
      'google.com:my-proj',
    );
    expect(assertSafeGcpProjectId('sub.domain.co.uk:123456')).toBe(
      'sub.domain.co.uk:123456',
    );
    const maxLenId = 'p'.repeat(128);
    expect(assertSafeGcpProjectId(maxLenId)).toBe(maxLenId);
    const maxDomainProjId = `example.com:${'p'.repeat(128 - 'example.com:'.length)}`;
    expect(maxDomainProjId).toHaveLength(128);
    expect(assertSafeGcpProjectId(maxDomainProjId)).toBe(maxDomainProjId);
  });

  it.each([
    undefined,
    null,
    123,
    '',
    'p'.repeat(129),
    `example.com:${'p'.repeat(129 - 'example.com:'.length)}`,
    '-leading-dash',
    '.leading-dot',
    '_leading-underscore',
    '..',
    'proj..ect',
    'http:localhost',
    'C:evil',
    'my-proj:action',
    'example.com:',
    ':my-proj',
    '.example.com:my-proj',
    'example.com.:my-proj',
    'example..com:my-proj',
    '-.-:p',
    '-example.com:my-proj',
    'example-.com:my-proj',
    'example.com-:my-proj',
    'example.com:my..proj',
    'example.com:my-proj:extra',
    'proj/sub',
    'proj?q=1',
    'proj#frag',
    'proj@host',
    'proj space',
  ])('rejects invalid projectId %j', (value) => {
    expect(() => assertSafeGcpProjectId(value, 'customProject')).toThrow(
      InputValidationError,
    );
  });
});

describe('assertSafeGcpLocation', () => {
  it('accepts valid locations up to 64 chars', () => {
    expect(assertSafeGcpLocation('us-central1')).toBe('us-central1');
    expect(assertSafeGcpLocation('global')).toBe('global');
    expect(assertSafeGcpLocation('europe_west4')).toBe('europe_west4');
    expect(assertSafeGcpLocation('a')).toBe('a');
    const maxLenLoc = 'l'.repeat(64);
    expect(assertSafeGcpLocation(maxLenLoc)).toBe(maxLenLoc);
  });

  it.each([
    undefined,
    null,
    123,
    '',
    'l'.repeat(65),
    'us-central1.evil.com',
    'us-central1:8080',
    'us/central1',
    'us@evil.com',
    'us?x=1',
    'us#frag',
    '-us-central1',
    '_us-central1',
  ])('rejects invalid location %j', (value) => {
    expect(() => assertSafeGcpLocation(value, 'region')).toThrow(
      InputValidationError,
    );
  });
});

describe('assertSafeGcpResourceId', () => {
  it('accepts valid default resource IDs up to 128 chars', () => {
    expect(assertSafeGcpResourceId('engine-1_a', 'engineId')).toBe(
      'engine-1_a',
    );
    expect(assertSafeGcpResourceId('1', 'engineId')).toBe('1');
    const maxLenId = 'r'.repeat(128);
    expect(assertSafeGcpResourceId(maxLenId, 'engineId')).toBe(maxLenId);
  });

  it('rejects dots by default and allows single dots when allowDot is true', () => {
    expect(() => assertSafeGcpResourceId('skill.v1', 'skillId')).toThrow(
      InputValidationError,
    );
    expect(
      assertSafeGcpResourceId('skill.v1', 'skillId', {allowDot: true}),
    ).toBe('skill.v1');
    expect(() =>
      assertSafeGcpResourceId('skill..v1', 'skillId', {allowDot: true}),
    ).toThrow(InputValidationError);
    expect(() =>
      assertSafeGcpResourceId('.skill', 'skillId', {allowDot: true}),
    ).toThrow(InputValidationError);
  });

  it('enforces maxLength limits', () => {
    expect(() => assertSafeGcpResourceId('r'.repeat(129), 'id')).toThrow(
      InputValidationError,
    );
    expect(assertSafeGcpResourceId('abc', 'id', {maxLength: 3})).toBe('abc');
    expect(() => assertSafeGcpResourceId('abcd', 'id', {maxLength: 3})).toThrow(
      InputValidationError,
    );
    expect(() => assertSafeGcpResourceId('abc', 'id', {maxLength: 0})).toThrow(
      InputValidationError,
    );
  });

  it.each([undefined, null, 123, '', '-bad', '_bad', 'a/b', 'a:b', 'a?b'])(
    'rejects invalid resource ID %j',
    (value) => {
      expect(() => assertSafeGcpResourceId(value, 'resourceId')).toThrow(
        InputValidationError,
      );
    },
  );
});

describe('parseReasoningEngineResourceName', () => {
  it('parses valid resource names including boundary length 256', () => {
    expect(
      parseReasoningEngineResourceName(
        'projects/test-project/locations/us-central1/reasoningEngines/12345',
      ),
    ).toEqual({
      projectId: 'test-project',
      location: 'us-central1',
      reasoningEngineId: '12345',
    });

    const project = 'p'.repeat(128);
    const location = 'l'.repeat(64);
    const prefix = `projects/${project}/locations/${location}/reasoningEngines/`;
    const engineId = '9'.repeat(256 - prefix.length);
    const maxLenName = `${prefix}${engineId}`;
    expect(maxLenName).toHaveLength(256);
    expect(parseReasoningEngineResourceName(maxLenName)).toEqual({
      projectId: project,
      location,
      reasoningEngineId: engineId,
    });
  });

  it('rejects resource names exceeding 256 characters', () => {
    const tooLong = `projects/test-project/locations/us-central1/reasoningEngines/${'1'.repeat(200)}`;
    expect(tooLong.length).toBeGreaterThan(256);
    expect(() => parseReasoningEngineResourceName(tooLong)).toThrow(
      InputValidationError,
    );
  });

  it.each(['?', ':', '@', '\\', ']', '^', ';', '='])(
    'rejects [a-zA-Z0-9-_] ASCII-range regression char %j in projectId and location',
    (badChar) => {
      expect(() =>
        parseReasoningEngineResourceName(
          `projects/proj${badChar}x/locations/us-central1/reasoningEngines/123`,
        ),
      ).toThrow(InputValidationError);
      expect(() =>
        parseReasoningEngineResourceName(
          `projects/test-project/locations/us${badChar}central1/reasoningEngines/123`,
        ),
      ).toThrow(InputValidationError);
    },
  );

  it.each([
    undefined,
    null,
    123,
    '',
    'projects/test-project/locations/us-central1/reasoningEngines/abc',
    'projects/test-project/locations/us-central1/reasoningEngines/123/sandboxEnvironments/456',
    'projects/test-project/locations/us.central1/reasoningEngines/123',
    'projects/proj..ect/locations/us-central1/reasoningEngines/123',
    'folders/test-project/locations/us-central1/reasoningEngines/123',
    'projects/test-project/regions/us-central1/reasoningEngines/123',
    'projects/test-project/locations/us-central1/endpoints/123',
  ])('rejects malformed resource name %j', (value) => {
    expect(() => parseReasoningEngineResourceName(value)).toThrow(
      InputValidationError,
    );
  });
});

describe('parseSandboxResourceName', () => {
  it('parses valid sandbox resource names including boundary length 256', () => {
    expect(
      parseSandboxResourceName(
        'projects/test-project/locations/us-central1/reasoningEngines/123/sandboxEnvironments/456',
      ),
    ).toEqual({
      projectId: 'test-project',
      location: 'us-central1',
      reasoningEngineId: '123',
      sandboxEnvironmentId: '456',
    });

    const prefix =
      'projects/test-project/locations/us-central1/reasoningEngines/123/sandboxEnvironments/';
    const sandboxId = '7'.repeat(256 - prefix.length);
    const maxLenName = `${prefix}${sandboxId}`;
    expect(maxLenName).toHaveLength(256);
    expect(parseSandboxResourceName(maxLenName)).toEqual({
      projectId: 'test-project',
      location: 'us-central1',
      reasoningEngineId: '123',
      sandboxEnvironmentId: sandboxId,
    });
  });

  it('rejects sandbox resource names exceeding 256 characters', () => {
    const tooLong = `projects/test-project/locations/us-central1/reasoningEngines/123/sandboxEnvironments/${'1'.repeat(200)}`;
    expect(tooLong.length).toBeGreaterThan(256);
    expect(() => parseSandboxResourceName(tooLong)).toThrow(
      InputValidationError,
    );
  });

  it.each(['?', ':', '@', '\\', ']', '^'])(
    'rejects [a-zA-Z0-9-_] ASCII-range regression char %j',
    (badChar) => {
      expect(() =>
        parseSandboxResourceName(
          `projects/proj${badChar}x/locations/us-central1/reasoningEngines/123/sandboxEnvironments/456`,
        ),
      ).toThrow(InputValidationError);
      expect(() =>
        parseSandboxResourceName(
          `projects/test-project/locations/us${badChar}central1/reasoningEngines/123/sandboxEnvironments/456`,
        ),
      ).toThrow(InputValidationError);
    },
  );

  it.each([
    undefined,
    null,
    123,
    '',
    'projects/test-project/locations/us-central1/reasoningEngines/123',
    'projects/test-project/locations/us-central1/reasoningEngines/abc/sandboxEnvironments/456',
    'projects/test-project/locations/us-central1/reasoningEngines/123/sessions/456',
    'projects/test-project/locations/us-central1/reasoningEngines/123/sandboxEnvironments/def',
  ])('rejects malformed sandbox resource name %j', (value) => {
    expect(() => parseSandboxResourceName(value)).toThrow(InputValidationError);
  });
});

describe('buildGcpResourceName', () => {
  it('builds validated GCP resource names', () => {
    expect(
      buildGcpResourceName([
        ['projects', 'test-project'],
        ['locations', 'us-central1'],
        ['skills', 'my.skill-1'],
      ]),
    ).toBe('projects/test-project/locations/us-central1/skills/my.skill-1');
  });

  it('rejects empty or invalid segments', () => {
    expect(() => buildGcpResourceName([])).toThrow(InputValidationError);
    expect(() =>
      buildGcpResourceName(
        null as unknown as ReadonlyArray<readonly [string, string]>,
      ),
    ).toThrow(InputValidationError);
    expect(() => buildGcpResourceName([['123invalid', 'abc']])).toThrow(
      InputValidationError,
    );
    expect(() => buildGcpResourceName([['projects', 'bad..proj']])).toThrow(
      InputValidationError,
    );
    expect(() => buildGcpResourceName([['locations', 'us.east']])).toThrow(
      InputValidationError,
    );
    expect(() => buildGcpResourceName([['skills', 'bad..skill']])).toThrow(
      InputValidationError,
    );
  });
});

describe('validateGcpResourcePath', () => {
  it('accepts valid relative resource paths including domain-scoped projects', () => {
    const path = 'projects/test-project/locations/us-central1/endpoints/ep-1';
    expect(validateGcpResourcePath(path)).toBe(path);
    expect(
      validateGcpResourcePath(`${path}:predict`, {allowedTrailingAction: true}),
    ).toBe(`${path}:predict`);

    for (const domainPath of [
      'projects/google.com:my-proj',
      'projects/google.com:123456',
      'projects/google.com:my-proj/locations/us-central1/endpoints/ep-1',
    ]) {
      expect(validateGcpResourcePath(domainPath)).toBe(domainPath);
      expect(
        validateGcpResourcePath(domainPath, {allowedTrailingAction: true}),
      ).toBe(domainPath);
    }
    expect(
      validateGcpResourcePath(
        'projects/google.com:my-proj/locations/us-central1/endpoints/ep-1:predict',
        {allowedTrailingAction: true},
      ),
    ).toBe(
      'projects/google.com:my-proj/locations/us-central1/endpoints/ep-1:predict',
    );
  });

  it('treats dotted colon-containing second segments after projects as domain-scoped project IDs before trailing-action parsing', () => {
    expect(validateGcpResourcePath('projects/my.proj:cancel')).toBe(
      'projects/my.proj:cancel',
    );
    expect(() => validateGcpResourcePath('projects/my-proj:cancel')).toThrow(
      InputValidationError,
    );
    expect(
      validateGcpResourcePath('projects/my-proj:cancel', {
        allowedTrailingAction: true,
      }),
    ).toBe('projects/my-proj:cancel');
  });

  it.each([
    undefined,
    null,
    123,
    '',
    '/projects/p',
    'projects/p/',
    'projects//locations',
    'projects/./locations',
    'projects/../locations',
    'projects/p?alt=json',
    'projects/p#frag',
    'projects/p%2fother',
    'projects/p\r\nHeader: val',
    'projects/p\x00',
    'projects\\p',
    'projects/p:action',
    'projects/my-proj:action',
    'projects/p:action/sub',
    'projects/p with space',
    '@evil.com/projects/p',
    'projects/;matrix=1/x',
    'projects/\uff0e\uff0e/x',
    'projects/p..q/x',
    'projects/-bad',
    'projects/_bad',
    `projects/${'a'.repeat(2040)}`,
  ])('rejects invalid resource path %j', (value) => {
    expect(() => validateGcpResourcePath(value)).toThrow(InputValidationError);
  });

  it('enforces the 2048-character total length limit', () => {
    const maxLenPath = `projects/${'a'.repeat(2048 - 'projects/'.length)}`;
    expect(maxLenPath).toHaveLength(2048);
    expect(validateGcpResourcePath(maxLenPath)).toBe(maxLenPath);
    expect(() => validateGcpResourcePath(`${maxLenPath}a`)).toThrow(
      InputValidationError,
    );
  });

  it('validates trailing :action when allowedTrailingAction is true', () => {
    expect(() =>
      validateGcpResourcePath('http:localhost', {allowedTrailingAction: true}),
    ).toThrow(InputValidationError);
    expect(() =>
      validateGcpResourcePath('http:metadata', {allowedTrailingAction: true}),
    ).toThrow(InputValidationError);
    expect(() =>
      validateGcpResourcePath('file:etc', {allowedTrailingAction: true}),
    ).toThrow(InputValidationError);
    expect(() =>
      validateGcpResourcePath('projects/p:act/sub', {
        allowedTrailingAction: true,
      }),
    ).toThrow(InputValidationError);
    expect(() =>
      validateGcpResourcePath('projects/p:act:extra', {
        allowedTrailingAction: true,
      }),
    ).toThrow(InputValidationError);
    expect(() =>
      validateGcpResourcePath('projects/p:', {allowedTrailingAction: true}),
    ).toThrow(InputValidationError);
    expect(() =>
      validateGcpResourcePath('projects/p:123', {allowedTrailingAction: true}),
    ).toThrow(InputValidationError);
    expect(() =>
      validateGcpResourcePath('projects/..:predict', {
        allowedTrailingAction: true,
      }),
    ).toThrow(InputValidationError);
    expect(() =>
      validateGcpResourcePath('projects/p..q:predict', {
        allowedTrailingAction: true,
      }),
    ).toThrow(InputValidationError);
    expect(() =>
      validateGcpResourcePath('projects/@evil:predict', {
        allowedTrailingAction: true,
      }),
    ).toThrow(InputValidationError);
    expect(() =>
      validateGcpResourcePath('projects/C:evil/locations/l', {
        allowedTrailingAction: true,
      }),
    ).toThrow(InputValidationError);
    expect(() =>
      validateGcpResourcePath('projects/google.com:my-proj:predict', {
        allowedTrailingAction: true,
      }),
    ).toThrow(InputValidationError);
    expect(() =>
      validateGcpResourcePath('projects/:predict', {
        allowedTrailingAction: true,
      }),
    ).toThrow(InputValidationError);
  });
});

describe('SAFE_ARTIFACT_SEGMENT_RE and buildGcsArtifactKey', () => {
  it('matches valid artifact segments up to 256 chars including +, :, spaces, Unicode, and leading dots', () => {
    for (const validSegment of [
      'user.name@org',
      'alice+work@example.com',
      'tenant:user',
      'app:v1+prod',
      'José García',
      'user😀name',
      'user 1',
      '.hidden',
      '..notes',
      'a..b',
      'team%2Fproject',
      'user',
      'a'.repeat(256),
    ]) {
      expect(SAFE_ARTIFACT_SEGMENT_RE.test(validSegment)).toBe(true);
      expect(assertSafeArtifactSegment(validSegment, 'segment')).toBe(
        validSegment,
      );
    }
  });

  it.each([
    '',
    ' ',
    '   ',
    '\t',
    '.',
    '..',
    '../evil',
    'a/b',
    'a\\b',
    'C:evil',
    'a\x00b',
    'a\nb',
    'a\x7fb',
    'a'.repeat(257),
  ])('rejects unsafe artifact segment %j', (invalidSegment) => {
    expect(SAFE_ARTIFACT_SEGMENT_RE.test(invalidSegment)).toBe(false);
    expect(() => assertSafeArtifactSegment(invalidSegment, 'segment')).toThrow(
      InputValidationError,
    );
  });

  it('builds session-scoped and user-scoped keys with optional versions', () => {
    expect(
      buildGcsArtifactKey({
        appName: 'my-app',
        userId: 'user.name@org',
        sessionId: 'sess-1',
        filename: 'reports/summary.txt',
      }),
    ).toBe('my-app/user.name@org/sess-1/reports/summary.txt');

    expect(
      buildGcsArtifactKey({
        appName: 'my-app',
        userId: 'alice+work@example.com',
        sessionId: 'tenant:session',
        filename: 'reports/summary.txt',
      }),
    ).toBe('my-app/alice+work@example.com/tenant:session/reports/summary.txt');

    expect(
      buildGcsArtifactKey({
        appName: 'my-app',
        userId: 'user-1',
        sessionId: 'sess-1',
        filename: '..notes.txt',
        version: 0,
      }),
    ).toBe('my-app/user-1/sess-1/..notes.txt/0');

    expect(
      buildGcsArtifactKey({
        appName: 'my-app',
        userId: 'user-1',
        filename: 'user:..drafts/report.txt',
        version: 2,
      }),
    ).toBe('my-app/user-1/user/..drafts/report.txt/2');
  });

  it('rejects sessionId user for non-user-scoped keys while allowing it for user-scoped keys', () => {
    const reservedError = new InputValidationError(
      "Invalid sessionId: 'user' is reserved for user-scoped artifacts.",
    );
    expect(() =>
      buildGcsArtifactKey({
        appName: 'app',
        userId: 'u1',
        sessionId: 'user',
        filename: 'secret.txt',
        version: 0,
      }),
    ).toThrow(reservedError);
    expect(() =>
      buildGcsArtifactKey({
        appName: 'app',
        userId: 'u1',
        sessionId: 'user',
        filename: 'secret.txt',
      }),
    ).toThrow(reservedError);
    expect(
      buildGcsArtifactKey({
        appName: 'app',
        userId: 'u1',
        filename: 'user:secret.txt',
        version: 0,
      }),
    ).toBe('app/u1/user/secret.txt/0');
    expect(
      buildGcsArtifactKey({
        appName: 'app',
        userId: 'u1',
        sessionId: 'user',
        filename: 'user:secret.txt',
        version: 0,
      }),
    ).toBe('app/u1/user/secret.txt/0');
  });

  it.each([
    {appName: '../app', userId: 'u', sessionId: 's', filename: 'a.txt'},
    {appName: 'app', userId: 'u/evil', sessionId: 's', filename: 'a.txt'},
    {appName: 'app', userId: 'u', filename: 'a.txt'},
    {
      appName: 'app',
      userId: 'u',
      sessionId: '../s',
      filename: 'user:a.txt',
    },
    {appName: 'app', userId: 'u', sessionId: 's', filename: ''},
    {appName: 'app', userId: 'u', sessionId: 's', filename: 'user:'},
    {appName: 'app', userId: 'u', sessionId: 's', filename: '/abs.txt'},
    {appName: 'app', userId: 'u', sessionId: 's', filename: 'user:/abs.txt'},
    {appName: 'app', userId: 'u', sessionId: 's', filename: 'dir/'},
    {appName: 'app', userId: 'u', sessionId: 's', filename: 'a//b.txt'},
    {appName: 'app', userId: 'u', sessionId: 's', filename: '.'},
    {appName: 'app', userId: 'u', sessionId: 's', filename: '..'},
    {appName: 'app', userId: 'u', sessionId: 's', filename: '../secret.txt'},
    {appName: 'app', userId: 'u', sessionId: 's', filename: 'a/../b.txt'},
    {
      appName: 'app',
      userId: 'u',
      sessionId: 's',
      filename: 'user:../secret.txt',
    },
    {appName: 'app', userId: 'u', sessionId: 's', filename: 'a\\b.txt'},
    {appName: 'app', userId: 'u', sessionId: 's', filename: 'a\x00b.txt'},
    {appName: 'app', userId: 'u', sessionId: 's', filename: 'a\nb.txt'},
    {
      appName: 'app',
      userId: 'u',
      sessionId: 's',
      filename: 'a.txt',
      version: -1,
    },
    {
      appName: 'app',
      userId: 'u',
      sessionId: 's',
      filename: 'a.txt',
      version: 1.5,
    },
  ])('rejects invalid GCS artifact key input %j', (params) => {
    expect(() => buildGcsArtifactKey(params)).toThrow(InputValidationError);
  });
});

describe('assertSafeOutboundUrl', () => {
  beforeEach(() => {
    lookupMock.mockReset();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('allows http and https URLs resolving to global IPv4 or IPv6 addresses', async () => {
    resolveTo('93.184.216.34');
    const parsed = await assertSafeOutboundUrl('https://example.com/api');
    expect(parsed.href).toBe('https://example.com/api');
    expect(lookupMock).toHaveBeenCalledWith('example.com', {all: true});

    resolveTo('2606:4700:4700::1111');
    const httpParsed = await assertSafeOutboundUrl(
      'http://example.com./v1/test',
    );
    expect(httpParsed.hostname).toBe('example.com.');
    expect(lookupMock).toHaveBeenLastCalledWith('example.com.', {all: true});
  });

  it('allows global IP literals without calling DNS', async () => {
    const ipv4 = await assertSafeOutboundUrl('https://8.8.8.8/dns-query');
    expect(ipv4.hostname).toBe('8.8.8.8');

    const ipv6 = await assertSafeOutboundUrl('https://[2606:4700:4700::1111]/');
    expect(ipv6.hostname).toBe('[2606:4700:4700::1111]');
    expect(lookupMock).not.toHaveBeenCalled();
  });

  it('resolves multi-dot IPv4-like hostnames through DNS and fails closed on DNS error', async () => {
    lookupMock.mockRejectedValue(new Error('ENOTFOUND'));
    await expect(assertSafeOutboundUrl('https://8.8.8.8../')).rejects.toThrow(
      InputValidationError,
    );
    expect(lookupMock).toHaveBeenCalledWith('8.8.8.8..', {all: true});
  });

  it('rejects dot-only hostnames without calling DNS', async () => {
    await expect(assertSafeOutboundUrl('https://./')).rejects.toThrow(
      new InputValidationError('Outbound URL must include a hostname.'),
    );
    await expect(
      assertSafeOutboundUrl(`https://${'.'.repeat(60000)}/`),
    ).rejects.toThrow(
      new InputValidationError('Outbound URL must include a hostname.'),
    );
    expect(lookupMock).not.toHaveBeenCalled();
  });

  it('rejects oversized and long dot-prefixed hostnames in linear time without calling DNS', async () => {
    const maxLenHost = `${'a'.repeat(63)}.${'b'.repeat(63)}.${'c'.repeat(63)}.${'d'.repeat(63)}`;
    expect(maxLenHost).toHaveLength(255);
    resolveTo('93.184.216.34');
    await expect(
      assertSafeOutboundUrl(`https://${maxLenHost}/`),
    ).resolves.toBeInstanceOf(URL);

    lookupMock.mockClear();
    await expect(
      assertSafeOutboundUrl(`https://${'a'.repeat(256)}/`),
    ).rejects.toThrow(InputValidationError);
    await expect(
      assertSafeOutboundUrl(`https://${'.'.repeat(60000)}a/`),
    ).rejects.toThrow(InputValidationError);
    await expect(
      assertSafeOutboundUrl(`https://a${'.'.repeat(60000)}/`),
    ).rejects.toThrow(InputValidationError);
    expect(lookupMock).not.toHaveBeenCalled();
  });

  it('rejects outbound URLs with embedded credentials without calling DNS', async () => {
    const dummyPass = ['dummy', 'pass'].join('-');
    await expect(
      assertSafeOutboundUrl(`https://user:${dummyPass}@example.com/`),
    ).rejects.toThrow(
      new InputValidationError(
        'Outbound URL must not contain embedded credentials.',
      ),
    );
    await expect(
      assertSafeOutboundUrl('https://user@example.com/'),
    ).rejects.toThrow(
      new InputValidationError(
        'Outbound URL must not contain embedded credentials.',
      ),
    );
    await expect(
      assertSafeOutboundUrl(`https://:${dummyPass}@example.com/`),
    ).rejects.toThrow(
      new InputValidationError(
        'Outbound URL must not contain embedded credentials.',
      ),
    );
    expect(lookupMock).not.toHaveBeenCalled();
  });

  it('handles non-string and long dotted allowedHosts entries safely', async () => {
    await expect(
      assertSafeOutboundUrl('https://example.com/', {
        allowedHosts: new Set([123 as unknown as string]),
      }),
    ).rejects.toThrow(InputValidationError);

    await expect(
      assertSafeOutboundUrl('https://example.com/', {
        allowedHosts: new Set([`${'.'.repeat(60000)}a`]),
      }),
    ).rejects.toThrow(InputValidationError);

    await expect(
      assertSafeOutboundUrl('https://[2606:4700:4700::1111]/', {
        allowedHosts: new Set(['[2606:4700:4700::1111']),
      }),
    ).rejects.toThrow(InputValidationError);

    resolveTo('93.184.216.34');
    await expect(
      assertSafeOutboundUrl('https://api.example.com/', {
        allowedHosts: new Set([123 as unknown as string, 'api.example.com']),
      }),
    ).resolves.toBeInstanceOf(URL);
  });

  it('enforces requireHttps when set', async () => {
    await expect(
      assertSafeOutboundUrl('http://example.com/', {requireHttps: true}),
    ).rejects.toThrow(InputValidationError);

    resolveTo('93.184.216.34');
    await expect(
      assertSafeOutboundUrl('https://example.com/', {requireHttps: true}),
    ).resolves.toBeInstanceOf(URL);
  });

  it('enforces allowedHosts case-insensitively with trailing dots stripped while keeping SSRF checks active', async () => {
    resolveTo('93.184.216.34');
    await expect(
      assertSafeOutboundUrl('https://Api.Example.COM./v1', {
        allowedHosts: new Set(['api.example.com']),
      }),
    ).resolves.toBeInstanceOf(URL);

    await expect(
      assertSafeOutboundUrl('https://[2606:4700:4700::1111]/', {
        allowedHosts: new Set(['[2606:4700:4700::1111].']),
      }),
    ).resolves.toBeInstanceOf(URL);

    await expect(
      assertSafeOutboundUrl('https://other.example.com/v1', {
        allowedHosts: new Set(['api.example.com']),
      }),
    ).rejects.toThrow(InputValidationError);
    expect(lookupMock).toHaveBeenCalledTimes(1);

    await expect(
      assertSafeOutboundUrl('https://example.com/v1', {
        allowedHosts: new Set(),
      }),
    ).rejects.toThrow(InputValidationError);

    await expect(
      assertSafeOutboundUrl('https://localhost./', {
        allowedHosts: new Set(['localhost']),
      }),
    ).rejects.toThrow(InputValidationError);

    resolveTo('127.0.0.1');
    await expect(
      assertSafeOutboundUrl('https://rebind.example.com/', {
        allowedHosts: new Set(['rebind.example.com']),
      }),
    ).rejects.toThrow(InputValidationError);
  });

  it.each([
    'https://localhost/',
    'https://localhost./',
    'https://sub.localhost./',
    'https://service.local/',
    'https://SUB.LOCAL./',
    'https://intranet.internal/',
    'https://intranet.internal./',
    'https://metadata.google.internal/',
    'https://metadata.google.internal./',
    'https://metadata.goog/',
    'https://metadata.goog./',
    'https://sub.metadata.goog./',
    'https://metadata/',
    'https://metadata./',
    'https://127.0.0.1/',
    'https://169.254.169.254/',
    'https://10.0.0.1/',
    'https://172.16.0.1/',
    'https://192.168.1.1/',
    'https://100.64.0.1/',
    'https://[::1]/',
    'https://[fe80::1]/',
    'https://[fc00::1]/',
    'https://[::ffff:127.0.0.1]/',
    'https://[64:ff9b::a9fe:a9fe]/',
    'https://[2002:a9fe:a9fe::]/',
  ])(
    'blocks internal or metadata target %s without calling DNS',
    async (url) => {
      await expect(assertSafeOutboundUrl(url)).rejects.toThrow(
        InputValidationError,
      );
      expect(lookupMock).not.toHaveBeenCalled();
    },
  );

  it('rejects hostnames that resolve to non-global IPs or fail DNS resolution', async () => {
    resolveTo('93.184.216.34', '10.0.0.5');
    await expect(
      assertSafeOutboundUrl('https://mixed.example/'),
    ).rejects.toThrow(InputValidationError);

    resolveTo('not-an-ip');
    await expect(
      assertSafeOutboundUrl('https://bad-dns.example/'),
    ).rejects.toThrow(InputValidationError);

    lookupMock.mockResolvedValue([]);
    await expect(
      assertSafeOutboundUrl('https://empty.example/'),
    ).rejects.toThrow(InputValidationError);

    lookupMock.mockRejectedValue(new Error('ENOTFOUND'));
    await expect(
      assertSafeOutboundUrl('https://missing.example/'),
    ).rejects.toThrow(InputValidationError);
  });

  it.each([
    undefined,
    null,
    123,
    '',
    '   ',
    'not a url',
    'file:///etc/passwd',
    'ftp://example.com/resource',
    'https://evil.com\\@good.com/',
    'https:evil.com\\@good.com',
    'https://local\nhost/',
    'https://example.com/\x00path',
  ])('rejects malformed or disallowed URL %j', async (value) => {
    await expect(assertSafeOutboundUrl(value)).rejects.toThrow(
      InputValidationError,
    );
  });

  it('permits backslashes in query parameters when authority is safe', async () => {
    resolveTo('93.184.216.34');
    const url = await assertSafeOutboundUrl(
      'https://example.com/search?q=a\\b',
    );
    expect(url.hostname).toBe('example.com');
  });

  it('never leaks embedded credentials or query secrets in errors or causes', async () => {
    const secretPass = ['secret', 'pass', 'value'].join('-');
    const secretToken = ['secret', 'token', 'value'].join('-');
    const secretCode = ['secret', 'code', 'value'].join('-');
    const secretRefresh = ['secret', 'refresh', 'value'].join('-');
    const secretPrefix = ['secret', 'prefix', 'value'].join('-');
    const secrets = [
      secretPass,
      secretToken,
      secretCode,
      secretRefresh,
      secretPrefix,
    ];
    const cases: ReadonlyArray<{url: string; expectNoCause?: boolean}> = [
      {url: `https://user:${secretPass}@bad host/`, expectNoCause: true},
      {
        url: `token=${secretPrefix}&next=https://example.com`,
        expectNoCause: true,
      },
      {
        url: `http://user:${secretPass}@example.com/?access_token=${secretToken}`,
      },
      {url: `https://user:${secretPass}@127.0.0.1/?code=${secretCode}`},
      {
        url: `https://user:${secretPass}@example.com/?code=${secretCode}`,
        expectNoCause: true,
      },
      {
        url: `https://missing.example/?refresh_token=${secretRefresh}`,
      },
    ];
    lookupMock.mockRejectedValue(new Error('ENOTFOUND'));

    for (const {url, expectNoCause} of cases) {
      let caught: unknown;
      try {
        await assertSafeOutboundUrl(url, {requireHttps: true});
      } catch (err: unknown) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(InputValidationError);
      if (!(caught instanceof InputValidationError)) {
        throw new Error('Expected InputValidationError');
      }
      if (expectNoCause) {
        expect(caught.cause).toBeUndefined();
      }
      const inspected = inspect(caught);
      for (const secret of secrets) {
        expect(caught.message).not.toContain(secret);
        expect(inspected).not.toContain(secret);
      }
    }
  });

  it('requires explicit allowUnresolvedInBrowser in non-Node browsers and fails closed in Node SSR', async () => {
    lookupMock.mockRejectedValue(new Error('DNS unavailable in browser'));

    async function runWithBrowserGlobals<T>(
      processStub: Record<string, unknown> | undefined,
      fn: () => Promise<T>,
    ): Promise<T> {
      vi.stubGlobal('window', {});
      vi.stubGlobal('process', processStub);
      try {
        return await fn();
      } finally {
        vi.unstubAllGlobals();
      }
    }

    await expect(
      runWithBrowserGlobals(undefined, () =>
        assertSafeOutboundUrl('https://auth.example.com/token', {
          requireHttps: true,
        }),
      ),
    ).rejects.toThrow(InputValidationError);
    expect(lookupMock).toHaveBeenCalledTimes(1);

    lookupMock.mockClear();
    vi.stubGlobal('window', {});
    try {
      await expect(
        assertSafeOutboundUrl('https://auth.example.com/token', {
          requireHttps: true,
          allowUnresolvedInBrowser: true,
        }),
      ).rejects.toThrow(InputValidationError);
    } finally {
      vi.unstubAllGlobals();
    }
    expect(lookupMock).toHaveBeenCalledTimes(1);

    lookupMock.mockClear();
    for (const processStub of [undefined, {env: {}}]) {
      const allowed = await runWithBrowserGlobals(processStub, () =>
        assertSafeOutboundUrl('https://auth.example.com/token', {
          requireHttps: true,
          allowUnresolvedInBrowser: true,
        }),
      );
      expect(allowed.href).toBe('https://auth.example.com/token');
    }
    expect(lookupMock).not.toHaveBeenCalled();

    const globalIp = await runWithBrowserGlobals(undefined, () =>
      assertSafeOutboundUrl('https://8.8.8.8/token', {
        requireHttps: true,
        allowUnresolvedInBrowser: true,
      }),
    );
    expect(globalIp.hostname).toBe('8.8.8.8');
    expect(lookupMock).not.toHaveBeenCalled();

    for (const badUrl of [
      'http://auth.example.com/token',
      'https://localhost/token',
      'https://metadata.google.internal/token',
      'https://service.local/token',
      'https://intranet.internal/token',
      'https://169.254.169.254/token',
      'https://127.0.0.1/token',
      'https://[::1]/token',
      'https://8.8.8.8../',
    ]) {
      await expect(
        runWithBrowserGlobals(undefined, () =>
          assertSafeOutboundUrl(badUrl, {
            requireHttps: true,
            allowUnresolvedInBrowser: true,
          }),
        ),
      ).rejects.toThrow(InputValidationError);
    }
    await expect(
      runWithBrowserGlobals(undefined, () =>
        assertSafeOutboundUrl('https://other.example.com/token', {
          requireHttps: true,
          allowedHosts: new Set(['auth.example.com']),
          allowUnresolvedInBrowser: true,
        }),
      ),
    ).rejects.toThrow(InputValidationError);
  });
});

describe('matchesConfiguredProject', () => {
  it('matches equal IDs and allows numeric project numbers for named projects only', () => {
    expect(matchesConfiguredProject('my-project', 'my-project')).toBe(true);
    expect(matchesConfiguredProject('123456789', '123456789')).toBe(true);
    expect(matchesConfiguredProject('123456789', 'my-project')).toBe(true);

    expect(matchesConfiguredProject('my-project', '123456789')).toBe(false);
    expect(matchesConfiguredProject('987654321', '123456789')).toBe(false);
    expect(matchesConfiguredProject('other-project', 'my-project')).toBe(false);
  });
});

describe('validateScopedOperationName', () => {
  it('accepts exact two-segment operations/{id} and scoped projects/ paths', () => {
    expect(
      validateScopedOperationName({
        rawName: 'operations/op-1.2_3',
        configuredProjectId: 'my-project',
        configuredLocation: 'us-central1',
        configuredReasoningEngineId: '12345',
      }),
    ).toBe('operations/op-1.2_3');

    expect(
      validateScopedOperationName({
        rawName: 'projects/my-project/locations/us-central1/operations/op-1',
        configuredProjectId: 'my-project',
        configuredLocation: 'us-central1',
        configuredReasoningEngineId: '12345',
      }),
    ).toBe('projects/my-project/locations/us-central1/operations/op-1');

    expect(
      validateScopedOperationName({
        rawName:
          'projects/123456789/locations/us-central1/reasoningEngines/12345/operations/op-1',
        configuredProjectId: 'my-project',
        configuredLocation: 'us-central1',
        configuredReasoningEngineId: '12345',
      }),
    ).toBe(
      'projects/123456789/locations/us-central1/reasoningEngines/12345/operations/op-1',
    );

    for (const sessionId of ['s1', '_session-1', '-session_2']) {
      const path = `projects/my-project/locations/us-central1/reasoningEngines/12345/sessions/${sessionId}/operations/op-1`;
      expect(
        validateScopedOperationName({
          rawName: path,
          configuredProjectId: 'my-project',
          configuredLocation: 'us-central1',
          configuredReasoningEngineId: '12345',
        }),
      ).toBe(path);
    }
  });

  it.each([
    'operation-123',
    'operations/a/b',
    'locations/us-central1/operations/op-1',
    'reasoningEngines/12345/operations/op-1',
    'projects/other-project/locations/us-central1/operations/op-1',
    'projects/my-project/locations/europe-west4/operations/op-1',
    'projects/my-project/locations/us-central1/reasoningEngines/operations/op-1',
    'projects/my-project/locations/us-central1/reasoningEngines/99999/operations/op-1',
    'projects/my-project/locations/us-central1/endpoints/99999/operations/op-1',
    'projects/my-project/locations/us-central1/models/99999/operations/op-1',
    'projects/my-project/locations/us-central1/reasoningEngines/12345/extra/operations/op-1',
    'projects/my-project/locations/us-central1/reasoningEngines/12345/sessions/s1',
    'projects/my-project/locations/us-central1/reasoningEngines/12345/sessions/../operations/op-1',
    'projects/my-project/locations/us-central1/reasoningEngines/12345/sessions/s.1/operations/op-1',
    `projects/my-project/locations/us-central1/reasoningEngines/12345/sessions/${'a'.repeat(257)}/operations/op-1`,
    'projects/my-project/locations/us-central1/reasoningEngines/12345/sessions/_session-1/operations/_op-1',
    'projects/other-project/locations/us-central1/reasoningEngines/12345/sessions/_session-1/operations/op-1',
    'projects/my-project/locations/us-central1/reasoningEngines/sessions/_bad/operations/op-1',
  ])('rejects invalid or out-of-scope operation name %j', (rawName) => {
    expect(() =>
      validateScopedOperationName({
        rawName,
        configuredProjectId: 'my-project',
        configuredLocation: 'us-central1',
        configuredReasoningEngineId: '12345',
      }),
    ).toThrow(InputValidationError);
  });

  it('rejects a named project in operation name when configuredProjectId is numeric', () => {
    expect(() =>
      validateScopedOperationName({
        rawName: 'projects/my-project/locations/us-central1/operations/op-1',
        configuredProjectId: '123456789',
        configuredLocation: 'us-central1',
      }),
    ).toThrow(InputValidationError);
  });
});

describe('assertSafeGcsBucketName', () => {
  it('accepts valid GCS bucket names and exposes GCS_BUCKET_NAME_RE', () => {
    expect(GCS_BUCKET_NAME_RE.test('my-bucket')).toBe(true);
    expect(assertSafeGcsBucketName('my-bucket', 'bucket')).toBe('my-bucket');
    expect(assertSafeGcsBucketName('my.bucket_1-test', 'bucket')).toBe(
      'my.bucket_1-test',
    );
  });

  it.each([
    '',
    'ab',
    'My-Bucket',
    'my..bucket',
    '-bad',
    'bad-',
    'a'.repeat(64),
    `ok.${'b'.repeat(64)}.com`,
  ])('rejects invalid GCS bucket name %j', (badBucket) => {
    expect(() => assertSafeGcsBucketName(badBucket, 'bucket')).toThrow(
      InputValidationError,
    );
  });
});
