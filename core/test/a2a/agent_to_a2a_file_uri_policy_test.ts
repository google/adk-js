/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  allowFileUriPrefixes,
  BaseAgent,
  createEvent,
  createEventActions,
  type Event,
  InMemorySessionService,
  type InvocationContext,
  toA2a,
} from '@google/adk';
import * as http from 'node:http';
import type {AddressInfo} from 'node:net';
import {describe, expect, it, vi} from 'vitest';

class EchoAgent extends BaseAgent {
  readonly runSpy = vi.fn();

  constructor() {
    super({name: 'echo-agent'});
  }

  protected async *runAsyncImpl(
    context: InvocationContext,
  ): AsyncGenerator<Event, void, void> {
    this.runSpy(context.userContent);
    yield createEvent({
      author: this.name,
      content: {role: 'model', parts: [{text: 'ok'}]},
      actions: createEventActions(),
    });
  }

  protected async *runLiveImpl(
    _context: InvocationContext,
  ): AsyncGenerator<Event, void, void> {}
}

interface JsonRpcResponse {
  result?: {
    kind?: string;
    status?: {
      state?: string;
      message?: {
        parts?: Array<{kind?: string; text?: string}>;
      };
    };
  };
  error?: {code: number; message: string};
}

async function startServer(app: http.RequestListener): Promise<{
  baseUrl: string;
  close: () => Promise<void>;
}> {
  const server = http.createServer(app);
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve());
  });
  const address = server.address() as AddressInfo;
  return {
    baseUrl: `http://127.0.0.1:${address.port}`,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      }),
  };
}

async function sendFileUriRpc(
  baseUrl: string,
  uri: string,
  contextId: string,
): Promise<{status: number; body: JsonRpcResponse}> {
  const response = await fetch(`${baseUrl}/jsonrpc`, {
    method: 'POST',
    headers: {'Content-Type': 'application/json'},
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'message/send',
      params: {
        message: {
          kind: 'message',
          messageId: `msg-${contextId}`,
          role: 'user',
          contextId,
          parts: [
            {
              kind: 'file',
              file: {uri, mimeType: 'text/csv'},
            },
          ],
        },
      },
    }),
  });
  const body = (await response.json()) as JsonRpcResponse;
  return {status: response.status, body};
}

describe('toA2a HTTP fileUriPolicy enforcement', () => {
  it('returns a failed A2A Task (not a JSON-RPC internal error) when default policy rejects file.uri', async () => {
    const agent = new EchoAgent();
    const sessionService = new InMemorySessionService();
    const createSessionSpy = vi.spyOn(sessionService, 'createSession');
    const app = await toA2a(agent, {
      allowUnauthenticated: true,
      sessionService,
    });
    const {baseUrl, close} = await startServer(app);
    try {
      const {status, body} = await sendFileUriRpc(
        baseUrl,
        'gs://victim-bucket/secret.csv',
        'ctx-denied-default',
      );

      expect(status).toBe(200);
      expect(body.error).toBeUndefined();
      expect(body.result?.kind).toBe('task');
      expect(body.result?.status?.state).toBe('failed');
      expect(body.result?.status?.message?.parts?.[0]?.text).toContain(
        'Caller-supplied fileData.fileUri is not allowed by server policy.',
      );
      expect(body.result?.status?.message?.parts?.[0]?.text).not.toContain(
        'victim-bucket',
      );
      expect(createSessionSpy).not.toHaveBeenCalled();
      expect(agent.runSpy).not.toHaveBeenCalled();
    } finally {
      await close();
    }
  });

  it('allows matching file.uri and rejects non-matching file.uri when fileUriPolicy is configured', async () => {
    const agent = new EchoAgent();
    const sessionService = new InMemorySessionService();
    const app = await toA2a(agent, {
      allowUnauthenticated: true,
      sessionService,
      fileUriPolicy: allowFileUriPrefixes(['gs://allowed-bucket/uploads/']),
    });
    const {baseUrl, close} = await startServer(app);
    try {
      const allowed = await sendFileUriRpc(
        baseUrl,
        'gs://allowed-bucket/uploads/data.csv',
        'ctx-allowed',
      );
      expect(allowed.status).toBe(200);
      expect(allowed.body.error).toBeUndefined();
      expect(allowed.body.result?.kind).toBe('task');
      expect(allowed.body.result?.status?.state).toBe('completed');
      expect(agent.runSpy).toHaveBeenCalledTimes(1);

      const denied = await sendFileUriRpc(
        baseUrl,
        'gs://victim-bucket/secret.csv',
        'ctx-denied-prefix',
      );
      expect(denied.status).toBe(200);
      expect(denied.body.error).toBeUndefined();
      expect(denied.body.result?.kind).toBe('task');
      expect(denied.body.result?.status?.state).toBe('failed');
      expect(agent.runSpy).toHaveBeenCalledTimes(1);
    } finally {
      await close();
    }
  });
});
