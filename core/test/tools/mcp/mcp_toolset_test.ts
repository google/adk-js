/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  createSession,
  LlmAgent,
  type McpHeaderProvider,
  type McpRequireConfirmation,
  MCPSessionManager,
  McpTool,
  McpToolset,
  type McpToolsetOptions,
  PluginManager,
  MCPTool as PublicDeprecatedMcpTool,
  MCPToolset as PublicDeprecatedMcpToolset,
  type SseConnectionParams,
  type SseServerParams,
} from '@google/adk';
import {Client} from '@modelcontextprotocol/sdk/client/index.js';
import {SSEClientTransport} from '@modelcontextprotocol/sdk/client/sse.js';
import type {Tool} from '@modelcontextprotocol/sdk/types.js';
import {afterEach, describe, expect, it, vi} from 'vitest';
import {Context} from '../../../src/agents/context.js';
import {InvocationContext} from '../../../src/agents/invocation_context.js';
import {ReadonlyContext} from '../../../src/agents/readonly_context.js';
import {AuthCredentialTypes} from '../../../src/auth/auth_credential.js';
import {AuthConfig} from '../../../src/auth/auth_tool.js';
import {isBaseAuthenticatedTool} from '../../../src/tools/base_authenticated_tool.js';
import {isBaseToolset} from '../../../src/tools/base_toolset.js';
import {MCPConnectionParams} from '../../../src/tools/mcp/mcp_session_manager.js';
import {
  MCPToolset,
  MCPToolsetOptions,
} from '../../../src/tools/mcp/mcp_toolset.js';
import {logger} from '../../../src/utils/logger.js';

vi.hoisted(() => {
  vi.resetModules();
});

vi.mock('@modelcontextprotocol/sdk/client/index.js', () => {
  return {
    Client: vi.fn().mockImplementation(function () {
      return {
        connect: vi.fn().mockResolvedValue(undefined),
        close: vi.fn().mockResolvedValue(undefined),
        listTools: vi.fn().mockResolvedValue({
          tools: [
            {name: 'test-tool', description: 'A test tool', inputSchema: {}},
            {name: 'other-tool', description: 'Another tool', inputSchema: {}},
          ],
        }),
        listResources: vi.fn().mockResolvedValue({
          resources: [
            {uri: 'file:///res1', name: 'res1'},
            {uri: 'file:///res2', name: 'res2'},
          ],
        }),
        readResource: vi.fn().mockResolvedValue({
          contents: [
            {uri: 'file:///res1', mimeType: 'text/plain', text: 'hello'},
          ],
        }),
      };
    }),
  };
});

/** A client method stub that resolves to nothing (connect/close). */
const noop = () => vi.fn().mockResolvedValue(undefined);

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
}

function createDeferred<T>(): Deferred<T> {
  let resolve: (value: T) => void = () => {};
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return {promise, resolve};
}

vi.mock('@modelcontextprotocol/sdk/client/stdio.js', () => {
  return {
    StdioClientTransport: vi.fn(),
  };
});

vi.mock('@modelcontextprotocol/sdk/client/sse.js', () => {
  return {
    SSEClientTransport: vi.fn(),
  };
});

const stdioParams = {
  type: 'StdioConnectionParams',
  serverParams: {command: 'test'},
} as unknown as MCPConnectionParams;

