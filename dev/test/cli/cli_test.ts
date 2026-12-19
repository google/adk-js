/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  DatabaseSessionService,
  type DatabaseSessionServiceOptions,
  type EvalResult,
  GcsArtifactService,
  InMemoryArtifactService,
  InMemoryMemoryService,
  InMemorySessionService,
  InputValidationError,
  LocalEvalSetResultsManager,
  LocalEvalSetsManager,
  logger,
  LogLevel,
  logToTmpFolder,
  NotFoundError,
  setLogLevel,
  setupAdkLogger,
  SqliteSessionService,
  StreamingMode,
  VertexAiMemoryBankService,
  VertexAiRagMemoryService,
  VertexAiSessionService,
} from '@google/adk';
import {
  ADK_DISABLE_LOAD_DOTENV_ENV_VAR,
  ADK_EVAL_STORAGE_URI_ENV,
} from '@google/adk/internal';
import {Command, CommanderError} from 'commander';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {pathToFileURL} from 'node:url';
import {afterEach, beforeEach, describe, expect, it, Mock, vi} from 'vitest';
import {
  adkServicesOptions,
  createProgram,
  evalOptions,
  getMemoryServiceFromOptions,
  getSessionServiceFromOptions,
  webOptions,
} from '../../src/cli/cli.js';
import {createAgent} from '../../src/cli/cli_create.js';
import {addEvalCase, createEvalSet} from '../../src/cli/cli_eval_set.js';
import {runAgent} from '../../src/cli/cli_run.js';
import {deployToAgentEngine} from '../../src/cli/deploy/cli_deploy_agent_engine.js';
import {deployToCloudRun} from '../../src/cli/deploy/cli_deploy_cloud_run.js';
import {deployToGke} from '../../src/cli/deploy/cli_deploy_gke.js';
import {getServiceRegistry} from '../../src/cli/service_registry.js';
import {runConformanceRecord} from '../../src/conformance/cli_record.js';
import {runConformanceTest} from '../../src/conformance/cli_test.js';
import {runIntegrationTests} from '../../src/integration/run_integration_tests.js';
import {
  AdkApiServer,
  ALLOWED_FILE_URI_PREFIXES_ENV_VAR,
  type ServerOptions,
} from '../../src/server/adk_api_server.js';
import {AdkLogger} from '../../src/utils/logger.js';
import {version} from '../../src/version.js';

vi.mock('../../src/server/adk_api_server', async (importOriginal) => ({
  ...(await importOriginal<
    typeof import('../../src/server/adk_api_server.js')
  >()),
  AdkApiServer: vi.fn(function () {
    return {
      start: vi.fn(),
    };
  }),
}));

vi.mock('../../src/cli/cli_create', () => ({
  createAgent: vi.fn(),
}));

vi.mock('../../src/cli/deploy/cli_deploy_agent_engine', () => ({
  deployToAgentEngine: vi.fn(),
}));

vi.mock('../../src/cli/deploy/cli_deploy_cloud_run', () => ({
  deployToCloudRun: vi.fn(),
}));

vi.mock('../../src/cli/deploy/cli_deploy_gke', async (importOriginal) => ({
  ...(await importOriginal<
    typeof import('../../src/cli/deploy/cli_deploy_gke.js')
  >()),
  deployToGke: vi.fn(),
}));

vi.mock('../../src/integration/run_integration_tests', () => ({
  runIntegrationTests: vi.fn(),
}));

vi.mock('../../src/cli/cli_run', () => ({
  runAgent: vi.fn(),
}));

vi.mock('../../src/integration/run_integration_tests', () => ({
  runIntegrationTests: vi.fn(),
}));

vi.mock('../../src/version', () => ({
  version: '1.0.0-test',
}));

const {
  vertexAiSessionServiceOptions,
  vertexAiMemoryBankServiceOptions,
  createEvalManagersCalls,
  createEvalManagersOverride,
  getEvalSetsManagerCalls,
  getEvalSetsManagerOverride,
  getSessionServiceFromUriCalls,
  getEvaluationCriteriaOrDefaultCalls,
  runEvalsCalls,
  runEvalsOverride,
  conformanceRecordCalls,
  conformanceRecordOverride,
  conformanceTestCalls,
  conformanceTestOverride,
  agentFileCalls,
  agentFileDisposeCalls,
} = vi.hoisted(() => ({
  vertexAiSessionServiceOptions: vi.fn(),
  vertexAiMemoryBankServiceOptions: vi.fn(),
  createEvalManagersCalls: vi.fn(),
  createEvalManagersOverride: {
    current: undefined as
      | ((
          options: Parameters<
            typeof import('@google/adk/internal').createEvalManagers
          >[0],
          actualCreate: typeof import('@google/adk/internal').createEvalManagers,
        ) => ReturnType<
          typeof import('@google/adk/internal').createEvalManagers
        >)
      | undefined,
  },
  getEvalSetsManagerCalls: vi.fn(),
  getEvalSetsManagerOverride: {
    current: undefined as
      | ((
          ...args: Parameters<typeof import('@google/adk').getEvalSetsManager>
        ) => ReturnType<typeof import('@google/adk').getEvalSetsManager>)
      | undefined,
  },
  getSessionServiceFromUriCalls: vi.fn(),
  getEvaluationCriteriaOrDefaultCalls: vi.fn(),
  runEvalsCalls: vi.fn(),
  runEvalsOverride: {
    current: undefined as
      | ((
          ...args: Parameters<typeof import('@google/adk').runEvals>
        ) => ReturnType<typeof import('@google/adk').runEvals>)
      | undefined,
  },
  conformanceRecordCalls: vi.fn(),
  conformanceRecordOverride: {
    current: undefined as
      | ((
          ...args: Parameters<
            typeof import('../../src/conformance/cli_record.js').runConformanceRecord
          >
        ) => ReturnType<
          typeof import('../../src/conformance/cli_record.js').runConformanceRecord
        >)
      | undefined,
  },
  conformanceTestCalls: vi.fn(),
  conformanceTestOverride: {
    current: undefined as
      | ((
          ...args: Parameters<
            typeof import('../../src/conformance/cli_test.js').runConformanceTest
          >
        ) => ReturnType<
          typeof import('../../src/conformance/cli_test.js').runConformanceTest
        >)
      | undefined,
  },
  agentFileCalls: vi.fn(),
  agentFileDisposeCalls: vi.fn(),
}));

vi.mock('../../src/conformance/cli_record.js', async (importOriginal) => {
  const actual =
    await importOriginal<
      typeof import('../../src/conformance/cli_record.js')
    >();
  return {
    ...actual,
    runConformanceRecord: (
      ...args: Parameters<typeof actual.runConformanceRecord>
    ) => {
      conformanceRecordCalls(...args);
      if (conformanceRecordOverride.current) {
        return conformanceRecordOverride.current(...args);
      }
      return actual.runConformanceRecord(...args);
    },
  };
});

vi.mock('../../src/conformance/cli_test.js', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('../../src/conformance/cli_test.js')>();
  return {
    ...actual,
    runConformanceTest: (
      ...args: Parameters<typeof actual.runConformanceTest>
    ) => {
      conformanceTestCalls(...args);
      if (conformanceTestOverride.current) {
        return conformanceTestOverride.current(...args);
      }
      return actual.runConformanceTest(...args);
    },
  };
});

vi.mock('../../src/utils/agent_loader.js', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('../../src/utils/agent_loader.js')>();

  class RecordingAgentFile extends actual.AgentFile {
    constructor(
      filePath: string,
      options?: ConstructorParameters<typeof actual.AgentFile>[1],
    ) {
      agentFileCalls(filePath, options);
      super(filePath, {...options, compile: false, bundle: false});
    }

    override async dispose(): Promise<void> {
      agentFileDisposeCalls();
      return super.dispose();
    }
  }

  return {
    ...actual,
    AgentFile: RecordingAgentFile,
  };
});

vi.mock('@google/adk', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@google/adk')>();

  // Subclasses keep `instanceof` checks working and record the options each
  // service is constructed with.
  class RecordingVertexAiSessionService extends actual.VertexAiSessionService {
    constructor(
      options: ConstructorParameters<typeof actual.VertexAiSessionService>[0],
    ) {
      super(options);
      vertexAiSessionServiceOptions(options);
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
      vertexAiMemoryBankServiceOptions(options);
    }
  }

  return {
    ...actual,
    VertexAiSessionService: RecordingVertexAiSessionService,
    VertexAiMemoryBankService: RecordingVertexAiMemoryBankService,
    getEvalSetsManager: (
      ...args: Parameters<typeof actual.getEvalSetsManager>
    ) => {
      getEvalSetsManagerCalls(...args);
      if (getEvalSetsManagerOverride.current) {
        return getEvalSetsManagerOverride.current(...args);
      }
      return actual.getEvalSetsManager(...args);
    },
    getSessionServiceFromUri: (
      ...args: Parameters<typeof actual.getSessionServiceFromUri>
    ) => {
      getSessionServiceFromUriCalls(...args);
      return actual.getSessionServiceFromUri(...args);
    },
    getEvaluationCriteriaOrDefault: (
      ...args: Parameters<typeof actual.getEvaluationCriteriaOrDefault>
    ) => {
      getEvaluationCriteriaOrDefaultCalls(...args);
      return actual.getEvaluationCriteriaOrDefault(...args);
    },
    runEvals: (...args: Parameters<typeof actual.runEvals>) => {
      runEvalsCalls(...args);
      if (runEvalsOverride.current) {
        return runEvalsOverride.current(...args);
      }
      return actual.runEvals(...args);
    },
    setupAdkLogger: vi.fn(),
    logToTmpFolder: vi.fn(),
  };
});

vi.mock('@google/adk/internal', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@google/adk/internal')>();
  return {
    ...actual,
    createEvalManagers: (
      ...args: Parameters<typeof actual.createEvalManagers>
    ) => {
      createEvalManagersCalls(...args);
      if (createEvalManagersOverride.current) {
        return createEvalManagersOverride.current(
          args[0],
          actual.createEvalManagers,
        );
      }
      return actual.createEvalManagers(...args);
    },
  };
});

/**
 * Under `exitOverride()` commander reports every termination by throwing a
 * `CommanderError`, the only error out of `parseAsync` that carries an
 * `exitCode`: 0 for a clean exit such as `--help`, non-zero for a usage error.
 * There is no `commander.exit` code to compare against.
 */
function isCleanCommanderExit(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'exitCode' in error &&
    error.exitCode === 0
  );
}

