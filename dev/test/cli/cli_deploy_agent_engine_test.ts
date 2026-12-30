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
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  Mock,
  vi,
} from 'vitest';
import {
  deployToAgentEngine,
  DeployToAgentEngineOptions,
} from '../../src/cli/deploy/cli_deploy_agent_engine.js';
import {WITH_UI_WARNING_MESSAGE} from '../../src/cli/deploy/deploy_utils.js';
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
import {
  createSpawnChild,
  getGcloudSubcommandArgs as getGcloudSubcommandArgsBase,
  IS_WIN32,
  toExpectedGcloudArgs as toExpectedGcloudArgsBase,
} from './deploy_test_utils.js';
declare global {
  var fsMockTempFolder: string | undefined;
  var fsMockReaddir: Mock | undefined;
}

let fakeWinSdkRoot = '';
let fakeWinPython = '';
let fakeWinGcloudPy = '';

function getExpectedGcloudCmd(): string {
  return IS_WIN32 ? fakeWinPython : 'gcloud';
}

function toExpectedGcloudArgs(subcommandArgs: readonly string[]): string[] {
  return toExpectedGcloudArgsBase(subcommandArgs, fakeWinGcloudPy);
}

function getGcloudSubcommandArgs(callArgs: readonly string[]): string[] {
  return getGcloudSubcommandArgsBase(callArgs, fakeWinGcloudPy);
}

const mockReaddir = vi.hoisted(() => vi.fn().mockResolvedValue(['file1.js']));

const spawnMock =
  vi.fn<(cmd: string, args: string[], opts: unknown) => unknown>();

vi.mock('node:child_process', () => ({
  spawn: (cmd: string, args: string[], opts: unknown) =>
    spawnMock(cmd, args, opts),
}));

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = (await importOriginal<
    typeof import('node:fs/promises')
  >()) as typeof import('node:fs/promises') & {
    cp: (...args: unknown[]) => unknown;
    default?: Record<string, unknown>;
  };
  const isCoveragePath = (path: unknown) => {
    const pathStr = typeof path === 'string' ? path : String(path || '');
    return (
      pathStr.includes('coverage') ||
      pathStr.includes('.tmp') ||
      pathStr.includes('.vitest')
    );
  };

  const mockCp = vi.fn().mockImplementation((src, dest, opts) => {
    if (isCoveragePath(src) || isCoveragePath(dest)) {
      return actual.cp(src, dest, opts);
    }
    const destStr = typeof dest === 'string' ? dest : String(dest || '');
    const tempFolder = globalThis.fsMockTempFolder;
    if (tempFolder && destStr.startsWith(tempFolder)) {
      return Promise.resolve();
    }
    return actual.cp(src, dest, opts);
  });

  const mockMkdir = vi.fn().mockImplementation((path, opts) => {
    if (isCoveragePath(path)) {
      return actual.mkdir(path, opts);
    }
    return actual.mkdir(path, opts);
  });

  const mockReaddir = vi.fn().mockImplementation((path, opts) => {
    if (isCoveragePath(path)) {
      return actual.readdir(path, opts);
    }
    const pathStr = typeof path === 'string' ? path : String(path || '');
    const tempFolder = globalThis.fsMockTempFolder;
    if (tempFolder && pathStr.startsWith(tempFolder)) {
      const mockReaddirFn = globalThis.fsMockReaddir;
      if (mockReaddirFn) {
        return mockReaddirFn(path, opts);
      }
      return Promise.resolve([]);
    }
    return actual.readdir(path, opts);
  });

  const mockFs: Record<string, unknown> = {
    ...actual,
    cp: mockCp,
    mkdir: mockMkdir,
    readdir: mockReaddir,
  };

  if (actual.default) {
    mockFs.default = {
      ...actual.default,
      cp: mockCp,
      mkdir: mockMkdir,
      readdir: mockReaddir,
    };
  } else {
    mockFs.default = mockFs;
  }

  return mockFs;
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

const mockCreateInternal = vi.fn();
const mockUpdateInternal = vi.fn();
const mockGetAgentOperationInternal = vi.fn();

vi.mock('@google-cloud/agentplatform', () => ({
  Client: class {
    agentEnginesInternal = {
      createInternal: mockCreateInternal,
      updateInternal: mockUpdateInternal,
      getAgentOperationInternal: mockGetAgentOperationInternal,
    };
  },
}));

