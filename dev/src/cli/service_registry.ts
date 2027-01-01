/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  type BaseArtifactService,
  type BaseMemoryService,
  type BaseSessionService,
  type DatabaseSessionServiceOptions,
  logger as defaultLogger,
  FileArtifactService,
  getArtifactServiceFromUri,
  getSessionServiceFromUri,
  InMemoryArtifactService,
  InMemoryMemoryService,
  InMemorySessionService,
  InputValidationError,
  SqliteSessionService,
  VertexAiMemoryBankService,
  VertexAiRagMemoryService,
  VertexAiSessionService,
  walkToRootUntilFound,
} from '@google/adk';
import {
  ADK_DISABLE_LOAD_DOTENV_ENV_VAR,
  isEnvEnabled,
  loadYamlFile,
  parseLocalFileUri,
} from '@google/adk/internal';
import dotenv from 'dotenv';
import esbuild from 'esbuild';
import {shimPlugin} from 'esbuild-shim-plugin';
import * as fs from 'node:fs';
import {isBuiltin} from 'node:module';
import * as path from 'node:path';
import {pathToFileURL} from 'node:url';
import {isPlainRecord} from '../server/record_utils.js';
import {
  FileModuleType,
  getFileModuleType,
  linkProjectNodeModules,
  replaceDirnamePlugin,
} from '../utils/agent_loader.js';
import {getErrorMessage} from '../utils/error_utils.js';
import {
  createTempDir,
  isFileExists,
  isFolderExists,
  removeFolder,
} from '../utils/file_utils.js';
import {
  importDynamicModule,
  parseExportSpecifier,
  resolveModuleExport,
} from '../utils/plugin_loader.js';
import {redactUriPassword} from '../utils/redact_uri.js';

const SERVICE_REGISTRY_SIGNATURE_SYMBOL = Symbol.for(
  'google.adk.serviceRegistry',
);

const URI_SCHEME_PATTERN = /^[a-zA-Z][a-zA-Z0-9+.-]*$/;
const URI_PREFIX_SCHEME_PATTERN = /^([a-zA-Z][a-zA-Z0-9+.-]*):\/\//;
const MEMORY_URI_PATTERN = /^memory:\/\/$/i;
const BARE_SQLITE_URI_PATTERN = /^sqlite:\/\/$/i;

const SERVICE_YAML_FILENAMES = ['services.yaml', 'services.yml'] as const;
const SERVICE_MODULE_FILENAMES = [
  'services.js',
  'services.mjs',
  'services.cjs',
  'services.ts',
  'services.mts',
  'services.cts',
] as const;
const TS_MODULE_EXTENSIONS = new Set(['.ts', '.mts', '.cts']);

const BUILTIN_DATABASE_SESSION_SCHEMES = [
  'postgres',
  'postgresql',
  'mysql',
  'mariadb',
  'mssql',
] as const;

/** Base options passed to registered service factory functions. */
export interface ServiceFactoryOptions {
  /** Optional agents directory used to locate `.env` files. */
  readonly agentsDir?: string;
}

/** Options passed to registered session service factory functions. */
export interface SessionServiceFactoryOptions extends ServiceFactoryOptions {
  /** Optional database configuration forwarded to `DatabaseSessionService`. */
  readonly sessionDbOptions?: DatabaseSessionServiceOptions;
}

/** Factory callback that constructs a session, artifact, or memory service from a URI. */
export type ServiceFactory<
  TService extends
    BaseSessionService | BaseArtifactService | BaseMemoryService =
    BaseSessionService | BaseArtifactService | BaseMemoryService,
  TOptions extends ServiceFactoryOptions = ServiceFactoryOptions,
> = (uri: string, options?: TOptions) => TService;

/**
 * Factory callback that constructs a {@link BaseSessionService} from a URI.
 *
 * Implementations used with `AdkApiServer` should enforce session-ID uniqueness
 * in `createSession` and throw `AlreadyExistsError` when an ID already exists.
 */
export type SessionServiceFactory = ServiceFactory<
  BaseSessionService,
  SessionServiceFactoryOptions
>;

/** Factory callback that constructs a {@link BaseArtifactService} from a URI. */
export type ArtifactServiceFactory = ServiceFactory<
  BaseArtifactService,
  ServiceFactoryOptions
