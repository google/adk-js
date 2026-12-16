/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  type BaseArtifactService,
  type BaseMemoryService,
  type BaseSessionService,
  DatabaseSessionService,
  type DatabaseSessionServiceOptions,
  FileArtifactService,
  GcsArtifactService,
  InMemoryArtifactService,
  InMemoryMemoryService,
  InMemorySessionService,
  InputValidationError,
  VertexAiMemoryBankService,
  VertexAiRagMemoryService,
  VertexAiSessionService,
} from '@google/adk';
import {
  type ArtifactServiceFactory,
  getServiceRegistry,
  isServiceRegistry,
  type MemoryServiceFactory,
  type ServiceFactory,
  type ServiceFactoryOptions,
  ServiceRegistry,
  type SessionServiceFactory,
  type SessionServiceFactoryOptions,
} from '@google/adk-devtools';
import {ADK_DISABLE_LOAD_DOTENV_ENV_VAR} from '@google/adk/internal';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {pathToFileURL} from 'node:url';
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';
import {loadDotenvFromDirectory} from '../../src/cli/service_registry.js';

const {
  vertexAiSessionServiceCalls,
  vertexAiMemoryBankServiceCalls,
  vertexAiRagMemoryServiceCalls,
  getSessionServiceFromUriCalls,
  getArtifactServiceFromUriCalls,
} = vi.hoisted(() => ({
  vertexAiSessionServiceCalls: vi.fn(),
  vertexAiMemoryBankServiceCalls: vi.fn(),
  vertexAiRagMemoryServiceCalls: vi.fn(),
  getSessionServiceFromUriCalls: vi.fn(),
  getArtifactServiceFromUriCalls: vi.fn(),
}));

vi.mock('@google/adk', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@google/adk')>();

  class RecordingVertexAiSessionService extends actual.VertexAiSessionService {
    constructor(
      options: ConstructorParameters<typeof actual.VertexAiSessionService>[0],
    ) {
      super(options);
      vertexAiSessionServiceCalls(options);
    }
  }

  class RecordingVertexAiMemoryBankService
    extends actual.VertexAiMemoryBankService
  {
    constructor(
      options: ConstructorParameters<
        typeof actual.VertexAiMemoryBankService
      >[0],
    ) {
      super(options);
      vertexAiMemoryBankServiceCalls(options);
    }
  }

  class RecordingVertexAiRagMemoryService
    extends actual.VertexAiRagMemoryService
  {
    constructor(
      options: ConstructorParameters<typeof actual.VertexAiRagMemoryService>[0],
    ) {
      super(options);
      vertexAiRagMemoryServiceCalls(options);
    }
  }

  return {
    ...actual,
    VertexAiSessionService: RecordingVertexAiSessionService,
    VertexAiMemoryBankService: RecordingVertexAiMemoryBankService,
    VertexAiRagMemoryService: RecordingVertexAiRagMemoryService,
    getSessionServiceFromUri: (
      ...args: Parameters<typeof actual.getSessionServiceFromUri>
    ) => {
      getSessionServiceFromUriCalls(...args);
      return actual.getSessionServiceFromUri(...args);
    },
    getArtifactServiceFromUri: (
      ...args: Parameters<typeof actual.getArtifactServiceFromUri>
    ) => {
      getArtifactServiceFromUriCalls(...args);
      return actual.getArtifactServiceFromUri(...args);
    },
  };
});

