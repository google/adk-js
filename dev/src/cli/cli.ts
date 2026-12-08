#! /usr/bin/env node
/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  Aclosing,
  allowFileUriPrefixes,
  BaseArtifactService,
  BaseMemoryService,
  BaseSessionService,
  createGcsEvalManagersFromUri,
  type DatabaseSessionServiceOptions,
  EvalCase,
  EvalMetric,
  EvalResult,
  EvalSet,
  EvalSetResultsManager,
  EvalSetsManager,
  EvalStatus,
  type FileUriPolicy,
  GcsEvalManagers,
  getArtifactServiceFromUri,
  getEvaluationCriteriaOrDefault,
  getSessionServiceFromUri,
  InMemoryMemoryService,
  InputValidationError,
  isApp,
  isBaseAgent,
  loadDotenvForAgent,
  loadEvalSetFromFile,
  LocalEvalSetResultsManager,
  LocalEvalSetsManager,
  LogLevel,
  logToTmpFolder,
  parseAndGetEvalsToRun,
  runEvals,
  setLogLevel as setAdkCoreLogLevel,
  setupAdkLogger,
  StreamingMode,
  VertexAiMemoryBankService,
  VertexAiRagMemoryService,
  VertexAiSessionService,
  walkToRootUntilFound,
} from '@google/adk';
import {Argument, Command, InvalidArgumentError, Option} from 'commander';
import dotenv from 'dotenv';
import * as fs from 'node:fs';
import * as path from 'node:path';
import {runConformanceRecord} from '../conformance/cli_record.js';
import {
  type ConformanceTestMode,
  runConformanceTest,
} from '../conformance/cli_test.js';
import {runIntegrationTests} from '../integration/run_integration_tests.js';
import {AdkApiServer} from '../server/adk_api_server.js';
import {AgentFile, FileModuleType} from '../utils/agent_loader.js';
import {getErrorMessage} from '../utils/error_utils.js';
import {getAbsolutePath} from '../utils/file_utils.js';
import {AdkLogger} from '../utils/logger.js';
import {redactUriPassword} from '../utils/redact_uri.js';
import {version} from '../version.js';
import {createAgent} from './cli_create.js';
import {runAgent} from './cli_run.js';
import {deployToAgentEngine} from './deploy/cli_deploy_agent_engine.js';
import {deployToCloudRun} from './deploy/cli_deploy_cloud_run.js';
import {
  deployToGke,
  GKE_SERVICE_TYPES,
  type GkeServiceType,
} from './deploy/cli_deploy_gke.js';

dotenv.config({quiet: true});

const LOG_LEVEL_MAP: Record<string, LogLevel> = {
  'debug': LogLevel.DEBUG,
  'info': LogLevel.INFO,
  'warn': LogLevel.WARN,
  'warning': LogLevel.WARN,
  'error': LogLevel.ERROR,
  'critical': LogLevel.ERROR,
};

const UNSUPPORTED_AGENT_ENGINE_AUTH_FLAGS = new Set([
  '--auth-token',
  '--auth_token',
  '--a2a-auth-token',
  '--a2a_auth_token',
  '--auth-token-secret',
  '--auth_token_secret',
  '--auth-token-secret-name',
  '--auth_token_secret_name',
  '--allow-unauthenticated-api',
  '--allow_unauthenticated_api',
  '--no-allow-unauthenticated-api',
  '--no-allow_unauthenticated_api',
]);

function resolveLogLevelName(
  options: {verbose?: boolean | string; log_level?: string},
  command?: Command,
): string {
  const logLevelSource = command?.getOptionValueSource(
    LOG_LEVEL_OPTION.attributeName(),
  );
  if (
    getBoolean(options.verbose) &&
    (logLevelSource === undefined || logLevelSource === 'default')
  ) {
    return 'debug';
  }

  return options.log_level ?? 'info';
}

function getLogLevelFromOptions(
  options: {
    verbose?: boolean | string;
    log_level?: string;
  },
  command?: Command,
): LogLevel {
  const normalizedLevel = resolveLogLevelName(options, command).toLowerCase();
  return Object.hasOwn(LOG_LEVEL_MAP, normalizedLevel)
    ? LOG_LEVEL_MAP[normalizedLevel]
    : LogLevel.INFO;
}

const AGENT_ENGINE_URI_SCHEME = 'agentengine://';

/** The Agent Engine that an `agentengine://` URI names. */
interface AgentEngineResource {
  projectId: string;
  location: string;
  agentEngineId: string;
}

/**
 * Parses an `agentengine://` URI.
 *
 * Accepts a bare resource ID, which reads the project and location from
 * `GOOGLE_CLOUD_PROJECT` and `GOOGLE_CLOUD_LOCATION`, or a full resource name
 * of the form
 * `projects/{project}/locations/{location}/reasoningEngines/{id}`.
 *
 * @param uri A URI that starts with `agentengine://`.
 * @returns The project, location, and Agent Engine ID.
 * @throws Error if the URI is empty or malformed, or a bare ID is given
 *     without the environment variables set.
 */
function parseAgentEngineUri(uri: string): AgentEngineResource {
  const uriPart = uri.slice(AGENT_ENGINE_URI_SCHEME.length);
  if (!uriPart || uriPart.trim() === '') {
    throw new Error(
      'Agent engine resource name or resource id cannot be empty.',
    );
  }
  if (!uriPart.includes('/')) {
    const projectId = process.env['GOOGLE_CLOUD_PROJECT'];
    const location = process.env['GOOGLE_CLOUD_LOCATION'];
    if (!projectId || !location) {
      throw new Error('GOOGLE_CLOUD_PROJECT or GOOGLE_CLOUD_LOCATION not set.');
    }
    return {projectId, location, agentEngineId: uriPart};
  }

  const segments = uriPart.split('/');
  const [projects, projectId, locations, location, engines, agentEngineId] =
    segments;
  if (
    segments.length !== 6 ||
    projects !== 'projects' ||
    !projectId ||
    locations !== 'locations' ||
    !location ||
    engines !== 'reasoningEngines' ||
    !agentEngineId
  ) {
    throw new Error(
      'Agent engine resource name is mal-formatted. It should be of format: projects/{project_id}/locations/{location}/reasoningEngines/{resource_id}',
    );
  }
  return {projectId, location, agentEngineId};
}

/** Options that select the session service the CLI commands use. */
export interface SessionServiceOptions {
  sessionServiceUri?: string;
  sessionDbOptions?: DatabaseSessionServiceOptions;
  baseDir?: string;
}

/**
 * Resolves a session service instance from command options or URI.
 * @param optionsOrUri Command options containing `sessionServiceUri` or a URI string.
 * @param baseDir Optional directory to load `.env` from before resolving GCP-backed services.
 * @returns An instance of {@link BaseSessionService}.
 */
export function getSessionServiceFromOptions(
  optionsOrUri?: SessionServiceOptions | string,
  baseDir?: string,
): BaseSessionService {
  let uri: string | undefined;
  let sessionDbOptions: DatabaseSessionServiceOptions | undefined;
  let dir = baseDir;

  if (typeof optionsOrUri === 'string') {
    uri = optionsOrUri;
  } else if (optionsOrUri) {
    uri = optionsOrUri.sessionServiceUri;
    sessionDbOptions = optionsOrUri.sessionDbOptions;
    dir = optionsOrUri.baseDir ?? dir;
  }

  if (dir) {
    loadDotenvFromDirectory(dir);
  }

  if (uri && uri.startsWith(AGENT_ENGINE_URI_SCHEME)) {
    return new VertexAiSessionService(parseAgentEngineUri(uri));
  }

  return getSessionServiceFromUri(
    uri || process.env.DATABASE_URL || 'memory://',
    sessionDbOptions,
  );
}

function getArtifactServiceFromOptions(options: {
  artifact_service_uri?: string;
}): BaseArtifactService | undefined {
  return getArtifactServiceFromUri(
    options['artifact_service_uri'] || 'memory://',
  );
}

function loadDotenvFromDirectory(dir: string): void {
  try {
    const dotenvFilePath = walkToRootUntilFound(path.resolve(dir));
    if (dotenvFilePath && fs.existsSync(dotenvFilePath)) {
      dotenv.config({path: dotenvFilePath, override: true, quiet: true});
    }
  } catch {
    // Ignore error loading .env
  }
}

export interface MemoryServiceOptions {
  memoryServiceUri?: string;
  baseDir?: string;
}

