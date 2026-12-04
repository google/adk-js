/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {afterEach, describe, expect, it, vi} from 'vitest';
import {
  assertSafeDockerfileToken,
  assertValidDeployAuthToken,
  createDockerFileContent,
  type CreateDockerFileContentOptions,
  spawnAsync,
  supportsKebabCaseCliFlags,
  warnIfWithUi,
  WITH_UI_WARNING_MESSAGE,
} from '../../src/cli/deploy/deploy_utils.js';

const spawnMock = vi.fn();

vi.mock('node:child_process', () => ({
  exec: vi.fn(),
  spawn: (command: string, args: string[], options: unknown) =>
    spawnMock(command, args, options),
}));

function mockChildProcess() {
  return {
    on: vi.fn((name: string, cb: (code: number) => void) => {
      if (name === 'close') {
        process.nextTick(() => cb(0));
      }
    }),
  };
}

function setPlatform(platform: typeof process.platform) {
  Object.defineProperty(process, 'platform', {
    value: platform,
    configurable: true,
  });
}

describe('spawnAsync', () => {
  const originalPlatform = process.platform;

  afterEach(() => {
    setPlatform(originalPlatform);
    vi.clearAllMocks();
  });

  it('runs the command through a shell on Windows so .cmd shims like gcloud resolve', async () => {
    setPlatform('win32');
    spawnMock.mockReturnValue(mockChildProcess());

    await spawnAsync('gcloud', ['version'], {stdio: 'inherit'});

    expect(spawnMock).toHaveBeenCalledWith('gcloud', ['version'], {
      stdio: 'inherit',
      shell: true,
    });
  });

  it('does not use a shell on non-Windows platforms', async () => {
    setPlatform('linux');
    spawnMock.mockReturnValue(mockChildProcess());

    await spawnAsync('gcloud', ['version'], {stdio: 'inherit'});

    expect(spawnMock).toHaveBeenCalledWith('gcloud', ['version'], {
      stdio: 'inherit',
      shell: false,
    });
  });
});

describe('assertSafeDockerfileToken', () => {
  it.each(['.', '..'])('rejects traversal segment %j', (token) => {
    expect(() => assertSafeDockerfileToken(token, 'appName')).toThrow(
      /Invalid appName/,
    );
  });

  it('accepts valid identifiers with embedded dots', () => {
    expect(() =>
      assertSafeDockerfileToken('my-agent_v2.1', 'appName'),
    ).not.toThrow();
  });
});

describe('createDockerFileContent auth and dev-route options', () => {
  const baseOptions: CreateDockerFileContentOptions = {
    appName: 'my-agent',
    project: 'my-project',
    region: 'us-central1',
    port: 8080,
    withUi: false,
    logLevel: 'info',
  };

  it('omits --allow-unauthenticated-api and --enable-dev-routes by default', () => {
    const content = createDockerFileContent(baseOptions);
    expect(content).not.toContain('--allow-unauthenticated-api');
    expect(content).not.toContain('--allow_unauthenticated_api');
    expect(content).not.toContain('--enable-dev-routes');
    expect(content).not.toContain('--enable_dev_routes');
  });

  it('appends --allow-unauthenticated-api only when allowUnauthenticated is true', () => {
    const allowed = createDockerFileContent({
      ...baseOptions,
      allowUnauthenticated: true,
    });
    const disallowed = createDockerFileContent({
      ...baseOptions,
      allowUnauthenticated: false,
    });
    expect(allowed).toContain('--allow-unauthenticated-api');
    expect(allowed).not.toContain('--allow_unauthenticated_api');
    expect(disallowed).not.toContain('--allow-unauthenticated-api');
    expect(disallowed).not.toContain('--allow_unauthenticated_api');
  });

  it('appends --enable-dev-routes when enableDevRoutes is true and withUi is false', () => {
    const content = createDockerFileContent({
      ...baseOptions,
      withUi: false,
      enableDevRoutes: true,
    });
    expect(content).toContain('npx adk api_server');
    expect(content).toContain('--enable-dev-routes');
    expect(content).not.toContain('--enable_dev_routes');
  });

  it('falls back to snake_case auth and dev-route flags when adkVersion < 2.5.0', () => {
    const content = createDockerFileContent({
      ...baseOptions,
      adkVersion: '2.4.0',
      allowUnauthenticated: true,
      enableDevRoutes: true,
    });
    expect(content).toContain('--allow_unauthenticated_api');
    expect(content).toContain('--enable_dev_routes');
    expect(content).not.toContain('--allow-unauthenticated-api');
    expect(content).not.toContain('--enable-dev-routes');
  });

  it('omits --enable-dev-routes when withUi is true', () => {
    const content = createDockerFileContent({
      ...baseOptions,
      withUi: true,
      enableDevRoutes: true,
    });
    expect(content).toContain('npx adk web');
    expect(content).not.toContain('--enable-dev-routes');
    expect(content).not.toContain('--enable_dev_routes');
  });
});

