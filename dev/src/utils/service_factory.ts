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
  InMemoryArtifactService,
  InMemoryMemoryService,
  InMemorySessionService,
  logger,
} from '@google/adk';
import {
  createLocalArtifactService,
  createLocalSessionService,
  DotAdkFolder,
  isEnvEnabled,
} from '@google/adk/internal';
import * as fs from 'node:fs';
import {isBuiltin} from 'node:module';
import * as path from 'node:path';
import {getServiceRegistry} from '../cli/service_registry.js';
import {getErrnoCode, getErrorMessage} from './error_utils.js';
import {redactUriPassword} from './redact_uri.js';

/** Options for {@link createSessionServiceFromOptions}. */
export interface CreateSessionServiceFromOptionsParams {
  /** Base directory for `.adk/` storage and `.env` lookup. */
  readonly baseDir: string;
  /** Optional session service URI overriding defaults. */
  readonly sessionServiceUri?: string;
  /** Optional database options forwarded to `DatabaseSessionService`. */
  readonly sessionDbOptions?: DatabaseSessionServiceOptions;
  /** Whether local `.adk/` storage is preferred when no URI is provided. */
  readonly useLocalStorage?: boolean;
  /** Whether local storage is scoped per agent subdirectory. */
  readonly perAgent?: boolean;
}

/** Options for {@link createMemoryServiceFromOptions}. */
export interface CreateMemoryServiceFromOptionsParams {
  /** Base directory for `.env` lookup. */
  readonly baseDir: string;
  /** Optional memory service URI overriding the in-memory default. */
  readonly memoryServiceUri?: string;
}

/** Options for {@link createArtifactServiceFromOptions}. */
export interface CreateArtifactServiceFromOptionsParams {
  /** Base directory for `.adk/artifacts` storage. */
  readonly baseDir: string;
  /** Optional artifact service URI overriding defaults. */
  readonly artifactServiceUri?: string;
  /** Whether unregistered artifact URIs throw instead of falling back. */
  readonly strictUri?: boolean;
  /** Whether local `.adk/` storage is preferred when no URI is provided. */
  readonly useLocalStorage?: boolean;
  /** Whether local storage is scoped per agent subdirectory. */
  readonly perAgent?: boolean;
}

