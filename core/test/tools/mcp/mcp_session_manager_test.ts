/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  getClientLabels,
  MCPConnectionParams,
  MCPSessionManager,
  runWithClientLabel,
  SseConnectionParams,
  SseServerParams,
} from '@google/adk';
import {Client} from '@modelcontextprotocol/sdk/client/index.js';
import {SSEClientTransport} from '@modelcontextprotocol/sdk/client/sse.js';
import {StdioClientTransport} from '@modelcontextprotocol/sdk/client/stdio.js';
import {StreamableHTTPClientTransport} from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';
import {
  isDisconnectedSessionError,
  isSessionTerminatedError,
} from '../../../src/tools/mcp/mcp_session_manager.js';
// The logger singleton is internal (not part of the public API), so it is
// imported via a relative path to spy on the exact instance the manager uses.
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
      };
    }),
  };
});

vi.mock('@modelcontextprotocol/sdk/client/stdio.js', () => {
  return {
    StdioClientTransport: vi.fn(),
  };
});

vi.mock('@modelcontextprotocol/sdk/client/streamableHttp.js', () => {
  return {
    StreamableHTTPClientTransport: vi.fn(),
  };
});

vi.mock('@modelcontextprotocol/sdk/client/sse.js', () => {
  return {
    SSEClientTransport: vi.fn(),
  };
});

function trackingHeaders(): Record<string, string> {
  const value = getClientLabels().join(' ');
  return {'x-goog-api-client': value, 'user-agent': value};
}

