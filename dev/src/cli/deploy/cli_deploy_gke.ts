/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {InputValidationError, LogLevel, validatePathSegment} from '@google/adk';
import {
  assertSafeGcpLocation,
  assertSafeGcpProjectId,
} from '@google/adk/internal';
import {createHash} from 'node:crypto';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';

import {
  A2A_AUTH_TOKEN_ENV_VAR,
  AUTH_TOKEN_ENV_VAR,
} from '../../server/adk_api_server.js';
import {AgentLoader} from '../../utils/agent_loader.js';
import {
  createTempDir,
  isFile,
  isFolderExists,
  saveToFile,
} from '../../utils/file_utils.js';
import {AdkLogger} from '../../utils/logger.js';
import {version} from '../../version.js';
import {
  assertSafeDockerfileToken,
  assertSafeNpmVersion,
  assertSafeTempFolder,
  assertValidDeployAuthToken,
  type BaseDeployOptions,
  copyAgentFiles,
  createDockerFileContent,
  createPackageJson,
  resolveDefaultFromGcloudConfig,
  spawnAsync,
  warnIfWithUi,
} from './deploy_utils.js';

/**
 * Supported Kubernetes `Service` types for GKE agent deployments.
 */
export const GKE_SERVICE_TYPES = [
  'ClusterIP',
  'NodePort',
  'LoadBalancer',
] as const;

/**
 * Kubernetes `Service` type accepted by {@link deployToGke} and
 * {@link createGkeDeploymentManifest}.
 */
export type GkeServiceType = (typeof GKE_SERVICE_TYPES)[number];

/**
 * Options for {@link createGkeDeploymentManifest}.
 */
export interface CreateGkeDeploymentManifestOptions {
  readonly serviceName: string;
  readonly imageName: string;
  readonly port: number;
  readonly project: string;
  readonly region?: string;
  readonly adkVersion?: string;
  readonly serviceType?: GkeServiceType;
  /**
   * Shared bearer token for the HTTP API surface, emitted in a Kubernetes Secret.
   * When rotating a token without changing `imageName`, run
   * `kubectl rollout restart deployment/<serviceName>` so Pods reload it.
   */
  readonly authToken?: string;
  /**
   * Shared bearer token for the A2A surface, emitted in a Kubernetes Secret.
   * When rotating a token without changing `imageName`, run
   * `kubectl rollout restart deployment/<serviceName>` so Pods reload it.
   */
  readonly a2aAuthToken?: string;
  /**
   * Name of an existing Kubernetes Secret providing `ADK_AUTH_TOKEN`. After
   * updating the Secret in place, run
   * `kubectl rollout restart deployment/<serviceName>` so Pods reload it.
   */
  readonly authTokenSecretName?: string;
  /** Whether the container runs the ADK Web UI instead of the API server. */
  readonly withUi?: boolean;
}

/**
 * Options for {@link deployToGke}.
 */
export interface DeployToGkeOptions extends BaseDeployOptions {
  clusterName: string;
  serviceName: string;
  serviceType?: GkeServiceType;
  /** Shared bearer token for the HTTP API surface, stored in a Kubernetes Secret. */
  authToken?: string;
  /** Shared bearer token for the A2A surface, stored in a Kubernetes Secret. */
  a2aAuthToken?: string;
  /** Name of an existing Kubernetes Secret providing `ADK_AUTH_TOKEN`. */
  authTokenSecretName?: string;
}

const GKE_SERVICE_PORT = 80;
const K8S_MAX_LABEL_VALUE_LENGTH = 63;
const K8S_MAX_DNS_SUBDOMAIN_LENGTH = 253;
const K8S_DNS_LABEL_RE = /^[a-z0-9]([-a-z0-9]{0,61}[a-z0-9])?$/;
const K8S_DNS_SUBDOMAIN_RE =
  /^[a-z0-9]([-a-z0-9]*[a-z0-9])?(\.[a-z0-9]([-a-z0-9]*[a-z0-9])?)*$/;
const SAFE_CLUSTER_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/;
const SAFE_IMAGE_NAME_RE = /^[A-Za-z0-9_./:-]{1,256}$/;
const K8S_SECRET_HASH_LENGTH = 8;
const K8S_MAX_SECRET_SUFFIX_LENGTH =
  K8S_MAX_LABEL_VALUE_LENGTH - K8S_SECRET_HASH_LENGTH;
