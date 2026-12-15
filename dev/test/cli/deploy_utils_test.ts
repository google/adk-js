/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {InputValidationError} from '@google/adk';
import {statSync} from 'node:fs';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';
import {
  assertSafeDockerfileToken,
  assertSafeTempFolder,
  assertValidDeployAuthToken,
  createDockerFileContent,
  type CreateDockerFileContentOptions,
  resolveDefaultFromGcloudConfig,
  spawnAsync,
  warnIfWithUi,
  WITH_UI_WARNING_MESSAGE,
} from '../../src/cli/deploy/deploy_utils.js';
import {createSpawnChild} from './deploy_test_utils.js';

const spawnMock = vi.fn();

vi.mock('node:os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:os')>();
  const homedir = vi.fn(() => actual.homedir());
  const mockedOs = {
    ...actual,
    homedir,
  };
  return {
    ...mockedOs,
    default: mockedOs,
  };
});

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  const lstat = vi.fn((...args: Parameters<typeof actual.lstat>) =>
    actual.lstat(...args),
  );
  const readlink = vi.fn((...args: Parameters<typeof actual.readlink>) =>
    actual.readlink(...args),
  );
  const realpath = vi.fn((...args: Parameters<typeof actual.realpath>) =>
    actual.realpath(...args),
  );
  const stat = vi.fn((...args: Parameters<typeof actual.stat>) =>
    actual.stat(...args),
  );
  const mockedFs = {
    ...actual,
    lstat,
    readlink,
    realpath,
    stat,
  };
  return {
    ...mockedFs,
    default: mockedFs,
  };
});

vi.mock('node:child_process', () => ({
  spawn: (command: string, args: string[], options: unknown) =>
    spawnMock(command, args, options),
}));

function setPlatform(platform: typeof process.platform) {
  Object.defineProperty(process, 'platform', {
    value: platform,
    configurable: true,
  });
}