describe('deployToAgentEngine', () => {
  let tempFolder: string;
  let defaultOptions: DeployToAgentEngineOptions;

  beforeAll(async () => {
    if (!IS_WIN32) {
      return;
    }
    fakeWinSdkRoot = await fs.realpath(
      await fs.mkdtemp(path.join(os.tmpdir(), 'adk-fake-gcloud-sdk-')),
    );
    fakeWinPython = path.join(
      fakeWinSdkRoot,
      'platform',
      'bundledpython',
      'python.exe',
    );
    fakeWinGcloudPy = path.join(fakeWinSdkRoot, 'lib', 'gcloud.py');
    await fs.mkdir(path.dirname(fakeWinPython), {recursive: true});
    await fs.mkdir(path.dirname(fakeWinGcloudPy), {recursive: true});
    await fs.mkdir(path.join(fakeWinSdkRoot, 'bin'), {recursive: true});
    await fs.writeFile(fakeWinPython, '');
    await fs.writeFile(fakeWinGcloudPy, '');
    await fs.writeFile(path.join(fakeWinSdkRoot, 'bin', 'gcloud.cmd'), '');
  });

  afterAll(async () => {
    if (fakeWinSdkRoot) {
      await fs.rm(fakeWinSdkRoot, {recursive: true, force: true});
    }
  });

  beforeEach(async () => {
    tempFolder = path.join(
      await fs.realpath(os.tmpdir()),
      'adk-agent-engine-test-' + Math.random().toString(36).substring(2),
    );
    defaultOptions = {
      agentPath: 'path/to/agent',
      displayName: 'test-agent',
      tempFolder,
      adkVersion: '1.0.0',
      project: 'test-project',
      region: 'us-central1',
      port: 8080,
      withUi: false,
      logLevel: 'info',
      repository: 'agent-engine-repo',
    };
    vi.clearAllMocks();

    if (IS_WIN32) {
      vi.stubEnv('PATH', path.join(fakeWinSdkRoot, 'bin'));
      vi.stubEnv('CLOUDSDK_PYTHON', '');
      vi.stubEnv('CLOUDSDK_PYTHON_ARGS', '');
      vi.stubEnv('CLOUDSDK_PYTHON_SITEPACKAGES', '');
    }

    mockReaddir.mockResolvedValue(['file1.js']);
    vi.spyOn(console, 'info').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});

    // Default mock behavior
    (isFile as Mock).mockResolvedValue(false);
    (isFolderExists as Mock).mockResolvedValue(false);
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
        return createSpawnChild({stdout: ''});
      }
      return createSpawnChild();
    });

    mockCreateInternal.mockResolvedValue({
      name: 'operations/test-operation',
      done: false,
    });

    mockUpdateInternal.mockResolvedValue({
      name: 'operations/test-update-operation',
      done: false,
    });

    mockGetAgentOperationInternal.mockResolvedValue({
      done: true,
      response: {
        name: 'projects/test-project/locations/us-central1/reasoningEngines/123',
      },
    });

    globalThis.fsMockTempFolder = tempFolder;
    globalThis.fsMockReaddir = mockReaddir;
    vi.stubGlobal('setTimeout', (fn: () => void) => fn());
  });

  afterEach(() => {
    globalThis.fsMockTempFolder = undefined;
    globalThis.fsMockReaddir = undefined;
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it('should deploy successfully with explicit options', async () => {
    await deployToAgentEngine(defaultOptions);

    expect(spawnMock).toHaveBeenCalledWith(
      getExpectedGcloudCmd(),
      expect.arrayContaining(
        toExpectedGcloudArgs([
          'builds',
          'submit',
          '--tag',
          'us-central1-docker.pkg.dev/test-project/agent-engine-repo/agent-engine-agent:latest',
          tempFolder,
          '--project',
          'test-project',
          '--suppress-logs',
        ]),
      ),
      expect.any(Object),
    );

    expect(mockCreateInternal).toHaveBeenCalledWith({
      config: {
        displayName: 'test-agent',
        description: undefined,
        spec: {
          agentFramework: 'google-adk',
          containerSpec: {
            imageUri:
              'us-central1-docker.pkg.dev/test-project/agent-engine-repo/agent-engine-agent:latest',
          },
          deploymentSpec: {
            containerConcurrency: 9,
            minInstances: 1,
            maxInstances: 10,
            resourceLimits: {
              cpu: '1',
              memory: '2Gi',
            },
          },
        },
      },
    });

    expect(console.info).toHaveBeenCalledWith(
      expect.stringContaining(
        'Successfully deployed Reasoning Engine: projects/test-project/locations/us-central1/reasoningEngines/123',
      ),
    );

    // Verify tempFolder was cleaned up
    let exists = true;
    try {
      await fs.access(tempFolder);
    } catch {
      exists = false;
    }
    expect(exists).toBe(false);
  });

  it('should create a private temp folder when none is supplied', async () => {
    const createdTempFolder = await fs.realpath(
      await fs.mkdtemp(path.join(os.tmpdir(), 'agent_engine_deploy_src-')),
    );
    globalThis.fsMockTempFolder = createdTempFolder;
    (createTempDir as Mock).mockResolvedValue(createdTempFolder);

    await deployToAgentEngine({...defaultOptions, tempFolder: undefined});

    expect(createTempDir).toHaveBeenCalledWith('agent_engine_deploy_src');
    expect(spawnMock).toHaveBeenCalledWith(
      getExpectedGcloudCmd(),
      expect.arrayContaining(
        toExpectedGcloudArgs(['builds', 'submit', createdTempFolder]),
      ),
      expect.any(Object),
    );
    expect(isFolderExists).not.toHaveBeenCalled();
    await expect(fs.access(createdTempFolder)).rejects.toThrow();
  });

  it('should install the requested adkVersion in the Dockerfile', async () => {
    await deployToAgentEngine(defaultOptions);

    expect(saveToFile).toHaveBeenCalledWith(
      path.join(tempFolder, 'Dockerfile'),
      expect.stringContaining('RUN npm install @google/adk-devtools@1.0.0\n'),
    );
  });

  it('should not stage an empty node_modules or package-lock.json', async () => {
    await deployToAgentEngine(defaultOptions);

    const mkdirPaths = (fs.mkdir as Mock).mock.calls.map((call) =>
      String(call[0]),
    );
    const savedPaths = (saveToFile as Mock).mock.calls.map((call) =>
      String(call[0]),
    );
    expect(mkdirPaths).not.toContain(path.join(tempFolder, 'node_modules'));
    expect(savedPaths).not.toContain(
      path.join(tempFolder, 'package-lock.json'),
    );
    expect(saveToFile).toHaveBeenCalledWith(
      path.join(tempFolder, 'package.json'),
      {dependencies: {'@google/adk': '^1.0.0'}},
    );
  });

  it('should deploy successfully with all optional parameters', async () => {
    const optionsWithAll: DeployToAgentEngineOptions = {
      ...defaultOptions,
      displayName: 'custom-display-name',
      description: 'custom-description',
      stagingBucket: 'custom-bucket',
      repository: 'custom-repo',
      allowOrigins: 'http://example.com',
      sessionServiceUri: 'http://session-service',
      artifactServiceUri: 'http://artifact-service',
      a2a: true,
    };

    await deployToAgentEngine(optionsWithAll);

    expect(spawnMock).toHaveBeenCalledWith(
      getExpectedGcloudCmd(),
      expect.arrayContaining(
        toExpectedGcloudArgs([
          'builds',
          'submit',
          '--tag',
          'us-central1-docker.pkg.dev/test-project/custom-repo/agent-engine-agent:latest',
          tempFolder,
          '--project',
          'test-project',
          '--suppress-logs',
        ]),
      ),
      expect.any(Object),
    );

    expect(mockCreateInternal).toHaveBeenCalledWith({
      config: {
        displayName: 'custom-display-name',
        description: 'custom-description',
        spec: {
          agentFramework: 'google-adk',
          containerSpec: {
            imageUri:
              'us-central1-docker.pkg.dev/test-project/custom-repo/agent-engine-agent:latest',
          },
          deploymentSpec: {
            containerConcurrency: 9,
            minInstances: 1,
            maxInstances: 10,
            resourceLimits: {
              cpu: '1',
              memory: '2Gi',
            },
          },
        },
      },
    });
  });

  it('should use custom minInstances and maxInstances when provided', async () => {
    await deployToAgentEngine({
      ...defaultOptions,
      minInstances: 2,
      maxInstances: 5,
    });

    expect(mockCreateInternal).toHaveBeenCalledWith(
      expect.objectContaining({
        config: expect.objectContaining({
          spec: expect.objectContaining({
            deploymentSpec: expect.objectContaining({
              minInstances: 2,
              maxInstances: 5,
            }),
          }),
        }),
      }),
    );
  });

  it('should send Cloud Build logs to the staging bucket when one is provided', async () => {
    await deployToAgentEngine({
      ...defaultOptions,
      stagingBucket: 'custom-bucket',
    });

    expect(spawnMock).toHaveBeenCalledWith(
      getExpectedGcloudCmd(),
      expect.arrayContaining(
        toExpectedGcloudArgs(['--gcs-log-dir', 'gs://custom-bucket/logs']),
      ),
      expect.any(Object),
    );
  });

  it('should send Cloud Build logs to the project bucket when no staging bucket is provided', async () => {
    await deployToAgentEngine(defaultOptions);

    expect(spawnMock).toHaveBeenCalledWith(
      getExpectedGcloudCmd(),
      expect.arrayContaining(
        toExpectedGcloudArgs([
          '--gcs-log-dir',
          'gs://test-project_cloudbuild/logs',
        ]),
      ),
      expect.any(Object),
    );
  });

  it('should resolve default project and region from gcloud if not provided', async () => {
    const optionsWithoutProjectRegion = {
      ...defaultOptions,
      project: '',
      region: '',
    };

    await deployToAgentEngine(optionsWithoutProjectRegion);

    expect(spawnMock).toHaveBeenCalledWith(
      getExpectedGcloudCmd(),
      toExpectedGcloudArgs(['config', 'get-value', 'project']),
      {stdio: ['ignore', 'pipe', 'pipe'], shell: false},
    );
    expect(spawnMock).toHaveBeenCalledWith(
      getExpectedGcloudCmd(),
      toExpectedGcloudArgs(['config', 'get-value', 'run/region']),
      {stdio: ['ignore', 'pipe', 'pipe'], shell: false},
    );

    expect(mockCreateInternal).toHaveBeenCalledWith(
      expect.objectContaining({
        config: expect.objectContaining({
          spec: expect.objectContaining({
            containerSpec: {
              imageUri:
                'gcloud-region-docker.pkg.dev/gcloud-project/agent-engine-repo/agent-engine-agent:latest',
            },
          }),
        }),
      }),
    );
  });

  it('should deploy successfully with custom repository name', async () => {
    await deployToAgentEngine({
      ...defaultOptions,
      repository: 'custom-repo',
    });

    expect(spawnMock).toHaveBeenCalledWith(
      getExpectedGcloudCmd(),
      expect.arrayContaining(
        toExpectedGcloudArgs([
          'builds',
          'submit',
          '--tag',
          'us-central1-docker.pkg.dev/test-project/custom-repo/agent-engine-agent:latest',
          tempFolder,
          '--project',
          'test-project',
          '--suppress-logs',
        ]),
      ),
      expect.any(Object),
    );

    expect(mockCreateInternal).toHaveBeenCalledWith(
      expect.objectContaining({
        config: expect.objectContaining({
          spec: expect.objectContaining({
            containerSpec: {
              imageUri:
                'us-central1-docker.pkg.dev/test-project/custom-repo/agent-engine-agent:latest',
            },
          }),
        }),
      }),
    );
  });

  it('should throw error if region resolution fails (unset)', async () => {
    const optionsWithoutRegion = {
      ...defaultOptions,
      region: '',
    };

    spawnMock.mockImplementation((_cmd: string, args: string[]) => {
      const subArgs = getGcloudSubcommandArgs(args);
      if (subArgs[0] === 'config' && subArgs[1] === 'get-value') {
        if (subArgs[2] === 'project') {
          return createSpawnChild({stdout: 'gcloud-project\n'});
        }
        return createSpawnChild({stdout: ''});
      }
      return createSpawnChild();
    });

    await expect(deployToAgentEngine(optionsWithoutRegion)).rejects.toThrow(
      /Region is not specified/,
    );
  });

  it('should deploy successfully when agentPath is a file', async () => {
    (isFile as Mock).mockResolvedValue(true);

    await deployToAgentEngine({
      ...defaultOptions,
      agentPath: 'path/to/agent.ts',
    });

    expect(spawnMock).toHaveBeenCalledWith(
      getExpectedGcloudCmd(),
      expect.arrayContaining(
        toExpectedGcloudArgs([
          'builds',
          'submit',
          '--tag',
          'us-central1-docker.pkg.dev/test-project/agent-engine-repo/agent-engine-agent:latest',
          tempFolder,
          '--project',
          'test-project',
          '--suppress-logs',
        ]),
      ),
      expect.any(Object),
    );
  });

  it('should deploy successfully without explicit displayName', async () => {
    const optionsWithoutDisplayName = {
      ...defaultOptions,
      displayName: undefined,
    };

    await deployToAgentEngine(optionsWithoutDisplayName);

    expect(mockCreateInternal).toHaveBeenCalledWith(
      expect.objectContaining({
        config: expect.objectContaining({
          displayName: 'agent',
        }),
      }),
    );
  });

  it('should throw error if project resolution fails (unset)', async () => {
    const optionsWithoutProject = {
      ...defaultOptions,
      project: '',
    };

    spawnMock.mockImplementation((_cmd: string, args: string[]) => {
      const subArgs = getGcloudSubcommandArgs(args);
      if (subArgs[0] === 'config' && subArgs[1] === 'get-value') {
        if (subArgs[2] === 'project') {
          return createSpawnChild({stdout: '(unset)\n'});
        }
        if (subArgs[2] === 'run/region') {
          return createSpawnChild({stdout: 'gcloud-region\n'});
        }
      }
      return createSpawnChild();
    });

    await expect(deployToAgentEngine(optionsWithoutProject)).rejects.toThrow(
      /Project is not specified/,
    );
  });

  it('should clean up existing temp folder before deploying', async () => {
    await fs.mkdir(tempFolder, {recursive: true});
    (isFolderExists as Mock).mockResolvedValue(true);

    await deployToAgentEngine(defaultOptions);

    let exists = true;
    try {
      await fs.access(tempFolder);
    } catch {
      exists = false;
    }
    expect(exists).toBe(false);
  });

  it('should throw error if required npm packages are missing in package.json', async () => {
    (loadFileData as Mock).mockResolvedValue({
      dependencies: {
        'some-other-package': '1.0.0',
      },
    });

    await expect(deployToAgentEngine(defaultOptions)).rejects.toThrow(
      'Package "@google/adk" is required but not found',
    );
  });

  it('should handle spawn failures during build', async () => {
    spawnMock.mockReturnValue(createSpawnChild({exitCode: 1}));

    await expect(deployToAgentEngine(defaultOptions)).rejects.toThrow(
      'Command failed with exit code 1',
    );
  });

  it('should throw error if Reasoning Engine creation operation times out', async () => {
    let resolveReachedLoop: () => void = () => {};
    const reachedLoopPromise = new Promise<void>((r) => {
      resolveReachedLoop = r;
    });

    mockCreateInternal.mockImplementation(() => {
      resolveReachedLoop();
      return Promise.resolve({
        name: 'operations/test-operation',
        done: false,
      });
    });

    mockGetAgentOperationInternal.mockResolvedValue({
      name: 'operations/test-operation',
      done: false,
    });

    vi.unstubAllGlobals();
    vi.useFakeTimers();

    const deployPromise = deployToAgentEngine(defaultOptions);

    await reachedLoopPromise;
    await Promise.resolve(); // yield

    for (let i = 0; i < 30; i++) {
      await vi.advanceTimersByTimeAsync(5000);
    }

    await expect(deployPromise).rejects.toThrow(
      'Reasoning Engine creation operation operations/test-operation did not complete in time.',
    );

    vi.useRealTimers();
  }, 30000);

  it('should update existing Reasoning Engine successfully when short agentEngineId is provided', async () => {
    const options = {
      ...defaultOptions,
      agentEngineId: '12345',
    };

    mockGetAgentOperationInternal.mockResolvedValue({
      done: true,
      response: {
        name: 'projects/test-project/locations/us-central1/reasoningEngines/12345',
      },
    });

    await deployToAgentEngine(options);

    expect(mockUpdateInternal).toHaveBeenCalledWith({
      name: 'projects/test-project/locations/us-central1/reasoningEngines/12345',
      config: {
        displayName: 'test-agent',
        description: undefined,
        spec: {
          agentFramework: 'google-adk',
          containerSpec: {
            imageUri:
              'us-central1-docker.pkg.dev/test-project/agent-engine-repo/agent-engine-agent:latest',
          },
          deploymentSpec: {},
        },
        updateMask: 'display_name,spec.agent_framework,spec.container_spec',
      },
    });
    expect(mockCreateInternal).not.toHaveBeenCalled();
    expect(console.info).toHaveBeenCalledWith(
      expect.stringContaining(
        'Successfully updated Reasoning Engine: projects/test-project/locations/us-central1/reasoningEngines/12345',
      ),
    );
  });

  it('should update existing Reasoning Engine successfully when full resource name agentEngineId is provided', async () => {
    const options = {
      ...defaultOptions,
      agentEngineId:
        'projects/custom-proj/locations/europe-west4/reasoningEngines/999',
    };

    mockGetAgentOperationInternal.mockResolvedValue({
      done: true,
      response: {
        name: 'projects/custom-proj/locations/europe-west4/reasoningEngines/999',
      },
    });

    await deployToAgentEngine(options);

    expect(mockUpdateInternal).toHaveBeenCalledWith({
      name: 'projects/custom-proj/locations/europe-west4/reasoningEngines/999',
      config: {
        displayName: 'test-agent',
        description: undefined,
        spec: {
          agentFramework: 'google-adk',
          containerSpec: {
            imageUri:
              'us-central1-docker.pkg.dev/test-project/agent-engine-repo/agent-engine-agent:latest',
          },
          deploymentSpec: {},
        },
        updateMask: 'display_name,spec.agent_framework,spec.container_spec',
      },
    });
    expect(mockCreateInternal).not.toHaveBeenCalled();
  });

  it('should include description in the update mask only when one is provided', async () => {
    await deployToAgentEngine({
      ...defaultOptions,
      agentEngineId: '12345',
      description: 'new-description',
    });

    expect(mockUpdateInternal).toHaveBeenCalledWith({
      name: 'projects/test-project/locations/us-central1/reasoningEngines/12345',
      config: expect.objectContaining({
        description: 'new-description',
        updateMask:
          'display_name,description,spec.agent_framework,spec.container_spec',
      }),
    });
  });

  it('should keep the display name on update when none is provided', async () => {
    await deployToAgentEngine({
      ...defaultOptions,
      agentEngineId: '12345',
      displayName: undefined,
    });

    const {config} = mockUpdateInternal.mock.calls[0][0];
    expect(config).not.toHaveProperty('displayName');
    expect(config.updateMask).toBe('spec.agent_framework,spec.container_spec');
  });

  it('should send the display name on create when none is provided', async () => {
    await deployToAgentEngine({...defaultOptions, displayName: undefined});

    expect(mockCreateInternal.mock.calls[0][0].config.displayName).toBe(
      'agent',
    );
  });

  it('should update minInstances when it is 0', async () => {
    await deployToAgentEngine({
      ...defaultOptions,
      agentEngineId: '12345',
      minInstances: 0,
    });

    const {config} = mockUpdateInternal.mock.calls[0][0];
    expect(config.spec.deploymentSpec).toEqual({minInstances: 0});
    expect(config.updateMask).toBe(
      'display_name,spec.agent_framework,spec.container_spec,spec.deployment_spec.min_instances',
    );
  });

  it('should update only minInstances when it is the only scaling option', async () => {
    await deployToAgentEngine({
      ...defaultOptions,
      agentEngineId: '12345',
      minInstances: 3,
    });

    const {config} = mockUpdateInternal.mock.calls[0][0];
    expect(config.spec.deploymentSpec).toEqual({minInstances: 3});
    expect(config.updateMask).toBe(
      'display_name,spec.agent_framework,spec.container_spec,spec.deployment_spec.min_instances',
    );
  });

  it('should update only maxInstances when it is the only scaling option', async () => {
    await deployToAgentEngine({
      ...defaultOptions,
      agentEngineId: '12345',
      maxInstances: 8,
    });

    const {config} = mockUpdateInternal.mock.calls[0][0];
    expect(config.spec.deploymentSpec).toEqual({maxInstances: 8});
    expect(config.updateMask).toBe(
      'display_name,spec.agent_framework,spec.container_spec,spec.deployment_spec.max_instances',
    );
  });

  it('should mask description, minInstances and maxInstances together on update', async () => {
    await deployToAgentEngine({
      ...defaultOptions,
      agentEngineId: '12345',
      description: 'new-description',
      minInstances: 2,
      maxInstances: 5,
    });

    const {config} = mockUpdateInternal.mock.calls[0][0];
    expect(config.spec.deploymentSpec).toEqual({
      minInstances: 2,
      maxInstances: 5,
    });
    expect(config.updateMask).toBe(
      'display_name,description,spec.agent_framework,spec.container_spec,spec.deployment_spec.min_instances,spec.deployment_spec.max_instances',
    );
  });

  it('sets spec.agentFramework to google-adk when creating a Reasoning Engine', async () => {
    await deployToAgentEngine(defaultOptions);

    const callArg = mockCreateInternal.mock.calls[0]?.[0];
    expect(callArg?.config?.spec?.agentFramework).toBe('google-adk');
    expect(callArg?.config).not.toHaveProperty('agentFramework');
  });

  it('sets spec.agentFramework to google-adk and includes spec.agent_framework in updateMask when updating a Reasoning Engine', async () => {
    await deployToAgentEngine({
      ...defaultOptions,
      agentEngineId: '12345',
    });

    const callArg = mockUpdateInternal.mock.calls[0]?.[0];
    expect(callArg?.config?.spec?.agentFramework).toBe('google-adk');
    expect(callArg?.config).not.toHaveProperty('agentFramework');
    const maskFields: string[] =
      typeof callArg?.config?.updateMask === 'string'
        ? callArg.config.updateMask.split(',')
        : [];
    expect(maskFields).toContain('spec.agent_framework');
    expect(maskFields.indexOf('spec.agent_framework')).toBeLessThan(
      maskFields.indexOf('spec.container_spec'),
    );
  });

  it('should send default scaling and resource limits on create', async () => {
    await deployToAgentEngine(defaultOptions);

    expect(
      mockCreateInternal.mock.calls[0][0].config.spec.deploymentSpec,
    ).toEqual({
      containerConcurrency: 9,
      minInstances: 1,
      maxInstances: 10,
      resourceLimits: {cpu: '1', memory: '2Gi'},
    });
  });

  it('should not overwrite server-managed env vars on update', async () => {
    await deployToAgentEngine({...defaultOptions, agentEngineId: '12345'});

    const {config} = mockUpdateInternal.mock.calls[0][0];
    expect(config.updateMask.split(',')).not.toContain(
      'spec.deployment_spec.env',
    );
    expect(config.updateMask.split(',')).not.toContain(
      'spec.deployment_spec.secret_env',
    );
    expect(config.spec.deploymentSpec).not.toHaveProperty('env');
    expect(config.spec.deploymentSpec).not.toHaveProperty('secretEnv');
  });

  it('should not send an update mask when creating a Reasoning Engine', async () => {
    await deployToAgentEngine(defaultOptions);

    expect(mockCreateInternal.mock.calls[0][0].config).not.toHaveProperty(
      'updateMask',
    );
  });

  it('should throw descriptive error if update operation times out when agentEngineId is provided', async () => {
    const options = {
      ...defaultOptions,
      agentEngineId: '12345',
    };

    let resolveReachedLoop: () => void = () => {};
    const reachedLoopPromise = new Promise<void>((r) => {
      resolveReachedLoop = r;
    });

    mockUpdateInternal.mockImplementation(() => {
      resolveReachedLoop();
      return Promise.resolve({
        name: 'operations/test-update-op',
        done: false,
      });
    });

    mockGetAgentOperationInternal.mockResolvedValue({
      name: 'operations/test-update-op',
      done: false,
    });

    vi.unstubAllGlobals();
    vi.useFakeTimers();

    const deployPromise = deployToAgentEngine(options);

    await reachedLoopPromise;
    await Promise.resolve(); // yield

    for (let i = 0; i < 30; i++) {
      await vi.advanceTimersByTimeAsync(5000);
    }

    await expect(deployPromise).rejects.toThrow(
      'Reasoning Engine update operation operations/test-update-op did not complete in time.',
    );

    vi.useRealTimers();
  }, 30000);

  it('should throw descriptive error if update operation returns apiResponse.error', async () => {
    const options = {
      ...defaultOptions,
      agentEngineId: '12345',
    };

    mockUpdateInternal.mockResolvedValue({
      name: 'operations/test-update-op',
      done: false,
    });

    mockGetAgentOperationInternal.mockResolvedValue({
      name: 'operations/test-update-op',
      done: true,
      error: {
        code: 404,
        message: 'Resource not found',
      },
    });

    await expect(deployToAgentEngine(options)).rejects.toThrow(
      'Reasoning Engine update failed: [Code 404] Resource not found',
    );
  });

  describe('telemetry and deployment env', () => {
    let agentDir: string;

    beforeEach(async () => {
      agentDir = await fs.realpath(
        await fs.mkdtemp(path.join(os.tmpdir(), 'adk-agent-dir-')),
      );
      defaultOptions.agentPath = agentDir;
      vi.spyOn(console, 'warn').mockImplementation(() => {});
    });

    afterEach(async () => {
      await fs.rm(agentDir, {recursive: true, force: true});
    });

    async function writeDotenv(content: string) {
      await fs.writeFile(path.join(agentDir, '.env'), content);
    }

    function getDockerfileContent(): string {
      const call = (saveToFile as Mock).mock.calls.find(
        (c) => String(c[0]) === path.join(tempFolder, 'Dockerfile'),
      );
      expect(call).toBeDefined();
      return String(call?.[1]);
    }

    function getCreatedEnv(): unknown {
      return mockCreateInternal.mock.calls[0][0].config.spec.deploymentSpec.env;
    }

    it('should start the server with --otel_to_cloud and set telemetry env when otelToCloud is true', async () => {
      await deployToAgentEngine({...defaultOptions, otelToCloud: true});

      expect(getDockerfileContent()).toContain('--otel_to_cloud');
      expect(getCreatedEnv()).toEqual([
        {name: 'GOOGLE_CLOUD_AGENT_ENGINE_ENABLE_TELEMETRY', value: 'true'},
        {name: 'ADK_CAPTURE_MESSAGE_CONTENT_IN_SPANS', value: 'false'},
      ]);
      expect(console.warn).not.toHaveBeenCalled();
    });

    it('should not enable telemetry or send env when otelToCloud is false and there is no .env', async () => {
      await deployToAgentEngine({...defaultOptions, otelToCloud: false});

      expect(getDockerfileContent()).not.toContain('--otel_to_cloud');
      expect(
        mockCreateInternal.mock.calls[0][0].config.spec.deploymentSpec,
      ).not.toHaveProperty('env');
    });

    it.each(['true', '1'])(
      'should enable telemetry when .env sets GOOGLE_CLOUD_AGENT_ENGINE_ENABLE_TELEMETRY=%s',
      async (value) => {
        await writeDotenv(
          `GOOGLE_CLOUD_AGENT_ENGINE_ENABLE_TELEMETRY=${value}\nMY_VAR=hello\n`,
        );

        await deployToAgentEngine(defaultOptions);

        expect(getDockerfileContent()).toContain('--otel_to_cloud');
        expect(getCreatedEnv()).toEqual([
          {name: 'GOOGLE_CLOUD_AGENT_ENGINE_ENABLE_TELEMETRY', value},
          {name: 'MY_VAR', value: 'hello'},
        ]);
        expect(console.info).toHaveBeenCalledWith(
          `\`--otel_to_cloud\` is set to true by GOOGLE_CLOUD_AGENT_ENGINE_ENABLE_TELEMETRY in ${path.join(agentDir, '.env')}`,
        );
      },
    );

    it('should not enable telemetry when .env sets GOOGLE_CLOUD_AGENT_ENGINE_ENABLE_TELEMETRY=false', async () => {
      await writeDotenv('GOOGLE_CLOUD_AGENT_ENGINE_ENABLE_TELEMETRY=false\n');

      await deployToAgentEngine(defaultOptions);

      expect(getDockerfileContent()).not.toContain('--otel_to_cloud');
      expect(getCreatedEnv()).toEqual([
        {name: 'GOOGLE_CLOUD_AGENT_ENGINE_ENABLE_TELEMETRY', value: 'false'},
      ]);
    });

    it('should let otelToCloud override GOOGLE_CLOUD_AGENT_ENGINE_ENABLE_TELEMETRY in .env', async () => {
      await writeDotenv('GOOGLE_CLOUD_AGENT_ENGINE_ENABLE_TELEMETRY=false\n');

      await deployToAgentEngine({...defaultOptions, otelToCloud: true});

      expect(getDockerfileContent()).toContain('--otel_to_cloud');
      expect(getCreatedEnv()).toEqual([
        {name: 'GOOGLE_CLOUD_AGENT_ENGINE_ENABLE_TELEMETRY', value: 'true'},
        {name: 'ADK_CAPTURE_MESSAGE_CONTENT_IN_SPANS', value: 'false'},
      ]);
      expect(console.warn).toHaveBeenCalledWith(
        'Ignoring GOOGLE_CLOUD_AGENT_ENGINE_ENABLE_TELEMETRY in .env as `--otel_to_cloud` was explicitly passed and takes precedence',
      );
    });

    it('should keep user content capture settings and leave OTEL_INSTRUMENTATION_GENAI_CAPTURE_MESSAGE_CONTENT unset by default', async () => {
      await writeDotenv('ADK_CAPTURE_MESSAGE_CONTENT_IN_SPANS=true\n');

      await deployToAgentEngine({...defaultOptions, otelToCloud: true});

      expect(getCreatedEnv()).toEqual([
        {name: 'ADK_CAPTURE_MESSAGE_CONTENT_IN_SPANS', value: 'true'},
        {name: 'GOOGLE_CLOUD_AGENT_ENGINE_ENABLE_TELEMETRY', value: 'true'},
      ]);
    });

    it('should forward OTEL_INSTRUMENTATION_GENAI_CAPTURE_MESSAGE_CONTENT when the user sets it', async () => {
      await writeDotenv(
        'OTEL_INSTRUMENTATION_GENAI_CAPTURE_MESSAGE_CONTENT=true\n',
      );

      await deployToAgentEngine({...defaultOptions, otelToCloud: true});

      expect(getCreatedEnv()).toEqual([
        {
          name: 'OTEL_INSTRUMENTATION_GENAI_CAPTURE_MESSAGE_CONTENT',
          value: 'true',
        },
        {name: 'GOOGLE_CLOUD_AGENT_ENGINE_ENABLE_TELEMETRY', value: 'true'},
        {name: 'ADK_CAPTURE_MESSAGE_CONTENT_IN_SPANS', value: 'false'},
      ]);
    });

    it('should drop platform-injected variables and merge caller env over .env', async () => {
      await writeDotenv(
        [
          'GOOGLE_CLOUD_PROJECT=env-project',
          'GOOGLE_CLOUD_LOCATION=env-location',
          'GOOGLE_CLOUD_AGENT_ENGINE_ID=env-id',
          'GOOGLE_CLOUD_AGENT_ENGINE_LOCATION=env-engine-location',
          'MY_VAR=from-dotenv',
          'OTHER_VAR=other',
        ].join('\n'),
      );

      await deployToAgentEngine({
        ...defaultOptions,
        env: [
          {name: 'MY_VAR', value: 'from-caller'},
          {name: 'K_REVISION', value: 'caller-revision'},
          {name: 'CALLER_VAR', value: 'caller'},
        ],
      });

      expect(getCreatedEnv()).toEqual([
        {name: 'MY_VAR', value: 'from-caller'},
        {name: 'OTHER_VAR', value: 'other'},
        {name: 'CALLER_VAR', value: 'caller'},
      ]);
      expect(getDockerfileContent()).not.toContain('--otel_to_cloud');
    });

    it('populates project and region from .env when options are omitted', async () => {
      await writeDotenv(
        'GOOGLE_CLOUD_PROJECT=env-project-123\nGOOGLE_CLOUD_LOCATION=europe-west1\n',
      );

      const optionsWithoutProjectOrRegion = {
        ...defaultOptions,
        project: undefined,
        region: undefined,
      };

      await deployToAgentEngine(optionsWithoutProjectOrRegion);

      expect(spawnMock).toHaveBeenCalledWith(
        getExpectedGcloudCmd(),
        expect.arrayContaining(
          toExpectedGcloudArgs([
            'builds',
            'submit',
            '--tag',
            expect.stringContaining(
              'europe-west1-docker.pkg.dev/env-project-123/agent-engine-repo/agent-engine-',
            ),
            '--project',
            'env-project-123',
          ]),
        ),
        expect.anything(),
      );
      expect(console.info).toHaveBeenCalledWith(
        expect.stringContaining(
          '`--project` is set by GOOGLE_CLOUD_PROJECT in',
        ),
      );
      expect(console.info).toHaveBeenCalledWith(
        expect.stringContaining(
          '`--region` is set by GOOGLE_CLOUD_LOCATION in',
        ),
      );
    });

    it('warns and prefers CLI options when project and region are passed and .env defines them', async () => {
      await writeDotenv(
        'GOOGLE_CLOUD_PROJECT=env-project\nGOOGLE_CLOUD_LOCATION=env-location\n',
      );

      await deployToAgentEngine({
        ...defaultOptions,
        project: 'cli-project',
        region: 'us-east4',
      });

      expect(console.warn).toHaveBeenCalledWith(
        'Ignoring GOOGLE_CLOUD_PROJECT in .env as `--project` was explicitly passed and takes precedence',
      );
      expect(console.warn).toHaveBeenCalledWith(
        'Ignoring GOOGLE_CLOUD_LOCATION in .env as `--region` was explicitly passed and takes precedence',
      );
      expect(spawnMock).toHaveBeenCalledWith(
        getExpectedGcloudCmd(),
        expect.arrayContaining(
          toExpectedGcloudArgs([
            'builds',
            'submit',
            '--tag',
            expect.stringContaining(
              'us-east4-docker.pkg.dev/cli-project/agent-engine-repo/agent-engine-',
            ),
            '--project',
            'cli-project',
          ]),
        ),
        expect.anything(),
      );
    });

    it('should rethrow .env read errors other than a missing file', async () => {
      await fs.mkdir(path.join(agentDir, '.env'));

      await expect(deployToAgentEngine(defaultOptions)).rejects.toThrow(
        /EISDIR/,
      );
      expect(spawnMock).not.toHaveBeenCalled();
    });

    it('does not log runtime-injection warning when .env has empty GOOGLE_CLOUD_PROJECT or GOOGLE_CLOUD_LOCATION', async () => {
      await writeDotenv(
        'GOOGLE_CLOUD_PROJECT=\nGOOGLE_CLOUD_LOCATION=\nMY_VAR=hello\n',
      );

      await deployToAgentEngine(defaultOptions);

      expect(console.warn).not.toHaveBeenCalledWith(
        expect.stringContaining('Agent Engine runtime sets it'),
      );
    });

    it('forwards memoryServiceUri into the generated Dockerfile CMD', async () => {
      await deployToAgentEngine({
        ...defaultOptions,
        memoryServiceUri: 'rag://test-corpus',
      });

      expect(getDockerfileContent()).toContain(
        "--memory_service_uri='rag://test-corpus'",
      );
    });

    it('should accept caller env as a name-to-value map', async () => {
      await deployToAgentEngine({
        ...defaultOptions,
        env: {CALLER_VAR: 'caller'},
      });

      expect(getCreatedEnv()).toEqual([{name: 'CALLER_VAR', value: 'caller'}]);
    });

    it('should not print .env values in notices', async () => {
      await writeDotenv(
        'GOOGLE_CLOUD_AGENT_ENGINE_ENABLE_TELEMETRY=1\nGOOGLE_CLOUD_PROJECT=secret-project\nAPI_KEY=secret-key\n',
      );

      await deployToAgentEngine(defaultOptions);

      const messages = [
        ...(console.info as Mock).mock.calls,
        ...(console.warn as Mock).mock.calls,
      ].map((call) => call.join(' '));
      expect(messages.some((m) => m.includes('secret'))).toBe(false);
    });

    it('should send the resolved env in the update request', async () => {
      await writeDotenv('MY_VAR=hello\n');
      mockGetAgentOperationInternal.mockResolvedValue({
        done: true,
        response: {
          name: 'projects/test-project/locations/us-central1/reasoningEngines/12345',
        },
      });

      await deployToAgentEngine({
        ...defaultOptions,
        agentEngineId: '12345',
        otelToCloud: true,
      });

      expect(mockCreateInternal).not.toHaveBeenCalled();
      expect(mockUpdateInternal).toHaveBeenCalledWith({
        name: 'projects/test-project/locations/us-central1/reasoningEngines/12345',
        config: expect.objectContaining({
          spec: expect.objectContaining({
            deploymentSpec: expect.objectContaining({
              env: [
                {name: 'MY_VAR', value: 'hello'},
                {
                  name: 'GOOGLE_CLOUD_AGENT_ENGINE_ENABLE_TELEMETRY',
                  value: 'true',
                },
                {name: 'ADK_CAPTURE_MESSAGE_CONTENT_IN_SPANS', value: 'false'},
              ],
            }),
          }),
        }),
      });
      const {config} = mockUpdateInternal.mock.calls[0][0];
      expect(config.updateMask.split(',')).toContain(
        'spec.deployment_spec.env',
      );
      expect(config.updateMask.split(',')).not.toContain(
        'spec.deployment_spec.secret_env',
      );
      expect(getDockerfileContent()).toContain('--otel_to_cloud');
    });

    it('deploys by default without auth env vars', async () => {
      await deployToAgentEngine(defaultOptions);

      expect(mockCreateInternal).toHaveBeenCalledTimes(1);
      expect(getCreatedEnv()).toBeUndefined();
    });

    it('forwards ADK_AUTH_TOKEN from .env', async () => {
      await writeDotenv(`${AUTH_TOKEN_ENV_VAR}=agent-engine-token\n`);

      await deployToAgentEngine(defaultOptions);

      expect(getCreatedEnv()).toEqual([
        {name: AUTH_TOKEN_ENV_VAR, value: 'agent-engine-token'},
      ]);
    });

    it('forwards ADK_AUTH_TOKEN from options.env', async () => {
      await deployToAgentEngine({
        ...defaultOptions,
        env: {[AUTH_TOKEN_ENV_VAR]: 'caller-auth-token'},
      });

      expect(getCreatedEnv()).toEqual([
        {name: AUTH_TOKEN_ENV_VAR, value: 'caller-auth-token'},
      ]);
    });

    it.each([
      {
        label: 'whitespace-only ADK_AUTH_TOKEN',
        envVar: AUTH_TOKEN_ENV_VAR,
        value: '   ',
      },
      {
        label: 'ADK_AUTH_TOKEN with internal space',
        envVar: AUTH_TOKEN_ENV_VAR,
        value: 'ae-tok with spaces',
      },
      {
        label: 'ADK_AUTH_TOKEN with newline',
        envVar: AUTH_TOKEN_ENV_VAR,
        value: 'ae-tok\nEXTRA=1',
      },
      {
        label: 'ADK_AUTH_TOKEN with non-ASCII character',
        envVar: AUTH_TOKEN_ENV_VAR,
        value: 'ae-tok-café',
      },
      {
        label: 'whitespace-only ADK_A2A_AUTH_TOKEN',
        envVar: A2A_AUTH_TOKEN_ENV_VAR,
        value: ' \t ',
      },
      {
        label: 'ADK_A2A_AUTH_TOKEN with control character',
        envVar: A2A_AUTH_TOKEN_ENV_VAR,
        value: 'ae-tok\x00tail',
      },
    ])(
      'rejects invalid $label in options.env before staging without echoing the raw token',
      async ({envVar, value}) => {
        let errorMessage = '';
        try {
          await deployToAgentEngine({
            ...defaultOptions,
            tempFolder: undefined,
            env: {[envVar]: value},
          });
        } catch (error: unknown) {
          if (error instanceof Error) {
            errorMessage = error.message;
          }
        }

        expect(errorMessage).toContain(`Invalid ${envVar}`);
        expect(errorMessage).not.toContain('ae-tok');
        expect(AgentLoader).not.toHaveBeenCalled();
        expect(createTempDir).not.toHaveBeenCalled();
        expect(spawnMock).not.toHaveBeenCalled();
        expect(mockCreateInternal).not.toHaveBeenCalled();
      },
    );

    it('rejects whitespace-only ADK_AUTH_TOKEN in .env before staging', async () => {
      await writeDotenv(`${AUTH_TOKEN_ENV_VAR}="   "\n`);

      await expect(
        deployToAgentEngine({...defaultOptions, tempFolder: undefined}),
      ).rejects.toThrow(`Invalid ${AUTH_TOKEN_ENV_VAR}`);

      expect(AgentLoader).not.toHaveBeenCalled();
      expect(createTempDir).not.toHaveBeenCalled();
      expect(spawnMock).not.toHaveBeenCalled();
      expect(mockCreateInternal).not.toHaveBeenCalled();
    });

    it('forwards enableDevRoutes to the Dockerfile', async () => {
      await deployToAgentEngine({
        ...defaultOptions,
        enableDevRoutes: true,
      });

      const dockerfile = getDockerfileContent();
      expect(dockerfile).toContain('--enable_dev_routes');
    });

    it('warns when deploying with the Web UI enabled', async () => {
      await deployToAgentEngine({...defaultOptions, withUi: true});

      expect(console.warn).toHaveBeenCalledWith(WITH_UI_WARNING_MESSAGE);
    });

    it('preserves __proto__ as an ordinary env entry without dropping it for array and record env inputs', async () => {
      const recordWithProto: Record<string, string> = JSON.parse(
        '{"__proto__":"from-record","SAFE_VAR":"ok"}',
      );

      await deployToAgentEngine({
        ...defaultOptions,
        env: recordWithProto,
      });
      expect(getCreatedEnv()).toEqual([
        {name: '__proto__', value: 'from-record'},
        {name: 'SAFE_VAR', value: 'ok'},
      ]);

      mockCreateInternal.mockClear();

      await deployToAgentEngine({
        ...defaultOptions,
        env: [
          {name: '__proto__', value: 'from-array'},
          {name: 'ARRAY_VAR', value: 'yes'},
        ],
      });
      expect(getCreatedEnv()).toEqual([
        {name: '__proto__', value: 'from-array'},
        {name: 'ARRAY_VAR', value: 'yes'},
      ]);
    });
  });

  describe('input and resource validation', () => {
    it.each([
      {label: 'dot appName', overrides: {appName: '.'}},
      {label: 'dot-dot appName', overrides: {appName: '..'}},
      {label: 'traversal appName', overrides: {appName: '../evil'}},
      {
        label: 'traversal derived from agentPath',
        overrides: {agentPath: '..', appName: undefined},
      },
    ])(
      'rejects $label before staging or spawning gcloud',
      async ({overrides}) => {
        await expect(
          deployToAgentEngine({
            ...defaultOptions,
            tempFolder: undefined,
            ...overrides,
          }),
        ).rejects.toBeInstanceOf(InputValidationError);

        expect(createTempDir).not.toHaveBeenCalled();
        expect(spawnMock).not.toHaveBeenCalled();
        expect(mockCreateInternal).not.toHaveBeenCalled();
        expect(mockUpdateInternal).not.toHaveBeenCalled();
      },
    );

    it('rejects non-traversal invalid Dockerfile token appName before AgentLoader or staging', async () => {
      await expect(
        deployToAgentEngine({
          ...defaultOptions,
          appName: 'bad app\nRUN id',
          tempFolder: undefined,
        }),
      ).rejects.toThrow(/Invalid appName/);

      expect(AgentLoader).not.toHaveBeenCalled();
      expect(createTempDir).not.toHaveBeenCalled();
      expect(spawnMock).not.toHaveBeenCalled();
      expect(mockCreateInternal).not.toHaveBeenCalled();
    });

    it('uses options.appName when provided instead of deriving from agentPath', async () => {
      await deployToAgentEngine({
        ...defaultOptions,
        appName: 'custom-engine-app',
      });

      expect(spawnMock).toHaveBeenCalledWith(
        getExpectedGcloudCmd(),
        expect.arrayContaining(
          toExpectedGcloudArgs([
            '--tag',
            'us-central1-docker.pkg.dev/test-project/agent-engine-repo/agent-engine-custom-engine-app:latest',
          ]),
        ),
        expect.any(Object),
      );
    });

    it.each(['../evil', 'bad/project', 'proj:id', 'bad..proj', '.'])(
      'rejects malformed project %j before staging or calling Vertex AI',
      async (project) => {
        await expect(
          deployToAgentEngine({
            ...defaultOptions,
            project,
            tempFolder: undefined,
          }),
        ).rejects.toBeInstanceOf(InputValidationError);

        expect(createTempDir).not.toHaveBeenCalled();
        expect(spawnMock).not.toHaveBeenCalled();
        expect(mockCreateInternal).not.toHaveBeenCalled();
      },
    );

    it.each(['../evil', 'us/central1', 'us.central1', '.'])(
      'rejects malformed region %j before staging or calling Vertex AI',
      async (region) => {
        await expect(
          deployToAgentEngine({
            ...defaultOptions,
            region,
            tempFolder: undefined,
          }),
        ).rejects.toBeInstanceOf(InputValidationError);

        expect(createTempDir).not.toHaveBeenCalled();
        expect(spawnMock).not.toHaveBeenCalled();
        expect(mockCreateInternal).not.toHaveBeenCalled();
      },
    );

    it.each([
      '../evil',
      'repo/sub',
      '-flag',
      'repo;rm',
      'repo.dot',
      'a'.repeat(64),
    ])(
      'rejects malformed repository %j before AgentLoader, staging, or gcloud',
      async (repository) => {
        await expect(
          deployToAgentEngine({
            ...defaultOptions,
            repository,
            tempFolder: undefined,
          }),
        ).rejects.toBeInstanceOf(InputValidationError);

        expect(AgentLoader).not.toHaveBeenCalled();
        expect(createTempDir).not.toHaveBeenCalled();
        expect(spawnMock).not.toHaveBeenCalled();
        expect(mockCreateInternal).not.toHaveBeenCalled();
      },
    );

    it.each([
      '../evil',
      'bucket/sub',
      'gs://custom-bucket',
      'bucket..name',
      'UPPER_BUCKET',
      'ab',
      '-flag',
      'bucket;rm',
      'a'.repeat(64),
    ])(
      'rejects malformed stagingBucket %j before AgentLoader, staging, or gcloud',
      async (stagingBucket) => {
        await expect(
          deployToAgentEngine({
            ...defaultOptions,
            stagingBucket,
            tempFolder: undefined,
          }),
        ).rejects.toBeInstanceOf(InputValidationError);

        expect(AgentLoader).not.toHaveBeenCalled();
        expect(createTempDir).not.toHaveBeenCalled();
        expect(spawnMock).not.toHaveBeenCalled();
        expect(mockCreateInternal).not.toHaveBeenCalled();
      },
    );

    it('accepts a valid dot-separated GCS stagingBucket name', async () => {
      await deployToAgentEngine({
        ...defaultOptions,
        stagingBucket: 'my.staging-bucket_1',
      });

      expect(spawnMock).toHaveBeenCalledWith(
        getExpectedGcloudCmd(),
        expect.arrayContaining(
          toExpectedGcloudArgs([
            '--gcs-log-dir',
            'gs://my.staging-bucket_1/logs',
          ]),
        ),
        expect.any(Object),
      );
    });

    it.each([
      '',
      'abc',
      '123/../456',
      'projects/p/locations/l/datasets/123',
      'projects/p/locations/l/reasoningEngines/abc',
      'projects/../locations/us-central1/reasoningEngines/123',
    ])(
      'rejects malformed agentEngineId %j before staging, Cloud Build, or updateInternal',
      async (agentEngineId) => {
        await expect(
          deployToAgentEngine({
            ...defaultOptions,
            agentEngineId,
            tempFolder: undefined,
          }),
        ).rejects.toBeInstanceOf(InputValidationError);

        expect(createTempDir).not.toHaveBeenCalled();
        expect(spawnMock).not.toHaveBeenCalled();
        expect(mockCreateInternal).not.toHaveBeenCalled();
        expect(mockUpdateInternal).not.toHaveBeenCalled();
      },
    );

    it.each([
      {label: 'traversal path', operationName: 'operations/../secret'},
      {label: 'query injection', operationName: 'operations/op?x=1'},
      {label: 'missing operation name', operationName: undefined},
    ])(
      'rejects malformed LRO operationName ($label) before polling getAgentOperationInternal',
      async ({operationName}) => {
        mockCreateInternal.mockResolvedValue({
          name: operationName,
          done: false,
        });

        await expect(
          deployToAgentEngine(defaultOptions),
        ).rejects.toBeInstanceOf(InputValidationError);

        expect(mockGetAgentOperationInternal).not.toHaveBeenCalled();
      },
    );
  });

  describe('agent engine config file support', () => {
    let agentDir: string;

    beforeEach(async () => {
      agentDir = await fs.realpath(
        await fs.mkdtemp(path.join(os.tmpdir(), 'adk-agent-config-deploy-')),
      );
      defaultOptions.agentPath = agentDir;
      vi.spyOn(console, 'warn').mockImplementation(() => {});
    });

    afterEach(async () => {
      await fs.rm(agentDir, {recursive: true, force: true});
    });

    it('fails before staging or running Cloud Build when explicit agentEngineConfigFile is missing', async () => {
      const missingConfig = path.join(agentDir, 'missing_config.json');

      await expect(
        deployToAgentEngine({
          ...defaultOptions,
          tempFolder: undefined,
          agentEngineConfigFile: missingConfig,
        }),
      ).rejects.toThrow(`Agent Engine config file not found: ${missingConfig}`);

      expect(AgentLoader).not.toHaveBeenCalled();
      expect(createTempDir).not.toHaveBeenCalled();
      expect(spawnMock).not.toHaveBeenCalled();
      expect(mockCreateInternal).not.toHaveBeenCalled();
    });

    it('loads .agent_engine_config.json from agentDir when agentEngineConfigFile is omitted', async () => {
      await fs.writeFile(
        path.join(agentDir, '.agent_engine_config.json'),
        JSON.stringify({
          display_name: 'Config Agent',
          description: 'From config',
          labels: {env: 'staging'},
          encryption_spec: {
            kms_key_name:
              'projects/p/locations/us-central1/keyRings/r/cryptoKeys/k',
          },
          service_account: 'sa@proj.iam.gserviceaccount.com',
          container_concurrency: 4,
          min_instances: 2,
          max_instances: 6,
          resource_limits: {cpu: '2', memory: '4Gi'},
          psc_interface_config: {
            network_attachment:
              'projects/p/regions/us-central1/networkAttachments/n',
          },
          env_vars: {CONFIG_KEY: 'config-val'},
        }),
        'utf-8',
      );

      await deployToAgentEngine({
        ...defaultOptions,
        displayName: undefined,
      });

      expect(mockCreateInternal).toHaveBeenCalledWith({
        config: {
          displayName: 'Config Agent',
          description: 'From config',
          labels: {env: 'staging'},
          encryptionSpec: {
            kmsKeyName:
              'projects/p/locations/us-central1/keyRings/r/cryptoKeys/k',
          },
          spec: {
            agentFramework: 'google-adk',
            serviceAccount: 'sa@proj.iam.gserviceaccount.com',
            containerSpec: {
              imageUri: expect.stringContaining(
                'us-central1-docker.pkg.dev/test-project/agent-engine-repo/agent-engine-',
              ),
            },
            deploymentSpec: {
              containerConcurrency: 4,
              minInstances: 2,
              maxInstances: 6,
              resourceLimits: {cpu: '2', memory: '4Gi'},
              pscInterfaceConfig: {
                networkAttachment:
                  'projects/p/regions/us-central1/networkAttachments/n',
              },
              env: [{name: 'CONFIG_KEY', value: 'config-val'}],
            },
          },
        },
      });
    });

    it('prefers explicit agentEngineConfigFile over .agent_engine_config.json in agentDir', async () => {
      await fs.writeFile(
        path.join(agentDir, '.agent_engine_config.json'),
        JSON.stringify({display_name: 'Default Config'}),
        'utf-8',
      );
      const explicitConfig = path.join(agentDir, 'custom.json');
      await fs.writeFile(
        explicitConfig,
        JSON.stringify({display_name: 'Explicit Config'}),
        'utf-8',
      );

      await deployToAgentEngine({
        ...defaultOptions,
        displayName: undefined,
        agentEngineConfigFile: explicitConfig,
      });

      expect(mockCreateInternal.mock.calls[0]?.[0]?.config?.displayName).toBe(
        'Explicit Config',
      );
    });

    it.each([
      {
        name: 'uses config displayName when CLI displayName is undefined',
        cliDisplayName: undefined,
        configDisplayName: 'Name From Config',
        expectedDisplayName: 'Name From Config',
      },
      {
        name: 'uses config displayName when CLI displayName is empty string',
        cliDisplayName: '',
        configDisplayName: 'Name From Config',
        expectedDisplayName: 'Name From Config',
      },
      {
        name: 'CLI displayName overrides config displayName',
        cliDisplayName: 'Name From CLI',
        configDisplayName: 'Name From Config',
        expectedDisplayName: 'Name From CLI',
      },
      {
        name: 'falls back to appName when config displayName is empty string',
        cliDisplayName: undefined,
        configDisplayName: '',
        expectedDisplayName: undefined,
      },
    ])(
      '$name',
      async ({cliDisplayName, configDisplayName, expectedDisplayName}) => {
        await fs.writeFile(
          path.join(agentDir, '.agent_engine_config.json'),
          JSON.stringify({display_name: configDisplayName}),
          'utf-8',
        );

        await deployToAgentEngine({
          ...defaultOptions,
          displayName: cliDisplayName,
        });

        expect(mockCreateInternal.mock.calls[0]?.[0]?.config?.displayName).toBe(
          expectedDisplayName ?? path.basename(agentDir),
        );
      },
    );

    it('omits empty config displayName on update while forwarding config fields in updateMask', async () => {
      await fs.writeFile(
        path.join(agentDir, '.agent_engine_config.json'),
        JSON.stringify({
          display_name: '',
          container_concurrency: 6,
          resource_limits: {cpu: '4', memory: '8Gi'},
          labels: {tier: 'prod'},
        }),
        'utf-8',
      );

      await deployToAgentEngine({
        ...defaultOptions,
        displayName: undefined,
        agentEngineId: '12345',
      });

      const callArg = mockUpdateInternal.mock.calls[0]?.[0];
      expect(callArg?.config).not.toHaveProperty('displayName');
      expect(callArg?.config?.labels).toEqual({tier: 'prod'});
      expect(callArg?.config?.spec?.deploymentSpec).toEqual({
        containerConcurrency: 6,
        resourceLimits: {cpu: '4', memory: '8Gi'},
      });
      expect(callArg?.config?.updateMask).toBe(
        'labels,spec.agent_framework,spec.container_spec,spec.deployment_spec.container_concurrency,spec.deployment_spec.resource_limits',
      );
    });

    it('omits immutable encryptionSpec and encryption_spec updateMask when updating an existing Reasoning Engine', async () => {
      await fs.writeFile(
        path.join(agentDir, '.agent_engine_config.json'),
        JSON.stringify({
          encryption_spec: {
            kms_key_name:
              'projects/p/locations/us-central1/keyRings/r/cryptoKeys/k',
          },
          labels: {tier: 'prod'},
          container_concurrency: 6,
        }),
        'utf-8',
      );

      await deployToAgentEngine({
        ...defaultOptions,
        displayName: undefined,
        agentEngineId: '12345',
      });

      const callArg = mockUpdateInternal.mock.calls[0]?.[0];
      expect(callArg?.config).not.toHaveProperty('encryptionSpec');
      expect(callArg?.config?.labels).toEqual({tier: 'prod'});
      expect(callArg?.config?.updateMask).toBe(
        'labels,spec.agent_framework,spec.container_spec,spec.deployment_spec.container_concurrency',
      );
      expect(callArg?.config?.updateMask.split(',')).not.toContain(
        'encryption_spec',
      );
      expect(console.info).toHaveBeenCalledWith(
        'Ignoring encryptionSpec in Agent Engine config on update as encryptionSpec is immutable after creation.',
      );
    });

    it('omits empty encryptionSpec and pscInterfaceConfig objects on create and update', async () => {
      await fs.writeFile(
        path.join(agentDir, '.agent_engine_config.json'),
        JSON.stringify({
          encryption_spec: {kms_key_name: ''},
          psc_interface_config: {},
        }),
        'utf-8',
      );

      await deployToAgentEngine(defaultOptions);
      const createConfig = mockCreateInternal.mock.calls[0]?.[0]?.config;
      expect(createConfig).not.toHaveProperty('encryptionSpec');
      expect(createConfig?.spec?.deploymentSpec).not.toHaveProperty(
        'pscInterfaceConfig',
      );

      await deployToAgentEngine({
        ...defaultOptions,
        displayName: undefined,
        agentEngineId: '12345',
      });
      const updateConfig = mockUpdateInternal.mock.calls[0]?.[0]?.config;
      expect(updateConfig).not.toHaveProperty('encryptionSpec');
      expect(updateConfig?.spec?.deploymentSpec).not.toHaveProperty(
        'pscInterfaceConfig',
      );
      expect(updateConfig?.updateMask).toBe(
        'spec.agent_framework,spec.container_spec',
      );
    });

    it('merges env with caller > .env > config precedence and logs sorted overridden names without secrets', async () => {
      await fs.writeFile(
        path.join(agentDir, '.agent_engine_config.json'),
        JSON.stringify({
          env_vars: {
            CONFIG_ONLY: 'from-config',
            Z_SHARED: 'config-secret-z',
            A_SHARED: 'config-secret-a',
            GOOGLE_CLOUD_PROJECT: 'ignored-config-project',
          },
        }),
        'utf-8',
      );
      await fs.writeFile(
        path.join(agentDir, '.env'),
        'Z_SHARED=dotenv-secret-z\nA_SHARED=dotenv-secret-a\nDOTENV_ONLY=dotenv-secret-only\n',
        'utf-8',
      );

      await deployToAgentEngine({
        ...defaultOptions,
        env: {A_SHARED: 'caller-secret-a', CALLER_ONLY: 'caller-val'},
      });

      expect(
        mockCreateInternal.mock.calls[0]?.[0]?.config?.spec?.deploymentSpec
          ?.env,
      ).toEqual([
        {name: 'CONFIG_ONLY', value: 'from-config'},
        {name: 'Z_SHARED', value: 'dotenv-secret-z'},
        {name: 'A_SHARED', value: 'caller-secret-a'},
        {name: 'DOTENV_ONLY', value: 'dotenv-secret-only'},
        {name: 'CALLER_ONLY', value: 'caller-val'},
      ]);

      const infoMessages = (console.info as Mock).mock.calls.map((c) =>
        c.join(' '),
      );
      expect(infoMessages).toContain(
        'Overriding env vars in Agent Engine config: A_SHARED, Z_SHARED',
      );
      const allLogs = [
        ...infoMessages,
        ...(console.warn as Mock).mock.calls.map((c) => c.join(' ')),
      ].join('\n');
      expect(allLogs).not.toContain('secret');
    });

    it('attributes GOOGLE_CLOUD_AGENT_ENGINE_ENABLE_TELEMETRY from config file when .env and caller omit it', async () => {
      const configPath = path.join(agentDir, '.agent_engine_config.json');
      await fs.writeFile(
        configPath,
        JSON.stringify({
          env_vars: {GOOGLE_CLOUD_AGENT_ENGINE_ENABLE_TELEMETRY: '1'},
        }),
        'utf-8',
      );

      await deployToAgentEngine(defaultOptions);

      expect(console.info).toHaveBeenCalledWith(
        `\`--otel_to_cloud\` is set to true by GOOGLE_CLOUD_AGENT_ENGINE_ENABLE_TELEMETRY in ${configPath}`,
      );
    });

    it('warns when otelToCloud overrides GOOGLE_CLOUD_AGENT_ENGINE_ENABLE_TELEMETRY in config file', async () => {
      await fs.writeFile(
        path.join(agentDir, '.agent_engine_config.json'),
        JSON.stringify({
          env_vars: {GOOGLE_CLOUD_AGENT_ENGINE_ENABLE_TELEMETRY: 'false'},
        }),
        'utf-8',
      );

      await deployToAgentEngine({...defaultOptions, otelToCloud: true});

      expect(console.warn).toHaveBeenCalledWith(
        'Ignoring GOOGLE_CLOUD_AGENT_ENGINE_ENABLE_TELEMETRY in Agent Engine config as `--otel_to_cloud` was explicitly passed and takes precedence',
      );
      expect(
        mockCreateInternal.mock.calls[0]?.[0]?.config?.spec?.deploymentSpec
          ?.env,
      ).toEqual([
        {name: 'GOOGLE_CLOUD_AGENT_ENGINE_ENABLE_TELEMETRY', value: 'true'},
        {name: 'ADK_CAPTURE_MESSAGE_CONTENT_IN_SPANS', value: 'false'},
      ]);
    });

    it('rejects out-of-range CLI minInstances before staging or calling gcloud', async () => {
      await expect(
        deployToAgentEngine({
          ...defaultOptions,
          tempFolder: undefined,
          minInstances: -1,
        }),
      ).rejects.toThrow(RangeError);

      expect(createTempDir).not.toHaveBeenCalled();
      expect(spawnMock).not.toHaveBeenCalled();
    });

    it.each([
      {
        name: 'CLI minInstances above default maxInstances on create',
        overrides: {minInstances: 20},
        config: undefined,
      },
      {
        name: 'config minInstances above default maxInstances on create',
        overrides: {},
        config: {min_instances: 20},
      },
      {
        name: 'CLI minInstances above config maxInstances on create',
        overrides: {minInstances: 8},
        config: {max_instances: 5},
      },
      {
        name: 'config minInstances above CLI maxInstances on update',
        overrides: {agentEngineId: '12345', maxInstances: 4},
        config: {min_instances: 6},
      },
    ])(
      'rejects $name with RangeError before staging or calling gcloud',
      async ({overrides, config}) => {
        if (config) {
          await fs.writeFile(
            path.join(agentDir, '.agent_engine_config.json'),
            JSON.stringify(config),
            'utf-8',
          );
        }

        await expect(
          deployToAgentEngine({
            ...defaultOptions,
            tempFolder: undefined,
            ...overrides,
          }),
        ).rejects.toThrow(RangeError);

        expect(AgentLoader).not.toHaveBeenCalled();
        expect(createTempDir).not.toHaveBeenCalled();
        expect(spawnMock).not.toHaveBeenCalled();
        expect(mockCreateInternal).not.toHaveBeenCalled();
        expect(mockUpdateInternal).not.toHaveBeenCalled();
      },
    );

    it('allows update with minInstances above create default when maxInstances is omitted', async () => {
      await deployToAgentEngine({
        ...defaultOptions,
        agentEngineId: '12345',
        minInstances: 20,
      });

      const callArg = mockUpdateInternal.mock.calls[0]?.[0];
      expect(callArg?.config?.spec?.deploymentSpec).toEqual({minInstances: 20});
      expect(callArg?.config?.updateMask).toBe(
        'display_name,spec.agent_framework,spec.container_spec,spec.deployment_spec.min_instances',
      );
    });

    it('allows CLI maxInstances override to raise a smaller config maxInstances above config minInstances', async () => {
      await fs.writeFile(
        path.join(agentDir, '.agent_engine_config.json'),
        JSON.stringify({min_instances: 15, max_instances: 5}),
        'utf-8',
      );

      await deployToAgentEngine({
        ...defaultOptions,
        maxInstances: 20,
      });

      expect(
        mockCreateInternal.mock.calls[0]?.[0]?.config?.spec?.deploymentSpec,
      ).toMatchObject({
        minInstances: 15,
        maxInstances: 20,
      });
    });

    it.each(['', '   '])(
      'rejects explicit blank agentEngineConfigFile (%j) before staging or calling gcloud',
      async (emptyPath) => {
        await fs.writeFile(
          path.join(agentDir, '.agent_engine_config.json'),
          JSON.stringify({display_name: 'Fallback Config'}),
          'utf-8',
        );

        await expect(
          deployToAgentEngine({
            ...defaultOptions,
            tempFolder: undefined,
            agentEngineConfigFile: emptyPath,
          }),
        ).rejects.toThrow(InputValidationError);

        expect(createTempDir).not.toHaveBeenCalled();
        expect(spawnMock).not.toHaveBeenCalled();
        expect(mockCreateInternal).not.toHaveBeenCalled();
      },
    );

    it('keeps default resourceLimits on create and omits resourceLimits on update when config sets empty resourceLimits', async () => {
      await fs.writeFile(
        path.join(agentDir, '.agent_engine_config.json'),
        JSON.stringify({resourceLimits: {}}),
        'utf-8',
      );

      await deployToAgentEngine({...defaultOptions});

      expect(
        mockCreateInternal.mock.calls[0]?.[0]?.config?.spec?.deploymentSpec
          ?.resourceLimits,
      ).toEqual({cpu: '1', memory: '2Gi'});

      await deployToAgentEngine({
        ...defaultOptions,
        agentEngineId: '12345',
      });

      const updateCall = mockUpdateInternal.mock.calls[0]?.[0];
      expect(
        updateCall?.config?.spec?.deploymentSpec?.resourceLimits,
      ).toBeUndefined();
      expect(updateCall?.config?.updateMask).not.toContain(
        'spec.deployment_spec.resource_limits',
      );
    });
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
      async ({agentPath, isAgentFile, tempFolder: dangerousTempFolder}) => {
        // node:fs/promises wraps real fs.rm in this file; intercept fs.rm so a
        // broken guard can never touch host directories.
        const rmSpy = vi.spyOn(fs, 'rm').mockResolvedValue(undefined);
        try {
          (isFile as Mock).mockResolvedValue(isAgentFile);
          (isFolderExists as Mock).mockResolvedValue(true);

          await expect(
            deployToAgentEngine({
              ...defaultOptions,
              agentPath,
              appName: 'my-agent',
              tempFolder: dangerousTempFolder,
            }),
          ).rejects.toBeInstanceOf(InputValidationError);

          expect(AgentLoader).not.toHaveBeenCalled();
          expect(createTempDir).not.toHaveBeenCalled();
          expect(isFolderExists).not.toHaveBeenCalled();
          expect(rmSpy).not.toHaveBeenCalled();
          expect(spawnMock).not.toHaveBeenCalled();
          expect(mockCreateInternal).not.toHaveBeenCalled();
        } finally {
          rmSpy.mockRestore();
        }
      },
    );

    it('accepts a normal pre-existing staging directory outside protected targets', async () => {
      const stagingParent = await fs.realpath(
        await fs.mkdtemp(path.join(os.tmpdir(), 'adk-ae-safe-staging-')),
      );
      const customStaging = path.join(stagingParent, 'staging');
      await fs.mkdir(customStaging, {recursive: true});
      globalThis.fsMockTempFolder = customStaging;
      (isFolderExists as Mock).mockResolvedValue(true);
      const rmSpy = vi.spyOn(fs, 'rm').mockResolvedValue(undefined);
      try {
        await deployToAgentEngine({
          ...defaultOptions,
          tempFolder: customStaging,
        });

        expect(spawnMock).toHaveBeenCalledTimes(1);
        expect(rmSpy).toHaveBeenCalledWith(customStaging, {
          recursive: true,
          force: true,
        });
      } finally {
        rmSpy.mockRestore();
        await fs.rm(stagingParent, {recursive: true, force: true});
      }
    });

    it.skipIf(process.platform === 'win32')(
      'rejects real symlink/.. and symlink/../<target> before AgentLoader or fs.rm',
      async () => {
        const stagingRoot = await fs.realpath(
          await fs.mkdtemp(path.join(os.tmpdir(), 'adk-ae-symlink-staging-')),
        );
        const victimRoot = await fs.realpath(
          await fs.mkdtemp(path.join(os.tmpdir(), 'adk-ae-symlink-victim-')),
        );
        const victimProject = path.join(victimRoot, 'project');
        const victimFile = path.join(victimRoot, 'important.txt');
        const symlinkPath = path.join(stagingRoot, 'link');
        await fs.mkdir(victimProject, {recursive: true});
        await fs.writeFile(victimFile, 'keep-me');
        await fs.symlink(victimProject, symlinkPath);
        const rmSpy = vi.spyOn(fs, 'rm').mockResolvedValue(undefined);
        try {
          (isFolderExists as Mock).mockResolvedValue(true);
          for (const dangerousTempFolder of [
            `${symlinkPath}/..`,
            `${symlinkPath}/../important.txt`,
          ]) {
            await expect(
              deployToAgentEngine({
                ...defaultOptions,
                tempFolder: dangerousTempFolder,
              }),
            ).rejects.toThrow(/symbolic link/);
          }

          expect(AgentLoader).not.toHaveBeenCalled();
          expect(isFolderExists).not.toHaveBeenCalled();
          expect(rmSpy).not.toHaveBeenCalled();
          expect(spawnMock).not.toHaveBeenCalled();
          expect(mockCreateInternal).not.toHaveBeenCalled();
        } finally {
          rmSpy.mockRestore();
          await fs.rm(stagingRoot, {recursive: true, force: true});
          await fs.rm(victimRoot, {recursive: true, force: true});
        }
      },
    );

    it('rejects a symlink --temp_folder target across all platforms before AgentLoader or fs.rm', async () => {
      const symlinkStat = Object.assign(statSync(process.execPath), {
        isDirectory: () => false,
        isSymbolicLink: () => true,
      });
      const linkPath = path.resolve(os.tmpdir(), 'adk-ae-mock-symlink', 'link');
      const lstatSpy = vi
        .spyOn(fs, 'lstat')
        .mockImplementation(async (targetPath) => {
          if (String(targetPath) === linkPath) {
            return symlinkStat;
          }
          return statSync(os.tmpdir());
        });
      const realpathSpy = vi
        .spyOn(fs, 'realpath')
        .mockImplementation(async (targetPath) =>
          path.resolve(String(targetPath)),
        );
      const rmSpy = vi.spyOn(fs, 'rm').mockResolvedValue(undefined);
      try {
        (isFolderExists as Mock).mockResolvedValue(true);
        await expect(
          deployToAgentEngine({
            ...defaultOptions,
            tempFolder: linkPath,
          }),
        ).rejects.toThrow(/existing non-directory file/);

        expect(AgentLoader).not.toHaveBeenCalled();
        expect(isFolderExists).not.toHaveBeenCalled();
        expect(rmSpy).not.toHaveBeenCalled();
        expect(spawnMock).not.toHaveBeenCalled();
      } finally {
        lstatSpy.mockRestore();
        realpathSpy.mockRestore();
        rmSpy.mockRestore();
      }
    });

    it.skipIf(process.platform === 'win32')(
      'rejects mocked symlink/.. and symlink/../<target> on POSIX',
      async () => {
        const dirStat = statSync(os.tmpdir());
        const symlinkStat = Object.assign(statSync(process.execPath), {
          isDirectory: () => false,
          isSymbolicLink: () => true,
        });
        const stagingRoot = path.resolve(os.tmpdir(), 'adk-ae-mock-symlink');
        const linkPath = path.join(stagingRoot, 'link');
        const victimRoot = path.resolve(os.tmpdir(), 'adk-ae-mock-victim');
        const victimProject = path.join(victimRoot, 'project');
        const lstatSpy = vi
          .spyOn(fs, 'lstat')
          .mockImplementation(async (targetPath) => {
            if (String(targetPath) === linkPath) {
              return symlinkStat;
            }
            return dirStat;
          });
        const readlinkSpy = vi
          .spyOn(fs, 'readlink')
          .mockImplementation(async (targetPath) => {
            if (String(targetPath) === linkPath) {
              return victimProject;
            }
            throw Object.assign(new Error('EINVAL'), {code: 'EINVAL'});
          });
        const realpathSpy = vi
          .spyOn(fs, 'realpath')
          .mockImplementation(async (targetPath) => {
            const candidate = String(targetPath);
            if (candidate === linkPath) {
              return victimProject;
            }
            if (
              candidate === `${linkPath}${path.sep}..` ||
              candidate === path.join(victimProject, '..')
            ) {
              return victimRoot;
            }
            if (
              candidate === `${linkPath}${path.sep}..${path.sep}target` ||
              candidate === path.join(victimRoot, 'target')
            ) {
              return path.join(victimRoot, 'target');
            }
            return path.resolve(candidate);
          });
        const rmSpy = vi.spyOn(fs, 'rm').mockResolvedValue(undefined);
        try {
          (isFolderExists as Mock).mockResolvedValue(true);
          for (const dangerousTempFolder of [
            `${linkPath}${path.sep}..`,
            `${linkPath}${path.sep}..${path.sep}target`,
          ]) {
            await expect(
              deployToAgentEngine({
                ...defaultOptions,
                tempFolder: dangerousTempFolder,
              }),
            ).rejects.toThrow(/symbolic link/);
          }

          expect(AgentLoader).not.toHaveBeenCalled();
          expect(isFolderExists).not.toHaveBeenCalled();
          expect(rmSpy).not.toHaveBeenCalled();
          expect(spawnMock).not.toHaveBeenCalled();
        } finally {
          lstatSpy.mockRestore();
          readlinkSpy.mockRestore();
          realpathSpy.mockRestore();
          rmSpy.mockRestore();
        }
      },
    );

    it('passes the resolved tempFolder path to isFolderExists, fs.rm, fs.mkdir, gcloud, and finally when .. collapses safely', async () => {
      const stagingParent = await fs.realpath(
        await fs.mkdtemp(path.join(os.tmpdir(), 'adk-ae-safe-dotdot-')),
      );
      const customStaging = path.join(stagingParent, 'staging');
      const subDir = path.join(customStaging, 'sub');
      await fs.mkdir(subDir, {recursive: true});
      globalThis.fsMockTempFolder = customStaging;
      (isFolderExists as Mock).mockResolvedValue(true);
      const rmSpy = vi.spyOn(fs, 'rm').mockResolvedValue(undefined);
      const mkdirSpy = vi.spyOn(fs, 'mkdir');
      try {
        await deployToAgentEngine({
          ...defaultOptions,
          tempFolder: `${subDir}${path.sep}..`,
        });

        expect(isFolderExists).toHaveBeenCalledWith(customStaging);
        expect(rmSpy).toHaveBeenNthCalledWith(1, customStaging, {
          recursive: true,
          force: true,
        });
        expect(mkdirSpy).toHaveBeenCalledWith(customStaging, {
          recursive: true,
        });
        expect(spawnMock).toHaveBeenCalledWith(
          getExpectedGcloudCmd(),
          expect.arrayContaining(
            toExpectedGcloudArgs([
              'builds',
              'submit',
              '--tag',
              expect.any(String),
              customStaging,
            ]),
          ),
          expect.any(Object),
        );
        expect(rmSpy).toHaveBeenNthCalledWith(2, customStaging, {
          recursive: true,
          force: true,
        });
      } finally {
        rmSpy.mockRestore();
        await fs.rm(stagingParent, {recursive: true, force: true});
      }
    });
  });
});
