/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */
import * as fs from 'node:fs/promises';
import * as path from 'node:path';

import {Client} from '@google-cloud/vertexai';
import {
  assertSafeGcpLocation,
  assertSafeGcpProjectId,
  assertSafeGcpResourceId,
  InputValidationError,
  parseReasoningEngineResourceName,
  validateGcpResourcePath,
  validatePathSegment,
} from '@google/adk';
import dotenv from 'dotenv';

import {
  A2A_AUTH_TOKEN_ENV_VAR,
  AUTH_TOKEN_ENV_VAR,
} from '../../server/adk_api_server.js';
import {AgentLoader} from '../../utils/agent_loader.js';
import {createTempDir, isFile, isFolderExists} from '../../utils/file_utils.js';
import {
  assertSafeDockerfileToken,
  assertValidDeployAuthToken,
  BaseDeployOptions,
  copyAgentFiles,
  createDockerFile,
  createPackageJson,
  resolveDefaultFromGcloudConfig,
  spawnAsync,
  warnIfWithUi,
} from './deploy_utils.js';

const DEFAULT_MAX_ATTEMPTS = 30;
const AGENT_FRAMEWORK = 'google-adk';

// Platform-managed variables injected by the Agent Engine runtime at container
// startup. Forwarding them from a local .env or deploy config would overwrite
// the runtime's own resource identity, location, or revision metadata.
const PLATFORM_INJECTED_ENV_VARS = new Set([
  'GOOGLE_CLOUD_AGENT_ENGINE_ID',
  'GOOGLE_CLOUD_AGENT_ENGINE_LOCATION',
  'GOOGLE_CLOUD_AGENT_ENGINE_REVISION_ID',
  'GOOGLE_CLOUD_PROJECT',
  'GOOGLE_CLOUD_LOCATION',
  'K_REVISION',
]);

export interface DeployToAgentEngineOptions extends BaseDeployOptions {
  displayName?: string;
  description?: string;
  stagingBucket?: string;
  repository?: string;
  agentEngineId?: string;
  minInstances?: number;
  maxInstances?: number;
  /**
   * Environment variables to set on the deployed container. They are merged
   * over the variables read from the agent directory's `.env` file.
   */
  env?: DeploymentEnv;
}

/** Environment variables as a list of entries or as a name-to-value map. */
export type DeploymentEnv =
  Array<{name: string; value: string}> | Record<string, string>;

const ENABLE_TELEMETRY_ENV_VAR = 'GOOGLE_CLOUD_AGENT_ENGINE_ENABLE_TELEMETRY';
const CAPTURE_MESSAGE_CONTENT_ENV_VAR = 'ADK_CAPTURE_MESSAGE_CONTENT_IN_SPANS';
const NUMERIC_REASONING_ENGINE_ID_RE = /^\d+$/;
const MAX_ARTIFACT_REGISTRY_REPO_LENGTH = 63;
const MAX_GCS_BUCKET_LABEL_LENGTH = 63;
const GCS_BUCKET_NAME_RE = /^[a-z0-9][a-z0-9._-]{1,220}[a-z0-9]$/;

/**
 * Validates a Google Cloud Storage bucket name (without a `gs://` prefix).
 *
 * @throws {InputValidationError} If `value` is not a valid GCS bucket name.
 */
function assertSafeGcsBucketName(value: unknown, label: string): string {
  if (typeof value !== 'string' || value.length === 0) {
    throw new InputValidationError(`${label} must be a non-empty string.`);
  }
  if (
    value.includes('..') ||
    !GCS_BUCKET_NAME_RE.test(value) ||
    value.split('.').some((part) => part.length > MAX_GCS_BUCKET_LABEL_LENGTH)
  ) {
    throw new InputValidationError(
      `Invalid ${label}: must be a valid GCS bucket name without '/' or '..'.`,
    );
  }
  return value;
}

interface ResolveReasoningEngineNameParams {
  agentEngineId: string;
  project: string;
  region: string;
}

/**
 * Validates `agentEngineId` as either a numeric ID or a full Vertex AI
 * Reasoning Engine resource name, and returns the canonical resource name.
 */
