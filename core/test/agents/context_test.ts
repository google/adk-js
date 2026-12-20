/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  type ArtifactVersion,
  type AuthConfig,
  type AuthCredential,
  AuthCredentialTypes,
  type AuthScheme,
  type BaseCredentialService,
  CallbackContext,
  Context,
  InMemoryCredentialService,
  InvocationContext,
  PluginManager,
  type SessionArtifactService,
  State,
  ToolConfirmation,
  ToolContext,
  createEvent,
  createEventActions,
  createSession,
  functionsExportedForTestingOnly,
} from '@google/adk';
import {Part} from '@google/genai';
import {describe, expect, it, vi} from 'vitest';

const TEST_AUTH_SCHEME: AuthScheme = {
  type: 'apiKey',
  in: 'header',
  name: 'X-Test-Api-Key',
};

function createTestAuthConfig(
  exchangedAuthCredential?: AuthCredential,
): AuthConfig {
  return {
    credentialKey: 'test-credential-key',
    authScheme: TEST_AUTH_SCHEME,
    exchangedAuthCredential,
  };
}

function createMockArtifactService(
  overrides: Partial<SessionArtifactService> = {},
): SessionArtifactService {
  return {
    saveArtifact: vi.fn().mockResolvedValue(1),
    loadArtifact: vi.fn().mockResolvedValue(undefined),
    listArtifactKeys: vi
      .fn()
      .mockResolvedValue(['file1.txt', 'file2.txt', 'file3.txt']),
    deleteArtifact: vi.fn().mockResolvedValue(undefined),
    listVersions: vi.fn().mockResolvedValue([]),
    listArtifactVersions: vi.fn().mockResolvedValue([]),
    getArtifactVersion: vi.fn().mockResolvedValue(undefined),
    ...overrides,
  };
}

function createMockCredentialService(
  overrides: Partial<BaseCredentialService> = {},
): BaseCredentialService {
  return {
    loadCredential: vi.fn().mockResolvedValue(undefined),
    saveCredential: vi.fn().mockResolvedValue(undefined),
    ...overrides,
  };
}

function createTestInvocationContext(
  options: {
    artifactService?: SessionArtifactService;
    credentialService?: BaseCredentialService;
  } = {},
): InvocationContext {
  return new InvocationContext({
    invocationId: 'test-invocation-id',
    session: createSession({
      id: 'test-session-id',
      appName: 'test-app',
      userId: 'test-user',
      state: {key1: 'value1', key2: 'value2'},
    }),
    pluginManager: new PluginManager([]),
    artifactService: options.artifactService,
    credentialService: options.credentialService,
  });
}

