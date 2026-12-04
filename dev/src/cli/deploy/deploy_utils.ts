/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */
import {exec, spawn, SpawnOptions} from 'node:child_process';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import {promisify} from 'node:util';
import {AgentFileOptions, AgentLoader} from '../../utils/agent_loader.js';
import {
  loadFileData,
  saveToFile,
  tryToFindFileRecursively,
} from '../../utils/file_utils.js';
import {version} from '../../version.js';

export const execAsync = promisify(exec);
export const spawnAsync = (
  command: string,
  args: string[],
  options: SpawnOptions,
) => {
  return new Promise<void>((resolve, reject) => {
    const child = spawn(command, args, {
      ...options,
      shell: process.platform === 'win32',
    });
    child.on('close', (code: number) => {
      if (code === 0) {
        resolve();
      } else {
        reject(new Error(`Command failed with exit code ${code}`));
      }
    });
    child.on('error', reject);
  });
};

export const REQUIRED_NPM_PACKAGES = ['@google/adk'];

/**
 * Base image for the generated Dockerfile.
 *
 * Pinned to an explicit Node major instead of the floating `node:lts-alpine`
 * tag. `lts` re-points to the next Node LTS line when it is promoted, so an
 * unchanged agent rebuilt later would move to a Node major that this SDK was
 * never exercised against, with no diff to show for it. Bump this deliberately
 * when the SDK adopts a newer LTS.
 */
const NODE_BASE_IMAGE = 'node:24-alpine';

export interface CreateDockerFileContentOptions {
  appName?: string;
  project?: string;
  region?: string;
  port: number;
  withUi: boolean;
  logLevel: string;
  allowOrigins?: string;
  sessionServiceUri?: string;
  artifactServiceUri?: string;
  memoryServiceUri?: string;
  otelToCloud?: boolean;
  a2a?: boolean;
  agentFileLoadOptions?: AgentFileOptions;
  /**
   * Version (or dist-tag) of `@google/adk-devtools` installed in the image.
   * Defaults to the version of the CLI generating the Dockerfile, so the
   * deployed server matches the tooling that staged and bundled the agent.
   * Must support the server flags emitted by this CLI (such as
   * `--allow-unauthenticated-api`, which `deploy agent_engine` injects by
   * default when `ADK_AUTH_TOKEN` is not configured).
   */
  adkVersion?: string;
  /**
   * When true, appends `--allow-unauthenticated-api` (or
   * `--allow_unauthenticated_api` for `adkVersion < 2.5.0`) to the container
   * startup command.
   */
  allowUnauthenticated?: boolean;
  /**
   * Programmatic option: when true (and `withUi` is false), appends
   * `--enable-dev-routes` (or `--enable_dev_routes` for `adkVersion < 2.5.0`)
   * to the container startup command. Intentionally not exposed as a deploy CLI
   * flag so production deployments do not expose development routes by
   * accident.
   */
  enableDevRoutes?: boolean;
}

// Matches bearerTokenAuthenticator's RFC 6750 printable non-whitespace ASCII rule.
const PRINTABLE_ASCII_TOKEN_RE = /^[\x21-\x7e]+$/;

function hasAsciiControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) {
      return true;
    }
  }
  return false;
}

/**
 * Validates that a deployment auth token satisfies `bearerTokenAuthenticator`
 * (non-empty and printable non-whitespace ASCII when trimmed, with no ASCII
 * control characters anywhere in the raw token) without echoing the raw token.
 */
export function assertValidDeployAuthToken(
  token: string,
  flagName: string,
): void {
  const trimmed = token.trim();
  if (trimmed.length === 0) {
    throw new Error(
      `Invalid ${flagName}: token must not be empty or whitespace-only.`,
    );
  }
  if (hasAsciiControlChar(token)) {
    throw new Error(
      `Invalid ${flagName}: token must not contain newlines or control characters.`,
    );
  }
  if (!PRINTABLE_ASCII_TOKEN_RE.test(trimmed)) {
    throw new Error(
      `Invalid ${flagName}: token must contain only printable non-whitespace ASCII characters.`,
    );
  }
}