function resolveReasoningEngineName({
  agentEngineId,
  project,
  region,
}: ResolveReasoningEngineNameParams): string {
  if (typeof agentEngineId !== 'string' || agentEngineId.length === 0) {
    throw new InputValidationError('agentEngineId must be a non-empty string.');
  }
  if (agentEngineId.includes('/')) {
    const {projectId, location, reasoningEngineId} =
      parseReasoningEngineResourceName(agentEngineId);
    return `projects/${projectId}/locations/${location}/reasoningEngines/${reasoningEngineId}`;
  }
  if (!NUMERIC_REASONING_ENGINE_ID_RE.test(agentEngineId)) {
    throw new InputValidationError(
      'agentEngineId must be a numeric ID or a valid Reasoning Engine resource name.',
    );
  }
  return `projects/${project}/locations/${region}/reasoningEngines/${agentEngineId}`;
}

async function readAgentDotenv(
  envFilePath: string,
): Promise<Record<string, string>> {
  try {
    const content = await fs.readFile(envFilePath, 'utf-8');
    console.info(`Reading environment variables from ${envFilePath}`);
    const parsed = dotenv.parse(content);
    const result: Record<string, string> = Object.create(null);
    for (const [key, value] of Object.entries(parsed)) {
      result[key] = value;
    }
    return result;
  } catch (e: unknown) {
    if ((e as {code?: string}).code === 'ENOENT') {
      return Object.create(null);
    }
    throw e;
  }
}

function normalizeEnvMap(env?: DeploymentEnv): Record<string, string> {
  const result: Record<string, string> = Object.create(null);
  if (!env) {
    return result;
  }
  if (Array.isArray(env)) {
    for (const entry of env) {
      result[entry.name] = entry.value;
    }
    return result;
  }
  for (const [key, value] of Object.entries(env)) {
    result[key] = value;
  }
  return result;
}

interface ResolveDeploymentEnvParams {
  /** Variables read from the agent directory's `.env` file. */
  dotenvVars: Record<string, string>;
  /** Variables passed by the caller. They take precedence over `.env`. */
  callerEnv?: DeploymentEnv;
  /** Whether `--otel_to_cloud` was explicitly passed. */
  otelToCloud: boolean;
  /** Path of the `.env` file, used in notices. */
  envFilePath: string;
}

interface ResolvedDeploymentEnv {
  /** Environment variables for the Reasoning Engine deployment spec. */
  env: Array<{name: string; value: string}>;
  /** Whether the server exports telemetry to Google Cloud. */
  otelToCloud: boolean;
}

/**
 * Resolves the deployment environment variables and the telemetry setting.
 *
 * If `otelToCloud` is true, sets `GOOGLE_CLOUD_AGENT_ENGINE_ENABLE_TELEMETRY`
 * to `true` and defaults `ADK_CAPTURE_MESSAGE_CONTENT_IN_SPANS` to `false`
 * unless it is already set. Otherwise, a value of `true` or `1` for
 * `GOOGLE_CLOUD_AGENT_ENGINE_ENABLE_TELEMETRY` turns telemetry on. Variables
 * that the Agent Engine runtime injects are dropped.
 *
 * Notices name variables only and never print their values.
 */
