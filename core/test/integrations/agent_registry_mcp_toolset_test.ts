/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {Client} from '@modelcontextprotocol/sdk/client/index.js';
import {StreamableHTTPClientTransport} from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import {beforeEach, describe, expect, it, vi} from 'vitest';
import {
  AgentRegistrySingleMCPToolset,
  Context,
  GCP_MCP_SERVER_DESTINATION_ID,
  InvocationContext,
} from '../../src/index.js';
import {StreamableHTTPConnectionParams} from '../../src/tools/mcp/mcp_session_manager.js';
import {logger} from '../../src/utils/logger.js';

const mockListTools = vi.fn().mockResolvedValue({
  tools: [
    {name: 'search', description: 'Search the web', inputSchema: {}},
    {name: 'fetch', description: 'Fetch a URL', inputSchema: {}},
  ],
});

const mockCallTool = vi.fn().mockResolvedValue({content: []});
const mockConnect = vi.fn().mockResolvedValue(undefined);
const mockClose = vi.fn().mockResolvedValue(undefined);

vi.mock('@modelcontextprotocol/sdk/client/index.js', () => ({
  Client: vi.fn().mockImplementation(function () {
    return {
      connect: mockConnect,
      close: mockClose,
      listTools: mockListTools,
      callTool: mockCallTool,
    };
  }),
}));

vi.mock('@modelcontextprotocol/sdk/client/streamableHttp.js', () => ({
  StreamableHTTPClientTransport: vi.fn().mockImplementation(function () {
    return {};
  }),
}));

const BASE_PARAMS: StreamableHTTPConnectionParams = {
  type: 'StreamableHTTPConnectionParams',
  url: 'https://example.com/mcp',
};

