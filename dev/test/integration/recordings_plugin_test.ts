/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  AgentTool,
  BaseLlm,
  type BaseLlmConnection,
  Context,
  createSession,
  FunctionTool,
  InMemoryRunner,
  InvocationContext,
  LlmAgent,
  type LlmRequest,
  type LlmResponse,
  logger,
  PluginManager,
} from '@google/adk';
import {Modality} from '@google/genai';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import {afterEach, describe, expect, it, vi} from 'vitest';
import {
  isRecordingsPlugin,
  RecordingsPlugin,
} from '../../src/integration/recordings_plugin.js';
import {parseRecordingsYaml} from '../../src/integration/recordings_yaml.js';

class ScriptedLlm extends BaseLlm {
  private callIndex = 0;

  constructor(private readonly responses: LlmResponse[]) {
    super({model: 'scripted-model'});
  }

  override async *generateContentAsync(
    _llmRequest: LlmRequest,
  ): AsyncGenerator<LlmResponse, void, void> {
    const response = this.responses[this.callIndex++];
    if (!response) {
      throw new Error('ScriptedLlm ran out of responses.');
    }
    yield response;
  }

  override async connect(): Promise<BaseLlmConnection> {
    throw new Error('connect is not used in this test.');
  }
}

async function createTestInvocationContext(options: {
  agentName?: string;
  invocationId?: string;
  state?: Record<string, unknown>;
}): Promise<InvocationContext> {
  const agent = new LlmAgent({
    name: options.agentName ?? 'recordingTestAgent',
    model: 'gemini-flash-latest',
  });
  const session = createSession({
    id: 'sess-1',
    appName: 'testApp',
    userId: 'user-1',
    state: options.state ?? {},
  });
  return new InvocationContext({
    invocationId: options.invocationId ?? 'inv-1',
    agent,
    session,
    pluginManager: new PluginManager(),
  });
}

