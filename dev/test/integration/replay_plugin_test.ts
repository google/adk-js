/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  AgentTool,
  BaseLlm,
  type BaseLlmConnection,
  BasePlugin,
  BaseTool,
  Context,
  createEventActions,
  createSession,
  EventActions,
  EXIT_LOOP,
  FunctionTool,
  InMemoryRunner,
  InvocationContext,
  LlmAgent,
  type LlmRequest,
  type LlmResponse,
  PluginManager,
  type RunAsyncToolRequest,
  StreamingMode,
} from '@google/adk';
import {FinishReason, Type} from '@google/genai';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';
import {RecordingsPlugin} from '../../src/integration/recordings_plugin.js';
import {
  isPlainObject,
  parseRecordingsYaml,
  serializeRecordingsToYaml,
} from '../../src/integration/recordings_yaml.js';
import {
  isReplayConfigError,
  isReplayPlugin,
  isReplayVerificationError,
  ReplayConfigError,
  ReplayPlugin,
  ReplayVerificationError,
} from '../../src/integration/replay_plugin.js';
import type {Recording, Recordings} from '../../src/integration/test_types.js';

const AGENT_NAME = 'refiner_agent';

const TRANSFER_TO_AGENT = new FunctionTool({
  name: 'transfer_to_agent',
  description: 'Transfers to another agent.',
  execute: async () => ({}),
});

const GREET = new FunctionTool({
  name: 'greet',
  description: 'Greets the user.',
  execute: async () => ({}),
});

function toolRecording(
  name: string,
  response: Record<string, unknown>,
): Recording {
  return {
    userMessageIndex: 0,
    agentName: AGENT_NAME,
    toolRecording: {toolCall: {name}, toolResponse: {response}},
  };
}

describe('ReplayPlugin', () => {
  let actions: EventActions;
  let toolContext: Context;

  beforeEach(() => {
    actions = createEventActions();
    toolContext = {
      actions,
      invocationContext: {agent: {name: AGENT_NAME}},
    } as unknown as Context;
  });

  it('replays the recorded response and escalates for exit_loop', async () => {
    const plugin = new ReplayPlugin(
      [toolRecording('exit_loop', {result: null})],
      {
        userMessageIndex: 0,
      },
    );

    const response = await plugin.beforeToolCallback({
      tool: EXIT_LOOP,
      toolArgs: {},
      toolContext,
    });

    expect(response).toEqual({result: null});
    expect(actions.escalate).toBe(true);
    expect(actions.skipSummarization).toBe(true);
  });

  it('replays transfer_to_agent by setting transferToAgent', async () => {
    const plugin = new ReplayPlugin(
      [toolRecording('transfer_to_agent', {result: null})],
      {userMessageIndex: 0},
    );

    await plugin.beforeToolCallback({
      tool: TRANSFER_TO_AGENT,
      toolArgs: {agentName: 'writer_agent'},
      toolContext,
    });

    expect(actions.transferToAgent).toBe('writer_agent');
    expect(actions.escalate).toBeUndefined();
  });

  it('replays a plain tool without touching the actions', async () => {
    const plugin = new ReplayPlugin(
      [toolRecording('greet', {greeting: 'hi'})],
      {
        userMessageIndex: 0,
      },
    );

    const response = await plugin.beforeToolCallback({
      tool: GREET,
      toolArgs: {},
      toolContext,
    });

    expect(response).toEqual({greeting: 'hi'});
    expect(actions).toEqual(createEventActions());
  });

  it('throws when no recording matches the tool call', async () => {
    const plugin = new ReplayPlugin([], {userMessageIndex: 0});

    await expect(
      plugin.beforeToolCallback({tool: GREET, toolArgs: {}, toolContext}),
    ).rejects.toThrow(
      `No tool recording found for agent ${AGENT_NAME}, tool greet at turn 0`,
    );
  });

  it('consumes each recording only once', async () => {
    const plugin = new ReplayPlugin(
      [toolRecording('greet', {greeting: 'hi'})],
      {
        userMessageIndex: 0,
      },
    );
    const call = () =>
      plugin.beforeToolCallback({tool: GREET, toolArgs: {}, toolContext});

    await call();

    await expect(call()).rejects.toThrow(
      `No tool recording found for agent ${AGENT_NAME}, tool greet at turn 0`,
    );
  });

  it('throws when a legacy tool recording has no toolResponse', async () => {
    const plugin = new ReplayPlugin(
      [
        {
          userMessageIndex: 0,
          agentName: AGENT_NAME,
          toolRecording: {toolCall: {name: 'greet'}},
        },
      ],
      {userMessageIndex: 0},
    );

    await expect(
      plugin.beforeToolCallback({tool: GREET, toolArgs: {}, toolContext}),
    ).rejects.toThrow(
      `Tool recording for agent '${AGENT_NAME}' has no toolResponse.`,
    );
  });
});

const NON_STREAMING_RECORDINGS_FILE = 'generated-recordings.yaml';
const STREAMING_RECORDINGS_FILE = 'generated-recordings-sse.yaml';

class SpyTool extends BaseTool {
  readonly liveCalls: Array<Record<string, unknown>> = [];

  constructor(
    name = 'rollDie',
    private readonly liveResult: Record<string, unknown> = {result: 'live'},
    private readonly onRun?: (toolContext: Context) => void,
  ) {
    super({name, description: 'Test spy tool.'});
  }

  override async runAsync({
    args,
    toolContext,
  }: RunAsyncToolRequest): Promise<unknown> {
    this.liveCalls.push(args);
    this.onRun?.(toolContext);
    return this.liveResult;
  }
}

class ScriptedReplayTestLlm extends BaseLlm {
  private callIndex = 0;

  constructor(private readonly responses: LlmResponse[]) {
    super({model: 'scripted-replay-test-model'});
  }

  override async *generateContentAsync(
    _llmRequest: LlmRequest,
  ): AsyncGenerator<LlmResponse, void, void> {
    const response = this.responses[this.callIndex++];
    if (!response) {
      throw new Error('ScriptedReplayTestLlm ran out of responses.');
    }
    yield response;
  }

  override async connect(): Promise<BaseLlmConnection> {
    throw new Error('connect is not used in this test.');
  }
}

class FailingLlm extends BaseLlm {
  callCount = 0;

  constructor(model = 'scripted-replay-test-model') {
    super({model});
  }

  override async *generateContentAsync(
    _llmRequest: LlmRequest,
  ): AsyncGenerator<LlmResponse, void, void> {
    this.callCount += 1;
    yield {errorCode: 'UNEXPECTED_CALL', errorMessage: 'Should be replayed.'};
    throw new Error('Live LLM should not be called during replay.');
  }

  override async connect(): Promise<BaseLlmConnection> {
    throw new Error('connect is not used in this test.');
  }
}

function buildToolRecording(
  options: {
    agentName?: string;
    userMessageIndex?: number;
    toolName?: string;
    args?: Record<string, unknown>;
    omitArgs?: boolean;
    response?: Record<string, unknown>;
    callId?: string;
  } = {},
): Recording {
  const callId = options.callId ?? 'fc-1';
  const toolName = options.toolName ?? 'rollDie';
  return {
    userMessageIndex: options.userMessageIndex ?? 0,
    agentName: options.agentName ?? 'agentA',
    toolRecording: {
      toolCall: {
        id: callId,
        name: toolName,
        ...(options.omitArgs ? {} : {args: options.args ?? {sides: 6}}),
      },
      toolResponse: {
        id: callId,
        name: toolName,
        response: options.response ?? {result: 4},
      },
    },
  };
}

function buildLlmRecording(
  options: {
    agentName?: string;
    userMessageIndex?: number;
    llmRequest?: LlmRequest;
    llmResponses?: LlmResponse[];
    llmResponse?: LlmResponse;
  } = {},
): Recording {
  return {
    userMessageIndex: options.userMessageIndex ?? 0,
    agentName: options.agentName ?? 'agentA',
    llmRecording: {
      llmRequest: options.llmRequest ?? {
        model: 'gemini-flash-latest',
        contents: [{role: 'user', parts: [{text: 'hello'}]}],
        liveConnectConfig: {},
        toolsDict: {},
      },
      ...(options.llmResponses !== undefined
        ? {llmResponses: options.llmResponses}
        : options.llmResponse !== undefined
          ? {llmResponse: options.llmResponse}
          : {
              llmResponses: [
                {content: {role: 'model', parts: [{text: 'recorded reply'}]}},
              ],
            }),
    },
  };
}