/**
 * Resolves a memory service instance from command options or URI.
 * @param optionsOrUri Command options containing `memoryServiceUri` or a URI string.
 * @param baseDir Optional directory to load `.env` from before resolving GCP-backed services.
 * @returns An instance of {@link BaseMemoryService}.
 */
export function getMemoryServiceFromOptions(
  optionsOrUri?: MemoryServiceOptions | string,
  baseDir?: string,
): BaseMemoryService {
  let uri: string | undefined;
  let dir = baseDir;

  if (typeof optionsOrUri === 'string') {
    uri = optionsOrUri;
  } else if (optionsOrUri) {
    uri = optionsOrUri.memoryServiceUri;
    dir = optionsOrUri.baseDir ?? dir;
  }

  if (dir) {
    loadDotenvFromDirectory(dir);
  }

  if (!uri || uri === 'memory://') {
    return new InMemoryMemoryService();
  }

  if (uri.startsWith('rag://')) {
    const uriPart = uri.slice('rag://'.length);
    if (!uriPart || uriPart.trim() === '') {
      throw new Error('Rag corpus can not be empty.');
    }
    if (uriPart.includes('/')) {
      const parts = uriPart.split('/');
      if (
        parts.length !== 6 ||
        parts[0] !== 'projects' ||
        !parts[1] ||
        parts[2] !== 'locations' ||
        !parts[3] ||
        parts[4] !== 'ragCorpora' ||
        !parts[5]
      ) {
        throw new Error(
          `Malformed RAG corpus resource name: ${redactUriPassword(uri)}. Expected a bare corpus ID or 'projects/{project}/locations/{location}/ragCorpora/{id}'.`,
        );
      }
    }
    return new VertexAiRagMemoryService({ragCorpus: uriPart});
  }

  if (uri.startsWith(AGENT_ENGINE_URI_SCHEME)) {
    return new VertexAiMemoryBankService(parseAgentEngineUri(uri));
  }

  throw new Error(`Unsupported memory service URI: ${redactUriPassword(uri)}`);
}

/**
 * Builds the GCS eval managers that `--eval_storage_uri` names, or returns
 * `undefined` when the option is not set.
 */
async function getEvalManagersFromOptions(options: {
  eval_storage_uri?: string;
}): Promise<GcsEvalManagers | undefined> {
  const uri = options['eval_storage_uri'];
  return uri ? createGcsEvalManagersFromUri(uri) : undefined;
}

/**
 * Reads an eval set by ID from `evalSetsManager`.
 *
 * @throws Error if the eval set does not exist.
 */
async function getStoredEvalSet({
  evalSetsManager,
  appName,
  evalSetId,
}: {
  evalSetsManager: EvalSetsManager;
  appName: string;
  evalSetId: string;
}): Promise<EvalSet> {
  const evalSet = await evalSetsManager.getEvalSet(appName, evalSetId);
  if (!evalSet) {
    throw new Error(
      `Eval set '${evalSetId}' was not found in the eval storage for app '${appName}'.`,
    );
  }
  return evalSet;
}

const EVAL_AGENT_ENTRY_STEMS = ['app', 'agent', 'index'] as const;
const EVAL_AGENT_ENTRY_EXTENSIONS = [
  '.js',
  '.ts',
  '.mjs',
  '.cjs',
  '.mts',
  '.cts',
] as const;

function isExistingFile(filePath: string): boolean {
  return fs.existsSync(filePath) && fs.statSync(filePath).isFile();
}

function resolveEvalAgentFilePath(absAgentPath: string): string {
  if (fs.existsSync(absAgentPath) && fs.statSync(absAgentPath).isDirectory()) {
    for (const stem of EVAL_AGENT_ENTRY_STEMS) {
      for (const ext of EVAL_AGENT_ENTRY_EXTENSIONS) {
        const candidate = path.join(absAgentPath, `${stem}${ext}`);
        if (isExistingFile(candidate)) {
          return candidate;
        }
      }
    }
    throw new Error(
      `No agent entry file (app, agent, or index) found in directory ${absAgentPath}.`,
    );
  }
  return absAgentPath;
}

/**
 * Loads the eval cases that `adk eval` runs, keyed by eval set ID.
 *
 * All keys of `evalSetToEvals` must be either existing regular files or eval
 * set IDs (mixing the two throws an error). Existing files take precedence over
 * eval set IDs with the same name; otherwise `evalSetsManager` reads each ID
 * from storage. An empty case list runs every case of the eval set.
 */
async function loadEvalCasesToRun({
  evalSetToEvals,
  evalSetsManager,
  appName,
}: {
  evalSetToEvals: Record<string, string[]>;
  evalSetsManager?: EvalSetsManager;
  appName: string;
}): Promise<Record<string, EvalCase[]>> {
  const keys = Object.keys(evalSetToEvals);
  if (keys.length === 0) {
    return Object.create(null);
  }
  const existingFiles = keys.map((key) => isExistingFile(getAbsolutePath(key)));
  const hasExistingFile = existingFiles.some(Boolean);
  const hasNonExistingFile = existingFiles.some((isFile) => !isFile);
  if (hasExistingFile && hasNonExistingFile) {
    const firstNonFile = keys.find((_, i) => !existingFiles[i]);
    throw new Error(
      `Mixing eval set file paths and eval set IDs is not allowed: '${firstNonFile}' is not an existing file.`,
    );
  }
  const readFromStore = evalSetsManager !== undefined && !hasExistingFile;
  const evalSets = await Promise.all(
    keys.map(async (key) =>
      readFromStore
        ? getStoredEvalSet({evalSetsManager, appName, evalSetId: key})
        : loadEvalSetFromFile(getAbsolutePath(key), key),
    ),
  );
  const evalCasesByEvalSetId: Record<string, EvalCase[]> = Object.create(null);
  evalSets.forEach((evalSet, i) => {
    const evalsToRun = evalSetToEvals[keys[i]];
    evalCasesByEvalSetId[evalSet.evalSetId] =
      evalsToRun.length > 0
        ? evalSet.evalCases.filter((e) => evalsToRun.includes(e.evalId))
        : evalSet.evalCases;
  });
  return evalCasesByEvalSetId;
}

function getAgentFileOptions(options: {
  compile?: boolean;
  bundle?: boolean;
  file_type?: string;
  // Minification destroys stack traces, so it is opt-in and reserved for
  // deployment bundles where the artifact size matters more than a readable
  // trace. Local commands (run/eval/web/api_server) keep readable output.
  minify?: boolean;
}) {
  return {
    compile: getBoolean(options['compile']),
    bundle: getBoolean(options['bundle']),
    minify: getBoolean(options['minify']),
    moduleType: options['file_type'] as FileModuleType | undefined,
  };
}

function getBoolean(option?: string | boolean): boolean {
  if (typeof option === 'boolean') {
    return option;
  }

  if (typeof option === 'string') {
    return option === 'true' || option === '1';
  }

  return false;
}

/**
 * Splits a comma-separated --extra_plugins argument and appends trimmed,
 * non-empty entries across repeated flags.
 */
function parseExtraPluginsOption(
  value: string,
  previous: string[] = [],
): string[] {
  const parsed = value
    .split(',')
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);
  return [...previous, ...parsed];
}

const STREAMING_MODE_VALUES: readonly StreamingMode[] = [
  StreamingMode.NONE,
  StreamingMode.SSE,
  StreamingMode.BIDI,
];

function parseStreamingMode(value: string): StreamingMode {
  const normalized = value.toLowerCase();
  const matched = STREAMING_MODE_VALUES.find(
    (mode) => mode.toLowerCase() === normalized,
  );
  if (!matched) {
    throw new InvalidArgumentError(
      `Unknown streaming mode '${value}'. Expected one of: ${STREAMING_MODE_VALUES.join(', ')}.`,
    );
  }
  return matched;
}

function parseConformanceTestMode(value: string): ConformanceTestMode {
  const normalized = value.toLowerCase();
  if (normalized === 'replay' || normalized === 'live') {
    return normalized;
  }
  throw new InvalidArgumentError(
    `Invalid conformance test mode '${value}'. Expected 'replay' or 'live'.`,
  );
}

function getErrnoCode(error: unknown): string | undefined {
  if (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    typeof error.code === 'string'
  ) {
    return error.code;
  }
  return undefined;
}