function resolveDeploymentEnv(
  params: ResolveDeploymentEnvParams,
): ResolvedDeploymentEnv {
  const envVars: Record<string, string> = Object.create(null);
  for (const [key, value] of Object.entries(params.dotenvVars)) {
    envVars[key] = value;
  }
  for (const [key, value] of Object.entries(
    normalizeEnvMap(params.callerEnv),
  )) {
    envVars[key] = value;
  }

  for (const name of Object.keys(envVars)) {
    if (PLATFORM_INJECTED_ENV_VARS.has(name)) {
      console.warn(
        `Ignoring ${name} in the deployment environment as the Agent Engine runtime sets it.`,
      );
      delete envVars[name];
    }
  }

  let otelToCloud = params.otelToCloud;
  if (otelToCloud) {
    if (ENABLE_TELEMETRY_ENV_VAR in params.dotenvVars) {
      console.warn(
        `Ignoring ${ENABLE_TELEMETRY_ENV_VAR} in .env as \`--otel_to_cloud\` was explicitly passed and takes precedence`,
      );
    }
    envVars[ENABLE_TELEMETRY_ENV_VAR] = 'true';
    if (!(CAPTURE_MESSAGE_CONTENT_ENV_VAR in envVars)) {
      envVars[CAPTURE_MESSAGE_CONTENT_ENV_VAR] = 'false';
    }
  } else if (['true', '1'].includes(envVars[ENABLE_TELEMETRY_ENV_VAR])) {
    otelToCloud = true;
    console.info(
      `\`--otel_to_cloud\` is set to true by ${ENABLE_TELEMETRY_ENV_VAR} in ${params.envFilePath}`,
    );
  }

  return {
    env: Object.entries(envVars).map(([name, value]) => ({name, value})),
    otelToCloud,
  };
}