function isDirWritable(dirPath: string): boolean {
  try {
    if (!fs.statSync(dirPath).isDirectory()) return false;
    fs.accessSync(dirPath, fs.constants.W_OK | fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function resolveStorageService<T>(params: {
  kind: 'session' | 'artifact';
  baseDir: string;
  uri?: string;
  strictUri?: boolean;
  useLocalStorage?: boolean;
  resolveUri: (uri: string, basePath: string) => T | undefined;
  createLocal: (basePath: string) => T;
  createMemory: () => T;
}): T {
  const {kind, uri, createMemory} = params;
  const basePath = path.resolve(params.baseDir);
  if (uri) {
    const redacted = redactUriPassword(uri);
    logger.info(`Using ${kind} service URI: ${redacted}`);
    const service = params.resolveUri(uri, basePath);
    if (service !== undefined) return service;
    if (params.strictUri ?? true) {
      throw new Error(`Unsupported ${kind} service URI: ${redacted}`);
    }
    logger.warn(`Unsupported ${kind} service URI: ${redacted}, using memory.`);
    return createMemory();
  }
  const warnMem = (msg: string) => (logger.warn(msg), createMemory());
  if (isEnvEnabled('ADK_DISABLE_LOCAL_STORAGE')) {
    return warnMem('ADK_DISABLE_LOCAL_STORAGE is set; using in-memory.');
  }
  if (isEnvEnabled('ADK_FORCE_LOCAL_STORAGE')) {
    if (!isDirWritable(basePath)) return warnMem(`${basePath} not writable.`);
  } else if (!(params.useLocalStorage ?? true)) {
    logger.debug(`Local ${kind} disabled; using in-memory.`);
    return createMemory();
  } else if (
    process.env['K_SERVICE'] ||
    process.env['KUBERNETES_SERVICE_HOST']
  ) {
    return warnMem('Cloud Run/K8s detected; using in-memory.');
  } else if (!isDirWritable(basePath)) {
    return warnMem(`${basePath} not writable; using in-memory.`);
  }
  try {
    return params.createLocal(basePath);
  } catch (error: unknown) {
    const code = getErrnoCode(error);
    if (code !== 'EACCES' && code !== 'EPERM' && code !== 'EROFS') throw error;
    return warnMem(`Local ${kind} init failed (${getErrorMessage(error)}).`);
  }
}

/** Closes `service` when it exposes a `close()` method, logging warnings on failure. */
export async function closeClosableService(
  service: unknown,
  log: {warn(message: string): void} = logger,
): Promise<void> {
  if (
    !service ||
    typeof service !== 'object' ||
    !('close' in service) ||
    typeof service.close !== 'function'
  ) {
    return;
  }
  try {
    await service.close();
  } catch (error: unknown) {
    log.warn(`Failed to close service: ${getErrorMessage(error)}`);
  }
}

/** Creates a `BaseSessionService` from CLI or server options. */
export function createSessionServiceFromOptions(
  options: CreateSessionServiceFromOptionsParams,
): BaseSessionService {
  return resolveStorageService({
    kind: 'session',
    baseDir: options.baseDir,
    uri: options.sessionServiceUri,
    useLocalStorage: options.useLocalStorage,
    resolveUri: (u, agentsDir) => {
      const dbOpts = options.sessionDbOptions;
      const opts = dbOpts ? {agentsDir, sessionDbOptions: dbOpts} : {agentsDir};
      return getServiceRegistry().createSessionService(u, opts);
    },
    createMemory: () => new InMemorySessionService(),
    createLocal: (basePath) => {
      if (!isBuiltin('node:sqlite')) {
        logger.warn('node:sqlite unavailable; using memory.');
        return new InMemorySessionService();
      }
      const perAgent = options.perAgent ?? true;
      return createLocalSessionService({baseDir: basePath, perAgent});
    },
  });
}

/** Creates a `BaseMemoryService` from CLI or server options. */
export function createMemoryServiceFromOptions(
  options: CreateMemoryServiceFromOptionsParams,
): BaseMemoryService {
  const uri = options.memoryServiceUri;
  if (!uri) return new InMemoryMemoryService();
  const redacted = redactUriPassword(uri);
  logger.info(`Using memory service URI: ${redacted}`);
  const agentsDir = path.resolve(options.baseDir);
  const svc = getServiceRegistry().createMemoryService(uri, {agentsDir});
  if (!svc) throw new Error(`Unsupported memory service URI: ${redacted}`);
  return svc;
}

/** Creates a `BaseArtifactService` from CLI or server options. */
export function createArtifactServiceFromOptions(
  options: CreateArtifactServiceFromOptionsParams,
): BaseArtifactService {
  const perAgent = options.perAgent ?? true;
  return resolveStorageService({
    kind: 'artifact',
    baseDir: options.baseDir,
    uri: options.artifactServiceUri,
    strictUri: options.strictUri ?? false,
    useLocalStorage: options.useLocalStorage,
    resolveUri: (u, agentsDir) =>
      getServiceRegistry().createArtifactService(u, {agentsDir}),
    createMemory: () => new InMemoryArtifactService(),
    createLocal: (basePath) => {
      const legacy = new DotAdkFolder(basePath).artifactsDir;
      if (
        perAgent &&
        fs.statSync(legacy, {throwIfNoEntry: false})?.isDirectory()
      ) {
        logger.warn(
          `Found legacy shared artifacts at ${legacy}; move apps/<appName> into <agent>/.adk/artifacts/apps/<appName>.`,
        );
      }
      return createLocalArtifactService({baseDir: basePath, perAgent});
    },
  });
}
