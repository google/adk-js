/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import type {Part} from '@google/genai';
import * as fs from 'node:fs';

import type {
  ArtifactVersion,
  BaseArtifactService,
  DeleteArtifactRequest,
  ListArtifactKeysRequest,
  ListVersionsRequest,
  LoadArtifactRequest,
  SaveArtifactRequest,
} from '../../artifacts/base_artifact_service.js';
import {
  assertSafeSegment,
  FileArtifactService,
} from '../../artifacts/file_artifact_service.js';
import {InputValidationError} from '../../errors/input_validation_error.js';
import type {Event} from '../../events/event.js';
import {
  type AppendEventRequest,
  BaseSessionService,
  type CreateSessionRequest,
  type DeleteSessionRequest,
  type GetSessionRequest,
  type ListSessionsRequest,
  type ListSessionsResponse,
} from '../../sessions/base_session_service.js';
import type {Session} from '../../sessions/session.js';
import {SqliteSessionService} from '../../sessions/sqlite_session_service.js';
import {logger} from '../../utils/logger.js';
import {
  DotAdkFolder,
  dotAdkFolderForAgent,
  resolveNonEmptyPath,
} from './dot_adk_folder.js';

function rejectReservedAppName(appName: string): void {
  if (appName.startsWith('__')) {
    throw new InputValidationError(
      `Invalid appName '${appName}': names starting with '__' are reserved.`,
    );
  }
}

function copyAppNameToDir(
  appNameToDir?: Readonly<Record<string, string>>,
): ReadonlyMap<string, string> {
  return new Map(appNameToDir ? Object.entries(appNameToDir) : []);
}

/**
 * Options for {@link createLocalDatabaseSessionService}.
 */
export interface CreateLocalDatabaseSessionServiceOptions {
  /** Base agent directory whose `.adk/session.db` will store sessions. */
  readonly baseDir: string;
}

/**
 * Options for {@link createLocalSessionService}.
 */
export interface CreateLocalSessionServiceOptions {
  /** Base directory for the agent (or agents root when `perAgent` is true). */
  readonly baseDir: string;
  /** Whether to route storage into each agent's `.adk/session.db` database. */
  readonly perAgent?: boolean;
  /** Optional mapping from logical `appName` to agent folder name. */
  readonly appNameToDir?: Readonly<Record<string, string>>;
}

/**
 * Options for {@link createLocalArtifactService}.
 */
export interface CreateLocalArtifactServiceOptions {
  /** Base directory for the agent (or agents root when `perAgent` is true). */
  readonly baseDir: string;
  /** Whether to route storage into each agent's `.adk/artifacts` directory. */
  readonly perAgent?: boolean;
  /** Optional mapping from logical `appName` to agent folder name. */
  readonly appNameToDir?: Readonly<Record<string, string>>;
}

/**
 * Options for {@link PerAgentDatabaseSessionService} and
 * {@link PerAgentFileArtifactService}.
 */
export interface PerAgentStorageOptions {
  /** Root directory containing all agent subdirectories. */
  readonly agentsRoot: string;
  /** Optional mapping from logical `appName` to agent folder name. */
  readonly appNameToDir?: Readonly<Record<string, string>>;
}

/**
 * Creates a SQLite-backed session service at `<baseDir>/.adk/session.db`.
 *
 * @throws {InputValidationError} If `baseDir` is empty or contains a null byte.
 */
export function createLocalDatabaseSessionService({
  baseDir,
}: CreateLocalDatabaseSessionServiceOptions): SqliteSessionService {
  const folder = new DotAdkFolder(baseDir);
  fs.mkdirSync(folder.dotAdkDir, {recursive: true});

  logger.info(`Creating local session service at ${folder.sessionDbPath}`);
  return new SqliteSessionService(folder.sessionDbPath);
}

/**
 * Creates a SQLite-backed session service under `.adk/session.db`.
 *
 * When `perAgent` is `true`, returns a {@link PerAgentDatabaseSessionService}
 * rooted at `baseDir`. Otherwise creates `<baseDir>/.adk/session.db` and
 * returns a {@link SqliteSessionService}.
 *
 * @throws {InputValidationError} If `baseDir` is empty or contains a null byte.
 */
export function createLocalSessionService({
  baseDir,
  perAgent = false,
  appNameToDir,
}: CreateLocalSessionServiceOptions): BaseSessionService {
  if (perAgent) {
    const service = new PerAgentDatabaseSessionService({
      agentsRoot: baseDir,
      appNameToDir,
    });
    logger.info(`Using per-agent session storage rooted at ${baseDir}`);
    return service;
  }

  return createLocalDatabaseSessionService({baseDir});
}

