/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */
import {InputValidationError, validatePathSegment} from '@google/adk';
import {
  assertSafeGcpLocation,
  assertSafeGcpProjectId,
} from '@google/adk/internal';
import * as yaml from 'js-yaml';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';

import {
  A2A_AUTH_TOKEN_ENV_VAR,
  AUTH_TOKEN_ENV_VAR,
} from '../../server/adk_api_server.js';
import {AgentLoader} from '../../utils/agent_loader.js';
import {getErrorMessage} from '../../utils/error_utils.js';
import {
  createTempDir,
  isFile,
  isFolderExists,
  saveToFile,
} from '../../utils/file_utils.js';
import {
  assertSafeDockerfileToken,
  assertSafeTempFolder,
  assertValidDeployAuthToken,
  BaseDeployOptions,
  copyAgentFiles,
  createDockerFile,
  createDockerFileContent,
  CreateDockerFileContentOptions,
  createPackageJson,
  resolveDefaultFromGcloudConfig,
  spawnAsync,
  warnIfWithUi,
} from './deploy_utils.js';

export {createDockerFileContent, type CreateDockerFileContentOptions};

export interface DeployToCloudRunOptions extends BaseDeployOptions {
  serviceName: string;
  extraGcloudArgs?: string[];
  /**
   * Shared bearer token for the HTTP API surface; forwarded to Cloud Run as
   * the `ADK_AUTH_TOKEN` environment variable via `--flags-file`. It is
   * deliberately never written into the generated Dockerfile or any image layer.
   */
  authToken?: string;
  /**
   * Secret Manager reference (`<secret>:<version>` or
   * `projects/<project>/secrets/<secret>:<version>`) mounted as
   * `ADK_AUTH_TOKEN` via Cloud Run `--update-secrets`. When migrating an
   * existing service from `authToken`, remove the prior `ADK_AUTH_TOKEN`
   * environment variable first (`--remove-env-vars=ADK_AUTH_TOKEN`).
   */
  authTokenSecret?: string;
  /**
   * Shared bearer token for the A2A surface; forwarded to Cloud Run as the
   * `ADK_A2A_AUTH_TOKEN` environment variable via `--flags-file`. It is
   * deliberately never written into the generated Dockerfile or any image layer.
   */
  a2aAuthToken?: string;
}

const CLOUD_RUN_SERVICE_NAME_RE = /^[a-z](?:[-a-z0-9]{0,61}[a-z0-9])?$/;
const CLOUD_RUN_SECRET_SPEC_RE =
  /^(?:projects\/[A-Za-z0-9._-]+\/secrets\/)?[A-Za-z0-9_-]+:[A-Za-z0-9_-]+$/;

const AUTH_ENV_VAR_FLAGS = new Set(['--set-env-vars', '--update-env-vars']);
const AUTH_SECRET_FLAGS = new Set(['--set-secrets', '--update-secrets']);
const GCLOUD_LOGGING_OVERRIDE_KEYS = new Set([
  'CLOUDSDK_CORE_DISABLE_FILE_LOGGING',
  'CLOUDSDK_CORE_LOG_HTTP',
]);

function assertValidCloudRunProjectId(project: string): void {
  assertSafeGcpProjectId(project, 'project');
  if (project.includes(':')) {
    throw new InputValidationError(
      `Invalid project ${JSON.stringify(project)}: colon-scoped project IDs are not supported in generated deployment files.`,
    );
  }
}

function assertValidCloudRunServiceName(serviceName: string): void {
  if (!CLOUD_RUN_SERVICE_NAME_RE.test(serviceName)) {
    throw new InputValidationError(
      `Invalid serviceName ${JSON.stringify(serviceName)}: must be 1 to 63 lowercase ASCII letters, digits, or hyphens, starting with a lowercase letter and ending with a letter or digit.`,
    );
  }
}

function assertValidCloudRunAuthTokenSecret(secretSpec: string): void {
  if (
    secretSpec.trim().length === 0 ||
    !CLOUD_RUN_SECRET_SPEC_RE.test(secretSpec) ||
    /^projects\/\.{1,2}\//.test(secretSpec)
  ) {
    throw new Error(
      'Invalid --auth_token_secret: must be "<secret>:<version>" or "projects/<project>/secrets/<secret>:<version>".',
    );
  }
}