const K8S_SECRET_SUFFIX_RE = /^-[a-z0-9]([-a-z0-9]*[a-z0-9])?$/;
const K8S_SECRET_MANIFEST_MODE = 0o600;
const K8S_TEMP_DIR_MODE = 0o700;
const K8S_STARTUP_PROBE_PERIOD_SECONDS = 5;
const K8S_STARTUP_PROBE_FAILURE_THRESHOLD = 24;

function assertValidGkeProjectId(project: string): void {
  assertSafeGcpProjectId(project, 'project');
  if (project.includes(':')) {
    throw new InputValidationError(
      `Invalid project ${JSON.stringify(project)}: colon-scoped project IDs are not supported in generated container image references or Dockerfiles.`,
    );
  }
}

function assertValidClusterName(
  clusterName: string | undefined,
): asserts clusterName is string {
  const normalized = clusterName ?? '';
  if (!SAFE_CLUSTER_NAME_RE.test(normalized)) {
    throw new Error(
      `Invalid clusterName ${JSON.stringify(normalized)}: must be a non-empty cluster identifier matching ${SAFE_CLUSTER_NAME_RE}.`,
    );
  }
}

function assertValidK8sServiceName(serviceName: string): void {
  if (!K8S_DNS_LABEL_RE.test(serviceName)) {
    throw new Error(
      `Invalid serviceName ${JSON.stringify(serviceName)}: must be a valid RFC 1123 DNS label matching ${K8S_DNS_LABEL_RE}.`,
    );
  }
}

function assertValidPort(port: number): void {
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(
      `Invalid port ${JSON.stringify(port)}: must be an integer between 1 and 65535.`,
    );
  }
}

function isGkeServiceType(value: string): value is GkeServiceType {
  return (GKE_SERVICE_TYPES as readonly string[]).includes(value);
}

function assertValidServiceType(
  serviceType: string,
): asserts serviceType is GkeServiceType {
  if (!isGkeServiceType(serviceType)) {
    throw new Error(
      `Invalid serviceType ${JSON.stringify(serviceType)}: must be one of ${GKE_SERVICE_TYPES.join(', ')}.`,
    );
  }
}

function assertSafeImageName(imageName: string): void {
  if (!SAFE_IMAGE_NAME_RE.test(imageName)) {
    throw new Error(
      `Invalid imageName ${JSON.stringify(imageName)}: must match ${SAFE_IMAGE_NAME_RE}.`,
    );
  }
}

function formatImageTimestamp(date: Date): string {
  const pad = (n: number) => String(n).padStart(2, '0');
  return (
    `${date.getUTCFullYear()}` +
    `${pad(date.getUTCMonth() + 1)}` +
    `${pad(date.getUTCDate())}-` +
    `${pad(date.getUTCHours())}` +
    `${pad(date.getUTCMinutes())}` +
    `${pad(date.getUTCSeconds())}`
  );
}

/**
 * Normalizes an npm version, range, or dist-tag into a valid Kubernetes label
 * value (`<= 63` characters with alphanumeric endpoints), or `''` when no
 * alphanumeric characters remain.
 */
function sanitizeK8sVersionLabel(adkVersion: string): string {
  return adkVersion
    .replace(/^[~^]+/, '')
    .replace(/[^A-Za-z0-9_.-]/g, '_')
    .slice(0, K8S_MAX_LABEL_VALUE_LENGTH)
    .replace(/^[-_.]+|[-_.]+$/g, '');
}

/**
 * Builds a deterministic Kubernetes Secret name within the 63-character
 * RFC 1123 DNS label limit.
 */
export function buildK8sSecretName(
  serviceName: string,
  suffix = '-auth',
): string {
  assertValidK8sServiceName(serviceName);
  if (
    suffix.length > K8S_MAX_SECRET_SUFFIX_LENGTH ||
    !K8S_SECRET_SUFFIX_RE.test(suffix)
  ) {
    throw new Error(
      `Invalid secret suffix ${JSON.stringify(suffix)}: must match ${K8S_SECRET_SUFFIX_RE} and be at most ${K8S_MAX_SECRET_SUFFIX_LENGTH} characters.`,
    );
  }
  const directName = `${serviceName}${suffix}`;
  if (directName.length <= K8S_MAX_LABEL_VALUE_LENGTH) {
    return directName;
  }
  const hash = createHash('sha256')
    .update(serviceName)
    .digest('hex')
    .slice(0, K8S_SECRET_HASH_LENGTH);
  const maxPrefixLength =
    K8S_MAX_LABEL_VALUE_LENGTH - suffix.length - 1 - hash.length;
  const prefix = serviceName
    .slice(0, Math.max(0, maxPrefixLength))
    .replace(/-+$/, '');
  return prefix.length > 0 ? `${prefix}${suffix}-${hash}` : `${hash}${suffix}`;
}

