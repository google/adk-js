/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import type {Event} from '@google/adk';
import {
  BaseAgent,
  BasePlugin,
  Gemini,
  InMemoryRunner,
  isLlmAgent,
} from '@google/adk';
import type {Candidate, UsageMetadata} from '@google/genai';
import {
  createUserContent,
  GenerateContentResponse,
  GoogleGenAI,
} from '@google/genai';
import {ChildProcessWithoutNullStreams} from 'node:child_process';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import {expect} from 'vitest';

/**
 * Multiplier applied to the subprocess-bound per-test budgets under
 * `tests/integration`.
 *
 * These suites spend nearly all of their time in spawned subprocesses -- an
 * `npm install` per fixture, `npm run build`, an agent driven over stdio -- and
 * process spawn plus filesystem work is markedly slower on the `windows-latest`
 * runner: across recent `validation.yaml` runs the same job took 416-539s
 * there against 264-342s on ubuntu-latest. Budgets sized on Linux therefore
 * expire on Windows alone, which surfaces as a flake that a plain re-run
 * clears.
 *
 * 2x covers the worst platform ratio measured with headroom, and leaves the
 * ubuntu-latest and macos-latest budgets untouched so a genuine hang still
 * fails fast there. Widen this one number rather than a per-suite literal.
 */
export const PLATFORM_TIMEOUT_MULTIPLIER = process.platform === 'win32' ? 2 : 1;

/**
 * Represents a raw generate content response.
 */
export interface RawGenerateContentResponse {
  candidates?: Candidate[];
  usageMetadata?: UsageMetadata;
}

/**
 * Represents a turn in a test case.
 */
export interface TestCaseTurn {
  userPrompt: string;
  expectedEvents: Event[];
}

/**
 * Represents a test case for an agent.
 */
export interface TestCase {
  agent: BaseAgent;
  turns: TestCaseTurn[];
  modelResponses?: RawGenerateContentResponse[];
}

function toGenerateContentResponse(
  raw: RawGenerateContentResponse,
): GenerateContentResponse {
  const response = new GenerateContentResponse();
  response.candidates = raw.candidates;
  response.usageMetadata = raw.usageMetadata;

  return response;
}

/**
 * Helper function to advance time / allow microtasks and clocks to tick in tests.
 */
export async function tick(ms = 5): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, ms));
}

class MockModels {
  private responseIndex = 0;
  private readonly responses: GenerateContentResponse[];

  constructor(responses: GenerateContentResponse[]) {
    this.responses = responses;
  }

  async generateContent(_req: unknown): Promise<GenerateContentResponse> {
    await tick();
    return this.getNextResponse();
  }

  async generateContentStream(
    _req: unknown,
  ): Promise<AsyncGenerator<GenerateContentResponse>> {
    await tick();
    const response = this.getNextResponse();
    // Use an IIFE to create the async generator
    return (async function* () {
      yield response;
    })();
  }

  private getNextResponse(): GenerateContentResponse {
    if (this.responseIndex >= this.responses.length) {
      throw new Error(
        `No more recorded responses available. Requested ${
          this.responseIndex + 1
        }, but only have ${this.responses.length}.`,
      );
    }
    return this.responses[this.responseIndex++];
  }
}

class MockGenAIClient {
  public models: MockModels;
  public vertexai = false;

  constructor(responses: GenerateContentResponse[]) {
    this.models = new MockModels(responses);
  }
}

/**
 * A mock implementation of Gemini that returns predefined responses.
 */
export class GeminiWithMockResponses extends Gemini {
  private readonly _mockClient: MockGenAIClient;

  constructor(responses: RawGenerateContentResponse[]) {
    super({apiKey: 'test-key'});
    this._mockClient = new MockGenAIClient(
      responses.map(toGenerateContentResponse),
    );
  }

  override get apiClient(): GoogleGenAI {
    return this._mockClient as unknown as GoogleGenAI;
  }
}

/**
 * Creates a runner for the given agent.
 * @param agent The agent to create a runner for.
 * @returns A runner for the given agent.
 */
export async function createRunner(
  agent: BaseAgent,
  plugins: BasePlugin[] = [],
) {
  const userId = 'test_user';
  const appName = agent.name;
  const runner = new InMemoryRunner({agent: agent, appName, plugins});
  const session = await runner.sessionService.createSession({
    appName,
    userId,
  });

  return {
    run(prompt: string): AsyncGenerator<Event, void, undefined> {
      return runner.runAsync({
        userId,
        sessionId: session.id,
        newMessage: createUserContent(prompt),
      });
    },
  };
}