function splitGcloudDelimitedList(rawValue: string): string[] {
  let delimiter = ',';
  let payload = rawValue;
  if (rawValue.startsWith('^')) {
    const closingIndex = rawValue.indexOf('^', 1);
    if (closingIndex > 1) {
      delimiter = rawValue.slice(1, closingIndex);
      payload = rawValue.slice(closingIndex + 1);
    }
  }
  return payload.split(delimiter);
}

function buildGcloudSpawnEnv(
  baseEnv: Record<string, string | undefined> = process.env,
): Record<string, string | undefined> {
  return {
    ...Object.fromEntries(
      Object.entries(baseEnv).filter(
        ([key]) => !GCLOUD_LOGGING_OVERRIDE_KEYS.has(key.toUpperCase()),
      ),
    ),
    CLOUDSDK_CORE_DISABLE_FILE_LOGGING: '1',
    CLOUDSDK_CORE_LOG_HTTP: '0',
  };
}

interface TokenArgFlags {
  envKey: boolean;
  envNonEmpty: boolean;
  secretKey: boolean;
  secretNonEmpty: boolean;
}

function inspectExtraGcloudAuthArgs(extraGcloudArgs: readonly string[]): {
  readonly api: TokenArgFlags;
  readonly a2a: TokenArgFlags;
  readonly hasAnyInlineEnvToken: boolean;
} {
  const api: TokenArgFlags = {
    envKey: false,
    envNonEmpty: false,
    secretKey: false,
    secretNonEmpty: false,
  };
  const a2a: TokenArgFlags = {
    envKey: false,
    envNonEmpty: false,
    secretKey: false,
    secretNonEmpty: false,
  };
  let hasAnyInlineEnvToken = false;
  let pastSeparator = false;
  for (let i = 0; i < extraGcloudArgs.length; i++) {
    const arg = extraGcloudArgs[i];
    if (arg === '--') {
      pastSeparator = true;
      continue;
    }
    const eqIndex = arg.indexOf('=');
    const flagName = eqIndex === -1 ? arg : arg.slice(0, eqIndex);
    const isEnvFlag = AUTH_ENV_VAR_FLAGS.has(flagName);
    if (!isEnvFlag && !AUTH_SECRET_FLAGS.has(flagName)) {
      continue;
    }
    const rawValue =
      eqIndex !== -1
        ? arg.slice(eqIndex + 1)
        : extraGcloudArgs[i + 1] !== undefined &&
            !extraGcloudArgs[i + 1].startsWith('-')
          ? extraGcloudArgs[++i]
          : undefined;
    if (rawValue === undefined) {
      continue;
    }
    for (const entry of splitGcloudDelimitedList(rawValue)) {
      const entryEq = entry.indexOf('=');
      if (entryEq === -1) {
        continue;
      }
      const key = entry.slice(0, entryEq).trim();
      const target =
        key === AUTH_TOKEN_ENV_VAR
          ? api
          : key === A2A_AUTH_TOKEN_ENV_VAR
            ? a2a
            : undefined;
      if (!target) {
        continue;
      }
      const nonEmpty = entry.slice(entryEq + 1).trim().length > 0;
      if (isEnvFlag) {
        if (nonEmpty) {
          hasAnyInlineEnvToken = true;
        }
        if (!pastSeparator) {
          target.envKey = true;
          target.envNonEmpty ||= nonEmpty;
        }
      } else if (!pastSeparator) {
        target.secretKey = true;
        target.secretNonEmpty ||= nonEmpty;
      }
    }
  }
  return {api, a2a, hasAnyInlineEnvToken};
}