function validateGkeAuthOptions(options: {
  readonly authToken?: string;
  readonly a2aAuthToken?: string;
  readonly authTokenSecretName?: string;
}): void {
  if (
    options.authToken !== undefined &&
    options.authTokenSecretName !== undefined
  ) {
    throw new Error(
      'Cannot specify both --auth_token and --auth_token_secret_name. Choose one authentication configuration.',
    );
  }
  if (options.authToken !== undefined) {
    assertValidDeployAuthToken(options.authToken, '--auth_token');
  }
  if (options.a2aAuthToken !== undefined) {
    assertValidDeployAuthToken(options.a2aAuthToken, '--a2a_auth_token');
  }
  if (options.authTokenSecretName !== undefined) {
    const secretName = options.authTokenSecretName;
    if (
      secretName.length === 0 ||
      secretName.length > K8S_MAX_DNS_SUBDOMAIN_LENGTH ||
      !K8S_DNS_SUBDOMAIN_RE.test(secretName)
    ) {
      throw new Error(
        `Invalid authTokenSecretName ${JSON.stringify(secretName)}: must be a valid Kubernetes RFC 1123 DNS subdomain.`,
      );
    }
  }
}

function formatSecretKeyRefEnv(envVarName: string, secretName: string): string {
  return (
    `        - name: ${envVarName}\n` +
    `          valueFrom:\n` +
    `            secretKeyRef:\n` +
    `              name: ${JSON.stringify(secretName)}\n` +
    `              key: ${envVarName}`
  );
}

/**
 * Generates a Kubernetes `Deployment` and `Service` YAML manifest for GKE
 * (and an `Opaque` `Secret` document when inline auth tokens are provided).
 *
 * No token-derived digest annotation is written into `Deployment` metadata so
 * principals with `deployments/get` but not `secrets/get` cannot offline-test
 * candidate tokens. `deployToGke` rolls Pods via a timestamped image tag on
 * each deploy; callers re-applying this manifest with an unchanged `imageName`
 * after rotating a token must run
 * `kubectl rollout restart deployment/<serviceName>`.
 */
