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
  isSqliteSessionService,
  logger,
  VertexAiMemoryBankService,
  VertexAiRagMemoryService,
  VertexAiSessionService,
} from '@google/adk';
import {
  type ArtifactServiceFactory,
  getServiceRegistry,
  isServiceRegistry,
  loadServicesModule,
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
  sqliteSessionServiceCalls,
  getSessionServiceFromUriCalls,
  getArtifactServiceFromUriCalls,
  isBuiltinOverride,
} = vi.hoisted(() => ({
  vertexAiSessionServiceCalls: vi.fn(),
  vertexAiMemoryBankServiceCalls: vi.fn(),
  vertexAiRagMemoryServiceCalls: vi.fn(),
  sqliteSessionServiceCalls: vi.fn(),
  getSessionServiceFromUriCalls: vi.fn(),
  getArtifactServiceFromUriCalls: vi.fn(),
  isBuiltinOverride: {
    current: undefined as
      ((moduleName: string) => boolean | undefined) | undefined,
  },
}));

vi.mock('node:module', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:module')>();
  return {
    ...actual,
    isBuiltin: (moduleName: string) =>
      isBuiltinOverride.current?.(moduleName) ?? actual.isBuiltin(moduleName),
  };
});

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

  class RecordingSqliteSessionService extends actual.SqliteSessionService {
    constructor(dbPath: string) {
      super(dbPath);
      sqliteSessionServiceCalls(dbPath);
    }
  }

  return {
    ...actual,
    VertexAiSessionService: RecordingVertexAiSessionService,
    VertexAiMemoryBankService: RecordingVertexAiMemoryBankService,
    VertexAiRagMemoryService: RecordingVertexAiRagMemoryService,
    SqliteSessionService: RecordingSqliteSessionService,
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
    sqliteSessionServiceCalls.mockClear();
    getSessionServiceFromUriCalls.mockClear();
    getArtifactServiceFromUriCalls.mockClear();
  });

  afterEach(() => {
    isBuiltinOverride.current = undefined;
    Reflect.deleteProperty(
      globalThis,
      Symbol.for('google.adk.globalServiceRegistry'),
    );
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    fs.rmSync(tempDir, {recursive: true, force: true});
  });

  describe('builtin session services', () => {
    it('creates a SqliteSessionService for sqlite:// URIs without delegating to getSessionServiceFromUri', () => {
      const registry = getServiceRegistry();
      const lower = registry.createSessionService('sqlite:///test.db');
      const upper = registry.createSessionService('SQLITE:///test.db');

      expect(isSqliteSessionService(lower)).toBe(true);
      expect(isSqliteSessionService(upper)).toBe(true);
      expect(sqliteSessionServiceCalls.mock.calls).toEqual([
        ['sqlite:///test.db'],
        ['sqlite:///test.db'],
      ]);
      expect(getSessionServiceFromUriCalls).not.toHaveBeenCalled();
    });

    it('creates an InMemorySessionService for bare sqlite:// URIs', () => {
      const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => {});
      const registry = getServiceRegistry();
      for (const s of [
        registry.createSessionService('sqlite://'),
        registry.createSessionService('SQLITE://'),
        registry.createSessionService('sqlite://', {
          sessionDbOptions: {debug: true},
        }),
      ]) {
        expect(s).toBeInstanceOf(InMemorySessionService);
      }
      expect(sqliteSessionServiceCalls).not.toHaveBeenCalled();
      expect(getSessionServiceFromUriCalls).not.toHaveBeenCalled();
      expect(warnSpy).not.toHaveBeenCalled();
    });

    it('falls back to getSessionServiceFromUri when node:sqlite is unavailable', () => {
      const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => {});
      isBuiltinOverride.current = (m) =>
        m === 'node:sqlite' ? false : undefined;
      const registry = getServiceRegistry();
      const sessionDbOptions: DatabaseSessionServiceOptions = {
        debug: true,
        staleSession: 'reload',
      };
      const lower = registry.createSessionService('sqlite:///test.db', {
        agentsDir: tempDir,
        sessionDbOptions,
      });
      const upper = registry.createSessionService('SQLITE:///test.db');

      expect(lower).toBeInstanceOf(DatabaseSessionService);
      expect(upper).toBeInstanceOf(DatabaseSessionService);
      expect(isSqliteSessionService(lower)).toBe(false);
      expect(registry.createSessionService('sqlite://')).toBeInstanceOf(
        InMemorySessionService,
      );
      expect(sqliteSessionServiceCalls).not.toHaveBeenCalled();
      expect(getSessionServiceFromUriCalls.mock.calls).toEqual([
        ['sqlite:///test.db', sessionDbOptions],
        ['sqlite:///test.db', undefined],
      ]);
      expect(warnSpy).not.toHaveBeenCalled();
    });

    it('ignores sessionDbOptions with a warning for sqlite:// URIs and stays silent when only agentsDir is passed', () => {
      const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => {});
      const registry = getServiceRegistry();
      const service = registry.createSessionService('sqlite:///test.db', {
        agentsDir: tempDir,
        sessionDbOptions: {debug: true, staleSession: 'reload'},
      });

      expect(isSqliteSessionService(service)).toBe(true);
      expect(sqliteSessionServiceCalls).toHaveBeenCalledWith(
        'sqlite:///test.db',
      );
      expect(getSessionServiceFromUriCalls).not.toHaveBeenCalled();
      expect(warnSpy.mock.calls[0]?.[0]).toMatch(
        /SqliteSessionService does not support sessionDbOptions.*debug.*staleSession/,
      );

      warnSpy.mockClear();
      const noDbOpts = registry.createSessionService('sqlite:///test.db', {
        agentsDir: tempDir,
      });
      expect(isSqliteSessionService(noDbOpts)).toBe(true);
      expect(warnSpy).not.toHaveBeenCalled();
    });

    it('forwards sessionDbOptions and strips agentsDir for postgresql:// URIs', () => {
      const sessionDbOptions: DatabaseSessionServiceOptions = {
        debug: true,
        staleSession: 'reload',
      };
      const service = getServiceRegistry().createSessionService(
        'postgresql://user:pass@host/db',
        {
          agentsDir: tempDir,
          sessionDbOptions,
        },
      );

      expect(service).toBeInstanceOf(DatabaseSessionService);
      expect(getSessionServiceFromUriCalls).toHaveBeenCalledWith(
        'postgresql://user:pass@host/db',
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

  describe('loadServicesModule', () => {
    function writeFiles(rootDir: string, files: Record<string, string>): void {
      for (const [relativePath, content] of Object.entries(files)) {
        const filePath = path.join(rootDir, relativePath);
        fs.mkdirSync(path.dirname(filePath), {recursive: true});
        fs.writeFileSync(filePath, content, 'utf-8');
      }
    }

    it('skips empty, missing, regular-file, and empty-directory paths with debug logs and zero warnings', async () => {
      const regularFile = path.join(tempDir, 'agent.ts');
      fs.writeFileSync(regularFile, 'export const x = 1;\n', 'utf-8');

      const debugSpy = vi.spyOn(logger, 'debug').mockImplementation(() => {});
      const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => {});
      await loadServicesModule('');
      await loadServicesModule('   ');
      await loadServicesModule(path.join(tempDir, 'does-not-exist'));
      await loadServicesModule(regularFile);
      await loadServicesModule(tempDir);

      expect(warnSpy).not.toHaveBeenCalled();
      expect(debugSpy).toHaveBeenCalledTimes(5);
    });

    it('registers session, artifact, and memory services from services.yaml across ESM, CJS, TS, default, and package exports', async () => {
      const evalMarker = path.join(tempDir, 'ts_eval.txt');
      writeFiles(tempDir, {
        'package.json': '{"type":"module"}',
        'yaml_session.mjs':
          'export class YamlEsmSessionService { constructor(o) { this.options = o; } }',
        'yaml_ts_services.ts': [
          "import * as fs from 'node:fs';",
          "import {InMemoryMemoryService, InMemorySessionService} from '@google/adk';",
          `fs.appendFileSync(${JSON.stringify(evalMarker)}, '1');`,
          'export default class DefaultTsSessionService extends InMemorySessionService { constructor(readonly options: {uri: string; agentsDir?: string}) { super(); } }',
          'export class YamlMemoryService extends InMemoryMemoryService { constructor(readonly options: {uri: string; agentsDir?: string}) { super(); } }',
        ].join('\n'),
        'yaml_artifact.cjs':
          'exports.YamlArtifactService = class { constructor(o) { this.options = o; } };',
        'node_modules/local-yaml-pkg/package.json':
          '{"name":"local-yaml-pkg","main":"./index.cjs"}',
        'node_modules/local-yaml-pkg/index.cjs':
          "exports.PkgMemoryService = class { constructor(o) { this.options = o; this.tag = 'from-local-pkg'; } };",
        'services.yaml': [
          'services:',
          '  - {scheme: yaml-esm, type: session, class: ./yaml_session.mjs#YamlEsmSessionService}',
          '  - {scheme: yaml-default, type: session, class: ./yaml_ts_services.ts}',
          '  - {scheme: yaml-adk, type: session, class: "@google/adk#InMemorySessionService"}',
          '  - {scheme: yaml-art, type: artifact, class: ./yaml_artifact.cjs#YamlArtifactService}',
          '  - {scheme: yaml-mem, type: memory, class: ./yaml_ts_services.ts#YamlMemoryService}',
          '  - {scheme: yaml-pkg, type: memory, class: "local-yaml-pkg#PkgMemoryService"}',
        ].join('\n'),
      });

      await loadServicesModule(tempDir);
      await loadServicesModule(tempDir);

      expect(fs.readFileSync(evalMarker, 'utf-8')).toBe('1');
      const registry = getServiceRegistry();
      const opts = {agentsDir: tempDir};
      expect([
        registry.createSessionService('yaml-esm://store', opts),
        registry.createSessionService('yaml-default://store', opts),
        registry.createArtifactService('yaml-art://bucket', opts),
        registry.createMemoryService('yaml-mem://corpus', opts),
        registry.createMemoryService('yaml-pkg://corpus'),
        registry.createSessionService('yaml-adk://store'),
      ]).toMatchObject([
        {options: {uri: 'yaml-esm://store', agentsDir: tempDir}},
        {options: {uri: 'yaml-default://store', agentsDir: tempDir}},
        {options: {uri: 'yaml-art://bucket', agentsDir: tempDir}},
        {options: {uri: 'yaml-mem://corpus', agentsDir: tempDir}},
        {tag: 'from-local-pkg'},
        expect.any(InMemorySessionService),
      ]);
    });

    it('loads services.mjs after YAML so code registrations override matching schemes', async () => {
      writeFiles(tempDir, {
        'svc.mjs':
          "export class YamlSession { constructor() { this.tag = 'from-yaml'; } }",
        'svc_yml.mjs':
          "export class YmlSession { constructor() { this.tag = 'from-yml'; } }",
        'services.yaml':
          'services:\n  - {scheme: shared-prec, type: session, class: ./svc.mjs#YamlSession}\n  - {scheme: yaml-only, type: session, class: ./svc.mjs#YamlSession}\n',
        'services.yml':
          'services:\n  - {scheme: shared-prec, type: session, class: ./svc_yml.mjs#YmlSession}\n  - {scheme: yml-only, type: session, class: ./svc_yml.mjs#YmlSession}\n',
        'services.mjs':
          "import {InMemorySessionService} from '@google/adk';\nimport {getServiceRegistry} from '@google/adk-devtools';\nclass MjsSession extends InMemorySessionService { tag = 'from-mjs'; }\ngetServiceRegistry().registerSessionService('shared-prec', () => new MjsSession());\ngetServiceRegistry().registerSessionService('mjs-only', () => new MjsSession());",
      });

      await loadServicesModule(tempDir);

      const registry = getServiceRegistry();
      for (const [u, tag] of [
        ['yaml-only://x', 'from-yaml'],
        ['yml-only://x', 'from-yml'],
        ['shared-prec://x', 'from-mjs'],
        ['mjs-only://x', 'from-mjs'],
      ]) {
        expect(registry.createSessionService(u)).toMatchObject({tag});
      }
    });

    it('ignores empty and services-less YAML files without warnings', async () => {
      const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => {});
      for (const content of ['', 'otherKey: value\n']) {
        fs.writeFileSync(path.join(tempDir, 'services.yaml'), content);
        await loadServicesModule(tempDir);
      }
      expect(warnSpy).not.toHaveBeenCalled();
    });

    it('warns and skips invalid entries, unknown types, and non-array services in services.yaml', async () => {
      const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => {});
      const skipped = path.join(tempDir, 'skipped-imported.txt');
      writeFiles(tempDir, {
        'skipped.mjs': `import * as fs from 'node:fs'; fs.writeFileSync(${JSON.stringify(skipped)}, 'x'); export class U {}`,
        'valid.mjs':
          "export class Valid { constructor() { this.tag = 'ok'; } }",
        'services.yaml':
          'services:\n  - {scheme: a, type: session}\n  - {scheme: u, type: custom, class: ./skipped.mjs#U}\n  - {scheme: valid-after, type: session, class: ./valid.mjs#Valid}\n',
      });

      await loadServicesModule(tempDir);
      expect(fs.existsSync(skipped)).toBe(false);
      expect(
        getServiceRegistry().createSessionService('valid-after://x'),
      ).toMatchObject({tag: 'ok'});
      expect(warnSpy).toHaveBeenCalledTimes(2);

      const nonArrayDir = path.join(tempDir, 'non-array');
      writeFiles(nonArrayDir, {'services.yaml': 'services: not-an-array\n'});
      warnSpy.mockClear();
      await loadServicesModule(nonArrayDir);
      expect(warnSpy).toHaveBeenCalledTimes(1);
    });

    const badYaml = (scheme: string, cls: string) =>
      `services:\n  - {scheme: ${scheme}, type: session, class: ${cls}}`;
    it.each([
      ['malformed YAML', 'services: [unclosed\n'],
      ['invalid scheme', badYaml('my_scheme', './x.mjs#Y')],
      ['unimportable class', badYaml('bad-spec', './missing.mjs#X')],
      ['missing module specifier in #', badYaml('bad-spec', '"#OnlyExport"')],
      ['non-constructable arrow', badYaml('bad-spec', '"./arrow.mjs#Arrow"')],
    ])('stops before loading services.mjs on %s', async (_label, yaml) => {
      const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => {});
      const marker = path.join(tempDir, 'mjs-ran.txt');
      writeFiles(tempDir, {
        'arrow.mjs': 'export const Arrow = () => ({});\n',
        'services.yaml': yaml,
        'services.mjs': `import * as fs from 'node:fs'; fs.writeFileSync(${JSON.stringify(marker)}, 'ran');\n`,
      });
      await loadServicesModule(tempDir);
      expect(fs.existsSync(marker)).toBe(false);
      expect(warnSpy).toHaveBeenCalledTimes(1);
      expect(
        getServiceRegistry().createSessionService('bad-spec://x'),
      ).toBeUndefined();
    });

    it('warns without rejecting when services.ts throws and retries on a subsequent load', async () => {
      const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => {});
      const tsPath = path.join(tempDir, 'services.ts');
      writeFiles(tempDir, {
        'package.json': '{"type":"module"}',
        'services.ts': 'throw new Error("services module failure");\n',
      });
      await expect(loadServicesModule(tempDir)).resolves.toBeUndefined();
      expect(warnSpy.mock.calls[0]?.[0]).toContain('services module failure');
      fs.writeFileSync(
        tsPath,
        "import {InMemorySessionService} from '@google/adk';\nimport {getServiceRegistry} from '@google/adk-devtools';\ngetServiceRegistry().registerSessionService('ts-retry', () => new InMemorySessionService());",
      );
      await loadServicesModule(tempDir);
      expect(
        getServiceRegistry().createSessionService('ts-retry://x'),
      ).toBeInstanceOf(InMemorySessionService);
    });
  });
});
