/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import * as adkPublic from '@google/adk';
import {
  createEvent,
  createEventActions,
  FileArtifactService,
  InputValidationError,
  isSqliteSessionService,
  SqliteSessionService,
} from '@google/adk';
import {
  createLocalArtifactService,
  type CreateLocalArtifactServiceOptions,
  createLocalDatabaseSessionService,
  type CreateLocalDatabaseSessionServiceOptions,
  createLocalSessionService,
  type CreateLocalSessionServiceOptions,
  PerAgentDatabaseSessionService,
  PerAgentFileArtifactService,
  type PerAgentStorageOptions,
} from '@google/adk/internal';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {afterEach, describe, expect, it, vi} from 'vitest';

const b64 = (text: string) => Buffer.from(text, 'utf-8').toString('base64');
const exists = (...parts: string[]) => fs.existsSync(path.join(...parts));
const makePart = (text: string) => ({
  inlineData: {data: b64(text), mimeType: 'text/plain'},
});

async function seedLegacyArtifact(agentsRoot: string) {
  const scope = {appName: 'agentA', userId: 'userA', sessionId: 'sessionA'};
  const legacy = new FileArtifactService(
    path.join(agentsRoot, '.adk', 'artifacts'),
  );
  await legacy.saveArtifact({
    ...scope,
    filename: 'legacy.txt',
    artifact: makePart('old'),
  });
  return {legacy, scope};
}