describe('CLI Entrypoint', () => {
  let program: ReturnType<typeof createProgram>;
  let originalExitCode: typeof process.exitCode;

  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubEnv(ADK_EVAL_STORAGE_URI_ENV, undefined);
    createEvalManagersOverride.current = undefined;
    getEvalSetsManagerOverride.current = undefined;
    runEvalsOverride.current = undefined;
    conformanceRecordOverride.current = undefined;
    conformanceTestOverride.current = undefined;
    originalExitCode = process.exitCode;
    program = createProgram();
    program.exitOverride();
  });

  afterEach(() => {
    process.exitCode = originalExitCode;
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  });

  const parse = async (args: string[]) => {
    try {
      process.argv = args;
      await program.parseAsync(['node', 'cli_entrypoint.js', ...args]);
    } catch (e: unknown) {
      if (!isCleanCommanderExit(e)) {
        throw e;
      }
    }
  };

  const parseWithCapturedErrors = async (
    args: string[],
  ): Promise<{stderr: string; error: CommanderError | undefined}> => {
    let stderr = '';
    const capture = (cmd: Command) => {
      cmd.configureOutput({
        writeOut: () => {},
        writeErr: (str) => {
          stderr += str;
        },
      });
      cmd.exitOverride();
      cmd.commands.forEach(capture);
    };
    capture(program);

    let error: CommanderError | undefined;
    try {
      await parse(args);
    } catch (e: unknown) {
      if (!(e instanceof CommanderError)) {
        throw e;
      }
      error = e;
    }
    return {stderr, error};
  };

  describe('command: version', () => {
    it('should output version', async () => {
      const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
      await parse(['--version']);
      expect(logSpy).toHaveBeenCalledWith('1.0.0-test');

      await parse(['-v']);
      expect(logSpy).toHaveBeenCalledWith('1.0.0-test');
    });
  });

  describe('parse helper: commander exits', () => {
    beforeEach(() => {
      // Commander writes help to stdout and usage errors to stderr; keep the
      // suite silent.
      program.configureOutput({
        writeOut: () => {},
        writeErr: () => {},
      });
    });

    it('treats a clean commander exit as success', async () => {
      await expect(parse(['--help'])).resolves.toBeUndefined();
    });

    it('surfaces a non-zero commander exit for an unknown option', async () => {
      await expect(parse(['--definitely-not-an-option'])).rejects.toMatchObject(
        {
          code: 'commander.unknownOption',
          exitCode: 1,
        },
      );
    });
  });

  describe('command: web', () => {
    it('should start AdkApiServer with default options', async () => {
      await parse(['web']);

      expect(setupAdkLogger).toHaveBeenCalledWith(LogLevel.INFO);
      // Verify AdkApiServer called. Since we mock it, we can check.
      expect(AdkApiServer).toHaveBeenCalled();
      const args = (AdkApiServer as unknown as Mock).mock.calls[0]?.[0];
      expect(args).toBeDefined();
      expect(args.port).toBe(8000);
      expect(args.serveDebugUI).toBe(true);
      expect(args.a2a).toBe(false);

      // Verify start() called
      const instance = (AdkApiServer as unknown as Mock).mock.results[0].value;
      expect(instance.start).toHaveBeenCalled();
    });

    it('honours --log_level debug', async () => {
      // LogLevel.DEBUG is 0, so the previous `|| LogLevel.INFO` fallback
      // discarded it and the flag did nothing.
      await parse(['web', '--log_level', 'debug']);
      expect(setupAdkLogger).toHaveBeenCalledWith(LogLevel.DEBUG);
    });

    it('falls back to INFO for an unrecognised --log_level', async () => {
      await parse(['web', '--log_level', 'not-a-level']);
      expect(setupAdkLogger).toHaveBeenCalledWith(LogLevel.INFO);
    });

    it.each(['constructor', '__proto__', 'toString'])(
      'falls back to INFO for Object.prototype property --log_level %s',
      async (levelName) => {
        await parse(['web', '--log_level', levelName]);
        expect(setupAdkLogger).toHaveBeenCalledWith(LogLevel.INFO);
      },
    );

    it('should pass options to AdkApiServer', async () => {
      await parse([
        'web',
        '--host',
        '0.0.0.0',
        '--port',
        '9090',
        '--verbose',
        '--allow_origins',
        'http://example.com',
        '--otel_to_cloud',
      ]);

      expect(setupAdkLogger).toHaveBeenCalledWith(LogLevel.DEBUG);

      const args = (AdkApiServer as unknown as Mock).mock.calls[0][0];
      expect(args).toMatchObject({
        host: '0.0.0.0',
        port: 9090,
        serveDebugUI: true,
        allowOrigins: 'http://example.com',
        otelToCloud: true,
      });
    });

    it('reads --otel_to_cloud false as false', async () => {
      await parse(['web', '--otel_to_cloud', 'false']);

      const args = (AdkApiServer as unknown as Mock).mock.calls[0][0];
      expect(args.otelToCloud).toBe(false);
    });

    it('should handle artifact service uri', async () => {
      await parse(['web', '--artifact_service_uri', 'gs://my-bucket']);

      const args = (AdkApiServer as unknown as Mock).mock.calls[0][0];
      expect(args.artifactService).toBeDefined();
    });

    it('should handle memory service uri in web command', async () => {
      await parse(['web', '--memory_service_uri', 'memory://']);

      const args = (AdkApiServer as unknown as Mock).mock.calls[0][0];
      expect(args.memoryService).toBeInstanceOf(InMemoryMemoryService);
    });

    it('should handle rag memory service uri in web command', async () => {
      vi.stubEnv('GOOGLE_CLOUD_PROJECT', 'test-project');
      vi.stubEnv('GOOGLE_CLOUD_LOCATION', 'us-central1');
      await parse(['web', '--memory_service_uri', 'rag://test-corpus']);

      const args = (AdkApiServer as unknown as Mock).mock.calls[0][0];
      expect(args.memoryService).toBeInstanceOf(VertexAiRagMemoryService);
    });

    it('passes a VertexAiSessionService for an agentengine:// --session_service_uri', async () => {
      await parse([
        'web',
        '--session_service_uri',
        'agentengine://projects/test-proj/locations/us-central1/reasoningEngines/123',
      ]);

      const args = (AdkApiServer as unknown as Mock).mock.calls[0][0];
      expect(args.sessionService).toBeInstanceOf(VertexAiSessionService);
      expect(vertexAiSessionServiceOptions).toHaveBeenCalledWith({
        projectId: 'test-proj',
        location: 'us-central1',
        agentEngineId: '123',
      });
    });

    it('should start AdkApiServer with a2a: true when --a2a is set', async () => {
      await parse(['web', '--a2a']);

      const args = (AdkApiServer as unknown as Mock).mock.calls[0][0];
      expect(args.a2a).toBe(true);
    });

    it('should start AdkApiServer with a2a: true when --a2a true is set', async () => {
      await parse(['web', '--a2a', 'true']);

      const args = (AdkApiServer as unknown as Mock).mock.calls[0][0];
      expect(args.a2a).toBe(true);
    });

    it('should pass a2aAuthToken when --a2a_auth_token is set', async () => {
      await parse(['web', '--a2a', '--a2a_auth_token', 'tok']);

      const args = (AdkApiServer as unknown as Mock).mock.calls[0][0];
      expect(args.a2aAuthToken).toBe('tok');
    });

    it.each([
      {args: ['web'], expected: false},
      {args: ['web', '--reload_agents'], expected: true},
      {args: ['web', '--reload-agents'], expected: true},
      {args: ['web', '--reload_agents=false'], expected: false},
    ])('passes reloadAgents: $expected for $args', async ({args, expected}) => {
      await parse(args);

      const serverOptions = (AdkApiServer as unknown as Mock).mock
        .calls[0]?.[0];
      expect(serverOptions.reloadAgents).toBe(expected);
    });

    it('forwards single, comma-separated, and repeated --extra_plugins without consuming agents_dir', async () => {
      const webCommand = program.commands.find((c) => c.name() === 'web');
      const extraPluginsOpt = webCommand?.options.find(
        (opt) => opt.attributeName() === 'extra_plugins',
      );
      expect(extraPluginsOpt?.description).toContain('agents_dir');

      await parse([
        'web',
        '--extra_plugins',
        '@google/adk#LoggingPlugin, ./local_plugin.mjs#CustomPlugin',
        '--extra-plugins',
        './third_plugin.mjs',
        './my-web-agents',
      ]);

      const args = vi.mocked(AdkApiServer).mock.calls[0]?.[0];
      expect(args.agentsDir).toBe(path.resolve('my-web-agents'));
      expect(args.extraPlugins).toEqual([
        '@google/adk#LoggingPlugin',
        './local_plugin.mjs#CustomPlugin',
        './third_plugin.mjs',
      ]);
    });

    it('forwards kebab-case --logo-text and --logo-image-url to AdkApiServer', async () => {
      await parse([
        'web',
        '--logo-text',
        'Custom ADK',
        '--logo-image-url',
        'https://example.com/logo.png',
      ]);

      const args = vi.mocked(AdkApiServer).mock.calls[0]?.[0];
      expect(args).toMatchObject({
        serveDebugUI: true,
        logoText: 'Custom ADK',
        logoImageUrl: 'https://example.com/logo.png',
      });
    });

    it('attaches logo options via webOptions helper without exposing them on api_server', () => {
      const customCmd = new Command('custom-web');
      webOptions(customCmd);
      expect(customCmd.options.map((opt) => opt.attributeName())).toEqual([
        'logo_text',
        'logo_image_url',
      ]);

      const apiServerCommand = program.commands.find(
        (c) => c.name() === 'api_server',
      );
      const apiServerAttrs = apiServerCommand?.options.map((opt) =>
        opt.attributeName(),
      );
      expect(apiServerAttrs).not.toContain('logo_text');
      expect(apiServerAttrs).not.toContain('logo_image_url');
    });
  });

  describe('command: api_server', () => {
    it('should start AdkApiServer with serveDebugUI: false', async () => {
      await parse(['api_server']);

      expect(setupAdkLogger).toHaveBeenCalledWith(LogLevel.INFO);
      const args = (AdkApiServer as unknown as Mock).mock.calls[0][0];
      expect(args.serveDebugUI).toBe(false);
      expect(args.a2a).toBe(false);

      const instance = (AdkApiServer as unknown as Mock).mock.results[0].value;
      expect(instance.start).toHaveBeenCalled();
    });

    it('honours --log_level debug', async () => {
      await parse(['api_server', '--log_level', 'debug']);
      expect(setupAdkLogger).toHaveBeenCalledWith(LogLevel.DEBUG);
    });

    it('should start AdkApiServer with a2a: true when --a2a is set', async () => {
      await parse(['api_server', '--a2a']);

      const args = (AdkApiServer as unknown as Mock).mock.calls[0][0];
      expect(args.a2a).toBe(true);
    });

    it('should pass a2aAuthToken when --a2a_auth_token is set', async () => {
      await parse(['api_server', '--a2a', '--a2a_auth_token', 'tok']);

      const args = (AdkApiServer as unknown as Mock).mock.calls[0][0];
      expect(args.a2aAuthToken).toBe('tok');
    });

    it('should handle memory service uri in api_server command', async () => {
      await parse(['api_server', '--memory_service_uri', 'memory://']);

      const args = (AdkApiServer as unknown as Mock).mock.calls[0][0];
      expect(args.memoryService).toBeInstanceOf(InMemoryMemoryService);
    });

    it('forwards --otel_to_cloud true and false on api_server', async () => {
      await parse(['api_server', '--otel_to_cloud']);
      expect(vi.mocked(AdkApiServer).mock.calls[0]?.[0]?.otelToCloud).toBe(
        true,
      );

      vi.mocked(AdkApiServer).mockClear();

      await parse(['api_server', '--otel_to_cloud', 'false']);
      expect(vi.mocked(AdkApiServer).mock.calls[0]?.[0]?.otelToCloud).toBe(
        false,
      );
    });

    it('forwards single, comma-separated, and repeated --extra_plugins on api_server without consuming agents_dir', async () => {
      await parse([
        'api_server',
        '--extra_plugins',
        '@google/adk#LoggingPlugin',
        '--extra-plugins',
        './plugin_a.mjs, ./plugin_b.mjs#PluginB',
        './my-api-agents',
      ]);

      const args = vi.mocked(AdkApiServer).mock.calls[0]?.[0];
      expect(args.agentsDir).toBe(path.resolve('my-api-agents'));
      expect(args.extraPlugins).toEqual([
        '@google/adk#LoggingPlugin',
        './plugin_a.mjs',
        './plugin_b.mjs#PluginB',
      ]);
    });

    it.each([
      {args: ['api_server'], expected: false},
      {args: ['api_server', '--reload_agents'], expected: true},
      {args: ['api_server', '--reload-agents'], expected: true},
      {args: ['api_server', '--reload_agents=false'], expected: false},
    ])('passes reloadAgents: $expected for $args', async ({args, expected}) => {
      await parse(args);

      const serverOptions = (AdkApiServer as unknown as Mock).mock
        .calls[0]?.[0];
      expect(serverOptions.reloadAgents).toBe(expected);
    });
  });

  describe('command: create', () => {
    it('should call createAgent with default args', async () => {
      await parse(['create']);

      expect(createAgent).toHaveBeenCalledWith(
        expect.objectContaining({
          agentName: 'adk_agent',
          forceYes: false,
        }),
      );
    });

    it('should call createAgent with provided args', async () => {
      await parse([
        'create',
        'my-agent',
        '--yes',
        '--model',
        'gemini-pro',
        '--api_key',
        'key',
        '--project',
        'proj',
        '--region',
        'us-central1',
        '--language',
        'ts',
      ]);

      expect(createAgent).toHaveBeenCalledWith({
        agentName: 'my-agent',
        forceYes: true,
        model: 'gemini-pro',
        apiKey: 'key',
        project: 'proj',
        region: 'us-central1',
        language: 'ts',
      });
    });
  });

  describe('command: run', () => {
    it('exits non-zero when the run fails', async () => {
      (runAgent as Mock).mockRejectedValueOnce(
        new Error('Agent file /nope/agent.ts does not exists'),
      );
      // The handler sets process.exitCode rather than calling process.exit, so
      // async stderr (the error being surfaced) is not truncated on the way out.
      const originalExitCode = process.exitCode;

      await parse(['run', '/nope/agent.ts']);

      expect(process.exitCode).toBe(1);
      process.exitCode = originalExitCode;
    });

    it('exits non-zero without running the agent when the log file cannot be created', async () => {
      (logToTmpFolder as Mock).mockImplementationOnce(() => {
        throw new Error('EACCES: permission denied');
      });
      const originalExitCode = process.exitCode;

      await parse(['run', 'agent.ts']);

      expect(process.exitCode).toBe(1);
      expect(runAgent).not.toHaveBeenCalled();
      process.exitCode = originalExitCode;
    });

    it('reads --otel_to_cloud=false as false', async () => {
      await parse(['run', 'agent.ts', '--otel_to_cloud=false']);

      expect(runAgent).toHaveBeenCalledWith(
        expect.objectContaining({otelToCloud: false}),
      );
    });

    it('should call runAgent with required args', async () => {
      await parse(['run', 'agent.ts']);

      expect(runAgent).toHaveBeenCalledWith(
        expect.objectContaining({
          agentPath: 'agent.ts',
          saveSession: false,
          otelToCloud: false,
        }),
      );
    });

    it.each([
      ['before the path', ['run', '--verbose', 'agent.ts']],
      ['after the path', ['run', 'agent.ts', '--verbose']],
    ])('takes --verbose %s', async (_name, args) => {
      await parse(args);

      expect(runAgent).toHaveBeenCalledWith(
        expect.objectContaining({agentPath: 'agent.ts'}),
      );
      expect(logToTmpFolder).toHaveBeenCalledWith({level: LogLevel.DEBUG});
    });

    it('should pass all options to runAgent', async () => {
      await parse([
        'run',
        'agent.ts',
        '--save_session',
        '--session_id',
        'sess-123',
        '--replay',
        'replay.json',
        '--resume',
        'resume.json',
        '--otel_to_cloud',
      ]);

      expect(runAgent).toHaveBeenCalledWith(
        expect.objectContaining({
          agentPath: 'agent.ts',
          saveSession: true,
          sessionId: 'sess-123',
          inputFile: 'replay.json',
          savedSessionFile: 'resume.json',
          otelToCloud: true,
        }),
      );
    });

    it('should pass memoryService to runAgent when --memory_service_uri is set', async () => {
      await parse(['run', 'agent.ts', '--memory_service_uri', 'memory://']);

      const runCall = (runAgent as unknown as Mock).mock.calls[0][0];
      expect(runCall.memoryService).toBeInstanceOf(InMemoryMemoryService);
    });

    it('should pass VertexAiRagMemoryService to runAgent when --memory_service_uri is rag://', async () => {
      vi.stubEnv('GOOGLE_CLOUD_PROJECT', 'test-project');
      vi.stubEnv('GOOGLE_CLOUD_LOCATION', 'us-central1');
      await parse([
        'run',
        'agent.ts',
        '--memory_service_uri',
        'rag://test-corpus',
      ]);

      const runCall = (runAgent as unknown as Mock).mock.calls[0][0];
      expect(runCall.memoryService).toBeInstanceOf(VertexAiRagMemoryService);
    });
  });

  // Minification mangles identifiers and line numbers, so local commands must
  // leave it off to keep an agent's stack traces readable; only deployment
  // bundles, where size matters, turn it on.
  describe('agent bundle minification', () => {
    it.each([
      ['run', ['run', 'agent.ts'], () => runAgent],
      ['web', ['web'], () => AdkApiServer],
      ['api_server', ['api_server'], () => AdkApiServer],
    ])('is off for %s', async (_name, args, target) => {
      await parse(args);

      const call = (target() as unknown as Mock).mock.calls[0][0];
      expect(call.agentFileLoadOptions.minify).toBe(false);
    });

    it.each([
      ['deploy cloud_run', ['deploy', 'cloud_run'], () => deployToCloudRun],
      [
        'deploy agent_engine',
        ['deploy', 'agent_engine'],
        () => deployToAgentEngine,
      ],
      ['deploy gke', ['deploy', 'gke'], () => deployToGke],
    ])('is on for %s', async (_name, args, target) => {
      await parse(args);

      const call = (target() as unknown as Mock).mock.calls[0][0];
      expect(call.agentFileLoadOptions.minify).toBe(true);
    });
  });

  describe('command: deploy cloud_run', () => {
    it('should call deployToCloudRun with defaults', async () => {
      await parse(['deploy', 'cloud_run']);

      expect(deployToCloudRun).toHaveBeenCalledWith(
        expect.objectContaining({
          port: 8000,
          serviceName: 'adk-default-service-name',
          adkVersion: version,
          withUi: false,
        }),
      );
    });

    it('should leave tempFolder unset so no temp directory is created eagerly', async () => {
      await parse(['deploy', 'cloud_run']);

      expect(
        (deployToCloudRun as Mock).mock.calls[0][0].tempFolder,
      ).toBeUndefined();
    });

    it('should pass args to deployToCloudRun including args after --', async () => {
      const args = [
        'deploy',
        'cloud_run',
        './my-agent-path',
        '--port=8080',
        '--project=my-proj',
        '--region=us-west1',
        '--service_name=my-service',
        '--with_ui',
        '--adk_version=1.0.0',
        '--',
        '--extra-arg=foo',
      ];

      await parse(args);

      expect((deployToCloudRun as Mock).mock.calls[0][0]).toMatchObject({
        agentPath: expect.stringContaining('my-agent-path'),
        project: 'my-proj',
        region: 'us-west1',
        serviceName: 'my-service',
        port: 8080,
        withUi: true,
        adkVersion: '1.0.0',
        extraGcloudArgs: ['--extra-arg=foo'],
      });
    });

    it('should pass a2a flag to deployToCloudRun when --a2a is set', async () => {
      await parse(['deploy', 'cloud_run', '--a2a']);

      expect((deployToCloudRun as Mock).mock.calls[0][0]).toMatchObject({
        a2a: true,
      });
    });

    it('should pass a2aAuthToken to deployToCloudRun when --a2a_auth_token is set', async () => {
      await parse([
        'deploy',
        'cloud_run',
        './my-agent-path',
        '--project=my-proj',
        '--region=us-west1',
        '--a2a',
        '--a2a_auth_token=tok',
      ]);

      const args = (deployToCloudRun as Mock).mock.calls[0][0];
      expect(args).toMatchObject({a2a: true, a2aAuthToken: 'tok'});
      // A recognised flag must not also be passed through as an unknown one,
      // which gcloud would reject.
      expect(args.extraGcloudArgs).toEqual([]);
    });

    it('should pass memoryServiceUri to deployToCloudRun when --memory_service_uri is set', async () => {
      await parse([
        'deploy',
        'cloud_run',
        './my-agent-path',
        '--memory_service_uri=rag://my-corpus',
      ]);

      expect((deployToCloudRun as Mock).mock.calls[0][0]).toMatchObject({
        memoryServiceUri: 'rag://my-corpus',
      });
    });

    it.each(['--allow-unauthenticated', '--no-allow-unauthenticated'])(
      'passes %s after -- through to extraGcloudArgs while consuming ADK auth flags',
      async (gcloudIamFlag) => {
        await parse([
          'deploy',
          'cloud_run',
          './my-agent-path',
          '--auth_token=api-tok',
          '--auth_token_secret=my-sec:1',
          '--',
          gcloudIamFlag,
        ]);

        const args = (deployToCloudRun as Mock).mock.calls[0][0];
        expect(args).toMatchObject({
          authToken: 'api-tok',
          authTokenSecret: 'my-sec:1',
          extraGcloudArgs: [gcloudIamFlag],
        });
      },
    );

    it('forwards extra gcloud arguments passed after -- separator', async () => {
      await parse([
        'deploy',
        'cloud_run',
        '--project',
        'test-project',
        '--region',
        'us-central1',
        './my-agent-path',
        '--',
        '--labels=test-label=test',
        '--memory=1Gi',
        '--cpu=1',
      ]);

      expect((deployToCloudRun as Mock).mock.calls[0]?.[0]).toMatchObject({
        agentPath: path.resolve('my-agent-path'),
        project: 'test-project',
        region: 'us-central1',
        extraGcloudArgs: [
          '--labels=test-label=test',
          '--memory=1Gi',
          '--cpu=1',
        ],
      });
    });

    it('forwards empty extraGcloudArgs when -- has no trailing arguments', async () => {
      await parse([
        'deploy',
        'cloud_run',
        '--project',
        'test-project',
        '--region',
        'us-central1',
        './my-agent-path',
        '--',
      ]);

      expect((deployToCloudRun as Mock).mock.calls[0]?.[0]).toMatchObject({
        agentPath: path.resolve('my-agent-path'),
        extraGcloudArgs: [],
      });
    });

    it('defaults agentPath to cwd when agents_dir is omitted before --', async () => {
      await parse([
        'deploy',
        'cloud_run',
        '--project=test-project',
        '--',
        '--memory=1Gi',
        '--cpu=1',
      ]);

      expect((deployToCloudRun as Mock).mock.calls[0]?.[0]).toMatchObject({
        agentPath: process.cwd(),
        project: 'test-project',
        extraGcloudArgs: ['--memory=1Gi', '--cpu=1'],
      });
    });

    it('keeps conflicting flags after -- in extraGcloudArgs without overriding CLI options', async () => {
      await parse([
        'deploy',
        'cloud_run',
        '--project',
        'test-project',
        '--region',
        'us-central1',
        './my-agent-path',
        '--',
        '--project=conflict-project',
      ]);

      expect((deployToCloudRun as Mock).mock.calls[0]?.[0]).toMatchObject({
        agentPath: path.resolve('my-agent-path'),
        project: 'test-project',
        region: 'us-central1',
        extraGcloudArgs: ['--project=conflict-project'],
      });
    });

    it.each(['--min-instances=2', '--allow-unauthenticated'])(
      'rejects unknown option %s before -- on deploy cloud_run',
      async (unknownFlag) => {
        const {error} = await parseWithCapturedErrors([
          'deploy',
          'cloud_run',
          unknownFlag,
          './agent',
        ]);

        expect(error?.code).toBe('commander.unknownOption');
        expect(error?.exitCode).toBe(1);
        expect(deployToCloudRun).not.toHaveBeenCalled();
      },
    );

    it('treats -- as an option value rather than the gcloud separator when preceded by a value-taking option', async () => {
      await parse([
        'deploy',
        'cloud_run',
        '--session_service_uri',
        '--',
        './agent',
        '--',
        '--labels',
        'a=b',
      ]);

      expect((deployToCloudRun as Mock).mock.calls[0]?.[0]).toMatchObject({
        agentPath: path.resolve('agent'),
        sessionServiceUri: '--',
        extraGcloudArgs: ['--labels', 'a=b'],
      });
    });

    it('handles combined short-option clusters before -- on deploy cloud_run', async () => {
      await parse(['deploy', 'cloud_run', '-vp8081', '--', '--labels', 'a=b']);

      expect((deployToCloudRun as Mock).mock.calls[0]?.[0]).toMatchObject({
        agentPath: process.cwd(),
        port: 8081,
        logLevel: 'debug',
        extraGcloudArgs: ['--labels', 'a=b'],
      });

      (deployToCloudRun as Mock).mockClear();

      await parse([
        'deploy',
        'cloud_run',
        '-vp',
        '--',
        './agent',
        '--',
        '--foo',
      ]);

      expect((deployToCloudRun as Mock).mock.calls[0]?.[0]).toMatchObject({
        agentPath: path.resolve('agent'),
        logLevel: 'debug',
        extraGcloudArgs: ['--foo'],
      });

      (deployToCloudRun as Mock).mockClear();

      await parse(['deploy', 'cloud_run', '--project', '--', '--labels=a=b']);

      expect((deployToCloudRun as Mock).mock.calls[0]?.[0]).toMatchObject({
        agentPath: process.cwd(),
        project: true,
        extraGcloudArgs: ['--labels=a=b'],
      });
    });

    it('forwards non-flag tokens after -- verbatim to extraGcloudArgs', async () => {
      await parse([
        'deploy',
        'cloud_run',
        './agent',
        '--',
        'positional-token',
        '--labels=a=b',
      ]);

      expect((deployToCloudRun as Mock).mock.calls[0]?.[0]).toMatchObject({
        agentPath: path.resolve('agent'),
        extraGcloudArgs: ['positional-token', '--labels=a=b'],
      });
    });

    it('defaults agentPath to cwd when space-separated gcloud flags follow --', async () => {
      await parse([
        'deploy',
        'cloud_run',
        '--project=test-project',
        '--',
        '--labels',
        'env=prod',
      ]);

      expect((deployToCloudRun as Mock).mock.calls[0]?.[0]).toMatchObject({
        agentPath: process.cwd(),
        project: 'test-project',
        extraGcloudArgs: ['--labels', 'env=prod'],
      });
    });

    it('preserves a second -- inside extra gcloud arguments after the ADK separator', async () => {
      await parse([
        'deploy',
        'cloud_run',
        './my-agent',
        '--',
        '--labels',
        'a=b',
        '--',
        '--foo',
      ]);

      expect((deployToCloudRun as Mock).mock.calls[0]?.[0]).toMatchObject({
        agentPath: path.resolve('my-agent'),
        extraGcloudArgs: ['--labels', 'a=b', '--', '--foo'],
      });
    });

    it('defaults agentPath to cwd when a second -- follows the ADK separator without agents_dir', async () => {
      await parse([
        'deploy',
        'cloud_run',
        '--',
        '--labels',
        'a=b',
        '--',
        '--foo',
      ]);

      expect((deployToCloudRun as Mock).mock.calls[0]?.[0]).toMatchObject({
        agentPath: process.cwd(),
        extraGcloudArgs: ['--labels', 'a=b', '--', '--foo'],
      });
    });

    it('preserves a second -- when options precede the first separator', async () => {
      await parse([
        'deploy',
        'cloud_run',
        '--project=my-proj',
        './my-agent',
        '--',
        '--labels',
        'a=b',
        '--',
        '--foo',
      ]);

      expect((deployToCloudRun as Mock).mock.calls[0]?.[0]).toMatchObject({
        agentPath: path.resolve('my-agent'),
        project: 'my-proj',
        extraGcloudArgs: ['--labels', 'a=b', '--', '--foo'],
      });
    });

    it('rejects multiple positional arguments before -- on deploy cloud_run', async () => {
      const originalExitCode = process.exitCode;
      process.exitCode = undefined;
      try {
        await parse([
          'deploy',
          'cloud_run',
          './agent-one',
          './agent-two',
          '--',
          '--labels=a=b',
        ]);

        expect(deployToCloudRun).not.toHaveBeenCalled();
        expect(process.exitCode).toBe(1);
      } finally {
        process.exitCode = originalExitCode;
      }
    });
  });

  describe('command: deploy agent_engine', () => {
    it('should call deployToAgentEngine with defaults', async () => {
      await parse(['deploy', 'agent_engine']);

      expect(deployToAgentEngine).toHaveBeenCalledWith(
        expect.objectContaining({
          port: 8080,
          adkVersion: version,
          withUi: false,
        }),
      );
    });

    it('should leave tempFolder unset so no temp directory is created eagerly', async () => {
      await parse(['deploy', 'agent_engine']);

      expect(
        (deployToAgentEngine as Mock).mock.calls[0][0].tempFolder,
      ).toBeUndefined();
    });

    it('should pass args to deployToAgentEngine', async () => {
      const args = [
        'deploy',
        'agent_engine',
        './my-agent-path',
        '--project=my-proj',
        '--region=us-west1',
        '--display_name=my-display-name',
        '--description=my-description',
        '--with_ui',
        '--adk_version=1.0.0',
      ];

      await parse(args);

      expect((deployToAgentEngine as Mock).mock.calls[0][0]).toMatchObject({
        agentPath: expect.stringContaining('my-agent-path'),
        project: 'my-proj',
        region: 'us-west1',
        displayName: 'my-display-name',
        description: 'my-description',
        port: 8080,
        withUi: true,
        adkVersion: '1.0.0',
      });
    });

    it('should pass a2a flag to deployToAgentEngine when --a2a is set', async () => {
      await parse(['deploy', 'agent_engine', '--a2a']);

      expect((deployToAgentEngine as Mock).mock.calls[0][0]).toMatchObject({
        a2a: true,
      });
    });

    it('should pass agent_engine_id to deployToAgentEngine when --agent_engine_id is set', async () => {
      await parse(['deploy', 'agent_engine', '--agent_engine_id', '12345']);

      expect((deployToAgentEngine as Mock).mock.calls[0][0]).toMatchObject({
        agentEngineId: '12345',
      });
    });

    it('should pass min_instances and max_instances to deployToAgentEngine when set', async () => {
      await parse([
        'deploy',
        'agent_engine',
        '--min_instances',
        '2',
        '--max_instances',
        '5',
      ]);

      expect((deployToAgentEngine as Mock).mock.calls[0][0]).toMatchObject({
        minInstances: 2,
        maxInstances: 5,
      });
    });

    it('should leave minInstances and maxInstances undefined when not set', async () => {
      await parse(['deploy', 'agent_engine']);

      expect((deployToAgentEngine as Mock).mock.calls[0][0]).toMatchObject({
        minInstances: undefined,
        maxInstances: undefined,
      });
    });

    it.each([
      {flag: '--min_instances', raw: '1.5'},
      {flag: '--min_instances', raw: '2abc'},
      {flag: '--min_instances', raw: '0x5'},
      {flag: '--min_instances', raw: '1e1'},
      {flag: '--min_instances', raw: '-1'},
      {flag: '--min_instances', raw: ''},
      {flag: '--min_instances', raw: '99999999999999999999'},
      {flag: '--max_instances', raw: '2.5'},
      {flag: '--max_instances', raw: '3xyz'},
      {flag: '--max_instances', raw: '0x10'},
      {flag: '--max_instances', raw: '1e2'},
      {flag: '--max_instances', raw: '   '},
      {flag: '--max_instances', raw: '99999999999999999999'},
    ])(
      'rejects invalid integer $flag=$raw as commander.invalidArgument',
      async ({flag, raw}) => {
        const {error} = await parseWithCapturedErrors([
          'deploy',
          'agent_engine',
          flag,
          raw,
        ]);

        expect(error?.code).toBe('commander.invalidArgument');
        expect(error?.exitCode).toBe(1);
        expect(deployToAgentEngine).not.toHaveBeenCalled();
      },
    );

    it.each([{flag: '--min_instances'}, {flag: '--max_instances'}])(
      'rejects bare $flag without an argument as commander.optionMissingArgument',
      async ({flag}) => {
        const {error} = await parseWithCapturedErrors([
          'deploy',
          'agent_engine',
          flag,
        ]);

        expect(error?.code).toBe('commander.optionMissingArgument');
        expect(error?.exitCode).toBe(1);
        expect(deployToAgentEngine).not.toHaveBeenCalled();
      },
    );

    it('should pass staging_bucket to deployToAgentEngine when --staging_bucket is set', async () => {
      await parse(['deploy', 'agent_engine', '--staging_bucket', 'my-bucket']);

      expect((deployToAgentEngine as Mock).mock.calls[0][0]).toMatchObject({
        stagingBucket: 'my-bucket',
      });
    });

    it('should leave stagingBucket unset when --staging_bucket is absent', async () => {
      await parse(['deploy', 'agent_engine']);

      expect(
        (deployToAgentEngine as Mock).mock.calls[0][0].stagingBucket,
      ).toBeUndefined();
    });

    it('should not consume the agents_dir positional when --staging_bucket is set', async () => {
      await parse([
        'deploy',
        'agent_engine',
        '--staging_bucket=my-bucket',
        './my-agent-path',
      ]);

      expect((deployToAgentEngine as Mock).mock.calls[0][0]).toMatchObject({
        agentPath: expect.stringContaining('my-agent-path'),
        stagingBucket: 'my-bucket',
      });
    });

    it('should pass otelToCloud to deployToAgentEngine when --otel_to_cloud is set', async () => {
      await parse(['deploy', 'agent_engine', '--otel_to_cloud']);

      expect((deployToAgentEngine as Mock).mock.calls[0][0]).toMatchObject({
        otelToCloud: true,
      });
    });

    it('should pass otelToCloud to deployToAgentEngine when --otel_to_cloud=true is set', async () => {
      await parse(['deploy', 'agent_engine', '--otel_to_cloud=true']);

      expect((deployToAgentEngine as Mock).mock.calls[0][0]).toMatchObject({
        otelToCloud: true,
      });
    });

    it('should leave otelToCloud unset when --otel_to_cloud is absent', async () => {
      await parse(['deploy', 'agent_engine']);

      expect(
        (deployToAgentEngine as Mock).mock.calls[0][0].otelToCloud,
      ).toBeUndefined();
    });

    it('should leave otelToCloud unset when --otel_to_cloud=false is set', async () => {
      await parse(['deploy', 'agent_engine', '--otel_to_cloud=false']);

      expect(
        (deployToAgentEngine as Mock).mock.calls[0][0].otelToCloud,
      ).toBeUndefined();
    });

    it('should pass memoryServiceUri to deployToAgentEngine when --memory_service_uri is set', async () => {
      await parse([
        'deploy',
        'agent_engine',
        './my-agent-path',
        '--memory_service_uri=rag://my-corpus',
      ]);

      expect((deployToAgentEngine as Mock).mock.calls[0][0]).toMatchObject({
        memoryServiceUri: 'rag://my-corpus',
      });
    });

    it.each([
      {
        label: 'agent_engine with --auth_token=<secret>',
        args: [
          'deploy',
          'agent_engine',
          './my-agent-path',
          "--auth_token=super-secret-ae'token\r\nFAKE=1",
        ],
        expectedStderrFragment: "error: unknown option '--auth_token=<value>'",
        leakedFragments: ['super-secret-ae', 'FAKE=1'],
      },
      {
        label: 'agent_engine with --auth-token <secret>',
        args: [
          'deploy',
          'agent_engine',
          './my-agent-path',
          '--auth-token',
          'super-secret-ae-token',
        ],
        expectedStderrFragment: "error: unknown option '--auth-token'",
        leakedFragments: ['super-secret-ae-token'],
      },
      {
        label: 'agent_engine with --a2a_auth_token=<secret>',
        args: [
          'deploy',
          'agent_engine',
          './my-agent-path',
          '--a2a_auth_token=super-secret-ae-token',
        ],
        expectedStderrFragment:
          "error: unknown option '--a2a_auth_token=<value>'",
        leakedFragments: ['super-secret-ae-token'],
      },
      {
        label: 'agent_engine with --auth_token_secret',
        args: [
          'deploy',
          'agent_engine',
          './my-agent-path',
          '--auth_token_secret=my-secret:1',
        ],
        expectedStderrFragment:
          "error: unknown option '--auth_token_secret=<value>'",
        leakedFragments: ['my-secret:1'],
      },
      {
        label: 'agent_engine with --allow_unauthenticated_api',
        args: [
          'deploy',
          'agent_engine',
          './my-agent-path',
          '--allow_unauthenticated_api',
        ],
        expectedStderrFragment:
          "error: unknown option '--allow_unauthenticated_api'",
        leakedFragments: [],
      },
      {
        label: 'reasoning_engine with --auth_token=<secret>',
        args: [
          'deploy',
          'reasoning_engine',
          './my-agent-path',
          '--auth_token=super-secret-ae-token',
        ],
        expectedStderrFragment: "error: unknown option '--auth_token=<value>'",
        leakedFragments: ['super-secret-ae-token'],
      },
    ])(
      'rejects unsupported option on $label with redacted value and auth help',
      async ({args, expectedStderrFragment, leakedFragments}) => {
        const {stderr, error} = await parseWithCapturedErrors(args);

        expect(deployToAgentEngine).not.toHaveBeenCalled();
        expect(error?.code).toBe('commander.unknownOption');
        expect(error?.exitCode).toBe(1);
        expect(stderr).toContain(expectedStderrFragment);
        expect(stderr).toContain('ADK_AUTH_TOKEN');
        expect(stderr).toContain('ADK_A2A_AUTH_TOKEN');
        expect(stderr).toContain('.env');
        expect(stderr).toContain('.agent_engine_config.json');
        for (const secretFragment of leakedFragments) {
          expect(stderr).not.toContain(secretFragment);
        }
      },
    );

    it('rejects unknown deploy subcommand instead of allowing unknown options or excess args', async () => {
      const {error} = await parseWithCapturedErrors(['deploy', './extra']);

      expect(error?.code).toBe('commander.unknownCommand');
      expect(error?.exitCode).toBe(1);
    });

    it.each([
      ['deploy agent_engine', ['deploy', 'agent_engine', './a', './b']],
      ['deploy reasoning_engine', ['deploy', 'reasoning_engine', './a', './b']],
      ['deploy gke', ['deploy', 'gke', './a', './b']],
    ])('rejects excess positional arguments on %s', async (_label, cmdArgs) => {
      const {error} = await parseWithCapturedErrors(cmdArgs);

      expect(error?.code).toBe('commander.excessArguments');
      expect(error?.exitCode).toBe(1);
    });

    it.each([
      {
        subcommand: 'agent_engine',
        flag: '--agent_engine_config_file',
      },
      {
        subcommand: 'agent_engine',
        flag: '--agent-engine-config-file',
      },
      {
        subcommand: 'reasoning_engine',
        flag: '--agent_engine_config_file',
      },
      {
        subcommand: 'reasoning_engine',
        flag: '--agent-engine-config-file',
      },
    ])(
      'forwards $flag to deployToAgentEngine on deploy $subcommand',
      async ({subcommand, flag}) => {
        await parse([
          'deploy',
          subcommand,
          './my-agent-path',
          flag,
          './custom-config.json',
        ]);

        expect((deployToAgentEngine as Mock).mock.calls[0]?.[0]).toMatchObject({
          agentEngineConfigFile: './custom-config.json',
        });
      },
    );
  });

  describe('command: deploy gke', () => {
    it('should call deployToGke with defaults', async () => {
      await parse(['deploy', 'gke']);

      expect(deployToGke).toHaveBeenCalledWith(
        expect.objectContaining({
          port: 8000,
          serviceName: 'adk-default-service-name',
          serviceType: 'ClusterIP',
          adkVersion: version,
          withUi: false,
          logLevel: 'info',
          a2a: false,
        }),
      );
    });

    it('should leave tempFolder unset so no temp directory is created eagerly', async () => {
      await parse(['deploy', 'gke']);

      expect(
        (deployToGke as Mock).mock.calls[0]?.[0]?.tempFolder,
      ).toBeUndefined();
    });

    it('should forward snake_case options and trailing agent path to deployToGke', async () => {
      await parse([
        'deploy',
        'gke',
        '--project',
        'test-proj',
        '--region',
        'us-central1',
        '--cluster_name',
        'my-cluster',
        '--service_name',
        'my-gke-svc',
        '--service_type',
        'LoadBalancer',
        '--app_name',
        'custom-app',
        '--temp_folder',
        '/tmp/custom-gke',
        '--port',
        '9090',
        '--adk_version',
        '1.2.0',
        '--with_ui=true',
        '--allow_origins',
        'http://localhost:3000',
        '--session_service_uri',
        'memory://',
        '--artifact_service_uri',
        'gs://my-bucket',
        '--memory_service_uri',
        'rag://my-corpus',
        '--trace_to_cloud=true',
        '--a2a=true',
        './my-agent-path',
      ]);

      expect((deployToGke as Mock).mock.calls[0]?.[0]).toMatchObject({
        agentPath: expect.stringContaining('my-agent-path'),
        project: 'test-proj',
        region: 'us-central1',
        clusterName: 'my-cluster',
        serviceName: 'my-gke-svc',
        serviceType: 'LoadBalancer',
        appName: 'custom-app',
        tempFolder: '/tmp/custom-gke',
        port: 9090,
        adkVersion: '1.2.0',
        withUi: true,
        allowOrigins: 'http://localhost:3000',
        sessionServiceUri: 'memory://',
        artifactServiceUri: 'gs://my-bucket',
        memoryServiceUri: 'rag://my-corpus',
        otelToCloud: true,
        a2a: true,
      });
    });

    it('should forward bare boolean flags when agent path precedes them', async () => {
      await parse([
        'deploy',
        'gke',
        './my-agent-path',
        '--cluster_name',
        'my-cluster',
        '--with_ui',
        '--trace_to_cloud',
        '--a2a',
      ]);

      expect((deployToGke as Mock).mock.calls[0]?.[0]).toMatchObject({
        agentPath: expect.stringContaining('my-agent-path'),
        clusterName: 'my-cluster',
        withUi: true,
        otelToCloud: true,
        a2a: true,
      });
    });

    it('should forward kebab-case options and --verbose log level to deployToGke', async () => {
      await parse([
        'deploy',
        'gke',
        './my-agent-path',
        '--cluster-name',
        'kebab-cluster',
        '--service-name',
        'kebab-svc',
        '--service-type',
        'NodePort',
        '--app-name',
        'kebab-app',
        '--temp-folder',
        '/tmp/kebab-gke',
        '--adk-version',
        '2.0.0',
        '--with-ui',
        '--allow-origins',
        'https://example.com',
        '--session-service-uri',
        'memory://',
        '--artifact-service-uri',
        'gs://kebab-bucket',
        '--memory-service-uri',
        'rag://kebab-corpus',
        '--otel-to-cloud',
        '--verbose',
      ]);

      expect((deployToGke as Mock).mock.calls[0]?.[0]).toMatchObject({
        agentPath: expect.stringContaining('my-agent-path'),
        clusterName: 'kebab-cluster',
        serviceName: 'kebab-svc',
        serviceType: 'NodePort',
        appName: 'kebab-app',
        tempFolder: '/tmp/kebab-gke',
        adkVersion: '2.0.0',
        withUi: true,
        logLevel: 'debug',
        allowOrigins: 'https://example.com',
        sessionServiceUri: 'memory://',
        artifactServiceUri: 'gs://kebab-bucket',
        memoryServiceUri: 'rag://kebab-corpus',
        otelToCloud: true,
      });
    });

    it('should reject an unsupported --service-type choice', async () => {
      const configureAll = (cmd: Command) => {
        cmd.configureOutput({
          writeOut: () => {},
          writeErr: () => {},
        });
        cmd.exitOverride();
        cmd.commands.forEach(configureAll);
      };
      configureAll(program);

      await expect(
        parse(['deploy', 'gke', '--service-type', 'ExternalName']),
      ).rejects.toMatchObject({
        code: 'commander.invalidArgument',
        exitCode: 1,
      });
    });
  });

  describe('deploy failures', () => {
    it.each([
      ['deploy cloud_run', ['deploy', 'cloud_run'], () => deployToCloudRun],
      [
        'deploy agent_engine',
        ['deploy', 'agent_engine'],
        () => deployToAgentEngine,
      ],
      ['deploy gke', ['deploy', 'gke'], () => deployToGke],
    ])(
      '%s exits non-zero when the deployment fails',
      async (_name, args, target) => {
        (target() as Mock).mockRejectedValueOnce(new Error('gcloud failed'));
        const originalExitCode = process.exitCode;

        await parse(args);

        expect(process.exitCode).toBe(1);
        process.exitCode = originalExitCode;
      },
    );
  });

  describe('command: integration conformance', () => {
    it('waits for the integration tests to finish', async () => {
      let finished = false;
      (runIntegrationTests as Mock).mockImplementationOnce(async () => {
        await new Promise((resolve) => setTimeout(resolve, 10));
        finished = true;
      });

      await parse(['integration', 'conformance', '--force']);

      expect(runIntegrationTests).toHaveBeenCalledWith(
        expect.objectContaining({forceRunAll: true}),
      );
      expect(finished).toBe(true);
    });
  });

  describe('command: deploy reasoning_engine', () => {
    it('should call deployToAgentEngine for reasoning_engine', async () => {
      await parse(['deploy', 'reasoning_engine']);

      expect(deployToAgentEngine).toHaveBeenCalledWith(
        expect.objectContaining({
          port: 8080,
          adkVersion: version,
          withUi: false,
        }),
      );
    });

    it('should pass agent_engine_id to deployToAgentEngine when --agent_engine_id is set', async () => {
      await parse(['deploy', 'reasoning_engine', '--agent_engine_id', '12345']);

      expect((deployToAgentEngine as Mock).mock.calls[0][0]).toMatchObject({
        agentEngineId: '12345',
      });
    });

    it('should pass staging_bucket to deployToAgentEngine when --staging_bucket is set', async () => {
      await parse([
        'deploy',
        'reasoning_engine',
        '--staging_bucket',
        'my-bucket',
      ]);

      expect((deployToAgentEngine as Mock).mock.calls[0][0]).toMatchObject({
        stagingBucket: 'my-bucket',
      });
    });

    it('should pass otelToCloud to deployToAgentEngine when --otel_to_cloud is set', async () => {
      await parse(['deploy', 'reasoning_engine', '--otel_to_cloud']);

      expect((deployToAgentEngine as Mock).mock.calls[0][0]).toMatchObject({
        otelToCloud: true,
      });
    });

    it('should leave otelToCloud unset when --otel_to_cloud is absent', async () => {
      await parse(['deploy', 'reasoning_engine']);

      expect(
        (deployToAgentEngine as Mock).mock.calls[0][0].otelToCloud,
      ).toBeUndefined();
    });
  });
  describe('additional CLI options and eval command', () => {
    it('maps --log_level warning and critical to WARN and ERROR', async () => {
      await parse(['web', '--log_level', 'warning']);
      expect(setupAdkLogger).toHaveBeenCalledWith(LogLevel.WARN);

      await parse(['web', '--log_level', 'critical']);
      expect(setupAdkLogger).toHaveBeenCalledWith(LogLevel.ERROR);
    });

    it('invokes logToTmpFolder unconditionally with the configured level on run', async () => {
      await parse(['run', 'agent.ts']);
      expect(logToTmpFolder).toHaveBeenCalledWith({level: LogLevel.INFO});

      await parse(['run', 'agent.ts', '--log_level', 'debug']);
      expect(logToTmpFolder).toHaveBeenCalledWith({level: LogLevel.DEBUG});
    });

    it('passes --app_name and --with_cloud_trace to deployToCloudRun', async () => {
      await parse([
        'deploy',
        'cloud_run',
        'my_agent',
        '--app_name',
        'custom_app',
        '--with_cloud_trace',
      ]);

      expect(deployToCloudRun).toHaveBeenCalledWith(
        expect.objectContaining({
          appName: 'custom_app',
          otelToCloud: true,
        }),
      );
    });

    it('runs the eval command, prints a summary, and saves the eval set result', async () => {
      const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'adk-cli-eval-'));
      const agentDir = path.join(tempDir, 'my_eval_app');
      fs.mkdirSync(agentDir, {recursive: true});

      const agentFile = path.join(agentDir, 'agent.js');
      fs.writeFileSync(
        agentFile,
        [
          `import {BaseAgent, createEvent} from '@google/adk';`,
          `class EvalAgent extends BaseAgent {`,
          `  constructor() { super({name: 'my_eval_agent'}); }`,
          `  async *runAsyncImpl(ctx) {`,
          `    const text = ctx.userContent?.parts?.[0]?.text ?? '';`,
          `    yield createEvent({invocationId: ctx.invocationId, author: this.name, content: {role: 'model', parts: [{text: 'Echo: ' + text}]}});`,
          `  }`,
          `  async *runLiveImpl(ctx) { yield* this.runAsyncImpl(ctx); }`,
          `}`,
          `export const rootAgent = new EvalAgent();`,
        ].join('\n'),
        'utf-8',
      );

      const evalSetFile = path.join(tempDir, 'sample_set.evalset.json');
      fs.writeFileSync(
        evalSetFile,
        JSON.stringify([
          {
            name: 'pass_case',
            data: [
              {
                query: 'ping',
                expected_tool_use: [],
                expected_intermediate_agent_responses: [],
                reference: 'Echo: ping',
              },
            ],
            initial_session: {
              app_name: 'my_eval_app',
              user_id: 'user_1',
              state: {},
            },
          },
          {
            name: 'fail_case',
            data: [
              {
                query: 'ping',
                expected_tool_use: [{tool_name: 'missing', tool_input: {}}],
                expected_intermediate_agent_responses: [],
                reference: 'totally different response',
              },
            ],
          },
        ]),
        'utf-8',
      );

      const stdoutChunks: string[] = [];
      const stdoutSpy = vi
        .spyOn(process.stdout, 'write')
        .mockImplementation((chunk: string | Uint8Array) => {
          stdoutChunks.push(
            typeof chunk === 'string'
              ? chunk
              : Buffer.from(chunk).toString('utf-8'),
          );
          return true;
        });

      try {
        await parse(['eval', agentDir, evalSetFile]);

        const output = stdoutChunks.join('');
        expect(output).toContain('Eval Run Summary');
        expect(output).toContain('Tests passed: 1');
        expect(output).toContain('Tests failed: 1');

        const manager = new LocalEvalSetResultsManager(tempDir);
        const resultIds = manager.listEvalSetResults('my_eval_app');
        expect(resultIds).toHaveLength(1);

        const storedResult = manager.getEvalSetResult(
          'my_eval_app',
          resultIds[0],
        );
        expect(storedResult.evalSetId).toBe('sample_set');
        expect(storedResult.evalCaseResults).toHaveLength(2);
        expect(storedResult.evalCaseResults[0].sessionDetails).toBeDefined();
      } finally {
        stdoutSpy.mockRestore();
        fs.rmSync(tempDir, {recursive: true, force: true});
      }
    });

    it('prints detailed per-invocation results after Eval Run Summary when --print_detailed_results is passed', async () => {
      const tempDir = fs.mkdtempSync(
        path.join(os.tmpdir(), 'adk-cli-eval-detailed-'),
      );
      const agentDir = path.join(tempDir, 'detailedEvalApp');
      fs.mkdirSync(agentDir, {recursive: true});

      const agentFile = path.join(agentDir, 'agent.js');
      fs.writeFileSync(
        agentFile,
        [
          `import {BaseAgent, createEvent} from '@google/adk';`,
          `class DetailedEvalAgent extends BaseAgent {`,
          `  constructor() { super({name: 'detailedEvalAgent'}); }`,
          `  async *runAsyncImpl(ctx) {`,
          `    const text = ctx.userContent?.parts?.[0]?.text ?? '';`,
          `    yield createEvent({invocationId: ctx.invocationId, author: this.name, content: {role: 'model', parts: [{text: 'Echo: ' + text}]}});`,
          `  }`,
          `  async *runLiveImpl(ctx) { yield* this.runAsyncImpl(ctx); }`,
          `}`,
          `export const rootAgent = new DetailedEvalAgent();`,
        ].join('\n'),
        'utf-8',
      );

      const evalSetFile = path.join(tempDir, 'detailedSet.evalset.json');
      fs.writeFileSync(
        evalSetFile,
        JSON.stringify([
          {
            name: 'detailedCase',
            data: [
              {
                query: 'ping',
                expected_tool_use: [],
                expected_intermediate_agent_responses: [],
                reference: 'Echo: ping',
              },
            ],
          },
        ]),
        'utf-8',
      );

      const stdoutChunks: string[] = [];
      const stdoutSpy = vi
        .spyOn(process.stdout, 'write')
        .mockImplementation((chunk: string | Uint8Array) => {
          stdoutChunks.push(
            typeof chunk === 'string'
              ? chunk
              : Buffer.from(chunk).toString('utf-8'),
          );
          return true;
        });

      try {
        await parse([
          'eval',
          agentDir,
          evalSetFile,
          '--print_detailed_results',
        ]);

        const output = stdoutChunks.join('');
        const summaryIndex = output.indexOf('Eval Run Summary');
        const separatorIndex = output.indexOf(
          '********************************************************************\n',
          summaryIndex,
        );
        const evalIdIndex = output.indexOf('Eval Id: detailedCase');
        expect(summaryIndex).toBeGreaterThan(-1);
        expect(separatorIndex).toBeGreaterThan(summaryIndex);
        expect(evalIdIndex).toBeGreaterThan(separatorIndex);
        expect(output).toContain('Overall Eval Status: PASSED');
        expect(output).toContain('Invocation Details:');
        expect(output).toContain('prompt:');
        expect(output).toContain('actual_response:');
        expect(output).toContain('Echo: ping');
      } finally {
        stdoutSpy.mockRestore();
        fs.rmSync(tempDir, {recursive: true, force: true});
      }
    });

    it('stubs tool calls with mock_tool_output from a legacy eval set file', async () => {
      const tempDir = fs.mkdtempSync(
        path.join(os.tmpdir(), 'adk-cli-eval-mock-'),
      );
      const agentDir = path.join(tempDir, 'mock_eval_app');
      fs.mkdirSync(agentDir, {recursive: true});

      // The agent reports what the tool callback returns. Only a stubbed call
      // returns the mock output, so the case passes only when the stub works.
      fs.writeFileSync(
        path.join(agentDir, 'agent.js'),
        [
          `import {BaseAgent, LlmAgent, createEvent} from '@google/adk';`,
          `const toolAgent = new LlmAgent({name: 'tool_agent', model: 'gemini-2.5-flash'});`,
          `class MockCheckingAgent extends BaseAgent {`,
          `  constructor() { super({name: 'mock_checking_agent', subAgents: [toolAgent]}); }`,
          `  async *runAsyncImpl(ctx) {`,
          `    const cb = toolAgent.beforeToolCallback;`,
          `    const output = typeof cb === 'function' ? await cb({tool: {name: 'lookup_item'}, args: {id: 42}, context: {}}) : undefined;`,
          `    yield createEvent({invocationId: ctx.invocationId, author: this.name, content: {role: 'model', parts: [{functionCall: {name: 'lookup_item', args: {id: 42}}}]}});`,
          `    yield createEvent({invocationId: ctx.invocationId, author: this.name, content: {role: 'model', parts: [{text: 'Result: ' + JSON.stringify(output)}]}});`,
          `  }`,
          `  async *runLiveImpl(ctx) { yield* this.runAsyncImpl(ctx); }`,
          `}`,
          `export const rootAgent = new MockCheckingAgent();`,
        ].join('\n'),
        'utf-8',
      );

      const evalSetFile = path.join(tempDir, 'mock_set.evalset.json');
      fs.writeFileSync(
        evalSetFile,
        JSON.stringify([
          {
            name: 'mocked_case',
            data: [
              {
                query: 'check item',
                expected_tool_use: [
                  {
                    tool_name: 'lookup_item',
                    tool_input: {id: 42},
                    mock_tool_output: 'mocked_value_42',
                  },
                ],
                expected_intermediate_agent_responses: [],
                reference: 'Result: {"result":"mocked_value_42"}',
              },
            ],
          },
        ]),
        'utf-8',
      );

      const stdoutChunks: string[] = [];
      const stdoutSpy = vi
        .spyOn(process.stdout, 'write')
        .mockImplementation((chunk: string | Uint8Array) => {
          stdoutChunks.push(
            typeof chunk === 'string'
              ? chunk
              : Buffer.from(chunk).toString('utf-8'),
          );
          return true;
        });

      try {
        await parse(['eval', agentDir, evalSetFile]);

        const output = stdoutChunks.join('');
        expect(output).toContain('Tests passed: 1');
        expect(output).toContain('Tests failed: 0');
      } finally {
        stdoutSpy.mockRestore();
        fs.rmSync(tempDir, {recursive: true, force: true});
      }
    });

    it('runs the eval command against a structured EvalSet file with case filtering', async () => {
      const tempDir = fs.mkdtempSync(
        path.join(os.tmpdir(), 'adk-cli-eval-structured-'),
      );
      const agentDir = path.join(tempDir, 'my_eval_app');
      fs.mkdirSync(agentDir, {recursive: true});

      const agentFile = path.join(agentDir, 'agent.js');
      fs.writeFileSync(
        agentFile,
        [
          `import {BaseAgent, createEvent} from '@google/adk';`,
          `class EvalAgent extends BaseAgent {`,
          `  constructor() { super({name: 'my_eval_agent'}); }`,
          `  async *runAsyncImpl(ctx) {`,
          `    const text = ctx.userContent?.parts?.[0]?.text ?? '';`,
          `    yield createEvent({invocationId: ctx.invocationId, author: this.name, content: {role: 'model', parts: [{text: 'Echo: ' + text}]}});`,
          `  }`,
          `  async *runLiveImpl(ctx) { yield* this.runAsyncImpl(ctx); }`,
          `}`,
          `export const rootAgent = new EvalAgent();`,
        ].join('\n'),
        'utf-8',
      );

      const evalSetFile = path.join(tempDir, 'structured_set.evalset.json');
      fs.writeFileSync(
        evalSetFile,
        JSON.stringify({
          evalSetId: 'structured_set',
          name: 'structured_set',
          evalCases: [
            {
              evalId: 'selected_case',
              conversation: [
                {
                  invocationId: 'inv-1',
                  userContent: {role: 'user', parts: [{text: 'ping'}]},
                  finalResponse: {
                    role: 'model',
                    parts: [{text: 'Echo: ping'}],
                  },
                },
              ],
              sessionInput: {
                appName: 'my_eval_app',
                userId: 'user_1',
                state: {},
              },
            },
            {
              evalId: 'skipped_case',
              conversation: [
                {
                  invocationId: 'inv-2',
                  userContent: {role: 'user', parts: [{text: 'other'}]},
                  finalResponse: {
                    role: 'model',
                    parts: [{text: 'wrong'}],
                  },
                },
              ],
            },
          ],
        }),
        'utf-8',
      );

      const stdoutChunks: string[] = [];
      const stdoutSpy = vi
        .spyOn(process.stdout, 'write')
        .mockImplementation((chunk: string | Uint8Array) => {
          stdoutChunks.push(
            typeof chunk === 'string'
              ? chunk
              : Buffer.from(chunk).toString('utf-8'),
          );
          return true;
        });

      try {
        await parse(['eval', agentDir, `${evalSetFile}:selected_case`]);

        const output = stdoutChunks.join('');
        expect(output).toContain('Eval Run Summary');
        expect(output).toContain('Tests passed: 1');
        expect(output).toContain('Tests failed: 0');

        const manager = new LocalEvalSetResultsManager(tempDir);
        const resultIds = manager.listEvalSetResults('my_eval_app');
        expect(resultIds).toHaveLength(1);

        const storedResult = manager.getEvalSetResult(
          'my_eval_app',
          resultIds[0],
        );
        expect(storedResult.evalSetId).toBe('structured_set');
        expect(storedResult.evalCaseResults).toHaveLength(1);
        expect(storedResult.evalCaseResults[0].evalId).toBe('selected_case');
      } finally {
        stdoutSpy.mockRestore();
        fs.rmSync(tempDir, {recursive: true, force: true});
      }
    });

    it('runs the eval command with a local eval set ID and persists the evaluation result', async () => {
      const tempDir = fs.mkdtempSync(
        path.join(os.tmpdir(), 'adk-cli-eval-id-'),
      );
      const appName = 'evalApp';
      const evalSetId = 'sampleEvalSet';
      const agentDir = path.join(tempDir, appName);
      fs.mkdirSync(agentDir, {recursive: true});

      const agentFile = path.join(agentDir, 'agent.js');
      fs.writeFileSync(
        agentFile,
        [
          `import {BaseAgent, createEvent} from '@google/adk';`,
          `class EvalAgent extends BaseAgent {`,
          `  constructor() { super({name: 'evalAgent'}); }`,
          `  async *runAsyncImpl(ctx) {`,
          `    const text = ctx.userContent?.parts?.[0]?.text ?? '';`,
          `    yield createEvent({invocationId: ctx.invocationId, author: this.name, content: {role: 'model', parts: [{text: 'Echo: ' + text}]}});`,
          `  }`,
          `  async *runLiveImpl(ctx) { yield* this.runAsyncImpl(ctx); }`,
          `}`,
          `export const rootAgent = new EvalAgent();`,
        ].join('\n'),
        'utf-8',
      );

      const evalSetsManager = new LocalEvalSetsManager(tempDir);
      evalSetsManager.createEvalSet(appName, evalSetId);
      evalSetsManager.addEvalCase(appName, evalSetId, {
        evalId: 'case1',
        conversation: [
          {
            invocationId: 'inv-1',
            userContent: {role: 'user', parts: [{text: 'ping'}]},
            finalResponse: {role: 'model', parts: [{text: 'Echo: ping'}]},
          },
        ],
      });
      evalSetsManager.addEvalCase(appName, evalSetId, {
        evalId: 'case2',
        conversation: [
          {
            invocationId: 'inv-2',
            userContent: {role: 'user', parts: [{text: 'pong'}]},
            finalResponse: {role: 'model', parts: [{text: 'Echo: pong'}]},
          },
        ],
      });

      const stdoutChunks: string[] = [];
      const stdoutSpy = vi
        .spyOn(process.stdout, 'write')
        .mockImplementation((chunk: string | Uint8Array) => {
          stdoutChunks.push(
            typeof chunk === 'string'
              ? chunk
              : Buffer.from(chunk).toString('utf-8'),
          );
          return true;
        });

      try {
        await parse(['eval', agentDir, `${evalSetId}: case1 , case2 `]);

        expect(process.exitCode).toBeUndefined();
        const output = stdoutChunks.join('');
        expect(output).toContain('Eval Run Summary');
        expect(output).toContain('Tests passed: 2');
        expect(output).toContain('Tests failed: 0');

        const evalSetResultsManager = new LocalEvalSetResultsManager(tempDir);
        const evalSetResults =
          evalSetResultsManager.listEvalSetResults(appName);
        expect(evalSetResults).toHaveLength(1);
        const storedResult = evalSetResultsManager.getEvalSetResult(
          appName,
          evalSetResults[0],
        );
        expect(storedResult.evalSetId).toBe(evalSetId);
        expect(storedResult.evalCaseResults.map((c) => c.evalId)).toEqual([
          'case1',
          'case2',
        ]);
      } finally {
        stdoutSpy.mockRestore();
        fs.rmSync(tempDir, {recursive: true, force: true});
      }
    });

    it('resolves an eval set ID when a directory with the same name exists in the working directory', async () => {
      const tempDir = fs.mkdtempSync(
        path.join(os.tmpdir(), 'adk-cli-eval-dir-collision-'),
      );
      const appName = 'evalApp';
      const evalSetId = 'evalApp';
      const agentDir = path.join(tempDir, appName);
      fs.mkdirSync(agentDir, {recursive: true});

      fs.writeFileSync(
        path.join(agentDir, 'agent.js'),
        [
          `import {BaseAgent, createEvent} from '@google/adk';`,
          `class EvalAgent extends BaseAgent {`,
          `  constructor() { super({name: 'evalAgent'}); }`,
          `  async *runAsyncImpl(ctx) {`,
          `    const text = ctx.userContent?.parts?.[0]?.text ?? '';`,
          `    yield createEvent({invocationId: ctx.invocationId, author: this.name, content: {role: 'model', parts: [{text: 'Echo: ' + text}]}});`,
          `  }`,
          `  async *runLiveImpl(ctx) { yield* this.runAsyncImpl(ctx); }`,
          `}`,
          `export const rootAgent = new EvalAgent();`,
        ].join('\n'),
        'utf-8',
      );

      const evalSetsManager = new LocalEvalSetsManager(tempDir);
      evalSetsManager.createEvalSet(appName, evalSetId);
      evalSetsManager.addEvalCase(appName, evalSetId, {
        evalId: 'case1',
        conversation: [
          {
            invocationId: 'inv-1',
            userContent: {role: 'user', parts: [{text: 'ping'}]},
            finalResponse: {role: 'model', parts: [{text: 'Echo: ping'}]},
          },
        ],
      });

      const originalCwd = process.cwd();
      const stdoutSpy = vi
        .spyOn(process.stdout, 'write')
        .mockImplementation(() => true);

      try {
        process.chdir(tempDir);
        await parse(['eval', agentDir, evalSetId]);

        expect(process.exitCode).toBeUndefined();
        const evalSetResultsManager = new LocalEvalSetResultsManager(tempDir);
        expect(evalSetResultsManager.listEvalSetResults(appName)).toHaveLength(
          1,
        );
      } finally {
        process.chdir(originalCwd);
        stdoutSpy.mockRestore();
        fs.rmSync(tempDir, {recursive: true, force: true});
      }
    });

    it('rejects mixing eval set file paths and eval set IDs in either order', async () => {
      const tempDir = fs.mkdtempSync(
        path.join(os.tmpdir(), 'adk-cli-eval-mixed-'),
      );
      const appName = 'evalApp';
      const evalSetId = 'sampleEvalSet';
      const agentDir = path.join(tempDir, appName);
      fs.mkdirSync(agentDir, {recursive: true});

      fs.writeFileSync(
        path.join(agentDir, 'agent.js'),
        [
          `import {BaseAgent, createEvent} from '@google/adk';`,
          `class EvalAgent extends BaseAgent {`,
          `  constructor() { super({name: 'evalAgent'}); }`,
          `  async *runAsyncImpl(ctx) {`,
          `    yield createEvent({invocationId: ctx.invocationId, author: this.name, content: {role: 'model', parts: [{text: 'pong'}]}});`,
          `  }`,
          `  async *runLiveImpl(ctx) { yield* this.runAsyncImpl(ctx); }`,
          `}`,
          `export const rootAgent = new EvalAgent();`,
        ].join('\n'),
        'utf-8',
      );

      const evalSetsManager = new LocalEvalSetsManager(tempDir);
      evalSetsManager.createEvalSet(appName, evalSetId);
      const evalSetFile = path.join(tempDir, 'external.evalset.json');
      fs.writeFileSync(
        evalSetFile,
        JSON.stringify({evalSetId: 'external', evalCases: []}),
        'utf-8',
      );

      const errorSpy = vi
        .spyOn(AdkLogger.prototype, 'error')
        .mockImplementation(() => {});

      try {
        process.exitCode = undefined;
        await parse(['eval', agentDir, evalSetFile, evalSetId]);
        expect(process.exitCode).toBe(1);
        expect(errorSpy).toHaveBeenCalledWith(
          'Error evaluating agent:',
          expect.stringContaining(
            'Mixing eval set file paths and eval set IDs is not allowed',
          ),
        );

        errorSpy.mockClear();
        process.exitCode = undefined;
        await parse(['eval', agentDir, evalSetId, evalSetFile]);
        expect(process.exitCode).toBe(1);
        expect(errorSpy).toHaveBeenCalledWith(
          'Error evaluating agent:',
          expect.stringContaining(
            'Mixing eval set file paths and eval set IDs is not allowed',
          ),
        );
      } finally {
        process.exitCode = undefined;
        errorSpy.mockRestore();
        fs.rmSync(tempDir, {recursive: true, force: true});
      }
    });

    it('loads an App entry file with resetData via AgentFile and disposes it after runEvals', async () => {
      const tempDir = fs.mkdtempSync(
        path.join(os.tmpdir(), 'adk-cli-eval-app-reset-'),
      );
      const agentDir = path.join(tempDir, 'evalApp');
      fs.mkdirSync(agentDir, {recursive: true});

      const appEntryPath = path.join(agentDir, 'app.mjs');
      fs.writeFileSync(
        appEntryPath,
        [
          `import {App, BaseAgent, createEvent} from '@google/adk';`,
          `let turnCount = 0;`,
          `class StatefulEvalAgent extends BaseAgent {`,
          `  constructor() { super({name: 'statefulEvalAgent'}); }`,
          `  async *runAsyncImpl(ctx) {`,
          `    turnCount += 1;`,
          `    yield createEvent({invocationId: ctx.invocationId, author: this.name, content: {role: 'model', parts: [{text: 'Turn ' + turnCount}]}});`,
          `  }`,
          `  async *runLiveImpl(ctx) { yield* this.runAsyncImpl(ctx); }`,
          `}`,
          `export const app = new App({name: 'evalApp', rootAgent: new StatefulEvalAgent()});`,
          `export function resetData() { turnCount = 0; }`,
        ].join('\n'),
        'utf-8',
      );

      const evalSetFile = path.join(tempDir, 'resetSet.evalset.json');
      fs.writeFileSync(
        evalSetFile,
        JSON.stringify({
          evalSetId: 'resetSet',
          evalCases: [
            {
              evalId: 'firstCase',
              conversation: [
                {
                  invocationId: 'inv-1',
                  userContent: {role: 'user', parts: [{text: 'ping'}]},
                  finalResponse: {role: 'model', parts: [{text: 'Turn 1'}]},
                },
              ],
            },
            {
              evalId: 'secondCase',
              conversation: [
                {
                  invocationId: 'inv-2',
                  userContent: {role: 'user', parts: [{text: 'pong'}]},
                  finalResponse: {role: 'model', parts: [{text: 'Turn 1'}]},
                },
              ],
            },
          ],
        }),
        'utf-8',
      );

      let disposedDuringRunEvals = false;
      runEvalsCalls.mockImplementationOnce(() => {
        disposedDuringRunEvals = agentFileDisposeCalls.mock.calls.length > 0;
      });
      const stdoutChunks: string[] = [];
      const stdoutSpy = vi
        .spyOn(process.stdout, 'write')
        .mockImplementation((chunk: string | Uint8Array) => {
          stdoutChunks.push(
            typeof chunk === 'string'
              ? chunk
              : Buffer.from(chunk).toString('utf-8'),
          );
          return true;
        });

      try {
        await parse(['eval', agentDir, evalSetFile]);

        expect(process.exitCode).toBeUndefined();
        expect(agentFileCalls).toHaveBeenCalledWith(appEntryPath, {
          compile: true,
          bundle: true,
          minify: false,
          moduleType: undefined,
        });
        expect(disposedDuringRunEvals).toBe(false);
        expect(agentFileDisposeCalls).toHaveBeenCalledTimes(1);
        expect(stdoutChunks.join('')).toContain('Tests passed: 2');
      } finally {
        stdoutSpy.mockRestore();
        fs.rmSync(tempDir, {recursive: true, force: true});
      }
    });

    it('sets exitCode 1 when an eval directory contains no entry file', async () => {
      const tempDir = fs.mkdtempSync(
        path.join(os.tmpdir(), 'adk-cli-eval-empty-dir-'),
      );
      const emptyAgentDir = path.join(tempDir, 'emptyApp');
      fs.mkdirSync(emptyAgentDir, {recursive: true});

      const errorSpy = vi
        .spyOn(AdkLogger.prototype, 'error')
        .mockImplementation(() => {});

      try {
        process.exitCode = undefined;
        await parse(['eval', emptyAgentDir]);

        expect(process.exitCode).toBe(1);
        expect(agentFileCalls).not.toHaveBeenCalled();
        expect(errorSpy).toHaveBeenCalledWith(
          'Error evaluating agent:',
          expect.stringContaining('No agent entry file'),
        );
      } finally {
        process.exitCode = undefined;
        errorSpy.mockRestore();
        fs.rmSync(tempDir, {recursive: true, force: true});
      }
    });

    it('sets exitCode 1 when the loaded eval target is not a BaseAgent', async () => {
      const tempDir = fs.mkdtempSync(
        path.join(os.tmpdir(), 'adk-cli-eval-workflow-'),
      );
      const agentDir = path.join(tempDir, 'workflowApp');
      fs.mkdirSync(agentDir, {recursive: true});
      fs.writeFileSync(
        path.join(agentDir, 'index.mjs'),
        [
          `import {node, Workflow} from '@google/adk';`,
          `export const rootAgent = new Workflow({`,
          `  name: 'evalWorkflow',`,
          `  edges: [['START', node(() => 'done', {name: 'step'})]],`,
          `});`,
        ].join('\n'),
        'utf-8',
      );

      const errorSpy = vi
        .spyOn(AdkLogger.prototype, 'error')
        .mockImplementation(() => {});

      try {
        process.exitCode = undefined;
        await parse(['eval', agentDir]);

        expect(process.exitCode).toBe(1);
        expect(runEvalsCalls).not.toHaveBeenCalled();
        expect(agentFileDisposeCalls).toHaveBeenCalledTimes(1);
        expect(errorSpy).toHaveBeenCalledWith(
          'Error evaluating agent:',
          expect.stringContaining('Evaluation requires a BaseAgent rootAgent'),
        );
      } finally {
        process.exitCode = undefined;
        errorSpy.mockRestore();
        fs.rmSync(tempDir, {recursive: true, force: true});
      }
    });
  });

  describe('option: --eval_storage_uri', () => {
    const evalSetsManager = {
      getEvalSet: vi.fn(),
      createEvalSet: vi.fn(),
      listEvalSets: vi.fn(),
      getEvalCase: vi.fn(),
      addEvalCase: vi.fn(),
      updateEvalCase: vi.fn(),
      deleteEvalCase: vi.fn(),
    };
    const evalSetResultsManager = {
      saveEvalSetResult: vi.fn(),
      getEvalSetResult: vi.fn(),
      listEvalSetResults: vi.fn(),
    };

    const gcsEvalManagersMock = vi.fn();

    beforeEach(() => {
      process.exitCode = undefined;
      gcsEvalManagersMock.mockReset();
      gcsEvalManagersMock.mockResolvedValue({
        evalSetsManager,
        evalSetResultsManager,
      });
      createEvalManagersOverride.current = (options, actualCreate) => {
        const effectiveUri =
          options.evalStorageUri?.trim() ||
          process.env[ADK_EVAL_STORAGE_URI_ENV]?.trim() ||
          '';
        if (effectiveUri.toLowerCase().startsWith('gs:')) {
          return gcsEvalManagersMock(options);
        }
        return actualCreate(options);
      };
    });

    it.each([['web'], ['api_server']])(
      '%s passes the GCS eval managers to AdkApiServer',
      async (command) => {
        await parse([command, '--eval_storage_uri', 'gs://eval-bucket']);

        expect(gcsEvalManagersMock).toHaveBeenCalledWith({
          evalStorageUri: 'gs://eval-bucket',
          agentsDir: process.cwd(),
        });
        const args = (AdkApiServer as unknown as Mock).mock.calls[0][0];
        expect(args.evalSetsManager).toBe(evalSetsManager);
        expect(args.evalSetResultsManager).toBe(evalSetResultsManager);
      },
    );

    it('passes no eval managers to AdkApiServer when the option is absent', async () => {
      await parse(['web']);

      expect(createEvalManagersCalls).not.toHaveBeenCalled();
      const args = (AdkApiServer as unknown as Mock).mock.calls[0][0];
      expect(args.evalSetsManager).toBeUndefined();
      expect(args.evalSetResultsManager).toBeUndefined();
    });

    it.each([['web'], ['api_server']])(
      '%s resolves file:// --eval_storage_uri and ADK_EVAL_STORAGE_URI into local managers',
      async (command) => {
        const tempDir = fs.mkdtempSync(
          path.join(os.tmpdir(), 'adk-cli-server-file-eval-'),
        );
        const agentsDir = path.join(tempDir, 'agents');
        const storeDir = path.join(tempDir, 'eval-store');
        fs.mkdirSync(agentsDir, {recursive: true});

        try {
          await parse([
            command,
            agentsDir,
            '--eval_storage_uri',
            pathToFileURL(storeDir).href,
          ]);

          expect(gcsEvalManagersMock).not.toHaveBeenCalled();
          const args = vi.mocked(AdkApiServer).mock.calls[0]?.[0];
          expect(args?.evalSetsManager).toBeInstanceOf(LocalEvalSetsManager);
          expect(args?.evalSetResultsManager).toBeInstanceOf(
            LocalEvalSetResultsManager,
          );
          await args?.evalSetsManager?.createEvalSet('appOne', 'setOne');
          expect(
            fs.existsSync(path.join(storeDir, 'appOne', 'setOne.evalset.json')),
          ).toBe(true);
          expect(fs.existsSync(path.join(agentsDir, 'appOne'))).toBe(false);

          vi.stubEnv(ADK_EVAL_STORAGE_URI_ENV, 'gs://env-eval-bucket');
          await parse([command, agentsDir]);
          expect(gcsEvalManagersMock).toHaveBeenCalledWith({
            evalStorageUri: 'gs://env-eval-bucket',
            agentsDir,
          });

          const envFileDir = path.join(tempDir, 'env-file-store');
          vi.stubEnv(ADK_EVAL_STORAGE_URI_ENV, pathToFileURL(envFileDir).href);
          await parse([command, agentsDir]);
          const envArgs = vi.mocked(AdkApiServer).mock.calls[2]?.[0];
          expect(envArgs?.evalSetsManager).toBeInstanceOf(LocalEvalSetsManager);
          await envArgs?.evalSetsManager?.createEvalSet('appOne', 'envSet');
          expect(
            fs.existsSync(
              path.join(envFileDir, 'appOne', 'envSet.evalset.json'),
            ),
          ).toBe(true);
        } finally {
          fs.rmSync(tempDir, {recursive: true, force: true});
        }
      },
    );

    describe('command: eval', () => {
      let tempDir: string;
      let agentDir: string;

      it('documents that positional values are eval set IDs with storage', () => {
        const evalCommand = program.commands.find((c) => c.name() === 'eval');
        const evalSetArgument = evalCommand?.registeredArguments[1];

        expect(evalSetArgument?.name()).toBe('eval_set_file_path_or_id');
        expect(evalSetArgument?.description).toContain('--eval_storage_uri');
        expect(evalSetArgument?.description).toContain('eval set IDs');
      });

      beforeEach(() => {
        tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'adk-cli-gcs-eval-'));
        agentDir = path.join(tempDir, 'my_eval_app');
        fs.mkdirSync(agentDir, {recursive: true});
        fs.writeFileSync(
          path.join(agentDir, 'agent.js'),
          [
            `import {BaseAgent, createEvent} from '@google/adk';`,
            `class EvalAgent extends BaseAgent {`,
            `  constructor() { super({name: 'my_eval_agent'}); }`,
            `  async *runAsyncImpl(ctx) {`,
            `    yield createEvent({invocationId: ctx.invocationId, author: this.name, content: {role: 'model', parts: [{text: 'pong'}]}});`,
            `  }`,
            `  async *runLiveImpl(ctx) { yield* this.runAsyncImpl(ctx); }`,
            `}`,
            `export const rootAgent = new EvalAgent();`,
          ].join('\n'),
          'utf-8',
        );
        vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
      });

      afterEach(() => {
        fs.rmSync(tempDir, {recursive: true, force: true});
      });

      it('reads eval sets by ID and saves results through the GCS managers', async () => {
        evalSetsManager.getEvalSet.mockResolvedValue({
          evalSetId: 'remote_set',
          evalCases: [
            {
              evalId: 'case_1',
              conversation: [
                {
                  invocationId: 'inv-1',
                  userContent: {role: 'user', parts: [{text: 'ping'}]},
                  finalResponse: {role: 'model', parts: [{text: 'pong'}]},
                  creationTimestamp: 1,
                },
              ],
            },
            {evalId: 'case_2', conversation: []},
          ],
        });

        await parse([
          'eval',
          agentDir,
          'remote_set:case_1',
          '--eval_storage_uri',
          'gs://eval-bucket',
        ]);

        expect(process.exitCode).toBeUndefined();
        expect(evalSetsManager.getEvalSet).toHaveBeenCalledWith(
          'my_eval_app',
          'remote_set',
        );
        expect(evalSetResultsManager.saveEvalSetResult).toHaveBeenCalledTimes(
          1,
        );
        const saved = evalSetResultsManager.saveEvalSetResult.mock.calls[0][0];
        expect(saved).toMatchObject({
          appName: 'my_eval_app',
          evalSetId: 'remote_set',
        });
        expect(
          saved.evalCaseResults.map((r: {eval_id: string}) => r.eval_id),
        ).toEqual(['case_1']);
        expect(fs.existsSync(path.join(agentDir, '.adk'))).toBe(false);
      });

      it('loads an existing local eval set file and saves results through the GCS results manager', async () => {
        const evalSetPath = path.join(tempDir, 'local_set.evalset.json');
        fs.writeFileSync(
          evalSetPath,
          JSON.stringify({
            evalSetId: 'local_set',
            evalCases: [
              {
                evalId: 'case_1',
                conversation: [
                  {
                    invocationId: 'inv-1',
                    userContent: {role: 'user', parts: [{text: 'ping'}]},
                    finalResponse: {role: 'model', parts: [{text: 'pong'}]},
                    creationTimestamp: 1,
                  },
                ],
              },
              {evalId: 'case_2', conversation: []},
            ],
          }),
          'utf-8',
        );

        await parse([
          'eval',
          agentDir,
          `${evalSetPath}:case_1`,
          '--eval_storage_uri',
          'gs://eval-bucket',
        ]);

        expect(process.exitCode).toBeUndefined();
        expect(evalSetsManager.getEvalSet).not.toHaveBeenCalled();
        expect(evalSetResultsManager.saveEvalSetResult).toHaveBeenCalledTimes(
          1,
        );
        const saved = evalSetResultsManager.saveEvalSetResult.mock.calls[0][0];
        expect(saved).toMatchObject({
          appName: 'my_eval_app',
          evalSetId: 'local_set',
        });
        expect(
          saved.evalCaseResults.map((r: {eval_id: string}) => r.eval_id),
        ).toEqual(['case_1']);
        expect(fs.existsSync(path.join(agentDir, '.adk'))).toBe(false);
      });

      it('fails when the eval storage has no eval set with the ID', async () => {
        evalSetsManager.getEvalSet.mockResolvedValue(undefined);

        await parse([
          'eval',
          agentDir,
          'missing_set',
          '--eval_storage_uri',
          'gs://eval-bucket',
        ]);

        expect(process.exitCode).toBe(1);
        expect(evalSetResultsManager.saveEvalSetResult).not.toHaveBeenCalled();
      });

      it('fails when the eval managers cannot be created', async () => {
        gcsEvalManagersMock.mockRejectedValueOnce(
          new Error('Unsupported eval storage URI scheme'),
        );

        await parse([
          'eval',
          agentDir,
          'remote_set',
          '--eval_storage_uri',
          'gs://eval-bucket',
        ]);

        expect(process.exitCode).toBe(1);
        expect(evalSetsManager.getEvalSet).not.toHaveBeenCalled();
      });

      it('supports file:// --eval_storage_uri and ADK_EVAL_STORAGE_URI for eval command', async () => {
        const fileStoreDir = path.join(tempDir, 'file-eval-store');
        const fileStoreUri = pathToFileURL(fileStoreDir).href;
        const seededSets = new LocalEvalSetsManager(fileStoreDir);
        fs.mkdirSync(fileStoreDir, {recursive: true});
        seededSets.createEvalSet('my_eval_app', 'file_set');
        seededSets.addEvalCase('my_eval_app', 'file_set', {
          evalId: 'case_1',
          conversation: [
            {
              invocationId: 'inv-1',
              userContent: {role: 'user', parts: [{text: 'ping'}]},
              finalResponse: {role: 'model', parts: [{text: 'pong'}]},
              creationTimestamp: 1,
            },
          ],
        });

        await parse([
          'eval',
          agentDir,
          'file_set:case_1',
          '--eval_storage_uri',
          fileStoreUri,
        ]);

        expect(process.exitCode).toBeUndefined();
        const fileResultsManager = new LocalEvalSetResultsManager(fileStoreDir);
        expect(
          fileResultsManager.listEvalSetResults('my_eval_app'),
        ).toHaveLength(1);
        expect(fs.existsSync(path.join(agentDir, '.adk'))).toBe(false);

        const envStoreDir = path.join(tempDir, 'env-file-eval-store');
        fs.mkdirSync(envStoreDir, {recursive: true});
        const envSeededSets = new LocalEvalSetsManager(envStoreDir);
        envSeededSets.createEvalSet('my_eval_app', 'env_file_set');
        envSeededSets.addEvalCase('my_eval_app', 'env_file_set', {
          evalId: 'case_env',
          conversation: [
            {
              invocationId: 'inv-env',
              userContent: {role: 'user', parts: [{text: 'ping'}]},
              finalResponse: {role: 'model', parts: [{text: 'pong'}]},
              creationTimestamp: 1,
            },
          ],
        });
        vi.stubEnv(ADK_EVAL_STORAGE_URI_ENV, pathToFileURL(envStoreDir).href);

        await parse(['eval', agentDir, 'env_file_set:case_env']);
        expect(process.exitCode).toBeUndefined();
        expect(
          new LocalEvalSetResultsManager(envStoreDir).listEvalSetResults(
            'my_eval_app',
          ),
        ).toHaveLength(1);

        evalSetsManager.getEvalSet.mockResolvedValue({
          evalSetId: 'env_gs_set',
          evalCases: [
            {
              evalId: 'case_gs',
              conversation: [
                {
                  invocationId: 'inv-gs',
                  userContent: {role: 'user', parts: [{text: 'ping'}]},
                  finalResponse: {role: 'model', parts: [{text: 'pong'}]},
                  creationTimestamp: 1,
                },
              ],
            },
          ],
        });
        vi.stubEnv(ADK_EVAL_STORAGE_URI_ENV, 'gs://env-gs-bucket');
        await parse(['eval', agentDir, 'env_gs_set:case_gs']);
        expect(gcsEvalManagersMock).toHaveBeenCalledWith({
          evalStorageUri: undefined,
          agentsDir: tempDir,
        });

        await parse([
          'eval',
          agentDir,
          'file_set:case_1',
          '--eval_storage_uri',
          fileStoreUri,
        ]);
        expect(gcsEvalManagersMock).toHaveBeenCalledTimes(1);
      });

      it('closes the runEvals generator via return when evaluation rejects', async () => {
        evalSetsManager.getEvalSet.mockResolvedValue({
          evalSetId: 'remoteSet',
          evalCases: [],
        });
        const returnSpy = vi.fn(
          async (): Promise<IteratorResult<EvalResult, void>> => ({
            value: undefined,
            done: true,
          }),
        );
        const customGenerator: AsyncGenerator<EvalResult, void, void> = {
          next: async () => {
            throw new Error('eval stream failure');
          },
          return: returnSpy,
          throw: async (error: unknown) => {
            throw error;
          },
          [Symbol.asyncIterator]() {
            return this;
          },
        };
        runEvalsOverride.current = () => customGenerator;

        try {
          await parse([
            'eval',
            agentDir,
            'remoteSet',
            '--eval_storage_uri',
            'gs://eval-bucket',
          ]);
        } finally {
          runEvalsOverride.current = undefined;
        }

        expect(returnSpy).toHaveBeenCalledTimes(1);
        expect(returnSpy).toHaveBeenCalledWith(undefined);
        expect(process.exitCode).toBe(1);
      });
    });
  });

  describe('option: --memory_service_uri agentengine://', () => {
    beforeEach(() => {
      process.exitCode = undefined;
    });

    it('web builds a VertexAiMemoryBankService from the environment', async () => {
      vi.stubEnv('GOOGLE_CLOUD_PROJECT', 'env-project');
      vi.stubEnv('GOOGLE_CLOUD_LOCATION', 'us-central1');

      await parse(['web', '--memory_service_uri', 'agentengine://123']);

      const args = (AdkApiServer as unknown as Mock).mock.calls[0][0];
      expect(args.memoryService).toBeInstanceOf(VertexAiMemoryBankService);
      expect(vertexAiMemoryBankServiceOptions).toHaveBeenCalledWith({
        projectId: 'env-project',
        location: 'us-central1',
        agentEngineId: '123',
      });
    });

    it('run exits non-zero for an empty agent engine ID', async () => {
      await parse([
        'run',
        'agent.ts',
        '--memory_service_uri',
        'agentengine://',
      ]);

      expect(process.exitCode).toBe(1);
      expect(runAgent).not.toHaveBeenCalled();
    });
  });

  describe('--otel_to_cloud parsing', () => {
    it.each([
      ['run', ['run', 'agent.ts'], () => runAgent],
      ['web', ['web'], () => AdkApiServer],
      ['api_server', ['api_server'], () => AdkApiServer],
    ])(
      'passes otelToCloud: false for %s with =false',
      async (_name, args, target) => {
        await parse([...args, '--otel_to_cloud=false']);

        const call = (target() as unknown as Mock).mock.calls[0][0];
        expect(call.otelToCloud).toBe(false);
      },
    );

    it.each([
      ['run', ['run', 'agent.ts'], () => runAgent],
      ['web', ['web'], () => AdkApiServer],
      ['api_server', ['api_server'], () => AdkApiServer],
    ])(
      'passes otelToCloud: true for %s with =true',
      async (_name, args, target) => {
        await parse([...args, '--otel_to_cloud=true']);

        const call = (target() as unknown as Mock).mock.calls[0][0];
        expect(call.otelToCloud).toBe(true);
      },
    );
  });

  describe('failure exit codes', () => {
    beforeEach(() => {
      process.exitCode = undefined;
    });

    it('run reports a log setup failure and does not run the agent', async () => {
      (logToTmpFolder as Mock).mockImplementationOnce(() => {
        throw new Error('EACCES');
      });

      await expect(parse(['run', 'agent.ts'])).resolves.toBeUndefined();

      expect(process.exitCode).toBe(1);
      expect(runAgent).not.toHaveBeenCalled();
    });

    it('create sets exitCode 1 when createAgent fails', async () => {
      (createAgent as Mock).mockRejectedValueOnce(new Error('create failed'));

      await parse(['create', 'my-agent', '--yes']);

      expect(process.exitCode).toBe(1);
    });

    it('deploy cloud_run sets exitCode 1 when the deployment fails', async () => {
      (deployToCloudRun as Mock).mockRejectedValueOnce(
        new Error('deploy failed'),
      );

      await parse(['deploy', 'cloud_run']);

      expect(process.exitCode).toBe(1);
    });

    it.each([['agent_engine'], ['reasoning_engine']])(
      'deploy %s sets exitCode 1 when the deployment fails',
      async (command) => {
        (deployToAgentEngine as Mock).mockRejectedValueOnce(
          new Error('deploy failed'),
        );

        await parse(['deploy', command]);

        expect(process.exitCode).toBe(1);
      },
    );
  });

  describe('command: integration conformance', () => {
    beforeEach(() => {
      process.exitCode = undefined;
    });

    it('awaits runIntegrationTests with the parsed options', async () => {
      await parse([
        'integration',
        'conformance',
        '--agents_dir',
        'agents',
        '--tests_dir',
        'tests',
      ]);

      expect(runIntegrationTests).toHaveBeenCalledWith({
        agentsDir: 'agents',
        testsDir: 'tests',
        forceRunAll: false,
      });
      expect(process.exitCode).toBeUndefined();
    });

    it('sets exitCode 1 when runIntegrationTests rejects', async () => {
      (runIntegrationTests as Mock).mockRejectedValueOnce(
        new Error('conformance failed'),
      );

      await expect(
        parse(['integration', 'conformance']),
      ).resolves.toBeUndefined();

      expect(process.exitCode).toBe(1);
    });
  });

  describe('--bundle help text', () => {
    it('does not claim that bundling minifies', () => {
      const runCommand = program.commands.find((c) => c.name() === 'run');
      const bundleOption = runCommand?.options.find(
        (o) => o.long === '--bundle',
      );

      expect(bundleOption).toBeDefined();
      expect(bundleOption?.description).not.toContain(
        'Bundling also minifies the result.',
      );
      expect(runCommand?.helpInformation()).not.toContain('minifies');
    });
  });

  describe('kebab-case option flags and command aliases', () => {
    describe('command: web with kebab-case flags', () => {
      it('parses --log-level, --allow-origins, --session-service-uri, --a2a-auth-token, and --otel-to-cloud', async () => {
        await parse([
          'web',
          '--log-level',
          'debug',
          '--allow-origins',
          'http://example.com',
          '--session-service-uri',
          'memory://',
          '--memory-service-uri',
          'memory://',
          '--a2a-auth-token',
          'tok-web',
          '--otel-to-cloud',
        ]);

        expect(setupAdkLogger).toHaveBeenCalledWith(LogLevel.DEBUG);
        const args = (AdkApiServer as unknown as Mock).mock.calls[0][0];
        expect(args).toMatchObject({
          allowOrigins: 'http://example.com',
          a2aAuthToken: 'tok-web',
          otelToCloud: true,
        });
        expect(args.sessionService).toBeDefined();
        expect(args.memoryService).toBeInstanceOf(InMemoryMemoryService);
      });

      it('parses kebab-case flags using =value format', async () => {
        await parse([
          'web',
          '--log-level=warn',
          '--allow-origins=http://custom.origin',
          '--session-service-uri=memory://',
          '--a2a-auth-token=tok-web-eq',
          '--otel-to-cloud=false',
        ]);

        expect(setupAdkLogger).toHaveBeenCalledWith(LogLevel.WARN);
        const args = (AdkApiServer as unknown as Mock).mock.calls[0][0];
        expect(args).toMatchObject({
          allowOrigins: 'http://custom.origin',
          a2aAuthToken: 'tok-web-eq',
          otelToCloud: false,
        });
      });
    });

    describe('command: api-server alias and flags', () => {
      it('starts AdkApiServer using api-server alias and parses kebab-case flags', async () => {
        await parse([
          'api-server',
          '--log-level=debug',
          '--allow-origins=http://example.com',
          '--session-service-uri=memory://',
          '--a2a-auth-token=tok-api',
        ]);

        expect(setupAdkLogger).toHaveBeenCalledWith(LogLevel.DEBUG);
        const args = (AdkApiServer as unknown as Mock).mock.calls[0][0];
        expect(args).toMatchObject({
          serveDebugUI: false,
          allowOrigins: 'http://example.com',
          a2aAuthToken: 'tok-api',
        });
        expect(args.sessionService).toBeDefined();
      });

      it('parses kebab-case flags with space on api_server command', async () => {
        await parse([
          'api_server',
          '--log-level',
          'debug',
          '--allow-origins',
          'http://example.org',
          '--a2a-auth-token',
          'tok-api-2',
        ]);

        expect(setupAdkLogger).toHaveBeenCalledWith(LogLevel.DEBUG);
        const args = (AdkApiServer as unknown as Mock).mock.calls[0][0];
        expect(args).toMatchObject({
          serveDebugUI: false,
          allowOrigins: 'http://example.org',
          a2aAuthToken: 'tok-api-2',
        });
      });
    });

    describe('command: create with --api-key', () => {
      it('passes --api-key in both space and equals forms', async () => {
        await parse([
          'create',
          'my-agent-1',
          '--api-key',
          'secret-key-1',
          '--yes',
        ]);
        expect(createAgent).toHaveBeenCalledWith(
          expect.objectContaining({
            agentName: 'my-agent-1',
            apiKey: 'secret-key-1',
          }),
        );

        await parse([
          'create',
          'my-agent-2',
          '--api-key=secret-key-2',
          '--yes',
        ]);
        expect(createAgent).toHaveBeenCalledWith(
          expect.objectContaining({
            agentName: 'my-agent-2',
            apiKey: 'secret-key-2',
          }),
        );
      });
    });

    describe('command: run with kebab-case flags', () => {
      it('passes --save-session and --session-id with space separated values', async () => {
        await parse([
          'run',
          'agent.ts',
          '--save-session',
          '--session-id',
          'sess-space',
          '--log-level',
          'debug',
          '--otel-to-cloud',
        ]);

        expect(logToTmpFolder).toHaveBeenCalledWith({level: LogLevel.DEBUG});
        expect(runAgent).toHaveBeenCalledWith(
          expect.objectContaining({
            saveSession: true,
            sessionId: 'sess-space',
            otelToCloud: true,
          }),
        );
      });

      it('passes --save-session and --session-id with equals separated values', async () => {
        await parse([
          'run',
          'agent.ts',
          '--save-session=true',
          '--session-id=sess-eq',
          '--log-level=warn',
          '--otel-to-cloud=false',
        ]);

        expect(logToTmpFolder).toHaveBeenCalledWith({level: LogLevel.WARN});
        expect(runAgent).toHaveBeenCalledWith(
          expect.objectContaining({
            saveSession: true,
            sessionId: 'sess-eq',
            otelToCloud: false,
          }),
        );
      });
    });

    describe('command: eval with kebab-case flags', () => {
      it('parses --config-file-path and --print-detailed-results', async () => {
        const tempDir = fs.mkdtempSync(
          path.join(os.tmpdir(), 'adk-cli-eval-kebab-'),
        );
        const agentDir = path.join(tempDir, 'my_eval_app');
        fs.mkdirSync(agentDir, {recursive: true});

        const agentFile = path.join(agentDir, 'agent.js');
        fs.writeFileSync(
          agentFile,
          [
            `import {BaseAgent, createEvent} from '@google/adk';`,
            `class EvalAgent extends BaseAgent {`,
            `  constructor() { super({name: 'my_eval_agent'}); }`,
            `  async *runAsyncImpl(ctx) {`,
            `    const text = ctx.userContent?.parts?.[0]?.text ?? '';`,
            `    yield createEvent({invocationId: ctx.invocationId, author: this.name, content: {role: 'model', parts: [{text: 'Echo: ' + text}]}});`,
            `  }`,
            `  async *runLiveImpl(ctx) { yield* this.runAsyncImpl(ctx); }`,
            `}`,
            `export const rootAgent = new EvalAgent();`,
          ].join('\n'),
          'utf-8',
        );

        const evalSetFile = path.join(tempDir, 'kebab_set.evalset.json');
        fs.writeFileSync(
          evalSetFile,
          JSON.stringify([
            {
              name: 'pass_case',
              data: [
                {
                  query: 'ping',
                  expected_tool_use: [],
                  expected_intermediate_agent_responses: [],
                  reference: 'Echo: ping',
                },
              ],
              initial_session: {
                app_name: 'my_eval_app',
                user_id: 'user_1',
                state: {},
              },
            },
          ]),
          'utf-8',
        );

        const configFile = path.join(tempDir, 'config.json');
        fs.writeFileSync(
          configFile,
          JSON.stringify({criteria: {response_match_score: 0.5}}),
          'utf-8',
        );

        const stdoutChunks: string[] = [];
        const stdoutSpy = vi
          .spyOn(process.stdout, 'write')
          .mockImplementation((chunk: string | Uint8Array) => {
            stdoutChunks.push(String(chunk));
            return true;
          });

        try {
          await parse([
            'eval',
            agentDir,
            evalSetFile,
            '--config-file-path',
            configFile,
            '--print-detailed-results',
          ]);

          const output = stdoutChunks.join('');
          expect(output).toContain('Eval Run Summary');
          expect(output).toContain('Tests passed: 1');

          await parse([
            'eval',
            agentDir,
            evalSetFile,
            `--config-file-path=${configFile}`,
            '--print-detailed-results=true',
          ]);
        } finally {
          stdoutSpy.mockRestore();
          fs.rmSync(tempDir, {recursive: true, force: true});
        }
      });
    });

    describe('command: deploy cloud_run and cloud-run alias with kebab-case flags', () => {
      it('supports cloud-run subcommand alias and kebab-case options', async () => {
        await parse([
          'deploy',
          'cloud-run',
          './my-agent-path',
          '--service-name=custom-svc',
          '--app-name=custom-app',
          '--temp-folder=/tmp/custom-temp',
          '--with-cloud-trace',
          '--adk-version=2.0.0',
          '--with-ui',
        ]);

        expect(deployToCloudRun).toHaveBeenCalledWith(
          expect.objectContaining({
            serviceName: 'custom-svc',
            appName: 'custom-app',
            tempFolder: '/tmp/custom-temp',
            otelToCloud: true,
            adkVersion: '2.0.0',
            withUi: true,
          }),
        );
      });

      it('filters recognized kebab-case flags out of extraGcloudArgs and forwards flags after --', async () => {
        await parse([
          'deploy',
          'cloud-run',
          './my-agent-path',
          '--project=my-proj',
          '--region=us-west1',
          '--service-name=my-svc',
          '--app-name=my-app',
          '--a2a-auth-token=tok',
          '--with-cloud-trace',
          '--',
          '--extra-flag=passthrough',
        ]);

        const args = (deployToCloudRun as Mock).mock.calls[0][0];
        expect(args).toMatchObject({
          serviceName: 'my-svc',
          appName: 'my-app',
          a2aAuthToken: 'tok',
          otelToCloud: true,
          extraGcloudArgs: ['--extra-flag=passthrough'],
        });
        expect(args.extraGcloudArgs).not.toContain('--service-name=my-svc');
        expect(args.extraGcloudArgs).not.toContain('--app-name=my-app');
        expect(args.extraGcloudArgs).not.toContain('--a2a-auth-token=tok');
        expect(args.extraGcloudArgs).not.toContain('--with-cloud-trace');
      });

      it('rejects unknown flags before -- on deploy cloud-run', async () => {
        const {error} = await parseWithCapturedErrors([
          'deploy',
          'cloud-run',
          './my-agent-path',
          '--extra-flag=passthrough',
        ]);

        expect(error?.code).toBe('commander.unknownOption');
        expect(error?.exitCode).toBe(1);
        expect(deployToCloudRun).not.toHaveBeenCalled();
      });
    });

    describe('command: deploy agent-engine and reasoning-engine aliases with kebab-case flags', () => {
      it('supports agent-engine alias and kebab-case options in =format', async () => {
        await parse([
          'deploy',
          'agent-engine',
          './my-agent-path',
          '--project=my-proj',
          '--region=us-west1',
          '--display-name=engine-disp',
          '--staging-bucket=my-bucket',
          '--temp-folder=/tmp/engine-temp',
          '--agent-engine-id=engine-456',
          '--min-instances=2',
          '--max-instances=8',
          '--with-ui',
          '--adk-version=1.2.3',
          '--otel-to-cloud=true',
        ]);

        expect(deployToAgentEngine).toHaveBeenCalledWith(
          expect.objectContaining({
            displayName: 'engine-disp',
            stagingBucket: 'my-bucket',
            tempFolder: '/tmp/engine-temp',
            agentEngineId: 'engine-456',
            minInstances: 2,
            maxInstances: 8,
            withUi: true,
            adkVersion: '1.2.3',
            otelToCloud: true,
          }),
        );
      });

      it('supports reasoning-engine alias and kebab-case options in space format', async () => {
        await parse([
          'deploy',
          'reasoning-engine',
          './my-agent-path',
          '--display-name',
          'reasoning-disp',
          '--staging-bucket',
          'reasoning-bucket',
          '--temp-folder',
          '/tmp/reasoning-temp',
          '--agent-engine-id',
          'reasoning-789',
          '--min-instances',
          '3',
          '--max-instances',
          '6',
          '--otel-to-cloud',
        ]);

        expect(deployToAgentEngine).toHaveBeenCalledWith(
          expect.objectContaining({
            displayName: 'reasoning-disp',
            stagingBucket: 'reasoning-bucket',
            tempFolder: '/tmp/reasoning-temp',
            agentEngineId: 'reasoning-789',
            minInstances: 3,
            maxInstances: 6,
            otelToCloud: true,
          }),
        );
      });
    });

    describe('command: integration conformance with kebab-case flags', () => {
      it('passes --agents-dir and --tests-dir in both space and equals formats', async () => {
        await parse([
          'integration',
          'conformance',
          '--agents-dir',
          '/path/to/agents',
          '--tests-dir',
          '/path/to/tests',
        ]);

        expect(runIntegrationTests).toHaveBeenCalledWith(
          expect.objectContaining({
            agentsDir: '/path/to/agents',
            testsDir: '/path/to/tests',
          }),
        );

        await parse([
          'integration',
          'conformance',
          '--agents-dir=/path/to/agents2',
          '--tests-dir=/path/to/tests2',
        ]);

        expect(runIntegrationTests).toHaveBeenCalledWith(
          expect.objectContaining({
            agentsDir: '/path/to/agents2',
            testsDir: '/path/to/tests2',
          }),
        );
      });
    });
  });

  describe('verbose and log level precedence', () => {
    it.each([
      {label: 'web with -v', args: ['web', '-v']},
      {label: 'web with --verbose', args: ['web', '--verbose']},
      {label: 'api_server with -v', args: ['api_server', '-v']},
      {label: 'api_server with --verbose', args: ['api_server', '--verbose']},
      {label: 'api-server with -v', args: ['api-server', '-v']},
    ])('sets LogLevel.DEBUG for $label', async ({args}) => {
      await parse(args);

      expect(setupAdkLogger).toHaveBeenCalledWith(LogLevel.DEBUG);
      expect(AdkApiServer).toHaveBeenCalledWith(
        expect.objectContaining({logLevel: LogLevel.DEBUG}),
      );
    });

    it.each([
      {
        label: 'web with -v before --log_level error',
        args: ['web', '-v', '--log_level', 'error'],
        expected: LogLevel.ERROR,
      },
      {
        label: 'web with --log_level warning before -v',
        args: ['web', '--log_level', 'warning', '-v'],
        expected: LogLevel.WARN,
      },
      {
        label: 'web with --verbose and --log-level=info',
        args: ['web', '--verbose', '--log-level=info'],
        expected: LogLevel.INFO,
      },
      {
        label: 'api_server with -v before --log_level error',
        args: ['api_server', '-v', '--log_level', 'error'],
        expected: LogLevel.ERROR,
      },
      {
        label: 'api_server with --log-level warning before --verbose',
        args: ['api_server', '--log-level', 'warning', '--verbose'],
        expected: LogLevel.WARN,
      },
      {
        label: 'api-server with --verbose and --log_level=info',
        args: ['api-server', '--verbose', '--log_level=info'],
        expected: LogLevel.INFO,
      },
    ])(
      'honours explicit log level over verbose for $label',
      async ({args, expected}) => {
        await parse(args);

        expect(setupAdkLogger).toHaveBeenCalledWith(expected);
        expect(AdkApiServer).toHaveBeenCalledWith(
          expect.objectContaining({logLevel: expected}),
        );
      },
    );

    it.each([
      {label: '-v before agent path', args: ['run', '-v', 'agent.ts']},
      {label: '-v after agent path', args: ['run', 'agent.ts', '-v']},
    ])('sets LogLevel.DEBUG on run when $label', async ({args}) => {
      await parse(args);

      expect(logToTmpFolder).toHaveBeenCalledWith({level: LogLevel.DEBUG});
      expect(runAgent).toHaveBeenCalledWith(
        expect.objectContaining({agentPath: 'agent.ts'}),
      );
    });

    it.each([
      {
        label: '-v precedes --log_level error',
        args: ['run', '-v', '--log_level', 'error', 'agent.ts'],
        expected: LogLevel.ERROR,
      },
      {
        label: '--log-level warning precedes -v',
        args: ['run', '--log-level', 'warning', '-v', 'agent.ts'],
        expected: LogLevel.WARN,
      },
      {
        label: '--verbose accompanies --log_level=info',
        args: ['run', 'agent.ts', '--verbose', '--log_level=info'],
        expected: LogLevel.INFO,
      },
    ])(
      'honours explicit log level over verbose on run when $label',
      async ({args, expected}) => {
        await parse(args);

        expect(logToTmpFolder).toHaveBeenCalledWith({level: expected});
      },
    );

    describe('command: eval log level precedence', () => {
      let tempDir: string;
      let agentDir: string;

      beforeEach(() => {
        tempDir = fs.mkdtempSync(
          path.join(os.tmpdir(), 'adk-cli-eval-loglevel-'),
        );
        agentDir = path.join(tempDir, 'evalApp');
        fs.mkdirSync(agentDir, {recursive: true});
        fs.writeFileSync(
          path.join(agentDir, 'agent.js'),
          [
            `import {BaseAgent, createEvent} from '@google/adk';`,
            `class EvalAgent extends BaseAgent {`,
            `  constructor() { super({name: 'evalAgent'}); }`,
            `  async *runAsyncImpl(ctx) {`,
            `    yield createEvent({invocationId: ctx.invocationId, author: this.name, content: {role: 'model', parts: [{text: 'ok'}]}});`,
            `  }`,
            `  async *runLiveImpl(ctx) { yield* this.runAsyncImpl(ctx); }`,
            `}`,
            `export const rootAgent = new EvalAgent();`,
          ].join('\n'),
          'utf-8',
        );
      });

      afterEach(() => {
        setLogLevel(LogLevel.INFO);
        fs.rmSync(tempDir, {recursive: true, force: true});
      });

      it.each([
        {
          label: '-v alone',
          extraArgs: ['-v'],
          expected: LogLevel.DEBUG,
        },
        {
          label: '--verbose alone',
          extraArgs: ['--verbose'],
          expected: LogLevel.DEBUG,
        },
        {
          label: '-v before --log_level error',
          extraArgs: ['-v', '--log_level', 'error'],
          expected: LogLevel.ERROR,
        },
        {
          label: '--log-level warning before --verbose',
          extraArgs: ['--log-level', 'warning', '--verbose'],
          expected: LogLevel.WARN,
        },
        {
          label: '--verbose with --log_level=info',
          extraArgs: ['--verbose', '--log_level=info'],
          expected: LogLevel.INFO,
        },
      ])(
        'sets core log level to $expected on eval with $label',
        async ({extraArgs, expected}) => {
          const setLogLevelSpy = vi.spyOn(logger, 'setLogLevel');
          const stdoutSpy = vi
            .spyOn(process.stdout, 'write')
            .mockImplementation(() => true);
          try {
            await parse(['eval', agentDir, ...extraArgs]);

            expect(process.exitCode).toBeUndefined();
            expect(setLogLevelSpy).toHaveBeenCalledWith(expected);
          } finally {
            stdoutSpy.mockRestore();
            setLogLevelSpy.mockRestore();
          }
        },
      );
    });

    it.each([
      {
        label: 'deploy cloud_run with -v',
        args: ['deploy', 'cloud_run', '-v'],
        target: () => deployToCloudRun,
      },
      {
        label: 'deploy cloud-run with --verbose',
        args: ['deploy', 'cloud-run', '--verbose'],
        target: () => deployToCloudRun,
      },
      {
        label: 'deploy agent_engine with -v',
        args: ['deploy', 'agent_engine', '-v'],
        target: () => deployToAgentEngine,
      },
      {
        label: 'deploy agent-engine with --verbose',
        args: ['deploy', 'agent-engine', '--verbose'],
        target: () => deployToAgentEngine,
      },
      {
        label: 'deploy reasoning_engine with -v',
        args: ['deploy', 'reasoning_engine', '-v'],
        target: () => deployToAgentEngine,
      },
      {
        label: 'deploy reasoning-engine with --verbose',
        args: ['deploy', 'reasoning-engine', '--verbose'],
        target: () => deployToAgentEngine,
      },
      {
        label: 'deploy gke with -v',
        args: ['deploy', 'gke', '-v'],
        target: () => deployToGke,
      },
    ])('forwards debug logLevel for $label', async ({args, target}) => {
      await parse(args);

      expect(target()).toHaveBeenCalledWith(
        expect.objectContaining({logLevel: 'debug'}),
      );
    });

    it.each([
      {
        label: 'deploy cloud_run with -v before --log_level error',
        args: ['deploy', 'cloud_run', '-v', '--log_level', 'error'],
        target: () => deployToCloudRun,
        expected: 'error',
      },
      {
        label: 'deploy cloud-run with --log-level warning before --verbose',
        args: ['deploy', 'cloud-run', '--log-level', 'warning', '--verbose'],
        target: () => deployToCloudRun,
        expected: 'warning',
      },
      {
        label: 'deploy agent_engine with -v before --log_level error',
        args: ['deploy', 'agent_engine', '-v', '--log_level', 'error'],
        target: () => deployToAgentEngine,
        expected: 'error',
      },
      {
        label: 'deploy agent-engine with --log-level info before -v',
        args: ['deploy', 'agent-engine', '--log-level', 'info', '-v'],
        target: () => deployToAgentEngine,
        expected: 'info',
      },
      {
        label: 'deploy reasoning_engine with --verbose and --log_level=warning',
        args: [
          'deploy',
          'reasoning_engine',
          '--verbose',
          '--log_level=warning',
        ],
        target: () => deployToAgentEngine,
        expected: 'warning',
      },
      {
        label: 'deploy gke with -v before --log_level error',
        args: ['deploy', 'gke', '-v', '--log_level', 'error'],
        target: () => deployToGke,
        expected: 'error',
      },
      {
        label: 'deploy gke with --log-level warning before --verbose',
        args: ['deploy', 'gke', '--log-level', 'warning', '--verbose'],
        target: () => deployToGke,
        expected: 'warning',
      },
    ])(
      'honours explicit log level over verbose for $label',
      async ({args, target, expected}) => {
        await parse(args);

        expect(target()).toHaveBeenCalledWith(
          expect.objectContaining({logLevel: expected}),
        );
      },
    );

    it.each([
      {
        label: 'space-separated short flags -v and -p 8080',
        args: [
          'deploy',
          'cloud_run',
          './my-agent-path',
          '--project=my-proj',
          '--region=us-west1',
          '-v',
          '-p',
          '8080',
          '--',
          '--extra-flag=passthrough',
        ],
        expected: {
          port: 8080,
          logLevel: 'debug',
          extraGcloudArgs: ['--extra-flag=passthrough'],
        },
      },
      {
        label: 'attached short flag -p8080 with -v',
        args: [
          'deploy',
          'cloud_run',
          './my-agent-path',
          '--project=my-proj',
          '--region=us-west1',
          '-v',
          '-p8080',
          '--',
          '--extra-flag=passthrough',
        ],
        expected: {
          port: 8080,
          logLevel: 'debug',
          extraGcloudArgs: ['--extra-flag=passthrough'],
        },
      },
      {
        label: 'combined attached short flags -vp8080',
        args: [
          'deploy',
          'cloud_run',
          './my-agent-path',
          '--project=my-proj',
          '--region=us-west1',
          '-vp8080',
          '--',
          '--extra-flag=passthrough',
        ],
        expected: {
          port: 8080,
          logLevel: 'debug',
          extraGcloudArgs: ['--extra-flag=passthrough'],
        },
      },
      {
        label: 'combined space-separated short flags -vp 8080',
        args: [
          'deploy',
          'cloud_run',
          './my-agent-path',
          '--project',
          'my-proj',
          '--region',
          'us-west1',
          '-vp',
          '8080',
          '--',
          '--extra-flag=passthrough',
        ],
        expected: {
          port: 8080,
          logLevel: 'debug',
          extraGcloudArgs: ['--extra-flag=passthrough'],
        },
      },
      {
        label: 'space-separated -v and --log_level error after agent path',
        args: [
          'deploy',
          'cloud_run',
          './my-agent-path',
          '-v',
          '--log_level',
          'error',
          '--',
          '--extra-flag=passthrough',
        ],
        expected: {
          port: 8000,
          logLevel: 'error',
          extraGcloudArgs: ['--extra-flag=passthrough'],
        },
      },
    ])(
      'excludes recognized options from deploy cloud_run extraGcloudArgs for $label',
      async ({args, expected}) => {
        await parse(args);

        const deployOptions = vi.mocked(deployToCloudRun).mock.calls[0]?.[0];
        expect(deployOptions).toMatchObject(expected);
      },
    );
  });

  describe('combined service URI options on server commands', () => {
    it.each(['web', 'api_server'])(
      'passes session, artifact, and memory services to AdkApiServer on %s when service URIs are set',
      async (subcommand) => {
        vi.stubEnv('GOOGLE_CLOUD_PROJECT', 'test-project');
        vi.stubEnv('GOOGLE_CLOUD_LOCATION', 'us-central1');

        await parse([
          subcommand,
          './my-agents-dir',
          '--session_service_uri',
          'sqlite:///:memory:',
          '--artifact_service_uri',
          'gs://my-bucket',
          '--memory_service_uri',
          'rag://my-corpus',
        ]);

        const serverOptions = vi.mocked(AdkApiServer).mock.calls[0]?.[0];
        expect(serverOptions?.sessionService).toBeInstanceOf(
          SqliteSessionService,
        );
        expect(serverOptions?.artifactService).toBeInstanceOf(
          GcsArtifactService,
        );
        expect(serverOptions?.memoryService).toBeInstanceOf(
          VertexAiRagMemoryService,
        );
      },
    );
  });

  describe('command option and handler parameter alignment', () => {
    const getOptionAttributes = (cmd: Command | undefined): string[] =>
      (cmd?.options.map((opt) => opt.attributeName()) ?? []).sort();

    it('registers no duplicate option flags or attribute names on any CLI command', () => {
      const inspectCommand = (cmd: Command) => {
        const attributeNames = cmd.options.map((opt) => opt.attributeName());
        expect(new Set(attributeNames).size).toBe(attributeNames.length);

        const longFlags = cmd.options
          .map((opt) => opt.long)
          .filter((flag): flag is string => Boolean(flag));
        expect(new Set(longFlags).size).toBe(longFlags.length);

        const shortFlags = cmd.options
          .map((opt) => opt.short)
          .filter((flag): flag is string => Boolean(flag));
        expect(new Set(shortFlags).size).toBe(shortFlags.length);

        const allFlags = [...shortFlags, ...longFlags];
        expect(new Set(allFlags).size).toBe(allFlags.length);

        cmd.commands.forEach(inspectCommand);
      };

      inspectCommand(program);

      const deployCmd = program.commands.find((c) => c.name() === 'deploy');
      const cloudRunCmd = deployCmd?.commands.find(
        (c) => c.name() === 'cloud_run',
      );
      expect(cloudRunCmd).toBeDefined();
      const cloudRunAttributes = getOptionAttributes(cloudRunCmd);
      expect(cloudRunAttributes).not.toContain('eval_storage_uri');
      expect(cloudRunAttributes).not.toContain('reload');
      expect(cloudRunAttributes).not.toContain('reload_agents');
    });

    it('aligns registered options and forwarded parameters for create', async () => {
      const createCmd = program.commands.find((c) => c.name() === 'create');
      expect(getOptionAttributes(createCmd)).toEqual([
        'api_key',
        'language',
        'model',
        'project',
        'region',
        'yes',
      ]);

      await parse([
        'create',
        'aligned-agent',
        '--yes',
        '--model',
        'gemini-flash-latest',
        '--api_key',
        'key-align',
        '--project',
        'proj-align',
        '--region',
        'us-east1',
        '--language',
        'js',
      ]);

      expect(vi.mocked(createAgent)).toHaveBeenCalledWith({
        agentName: 'aligned-agent',
        forceYes: true,
        model: 'gemini-flash-latest',
        apiKey: 'key-align',
        project: 'proj-align',
        region: 'us-east1',
        language: 'js',
      });
    });

    it('aligns registered options and forwarded parameters for run', async () => {
      const runCmd = program.commands.find((c) => c.name() === 'run');
      expect(getOptionAttributes(runCmd)).toEqual([
        'artifact_service_uri',
        'bundle',
        'compile',
        'file_type',
        'log_level',
        'memory_service_uri',
        'otel_to_cloud',
        'reload_agents',
        'replay',
        'resume',
        'save_session',
        'session_id',
        'session_service_uri',
        'verbose',
      ]);

      await parse([
        'run',
        'agent.ts',
        '--save_session',
        '--session_id',
        'sess-align',
        '--replay',
        'replay-align.json',
        '--resume',
        'resume-align.json',
        '--verbose',
        '--log_level',
        'warn',
        '--session_service_uri',
        'sqlite:///:memory:',
        '--artifact_service_uri',
        'gs://align-artifacts',
        '--memory_service_uri',
        'rag://projects/proj-align/locations/us-central1/ragCorpora/corpus-align',
        '--otel_to_cloud',
        '--compile=false',
        '--bundle=false',
        '--file_type',
        'cjs',
        '--reload_agents',
      ]);

      expect(logToTmpFolder).toHaveBeenCalledWith({level: LogLevel.WARN});
      expect(vi.mocked(runAgent)).toHaveBeenCalledWith({
        agentPath: 'agent.ts',
        inputFile: 'replay-align.json',
        savedSessionFile: 'resume-align.json',
        saveSession: true,
        sessionId: 'sess-align',
        sessionService: expect.any(SqliteSessionService),
        artifactService: expect.any(GcsArtifactService),
        memoryService: expect.any(VertexAiRagMemoryService),
        otelToCloud: true,
        agentFileLoadOptions: {
          compile: false,
          bundle: false,
          minify: false,
          moduleType: 'cjs',
        },
        reloadAgents: true,
      });
    });

    it('aligns registered options and forwarded parameters for eval', async () => {
      const evalCmd = program.commands.find((c) => c.name() === 'eval');
      expect(getOptionAttributes(evalCmd)).toEqual([
        'bundle',
        'compile',
        'config_file_path',
        'eval_storage_uri',
        'file_type',
        'log_level',
        'print_detailed_results',
        'verbose',
      ]);

      const tempDir = fs.mkdtempSync(
        path.join(os.tmpdir(), 'adk-cli-eval-align-'),
      );
      const agentDir = path.join(tempDir, 'evalApp');
      fs.mkdirSync(agentDir, {recursive: true});
      fs.writeFileSync(
        path.join(agentDir, 'agent.js'),
        [
          `import {BaseAgent, createEvent} from '@google/adk';`,
          `class EvalAgent extends BaseAgent {`,
          `  constructor() { super({name: 'evalAgent'}); }`,
          `  async *runAsyncImpl(ctx) {`,
          `    yield createEvent({invocationId: ctx.invocationId, author: this.name, content: {role: 'model', parts: [{text: 'pong'}]}});`,
          `  }`,
          `  async *runLiveImpl(ctx) { yield* this.runAsyncImpl(ctx); }`,
          `}`,
          `export const rootAgent = new EvalAgent();`,
        ].join('\n'),
        'utf-8',
      );
      const configFile = path.join(tempDir, 'eval-config.json');
      fs.writeFileSync(configFile, JSON.stringify({criteria: {}}), 'utf-8');

      const evalSetsManager = {
        getEvalSet: vi.fn().mockResolvedValue({
          evalSetId: 'remoteSet',
          evalCases: [
            {
              evalId: 'case1',
              conversation: [
                {
                  invocationId: 'inv-1',
                  userContent: {role: 'user', parts: [{text: 'ping'}]},
                  finalResponse: {role: 'model', parts: [{text: 'pong'}]},
                  creationTimestamp: 1,
                },
              ],
            },
          ],
        }),
        createEvalSet: vi.fn(),
        listEvalSets: vi.fn(),
        getEvalCase: vi.fn(),
        addEvalCase: vi.fn(),
        updateEvalCase: vi.fn(),
        deleteEvalCase: vi.fn(),
      };
      const evalSetResultsManager = {
        saveEvalSetResult: vi.fn(),
        getEvalSetResult: vi.fn(),
        listEvalSetResults: vi.fn(),
      };
      createEvalManagersOverride.current = async () => ({
        evalSetsManager,
        evalSetResultsManager,
      });

      const setLogLevelSpy = vi.spyOn(logger, 'setLogLevel');
      const stdoutSpy = vi
        .spyOn(process.stdout, 'write')
        .mockImplementation(() => true);

      try {
        await parse([
          'eval',
          agentDir,
          'remoteSet:case1',
          '--config_file_path',
          configFile,
          '--print_detailed_results',
          '--eval_storage_uri',
          'gs://eval-align-bucket',
          '--verbose',
          '--log_level',
          'warning',
          '--compile=false',
          '--bundle=false',
          '--file_type',
          'cjs',
        ]);

        expect(process.exitCode).toBeUndefined();
        expect(agentFileCalls).toHaveBeenCalledWith(
          path.join(agentDir, 'agent.js'),
          {
            compile: false,
            bundle: false,
            minify: false,
            moduleType: 'cjs',
          },
        );
        expect(getEvaluationCriteriaOrDefaultCalls).toHaveBeenCalledWith(
          configFile,
        );
        expect(createEvalManagersCalls).toHaveBeenCalledWith({
          evalStorageUri: 'gs://eval-align-bucket',
          agentsDir: tempDir,
        });
        expect(setLogLevelSpy).toHaveBeenCalledWith(LogLevel.WARN);
        expect(runEvalsCalls).toHaveBeenCalledWith(
          expect.objectContaining({remoteSet: expect.any(Array)}),
          expect.anything(),
          undefined,
          expect.any(Array),
          true,
        );
      } finally {
        setLogLevel(LogLevel.INFO);
        stdoutSpy.mockRestore();
        setLogLevelSpy.mockRestore();
        fs.rmSync(tempDir, {recursive: true, force: true});
      }
    });

    it('aligns registered options and forwarded parameters for web', async () => {
      const webCmd = program.commands.find((c) => c.name() === 'web');
      expect(getOptionAttributes(webCmd)).toEqual([
        'a2a',
        'a2a_auth_token',
        'allow_origins',
        'allowed_file_uri_prefixes',
        'allowed_hosts',
        'artifact_service_uri',
        'auth_token',
        'bundle',
        'compile',
        'eval_storage_uri',
        'extra_plugins',
        'file_type',
        'host',
        'log_level',
        'logo_image_url',
        'logo_text',
        'memory_service_uri',
        'otel_to_cloud',
        'port',
        'reload_agents',
        'session_service_uri',
        'url_prefix',
        'verbose',
      ]);

      const evalSetsManager = {
        getEvalSet: vi.fn(),
        createEvalSet: vi.fn(),
        listEvalSets: vi.fn(),
        getEvalCase: vi.fn(),
        addEvalCase: vi.fn(),
        updateEvalCase: vi.fn(),
        deleteEvalCase: vi.fn(),
      };
      const evalSetResultsManager = {
        saveEvalSetResult: vi.fn(),
        getEvalSetResult: vi.fn(),
        listEvalSetResults: vi.fn(),
      };
      createEvalManagersOverride.current = async () => ({
        evalSetsManager,
        evalSetResultsManager,
      });

      await parse([
        'web',
        './agents-web',
        '--host',
        '0.0.0.0',
        '--port',
        '9001',
        '--allow_origins',
        'https://web.example.com',
        '--allowed_file_uri_prefixes',
        'gs://web-bucket/public/',
        '--allowed_hosts',
        'proxy.example.com',
        '--verbose',
        '--log_level',
        'warn',
        '--session_service_uri',
        'sqlite:///:memory:',
        '--artifact_service_uri',
        'gs://web-artifacts',
        '--memory_service_uri',
        'rag://projects/proj-web/locations/us-central1/ragCorpora/corpus-web',
        '--eval_storage_uri',
        'gs://web-evals',
        '--otel_to_cloud',
        '--extra_plugins',
        '@google/adk#LoggingPlugin',
        '--compile=false',
        '--bundle=false',
        '--file_type',
        'cjs',
        '--a2a',
        '--a2a_auth_token',
        'web-token',
        '--auth_token',
        'web-auth-token',
        '--reload_agents',
        '--logo_text',
        'ACME',
        '--logo_image_url',
        'https://example.com/logo.png',
        '--url_prefix',
        '/adk',
      ]);

      expect(setupAdkLogger).toHaveBeenCalledWith(LogLevel.WARN);
      expect(createEvalManagersCalls).toHaveBeenCalledWith({
        evalStorageUri: 'gs://web-evals',
        agentsDir: path.resolve('agents-web'),
      });
      expect(vi.mocked(AdkApiServer)).toHaveBeenCalledWith({
        logLevel: LogLevel.WARN,
        agentsDir: path.resolve('agents-web'),
        host: '0.0.0.0',
        port: 9001,
        serveDebugUI: true,
        allowOrigins: 'https://web.example.com',
        allowedHosts: ['proxy.example.com'],
        fileUriPolicy: expect.any(Function),
        sessionService: expect.any(SqliteSessionService),
        artifactService: expect.any(GcsArtifactService),
        memoryService: expect.any(VertexAiRagMemoryService),
        evalSetsManager,
        evalSetResultsManager,
        otelToCloud: true,
        agentFileLoadOptions: {
          compile: false,
          bundle: false,
          minify: false,
          moduleType: 'cjs',
        },
        a2a: true,
        a2aAuthToken: 'web-token',
        authToken: 'web-auth-token',
        reloadAgents: true,
        extraPlugins: ['@google/adk#LoggingPlugin'],
        logoText: 'ACME',
        logoImageUrl: 'https://example.com/logo.png',
        urlPrefix: '/adk',
      });
    });

    it('aligns registered options and forwarded parameters for api_server', async () => {
      const apiServerCmd = program.commands.find(
        (c) => c.name() === 'api_server',
      );
      expect(getOptionAttributes(apiServerCmd)).toEqual([
        'a2a',
        'a2a_auth_token',
        'allow_origins',
        'allowed_file_uri_prefixes',
        'allowed_hosts',
        'artifact_service_uri',
        'auth_token',
        'bundle',
        'compile',
        'enable_dev_routes',
        'eval_storage_uri',
        'extra_plugins',
        'file_type',
        'host',
        'log_level',
        'memory_service_uri',
        'otel_to_cloud',
        'port',
        'reload_agents',
        'session_service_uri',
        'url_prefix',
        'verbose',
      ]);

      const evalSetsManager = {
        getEvalSet: vi.fn(),
        createEvalSet: vi.fn(),
        listEvalSets: vi.fn(),
        getEvalCase: vi.fn(),
        addEvalCase: vi.fn(),
        updateEvalCase: vi.fn(),
        deleteEvalCase: vi.fn(),
      };
      const evalSetResultsManager = {
        saveEvalSetResult: vi.fn(),
        getEvalSetResult: vi.fn(),
        listEvalSetResults: vi.fn(),
      };
      createEvalManagersOverride.current = async () => ({
        evalSetsManager,
        evalSetResultsManager,
      });

      await parse([
        'api_server',
        './agents-api',
        '--host',
        '0.0.0.0',
        '--port',
        '9002',
        '--allow_origins',
        'https://api.example.com',
        '--allowed_file_uri_prefixes',
        'gs://api-bucket/public/',
        '--allowed_hosts',
        'gateway.example.com',
        '--verbose',
        '--log_level',
        'error',
        '--session_service_uri',
        'sqlite:///:memory:',
        '--artifact_service_uri',
        'gs://api-artifacts',
        '--memory_service_uri',
        'rag://projects/proj-api/locations/us-central1/ragCorpora/corpus-api',
        '--eval_storage_uri',
        'gs://api-evals',
        '--otel_to_cloud',
        '--extra_plugins',
        '@google/adk#LoggingPlugin',
        '--compile=false',
        '--bundle=false',
        '--file_type',
        'cjs',
        '--a2a',
        '--a2a_auth_token',
        'api-token',
        '--auth_token',
        'api-auth-token',
        '--enable_dev_routes',
        '--reload_agents',
        '--url_prefix',
        '/api-adk',
      ]);

      expect(setupAdkLogger).toHaveBeenCalledWith(LogLevel.ERROR);
      expect(createEvalManagersCalls).toHaveBeenCalledWith({
        evalStorageUri: 'gs://api-evals',
        agentsDir: path.resolve('agents-api'),
      });
      expect(vi.mocked(AdkApiServer)).toHaveBeenCalledWith({
        logLevel: LogLevel.ERROR,
        agentsDir: path.resolve('agents-api'),
        host: '0.0.0.0',
        port: 9002,
        serveDebugUI: false,
        allowOrigins: 'https://api.example.com',
        allowedHosts: ['gateway.example.com'],
        fileUriPolicy: expect.any(Function),
        sessionService: expect.any(SqliteSessionService),
        artifactService: expect.any(GcsArtifactService),
        memoryService: expect.any(VertexAiRagMemoryService),
        evalSetsManager,
        evalSetResultsManager,
        otelToCloud: true,
        agentFileLoadOptions: {
          compile: false,
          bundle: false,
          minify: false,
          moduleType: 'cjs',
        },
        a2a: true,
        a2aAuthToken: 'api-token',
        authToken: 'api-auth-token',
        enableDevRoutes: true,
        reloadAgents: true,
        extraPlugins: ['@google/adk#LoggingPlugin'],
        urlPrefix: '/api-adk',
      });
    });

    it('parses kebab-case auth, url-prefix, and dev-route flags without consuming positional agents_dir', async () => {
      await parse([
        'api_server',
        '--enable-dev-routes',
        '--auth-token=kebab-api-token',
        '--url-prefix',
        '/api-prefix',
        './my-api-agents',
      ]);

      expect(vi.mocked(AdkApiServer)).toHaveBeenCalledWith(
        expect.objectContaining({
          agentsDir: path.resolve('my-api-agents'),
          serveDebugUI: false,
          authToken: 'kebab-api-token',
          enableDevRoutes: true,
          urlPrefix: '/api-prefix',
        }),
      );

      vi.mocked(AdkApiServer).mockClear();

      await parse([
        'web',
        '--auth-token',
        'kebab-web-token',
        '--url-prefix',
        '/web-prefix',
        './my-web-agents',
      ]);

      expect(vi.mocked(AdkApiServer)).toHaveBeenCalledWith(
        expect.objectContaining({
          agentsDir: path.resolve('my-web-agents'),
          serveDebugUI: true,
          authToken: 'kebab-web-token',
          urlPrefix: '/web-prefix',
        }),
      );
    });

    it.each(['web', 'api_server'])(
      'forwards trimmed --allowed-file-uri-prefixes policy and omits fileUriPolicy when unset for %s',
      async (commandName) => {
        await parse([
          commandName,
          '--allowed-file-uri-prefixes',
          ' gs://bucket-a/public/ , https://files.example.com/shared/ ',
          './agents',
        ]);

        const firstCallOpts = vi.mocked(AdkApiServer).mock
          .calls[0]?.[0] as ServerOptions;
        expect(firstCallOpts.fileUriPolicy).toBeTypeOf('function');
        expect(
          firstCallOpts.fileUriPolicy?.('gs://bucket-a/public/doc.pdf'),
        ).toBe(true);
        expect(
          firstCallOpts.fileUriPolicy?.(
            'https://files.example.com/shared/img.png',
          ),
        ).toBe(true);
        expect(
          firstCallOpts.fileUriPolicy?.('gs://bucket-a/private/doc.pdf'),
        ).toBe(false);

        vi.mocked(AdkApiServer).mockClear();
        vi.stubEnv(
          ALLOWED_FILE_URI_PREFIXES_ENV_VAR,
          'gs://env-bucket/public/',
        );

        await parse([commandName, './agents']);

        const secondCallOpts = vi.mocked(AdkApiServer).mock
          .calls[0]?.[0] as ServerOptions;
        expect(Object.hasOwn(secondCallOpts, 'fileUriPolicy')).toBe(false);
      },
    );

    it.each([
      ['web', 'empty string', ''],
      ['web', 'whitespace only', '   '],
      ['web', 'trailing comma', 'gs://bucket-a/public/,'],
      ['web', 'double comma', 'gs://bucket-a/public/,,gs://bucket-b/public/'],
      ['web', 'dangerous scheme', 'file:///etc/passwd'],
      ['api_server', 'empty string', ''],
      ['api_server', 'whitespace only', '   '],
      ['api_server', 'trailing comma', 'gs://bucket-a/public/,'],
      [
        'api_server',
        'double comma',
        'gs://bucket-a/public/,,gs://bucket-b/public/',
      ],
      ['api_server', 'dangerous scheme', 'file:///etc/passwd'],
    ])(
      'exits with code 1 when %s receives invalid --allowed_file_uri_prefixes (%s)',
      async (commandName, _label, invalidValue) => {
        const errorSpy = vi
          .spyOn(AdkLogger.prototype, 'error')
          .mockImplementation(() => {});
        const exitSpy = vi.spyOn(process, 'exit').mockImplementation(() => {
          throw new Error('process.exit called');
        });
        try {
          await expect(
            parse([
              commandName,
              '--allowed_file_uri_prefixes',
              invalidValue,
              './agents',
            ]),
          ).rejects.toThrow('process.exit called');

          expect(exitSpy).toHaveBeenCalledWith(1);
          expect(AdkApiServer).not.toHaveBeenCalled();
          expect(errorSpy).toHaveBeenCalled();
        } finally {
          exitSpy.mockRestore();
          errorSpy.mockRestore();
        }
      },
    );

    it('aligns registered options and forwarded parameters for deploy cloud_run', async () => {
      const deployCmd = program.commands.find((c) => c.name() === 'deploy');
      const cloudRunCmd = deployCmd?.commands.find(
        (c) => c.name() === 'cloud_run',
      );
      expect(getOptionAttributes(cloudRunCmd)).toEqual([
        'a2a',
        'a2a_auth_token',
        'adk_version',
        'allow_origins',
        'app_name',
        'artifact_service_uri',
        'auth_token',
        'auth_token_secret',
        'bundle',
        'compile',
        'file_type',
        'log_level',
        'memory_service_uri',
        'otel_to_cloud',
        'port',
        'project',
        'region',
        'service_name',
        'session_service_uri',
        'temp_folder',
        'verbose',
        'with_cloud_trace',
        'with_ui',
      ]);

      await parse([
        'deploy',
        'cloud_run',
        './cloud-run-agent',
        '--port',
        '8081',
        '--project',
        'cr-project',
        '--region',
        'us-west1',
        '--service_name',
        'cr-service',
        '--app_name',
        'cr-app',
        '--temp_folder',
        '/tmp/cr-stage',
        '--adk_version',
        '2.4.0',
        '--with_ui',
        '--allow_origins',
        'https://cloudrun.example.com',
        '--verbose',
        '--log_level',
        'warn',
        '--session_service_uri',
        'memory://',
        '--artifact_service_uri',
        'gs://cr-artifacts',
        '--memory_service_uri',
        'rag://cr-corpus',
        '--with_cloud_trace',
        '--compile=false',
        '--bundle=false',
        '--file_type',
        'cjs',
        '--a2a',
        '--a2a_auth_token',
        'cr-token',
        '--auth_token',
        'cr-api-token',
        '--auth_token_secret',
        'cr-secret:1',
      ]);

      expect(vi.mocked(deployToCloudRun)).toHaveBeenCalledWith({
        agentPath: path.resolve('cloud-run-agent'),
        project: 'cr-project',
        region: 'us-west1',
        serviceName: 'cr-service',
        appName: 'cr-app',
        tempFolder: '/tmp/cr-stage',
        port: 8081,
        withUi: true,
        logLevel: 'warn',
        adkVersion: '2.4.0',
        allowOrigins: 'https://cloudrun.example.com',
        sessionServiceUri: 'memory://',
        artifactServiceUri: 'gs://cr-artifacts',
        memoryServiceUri: 'rag://cr-corpus',
        otelToCloud: true,
        agentFileLoadOptions: {
          compile: false,
          bundle: false,
          minify: true,
          moduleType: 'cjs',
        },
        a2a: true,
        a2aAuthToken: 'cr-token',
        authToken: 'cr-api-token',
        authTokenSecret: 'cr-secret:1',
        extraGcloudArgs: [],
      });
    });

    it('aligns registered options and forwarded parameters for deploy agent_engine', async () => {
      const deployCmd = program.commands.find((c) => c.name() === 'deploy');
      const agentEngineCmd = deployCmd?.commands.find(
        (c) => c.name() === 'agent_engine',
      );
      const reasoningEngineCmd = deployCmd?.commands.find(
        (c) => c.name() === 'reasoning_engine',
      );
      const expectedOptions = [
        'a2a',
        'adk_version',
        'agent_engine_config_file',
        'agent_engine_id',
        'allow_origins',
        'artifact_service_uri',
        'bundle',
        'compile',
        'description',
        'display_name',
        'file_type',
        'log_level',
        'max_instances',
        'memory_service_uri',
        'min_instances',
        'otel_to_cloud',
        'project',
        'region',
        'repository',
        'session_service_uri',
        'staging_bucket',
        'temp_folder',
        'verbose',
        'with_ui',
      ];
      expect(getOptionAttributes(agentEngineCmd)).toEqual(expectedOptions);
      expect(getOptionAttributes(reasoningEngineCmd)).toEqual(expectedOptions);

      await parse([
        'deploy',
        'agent_engine',
        './engine-agent',
        '--project',
        'ae-project',
        '--region',
        'us-central1',
        '--display_name',
        'ae-display',
        '--description',
        'ae-description',
        '--repository',
        'ae-repo',
        '--staging_bucket',
        'ae-bucket',
        '--temp_folder',
        '/tmp/ae-stage',
        '--adk_version',
        '2.4.0',
        '--with_ui',
        '--allow_origins',
        'https://engine.example.com',
        '--verbose',
        '--log_level',
        'warn',
        '--session_service_uri',
        'memory://',
        '--artifact_service_uri',
        'gs://ae-artifacts',
        '--memory_service_uri',
        'rag://ae-corpus',
        '--otel_to_cloud',
        '--compile=false',
        '--bundle=false',
        '--file_type',
        'cjs',
        '--a2a',
        '--agent_engine_id',
        '98765',
        '--agent_engine_config_file',
        './agent_engine_config.json',
        '--min_instances',
        '2',
        '--max_instances',
        '6',
      ]);

      expect(vi.mocked(deployToAgentEngine)).toHaveBeenCalledWith({
        agentPath: path.resolve('engine-agent'),
        project: 'ae-project',
        region: 'us-central1',
        displayName: 'ae-display',
        description: 'ae-description',
        repository: 'ae-repo',
        stagingBucket: 'ae-bucket',
        tempFolder: '/tmp/ae-stage',
        port: 8080,
        withUi: true,
        logLevel: 'warn',
        adkVersion: '2.4.0',
        allowOrigins: 'https://engine.example.com',
        sessionServiceUri: 'memory://',
        artifactServiceUri: 'gs://ae-artifacts',
        memoryServiceUri: 'rag://ae-corpus',
        otelToCloud: true,
        agentFileLoadOptions: {
          compile: false,
          bundle: false,
          minify: true,
          moduleType: 'cjs',
        },
        a2a: true,
        agentEngineId: '98765',
        agentEngineConfigFile: './agent_engine_config.json',
        minInstances: 2,
        maxInstances: 6,
      });
    });

    it('aligns registered options and forwarded parameters for deploy gke', async () => {
      const deployCmd = program.commands.find((c) => c.name() === 'deploy');
      const gkeCmd = deployCmd?.commands.find((c) => c.name() === 'gke');
      expect(getOptionAttributes(gkeCmd)).toEqual([
        'a2a',
        'a2a_auth_token',
        'adk_version',
        'allow_origins',
        'app_name',
        'artifact_service_uri',
        'auth_token',
        'auth_token_secret_name',
        'bundle',
        'cluster_name',
        'compile',
        'file_type',
        'log_level',
        'memory_service_uri',
        'otel_to_cloud',
        'port',
        'project',
        'region',
        'service_name',
        'service_type',
        'session_service_uri',
        'temp_folder',
        'trace_to_cloud',
        'verbose',
        'with_ui',
      ]);

      await parse([
        'deploy',
        'gke',
        './gke-agent',
        '--port',
        '8082',
        '--project',
        'gke-project',
        '--region',
        'us-east4',
        '--cluster_name',
        'gke-cluster',
        '--service_name',
        'gke-service',
        '--service_type',
        'LoadBalancer',
        '--app_name',
        'gke-app',
        '--temp_folder',
        '/tmp/gke-stage',
        '--adk_version',
        '2.4.0',
        '--with_ui',
        '--allow_origins',
        'https://gke.example.com',
        '--verbose',
        '--log_level',
        'warn',
        '--session_service_uri',
        'memory://',
        '--artifact_service_uri',
        'gs://gke-artifacts',
        '--memory_service_uri',
        'rag://gke-corpus',
        '--trace_to_cloud',
        '--compile=false',
        '--bundle=false',
        '--file_type',
        'cjs',
        '--a2a',
        '--a2a_auth_token',
        'gke-a2a-token',
        '--auth_token',
        'gke-api-token',
        '--auth_token_secret_name',
        'gke-existing-secret',
      ]);

      expect(vi.mocked(deployToGke)).toHaveBeenCalledWith({
        agentPath: path.resolve('gke-agent'),
        project: 'gke-project',
        region: 'us-east4',
        clusterName: 'gke-cluster',
        serviceName: 'gke-service',
        serviceType: 'LoadBalancer',
        appName: 'gke-app',
        tempFolder: '/tmp/gke-stage',
        port: 8082,
        withUi: true,
        logLevel: 'warn',
        adkVersion: '2.4.0',
        allowOrigins: 'https://gke.example.com',
        sessionServiceUri: 'memory://',
        artifactServiceUri: 'gs://gke-artifacts',
        memoryServiceUri: 'rag://gke-corpus',
        otelToCloud: true,
        agentFileLoadOptions: {
          compile: false,
          bundle: false,
          minify: true,
          moduleType: 'cjs',
        },
        a2a: true,
        a2aAuthToken: 'gke-a2a-token',
        authToken: 'gke-api-token',
        authTokenSecretName: 'gke-existing-secret',
      });
    });

    it('keeps evalCasesByEvalSetId null-prototype when an eval set has evalSetId __proto__', async () => {
      const tempDir = fs.mkdtempSync(
        path.join(os.tmpdir(), 'adk-cli-eval-proto-'),
      );
      const agentDir = path.join(tempDir, 'evalApp');
      fs.mkdirSync(agentDir, {recursive: true});
      fs.writeFileSync(
        path.join(agentDir, 'agent.js'),
        [
          `import {BaseAgent, createEvent} from '@google/adk';`,
          `class EvalAgent extends BaseAgent {`,
          `  constructor() { super({name: 'evalAgent'}); }`,
          `  async *runAsyncImpl(ctx) {`,
          `    yield createEvent({invocationId: ctx.invocationId, author: this.name, content: {role: 'model', parts: [{text: 'pong'}]}});`,
          `  }`,
          `  async *runLiveImpl(ctx) { yield* this.runAsyncImpl(ctx); }`,
          `}`,
          `export const rootAgent = new EvalAgent();`,
        ].join('\n'),
        'utf-8',
      );

      const evalSetsManager = {
        getEvalSet: vi.fn().mockResolvedValue({
          evalSetId: '__proto__',
          evalCases: [
            {
              evalId: 'case1',
              conversation: [
                {
                  invocationId: 'inv-1',
                  userContent: {role: 'user', parts: [{text: 'ping'}]},
                  finalResponse: {role: 'model', parts: [{text: 'pong'}]},
                  creationTimestamp: 1,
                },
              ],
            },
          ],
        }),
        createEvalSet: vi.fn(),
        listEvalSets: vi.fn(),
        getEvalCase: vi.fn(),
        addEvalCase: vi.fn(),
        updateEvalCase: vi.fn(),
        deleteEvalCase: vi.fn(),
      };
      const evalSetResultsManager = {
        saveEvalSetResult: vi.fn(),
        getEvalSetResult: vi.fn(),
        listEvalSetResults: vi.fn(),
      };
      createEvalManagersOverride.current = async () => ({
        evalSetsManager,
        evalSetResultsManager,
      });

      const stdoutSpy = vi
        .spyOn(process.stdout, 'write')
        .mockImplementation(() => true);

      try {
        await parse([
          'eval',
          agentDir,
          'protoSet',
          '--eval_storage_uri',
          'gs://eval-proto-bucket',
        ]);

        expect(process.exitCode).toBeUndefined();
        expect(runEvalsCalls).toHaveBeenCalledTimes(1);
        const passedMap = runEvalsCalls.mock.calls[0]?.[0];
        expect(Object.getPrototypeOf(passedMap)).toBeNull();
        expect(Object.hasOwn(passedMap, '__proto__')).toBe(true);
      } finally {
        stdoutSpy.mockRestore();
        fs.rmSync(tempDir, {recursive: true, force: true});
      }
    });

    it('aligns registered options for eval_set create and add_eval_case', () => {
      const evalSetCmd = program.commands.find((c) => c.name() === 'eval_set');
      expect(evalSetCmd?.aliases()).toContain('eval-set');

      const createCmd = evalSetCmd?.commands.find((c) => c.name() === 'create');
      expect(getOptionAttributes(createCmd)).toEqual([
        'eval_storage_uri',
        'log_level',
        'verbose',
      ]);

      const addCaseCmd = evalSetCmd?.commands.find(
        (c) => c.name() === 'add_eval_case',
      );
      expect(addCaseCmd?.aliases()).toContain('add-eval-case');
      expect(getOptionAttributes(addCaseCmd)).toEqual([
        'eval_storage_uri',
        'log_level',
        'scenarios_file',
        'session_input_file',
        'verbose',
      ]);
    });
  });

  describe('command: eval_set', () => {
    let tempDir: string;
    let agentDir: string;
    let stdoutChunks: string[];
    let stdoutSpy: ReturnType<typeof vi.spyOn>;

    function writeJsonFixture(filename: string, payload: unknown): string {
      const filePath = path.join(tempDir, filename);
      fs.writeFileSync(filePath, JSON.stringify(payload), 'utf-8');
      return filePath;
    }

    function readStoredEvalSet(evalSetId: string, baseDir = tempDir) {
      return new LocalEvalSetsManager(baseDir).getEvalSet('testApp', evalSetId);
    }

    beforeEach(() => {
      tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'adk-cli-eval-set-'));
      agentDir = path.join(tempDir, 'testApp');
      fs.mkdirSync(agentDir, {recursive: true});
      stdoutChunks = [];
      stdoutSpy = vi
        .spyOn(process.stdout, 'write')
        .mockImplementation((chunk: string | Uint8Array) => {
          stdoutChunks.push(
            typeof chunk === 'string'
              ? chunk
              : Buffer.from(chunk).toString('utf-8'),
          );
          return true;
        });
      vi.stubEnv('ADK_EVAL_STORAGE_URI', undefined);
    });

    afterEach(() => {
      stdoutSpy.mockRestore();
      vi.unstubAllEnvs();
      fs.rmSync(tempDir, {recursive: true, force: true});
    });

    it('creates an empty eval set file via eval_set create and eval-set alias', async () => {
      await parse(['eval_set', 'create', agentDir, 'testEvalSet']);
      expect(process.exitCode).toBeUndefined();

      const evalSetFile = path.join(agentDir, 'testEvalSet.evalset.json');
      expect(fs.existsSync(evalSetFile)).toBe(true);
      const parsed = readStoredEvalSet('testEvalSet');
      expect(parsed?.evalSetId).toBe('testEvalSet');
      expect(parsed?.evalCases).toEqual([]);
      expect(stdoutChunks.join('')).toContain(
        "Eval set 'testEvalSet' created for app 'testApp'.",
      );

      await parse(['eval-set', 'create', agentDir, 'aliasEvalSet']);
      expect(process.exitCode).toBeUndefined();
      expect(
        fs.existsSync(path.join(agentDir, 'aliasEvalSet.evalset.json')),
      ).toBe(true);
    });

    it('forwards --eval_storage_uri from eval_set create to getEvalSetsManager', async () => {
      const gcsEvalSetsManager = {
        getEvalSet: vi.fn(),
        createEvalSet: vi.fn().mockResolvedValue({
          evalSetId: 'remoteSet',
          evalCases: [],
        }),
        listEvalSets: vi.fn(),
        getEvalCase: vi.fn(),
        addEvalCase: vi.fn(),
        updateEvalCase: vi.fn(),
        deleteEvalCase: vi.fn(),
      };
      getEvalSetsManagerOverride.current = vi
        .fn()
        .mockResolvedValueOnce(gcsEvalSetsManager);

      await parse([
        'eval_set',
        'create',
        agentDir,
        'remoteSet',
        '--eval_storage_uri',
        'gs://cli-eval-bucket',
      ]);

      expect(process.exitCode).toBeUndefined();
      expect(getEvalSetsManagerCalls).toHaveBeenCalledWith({
        evalStorageUri: 'gs://cli-eval-bucket',
        agentsDir: tempDir,
      });
      expect(gcsEvalSetsManager.createEvalSet).toHaveBeenCalledWith(
        'testApp',
        'remoteSet',
      );
    });

    it('sets exitCode 1 when agent_module_file_path is missing, is a file, or eval set already exists', async () => {
      await parse([
        'eval_set',
        'create',
        path.join(tempDir, 'missingDir'),
        'testEvalSet',
      ]);
      expect(process.exitCode).toBe(1);

      process.exitCode = undefined;
      const filePath = path.join(tempDir, 'notADir.ts');
      fs.writeFileSync(filePath, 'export const x = 1;', 'utf-8');
      await parse(['eval_set', 'create', filePath, 'testEvalSet']);
      expect(process.exitCode).toBe(1);

      process.exitCode = undefined;
      await parse(['eval_set', 'create', agentDir, 'dupEvalSet']);
      expect(process.exitCode).toBeUndefined();

      await parse(['eval_set', 'create', agentDir, 'dupEvalSet']);
      expect(process.exitCode).toBe(1);
    });

    it('adds a scenario-based eval case with sessionInput via add_eval_case and kebab-case flags', async () => {
      const scenariosFile = writeJsonFixture('scenarios.json', {
        scenarios: [{starting_prompt: 'hello', conversation_plan: 'world'}],
      });
      const sessionFile = writeJsonFixture('session.json', {
        app_name: 'testApp',
        user_id: 'testUser',
        state: {locale: 'en-US'},
      });

      await parse(['eval_set', 'create', agentDir, 'scenarioSet']);
      await parse([
        'eval-set',
        'add-eval-case',
        agentDir,
        'scenarioSet',
        '--scenarios-file',
        scenariosFile,
        '--session-input-file',
        sessionFile,
      ]);

      expect(process.exitCode).toBeUndefined();
      const rawJson = fs.readFileSync(
        path.join(agentDir, 'scenarioSet.evalset.json'),
        'utf-8',
      );
      expect(rawJson).not.toContain('"conversation"');
      const evalSetData = readStoredEvalSet('scenarioSet');
      expect(evalSetData?.evalCases).toHaveLength(1);
      const evalCase = evalSetData?.evalCases[0];
      expect(evalCase?.evalId).toBe('0a1a5048');
      expect('conversation' in (evalCase ?? {})).toBe(false);
      expect(evalCase?.conversationScenario).toEqual({
        startingPrompt: 'hello',
        conversationPlan: 'world',
      });
      expect(evalCase?.sessionInput).toEqual({
        appName: 'testApp',
        userId: 'testUser',
        state: {locale: 'en-US'},
      });
    });

    it('skips adding duplicate scenario eval cases when invoked twice', async () => {
      const scenariosFile = writeJsonFixture('scenariosDup.json', {
        scenarios: [{startingPrompt: 'hello', conversationPlan: 'world'}],
      });
      const sessionFile = writeJsonFixture('sessionDup.json', {
        appName: 'testApp',
        userId: 'testUser',
        state: {},
      });

      await parse(['eval_set', 'create', agentDir, 'dupCaseSet']);
      await parse([
        'eval_set',
        'add_eval_case',
        agentDir,
        'dupCaseSet',
        '--scenarios_file',
        scenariosFile,
        '--session_input_file',
        sessionFile,
      ]);
      const firstRead = readStoredEvalSet('dupCaseSet');

      await parse([
        'eval_set',
        'add_eval_case',
        agentDir,
        'dupCaseSet',
        '--scenarios_file',
        scenariosFile,
        '--session_input_file',
        sessionFile,
      ]);
      const secondRead = readStoredEvalSet('dupCaseSet');

      expect(firstRead?.evalCases).toHaveLength(1);
      expect(secondRead?.evalCases).toHaveLength(1);
      expect(stdoutChunks.join('')).toContain('skipped adding.');
    });

    it('requires --session_input_file both via Commander and direct addEvalCase call', async () => {
      const scenariosFile = writeJsonFixture('scenariosNoSession.json', {
        scenarios: [{startingPrompt: 'hello', conversationPlan: 'world'}],
      });

      const {stderr, error} = await parseWithCapturedErrors([
        'eval_set',
        'add_eval_case',
        agentDir,
        'missingSessionSet',
        '--scenarios_file',
        scenariosFile,
      ]);
      expect(error).toBeInstanceOf(CommanderError);
      expect(stderr).toContain('--session-input-file');

      await expect(
        addEvalCase({
          agentModuleFilePath: agentDir,
          evalSetId: 'missingSessionSet',
          scenariosFile,
        }),
      ).rejects.toThrow(
        new InputValidationError('--session_input_file is required.'),
      );
    });

    it('loads ADK_EVAL_STORAGE_URI from agent .env for create and add_eval_case', async () => {
      const storageDir = path.join(tempDir, 'env-storage');
      const otherCwd = path.join(tempDir, 'unrelated-cwd');
      fs.mkdirSync(otherCwd, {recursive: true});
      fs.writeFileSync(
        path.join(agentDir, '.env'),
        `ADK_EVAL_STORAGE_URI=${pathToFileURL(storageDir).href}\n`,
        'utf-8',
      );

      const scenariosFile = writeJsonFixture('envScenarios.json', {
        scenarios: [{startingPrompt: 'hello', conversationPlan: 'world'}],
      });
      const sessionFile = writeJsonFixture('envSession.json', {
        appName: 'testApp',
        userId: 'testUser',
        state: {},
      });

      const originalCwd = process.cwd();
      try {
        process.chdir(otherCwd);
        await parse(['eval_set', 'create', agentDir, 'envEvalSet']);
        expect(process.exitCode).toBeUndefined();

        await parse([
          'eval_set',
          'add_eval_case',
          agentDir,
          'envEvalSet',
          '--scenarios_file',
          scenariosFile,
          '--session_input_file',
          sessionFile,
        ]);
        expect(process.exitCode).toBeUndefined();
      } finally {
        process.chdir(originalCwd);
      }

      const storedSetPath = path.join(
        storageDir,
        'testApp',
        'envEvalSet.evalset.json',
      );
      expect(fs.existsSync(storedSetPath)).toBe(true);
      expect(
        fs.existsSync(path.join(agentDir, 'envEvalSet.evalset.json')),
      ).toBe(false);
      expect(
        readStoredEvalSet('envEvalSet', storageDir)?.evalCases,
      ).toHaveLength(1);
    });

    it('validates evalSetId existence and format even when scenariosFile has no scenarios', async () => {
      const emptyScenariosFile = writeJsonFixture('emptyScenarios.json', {
        scenarios: [],
      });
      const sessionFile = writeJsonFixture('emptySession.json', {
        appName: 'testApp',
        userId: 'testUser',
        state: {},
      });

      await expect(
        addEvalCase({
          agentModuleFilePath: agentDir,
          evalSetId: 'nonexistentSet',
          scenariosFile: emptyScenariosFile,
          sessionInputFile: sessionFile,
        }),
      ).rejects.toThrow(NotFoundError);

      await expect(
        addEvalCase({
          agentModuleFilePath: agentDir,
          evalSetId: 'bad-eval-set',
          scenariosFile: emptyScenariosFile,
          sessionInputFile: sessionFile,
        }),
      ).rejects.toThrow(InputValidationError);

      await parse([
        'eval_set',
        'add_eval_case',
        agentDir,
        'nonexistentSet',
        '--scenarios_file',
        emptyScenariosFile,
        '--session_input_file',
        sessionFile,
      ]);
      expect(process.exitCode).toBe(1);
    });

    it('rejects empty or whitespace-only paths in createEvalSet and addEvalCase instead of resolving cwd', async () => {
      const workDir = path.join(tempDir, 'empty-path-cwd');
      fs.mkdirSync(workDir, {recursive: true});
      const scenariosFile = writeJsonFixture('emptyPathScenarios.json', {
        scenarios: [],
      });
      const sessionFile = writeJsonFixture('emptyPathSession.json', {
        appName: 'testApp',
        userId: 'testUser',
        state: {},
      });

      const originalCwd = process.cwd();
      process.chdir(workDir);
      try {
        await expect(
          createEvalSet({agentModuleFilePath: '', evalSetId: 'cwdSet'}),
        ).rejects.toThrow(InputValidationError);
        await expect(
          createEvalSet({agentModuleFilePath: '   ', evalSetId: 'cwdSet'}),
        ).rejects.toThrow(InputValidationError);

        await parse(['eval_set', 'create', '', 'cwdSet']);
        expect(process.exitCode).toBe(1);
        expect(fs.existsSync(path.join(workDir, 'cwdSet.evalset.json'))).toBe(
          false,
        );
        expect(
          fs.existsSync(
            path.join(tempDir, 'empty-path-cwd', 'cwdSet.evalset.json'),
          ),
        ).toBe(false);

        await expect(
          addEvalCase({
            agentModuleFilePath: '',
            evalSetId: 'cwdSet',
            scenariosFile,
            sessionInputFile: sessionFile,
          }),
        ).rejects.toThrow(InputValidationError);
        await expect(
          addEvalCase({
            agentModuleFilePath: agentDir,
            evalSetId: 'cwdSet',
            scenariosFile: '   ',
            sessionInputFile: sessionFile,
          }),
        ).rejects.toThrow(InputValidationError);
      } finally {
        process.chdir(originalCwd);
      }
    });

    it('computes cross-CLI canonical ASCII-escaped scenario evalIds', async () => {
      const scenariosFile = writeJsonFixture('canonicalScenarios.json', {
        scenarios: [
          {
            startingPrompt: 'I need help with my order.',
            conversationPlan: 'Ask for order status.',
          },
          {
            startingPrompt: 'caf\u00e9 \u{1f600} \u007f \u0080 \u2028 \u2029',
            conversationPlan: 'line1\nline2\t"q"\\b\x08\x0c\r\x00\x1f',
          },
        ],
      });
      const sessionFile = writeJsonFixture('canonicalSession.json', {
        appName: 'testApp',
        userId: 'testUser',
        state: {},
      });

      await createEvalSet({
        agentModuleFilePath: agentDir,
        evalSetId: 'canonicalSet',
      });
      await addEvalCase({
        agentModuleFilePath: agentDir,
        evalSetId: 'canonicalSet',
        scenariosFile,
        sessionInputFile: sessionFile,
      });

      const evalSetData = readStoredEvalSet('canonicalSet');
      expect(evalSetData?.evalCases.map((c) => c.evalId)).toEqual([
        '92ec0f26',
        'cac2cf03',
      ]);
    });

    it('validates local scenarios and session JSON before calling getEvalSetsManager or creating storage dirs', async () => {
      const nonExistentStoreDir = path.join(tempDir, 'uncreated-eval-store');
      const storeUri = pathToFileURL(nonExistentStoreDir).href;

      const validScenariosFile = writeJsonFixture('validScenarios.json', {
        scenarios: [],
      });
      const badSessionFile = path.join(tempDir, 'badSession.json');
      fs.writeFileSync(badSessionFile, '{not-valid-json', 'utf-8');

      await expect(
        addEvalCase({
          agentModuleFilePath: agentDir,
          evalSetId: 'anySet',
          scenariosFile: validScenariosFile,
          sessionInputFile: badSessionFile,
          evalStorageUri: storeUri,
        }),
      ).rejects.toThrow(InputValidationError);
      expect(getEvalSetsManagerCalls).not.toHaveBeenCalled();
      expect(fs.existsSync(nonExistentStoreDir)).toBe(false);

      const validSessionFile = writeJsonFixture('validSession.json', {
        appName: 'testApp',
        userId: 'testUser',
        state: {},
      });
      const badScenariosFile = path.join(tempDir, 'badScenarios.json');
      fs.writeFileSync(badScenariosFile, '{not-valid-json', 'utf-8');

      await expect(
        addEvalCase({
          agentModuleFilePath: agentDir,
          evalSetId: 'anySet',
          scenariosFile: badScenariosFile,
          sessionInputFile: validSessionFile,
          evalStorageUri: storeUri,
        }),
      ).rejects.toThrow(InputValidationError);
      expect(getEvalSetsManagerCalls).not.toHaveBeenCalled();
      expect(fs.existsSync(nonExistentStoreDir)).toBe(false);
    });
  });

  describe('custom ServiceRegistry wiring across CLI commands', () => {
    afterEach(() => {
      Reflect.deleteProperty(
        globalThis,
        Symbol.for('google.adk.globalServiceRegistry'),
      );
    });

    it('routes web, api_server, and run through custom ServiceRegistry schemes', async () => {
      const customSession = new InMemorySessionService();
      const customArtifact = new InMemoryArtifactService();
      const customMemory = new InMemoryMemoryService();
      const sessionSpy = vi.fn(() => customSession);
      const artifactSpy = vi.fn(() => customArtifact);
      const memorySpy = vi.fn(() => customMemory);

      const registry = getServiceRegistry();
      registry.registerSessionService('custom-cli-sess', sessionSpy);
      registry.registerArtifactService('custom-cli-art', artifactSpy);
      registry.registerMemoryService('custom-cli-mem', memorySpy);

      await parse([
        'web',
        './agents-dir',
        '--session_service_uri',
        'custom-cli-sess://host/db',
        '--artifact_service_uri',
        'custom-cli-art://bucket',
        '--memory_service_uri',
        'custom-cli-mem://corpus',
      ]);

      expect(sessionSpy).toHaveBeenCalledWith('custom-cli-sess://host/db', {
        agentsDir: path.resolve('./agents-dir'),
      });
      expect(artifactSpy).toHaveBeenCalledWith('custom-cli-art://bucket', {
        agentsDir: path.resolve('./agents-dir'),
      });
      expect(memorySpy).toHaveBeenCalledWith('custom-cli-mem://corpus', {
        agentsDir: path.resolve('./agents-dir'),
      });
      const webServerArgs = vi.mocked(AdkApiServer).mock.calls[0]?.[0];
      expect(webServerArgs?.sessionService).toBe(customSession);
      expect(webServerArgs?.artifactService).toBe(customArtifact);
      expect(webServerArgs?.memoryService).toBe(customMemory);

      sessionSpy.mockClear();
      artifactSpy.mockClear();
      memorySpy.mockClear();

      await parse([
        'api_server',
        './api-agents-dir',
        '--session_service_uri',
        'custom-cli-sess://host/db2',
        '--artifact_service_uri',
        'custom-cli-art://bucket2',
        '--memory_service_uri',
        'custom-cli-mem://corpus2',
      ]);

      const apiServerArgs = vi.mocked(AdkApiServer).mock.calls[1]?.[0];
      expect(apiServerArgs?.sessionService).toBe(customSession);
      expect(apiServerArgs?.artifactService).toBe(customArtifact);
      expect(apiServerArgs?.memoryService).toBe(customMemory);

      sessionSpy.mockClear();
      artifactSpy.mockClear();
      memorySpy.mockClear();

      await parse([
        'run',
        'agents/myAgent.ts',
        '--session_service_uri',
        'custom-cli-sess://host/run',
        '--artifact_service_uri',
        'custom-cli-art://run',
        '--memory_service_uri',
        'custom-cli-mem://run',
      ]);

      expect(vi.mocked(runAgent)).toHaveBeenCalledWith(
        expect.objectContaining({
          sessionService: customSession,
          artifactService: customArtifact,
          memoryService: customMemory,
        }),
      );
    });

    it('surfaces InputValidationError for malformed gs:// artifact_service_uri on run', async () => {
      const errorSpy = vi
        .spyOn(AdkLogger.prototype, 'error')
        .mockImplementation(() => {});

      try {
        process.exitCode = undefined;
        await parse([
          'run',
          'agents/myAgent.ts',
          '--artifact_service_uri',
          'gs://my bucket',
        ]);

        expect(process.exitCode).toBe(1);
        expect(errorSpy).toHaveBeenCalledWith(
          'Error running agent:',
          expect.stringContaining('GCS bucket name'),
        );
      } finally {
        process.exitCode = undefined;
        errorSpy.mockRestore();
      }
    });
  });
});