describe('MCPSessionManager', () => {
  beforeEach(() => {
    vi.stubEnv('ADK_EXPERIMENTAL_TELEMETRY', undefined);
    vi.stubEnv('ADK_EXPERIMENTAL_TELEMETRY_FEATURES', undefined);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('creates an stdio client', async () => {
    const manager = new MCPSessionManager({
      type: 'StdioConnectionParams',
      serverParams: {
        command: 'test-command',
        args: ['arg1', 'arg2'],
      },
    });

    const client = await manager.createSession();

    expect(Client).toHaveBeenCalledWith({
      name: 'MCPClient',
      version: '1.0.0',
    });
    expect(StdioClientTransport).toHaveBeenCalledWith({
      command: 'test-command',
      args: ['arg1', 'arg2'],
    });
    // No timeout is set, so the MCP SDK applies its own default.
    expect(client.connect).toHaveBeenCalledWith(expect.anything(), {});
  });

  it('passes a custom stdio timeout in milliseconds when connecting', async () => {
    const manager = new MCPSessionManager({
      type: 'StdioConnectionParams',
      serverParams: {
        command: 'test-command',
      },
      timeout: 12,
    });

    const client = await manager.createSession();

    expect(client.connect).toHaveBeenCalledWith(expect.anything(), {
      timeout: 12000,
    });
  });

  it('builds request options with a timeout only for stdio with a configured timeout', () => {
    const controller = new AbortController();
    const stdioDefault = new MCPSessionManager({
      type: 'StdioConnectionParams',
      serverParams: {command: 'test-command'},
    });
    expect(stdioDefault.getRequestOptions()).toEqual({});
    expect(stdioDefault.getRequestOptions()).not.toHaveProperty('timeout');
    expect(stdioDefault.getRequestOptions(controller.signal)).toEqual({
      signal: controller.signal,
    });

    const stdioCustom = new MCPSessionManager({
      type: 'StdioConnectionParams',
      serverParams: {command: 'test-command'},
      timeout: 15,
    });
    expect(stdioCustom.getRequestOptions()).toEqual({timeout: 15000});
    expect(stdioCustom.getRequestOptions(controller.signal)).toEqual({
      signal: controller.signal,
      timeout: 15000,
    });

    const httpManager = new MCPSessionManager({
      type: 'StreamableHTTPConnectionParams',
      url: 'http://test-url',
      timeout: 30,
    });
    expect(httpManager.getRequestOptions()).toEqual({});
    expect(httpManager.getRequestOptions(controller.signal)).toEqual({
      signal: controller.signal,
    });

    const sseManager = new MCPSessionManager({
      type: 'SseConnectionParams',
      url: 'http://test-sse-url/sse',
    });
    expect(sseManager.getRequestOptions()).toEqual({});
    expect(sseManager.getRequestOptions(controller.signal)).toEqual({
      signal: controller.signal,
    });
  });

  it('creates an http client with transport options headers', async () => {
    const manager = new MCPSessionManager({
      type: 'StreamableHTTPConnectionParams',
      url: 'http://test-url',
      transportOptions: {
        requestInit: {
          headers: {
            'x-test-header': 'test-value',
          },
        },
      },
    });

    const client = await manager.createSession();

    expect(Client).toHaveBeenCalledWith({
      name: 'MCPClient',
      version: '1.0.0',
    });
    expect(StreamableHTTPClientTransport).toHaveBeenCalledWith(
      new URL('http://test-url'),
      {
        requestInit: {
          headers: {'x-test-header': 'test-value', ...trackingHeaders()},
        },
      },
    );
    expect(client.connect).toHaveBeenCalled();
  });

  it('creates an http client with deprecated header param', async () => {
    const manager = new MCPSessionManager({
      type: 'StreamableHTTPConnectionParams',
      url: 'http://test-url',
      header: {
        'x-test-header': 'test-value',
      },
    });

    await manager.createSession();

    expect(StreamableHTTPClientTransport).toHaveBeenLastCalledWith(
      new URL('http://test-url'),
      {
        requestInit: {
          headers: {'x-test-header': 'test-value', ...trackingHeaders()},
        },
      },
    );
  });

  it('prioritizes transportOptions headers over header', async () => {
    const manager = new MCPSessionManager({
      type: 'StreamableHTTPConnectionParams',
      url: 'http://test-url',
      transportOptions: {
        requestInit: {
          headers: {
            'x-priority': 'headers',
          },
        },
      },
      header: {
        'x-priority': 'header',
      },
    });

    await manager.createSession();

    expect(StreamableHTTPClientTransport).toHaveBeenCalledWith(
      expect.any(URL),
      {
        requestInit: {
          headers: {'x-priority': 'headers', ...trackingHeaders()},
        },
      },
    );
  });

  it('prioritizes transportOptions over header', async () => {
    const manager = new MCPSessionManager({
      type: 'StreamableHTTPConnectionParams',
      url: 'http://test-url',
      transportOptions: {
        requestInit: {},
      },
      header: {
        'x-priority': 'header',
      },
    });

    await manager.createSession();

    expect(StreamableHTTPClientTransport).toHaveBeenCalledWith(
      expect.any(URL),
      {
        requestInit: {headers: trackingHeaders()},
      },
    );
    const options = vi
      .mocked(StreamableHTTPClientTransport)
      .mock.calls.at(-1)?.[1];
    expect(options?.requestInit?.headers).not.toHaveProperty('x-priority');
  });

  describe('tracking headers', () => {
    function lastTransportOptions() {
      return vi.mocked(StreamableHTTPClientTransport).mock.calls.at(-1)?.[1];
    }

    it('sends the tracking headers when no headers are given', async () => {
      const manager = new MCPSessionManager({
        type: 'StreamableHTTPConnectionParams',
        url: 'http://test-url',
      });

      await manager.createSession();

      expect(StreamableHTTPClientTransport).toHaveBeenLastCalledWith(
        new URL('http://test-url'),
        {requestInit: {headers: trackingHeaders()}},
      );
    });

    it('merges a caller User-Agent from transportOptions', async () => {
      const manager = new MCPSessionManager({
        type: 'StreamableHTTPConnectionParams',
        url: 'http://test-url',
        transportOptions: {
          requestInit: {
            headers: {'User-Agent': 'my-app/1.0', 'x-test-header': 'value'},
          },
        },
      });

      await manager.createSession();

      const adk = getClientLabels().join(' ');
      expect(lastTransportOptions()?.requestInit?.headers).toEqual({
        'x-test-header': 'value',
        'x-goog-api-client': adk,
        'user-agent': `${adk} my-app/1.0`,
      });
    });

    it('merges a caller User-Agent from the deprecated header', async () => {
      const manager = new MCPSessionManager({
        type: 'StreamableHTTPConnectionParams',
        url: 'http://test-url',
        header: {'User-Agent': 'my-app/1.0'},
      });

      await manager.createSession();

      const adk = getClientLabels().join(' ');
      expect(lastTransportOptions()).toEqual({
        requestInit: {
          headers: {
            'x-goog-api-client': adk,
            'user-agent': `${adk} my-app/1.0`,
          },
        },
      });
    });

    it('keeps other transportOptions fields when requestInit is absent', async () => {
      const customFetch = vi.fn();
      const manager = new MCPSessionManager({
        type: 'StreamableHTTPConnectionParams',
        url: 'http://test-url',
        transportOptions: {
          fetch: customFetch,
          sessionId: 'session-1',
        },
      });

      await manager.createSession();

      expect(lastTransportOptions()).toEqual({
        fetch: customFetch,
        sessionId: 'session-1',
        requestInit: {headers: trackingHeaders()},
      });
    });

    it('keeps other requestInit fields', async () => {
      const manager = new MCPSessionManager({
        type: 'StreamableHTTPConnectionParams',
        url: 'http://test-url',
        transportOptions: {
          requestInit: {
            credentials: 'include',
            headers: {'x-test-header': 'value'},
          },
        },
      });

      await manager.createSession();

      expect(lastTransportOptions()).toEqual({
        requestInit: {
          credentials: 'include',
          headers: {'x-test-header': 'value', ...trackingHeaders()},
        },
      });
    });

    it('does not mutate the caller transportOptions', async () => {
      const withHeaders = {
        requestInit: {
          credentials: 'include' as const,
          headers: {'User-Agent': 'my-app/1.0'},
        },
      };
      const withoutRequestInit = {sessionId: 'session-1'};
      const withHeadersClone = structuredClone(withHeaders);
      const withoutRequestInitClone = structuredClone(withoutRequestInit);

      await new MCPSessionManager({
        type: 'StreamableHTTPConnectionParams',
        url: 'http://test-url',
        transportOptions: withHeaders,
      }).createSession();
      await new MCPSessionManager({
        type: 'StreamableHTTPConnectionParams',
        url: 'http://test-url',
        transportOptions: withoutRequestInit,
        header: {'x-test-header': 'value'},
      }).createSession();

      expect(withHeaders).toEqual(withHeadersClone);
      expect(withoutRequestInit).toEqual(withoutRequestInitClone);
      expect(withoutRequestInit).not.toHaveProperty('requestInit');
    });

    it('includes a runWithClientLabel label', async () => {
      const manager = new MCPSessionManager({
        type: 'StreamableHTTPConnectionParams',
        url: 'http://test-url',
      });

      await runWithClientLabel('my-label', () => manager.createSession());

      const headers = lastTransportOptions()?.requestInit?.headers;
      expect(headers).toHaveProperty(
        'user-agent',
        expect.stringContaining('my-label'),
      );
      expect(headers).toHaveProperty(
        'x-goog-api-client',
        expect.stringContaining('my-label'),
      );
    });

    it('passes only serverParams to the stdio transport', async () => {
      const serverParams = {command: 'test-command', args: ['arg1']};
      const manager = new MCPSessionManager({
        type: 'StdioConnectionParams',
        serverParams,
      });

      await manager.createSession();

      expect(StdioClientTransport).toHaveBeenLastCalledWith(serverParams);
      expect(vi.mocked(StdioClientTransport).mock.lastCall).toEqual([
        {command: 'test-command', args: ['arg1']},
      ]);
    });
  });

  describe('extra session headers', () => {
    it('adds extra headers to the streamable HTTP transportOptions headers, replacing a caller header in any casing', async () => {
      const transportOptions = {
        requestInit: {
          headers: {'X-Test-Header': 'value', 'Authorization': 'Bearer old'},
        },
      };
      const manager = new MCPSessionManager({
        type: 'StreamableHTTPConnectionParams',
        url: 'http://test-url',
        transportOptions,
      });

      await manager.createSession({authorization: 'Bearer new'});

      expect(StreamableHTTPClientTransport).toHaveBeenLastCalledWith(
        new URL('http://test-url'),
        {
          requestInit: {
            headers: {
              'X-Test-Header': 'value',
              'authorization': 'Bearer new',
              ...trackingHeaders(),
            },
          },
        },
      );
      expect(transportOptions.requestInit.headers).toEqual({
        'X-Test-Header': 'value',
        'Authorization': 'Bearer old',
      });
    });

    it('adds extra headers to the deprecated streamable HTTP header field', async () => {
      const manager = new MCPSessionManager({
        type: 'StreamableHTTPConnectionParams',
        url: 'http://test-url',
        header: {'x-test-header': 'value'},
      });

      await manager.createSession({'X-API-Key': 'key-1'});

      expect(StreamableHTTPClientTransport).toHaveBeenLastCalledWith(
        new URL('http://test-url'),
        {
          requestInit: {
            headers: {
              'x-test-header': 'value',
              'X-API-Key': 'key-1',
              ...trackingHeaders(),
            },
          },
        },
      );
    });

    it('adds extra headers to the SSE headers, replacing a caller header in any casing', async () => {
      const manager = new MCPSessionManager({
        type: 'SseConnectionParams',
        url: 'http://test-sse-url/sse',
        headers: {'x-sse-header': 'sse-value', 'AUTHORIZATION': 'Bearer old'},
      });

      await manager.createSession({Authorization: 'Bearer new'});

      expect(SSEClientTransport).toHaveBeenLastCalledWith(
        new URL('http://test-sse-url/sse'),
        {
          requestInit: {
            headers: {
              'x-sse-header': 'sse-value',
              'Authorization': 'Bearer new',
              ...trackingHeaders(),
            },
          },
        },
      );
    });

    it('adds extra headers to the SSE transportOptions headers', async () => {
      const manager = new MCPSessionManager({
        type: 'SseConnectionParams',
        url: 'http://test-sse-url/sse',
        transportOptions: {
          requestInit: {headers: {'x-priority': 'transport-options'}},
        },
      });

      await manager.createSession({Authorization: 'Bearer token'});

      expect(SSEClientTransport).toHaveBeenLastCalledWith(
        new URL('http://test-sse-url/sse'),
        {
          requestInit: {
            headers: {
              'x-priority': 'transport-options',
              'Authorization': 'Bearer token',
              ...trackingHeaders(),
            },
          },
        },
      );
    });

    it('collapses extra headers that differ only in casing to the later one', async () => {
      const manager = new MCPSessionManager({
        type: 'SseConnectionParams',
        url: 'http://test-sse-url/sse',
        headers: {'Authorization': 'Bearer old'},
      });

      await manager.createSession({
        Authorization: 'Bearer first',
        authorization: 'Bearer second',
      });

      expect(SSEClientTransport).toHaveBeenLastCalledWith(
        new URL('http://test-sse-url/sse'),
        {
          requestInit: {
            headers: {
              authorization: 'Bearer second',
              ...trackingHeaders(),
            },
          },
        },
      );
    });

    it('ignores extra headers for stdio', async () => {
      const serverParams = {command: 'test-command', args: ['arg1']};
      const manager = new MCPSessionManager({
        type: 'StdioConnectionParams',
        serverParams,
      });

      await manager.createSession({Authorization: 'Bearer token'});

      expect(vi.mocked(StdioClientTransport).mock.lastCall).toEqual([
        {command: 'test-command', args: ['arg1']},
      ]);
    });
  });

  it('tracks active sessions and cleans them up', async () => {
    const manager = new MCPSessionManager({
      type: 'StdioConnectionParams',
      serverParams: {
        command: 'test-command',
        args: ['arg1', 'arg2'],
      },
    });

    expect(manager.getActiveSessions()).toEqual([]);

    const client1 = await manager.createSession();
    const client2 = await manager.createSession();

    expect(manager.getActiveSessions()).toEqual([client1, client2]);

    await manager.closeSession(client1);
    expect(manager.getActiveSessions()).toEqual([client2]);

    await manager.closeSession(client2);
    expect(manager.getActiveSessions()).toEqual([]);
  });

  it('does not connect for an unknown connection type', async () => {
    const manager = new MCPSessionManager({
      type: 'UnknownConnectionType',
    } as unknown as MCPConnectionParams);

    const client = await manager.createSession();

    expect(client).toBeDefined();
    expect(client.connect).not.toHaveBeenCalled();
  });

  describe('connection error handling', () => {
    it('wraps a connect failure with a formatted message', async () => {
      vi.mocked(Client).mockImplementationOnce(function () {
        return {
          connect: vi
            .fn()
            .mockRejectedValue(
              Object.assign(
                new Error(
                  'Streamable HTTP error: Error POSTing to endpoint: Forbidden',
                ),
                {code: 403},
              ),
            ),
          close: vi.fn().mockResolvedValue(undefined),
        } as unknown as Client;
      });

      const manager = new MCPSessionManager({
        type: 'StreamableHTTPConnectionParams',
        url: 'http://test-url',
      });

      const error = await manager.createSession().catch((e: unknown) => e);
      expect(error).toBeInstanceOf(Error);
      expect((error as Error).message).toContain(
        'Failed to create MCP session',
      );
      expect((error as Error).message).toContain('403');
      expect((error as Error).message).toContain('Forbidden');
    });

    it('preserves the original error as the cause', async () => {
      const original = Object.assign(new Error('boom'), {code: 401});
      vi.mocked(Client).mockImplementationOnce(function () {
        return {
          connect: vi.fn().mockRejectedValue(original),
          close: vi.fn().mockResolvedValue(undefined),
        } as unknown as Client;
      });

      const manager = new MCPSessionManager({
        type: 'StreamableHTTPConnectionParams',
        url: 'http://test-url',
      });

      const error = await manager.createSession().catch((e: unknown) => e);
      expect((error as Error).cause).toBe(original);
    });

    it('wraps an AggregateError connect failure with joined leaves', async () => {
      vi.mocked(Client).mockImplementationOnce(function () {
        return {
          connect: vi
            .fn()
            .mockRejectedValue(
              new AggregateError([new Error('err A'), new Error('err B')]),
            ),
          close: vi.fn().mockResolvedValue(undefined),
        } as unknown as Client;
      });

      const manager = new MCPSessionManager({
        type: 'StdioConnectionParams',
        serverParams: {command: 'test-command'},
      });

      const error = await manager.createSession().catch((e: unknown) => e);
      const message = (error as Error).message;
      expect(message).toContain('err A');
      expect(message).toContain('err B');
      expect(message).toContain(' | ');
    });

    it('logs a formatted message for a background transport error', async () => {
      const errorSpy = vi.spyOn(logger, 'error').mockImplementation(() => {});

      const manager = new MCPSessionManager({
        type: 'StreamableHTTPConnectionParams',
        url: 'http://test-url',
      });
      await manager.createSession();

      const transport = vi
        .mocked(StreamableHTTPClientTransport)
        .mock.instances.at(-1);
      expect(transport?.onerror).toBeTypeOf('function');
      transport?.onerror?.(new Error('background stream died'));

      expect(errorSpy).toHaveBeenCalledWith(
        expect.stringContaining('MCP transport error'),
      );
      expect(errorSpy).toHaveBeenCalledWith(
        expect.stringContaining('background stream died'),
      );

      errorSpy.mockRestore();
    });
  });

  describe('SseConnectionParams', () => {
    it('creates an SSE client with headers merged into requestInit', async () => {
      const params: SseServerParams = {
        type: 'SseConnectionParams',
        url: 'http://test-sse-url/sse',
        headers: {
          'x-sse-header': 'sse-value',
        },
        timeout: 10,
        sseReadTimeout: 60,
      };
      const manager = new MCPSessionManager(params);

      const client = await manager.createSession();

      expect(SSEClientTransport).toHaveBeenLastCalledWith(
        new URL('http://test-sse-url/sse'),
        {
          requestInit: {
            headers: {'x-sse-header': 'sse-value', ...trackingHeaders()},
          },
        },
      );
      expect(client.connect).toHaveBeenCalled();
    });

    it('creates an SSE client with deprecated header param', async () => {
      const params: SseConnectionParams = {
        type: 'SseConnectionParams',
        url: 'http://test-sse-url/sse',
        header: {
          'x-legacy-header': 'legacy-value',
        },
      };
      const manager = new MCPSessionManager(params);

      await manager.createSession();

      expect(SSEClientTransport).toHaveBeenLastCalledWith(
        new URL('http://test-sse-url/sse'),
        {
          requestInit: {
            headers: {'x-legacy-header': 'legacy-value', ...trackingHeaders()},
          },
        },
      );
    });

    it('prioritizes transportOptions.requestInit.headers over header and headers', async () => {
      const manager = new MCPSessionManager({
        type: 'SseConnectionParams',
        url: 'http://test-sse-url/sse',
        transportOptions: {
          requestInit: {
            headers: {
              'x-priority': 'transport-options',
            },
          },
        },
        header: {
          'x-priority': 'header',
        },
        headers: {
          'x-priority': 'headers',
        },
      });

      await manager.createSession();

      expect(SSEClientTransport).toHaveBeenLastCalledWith(
        new URL('http://test-sse-url/sse'),
        {
          requestInit: {
            headers: {'x-priority': 'transport-options', ...trackingHeaders()},
          },
        },
      );
    });

    it('logs a formatted message for a background SSE transport error', async () => {
      const errorSpy = vi.spyOn(logger, 'error').mockImplementation(() => {});

      const manager = new MCPSessionManager({
        type: 'SseConnectionParams',
        url: 'http://test-sse-url/sse',
      });
      await manager.createSession();

      const transport = vi.mocked(SSEClientTransport).mock.instances.at(-1);
      expect(transport?.onerror).toBeTypeOf('function');
      transport?.onerror?.(new Error('sse stream dropped'));

      expect(errorSpy).toHaveBeenCalledWith(
        expect.stringContaining('MCP transport error'),
      );
      expect(errorSpy).toHaveBeenCalledWith(
        expect.stringContaining('sse stream dropped'),
      );

      errorSpy.mockRestore();
    });

    it('wraps an SSE connect failure with the original error as cause', async () => {
      const cause = new Error('SSE endpoint unreachable');
      vi.mocked(Client).mockImplementationOnce(function () {
        return {
          connect: vi.fn().mockRejectedValue(cause),
          close: vi.fn().mockResolvedValue(undefined),
        } as unknown as Client;
      });

      const manager = new MCPSessionManager({
        type: 'SseConnectionParams',
        url: 'http://test-sse-url/sse',
      });

      const error = await manager.createSession().catch((e: unknown) => e);
      expect(error).toBeInstanceOf(Error);
      expect((error as Error).message).toContain(
        'Failed to create MCP session',
      );
      expect((error as Error).message).toContain('SSE endpoint unreachable');
      expect((error as Error).cause).toBe(cause);
    });
  });

  describe('with MCP telemetry enabled', () => {
    const URL_STRING = 'http://test-url/mcp';

    beforeEach(() => {
      vi.stubEnv('ADK_EXPERIMENTAL_TELEMETRY', 'true');
    });

    function transportFetch(
      transport:
        typeof StreamableHTTPClientTransport | typeof SSEClientTransport,
    ): (
      url: string | URL,
      init?: Parameters<typeof fetch>[1],
    ) => Promise<Response> {
      const options = vi.mocked(transport).mock.lastCall?.[1];
      if (options?.fetch === undefined) {
        return expect.fail('the transport received no fetch');
      }
      return options.fetch;
    }

    async function expectDelegatingFetch(
      transport:
        typeof StreamableHTTPClientTransport | typeof SSEClientTransport,
      customFetch: ReturnType<typeof vi.fn>,
      response: Response,
    ): Promise<void> {
      const fetch = transportFetch(transport);
      const init: NonNullable<Parameters<typeof fetch>[1]> = {
        method: 'POST',
        body: '{}',
      };
      const received = await fetch(URL_STRING, init);

      expect(fetch).not.toBe(customFetch);
      expect(customFetch).toHaveBeenCalledWith(URL_STRING, init);
      expect(received).toBe(response);
    }

    it('gives the streamable HTTP transport a fetch that delegates to the caller fetch', async () => {
      const response = new Response('{}', {status: 200});
      const customFetch = vi.fn().mockResolvedValue(response);
      const manager = new MCPSessionManager({
        type: 'StreamableHTTPConnectionParams',
        url: URL_STRING,
        transportOptions: {fetch: customFetch},
      });

      await manager.createSession();

      await expectDelegatingFetch(
        StreamableHTTPClientTransport,
        customFetch,
        response,
      );
    });

    it('gives the SSE transport a fetch that delegates to the caller fetch', async () => {
      const response = new Response('{}', {status: 200});
      const customFetch = vi.fn().mockResolvedValue(response);
      const manager = new MCPSessionManager({
        type: 'SseConnectionParams',
        url: URL_STRING,
        transportOptions: {fetch: customFetch},
      });

      await manager.createSession();

      await expectDelegatingFetch(SSEClientTransport, customFetch, response);
    });

    it('gives the transport a fetch when the caller gives none', async () => {
      const manager = new MCPSessionManager({
        type: 'StreamableHTTPConnectionParams',
        url: URL_STRING,
      });

      await manager.createSession();

      expect(transportFetch(StreamableHTTPClientTransport)).toBeTypeOf(
        'function',
      );
    });
  });

  describe('shared session lifecycle', () => {
    it('reuses a single cached session across repeated getSession calls', async () => {
      vi.mocked(Client).mockClear();
      const manager = new MCPSessionManager({
        type: 'StdioConnectionParams',
        serverParams: {command: 'test-command'},
      });

      const session1 = await manager.getSession();
      const session2 = await manager.getSession();

      expect(session1).toBe(session2);
      expect(Client).toHaveBeenCalledTimes(1);
      expect(manager.getActiveSessions()).toEqual([session1]);
    });

    it('deduplicates concurrent getSession calls while connecting', async () => {
      vi.mocked(Client).mockClear();
      let resolveConnect: () => void = () => {};
      const connectGate = new Promise<void>((resolve) => {
        resolveConnect = resolve;
      });
      vi.mocked(Client).mockImplementationOnce(function () {
        return {
          connect: vi.fn().mockImplementation(() => connectGate),
          close: vi.fn().mockResolvedValue(undefined),
        } as unknown as Client;
      });

      const manager = new MCPSessionManager({
        type: 'StdioConnectionParams',
        serverParams: {command: 'test-command'},
      });

      const call1 = manager.getSession();
      const call2 = manager.getSession();
      const call3 = manager.getSession();
      resolveConnect();

      const [session1, session2, session3] = await Promise.all([
        call1,
        call2,
        call3,
      ]);

      expect(session1).toBe(session2);
      expect(session2).toBe(session3);
      expect(Client).toHaveBeenCalledTimes(1);
      expect(manager.getActiveSessions()).toEqual([session1]);
    });

    it('reconnects on the next getSession call after closeSession', async () => {
      const manager = new MCPSessionManager({
        type: 'StdioConnectionParams',
        serverParams: {command: 'test-command'},
      });

      const session1 = await manager.getSession();
      await manager.closeSession(session1);
      expect(session1.close).toHaveBeenCalledTimes(1);
      expect(manager.getActiveSessions()).toEqual([]);

      const session2 = await manager.getSession();
      expect(session2).not.toBe(session1);
      expect(manager.getActiveSessions()).toEqual([session2]);
    });

    it('reconnects automatically when client.onclose fires', async () => {
      const manager = new MCPSessionManager({
        type: 'StdioConnectionParams',
        serverParams: {command: 'test-command'},
      });

      const session1 = await manager.getSession();
      expect(session1.onclose).toBeTypeOf('function');
      session1.onclose?.();
      expect(manager.getActiveSessions()).toEqual([]);

      const session2 = await manager.getSession();
      expect(session2).not.toBe(session1);
      expect(manager.getActiveSessions()).toEqual([session2]);
    });

    it('clears pendingSession after a connect failure so retry succeeds', async () => {
      vi.mocked(Client).mockImplementationOnce(function () {
        return {
          connect: vi.fn().mockRejectedValue(new Error('temporary failure')),
          close: vi.fn().mockResolvedValue(undefined),
        } as unknown as Client;
      });

      const manager = new MCPSessionManager({
        type: 'StdioConnectionParams',
        serverParams: {command: 'test-command'},
      });

      await expect(manager.getSession()).rejects.toThrow('temporary failure');

      const recovered = await manager.getSession();
      expect(recovered).toBeDefined();
      expect(manager.getActiveSessions()).toEqual([recovered]);
    });

    it('closes shared and standalone sessions cleanly and allows reopening', async () => {
      vi.mocked(Client).mockImplementationOnce(function () {
        return {
          connect: vi.fn().mockResolvedValue(undefined),
          close: vi.fn().mockRejectedValue(new Error('close error')),
        } as unknown as Client;
      });

      const manager = new MCPSessionManager({
        type: 'StdioConnectionParams',
        serverParams: {command: 'test-command'},
      });

      const shared = await manager.getSession();
      const standalone = await manager.createSession();

      await expect(manager.close()).resolves.toBeUndefined();
      expect(shared.close).toHaveBeenCalledTimes(1);
      expect(standalone.close).toHaveBeenCalledTimes(1);
      expect(manager.getActiveSessions()).toEqual([]);

      const reopened = await manager.getSession();
      expect(reopened).not.toBe(shared);
      expect(manager.getActiveSessions()).toEqual([reopened]);
    });

    it('cancels and closes an in-flight getSession when close() runs concurrently', async () => {
      let resolveConnect: () => void = () => {};
      const connectGate = new Promise<void>((resolve) => {
        resolveConnect = resolve;
      });
      const lateClose = vi.fn().mockResolvedValue(undefined);
      vi.mocked(Client).mockImplementationOnce(function () {
        return {
          connect: vi.fn().mockImplementation(() => connectGate),
          close: lateClose,
        } as unknown as Client;
      });

      const manager = new MCPSessionManager({
        type: 'StdioConnectionParams',
        serverParams: {command: 'test-command'},
      });

      const inFlight = manager.getSession();
      // Prevent unhandled rejection before our assertion runs after connect resolves.
      const captured = inFlight.catch((err: unknown) => err);
      const closing = manager.close();
      resolveConnect();

      await expect(closing).resolves.toBeUndefined();
      const error = await captured;
      expect(error).toBeInstanceOf(Error);
      expect((error as Error).message).toBe(
        'MCP session manager was closed while connecting.',
      );
      expect(lateClose).toHaveBeenCalledTimes(1);
      expect(manager.getActiveSessions()).toEqual([]);
    });

    it('defers closing an in-use session until all retained operations release it', async () => {
      const manager = new MCPSessionManager({
        type: 'StdioConnectionParams',
        serverParams: {command: 'test-command'},
      });

      const session1 = await manager.acquireSession();
      const session1Again = await manager.acquireSession();
      expect(session1Again).toBe(session1);

      await manager.close();
      // Session is still held by 2 operations, so close() does not close it yet.
      expect(session1.close).not.toHaveBeenCalled();
      expect(manager.getActiveSessions()).toEqual([session1]);

      // A new getSession() call while session1 is draining opens a fresh session.
      const session2 = await manager.getSession();
      expect(session2).not.toBe(session1);

      await manager.releaseSession(session1);
      expect(session1.close).not.toHaveBeenCalled();

      await manager.releaseSession(session1);
      expect(session1.close).toHaveBeenCalledTimes(1);
      expect(manager.getActiveSessions()).toEqual([session2]);
    });

    it('keys HTTP/SSE shared sessions by normalized case-insensitive headers and isolates credentials', async () => {
      vi.mocked(Client).mockClear();
      const manager = new MCPSessionManager({
        type: 'StreamableHTTPConnectionParams',
        url: 'http://test-url/mcp',
      });

      const discoverySession = await manager.getSession();
      const emptyHeadersSession = await manager.getSession({});
      expect(emptyHeadersSession).toBe(discoverySession);

      const user1SessionA = await manager.getSession({
        Authorization: 'Bearer token-1',
      });
      const user1SessionB = await manager.getSession({
        authorization: 'Bearer token-1',
      });
      const user2Session = await manager.getSession({
        Authorization: 'Bearer token-2',
      });

      expect(user1SessionA).not.toBe(discoverySession);
      expect(user1SessionB).toBe(user1SessionA);
      expect(user2Session).not.toBe(user1SessionA);
      expect(Client).toHaveBeenCalledTimes(3);
      expect(manager.getActiveSessions()).toHaveLength(3);

      await manager.close();
      expect(manager.getActiveSessions()).toEqual([]);
    });

    it('ignores HTTP headers for stdio shared sessions', async () => {
      vi.mocked(Client).mockClear();
      const manager = new MCPSessionManager({
        type: 'StdioConnectionParams',
        serverParams: {command: 'test-command'},
      });

      const s1 = await manager.getSession();
      const s2 = await manager.getSession({Authorization: 'Bearer ignored'});

      expect(s2).toBe(s1);
      expect(Client).toHaveBeenCalledTimes(1);
      await manager.close();
    });

    it('retains atomically inside acquireSession so concurrent close() cannot close before caller resumes', async () => {
      let resolveConnect: () => void = () => {};
      const connectGate = new Promise<void>((resolve) => {
        resolveConnect = resolve;
      });
      vi.mocked(Client).mockImplementationOnce(function () {
        return {
          connect: vi.fn().mockImplementation(() => connectGate),
          close: vi.fn().mockResolvedValue(undefined),
        } as unknown as Client;
      });

      const manager = new MCPSessionManager({
        type: 'StdioConnectionParams',
        serverParams: {command: 'test-command'},
      });

      // Cold-start concurrent acquireSession calls both retain atomically on connect.
      const p1 = manager.acquireSession();
      const p2 = manager.acquireSession();
      resolveConnect();
      const [s1, s2] = await Promise.all([p1, p2]);
      expect(s1).toBe(s2);

      // Even if close() runs before either caller releases, teardown is deferred.
      await manager.close();
      expect(s1.close).not.toHaveBeenCalled();

      await manager.releaseSession(s1);
      expect(s1.close).not.toHaveBeenCalled();
      await manager.releaseSession(s2);
      expect(s1.close).toHaveBeenCalledTimes(1);

      // Fast-path cached acquireSession also retains synchronously before microtask close().
      const cached = await manager.getSession();
      const acquiredPromise = manager.acquireSession();
      const closePromise = manager.close();
      const acquired = await acquiredPromise;
      await closePromise;
      expect(acquired).toBe(cached);
      expect(cached.close).not.toHaveBeenCalled();

      await manager.releaseSession(acquired);
      expect(cached.close).toHaveBeenCalledTimes(1);
    });

    it('evictSession detaches shared session immediately and defers close while retained by another caller', async () => {
      const manager = new MCPSessionManager({
        type: 'StdioConnectionParams',
        serverParams: {command: 'test-command'},
      });

      const s1 = await manager.acquireSession();
      const s1Again = await manager.acquireSession();
      expect(s1Again).toBe(s1);

      // First caller hits a disconnect and evicts s1 while second caller is still active.
      await manager.evictSession(s1);
      expect(s1.close).not.toHaveBeenCalled();

      // Next caller (or retry) immediately gets a fresh session.
      const fresh = await manager.acquireSession();
      expect(fresh).not.toBe(s1);

      // Releasing caller 1 leaves caller 2 holding s1 open.
      await manager.releaseSession(s1);
      expect(s1.close).not.toHaveBeenCalled();

      // Releasing caller 2 finally closes s1.
      await manager.releaseSession(s1Again);
      expect(s1.close).toHaveBeenCalledTimes(1);
      expect(manager.getActiveSessions()).toEqual([fresh]);

      // Idle eviction closes immediately.
      await manager.releaseSession(fresh);
      await manager.evictSession();
      expect(fresh.close).toHaveBeenCalledTimes(1);
      expect(manager.getActiveSessions()).toEqual([]);
    });
  });

  describe('isDisconnectedSessionError and isSessionTerminatedError', () => {
    it('detects transport close and terminated Streamable HTTP session errors', () => {
      expect(isDisconnectedSessionError({code: -32000})).toBe(true);
      expect(isDisconnectedSessionError({code: 404})).toBe(true);
      expect(isDisconnectedSessionError({code: 32600})).toBe(true);
      expect(
        isDisconnectedSessionError({
          code: -32600,
          message: 'MCP error -32600: Session terminated',
        }),
      ).toBe(true);
      expect(isDisconnectedSessionError(new Error('Not connected'))).toBe(true);
    });

    it('distinguishes session-terminated errors from generic transport disconnects', () => {
      expect(isSessionTerminatedError({code: 404})).toBe(true);
      expect(isSessionTerminatedError({code: 32600})).toBe(true);
      expect(
        isSessionTerminatedError({
          code: -32600,
          message: 'MCP error -32600: Session terminated',
        }),
      ).toBe(true);
      expect(isSessionTerminatedError({code: -32000})).toBe(false);
      expect(isSessionTerminatedError(new Error('Not connected'))).toBe(false);
      expect(isSessionTerminatedError(null)).toBe(false);
    });

    it('ignores non-disconnect tool and validation errors', () => {
      expect(isDisconnectedSessionError(null)).toBe(false);
      expect(isDisconnectedSessionError('closed')).toBe(false);
      expect(isDisconnectedSessionError(new Error('Invalid tool args'))).toBe(
        false,
      );
      expect(
        isDisconnectedSessionError({code: -32602, message: 'Invalid params'}),
      ).toBe(false);
      expect(
        isDisconnectedSessionError({code: -32600, message: 'Invalid Request'}),
      ).toBe(false);
    });
  });
});
