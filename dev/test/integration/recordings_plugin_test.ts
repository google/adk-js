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
  Context,
  createSession,
  FunctionTool,
  InMemoryRunner,
  InMemorySessionService,
  InvocationContext,
  LlmAgent,
  type LlmRequest,
  type LlmResponse,
  logger,
  PluginManager,
} from '@google/adk';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';
import {
  isRecordingsPlugin,
  RecordingsPlugin,
} from '../../src/integration/recordings_plugin.js';
import {readRecordingsFile} from '../../src/integration/recordings_yaml.js';

class ScriptedLlm extends BaseLlm {
  constructor(private readonly handler: (req: LlmRequest) => LlmResponse[]) {
    super({model: 'gemini-flash-latest'});
  }

  override async *generateContentAsync(
    llmRequest: LlmRequest,
  ): AsyncGenerator<LlmResponse, void, void> {
    for (const response of this.handler(llmRequest)) {
      yield response;
    }
  }

  override async connect(): Promise<BaseLlmConnection> {
    throw new Error('Live connect is not used in this test.');
  }
}

class StubPlugin extends BasePlugin {
  constructor() {
    super('stubPlugin');
  }
}

async function createTestInvocationContext(options: {
  agentName?: string;
  invocationId?: string;
  recordingsConfig?: Record<string, unknown>;
}): Promise<{invocationContext: InvocationContext; callbackContext: Context}> {
  const sessionService = new InMemorySessionService();
  const session = createSession({
    id: `sess-${options.invocationId ?? '1'}`,
    appName: 'recordingsTestApp',
    userId: 'user-1',
    state:
      options.recordingsConfig !== undefined
        ? {_adk_recordings_config: options.recordingsConfig}
        : {},
  });
  const agent = new LlmAgent({
    name: options.agentName ?? 'recordingTestAgent',
    model: 'gemini-flash-latest',
  });
  const invocationContext = new InvocationContext({
    invocationId: options.invocationId ?? 'inv-1',
    agent,
    session,
    sessionService,
    pluginManager: new PluginManager([]),
  });
  return {
    invocationContext,
    callbackContext: new Context({invocationContext}),
  };
}