export function createGkeDeploymentManifest(
  options: CreateGkeDeploymentManifestOptions,
): string {
  assertValidK8sServiceName(options.serviceName);
  assertValidPort(options.port);
  assertValidGkeProjectId(options.project);
  if (options.region !== undefined && options.region !== '') {
    assertSafeGcpLocation(options.region, 'region');
  }
  const adkVersion = options.adkVersion ?? version;
  assertSafeNpmVersion(adkVersion);
  const sanitizedVersion = sanitizeK8sVersionLabel(adkVersion);
  const serviceType = options.serviceType ?? 'ClusterIP';
  assertValidServiceType(serviceType);
  assertSafeImageName(options.imageName);
  validateGkeAuthOptions(options);

  const deploymentLabels = [
    '    app.kubernetes.io/name: "adk-agent"',
    ...(sanitizedVersion
      ? [`    app.kubernetes.io/version: ${JSON.stringify(sanitizedVersion)}`]
      : []),
    `    app.kubernetes.io/instance: ${JSON.stringify(options.serviceName)}`,
    '    app.kubernetes.io/managed-by: "adk-cli"',
  ];
  const podTemplateLabels = [
    `        app: ${JSON.stringify(options.serviceName)}`,
    '        app.kubernetes.io/name: "adk-agent"',
    ...(sanitizedVersion
      ? [
          `        app.kubernetes.io/version: ${JSON.stringify(sanitizedVersion)}`,
        ]
      : []),
    `        app.kubernetes.io/instance: ${JSON.stringify(options.serviceName)}`,
    '        app.kubernetes.io/managed-by: "adk-cli"',
  ];

  const envEntries = [
    '        - name: GOOGLE_GENAI_USE_ENTERPRISE\n          value: "1"',
    `        - name: GOOGLE_CLOUD_PROJECT\n          value: ${JSON.stringify(options.project)}`,
  ];
  if (options.region) {
    envEntries.push(
      `        - name: GOOGLE_CLOUD_LOCATION\n          value: ${JSON.stringify(options.region)}`,
    );
  }

  let generatedSecretName: string | undefined;
  const secretDataEntries: Array<[string, string]> = [];

  if (options.authToken !== undefined) {
    generatedSecretName = buildK8sSecretName(options.serviceName, '-auth');
    secretDataEntries.push([
      AUTH_TOKEN_ENV_VAR,
      Buffer.from(options.authToken.trim(), 'utf-8').toString('base64'),
    ]);
    envEntries.push(
      formatSecretKeyRefEnv(AUTH_TOKEN_ENV_VAR, generatedSecretName),
    );
    if (options.a2aAuthToken !== undefined) {
      secretDataEntries.push([
        A2A_AUTH_TOKEN_ENV_VAR,
        Buffer.from(options.a2aAuthToken.trim(), 'utf-8').toString('base64'),
      ]);
      envEntries.push(
        formatSecretKeyRefEnv(A2A_AUTH_TOKEN_ENV_VAR, generatedSecretName),
      );
    }
  } else if (options.authTokenSecretName !== undefined) {
    envEntries.push(
      formatSecretKeyRefEnv(AUTH_TOKEN_ENV_VAR, options.authTokenSecretName),
    );
    if (options.a2aAuthToken !== undefined) {
      // Use a distinct -auth-a2a suffix (ending in -a2a rather than -auth) so
      // service "foo" cannot collide with a sibling service "foo-a2a".
      const a2aSecretName = buildK8sSecretName(
        options.serviceName,
        '-auth-a2a',
      );
      if (a2aSecretName === options.authTokenSecretName) {
        throw new Error(
          `Generated A2A auth Secret name ${JSON.stringify(a2aSecretName)} collides with authTokenSecretName.`,
        );
      }
      generatedSecretName = a2aSecretName;
      secretDataEntries.push([
        A2A_AUTH_TOKEN_ENV_VAR,
        Buffer.from(options.a2aAuthToken.trim(), 'utf-8').toString('base64'),
      ]);
      envEntries.push(
        formatSecretKeyRefEnv(A2A_AUTH_TOKEN_ENV_VAR, generatedSecretName),
      );
    }
  } else if (options.a2aAuthToken !== undefined) {
    generatedSecretName = buildK8sSecretName(options.serviceName, '-auth');
    secretDataEntries.push([
      A2A_AUTH_TOKEN_ENV_VAR,
      Buffer.from(options.a2aAuthToken.trim(), 'utf-8').toString('base64'),
    ]);
    envEntries.push(
      formatSecretKeyRefEnv(A2A_AUTH_TOKEN_ENV_VAR, generatedSecretName),
    );
  }

  let secretDocumentPrefix = '';
  if (generatedSecretName !== undefined && secretDataEntries.length > 0) {
    const sortedSecretEntries = [...secretDataEntries].sort(([a], [b]) =>
      a < b ? -1 : a > b ? 1 : 0,
    );
    const secretDataLines = sortedSecretEntries.map(
      ([key, value]) => `  ${key}: ${JSON.stringify(value)}`,
    );
    secretDocumentPrefix = `apiVersion: v1
kind: Secret
metadata:
  name: ${JSON.stringify(generatedSecretName)}
  labels:
${deploymentLabels.join('\n')}
type: Opaque
data:
${secretDataLines.join('\n')}
---
`;
  }

  // Emit /health probes for API-server deployments; development Web UI
  // deployments (--with_ui) intentionally omit them. startupProbe gives slow
  // cold starts (npx resolution, agent module loading, telemetry/A2A setup)
  // up to 120s before livenessProbe can restart the container.
  const healthProbesBlock =
    options.withUi === true
      ? ''
      : `\n        startupProbe:
          httpGet:
            path: /health
            port: ${options.port}
          periodSeconds: ${K8S_STARTUP_PROBE_PERIOD_SECONDS}
          failureThreshold: ${K8S_STARTUP_PROBE_FAILURE_THRESHOLD}
        readinessProbe:
          httpGet:
            path: /health
            port: ${options.port}
        livenessProbe:
          httpGet:
            path: /health
            port: ${options.port}`;

  // Intentionally omit any token-derived hash annotation from Pod template
  // metadata to preserve the deployments/get vs secrets/get RBAC boundary.
  return `${secretDocumentPrefix}apiVersion: apps/v1
kind: Deployment
metadata:
  name: ${JSON.stringify(options.serviceName)}
  labels:
${deploymentLabels.join('\n')}
spec:
  replicas: 1
  selector:
    matchLabels:
      app: ${JSON.stringify(options.serviceName)}
  template:
    metadata:
      labels:
${podTemplateLabels.join('\n')}
    spec:
      containers:
      - name: ${JSON.stringify(options.serviceName)}
        image: ${JSON.stringify(options.imageName)}
        ports:
        - containerPort: ${options.port}
        env:
${envEntries.join('\n')}${healthProbesBlock}
---
apiVersion: v1
kind: Service
metadata:
  name: ${JSON.stringify(options.serviceName)}
spec:
  type: ${JSON.stringify(serviceType)}
  selector:
    app: ${JSON.stringify(options.serviceName)}
  ports:
  - port: ${GKE_SERVICE_PORT}
    targetPort: ${options.port}
`;
}

