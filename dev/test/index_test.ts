/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// Imported by package specifier: resolves through the workspace alias in
// `tsconfig.json` and `vitest.config.ts` to `dev/src/index.ts`.
import type {CreateSessionRequest} from '@google/adk';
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
  type ApiCreateSessionRequest,
  AUTH_TOKEN_ENV_VAR,
  type AuthenticatedCaller,
  type AuthRequestLike,
  BaseAgentLoader,
  bearerTokenAuthenticator,
  type BearerTokenAuthenticatorOptions,
  type CachingAgentLoader,
  FileModuleType,
  googleIapAuthenticator,
  type GoogleIapAuthenticatorOptions,
  googleIdTokenAuthenticator,
  type GoogleIdTokenAuthenticatorOptions,
  isBaseAgentLoader,
  isRecordingsPlugin,
  isReplayConfigError,
  isReplayPlugin,
  isReplayVerificationError,
  isSharedValue,
  isUserAuthorizedForTarget,
  type LlmRecording,
  type Recording,
  type Recordings,
  RecordingsPlugin,
  type RecordingsPluginOptions,
  ReplayConfigError,
  ReplayPlugin,
  type ReplayPluginOptions,
  ReplayVerificationError,
  type RunAgentRequest,
  type ServerOptions,
  SharedValue,
  type SharedValueOptions,
  toA2aUserBuilder,
  type ToolRecording,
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
    const serverOptsSample: ServerOptions = {port: 0};
    expect(failureSample).toBeUndefined();
    expect(handleSample).toBeUndefined();
    expect(cachingSample).toBeUndefined();
    expect(handlerOptsSample).toBeUndefined();
    expect(serverOptsSample.port).toBe(0);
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
    const runReq: RunAgentRequest | undefined = undefined;
    expect(idTokenOpts).toBeUndefined();
    expect(iapOpts).toBeUndefined();
    expect(clientConfig.authToken).toBe('secret-token');
    expect(runReq).toBeUndefined();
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

  it('exports RecordingsPlugin, ReplayPlugin, error classes, type guards, and recording schema types', () => {
    const recordingsOpts: RecordingsPluginOptions = {name: 'customRecordings'};
    const recordingsPlugin = new RecordingsPlugin(recordingsOpts);
    expect(recordingsPlugin.name).toBe('customRecordings');
    expect(isRecordingsPlugin(recordingsPlugin)).toBe(true);
    expect(isRecordingsPlugin({})).toBe(false);

    const replayOpts: ReplayPluginOptions = {name: 'customReplay'};
    const replayPlugin = new ReplayPlugin(replayOpts);
    expect(replayPlugin.name).toBe('customReplay');
    expect(isReplayPlugin(replayPlugin)).toBe(true);
    expect(isReplayPlugin({})).toBe(false);

    const configError = new ReplayConfigError('missing replay file');
    expect(configError).toBeInstanceOf(Error);
    expect(configError.name).toBe('ReplayConfigError');
    expect(isReplayConfigError(configError)).toBe(true);
    expect(isReplayConfigError(new Error('other'))).toBe(false);

    const verificationError = new ReplayVerificationError('args mismatch');
    expect(verificationError).toBeInstanceOf(Error);
    expect(verificationError.name).toBe('ReplayVerificationError');
    expect(isReplayVerificationError(verificationError)).toBe(true);
    expect(isReplayVerificationError(configError)).toBe(false);

    const llmRecording: LlmRecording = {
      llmRequest: {
        model: 'gemini-flash-latest',
        contents: [],
        liveConnectConfig: {},
        toolsDict: {},
      },
      llmResponses: [],
    };
    const toolRecording: ToolRecording = {
      toolCall: {name: 'lookupOrder', args: {orderId: 'ORD-1'}},
      toolResponse: {name: 'lookupOrder', response: {status: 'shipped'}},
    };
    const recording: Recording = {
      userMessageIndex: 0,
      agentName: 'supportAgent',
      llmRecording,
      toolRecording,
    };
    const recordings: Recordings = {recordings: [recording]};
    expect(recordings.recordings).toHaveLength(1);
  });
});
