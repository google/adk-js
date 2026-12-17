/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import type {
  BatchV1Api,
  CoreV1Api,
  KubeConfig,
  PatchStrategy,
  V1Job,
  V1Pod,
  Watch,
  setHeaderOptions,
} from '@kubernetes/client-node';
import {randomUUID} from 'node:crypto';
import fs from 'node:fs';
import {InputValidationError} from '../errors/input_validation_error.js';
import {formatError, isInvocationCancellation} from '../utils/error_utils.js';
import {experimental} from '../utils/experimental.js';
import {logger} from '../utils/logger.js';
import {loadOptionalPeer} from '../utils/optional_peer.js';
import {
  BaseCodeExecutor,
  type ExecuteCodeParams,
} from './base_code_executor.js';
import {
  CodeExecutionLanguage,
  type CodeExecutionResult,
} from './code_execution_utils.js';

const KUBERNETES_PACKAGE_NAME = '@kubernetes/client-node';
const DEFAULT_NAMESPACE = 'default';
const DEFAULT_IMAGE = 'python:3.11-slim';
const DEFAULT_TIMEOUT_SECONDS = 300;
const DEFAULT_CPU_REQUESTED = '200m';
const DEFAULT_MEM_REQUESTED = '256Mi';
const DEFAULT_CPU_LIMIT = '500m';
const DEFAULT_MEM_LIMIT = '512Mi';
const JOB_TTL_SECONDS_AFTER_FINISHED = 600;
const JOB_ACTIVE_DEADLINE_GRACE_SECONDS = 30;
const WATCH_RECONNECT_DELAY_MS = 250;
/**
 * Largest `timeoutSeconds` whose millisecond equivalent fits in Node.js's
 * signed 32-bit `setTimeout` delay limit (`2_147_483_647` ms).
 */
const MAX_TIMEOUT_SECONDS = Math.floor(2_147_483_647 / 1000);
const SERVICE_ACCOUNT_TOKEN_PATH =
  '/var/run/secrets/kubernetes.io/serviceaccount/token';
const SERVICE_ACCOUNT_CA_PATH =
  '/var/run/secrets/kubernetes.io/serviceaccount/ca.crt';
const CODE_CONTAINER_NAME = 'code-runner';
const CODE_VOLUME_NAME = 'code-volume';
const CODE_MOUNT_PATH = '/app';
const CODE_FILE_NAME = 'code.py';
const GVISOR_RUNTIME_CLASS_NAME = 'gvisor';
const GVISOR_TOLERATION_KEY = 'sandbox.gke.io/runtime';
const INVOCATION_ID_ANNOTATION = 'adk.agent.google.com/invocation-id';
const K8S_NAMESPACE_RE = /^[a-z0-9]([-a-z0-9]{0,61}[a-z0-9])?$/;
const MAX_API_ERROR_BODY_LENGTH = 500;
const API_EXCEPTION_MESSAGE_RE =
  /^HTTP-Code:[ \t]*\d+\r?\nMessage:[ \t]*([^\r\n]*)/;

const GKE_CODE_EXECUTOR_SIGNATURE_SYMBOL = Symbol.for(
  'google.adk.gkeCodeExecutor',
);

const GKE_JOB_TIMEOUT_ERROR_SYMBOL = Symbol.for(
  'google.adk.gkeJobTimeoutError',
);

type JobOutcome = 'succeeded' | 'failed';

interface KubernetesClients {
  readonly kubeConfig: KubeConfig;
  readonly batchV1: BatchV1Api;
  readonly coreV1: CoreV1Api;
  readonly Watch: typeof Watch;
  readonly setHeaderOptions: typeof setHeaderOptions;
  readonly strategicMergePatchContentType: typeof PatchStrategy.StrategicMergePatch;
}

interface KubernetesApiError {
  readonly code?: number;
  readonly statusCode?: number;
  readonly body?: unknown;
  readonly headers?: unknown;
  readonly reason?: string;
  readonly message?: string;
}

interface WatchedJob {
  readonly status?: {
    readonly succeeded?: number;
    readonly failed?: number;
    readonly conditions?: ReadonlyArray<{
      readonly type?: string;
      readonly status?: string;
      readonly reason?: string;
      readonly message?: string;
    }>;
  };
}

interface JobWatchResult {
  readonly outcome: JobOutcome;
  readonly jobFailureStatus?: string;
}

interface PodLogsAndStatus {
  readonly logs?: string;
  readonly logError?: string;
  readonly podStatus?: string;
}

class GkeJobTimeoutError extends Error {
  readonly [GKE_JOB_TIMEOUT_ERROR_SYMBOL] = true;

  constructor(jobName: string, timeoutSeconds: number) {
    super(`Job '${jobName}' did not complete within ${timeoutSeconds}s.`);
    this.name = 'GkeJobTimeoutError';
  }
}

function isGkeJobTimeoutError(err: unknown): err is GkeJobTimeoutError {
  return (
    typeof err === 'object' &&
    err !== null &&
    GKE_JOB_TIMEOUT_ERROR_SYMBOL in err &&
    err[GKE_JOB_TIMEOUT_ERROR_SYMBOL] === true
  );
}

function isHttpStatusCode(value: unknown): value is number {
  return (
    typeof value === 'number' &&
    Number.isInteger(value) &&
    value >= 100 &&
    value <= 599
  );
}

function isKubernetesApiError(err: unknown): err is KubernetesApiError {
  if (typeof err !== 'object' || err === null) {
    return false;
  }
  if (
    'code' in err &&
    isHttpStatusCode(err.code) &&
    ('body' in err ||
      'headers' in err ||
      ('kind' in err && err.kind === 'Status'))
  ) {
    return true;
  }
  if ('statusCode' in err && isHttpStatusCode(err.statusCode)) {
    return true;
  }
  return false;
}

