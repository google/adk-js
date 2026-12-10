/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  BuiltInCodeExecutor,
  CodeExecutionLanguage,
  CodeExecutionResponseProcessor,
  FileContentEncoding,
  GkeCodeExecutor,
  InputValidationError,
  InvocationContext,
  LlmAgent,
  PluginManager,
  createSession,
  isGkeCodeExecutor,
  type CodeExecutionInput,
  type ExecuteCodeParams,
  type File,
  type GkeCodeExecutorOptions,
  type LlmResponse,
} from '@google/adk';
import {
  ApiException,
  BatchV1Api,
  CoreV1Api,
  KubeConfig,
  PatchStrategy,
  Watch,
  setHeaderOptions,
} from '@kubernetes/client-node';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';
import {createGkeJobManifest} from '../../src/code_executors/gke_code_executor.js';
import {logger} from '../../src/utils/logger.js';
import type {OptionalPeer} from '../../src/utils/optional_peer.js';

const peerState = vi.hoisted(() => ({missing: false}));

vi.mock('../../src/utils/optional_peer.js', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('../../src/utils/optional_peer.js')>();
  return {
    ...actual,
    loadOptionalPeer: <T>(peer: OptionalPeer, load: () => Promise<T>) =>
      actual.loadOptionalPeer(
        peer,
        peerState.missing
          ? () =>
              Promise.reject(
                Object.assign(
                  new Error(`Cannot find package '${peer.packageName}'`),
                  {code: 'ERR_MODULE_NOT_FOUND'},
                ),
              )
          : load,
      ),
  };
});

type WatchCallback = (phase: string, apiObj: unknown) => void;
type WatchDoneCallback = (err: unknown) => void;

const k8sMocks = vi.hoisted(() => ({
  useRealKubeConfig: false,
  loadFromFile: vi.fn(),
  loadFromCluster: vi.fn(),
  loadFromDefault: vi.fn(),
  setCurrentContext: vi.fn(),
  getContextObject: vi.fn(),
  getCurrentCluster: vi.fn(),
  createNamespacedConfigMap: vi.fn(),
  patchNamespacedConfigMap: vi.fn(),
  deleteNamespacedConfigMap: vi.fn(),
  createNamespacedJob: vi.fn(),
  deleteNamespacedJob: vi.fn(),
  listNamespacedPod: vi.fn(),
  readNamespacedPodLog: vi.fn(),
  watch: vi.fn(),
}));

vi.mock('@kubernetes/client-node', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('@kubernetes/client-node')>();

  const MockBatchV1Api = vi.fn(function () {
    return {
      createNamespacedJob: k8sMocks.createNamespacedJob,
      deleteNamespacedJob: k8sMocks.deleteNamespacedJob,
    };
  });

  const MockCoreV1Api = vi.fn(function () {
    return {
      createNamespacedConfigMap: k8sMocks.createNamespacedConfigMap,
      patchNamespacedConfigMap: k8sMocks.patchNamespacedConfigMap,
      deleteNamespacedConfigMap: k8sMocks.deleteNamespacedConfigMap,
      listNamespacedPod: k8sMocks.listNamespacedPod,
      readNamespacedPodLog: k8sMocks.readNamespacedPodLog,
    };
  });

  const MockKubeConfig = vi.fn(function () {
    if (k8sMocks.useRealKubeConfig) {
      return new actual.KubeConfig();
    }
    return {
      loadFromFile: k8sMocks.loadFromFile,
      loadFromCluster: k8sMocks.loadFromCluster,
      loadFromDefault: k8sMocks.loadFromDefault,
      setCurrentContext: k8sMocks.setCurrentContext,
      getContextObject: k8sMocks.getContextObject,
      getCurrentCluster: k8sMocks.getCurrentCluster,
      makeApiClient: vi.fn((ApiClient: unknown) => {
        if (ApiClient === MockBatchV1Api) {
          return new MockBatchV1Api();
        }
        if (ApiClient === MockCoreV1Api) {
          return new MockCoreV1Api();
        }
        throw new Error('Unexpected API client constructor.');
      }),
    };
  });

  const MockWatch = vi.fn(function () {
    return {
      watch: k8sMocks.watch,
    };
  });

  return {
    ...actual,
    KubeConfig: MockKubeConfig,
    BatchV1Api: MockBatchV1Api,
    CoreV1Api: MockCoreV1Api,
    Watch: MockWatch,
    setHeaderOptions: vi.fn(actual.setHeaderOptions),
  };
});

function createTestInvocationContext(options?: {
  invocationId?: string;
  abortSignal?: AbortSignal;
}): InvocationContext {
  const agent = new LlmAgent({
    name: 'testAgent',
    model: 'gemini-flash-latest',
  });
  return new InvocationContext({
    invocationId: options?.invocationId ?? 'test-invocation-123',
    agent,
    session: createSession({
      id: 'test-session',
      events: [],
      appName: 'test-app',
      userId: 'test-user',
    }),
    pluginManager: new PluginManager([]),
    abortSignal: options?.abortSignal,
  });
}

function createExecuteParams(options?: {
  code?: string;
  language?: CodeExecutionLanguage;
  inputFiles?: File[];
  args?: CodeExecutionInput['args'];
  invocationContext?: InvocationContext;
}): ExecuteCodeParams {
  return {
    invocationContext:
      options?.invocationContext ?? createTestInvocationContext(),
    codeExecutionInput: {
      code: options?.code ?? 'print("hello world")',
      language: options?.language ?? CodeExecutionLanguage.PYTHON,
      inputFiles: options?.inputFiles ?? [],
      ...(options?.args !== undefined ? {args: options.args} : {}),
    },
  };
}

