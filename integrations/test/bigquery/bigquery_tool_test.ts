/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  Context,
  createSession,
  FunctionTool,
  type GoogleCredentials,
  GoogleCredentialsManager,
  type GoogleOAuthCredentials,
  InvocationContext,
  isFunctionTool,
  isGoogleCredentialsManager,
  isGoogleTool,
  LlmAgent,
  PluginManager,
} from '@google/adk';
import {
  BigQueryCredentialsConfig,
  BigQueryTool,
  BigQueryToolConfig,
  isBigQueryTool,
  WriteMode,
} from '@google/adk-integrations';
import {Type} from '@google/genai';
import {afterEach, describe, expect, it, vi} from 'vitest';
import {z as z3} from 'zod/v3';
import {z as z4} from 'zod/v4';

function createRealContext(
  options: {
    state?: Record<string, unknown>;
    abortSignal?: AbortSignal;
  } = {},
): Context {
  const session = createSession({
    id: 'bq-tool-session',
    appName: 'bq-tool-app',
    userId: 'bq-tool-user',
    state: options.state,
  });
  const agent = new LlmAgent({
    name: 'bqToolTestAgent',
    model: 'gemini-flash-latest',
  });
  const invocationContext = new InvocationContext({
    invocationId: 'inv-bq-tool-1',
    agent,
    session,
    pluginManager: new PluginManager([]),
    abortSignal: options.abortSignal,
  });
  return new Context({
    invocationContext,
    functionCallId: 'fc-bq-tool-1',
  });
}

const sampleParameters = z4.object({param1: z4.string()});

function sampleFunction(args: {
  param1: string;
  credentials?: GoogleCredentials;
}): {result: string; authenticated: boolean} {
  return {
    result: `Success with ${args.param1}`,
    authenticated: args.credentials !== undefined,
  };
}

async function asyncSampleFunction(args: {
  param1: string;
  credentials?: GoogleCredentials;
}): Promise<{result: string; authenticated: boolean}> {
  return {
    result: `Async success with ${args.param1}`,
    authenticated: args.credentials !== undefined,
  };
}