/** Warning emitted when deploying a container with the ADK Web UI enabled. */
export const WITH_UI_WARNING_MESSAGE =
  'ADK Web is for development purposes. It has access to all data and should not be used in production.';

/** Logs a development-only warning when deploying with the ADK Web UI enabled. */
export function warnIfWithUi(
  withUi: boolean,
  warn: (message: string) => void = (msg) => console.warn(msg),
): void {
  if (withUi) {
    warn(WITH_UI_WARNING_MESSAGE);
  }
}

export interface BaseDeployOptions extends CreateDockerFileContentOptions {
  agentPath: string;
  /**
   * Directory the generated deployment sources are staged in. When omitted, the
   * deploy command creates a private temporary directory for the run and
   * removes it when the deployment finishes.
   */
  tempFolder?: string;
}

// Dockerfile instructions and the generated CMD's shell form have no
// generic escaping mechanism for interpolated values: a newline breaks out
// of the current instruction to start a new one, and shell metacharacters in
// the CMD line are interpreted by /bin/sh at container start. Restricting
// these values to a plain identifier closes both at once, since none of them
// (an agent name, a GCP project ID, or a GCP region) legitimately need
// anything outside this set.
const SAFE_DOCKERFILE_TOKEN_RE = /^[A-Za-z0-9_.-]{1,128}$/;

/**
 * Validates that `value` is a safe plain-identifier token for embedding in
 * generated deployment files.
 */
export function assertSafeDockerfileToken(value: string, label: string): void {
  if (
    value === '.' ||
    value === '..' ||
    !SAFE_DOCKERFILE_TOKEN_RE.test(value)
  ) {
    throw new Error(
      `Invalid ${label} ${JSON.stringify(value)}: must match ${SAFE_DOCKERFILE_TOKEN_RE} and must not be '.' or '..' to be safely embedded in the generated Dockerfile.`,
    );
  }
}

// logLevel, allowOrigins, sessionServiceUri and artifactServiceUri are
// free-form (a service URI can carry credentials, allowOrigins is a
// comma-separated list) so they can't be restricted to the plain-identifier
// token above. They only reach the Dockerfile's CMD line, so a newline in
// any of them still breaks out of that instruction the same way appName
// does, and once inside the CMD line they're read by /bin/sh at container
// start, so shell metacharacters must be neutralized too.
//
// The rejected value is never echoed: these URIs routinely carry a password
// in their userinfo and this message is logged by the deploy commands. The
// index of the offending character is reported instead, which keeps a stray
// trailing newline diagnosable.
function assertNoDockerfileNewline(value: string, label: string): void {
  const index = value.search(/[\r\n]/);
  if (index !== -1) {
    throw new Error(
      `Invalid ${label}: must not contain newline characters to be safely embedded in the generated Dockerfile (first one at index ${index}).`,
    );
  }
}

// An npm version, range or dist-tag ("2.4.0", "^2.4.0", "2.5.0-rc.1", "next").
// It lands unquoted in a RUN line executed by /bin/sh, so whitespace and shell
// metacharacters (including the `<`/`>` of comparator ranges) are rejected.
const SAFE_NPM_VERSION_RE = /^[A-Za-z0-9_.+~^-]{1,128}$/;

/**
 * Validates that `value` is a safe npm version, range, or dist-tag.
 */
export function assertSafeNpmVersion(value: string): void {
  if (!SAFE_NPM_VERSION_RE.test(value)) {
    throw new Error(
      `Invalid adkVersion ${JSON.stringify(value)}: must match ${SAFE_NPM_VERSION_RE} to be safely embedded in the generated Dockerfile.`,
    );
  }
}

function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

/**
 * Returns whether `@google/adk-devtools` at `adkVersion` accepts `--kebab-case`
 * CLI flags (introduced in 2.5.0). Older pinned versions (`< 2.5.0`) only
 * understand `--snake_case` flags; dist-tags and non-semver specs default to true.
 */
