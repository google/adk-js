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
  FileArtifactService,
  getArtifactServiceFromUri,
  getSessionServiceFromUri,
  InMemoryArtifactService,
  InMemoryMemoryService,
  InMemorySessionService,
  InputValidationError,
  VertexAiMemoryBankService,
  VertexAiRagMemoryService,
  VertexAiSessionService,
  walkToRootUntilFound,
} from '@google/adk';
import {
  ADK_DISABLE_LOAD_DOTENV_ENV_VAR,
  isEnvEnabled,
  parseLocalFileUri,
} from '@google/adk/internal';
import dotenv from 'dotenv';
import * as fs from 'node:fs';
import * as path from 'node:path';
import {redactUriPassword} from '../utils/redact_uri.js';

const SERVICE_REGISTRY_SIGNATURE_SYMBOL = Symbol.for(
  'google.adk.serviceRegistry',
);

const URI_SCHEME_PATTERN = /^[a-zA-Z][a-zA-Z0-9+.-]*$/;
const URI_PREFIX_SCHEME_PATTERN = /^([a-zA-Z][a-zA-Z0-9+.-]*):\/\//;
const MEMORY_URI_PATTERN = /^memory:\/\/$/i;

const BUILTIN_DATABASE_SESSION_SCHEMES = [
  'sqlite',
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