function resolveConformanceDirectoryPaths(
  rawPaths: readonly string[],
): string[] {
  if (rawPaths.length === 0) {
    return [path.resolve('tests')];
  }

  const resolvedPaths: string[] = [];
  for (const rawPath of rawPaths) {
    const resolved = path.resolve(rawPath);
    let stat: fs.Stats;
    try {
      stat = fs.statSync(resolved);
    } catch (error: unknown) {
      const code = getErrnoCode(error);
      if (code === 'ENOENT' || code === 'ENOTDIR') {
        throw new InputValidationError(
          `Conformance path does not exist: ${resolved}`,
        );
      }
      throw error;
    }
    if (!stat.isDirectory()) {
      throw new InputValidationError(
        `Conformance path is not a directory: ${resolved}`,
      );
    }
    resolvedPaths.push(resolved);
  }
  return resolvedPaths;
}

function resolveReportDir(reportDir: string): string {
  if (reportDir.trim().length === 0) {
    throw new InputValidationError(
      'reportDir must be a non-empty directory path.',
    );
  }
  const resolved = path.resolve(reportDir);
  if (fs.existsSync(resolved) && fs.statSync(resolved).isFile()) {
    throw new InputValidationError(
      `Report directory path is not a directory: ${resolved}`,
    );
  }
  return resolved;
}

interface ServerCommandOptions {
  host?: string;
  port?: string;
  allow_origins?: string;
  allowed_hosts?: string;
  allowed_file_uri_prefixes?: string;
  verbose?: boolean | string;
  log_level?: string;
  session_service_uri?: string;
  artifact_service_uri?: string;
  memory_service_uri?: string;
  eval_storage_uri?: string;
  otel_to_cloud?: string | boolean;
  compile?: boolean;
  bundle?: boolean;
  file_type?: string;
  a2a?: string | boolean;
  a2a_auth_token?: string;
  auth_token?: string;
  allow_unauthenticated_api?: string | boolean;
  enable_dev_routes?: string | boolean;
  reload_agents?: string | boolean;
  extra_plugins?: string[];
}

/**
 * Splits the comma-separated --allowed_hosts value into a list, dropping
 * empty/whitespace-only entries. An unset or empty option yields undefined
 * rather than [], so it composes with ServerOptions.allowedHosts?: string[]
 * without callers needing to special-case "no value provided".
 */
function getAllowedHosts(option?: string): string[] | undefined {
  if (!option) {
    return undefined;
  }
  const hosts = option
    .split(',')
    .map((host) => host.trim())
    .filter(Boolean);
  return hosts.length > 0 ? hosts : undefined;
}

/**
 * Parses `--allowed_file_uri_prefixes` into a {@link FileUriPolicy}, or returns
 * `undefined` when the flag is omitted so `ADK_ALLOWED_FILE_URI_PREFIXES`
 * fallback still applies.
 */
function getAllowedFileUriPolicy(option?: string): FileUriPolicy | undefined {
  if (option === undefined) {
    return undefined;
  }
  const prefixes = option
    .split(',')
    .map((prefix) => prefix.trim())
    .filter((prefix) => prefix.length > 0);
  return allowFileUriPrefixes(prefixes);
}

interface CommandWithRawArgs extends Command {
  rawArgs?: readonly string[];
}

function getRootRawArgs(command: Command): readonly string[] {
  let current: Command = command;
  while (current.parent) {
    current = current.parent;
  }
  const rootWithRawArgs: CommandWithRawArgs = current;
  return Array.isArray(rootWithRawArgs.rawArgs) ? rootWithRawArgs.rawArgs : [];
}

function consumesNextToken(
  command: Command,
  token: string,
  nextToken: string | undefined,
): boolean {
  if (!token.startsWith('-') || token.length <= 1 || token.includes('=')) {
    return false;
  }
  let matched: Option | undefined;
  if (token.startsWith('--') || token.length === 2) {
    matched = command.options.find(
      (opt) => opt.long === token || opt.short === token,
    );
  } else {
    for (let idx = 1; idx < token.length; idx++) {
      const candidate = command.options.find(
        (opt) => opt.short === `-${token[idx]}`,
      );
      if (!candidate) {
        return false;
      }
      if (candidate.required || candidate.optional) {
        if (idx < token.length - 1) {
          return false;
        }
        matched = candidate;
        break;
      }
    }
  }
  if (!matched) {
    return false;
  }
  if (matched.required) {
    return true;
  }
  return Boolean(
    matched.optional &&
    nextToken !== undefined &&
    (!nextToken.startsWith('-') || nextToken.length === 1),
  );
}

function parseStrictOptionalNumber(value: unknown): number | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (typeof value !== 'string') {
    return Number.NaN;
  }
  const trimmed = value.trim();
  return /^\d+$/.test(trimmed) ? Number(trimmed) : Number.NaN;
}

function findSeparatorIndexInCommandRawArgs(
  command: Command,
  rawArgs: readonly string[],
): number | undefined {
  if (rawArgs.length === 0) {
    return undefined;
  }
  const cmdNames = new Set([command.name(), ...command.aliases()]);
  const deployIdx = rawArgs.indexOf('deploy');
  const cmdStartIndex = rawArgs.findIndex(
    (arg, idx) => idx > deployIdx && cmdNames.has(arg),
  );
  if (cmdStartIndex === -1) {
    return undefined;
  }
  for (let i = cmdStartIndex + 1; i < rawArgs.length; i++) {
    const arg = rawArgs[i];
    if (arg === '--') {
      return i;
    }
    if (consumesNextToken(command, arg, rawArgs[i + 1])) {
      i++;
    }
  }
  return -1;
}

function resolveCloudRunCommandArgs(command: Command): {
  agentPath: string;
  extraGcloudArgs: string[];
} {
  const rawArgs = getRootRawArgs(command);
  const rawSepIndex = findSeparatorIndexInCommandRawArgs(command, rawArgs);
  let beforeSep: string[];
  let afterSep: string[];

  if (rawSepIndex !== undefined) {
    if (rawSepIndex !== -1) {
      const afterCount = rawArgs.length - rawSepIndex - 1;
      const splitIndex = Math.max(0, command.args.length - afterCount);
      const beforeEnd =
        splitIndex > 0 && command.args[splitIndex - 1] === '--'
          ? splitIndex - 1
          : splitIndex;
      beforeSep = command.args.slice(0, beforeEnd);
      afterSep = command.args.slice(splitIndex);
    } else {
      beforeSep = [...command.args];
      afterSep = [];
    }
  } else {
    const cmdSepIndex = command.args.indexOf('--');
    if (cmdSepIndex !== -1) {
      beforeSep = command.args.slice(0, cmdSepIndex);
      afterSep = command.args.slice(cmdSepIndex + 1);
    } else {
      beforeSep = [...command.args];
      afterSep = [];
    }
  }

  const positionalArgs: string[] = [];
  const beforeFlags: string[] = [];
  for (const arg of beforeSep) {
    if (arg.startsWith('-')) {
      beforeFlags.push(arg);
    } else {
      positionalArgs.push(arg);
    }
  }

  if (positionalArgs.length > 1) {
    throw new InputValidationError(
      'Unexpected positional arguments before "--". Provide at most one [agents_dir] and pass extra gcloud flag values with "=" or after "--".',
    );
  }

  return {
    agentPath:
      positionalArgs.length === 1
        ? getAbsolutePath(positionalArgs[0])
        : process.cwd(),
    extraGcloudArgs: [...beforeFlags, ...afterSep],
  };
}