describe('usage errors', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  const runWithUsageError = async (args: string[]) => {
    const program = createProgram();
    let stderr = '';
    // A subcommand inherits neither of these once it exists: exitOverride()
    // is a per-command property, and configureOutput() replaces the shared
    // object instead of mutating it. Without the second call the subcommand
    // writes to the real stderr and calls the real process.exit(), which kills
    // the worker.
    const capture = (command: Command) => {
      command.configureOutput({
        writeErr: (str) => {
          stderr += str;
        },
      });
      command.exitOverride();
    };
    capture(program);
    const captureSubcommands = (cmd: Command) => {
      for (const sub of cmd.commands) {
        capture(sub);
        captureSubcommands(sub);
      }
    };
    captureSubcommands(program);

    let error: CommanderError | undefined;
    try {
      await program.parseAsync(['node', 'cli_entrypoint.js', ...args]);
    } catch (e: unknown) {
      // Rethrow anything an action handler raised, so a real failure is
      // reported as itself instead of as a usage error.
      if (!(e instanceof CommanderError)) {
        throw e;
      }
      error = e;
    }
    return {stderr, error};
  };

  it('prints the full run help after a missing agent path', async () => {
    const {stderr} = await runWithUsageError(['run']);

    expect(stderr).toContain("error: missing required argument 'agent'");
    expect(stderr).toContain('Usage: ADK CLI run [options] <agent>');
    expect(stderr).toContain('Agent file path (.js or .ts)');
    expect(stderr).toContain('--save_session [boolean]');
  });

  it('keeps the exit code and the error code of a missing agent path', async () => {
    const {error} = await runWithUsageError(['run']);

    expect(error?.exitCode).toBe(1);
    expect(error?.code).toBe('commander.missingArgument');
  });

  it('does not run the agent when the agent path is missing', async () => {
    await runWithUsageError(['run']);

    expect(runAgent).not.toHaveBeenCalled();
  });

  it('prints no help when the run succeeds', async () => {
    const {stderr, error} = await runWithUsageError(['run', 'agent.ts']);

    expect(error).toBeUndefined();
    expect(stderr).not.toContain('Usage:');
    expect(runAgent).toHaveBeenCalled();
  });

  it('prints the full run help after an unknown option', async () => {
    const {stderr} = await runWithUsageError([
      'run',
      'agent.ts',
      '--definitely-not-an-option',
    ]);

    expect(stderr).toContain('unknown option');
    expect(stderr).toContain('Usage: ADK CLI run');
  });

  it('rejects an invalid --mode value on conformance test', async () => {
    const tempDir = fs.mkdtempSync(
      path.join(os.tmpdir(), 'adk-conformance-invalid-mode-'),
    );
    try {
      const {stderr, error} = await runWithUsageError([
        'conformance',
        'test',
        tempDir,
        '--mode',
        'fast',
      ]);

      expect(error?.exitCode).toBe(1);
      expect(stderr).toContain("Invalid conformance test mode 'fast'");
      expect(conformanceTestCalls).not.toHaveBeenCalled();
    } finally {
      fs.rmSync(tempDir, {recursive: true, force: true});
    }
  });

  it('rejects an invalid --streaming-mode value on conformance test', async () => {
    const tempDir = fs.mkdtempSync(
      path.join(os.tmpdir(), 'adk-conformance-invalid-stream-'),
    );
    try {
      const {stderr, error} = await runWithUsageError([
        'conformance',
        'test',
        tempDir,
        '--streaming-mode',
        'eventstream',
      ]);

      expect(error?.exitCode).toBe(1);
      expect(stderr).toContain("Unknown streaming mode 'eventstream'");
      expect(conformanceTestCalls).not.toHaveBeenCalled();
    } finally {
      fs.rmSync(tempDir, {recursive: true, force: true});
    }
  });

  it('rejects missing streaming mode argument on conformance record', async () => {
    const {stderr, error} = await runWithUsageError(['conformance', 'record']);

    expect(error?.exitCode).toBe(1);
    expect(error?.code).toBe('commander.missingArgument');
    expect(stderr).toContain(
      "missing required argument 'paths_and_streaming_mode'",
    );
    expect(conformanceRecordCalls).not.toHaveBeenCalled();
  });

  it.each([
    ['web --allow_unauthenticated_api', ['web', '--allow_unauthenticated_api']],
    ['web --allow-unauthenticated-api', ['web', '--allow-unauthenticated-api']],
    [
      'api_server --allow_unauthenticated_api',
      ['api_server', '--allow_unauthenticated_api'],
    ],
    [
      'api_server --allow-unauthenticated-api',
      ['api_server', '--allow-unauthenticated-api'],
    ],
    [
      'deploy cloud_run --allow_unauthenticated_api',
      ['deploy', 'cloud_run', '--allow_unauthenticated_api'],
    ],
    [
      'deploy cloud_run --allow-unauthenticated-api',
      ['deploy', 'cloud_run', '--allow-unauthenticated-api'],
    ],
    [
      'deploy gke --allow_unauthenticated_api',
      ['deploy', 'gke', '--allow_unauthenticated_api'],
    ],
    [
      'deploy gke --allow-unauthenticated-api',
      ['deploy', 'gke', '--allow-unauthenticated-api'],
    ],
  ])('rejects removed flag on %s', async (_label, args) => {
    const {stderr, error} = await runWithUsageError(args);

    expect(error?.exitCode).toBe(1);
    expect(error?.code).toBe('commander.unknownOption');
    expect(stderr).toContain('unknown option');
  });

  it('redacts unknown-option values containing quotes or newlines in stderr', async () => {
    const {stderr, error} = await runWithUsageError([
      'web',
      "--unknown-flag=raw'secret\nMORE=1",
    ]);

    expect(error?.code).toBe('commander.unknownOption');
    expect(stderr).toContain("error: unknown option '--unknown-flag=<value>'");
    expect(stderr).not.toContain('secret');
    expect(stderr).not.toContain('MORE=1');
  });
});