describe('AgentRegistrySingleMCPToolset', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockListTools.mockResolvedValue({
      tools: [
        {name: 'search', description: 'Search the web', inputSchema: {}},
        {name: 'fetch', description: 'Fetch a URL', inputSchema: {}},
      ],
    });
  });

  describe('getTools — tool name prefixing', () => {
    it('returns tools with unprefixed names when no prefix is set', async () => {
      const toolset = new AgentRegistrySingleMCPToolset({
        connectionParams: BASE_PARAMS,
      });
      const tools = await toolset.getTools();
      expect(tools.map((t) => t.name)).toEqual(['search', 'fetch']);
    });

    it('prefixes tool names with the configured prefix', async () => {
      const toolset = new AgentRegistrySingleMCPToolset({
        connectionParams: BASE_PARAMS,
        prefix: 'my_server',
      });
      const tools = await toolset.getTools();
      expect(tools.map((t) => t.name)).toEqual([
        'my_server_search',
        'my_server_fetch',
      ]);
    });
  });

  describe('getTools — destinationResourceId injection', () => {
    it('injects GCP_MCP_SERVER_DESTINATION_ID into each tool when set', async () => {
      const toolset = new AgentRegistrySingleMCPToolset({
        connectionParams: BASE_PARAMS,
        destinationResourceId: 'projects/p/locations/l/mcpServers/s',
      });
      const tools = await toolset.getTools();
      for (const tool of tools) {
        const meta = (
          tool as unknown as {customMetadata?: Record<string, string>}
        ).customMetadata;
        expect(meta?.[GCP_MCP_SERVER_DESTINATION_ID]).toBe(
          'projects/p/locations/l/mcpServers/s',
        );
      }
    });

    it('does not add customMetadata when destinationResourceId is not set', async () => {
      const toolset = new AgentRegistrySingleMCPToolset({
        connectionParams: BASE_PARAMS,
      });
      const tools = await toolset.getTools();
      for (const tool of tools) {
        const meta = (
          tool as unknown as {customMetadata?: Record<string, string>}
        ).customMetadata;
        expect(meta?.[GCP_MCP_SERVER_DESTINATION_ID]).toBeUndefined();
      }
    });
  });

  describe('getTools — toolFilter', () => {
    it('returns all tools when toolFilter is an empty array', async () => {
      const toolset = new AgentRegistrySingleMCPToolset({
        connectionParams: BASE_PARAMS,
        toolFilter: [],
      });
      const tools = await toolset.getTools();
      expect(tools).toHaveLength(2);
    });

    it('filters tools by name when toolFilter is a string array', async () => {
      const toolset = new AgentRegistrySingleMCPToolset({
        connectionParams: BASE_PARAMS,
        toolFilter: ['search'],
      });
      const tools = await toolset.getTools();
      expect(tools).toHaveLength(1);
      expect(tools[0].name).toBe('search');
    });

    it('filters by prefixed name when prefix and toolFilter are both set', async () => {
      const toolset = new AgentRegistrySingleMCPToolset({
        connectionParams: BASE_PARAMS,
        prefix: 'srv',
        toolFilter: ['srv_search'],
      });
      const tools = await toolset.getTools();
      expect(tools).toHaveLength(1);
      expect(tools[0].name).toBe('srv_search');
    });

    it('returns an empty list when no tool name matches the filter', async () => {
      const toolset = new AgentRegistrySingleMCPToolset({
        connectionParams: BASE_PARAMS,
        toolFilter: ['nonexistent'],
      });
      const tools = await toolset.getTools();
      expect(tools).toHaveLength(0);
    });
  });

  describe('getTools — headerProvider', () => {
    it('calls headerProvider and merges returned headers into requestInit', async () => {
      const headerProvider = vi
        .fn()
        .mockResolvedValue({'Authorization': 'Bearer token'});
      const toolset = new AgentRegistrySingleMCPToolset({
        connectionParams: BASE_PARAMS,
        headerProvider,
      });
      await toolset.getTools();
      expect(headerProvider).toHaveBeenCalledOnce();
    });

    it('merges headerProvider headers over existing transportOptions headers', async () => {
      const Transport = (
        await import('@modelcontextprotocol/sdk/client/streamableHttp.js')
      ).StreamableHTTPClientTransport as unknown as ReturnType<typeof vi.fn>;

      const toolset = new AgentRegistrySingleMCPToolset({
        connectionParams: {
          ...BASE_PARAMS,
          transportOptions: {
            requestInit: {
              headers: {'X-Existing': 'yes'} as Record<string, string>,
            },
          },
        },
        headerProvider: async () => ({'Authorization': 'Bearer new'}),
      });

      await toolset.getTools();

      const constructorArg = Transport.mock.calls.at(-1)?.[1];
      expect(constructorArg?.requestInit?.headers).toMatchObject({
        'X-Existing': 'yes',
        'Authorization': 'Bearer new',
      });
    });

    it('passes context to headerProvider when one is provided', async () => {
      const headerProvider = vi.fn().mockResolvedValue({});
      const context = {} as never;
      const toolset = new AgentRegistrySingleMCPToolset({
        connectionParams: BASE_PARAMS,
        headerProvider,
      });
      await toolset.getTools(context);
      expect(headerProvider).toHaveBeenCalledWith(context);
    });
  });

  describe('getTools — session cleanup', () => {
    it('keeps the shared discovery session active until close()', async () => {
      const toolset = new AgentRegistrySingleMCPToolset({
        connectionParams: BASE_PARAMS,
      });

      await toolset.getTools();

      expect(mockConnect).toHaveBeenCalledOnce();
      expect(mockClose).not.toHaveBeenCalled();

      await toolset.close();
      expect(mockClose).toHaveBeenCalledOnce();
    });

    it('keeps the shared session active when listing tools throws a regular error and closes on close()', async () => {
      mockListTools.mockRejectedValueOnce(new Error('discovery failed'));
      const toolset = new AgentRegistrySingleMCPToolset({
        connectionParams: BASE_PARAMS,
      });

      await expect(toolset.getTools()).rejects.toThrow('discovery failed');
      expect(mockClose).not.toHaveBeenCalled();

      await toolset.close();
      expect(mockClose).toHaveBeenCalledOnce();
    });

    it('evicts the stale session and retries once when listing tools throws a disconnected error', async () => {
      mockListTools.mockRejectedValueOnce(
        Object.assign(new Error('Connection closed'), {code: -32000}),
      );
      const toolset = new AgentRegistrySingleMCPToolset({
        connectionParams: BASE_PARAMS,
      });

      const tools = await toolset.getTools();
      expect(tools).toHaveLength(2);
      expect(mockConnect).toHaveBeenCalledTimes(2);
      expect(mockClose).toHaveBeenCalledTimes(1);

      await toolset.close();
      expect(mockClose).toHaveBeenCalledTimes(2);
    });

    it('preserves the discovery error when deferred close also fails', async () => {
      let rejectListTools: (err: Error) => void = () => {};
      const listStarted = new Promise<void>((resolve) => {
        mockListTools.mockImplementationOnce(() => {
          resolve();
          return new Promise((_, reject) => {
            rejectListTools = reject;
          });
        });
      });
      mockClose.mockRejectedValueOnce(new Error('close failed'));
      const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => {});
      const toolset = new AgentRegistrySingleMCPToolset({
        connectionParams: BASE_PARAMS,
      });

      const pendingGetTools = toolset.getTools();
      await listStarted;
      // Close while discovery is in flight so teardown is deferred to releaseSession.
      await toolset.close();
      expect(mockClose).not.toHaveBeenCalled();

      rejectListTools(new Error('discovery failed'));
      await expect(pendingGetTools).rejects.toThrow('discovery failed');
      expect(mockClose).toHaveBeenCalledOnce();
      expect(warnSpy).toHaveBeenCalledWith(
        expect.stringContaining('close failed'),
      );
      warnSpy.mockRestore();
    });
  });

  describe('close', () => {
    it('resolves without throwing', async () => {
      const toolset = new AgentRegistrySingleMCPToolset({
        connectionParams: BASE_PARAMS,
      });
      await expect(toolset.close()).resolves.toBeUndefined();
    });

    it('reuses a single shared session across discovery and returned McpTools until close()', async () => {
      const toolset = new AgentRegistrySingleMCPToolset({
        connectionParams: BASE_PARAMS,
      });
      const tools = await toolset.getTools();
      // Discovery opened one shared session and kept it open for tool calls.
      expect(mockConnect).toHaveBeenCalledTimes(1);
      expect(mockClose).toHaveBeenCalledTimes(0);

      const toolContext = new Context({
        invocationContext: {
          abortSignal: new AbortController().signal,
          session: {state: {}},
        } as unknown as InvocationContext,
      });
      await tools[0].runAsync({args: {q: 'adk'}, toolContext});
      await tools[1].runAsync({
        args: {url: 'https://example.com'},
        toolContext,
      });

      // Discovery and both tool calls shared the exact same session.
      expect(mockConnect).toHaveBeenCalledTimes(1);
      expect(mockCallTool).toHaveBeenCalledTimes(2);
      expect(mockClose).toHaveBeenCalledTimes(0);

      await toolset.close();
      expect(mockClose).toHaveBeenCalledTimes(1);

      // Calling close() again is a safe no-op.
      await toolset.close();
      expect(mockClose).toHaveBeenCalledTimes(1);
    });

    it('reuses the same MCPSessionManager and shared session across repeated getTools() calls when headers do not change', async () => {
      const toolset = new AgentRegistrySingleMCPToolset({
        connectionParams: BASE_PARAMS,
        headerProvider: async () => ({Authorization: 'Bearer stable-token'}),
      });

      const toolsStep1 = await toolset.getTools();
      const toolContext = new Context({
        invocationContext: {
          abortSignal: new AbortController().signal,
          session: {state: {}},
        } as unknown as InvocationContext,
      });
      await toolsStep1[0].runAsync({args: {q: 'step-1'}, toolContext});

      // Discovery and tool call reused 1 shared session.
      expect(mockConnect).toHaveBeenCalledTimes(1);
      expect(mockClose).toHaveBeenCalledTimes(0);

      const toolsStep2 = await toolset.getTools();
      // Second discovery reused the exact same shared session with no extra handshake.
      expect(mockConnect).toHaveBeenCalledTimes(1);
      expect(mockClose).toHaveBeenCalledTimes(0);

      // Tool from the second getTools() call also reuses the same session.
      await toolsStep2[1].runAsync({
        args: {url: 'https://example.com'},
        toolContext,
      });
      expect(mockConnect).toHaveBeenCalledTimes(1);
      expect(mockClose).toHaveBeenCalledTimes(0);

      await toolset.close();
      expect(mockClose).toHaveBeenCalledTimes(1);
    });

    it('replaces and closes the previous MCPSessionManager when resolved headers change', async () => {
      let token = 'Bearer token-1';
      const toolset = new AgentRegistrySingleMCPToolset({
        connectionParams: BASE_PARAMS,
        headerProvider: async () => ({Authorization: token}),
      });
      const toolContext = new Context({
        invocationContext: {
          abortSignal: new AbortController().signal,
          session: {state: {}},
        } as unknown as InvocationContext,
      });

      const tools1 = await toolset.getTools();
      await tools1[0].runAsync({args: {q: 'with-token-1'}, toolContext});
      expect(mockConnect).toHaveBeenCalledTimes(1);
      expect(mockClose).toHaveBeenCalledTimes(0);

      token = 'Bearer token-2';
      const tools2 = await toolset.getTools();
      // Previous manager's shared session was closed (close #1) and new manager connected (connect #2).
      expect(mockConnect).toHaveBeenCalledTimes(2);
      expect(mockClose).toHaveBeenCalledTimes(1);

      await tools2[0].runAsync({args: {q: 'with-token-2'}, toolContext});
      expect(mockConnect).toHaveBeenCalledTimes(2);
      expect(mockClose).toHaveBeenCalledTimes(1);

      await toolset.close();
      expect(mockClose).toHaveBeenCalledTimes(2);
    });

    it('protects in-flight discovery from premature teardown when a concurrent getTools() refreshes headers', async () => {
      let resolveFirstList!: (value: {
        tools: Array<{
          name: string;
          description: string;
          inputSchema: Record<string, unknown>;
        }>;
      }) => void;
      const firstListStarted = new Promise<void>((resolve) => {
        mockListTools.mockImplementationOnce(() => {
          resolve();
          return new Promise((res) => {
            resolveFirstList = res;
          });
        });
      });

      let token = 'Bearer token-1';
      const toolset = new AgentRegistrySingleMCPToolset({
        connectionParams: BASE_PARAMS,
        headerProvider: async () => ({Authorization: token}),
      });

      const firstGetTools = toolset.getTools();
      await firstListStarted;

      // Concurrent getTools() resolves refreshed headers while first listTools() is still in flight.
      token = 'Bearer token-2';
      const tools2 = await toolset.getTools();
      expect(tools2).toHaveLength(2);
      // First manager's session is still retained by in-flight discovery so it must NOT be closed yet.
      expect(mockClose).toHaveBeenCalledTimes(0);

      resolveFirstList({
        tools: [{name: 'search', description: 'Search', inputSchema: {}}],
      });
      const tools1 = await firstGetTools;
      expect(tools1).toHaveLength(1);
      // Deferred close ran once in-flight discovery released the superseded session.
      expect(mockClose).toHaveBeenCalledTimes(1);

      await toolset.close();
      expect(mockClose).toHaveBeenCalledTimes(2);
    });

    it('closes reopened sessions on superseded managers when toolset.close() runs', async () => {
      let token = 'Bearer token-1';
      const toolset = new AgentRegistrySingleMCPToolset({
        connectionParams: BASE_PARAMS,
        headerProvider: async () => ({Authorization: token}),
      });
      const toolContext = new Context({
        invocationContext: {
          abortSignal: new AbortController().signal,
          session: {state: {}},
        } as unknown as InvocationContext,
      });

      const tools1 = await toolset.getTools();
      token = 'Bearer token-2';
      const tools2 = await toolset.getTools();
      // Superseded manager1 closed its initial session (close #1); manager2 has 1 open session.
      expect(mockConnect).toHaveBeenCalledTimes(2);
      expect(mockClose).toHaveBeenCalledTimes(1);

      // Invoking an older tool from tools1 reopens a session on superseded manager1.
      await tools1[0].runAsync({args: {q: 'stale-tool'}, toolContext});
      await tools2[0].runAsync({args: {q: 'fresh-tool'}, toolContext});
      expect(mockConnect).toHaveBeenCalledTimes(3);
      expect(mockClose).toHaveBeenCalledTimes(1);

      // toolset.close() closes both manager2 and the reopened session on superseded manager1.
      await toolset.close();
      expect(mockClose).toHaveBeenCalledTimes(3);
    });

    it('handles Headers and tuple requestInit headers with case-insensitive key matching', async () => {
      let headerVariant: Record<string, string> = {
        Authorization: 'Bearer case-token',
      };
      const toolset = new AgentRegistrySingleMCPToolset({
        connectionParams: {
          ...BASE_PARAMS,
          transportOptions: {
            requestInit: {
              headers: new Headers([
                ['X-Base', 'base-val'],
                ['authorization', 'Bearer stale-base'],
              ]),
            },
          },
        },
        headerProvider: async () => headerVariant,
      });

      const toolContext = new Context({
        invocationContext: {
          abortSignal: new AbortController().signal,
          session: {state: {}},
        } as unknown as InvocationContext,
      });

      const tools1 = await toolset.getTools();
      expect(
        vi.mocked(StreamableHTTPClientTransport).mock.calls.at(-1)?.[1]
          ?.requestInit?.headers,
      ).toMatchObject({
        'x-base': 'base-val',
        Authorization: 'Bearer case-token',
      });
      await tools1[0].runAsync({args: {q: '1'}, toolContext});

      // Same token with different header name casing reuses the existing manager and shared session.
      headerVariant = {authorization: 'Bearer case-token'};
      const tools2 = await toolset.getTools();
      await tools2[1].runAsync({
        args: {url: 'https://example.com'},
        toolContext,
      });

      expect(mockConnect).toHaveBeenCalledTimes(1);
      expect(mockClose).toHaveBeenCalledTimes(0);

      await toolset.close();
      expect(mockClose).toHaveBeenCalledTimes(1);
    });

    it('reuses a single manager and session across concurrent cold-start getTools calls with identical headers', async () => {
      let releaseHeaders: () => void = () => {};
      const headerGate = new Promise<void>((resolve) => {
        releaseHeaders = resolve;
      });
      const toolset = new AgentRegistrySingleMCPToolset({
        connectionParams: BASE_PARAMS,
        headerProvider: async () => {
          await headerGate;
          return {Authorization: 'Bearer concurrent-token'};
        },
      });
      const toolContext = new Context({
        invocationContext: {
          abortSignal: new AbortController().signal,
          session: {state: {}},
        } as unknown as InvocationContext,
      });

      const p1 = toolset.getTools();
      const p2 = toolset.getTools();
      releaseHeaders();
      const [tools1, tools2] = await Promise.all([p1, p2]);

      // Both returned tools share the exact same underlying MCPSessionManager and session.
      await tools1[0].runAsync({args: {q: 'a'}, toolContext});
      await tools2[1].runAsync({
        args: {url: 'https://example.com'},
        toolContext,
      });

      expect(Client).toHaveBeenCalledTimes(1);
      expect(mockConnect).toHaveBeenCalledTimes(1);
      expect(mockClose).toHaveBeenCalledTimes(0);

      await toolset.close();
      expect(mockClose).toHaveBeenCalledTimes(1);
    });
  });
});