>;

/** Factory callback that constructs a {@link BaseMemoryService} from a URI. */
export type MemoryServiceFactory = ServiceFactory<
  BaseMemoryService,
  ServiceFactoryOptions
>;

/** Returns whether `obj` is a {@link ServiceRegistry} instance across bundle copies. */
export function isServiceRegistry(obj: unknown): obj is ServiceRegistry {
  return (
    typeof obj === 'object' &&
    obj !== null &&
    SERVICE_REGISTRY_SIGNATURE_SYMBOL in obj
  );
}

function assertExactMemoryUri(uri: string, label: string): void {
  if (!MEMORY_URI_PATTERN.test(uri)) {
    throw new InputValidationError(
      `Invalid ${label}: in-memory URIs must be 'memory://'.`,
    );
  }
}

function normalizeScheme(scheme: string): string {
  const trimmed = scheme.trim();
  if (!URI_SCHEME_PATTERN.test(trimmed)) {
    throw new InputValidationError(
      `Invalid URI scheme '${trimmed}'. Schemes must start with a letter and contain only letters, digits, '+', '.', or '-'.`,
    );
  }
  return trimmed.toLowerCase();
}

function extractUriScheme(uri: string): string | undefined {
  const prefixMatch = URI_PREFIX_SCHEME_PATTERN.exec(uri);
  return prefixMatch ? prefixMatch[1].toLowerCase() : undefined;
}

function extractUriAfterScheme(uri: string): string {
  const match = URI_PREFIX_SCHEME_PATTERN.exec(uri);
  return match ? uri.slice(match[0].length) : '';
}

function normalizeUriSchemePrefix(uri: string): string {
  return uri.replace(
    URI_PREFIX_SCHEME_PATTERN,
    (_match, scheme: string) => `${scheme.toLowerCase()}://`,
  );
}

/**
 * Walks up from `dir` to find the nearest `.env` file and loads it into
 * `process.env` with override semantics, ignoring missing files or errors.
 *
 * Returns early without loading `.env` when `ADK_DISABLE_LOAD_DOTENV` is
 * enabled.
 */
export function loadDotenvFromDirectory(dir: string): void {
  if (isEnvEnabled(ADK_DISABLE_LOAD_DOTENV_ENV_VAR)) {
    return;
  }
  try {
    const dotenvFilePath = walkToRootUntilFound(path.resolve(dir));
    if (dotenvFilePath && fs.existsSync(dotenvFilePath)) {
      dotenv.config({path: dotenvFilePath, override: true, quiet: true});
    }
  } catch {
    // Ignore error loading .env
  }
}

interface AgentEngineResource {
  projectId: string;
  location: string;
  agentEngineId: string;
}

