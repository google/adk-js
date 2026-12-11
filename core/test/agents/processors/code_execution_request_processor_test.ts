/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  BaseAgent,
  BaseLlm,
  type BaseLlmConnection,
  BuiltInCodeExecutor,
  DatabaseSessionService,
  FileContentEncoding,
  InMemoryArtifactService,
  InMemoryRunner,
  InvocationContext,
  LlmAgent,
  type LlmRequest,
  type LlmResponse,
  PluginManager,
  Runner,
  ScopedArtifactService,
  State,
  createSession,
  logger,
} from '@google/adk';
import type {Content} from '@google/genai';
import {MikroORM} from '@mikro-orm/core';
import {SqliteDriver} from '@mikro-orm/sqlite';
import {execFileSync} from 'node:child_process';
import {describe, expect, it, vi} from 'vitest';
import {
  CODE_EXECUTION_REQUEST_PROCESSOR,
  CodeExecutionResponseProcessor,
} from '../../../src/agents/processors/code_execution_request_processor.js';
import {
  BaseCodeExecutor,
  type ExecuteCodeParams,
} from '../../../src/code_executors/base_code_executor.js';
import {
  type CodeExecutionInput,
  type CodeExecutionResult,
} from '../../../src/code_executors/code_execution_utils.js';
import {
  CONTEXT_KEY,
  CodeExecutorContext,
} from '../../../src/code_executors/code_executor_context.js';
import {tempInternalStateKey} from '../../../src/sessions/internal_state.js';
import {base64Encode} from '../../../src/utils/env_aware_utils.js';

const INPUT_FILE_KEY = tempInternalStateKey('code_executor_input_files');
const ERROR_COUNT_KEY = tempInternalStateKey('code_executor_error_counts');
const CODE_EXECUTION_RESULTS_KEY = tempInternalStateKey(
  'code_execution_results',
);

class MockBaseAgent extends BaseAgent {
  constructor(name: string) {
    super({name});
  }
  protected async *runAsyncImpl(_context: InvocationContext) {}
  protected async *runLiveImpl(_context: InvocationContext) {}
}

class TestCodeExecutor extends BaseCodeExecutor {
  async executeCode(_params: ExecuteCodeParams): Promise<CodeExecutionResult> {
    return {stdout: '', stderr: '', outputFiles: []};
  }
}

class RecordingCodeExecutor extends BaseCodeExecutor {
  readonly inputs: CodeExecutionInput[] = [];

  constructor(private readonly result: CodeExecutionResult) {
    super();
    this.optimizeDataFile = true;
  }

  async executeCode(params: ExecuteCodeParams): Promise<CodeExecutionResult> {
    this.inputs.push(params.codeExecutionInput);
    return this.result;
  }
}

function createMockInvocationContext(agent: BaseAgent): InvocationContext {
  return new InvocationContext({
    invocationId: 'test-invocation',
    agent,
    session: createSession({
      id: 'test-session',
      events: [],
      appName: 'test-app',
      userId: 'test-user',
    }),
    pluginManager: new PluginManager([]),
  });
}

function createContextWithArtifacts(agent: BaseAgent): {
  ctx: InvocationContext;
  artifactService: ScopedArtifactService;
} {
  const artifactService = new ScopedArtifactService(
    new InMemoryArtifactService(),
    'test-app',
    'test-user',
    'test-session',
  );
  const ctx = new InvocationContext({
    invocationId: 'test-invocation',
    agent,
    session: createSession({
      id: 'test-session',
      events: [],
      appName: 'test-app',
      userId: 'test-user',
    }),
    pluginManager: new PluginManager([]),
    artifactService,
  });
  return {ctx, artifactService};
}

function createLlmRequest(overrides: Partial<LlmRequest> = {}): LlmRequest {
  return {
    contents: [],
    toolsDict: {},
    liveConnectConfig: {},
    ...overrides,
  };
}

async function collectEvents<T>(gen: AsyncGenerator<T>): Promise<T[]> {
  const results: T[] = [];
  for await (const event of gen) {
    results.push(event);
  }
  return results;
}

const CSV_TEXT = 'a,b\n1,2\n';

