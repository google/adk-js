/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  AgentTool,
  BaseCodeExecutor,
  BaseLlm,
  type BaseLlmConnection,
  type CodeExecutionResult,
  Context,
  type ExecuteCodeParams,
  InMemoryRunner,
  InMemorySessionService,
  InvocationContext,
  LlmAgent,
  type LlmRequest,
  type LlmResponse,
  PluginManager,
  State,
  logger,
} from '@google/adk';
import {Type} from '@google/genai';
import {describe, expect, it, vi} from 'vitest';
import {
  CONTEXT_KEY,
  CodeExecutorContext,
} from '../../src/code_executors/code_executor_context.js';

/** Parent model: on each user turn, call the child tool once, then answer. */
class ParentLlm extends BaseLlm {
  constructor() {
    super({model: 'parent-llm'});
  }
  async *generateContentAsync(
    request: LlmRequest,
  ): AsyncGenerator<LlmResponse, void, void> {
    const last = request.contents[request.contents.length - 1];
    if (last.parts?.some((p) => p.functionResponse)) {
      yield {content: {role: 'model', parts: [{text: 'done'}]}};
      return;
    }
    yield {
      content: {
        role: 'model',
        parts: [{functionCall: {name: 'child', args: {request: 'go'}}}],
      },
    };
  }
  async connect(): Promise<BaseLlmConnection> {
    throw new Error('no');
  }
}

class ChildLlm extends BaseLlm {
  instructions: string[] = [];
  constructor() {
    super({model: 'child-llm'});
  }
  async *generateContentAsync(
    request: LlmRequest,
  ): AsyncGenerator<LlmResponse, void, void> {
    this.instructions.push(String(request.config?.systemInstruction ?? ''));
    yield {content: {role: 'model', parts: [{text: 'child answer'}]}};
  }
  async connect(): Promise<BaseLlmConnection> {
    throw new Error('no');
  }
}

