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
import {
  ConformanceTestRunner,
  type ConformanceTestSummary,
  runConformanceTest,
} from '../../src/conformance/cli_test.js';
import {saveRecordedSession} from '../../src/conformance/generated_file_utils.js';

interface CapturedRunRequest {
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
  runRequests: CapturedRunRequest[];
  deletedSessionPaths: string[];
  close: () => Promise<void>;
}

async function startMockReplayServer(options: {
  onRunAgent?: (req: CapturedRunRequest) => Event[];
  onGetSession?: (
    appName: string,
    userId: string,
    sessionId: string,
  ) => Session;
  failOnRun?: boolean;
}): Promise<MockServerHandle> {
  const runRequests: CapturedRunRequest[] = [];
  const deletedSessionPaths: string[] = [];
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
      sessionCounter++;
      const created = createSession({
        id: `replay-sess-${sessionCounter}`,
        appName,
        userId,
        state: parsed.state ?? {},
      });
      res.writeHead(200, {'Content-Type': 'application/json'});
      res.end(JSON.stringify(created));
      return;
    }

    if (req.method === 'POST' && urlPath === '/run_sse') {
      const parsed = JSON.parse(rawBody) as CapturedRunRequest;
      runRequests.push(parsed);
      if (options.failOnRun) {
        res.writeHead(500, {'Content-Type': 'application/json'});
        res.end(JSON.stringify({error: 'Replay mismatch on server'}));
        return;
      }
      const events = options.onRunAgent ? options.onRunAgent(parsed) : [];
      res.writeHead(200, {'Content-Type': 'text/event-stream'});
      for (const event of events) {
        res.write(`data: ${JSON.stringify(event)}\n\n`);
      }
      res.end();
      return;
    }

    if (req.method === 'GET' && urlPath.includes('/sessions/')) {
      const match = /^\/apps\/([^/]+)\/users\/([^/]+)\/sessions\/([^/]+)$/.exec(
        urlPath,
      );
      const appName = decodeURIComponent(match?.[1] ?? 'app');
      const userId = decodeURIComponent(match?.[2] ?? 'user');
      const sessionId = decodeURIComponent(match?.[3] ?? 'replay-sess-1');
      const session = options.onGetSession
        ? options.onGetSession(appName, userId, sessionId)
        : createSession({
            id: sessionId,
            appName,
            userId,
            state: {},
            events: [],
          });
      res.writeHead(200, {'Content-Type': 'application/json'});
      res.end(JSON.stringify(session));
      return;
    }

    if (req.method === 'DELETE' && urlPath.includes('/sessions/')) {
      deletedSessionPaths.push(urlPath);
      res.writeHead(204);
      res.end();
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
    runRequests,
    deletedSessionPaths,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      }),
  };
}

async function writeSpecAndRecording(options: {
  caseDir: string;
  specYaml: string;
  streamingMode: StreamingMode;
  recordedSession?: Session;
  skipRecordings?: boolean;
}): Promise<void> {
  await fs.mkdir(options.caseDir, {recursive: true});
  await fs.writeFile(
    path.join(options.caseDir, 'spec.yaml'),
    options.specYaml,
    'utf-8',
  );
  if (!options.skipRecordings) {
    const recordingsName =
      options.streamingMode === StreamingMode.SSE
        ? 'generated-recordings-sse.yaml'
        : 'generated-recordings.yaml';
    await fs.writeFile(
      path.join(options.caseDir, recordingsName),
      'recordings: []\n',
      'utf-8',
    );
  }
  if (options.recordedSession) {
    await saveRecordedSession(
      options.caseDir,
      options.recordedSession,
      options.streamingMode,
    );
  }
}