describe('RecordingsPlugin', () => {
  const tempDirs: string[] = [];

  async function makeTempDir(): Promise<string> {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'adk-rec-plugin-'));
    tempDirs.push(dir);
    return dir;
  }

  afterEach(async () => {
    vi.restoreAllMocks();
    await Promise.all(
      tempDirs
        .splice(0)
        .map((dir) => fs.rm(dir, {recursive: true, force: true})),
    );
  });

  it('identifies instances with isRecordingsPlugin and uses default or custom name', () => {
    const defaultPlugin = new RecordingsPlugin();
    const customPlugin = new RecordingsPlugin({name: 'customRecordings'});

    expect(defaultPlugin.name).toBe('adk_recordings');
    expect(customPlugin.name).toBe('customRecordings');
    expect(isRecordingsPlugin(defaultPlugin)).toBe(true);
    expect(isRecordingsPlugin(customPlugin)).toBe(true);
    expect(isRecordingsPlugin({})).toBe(false);
    expect(isRecordingsPlugin(null)).toBe(false);
  });

  it('stays inert when _adk_recordings_config is missing or incomplete', async () => {
    const tempDir = await makeTempDir();
    const plugin = new RecordingsPlugin();

    const missingConfigCtx = await createTestInvocationContext({
      invocationId: 'inv-missing',
    });
    await plugin.beforeRunCallback({invocationContext: missingConfigCtx});
    await plugin.beforeModelCallback({
      callbackContext: new Context({invocationContext: missingConfigCtx}),
      llmRequest: {
        model: 'fake-model',
        contents: [],
        liveConnectConfig: {},
        toolsDict: {},
      },
    });
    await plugin.afterRunCallback({invocationContext: missingConfigCtx});

    const partialConfigs: Array<Record<string, unknown>> = [
      {dir: tempDir},
      {dir: '   ', user_message_index: 0},
      {user_message_index: 0},
      {dir: tempDir, user_message_index: -1},
      {dir: tempDir, user_message_index: 1.5},
      {dir: tempDir, user_message_index: '0'},
    ];
    for (const [idx, cfg] of partialConfigs.entries()) {
      const partialCtx = await createTestInvocationContext({
        invocationId: `inv-partial-${idx}`,
        state: {_adk_recordings_config: cfg},
      });
      await plugin.beforeRunCallback({invocationContext: partialCtx});
      await plugin.afterRunCallback({invocationContext: partialCtx});
    }

    const files = await fs.readdir(tempDir);
    expect(files).toEqual([]);
  });

  it('saves empty recordings on run completion when user_message_index is 0', async () => {
    const tempDir = await makeTempDir();
    const invocationContext = await createTestInvocationContext({
      state: {
        _adk_recordings_config: {
          dir: tempDir,
          user_message_index: 0,
          streaming_mode: 'none',
        },
      },
    });
    const plugin = new RecordingsPlugin();

    await plugin.beforeRunCallback({invocationContext});
    await plugin.afterRunCallback({invocationContext});

    const content = await fs.readFile(
      path.join(tempDir, 'generated-recordings.yaml'),
      'utf-8',
    );
    expect(parseRecordingsYaml(content)).toEqual({recordings: []});

    // State was cleaned up, so a subsequent callback without beforeRun throws.
    await expect(
      plugin.beforeModelCallback({
        callbackContext: new Context({invocationContext}),
        llmRequest: {
          model: 'fake-model',
          contents: [],
          liveConnectConfig: {},
          toolsDict: {},
        },
      }),
    ).rejects.toThrow('Recording state not initialized');
  });

  it('omits httpOptions, abortSignal, and toolsDict without mutating the live LlmRequest', async () => {
    const tempDir = await makeTempDir();
    const plugin = new RecordingsPlugin();
    const invocationContext = await createTestInvocationContext({
      agentName: 'agentA',
      state: {
        _adk_recordings_config: {
          dir: tempDir,
          user_message_index: 0,
        },
      },
    });
    const callbackContext = new Context({invocationContext});
    const dummyTool = new FunctionTool({
      name: 'rollDie',
      description: 'Roll a die.',
      execute: () => ({result: 4}),
    });
    const controller = new AbortController();
    const llmRequest: LlmRequest = {
      model: 'fake-model',
      contents: [{role: 'user', parts: [{text: 'roll a die'}]}],
      config: {
        temperature: 0.5,
        abortSignal: controller.signal,
        httpOptions: {
          headers: {Authorization: 'Bearer test-bearer-token'},
          baseUrl: 'https://proxy.example/?sig=test-signature',
          extraBody: {customToken: 'test-extra-body-key'},
        },
      },
      liveConnectConfig: {
        abortSignal: controller.signal,
        httpOptions: {
          headers: {Authorization: 'Bearer live-connect-secret'},
        },
        responseModalities: [Modality.TEXT],
      },
      toolsDict: {rollDie: dummyTool},
    };

    await plugin.beforeRunCallback({invocationContext});
    await plugin.beforeModelCallback({callbackContext, llmRequest});
    await plugin.afterModelCallback({
      callbackContext,
      llmResponse: {
        content: {role: 'model', parts: [{text: 'rolled a 4'}]},
      },
    });
    await plugin.afterRunCallback({invocationContext});

    const written = await fs.readFile(
      path.join(tempDir, 'generated-recordings.yaml'),
      'utf-8',
    );
    expect(written).not.toContain('http_options');
    expect(written).not.toContain('tools_dict');
    expect(written).not.toContain('abort_signal');
    expect(written).not.toContain('test-bearer-token');
    expect(written).not.toContain('test-signature');
    expect(written).not.toContain('test-extra-body-key');
    expect(written).not.toContain('live-connect-secret');
    expect(written).toContain('live_connect_config:');
    expect(written).toContain('response_modalities:');
    expect(written).toContain('fake-model');
    expect(written).toContain('roll a die');
    expect(written).toContain('rolled a 4');
    expect(written).toContain('temperature: 0.5');

    // Live request retains its runtime properties intact.
    expect(llmRequest.config?.httpOptions?.headers).toEqual({
      Authorization: 'Bearer test-bearer-token',
    });
    expect(llmRequest.liveConnectConfig.httpOptions?.headers).toEqual({
      Authorization: 'Bearer live-connect-secret',
    });
    expect(llmRequest.liveConnectConfig.abortSignal).toBe(controller.signal);
    expect(llmRequest.toolsDict['rollDie']).toBe(dummyTool);
  });

  it('accumulates streaming partial chunks and multiple non-partial responses across a single model call', async () => {
    const tempDir = await makeTempDir();
    const plugin = new RecordingsPlugin();
    const invocationContext = await createTestInvocationContext({
      agentName: 'streamAgent',
      state: {
        _adk_recordings_config: {
          dir: tempDir,
          userMessageIndex: 1,
          streamingMode: 'sse',
        },
      },
    });
    const callbackContext = new Context({invocationContext});
    const req1: LlmRequest = {
      model: 'fake-model',
      contents: [{role: 'user', parts: [{text: 'first'}]}],
      liveConnectConfig: {},
      toolsDict: {},
    };
    const req2: LlmRequest = {
      model: 'fake-model',
      contents: [{role: 'user', parts: [{text: 'second'}]}],
      liveConnectConfig: {},
      toolsDict: {},
    };

    await plugin.beforeRunCallback({invocationContext});
    await plugin.beforeModelCallback({callbackContext, llmRequest: req1});
    await plugin.afterModelCallback({
      callbackContext,
      llmResponse: {
        content: {role: 'model', parts: [{text: 'chunk 1 '}]},
        partial: true,
      },
    });
    await plugin.afterModelCallback({
      callbackContext,
      llmResponse: {
        content: {role: 'model', parts: [{text: 'chunk 2'}]},
        partial: false,
      },
    });
    await plugin.afterModelCallback({
      callbackContext,
      llmResponse: {
        content: {
          role: 'model',
          parts: [
            {
              functionCall: {
                id: 'fc-stream',
                name: 'rollDie',
                args: {sides: 6},
              },
            },
          ],
        },
        partial: false,
      },
    });
    await plugin.afterModelCallback({
      callbackContext,
      llmResponse: {
        usageMetadata: {totalTokenCount: 14},
        partial: false,
        turnComplete: true,
      },
    });
    await plugin.beforeModelCallback({callbackContext, llmRequest: req2});
    await plugin.afterModelCallback({
      callbackContext,
      llmResponse: {
        content: {role: 'model', parts: [{text: 'final second'}]},
      },
    });
    await plugin.afterRunCallback({invocationContext});

    const written = await fs.readFile(
      path.join(tempDir, 'generated-recordings-sse.yaml'),
      'utf-8',
    );
    const parsed = parseRecordingsYaml(written);
    expect(parsed.recordings).toHaveLength(2);
    expect(parsed.recordings[0]?.userMessageIndex).toBe(1);
    expect(parsed.recordings[0]?.llmRecording?.llmResponses).toHaveLength(4);
    expect(
      parsed.recordings[0]?.llmRecording?.llmResponses?.[2]?.content?.parts?.[0]
        ?.functionCall?.name,
    ).toBe('rollDie');
    expect(parsed.recordings[1]?.llmRecording?.llmResponses).toHaveLength(1);
  });

  it('records tool calls, normalizes non-plain-object results, and handles missing functionCallId', async () => {
    class OrderStatus {
      constructor(readonly status: string) {}
    }

    const tempDir = await makeTempDir();
    const plugin = new RecordingsPlugin();
    const invocationContext = await createTestInvocationContext({
      agentName: 'toolAgent',
      state: {
        _adk_recordings_config: {
          dir: tempDir,
          user_message_index: 0,
        },
      },
    });
    const tool = new FunctionTool({
      name: 'lookupItem',
      description: 'Look up an item.',
      execute: () => 'ok',
    });

    await plugin.beforeRunCallback({invocationContext});

    // Missing functionCallId skips safely without throwing.
    const noIdCtx = new Context({invocationContext});
    await plugin.beforeToolCallback({
      tool,
      toolArgs: {id: '1'},
      toolContext: noIdCtx,
    });
    await plugin.afterToolCallback({
      tool,
      toolArgs: {id: '1'},
      toolContext: noIdCtx,
      result: {ignored: true},
    });

    // Primitive result is wrapped in {result}.
    const primitiveCtx = new Context({
      invocationContext,
      functionCallId: 'fc-primitive',
    });
    await plugin.beforeToolCallback({
      tool,
      toolArgs: {query: 'scalar'},
      toolContext: primitiveCtx,
    });
    await plugin.afterToolCallback({
      tool,
      toolArgs: {query: 'scalar'},
      toolContext: primitiveCtx,
      result: 'scalarValue',
    });

    // Array result is wrapped in {results} matching core normalization.
    const arrayCtx = new Context({
      invocationContext,
      functionCallId: 'fc-array',
    });
    await plugin.beforeToolCallback({
      tool,
      toolArgs: {query: 'list'},
      toolContext: arrayCtx,
    });
    await plugin.afterToolCallback({
      tool,
      toolArgs: {query: 'list'},
      toolContext: arrayCtx,
      result: ['a', 'b'],
    });

    // Plain object result is kept verbatim.
    const plainCtx = new Context({
      invocationContext,
      functionCallId: 'fc-plain',
    });
    await plugin.beforeToolCallback({
      tool,
      toolArgs: {query: 'obj'},
      toolContext: plainCtx,
    });
    await plugin.afterToolCallback({
      tool,
      toolArgs: {query: 'obj'},
      toolContext: plainCtx,
      result: {status: 'ok'},
    });

    // Class instance result is serialized as a plain object without {result} wrapping.
    const classCtx = new Context({
      invocationContext,
      functionCallId: 'fc-class',
    });
    await plugin.beforeToolCallback({
      tool,
      toolArgs: {query: 'classInstance'},
      toolContext: classCtx,
    });
    await plugin.afterToolCallback({
      tool,
      toolArgs: {query: 'classInstance'},
      toolContext: classCtx,
      result: new OrderStatus('shipped'),
    });

    await plugin.afterRunCallback({invocationContext});

    const parsed = parseRecordingsYaml(
      await fs.readFile(
        path.join(tempDir, 'generated-recordings.yaml'),
        'utf-8',
      ),
    );
    expect(parsed.recordings).toHaveLength(4);
    expect(parsed.recordings[0]?.toolRecording?.toolResponse?.response).toEqual(
      {
        result: 'scalarValue',
      },
    );
    expect(parsed.recordings[1]?.toolRecording?.toolResponse?.response).toEqual(
      {
        results: ['a', 'b'],
      },
    );
    expect(parsed.recordings[2]?.toolRecording?.toolResponse?.response).toEqual(
      {
        status: 'ok',
      },
    );
    expect(parsed.recordings[3]?.toolRecording?.toolResponse?.response).toEqual(
      {
        status: 'shipped',
      },
    );
  });

  it('skips incomplete LLM and tool recordings and validates state in onToolErrorCallback', async () => {
    const tempDir = await makeTempDir();
    const plugin = new RecordingsPlugin();
    const invocationContext = await createTestInvocationContext({
      agentName: 'agentA',
      state: {
        _adk_recordings_config: {
          dir: tempDir,
          user_message_index: 0,
        },
      },
    });
    const tool = new FunctionTool({
      name: 'failingTool',
      description: 'Fails at runtime.',
      execute: () => ({}),
    });
    const callbackContext = new Context({invocationContext});
    const toolContext = new Context({
      invocationContext,
      functionCallId: 'fc-err',
    });

    await expect(
      plugin.onToolErrorCallback({
        tool,
        toolArgs: {},
        toolContext,
        error: new Error('not initialized yet'),
      }),
    ).rejects.toThrow('Recording state not initialized');

    await plugin.beforeRunCallback({invocationContext});
    await plugin.beforeModelCallback({
      callbackContext,
      llmRequest: {
        model: 'fake-model',
        contents: [],
        liveConnectConfig: {},
        toolsDict: {},
      },
    });
    await plugin.beforeToolCallback({
      tool,
      toolArgs: {input: 'bad'},
      toolContext,
    });
    await plugin.onToolErrorCallback({
      tool,
      toolArgs: {input: 'bad'},
      toolContext,
      error: new Error('tool exploded'),
    });
    await plugin.afterRunCallback({invocationContext});

    const parsed = parseRecordingsYaml(
      await fs.readFile(
        path.join(tempDir, 'generated-recordings.yaml'),
        'utf-8',
      ),
    );
    expect(parsed.recordings).toEqual([]);
  });

  it('appends to existing recordings and falls back to empty when existing file is corrupt', async () => {
    const tempDir = await makeTempDir();
    const recordingsPath = path.join(tempDir, 'generated-recordings.yaml');
    await fs.writeFile(
      recordingsPath,
      `recordings:
  - user_message_index: 0
    agent_name: existingAgent
    tool_recording:
      tool_call:
        id: fc-0
        name: existingTool
        args: {}
      tool_response:
        id: fc-0
        name: existingTool
        response:
          ok: true
`,
      'utf-8',
    );

    const plugin = new RecordingsPlugin();
    const tool = new FunctionTool({
      name: 'nextTool',
      description: 'Next tool.',
      execute: () => ({done: true}),
    });
    const turn1Ctx = await createTestInvocationContext({
      invocationId: 'inv-turn-1',
      agentName: 'nextAgent',
      state: {
        _adk_recordings_config: {
          dir: tempDir,
          user_message_index: 1,
        },
      },
    });
    const toolCtx1 = new Context({
      invocationContext: turn1Ctx,
      functionCallId: 'fc-1',
    });
    await plugin.beforeRunCallback({invocationContext: turn1Ctx});
    await plugin.beforeToolCallback({
      tool,
      toolArgs: {step: 1},
      toolContext: toolCtx1,
    });
    await plugin.afterToolCallback({
      tool,
      toolArgs: {step: 1},
      toolContext: toolCtx1,
      result: {done: true},
    });
    await plugin.afterRunCallback({invocationContext: turn1Ctx});

    const appended = parseRecordingsYaml(
      await fs.readFile(recordingsPath, 'utf-8'),
    );
    expect(appended.recordings).toHaveLength(2);
    expect(appended.recordings[0]?.agentName).toBe('existingAgent');
    expect(appended.recordings[1]?.agentName).toBe('nextAgent');

    // Corrupt existing YAML falls back to empty recordings and logs an error.
    await fs.writeFile(recordingsPath, 'tool_recordings: invalid', 'utf-8');
    const errorSpy = vi.spyOn(logger, 'error').mockImplementation(() => {});
    const turn2Ctx = await createTestInvocationContext({
      invocationId: 'inv-turn-2',
      agentName: 'recoveryAgent',
      state: {
        _adk_recordings_config: {
          dir: tempDir,
          user_message_index: 0,
        },
      },
    });
    await plugin.beforeRunCallback({invocationContext: turn2Ctx});
    await plugin.afterRunCallback({invocationContext: turn2Ctx});

    expect(errorSpy).toHaveBeenCalled();
    const recovered = parseRecordingsYaml(
      await fs.readFile(recordingsPath, 'utf-8'),
    );
    expect(recovered.recordings).toEqual([]);
  });

  it('surfaces unsupported streaming_mode and write errors while cleaning up state', async () => {
    const tempDir = await makeTempDir();
    const plugin = new RecordingsPlugin();

    const bidiCtx = await createTestInvocationContext({
      invocationId: 'inv-bidi',
      state: {
        _adk_recordings_config: {
          dir: tempDir,
          user_message_index: 0,
          streaming_mode: 'bidi',
        },
      },
    });
    await expect(
      plugin.beforeRunCallback({invocationContext: bidiCtx}),
    ).rejects.toThrow('Unsupported streaming mode: bidi');

    // Point dir at an existing regular file so writeRecordingsFile fails with ENOTDIR/EEXIST.
    const fileInsteadOfDir = path.join(tempDir, 'not-a-directory');
    await fs.writeFile(fileInsteadOfDir, 'occupant', 'utf-8');
    const writeErrCtx = await createTestInvocationContext({
      invocationId: 'inv-write-err',
      state: {
        _adk_recordings_config: {
          dir: fileInsteadOfDir,
          user_message_index: 0,
          streaming_mode: 'none',
        },
      },
    });

    await plugin.beforeRunCallback({invocationContext: writeErrCtx});
    await expect(
      plugin.afterRunCallback({invocationContext: writeErrCtx}),
    ).rejects.toThrow();

    // State is cleaned up even when saving throws.
    await expect(
      plugin.beforeModelCallback({
        callbackContext: new Context({invocationContext: writeErrCtx}),
        llmRequest: {
          model: 'fake-model',
          contents: [],
          liveConnectConfig: {},
          toolsDict: {},
        },
      }),
    ).rejects.toThrow('Recording state not initialized');
  });

  it('cleans up invocation state on run error', async () => {
    const tempDir = await makeTempDir();
    const plugin = new RecordingsPlugin();
    const invocationContext = await createTestInvocationContext({
      invocationId: 'inv-err',
      state: {
        _adk_recordings_config: {
          dir: tempDir,
          user_message_index: 0,
        },
      },
    });

    await plugin.beforeRunCallback({invocationContext});
    await plugin.onRunErrorCallback({
      invocationContext,
      error: new Error('run aborted'),
    });

    await expect(plugin.afterRunCallback({invocationContext})).rejects.toThrow(
      'Recording state not initialized',
    );
  });

  it('skips recording inside inner AgentTool runner while recording outer tool call', async () => {
    const tempDir = await makeTempDir();
    const innerTool = new FunctionTool({
      name: 'innerHelper',
      description: 'Runs inside the child agent.',
      execute: () => ({innerStatus: 'done'}),
    });
    const innerAgent = new LlmAgent({
      name: 'innerAgent',
      model: new ScriptedLlm([
        {
          content: {
            role: 'model',
            parts: [
              {
                functionCall: {
                  id: 'fc-inner-1',
                  name: 'innerHelper',
                  args: {},
                },
              },
            ],
          },
        },
        {
          content: {
            role: 'model',
            parts: [{text: 'inner finished'}],
          },
        },
      ]),
      tools: [innerTool],
    });
    const outerAgent = new LlmAgent({
      name: 'outerAgent',
      model: new ScriptedLlm([
        {
          content: {
            role: 'model',
            parts: [
              {
                functionCall: {
                  id: 'fc-outer-1',
                  name: 'innerAgent',
                  args: {request: 'delegate'},
                },
              },
            ],
          },
        },
        {
          content: {
            role: 'model',
            parts: [{text: 'outer finished'}],
          },
        },
      ]),
      tools: [new AgentTool({agent: innerAgent})],
    });

    const plugin = new RecordingsPlugin();
    const runner = new InMemoryRunner({
      agent: outerAgent,
      appName: 'agentToolApp',
      plugins: [plugin],
    });
    const session = await runner.sessionService.createSession({
      appName: 'agentToolApp',
      userId: 'user-1',
      state: {
        _adk_recordings_config: {
          dir: tempDir,
          user_message_index: 0,
          streaming_mode: 'none',
        },
      },
    });

    for await (const _ of runner.runAsync({
      userId: 'user-1',
      sessionId: session.id,
      newMessage: {role: 'user', parts: [{text: 'start'}]},
    })) {
      // consume events
    }

    const parsed = parseRecordingsYaml(
      await fs.readFile(
        path.join(tempDir, 'generated-recordings.yaml'),
        'utf-8',
      ),
    );
    expect(parsed.recordings.map((r) => r.agentName)).toEqual([
      'outerAgent',
      'outerAgent',
      'outerAgent',
    ]);
    expect(parsed.recordings[1]?.toolRecording?.toolCall?.name).toBe(
      'innerAgent',
    );
    expect(parsed.recordings[1]?.toolRecording?.toolResponse?.response).toEqual(
      {
        result: 'inner finished',
      },
    );
    expect(
      parsed.recordings.some(
        (r) => r.toolRecording?.toolCall?.name === 'innerHelper',
      ),
    ).toBe(false);
  });

  it('snapshots llmRequest, llmResponse, and tool payloads before downstream in-place mutations', async () => {
    const tempDir = await makeTempDir();
    const plugin = new RecordingsPlugin();
    const invocationContext = await createTestInvocationContext({
      agentName: 'snapshotAgent',
      invocationId: 'inv-snapshot',
      state: {
        _adk_recordings_config: {
          dir: tempDir,
          user_message_index: 0,
        },
      },
    });
    const callbackContext = new Context({invocationContext});
    const toolContext = new Context({
      invocationContext,
      functionCallId: 'fc-snap-1',
    });
    const controller = new AbortController();
    const liveTool = new FunctionTool({
      name: 'lookupItem',
      description: 'Look up an item.',
      execute: () => ({status: 'ok'}),
    });
    const llmRequest: LlmRequest = {
      model: 'gemini-flash-latest',
      contents: [{role: 'user', parts: [{text: 'original prompt'}]}],
      config: {
        systemInstruction: 'original system instruction',
        abortSignal: controller.signal,
        httpOptions: {
          headers: {Authorization: 'Bearer live-secret-token'},
        },
      },
      liveConnectConfig: {},
      toolsDict: {lookupItem: liveTool},
    };
    const llmResponse: LlmResponse = {
      content: {role: 'model', parts: [{text: 'original reply'}]},
    };
    const toolArgs: Record<string, unknown> = {itemId: 'original-id'};
    const toolResult: Record<string, unknown> = {status: 'original-status'};

    await plugin.beforeRunCallback({invocationContext});
    await plugin.beforeModelCallback({callbackContext, llmRequest});

    // Simulate downstream canonical callbacks or model preprocessing mutating
    // the live LlmRequest in place after the plugin hook.
    llmRequest.contents.push({
      role: 'user',
      parts: [{text: 'mutated downstream'}],
    });
    if (llmRequest.config) {
      llmRequest.config.systemInstruction = 'mutated system instruction';
    }

    await plugin.afterModelCallback({callbackContext, llmResponse});
    if (llmResponse.content?.parts?.[0]) {
      llmResponse.content.parts[0].text = 'mutated reply';
    }

    await plugin.beforeToolCallback({
      tool: liveTool,
      toolArgs,
      toolContext,
    });
    toolArgs['itemId'] = 'mutated-id';

    await plugin.afterToolCallback({
      tool: liveTool,
      toolArgs,
      toolContext,
      result: toolResult,
    });
    toolResult['status'] = 'mutated-status';

    await plugin.afterRunCallback({invocationContext});

    const yamlText = await fs.readFile(
      path.join(tempDir, 'generated-recordings.yaml'),
      'utf-8',
    );
    expect(yamlText).not.toContain('http_options');
    expect(yamlText).not.toContain('abort_signal');
    expect(yamlText).not.toContain('tools_dict');
    expect(yamlText).not.toContain('live-secret-token');

    const parsed = parseRecordingsYaml(yamlText);
    expect(parsed.recordings).toHaveLength(2);
    expect(parsed.recordings[0]?.llmRecording?.llmRequest?.contents).toEqual([
      {role: 'user', parts: [{text: 'original prompt'}]},
    ]);
    expect(
      parsed.recordings[0]?.llmRecording?.llmRequest?.config?.systemInstruction,
    ).toBe('original system instruction');
    expect(
      parsed.recordings[0]?.llmRecording?.llmResponses?.[0]?.content?.parts?.[0]
        ?.text,
    ).toBe('original reply');
    expect(parsed.recordings[1]?.toolRecording?.toolCall?.args).toEqual({
      itemId: 'original-id',
    });
    expect(parsed.recordings[1]?.toolRecording?.toolResponse?.response).toEqual(
      {
        status: 'original-status',
      },
    );
  });

  it('cleans up invocation state in afterRunCallback when _adk_recordings_config is cleared mid-run', async () => {
    const tempDir = await makeTempDir();
    const plugin = new RecordingsPlugin();
    const config = {dir: tempDir, user_message_index: 0};
    const invocationContext = await createTestInvocationContext({
      invocationId: 'inv-cleared-midrun',
      state: {_adk_recordings_config: config},
    });

    await plugin.beforeRunCallback({invocationContext});
    delete invocationContext.session.state['_adk_recordings_config'];
    await plugin.afterRunCallback({invocationContext});

    // Re-enabling config without another beforeRunCallback proves state was
    // deleted on the early-return path.
    invocationContext.session.state['_adk_recordings_config'] = config;
    await expect(
      plugin.beforeModelCallback({
        callbackContext: new Context({invocationContext}),
        llmRequest: {
          model: 'gemini-flash-latest',
          contents: [],
          liveConnectConfig: {},
          toolsDict: {},
        },
      }),
    ).rejects.toThrow('Recording state not initialized');
    expect(await fs.readdir(tempDir)).toEqual([]);
  });

  it('normalizes legacy llm_response entries to llm_responses when appending to an older file', async () => {
    const tempDir = await makeTempDir();
    const recordingsPath = path.join(tempDir, 'generated-recordings.yaml');
    await fs.writeFile(
      recordingsPath,
      `recordings:
  - user_message_index: 0
    agent_name: legacyAgent
    llm_recording:
      llm_request:
        model: gemini-flash-latest
        contents:
          - role: user
            parts:
              - text: old question
      llm_response:
        content:
          role: model
          parts:
            - text: old answer
`,
      'utf-8',
    );

    const plugin = new RecordingsPlugin();
    const invocationContext = await createTestInvocationContext({
      agentName: 'newAgent',
      invocationId: 'inv-append-legacy',
      state: {
        _adk_recordings_config: {
          dir: tempDir,
          user_message_index: 1,
        },
      },
    });
    const callbackContext = new Context({invocationContext});
    await plugin.beforeRunCallback({invocationContext});
    await plugin.beforeModelCallback({
      callbackContext,
      llmRequest: {
        model: 'gemini-flash-latest',
        contents: [{role: 'user', parts: [{text: 'new question'}]}],
        liveConnectConfig: {},
        toolsDict: {},
      },
    });
    await plugin.afterModelCallback({
      callbackContext,
      llmResponse: {
        content: {role: 'model', parts: [{text: 'new answer'}]},
      },
    });
    await plugin.afterRunCallback({invocationContext});

    const written = await fs.readFile(recordingsPath, 'utf-8');
    expect(written).not.toContain('llm_response:');
    const parsed = parseRecordingsYaml(written);
    expect(parsed.recordings).toHaveLength(2);
    expect(
      parsed.recordings[0]?.llmRecording?.llmResponses?.[0]?.content?.parts?.[0]
        ?.text,
    ).toBe('old answer');
    expect(
      parsed.recordings[1]?.llmRecording?.llmResponses?.[0]?.content?.parts?.[0]
        ?.text,
    ).toBe('new answer');
  });

  it('honors undefined camelCase aliases, rejects invalid config, and cleans up state if config becomes invalid mid-run', async () => {
    const tempDir = await makeTempDir();
    const plugin = new RecordingsPlugin();

    const aliasCtx = await createTestInvocationContext({
      invocationId: 'inv-alias',
      state: {
        _adk_recordings_config: {
          dir: tempDir,
          userMessageIndex: undefined,
          user_message_index: 0,
          streamingMode: undefined,
          streaming_mode: 'sse',
        },
      },
    });
    await plugin.beforeRunCallback({invocationContext: aliasCtx});
    await plugin.afterRunCallback({invocationContext: aliasCtx});
    expect(await fs.readdir(tempDir)).toEqual([
      'generated-recordings-sse.yaml',
    ]);

    const badDirCtx = await createTestInvocationContext({
      invocationId: 'inv-bad-dir',
      state: {
        _adk_recordings_config: {
          dir: `${tempDir}\0evil`,
          user_message_index: 0,
        },
      },
    });
    await expect(
      plugin.beforeRunCallback({invocationContext: badDirCtx}),
    ).rejects.toThrow(/control characters/i);

    const conflictCtx = await createTestInvocationContext({
      invocationId: 'inv-conflict',
      state: {
        _adk_recordings_config: {
          dir: tempDir,
          userMessageIndex: 0,
          user_message_index: 1,
        },
      },
    });
    await expect(
      plugin.beforeRunCallback({invocationContext: conflictCtx}),
    ).rejects.toThrow(/conflicting duplicate keys/i);

    // Mutating config to an invalid state before afterRunCallback still cleans up state.
    const midMutatedCtx = await createTestInvocationContext({
      invocationId: 'inv-mid-invalid',
      state: {
        _adk_recordings_config: {
          dir: tempDir,
          user_message_index: 0,
        },
      },
    });
    await plugin.beforeRunCallback({invocationContext: midMutatedCtx});
    midMutatedCtx.session.state['_adk_recordings_config'] = {
      dir: `${tempDir}\nbad`,
      user_message_index: 0,
    };
    await expect(
      plugin.afterRunCallback({invocationContext: midMutatedCtx}),
    ).rejects.toThrow(/control characters/i);

    midMutatedCtx.session.state['_adk_recordings_config'] = {
      dir: tempDir,
      user_message_index: 0,
    };
    await expect(
      plugin.beforeModelCallback({
        callbackContext: new Context({invocationContext: midMutatedCtx}),
        llmRequest: {
          model: 'gemini-flash-latest',
          contents: [],
          liveConnectConfig: {},
          toolsDict: {},
        },
      }),
    ).rejects.toThrow('Recording state not initialized');
  });
});