describe('RecordingsPlugin', () => {
  let tempDir: string;

  beforeEach(async () => {
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'adk-rec-plugin-'));
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await fs.rm(tempDir, {recursive: true, force: true});
  });

  it('exposes isRecordingsPlugin guard and configures default and custom plugin names', () => {
    const defaultPlugin = new RecordingsPlugin();
    const customPlugin = new RecordingsPlugin({name: 'customRecorder'});

    expect(defaultPlugin.name).toBe('adk_recordings');
    expect(customPlugin.name).toBe('customRecorder');
    expect(isRecordingsPlugin(defaultPlugin)).toBe(true);
    expect(isRecordingsPlugin(customPlugin)).toBe(true);
    expect(isRecordingsPlugin(new StubPlugin())).toBe(false);
    expect(isRecordingsPlugin({})).toBe(false);
    expect(isRecordingsPlugin(null)).toBe(false);
  });

  it('remains inert when _adk_recordings_config is absent or partial', async () => {
    const plugin = new RecordingsPlugin();
    const noConfig = await createTestInvocationContext({
      invocationId: 'inv-none',
    });
    await expect(
      plugin.beforeRunCallback({invocationContext: noConfig.invocationContext}),
    ).resolves.toBeUndefined();
    await expect(
      plugin.afterRunCallback({invocationContext: noConfig.invocationContext}),
    ).resolves.toBeUndefined();

    const partialConfig = await createTestInvocationContext({
      invocationId: 'inv-partial',
      recordingsConfig: {dir: tempDir},
    });
    await plugin.beforeRunCallback({
      invocationContext: partialConfig.invocationContext,
    });
    await plugin.beforeModelCallback({
      callbackContext: partialConfig.callbackContext,
      llmRequest: {
        model: 'gemini-flash-latest',
        contents: [{role: 'user', parts: [{text: 'hi'}]}],
        liveConnectConfig: {},
        toolsDict: {},
      },
    });
    await plugin.afterRunCallback({
      invocationContext: partialConfig.invocationContext,
    });

    expect(await fs.readdir(tempDir)).toEqual([]);
  });

  it('handles user_message_index 0 and camelCase config keys', async () => {
    const plugin = new RecordingsPlugin();
    const {invocationContext, callbackContext} =
      await createTestInvocationContext({
        recordingsConfig: {
          dir: tempDir,
          userMessageIndex: 0,
        },
      });

    await plugin.beforeRunCallback({invocationContext});
    await plugin.beforeModelCallback({
      callbackContext,
      llmRequest: {
        model: 'gemini-flash-latest',
        contents: [{role: 'user', parts: [{text: 'turn zero'}]}],
        liveConnectConfig: {},
        toolsDict: {},
      },
    });
    await plugin.afterModelCallback({
      callbackContext,
      llmResponse: {
        content: {role: 'model', parts: [{text: 'answer zero'}]},
        partial: false,
      },
    });
    await plugin.afterRunCallback({invocationContext});

    const loaded = await readRecordingsFile(
      path.join(tempDir, 'generated-recordings.yaml'),
    );
    expect(loaded.recordings).toHaveLength(1);
    expect(loaded.recordings[0].userMessageIndex).toBe(0);
  });

  it('omits httpOptions, abortSignal, and toolsDict without mutating live requests', async () => {
    const plugin = new RecordingsPlugin();
    const {invocationContext, callbackContext} =
      await createTestInvocationContext({
        agentName: 'agentA',
        recordingsConfig: {
          dir: tempDir,
          user_message_index: 0,
          streaming_mode: 'none',
        },
      });
    const abortController = new AbortController();
    const helperTool = new FunctionTool({
      name: 'rollDie',
      description: 'Rolls a die.',
      execute: async () => ({result: 4}),
    });
    const llmRequest: LlmRequest = {
      model: 'gemini-flash-latest',
      contents: [{role: 'user', parts: [{text: 'roll a die'}]}],
      config: {
        temperature: 0.5,
        httpOptions: {
          headers: {Authorization: 'Bearer test-bearer-token'},
          baseUrl: 'https://proxy.example/?sig=test-signature',
          extraBody: {apiKey: 'test-extra-body-key'},
        },
        abortSignal: abortController.signal,
      },
      liveConnectConfig: {
        httpOptions: {
          headers: {Authorization: 'Bearer live-secret-token'},
        },
        abortSignal: abortController.signal,
      },
      toolsDict: {rollDie: helperTool},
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
      'utf8',
    );
    expect(written).not.toContain('http_options');
    expect(written).not.toContain('abort_signal');
    expect(written).not.toContain('tools_dict');
    expect(written).not.toContain('test-bearer-token');
    expect(written).not.toContain('live-secret-token');
    expect(written).not.toContain('test-signature');
    expect(written).not.toContain('test-extra-body-key');
    expect(written).toContain('gemini-flash-latest');
    expect(written).toContain('roll a die');
    expect(written).toContain('rolled a 4');
    expect(written).toContain('temperature: 0.5');

    // Live request was not mutated.
    expect(llmRequest.config?.httpOptions?.headers).toEqual({
      Authorization: 'Bearer test-bearer-token',
    });
    expect(llmRequest.config?.abortSignal).toBe(abortController.signal);
    expect(llmRequest.liveConnectConfig.httpOptions?.headers).toEqual({
      Authorization: 'Bearer live-secret-token',
    });
    expect(llmRequest.toolsDict['rollDie']).toBe(helperTool);
  });

  it('accumulates partial chunks and multiple non-partial llmResponses in one turn', async () => {
    const plugin = new RecordingsPlugin();
    const {invocationContext, callbackContext} =
      await createTestInvocationContext({
        recordingsConfig: {
          dir: tempDir,
          user_message_index: 0,
          streaming_mode: 'sse',
        },
      });

    await plugin.beforeRunCallback({invocationContext});
    await plugin.beforeModelCallback({
      callbackContext,
      llmRequest: {
        model: 'gemini-flash-latest',
        contents: [{role: 'user', parts: [{text: 'stream please'}]}],
        liveConnectConfig: {},
        toolsDict: {},
      },
    });
    await plugin.afterModelCallback({
      callbackContext,
      llmResponse: {
        content: {role: 'model', parts: [{text: 'Hel'}]},
        partial: true,
      },
    });
    await plugin.afterModelCallback({
      callbackContext,
      llmResponse: {
        content: {role: 'model', parts: [{text: 'Hello'}]},
        partial: false,
      },
    });
    await plugin.afterModelCallback({
      callbackContext,
      llmResponse: {
        content: {
          role: 'model',
          parts: [{functionCall: {id: 'fc-1', name: 'echo', args: {x: 1}}}],
        },
        partial: false,
      },
    });
    await plugin.afterModelCallback({
      callbackContext,
      llmResponse: {
        usageMetadata: {totalTokenCount: 12},
        partial: false,
      },
    });
    await plugin.afterRunCallback({invocationContext});

    const loaded = await readRecordingsFile(
      path.join(tempDir, 'generated-recordings-sse.yaml'),
    );
    expect(loaded.recordings).toHaveLength(1);
    expect(loaded.recordings[0].llmRecording?.llmResponses).toHaveLength(4);
    expect(
      loaded.recordings[0].llmRecording?.llmResponses?.[3]?.usageMetadata,
    ).toEqual({totalTokenCount: 12});
  });

  it('normalizes tool payloads and skips tool calls lacking functionCallId', async () => {
    const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => {});
    const plugin = new RecordingsPlugin();
    const {invocationContext} = await createTestInvocationContext({
      recordingsConfig: {dir: tempDir, user_message_index: 0},
    });
    const tool = new FunctionTool({
      name: 'lookupItem',
      description: 'Looks up item.',
      execute: async () => ({}),
    });
    const noIdContext = new Context({invocationContext});

    await plugin.beforeRunCallback({invocationContext});
    await plugin.beforeToolCallback({
      tool,
      toolArgs: {id: 1},
      toolContext: noIdContext,
    });
    await plugin.afterToolCallback({
      tool,
      toolArgs: {id: 1},
      toolContext: noIdContext,
      result: {ignored: true},
    });
    expect(warnSpy).toHaveBeenCalledTimes(2);
    await plugin.afterRunCallback({invocationContext});

    class CustomBox {
      readonly value = 7;
    }

    let step = 0;
    const llm = new ScriptedLlm(() => {
      step++;
      if (step === 1) {
        return [
          {
            content: {
              role: 'model',
              parts: [
                {
                  functionCall: {
                    id: 'fc-scalar',
                    name: 'scalarTool',
                    args: {mode: 'scalar'},
                  },
                },
                {
                  functionCall: {
                    id: 'fc-array',
                    name: 'arrayTool',
                    args: {mode: 'array'},
                  },
                },
                {
                  functionCall: {
                    id: 'fc-map',
                    name: 'mapTool',
                    args: {mode: 'map'},
                  },
                },
                {
                  functionCall: {
                    id: 'fc-class',
                    name: 'classTool',
                    args: {mode: 'class'},
                  },
                },
              ],
            },
          },
        ];
      }
      return [{content: {role: 'model', parts: [{text: 'done'}]}}];
    });

    const agent = new LlmAgent({
      name: 'toolNormAgent',
      model: llm,
      tools: [
        new FunctionTool({
          name: 'scalarTool',
          description: 'Returns scalar',
          execute: async () => 'plainText',
        }),
        new FunctionTool({
          name: 'arrayTool',
          description: 'Returns array',
          execute: async () => ['a', 'b'],
        }),
        new FunctionTool({
          name: 'mapTool',
          description: 'Returns Map',
          execute: async () => new Map([['k', 'v']]),
        }),
        new FunctionTool({
          name: 'classTool',
          description: 'Returns class instance',
          execute: async () => new CustomBox(),
        }),
      ],
    });
    const runner = new InMemoryRunner({
      agent,
      appName: 'toolNormApp',
      plugins: [plugin],
    });
    const session = await runner.sessionService.createSession({
      appName: 'toolNormApp',
      userId: 'user-1',
      state: {
        _adk_recordings_config: {dir: tempDir, user_message_index: 0},
      },
    });
    for await (const _ of runner.runAsync({
      userId: 'user-1',
      sessionId: session.id,
      newMessage: {role: 'user', parts: [{text: 'run tools'}]},
    })) {
      // drain
    }

    const loaded = await readRecordingsFile(
      path.join(tempDir, 'generated-recordings.yaml'),
    );
    const toolEntries = loaded.recordings.filter((r) => r.toolRecording);
    expect(toolEntries).toHaveLength(4);
    expect(toolEntries[0].toolRecording?.toolResponse?.response).toEqual({
      result: 'plainText',
    });
    expect(toolEntries[1].toolRecording?.toolResponse?.response).toEqual({
      results: ['a', 'b'],
    });
    expect(toolEntries[2].toolRecording?.toolResponse?.response).toEqual({
      k: 'v',
    });
    expect(toolEntries[3].toolRecording?.toolResponse?.response).toEqual({
      value: 7,
    });
  });

  it('guards onToolErrorCallback when recording state is uninitialized', async () => {
    const plugin = new RecordingsPlugin();
    const {invocationContext} = await createTestInvocationContext({
      recordingsConfig: {dir: tempDir, user_message_index: 0},
    });
    const tool = new FunctionTool({
      name: 'failTool',
      description: 'Fails.',
      execute: async () => ({}),
    });
    const toolContext = new Context({
      invocationContext,
      functionCallId: 'fc-err',
    });

    await expect(
      plugin.onToolErrorCallback({
        tool,
        toolArgs: {},
        toolContext,
        error: new Error('boom'),
      }),
    ).rejects.toThrow('Recording state not initialized');

    await plugin.beforeRunCallback({invocationContext});
    await expect(
      plugin.onToolErrorCallback({
        tool,
        toolArgs: {},
        toolContext,
        error: new Error('boom'),
      }),
    ).resolves.toBeUndefined();
    await plugin.afterRunCallback({invocationContext});
  });

  it('appends to existing recordings, promotes legacy llm_response, and recovers from corrupt YAML', async () => {
    const filePath = path.join(tempDir, 'generated-recordings.yaml');
    await fs.writeFile(
      filePath,
      [
        'recordings:',
        '  - user_message_index: 0',
        '    agent_name: existingAgent',
        '    llm_recording:',
        '      llm_request:',
        '        model: gemini-flash-latest',
        '        contents: []',
        '      llm_response:',
        '        content:',
        '          role: model',
        '          parts:',
        '            - text: legacy reply',
        '',
      ].join('\n'),
      'utf8',
    );

    const plugin = new RecordingsPlugin();
    const first = await createTestInvocationContext({
      invocationId: 'inv-append',
      agentName: 'newAgent',
      recordingsConfig: {dir: tempDir, user_message_index: 1},
    });
    await plugin.beforeRunCallback({
      invocationContext: first.invocationContext,
    });
    await plugin.beforeModelCallback({
      callbackContext: first.callbackContext,
      llmRequest: {
        model: 'gemini-flash-latest',
        contents: [{role: 'user', parts: [{text: 'turn 1'}]}],
        liveConnectConfig: {},
        toolsDict: {},
      },
    });
    await plugin.afterModelCallback({
      callbackContext: first.callbackContext,
      llmResponse: {content: {role: 'model', parts: [{text: 'turn 1 reply'}]}},
    });
    await plugin.afterRunCallback({invocationContext: first.invocationContext});

    const rawAfterAppend = await fs.readFile(filePath, 'utf8');
    expect(rawAfterAppend).not.toContain('llm_response:');
    const loadedAfterAppend = await readRecordingsFile(filePath);
    expect(loadedAfterAppend.recordings).toHaveLength(2);
    expect(
      loadedAfterAppend.recordings[0].llmRecording?.llmResponses?.[0]?.content
        ?.parts?.[0]?.text,
    ).toBe('legacy reply');

    // Corrupt existing file falls back to empty with error log.
    const errorSpy = vi.spyOn(logger, 'error').mockImplementation(() => {});
    await fs.writeFile(
      filePath,
      'recordings:\n  - invalid_field: true\n',
      'utf8',
    );
    const second = await createTestInvocationContext({
      invocationId: 'inv-corrupt',
      recordingsConfig: {dir: tempDir, user_message_index: 0},
    });
    await plugin.beforeRunCallback({
      invocationContext: second.invocationContext,
    });
    await plugin.afterRunCallback({
      invocationContext: second.invocationContext,
    });

    expect(errorSpy).toHaveBeenCalled();
    expect(errorSpy).toHaveBeenCalledWith(
      expect.stringContaining('overwritten'),
    );
    const recovered = await readRecordingsFile(filePath);
    expect(recovered.recordings).toEqual([]);
  });

  it('rejects unsupported streaming modes and surfaces write errors while cleaning up state', async () => {
    const plugin = new RecordingsPlugin();

    const bidi = await createTestInvocationContext({
      invocationId: 'inv-bidi',
      recordingsConfig: {
        dir: tempDir,
        user_message_index: 0,
        streaming_mode: 'bidi',
      },
    });
    await expect(
      plugin.beforeRunCallback({invocationContext: bidi.invocationContext}),
    ).rejects.toThrow('Unsupported streaming mode: bidi');

    // Make target file path a directory so fs.rename fails with EISDIR.
    const failingDir = path.join(tempDir, 'failingCase');
    await fs.mkdir(path.join(failingDir, 'generated-recordings.yaml'), {
      recursive: true,
    });
    const errorSpy = vi.spyOn(logger, 'error').mockImplementation(() => {});
    const failing = await createTestInvocationContext({
      invocationId: 'inv-write-fail',
      recordingsConfig: {dir: failingDir, user_message_index: 0},
    });
    await plugin.beforeRunCallback({
      invocationContext: failing.invocationContext,
    });
    await expect(
      plugin.afterRunCallback({invocationContext: failing.invocationContext}),
    ).rejects.toThrow();
    expect(errorSpy).toHaveBeenCalled();

    // State must have been cleaned up even though write failed.
    await expect(
      plugin.beforeModelCallback({
        callbackContext: failing.callbackContext,
        llmRequest: {
          model: 'gemini-flash-latest',
          contents: [],
          liveConnectConfig: {},
          toolsDict: {},
        },
      }),
    ).rejects.toThrow('Recording state not initialized');
  });

  it('cleans up per-invocation state on onRunErrorCallback and mid-run config clear/invalidation', async () => {
    const plugin = new RecordingsPlugin();

    const runError = await createTestInvocationContext({
      invocationId: 'inv-err',
      recordingsConfig: {dir: tempDir, user_message_index: 0},
    });
    await plugin.beforeRunCallback({
      invocationContext: runError.invocationContext,
    });
    await plugin.onRunErrorCallback({
      invocationContext: runError.invocationContext,
      error: new Error('run aborted'),
    });
    await expect(
      plugin.beforeModelCallback({
        callbackContext: runError.callbackContext,
        llmRequest: {
          model: 'gemini-flash-latest',
          contents: [],
          liveConnectConfig: {},
          toolsDict: {},
        },
      }),
    ).rejects.toThrow('Recording state not initialized');

    // Clear config mid-run, finish run, then restore config: state must have been evicted.
    const cleared = await createTestInvocationContext({
      invocationId: 'inv-clear',
      recordingsConfig: {dir: tempDir, user_message_index: 0},
    });
    await plugin.beforeRunCallback({
      invocationContext: cleared.invocationContext,
    });
    delete cleared.invocationContext.session.state['_adk_recordings_config'];
    await plugin.afterRunCallback({
      invocationContext: cleared.invocationContext,
    });
    cleared.invocationContext.session.state['_adk_recordings_config'] = {
      dir: tempDir,
      user_message_index: 0,
    };
    await expect(
      plugin.beforeModelCallback({
        callbackContext: cleared.callbackContext,
        llmRequest: {
          model: 'gemini-flash-latest',
          contents: [],
          liveConnectConfig: {},
          toolsDict: {},
        },
      }),
    ).rejects.toThrow('Recording state not initialized');
  });

  it('snapshots payloads at callback time so downstream mutations do not alter saved recordings', async () => {
    const plugin = new RecordingsPlugin();
    const {invocationContext, callbackContext} =
      await createTestInvocationContext({
        recordingsConfig: {dir: tempDir, user_message_index: 0},
      });
    const tool = new FunctionTool({
      name: 'mutateCheck',
      description: 'Tool',
      execute: async () => ({}),
    });
    const toolContext = new Context({
      invocationContext,
      functionCallId: 'fc-mut',
    });

    const promptPart = {text: 'original prompt'};
    const requestConfig = {temperature: 0.3};
    const llmRequest: LlmRequest = {
      model: 'gemini-flash-latest',
      contents: [{role: 'user', parts: [promptPart]}],
      config: requestConfig,
      liveConnectConfig: {},
      toolsDict: {},
    };
    const responsePart = {text: 'original response'};
    const llmResponse: LlmResponse = {
      content: {role: 'model', parts: [responsePart]},
      partial: false,
    };
    const toolArgs: Record<string, unknown> = {query: 'originalArg'};
    const toolResult: Record<string, unknown> = {answer: 'originalResult'};

    await plugin.beforeRunCallback({invocationContext});
    await plugin.beforeModelCallback({callbackContext, llmRequest});
    promptPart.text = 'mutated prompt';
    requestConfig.temperature = 0.9;

    await plugin.afterModelCallback({callbackContext, llmResponse});
    responsePart.text = 'mutated response';

    await plugin.beforeToolCallback({tool, toolArgs, toolContext});
    toolArgs['query'] = 'mutatedArg';

    await plugin.afterToolCallback({
      tool,
      toolArgs,
      toolContext,
      result: toolResult,
    });
    toolResult['answer'] = 'mutatedResult';

    await plugin.afterRunCallback({invocationContext});

    const loaded = await readRecordingsFile(
      path.join(tempDir, 'generated-recordings.yaml'),
    );
    expect(
      loaded.recordings[0].llmRecording?.llmRequest?.contents[0]?.parts?.[0]
        ?.text,
    ).toBe('original prompt');
    expect(
      loaded.recordings[0].llmRecording?.llmRequest?.config?.temperature,
    ).toBe(0.3);
    expect(
      loaded.recordings[0].llmRecording?.llmResponses?.[0]?.content?.parts?.[0]
        ?.text,
    ).toBe('original response');
    expect(loaded.recordings[1].toolRecording?.toolCall?.args).toEqual({
      query: 'originalArg',
    });
    expect(loaded.recordings[1].toolRecording?.toolResponse?.response).toEqual({
      answer: 'originalResult',
    });
  });

  it('isolates inner AgentTool runners so child runs do not record or overwrite parent recordings', async () => {
    const childRecordedPrompts: string[] = [];
    const childLlm = new ScriptedLlm((req) => {
      const text = req.contents
        .flatMap((c) => c.parts ?? [])
        .map((p) => p.text ?? '')
        .join(' ');
      childRecordedPrompts.push(text);
      return [{content: {role: 'model', parts: [{text: 'child output'}]}}];
    });
    const childAgent = new LlmAgent({
      name: 'childHelperAgent',
      model: childLlm,
      description: 'Child helper agent.',
    });

    let parentStep = 0;
    const parentLlm = new ScriptedLlm(() => {
      parentStep++;
      if (parentStep === 1) {
        return [
          {
            content: {
              role: 'model',
              parts: [
                {
                  functionCall: {
                    id: 'fc-child-1',
                    name: 'childHelperAgent',
                    args: {request: 'help me'},
                  },
                },
              ],
            },
          },
        ];
      }
      return [
        {content: {role: 'model', parts: [{text: 'final parent answer'}]}},
      ];
    });
    const parentAgent = new LlmAgent({
      name: 'parentCoordinatorAgent',
      model: parentLlm,
      tools: [new AgentTool({agent: childAgent})],
    });

    const plugin = new RecordingsPlugin();
    const runner = new InMemoryRunner({
      agent: parentAgent,
      appName: 'agentToolIsolationApp',
      plugins: [plugin],
    });
    const session = await runner.sessionService.createSession({
      appName: 'agentToolIsolationApp',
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
      // drain events
    }

    expect(childRecordedPrompts).toEqual(['help me']);
    const loaded = await readRecordingsFile(
      path.join(tempDir, 'generated-recordings.yaml'),
    );
    expect(
      loaded.recordings.every((r) => r.agentName === 'parentCoordinatorAgent'),
    ).toBe(true);
    expect(loaded.recordings).toHaveLength(3);
    expect(loaded.recordings[0].llmRecording).toBeDefined();
    expect(loaded.recordings[1].toolRecording?.toolCall?.name).toBe(
      'childHelperAgent',
    );
    expect(loaded.recordings[1].toolRecording?.toolResponse?.response).toEqual({
      result: 'child output',
    });
    expect(loaded.recordings[2].llmRecording).toBeDefined();
  });

  it('isolates concurrent invocations with different streaming modes', async () => {
    const plugin = new RecordingsPlugin();
    const dirNone = path.join(tempDir, 'caseNone');
    const dirSse = path.join(tempDir, 'caseSse');

    const invNone = await createTestInvocationContext({
      invocationId: 'inv-none',
      agentName: 'agentNone',
      recordingsConfig: {
        dir: dirNone,
        user_message_index: 0,
        streaming_mode: 'none',
      },
    });
    const invSse = await createTestInvocationContext({
      invocationId: 'inv-sse',
      agentName: 'agentSse',
      recordingsConfig: {
        dir: dirSse,
        user_message_index: 2,
        streaming_mode: 'sse',
      },
    });

    await plugin.beforeRunCallback({
      invocationContext: invNone.invocationContext,
    });
    await plugin.beforeRunCallback({
      invocationContext: invSse.invocationContext,
    });

    await plugin.beforeModelCallback({
      callbackContext: invNone.callbackContext,
      llmRequest: {
        model: 'gemini-flash-latest',
        contents: [{role: 'user', parts: [{text: 'none request'}]}],
        liveConnectConfig: {},
        toolsDict: {},
      },
    });
    await plugin.beforeModelCallback({
      callbackContext: invSse.callbackContext,
      llmRequest: {
        model: 'gemini-flash-latest',
        contents: [{role: 'user', parts: [{text: 'sse request'}]}],
        liveConnectConfig: {},
        toolsDict: {},
      },
    });

    await plugin.afterModelCallback({
      callbackContext: invSse.callbackContext,
      llmResponse: {content: {role: 'model', parts: [{text: 'sse reply'}]}},
    });
    await plugin.afterModelCallback({
      callbackContext: invNone.callbackContext,
      llmResponse: {content: {role: 'model', parts: [{text: 'none reply'}]}},
    });

    await plugin.afterRunCallback({
      invocationContext: invSse.invocationContext,
    });
    await plugin.afterRunCallback({
      invocationContext: invNone.invocationContext,
    });

    const loadedNone = await readRecordingsFile(
      path.join(dirNone, 'generated-recordings.yaml'),
    );
    const loadedSse = await readRecordingsFile(
      path.join(dirSse, 'generated-recordings-sse.yaml'),
    );

    expect(loadedNone.recordings).toHaveLength(1);
    expect(loadedNone.recordings[0].agentName).toBe('agentNone');
    expect(loadedNone.recordings[0].userMessageIndex).toBe(0);

    expect(loadedSse.recordings).toHaveLength(1);
    expect(loadedSse.recordings[0].agentName).toBe('agentSse');
    expect(loadedSse.recordings[0].userMessageIndex).toBe(2);
  });

  it('omits cacheConfig.createHttpOptions when ContextCacheRequestProcessor populates llmRequest.cacheConfig', async () => {
    const plugin = new RecordingsPlugin();
    const runner = new InMemoryRunner({
      agent: new LlmAgent({
        name: 'cachedAgent',
        model: new ScriptedLlm(() => [
          {
            content: {role: 'model', parts: [{text: 'cached reply'}]},
            partial: false,
          },
        ]),
      }),
      appName: 'cacheRedactionApp',
      plugins: [plugin],
      contextCacheConfig: {
        cacheIntervals: 5,
        ttlSeconds: 600,
        minTokens: 100,
        createHttpOptions: {
          headers: {Authorization: 'Bearer cache-secret-1'},
          baseUrl: 'https://cache-proxy.example/?sig=cache-1',
          extraBody: {apiKey: 'cache-extra-1'},
        },
      },
    });
    const session = await runner.sessionService.createSession({
      appName: 'cacheRedactionApp',
      userId: 'user-1',
      state: {
        _adk_recordings_config: {dir: tempDir, user_message_index: 0},
      },
    });

    for await (const _ of runner.runAsync({
      userId: 'user-1',
      sessionId: session.id,
      newMessage: {role: 'user', parts: [{text: 'hello cache'}]},
    })) {
      // drain events
    }

    const filePath = path.join(tempDir, 'generated-recordings.yaml');
    const written = await fs.readFile(filePath, 'utf8');
    expect(written).toContain('cache_config:');
    expect(written).toContain('cache_intervals: 5');
    expect(written).toContain('ttl_seconds: 600');
    expect(written).toContain('min_tokens: 100');
    expect(written).not.toContain('create_http_options');
    expect(written).not.toContain('cache-secret-1');
    expect(written).not.toContain('cache-1');
    expect(written).not.toContain('cache-extra-1');

    const loaded = await readRecordingsFile(filePath);
    expect(loaded.recordings[0].llmRecording?.llmRequest?.cacheConfig).toEqual({
      cacheIntervals: 5,
      ttlSeconds: 600,
      minTokens: 100,
    });

    const onlySecretDir = path.join(tempDir, 'onlySecretCache');
    const onlySecretCtx = await createTestInvocationContext({
      invocationId: 'inv-only-cache-secret',
      recordingsConfig: {dir: onlySecretDir, user_message_index: 0},
    });
    await plugin.beforeRunCallback({
      invocationContext: onlySecretCtx.invocationContext,
    });
    await plugin.beforeModelCallback({
      callbackContext: onlySecretCtx.callbackContext,
      llmRequest: {
        model: 'gemini-flash-latest',
        contents: [{role: 'user', parts: [{text: 'only secret'}]}],
        cacheConfig: {
          createHttpOptions: {headers: {Authorization: 'Bearer only-secret'}},
        },
        liveConnectConfig: {},
        toolsDict: {},
      },
    });
    await plugin.afterModelCallback({
      callbackContext: onlySecretCtx.callbackContext,
      llmResponse: {
        content: {role: 'model', parts: [{text: 'ok'}]},
        partial: false,
      },
    });
    await plugin.afterRunCallback({
      invocationContext: onlySecretCtx.invocationContext,
    });

    const onlySecretYaml = await fs.readFile(
      path.join(onlySecretDir, 'generated-recordings.yaml'),
      'utf8',
    );
    expect(onlySecretYaml).not.toContain('cache_config');
    expect(onlySecretYaml).not.toContain('only-secret');
  });
});