describe('BigQueryTool', () => {
  const credentialsConfig = new BigQueryCredentialsConfig({
    clientId: 'test-client-id',
    clientSecret: 'test-client-secret',
    scopes: ['https://www.googleapis.com/auth/bigquery'],
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  function createSampleTool(
    config?: BigQueryCredentialsConfig,
  ): BigQueryTool<typeof sampleParameters> {
    return new BigQueryTool({
      description: 'Sample tool',
      parameters: sampleParameters,
      execute: sampleFunction,
      credentialsConfig: config,
    });
  }

  it('identifies BigQueryTool instances via isBigQueryTool, isGoogleTool, and isFunctionTool', () => {
    const tool = createSampleTool(credentialsConfig);
    const fnTool = new FunctionTool({
      name: 'plainFn',
      description: 'Plain function tool',
      execute: () => 'ok',
    });

    expect(isBigQueryTool(tool)).toBe(true);
    expect(isGoogleTool(tool)).toBe(true);
    expect(isFunctionTool(tool)).toBe(true);
    expect(isBigQueryTool(fnTool)).toBe(false);
    expect(isBigQueryTool({})).toBe(false);
    expect(isBigQueryTool(null)).toBe(false);
  });

  it('creates a credentials manager and ignores credentials, config, and settings', () => {
    const tool = createSampleTool(credentialsConfig);

    expect(tool.name).toBe('sampleFunction');
    expect(tool.credentialsManager).toBeInstanceOf(GoogleCredentialsManager);
    expect(isGoogleCredentialsManager(tool.credentialsManager)).toBe(true);
    expect(tool.ignoreParams).toContain('credentials');
    expect(tool.ignoreParams).toContain('config');
    expect(tool.ignoreParams).toContain('settings');
  });

  it('has no credentials manager when credentialsConfig is omitted', () => {
    const tool = createSampleTool();

    expect(tool.name).toBe('sampleFunction');
    expect(tool.credentialsManager).toBeUndefined();
  });

  it('rejects an anonymous execute function without a name', () => {
    expect(
      () =>
        new BigQueryTool({
          description: 'Anonymous tool',
          execute: (
            () => () =>
              'ok'
          )(),
        }),
    ).toThrow(/Tool name cannot be empty/);
  });

  it('passes resolved credentials to execute', async () => {
    const tool = createSampleTool(credentialsConfig);
    const toolContext = createRealContext();
    const mockCreds: GoogleOAuthCredentials = {valid: true, token: 'tok'};

    expect(tool.credentialsManager).toBeDefined();
    if (!tool.credentialsManager) {
      throw new Error('Expected credentialsManager to be defined.');
    }
    const getCredsSpy = vi
      .spyOn(tool.credentialsManager, 'getValidCredentials')
      .mockResolvedValue(mockCreds);

    const result = await tool.runAsync({
      args: {param1: 'testValue'},
      toolContext,
    });

    expect(getCredsSpy).toHaveBeenCalledOnce();
    expect(getCredsSpy).toHaveBeenCalledWith(toolContext);
    expect(result).toEqual({
      result: 'Success with testValue',
      authenticated: true,
    });
  });

  it('returns an authorization message while the OAuth2 flow is pending', async () => {
    const execute = vi.fn(sampleFunction);
    const tool = new BigQueryTool({
      name: 'sampleTool',
      description: 'Sample tool',
      parameters: sampleParameters,
      execute,
      credentialsConfig,
    });
    const toolContext = createRealContext();

    if (!tool.credentialsManager) {
      throw new Error('Expected credentialsManager to be defined.');
    }
    const getCredsSpy = vi
      .spyOn(tool.credentialsManager, 'getValidCredentials')
      .mockResolvedValue(undefined);

    const result = await tool.runAsync({
      args: {param1: 'testValue'},
      toolContext,
    });

    expect(getCredsSpy).toHaveBeenCalledOnce();
    expect(getCredsSpy).toHaveBeenCalledWith(toolContext);
    expect(typeof result).toBe('string');
    if (typeof result !== 'string') {
      throw new Error('Expected authorization prompt string.');
    }
    expect(result.toLowerCase()).toContain('authorization is required');
    expect(result).toContain('sampleTool');
    expect(execute).not.toHaveBeenCalled();
  });

  it('passes undefined credentials when no credentials manager exists', async () => {
    const tool = createSampleTool();

    const result = await tool.runAsync({
      args: {param1: 'testValue'},
      toolContext: createRealContext(),
    });

    expect(result).toEqual({
      result: 'Success with testValue',
      authenticated: false,
    });
  });

  it('ignores credentials, config, and settings supplied in model arguments', async () => {
    const expectedSettings = new BigQueryToolConfig({
      writeMode: WriteMode.BLOCKED,
      maxQueryResultRows: 12,
    });
    let receivedConfig: BigQueryToolConfig | undefined;
    let receivedSettings: BigQueryToolConfig | undefined;
    let receivedCredentials: GoogleCredentials | undefined;
    const tool = new BigQueryTool({
      name: 'overrideProtectionTool',
      description: 'Tool testing model argument override protection',
      parameters: sampleParameters,
      toolSettings: expectedSettings,
      execute: ({param1, credentials, settings, config}) => {
        receivedCredentials = credentials;
        receivedSettings = settings;
        receivedConfig = config;
        return {result: `Processed ${param1}`};
      },
    });

    const result = await tool.runAsync({
      args: {
        param1: 'val',
        credentials: {token: 'from-model'},
        config: {writeMode: 'allowed'},
        settings: {writeMode: 'allowed'},
      },
      toolContext: createRealContext(),
    });

    expect(result).toEqual({result: 'Processed val'});
    expect(receivedCredentials).toBeUndefined();
    expect(receivedSettings).toBe(expectedSettings);
    expect(receivedConfig).toBe(expectedSettings);
  });

  it('strips credentials, config, and settings from checkRequireConfirmation', async () => {
    let confirmationInput: Record<string, unknown> | undefined;
    const tool = new BigQueryTool({
      name: 'confirmationStripTool',
      description: 'Checks stripped confirmation input',
      parameters: sampleParameters,
      requireConfirmation: (args) => {
        confirmationInput = args;
        return false;
      },
      execute: ({param1}) => ({param1}),
    });

    const requires = await tool.checkRequireConfirmation(
      {
        param1: 'hello',
        credentials: {token: 'spoofed'},
        config: {writeMode: WriteMode.ALLOWED},
        settings: {writeMode: WriteMode.ALLOWED},
      },
      createRealContext(),
    );

    expect(requires).toBe(false);
    expect(confirmationInput).toEqual({param1: 'hello'});
  });

  it('awaits an async execute function', async () => {
    const tool = new BigQueryTool({
      description: 'Async sample tool',
      parameters: sampleParameters,
      execute: asyncSampleFunction,
      credentialsConfig,
    });
    const mockCreds: GoogleOAuthCredentials = {valid: true, token: 'tok'};
    if (!tool.credentialsManager) {
      throw new Error('Expected credentialsManager to be defined.');
    }
    vi.spyOn(tool.credentialsManager, 'getValidCredentials').mockResolvedValue(
      mockCreds,
    );

    const result = await tool.runAsync({
      args: {param1: 'testValue'},
      toolContext: createRealContext(),
    });

    expect(result).toEqual({
      result: 'Async success with testValue',
      authenticated: true,
    });
  });

  it('returns a structured error when execute throws', async () => {
    function failingFunction(): never {
      throw new Error('Something went wrong');
    }

    const tool = new BigQueryTool({
      description: 'Failing tool',
      execute: failingFunction,
      credentialsConfig,
    });
    if (!tool.credentialsManager) {
      throw new Error('Expected credentialsManager to be defined.');
    }
    vi.spyOn(tool.credentialsManager, 'getValidCredentials').mockResolvedValue({
      valid: true,
      token: 'tok',
    });

    const result = await tool.runAsync({
      args: {param1: 'testValue'},
      toolContext: createRealContext(),
    });

    expect(result).toEqual({
      status: 'ERROR',
      error_details: 'Something went wrong',
    });
  });

  it('returns a structured error when a plain object is thrown', async () => {
    const tool = new BigQueryTool({
      name: 'objectThrower',
      description: 'Throws a plain object',
      execute: () => {
        throw {code: 403, reason: 'accessDenied'};
      },
    });

    const result = await tool.runAsync({
      args: {},
      toolContext: createRealContext(),
    });

    expect(result).toEqual({
      status: 'ERROR',
      error_details: '{"code":403,"reason":"accessDenied"}',
    });
  });

  it('returns a structured error when credential resolution throws', async () => {
    const tool = createSampleTool(credentialsConfig);
    if (!tool.credentialsManager) {
      throw new Error('Expected credentialsManager to be defined.');
    }
    vi.spyOn(tool.credentialsManager, 'getValidCredentials').mockRejectedValue(
      new Error('No access token found'),
    );

    const result = await tool.runAsync({
      args: {param1: 'testValue'},
      toolContext: createRealContext(),
    });

    expect(result).toEqual({
      status: 'ERROR',
      error_details: 'No access token found',
    });
  });

  it('returns a structured error when arguments fail validation', async () => {
    const tool = createSampleTool();

    const result = await tool.runAsync({
      args: {param1: 42},
      toolContext: createRealContext(),
    });

    expect(result).toEqual({
      status: 'ERROR',
      error_details: expect.stringContaining("Error in tool 'sampleFunction'"),
    });
  });

  it('asks for confirmation before resolving credentials when requireConfirmation is set', async () => {
    const execute = vi.fn(sampleFunction);
    const tool = new BigQueryTool({
      name: 'confirmedTool',
      description: 'Tool gated on confirmation',
      parameters: sampleParameters,
      execute,
      credentialsConfig,
      requireConfirmation: true,
    });
    if (!tool.credentialsManager) {
      throw new Error('Expected credentialsManager to be defined.');
    }
    const getCredsSpy = vi.spyOn(
      tool.credentialsManager,
      'getValidCredentials',
    );
    const toolContext = createRealContext();

    const result = await tool.runAsync({
      args: {param1: 'testValue'},
      toolContext,
    });

    expect(result).toEqual({
      error: 'This tool call requires confirmation, please approve or reject.',
    });
    expect(
      Object.keys(toolContext.actions.requestedToolConfirmations),
    ).toHaveLength(1);
    expect(getCredsSpy).not.toHaveBeenCalled();
    expect(execute).not.toHaveBeenCalled();
  });

  it('omits credentials, config, and settings from declarations across Zod v4, Zod v3, and GenAI Schema', () => {
    const v4Tool = new BigQueryTool({
      name: 'complexFunction',
      description:
        'A tool with required, optional, credentials, config, and settings parameters',
      parameters: z4.object({
        requiredParam: z4.string(),
        optionalParam: z4.string().optional(),
        credentials: z4.unknown().optional(),
        config: z4.unknown().optional(),
        settings: z4.unknown().optional(),
      }),
      execute: () => ({success: true}),
      credentialsConfig,
    });

    const declaration = v4Tool._getDeclaration();
    const requiredArgs = declaration.parameters?.required ?? [];
    const properties = declaration.parameters?.properties ?? {};

    expect(requiredArgs).toEqual(['requiredParam']);
    expect(properties['credentials']).toBeUndefined();
    expect(properties['config']).toBeUndefined();
    expect(properties['settings']).toBeUndefined();
    expect(properties['requiredParam']).toBeDefined();
    expect(properties['optionalParam']).toBeDefined();

    const v3Tool = new BigQueryTool({
      name: 'v3ComplexFunction',
      description: 'Zod v3 tool declaring ignored fields',
      parameters: z3.object({
        requiredParam: z3.string(),
        credentials: z3.string(),
        config: z3.string(),
        settings: z3.string(),
      }),
      execute: () => ({success: true}),
    });
    expect(
      Object.keys(v3Tool._getDeclaration().parameters?.properties ?? {}),
    ).toEqual(['requiredParam']);

    const genaiTool = new BigQueryTool({
      name: 'genaiComplexFunction',
      description: 'GenAI schema tool declaring ignored fields',
      parameters: {
        type: Type.OBJECT,
        properties: {
          datasetId: {type: Type.STRING},
          credentials: {type: Type.STRING},
          config: {type: Type.OBJECT},
          settings: {type: Type.OBJECT},
        },
        required: ['datasetId', 'credentials', 'config', 'settings'],
      },
      execute: () => ({success: true}),
    });
    const genaiDecl = genaiTool._getDeclaration();
    expect(Object.keys(genaiDecl.parameters?.properties ?? {})).toEqual([
      'datasetId',
    ]);
    expect(genaiDecl.parameters?.required).toEqual(['datasetId']);
  });

  it('prefers toolSettings over deprecated toolConfig and forwards both settings and config', async () => {
    const settingsValue = new BigQueryToolConfig({
      writeMode: WriteMode.PROTECTED,
      maxQueryResultRows: 15,
    });
    const deprecatedConfigValue = new BigQueryToolConfig({
      writeMode: WriteMode.ALLOWED,
      maxQueryResultRows: 99,
    });
    let receivedConfig: BigQueryToolConfig | undefined;
    let receivedSettings: BigQueryToolConfig | undefined;

    const tool = new BigQueryTool({
      name: 'settingsPrecedenceTool',
      description: 'Prefers toolSettings over toolConfig',
      parameters: sampleParameters,
      toolSettings: settingsValue,
      toolConfig: deprecatedConfigValue,
      execute: ({param1, settings, config}) => {
        receivedSettings = settings;
        receivedConfig = config;
        return {result: `Processed ${param1}`};
      },
    });

    expect(tool.toolSettings).toBe(settingsValue);
    expect(tool.toolConfig).toBe(settingsValue);

    const result = await tool.runAsync({
      args: {param1: 'val'},
      toolContext: createRealContext(),
    });

    expect(result).toEqual({result: 'Processed val'});
    expect(receivedSettings).toBe(settingsValue);
    expect(receivedConfig).toBe(settingsValue);
  });

  it('forwards deprecated toolConfig to execute when toolSettings is omitted', async () => {
    const customConfig = new BigQueryToolConfig({
      writeMode: WriteMode.ALLOWED,
    });
    let receivedConfig: BigQueryToolConfig | undefined;
    let receivedSettings: BigQueryToolConfig | undefined;
    const tool = new BigQueryTool({
      name: 'configTool',
      description: 'Tool accepting config',
      parameters: sampleParameters,
      toolConfig: customConfig,
      execute: ({param1, config, settings}) => {
        receivedConfig = config;
        receivedSettings = settings;
        return {result: `Processed ${param1}`};
      },
    });

    const result = await tool.runAsync({
      args: {param1: 'val'},
      toolContext: createRealContext(),
    });

    expect(result).toEqual({result: 'Processed val'});
    expect(receivedConfig).toBe(customConfig);
    expect(receivedSettings).toBe(customConfig);
    expect(receivedConfig?.writeMode).toBe(WriteMode.ALLOWED);
  });

  it('handles refined Zod v4 schemas with config, strict mode, and single-pass transforms', async () => {
    const toolSettings = new BigQueryToolConfig({
      writeMode: WriteMode.PROTECTED,
      maxQueryResultRows: 10,
    });
    const credsConfig = new BigQueryCredentialsConfig({
      externalAccessTokenKey: 'temp:bqToken',
    });

    let receivedRefinedConfig: BigQueryToolConfig | undefined;
    let receivedRefinedSettings: BigQueryToolConfig | undefined;
    let receivedRefinedCreds: GoogleCredentials | undefined;

    const strictRefinedTool = new BigQueryTool({
      name: 'strictRefinedConfigTool',
      description: 'Strict refined Zod v4 tool with config and transform',
      parameters: z4
        .object({
          count: z4.string().transform(Number),
          config: z4.unknown(),
          credentials: z4.unknown().optional(),
          settings: z4.unknown().optional(),
        })
        .strict()
        .refine((val) => val.count > 0, {
          message: 'Count must be positive.',
        }),
      credentialsConfig: credsConfig,
      toolSettings,
      execute: ({count, config, settings, credentials}) => {
        receivedRefinedConfig = config;
        receivedRefinedSettings = settings;
        receivedRefinedCreds = credentials;
        return {count, kind: typeof count};
      },
    });

    const declProps =
      strictRefinedTool._getDeclaration().parameters?.properties ?? {};
    expect(Object.keys(declProps)).toEqual(['count']);

    const toolContext = createRealContext({
      state: {'temp:bqToken': 'refined-tok'},
    });

    const okResult = await strictRefinedTool.runAsync({
      args: {count: '7'},
      toolContext,
    });
    expect(okResult).toEqual({count: 7, kind: 'number'});
    expect(receivedRefinedConfig).toBe(toolSettings);
    expect(receivedRefinedSettings).toBe(toolSettings);
    expect(receivedRefinedCreds).toEqual(
      expect.objectContaining({token: 'refined-tok'}),
    );

    const refinementFailure = await strictRefinedTool.runAsync({
      args: {count: '0'},
      toolContext,
    });
    expect(refinementFailure).toEqual({
      status: 'ERROR',
      error_details: expect.stringContaining('Count must be positive.'),
    });

    const strictFailure = await strictRefinedTool.runAsync({
      args: {count: '5', unexpectedKey: 'nope'},
      toolContext,
    });
    expect(strictFailure).toEqual({
      status: 'ERROR',
      error_details: expect.stringContaining('unexpectedKey'),
    });

    // Refined strict schema declaring ONLY `config` (without credentials/settings)
    // must not fail strict parsing when GoogleTool injects credentials/settings.
    const configOnlyStrictTool = new BigQueryTool({
      name: 'configOnlyStrictTool',
      description: 'Strict refined schema declaring only config',
      parameters: z4
        .object({
          query: z4.string(),
          config: z4.unknown().optional(),
        })
        .strict()
        .refine((val) => val.query.length > 0, {
          message: 'Query must be non-empty.',
        }),
      toolSettings,
      execute: ({query, config}) => ({
        query,
        writeMode: config?.writeMode,
      }),
    });

    await expect(
      configOnlyStrictTool.runAsync({
        args: {query: 'SELECT 1'},
        toolContext: createRealContext(),
      }),
    ).resolves.toEqual({
      query: 'SELECT 1',
      writeMode: WriteMode.PROTECTED,
    });
  });

  it('propagates abortSignal cancellations instead of returning ERROR payloads', async () => {
    const preAbortedController = new AbortController();
    const preAbortReason = new DOMException('Pre-aborted', 'AbortError');
    preAbortedController.abort(preAbortReason);

    const executeSpy = vi.fn(() => ({ok: true}));
    const tool = new BigQueryTool({
      name: 'cancellableTool',
      description: 'Propagates cancellations',
      parameters: sampleParameters,
      execute: executeSpy,
    });

    await expect(
      tool.runAsync({
        args: {param1: 'val'},
        toolContext: createRealContext({
          abortSignal: preAbortedController.signal,
        }),
      }),
    ).rejects.toBe(preAbortReason);
    expect(executeSpy).not.toHaveBeenCalled();

    const inFlightController = new AbortController();
    const inFlightReason = new DOMException('Aborted in execute', 'AbortError');
    const abortingTool = new BigQueryTool({
      name: 'inFlightCancelTool',
      description: 'Aborts inside execute',
      parameters: sampleParameters,
      execute: async () => {
        inFlightController.abort(inFlightReason);
        throw inFlightReason;
      },
    });

    await expect(
      abortingTool.runAsync({
        args: {param1: 'val'},
        toolContext: createRealContext({
          abortSignal: inFlightController.signal,
        }),
      }),
    ).rejects.toBe(inFlightReason);
  });

  it.each([
    {
      name: 'with provided config',
      inputConfig: new BigQueryToolConfig({
        writeMode: WriteMode.BLOCKED,
        maxQueryResultRows: 50,
      }),
      expectedConfig: new BigQueryToolConfig({
        writeMode: WriteMode.BLOCKED,
        maxQueryResultRows: 50,
      }),
    },
    {
      name: 'with undefined config creates default',
      inputConfig: undefined,
      expectedConfig: new BigQueryToolConfig(),
    },
  ])('initializes toolConfig $name', ({inputConfig, expectedConfig}) => {
    const tool = new BigQueryTool({
      description: 'Config init test tool',
      parameters: sampleParameters,
      execute: sampleFunction,
      toolConfig: inputConfig,
    });

    expect(tool.toolConfig).toEqual(expectedConfig);
    expect(tool.toolSettings).toEqual(expectedConfig);
  });
});