describe('MCPToolset', () => {
  it('discovers tools without prefix', async () => {
    const toolset = new MCPToolset(stdioParams);
    const tools = await toolset.getTools();

    expect(tools).toHaveLength(2);
    expect(tools[0].name).toBe('test-tool');
    expect(tools[1].name).toBe('other-tool');
  });

  it('passes the configured stdio timeout to listTools', async () => {
    const listTools = vi.fn().mockResolvedValue({
      tools: [{name: 'test-tool', description: 'A test tool', inputSchema: {}}],
    });
    vi.mocked(Client).mockImplementationOnce(function () {
      return {
        connect: noop(),
        close: noop(),
        listTools,
      } as unknown as Client;
    });

    const toolset = new MCPToolset({...stdioParams, timeout: 5});
    await toolset.getTools();

    expect(listTools).toHaveBeenCalledWith(undefined, {timeout: 5000});
  });

  it('discovers tools with prefix applied', async () => {
    const toolset = new MCPToolset(stdioParams, [], 'myprefix');
    const tools = await toolset.getTools();

    expect(tools).toHaveLength(2);
    expect(tools[0].name).toBe('myprefix_test-tool');
    expect(tools[1].name).toBe('myprefix_other-tool');
  });

  describe('toolFilter', () => {
    it('empty array (default) returns all tools', async () => {
      const toolset = new MCPToolset(stdioParams, []);
      const tools = await toolset.getTools();

      expect(tools).toHaveLength(2);
    });

    it('string array filter returns only matching tools', async () => {
      const toolset = new MCPToolset(stdioParams, ['test-tool']);
      const tools = await toolset.getTools();

      expect(tools).toHaveLength(1);
      expect(tools[0].name).toBe('test-tool');
    });

    it('string array filter with prefix matches prefixed names', async () => {
      const toolset = new MCPToolset(
        stdioParams,
        ['myprefix_test-tool'],
        'myprefix',
      );
      const tools = await toolset.getTools();

      expect(tools).toHaveLength(1);
      expect(tools[0].name).toBe('myprefix_test-tool');
    });

    it('string array filter returns empty when no tools match', async () => {
      const toolset = new MCPToolset(stdioParams, ['nonexistent-tool']);
      const tools = await toolset.getTools();

      expect(tools).toHaveLength(0);
    });

    it('predicate filter applies when context is provided', async () => {
      const toolset = new MCPToolset(
        stdioParams,
        (tool) => tool.name === 'other-tool',
      );
      const tools = await toolset.getTools({} as ReadonlyContext);

      expect(tools).toHaveLength(1);
      expect(tools[0].name).toBe('other-tool');
    });

    it('predicate filter applies when no context is provided', async () => {
      const toolset = new MCPToolset(
        stdioParams,
        (tool) => tool.name === 'other-tool',
      );
      const tools = await toolset.getTools();

      expect(tools).toHaveLength(1);
      expect(tools[0].name).toBe('other-tool');
    });
  });

  describe('cleanup', () => {
    it('closes the session and leaves activeSessions empty after getTools success', async () => {
      const toolset = new MCPToolset(stdioParams);
      const spy = vi.spyOn(toolset['mcpSessionManager'], 'closeSession');
      const tools = await toolset.getTools();

      expect(tools).toHaveLength(2);
      expect(spy).toHaveBeenCalledOnce();
      expect(toolset['mcpSessionManager'].getActiveSessions()).toHaveLength(0);
    });

    it('closes the session and leaves activeSessions empty even if listTools throws an error', async () => {
      const toolset = new MCPToolset(stdioParams);
      const failingClient = new Client({name: 'test', version: '1.0.0'});
      vi.spyOn(failingClient, 'listTools').mockRejectedValue(
        new Error('List tools failed'),
      );
      vi.mocked(Client)
        .mockImplementationOnce(function () {
          return failingClient;
        })
        .mockImplementationOnce(function () {
          return failingClient;
        });

      const spy = vi.spyOn(toolset['mcpSessionManager'], 'closeSession');

      await expect(toolset.getTools()).rejects.toThrow('List tools failed');
      expect(spy).toHaveBeenCalledTimes(2);
      expect(toolset['mcpSessionManager'].getActiveSessions()).toHaveLength(0);
    });
  });

  describe('resources', () => {
    it('listResources returns the mapped resource names', async () => {
      const toolset = new MCPToolset(stdioParams);

      const names = await toolset.listResources();

      expect(names).toEqual(['res1', 'res2']);
    });

    it('getResourceInfo returns the matching resource', async () => {
      const toolset = new MCPToolset(stdioParams);

      const info = await toolset.getResourceInfo('res1');

      expect(info.name).toBe('res1');
      expect(info.uri).toBe('file:///res1');
    });

    it('getResourceInfo rejects when the name is unknown', async () => {
      const toolset = new MCPToolset(stdioParams);

      await expect(toolset.getResourceInfo('nope')).rejects.toThrow(
        "Resource with name 'nope' not found.",
      );
    });

    it('readResource resolves the URI and returns the contents', async () => {
      const {Client} =
        await import('@modelcontextprotocol/sdk/client/index.js');
      const readResource = vi.fn().mockResolvedValue({
        contents: [{uri: 'file:///res1', text: 'hello'}],
      });
      vi.mocked(Client)
        .mockImplementationOnce(function () {
          return {
            connect: noop(),
            close: noop(),
            listResources: vi.fn().mockResolvedValue({
              resources: [{uri: 'file:///res1', name: 'res1'}],
            }),
          } as unknown as Client;
        })
        .mockImplementationOnce(function () {
          return {
            connect: noop(),
            close: noop(),
            readResource,
          } as unknown as Client;
        });

      const toolset = new MCPToolset(stdioParams);
      const contents = await toolset.readResource('res1');

      expect(readResource).toHaveBeenCalledWith({uri: 'file:///res1'}, {});
      expect(contents).toEqual([{uri: 'file:///res1', text: 'hello'}]);
    });

    it('passes the configured stdio timeout to listResources and readResource', async () => {
      const {Client} =
        await import('@modelcontextprotocol/sdk/client/index.js');
      const listResources = vi.fn().mockResolvedValue({
        resources: [{uri: 'file:///res1', name: 'res1'}],
      });
      const readResource = vi.fn().mockResolvedValue({
        contents: [{uri: 'file:///res1', text: 'hello'}],
      });
      const createClient = function () {
        return {
          connect: noop(),
          close: noop(),
          listResources,
          readResource,
        } as unknown as Client;
      };
      // One session for listResources, then two for readResource: one to
      // resolve the URI and one to read it.
      vi.mocked(Client)
        .mockImplementationOnce(createClient)
        .mockImplementationOnce(createClient)
        .mockImplementationOnce(createClient);

      const toolset = new MCPToolset({...stdioParams, timeout: 7});
      await toolset.listResources();
      await toolset.readResource('res1');

      // Both listResources and readResource (to resolve the URI) list the
      // resources, so every call must carry the timeout.
      expect(listResources.mock.calls).toEqual([
        [undefined, {timeout: 7000}],
        [undefined, {timeout: 7000}],
      ]);
      expect(readResource).toHaveBeenCalledWith(
        {uri: 'file:///res1'},
        {timeout: 7000},
      );
    });

    it('readResource rejects when the name is unknown', async () => {
      const toolset = new MCPToolset(stdioParams);

      await expect(toolset.readResource('nope')).rejects.toThrow(
        "Resource with name 'nope' not found.",
      );
    });

    it('readResource rejects when the resolved resource has no URI', async () => {
      const {Client} =
        await import('@modelcontextprotocol/sdk/client/index.js');
      vi.mocked(Client).mockImplementationOnce(function () {
        return {
          connect: noop(),
          close: noop(),
          listResources: vi.fn().mockResolvedValue({
            resources: [{uri: '', name: 'res1'}],
          }),
        } as unknown as Client;
      });

      const toolset = new MCPToolset(stdioParams);

      await expect(toolset.readResource('res1')).rejects.toThrow(
        "Resource 'res1' has no URI.",
      );
    });

    describe('cleanup', () => {
      it('closes the session after listResources succeeds', async () => {
        const toolset = new MCPToolset(stdioParams);
        const spy = vi.spyOn(toolset['mcpSessionManager'], 'closeSession');

        await toolset.listResources();

        expect(spy).toHaveBeenCalledOnce();
        expect(toolset['mcpSessionManager'].getActiveSessions()).toHaveLength(
          0,
        );
      });

      it('closes the session even if the client listResources rejects', async () => {
        const {Client} =
          await import('@modelcontextprotocol/sdk/client/index.js');
        vi.mocked(Client).mockImplementationOnce(function () {
          return {
            connect: noop(),
            close: noop(),
            listResources: vi.fn().mockRejectedValue(new Error('list boom')),
          } as unknown as Client;
        });

        const toolset = new MCPToolset(stdioParams);
        const spy = vi.spyOn(toolset['mcpSessionManager'], 'closeSession');

        await expect(toolset.listResources()).rejects.toThrow('list boom');
        expect(spy).toHaveBeenCalledOnce();
        expect(toolset['mcpSessionManager'].getActiveSessions()).toHaveLength(
          0,
        );
      });

      it('closes both sessions after readResource succeeds', async () => {
        const toolset = new MCPToolset(stdioParams);
        const spy = vi.spyOn(toolset['mcpSessionManager'], 'closeSession');

        await toolset.readResource('res1');

        expect(spy).toHaveBeenCalledTimes(2);
        expect(toolset['mcpSessionManager'].getActiveSessions()).toHaveLength(
          0,
        );
      });

      it('closes both sessions even if the client readResource rejects', async () => {
        const {Client} =
          await import('@modelcontextprotocol/sdk/client/index.js');
        vi.mocked(Client)
          .mockImplementationOnce(function () {
            return {
              connect: noop(),
              close: noop(),
              listResources: vi.fn().mockResolvedValue({
                resources: [{uri: 'file:///res1', name: 'res1'}],
              }),
            } as unknown as Client;
          })
          .mockImplementationOnce(function () {
            return {
              connect: noop(),
              close: noop(),
              readResource: vi.fn().mockRejectedValue(new Error('read boom')),
            } as unknown as Client;
          });

        const toolset = new MCPToolset(stdioParams);
        const spy = vi.spyOn(toolset['mcpSessionManager'], 'closeSession');

        await expect(toolset.readResource('res1')).rejects.toThrow('read boom');
        expect(spy).toHaveBeenCalledTimes(2);
        expect(toolset['mcpSessionManager'].getActiveSessions()).toHaveLength(
          0,
        );
      });
    });
  });

  describe('SseConnectionParams', () => {
    it('discovers tools over SSE transport with SseConnectionParams', async () => {
      const sseParams: SseConnectionParams = {
        type: 'SseConnectionParams',
        url: 'http://localhost:8090/sse',
        headers: {'Authorization': 'Bearer sse-token'},
      };
      const toolset = new MCPToolset(sseParams);

      const tools = await toolset.getTools();

      expect(SSEClientTransport).toHaveBeenCalledWith(
        new URL('http://localhost:8090/sse'),
        expect.objectContaining({
          requestInit: expect.objectContaining({
            headers: expect.objectContaining({
              'Authorization': 'Bearer sse-token',
            }),
          }),
        }),
      );
      expect(tools).toHaveLength(2);
      expect(tools[0].name).toBe('test-tool');
      expect(tools[1].name).toBe('other-tool');
    });

    it('accepts the SseServerParams alias with prefix and filter', async () => {
      const sseParams: SseServerParams = {
        type: 'SseConnectionParams',
        url: 'http://localhost:8090/sse',
        timeout: 5,
        sseReadTimeout: 300,
      };
      const toolset = new MCPToolset(sseParams, ['sse_test-tool'], 'sse');

      const tools = await toolset.getTools();

      expect(tools).toHaveLength(1);
      expect(tools[0].name).toBe('sse_test-tool');
    });
  });

  describe('close', () => {
    it('identifies MCPToolset as a BaseToolset via isBaseToolset', () => {
      const toolset = new MCPToolset(stdioParams);

      expect(isBaseToolset(toolset)).toBe(true);
    });

    it('resolves as a no-op when no sessions are active', async () => {
      const toolset = new MCPToolset(stdioParams);

      await expect(toolset.close()).resolves.toBeUndefined();
    });

    it('closes all active sessions', async () => {
      const {Client} =
        await import('@modelcontextprotocol/sdk/client/index.js');
      const ready1 = createDeferred<void>();
      const ready2 = createDeferred<void>();
      const finishListTools = createDeferred<{tools: never[]}>();
      const close1 = vi.fn().mockResolvedValue(undefined);
      const close2 = vi.fn().mockResolvedValue(undefined);

      vi.mocked(Client)
        .mockImplementationOnce(function () {
          return {
            connect: noop(),
            close: close1,
            listTools: vi.fn().mockImplementation(() => {
              ready1.resolve();
              return finishListTools.promise;
            }),
          } as unknown as Client;
        })
        .mockImplementationOnce(function () {
          return {
            connect: noop(),
            close: close2,
            listTools: vi.fn().mockImplementation(() => {
              ready2.resolve();
              return finishListTools.promise;
            }),
          } as unknown as Client;
        });

      const toolset = new MCPToolset(stdioParams);
      const pendingTools1 = toolset.getTools();
      await ready1.promise;
      const pendingTools2 = toolset.getTools();
      await ready2.promise;

      await toolset.close();

      expect(close1).toHaveBeenCalledOnce();
      expect(close2).toHaveBeenCalledOnce();

      finishListTools.resolve({tools: []});
      await Promise.all([pendingTools1, pendingTools2]);

      expect(close1).toHaveBeenCalledOnce();
      expect(close2).toHaveBeenCalledOnce();
    });

    it('resolves and closes remaining sessions when one session close rejects', async () => {
      const {Client} =
        await import('@modelcontextprotocol/sdk/client/index.js');
      const ready1 = createDeferred<void>();
      const ready2 = createDeferred<void>();
      const finishListTools = createDeferred<{tools: never[]}>();
      const close1 = vi.fn().mockRejectedValue(new Error('close failed'));
      const close2 = vi.fn().mockResolvedValue(undefined);

      vi.mocked(Client)
        .mockImplementationOnce(function () {
          return {
            connect: noop(),
            close: close1,
            listTools: vi.fn().mockImplementation(() => {
              ready1.resolve();
              return finishListTools.promise;
            }),
          } as unknown as Client;
        })
        .mockImplementationOnce(function () {
          return {
            connect: noop(),
            close: close2,
            listTools: vi.fn().mockImplementation(() => {
              ready2.resolve();
              return finishListTools.promise;
            }),
          } as unknown as Client;
        });

      const toolset = new MCPToolset(stdioParams);
      const pendingTools1 = toolset.getTools();
      await ready1.promise;
      const pendingTools2 = toolset.getTools();
      await ready2.promise;

      await expect(toolset.close()).resolves.toBeUndefined();

      expect(close1).toHaveBeenCalledOnce();
      expect(close2).toHaveBeenCalledOnce();

      finishListTools.resolve({tools: []});
      await Promise.all([pendingTools1, pendingTools2]);
    });
  });

  describe('options constructor', () => {
    const apiKeyAuthConfig: AuthConfig = {
      authScheme: {type: 'apiKey', in: 'header', name: 'X-Api-Token'},
      rawAuthCredential: {
        authType: AuthCredentialTypes.API_KEY,
        apiKey: 'secret-key',
      },
      credentialKey: 'toolset-api-key',
    };

    it('honours toolFilter and prefix', async () => {
      const toolset = new MCPToolset({
        connectionParams: stdioParams,
        toolFilter: ['opts_other-tool'],
        prefix: 'opts',
      });

      const tools = await toolset.getTools();

      expect(tools).toHaveLength(1);
      expect(tools[0].name).toBe('opts_other-tool');
    });

    it('gives every discovered tool the authConfig, which sends the key header on calls', async () => {
      const callTool = vi.fn().mockResolvedValue({content: []});
      vi.mocked(Client)
        .mockImplementationOnce(function () {
          return {
            connect: noop(),
            close: noop(),
            listTools: vi.fn().mockResolvedValue({
              tools: [{name: 'test-tool', inputSchema: {}}],
            }),
          } as unknown as Client;
        })
        .mockImplementationOnce(function () {
          return {
            connect: noop(),
            close: noop(),
            callTool,
          } as unknown as Client;
        });
      const toolset = new MCPToolset({
        connectionParams: {
          type: 'SseConnectionParams',
          url: 'http://localhost:8090/sse',
        },
        authConfig: apiKeyAuthConfig,
      });

      const tools = await toolset.getTools();
      expect(tools).toHaveLength(1);
      expect(isBaseAuthenticatedTool(tools[0])).toBe(true);
      // Discovery sends no auth headers.
      expect(
        vi.mocked(SSEClientTransport).mock.lastCall?.[1]?.requestInit?.headers,
      ).not.toHaveProperty('X-Api-Token');

      const invocationContext = {
        abortSignal: new AbortController().signal,
        session: {state: {}},
      } as unknown as InvocationContext;
      await tools[0].runAsync({
        args: {q: 'x'},
        toolContext: new Context({invocationContext}),
      });

      expect(
        vi.mocked(SSEClientTransport).mock.lastCall?.[1]?.requestInit?.headers,
      ).toMatchObject({'X-Api-Token': 'secret-key'});
      expect(callTool).toHaveBeenCalledWith(
        {name: 'test-tool', arguments: {q: 'x'}},
        undefined,
        expect.anything(),
      );
    });

    it('sends the key header on calls when built from authScheme and authCredential', async () => {
      vi.mocked(Client)
        .mockImplementationOnce(function () {
          return {
            connect: noop(),
            close: noop(),
            listTools: vi.fn().mockResolvedValue({
              tools: [{name: 'test-tool', inputSchema: {}}],
            }),
          } as unknown as Client;
        })
        .mockImplementationOnce(function () {
          return {
            connect: noop(),
            close: noop(),
            callTool: vi.fn().mockResolvedValue({content: []}),
          } as unknown as Client;
        });
      const toolset = new MCPToolset({
        connectionParams: {
          type: 'SseConnectionParams',
          url: 'http://localhost:8090/sse',
        },
        authScheme: apiKeyAuthConfig.authScheme,
        authCredential: apiKeyAuthConfig.rawAuthCredential,
      });

      const [tool] = await toolset.getTools();
      const invocationContext = {
        abortSignal: new AbortController().signal,
        session: {state: {}},
      } as unknown as InvocationContext;
      await tool.runAsync({
        args: {},
        toolContext: new Context({invocationContext}),
      });

      expect(isBaseAuthenticatedTool(tool)).toBe(true);
      expect(
        vi.mocked(SSEClientTransport).mock.lastCall?.[1]?.requestInit?.headers,
      ).toMatchObject({'X-Api-Token': 'secret-key'});
    });

    it('rejects authConfig given together with authScheme', () => {
      expect(
        () =>
          new MCPToolset({
            connectionParams: stdioParams,
            authConfig: apiKeyAuthConfig,
            authScheme: apiKeyAuthConfig.authScheme,
          }),
      ).toThrow(
        'MCPToolset takes either authConfig or authScheme, authCredential and credentialKey, not both.',
      );
    });

    it('rejects options without connectionParams', () => {
      // A caller without type checking can leave out a required field.
      const options = {
        connectionParams: undefined,
      } as unknown as MCPToolsetOptions;

      expect(() => new MCPToolset(options)).toThrow(
        'MCPToolset needs connectionParams.',
      );
    });
  });

  describe('McpToolset primary export and MCPToolset alias', () => {
    it('exports McpToolset returning McpTool instances and keeps MCPToolset as an identical alias', async () => {
      const options: McpToolsetOptions = {
        connectionParams: stdioParams,
        toolFilter: ['test-tool'],
      };
      const primaryToolset: McpToolset = new McpToolset(options);
      const legacyToolset: PublicDeprecatedMcpToolset =
        new PublicDeprecatedMcpToolset(options);

      expect(PublicDeprecatedMcpToolset).toBe(McpToolset);
      expect(MCPToolset).toBe(McpToolset);
      expect(primaryToolset.constructor.name).toBe('McpToolset');
      expect(primaryToolset).toBeInstanceOf(McpToolset);
      expect(primaryToolset).toBeInstanceOf(PublicDeprecatedMcpToolset);
      expect(legacyToolset).toBeInstanceOf(McpToolset);
      expect(legacyToolset).toBeInstanceOf(PublicDeprecatedMcpToolset);

      const tools = await primaryToolset.getTools();

      expect(tools).toHaveLength(1);
      expect(tools[0].name).toBe('test-tool');
      expect(tools[0]).toBeInstanceOf(McpTool);
      expect(tools[0]).toBeInstanceOf(PublicDeprecatedMcpTool);
      expect(tools[0].constructor.name).toBe('McpTool');
    });
  });

  describe('toolNamePrefix', () => {
    afterEach(() => {
      vi.restoreAllMocks();
    });

    it('exposes toolNamePrefix, filters on unprefixed names, and preserves rawMcpTool identity', async () => {
      const statusTool: Tool = {
        name: 'lookupStatus',
        description: 'Looks up service status.',
        inputSchema: {type: 'object', properties: {}},
      };
      const incidentsTool: Tool = {
        name: 'listIncidents',
        description: 'Lists incidents.',
        inputSchema: {type: 'object', properties: {}},
      };
      vi.mocked(Client).mockImplementationOnce(function () {
        return {
          connect: noop(),
          close: noop(),
          listTools: vi.fn().mockResolvedValue({
            tools: [statusTool, incidentsTool],
          }),
        } as unknown as Client;
      });

      const toolset = new McpToolset({
        connectionParams: stdioParams,
        toolNamePrefix: 'ops',
        toolFilter: ['lookupStatus'],
      });

      expect(toolset.toolNamePrefix).toBe('ops');

      const tools = await toolset.getTools();

      expect(tools).toHaveLength(1);
      const [selectedTool] = tools;
      expect(selectedTool.name).toBe('lookupStatus');
      expect(selectedTool).toBeInstanceOf(McpTool);
      if (selectedTool instanceof McpTool) {
        expect(selectedTool.rawMcpTool).toBe(statusTool);
      }
    });

    it('returns non-mutating prefixed proxies across cold and repeated getToolsWithPrefix calls and calls the unprefixed server tool', async () => {
      const statusTool: Tool = {
        name: 'lookupStatus',
        description: 'Looks up service status.',
        inputSchema: {
          type: 'object',
          properties: {service: {type: 'string'}},
        },
      };
      const incidentsTool: Tool = {
        name: 'listIncidents',
        description: 'Lists incidents.',
        inputSchema: {type: 'object', properties: {}},
      };
      const callTool = vi.fn().mockResolvedValue({
        content: [{type: 'text', text: 'healthy'}],
      });
      const mockClientFactory = function () {
        return {
          connect: noop(),
          close: noop(),
          listTools: vi.fn().mockResolvedValue({
            tools: [statusTool, incidentsTool],
          }),
          callTool,
        } as unknown as Client;
      };
      vi.mocked(Client)
        .mockImplementationOnce(mockClientFactory)
        .mockImplementationOnce(mockClientFactory)
        .mockImplementationOnce(mockClientFactory);

      const toolset = new McpToolset({
        connectionParams: stdioParams,
        toolNamePrefix: 'ops',
      });

      const coldPrefixed = await toolset.getToolsWithPrefix();
      const repeatedPrefixed = await toolset.getToolsWithPrefix();
      const unprefixed = await toolset.getTools();

      expect(coldPrefixed.map((tool) => tool.name)).toEqual([
        'ops_lookupStatus',
        'ops_listIncidents',
      ]);
      expect(coldPrefixed[0]._getDeclaration()?.name).toBe('ops_lookupStatus');
      expect(coldPrefixed[0]).toBeInstanceOf(McpTool);
      if (coldPrefixed[0] instanceof McpTool) {
        expect(coldPrefixed[0].rawMcpTool).toBe(statusTool);
      }
      expect(repeatedPrefixed.map((tool) => tool.name)).toEqual([
        'ops_lookupStatus',
        'ops_listIncidents',
      ]);
      expect(repeatedPrefixed[0]).not.toBe(coldPrefixed[0]);
      expect(unprefixed.map((tool) => tool.name)).toEqual([
        'lookupStatus',
        'listIncidents',
      ]);

      vi.mocked(Client).mockImplementationOnce(mockClientFactory);
      const toolContext = new Context({
        invocationContext: new InvocationContext({
          invocationId: 'inv-prefixed-mcp',
          session: createSession({
            id: 'sess-prefixed-mcp',
            appName: 'app-mcp',
            userId: 'user-mcp',
          }),
          pluginManager: new PluginManager(),
        }),
      });
      await coldPrefixed[0].runAsync({
        args: {service: 'search'},
        toolContext,
      });

      expect(callTool).toHaveBeenCalledWith(
        {name: 'lookupStatus', arguments: {service: 'search'}},
        undefined,
        {},
      );
    });

    it('returns unprefixed tools from getToolsWithPrefix when toolNamePrefix is omitted or empty', async () => {
      const omitted = new McpToolset({connectionParams: stdioParams});
      const empty = new McpToolset({
        connectionParams: stdioParams,
        toolNamePrefix: '',
      });

      expect((await omitted.getToolsWithPrefix()).map((t) => t.name)).toEqual([
        'test-tool',
        'other-tool',
      ]);
      expect((await empty.getToolsWithPrefix()).map((t) => t.name)).toEqual([
        'test-tool',
        'other-tool',
      ]);
    });

    it('warns when both prefix and toolNamePrefix are configured', () => {
      const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => {});

      new McpToolset({
        connectionParams: stdioParams,
        prefix: 'legacy',
        toolNamePrefix: 'ops',
      });

      expect(warnSpy).toHaveBeenCalledWith(
        'McpToolset received both prefix and toolNamePrefix; getToolsWithPrefix() will apply toolNamePrefix on top of prefix.',
      );
    });
  });

  function createInvocationContext(
    id = 'toolset',
    abortSignal?: AbortSignal,
  ): InvocationContext {
    return new InvocationContext({
      invocationId: `inv-${id}`,
      agent: new LlmAgent({name: 'mcpAgent'}),
      session: createSession({
        id: `sess-${id}`,
        appName: 'mcpApp',
        userId: 'user-1',
      }),
      pluginManager: new PluginManager(),
      abortSignal,
    });
  }

  describe('headerProvider', () => {
    afterEach(() => {
      vi.restoreAllMocks();
    });

    it('calls sync and async headerProvider with readonlyContext during getTools and forwards it to discovered tools', async () => {
      const invocationContext = createInvocationContext('headers');
      const readonlyContext = new ReadonlyContext(invocationContext);
      const sseParams: SseConnectionParams = {
        type: 'SseConnectionParams',
        url: 'http://localhost:8090/sse',
      };

      const syncCalls: ReadonlyContext[] = [];
      const syncProvider: McpHeaderProvider = (ctx) => {
        syncCalls.push(ctx);
        return {'X-Tenant-Id': 'tenant-sync'};
      };
      const createSessionSpy = vi.spyOn(
        MCPSessionManager.prototype,
        'createSession',
      );

      const syncToolset = new McpToolset({
        connectionParams: sseParams,
        headerProvider: syncProvider,
      });
      const syncTools = await syncToolset.getTools(readonlyContext);

      expect(syncTools).toHaveLength(2);
      expect(syncCalls).toEqual([readonlyContext]);
      expect(createSessionSpy).toHaveBeenNthCalledWith(1, {
        'X-Tenant-Id': 'tenant-sync',
      });
      expect(
        vi.mocked(SSEClientTransport).mock.lastCall?.[1]?.requestInit?.headers,
      ).toMatchObject({'X-Tenant-Id': 'tenant-sync'});

      const toolCallClient = new Client({
        name: 'test-client',
        version: '1.0.0',
      });
      toolCallClient.callTool = vi
        .fn()
        .mockResolvedValue({content: [{type: 'text', text: 'ok'}]});
      createSessionSpy.mockResolvedValueOnce(toolCallClient);

      await syncTools[0].runAsync({
        args: {},
        toolContext: new Context({invocationContext}),
      });

      expect(syncCalls).toHaveLength(2);
      expect(syncCalls[1].invocationContext).toBe(invocationContext);
      expect(createSessionSpy).toHaveBeenNthCalledWith(2, {
        'X-Tenant-Id': 'tenant-sync',
      });

      const asyncCalls: ReadonlyContext[] = [];
      const asyncToolset = new McpToolset({
        connectionParams: sseParams,
        headerProvider: async (ctx) => {
          asyncCalls.push(ctx);
          return {'X-Tenant-Id': 'tenant-async'};
        },
      });
      const asyncTools = await asyncToolset.getTools(readonlyContext);

      expect(asyncTools).toHaveLength(2);
      expect(asyncCalls).toEqual([readonlyContext]);
      expect(createSessionSpy).toHaveBeenNthCalledWith(3, {
        'X-Tenant-Id': 'tenant-async',
      });
    });

    it('skips headerProvider without context and omits empty headers', async () => {
      const createSessionSpy = vi.spyOn(
        MCPSessionManager.prototype,
        'createSession',
      );
      const headerProvider = vi.fn<McpHeaderProvider>(() => ({
        'X-Tenant-Id': 'tenant-unused',
      }));

      await new McpToolset({
        connectionParams: stdioParams,
        headerProvider,
      }).getTools();

      expect(headerProvider).not.toHaveBeenCalled();
      expect(createSessionSpy).toHaveBeenCalledWith(undefined);

      const readonlyContext = new ReadonlyContext(
        createInvocationContext('empty-headers'),
      );
      await new McpToolset({
        connectionParams: stdioParams,
        headerProvider: () => ({}),
      }).getTools(readonlyContext);

      expect(createSessionSpy).toHaveBeenNthCalledWith(2, undefined);
    });
  });

  describe('requireConfirmation', () => {
    afterEach(() => {
      vi.restoreAllMocks();
    });

    it('forwards requireConfirmation boolean and predicate to discovered McpTool instances', async () => {
      const booleanTools = await new McpToolset({
        connectionParams: stdioParams,
        requireConfirmation: true,
      }).getTools();

      expect(await booleanTools[0].checkRequireConfirmation({})).toBe(true);

      const predicate: McpRequireConfirmation = (args, ctx) =>
        args['dangerous'] === true && ctx?.functionCallId === 'fc-toolset-pred';
      const predicateTools = await new McpToolset({
        connectionParams: stdioParams,
        requireConfirmation: predicate,
      }).getTools();
      const predContext = new Context({
        invocationContext: createInvocationContext('pred'),
        functionCallId: 'fc-toolset-pred',
      });

      expect(
        await predicateTools[0].checkRequireConfirmation(
          {dangerous: true},
          predContext,
        ),
      ).toBe(true);
      expect(
        await predicateTools[0].checkRequireConfirmation(
          {dangerous: false},
          predContext,
        ),
      ).toBe(false);
    });

    it('preserves confirmation gating and prefixed hint on getToolsWithPrefix proxies', async () => {
      const [prefixedTool] = await new McpToolset({
        connectionParams: stdioParams,
        toolNamePrefix: 'ops',
        requireConfirmation: true,
      }).getToolsWithPrefix();
      expect(prefixedTool.name).toBe('ops_test-tool');

      const pauseContext = new Context({
        invocationContext: createInvocationContext('prefixed-confirm'),
        functionCallId: 'fc-prefixed-1',
      });

      expect(
        await prefixedTool.checkRequireConfirmation({}, pauseContext),
      ).toBe(true);
      expect(
        await prefixedTool.runAsync({args: {}, toolContext: pauseContext}),
      ).toEqual({
        error:
          'This tool call requires confirmation, please approve or reject.',
      });
      expect(
        pauseContext.actions.requestedToolConfirmations['fc-prefixed-1']?.hint,
      ).toContain('ops_test-tool()');
    });

    it('forwards includeOutputSchema to discovered tools and omits empty outputSchema objects', async () => {
      const oversizedOutputSchema: NonNullable<Tool['outputSchema']> = {
        type: 'object',
        properties: {
          payload: {type: 'string', description: 'a'.repeat(17000)},
        },
      };
      const mockListTools = () =>
        vi.fn().mockResolvedValue({
          tools: [
            {
              name: 'largeTool',
              description: 'Tool with oversized output schema',
              inputSchema: {type: 'object', properties: {}},
              outputSchema: oversizedOutputSchema,
            },
            {
              name: 'emptyOutputTool',
              description: 'Tool with empty output schema',
              inputSchema: {type: 'object', properties: {}},
              outputSchema: {},
            },
          ],
        });

      vi.mocked(Client)
        .mockImplementationOnce(function () {
          return {
            connect: noop(),
            close: noop(),
            listTools: mockListTools(),
          } as unknown as Client;
        })
        .mockImplementationOnce(function () {
          return {
            connect: noop(),
            close: noop(),
            listTools: mockListTools(),
          } as unknown as Client;
        });

      const includedTools = await new McpToolset({
        connectionParams: stdioParams,
        includeOutputSchema: true,
      }).getTools();
      expect(includedTools[0]?._getDeclaration()?.responseJsonSchema).toEqual(
        oversizedOutputSchema,
      );
      const emptyDecl = includedTools[1]?._getDeclaration();
      expect(emptyDecl).toBeDefined();
      expect(
        emptyDecl ? Object.hasOwn(emptyDecl, 'responseJsonSchema') : true,
      ).toBe(false);

      const excludedTools = await new McpToolset({
        connectionParams: stdioParams,
        includeOutputSchema: false,
      }).getTools();
      const excludedDecl = excludedTools[0]?._getDeclaration();
      expect(excludedDecl).toBeDefined();
      expect(
        excludedDecl ? Object.hasOwn(excludedDecl, 'responseJsonSchema') : true,
      ).toBe(false);
    });
  });

  describe('retry behavior', () => {
    afterEach(() => {
      vi.restoreAllMocks();
    });

    it('retries getTools once on transient createSession or listTools failure', async () => {
      const createSpy = vi
        .spyOn(MCPSessionManager.prototype, 'createSession')
        .mockRejectedValueOnce(new Error('connect failed'));
      const toolset = new McpToolset(stdioParams);
      expect(await toolset.getTools()).toHaveLength(2);
      expect(createSpy).toHaveBeenCalledTimes(2);

      const closeSpy = vi.spyOn(MCPSessionManager.prototype, 'closeSession');
      const failingClient = new Client({name: 'test', version: '1.0.0'});
      vi.spyOn(failingClient, 'listTools').mockRejectedValueOnce(
        new Error('list failed'),
      );
      createSpy.mockResolvedValueOnce(failingClient);
      expect(await toolset.getTools()).toHaveLength(2);
      expect(closeSpy).toHaveBeenCalledTimes(2);
    });

    it('does not retry getTools and forwards abortSignal when context signal aborts', async () => {
      const controller = new AbortController();
      const closeSpy = vi.spyOn(MCPSessionManager.prototype, 'closeSession');
      const client = new Client({name: 'test', version: '1.0.0'});
      const listTools = vi
        .spyOn(client, 'listTools')
        .mockImplementationOnce(async () => {
          controller.abort();
          throw new Error('stream aborted');
        });
      vi.spyOn(MCPSessionManager.prototype, 'createSession').mockResolvedValue(
        client,
      );
      const context = new ReadonlyContext(
        createInvocationContext('abort', controller.signal),
      );
      await expect(
        new McpToolset(stdioParams).getTools(context),
      ).rejects.toThrow('stream aborted');
      expect(listTools).toHaveBeenCalledTimes(1);
      expect(listTools).toHaveBeenCalledWith(undefined, {
        signal: controller.signal,
      });
      expect(closeSpy).toHaveBeenCalledTimes(1);
    });
  });
});