const AGENT_DIR_ARGUMENT = new Argument(
  '[agents_dir]',
  'Agent file or directory of agents to serve. For directory the internal structure should be agents_dir/{agentName}.js or agents_dir/{agentName}/agent.js. Agent file should has export of the rootAgent as instance of BaseAgent (e.g LlmAgent) or a Workflow',
).default(process.cwd());
const HOST_OPTION = new Option(
  '-h, --host <string>',
  'Optional. The binding host of the server',
).default('localhost');
const PORT_OPTION = new Option(
  '-p, --port <number>',
  'Optional. The port of the server. Default: 8000',
).default('8000');
const ORIGINS_OPTION = new Option(
  '--allow-origins, --allow_origins <string>',
  'Optional. Comma-separated list of origins allowed to send cross-origin ' +
    "requests to the server. Each origin's host is also accepted by the " +
    'DNS-rebinding guard.',
).default('');
const ALLOWED_HOSTS_OPTION = new Option(
  '--allowed-hosts, --allowed_hosts <string>',
  'Optional. Comma-separated list of additional Host header values the ' +
    'DNS-rebinding guard accepts, independent of --allow_origins. Use ' +
    'this to widen the guard for a reverse proxy in front of a ' +
    'loopback-bound server without opening --allow_origins to "*".',
).default('');
const ALLOWED_FILE_URI_PREFIXES_OPTION = new Option(
  '--allowed-file-uri-prefixes, --allowed_file_uri_prefixes <prefixes>',
  'Optional. Comma-separated list of URI prefixes allowed in caller-supplied ' +
    'fileData.fileUri parts (for example, ' +
    '"gs://my-public-uploads/,https://generativelanguage.googleapis.com/v1beta/files/"). ' +
    'Can also be set via the ADK_ALLOWED_FILE_URI_PREFIXES environment variable. ' +
    'By default, all caller-supplied fileData.fileUri parts are rejected.',
);
const VERBOSE_OPTION = new Option(
  '-v, --verbose',
  'Optional. Log at debug level. Shorthand for --log_level debug',
).default(false);
const LOG_LEVEL_OPTION = new Option(
  '--log-level, --log_level <string>',
  'Optional. The log level of the server',
).default('info');
const SESSION_SERVICE_URI_OPTION = new Option(
  '--session-service-uri, --session_service_uri <string>',
  'Optional. The URI of the session service. Supported URIs: agentengine://<agent_engine> for Agent Engine session service, memory:// for in-memory session service.',
);
const ARTIFACT_SERVICE_URI_OPTION = new Option(
  '--artifact-service-uri, --artifact_service_uri <string>',
  'Optional. The URI of the artifact service. Supported URIs: gs://<bucket name> for GCS artifact service.',
);
const MEMORY_SERVICE_URI_OPTION = new Option(
  '--memory-service-uri, --memory_service_uri <string>',
  'Optional. The URI of the memory service. Supported URIs: rag://<rag_corpus_id> for Vertex AI RAG memory service, agentengine://<agent_engine> for Agent Engine memory service, memory:// for in-memory.',
);

/**
 * Adds ADK services options (--session_service_uri, --artifact_service_uri, --memory_service_uri) to a command.
 * @param cmd The command to configure.
 * @returns The configured command.
 */
export function adkServicesOptions(cmd: Command): Command {
  return cmd
    .addOption(SESSION_SERVICE_URI_OPTION)
    .addOption(ARTIFACT_SERVICE_URI_OPTION)
    .addOption(MEMORY_SERVICE_URI_OPTION);
}
const EVAL_STORAGE_URI_OPTION = new Option(
  '--eval-storage-uri, --eval_storage_uri <string>',
  'Optional. The evals storage URI to store agent evals, supported URIs: gs://<bucket name>.',
);
const OTEL_TO_CLOUD_OPTION = new Option(
  '--otel-to-cloud, --otel_to_cloud [boolean]',
  'Optional. Whether to write OpenTelemetry data to Google Cloud Observability services (Cloud Trace, Cloud Logging, and Cloud Monitoring).',
).default(false);
const EXTRA_PLUGINS_OPTION = new Option(
  '--extra-plugins, --extra_plugins <string>',
  'Optional. Comma-separated list of extra plugin classes or instances to enable (e.g., @google/adk#LoggingPlugin or ./my_plugin.js#MyPlugin; relative paths resolve against agents_dir, or its parent directory for a single agent file).',
).argParser(parseExtraPluginsOption);
const COMPILE_AGENT_FILE = new Option(
  '--compile [boolean]',
  'Optional. Whether to compile ts agent file to js before execution',
).default(true);
const BUNDLE_AGENT_FILE = new Option(
  '--bundle [boolean]',
  'Optional. Whether to inline the agent file dependencies into a single ' +
    'bundle before execution. Deploy commands also minify the bundle; ' +
    'local commands keep readable output.',
).default(true);
const A2A_OPTION = new Option(
  '--a2a [boolean]',
  'Optional. Whether to enable A2A for web/api server. Default: false',
).default(false);
const A2A_AUTH_TOKEN_OPTION = new Option(
  '--a2a-auth-token, --a2a_auth_token <string>',
  'Optional. Shared bearer token used to authenticate the A2A surface. Callers must send "Authorization: Bearer <token>". Can also be set via the ADK_A2A_AUTH_TOKEN environment variable. If unset, falls back to --auth_token / ADK_AUTH_TOKEN when configured.',
);
const AUTH_TOKEN_OPTION = new Option(
  '--auth-token, --auth_token <string>',
  'Optional. Shared bearer token used to authenticate incoming HTTP API requests (and A2A requests when --a2a_auth_token is unset). Callers must send "Authorization: Bearer <token>". Can also be set via the ADK_AUTH_TOKEN environment variable. Note: the bundled dev UI does not send bearer tokens, so adk web --auth_token is meant for API clients only.',
);
const ALLOW_UNAUTHENTICATED_API_OPTION = new Option(
  '--allow-unauthenticated-api, --allow_unauthenticated_api',
  'Optional. Explicit escape hatch allowing the server to bind to a non-loopback host without authentication configured. Default: false',
).default(false);
const ENABLE_DEV_ROUTES_OPTION = new Option(
  '--enable-dev-routes, --enable_dev_routes',
  'Optional. Expose development, debug trace, graph, and evaluation routes on the API server. Default: false',
).default(false);
const A2A_AUTH_TOKEN_DEPLOY_OPTION = new Option(
  '--a2a-auth-token, --a2a_auth_token <string>',
  'Optional. Shared bearer token used to authenticate the deployed A2A surface. Callers must send "Authorization: Bearer <token>". Sent as ADK_A2A_AUTH_TOKEN (via Cloud Run environment variables or a Kubernetes Secret on GKE) and never written into the image. If unset, falls back to --auth_token / ADK_AUTH_TOKEN when configured.',
);
const AUTH_TOKEN_DEPLOY_OPTION = new Option(
  '--auth-token, --auth_token <string>',
  'Optional. Shared bearer token used to authenticate the deployed HTTP API (and A2A when --a2a_auth_token is unset). Sent as ADK_AUTH_TOKEN via runtime configuration and never written into the image.',
);
const AUTH_TOKEN_SECRET_DEPLOY_OPTION = new Option(
  '--auth-token-secret, --auth_token_secret <secret:version>',
  'Optional. Secret Manager reference (<secret>:<version> or projects/<project>/secrets/<secret>:<version>) mounted as ADK_AUTH_TOKEN on Cloud Run via --update-secrets. If the service previously set ADK_AUTH_TOKEN via --auth_token, remove that environment variable first (gcloud run services update <service> --remove-env-vars=ADK_AUTH_TOKEN) before switching.',
);
const AUTH_TOKEN_SECRET_NAME_DEPLOY_OPTION = new Option(
  '--auth-token-secret-name, --auth_token_secret_name <string>',
  'Optional. Name of an existing Kubernetes Secret containing an ADK_AUTH_TOKEN key to mount on GKE instead of generating a new Secret.',
);
const RELOAD_AGENTS_OPTION = new Option(
  '--reload-agents, --reload_agents [boolean]',
  'Optional. Watch agent files for changes and automatically reload them. Default: false. To see any changes to your agent file, you need to initiate a new agent run.',
).default(false);
const AGENT_FILE_MODULE_TYPE = new Option(
  '--file-type, --file_type <string>',
  'Optional. ',
);
AGENT_FILE_MODULE_TYPE.argChoices = [FileModuleType.CJS, FileModuleType.ESM];