function isFlagEnabledBeforeSeparator(
  args: readonly string[],
  flagName: string,
): boolean {
  const negatedFlagName = flagName.startsWith('--')
    ? `--no-${flagName.slice(2)}`
    : undefined;
  const eqPrefix = `${flagName}=`;
  let enabled = false;
  for (const arg of args) {
    if (arg === '--') {
      break;
    }
    if (arg === flagName) {
      enabled = true;
    } else if (arg === negatedFlagName) {
      enabled = false;
    } else if (arg.startsWith(eqPrefix)) {
      const value = arg.slice(eqPrefix.length).toLowerCase();
      if (value === 'true') {
        enabled = true;
      } else if (value === 'false') {
        enabled = false;
      }
    }
  }
  return enabled;
}

interface PartitionedGcloudArgs {
  readonly userLabels: readonly string[];
  readonly extraArgsWithoutLabels: readonly string[];
  readonly rewrittenArgs: readonly string[];
}

function partitionLabelsFromGcloudArgs(
  extraGcloudArgs: readonly string[],
): PartitionedGcloudArgs {
  const userLabels: string[] = [];
  const extraArgsWithoutLabels: string[] = [];
  for (let i = 0; i < extraGcloudArgs.length; i++) {
    const arg = extraGcloudArgs[i];
    if (arg === '--') {
      extraArgsWithoutLabels.push(...extraGcloudArgs.slice(i));
      break;
    }
    if (arg.startsWith('--labels=')) {
      const labelValue = arg.slice('--labels='.length);
      for (const entry of splitGcloudDelimitedList(labelValue)) {
        if (entry.length > 0) {
          userLabels.push(entry);
        }
      }
    } else if (arg === '--labels') {
      const nextArg = extraGcloudArgs[i + 1];
      if (nextArg === undefined || nextArg.startsWith('-')) {
        throw new InputValidationError('Missing value for --labels flag.');
      }
      for (const entry of splitGcloudDelimitedList(nextArg)) {
        if (entry.length > 0) {
          userLabels.push(entry);
        }
      }
      i++;
    } else {
      extraArgsWithoutLabels.push(arg);
    }
  }

  const allLabels = ['created-by=adk', ...userLabels];
  return {
    userLabels,
    extraArgsWithoutLabels,
    rewrittenArgs: ['--labels', allLabels.join(','), ...extraArgsWithoutLabels],
  };
}

interface CloudRunAuthValidationResult {
  readonly hasApiAuth: boolean;
  readonly hasA2aAuth: boolean;
  readonly hasInlineAuthTokens: boolean;
  readonly redactGcloudLogs: boolean;
  readonly partitionedArgs: PartitionedGcloudArgs;
}

function validateCloudRunAuthOptions(
  options: DeployToCloudRunOptions,
): CloudRunAuthValidationResult {
  if (
    options.authToken !== undefined &&
    options.authTokenSecret !== undefined
  ) {
    throw new Error(
      'Cannot specify both --auth_token and --auth_token_secret. Choose one authentication configuration.',
    );
  }
  if (options.authToken !== undefined) {
    assertValidDeployAuthToken(options.authToken, '--auth_token');
  }
  if (options.a2aAuthToken !== undefined) {
    assertValidDeployAuthToken(options.a2aAuthToken, '--a2a_auth_token');
  }
  if (options.authTokenSecret !== undefined) {
    assertValidCloudRunAuthTokenSecret(options.authTokenSecret);
  }

  const extraArgs = options.extraGcloudArgs ?? [];
  const extAuth = inspectExtraGcloudAuthArgs(extraArgs);
  if (
    (options.authToken !== undefined && extAuth.api.secretKey) ||
    (options.authTokenSecret !== undefined && extAuth.api.envKey) ||
    (extAuth.api.envKey && extAuth.api.secretKey)
  ) {
    throw new Error(
      `Cannot configure ${AUTH_TOKEN_ENV_VAR} as both an environment variable and a Cloud Run secret binding. Choose one authentication configuration.`,
    );
  }
  if (
    (options.a2aAuthToken !== undefined && extAuth.a2a.secretKey) ||
    (extAuth.a2a.envKey && extAuth.a2a.secretKey)
  ) {
    throw new Error(
      `Cannot configure ${A2A_AUTH_TOKEN_ENV_VAR} as both an environment variable and a Cloud Run secret binding. Choose one authentication configuration.`,
    );
  }

  const partitionedArgs = partitionLabelsFromGcloudArgs(extraArgs);
  const hasApiAuth =
    options.authToken !== undefined ||
    options.authTokenSecret !== undefined ||
    extAuth.api.envNonEmpty ||
    extAuth.api.secretNonEmpty;
  const hasA2aAuth =
    options.a2aAuthToken !== undefined ||
    hasApiAuth ||
    extAuth.a2a.envNonEmpty ||
    extAuth.a2a.secretNonEmpty;
  const hasInlineAuthTokens =
    options.authToken !== undefined || options.a2aAuthToken !== undefined;
  const redactGcloudLogs = hasInlineAuthTokens || extAuth.hasAnyInlineEnvToken;

  return {
    hasApiAuth,
    hasA2aAuth,
    hasInlineAuthTokens,
    redactGcloudLogs,
    partitionedArgs,
  };
}

