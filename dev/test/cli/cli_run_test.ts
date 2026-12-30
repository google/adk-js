/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  App,
  BaseAgent,
  BaseCredentialService,
  BaseLlm,
  type BaseLlmConnection,
  BasePlugin,
  BaseSessionService,
  type Event,
  FunctionTool,
  InMemoryCredentialService,
  InMemorySessionService,
  InputValidationError,
  INTERNAL_METADATA_PREFIX,
  isApp,
  LlmAgent,
  type LlmResponse,
  RESTORED_EVENT_KEY,
  Runner,
  type RunnerConfig,
  setLogger,
} from '@google/adk';
import {Type} from '@google/genai';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import * as readline from 'node:readline';
import {afterEach, beforeEach, describe, expect, it, Mock, vi} from 'vitest';
import {runAgent} from '../../src/cli/cli_run.js';
import {AgentFile} from '../../src/utils/agent_loader.js';
import {loadFileData, saveToFile} from '../../src/utils/file_utils.js';
import {setupTelemetry} from '../../src/utils/telemetry_utils.js';

vi.mock('../../src/utils/agent_loader.js', () => ({
  AgentFile: vi.fn(),
}));

vi.mock('../../src/utils/telemetry_utils.js', () => ({
  setupTelemetry: vi.fn(),
}));

// Only the I/O is faked; getAbsolutePath is the real resolver under test.
vi.mock('../../src/utils/file_utils.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/utils/file_utils.js')>()),
  loadFileData: vi.fn(),
  saveToFile: vi.fn(),
}));

/** Events the mocked Runner yields for a turn; set per test. */
const runnerState = vi.hoisted(() => ({
  events: [
    {author: 'model', content: {parts: [{text: 'Response from model'}]}},
  ] as unknown[],
  createRunAsync: undefined as
    (() => AsyncGenerator<unknown, void, undefined>) | undefined,
}));

// Only the Runner and services are faked, so interrupt detection under test is
// the real `getUserInputRequests` rather than a stand-in.
vi.mock('@google/adk', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@google/adk')>();
  return {
    ...actual,
    Runner: vi.fn().mockImplementation(function () {
      return {
        runAsync: vi.fn().mockImplementation(() => {
          if (runnerState.createRunAsync) {
            return runnerState.createRunAsync();
          }
          return (async function* () {
            for (const event of runnerState.events) {
              yield event;
            }
          })();
        }),
        close: vi.fn().mockResolvedValue(undefined),
      };
    }),
    InMemoryArtifactService: vi.fn(),
    InMemorySessionService: vi.fn().mockImplementation(function () {
      return {
        createSession: vi.fn().mockResolvedValue({
          id: 'session-123',
          appName: 'test-agent',
          userId: 'test_user',
          events: [],
        }),
        appendEvent: vi.fn(),
        getSession: vi.fn().mockResolvedValue({
          id: 'session-123',
          appName: 'test-agent',
          userId: 'test_user',
          events: [],
        }),
      };
    }),
    InMemoryMemoryService: vi.fn(),
    isApp: vi.fn().mockReturnValue(false),
  };
});

// The real `watch` stays in place; a test overrides it once to capture the
// agent file listener and fire a reload on demand.
vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  return {...actual, watch: vi.fn(actual.watch)};
});

vi.mock('node:readline', () => ({
  createInterface: vi.fn(),
}));

/** The two-argument `readline.question` overload the REPL calls. */
type AskUser = (query: string, cb: (answer: string) => void) => void;

function createMockSessionService() {
  return {
    createSession: vi.fn().mockResolvedValue({
      id: 'session-123',
      appName: 'test-agent',
      userId: 'test_user',
      events: [],
    }),
    appendEvent: vi.fn(),
    getSession: vi.fn().mockResolvedValue({
      id: 'session-123',
      appName: 'test-agent',
      userId: 'test_user',
      events: [],
    }),
  } as unknown as BaseSessionService;
}

