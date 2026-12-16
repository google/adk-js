/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  BaseGoogleCredentialsConfig,
  Context,
  createSession,
  GoogleTool,
  type GoogleToolExecuteInput,
  InvocationContext,
  isGoogleAuthClient,
  isGoogleTool,
  LlmAgent,
  PluginManager,
  type ToolExecuteArgument,
} from '@google/adk';
import {Type} from '@google/genai';
import {afterEach, describe, expect, it, vi} from 'vitest';
import {z as z3} from 'zod/v3';
import {z as z4} from 'zod/v4';
import {GoogleOAuthCredentialsImpl} from '../../src/tools/google_credentials.js';

function createTestToolContext(
  params: {
    state?: Record<string, unknown>;
    abortSignal?: AbortSignal;
  } = {},
): Context {
  const session = createSession({
    id: 'google-tool-session',
    appName: 'test-app',
    userId: 'test-user',
    state: params.state,
  });
  const agent = new LlmAgent({name: 'googleAgent', model: 'gemini-2.5-flash'});
  const invocationContext = new InvocationContext({
    invocationId: 'inv-google-1',
    agent,
    session,
    pluginManager: new PluginManager([]),
    abortSignal: params.abortSignal,
  });
  return new Context({
    invocationContext,
    functionCallId: 'fc-google-1',
  });
}

