/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  DatabaseSessionService,
  FileArtifactService,
  InMemoryArtifactService,
  InMemoryMemoryService,
  InMemorySessionService,
  logger,
  SqliteSessionService,
} from '@google/adk';
import {
  createLocalArtifactService,
  createLocalSessionService,
  PerAgentDatabaseSessionService,
  PerAgentFileArtifactService,
} from '@google/adk/internal';
import * as fs from 'node:fs';
import {isBuiltin} from 'node:module';
import * as os from 'node:os';
import * as path from 'node:path';
import {pathToFileURL} from 'node:url';
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';
import {getServiceRegistry} from '../../src/cli/service_registry.js';
import {
  closeClosableService,
  createArtifactServiceFromOptions as makeArt,
  createMemoryServiceFromOptions as makeMem,
  createSessionServiceFromOptions as makeSess,
} from '../../src/utils/service_factory.js';

vi.mock('node:fs', async (orig) => {
  const actual = await orig<typeof import('node:fs')>();
  return {...actual, statSync: vi.fn(actual.statSync)};
});
vi.mock('node:module', async (orig) => {
  const actual = await orig<typeof import('node:module')>();
  return {...actual, isBuiltin: vi.fn(actual.isBuiltin)};
});
vi.mock('@google/adk/internal', async (orig) => {
  const actual = await orig<typeof import('@google/adk/internal')>();
  return {
    ...actual,
    createLocalSessionService: vi.fn(actual.createLocalSessionService),
    createLocalArtifactService: vi.fn(actual.createLocalArtifactService),
  };
});

const errno = (code: string) => Object.assign(new Error(`Sim ${code}`), {code});
const ok = (v: unknown, c: abstract new (...a: never[]) => unknown) =>
  expect(v).toBeInstanceOf(c);