describe('cli_run', () => {
  let mockAgentFile: AgentFile;
  let mockRootAgent: BaseAgent;
  let mockRl: readline.Interface;
  let errorSpy: Mock;
  let originalExitCode: typeof process.exitCode;

  beforeEach(() => {
    vi.clearAllMocks();
    vi.spyOn(console, 'log').mockImplementation(() => {});
    errorSpy = vi
      .spyOn(console, 'error')
      .mockImplementation(() => {}) as unknown as Mock;
    originalExitCode = process.exitCode;

    runnerState.events = [
      {author: 'model', content: {parts: [{text: 'Response from model'}]}},
    ];
    runnerState.createRunAsync = undefined;

    // Re-established every test: `restoreAllMocks` drops the implementations
    // set in the module factory, which would otherwise leave the runner and
    // the session service inert from the second test onwards.
    (Runner as unknown as Mock).mockImplementation(function () {
      return {
        runAsync: () => {
          if (runnerState.createRunAsync) {
            return runnerState.createRunAsync();
          }
          return (async function* () {
            for (const event of runnerState.events) {
              yield event;
            }
          })();
        },
        close: vi.fn().mockResolvedValue(undefined),
      };
    });
    (InMemorySessionService as unknown as Mock).mockImplementation(
      createMockSessionService,
    );
    (isApp as unknown as Mock).mockReturnValue(false);

    mockRootAgent = {
      name: 'test-agent',
    } as unknown as BaseAgent;

    mockAgentFile = {
      load: vi.fn().mockResolvedValue(mockRootAgent),
      [Symbol.asyncDispose]: vi.fn(),
    } as unknown as AgentFile;

    (AgentFile as unknown as Mock).mockImplementation(function () {
      return mockAgentFile;
    });

    mockRl = {
      question: vi.fn((query: string, cb: (answer: string) => void) => {
        cb('exit');
      }),
      close: vi.fn(),
    } as unknown as readline.Interface;
    (readline.createInterface as Mock).mockReturnValue(mockRl);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    process.exitCode = originalExitCode;
  });

  it('should run interactively by default', async () => {
    await runAgent({agentPath: 'agent.ts'});

    expect(AgentFile).toHaveBeenCalledWith(
      expect.stringContaining('agent.ts'),
      undefined,
    );
    expect(mockAgentFile.load).toHaveBeenCalled();
    expect(readline.createInterface).toHaveBeenCalled();
    expect(mockRl.question).toHaveBeenCalled();
  });

  it('keeps the REPL alive when a turn fails', async () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    let turn = 0;
    (Runner as unknown as Mock).mockImplementation(function () {
      return {
        runAsync: async function* () {
          turn++;
          if (turn === 1) {
            throw new Error('Context variable not found: `my_city`.');
          }
          yield {author: 'model', content: {parts: [{text: 'recovered'}]}};
        },
        close: vi.fn().mockResolvedValue(undefined),
      };
    });
    (mockRl.question as Mock)
      .mockImplementationOnce((_p: string, cb: (a: string) => void) =>
        cb('boom'),
      )
      .mockImplementationOnce((_p: string, cb: (a: string) => void) => cb('go'))
      .mockImplementationOnce((_p: string, cb: (a: string) => void) =>
        cb('exit'),
      );

    await runAgent({
      agentPath: 'agent.ts',
      sessionService: createMockSessionService(),
    });

    expect(
      errors.mock.calls.map((call) => call.join(' ')).join('\n'),
    ).toContain('Context variable not found');
    expect(turn).toBe(2);
    expect(
      (console.log as Mock).mock.calls.map((call) => call.join(' ')).join('\n'),
    ).toContain('recovered');
    // Surviving the turn must not cost the cleanup: stdin is still released
    // when the loop finally ends.
    expect(mockRl.close as Mock).toHaveBeenCalledTimes(1);
  });

  it('reuses one readline interface across prompts', async () => {
    (mockRl.question as Mock)
      .mockImplementationOnce((_p: string, cb: (a: string) => void) =>
        cb('hello'),
      )
      .mockImplementationOnce((_p: string, cb: (a: string) => void) => cb('21'))
      .mockImplementationOnce((_p: string, cb: (a: string) => void) =>
        cb('exit'),
      );

    await runAgent({
      agentPath: 'agent.ts',
      sessionService: createMockSessionService(),
    });

    expect(readline.createInterface as Mock).toHaveBeenCalledTimes(1);
    expect(mockRl.question as Mock).toHaveBeenCalledTimes(3);
    expect(mockRl.close as Mock).toHaveBeenCalledTimes(1);
  });

  it('closes the readline interface when a failure escapes the loop', async () => {
    (mockRl.question as Mock).mockImplementation(
      (_p: string, cb: (a: string) => void) => cb('exit'),
    );
    // A failing turn no longer escapes — the REPL reports it and prompts again
    // — so the throw that still has to release stdin comes from the save step.
    (saveToFile as Mock).mockRejectedValue(new Error('save exploded'));

    // runAgent now reports a thrown error and exits non-zero rather than
    // propagating it, but the shared readline interface must still be released.
    await runAgent({
      agentPath: 'agent.ts',
      saveSession: true,
      sessionId: 'session-123',
      sessionService: createMockSessionService(),
    });

    expect(errorSpy).toHaveBeenCalledWith(
      expect.objectContaining({message: 'save exploded'}),
    );
    expect(process.exitCode).toBe(1);
    expect(mockRl.close as Mock).toHaveBeenCalledTimes(1);
  });

  it('echoes the answer when stdin is not a terminal', async () => {
    const isTTY = process.stdin.isTTY;
    Object.defineProperty(process.stdin, 'isTTY', {
      value: false,
      configurable: true,
    });
    try {
      (mockRl.question as Mock)
        .mockImplementationOnce((_p: string, cb: (a: string) => void) =>
          cb('hi'),
        )
        .mockImplementationOnce((_p: string, cb: (a: string) => void) =>
          cb('exit'),
        );

      await runAgent({
        agentPath: 'agent.ts',
        sessionService: createMockSessionService(),
      });

      expect(
        (console.log as Mock).mock.calls.map((c) => c.join(' ')),
      ).toContain('hi');
    } finally {
      Object.defineProperty(process.stdin, 'isTTY', {
        value: isTTY,
        configurable: true,
      });
    }
  });

  /** Replaces the mocked Runner with one whose runAsync the test can watch. */
  const watchRunner = () => {
    const runAsync = vi.fn(async function* () {});
    const close = vi.fn().mockResolvedValue(undefined);
    vi.mocked(Runner).mockImplementation(function () {
      return {runAsync, close} as unknown as Runner;
    });
    return runAsync;
  };

  /** Scripts one readline answer per interactive turn the test drives. */
  const answerWith = (...answers: string[]): void => {
    for (const answer of answers) {
      vi.mocked<AskUser>(mockRl.question).mockImplementationOnce((_p, cb) =>
        cb(answer),
      );
    }
  };

  /**
   * The REPL prints "type exit to exit", so the quit word must survive the
   * stray space a terminal user adds to it. The default `mockRl.question`
   * answers `'exit'` on every later prompt, so an unfixed loop still ends on
   * the next turn and the assertion fails instead of hanging.
   */
  it('treats a whitespace-padded exit as the quit command', async () => {
    const runAsync = watchRunner();
    answerWith('  exit  ');

    await runAgent({
      agentPath: 'agent.ts',
      sessionService: createMockSessionService(),
    });

    expect(runAsync).not.toHaveBeenCalled();
  });

  it('sends the user text to the model untrimmed', async () => {
    const runAsync = watchRunner();
    answerWith('  hello  ');

    await runAgent({
      agentPath: 'agent.ts',
      sessionService: createMockSessionService(),
    });

    expect(runAsync).toHaveBeenCalledWith(
      expect.objectContaining({
        newMessage: {role: 'user', parts: [{text: '  hello  '}]},
      }),
    );
  });

  it('keeps quit matching exact and case-sensitive', async () => {
    const runAsync = watchRunner();
    answerWith('EXIT', 'exit now');

    await runAgent({
      agentPath: 'agent.ts',
      sessionService: createMockSessionService(),
    });

    expect(runAsync).toHaveBeenCalledTimes(2);
  });

  it('skips a whitespace-only line without ending the loop', async () => {
    const runAsync = watchRunner();
    answerWith('   ', 'hello');

    await runAgent({
      agentPath: 'agent.ts',
      sessionService: createMockSessionService(),
    });

    expect(runAsync).toHaveBeenCalledTimes(1);
  });

  /** Creates a custom AsyncGenerator whose next() rejects and return() is spied on. */
  const createRejectingEventGenerator = (message: string) => {
    const returnSpy = vi.fn(async (): Promise<IteratorResult<Event, void>> => ({
      value: undefined,
      done: true,
    }));
    const generator: AsyncGenerator<Event, void, undefined> = {
      next: async () => {
        throw new Error(message);
      },
      return: returnSpy,
      throw: async (error: unknown) => {
        throw error;
      },
      [Symbol.asyncIterator]() {
        return this;
      },
    };
    return {generator, returnSpy};
  };

  it('closes the runner generator via return when an interactive turn rejects', async () => {
    const {generator, returnSpy} = createRejectingEventGenerator(
      'interactive stream failure',
    );
    runnerState.createRunAsync = () => generator;
    answerWith('hello', 'exit');

    try {
      await runAgent({
        agentPath: 'agent.ts',
        sessionService: createMockSessionService(),
      });
    } finally {
      runnerState.createRunAsync = undefined;
    }

    expect(returnSpy).toHaveBeenCalledTimes(1);
    expect(returnSpy).toHaveBeenCalledWith(undefined);
    const loggedErrors = errorSpy.mock.calls
      .map((call) => call.join(' '))
      .join('\n');
    expect(loggedErrors).toContain(
      '[ADK CLI] Turn failed: interactive stream failure',
    );
    expect(mockRl.close).toHaveBeenCalledTimes(1);
  });

  it('closes the runner generator via return when a replay turn rejects', async () => {
    const {generator, returnSpy} = createRejectingEventGenerator(
      'replay stream failure',
    );
    runnerState.createRunAsync = () => generator;
    (loadFileData as Mock).mockResolvedValue({
      state: {},
      queries: ['hello'],
    });

    try {
      await runAgent({
        agentPath: 'agent.ts',
        inputFile: 'input.json',
        sessionService: createMockSessionService(),
      });
    } finally {
      runnerState.createRunAsync = undefined;
    }

    expect(returnSpy).toHaveBeenCalledTimes(1);
    expect(returnSpy).toHaveBeenCalledWith(undefined);
    expect(process.exitCode).toBe(1);
    expect(errorSpy).toHaveBeenCalledWith(
      expect.objectContaining({message: 'replay stream failure'}),
    );
  });

  it('should run from input file', async () => {
    const inputFileContent = {
      state: {foo: 'bar'},
      queries: ['Hello', 'How are you?'],
    };
    (loadFileData as Mock).mockResolvedValue(inputFileContent);
    const mockSessionService = createMockSessionService();

    await runAgent({
      agentPath: 'agent.ts',
      inputFile: 'input.json',
      sessionService: mockSessionService,
    });

    expect(loadFileData).toHaveBeenCalledWith(
      expect.stringContaining('input.json'),
    );
    expect(mockSessionService.createSession).toHaveBeenCalledTimes(1);
  });

  it('should handle missing input file', async () => {
    (loadFileData as Mock).mockResolvedValue(undefined);
    const mockSessionService = createMockSessionService();

    await runAgent({
      agentPath: 'agent.ts',
      inputFile: 'input.json',
      sessionService: mockSessionService,
    });
    expect(loadFileData).toHaveBeenCalled();
  });

  it.each([
    ['a missing state object', {queries: ['go']}],
    ['a missing queries array', {state: {}}],
    ['queries provided as a string', {state: {}, queries: 'hi'}],
    ['a non-string query', {state: {}, queries: ['go', 1]}],
    ['a non-object state', {state: [], queries: ['go']}],
    ['a null JSON document', null],
  ])(
    'rejects replay input with %s before creating a session or running the agent',
    async (_description, content) => {
      (loadFileData as Mock).mockResolvedValue(content);
      const mockSessionService = createMockSessionService();

      await runAgent({
        agentPath: 'agent.ts',
        inputFile: 'input.json',
        sessionService: mockSessionService,
      });

      expect(errorSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          message: expect.stringContaining('Invalid replay file'),
        }),
      );
      expect(process.exitCode).toBe(1);
      expect(mockSessionService.createSession).not.toHaveBeenCalled();
      expect(AgentFile).not.toHaveBeenCalled();
      expect(Runner).not.toHaveBeenCalled();
    },
  );

  it('honours an absolute --replay path instead of rebasing it on cwd', async () => {
    // `path.join(cwd, '/abs/input.json')` silently strips the leading
    // separator and looks for `<cwd>/abs/input.json`, which does not exist.
    const absolute = path.resolve(path.sep, 'tmp', 'replay', 'input.json');
    (loadFileData as Mock).mockResolvedValue({state: {}, queries: ['Hello']});

    await runAgent({
      agentPath: 'agent.ts',
      inputFile: absolute,
      sessionService: createMockSessionService(),
    });

    expect(loadFileData).toHaveBeenCalledWith(absolute);
  });

  it('honours an absolute agent path', async () => {
    const absolute = path.resolve(path.sep, 'tmp', 'agents', 'agent.ts');

    await runAgent({
      agentPath: absolute,
      sessionService: createMockSessionService(),
    });

    expect(AgentFile).toHaveBeenCalledWith(absolute, undefined);
  });

  describe('cloud telemetry', () => {
    beforeEach(() => {
      (setupTelemetry as Mock).mockResolvedValue(undefined);
    });

    it('sets up cloud telemetry before loading the agent when otelToCloud is true', async () => {
      await runAgent({agentPath: 'agent.ts', otelToCloud: true});

      expect(setupTelemetry).toHaveBeenCalledTimes(1);
      expect(setupTelemetry).toHaveBeenCalledWith(true);
      expect((setupTelemetry as Mock).mock.invocationCallOrder[0]).toBeLessThan(
        (AgentFile as unknown as Mock).mock.invocationCallOrder[0],
      );
    });

    it.each([
      ['omitted', undefined],
      ['false', false],
    ])(
      'does not set up telemetry when otelToCloud is %s',
      async (_name, otelToCloud) => {
        await runAgent({agentPath: 'agent.ts', otelToCloud});

        expect(setupTelemetry).not.toHaveBeenCalled();
        expect(mockAgentFile.load).toHaveBeenCalled();
      },
    );

    it('reports a telemetry setup failure and exits non-zero', async () => {
      (setupTelemetry as Mock).mockRejectedValueOnce(
        new Error('no GCP project'),
      );

      await runAgent({agentPath: 'agent.ts', otelToCloud: true});

      expect(process.exitCode).toBe(1);
      expect(AgentFile).not.toHaveBeenCalled();
    });
  });

  it('resolves a relative path against the working directory', async () => {
    (loadFileData as Mock).mockResolvedValue({state: {}, queries: ['Hello']});

    await runAgent({
      agentPath: 'agent.ts',
      inputFile: 'input.json',
      sessionService: createMockSessionService(),
    });

    expect(loadFileData).toHaveBeenCalledWith(
      path.join(process.cwd(), 'input.json'),
    );
  });

  it('surfaces an unreadable --replay file instead of swallowing it', async () => {
    (loadFileData as Mock).mockRejectedValue(
      new Error('Failed to read or parse file input.json: ENOENT'),
    );

    // runAgent now reports the failure on stderr and marks the process failed
    // instead of rejecting; the error must still not be swallowed silently.
    await runAgent({
      agentPath: 'agent.ts',
      inputFile: 'input.json',
      sessionService: createMockSessionService(),
    });

    expect(errorSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        message: expect.stringContaining(
          'Failed to read or parse file input.json',
        ),
      }),
    );
    expect(process.exitCode).toBe(1);
    expect(loadFileData).toHaveBeenCalled();
  });

  it('should run from saved session', async () => {
    const sessionContent = {
      id: 'old-session',
      appName: 'test-agent',
      userId: 'test_user',
      events: [
        {author: 'user', content: {parts: [{text: 'Hi'}]}},
        {author: 'model', content: {parts: [{text: 'Hello'}]}},
      ],
    };
    (loadFileData as Mock).mockResolvedValue(sessionContent);
    const mockSessionService = createMockSessionService();

    await runAgent({
      agentPath: 'agent.ts',
      savedSessionFile: 'session.json',
      sessionService: mockSessionService,
    });

    expect(loadFileData).toHaveBeenCalledWith('session.json');
    expect(readline.createInterface).toHaveBeenCalled();
  });

  /** An `adk_request_input` interrupt, as a saved transcript records it. */
  const savedInterrupt = (interruptId: string) => ({
    author: 'step1',
    content: {
      parts: [
        {
          functionCall: {
            name: 'adk_request_input',
            id: interruptId,
            args: {interruptId, message: 'Enter a number:'},
          },
        },
      ],
    },
  });

  /** The user's reply to an interrupt, as a saved transcript records it. */
  const savedReply = (interruptId: string) => ({
    author: 'user',
    content: {
      parts: [
        {
          functionResponse: {
            id: interruptId,
            name: 'adk_request_input',
            response: {result: 21},
          },
        },
      ],
    },
  });

  async function replaySavedSession(events: unknown[]): Promise<string> {
    (loadFileData as Mock).mockResolvedValue({
      id: 'old-session',
      appName: 'test-agent',
      userId: 'test_user',
      events,
    });

    await runAgent({
      agentPath: 'agent.ts',
      savedSessionFile: 'session.json',
      sessionService: createMockSessionService(),
    });

    return (console.log as Mock).mock.calls
      .map((call) => call.join(' '))
      .join('\n');
  }

  it('does not re-announce a pause the saved session already answered', async () => {
    const output = await replaySavedSession([
      {author: 'user', content: {parts: [{text: 'start'}]}},
      savedInterrupt('interrupt-1'),
      savedReply('interrupt-1'),
      {author: 'step2', content: {parts: [{text: '42'}]}},
    ]);

    expect(output).toContain('[user]: start');
    expect(output).toContain('[step2]: 42');
    expect(output).not.toContain('is waiting');
  });

  it('announces a pause the saved session left unanswered', async () => {
    const output = await replaySavedSession([
      {author: 'user', content: {parts: [{text: 'start'}]}},
      savedInterrupt('interrupt-1'),
      savedReply('interrupt-1'),
      savedInterrupt('interrupt-2'),
    ]);

    const announcements = output.match(/is waiting for your input/g) ?? [];
    expect(announcements).toHaveLength(1);
    expect(output).toContain('Enter a number:');
  });

  it('should save session when requested', async () => {
    const mockSessionService = createMockSessionService();
    // Run interactively then exit
    await runAgent({
      agentPath: 'agent.ts',
      saveSession: true,
      sessionId: 'my-session',
      sessionService: mockSessionService,
    });

    expect(saveToFile).toHaveBeenCalledWith(
      expect.stringContaining('my-session.session.json'),
      expect.anything(),
    );
  });

  it('saves the session beside the agent file, not inside it', async () => {
    // Joining onto the agent path itself produced
    // `<cwd>/agents/agent.ts/my-session.session.json`; saveToFile does no
    // mkdir and agent.ts is a file, so the write failed with ENOTDIR.
    await runAgent({
      agentPath: path.join('agents', 'agent.ts'),
      saveSession: true,
      sessionId: 'my-session',
      sessionService: createMockSessionService(),
    });

    expect(saveToFile).toHaveBeenCalledWith(
      path.join(process.cwd(), 'agents', 'my-session.session.json'),
      expect.anything(),
    );
  });

  it('strips ADK-internal metadata from resumed events and marks them restored', async () => {
    (loadFileData as Mock).mockResolvedValue({
      id: 'old-session',
      appName: 'test-agent',
      userId: 'test_user',
      events: [
        {
          author: 'user',
          content: {parts: [{text: 'Hi'}]},
          customMetadata: {
            keep: 1,
            [`${INTERNAL_METADATA_PREFIX}planted`]: 'x',
            [RESTORED_EVENT_KEY]: false,
          },
        },
      ],
    });
    const mockSessionService = createMockSessionService();

    await runAgent({
      agentPath: 'agent.ts',
      savedSessionFile: 'session.json',
      sessionService: mockSessionService,
    });

    const appended = (mockSessionService.appendEvent as Mock).mock.calls.map(
      (call) => call[0].event.customMetadata,
    );
    expect(appended).toEqual([{keep: 1, [RESTORED_EVENT_KEY]: true}]);
  });

  it('preserves safe event actions on saved-session restore while stripping internal and prototype keys', async () => {
    let deepNested: Record<string, unknown> = JSON.parse(
      '{"leaf":"kept","__proto__":{"polluted":true}}',
    );
    for (let i = 0; i < 300; i++) {
      deepNested = {child: deepNested};
    }
    (loadFileData as Mock).mockResolvedValue({
      id: 'old-session',
      appName: 'test-agent',
      userId: 'test_user',
      events: [
        {
          author: 'user',
          content: {parts: [{text: 'Hi'}]},
          customMetadata: JSON.parse(
            '{"tag":"ok","nested":{"__proto__":{"polluted":true}},"__proto__":{"polluted":true}}',
          ),
          actions: {
            stateDelta: {
              ...JSON.parse(
                '{"app:theme":"dark","user:role":"editor","temp:scratch":"tmp","__adk_internal_secret":"injected","app:__adk_internal_flag":true,"app:__proto__":{"polluted":true},"__proto__":{"polluted":true},"constructor":"bad","normal":{"ok":1,"__proto__":{"polluted":true}}}',
              ),
              deepNested,
            },
            agentState: JSON.parse(
              '{"node":"checkpoint","constructor":"bad","__proto__":{"polluted":true}}',
            ),
            artifactDelta: {'report.txt': 1},
            requestedAuthConfigs: {'call-1': {authScheme: {type: 'apiKey'}}},
            transferToAgent: 'otherAgent',
            escalate: true,
            skipSummarization: true,
            endOfAgent: true,
            setModelResponse: JSON.parse(
              '{"answer":"ok","__proto__":{"polluted":true}}',
            ),
          },
        },
        savedInterrupt('interrupt-1'),
      ],
    });
    const mockSessionService = createMockSessionService();

    await runAgent({
      agentPath: 'agent.ts',
      savedSessionFile: 'session.json',
      sessionService: mockSessionService,
    });

    const firstAppended = (mockSessionService.appendEvent as Mock).mock
      .calls[0][0].event;
    expect(firstAppended.customMetadata).toEqual({
      tag: 'ok',
      nested: {},
      [RESTORED_EVENT_KEY]: true,
    });
    expect(firstAppended.actions).toEqual({
      stateDelta: {
        'app:theme': 'dark',
        'user:role': 'editor',
        'temp:scratch': 'tmp',
        normal: {ok: 1},
        deepNested: expect.any(Object),
      },
      agentState: {node: 'checkpoint'},
      artifactDelta: {'report.txt': 1},
      requestedAuthConfigs: {'call-1': {authScheme: {type: 'apiKey'}}},
      requestedToolConfirmations: {},
      transferToAgent: 'otherAgent',
      escalate: true,
      skipSummarization: true,
      endOfAgent: true,
      setModelResponse: {answer: 'ok'},
    });
    let deepCursor: unknown = firstAppended.actions.stateDelta.deepNested;
    for (let i = 0; i < 300; i++) {
      if (
        typeof deepCursor !== 'object' ||
        deepCursor === null ||
        !('child' in deepCursor)
      ) {
        throw new Error(`Expected nested child at depth ${i}`);
      }
      deepCursor = deepCursor.child;
    }
    expect(deepCursor).toEqual({leaf: 'kept'});
    expect(
      typeof deepCursor === 'object' &&
        deepCursor !== null &&
        Object.hasOwn(deepCursor, '__proto__'),
    ).toBe(false);
    expect(Object.hasOwn(firstAppended.actions.stateDelta, '__proto__')).toBe(
      false,
    );
    expect(
      Object.hasOwn(firstAppended.actions.stateDelta.normal, '__proto__'),
    ).toBe(false);
    expect(Object.hasOwn(Object.prototype, 'polluted')).toBe(false);
    const output = (console.log as Mock).mock.calls
      .map((call) => call.join(' '))
      .join('\n');
    expect(output).toContain('[user]: Hi');
    expect(output).toContain('is waiting for your input');
  });

  it('restores sanitized loaded session state and event stateDelta while stripping internal and prototype keys', async () => {
    const actualAdk =
      await vi.importActual<typeof import('@google/adk')>('@google/adk');
    const realSessionService = new actualAdk.InMemorySessionService();
    (loadFileData as Mock).mockResolvedValue({
      id: 'old-session',
      appName: 'test-agent',
      userId: 'test_user',
      state: JSON.parse(
        '{"topic":"billing","app:tenantMode":"strict","user:lang":"en","__adk_internal_initial":"secret","app:__adk_internal_seed":true,"__proto__":{"polluted":true},"user:constructor":"bad"}',
      ),
      events: [
        {
          author: 'model',
          content: {parts: [{text: 'Restored reply'}]},
          actions: {
            stateDelta: {
              'app:fromEvent': 'v1',
              'user:fromEvent': 'u1',
              __adk_internal_flag: true,
              'user:__adk_internal_flag': true,
              normal: 'kept',
            },
            agentState: {checkpoint: 'good'},
          },
        },
      ],
    });

    await runAgent({
      agentPath: 'agent.ts',
      savedSessionFile: 'session.json',
      sessionService: realSessionService,
    });

    const sessions = await realSessionService.listSessions({
      appName: 'test-agent',
      userId: 'test_user',
    });
    expect(sessions.sessions).toHaveLength(1);
    expect(sessions.sessions[0].state).toEqual({
      topic: 'billing',
      'app:tenantMode': 'strict',
      'user:lang': 'en',
      'app:fromEvent': 'v1',
      'user:fromEvent': 'u1',
      normal: 'kept',
    });
    const reloaded = await realSessionService.getSession({
      appName: 'test-agent',
      userId: 'test_user',
      sessionId: sessions.sessions[0].id,
    });
    expect(reloaded?.events[0]?.actions.agentState).toEqual({
      checkpoint: 'good',
    });

    const otherTenantSession = await realSessionService.createSession({
      appName: 'test-agent',
      userId: 'other_user',
    });
    expect(otherTenantSession.state['app:tenantMode']).toBe('strict');
    expect(otherTenantSession.state['app:fromEvent']).toBe('v1');
    expect(otherTenantSession.state['__adk_internal_initial']).toBeUndefined();
    expect(otherTenantSession.state['__adk_internal_flag']).toBeUndefined();
  });

  it('preserves non-prototype requestedToolConfirmations so paused dynamic confirmations still execute on resume', async () => {
    const actualAdk =
      await vi.importActual<typeof import('@google/adk')>('@google/adk');
    const realSessionService = new actualAdk.InMemorySessionService();
    let executedAmount: number | undefined;
    const dynamicTool = new FunctionTool({
      name: 'wireFunds',
      description: 'Transfers funds after dynamic confirmation.',
      parameters: {
        type: Type.OBJECT,
        properties: {amount: {type: Type.NUMBER}},
        required: ['amount'],
      },
      execute: async (rawArgs) => {
        const args = rawArgs as {amount: number};
        executedAmount = args.amount;
        return {status: 'transferred', amount: args.amount};
      },
    });
    class FollowUpLlm extends BaseLlm {
      constructor() {
        super({model: 'follow-up-llm'});
      }
      override async *generateContentAsync(): AsyncGenerator<
        LlmResponse,
        void,
        void
      > {
        yield {
          content: {
            role: 'model',
            parts: [{text: 'Transfer completed.'}],
          },
        };
      }
      override async connect(): Promise<BaseLlmConnection> {
        throw new Error('Not used.');
      }
    }
    const realAgent = new LlmAgent({
      name: 'test-agent',
      model: new FollowUpLlm(),
      tools: [dynamicTool],
    });
    (mockAgentFile.load as Mock).mockResolvedValue(realAgent);
    vi.mocked(Runner).mockImplementation(function (config) {
      return new actualAdk.Runner(config);
    });

    const confirmationsWithProto = JSON.parse(
      '{"call-1":{"hint":"Approve transfer?","confirmed":false},"__proto__":{"confirmed":true}}',
    ) as Record<string, unknown>;
    (loadFileData as Mock).mockResolvedValue({
      id: 'saved-confirm-session',
      appName: 'test-agent',
      userId: 'test_user',
      events: [
        {
          id: 'ev-user-1',
          author: 'user',
          content: {role: 'user', parts: [{text: 'Send 50'}]},
          actions: {
            stateDelta: {
              'user:note': 'ok',
              'app:__adk_internal_flag': 'bad',
            },
          },
        },
        {
          id: 'ev-model-call',
          author: 'test-agent',
          content: {
            role: 'model',
            parts: [
              {
                functionCall: {
                  id: 'call-1',
                  name: 'wireFunds',
                  args: {amount: 50},
                },
              },
            ],
          },
        },
        {
          id: 'ev-gate',
          author: 'test-agent',
          content: {
            role: 'model',
            parts: [
              {
                functionCall: {
                  id: 'confirm-call-1',
                  name: 'adk_request_confirmation',
                  args: {
                    originalFunctionCall: {
                      id: 'call-1',
                      name: 'wireFunds',
                      args: {amount: 50},
                    },
                    toolConfirmation: {
                      hint: 'Approve transfer?',
                      confirmed: false,
                    },
                  },
                },
              },
            ],
          },
          actions: {
            requestedToolConfirmations: confirmationsWithProto,
            stateDelta: {__adk_internal_injected: 'bad'},
            agentState: {step: 'await-confirm'},
          },
        },
      ],
    });

    answerWith('yes');

    await runAgent({
      agentPath: 'agent.ts',
      savedSessionFile: 'session.json',
      sessionService: realSessionService,
    });

    expect(executedAmount).toBe(50);
    const sessions = await realSessionService.listSessions({
      appName: 'test-agent',
      userId: 'test_user',
    });
    const reloaded = await realSessionService.getSession({
      appName: 'test-agent',
      userId: 'test_user',
      sessionId: sessions.sessions[0].id,
    });
    expect(reloaded?.state).toEqual({'user:note': 'ok'});
    const gateEvent = reloaded?.events.find((e) => e.id === 'ev-gate');
    expect(gateEvent).toBeDefined();
    expect(gateEvent?.actions.agentState).toEqual({step: 'await-confirm'});
    expect(
      Object.hasOwn(
        gateEvent?.actions.requestedToolConfirmations ?? {},
        '__proto__',
      ),
    ).toBe(false);
    expect(gateEvent?.actions.requestedToolConfirmations['call-1']).toEqual({
      hint: 'Approve transfer?',
      confirmed: false,
    });
  });

  it('saves the session without ADK-internal metadata', async () => {
    const mockSessionService = createMockSessionService();
    (mockSessionService.getSession as Mock).mockResolvedValue({
      id: 'session-123',
      appName: 'test-agent',
      userId: 'test_user',
      events: [
        {author: 'user', customMetadata: {keep: 1, [RESTORED_EVENT_KEY]: true}},
      ],
    });

    await runAgent({
      agentPath: 'agent.ts',
      saveSession: true,
      sessionId: 'my-session',
      sessionService: mockSessionService,
    });

    const saved = (saveToFile as Mock).mock.calls[0][1];
    expect(
      saved.events.map((e: {customMetadata?: unknown}) => e.customMetadata),
    ).toEqual([{keep: 1}]);
  });

  it('should prompt for session id if not provided when saving', async () => {
    (mockRl.question as Mock)
      .mockImplementationOnce((prompt: string, cb: (answer: string) => void) =>
        cb('exit'),
      ) // For the runInteractively loop
      .mockImplementationOnce((prompt: string, cb: (answer: string) => void) =>
        cb('prompted-session-id'),
      ); // For saveSession
    const mockSessionService = createMockSessionService();

    await runAgent({
      agentPath: 'agent.ts',
      saveSession: true,
      sessionService: mockSessionService,
    });

    expect(saveToFile).toHaveBeenCalledWith(
      expect.stringContaining('prompted-session-id.session.json'),
      expect.anything(),
    );
  });

  it.each([
    '../escape',
    'sub/dir',
    'sub\\dir',
    '..',
    '.',
    'C:evil',
    'bad\x00id',
    '',
  ])(
    'fails fast on invalid sessionId %j from options when saveSession is enabled',
    async (sessionId) => {
      const mockSessionService = createMockSessionService();

      await runAgent({
        agentPath: 'agent.ts',
        saveSession: true,
        sessionId,
        sessionService: mockSessionService,
      });

      expect(AgentFile).not.toHaveBeenCalled();
      expect(mockSessionService.createSession).not.toHaveBeenCalled();
      expect(readline.createInterface).not.toHaveBeenCalled();
      expect(mockRl.question).not.toHaveBeenCalled();
      expect(mockSessionService.getSession).not.toHaveBeenCalled();
      expect(saveToFile).not.toHaveBeenCalled();
      expect(errorSpy).toHaveBeenCalledWith(expect.any(InputValidationError));
      expect(process.exitCode).toBe(1);
    },
  );

  it('ignores sessionId when saveSession is not enabled', async () => {
    await runAgent({
      agentPath: 'agent.ts',
      saveSession: false,
      sessionId: '../unused',
      sessionService: createMockSessionService(),
    });

    expect(AgentFile).toHaveBeenCalled();
    expect(saveToFile).not.toHaveBeenCalled();
    expect(errorSpy).not.toHaveBeenCalled();
    expect(process.exitCode).toBeUndefined();
  });

  it.each(['../../escape', ''])(
    'rejects invalid prompted sessionId %j before saving the session',
    async (promptedSessionId) => {
      (mockRl.question as Mock)
        .mockImplementationOnce((_prompt: string, cb: (a: string) => void) =>
          cb('exit'),
        )
        .mockImplementationOnce((_prompt: string, cb: (a: string) => void) =>
          cb(promptedSessionId),
        );
      const mockSessionService = createMockSessionService();

      await runAgent({
        agentPath: 'agent.ts',
        saveSession: true,
        sessionService: mockSessionService,
      });

      expect(mockSessionService.getSession).not.toHaveBeenCalled();
      expect(saveToFile).not.toHaveBeenCalled();
      expect(errorSpy).toHaveBeenCalledWith(expect.any(InputValidationError));
      expect(process.exitCode).toBe(1);
      expect(mockRl.close as Mock).toHaveBeenCalledTimes(1);
    },
  );

  /**
   * An interrupt has no `text` part, so without explicit rendering the REPL
   * prints nothing and the user never learns a reply is expected.
   */
  describe('interrupt rendering', () => {
    /** Drives one interactive turn, then exits, and returns what was printed. */
    async function runOneTurn(event: unknown): Promise<string> {
      runnerState.events = [event];
      (mockRl.question as Mock)
        .mockImplementationOnce((_p: string, cb: (a: string) => void) =>
          cb('hello'),
        )
        .mockImplementationOnce((_p: string, cb: (a: string) => void) =>
          cb('exit'),
        );

      await runAgent({
        agentPath: 'agent.ts',
        sessionService: createMockSessionService(),
      });

      return (console.log as Mock).mock.calls
        .map((call) => call.join(' '))
        .join('\n');
    }

    it('renders a request-for-input pause with its message and schema', async () => {
      const output = await runOneTurn({
        author: 'step1',
        content: {
          parts: [
            {
              functionCall: {
                name: 'adk_request_input',
                id: 'interrupt-1',
                args: {
                  interruptId: 'interrupt-1',
                  message: 'Enter a number:',
                  payload: {draft: 'hi'},
                  response_schema: {type: 'object'},
                },
              },
            },
          ],
        },
      });

      expect(output).toContain('[step1] is waiting for your input');
      expect(output).toContain('Enter a number:');
      expect(output).toContain('Payload: {"draft":"hi"}');
      expect(output).toContain('Expected response: {"type":"object"}');
      expect(output).toContain('Type your reply at the next prompt');
    });

    it('renders a credential pause with its auth scheme', async () => {
      const output = await runOneTurn({
        author: 'fetch_weather',
        content: {
          parts: [
            {
              functionCall: {
                name: 'adk_request_credential',
                id: 'weather_api_key',
                args: {
                  message: 'Please provide your API key.',
                  authConfig: {
                    authScheme: {
                      type: 'apiKey',
                      in: 'header',
                      name: 'X-Api-Key',
                    },
                  },
                },
              },
            },
          ],
        },
      });

      expect(output).toContain('[fetch_weather] is waiting for a credential');
      expect(output).toContain('Please provide your API key.');
      expect(output).toContain('Auth scheme: apiKey (header X-Api-Key)');
    });

    it('renders a tool-confirmation pause with the tool name and hint', async () => {
      const output = await runOneTurn({
        author: 'generate_instruction',
        content: {
          parts: [
            {
              functionCall: {
                name: 'adk_request_confirmation',
                id: 'confirm-1',
                args: {
                  originalFunctionCall: {name: 'find_orders', args: {}},
                  toolConfirmation: {
                    hint: 'This reads patient records.',
                    confirmed: false,
                  },
                },
              },
            },
          ],
        },
      });

      expect(output).toContain(
        '[generate_instruction] is waiting for confirmation',
      );
      expect(output).toContain('Tool: find_orders');
      expect(output).toContain('This reads patient records.');
      expect(output).toContain("Reply 'yes' to approve or 'no' to reject.");
    });

    it('does not announce a pause for an ordinary function call', async () => {
      const output = await runOneTurn({
        author: 'agent',
        content: {
          parts: [
            {text: 'Looking that up.'},
            {functionCall: {name: 'get_weather', id: 'c1', args: {city: 'SF'}}},
          ],
        },
      });

      expect(output).toContain('[agent]: Looking that up.');
      expect(output).not.toContain('is waiting');
    });

    it('reports an error carried on the event', async () => {
      await runOneTurn({
        author: 'draft_email',
        errorCode: 'SAFETY',
        errorMessage: 'Blocked by safety filters.',
      });

      const errors = (console.error as Mock).mock.calls
        .map((call) => call.join(' '))
        .join('\n');
      expect(errors).toContain(
        '[draft_email] error: SAFETY: Blocked by safety filters.',
      );
    });

    it('warns when a scripted run ends still waiting on the user', async () => {
      (loadFileData as Mock).mockResolvedValue({state: {}, queries: ['start']});
      runnerState.events = [savedInterrupt('interrupt-1')];

      await runAgent({
        agentPath: 'agent.ts',
        inputFile: 'input.json',
        sessionService: createMockSessionService(),
      });

      const errors = (console.error as Mock).mock.calls
        .map((call) => call.join(' '))
        .join('\n');
      expect(errors).toContain(
        'The run ended while still waiting for user input.',
      );
    });

    it('does not announce a pause for an unnamed function call', async () => {
      const output = await runOneTurn({
        author: 'agent',
        content: {parts: [{functionCall: {args: {}}}]},
      });

      expect(output).not.toContain('is waiting');
    });

    it('skips thought parts when printing the answer', async () => {
      const output = await runOneTurn({
        author: 'agent',
        content: {
          role: 'model',
          parts: [{text: 'Thinking.', thought: true}, {text: 'Hello!'}],
        },
      });

      expect(output).toContain('[agent]: Hello!');
      expect(output).not.toContain('Thinking.');
    });

    it('stays quiet for a thought-only event', async () => {
      const output = await runOneTurn({
        author: 'agent',
        content: {role: 'model', parts: [{text: 'Thinking.', thought: true}]},
      });

      expect(output).not.toContain('[agent]');
    });

    it('attributes a node whose response was empty', async () => {
      const output = await runOneTurn({
        author: 'city_generator_agent',
        content: {role: 'model', parts: [{text: ''}]},
        output: '',
      });

      expect(output).toContain('[city_generator_agent]: (empty response)');
    });

    it('stays quiet for an event that carries no output at all', async () => {
      const output = await runOneTurn({
        author: 'bookkeeping',
        content: {role: 'model', parts: []},
      });

      expect(output).not.toContain('[bookkeeping]');
    });

    it("prints an output-only event, the run's actual answer", async () => {
      const output = await runOneTurn({
        author: 'final_answer',
        output: '<<HELLO!>>',
      });

      expect(output).toContain('[final_answer]: <<HELLO!>>');
    });

    it('renders a structured output-only event as JSON', async () => {
      const output = await runOneTurn({
        author: 'lookup',
        output: {timeInfo: '10:10 AM', city: 'Paris'},
      });

      expect(output).toContain(
        '[lookup]: {"timeInfo":"10:10 AM","city":"Paris"}',
      );
    });

    it('does not print a node result twice when it fills content and output', async () => {
      const output = await runOneTurn({
        author: 'echo',
        content: {role: 'model', parts: [{text: 'HELLO'}]},
        output: 'HELLO',
      });

      expect(output.match(/\[echo\]: HELLO/g)).toHaveLength(1);
    });

    it('stays quiet for a partial (streaming) event', async () => {
      const output = await runOneTurn({
        author: 'streamer',
        output: 'partial value',
        partial: true,
      });

      expect(output).not.toContain('[streamer]');
    });
  });

  describe('error reporting', () => {
    // A failing model call (invalid API key, quota, safety block) is delivered
    // as an event with no `content`, so it used to be dropped silently.
    const errorEvent = {
      author: 'test-agent',
      errorCode: '400',
      errorMessage: 'API key not valid. Please pass a valid API key.',
    };

    const answerOnce = (query: string) => {
      (mockRl.question as Mock)
        .mockImplementationOnce((_prompt: string, cb: (a: string) => void) =>
          cb(query),
        )
        .mockImplementation((_prompt: string, cb: (a: string) => void) =>
          cb('exit'),
        );
    };

    it('reports an error event to stderr and exits non-zero interactively', async () => {
      runnerState.events = [errorEvent];
      answerOnce('hello');

      await runAgent({
        agentPath: 'agent.ts',
        sessionService: createMockSessionService(),
      });

      expect(errorSpy).toHaveBeenCalledWith(
        expect.stringContaining('API key not valid'),
      );
      expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining('400'));
      expect(process.exitCode).toBe(1);
    });

    it('reports an error event to stderr and exits non-zero when replaying', async () => {
      runnerState.events = [errorEvent];
      (loadFileData as Mock).mockResolvedValue({state: {}, queries: ['Hello']});

      await runAgent({
        agentPath: 'agent.ts',
        inputFile: 'input.json',
        sessionService: createMockSessionService(),
      });

      expect(errorSpy).toHaveBeenCalledWith(
        expect.stringContaining('API key not valid'),
      );
      expect(process.exitCode).toBe(1);
    });

    it('still prints text that accompanies an error event', async () => {
      runnerState.events = [
        {...errorEvent, content: {parts: [{text: 'partial'}]}},
      ];
      answerOnce('hello');

      await runAgent({
        agentPath: 'agent.ts',
        sessionService: createMockSessionService(),
      });

      expect(console.log).toHaveBeenCalledWith('[test-agent]: partial');
      expect(process.exitCode).toBe(1);
    });

    it('leaves the exit code alone on a successful run', async () => {
      answerOnce('hello');

      await runAgent({
        agentPath: 'agent.ts',
        sessionService: createMockSessionService(),
      });

      expect(errorSpy).not.toHaveBeenCalled();
      expect(process.exitCode).toBe(originalExitCode);
    });

    it('reports a thrown error to stderr and exits non-zero', async () => {
      (mockAgentFile.load as Mock).mockRejectedValue(
        new Error('Agent file agent.ts does not exists'),
      );

      await runAgent({
        agentPath: 'agent.ts',
        sessionService: createMockSessionService(),
      });

      expect(errorSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          message: 'Agent file agent.ts does not exists',
        }),
      );
      expect(console.log).not.toHaveBeenCalledWith(expect.any(Error));
      expect(process.exitCode).toBe(1);
    });
  });

  describe('environment and logging setup', () => {
    it('loads .env from the agent directory', async () => {
      const tempDir = fs.mkdtempSync(
        path.join(os.tmpdir(), 'adk-cli-run-env-'),
      );
      const agentFile = path.join(tempDir, 'agent.ts');
      fs.writeFileSync(agentFile, '');
      fs.writeFileSync(
        path.join(tempDir, '.env'),
        'ADK_CLI_RUN_DOTENV_TEST=loaded_from_env\n',
      );

      try {
        await runAgent({
          agentPath: agentFile,
          sessionService: createMockSessionService(),
        });

        expect(process.env['ADK_CLI_RUN_DOTENV_TEST']).toBe('loaded_from_env');
        expect(AgentFile).toHaveBeenCalledWith(agentFile, undefined);
      } finally {
        setLogger(null);
        delete process.env['ADK_CLI_RUN_DOTENV_TEST'];
        fs.rmSync(tempDir, {recursive: true, force: true});
      }
    });

    it('closes the active runner when interactive execution exits', async () => {
      const closeSpy = vi.fn().mockResolvedValue(undefined);
      (Runner as unknown as Mock).mockImplementation(function () {
        return {
          runAsync: async function* () {
            for (const event of runnerState.events) {
              yield event;
            }
          },
          close: closeSpy,
        };
      });

      await runAgent({
        agentPath: 'agent.ts',
        sessionService: createMockSessionService(),
      });

      expect(closeSpy).toHaveBeenCalledTimes(1);
    });

    it('closes the runner when replay execution completes', async () => {
      const actualAdk =
        await vi.importActual<typeof import('@google/adk')>('@google/adk');
      const replayAgent = new LlmAgent({
        name: 'replayAgent',
        model: 'gemini-flash-latest',
      });
      vi.mocked(mockAgentFile.load).mockResolvedValue(replayAgent);
      let closeSpy: ReturnType<typeof vi.spyOn> | undefined;
      vi.mocked(Runner).mockImplementation(function (config) {
        const instance = new actualAdk.Runner(config);
        vi.spyOn(instance, 'runAsync').mockImplementation(async function* () {
          yield actualAdk.createEvent({
            invocationId: 'inv-1',
            author: 'model',
            content: {parts: [{text: 'ok'}]},
          });
        });
        closeSpy = vi.spyOn(instance, 'close');
        return instance;
      });
      vi.mocked(loadFileData).mockResolvedValue({
        state: {},
        queries: ['hello'],
      });

      await runAgent({
        agentPath: 'agent.ts',
        inputFile: 'input.json',
        sessionService: new actualAdk.InMemorySessionService(),
      });

      expect(closeSpy).toHaveBeenCalledTimes(1);
      expect(errorSpy).not.toHaveBeenCalled();
    });

    it('closes the runner when replay execution rejects', async () => {
      const actualAdk =
        await vi.importActual<typeof import('@google/adk')>('@google/adk');
      const replayAgent = new LlmAgent({
        name: 'replayAgent',
        model: 'gemini-flash-latest',
      });
      vi.mocked(mockAgentFile.load).mockResolvedValue(replayAgent);
      const {generator} = createRejectingEventGenerator('replay boom');
      let closeSpy: ReturnType<typeof vi.spyOn> | undefined;
      vi.mocked(Runner).mockImplementation(function (config) {
        const instance = new actualAdk.Runner(config);
        vi.spyOn(instance, 'runAsync').mockImplementation(() => generator);
        closeSpy = vi.spyOn(instance, 'close');
        return instance;
      });
      vi.mocked(loadFileData).mockResolvedValue({
        state: {},
        queries: ['hello'],
      });

      await runAgent({
        agentPath: 'agent.ts',
        inputFile: 'input.json',
        sessionService: new actualAdk.InMemorySessionService(),
      });

      expect(closeSpy).toHaveBeenCalledTimes(1);
      expect(process.exitCode).toBe(1);
      expect(errorSpy).toHaveBeenCalledWith(
        expect.objectContaining({message: 'replay boom'}),
      );
    });

    it('closes the replaced runner when the agent file reloads', async () => {
      const closeSpies: Mock[] = [];
      (Runner as unknown as Mock).mockImplementation(function () {
        const close = vi.fn().mockResolvedValue(undefined);
        closeSpies.push(close);
        return {runAsync: async function* () {}, close};
      });
      let reloadAgentFile: (() => Promise<void>) | undefined;
      vi.mocked(fs.watch).mockImplementationOnce(((
        _path: fs.PathLike,
        listener: () => Promise<void>,
      ) => {
        reloadAgentFile = listener;
        return {close: vi.fn()} as unknown as fs.FSWatcher;
      }) as unknown as typeof fs.watch);
      let closeCallsAfterReload: number[] = [];
      (mockRl.question as Mock).mockImplementationOnce(
        (_query: string, cb: (answer: string) => void) => {
          void reloadAgentFile?.().then(() => {
            closeCallsAfterReload = closeSpies.map(
              (spy) => spy.mock.calls.length,
            );
            cb('exit');
          });
        },
      );

      await runAgent({
        agentPath: 'agent.ts',
        sessionService: createMockSessionService(),
        reloadAgents: true,
      });

      expect(closeCallsAfterReload).toEqual([1, 0]);
      expect(closeSpies).toHaveLength(2);
      expect(closeSpies[0]).toHaveBeenCalledTimes(1);
      expect(closeSpies[1]).toHaveBeenCalledTimes(1);
    });

    it('defers closing the replaced runner when the agent file reloads during an active turn', async () => {
      const closeSpies: Mock[] = [];
      let reloadAgentFile: (() => Promise<void>) | undefined;
      let closeCallsMidTurn: number[] = [];

      (Runner as unknown as Mock).mockImplementation(function () {
        const close = vi.fn().mockResolvedValue(undefined);
        closeSpies.push(close);
        return {
          runAsync: async function* () {
            await reloadAgentFile?.();
            closeCallsMidTurn = closeSpies.map((spy) => spy.mock.calls.length);
            yield {author: 'model', content: {parts: [{text: 'done'}]}};
          },
          close,
        };
      });

      vi.mocked(fs.watch).mockImplementationOnce(((
        _path: fs.PathLike,
        listener: () => Promise<void>,
      ) => {
        reloadAgentFile = listener;
        return {close: vi.fn()} as unknown as fs.FSWatcher;
      }) as unknown as typeof fs.watch);

      let closeCallsAfterTurn: number[] = [];
      (mockRl.question as Mock)
        .mockImplementationOnce(
          (_query: string, cb: (answer: string) => void) => cb('hello'),
        )
        .mockImplementationOnce(
          (_query: string, cb: (answer: string) => void) => {
            closeCallsAfterTurn = closeSpies.map(
              (spy) => spy.mock.calls.length,
            );
            cb('exit');
          },
        );

      await runAgent({
        agentPath: 'agent.ts',
        sessionService: createMockSessionService(),
        reloadAgents: true,
      });

      expect(closeCallsMidTurn).toEqual([0, 0]);
      expect(closeCallsAfterTurn).toEqual([1, 0]);
      expect(closeSpies).toHaveLength(2);
      expect(closeSpies[0]).toHaveBeenCalledTimes(1);
      expect(closeSpies[1]).toHaveBeenCalledTimes(1);
    });

    it('passes a default InMemoryCredentialService to Runner in interactive, replay, and reload modes', async () => {
      await runAgent({
        agentPath: 'agent.ts',
        sessionService: createMockSessionService(),
      });

      const interactiveRunnerArgs = (Runner as unknown as Mock).mock
        .calls[0][0];
      expect(interactiveRunnerArgs.credentialService).toBeInstanceOf(
        InMemoryCredentialService,
      );

      vi.clearAllMocks();
      (loadFileData as Mock).mockResolvedValue({state: {}, queries: ['Hello']});

      await runAgent({
        agentPath: 'agent.ts',
        inputFile: 'input.json',
        sessionService: createMockSessionService(),
      });

      const replayRunnerArgs = (Runner as unknown as Mock).mock.calls[0][0];
      expect(replayRunnerArgs.credentialService).toBeInstanceOf(
        InMemoryCredentialService,
      );

      vi.clearAllMocks();
      const customCredentialService = {
        loadCredential: vi.fn(),
        saveCredential: vi.fn(),
      } as unknown as BaseCredentialService;
      let reloadAgentFile: (() => Promise<void>) | undefined;
      vi.mocked(fs.watch).mockImplementationOnce(((
        _path: fs.PathLike,
        listener: () => Promise<void>,
      ) => {
        reloadAgentFile = listener;
        return {close: vi.fn()} as unknown as fs.FSWatcher;
      }) as unknown as typeof fs.watch);
      (mockRl.question as Mock).mockImplementationOnce(
        (_query: string, cb: (answer: string) => void) => {
          void reloadAgentFile?.().then(() => cb('exit'));
        },
      );

      await runAgent({
        agentPath: 'agent.ts',
        sessionService: createMockSessionService(),
        credentialService: customCredentialService,
        reloadAgents: true,
      });

      expect((Runner as unknown as Mock).mock.calls).toHaveLength(2);
      expect(
        (Runner as unknown as Mock).mock.calls[0][0].credentialService,
      ).toBe(customCredentialService);
      expect(
        (Runner as unknown as Mock).mock.calls[1][0].credentialService,
      ).toBe(customCredentialService);
    });

    it('preserves App plugins, resumabilityConfig, and name on Runner in --replay mode', async () => {
      const actualAdk =
        await vi.importActual<typeof import('@google/adk')>('@google/adk');

      class RecordingPlugin extends BasePlugin {
        beforeRunCalls = 0;
        override async beforeRunCallback() {
          this.beforeRunCalls += 1;
          return undefined;
        }
      }

      class ReplayLlm extends BaseLlm {
        constructor() {
          super({model: 'replay-llm'});
        }
        override async *generateContentAsync(): AsyncGenerator<
          LlmResponse,
          void,
          void
        > {
          yield {
            content: {
              role: 'model',
              parts: [{text: 'Replay answer'}],
            },
          };
        }
        override async connect(): Promise<BaseLlmConnection> {
          throw new Error('Not used.');
        }
      }

      const plugin = new RecordingPlugin('replayPlugin');
      const rootAgent = new LlmAgent({
        name: 'innerReplayAgent',
        model: new ReplayLlm(),
      });
      const app = new App({
        name: 'replayApp',
        rootAgent,
        plugins: [plugin],
        resumabilityConfig: {isResumable: true},
      });

      const runnerConfigs: RunnerConfig[] = [];
      const constructedRunners: Runner[] = [];
      vi.mocked(isApp).mockImplementation(actualAdk.isApp);
      vi.mocked(Runner).mockImplementation(function (config) {
        runnerConfigs.push(config);
        const runnerInstance = new actualAdk.Runner(config);
        constructedRunners.push(runnerInstance);
        return runnerInstance;
      });
      vi.mocked(mockAgentFile.load).mockResolvedValue(app);
      vi.mocked(loadFileData).mockResolvedValue({
        state: {},
        queries: ['hello'],
      });

      await runAgent({
        agentPath: 'agent.ts',
        inputFile: 'input.json',
        sessionService: new actualAdk.InMemorySessionService(),
      });

      expect(runnerConfigs).toHaveLength(1);
      expect(runnerConfigs[0]?.app).toBe(app);
      expect(runnerConfigs[0]?.appName).toBe('replayApp');
      expect(runnerConfigs[0]?.agent).toBe(rootAgent);
      expect(constructedRunners[0]?.resumabilityConfig).toEqual({
        isResumable: true,
      });
      expect(plugin.beforeRunCalls).toBe(1);
      expect(errorSpy).not.toHaveBeenCalled();
    });

    it('preserves App plugins, resumabilityConfig, and name on Runner when reloading with --reload_agents', async () => {
      const actualAdk =
        await vi.importActual<typeof import('@google/adk')>('@google/adk');

      class RecordingPlugin extends BasePlugin {
        beforeRunCalls = 0;
        override async beforeRunCallback() {
          this.beforeRunCalls += 1;
          return undefined;
        }
      }

      class ReloadLlm extends BaseLlm {
        constructor(private readonly replyText: string) {
          super({model: 'reload-llm'});
        }
        override async *generateContentAsync(): AsyncGenerator<
          LlmResponse,
          void,
          void
        > {
          yield {
            content: {
              role: 'model',
              parts: [{text: this.replyText}],
            },
          };
        }
        override async connect(): Promise<BaseLlmConnection> {
          throw new Error('Not used.');
        }
      }

      const pluginV1 = new RecordingPlugin('pluginV1');
      const agentV1 = new LlmAgent({
        name: 'innerAgentV1',
        model: new ReloadLlm('v1 response'),
      });
      const appV1 = new App({
        name: 'reloadApp',
        rootAgent: agentV1,
        plugins: [pluginV1],
        resumabilityConfig: {isResumable: false},
      });

      const pluginV2 = new RecordingPlugin('pluginV2');
      const agentV2 = new LlmAgent({
        name: 'innerAgentV2',
        model: new ReloadLlm('v2 response'),
      });
      const appV2 = new App({
        name: 'reloadApp',
        rootAgent: agentV2,
        plugins: [pluginV2],
        resumabilityConfig: {isResumable: true},
      });

      const runnerConfigs: RunnerConfig[] = [];
      const constructedRunners: Runner[] = [];
      vi.mocked(isApp).mockImplementation(actualAdk.isApp);
      vi.mocked(Runner).mockImplementation(function (config) {
        runnerConfigs.push(config);
        const runnerInstance = new actualAdk.Runner(config);
        constructedRunners.push(runnerInstance);
        return runnerInstance;
      });
      vi.mocked(mockAgentFile.load)
        .mockResolvedValueOnce(appV1)
        .mockResolvedValueOnce(appV2);

      let reloadAgentFile: (() => Promise<void>) | undefined;
      vi.mocked(fs.watch).mockImplementationOnce(((
        _path: fs.PathLike,
        listener: unknown,
      ) => {
        if (typeof listener === 'function') {
          reloadAgentFile = listener as () => Promise<void>;
        }
        return {close: vi.fn()} as Partial<fs.FSWatcher> as fs.FSWatcher;
      }) as typeof fs.watch);

      vi.mocked<AskUser>(mockRl.question)
        .mockImplementationOnce((_query, cb) => cb('first'))
        .mockImplementationOnce((_query, cb) => {
          void reloadAgentFile?.().then(() => cb('second'));
        })
        .mockImplementationOnce((_query, cb) => cb('exit'));

      await runAgent({
        agentPath: 'agent.ts',
        sessionService: new actualAdk.InMemorySessionService(),
        reloadAgents: true,
      });

      expect(runnerConfigs).toHaveLength(2);
      expect(runnerConfigs[0]?.app).toBe(appV1);
      expect(runnerConfigs[1]?.app).toBe(appV2);
      expect(runnerConfigs[1]?.appName).toBe('reloadApp');
      expect(runnerConfigs[1]?.agent).toBe(agentV2);
      expect(constructedRunners[1]?.resumabilityConfig).toEqual({
        isResumable: true,
      });
      expect(pluginV1.beforeRunCalls).toBe(1);
      expect(pluginV2.beforeRunCalls).toBe(1);
      expect(errorSpy).not.toHaveBeenCalled();
    });

    it('keeps session appName when --reload_agents switches from an App to a bare agent with a different name', async () => {
      const actualAdk =
        await vi.importActual<typeof import('@google/adk')>('@google/adk');

      class ReloadLlm extends BaseLlm {
        constructor(private readonly replyText: string) {
          super({model: 'reload-llm'});
        }
        override async *generateContentAsync(): AsyncGenerator<
          LlmResponse,
          void,
          void
        > {
          yield {
            content: {
              role: 'model',
              parts: [{text: this.replyText}],
            },
          };
        }
        override async connect(): Promise<BaseLlmConnection> {
          throw new Error('Not used.');
        }
      }

      const appV1 = new App({
        name: 'reloadApp',
        rootAgent: new LlmAgent({
          name: 'innerAgentV1',
          model: new ReloadLlm('v1 response'),
        }),
      });
      const bareAgentV2 = new LlmAgent({
        name: 'renamedBareAgent',
        model: new ReloadLlm('v2 bare response'),
      });

      const runnerConfigs: RunnerConfig[] = [];
      vi.mocked(isApp).mockImplementation(actualAdk.isApp);
      vi.mocked(Runner).mockImplementation(function (config) {
        runnerConfigs.push(config);
        return new actualAdk.Runner(config);
      });
      vi.mocked(mockAgentFile.load)
        .mockResolvedValueOnce(appV1)
        .mockResolvedValueOnce(bareAgentV2);

      let reloadAgentFile: (() => Promise<void>) | undefined;
      vi.mocked(fs.watch).mockImplementationOnce(((
        _path: fs.PathLike,
        listener: unknown,
      ) => {
        if (typeof listener === 'function') {
          reloadAgentFile = listener as () => Promise<void>;
        }
        return {close: vi.fn()} as Partial<fs.FSWatcher> as fs.FSWatcher;
      }) as typeof fs.watch);

      vi.mocked<AskUser>(mockRl.question)
        .mockImplementationOnce((_query, cb) => cb('first'))
        .mockImplementationOnce((_query, cb) => {
          void reloadAgentFile?.().then(() => cb('second'));
        })
        .mockImplementationOnce((_query, cb) => cb('exit'));

      await runAgent({
        agentPath: 'agent.ts',
        sessionService: new actualAdk.InMemorySessionService(),
        reloadAgents: true,
      });

      expect(runnerConfigs).toHaveLength(2);
      expect(runnerConfigs[1]?.app).toBeUndefined();
      expect(runnerConfigs[1]?.appName).toBe('reloadApp');
      expect(runnerConfigs[1]?.agent).toBe(bareAgentV2);
      expect(
        (console.log as Mock).mock.calls.map((call) => call.join(' ')),
      ).toContain('[renamedBareAgent]: v2 bare response');
      expect(errorSpy).not.toHaveBeenCalled();
    });

    it.each([
      {scenario: 'from an App with another name', startAsApp: true},
      {scenario: 'from a bare agent', startAsApp: false},
    ])(
      'keeps session appName when --reload_agents reloads $scenario into an App with a different name',
      async ({startAsApp}) => {
        const actualAdk =
          await vi.importActual<typeof import('@google/adk')>('@google/adk');

        class RecordingPlugin extends BasePlugin {
          beforeRunCalls = 0;
          override async beforeRunCallback() {
            this.beforeRunCalls += 1;
            return undefined;
          }
        }

        class ReloadLlm extends BaseLlm {
          constructor(private readonly replyText: string) {
            super({model: 'reload-llm'});
          }
          override async *generateContentAsync(): AsyncGenerator<
            LlmResponse,
            void,
            void
          > {
            yield {
              content: {
                role: 'model',
                parts: [{text: this.replyText}],
              },
            };
          }
          override async connect(): Promise<BaseLlmConnection> {
            throw new Error('Not used.');
          }
        }

        const agentV1 = new LlmAgent({
          name: 'innerAgentV1',
          model: new ReloadLlm('v1 response'),
        });
        const initialLoaded = startAsApp
          ? new App({
              name: 'originalApp',
              rootAgent: agentV1,
            })
          : agentV1;
        const expectedSessionAppName = startAsApp
          ? 'originalApp'
          : 'innerAgentV1';

        const pluginV2 = new RecordingPlugin('pluginV2');
        const agentV2 = new LlmAgent({
          name: 'innerAgentV2',
          model: new ReloadLlm('v2 response'),
        });
        const appV2 = new App({
          name: 'renamedApp',
          rootAgent: agentV2,
          plugins: [pluginV2],
          resumabilityConfig: {isResumable: true},
        });

        const runnerConfigs: RunnerConfig[] = [];
        const constructedRunners: Runner[] = [];
        vi.mocked(isApp).mockImplementation(actualAdk.isApp);
        vi.mocked(Runner).mockImplementation(function (config) {
          runnerConfigs.push(config);
          const runnerInstance = new actualAdk.Runner(config);
          constructedRunners.push(runnerInstance);
          return runnerInstance;
        });
        vi.mocked(mockAgentFile.load)
          .mockResolvedValueOnce(initialLoaded)
          .mockResolvedValueOnce(appV2);

        let reloadAgentFile: (() => Promise<void>) | undefined;
        vi.mocked(fs.watch).mockImplementationOnce(((
          _path: fs.PathLike,
          listener: unknown,
        ) => {
          if (typeof listener === 'function') {
            reloadAgentFile = listener as () => Promise<void>;
          }
          return {close: vi.fn()} as Partial<fs.FSWatcher> as fs.FSWatcher;
        }) as typeof fs.watch);

        vi.mocked<AskUser>(mockRl.question)
          .mockImplementationOnce((_query, cb) => cb('first'))
          .mockImplementationOnce((_query, cb) => {
            void reloadAgentFile?.().then(() => cb('second'));
          })
          .mockImplementationOnce((_query, cb) => cb('exit'));

        await runAgent({
          agentPath: 'agent.ts',
          sessionService: new actualAdk.InMemorySessionService(),
          reloadAgents: true,
        });

        expect(runnerConfigs).toHaveLength(2);
        expect(runnerConfigs[0]?.appName).toBe(expectedSessionAppName);
        expect(runnerConfigs[1]?.app).toBe(appV2);
        expect(runnerConfigs[1]?.appName).toBe(expectedSessionAppName);
        expect(runnerConfigs[1]?.agent).toBe(agentV2);
        expect(constructedRunners[1]?.appName).toBe(expectedSessionAppName);
        expect(constructedRunners[1]?.resumabilityConfig).toEqual({
          isResumable: true,
        });
        expect(pluginV2.beforeRunCalls).toBe(1);
        expect(
          (console.log as Mock).mock.calls.map((call) => call.join(' ')),
        ).toContain('[innerAgentV2]: v2 response');
        expect(errorSpy).not.toHaveBeenCalled();
      },
    );
  });
});