export function supportsKebabCaseCliFlags(adkVersion: string): boolean {
  const match = /^[~^v]?(\d+)(?:\.(\d+))?/.exec(adkVersion);
  if (!match) {
    return true;
  }
  const major = Number(match[1]);
  if (major !== 2) {
    return major > 2;
  }
  return match[2] === undefined || Number(match[2]) >= 5;
}

export function createDockerFileContent(
  options: CreateDockerFileContentOptions,
): string {
  if (options.project) {
    assertSafeDockerfileToken(options.project, 'project');
  }
  if (options.region) {
    assertSafeDockerfileToken(options.region, 'region');
  }
  if (options.appName) {
    assertSafeDockerfileToken(options.appName, 'appName');
  }
  const adkVersion = options.adkVersion || version;
  assertSafeNpmVersion(adkVersion);

  const adkCommand = options.withUi ? 'web' : 'api_server';
  const adkServerOptions = [`--port=${options.port}`, '--host=0.0.0.0'];
  const useKebabFlags = supportsKebabCaseCliFlags(adkVersion);

  // Skip the container's own compile and bundle when the staged agent file
  // was already compiled or bundled. The host build injects the shim banner,
  // and a second esbuild pass in the container declares it again.
  const stagedFileIsBundleOutput = options.agentFileLoadOptions
    ? Boolean(options.agentFileLoadOptions.compile) ||
      Boolean(options.agentFileLoadOptions.bundle)
    : true;
  if (stagedFileIsBundleOutput) {
    adkServerOptions.push('--compile=false', '--bundle=false');
  }

  if (options.logLevel) {
    assertNoDockerfileNewline(options.logLevel, 'logLevel');
    const flag = useKebabFlags ? '--log-level' : '--log_level';
    adkServerOptions.push(`${flag}=${shellQuote(options.logLevel)}`);
  }

  if (options.allowOrigins) {
    assertNoDockerfileNewline(options.allowOrigins, 'allowOrigins');
    const flag = useKebabFlags ? '--allow-origins' : '--allow_origins';
    adkServerOptions.push(`${flag}=${shellQuote(options.allowOrigins)}`);
  }

  if (options.artifactServiceUri) {
    assertNoDockerfileNewline(options.artifactServiceUri, 'artifactServiceUri');
    const flag = useKebabFlags
      ? '--artifact-service-uri'
      : '--artifact_service_uri';
    adkServerOptions.push(`${flag}=${shellQuote(options.artifactServiceUri)}`);
  }

  if (options.sessionServiceUri) {
    assertNoDockerfileNewline(options.sessionServiceUri, 'sessionServiceUri');
    const flag = useKebabFlags
      ? '--session-service-uri'
      : '--session_service_uri';
    adkServerOptions.push(`${flag}=${shellQuote(options.sessionServiceUri)}`);
  }

  if (options.memoryServiceUri) {
    assertNoDockerfileNewline(options.memoryServiceUri, 'memoryServiceUri');
    const flag = useKebabFlags
      ? '--memory-service-uri'
      : '--memory_service_uri';
    adkServerOptions.push(`${flag}=${shellQuote(options.memoryServiceUri)}`);
  }

  if (options.otelToCloud) {
    adkServerOptions.push(
      useKebabFlags ? '--otel-to-cloud' : '--otel_to_cloud',
    );
  }

  if (options.a2a) {
    adkServerOptions.push('--a2a');
  }

  if (options.allowUnauthenticated === true) {
    adkServerOptions.push(
      useKebabFlags
        ? '--allow-unauthenticated-api'
        : '--allow_unauthenticated_api',
    );
  }

  if (options.enableDevRoutes === true && !options.withUi) {
    adkServerOptions.push(
      useKebabFlags ? '--enable-dev-routes' : '--enable_dev_routes',
    );
  }

  const envLines = ['ENV GOOGLE_GENAI_USE_ENTERPRISE=1'];
  if (options.project) {
    envLines.push(`ENV GOOGLE_CLOUD_PROJECT=${options.project}`);
  }
  if (options.region) {
    envLines.push(`ENV GOOGLE_CLOUD_LOCATION=${options.region}`);
  }

  return `
FROM ${NODE_BASE_IMAGE}
WORKDIR /app

# Create a non-root user. WORKDIR creates /app as root, so hand it to myuser:
# the npm installs below write node_modules and package-lock.json into it.
RUN adduser --disabled-password --gecos "" myuser && chown myuser:myuser /app

# Switch to the non-root user
USER myuser

# Set up environment variables - Start
${envLines.join('\n')}
# Set up environment variables - End

# Copy application files
COPY --chown=myuser:myuser "agents/${options.appName}/" "/app/agents/${
    options.appName
  }/"
COPY --chown=myuser:myuser "package.json" "/app/package.json"
# Copy application files

# Install Agent Deps - Start
RUN npm install @google/adk-devtools@${adkVersion}
RUN npm install --production
# Install Agent Deps - End

EXPOSE ${options.port}

CMD npx adk ${adkCommand} /app/agents/${options.appName} ${adkServerOptions.join(
    ' ',
  )}`;
}