function parseAgentEngineUri(
  uri: string,
  agentsDir?: string,
): AgentEngineResource {
  const uriPart = extractUriAfterScheme(uri);
  if (!uriPart || uriPart.trim() === '') {
    throw new Error(
      'Agent engine resource name or resource id cannot be empty.',
    );
  }
  if (!uriPart.includes('/')) {
    if (agentsDir) {
      loadDotenvFromDirectory(agentsDir);
    }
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

/**
 * Registry mapping URI schemes to session, artifact, and memory service
 * factories.
 */
export class ServiceRegistry {
  readonly [SERVICE_REGISTRY_SIGNATURE_SYMBOL] = true;
  private readonly sessionFactories = new Map<string, SessionServiceFactory>();
  private readonly artifactFactories = new Map<
    string,
    ArtifactServiceFactory
  >();
  private readonly memoryFactories = new Map<string, MemoryServiceFactory>();

  /**
   * Registers a factory for a session service URI scheme.
   *
   * Registered services used with `AdkApiServer` should enforce session-ID
   * uniqueness in `createSession` and throw `AlreadyExistsError` on conflict.
   */
  registerSessionService(scheme: string, factory: SessionServiceFactory): void {
    const normalized = normalizeScheme(scheme);
    this.sessionFactories.set(normalized, factory);
  }

  /** Registers a factory for an artifact service URI scheme. */
  registerArtifactService(
    scheme: string,
    factory: ArtifactServiceFactory,
  ): void {
    const normalized = normalizeScheme(scheme);
    this.artifactFactories.set(normalized, factory);
  }

  /** Registers a factory for a memory service URI scheme. */
  registerMemoryService(scheme: string, factory: MemoryServiceFactory): void {
    const normalized = normalizeScheme(scheme);
    this.memoryFactories.set(normalized, factory);
  }

  /** Creates a session service from `uri`, or returns `undefined` if unregistered. */
  createSessionService(
    uri: string,
    options?: SessionServiceFactoryOptions,
  ): BaseSessionService | undefined {
    const scheme = extractUriScheme(uri);
    if (!scheme) {
      return undefined;
    }
    const factory = this.sessionFactories.get(scheme);
    return factory ? factory(uri, options) : undefined;
  }

  /** Creates an artifact service from `uri`, or returns `undefined` if unregistered. */
  createArtifactService(
    uri: string,
    options?: ServiceFactoryOptions,
  ): BaseArtifactService | undefined {
    const scheme = extractUriScheme(uri);
    if (!scheme) {
      return undefined;
    }
    const factory = this.artifactFactories.get(scheme);
    return factory ? factory(uri, options) : undefined;
  }

  /** Creates a memory service from `uri`, or returns `undefined` if unregistered. */
  createMemoryService(
    uri: string,
    options?: ServiceFactoryOptions,
  ): BaseMemoryService | undefined {
    const scheme = extractUriScheme(uri);
    if (!scheme) {
      return undefined;
    }
    const factory = this.memoryFactories.get(scheme);
    return factory ? factory(uri, options) : undefined;
  }
}

function registerBuiltinServices(registry: ServiceRegistry): void {
  // Session services
  registry.registerSessionService('memory', (uri) => {
    assertExactMemoryUri(uri, 'session service URI');
    return new InMemorySessionService();
  });
  registry.registerSessionService(
    'agentengine',
    (uri, options) =>
      new VertexAiSessionService(parseAgentEngineUri(uri, options?.agentsDir)),
  );
  const forwardedSessionFactory: SessionServiceFactory = (uri, options) =>
    getSessionServiceFromUri(
      normalizeUriSchemePrefix(uri),
      options?.sessionDbOptions,
    );
  registry.registerSessionService('vertexai', (uri, options) => {
    if (options?.agentsDir) {
      loadDotenvFromDirectory(options.agentsDir);
    }
    return getSessionServiceFromUri(
      normalizeUriSchemePrefix(uri),
      options?.sessionDbOptions,
    );
  });
  registry.registerSessionService('sqlite', (uri, options) => {
    if (BARE_SQLITE_URI_PATTERN.test(uri)) {
      return new InMemorySessionService();
    }
    const normalizedUri = normalizeUriSchemePrefix(uri);
    if (!isBuiltin('node:sqlite')) {
      return getSessionServiceFromUri(normalizedUri, options?.sessionDbOptions);
    }
    const ignoredKeys = Object.keys(options?.sessionDbOptions ?? {});
    if (ignoredKeys.length > 0) {
      defaultLogger.warn(
        `SqliteSessionService does not support sessionDbOptions; ignoring: ${ignoredKeys.join(', ')}.`,
      );
    }
    return new SqliteSessionService(normalizedUri);
  });
  for (const scheme of BUILTIN_DATABASE_SESSION_SCHEMES) {
    registry.registerSessionService(scheme, forwardedSessionFactory);
  }

  // Artifact services
  registry.registerArtifactService('memory', (uri) => {
    assertExactMemoryUri(uri, 'artifact service URI');
    return new InMemoryArtifactService();
  });
  registry.registerArtifactService('gs', (uri) =>
    getArtifactServiceFromUri(normalizeUriSchemePrefix(uri)),
  );
  registry.registerArtifactService(
    'file',
    (uri) => new FileArtifactService(parseLocalFileUri(uri, 'artifact URI')),
  );

  // Memory services
  registry.registerMemoryService('memory', (uri) => {
    assertExactMemoryUri(uri, 'memory service URI');
    return new InMemoryMemoryService();
  });
  registry.registerMemoryService('rag', (uri, options) => {
    const uriPart = extractUriAfterScheme(uri);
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
    } else if (options?.agentsDir) {
      loadDotenvFromDirectory(options.agentsDir);
    }
    return new VertexAiRagMemoryService({ragCorpus: uriPart});
  });
  registry.registerMemoryService(
    'agentengine',
    (uri, options) =>
      new VertexAiMemoryBankService(
        parseAgentEngineUri(uri, options?.agentsDir),
      ),
  );
}

const GLOBAL_SERVICE_REGISTRY_SYMBOL = Symbol.for(
  'google.adk.globalServiceRegistry',
);

/** Returns the lazily initialized process-global {@link ServiceRegistry} instance. */
export function getServiceRegistry(): ServiceRegistry {
  const existing: unknown = Reflect.get(
    globalThis,
    GLOBAL_SERVICE_REGISTRY_SYMBOL,
  );
  if (isServiceRegistry(existing)) {
    return existing;
  }
  const instance = new ServiceRegistry();
  registerBuiltinServices(instance);
  Reflect.set(globalThis, GLOBAL_SERVICE_REGISTRY_SYMBOL, instance);
  return instance;
}

function isServiceConstructor<T>(
  candidate: unknown,
): candidate is new (options: Record<string, unknown>) => T {
  return (
    typeof candidate === 'function' &&
    'prototype' in candidate &&
    candidate.prototype !== undefined
  );
}

function getOwnString(target: unknown, key: string): string {
  const value =
    isPlainRecord(target) && Object.hasOwn(target, key)
      ? target[key]
      : undefined;
  return typeof value === 'string' ? value.trim() : '';
}

const compiledServiceDirs = new Set<string>();
const importedTypeScriptModules = new Map<string, Promise<unknown>>();

function cleanupCompiledServiceDirs(): void {
  for (const dir of compiledServiceDirs) {
    try {
      fs.rmSync(dir, {recursive: true, force: true});
    } catch {
      // Best-effort cleanup on process exit.
    }
  }
  compiledServiceDirs.clear();
}

async function compileAndImportTypeScriptFile(
  filePath: string,
): Promise<unknown> {
  const moduleType = await getFileModuleType(filePath);
  const outputDir = await createTempDir('adk_service_loader');
  const sourceDir = path.dirname(filePath);
  try {
    await linkProjectNodeModules(outputDir, sourceDir);
    const ext = moduleType === FileModuleType.CJS ? '.cjs' : '.mjs';
    const compiledPath = path.join(outputDir, path.parse(filePath).name + ext);
    await esbuild.build({
      entryPoints: [filePath],
      outfile: compiledPath,
      target: 'node16',
      platform: 'node',
      format: moduleType,
      bundle: true,
      packages: 'external',
      keepNames: true,
      logLevel: 'silent',
      plugins: [
        replaceDirnamePlugin(filePath, sourceDir, false, true),
        shimPlugin(),
      ],
    });
    const mod = await import(pathToFileURL(compiledPath).href);
    if (compiledServiceDirs.size === 0) {
      process.once('exit', cleanupCompiledServiceDirs);
    }
    compiledServiceDirs.add(outputDir);
    return mod;
  } catch (error: unknown) {
    await removeFolder(outputDir);
    throw error;
  }
}

function importTypeScriptFile(filePath: string): Promise<unknown> {
  const resolvedPath = path.resolve(filePath);
  const existing = importedTypeScriptModules.get(resolvedPath);
  if (existing) {
    return existing;
  }
  const loading = compileAndImportTypeScriptFile(resolvedPath).catch(
    (error: unknown) => {
      importedTypeScriptModules.delete(resolvedPath);
      throw error;
    },
  );
  importedTypeScriptModules.set(resolvedPath, loading);
  return loading;
}

async function importLocalServiceFile(filePath: string): Promise<unknown> {
  return TS_MODULE_EXTENSIONS.has(path.extname(filePath))
    ? importTypeScriptFile(filePath)
    : import(pathToFileURL(filePath).href);
}

interface YamlServiceEntry {
  readonly scheme: string;
  readonly mod: unknown;
  readonly exportName?: string;
  readonly classPath: string;
}

function toYamlFactory<T>({
  mod,
  exportName,
  classPath,
}: YamlServiceEntry): (uri: string, options?: ServiceFactoryOptions) => T {
  const candidate = resolveModuleExport({
    mod,
    exportName: exportName ?? 'default',
    specifier: classPath,
    isPreferredDefault: isServiceConstructor,
  });
  if (!isServiceConstructor<T>(candidate)) {
    throw new Error(
      `Resolved export '${exportName ?? 'default'}' from '${classPath}' is not a constructable service class.`,
    );
  }
  return (uri, options) => new candidate({...(options ?? {}), uri});
}

const YAML_SERVICE_REGISTRARS = new Map<
  string,
  (registry: ServiceRegistry, entry: YamlServiceEntry) => void
>([
  ['session', (r, e) => r.registerSessionService(e.scheme, toYamlFactory(e))],
  ['artifact', (r, e) => r.registerArtifactService(e.scheme, toYamlFactory(e))],
  ['memory', (r, e) => r.registerMemoryService(e.scheme, toYamlFactory(e))],
]);

async function registerServicesFromYamlConfig(
  config: unknown,
  agentsDir: string,
): Promise<void> {
  if (config == null) {
    return;
  }
  if (!isPlainRecord(config)) {
    defaultLogger.warn('Invalid services YAML: expected a top-level mapping.');
    return;
  }

  const services = Object.hasOwn(config, 'services')
    ? config['services']
    : undefined;
  if (services == null) {
    return;
  }
  if (!Array.isArray(services)) {
    defaultLogger.warn('Invalid services YAML: "services" must be an array.');
    return;
  }

  const registry = getServiceRegistry();
  for (const entry of services) {
    const rawScheme = getOwnString(entry, 'scheme');
    const serviceType = getOwnString(entry, 'type');
    const classPath = getOwnString(entry, 'class');
    if (!rawScheme || !serviceType || !classPath) {
      defaultLogger.warn(
        `Invalid service config in YAML: ${JSON.stringify(entry)}`,
      );
      continue;
    }
    const register = YAML_SERVICE_REGISTRARS.get(serviceType);
    if (!register) {
      defaultLogger.warn(`Unknown service type in YAML: ${serviceType}`);
      continue;
    }

    const scheme = normalizeScheme(rawScheme);
    const {moduleSpecifier, exportName} = parseExportSpecifier(
      classPath,
      'service class',
    );
    const mod = await importDynamicModule(moduleSpecifier, {
      baseDir: agentsDir,
      importLocalFile: importLocalServiceFile,
    });
    register(registry, {scheme, mod, exportName, classPath});
  }
}

/**
 * Loads `services.yaml` / `services.yml` and a local `services.*` module from
 * `agentsDir` to register custom services on {@link getServiceRegistry}.
 */
export async function loadServicesModule(agentsDir: string): Promise<void> {
  const resolvedDir = agentsDir.trim() ? path.resolve(agentsDir) : '';
  if (!resolvedDir || !(await isFolderExists(resolvedDir))) {
    defaultLogger.debug(
      `Skipping local service registration: '${agentsDir}' is not a valid directory.`,
    );
    return;
  }

  for (const yamlFile of SERVICE_YAML_FILENAMES) {
    const yamlPath = path.join(resolvedDir, yamlFile);
    if (!(await isFileExists(yamlPath))) {
      continue;
    }
    try {
      await registerServicesFromYamlConfig(
        await loadYamlFile(yamlPath),
        resolvedDir,
      );
      defaultLogger.debug(
        `Loaded custom services from ${yamlFile} in ${resolvedDir}.`,
      );
    } catch (error: unknown) {
      defaultLogger.warn(
        `Failed to load ${yamlFile} from ${resolvedDir}: ${getErrorMessage(error)}`,
      );
      return;
    }
  }

  for (const moduleFile of SERVICE_MODULE_FILENAMES) {
    const candidatePath = path.join(resolvedDir, moduleFile);
    if (!(await isFileExists(candidatePath))) {
      continue;
    }
    try {
      await importLocalServiceFile(candidatePath);
      defaultLogger.debug(
        `Loaded ${moduleFile} from ${resolvedDir} for custom service registration.`,
      );
    } catch (error: unknown) {
      defaultLogger.warn(
        `Failed to load ${moduleFile} from ${resolvedDir}: ${getErrorMessage(error)}`,
      );
    }
    return;
  }

  defaultLogger.debug(
    `No local services module found in ${resolvedDir}, skipping.`,
  );
}