describe('spawnAsync', () => {
  const originalPlatform = process.platform;
  const regularFileStat = statSync(process.execPath);

  beforeEach(() => {
    vi.stubEnv('PATH', '');
    vi.stubEnv('CLOUDSDK_PYTHON', '');
    vi.stubEnv('CLOUDSDK_PYTHON_ARGS', '');
    vi.stubEnv('CLOUDSDK_PYTHON_SITEPACKAGES', '');
  });

  afterEach(() => {
    setPlatform(originalPlatform);
    vi.unstubAllEnvs();
    vi.clearAllMocks();
  });

  it('never uses a shell on non-Windows platforms even when options.shell is true', async () => {
    setPlatform('linux');
    spawnMock.mockReturnValue(createSpawnChild());

    await spawnAsync('gcloud', ['version'], {
      stdio: 'inherit',
      shell: true,
    });

    expect(spawnMock).toHaveBeenCalledWith('gcloud', ['version'], {
      stdio: 'inherit',
      shell: false,
    });
  });

  it.each([
    {
      label: 'carriage return in command',
      cmd: 'gcloud\rwho',
      args: ['version'],
    },
    {label: 'newline in command', cmd: 'gcloud\nwho', args: ['version']},
    {label: 'null byte in command', cmd: 'gcloud\0who', args: ['version']},
    {label: 'carriage return in arg', cmd: 'gcloud', args: ['--token=sec\r1']},
    {label: 'newline in arg', cmd: 'gcloud', args: ['--token=sec\n1']},
    {label: 'null byte in arg', cmd: 'gcloud', args: ['--token=sec\u00001']},
  ])(
    'rejects $label without spawning or echoing raw values',
    async ({cmd, args}) => {
      let error: unknown;
      try {
        await spawnAsync(cmd, args, {stdio: 'inherit'});
      } catch (e: unknown) {
        error = e;
      }

      expect(error).toBeInstanceOf(InputValidationError);
      expect((error as Error).message).not.toContain('sec');
      expect((error as Error).message).not.toContain('who');
      expect(spawnMock).not.toHaveBeenCalled();
    },
  );

  it.each([
    {
      label: 'bare kubectl resolved to .exe before later .cmd on PATH',
      command: 'kubectl',
      args: ['apply', '-f', 'C:\\Users\\Alice Smith\\deployment.yaml'],
      pathEnv: 'C:\\bin;C:\\shim-later',
      existingFiles: new Set([
        'C:\\bin\\kubectl.exe',
        'C:\\shim-later\\kubectl.cmd',
      ]),
      expectedFile: 'C:\\bin\\kubectl.exe',
    },
    {
      label: 'bare kubectl resolved to .com on PATH',
      command: 'kubectl',
      args: ['version'],
      pathEnv: '"C:\\Program Files\\kube"',
      existingFiles: new Set(['C:\\Program Files\\kube\\kubectl.com']),
      expectedFile: 'C:\\Program Files\\kube\\kubectl.com',
    },
    {
      label: 'explicit kubectl.exe resolved on PATH',
      command: 'kubectl.exe',
      args: ['apply', '-f', 'file with spaces.yaml'],
      pathEnv: 'C:\\tools',
      existingFiles: new Set(['C:\\tools\\kubectl.exe']),
      expectedFile: 'C:\\tools\\kubectl.exe',
    },
    {
      label: 'explicit path kubectl.com',
      command: 'C:\\tools\\kubectl.com',
      args: ['version'],
      pathEnv: '',
      existingFiles: new Set<string>(),
      expectedFile: 'C:\\tools\\kubectl.com',
    },
  ])(
    'runs $label directly with shell: false on win32',
    async ({command, args, pathEnv, existingFiles, expectedFile}) => {
      setPlatform('win32');
      vi.stubEnv('PATH', pathEnv);
      vi.mocked(fs.stat).mockImplementation(async (targetPath) => {
        if (existingFiles.has(String(targetPath))) {
          return regularFileStat;
        }
        throw Object.assign(new Error('ENOENT'), {code: 'ENOENT'});
      });
      spawnMock.mockReturnValue(createSpawnChild());

      await spawnAsync(command, args, {stdio: 'inherit'});

      expect(spawnMock).toHaveBeenCalledWith(expectedFile, args, {
        stdio: 'inherit',
        shell: false,
      });
    },
  );

  it('runs .cmd-only executables with safe args via shell: true and rejects cmd metacharacters', async () => {
    setPlatform('win32');
    vi.stubEnv('PATH', 'C:\\tools');
    vi.mocked(fs.stat).mockImplementation(async (targetPath) => {
      if (String(targetPath) === 'C:\\tools\\wrapper.cmd') {
        return regularFileStat;
      }
      throw Object.assign(new Error('ENOENT'), {code: 'ENOENT'});
    });
    spawnMock.mockReturnValue(createSpawnChild());

    await spawnAsync('wrapper', ['--flag=ok', '--labels=a=1,b=2'], {
      stdio: 'inherit',
    });

    expect(spawnMock).toHaveBeenCalledWith(
      'C:\\tools\\wrapper.cmd',
      ['--flag=ok', '--labels=a=1,b=2'],
      {stdio: 'inherit', shell: true},
    );

    spawnMock.mockClear();
    await expect(
      spawnAsync('wrapper', ['--flag=a&b'], {stdio: 'inherit'}),
    ).rejects.toBeInstanceOf(InputValidationError);
    expect(spawnMock).not.toHaveBeenCalled();
  });

  it.each([
    {
      label: 'comma in command',
      command: 'C:\\tools\\wrap,per.cmd',
      pathEnv: '',
      existingFiles: new Set<string>(),
    },
    {
      label: 'semicolon in command',
      command: 'C:\\tools\\wrap;per.cmd',
      pathEnv: '',
      existingFiles: new Set<string>(),
    },
    {
      label: 'equals in command',
      command: 'C:\\tools\\wrap=per.cmd',
      pathEnv: '',
      existingFiles: new Set<string>(),
    },
    {
      label: 'comma in resolved PATH directory',
      command: 'wrapper',
      pathEnv: 'C:\\bad,dir',
      existingFiles: new Set(['C:\\bad,dir\\wrapper.cmd']),
    },
    {
      label: 'equals in resolved PATH directory',
      command: 'wrapper',
      pathEnv: 'C:\\bad=dir',
      existingFiles: new Set(['C:\\bad=dir\\wrapper.cmd']),
    },
  ])(
    'rejects $label for Windows batch execution without spawning or echoing the command',
    async ({command, pathEnv, existingFiles}) => {
      setPlatform('win32');
      vi.stubEnv('PATH', pathEnv);
      vi.mocked(fs.stat).mockImplementation(async (targetPath) => {
        if (existingFiles.has(String(targetPath))) {
          return regularFileStat;
        }
        throw Object.assign(new Error('ENOENT'), {code: 'ENOENT'});
      });

      let error: unknown;
      try {
        await spawnAsync(command, ['--flag=ok'], {stdio: 'inherit'});
      } catch (e: unknown) {
        error = e;
      }

      expect(error).toBeInstanceOf(InputValidationError);
      expect((error as Error).message).not.toContain(command);
      expect((error as Error).message).not.toContain('bad');
      expect(spawnMock).not.toHaveBeenCalled();
    },
  );

  it('resolves gcloud via CLOUDSDK_PYTHON and lib/gcloud.py with shell: false on win32', async () => {
    setPlatform('win32');
    const savedUpperPath = process.env.PATH;
    vi.stubEnv('PATH', undefined);
    delete process.env.PATH;
    vi.stubEnv('Path', 'C:\\Google\\Cloud SDK\\bin');
    vi.stubEnv('CLOUDSDK_PYTHON', 'C:\\Python311\\python.exe');
    const existingFiles = new Set([
      'C:\\Google\\Cloud SDK\\bin\\gcloud.cmd',
      'C:\\Google\\Cloud SDK\\lib\\gcloud.py',
      'C:\\Python311\\python.exe',
    ]);
    vi.mocked(fs.stat).mockImplementation(async (targetPath) => {
      if (existingFiles.has(String(targetPath))) {
        return regularFileStat;
      }
      throw Object.assign(new Error('ENOENT'), {code: 'ENOENT'});
    });
    spawnMock.mockReturnValue(createSpawnChild());

    try {
      await spawnAsync(
        'gcloud',
        ['run', 'deploy', '--source', 'C:\\Users\\Alice Smith\\temp'],
        {stdio: 'inherit'},
      );
    } finally {
      if (savedUpperPath !== undefined) {
        process.env.PATH = savedUpperPath;
      }
    }

    expect(spawnMock).toHaveBeenCalledWith(
      'C:\\Python311\\python.exe',
      [
        '-S',
        'C:\\Google\\Cloud SDK\\lib\\gcloud.py',
        'run',
        'deploy',
        '--source',
        'C:\\Users\\Alice Smith\\temp',
      ],
      {stdio: 'inherit', shell: false},
    );
  });

  it('falls back to bundledpython/python.exe when CLOUDSDK_PYTHON is unset, a .cmd shim, or an extensionless POSIX script', async () => {
    setPlatform('win32');
    const sdkRoot =
      'C:\\Program Files (x86)\\Google\\Cloud SDK\\google-cloud-sdk';
    const existingFiles = new Set([
      `${sdkRoot}\\bin\\gcloud.cmd`,
      `${sdkRoot}\\lib\\gcloud.py`,
      `${sdkRoot}\\platform\\bundledpython\\python.exe`,
      'C:\\shims\\python.cmd',
      '/usr/bin/python3',
    ]);
    vi.mocked(fs.stat).mockImplementation(async (targetPath) => {
      if (existingFiles.has(String(targetPath))) {
        return regularFileStat;
      }
      throw Object.assign(new Error('ENOENT'), {code: 'ENOENT'});
    });

    for (const pythonEnv of [
      undefined,
      'C:\\shims\\python.cmd',
      '/usr/bin/python3',
    ]) {
      spawnMock.mockReset();
      spawnMock.mockReturnValue(createSpawnChild());
      vi.stubEnv('PATH', `${sdkRoot}\\bin`);
      if (pythonEnv === undefined) {
        vi.stubEnv('CLOUDSDK_PYTHON', '');
      } else {
        vi.stubEnv('CLOUDSDK_PYTHON', pythonEnv);
      }

      await spawnAsync('gcloud', ['version'], {stdio: 'inherit'});

      expect(spawnMock).toHaveBeenCalledWith(
        `${sdkRoot}\\platform\\bundledpython\\python.exe`,
        ['-S', `${sdkRoot}\\lib\\gcloud.py`, 'version'],
        {stdio: 'inherit', shell: false},
      );
    }
  });

  it('resolves explicit space-containing gcloud path and honors CLOUDSDK_PYTHON_ARGS and CLOUDSDK_PYTHON_SITEPACKAGES', async () => {
    setPlatform('win32');
    const sdkRoot =
      'C:\\Program Files (x86)\\Google\\Cloud SDK\\google-cloud-sdk';
    const existingFiles = new Set([
      `${sdkRoot}\\lib\\gcloud.py`,
      `${sdkRoot}\\platform\\bundledpython\\python.exe`,
    ]);
    vi.mocked(fs.stat).mockImplementation(async (targetPath) => {
      if (existingFiles.has(String(targetPath))) {
        return regularFileStat;
      }
      throw Object.assign(new Error('ENOENT'), {code: 'ENOENT'});
    });
    vi.stubEnv('CLOUDSDK_PYTHON_ARGS', '-u\t-W "ignore"');
    vi.stubEnv('CLOUDSDK_PYTHON_SITEPACKAGES', '1');
    spawnMock.mockReturnValue(createSpawnChild());

    await spawnAsync(`${sdkRoot}\\bin\\gcloud.cmd`, ['version'], {
      stdio: 'inherit',
    });

    expect(spawnMock).toHaveBeenCalledWith(
      `${sdkRoot}\\platform\\bundledpython\\python.exe`,
      ['-u', '-W', 'ignore', `${sdkRoot}\\lib\\gcloud.py`, 'version'],
      {stdio: 'inherit', shell: false},
    );

    vi.stubEnv('CLOUDSDK_PYTHON_ARGS', '-u\n-W ignore');
    await expect(
      spawnAsync(`${sdkRoot}\\bin\\gcloud.cmd`, ['version'], {
        stdio: 'inherit',
      }),
    ).rejects.toBeInstanceOf(InputValidationError);

    vi.stubEnv('CLOUDSDK_PYTHON_ARGS', '-u');
    vi.stubEnv('CLOUDSDK_PYTHON_SITEPACKAGES', '1\r');
    await expect(
      spawnAsync(`${sdkRoot}\\bin\\gcloud.cmd`, ['version'], {
        stdio: 'inherit',
      }),
    ).rejects.toBeInstanceOf(InputValidationError);
  });

  it('does not bypass an earlier shim gcloud.cmd on PATH with a later SDK directory or CLOUDSDK_ROOT_DIR', async () => {
    setPlatform('win32');
    const laterSdkRoot = 'C:\\Google\\Cloud SDK';
    const shimCmd = 'C:\\shims\\bin\\gcloud.cmd';
    const existingFiles = new Set([
      shimCmd,
      `${laterSdkRoot}\\bin\\gcloud.cmd`,
      `${laterSdkRoot}\\lib\\gcloud.py`,
      `${laterSdkRoot}\\platform\\bundledpython\\python.exe`,
      'C:\\Python311\\python.exe',
      'C:\\native-sdk\\bin\\gcloud.exe',
    ]);
    vi.mocked(fs.stat).mockImplementation(async (targetPath) => {
      if (existingFiles.has(String(targetPath))) {
        return regularFileStat;
      }
      throw Object.assign(new Error('ENOENT'), {code: 'ENOENT'});
    });
    vi.stubEnv('PATH', `C:\\shims\\bin;${laterSdkRoot}\\bin`);
    vi.stubEnv('CLOUDSDK_ROOT_DIR', laterSdkRoot);
    vi.stubEnv('CLOUDSDK_PYTHON', 'C:\\Python311\\python.exe');
    spawnMock.mockReturnValue(createSpawnChild());

    await spawnAsync('gcloud', ['version'], {stdio: 'inherit'});

    expect(spawnMock).toHaveBeenCalledTimes(1);
    expect(spawnMock).toHaveBeenCalledWith(shimCmd, ['version'], {
      stdio: 'inherit',
      shell: true,
    });

    spawnMock.mockClear();
    await expect(
      spawnAsync(
        'gcloud',
        ['run', 'deploy', '--source', 'C:\\Users\\Alice Smith\\temp'],
        {stdio: 'inherit'},
      ),
    ).rejects.toBeInstanceOf(InputValidationError);
    expect(spawnMock).not.toHaveBeenCalled();

    vi.stubEnv('PATH', 'C:\\shims\\bin;C:\\native-sdk\\bin');
    await spawnAsync('gcloud', ['version'], {stdio: 'inherit'});
    expect(spawnMock).toHaveBeenCalledWith(shimCmd, ['version'], {
      stdio: 'inherit',
      shell: true,
    });

    spawnMock.mockClear();
    vi.stubEnv('PATH', 'C:\\no-sdk');
    await expect(
      spawnAsync(
        'gcloud',
        ['run', 'deploy', '--source', 'C:\\Users\\Alice Smith\\temp'],
        {stdio: 'inherit'},
      ),
    ).rejects.toBeInstanceOf(InputValidationError);
    expect(spawnMock).not.toHaveBeenCalled();
  });

  it.each([
    {label: 'empty arg', value: ''},
    {label: 'tab control char', value: 'a\tb'},
    {label: 'space', value: 'C:\\Users\\Alice Smith\\temp'},
    ...['%', '!', '"', '^', '&', '|', '<', '>', '(', ')'].map((ch) => ({
      label: `metacharacter ${ch}`,
      value: `secret${ch}val`,
    })),
  ])(
    'fails closed in gcloud .cmd fallback on $label without echoing values',
    async ({value}) => {
      setPlatform('win32');
      vi.stubEnv('PATH', 'C:\\no-sdk');
      vi.stubEnv('CLOUDSDK_PYTHON', '');
      vi.mocked(fs.stat).mockRejectedValue(
        Object.assign(new Error('ENOENT'), {code: 'ENOENT'}),
      );

      let error: unknown;
      try {
        await spawnAsync('gcloud', ['--arg', value], {stdio: 'inherit'});
      } catch (e: unknown) {
        error = e;
      }

      expect(error).toBeInstanceOf(InputValidationError);
      const message = (error as Error).message;
      expect(message).toContain('CLOUDSDK_PYTHON');
      if (value.trim().length > 0) {
        expect(message).not.toContain(value);
      }
      expect(spawnMock).not.toHaveBeenCalled();
    },
  );
});