function getAdkManagedArgs({
  options,
  hasInlineAuthTokens,
  redactGcloudLogs,
}: {
  readonly options: DeployToCloudRunOptions;
  readonly hasInlineAuthTokens: boolean;
  readonly redactGcloudLogs: boolean;
}): string[] {
  // --flags-file can inject any managed flag (project, env vars, secrets, etc.).
  const adkManagedArgs = [
    '--source',
    '--project',
    '--port',
    '--verbosity',
    '--flags-file',
  ];
  if (options.region) {
    adkManagedArgs.push('--region');
  }
  if (redactGcloudLogs) {
    // --log-http logs request headers/bodies and CLI invocations, which can
    // expose inline auth tokens passed via flags or extra gcloud arguments.
    adkManagedArgs.push('--log-http');
  }
  if (hasInlineAuthTokens) {
    // Any gcloud env-var flag can drop or conflict with the flags-file tokens,
    // so claim them all.
    adkManagedArgs.push(
      '--update-env-vars',
      '--set-env-vars',
      '--remove-env-vars',
      '--clear-env-vars',
      '--env-vars-file',
    );
  }
  if (options.authTokenSecret !== undefined) {
    // Any gcloud secret flag can drop the injected secret binding, so claim them all.
    adkManagedArgs.push(
      '--set-secrets',
      '--update-secrets',
      '--remove-secrets',
      '--clear-secrets',
    );
  }
  return adkManagedArgs;
}

function validateGcloudExtraArgs(
  extraGcloudArgs: readonly string[],
  adkManagedArgs: readonly string[],
): void {
  const userArgNames = new Set<string>();
  for (const arg of extraGcloudArgs) {
    if (arg === '--') {
      break;
    }
    if (arg.startsWith('--')) {
      userArgNames.add(arg.split('=')[0]);
    }
  }

  const conflicts = adkManagedArgs
    .filter((arg) => userArgNames.has(arg))
    .sort();
  if (conflicts.length > 0) {
    throw new Error(
      `The argument(s) ${conflicts.join(
        ', ',
      )} conflict with ADK's automatic configuration. ADK manages these arguments itself, so please remove them from your command.`,
    );
  }
}

function buildAuthTokensFlagsYaml(options: {
  readonly authToken?: string;
  readonly a2aAuthToken?: string;
}): string {
  const updateEnvVars: Record<string, string> = {};
  if (options.authToken !== undefined) {
    updateEnvVars[AUTH_TOKEN_ENV_VAR] = options.authToken.trim();
  }
  if (options.a2aAuthToken !== undefined) {
    updateEnvVars[A2A_AUTH_TOKEN_ENV_VAR] = options.a2aAuthToken.trim();
  }
  return yaml.dump(
    {'--update-env-vars': updateEnvVars},
    {
      forceQuotes: true,
      quoteStyle: 'double',
      lineWidth: -1,
      noRefs: true,
    },
  );
}

interface PrepareGCloudArgumentsOptions {
  readonly options: DeployToCloudRunOptions;
  readonly tempFolder: string;
  readonly flagsFilePath?: string;
  readonly redactGcloudLogs: boolean;
  readonly partitionedArgs: PartitionedGcloudArgs;
}