describe('Context', () => {
  it('initializes invocationContext, eventActions, and state backed by session state', () => {
    const invocationContext = createTestInvocationContext();
    const context = new Context({invocationContext});

    expect(context.invocationContext).toBe(invocationContext);
    expect(context.eventActions).toEqual(createEventActions());
    expect(context.state).toBeInstanceOf(State);
    expect(context.state.get('key1')).toBe('value1');
  });

  describe('listArtifacts', () => {
    it('returns artifact keys from the artifact service', async () => {
      const artifactService = createMockArtifactService();
      const context = new Context({
        invocationContext: createTestInvocationContext({artifactService}),
      });

      const result = await context.listArtifacts();

      expect(result).toEqual(['file1.txt', 'file2.txt', 'file3.txt']);
      expect(artifactService.listArtifactKeys).toHaveBeenCalledTimes(1);
    });

    it('returns an empty array when no artifacts exist', async () => {
      const artifactService = createMockArtifactService({
        listArtifactKeys: vi.fn().mockResolvedValue([]),
      });
      const context = new Context({
        invocationContext: createTestInvocationContext({artifactService}),
      });

      const result = await context.listArtifacts();

      expect(result).toEqual([]);
      expect(artifactService.listArtifactKeys).toHaveBeenCalledTimes(1);
    });

    it('rejects when artifactService is not initialized', async () => {
      const context = new Context({
        invocationContext: createTestInvocationContext(),
      });

      await expect(context.listArtifacts()).rejects.toThrow(
        'Artifact service is not initialized.',
      );
    });

    it('propagates errors thrown by artifactService.listArtifactKeys', async () => {
      const artifactService = createMockArtifactService({
        listArtifactKeys: vi.fn().mockRejectedValue(new Error('Service error')),
      });
      const context = new Context({
        invocationContext: createTestInvocationContext({artifactService}),
      });

      await expect(context.listArtifacts()).rejects.toThrow('Service error');
    });

    it('exposes identical listArtifacts behavior on ToolContext and CallbackContext', async () => {
      const artifactService = createMockArtifactService();
      const toolContext = new ToolContext({
        invocationContext: createTestInvocationContext({artifactService}),
      });
      const unconfiguredToolContext = new ToolContext({
        invocationContext: createTestInvocationContext(),
      });

      expect(typeof ToolContext.prototype.listArtifacts).toBe('function');
      expect(typeof CallbackContext.prototype.listArtifacts).toBe('function');
      expect(ToolContext.prototype.listArtifacts).toBe(
        CallbackContext.prototype.listArtifacts,
      );

      await expect(toolContext.listArtifacts()).resolves.toEqual([
        'file1.txt',
        'file2.txt',
        'file3.txt',
      ]);
      expect(artifactService.listArtifactKeys).toHaveBeenCalledTimes(1);
      await expect(unconfiguredToolContext.listArtifacts()).rejects.toThrow(
        'Artifact service is not initialized.',
      );
    });
  });

  describe('saveArtifact and loadArtifact', () => {
    it('delegates saveArtifact to artifactService and updates artifactDelta', async () => {
      const artifactService = createMockArtifactService({
        saveArtifact: vi.fn().mockResolvedValue(1),
      });
      const context = new Context({
        invocationContext: createTestInvocationContext({artifactService}),
      });
      const testArtifact: Part = {text: 'test content'};

      const version = await context.saveArtifact('test-file.txt', testArtifact);

      expect(version).toBe(1);
      expect(artifactService.saveArtifact).toHaveBeenCalledWith({
        filename: 'test-file.txt',
        artifact: testArtifact,
      });
      expect(context.eventActions.artifactDelta).toEqual({
        'test-file.txt': 1,
      });
    });

    it('forwards customMetadata to artifactService.saveArtifact', async () => {
      const artifactService = createMockArtifactService({
        saveArtifact: vi.fn().mockResolvedValue(1),
      });
      const context = new Context({
        invocationContext: createTestInvocationContext({artifactService}),
      });
      const testArtifact: Part = {text: 'test content'};

      const version = await context.saveArtifact(
        'test-file.txt',
        testArtifact,
        {source: 'unit'},
      );

      expect(version).toBe(1);
      expect(artifactService.saveArtifact).toHaveBeenCalledWith({
        filename: 'test-file.txt',
        artifact: testArtifact,
        customMetadata: {source: 'unit'},
      });
      expect(context.eventActions.artifactDelta).toEqual({
        'test-file.txt': 1,
      });
    });

    it('delegates loadArtifact to artifactService', async () => {
      const testArtifact: Part = {text: 'test content'};
      const artifactService = createMockArtifactService({
        loadArtifact: vi.fn().mockResolvedValue(testArtifact),
      });
      const context = new Context({
        invocationContext: createTestInvocationContext({artifactService}),
      });

      const result = await context.loadArtifact('test-file.txt');

      expect(result).toEqual(testArtifact);
      expect(artifactService.loadArtifact).toHaveBeenCalledWith({
        filename: 'test-file.txt',
        version: undefined,
      });
    });
  });

  describe('getArtifactVersion', () => {
    it('delegates to artifactService for latest and specific versions across Context and ToolContext', async () => {
      const latestVersion: ArtifactVersion = {
        version: 2,
        canonicalUri:
          'artifact://apps/test-app/users/test-user/sessions/test-session-id/artifacts/report.txt/versions/2',
        mimeType: 'text/plain',
        customMetadata: {source: 'latest'},
      };
      const specificVersion: ArtifactVersion = {
        version: 1,
        canonicalUri:
          'artifact://apps/test-app/users/test-user/sessions/test-session-id/artifacts/report.txt/versions/1',
        mimeType: 'text/plain',
        customMetadata: {source: 'initial'},
      };
      const getArtifactVersion = vi
        .fn()
        .mockResolvedValueOnce(latestVersion)
        .mockResolvedValueOnce(specificVersion);
      const artifactService = createMockArtifactService({getArtifactVersion});
      const context = new Context({
        invocationContext: createTestInvocationContext({artifactService}),
      });
      const toolContext = new ToolContext({
        invocationContext: createTestInvocationContext({artifactService}),
      });

      expect(ToolContext.prototype.getArtifactVersion).toBe(
        CallbackContext.prototype.getArtifactVersion,
      );

      await expect(context.getArtifactVersion('report.txt')).resolves.toEqual(
        latestVersion,
      );
      await expect(
        toolContext.getArtifactVersion('report.txt', 1),
      ).resolves.toEqual(specificVersion);
      expect(getArtifactVersion).toHaveBeenNthCalledWith(1, {
        filename: 'report.txt',
        version: undefined,
      });
      expect(getArtifactVersion).toHaveBeenNthCalledWith(2, {
        filename: 'report.txt',
        version: 1,
      });
    });

    it('returns undefined when the requested artifact version is missing', async () => {
      const artifactService = createMockArtifactService({
        getArtifactVersion: vi.fn().mockResolvedValue(undefined),
      });
      const context = new Context({
        invocationContext: createTestInvocationContext({artifactService}),
      });

      await expect(
        context.getArtifactVersion('missing.txt', 99),
      ).resolves.toBeUndefined();
      expect(artifactService.getArtifactVersion).toHaveBeenCalledWith({
        filename: 'missing.txt',
        version: 99,
      });
    });

    it('rejects when artifactService is not initialized', async () => {
      const context = new Context({
        invocationContext: createTestInvocationContext(),
      });

      await expect(context.getArtifactVersion('report.txt')).rejects.toThrow(
        'Artifact service is not initialized.',
      );
    });
  });

  describe('saveCredential', () => {
    it('delegates saveCredential with authConfig and context to credentialService', async () => {
      const credentialService = createMockCredentialService();
      const context = new Context({
        invocationContext: createTestInvocationContext({credentialService}),
      });
      const authConfig = createTestAuthConfig();

      await context.saveCredential(authConfig);

      expect(credentialService.saveCredential).toHaveBeenCalledWith(
        authConfig,
        context,
      );
    });

    it('rejects when credentialService is not initialized', async () => {
      const context = new Context({
        invocationContext: createTestInvocationContext(),
      });

      await expect(
        context.saveCredential(createTestAuthConfig()),
      ).rejects.toThrow('Credential service is not initialized.');
    });
  });

  describe('loadCredential', () => {
    it('delegates loadCredential to credentialService and returns the credential', async () => {
      const expectedCredential: AuthCredential = {
        authType: AuthCredentialTypes.OAUTH2,
        oauth2: {accessToken: 'placeholder-token-1'},
      };
      const credentialService = createMockCredentialService({
        loadCredential: vi.fn().mockResolvedValue(expectedCredential),
      });
      const context = new Context({
        invocationContext: createTestInvocationContext({credentialService}),
      });
      const authConfig = createTestAuthConfig();

      const result = await context.loadCredential(authConfig);

      expect(credentialService.loadCredential).toHaveBeenCalledWith(
        authConfig,
        context,
      );
      expect(result).toEqual(expectedCredential);
    });

    it('returns undefined when no credential is stored', async () => {
      const credentialService = createMockCredentialService({
        loadCredential: vi.fn().mockResolvedValue(undefined),
      });
      const context = new Context({
        invocationContext: createTestInvocationContext({credentialService}),
      });
      const authConfig = createTestAuthConfig();

      const result = await context.loadCredential(authConfig);

      expect(credentialService.loadCredential).toHaveBeenCalledWith(
        authConfig,
        context,
      );
      expect(result).toBeUndefined();
    });

    it('rejects when credentialService is not initialized', async () => {
      const context = new Context({
        invocationContext: createTestInvocationContext(),
      });

      await expect(
        context.loadCredential(createTestAuthConfig()),
      ).rejects.toThrow('Credential service is not initialized.');
    });

    it('persists and loads credentials round-trip with InMemoryCredentialService', async () => {
      const credentialService = new InMemoryCredentialService();
      const context = new CallbackContext({
        invocationContext: createTestInvocationContext({credentialService}),
      });
      const credential: AuthCredential = {
        authType: AuthCredentialTypes.API_KEY,
        apiKey: 'placeholder-credential-value',
      };
      const authConfig = createTestAuthConfig(credential);

      expect(await context.loadCredential(authConfig)).toBeUndefined();

      await context.saveCredential(authConfig);

      expect(await context.loadCredential(authConfig)).toEqual(credential);
    });

    it('exposes identical saveCredential and loadCredential behavior on ToolContext and CallbackContext', async () => {
      const credentialService = new InMemoryCredentialService();
      const toolContext = new ToolContext({
        invocationContext: createTestInvocationContext({credentialService}),
      });
      const unconfiguredToolContext = new ToolContext({
        invocationContext: createTestInvocationContext(),
      });
      const credential: AuthCredential = {
        authType: AuthCredentialTypes.API_KEY,
        apiKey: 'placeholder-credential-value',
      };
      const authConfig = createTestAuthConfig(credential);

      expect(typeof ToolContext.prototype.saveCredential).toBe('function');
      expect(typeof CallbackContext.prototype.saveCredential).toBe('function');
      expect(ToolContext.prototype.saveCredential).toBe(
        CallbackContext.prototype.saveCredential,
      );
      expect(typeof ToolContext.prototype.loadCredential).toBe('function');
      expect(typeof CallbackContext.prototype.loadCredential).toBe('function');
      expect(ToolContext.prototype.loadCredential).toBe(
        CallbackContext.prototype.loadCredential,
      );

      await toolContext.saveCredential(authConfig);
      await expect(toolContext.loadCredential(authConfig)).resolves.toEqual(
        credential,
      );

      await expect(
        unconfiguredToolContext.saveCredential(authConfig),
      ).rejects.toThrow('Credential service is not initialized.');
      await expect(
        unconfiguredToolContext.loadCredential(authConfig),
      ).rejects.toThrow('Credential service is not initialized.');
    });
  });

  describe('__proto__ property key hardening', () => {
    it('defines an own artifactDelta entry when filename is __proto__', async () => {
      const artifactService = createMockArtifactService({
        saveArtifact: vi.fn().mockResolvedValue(3),
      });
      const context = new Context({
        invocationContext: createTestInvocationContext({artifactService}),
      });

      const version = await context.saveArtifact('__proto__', {
        text: 'payload',
      });

      expect(version).toBe(3);
      expect(
        Object.hasOwn(context.eventActions.artifactDelta, '__proto__'),
      ).toBe(true);
      expect(
        Object.getOwnPropertyDescriptor(
          context.eventActions.artifactDelta,
          '__proto__',
        )?.value,
      ).toBe(3);
      expect(Object.getPrototypeOf(context.eventActions.artifactDelta)).toBe(
        Object.prototype,
      );
      expect(Object.getPrototypeOf({})).toBe(Object.prototype);
    });

    it('defines an own requestedAuthConfigs entry when functionCallId is __proto__', () => {
      const context = new Context({
        invocationContext: createTestInvocationContext(),
        functionCallId: '__proto__',
      });

      context.requestCredential(createTestAuthConfig());

      expect(
        Object.hasOwn(context.eventActions.requestedAuthConfigs, '__proto__'),
      ).toBe(true);
      expect(
        Object.getOwnPropertyDescriptor(
          context.eventActions.requestedAuthConfigs,
          '__proto__',
        )?.value,
      ).toEqual(expect.objectContaining({authScheme: TEST_AUTH_SCHEME}));
      expect(
        Object.getPrototypeOf(context.eventActions.requestedAuthConfigs),
      ).toBe(Object.prototype);
      expect(Object.getPrototypeOf({})).toBe(Object.prototype);
    });

    it('defines an own requestedToolConfirmations entry when functionCallId is __proto__', () => {
      const context = new Context({
        invocationContext: createTestInvocationContext(),
        functionCallId: '__proto__',
      });

      context.requestConfirmation({
        hint: 'Approve action?',
        payload: {action: 'run'},
      });

      expect(
        Object.hasOwn(
          context.eventActions.requestedToolConfirmations,
          '__proto__',
        ),
      ).toBe(true);
      const descriptor = Object.getOwnPropertyDescriptor(
        context.eventActions.requestedToolConfirmations,
        '__proto__',
      );
      expect(descriptor?.value).toBeInstanceOf(ToolConfirmation);
      expect(descriptor?.value).toEqual(
        expect.objectContaining({
          hint: 'Approve action?',
          confirmed: false,
          payload: {action: 'run'},
        }),
      );
      expect(
        Object.getPrototypeOf(context.eventActions.requestedToolConfirmations),
      ).toBe(Object.prototype);
      expect(Object.getPrototypeOf({})).toBe(Object.prototype);
    });
  });

  describe('prototype-key correlation hardening', () => {
    it('stores __proto__ functionCallId as an own property in requestedAuthConfigs and emits auth event', () => {
      const invocationContext = createTestInvocationContext();
      const eventActions = createEventActions({requestedAuthConfigs: {}});
      const context = new Context({
        invocationContext,
        eventActions,
        functionCallId: '__proto__',
      });

      context.requestCredential(createTestAuthConfig());

      expect(
        Object.hasOwn(context.eventActions.requestedAuthConfigs, '__proto__'),
      ).toBe(true);
      expect(
        Object.getPrototypeOf(context.eventActions.requestedAuthConfigs),
      ).toBe(Object.prototype);
      expect(Object.hasOwn(Object.prototype, 'credentialKey')).toBe(false);

      const authEvent = functionsExportedForTestingOnly.generateAuthEvent(
        invocationContext,
        createEvent({
          invocationId: invocationContext.invocationId,
          author: 'agent',
          actions: context.eventActions,
        }),
      );
      expect(authEvent).toBeDefined();
      const fc = authEvent?.content?.parts?.[0]?.functionCall;
      expect(fc?.args).toMatchObject({
        function_call_id: '__proto__',
        auth_config: {credentialKey: 'test-credential-key'},
      });
    });

    it('stores __proto__ functionCallId as an own property in requestedToolConfirmations and emits confirmation event', () => {
      const invocationContext = createTestInvocationContext();
      const eventActions = createEventActions({requestedToolConfirmations: {}});
      const context = new Context({
        invocationContext,
        eventActions,
        functionCallId: '__proto__',
      });

      context.requestConfirmation({hint: 'Approve?', payload: {ok: true}});

      expect(
        Object.hasOwn(
          context.eventActions.requestedToolConfirmations,
          '__proto__',
        ),
      ).toBe(true);
      expect(
        Object.getPrototypeOf(context.eventActions.requestedToolConfirmations),
      ).toBe(Object.prototype);
      expect(Object.hasOwn(Object.prototype, 'confirmed')).toBe(false);

      const functionCallEvent = createEvent({
        invocationId: invocationContext.invocationId,
        author: 'agent',
        content: {
          role: 'model',
          parts: [{functionCall: {id: '__proto__', name: 'myTool', args: {}}}],
        },
      });
      const confirmationEvent =
        functionsExportedForTestingOnly.generateRequestConfirmationEvent({
          invocationContext,
          functionCallEvent,
          functionResponseEvent: createEvent({
            invocationId: invocationContext.invocationId,
            author: 'agent',
            actions: context.eventActions,
          }),
        });
      expect(confirmationEvent).toBeDefined();
      const fc = confirmationEvent?.content?.parts?.[0]?.functionCall;
      expect(fc?.args).toMatchObject({
        originalFunctionCall: {id: '__proto__', name: 'myTool'},
        toolConfirmation: {hint: 'Approve?', confirmed: false},
      });
    });

    it('normalizes resumeInputs to a null-prototype object by default and for plain records', () => {
      const invocationContext = createTestInvocationContext();
      const defaultContext = new Context({invocationContext});
      expect(Object.getPrototypeOf(defaultContext.resumeInputs)).toBeNull();
      expect(defaultContext.resumeInputs['toString']).toBeUndefined();

      const plainContext = new Context({
        invocationContext,
        resumeInputs: {k: 'v'},
      });
      expect(Object.getPrototypeOf(plainContext.resumeInputs)).toBeNull();
      expect(plainContext.resumeInputs['k']).toBe('v');
      expect(plainContext.resumeInputs['toString']).toBeUndefined();

      const sharedContext = new Context({
        invocationContext,
        resumeInputs: defaultContext.resumeInputs,
      });
      expect(sharedContext.resumeInputs).toBe(defaultContext.resumeInputs);
    });
  });

  describe('requestConfirmation', () => {
    it('stores a pending ToolConfirmation with hint and payload under functionCallId', () => {
      const context = new Context({
        invocationContext: createTestInvocationContext(),
        functionCallId: 'fc-confirm-1',
      });

      context.requestConfirmation({
        hint: 'Approve transfer of $500?',
        payload: {amount: 500, currency: 'USD'},
      });

      const confirmation =
        context.eventActions.requestedToolConfirmations['fc-confirm-1'];
      expect(confirmation).toBeInstanceOf(ToolConfirmation);
      expect(confirmation).toEqual(
        expect.objectContaining({
          hint: 'Approve transfer of $500?',
          confirmed: false,
          payload: {amount: 500, currency: 'USD'},
        }),
      );
    });

    it('accepts zero arguments and stores a default unconfirmed ToolConfirmation', () => {
      const toolContext = new ToolContext({
        invocationContext: createTestInvocationContext(),
        functionCallId: 'fc-confirm-empty',
      });

      toolContext.requestConfirmation();

      const confirmation =
        toolContext.eventActions.requestedToolConfirmations['fc-confirm-empty'];
      expect(confirmation).toBeInstanceOf(ToolConfirmation);
      expect(confirmation?.confirmed).toBe(false);
      expect(confirmation?.hint).toBe('');
      expect(confirmation?.payload).toBeUndefined();
    });

    it('throws when functionCallId is not set', () => {
      const context = new Context({
        invocationContext: createTestInvocationContext(),
      });

      expect(() => context.requestConfirmation({hint: 'Approve?'})).toThrow(
        'functionCallId is not set.',
      );
    });
  });
});
