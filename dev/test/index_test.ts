/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// Imported by package specifier: resolves through the workspace alias in
// `tsconfig.json` and `vitest.config.ts` to `dev/src/index.ts`.
import type {CreateSessionRequest} from '@google/adk';
import {isBasePlugin} from '@google/adk';
import {
  A2A_AUTH_TOKEN_ENV_VAR,
  AdkApiClient,
  type AdkApiClientConfig,
  AdkApiServer,
  type AdkRequestAuthenticator,
  AdkWebServerClient,
  type AdkWebServerClientOptions,
  AgentChangeEventHandler,
  type AgentChangeEventHandlerOptions,
  AgentFile,
  type AgentFileHandle,
  type AgentFileOptions,
  AgentLoader,
  type AgentLoadFailure,
  ALLOWED_FILE_URI_PREFIXES_ENV_VAR,
  allowFileUriPrefixes,
  type ApiCreateSessionRequest,
  type ArtifactServiceFactory,
  AUTH_TOKEN_ENV_VAR,
  type AuthenticatedCaller,
  type AuthRequestLike,
  BaseAgentLoader,
  bearerTokenAuthenticator,
  type BearerTokenAuthenticatorOptions,
  type CachingAgentLoader,
  type ConformanceRunMode,
  createArtifactServiceFromOptions,
  createMemoryServiceFromOptions,
  createSessionServiceFromOptions,
  denyAllFileUris,
  FileModuleType,
  type FileUriPolicy,
  type FileUriPolicyContext,
  type FileUriPolicySource,
  getServiceRegistry,
  googleIapAuthenticator,
  type GoogleIapAuthenticatorOptions,
  googleIdTokenAuthenticator,
  type GoogleIdTokenAuthenticatorOptions,
  isBaseAgentLoader,
  isRecordingsPlugin,
  isReplayConfigError,
  isReplayPlugin,
  isReplayVerificationError,
  isServiceRegistry,
  isSharedValue,
  isUserAuthorizedForTarget,
  type LlmRecording,
  loadServicesModule,
  type MemoryServiceFactory,
  type Recording,
  type Recordings,
  RecordingsPlugin,
  type RecordingsPluginOptions,
  ReplayConfigError,
  ReplayPlugin,
  type ReplayPluginOptions,
  ReplayVerificationError,
  type RunAgentConformanceOptions,
  type RunAgentRequest,
  type ServerOptions,
  type ServiceFactory,
  type ServiceFactoryOptions,
  ServiceRegistry,
  type SessionServiceFactory,
  type SessionServiceFactoryOptions,
  SharedValue,
  type SharedValueOptions,
  toA2aUserBuilder,
  type ToolRecording,
  type UpdateSessionRequest,
  version,
} from '@google/adk-devtools';
import {readFileSync} from 'node:fs';
import ts from 'typescript';
import {describe, expect, it} from 'vitest';

const devPackageJson = JSON.parse(
  readFileSync(new URL('../package.json', import.meta.url), 'utf8'),
) as {version: string};