/**
 * Creates a file-backed artifact service under `.adk/artifacts`.
 *
 * When `perAgent` is `true`, returns a {@link PerAgentFileArtifactService}
 * rooted at `baseDir`. Otherwise creates `<baseDir>/.adk/artifacts` and
 * returns a {@link FileArtifactService}.
 *
 * @throws {InputValidationError} If `baseDir` is empty or contains a null byte.
 */
export function createLocalArtifactService({
  baseDir,
  perAgent = false,
  appNameToDir,
}: CreateLocalArtifactServiceOptions): BaseArtifactService {
  if (perAgent) {
    const service = new PerAgentFileArtifactService({
      agentsRoot: baseDir,
      appNameToDir,
    });
    logger.info(`Using per-agent artifact storage rooted at ${baseDir}`);
    return service;
  }

  const folder = new DotAdkFolder(baseDir);
  fs.mkdirSync(folder.artifactsDir, {recursive: true});
  logger.info(`Using file artifact service at ${folder.artifactsDir}`);
  return new FileArtifactService(folder.artifactsDir);
}

/**
 * Routes session storage to per-agent `<agentDir>/.adk/session.db` databases.
 */
export class PerAgentDatabaseSessionService
  extends BaseSessionService
  implements AsyncDisposable
{
  private readonly agentsRoot: string;
  private readonly appNameToDir: ReadonlyMap<string, string>;
  private readonly services = new Map<string, SqliteSessionService>();

  /**
   * Creates a per-agent session service rooted at `agentsRoot`.
   *
   * @throws {InputValidationError} If `agentsRoot` is empty or contains a null
   *     byte.
   */
  constructor({agentsRoot, appNameToDir}: PerAgentStorageOptions) {
    super();
    this.agentsRoot = resolveNonEmptyPath(agentsRoot, 'agentsRoot');
    this.appNameToDir = copyAppNameToDir(appNameToDir);
  }

  private getService(appName: string): SqliteSessionService {
    rejectReservedAppName(appName);
    const storageKey = this.appNameToDir.get(appName) ?? appName;
    const folder = dotAdkFolderForAgent({
      agentsRoot: this.agentsRoot,
      appName: storageKey,
    });

    const existing = this.services.get(folder.agentDir);
    if (existing) {
      return existing;
    }

    const created = createLocalDatabaseSessionService({
      baseDir: folder.agentDir,
    });
    this.services.set(folder.agentDir, created);
    return created;
  }

  /**
   * Creates a session inside the target agent's `.adk/session.db`.
   */
  override async createSession(
    request: CreateSessionRequest,
  ): Promise<Session> {
    return this.getService(request.appName).createSession(request);
  }

  /**
   * Retrieves a session from the target agent's `.adk/session.db`.
   */
  override async getSession(
    request: GetSessionRequest,
  ): Promise<Session | undefined> {
    return this.getService(request.appName).getSession(request);
  }

  /**
   * Lists sessions stored in the target agent's `.adk/session.db`.
   */
  override async listSessions(
    request: ListSessionsRequest,
  ): Promise<ListSessionsResponse> {
    return this.getService(request.appName).listSessions(request);
  }

  /**
   * Deletes a session from the target agent's `.adk/session.db`.
   */
  override async deleteSession(request: DeleteSessionRequest): Promise<void> {
    return this.getService(request.appName).deleteSession(request);
  }

  /**
   * Appends an event to the target agent's `.adk/session.db`.
   */
  override async appendEvent(request: AppendEventRequest): Promise<Event> {
    return this.getService(request.session.appName).appendEvent(request);
  }

  /**
   * Closes all cached per-agent session services concurrently.
   */
  async close(): Promise<void> {
    const services = [...this.services.values()];
    this.services.clear();

    const results = await Promise.allSettled(
      services.map((service) => service.close()),
    );
    const errors: unknown[] = [];
    for (const result of results) {
      if (result.status === 'rejected') {
        errors.push(result.reason);
      }
    }
    if (errors.length === 1) {
      throw errors[0];
    }
    if (errors.length > 1) {
      throw new AggregateError(
        errors,
        'Failed to close one or more local session services.',
      );
    }
  }

  /**
   * Disposes this service by calling {@link close}.
   */
  async [Symbol.asyncDispose](): Promise<void> {
    await this.close();
  }
}

/**
 * Routes artifact storage to per-agent `<agentDir>/.adk/artifacts` directories,
 * falling back to reading or deleting pre-existing app-scoped entries from a
 * shared `<agentsRoot>/.adk/artifacts` root when present.
 */