function truncateText(text: string): string {
  return text.length > MAX_API_ERROR_BODY_LENGTH
    ? `${text.slice(0, MAX_API_ERROR_BODY_LENGTH)}... [truncated]`
    : text;
}

function extractBodyReason(body: unknown): string | undefined {
  let candidate: unknown = body;
  if (typeof body === 'string') {
    const trimmed = body.trim();
    if (trimmed.length === 0) {
      return undefined;
    }
    try {
      candidate = JSON.parse(trimmed);
    } catch {
      return truncateText(trimmed);
    }
  }
  if (typeof candidate === 'object' && candidate !== null) {
    if (
      'message' in candidate &&
      typeof candidate.message === 'string' &&
      candidate.message.trim().length > 0
    ) {
      return truncateText(candidate.message.trim());
    }
    if (
      'reason' in candidate &&
      typeof candidate.reason === 'string' &&
      candidate.reason.trim().length > 0
    ) {
      return truncateText(candidate.reason.trim());
    }
  }
  return undefined;
}

function extractApiExceptionMessage(message: unknown): string | undefined {
  if (typeof message !== 'string') {
    return undefined;
  }
  const trimmed = message.trim();
  if (trimmed.length === 0) {
    return undefined;
  }
  const match = API_EXCEPTION_MESSAGE_RE.exec(trimmed);
  if (!match) {
    return trimmed;
  }
  const line = match[1].trim();
  return line.length > 0 && line !== 'Unknown API Status Code!'
    ? line
    : undefined;
}

function extractKubernetesApiErrorReason(err: KubernetesApiError): string {
  const bodyReason = extractBodyReason(err.body);
  if (bodyReason !== undefined) {
    return bodyReason;
  }
  const reason =
    typeof err.reason === 'string' && err.reason.trim().length > 0
      ? err.reason.trim()
      : undefined;
  const message = extractApiExceptionMessage(err.message);
  if (reason && message) {
    if (message === reason || message.startsWith(`${reason}:`)) {
      return truncateText(message);
    }
    return truncateText(`${reason}: ${message}`);
  }
  if (message !== undefined) {
    return truncateText(message);
  }
  if (reason !== undefined) {
    return truncateText(reason);
  }
  const statusCode = err.code ?? err.statusCode;
  return statusCode !== undefined
    ? `HTTP ${statusCode}`
    : 'Unknown Kubernetes API error';
}

function formatUnexpectedError(err: unknown): string {
  if (isKubernetesApiError(err)) {
    return extractKubernetesApiErrorReason(err);
  }
  const formatted = formatError(err);
  if (!formatted.includes('[object Object]')) {
    return formatted;
  }
  try {
    const serialized = JSON.stringify(err);
    return serialized ?? 'Unknown error';
  } catch {
    return 'Unknown error';
  }
}

function createAbortReason(signal: AbortSignal): unknown {
  if (signal.reason !== undefined) {
    return signal.reason;
  }
  const err = new Error('Code execution aborted.');
  err.name = 'AbortError';
  return err;
}

function assertNonEmptyString(value: unknown, fieldName: string): string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new InputValidationError(`${fieldName} must be a non-empty string.`);
  }
  return value;
}

function assertOptionalNonEmptyString(
  value: unknown,
  fieldName: string,
): string | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new InputValidationError(
      `${fieldName} must be a non-empty string when provided.`,
    );
  }
  return value;
}

function assertValidNamespace(value: unknown): string {
  if (typeof value !== 'string' || !K8S_NAMESPACE_RE.test(value)) {
    throw new InputValidationError(
      'namespace must be a valid RFC 1123 DNS label (lowercase alphanumeric characters or "-", up to 63 characters).',
    );
  }
  return value;
}

function assertPositiveTimeout(value: unknown): number {
  if (
    typeof value !== 'number' ||
    !Number.isFinite(value) ||
    value <= 0 ||
    value > MAX_TIMEOUT_SECONDS
  ) {
    throw new RangeError(
      `timeoutSeconds must be a finite positive number up to ${MAX_TIMEOUT_SECONDS}.`,
    );
  }
  return value;
}

function hasInClusterServiceAccountFiles(): boolean {
  try {
    fs.accessSync(SERVICE_ACCOUNT_TOKEN_PATH, fs.constants.R_OK);
    fs.accessSync(SERVICE_ACCOUNT_CA_PATH, fs.constants.R_OK);
    return true;
  } catch {
    return false;
  }
}

function applyKubeconfigContext(
  kubeConfig: KubeConfig,
  contextName: string,
): void {
  if (!kubeConfig.getContextObject(contextName)) {
    throw new Error(
      `Kubernetes context '${contextName}' was not found in kubeconfig.`,
    );
  }
  kubeConfig.setCurrentContext(contextName);
}

function assertValidCluster(kubeConfig: KubeConfig): void {
  const cluster = kubeConfig.getCurrentCluster();
  if (!cluster || typeof cluster.server !== 'string' || !cluster.server) {
    throw new Error('No active Kubernetes cluster found in configuration.');
  }
  let parsed: URL;
  try {
    parsed = new URL(cluster.server);
  } catch {
    throw new Error(
      'Active Kubernetes cluster does not have a valid server URL.',
    );
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(
      'Active Kubernetes cluster server URL must use http or https.',
    );
  }
  const hasProxy =
    typeof cluster.proxyUrl === 'string' && cluster.proxyUrl.trim().length > 0;
  if (
    parsed.protocol === 'http:' &&
    cluster.skipTLSVerify !== true &&
    !hasProxy
  ) {
    throw new Error(
      'Active Kubernetes cluster uses http without skipTLSVerify or proxyUrl.',
    );
  }
  if (
    cluster.name === 'inCluster' &&
    cluster.caFile === SERVICE_ACCOUNT_CA_PATH &&
    !hasInClusterServiceAccountFiles()
  ) {
    throw new Error(
      'In-cluster service account credential files are missing or unreadable.',
    );
  }
}