async function writeYamlRecordings(
  caseDir: string,
  recordings: Recording[],
  fileName = NON_STREAMING_RECORDINGS_FILE,
): Promise<void> {
  const payload: Recordings = {recordings};
  await fs.writeFile(
    path.join(caseDir, fileName),
    serializeRecordingsToYaml(payload),
    'utf-8',
  );
}

function createReplayInvocation(
  options: {
    caseDir?: string;
    userMessageIndex?: number;
    streamingMode?: string;
    agentNames?: string[];
    invocationId?: string;
  } = {},
): {
  invocationContext: InvocationContext;
  contexts: Record<string, Context>;
} {
  const agentNames = options.agentNames ?? ['agentA'];
  const state: Record<string, unknown> = {};
  if (options.caseDir !== undefined) {
    const config: Record<string, unknown> = {
      dir: options.caseDir,
      user_message_index: options.userMessageIndex ?? 0,
    };
    if (options.streamingMode !== undefined) {
      config['streaming_mode'] = options.streamingMode;
    }
    state['_adk_replay_config'] = config;
  }

  const session = createSession({
    id: 'sess-replay',
    appName: 'replayApp',
    userId: 'user-1',
    state,
  });
  const primaryAgent = new LlmAgent({
    name: agentNames[0],
    model: 'gemini-flash-latest',
  });
  const invocationContext = new InvocationContext({
    invocationId: options.invocationId ?? 'inv-replay-1',
    agent: primaryAgent,
    session,
    pluginManager: new PluginManager(),
  });

  const contexts: Record<string, Context> = {
    [agentNames[0]]: new Context({invocationContext}),
  };
  for (const name of agentNames.slice(1)) {
    const clonedInvocation = invocationContext.clone({
      agent: new LlmAgent({name, model: 'gemini-flash-latest'}),
    });
    contexts[name] = new Context({invocationContext: clonedInvocation});
  }

  return {invocationContext, contexts};
}