describe('GkeCodeExecutor', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    peerState.missing = false;
    k8sMocks.useRealKubeConfig = false;

    // Default auth mocks simulate fallback from in-cluster to local kubeconfig.
    k8sMocks.loadFromCluster.mockImplementation(() => {
      throw new Error('Not running inside a Kubernetes cluster.');
    });
    k8sMocks.loadFromDefault.mockImplementation(() => {});
    k8sMocks.loadFromFile.mockImplementation(() => {});
    k8sMocks.getContextObject.mockReturnValue({
      name: 'default-ctx',
      cluster: 'default-cluster',
      user: 'default-user',
    });
    k8sMocks.getCurrentCluster.mockReturnValue({
      name: 'default-cluster',
      server: 'https://127.0.0.1:6443',
    });

    k8sMocks.createNamespacedConfigMap.mockResolvedValue({
      metadata: {name: 'code-src-adk-exec-1234567890'},
    });
    k8sMocks.patchNamespacedConfigMap.mockResolvedValue({});
    k8sMocks.deleteNamespacedConfigMap.mockResolvedValue({});
    k8sMocks.createNamespacedJob.mockImplementation(
      async (req: {body: {metadata?: {name?: string}}}) => ({
        apiVersion: 'batch/v1',
        kind: 'Job',
        metadata: {
          name: req.body.metadata?.name ?? 'test-job',
          uid: 'test-job-uid',
        },
      }),
    );
    k8sMocks.deleteNamespacedJob.mockResolvedValue({});
    k8sMocks.listNamespacedPod.mockResolvedValue({
      items: [{metadata: {name: 'test-pod-name'}}],
    });
    k8sMocks.readNamespacedPodLog.mockResolvedValue('hello world');
    k8sMocks.watch.mockImplementation(
      async (
        _path: string,
        _query: Record<string, unknown>,
        onEvent: WatchCallback,
      ) => {
        const controller = new AbortController();
        queueMicrotask(() => {
          onEvent('MODIFIED', {status: {succeeded: 1}});
        });
        return controller;
      },
    );
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  describe('configuration and type guard', () => {
    it('initializes with default configuration values', () => {
      const executor = new GkeCodeExecutor();

      expect(executor.namespace).toBe('default');
      expect(executor.image).toBe('python:3.11-slim');
      expect(executor.timeoutSeconds).toBe(300);
      expect(executor.cpuRequested).toBe('200m');
      expect(executor.memRequested).toBe('256Mi');
      expect(executor.cpuLimit).toBe('500m');
      expect(executor.memLimit).toBe('512Mi');
      expect(executor.kubeconfigPath).toBeUndefined();
      expect(executor.kubeconfigContext).toBeUndefined();
      expect(executor.codeBlockDelimiters).toEqual([
        ['```tool_code\n', '\n```'],
        ['```python\n', '\n```'],
      ]);
    });

    it('overrides configuration values via constructor options', () => {
      const options: GkeCodeExecutorOptions = {
        namespace: 'test-ns',
        image: 'custom-python:latest',
        timeoutSeconds: 60,
        cpuRequested: '100m',
        memRequested: '128Mi',
        cpuLimit: '1000m',
        memLimit: '1Gi',
        kubeconfigPath: '/tmp/kubeconfig',
        kubeconfigContext: 'gke-prod',
      };

      const executor = new GkeCodeExecutor(options);

      expect(executor.namespace).toBe('test-ns');
      expect(executor.image).toBe('custom-python:latest');
      expect(executor.timeoutSeconds).toBe(60);
      expect(executor.cpuRequested).toBe('100m');
      expect(executor.memRequested).toBe('128Mi');
      expect(executor.cpuLimit).toBe('1000m');
      expect(executor.memLimit).toBe('1Gi');
      expect(executor.kubeconfigPath).toBe('/tmp/kubeconfig');
      expect(executor.kubeconfigContext).toBe('gke-prod');
    });

    it('identifies GkeCodeExecutor instances with isGkeCodeExecutor', () => {
      expect(isGkeCodeExecutor(new GkeCodeExecutor())).toBe(true);
      expect(isGkeCodeExecutor(null)).toBe(false);
      expect(isGkeCodeExecutor(undefined)).toBe(false);
      expect(isGkeCodeExecutor('gke')).toBe(false);
      expect(isGkeCodeExecutor(42)).toBe(false);
      expect(isGkeCodeExecutor({})).toBe(false);
      expect(isGkeCodeExecutor(new BuiltInCodeExecutor())).toBe(false);
    });

    it.each([
      {label: 'empty string', namespace: ''},
      {label: 'uppercase characters', namespace: 'Test-NS'},
      {label: 'path traversal', namespace: '../x'},
      {label: 'leading hyphen', namespace: '-invalid'},
      {label: 'trailing hyphen', namespace: 'invalid-'},
      {label: 'over 63 characters', namespace: 'a'.repeat(64)},
    ])('rejects invalid namespace ($label)', ({namespace}) => {
      expect(() => new GkeCodeExecutor({namespace})).toThrow(
        InputValidationError,
      );
    });

    it.each([
      {label: 'zero', timeoutSeconds: 0},
      {label: 'negative', timeoutSeconds: -1},
      {label: 'NaN', timeoutSeconds: Number.NaN},
      {label: 'Infinity', timeoutSeconds: Number.POSITIVE_INFINITY},
      {label: 'exceeds 32-bit timer limit', timeoutSeconds: 2_147_484},
      {label: 'MAX_SAFE_INTEGER', timeoutSeconds: Number.MAX_SAFE_INTEGER},
    ])('rejects invalid timeoutSeconds ($label)', ({timeoutSeconds}) => {
      expect(() => new GkeCodeExecutor({timeoutSeconds})).toThrow(RangeError);
    });

    it('accepts timeoutSeconds at the 32-bit timer boundary', () => {
      const executor = new GkeCodeExecutor({timeoutSeconds: 2_147_483});

      expect(executor.timeoutSeconds).toBe(2_147_483);
    });

    it.each([
      {field: 'image', options: {image: '   '}},
      {field: 'cpuRequested', options: {cpuRequested: ''}},
      {field: 'memRequested', options: {memRequested: '  '}},
      {field: 'cpuLimit', options: {cpuLimit: ''}},
      {field: 'memLimit', options: {memLimit: '\t'}},
      {field: 'kubeconfigPath', options: {kubeconfigPath: ''}},
      {field: 'kubeconfigContext', options: {kubeconfigContext: '   '}},
    ])('rejects empty or whitespace $field', ({options}) => {
      expect(() => new GkeCodeExecutor(options)).toThrow(InputValidationError);
    });

    it('locks stateful and optimizeDataFile to false and rejects true in options', () => {
      const executor = new GkeCodeExecutor({
        stateful: false,
        optimizeDataFile: false,
      });

      expect(executor.stateful).toBe(false);
      expect(executor.optimizeDataFile).toBe(false);
      expect(() => {
        (executor as {stateful: boolean}).stateful = true;
      }).toThrow(TypeError);
      expect(() => {
        (executor as {optimizeDataFile: boolean}).optimizeDataFile = true;
      }).toThrow(TypeError);
      expect(executor.stateful).toBe(false);
      expect(executor.optimizeDataFile).toBe(false);

      expect(() => new GkeCodeExecutor({stateful: true})).toThrow(
        InputValidationError,
      );
      expect(() => new GkeCodeExecutor({optimizeDataFile: true})).toThrow(
        InputValidationError,
      );
    });
  });

  describe('createGkeJobManifest', () => {
    it('builds a hardened gVisor Job manifest with automountServiceAccountToken disabled', () => {
      const job = createGkeJobManifest({
        jobName: 'test-job',
        configMapName: 'test-cm',
        invocationId: 'test-invocation-123',
        image: 'test-img:v1',
        cpuRequested: '200m',
        memRequested: '256Mi',
        cpuLimit: '500m',
        memLimit: '512Mi',
        activeDeadlineSeconds: 330,
      });

      expect(job.apiVersion).toBe('batch/v1');
      expect(job.kind).toBe('Job');
      expect(job.metadata?.name).toBe('test-job');
      expect(job.metadata?.annotations).toEqual({
        'adk.agent.google.com/invocation-id': 'test-invocation-123',
      });
      expect(job.spec?.activeDeadlineSeconds).toBe(330);
      expect(job.spec?.backoffLimit).toBe(0);
      expect(job.spec?.ttlSecondsAfterFinished).toBe(600);

      const podSpec = job.spec?.template?.spec;
      expect(podSpec?.restartPolicy).toBe('Never');
      expect(podSpec?.automountServiceAccountToken).toBe(false);
      expect(podSpec?.runtimeClassName).toBe('gvisor');
      expect(podSpec?.tolerations).toEqual([
        {
          key: 'sandbox.gke.io/runtime',
          operator: 'Equal',
          value: 'gvisor',
          effect: 'NoSchedule',
        },
      ]);
      expect(podSpec?.volumes).toEqual([
        {
          name: 'code-volume',
          configMap: {name: 'test-cm'},
        },
      ]);

      const container = podSpec?.containers?.[0];
      expect(container?.name).toBe('code-runner');
      expect(container?.image).toBe('test-img:v1');
      expect(container?.command).toEqual(['python3', '/app/code.py']);
      expect(container?.volumeMounts).toEqual([
        {name: 'code-volume', mountPath: '/app'},
      ]);
      expect(container?.securityContext).toEqual({
        runAsNonRoot: true,
        runAsUser: 1001,
        allowPrivilegeEscalation: false,
        readOnlyRootFilesystem: true,
        capabilities: {drop: ['ALL']},
      });
      expect(container?.resources).toEqual({
        requests: {cpu: '200m', memory: '256Mi'},
        limits: {cpu: '500m', memory: '512Mi'},
      });
    });
  });

  describe('lazy peer loading and authentication', () => {
    it('does not load Kubernetes clients during construction', () => {
      new GkeCodeExecutor();

      expect(KubeConfig).not.toHaveBeenCalled();
      expect(BatchV1Api).not.toHaveBeenCalled();
      expect(CoreV1Api).not.toHaveBeenCalled();
    });

    it('throws an actionable install error when @kubernetes/client-node is missing', async () => {
      peerState.missing = true;
      const executor = new GkeCodeExecutor();

      const promise = executor.executeCode(createExecuteParams());

      await expect(promise).rejects.toThrow(
        /GkeCodeExecutor requires the optional peer dependency "@kubernetes\/client-node"/,
      );
      await expect(promise).rejects.toThrow(
        /npm install @kubernetes\/client-node/,
      );
      expect(KubeConfig).not.toHaveBeenCalled();
    });

    it('retries initialization after a transient configuration error and caches after success', async () => {
      k8sMocks.loadFromDefault
        .mockImplementationOnce(() => {
          throw new Error('Temporary kubeconfig error.');
        })
        .mockImplementation(() => {});

      const executor = new GkeCodeExecutor();

      await expect(executor.executeCode(createExecuteParams())).rejects.toThrow(
        'Failed to find any valid Kubernetes configuration.',
      );

      const firstSuccess = await executor.executeCode(createExecuteParams());
      const secondSuccess = await executor.executeCode(createExecuteParams());

      expect(firstSuccess.stdout).toBe('hello world');
      expect(secondSuccess.stdout).toBe('hello world');
      expect(KubeConfig).toHaveBeenCalledTimes(2);
      expect(BatchV1Api).toHaveBeenCalledTimes(1);
      expect(CoreV1Api).toHaveBeenCalledTimes(1);
    });

    it('loads an explicit kubeconfig path and applies kubeconfigContext', async () => {
      const executor = new GkeCodeExecutor({
        kubeconfigPath: '/etc/kube/config',
        kubeconfigContext: 'prod-gke',
      });

      const result = await executor.executeCode(createExecuteParams());

      expect(result.stdout).toBe('hello world');
      expect(k8sMocks.loadFromFile).toHaveBeenCalledWith('/etc/kube/config');
      expect(k8sMocks.getContextObject).toHaveBeenCalledWith('prod-gke');
      expect(k8sMocks.setCurrentContext).toHaveBeenCalledWith('prod-gke');
      expect(k8sMocks.loadFromCluster).not.toHaveBeenCalled();
      expect(k8sMocks.loadFromDefault).not.toHaveBeenCalled();
    });

    it('rejects when loading an explicit kubeconfig path fails', async () => {
      const cause = new Error('ENOENT: kubeconfig not found');
      k8sMocks.loadFromFile.mockImplementation(() => {
        throw cause;
      });
      const executor = new GkeCodeExecutor({
        kubeconfigPath: '/missing/kubeconfig',
      });

      const promise = executor.executeCode(createExecuteParams());

      await expect(promise).rejects.toThrow(
        'Failed to configure Kubernetes client from provided path.',
      );
      await expect(promise).rejects.toMatchObject({cause});
    });

    it('rejects when kubeconfigContext does not exist in explicit kubeconfig', async () => {
      k8sMocks.getContextObject.mockReturnValue(null);
      const executor = new GkeCodeExecutor({
        kubeconfigPath: '/etc/kube/config',
        kubeconfigContext: 'unknown-ctx',
      });

      await expect(executor.executeCode(createExecuteParams())).rejects.toThrow(
        'Failed to configure Kubernetes client from provided path.',
      );
      expect(k8sMocks.setCurrentContext).not.toHaveBeenCalled();
    });

    it('uses in-cluster configuration when service account files exist and skips default kubeconfig', async () => {
      vi.spyOn(fs, 'accessSync').mockImplementation(() => {});
      k8sMocks.loadFromCluster.mockImplementation(() => {});
      const executor = new GkeCodeExecutor();

      const result = await executor.executeCode(createExecuteParams());

      expect(result.stdout).toBe('hello world');
      expect(k8sMocks.loadFromCluster).toHaveBeenCalledTimes(1);
      expect(k8sMocks.loadFromDefault).not.toHaveBeenCalled();
    });

    it('skips in-cluster configuration when service account credential files are missing', async () => {
      vi.spyOn(fs, 'accessSync').mockImplementation((filePath) => {
        if (String(filePath).endsWith('/ca.crt')) {
          throw new Error('ENOENT: no such file');
        }
      });
      k8sMocks.loadFromCluster.mockImplementation(() => {});
      const executor = new GkeCodeExecutor();

      const result = await executor.executeCode(createExecuteParams());

      expect(result.stdout).toBe('hello world');
      expect(k8sMocks.loadFromCluster).not.toHaveBeenCalled();
      expect(k8sMocks.loadFromDefault).toHaveBeenCalledTimes(1);
    });

    it('falls back to default kubeconfig when in-cluster cluster URL is invalid', async () => {
      vi.spyOn(fs, 'accessSync').mockImplementation(() => {});
      k8sMocks.loadFromCluster.mockImplementation(() => {});
      k8sMocks.getCurrentCluster
        .mockReturnValueOnce({
          name: 'inCluster',
          server: 'https://undefined:undefined',
        })
        .mockReturnValue({
          name: 'local-cluster',
          server: 'https://127.0.0.1:6443',
        });

      const executor = new GkeCodeExecutor({
        kubeconfigContext: 'local-ctx',
      });

      const result = await executor.executeCode(createExecuteParams());

      expect(result.stdout).toBe('hello world');
      expect(k8sMocks.loadFromCluster).toHaveBeenCalledTimes(1);
      expect(k8sMocks.loadFromDefault).toHaveBeenCalledTimes(1);
      expect(k8sMocks.setCurrentContext).toHaveBeenCalledWith('local-ctx');
    });

    it('rejects http clusters unless skipTLSVerify is true or proxyUrl is set', async () => {
      k8sMocks.getCurrentCluster.mockReturnValue({
        name: 'cluster',
        server: 'http://localhost:8080',
      });
      const executor = new GkeCodeExecutor();

      await expect(executor.executeCode(createExecuteParams())).rejects.toThrow(
        'Failed to find any valid Kubernetes configuration.',
      );
    });

    it('accepts an http cluster when skipTLSVerify is true', async () => {
      k8sMocks.getCurrentCluster.mockReturnValue({
        name: 'local-http-cluster',
        server: 'http://127.0.0.1:8080',
        skipTLSVerify: true,
      });
      const executor = new GkeCodeExecutor();

      const result = await executor.executeCode(createExecuteParams());

      expect(result.stdout).toBe('hello world');
    });

    it('accepts an http cluster when proxyUrl is configured', async () => {
      k8sMocks.getCurrentCluster.mockReturnValue({
        name: 'proxied-http-cluster',
        server: 'http://127.0.0.1:8080',
        skipTLSVerify: false,
        proxyUrl: 'http://proxy.internal:3128',
      });
      const executor = new GkeCodeExecutor();

      const result = await executor.executeCode(createExecuteParams());

      expect(result.stdout).toBe('hello world');
    });

    it('rejects the default KubeConfig localhost:8080 placeholder when no kubeconfig exists', async () => {
      const emptyHome = fs.mkdtempSync(
        path.join(os.tmpdir(), 'adk-gke-no-kubeconfig-'),
      );
      try {
        const originalAccessSync = fs.accessSync.bind(fs);
        vi.spyOn(fs, 'accessSync').mockImplementation((filePath, mode) => {
          if (
            String(filePath).startsWith(
              '/var/run/secrets/kubernetes.io/serviceaccount/',
            )
          ) {
            throw new Error('ENOENT: no such file');
          }
          return originalAccessSync(filePath, mode);
        });
        k8sMocks.useRealKubeConfig = true;
        vi.stubEnv('KUBECONFIG', '');
        vi.stubEnv('HOME', emptyHome);
        vi.stubEnv('USERPROFILE', emptyHome);
        vi.stubEnv('HOMEDRIVE', '');
        vi.stubEnv('HOMEPATH', '');
        vi.stubEnv('KUBERNETES_SERVICE_HOST', '');
        vi.stubEnv('KUBERNETES_SERVICE_PORT', '');

        const executor = new GkeCodeExecutor();

        await expect(
          executor.executeCode(createExecuteParams()),
        ).rejects.toThrow('Failed to find any valid Kubernetes configuration.');
      } finally {
        fs.rmSync(emptyHome, {recursive: true, force: true});
      }
    });

    it('rejects when neither in-cluster nor default kubeconfig yields a valid cluster', async () => {
      k8sMocks.getCurrentCluster.mockReturnValue(null);
      const executor = new GkeCodeExecutor();

      await expect(executor.executeCode(createExecuteParams())).rejects.toThrow(
        'Failed to find any valid Kubernetes configuration.',
      );
    });
  });

  describe('executeCode', () => {
    it('returns unsupported-language stderr without calling Kubernetes APIs for non-Python code', async () => {
      const executor = new GkeCodeExecutor();

      const result = await executor.executeCode(
        createExecuteParams({
          code: 'console.log(1)',
          language: CodeExecutionLanguage.JAVASCRIPT,
        }),
      );

      expect(result).toEqual({
        stdout: '',
        stderr:
          'Unsupported language for GkeCodeExecutor: javascript. Only python is supported.',
        outputFiles: [],
      });
      expect(KubeConfig).not.toHaveBeenCalled();
      expect(k8sMocks.createNamespacedConfigMap).not.toHaveBeenCalled();
    });

    it('executes Python code in a GKE Job and returns pod logs', async () => {
      const executor = new GkeCodeExecutor({namespace: 'exec-ns'});

      const result = await executor.executeCode(
        createExecuteParams({code: 'print("hello world")'}),
      );

      expect(result).toEqual({
        stdout: 'hello world',
        stderr: '',
        outputFiles: [],
      });

      expect(k8sMocks.createNamespacedConfigMap).toHaveBeenCalledTimes(1);
      const configMapArg = k8sMocks.createNamespacedConfigMap.mock.calls[0][0];
      expect(configMapArg.namespace).toBe('exec-ns');
      expect(configMapArg.body.metadata.name).toMatch(
        /^code-src-adk-exec-[0-9a-f]{10}$/,
      );
      expect(configMapArg.body.data).toEqual({
        'code.py': 'print("hello world")',
      });

      expect(k8sMocks.createNamespacedJob).toHaveBeenCalledTimes(1);
      const jobArg = k8sMocks.createNamespacedJob.mock.calls[0][0];
      const jobName: string = jobArg.body.metadata.name;
      expect(jobArg.namespace).toBe('exec-ns');
      expect(jobArg.body.spec.activeDeadlineSeconds).toBe(330);
      expect(jobName).toMatch(/^adk-exec-[0-9a-f]{10}$/);
      expect(configMapArg.body.metadata.name).toBe(`code-src-${jobName}`);

      expect(k8sMocks.patchNamespacedConfigMap).toHaveBeenCalledTimes(1);
      expect(k8sMocks.patchNamespacedConfigMap).toHaveBeenCalledWith(
        {
          name: `code-src-${jobName}`,
          namespace: 'exec-ns',
          body: {
            metadata: {
              ownerReferences: [
                {
                  apiVersion: 'batch/v1',
                  kind: 'Job',
                  name: jobName,
                  uid: 'test-job-uid',
                  controller: true,
                },
              ],
            },
          },
        },
        expect.objectContaining({
          middlewareMergeStrategy: 'append',
        }),
      );
      expect(setHeaderOptions).toHaveBeenCalledWith(
        'Content-Type',
        PatchStrategy.StrategicMergePatch,
      );

      expect(Watch).toHaveBeenCalledTimes(1);
      expect(k8sMocks.watch).toHaveBeenCalledWith(
        '/apis/batch/v1/namespaces/exec-ns/jobs',
        {
          fieldSelector: `metadata.name=${jobName}`,
          timeoutSeconds: 300,
        },
        expect.any(Function),
        expect.any(Function),
      );

      expect(k8sMocks.listNamespacedPod).toHaveBeenCalledWith({
        namespace: 'exec-ns',
        labelSelector: `job-name=${jobName}`,
        limit: 1,
      });
      expect(k8sMocks.readNamespacedPodLog).toHaveBeenCalledWith({
        name: 'test-pod-name',
        namespace: 'exec-ns',
        container: 'code-runner',
      });
    });

    it('returns pod logs in stderr when the Job fails', async () => {
      k8sMocks.watch.mockImplementation(
        async (
          _path: string,
          _query: Record<string, unknown>,
          onEvent: WatchCallback,
        ) => {
          const controller = new AbortController();
          queueMicrotask(() => {
            onEvent('MODIFIED', {status: {failed: 1}});
          });
          return controller;
        },
      );
      k8sMocks.readNamespacedPodLog.mockResolvedValue(
        'Traceback...\nValueError: failure',
      );

      const executor = new GkeCodeExecutor();
      const result = await executor.executeCode(
        createExecuteParams({code: 'raise ValueError("failure")'}),
      );

      expect(result.stdout).toBe('');
      expect(result.stderr).toContain('Job failed. Logs:');
      expect(result.stderr).toContain('ValueError: failure');
      expect(result.outputFiles).toEqual([]);
    });

    it('returns a formatted message in stderr on a Kubernetes API error without leaking headers', async () => {
      k8sMocks.createNamespacedConfigMap.mockRejectedValue(
        new ApiException(
          403,
          'Forbidden',
          JSON.stringify({
            kind: 'Status',
            reason: 'Forbidden',
            message: 'Test API Error',
          }),
          {authorization: 'Bearer secret-token'},
        ),
      );

      const executor = new GkeCodeExecutor();
      const result = await executor.executeCode(
        createExecuteParams({code: 'print(1)'}),
      );

      expect(result.stdout).toBe('');
      expect(result.stderr).toBe('Kubernetes API error: Test API Error');
      expect(result.stderr).not.toContain('secret-token');
      expect(result.outputFiles).toEqual([]);
    });

    it('returns a formatted message when ApiException has an empty body', async () => {
      k8sMocks.createNamespacedConfigMap.mockRejectedValue(
        new ApiException(401, 'Unauthorized', undefined, {
          'set-cookie': 'session=secret',
        }),
      );

      const executor = new GkeCodeExecutor();
      const result = await executor.executeCode(
        createExecuteParams({code: 'print(1)'}),
      );

      expect(result.stdout).toBe('');
      expect(result.stderr).toBe('Kubernetes API error: Unauthorized');
      expect(result.stderr).not.toContain('session=secret');
    });

    it('falls back to HTTP status without leaking headers when ApiException message is empty', async () => {
      k8sMocks.createNamespacedConfigMap.mockRejectedValue(
        new ApiException(401, '', undefined, {
          authorization: 'Bearer empty-msg-secret',
        }),
      );

      const executor = new GkeCodeExecutor();
      const result = await executor.executeCode(
        createExecuteParams({code: 'print(1)'}),
      );

      expect(result.stdout).toBe('');
      expect(result.stderr).toBe('Kubernetes API error: HTTP 401');
      expect(result.stderr).not.toContain('empty-msg-secret');
      expect(result.stderr).not.toContain('Headers:');
    });

    it('does not leak ApiException headers when listNamespacedPod fails after Job completion', async () => {
      const errorSpy = vi.spyOn(logger, 'error').mockImplementation(() => {});
      k8sMocks.listNamespacedPod.mockRejectedValue(
        new ApiException(401, 'Unauthorized', undefined, {
          'set-cookie': 'session=secret',
          authorization: 'Bearer list-pod-secret',
        }),
      );

      const executor = new GkeCodeExecutor();
      const result = await executor.executeCode(createExecuteParams());

      expect(result.stdout).toBe('');
      expect(result.stderr).toContain('API error retrieving logs for job');
      expect(result.stderr).toContain('Unauthorized');
      expect(result.stderr).not.toContain('list-pod-secret');
      expect(result.stderr).not.toContain('session=secret');
      expect(result.stderr).not.toContain('Headers:');
      for (const call of errorSpy.mock.calls) {
        const logged = String(call[0]);
        expect(logged).not.toContain('list-pod-secret');
        expect(logged).not.toContain('session=secret');
        expect(logged).not.toContain('Headers:');
      }
    });

    it('does not leak ApiException headers when readNamespacedPodLog fails after Job completion', async () => {
      const errorSpy = vi.spyOn(logger, 'error').mockImplementation(() => {});
      k8sMocks.readNamespacedPodLog.mockRejectedValue(
        new ApiException(
          401,
          'Unauthorized',
          JSON.stringify({message: 'x'.repeat(600)}),
          {
            'set-cookie': 'session=secret',
            authorization: 'Bearer pod-log-secret',
          },
        ),
      );

      const executor = new GkeCodeExecutor();
      const result = await executor.executeCode(createExecuteParams());

      expect(result.stdout).toBe('');
      expect(result.stderr).toContain('API error retrieving logs for job');
      expect(result.stderr).toContain('... [truncated]');
      expect(result.stderr).not.toContain('pod-log-secret');
      expect(result.stderr).not.toContain('session=secret');
      expect(result.stderr).not.toContain('Headers:');
      for (const call of errorSpy.mock.calls) {
        const logged = String(call[0]);
        expect(logged).not.toContain('pod-log-secret');
        expect(logged).not.toContain('session=secret');
        expect(logged).not.toContain('Headers:');
      }
    });

    it('does not leak ApiException headers when readNamespacedPodLog fails during timeout handling', async () => {
      vi.useFakeTimers();
      k8sMocks.watch.mockImplementation(async () => new AbortController());
      k8sMocks.readNamespacedPodLog.mockRejectedValue(
        new ApiException(
          400,
          'Bad Request',
          JSON.stringify({
            message:
              'container "code-runner" is waiting to start: ContainerCreating',
          }),
          {
            'set-cookie': 'session=timeout-secret',
            authorization: 'Bearer timeout-log-secret',
          },
        ),
      );

      const executor = new GkeCodeExecutor({timeoutSeconds: 1});
      const resultPromise = executor.executeCode(createExecuteParams());

      await vi.advanceTimersByTimeAsync(1_000);
      const result = await resultPromise;

      expect(result.stdout).toBe('');
      expect(result.stderr).toContain('Executor timed out:');
      expect(result.stderr).toContain('ContainerCreating');
      expect(result.stderr).not.toContain('timeout-log-secret');
      expect(result.stderr).not.toContain('timeout-secret');
      expect(result.stderr).not.toContain('Headers:');
    });

    it('returns timeout stderr and pod logs when the watch stream closes without completion', async () => {
      vi.useFakeTimers();
      k8sMocks.watch.mockImplementation(
        async (
          _path: string,
          _query: Record<string, unknown>,
          _onEvent: WatchCallback,
          onDone: WatchDoneCallback,
        ) => {
          const controller = new AbortController();
          queueMicrotask(() => {
            onDone(null);
          });
          return controller;
        },
      );
      k8sMocks.readNamespacedPodLog.mockResolvedValue('Still running...');

      const executor = new GkeCodeExecutor({timeoutSeconds: 1});
      const resultPromise = executor.executeCode(
        createExecuteParams({code: 'import time; time.sleep(10)'}),
      );

      await vi.advanceTimersByTimeAsync(1_000);
      const result = await resultPromise;

      expect(result.stdout).toBe('');
      expect(result.stderr).toContain('Executor timed out');
      expect(result.stderr).toContain('did not complete within 1s');
      expect(result.stderr).toContain('Pod Logs:\nStill running...');
      expect(result.outputFiles).toEqual([]);
      const jobName: string =
        k8sMocks.createNamespacedJob.mock.calls[0][0].body.metadata.name;
      expect(k8sMocks.deleteNamespacedJob).toHaveBeenCalledWith({
        name: jobName,
        namespace: 'default',
        propagationPolicy: 'Background',
      });
    });

    it('reconnects when the watch stream closes early before timeoutSeconds', async () => {
      vi.useFakeTimers();
      let watchAttempt = 0;
      k8sMocks.watch.mockImplementation(
        async (
          _path: string,
          _query: Record<string, unknown>,
          onEvent: WatchCallback,
          onDone: WatchDoneCallback,
        ) => {
          watchAttempt += 1;
          const controller = new AbortController();
          if (watchAttempt === 1) {
            queueMicrotask(() => {
              onDone(null);
            });
          } else {
            queueMicrotask(() => {
              onEvent('ADDED', {status: {succeeded: 1}});
            });
          }
          return controller;
        },
      );

      const executor = new GkeCodeExecutor({timeoutSeconds: 10});
      const resultPromise = executor.executeCode(createExecuteParams());

      await vi.advanceTimersByTimeAsync(250);
      const result = await resultPromise;

      expect(watchAttempt).toBe(2);
      expect(result).toEqual({
        stdout: 'hello world',
        stderr: '',
        outputFiles: [],
      });
      expect(k8sMocks.deleteNamespacedJob).not.toHaveBeenCalled();
    });

    it('keeps the watch timeout and reconnect timers refd across early stream closes', async () => {
      vi.useFakeTimers();
      const setTimeoutSpy = vi.spyOn(globalThis, 'setTimeout');
      let watchAttempt = 0;
      k8sMocks.watch.mockImplementation(
        async (
          _path: string,
          _query: Record<string, unknown>,
          onEvent: WatchCallback,
          onDone: WatchDoneCallback,
        ) => {
          watchAttempt += 1;
          if (watchAttempt === 1) {
            queueMicrotask(() => {
              onDone(null);
            });
          } else {
            queueMicrotask(() => {
              onEvent('ADDED', {status: {succeeded: 1}});
            });
          }
          return new AbortController();
        },
      );

      const executor = new GkeCodeExecutor({timeoutSeconds: 10});
      const resultPromise = executor.executeCode(createExecuteParams());

      // Flush the initial watch setup and early close so the reconnect timer is pending.
      await vi.advanceTimersByTimeAsync(0);

      const createdTimers = setTimeoutSpy.mock.results
        .filter((callResult) => callResult.type === 'return')
        .map((callResult) => callResult.value);
      expect(createdTimers).toHaveLength(2);
      for (const timer of createdTimers) {
        expect(timer.hasRef()).toBe(true);
      }

      await vi.advanceTimersByTimeAsync(250);
      const result = await resultPromise;
      expect(result.stdout).toBe('hello world');
    });

    it('enforces a local deadline timer when a watch stream stalls and deletes the Job after fetching logs', async () => {
      vi.useFakeTimers();
      const watchController = new AbortController();
      const callOrder: string[] = [];
      k8sMocks.watch.mockImplementation(async () => watchController);
      k8sMocks.readNamespacedPodLog.mockImplementation(async () => {
        callOrder.push('readNamespacedPodLog');
        return 'Still running...';
      });
      k8sMocks.deleteNamespacedJob.mockImplementation(async () => {
        callOrder.push('deleteNamespacedJob');
        return {};
      });

      const executor = new GkeCodeExecutor({
        namespace: 'timeout-ns',
        timeoutSeconds: 1,
      });
      const resultPromise = executor.executeCode(
        createExecuteParams({code: 'while True: pass'}),
      );

      await vi.advanceTimersByTimeAsync(1_000);
      const result = await resultPromise;

      expect(watchController.signal.aborted).toBe(true);
      expect(callOrder).toEqual([
        'readNamespacedPodLog',
        'deleteNamespacedJob',
      ]);
      const jobName: string =
        k8sMocks.createNamespacedJob.mock.calls[0][0].body.metadata.name;
      expect(k8sMocks.deleteNamespacedJob).toHaveBeenCalledWith({
        name: jobName,
        namespace: 'timeout-ns',
        propagationPolicy: 'Background',
      });
      expect(result.stdout).toBe('');
      expect(result.stderr).toContain('Executor timed out');
      expect(result.stderr).toContain('did not complete within 1s');
      expect(result.stderr).toContain('Pod Logs:\nStill running...');
    });

    it('still reports timeout stderr when no pod exists for log retrieval', async () => {
      vi.useFakeTimers();
      k8sMocks.watch.mockImplementation(
        async (
          _path: string,
          _query: Record<string, unknown>,
          _onEvent: WatchCallback,
          onDone: WatchDoneCallback,
        ) => {
          queueMicrotask(() => onDone(null));
          return new AbortController();
        },
      );
      k8sMocks.listNamespacedPod.mockResolvedValue({items: []});

      const executor = new GkeCodeExecutor({timeoutSeconds: 2});
      const resultPromise = executor.executeCode(
        createExecuteParams({code: 'print(1)'}),
      );

      await vi.advanceTimersByTimeAsync(2_000);
      const result = await resultPromise;

      expect(result.stdout).toBe('');
      expect(result.stderr).toContain('Executor timed out');
      expect(result.stderr).toContain('did not complete within 2s');
      expect(result.stderr).toContain('Could not find Pod for Job');
    });

    it('fails fast when a running Job is deleted externally without terminal status', async () => {
      vi.useFakeTimers();
      k8sMocks.watch.mockImplementation(
        async (
          _path: string,
          _query: Record<string, unknown>,
          onEvent: WatchCallback,
        ) => {
          queueMicrotask(() => {
            onEvent('DELETED', {status: {active: 1}});
          });
          return new AbortController();
        },
      );

      const executor = new GkeCodeExecutor({timeoutSeconds: 300});
      const result = await executor.executeCode(createExecuteParams());

      expect(result.stdout).toBe('');
      expect(result.stderr).toContain('was deleted before completing.');
    });

    it('returns pod logs when a DELETED watch event already carries succeeded status', async () => {
      k8sMocks.watch.mockImplementation(
        async (
          _path: string,
          _query: Record<string, unknown>,
          onEvent: WatchCallback,
        ) => {
          queueMicrotask(() => {
            onEvent('DELETED', {status: {succeeded: 1}});
          });
          return new AbortController();
        },
      );

      const executor = new GkeCodeExecutor();
      const result = await executor.executeCode(createExecuteParams());

      expect(result).toEqual({
        stdout: 'hello world',
        stderr: '',
        outputFiles: [],
      });
    });

    it('logs a warning and continues when patching ownerReferences fails with an API error', async () => {
      const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => {});
      k8sMocks.patchNamespacedConfigMap.mockRejectedValue(
        new ApiException(403, 'Forbidden', '', {}),
      );

      const executor = new GkeCodeExecutor();
      const result = await executor.executeCode(createExecuteParams());

      expect(result.stdout).toBe('hello world');
      expect(result.stderr).toBe('');
      expect(warnSpy).toHaveBeenCalledWith(
        expect.stringContaining('Failed to set ownerReference on ConfigMap'),
      );
      expect(warnSpy).toHaveBeenCalledWith(
        expect.stringContaining('Manual cleanup is required'),
      );
    });

    it('logs a warning and continues when the created Job has no metadata.uid', async () => {
      const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => {});
      k8sMocks.createNamespacedJob.mockResolvedValue({
        apiVersion: 'batch/v1',
        kind: 'Job',
        metadata: {name: 'job-without-uid'},
      });

      const executor = new GkeCodeExecutor();
      const result = await executor.executeCode(createExecuteParams());

      expect(result.stdout).toBe('hello world');
      expect(k8sMocks.patchNamespacedConfigMap).not.toHaveBeenCalled();
      expect(warnSpy).toHaveBeenCalledWith(
        expect.stringContaining('missing metadata.uid'),
      );
    });

    it('deletes the ConfigMap when createNamespacedJob fails', async () => {
      k8sMocks.createNamespacedJob.mockRejectedValue(
        new ApiException(422, 'Unprocessable Entity', '', {}),
      );

      const executor = new GkeCodeExecutor({namespace: 'cleanup-ns'});
      const result = await executor.executeCode(createExecuteParams());

      expect(result.stdout).toBe('');
      expect(result.stderr).toBe('Kubernetes API error: Unprocessable Entity');
      expect(k8sMocks.deleteNamespacedConfigMap).toHaveBeenCalledTimes(1);
      const createdCmName: string =
        k8sMocks.createNamespacedConfigMap.mock.calls[0][0].body.metadata.name;
      expect(k8sMocks.deleteNamespacedConfigMap).toHaveBeenCalledWith({
        name: createdCmName,
        namespace: 'cleanup-ns',
      });
    });

    it('logs a warning without leaking ApiException headers and preserves the Job error when ConfigMap cleanup fails', async () => {
      const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => {});
      k8sMocks.createNamespacedJob.mockRejectedValue(
        new ApiException(500, 'Job create failed', '', {}),
      );
      k8sMocks.deleteNamespacedConfigMap.mockRejectedValue(
        new ApiException(403, 'Forbidden', undefined, {
          'set-cookie': 'session=cleanup-secret',
          authorization: 'Bearer cleanup-secret',
        }),
      );

      const executor = new GkeCodeExecutor();
      const result = await executor.executeCode(createExecuteParams());

      expect(result.stderr).toBe('Kubernetes API error: Job create failed');
      expect(warnSpy).toHaveBeenCalledWith(
        expect.stringContaining('Failed to clean up ConfigMap'),
      );
      expect(warnSpy).toHaveBeenCalledWith(
        expect.stringContaining('Forbidden'),
      );
      for (const call of warnSpy.mock.calls) {
        const logged = String(call[0]);
        expect(logged).not.toContain('cleanup-secret');
        expect(logged).not.toContain('Headers:');
      }
    });

    it('returns an unexpected error in stderr when no pod exists after Job completion', async () => {
      k8sMocks.listNamespacedPod.mockResolvedValue({items: []});

      const executor = new GkeCodeExecutor();
      const result = await executor.executeCode(createExecuteParams());

      expect(result.stdout).toBe('');
      expect(result.stderr).toContain('An unexpected executor error occurred:');
      expect(result.stderr).toContain('Could not find Pod for Job');
    });

    it('formats non-Error thrown objects cleanly without [object Object]', async () => {
      k8sMocks.createNamespacedConfigMap.mockRejectedValue({
        detail: 'unexpected-transport-failure',
      });

      const executor = new GkeCodeExecutor();
      const result = await executor.executeCode(createExecuteParams());

      expect(result.stdout).toBe('');
      expect(result.stderr).toContain('unexpected-transport-failure');
      expect(result.stderr).not.toContain('[object Object]');
    });

    it('aborts the watch controller when the watch callback fires before watch() resolves', async () => {
      const watchController = new AbortController();
      let resolveWatch: (controller: AbortController) => void = () => {};
      const watchPromise = new Promise<AbortController>((resolve) => {
        resolveWatch = resolve;
      });

      k8sMocks.watch.mockImplementation(
        (
          _path: string,
          _query: Record<string, unknown>,
          onEvent: WatchCallback,
        ) => {
          onEvent('MODIFIED', {status: {succeeded: 1}});
          return watchPromise;
        },
      );

      const executor = new GkeCodeExecutor();
      const result = await executor.executeCode(createExecuteParams());

      expect(result.stdout).toBe('hello world');
      expect(watchController.signal.aborted).toBe(false);

      resolveWatch(watchController);
      await watchPromise;

      expect(watchController.signal.aborted).toBe(true);
    });

    it('rejects immediately when invocationContext.abortSignal is already aborted', async () => {
      const controller = new AbortController();
      controller.abort(new Error('Invocation cancelled.'));
      const invocationContext = createTestInvocationContext({
        abortSignal: controller.signal,
      });

      const executor = new GkeCodeExecutor();

      await expect(
        executor.executeCode(createExecuteParams({invocationContext})),
      ).rejects.toThrow('Invocation cancelled.');
      expect(KubeConfig).not.toHaveBeenCalled();
      expect(k8sMocks.createNamespacedConfigMap).not.toHaveBeenCalled();
    });

    it('deletes the ConfigMap and skips Job creation when abortSignal aborts while creating the ConfigMap', async () => {
      const invocationAbort = new AbortController();
      let resolveConfigMap: (value: {
        metadata: {name: string};
      }) => void = () => {};
      let configMapStarted: () => void = () => {};
      const configMapStartedPromise = new Promise<void>((resolve) => {
        configMapStarted = resolve;
      });
      k8sMocks.createNamespacedConfigMap.mockImplementation(
        () =>
          new Promise<{metadata: {name: string}}>((resolve) => {
            resolveConfigMap = resolve;
            configMapStarted();
          }),
      );

      const invocationContext = createTestInvocationContext({
        abortSignal: invocationAbort.signal,
      });
      const executor = new GkeCodeExecutor({namespace: 'abort-ns'});

      const executePromise = executor.executeCode(
        createExecuteParams({invocationContext}),
      );
      await configMapStartedPromise;

      const cancelError = new Error('Cancelled during ConfigMap creation.');
      invocationAbort.abort(cancelError);
      const createdCmName: string =
        k8sMocks.createNamespacedConfigMap.mock.calls[0][0].body.metadata.name;
      resolveConfigMap({metadata: {name: createdCmName}});

      await expect(executePromise).rejects.toBe(cancelError);
      expect(k8sMocks.createNamespacedJob).not.toHaveBeenCalled();
      expect(k8sMocks.deleteNamespacedJob).not.toHaveBeenCalled();
      expect(k8sMocks.deleteNamespacedConfigMap).toHaveBeenCalledWith({
        name: createdCmName,
        namespace: 'abort-ns',
      });
    });

    it('logs a sanitized warning and still rethrows when ConfigMap cleanup fails on abort', async () => {
      const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => {});
      const invocationAbort = new AbortController();
      const cancelError = new Error('Cancelled during ConfigMap creation.');
      k8sMocks.createNamespacedConfigMap.mockImplementation(async (req) => {
        invocationAbort.abort(cancelError);
        return {metadata: {name: req.body.metadata.name}};
      });
      k8sMocks.deleteNamespacedConfigMap.mockRejectedValue(
        new ApiException(403, 'Forbidden', undefined, {
          authorization: 'Bearer abort-cm-secret',
        }),
      );

      const invocationContext = createTestInvocationContext({
        abortSignal: invocationAbort.signal,
      });
      const executor = new GkeCodeExecutor();

      await expect(
        executor.executeCode(createExecuteParams({invocationContext})),
      ).rejects.toBe(cancelError);
      expect(k8sMocks.createNamespacedJob).not.toHaveBeenCalled();
      expect(warnSpy).toHaveBeenCalledWith(
        expect.stringContaining('Failed to clean up ConfigMap'),
      );
      for (const call of warnSpy.mock.calls) {
        const logged = String(call[0]);
        expect(logged).not.toContain('abort-cm-secret');
        expect(logged).not.toContain('Headers:');
      }
    });

    it('aborts the watch controller, deletes the Job, and rethrows when abortSignal fires during watch', async () => {
      const invocationAbort = new AbortController();
      const watchController = new AbortController();
      let watchStarted: () => void = () => {};
      const watchStartedPromise = new Promise<void>((resolve) => {
        watchStarted = resolve;
      });

      k8sMocks.watch.mockImplementation(async () => {
        watchStarted();
        return watchController;
      });

      const invocationContext = createTestInvocationContext({
        abortSignal: invocationAbort.signal,
      });
      const executor = new GkeCodeExecutor({namespace: 'abort-ns'});

      const executePromise = executor.executeCode(
        createExecuteParams({invocationContext}),
      );
      await watchStartedPromise;

      const cancelError = new Error('Cancelled mid-watch.');
      invocationAbort.abort(cancelError);

      await expect(executePromise).rejects.toBe(cancelError);
      expect(watchController.signal.aborted).toBe(true);
      const jobName: string =
        k8sMocks.createNamespacedJob.mock.calls[0][0].body.metadata.name;
      expect(k8sMocks.deleteNamespacedJob).toHaveBeenCalledWith({
        name: jobName,
        namespace: 'abort-ns',
        propagationPolicy: 'Background',
      });
    });

    it('logs a sanitized warning and still rethrows when best-effort Job deletion fails on abort', async () => {
      const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => {});
      const invocationAbort = new AbortController();
      let watchStarted: () => void = () => {};
      const watchStartedPromise = new Promise<void>((resolve) => {
        watchStarted = resolve;
      });

      k8sMocks.watch.mockImplementation(async () => {
        watchStarted();
        return new AbortController();
      });
      k8sMocks.deleteNamespacedJob.mockRejectedValue(
        new ApiException(403, 'Forbidden', undefined, {
          authorization: 'Bearer delete-job-secret',
        }),
      );

      const invocationContext = createTestInvocationContext({
        abortSignal: invocationAbort.signal,
      });
      const executor = new GkeCodeExecutor();

      const executePromise = executor.executeCode(
        createExecuteParams({invocationContext}),
      );
      await watchStartedPromise;

      const cancelError = new Error('Cancelled mid-watch.');
      invocationAbort.abort(cancelError);

      await expect(executePromise).rejects.toBe(cancelError);
      expect(warnSpy).toHaveBeenCalledWith(
        expect.stringContaining('Failed to delete Job'),
      );
      for (const call of warnSpy.mock.calls) {
        const logged = String(call[0]);
        expect(logged).not.toContain('delete-job-secret');
        expect(logged).not.toContain('Headers:');
      }
    });

    it.each([
      {
        label: 'reason and message',
        status: {
          kind: 'Status',
          code: 410,
          reason: 'Expired',
          message: 'too old resource version',
        },
        expected: 'Kubernetes API error: Expired: too old resource version',
      },
      {
        label: 'message only',
        status: {
          kind: 'Status',
          code: 500,
          message: 'watch channel closed',
        },
        expected: 'Kubernetes API error: watch channel closed',
      },
      {
        label: 'reason only',
        status: {
          kind: 'Status',
          code: 410,
          reason: 'Expired',
        },
        expected: 'Kubernetes API error: Expired',
      },
    ])(
      'reports Kubernetes API error when watch emits an ERROR phase Status event ($label)',
      async ({status, expected}) => {
        k8sMocks.watch.mockImplementation(
          async (
            _path: string,
            _query: Record<string, unknown>,
            onEvent: WatchCallback,
          ) => {
            queueMicrotask(() => {
              onEvent('ERROR', status);
            });
            return new AbortController();
          },
        );

        const executor = new GkeCodeExecutor();
        const result = await executor.executeCode(createExecuteParams());

        expect(result.stdout).toBe('');
        expect(result.stderr).toBe(expected);
      },
    );

    it('leaves non-Python fenced blocks untouched in CodeExecutionResponseProcessor', async () => {
      const executor = new GkeCodeExecutor();
      const agent = new LlmAgent({
        name: 'gkeAgent',
        model: 'gemini-flash-latest',
        codeExecutor: executor,
      });
      const invocationContext = new InvocationContext({
        invocationId: 'inv-non-python-fence',
        agent,
        session: createSession({
          id: 'test-session',
          events: [],
          appName: 'test-app',
          userId: 'test-user',
        }),
        pluginManager: new PluginManager([]),
      });
      const llmResponse: LlmResponse = {
        content: {
          role: 'model',
          parts: [{text: 'Install it first:\n```bash\npip install numpy\n```'}],
        },
      };

      const processor = new CodeExecutionResponseProcessor();
      const emitted = [];
      for await (const event of processor.runAsync(
        invocationContext,
        llmResponse,
      )) {
        emitted.push(event);
      }

      expect(emitted).toEqual([]);
      expect(llmResponse.content).toBeDefined();
      expect(KubeConfig).not.toHaveBeenCalled();
      expect(k8sMocks.createNamespacedConfigMap).not.toHaveBeenCalled();
    });

    it('rejects non-empty inputFiles before loading Kubernetes clients', async () => {
      const executor = new GkeCodeExecutor();

      await expect(
        executor.executeCode(
          createExecuteParams({
            inputFiles: [
              {
                name: 'data.csv',
                content: 'a,b\n1,2\n',
                contentEncoding: FileContentEncoding.UTF8,
                mimeType: 'text/csv',
              },
            ],
          }),
        ),
      ).rejects.toThrow(InputValidationError);
      expect(KubeConfig).not.toHaveBeenCalled();
      expect(k8sMocks.createNamespacedConfigMap).not.toHaveBeenCalled();
    });

    it.each([
      {label: 'non-empty array', args: ['--flag', 'value']},
      {label: 'non-empty record', args: {flag: 'value'}},
    ])(
      'rejects $label args before loading Kubernetes clients',
      async ({args}) => {
        const executor = new GkeCodeExecutor();

        await expect(
          executor.executeCode(createExecuteParams({args})),
        ).rejects.toThrow(InputValidationError);
        expect(KubeConfig).not.toHaveBeenCalled();
        expect(k8sMocks.createNamespacedConfigMap).not.toHaveBeenCalled();
      },
    );

    it.each([
      {label: 'empty array', args: [] as string[]},
      {label: 'empty record', args: {} as Record<string, string>},
    ])('accepts $label args as empty', async ({args}) => {
      const executor = new GkeCodeExecutor();

      const result = await executor.executeCode(createExecuteParams({args}));

      expect(result.stdout).toBe('hello world');
      expect(result.stderr).toBe('');
    });

    it('surfaces code-runner container terminated status when a failed Job has empty logs', async () => {
      k8sMocks.watch.mockImplementation(
        async (
          _path: string,
          _query: Record<string, unknown>,
          onEvent: WatchCallback,
        ) => {
          queueMicrotask(() => {
            onEvent('MODIFIED', {status: {failed: 1}});
          });
          return new AbortController();
        },
      );
      k8sMocks.listNamespacedPod.mockResolvedValue({
        items: [
          {
            metadata: {name: 'failed-pod'},
            status: {
              containerStatuses: [
                {
                  name: 'istio-proxy',
                  state: {running: {startedAt: new Date()}},
                },
                {
                  name: 'code-runner',
                  state: {
                    terminated: {
                      exitCode: 137,
                      reason: 'OOMKilled',
                    },
                  },
                },
              ],
            },
          },
        ],
      });
      k8sMocks.readNamespacedPodLog.mockResolvedValue('');

      const executor = new GkeCodeExecutor();
      const result = await executor.executeCode(createExecuteParams());

      expect(result.stdout).toBe('');
      expect(result.stderr).toContain('Job failed.');
      expect(result.stderr).toContain(
        "Container 'code-runner' terminated (exitCode 137): OOMKilled",
      );
    });

    it('surfaces pod status reason and message when a failed Job has empty logs', async () => {
      k8sMocks.watch.mockImplementation(
        async (
          _path: string,
          _query: Record<string, unknown>,
          onEvent: WatchCallback,
        ) => {
          queueMicrotask(() => {
            onEvent('MODIFIED', {status: {failed: 1}});
          });
          return new AbortController();
        },
      );
      k8sMocks.listNamespacedPod.mockResolvedValue({
        items: [
          {
            metadata: {name: 'evicted-pod'},
            status: {
              reason: 'Evicted',
              message: 'The node was low on resource: memory.',
            },
          },
        ],
      });
      k8sMocks.readNamespacedPodLog.mockResolvedValue('   \n');

      const executor = new GkeCodeExecutor();
      const result = await executor.executeCode(createExecuteParams());

      expect(result.stdout).toBe('');
      expect(result.stderr).toContain('Job failed.');
      expect(result.stderr).toContain(
        'Pod status: Evicted: The node was low on resource: memory.',
      );
    });

    it('surfaces waiting container status and sanitized log error when readNamespacedPodLog fails on a failed Job', async () => {
      k8sMocks.watch.mockImplementation(
        async (
          _path: string,
          _query: Record<string, unknown>,
          onEvent: WatchCallback,
        ) => {
          queueMicrotask(() => {
            onEvent('MODIFIED', {status: {failed: 1}});
          });
          return new AbortController();
        },
      );
      k8sMocks.listNamespacedPod.mockResolvedValue({
        items: [
          {
            metadata: {name: 'waiting-pod'},
            status: {
              containerStatuses: [
                {
                  name: 'code-runner',
                  state: {
                    waiting: {
                      reason: 'ImagePullBackOff',
                      message: 'Back-off pulling image "bad:tag"',
                    },
                  },
                },
              ],
            },
          },
        ],
      });
      k8sMocks.readNamespacedPodLog.mockRejectedValue(
        new ApiException(
          400,
          'Bad Request',
          JSON.stringify({
            message:
              'container "code-runner" in pod "waiting-pod" is waiting to start: ImagePullBackOff',
          }),
          {
            authorization: 'Bearer failed-log-secret',
            'set-cookie': 'session=failed-log-secret',
          },
        ),
      );

      const executor = new GkeCodeExecutor();
      const result = await executor.executeCode(createExecuteParams());

      expect(result.stdout).toBe('');
      expect(result.stderr).toContain('Job failed.');
      expect(result.stderr).toContain(
        'Container \'code-runner\' waiting: ImagePullBackOff: Back-off pulling image "bad:tag"',
      );
      expect(result.stderr).toContain('Log retrieval error:');
      expect(result.stderr).toContain('API error retrieving logs for job');
      expect(result.stderr).not.toContain(
        'An unexpected executor error occurred',
      );
      expect(result.stderr).not.toContain('failed-log-secret');
      expect(result.stderr).not.toContain('Headers:');
    });

    it('surfaces Job Failed condition when no Pod exists for a failed Job', async () => {
      k8sMocks.watch.mockImplementation(
        async (
          _path: string,
          _query: Record<string, unknown>,
          onEvent: WatchCallback,
        ) => {
          queueMicrotask(() => {
            onEvent('MODIFIED', {
              status: {
                failed: 1,
                conditions: [
                  {
                    type: 'Failed',
                    status: 'True',
                    reason: 'DeadlineExceeded',
                    message: 'Job was active longer than specified deadline',
                  },
                ],
              },
            });
          });
          return new AbortController();
        },
      );
      k8sMocks.listNamespacedPod.mockResolvedValue({items: []});

      const executor = new GkeCodeExecutor();
      const result = await executor.executeCode(createExecuteParams());

      expect(result.stdout).toBe('');
      expect(result.stderr).toContain('Job failed.');
      expect(result.stderr).toContain(
        'Job status: DeadlineExceeded: Job was active longer than specified deadline',
      );
      expect(result.stderr).toContain('Could not find Pod for Job');
    });

    it('reports Job failed without leaking headers when listNamespacedPod throws ApiException on a failed Job', async () => {
      k8sMocks.watch.mockImplementation(
        async (
          _path: string,
          _query: Record<string, unknown>,
          onEvent: WatchCallback,
        ) => {
          queueMicrotask(() => {
            onEvent('MODIFIED', {status: {failed: 1}});
          });
          return new AbortController();
        },
      );
      k8sMocks.listNamespacedPod.mockRejectedValue(
        new ApiException(403, 'Forbidden', undefined, {
          authorization: 'Bearer pod-list-secret',
        }),
      );

      const executor = new GkeCodeExecutor();
      const result = await executor.executeCode(createExecuteParams());

      expect(result.stdout).toBe('');
      expect(result.stderr).toContain('Job failed.');
      expect(result.stderr).toContain('Log retrieval error:');
      expect(result.stderr).toContain('Forbidden');
      expect(result.stderr).not.toContain(
        'An unexpected executor error occurred',
      );
      expect(result.stderr).not.toContain('pod-list-secret');
      expect(result.stderr).not.toContain('Headers:');
    });

    it('rethrows cancellation and cleans up an unowned ConfigMap when abortSignal fires during failed-Job log retrieval', async () => {
      const invocationAbort = new AbortController();
      const cancelError = new Error('Cancelled while reading failed logs.');
      k8sMocks.patchNamespacedConfigMap.mockRejectedValue(
        new ApiException(403, 'Forbidden', '', {}),
      );
      k8sMocks.watch.mockImplementation(
        async (
          _path: string,
          _query: Record<string, unknown>,
          onEvent: WatchCallback,
        ) => {
          queueMicrotask(() => {
            onEvent('MODIFIED', {status: {failed: 1}});
          });
          return new AbortController();
        },
      );
      k8sMocks.readNamespacedPodLog.mockImplementation(async () => {
        invocationAbort.abort(cancelError);
        throw new Error('aborted');
      });

      const executor = new GkeCodeExecutor({namespace: 'fail-abort-ns'});
      await expect(
        executor.executeCode(
          createExecuteParams({
            invocationContext: createTestInvocationContext({
              abortSignal: invocationAbort.signal,
            }),
          }),
        ),
      ).rejects.toBe(cancelError);

      expect(k8sMocks.deleteNamespacedJob).not.toHaveBeenCalled();
      expect(k8sMocks.deleteNamespacedConfigMap).toHaveBeenCalledWith({
        name: k8sMocks.createNamespacedConfigMap.mock.calls[0][0].body.metadata
          .name,
        namespace: 'fail-abort-ns',
      });
    });

    it('deletes the Job and unowned ConfigMap on timeout when addOwnerReference failed', async () => {
      vi.useFakeTimers();
      vi.spyOn(logger, 'warn').mockImplementation(() => {});
      k8sMocks.patchNamespacedConfigMap.mockRejectedValue(
        new ApiException(403, 'Forbidden', '', {}),
      );
      k8sMocks.watch.mockImplementation(async () => new AbortController());
      k8sMocks.readNamespacedPodLog.mockResolvedValue('Still running...');

      const executor = new GkeCodeExecutor({
        namespace: 'no-patch-ns',
        timeoutSeconds: 1,
      });
      const resultPromise = executor.executeCode(createExecuteParams());

      await vi.advanceTimersByTimeAsync(1_000);
      const result = await resultPromise;

      expect(result.stderr).toContain('Executor timed out:');
      const jobName: string =
        k8sMocks.createNamespacedJob.mock.calls[0][0].body.metadata.name;
      const cmName: string =
        k8sMocks.createNamespacedConfigMap.mock.calls[0][0].body.metadata.name;
      expect(k8sMocks.deleteNamespacedJob).toHaveBeenCalledWith({
        name: jobName,
        namespace: 'no-patch-ns',
        propagationPolicy: 'Background',
      });
      expect(k8sMocks.deleteNamespacedConfigMap).toHaveBeenCalledWith({
        name: cmName,
        namespace: 'no-patch-ns',
      });
    });

    it('deletes both Job and ConfigMap on cancellation when Job lacked metadata.uid', async () => {
      vi.spyOn(logger, 'warn').mockImplementation(() => {});
      const invocationAbort = new AbortController();
      let watchStarted: () => void = () => {};
      const watchStartedPromise = new Promise<void>((resolve) => {
        watchStarted = resolve;
      });
      k8sMocks.createNamespacedJob.mockImplementation(
        async (req: {body: {metadata?: {name?: string}}}) => ({
          apiVersion: 'batch/v1',
          kind: 'Job',
          metadata: {name: req.body.metadata?.name ?? 'job-no-uid'},
        }),
      );
      k8sMocks.watch.mockImplementation(async () => {
        watchStarted();
        return new AbortController();
      });

      const executor = new GkeCodeExecutor({namespace: 'abort-cm-ns'});
      const executePromise = executor.executeCode(
        createExecuteParams({
          invocationContext: createTestInvocationContext({
            abortSignal: invocationAbort.signal,
          }),
        }),
      );
      await watchStartedPromise;

      const cancelError = new Error('Cancelled.');
      invocationAbort.abort(cancelError);

      await expect(executePromise).rejects.toBe(cancelError);
      const jobName: string =
        k8sMocks.createNamespacedJob.mock.calls[0][0].body.metadata.name;
      const cmName: string =
        k8sMocks.createNamespacedConfigMap.mock.calls[0][0].body.metadata.name;
      expect(k8sMocks.deleteNamespacedJob).toHaveBeenCalledWith({
        name: jobName,
        namespace: 'abort-cm-ns',
        propagationPolicy: 'Background',
      });
      expect(k8sMocks.deleteNamespacedConfigMap).toHaveBeenCalledWith({
        name: cmName,
        namespace: 'abort-cm-ns',
      });
    });

    it('deletes an unowned ConfigMap after Job completion when addOwnerReference failed', async () => {
      vi.spyOn(logger, 'warn').mockImplementation(() => {});
      k8sMocks.patchNamespacedConfigMap.mockRejectedValue(
        new ApiException(403, 'Forbidden', '', {}),
      );

      const executor = new GkeCodeExecutor({namespace: 'no-patch-complete-ns'});
      const result = await executor.executeCode(createExecuteParams());

      expect(result.stdout).toBe('hello world');
      expect(k8sMocks.deleteNamespacedJob).not.toHaveBeenCalled();
      expect(k8sMocks.deleteNamespacedConfigMap).toHaveBeenCalledWith({
        name: k8sMocks.createNamespacedConfigMap.mock.calls[0][0].body.metadata
          .name,
        namespace: 'no-patch-complete-ns',
      });
    });

    it('deletes the Job on watch stream network error while skipping ConfigMap deletion when ownerReference was set', async () => {
      k8sMocks.watch.mockImplementation(
        async (
          _path: string,
          _query: Record<string, unknown>,
          _onEvent: WatchCallback,
          onDone: WatchDoneCallback,
        ) => {
          queueMicrotask(() => {
            onDone(new Error('watch connection reset'));
          });
          return new AbortController();
        },
      );

      const executor = new GkeCodeExecutor({namespace: 'watch-err-ns'});
      const result = await executor.executeCode(createExecuteParams());

      expect(result.stdout).toBe('');
      expect(result.stderr).toContain('watch connection reset');
      const jobName: string =
        k8sMocks.createNamespacedJob.mock.calls[0][0].body.metadata.name;
      expect(k8sMocks.deleteNamespacedJob).toHaveBeenCalledWith({
        name: jobName,
        namespace: 'watch-err-ns',
        propagationPolicy: 'Background',
      });
      expect(k8sMocks.deleteNamespacedConfigMap).not.toHaveBeenCalled();
    });

    it('deletes both Job and ConfigMap when watch fails after addOwnerReference failed', async () => {
      vi.spyOn(logger, 'warn').mockImplementation(() => {});
      k8sMocks.patchNamespacedConfigMap.mockRejectedValue(
        new ApiException(403, 'Forbidden', '', {}),
      );
      k8sMocks.watch.mockImplementation(
        async (
          _path: string,
          _query: Record<string, unknown>,
          onEvent: WatchCallback,
        ) => {
          queueMicrotask(() => {
            onEvent('ERROR', {
              kind: 'Status',
              code: 500,
              message: 'internal watch error',
            });
          });
          return new AbortController();
        },
      );

      const executor = new GkeCodeExecutor({namespace: 'watch-api-err-ns'});
      const result = await executor.executeCode(createExecuteParams());

      expect(result.stderr).toBe('Kubernetes API error: internal watch error');
      const jobName: string =
        k8sMocks.createNamespacedJob.mock.calls[0][0].body.metadata.name;
      const cmName: string =
        k8sMocks.createNamespacedConfigMap.mock.calls[0][0].body.metadata.name;
      expect(k8sMocks.deleteNamespacedJob).toHaveBeenCalledWith({
        name: jobName,
        namespace: 'watch-api-err-ns',
        propagationPolicy: 'Background',
      });
      expect(k8sMocks.deleteNamespacedConfigMap).toHaveBeenCalledWith({
        name: cmName,
        namespace: 'watch-api-err-ns',
      });
    });

    it('deletes both Job and ConfigMap when addOwnerReference throws a non-API error', async () => {
      k8sMocks.patchNamespacedConfigMap.mockRejectedValue(
        new Error('socket hang up'),
      );

      const executor = new GkeCodeExecutor({namespace: 'patch-err-ns'});
      const result = await executor.executeCode(createExecuteParams());

      expect(result.stdout).toBe('');
      expect(result.stderr).toContain('socket hang up');
      const jobName: string =
        k8sMocks.createNamespacedJob.mock.calls[0][0].body.metadata.name;
      const cmName: string =
        k8sMocks.createNamespacedConfigMap.mock.calls[0][0].body.metadata.name;
      expect(k8sMocks.deleteNamespacedJob).toHaveBeenCalledWith({
        name: jobName,
        namespace: 'patch-err-ns',
        propagationPolicy: 'Background',
      });
      expect(k8sMocks.deleteNamespacedConfigMap).toHaveBeenCalledWith({
        name: cmName,
        namespace: 'patch-err-ns',
      });
    });

    it('treats HTTP 404 from best-effort cleanup as benign without logging a warning', async () => {
      const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => {});
      k8sMocks.watch.mockImplementation(
        async (
          _path: string,
          _query: Record<string, unknown>,
          onEvent: WatchCallback,
        ) => {
          queueMicrotask(() => {
            onEvent('DELETED', {status: {active: 1}});
          });
          return new AbortController();
        },
      );
      k8sMocks.deleteNamespacedJob.mockRejectedValue(
        new ApiException(404, 'Not Found', '', {}),
      );

      const executor = new GkeCodeExecutor();
      const result = await executor.executeCode(createExecuteParams());

      expect(result.stderr).toContain('was deleted before completing.');
      expect(k8sMocks.deleteNamespacedJob).toHaveBeenCalledTimes(1);
      expect(warnSpy).not.toHaveBeenCalled();
    });
  });
});