describe('resolveDefaultFromGcloudConfig', () => {
  const originalPlatform = process.platform;
  const regularFileStat = statSync(process.execPath);

  beforeEach(() => {
    vi.stubEnv('PATH', '');
    vi.stubEnv('CLOUDSDK_PYTHON', '');
    vi.stubEnv('CLOUDSDK_PYTHON_ARGS', '');
    vi.stubEnv('CLOUDSDK_PYTHON_SITEPACKAGES', '');
  });

  afterEach(() => {
    setPlatform(originalPlatform);
    vi.unstubAllEnvs();
    vi.clearAllMocks();
  });

  it('invokes gcloud config get-value as an argument array and trims stdout', async () => {
    setPlatform('linux');
    spawnMock.mockReturnValue(createSpawnChild({stdout: '  my-proj-123 \n'}));

    const value = await resolveDefaultFromGcloudConfig('project');

    expect(value).toBe('my-proj-123');
    expect(spawnMock).toHaveBeenCalledWith(
      'gcloud',
      ['config', 'get-value', 'project'],
      {stdio: ['ignore', 'pipe', 'pipe'], shell: false},
    );
  });

  it.each(['', '--project', '-v', 'run/region;id', 'project\n', '../project'])(
    'rejects invalid or flag-like property %j without spawning',
    async (property) => {
      await expect(
        resolveDefaultFromGcloudConfig(property),
      ).rejects.toBeInstanceOf(InputValidationError);
      expect(spawnMock).not.toHaveBeenCalled();
    },
  );

  it('propagates spawn errors and non-zero exit stderr', async () => {
    setPlatform('linux');
    spawnMock.mockReturnValue(
      createSpawnChild({emitError: new Error('ENOENT gcloud')}),
    );
    await expect(resolveDefaultFromGcloudConfig('project')).rejects.toThrow(
      'ENOENT gcloud',
    );

    spawnMock.mockReturnValue(
      createSpawnChild({exitCode: 1, stderr: 'not logged in\n'}),
    );
    await expect(resolveDefaultFromGcloudConfig('run/region')).rejects.toThrow(
      'Command failed with exit code 1: not logged in',
    );
  });

  it('uses direct Python spawn on win32 when Cloud SDK Python resolves', async () => {
    setPlatform('win32');
    const sdkRoot = 'C:\\CloudSDK';
    vi.stubEnv('PATH', `${sdkRoot}\\bin`);
    vi.stubEnv('CLOUDSDK_PYTHON', `${sdkRoot}\\python.exe`);
    const existingFiles = new Set([
      `${sdkRoot}\\bin\\gcloud.cmd`,
      `${sdkRoot}\\lib\\gcloud.py`,
      `${sdkRoot}\\python.exe`,
    ]);
    vi.mocked(fs.stat).mockImplementation(async (targetPath) => {
      if (existingFiles.has(String(targetPath))) {
        return regularFileStat;
      }
      throw Object.assign(new Error('ENOENT'), {code: 'ENOENT'});
    });
    spawnMock.mockReturnValue(createSpawnChild({stdout: 'us-central1\n'}));

    const region = await resolveDefaultFromGcloudConfig('run/region');

    expect(region).toBe('us-central1');
    expect(spawnMock).toHaveBeenCalledWith(
      `${sdkRoot}\\python.exe`,
      ['-S', `${sdkRoot}\\lib\\gcloud.py`, 'config', 'get-value', 'run/region'],
      {stdio: ['ignore', 'pipe', 'pipe'], shell: false},
    );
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

describe('createDockerFileContent dev-route options', () => {
  const baseOptions: CreateDockerFileContentOptions = {
    appName: 'my-agent',
    project: 'my-project',
    region: 'us-central1',
    port: 8080,
    withUi: false,
    logLevel: 'info',
  };

  it('omits --enable_dev_routes by default', () => {
    const content = createDockerFileContent(baseOptions);
    expect(content).not.toContain('--allow_unauthenticated_api');
    expect(content).not.toContain('--enable_dev_routes');
  });

  it('appends --enable_dev_routes when enableDevRoutes is true and withUi is false', () => {
    const content = createDockerFileContent({
      ...baseOptions,
      withUi: false,
      enableDevRoutes: true,
    });
    expect(content).toContain('npx adk api_server');
    expect(content).toContain('--enable_dev_routes');
  });

  it('omits --enable_dev_routes when withUi is true', () => {
    const content = createDockerFileContent({
      ...baseOptions,
      withUi: true,
      enableDevRoutes: true,
    });
    expect(content).toContain('npx adk web');
    expect(content).not.toContain('--enable_dev_routes');
  });
});

describe('assertValidDeployAuthToken', () => {
  it.each(['valid-token_123', '  padded-token  ', 'token,with,comma'])(
    'accepts printable ASCII bearer token %j',
    (token) => {
      expect(() =>
        assertValidDeployAuthToken(token, '--auth_token'),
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
        assertValidDeployAuthToken(value, '--auth_token');
      } catch (error: unknown) {
        if (error instanceof Error) {
          errorMessage = error.message;
        }
      }

      expect(errorMessage).toContain('Invalid --auth_token');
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

describe('assertSafeTempFolder', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it.each([
    {
      label: 'filesystem root',
      agentDir: '/workspace/agents/my-agent',
      agentPath: '/workspace/agents/my-agent',
      tempFolder: path.parse(process.cwd()).root,
    },
    {
      label: 'home directory',
      agentDir: '/workspace/agents/my-agent',
      agentPath: '/workspace/agents/my-agent',
      tempFolder: os.homedir(),
    },
    {
      label: 'ancestor of home directory',
      agentDir: '/workspace/agents/my-agent',
      agentPath: '/workspace/agents/my-agent',
      tempFolder: path.dirname(os.homedir()),
    },
    {
      label: 'system temp directory',
      agentDir: '/workspace/agents/my-agent',
      agentPath: '/workspace/agents/my-agent',
      tempFolder: os.tmpdir(),
    },
    {
      label: 'ancestor of system temp directory',
      agentDir: '/workspace/agents/my-agent',
      agentPath: '/workspace/agents/my-agent',
      tempFolder: path.dirname(os.tmpdir()),
    },
    {
      label: 'current working directory',
      agentDir: '/workspace/agents/my-agent',
      agentPath: '/workspace/agents/my-agent',
      tempFolder: process.cwd(),
    },
    {
      label: 'ancestor of current working directory',
      agentDir: '/workspace/agents/my-agent',
      agentPath: '/workspace/agents/my-agent',
      tempFolder: path.dirname(process.cwd()),
    },
    {
      label: 'agentDir when agentPath is a directory',
      agentDir: '/workspace/agents/my-agent',
      agentPath: '/workspace/agents/my-agent',
      tempFolder: '/workspace/agents/my-agent',
    },
    {
      label: 'agentDir when agentPath is a file',
      agentDir: '/workspace/agents',
      agentPath: '/workspace/agents/agent.ts',
      tempFolder: '/workspace/agents',
    },
    {
      label: 'agentPath itself when agentPath is a file',
      agentDir: '/workspace/agents',
      agentPath: '/workspace/agents/agent.ts',
      tempFolder: '/workspace/agents/agent.ts',
    },
    {
      label: 'ancestor of agentDir',
      agentDir: '/workspace/agents/my-agent',
      agentPath: '/workspace/agents/my-agent',
      tempFolder: '/workspace/agents',
    },
    {
      label: 'empty string resolving to cwd',
      agentDir: '/workspace/agents/my-agent',
      agentPath: '/workspace/agents/my-agent',
      tempFolder: '',
    },
  ])(
    'rejects catastrophic --temp_folder ($label) with InputValidationError',
    async ({agentDir, agentPath, tempFolder}) => {
      await expect(
        assertSafeTempFolder({tempFolder, agentDir, agentPath}),
      ).rejects.toBeInstanceOf(InputValidationError);
    },
  );

  it('rejects a non-root ancestor of os.homedir() outside cwd', async () => {
    const root = path.parse(process.cwd()).root;
    const customHomeDir = path.join(root, 'adk-custom-home-parent', 'user');
    vi.stubEnv('HOME', customHomeDir);
    vi.stubEnv('USERPROFILE', customHomeDir);

    await expect(
      assertSafeTempFolder({
        tempFolder: path.dirname(os.homedir()),
        agentDir: '/workspace/agents/my-agent',
        agentPath: '/workspace/agents/my-agent',
      }),
    ).rejects.toThrow(/home directory or its ancestor/);
  });

  it('rejects a non-root ancestor of os.tmpdir()', async () => {
    const root = path.parse(process.cwd()).root;
    const nestedTmpDir = path.join(root, 'adk-custom-tmp-parent', 'nested');
    vi.stubEnv('TMPDIR', nestedTmpDir);
    vi.stubEnv('TEMP', nestedTmpDir);
    vi.stubEnv('TMP', nestedTmpDir);

    await expect(
      assertSafeTempFolder({
        tempFolder: path.dirname(os.tmpdir()),
        agentDir: '/workspace/agents/my-agent',
        agentPath: '/workspace/agents/my-agent',
      }),
    ).rejects.toThrow(/system temp directory or its ancestor/);
  });

  it.each([
    {
      label: 'sibling directory with shared prefix',
      tempFolder: '/workspace/agents-staging',
      expected: path.resolve('/workspace/agents-staging'),
    },
    {
      label: 'sibling directory whose name starts with ..',
      tempFolder: '/workspace/agents/..staging',
      expected: path.resolve('/workspace/agents/..staging'),
    },
  ])('accepts non-ancestor $label', async ({tempFolder, expected}) => {
    await expect(
      assertSafeTempFolder({
        tempFolder,
        agentDir: '/workspace/agents/my-agent',
        agentPath: '/workspace/agents/my-agent',
      }),
    ).resolves.toBe(expected);
  });

  it('accepts non-existent subdirectory inside os.tmpdir()', async () => {
    const subName = 'adk-safe-staging-nonexistent';
    const realTmpDir = await fs.realpath(os.tmpdir());
    await expect(
      assertSafeTempFolder({
        tempFolder: path.join(os.tmpdir(), subName),
        agentDir: '/workspace/agents/my-agent',
        agentPath: '/workspace/agents/my-agent',
      }),
    ).resolves.toBe(path.join(realTmpDir, subName));
  });

  it('accepts an existing directory inside os.tmpdir()', async () => {
    const stagingParent = await fs.mkdtemp(
      path.join(os.tmpdir(), 'adk-safe-staging-'),
    );
    const customStaging = path.join(stagingParent, 'staging');
    await fs.mkdir(customStaging, {recursive: true});
    try {
      await expect(
        assertSafeTempFolder({
          tempFolder: customStaging,
          agentDir: '/workspace/agents/my-agent',
          agentPath: '/workspace/agents/my-agent',
        }),
      ).resolves.toBe(await fs.realpath(customStaging));
    } finally {
      await fs.rm(stagingParent, {recursive: true, force: true});
    }
  });

  it('rejects an existing regular file on disk', async () => {
    const stagingParent = await fs.mkdtemp(
      path.join(os.tmpdir(), 'adk-file-target-'),
    );
    const existingFile = path.join(stagingParent, 'agent.ts');
    await fs.writeFile(existingFile, 'export const x = 1;');
    try {
      await expect(
        assertSafeTempFolder({
          tempFolder: existingFile,
          agentDir: '/workspace/agents/my-agent',
          agentPath: '/workspace/agents/my-agent',
        }),
      ).rejects.toThrow(/existing non-directory file/);
      expect((await fs.lstat(existingFile)).isFile()).toBe(true);
    } finally {
      await fs.rm(stagingParent, {recursive: true, force: true});
    }
  });

  it.skipIf(process.platform === 'win32')(
    'rejects a real symlink --temp_folder target without deleting it',
    async () => {
      const stagingParent = await fs.mkdtemp(
        path.join(os.tmpdir(), 'adk-symlink-target-'),
      );
      const realDir = path.join(stagingParent, 'real-dir');
      const symlinkPath = path.join(stagingParent, 'link-dir');
      await fs.mkdir(realDir);
      await fs.symlink(realDir, symlinkPath);
      try {
        await expect(
          assertSafeTempFolder({
            tempFolder: symlinkPath,
            agentDir: '/workspace/agents/my-agent',
            agentPath: '/workspace/agents/my-agent',
          }),
        ).rejects.toThrow(/existing non-directory file/);
        expect((await fs.lstat(symlinkPath)).isSymbolicLink()).toBe(true);
      } finally {
        await fs.rm(stagingParent, {recursive: true, force: true});
      }
    },
  );

  it('rejects a symlink lstat entry across all platforms', async () => {
    const symlinkStat = Object.assign(statSync(process.execPath), {
      isDirectory: () => false,
      isSymbolicLink: () => true,
    });
    vi.mocked(fs.lstat).mockResolvedValueOnce(symlinkStat);

    await expect(
      assertSafeTempFolder({
        tempFolder: path.join(os.tmpdir(), 'adk-symlink-stat'),
        agentDir: '/workspace/agents/my-agent',
        agentPath: '/workspace/agents/my-agent',
      }),
    ).rejects.toThrow(/existing non-directory file/);
  });

  it('rejects --temp_folder traversing an existing non-directory file (ENOTDIR)', async () => {
    vi.mocked(fs.lstat).mockRejectedValueOnce(
      Object.assign(new Error('ENOTDIR'), {code: 'ENOTDIR'}),
    );

    await expect(
      assertSafeTempFolder({
        tempFolder: path.join(os.tmpdir(), 'existing-file', 'child'),
        agentDir: '/workspace/agents/my-agent',
        agentPath: '/workspace/agents/my-agent',
      }),
    ).rejects.toThrow(/must not traverse an existing non-directory file/);
  });

  it('rethrows unexpected fs.lstat errors', async () => {
    const permissionError = Object.assign(new Error('EACCES'), {
      code: 'EACCES',
    });
    vi.mocked(fs.lstat).mockRejectedValueOnce(permissionError);

    await expect(
      assertSafeTempFolder({
        tempFolder: path.join(os.tmpdir(), 'unreadable-staging'),
        agentDir: '/workspace/agents/my-agent',
        agentPath: '/workspace/agents/my-agent',
      }),
    ).rejects.toBe(permissionError);
  });

  it('rejects a realpath alias of os.tmpdir() when target directory exists', async () => {
    const dirStat = statSync(os.tmpdir());
    const prevRealpath = vi.mocked(fs.realpath).getMockImplementation();
    vi.mocked(fs.lstat).mockResolvedValueOnce(dirStat);
    vi.mocked(fs.realpath).mockImplementation(async (targetPath) => {
      const resolvedTarget = path.resolve(String(targetPath));
      if (resolvedTarget === path.resolve('/alias/tmp-root')) {
        return path.resolve(os.tmpdir());
      }
      return resolvedTarget;
    });
    try {
      await expect(
        assertSafeTempFolder({
          tempFolder: '/alias/tmp-root',
          agentDir: '/workspace/agents/my-agent',
          agentPath: '/workspace/agents/my-agent',
        }),
      ).rejects.toThrow(/system temp directory or its ancestor/);
    } finally {
      if (prevRealpath) {
        vi.mocked(fs.realpath).mockImplementation(prevRealpath);
      }
    }
  });

  it.each(['darwin', 'win32'] as const)(
    'rejects case-insensitive home directory match on %s',
    async (platform) => {
      const root = path.parse(process.cwd()).root;
      const customHomeDir = path.join(root, 'Users', 'Alice');
      vi.stubEnv('HOME', customHomeDir);
      vi.stubEnv('USERPROFILE', customHomeDir);
      const originalPlatform = process.platform;
      setPlatform(platform);
      try {
        await expect(
          assertSafeTempFolder({
            tempFolder: path.join(root, 'users', 'alice'),
            agentDir: '/workspace/agents/my-agent',
            agentPath: '/workspace/agents/my-agent',
          }),
        ).rejects.toThrow(/home directory or its ancestor/);
      } finally {
        setPlatform(originalPlatform);
      }
    },
  );

  it('ignores os.homedir() errors in $HOME-less environments while enforcing remaining guards', async () => {
    const prevHomedir = vi.mocked(os.homedir).getMockImplementation();
    vi.mocked(os.homedir).mockImplementation(() => {
      throw Object.assign(new Error('homedir failed'), {
        code: 'ERR_SYSTEM_ERROR',
      });
    });
    try {
      await expect(
        assertSafeTempFolder({
          tempFolder: process.cwd(),
          agentDir: '/workspace/agents/my-agent',
          agentPath: '/workspace/agents/my-agent',
        }),
      ).rejects.toThrow(/current working directory or its ancestor/);

      const realTmpDir = await fs.realpath(os.tmpdir());
      await expect(
        assertSafeTempFolder({
          tempFolder: path.join(os.tmpdir(), 'safe-homeless-staging'),
          agentDir: '/workspace/agents/my-agent',
          agentPath: '/workspace/agents/my-agent',
        }),
      ).resolves.toBe(path.join(realTmpDir, 'safe-homeless-staging'));
    } finally {
      if (prevHomedir) {
        vi.mocked(os.homedir).mockImplementation(prevHomedir);
      }
    }
  });

  it.skipIf(process.platform === 'win32')(
    'rejects real symlink/.. and symlink/../<target> paths without following the symlink',
    async () => {
      const stagingRoot = await fs.mkdtemp(
        path.join(os.tmpdir(), 'adk-symlink-dotdot-staging-'),
      );
      const victimRoot = await fs.mkdtemp(
        path.join(os.tmpdir(), 'adk-symlink-dotdot-victim-'),
      );
      const victimProject = path.join(victimRoot, 'project');
      const victimSubdir = path.join(victimProject, 'sub');
      const victimFile = path.join(victimRoot, 'important.txt');
      const victimProtectedDir = path.join(victimRoot, 'protected-agent');
      const symlinkPath = path.join(stagingRoot, 'link');
      await fs.mkdir(victimSubdir, {recursive: true});
      await fs.mkdir(victimProtectedDir, {recursive: true});
      await fs.writeFile(victimFile, 'keep-me');
      await fs.symlink(victimProject, symlinkPath);
      try {
        await expect(
          assertSafeTempFolder({
            tempFolder: `${symlinkPath}/..`,
            agentDir: victimProtectedDir,
            agentPath: victimProtectedDir,
          }),
        ).rejects.toThrow(/symbolic link/);

        await expect(
          assertSafeTempFolder({
            tempFolder: `${symlinkPath}/../important.txt`,
            agentDir: victimProtectedDir,
            agentPath: victimProtectedDir,
          }),
        ).rejects.toThrow(/symbolic link/);

        await expect(
          assertSafeTempFolder({
            tempFolder: `${symlinkPath}/../protected-agent`,
            agentDir: victimProtectedDir,
            agentPath: victimProtectedDir,
          }),
        ).rejects.toThrow(/symbolic link/);

        await expect(
          assertSafeTempFolder({
            tempFolder: `${symlinkPath}/../nonexistent-child`,
            agentDir: victimProtectedDir,
            agentPath: victimProtectedDir,
          }),
        ).rejects.toThrow(/symbolic link/);

        await expect(
          assertSafeTempFolder({
            tempFolder: `${symlinkPath}/./..`,
            agentDir: victimProtectedDir,
            agentPath: victimProtectedDir,
          }),
        ).rejects.toThrow(/symbolic link/);

        await expect(
          assertSafeTempFolder({
            tempFolder: `${symlinkPath}/sub/..`,
            agentDir: victimProtectedDir,
            agentPath: victimProtectedDir,
          }),
        ).rejects.toThrow(/symbolic link/);

        expect(await fs.readFile(victimFile, 'utf-8')).toBe('keep-me');
      } finally {
        await fs.rm(stagingRoot, {recursive: true, force: true});
        await fs.rm(victimRoot, {recursive: true, force: true});
      }
    },
  );

  it.skipIf(process.platform === 'win32')(
    'accepts a real non-symlink dir/.. path and returns the resolved directory',
    async () => {
      const stagingRoot = await fs.mkdtemp(
        path.join(os.tmpdir(), 'adk-real-dotdot-'),
      );
      const subDir = path.join(stagingRoot, 'sub');
      await fs.mkdir(subDir);
      try {
        const result = await assertSafeTempFolder({
          tempFolder: `${subDir}/..`,
          agentDir: '/workspace/agents/my-agent',
          agentPath: '/workspace/agents/my-agent',
        });
        expect(result).toBe(await fs.realpath(stagingRoot));
      } finally {
        await fs.rm(stagingRoot, {recursive: true, force: true});
      }
    },
  );

  it.skipIf(process.platform === 'win32')(
    'rejects mocked symlink/.. and symlink/../<target> on POSIX',
    async () => {
      const dirStat = statSync(os.tmpdir());
      const symlinkStat = Object.assign(statSync(process.execPath), {
        isDirectory: () => false,
        isSymbolicLink: () => true,
      });
      const prevLstat = vi.mocked(fs.lstat).getMockImplementation();
      const prevReadlink = vi.mocked(fs.readlink).getMockImplementation();
      const prevRealpath = vi.mocked(fs.realpath).getMockImplementation();
      const stagingDir = path.resolve(os.tmpdir(), 'adk-mock-staging');
      const linkTarget = path.join(stagingDir, 'link');
      const victimRoot = path.resolve(os.tmpdir(), 'adk-mock-victim');
      const victimProject = path.join(victimRoot, 'project');
      vi.mocked(fs.lstat).mockImplementation(async (targetPath) => {
        const targetStr = String(targetPath);
        if (targetStr === linkTarget) {
          return symlinkStat;
        }
        return dirStat;
      });
      vi.mocked(fs.readlink).mockImplementation(async (targetPath) => {
        if (String(targetPath) === linkTarget) {
          return victimProject;
        }
        throw Object.assign(new Error('EINVAL'), {code: 'EINVAL'});
      });
      vi.mocked(fs.realpath).mockImplementation(async (targetPath) => {
        const targetStr = String(targetPath);
        if (targetStr === `${linkTarget}${path.sep}..`) {
          return victimRoot;
        }
        if (targetStr === `${linkTarget}${path.sep}..${path.sep}target`) {
          return path.join(victimRoot, 'target');
        }
        if (targetStr === linkTarget) {
          return victimProject;
        }
        return path.resolve(targetStr);
      });
      try {
        await expect(
          assertSafeTempFolder({
            tempFolder: `${linkTarget}${path.sep}..`,
            agentDir: '/workspace/agents/my-agent',
            agentPath: '/workspace/agents/my-agent',
          }),
        ).rejects.toThrow(/symbolic link/);

        await expect(
          assertSafeTempFolder({
            tempFolder: `${linkTarget}${path.sep}..${path.sep}target`,
            agentDir: '/workspace/agents/my-agent',
            agentPath: '/workspace/agents/my-agent',
          }),
        ).rejects.toThrow(/symbolic link/);
      } finally {
        if (prevLstat) {
          vi.mocked(fs.lstat).mockImplementation(prevLstat);
        }
        if (prevReadlink) {
          vi.mocked(fs.readlink).mockImplementation(prevReadlink);
        }
        if (prevRealpath) {
          vi.mocked(fs.realpath).mockImplementation(prevRealpath);
        }
      }
    },
  );

  it.skipIf(process.platform === 'win32')(
    'rejects raw .. resolution diverging from lexical path on POSIX',
    async () => {
      const dirStat = statSync(os.tmpdir());
      const prevLstat = vi.mocked(fs.lstat).getMockImplementation();
      const prevRealpath = vi.mocked(fs.realpath).getMockImplementation();
      const stagingDir = path.resolve(os.tmpdir(), 'adk-diverge-staging');
      const rawSub = path.join(stagingDir, 'sub');
      const rawDotDot = `${rawSub}${path.sep}..`;
      vi.mocked(fs.lstat).mockResolvedValue(dirStat);
      vi.mocked(fs.realpath).mockImplementation(async (targetPath) => {
        if (String(targetPath) === rawDotDot) {
          return path.resolve(os.tmpdir(), 'victim-parent');
        }
        return path.resolve(String(targetPath));
      });
      try {
        await expect(
          assertSafeTempFolder({
            tempFolder: rawDotDot,
            agentDir: '/workspace/agents/my-agent',
            agentPath: '/workspace/agents/my-agent',
          }),
        ).rejects.toThrow(/diverges from resolved path/);
      } finally {
        if (prevLstat) {
          vi.mocked(fs.lstat).mockImplementation(prevLstat);
        }
        if (prevRealpath) {
          vi.mocked(fs.realpath).mockImplementation(prevRealpath);
        }
      }
    },
  );

  it('resolves missing/../child traversals cleanly via upward-ancestor realpath', async () => {
    const realTmpDir = await fs.realpath(os.tmpdir());
    const missingDotDot = `${os.tmpdir()}${path.sep}missing-dir${path.sep}..${path.sep}child`;
    await expect(
      assertSafeTempFolder({
        tempFolder: missingDotDot,
        agentDir: '/workspace/agents/my-agent',
        agentPath: '/workspace/agents/my-agent',
      }),
    ).resolves.toBe(path.join(realTmpDir, 'child'));
  });

  it.skipIf(process.platform === 'win32')(
    'handles symlinked parents, trailing suffixes, dangling/loop symlinks, missing/../link, and link/.. divergence on disk',
    async () => {
      const rootDir = await fs.mkdtemp(
        path.join(os.tmpdir(), 'adk-real-symlinks-'),
      );
      const realRootDir = await fs.realpath(rootDir);
      const protectedParent = path.join(rootDir, 'protected-parent');
      const protectedAgent = path.join(protectedParent, 'agent');
      const unprotectedDir = path.join(rootDir, 'unprotected');
      const unprotectedChild = path.join(unprotectedDir, 'child');
      const stagingDir = path.join(rootDir, 'staging');
      const linkToProtectedParent = path.join(
        stagingDir,
        'link-protected-parent',
      );
      const linkToProtectedAgent = path.join(
        stagingDir,
        'link-protected-agent',
      );
      const linkToUnprotectedChild = path.join(
        stagingDir,
        'link-unprotected-child',
      );
      const danglingLink = path.join(stagingDir, 'dangling-link');
      const loopA = path.join(rootDir, 'loop-a');
      const loopB = path.join(rootDir, 'loop-b');

      await fs.mkdir(protectedAgent, {recursive: true});
      await fs.mkdir(unprotectedChild, {recursive: true});
      await fs.mkdir(stagingDir, {recursive: true});
      await fs.symlink(protectedParent, linkToProtectedParent);
      await fs.symlink(protectedAgent, linkToProtectedAgent);
      await fs.symlink(unprotectedChild, linkToUnprotectedChild);
      await fs.symlink(
        path.join(protectedParent, 'missing-target'),
        danglingLink,
      );
      await fs.symlink(loopB, loopA);
      await fs.symlink(loopA, loopB);

      try {
        // Missing descendant under symlinked parent resolves via parent realpath.
        await expect(
          assertSafeTempFolder({
            tempFolder: path.join(linkToUnprotectedChild, 'new_subdir'),
            agentDir: protectedAgent,
            agentPath: protectedAgent,
          }),
        ).resolves.toBe(
          path.join(realRootDir, 'unprotected', 'child', 'new_subdir'),
        );

        // Missing descendant under symlinked parent reaching a protected target is rejected.
        await expect(
          assertSafeTempFolder({
            tempFolder: path.join(linkToProtectedParent, 'agent'),
            agentDir: protectedAgent,
            agentPath: protectedAgent,
          }),
        ).rejects.toThrow(/agent directory or its ancestor/);

        // link/new_subdir/.. reaching protected agentDir is rejected.
        await expect(
          assertSafeTempFolder({
            tempFolder: `${linkToProtectedAgent}/new_subdir/..`,
            agentDir: protectedAgent,
            agentPath: protectedAgent,
          }),
        ).rejects.toThrow(/agent directory or its ancestor/);

        // Dangling symlink/.. diverges onto protectedParent's parent vs rootDir.
        await expect(
          assertSafeTempFolder({
            tempFolder: `${danglingLink}/..`,
            agentDir: path.join(realRootDir, 'other-agent'),
            agentPath: path.join(realRootDir, 'other-agent'),
          }),
        ).rejects.toThrow(/symbolic link and "\.\."/);

        // Trailing /, /., and /./ on symlinks are rejected without modifying the symlink.
        for (const suffix of ['/', '/.', '/./']) {
          await expect(
            assertSafeTempFolder({
              tempFolder: `${linkToUnprotectedChild}${suffix}`,
              agentDir: protectedAgent,
              agentPath: protectedAgent,
            }),
          ).rejects.toThrow(/existing non-directory file/);
        }

        // missing/../link re-resolves and rejects the leaf symlink.
        await expect(
          assertSafeTempFolder({
            tempFolder: `${stagingDir}/missing/../link-unprotected-child`,
            agentDir: protectedAgent,
            agentPath: protectedAgent,
          }),
        ).rejects.toThrow(/existing non-directory file/);

        // link/.. divergence onto even an unprotected directory is rejected.
        await expect(
          assertSafeTempFolder({
            tempFolder: `${linkToUnprotectedChild}/..`,
            agentDir: protectedAgent,
            agentPath: protectedAgent,
          }),
        ).rejects.toThrow(/symbolic link and "\.\."/);

        // Symlink loop (ELOOP) is rejected with InputValidationError.
        await expect(
          assertSafeTempFolder({
            tempFolder: path.join(loopA, 'child'),
            agentDir: protectedAgent,
            agentPath: protectedAgent,
          }),
        ).rejects.toBeInstanceOf(InputValidationError);
      } finally {
        await fs.rm(rootDir, {recursive: true, force: true});
      }
    },
  );

  it('accepts relative ../<staging> and sub/../../<staging> paths without symlinks', async () => {
    const parentRoot = await fs.mkdtemp(
      path.join(os.tmpdir(), 'adk-rel-dotdot-'),
    );
    const cwdDir = path.join(parentRoot, 'work');
    const subDir = path.join(cwdDir, 'sub');
    const agentDir = path.join(parentRoot, 'other-agent');
    await fs.mkdir(subDir, {recursive: true});
    const realTmpDir = await fs.realpath(os.tmpdir());
    const cwdSpy = vi.spyOn(process, 'cwd').mockReturnValue(cwdDir);
    try {
      const realParentRoot = await fs.realpath(parentRoot);
      const expectedResolved = path.join(realParentRoot, 'staging');
      await expect(
        assertSafeTempFolder({
          tempFolder: `..${path.sep}staging`,
          agentDir,
          agentPath: agentDir,
        }),
      ).resolves.toBe(expectedResolved);

      await expect(
        assertSafeTempFolder({
          tempFolder: `sub${path.sep}..${path.sep}..${path.sep}staging`,
          agentDir,
          agentPath: agentDir,
        }),
      ).resolves.toBe(expectedResolved);

      await expect(
        assertSafeTempFolder({
          tempFolder: `sub${path.sep}..${path.sep}..${path.sep}..${path.sep}adk-rel-staging`,
          agentDir,
          agentPath: agentDir,
        }),
      ).resolves.toBe(path.join(realTmpDir, 'adk-rel-staging'));

      await expect(
        assertSafeTempFolder({
          tempFolder: `..${path.sep}other-agent`,
          agentDir,
          agentPath: agentDir,
        }),
      ).rejects.toThrow(/agent directory or its ancestor/);

      if (process.platform !== 'win32') {
        const victimDir = path.join(parentRoot, 'victim', 'nested');
        const linkPath = path.join(parentRoot, 'link');
        await fs.mkdir(victimDir, {recursive: true});
        await fs.symlink(victimDir, linkPath);
        await expect(
          assertSafeTempFolder({
            tempFolder: `..${path.sep}link${path.sep}..${path.sep}staging`,
            agentDir,
            agentPath: agentDir,
          }),
        ).rejects.toThrow(/symbolic link/);
      }
    } finally {
      cwdSpy.mockRestore();
      await fs.rm(parentRoot, {recursive: true, force: true});
    }
  });
});