describe('command: conformance', () => {
  let program: ReturnType<typeof createProgram>;
  let tempDir: string;
  let originalExitCode: typeof process.exitCode;

  beforeEach(() => {
    vi.clearAllMocks();
    conformanceRecordOverride.current = async () => {};
    conformanceTestOverride.current = async () => {};
    originalExitCode = process.exitCode;
    process.exitCode = undefined;
    program = createProgram();
    program.exitOverride();
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'adk-cli-conformance-'));
  });

  afterEach(() => {
    process.exitCode = originalExitCode;
    fs.rmSync(tempDir, {recursive: true, force: true});
    vi.restoreAllMocks();
  });

  const parse = async (args: string[]) => {
    await program.parseAsync(['node', 'cli_entrypoint.js', ...args]);
  };

  it('defaults conformance record paths to ./tests when no path is given', async () => {
    const originalCwd = process.cwd();
    try {
      process.chdir(tempDir);
      await parse(['conformance', 'record', 'sse']);

      expect(process.exitCode).toBeUndefined();
      expect(conformanceRecordCalls).toHaveBeenCalledWith({
        paths: [path.join(fs.realpathSync(tempDir), 'tests')],
        streamingMode: StreamingMode.SSE,
      });
    } finally {
      process.chdir(originalCwd);
    }
  });

  it.each([
    {input: 'none', expected: StreamingMode.NONE},
    {input: 'sse', expected: StreamingMode.SSE},
    {input: 'BIDI', expected: StreamingMode.BIDI},
    {input: 'NoNe', expected: StreamingMode.NONE},
  ])(
    'parses conformance record streaming mode $input case-insensitively to $expected',
    async ({input, expected}) => {
      const casesDir = path.join(tempDir, 'cases');
      fs.mkdirSync(casesDir);

      await parse(['conformance', 'record', casesDir, input]);

      expect(process.exitCode).toBeUndefined();
      expect(conformanceRecordCalls).toHaveBeenCalledWith({
        paths: [path.resolve(casesDir)],
        streamingMode: expected,
      });
    },
  );

  it('forwards multiple directories to runConformanceRecord', async () => {
    const dirOne = path.join(tempDir, 'suiteOne');
    const dirTwo = path.join(tempDir, 'suiteTwo');
    fs.mkdirSync(dirOne);
    fs.mkdirSync(dirTwo);

    await parse(['conformance', 'record', dirOne, dirTwo, 'none']);

    expect(process.exitCode).toBeUndefined();
    expect(conformanceRecordCalls).toHaveBeenCalledWith({
      paths: [path.resolve(dirOne), path.resolve(dirTwo)],
      streamingMode: StreamingMode.NONE,
    });
  });

  it('rejects invalid streaming mode, missing directory, and regular files on conformance record', async () => {
    const errorSpy = vi
      .spyOn(AdkLogger.prototype, 'error')
      .mockImplementation(() => {});
    const casesDir = path.join(tempDir, 'cases');
    const regularFile = path.join(tempDir, 'notADir.yaml');
    fs.mkdirSync(casesDir);
    fs.writeFileSync(regularFile, 'name: sample\n');

    process.exitCode = undefined;
    await parse(['conformance', 'record', casesDir, 'invalidMode']);
    expect(process.exitCode).toBe(1);

    process.exitCode = undefined;
    await parse([
      'conformance',
      'record',
      path.join(tempDir, 'missing'),
      'sse',
    ]);
    expect(process.exitCode).toBe(1);

    process.exitCode = undefined;
    await parse(['conformance', 'record', regularFile, 'sse']);
    expect(process.exitCode).toBe(1);

    expect(conformanceRecordCalls).not.toHaveBeenCalled();
    expect(errorSpy).toHaveBeenCalledTimes(3);
  });

  it('aligns registered options and documented defaults on conformance test', async () => {
    const conformanceCmd = program.commands.find(
      (c) => c.name() === 'conformance',
    );
    const testCmd = conformanceCmd?.commands.find((c) => c.name() === 'test');
    expect(
      (testCmd?.options.map((opt) => opt.attributeName()) ?? []).sort(),
    ).toEqual(['generate_report', 'mode', 'report_dir', 'streaming_mode']);
    expect(testCmd?.options.map((opt) => opt.flags)).toEqual([
      '--mode <mode>',
      '--generate-report, --generate_report',
      '--report-dir, --report_dir <string>',
      '--streaming-mode, --streaming_mode <string>',
    ]);

    const originalCwd = process.cwd();
    try {
      process.chdir(tempDir);
      await parse(['conformance', 'test']);

      expect(process.exitCode).toBeUndefined();
      expect(conformanceTestCalls).toHaveBeenCalledWith({
        testPaths: [path.join(fs.realpathSync(tempDir), 'tests')],
        mode: 'replay',
        generateReport: false,
        reportDir: undefined,
        streamingMode: undefined,
      });
    } finally {
      process.chdir(originalCwd);
    }
  });

  it('forwards mode, report options, streaming mode, and multiple directories to runConformanceTest', async () => {
    const firstDir = path.join(tempDir, 'casesOne');
    const secondDir = path.join(tempDir, 'casesTwo');
    const reportDir = path.join(tempDir, 'reports');
    fs.mkdirSync(firstDir);
    fs.mkdirSync(secondDir);

    await parse([
      'conformance',
      'test',
      firstDir,
      secondDir,
      '--mode',
      'REPLAY',
      '--generate_report',
      '--report_dir',
      reportDir,
      '--streaming-mode',
      'sse',
    ]);

    expect(process.exitCode).toBeUndefined();
    expect(conformanceTestCalls).toHaveBeenCalledWith({
      testPaths: [path.resolve(firstDir), path.resolve(secondDir)],
      mode: 'replay',
      generateReport: true,
      reportDir: path.resolve(reportDir),
      streamingMode: StreamingMode.SSE,
    });

    conformanceTestCalls.mockClear();
    await parse([
      'conformance',
      'test',
      '--generate_report',
      firstDir,
      '--mode',
      'live',
      '--streaming_mode',
      'bidi',
    ]);

    expect(process.exitCode).toBeUndefined();
    expect(conformanceTestCalls).toHaveBeenCalledWith({
      testPaths: [path.resolve(firstDir)],
      mode: 'live',
      generateReport: true,
      reportDir: undefined,
      streamingMode: StreamingMode.BIDI,
    });
  });

  it('rejects missing directories, regular files, and file report dirs on conformance test', async () => {
    const errorSpy = vi
      .spyOn(AdkLogger.prototype, 'error')
      .mockImplementation(() => {});
    const casesDir = path.join(tempDir, 'cases');
    const regularFile = path.join(tempDir, 'spec.yaml');
    fs.mkdirSync(casesDir);
    fs.writeFileSync(regularFile, 'agent: test\n');

    process.exitCode = undefined;
    await parse(['conformance', 'test', path.join(tempDir, 'missing')]);
    expect(process.exitCode).toBe(1);

    process.exitCode = undefined;
    await parse(['conformance', 'test', regularFile]);
    expect(process.exitCode).toBe(1);

    process.exitCode = undefined;
    await parse(['conformance', 'test', casesDir, '--report_dir', regularFile]);
    expect(process.exitCode).toBe(1);

    expect(conformanceTestCalls).not.toHaveBeenCalled();
    expect(errorSpy).toHaveBeenCalledTimes(3);
  });

  it('executes real conformance runners on an empty directory and rejects report generation', async () => {
    conformanceRecordOverride.current = undefined;
    conformanceTestOverride.current = undefined;

    await expect(
      runConformanceRecord({
        paths: [tempDir],
        streamingMode: StreamingMode.SSE,
      }),
    ).resolves.toBeUndefined();

    await expect(
      runConformanceTest({
        testPaths: [tempDir],
        mode: 'replay',
        streamingMode: StreamingMode.NONE,
      }),
    ).rejects.toThrow('No test cases were found for streaming mode none');

    await expect(
      runConformanceTest({
        testPaths: [tempDir],
        mode: 'replay',
        generateReport: true,
      }),
    ).rejects.toThrow(
      'Conformance markdown report generation is not implemented yet.',
    );
  });

  it('preserves adk integration conformance command', async () => {
    await parse([
      'integration',
      'conformance',
      '--agents_dir',
      tempDir,
      '--tests_dir',
      tempDir,
    ]);

    expect(runIntegrationTests).toHaveBeenCalledWith({
      agentsDir: tempDir,
      testsDir: tempDir,
      forceRunAll: false,
    });
  });

  it('hides conformance from top-level help while keeping WIP descriptions on conformance --help', () => {
    const conformanceCmd = program.commands.find(
      (c) => c.name() === 'conformance',
    );
    const recordCmd = conformanceCmd?.commands.find(
      (c) => c.name() === 'record',
    );
    const testCmd = conformanceCmd?.commands.find((c) => c.name() === 'test');

    expect(
      program
        .createHelp()
        .visibleCommands(program)
        .some((c) => c.name() === 'conformance'),
    ).toBe(false);
    expect(program.helpInformation()).not.toMatch(/^\s+conformance\b/m);
    expect(conformanceCmd?.description()).toContain('Work in progress');
    expect(recordCmd?.usage()).toContain('<paths_and_streaming_mode...>');
    expect(recordCmd?.description()).toContain('Work in progress');
    expect(recordCmd?.description()).toContain('adk integration conformance');
    expect(testCmd?.description()).toContain('Work in progress');
    expect(testCmd?.description()).toContain('adk integration conformance');
    expect(conformanceCmd?.description()).not.toContain('not yet implemented');
    expect(recordCmd?.description()).not.toContain('not yet implemented');
    expect(testCmd?.description()).not.toContain('not yet implemented');
  });

  it('documents --extra_plugins conformance plugin specifiers on conformance help', () => {
    const conformanceCmd = program.commands.find(
      (c) => c.name() === 'conformance',
    );
    const recordCmd = conformanceCmd?.commands.find(
      (c) => c.name() === 'record',
    );
    const testCmd = conformanceCmd?.commands.find((c) => c.name() === 'test');

    expect(conformanceCmd?.description()).toContain(
      '--extra_plugins @google/adk-devtools#RecordingsPlugin',
    );
    expect(conformanceCmd?.description()).toContain(
      '@google/adk-devtools#ReplayPlugin',
    );
    expect(recordCmd?.description()).toContain(
      '--extra_plugins @google/adk-devtools#RecordingsPlugin',
    );
    expect(testCmd?.description()).toContain(
      '--extra_plugins @google/adk-devtools#ReplayPlugin',
    );
  });
});

