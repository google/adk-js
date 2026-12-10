/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */
import {InputValidationError} from '@google/adk';
import {spawn, type SpawnOptions} from 'node:child_process';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import {AgentFileOptions, AgentLoader} from '../../utils/agent_loader.js';
import {
  loadFileData,
  saveToFile,
  tryToFindFileRecursively,
} from '../../utils/file_utils.js';
import {version} from '../../version.js';

const DISALLOWED_SPAWN_CONTROL_RE = /[\r\n\0]/;
const WINDOWS_BATCH_ARG_UNSAFE_RE = /[%!"^&|<>()\s]/;
const WINDOWS_BATCH_CMD_UNSAFE_RE = /[%!"^&|<>()\s,;=]/;
const WINDOWS_BATCH_EXT_RE = /\.(cmd|bat)$/i;
const WINDOWS_NATIVE_EXT_RE = /\.(exe|com)$/i;
const GCLOUD_COMMAND_RE = /^gcloud(?:\.(?:cmd|bat))?$/i;
const GCLOUD_CONFIG_PROPERTY_RE = /^[a-zA-Z0-9][a-zA-Z0-9_/-]*$/;
const MAX_SYMLINK_DEPTH = 40;
const MAX_RESOLUTION_STEPS = 4096;

interface SpawnInvocation {
  readonly file: string;
  readonly args: string[];
  readonly shell: boolean;
}

function getPlatformPath(): typeof path.posix {
  return process.platform === 'win32' ? path.win32 : path.posix;
}

function hasPathSeparator(value: string): boolean {
  return (
    value.includes('/') ||
    (process.platform === 'win32' && value.includes('\\'))
  );
}

function trimQuotes(value: string): string {
  return value
    .trim()
    .replace(/^"(.*)"$/, '$1')
    .trim();
}

function getEnvCaseInsensitive(
  env: Record<string, string | undefined>,
  name: string,
): string | undefined {
  if (Object.hasOwn(env, name) && env[name] !== undefined) {
    return env[name];
  }
  const upper = name.toUpperCase();
  const match = Object.keys(env).find(
    (key) => key.toUpperCase() === upper && env[key] !== undefined,
  );
  return match !== undefined ? env[match] : undefined;
}

async function isRegularFile(filePath: string): Promise<boolean> {
  try {
    return (await fs.stat(filePath)).isFile();
  } catch {
    return false;
  }
}

async function findRegularFileWithExts(
  basePath: string,
  exts: readonly string[],
): Promise<string | undefined> {
  for (const ext of exts) {
    const candidate = `${basePath}${ext}`;
    if (await isRegularFile(candidate)) {
      return candidate;
    }
  }
  return undefined;
}

async function findFirstOnPath(
  fileName: string,
  pathDirs: readonly string[],
): Promise<string | undefined> {
  for (const dir of pathDirs) {
    const candidate = path.win32.join(dir, fileName);
    if (await isRegularFile(candidate)) {
      return candidate;
    }
  }
  return undefined;
}

function getWindowsPathDirs(env: Record<string, string | undefined>): string[] {
  return (getEnvCaseInsensitive(env, 'PATH') ?? '')
    .split(';')
    .map(trimQuotes)
    .filter(Boolean);
}

function parseWindowsPythonArgs(rawArgs: string): string[] {
  const tokens: string[] = [];
  let current = '';
  let inToken = false;
  let inQuotes = false;
  for (const ch of rawArgs) {
    if (ch === '"') {
      inQuotes = !inQuotes;
      inToken = true;
    } else if (!inQuotes && /\s/.test(ch)) {
      if (inToken) {
        tokens.push(current);
        current = '';
        inToken = false;
      }
    } else {
      current += ch;
      inToken = true;
    }
  }
  if (inToken) {
    tokens.push(current);
  }
  return tokens;
}

function getWindowsPythonArgs(
  env: Record<string, string | undefined>,
): string[] {
  const rawPythonArgs = getEnvCaseInsensitive(env, 'CLOUDSDK_PYTHON_ARGS');
  if (rawPythonArgs !== undefined && hasAsciiControlChar(rawPythonArgs, true)) {
    throw new InputValidationError(
      'Invalid CLOUDSDK_PYTHON_ARGS: must not contain control characters.',
    );
  }
  const parsedArgs = rawPythonArgs ? parseWindowsPythonArgs(rawPythonArgs) : [];
  const sitePackagesRaw = getEnvCaseInsensitive(
    env,
    'CLOUDSDK_PYTHON_SITEPACKAGES',
  );
  if (sitePackagesRaw !== undefined && hasAsciiControlChar(sitePackagesRaw)) {
    throw new InputValidationError(
      'Invalid CLOUDSDK_PYTHON_SITEPACKAGES: must not contain control characters.',
    );
  }
  const normalizedSite = sitePackagesRaw?.trim().toLowerCase();
  const sitePackagesEnabled =
    normalizedSite !== undefined &&
    normalizedSite !== '' &&
    normalizedSite !== '0' &&
    normalizedSite !== 'false' &&
    normalizedSite !== 'no';
  return !sitePackagesEnabled && !parsedArgs.includes('-S')
    ? ['-S', ...parsedArgs]
    : parsedArgs;
}

async function resolveWindowsPythonExecutable(
  env: Record<string, string | undefined>,
  sdkRoot: string,
): Promise<string | undefined> {
  const rawPythonEnv = getEnvCaseInsensitive(env, 'CLOUDSDK_PYTHON');
  if (rawPythonEnv !== undefined) {
    if (hasAsciiControlChar(rawPythonEnv)) {
      throw new InputValidationError(
        'Invalid CLOUDSDK_PYTHON: must not contain control characters.',
      );
    }
    const candidate = trimQuotes(rawPythonEnv);
    if (candidate.length > 0 && !WINDOWS_BATCH_EXT_RE.test(candidate)) {
      const hasNativeExt = WINDOWS_NATIVE_EXT_RE.test(candidate);
      const exts = hasNativeExt ? [''] : ['.com', '.exe'];
      if (hasPathSeparator(candidate)) {
        const match = await findRegularFileWithExts(candidate, exts);
        if (match) {
          return match;
        }
      } else {
        for (const dir of getWindowsPathDirs(env)) {
          const base = path.win32.join(dir, candidate);
          const match = await findRegularFileWithExts(base, exts);
          if (match) {
            return match;
          }
          if (
            !hasNativeExt &&
            (await findRegularFileWithExts(base, ['.bat', '.cmd']))
          ) {
            break;
          }
        }
      }
    }
  }

  const bundledPython = path.win32.join(
    sdkRoot,
    'platform',
    'bundledpython',
    'python.exe',
  );
  return (await isRegularFile(bundledPython)) ? bundledPython : undefined;
}

function assertSafeWindowsBatchValue(
  value: string,
  subject: string,
  hint: string,
  unsafeRe: RegExp,
): void {
  if (
    value.length === 0 ||
    hasAsciiControlChar(value) ||
    unsafeRe.test(value)
  ) {
    throw new InputValidationError(
      `Invalid ${subject}${hint}: Windows batch execution cannot safely pass empty values, whitespace, control characters, or cmd.exe metacharacters.`,
    );
  }
}

function assertSafeWindowsBatchInvocation(
  command: string,
  resolvedFile: string,
  args: readonly string[],
  isGcloud: boolean,
): void {
  const hint = isGcloud
    ? ' (configure CLOUDSDK_PYTHON or a space-free --temp_folder to run gcloud directly without cmd.exe)'
    : '';
  for (const target of resolvedFile === command
    ? [command]
    : [command, resolvedFile]) {
    assertSafeWindowsBatchValue(
      target,
      'command',
      hint,
      WINDOWS_BATCH_CMD_UNSAFE_RE,
    );
  }
  args.forEach((arg, i) =>
    assertSafeWindowsBatchValue(
      arg,
      `command argument at index ${i}`,
      hint,
      WINDOWS_BATCH_ARG_UNSAFE_RE,
    ),
  );
}

async function resolveGcloudWindowsInvocation({
  command,
  args,
  env,
}: {
  readonly command: string;
  readonly args: readonly string[];
  readonly env: Record<string, string | undefined>;
}): Promise<SpawnInvocation> {
  let firstBatchPath: string | undefined;

  if (hasPathSeparator(command)) {
    if (!WINDOWS_BATCH_EXT_RE.test(command)) {
      const nativePath = await findRegularFileWithExts(command, [
        '.com',
        '.exe',
      ]);
      if (nativePath) {
        return {file: nativePath, args: [...args], shell: false};
      }
    }
    firstBatchPath = command;
  } else {
    const isBatchCmd = WINDOWS_BATCH_EXT_RE.test(command);
    for (const dir of getWindowsPathDirs(env)) {
      const base = path.win32.join(dir, command);
      if (!isBatchCmd) {
        const nativePath = await findRegularFileWithExts(base, [
          '.com',
          '.exe',
        ]);
        if (nativePath) {
          return {file: nativePath, args: [...args], shell: false};
        }
      }
      const batchPath = await findRegularFileWithExts(
        base,
        isBatchCmd ? [''] : ['.bat', '.cmd'],
      );
      if (batchPath) {
        firstBatchPath = batchPath;
        break;
      }
    }
  }

  if (firstBatchPath !== undefined) {
    const sdkRoot = path.win32.dirname(path.win32.dirname(firstBatchPath));
    const gcloudPyPath = path.win32.join(sdkRoot, 'lib', 'gcloud.py');
    if (await isRegularFile(gcloudPyPath)) {
      const pythonPath = await resolveWindowsPythonExecutable(env, sdkRoot);
      if (pythonPath) {
        return {
          file: pythonPath,
          args: [...getWindowsPythonArgs(env), gcloudPyPath, ...args],
          shell: false,
        };
      }
    }
  }

  const fallbackFile = firstBatchPath ?? command;
  assertSafeWindowsBatchInvocation(command, fallbackFile, args, true);
  return {file: fallbackFile, args: [...args], shell: true};
}

async function resolveSpawnInvocation({
  command,
  args,
  options,
}: {
  readonly command: string;
  readonly args: readonly string[];
  readonly options?: SpawnOptions;
}): Promise<SpawnInvocation> {
  if (DISALLOWED_SPAWN_CONTROL_RE.test(command)) {
    throw new InputValidationError(
      'Invalid command: must not contain newlines or null bytes.',
    );
  }
  for (let i = 0; i < args.length; i++) {
    if (DISALLOWED_SPAWN_CONTROL_RE.test(args[i])) {
      throw new InputValidationError(
        `Invalid command argument at index ${i}: must not contain newlines or null bytes.`,
      );
    }
  }

  if (process.platform !== 'win32') {
    return {file: command, args: [...args], shell: false};
  }

  const env = options?.env ?? process.env;
  if (GCLOUD_COMMAND_RE.test(path.win32.basename(command))) {
    return resolveGcloudWindowsInvocation({command, args, env});
  }

  const pathDirs = getWindowsPathDirs(env);
  if (
    WINDOWS_NATIVE_EXT_RE.test(command) ||
    WINDOWS_BATCH_EXT_RE.test(command)
  ) {
    const resolved = hasPathSeparator(command)
      ? command
      : ((await findFirstOnPath(command, pathDirs)) ?? command);
    const isBatch = WINDOWS_BATCH_EXT_RE.test(command);
    if (isBatch) {
      assertSafeWindowsBatchInvocation(command, resolved, args, false);
    }
    return {file: resolved, args: [...args], shell: isBatch};
  }

  const bases = hasPathSeparator(command)
    ? [command]
    : pathDirs.map((dir) => path.win32.join(dir, command));
  for (const base of bases) {
    const nativePath = await findRegularFileWithExts(base, ['.com', '.exe']);
    if (nativePath) {
      return {file: nativePath, args: [...args], shell: false};
    }
    const batchPath = await findRegularFileWithExts(base, ['.bat', '.cmd']);
    if (batchPath) {
      assertSafeWindowsBatchInvocation(command, batchPath, args, false);
      return {file: batchPath, args: [...args], shell: true};
    }
  }

  return {file: command, args: [...args], shell: false};
}

async function runSpawn({
  command,
  args,
  options,
  captureOutput,
}: {
  readonly command: string;
  readonly args: readonly string[];
  readonly options: SpawnOptions;
  readonly captureOutput: boolean;
}): Promise<string> {
  const invocation = await resolveSpawnInvocation({command, args, options});
  return new Promise<string>((resolve, reject) => {
    let settled = false;
    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    const child = spawn(invocation.file, invocation.args, {
      ...options,
      shell: invocation.shell,
    });
    if (captureOutput) {
      child.stdout?.on('data', (chunk: Buffer | string) => {
        stdoutChunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      });
      child.stderr?.on('data', (chunk: Buffer | string) => {
        stderrChunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      });
    }
    child.on('close', (code: number | null) => {
      if (settled) {
        return;
      }
      settled = true;
      if (code === 0) {
        resolve(
          captureOutput ? Buffer.concat(stdoutChunks).toString('utf8') : '',
        );
      } else {
        const stderr = captureOutput
          ? Buffer.concat(stderrChunks).toString('utf8').trim()
          : '';
        reject(
          new Error(
            stderr
              ? `Command failed with exit code ${code}: ${stderr}`
              : `Command failed with exit code ${code}`,
          ),
        );
      }
    });
    child.on('error', (err: Error) => {
      if (settled) {
        return;
      }
      settled = true;
      reject(err);
    });
  });
}

export async function spawnAsync(
  command: string,
  args: string[],
  options: SpawnOptions = {},
): Promise<void> {
  await runSpawn({command, args, options, captureOutput: false});
}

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
   * Must support the server flags emitted by this CLI.
   */
  adkVersion?: string;
  /**
   * Programmatic option: when true (and `withUi` is false), appends
   * `--enable_dev_routes` to the container startup command. Intentionally not
   * exposed as a deploy CLI flag so production deployments do not expose
   * development routes by accident.
   */
  enableDevRoutes?: boolean;
}

// Matches bearerTokenAuthenticator's RFC 6750 printable non-whitespace ASCII rule.
const PRINTABLE_ASCII_TOKEN_RE = /^[\x21-\x7e]+$/;

/** Returns true if `value` contains any ASCII control character (0x00–0x1f or 0x7f), optionally allowing tab. */
function hasAsciiControlChar(value: string, allowTab = false): boolean {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if ((code <= 0x1f && !(allowTab && code === 0x09)) || code === 0x7f) {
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
    adkServerOptions.push(`--log_level=${shellQuote(options.logLevel)}`);
  }

  if (options.allowOrigins) {
    assertNoDockerfileNewline(options.allowOrigins, 'allowOrigins');
    adkServerOptions.push(
      `--allow_origins=${shellQuote(options.allowOrigins)}`,
    );
  }

  if (options.artifactServiceUri) {
    assertNoDockerfileNewline(options.artifactServiceUri, 'artifactServiceUri');
    adkServerOptions.push(
      `--artifact_service_uri=${shellQuote(options.artifactServiceUri)}`,
    );
  }

  if (options.sessionServiceUri) {
    assertNoDockerfileNewline(options.sessionServiceUri, 'sessionServiceUri');
    adkServerOptions.push(
      `--session_service_uri=${shellQuote(options.sessionServiceUri)}`,
    );
  }

  if (options.memoryServiceUri) {
    assertNoDockerfileNewline(options.memoryServiceUri, 'memoryServiceUri');
    adkServerOptions.push(
      `--memory_service_uri=${shellQuote(options.memoryServiceUri)}`,
    );
  }

  if (options.otelToCloud) {
    adkServerOptions.push('--otel_to_cloud');
  }

  if (options.a2a) {
    adkServerOptions.push('--a2a');
  }

  if (options.enableDevRoutes === true && !options.withUi) {
    adkServerOptions.push('--enable_dev_routes');
  }

  const envLines = [
    'ENV PATH="/home/myuser/.local/bin:$PATH"',
    'ENV GOOGLE_GENAI_USE_ENTERPRISE=1',
  ];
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
  if (!GCLOUD_CONFIG_PROPERTY_RE.test(property)) {
    throw new InputValidationError(
      'Invalid gcloud config property: must be a non-empty alphanumeric property path.',
    );
  }
  const stdout = await runSpawn({
    command: 'gcloud',
    args: ['config', 'get-value', property],
    options: {stdio: ['ignore', 'pipe', 'pipe']},
    captureOutput: true,
  });
  return stdout.trim();
}

function normalizePathForComparison(targetPath: string): string {
  return process.platform === 'darwin' || process.platform === 'win32'
    ? targetPath.toLowerCase()
    : targetPath;
}

function isSameOrAncestorPath(
  candidate: string,
  target: string,
  pathImpl: typeof path.posix,
): boolean {
  const rel = pathImpl.relative(
    normalizePathForComparison(candidate),
    normalizePathForComparison(target),
  );
  return (
    rel === '' ||
    (rel !== '..' &&
      !rel.startsWith(`..${pathImpl.sep}`) &&
      !pathImpl.isAbsolute(rel))
  );
}

function getErrorCode(err: unknown): string | undefined {
  return typeof err === 'object' &&
    err !== null &&
    'code' in err &&
    typeof err.code === 'string'
    ? err.code
    : undefined;
}

function stripTrailingSeparatorsAndDots(
  targetPath: string,
  pathImpl: typeof path.posix,
): string {
  const root = pathImpl.parse(targetPath).root;
  const isSep = (ch: string) =>
    ch === '/' || (pathImpl === path.win32 && ch === '\\');
  let end = targetPath.length;
  while (end > root.length) {
    if (isSep(targetPath[end - 1])) {
      end--;
    } else if (
      targetPath[end - 1] === '.' &&
      end >= 2 &&
      isSep(targetPath[end - 2])
    ) {
      end -= 2;
    } else {
      break;
    }
  }
  return end <= root.length ? root : targetPath.slice(0, end);
}

function toRawAbsolutePath(
  targetPath: string,
  pathImpl: typeof path.posix,
): string {
  if (targetPath === '') {
    return process.cwd();
  }
  if (pathImpl === path.win32) {
    return pathImpl.resolve(targetPath);
  }
  if (pathImpl.isAbsolute(targetPath)) {
    return targetPath;
  }
  const cwd = process.cwd();
  return cwd.endsWith(pathImpl.sep)
    ? `${cwd}${targetPath}`
    : `${cwd}${pathImpl.sep}${targetPath}`;
}

function handlePathError(err: unknown, allowMissing: boolean): void {
  const code = getErrorCode(err);
  if (code === 'ENOTDIR') {
    throw new InputValidationError(
      'Invalid --temp_folder: temporary folder path must not traverse an existing non-directory file.',
    );
  }
  if (code === 'ELOOP') {
    throw new InputValidationError(
      'Invalid --temp_folder: too many levels of symbolic links while resolving path.',
    );
  }
  if (!allowMissing || code !== 'ENOENT') {
    throw err;
  }
}

/**
 * Resolves `targetPath` through symlinks (including dangling symlinks and
 * uncreated descendants) by walking up to the nearest existing ancestor.
 */
async function resolveWithNearestExistingAncestor(
  targetPath: string,
  pathImpl: typeof path.posix,
  checkLeaf = false,
): Promise<{
  readonly resolvedPath: string;
  readonly leafNonDirectory: boolean;
}> {
  let current = targetPath;
  const trailingParts: string[] = [];
  let symlinkDepth = 0;

  for (let steps = 0; steps < MAX_RESOLUTION_STEPS; steps++) {
    try {
      const resolved = await fs.realpath(current);
      if (trailingParts.length === 0) {
        const stat = checkLeaf ? await fs.lstat(current) : undefined;
        return {
          resolvedPath: resolved,
          leafNonDirectory:
            stat !== undefined &&
            (stat.isSymbolicLink() || !stat.isDirectory()),
        };
      }
      const joined = pathImpl.join(resolved, ...trailingParts);
      if (!trailingParts.some((part) => part === '.' || part === '..')) {
        return {resolvedPath: joined, leafNonDirectory: false};
      }
      current = stripTrailingSeparatorsAndDots(joined, pathImpl);
      trailingParts.length = 0;
      continue;
    } catch (err: unknown) {
      handlePathError(err, true);
    }

    let isSymlink = false;
    try {
      isSymlink = (await fs.lstat(current)).isSymbolicLink();
    } catch (err: unknown) {
      handlePathError(err, true);
    }

    if (isSymlink) {
      if (trailingParts.length === 0) {
        return {resolvedPath: current, leafNonDirectory: true};
      }
      if (++symlinkDepth > MAX_SYMLINK_DEPTH) {
        throw new InputValidationError(
          'Invalid --temp_folder: too many levels of symbolic links while resolving path.',
        );
      }
      try {
        const linkTarget = await fs.readlink(current);
        const realParent = await fs.realpath(pathImpl.dirname(current));
        const resolvedTarget = pathImpl.resolve(realParent, linkTarget);
        current = stripTrailingSeparatorsAndDots(
          pathImpl.join(resolvedTarget, ...trailingParts),
          pathImpl,
        );
        trailingParts.length = 0;
        continue;
      } catch (err: unknown) {
        handlePathError(err, false);
      }
    }

    const parent = pathImpl.dirname(current);
    if (parent === current) {
      return {
        resolvedPath: pathImpl.join(current, ...trailingParts),
        leafNonDirectory: false,
      };
    }
    trailingParts.unshift(pathImpl.basename(current));
    current = parent;
  }

  throw new InputValidationError(
    'Invalid --temp_folder: path resolution exceeded maximum traversal depth.',
  );
}

interface ProtectedTempTarget {
  readonly targetPath: string;
  readonly label: string;
}

function assertPathNotProtectedTarget(
  candidate: string,
  targets: readonly ProtectedTempTarget[],
  pathImpl: typeof path.posix,
): void {
  if (pathImpl.parse(candidate).root === candidate) {
    throw new InputValidationError(
      'Invalid --temp_folder: cannot use filesystem root as temporary folder.',
    );
  }
  for (const {targetPath, label} of targets) {
    if (isSameOrAncestorPath(candidate, targetPath, pathImpl)) {
      throw new InputValidationError(
        `Invalid --temp_folder: cannot use ${label} as temporary folder.`,
      );
    }
  }
}

/** Options for {@link assertSafeTempFolder}. */
export interface AssertSafeTempFolderOptions {
  readonly tempFolder: string;
  readonly agentDir: string;
  readonly agentPath: string;
}

/**
 * Rejects catastrophic `--temp_folder` targets, symlink traversals across
 * `..`, and existing non-directory paths before `fs.rm` runs, returning the
 * validated resolved path.
 *
 * Resolves paths through symlinks (including dangling symlinks and missing
 * descendants) via upward-ancestor `realpath` while rejecting symlinks via
 * `lstat`, though path checks before `fs.rm` are not atomic against TOCTOU
 * races and are not a sandbox.
 */
export async function assertSafeTempFolder({
  tempFolder,
  agentDir,
  agentPath,
}: AssertSafeTempFolderOptions): Promise<string> {
  const pathImpl = getPlatformPath();
  const resolved = pathImpl.resolve(tempFolder);
  let homeDir = '';
  try {
    homeDir = os.homedir();
  } catch {
    // Ignore ERR_SYSTEM_ERROR when $HOME and passwd lookup are unavailable.
  }
  const tmpDir = os.tmpdir();
  const rawTargets: ProtectedTempTarget[] = [
    ...(homeDir ? [{targetPath: homeDir, label: 'home directory'}] : []),
    ...(tmpDir ? [{targetPath: tmpDir, label: 'system temp directory'}] : []),
    {targetPath: process.cwd(), label: 'current working directory'},
    {targetPath: agentDir, label: 'agent directory'},
    {targetPath: agentPath, label: 'agent path'},
  ].map(({targetPath, label}) => ({
    targetPath: pathImpl.resolve(targetPath),
    label: `${label} or its ancestor`,
  }));

  assertPathNotProtectedTarget(resolved, rawTargets, pathImpl);

  const normalizedInitial = stripTrailingSeparatorsAndDots(
    toRawAbsolutePath(tempFolder, pathImpl),
    pathImpl,
  );
  const {resolvedPath: realCandidate, leafNonDirectory} =
    await resolveWithNearestExistingAncestor(normalizedInitial, pathImpl, true);

  let lexicalLeafNonDirectory = false;
  let lexicalCandidate: string | undefined;
  if (/(?:^|[\\/])\.\.(?:[\\/]|$)/.test(normalizedInitial)) {
    lexicalCandidate = stripTrailingSeparatorsAndDots(
      pathImpl.resolve(normalizedInitial),
      pathImpl,
    );
    const lexicalResult = await resolveWithNearestExistingAncestor(
      lexicalCandidate,
      pathImpl,
      true,
    );
    if (
      normalizePathForComparison(realCandidate) !==
      normalizePathForComparison(lexicalResult.resolvedPath)
    ) {
      throw new InputValidationError(
        'Invalid --temp_folder: temporary folder path diverges from resolved path across a symbolic link and ".."; pass the resolved path without ".." instead.',
      );
    }
    lexicalLeafNonDirectory = lexicalResult.leafNonDirectory;
  }

  if (leafNonDirectory) {
    throw new InputValidationError(
      'Invalid --temp_folder: temporary folder path must not target an existing non-directory file.',
    );
  }

  const realTargets = await Promise.all(
    rawTargets.map(async ({targetPath, label}) => ({
      targetPath: await resolveWithNearestExistingAncestor(targetPath, pathImpl)
        .then((res) => res.resolvedPath)
        .catch(() => targetPath),
      label,
    })),
  );
  assertPathNotProtectedTarget(realCandidate, realTargets, pathImpl);

  if (
    lexicalCandidate !== undefined &&
    lexicalCandidate !== normalizedInitial &&
    lexicalLeafNonDirectory
  ) {
    throw new InputValidationError(
      'Invalid --temp_folder: temporary folder path must not target a symbolic link via ".."; pass the resolved directory path instead.',
    );
  }

  return realCandidate;
}