/**
 * Stages bundled agent sources, builds a container image via Cloud Build, and
 * applies a Kubernetes Deployment and Service to a GKE cluster.
 */
export async function deployToGke(options: DeployToGkeOptions): Promise<void> {
  const logger = new AdkLogger({
    label: 'ADK GKE Deploy',
    colorize: {all: true},
  });
  if (options.logLevel?.toLowerCase() === 'debug') {
    logger.setLogLevel(LogLevel.DEBUG);
  }

  validateGkeAuthOptions(options);
  const hasApiAuth =
    options.authToken !== undefined ||
    options.authTokenSecretName !== undefined;

  assertValidClusterName(options.clusterName);
  assertValidK8sServiceName(options.serviceName);
  const serviceType = options.serviceType ?? 'ClusterIP';
  assertValidServiceType(serviceType);
  assertValidPort(options.port);

  const region = options.region || undefined;
  if (region !== undefined) {
    assertSafeGcpLocation(region, 'region');
  }

  let project: string;
  if (options.project) {
    assertValidGkeProjectId(options.project);
    project = options.project;
  } else {
    const resolvedProject = await resolveDefaultFromGcloudConfig('project');
    if (!resolvedProject || resolvedProject === '(unset)') {
      throw new Error(
        'Project is not specified and default value for "project" is not set in gcloud config. Please specify project with --project option or set default value running "gcloud config set project YOUR_PROJECT".',
      );
    }
    assertValidGkeProjectId(resolvedProject);
    project = resolvedProject;
    logger.info(
      `--project option is not provided, using default project from gcloud config: ${project}`,
    );
  }

  const normalizedAgentPath =
    options.agentPath.replace(/[\\/]+$/, '') || options.agentPath;
  const isFileProvided = await isFile(normalizedAgentPath);
  const agentDir = isFileProvided
    ? path.dirname(normalizedAgentPath)
    : normalizedAgentPath;
  const appName =
    options.appName ||
    (isFileProvided
      ? path.parse(normalizedAgentPath).name
      : path.basename(normalizedAgentPath));
  validatePathSegment(appName, 'appName');
  assertSafeDockerfileToken(appName, 'appName');

  const adkVersion = options.adkVersion ?? version;
  assertSafeNpmVersion(adkVersion);

  const dockerfileContent = createDockerFileContent({
    appName,
    project,
    region,
    port: options.port,
    withUi: options.withUi,
    logLevel: options.logLevel,
    allowOrigins: options.allowOrigins,
    sessionServiceUri: options.sessionServiceUri,
    artifactServiceUri: options.artifactServiceUri,
    memoryServiceUri: options.memoryServiceUri,
    otelToCloud: options.otelToCloud,
    a2a: options.a2a,
    agentFileLoadOptions: options.agentFileLoadOptions,
    adkVersion,
    enableDevRoutes: options.enableDevRoutes,
  });

  const imageTag = formatImageTimestamp(new Date());
  const imageName = `gcr.io/${project}/${options.serviceName}:${imageTag}`;
  const deploymentManifest = createGkeDeploymentManifest({
    serviceName: options.serviceName,
    imageName,
    port: options.port,
    project,
    region,
    adkVersion,
    serviceType,
    authToken: options.authToken,
    a2aAuthToken: options.a2aAuthToken,
    authTokenSecretName: options.authTokenSecretName,
    withUi: options.withUi,
  });

  warnIfWithUi(options.withUi, (msg) => logger.warn(msg));
  if (!hasApiAuth && serviceType !== 'ClusterIP') {
    logger.warn(
      `SECURITY WARNING: deploying GKE Service with type ${serviceType} WITHOUT API authentication configured, so any caller that can reach the service can invoke the agent. Pass --auth_token or --auth_token_secret_name to require a bearer credential.`,
    );
  }
  if (
    options.a2a &&
    !options.a2aAuthToken &&
    !options.authToken &&
    !options.authTokenSecretName
  ) {
    logger.warn(
      'SECURITY WARNING: deploying the A2A surface WITHOUT authentication, ' +
        'so any caller that can reach the service can invoke the agent and ' +
        'its tools.',
    );
  }

  const validatedTempFolder =
    options.tempFolder !== undefined
      ? await assertSafeTempFolder({
          tempFolder: options.tempFolder,
          agentDir,
          agentPath: normalizedAgentPath,
        })
      : undefined;

  logger.info('Starting deployment to GKE...');

  const agentLoader = new AgentLoader(
    normalizedAgentPath,
    options.agentFileLoadOptions,
  );
  const tempFolder =
    validatedTempFolder ?? (await createTempDir('gke_deploy_src'));

  if (validatedTempFolder !== undefined && (await isFolderExists(tempFolder))) {
    logger.debug('Cleaning up existing temporary files...');
    await fs.rm(tempFolder, {recursive: true, force: true});
  }

  try {
    await fs.mkdir(tempFolder, {recursive: true, mode: K8S_TEMP_DIR_MODE});
    await fs.chmod(tempFolder, K8S_TEMP_DIR_MODE);

    logger.debug('Copying agent source files...');
    await copyAgentFiles(agentLoader, path.join(tempFolder, 'agents', appName));

    logger.debug('Creating package.json...');
    await createPackageJson(agentDir, tempFolder);

    logger.debug('Creating Dockerfile...');
    await saveToFile(path.join(tempFolder, 'Dockerfile'), dockerfileContent);

    logger.debug(`Building container image ${imageName} with Cloud Build...`);
    await spawnAsync(
      'gcloud',
      [
        'builds',
        'submit',
        '--tag',
        imageName,
        '--project',
        project,
        '--verbosity',
        options.logLevel.toLowerCase(),
        tempFolder,
      ],
      {stdio: 'inherit'},
    );

    const deploymentYamlPath = path.join(tempFolder, 'deployment.yaml');
    logger.debug(`Writing Kubernetes manifest to ${deploymentYamlPath}...`);
    await saveToFile(deploymentYamlPath, deploymentManifest, {
      mode: K8S_SECRET_MANIFEST_MODE,
    });

    logger.debug('Fetching GKE cluster credentials...');
    await spawnAsync(
      'gcloud',
      [
        'container',
        'clusters',
        'get-credentials',
        options.clusterName,
        ...(region ? ['--region', region] : []),
        '--project',
        project,
      ],
      {stdio: 'inherit'},
    );

    logger.debug('Applying Kubernetes manifest...');
    await spawnAsync('kubectl', ['apply', '-f', deploymentYamlPath], {
      stdio: 'inherit',
    });

    logger.info('Deployment to GKE finished successfully.');
    if (hasApiAuth || options.a2aAuthToken !== undefined) {
      logger.info(
        `To apply future Secret rotations without rebuilding the image, run:\n` +
          `  kubectl rollout restart deployment/${options.serviceName}`,
      );
    }
    if (serviceType === 'ClusterIP') {
      logger.info(
        `The service is only reachable from within the cluster. To access it locally, run:\n` +
          `  kubectl port-forward svc/${options.serviceName} ${options.port}:${GKE_SERVICE_PORT}\n` +
          `To expose the service externally, add a Gateway or re-deploy with --service_type=LoadBalancer.`,
      );
    }
  } finally {
    logger.debug('Cleaning up temporary files...');
    await Promise.allSettled([
      fs.rm(tempFolder, {recursive: true, force: true}),
      agentLoader.disposeAll(),
    ]);
  }
}