describe('local custom service loading', () => {
  let program: ReturnType<typeof createProgram>;
  let tempDir: string;
  let originalExitCode: typeof process.exitCode;

  beforeEach(() => {
    vi.clearAllMocks();
    originalExitCode = process.exitCode;
    process.exitCode = undefined;
    program = createProgram();
    program.exitOverride();
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'adk-cli-services-'));
  });

  afterEach(() => {
    process.exitCode = originalExitCode;
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    fs.rmSync(tempDir, {recursive: true, force: true});
  });

  it.each([
    {subcommand: 'web', target: 'dir', scheme: 'cli-web-dir'},
    {subcommand: 'api_server', target: 'dir', scheme: 'cli-api-dir'},
    {subcommand: 'web', target: 'file', scheme: 'cli-web-file'},
    {subcommand: 'api_server', target: 'file', scheme: 'cli-api-file'},
    {subcommand: 'run', target: 'file', scheme: 'cli-run-file'},
  ])(
    'loads .env and local services before resolving URI on $subcommand ($target)',
    async ({subcommand, target, scheme}) => {
      vi.stubEnv('ADK_TEST_SVC_ENV', undefined);
      const agentFile = path.join(tempDir, 'agent.ts');
      fs.writeFileSync(agentFile, 'export const rootAgent = {};\n', 'utf-8');
      fs.writeFileSync(
        path.join(tempDir, '.env'),
        `ADK_TEST_SVC_ENV=${scheme}-env\n`,
        'utf-8',
      );
      fs.writeFileSync(
        path.join(tempDir, 'services.mjs'),
        [
          "import {InMemorySessionService} from '@google/adk';",
          "import {getServiceRegistry} from '@google/adk-devtools';",
          "const envAtLoad = process.env['ADK_TEST_SVC_ENV'];",
          'class CliCustomSessionService extends InMemorySessionService {',
          '  constructor(uri, agentsDir) { super(); this.uri = uri; this.agentsDir = agentsDir; this.envAtLoad = envAtLoad; }',
          '}',
          `getServiceRegistry().registerSessionService(${JSON.stringify(scheme)}, (uri, o) => new CliCustomSessionService(uri, o?.agentsDir));`,
        ].join('\n'),
        'utf-8',
      );

      await program.parseAsync([
        'node',
        'cli_entrypoint.js',
        subcommand,
        target === 'file' ? agentFile : tempDir,
        '--session_service_uri',
        `${scheme}://store`,
      ]);

      const resolved =
        subcommand === 'run'
          ? vi.mocked(runAgent).mock.calls[0]?.[0]?.sessionService
          : vi.mocked(AdkApiServer).mock.calls[0]?.[0]?.sessionService;
      expect(resolved).toBeInstanceOf(InMemorySessionService);
      expect(resolved).toMatchObject({
        uri: `${scheme}://store`,
        agentsDir: tempDir,
        envAtLoad: `${scheme}-env`,
      });
    },
  );
});