const ADK_EVENT_ID_REGEX = /^[a-zA-Z0-9]{8}$/;
const INVOCATION_ID_REGEX =
  /^e-[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;

const IGNORE_FIELDS = [
  'id',
  'invocationId',
  'timestamp',
  'customMetadata.a2a:response.taskId',
  'customMetadata.a2a:response.contextId',
  'customMetadata.a2a:response.artifact.artifactId',
  'customMetadata.a2a:response.metadata.adk_invocation_id',
  'customMetadata.a2a:response.metadata.adk_session_id',
  'customMetadata.a2a:response.metadata.adk_user_id',
];

/**
 * Deletes fields from an object based on dot-separated paths.
 * @param obj The object to modify.
 * @param paths The paths of the fields to delete (e.g., 'a.b.c').
 */
export function deleteFields(obj: Record<string, unknown>, paths: string[]) {
  if (!obj || typeof obj !== 'object') return;

  for (const path of paths) {
    const parts = path.split('.');
    let current = obj;
    for (let i = 0; i < parts.length - 1; i++) {
      if (!current || typeof current !== 'object') {
        break;
      }
      current = current[parts[i]] as Record<string, unknown>;
    }
    const lastPart = parts[parts.length - 1];
    if (current && typeof current === 'object' && lastPart in current) {
      delete current[lastPart];
    }
  }
}

/**
 * Recursively normalizes CRLF (\r\n) to LF (\n) in all string properties of an object.
 */
export function normalizeLineEndings(obj: unknown): unknown {
  if (typeof obj === 'string') {
    return obj.replace(/\r\n/g, '\n');
  }
  if (Array.isArray(obj)) {
    return obj.map(normalizeLineEndings);
  }
  if (obj !== null && typeof obj === 'object') {
    const normalizedObj: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(obj)) {
      normalizedObj[key] = normalizeLineEndings(value);
    }
    return normalizedObj;
  }
  return obj;
}

/**
 * Runs the given test case.
 * @param testCase The test case to run.
 */
export async function runTestCase(testCase: TestCase) {
  if (isLlmAgent(testCase.agent)) {
    testCase.agent.model = new GeminiWithMockResponses(
      testCase.modelResponses ?? [],
    );
  }
  const runner = await createRunner(testCase.agent);

  for (const turn of testCase.turns) {
    let eventIndex = 0;

    for await (const event of runner.run(turn.userPrompt)) {
      expect(eventIndex < turn.expectedEvents.length).toBe(true);

      const expectedEvent = turn.expectedEvents[eventIndex];

      // Validate random fields.
      expect(event.id).toMatch(ADK_EVENT_ID_REGEX);
      expect(event.invocationId).toMatch(INVOCATION_ID_REGEX);
      expect(event.timestamp).toBeGreaterThan(0);

      // Prune random fields from expected event.
      deleteFields(
        expectedEvent as unknown as Record<string, unknown>,
        IGNORE_FIELDS,
      );

      const normalizedActual = normalizeLineEndings(event);
      const normalizedExpected = normalizeLineEndings(expectedEvent);

      expect(normalizedActual).toMatchObject(
        normalizedExpected as Record<string, unknown>,
      );

      eventIndex++;
    }
  }
}

/**
 * Base class for test servers.
 */
export abstract class BaseTestServer {
  host: string;
  port: number;
  url: string;
  protected serverProcess?: ChildProcessWithoutNullStreams;

  constructor(host: string, port?: number) {
    this.host = host;
    this.port = port ?? 0;
    this.url = `http://${this.host}:${this.port}`;
  }

  protected async startProcess({
    spawnProcess,
    startMessage,
    successLogMessage,
    serverName,
    timeoutMs,
  }: {
    spawnProcess: () => ChildProcessWithoutNullStreams;
    startMessage: string;
    successLogMessage: string;
    serverName: string;
    timeoutMs: number;
  }): Promise<void> {
    this.serverProcess = spawnProcess();

    await new Promise<void>((resolve, reject) => {
      let started = false;
      let sawStartMessage = false;
      const stdoutChunks: string[] = [];

      const timeoutId = setTimeout(() => {
        if (!started) {
          reject(
            new Error(
              `Timeout waiting for ${serverName.toLowerCase()} to start.`,
            ),
          );
        }
      }, timeoutMs);

      this.serverProcess!.stdout.on('data', (data) => {
        const message = data.toString();
        stdoutChunks.push(message);

        // Find URL like http://localhost:12345 or http://127.0.0.1:12345
        const urlMatch = message.match(
          /http:\/\/(?:localhost|127\.0\.0\.1):([0-9]+)/i,
        );
        if (urlMatch && urlMatch[1]) {
          const parsedPort = parseInt(urlMatch[1], 10);
          if (parsedPort > 0) {
            this.port = parsedPort;
            this.url = `http://${this.host}:${this.port}`;
          }
        }

        if (message.includes(startMessage)) {
          sawStartMessage = true;
        }

        if (!started && sawStartMessage && this.port > 0) {
          started = true;
          clearTimeout(timeoutId);
          console.log(successLogMessage);
          resolve();
        }
      });

      this.serverProcess!.stderr.on('data', (data) => {
        console.error(`${serverName} Stderr: ${data.toString()}`);
      });

      this.serverProcess!.on('error', (error) => {
        clearTimeout(timeoutId);
        console.error(`${serverName} Error: ${error.message}`);

        reject(
          new Error(
            `Failed to start ${serverName.toLowerCase()}: ${error.message}`,
          ),
        );
      });

      this.serverProcess!.on('exit', (code) => {
        console.error(`${serverName} exited with code ${code}`);

        if (!started) {
          clearTimeout(timeoutId);
          console.error(
            `${serverName} Captured stdout before premature exit:\n${stdoutChunks.join('')}`,
          );
          reject(
            new Error(`${serverName} exited prematurely with code ${code}`),
          );
        }
      });
    });
  }

