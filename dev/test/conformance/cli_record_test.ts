/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  createEvent,
  createEventActions,
  createSession,
  type Event,
  InputValidationError,
  type Session,
  StreamingMode,
} from '@google/adk';
import * as fs from 'node:fs/promises';
import * as http from 'node:http';
import type {AddressInfo} from 'node:net';
import * as os from 'node:os';
import * as path from 'node:path';
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';
import {AdkWebServerClient} from '../../src/conformance/adk_web_server_client.js';
import {runConformanceRecord} from '../../src/conformance/cli_record.js';
import {loadRecordedSession} from '../../src/conformance/generated_file_utils.js';

interface RecordedRunRequest {
  appName: string;
  userId: string;
  sessionId: string;
  streaming?: boolean;
  stateDelta?: Record<string, unknown>;
  newMessage?: {
    role?: string;
    parts?: Array<{
      text?: string;
      functionResponse?: {id?: string; name?: string; response?: unknown};
    }>;
  };
}

interface MockServerHandle {
  baseUrl: string;
  createSessionCalls: Array<{path: string; state?: Record<string, unknown>}>;
  runRequests: RecordedRunRequest[];
  getSessionCalls: string[];
  close: () => Promise<void>;
}

async function startMockConformanceServer(options: {
  onCreateSession?: (appName: string, state?: Record<string, unknown>) => void;
  eventsForRun: (req: RecordedRunRequest) => Event[];
  finalSessionForGet: (
    appName: string,
    userId: string,
    sessionId: string,
  ) => Session;
}): Promise<MockServerHandle> {
  const createSessionCalls: Array<{
    path: string;
    state?: Record<string, unknown>;
  }> = [];
  const runRequests: RecordedRunRequest[] = [];
  const getSessionCalls: string[] = [];
  let sessionCounter = 0;

  const server = http.createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    }
    const rawBody = Buffer.concat(chunks).toString('utf-8');
    const urlPath = req.url ?? '';

    if (req.method === 'POST' && urlPath.endsWith('/sessions')) {
      const parsed = rawBody
        ? (JSON.parse(rawBody) as {state?: Record<string, unknown>})
        : {};
      const match = /^\/apps\/([^/]+)\/users\/([^/]+)\/sessions$/.exec(urlPath);
      const appName = decodeURIComponent(match?.[1] ?? 'app');
      const userId = decodeURIComponent(match?.[2] ?? 'user');
      createSessionCalls.push({path: urlPath, state: parsed.state});
      options.onCreateSession?.(appName, parsed.state);
      sessionCounter++;
      const created = createSession({
        id: `sess-${sessionCounter}`,
        appName,
        userId,
        state: parsed.state ?? {},
      });
      res.writeHead(200, {'Content-Type': 'application/json'});
      res.end(JSON.stringify(created));
      return;
    }

    if (req.method === 'POST' && urlPath === '/run_sse') {
      const parsed = JSON.parse(rawBody) as RecordedRunRequest;
      runRequests.push(parsed);
      const events = options.eventsForRun(parsed);
      res.writeHead(200, {'Content-Type': 'text/event-stream'});
      for (const event of events) {
        res.write(`data: ${JSON.stringify(event)}\n\n`);
      }
      res.end();
      return;
    }

    if (req.method === 'GET' && urlPath.includes('/sessions/')) {
      getSessionCalls.push(urlPath);
      const match = /^\/apps\/([^/]+)\/users\/([^/]+)\/sessions\/([^/]+)$/.exec(
        urlPath,
      );
      const appName = decodeURIComponent(match?.[1] ?? 'app');
      const userId = decodeURIComponent(match?.[2] ?? 'user');
      const sessionId = decodeURIComponent(match?.[3] ?? 'sess-1');
      const finalSession = options.finalSessionForGet(
        appName,
        userId,
        sessionId,
      );
      res.writeHead(200, {'Content-Type': 'application/json'});
      res.end(JSON.stringify(finalSession));
      return;
    }

    res.writeHead(404, {'Content-Type': 'application/json'});
    res.end(JSON.stringify({error: 'Not found'}));
  });

  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve());
  });
  const addr = server.address() as AddressInfo;

  return {
    baseUrl: `http://127.0.0.1:${addr.port}`,
    createSessionCalls,
    runRequests,
    getSessionCalls,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      }),
  };
}