describe('adkServicesOptions', () => {
  it('attaches session, artifact, and memory service options to a command', () => {
    const cmd = new Command('test');
    adkServicesOptions(cmd);

    const optionFlags = cmd.options.map((opt) => opt.flags);
    expect(optionFlags).toContain(
      '--session-service-uri, --session_service_uri <string>',
    );
    expect(optionFlags).toContain(
      '--artifact-service-uri, --artifact_service_uri <string>',
    );
    expect(optionFlags).toContain(
      '--memory-service-uri, --memory_service_uri <string>',
    );
  });
});

describe('evalOptions', () => {
  it('attaches eval_storage_uri, verbose, and log_level options to a command', () => {
    const cmd = new Command('test');
    evalOptions(cmd);

    const optionFlags = cmd.options.map((opt) => opt.flags);
    expect(optionFlags).toContain(
      '--eval-storage-uri, --eval_storage_uri <string>',
    );
    expect(optionFlags).toContain('-v, --verbose');
    expect(optionFlags).toContain('--log-level, --log_level <string>');
  });
});

describe('getMemoryServiceFromOptions', () => {
  beforeEach(() => {
    vertexAiMemoryBankServiceOptions.mockClear();
  });

  afterEach(() => {
    Reflect.deleteProperty(
      globalThis,
      Symbol.for('google.adk.globalServiceRegistry'),
    );
    vi.unstubAllEnvs();
  });

  it('returns InMemoryMemoryService when URI is empty or memory://', () => {
    expect(getMemoryServiceFromOptions({})).toBeInstanceOf(
      InMemoryMemoryService,
    );
    expect(
      getMemoryServiceFromOptions({memoryServiceUri: 'memory://'}),
    ).toBeInstanceOf(InMemoryMemoryService);
  });

  it('returns VertexAiRagMemoryService when URI starts with rag:// and bare corpus', () => {
    vi.stubEnv('GOOGLE_CLOUD_PROJECT', 'test-proj');
    vi.stubEnv('GOOGLE_CLOUD_LOCATION', 'us-central1');
    const service = getMemoryServiceFromOptions({
      memoryServiceUri: 'rag://test-corpus',
    });
    expect(service).toBeInstanceOf(VertexAiRagMemoryService);
  });

  it('returns VertexAiRagMemoryService when URI starts with rag:// and full resource name', () => {
    const service = getMemoryServiceFromOptions({
      memoryServiceUri:
        'rag://projects/test-proj/locations/us-central1/ragCorpora/test-corpus',
    });
    expect(service).toBeInstanceOf(VertexAiRagMemoryService);
  });

  it('rejects empty or whitespace-only rag:// URIs', () => {
    expect(() =>
      getMemoryServiceFromOptions({
        memoryServiceUri: 'rag://',
      }),
    ).toThrow('Rag corpus can not be empty.');
  });

  it('rejects malformed multi-segment rag:// URIs', () => {
    expect(() =>
      getMemoryServiceFromOptions({
        memoryServiceUri: 'rag://projects/test-proj/invalid',
      }),
    ).toThrow(/Malformed RAG corpus resource name/);
  });

  it('returns VertexAiMemoryBankService when URI is agentengine:// with short ID', () => {
    vi.stubEnv('GOOGLE_CLOUD_PROJECT', 'test-proj');
    vi.stubEnv('GOOGLE_CLOUD_LOCATION', 'us-central1');
    const service = getMemoryServiceFromOptions({
      memoryServiceUri: 'agentengine://123',
    });
    expect(service).toBeInstanceOf(VertexAiMemoryBankService);
    expect(vertexAiMemoryBankServiceOptions).toHaveBeenCalledWith({
      projectId: 'test-proj',
      location: 'us-central1',
      agentEngineId: '123',
    });
  });

  it('throws error when agentengine:// short ID has no GOOGLE_CLOUD_PROJECT in environment', () => {
    vi.stubEnv('GOOGLE_CLOUD_PROJECT', '');
    vi.stubEnv('GOOGLE_CLOUD_LOCATION', '');
    expect(() =>
      getMemoryServiceFromOptions({
        memoryServiceUri: 'agentengine://123',
      }),
    ).toThrow('GOOGLE_CLOUD_PROJECT or GOOGLE_CLOUD_LOCATION not set.');
  });

  it('loads GOOGLE_CLOUD_PROJECT and GOOGLE_CLOUD_LOCATION from .env when baseDir is provided', () => {
    vi.stubEnv('GOOGLE_CLOUD_PROJECT', '');
    vi.stubEnv('GOOGLE_CLOUD_LOCATION', '');
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'adk-cli-dotenv-'));
    const childDir = path.join(tempDir, 'nested', 'sub');
    fs.mkdirSync(childDir, {recursive: true});
    fs.writeFileSync(
      path.join(tempDir, '.env'),
      'GOOGLE_CLOUD_PROJECT=dotenv-proj\nGOOGLE_CLOUD_LOCATION=us-west1\n',
      'utf-8',
    );
    const originalCwd = process.cwd();
    try {
      process.chdir(childDir);
      const service = getMemoryServiceFromOptions('agentengine://123', '.');
      expect(service).toBeInstanceOf(VertexAiMemoryBankService);
      expect(process.env['GOOGLE_CLOUD_PROJECT']).toBe('dotenv-proj');
      expect(process.env['GOOGLE_CLOUD_LOCATION']).toBe('us-west1');
    } finally {
      process.chdir(originalCwd);
      fs.rmSync(tempDir, {recursive: true, force: true});
    }
  });

  it('returns VertexAiMemoryBankService when URI is agentengine:// with full resource name', () => {
    vi.stubEnv('GOOGLE_CLOUD_PROJECT', '');
    vi.stubEnv('GOOGLE_CLOUD_LOCATION', '');
    const service = getMemoryServiceFromOptions({
      memoryServiceUri:
        'agentengine://projects/test-proj/locations/us-central1/reasoningEngines/123',
    });
    expect(service).toBeInstanceOf(VertexAiMemoryBankService);
    expect(vertexAiMemoryBankServiceOptions).toHaveBeenCalledWith({
      projectId: 'test-proj',
      location: 'us-central1',
      agentEngineId: '123',
    });
  });

  it('rejects empty or whitespace-only agentengine:// URIs', () => {
    expect(() =>
      getMemoryServiceFromOptions({
        memoryServiceUri: 'agentengine://',
      }),
    ).toThrow('Agent engine resource name or resource id cannot be empty.');
  });

  it('rejects malformed agentengine:// URIs', () => {
    expect(() =>
      getMemoryServiceFromOptions({
        memoryServiceUri: 'agentengine://projects/test-proj/invalid',
      }),
    ).toThrow(/Agent engine resource name is mal-formatted/);
  });

  it('throws error for unsupported memory service URI and redacts credentials', () => {
    expect(() =>
      getMemoryServiceFromOptions({
        memoryServiceUri: 'unsupported://user:secret@host/db',
      }),
    ).toThrow('Unsupported memory service URI: unsupported://user:***@host/db');

    expect(() =>
      getMemoryServiceFromOptions({
        memoryServiceUri: 'unsupported://host/db?access_token=secret_tok',
      }),
    ).toThrow(
      'Unsupported memory service URI: unsupported://host/db?access_token=***',
    );
  });

  it('resolves custom memory schemes registered on getServiceRegistry()', () => {
    const customMemory = new InMemoryMemoryService();
    getServiceRegistry().registerMemoryService(
      'custom-opt-mem',
      () => customMemory,
    );
    expect(
      getMemoryServiceFromOptions({
        memoryServiceUri: 'custom-opt-mem://store',
      }),
    ).toBe(customMemory);
  });
});

