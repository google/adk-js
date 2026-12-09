/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {Client} from '@google-cloud/vertexai';
import {
  AgentEngineSandboxCodeExecutor,
  BaseLlm,
  BaseLlmConnection,
  CodeExecutionLanguage,
  Context,
  FileContentEncoding,
  InMemoryRunner,
  InputValidationError,
  InvocationContext,
  LlmAgent,
  LlmRequest,
  LlmResponse,
  PluginManager,
  RunSkillScriptTool,
  SkillToolset,
  createSession,
  internalStateKey,
} from '@google/adk';
import {createHash, createHmac} from 'node:crypto';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import {runInNewContext} from 'node:vm';
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';
import {CONTEXT_KEY} from '../../src/code_executors/code_executor_context.js';
import {logger} from '../../src/utils/logger.js';

const PYTHON_STATE_KEY = internalStateKey('sandbox_name_language_python');
const JAVASCRIPT_STATE_KEY = internalStateKey(
  'sandbox_name_language_javascript',
);

function expectedDisplayName(params: {
  engineLocation: string;
  engineId: string;
  appName: string;
  userId: string;
  sessionId: string;
  language: string;
  secret?: string;
}): string {
  const payload = JSON.stringify([
    params.engineLocation,
    params.engineId,
    params.appName,
    params.userId,
    params.sessionId,
    params.language,
  ]);
  const digest =
    params.secret !== undefined
      ? createHmac('sha256', params.secret).update(payload).digest('hex')
      : createHash('sha256').update(payload).digest('hex');
  return `adk_sandbox_${digest.slice(0, 32)}`;
}

