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
import {afterEach, describe, expect, it, vi} from 'vitest';
import {
  assertSafeDockerfileToken,
  assertSafeTempFolder,
  assertValidDeployAuthToken,
  createDockerFileContent,
  type CreateDockerFileContentOptions,
  spawnAsync,
  warnIfWithUi,
  WITH_UI_WARNING_MESSAGE,
} from '../../src/cli/deploy/deploy_utils.js';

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
  const realpath = vi.fn((...args: Parameters<typeof actual.realpath>) =>
    actual.realpath(...args),
  );
  const mockedFs = {
    ...actual,
    lstat,
    realpath,
  };
  return {
    ...mockedFs,
    default: mockedFs,
  };
});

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

  it('omits --allow_unauthenticated_api and --enable_dev_routes by default', () => {
    const content = createDockerFileContent(baseOptions);
    expect(content).not.toContain('--allow_unauthenticated_api');
    expect(content).not.toContain('--enable_dev_routes');
  });

  it('appends --allow_unauthenticated_api only when allowUnauthenticated is true', () => {
    const allowed = createDockerFileContent({
      ...baseOptions,
      allowUnauthenticated: true,
    });
    const disallowed = createDockerFileContent({
      ...baseOptions,
      allowUnauthenticated: false,
    });
    expect(allowed).toContain('--allow_unauthenticated_api');
    expect(disallowed).not.toContain('--allow_unauthenticated_api');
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
    },
    {
      label: 'sibling directory whose name starts with ..',
      tempFolder: '/workspace/agents/..staging',
    },
    {
      label: 'non-existent subdirectory inside os.tmpdir()',
      tempFolder: path.join(os.tmpdir(), 'adk-safe-staging-nonexistent'),
    },
  ])('accepts non-ancestor $label', async ({tempFolder}) => {
    await expect(
      assertSafeTempFolder({
        tempFolder,
        agentDir: '/workspace/agents/my-agent',
        agentPath: '/workspace/agents/my-agent',
      }),
    ).resolves.toBe(path.resolve(tempFolder));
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
      ).resolves.toBe(path.resolve(customStaging));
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

      await expect(
        assertSafeTempFolder({
          tempFolder: path.join(os.tmpdir(), 'safe-homeless-staging'),
          agentDir: '/workspace/agents/my-agent',
          agentPath: '/workspace/agents/my-agent',
        }),
      ).resolves.toBe(path.resolve(os.tmpdir(), 'safe-homeless-staging'));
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
        ).rejects.toThrow(/symlink/);

        await expect(
          assertSafeTempFolder({
            tempFolder: `${symlinkPath}/../important.txt`,
            agentDir: victimProtectedDir,
            agentPath: victimProtectedDir,
          }),
        ).rejects.toThrow(/symlink/);

        await expect(
          assertSafeTempFolder({
            tempFolder: `${symlinkPath}/../protected-agent`,
            agentDir: victimProtectedDir,
            agentPath: victimProtectedDir,
          }),
        ).rejects.toThrow(/symlink/);

        await expect(
          assertSafeTempFolder({
            tempFolder: `${symlinkPath}/../nonexistent-child`,
            agentDir: victimProtectedDir,
            agentPath: victimProtectedDir,
          }),
        ).rejects.toThrow(/symlink/);

        await expect(
          assertSafeTempFolder({
            tempFolder: `${symlinkPath}/./..`,
            agentDir: victimProtectedDir,
            agentPath: victimProtectedDir,
          }),
        ).rejects.toThrow(/symlink/);

        await expect(
          assertSafeTempFolder({
            tempFolder: `${symlinkPath}/sub/..`,
            agentDir: victimProtectedDir,
            agentPath: victimProtectedDir,
          }),
        ).rejects.toThrow(/symlink/);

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
        expect(result).toBe(path.resolve(stagingRoot));
      } finally {
        await fs.rm(stagingRoot, {recursive: true, force: true});
      }
    },
  );

  it('rejects mocked symlink/.. and symlink/../<target> across all platforms', async () => {
    const dirStat = statSync(os.tmpdir());
    const symlinkStat = Object.assign(statSync(process.execPath), {
      isDirectory: () => false,
      isSymbolicLink: () => true,
    });
    const prevLstat = vi.mocked(fs.lstat).getMockImplementation();
    const linkTarget = path.resolve(os.tmpdir(), 'adk-mock-staging', 'link');
    vi.mocked(fs.lstat).mockImplementation(async (targetPath) => {
      const targetStr = String(targetPath);
      if (targetStr === linkTarget) {
        return symlinkStat;
      }
      return dirStat;
    });
    try {
      await expect(
        assertSafeTempFolder({
          tempFolder: `${linkTarget}${path.sep}..`,
          agentDir: '/workspace/agents/my-agent',
          agentPath: '/workspace/agents/my-agent',
        }),
      ).rejects.toThrow(/symlink/);

      await expect(
        assertSafeTempFolder({
          tempFolder: `${linkTarget}${path.sep}..${path.sep}target`,
          agentDir: '/workspace/agents/my-agent',
          agentPath: '/workspace/agents/my-agent',
        }),
      ).rejects.toThrow(/symlink/);
    } finally {
      if (prevLstat) {
        vi.mocked(fs.lstat).mockImplementation(prevLstat);
      }
    }
  });

  it('rejects raw .. resolution diverging from lexical path across all platforms', async () => {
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
  });

  it('rejects missing directory traversed by .. across all platforms', async () => {
    const prevLstat = vi.mocked(fs.lstat).getMockImplementation();
    vi.mocked(fs.lstat).mockRejectedValue(
      Object.assign(new Error('ENOENT'), {code: 'ENOENT'}),
    );
    try {
      await expect(
        assertSafeTempFolder({
          tempFolder: `${os.tmpdir()}${path.sep}missing-dir${path.sep}..${path.sep}child`,
          agentDir: '/workspace/agents/my-agent',
          agentPath: '/workspace/agents/my-agent',
        }),
      ).rejects.toThrow(/must not traverse a missing directory/);
    } finally {
      if (prevLstat) {
        vi.mocked(fs.lstat).mockImplementation(prevLstat);
      }
    }
  });

  it('accepts relative ../<staging> and sub/../../<staging> paths without symlinks', async () => {
    const parentRoot = await fs.mkdtemp(
      path.join(os.tmpdir(), 'adk-rel-dotdot-'),
    );
    const cwdDir = path.join(parentRoot, 'work');
    const subDir = path.join(cwdDir, 'sub');
    const agentDir = path.join(parentRoot, 'other-agent');
    await fs.mkdir(subDir, {recursive: true});
    const cwdSpy = vi.spyOn(process, 'cwd').mockReturnValue(cwdDir);
    try {
      const expectedResolved = path.resolve(parentRoot, 'staging');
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
      ).resolves.toBe(path.resolve(os.tmpdir(), 'adk-rel-staging'));

      await expect(
        assertSafeTempFolder({
          tempFolder: `..${path.sep}other-agent`,
          agentDir,
          agentPath: agentDir,
        }),
      ).rejects.toThrow(/agent directory or its ancestor/);

      if (process.platform !== 'win32') {
        const victimDir = path.join(parentRoot, 'victim');
        const linkPath = path.join(parentRoot, 'link');
        await fs.mkdir(victimDir, {recursive: true});
        await fs.symlink(victimDir, linkPath);
        await expect(
          assertSafeTempFolder({
            tempFolder: `..${path.sep}link${path.sep}..${path.sep}staging`,
            agentDir,
            agentPath: agentDir,
          }),
        ).rejects.toThrow(/symlink/);
      }
    } finally {
      cwdSpy.mockRestore();
      await fs.rm(parentRoot, {recursive: true, force: true});
    }
  });
});
