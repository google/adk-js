/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {Part} from '@google/genai';
import {describe, expect, it, vi} from 'vitest';
import {Context} from '../../src/agents/context.js';
import {InvocationContext} from '../../src/agents/invocation_context.js';
import {InMemoryArtifactService} from '../../src/artifacts/in_memory_artifact_service.js';
import {ScopedArtifactService} from '../../src/artifacts/scoped_artifact_service.js';
import {
  SessionLoadArtifactRequest,
  SessionSaveArtifactRequest,
} from '../../src/artifacts/session_artifact_service.js';
import {PluginManager} from '../../src/plugins/plugin_manager.js';
import {createSession} from '../../src/sessions/session.js';
import {ForwardingArtifactService} from '../../src/tools/forwarding_artifact_service.js';

function makeArtifactServiceStub() {
  return {
    saveArtifact: vi.fn(),
    loadArtifact: vi.fn(),
    listArtifactKeys: vi.fn(),
    deleteArtifact: vi.fn(),
    listVersions: vi.fn(),
    listArtifactVersions: vi.fn(),
    getArtifactVersion: vi.fn(),
  };
}

function makeToolContext(
  artifactService?: ReturnType<typeof makeArtifactServiceStub>,
) {
  return {
    saveArtifact: vi.fn(),
    loadArtifact: vi.fn(),
    listArtifacts: vi.fn(),
    invocationContext: {
      artifactService,
    },
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
  } as any;
}