  async stop(): Promise<void> {
    if (this.serverProcess) {
      this.serverProcess.kill('SIGINT');
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
  }
}

export function sendInput(
  childProcess: ChildProcessWithoutNullStreams,
  input: string,
): Promise<string> {
  childProcess.stdin.write(input);
  childProcess.stdin.end();

  return getResponse(childProcess);
}

export function getResponse(
  childProcess: ChildProcessWithoutNullStreams,
): Promise<string> {
  return new Promise<string>((resolve) => {
    let output = '';
    let resolved = false;

    const onFinish = () => {
      if (!resolved) {
        resolve(output);
      }

      childProcess.stdout.off('data', onData);
      resolved = true;
    };

    const onData = (data: Buffer) => {
      output += data.toString();
    };

    childProcess.stdout.on('data', onData);
    childProcess.stdout.once('end', onFinish);
    childProcess.stdout.once('close', onFinish);
  });
}

interface FixturePackageJson {
  name?: string;
  bin?: string | Record<string, string>;
  dependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
}

/**
 * Links local `file:` dependencies declared in a fixture's `package.json`
 * directly into `<projectPath>/node_modules` (along with any `bin` shims)
 * instead of running `npm install`.
 *
 * Every integration fixture depends only on workspace packages (`@google/adk`,
 * `@google/adk-devtools`) and/or fixture-local `file:./...` packages whose
 * transitive dependencies are already installed in the repo root
 * `node_modules`. Creating a real local `node_modules` directory with
 * symlinks/junctions avoids 15 redundant `npm install` runs while keeping each
 * fixture isolated from the root `node_modules`.
 */
export async function linkFixtureDependencies(
  projectPath: string,
): Promise<void> {
  const pkg = JSON.parse(
    await fs.readFile(path.join(projectPath, 'package.json'), 'utf-8'),
  ) as FixturePackageJson;
  const deps = {
    ...(pkg.dependencies ?? {}),
    ...(pkg.devDependencies ?? {}),
  };

  const nodeModulesDir = path.join(projectPath, 'node_modules');
  await fs.rm(nodeModulesDir, {recursive: true, force: true});
  await fs.mkdir(nodeModulesDir, {recursive: true});

  const linkType = process.platform === 'win32' ? 'junction' : 'dir';

  for (const [depName, spec] of Object.entries(deps)) {
    if (!spec.startsWith('file:')) {
      throw new Error(
        `linkFixtureDependencies only supports file: dependencies, got ${depName}: ${spec}`,
      );
    }

    const targetDir = path.resolve(projectPath, spec.slice('file:'.length));
    const linkPath = path.join(nodeModulesDir, ...depName.split('/'));
    await fs.mkdir(path.dirname(linkPath), {recursive: true});
    await fs.symlink(targetDir, linkPath, linkType);

    const targetPkg = JSON.parse(
      await fs.readFile(path.join(targetDir, 'package.json'), 'utf-8'),
    ) as FixturePackageJson;
    if (!targetPkg.bin) {
      continue;
    }

    const binDir = path.join(nodeModulesDir, '.bin');
    await fs.mkdir(binDir, {recursive: true});

    const binEntries: Record<string, string> =
      typeof targetPkg.bin === 'string'
        ? {[depName.split('/').pop()!]: targetPkg.bin}
        : targetPkg.bin;

    for (const [binName, relBinPath] of Object.entries(binEntries)) {
      const absBinPath = path.resolve(targetDir, relBinPath);
      const binPath = path.join(binDir, binName);
      if (process.platform === 'win32') {
        await fs.writeFile(
          `${binPath}.cmd`,
          `@node "${absBinPath}" %*\r\n`,
          'utf-8',
        );
        await fs.writeFile(
          `${binPath}.ps1`,
          `& node "${absBinPath}" @args\r\n`,
          'utf-8',
        );
        await fs.writeFile(
          binPath,
          `#!/bin/sh\nexec node "${absBinPath.replace(/\\/g, '/')}" "$@"\n`,
          'utf-8',
        );
      } else {
        await fs.symlink(absBinPath, binPath);
      }
    }
  }
}