describe('getSessionServiceFromOptions', () => {
  beforeEach(() => {
    vertexAiSessionServiceOptions.mockClear();
    getSessionServiceFromUriCalls.mockClear();
  });

  afterEach(() => {
    Reflect.deleteProperty(
      globalThis,
      Symbol.for('google.adk.globalServiceRegistry'),
    );
    vi.unstubAllEnvs();
  });

  it('returns InMemorySessionService when URI is empty or memory://', () => {
    vi.stubEnv('DATABASE_URL', '');
    expect(getSessionServiceFromOptions({})).toBeInstanceOf(
      InMemorySessionService,
    );
    expect(
      getSessionServiceFromOptions({sessionServiceUri: 'memory://'}),
    ).toBeInstanceOf(InMemorySessionService);
  });

  it('returns VertexAiSessionService when URI is agentengine:// with short ID', () => {
    vi.stubEnv('GOOGLE_CLOUD_PROJECT', 'test-proj');
    vi.stubEnv('GOOGLE_CLOUD_LOCATION', 'us-central1');
    const service = getSessionServiceFromOptions({
      sessionServiceUri: 'agentengine://123',
    });
    expect(service).toBeInstanceOf(VertexAiSessionService);
    expect(vertexAiSessionServiceOptions).toHaveBeenCalledWith({
      projectId: 'test-proj',
      location: 'us-central1',
      agentEngineId: '123',
    });
  });

  it('loads GOOGLE_CLOUD_PROJECT and GOOGLE_CLOUD_LOCATION from .env when baseDir is provided', () => {
    vi.stubEnv('GOOGLE_CLOUD_PROJECT', '');
    vi.stubEnv('GOOGLE_CLOUD_LOCATION', '');
    const tempDir = fs.mkdtempSync(
      path.join(os.tmpdir(), 'adk-cli-session-dotenv-'),
    );
    const childDir = path.join(tempDir, 'nested', 'sub');
    fs.mkdirSync(childDir, {recursive: true});
    fs.writeFileSync(
      path.join(tempDir, '.env'),
      'GOOGLE_CLOUD_PROJECT=dotenv-proj\nGOOGLE_CLOUD_LOCATION=us-west1\n',
      'utf-8',
    );
    const originalCwd = process.cwd();
    try {
      process.chdir(childDir);
      const service = getSessionServiceFromOptions('agentengine://123', '.');
      expect(service).toBeInstanceOf(VertexAiSessionService);
      expect(vertexAiSessionServiceOptions).toHaveBeenCalledWith({
        projectId: 'dotenv-proj',
        location: 'us-west1',
        agentEngineId: '123',
      });
      expect(process.env['GOOGLE_CLOUD_PROJECT']).toBe('dotenv-proj');
      expect(process.env['GOOGLE_CLOUD_LOCATION']).toBe('us-west1');
    } finally {
      process.chdir(originalCwd);
      fs.rmSync(tempDir, {recursive: true, force: true});
    }
  });

  it('returns VertexAiSessionService when URI is agentengine:// with full resource name', () => {
    vi.stubEnv('GOOGLE_CLOUD_PROJECT', '');
    vi.stubEnv('GOOGLE_CLOUD_LOCATION', '');
    const service = getSessionServiceFromOptions({
      sessionServiceUri:
        'agentengine://projects/test-proj/locations/us-central1/reasoningEngines/123',
    });
    expect(service).toBeInstanceOf(VertexAiSessionService);
    expect(vertexAiSessionServiceOptions).toHaveBeenCalledWith({
      projectId: 'test-proj',
      location: 'us-central1',
      agentEngineId: '123',
    });
  });

  it('rejects empty or whitespace-only agentengine:// URIs', () => {
    expect(() =>
      getSessionServiceFromOptions({
        sessionServiceUri: 'agentengine://',
      }),
    ).toThrow('Agent engine resource name or resource id cannot be empty.');
    expect(() =>
      getSessionServiceFromOptions({
        sessionServiceUri: 'agentengine://   ',
      }),
    ).toThrow('Agent engine resource name or resource id cannot be empty.');
  });

  it('rejects malformed agentengine:// URIs', () => {
    expect(() =>
      getSessionServiceFromOptions({
        sessionServiceUri: 'agentengine://projects/test-proj/invalid',
      }),
    ).toThrow(/Agent engine resource name is mal-formatted/);
  });

  it('throws error when agentengine:// short ID has no GOOGLE_CLOUD_PROJECT in environment', () => {
    vi.stubEnv('GOOGLE_CLOUD_PROJECT', '');
    vi.stubEnv('GOOGLE_CLOUD_LOCATION', '');
    expect(() =>
      getSessionServiceFromOptions({
        sessionServiceUri: 'agentengine://123',
      }),
    ).toThrow('GOOGLE_CLOUD_PROJECT or GOOGLE_CLOUD_LOCATION not set.');
  });

  it('forwards sessionDbOptions when constructing a DatabaseSessionService', () => {
    const sessionDbOptions: DatabaseSessionServiceOptions = {
      debug: false,
      allowGlobalContext: true,
      staleSession: 'reload',
    };
    const service = getSessionServiceFromOptions({
      sessionServiceUri: 'postgresql://user:pass@host/db',
      sessionDbOptions,
    });

    expect(service).toBeInstanceOf(DatabaseSessionService);
    expect(getSessionServiceFromUriCalls).toHaveBeenCalledWith(
      'postgresql://user:pass@host/db',
      sessionDbOptions,
    );
  });

  it('resolves custom session schemes registered on getServiceRegistry()', () => {
    const customSession = new InMemorySessionService();
    getServiceRegistry().registerSessionService(
      'custom-opt-sess',
      () => customSession,
    );
    expect(
      getSessionServiceFromOptions({
        sessionServiceUri: 'custom-opt-sess://store',
      }),
    ).toBe(customSession);
  });
});

