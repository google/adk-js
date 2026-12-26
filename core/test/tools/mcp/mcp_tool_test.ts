/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  AuthConfig,
  AuthCredential,
  AuthCredentialMissingError,
  AuthCredentialTypes,
  AuthScheme,
  AuthSchemeType,
  BaseToolset,
  Context,
  createEvent,
  createSession,
  CredentialManager,
  type Event,
  FeatureName,
  getFunctionResponses,
  InMemoryCredentialService,
  InputValidationError,
  InvocationContext,
  isBaseAuthenticatedTool,
  isBaseTool,
  LlmAgent,
  type McpHeaderProvider,
  type McpRequireConfirmation,
  MCPSessionManager,
  MCPTool,
  McpTool,
  MCPToolOptions,
  McpToolOptions,
  PluginManager,
  ReadonlyContext,
  REQUEST_CONFIRMATION_FUNCTION_CALL_NAME,
  serviceAccountSchemeCredential,
  ToolConfirmation,
  withTemporaryFeatureOverride,
} from '@google/adk';
import {Type} from '@google/genai';
import {Client} from '@modelcontextprotocol/sdk/client/index.js';
import type {CallToolResult, Tool} from '@modelcontextprotocol/sdk/types.js';
import {context, propagation, ROOT_CONTEXT, trace} from '@opentelemetry/api';
import {AsyncLocalStorageContextManager} from '@opentelemetry/context-async-hooks';
import {W3CTraceContextPropagator} from '@opentelemetry/core';
import {BasicTracerProvider} from '@opentelemetry/sdk-trace-base';
import {afterAll, afterEach, beforeAll, describe, expect, it, vi} from 'vitest';
import {REQUEST_CONFIRMATION_LLM_REQUEST_PROCESSOR} from '../../../src/agents/processors/request_confirmation_llm_request_processor.js';
import {tempInternalStateKey} from '../../../src/sessions/internal_state.js';
// The logger singleton is internal (not part of the public API), so it is
// imported via a relative path to spy on the exact instance the tool uses.
import {logger} from '../../../src/utils/logger.js';
import {
  createServiceAccountConfigFixture,
  stubJsonTokenFetch,
  TEST_RSA_PRIVATE_KEY,
} from '../../auth/service_account_test_utils.js';