export async function createDockerFile(
  targetFolder: string,
  options: CreateDockerFileContentOptions,
) {
  const dockerFilePath = path.join(targetFolder, 'Dockerfile');
  await saveToFile(dockerFilePath, createDockerFileContent(options));

  console.info('Creating Dockerfile complete:', dockerFilePath);
}

const AGENT_ENTRY_FILE_NAMES = ['app', 'agent', 'index'];

/**
 * Copies the agent files into `targetPath`.
 *
 * A single agent is copied to `<targetPath>/<fileName>`. With more than one
 * agent, each one is copied to `<targetPath>/<agentName>/<entry>`, where
 * `<entry>` is an `app`, `agent` or `index` file name. This is the layout that
 * `AgentLoader` scans for, and it keeps agents with the same file name from
 * overwriting each other.
 */
export async function copyAgentFiles(
  agentLoader: AgentLoader,
  targetPath: string,
): Promise<void> {
  const agentNames = await agentLoader.listAgents();

  if (agentNames.length <= 1) {
    for (const agentName of agentNames) {
      const agentFile = await agentLoader.getAgentFile(agentName);
      const fileName = path.parse(agentFile.getFilePath()).base;

      await fs.cp(agentFile.getFilePath(), path.join(targetPath, fileName));
    }
    return;
  }

  for (const agentName of agentNames) {
    const agentFile = await agentLoader.getAgentFile(agentName);
    const parsed = path.parse(agentFile.getFilePath());
    const entryFileName = AGENT_ENTRY_FILE_NAMES.includes(parsed.name)
      ? parsed.base
      : `agent${parsed.ext}`;
    const agentTargetDir = path.join(targetPath, agentName);

    await fs.mkdir(agentTargetDir, {recursive: true});
    await fs.cp(
      agentFile.getFilePath(),
      path.join(agentTargetDir, entryFileName),
    );
  }
}

export async function createPackageJson(
  sourceFolder: string,
  targetFolder: string,
) {
  const packageJsonPath = await tryToFindFileRecursively(
    sourceFolder,
    'package.json',
    3,
  );
  const packageJson = await loadFileData<{
    dependencies: Record<string, string>;
  }>(packageJsonPath);
  if (!packageJson || !packageJson.dependencies) {
    throw new Error(
      `No dependencies found in package.json: ${packageJsonPath}`,
    );
  }
  for (const requiredDep of REQUIRED_NPM_PACKAGES) {
    if (!(requiredDep in packageJson.dependencies)) {
      throw new Error(
        `Package "${requiredDep}" is required but not found in package.json: ${
          packageJsonPath
        }`,
      );
    }
  }

  const targetPackageJsonPath = path.join(targetFolder, 'package.json');

  await saveToFile(targetPackageJsonPath, {
    dependencies: packageJson.dependencies,
  });
}

export async function resolveDefaultFromGcloudConfig(
  property: string,
): Promise<string | undefined> {
  const {stdout} = await execAsync('gcloud config get-value ' + property);
  return stdout.trim();
}