function prepareGCloudArguments({
  options,
  tempFolder,
  flagsFilePath,
  redactGcloudLogs,
  partitionedArgs,
}: PrepareGCloudArgumentsOptions): string[] {
  if (!options.project) {
    throw new Error('Project is required to prepare gcloud arguments.');
  }
  const regionOptions: string[] = options.region
    ? ['--region', options.region]
    : [];

  // Cap gcloud verbosity at info when inline bearer tokens are used so gcloud
  // does not echo request details or secrets to stderr.
  const requestedVerbosity = options.logLevel.toLowerCase();
  const gcloudVerbosity =
    redactGcloudLogs && requestedVerbosity === 'debug'
      ? 'info'
      : requestedVerbosity;

  const gcloudCommands: string[] = [
    'run',
    'deploy',
    options.serviceName,
    '--source',
    tempFolder,
    '--project',
    options.project,
    ...regionOptions,
    '--port',
    options.port.toString(),
    '--verbosity',
    gcloudVerbosity,
  ];

  if (flagsFilePath !== undefined) {
    gcloudCommands.push('--flags-file', flagsFilePath);
  }
  if (options.authTokenSecret !== undefined) {
    gcloudCommands.push(
      '--update-secrets',
      `${AUTH_TOKEN_ENV_VAR}=${options.authTokenSecret}`,
    );
  }

  gcloudCommands.push(...partitionedArgs.rewrittenArgs);

  return gcloudCommands;
}

