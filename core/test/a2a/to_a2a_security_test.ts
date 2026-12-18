/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  BaseAgent,
  InMemorySessionService,
  allowFileUriPrefixes,
  createEvent,
  toA2a,
  type Event,
  type FileUriPolicy,
  type InvocationContext,
} from '@google/adk';
import type {AddressInfo} from 'node:net';
import {describe, expect, it} from 'vitest';

class RecordingAgent extends BaseAgent {
  runCount = 0;

  constructor() {
    super({name: 'recordingAgent'});
  }

  protected async *runAsyncImpl(
    _context: InvocationContext,
  ): AsyncGenerator<Event, void, void> {
    this.runCount++;
    yield createEvent({
      author: this.name,
      content: {role: 'model', parts: [{text: 'ok'}]},
    });
  }

  protected async *runLiveImpl(
    _context: InvocationContext,
  ): AsyncGenerator<Event, void, void> {}
}

async function sendA2aFileMessage({
  fileUri,
  fileUriPolicy,
}: {
  fileUri: string;
  fileUriPolicy?: FileUriPolicy;
}) {
  const agent = new RecordingAgent();
  const sessionService = new InMemorySessionService();
  const app = await toA2a(agent, {
    allowUnauthenticated: true,
    sessionService,
    ...(fileUriPolicy !== undefined ? {fileUriPolicy} : {}),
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
            messageId: 'msg-file-1',
            contextId: 'ctx-file-1',
            role: 'user',
            parts: [
              {
                kind: 'file',
                file: {uri: fileUri, mimeType: 'text/plain'},
              },
            ],
          },
        },
      }),
    });

    const body = (await response.json()) as {
      result?: {kind?: string; status?: {state?: string}};
    };
    const sessions = await sessionService.listSessions({
      appName: agent.name,
      userId: 'A2A_USER_ctx-file-1',
    });

    return {
      httpStatus: response.status,
      result: body.result,
      sessionCount: sessions.sessions.length,
      runCount: agent.runCount,
    };
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve, reject) => {
      server.close((err) => (err ? reject(err) : resolve()));
    });
  }
}

describe('toA2a inbound FileUriPolicy enforcement', () => {
  it('returns HTTP 200 with a failed Task and creates no sessions on disallowed fileUri', async () => {
    const outcome = await sendA2aFileMessage({
      fileUri: 'gs://private-bucket/secret.txt',
    });

    expect(outcome.httpStatus).toBe(200);
    expect(outcome.result).toMatchObject({
      kind: 'task',
      status: {state: 'failed'},
    });
    expect(outcome.sessionCount).toBe(0);
    expect(outcome.runCount).toBe(0);
  });

  it('creates one session and completes the Task when fileUriPolicy allows the URI', async () => {
    const outcome = await sendA2aFileMessage({
      fileUri: 'gs://public-bucket/readme.txt',
      fileUriPolicy: allowFileUriPrefixes(['gs://public-bucket/']),
    });

    expect(outcome.httpStatus).toBe(200);
    expect(outcome.result).toMatchObject({
      kind: 'task',
      status: {state: 'completed'},
    });
    expect(outcome.sessionCount).toBe(1);
    expect(outcome.runCount).toBe(1);
  });
});