describe('cli/utils/local_storage', () => {
  const dirs: string[] = [];
  const openServices: Array<{close: () => Promise<void>}> = [];
  const baseScope = {userId: 'userA', sessionId: 'sessionA'};
  const reqA = {appName: 'agentA', userId: 'userA'};
  const reqB = {appName: 'agentB', userId: 'userB'};
  const mkTmp = () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'adk-local-storage-'));
    dirs.push(dir);
    return dir;
  };
  const track = <T extends {close: () => Promise<void>}>(s: T): T => {
    openServices.push(s);
    return s;
  };

  afterEach(async () => {
    vi.restoreAllMocks();
    await Promise.allSettled(openServices.splice(0).map((s) => s.close()));
    for (const d of dirs.splice(0))
      fs.rmSync(d, {recursive: true, force: true});
  });

  it('omits local storage helpers from @google/adk and rejects invalid paths', () => {
    const hidden = [
      'createLocalDatabaseSessionService',
      'createLocalSessionService',
      'createLocalArtifactService',
      'PerAgentDatabaseSessionService',
      'PerAgentFileArtifactService',
    ];
    for (const name of hidden)
      expect(Object.hasOwn(adkPublic, name)).toBe(false);
    const builders = [
      (baseDir: string) => createLocalDatabaseSessionService({baseDir}),
      (baseDir: string) => createLocalSessionService({baseDir}),
      (baseDir: string) => createLocalSessionService({baseDir, perAgent: true}),
      (baseDir: string) => createLocalArtifactService({baseDir}),
      (baseDir: string) =>
        createLocalArtifactService({baseDir, perAgent: true}),
      (agentsRoot: string) => new PerAgentDatabaseSessionService({agentsRoot}),
      (agentsRoot: string) => new PerAgentFileArtifactService({agentsRoot}),
    ];
    for (const build of builders) {
      for (const bad of ['', '   ', 'bad\x00path']) {
        expect(() => build(bad)).toThrow(InputValidationError);
      }
    }
  });

  describe('session storage', () => {
    it('creates SqliteSessionService backed by .adk/session.db by default', async () => {
      const firstDir = mkTmp();
      const dbOpts: CreateLocalDatabaseSessionServiceOptions = {
        baseDir: firstDir,
      };
      const dbService = track(createLocalDatabaseSessionService(dbOpts));
      expect(isSqliteSessionService(dbService)).toBe(true);
      const s1 = await dbService.createSession({appName: 'app', userId: 'u'});
      expect(s1.appName).toBe('app');
      expect(exists(firstDir, '.adk', 'session.db')).toBe(true);

      const secondDir = mkTmp();
      const factoryOpts: CreateLocalSessionServiceOptions = {
        baseDir: secondDir,
      };
      const factoryService = createLocalSessionService(factoryOpts);
      expect(isSqliteSessionService(factoryService)).toBe(true);
      if (factoryService instanceof SqliteSessionService) track(factoryService);
      await factoryService.createSession({appName: 'app', userId: 'u'});
      expect(exists(secondDir, '.adk', 'session.db')).toBe(true);
    });

    it('isolates per-agent and nested .adk/session.db stores and delegates operations', async () => {
      const tempDir = mkTmp();
      fs.mkdirSync(path.join(tempDir, 'agentA'));
      fs.mkdirSync(path.join(tempDir, 'agentB'));
      const nested = path.join(tempDir, 'multiAgent', 'helloWorld');
      fs.mkdirSync(nested, {recursive: true});
      const opts: PerAgentStorageOptions = {agentsRoot: tempDir};
      const service = track(new PerAgentDatabaseSessionService(opts));

      const sA = await service.createSession({...reqA, state: {topic: 'a'}});
      await service.createSession(reqB);
      await service.createSession({
        appName: 'multiAgent.helloWorld',
        userId: 'userA',
      });
      expect(exists(tempDir, 'agentA', '.adk', 'session.db')).toBe(true);
      expect(exists(tempDir, 'agentB', '.adk', 'session.db')).toBe(true);
      expect(exists(nested, '.adk', 'session.db')).toBe(true);
      expect(exists(tempDir, 'multiAgent.helloWorld')).toBe(false);
      expect(exists(tempDir, '.adk')).toBe(false);

      const event = createEvent({
        invocationId: 'inv-1',
        author: 'user',
        actions: createEventActions({stateDelta: {step: 2}}),
      });
      await service.appendEvent({session: sA, event});
      const got = await service.getSession({...reqA, sessionId: sA.id});
      expect(got?.state['step']).toBe(2);
      const listA = await service.listSessions({appName: 'agentA'});
      const listB = await service.listSessions({appName: 'agentB'});
      expect(listA.sessions.map((s) => s.appName)).toEqual(['agentA']);
      expect(listB.sessions.map((s) => s.appName)).toEqual(['agentB']);
      await service.deleteSession({...reqA, sessionId: sA.id});
      expect(
        (await service.listSessions({appName: 'agentA'})).sessions,
      ).toEqual([]);
    });

    it('creates PerAgentDatabaseSessionService via factory, copies appNameToDir, and rejects reserved names', async () => {
      const tempDir = mkTmp();
      fs.mkdirSync(path.join(tempDir, 'agentFolder'));
      fs.mkdirSync(path.join(tempDir, 'otherFolder'));
      const appNameToDir: Record<string, string> = {customApp: 'agentFolder'};

      const service = createLocalSessionService({
        baseDir: tempDir,
        perAgent: true,
        appNameToDir,
      });
      appNameToDir['customApp'] = 'otherFolder';
      expect(service).toBeInstanceOf(PerAgentDatabaseSessionService);
      if (service instanceof PerAgentDatabaseSessionService) track(service);

      const s = await service.createSession({
        appName: 'customApp',
        userId: 'u',
      });
      expect(s.appName).toBe('customApp');
      expect(exists(tempDir, 'agentFolder', '.adk', 'session.db')).toBe(true);
      expect(exists(tempDir, 'otherFolder', '.adk', 'session.db')).toBe(false);

      await expect(
        service.createSession({appName: '__internal', userId: 'u'}),
      ).rejects.toThrow(/reserved/);
      expect(exists(tempDir, '__internal')).toBe(false);
      expect(exists(tempDir, '.adk')).toBe(false);
    });

    it('caches one SqliteSessionService per directory, supports await using, and surfaces close errors', async () => {
      const tempDir = mkTmp();
      const closeSpy = vi.spyOn(SqliteSessionService.prototype, 'close');
      {
        await using svc = new PerAgentDatabaseSessionService({
          agentsRoot: tempDir,
        });
        await svc.createSession({
          appName: 'multiAgent.helloWorld',
          userId: 'u',
        });
        await svc.createSession({
          appName: 'multiAgent/helloWorld',
          userId: 'u2',
        });
        await svc.createSession(reqB);
        expect(closeSpy).not.toHaveBeenCalled();
      }
      expect(closeSpy).toHaveBeenCalledTimes(2);

      const service = new PerAgentDatabaseSessionService({agentsRoot: tempDir});
      await service.createSession(reqA);
      await service.createSession(reqB);
      const err1 = new Error('close-1');
      const err2 = new Error('close-2');
      closeSpy.mockRejectedValueOnce(err1).mockResolvedValueOnce(undefined);
      await expect(service.close()).rejects.toBe(err1);
      expect(closeSpy).toHaveBeenCalledTimes(4);

      await service.createSession(reqA);
      await service.createSession(reqB);
      closeSpy.mockRejectedValueOnce(err1).mockRejectedValueOnce(err2);
      await expect(service.close()).rejects.toMatchObject({
        name: 'AggregateError',
        errors: [err1, err2],
      });
    });
  });

  describe('artifact storage', () => {
    it('creates a FileArtifactService under .adk/artifacts when perAgent is omitted', async () => {
      const tempDir = mkTmp();
      const opts: CreateLocalArtifactServiceOptions = {baseDir: tempDir};
      const service = createLocalArtifactService(opts);
      const req = {appName: 'localApp', ...baseScope, filename: 'hello.txt'};

      expect(service).toBeInstanceOf(FileArtifactService);
      expect(exists(tempDir, '.adk', 'artifacts')).toBe(true);
      await service.saveArtifact({...req, artifact: makePart('hello')});
      expect((await service.loadArtifact(req))?.inlineData?.data).toBe(
        b64('hello'),
      );
    });

    it('isolates per-agent artifacts, supports appNameToDir, and delegates all operations', async () => {
      const tempDir = mkTmp();
      fs.mkdirSync(path.join(tempDir, 'agentFolder'));
      fs.mkdirSync(path.join(tempDir, 'otherFolder'));
      const appNameToDir: Record<string, string> = {
        customApp: 'agentFolder',
        nestedApp: 'nested/folder',
      };
      const service = createLocalArtifactService({
        baseDir: tempDir,
        perAgent: true,
        appNameToDir,
      });
      appNameToDir['customApp'] = 'otherFolder';
      expect(service).toBeInstanceOf(PerAgentFileArtifactService);

      const req = {appName: 'customApp', ...baseScope, filename: 'file.txt'};
      expect(
        await service.saveArtifact({...req, artifact: makePart('data')}),
      ).toBe(0);
      await service.saveArtifact({
        appName: 'nestedApp',
        ...baseScope,
        filename: 'nested.txt',
        artifact: makePart('nested'),
      });
      expect(exists(tempDir, 'agentFolder', '.adk', 'artifacts')).toBe(true);
      expect(exists(tempDir, 'nested', 'folder', '.adk', 'artifacts')).toBe(
        true,
      );
      expect(exists(tempDir, 'customApp')).toBe(false);
      expect(exists(tempDir, 'otherFolder', '.adk')).toBe(false);
      expect(exists(tempDir, '.adk')).toBe(false);

      expect((await service.loadArtifact(req))?.inlineData?.data).toBe(
        b64('data'),
      );
      expect(await service.listVersions(req)).toEqual([0]);
      expect(await service.listArtifactVersions(req)).toHaveLength(1);
      expect(await service.getArtifactVersion(req)).toBeDefined();
      expect(
        await service.listArtifactKeys({appName: 'nestedApp', ...baseScope}),
      ).toEqual(['nested.txt']);
      await service.deleteArtifact(req);
      expect(
        await service.listArtifactKeys({appName: 'customApp', ...baseScope}),
      ).toEqual([]);
    });

    it('reads legacy shared-root artifacts, writes per-agent only, and deletes legacy copies', async () => {
      const tempDir = mkTmp();
      const {legacy, scope} = await seedLegacyArtifact(tempDir);
      const service = new PerAgentFileArtifactService({agentsRoot: tempDir});
      const legacyReq = {...scope, filename: 'legacy.txt'};

      expect((await service.loadArtifact(legacyReq))?.inlineData?.data).toBe(
        b64('old'),
      );
      expect(await service.listVersions(legacyReq)).toEqual([0]);
      expect(await service.listArtifactVersions(legacyReq)).toHaveLength(1);
      expect(await service.getArtifactVersion(legacyReq)).toBeDefined();

      await service.saveArtifact({
        ...scope,
        filename: 'new.txt',
        artifact: makePart('new'),
      });
      expect(await legacy.listArtifactKeys(scope)).toEqual(['legacy.txt']);
      expect(await service.listArtifactKeys(scope)).toEqual([
        'legacy.txt',
        'new.txt',
      ]);

      await service.deleteArtifact(legacyReq);
      expect(await service.loadArtifact(legacyReq)).toBeUndefined();
      expect(await legacy.listArtifactKeys(scope)).toEqual([]);

      await legacy.saveArtifact({
        ...scope,
        filename: 'keep.txt',
        artifact: makePart('keep'),
      });
      vi.spyOn(
        FileArtifactService.prototype,
        'deleteArtifact',
      ).mockRejectedValueOnce(new Error('per-agent delete failed'));
      await expect(
        service.deleteArtifact({...scope, filename: 'keep.txt'}),
      ).rejects.toThrow('per-agent delete failed');
      expect(await legacy.listArtifactKeys(scope)).toEqual(['keep.txt']);
    });

    it('skips legacy fallback when missing or non-directory, rejects reserved names, and caches services', async () => {
      const tempDir = mkTmp();
      const service = new PerAgentFileArtifactService({agentsRoot: tempDir});
      const scope = {appName: 'agentA', ...baseScope};
      expect(
        await service.loadArtifact({...scope, filename: 'missing.txt'}),
      ).toBeUndefined();
      expect(exists(tempDir, '.adk')).toBe(false);

      const fileRoot = mkTmp();
      fs.mkdirSync(path.join(fileRoot, '.adk'));
      fs.writeFileSync(path.join(fileRoot, '.adk', 'artifacts'), 'not-a-dir');
      const listSpy = vi.spyOn(
        FileArtifactService.prototype,
        'listArtifactKeys',
      );
      const fileLegacy = new PerAgentFileArtifactService({
        agentsRoot: fileRoot,
      });
      expect(await fileLegacy.listArtifactKeys(scope)).toEqual([]);
      expect(listSpy).toHaveBeenCalledTimes(1);

      const reserved = {appName: '__internal', ...baseScope};
      await expect(
        service.saveArtifact({
          ...reserved,
          filename: 'f.txt',
          artifact: makePart('x'),
        }),
      ).rejects.toThrow(/reserved/);
      await expect(service.listArtifactKeys(reserved)).rejects.toThrow(
        /reserved/,
      );
      await expect(
        service.deleteArtifact({...reserved, filename: 'f.txt'}),
      ).rejects.toThrow(/reserved/);
      expect(exists(tempDir, '__internal')).toBe(false);

      const saveSpy = vi.spyOn(FileArtifactService.prototype, 'saveArtifact');
      const aliased = new PerAgentFileArtifactService({
        agentsRoot: tempDir,
        appNameToDir: {
          appOne: 'multiAgent.helloWorld',
          appTwo: 'multiAgent/helloWorld',
        },
      });
      await aliased.saveArtifact({
        appName: 'appOne',
        ...baseScope,
        filename: '1.txt',
        artifact: makePart('1'),
      });
      await aliased.saveArtifact({
        appName: 'appTwo',
        ...baseScope,
        filename: '2.txt',
        artifact: makePart('2'),
      });
      expect(saveSpy).toHaveBeenCalledTimes(2);
      expect(saveSpy.mock.contexts[0]).toBe(saveSpy.mock.contexts[1]);
    });
  });
});