describe('ADK_DISABLE_LOAD_DOTENV top-level dotenv loading', () => {
  it('skips top-level dotenv loading when ADK_DISABLE_LOAD_DOTENV is enabled and loads when unset', async () => {
    const tempDir = fs.mkdtempSync(
      path.join(os.tmpdir(), 'adk-cli-top-dotenv-'),
    );
    fs.writeFileSync(
      path.join(tempDir, '.env'),
      'ADK_CLI_TOP_LEVEL_DOTENV_TEST=loaded\n',
      'utf-8',
    );
    const originalCwd = process.cwd();

    try {
      process.chdir(tempDir);

      vi.stubEnv(ADK_DISABLE_LOAD_DOTENV_ENV_VAR, '1');
      vi.stubEnv('ADK_CLI_TOP_LEVEL_DOTENV_TEST', undefined);
      vi.resetModules();
      await import('../../src/cli/cli.js');
      expect(process.env['ADK_CLI_TOP_LEVEL_DOTENV_TEST']).toBeUndefined();

      vi.stubEnv(ADK_DISABLE_LOAD_DOTENV_ENV_VAR, undefined);
      vi.stubEnv('ADK_CLI_TOP_LEVEL_DOTENV_TEST', undefined);
      vi.resetModules();
      await import('../../src/cli/cli.js');
      expect(process.env['ADK_CLI_TOP_LEVEL_DOTENV_TEST']).toBe('loaded');
    } finally {
      process.chdir(originalCwd);
      delete process.env['ADK_CLI_TOP_LEVEL_DOTENV_TEST'];
      vi.unstubAllEnvs();
      vi.resetModules();
      fs.rmSync(tempDir, {recursive: true, force: true});
    }
  });
});