describe('assertValidDeployAuthToken', () => {
  it.each(['valid-token_123', '  padded-token  ', 'token,with,comma'])(
    'accepts printable ASCII bearer token %j',
    (token) => {
      expect(() =>
        assertValidDeployAuthToken(token, '--auth-token'),
      ).not.toThrow();
    },
  );

  it.each([
    {label: 'empty string', value: ''},
    {label: 'whitespace-only', value: '   \t '},
    {label: 'internal space', value: 'secret-tok with spaces'},
    {label: 'newline', value: 'secret-tok\nbar'},
    {label: 'trailing newline', value: 'secret-tok\n'},
    {label: 'carriage return', value: 'secret-tok\rbar'},
    {label: 'null byte', value: 'secret-tok\x00bar'},
    {label: 'DEL byte', value: 'secret-tok\x7fbar'},
    {label: 'non-ASCII character', value: 'secret-tok-café'},
  ])(
    'rejects invalid token ($label) without echoing the raw token',
    ({value}) => {
      let errorMessage = '';
      try {
        assertValidDeployAuthToken(value, '--auth-token');
      } catch (error: unknown) {
        if (error instanceof Error) {
          errorMessage = error.message;
        }
      }

      expect(errorMessage).toContain('Invalid --auth-token');
      if (value.trim().length > 0) {
        expect(errorMessage).not.toContain(value);
        expect(errorMessage).not.toContain('secret-tok');
      }
    },
  );
});

describe('warnIfWithUi', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('logs the development warning via console.warn when withUi is true', () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});

    warnIfWithUi(true);

    expect(warnSpy).toHaveBeenCalledTimes(1);
    expect(warnSpy).toHaveBeenCalledWith(WITH_UI_WARNING_MESSAGE);
  });

  it('invokes a custom warn callback only when withUi is true', () => {
    const customWarn = vi.fn();

    warnIfWithUi(false, customWarn);
    expect(customWarn).not.toHaveBeenCalled();

    warnIfWithUi(true, customWarn);
    expect(customWarn).toHaveBeenCalledTimes(1);
    expect(customWarn).toHaveBeenCalledWith(WITH_UI_WARNING_MESSAGE);
  });
});

describe('supportsKebabCaseCliFlags', () => {
  it.each([
    '2.5.0',
    '2.5.1',
    '2.5.0-rc.1',
    '2.6.0',
    '3',
    '3.0.0',
    '^2.5.0',
    '~2.5.0',
    'v2.5.0',
    'latest',
    'next',
  ])('returns true for %s', (adkVersion) => {
    expect(supportsKebabCaseCliFlags(adkVersion)).toBe(true);
  });

  it.each([
    '2.4.0',
    '2.4.9',
    '2.0.0',
    '1',
    '1.2.3',
    '1.0.0',
    '0.9.0',
    '^2.4.0',
    '~2.4',
    'v2.4.0',
    'v1.9.0',
  ])('returns false for %s', (adkVersion) => {
    expect(supportsKebabCaseCliFlags(adkVersion)).toBe(false);
  });
});