describe('@google/adk-devtools entry point', () => {
  it('re-exports the version release-please writes into dev/package.json', () => {
    expect(version).toBe(devPackageJson.version);
  });

  it('exports a semver version string', () => {
    expect(version).toMatch(/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/);
  });

  it('declares path mappings for @google/adk-devtools in root tsconfig.json', () => {
    const tsconfigText = readFileSync(
      new URL('../../tsconfig.json', import.meta.url),
      'utf8',
    );
    const parsed = ts.parseConfigFileTextToJson('tsconfig.json', tsconfigText);
    expect(parsed.error).toBeUndefined();
    const paths = (
      parsed.config as {
        compilerOptions?: {
          paths?: Record<string, string[]>;
        };
      }
    )?.compilerOptions?.paths;
    expect(paths?.['@google/adk-devtools']).toEqual(['./dev/src/index.ts']);
    expect(paths?.['@google/adk-devtools/*']).toEqual(['./dev/src/*']);
  });

  it('comments out GOOGLE_CLOUD_PROJECT in tests/e2e/.env.template', () => {
    const envTemplate = readFileSync(
      new URL('../../tests/e2e/.env.template', import.meta.url),
      'utf8',
    );
    expect(envTemplate).toContain('# GOOGLE_CLOUD_PROJECT="your-project-id"');
    expect(envTemplate).not.toMatch(/^GOOGLE_CLOUD_PROJECT=/m);
  });

  it('exports server, agent loader, change handler, and shared value symbols', () => {
    expect(AdkApiClient).toBeDefined();
    expect(AdkApiServer).toBeDefined();
    expect(BaseAgentLoader).toBeDefined();
    expect(isBaseAgentLoader).toBeTypeOf('function');
    expect(AgentLoader).toBeDefined();
    expect(AgentFile).toBeDefined();
    expect(FileModuleType.ESM).toBe('esm');
    expect(AgentChangeEventHandler).toBeDefined();
    expect(SharedValue).toBeDefined();
    expect(isSharedValue).toBeTypeOf('function');

    const sharedOpts: SharedValueOptions<string> = {value: 'demo'};
    const shared = new SharedValue(sharedOpts);
    expect(isSharedValue(shared)).toBe(true);

    const fileOpts: AgentFileOptions = {
      compile: false,
      bundle: false,
      moduleType: FileModuleType.ESM,
    };
    expect(fileOpts.moduleType).toBe(FileModuleType.ESM);

    const failureSample: AgentLoadFailure | undefined = undefined;
    const handleSample: AgentFileHandle | undefined = undefined;
    const cachingSample: CachingAgentLoader | undefined = undefined;
    const handlerOptsSample: AgentChangeEventHandlerOptions | undefined =
      undefined;
    const serverOptsSample: ServerOptions = {
      port: 0,
      logoText: 'ADK',
      logoImageUrl: 'https://example.com/logo.png',
    };
    const updateSessionSample: UpdateSessionRequest = {
      stateDelta: {theme: 'dark'},
    };
    expect(failureSample).toBeUndefined();
    expect(handleSample).toBeUndefined();
    expect(cachingSample).toBeUndefined();
    expect(handlerOptsSample).toBeUndefined();
    expect(serverOptsSample.port).toBe(0);
    expect(serverOptsSample.logoText).toBe('ADK');
    expect(serverOptsSample.logoImageUrl).toBe('https://example.com/logo.png');
    expect(updateSessionSample.stateDelta).toEqual({theme: 'dark'});
  });

  it('re-exports server auth constants, helpers, and client/auth types', () => {
    expect(AUTH_TOKEN_ENV_VAR).toBe('ADK_AUTH_TOKEN');
    expect(A2A_AUTH_TOKEN_ENV_VAR).toBe('ADK_A2A_AUTH_TOKEN');
    expect(bearerTokenAuthenticator).toBeTypeOf('function');
    expect(googleIdTokenAuthenticator).toBeTypeOf('function');
    expect(googleIapAuthenticator).toBeTypeOf('function');
    expect(isUserAuthorizedForTarget).toBeTypeOf('function');
    expect(toA2aUserBuilder).toBeTypeOf('function');

    const bearerOpts: BearerTokenAuthenticatorOptions = {
      bindToUser: true,
      userId: 'alice',
    };
    const authenticator: AdkRequestAuthenticator = bearerTokenAuthenticator(
      'secret-token',
      bearerOpts,
    );
    const requestLike: AuthRequestLike = {
      headers: {authorization: 'Bearer secret-token'},
      method: 'GET',
      url: '/list-apps',
    };
    const caller = authenticator(requestLike) as AuthenticatedCaller;
    expect(caller).toEqual({
      authenticated: true,
      kind: 'user',
      userId: 'alice',
    });
    expect(isUserAuthorizedForTarget(caller, 'alice')).toBe(true);

    const idTokenOpts: GoogleIdTokenAuthenticatorOptions | undefined =
      undefined;
    const iapOpts: GoogleIapAuthenticatorOptions | undefined = undefined;
    const clientConfig: AdkApiClientConfig = {
      backendUrl: 'http://localhost:8000',
      authToken: 'secret-token',
    };
    const runReq: RunAgentRequest = {
      appName: 'demoApp',
      userId: 'user-1',
      sessionId: 'sess-1',
      invocationId: 'inv-1',
    };
    expect(idTokenOpts).toBeUndefined();
    expect(iapOpts).toBeUndefined();
    expect(clientConfig.authToken).toBe('secret-token');
    expect(runReq.invocationId).toBe('inv-1');
  });

  it('re-exports FileUriPolicy helpers, env constant, and types', () => {
    expect(ALLOWED_FILE_URI_PREFIXES_ENV_VAR).toBe(
      'ADK_ALLOWED_FILE_URI_PREFIXES',
    );
    expect(denyAllFileUris).toBeTypeOf('function');
    expect(allowFileUriPrefixes).toBeTypeOf('function');

    const source: FileUriPolicySource = 'http';
    const context: FileUriPolicyContext = {
      source,
      appName: 'demoApp',
      userId: 'user-1',
      sessionId: 'sess-1',
      mimeType: 'application/pdf',
    };
    const policy: FileUriPolicy = allowFileUriPrefixes([
      'gs://allowed-bucket/public/',
    ]);
    const serverOpts: ServerOptions = {
      fileUriPolicy: policy,
    };

    expect(denyAllFileUris('gs://allowed-bucket/public/a.pdf', context)).toBe(
      false,
    );
    expect(policy('gs://allowed-bucket/public/a.pdf', context)).toBe(true);
    expect(serverOpts.fileUriPolicy).toBe(policy);
  });

  it('exports AdkWebServerClient, AdkWebServerClientOptions, and ApiCreateSessionRequest without colliding with @google/adk', async () => {
    expect(AdkWebServerClient).toBeDefined();
    const webClientOptions: AdkWebServerClientOptions = {
      baseUrl: 'http://127.0.0.1:8000',
      timeoutMs: 5000,
      authToken: 'test-token',
    };
    const webClient = new AdkWebServerClient(webClientOptions);
    expect(webClient.baseUrl).toBe('http://127.0.0.1:8000');
    expect(webClient.timeoutMs).toBe(5000);
    const conformanceMode: ConformanceRunMode = 'replay';
    const conformanceOptions: RunAgentConformanceOptions = {
      mode: conformanceMode,
      testCaseDir: '/cases/sample',
      userMessageIndex: 0,
    };
    expect(conformanceOptions.mode).toBe('replay');
    await webClient.close();

    const createSessionBody: ApiCreateSessionRequest = {
      sessionId: 'sess-1',
      state: {count: 1},
    };
    const serviceRequest: CreateSessionRequest = {
      appName: 'app-1',
      userId: 'user-1',
      sessionId: createSessionBody.sessionId,
      state: createSessionBody.state,
    };
    expect(createSessionBody.sessionId).toBe('sess-1');
    expect(serviceRequest.appName).toBe('app-1');
  });

  it('exports conformance RecordingsPlugin, ReplayPlugin, error classes, guards, and schema types', () => {
    const recOpts: RecordingsPluginOptions = {name: 'customRecordings'};
    const recordingsPlugin = new RecordingsPlugin(recOpts);
    expect(isRecordingsPlugin(recordingsPlugin)).toBe(true);
    expect(isBasePlugin(recordingsPlugin)).toBe(true);
    expect(recordingsPlugin.name).toBe('customRecordings');

    const replayOpts: ReplayPluginOptions = {name: 'customReplay'};
    const replayPlugin = new ReplayPlugin(replayOpts);
    expect(isReplayPlugin(replayPlugin)).toBe(true);
    expect(isBasePlugin(replayPlugin)).toBe(true);
    expect(replayPlugin.name).toBe('customReplay');

    const configError = new ReplayConfigError('bad replay config');
    expect(isReplayConfigError(configError)).toBe(true);
    expect(isReplayVerificationError(configError)).toBe(false);

    const verificationError = new ReplayVerificationError('mismatch');
    expect(isReplayVerificationError(verificationError)).toBe(true);
    expect(isReplayConfigError(verificationError)).toBe(false);

    const llmRec: LlmRecording = {
      llmRequest: {
        model: 'gemini-flash-latest',
        contents: [],
        liveConnectConfig: {},
        toolsDict: {},
      },
      llmResponses: [{content: {role: 'model', parts: [{text: 'ok'}]}}],
    };
    const toolRec: ToolRecording = {
      toolCall: {id: 'fc-1', name: 'greet', args: {who: 'world'}},
      toolResponse: {id: 'fc-1', name: 'greet', response: {result: 'hi'}},
    };
    const entry: Recording = {
      userMessageIndex: 0,
      agentName: 'demoAgent',
      llmRecording: llmRec,
    };
    const toolEntry: Recording = {
      userMessageIndex: 0,
      agentName: 'demoAgent',
      toolRecording: toolRec,
    };
    const bundle: Recordings = {recordings: [entry, toolEntry]};
    expect(bundle.recordings).toHaveLength(2);
  });

  it('exports ServiceRegistry, isServiceRegistry, getServiceRegistry, loadServicesModule, and factory types', async () => {
    expect(ServiceRegistry).toBeDefined();
    expect(isServiceRegistry(getServiceRegistry())).toBe(true);
    expect(loadServicesModule).toBeTypeOf('function');
    await expect(loadServicesModule('')).resolves.toBeUndefined();

    const isolated = new ServiceRegistry();
    expect(isServiceRegistry(isolated)).toBe(true);

    const baseOpts: ServiceFactoryOptions = {agentsDir: '/tmp/agents'};
    const sessionOpts: SessionServiceFactoryOptions = {
      ...baseOpts,
      sessionDbOptions: {debug: false},
    };
    const genericFactory: ServiceFactory = () => {
      throw new Error('not invoked');
    };
    const sessionFactory: SessionServiceFactory | undefined = undefined;
    const artifactFactory: ArtifactServiceFactory | undefined = undefined;
    const memoryFactory: MemoryServiceFactory | undefined = undefined;

    expect(sessionOpts.agentsDir).toBe('/tmp/agents');
    expect(typeof genericFactory).toBe('function');
    expect(sessionFactory).toBeUndefined();
    expect(artifactFactory).toBeUndefined();
    expect(memoryFactory).toBeUndefined();
  });

  it('exports service factory functions', () => {
    expect(createSessionServiceFromOptions).toBeTypeOf('function');
    expect(createMemoryServiceFromOptions).toBeTypeOf('function');
    expect(createArtifactServiceFromOptions).toBeTypeOf('function');
  });
});