describe('runConformanceRecord', () => {
  let tempDir: string;
  let servers: MockServerHandle[];

  beforeEach(async () => {
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'adk-cli-record-'));
    servers = [];
    vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await Promise.allSettled(servers.map((server) => server.close()));
    await fs.rm(tempDir, {recursive: true, force: true});
  });

  it('rejects StreamingMode.BIDI before accessing files or network', async () => {
    await expect(
      runConformanceRecord({
        paths: [tempDir],
        streamingMode: StreamingMode.BIDI,
      }),
    ).rejects.toBeInstanceOf(InputValidationError);
  });

  it('discovers spec.yaml recursively, resolves multi-turn functionResponse ids, and strips _adk_recordings_config', async () => {
    const caseDir = path.join(tempDir, 'tools', 'longRunning');
    await fs.mkdir(caseDir, {recursive: true});

    const staleSession = path.join(caseDir, 'generated-session.yaml');
    const staleRecordings = path.join(caseDir, 'generated-recordings.yaml');
    const keepSseSession = path.join(caseDir, 'generated-session-sse.yaml');
    await fs.writeFile(staleSession, 'stale: true\n', 'utf-8');
    await fs.writeFile(staleRecordings, 'stale: true\n', 'utf-8');
    await fs.writeFile(keepSseSession, 'id: keep\napp_name: a\nuser_id: u\n');

    await fs.writeFile(
      path.join(caseDir, 'spec.yaml'),
      [
        'description: multi-turn recording with empty text and tool response',
        'agent: toolAgent',
        'initial_state:',
        '  locale: en-US',
        'user_messages:',
        '  - text: ""',
        '    state_delta:',
        '      turn: 0',
        '  - content:',
        '      role: user',
        '      parts:',
        '        - function_response:',
        '            name: longTool',
        '            response:',
        '              status: approved',
      ].join('\n'),
      'utf-8',
    );

    const server = await startMockConformanceServer({
      eventsForRun: (req) => {
        const text = req.newMessage?.parts?.[0]?.text;
        if (text === '') {
          return [
            createEvent({
              author: 'toolAgent',
              partial: true,
              content: {
                role: 'model',
                parts: [
                  {
                    functionCall: {
                      id: 'transient-partial-id',
                      name: 'longTool',
                      args: {},
                    },
                  },
                ],
              },
            }),
            createEvent({
              author: 'toolAgent',
              partial: false,
              content: {
                role: 'model',
                parts: [
                  {
                    functionCall: {
                      id: 'final-call-id-1',
                      name: 'longTool',
                      args: {},
                    },
                  },
                ],
              },
            }),
          ];
        }
        return [
          createEvent({
            author: 'toolAgent',
            content: {role: 'model', parts: [{text: 'Done'}]},
          }),
        ];
      },
      finalSessionForGet: (appName, userId, sessionId) =>
        createSession({
          id: sessionId,
          appName,
          userId,
          state: {
            locale: 'en-US',
            _adk_recordings_config: {dir: caseDir, user_message_index: 1},
          },
          events: [
            createEvent({
              author: 'toolAgent',
              content: {role: 'model', parts: [{text: 'Done'}]},
              actions: createEventActions({
                stateDelta: {
                  _adk_recordings_config: {dir: caseDir, user_message_index: 1},
                  completed: true,
                },
              }),
            }),
          ],
        }),
    });
    servers.push(server);

    await runConformanceRecord({
      paths: [path.join(tempDir, 'missingDir'), tempDir],
      streamingMode: StreamingMode.NONE,
      baseUrl: server.baseUrl,
      userId: 'customUser',
    });

    expect(server.createSessionCalls).toHaveLength(1);
    expect(server.createSessionCalls[0]).toEqual({
      path: '/apps/toolAgent/users/customUser/sessions',
      state: {locale: 'en-US'},
    });

    expect(server.runRequests).toHaveLength(2);
    expect(server.runRequests[0]?.newMessage?.parts?.[0]?.text).toBe('');
    expect(server.runRequests[0]?.streaming).toBe(false);
    expect(server.runRequests[0]?.stateDelta).toEqual({
      turn: 0,
      _adk_recordings_config: {
        dir: caseDir,
        user_message_index: 0,
        streaming_mode: 'none',
      },
    });
    expect(
      server.runRequests[1]?.newMessage?.parts?.[0]?.functionResponse?.id,
    ).toBe('final-call-id-1');
    expect(server.runRequests[1]?.stateDelta).toEqual({
      _adk_recordings_config: {
        dir: caseDir,
        user_message_index: 1,
        streaming_mode: 'none',
      },
    });

    // Stale recordings file was deleted and unrelated SSE session file preserved.
    await expect(fs.stat(staleRecordings)).rejects.toThrow(/ENOENT/);
    await expect(fs.stat(keepSseSession)).resolves.toBeDefined();

    const saved = await loadRecordedSession(caseDir, StreamingMode.NONE);
    expect(saved?.state).toEqual({locale: 'en-US'});
    expect(saved?.events[0]?.actions.stateDelta).toEqual({completed: true});
  });

  it('writes generated-session-sse.yaml with streaming=true and keeps injected client open', async () => {
    const caseDir = path.join(tempDir, 'sseCat', 'sseCase');
    await fs.mkdir(caseDir, {recursive: true});
    await fs.writeFile(
      path.join(caseDir, 'spec.yaml'),
      [
        'description: sse recording',
        'agent: sseAgent',
        'user_messages:',
        '  - text: hello',
      ].join('\n'),
      'utf-8',
    );

    const server = await startMockConformanceServer({
      eventsForRun: () => [
        createEvent({
          author: 'sseAgent',
          content: {role: 'model', parts: [{text: 'hi'}]},
        }),
      ],
      finalSessionForGet: (appName, userId, sessionId) =>
        createSession({id: sessionId, appName, userId, state: {}, events: []}),
    });
    servers.push(server);

    const client = new AdkWebServerClient({baseUrl: server.baseUrl});
    const closeSpy = vi.spyOn(client, 'close');

    await runConformanceRecord({
      paths: [tempDir],
      streamingMode: StreamingMode.SSE,
      client,
    });

    expect(server.runRequests[0]?.streaming).toBe(true);
    expect(
      server.runRequests[0]?.stateDelta?.['_adk_recordings_config'],
    ).toEqual({
      dir: caseDir,
      user_message_index: 0,
      streaming_mode: 'sse',
    });
    await expect(
      fs.stat(path.join(caseDir, 'generated-session-sse.yaml')),
    ).resolves.toBeDefined();
    expect(closeSpy).not.toHaveBeenCalled();
    await client.close();
  });

  it('continues recording remaining test cases when one spec or case fails', async () => {
    const badSpecDir = path.join(tempDir, 'cat', 'badSpec');
    const badTurnDir = path.join(tempDir, 'cat', 'badTurn');
    const missingFnNameDir = path.join(tempDir, 'cat', 'missingFnName');
    const unmatchedFnRespDir = path.join(tempDir, 'cat', 'unmatchedFnResp');
    const goodDir = path.join(tempDir, 'cat', 'goodCase');
    await fs.mkdir(badSpecDir, {recursive: true});
    await fs.mkdir(badTurnDir, {recursive: true});
    await fs.mkdir(missingFnNameDir, {recursive: true});
    await fs.mkdir(unmatchedFnRespDir, {recursive: true});
    await fs.mkdir(goodDir, {recursive: true});

    await fs.writeFile(
      path.join(badSpecDir, 'spec.yaml'),
      'description: missing agent\n',
      'utf-8',
    );
    await fs.writeFile(
      path.join(badTurnDir, 'spec.yaml'),
      [
        'description: empty message',
        'agent: okAgent',
        'user_messages:',
        '  - {}',
      ].join('\n'),
      'utf-8',
    );
    await fs.writeFile(
      path.join(missingFnNameDir, 'spec.yaml'),
      [
        'description: missing functionResponse name',
        'agent: okAgent',
        'user_messages:',
        '  - content:',
        '      role: user',
        '      parts:',
        '        - function_response:',
        '            response: {}',
      ].join('\n'),
      'utf-8',
    );
    await fs.writeFile(
      path.join(unmatchedFnRespDir, 'spec.yaml'),
      [
        'description: unmatched functionResponse',
        'agent: okAgent',
        'user_messages:',
        '  - content:',
        '      role: user',
        '      parts:',
        '        - function_response:',
        '            name: unknownTool',
        '            response: {}',
      ].join('\n'),
      'utf-8',
    );
    await fs.writeFile(
      path.join(goodDir, 'spec.yaml'),
      [
        'description: valid case',
        'agent: okAgent',
        'user_messages:',
        '  - text: ping',
      ].join('\n'),
      'utf-8',
    );

    const stderrChunks: string[] = [];
    vi.spyOn(process.stderr, 'write').mockImplementation((chunk) => {
      stderrChunks.push(String(chunk));
      return true;
    });

    const server = await startMockConformanceServer({
      eventsForRun: () => [
        createEvent({
          author: 'okAgent',
          content: {role: 'model', parts: [{text: 'pong'}]},
        }),
      ],
      finalSessionForGet: (appName, userId, sessionId) =>
        createSession({id: sessionId, appName, userId, state: {}, events: []}),
    });
    servers.push(server);

    await runConformanceRecord({
      paths: [tempDir],
      streamingMode: StreamingMode.NONE,
      baseUrl: server.baseUrl,
    });

    const stderrText = stderrChunks.join('');
    expect(stderrText).toContain('Failed to load');
    expect(stderrText).toContain('Failed to generate cat/badTurn');
    expect(stderrText).toContain('has neither text nor content');
    expect(stderrText).toContain(
      "FunctionResponse part is missing a 'name' field.",
    );
    expect(stderrText).toContain(
      'Function response for unknownTool does not match any pending function call.',
    );
    await expect(
      fs.stat(path.join(goodDir, 'generated-session.yaml')),
    ).resolves.toBeDefined();
  });

  it('logs completion cleanly when no spec.yaml files exist', async () => {
    const stdoutChunks: string[] = [];
    vi.spyOn(process.stdout, 'write').mockImplementation((chunk) => {
      stdoutChunks.push(String(chunk));
      return true;
    });

    await runConformanceRecord({
      paths: [tempDir],
      streamingMode: StreamingMode.NONE,
    });

    expect(stdoutChunks.join('')).toContain('No test specs found to process.');
  });

  it('defaults omitted content.role to user when executing content user messages', async () => {
    const caseDir = path.join(tempDir, 'cat', 'roleDefault');
    await fs.mkdir(caseDir, {recursive: true});
    await fs.writeFile(
      path.join(caseDir, 'spec.yaml'),
      [
        'description: content without explicit role',
        'agent: roleAgent',
        'user_messages:',
        '  - content:',
        '      parts:',
        '        - text: hello without role',
      ].join('\n'),
      'utf-8',
    );

    const server = await startMockConformanceServer({
      eventsForRun: () => [
        createEvent({
          author: 'roleAgent',
          content: {role: 'model', parts: [{text: 'hi'}]},
        }),
      ],
      finalSessionForGet: (appName, userId, sessionId) =>
        createSession({id: sessionId, appName, userId, state: {}, events: []}),
    });
    servers.push(server);

    await runConformanceRecord({
      paths: [tempDir],
      streamingMode: StreamingMode.NONE,
      baseUrl: server.baseUrl,
    });

    expect(server.runRequests).toHaveLength(1);
    expect(server.runRequests[0]?.newMessage).toEqual({
      role: 'user',
      parts: [{text: 'hello without role'}],
    });
  });
});