describe('ForwardingArtifactService', () => {
  describe('saveArtifact', () => {
    it('retains per-version custom metadata while tracking parent artifact deltas', async () => {
      const session = createSession({
        appName: 'app',
        userId: 'user',
        id: 'session',
      });
      const storage = new ScopedArtifactService(
        new InMemoryArtifactService(),
        session.appName,
        session.userId,
        session.id,
      );
      const context = new Context({
        invocationContext: new InvocationContext({
          invocationId: 'invocation',
          session,
          artifactService: storage,
          pluginManager: new PluginManager([]),
        }),
      });
      const service = new ForwardingArtifactService(context);

      for (const [version, producer] of [
        'first-agent',
        'second-agent',
      ].entries()) {
        const customMetadata = {producer, page: version + 1};
        expect(
          await service.saveArtifact({
            filename: 'report.txt',
            artifact: {text: producer},
            customMetadata,
          }),
        ).toBe(version);
        expect(context.eventActions.artifactDelta).toEqual({
          'report.txt': version,
        });
        expect(
          await storage.getArtifactVersion({filename: 'report.txt', version}),
        ).toMatchObject({version, customMetadata});
      }
      expect(await service.loadArtifact({filename: 'report.txt'})).toEqual({
        text: 'second-agent',
      });
    });

    it('delegates to toolContext.saveArtifact', async () => {
      const toolContext = makeToolContext();
      toolContext.saveArtifact.mockResolvedValue(0);
      const service = new ForwardingArtifactService(toolContext);

      const request: SessionSaveArtifactRequest = {
        filename: 'file.txt',
        artifact: {text: 'hello'},
      };

      const version = await service.saveArtifact(request);
      expect(toolContext.saveArtifact).toHaveBeenCalledWith(
        'file.txt',
        {text: 'hello'},
        undefined,
      );
      expect(version).toBe(0);
    });

    it('forwards customMetadata to toolContext.saveArtifact', async () => {
      const toolContext = makeToolContext();
      toolContext.saveArtifact.mockResolvedValue(1);
      const service = new ForwardingArtifactService(toolContext);

      const version = await service.saveArtifact({
        filename: 'file.txt',
        artifact: {text: 'hello'},
        customMetadata: {source: 'child'},
      });
      expect(toolContext.saveArtifact).toHaveBeenCalledWith(
        'file.txt',
        {text: 'hello'},
        {source: 'child'},
      );
      expect(version).toBe(1);
    });
  });

  describe('loadArtifact', () => {
    it('delegates to toolContext.loadArtifact', async () => {
      const toolContext = makeToolContext();
      const part: Part = {text: 'content'};
      toolContext.loadArtifact.mockResolvedValue(part);
      const service = new ForwardingArtifactService(toolContext);

      const request: SessionLoadArtifactRequest = {
        filename: 'file.txt',
        version: 2,
      };

      const result = await service.loadArtifact(request);
      expect(toolContext.loadArtifact).toHaveBeenCalledWith('file.txt', 2);
      expect(result).toBe(part);
    });

    it('passes undefined version when not specified', async () => {
      const toolContext = makeToolContext();
      toolContext.loadArtifact.mockResolvedValue(undefined);
      const service = new ForwardingArtifactService(toolContext);

      const request: SessionLoadArtifactRequest = {
        filename: 'file.txt',
      };

      await service.loadArtifact(request);
      expect(toolContext.loadArtifact).toHaveBeenCalledWith(
        'file.txt',
        undefined,
      );
    });
  });

  describe('listArtifactKeys', () => {
    it('delegates to toolContext.listArtifacts', async () => {
      const toolContext = makeToolContext();
      toolContext.listArtifacts.mockResolvedValue(['a.txt', 'b.txt']);
      const service = new ForwardingArtifactService(toolContext);

      const result = await service.listArtifactKeys();
      expect(toolContext.listArtifacts).toHaveBeenCalled();
      expect(result).toEqual(['a.txt', 'b.txt']);
    });
  });

  describe('deleteArtifact', () => {
    it('delegates to invocationContext.artifactService.deleteArtifact', async () => {
      const artifactService = makeArtifactServiceStub();
      artifactService.deleteArtifact.mockResolvedValue(undefined);
      const toolContext = makeToolContext(artifactService);
      const service = new ForwardingArtifactService(toolContext);

      await service.deleteArtifact('file.txt');
      expect(artifactService.deleteArtifact).toHaveBeenCalledWith('file.txt');
    });

    it('throws when artifactService is undefined', async () => {
      const toolContext = makeToolContext(undefined);
      const service = new ForwardingArtifactService(toolContext);

      await expect(service.deleteArtifact('file.txt')).rejects.toThrow(
        'Artifact service is not initialized.',
      );
    });
  });

  describe('listVersions', () => {
    it('delegates to invocationContext.artifactService.listVersions', async () => {
      const artifactService = makeArtifactServiceStub();
      artifactService.listVersions.mockResolvedValue([0, 1, 2]);
      const toolContext = makeToolContext(artifactService);
      const service = new ForwardingArtifactService(toolContext);

      const result = await service.listVersions('file.txt');
      expect(artifactService.listVersions).toHaveBeenCalledWith('file.txt');
      expect(result).toEqual([0, 1, 2]);
    });

    it('throws when artifactService is undefined', async () => {
      const toolContext = makeToolContext(undefined);
      const service = new ForwardingArtifactService(toolContext);

      await expect(service.listVersions('file.txt')).rejects.toThrow(
        'Artifact service is not initialized.',
      );
    });
  });

  describe('listArtifactVersions', () => {
    it('delegates to invocationContext.artifactService.listArtifactVersions', async () => {
      const artifactService = makeArtifactServiceStub();
      const versions = [{version: 0}, {version: 1}];
      artifactService.listArtifactVersions.mockResolvedValue(versions);
      const toolContext = makeToolContext(artifactService);
      const service = new ForwardingArtifactService(toolContext);

      const result = await service.listArtifactVersions('file.txt');
      expect(artifactService.listArtifactVersions).toHaveBeenCalledWith(
        'file.txt',
      );
      expect(result).toEqual(versions);
    });

    it('throws when artifactService is undefined', async () => {
      const toolContext = makeToolContext(undefined);
      const service = new ForwardingArtifactService(toolContext);

      await expect(service.listArtifactVersions('file.txt')).rejects.toThrow(
        'Artifact service is not initialized.',
      );
    });
  });

  describe('getArtifactVersion', () => {
    it('delegates to invocationContext.artifactService.getArtifactVersion', async () => {
      const artifactService = makeArtifactServiceStub();
      const versionMeta = {version: 1, mimeType: 'text/plain'};
      artifactService.getArtifactVersion.mockResolvedValue(versionMeta);
      const toolContext = makeToolContext(artifactService);
      const service = new ForwardingArtifactService(toolContext);

      const request: SessionLoadArtifactRequest = {
        filename: 'file.txt',
        version: 1,
      };

      const result = await service.getArtifactVersion(request);
      expect(artifactService.getArtifactVersion).toHaveBeenCalledWith({
        filename: 'file.txt',
        version: 1,
      });
      expect(result).toEqual(versionMeta);
    });

    it('throws when artifactService is undefined', async () => {
      const toolContext = makeToolContext(undefined);
      const service = new ForwardingArtifactService(toolContext);

      const request: SessionLoadArtifactRequest = {
        filename: 'file.txt',
        version: 0,
      };

      await expect(service.getArtifactVersion(request)).rejects.toThrow(
        'Artifact service is not initialized.',
      );
    });
  });
});