function isNotFoundApiError(err: unknown): boolean {
  return (
    isKubernetesApiError(err) && (err.code === 404 || err.statusCode === 404)
  );
}

function trimNonEmpty(value: unknown): string | undefined {
  if (typeof value !== 'string') {
    return undefined;
  }
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function formatReasonAndMessage(
  reason: unknown,
  message: unknown,
): string | undefined {
  const r = trimNonEmpty(reason);
  const m = trimNonEmpty(message);
  if (r && m) {
    return m === r || m.startsWith(`${r}:`) ? m : `${r}: ${m}`;
  }
  return r ?? m;
}

function formatPodFailureStatus(pod: V1Pod | undefined): string | undefined {
  const status = pod?.status;
  if (!status) {
    return undefined;
  }
  const details: string[] = [];
  const podSummary = formatReasonAndMessage(status.reason, status.message);
  if (podSummary) {
    details.push(`Pod status: ${podSummary}`);
  }
  const containerStatuses = Array.isArray(status.containerStatuses)
    ? status.containerStatuses
    : [];
  const codeRunnerStatus = containerStatuses.find(
    (cs) => cs?.name === CODE_CONTAINER_NAME,
  );
  const targetStatuses = codeRunnerStatus
    ? [codeRunnerStatus]
    : containerStatuses;
  for (const cs of targetStatuses) {
    const containerName = trimNonEmpty(cs?.name) ?? CODE_CONTAINER_NAME;
    const terminated = cs?.state?.terminated;
    if (terminated) {
      const summary = formatReasonAndMessage(
        terminated.reason,
        terminated.message,
      );
      const exitCode =
        typeof terminated.exitCode === 'number'
          ? terminated.exitCode
          : undefined;
      if (summary || (exitCode !== undefined && exitCode !== 0)) {
        const exitPart =
          exitCode !== undefined ? ` (exitCode ${exitCode})` : '';
        details.push(
          summary
            ? `Container '${containerName}' terminated${exitPart}: ${summary}`
            : `Container '${containerName}' terminated${exitPart}`,
        );
      }
    }
    const waiting = cs?.state?.waiting;
    if (waiting) {
      const summary = formatReasonAndMessage(waiting.reason, waiting.message);
      if (summary) {
        details.push(`Container '${containerName}' waiting: ${summary}`);
      }
    }
  }
  if (details.length === 0 && Array.isArray(status.conditions)) {
    for (const cond of status.conditions) {
      if (cond?.status === 'False') {
        const condSummary = formatReasonAndMessage(cond.reason, cond.message);
        if (condSummary) {
          details.push(
            cond.type
              ? `Pod condition '${cond.type}': ${condSummary}`
              : condSummary,
          );
        }
      }
    }
  }
  return details.length > 0 ? details.join('; ') : undefined;
}

function formatJobFailureStatus(job: WatchedJob): string | undefined {
  const conditions = job.status?.conditions;
  if (!Array.isArray(conditions)) {
    return undefined;
  }
  const details: string[] = [];
  for (const cond of conditions) {
    if (cond?.type === 'Failed' && cond?.status === 'True') {
      const summary = formatReasonAndMessage(cond.reason, cond.message);
      if (summary) {
        details.push(`Job status: ${summary}`);
      }
    }
  }
  return details.length > 0 ? details.join('; ') : undefined;
}

function assertUnsupportedTrueOption(value: unknown, fieldName: string): void {
  if (value !== undefined && value !== false) {
    throw new InputValidationError(
      `${fieldName} is not supported by GkeCodeExecutor and cannot be true.`,
    );
  }
}

function defineFrozenFalse(
  target: object,
  key: 'stateful' | 'optimizeDataFile',
): void {
  Object.defineProperty(target, key, {
    value: false,
    writable: false,
    enumerable: true,
    configurable: false,
  });
}

function hasNonEmptyInputFiles(inputFiles: unknown): boolean {
  if (inputFiles === undefined || inputFiles === null) {
    return false;
  }
  return !Array.isArray(inputFiles) || inputFiles.length > 0;
}

function hasNonEmptyArgs(args: unknown): boolean {
  if (args === undefined || args === null) {
    return false;
  }
  if (Array.isArray(args)) {
    return args.length > 0;
  }
  if (typeof args === 'object') {
    return Object.keys(args).length > 0;
  }
  return true;
}

function isWatchedJob(value: unknown): value is WatchedJob {
  return typeof value === 'object' && value !== null;
}

/**
 * Parameters for {@link createGkeJobManifest}.
 */
export interface CreateGkeJobManifestParams {
  /** Unique Kubernetes Job name. */
  readonly jobName: string;
  /** ConfigMap name holding the Python script at `code.py`. */
  readonly configMapName: string;
  /** ADK invocation identifier recorded in Job annotations. */
  readonly invocationId: string;
  /** Container image used to execute the Python script. */
  readonly image: string;
  /** Kubernetes CPU request for the code-runner container. */
  readonly cpuRequested: string;
  /** Kubernetes memory request for the code-runner container. */
  readonly memRequested: string;
  /** Kubernetes CPU limit for the code-runner container. */
  readonly cpuLimit: string;
  /** Kubernetes memory limit for the code-runner container. */
  readonly memLimit: string;
  /** Maximum active duration in seconds before Kubernetes terminates the Job. */
  readonly activeDeadlineSeconds: number;
}

/**
 * Builds the hardened `batch/v1` Kubernetes Job manifest used by
 * {@link GkeCodeExecutor}.
 */
export function createGkeJobManifest(
  params: CreateGkeJobManifestParams,
): V1Job {
  return {
    apiVersion: 'batch/v1',
    kind: 'Job',
    metadata: {
      name: params.jobName,
      annotations: {
        [INVOCATION_ID_ANNOTATION]: params.invocationId,
      },
    },
    spec: {
      activeDeadlineSeconds: params.activeDeadlineSeconds,
      backoffLimit: 0,
      ttlSecondsAfterFinished: JOB_TTL_SECONDS_AFTER_FINISHED,
      template: {
        spec: {
          restartPolicy: 'Never',
          // The pod runs model-generated code and must not receive a cluster
          // service account token.
          automountServiceAccountToken: false,
          runtimeClassName: GVISOR_RUNTIME_CLASS_NAME,
          tolerations: [
            {
              key: GVISOR_TOLERATION_KEY,
              operator: 'Equal',
              value: GVISOR_RUNTIME_CLASS_NAME,
              effect: 'NoSchedule',
            },
          ],
          volumes: [
            {
              name: CODE_VOLUME_NAME,
              configMap: {
                name: params.configMapName,
              },
            },
          ],
          containers: [
            {
              name: CODE_CONTAINER_NAME,
              image: params.image,
              command: ['python3', `${CODE_MOUNT_PATH}/${CODE_FILE_NAME}`],
              volumeMounts: [
                {
                  name: CODE_VOLUME_NAME,
                  mountPath: CODE_MOUNT_PATH,
                },
              ],
              securityContext: {
                runAsNonRoot: true,
                runAsUser: 1001,
                allowPrivilegeEscalation: false,
                readOnlyRootFilesystem: true,
                capabilities: {
                  drop: ['ALL'],
                },
              },
              resources: {
                requests: {
                  cpu: params.cpuRequested,
                  memory: params.memRequested,
                },
                limits: {
                  cpu: params.cpuLimit,
                  memory: params.memLimit,
                },
              },
            },
          ],
        },
      },
    },
  };
}

/**
 * Options for {@link GkeCodeExecutor}.
 */
export interface GkeCodeExecutorOptions {
  /** Kubernetes namespace where Jobs and ConfigMaps are created. Defaults to `'default'`. */
  readonly namespace?: string;
  /** Container image used to run Python code. Defaults to `'python:3.11-slim'`. */
  readonly image?: string;
  /** Maximum time in seconds to wait for Job completion (must be `> 0` and `<= 2147483`). Defaults to `300`. */
  readonly timeoutSeconds?: number;
  /** CPU resource request for the Job container. Defaults to `'200m'`. */
  readonly cpuRequested?: string;
  /** Memory resource request for the Job container. Defaults to `'256Mi'`. */
  readonly memRequested?: string;
  /** Maximum CPU limit for the Job container. Defaults to `'500m'`. */
  readonly cpuLimit?: string;
  /** Maximum memory limit for the Job container. Defaults to `'512Mi'`. */
  readonly memLimit?: string;
  /** Explicit kubeconfig file path. When omitted, in-cluster config is tried first and then the default local kubeconfig. */
  readonly kubeconfigPath?: string;
  /** Kubeconfig context name to select when loading from a kubeconfig file. */
  readonly kubeconfigContext?: string;
  /** Must remain `false` or `undefined`; setting `true` throws {@link InputValidationError}. */
  readonly stateful?: boolean;
  /** Must remain `false` or `undefined`; setting `true` throws {@link InputValidationError}. */
  readonly optimizeDataFile?: boolean;
}

/**
 * Type guard to check whether an unknown value is a {@link GkeCodeExecutor}.
 */
export function isGkeCodeExecutor(obj: unknown): obj is GkeCodeExecutor {
  return (
    typeof obj === 'object' &&
    obj !== null &&
    GKE_CODE_EXECUTOR_SIGNATURE_SYMBOL in obj &&
    obj[GKE_CODE_EXECUTOR_SIGNATURE_SYMBOL] === true
  );
}

/**
 * Executes Python code in ephemeral, gVisor-sandboxed Kubernetes Jobs on
 * Google Kubernetes Engine (GKE).
 *
 * Each execution mounts the code snippet via a ConfigMap, submits a hardened
 * non-root `batch/v1` Job with `automountServiceAccountToken: false` and
 * resource limits, sets the Job as the ConfigMap's owner for TTL-based
 * garbage collection, watches for completion, and returns the pod logs.
 *
 * `@kubernetes/client-node` is an optional peer dependency loaded lazily on
 * the first {@link GkeCodeExecutor.executeCode} call.
 */
@experimental
export class GkeCodeExecutor extends BaseCodeExecutor {
  readonly [GKE_CODE_EXECUTOR_SIGNATURE_SYMBOL] = true;

  /** Kubernetes namespace where Jobs and ConfigMaps are created. */
  readonly namespace: string;
  /** Container image used to run Python code. */
  readonly image: string;
  /** Maximum time in seconds to wait for Job completion. */
  readonly timeoutSeconds: number;
  /** CPU resource request for the Job container. */
  readonly cpuRequested: string;
  /** Memory resource request for the Job container. */
  readonly memRequested: string;
  /** Maximum CPU limit for the Job container. */
  readonly cpuLimit: string;
  /** Maximum memory limit for the Job container. */
  readonly memLimit: string;
  /** Explicit kubeconfig file path, if configured. */
  readonly kubeconfigPath: string | undefined;
  /** Kubeconfig context name, if configured. */
  readonly kubeconfigContext: string | undefined;
  /** Ephemeral Jobs are always stateless and cannot retain state across calls. */
  override readonly stateful = false;
  /** Inline data-file optimization is unsupported because Jobs only mount `code.py`. */
  override readonly optimizeDataFile = false;

  /** Restricts extracted code fences to Python blocks supported by this executor. */
  override codeBlockDelimiters: Array<[string, string]> = [
    ['```tool_code\n', '\n```'],
    ['```python\n', '\n```'],
  ];

  private clientsPromise?: Promise<KubernetesClients>;

  constructor(options: GkeCodeExecutorOptions = {}) {
    super();
    assertUnsupportedTrueOption(options.stateful, 'stateful');
    assertUnsupportedTrueOption(options.optimizeDataFile, 'optimizeDataFile');
    defineFrozenFalse(this, 'stateful');
    defineFrozenFalse(this, 'optimizeDataFile');
    this.namespace = assertValidNamespace(
      options.namespace ?? DEFAULT_NAMESPACE,
    );
    this.image = assertNonEmptyString(options.image ?? DEFAULT_IMAGE, 'image');
    this.timeoutSeconds = assertPositiveTimeout(
      options.timeoutSeconds ?? DEFAULT_TIMEOUT_SECONDS,
    );
    this.cpuRequested = assertNonEmptyString(
      options.cpuRequested ?? DEFAULT_CPU_REQUESTED,
      'cpuRequested',
    );
    this.memRequested = assertNonEmptyString(
      options.memRequested ?? DEFAULT_MEM_REQUESTED,
      'memRequested',
    );
    this.cpuLimit = assertNonEmptyString(
      options.cpuLimit ?? DEFAULT_CPU_LIMIT,
      'cpuLimit',
    );
    this.memLimit = assertNonEmptyString(
      options.memLimit ?? DEFAULT_MEM_LIMIT,
      'memLimit',
    );
    this.kubeconfigPath = assertOptionalNonEmptyString(
      options.kubeconfigPath,
      'kubeconfigPath',
    );
    this.kubeconfigContext = assertOptionalNonEmptyString(
      options.kubeconfigContext,
      'kubeconfigContext',
    );
  }

  override async executeCode(
    params: ExecuteCodeParams,
  ): Promise<CodeExecutionResult> {
    const {invocationContext, codeExecutionInput} = params;
    const abortSignal = invocationContext.abortSignal;

    if (abortSignal?.aborted) {
      throw createAbortReason(abortSignal);
    }

    if (hasNonEmptyInputFiles(codeExecutionInput.inputFiles)) {
      throw new InputValidationError(
        'GkeCodeExecutor does not support inputFiles.',
      );
    }

    if (hasNonEmptyArgs(codeExecutionInput.args)) {
      throw new InputValidationError('GkeCodeExecutor does not support args.');
    }

    if (codeExecutionInput.language !== CodeExecutionLanguage.PYTHON) {
      return {
        stdout: '',
        stderr: `Unsupported language for GkeCodeExecutor: ${codeExecutionInput.language}. Only python is supported.`,
        outputFiles: [],
      };
    }

    const clients = await this.getClients();

    if (abortSignal?.aborted) {
      throw createAbortReason(abortSignal);
    }

    const jobName = `adk-exec-${randomUUID().replace(/-/g, '').slice(0, 10)}`;
    const configMapName = `code-src-${jobName}`;
    let configMapCreated = false;
    let jobCreated = false;
    let ownerReferenceSet = false;
    let jobTerminated = false;

    try {
      await this.createCodeConfigMap(
        clients,
        configMapName,
        codeExecutionInput.code,
      );
      configMapCreated = true;

      if (abortSignal?.aborted) {
        throw createAbortReason(abortSignal);
      }

      const jobManifest = createGkeJobManifest({
        jobName,
        configMapName,
        invocationId: invocationContext.invocationId,
        image: this.image,
        cpuRequested: this.cpuRequested,
        memRequested: this.memRequested,
        cpuLimit: this.cpuLimit,
        memLimit: this.memLimit,
        activeDeadlineSeconds:
          Math.ceil(this.timeoutSeconds) + JOB_ACTIVE_DEADLINE_GRACE_SECONDS,
      });

      const createdJob = await clients.batchV1.createNamespacedJob({
        namespace: this.namespace,
        body: jobManifest,
      });
      jobCreated = true;

      if (abortSignal?.aborted) {
        throw createAbortReason(abortSignal);
      }

      ownerReferenceSet = await this.addOwnerReference(
        clients,
        createdJob,
        configMapName,
        jobName,
      );

      logger.debug(
        `Submitted Job '${jobName}' to namespace '${this.namespace}'.`,
      );

      const watchResult = await this.watchJobCompletion(
        clients,
        jobName,
        abortSignal,
      );
      jobTerminated = true;

      if (watchResult.outcome === 'succeeded') {
        logger.debug(`Job '${jobName}' succeeded.`);
        const logs = await this.getPodLogs(clients, jobName, abortSignal);
        if (configMapCreated && !ownerReferenceSet) {
          await this.deleteConfigMapBestEffort(
            clients,
            configMapName,
            `after Job '${jobName}' completed`,
          );
        }
        return {stdout: logs, stderr: '', outputFiles: []};
      }

      logger.error(`Job '${jobName}' failed.`);
      const stderr = await this.buildJobFailedStderr(
        clients,
        jobName,
        watchResult.jobFailureStatus,
        abortSignal,
      );
      if (configMapCreated && !ownerReferenceSet) {
        await this.deleteConfigMapBestEffort(
          clients,
          configMapName,
          `after Job '${jobName}' failed`,
        );
      }
      return {
        stdout: '',
        stderr,
        outputFiles: [],
      };
    } catch (err: unknown) {
      if (isInvocationCancellation(err, abortSignal)) {
        await this.cleanupResourcesBestEffort(clients, {
          configMapName,
          jobName,
          configMapCreated,
          jobCreated: jobCreated && !jobTerminated,
          ownerReferenceSet,
          reason: 'cancellation',
        });
        throw err;
      }
      if (isGkeJobTimeoutError(err)) {
        logger.error(err.message);
        let podInfo: PodLogsAndStatus;
        try {
          podInfo = await this.fetchPodLogsAndStatus(
            clients,
            jobName,
            abortSignal,
          );
        } catch (logErr: unknown) {
          if (isInvocationCancellation(logErr, abortSignal)) {
            await this.cleanupResourcesBestEffort(clients, {
              configMapName,
              jobName,
              configMapCreated,
              jobCreated,
              ownerReferenceSet,
              reason: 'cancellation',
            });
            throw logErr;
          }
          podInfo = {logError: formatUnexpectedError(logErr)};
        }
        await this.cleanupResourcesBestEffort(clients, {
          configMapName,
          jobName,
          configMapCreated,
          jobCreated,
          ownerReferenceSet,
          reason: 'timeout',
        });
        const logText =
          podInfo.logs !== undefined && podInfo.logs.length > 0
            ? podInfo.logs
            : (podInfo.logError ?? podInfo.logs ?? '');
        const statusSuffix =
          podInfo.podStatus &&
          (!podInfo.logs || podInfo.logs.trim().length === 0)
            ? `\n\nPod Status:\n${podInfo.podStatus}`
            : '';
        return {
          stdout: '',
          stderr: `Executor timed out: ${err.message}\n\nPod Logs:\n${logText}${statusSuffix}`,
          outputFiles: [],
        };
      }

      const cleanupReason = jobCreated
        ? 'execution error'
        : `Job '${jobName}' creation failed`;
      await this.cleanupResourcesBestEffort(clients, {
        configMapName,
        jobName,
        configMapCreated,
        jobCreated: jobCreated && !jobTerminated,
        ownerReferenceSet,
        reason: cleanupReason,
      });

      if (isKubernetesApiError(err)) {
        const reason = extractKubernetesApiErrorReason(err);
        logger.error(
          `A Kubernetes API error occurred during job '${jobName}': ${reason}`,
        );
        return {
          stdout: '',
          stderr: `Kubernetes API error: ${reason}`,
          outputFiles: [],
        };
      }
      const message = formatUnexpectedError(err);
      logger.error(
        `An unexpected error occurred during job '${jobName}': ${message}`,
      );
      return {
        stdout: '',
        stderr: `An unexpected executor error occurred: ${message}`,
        outputFiles: [],
      };
    }
  }

  private getClients(): Promise<KubernetesClients> {
    this.clientsPromise ??= this.createClients().catch((err: unknown) => {
      this.clientsPromise = undefined;
      throw err;
    });
    return this.clientsPromise;
  }

  private async createClients(): Promise<KubernetesClients> {
    const k8s = await loadOptionalPeer(
      {
        packageName: KUBERNETES_PACKAGE_NAME,
        feature: 'GkeCodeExecutor',
      },
      () => import('@kubernetes/client-node'),
    );

    let kubeConfig = new k8s.KubeConfig();

    if (this.kubeconfigPath !== undefined) {
      try {
        logger.debug(
          `Using explicit kubeconfig from '${this.kubeconfigPath}'.`,
        );
        kubeConfig.loadFromFile(this.kubeconfigPath);
        if (this.kubeconfigContext !== undefined) {
          applyKubeconfigContext(kubeConfig, this.kubeconfigContext);
        }
        assertValidCluster(kubeConfig);
      } catch (err: unknown) {
        logger.error(
          `Failed to load explicit kubeconfig from '${this.kubeconfigPath}': ${formatUnexpectedError(err)}`,
        );
        throw new Error(
          'Failed to configure Kubernetes client from provided path.',
          {cause: err},
        );
      }
    } else {
      let inClusterLoaded = false;
      if (hasInClusterServiceAccountFiles()) {
        try {
          kubeConfig.loadFromCluster();
          assertValidCluster(kubeConfig);
          inClusterLoaded = true;
          logger.debug('Using in-cluster Kubernetes configuration.');
        } catch {
          logger.debug(
            'In-cluster config failed validation. Falling back to default local kubeconfig.',
          );
          kubeConfig = new k8s.KubeConfig();
        }
      } else {
        logger.debug(
          'In-cluster config not found. Falling back to default local kubeconfig.',
        );
      }

      if (!inClusterLoaded) {
        try {
          kubeConfig.loadFromDefault();
          if (this.kubeconfigContext !== undefined) {
            applyKubeconfigContext(kubeConfig, this.kubeconfigContext);
          }
          assertValidCluster(kubeConfig);
        } catch (err: unknown) {
          logger.error(
            `Could not configure Kubernetes client automatically: ${formatUnexpectedError(err)}`,
          );
          throw new Error(
            'Failed to find any valid Kubernetes configuration.',
            {cause: err},
          );
        }
      }
    }

    return {
      kubeConfig,
      batchV1: kubeConfig.makeApiClient(k8s.BatchV1Api),
      coreV1: kubeConfig.makeApiClient(k8s.CoreV1Api),
      Watch: k8s.Watch,
      setHeaderOptions: k8s.setHeaderOptions,
      strategicMergePatchContentType: k8s.PatchStrategy.StrategicMergePatch,
    };
  }

  private async createCodeConfigMap(
    clients: KubernetesClients,
    configMapName: string,
    code: string,
  ): Promise<void> {
    await clients.coreV1.createNamespacedConfigMap({
      namespace: this.namespace,
      body: {
        metadata: {name: configMapName},
        data: {[CODE_FILE_NAME]: code},
      },
    });
  }

  private async addOwnerReference(
    clients: KubernetesClients,
    ownerJob: V1Job,
    configMapName: string,
    fallbackJobName: string,
  ): Promise<boolean> {
    const uid = ownerJob.metadata?.uid;
    const ownerName = ownerJob.metadata?.name ?? fallbackJobName;
    if (!uid) {
      logger.warn(
        `Failed to set ownerReference on ConfigMap '${configMapName}': Job '${ownerName}' is missing metadata.uid. Manual cleanup is required.`,
      );
      return false;
    }

    const patchBody = {
      metadata: {
        ownerReferences: [
          {
            apiVersion: ownerJob.apiVersion ?? 'batch/v1',
            kind: ownerJob.kind ?? 'Job',
            name: ownerName,
            uid,
            controller: true,
          },
        ],
      },
    };

    try {
      await clients.coreV1.patchNamespacedConfigMap(
        {
          name: configMapName,
          namespace: this.namespace,
          body: patchBody,
        },
        clients.setHeaderOptions(
          'Content-Type',
          clients.strategicMergePatchContentType,
        ),
      );
      logger.debug(
        `Set Job '${ownerName}' as owner of ConfigMap '${configMapName}'.`,
      );
      return true;
    } catch (err: unknown) {
      if (isKubernetesApiError(err)) {
        logger.warn(
          `Failed to set ownerReference on ConfigMap '${configMapName}'. Manual cleanup is required. Reason: ${extractKubernetesApiErrorReason(err)}`,
        );
        return false;
      }
      throw err;
    }
  }

  private async cleanupResourcesBestEffort(
    clients: KubernetesClients,
    options: {
      readonly configMapName: string;
      readonly jobName: string;
      readonly configMapCreated: boolean;
      readonly jobCreated: boolean;
      readonly ownerReferenceSet: boolean;
      readonly reason: string;
    },
  ): Promise<void> {
    const cleanups: Array<Promise<void>> = [];
    if (options.jobCreated) {
      cleanups.push(
        this.deleteJobBestEffort(clients, options.jobName, options.reason),
      );
    }
    if (options.configMapCreated && !options.ownerReferenceSet) {
      cleanups.push(
        this.deleteConfigMapBestEffort(
          clients,
          options.configMapName,
          `after ${options.reason}`,
        ),
      );
    }
    await Promise.all(cleanups);
  }

  private async deleteConfigMapBestEffort(
    clients: KubernetesClients,
    configMapName: string,
    reason: string,
  ): Promise<void> {
    try {
      await clients.coreV1.deleteNamespacedConfigMap({
        name: configMapName,
        namespace: this.namespace,
      });
    } catch (cleanupError: unknown) {
      if (isNotFoundApiError(cleanupError)) {
        logger.debug(
          `ConfigMap '${configMapName}' was already deleted ${reason}.`,
        );
        return;
      }
      logger.warn(
        `Failed to clean up ConfigMap '${configMapName}' ${reason}: ${formatUnexpectedError(cleanupError)}`,
      );
    }
  }

  private async deleteJobBestEffort(
    clients: KubernetesClients,
    jobName: string,
    reason: string,
  ): Promise<void> {
    try {
      await clients.batchV1.deleteNamespacedJob({
        name: jobName,
        namespace: this.namespace,
        propagationPolicy: 'Background',
      });
    } catch (cleanupError: unknown) {
      if (isNotFoundApiError(cleanupError)) {
        logger.debug(`Job '${jobName}' was already deleted after ${reason}.`);
        return;
      }
      logger.warn(
        `Failed to delete Job '${jobName}' after ${reason}: ${formatUnexpectedError(cleanupError)}`,
      );
    }
  }

  private watchJobCompletion(
    clients: KubernetesClients,
    jobName: string,
    abortSignal?: AbortSignal,
  ): Promise<JobWatchResult> {
    if (abortSignal?.aborted) {
      return Promise.reject(createAbortReason(abortSignal));
    }

    return new Promise<JobWatchResult>((resolve, reject) => {
      let settled = false;
      let watchController: AbortController | undefined;
      let reconnectTimeoutId: ReturnType<typeof setTimeout> | undefined;
      const deadlineMs = Date.now() + this.timeoutSeconds * 1000;

      const onAbort = () => {
        fail(
          abortSignal
            ? createAbortReason(abortSignal)
            : new Error('Code execution aborted.'),
        );
      };

      const cleanup = () => {
        clearTimeout(timeoutId);
        if (reconnectTimeoutId !== undefined) {
          clearTimeout(reconnectTimeoutId);
          reconnectTimeoutId = undefined;
        }
        abortSignal?.removeEventListener('abort', onAbort);
        watchController?.abort();
      };

      const succeed = (result: JobWatchResult) => {
        if (settled) {
          return;
        }
        settled = true;
        cleanup();
        resolve(result);
      };

      const fail = (err: unknown) => {
        if (settled) {
          return;
        }
        settled = true;
        cleanup();
        reject(err);
      };

      const timeoutId = setTimeout(() => {
        fail(new GkeJobTimeoutError(jobName, this.timeoutSeconds));
      }, this.timeoutSeconds * 1000);

      abortSignal?.addEventListener('abort', onAbort, {once: true});

      const watch = new clients.Watch(clients.kubeConfig);
      const watchPath = `/apis/batch/v1/namespaces/${this.namespace}/jobs`;

      const startWatch = () => {
        if (settled) {
          return;
        }
        const remainingMs = deadlineMs - Date.now();
        if (remainingMs <= 0) {
          fail(new GkeJobTimeoutError(jobName, this.timeoutSeconds));
          return;
        }

        let currentStreamEnded = false;

        void watch
          .watch(
            watchPath,
            {
              fieldSelector: `metadata.name=${jobName}`,
              timeoutSeconds: Math.max(1, Math.ceil(remainingMs / 1000)),
            },
            (phase: string, apiObj: unknown) => {
              if (settled) {
                return;
              }
              if (phase === 'ERROR') {
                fail(apiObj);
                return;
              }
              if (isWatchedJob(apiObj)) {
                const status = apiObj.status;
                if (typeof status === 'object' && status !== null) {
                  if (
                    typeof status.succeeded === 'number' &&
                    status.succeeded > 0
                  ) {
                    succeed({outcome: 'succeeded'});
                    return;
                  }
                  if (typeof status.failed === 'number' && status.failed > 0) {
                    succeed({
                      outcome: 'failed',
                      jobFailureStatus: formatJobFailureStatus(apiObj),
                    });
                    return;
                  }
                }
              }
              if (phase === 'DELETED') {
                fail(
                  new Error(`Job '${jobName}' was deleted before completing.`),
                );
              }
            },
            (err: unknown) => {
              if (settled || currentStreamEnded) {
                return;
              }
              currentStreamEnded = true;
              if (err !== null && err !== undefined) {
                fail(err);
                return;
              }
              const leftMs = deadlineMs - Date.now();
              if (leftMs <= 0) {
                fail(new GkeJobTimeoutError(jobName, this.timeoutSeconds));
                return;
              }
              logger.debug(
                `Watch stream for Job '${jobName}' closed early; reconnecting.`,
              );
              reconnectTimeoutId = setTimeout(
                () => {
                  reconnectTimeoutId = undefined;
                  startWatch();
                },
                Math.min(WATCH_RECONNECT_DELAY_MS, leftMs),
              );
            },
          )
          .then(
            (controller) => {
              if (settled || currentStreamEnded) {
                controller.abort();
                return;
              }
              watchController = controller;
            },
            (err: unknown) => {
              fail(err);
            },
          );
      };

      startWatch();
    });
  }

  private async buildJobFailedStderr(
    clients: KubernetesClients,
    jobName: string,
    jobFailureStatus: string | undefined,
    abortSignal?: AbortSignal,
  ): Promise<string> {
    let podInfo: PodLogsAndStatus;
    try {
      podInfo = await this.fetchPodLogsAndStatus(clients, jobName, abortSignal);
    } catch (logErr: unknown) {
      if (isInvocationCancellation(logErr, abortSignal)) {
        throw logErr;
      }
      podInfo = {logError: formatUnexpectedError(logErr)};
    }

    const statusDetails = podInfo.podStatus ?? jobFailureStatus;
    const hasLogs =
      podInfo.logs !== undefined && podInfo.logs.trim().length > 0;

    if (hasLogs) {
      return `Job failed. Logs:\n${podInfo.logs}`;
    }

    const parts = ['Job failed.'];
    if (statusDetails) {
      parts.push(`Status: ${statusDetails}`);
    }
    if (podInfo.logError) {
      parts.push(`Log retrieval error: ${podInfo.logError}`);
    } else if (!statusDetails) {
      parts.push('No pod logs or status details were available.');
    }
    return parts.join('\n');
  }

  private async getPodLogs(
    clients: KubernetesClients,
    jobName: string,
    abortSignal?: AbortSignal,
  ): Promise<string> {
    const podInfo = await this.fetchPodLogsAndStatus(
      clients,
      jobName,
      abortSignal,
    );
    if (podInfo.logError !== undefined) {
      throw new Error(podInfo.logError);
    }
    return podInfo.logs ?? '';
  }

  private async fetchPodLogsAndStatus(
    clients: KubernetesClients,
    jobName: string,
    abortSignal?: AbortSignal,
  ): Promise<PodLogsAndStatus> {
    let podStatus: string | undefined;
    try {
      const pods = await clients.coreV1.listNamespacedPod({
        namespace: this.namespace,
        labelSelector: `job-name=${jobName}`,
        limit: 1,
      });
      if (abortSignal?.aborted) {
        throw createAbortReason(abortSignal);
      }
      const pod = pods.items[0];
      podStatus = formatPodFailureStatus(pod);
      const podName = pod?.metadata?.name;
      if (!podName) {
        return {
          logError: `Could not find Pod for Job '${jobName}' to retrieve logs.`,
          podStatus,
        };
      }
      const logs = await clients.coreV1.readNamespacedPodLog({
        name: podName,
        namespace: this.namespace,
        container: CODE_CONTAINER_NAME,
      });
      if (abortSignal?.aborted) {
        throw createAbortReason(abortSignal);
      }
      return {logs, podStatus};
    } catch (err: unknown) {
      if (isInvocationCancellation(err, abortSignal)) {
        throw err;
      }
      if (abortSignal?.aborted) {
        throw createAbortReason(abortSignal);
      }
      if (isKubernetesApiError(err)) {
        return {
          logError: `API error retrieving logs for job '${jobName}': ${extractKubernetesApiErrorReason(err)}`,
          podStatus,
        };
      }
      return {
        logError: formatUnexpectedError(err),
        podStatus,
      };
    }
  }
}