describe('AgentTool state', () => {
  it('passes the parent state current at each call to the sub-agent', async () => {
    const childLlm = new ChildLlm();
    const child = new LlmAgent({
      name: 'child',
      model: childLlm,
      instruction: 'counter is {counter}',
    });
    const parent = new LlmAgent({
      name: 'parent',
      model: new ParentLlm(),
      tools: [new AgentTool({agent: child})],
    });
    const runner = new InMemoryRunner({agent: parent, appName: 'app'});
    const session = await runner.sessionService.createSession({
      appName: 'app',
      userId: 'u',
      state: {counter: 1},
    });

    for await (const _ of runner.runAsync({
      userId: 'u',
      sessionId: session.id,
      newMessage: {role: 'user', parts: [{text: 'one'}]},
    })) {
      // drain
    }
    for await (const _ of runner.runAsync({
      userId: 'u',
      sessionId: session.id,
      newMessage: {role: 'user', parts: [{text: 'two'}]},
      stateDelta: {counter: 2},
    })) {
      // drain
    }

    const parentSession = await runner.sessionService.getSession({
      appName: 'app',
      userId: 'u',
      sessionId: session.id,
    });
    expect(parentSession!.state['counter']).toBe(2);
    expect(childLlm.instructions.length).toBe(2);
    expect(childLlm.instructions[0]).toContain('counter is 1');
    expect(childLlm.instructions[1]).toContain('counter is 2');
  });

  it('isolates internal code executor state between parent and child agents without runner warnings', async () => {
    class RecordingStatefulExecutor extends BaseCodeExecutor {
      readonly seenProcessedFiles: string[][] = [];

      constructor(private readonly fileMarker: string) {
        super();
        this.stateful = true;
      }

      override async executeCode(
        params: ExecuteCodeParams,
      ): Promise<CodeExecutionResult> {
        const executorCtx = new CodeExecutorContext(
          new State(params.invocationContext.session.state),
        );
        this.seenProcessedFiles.push([...executorCtx.getProcessedFileNames()]);
        executorCtx.addProcessedFileNames([this.fileMarker]);
        return {
          stdout: `executed-${this.fileMarker}`,
          stderr: '',
          outputFiles: [],
        };
      }
    }

    class ParentCodeAndToolLlm extends BaseLlm {
      private step = 0;
      constructor() {
        super({model: 'parent-code-llm'});
      }
      async *generateContentAsync(): AsyncGenerator<LlmResponse, void, void> {
        this.step++;
        if (this.step === 1) {
          yield {
            content: {
              role: 'model',
              parts: [{text: '```python\nprint("parent")\n```'}],
            },
          };
          return;
        }
        if (this.step === 2) {
          yield {
            content: {
              role: 'model',
              parts: [{functionCall: {name: 'child', args: {request: 'run'}}}],
            },
          };
          return;
        }
        yield {content: {role: 'model', parts: [{text: 'parent done'}]}};
      }
      async connect(): Promise<BaseLlmConnection> {
        throw new Error('no');
      }
    }

    class ChildCodeLlm extends BaseLlm {
      private step = 0;
      constructor() {
        super({model: 'child-code-llm'});
      }
      async *generateContentAsync(): AsyncGenerator<LlmResponse, void, void> {
        this.step++;
        if (this.step === 1) {
          yield {
            content: {
              role: 'model',
              parts: [{text: '```python\nprint("child")\n```'}],
            },
          };
          return;
        }
        yield {content: {role: 'model', parts: [{text: 'child done'}]}};
      }
      async connect(): Promise<BaseLlmConnection> {
        throw new Error('no');
      }
    }

    const parentExecutor = new RecordingStatefulExecutor('parent-file.csv');
    const childExecutor = new RecordingStatefulExecutor('child-file.csv');
    const child = new LlmAgent({
      name: 'child',
      model: new ChildCodeLlm(),
      codeExecutor: childExecutor,
    });
    const parent = new LlmAgent({
      name: 'parent',
      model: new ParentCodeAndToolLlm(),
      codeExecutor: parentExecutor,
      tools: [new AgentTool({agent: child})],
    });
    const runner = new InMemoryRunner({agent: parent, appName: 'app'});
    const session = await runner.sessionService.createSession({
      appName: 'app',
      userId: 'u',
    });

    const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => {});
    try {
      for await (const _ of runner.runAsync({
        userId: 'u',
        sessionId: session.id,
        newMessage: {role: 'user', parts: [{text: 'start'}]},
      })) {
        // drain
      }

      expect(warnSpy).not.toHaveBeenCalled();
    } finally {
      warnSpy.mockRestore();
    }

    expect(parentExecutor.seenProcessedFiles).toEqual([[]]);
    expect(childExecutor.seenProcessedFiles).toEqual([[]]);

    const storedSession = await runner.sessionService.getSession({
      appName: 'app',
      userId: 'u',
      sessionId: session.id,
    });
    if (!storedSession) {
      throw new Error('Expected parent session to remain stored.');
    }
    expect(storedSession.state[CONTEXT_KEY]).toEqual({
      execution_session_id: session.id,
      processed_input_files: ['parent-file.csv'],
    });
  });

  it('preserves own __proto__ property in excludeNone for structured AgentTool output without re-parenting', async () => {
    class PassthroughOutputLlm extends BaseLlm {
      constructor() {
        super({model: 'structured-child-llm'});
      }
      async *generateContentAsync(): AsyncGenerator<LlmResponse, void, void> {
        yield {
          content: {
            role: 'model',
            parts: [
              {
                text: '{"__proto__":{"polluted":true},"status":"ok","omitted":null}',
              },
            ],
          },
        };
      }
      async connect(): Promise<BaseLlmConnection> {
        throw new Error('no');
      }
    }

    class PassthroughOutputAgent extends LlmAgent {
      override validateOutput(value: unknown): unknown {
        return value;
      }
    }

    const child = new PassthroughOutputAgent({
      name: 'structuredChild',
      model: new PassthroughOutputLlm(),
      outputSchema: {type: Type.OBJECT},
    });
    const tool = new AgentTool({agent: child});
    const sessionService = new InMemorySessionService();
    const session = await sessionService.createSession({
      appName: 'parentApp',
      userId: 'user-1',
    });
    const toolContext = new Context({
      invocationContext: new InvocationContext({
        invocationId: 'inv-structured',
        agent: new LlmAgent({
          name: 'parent',
          model: new PassthroughOutputLlm(),
        }),
        session,
        sessionService,
        pluginManager: new PluginManager([]),
      }),
    });

    const result = (await tool.runAsync({
      args: {request: 'go'},
      toolContext,
    })) as Record<string, unknown>;

    expect(Object.getPrototypeOf(result)).toBe(Object.prototype);
    expect(Object.hasOwn(result, '__proto__')).toBe(true);
    expect(Object.getOwnPropertyDescriptor(result, '__proto__')?.value).toEqual(
      {
        polluted: true,
      },
    );
    expect(result['status']).toBe('ok');
    expect(Object.hasOwn(result, 'omitted')).toBe(false);
    expect(({} as Record<string, unknown>)['polluted']).toBeUndefined();
  });
});