export class PerAgentFileArtifactService implements BaseArtifactService {
  private readonly agentsRoot: string;
  private readonly appNameToDir: ReadonlyMap<string, string>;
  private readonly services = new Map<string, BaseArtifactService>();
  private legacyService?: FileArtifactService;

  /**
   * Creates a per-agent artifact service rooted at `agentsRoot`.
   *
   * @throws {InputValidationError} If `agentsRoot` is empty or contains a null
   *     byte.
   */
  constructor({agentsRoot, appNameToDir}: PerAgentStorageOptions) {
    this.agentsRoot = resolveNonEmptyPath(agentsRoot, 'agentsRoot');
    this.appNameToDir = copyAppNameToDir(appNameToDir);
  }

  private getService(appName: string): BaseArtifactService {
    rejectReservedAppName(appName);
    assertSafeSegment(appName, 'appName');
    const storageKey = this.appNameToDir.get(appName) ?? appName;
    const folder = dotAdkFolderForAgent({
      agentsRoot: this.agentsRoot,
      appName: storageKey,
    });

    const existing = this.services.get(folder.agentDir);
    if (existing) {
      return existing;
    }

    const created = createLocalArtifactService({
      baseDir: folder.agentDir,
    });
    this.services.set(folder.agentDir, created);
    return created;
  }

  private getLegacyService(): FileArtifactService | undefined {
    if (this.legacyService) {
      return this.legacyService;
    }
    const legacyDir = new DotAdkFolder(this.agentsRoot).artifactsDir;
    if (!fs.statSync(legacyDir, {throwIfNoEntry: false})?.isDirectory()) {
      return undefined;
    }
    this.legacyService = new FileArtifactService(legacyDir);
    return this.legacyService;
  }

  /**
   * Saves an artifact in the target agent's `.adk/artifacts` store.
   */
  async saveArtifact(request: SaveArtifactRequest): Promise<number> {
    return this.getService(request.appName).saveArtifact(request);
  }

  /**
   * Loads an artifact from the target agent's store, falling back to a legacy
   * shared `.adk/artifacts` directory when present.
   */
  async loadArtifact(request: LoadArtifactRequest): Promise<Part | undefined> {
    const result = await this.getService(request.appName).loadArtifact(request);
    if (result !== undefined) {
      return result;
    }
    const legacy = this.getLegacyService();
    return legacy ? legacy.loadArtifact(request) : undefined;
  }

  /**
   * Lists artifact keys for an agent, unioning entries from a legacy shared
   * `.adk/artifacts` directory when present.
   */
  async listArtifactKeys(request: ListArtifactKeysRequest): Promise<string[]> {
    const service = this.getService(request.appName);
    const legacy = this.getLegacyService();
    if (!legacy) {
      return service.listArtifactKeys(request);
    }
    const [keys, legacyKeys] = await Promise.all([
      service.listArtifactKeys(request),
      legacy.listArtifactKeys(request),
    ]);
    return [...new Set([...keys, ...legacyKeys])].sort();
  }

  /**
   * Deletes an artifact from the agent store and any legacy shared store copy.
   */
  async deleteArtifact(request: DeleteArtifactRequest): Promise<void> {
    const service = this.getService(request.appName);
    await service.deleteArtifact(request);
    const legacy = this.getLegacyService();
    if (legacy) {
      await legacy.deleteArtifact(request);
    }
  }

  /**
   * Lists version numbers from the agent store, falling back to a legacy shared
   * store when none exist in the per-agent store.
   */
  async listVersions(request: ListVersionsRequest): Promise<number[]> {
    const versions = await this.getService(request.appName).listVersions(
      request,
    );
    if (versions.length > 0) {
      return versions;
    }
    const legacy = this.getLegacyService();
    return legacy ? legacy.listVersions(request) : versions;
  }

  /**
   * Lists version metadata from the agent store, falling back to a legacy
   * shared store when none exist in the per-agent store.
   */
  async listArtifactVersions(
    request: ListVersionsRequest,
  ): Promise<ArtifactVersion[]> {
    const versions = await this.getService(
      request.appName,
    ).listArtifactVersions(request);
    if (versions.length > 0) {
      return versions;
    }
    const legacy = this.getLegacyService();
    return legacy ? legacy.listArtifactVersions(request) : versions;
  }

  /**
   * Gets artifact version metadata from the agent store, falling back to a
   * legacy shared store when not found in the per-agent store.
   */
  async getArtifactVersion(
    request: LoadArtifactRequest,
  ): Promise<ArtifactVersion | undefined> {
    const result = await this.getService(request.appName).getArtifactVersion(
      request,
    );
    if (result !== undefined) {
      return result;
    }
    const legacy = this.getLegacyService();
    return legacy ? legacy.getArtifactVersion(request) : undefined;
  }
}