describe('CodeExecutionRequestProcessor', () => {
  describe('early-exit paths', () => {
    it('yields no events and leaves request unchanged for a non-LlmAgent', async () => {
      const agent = new MockBaseAgent('non-llm-agent');
      const ctx = createMockInvocationContext(agent);
      const llmRequest = createLlmRequest({
        contents: [{role: 'user', parts: [{text: 'hello'}]}],
      });

      const events = await collectEvents(
        CODE_EXECUTION_REQUEST_PROCESSOR.runAsync(ctx, llmRequest),
      );

      expect(events).toHaveLength(0);
      expect(llmRequest.contents).toHaveLength(1);
    });

    it('yields no events when LlmAgent has no codeExecutor', async () => {
      const agent = new LlmAgent({
        name: 'agent-no-executor',
        model: 'gemini-2.5-flash',
      });
      const ctx = createMockInvocationContext(agent);
      const llmRequest = createLlmRequest({
        contents: [{role: 'user', parts: [{text: 'hello'}]}],
      });

      const events = await collectEvents(
        CODE_EXECUTION_REQUEST_PROCESSOR.runAsync(ctx, llmRequest),
      );

      expect(events).toHaveLength(0);
    });

    it('calls runPreProcessor and proceeds to convertCodeExecutionParts when codeExecutor is BaseCodeExecutor', async () => {
      const executor = new TestCodeExecutor();
      const agent = new LlmAgent({
        name: 'agent-with-executor',
        model: 'gemini-2.5-flash',
        codeExecutor: executor,
      });
      const ctx = createMockInvocationContext(agent);
      const llmRequest = createLlmRequest({
        contents: [{role: 'user', parts: [{text: 'hello'}]}],
      });

      // Should not throw — runPreProcessor exits early because
      // isBuiltInCodeExecutor is false and optimizeDataFile is false
      const events = await collectEvents(
        CODE_EXECUTION_REQUEST_PROCESSOR.runAsync(ctx, llmRequest),
      );

      expect(events).toHaveLength(0);
      // Content should still be present after processing
      expect(llmRequest.contents).toHaveLength(1);
    });
  });

  describe('data files', () => {
    function createCsvRequest(): LlmRequest {
      return createLlmRequest({
        contents: [
          {
            role: 'user',
            parts: [
              {text: 'Summarize this file.'},
              {
                inlineData: {
                  mimeType: 'text/csv',
                  data: base64Encode(CSV_TEXT),
                },
              },
            ],
          },
        ],
      });
    }

    function createAgent(executor: BaseCodeExecutor): LlmAgent {
      return new LlmAgent({
        name: 'data_agent',
        model: 'gemini-flash-latest',
        codeExecutor: executor,
      });
    }

    it('executes crop from the generated data-file helper', async () => {
      const executor = new RecordingCodeExecutor({
        stdout: '',
        stderr: '',
        outputFiles: [],
      });
      const {ctx} = createContextWithArtifacts(createAgent(executor));

      await collectEvents(
        CODE_EXECUTION_REQUEST_PROCESSOR.runAsync(ctx, createCsvRequest()),
      );

      // Run the actual helper with Python's standard library, without pandas
      // or a remote code executor.
      const result = execFileSync(
        process.env.PYTHON ??
          (process.platform === 'win32' ? 'python' : 'python3'),
        [
          '-c',
          `import ast, json, sys
source = ast.parse(sys.stdin.read())
functions = ast.Module(body=[node for node in source.body
    if isinstance(node, ast.FunctionDef) and node.name == 'crop'], type_ignores=[])
namespace = {}
exec(compile(functions, '<data-file-helper>', 'exec'), namespace)
crop = namespace['crop']
print(json.dumps([crop('short'), crop('a' * 65), crop('abcd', 3), crop('abcd', 2)]))`,
        ],
        {input: executor.inputs[0].code, encoding: 'utf8'},
      );
      expect(JSON.parse(result)).toEqual([
        'short',
        'a'.repeat(61) + '...',
        '...',
        'ab',
      ]);
    });

    it('replaces the inline CSV part with a text placeholder and passes the file to the executor', async () => {
      const executor = new RecordingCodeExecutor({
        stdout: 'explored',
        stderr: '',
        outputFiles: [],
      });
      const {ctx} = createContextWithArtifacts(createAgent(executor));
      const llmRequest = createCsvRequest();

      await collectEvents(
        CODE_EXECUTION_REQUEST_PROCESSOR.runAsync(ctx, llmRequest),
      );

      expect(llmRequest.contents[0].parts![1]).toEqual({
        text: '\nAvailable file: `data_1_2.csv`\n',
      });
      expect(executor.inputs).toHaveLength(1);
      expect(executor.inputs[0].inputFiles).toEqual([
        {name: 'data_1_2.csv', content: CSV_TEXT, mimeType: 'text/csv'},
      ]);
    });

    it('adds the executor stdout to the request as user text', async () => {
      const executor = new RecordingCodeExecutor({
        stdout: 'Total rows: 1',
        stderr: '',
        outputFiles: [],
      });
      const {ctx} = createContextWithArtifacts(createAgent(executor));
      const llmRequest = createCsvRequest();

      await collectEvents(
        CODE_EXECUTION_REQUEST_PROCESSOR.runAsync(ctx, llmRequest),
      );

      const last = llmRequest.contents[llmRequest.contents.length - 1];
      expect(last.role).toBe('user');
      expect(last.parts).toEqual([
        {
          text: '```tool_output\nCode execution result:\nTotal rows: 1\n\n```',
        },
      ]);
    });

    it('saves a UTF-8 output file as base64 inline data', async () => {
      const executor = new RecordingCodeExecutor({
        stdout: '',
        stderr: '',
        outputFiles: [
          {
            name: 'summary.txt',
            content: 'hello',
            contentEncoding: FileContentEncoding.UTF8,
            mimeType: 'text/plain',
          },
        ],
      });
      const {ctx, artifactService} = createContextWithArtifacts(
        createAgent(executor),
      );
      const saveSpy = vi.spyOn(artifactService, 'saveArtifact');

      await collectEvents(
        CODE_EXECUTION_REQUEST_PROCESSOR.runAsync(ctx, createCsvRequest()),
      );

      expect(saveSpy).toHaveBeenCalledWith({
        filename: 'summary.txt',
        artifact: {
          inlineData: {data: base64Encode('hello'), mimeType: 'text/plain'},
        },
      });
    });

    it('saves a base64 output file unchanged', async () => {
      const encoded = base64Encode('\x89PNG');
      const executor = new RecordingCodeExecutor({
        stdout: '',
        stderr: '',
        outputFiles: [
          {
            name: 'chart.png',
            content: encoded,
            contentEncoding: FileContentEncoding.BASE64,
            mimeType: 'image/png',
          },
        ],
      });
      const {ctx, artifactService} = createContextWithArtifacts(
        createAgent(executor),
      );
      const saveSpy = vi.spyOn(artifactService, 'saveArtifact');

      await collectEvents(
        CODE_EXECUTION_REQUEST_PROCESSOR.runAsync(ctx, createCsvRequest()),
      );

      expect(saveSpy).toHaveBeenCalledWith({
        filename: 'chart.png',
        artifact: {inlineData: {data: encoded, mimeType: 'image/png'}},
      });
    });

    it.each(['constructor', 'toString', '__proto__'])(
      'ignores prototype-property inlineData.mimeType %j without crashing',
      async (mimeType) => {
        const executor = new RecordingCodeExecutor({
          stdout: '',
          stderr: '',
          outputFiles: [],
        });
        const {ctx} = createContextWithArtifacts(createAgent(executor));
        const llmRequest = createLlmRequest({
          contents: [
            {
              role: 'user',
              parts: [
                {
                  inlineData: {
                    mimeType,
                    data: base64Encode(CSV_TEXT),
                  },
                },
              ],
            },
          ],
        });

        await collectEvents(
          CODE_EXECUTION_REQUEST_PROCESSOR.runAsync(ctx, llmRequest),
        );

        expect(executor.inputs).toEqual([]);
        expect(llmRequest.contents[0].parts?.[0].inlineData?.mimeType).toBe(
          mimeType,
        );
      },
    );

    it.each(['constructor', 'toString', '__proto__'])(
      'skips pre-stored input files with prototype-property mimeType %j in getDataFilePreprocessingCode',
      async (mimeType) => {
        const executor = new RecordingCodeExecutor({
          stdout: '',
          stderr: '',
          outputFiles: [],
        });
        const {ctx} = createContextWithArtifacts(createAgent(executor));
        ctx.session.state[INPUT_FILE_KEY] = [
          {
            name: 'data_1_1.csv',
            content: CSV_TEXT,
            mimeType,
          },
        ];
        const llmRequest = createLlmRequest({
          contents: [{role: 'user', parts: [{text: 'explore'}]}],
        });

        await collectEvents(
          CODE_EXECUTION_REQUEST_PROCESSOR.runAsync(ctx, llmRequest),
        );

        expect(executor.inputs).toEqual([]);
      },
    );

    it('skips inlineData parts with missing or non-string data', async () => {
      const executor = new RecordingCodeExecutor({
        stdout: '',
        stderr: '',
        outputFiles: [],
      });
      const {ctx} = createContextWithArtifacts(createAgent(executor));
      const malformedContent: Content = JSON.parse(
        '{"role":"user","parts":[{"inlineData":{"mimeType":"text/csv"}},{"inlineData":{"mimeType":"text/csv","data":123}}]}',
      );
      const llmRequest = createLlmRequest({
        contents: [malformedContent],
      });

      await collectEvents(
        CODE_EXECUTION_REQUEST_PROCESSOR.runAsync(ctx, llmRequest),
      );

      expect(executor.inputs).toEqual([]);
      expect(llmRequest.contents[0].parts).toHaveLength(2);
      expect(llmRequest.contents[0].parts?.[0].inlineData).toBeDefined();
      expect(llmRequest.contents[0].parts?.[1].inlineData).toBeDefined();
    });

    it('skips inlineData parts whose base64 payload fails browser window.atob decoding', async () => {
      const executor = new RecordingCodeExecutor({
        stdout: '',
        stderr: '',
        outputFiles: [],
      });
      const {ctx} = createContextWithArtifacts(createAgent(executor));
      const llmRequest = createLlmRequest({
        contents: [
          {
            role: 'user',
            parts: [
              {
                inlineData: {
                  mimeType: 'text/csv',
                  data: 'not!valid!base64',
                },
              },
            ],
          },
        ],
      });

      const debugSpy = vi.spyOn(logger, 'debug').mockImplementation(() => {});
      vi.stubGlobal('window', {
        atob: () => {
          throw new DOMException(
            'The string to be decoded is not correctly encoded.',
            'InvalidCharacterError',
          );
        },
      });
      try {
        await collectEvents(
          CODE_EXECUTION_REQUEST_PROCESSOR.runAsync(ctx, llmRequest),
        );

        expect(executor.inputs).toEqual([]);
        expect(llmRequest.contents[0].parts?.[0].inlineData).toBeDefined();
        expect(debugSpy).toHaveBeenCalledWith(
          expect.stringContaining('invalid base64 payload'),
        );
      } finally {
        vi.unstubAllGlobals();
        debugSpy.mockRestore();
      }
    });

    it.each([
      "my'file\n.csv",
      'a"b.csv',
      '.csv',
      '.hidden.csv',
      'class.csv',
      'for.csv',
    ])(
      'generates valid Python preprocessing code for tricky CSV filename %j',
      async (fileName) => {
        const executor = new RecordingCodeExecutor({
          stdout: '',
          stderr: '',
          outputFiles: [],
        });
        const {ctx} = createContextWithArtifacts(createAgent(executor));
        ctx.session.state[INPUT_FILE_KEY] = [
          {
            name: fileName,
            content: CSV_TEXT,
            mimeType: 'text/csv',
          },
        ];
        const llmRequest = createLlmRequest({
          contents: [{role: 'user', parts: [{text: 'explore'}]}],
        });

        await collectEvents(
          CODE_EXECUTION_REQUEST_PROCESSOR.runAsync(ctx, llmRequest),
        );

        expect(executor.inputs).toHaveLength(1);
        const parsedArg = execFileSync(
          process.env.PYTHON ??
            (process.platform === 'win32' ? 'python' : 'python3'),
          [
            '-c',
            `import ast, json, sys
tree = ast.parse(sys.stdin.read())
calls = [
    node for node in ast.walk(tree)
    if isinstance(node, ast.Call)
    and isinstance(node.func, ast.Attribute)
    and node.func.attr == 'read_csv'
]
assert len(calls) == 1, f'Expected 1 pd.read_csv call, got {len(calls)}'
print(json.dumps(ast.literal_eval(calls[0].args[0])))`,
          ],
          {input: executor.inputs[0].code, encoding: 'utf8'},
        );
        expect(JSON.parse(parsedArg)).toBe(fileName);
      },
    );

    it.each([
      ['pd.csv', '_pd'],
      ['crop.csv', '_crop'],
      ['explore_df.csv', '_explore_df'],
      ['len.csv', '_len'],
      ['str.csv', '_str'],
      ['list.csv', '_list'],
      ['print.csv', '_print'],
      ['__builtins__.csv', '___builtins__'],
      ['__debug__.csv', '___debug__'],
    ])(
      'prefixes reserved helper, builtin, or dunder symbol %j as %j without shadowing helpers',
      async (fileName, expectedVarName) => {
        const executor = new RecordingCodeExecutor({
          stdout: '',
          stderr: '',
          outputFiles: [],
        });
        const {ctx} = createContextWithArtifacts(createAgent(executor));
        ctx.session.state[INPUT_FILE_KEY] = [
          {
            name: fileName,
            content: CSV_TEXT,
            mimeType: 'text/csv',
          },
        ];
        const llmRequest = createLlmRequest({
          contents: [{role: 'user', parts: [{text: 'explore'}]}],
        });

        await collectEvents(
          CODE_EXECUTION_REQUEST_PROCESSOR.runAsync(ctx, llmRequest),
        );

        expect(executor.inputs).toHaveLength(1);
        const output = execFileSync(
          process.env.PYTHON ??
            (process.platform === 'win32' ? 'python' : 'python3'),
          [
            '-c',
            `import ast, contextlib, json, sys, types

code = sys.stdin.read()
expected_var = sys.argv[1]
expected_file = sys.argv[2]

tree = ast.parse(code)
assigns = [node for node in tree.body if isinstance(node, ast.Assign)]
assert len(assigns) == 1, f'Expected 1 top-level assignment, got {len(assigns)}'
assert len(assigns[0].targets) == 1 and isinstance(assigns[0].targets[0], ast.Name)
assert assigns[0].targets[0].id == expected_var, (
    f'Expected target {expected_var!r}, got {assigns[0].targets[0].id!r}'
)

explore_calls = [
    node.value for node in tree.body
    if isinstance(node, ast.Expr)
    and isinstance(node.value, ast.Call)
    and isinstance(node.value.func, ast.Name)
    and node.value.func.id == 'explore_df'
]
assert len(explore_calls) == 1, f'Expected 1 explore_df call, got {len(explore_calls)}'
assert len(explore_calls[0].args) == 1 and isinstance(explore_calls[0].args[0], ast.Name)
assert explore_calls[0].args[0].id == expected_var, (
    f'Expected explore_df({expected_var}), got explore_df({explore_calls[0].args[0].id})'
)

loaded_files = []

class StubSeries:
  def __init__(self, values):
    self._values = values
  def unique(self):
    return self._values
  def apply(self, fn):
    return StubSeries([fn(v) for v in self._values])
  def rename(self, _name):
    return self
  def __rsub__(self, other):
    return StubSeries([other - v for v in self._values])

class StubNulls:
  def sum(self):
    return StubSeries([0])

class StubIndex:
  name = None

class StubDataFrame:
  def __init__(self):
    self.dtypes = StubSeries(['int64'])
    self.shape = (1, 1)
    self.index = StubIndex()
  def __len__(self):
    return 1
  def isnull(self):
    return StubNulls()
  def apply(self, fn):
    return StubSeries([fn(StubSeries([1]))])

pandas_stub = types.ModuleType('pandas')
pandas_stub.DataFrame = StubDataFrame
pandas_stub.option_context = lambda *args: contextlib.nullcontext()
pandas_stub.concat = lambda parts, axis=1: StubDataFrame()
def read_csv(name):
  loaded_files.append(name)
  return StubDataFrame()
pandas_stub.read_csv = read_csv
sys.modules['pandas'] = pandas_stub

namespace = {}
exec(compile(code, '<generated-preprocess>', 'exec'), namespace)
assert expected_var in namespace
assert loaded_files == [expected_file]
print(json.dumps({'var': expected_var, 'loaded': loaded_files}))`,
            expectedVarName,
            fileName,
          ],
          {input: executor.inputs[0].code, encoding: 'utf8'},
        );
        expect(JSON.parse(output.trim().split('\n').pop() ?? '')).toEqual({
          var: expectedVarName,
          loaded: [fileName],
        });
      },
    );
  });

  it('stops without invoking executeCode when consumer breaks after the first preprocessed event', async () => {
    const executor = new RecordingCodeExecutor({
      stdout: 'explored',
      stderr: '',
      outputFiles: [],
    });
    const agent = new LlmAgent({
      name: 'earlyBreakPreprocessAgent',
      model: 'gemini-flash-latest',
      codeExecutor: executor,
    });
    const {ctx} = createContextWithArtifacts(agent);
    const llmRequest = createLlmRequest({
      contents: [
        {
          role: 'user',
          parts: [
            {text: 'Inspect CSV.'},
            {
              inlineData: {
                mimeType: 'text/csv',
                data: base64Encode(CSV_TEXT),
              },
            },
          ],
        },
      ],
    });

    const collected = [];
    for await (const event of CODE_EXECUTION_REQUEST_PROCESSOR.runAsync(
      ctx,
      llmRequest,
    )) {
      collected.push(event);
      break;
    }

    expect(collected).toHaveLength(1);
    expect(executor.inputs).toHaveLength(0);
  });
});