describe('ServiceRegistry', () => {
  let tempDir: string;

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'adk-service-registry-'));
    vertexAiSessionServiceCalls.mockClear();
    vertexAiMemoryBankServiceCalls.mockClear();
    vertexAiRagMemoryServiceCalls.mockClear();
    getSessionServiceFromUriCalls.mockClear();
    getArtifactServiceFromUriCalls.mockClear();
  });

  afterEach(() => {
    Reflect.deleteProperty(
      globalThis,
      Symbol.for('google.adk.globalServiceRegistry'),
    );
    vi.unstubAllEnvs();
    fs.rmSync(tempDir, {recursive: true, force: true});
  });

  describe('builtin session services', () => {
    it('creates a sqlite session service via getSessionServiceFromUri', () => {
      const service =
        getServiceRegistry().createSessionService('sqlite:///test.db');
      expect(service).toBeInstanceOf(DatabaseSessionService);
      expect(getSessionServiceFromUriCalls).toHaveBeenCalledWith(
        'sqlite:///test.db',
        undefined,
      );
    });

    it('forwards sessionDbOptions and strips agentsDir for sqlite URIs', () => {
      const sessionDbOptions: DatabaseSessionServiceOptions = {
        debug: true,
        staleSession: 'reload',
      };
      const options: SessionServiceFactoryOptions = {
        agentsDir: tempDir,
        sessionDbOptions,
      };

      const service = getServiceRegistry().createSessionService(
        'sqlite:///test.db',
        options,
      );

      expect(service).toBeInstanceOf(DatabaseSessionService);
      expect(getSessionServiceFromUriCalls).toHaveBeenCalledWith(
        'sqlite:///test.db',
        sessionDbOptions,
      );
    });

    it('creates postgresql and mysql session services', () => {
      const registry = getServiceRegistry();
      expect(
        registry.createSessionService('postgresql://user:pass@host/db'),
      ).toBeInstanceOf(DatabaseSessionService);
      expect(
        registry.createSessionService('mysql://user:pass@host/db'),
      ).toBeInstanceOf(DatabaseSessionService);
      expect(getSessionServiceFromUriCalls).toHaveBeenCalledWith(
        'postgresql://user:pass@host/db',
        undefined,
      );
      expect(getSessionServiceFromUriCalls).toHaveBeenCalledWith(
        'mysql://user:pass@host/db',
        undefined,
      );
    });

    it('normalizes uppercase and mixed-case forwarded session URI schemes', () => {
      vi.stubEnv('GOOGLE_CLOUD_PROJECT', 'p');
      vi.stubEnv('GOOGLE_CLOUD_LOCATION', 'us-central1');
      vi.stubEnv('GOOGLE_CLOUD_AGENT_ENGINE_ID', '123');
      const registry = getServiceRegistry();

      expect(registry.createSessionService('SQLITE:///test.db')).toBeInstanceOf(
        DatabaseSessionService,
      );
      expect(
        registry.createSessionService('POSTGRESQL://user:pass@host/db'),
      ).toBeInstanceOf(DatabaseSessionService);
      expect(
        registry.createSessionService('MYSQL://user:pass@host/db'),
      ).toBeInstanceOf(DatabaseSessionService);
      const vertexService = registry.createSessionService(
        'VertexAi://projects/p/locations/us-central1',
      );
      expect(vertexService).toBeDefined();
      expect(typeof vertexService?.createSession).toBe('function');

      expect(getSessionServiceFromUriCalls).toHaveBeenCalledWith(
        'sqlite:///test.db',
        undefined,
      );
      expect(getSessionServiceFromUriCalls).toHaveBeenCalledWith(
        'postgresql://user:pass@host/db',
        undefined,
      );
      expect(getSessionServiceFromUriCalls).toHaveBeenCalledWith(
        'mysql://user:pass@host/db',
        undefined,
      );
      expect(getSessionServiceFromUriCalls).toHaveBeenCalledWith(
        'vertexai://projects/p/locations/us-central1',
        undefined,
      );
    });

    it('loads .env from agentsDir for vertexai:// session URIs', () => {
      vi.stubEnv('GOOGLE_CLOUD_PROJECT', '');
      vi.stubEnv('GOOGLE_CLOUD_LOCATION', '');
      vi.stubEnv('GOOGLE_CLOUD_AGENT_ENGINE_ID', '');
      fs.writeFileSync(
        path.join(tempDir, '.env'),
        [
          'GOOGLE_CLOUD_PROJECT=dotenv-vertex-project',
          'GOOGLE_CLOUD_LOCATION=us-east1',
          'GOOGLE_CLOUD_AGENT_ENGINE_ID=vertex-engine-99',
        ].join('\n') + '\n',
        'utf-8',
      );

      const service = getServiceRegistry().createSessionService(
        'VERTEXAI://projects/p/locations/us-east1',
        {agentsDir: tempDir},
      );

      expect(service).toBeDefined();
      expect(typeof service?.createSession).toBe('function');
      expect(process.env['GOOGLE_CLOUD_PROJECT']).toBe('dotenv-vertex-project');
      expect(process.env['GOOGLE_CLOUD_LOCATION']).toBe('us-east1');
      expect(process.env['GOOGLE_CLOUD_AGENT_ENGINE_ID']).toBe(
        'vertex-engine-99',
      );
      expect(getSessionServiceFromUriCalls).toHaveBeenCalledWith(
        'vertexai://projects/p/locations/us-east1',
        undefined,
      );
    });

    it('creates an in-memory session service for exact memory:// and rejects malformed memory:// URIs', () => {
      const registry = getServiceRegistry();
      expect(registry.createSessionService('memory://')).toBeInstanceOf(
        InMemorySessionService,
      );
      expect(registry.createSessionService('MEMORY://')).toBeInstanceOf(
        InMemorySessionService,
      );
      expect(() =>
        registry.createSessionService('memory://unexpected/path'),
      ).toThrow(InputValidationError);
    });

    it('loads .env from agentsDir for short-form agentengine:// session URIs', () => {
      vi.stubEnv('GOOGLE_CLOUD_PROJECT', '');
      vi.stubEnv('GOOGLE_CLOUD_LOCATION', '');
      fs.writeFileSync(
        path.join(tempDir, '.env'),
        'GOOGLE_CLOUD_PROJECT=dotenv-project\nGOOGLE_CLOUD_LOCATION=us-central1\n',
        'utf-8',
      );

      const service = getServiceRegistry().createSessionService(
        'agentengine://123',
        {agentsDir: tempDir},
      );

      expect(service).toBeInstanceOf(VertexAiSessionService);
      expect(vertexAiSessionServiceCalls).toHaveBeenCalledWith({
        projectId: 'dotenv-project',
        location: 'us-central1',
        agentEngineId: '123',
      });
    });

    it('parses full resource names for agentengine:// session URIs without env vars', () => {
      vi.stubEnv('GOOGLE_CLOUD_PROJECT', '');
      vi.stubEnv('GOOGLE_CLOUD_LOCATION', '');

      const service = getServiceRegistry().createSessionService(
        'agentengine://projects/p/locations/l/reasoningEngines/123',
        {agentsDir: tempDir},
      );

      expect(service).toBeInstanceOf(VertexAiSessionService);
      expect(vertexAiSessionServiceCalls).toHaveBeenCalledWith({
        projectId: 'p',
        location: 'l',
        agentEngineId: '123',
      });
    });

    it('delegates vertexai:// session URIs', () => {
      vi.stubEnv('GOOGLE_CLOUD_PROJECT', 'p');
      vi.stubEnv('GOOGLE_CLOUD_LOCATION', 'us-central1');
      vi.stubEnv('GOOGLE_CLOUD_AGENT_ENGINE_ID', '123');

      const service = getServiceRegistry().createSessionService(
        'vertexai://projects/p/locations/us-central1',
      );

      expect(service).toBeDefined();
      expect(typeof service?.createSession).toBe('function');
      expect(getSessionServiceFromUriCalls).toHaveBeenCalledWith(
        'vertexai://projects/p/locations/us-central1',
        undefined,
      );
    });

    it('resolves Cloud SQL and Unix-socket postgres URIs through the registry', () => {
      const registry = getServiceRegistry();
      const cloudSqlUri = 'postgres://user:pass@/cloudsql/proj:region:inst/db';
      const querySocketUri =
        'postgresql://user:pass@/db?host=/cloudsql/proj:region:inst';

      expect(registry.createSessionService(cloudSqlUri)).toBeInstanceOf(
        DatabaseSessionService,
      );
      expect(registry.createSessionService(querySocketUri)).toBeInstanceOf(
        DatabaseSessionService,
      );
      expect(getSessionServiceFromUriCalls).toHaveBeenCalledWith(
        cloudSqlUri,
        undefined,
      );
      expect(getSessionServiceFromUriCalls).toHaveBeenCalledWith(
        querySocketUri,
        undefined,
      );

      const isolated = new ServiceRegistry();
      const customFactory = vi.fn(() => new InMemorySessionService());
      isolated.registerSessionService('postgres', customFactory);
      isolated.createSessionService(cloudSqlUri);
      expect(customFactory).toHaveBeenCalledWith(cloudSqlUri, undefined);
    });
  });

  describe('builtin artifact services', () => {
    it('creates a GCS artifact service for gs:// URIs', () => {
      const service = getServiceRegistry().createArtifactService(
        'gs://my-bucket/path/prefix',
        {agentsDir: tempDir},
      );

      expect(service).toBeInstanceOf(GcsArtifactService);
      expect(getArtifactServiceFromUriCalls).toHaveBeenCalledWith(
        'gs://my-bucket/path/prefix',
      );
    });

    it('normalizes uppercase GS:// and FILE:// artifact URIs', () => {
      const registry = getServiceRegistry();
      const gsService = registry.createArtifactService(
        'GS://my-bucket/path/prefix',
      );
      expect(gsService).toBeInstanceOf(GcsArtifactService);
      expect(getArtifactServiceFromUriCalls).toHaveBeenCalledWith(
        'gs://my-bucket/path/prefix',
      );

      const artifactsDir = path.join(tempDir, 'upper-artifacts');
      fs.mkdirSync(artifactsDir, {recursive: true});
      const upperFileUri = pathToFileURL(artifactsDir).href.replace(
        /^file:/,
        'FILE:',
      );
      expect(registry.createArtifactService(upperFileUri)).toBeInstanceOf(
        FileArtifactService,
      );
    });

    it('routes malformed gs:// URIs to getArtifactServiceFromUri and throws InputValidationError', () => {
      expect(() =>
        getServiceRegistry().createArtifactService('gs://my bucket'),
      ).toThrow(InputValidationError);
      expect(getArtifactServiceFromUriCalls).toHaveBeenCalledWith(
        'gs://my bucket',
      );
    });

    it('creates an in-memory artifact service for exact memory:// and rejects malformed memory:// URIs', () => {
      const registry = getServiceRegistry();
      expect(registry.createArtifactService('memory://')).toBeInstanceOf(
        InMemoryArtifactService,
      );
      expect(registry.createArtifactService('MEMORY://')).toBeInstanceOf(
        InMemoryArtifactService,
      );
      expect(() =>
        registry.createArtifactService('memory://unexpected/path'),
      ).toThrow(InputValidationError);
    });

    it('creates a FileArtifactService for local file:// URIs and delegates invalid ones', () => {
      const registry = getServiceRegistry();
      const artifactsDir = path.join(tempDir, 'artifacts');
      fs.mkdirSync(artifactsDir, {recursive: true});
      const artifactsUri = pathToFileURL(artifactsDir).href;

      const localService = registry.createArtifactService(artifactsUri);
      expect(localService).toBeInstanceOf(FileArtifactService);

      const localhostService = registry.createArtifactService(
        artifactsUri.replace(/^file:\/\//, 'file://localhost'),
      );
      expect(localhostService).toBeInstanceOf(FileArtifactService);

      expect(() =>
        registry.createArtifactService('file://example.com/tmp/artifacts'),
      ).toThrow(InputValidationError);
      let fileThrown: unknown;
      try {
        registry.createArtifactService(
          artifactsUri.replace(
            /^file:\/\//,
            'file://user:secret-pass@localhost',
          ),
        );
      } catch (err: unknown) {
        fileThrown = err;
      }
      expect(fileThrown).toBeInstanceOf(InputValidationError);
      if (fileThrown instanceof InputValidationError) {
        expect(fileThrown.message).not.toContain('secret-pass');
      }
    });
  });

  describe('builtin memory services', () => {
    it('creates an in-memory memory service for exact memory:// and rejects malformed memory:// URIs', () => {
      const registry = getServiceRegistry();
      expect(registry.createMemoryService('memory://')).toBeInstanceOf(
        InMemoryMemoryService,
      );
      expect(registry.createMemoryService('MEMORY://')).toBeInstanceOf(
        InMemoryMemoryService,
      );
      let memThrown: unknown;
      try {
        registry.createMemoryService('memory://user:secret@host/path');
      } catch (err: unknown) {
        memThrown = err;
      }
      expect(memThrown).toBeInstanceOf(InputValidationError);
      if (memThrown instanceof InputValidationError) {
        expect(memThrown.message).not.toContain('secret');
      }
    });

    it('loads .env from agentsDir for bare rag:// memory URIs', () => {
      vi.stubEnv('GOOGLE_CLOUD_PROJECT', '');
      vi.stubEnv('GOOGLE_CLOUD_LOCATION', '');
      fs.writeFileSync(
        path.join(tempDir, '.env'),
        'GOOGLE_CLOUD_PROJECT=rag-proj\nGOOGLE_CLOUD_LOCATION=us-central1\n',
        'utf-8',
      );

      const service = getServiceRegistry().createMemoryService(
        'rag://corpus-123',
        {agentsDir: tempDir},
      );

      expect(service).toBeInstanceOf(VertexAiRagMemoryService);
      expect(vertexAiRagMemoryServiceCalls).toHaveBeenCalledWith({
        ragCorpus: 'corpus-123',
      });
    });

    it('accepts full resource names for rag:// memory URIs', () => {
      vi.stubEnv('GOOGLE_CLOUD_PROJECT', '');
      vi.stubEnv('GOOGLE_CLOUD_LOCATION', '');

      const service = getServiceRegistry().createMemoryService(
        'rag://projects/p/locations/l/ragCorpora/corpus-123',
      );

      expect(service).toBeInstanceOf(VertexAiRagMemoryService);
      expect(vertexAiRagMemoryServiceCalls).toHaveBeenCalledWith({
        ragCorpus: 'projects/p/locations/l/ragCorpora/corpus-123',
      });
    });

    it('loads .env from agentsDir for short-form agentengine:// memory URIs', () => {
      vi.stubEnv('GOOGLE_CLOUD_PROJECT', '');
      vi.stubEnv('GOOGLE_CLOUD_LOCATION', '');
      fs.writeFileSync(
        path.join(tempDir, '.env'),
        'GOOGLE_CLOUD_PROJECT=mem-proj\nGOOGLE_CLOUD_LOCATION=us-central1\n',
        'utf-8',
      );

      const service = getServiceRegistry().createMemoryService(
        'agentengine://456',
        {agentsDir: tempDir},
      );

      expect(service).toBeInstanceOf(VertexAiMemoryBankService);
      expect(vertexAiMemoryBankServiceCalls).toHaveBeenCalledWith({
        projectId: 'mem-proj',
        location: 'us-central1',
        agentEngineId: '456',
      });
    });

    it('parses full resource names for agentengine:// memory URIs', () => {
      vi.stubEnv('GOOGLE_CLOUD_PROJECT', '');
      vi.stubEnv('GOOGLE_CLOUD_LOCATION', '');

      const service = getServiceRegistry().createMemoryService(
        'agentengine://projects/p/locations/l/reasoningEngines/456',
        {agentsDir: tempDir},
      );

      expect(service).toBeInstanceOf(VertexAiMemoryBankService);
      expect(vertexAiMemoryBankServiceCalls).toHaveBeenCalledWith({
        projectId: 'p',
        location: 'l',
        agentEngineId: '456',
      });
    });
  });

  describe('unsupported schemes and custom registration', () => {
    it('returns undefined for unsupported schemes without constructing built-in services', () => {
      const registry = getServiceRegistry();
      expect(
        registry.createSessionService('unsupported://foo'),
      ).toBeUndefined();
      expect(
        registry.createArtifactService('unsupported://foo'),
      ).toBeUndefined();
      expect(registry.createMemoryService('unsupported://foo')).toBeUndefined();
      expect(
        registry.createSessionService('mongodb://localhost:27017/mydb'),
      ).toBeUndefined();
      expect(registry.createSessionService('not-a-uri')).toBeUndefined();

      expect(vertexAiSessionServiceCalls).not.toHaveBeenCalled();
      expect(vertexAiMemoryBankServiceCalls).not.toHaveBeenCalled();
      expect(vertexAiRagMemoryServiceCalls).not.toHaveBeenCalled();
      expect(getSessionServiceFromUriCalls).not.toHaveBeenCalled();
      expect(getArtifactServiceFromUriCalls).not.toHaveBeenCalled();
    });

    it('ignores opaque URIs, leading whitespace, and Windows drive paths without <scheme>://', () => {
      const registry = getServiceRegistry();

      expect(registry.createSessionService('memory:garbage')).toBeUndefined();
      expect(registry.createSessionService('C:/foo')).toBeUndefined();
      expect(registry.createSessionService(' memory://')).toBeUndefined();
      expect(
        registry.createMemoryService('rag:ignored://corpus-123'),
      ).toBeUndefined();
      expect(
        registry.createSessionService('agentengine:ignored://123'),
      ).toBeUndefined();
      expect(
        registry.createMemoryService('agentengine:ignored://123'),
      ).toBeUndefined();
      expect(registry.createArtifactService('file:foo://a/b')).toBeUndefined();

      expect(vertexAiRagMemoryServiceCalls).not.toHaveBeenCalled();
      expect(vertexAiSessionServiceCalls).not.toHaveBeenCalled();
      expect(vertexAiMemoryBankServiceCalls).not.toHaveBeenCalled();
    });

    it('identifies ServiceRegistry instances with isServiceRegistry', () => {
      expect(isServiceRegistry(getServiceRegistry())).toBe(true);
      expect(isServiceRegistry(new ServiceRegistry())).toBe(true);
      expect(isServiceRegistry({})).toBe(false);
      expect(isServiceRegistry(null)).toBe(false);
    });

    it('registers custom session, artifact, and memory factories independently and case-insensitively', () => {
      const registry = new ServiceRegistry();
      const customSession = new InMemorySessionService();
      const customArtifact = new InMemoryArtifactService();
      const customMemory = new InMemoryMemoryService();
      const receivedSessionCalls: Array<{
        uri: string;
        options?: SessionServiceFactoryOptions;
      }> = [];
      const receivedArtifactCalls: Array<{
        uri: string;
        options?: ServiceFactoryOptions;
      }> = [];
      const receivedMemoryCalls: Array<{
        uri: string;
        options?: ServiceFactoryOptions;
      }> = [];

      const sessionFactory: SessionServiceFactory = (uri, options) => {
        receivedSessionCalls.push({uri, options});
        return customSession;
      };
      const artifactFactory: ArtifactServiceFactory = (uri, options) => {
        receivedArtifactCalls.push({uri, options});
        return customArtifact;
      };
      const memoryFactory: MemoryServiceFactory = (uri, options) => {
        receivedMemoryCalls.push({uri, options});
        return customMemory;
      };
      const genericFactory: ServiceFactory<BaseSessionService> = () =>
        new InMemorySessionService();

      registry.registerSessionService('CustomScheme', genericFactory);
      registry.registerSessionService('customscheme', sessionFactory);
      registry.registerArtifactService('customscheme', artifactFactory);
      registry.registerMemoryService('customscheme', memoryFactory);

      const sessionOpts: SessionServiceFactoryOptions = {agentsDir: tempDir};
      const baseOpts: ServiceFactoryOptions = {agentsDir: tempDir};

      const resolvedSession: BaseSessionService | undefined =
        registry.createSessionService(
          'CUSTOMSCHEME://host/path?x=1',
          sessionOpts,
        );
      const resolvedArtifact: BaseArtifactService | undefined =
        registry.createArtifactService('customscheme://bucket/key', baseOpts);
      const resolvedMemory: BaseMemoryService | undefined =
        registry.createMemoryService('customscheme://store', baseOpts);

      expect(resolvedSession).toBe(customSession);
      expect(resolvedArtifact).toBe(customArtifact);
      expect(resolvedMemory).toBe(customMemory);
      expect(receivedSessionCalls).toEqual([
        {uri: 'CUSTOMSCHEME://host/path?x=1', options: sessionOpts},
      ]);
      expect(receivedArtifactCalls).toEqual([
        {uri: 'customscheme://bucket/key', options: baseOpts},
      ]);
      expect(receivedMemoryCalls).toEqual([
        {uri: 'customscheme://store', options: baseOpts},
      ]);
    });

    it('rejects invalid scheme names', () => {
      const registry = new ServiceRegistry();

      expect(() =>
        registry.registerSessionService('', () => new InMemorySessionService()),
      ).toThrow(InputValidationError);
      expect(() =>
        registry.registerArtifactService(
          '1bad-scheme',
          () => new InMemoryArtifactService(),
        ),
      ).toThrow(InputValidationError);
      expect(() =>
        registry.registerMemoryService(
          'bad scheme',
          () => new InMemoryMemoryService(),
        ),
      ).toThrow(InputValidationError);
    });

    it('shares a single process-global getServiceRegistry() instance across reloaded module copies', async () => {
      const registry = getServiceRegistry();
      const customSession = new InMemorySessionService();
      registry.registerSessionService(
        'cross-bundle-session',
        () => customSession,
      );

      vi.resetModules();
      const reloaded = await import('../../src/cli/service_registry.js');

      expect(reloaded.isServiceRegistry(reloaded.getServiceRegistry())).toBe(
        true,
      );
      expect(reloaded.getServiceRegistry()).toBe(registry);
      expect(
        reloaded
          .getServiceRegistry()
          .createSessionService('cross-bundle-session://store'),
      ).toBe(customSession);
    });
  });

  describe('loadDotenvFromDirectory', () => {
    beforeEach(() => {
      vi.stubEnv('GOOGLE_CLOUD_PROJECT', undefined);
      vi.stubEnv('GOOGLE_CLOUD_LOCATION', undefined);
      fs.writeFileSync(
        path.join(tempDir, '.env'),
        'GOOGLE_CLOUD_PROJECT=dotenv-proj\nGOOGLE_CLOUD_LOCATION=us-central1\n',
        'utf-8',
      );
    });

    it('skips loading .env when ADK_DISABLE_LOAD_DOTENV is enabled', () => {
      vi.stubEnv(ADK_DISABLE_LOAD_DOTENV_ENV_VAR, '1');

      loadDotenvFromDirectory(tempDir);

      expect(process.env['GOOGLE_CLOUD_PROJECT']).toBeUndefined();
      expect(process.env['GOOGLE_CLOUD_LOCATION']).toBeUndefined();
      expect(() =>
        getServiceRegistry().createSessionService('agentengine://123', {
          agentsDir: tempDir,
        }),
      ).toThrow('GOOGLE_CLOUD_PROJECT or GOOGLE_CLOUD_LOCATION not set.');
    });

    it('loads .env when ADK_DISABLE_LOAD_DOTENV is disabled', () => {
      vi.stubEnv(ADK_DISABLE_LOAD_DOTENV_ENV_VAR, '0');

      loadDotenvFromDirectory(tempDir);

      expect(process.env['GOOGLE_CLOUD_PROJECT']).toBe('dotenv-proj');
      expect(process.env['GOOGLE_CLOUD_LOCATION']).toBe('us-central1');
    });
  });
});