// Reusable deployment CLI option constants
export const PROJECT_DEPLOY_OPTION = new Option(
  '--project [string]',
  'Optional. Google Cloud project to deploy the agent. If not set, default project from gcloud config is used',
);
export const REGION_DEPLOY_OPTION = new Option(
  '--region [string]',
  'Optional. Google Cloud region to deploy the agent. If not set, default run/region from gcloud config is used',
);
export const PROJECT_AGENT_ENGINE_DEPLOY_OPTION = new Option(
  '--project [string]',
  'Optional. Google Cloud project to deploy the agent. It will override GOOGLE_CLOUD_PROJECT in the .env file (if it exists). If not set, default project from gcloud config is used',
);
export const REGION_AGENT_ENGINE_DEPLOY_OPTION = new Option(
  '--region [string]',
  'Optional. Google Cloud region to deploy the agent. It will override GOOGLE_CLOUD_LOCATION in the .env file (if it exists). If not set, default run/region from gcloud config is used',
);
export const ADK_VERSION_OPTION = new Option(
  '--adk-version, --adk_version [string]',
  'Optional. Version or dist-tag of @google/adk-devtools to install in the deployed image. Must support the server flags emitted by this CLI (such as --allow_unauthenticated_api, injected by default on agent_engine without ADK_AUTH_TOKEN).',
).default(version, `${version}, this CLI's version`);
export const WITH_UI_OPTION = new Option(
  '--with-ui, --with_ui [boolean]',
  'Optional. Deploy ADK Web UI if set. (default: deploy ADK API server only)',
).default(false);
export const DISPLAY_NAME_OPTION = new Option(
  '--display-name, --display_name [string]',
  'Optional. The display name for the Reasoning Engine. Defaults to agent directory name.',
);
export const DESCRIPTION_OPTION = new Option(
  '--description [string]',
  'Optional. The description for the Reasoning Engine.',
);
export const REPOSITORY_DEPLOY_OPTION = new Option(
  '--repository [string]',
  'Optional. Artifact Registry repository name to push docker images. Required for agent_engine deploy.',
);
export const STAGING_BUCKET_DEPLOY_OPTION = new Option(
  '--staging-bucket, --staging_bucket [string]',
  'Optional. Google Cloud Storage bucket name (no gs:// prefix) used for deployment staging. Cloud Build logs are written to gs://<staging_bucket>/logs. If not set, gs://<project>_cloudbuild/logs is used.',
);
export const AGENT_ENGINE_ID_OPTION = new Option(
  '--agent-engine-id, --agent_engine_id [id]',
  'Optional. ID of the Agent Engine instance to update if it exists (default: undefined, which means a new instance will be created). If project and region are set, this should be the resource ID or the full resource name (projects/.../locations/.../reasoningEngines/...).',
);
export const MIN_INSTANCES_OPTION = new Option(
  '--min-instances, --min_instances [number]',
  'Optional. The minimum number of application instances that will be kept running at all times. Default: 1.',
);
export const MAX_INSTANCES_OPTION = new Option(
  '--max-instances, --max_instances [number]',
  'Optional. The maximum number of application instances that can be launched to handle increased traffic. Default: 10.',
);
export const AGENT_ENGINE_CONFIG_FILE_OPTION = new Option(
  '--agent-engine-config-file, --agent_engine_config_file <string>',
  'Optional. The filepath to the `.agent_engine_config.json` file to use. The values in this file will be overridden by the values set by other flags. (default: the `.agent_engine_config.json` file in the `agent` directory, if any.)',
);

/**
 * Creates the ADK CLI program.
 * @returns The ADK CLI program.
 */
