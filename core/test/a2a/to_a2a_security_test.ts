/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  allowFileUriPrefixes,
  BaseAgent,
  createEvent,
  Event,
  InMemorySessionService,
  InvocationContext,
  toA2a,
} from '@google/adk';
import type {AddressInfo} from 'node:net';
import {describe, expect, it} from 'vitest';

class RecordingAgent extends BaseAgent {
  runs = 0;

  constructor() {
    super({name: 'recording-agent'});
  }

  protected async *runAsyncImpl(
    _context: InvocationContext,
  ): AsyncGenerator<Event, void, void> {
    this.runs++;
    yield createEvent({
      author: this.name,
      content: {role: 'model', parts: [{text: 'ok'}]},
    });
  }

  protected async *runLiveImpl(
    _context: InvocationContext,
  ): AsyncGenerator<Event, void, void> {}
}

describe('toA2a fileUriPolicy end-to-end HTTP handling', () => {
  it('returns a failed Task on message/send when fileData URI is disallowed without creating a session', async () => {
    const agent = new RecordingAgent();
    const sessionService = new InMemorySessionService();
    const app = await toA2a(agent, {
      sessionService,
      allowUnauthenticated: true,
    });
    const server = app.listen(0, '127.0.0.1');
    await new Promise<void>((resolve) => server.once('listening', resolve));
    const {port} = server.address() as AddressInfo;

    try {
      const response = await fetch(`http://127.0.0.1:${port}/jsonrpc`, {
        method: 'POST',
        headers: {'content-type': 'application/json'},
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'message/send',
          params: {
            message: {
              kind: 'message',
              messageId: 'msg-disallowed-file',
              contextId: 'ctx-disallowed-file',
              role: 'user',
              parts: [
                {
                  kind: 'file',
                  file: {
                    uri: 'gs://private-bucket/secret.txt',
                    mimeType: 'text/plain',
                  },
                },
              ],
            },
          },
        }),
      });

      expect(response.status).toBe(200);
      const body = (await response.json()) as {
        result?: {
          kind?: string;
          status?: {
            state?: string;
            message?: {parts?: Array<{kind?: string; text?: string}>};
          };
        };
      };
      expect(body.result?.kind).toBe('task');
      expect(body.result?.status?.state).toBe('failed');
      expect(body.result?.status?.message?.parts?.[0]?.text).toContain(
        'not allowed by server policy',
      );
      expect(agent.runs).toBe(0);

      const sessions = await sessionService.listSessions({
        appName: 'recording-agent',
      });
      expect(sessions.sessions).toHaveLength(0);
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      });
    }
  });

  it('completes message/send when fileData URI matches configured fileUriPolicy', async () => {
    const agent = new RecordingAgent();
    const sessionService = new InMemorySessionService();
    const app = await toA2a(agent, {
      sessionService,
      fileUriPolicy: allowFileUriPrefixes(['gs://public-bucket/']),
      allowUnauthenticated: true,
    });
    const server = app.listen(0, '127.0.0.1');
    await new Promise<void>((resolve) => server.once('listening', resolve));
    const {port} = server.address() as AddressInfo;

    try {
      const response = await fetch(`http://127.0.0.1:${port}/jsonrpc`, {
        method: 'POST',
        headers: {'content-type': 'application/json'},
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 2,
          method: 'message/send',
          params: {
            message: {
              kind: 'message',
              messageId: 'msg-allowed-file',
              contextId: 'ctx-allowed-file',
              role: 'user',
              parts: [
                {
                  kind: 'file',
                  file: {
                    uri: 'gs://public-bucket/readme.txt',
                    mimeType: 'text/plain',
                  },
                },
              ],
            },
          },
        }),
      });

      expect(response.status).toBe(200);
      const body = (await response.json()) as {
        result?: {kind?: string; status?: {state?: string}};
      };
      expect(body.result?.kind).toBe('task');
      expect(body.result?.status?.state).toBe('completed');
      expect(agent.runs).toBe(1);
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      });
    }
  });
});