describe('GoogleTool', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('validates name, guard, and optional credentialsConfig', async () => {
    expect(isGoogleTool({})).toBe(false);

    expect(
      () =>
        new GoogleTool({
          name: '',
          description: 'Fails without name',
          execute: async () => ({ok: true}),
        }),
    ).toThrow(/Tool name cannot be empty/);

    const noCredsTool = new GoogleTool({
      name: 'optionalCredsTool',
      description: 'Works without credentialsConfig',
      parameters: z4.object({query: z4.string()}),
      execute: async ({query, credentials}) => ({
        query,
        hasCredentials: credentials !== undefined,
      }),
    });
    expect(isGoogleTool(noCredsTool)).toBe(true);
    await expect(
      noCredsTool.runAsync({
        args: {query: 'ping'},
        toolContext: createTestToolContext(),
      }),
    ).resolves.toEqual({query: 'ping', hasCredentials: false});
  });

  it('strips credentials and settings across schema types', async () => {
    const toolV4 = new GoogleTool({
      name: 'googleV4Tool',
      description: 'Zod v4 tool',
      parameters: z4.object({
        query: z4.string(),
        credentials: z4.string(),
        settings: z4.object({project: z4.string()}),
      }),
      credentialsConfig: new BaseGoogleCredentialsConfig({
        externalAccessTokenKey: 'temp:tok',
      }),
      execute: async ({query}) => ({query}),
    });

    expect(isGoogleTool(toolV4)).toBe(true);
    const v4Props = toolV4._getDeclaration().parameters?.properties ?? {};
    expect(Object.keys(v4Props)).toEqual(['query']);
    expect(toolV4._getDeclaration().parameters?.required).toEqual(['query']);

    const refinedExecuteSpy = vi.fn(async ({query}: {query: string}) => ({
      query,
    }));
    const toolRefinedV4 = new GoogleTool({
      name: 'googleRefinedV4Tool',
      description: 'Refined Zod v4 tool',
      parameters: z4
        .object({
          query: z4.string(),
          credentials: z4.unknown().optional(),
          settings: z4.object({project: z4.string()}).optional(),
        })
        .refine((val) => val.query !== 'forbidden', {
          message: 'Query is forbidden by fullParameters refinement.',
        }),
      credentialsConfig: new BaseGoogleCredentialsConfig({
        externalAccessTokenKey: 'temp:tok',
      }),
      toolSettings: {project: 'adk-project'},
      execute: refinedExecuteSpy,
    });

    const refinedProps =
      toolRefinedV4._getDeclaration().parameters?.properties ?? {};
    expect(Object.keys(refinedProps)).toEqual(['query']);

    await expect(
      toolRefinedV4.runAsync({
        args: {query: 'allowed'},
        toolContext: createTestToolContext({state: {'temp:tok': 'tok-1'}}),
      }),
    ).resolves.toEqual({query: 'allowed'});
    expect(refinedExecuteSpy).toHaveBeenCalledTimes(1);

    const rejectedRefinedResult = await toolRefinedV4.runAsync({
      args: {query: 'forbidden'},
      toolContext: createTestToolContext({state: {'temp:tok': 'tok-1'}}),
    });
    expect(rejectedRefinedResult).toEqual({
      status: 'ERROR',
      error_details: expect.stringContaining(
        'Query is forbidden by fullParameters refinement.',
      ),
    });
    expect(refinedExecuteSpy).toHaveBeenCalledTimes(1);

    const toolV3 = new GoogleTool({
      name: 'googleV3Tool',
      description: 'Zod v3 tool',
      parameters: z3.object({
        itemId: z3.string(),
        credentials: z3.string(),
        settings: z3.string(),
      }),
      credentialsConfig: new BaseGoogleCredentialsConfig({
        externalAccessTokenKey: 'temp:tok',
      }),
      execute: async ({itemId}) => ({itemId}),
    });

    const v3Props = toolV3._getDeclaration().parameters?.properties ?? {};
    expect(Object.keys(v3Props)).toEqual(['itemId']);

    const toolGenai = new GoogleTool({
      name: 'googleGenaiTool',
      description: 'GenAI schema tool',
      parameters: {
        type: Type.OBJECT,
        properties: {
          datasetId: {type: Type.STRING},
          credentials: {type: Type.STRING},
          settings: {type: Type.OBJECT},
        },
        required: ['datasetId', 'credentials', 'settings'],
      },
      credentialsConfig: new BaseGoogleCredentialsConfig({
        externalAccessTokenKey: 'temp:tok',
      }),
      execute: async (args) => args,
    });

    const genaiDecl = toolGenai._getDeclaration();
    expect(Object.keys(genaiDecl.parameters?.properties ?? {})).toEqual([
      'datasetId',
    ]);
    expect(genaiDecl.parameters?.required).toEqual(['datasetId']);
  });

  it('injects resolved credentials and strips forged args', async () => {
    const driveSearchParams = z4.object({
      query: z4.string(),
      credentials: z4.unknown().optional(),
      settings: z4.record(z4.string(), z4.unknown()).optional(),
    });
    interface DriveSearchSettings {
      pageSize?: number;
    }
    let confirmationInput:
      ToolExecuteArgument<typeof driveSearchParams> | undefined;
    let executeInput:
      | GoogleToolExecuteInput<typeof driveSearchParams, DriveSearchSettings>
      | undefined;

    const tool = new GoogleTool<typeof driveSearchParams, DriveSearchSettings>({
      name: 'driveSearch',
      description: 'Searches files.',
      parameters: driveSearchParams,
      credentialsConfig: new BaseGoogleCredentialsConfig({
        externalAccessTokenKey: 'temp:driveToken',
      }),
      toolSettings: {pageSize: 25},
      requireConfirmation: (input) => {
        confirmationInput = input;
        return false;
      },
      execute: async (input) => {
        executeInput = input;
        return {
          query: input.query,
          pageSize: input.settings?.pageSize,
          token: !isGoogleAuthClient(input.credentials)
            ? input.credentials?.token
            : undefined,
        };
      },
    });

    const toolContext = createTestToolContext({
      state: {'temp:driveToken': 'resolved-token'},
    });

    await expect(
      tool.checkRequireConfirmation(
        {
          query: 'direct-check',
          credentials: 'forged-credentials',
          settings: {pageSize: 999},
        },
        toolContext,
      ),
    ).resolves.toBe(false);
    expect(confirmationInput).toEqual({query: 'direct-check'});

    const result = await tool.runAsync({
      args: {
        query: 'quarterly report',
        credentials: 'spoofed-by-model',
        settings: {pageSize: 999},
      },
      toolContext,
    });

    expect(confirmationInput).toEqual({query: 'quarterly report'});
    expect(executeInput?.query).toBe('quarterly report');
    expect(result).toEqual({
      query: 'quarterly report',
      pageSize: 25,
      token: 'resolved-token',
    });
  });

  it('parses Zod transform parameters once without double-parsing transformed values', async () => {
    const transformTool = new GoogleTool({
      name: 'transformCountTool',
      description: 'Converts string count into number.',
      parameters: z4.object({
        count: z4.string().transform(Number),
      }),
      credentialsConfig: new BaseGoogleCredentialsConfig({
        externalAccessTokenKey: 'temp:tok',
      }),
      execute: async ({count}) => ({count, kind: typeof count}),
    });

    const toolContext = createTestToolContext({
      state: {'temp:tok': 'tok-1'},
    });

    await expect(
      transformTool.runAsync({
        args: {count: '42'},
        toolContext,
      }),
    ).resolves.toEqual({count: 42, kind: 'number'});

    const refinedTransformTool = new GoogleTool({
      name: 'refinedTransformCountTool',
      description: 'Validates refined schema with transform and omitted keys.',
      parameters: z4
        .object({
          count: z4.string().transform(Number),
          credentials: z4.unknown().optional(),
        })
        .refine((val) => val.count > 0, {
          message: 'Count must be positive.',
        }),
      credentialsConfig: new BaseGoogleCredentialsConfig({
        externalAccessTokenKey: 'temp:tok',
      }),
      execute: async ({count}) => ({count}),
    });

    await expect(
      refinedTransformTool.runAsync({
        args: {count: '7'},
        toolContext,
      }),
    ).resolves.toEqual({count: 7});

    const invalidRefined = await refinedTransformTool.runAsync({
      args: {count: '0'},
      toolContext,
    });
    expect(invalidRefined).toEqual({
      status: 'ERROR',
      error_details: expect.stringContaining('Count must be positive.'),
    });
  });

  it('executes Zod-typed tools declaring credentials and settings with internal or omitted values', async () => {
    const oauthCreds = new GoogleOAuthCredentialsImpl({
      token: 'oauth-impl-token',
    });
    const configuredTool = new GoogleTool({
      name: 'typedCredsSettingsTool',
      description: 'Declares credentials and settings on its Zod schema.',
      parameters: z4.object({
        query: z4.string(),
        credentials: z4.string(),
        settings: z4.object({project: z4.string()}),
      }),
      credentialsConfig: new BaseGoogleCredentialsConfig({
        credentials: oauthCreds,
      }),
      toolSettings: {project: 'adk-project'},
      execute: async ({query, credentials, settings}) => ({
        query,
        token: !isGoogleAuthClient(credentials)
          ? credentials?.token
          : undefined,
        project: settings?.project,
      }),
    });

    await expect(
      configuredTool.runAsync({
        args: {
          query: 'search',
          credentials: 'forged-string',
          settings: {project: 'forged-project'},
        },
        toolContext: createTestToolContext(),
      }),
    ).resolves.toEqual({
      query: 'search',
      token: 'oauth-impl-token',
      project: 'adk-project',
    });

    const unconfiguredTool = new GoogleTool({
      name: 'typedUnconfiguredTool',
      description: 'Declares credentials and settings when omitted at runtime.',
      parameters: z4.object({
        query: z4.string(),
        credentials: z4.string(),
        settings: z4.object({project: z4.string()}),
      }),
      execute: async ({query, credentials, settings}) => ({
        query,
        hasCredentials: credentials !== undefined,
        hasSettings: settings !== undefined,
      }),
    });

    await expect(
      unconfiguredTool.runAsync({
        args: {query: 'ping'},
        toolContext: createTestToolContext(),
      }),
    ).resolves.toEqual({
      query: 'ping',
      hasCredentials: false,
      hasSettings: false,
    });

    const v3Tool = new GoogleTool({
      name: 'v3TypedTransformTool',
      description: 'Zod v3 tool with transform and declared ignored params.',
      parameters: z3.object({
        count: z3.string().transform(Number),
        credentials: z3.string(),
        settings: z3.string(),
      }),
      credentialsConfig: new BaseGoogleCredentialsConfig({
        credentials: oauthCreds,
      }),
      toolSettings: {project: 'v3-project'},
      execute: async ({count, credentials, settings}) => ({
        count,
        token: !isGoogleAuthClient(credentials)
          ? credentials?.token
          : undefined,
        project: settings?.project,
      }),
    });

    await expect(
      v3Tool.runAsync({
        args: {count: '9', credentials: 'forged', settings: 'forged'},
        toolContext: createTestToolContext(),
      }),
    ).resolves.toEqual({
      count: 9,
      token: 'oauth-impl-token',
      project: 'v3-project',
    });
  });

  it('pauses for confirmation before resolving credentials when requireConfirmation is true', async () => {
    const executeSpy = vi.fn();
    const tool = new GoogleTool({
      name: 'confirmBeforeCredsTool',
      description: 'Requires confirmation before credential lookup',
      parameters: z4.object({query: z4.string()}),
      credentialsConfig: new BaseGoogleCredentialsConfig({
        externalAccessTokenKey: 'temp:tok',
      }),
      requireConfirmation: true,
      execute: executeSpy,
    });

    expect(tool.credentialsManager).toBeDefined();
    if (!tool.credentialsManager) {
      throw new Error('Expected tool.credentialsManager to be defined.');
    }
    const getCredsSpy = vi.spyOn(
      tool.credentialsManager,
      'getValidCredentials',
    );
    const toolContext = createTestToolContext();

    const result = await tool.runAsync({
      args: {query: 'hello'},
      toolContext,
    });

    expect(result).toEqual({
      error: 'This tool call requires confirmation, please approve or reject.',
    });
    expect(getCredsSpy).not.toHaveBeenCalled();
    expect(executeSpy).not.toHaveBeenCalled();
    expect(toolContext.actions.skipSummarization).toBe(true);
    expect(
      Object.keys(toolContext.actions.requestedToolConfirmations),
    ).toHaveLength(1);
  });

  it('aborts before checking confirmation when abortSignal is already aborted', async () => {
    const abortController = new AbortController();
    const cancelReason = new DOMException('Request aborted', 'AbortError');
    abortController.abort(cancelReason);

    const confirmationSpy = vi.fn(() => true);
    const executeSpy = vi.fn();

    const tool = new GoogleTool({
      name: 'abortedBeforeConfirm',
      description: 'Must not prompt confirmation when aborted',
      parameters: z4.object({query: z4.string()}),
      credentialsConfig: new BaseGoogleCredentialsConfig({
        externalAccessTokenKey: 'temp:tok',
      }),
      requireConfirmation: confirmationSpy,
      execute: executeSpy,
    });

    const toolContext = createTestToolContext({
      state: {'temp:tok': 'valid-tok'},
      abortSignal: abortController.signal,
    });

    await expect(
      tool.runAsync({args: {query: 'hello'}, toolContext}),
    ).rejects.toBe(cancelReason);

    expect(confirmationSpy).not.toHaveBeenCalled();
    expect(executeSpy).not.toHaveBeenCalled();
    expect(toolContext.actions.requestedToolConfirmations).toEqual({});
  });

  it('rethrows cancellation that occurs while resolving credentials', async () => {
    const abortController = new AbortController();
    const abortReason = new DOMException(
      'Aborted during refresh',
      'AbortError',
    );
    const executeSpy = vi.fn();

    const creds = new GoogleOAuthCredentialsImpl({
      token: 'expired',
      refreshToken: 'ref-1',
      clientId: 'cid-1',
      clientSecret: 'csec-1',
      expiry: new Date(Date.now() - 60_000),
    });
    vi.spyOn(creds, 'refresh').mockImplementation(async () => {
      abortController.abort(abortReason);
      throw abortReason;
    });

    const tool = new GoogleTool({
      name: 'abortedDuringCreds',
      description: 'Cancels cleanly on abort during credential refresh',
      parameters: z4.object({query: z4.string()}),
      credentialsConfig: new BaseGoogleCredentialsConfig({
        credentials: creds,
      }),
      execute: executeSpy,
    });

    const toolContext = createTestToolContext({
      abortSignal: abortController.signal,
    });

    await expect(
      tool.runAsync({args: {query: 'hello'}, toolContext}),
    ).rejects.toBe(abortReason);
    expect(executeSpy).not.toHaveBeenCalled();
  });

  it('returns pending OAuth message and wraps errors', async () => {
    const oauthTool = new GoogleTool({
      name: 'oauthTool',
      description: 'Requires interactive OAuth',
      credentialsConfig: new BaseGoogleCredentialsConfig({
        clientId: 'cid-1',
        clientSecret: 'csec-1',
        scopes: ['https://www.googleapis.com/auth/gmail.readonly'],
      }),
      execute: async () => ({ok: true}),
    });

    const oauthContext = createTestToolContext();
    const pendingResult = await oauthTool.runAsync({
      args: {},
      toolContext: oauthContext,
    });
    expect(pendingResult).toBe(
      'User authorization is required to access Google services for oauthTool. Please complete the authorization flow.',
    );
    expect(Object.keys(oauthContext.actions.requestedAuthConfigs).length).toBe(
      1,
    );

    const failingTool = new GoogleTool({
      name: 'failingTool',
      description: 'Throws operational error',
      parameters: z4.object({query: z4.string()}),
      credentialsConfig: new BaseGoogleCredentialsConfig({
        externalAccessTokenKey: 'temp:tok',
      }),
      execute: async () => {
        throw new Error('Upstream API returned 503');
      },
    });

    const failingContext = createTestToolContext({
      state: {'temp:tok': 'tok-1'},
    });
    const errorResult = await failingTool.runAsync({
      args: {query: 'fail'},
      toolContext: failingContext,
    });

    expect(errorResult).toEqual({
      status: 'ERROR',
      error_details: expect.stringContaining('Upstream API returned 503'),
    });
  });
});