export function createProgram(): Command {
  const logger = new AdkLogger({
    label: 'ADK CLI',
    colorize: {all: true},
  });

  const program = new Command('ADK CLI');

  // Commander copies this setting into a subcommand when the subcommand is
  // created, so it has to be set before the commands below are registered.
  program.showHelpAfterError();
  program.enablePositionalOptions();

  program
    .addOption(new Option('-v, --version', 'Get ADK CLI version'))
    .action(() => {
      console.log(version);
    });

  const webCommand = program
    .command('web')
    .description('Start ADK web server')
    .addArgument(AGENT_DIR_ARGUMENT)
    .addOption(HOST_OPTION)
    .addOption(PORT_OPTION)
    .addOption(ORIGINS_OPTION)
    .addOption(ALLOWED_HOSTS_OPTION)
    .addOption(ALLOWED_FILE_URI_PREFIXES_OPTION)
    .addOption(VERBOSE_OPTION)
    .addOption(LOG_LEVEL_OPTION);
  adkServicesOptions(webCommand)
    .addOption(EVAL_STORAGE_URI_OPTION)
    .addOption(OTEL_TO_CLOUD_OPTION)
    .addOption(COMPILE_AGENT_FILE)
    .addOption(BUNDLE_AGENT_FILE)
    .addOption(AGENT_FILE_MODULE_TYPE)
    .addOption(A2A_OPTION)
    .addOption(A2A_AUTH_TOKEN_OPTION)
    .addOption(AUTH_TOKEN_OPTION)
    .addOption(ALLOW_UNAUTHENTICATED_API_OPTION)
    .addOption(RELOAD_AGENTS_OPTION)
    .addOption(EXTRA_PLUGINS_OPTION)
    .action(
      async (
        agentsDir: string,
        options: ServerCommandOptions,
        command: Command,
      ) => {
        const logLevel = getLogLevelFromOptions(options, command);
        setupAdkLogger(logLevel);

        try {
          const absAgentsDir = getAbsolutePath(agentsDir);
          loadDotenvFromDirectory(absAgentsDir);
          const fileUriPolicy = getAllowedFileUriPolicy(
            options.allowed_file_uri_prefixes,
          );

          const server = new AdkApiServer({
            logLevel,
            agentsDir: absAgentsDir,
            host: options.host,
            port: parseInt(options.port ?? '8000', 10),
            serveDebugUI: true,
            allowOrigins: options.allow_origins,
            allowedHosts: getAllowedHosts(options.allowed_hosts),
            ...(fileUriPolicy !== undefined ? {fileUriPolicy} : {}),
            sessionService: getSessionServiceFromOptions(
              {sessionServiceUri: options.session_service_uri},
              absAgentsDir,
            ),
            artifactService: getArtifactServiceFromOptions(options),
            memoryService: getMemoryServiceFromOptions(
              {memoryServiceUri: options.memory_service_uri},
              absAgentsDir,
            ),
            ...(await getEvalManagersFromOptions(options)),
            otelToCloud: getBoolean(options.otel_to_cloud),
            agentFileLoadOptions: getAgentFileOptions(options),
            a2a: getBoolean(options.a2a),
            a2aAuthToken: options.a2a_auth_token,
            authToken: options.auth_token,
            allowUnauthenticated: getBoolean(options.allow_unauthenticated_api),
            reloadAgents: getBoolean(options.reload_agents),
            ...(options.extra_plugins !== undefined
              ? {extraPlugins: options.extra_plugins}
              : {}),
          });

          await server.start();
        } catch (error) {
          logger.error('Error starting web server:', getErrorMessage(error));
          process.exit(1);
        }
      },
    );

  const apiServerCommand = program
    .command('api_server')
    .alias('api-server')
    .description('Start ADK API server')
    .addArgument(AGENT_DIR_ARGUMENT)
    .addOption(HOST_OPTION)
    .addOption(PORT_OPTION)
    .addOption(ORIGINS_OPTION)
    .addOption(ALLOWED_HOSTS_OPTION)
    .addOption(ALLOWED_FILE_URI_PREFIXES_OPTION)
    .addOption(VERBOSE_OPTION)
    .addOption(LOG_LEVEL_OPTION);
  adkServicesOptions(apiServerCommand)
    .addOption(EVAL_STORAGE_URI_OPTION)
    .addOption(OTEL_TO_CLOUD_OPTION)
    .addOption(COMPILE_AGENT_FILE)
    .addOption(BUNDLE_AGENT_FILE)
    .addOption(AGENT_FILE_MODULE_TYPE)
    .addOption(A2A_OPTION)
    .addOption(A2A_AUTH_TOKEN_OPTION)
    .addOption(AUTH_TOKEN_OPTION)
    .addOption(ALLOW_UNAUTHENTICATED_API_OPTION)
    .addOption(ENABLE_DEV_ROUTES_OPTION)
    .addOption(RELOAD_AGENTS_OPTION)
    .addOption(EXTRA_PLUGINS_OPTION)
    .action(
      async (
        agentsDir: string,
        options: ServerCommandOptions,
        command: Command,
      ) => {
        const logLevel = getLogLevelFromOptions(options, command);
        setupAdkLogger(logLevel);

        try {
          const absAgentsDir = getAbsolutePath(agentsDir);
          loadDotenvFromDirectory(absAgentsDir);
          const fileUriPolicy = getAllowedFileUriPolicy(
            options.allowed_file_uri_prefixes,
          );

          const server = new AdkApiServer({
            logLevel,
            agentsDir: absAgentsDir,
            host: options.host,
            port: parseInt(options.port ?? '8000', 10),
            serveDebugUI: false,
            allowOrigins: options.allow_origins,
            allowedHosts: getAllowedHosts(options.allowed_hosts),
            ...(fileUriPolicy !== undefined ? {fileUriPolicy} : {}),
            sessionService: getSessionServiceFromOptions(
              {sessionServiceUri: options.session_service_uri},
              absAgentsDir,
            ),
            artifactService: getArtifactServiceFromOptions(options),
            memoryService: getMemoryServiceFromOptions(
              {memoryServiceUri: options.memory_service_uri},
              absAgentsDir,
            ),
            ...(await getEvalManagersFromOptions(options)),
            otelToCloud: getBoolean(options.otel_to_cloud),
            agentFileLoadOptions: getAgentFileOptions(options),
            a2a: getBoolean(options.a2a),
            a2aAuthToken: options.a2a_auth_token,
            authToken: options.auth_token,
            allowUnauthenticated: getBoolean(options.allow_unauthenticated_api),
            enableDevRoutes: getBoolean(options.enable_dev_routes),
            reloadAgents: getBoolean(options.reload_agents),
            ...(options.extra_plugins !== undefined
              ? {extraPlugins: options.extra_plugins}
              : {}),
          });
          await server.start();
        } catch (error) {
          logger.error('Error starting API server:', getErrorMessage(error));
          process.exit(1);
        }
      },
    );

  program
    .command('create')
    .description('Creates a new agent')
    .argument('[agent]', 'Name to give the new agent', 'adk_agent')
    .option('-y, --yes', 'Optional. Skip confirmation prompts.')
    .option('--model <string>', 'Optional. THe model used for the root_agent')
    .option(
      '--api-key, --api_key <string>',
      'Optional. The API Key needed to access the model, e.g. Google AI API Key.',
    )
    .option(
      '--project <string>',
      'Optional. The Google Cloud Project for using VertexAI as backend.',
    )
    .option(
      '--region <string>',
      'Optional. The Google Cloud Region for using VertexAI as backend.',
    )
    .option(
      '--language <string>',
      'Optional. Either ts or js as the language to output.',
    )
    .action(async (agentName: string, options: Record<string, string>) => {
      try {
        await createAgent({
          agentName,
          forceYes: !!options['yes'],
          model: options['model'],
          apiKey: options['api_key'],
          project: options['project'],
          region: options['region'],
          language: options['language'],
        });
      } catch (error) {
        logger.error('Error creating agent:', (error as Error).message);
        process.exitCode = 1;
      }
    });

  const runCommand = program
    .command('run')
    .description('Runs agent')
    .argument('<agent>', 'Agent file path (.js or .ts)')
    .option(
      '--save-session, --save_session [boolean]',
      'Optional. Whether to save the session to a json file on exit.',
      false,
    )
    .option(
      '--session-id, --session_id <string>',
      'Optional. The session ID to save the session to on exit when --save_session is set to true. User will be prompted to enter a session ID if not set.',
    )
    .option(
      '--replay <string>',
      'A trusted developer json file that contains the initial state of the session (seeded directly into createSession) and user queries. A new session will be created using this state, and user queries are run against it. Users cannot continue to interact with the agent.',
    )
    .option(
      '--resume <string>',
      'The json file that contains a previously saved session (by --save_session option). The previous session will be re-displayed. And user can continue to interact with the agent.',
    )
    .addOption(VERBOSE_OPTION)
    .addOption(LOG_LEVEL_OPTION);
  adkServicesOptions(runCommand)
    .addOption(OTEL_TO_CLOUD_OPTION)
    .addOption(COMPILE_AGENT_FILE)
    .addOption(BUNDLE_AGENT_FILE)
    .addOption(AGENT_FILE_MODULE_TYPE)
    .addOption(RELOAD_AGENTS_OPTION)
    .action(
      async (
        agentPath: string,
        options: Record<string, string>,
        command: Command,
      ) => {
        const logLevel = getLogLevelFromOptions(options, command);

        try {
          logToTmpFolder({level: logLevel});
          const absAgentPath = path.resolve(getAbsolutePath(agentPath));

          await runAgent({
            agentPath,
            inputFile: options['replay'],
            savedSessionFile: options['resume'],
            saveSession: getBoolean(options['save_session']),
            sessionId: options['session_id'],
            sessionService: getSessionServiceFromOptions(
              {sessionServiceUri: options['session_service_uri']},
              path.dirname(absAgentPath),
            ),
            artifactService: getArtifactServiceFromOptions(options),
            memoryService: getMemoryServiceFromOptions(
              {memoryServiceUri: options['memory_service_uri']},
              path.dirname(absAgentPath),
            ),
            otelToCloud: getBoolean(options['otel_to_cloud']),
            agentFileLoadOptions: getAgentFileOptions(options),
            reloadAgents: getBoolean(options['reload_agents']),
          });
        } catch (error) {
          logger.error('Error running agent:', (error as Error).message);
          process.exitCode = 1;
        }
      },
    );

  program
    .command('eval')
    .description('Evaluates an agent given the eval sets.')
    .argument(
      '<agent_module_file_path>',
      'The path to the agent directory or file that contains the rootAgent.',
    )
    .argument(
      '[eval_set_file_path_or_id...]',
      'One or more eval set file paths or eval set IDs (mixing file paths ' +
        'and IDs is not allowed), each optionally followed by ' +
        ':eval_1,eval_2. Existing files take precedence over eval set IDs ' +
        'with the same name; otherwise values are read from local storage ' +
        'or the --eval_storage_uri bucket.',
    )
    .option(
      '--config-file-path, --config_file_path <string>',
      'Optional. The path to config file.',
    )
    .option(
      '--print-detailed-results, --print_detailed_results [boolean]',
      'Optional. Whether to print detailed results on console or not.',
      false,
    )
    .addOption(EVAL_STORAGE_URI_OPTION)
    .addOption(VERBOSE_OPTION)
    .addOption(LOG_LEVEL_OPTION)
    .addOption(COMPILE_AGENT_FILE)
    .addOption(BUNDLE_AGENT_FILE)
    .addOption(AGENT_FILE_MODULE_TYPE)
    .action(
      async (
        agentModuleFilePath: string,
        evalSetFilePathsOrIds: string[],
        options: Record<string, string>,
        command: Command,
      ) => {
        setAdkCoreLogLevel(getLogLevelFromOptions(options, command));

        try {
          const absAgentPath = getAbsolutePath(agentModuleFilePath);
          loadDotenvForAgent(
            path.basename(absAgentPath),
            path.dirname(absAgentPath),
          );

          const evaluationCriteria = getEvaluationCriteriaOrDefault(
            options['config_file_path'],
          );
          const evalMetrics: EvalMetric[] = Object.entries(
            evaluationCriteria,
          ).map(([metric_name, threshold]) => ({
            metric_name,
            threshold,
          }));

          const resolvedAgentFilePath = resolveEvalAgentFilePath(absAgentPath);
          await using agentFile = new AgentFile(
            resolvedAgentFilePath,
            getAgentFileOptions(options),
          );
          const loaded = await agentFile.load();
          const rootAgent = isApp(loaded) ? loaded.rootAgent : loaded;
          if (!isBaseAgent(rootAgent)) {
            throw new Error(
              `Evaluation requires a BaseAgent rootAgent in ${agentModuleFilePath}.`,
            );
          }
          const resetFunc = agentFile.getResetFunc();

          const isAgentFile = isExistingFile(absAgentPath);
          const appName = isAgentFile
            ? path.basename(absAgentPath, path.extname(absAgentPath))
            : path.basename(absAgentPath);
          const agentsDir = path.dirname(absAgentPath);
          const evalManagers = await getEvalManagersFromOptions(options);
          const evalSetsManager: EvalSetsManager =
            evalManagers?.evalSetsManager ??
            new LocalEvalSetsManager(agentsDir);
          const evalCasesByEvalSetId = await loadEvalCasesToRun({
            evalSetToEvals: parseAndGetEvalsToRun(evalSetFilePathsOrIds),
            evalSetsManager,
            appName,
          });

          const evalResults: EvalResult[] = [];
          for await (const result of new Aclosing(
            runEvals(
              evalCasesByEvalSetId,
              rootAgent,
              resetFunc,
              evalMetrics,
              getBoolean(options['print_detailed_results']),
            ),
          )) {
            evalResults.push(result);
          }

          const evalSetResultsManager: EvalSetResultsManager =
            evalManagers?.evalSetResultsManager ??
            new LocalEvalSetResultsManager(agentsDir);
          const evalSetIdToEvalResults = new Map<string, EvalResult[]>();
          for (const evalResult of evalResults) {
            const rawSetId = evalResult.eval_set_id;
            const evalSetId = path
              .basename(rawSetId)
              .replace(/\.evalset\.json$/, '')
              .replace(/\.json$/, '');
            const existingResults = evalSetIdToEvalResults.get(evalSetId);
            if (existingResults) {
              existingResults.push(evalResult);
            } else {
              evalSetIdToEvalResults.set(evalSetId, [evalResult]);
            }
          }
          await Promise.all(
            [...evalSetIdToEvalResults.entries()].map(
              async ([evalSetId, evalCaseResults]) =>
                evalSetResultsManager.saveEvalSetResult({
                  appName,
                  evalSetId,
                  evalCaseResults,
                }),
            ),
          );

          process.stdout.write(
            '*********************************************************************\n',
          );
          const evalRunSummary = new Map<string, [number, number]>();
          for (const evalResult of evalResults) {
            const summaryKey = evalResult.eval_set_id;
            let counts = evalRunSummary.get(summaryKey);
            if (!counts) {
              counts = [0, 0];
              evalRunSummary.set(summaryKey, counts);
            }
            if (evalResult.final_eval_status === EvalStatus.PASSED) {
              counts[0] += 1;
            } else {
              counts[1] += 1;
            }
          }

          process.stdout.write('Eval Run Summary\n');
          for (const [evalSetFile, passFailCount] of evalRunSummary.entries()) {
            process.stdout.write(
              `${evalSetFile}:\n  Tests passed: ${passFailCount[0]}\n  Tests failed: ${passFailCount[1]}\n`,
            );
          }
        } catch (error) {
          logger.error('Error evaluating agent:', (error as Error).message);
          process.exitCode = 1;
        }
      },
    );

  const DEPLOY_COMMAND = program
    .command('deploy')
    .description('Deploy agent')
    .allowUnknownOption()
    .allowExcessArguments();

  const deployCloudRunCommand = DEPLOY_COMMAND.command('cloud_run')
    .alias('cloud-run')
    .description(
      'Deploys an agent to Google Cloud Run. Pass extra gcloud arguments after "--".',
    )
    .addArgument(AGENT_DIR_ARGUMENT)
    .allowUnknownOption()
    .allowExcessArguments()
    .addOption(PORT_OPTION)
    .addOption(PROJECT_DEPLOY_OPTION)
    .addOption(REGION_DEPLOY_OPTION)
    .option(
      '--service-name, --service_name [string]',
      'Optional. The service name to use in Cloud Run. Default: "adk-default-service-name"',
      'adk-default-service-name',
    )
    .option(
      '--app-name, --app_name [string]',
      'Optional. App name of the ADK API server. Default: folder or file name of the agent source.',
      '',
    )
    .option(
      '--temp-folder, --temp_folder [string]',
      'Optional. Temp folder for the generated Cloud Run source files (default: a private directory created in the system temp directory).',
    )
    .addOption(ADK_VERSION_OPTION)
    .addOption(WITH_UI_OPTION)
    .addOption(ORIGINS_OPTION)
    .addOption(VERBOSE_OPTION)
    .addOption(LOG_LEVEL_OPTION);
  adkServicesOptions(deployCloudRunCommand)
    .addOption(OTEL_TO_CLOUD_OPTION)
    .option(
      '--with-cloud-trace, --with_cloud_trace [boolean]',
      'Optional. Whether to enable Cloud Trace for cloud_run.',
      false,
    )
    .addOption(COMPILE_AGENT_FILE)
    .addOption(BUNDLE_AGENT_FILE)
    .addOption(AGENT_FILE_MODULE_TYPE)
    .addOption(A2A_OPTION)
    .addOption(A2A_AUTH_TOKEN_DEPLOY_OPTION)
    .addOption(AUTH_TOKEN_DEPLOY_OPTION)
    .addOption(AUTH_TOKEN_SECRET_DEPLOY_OPTION)
    .addOption(ALLOW_UNAUTHENTICATED_API_OPTION)
    .action(
      async (
        _agentPath: string,
        options: Record<string, string>,
        command: Command,
      ) => {
        const otelToCloud =
          getBoolean(options['otel_to_cloud']) ||
          getBoolean(options['with_cloud_trace']);

        try {
          const {agentPath: resolvedAgentPath, extraGcloudArgs} =
            resolveCloudRunCommandArgs(command);

          await deployToCloudRun({
            agentPath: resolvedAgentPath,
            project: options['project'],
            region: options['region'],
            serviceName: options['service_name'],
            ...(options['app_name'] ? {appName: options['app_name']} : {}),
            tempFolder: options['temp_folder'],
            port: parseInt(options['port'], 10),
            withUi: getBoolean(options['with_ui']),
            logLevel: resolveLogLevelName(options, command),
            adkVersion: options['adk_version'],
            allowOrigins: options['allow_origins'],
            sessionServiceUri: options['session_service_uri'],
            artifactServiceUri: options['artifact_service_uri'],
            memoryServiceUri: options['memory_service_uri'],
            ...(otelToCloud ? {otelToCloud: true} : {}),
            agentFileLoadOptions: getAgentFileOptions({
              ...options,
              minify: true,
            }),
            a2a: getBoolean(options['a2a']),
            a2aAuthToken: options['a2a_auth_token'],
            authToken: options['auth_token'],
            authTokenSecret: options['auth_token_secret'],
            allowUnauthenticated: getBoolean(
              options['allow_unauthenticated_api'],
            ),
            extraGcloudArgs,
          });
        } catch (error) {
          logger.error('Error deploying agent:', (error as Error).message);
          process.exitCode = 1;
        }
      },
    );

  const registerAgentEngineCommand = (cmd: Command) => {
    cmd
      .addArgument(AGENT_DIR_ARGUMENT)
      .allowUnknownOption()
      .allowExcessArguments()
      .addOption(PROJECT_AGENT_ENGINE_DEPLOY_OPTION)
      .addOption(REGION_AGENT_ENGINE_DEPLOY_OPTION)
      .addOption(DISPLAY_NAME_OPTION)
      .addOption(DESCRIPTION_OPTION)
      .addOption(REPOSITORY_DEPLOY_OPTION)
      .addOption(STAGING_BUCKET_DEPLOY_OPTION)
      .option(
        '--temp-folder, --temp_folder [string]',
        'Optional. Temp folder for the generated source files (default: a private directory created in the system temp directory).',
      )
      .addOption(ADK_VERSION_OPTION)
      .addOption(WITH_UI_OPTION)
      .addOption(ORIGINS_OPTION)
      .addOption(VERBOSE_OPTION)
      .addOption(LOG_LEVEL_OPTION);
    adkServicesOptions(cmd)
      .addOption(OTEL_TO_CLOUD_OPTION)
      .addOption(COMPILE_AGENT_FILE)
      .addOption(BUNDLE_AGENT_FILE)
      .addOption(AGENT_FILE_MODULE_TYPE)
      .addOption(A2A_OPTION)
      .addOption(AGENT_ENGINE_ID_OPTION)
      .addOption(MIN_INSTANCES_OPTION)
      .addOption(MAX_INSTANCES_OPTION)
      .addOption(AGENT_ENGINE_CONFIG_FILE_OPTION)
      .action(
        async (
          agentPath: string,
          options: Record<string, string>,
          command: Command,
        ) => {
          const otelToCloud = getBoolean(options['otel_to_cloud']);
          try {
            const unsupportedAuthFlag = command.args
              .map((arg) => arg.split('=')[0])
              .find((flag) => UNSUPPORTED_AGENT_ENGINE_AUTH_FLAGS.has(flag));
            if (unsupportedAuthFlag !== undefined) {
              throw new Error(
                `Unsupported option ${unsupportedAuthFlag} for "adk deploy agent_engine". Agent Engine enforces GCP IAM at the Vertex AI frontend; to enable ADK bearer authentication inside the container, set ADK_AUTH_TOKEN (or ADK_A2A_AUTH_TOKEN) in the agent directory's .env file.`,
              );
            }
            await deployToAgentEngine({
              agentPath: getAbsolutePath(agentPath),
              project: options['project'],
              region: options['region'],
              displayName: options['display_name'],
              description: options['description'],
              repository: options['repository'],
              stagingBucket: options['staging_bucket'],
              tempFolder: options['temp_folder'],
              port: 8080, // Agent Engine requires fixed port of 8080
              withUi: getBoolean(options['with_ui']),
              logLevel: resolveLogLevelName(options, command),
              adkVersion: options['adk_version'],
              allowOrigins: options['allow_origins'],
              sessionServiceUri: options['session_service_uri'],
              artifactServiceUri: options['artifact_service_uri'],
              memoryServiceUri: options['memory_service_uri'],
              ...(otelToCloud ? {otelToCloud: true} : {}),
              agentFileLoadOptions: getAgentFileOptions({
                ...options,
                minify: true,
              }),
              a2a: getBoolean(options['a2a']),
              agentEngineId: options['agent_engine_id'],
              minInstances: parseStrictOptionalNumber(options['min_instances']),
              maxInstances: parseStrictOptionalNumber(options['max_instances']),
              agentEngineConfigFile: options['agent_engine_config_file'],
            });
          } catch (error) {
            logger.error('Error deploying agent:', (error as Error).message);
            process.exitCode = 1;
          }
        },
      );
  };

  registerAgentEngineCommand(
    DEPLOY_COMMAND.command('agent_engine').alias('agent-engine'),
  );
  registerAgentEngineCommand(
    DEPLOY_COMMAND.command('reasoning_engine').alias('reasoning-engine'),
  );

  const deployGkeCommand = DEPLOY_COMMAND.command('gke')
    .description('Deploys an agent to Google Kubernetes Engine (GKE)')
    .addArgument(AGENT_DIR_ARGUMENT)
    .addOption(PORT_OPTION)
    .addOption(PROJECT_DEPLOY_OPTION)
    .option(
      '--region <string>',
      'Optional. Google Cloud region of the GKE cluster.',
    )
    .option(
      '--cluster-name, --cluster_name <string>',
      'The name of the GKE cluster.',
    )
    .option(
      '--service-name, --service_name <string>',
      'Optional. The service name to use in GKE. Default: "adk-default-service-name"',
      'adk-default-service-name',
    )
    .addOption(
      new Option(
        '--service-type, --service_type <string>',
        'Optional. The Kubernetes Service type.',
      )
        .choices([...GKE_SERVICE_TYPES])
        .default('ClusterIP'),
    )
    .option(
      '--app-name, --app_name <string>',
      'Optional. App name of the ADK API server. Default: folder or file name of the agent source.',
      '',
    )
    .option(
      '--temp-folder, --temp_folder <string>',
      'Optional. Temp folder for the generated GKE source files (default: a private directory created in the system temp directory).',
    )
    .addOption(ADK_VERSION_OPTION)
    .addOption(WITH_UI_OPTION)
    .addOption(ORIGINS_OPTION)
    .addOption(VERBOSE_OPTION)
    .addOption(LOG_LEVEL_OPTION);
  adkServicesOptions(deployGkeCommand)
    .addOption(OTEL_TO_CLOUD_OPTION)
    .option(
      '--trace-to-cloud, --trace_to_cloud [boolean]',
      'Optional. Whether to enable Cloud Trace for GKE.',
      false,
    )
    .addOption(COMPILE_AGENT_FILE)
    .addOption(BUNDLE_AGENT_FILE)
    .addOption(AGENT_FILE_MODULE_TYPE)
    .addOption(A2A_OPTION)
    .addOption(A2A_AUTH_TOKEN_DEPLOY_OPTION)
    .addOption(AUTH_TOKEN_DEPLOY_OPTION)
    .addOption(AUTH_TOKEN_SECRET_NAME_DEPLOY_OPTION)
    .addOption(ALLOW_UNAUTHENTICATED_API_OPTION)
    .action(
      async (
        agentPath: string,
        options: Record<string, string>,
        command: Command,
      ) => {
        const otelToCloud =
          getBoolean(options['otel_to_cloud']) ||
          getBoolean(options['trace_to_cloud']);
        try {
          await deployToGke({
            agentPath: getAbsolutePath(agentPath),
            project: options['project'],
            region: options['region'],
            clusterName: options['cluster_name'],
            serviceName: options['service_name'],
            serviceType: options['service_type'] as GkeServiceType,
            ...(options['app_name'] ? {appName: options['app_name']} : {}),
            tempFolder: options['temp_folder'],
            port: parseInt(options['port'], 10),
            withUi: getBoolean(options['with_ui']),
            logLevel: resolveLogLevelName(options, command),
            adkVersion: options['adk_version'],
            allowOrigins: options['allow_origins'],
            sessionServiceUri: options['session_service_uri'],
            artifactServiceUri: options['artifact_service_uri'],
            memoryServiceUri: options['memory_service_uri'],
            ...(otelToCloud ? {otelToCloud: true} : {}),
            agentFileLoadOptions: getAgentFileOptions({
              ...options,
              minify: true,
            }),
            a2a: getBoolean(options['a2a']),
            a2aAuthToken: options['a2a_auth_token'],
            authToken: options['auth_token'],
            authTokenSecretName: options['auth_token_secret_name'],
            allowUnauthenticated: getBoolean(
              options['allow_unauthenticated_api'],
            ),
          });
        } catch (error) {
          logger.error('Error deploying agent:', (error as Error).message);
          process.exitCode = 1;
        }
      },
    );

  const conformanceCommand = program
    .command('conformance', {hidden: true})
    .description(
      'Work in progress: not yet implemented; use `adk integration conformance`. Conformance testing tools for ADK.',
    );

  conformanceCommand
    .command('record')
    .description(
      'Work in progress (not yet implemented; use `adk integration conformance`): Generate ADK conformance test recordings from spec.yaml files.',
    )
    .argument(
      '<paths_and_streaming_mode...>',
      "Optional test directories (defaults to 'tests/') followed by the required streaming mode (none, sse, or bidi).",
    )
    .action(async (args: string[]) => {
      try {
        const rawStreamingMode = args[args.length - 1];
        const rawPaths = args.slice(0, -1);
        const streamingMode = parseStreamingMode(rawStreamingMode);
        const paths = resolveConformanceDirectoryPaths(rawPaths);

        await runConformanceRecord({paths, streamingMode});
      } catch (error: unknown) {
        logger.error(
          'Error recording conformance tests:',
          getErrorMessage(error),
        );
        process.exitCode = 1;
      }
    });

  conformanceCommand
    .command('test')
    .description(
      'Work in progress (not yet implemented; use `adk integration conformance`): Run conformance tests to verify agent behavior consistency.',
    )
    .argument(
      '[paths...]',
      "Directories containing conformance test specifications. Defaults to 'tests/'.",
    )
    .option(
      '--mode <mode>',
      "Test mode: 'replay' verifies against recorded interactions, 'live' runs evaluation-based verification.",
      parseConformanceTestMode,
      'replay',
    )
    .option(
      '--generate-report, --generate_report',
      'Optional. Whether to generate a Markdown report of the test results.',
      false,
    )
    .option(
      '--report-dir, --report_dir <string>',
      'Optional. Directory to store the generated report. Defaults to current directory.',
    )
    .option(
      '--streaming-mode, --streaming_mode <string>',
      'Optional. Filter conformance tests to a specific streaming mode (none, sse, or bidi).',
      parseStreamingMode,
    )
    .action(
      async (
        rawPaths: string[],
        options: {
          mode: ConformanceTestMode;
          generate_report?: boolean;
          report_dir?: string;
          streaming_mode?: StreamingMode;
        },
      ) => {
        try {
          const testPaths = resolveConformanceDirectoryPaths(rawPaths);
          const reportDir =
            options.report_dir !== undefined
              ? resolveReportDir(options.report_dir)
              : undefined;

          await runConformanceTest({
            testPaths,
            mode: options.mode,
            generateReport: Boolean(options.generate_report),
            reportDir,
            streamingMode: options.streaming_mode,
          });
        } catch (error: unknown) {
          logger.error(
            'Error running conformance tests:',
            getErrorMessage(error),
          );
          process.exitCode = 1;
        }
      },
    );

  const CONFORMANCE_COMMAND = program
    .command('integration')
    .description('Run ADK integration and conformance tests');

  CONFORMANCE_COMMAND.command('conformance')
    .description('Run ADK conformance tests')
    .addOption(VERBOSE_OPTION)
    .addOption(LOG_LEVEL_OPTION)
    .option(
      '--agents-dir, --agents_dir [dir]',
      'Directory of conformance test agent definitions. Recursively searched for .yaml files with agent definitions.',
      process.cwd(),
    )
    .option(
      '--tests-dir, --tests_dir [dir]',
      'Directory of conformance test definitions. Recursively searched for .yaml files with test definitions.',
      process.cwd(),
    )
    .option('--force', 'Force run skipped tests.')
    .action(async (options: Record<string, string>) => {
      try {
        await runIntegrationTests({
          agentsDir: options['agents_dir'],
          testsDir: options['tests_dir'],
          forceRunAll: getBoolean(options['force']),
        });
      } catch (error) {
        logger.error(
          'Error running conformance tests:',
          (error as Error).message,
        );
        process.exitCode = 1;
      }
    });

  return program;
}
