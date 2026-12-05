/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */
import {InputValidationError, validatePathSegment} from '@google/adk';
import fs from 'node:fs/promises';
import * as path from 'node:path';

import {
  A2A_AUTH_TOKEN_ENV_VAR,
  AUTH_TOKEN_ENV_VAR,
} from '../../server/adk_api_server.js';
import {AgentLoader} from '../../utils/agent_loader.js';
import {createTempDir, isFile, isFolderExists} from '../../utils/file_utils.js';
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
  hasAsciiControlChar,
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
   * the `ADK_AUTH_TOKEN` environment variable. It is deliberately never
   * written into the generated Dockerfile or any image layer.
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
   * `ADK_A2A_AUTH_TOKEN` environment variable. It is deliberately never
   * written into the generated Dockerfile or any image layer.
   */
  a2aAuthToken?: string;
}

const CLOUD_RUN_SECRET_SPEC_RE =
  /^(?:projects\/[A-Za-z0-9._-]+\/secrets\/)?[A-Za-z0-9_-]+:[A-Za-z0-9_-]+$/;
// On Windows, spawnAsync uses shell: true so gcloud.cmd resolves, which lets
// cmd.exe interpret these metacharacters if present in --update-env-vars args.
const WINDOWS_CMD_METACHAR_RE = /[%^&|<>"]/;

function assertValidCloudRunAuthToken(token: string, flagName: string): void {
  assertValidDeployAuthToken(token, flagName);
  if (token.includes(',')) {
    throw new Error(
      `Invalid ${flagName}: token must not contain commas (cannot be safely passed via Cloud Run --update-env-vars).`,
    );
  }
  if (process.platform === 'win32' && WINDOWS_CMD_METACHAR_RE.test(token)) {
    throw new Error(
      `Invalid ${flagName}: token must not contain Windows cmd.exe metacharacters (% ^ & | < > ") when passed via Cloud Run --update-env-vars.`,
    );
  }
}

interface WindowsCmdValueCheck {
  readonly value: string;
  readonly label: string;
  readonly subject: string;
  readonly whenClause: string;
  readonly metacharNote?: string;
}

function assertSafeWindowsCmdValue({
  value,
  label,
  subject,
  whenClause,
  metacharNote = '',
}: WindowsCmdValueCheck): void {
  if (hasAsciiControlChar(value)) {
    throw new Error(
      `Invalid ${label}: ${subject} must not contain newlines or control characters ${whenClause}.`,
    );
  }
  if (/\s/.test(value)) {
    throw new Error(
      `Invalid ${label}: ${subject} must not contain whitespace (including leading or trailing whitespace) ${whenClause}.`,
    );
  }
  if (WINDOWS_CMD_METACHAR_RE.test(value)) {
    throw new Error(
      `Invalid ${label}: ${subject} must not contain Windows cmd.exe metacharacters (% ^ & | < > ")${metacharNote} ${whenClause}.`,
    );
  }
}

function assertValidWindowsCloudRunEnvToken(
  token: string,
  envVarName: string,
): void {
  assertSafeWindowsCmdValue({
    value: token,
    label: envVarName,
    subject: 'token',
    whenClause: 'when passed via Cloud Run env-var flags on Windows',
  });
}

function assertValidExternalCloudRunEnvToken(
  token: string,
  envVarName: string,
): void {
  assertValidDeployAuthToken(token, envVarName);
  if (process.platform === 'win32') {
    assertValidWindowsCloudRunEnvToken(token, envVarName);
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

function parseEnvVarAssignments(
  rawValue: string,
  envVarName: string,
): string[] {
  const values: string[] = [];
  for (const entry of splitGcloudDelimitedList(rawValue)) {
    const eqIndex = entry.indexOf('=');
    if (eqIndex === -1) {
      continue;
    }
    if (entry.slice(0, eqIndex) === envVarName) {
      values.push(entry.slice(eqIndex + 1));
    }
  }
  return values;
}

function parseEnvVarAssignment(
  rawValue: string,
  envVarName: string,
): string | undefined {
  return parseEnvVarAssignments(rawValue, envVarName).at(-1);
}

function hasEnvVarKeyInList(rawValue: string, envVarName: string): boolean {
  return splitGcloudDelimitedList(rawValue).some(
    (entry) => entry.trim() === envVarName,
  );
}

const VALUE_TRACKED_AUTH_GCLOUD_FLAGS = new Set([
  '--set-env-vars',
  '--update-env-vars',
  '--remove-env-vars',
  '--set-secrets',
  '--update-secrets',
  '--remove-secrets',
]);

interface ObservedAuthEnvRawValue {
  readonly envVarName: string;
  readonly rawValue: string;
}

interface ObservedEnvFlagState {
  hasObservedInlineAuthTokens: boolean;
  readonly observedEnvAuthTokens: string[];
  readonly observedEnvA2aAuthTokens: string[];
  readonly observedAuthEnvRawValues: ObservedAuthEnvRawValue[];
}

interface RecordObservedEnvTokensParams {
  readonly flagValue: string;
  readonly envVarName: string;
  readonly observedTokens: string[];
  readonly state: ObservedEnvFlagState;
}

function recordObservedEnvTokens({
  flagValue,
  envVarName,
  observedTokens,
  state,
}: RecordObservedEnvTokensParams): string | undefined {
  const assignments = parseEnvVarAssignments(flagValue, envVarName);
  let hasNonEmpty = false;
  for (const value of assignments) {
    if (value !== '') {
      state.hasObservedInlineAuthTokens = true;
      observedTokens.push(value);
      hasNonEmpty = true;
    }
  }
  if (hasNonEmpty) {
    state.observedAuthEnvRawValues.push({envVarName, rawValue: flagValue});
  }
  return assignments.at(-1);
}

interface ExternalGcloudAuth {
  readonly envAuthToken?: string;
  readonly envA2aAuthToken?: string;
  readonly hasSecretAuthToken: boolean;
  readonly hasSecretA2aAuthToken: boolean;
  readonly hasSecretAuthTokenAssignment: boolean;
  readonly hasSecretA2aAuthTokenAssignment: boolean;
  readonly hasObservedInlineAuthTokens: boolean;
  readonly observedEnvAuthTokens: readonly string[];
  readonly observedEnvA2aAuthTokens: readonly string[];
  readonly observedAuthEnvRawValues: readonly ObservedAuthEnvRawValue[];
}

function resolveExternalAuthInGcloudArgs(
  extraGcloudArgs?: string[],
): ExternalGcloudAuth {
  if (!extraGcloudArgs?.length) {
    return {
      hasSecretAuthToken: false,
      hasSecretA2aAuthToken: false,
      hasSecretAuthTokenAssignment: false,
      hasSecretA2aAuthTokenAssignment: false,
      hasObservedInlineAuthTokens: false,
      observedEnvAuthTokens: [],
      observedEnvA2aAuthTokens: [],
      observedAuthEnvRawValues: [],
    };
  }
  // Track --set-* and --update-* separately: gcloud merges repeated UpdateAction
  // flags and applies --remove-* before --update-* regardless of CLI order.
  let setEnvAuthToken: string | undefined;
  let updateEnvAuthToken: string | undefined;
  let setEnvA2aAuthToken: string | undefined;
  let updateEnvA2aAuthToken: string | undefined;
  let setSecretAuthToken: string | undefined;
  let updateSecretAuthToken: string | undefined;
  let setSecretA2aAuthToken: string | undefined;
  let updateSecretA2aAuthToken: string | undefined;
  // Sticky tracking across flags: --clear-env-vars or --remove-env-vars clears
  // the deployed env var, not the plaintext token still present on gcloud's argv.
  const observedState: ObservedEnvFlagState = {
    hasObservedInlineAuthTokens: false,
    observedEnvAuthTokens: [],
    observedEnvA2aAuthTokens: [],
    observedAuthEnvRawValues: [],
  };

  for (let i = 0; i < extraGcloudArgs.length; i++) {
    const arg = extraGcloudArgs[i];
    if (arg === '--clear-env-vars') {
      setEnvAuthToken = undefined;
      updateEnvAuthToken = undefined;
      setEnvA2aAuthToken = undefined;
      updateEnvA2aAuthToken = undefined;
      continue;
    }
    if (arg === '--clear-secrets') {
      setSecretAuthToken = undefined;
      updateSecretAuthToken = undefined;
      setSecretA2aAuthToken = undefined;
      updateSecretA2aAuthToken = undefined;
      continue;
    }

    const eqIndex = arg.indexOf('=');
    let flagName: string;
    let flagValue: string | undefined;
    if (eqIndex !== -1) {
      flagName = arg.slice(0, eqIndex);
      if (!VALUE_TRACKED_AUTH_GCLOUD_FLAGS.has(flagName)) {
        continue;
      }
      flagValue = arg.slice(eqIndex + 1);
    } else if (VALUE_TRACKED_AUTH_GCLOUD_FLAGS.has(arg)) {
      flagName = arg;
      const nextArg = extraGcloudArgs[i + 1];
      if (nextArg !== undefined && !nextArg.startsWith('-')) {
        flagValue = nextArg;
        i++;
      } else {
        continue;
      }
    } else {
      continue;
    }

    switch (flagName) {
      case '--set-env-vars': {
        const authAssignment = recordObservedEnvTokens({
          flagValue,
          envVarName: AUTH_TOKEN_ENV_VAR,
          observedTokens: observedState.observedEnvAuthTokens,
          state: observedState,
        });
        if (authAssignment !== undefined) {
          setEnvAuthToken = authAssignment;
        }
        const a2aAssignment = recordObservedEnvTokens({
          flagValue,
          envVarName: A2A_AUTH_TOKEN_ENV_VAR,
          observedTokens: observedState.observedEnvA2aAuthTokens,
          state: observedState,
        });
        if (a2aAssignment !== undefined) {
          setEnvA2aAuthToken = a2aAssignment;
        }
        break;
      }
      case '--update-env-vars': {
        const authAssignment = recordObservedEnvTokens({
          flagValue,
          envVarName: AUTH_TOKEN_ENV_VAR,
          observedTokens: observedState.observedEnvAuthTokens,
          state: observedState,
        });
        if (authAssignment !== undefined) {
          updateEnvAuthToken = authAssignment;
        }
        const a2aAssignment = recordObservedEnvTokens({
          flagValue,
          envVarName: A2A_AUTH_TOKEN_ENV_VAR,
          observedTokens: observedState.observedEnvA2aAuthTokens,
          state: observedState,
        });
        if (a2aAssignment !== undefined) {
          updateEnvA2aAuthToken = a2aAssignment;
        }
        break;
      }
      case '--remove-env-vars':
        if (hasEnvVarKeyInList(flagValue, AUTH_TOKEN_ENV_VAR)) {
          setEnvAuthToken = undefined;
        }
        if (hasEnvVarKeyInList(flagValue, A2A_AUTH_TOKEN_ENV_VAR)) {
          setEnvA2aAuthToken = undefined;
        }
        break;
      case '--set-secrets': {
        const authSecret = parseEnvVarAssignment(flagValue, AUTH_TOKEN_ENV_VAR);
        if (authSecret !== undefined) {
          setSecretAuthToken = authSecret;
        }
        const a2aSecret = parseEnvVarAssignment(
          flagValue,
          A2A_AUTH_TOKEN_ENV_VAR,
        );
        if (a2aSecret !== undefined) {
          setSecretA2aAuthToken = a2aSecret;
        }
        break;
      }
      case '--update-secrets': {
        const authSecret = parseEnvVarAssignment(flagValue, AUTH_TOKEN_ENV_VAR);
        if (authSecret !== undefined) {
          updateSecretAuthToken = authSecret;
        }
        const a2aSecret = parseEnvVarAssignment(
          flagValue,
          A2A_AUTH_TOKEN_ENV_VAR,
        );
        if (a2aSecret !== undefined) {
          updateSecretA2aAuthToken = a2aSecret;
        }
        break;
      }
      case '--remove-secrets':
        if (hasEnvVarKeyInList(flagValue, AUTH_TOKEN_ENV_VAR)) {
          setSecretAuthToken = undefined;
        }
        if (hasEnvVarKeyInList(flagValue, A2A_AUTH_TOKEN_ENV_VAR)) {
          setSecretA2aAuthToken = undefined;
        }
        break;
      default:
        break;
    }
  }

  const envAuthToken = updateEnvAuthToken ?? setEnvAuthToken;
  const envA2aAuthToken = updateEnvA2aAuthToken ?? setEnvA2aAuthToken;
  const secretAuthToken = updateSecretAuthToken ?? setSecretAuthToken;
  const secretA2aAuthToken = updateSecretA2aAuthToken ?? setSecretA2aAuthToken;

  return {
    envAuthToken,
    envA2aAuthToken,
    hasSecretAuthToken:
      secretAuthToken !== undefined && secretAuthToken.trim().length > 0,
    hasSecretA2aAuthToken:
      secretA2aAuthToken !== undefined && secretA2aAuthToken.trim().length > 0,
    hasSecretAuthTokenAssignment: secretAuthToken !== undefined,
    hasSecretA2aAuthTokenAssignment: secretA2aAuthToken !== undefined,
    hasObservedInlineAuthTokens: observedState.hasObservedInlineAuthTokens,
    observedEnvAuthTokens: observedState.observedEnvAuthTokens,
    observedEnvA2aAuthTokens: observedState.observedEnvA2aAuthTokens,
    observedAuthEnvRawValues: observedState.observedAuthEnvRawValues,
  };
}

interface CloudRunAuthValidationResult {
  readonly hasApiAuth: boolean;
  readonly hasA2aAuth: boolean;
  readonly hasInlineAuthTokens: boolean;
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
    assertValidCloudRunAuthToken(options.authToken, '--auth_token');
  }
  if (options.a2aAuthToken !== undefined) {
    assertValidCloudRunAuthToken(options.a2aAuthToken, '--a2a_auth_token');
  }
  if (options.authTokenSecret !== undefined) {
    assertValidCloudRunAuthTokenSecret(options.authTokenSecret);
  }

  const externalAuth = resolveExternalAuthInGcloudArgs(options.extraGcloudArgs);
  if (
    externalAuth.envAuthToken !== undefined &&
    externalAuth.envAuthToken !== ''
  ) {
    assertValidExternalCloudRunEnvToken(
      externalAuth.envAuthToken,
      AUTH_TOKEN_ENV_VAR,
    );
  }
  if (
    externalAuth.envA2aAuthToken !== undefined &&
    externalAuth.envA2aAuthToken !== ''
  ) {
    assertValidExternalCloudRunEnvToken(
      externalAuth.envA2aAuthToken,
      A2A_AUTH_TOKEN_ENV_VAR,
    );
  }
  if (process.platform === 'win32') {
    for (const token of externalAuth.observedEnvAuthTokens) {
      assertValidWindowsCloudRunEnvToken(token, AUTH_TOKEN_ENV_VAR);
    }
    for (const token of externalAuth.observedEnvA2aAuthTokens) {
      assertValidWindowsCloudRunEnvToken(token, A2A_AUTH_TOKEN_ENV_VAR);
    }
    for (const {
      envVarName,
      rawValue,
    } of externalAuth.observedAuthEnvRawValues) {
      assertSafeWindowsCmdValue({
        value: rawValue,
        label: envVarName,
        subject: 'env-var flag value',
        whenClause: 'when passed via Cloud Run env-var flags on Windows',
        metacharNote: ', including ^<delim>^ custom delimiters,',
      });
    }
  }

  if (
    (options.authToken !== undefined &&
      externalAuth.hasSecretAuthTokenAssignment) ||
    (options.authTokenSecret !== undefined &&
      externalAuth.envAuthToken !== undefined) ||
    (externalAuth.envAuthToken !== undefined &&
      externalAuth.hasSecretAuthTokenAssignment)
  ) {
    throw new Error(
      `Cannot configure ${AUTH_TOKEN_ENV_VAR} as both an environment variable and a Cloud Run secret binding. Choose one authentication configuration.`,
    );
  }
  if (
    (options.a2aAuthToken !== undefined &&
      externalAuth.hasSecretA2aAuthTokenAssignment) ||
    (externalAuth.envA2aAuthToken !== undefined &&
      externalAuth.hasSecretA2aAuthTokenAssignment)
  ) {
    throw new Error(
      `Cannot configure ${A2A_AUTH_TOKEN_ENV_VAR} as both an environment variable and a Cloud Run secret binding. Choose one authentication configuration.`,
    );
  }

  const hasExternalEnvAuthToken =
    externalAuth.envAuthToken !== undefined && externalAuth.envAuthToken !== '';
  const hasExternalEnvA2aAuthToken =
    externalAuth.envA2aAuthToken !== undefined &&
    externalAuth.envA2aAuthToken !== '';

  const hasApiAuth =
    options.authToken !== undefined ||
    options.authTokenSecret !== undefined ||
    hasExternalEnvAuthToken ||
    externalAuth.hasSecretAuthToken;

  if (hasApiAuth && options.allowUnauthenticated === true) {
    throw new Error(
      `Cannot combine --allow_unauthenticated_api with API authentication (${AUTH_TOKEN_ENV_VAR}). To allow public Cloud Run IAM ingress alongside ADK bearer auth, pass --allow-unauthenticated instead.`,
    );
  }

  if (!hasApiAuth && options.allowUnauthenticated !== true) {
    throw new Error(
      `Refusing to deploy to Cloud Run without API authentication configured. Pass --auth_token, --auth_token_secret, set ${AUTH_TOKEN_ENV_VAR} via --set-env-vars/--update-env-vars/--set-secrets/--update-secrets, or pass --allow_unauthenticated_api (also required if ${AUTH_TOKEN_ENV_VAR} is provided via --env-vars-file or already set on the service).`,
    );
  }

  const hasA2aAuth =
    options.a2aAuthToken !== undefined ||
    hasApiAuth ||
    hasExternalEnvA2aAuthToken ||
    externalAuth.hasSecretA2aAuthToken;

  const hasInlineAuthTokens =
    options.authToken !== undefined ||
    options.a2aAuthToken !== undefined ||
    externalAuth.hasObservedInlineAuthTokens;

  if (
    process.platform === 'win32' &&
    hasInlineAuthTokens &&
    options.extraGcloudArgs !== undefined
  ) {
    // Reject whitespace, control characters, and cmd.exe metacharacters across
    // all extra gcloud args on Windows because spawnAsync uses shell: true and
    // cmd.exe can expand env vars, chain commands, or split an arg into an
    // injected --log-http or --verbosity flag.
    for (const arg of options.extraGcloudArgs) {
      assertSafeWindowsCmdValue({
        value: arg,
        label: 'extra gcloud arguments',
        subject: 'argument',
        whenClause: 'when passing inline auth tokens on Windows',
      });
    }
  }

  return {hasApiAuth, hasA2aAuth, hasInlineAuthTokens};
}

function validateGcloudExtraArgs(
  extraGcloudArgs: string[],
  adkManagedArgs: string[],
) {
  const userArgNames = new Set<string>();
  for (const arg of extraGcloudArgs) {
    if (arg.startsWith('--')) {
      const argName = arg.split('=')[0];
      userArgNames.add(argName);
    }
  }

  const conflicts = adkManagedArgs
    .filter((arg) => userArgNames.has(arg))
    .sort();
  if (conflicts.length) {
    throw new Error(
      `The argument(s) ${conflicts.join(
        ', ',
      )} conflict with ADK's automatic configuration. ADK manages these arguments itself, so please remove them from your command.`,
    );
  }
}

function prepareGCloudArguments(
  options: DeployToCloudRunOptions,
  hasInlineAuthTokens: boolean,
): string[] {
  if (!options.project) {
    throw new Error('Project is required to prepare gcloud arguments.');
  }
  const regionOptions: string[] = options.region
    ? ['--region', options.region]
    : [];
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
  if (hasInlineAuthTokens) {
    // --log-http logs request headers/bodies and CLI invocations, which can
    // expose inline auth tokens passed on argv.
    adkManagedArgs.push('--log-http');
  }
  const envVars: string[] = [];
  if (options.authToken !== undefined) {
    envVars.push(`${AUTH_TOKEN_ENV_VAR}=${options.authToken.trim()}`);
  }
  if (options.a2aAuthToken !== undefined) {
    envVars.push(`${A2A_AUTH_TOKEN_ENV_VAR}=${options.a2aAuthToken.trim()}`);
  }
  if (envVars.length > 0) {
    // Any gcloud env-var flag can drop the injected token, so claim them all.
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

  if (options.extraGcloudArgs) {
    validateGcloudExtraArgs(options.extraGcloudArgs, adkManagedArgs);
  }

  // Cap gcloud verbosity at info when inline bearer tokens are passed on argv
  // so gcloud does not echo the full command line (including secrets) to stderr.
  const requestedVerbosity = options.logLevel.toLowerCase();
  const gcloudVerbosity =
    hasInlineAuthTokens && requestedVerbosity === 'debug'
      ? 'info'
      : requestedVerbosity;

  const gcloudCommands: string[] = [
    'run',
    'deploy',
    options.serviceName,
    '--project',
    options.project,
    ...regionOptions,
    '--port',
    options.port.toString(),
    '--verbosity',
    gcloudVerbosity,
  ];

  if (envVars.length > 0) {
    gcloudCommands.push('--update-env-vars', envVars.join(','));
  }
  if (options.authTokenSecret !== undefined) {
    gcloudCommands.push(
      '--update-secrets',
      `${AUTH_TOKEN_ENV_VAR}=${options.authTokenSecret}`,
    );
  }

  const userLabels: string[] = [];
  const extraArgsWithoutLabels: string[] = [];
  const extraGcloudArgs = options.extraGcloudArgs ?? [];
  for (let i = 0; i < extraGcloudArgs.length; i++) {
    const arg = extraGcloudArgs[i];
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
  gcloudCommands.push('--labels', allLabels.join(','));
  gcloudCommands.push(...extraArgsWithoutLabels);

  return gcloudCommands;
}

export async function deployToCloudRun(options: DeployToCloudRunOptions) {
  const {hasApiAuth, hasA2aAuth, hasInlineAuthTokens} =
    validateCloudRunAuthOptions(options);

  const project =
    options.project || (await resolveDefaultFromGcloudConfig('project'));
  if (!project || project === '(unset)') {
    throw new Error(
      'Project is not specified and default value for "project" is not set in gcloud config. Please specify region with --project option or set default value running "gcloud config set project YOUR_PROJECT".',
    );
  }
  if (!options.project) {
    options.project = project;
    console.info(
      '--project option is not provided, using default project from gcloud config:',
      project,
    );
  }

  const region =
    options.region || (await resolveDefaultFromGcloudConfig('run/region'));
  if (!region) {
    throw new Error(
      'Region is not specified and default value for "run/region" is not set in gcloud config. Please specify region with --region option or set default value running "gcloud config set run/region YOUR_REGION".',
    );
  }
  if (!options.region) {
    options.region = region;
    console.info(
      '--region option is not provided, using default region from gcloud config:',
      region,
    );
  }

  // Built before any directory is created: a conflicting extra gcloud arg
  // throws out of deployToCloudRun, and there is no `finally` this early to
  // remove a temp folder.
  const gcloudCommands = prepareGCloudArguments(options, hasInlineAuthTokens);

  warnIfWithUi(options.withUi);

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
  if (options.tempFolder !== undefined) {
    await assertSafeTempFolder({
      tempFolder: options.tempFolder,
      agentDir,
      agentPath: options.agentPath,
    });
  }

  // Request to bundle any js or ts file into a single cjs file to be able to
  // copy file with all it's dependencies correctly.
  const agentLoader = new AgentLoader(
    options.agentPath,
    options.agentFileLoadOptions,
  );

  console.info('Starting deployment to Cloud Run...');

  const tempFolder =
    options.tempFolder ?? (await createTempDir('cloud_run_deploy_src'));
  gcloudCommands.push('--source', tempFolder);

  if (options.tempFolder && (await isFolderExists(tempFolder))) {
    console.info('Cleaning up existing temporary files...');
    await fs.rm(tempFolder, {recursive: true, force: true});
  }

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
      allowUnauthenticated:
        !hasApiAuth && options.allowUnauthenticated === true,
      enableDevRoutes: options.enableDevRoutes,
    });

    console.info('Deploying to Cloud Run...');
    // Disable gcloud's default DEBUG file log (~/.config/gcloud/logs) and HTTP
    // trace logging whenever plaintext bearer tokens are passed on argv.
    const spawnOptions = hasInlineAuthTokens
      ? {
          stdio: 'inherit' as const,
          env: {
            ...process.env,
            CLOUDSDK_CORE_DISABLE_FILE_LOGGING: '1',
            CLOUDSDK_CORE_LOG_HTTP: '0',
          },
        }
      : {stdio: 'inherit' as const};
    await spawnAsync('gcloud', gcloudCommands, spawnOptions);
  } catch (e: unknown) {
    console.error(
      '\x1b[31mFailed to deploy to Cloud Run:',
      (e as Error).message,
      '\x1b[0m',
    );
    process.exitCode = 1;
  } finally {
    console.info('Cleaning up temporary files...');
    await fs.rm(tempFolder, {recursive: true, force: true});
    await agentLoader.disposeAll();
    console.info('Temporary files cleaned up.');
  }
}