describe('ConformanceTestRunner and runConformanceTest', () => {
  let tempDir: string;
  let servers: MockServerHandle[];

  beforeEach(async () => {
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'adk-cli-test-'));
    servers = [];
    vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await Promise.allSettled(servers.map((server) => server.close()));
    await fs.rm(tempDir, {recursive: true, force: true});
  });

  describe('input validation', () => {
    it('rejects unsupported streaming modes and invalid test modes', async () => {
      const client = new AdkWebServerClient();
      expect(
        () =>
          new ConformanceTestRunner({
            testPaths: [tempDir],
            client,
            streamingMode: StreamingMode.BIDI,
          }),
      ).toThrow(InputValidationError);

      expect(() =>
        Reflect.construct(ConformanceTestRunner, [
          {
            testPaths: [tempDir],
            client,
            mode: 'invalidMode',
          },
        ]),
      ).toThrow(InputValidationError);

      await expect(
        runConformanceTest({
          testPaths: [tempDir],
          streamingMode: StreamingMode.BIDI,
          client,
        }),
      ).rejects.toBeInstanceOf(InputValidationError);

      await expect(
        runConformanceTest({
          testPaths: [tempDir],
          generateReport: true,
          client,
        }),
      ).rejects.toThrow(
        'Conformance markdown report generation is not implemented yet.',
      );

      await client.close();
    });
  });

  describe('functionResponse id resolution across turns', () => {
    it('maps distinct non-partial function call ids in order without duplicating SSE partial events', async () => {
      const caseDir = path.join(tempDir, 'tools', 'sseSequential');
      const recordedSession = createSession({
        id: 'rec-1',
        appName: 'agent',
        userId: 'adk_conformance_test_user',
        state: {},
        events: [
          createEvent({
            author: 'agent',
            content: {role: 'model', parts: [{text: 'done'}]},
          }),
        ],
      });
      await writeSpecAndRecording({
        caseDir,
        streamingMode: StreamingMode.SSE,
        recordedSession,
        specYaml: [
          'description: test sse function call id mapping',
          'agent: agent',
          'user_messages:',
          '  - text: turn0',
          '  - content:',
          '      role: user',
          '      parts:',
          '        - function_response:',
          '            name: longTool',
          '  - content:',
          '      role: user',
          '      parts:',
          '        - function_response:',
          '            name: longTool',
        ].join('\n'),
      });

      let turn = 0;
      const server = await startMockReplayServer({
        onRunAgent: () => {
          turn++;
          const id = turn === 1 ? 'id-1' : 'id-2';
          const fcPart = {functionCall: {name: 'longTool', id}};
          return [
            createEvent({
              author: 'agent',
              partial: true,
              content: {role: 'model', parts: [fcPart]},
            }),
            createEvent({
              author: 'agent',
              partial: false,
              content: {role: 'model', parts: [fcPart]},
            }),
          ];
        },
        onGetSession: (appName, userId, sessionId) =>
          createSession({
            id: sessionId,
            appName,
            userId,
            state: {},
            events: recordedSession.events,
          }),
      });
      servers.push(server);

      const client = new AdkWebServerClient({baseUrl: server.baseUrl});
      const runner = new ConformanceTestRunner({
        testPaths: [tempDir],
        client,
        streamingMode: StreamingMode.SSE,
      });

      const summary: ConformanceTestSummary = await runner.runAllTests();
      await client.close();

      expect(summary.totalTests).toBe(1);
      expect(summary.passedTests).toBe(1);
      expect(server.runRequests).toHaveLength(3);
      expect(
        server.runRequests[1]?.newMessage?.parts?.[0]?.functionResponse?.id,
      ).toBe('id-1');
      expect(
        server.runRequests[2]?.newMessage?.parts?.[0]?.functionResponse?.id,
      ).toBe('id-2');
      expect(server.deletedSessionPaths).toHaveLength(1);
    });

    it('ignores partial event transient or missing ids in favor of the final event id', async () => {
      const caseDir = path.join(tempDir, 'tools', 'ssePartialTransient');
      const recordedSession = createSession({
        id: 'rec-2',
        appName: 'agent',
        userId: 'adk_conformance_test_user',
        state: {},
        events: [],
      });
      await writeSpecAndRecording({
        caseDir,
        streamingMode: StreamingMode.SSE,
        recordedSession,
        specYaml: [
          'description: test sse ignores partial event transient id',
          'agent: agent',
          'user_messages:',
          '  - text: turn0',
          '  - content:',
          '      role: user',
          '      parts:',
          '        - function_response:',
          '            name: longTool',
        ].join('\n'),
      });

      const server = await startMockReplayServer({
        onRunAgent: (req) => {
          if (req.newMessage?.parts?.[0]?.text === 'turn0') {
            return [
              createEvent({
                author: 'agent',
                partial: true,
                content: {
                  role: 'model',
                  parts: [
                    {
                      functionCall: {
                        name: 'longTool',
                        id: 'transient-partial-id',
                      },
                    },
                  ],
                },
              }),
              createEvent({
                author: 'agent',
                partial: false,
                content: {
                  role: 'model',
                  parts: [{functionCall: {name: 'longTool', id: 'final-id'}}],
                },
              }),
            ];
          }
          return [];
        },
      });
      servers.push(server);

      const client = new AdkWebServerClient({baseUrl: server.baseUrl});
      const runner = new ConformanceTestRunner({
        testPaths: [tempDir],
        client,
        streamingMode: StreamingMode.SSE,
      });

      const summary = await runner.runAllTests();
      await client.close();

      expect(summary.passedTests).toBe(1);
      expect(
        server.runRequests[1]?.newMessage?.parts?.[0]?.functionResponse?.id,
      ).toBe('final-id');
    });

    it('clears placeholder functionResponse.id when final functionCall has no id', async () => {
      const caseDir = path.join(tempDir, 'tools', 'noCallId');
      const recordedSession = createSession({
        id: 'rec-3',
        appName: 'agent',
        userId: 'adk_conformance_test_user',
        state: {},
        events: [],
      });
      await writeSpecAndRecording({
        caseDir,
        streamingMode: StreamingMode.NONE,
        recordedSession,
        specYaml: [
          'description: test function call without id',
          'agent: agent',
          'user_messages:',
          '  - text: turn0',
          '  - content:',
          '      role: user',
          '      parts:',
          '        - text: prior text',
          '        - function_response:',
          '            name: longTool',
          '            id: initial-placeholder-id',
        ].join('\n'),
      });

      const server = await startMockReplayServer({
        onRunAgent: () => [
          createEvent({
            author: 'agent',
            partial: false,
            content: {
              role: 'model',
              parts: [{functionCall: {name: 'longTool'}}],
            },
          }),
        ],
      });
      servers.push(server);

      const client = new AdkWebServerClient({baseUrl: server.baseUrl});
      const runner = new ConformanceTestRunner({
        testPaths: [tempDir],
        client,
        streamingMode: StreamingMode.NONE,
      });

      const summary = await runner.runAllTests();
      await client.close();

      expect(summary.passedTests).toBe(1);
      expect(
        server.runRequests[1]?.newMessage?.parts?.[1]?.functionResponse?.id,
      ).toBeUndefined();
    });
  });

  describe('replay execution, session cleanup, and summary exit status', () => {
    it('skips cases missing recordings, deletes sessions on both pass and fail paths, and reports event/session mismatches', async () => {
      const skipDir = path.join(tempDir, 'cat', 'skippedCase');
      const passDir = path.join(tempDir, 'cat', 'passingCase');
      const failMismatchDir = path.join(tempDir, 'cat', 'mismatchCase');
      const failRunDir = path.join(tempDir, 'cat', 'runErrorCase');

      await writeSpecAndRecording({
        caseDir: skipDir,
        streamingMode: StreamingMode.NONE,
        skipRecordings: true,
        specYaml: 'description: no rec\nagent: agentPass\n',
      });

      const passRecorded = createSession({
        id: 'rec-pass',
        appName: 'agentPass',
        userId: 'adk_conformance_test_user',
        state: {status: 'ok'},
        events: [
          createEvent({
            author: 'agentPass',
            content: {role: 'model', parts: [{text: 'expected reply'}]},
            actions: createEventActions({stateDelta: {status: 'ok'}}),
          }),
        ],
      });
      await writeSpecAndRecording({
        caseDir: passDir,
        streamingMode: StreamingMode.NONE,
        recordedSession: passRecorded,
        specYaml:
          'description: passes\nagent: agentPass\nuser_messages:\n  - text: hi\n',
      });

      const mismatchRecorded = createSession({
        id: 'rec-mismatch',
        appName: 'agentMismatch',
        userId: 'adk_conformance_test_user',
        state: {flag: 'recorded'},
        events: [
          createEvent({
            author: 'agentMismatch',
            content: {role: 'model', parts: [{text: 'recorded'}]},
          }),
        ],
      });
      await writeSpecAndRecording({
        caseDir: failMismatchDir,
        streamingMode: StreamingMode.NONE,
        recordedSession: mismatchRecorded,
        specYaml:
          'description: mismatch\nagent: agentMismatch\nuser_messages:\n  - text: hi\n',
      });

      await writeSpecAndRecording({
        caseDir: failRunDir,
        streamingMode: StreamingMode.NONE,
        recordedSession: passRecorded,
        specYaml:
          'description: run error\nagent: agentError\nuser_messages:\n  - text: hi\n',
      });

      const errorServer = await new Promise<MockServerHandle>((resolve) => {
        const deleted: string[] = [];
        const runReqs: CapturedRunRequest[] = [];
        let counter = 0;
        const rawServer = http.createServer(async (req, res) => {
          const chunks: Buffer[] = [];
          for await (const chunk of req) {
            chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
          }
          const rawBody = Buffer.concat(chunks).toString('utf-8');
          const urlPath = req.url ?? '';

          if (req.method === 'POST' && urlPath.endsWith('/sessions')) {
            counter++;
            const match = /^\/apps\/([^/]+)\/users\/([^/]+)\/sessions$/.exec(
              urlPath,
            );
            const appName = decodeURIComponent(match?.[1] ?? 'app');
            const userId = decodeURIComponent(match?.[2] ?? 'user');
            res.writeHead(200, {'Content-Type': 'application/json'});
            res.end(
              JSON.stringify(
                createSession({id: `s-${counter}`, appName, userId, state: {}}),
              ),
            );
            return;
          }
          if (req.method === 'POST' && urlPath === '/run_sse') {
            const parsed = JSON.parse(rawBody) as CapturedRunRequest;
            runReqs.push(parsed);
            res.writeHead(200, {'Content-Type': 'text/event-stream'});
            if (parsed.appName === 'agentError') {
              res.write(`data: ${JSON.stringify({error: 'stream boom'})}\n\n`);
            }
            res.end();
            return;
          }
          if (req.method === 'GET' && urlPath.includes('/sessions/')) {
            const match =
              /^\/apps\/([^/]+)\/users\/([^/]+)\/sessions\/([^/]+)$/.exec(
                urlPath,
              );
            const appName = decodeURIComponent(match?.[1] ?? 'app');
            const userId = decodeURIComponent(match?.[2] ?? 'user');
            const sessionId = decodeURIComponent(match?.[3] ?? 's-1');
            const session =
              appName === 'agentMismatch'
                ? createSession({
                    id: sessionId,
                    appName,
                    userId,
                    state: {flag: 'actual'},
                    events: [
                      createEvent({
                        author: 'agentMismatch',
                        content: {role: 'model', parts: [{text: 'actual'}]},
                      }),
                    ],
                  })
                : createSession({
                    id: sessionId,
                    appName,
                    userId,
                    state: {
                      status: 'ok',
                      _adk_replay_config: {dir: passDir, user_message_index: 0},
                    },
                    events: passRecorded.events,
                  });
            res.writeHead(200, {'Content-Type': 'application/json'});
            res.end(JSON.stringify(session));
            return;
          }
          if (req.method === 'DELETE' && urlPath.includes('/sessions/')) {
            deleted.push(urlPath);
            res.writeHead(204);
            res.end();
            return;
          }
          res.writeHead(404);
          res.end();
        });
        rawServer.listen(0, '127.0.0.1', () => {
          const addr = rawServer.address() as AddressInfo;
          resolve({
            baseUrl: `http://127.0.0.1:${addr.port}`,
            runRequests: runReqs,
            deletedSessionPaths: deleted,
            close: () =>
              new Promise<void>((resClose, rejClose) =>
                rawServer.close((e) => (e ? rejClose(e) : resClose())),
              ),
          });
        });
      });
      servers.push(errorServer);

      const stderrMessages: string[] = [];
      vi.spyOn(process.stderr, 'write').mockImplementation((chunk) => {
        stderrMessages.push(String(chunk));
        return true;
      });

      const client = new AdkWebServerClient({baseUrl: errorServer.baseUrl});
      const runner = new ConformanceTestRunner({
        testPaths: [path.join(tempDir, 'nonexistent'), tempDir, tempDir],
        client,
        streamingMode: StreamingMode.NONE,
      });

      const summary = await runner.runAllTests();
      await client.close();

      expect(summary.totalTests).toBe(3);
      expect(summary.passedTests).toBe(1);
      expect(summary.failedTests).toBe(2);
      expect(summary.successRate).toBeCloseTo(33.333, 2);

      // All three created sessions (1 passing + 2 failing) were deleted.
      expect(errorServer.deletedSessionPaths).toHaveLength(3);
      expect(summary.results.map((r) => r.name)).toEqual([
        'mismatchCase',
        'passingCase',
        'runErrorCase',
      ]);
      expect(summary.results[0]?.errorMessage).toContain('Event mismatch:');
      expect(summary.results[0]?.errorMessage).toContain('Session mismatch:');
      expect(summary.results[2]?.errorMessage).toContain(
        'Replay verification failed: stream boom',
      );
      expect(stderrMessages.join('')).toContain(
        'Skipping cat/skippedCase: no recordings',
      );
      expect(stderrMessages.join('')).toContain('Invalid path:');
    });

    it('succeeds in runConformanceTest when one unrequested streaming mode has zero tests and the other passes', async () => {
      const caseDir = path.join(tempDir, 'cat', 'noneOnly');
      const recorded = createSession({
        id: 'rec-none',
        appName: 'agent',
        userId: 'adk_conformance_test_user',
        state: {},
        events: [],
      });
      await writeSpecAndRecording({
        caseDir,
        streamingMode: StreamingMode.NONE,
        recordedSession: recorded,
        specYaml: 'description: none only\nagent: agent\n',
      });

      const server = await startMockReplayServer({});
      servers.push(server);

      const stdoutChunks: string[] = [];
      vi.spyOn(process.stdout, 'write').mockImplementation((chunk) => {
        stdoutChunks.push(String(chunk));
        return true;
      });

      await expect(
        runConformanceTest({
          testPaths: [tempDir],
          baseUrl: server.baseUrl,
        }),
      ).resolves.toBeUndefined();

      const output = stdoutChunks.join('');
      expect(output).toContain('STREAMING MODE: none');
      expect(output).toContain('STREAMING MODE: sse');
      expect(output).toContain('No tests were run.');
      expect(output).toContain('All tests passed!');
    });

    it('runs both modes and reports every failing mode summary', async () => {
      const caseDir = path.join(tempDir, 'cat', 'sseOnlyFail');
      await writeSpecAndRecording({
        caseDir,
        streamingMode: StreamingMode.SSE,
        specYaml: 'description: missing session\nagent: agent\n',
      });

      const server = await startMockReplayServer({});
      servers.push(server);

      const stdoutChunks: string[] = [];
      vi.spyOn(process.stdout, 'write').mockImplementation((chunk) => {
        stdoutChunks.push(String(chunk));
        return true;
      });

      await expect(
        runConformanceTest({
          testPaths: [tempDir],
          baseUrl: server.baseUrl,
        }),
      ).rejects.toThrow('1 test(s) failed for streaming mode sse');

      const output = stdoutChunks.join('');
      expect(output).toContain('STREAMING MODE: none');
      expect(output).toContain('STREAMING MODE: sse');
      expect(output).toContain('Total tests: 1');
    });

    it('throws when a requested streamingMode filter has no tests or when all modes are empty', async () => {
      await expect(
        runConformanceTest({
          testPaths: [tempDir],
          streamingMode: StreamingMode.SSE,
        }),
      ).rejects.toThrow('No test cases were found for streaming mode sse');

      await expect(
        runConformanceTest({
          testPaths: [tempDir],
        }),
      ).rejects.toThrow(
        'No test cases were found for streaming mode none\nNo test cases were found for streaming mode sse',
      );
    });

    it('reports unimplemented failure in live mode and keeps injected client open', async () => {
      const caseDir = path.join(tempDir, 'cat', 'liveCase');
      await writeSpecAndRecording({
        caseDir,
        streamingMode: StreamingMode.NONE,
        skipRecordings: true,
        specYaml: 'description: live check\nagent: agent\n',
      });

      const client = new AdkWebServerClient();
      const closeSpy = vi.spyOn(client, 'close');

      await expect(
        runConformanceTest({
          testPaths: [tempDir],
          mode: 'live',
          streamingMode: StreamingMode.NONE,
          client,
        }),
      ).rejects.toThrow('1 test(s) failed for streaming mode none');

      expect(closeSpy).not.toHaveBeenCalled();
      await client.close();
    });

    it('defaults omitted content.role to user when replaying content user messages', async () => {
      const caseDir = path.join(tempDir, 'cat', 'roleDefaultReplay');
      const recordedSession = createSession({
        id: 'rec-role',
        appName: 'roleAgent',
        userId: 'adk_conformance_test_user',
        state: {},
        events: [],
      });
      await writeSpecAndRecording({
        caseDir,
        streamingMode: StreamingMode.NONE,
        recordedSession,
        specYaml: [
          'description: replay content without explicit role',
          'agent: roleAgent',
          'user_messages:',
          '  - content:',
          '      parts:',
          '        - text: replay without role',
        ].join('\n'),
      });

      const server = await startMockReplayServer({});
      servers.push(server);

      const client = new AdkWebServerClient({baseUrl: server.baseUrl});
      const runner = new ConformanceTestRunner({
        testPaths: [tempDir],
        client,
        streamingMode: StreamingMode.NONE,
      });

      const summary = await runner.runAllTests();
      await client.close();

      expect(summary.passedTests).toBe(1);
      expect(server.runRequests).toHaveLength(1);
      expect(server.runRequests[0]?.newMessage).toEqual({
        role: 'user',
        parts: [{text: 'replay without role'}],
      });
    });
  });
});