describe('ReplayPlugin config-driven lifecycle and verification', () => {
  const tempDirs: string[] = [];

  async function makeTempDir(): Promise<string> {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'adk-rep-plugin-'));
    tempDirs.push(dir);
    return dir;
  }

  afterEach(async () => {
    await Promise.all(
      tempDirs
        .splice(0)
        .map((dir) => fs.rm(dir, {recursive: true, force: true})),
    );
  });

  it('identifies ReplayPlugin, ReplayConfigError, and ReplayVerificationError via type guards', () => {
    const defaultPlugin = new ReplayPlugin();
    const customPlugin = new ReplayPlugin({name: 'customReplay'});
    const configErr = new ReplayConfigError('bad config');
    const verificationErr = new ReplayVerificationError('mismatch');

    expect(defaultPlugin.name).toBe('adk_replay');
    expect(customPlugin.name).toBe('customReplay');
    expect(isReplayPlugin(defaultPlugin)).toBe(true);
    expect(isReplayPlugin({})).toBe(false);
    expect(isReplayConfigError(configErr)).toBe(true);
    expect(isReplayConfigError(verificationErr)).toBe(false);
    expect(isReplayVerificationError(verificationErr)).toBe(true);
    expect(isReplayVerificationError(configErr)).toBe(false);
  });

  it('stays inert when _adk_replay_config is absent or incomplete', async () => {
    const tempDir = await makeTempDir();
    const plugin = new ReplayPlugin();
    const tool = new SpyTool();

    const absent = createReplayInvocation({invocationId: 'inv-absent'});
    await expect(
      plugin.beforeRunCallback({invocationContext: absent.invocationContext}),
    ).resolves.toBeUndefined();
    await expect(
      plugin.beforeToolCallback({
        tool,
        toolArgs: {sides: 6},
        toolContext: absent.contexts['agentA'],
      }),
    ).resolves.toBeUndefined();
    await expect(
      plugin.beforeModelCallback({
        callbackContext: absent.contexts['agentA'],
        llmRequest: {
          model: 'gemini-flash-latest',
          contents: [],
          liveConnectConfig: {},
          toolsDict: {},
        },
      }),
    ).resolves.toBeUndefined();

    const partial = createReplayInvocation({
      caseDir: tempDir,
      invocationId: 'inv-partial',
    });
    partial.invocationContext.session.state['_adk_replay_config'] = {
      dir: tempDir,
      streaming_mode: 'none',
    };
    await plugin.beforeRunCallback({
      invocationContext: partial.invocationContext,
    });
    await expect(
      plugin.beforeToolCallback({
        tool,
        toolArgs: {sides: 6},
        toolContext: partial.contexts['agentA'],
      }),
    ).resolves.toBeUndefined();
    expect(tool.liveCalls).toEqual([]);
  });

  it('selects non-streaming vs sse files, supports omitted streaming_mode, and rejects unsupported modes', async () => {
    const tempDir = await makeTempDir();
    await writeYamlRecordings(
      tempDir,
      [buildToolRecording({response: {result: 'non-streaming'}})],
      NON_STREAMING_RECORDINGS_FILE,
    );
    await writeYamlRecordings(
      tempDir,
      [buildToolRecording({response: {result: 'streaming'}})],
      STREAMING_RECORDINGS_FILE,
    );

    const plugin = new ReplayPlugin();

    const sseInvocation = createReplayInvocation({
      caseDir: tempDir,
      streamingMode: 'sse',
      invocationId: 'inv-sse',
    });
    await plugin.beforeRunCallback({
      invocationContext: sseInvocation.invocationContext,
    });
    await expect(
      plugin.beforeToolCallback({
        tool: new SpyTool(),
        toolArgs: {sides: 6},
        toolContext: sseInvocation.contexts['agentA'],
      }),
    ).resolves.toEqual({result: 'streaming'});

    const omittedInvocation = createReplayInvocation({
      caseDir: tempDir,
      invocationId: 'inv-omitted',
    });
    await plugin.beforeRunCallback({
      invocationContext: omittedInvocation.invocationContext,
    });
    await expect(
      plugin.beforeToolCallback({
        tool: new SpyTool(),
        toolArgs: {sides: 6},
        toolContext: omittedInvocation.contexts['agentA'],
      }),
    ).resolves.toEqual({result: 'non-streaming'});

    const bidiInvocation = createReplayInvocation({
      caseDir: tempDir,
      streamingMode: 'bidi',
      invocationId: 'inv-bidi',
    });
    await expect(
      plugin.beforeRunCallback({
        invocationContext: bidiInvocation.invocationContext,
      }),
    ).rejects.toThrow('Unsupported streaming mode: bidi');
  });

  it('raises ReplayConfigError on missing or invalid recordings files and populates _adk_replay_recordings', async () => {
    const tempDir = await makeTempDir();
    const plugin = new ReplayPlugin();

    const missing = createReplayInvocation({
      caseDir: tempDir,
      invocationId: 'inv-missing-file',
    });
    await expect(
      plugin.beforeRunCallback({invocationContext: missing.invocationContext}),
    ).rejects.toSatisfy(
      (err: unknown) =>
        isReplayConfigError(err) &&
        err.message.includes('Recordings file not found'),
    );

    await fs.writeFile(
      path.join(tempDir, NON_STREAMING_RECORDINGS_FILE),
      'recordings:\n  - user_message_index: 0\n    agent_name: agentA\n    tool_recordings: {}\n',
      'utf-8',
    );
    const invalid = createReplayInvocation({
      caseDir: tempDir,
      invocationId: 'inv-invalid-yaml',
    });
    await expect(
      plugin.beforeRunCallback({invocationContext: invalid.invocationContext}),
    ).rejects.toSatisfy(
      (err: unknown) =>
        isReplayConfigError(err) &&
        err.message.includes('Failed to load recordings'),
    );

    await writeYamlRecordings(tempDir, [buildToolRecording()]);
    const valid = createReplayInvocation({
      caseDir: tempDir,
      invocationId: 'inv-valid-load',
    });
    await plugin.beforeRunCallback({
      invocationContext: valid.invocationContext,
    });
    const rawConfig =
      valid.invocationContext.session.state['_adk_replay_config'];
    expect(isPlainObject(rawConfig)).toBe(true);
    if (isPlainObject(rawConfig)) {
      expect(rawConfig['_adk_replay_recordings']).toEqual({
        recordings: [
          expect.objectContaining({
            agentName: 'agentA',
            userMessageIndex: 0,
          }),
        ],
      });
    }
  });

  it('raises ReplayConfigError when state was not initialized or was cleaned up', async () => {
    const tempDir = await makeTempDir();
    await writeYamlRecordings(tempDir, [
      buildToolRecording(),
      buildToolRecording({callId: 'fc-2'}),
    ]);
    const plugin = new ReplayPlugin();
    const tool = new SpyTool();

    const uninitialized = createReplayInvocation({
      caseDir: tempDir,
      invocationId: 'inv-uninit',
    });
    await expect(
      plugin.beforeToolCallback({
        tool,
        toolArgs: {sides: 6},
        toolContext: uninitialized.contexts['agentA'],
      }),
    ).rejects.toSatisfy(
      (err: unknown) =>
        isReplayConfigError(err) &&
        err.message.includes('Replay state not initialized'),
    );

    await plugin.beforeRunCallback({
      invocationContext: uninitialized.invocationContext,
    });
    await plugin.afterRunCallback({
      invocationContext: uninitialized.invocationContext,
    });
    await expect(
      plugin.beforeModelCallback({
        callbackContext: uninitialized.contexts['agentA'],
        llmRequest: {
          model: 'gemini-flash-latest',
          contents: [],
          liveConnectConfig: {},
          toolsDict: {},
        },
      }),
    ).rejects.toSatisfy((err: unknown) => isReplayConfigError(err));

    // Also verifies onRunErrorCallback cleans up state.
    const errored = createReplayInvocation({
      caseDir: tempDir,
      invocationId: 'inv-run-err',
    });
    await plugin.beforeRunCallback({
      invocationContext: errored.invocationContext,
    });
    await plugin.onRunErrorCallback({
      invocationContext: errored.invocationContext,
      error: new Error('boom'),
    });
    await expect(
      plugin.beforeToolCallback({
        tool,
        toolArgs: {sides: 6},
        toolContext: errored.contexts['agentA'],
      }),
    ).rejects.toSatisfy((err: unknown) => isReplayConfigError(err));
  });

  it('executes non-AgentTool tools for side effects while returning recorded responses, and skips AgentTool execution', async () => {
    const tempDir = await makeTempDir();
    const innerSpy = new SpyTool('innerTool');
    const childAgent = new LlmAgent({
      name: 'childAgent',
      model: new FailingLlm(),
      tools: [innerSpy],
    });
    const agentTool = new AgentTool({agent: childAgent});

    await writeYamlRecordings(tempDir, [
      buildToolRecording({
        toolName: 'rollDie',
        args: {sides: 6},
        response: {result: 4},
      }),
      buildToolRecording({
        toolName: 'childAgent',
        args: {request: 'delegate'},
        response: {result: 'recorded child reply'},
        callId: 'fc-2',
      }),
    ]);

    const plugin = new ReplayPlugin();
    const {invocationContext, contexts} = createReplayInvocation({
      caseDir: tempDir,
    });
    const liveSpyTool = new SpyTool('rollDie', {result: 'live'}, (ctx) => {
      ctx.state.set('toolSideEffect', 'applied');
    });

    await plugin.beforeRunCallback({invocationContext});

    const toolResp = await plugin.beforeToolCallback({
      tool: liveSpyTool,
      toolArgs: {sides: 6},
      toolContext: contexts['agentA'],
    });
    expect(toolResp).toEqual({result: 4});
    expect(liveSpyTool.liveCalls).toEqual([{sides: 6}]);
    expect(contexts['agentA'].state.get('toolSideEffect')).toBe('applied');

    const agentToolResp = await plugin.beforeToolCallback({
      tool: agentTool,
      toolArgs: {request: 'delegate'},
      toolContext: contexts['agentA'],
    });
    expect(agentToolResp).toEqual({result: 'recorded child reply'});
    expect(innerSpy.liveCalls).toEqual([]);
  });

  it('verifies tool name, args (matching key order and undefined vs {}), required fields, and count', async () => {
    const tempDir = await makeTempDir();
    await writeYamlRecordings(tempDir, [
      buildToolRecording({toolName: 'rollDie', omitArgs: true}),
      buildToolRecording({
        toolName: 'rollDie',
        args: {a: 1, b: 2},
        callId: 'fc-2',
      }),
      buildToolRecording({
        toolName: 'rollDie',
        args: {sides: 6},
        callId: 'fc-3',
      }),
    ]);
    const plugin = new ReplayPlugin();
    const {invocationContext, contexts} = createReplayInvocation({
      caseDir: tempDir,
    });

    await plugin.beforeRunCallback({invocationContext});
    await expect(
      plugin.beforeToolCallback({
        tool: new SpyTool('rollDie'),
        toolArgs: {},
        toolContext: contexts['agentA'],
      }),
    ).resolves.toEqual({result: 4});

    await expect(
      plugin.beforeToolCallback({
        tool: new SpyTool('rollDie'),
        toolArgs: {b: 2, a: 1},
        toolContext: contexts['agentA'],
      }),
    ).resolves.toEqual({result: 4});

    await expect(
      plugin.beforeToolCallback({
        tool: new SpyTool('flipCoin'),
        toolArgs: {sides: 6},
        toolContext: contexts['agentA'],
      }),
    ).rejects.toSatisfy(
      (err: unknown) =>
        isReplayVerificationError(err) &&
        err.message.includes('Tool name mismatch') &&
        err.message.includes('rollDie') &&
        err.message.includes('flipCoin'),
    );

    // Extra call past recorded count.
    await expect(
      plugin.beforeToolCallback({
        tool: new SpyTool('rollDie'),
        toolArgs: {sides: 6},
        toolContext: contexts['agentA'],
      }),
    ).rejects.toSatisfy(
      (err: unknown) =>
        isReplayVerificationError(err) &&
        err.message.includes('more tool requests than expected'),
    );

    // Args mismatch fails verification.
    await writeYamlRecordings(tempDir, [
      buildToolRecording({args: {sides: 6}}),
    ]);
    const argsMismatchInv = createReplayInvocation({
      caseDir: tempDir,
      invocationId: 'inv-args-mismatch',
    });
    await plugin.beforeRunCallback({
      invocationContext: argsMismatchInv.invocationContext,
    });
    await expect(
      plugin.beforeToolCallback({
        tool: new SpyTool('rollDie'),
        toolArgs: {sides: 20},
        toolContext: argsMismatchInv.contexts['agentA'],
      }),
    ).rejects.toSatisfy(
      (err: unknown) =>
        isReplayVerificationError(err) &&
        err.message.includes('Tool args mismatch'),
    );

    // Missing toolCall and missing toolResponse surface clear errors.
    await writeYamlRecordings(tempDir, [
      {
        userMessageIndex: 0,
        agentName: 'agentA',
        toolRecording: {
          toolResponse: {id: 'fc-1', name: 'rollDie', response: {result: 4}},
        },
      },
      {
        userMessageIndex: 0,
        agentName: 'agentA',
        toolRecording: {
          toolCall: {id: 'fc-2', name: 'rollDie', args: {sides: 6}},
        },
      },
    ]);
    const missingPartsInv = createReplayInvocation({
      caseDir: tempDir,
      invocationId: 'inv-missing-tool-parts',
    });
    const spyBeforeMissingResp = new SpyTool('rollDie');
    await plugin.beforeRunCallback({
      invocationContext: missingPartsInv.invocationContext,
    });
    await expect(
      plugin.beforeToolCallback({
        tool: spyBeforeMissingResp,
        toolArgs: {sides: 6},
        toolContext: missingPartsInv.contexts['agentA'],
      }),
    ).rejects.toThrow('no toolCall');
    await expect(
      plugin.beforeToolCallback({
        tool: spyBeforeMissingResp,
        toolArgs: {sides: 6},
        toolContext: missingPartsInv.contexts['agentA'],
      }),
    ).rejects.toThrow('no toolResponse');
    expect(spyBeforeMissingResp.liveCalls).toEqual([{sides: 6}]);
  });

  it('verifies LlmRequest snapshots, ignores volatile fields, selects non-partial llmResponses, and supports deprecated llmResponse', async () => {
    const tempDir = await makeTempDir();
    await fs.writeFile(
      path.join(tempDir, NON_STREAMING_RECORDINGS_FILE),
      `recordings:
  - user_message_index: 0
    agent_name: agentA
    llm_recording:
      llm_request:
        model: gemini-flash-latest
        contents:
          - role: user
            parts:
              - text: hello
        config:
          temperature: 0.3
          labels:
            adk_agent_name: recordedAgent
      llm_responses:
        - content:
            role: model
            parts:
              - text: "partial "
          partial: true
        - content:
            role: model
            parts:
              - text: final replay
          partial: false
          turn_complete: true
  - user_message_index: 0
    agent_name: agentA
    llm_recording:
      llm_request:
        model: gemini-flash-latest
        contents:
          - role: user
            parts:
              - text: legacy turn
      llm_response:
        content:
          role: model
          parts:
            - text: legacy fallback
`,
      'utf-8',
    );

    const plugin = new ReplayPlugin();
    const {invocationContext, contexts} = createReplayInvocation({
      caseDir: tempDir,
    });
    await plugin.beforeRunCallback({invocationContext});

    const dummyTool = new FunctionTool({
      name: 'rollDie',
      description: 'Roll die.',
      execute: () => ({}),
    });
    const controller = new AbortController();
    const firstReply = await plugin.beforeModelCallback({
      callbackContext: contexts['agentA'],
      llmRequest: {
        contents: [{parts: [{text: 'hello'}], role: 'user'}],
        model: 'gemini-flash-latest',
        config: {
          temperature: 0.3,
          labels: {adk_agent_name: 'agentA'},
          httpOptions: {headers: {Authorization: 'Bearer live-secret'}},
          abortSignal: controller.signal,
        },
        liveConnectConfig: {temperature: 0.9},
        toolsDict: {rollDie: dummyTool},
      },
    });
    expect(firstReply?.content?.parts?.[0]?.text).toBe('final replay');

    const secondReply = await plugin.beforeModelCallback({
      callbackContext: contexts['agentA'],
      llmRequest: {
        model: 'gemini-flash-latest',
        contents: [{role: 'user', parts: [{text: 'legacy turn'}]}],
        liveConnectConfig: {},
        toolsDict: {},
      },
    });
    expect(secondReply?.content?.parts?.[0]?.text).toBe('legacy fallback');

    // Extra LLM request throws ReplayVerificationError.
    await expect(
      plugin.beforeModelCallback({
        callbackContext: contexts['agentA'],
        llmRequest: {
          model: 'gemini-flash-latest',
          contents: [{role: 'user', parts: [{text: 'extra'}]}],
          liveConnectConfig: {},
          toolsDict: {},
        },
      }),
    ).rejects.toSatisfy(
      (err: unknown) =>
        isReplayVerificationError(err) &&
        err.message.includes('more LLM requests than expected'),
    );

    // Request mismatch throws ReplayVerificationError.
    const mismatchInv = createReplayInvocation({
      caseDir: tempDir,
      invocationId: 'inv-llm-mismatch',
    });
    await plugin.beforeRunCallback({
      invocationContext: mismatchInv.invocationContext,
    });
    await expect(
      plugin.beforeModelCallback({
        callbackContext: mismatchInv.contexts['agentA'],
        llmRequest: {
          model: 'gemini-flash-latest',
          contents: [{role: 'user', parts: [{text: 'different prompt'}]}],
          liveConnectConfig: {},
          toolsDict: {},
        },
      }),
    ).rejects.toSatisfy(
      (err: unknown) =>
        isReplayVerificationError(err) &&
        err.message.includes('LLM request mismatch'),
    );
  });

  it('tracks independent indices per agent and filters by user_message_index', async () => {
    const tempDir = await makeTempDir();
    await writeYamlRecordings(tempDir, [
      buildLlmRecording({
        agentName: 'agentA',
        userMessageIndex: 0,
        llmResponses: [{content: {role: 'model', parts: [{text: 'a-turn0'}]}}],
      }),
      buildToolRecording({
        agentName: 'agentA',
        userMessageIndex: 0,
        args: {sides: 6},
        response: {result: 4},
      }),
      buildToolRecording({
        agentName: 'agentB',
        userMessageIndex: 0,
        args: {sides: 8},
        response: {result: 7},
      }),
      buildToolRecording({
        agentName: 'agentA',
        userMessageIndex: 0,
        args: {sides: 20},
        response: {result: 17},
      }),
      buildToolRecording({
        agentName: 'agentA',
        userMessageIndex: 1,
        args: {sides: 12},
        response: {result: 11},
      }),
    ]);

    const plugin = new ReplayPlugin();
    const multiAgent = createReplayInvocation({
      caseDir: tempDir,
      userMessageIndex: 0,
      agentNames: ['agentA', 'agentB'],
      invocationId: 'inv-multi-agent',
    });
    const spy = new SpyTool();
    await plugin.beforeRunCallback({
      invocationContext: multiAgent.invocationContext,
    });

    const llmA = await plugin.beforeModelCallback({
      callbackContext: multiAgent.contexts['agentA'],
      llmRequest: {
        model: 'gemini-flash-latest',
        contents: [{role: 'user', parts: [{text: 'hello'}]}],
        liveConnectConfig: {},
        toolsDict: {},
      },
    });
    expect(llmA?.content?.parts?.[0]?.text).toBe('a-turn0');

    const firstA = await plugin.beforeToolCallback({
      tool: spy,
      toolArgs: {sides: 6},
      toolContext: multiAgent.contexts['agentA'],
    });
    const firstB = await plugin.beforeToolCallback({
      tool: spy,
      toolArgs: {sides: 8},
      toolContext: multiAgent.contexts['agentB'],
    });
    const secondA = await plugin.beforeToolCallback({
      tool: spy,
      toolArgs: {sides: 20},
      toolContext: multiAgent.contexts['agentA'],
    });
    expect([firstA, firstB, secondA]).toEqual([
      {result: 4},
      {result: 7},
      {result: 17},
    ]);

    // Turn 1 only sees turn 1 recordings.
    const turn1 = createReplayInvocation({
      caseDir: tempDir,
      userMessageIndex: 1,
      invocationId: 'inv-turn-1',
    });
    await plugin.beforeRunCallback({
      invocationContext: turn1.invocationContext,
    });
    await expect(
      plugin.beforeToolCallback({
        tool: spy,
        toolArgs: {sides: 12},
        toolContext: turn1.contexts['agentA'],
      }),
    ).resolves.toEqual({result: 11});
    await expect(
      plugin.beforeToolCallback({
        tool: spy,
        toolArgs: {sides: 6},
        toolContext: turn1.contexts['agentA'],
      }),
    ).rejects.toSatisfy(
      (err: unknown) =>
        isReplayVerificationError(err) && err.message.includes('Expected 1'),
    );
  });

  it('round-trips RecordingsPlugin output into ReplayPlugin end-to-end via InMemoryRunner', async () => {
    const tempDir = await makeTempDir();
    let recordedToolCount = 0;
    const lookupTool = new FunctionTool({
      name: 'lookupOrder',
      description: 'Look up order details.',
      execute: (_args, toolContext) => {
        recordedToolCount += 1;
        toolContext?.state.set('lookupCount', recordedToolCount);
        return {status: 'shipped', count: recordedToolCount};
      },
    });
    const helperSubAgent = new LlmAgent({
      name: 'policyHelper',
      model: new ScriptedReplayTestLlm([
        {
          content: {
            role: 'model',
            parts: [{text: '30-day return policy'}],
          },
        },
      ]),
    });

    const recordingAgent = new LlmAgent({
      name: 'orderAgent',
      model: new ScriptedReplayTestLlm([
        {
          content: {
            role: 'model',
            parts: [
              {
                functionCall: {
                  id: 'fc-order-1',
                  name: 'lookupOrder',
                  args: {orderId: 'ORD-1'},
                },
              },
            ],
          },
        },
        {
          content: {
            role: 'model',
            parts: [
              {
                functionCall: {
                  id: 'fc-policy-1',
                  name: 'policyHelper',
                  args: {request: 'policy'},
                },
              },
            ],
          },
        },
        {
          content: {
            role: 'model',
            parts: [{text: 'Order ORD-1 shipped under 30-day return policy.'}],
          },
        },
      ]),
      tools: [lookupTool, new AgentTool({agent: helperSubAgent})],
    });

    const recordRunner = new InMemoryRunner({
      agent: recordingAgent,
      appName: 'roundTripApp',
      plugins: [new RecordingsPlugin()],
    });
    const recordSession = await recordRunner.sessionService.createSession({
      appName: 'roundTripApp',
      userId: 'user-1',
      state: {
        _adk_recordings_config: {
          dir: tempDir,
          user_message_index: 0,
          streaming_mode: 'none',
        },
      },
    });
    for await (const _ of recordRunner.runAsync({
      userId: 'user-1',
      sessionId: recordSession.id,
      newMessage: {role: 'user', parts: [{text: 'Check ORD-1'}]},
    })) {
      // consume events
    }

    // Now replay using FailingLlm for both outer and inner agents.
    let replayToolRuns = 0;
    const replayLookupTool = new FunctionTool({
      name: 'lookupOrder',
      description: 'Look up order details.',
      execute: (_args, toolContext) => {
        replayToolRuns += 1;
        toolContext?.state.set('lookupCount', 99);
        return {status: 'live-override', count: 99};
      },
    });
    const failingHelperLlm = new FailingLlm();
    const failingMainLlm = new FailingLlm();
    const replayAgent = new LlmAgent({
      name: 'orderAgent',
      model: failingMainLlm,
      tools: [
        replayLookupTool,
        new AgentTool({
          agent: new LlmAgent({
            name: 'policyHelper',
            model: failingHelperLlm,
          }),
        }),
      ],
    });

    const replayRunner = new InMemoryRunner({
      agent: replayAgent,
      appName: 'roundTripApp',
      plugins: [new ReplayPlugin()],
    });
    const replaySession = await replayRunner.sessionService.createSession({
      appName: 'roundTripApp',
      userId: 'user-1',
      state: {
        _adk_replay_config: {
          dir: tempDir,
          user_message_index: 0,
          streaming_mode: 'none',
        },
      },
    });
    const replayOutputs: string[] = [];
    for await (const event of replayRunner.runAsync({
      userId: 'user-1',
      sessionId: replaySession.id,
      newMessage: {role: 'user', parts: [{text: 'Check ORD-1'}]},
    })) {
      const text =
        event.content?.parts?.map((p) => p.text ?? '').join('') ?? '';
      if (text) {
        replayOutputs.push(text);
      }
    }

    expect(replayOutputs).toContain(
      'Order ORD-1 shipped under 30-day return policy.',
    );
    expect(failingMainLlm.callCount).toBe(0);
    expect(failingHelperLlm.callCount).toBe(0);
    expect(replayToolRuns).toBe(1);

    const finalReplaySession = await replayRunner.sessionService.getSession({
      appName: 'roundTripApp',
      userId: 'user-1',
      sessionId: replaySession.id,
    });
    // Non-AgentTool side effect on session state still ran.
    expect(finalReplaySession?.state['lookupCount']).toBe(99);

    // Replaying with a mismatched user message emits an error event without
    // falling through to the live LLM.
    const badSession = await replayRunner.sessionService.createSession({
      appName: 'roundTripApp',
      userId: 'user-1',
      state: {
        _adk_replay_config: {
          dir: tempDir,
          user_message_index: 0,
          streaming_mode: 'none',
        },
      },
    });
    const mismatchEvents: Array<{errorCode?: string; errorMessage?: string}> =
      [];
    for await (const event of replayRunner.runAsync({
      userId: 'user-1',
      sessionId: badSession.id,
      newMessage: {role: 'user', parts: [{text: 'Check ORD-999'}]},
    })) {
      mismatchEvents.push(event);
    }
    expect(failingMainLlm.callCount).toBe(0);
    expect(mismatchEvents).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          errorCode: 'UNKNOWN_ERROR',
          errorMessage: expect.stringContaining('LLM request mismatch'),
        }),
      ]),
    );
  });

  it('cleans up invocation state in afterRunCallback when _adk_replay_config is cleared mid-run', async () => {
    const tempDir = await makeTempDir();
    await writeYamlRecordings(tempDir, [buildToolRecording()]);
    const plugin = new ReplayPlugin();
    const {invocationContext, contexts} = createReplayInvocation({
      caseDir: tempDir,
      invocationId: 'inv-cleared-replay-midrun',
    });

    await plugin.beforeRunCallback({invocationContext});
    const savedConfig = invocationContext.session.state['_adk_replay_config'];
    delete invocationContext.session.state['_adk_replay_config'];
    await plugin.afterRunCallback({invocationContext});

    invocationContext.session.state['_adk_replay_config'] = savedConfig;
    await expect(
      plugin.beforeToolCallback({
        tool: new SpyTool(),
        toolArgs: {sides: 6},
        toolContext: contexts['agentA'],
      }),
    ).rejects.toSatisfy(
      (err: unknown) =>
        isReplayConfigError(err) &&
        err.message.includes('Replay state not initialized'),
    );
  });

  it('round-trips RecordingsPlugin and ReplayPlugin when agent beforeModelCallback and model mutate LlmRequest in place', async () => {
    const tempDir = await makeTempDir();

    class MutatingScriptedLlm extends BaseLlm {
      constructor() {
        super({model: 'mutating-test-model'});
      }

      override async *generateContentAsync(
        llmRequest: LlmRequest,
      ): AsyncGenerator<LlmResponse, void, void> {
        llmRequest.contents.push({
          role: 'user',
          parts: [{text: 'appended by model'}],
        });
        llmRequest.config ??= {};
        llmRequest.config.systemInstruction = 'mutated by model';
        yield {
          content: {
            role: 'model',
            parts: [{text: 'replayed after mutations'}],
          },
        };
      }

      override async connect(): Promise<BaseLlmConnection> {
        throw new Error('connect is not used in this test.');
      }
    }

    const mutatingCallback = vi.fn(({request}: {request: LlmRequest}) => {
      request.contents.push({
        role: 'user',
        parts: [{text: 'appended by agent callback'}],
      });
      request.config ??= {};
      request.config.systemInstruction = 'mutated by agent callback';
      return undefined;
    });

    const recordRunner = new InMemoryRunner({
      agent: new LlmAgent({
        name: 'mutatingAgent',
        instruction: 'initial instruction',
        model: new MutatingScriptedLlm(),
        beforeModelCallback: mutatingCallback,
      }),
      appName: 'mutatingRoundTripApp',
      plugins: [new RecordingsPlugin()],
    });
    const recordSession = await recordRunner.sessionService.createSession({
      appName: 'mutatingRoundTripApp',
      userId: 'user-1',
      state: {
        _adk_recordings_config: {
          dir: tempDir,
          user_message_index: 0,
          streaming_mode: 'none',
        },
      },
    });
    for await (const _ of recordRunner.runAsync({
      userId: 'user-1',
      sessionId: recordSession.id,
      newMessage: {role: 'user', parts: [{text: 'hello'}]},
    })) {
      // consume events
    }
    expect(mutatingCallback).toHaveBeenCalledTimes(1);

    const replayCallback = vi.fn(({request}: {request: LlmRequest}) => {
      request.contents.push({
        role: 'user',
        parts: [{text: 'should not run during replay'}],
      });
      return undefined;
    });
    const failingLlm = new FailingLlm('mutating-test-model');
    const replayRunner = new InMemoryRunner({
      agent: new LlmAgent({
        name: 'mutatingAgent',
        instruction: 'initial instruction',
        model: failingLlm,
        beforeModelCallback: replayCallback,
      }),
      appName: 'mutatingRoundTripApp',
      plugins: [new ReplayPlugin()],
    });
    const replaySession = await replayRunner.sessionService.createSession({
      appName: 'mutatingRoundTripApp',
      userId: 'user-1',
      state: {
        _adk_replay_config: {
          dir: tempDir,
          user_message_index: 0,
          streaming_mode: 'none',
        },
      },
    });

    const outputs: string[] = [];
    for await (const event of replayRunner.runAsync({
      userId: 'user-1',
      sessionId: replaySession.id,
      newMessage: {role: 'user', parts: [{text: 'hello'}]},
    })) {
      const text =
        event.content?.parts?.map((p) => p.text ?? '').join('') ?? '';
      if (text) {
        outputs.push(text);
      }
    }

    expect(outputs).toEqual(['replayed after mutations']);
    expect(failingLlm.callCount).toBe(0);
    expect(replayCallback).not.toHaveBeenCalled();
  });

  it('round-trips a FunctionTool returning a class instance through InMemoryRunner', async () => {
    class OrderStatus {
      constructor(
        readonly status: string,
        readonly attempts: number,
      ) {}
    }

    const tempDir = await makeTempDir();
    const getStatusTool = new FunctionTool({
      name: 'getOrderStatus',
      description: 'Gets order status.',
      execute: () => new OrderStatus('shipped', 2),
    });

    const recordRunner = new InMemoryRunner({
      agent: new LlmAgent({
        name: 'statusAgent',
        model: new ScriptedReplayTestLlm([
          {
            content: {
              role: 'model',
              parts: [
                {
                  functionCall: {
                    id: 'fc-status-1',
                    name: 'getOrderStatus',
                    args: {orderId: 'ORD-2'},
                  },
                },
              ],
            },
          },
          {
            content: {
              role: 'model',
              parts: [{text: 'Order ORD-2 is shipped.'}],
            },
          },
        ]),
        tools: [getStatusTool],
      }),
      appName: 'classResultApp',
      plugins: [new RecordingsPlugin()],
    });
    const recordSession = await recordRunner.sessionService.createSession({
      appName: 'classResultApp',
      userId: 'user-1',
      state: {
        _adk_recordings_config: {
          dir: tempDir,
          user_message_index: 0,
          streaming_mode: 'none',
        },
      },
    });
    for await (const _ of recordRunner.runAsync({
      userId: 'user-1',
      sessionId: recordSession.id,
      newMessage: {role: 'user', parts: [{text: 'Where is ORD-2?'}]},
    })) {
      // consume events
    }

    const failingLlm = new FailingLlm('scripted-replay-test-model');
    const replayRunner = new InMemoryRunner({
      agent: new LlmAgent({
        name: 'statusAgent',
        model: failingLlm,
        tools: [getStatusTool],
      }),
      appName: 'classResultApp',
      plugins: [new ReplayPlugin()],
    });
    const replaySession = await replayRunner.sessionService.createSession({
      appName: 'classResultApp',
      userId: 'user-1',
      state: {
        _adk_replay_config: {
          dir: tempDir,
          user_message_index: 0,
          streaming_mode: 'none',
        },
      },
    });
    const outputs: string[] = [];
    for await (const event of replayRunner.runAsync({
      userId: 'user-1',
      sessionId: replaySession.id,
      newMessage: {role: 'user', parts: [{text: 'Where is ORD-2?'}]},
    })) {
      const text =
        event.content?.parts?.map((p) => p.text ?? '').join('') ?? '';
      if (text) {
        outputs.push(text);
      }
    }

    expect(outputs).toEqual(['Order ORD-2 is shipped.']);
    expect(failingLlm.callCount).toBe(0);
  });

  it('clones replayed LlmResponse so populateClientFunctionCallId does not mutate _adk_replay_recordings', async () => {
    const tempDir = await makeTempDir();
    const lookupTool = new FunctionTool({
      name: 'lookupOrder',
      description: 'Looks up an order.',
      execute: () => ({status: 'ok'}),
    });
    const initialLlmRequest: LlmRequest = {
      model: 'scripted-replay-test-model',
      contents: [{role: 'user', parts: [{text: 'Check ORD-3'}]}],
      config: {
        systemInstruction: 'You are an agent. Your internal name is "idAgent".',
        tools: [
          {
            functionDeclarations: [
              {
                name: 'lookupOrder',
                description: 'Looks up an order.',
                parameters: {type: Type.OBJECT, properties: {}},
              },
            ],
          },
        ],
      },
      liveConnectConfig: {},
      toolsDict: {},
    };
    const followUpLlmRequest: LlmRequest = {
      ...initialLlmRequest,
      contents: [
        {role: 'user', parts: [{text: 'Check ORD-3'}]},
        {
          role: 'model',
          parts: [
            {
              functionCall: {
                name: 'lookupOrder',
                args: {orderId: 'ORD-3'},
              },
            },
          ],
        },
        {
          role: 'user',
          parts: [
            {
              functionResponse: {
                name: 'lookupOrder',
                response: {status: 'ok'},
              },
            },
          ],
        },
      ],
    };

    await writeYamlRecordings(tempDir, [
      buildLlmRecording({
        agentName: 'idAgent',
        llmRequest: initialLlmRequest,
        llmResponses: [
          {
            content: {
              role: 'model',
              parts: [
                {
                  functionCall: {
                    name: 'lookupOrder',
                    args: {orderId: 'ORD-3'},
                  },
                },
              ],
            },
          },
        ],
      }),
      buildToolRecording({
        agentName: 'idAgent',
        toolName: 'lookupOrder',
        args: {orderId: 'ORD-3'},
        response: {status: 'ok'},
        callId: 'fc-order-3',
      }),
      buildLlmRecording({
        agentName: 'idAgent',
        llmRequest: followUpLlmRequest,
        llmResponses: [
          {
            content: {
              role: 'model',
              parts: [{text: 'ORD-3 is ok.'}],
            },
          },
        ],
      }),
    ]);

    let capturedLoadedRecordings: unknown;
    class ReplayObserverPlugin extends BasePlugin {
      constructor() {
        super('replayObserver');
      }

      override async afterRunCallback({
        invocationContext,
      }: {
        invocationContext: InvocationContext;
      }): Promise<void> {
        const rawConfig = invocationContext.session.state['_adk_replay_config'];
        if (isPlainObject(rawConfig)) {
          capturedLoadedRecordings = rawConfig['_adk_replay_recordings'];
        }
      }
    }

    const runner = new InMemoryRunner({
      agent: new LlmAgent({
        name: 'idAgent',
        model: new FailingLlm(),
        tools: [lookupTool],
      }),
      appName: 'idCheckApp',
      plugins: [new ReplayPlugin(), new ReplayObserverPlugin()],
    });
    const session = await runner.sessionService.createSession({
      appName: 'idCheckApp',
      userId: 'user-1',
      state: {
        _adk_replay_config: {
          dir: tempDir,
          user_message_index: 0,
          streaming_mode: 'none',
        },
      },
    });
    const outputs: string[] = [];
    const emittedFunctionCallIds: Array<string | undefined> = [];
    for await (const event of runner.runAsync({
      userId: 'user-1',
      sessionId: session.id,
      newMessage: {role: 'user', parts: [{text: 'Check ORD-3'}]},
    })) {
      for (const part of event.content?.parts ?? []) {
        if (part.functionCall) {
          emittedFunctionCallIds.push(part.functionCall.id);
        }
        if (part.text) {
          outputs.push(part.text);
        }
      }
    }
    expect(outputs).toEqual(['ORD-3 is ok.']);
    expect(emittedFunctionCallIds).toHaveLength(1);
    expect(emittedFunctionCallIds[0]).toMatch(/^adk-/);

    expect(isPlainObject(capturedLoadedRecordings)).toBe(true);
    if (
      isPlainObject(capturedLoadedRecordings) &&
      Array.isArray(capturedLoadedRecordings['recordings'])
    ) {
      const firstRec = capturedLoadedRecordings['recordings'][0];
      expect(isPlainObject(firstRec)).toBe(true);
      if (
        isPlainObject(firstRec) &&
        isPlainObject(firstRec['llmRecording']) &&
        Array.isArray(firstRec['llmRecording']['llmResponses'])
      ) {
        const firstResp = firstRec['llmRecording']['llmResponses'][0];
        expect(isPlainObject(firstResp)).toBe(true);
        if (
          isPlainObject(firstResp) &&
          isPlainObject(firstResp['content']) &&
          Array.isArray(firstResp['content']['parts'])
        ) {
          const firstPart = firstResp['content']['parts'][0];
          expect(isPlainObject(firstPart)).toBe(true);
          if (
            isPlainObject(firstPart) &&
            isPlainObject(firstPart['functionCall'])
          ) {
            expect(firstPart['functionCall']['id']).toBeUndefined();
          }
        }
      }
    }
  });

  it('round-trips a deterministic tool error response while still propagating unexpected tool throws', async () => {
    const tempDir = await makeTempDir();
    const throwingTool = new FunctionTool({
      name: 'lookupFailingOrder',
      description: 'Fails deterministically.',
      execute: () => {
        throw new Error('order not found');
      },
    });

    const recordRunner = new InMemoryRunner({
      agent: new LlmAgent({
        name: 'errorToolAgent',
        model: new ScriptedReplayTestLlm([
          {
            content: {
              role: 'model',
              parts: [
                {
                  functionCall: {
                    id: 'fc-err-1',
                    name: 'lookupFailingOrder',
                    args: {orderId: 'ORD-404'},
                  },
                },
              ],
            },
          },
          {
            content: {
              role: 'model',
              parts: [{text: 'Order ORD-404 could not be found.'}],
            },
          },
        ]),
        tools: [throwingTool],
      }),
      appName: 'toolErrorApp',
      plugins: [new RecordingsPlugin()],
    });
    const recordSession = await recordRunner.sessionService.createSession({
      appName: 'toolErrorApp',
      userId: 'user-1',
      state: {
        _adk_recordings_config: {
          dir: tempDir,
          user_message_index: 0,
          streaming_mode: 'none',
        },
      },
    });
    for await (const _ of recordRunner.runAsync({
      userId: 'user-1',
      sessionId: recordSession.id,
      newMessage: {role: 'user', parts: [{text: 'Find ORD-404'}]},
    })) {
      // consume events
    }

    const failingLlm = new FailingLlm('scripted-replay-test-model');
    const replayRunner = new InMemoryRunner({
      agent: new LlmAgent({
        name: 'errorToolAgent',
        model: failingLlm,
        tools: [throwingTool],
      }),
      appName: 'toolErrorApp',
      plugins: [new ReplayPlugin()],
    });
    const replaySession = await replayRunner.sessionService.createSession({
      appName: 'toolErrorApp',
      userId: 'user-1',
      state: {
        _adk_replay_config: {
          dir: tempDir,
          user_message_index: 0,
          streaming_mode: 'none',
        },
      },
    });
    const outputs: string[] = [];
    for await (const event of replayRunner.runAsync({
      userId: 'user-1',
      sessionId: replaySession.id,
      newMessage: {role: 'user', parts: [{text: 'Find ORD-404'}]},
    })) {
      const text =
        event.content?.parts?.map((p) => p.text ?? '').join('') ?? '';
      if (text) {
        outputs.push(text);
      }
    }
    expect(outputs).toEqual(['Order ORD-404 could not be found.']);
    expect(failingLlm.callCount).toBe(0);

    // Non-error recordings must not swallow unexpected throws from tool.runAsync.
    const unexpectedDir = await makeTempDir();
    await writeYamlRecordings(unexpectedDir, [
      buildToolRecording({
        toolName: 'brokenTool',
        args: {},
        response: {result: 'ok'},
      }),
    ]);
    const plugin = new ReplayPlugin();
    const {invocationContext, contexts} = createReplayInvocation({
      caseDir: unexpectedDir,
      invocationId: 'inv-unexpected-tool-err',
    });
    await plugin.beforeRunCallback({invocationContext});
    await expect(
      plugin.beforeToolCallback({
        tool: new FunctionTool({
          name: 'brokenTool',
          description: 'Throws unexpectedly.',
          execute: () => {
            throw new Error('unexpected crash');
          },
        }),
        toolArgs: {},
        toolContext: contexts['agentA'],
      }),
    ).rejects.toThrow('unexpected crash');
  });

  it('records and replays SSE model calls with trailing metadata and rejects multi-response SSE turns in beforeModelCallback', async () => {
    class ToolThenMetadataSseLlm extends BaseLlm {
      private callIndex = 0;

      constructor() {
        super({model: 'tool-metadata-sse-model'});
      }

      override async *generateContentAsync(
        _llmRequest: LlmRequest,
      ): AsyncGenerator<LlmResponse, void, void> {
        if (this.callIndex === 0) {
          this.callIndex += 1;
          yield {
            content: {
              role: 'model',
              parts: [
                {
                  functionCall: {
                    id: 'fc-sse-meta-1',
                    name: 'rollDie',
                    args: {sides: 6},
                  },
                },
              ],
            },
            partial: false,
          };
          yield {
            usageMetadata: {totalTokenCount: 11},
            finishReason: FinishReason.STOP,
            partial: false,
          };
          return;
        }
        yield {
          content: {role: 'model', parts: [{text: 'Streamed '}]},
          partial: true,
        };
        yield {
          content: {role: 'model', parts: [{text: 'Streamed result: 4.'}]},
          partial: false,
        };
        yield {
          usageMetadata: {totalTokenCount: 15},
          cacheMetadata: {
            fingerprint: 'fp-sse-1',
            contentsCount: 2,
          },
          avgLogprobs: -0.25,
          logprobsResult: {logProbabilitySum: -1.5},
          finishReason: FinishReason.STOP,
          partial: false,
        };
      }

      override async connect(): Promise<BaseLlmConnection> {
        throw new Error('connect is not used in this test.');
      }
    }

    const tempDir = await makeTempDir();
    const rollDieTool = new FunctionTool({
      name: 'rollDie',
      description: 'Roll a die.',
      execute: () => ({result: 4}),
    });

    const recordRunner = new InMemoryRunner({
      agent: new LlmAgent({
        name: 'sseToolAgent',
        model: new ToolThenMetadataSseLlm(),
        tools: [rollDieTool],
      }),
      appName: 'sseMetaApp',
      plugins: [new RecordingsPlugin()],
    });
    const recordSession = await recordRunner.sessionService.createSession({
      appName: 'sseMetaApp',
      userId: 'user-1',
      state: {
        _adk_recordings_config: {
          dir: tempDir,
          user_message_index: 0,
          streaming_mode: 'sse',
        },
      },
    });
    for await (const _ of recordRunner.runAsync({
      userId: 'user-1',
      sessionId: recordSession.id,
      newMessage: {role: 'user', parts: [{text: 'Roll a die'}]},
      runConfig: {streamingMode: StreamingMode.SSE},
    })) {
      // consume events
    }

    const recordedYaml = parseRecordingsYaml(
      await fs.readFile(path.join(tempDir, STREAMING_RECORDINGS_FILE), 'utf-8'),
    );
    expect(recordedYaml.recordings).toHaveLength(3);
    expect(recordedYaml.recordings[0]?.llmRecording?.llmResponses).toHaveLength(
      2,
    );
    expect(recordedYaml.recordings[2]?.llmRecording?.llmResponses).toHaveLength(
      3,
    );

    const failingLlm = new FailingLlm('tool-metadata-sse-model');
    const replayToolCalls: unknown[] = [];
    const replayRollDieTool = new FunctionTool({
      name: 'rollDie',
      description: 'Roll a die.',
      execute: (args) => {
        replayToolCalls.push(args);
        return {result: 'live'};
      },
    });
    const replayRunner = new InMemoryRunner({
      agent: new LlmAgent({
        name: 'sseToolAgent',
        model: failingLlm,
        tools: [replayRollDieTool],
      }),
      appName: 'sseMetaApp',
      plugins: [new ReplayPlugin()],
    });
    const replaySession = await replayRunner.sessionService.createSession({
      appName: 'sseMetaApp',
      userId: 'user-1',
      state: {
        _adk_replay_config: {
          dir: tempDir,
          user_message_index: 0,
          streaming_mode: 'sse',
        },
      },
    });
    const outputs: string[] = [];
    const replayedModelEvents: Array<{
      usageMetadata?: unknown;
      cacheMetadata?: unknown;
      avgLogprobs?: number;
      logprobsResult?: unknown;
      finishReason?: FinishReason;
    }> = [];
    for await (const event of replayRunner.runAsync({
      userId: 'user-1',
      sessionId: replaySession.id,
      newMessage: {role: 'user', parts: [{text: 'Roll a die'}]},
    })) {
      const text =
        event.content?.parts?.map((p) => p.text ?? '').join('') ?? '';
      if (text) {
        outputs.push(text);
        replayedModelEvents.push(event);
      } else if (event.content?.parts?.some((p) => p.functionCall)) {
        replayedModelEvents.push(event);
      }
    }

    expect(outputs).toEqual(['Streamed result: 4.']);
    expect(replayedModelEvents).toHaveLength(2);
    expect(replayedModelEvents[0]?.usageMetadata).toEqual({
      totalTokenCount: 11,
    });
    expect(replayedModelEvents[0]?.finishReason).toBe(FinishReason.STOP);
    expect(replayedModelEvents[1]).toMatchObject({
      usageMetadata: {totalTokenCount: 15},
      cacheMetadata: {fingerprint: 'fp-sse-1', contentsCount: 2},
      avgLogprobs: -0.25,
      logprobsResult: {logProbabilitySum: -1.5},
      finishReason: FinishReason.STOP,
    });
    expect(replayToolCalls).toEqual([{sides: 6}]);
    expect(failingLlm.callCount).toBe(0);

    // When a single SSE model call yields non-partial text followed by a
    // non-partial function call, RecordingsPlugin captures every chunk and
    // ReplayPlugin raises ReplayConfigError instead of silently dropping text.
    class TextAndToolSseLlm extends BaseLlm {
      private callIndex = 0;

      constructor() {
        super({model: 'text-and-tool-sse-model'});
      }

      override async *generateContentAsync(
        _llmRequest: LlmRequest,
      ): AsyncGenerator<LlmResponse, void, void> {
        if (this.callIndex === 0) {
          this.callIndex += 1;
          yield {
            content: {role: 'model', parts: [{text: 'Let me check '}]},
            partial: true,
          };
          yield {
            content: {role: 'model', parts: [{text: 'Let me check that.'}]},
            partial: false,
          };
          yield {
            content: {
              role: 'model',
              parts: [
                {
                  functionCall: {
                    id: 'fc-sse-multi-1',
                    name: 'rollDie',
                    args: {sides: 6},
                  },
                },
              ],
            },
            partial: false,
          };
          yield {
            usageMetadata: {totalTokenCount: 18},
            partial: false,
          };
          return;
        }
        yield {
          content: {role: 'model', parts: [{text: 'You rolled a 4.'}]},
          partial: false,
        };
      }

      override async connect(): Promise<BaseLlmConnection> {
        throw new Error('connect is not used in this test.');
      }
    }

    const multiDir = await makeTempDir();
    const multiRecordRunner = new InMemoryRunner({
      agent: new LlmAgent({
        name: 'sseMultiAgent',
        model: new TextAndToolSseLlm(),
        tools: [rollDieTool],
      }),
      appName: 'sseMultiApp',
      plugins: [new RecordingsPlugin()],
    });
    const multiSession = await multiRecordRunner.sessionService.createSession({
      appName: 'sseMultiApp',
      userId: 'user-1',
      state: {
        _adk_recordings_config: {
          dir: multiDir,
          user_message_index: 0,
          streaming_mode: 'sse',
        },
      },
    });
    for await (const _ of multiRecordRunner.runAsync({
      userId: 'user-1',
      sessionId: multiSession.id,
      newMessage: {role: 'user', parts: [{text: 'Roll a die'}]},
      runConfig: {streamingMode: StreamingMode.SSE},
    })) {
      // consume events
    }

    const multiParsed = parseRecordingsYaml(
      await fs.readFile(
        path.join(multiDir, STREAMING_RECORDINGS_FILE),
        'utf-8',
      ),
    );
    expect(multiParsed.recordings[0]?.llmRecording?.llmResponses).toHaveLength(
      4,
    );
    expect(
      multiParsed.recordings[0]?.llmRecording?.llmResponses?.[2]?.content
        ?.parts?.[0]?.functionCall?.name,
    ).toBe('rollDie');

    const replayPlugin = new ReplayPlugin();
    const multiReplayInv = createReplayInvocation({
      caseDir: multiDir,
      streamingMode: 'sse',
      agentNames: ['sseMultiAgent'],
      invocationId: 'inv-sse-multi-select',
    });
    await replayPlugin.beforeRunCallback({
      invocationContext: multiReplayInv.invocationContext,
    });
    const firstRecordedRequest =
      multiParsed.recordings[0]?.llmRecording?.llmRequest;
    expect(firstRecordedRequest).toBeDefined();
    if (firstRecordedRequest) {
      await expect(
        replayPlugin.beforeModelCallback({
          callbackContext: multiReplayInv.contexts['sseMultiAgent'],
          llmRequest: firstRecordedRequest,
        }),
      ).rejects.toSatisfy(
        (err: unknown) =>
          isReplayConfigError(err) &&
          err.message.includes('substantive non-partial responses') &&
          err.message.includes('model-level streaming replay'),
      );
    }
  });

  it('preserves already-set metadata on selected response while filling unset fields from trailing metadata chunks', async () => {
    const tempDir = await makeTempDir();
    await writeYamlRecordings(tempDir, [
      buildLlmRecording({
        llmResponses: [
          {
            content: {role: 'model', parts: [{text: 'Substantive answer'}]},
            partial: false,
            usageMetadata: {promptTokenCount: 4, totalTokenCount: 9},
          },
          {
            usageMetadata: {promptTokenCount: 99, totalTokenCount: 999},
            cacheMetadata: {fingerprint: 'fp-trailing', contentsCount: 1},
            avgLogprobs: -0.1,
            logprobsResult: {logProbabilitySum: -0.4},
            finishReason: FinishReason.STOP,
            partial: false,
          },
        ],
      }),
    ]);

    const plugin = new ReplayPlugin();
    const {invocationContext, contexts} = createReplayInvocation({
      caseDir: tempDir,
      invocationId: 'inv-merge-unset-metadata',
    });
    await plugin.beforeRunCallback({invocationContext});

    const response = await plugin.beforeModelCallback({
      callbackContext: contexts['agentA'],
      llmRequest: {
        model: 'gemini-flash-latest',
        contents: [{role: 'user', parts: [{text: 'hello'}]}],
        liveConnectConfig: {},
        toolsDict: {},
      },
    });
    expect(response?.usageMetadata).toEqual({
      promptTokenCount: 4,
      totalTokenCount: 9,
    });
    expect(response?.cacheMetadata).toEqual({
      fingerprint: 'fp-trailing',
      contentsCount: 1,
    });
    expect(response?.avgLogprobs).toBe(-0.1);
    expect(response?.logprobsResult).toEqual({logProbabilitySum: -0.4});
    expect(response?.finishReason).toBe(FinishReason.STOP);
  });

  it('honors undefined camelCase aliases, raises ReplayConfigError on invalid config, and cleans up state if config turns invalid mid-run', async () => {
    const tempDir = await makeTempDir();
    await writeYamlRecordings(
      tempDir,
      [buildToolRecording({response: {result: 'sse-alias'}})],
      STREAMING_RECORDINGS_FILE,
    );
    const plugin = new ReplayPlugin();

    const aliasSession = createSession({
      id: 'sess-alias',
      appName: 'replayApp',
      userId: 'user-1',
      state: {
        _adk_replay_config: {
          dir: tempDir,
          userMessageIndex: undefined,
          user_message_index: 0,
          streamingMode: undefined,
          streaming_mode: 'sse',
        },
      },
    });
    const aliasInv = new InvocationContext({
      invocationId: 'inv-replay-alias',
      agent: new LlmAgent({name: 'agentA', model: 'gemini-flash-latest'}),
      session: aliasSession,
      pluginManager: new PluginManager(),
    });
    await plugin.beforeRunCallback({invocationContext: aliasInv});
    await expect(
      plugin.beforeToolCallback({
        tool: new SpyTool(),
        toolArgs: {sides: 6},
        toolContext: new Context({invocationContext: aliasInv}),
      }),
    ).resolves.toEqual({result: 'sse-alias'});

    const badDirSession = createSession({
      id: 'sess-bad-dir',
      appName: 'replayApp',
      userId: 'user-1',
      state: {
        _adk_replay_config: {
          dir: `${tempDir}\0bad`,
          user_message_index: 0,
        },
      },
    });
    await expect(
      plugin.beforeRunCallback({
        invocationContext: new InvocationContext({
          invocationId: 'inv-bad-replay-dir',
          agent: new LlmAgent({name: 'agentA', model: 'gemini-flash-latest'}),
          session: badDirSession,
          pluginManager: new PluginManager(),
        }),
      }),
    ).rejects.toSatisfy(
      (err: unknown) =>
        isReplayConfigError(err) && /control characters/i.test(err.message),
    );

    const conflictSession = createSession({
      id: 'sess-conflict',
      appName: 'replayApp',
      userId: 'user-1',
      state: {
        _adk_replay_config: {
          dir: tempDir,
          user_message_index: 0,
          streamingMode: 'none',
          streaming_mode: 'sse',
        },
      },
    });
    await expect(
      plugin.beforeRunCallback({
        invocationContext: new InvocationContext({
          invocationId: 'inv-conflict-replay',
          agent: new LlmAgent({name: 'agentA', model: 'gemini-flash-latest'}),
          session: conflictSession,
          pluginManager: new PluginManager(),
        }),
      }),
    ).rejects.toSatisfy(
      (err: unknown) =>
        isReplayConfigError(err) &&
        /conflicting duplicate keys/i.test(err.message),
    );

    // Mutating _adk_replay_config to an invalid state before afterRunCallback still deletes invocation state.
    await writeYamlRecordings(tempDir, [buildToolRecording()]);
    const midInvalid = createReplayInvocation({
      caseDir: tempDir,
      invocationId: 'inv-mid-invalid-replay',
    });
    await plugin.beforeRunCallback({
      invocationContext: midInvalid.invocationContext,
    });
    midInvalid.invocationContext.session.state['_adk_replay_config'] = {
      dir: `${tempDir}\nbad`,
      user_message_index: 0,
    };
    await expect(
      plugin.afterRunCallback({
        invocationContext: midInvalid.invocationContext,
      }),
    ).rejects.toSatisfy((err: unknown) => isReplayConfigError(err));

    midInvalid.invocationContext.session.state['_adk_replay_config'] = {
      dir: tempDir,
      user_message_index: 0,
    };
    await expect(
      plugin.beforeToolCallback({
        tool: new SpyTool(),
        toolArgs: {sides: 6},
        toolContext: midInvalid.contexts['agentA'],
      }),
    ).rejects.toSatisfy(
      (err: unknown) =>
        isReplayConfigError(err) &&
        err.message.includes('Replay state not initialized'),
    );
  });
});
