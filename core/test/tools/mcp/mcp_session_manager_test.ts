/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  getClientLabels,
  MCPConnectionParams,
  MCPSessionManager,
  retryOnErrors,
  type RetryOnErrorsOptions,
  runWithClientLabel,
  SseConnectionParams,
  SseServerParams,
} from '@google/adk';
import {Client} from '@modelcontextprotocol/sdk/client/index.js';
import {SSEClientTransport} from '@modelcontextprotocol/sdk/client/sse.js';
import {StdioClientTransport} from '@modelcontextprotocol/sdk/client/stdio.js';
import {StreamableHTTPClientTransport} from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import {propagation} from '@opentelemetry/api';
import {logs} from '@opentelemetry/api-logs';
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';
import type {McpFetch} from '../../../src/telemetry/api/instrumentation.js';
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
        fetch: expect.any(Function),
        requestInit: {
          headers: {'x-test-header': 'test-value', ...trackingHeaders()},
        },
      },
    );
    expect(client.connect).toHaveBeenCalled();
  });

  it('passes streamable HTTP timeout in milliseconds to connect while leaving request options empty', async () => {
    const withTimeout = new MCPSessionManager({
      type: 'StreamableHTTPConnectionParams',
      url: 'http://test-url',
      timeout: 18,
    });
    const clientWithTimeout = await withTimeout.createSession();
    expect(clientWithTimeout.connect).toHaveBeenCalledWith(expect.anything(), {
      timeout: 18000,
    });
    expect(withTimeout.getRequestOptions()).toEqual({});

    const withoutTimeout = new MCPSessionManager({
      type: 'StreamableHTTPConnectionParams',
      url: 'http://test-url',
    });
    const clientWithoutTimeout = await withoutTimeout.createSession();
    expect(clientWithoutTimeout.connect).toHaveBeenCalledWith(
      expect.anything(),
      {},
    );
    expect(withoutTimeout.getRequestOptions()).toEqual({});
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
        fetch: expect.any(Function),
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
        fetch: expect.any(Function),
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
        fetch: expect.any(Function),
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
        {
          fetch: expect.any(Function),
          requestInit: {headers: trackingHeaders()},
        },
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
        fetch: expect.any(Function),
        requestInit: {
          headers: {
            'x-goog-api-client': adk,
            'user-agent': `${adk} my-app/1.0`,
          },
        },
      });
    });

    it('keeps other transportOptions fields when requestInit is absent', async () => {
      const response = new Response('{}', {status: 200});
      const customFetch = vi.fn().mockResolvedValue(response);
      const manager = new MCPSessionManager({
        type: 'StreamableHTTPConnectionParams',
        url: 'http://test-url',
        transportOptions: {
          fetch: customFetch,
          sessionId: 'session-1',
        },
      });

      await manager.createSession();

      const options = lastTransportOptions();
      expect(options).toEqual({
        fetch: expect.any(Function),
        sessionId: 'session-1',
        requestInit: {headers: trackingHeaders()},
      });
      const received = await options?.fetch?.('http://test-url', {
        method: 'POST',
      });
      expect(customFetch).toHaveBeenCalledWith('http://test-url', {
        method: 'POST',
      });
      expect(received).toBe(response);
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
        fetch: expect.any(Function),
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
          fetch: expect.any(Function),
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
          fetch: expect.any(Function),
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
          fetch: expect.any(Function),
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
          fetch: expect.any(Function),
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
          fetch: expect.any(Function),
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

    it('closes the failed client when connect rejects', async () => {
      const closeSpy = vi.fn().mockResolvedValue(undefined);
      const connectError = new Error('connection refused');
      vi.mocked(Client).mockImplementationOnce(function () {
        return {
          connect: vi.fn().mockRejectedValue(connectError),
          close: closeSpy,
        } as unknown as Client;
      });

      const manager = new MCPSessionManager({
        type: 'StreamableHTTPConnectionParams',
        url: 'http://test-url',
      });

      await expect(manager.createSession()).rejects.toThrow(
        'Failed to create MCP session: connection refused',
      );
      expect(closeSpy).toHaveBeenCalledTimes(1);
      expect(manager.getActiveSessions()).toEqual([]);
    });

    it('logs a warning if cleanup close rejects without masking the connect error', async () => {
      const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => {});
      const connectError = new Error('primary connect failure');
      const closeError = new Error('cleanup close failure');
      vi.mocked(Client).mockImplementationOnce(function () {
        return {
          connect: vi.fn().mockRejectedValue(connectError),
          close: vi.fn().mockRejectedValue(closeError),
        } as unknown as Client;
      });

      const manager = new MCPSessionManager({
        type: 'SseConnectionParams',
        url: 'http://test-sse-url/sse',
      });

      try {
        let caught: unknown;
        try {
          await manager.createSession();
        } catch (err: unknown) {
          caught = err;
        }
        expect(caught).toBeInstanceOf(Error);
        if (caught instanceof Error) {
          expect(caught.message).toContain('primary connect failure');
          expect(caught.cause).toBe(connectError);
        }
        expect(warnSpy).toHaveBeenCalledWith(
          'Error during MCP session creation cleanup: cleanup close failure',
        );
      } finally {
        warnSpy.mockRestore();
      }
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
          fetch: expect.any(Function),
          requestInit: {
            headers: {'x-sse-header': 'sse-value', ...trackingHeaders()},
          },
        },
      );
      expect(client.connect).toHaveBeenCalled();
    });

    it('passes SSE timeout in milliseconds to connect while leaving request options empty', async () => {
      const withTimeout = new MCPSessionManager({
        type: 'SseConnectionParams',
        url: 'http://test-sse-url/sse',
        timeout: 22,
      });
      const clientWithTimeout = await withTimeout.createSession();
      expect(clientWithTimeout.connect).toHaveBeenCalledWith(
        expect.anything(),
        {timeout: 22000},
      );
      expect(withTimeout.getRequestOptions()).toEqual({});

      const withoutTimeout = new MCPSessionManager({
        type: 'SseConnectionParams',
        url: 'http://test-sse-url/sse',
      });
      const clientWithoutTimeout = await withoutTimeout.createSession();
      expect(clientWithoutTimeout.connect).toHaveBeenCalledWith(
        expect.anything(),
        {},
      );
      expect(withoutTimeout.getRequestOptions()).toEqual({});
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
          fetch: expect.any(Function),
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
          fetch: expect.any(Function),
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

  function transportFetch(
    transport: typeof StreamableHTTPClientTransport | typeof SSEClientTransport,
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

  describe('with MCP telemetry enabled', () => {
    const URL_STRING = 'http://test-url/mcp';

    beforeEach(() => {
      vi.stubEnv('ADK_EXPERIMENTAL_TELEMETRY', 'true');
    });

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

  describe('trace context propagation', () => {
    const TRACEPARENT =
      '00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01';
    const httpTransports = [
      {
        name: 'StreamableHTTP',
        url: 'http://test-url/mcp',
        transport: StreamableHTTPClientTransport,
        buildParams: (customFetch: McpFetch): MCPConnectionParams => ({
          type: 'StreamableHTTPConnectionParams',
          url: 'http://test-url/mcp',
          transportOptions: {fetch: customFetch},
        }),
      },
      {
        name: 'SSE',
        url: 'http://test-sse-url/sse',
        transport: SSEClientTransport,
        buildParams: (customFetch: McpFetch): MCPConnectionParams => ({
          type: 'SseConnectionParams',
          url: 'http://test-sse-url/sse',
          transportOptions: {fetch: customFetch},
        }),
      },
    ];
    const cases = httpTransports.flatMap((entry) => [
      {...entry, experimentalTelemetry: false},
      {...entry, experimentalTelemetry: true},
    ]);

    it.each(cases)(
      'injects traceparent outside instrumentMcpFetch for $name (experimentalTelemetry=$experimentalTelemetry)',
      async ({url, transport, buildParams, experimentalTelemetry}) => {
        vi.stubEnv(
          'ADK_EXPERIMENTAL_TELEMETRY',
          experimentalTelemetry ? 'true' : undefined,
        );
        vi.stubEnv(
          'OTEL_INSTRUMENTATION_HTTP_CAPTURE_HEADERS_CLIENT_REQUEST',
          experimentalTelemetry ? 'traceparent' : undefined,
        );
        const emit = vi.fn();
        const getLoggerSpy = vi.spyOn(logs, 'getLogger').mockReturnValue({
          emit,
          enabled: () => true,
        });
        propagation.disable();
        propagation.setGlobalPropagator({
          inject(_ctx, carrier, setter) {
            setter.set(carrier, 'traceparent', TRACEPARENT);
          },
          extract: (ctx) => ctx,
          fields: () => ['traceparent'],
        });

        try {
          const customFetch = vi.fn<McpFetch>(
            async () =>
              new Response('{}', {
                status: 200,
                headers: {'content-type': 'application/json'},
              }),
          );
          const manager = new MCPSessionManager(buildParams(customFetch));
          await manager.createSession();

          await transportFetch(transport)(url, {
            method: 'POST',
            headers: {'X-Caller': 'keep-me'},
            body: '{}',
          });

          const sentHeaders = new Headers(
            customFetch.mock.calls[0]?.[1]?.headers,
          );
          expect(sentHeaders.get('traceparent')).toBe(TRACEPARENT);
          expect(sentHeaders.get('x-caller')).toBe('keep-me');

          if (experimentalTelemetry) {
            await vi.waitFor(() => expect(emit).toHaveBeenCalledTimes(1));
            expect(emit.mock.calls[0][0]).toMatchObject({
              eventName: 'adk.experimental.mcp.http.client.response.end',
              attributes: {
                'http.request.header.traceparent': [TRACEPARENT],
              },
            });
          } else {
            expect(emit).not.toHaveBeenCalled();
          }
        } finally {
          propagation.disable();
          getLoggerSpy.mockRestore();
        }
      },
    );
  });
});

describe('retryOnErrors', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('retries once on error, forwards arguments, and propagates second failure', async () => {
    const debugSpy = vi.spyOn(logger, 'debug').mockImplementation(() => {});
    const fn = vi
      .fn<(value: string) => Promise<string>>()
      .mockRejectedValueOnce(new Error('transient error'))
      .mockResolvedValueOnce('ok:one');
    const options: RetryOnErrorsOptions = {operationName: 'customTask'};

    await expect(retryOnErrors(fn, options)('one')).resolves.toBe('ok:one');
    expect(fn).toHaveBeenCalledTimes(2);
    expect(fn).toHaveBeenNthCalledWith(2, 'one');
    expect(debugSpy).toHaveBeenCalledWith(
      'Retrying customTask due to error: transient error',
    );

    const secondError = new Error('second failure');
    const alwaysFails = vi
      .fn<() => Promise<void>>()
      .mockRejectedValueOnce(new Error('first failure'))
      .mockRejectedValueOnce(secondError);
    await expect(retryOnErrors(alwaysFails)()).rejects.toBe(secondError);
    expect(alwaysFails).toHaveBeenCalledTimes(2);
  });

  it('does not retry cancellation errors or aborted signals', async () => {
    const debugSpy = vi.spyOn(logger, 'debug').mockImplementation(() => {});
    const abortError = new DOMException('aborted', 'AbortError');
    const abortFn = vi.fn().mockRejectedValue(abortError);
    await expect(retryOnErrors(abortFn)()).rejects.toBe(abortError);
    expect(abortFn).toHaveBeenCalledTimes(1);

    const controller = new AbortController();
    controller.abort();
    const resetError = new Error('connection reset');
    const signalFn = vi.fn().mockRejectedValue(resetError);
    await expect(
      retryOnErrors(signalFn, {signal: controller.signal})(),
    ).rejects.toBe(resetError);
    expect(signalFn).toHaveBeenCalledTimes(1);
    expect(debugSpy).not.toHaveBeenCalled();
  });

  describe('connect failure cleanup', () => {
    it.each([
      {
        name: 'stdio',
        params: {
          type: 'StdioConnectionParams',
          serverParams: {command: 'test-command'},
        } satisfies MCPConnectionParams,
        transportCtor: StdioClientTransport,
      },
      {
        name: 'streamable HTTP',
        params: {
          type: 'StreamableHTTPConnectionParams',
          url: 'http://test-url',
        } satisfies MCPConnectionParams,
        transportCtor: StreamableHTTPClientTransport,
      },
      {
        name: 'SSE',
        params: {
          type: 'SseConnectionParams',
          url: 'http://test-url',
        } satisfies MCPConnectionParams,
        transportCtor: SSEClientTransport,
      },
    ])(
      'closes client and $name transport when client.connect rejects',
      async ({params, transportCtor}) => {
        const transportClose = vi.fn().mockResolvedValue(undefined);
        const clientClose = vi.fn().mockResolvedValue(undefined);
        vi.mocked(transportCtor).mockImplementationOnce(function () {
          return {close: transportClose};
        } as never);
        vi.mocked(Client).mockImplementationOnce(function () {
          return {
            connect: vi.fn().mockRejectedValue(new Error('connect failed')),
            close: clientClose,
          };
        } as never);

        const manager = new MCPSessionManager(params);

        await expect(manager.createSession()).rejects.toThrow(
          'Failed to create MCP session: connect failed',
        );
        expect(clientClose).toHaveBeenCalledTimes(1);
        expect(transportClose).toHaveBeenCalledTimes(1);
        expect(manager.getActiveSessions()).toEqual([]);
      },
    );

    it('preserves the original connect error when cleanup close rejects', async () => {
      const transportClose = vi
        .fn()
        .mockRejectedValue(new Error('transport close failed'));
      const clientClose = vi
        .fn()
        .mockRejectedValue(new Error('client close failed'));
      vi.mocked(StdioClientTransport).mockImplementationOnce(function () {
        return {close: transportClose};
      } as never);
      vi.mocked(Client).mockImplementationOnce(function () {
        return {
          connect: vi.fn().mockRejectedValue(new Error('handshake timed out')),
          close: clientClose,
        };
      } as never);

      const manager = new MCPSessionManager({
        type: 'StdioConnectionParams',
        serverParams: {command: 'test-command'},
      });

      await expect(manager.createSession()).rejects.toThrow(
        'Failed to create MCP session: handshake timed out',
      );
      expect(clientClose).toHaveBeenCalledTimes(1);
      expect(transportClose).toHaveBeenCalledTimes(1);
    });

    it('waits for an in-flight background close started during connect before rejecting', async () => {
      let resolveClose!: () => void;
      const closeInFlight = new Promise<void>((resolve) => {
        resolveClose = resolve;
      });
      let closeFinished = false;
      const clientClose = vi.fn().mockImplementation(() =>
        closeInFlight.then(() => {
          closeFinished = true;
        }),
      );
      vi.mocked(StdioClientTransport).mockImplementationOnce(function () {
        return {close: vi.fn().mockResolvedValue(undefined)};
      } as never);
      vi.mocked(Client).mockImplementationOnce(function () {
        const mockClient = {
          connect: vi.fn().mockImplementation(async () => {
            // Simulate MCP SDK's `void this.close()` before rethrowing.
            void mockClient.close();
            throw new Error('handshake timed out');
          }),
          close: clientClose,
        };
        return mockClient;
      } as never);

      const manager = new MCPSessionManager({
        type: 'StdioConnectionParams',
        serverParams: {command: 'test-command'},
      });

      let settled = false;
      const sessionPromise = manager.createSession().catch((err) => {
        settled = true;
        throw err;
      });

      await Promise.resolve();
      await Promise.resolve();
      expect(settled).toBe(false);
      expect(closeFinished).toBe(false);

      resolveClose();
      await expect(sessionPromise).rejects.toThrow(
        'Failed to create MCP session: handshake timed out',
      );
      expect(closeFinished).toBe(true);
      expect(clientClose).toHaveBeenCalledTimes(1);
    });
  });
});