export async function deployToAgentEngine(options: DeployToAgentEngineOptions) {
  const isFileProvided = await isFile(options.agentPath);
  const agentDir = isFileProvided
    ? path.dirname(options.agentPath)
    : options.agentPath;
  const derivedAppName = isFileProvided
    ? path.parse(options.agentPath).name
    : path.basename(options.agentPath);
  const appName = options.appName || derivedAppName;
  validatePathSegment(appName, 'appName');
  assertSafeDockerfileToken(appName, 'appName');

  if (options.project) {
    assertSafeGcpProjectId(options.project, 'project');
  }
  if (options.region) {
    assertSafeGcpLocation(options.region, 'region');
  }
  if (options.repository) {
    assertSafeGcpResourceId(options.repository, 'repository', {
      maxLength: MAX_ARTIFACT_REGISTRY_REPO_LENGTH,
    });
  }
  if (options.stagingBucket) {
    assertSafeGcsBucketName(options.stagingBucket, 'stagingBucket');
  }

  const displayName = options.displayName || appName;

  const envFilePath = path.join(agentDir, '.env');
  const dotenvVars = await readAgentDotenv(envFilePath);

  if ('GOOGLE_CLOUD_PROJECT' in dotenvVars) {
    const envProject = dotenvVars['GOOGLE_CLOUD_PROJECT'];
    delete dotenvVars['GOOGLE_CLOUD_PROJECT'];
    if (envProject) {
      if (options.project) {
        console.warn(
          'Ignoring GOOGLE_CLOUD_PROJECT in .env as `--project` was explicitly passed and takes precedence',
        );
      } else {
        options.project = envProject;
        console.info(
          `\`--project\` is set by GOOGLE_CLOUD_PROJECT in ${envFilePath}`,
        );
      }
    }
  }

  const project =
    options.project || (await resolveDefaultFromGcloudConfig('project'));
  if (!project || project === '(unset)') {
    throw new Error(
      'Project is not specified and default value for "project" is not set in gcloud config.',
    );
  }
  assertSafeGcpProjectId(project, 'project');
  if (!options.project) {
    options.project = project;
  }

  if ('GOOGLE_CLOUD_LOCATION' in dotenvVars) {
    const envLocation = dotenvVars['GOOGLE_CLOUD_LOCATION'];
    delete dotenvVars['GOOGLE_CLOUD_LOCATION'];
    if (envLocation) {
      if (options.region) {
        console.warn(
          'Ignoring GOOGLE_CLOUD_LOCATION in .env as `--region` was explicitly passed and takes precedence',
        );
      } else {
        options.region = envLocation;
        console.info(
          `\`--region\` is set by GOOGLE_CLOUD_LOCATION in ${envFilePath}`,
        );
      }
    }
  }

  const region =
    options.region || (await resolveDefaultFromGcloudConfig('run/region'));
  if (!region) {
    throw new Error(
      'Region is not specified and default value for "run/region" is not set in gcloud config.',
    );
  }
  assertSafeGcpLocation(region, 'region');
  if (!options.region) {
    options.region = region;
  }

  if (!options.repository) {
    throw new Error(
      `Artifact Registry repository is not specified.\n` +
        `Please create a Docker repository in Artifact Registry first and specify it using the --repository flag.\n` +
        `To create a repository, run:\n` +
        `  gcloud artifacts repositories create <repository-name> --repository-format=docker --location=${options.region} --project=${options.project}`,
    );
  }

  const reasoningEngineName =
    options.agentEngineId !== undefined
      ? resolveReasoningEngineName({
          agentEngineId: options.agentEngineId,
          project: options.project,
          region: options.region,
        })
      : undefined;
  const isUpdate = reasoningEngineName !== undefined;

  const {env, otelToCloud} = resolveDeploymentEnv({
    dotenvVars,
    callerEnv: options.env,
    otelToCloud: Boolean(options.otelToCloud),
    envFilePath,
  });

  // AdkApiServer passes any non-empty ADK_AUTH_TOKEN / ADK_A2A_AUTH_TOKEN env
  // value to bearerTokenAuthenticator at startup, so fail fast before building.
  const authTokenEntry = env.find((entry) => entry.name === AUTH_TOKEN_ENV_VAR);
  if (authTokenEntry && authTokenEntry.value !== '') {
    assertValidDeployAuthToken(authTokenEntry.value, AUTH_TOKEN_ENV_VAR);
  }
  const a2aAuthTokenEntry = env.find(
    (entry) => entry.name === A2A_AUTH_TOKEN_ENV_VAR,
  );
  if (a2aAuthTokenEntry && a2aAuthTokenEntry.value !== '') {
    assertValidDeployAuthToken(a2aAuthTokenEntry.value, A2A_AUTH_TOKEN_ENV_VAR);
  }

  const hasConfiguredAuthToken =
    authTokenEntry !== undefined && authTokenEntry.value !== '';
  if (hasConfiguredAuthToken && options.allowUnauthenticated === true) {
    throw new Error(
      `Cannot combine --allow_unauthenticated_api with ${AUTH_TOKEN_ENV_VAR}.`,
    );
  }

  const agentLoader = new AgentLoader(
    options.agentPath,
    options.agentFileLoadOptions,
  );

  warnIfWithUi(options.withUi);

  console.info('Starting deployment to Agent Engine...');

  const tempFolder =
    options.tempFolder ?? (await createTempDir('agent_engine_deploy_src'));

  if (options.tempFolder && (await isFolderExists(tempFolder))) {
    await fs.rm(tempFolder, {recursive: true, force: true});
  }

  try {
    await fs.mkdir(tempFolder, {recursive: true});

    console.info('Copying agent source files...');
    await copyAgentFiles(agentLoader, path.join(tempFolder, 'agents', appName));

    console.info('Creating package.json...');
    await createPackageJson(agentDir, tempFolder);

    console.info('Creating Dockerfile...');
    await createDockerFile(tempFolder, {
      appName,
      project: options.project,
      region: options.region,
      port: options.port,
      withUi: options.withUi,
      logLevel: options.logLevel,
      allowOrigins: options.allowOrigins,
      sessionServiceUri: options.sessionServiceUri,
      artifactServiceUri: options.artifactServiceUri,
      memoryServiceUri: options.memoryServiceUri,
      otelToCloud,
      a2a: options.a2a,
      agentFileLoadOptions: options.agentFileLoadOptions,
      adkVersion: options.adkVersion,
      allowUnauthenticated:
        !hasConfiguredAuthToken && (options.allowUnauthenticated ?? true),
      enableDevRoutes: options.enableDevRoutes,
    });

    const imageTag = `${options.region}-docker.pkg.dev/${options.project}/${options.repository}/agent-engine-${appName}:latest`;
    console.info(
      `Building and pushing container image to ${imageTag} using Cloud Builds...`,
    );
    const logBucket = options.stagingBucket
      ? `gs://${options.stagingBucket}/logs`
      : `gs://${options.project}_cloudbuild/logs`;

    await spawnAsync(
      'gcloud',
      [
        'builds',
        'submit',
        '--tag',
        imageTag,
        tempFolder,
        '--project',
        options.project,
        '--gcs-log-dir',
        logBucket,
        '--suppress-logs',
      ],
      {stdio: 'inherit'},
    );

    const client = new Client({
      project: options.project,
      location: options.region,
    });

    const config = {
      // On update, the display name is sent only when the caller sets it, so
      // a name chosen at create time is kept.
      ...(!isUpdate || options.displayName !== undefined ? {displayName} : {}),
      description: options.description,
      spec: {
        agentFramework: AGENT_FRAMEWORK,
        containerSpec: {
          imageUri: imageTag,
        },
        // On update, only the scaling fields the caller set are sent, so
        // values tuned outside the CLI are kept.
        deploymentSpec: isUpdate
          ? {
              ...(options.minInstances !== undefined
                ? {minInstances: options.minInstances}
                : {}),
              ...(options.maxInstances !== undefined
                ? {maxInstances: options.maxInstances}
                : {}),
              ...(env.length > 0 ? {env} : {}),
            }
          : {
              containerConcurrency: 9,
              minInstances: options.minInstances ?? 1,
              maxInstances: options.maxInstances ?? 10,
              resourceLimits: {
                cpu: '1',
                memory: '2Gi',
              },
              // Omitted when empty so a deployment without variables sends the
              // same request as before.
              ...(env.length > 0 ? {env} : {}),
            },
      },
    };

    let apiResponse;
    if (reasoningEngineName !== undefined) {
      console.info('Updating Reasoning Engine resource in Vertex AI...');
      // Without a mask the PATCH replaces the whole spec and drops fields the
      // server manages, such as the telemetry flag in deploymentSpec.env.
      // The display name, description and scaling fields go into the mask
      // only when the caller sets them, so values set outside the CLI survive
      // an update. The env list goes into the mask only when it is not empty.
      const updateMask = [
        ...(options.displayName !== undefined ? ['display_name'] : []),
        ...(options.description !== undefined ? ['description'] : []),
        'spec.agent_framework',
        'spec.container_spec',
        ...(options.minInstances !== undefined
          ? ['spec.deployment_spec.min_instances']
          : []),
        ...(options.maxInstances !== undefined
          ? ['spec.deployment_spec.max_instances']
          : []),
        ...(env.length > 0 ? ['spec.deployment_spec.env'] : []),
      ].join(',');
      apiResponse = await client.agentEnginesInternal.updateInternal({
        name: reasoningEngineName,
        config: {...config, updateMask},
      });
    } else {
      console.info('Creating Reasoning Engine resource in Vertex AI...');
      apiResponse = await client.agentEnginesInternal.createInternal({
        config,
      });
    }

    const operationName = validateGcpResourcePath(apiResponse.name);
    console.info(`Waiting for operation ${operationName} to complete...`);

    let attempts = 0;
    while (!apiResponse.done && attempts < DEFAULT_MAX_ATTEMPTS) {
      const [nextResponse] = await Promise.all([
        client.agentEnginesInternal.getAgentOperationInternal({
          operationName,
        }),
        new Promise((resolve) => setTimeout(resolve, 5000)),
      ]);
      apiResponse = nextResponse;
      attempts++;
    }

    if (!apiResponse.done) {
      throw new Error(
        `Reasoning Engine ${isUpdate ? 'update' : 'creation'} operation ${operationName} did not complete in time.`,
      );
    }

    if (apiResponse.error) {
      throw new Error(
        `Reasoning Engine ${isUpdate ? 'update' : 'creation'} failed: [Code ${apiResponse.error.code}] ${apiResponse.error.message}`,
      );
    }

    const response = apiResponse.response!;
    console.info(
      `\x1b[32mSuccessfully ${isUpdate ? 'updated' : 'deployed'} Reasoning Engine: ${response.name}\x1b[0m`,
    );
  } catch (e: unknown) {
    console.error(
      '\x1b[31mFailed to deploy to Agent Engine:',
      (e as Error).message,
      '\x1b[0m',
    );
    throw e;
  } finally {
    console.info('Cleaning up temporary files...');
    await fs.rm(tempFolder, {recursive: true, force: true});
    await agentLoader.disposeAll();
    console.info('Temporary files cleaned up.');
  }
}
