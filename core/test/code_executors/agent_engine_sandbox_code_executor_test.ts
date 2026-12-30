/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {Client} from '@google-cloud/agentplatform';
import {
  AgentEngineSandboxCodeExecutor,
  BaseLlm,
  BaseLlmConnection,
  CodeExecutionLanguage,
  InMemoryRunner,
  InputValidationError,
  InvocationContext,
  LlmAgent,
  LlmRequest,
  LlmResponse,
} from '@google/adk';
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';
import {CONTEXT_KEY} from '../../src/code_executors/code_executor_context.js';
import {internalStateKey} from '../../src/sessions/internal_state.js';
import {logger} from '../../src/utils/logger.js';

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
            displayName: 'default_sandbox',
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

    it('creates agent engine and sandbox with default_sandbox displayName without mutating session state', async () => {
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
      ).toHaveBeenCalledWith(
        expect.objectContaining({
          config: {
            displayName: 'default_sandbox',
            ttl: '31536000s',
          },
        }),
      );
      expect(invocationContext.session?.state).toEqual({});
      expect(result.stdout).toBe('hello world');
    });

    it('reuses process-cached sandbox on subsequent calls without mutating session state', async () => {
      await executor.executeCode({
        invocationContext,
        codeExecutionInput: {
          code: 'print("first")',
          language: CodeExecutionLanguage.PYTHON,
          inputFiles: [],
        },
      });
      await executor.executeCode({
        invocationContext,
        codeExecutionInput: {
          code: 'print("second")',
          language: CodeExecutionLanguage.PYTHON,
          inputFiles: [],
        },
      });

      expect(
        mockClient.agentEnginesInternal.createInternal,
      ).toHaveBeenCalledTimes(1);
      expect(
        mockClient.agentEnginesInternal.sandboxes.createInternal,
      ).toHaveBeenCalledTimes(1);
      expect(
        mockClient.agentEnginesInternal.sandboxes.getInternal,
      ).toHaveBeenCalledTimes(1);
      expect(
        mockClient.agentEnginesInternal.sandboxes.getInternal,
      ).toHaveBeenCalledWith({
        name: 'projects/test-project/locations/us-central1/reasoningEngines/123/sandboxEnvironments/456',
      });
      expect(
        mockClient.agentEnginesInternal.sandboxes.executeCodeInternal,
      ).toHaveBeenCalledTimes(2);
      expect(invocationContext.session?.state).toEqual({});
    });

    it.each([
      {
        label: 'non-running state',
        setupGetInternal: () =>
          mockClient.agentEnginesInternal.sandboxes.getInternal.mockResolvedValueOnce(
            {
              name: 'projects/test-project/locations/us-central1/reasoningEngines/123/sandboxEnvironments/456',
              state: 'STATE_EXPIRED',
              displayName: 'default_sandbox',
            },
          ),
      },
      {
        label: 'undefined sandbox response',
        setupGetInternal: () =>
          mockClient.agentEnginesInternal.sandboxes.getInternal.mockResolvedValueOnce(
            undefined,
          ),
      },
      {
        label: 'mismatched codeLanguage in spec',
        setupGetInternal: () =>
          mockClient.agentEnginesInternal.sandboxes.getInternal.mockResolvedValueOnce(
            {
              name: 'projects/test-project/locations/us-central1/reasoningEngines/123/sandboxEnvironments/456',
              state: 'STATE_RUNNING',
              displayName: 'default_sandbox',
              spec: {
                codeExecutionEnvironment: {
                  codeLanguage: 'LANGUAGE_JAVASCRIPT',
                },
              },
            },
          ),
      },
      {
        label: 'getInternal rejection',
        setupGetInternal: () =>
          mockClient.agentEnginesInternal.sandboxes.getInternal.mockRejectedValueOnce(
            new Error('API Error'),
          ),
      },
    ])(
      'creates a fresh sandbox when cached lookup hits $label',
      async ({setupGetInternal}) => {
        const replacementName =
          'projects/test-project/locations/us-central1/reasoningEngines/123/sandboxEnvironments/789';

        await executor.executeCode({
          invocationContext,
          codeExecutionInput: {
            code: 'print("first")',
            language: CodeExecutionLanguage.PYTHON,
            inputFiles: [],
          },
        });

        setupGetInternal();
        mockClient.agentEnginesInternal.sandboxes.createInternal.mockResolvedValueOnce(
          {
            name: 'operations/create-sandbox-op-2',
            done: true,
            response: {name: replacementName},
          },
        );

        await executor.executeCode({
          invocationContext,
          codeExecutionInput: {
            code: 'print("second")',
            language: CodeExecutionLanguage.PYTHON,
            inputFiles: [],
          },
        });

        expect(
          mockClient.agentEnginesInternal.sandboxes.getInternal,
        ).toHaveBeenCalledTimes(1);
        expect(
          mockClient.agentEnginesInternal.sandboxes.createInternal,
        ).toHaveBeenCalledTimes(2);
        expect(
          mockClient.agentEnginesInternal.sandboxes.executeCodeInternal,
        ).toHaveBeenLastCalledWith(
          expect.objectContaining({name: replacementName}),
        );
      },
    );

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

    it('leaves missing session state undefined', async () => {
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

      expect(contextWithoutState.session?.state).toBeUndefined();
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
    it('creates sandbox with LANGUAGE_JAVASCRIPT for JAVASCRIPT language without mutating session state', async () => {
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
          config: expect.objectContaining({
            displayName: 'default_sandbox',
          }),
        }),
      );
      expect(invocationContext.session?.state).toEqual({});
    });

    it('ignores pre-populated legacy sandbox names in session state and leaves state unmutated', async () => {
      const legacyPythonStateKey = internalStateKey(
        'sandbox_name_language_python',
      );
      const legacySandbox =
        'projects/test-project/locations/us-central1/reasoningEngines/123/sandboxEnvironments/999';
      invocationContext.session.state = {
        [legacyPythonStateKey]: legacySandbox,
        [CONTEXT_KEY]: {
          [legacyPythonStateKey]: legacySandbox,
        },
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
      ).not.toHaveBeenCalled();
      expect(
        mockClient.agentEnginesInternal.sandboxes.createInternal,
      ).toHaveBeenCalledTimes(1);
      expect(invocationContext.session.state).toEqual({
        [legacyPythonStateKey]: legacySandbox,
        [CONTEXT_KEY]: {
          [legacyPythonStateKey]: legacySandbox,
        },
      });
    });

    it('reuses a single process-cached sandbox across multiple turns with InMemoryRunner without writing session state', async () => {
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
        if (!session) {
          throw new Error('Expected session to remain stored.');
        }
        storedStates.push(session.state);
      }

      expect(created).toBe(1);
      expect(
        stubClient.agentEnginesInternal.sandboxes.getInternal,
      ).toHaveBeenCalledTimes(2);
      const expectedSandbox =
        'projects/p/locations/us-central1/reasoningEngines/1/sandboxEnvironments/1';
      expect(
        stubClient.agentEnginesInternal.sandboxes.executeCodeInternal,
      ).toHaveBeenCalledTimes(3);
      for (const call of stubClient.agentEnginesInternal.sandboxes
        .executeCodeInternal.mock.calls) {
        expect(call[0]).toMatchObject({name: expectedSandbox});
      }
      const pythonStateKey = internalStateKey('sandbox_name_language_python');
      for (const state of storedStates) {
        expect(Object.hasOwn(state, pythonStateKey)).toBe(false);
        expect(JSON.stringify(state)).not.toContain(pythonStateKey);
      }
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

    it('rejects invalid projectId and location', () => {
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
      ['non-string response name', 12345],
      ['missing response name', undefined],
    ])(
      'rejects out-of-scope or malformed %s from createInternal without caching it',
      async (_label, responseName) => {
        mockClient.agentEnginesInternal.sandboxes.createInternal.mockResolvedValueOnce(
          {
            name: 'operations/bad-sandbox-response',
            done: true,
            response: {name: responseName},
          },
        );
        const exec = new AgentEngineSandboxCodeExecutor({
          agentEngineResourceName: ENGINE_NAME,
          client: mockClient as unknown as Client,
        });
        const ctx = makeContext();

        await expect(
          exec.executeCode({
            invocationContext: ctx,
            codeExecutionInput: {
              code: 'print(1)',
              language: CodeExecutionLanguage.PYTHON,
              inputFiles: [],
            },
          }),
        ).rejects.toThrow(InputValidationError);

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
        ).toHaveBeenCalledTimes(2);
      },
    );

    it('rejects string sandbox project when agentEngineResourceName uses numeric project number', async () => {
      const numericEngine =
        'projects/123456789/locations/us-central1/reasoningEngines/123';
      mockClient.agentEnginesInternal.sandboxes.createInternal.mockResolvedValueOnce(
        {
          done: true,
          response: {
            name: 'projects/test-project/locations/us-central1/reasoningEngines/123/sandboxEnvironments/456',
          },
        },
      );
      const exec = new AgentEngineSandboxCodeExecutor({
        agentEngineResourceName: numericEngine,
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
      ).rejects.toThrow(InputValidationError);
      expect(
        mockClient.agentEnginesInternal.sandboxes.getInternal,
      ).not.toHaveBeenCalled();
    });

    it('canonically reconstructs and caches sandbox name when createInternal returns a numeric project number for a named-project engine', async () => {
      const numericCreatedName =
        'projects/999888777/locations/us-central1/reasoningEngines/123/sandboxEnvironments/777';
      const reconstructedName = `${ENGINE_NAME}/sandboxEnvironments/777`;
      mockClient.agentEnginesInternal.sandboxes.createInternal.mockResolvedValueOnce(
        {
          done: true,
          response: {name: numericCreatedName},
        },
      );
      mockClient.agentEnginesInternal.sandboxes.getInternal.mockResolvedValueOnce(
        {
          name: numericCreatedName,
          state: 'STATE_RUNNING',
          displayName: 'default_sandbox',
          spec: {codeExecutionEnvironment: {codeLanguage: 'LANGUAGE_PYTHON'}},
        },
      );

      const ctx = makeContext();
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
      await exec.executeCode({
        invocationContext: ctx,
        codeExecutionInput: {
          code: 'print(2)',
          language: CodeExecutionLanguage.PYTHON,
          inputFiles: [],
        },
      });

      expect(
        mockClient.agentEnginesInternal.sandboxes.createInternal,
      ).toHaveBeenCalledTimes(1);
      expect(
        mockClient.agentEnginesInternal.sandboxes.getInternal,
      ).toHaveBeenCalledWith({name: reconstructedName});
      expect(
        mockClient.agentEnginesInternal.sandboxes.executeCodeInternal,
      ).toHaveBeenNthCalledWith(
        1,
        expect.objectContaining({name: reconstructedName}),
      );
      expect(
        mockClient.agentEnginesInternal.sandboxes.executeCodeInternal,
      ).toHaveBeenNthCalledWith(
        2,
        expect.objectContaining({name: reconstructedName}),
      );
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
        let validOpIndex = 0;
        for (const validOp of [
          'operations/op-1.2_3',
          'projects/test-project/locations/us-central1/operations/op-1',
          'projects/test-project/locations/us-central1/reasoningEngines/123/operations/op-1',
          'projects/test-project/locations/us-central1/reasoningEngines/123/sandboxEnvironments/456/operations/op-1',
        ]) {
          validOpIndex += 1;
          mockClient.agentEnginesInternal.sandboxes.createInternal.mockResolvedValueOnce(
            {
              name: validOp,
              done: false,
            },
          );
          const execPromise = execWithEngine.executeCode({
            invocationContext: makeContext({
              id: `session-valid-op-${validOpIndex}`,
            }),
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
      const numericProjectEngine =
        'projects/987654321/locations/us-central1/reasoningEngines/123';

      for (const options of [
        {projectId: 'test-project', sandboxResourceName: otherProjectSandbox},
        {
          projectId: '111222333',
          sandboxResourceName: numericProjectSandbox,
        },
        {
          projectId: '987654321',
          sandboxResourceName: SANDBOX_NAME,
        },
        {location: 'us-central1', sandboxResourceName: otherLocationSandbox},
        {
          projectId: 'other-project',
          agentEngineResourceName: ENGINE_NAME,
        },
        {
          projectId: '987654321',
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
          agentEngineResourceName: numericProjectEngine,
        },
        {
          sandboxResourceName: SANDBOX_NAME,
          agentEngineResourceName:
            'projects/other-project/locations/us-central1/reasoningEngines/123',
        },
        {
          sandboxResourceName: SANDBOX_NAME,
          agentEngineResourceName: numericProjectEngine,
        },
        {
          projectId: 'test-project',
          sandboxResourceName: SANDBOX_NAME,
          agentEngineResourceName: numericProjectEngine,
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

    it('accepts matching explicit options, one-way numeric resource projects with named configured projects, and overrides ambient env defaults with resource names', async () => {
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
            projectId: 'test-project',
            agentEngineResourceName: numericProjectEngine,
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

    it.each([
      {label: 'empty userId', overrides: {userId: ''}},
      {label: 'empty appName', overrides: {appName: ''}},
      {label: 'empty session id', overrides: {id: ''}},
    ])(
      'bypasses cache without mutating session state when $label is incomplete',
      async ({overrides}) => {
        const ctx = makeContext({
          ...overrides,
          state: {existingKey: 'keep'},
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
        await exec.executeCode({
          invocationContext: ctx,
          codeExecutionInput: {
            code: 'print(2)',
            language: CodeExecutionLanguage.PYTHON,
            inputFiles: [],
          },
        });

        expect(
          mockClient.agentEnginesInternal.sandboxes.getInternal,
        ).not.toHaveBeenCalled();
        expect(
          mockClient.agentEnginesInternal.sandboxes.createInternal,
        ).toHaveBeenCalledTimes(2);
        expect(
          mockClient.agentEnginesInternal.sandboxes.createInternal,
        ).toHaveBeenCalledWith(
          expect.objectContaining({
            config: expect.objectContaining({displayName: 'default_sandbox'}),
          }),
        );
        expect(ctx.session?.state).toEqual({existingKey: 'keep'});
      },
    );

    it('isolates cached sandboxes across (appName, userId, sessionId, language) tuples and reuses on repeat', async () => {
      let createdCount = 0;
      const createdByName = new Map<string, string>();
      mockClient.agentEnginesInternal.sandboxes.createInternal.mockImplementation(
        async ({
          spec,
        }: {
          spec?: {codeExecutionEnvironment?: {codeLanguage?: string}};
        }) => {
          createdCount += 1;
          const name = `${ENGINE_NAME}/sandboxEnvironments/${createdCount}`;
          createdByName.set(
            name,
            spec?.codeExecutionEnvironment?.codeLanguage ?? 'LANGUAGE_PYTHON',
          );
          return {done: true, response: {name}};
        },
      );
      mockClient.agentEnginesInternal.sandboxes.getInternal.mockImplementation(
        async ({name}: {name: string}) => ({
          name,
          state: 'STATE_RUNNING',
          displayName: 'default_sandbox',
          spec: {
            codeExecutionEnvironment: {
              codeLanguage: createdByName.get(name),
            },
          },
        }),
      );

      const exec = new AgentEngineSandboxCodeExecutor({
        agentEngineResourceName: ENGINE_NAME,
        client: mockClient as unknown as Client,
      });

      const base = makeContext({appName: 'app-1', userId: 'u-1', id: 's-1'});
      const diffApp = makeContext({appName: 'app-2', userId: 'u-1', id: 's-1'});
      const diffUser = makeContext({
        appName: 'app-1',
        userId: 'u-2',
        id: 's-1',
      });
      const diffSess = makeContext({
        appName: 'app-1',
        userId: 'u-1',
        id: 's-2',
      });

      await exec.executeCode({
        invocationContext: base,
        codeExecutionInput: {
          code: 'print(1)',
          language: CodeExecutionLanguage.PYTHON,
          inputFiles: [],
        },
      });
      await exec.executeCode({
        invocationContext: diffApp,
        codeExecutionInput: {
          code: 'print(2)',
          language: CodeExecutionLanguage.PYTHON,
          inputFiles: [],
        },
      });
      await exec.executeCode({
        invocationContext: diffUser,
        codeExecutionInput: {
          code: 'print(3)',
          language: CodeExecutionLanguage.PYTHON,
          inputFiles: [],
        },
      });
      await exec.executeCode({
        invocationContext: diffSess,
        codeExecutionInput: {
          code: 'print(4)',
          language: CodeExecutionLanguage.PYTHON,
          inputFiles: [],
        },
      });
      await exec.executeCode({
        invocationContext: base,
        codeExecutionInput: {
          code: 'console.log(5)',
          language: CodeExecutionLanguage.JAVASCRIPT,
          inputFiles: [],
        },
      });

      expect(createdCount).toBe(5);

      await exec.executeCode({
        invocationContext: base,
        codeExecutionInput: {
          code: 'print("again")',
          language: CodeExecutionLanguage.PYTHON,
          inputFiles: [],
        },
      });

      expect(createdCount).toBe(5);
      expect(
        mockClient.agentEnginesInternal.sandboxes.getInternal,
      ).toHaveBeenCalledWith({
        name: `${ENGINE_NAME}/sandboxEnvironments/1`,
      });
    });

    it('deduplicates concurrent same-key sandbox creations without blocking distinct keys and clears pending state on error', async () => {
      let resolveFirstCreate: (value: unknown) => void = () => {};
      let rejectFirstCreate: (reason: unknown) => void = () => {};
      let firstCreateStarted = false;
      let resolveStartedSignal: () => void = () => {};
      const firstStartedPromise = new Promise<void>((resolve) => {
        resolveStartedSignal = resolve;
      });

      mockClient.agentEnginesInternal.sandboxes.createInternal.mockImplementation(
        async () => {
          if (!firstCreateStarted) {
            firstCreateStarted = true;
            resolveStartedSignal();
            return new Promise((resolve, reject) => {
              resolveFirstCreate = resolve;
              rejectFirstCreate = reject;
            });
          }
          return {
            done: true,
            response: {name: `${ENGINE_NAME}/sandboxEnvironments/2`},
          };
        },
      );

      const exec = new AgentEngineSandboxCodeExecutor({
        agentEngineResourceName: ENGINE_NAME,
        client: mockClient as unknown as Client,
      });
      const sharedCtx = makeContext({id: 'shared-key'});
      const otherCtx = makeContext({id: 'other-key'});

      const p1 = exec.executeCode({
        invocationContext: sharedCtx,
        codeExecutionInput: {
          code: 'print(1)',
          language: CodeExecutionLanguage.PYTHON,
          inputFiles: [],
        },
      });
      await firstStartedPromise;
      const p2 = exec.executeCode({
        invocationContext: sharedCtx,
        codeExecutionInput: {
          code: 'print(2)',
          language: CodeExecutionLanguage.PYTHON,
          inputFiles: [],
        },
      });

      // A distinct key proceeds immediately while shared-key is still pending.
      await exec.executeCode({
        invocationContext: otherCtx,
        codeExecutionInput: {
          code: 'print("other")',
          language: CodeExecutionLanguage.PYTHON,
          inputFiles: [],
        },
      });
      expect(
        mockClient.agentEnginesInternal.sandboxes.createInternal,
      ).toHaveBeenCalledTimes(2);

      resolveFirstCreate({
        done: true,
        response: {name: `${ENGINE_NAME}/sandboxEnvironments/1`},
      });
      await Promise.all([p1, p2]);
      expect(
        mockClient.agentEnginesInternal.sandboxes.createInternal,
      ).toHaveBeenCalledTimes(2);
      expect(
        mockClient.agentEnginesInternal.sandboxes.executeCodeInternal,
      ).toHaveBeenCalledWith(
        expect.objectContaining({name: `${ENGINE_NAME}/sandboxEnvironments/1`}),
      );

      // Verify concurrent failure shares one createInternal call and cleans up pending state.
      mockClient.agentEnginesInternal.sandboxes.createInternal.mockClear();
      firstCreateStarted = false;
      const failureStartedPromise = new Promise<void>((resolve) => {
        resolveStartedSignal = resolve;
      });
      const failCtx = makeContext({id: 'failing-key'});

      const f1 = exec.executeCode({
        invocationContext: failCtx,
        codeExecutionInput: {
          code: 'print(1)',
          language: CodeExecutionLanguage.PYTHON,
          inputFiles: [],
        },
      });
      await failureStartedPromise;
      const f2 = exec.executeCode({
        invocationContext: failCtx,
        codeExecutionInput: {
          code: 'print(2)',
          language: CodeExecutionLanguage.PYTHON,
          inputFiles: [],
        },
      });

      const sharedFailure = new Error('transient create failure');
      rejectFirstCreate(sharedFailure);
      await expect(f1).rejects.toThrow('transient create failure');
      await expect(f2).rejects.toThrow('transient create failure');
      expect(
        mockClient.agentEnginesInternal.sandboxes.createInternal,
      ).toHaveBeenCalledTimes(1);

      await exec.executeCode({
        invocationContext: failCtx,
        codeExecutionInput: {
          code: 'print(3)',
          language: CodeExecutionLanguage.PYTHON,
          inputFiles: [],
        },
      });
      expect(
        mockClient.agentEnginesInternal.sandboxes.createInternal,
      ).toHaveBeenCalledTimes(2);
    });

    it('evicts the least-recently-used cached sandbox once the 1024-entry cap is exceeded', async () => {
      const createdBySession = new Map<string, string>();
      mockClient.agentEnginesInternal.sandboxes.createInternal.mockImplementation(
        async () => {
          const nextId = createdBySession.size + 1;
          const name = `${ENGINE_NAME}/sandboxEnvironments/${nextId}`;
          createdBySession.set(name, name);
          return {done: true, response: {name}};
        },
      );
      mockClient.agentEnginesInternal.sandboxes.getInternal.mockImplementation(
        async ({name}: {name: string}) => ({
          name,
          state: 'STATE_RUNNING',
          displayName: 'default_sandbox',
          spec: {codeExecutionEnvironment: {codeLanguage: 'LANGUAGE_PYTHON'}},
        }),
      );

      const exec = new AgentEngineSandboxCodeExecutor({
        agentEngineResourceName: ENGINE_NAME,
        client: mockClient as unknown as Client,
      });

      const runForSession = (sessionId: string) =>
        exec.executeCode({
          invocationContext: makeContext({id: sessionId}),
          codeExecutionInput: {
            code: 'print(1)',
            language: CodeExecutionLanguage.PYTHON,
            inputFiles: [],
          },
        });

      await runForSession('s-0');
      await runForSession('s-1');
      // Refresh s-0 so s-1 becomes the least-recently-used entry.
      await runForSession('s-0');
      for (let idx = 2; idx <= 1024; idx += 1) {
        await runForSession(`s-${idx}`);
      }

      mockClient.agentEnginesInternal.sandboxes.getInternal.mockClear();
      mockClient.agentEnginesInternal.sandboxes.createInternal.mockClear();

      await runForSession('s-0');
      expect(
        mockClient.agentEnginesInternal.sandboxes.getInternal,
      ).toHaveBeenCalledWith({
        name: `${ENGINE_NAME}/sandboxEnvironments/1`,
      });
      expect(
        mockClient.agentEnginesInternal.sandboxes.createInternal,
      ).not.toHaveBeenCalled();

      mockClient.agentEnginesInternal.sandboxes.getInternal.mockClear();
      await runForSession('s-1');
      expect(
        mockClient.agentEnginesInternal.sandboxes.getInternal,
      ).not.toHaveBeenCalled();
      expect(
        mockClient.agentEnginesInternal.sandboxes.createInternal,
      ).toHaveBeenCalledTimes(1);
    });

    it('formats message-less LRO error objects as JSON for both Agent Engine and Sandbox creation', async () => {
      const lroError = {code: 13, status: 'INTERNAL'};
      const expectedJson = JSON.stringify(lroError);

      const execNoEngine = new AgentEngineSandboxCodeExecutor({
        client: mockClient as unknown as Client,
      });
      mockClient.agentEnginesInternal.createInternal.mockResolvedValueOnce({
        name: 'operations/engine-json-err',
        done: true,
        error: lroError,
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
      ).rejects.toThrow(`Agent Engine creation failed: ${expectedJson}`);

      const execWithEngine = new AgentEngineSandboxCodeExecutor({
        agentEngineResourceName: ENGINE_NAME,
        client: mockClient as unknown as Client,
      });
      mockClient.agentEnginesInternal.sandboxes.createInternal.mockResolvedValueOnce(
        {
          name: 'operations/sandbox-json-err',
          done: true,
          error: lroError,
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
      ).rejects.toThrow(`Sandbox creation failed: ${expectedJson}`);
    });
  });
});