export async function deployToCloudRun(options: DeployToCloudRunOptions) {
  assertValidCloudRunServiceName(options.serviceName);
  if (options.project) {
    assertValidCloudRunProjectId(options.project);
  }
  if (options.region) {
    assertSafeGcpLocation(options.region, 'region');
  }

  const {
    hasApiAuth,
    hasA2aAuth,
    hasInlineAuthTokens,
    redactGcloudLogs,
    partitionedArgs,
  } = validateCloudRunAuthOptions(options);

  if (!options.project) {
    const project = await resolveDefaultFromGcloudConfig('project');
    if (!project || project === '(unset)') {
      throw new Error(
        'Project is not specified and default value for "project" is not set in gcloud config. Please specify region with --project option or set default value running "gcloud config set project YOUR_PROJECT".',
      );
    }
    assertValidCloudRunProjectId(project);
    options.project = project;
    console.info(
      '--project option is not provided, using default project from gcloud config:',
      project,
    );
  }

  if (!options.region) {
    const region = await resolveDefaultFromGcloudConfig('run/region');
    if (!region || region === '(unset)') {
      throw new Error(
        'Region is not specified and default value for "run/region" is not set in gcloud config. Please specify region with --region option or set default value running "gcloud config set run/region YOUR_REGION".',
      );
    }
    assertSafeGcpLocation(region, 'region');
    options.region = region;
    console.info(
      '--region option is not provided, using default region from gcloud config:',
      region,
    );
  }

  // Validate extra gcloud args before creating any temporary directory or
  // staging files so rejected flags never allocate directories on disk.
  if (options.extraGcloudArgs?.length) {
    validateGcloudExtraArgs(
      options.extraGcloudArgs,
      getAdkManagedArgs({options, hasInlineAuthTokens, redactGcloudLogs}),
    );
  }

  warnIfWithUi(options.withUi);

  if (
    !hasApiAuth &&
    isFlagEnabledBeforeSeparator(
      partitionedArgs.rewrittenArgs,
      '--allow-unauthenticated',
    )
  ) {
    console.warn(
      'SECURITY WARNING: deploying to Cloud Run with --allow-unauthenticated and NO ADK API authentication configured, so any caller on the internet can invoke the agent. Pass --auth_token or --auth_token_secret to require a bearer credential.',
    );
  }

  if (options.a2a && !hasA2aAuth) {
    console.warn(
      'SECURITY WARNING: deploying the A2A surface WITHOUT authentication, ' +
        'so any caller that can reach the service can invoke the agent and ' +
        'its tools. Pass --a2a_auth_token=<secret> to require a bearer ' +
        'credential.',
    );
  }

  const isFileProvided = await isFile(options.agentPath);
  const agentDir = isFileProvided
    ? path.dirname(options.agentPath)
    : options.agentPath;
  const appName =
    options.appName ||
    (isFileProvided
      ? path.parse(options.agentPath).name
      : path.basename(options.agentPath));
  validatePathSegment(appName, 'appName');
  assertSafeDockerfileToken(appName, 'appName');
  const validatedTempFolder =
    options.tempFolder !== undefined
      ? await assertSafeTempFolder({
          tempFolder: options.tempFolder,
          agentDir,
          agentPath: options.agentPath,
        })
      : undefined;

  // Request to bundle any js or ts file into a single cjs file to be able to
  // copy file with all it's dependencies correctly.
  const agentLoader = new AgentLoader(
    options.agentPath,
    options.agentFileLoadOptions,
  );

  console.info('Starting deployment to Cloud Run...');

  const tempFolder =
    validatedTempFolder ?? (await createTempDir('cloud_run_deploy_src'));

  if (validatedTempFolder !== undefined && (await isFolderExists(tempFolder))) {
    console.info('Cleaning up existing temporary files...');
    await fs.rm(tempFolder, {recursive: true, force: true});
  }

  let flagsTempDir: string | undefined;
  try {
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
      otelToCloud: options.otelToCloud,
      a2a: options.a2a,
      agentFileLoadOptions: options.agentFileLoadOptions,
      adkVersion: options.adkVersion,
      enableDevRoutes: options.enableDevRoutes,
    });

    let flagsFilePath: string | undefined;
    if (hasInlineAuthTokens) {
      // Write inline tokens into a private 0o700 directory OUTSIDE tempFolder
      // so `--source tempFolder` never uploads secrets to Cloud Build. Use
      // `--flags-file` (`--update-env-vars`) rather than `--env-vars-file`
      // (which replaces all existing Cloud Run service env vars).
      flagsTempDir = await createTempDir('cloud_run_flags');
      await fs.chmod(flagsTempDir, 0o700);
      flagsFilePath = path.join(flagsTempDir, 'flags.yaml');
      await saveToFile(flagsFilePath, buildAuthTokensFlagsYaml(options), {
        mode: 0o600,
      });
    }

    const gcloudCommands = prepareGCloudArguments({
      options,
      tempFolder,
      flagsFilePath,
      redactGcloudLogs,
      partitionedArgs,
    });

    console.info('Deploying to Cloud Run...');
    // Disable gcloud's default DEBUG file log (~/.config/gcloud/logs) and HTTP
    // trace logging whenever plaintext bearer tokens are used.
    const spawnOptions = redactGcloudLogs
      ? {
          stdio: 'inherit' as const,
          env: buildGcloudSpawnEnv(),
        }
      : {stdio: 'inherit' as const};
    await spawnAsync('gcloud', gcloudCommands, spawnOptions);
  } catch (e: unknown) {
    console.error(
      '\x1b[31mFailed to deploy to Cloud Run:',
      getErrorMessage(e),
      '\x1b[0m',
    );
    process.exitCode = 1;
  } finally {
    console.info('Cleaning up temporary files...');
    const cleanupTasks: Array<{
      readonly label: string;
      readonly promise: Promise<unknown>;
    }> = [
      {
        label: tempFolder,
        promise: fs.rm(tempFolder, {recursive: true, force: true}),
      },
      ...(flagsTempDir !== undefined
        ? [
            {
              label: flagsTempDir,
              promise: fs.rm(flagsTempDir, {recursive: true, force: true}),
            },
          ]
        : []),
      {
        label: 'agentLoader',
        promise: agentLoader.disposeAll(),
      },
    ];
    const cleanupResults = await Promise.allSettled(
      cleanupTasks.map((task) => task.promise),
    );
    let cleanupFailed = false;
    cleanupResults.forEach((result, index) => {
      if (result.status === 'rejected') {
        cleanupFailed = true;
        console.warn(
          `Failed to clean up ${cleanupTasks[index].label}:`,
          getErrorMessage(result.reason),
        );
      }
    });
    if (!cleanupFailed) {
      console.info('Temporary files cleaned up.');
    }
  }
}