describe('service factory', () => {
  let baseDir: string;

  const [dEnv, fEnv, kSvc, k8s] = [
    'ADK_DISABLE_LOCAL_STORAGE',
    'ADK_FORCE_LOCAL_STORAGE',
    'K_SERVICE',
    'KUBERNETES_SERVICE_HOST',
  ];

  beforeEach(() => {
    baseDir = fs.mkdtempSync(path.join(os.tmpdir(), 'adk-service-factory-'));
    [dEnv, fEnv, kSvc, k8s].forEach((k) => vi.stubEnv(k, undefined));
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    fs.rmSync(baseDir, {recursive: true, force: true});
  });

  it('delegates explicit URIs to ServiceRegistry, redacts logs, and enforces strictness', () => {
    const info = vi.spyOn(logger, 'info').mockImplementation(() => {});
    const warn = vi.spyOn(logger, 'warn').mockImplementation(() => {});
    const reg = getServiceRegistry();
    const agentsDir = path.resolve(baseDir);

    const spy = vi
      .spyOn(reg, 'createSessionService')
      .mockReturnValueOnce(new InMemorySessionService());
    const s = (u: string, sessionDbOptions?: {debug: boolean}) =>
      makeSess({
        baseDir,
        sessionServiceUri: u,
        ...(sessionDbOptions ? {sessionDbOptions} : {}),
      });
    ok(s('sqlite:///t.db'), InMemorySessionService);
    expect(spy.mock.calls[0]).toEqual(['sqlite:///t.db', {agentsDir}]);
    expect('sessionDbOptions' in (spy.mock.calls[0]?.[1] ?? {})).toBe(false);

    const dbUri = 'POSTGRESQL://user:secret@localhost:5432/adk?token=abc';
    ok(s(dbUri, {debug: true}), DatabaseSessionService);
    expect(spy).toHaveBeenLastCalledWith(dbUri, {
      agentsDir,
      sessionDbOptions: {debug: true},
    });
    expect(info).toHaveBeenCalledWith(
      'Using session service URI: postgresql://user:***@localhost:5432/adk?token=***',
    );

    const m = (memoryServiceUri?: string) =>
      makeMem({baseDir, memoryServiceUri});
    ok(m(), InMemoryMemoryService);
    ok(m('memory://'), InMemoryMemoryService);
    vi.spyOn(reg, 'createArtifactService').mockReturnValueOnce(
      new InMemoryArtifactService(),
    );
    const a = (artifactServiceUri: string, strictUri?: boolean) =>
      makeArt({baseDir, artifactServiceUri, strictUri});
    ok(a('gs://b'), InMemoryArtifactService);
    ok(
      a(pathToFileURL(path.join(baseDir, 'artifacts')).href),
      FileArtifactService,
    );

    const bad = 'unknown://user:secret@host/path?token=abc';
    const red = 'unknown://user:***@host/path?token=***';
    ok(a(bad), InMemoryArtifactService);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining(red));
    expect(info).toHaveBeenCalledWith(`Using artifact service URI: ${red}`);
    expect(() => s(bad)).toThrow(`Unsupported session service URI: ${red}`);
    expect(() => m(bad)).toThrow(`Unsupported memory service URI: ${red}`);
    expect(() => a(bad, true)).toThrow(
      `Unsupported artifact service URI: ${red}`,
    );
  });

  it('configures local perAgent defaults, legacy warning, node:sqlite fallback, and stat errors', async () => {
    const warn = vi.spyOn(logger, 'warn').mockImplementation(() => {});
    const s1 = makeSess({baseDir});
    ok(s1, PerAgentDatabaseSessionService);
    await closeClosableService(s1);

    const s2 = makeSess({baseDir, perAgent: false});
    ok(s2, SqliteSessionService);
    await s2.createSession({appName: 'demoApp', userId: 'user-1'});
    expect(fs.existsSync(path.join(baseDir, '.adk', 'session.db'))).toBe(true);
    await closeClosableService(s2);

    vi.mocked(isBuiltin).mockReturnValueOnce(false);
    ok(makeSess({baseDir}), InMemorySessionService);

    const legacyDir = path.join(baseDir, '.adk', 'artifacts');
    fs.mkdirSync(legacyDir, {recursive: true});
    ok(makeArt({baseDir}), PerAgentFileArtifactService);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining(legacyDir));

    warn.mockClear();
    ok(makeArt({baseDir, perAgent: false}), FileArtifactService);
    expect(warn).not.toHaveBeenCalled();

    vi.mocked(fs.statSync).mockImplementationOnce(() => {
      throw errno('EACCES');
    });
    ok(makeArt({baseDir}), InMemoryArtifactService);
  });

  describe.each([
    [
      'session',
      makeSess,
      InMemorySessionService,
      PerAgentDatabaseSessionService,
    ],
    ['artifact', makeArt, InMemoryArtifactService, PerAgentFileArtifactService],
  ] as const)(
    '%s local storage fallback matrix',
    (kind, create, inMem, local) => {
      const mockLocal = () =>
        kind === 'session'
          ? vi.mocked(createLocalSessionService)
          : vi.mocked(createLocalArtifactService);
      const call = (dir = baseDir, useLocalStorage?: boolean) =>
        create({baseDir: dir, useLocalStorage});

      it('falls back to in-memory on disabled, cloud, unwritable, and errno', async () => {
        ok(call(baseDir, false), inMem);
        for (const k of [dEnv, kSvc, k8s]) {
          vi.stubEnv(k, '1');
          ok(call(), inMem);
          vi.stubEnv(k, undefined);
        }
        const agentFile = path.join(baseDir, 'agent.ts');
        fs.writeFileSync(agentFile, 'export const rootAgent = {};\n', 'utf-8');
        const missingDir = path.join(baseDir, 'missing');
        ok(call(missingDir), inMem);
        ok(call(agentFile), inMem);

        vi.stubEnv(fEnv, '1');
        vi.stubEnv(kSvc, 'cloud-run-svc');
        const forced = call(baseDir, false);
        ok(forced, local);
        await closeClosableService(forced);
        ok(call(missingDir), inMem);
        vi.stubEnv(fEnv, undefined);
        vi.stubEnv(kSvc, undefined);

        const throwCode = (c: string) => () => {
          throw errno(c);
        };
        for (const code of ['EACCES', 'EPERM', 'EROFS']) {
          mockLocal().mockImplementationOnce(throwCode(code));
          ok(call(), inMem);
        }
        mockLocal().mockImplementationOnce(throwCode('ENOENT'));
        expect(() => call()).toThrow('Sim ENOENT');
      });
    },
  );

  it('closes closable services safely and logs warnings on close errors', async () => {
    const warn = vi.spyOn(logger, 'warn').mockImplementation(() => {});
    const closeOk = vi.fn().mockResolvedValue(undefined);
    await closeClosableService({close: closeOk});
    expect(closeOk).toHaveBeenCalledTimes(1);
    await closeClosableService(undefined);
    await closeClosableService({});
    await closeClosableService(
      {close: vi.fn().mockRejectedValue(new Error('close boom'))},
      logger,
    );
    expect(warn).toHaveBeenCalledWith('Failed to close service: close boom');
  });
});