describe('AgentEngineSandboxCodeExecutor', () => {
  let executor: AgentEngineSandboxCodeExecutor;
  interface MockClient {
    agentEnginesInternal: {
      createInternal: ReturnType<typeof vi.fn>;
      getAgentOperationInternal: ReturnType<typeof vi.fn>;
      sandboxes: {
        getInternal: ReturnType<typeof vi.fn>;
        createInternal: ReturnType<typeof vi.fn>;
        getSandboxOperationInternal: ReturnType<typeof vi.fn>;
        executeCodeInternal: ReturnType<typeof vi.fn>;
      };
    };
  }
  let mockClient: MockClient;

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  });

  beforeEach(() => {
    vi.stubEnv('GOOGLE_CLOUD_PROJECT', 'test-project');
    vi.stubEnv('GOOGLE_CLOUD_LOCATION', 'us-central1');

    mockClient = {
      agentEnginesInternal: {
        createInternal: vi.fn().mockResolvedValue({
          name: 'operations/create-engine-op',
          done: true,
          response: {
            name: 'projects/test-project/locations/us-central1/reasoningEngines/123',
          },
        }),
        getAgentOperationInternal: vi.fn().mockResolvedValue({
          done: true,
          response: {
            name: 'projects/test-project/locations/us-central1/reasoningEngines/123',
          },
        }),
        sandboxes: {
          getInternal: vi.fn().mockResolvedValue({
            name: 'projects/test-project/locations/us-central1/reasoningEngines/123/sandboxEnvironments/456',
            state: 'STATE_RUNNING',
            displayName: expectedDisplayName({
              engineLocation: 'us-central1',
              engineId: '123',
              appName: '123',
              userId: 'user-1',
              sessionId: 'session-1',
              language: 'LANGUAGE_PYTHON',
            }),
            spec: {
              codeExecutionEnvironment: {
                codeLanguage: 'LANGUAGE_PYTHON',
              },
            },
          }),
          createInternal: vi.fn().mockResolvedValue({
            name: 'operations/create-sandbox-op',
            done: true,
            response: {
              name: 'projects/test-project/locations/us-central1/reasoningEngines/123/sandboxEnvironments/456',
            },
          }),
          getSandboxOperationInternal: vi.fn().mockResolvedValue({
            done: true,
            response: {
              name: 'projects/test-project/locations/us-central1/reasoningEngines/123/sandboxEnvironments/456',
            },
          }),
          executeCodeInternal: vi.fn().mockResolvedValue({
            outputs: [
              {
                mimeType: 'application/json',
                data: Buffer.from(
                  JSON.stringify({msg_out: 'hello world', msg_err: ''}),
                ).toString('base64'),
              },
            ],
          }),
        },
      },
    };
  });

  it('can be initialized with project and location from env', () => {
    executor = new AgentEngineSandboxCodeExecutor({
      client: mockClient as unknown as Client,
    });
    expect(executor).toBeDefined();
  });

  it('throws error if project ID is missing', () => {
    vi.stubEnv('GOOGLE_CLOUD_PROJECT', '');
    expect(() => new AgentEngineSandboxCodeExecutor({})).toThrow(
      'Project ID is required.',
    );
  });

  it('defaults location to us-central1 if missing in env', () => {
    vi.stubEnv('GOOGLE_CLOUD_LOCATION', '');
    executor = new AgentEngineSandboxCodeExecutor({projectId: 'test-project'});
    expect(executor['location']).toBe('us-central1');
  });

  it('uses location from options if provided', () => {
    executor = new AgentEngineSandboxCodeExecutor({
      projectId: 'test-project',
      location: 'custom-location',
    });
    expect(executor['location']).toBe('custom-location');
  });

  it('parses project and location from sandboxResourceName', () => {
    executor = new AgentEngineSandboxCodeExecutor({
      sandboxResourceName:
        'projects/custom-p/locations/custom-l/reasoningEngines/123/sandboxEnvironments/456',
      client: mockClient as unknown as Client,
    });
    expect(executor).toBeDefined();
  });

  it('parses project and location from agentEngineResourceName', () => {
    executor = new AgentEngineSandboxCodeExecutor({
      agentEngineResourceName:
        'projects/custom-p/locations/custom-l/reasoningEngines/123',
      client: mockClient as unknown as Client,
    });
    expect(executor).toBeDefined();
  });

  it('throws error for invalid sandboxResourceName', () => {
    expect(
      () =>
        new AgentEngineSandboxCodeExecutor({sandboxResourceName: 'invalid'}),
    ).toThrow('Invalid sandbox resource name');
  });

  it('throws error for invalid agentEngineResourceName', () => {
    expect(
      () =>
        new AgentEngineSandboxCodeExecutor({
          agentEngineResourceName: 'invalid',
        }),
    ).toThrow('Invalid agent engine resource name');
  });

  describe('executeCode', () => {
    let invocationContext: InvocationContext;

    beforeEach(() => {
      invocationContext = {
        session: {
          id: 'session-1',
          appName: '123',
          userId: 'user-1',
          events: [],
          lastUpdateTime: Date.now(),
          state: {},
        },
      } as unknown as InvocationContext;
      executor = new AgentEngineSandboxCodeExecutor({
        client: mockClient as unknown as Client,
      });
    });

    it('creates agent engine and sandbox if not provided', async () => {
      const result = await executor.executeCode({
        invocationContext,
        codeExecutionInput: {
          code: 'print("hello")',
          language: CodeExecutionLanguage.PYTHON,
          inputFiles: [],
        },
      });

      expect(mockClient.agentEnginesInternal.createInternal).toHaveBeenCalled();
      expect(
        mockClient.agentEnginesInternal.sandboxes.createInternal,
      ).toHaveBeenCalled();
      expect(result.stdout).toBe('hello world');
    });

    it('reuses existing sandbox from session state', async () => {
      invocationContext.session!.state![PYTHON_STATE_KEY] =
        'projects/test-project/locations/us-central1/reasoningEngines/123/sandboxEnvironments/456';

      await executor.executeCode({
        invocationContext,
        codeExecutionInput: {
          code: 'print("hello")',
          language: CodeExecutionLanguage.PYTHON,
          inputFiles: [],
        },
      });

      expect(mockClient.agentEnginesInternal.createInternal).toHaveBeenCalled();
      expect(
        mockClient.agentEnginesInternal.sandboxes.getInternal,
      ).toHaveBeenCalledWith({
        name: 'projects/test-project/locations/us-central1/reasoningEngines/123/sandboxEnvironments/456',
      });
      expect(
        mockClient.agentEnginesInternal.sandboxes.createInternal,
      ).not.toHaveBeenCalled();
    });

    it('creates new sandbox if existing one is not running', async () => {
      invocationContext.session!.state![PYTHON_STATE_KEY] =
        'projects/test-project/locations/us-central1/reasoningEngines/123/sandboxEnvironments/456';
      mockClient.agentEnginesInternal.sandboxes.getInternal.mockResolvedValue({
        state: 'STATE_EXPIRED',
        displayName: expectedDisplayName({
          engineLocation: 'us-central1',
          engineId: '123',
          appName: '123',
          userId: 'user-1',
          sessionId: 'session-1',
          language: 'LANGUAGE_PYTHON',
        }),
      });

      await executor.executeCode({
        invocationContext,
        codeExecutionInput: {
          code: 'print("hello")',
          language: CodeExecutionLanguage.PYTHON,
          inputFiles: [],
        },
      });

      expect(
        mockClient.agentEnginesInternal.sandboxes.getInternal,
      ).toHaveBeenCalled();
      expect(
        mockClient.agentEnginesInternal.sandboxes.createInternal,
      ).toHaveBeenCalled();
    });

    it('passes input files to sandbox', async () => {
      await executor.executeCode({
        invocationContext,
        codeExecutionInput: {
          code: 'print("hello")',
          language: CodeExecutionLanguage.PYTHON,
          inputFiles: [
            {
              name: 'data.csv',
              content: Buffer.from('a,b,c').toString('base64'),
              mimeType: 'text/csv',
            },
          ],
        },
      });

      expect(
        mockClient.agentEnginesInternal.sandboxes.executeCodeInternal,
      ).toHaveBeenCalledWith(
        expect.objectContaining({
          inputs: expect.arrayContaining([
            expect.objectContaining({
              mimeType: 'application/json',
            }),
            expect.objectContaining({
              metadata: {
                attributes: {
                  file_name: Buffer.from('data.csv').toString('base64'),
                },
              },
            }),
          ]),
        }),
      );
    });

    it('parses file outputs from sandbox', async () => {
      mockClient.agentEnginesInternal.sandboxes.executeCodeInternal.mockResolvedValue(
        {
          outputs: [
            {
              mimeType: 'image/png',
              data: 'base64data',
              metadata: {
                attributes: {
                  file_name: Buffer.from('plot.png').toString('base64'),
                },
              },
            },
          ],
        },
      );

      const result = await executor.executeCode({
        invocationContext,
        codeExecutionInput: {
          code: 'print("hello")',
          language: CodeExecutionLanguage.PYTHON,
          inputFiles: [],
        },
      });

      expect(result.outputFiles).toHaveLength(1);
      expect(result.outputFiles[0].name).toBe('plot.png');
      expect(result.outputFiles[0].mimeType).toBe('image/png');
    });

    it('guesses mime type if missing in output', async () => {
      mockClient.agentEnginesInternal.sandboxes.executeCodeInternal.mockResolvedValue(
        {
          outputs: [
            {
              data: 'base64data',
              metadata: {
                attributes: {
                  file_name: Buffer.from('data.csv').toString('base64'),
                },
              },
            },
            {
              data: 'base64data',
              metadata: {
                attributes: {
                  file_name: Buffer.from('image.png').toString('base64'),
                },
              },
            },
            {
              data: 'base64data',
              metadata: {
                attributes: {
                  file_name: Buffer.from('image.jpg').toString('base64'),
                },
              },
            },
            {
              data: 'base64data',
              metadata: {
                attributes: {
                  file_name: Buffer.from('unknown.ext').toString('base64'),
                },
              },
            },
            {
              data: 'base64data',
              metadata: {
                attributes: {
                  file_name: Buffer.from('doc.pdf').toString('base64'),
                },
              },
            },
            {
              data: 'base64data',
              metadata: {
                attributes: {
                  file_name: Buffer.from('data.json').toString('base64'),
                },
              },
            },
            {
              data: 'base64data',
              metadata: {
                attributes: {
                  file_name: Buffer.from('file.').toString('base64'),
                },
              },
            },
          ],
        },
      );

      const result = await executor.executeCode({
        invocationContext,
        codeExecutionInput: {
          code: 'print("hello")',
          language: CodeExecutionLanguage.PYTHON,
          inputFiles: [],
        },
      });

      expect(result.outputFiles[0].mimeType).toBe('text/csv');
      expect(result.outputFiles[1].mimeType).toBe('image/png');
      expect(result.outputFiles[2].mimeType).toBe('image/jpeg');
      expect(result.outputFiles[3].mimeType).toBe('application/octet-stream');
      expect(result.outputFiles[4].mimeType).toBe('application/pdf');
      expect(result.outputFiles[5].mimeType).toBe('application/json');
      expect(result.outputFiles[6].mimeType).toBe('application/octet-stream');
    });

    it('uses default file name if missing in output attributes', async () => {
      mockClient.agentEnginesInternal.sandboxes.executeCodeInternal.mockResolvedValue(
        {
          outputs: [
            {
              mimeType: 'text/plain',
              data: 'base64data',
            },
          ],
        },
      );

      const result = await executor.executeCode({
        invocationContext,
        codeExecutionInput: {
          code: 'print("hello")',
          language: CodeExecutionLanguage.PYTHON,
          inputFiles: [],
        },
      });

      expect(result.outputFiles).toHaveLength(1);
      expect(result.outputFiles[0].name).toBe('output_file');
    });

    it('uses empty string if data is missing in output', async () => {
      mockClient.agentEnginesInternal.sandboxes.executeCodeInternal.mockResolvedValue(
        {
          outputs: [
            {
              mimeType: 'text/plain',
              metadata: {
                attributes: {
                  file_name: Buffer.from('log.txt').toString('base64'),
                },
              },
            },
          ],
        },
      );

      const result = await executor.executeCode({
        invocationContext,
        codeExecutionInput: {
          code: 'print("hello")',
          language: CodeExecutionLanguage.PYTHON,
          inputFiles: [],
        },
      });

      expect(result.outputFiles).toHaveLength(1);
      expect(result.outputFiles[0].content).toBe('');
    });

    it('throws error if agent engine creation operation times out', async () => {
      mockClient.agentEnginesInternal.createInternal.mockResolvedValue({
        name: 'operations/create-engine-op',
        done: false,
      });
      mockClient.agentEnginesInternal.getAgentOperationInternal.mockResolvedValue(
        {
          done: false,
        },
      );

      vi.useFakeTimers();

      const executePromise = executor.executeCode({
        invocationContext,
        codeExecutionInput: {
          code: 'print("hello")',
          language: CodeExecutionLanguage.PYTHON,
          inputFiles: [],
        },
      });

      await Promise.all([
        expect(executePromise).rejects.toThrow(
          'Agent Engine creation operation operations/create-engine-op did not complete in time.',
        ),
        vi.runAllTimersAsync(),
      ]);

      vi.useRealTimers();
    });

    it('throws error if sandbox creation operation times out', async () => {
      mockClient.agentEnginesInternal.sandboxes.createInternal.mockResolvedValue(
        {
          name: 'operations/create-sandbox-op',
          done: false,
        },
      );
      mockClient.agentEnginesInternal.sandboxes.getSandboxOperationInternal.mockResolvedValue(
        {
          done: false,
        },
      );

      vi.useFakeTimers();

      const executePromise = executor.executeCode({
        invocationContext,
        codeExecutionInput: {
          code: 'print("hello")',
          language: CodeExecutionLanguage.PYTHON,
          inputFiles: [],
        },
      });

      await Promise.all([
        expect(executePromise).rejects.toThrow(
          'Sandbox creation operation operations/create-sandbox-op did not complete in time.',
        ),
        vi.runAllTimersAsync(),
      ]);

      vi.useRealTimers();
    });

    it('initializes session state if missing', async () => {
      const contextWithoutState = {
        session: {
          id: 'session-1',
          appName: '123',
          userId: 'user-1',
          events: [],
          lastUpdateTime: Date.now(),
        },
      } as unknown as InvocationContext;

      await executor.executeCode({
        invocationContext: contextWithoutState,
        codeExecutionInput: {
          code: 'print("hello")',
          language: CodeExecutionLanguage.PYTHON,
          inputFiles: [],
        },
      });

      expect(contextWithoutState.session?.state).toEqual({
        [PYTHON_STATE_KEY]:
          'projects/test-project/locations/us-central1/reasoningEngines/123/sandboxEnvironments/456',
        [CONTEXT_KEY]: {
          [PYTHON_STATE_KEY]:
            'projects/test-project/locations/us-central1/reasoningEngines/123/sandboxEnvironments/456',
        },
      });
    });

    it('uses provided sandboxResourceName directly', async () => {
      executor = new AgentEngineSandboxCodeExecutor({
        sandboxResourceName:
          'projects/test-project/locations/us-central1/reasoningEngines/123/sandboxEnvironments/456',
        client: mockClient as unknown as Client,
      });

      await executor.executeCode({
        invocationContext,
        codeExecutionInput: {
          code: 'print("hello")',
          language: CodeExecutionLanguage.PYTHON,
          inputFiles: [],
        },
      });

      expect(
        mockClient.agentEnginesInternal.createInternal,
      ).not.toHaveBeenCalled();
      expect(
        mockClient.agentEnginesInternal.sandboxes.getInternal,
      ).not.toHaveBeenCalled();
      expect(
        mockClient.agentEnginesInternal.sandboxes.createInternal,
      ).not.toHaveBeenCalled();
    });

    it('creates new sandbox if getInternal throws error', async () => {
      invocationContext.session!.state![PYTHON_STATE_KEY] =
        'projects/test-project/locations/us-central1/reasoningEngines/123/sandboxEnvironments/456';
      mockClient.agentEnginesInternal.sandboxes.getInternal.mockRejectedValue(
        new Error('API Error'),
      );

      await executor.executeCode({
        invocationContext,
        codeExecutionInput: {
          code: 'print("hello")',
          language: CodeExecutionLanguage.PYTHON,
          inputFiles: [],
        },
      });

      expect(
        mockClient.agentEnginesInternal.sandboxes.getInternal,
      ).toHaveBeenCalled();
      expect(
        mockClient.agentEnginesInternal.sandboxes.createInternal,
      ).toHaveBeenCalled();
    });
    it('uses provided agentEngineResourceName directly', async () => {
      executor = new AgentEngineSandboxCodeExecutor({
        agentEngineResourceName:
          'projects/test-project/locations/us-central1/reasoningEngines/123',
        client: mockClient as unknown as Client,
      });

      await executor.executeCode({
        invocationContext,
        codeExecutionInput: {
          code: 'print("hello")',
          language: CodeExecutionLanguage.PYTHON,
          inputFiles: [],
        },
      });

      expect(
        mockClient.agentEnginesInternal.createInternal,
      ).not.toHaveBeenCalled();
    });
    it('creates default client if not provided', () => {
      executor = new AgentEngineSandboxCodeExecutor({
        projectId: 'test-project',
      });
      expect(executor['client']).toBeDefined();
    });

    it('handles invalid JSON in output', async () => {
      mockClient.agentEnginesInternal.sandboxes.executeCodeInternal.mockResolvedValue(
        {
          outputs: [
            {
              mimeType: 'application/json',
              data: Buffer.from('invalid json').toString('base64'),
            },
          ],
        },
      );

      const result = await executor.executeCode({
        invocationContext,
        codeExecutionInput: {
          code: 'print("hello")',
          language: CodeExecutionLanguage.PYTHON,
          inputFiles: [],
        },
      });

      expect(result.stdout).toBe('invalid json');
    });

    it('handles missing msg_out and msg_err in JSON output', async () => {
      mockClient.agentEnginesInternal.sandboxes.executeCodeInternal.mockResolvedValue(
        {
          outputs: [
            {
              mimeType: 'application/json',
              data: Buffer.from(JSON.stringify({})).toString('base64'),
            },
          ],
        },
      );

      const result = await executor.executeCode({
        invocationContext,
        codeExecutionInput: {
          code: 'print("hello")',
          language: CodeExecutionLanguage.PYTHON,
          inputFiles: [],
        },
      });

      expect(result.stdout).toBe('');
      expect(result.stderr).toBe('');
    });
    it('creates sandbox with LANGUAGE_JAVASCRIPT for JAVASCRIPT language', async () => {
      await executor.executeCode({
        invocationContext,
        codeExecutionInput: {
          code: 'console.log("hello")',
          language: CodeExecutionLanguage.JAVASCRIPT,
          inputFiles: [],
        },
      });

      expect(
        mockClient.agentEnginesInternal.sandboxes.createInternal,
      ).toHaveBeenCalledWith(
        expect.objectContaining({
          spec: {
            codeExecutionEnvironment: {
              codeLanguage: 'LANGUAGE_JAVASCRIPT',
            },
          },
        }),
      );

      expect(invocationContext.session?.state).toEqual({
        [JAVASCRIPT_STATE_KEY]:
          'projects/test-project/locations/us-central1/reasoningEngines/123/sandboxEnvironments/456',
        [CONTEXT_KEY]: {
          [JAVASCRIPT_STATE_KEY]:
            'projects/test-project/locations/us-central1/reasoningEngines/123/sandboxEnvironments/456',
        },
      });
    });

    it('reuses existing sandbox from CONTEXT_KEY in session state', async () => {
      invocationContext.session!.state![CONTEXT_KEY] = {
        [PYTHON_STATE_KEY]:
          'projects/test-project/locations/us-central1/reasoningEngines/123/sandboxEnvironments/456',
      };

      await executor.executeCode({
        invocationContext,
        codeExecutionInput: {
          code: 'print("hello")',
          language: CodeExecutionLanguage.PYTHON,
          inputFiles: [],
        },
      });

      expect(
        mockClient.agentEnginesInternal.sandboxes.getInternal,
      ).toHaveBeenCalledWith({
        name: 'projects/test-project/locations/us-central1/reasoningEngines/123/sandboxEnvironments/456',
      });
      expect(
        mockClient.agentEnginesInternal.sandboxes.createInternal,
      ).not.toHaveBeenCalled();
    });

    it('persists sandbox name in stateDelta and reuses a single sandbox across multiple turns with InMemoryRunner', async () => {
      let created = 0;
      const createdSandboxes = new Map<
        string,
        {displayName?: string; codeLanguage?: string}
      >();
      const stubClient = {
        agentEnginesInternal: {
          sandboxes: {
            createInternal: vi
              .fn()
              .mockImplementation(
                async ({
                  name,
                  config,
                  spec,
                }: {
                  name: string;
                  config?: {displayName?: string};
                  spec?: {codeExecutionEnvironment?: {codeLanguage?: string}};
                }) => {
                  const sandboxName = `${name}/sandboxEnvironments/${++created}`;
                  createdSandboxes.set(sandboxName, {
                    displayName: config?.displayName,
                    codeLanguage: spec?.codeExecutionEnvironment?.codeLanguage,
                  });
                  return {
                    done: true,
                    response: {name: sandboxName},
                  };
                },
              ),
            getInternal: vi
              .fn()
              .mockImplementation(async ({name}: {name: string}) => {
                const record = createdSandboxes.get(name);
                return {
                  name,
                  state: 'STATE_RUNNING',
                  displayName: record?.displayName,
                  spec: {
                    codeExecutionEnvironment: {
                      codeLanguage: record?.codeLanguage,
                    },
                  },
                };
              }),
            executeCodeInternal: vi.fn().mockResolvedValue({outputs: []}),
          },
        },
      };

      class CodeTurnLlm extends BaseLlm {
        constructor() {
          super({model: 'stub'});
        }

        async *generateContentAsync(
          req: LlmRequest,
        ): AsyncGenerator<LlmResponse, void> {
          const fresh = req.contents
            .at(-1)
            ?.parts?.some((p) => p.text?.startsWith('turn'));
          yield {
            content: {
              role: 'model',
              parts: [{text: fresh ? '```tool_code\nprint(1)\n```' : 'done'}],
            },
          };
        }

        async connect(): Promise<BaseLlmConnection> {
          throw new Error('unused');
        }
      }

      const agent = new LlmAgent({
        name: 'code_agent',
        model: new CodeTurnLlm(),
        codeExecutor: new AgentEngineSandboxCodeExecutor({
          agentEngineResourceName:
            'projects/p/locations/us-central1/reasoningEngines/1',
          client: stubClient as unknown as Client,
        }),
      });
      const runner = new InMemoryRunner({agent, appName: 'repro'});
      const {id} = await runner.sessionService.createSession({
        appName: 'repro',
        userId: 'u',
      });

      const storedStates: Array<Record<string, unknown>> = [];
      for (let turn = 1; turn <= 3; turn++) {
        for await (const _ of runner.runAsync({
          userId: 'u',
          sessionId: id,
          newMessage: {role: 'user', parts: [{text: `turn ${turn}`}]},
        })) {
          // consume events
        }
        const session = await runner.sessionService.getSession({
          appName: 'repro',
          userId: 'u',
          sessionId: id,
        });
        storedStates.push(session!.state);
      }

      expect(created).toBe(1);
      const expectedSandbox =
        'projects/p/locations/us-central1/reasoningEngines/1/sandboxEnvironments/1';
      const names = storedStates.map(
        (s) =>
          (s[CONTEXT_KEY] as Record<string, unknown> | undefined)?.[
            PYTHON_STATE_KEY
          ],
      );
      expect(names).toEqual([
        expectedSandbox,
        expectedSandbox,
        expectedSandbox,
      ]);
    });
  });

  describe('security hardening and lifecycle validation', () => {
    const ENGINE_NAME =
      'projects/test-project/locations/us-central1/reasoningEngines/123';
    const SANDBOX_NAME = `${ENGINE_NAME}/sandboxEnvironments/456`;

    function makeContext(
      overrides?: Partial<{
        id: string;
        appName: string;
        userId: string;
        state: Record<string, unknown>;
      }>,
    ): InvocationContext {
      return {
        session: {
          id: 'session-1',
          appName: 'app-1',
          userId: 'user-1',
          events: [],
          lastUpdateTime: Date.now(),
          state: {},
          ...overrides,
        },
      } as unknown as InvocationContext;
    }

    it.each([
      'projects/a?b/locations/c\\d/reasoningEngines/123/sandboxEnvironments/456',
      'projects/../locations/us-central1/reasoningEngines/123/sandboxEnvironments/456',
      `projects/${'a'.repeat(240)}/locations/us-central1/reasoningEngines/123/sandboxEnvironments/456`,
      '',
    ])(
      'rejects invalid sandboxResourceName %j in constructor with InputValidationError',
      (badSandbox) => {
        expect(
          () =>
            new AgentEngineSandboxCodeExecutor({
              sandboxResourceName: badSandbox,
              client: mockClient as unknown as Client,
            }),
        ).toThrow(InputValidationError);
      },
    );

    it.each([
      'projects/a?b/locations/c\\d/reasoningEngines/123',
      'projects/../locations/us-central1/reasoningEngines/123',
      `projects/${'a'.repeat(240)}/locations/us-central1/reasoningEngines/123`,
      '',
    ])(
      'rejects invalid agentEngineResourceName %j in constructor with InputValidationError',
      (badEngine) => {
        expect(
          () =>
            new AgentEngineSandboxCodeExecutor({
              agentEngineResourceName: badEngine,
              client: mockClient as unknown as Client,
            }),
        ).toThrow(InputValidationError);
      },
    );

    it('rejects invalid projectId, location, and empty or whitespace-only sessionBindingSecret', () => {
      expect(
        () =>
          new AgentEngineSandboxCodeExecutor({
            projectId: '../bad',
            location: 'us-central1',
            client: mockClient as unknown as Client,
          }),
      ).toThrow(InputValidationError);

      expect(
        () =>
          new AgentEngineSandboxCodeExecutor({
            projectId: 'test-project',
            location: 'evil.example#',
            client: mockClient as unknown as Client,
          }),
      ).toThrow(InputValidationError);

      for (const badSecret of ['', '   ', '\t\n', 123 as unknown as string]) {
        expect(
          () =>
            new AgentEngineSandboxCodeExecutor({
              agentEngineResourceName: ENGINE_NAME,
              sessionBindingSecret: badSecret,
              client: mockClient as unknown as Client,
            }),
        ).toThrow(InputValidationError);
      }
    });

    it.each([
      [
        'cross-engine sandbox',
        'projects/test-project/locations/us-central1/reasoningEngines/999/sandboxEnvironments/456',
      ],
      [
        'cross-location sandbox',
        'projects/test-project/locations/europe-west1/reasoningEngines/123/sandboxEnvironments/456',
      ],
      [
        'cross-project string sandbox',
        'projects/other-project/locations/us-central1/reasoningEngines/123/sandboxEnvironments/456',
      ],
      [
        'overlong sandbox (> 256 chars)',
        `projects/${'a'.repeat(230)}/locations/us-central1/reasoningEngines/123/sandboxEnvironments/456`,
      ],
      [
        'traversal payload',
        'projects/test-project/locations/us-central1/reasoningEngines/123/sandboxEnvironments/../456',
      ],
      ['non-string state entry', 12345],
    ])(
      'ignores out-of-scope or malformed %s in session state without calling getInternal',
      async (_label, candidate) => {
        const ctx = makeContext({state: {[PYTHON_STATE_KEY]: candidate}});
        const exec = new AgentEngineSandboxCodeExecutor({
          agentEngineResourceName: ENGINE_NAME,
          client: mockClient as unknown as Client,
        });

        await exec.executeCode({
          invocationContext: ctx,
          codeExecutionInput: {
            code: 'print(1)',
            language: CodeExecutionLanguage.PYTHON,
            inputFiles: [],
          },
        });

        expect(
          mockClient.agentEnginesInternal.sandboxes.getInternal,
        ).not.toHaveBeenCalled();
        expect(
          mockClient.agentEnginesInternal.sandboxes.createInternal,
        ).toHaveBeenCalledTimes(1);
      },
    );

    it('rejects string sandbox project when agentEngineResourceName uses numeric project number', async () => {
      const numericEngine =
        'projects/123456789/locations/us-central1/reasoningEngines/123';
      const numericSandbox = `${numericEngine}/sandboxEnvironments/789`;
      mockClient.agentEnginesInternal.sandboxes.createInternal.mockResolvedValue(
        {
          done: true,
          response: {name: numericSandbox},
        },
      );
      const ctx = makeContext({
        state: {
          [PYTHON_STATE_KEY]:
            'projects/test-project/locations/us-central1/reasoningEngines/123/sandboxEnvironments/456',
        },
      });
      const exec = new AgentEngineSandboxCodeExecutor({
        agentEngineResourceName: numericEngine,
        client: mockClient as unknown as Client,
      });

      await exec.executeCode({
        invocationContext: ctx,
        codeExecutionInput: {
          code: 'print(1)',
          language: CodeExecutionLanguage.PYTHON,
          inputFiles: [],
        },
      });

      expect(
        mockClient.agentEnginesInternal.sandboxes.getInternal,
      ).not.toHaveBeenCalled();
      expect(
        mockClient.agentEnginesInternal.sandboxes.createInternal,
      ).toHaveBeenCalledTimes(1);
    });

    it('canonically reconstructs sandbox name when state holds a numeric project number for a string-project engine', async () => {
      const numericStateCandidate =
        'projects/999888777/locations/us-central1/reasoningEngines/123/sandboxEnvironments/777';
      const reconstructedName = `${ENGINE_NAME}/sandboxEnvironments/777`;
      const displayName = expectedDisplayName({
        engineLocation: 'us-central1',
        engineId: '123',
        appName: 'app-1',
        userId: 'user-1',
        sessionId: 'session-1',
        language: 'LANGUAGE_PYTHON',
      });
      mockClient.agentEnginesInternal.sandboxes.getInternal.mockResolvedValue({
        name: numericStateCandidate,
        state: 'STATE_RUNNING',
        displayName,
        spec: {codeExecutionEnvironment: {codeLanguage: 'LANGUAGE_PYTHON'}},
      });

      const ctx = makeContext({
        state: {[PYTHON_STATE_KEY]: numericStateCandidate},
      });
      const exec = new AgentEngineSandboxCodeExecutor({
        agentEngineResourceName: ENGINE_NAME,
        client: mockClient as unknown as Client,
      });

      await exec.executeCode({
        invocationContext: ctx,
        codeExecutionInput: {
          code: 'print(1)',
          language: CodeExecutionLanguage.PYTHON,
          inputFiles: [],
        },
      });

      expect(
        mockClient.agentEnginesInternal.sandboxes.getInternal,
      ).toHaveBeenCalledWith({name: reconstructedName});
      expect(
        mockClient.agentEnginesInternal.sandboxes.executeCodeInternal,
      ).toHaveBeenCalledWith(
        expect.objectContaining({name: reconstructedName}),
      );
      expect(
        mockClient.agentEnginesInternal.sandboxes.createInternal,
      ).not.toHaveBeenCalled();
    });

    it('binds displayName with HMAC-SHA256 when sessionBindingSecret is set and keeps SHA-256/HMAC distinct', async () => {
      const secretA = 'secret-key-alpha';
      const secretB = 'secret-key-beta';
      const expectedHmacA = expectedDisplayName({
        engineLocation: 'us-central1',
        engineId: '123',
        appName: 'app-1',
        userId: 'user-1',
        sessionId: 'session-1',
        language: 'LANGUAGE_PYTHON',
        secret: secretA,
      });
      const expectedHmacB = expectedDisplayName({
        engineLocation: 'us-central1',
        engineId: '123',
        appName: 'app-1',
        userId: 'user-1',
        sessionId: 'session-1',
        language: 'LANGUAGE_PYTHON',
        secret: secretB,
      });
      const expectedSha = expectedDisplayName({
        engineLocation: 'us-central1',
        engineId: '123',
        appName: 'app-1',
        userId: 'user-1',
        sessionId: 'session-1',
        language: 'LANGUAGE_PYTHON',
      });
      expect(expectedHmacA).not.toBe(expectedSha);
      expect(expectedHmacA).not.toBe(expectedHmacB);

      const execA = new AgentEngineSandboxCodeExecutor({
        agentEngineResourceName: ENGINE_NAME,
        sessionBindingSecret: secretA,
        client: mockClient as unknown as Client,
      });
      await execA.executeCode({
        invocationContext: makeContext(),
        codeExecutionInput: {
          code: 'print(1)',
          language: CodeExecutionLanguage.PYTHON,
          inputFiles: [],
        },
      });

      expect(
        mockClient.agentEnginesInternal.sandboxes.createInternal,
      ).toHaveBeenCalledWith(
        expect.objectContaining({
          config: expect.objectContaining({displayName: expectedHmacA}),
        }),
      );

      // Reusing the same sandbox with a different secret must fail ownership
      // verification and create a fresh sandbox.
      mockClient.agentEnginesInternal.sandboxes.createInternal.mockClear();
      mockClient.agentEnginesInternal.sandboxes.getInternal.mockResolvedValue({
        name: SANDBOX_NAME,
        state: 'STATE_RUNNING',
        displayName: expectedHmacA,
      });
      const execB = new AgentEngineSandboxCodeExecutor({
        agentEngineResourceName: ENGINE_NAME,
        sessionBindingSecret: secretB,
        client: mockClient as unknown as Client,
      });
      await execB.executeCode({
        invocationContext: makeContext({
          state: {[PYTHON_STATE_KEY]: SANDBOX_NAME},
        }),
        codeExecutionInput: {
          code: 'print(1)',
          language: CodeExecutionLanguage.PYTHON,
          inputFiles: [],
        },
      });
      expect(
        mockClient.agentEnginesInternal.sandboxes.createInternal,
      ).toHaveBeenCalledWith(
        expect.objectContaining({
          config: expect.objectContaining({displayName: expectedHmacB}),
        }),
      );
    });

    it.each([
      ['missing displayName', {state: 'STATE_RUNNING'}],
      [
        'legacy default_sandbox displayName',
        {state: 'STATE_RUNNING', displayName: 'default_sandbox'},
      ],
      [
        'mismatched displayName of different length',
        {state: 'STATE_RUNNING', displayName: 'short'},
      ],
      [
        'mismatched displayName of same length (different session)',
        {
          state: 'STATE_RUNNING',
          displayName: expectedDisplayName({
            engineLocation: 'us-central1',
            engineId: '123',
            appName: 'app-1',
            userId: 'user-2',
            sessionId: 'session-1',
            language: 'LANGUAGE_PYTHON',
          }),
        },
      ],
      [
        'mismatched codeLanguage in spec',
        {
          state: 'STATE_RUNNING',
          displayName: expectedDisplayName({
            engineLocation: 'us-central1',
            engineId: '123',
            appName: 'app-1',
            userId: 'user-1',
            sessionId: 'session-1',
            language: 'LANGUAGE_PYTHON',
          }),
          spec: {
            codeExecutionEnvironment: {codeLanguage: 'LANGUAGE_JAVASCRIPT'},
          },
        },
      ],
    ])(
      'creates a fresh sandbox when getInternal returns %s',
      async (_label, sandboxRecord) => {
        mockClient.agentEnginesInternal.sandboxes.getInternal.mockResolvedValue(
          {
            name: SANDBOX_NAME,
            ...sandboxRecord,
          },
        );
        const exec = new AgentEngineSandboxCodeExecutor({
          agentEngineResourceName: ENGINE_NAME,
          client: mockClient as unknown as Client,
        });

        await exec.executeCode({
          invocationContext: makeContext({
            state: {[PYTHON_STATE_KEY]: SANDBOX_NAME},
          }),
          codeExecutionInput: {
            code: 'print(1)',
            language: CodeExecutionLanguage.PYTHON,
            inputFiles: [],
          },
        });

        expect(
          mockClient.agentEnginesInternal.sandboxes.getInternal,
        ).toHaveBeenCalledWith({name: SANDBOX_NAME});
        expect(
          mockClient.agentEnginesInternal.sandboxes.createInternal,
        ).toHaveBeenCalledTimes(1);
      },
    );

    it('reads persisted CONTEXT_KEY before poisoned top-level state to prevent sandbox churn', async () => {
      const validSandbox = `${ENGINE_NAME}/sandboxEnvironments/777`;
      const poisonedTopLevel = `${ENGINE_NAME}/sandboxEnvironments/999`;
      const displayName = expectedDisplayName({
        engineLocation: 'us-central1',
        engineId: '123',
        appName: 'app-1',
        userId: 'user-1',
        sessionId: 'session-1',
        language: 'LANGUAGE_PYTHON',
      });
      mockClient.agentEnginesInternal.sandboxes.getInternal.mockResolvedValue({
        name: validSandbox,
        state: 'STATE_RUNNING',
        displayName,
      });

      const ctx = makeContext({
        state: {
          [PYTHON_STATE_KEY]: poisonedTopLevel,
          [CONTEXT_KEY]: {[PYTHON_STATE_KEY]: validSandbox},
        },
      });
      const exec = new AgentEngineSandboxCodeExecutor({
        agentEngineResourceName: ENGINE_NAME,
        client: mockClient as unknown as Client,
      });

      await exec.executeCode({
        invocationContext: ctx,
        codeExecutionInput: {
          code: 'print(1)',
          language: CodeExecutionLanguage.PYTHON,
          inputFiles: [],
        },
      });

      expect(
        mockClient.agentEnginesInternal.sandboxes.getInternal,
      ).toHaveBeenCalledWith({name: validSandbox});
      expect(
        mockClient.agentEnginesInternal.sandboxes.createInternal,
      ).not.toHaveBeenCalled();
    });

    it('handles cross-realm, null-prototype, and prototype-inherited state safely', async () => {
      const displayName = expectedDisplayName({
        engineLocation: 'us-central1',
        engineId: '123',
        appName: 'app-1',
        userId: 'user-1',
        sessionId: 'session-1',
        language: 'LANGUAGE_PYTHON',
      });
      mockClient.agentEnginesInternal.sandboxes.getInternal.mockResolvedValue({
        name: SANDBOX_NAME,
        state: 'STATE_RUNNING',
        displayName,
      });

      const exec = new AgentEngineSandboxCodeExecutor({
        agentEngineResourceName: ENGINE_NAME,
        client: mockClient as unknown as Client,
      });

      // Cross-realm plain object
      const crossRealmState = runInNewContext('({})') as Record<
        string,
        unknown
      >;
      crossRealmState[PYTHON_STATE_KEY] = SANDBOX_NAME;
      await exec.executeCode({
        invocationContext: makeContext({state: crossRealmState}),
        codeExecutionInput: {
          code: 'print(1)',
          language: CodeExecutionLanguage.PYTHON,
          inputFiles: [],
        },
      });
      expect(
        mockClient.agentEnginesInternal.sandboxes.getInternal,
      ).toHaveBeenCalledWith({name: SANDBOX_NAME});

      // Null-prototype state
      mockClient.agentEnginesInternal.sandboxes.getInternal.mockClear();
      const nullProtoState = Object.create(null) as Record<string, unknown>;
      nullProtoState[PYTHON_STATE_KEY] = SANDBOX_NAME;
      await exec.executeCode({
        invocationContext: makeContext({state: nullProtoState}),
        codeExecutionInput: {
          code: 'print(1)',
          language: CodeExecutionLanguage.PYTHON,
          inputFiles: [],
        },
      });
      expect(
        mockClient.agentEnginesInternal.sandboxes.getInternal,
      ).toHaveBeenCalledWith({name: SANDBOX_NAME});

      // Prototype-inherited state property must be ignored (not own property)
      mockClient.agentEnginesInternal.sandboxes.getInternal.mockClear();
      const inheritedState = Object.create({
        [PYTHON_STATE_KEY]: SANDBOX_NAME,
      }) as Record<string, unknown>;
      await exec.executeCode({
        invocationContext: makeContext({state: inheritedState}),
        codeExecutionInput: {
          code: 'print(1)',
          language: CodeExecutionLanguage.PYTHON,
          inputFiles: [],
        },
      });
      expect(
        mockClient.agentEnginesInternal.sandboxes.getInternal,
      ).not.toHaveBeenCalled();
      expect(
        mockClient.agentEnginesInternal.sandboxes.createInternal,
      ).toHaveBeenCalledTimes(1);
    });

    it('checks LRO errors, validates returned resource names, resets failed agentEngineCreationPromise, and logs ephemeral engine warning', async () => {
      const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => {});
      mockClient.agentEnginesInternal.createInternal
        .mockResolvedValueOnce({
          name: 'operations/engine-err',
          done: true,
          error: {code: 7, message: 'engine quota exceeded'},
        })
        .mockResolvedValueOnce({
          name: 'operations/engine-ok',
          done: true,
          response: {name: ENGINE_NAME},
        });

      const exec = new AgentEngineSandboxCodeExecutor({
        client: mockClient as unknown as Client,
      });

      await expect(
        exec.executeCode({
          invocationContext: makeContext(),
          codeExecutionInput: {
            code: 'print(1)',
            language: CodeExecutionLanguage.PYTHON,
            inputFiles: [],
          },
        }),
      ).rejects.toThrow('engine quota exceeded');
      expect(warnSpy).toHaveBeenCalled();

      // After failure, promise was reset so retry succeeds.
      await exec.executeCode({
        invocationContext: makeContext(),
        codeExecutionInput: {
          code: 'print(1)',
          language: CodeExecutionLanguage.PYTHON,
          inputFiles: [],
        },
      });
      expect(
        mockClient.agentEnginesInternal.createInternal,
      ).toHaveBeenCalledTimes(2);
    });

    it('rejects LRO errors, invalid operation names, and out-of-scope response names on engine and sandbox creation', async () => {
      const execNoEngine = new AgentEngineSandboxCodeExecutor({
        client: mockClient as unknown as Client,
      });
      mockClient.agentEnginesInternal.createInternal.mockResolvedValueOnce({
        name: '../operations/evil',
        done: false,
      });
      await expect(
        execNoEngine.executeCode({
          invocationContext: makeContext(),
          codeExecutionInput: {
            code: 'print(1)',
            language: CodeExecutionLanguage.PYTHON,
            inputFiles: [],
          },
        }),
      ).rejects.toThrow(InputValidationError);
      expect(
        mockClient.agentEnginesInternal.getAgentOperationInternal,
      ).not.toHaveBeenCalled();

      mockClient.agentEnginesInternal.createInternal.mockResolvedValueOnce({
        name: 'operations/bad-name',
        done: true,
        response: {name: 'not-an-engine-name'},
      });
      await expect(
        execNoEngine.executeCode({
          invocationContext: makeContext(),
          codeExecutionInput: {
            code: 'print(1)',
            language: CodeExecutionLanguage.PYTHON,
            inputFiles: [],
          },
        }),
      ).rejects.toThrow(InputValidationError);

      const exec = new AgentEngineSandboxCodeExecutor({
        agentEngineResourceName: ENGINE_NAME,
        client: mockClient as unknown as Client,
      });
      mockClient.agentEnginesInternal.sandboxes.createInternal.mockResolvedValueOnce(
        {
          name: 'operations/sandbox-err',
          done: true,
          error: {code: 13, message: 'sandbox backend failed'},
        },
      );
      await expect(
        exec.executeCode({
          invocationContext: makeContext(),
          codeExecutionInput: {
            code: 'print(1)',
            language: CodeExecutionLanguage.PYTHON,
            inputFiles: [],
          },
        }),
      ).rejects.toThrow('sandbox backend failed');

      mockClient.agentEnginesInternal.sandboxes.createInternal.mockResolvedValueOnce(
        {
          name: '../operations/sandbox-bad-op',
          done: false,
        },
      );
      await expect(
        exec.executeCode({
          invocationContext: makeContext(),
          codeExecutionInput: {
            code: 'print(1)',
            language: CodeExecutionLanguage.PYTHON,
            inputFiles: [],
          },
        }),
      ).rejects.toThrow(InputValidationError);
      expect(
        mockClient.agentEnginesInternal.sandboxes.getSandboxOperationInternal,
      ).not.toHaveBeenCalled();

      mockClient.agentEnginesInternal.sandboxes.createInternal.mockResolvedValueOnce(
        {
          name: 'operations/sandbox-wrong-engine',
          done: true,
          response: {
            name: 'projects/test-project/locations/us-central1/reasoningEngines/999/sandboxEnvironments/456',
          },
        },
      );
      await expect(
        exec.executeCode({
          invocationContext: makeContext(),
          codeExecutionInput: {
            code: 'print(1)',
            language: CodeExecutionLanguage.PYTHON,
            inputFiles: [],
          },
        }),
      ).rejects.toThrow(InputValidationError);
    });

    it('verifies getOrCreateAgentEngine response matches configured projectId and location before caching', async () => {
      const exec = new AgentEngineSandboxCodeExecutor({
        projectId: 'test-project',
        location: 'us-central1',
        client: mockClient as unknown as Client,
      });

      mockClient.agentEnginesInternal.createInternal.mockResolvedValueOnce({
        name: 'operations/wrong-loc',
        done: true,
        response: {
          name: 'projects/test-project/locations/europe-west4/reasoningEngines/123',
        },
      });
      await expect(
        exec.executeCode({
          invocationContext: makeContext(),
          codeExecutionInput: {
            code: 'print(1)',
            language: CodeExecutionLanguage.PYTHON,
            inputFiles: [],
          },
        }),
      ).rejects.toThrow(InputValidationError);
      expect(exec.agentEngineResourceName).toBeUndefined();

      mockClient.agentEnginesInternal.createInternal.mockResolvedValueOnce({
        name: 'operations/wrong-proj',
        done: true,
        response: {
          name: 'projects/other-project/locations/us-central1/reasoningEngines/123',
        },
      });
      await expect(
        exec.executeCode({
          invocationContext: makeContext(),
          codeExecutionInput: {
            code: 'print(1)',
            language: CodeExecutionLanguage.PYTHON,
            inputFiles: [],
          },
        }),
      ).rejects.toThrow(InputValidationError);
      expect(exec.agentEngineResourceName).toBeUndefined();

      // Numeric project number is permitted when configured projectId is non-numeric.
      const numericEngineName =
        'projects/123456789/locations/us-central1/reasoningEngines/123';
      mockClient.agentEnginesInternal.createInternal.mockResolvedValueOnce({
        name: 'operations/numeric-proj',
        done: true,
        response: {name: numericEngineName},
      });
      mockClient.agentEnginesInternal.sandboxes.createInternal.mockResolvedValueOnce(
        {
          name: 'operations/create-sandbox-numeric',
          done: true,
          response: {
            name: `${numericEngineName}/sandboxEnvironments/456`,
          },
        },
      );
      await exec.executeCode({
        invocationContext: makeContext(),
        codeExecutionInput: {
          code: 'print(1)',
          language: CodeExecutionLanguage.PYTHON,
          inputFiles: [],
        },
      });
      expect(exec.agentEngineResourceName).toBe(numericEngineName);

      // Numeric configured projectId rejects a non-matching string project ID.
      const numericExec = new AgentEngineSandboxCodeExecutor({
        projectId: '123456789',
        location: 'us-central1',
        client: mockClient as unknown as Client,
      });
      mockClient.agentEnginesInternal.createInternal.mockResolvedValueOnce({
        name: 'operations/str-proj-for-num-config',
        done: true,
        response: {
          name: 'projects/test-project/locations/us-central1/reasoningEngines/123',
        },
      });
      await expect(
        numericExec.executeCode({
          invocationContext: makeContext(),
          codeExecutionInput: {
            code: 'print(1)',
            language: CodeExecutionLanguage.PYTHON,
            inputFiles: [],
          },
        }),
      ).rejects.toThrow(InputValidationError);
    });

    it('enforces project, location, and operations suffix when LRO operation names start with projects/', async () => {
      const execNoEngine = new AgentEngineSandboxCodeExecutor({
        projectId: 'test-project',
        location: 'us-central1',
        client: mockClient as unknown as Client,
      });
      for (const badOp of [
        'operation-123',
        'operations/a/b',
        'locations/us-central1/operations/op-1',
        'reasoningEngines/123/operations/op-1',
        'projects/other-project/locations/us-central1/operations/op-1',
        'projects/test-project/locations/europe-west4/operations/op-1',
        'projects/test-project/locations/us-central1/reasoningEngines/123',
        'projects/test-project/locations/us-central1/reasoningEngines/operations/op-1',
        'projects/test-project/locations/us-central1/endpoints/999/operations/op-1',
        'projects/test-project/locations/us-central1/foo/operations/op-1',
        'projects/test-project/locations/us-central1/foo/reasoningEngines/123/operations/op-1',
        'projects/test-project/locations/us-central1/reasoningEngines/123/extra/operations/op-1',
      ]) {
        mockClient.agentEnginesInternal.createInternal.mockResolvedValueOnce({
          name: badOp,
          done: false,
        });
        await expect(
          execNoEngine.executeCode({
            invocationContext: makeContext(),
            codeExecutionInput: {
              code: 'print(1)',
              language: CodeExecutionLanguage.PYTHON,
              inputFiles: [],
            },
          }),
        ).rejects.toThrow(InputValidationError);
      }
      expect(
        mockClient.agentEnginesInternal.getAgentOperationInternal,
      ).not.toHaveBeenCalled();

      const execWithEngine = new AgentEngineSandboxCodeExecutor({
        agentEngineResourceName: ENGINE_NAME,
        client: mockClient as unknown as Client,
      });
      for (const badOp of [
        'operation-123',
        'operations/a/b',
        'locations/us-central1/operations/op-1',
        'reasoningEngines/123/operations/op-1',
        'projects/other-project/locations/us-central1/operations/op-1',
        'projects/test-project/locations/europe-west4/operations/op-1',
        'projects/test-project/locations/us-central1/sandboxEnvironments/456',
        'projects/test-project/locations/us-central1/reasoningEngines/operations/op-1',
        'projects/test-project/locations/us-central1/reasoningEngines/999/operations/op-1',
        'projects/test-project/locations/us-central1/endpoints/999/operations/op-1',
        'projects/test-project/locations/us-central1/foo/operations/op-1',
        'projects/test-project/locations/us-central1/foo/reasoningEngines/123/operations/op-1',
        'projects/test-project/locations/us-central1/reasoningEngines/123/extra/operations/op-1',
      ]) {
        mockClient.agentEnginesInternal.sandboxes.createInternal.mockResolvedValueOnce(
          {
            name: badOp,
            done: false,
          },
        );
        await expect(
          execWithEngine.executeCode({
            invocationContext: makeContext(),
            codeExecutionInput: {
              code: 'print(1)',
              language: CodeExecutionLanguage.PYTHON,
              inputFiles: [],
            },
          }),
        ).rejects.toThrow(InputValidationError);
      }
      expect(
        mockClient.agentEnginesInternal.sandboxes.getSandboxOperationInternal,
      ).not.toHaveBeenCalled();

      vi.useFakeTimers();
      try {
        for (const validOp of [
          'operations/op-1.2_3',
          'projects/test-project/locations/us-central1/operations/op-1',
          'projects/test-project/locations/us-central1/reasoningEngines/123/operations/op-1',
          'projects/test-project/locations/us-central1/reasoningEngines/123/sandboxEnvironments/456/operations/op-1',
        ]) {
          mockClient.agentEnginesInternal.sandboxes.createInternal.mockResolvedValueOnce(
            {
              name: validOp,
              done: false,
            },
          );
          const execPromise = execWithEngine.executeCode({
            invocationContext: makeContext(),
            codeExecutionInput: {
              code: 'print(1)',
              language: CodeExecutionLanguage.PYTHON,
              inputFiles: [],
            },
          });
          await vi.runAllTimersAsync();
          await expect(execPromise).resolves.toMatchObject({
            stdout: 'hello world',
          });
        }
      } finally {
        vi.useRealTimers();
      }
      expect(
        mockClient.agentEnginesInternal.sandboxes.getSandboxOperationInternal,
      ).toHaveBeenCalledTimes(4);
    });

    it('rejects explicit empty projectId or location even when env vars are set', () => {
      vi.stubEnv('GOOGLE_CLOUD_PROJECT', 'test-project');
      vi.stubEnv('GOOGLE_CLOUD_LOCATION', 'us-central1');

      expect(
        () =>
          new AgentEngineSandboxCodeExecutor({
            projectId: '',
            client: mockClient as unknown as Client,
          }),
      ).toThrow(InputValidationError);

      expect(
        () =>
          new AgentEngineSandboxCodeExecutor({
            location: '',
            client: mockClient as unknown as Client,
          }),
      ).toThrow(InputValidationError);
    });

    it('rejects explicit projectId or location conflicts with resource names and resource name disagreements', () => {
      const otherProjectSandbox =
        'projects/other-project/locations/us-central1/reasoningEngines/123/sandboxEnvironments/456';
      const otherLocationSandbox =
        'projects/test-project/locations/europe-west4/reasoningEngines/123/sandboxEnvironments/456';
      const otherEngineSandbox =
        'projects/test-project/locations/us-central1/reasoningEngines/999/sandboxEnvironments/456';
      const numericProjectSandbox =
        'projects/987654321/locations/us-central1/reasoningEngines/123/sandboxEnvironments/456';

      for (const options of [
        {projectId: 'test-project', sandboxResourceName: otherProjectSandbox},
        {
          projectId: '111222333',
          sandboxResourceName: numericProjectSandbox,
        },
        {location: 'us-central1', sandboxResourceName: otherLocationSandbox},
        {
          projectId: 'other-project',
          agentEngineResourceName: ENGINE_NAME,
        },
        {
          projectId: '987654321',
          agentEngineResourceName:
            'projects/111222333/locations/us-central1/reasoningEngines/123',
        },
        {
          location: 'europe-west4',
          agentEngineResourceName: ENGINE_NAME,
        },
        {
          sandboxResourceName: otherProjectSandbox,
          agentEngineResourceName: ENGINE_NAME,
        },
        {
          sandboxResourceName: otherLocationSandbox,
          agentEngineResourceName: ENGINE_NAME,
        },
        {
          sandboxResourceName: otherEngineSandbox,
          agentEngineResourceName: ENGINE_NAME,
        },
        {
          sandboxResourceName:
            'projects/111222333/locations/us-central1/reasoningEngines/123/sandboxEnvironments/456',
          agentEngineResourceName:
            'projects/987654321/locations/us-central1/reasoningEngines/123',
        },
        {
          sandboxResourceName: SANDBOX_NAME,
          agentEngineResourceName:
            'projects/other-project/locations/us-central1/reasoningEngines/123',
        },
        {
          projectId: 'other-project',
          sandboxResourceName: numericProjectSandbox,
          agentEngineResourceName: ENGINE_NAME,
        },
        {
          projectId: '111222333',
          sandboxResourceName: numericProjectSandbox,
          agentEngineResourceName: ENGINE_NAME,
        },
      ]) {
        expect(
          () =>
            new AgentEngineSandboxCodeExecutor({
              ...options,
              client: mockClient as unknown as Client,
            }),
        ).toThrow(InputValidationError);
      }
    });

    it('accepts matching explicit options, symmetric numeric project numbers and named project IDs, and overrides ambient env defaults with resource names', async () => {
      vi.stubEnv('GOOGLE_CLOUD_PROJECT', 'ambient-project');
      vi.stubEnv('GOOGLE_CLOUD_LOCATION', 'asia-east1');

      const numericProjectSandbox =
        'projects/987654321/locations/us-central1/reasoningEngines/123/sandboxEnvironments/456';
      const numericProjectEngine =
        'projects/987654321/locations/us-central1/reasoningEngines/123';

      expect(
        () =>
          new AgentEngineSandboxCodeExecutor({
            projectId: 'test-project',
            location: 'us-central1',
            agentEngineResourceName: ENGINE_NAME,
            sandboxResourceName: SANDBOX_NAME,
            client: mockClient as unknown as Client,
          }),
      ).not.toThrow();

      expect(
        () =>
          new AgentEngineSandboxCodeExecutor({
            projectId: 'test-project',
            sandboxResourceName: numericProjectSandbox,
            client: mockClient as unknown as Client,
          }),
      ).not.toThrow();

      expect(
        () =>
          new AgentEngineSandboxCodeExecutor({
            projectId: '987654321',
            sandboxResourceName: SANDBOX_NAME,
            client: mockClient as unknown as Client,
          }),
      ).not.toThrow();

      expect(
        () =>
          new AgentEngineSandboxCodeExecutor({
            projectId: 'test-project',
            agentEngineResourceName: numericProjectEngine,
            client: mockClient as unknown as Client,
          }),
      ).not.toThrow();

      expect(
        () =>
          new AgentEngineSandboxCodeExecutor({
            projectId: '987654321',
            agentEngineResourceName: ENGINE_NAME,
            client: mockClient as unknown as Client,
          }),
      ).not.toThrow();

      expect(
        () =>
          new AgentEngineSandboxCodeExecutor({
            agentEngineResourceName: ENGINE_NAME,
            sandboxResourceName: numericProjectSandbox,
            client: mockClient as unknown as Client,
          }),
      ).not.toThrow();

      expect(
        () =>
          new AgentEngineSandboxCodeExecutor({
            sandboxResourceName: SANDBOX_NAME,
            agentEngineResourceName: numericProjectEngine,
            client: mockClient as unknown as Client,
          }),
      ).not.toThrow();

      expect(
        () =>
          new AgentEngineSandboxCodeExecutor({
            projectId: 'test-project',
            sandboxResourceName: SANDBOX_NAME,
            agentEngineResourceName: numericProjectEngine,
            client: mockClient as unknown as Client,
          }),
      ).not.toThrow();

      const pairedSandboxExec = new AgentEngineSandboxCodeExecutor({
        projectId: 'test-project',
        agentEngineResourceName: ENGINE_NAME,
        sandboxResourceName: numericProjectSandbox,
        client: mockClient as unknown as Client,
      });
      await expect(
        pairedSandboxExec.executeCode({
          invocationContext: makeContext(),
          codeExecutionInput: {
            code: 'print(1)',
            language: CodeExecutionLanguage.PYTHON,
            inputFiles: [],
          },
        }),
      ).resolves.toMatchObject({stdout: 'hello world'});
      expect(
        mockClient.agentEnginesInternal.sandboxes.executeCodeInternal,
      ).toHaveBeenLastCalledWith(
        expect.objectContaining({name: numericProjectSandbox}),
      );

      const sandboxExec = new AgentEngineSandboxCodeExecutor({
        sandboxResourceName: SANDBOX_NAME,
        client: mockClient as unknown as Client,
      });
      await expect(
        sandboxExec.executeCode({
          invocationContext: makeContext(),
          codeExecutionInput: {
            code: 'print(1)',
            language: CodeExecutionLanguage.PYTHON,
            inputFiles: [],
          },
        }),
      ).resolves.toMatchObject({stdout: 'hello world'});
      expect(
        mockClient.agentEnginesInternal.sandboxes.executeCodeInternal,
      ).toHaveBeenCalledWith(expect.objectContaining({name: SANDBOX_NAME}));

      const engineExec = new AgentEngineSandboxCodeExecutor({
        agentEngineResourceName: ENGINE_NAME,
        client: mockClient as unknown as Client,
      });
      // Ambient env project/location LRO must be rejected because resource name wins.
      mockClient.agentEnginesInternal.sandboxes.createInternal.mockResolvedValueOnce(
        {
          name: 'projects/ambient-project/locations/asia-east1/operations/op-1',
          done: false,
        },
      );
      await expect(
        engineExec.executeCode({
          invocationContext: makeContext(),
          codeExecutionInput: {
            code: 'print(1)',
            language: CodeExecutionLanguage.PYTHON,
            inputFiles: [],
          },
        }),
      ).rejects.toThrow(InputValidationError);

      // Matching resource-name project/location executes against ENGINE_NAME.
      await expect(
        engineExec.executeCode({
          invocationContext: makeContext(),
          codeExecutionInput: {
            code: 'print(1)',
            language: CodeExecutionLanguage.PYTHON,
            inputFiles: [],
          },
        }),
      ).resolves.toMatchObject({stdout: 'hello world'});
      expect(
        mockClient.agentEnginesInternal.sandboxes.createInternal,
      ).toHaveBeenLastCalledWith(expect.objectContaining({name: ENGINE_NAME}));
    });

    it('skips state reads and writes when session identity is incomplete', async () => {
      const ctx = makeContext({
        userId: '',
        state: {[PYTHON_STATE_KEY]: SANDBOX_NAME},
      });
      const exec = new AgentEngineSandboxCodeExecutor({
        agentEngineResourceName: ENGINE_NAME,
        client: mockClient as unknown as Client,
      });

      await exec.executeCode({
        invocationContext: ctx,
        codeExecutionInput: {
          code: 'print(1)',
          language: CodeExecutionLanguage.PYTHON,
          inputFiles: [],
        },
      });

      expect(
        mockClient.agentEnginesInternal.sandboxes.getInternal,
      ).not.toHaveBeenCalled();
      expect(
        mockClient.agentEnginesInternal.sandboxes.createInternal,
      ).toHaveBeenCalledWith(
        expect.objectContaining({
          config: expect.objectContaining({displayName: 'default_sandbox'}),
        }),
      );
      expect(ctx.session!.state![CONTEXT_KEY]).toBeUndefined();
    });
  });

  describe('sandboxTtl and file contentEncoding', () => {
    function makeContext(): InvocationContext {
      return {
        session: {
          id: 'session-1',
          appName: '123',
          userId: 'user-1',
          events: [],
          lastUpdateTime: Date.now(),
          state: {},
        },
      } as unknown as InvocationContext;
    }

    it('defaults sandbox TTL to 3600s when sandboxTtl is omitted', async () => {
      const exec = new AgentEngineSandboxCodeExecutor({
        agentEngineResourceName:
          'projects/test-project/locations/us-central1/reasoningEngines/123',
        client: mockClient as unknown as Client,
      });

      await exec.executeCode({
        invocationContext: makeContext(),
        codeExecutionInput: {
          code: 'print(1)',
          language: CodeExecutionLanguage.PYTHON,
          inputFiles: [],
        },
      });

      expect(
        mockClient.agentEnginesInternal.sandboxes.createInternal,
      ).toHaveBeenCalledWith(
        expect.objectContaining({
          config: expect.objectContaining({
            ttl: '3600s',
          }),
        }),
      );
    });

    it.each(['600s', '86400s', '0.5s', '31536000s'])(
      'forwards custom sandboxTtl %s to sandbox creation',
      async (sandboxTtl) => {
        const exec = new AgentEngineSandboxCodeExecutor({
          agentEngineResourceName:
            'projects/test-project/locations/us-central1/reasoningEngines/123',
          sandboxTtl,
          client: mockClient as unknown as Client,
        });

        await exec.executeCode({
          invocationContext: makeContext(),
          codeExecutionInput: {
            code: 'print(1)',
            language: CodeExecutionLanguage.PYTHON,
            inputFiles: [],
          },
        });

        expect(
          mockClient.agentEnginesInternal.sandboxes.createInternal,
        ).toHaveBeenCalledWith(
          expect.objectContaining({
            config: expect.objectContaining({
              ttl: sandboxTtl,
            }),
          }),
        );
      },
    );

    it.each([
      '',
      '   ',
      '0s',
      '0.0s',
      '-60s',
      '3600',
      '1h',
      ' 3600s',
      '3600s ',
      '1.1234567890s',
      123 as unknown as string,
    ])('rejects invalid sandboxTtl %j with InputValidationError', (badTtl) => {
      expect(
        () =>
          new AgentEngineSandboxCodeExecutor({
            agentEngineResourceName:
              'projects/test-project/locations/us-central1/reasoningEngines/123',
            sandboxTtl: badTtl,
            client: mockClient as unknown as Client,
          }),
      ).toThrow(InputValidationError);
    });

    it('base64-encodes UTF-8 inputFiles while preserving BASE64 and omitted contentEncoding', async () => {
      const exec = new AgentEngineSandboxCodeExecutor({
        sandboxResourceName:
          'projects/test-project/locations/us-central1/reasoningEngines/123/sandboxEnvironments/456',
        client: mockClient as unknown as Client,
      });

      const utf8Text = 'hello, café\nline2';
      const pngBase64 = Buffer.from([0x89, 0x50, 0x4e, 0x47]).toString(
        'base64',
      );
      const legacyBase64 = Buffer.from('a,b,c', 'utf-8').toString('base64');

      await exec.executeCode({
        invocationContext: makeContext(),
        codeExecutionInput: {
          code: 'print(1)',
          language: CodeExecutionLanguage.PYTHON,
          inputFiles: [
            {
              name: 'notes.txt',
              content: utf8Text,
              contentEncoding: FileContentEncoding.UTF8,
              mimeType: 'text/plain',
            },
            {
              name: 'image.png',
              content: pngBase64,
              contentEncoding: FileContentEncoding.BASE64,
              mimeType: 'image/png',
            },
            {
              name: 'legacy.csv',
              content: legacyBase64,
              mimeType: 'text/csv',
            },
          ],
        },
      });

      expect(
        mockClient.agentEnginesInternal.sandboxes.executeCodeInternal,
      ).toHaveBeenCalledWith(
        expect.objectContaining({
          inputs: [
            expect.objectContaining({mimeType: 'application/json'}),
            {
              mimeType: 'text/plain',
              data: Buffer.from(utf8Text, 'utf-8').toString('base64'),
              metadata: {
                attributes: {
                  file_name: Buffer.from('notes.txt').toString('base64'),
                },
              },
            },
            {
              mimeType: 'image/png',
              data: pngBase64,
              metadata: {
                attributes: {
                  file_name: Buffer.from('image.png').toString('base64'),
                },
              },
            },
            {
              mimeType: 'text/csv',
              data: legacyBase64,
              metadata: {
                attributes: {
                  file_name: Buffer.from('legacy.csv').toString('base64'),
                },
              },
            },
          ],
        }),
      );
    });

    it('sets contentEncoding to BASE64 on returned outputFiles', async () => {
      const payloadBase64 = Buffer.from('row1,row2\n1,2\n', 'utf-8').toString(
        'base64',
      );
      mockClient.agentEnginesInternal.sandboxes.executeCodeInternal.mockResolvedValue(
        {
          outputs: [
            {
              mimeType: 'text/csv',
              data: payloadBase64,
              metadata: {
                attributes: {
                  file_name: Buffer.from('out.csv').toString('base64'),
                },
              },
            },
            {
              mimeType: 'text/plain',
              metadata: {
                attributes: {
                  file_name: Buffer.from('empty.txt').toString('base64'),
                },
              },
            },
          ],
        },
      );

      const exec = new AgentEngineSandboxCodeExecutor({
        sandboxResourceName:
          'projects/test-project/locations/us-central1/reasoningEngines/123/sandboxEnvironments/456',
        client: mockClient as unknown as Client,
      });

      const result = await exec.executeCode({
        invocationContext: makeContext(),
        codeExecutionInput: {
          code: 'print(1)',
          language: CodeExecutionLanguage.PYTHON,
          inputFiles: [],
        },
      });

      expect(result.outputFiles).toEqual([
        {
          name: 'out.csv',
          content: payloadBase64,
          contentEncoding: FileContentEncoding.BASE64,
          mimeType: 'text/csv',
        },
        {
          name: 'empty.txt',
          content: '',
          contentEncoding: FileContentEncoding.BASE64,
          mimeType: 'text/plain',
        },
      ]);
    });

    it('round-trips UTF-8 inputs and materialized outputs through RunSkillScriptTool', async () => {
      const outputDir = await fs.mkdtemp(
        path.join(os.tmpdir(), 'sandbox_skill_test_'),
      );
      try {
        const expectedOutText = 'computed=99\n';
        mockClient.agentEnginesInternal.sandboxes.executeCodeInternal.mockResolvedValue(
          {
            outputs: [
              {
                mimeType: 'application/json',
                data: Buffer.from(
                  JSON.stringify({msg_out: 'done', msg_err: ''}),
                ).toString('base64'),
              },
              {
                mimeType: 'text/plain',
                data: Buffer.from(expectedOutText, 'utf-8').toString('base64'),
                metadata: {
                  attributes: {
                    file_name: Buffer.from('summary.txt').toString('base64'),
                  },
                },
              },
            ],
          },
        );

        const exec = new AgentEngineSandboxCodeExecutor({
          agentEngineResourceName:
            'projects/test-project/locations/us-central1/reasoningEngines/123',
          sandboxTtl: '1800s',
          client: mockClient as unknown as Client,
        });

        const scriptSrc = 'print("skill script")\n';
        const csvAsset = 'k,v\na,1\n';
        const skill = {
          frontmatter: {name: 'calc', description: 'calc skill'},
          instructions: 'Run calc.',
          resources: {
            scripts: {'run.py': {src: scriptSrc}},
            assets: {'input.csv': csvAsset},
          },
        };
        const toolset = new SkillToolset([skill], {
          codeExecutor: exec,
          scriptOutputDir: outputDir,
        });
        const tool = new RunSkillScriptTool(toolset);

        const toolContext = new Context({
          invocationContext: new InvocationContext({
            invocationId: 'inv-skill-sandbox',
            agent: new LlmAgent({
              name: 'skill-agent',
              model: 'gemini-flash-latest',
            }),
            session: createSession({
              id: 'sess-skill-sandbox',
              appName: 'skill-app',
              userId: 'user-1',
            }),
            pluginManager: new PluginManager([]),
          }),
        });

        const result = (await tool.runAsync({
          args: {skill_name: 'calc', script_path: 'scripts/run.py'},
          toolContext,
        })) as {outputFiles: Array<{contentEncoding?: FileContentEncoding}>};

        expect(
          mockClient.agentEnginesInternal.sandboxes.createInternal,
        ).toHaveBeenCalledWith(
          expect.objectContaining({
            config: expect.objectContaining({ttl: '1800s'}),
          }),
        );
        expect(
          mockClient.agentEnginesInternal.sandboxes.executeCodeInternal,
        ).toHaveBeenCalledWith(
          expect.objectContaining({
            inputs: expect.arrayContaining([
              expect.objectContaining({
                data: Buffer.from(scriptSrc, 'utf-8').toString('base64'),
                metadata: {
                  attributes: {
                    file_name: Buffer.from('scripts/run.py').toString('base64'),
                  },
                },
              }),
              expect.objectContaining({
                data: Buffer.from(csvAsset, 'utf-8').toString('base64'),
                metadata: {
                  attributes: {
                    file_name:
                      Buffer.from('assets/input.csv').toString('base64'),
                  },
                },
              }),
            ]),
          }),
        );
        expect(result.outputFiles[0].contentEncoding).toBe(
          FileContentEncoding.BASE64,
        );
        expect(
          await fs.readFile(path.join(outputDir, 'summary.txt'), 'utf-8'),
        ).toBe(expectedOutText);
      } finally {
        await fs.rm(outputDir, {recursive: true, force: true});
      }
    });
  });
});