describe('CodeExecutionResponseProcessor', () => {
  const responseProcessor = new CodeExecutionResponseProcessor();

  describe('early-exit paths', () => {
    it('yields no events for a partial response', async () => {
      const agent = new LlmAgent({
        name: 'agent',
        model: 'gemini-2.5-flash',
        codeExecutor: new TestCodeExecutor(),
      });
      const ctx = createMockInvocationContext(agent);
      const partialResponse = {
        partial: true,
        content: {role: 'model', parts: [{text: 'thinking...'}]},
      };

      const events = await collectEvents(
        responseProcessor.runAsync(ctx, partialResponse),
      );

      expect(events).toHaveLength(0);
    });

    it('yields no events for a non-LlmAgent', async () => {
      const agent = new MockBaseAgent('non-llm');
      const ctx = createMockInvocationContext(agent);
      const llmResponse = {
        partial: false,
        content: {role: 'model', parts: [{text: 'done'}]},
      };

      const events = await collectEvents(
        responseProcessor.runAsync(ctx, llmResponse),
      );

      expect(events).toHaveLength(0);
    });

    it('yields no events when LlmAgent has no codeExecutor', async () => {
      const agent = new LlmAgent({
        name: 'agent-no-executor',
        model: 'gemini-2.5-flash',
      });
      const ctx = createMockInvocationContext(agent);
      const llmResponse = {
        partial: false,
        content: {role: 'model', parts: [{text: 'done'}]},
      };

      const events = await collectEvents(
        responseProcessor.runAsync(ctx, llmResponse),
      );

      expect(events).toHaveLength(0);
    });

    it('yields no events when response has no content', async () => {
      const agent = new LlmAgent({
        name: 'agent-with-executor',
        model: 'gemini-2.5-flash',
        codeExecutor: new TestCodeExecutor(),
      });
      const ctx = createMockInvocationContext(agent);
      const llmResponse = {partial: false};

      const events = await collectEvents(
        responseProcessor.runAsync(ctx, llmResponse),
      );

      expect(events).toHaveLength(0);
    });

    it('yields no events when response content has no code block', async () => {
      const agent = new LlmAgent({
        name: 'agent-with-executor',
        model: 'gemini-2.5-flash',
        codeExecutor: new TestCodeExecutor(),
      });
      const ctx = createMockInvocationContext(agent);
      const llmResponse = {
        partial: false,
        content: {role: 'model', parts: [{text: 'plain text response'}]},
      };

      const events = await collectEvents(
        responseProcessor.runAsync(ctx, llmResponse),
      );

      expect(events).toHaveLength(0);
    });

    it('stops without invoking executeCode or clearing response content when consumer breaks after the first response event', async () => {
      const executor = new RecordingCodeExecutor({
        stdout: 'ok',
        stderr: '',
        outputFiles: [],
      });
      const agent = new LlmAgent({
        name: 'earlyBreakPostprocessAgent',
        model: 'gemini-flash-latest',
        codeExecutor: executor,
      });
      const ctx = createMockInvocationContext(agent);
      const llmResponse: LlmResponse = {
        partial: false,
        content: {
          role: 'model',
          parts: [{text: '```python\nprint(1)\n```'}],
        },
      };

      const collected = [];
      for await (const event of responseProcessor.runAsync(ctx, llmResponse)) {
        collected.push(event);
        break;
      }

      expect(collected).toHaveLength(1);
      expect(executor.inputs).toHaveLength(0);
      expect(llmResponse.content).toBeDefined();
    });
  });

  describe('code execution', () => {
    it('runs the code block, reports the output and saves a UTF-8 file as base64', async () => {
      const executor = new RecordingCodeExecutor({
        stdout: '2',
        stderr: '',
        outputFiles: [
          {
            name: 'result.txt',
            content: '2',
            contentEncoding: FileContentEncoding.UTF8,
            mimeType: 'text/plain',
          },
        ],
      });
      const agent = new LlmAgent({
        name: 'agent-with-executor',
        model: 'gemini-flash-latest',
        codeExecutor: executor,
      });
      const {ctx, artifactService} = createContextWithArtifacts(agent);
      const saveSpy = vi.spyOn(artifactService, 'saveArtifact');
      const llmResponse = {
        partial: false,
        content: {
          role: 'model',
          parts: [{text: '```python\nprint(1 + 1)\n```'}],
        },
      };

      const events = await collectEvents(
        responseProcessor.runAsync(ctx, llmResponse),
      );

      expect(executor.inputs.map((input) => input.code)).toEqual([
        'print(1 + 1)',
      ]);
      expect(events).toHaveLength(2);
      expect(events[1].content?.parts?.[0].codeExecutionResult?.output).toBe(
        'Code execution result:\n2\n\n\nSaved artifacts:\n`result.txt`',
      );
      expect(saveSpy).toHaveBeenCalledWith({
        filename: 'result.txt',
        artifact: {
          inlineData: {data: base64Encode('2'), mimeType: 'text/plain'},
        },
      });
      expect(llmResponse.content).toBeUndefined();
    });

    it('runs code that writes no files without an artifact service', async () => {
      const executor = new RecordingCodeExecutor({
        stdout: '2',
        stderr: '',
        outputFiles: [],
      });
      const agent = new LlmAgent({
        name: 'agent-with-executor',
        model: 'gemini-flash-latest',
        codeExecutor: executor,
      });
      const ctx = createMockInvocationContext(agent);
      const llmResponse = {
        partial: false,
        content: {
          role: 'model',
          parts: [{text: '```python\nprint(1 + 1)\n```'}],
        },
      };

      const events = await collectEvents(
        responseProcessor.runAsync(ctx, llmResponse),
      );

      expect(events).toHaveLength(2);
      expect(events[1].content?.parts?.[0].codeExecutionResult?.output).toBe(
        'Code execution result:\n2\n',
      );
    });

    it('still requires an artifact service when the code writes files', async () => {
      const executor = new RecordingCodeExecutor({
        stdout: '',
        stderr: '',
        outputFiles: [
          {
            name: 'result.txt',
            content: '2',
            contentEncoding: FileContentEncoding.UTF8,
            mimeType: 'text/plain',
          },
        ],
      });
      const agent = new LlmAgent({
        name: 'agent-with-executor',
        model: 'gemini-flash-latest',
        codeExecutor: executor,
      });
      const ctx = createMockInvocationContext(agent);
      const llmResponse = {
        partial: false,
        content: {
          role: 'model',
          parts: [{text: '```python\nprint(1 + 1)\n```'}],
        },
      };

      await expect(
        collectEvents(responseProcessor.runAsync(ctx, llmResponse)),
      ).rejects.toThrow('Artifact service is not initialized.');
    });

    it('records an own artifactDelta entry when output file name is __proto__', async () => {
      const executor = new RecordingCodeExecutor({
        stdout: 'ok',
        stderr: '',
        outputFiles: [
          {
            name: '__proto__',
            content: 'payload',
            contentEncoding: FileContentEncoding.UTF8,
            mimeType: 'text/plain',
          },
        ],
      });
      const agent = new LlmAgent({
        name: 'agent-with-executor',
        model: 'gemini-flash-latest',
        codeExecutor: executor,
      });
      const {ctx} = createContextWithArtifacts(agent);
      const llmResponse = {
        partial: false,
        content: {
          role: 'model',
          parts: [{text: '```python\nprint(1)\n```'}],
        },
      };

      const events = await collectEvents(
        responseProcessor.runAsync(ctx, llmResponse),
      );

      expect(events).toHaveLength(2);
      const delta = events[1].actions.artifactDelta;
      expect(Object.hasOwn(delta, '__proto__')).toBe(true);
      expect(Object.getOwnPropertyDescriptor(delta, '__proto__')?.value).toBe(
        0,
      );
      expect(Object.getPrototypeOf(delta)).toBe(Object.prototype);
      expect(Object.getPrototypeOf({})).toBe(Object.prototype);
    });
  });

  describe('runner state boundaries and persistence', () => {
    it('prevents caller-supplied state and stateDelta from injecting legacy or internal code-executor keys', async () => {
      class InspectingExecutor extends BaseCodeExecutor {
        observedExecutionId: string | undefined;
        observedInputFiles: ReturnType<CodeExecutorContext['getInputFiles']> =
          [];
        observedProcessedFiles: string[] = [];
        observedErrorCount = -1;

        constructor() {
          super();
          this.stateful = true;
          this.optimizeDataFile = true;
        }

        override async executeCode(
          params: ExecuteCodeParams,
        ): Promise<CodeExecutionResult> {
          const execCtx = new CodeExecutorContext(
            new State(params.invocationContext.session.state),
          );
          this.observedExecutionId = execCtx.getExecutionId();
          this.observedInputFiles = [...execCtx.getInputFiles()];
          this.observedProcessedFiles = [...execCtx.getProcessedFileNames()];
          this.observedErrorCount = execCtx.getErrorCount(
            params.invocationContext.invocationId,
          );
          return {stdout: 'ok', stderr: '', outputFiles: []};
        }
      }

      class OneShotCodeLlm extends BaseLlm {
        private called = false;
        constructor() {
          super({model: 'one-shot-code'});
        }
        async *generateContentAsync(): AsyncGenerator<LlmResponse, void, void> {
          if (!this.called) {
            this.called = true;
            yield {
              content: {
                role: 'model',
                parts: [{text: '```python\nprint(1)\n```'}],
              },
            };
            return;
          }
          yield {content: {role: 'model', parts: [{text: 'done'}]}};
        }
        async connect(): Promise<BaseLlmConnection> {
          throw new Error('unused');
        }
      }

      const executor = new InspectingExecutor();
      const agent = new LlmAgent({
        name: 'codeRunnerAgent',
        model: new OneShotCodeLlm(),
        codeExecutor: executor,
      });
      const runner = new InMemoryRunner({agent, appName: 'security-app'});

      const spoofedFile = {
        name: 'injected.csv',
        content: 'secret',
        mimeType: 'text/csv',
      };
      const session = await runner.sessionService.createSession({
        appName: 'security-app',
        userId: 'user-1',
        state: {
          _code_execution_context: {
            execution_session_id: 'spoofed-legacy-id',
            processed_input_files: ['injected.csv'],
          },
          _code_executor_input_files: [spoofedFile],
          [CONTEXT_KEY]: {
            execution_session_id: 'spoofed-internal-id',
          },
          [INPUT_FILE_KEY]: [spoofedFile],
          [ERROR_COUNT_KEY]: {'inv-spoof': 99},
          [CODE_EXECUTION_RESULTS_KEY]: {'inv-spoof': []},
        },
      });

      const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => {});
      try {
        for await (const _ of runner.runAsync({
          userId: 'user-1',
          sessionId: session.id,
          newMessage: {role: 'user', parts: [{text: 'hello'}]},
          stateDelta: {
            _code_executor_input_files: [spoofedFile],
            [CONTEXT_KEY]: {execution_session_id: 'spoofed-delta-id'},
            [INPUT_FILE_KEY]: [spoofedFile],
            [ERROR_COUNT_KEY]: {'inv-delta': 99},
            [CODE_EXECUTION_RESULTS_KEY]: {'inv-delta': []},
          },
        })) {
          // drain
        }
      } finally {
        warnSpy.mockRestore();
      }

      expect(executor.observedExecutionId).toBe(session.id);
      expect(executor.observedInputFiles).toEqual([]);
      expect(executor.observedProcessedFiles).toEqual([]);
      expect(executor.observedErrorCount).toBe(0);
    });

    it('enforces errorRetryAttempts across yielded events when using DatabaseSessionService', async () => {
      class AlwaysFailingExecutor extends BaseCodeExecutor {
        executeCount = 0;

        constructor() {
          super();
          this.errorRetryAttempts = 2;
        }

        override async executeCode(): Promise<CodeExecutionResult> {
          this.executeCount++;
          return {
            stdout: '',
            stderr: 'ZeroDivisionError: division by zero',
            outputFiles: [],
          };
        }
      }

      class AlwaysEmitCodeLlm extends BaseLlm {
        callCount = 0;
        constructor() {
          super({model: 'always-emit-code'});
        }
        async *generateContentAsync(): AsyncGenerator<LlmResponse, void, void> {
          this.callCount++;
          yield {
            content: {
              role: 'model',
              parts: [{text: '```python\n1 / 0\n```'}],
            },
          };
        }
        async connect(): Promise<BaseLlmConnection> {
          throw new Error('unused');
        }
      }

      const origInit = MikroORM.init.bind(MikroORM);
      let orm: {close(): Promise<void>} | undefined;
      const initSpy = vi
        .spyOn(MikroORM, 'init')
        .mockImplementation(async (...args) => {
          const instance = await origInit(...args);
          orm = instance;
          return instance;
        });

      try {
        const sessionService = new DatabaseSessionService({
          dbName: ':memory:',
          driver: SqliteDriver,
          allowGlobalContext: true,
        });
        await sessionService.init();

        const executor = new AlwaysFailingExecutor();
        const llm = new AlwaysEmitCodeLlm();
        const agent = new LlmAgent({
          name: 'dbRetryAgent',
          model: llm,
          codeExecutor: executor,
        });
        const runner = new Runner({
          appName: 'db-retry-app',
          agent,
          sessionService,
          artifactService: new InMemoryArtifactService(),
        });

        const session = await sessionService.createSession({
          appName: 'db-retry-app',
          userId: 'user-1',
        });

        for await (const _ of runner.runAsync({
          userId: 'user-1',
          sessionId: session.id,
          newMessage: {role: 'user', parts: [{text: 'run code'}]},
        })) {
          // drain
        }

        expect(executor.executeCount).toBe(2);
        expect(llm.callCount).toBe(3);
      } finally {
        initSpy.mockRestore();
        await orm?.close();
      }
    });

    it('preserves preprocessor error counts and context across yielded events in DatabaseSessionService', async () => {
      class FailingPreprocessExecutor extends BaseCodeExecutor {
        executeCount = 0;

        constructor() {
          super();
          this.stateful = true;
          this.optimizeDataFile = true;
          this.errorRetryAttempts = 1;
        }

        override async executeCode(): Promise<CodeExecutionResult> {
          this.executeCount++;
          return {
            stdout: '',
            stderr: 'CSV parse failed',
            outputFiles: [],
          };
        }
      }

      class CodeAfterPreprocessLlm extends BaseLlm {
        constructor() {
          super({model: 'code-after-preprocess-llm'});
        }
        async *generateContentAsync(): AsyncGenerator<LlmResponse, void, void> {
          yield {
            content: {
              role: 'model',
              parts: [{text: '```python\nprint("should not run")\n```'}],
            },
          };
        }
        async connect(): Promise<BaseLlmConnection> {
          throw new Error('unused');
        }
      }

      const origInit = MikroORM.init.bind(MikroORM);
      let orm: {close(): Promise<void>} | undefined;
      const initSpy = vi
        .spyOn(MikroORM, 'init')
        .mockImplementation(async (...args) => {
          const instance = await origInit(...args);
          orm = instance;
          return instance;
        });

      try {
        const sessionService = new DatabaseSessionService({
          dbName: ':memory:',
          driver: SqliteDriver,
          allowGlobalContext: true,
        });
        await sessionService.init();

        const executor = new FailingPreprocessExecutor();
        const agent = new LlmAgent({
          name: 'dbPreprocessAgent',
          model: new CodeAfterPreprocessLlm(),
          codeExecutor: executor,
        });
        const runner = new Runner({
          appName: 'db-preprocess-app',
          agent,
          sessionService,
          artifactService: new InMemoryArtifactService(),
        });

        const session = await sessionService.createSession({
          appName: 'db-preprocess-app',
          userId: 'user-1',
        });

        for await (const _ of runner.runAsync({
          userId: 'user-1',
          sessionId: session.id,
          newMessage: {
            role: 'user',
            parts: [
              {text: 'Inspect this CSV.'},
              {
                inlineData: {
                  mimeType: 'text/csv',
                  data: base64Encode(CSV_TEXT),
                },
              },
            ],
          },
        })) {
          // drain
        }

        expect(executor.executeCount).toBe(1);
        const storedSession = await sessionService.getSession({
          appName: 'db-preprocess-app',
          userId: 'user-1',
          sessionId: session.id,
        });
        if (!storedSession) {
          throw new Error('Expected session to be persisted.');
        }
        expect(storedSession.state[CONTEXT_KEY]).toEqual({
          execution_session_id: session.id,
          processed_input_files: ['data_1_2.csv'],
        });
      } finally {
        initSpy.mockRestore();
        await orm?.close();
      }
    });
  });

  describe('InvocationContext codeExecutor override', () => {
    it('applies BuiltInCodeExecutor override to LlmRequest via CodeExecutionRequestProcessor without mutating agent.codeExecutor', async () => {
      const rootAgent = new LlmAgent({
        name: 'rootOverrideAgent',
        model: 'gemini-2.5-flash',
      });
      const builtIn = new BuiltInCodeExecutor();
      const ctx = new InvocationContext({
        invocationId: 'inv-builtin-override',
        agent: rootAgent,
        session: createSession({
          id: 'sess-builtin-override',
          events: [],
          appName: 'test-app',
          userId: 'test-user',
        }),
        pluginManager: new PluginManager([]),
        codeExecutor: builtIn,
      });
      const llmRequest = createLlmRequest({
        model: 'gemini-2.5-flash',
        contents: [{role: 'user', parts: [{text: 'compute 2+2'}]}],
      });

      const events = await collectEvents(
        CODE_EXECUTION_REQUEST_PROCESSOR.runAsync(ctx, llmRequest),
      );

      expect(events).toHaveLength(0);
      expect(llmRequest.config?.tools).toEqual([{codeExecution: {}}]);
      expect(rootAgent.codeExecutor).toBeUndefined();
    });

    it('uses override for runPreProcessor, convertCodeExecutionParts, runPostProcessor, and stateful getOrSetExecutionId', async () => {
      class CustomStatefulExecutor extends BaseCodeExecutor {
        readonly executedInputs: CodeExecutionInput[] = [];

        constructor() {
          super();
          this.stateful = true;
          this.optimizeDataFile = true;
          this.codeBlockDelimiters = [['<run>\n', '\n</run>']];
          this.executionResultDelimiters = ['<out>\n', '\n</out>'];
        }

        override async executeCode(
          params: ExecuteCodeParams,
        ): Promise<CodeExecutionResult> {
          this.executedInputs.push(params.codeExecutionInput);
          return {
            stdout: 'ok',
            stderr: '',
            outputFiles: [],
          };
        }
      }

      const overrideExecutor = new CustomStatefulExecutor();
      const rootAgent = new LlmAgent({
        name: 'statefulOverrideAgent',
        model: 'gemini-2.5-flash',
      });
      const session = createSession({
        id: 'sess-stateful-override',
        events: [],
        appName: 'test-app',
        userId: 'test-user',
      });
      const ctx = new InvocationContext({
        invocationId: 'inv-stateful-override',
        agent: rootAgent,
        session,
        pluginManager: new PluginManager([]),
        codeExecutor: overrideExecutor,
      });

      const llmRequest = createLlmRequest({
        contents: [
          {
            role: 'user',
            parts: [
              {text: 'Inspect CSV.'},
              {
                inlineData: {
                  mimeType: 'text/csv',
                  data: base64Encode(CSV_TEXT),
                },
              },
            ],
          },
          {
            role: 'model',
            parts: [{executableCode: {code: 'print(1)'}}],
          },
        ],
      });

      const preEvents = await collectEvents(
        CODE_EXECUTION_REQUEST_PROCESSOR.runAsync(ctx, llmRequest),
      );
      expect(preEvents.length).toBeGreaterThan(0);
      expect(overrideExecutor.executedInputs).toHaveLength(1);
      expect(overrideExecutor.executedInputs[0].executionId).toBe(
        'sess-stateful-override',
      );
      expect(llmRequest.contents[1].parts?.[0]).toEqual({
        text: '<run>\nprint(1)\n</run>',
      });

      const responseProcessor = new CodeExecutionResponseProcessor();
      const llmResponse: LlmResponse = {
        partial: false,
        content: {
          role: 'model',
          parts: [{text: '<run>\nprint(2)\n</run>'}],
        },
      };
      const postEvents = await collectEvents(
        responseProcessor.runAsync(ctx, llmResponse),
      );
      expect(postEvents).toHaveLength(2);
      expect(overrideExecutor.executedInputs).toHaveLength(2);
      expect(overrideExecutor.executedInputs[1].executionId).toBe(
        'sess-stateful-override',
      );
      expect(
        postEvents[1].content?.parts?.[0].codeExecutionResult?.output,
      ).toBe('Code execution result:\nok\n');
      expect(llmResponse.content).toBeUndefined();

      if (!postEvents[1].content) {
        throw new Error('Expected postEvents[1].content to be defined.');
      }
      const nextTurnRequest = createLlmRequest({
        contents: [postEvents[1].content],
      });
      await collectEvents(
        CODE_EXECUTION_REQUEST_PROCESSOR.runAsync(ctx, nextTurnRequest),
      );
      expect(nextTurnRequest.contents[0].parts?.[0]).toEqual({
        text: '<out>\nCode execution result:\nok\n\n</out>',
      });
      expect(rootAgent.codeExecutor).toBeUndefined();
    });

    it('isolates the override to the owning agent across spreads, in-place agent reassignment, sub-agent hops, root restoration, and clone clearing', async () => {
      const subAgent = new LlmAgent({
        name: 'subOverrideAgent',
        model: 'gemini-2.5-flash',
      });
      const grandchildAgent = new LlmAgent({
        name: 'grandchildOverrideAgent',
        model: 'gemini-2.5-flash',
      });
      const rootAgent = new LlmAgent({
        name: 'ownerRootAgent',
        model: 'gemini-2.5-flash',
        subAgents: [subAgent],
      });
      const overrideExecutor = new BuiltInCodeExecutor();
      const rootCtx = new InvocationContext({
        invocationId: 'inv-scope-test',
        agent: rootAgent,
        session: createSession({
          id: 'sess-scope-test',
          events: [],
          appName: 'test-app',
          userId: 'test-user',
        }),
        pluginManager: new PluginManager([]),
        codeExecutor: overrideExecutor,
      });

      // Sub-agent context derived via spread drops the override.
      const subCtx = new InvocationContext({...rootCtx, agent: subAgent});
      expect(subCtx.codeExecutor).toBeUndefined();
      const subRequest = createLlmRequest({
        model: 'gemini-2.5-flash',
        contents: [{role: 'user', parts: [{text: 'sub'}]}],
      });
      await collectEvents(
        CODE_EXECUTION_REQUEST_PROCESSOR.runAsync(subCtx, subRequest),
      );
      expect(subRequest.config?.tools).toBeUndefined();

      // Deeper sub-agent hop keeps it suppressed, while returning to root restores it.
      const grandchildCtx = new InvocationContext({
        ...subCtx,
        agent: grandchildAgent,
      });
      expect(grandchildCtx.codeExecutor).toBeUndefined();
      const returnedRootCtx = new InvocationContext({
        ...grandchildCtx,
        agent: rootAgent,
      });
      expect(returnedRootCtx.codeExecutor).toBe(overrideExecutor);

      // In-place `.agent` reassignment to subAgent also suppresses resolution.
      const reassignedRequest = createLlmRequest({
        model: 'gemini-2.5-flash',
        contents: [{role: 'user', parts: [{text: 'reassigned'}]}],
      });
      const mutatedCtx = rootCtx.clone();
      mutatedCtx.agent = subAgent;
      await collectEvents(
        CODE_EXECUTION_REQUEST_PROCESSOR.runAsync(
          mutatedCtx,
          reassignedRequest,
        ),
      );
      expect(reassignedRequest.config?.tools).toBeUndefined();

      // Explicit `clone({codeExecutor: undefined})` clears the override permanently.
      const clearedCtx = rootCtx.clone({codeExecutor: undefined});
      expect(clearedCtx.codeExecutor).toBeUndefined();
      const clearedSubCtx = new InvocationContext({
        ...clearedCtx,
        agent: subAgent,
      });
      const clearedReturnCtx = new InvocationContext({
        ...clearedSubCtx,
        agent: rootAgent,
      });
      expect(clearedReturnCtx.codeExecutor).toBeUndefined();
    });

    it('treats explicit clone codeExecutor overrides consistently on both active and suppressed contexts', async () => {
      const subAgent = new LlmAgent({
        name: 'subCloneOverrideAgent',
        model: 'gemini-2.5-flash',
      });
      const grandchildAgent = new LlmAgent({
        name: 'grandchildCloneOverrideAgent',
        model: 'gemini-2.5-flash',
      });
      const rootAgent = new LlmAgent({
        name: 'rootCloneOverrideAgent',
        model: 'gemini-2.5-flash',
        subAgents: [subAgent],
      });
      const overrideExecutor = new BuiltInCodeExecutor();
      const rootCtx = new InvocationContext({
        invocationId: 'inv-clone-override',
        agent: rootAgent,
        session: createSession({
          id: 'sess-clone-override',
          events: [],
          appName: 'test-app',
          userId: 'test-user',
        }),
        pluginManager: new PluginManager([]),
        codeExecutor: overrideExecutor,
      });

      const subCtx = rootCtx.clone({agent: subAgent});
      expect(subCtx.codeExecutor).toBeUndefined();

      // Clearing from a suppressed sub-agent context stays cleared on return to root.
      const clearedFromSub = subCtx.clone({codeExecutor: undefined});
      expect(clearedFromSub.codeExecutor).toBeUndefined();
      expect(
        clearedFromSub.clone({agent: rootAgent}).codeExecutor,
      ).toBeUndefined();

      const clearedOnReturn = subCtx.clone({
        agent: rootAgent,
        codeExecutor: undefined,
      });
      expect(clearedOnReturn.codeExecutor).toBeUndefined();

      // Rebinding the same executor to subAgent via clone makes subAgent the new owner.
      const explicitSubOverride = rootCtx.clone({
        agent: subAgent,
        codeExecutor: overrideExecutor,
      });
      expect(explicitSubOverride.codeExecutor).toBe(overrideExecutor);
      const subRequest = createLlmRequest({
        model: 'gemini-2.5-flash',
        contents: [{role: 'user', parts: [{text: 'sub override'}]}],
      });
      await collectEvents(
        CODE_EXECUTION_REQUEST_PROCESSOR.runAsync(
          explicitSubOverride,
          subRequest,
        ),
      );
      expect(subRequest.config?.tools).toEqual([{codeExecution: {}}]);
      expect(
        explicitSubOverride.clone({agent: grandchildAgent}).codeExecutor,
      ).toBeUndefined();
      expect(
        explicitSubOverride.clone({agent: rootAgent}).codeExecutor,
      ).toBeUndefined();
      expect(
        explicitSubOverride
          .clone({agent: grandchildAgent})
          .clone({agent: subAgent}).codeExecutor,
      ).toBe(overrideExecutor);
    });
  });
});