describe('MCPTool', () => {
  it('passes abort signal to callTool', async () => {
    const mockTool: Tool = {
      name: 'test-tool',
      description: 'A test tool',
      inputSchema: {type: 'object', properties: {}},
    };

    const mockClient = {
      callTool: vi.fn().mockResolvedValue({content: []}),
      close: vi.fn().mockResolvedValue(undefined),
    } as unknown as Client;

    const mockSessionManager = {
      createSession: vi.fn().mockResolvedValue(mockClient),
      closeSession: vi.fn().mockResolvedValue(undefined),
      getRequestOptions: vi.fn((signal?: AbortSignal) =>
        signal ? {signal} : {},
      ),
    } as unknown as MCPSessionManager;

    const tool = new MCPTool(mockTool, mockSessionManager);

    const controller = new AbortController();
    const signal = controller.signal;

    const invocationContext = {
      abortSignal: signal,
      session: {state: {}},
    } as unknown as InvocationContext;

    const toolContext = new Context({invocationContext});

    await tool.runAsync({args: {}, toolContext});

    expect(mockClient.callTool).toHaveBeenCalledWith(
      {name: 'test-tool', arguments: {}},
      undefined,
      {signal: signal},
    );
  });

  it('uses originalName for callTool when provided', async () => {
    const mockTool: Tool = {
      name: 'prefixed_test-tool',
      description: 'A test tool',
      inputSchema: {type: 'object', properties: {}},
    };

    const mockClient = {
      callTool: vi.fn().mockResolvedValue({content: []}),
      close: vi.fn().mockResolvedValue(undefined),
    } as unknown as Client;

    const mockSessionManager = {
      createSession: vi.fn().mockResolvedValue(mockClient),
      closeSession: vi.fn().mockResolvedValue(undefined),
      getRequestOptions: vi.fn((signal?: AbortSignal) =>
        signal ? {signal} : {},
      ),
    } as unknown as MCPSessionManager;

    const tool = new MCPTool(mockTool, mockSessionManager, 'test-tool');

    const controller = new AbortController();
    const signal = controller.signal;

    const invocationContext = {
      abortSignal: signal,
      session: {state: {}},
    } as unknown as InvocationContext;

    const toolContext = new Context({invocationContext});

    await tool.runAsync({args: {}, toolContext});

    expect(mockClient.callTool).toHaveBeenCalledWith(
      {name: 'test-tool', arguments: {}},
      undefined,
      {signal: signal},
    );
  });

  it('respects abort signal when callTool rejects', async () => {
    const mockTool: Tool = {
      name: 'test-tool',
      description: 'A test tool',
      inputSchema: {type: 'object', properties: {}},
    };

    const mockClient = {
      callTool: vi.fn().mockImplementation((_params, _extra, options) => {
        if (options?.signal?.aborted) {
          return Promise.reject(new Error('Aborted'));
        }
        return Promise.resolve({content: []});
      }),
    } as unknown as Client;

    const mockSessionManager = {
      createSession: vi.fn().mockResolvedValue(mockClient),
      closeSession: vi.fn().mockResolvedValue(undefined),
      getRequestOptions: vi.fn((signal?: AbortSignal) =>
        signal ? {signal} : {},
      ),
    } as unknown as MCPSessionManager;

    const tool = new MCPTool(mockTool, mockSessionManager);

    const controller = new AbortController();
    controller.abort();
    const signal = controller.signal;

    const invocationContext = {
      abortSignal: signal,
      session: {state: {}},
    } as unknown as InvocationContext;

    const toolContext = new Context({invocationContext});

    await expect(tool.runAsync({args: {}, toolContext})).rejects.toThrow(
      'Aborted',
    );
  });

  it('closes session even when callTool throws an error', async () => {
    const mockTool: Tool = {
      name: 'test-tool',
      description: 'A test tool',
      inputSchema: {type: 'object', properties: {}},
    };

    const mockClient = {
      callTool: vi.fn().mockRejectedValue(new Error('Call failed')),
    } as unknown as Client;

    const mockSessionManager = {
      createSession: vi.fn().mockResolvedValue(mockClient),
      closeSession: vi.fn().mockResolvedValue(undefined),
      getRequestOptions: vi.fn((signal?: AbortSignal) =>
        signal ? {signal} : {},
      ),
    } as unknown as MCPSessionManager;

    const tool = new MCPTool(mockTool, mockSessionManager);

    const invocationContext = {
      abortSignal: new AbortController().signal,
      session: {state: {}},
    } as unknown as InvocationContext;

    const toolContext = new Context({invocationContext});

    await expect(tool.runAsync({args: {}, toolContext})).rejects.toThrow(
      'Call failed',
    );

    // Assert that closeSession was still called despite the error
    expect(mockSessionManager.closeSession).toHaveBeenCalledWith(mockClient);
  });

  it('passes stdio timeout and abort signal from sessionManager.getRequestOptions to callTool', async () => {
    const mockTool: Tool = {
      name: 'stdio-tool',
      description: 'An stdio tool',
      inputSchema: {type: 'object', properties: {}},
    };

    const mockClient = {
      callTool: vi.fn().mockResolvedValue({content: []}),
      close: vi.fn().mockResolvedValue(undefined),
    } as unknown as Client;

    const sessionManager = new MCPSessionManager({
      type: 'StdioConnectionParams',
      serverParams: {command: 'test'},
      timeout: 8,
    });
    vi.spyOn(sessionManager, 'createSession').mockResolvedValue(mockClient);
    vi.spyOn(sessionManager, 'closeSession').mockResolvedValue(undefined);

    const tool = new MCPTool(mockTool, sessionManager);
    const controller = new AbortController();
    const invocationContext = {
      abortSignal: controller.signal,
      session: {state: {}},
    } as unknown as InvocationContext;
    const toolContext = new Context({invocationContext});

    await tool.runAsync({args: {query: 'hello'}, toolContext});

    expect(mockClient.callTool).toHaveBeenCalledWith(
      {name: 'stdio-tool', arguments: {query: 'hello'}},
      undefined,
      {signal: controller.signal, timeout: 8000},
    );
  });

  describe('initialization and declaration', () => {
    const sessionManager = new MCPSessionManager({
      type: 'StdioConnectionParams',
      serverParams: {command: 'test'},
    });

    it('initializes BaseTool properties and satisfies isBaseTool', () => {
      const mcpTool: Tool = {
        name: 'test-tool',
        description: 'A test tool',
        inputSchema: {type: 'object', properties: {}},
      };

      const tool = new MCPTool(mcpTool, sessionManager);

      expect(isBaseTool(tool)).toBe(true);
      expect(tool.name).toBe('test-tool');
      expect(tool.description).toBe('A test tool');
      expect(tool.isLongRunning).toBe(false);
    });

    it('defaults description to an empty string when mcpTool.description is undefined', () => {
      const mcpTool: Tool = {
        name: 'undescribed-tool',
        inputSchema: {type: 'object', properties: {}},
      };

      const tool = new MCPTool(mcpTool, sessionManager);

      expect(isBaseTool(tool)).toBe(true);
      expect(tool.name).toBe('undescribed-tool');
      expect(tool.description).toBe('');
    });

    it('builds a FunctionDeclaration with converted inputSchema and outputSchema when JSON_SCHEMA_FOR_FUNC_DECL is disabled', async () => {
      const mcpTool: Tool = {
        name: 'weather-tool',
        description: 'Gets weather for a city',
        inputSchema: {
          type: 'object',
          properties: {
            city: {type: 'string', description: 'City name'},
          },
          required: ['city'],
        },
        outputSchema: {
          type: 'object',
          properties: {
            temperature: {type: 'number'},
          },
          required: ['temperature'],
        },
      };

      const tool = new MCPTool(mcpTool, sessionManager);

      await withTemporaryFeatureOverride(
        FeatureName.JSON_SCHEMA_FOR_FUNC_DECL,
        false,
        () => {
          expect(tool._getDeclaration()).toEqual({
            name: 'weather-tool',
            description: 'Gets weather for a city',
            parameters: {
              type: Type.OBJECT,
              properties: {
                city: {type: Type.STRING, description: 'City name'},
              },
              required: ['city'],
            },
            response: {
              type: Type.OBJECT,
              properties: {
                temperature: {type: Type.NUMBER},
              },
              required: ['temperature'],
            },
          });
        },
      );
    });

    it('leaves response undefined in FunctionDeclaration when outputSchema is omitted and JSON_SCHEMA_FOR_FUNC_DECL is disabled', async () => {
      const mcpTool: Tool = {
        name: 'simple-tool',
        inputSchema: {
          type: 'object',
          properties: {},
        },
      };

      const tool = new MCPTool(mcpTool, sessionManager);

      await withTemporaryFeatureOverride(
        FeatureName.JSON_SCHEMA_FOR_FUNC_DECL,
        false,
        () => {
          expect(tool._getDeclaration()).toEqual({
            name: 'simple-tool',
            description: '',
            parameters: {
              type: Type.OBJECT,
              properties: {},
            },
            response: undefined,
          });
        },
      );
    });

    it('emits parametersJsonSchema and omits responseJsonSchema when outputSchema is absent', () => {
      const inputSchema: Tool['inputSchema'] = {
        type: 'object',
        properties: {query: {type: 'string'}},
        required: ['query'],
      };
      const tool = new McpTool({
        mcpTool: {
          name: 'searchTool',
          inputSchema,
        },
        mcpSessionManager: sessionManager,
      });

      const declaration = tool._getDeclaration();
      expect(declaration).toEqual({
        name: 'searchTool',
        description: '',
        parametersJsonSchema: inputSchema,
      });
      expect(Object.hasOwn(declaration, 'responseJsonSchema')).toBe(false);
    });

    it('emits parametersJsonSchema and responseJsonSchema for a small outputSchema by default', () => {
      const inputSchema: Tool['inputSchema'] = {
        type: 'object',
        properties: {city: {type: 'string'}},
      };
      const outputSchema: NonNullable<Tool['outputSchema']> = {
        type: 'object',
        properties: {temperature: {type: 'number'}},
        required: ['temperature'],
      };
      const tool = new McpTool({
        mcpTool: {
          name: 'smallOutputTool',
          description: 'Returns city weather',
          inputSchema,
          outputSchema,
        },
        mcpSessionManager: sessionManager,
      });

      expect(tool._getDeclaration()).toEqual({
        name: 'smallOutputTool',
        description: 'Returns city weather',
        parametersJsonSchema: inputSchema,
        responseJsonSchema: outputSchema,
      });
    });

    function buildOutputSchemaOfLength(
      targetLength: number,
      fillChar = 'a',
    ): NonNullable<Tool['outputSchema']> {
      const base: NonNullable<Tool['outputSchema']> = {
        type: 'object',
        properties: {payload: {type: 'string', description: ''}},
      };
      const overhead = JSON.stringify(base).length;
      const unitsPerChar = fillChar.length;
      const repeatCount = Math.floor((targetLength - overhead) / unitsPerChar);
      const remainder = (targetLength - overhead) % unitsPerChar;
      const description = fillChar.repeat(repeatCount) + 'x'.repeat(remainder);
      return {
        type: 'object',
        properties: {payload: {type: 'string', description}},
      };
    }

    it('enforces the exact 16,384 UTF-16 code unit cap for ASCII and non-ASCII output schemas', () => {
      const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => {});
      try {
        const exactAscii = buildOutputSchemaOfLength(16 * 1024, 'a');
        expect(JSON.stringify(exactAscii).length).toBe(16 * 1024);
        const exactAsciiTool = new McpTool({
          mcpTool: {
            name: 'exactAsciiCapTool',
            inputSchema: {type: 'object', properties: {}},
            outputSchema: exactAscii,
          },
          mcpSessionManager: sessionManager,
        });
        expect(exactAsciiTool._getDeclaration().responseJsonSchema).toEqual(
          exactAscii,
        );
        expect(warnSpy).not.toHaveBeenCalled();

        const overAscii = buildOutputSchemaOfLength(16 * 1024 + 1, 'a');
        expect(JSON.stringify(overAscii).length).toBe(16 * 1024 + 1);
        const overAsciiTool = new McpTool({
          mcpTool: {
            name: 'overAsciiCapTool',
            inputSchema: {type: 'object', properties: {}},
            outputSchema: overAscii,
          },
          mcpSessionManager: sessionManager,
        });
        expect(
          overAsciiTool._getDeclaration().responseJsonSchema,
        ).toBeUndefined();
        expect(warnSpy).toHaveBeenCalledTimes(1);

        // Supplementary-plane emoji occupies 2 UTF-16 code units each.
        const exactEmoji = buildOutputSchemaOfLength(16 * 1024, '😀');
        expect(JSON.stringify(exactEmoji).length).toBe(16 * 1024);
        const exactEmojiTool = new McpTool({
          mcpTool: {
            name: 'exactEmojiCapTool',
            inputSchema: {type: 'object', properties: {}},
            outputSchema: exactEmoji,
          },
          mcpSessionManager: sessionManager,
        });
        expect(exactEmojiTool._getDeclaration().responseJsonSchema).toEqual(
          exactEmoji,
        );

        const overEmoji = buildOutputSchemaOfLength(16 * 1024 + 2, '😀');
        expect(JSON.stringify(overEmoji).length).toBe(16 * 1024 + 2);
        const overEmojiTool = new McpTool({
          mcpTool: {
            name: 'overEmojiCapTool',
            inputSchema: {type: 'object', properties: {}},
            outputSchema: overEmoji,
          },
          mcpSessionManager: sessionManager,
        });
        expect(
          overEmojiTool._getDeclaration().responseJsonSchema,
        ).toBeUndefined();
        expect(warnSpy).toHaveBeenCalledTimes(2);
      } finally {
        warnSpy.mockRestore();
      }
    });

    it('honors includeOutputSchema true and false overrides', () => {
      const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => {});
      try {
        const oversizedSchema = buildOutputSchemaOfLength(16 * 1024 + 50, 'a');
        const forceInclude = new McpTool({
          mcpTool: {
            name: 'forceIncludeOutputTool',
            inputSchema: {type: 'object', properties: {}},
            outputSchema: oversizedSchema,
          },
          mcpSessionManager: sessionManager,
          includeOutputSchema: true,
        });
        expect(forceInclude._getDeclaration().responseJsonSchema).toEqual(
          oversizedSchema,
        );
        expect(warnSpy).not.toHaveBeenCalled();

        const forceExclude = new McpTool({
          mcpTool: {
            name: 'forceExcludeOutputTool',
            inputSchema: {type: 'object', properties: {}},
            outputSchema: {
              type: 'object',
              properties: {ok: {type: 'boolean'}},
            },
          },
          mcpSessionManager: sessionManager,
          includeOutputSchema: false,
        });
        const excludedDecl = forceExclude._getDeclaration();
        expect(Object.hasOwn(excludedDecl, 'responseJsonSchema')).toBe(false);
      } finally {
        warnSpy.mockRestore();
      }
    });

    it('warns once per server tool name across toolNamePrefix proxies and logs debug afterwards', async () => {
      const oversizedSchema = buildOutputSchemaOfLength(16 * 1024 + 100, 'a');
      const unprefixed = new McpTool({
        mcpTool: {
          name: 'sharedServerOversizedTool',
          inputSchema: {type: 'object', properties: {}},
          outputSchema: oversizedSchema,
        },
        mcpSessionManager: sessionManager,
      });
      class SingleToolToolset extends BaseToolset {
        override async getTools() {
          return [unprefixed];
        }
      }
      const [prefixedProxy] = await new SingleToolToolset({
        toolNamePrefix: 'ops',
      }).getToolsWithPrefix();

      const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => {});
      const debugSpy = vi.spyOn(logger, 'debug').mockImplementation(() => {});
      try {
        expect(unprefixed._getDeclaration().responseJsonSchema).toBeUndefined();
        expect(
          prefixedProxy?._getDeclaration()?.responseJsonSchema,
        ).toBeUndefined();

        expect(warnSpy).toHaveBeenCalledTimes(1);
        expect(warnSpy).toHaveBeenCalledWith(
          expect.stringContaining("MCP tool 'sharedServerOversizedTool'"),
        );
        expect(debugSpy).toHaveBeenCalledTimes(1);
        expect(debugSpy).toHaveBeenCalledWith(
          expect.stringContaining("MCP tool 'ops_sharedServerOversizedTool'"),
        );
      } finally {
        warnSpy.mockRestore();
        debugSpy.mockRestore();
      }
    });

    it('converts oneOf discriminated unions in FunctionDeclaration (issue #1504)', () => {
      const mcpTool: Tool = {
        name: 'create_user',
        description: 'Create a user with address and pet',
        inputSchema: {
          type: 'object',
          $defs: {
            Address: {
              type: 'object',
              title: 'Address',
              properties: {
                street: {type: 'string'},
                city: {type: 'string'},
              },
              required: ['street', 'city'],
            },
            Cat: {
              type: 'object',
              properties: {
                kind: {const: 'cat', type: 'string'},
                lives: {type: 'integer'},
              },
              required: ['kind', 'lives'],
            },
            Dog: {
              type: 'object',
              properties: {
                kind: {const: 'dog', type: 'string'},
                good: {type: 'boolean'},
              },
              required: ['kind', 'good'],
            },
          },
          properties: {
            name: {type: 'string'},
            address: {$ref: '#/$defs/Address'},
            pet: {
              oneOf: [{$ref: '#/$defs/Cat'}, {$ref: '#/$defs/Dog'}],
              discriminator: {propertyName: 'kind'},
            },
          },
          required: ['name', 'address', 'pet'],
        } as unknown as Tool['inputSchema'],
      };

      const tool = new MCPTool(mcpTool, sessionManager);

      expect(tool._getDeclaration()).toEqual({
        name: 'create_user',
        description: 'Create a user with address and pet',
        parameters: {
          type: Type.OBJECT,
          properties: {
            name: {type: Type.STRING},
            address: {
              type: Type.OBJECT,
              properties: {
                street: {type: Type.STRING},
                city: {type: Type.STRING},
              },
              required: ['street', 'city'],
            },
            pet: {
              anyOf: [
                {
                  type: Type.OBJECT,
                  properties: {
                    kind: {type: Type.STRING, enum: ['cat']},
                    lives: {type: Type.INTEGER},
                  },
                  required: ['kind', 'lives'],
                },
                {
                  type: Type.OBJECT,
                  properties: {
                    kind: {type: Type.STRING, enum: ['dog']},
                    good: {type: Type.BOOLEAN},
                  },
                  required: ['kind', 'good'],
                },
              ],
            },
          },
          required: ['name', 'address', 'pet'],
        },
        response: undefined,
      });
    });
  });

  describe('authentication', () => {
    const authTool: Tool = {
      name: 'auth-tool',
      description: 'A tool behind auth',
      inputSchema: {type: 'object', properties: {}},
    };

    const oauth2Scheme: AuthScheme = {
      type: AuthSchemeType.OAUTH2,
      flows: {
        authorizationCode: {
          authorizationUrl: 'https://example.com/auth',
          tokenUrl: 'https://example.com/token',
          scopes: {read: 'Read access'},
        },
      },
    };

    const oauth2Credential: AuthCredential = {
      authType: AuthCredentialTypes.OAUTH2,
      oauth2: {clientId: 'client-id', clientSecret: 'client-secret'},
    };

    const oauth2AuthConfig: AuthConfig = {
      authScheme: oauth2Scheme,
      rawAuthCredential: oauth2Credential,
      credentialKey: 'mcp-oauth2-key',
    };

    const apiKeyScheme: AuthScheme = {
      type: AuthSchemeType.API_KEY,
      in: 'header',
      name: 'X-Custom-Key',
    };

    const apiKeyCredential: AuthCredential = {
      authType: AuthCredentialTypes.API_KEY,
      apiKey: 'api-key-1',
    };

    function createMocks() {
      const client = {
        callTool: vi.fn().mockResolvedValue({content: []}),
        close: vi.fn().mockResolvedValue(undefined),
      };
      const sessionManager = {
        createSession: vi.fn().mockResolvedValue(client),
        closeSession: vi.fn().mockResolvedValue(undefined),
        getRequestOptions: vi.fn(() => ({})),
      };
      return {
        client,
        sessionManager,
        mcpSessionManager: sessionManager as unknown as MCPSessionManager,
      };
    }

    function createToolContext(
      options: {
        state?: Record<string, unknown>;
        credentialService?: InMemoryCredentialService;
      } = {},
    ): Context {
      const invocationContext = {
        abortSignal: new AbortController().signal,
        session: createSession({
          id: 'session-1',
          appName: 'test-app',
          userId: 'user-1',
          state: options.state ?? {},
        }),
        credentialService:
          options.credentialService ?? new InMemoryCredentialService(),
      } as unknown as InvocationContext;
      return new Context({invocationContext, functionCallId: 'call-1'});
    }

    function bearerAuthConfig(rawAuthCredential?: AuthCredential): AuthConfig {
      return {
        authScheme: {type: AuthSchemeType.HTTP, scheme: 'bearer'},
        rawAuthCredential,
        credentialKey: 'mcp-test-key',
      };
    }

    function requestedCredentialKey(toolContext: Context): string | undefined {
      return toolContext.eventActions.requestedAuthConfigs['call-1']
        ?.credentialKey;
    }

    afterEach(() => {
      vi.unstubAllGlobals();
      vi.restoreAllMocks();
    });

    it('opens the session without headers when the tool has no authConfig', async () => {
      const {client, sessionManager, mcpSessionManager} = createMocks();
      const tool = new MCPTool({mcpTool: authTool, mcpSessionManager});

      await tool.runAsync({args: {q: 'x'}, toolContext: createToolContext()});

      expect(sessionManager.createSession).toHaveBeenCalledWith(undefined);
      expect(client.callTool).toHaveBeenCalledWith(
        {name: 'auth-tool', arguments: {q: 'x'}},
        undefined,
        {},
      );
      expect(sessionManager.closeSession).toHaveBeenCalledWith(client);
    });

    it('requests a credential and opens no session when none is available', async () => {
      const {sessionManager, mcpSessionManager} = createMocks();
      const tool = new MCPTool({
        mcpTool: authTool,
        mcpSessionManager,
        authConfig: oauth2AuthConfig,
      });
      const toolContext = createToolContext();

      const result = await tool.runAsync({args: {}, toolContext});

      expect(isBaseAuthenticatedTool(tool)).toBe(true);
      expect(isBaseTool(tool)).toBe(true);
      expect(result).toBe('Pending User Authorization.');
      expect(requestedCredentialKey(toolContext)).toBe('mcp-oauth2-key');
      expect(sessionManager.createSession).not.toHaveBeenCalled();
    });

    it('sends a stored OAuth2 access token as a Bearer header', async () => {
      const {client, sessionManager, mcpSessionManager} = createMocks();
      const credentialService = new InMemoryCredentialService();
      const toolContext = createToolContext({credentialService});
      await credentialService.saveCredential(
        {
          ...oauth2AuthConfig,
          exchangedAuthCredential: {
            authType: AuthCredentialTypes.OAUTH2,
            oauth2: {accessToken: 'oauth-token'},
          },
        },
        toolContext,
      );
      const tool = new MCPTool({
        mcpTool: authTool,
        mcpSessionManager,
        authConfig: oauth2AuthConfig,
      });

      await tool.runAsync({args: {q: 'x'}, toolContext});

      expect(requestedCredentialKey(toolContext)).toBeUndefined();
      expect(sessionManager.createSession).toHaveBeenCalledWith({
        Authorization: 'Bearer oauth-token',
      });
      expect(client.callTool).toHaveBeenCalledWith(
        {name: 'auth-tool', arguments: {q: 'x'}},
        undefined,
        {},
      );
    });

    it('sends no header for an OAuth2 credential without an access token', async () => {
      const {sessionManager, mcpSessionManager} = createMocks();
      vi.spyOn(logger, 'error').mockImplementation(() => {});
      const toolContext = createToolContext({
        state: {
          [tempInternalStateKey('auth_mcp-oauth2-key')]: {
            authType: AuthCredentialTypes.OAUTH2,
            oauth2: {clientId: 'client-id'},
            http: {scheme: 'bearer', credentials: {token: 'unrelated-token'}},
          },
        },
      });
      const tool = new MCPTool({
        mcpTool: authTool,
        mcpSessionManager,
        authConfig: oauth2AuthConfig,
      });

      await tool.runAsync({args: {}, toolContext});

      expect(sessionManager.createSession).toHaveBeenCalledWith(undefined);
    });

    it.each([
      {
        label: 'a bearer token as a Bearer header',
        scheme: 'bearer',
        credentials: {token: 'bearer-token'},
        expected: {Authorization: 'Bearer bearer-token'},
      },
      {
        label: 'basic credentials as a base64 Basic header',
        scheme: 'basic',
        credentials: {username: 'user', password: 'pass'},
        expected: {Authorization: 'Basic dXNlcjpwYXNz'},
      },
      {
        label: 'a token for another scheme with that scheme name',
        scheme: 'Token',
        credentials: {token: 'abc'},
        expected: {Authorization: 'Token abc'},
      },
    ])('sends $label', async ({scheme, credentials, expected}) => {
      const {sessionManager, mcpSessionManager} = createMocks();
      const tool = new MCPTool({
        mcpTool: authTool,
        mcpSessionManager,
        authConfig: bearerAuthConfig({
          authType: AuthCredentialTypes.HTTP,
          http: {scheme, credentials},
        }),
      });

      await tool.runAsync({args: {}, toolContext: createToolContext()});

      expect(sessionManager.createSession).toHaveBeenCalledWith(expected);
    });

    it('sends no header for basic auth without a password', async () => {
      const {sessionManager, mcpSessionManager} = createMocks();
      const tool = new MCPTool({
        mcpTool: authTool,
        mcpSessionManager,
        authConfig: bearerAuthConfig({
          authType: AuthCredentialTypes.HTTP,
          http: {scheme: 'basic', credentials: {username: 'user'}},
        }),
      });

      await tool.runAsync({args: {}, toolContext: createToolContext()});

      expect(sessionManager.createSession).toHaveBeenCalledWith(undefined);
    });

    it('sends only the additionalHeaders of an HTTP credential with no credentials field', async () => {
      const {sessionManager, mcpSessionManager} = createMocks();
      const toolContext = createToolContext({
        state: {
          [tempInternalStateKey('auth_mcp-test-key')]: {
            authType: AuthCredentialTypes.HTTP,
            http: {scheme: 'bearer', additionalHeaders: {'X-Tenant': 't-1'}},
          },
        },
      });
      const tool = new MCPTool({
        mcpTool: authTool,
        mcpSessionManager,
        authConfig: bearerAuthConfig(),
      });

      await tool.runAsync({args: {}, toolContext});

      expect(sessionManager.createSession).toHaveBeenCalledWith({
        'X-Tenant': 't-1',
      });
    });

    it('adds the HTTP additionalHeaders to the auth header', async () => {
      const {sessionManager, mcpSessionManager} = createMocks();
      const tool = new MCPTool({
        mcpTool: authTool,
        mcpSessionManager,
        authConfig: bearerAuthConfig({
          authType: AuthCredentialTypes.HTTP,
          http: {
            scheme: 'bearer',
            credentials: {token: 'bearer-token'},
            additionalHeaders: {'X-Tenant': 'tenant-1'},
          },
        }),
      });

      await tool.runAsync({args: {}, toolContext: createToolContext()});

      expect(sessionManager.createSession).toHaveBeenCalledWith({
        'Authorization': 'Bearer bearer-token',
        'X-Tenant': 'tenant-1',
      });
    });

    it('lets an additional header replace the auth header of the same name in any casing', async () => {
      const {sessionManager, mcpSessionManager} = createMocks();
      const tool = new MCPTool({
        mcpTool: authTool,
        mcpSessionManager,
        authConfig: bearerAuthConfig({
          authType: AuthCredentialTypes.HTTP,
          http: {
            scheme: 'bearer',
            credentials: {token: 'bearer-token'},
            additionalHeaders: {authorization: 'Custom override'},
          },
        }),
      });

      await tool.runAsync({args: {}, toolContext: createToolContext()});

      expect(sessionManager.createSession).toHaveBeenCalledWith({
        authorization: 'Custom override',
      });
    });

    it('sends an API key in the header named by the apiKey scheme', async () => {
      const {sessionManager, mcpSessionManager} = createMocks();
      const tool = new MCPTool({
        mcpTool: authTool,
        mcpSessionManager,
        authConfig: {
          authScheme: apiKeyScheme,
          rawAuthCredential: apiKeyCredential,
          credentialKey: 'mcp-api-key',
        },
      });

      await tool.runAsync({args: {}, toolContext: createToolContext()});

      expect(sessionManager.createSession).toHaveBeenCalledWith({
        'X-Custom-Key': 'api-key-1',
      });
    });

    it('rejects an API key outside the header and opens no session', async () => {
      const {sessionManager, mcpSessionManager} = createMocks();
      const tool = new MCPTool({
        mcpTool: authTool,
        mcpSessionManager,
        authConfig: {
          authScheme: {type: AuthSchemeType.API_KEY, in: 'query', name: 'key'},
          rawAuthCredential: apiKeyCredential,
          credentialKey: 'mcp-api-key',
        },
      });

      await expect(
        tool.runAsync({args: {}, toolContext: createToolContext()}),
      ).rejects.toThrow(
        "MCPTool only supports header-based API key authentication. Configured location: 'query'.",
      );
      expect(sessionManager.createSession).not.toHaveBeenCalled();
    });

    it('rejects an API key sent in a cookie and opens no session', async () => {
      const {sessionManager, mcpSessionManager} = createMocks();
      const tool = new MCPTool({
        mcpTool: authTool,
        mcpSessionManager,
        authConfig: {
          authScheme: {type: AuthSchemeType.API_KEY, in: 'cookie', name: 'key'},
          rawAuthCredential: apiKeyCredential,
          credentialKey: 'mcp-api-key',
        },
      });

      await expect(
        tool.runAsync({args: {}, toolContext: createToolContext()}),
      ).rejects.toThrow(
        "MCPTool only supports header-based API key authentication. Configured location: 'cookie'.",
      );
      expect(sessionManager.createSession).not.toHaveBeenCalled();
    });

    it('rejects an apiKey scheme with a blank header name and opens no session', async () => {
      const {sessionManager, mcpSessionManager} = createMocks();
      const tool = new MCPTool({
        mcpTool: authTool,
        mcpSessionManager,
        authConfig: {
          authScheme: {type: AuthSchemeType.API_KEY, in: 'header', name: '  '},
          rawAuthCredential: apiKeyCredential,
          credentialKey: 'mcp-api-key',
        },
      });

      await expect(
        tool.runAsync({args: {}, toolContext: createToolContext()}),
      ).rejects.toThrow(
        'MCPTool needs a header name in the apiKey auth scheme to send an API key credential.',
      );
      expect(sessionManager.createSession).not.toHaveBeenCalled();
    });

    it('rejects an API key credential without an apiKey scheme', async () => {
      const {sessionManager, mcpSessionManager} = createMocks();
      const tool = new MCPTool({
        mcpTool: authTool,
        mcpSessionManager,
        authConfig: bearerAuthConfig(apiKeyCredential),
      });

      await expect(
        tool.runAsync({args: {}, toolContext: createToolContext()}),
      ).rejects.toThrow(
        "MCPTool needs an apiKey auth scheme to send an API key credential, but the auth scheme type is 'http'.",
      );
      expect(sessionManager.createSession).not.toHaveBeenCalled();
    });

    it('warns and sends no header when getAuthCredential returns a service account credential', async () => {
      const {sessionManager, mcpSessionManager} = createMocks();
      const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => {});
      const unexchangedServiceAccountCredential: AuthCredential = {
        authType: AuthCredentialTypes.SERVICE_ACCOUNT,
        serviceAccount: {scopes: ['https://example.com/scope']},
      };
      vi.spyOn(
        CredentialManager.prototype,
        'getAuthCredential',
      ).mockResolvedValueOnce(unexchangedServiceAccountCredential);
      const tool = new MCPTool({
        mcpTool: authTool,
        mcpSessionManager,
        authConfig: {
          authScheme: {
            type: AuthSchemeType.OAUTH2,
            flows: {
              clientCredentials: {
                tokenUrl: 'https://example.com/token',
                scopes: {},
              },
            },
          },
          rawAuthCredential: unexchangedServiceAccountCredential,
          credentialKey: 'mcp-service-account',
        },
      });

      await tool.runAsync({args: {}, toolContext: createToolContext()});

      expect(sessionManager.createSession).toHaveBeenCalledWith(undefined);
      expect(warnSpy).toHaveBeenCalledWith(
        'Service account credentials should be exchanged before MCP session creation.',
      );
    });

    it('exchanges a service account credential via default ServiceAccountCredentialExchanger and sends a Bearer header', async () => {
      const {sessionManager, mcpSessionManager} = createMocks();
      const fetchMock = stubJsonTokenFetch('mcp-sa-token');
      const [authScheme, rawAuthCredential] = serviceAccountSchemeCredential(
        createServiceAccountConfigFixture({
          privateKey: TEST_RSA_PRIVATE_KEY,
          tokenUri: 'https://8.8.8.8/token',
        }),
      );
      const tool = new MCPTool({
        mcpTool: authTool,
        mcpSessionManager,
        authConfig: {
          authScheme,
          rawAuthCredential,
          credentialKey: 'mcp-service-account-default',
        },
      });

      await tool.runAsync({args: {}, toolContext: createToolContext()});

      expect(sessionManager.createSession).toHaveBeenCalledWith({
        Authorization: 'Bearer mcp-sa-token',
      });
      expect(fetchMock).toHaveBeenCalledTimes(1);
    });

    it('propagates AuthCredentialMissingError without opening an MCP session when default service account exchange fails', async () => {
      const {sessionManager, mcpSessionManager} = createMocks();
      const [authScheme, rawAuthCredential] = serviceAccountSchemeCredential(
        createServiceAccountConfigFixture({tokenUri: 'https://8.8.8.8/token'}),
      );
      const tool = new MCPTool({
        mcpTool: authTool,
        mcpSessionManager,
        authConfig: {
          authScheme,
          rawAuthCredential,
          credentialKey: 'mcp-service-account-unexchanged',
        },
      });

      await expect(
        tool.runAsync({args: {}, toolContext: createToolContext()}),
      ).rejects.toBeInstanceOf(AuthCredentialMissingError);
      expect(sessionManager.createSession).not.toHaveBeenCalled();
    });

    describe('authScheme and authCredential options', () => {
      it('sends the header for an authScheme and authCredential', async () => {
        const {sessionManager, mcpSessionManager} = createMocks();
        const tool = new MCPTool({
          mcpTool: authTool,
          mcpSessionManager,
          authScheme: apiKeyScheme,
          authCredential: apiKeyCredential,
        });

        await tool.runAsync({args: {}, toolContext: createToolContext()});

        expect(isBaseAuthenticatedTool(tool)).toBe(true);
        expect(sessionManager.createSession).toHaveBeenCalledWith({
          'X-Custom-Key': 'api-key-1',
        });
      });

      it('uses the given credentialKey', async () => {
        const {mcpSessionManager} = createMocks();
        const tool = new MCPTool({
          mcpTool: authTool,
          mcpSessionManager,
          authScheme: oauth2Scheme,
          authCredential: oauth2Credential,
          credentialKey: 'custom-key',
        });
        const toolContext = createToolContext();

        await tool.runAsync({args: {}, toolContext});

        expect(requestedCredentialKey(toolContext)).toBe('custom-key');
      });

      it('derives a credentialKey that ignores the transient OAuth2 fields', async () => {
        const {mcpSessionManager} = createMocks();
        const keyFor = async (credential: AuthCredential) => {
          const toolContext = createToolContext();
          await new MCPTool({
            mcpTool: authTool,
            mcpSessionManager,
            authScheme: oauth2Scheme,
            authCredential: credential,
          }).runAsync({args: {}, toolContext});
          return requestedCredentialKey(toolContext);
        };

        const plainKey = await keyFor(oauth2Credential);
        const withTokenKey = await keyFor({
          ...oauth2Credential,
          oauth2: {
            ...oauth2Credential.oauth2,
            state: 'state-1',
            accessToken: 'token-1',
          },
        });
        const otherClientKey = await keyFor({
          ...oauth2Credential,
          oauth2: {clientId: 'other-client', clientSecret: 'client-secret'},
        });

        expect(plainKey).toMatch(/^adk_oauth2_[0-9a-f]+_oauth2_[0-9a-f]+$/);
        expect(withTokenKey).toBe(plainKey);
        expect(otherClientKey).not.toBe(plainKey);
      });

      it('rejects authConfig given together with authScheme', () => {
        const {mcpSessionManager} = createMocks();

        expect(
          () =>
            new MCPTool({
              mcpTool: authTool,
              mcpSessionManager,
              authConfig: oauth2AuthConfig,
              authScheme: oauth2Scheme,
            }),
        ).toThrow(
          'MCPTool takes either authConfig or authScheme, authCredential and credentialKey, not both.',
        );
      });

      it('rejects authCredential without authScheme', () => {
        const {mcpSessionManager} = createMocks();

        expect(
          () =>
            new MCPTool({
              mcpTool: authTool,
              mcpSessionManager,
              authCredential: apiKeyCredential,
            }),
        ).toThrow(
          'MCPTool needs an authScheme when authCredential or credentialKey is set.',
        );
      });
    });

    it('builds the same tool from the positional and options constructors', async () => {
      const prefixedTool: Tool = {...authTool, name: 'prefix_auth-tool'};
      const positional = createMocks();
      const options = createMocks();

      const fromPositional = new MCPTool(
        prefixedTool,
        positional.mcpSessionManager,
        'auth-tool',
      );
      const fromOptions = new MCPTool({
        mcpTool: prefixedTool,
        mcpSessionManager: options.mcpSessionManager,
        originalName: 'auth-tool',
      });
      await fromPositional.runAsync({
        args: {},
        toolContext: createToolContext(),
      });
      await fromOptions.runAsync({args: {}, toolContext: createToolContext()});

      expect(fromOptions.name).toBe(fromPositional.name);
      expect(fromOptions.description).toBe(fromPositional.description);
      expect(fromOptions._getDeclaration()).toEqual(
        fromPositional._getDeclaration(),
      );
      expect(options.client.callTool.mock.calls).toEqual(
        positional.client.callTool.mock.calls,
      );
      expect(options.client.callTool).toHaveBeenCalledWith(
        {name: 'auth-tool', arguments: {}},
        undefined,
        {},
      );
    });

    it('rejects options without a session manager in either form', () => {
      // A caller without type checking can leave out a required field.
      const missingManager = {mcpTool: authTool} as MCPToolOptions;
      const undefinedManager = {
        mcpTool: authTool,
        mcpSessionManager: undefined,
      } as unknown as MCPToolOptions;

      expect(() => new MCPTool(missingManager)).toThrow(
        "MCPTool 'auth-tool' needs an MCPSessionManager.",
      );
      expect(() => new MCPTool(undefinedManager)).toThrow(
        "MCPTool 'auth-tool' needs an MCPSessionManager.",
      );
    });

    it('rejects options without an MCP tool definition', () => {
      const {mcpSessionManager} = createMocks();
      const missingTool = {mcpSessionManager} as unknown as MCPToolOptions;

      expect(() => new MCPTool(missingTool)).toThrow(
        'MCPTool needs an MCP tool definition with a name.',
      );
    });
  });

  describe('McpTool primary export and MCPTool alias', () => {
    afterEach(() => {
      vi.unstubAllGlobals();
      vi.restoreAllMocks();
    });

    it('exports McpTool as the primary constructor and keeps MCPTool as an identical alias', async () => {
      const mcpToolDefinition: Tool = {
        name: 'echoTool',
        description: 'Echoes text input.',
        inputSchema: {
          type: 'object',
          properties: {message: {type: 'string'}},
        },
      };
      const session = new Client({name: 'test-client', version: '1.0.0'});
      const callTool = vi
        .spyOn(session, 'callTool')
        .mockResolvedValue({content: [{type: 'text', text: 'echoed'}]});
      const mcpSessionManager = new MCPSessionManager({
        type: 'StdioConnectionParams',
        serverParams: {command: 'test'},
      });
      vi.spyOn(mcpSessionManager, 'createSession').mockResolvedValue(session);
      vi.spyOn(mcpSessionManager, 'closeSession').mockResolvedValue(undefined);
      vi.spyOn(mcpSessionManager, 'getRequestOptions').mockReturnValue({});

      const options: McpToolOptions = {
        mcpTool: mcpToolDefinition,
        mcpSessionManager,
      };
      const primaryTool: McpTool = new McpTool(options);
      const legacyTool: MCPTool = new MCPTool(options);

      expect(MCPTool).toBe(McpTool);
      expect(primaryTool.constructor.name).toBe('McpTool');
      expect(primaryTool).toBeInstanceOf(McpTool);
      expect(primaryTool).toBeInstanceOf(MCPTool);
      expect(legacyTool).toBeInstanceOf(McpTool);
      expect(legacyTool).toBeInstanceOf(MCPTool);
      expect(primaryTool._getDeclaration()).toMatchObject({
        name: 'echoTool',
        description: 'Echoes text input.',
      });

      const sessionObj = createSession({
        id: 'sess-mcp-primary',
        appName: 'app-mcp',
        userId: 'user-mcp',
      });
      const toolContext = new Context({
        invocationContext: new InvocationContext({
          invocationId: 'inv-mcp-primary',
          session: sessionObj,
          pluginManager: new PluginManager(),
        }),
      });
      const result = await primaryTool.runAsync({
        args: {message: 'hello'},
        toolContext,
      });

      expect(result).toEqual({content: [{type: 'text', text: 'echoed'}]});
      expect(callTool).toHaveBeenCalledWith(
        {name: 'echoTool', arguments: {message: 'hello'}},
        undefined,
        {},
      );
    });
  });

  describe('rawMcpTool', () => {
    afterEach(() => {
      vi.unstubAllGlobals();
      vi.restoreAllMocks();
    });

    it('returns the underlying MCP tool definition', () => {
      const mcpToolDefinition: Tool = {
        name: 'lookupItem',
        description: 'Looks up an item.',
        inputSchema: {
          type: 'object',
          properties: {id: {type: 'string'}},
          required: ['id'],
        },
      };
      const sessionManager = new MCPSessionManager({
        type: 'StdioConnectionParams',
        serverParams: {command: 'test'},
      });

      const tool = new McpTool({
        mcpTool: mcpToolDefinition,
        mcpSessionManager: sessionManager,
      });

      expect(tool.rawMcpTool).toBe(mcpToolDefinition);
    });

    it('returns the underlying MCP tool definition when originalName differs from mcpTool.name', async () => {
      const prefixedDefinition: Tool = {
        name: 'ops_lookupItem',
        description: 'Looks up an item.',
        inputSchema: {type: 'object', properties: {}},
      };
      const session = new Client({name: 'test-client', version: '1.0.0'});
      const callTool = vi
        .spyOn(session, 'callTool')
        .mockResolvedValue({content: []});
      const sessionManager = new MCPSessionManager({
        type: 'StdioConnectionParams',
        serverParams: {command: 'test'},
      });
      vi.spyOn(sessionManager, 'createSession').mockResolvedValue(session);
      vi.spyOn(sessionManager, 'closeSession').mockResolvedValue(undefined);
      vi.spyOn(sessionManager, 'getRequestOptions').mockReturnValue({});

      const tool = new McpTool({
        mcpTool: prefixedDefinition,
        mcpSessionManager: sessionManager,
        originalName: 'lookupItem',
      });

      expect(tool.rawMcpTool).toBe(prefixedDefinition);

      const toolContext = new Context({
        invocationContext: new InvocationContext({
          invocationId: 'inv-raw-mcp-tool',
          session: createSession({
            id: 'sess-raw-mcp-tool',
            appName: 'app-mcp',
            userId: 'user-mcp',
          }),
          pluginManager: new PluginManager(),
        }),
      });
      await tool.runAsync({args: {}, toolContext});

      expect(callTool).toHaveBeenCalledWith(
        {name: 'lookupItem', arguments: {}},
        undefined,
        {},
      );
    });
  });

  function createMcpToolHarness(
    callResult: CallToolResult = {
      content: [{type: 'text', text: 'ok'}],
    },
  ) {
    const sessionClient = new Client({name: 'test-client', version: '1.0.0'});
    const callTool = vi
      .spyOn(sessionClient, 'callTool')
      .mockResolvedValue(callResult);
    const sessionManager = new MCPSessionManager({
      type: 'StreamableHTTPConnectionParams',
      url: 'http://localhost:8788/mcp',
    });
    const createSessionSpy = vi
      .spyOn(sessionManager, 'createSession')
      .mockResolvedValue(sessionClient);
    vi.spyOn(sessionManager, 'closeSession').mockResolvedValue(undefined);
    vi.spyOn(sessionManager, 'getRequestOptions').mockReturnValue({});
    return {callTool, sessionManager, createSessionSpy};
  }

  function createMcpToolContext(
    options: {
      functionCallId?: string;
      toolConfirmation?: ToolConfirmation;
      credentialService?: InMemoryCredentialService;
      agent?: LlmAgent;
      events?: Event[];
    } = {},
  ): Context {
    return new Context({
      invocationContext: new InvocationContext({
        invocationId: 'inv-mcp-tool',
        agent:
          options.agent ??
          new LlmAgent({name: 'mcpAgent', model: 'gemini-flash-latest'}),
        session: createSession({
          id: 'sess-mcp-tool',
          appName: 'app-mcp',
          userId: 'user-mcp',
          events: options.events,
        }),
        credentialService: options.credentialService,
        pluginManager: new PluginManager(),
      }),
      functionCallId: options.functionCallId ?? 'fc-mcp-1',
      toolConfirmation: options.toolConfirmation,
    });
  }

  describe('requireConfirmation', () => {
    const gatedToolDef: Tool = {
      name: 'deleteItem',
      description: 'Deletes an item.',
      inputSchema: {
        type: 'object',
        properties: {item: {type: 'string'}},
      },
    };

    afterEach(() => {
      vi.restoreAllMocks();
    });

    it('pauses, sets skipSummarization, and requests confirmation when requireConfirmation is true with no confirmation', async () => {
      const {sessionManager, createSessionSpy, callTool} = createMcpToolHarness(
        {content: [{type: 'text', text: 'deleted'}]},
      );
      const requireConfirmation: McpRequireConfirmation = true;
      const ungated = new McpTool({
        mcpTool: gatedToolDef,
        mcpSessionManager: sessionManager,
      });
      const tool = new McpTool({
        mcpTool: gatedToolDef,
        mcpSessionManager: sessionManager,
        requireConfirmation,
        authScheme: {type: 'apiKey', in: 'header', name: 'X-Api-Key'},
        credentialKey: 'confirm-auth-key',
      });
      const toolContext = createMcpToolContext({
        functionCallId: 'fc-confirm-1',
      });

      expect(
        await ungated.checkRequireConfirmation({item: 'secret-file'}),
      ).toBe(false);
      expect(await tool.checkRequireConfirmation({item: 'secret-file'})).toBe(
        true,
      );

      const result = await tool.runAsync({
        args: {item: 'secret-file'},
        toolContext,
      });

      expect(result).toEqual({
        error:
          'This tool call requires confirmation, please approve or reject.',
      });
      expect(toolContext.actions.skipSummarization).toBe(true);
      expect(
        toolContext.actions.requestedToolConfirmations['fc-confirm-1']?.hint,
      ).toBe(
        'Please approve or reject the tool call deleteItem() by responding ' +
          'with a FunctionResponse with an expected ToolConfirmation payload.',
      );
      expect(toolContext.actions.requestedAuthConfigs).toEqual({});
      expect(createSessionSpy).not.toHaveBeenCalled();
      expect(callTool).not.toHaveBeenCalled();
    });

    it('rejects the call without opening a session when confirmation is denied', async () => {
      const {sessionManager, createSessionSpy, callTool} =
        createMcpToolHarness();
      const tool = new McpTool({
        mcpTool: gatedToolDef,
        mcpSessionManager: sessionManager,
        requireConfirmation: true,
      });
      const toolContext = createMcpToolContext({
        toolConfirmation: new ToolConfirmation({confirmed: false}),
      });

      const result = await tool.runAsync({
        args: {item: 'secret-file'},
        toolContext,
      });

      expect(result).toEqual({error: 'This tool call is rejected.'});
      expect(createSessionSpy).not.toHaveBeenCalled();
      expect(callTool).not.toHaveBeenCalled();
    });

    it('executes the MCP tool when confirmation is approved', async () => {
      const {sessionManager, createSessionSpy, callTool} = createMcpToolHarness(
        {content: [{type: 'text', text: 'deleted'}]},
      );
      const tool = new McpTool({
        mcpTool: gatedToolDef,
        mcpSessionManager: sessionManager,
        requireConfirmation: true,
      });
      const toolContext = createMcpToolContext({
        toolConfirmation: new ToolConfirmation({confirmed: true}),
      });

      const result = await tool.runAsync({
        args: {item: 'secret-file'},
        toolContext,
      });

      expect(result).toEqual({content: [{type: 'text', text: 'deleted'}]});
      expect(createSessionSpy).toHaveBeenCalledTimes(1);
      expect(callTool).toHaveBeenCalledWith(
        {name: 'deleteItem', arguments: {item: 'secret-file'}},
        undefined,
        {},
      );
    });

    it('supports sync and async requireConfirmation predicates with args and toolContext', async () => {
      const {sessionManager, createSessionSpy, callTool} = createMcpToolHarness(
        {content: [{type: 'text', text: 'deleted'}]},
      );
      const seenSync: Array<{item: unknown; callId?: string}> = [];
      const syncTool = new McpTool({
        mcpTool: gatedToolDef,
        mcpSessionManager: sessionManager,
        requireConfirmation: (args, ctx) => {
          seenSync.push({item: args['item'], callId: ctx?.functionCallId});
          return args['item'] === 'protected';
        },
      });
      const asyncTool = new McpTool({
        mcpTool: gatedToolDef,
        mcpSessionManager: sessionManager,
        requireConfirmation: async (args, ctx) =>
          args['item'] === 'protected' && ctx !== undefined,
      });

      const pauseCtx = createMcpToolContext({functionCallId: 'fc-sync-pause'});
      expect(
        await syncTool.runAsync({
          args: {item: 'protected'},
          toolContext: pauseCtx,
        }),
      ).toEqual({
        error:
          'This tool call requires confirmation, please approve or reject.',
      });
      expect(seenSync).toEqual([{item: 'protected', callId: 'fc-sync-pause'}]);
      expect(pauseCtx.actions.skipSummarization).toBe(true);

      const asyncPauseCtx = createMcpToolContext({
        functionCallId: 'fc-async-pause',
      });
      expect(
        await asyncTool.checkRequireConfirmation(
          {item: 'protected'},
          asyncPauseCtx,
        ),
      ).toBe(true);
      expect(
        await asyncTool.runAsync({
          args: {item: 'protected'},
          toolContext: asyncPauseCtx,
        }),
      ).toEqual({
        error:
          'This tool call requires confirmation, please approve or reject.',
      });
      expect(createSessionSpy).not.toHaveBeenCalled();

      expect(
        await asyncTool.runAsync({
          args: {item: 'safe'},
          toolContext: createMcpToolContext({functionCallId: 'fc-async-run'}),
        }),
      ).toEqual({content: [{type: 'text', text: 'deleted'}]});
      expect(callTool).toHaveBeenCalledTimes(1);
    });

    it('resumes an approved call and skips execution for a denied call through RequestConfirmationLlmRequestProcessor', async () => {
      const {sessionManager, callTool} = createMcpToolHarness({
        content: [{type: 'text', text: 'deleted'}],
      });
      const tool = new McpTool({
        mcpTool: gatedToolDef,
        mcpSessionManager: sessionManager,
        requireConfirmation: true,
      });
      const originalCall = {
        id: 'orig-mcp-1',
        name: 'deleteItem',
        args: {item: 'secret-file'},
      };

      const runResume = async (confirmed: boolean) => {
        const ctx = createMcpToolContext({
          agent: new LlmAgent({
            name: 'mcpAgent',
            model: 'gemini-flash-latest',
            tools: [tool],
          }),
          events: [
            createEvent({
              invocationId: 'inv-resume',
              author: 'mcpAgent',
              content: {role: 'model', parts: [{functionCall: originalCall}]},
            }),
            createEvent({
              invocationId: 'inv-resume',
              author: 'mcpAgent',
              content: {
                role: 'model',
                parts: [
                  {
                    functionCall: {
                      id: 'confirm-mcp-1',
                      name: REQUEST_CONFIRMATION_FUNCTION_CALL_NAME,
                      args: {originalFunctionCall: originalCall},
                    },
                  },
                ],
              },
              longRunningToolIds: ['confirm-mcp-1'],
            }),
            createEvent({
              invocationId: 'inv-resume',
              author: 'user',
              content: {
                role: 'user',
                parts: [
                  {
                    functionResponse: {
                      id: 'confirm-mcp-1',
                      name: REQUEST_CONFIRMATION_FUNCTION_CALL_NAME,
                      response: {confirmed, hint: ''},
                    },
                  },
                ],
              },
            }),
          ],
        }).invocationContext;
        const events = [];
        for await (const event of REQUEST_CONFIRMATION_LLM_REQUEST_PROCESSOR.runAsync(
          ctx,
        )) {
          events.push(event);
        }
        return events;
      };

      const deniedEvents = await runResume(false);
      expect(callTool).not.toHaveBeenCalled();
      expect(getFunctionResponses(deniedEvents[0])[0]?.response).toEqual({
        error: 'This tool call is rejected.',
      });

      const approvedEvents = await runResume(true);
      expect(callTool).toHaveBeenCalledTimes(1);
      expect(getFunctionResponses(approvedEvents[0])[0]?.response).toEqual({
        content: [{type: 'text', text: 'deleted'}],
      });
    });
  });

  describe('headerProvider', () => {
    const headerToolDef: Tool = {
      name: 'fetchTenantData',
      description: 'Fetches tenant data.',
      inputSchema: {type: 'object', properties: {}},
    };

    afterEach(() => {
      vi.restoreAllMocks();
    });

    it('passes ReadonlyContext to sync and async headerProvider and forwards returned headers without auth', async () => {
      const {sessionManager, createSessionSpy, callTool} =
        createMcpToolHarness();
      const receivedContexts: ReadonlyContext[] = [];
      const syncProvider: McpHeaderProvider = (readonlyContext) => {
        receivedContexts.push(readonlyContext);
        return {'X-Tenant-Id': 'tenant-sync'};
      };
      const asyncProvider: McpHeaderProvider = async (readonlyContext) => {
        receivedContexts.push(readonlyContext);
        return {'X-Tenant-Id': 'tenant-async'};
      };
      const emptyProvider: McpHeaderProvider = () => ({});

      const syncTool = new McpTool({
        mcpTool: headerToolDef,
        mcpSessionManager: sessionManager,
        headerProvider: syncProvider,
      });
      const asyncTool = new McpTool({
        mcpTool: headerToolDef,
        mcpSessionManager: sessionManager,
        headerProvider: asyncProvider,
      });
      const emptyTool = new McpTool({
        mcpTool: headerToolDef,
        mcpSessionManager: sessionManager,
        headerProvider: emptyProvider,
      });

      const toolContext = createMcpToolContext();
      await syncTool.runAsync({args: {}, toolContext});
      await asyncTool.runAsync({args: {}, toolContext});
      await emptyTool.runAsync({args: {}, toolContext});

      expect(receivedContexts).toHaveLength(2);
      for (const ctx of receivedContexts) {
        expect(ctx).not.toBe(toolContext);
        expect(ctx.invocationContext).toBe(toolContext.invocationContext);
        expect(ctx.sessionId).toBe('sess-mcp-tool');
      }
      expect(createSessionSpy).toHaveBeenNthCalledWith(1, {
        'X-Tenant-Id': 'tenant-sync',
      });
      expect(createSessionSpy).toHaveBeenNthCalledWith(2, {
        'X-Tenant-Id': 'tenant-async',
      });
      expect(createSessionSpy).toHaveBeenNthCalledWith(3, undefined);
      expect(callTool).toHaveBeenCalledTimes(3);
    });

    it('merges headerProvider headers with OAuth2 auth headers and gives explicit auth case-insensitive precedence', async () => {
      const {sessionManager, createSessionSpy} = createMcpToolHarness();
      const credentialService = new InMemoryCredentialService();
      const toolContext = createMcpToolContext({credentialService});
      const oauth2Config: AuthConfig = {
        authScheme: {
          type: AuthSchemeType.OAUTH2,
          flows: {
            authorizationCode: {
              authorizationUrl: 'https://example.com/auth',
              tokenUrl: 'https://example.com/token',
              scopes: {read: 'Read access'},
            },
          },
        },
        rawAuthCredential: {
          authType: AuthCredentialTypes.OAUTH2,
          oauth2: {clientId: 'client-id', clientSecret: 'client-secret'},
        },
        credentialKey: 'mcp-oauth2-provider-key',
      };
      await credentialService.saveCredential(
        {
          ...oauth2Config,
          exchangedAuthCredential: {
            authType: AuthCredentialTypes.OAUTH2,
            oauth2: {accessToken: 'oauth-token'},
          },
        },
        toolContext,
      );

      const headerProvider: McpHeaderProvider = () => ({
        'X-Tenant-Id': 'tenant-1',
        authorization: 'Bearer spoofed-token',
      });
      const tool = new McpTool({
        mcpTool: headerToolDef,
        mcpSessionManager: sessionManager,
        authConfig: oauth2Config,
        headerProvider,
      });

      const result = await tool.runAsync({args: {}, toolContext});

      expect(result).toEqual({content: [{type: 'text', text: 'ok'}]});
      expect(createSessionSpy).toHaveBeenCalledTimes(1);
      expect(createSessionSpy).toHaveBeenCalledWith({
        'X-Tenant-Id': 'tenant-1',
        Authorization: 'Bearer oauth-token',
      });
    });

    it('rejects prototype header names in apiKey authScheme with InputValidationError', async () => {
      const {sessionManager, createSessionSpy} = createMcpToolHarness();
      const toolContext = createMcpToolContext();
      const badApiKeyTool = new McpTool({
        mcpTool: headerToolDef,
        mcpSessionManager: sessionManager,
        authScheme: {
          type: AuthSchemeType.API_KEY,
          in: 'header',
          name: '__proto__',
        },
        authCredential: {
          authType: AuthCredentialTypes.API_KEY,
          apiKey: 'secret-key',
        },
      });

      await expect(
        badApiKeyTool.runAsync({args: {}, toolContext}),
      ).rejects.toThrow(InputValidationError);
      expect(createSessionSpy).not.toHaveBeenCalled();
    });
  });

  describe('trace context propagation', () => {
    const echoToolDef: Tool = {
      name: 'echo',
      description: 'Echoes text.',
      inputSchema: {
        type: 'object',
        properties: {text: {type: 'string'}},
      },
    };

    let contextManager: AsyncLocalStorageContextManager;
    let tracerProvider: BasicTracerProvider;

    beforeAll(() => {
      trace.disable();
      context.disable();
      propagation.disable();
      contextManager = new AsyncLocalStorageContextManager().enable();
      tracerProvider = new BasicTracerProvider();
      context.setGlobalContextManager(contextManager);
      trace.setGlobalTracerProvider(tracerProvider);
      propagation.setGlobalPropagator(new W3CTraceContextPropagator());
    });

    afterEach(() => {
      vi.restoreAllMocks();
    });

    afterAll(async () => {
      await tracerProvider.shutdown();
      propagation.disable();
      trace.disable();
      context.disable();
      contextManager.disable();
    });

    it('injects _meta traceparent into session.callTool params inside an active span', async () => {
      const {callTool, sessionManager} = createMcpToolHarness();
      const tool = new McpTool(echoToolDef, sessionManager);

      const expectedTraceparent = await trace
        .getTracer('test')
        .startActiveSpan('mcp-caller', async (span) => {
          try {
            await tool.runAsync({
              args: {text: 'hello'},
              toolContext: createMcpToolContext(),
            });
            const {traceId, spanId} = span.spanContext();
            return `00-${traceId}-${spanId}-01`;
          } finally {
            span.end();
          }
        });

      expect(callTool).toHaveBeenCalledWith(
        {
          name: 'echo',
          arguments: {text: 'hello'},
          _meta: {traceparent: expectedTraceparent},
        },
        undefined,
        {},
      );
    });

    it('omits _meta from session.callTool params when no trace context is active', async () => {
      const {callTool, sessionManager} = createMcpToolHarness();
      const tool = new McpTool(echoToolDef, sessionManager);

      await context.with(ROOT_CONTEXT, () =>
        tool.runAsync({
          args: {text: 'hello'},
          toolContext: createMcpToolContext(),
        }),
      );

      expect(callTool).toHaveBeenCalledTimes(1);
      const sentParams = callTool.mock.calls[0][0];
      expect(sentParams).toEqual({
        name: 'echo',
        arguments: {text: 'hello'},
      });
      expect(Object.hasOwn(sentParams, '_meta')).toBe(false);
    });
  });
});
