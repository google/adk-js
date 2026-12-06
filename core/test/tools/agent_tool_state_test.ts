/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import type {Sessions} from '@google-cloud/vertexai/build/src/genai/sessions.js';
import {
  AgentTool,
  type AppendEventRequest,
  type AuthConfig,
  AuthCredentialTypes,
  BaseCodeExecutor,
  BaseLlm,
  type BaseLlmConnection,
  BasePlugin,
  BaseSessionService,
  type CodeExecutionResult,
  Context,
  createEvent,
  createEventActions,
  createSession,
  type CreateSessionRequest,
  type DeleteSessionRequest,
  type Event,
  type ExecuteCodeParams,
  FunctionTool,
  type GetSessionRequest,
  InMemoryArtifactService,
  InMemoryCredentialService,
  InMemoryMemoryService,
  InMemoryRunner,
  InMemorySessionService,
  internalStateKey,
  InvocationContext,
  ISOLATE_CHILD_SESSIONS_SYMBOL,
  type ListSessionsRequest,
  type ListSessionsResponse,
  LlmAgent,
  type LlmRequest,
  type LlmResponse,
  logger,
  PluginManager,
  Runner,
  SequentialAgent,
  type Session,
  State,
  VertexAiSessionService,
} from '@google/adk';
import {Type} from '@google/genai';
import {afterEach, describe, expect, it, vi} from 'vitest';
import {
  CodeExecutorContext,
  CONTEXT_KEY,
} from '../../src/code_executors/code_executor_context.js';
import {
  deriveChildAppName,
  MAX_ISOLATED_CHILD_SESSIONS,
  resolveChildSessionService,
} from '../../src/tools/agent_tool.js';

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
  afterEach(() => {
    vi.restoreAllMocks();
  });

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

  it('isolates __adk_internal_* state keys in both directions across the AgentTool boundary', async () => {
    const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => {});
    const parentSecretKey = internalStateKey('cred_parent-api');
    const childSecretKey = internalStateKey('cred_child-api');
    const childObservedParentKeys: unknown[] = [];

    class ChildToolCallingLlm extends BaseLlm {
      constructor() {
        super({model: 'child-tool-llm'});
      }
      override async *generateContentAsync(
        request: LlmRequest,
      ): AsyncGenerator<LlmResponse, void, void> {
        const last = request.contents[request.contents.length - 1];
        if (last.parts?.some((p) => p.functionResponse)) {
          yield {content: {role: 'model', parts: [{text: 'child done'}]}};
          return;
        }
        yield {
          content: {
            role: 'model',
            parts: [{functionCall: {name: 'childProbe', args: {}}}],
          },
        };
      }
      override async connect(): Promise<BaseLlmConnection> {
        throw new Error('connect is not used in this test.');
      }
    }

    const childProbe = new FunctionTool({
      name: 'childProbe',
      description: 'Inspects child state and writes child state keys.',
      execute: (_args, toolContext?: Context) => {
        childObservedParentKeys.push(toolContext?.state.get(parentSecretKey));
        toolContext?.state.set(childSecretKey, {token: 'child-secret-token'});
        toolContext?.state.set('childPublic', 'shared-upward');
        return {ok: true};
      },
    });

    const child = new LlmAgent({
      name: 'child',
      model: new ChildToolCallingLlm(),
      tools: [childProbe],
    });
    const parent = new LlmAgent({
      name: 'parent',
      model: new ParentLlm(),
      tools: [new AgentTool({agent: child})],
    });
    const runner = new InMemoryRunner({agent: parent, appName: 'parentApp'});
    const session = await runner.sessionService.createSession({
      appName: 'parentApp',
      userId: 'u',
      state: {parentPublic: 'visible'},
    });
    // Seed an internal credential in the parent session via appendEvent
    // (simulating a credential stored by ADK in a prior step).
    await runner.sessionService.appendEvent({
      session,
      event: createEvent({
        author: 'parent',
        actions: createEventActions({
          stateDelta: {[parentSecretKey]: {token: 'parent-secret-token'}},
        }),
      }),
    });

    // Run twice to cover both initial getOrCreateSession and reused-session
    // stateDelta propagation.
    for (const turn of ['one', 'two']) {
      for await (const _ of runner.runAsync({
        userId: 'u',
        sessionId: session.id,
        newMessage: {role: 'user', parts: [{text: turn}]},
      })) {
        // drain
      }
    }

    expect(childObservedParentKeys).toEqual([undefined, undefined]);
    const finalParent = await runner.sessionService.getSession({
      appName: 'parentApp',
      userId: 'u',
      sessionId: session.id,
    });
    expect(finalParent?.state[parentSecretKey]).toEqual({
      token: 'parent-secret-token',
    });
    expect(finalParent?.state['childPublic']).toBe('shared-upward');
    expect(finalParent?.state[childSecretKey]).toBeUndefined();

    const childSession = await runner.sessionService.getSession({
      appName: deriveChildAppName('parentApp', 'child'),
      userId: 'u',
      sessionId: session.id,
    });
    expect(childSession?.state[parentSecretKey]).toBeUndefined();
    expect(childSession?.state[childSecretKey]).toEqual({
      token: 'child-secret-token',
    });
    expect(warnSpy).not.toHaveBeenCalled();
  });

  it('isolates __adk_internal_* state keys when child agent name matches parent appName', async () => {
    const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => {});
    const sharedName = 'sharedApp';
    const parentSecretKey = internalStateKey('cred_parent-api');
    const parentUserSecretKey = `user:${internalStateKey('cred_parent-user')}`;
    const childSecretKey = internalStateKey('cred_child-api');
    const childObservedSecrets: Array<{session: unknown; user: unknown}> = [];

    class ParentCallingSharedChildLlm extends BaseLlm {
      constructor() {
        super({model: 'parent-shared-llm'});
      }
      override async *generateContentAsync(
        request: LlmRequest,
      ): AsyncGenerator<LlmResponse, void, void> {
        const last = request.contents[request.contents.length - 1];
        if (last.parts?.some((p) => p.functionResponse)) {
          yield {content: {role: 'model', parts: [{text: 'parent done'}]}};
          return;
        }
        yield {
          content: {
            role: 'model',
            parts: [{functionCall: {name: sharedName, args: {request: 'go'}}}],
          },
        };
      }
      override async connect(): Promise<BaseLlmConnection> {
        throw new Error('connect is not used in this test.');
      }
    }

    class ChildToolCallingLlm extends BaseLlm {
      constructor() {
        super({model: 'child-shared-llm'});
      }
      override async *generateContentAsync(
        request: LlmRequest,
      ): AsyncGenerator<LlmResponse, void, void> {
        const last = request.contents[request.contents.length - 1];
        if (last.parts?.some((p) => p.functionResponse)) {
          yield {content: {role: 'model', parts: [{text: 'child done'}]}};
          return;
        }
        yield {
          content: {
            role: 'model',
            parts: [{functionCall: {name: 'childProbe', args: {}}}],
          },
        };
      }
      override async connect(): Promise<BaseLlmConnection> {
        throw new Error('connect is not used in this test.');
      }
    }

    const childProbe = new FunctionTool({
      name: 'childProbe',
      description: 'Inspects child state and writes child state keys.',
      execute: (_args, toolContext?: Context) => {
        childObservedSecrets.push({
          session: toolContext?.state.get(parentSecretKey),
          user: toolContext?.state.get(parentUserSecretKey),
        });
        toolContext?.state.set(childSecretKey, {token: 'child-secret-token'});
        toolContext?.state.set('childPublic', 'shared-upward');
        return {ok: true};
      },
    });

    const child = new LlmAgent({
      name: sharedName,
      model: new ChildToolCallingLlm(),
      tools: [childProbe],
    });
    const parent = new LlmAgent({
      name: 'parent',
      model: new ParentCallingSharedChildLlm(),
      tools: [new AgentTool({agent: child})],
    });
    const runner = new InMemoryRunner({agent: parent, appName: sharedName});
    const session = await runner.sessionService.createSession({
      appName: sharedName,
      userId: 'u',
      state: {parentPublic: 'visible'},
    });
    await runner.sessionService.appendEvent({
      session,
      event: createEvent({
        author: 'parent',
        actions: createEventActions({
          stateDelta: {
            [parentSecretKey]: {token: 'parent-secret-token'},
            [parentUserSecretKey]: {token: 'parent-user-secret-token'},
          },
        }),
      }),
    });

    for (const turn of ['one', 'two']) {
      for await (const _ of runner.runAsync({
        userId: 'u',
        sessionId: session.id,
        newMessage: {role: 'user', parts: [{text: turn}]},
      })) {
        // drain
      }
    }

    expect(childObservedSecrets).toEqual([
      {session: undefined, user: undefined},
      {session: undefined, user: undefined},
    ]);

    const finalParent = await runner.sessionService.getSession({
      appName: sharedName,
      userId: 'u',
      sessionId: session.id,
    });
    expect(finalParent?.state[parentSecretKey]).toEqual({
      token: 'parent-secret-token',
    });
    expect(finalParent?.state[parentUserSecretKey]).toEqual({
      token: 'parent-user-secret-token',
    });
    expect(finalParent?.state['childPublic']).toBe('shared-upward');
    expect(finalParent?.state[childSecretKey]).toBeUndefined();

    const childSession = await runner.sessionService.getSession({
      appName: deriveChildAppName(sharedName, sharedName),
      userId: 'u',
      sessionId: session.id,
    });
    expect(childSession).toBeDefined();
    expect(childSession?.state[parentSecretKey]).toBeUndefined();
    expect(childSession?.state[parentUserSecretKey]).toBeUndefined();
    expect(childSession?.state[childSecretKey]).toEqual({
      token: 'child-secret-token',
    });
    expect(warnSpy).not.toHaveBeenCalled();
  });

  it('isolates internal state and credentials across multi-hop A -> B -> A cycles', async () => {
    const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => {});
    const sessionService = new InMemorySessionService();
    const credentialService = new InMemoryCredentialService();
    const sessionSecretKey = internalStateKey('cred_root_session');
    const userSecretKey = `user:${internalStateKey('cred_root_user')}`;
    const innerSecretKey = internalStateKey('cred_inner_session');
    const innerUserSecretKey = `user:${internalStateKey('cred_inner_user')}`;
    const authConfig: AuthConfig = {
      credentialKey: 'sharedCycleKey',
      authScheme: {type: 'apiKey', in: 'header', name: 'X-Cycle-Key'},
    };

    const innerObserved: Array<{
      appName: string;
      sessionSecret: unknown;
      userSecret: unknown;
      credential: unknown;
    }> = [];

    class DelegatingCycleLlm extends BaseLlm {
      constructor(private readonly toolName: string) {
        super({model: `cycle-${toolName}`});
      }
      override async *generateContentAsync(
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
            parts: [
              {functionCall: {name: this.toolName, args: {request: 'go'}}},
            ],
          },
        };
      }
      override async connect(): Promise<BaseLlmConnection> {
        throw new Error('connect is not used in this test.');
      }
    }

    const innerProbe = new FunctionTool({
      name: 'innerProbe',
      description: 'Reads parent internal keys and writes inner ones.',
      execute: async (_args, toolContext?: Context) => {
        innerObserved.push({
          appName: toolContext?.invocationContext.session.appName ?? '',
          sessionSecret: toolContext?.state.get(sessionSecretKey),
          userSecret: toolContext?.state.get(userSecretKey),
          credential: await toolContext?.loadCredential(authConfig),
        });
        toolContext?.state.set(innerSecretKey, 'inner-session-secret');
        toolContext?.state.set(innerUserSecretKey, 'inner-user-secret');
        toolContext?.state.set('innerPublic', 'visible');
        await toolContext?.saveCredential({
          ...authConfig,
          exchangedAuthCredential: {
            authType: AuthCredentialTypes.API_KEY,
            apiKey: 'inner-token',
          },
        });
        return {ok: true};
      },
    });

    const innerA = new LlmAgent({
      name: 'A',
      model: new DelegatingCycleLlm('innerProbe'),
      tools: [innerProbe],
    });
    const agentB = new LlmAgent({
      name: 'B',
      model: new DelegatingCycleLlm('A'),
      tools: [new AgentTool({agent: innerA})],
    });
    const rootA = new LlmAgent({
      name: 'A',
      model: new DelegatingCycleLlm('B'),
      tools: [new AgentTool({agent: agentB})],
      beforeAgentCallback: async (context) => {
        context.state.set(sessionSecretKey, 'root-session-secret');
        context.state.set(userSecretKey, 'root-user-secret');
        await context.saveCredential({
          ...authConfig,
          exchangedAuthCredential: {
            authType: AuthCredentialTypes.API_KEY,
            apiKey: 'root-token',
          },
        });
        return undefined;
      },
    });

    const runner = new Runner({
      appName: 'A',
      agent: rootA,
      sessionService,
      credentialService,
      memoryService: new InMemoryMemoryService(),
      artifactService: new InMemoryArtifactService(),
    });
    const session = await sessionService.createSession({
      appName: 'A',
      userId: 'cycle-user',
    });

    for await (const _ of runner.runAsync({
      userId: 'cycle-user',
      sessionId: session.id,
      newMessage: {role: 'user', parts: [{text: 'start'}]},
    })) {
      // drain
    }

    const bAppName = deriveChildAppName('A', 'B');
    const innerAppName = deriveChildAppName(bAppName, 'A');
    expect(innerAppName).not.toBe('A');
    expect(innerAppName).not.toBe(bAppName);
    expect(innerObserved).toEqual([
      {
        appName: innerAppName,
        sessionSecret: undefined,
        userSecret: undefined,
        credential: undefined,
      },
    ]);

    const rootSession = await sessionService.getSession({
      appName: 'A',
      userId: 'cycle-user',
      sessionId: session.id,
    });
    expect(rootSession?.state[sessionSecretKey]).toBe('root-session-secret');
    expect(rootSession?.state[userSecretKey]).toBe('root-user-secret');
    expect(rootSession?.state['innerPublic']).toBe('visible');
    expect(rootSession?.state[innerSecretKey]).toBeUndefined();
    expect(rootSession?.state[innerUserSecretKey]).toBeUndefined();

    const bSession = await sessionService.getSession({
      appName: bAppName,
      userId: 'cycle-user',
      sessionId: session.id,
    });
    expect(bSession?.state[sessionSecretKey]).toBeUndefined();
    expect(bSession?.state[userSecretKey]).toBeUndefined();
    expect(bSession?.state[innerSecretKey]).toBeUndefined();
    expect(bSession?.state[innerUserSecretKey]).toBeUndefined();

    const rootCredential = await credentialService.loadCredential(
      authConfig,
      new Context({
        invocationContext: new InvocationContext({
          invocationId: 'verify-root-cred',
          session: createSession({
            id: session.id,
            appName: 'A',
            userId: 'cycle-user',
          }),
          pluginManager: new PluginManager([]),
          credentialService,
        }),
      }),
    );
    expect(rootCredential?.apiKey).toBe('root-token');
    expect(warnSpy).not.toHaveBeenCalled();
  });

  it('assigns distinct appNames and isolates credentials across A -> A -> A self-nesting', async () => {
    const sessionService = new InMemorySessionService();
    const credentialService = new InMemoryCredentialService();
    const outerSecretKey = internalStateKey('cred_outer');
    const midSecretKey = internalStateKey('cred_mid');
    const leafSecretKey = internalStateKey('cred_leaf');
    const authConfig: AuthConfig = {
      credentialKey: 'selfNestKey',
      authScheme: {type: 'apiKey', in: 'header', name: 'X-Nest-Key'},
    };

    const capturedAppNames: string[] = [];
    const leafObserved: Array<{
      outer: unknown;
      mid: unknown;
      credential: unknown;
    }> = [];

    class SelfNestLlm extends BaseLlm {
      constructor(private readonly toolName: string) {
        super({model: `nest-${toolName}`});
      }
      override async *generateContentAsync(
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
            parts: [
              {functionCall: {name: this.toolName, args: {request: 'go'}}},
            ],
          },
        };
      }
      override async connect(): Promise<BaseLlmConnection> {
        throw new Error('connect is not used in this test.');
      }
    }

    const leafProbe = new FunctionTool({
      name: 'leafProbe',
      description: 'Inspects leaf isolation.',
      execute: async (_args, toolContext?: Context) => {
        leafObserved.push({
          outer: toolContext?.state.get(outerSecretKey),
          mid: toolContext?.state.get(midSecretKey),
          credential: await toolContext?.loadCredential(authConfig),
        });
        toolContext?.state.set(leafSecretKey, 'leaf-secret');
        await toolContext?.saveCredential({
          ...authConfig,
          exchangedAuthCredential: {
            authType: AuthCredentialTypes.API_KEY,
            apiKey: 'leaf-token',
          },
        });
        return {ok: true};
      },
    });

    const leafA = new LlmAgent({
      name: 'A',
      model: new SelfNestLlm('leafProbe'),
      tools: [leafProbe],
      beforeAgentCallback: (context) => {
        capturedAppNames.push(context.invocationContext.session.appName);
        return undefined;
      },
    });
    const midA = new LlmAgent({
      name: 'A',
      model: new SelfNestLlm('A'),
      tools: [new AgentTool({agent: leafA})],
      beforeAgentCallback: async (context) => {
        capturedAppNames.push(context.invocationContext.session.appName);
        context.state.set(midSecretKey, 'mid-secret');
        await context.saveCredential({
          ...authConfig,
          exchangedAuthCredential: {
            authType: AuthCredentialTypes.API_KEY,
            apiKey: 'mid-token',
          },
        });
        return undefined;
      },
    });
    const outerA = new LlmAgent({
      name: 'A',
      model: new SelfNestLlm('A'),
      tools: [new AgentTool({agent: midA})],
      beforeAgentCallback: async (context) => {
        capturedAppNames.push(context.invocationContext.session.appName);
        context.state.set(outerSecretKey, 'outer-secret');
        await context.saveCredential({
          ...authConfig,
          exchangedAuthCredential: {
            authType: AuthCredentialTypes.API_KEY,
            apiKey: 'outer-token',
          },
        });
        return undefined;
      },
    });

    const runner = new Runner({
      appName: 'A',
      agent: outerA,
      sessionService,
      credentialService,
      memoryService: new InMemoryMemoryService(),
      artifactService: new InMemoryArtifactService(),
    });
    const session = await sessionService.createSession({
      appName: 'A',
      userId: 'nest-user',
    });

    for await (const _ of runner.runAsync({
      userId: 'nest-user',
      sessionId: session.id,
      newMessage: {role: 'user', parts: [{text: 'go'}]},
    })) {
      // drain
    }

    const expectedMidApp = deriveChildAppName('A', 'A');
    const expectedLeafApp = deriveChildAppName(expectedMidApp, 'A');
    expect(capturedAppNames).toEqual(['A', expectedMidApp, expectedLeafApp]);
    expect(new Set(capturedAppNames).size).toBe(3);
    expect(leafObserved).toEqual([
      {outer: undefined, mid: undefined, credential: undefined},
    ]);

    const midSession = await sessionService.getSession({
      appName: expectedMidApp,
      userId: 'nest-user',
      sessionId: session.id,
    });
    expect(midSession?.state[leafSecretKey]).toBeUndefined();
    expect(midSession?.state[midSecretKey]).toBe('mid-secret');
  });

  it('isolates cross-app helper sessions and InMemoryCredentialService buckets sharing userId and sessionId', async () => {
    const sessionService = new InMemorySessionService();
    const credentialService = new InMemoryCredentialService();
    const userInternalKey = `user:${internalStateKey('cred_helper_user')}`;
    const authConfig: AuthConfig = {
      credentialKey: 'helperServiceKey',
      authScheme: {type: 'apiKey', in: 'header', name: 'X-Helper-Key'},
    };

    class HelperCallerLlm extends BaseLlm {
      constructor() {
        super({model: 'helper-caller-llm'});
      }
      override async *generateContentAsync(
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
            parts: [{functionCall: {name: 'helper', args: {request: 'go'}}}],
          },
        };
      }
      override async connect(): Promise<BaseLlmConnection> {
        throw new Error('connect is not used in this test.');
      }
    }

    class HelperToolLlm extends BaseLlm {
      constructor() {
        super({model: 'helper-tool-llm'});
      }
      override async *generateContentAsync(
        request: LlmRequest,
      ): AsyncGenerator<LlmResponse, void, void> {
        const last = request.contents[request.contents.length - 1];
        if (last.parts?.some((p) => p.functionResponse)) {
          yield {content: {role: 'model', parts: [{text: 'helper done'}]}};
          return;
        }
        yield {
          content: {
            role: 'model',
            parts: [{functionCall: {name: 'helperAction', args: {}}}],
          },
        };
      }
      override async connect(): Promise<BaseLlmConnection> {
        throw new Error('connect is not used in this test.');
      }
    }

    function createHelperApp(
      appName: string,
      secretToWrite: string | undefined,
      observed: Array<{userState: unknown; credential: unknown}>,
    ) {
      const helperAction = new FunctionTool({
        name: 'helperAction',
        description: 'Reads and optionally stores helper credentials.',
        execute: async (_args, toolContext?: Context) => {
          observed.push({
            userState: toolContext?.state.get(userInternalKey),
            credential: await toolContext?.loadCredential(authConfig),
          });
          if (secretToWrite && toolContext) {
            toolContext.state.set(userInternalKey, secretToWrite);
            await toolContext.saveCredential({
              ...authConfig,
              exchangedAuthCredential: {
                authType: AuthCredentialTypes.API_KEY,
                apiKey: secretToWrite,
              },
            });
          }
          return {ok: true};
        },
      });
      const helper = new LlmAgent({
        name: 'helper',
        model: new HelperToolLlm(),
        tools: [helperAction],
      });
      const root = new LlmAgent({
        name: 'root',
        model: new HelperCallerLlm(),
        tools: [new AgentTool({agent: helper})],
      });
      return new Runner({
        appName,
        agent: root,
        sessionService,
        credentialService,
        memoryService: new InMemoryMemoryService(),
        artifactService: new InMemoryArtifactService(),
      });
    }

    const app1Observed: Array<{userState: unknown; credential: unknown}> = [];
    const app2Observed: Array<{userState: unknown; credential: unknown}> = [];
    const runner1 = createHelperApp('app1', 'app1-secret', app1Observed);
    const runner2 = createHelperApp('app2', undefined, app2Observed);

    await sessionService.createSession({
      appName: 'app1',
      userId: 'shared-user',
      sessionId: 'shared-session',
    });
    await sessionService.createSession({
      appName: 'app2',
      userId: 'shared-user',
      sessionId: 'shared-session',
    });

    for (const msg of ['first', 'second']) {
      for await (const _ of runner1.runAsync({
        userId: 'shared-user',
        sessionId: 'shared-session',
        newMessage: {role: 'user', parts: [{text: msg}]},
      })) {
        // drain
      }
    }

    for await (const _ of runner2.runAsync({
      userId: 'shared-user',
      sessionId: 'shared-session',
      newMessage: {role: 'user', parts: [{text: 'read'}]},
    })) {
      // drain
    }

    expect(app1Observed[0]).toEqual({
      userState: undefined,
      credential: undefined,
    });
    expect(app1Observed[1]).toEqual({
      userState: 'app1-secret',
      credential: {
        authType: AuthCredentialTypes.API_KEY,
        apiKey: 'app1-secret',
      },
    });
    expect(app2Observed).toEqual([
      {userState: undefined, credential: undefined},
    ]);
  });

  it('prevents delimiter collisions and bounds derived child appName length', () => {
    expect(deriveChildAppName('A', 'B__agent_tool__C')).not.toBe(
      deriveChildAppName('A__agent_tool__B', 'C'),
    );
    expect(deriveChildAppName(deriveChildAppName('A', 'B'), 'C')).not.toBe(
      deriveChildAppName('A', 'B__agent_tool__C'),
    );

    let current = 'root'.repeat(50);
    for (let depth = 0; depth < 5; depth++) {
      current = deriveChildAppName(current, `agent/${'x'.repeat(200)}`);
      expect(current.length).toBeLessThanOrEqual(191);
      expect(current.length).toBeLessThanOrEqual(125);
    }
  });

  it('propagates updated app: public state across reused AgentTool child sessions', async () => {
    const observedThemes: unknown[] = [];
    const probe = new FunctionTool({
      name: 'readTheme',
      description: 'Reads app:theme in the child session.',
      execute: (_args, toolContext?: Context) => {
        observedThemes.push(toolContext?.state.get('app:theme'));
        return {ok: true};
      },
    });
    class CallProbeLlm extends BaseLlm {
      constructor() {
        super({model: 'call-probe-llm'});
      }
      override async *generateContentAsync(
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
            parts: [{functionCall: {name: 'readTheme', args: {}}}],
          },
        };
      }
      override async connect(): Promise<BaseLlmConnection> {
        throw new Error('connect is not used in this test.');
      }
    }

    const child = new LlmAgent({
      name: 'child',
      model: new CallProbeLlm(),
      tools: [probe],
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
      state: {'app:theme': 'light'},
    });

    for await (const _ of runner.runAsync({
      userId: 'u',
      sessionId: session.id,
      newMessage: {role: 'user', parts: [{text: 'turn 1'}]},
    })) {
      // drain
    }
    for await (const _ of runner.runAsync({
      userId: 'u',
      sessionId: session.id,
      newMessage: {role: 'user', parts: [{text: 'turn 2'}]},
      stateDelta: {'app:theme': 'dark'},
      allowAppStateDelta: true,
    })) {
      // drain
    }

    expect(observedThemes).toEqual(['light', 'dark']);
  });

  it.each([
    {
      label: 'with agentEngineId configured',
      appName: 'vertex-parent-app',
      agentEngineId: '123456',
    },
    {
      label: 'without agentEngineId configured',
      appName:
        'projects/test-project/locations/us-central1/reasoningEngines/123456',
      agentEngineId: undefined,
    },
  ])(
    'isolates AgentTool child sessions and __adk_internal_* state when using VertexAiSessionService $label',
    async ({appName, agentEngineId}) => {
      const parentSecretKey = internalStateKey('cred_parent_vertex');
      const childSecretKey = internalStateKey('cred_child_vertex');
      const parentSessionId = 'vertex-session-1';
      const sessionStateStore: Record<string, Record<string, unknown>> = {
        [parentSessionId]: {
          parentPublic: 'visible',
          [parentSecretKey]: {token: 'parent-vertex-secret'},
        },
      };
      const parentAppendedEvents: Array<{name: string; stateDelta?: unknown}> =
        [];
      const sessionGetSpy = vi.fn(async (req: {name: string}) => {
        const id = req.name.split('/').pop() ?? '';
        return {
          userId: 'vertex-user',
          sessionState: {...sessionStateStore[id]},
          updateTime: new Date().toISOString(),
        };
      });
      const mockSessions = {
        createInternal: vi.fn(),
        getSessionOperationInternal: vi.fn(),
        get: sessionGetSpy,
        events: {
          listInternal: vi.fn(async () => ({sessionEvents: []})),
          append: vi.fn(
            async (req: {
              name: string;
              config?: {actions?: {stateDelta?: Record<string, unknown>}};
            }) => {
              const id = req.name.split('/').pop() ?? '';
              parentAppendedEvents.push({
                name: req.name,
                stateDelta: req.config?.actions?.stateDelta,
              });
              if (req.config?.actions?.stateDelta) {
                sessionStateStore[id] = {
                  ...sessionStateStore[id],
                  ...req.config.actions.stateDelta,
                };
              }
              return {};
            },
          ),
        },
      };

      const vertexSessionService = new VertexAiSessionService({
        projectId: 'test-project',
        location: 'us-central1',
        agentEngineId,
        sessions: mockSessions as unknown as Sessions,
      });

      const childObserved: Array<{
        parentSecret: unknown;
        childCounter: unknown;
        parentPublic: unknown;
      }> = [];

      class ChildProbeLlm extends BaseLlm {
        constructor() {
          super({model: 'child-vertex-probe'});
        }
        override async *generateContentAsync(
          request: LlmRequest,
        ): AsyncGenerator<LlmResponse, void, void> {
          const last = request.contents[request.contents.length - 1];
          if (last.parts?.some((p) => p.functionResponse)) {
            yield {content: {role: 'model', parts: [{text: 'child done'}]}};
            return;
          }
          yield {
            content: {
              role: 'model',
              parts: [{functionCall: {name: 'vertexProbe', args: {}}}],
            },
          };
        }
        override async connect(): Promise<BaseLlmConnection> {
          throw new Error('connect is not used in this test.');
        }
      }

      const vertexProbe = new FunctionTool({
        name: 'vertexProbe',
        description:
          'Inspects child session isolation on VertexAiSessionService.',
        execute: (_args, toolContext?: Context) => {
          const prevCount =
            (toolContext?.state.get<number>('childTurnCount') ?? 0) + 1;
          childObserved.push({
            parentSecret: toolContext?.state.get(parentSecretKey),
            childCounter: prevCount,
            parentPublic: toolContext?.state.get('parentPublic'),
          });
          toolContext?.state.set('childTurnCount', prevCount);
          toolContext?.state.set(childSecretKey, 'child-vertex-secret');
          toolContext?.state.set('childPublic', 'shared-upward');
          return {ok: true};
        },
      });

      const child = new LlmAgent({
        name: 'child',
        model: new ChildProbeLlm(),
        tools: [vertexProbe],
      });
      const parent = new LlmAgent({
        name: 'parent',
        model: new ParentLlm(),
        tools: [new AgentTool({agent: child})],
      });

      const runner = new Runner({
        appName,
        agent: parent,
        sessionService: vertexSessionService,
        memoryService: new InMemoryMemoryService(),
        artifactService: new InMemoryArtifactService(),
      });

      for (const turn of ['turn-1', 'turn-2']) {
        for await (const _ of runner.runAsync({
          userId: 'vertex-user',
          sessionId: parentSessionId,
          newMessage: {role: 'user', parts: [{text: turn}]},
        })) {
          // drain
        }
      }

      expect(childObserved).toEqual([
        {parentSecret: undefined, childCounter: 1, parentPublic: 'visible'},
        {parentSecret: undefined, childCounter: 2, parentPublic: 'visible'},
      ]);
      // Only the two parent turns call sessions.get; child runs never touch
      // VertexAiSessionService.
      expect(sessionGetSpy).toHaveBeenCalledTimes(2);
      expect(mockSessions.createInternal).not.toHaveBeenCalled();
      expect(sessionStateStore[parentSessionId]?.['childPublic']).toBe(
        'shared-upward',
      );
      expect(
        sessionStateStore[parentSessionId]?.[childSecretKey],
      ).toBeUndefined();
      expect(
        parentAppendedEvents.some((e) => {
          const delta = e.stateDelta as Record<string, unknown> | undefined;
          return delta !== undefined && childSecretKey in delta;
        }),
      ).toBe(false);
    },
  );

  it('evicts least-recently-used child sessions from the VertexAiSessionService child store', async () => {
    const childSecretKey = internalStateKey('cred_child-lru');
    const mockSessions = {
      createInternal: vi.fn(),
      getSessionOperationInternal: vi.fn(),
      get: vi.fn(async () => ({
        userId: 'vertex-user',
        sessionState: {},
        updateTime: new Date().toISOString(),
      })),
      events: {
        listInternal: vi.fn(async () => ({sessionEvents: []})),
        append: vi.fn(async () => ({})),
      },
    };
    const vertexSessionService = new VertexAiSessionService({
      projectId: 'test-project',
      location: 'us-central1',
      agentEngineId: '123456',
      sessions: mockSessions as unknown as Sessions,
    });

    class ChildSecretLlm extends BaseLlm {
      constructor() {
        super({model: 'child-lru-llm'});
      }
      override async *generateContentAsync(
        request: LlmRequest,
      ): AsyncGenerator<LlmResponse, void, void> {
        const last = request.contents[request.contents.length - 1];
        if (last.parts?.some((p) => p.functionResponse)) {
          yield {content: {role: 'model', parts: [{text: 'child done'}]}};
          return;
        }
        yield {
          content: {
            role: 'model',
            parts: [{functionCall: {name: 'writeChildSecret', args: {}}}],
          },
        };
      }
      override async connect(): Promise<BaseLlmConnection> {
        throw new Error('connect is not used in this test.');
      }
    }

    const writeChildSecret = new FunctionTool({
      name: 'writeChildSecret',
      description: 'Stores a session-scoped secret in child state.',
      execute: (_args, toolContext?: Context) => {
        toolContext?.state.set(
          childSecretKey,
          `secret-${toolContext.invocationContext.session.id}`,
        );
        return {ok: true};
      },
    });
    const child = new LlmAgent({
      name: 'child',
      model: new ChildSecretLlm(),
      tools: [writeChildSecret],
    });
    const parent = new LlmAgent({
      name: 'parent',
      model: new ParentLlm(),
      tools: [new AgentTool({agent: child})],
    });
    const runner = new Runner({
      appName: 'vertex-lru-app',
      agent: parent,
      sessionService: vertexSessionService,
      memoryService: new InMemoryMemoryService(),
      artifactService: new InMemoryArtifactService(),
    });

    const runParentTurn = async (sessionId: string) => {
      for await (const _ of runner.runAsync({
        userId: 'vertex-user',
        sessionId,
        newMessage: {role: 'user', parts: [{text: 'go'}]},
      })) {
        // drain
      }
    };

    // Create two child sessions, then re-touch session-a so session-b becomes
    // the least-recently-used entry.
    await runParentTurn('session-a');
    await runParentTurn('session-b');
    await runParentTurn('session-a');

    const childStore = resolveChildSessionService(vertexSessionService);
    const childAppName = deriveChildAppName('vertex-lru-app', 'child');

    // Filling the remaining capacity keeps session-a (MRU) and evicts
    // session-b (LRU) once total child sessions exceed the bound.
    for (let index = 0; index < MAX_ISOLATED_CHILD_SESSIONS - 1; index += 1) {
      await childStore.createSession({
        appName: childAppName,
        userId: 'vertex-user',
        sessionId: `filler-${index}`,
      });
    }

    const evictedSession = await childStore.getSession({
      appName: childAppName,
      userId: 'vertex-user',
      sessionId: 'session-b',
    });
    const retainedSession = await childStore.getSession({
      appName: childAppName,
      userId: 'vertex-user',
      sessionId: 'session-a',
    });
    expect(evictedSession).toBeUndefined();
    expect(retainedSession?.state[childSecretKey]).toBe('secret-session-a');

    // Appending to an already-evicted session object must not re-insert its
    // key into the LRU index and cause a later live session to be evicted.
    const evictedRef = await childStore.createSession({
      appName: childAppName,
      userId: 'vertex-user',
      sessionId: 'evicted-probe',
    });
    for (let index = 0; index < MAX_ISOLATED_CHILD_SESSIONS; index += 1) {
      await childStore.createSession({
        appName: childAppName,
        userId: 'vertex-user',
        sessionId: `probe-filler-${index}`,
      });
    }
    expect(
      await childStore.getSession({
        appName: childAppName,
        userId: 'vertex-user',
        sessionId: 'evicted-probe',
      }),
    ).toBeUndefined();

    await childStore.appendEvent({
      session: evictedRef,
      event: createEvent({author: 'child'}),
    });
    await childStore.createSession({
      appName: childAppName,
      userId: 'vertex-user',
      sessionId: 'probe-filler-next',
    });
    expect(
      await childStore.getSession({
        appName: childAppName,
        userId: 'vertex-user',
        sessionId: 'probe-filler-1',
      }),
    ).toBeDefined();
  });

  it('filters _adk-prefixed parent state keys from the child session across initial and reused turns', async () => {
    const childObserved: Array<{
      parentPublic: unknown;
      recordingsConfig: unknown;
      replayConfig: unknown;
      customAdk: unknown;
      tempAdk: unknown;
    }> = [];

    class ChildProbeLlm extends BaseLlm {
      constructor() {
        super({model: 'child-adk-filter-llm'});
      }

      override async *generateContentAsync(
        request: LlmRequest,
      ): AsyncGenerator<LlmResponse, void, void> {
        const last = request.contents[request.contents.length - 1];
        if (last.parts?.some((p) => p.functionResponse)) {
          yield {content: {role: 'model', parts: [{text: 'child done'}]}};
          return;
        }
        yield {
          content: {
            role: 'model',
            parts: [{functionCall: {name: 'childProbe', args: {}}}],
          },
        };
      }

      override async connect(): Promise<BaseLlmConnection> {
        throw new Error('connect is not used in this test.');
      }
    }

    const childProbe = new FunctionTool({
      name: 'childProbe',
      description: 'Captures parent state visibility inside the child session.',
      execute: (_args, toolContext?: Context) => {
        childObserved.push({
          parentPublic: toolContext?.state.get('parentPublic'),
          recordingsConfig: toolContext?.state.get('_adk_recordings_config'),
          replayConfig: toolContext?.state.get('_adk_replay_config'),
          customAdk: toolContext?.state.get('_adkCustom'),
          tempAdk: toolContext?.state.get(`${State.TEMP_PREFIX}_adkTemp`),
        });
        return {ok: true};
      },
    });

    const child = new LlmAgent({
      name: 'child',
      model: new ChildProbeLlm(),
      tools: [childProbe],
    });
    const parent = new LlmAgent({
      name: 'parent',
      model: new ParentLlm(),
      tools: [new AgentTool({agent: child})],
      beforeAgentCallback: async (callbackContext) => {
        callbackContext.state.set(
          `${State.TEMP_PREFIX}_adkTemp`,
          'temp-adk-value',
        );
        return undefined;
      },
    });

    const runner = new InMemoryRunner({agent: parent, appName: 'parentApp'});
    const session = await runner.sessionService.createSession({
      appName: 'parentApp',
      userId: 'user-1',
      state: {
        parentPublic: 'visible',
        _adk_recordings_config: {mode: 'record-v1'},
        _adk_replay_config: {mode: 'replay-v1'},
        _adkCustom: 'framework-only',
        [`${State.TEMP_PREFIX}_adkTemp`]: 'seed-temp-adk',
      },
    });

    for await (const _ of runner.runAsync({
      userId: 'user-1',
      sessionId: session.id,
      newMessage: {role: 'user', parts: [{text: 'turn one'}]},
    })) {
      // drain
    }

    for await (const _ of runner.runAsync({
      userId: 'user-1',
      sessionId: session.id,
      newMessage: {role: 'user', parts: [{text: 'turn two'}]},
      stateDelta: {
        parentPublic: 'updated',
        _adk_recordings_config: {mode: 'record-v2'},
      },
    })) {
      // drain
    }

    expect(childObserved).toEqual([
      {
        parentPublic: 'visible',
        recordingsConfig: undefined,
        replayConfig: undefined,
        customAdk: undefined,
        tempAdk: undefined,
      },
      {
        parentPublic: 'updated',
        recordingsConfig: undefined,
        replayConfig: undefined,
        customAdk: undefined,
        tempAdk: undefined,
      },
    ]);

    const childSession = await runner.sessionService.getSession({
      appName: deriveChildAppName('parentApp', 'child'),
      userId: 'user-1',
      sessionId: session.id,
    });
    expect(childSession?.state['parentPublic']).toBe('updated');
    expect(childSession?.state['_adk_recordings_config']).toBeUndefined();
    expect(childSession?.state['_adk_replay_config']).toBeUndefined();
    expect(childSession?.state['_adkCustom']).toBeUndefined();
    expect(childSession?.state[`${State.TEMP_PREFIX}_adkTemp`]).toBeUndefined();

    const finalParent = await runner.sessionService.getSession({
      appName: 'parentApp',
      userId: 'user-1',
      sessionId: session.id,
    });
    expect(finalParent?.state['parentPublic']).toBe('updated');
    expect(finalParent?.state['_adk_recordings_config']).toEqual({
      mode: 'record-v2',
    });
    expect(finalParent?.state['_adk_replay_config']).toEqual({
      mode: 'replay-v1',
    });
    expect(finalParent?.state['_adkCustom']).toBe('framework-only');
  });

  it('allows a wrapped child agent to read parent artifacts and save artifacts back to the parent session', async () => {
    const child = new SequentialAgent({
      name: 'child',
      beforeAgentCallback: async (callbackContext) => {
        const artifact1 = await callbackContext.loadArtifact('artifact1');
        await callbackContext.saveArtifact('artifact2', {
          text: `${artifact1?.text ?? ''} 2`,
        });
        return undefined;
      },
    });

    const parent = new LlmAgent({
      name: 'parent',
      model: new ParentLlm(),
      beforeAgentCallback: async (callbackContext) => {
        await callbackContext.saveArtifact('artifact1', {text: 'test'});
        return undefined;
      },
      afterAgentCallback: async (callbackContext) => {
        const artifact2 = await callbackContext.loadArtifact('artifact2');
        await callbackContext.saveArtifact('artifact3', {
          text: `${artifact2?.text ?? ''} 3`,
        });
        return undefined;
      },
      tools: [new AgentTool({agent: child})],
    });

    const runner = new InMemoryRunner({agent: parent, appName: 'parentApp'});
    const session = await runner.sessionService.createSession({
      appName: 'parentApp',
      userId: 'user-1',
    });

    for await (const _ of runner.runAsync({
      userId: 'user-1',
      sessionId: session.id,
      newMessage: {role: 'user', parts: [{text: 'run artifacts'}]},
    })) {
      // drain
    }

    const loaded1 = await runner.artifactService?.loadArtifact({
      appName: 'parentApp',
      userId: 'user-1',
      sessionId: session.id,
      filename: 'artifact1',
    });
    const loaded2 = await runner.artifactService?.loadArtifact({
      appName: 'parentApp',
      userId: 'user-1',
      sessionId: session.id,
      filename: 'artifact2',
    });
    const loaded3 = await runner.artifactService?.loadArtifact({
      appName: 'parentApp',
      userId: 'user-1',
      sessionId: session.id,
      filename: 'artifact3',
    });

    expect(loaded1).toEqual({text: 'test'});
    expect(loaded2).toEqual({text: 'test 2'});
    expect(loaded3).toEqual({text: 'test 2 3'});
  });

  describe('plugin propagation', () => {
    class ModelResponseCapturePlugin extends BasePlugin {
      readonly modelResponses: Record<string, string[]> = {};

      constructor() {
        super('modelResponseCapture');
      }

      override async afterModelCallback({
        callbackContext,
        llmResponse,
      }: {
        callbackContext: Context;
        llmResponse: LlmResponse;
      }): Promise<LlmResponse | undefined> {
        const text = (llmResponse.content?.parts ?? [])
          .map((part) => part.text ?? '')
          .join('');
        if (text) {
          this.modelResponses[callbackContext.agentName] ??= [];
          this.modelResponses[callbackContext.agentName].push(text);
        }
        return undefined;
      }
    }

    it('captures model responses from both the wrapped child agent and root agent by default', async () => {
      const child = new LlmAgent({
        name: 'child',
        model: new ChildLlm(),
      });
      const rootAgent = new LlmAgent({
        name: 'rootAgent',
        model: new ParentLlm(),
        tools: [new AgentTool({agent: child})],
      });
      const capturePlugin = new ModelResponseCapturePlugin();
      const runner = new InMemoryRunner({
        agent: rootAgent,
        appName: 'plugin-app',
        plugins: [capturePlugin],
      });
      const session = await runner.sessionService.createSession({
        appName: 'plugin-app',
        userId: 'user-1',
      });

      const finalTexts: string[] = [];
      for await (const event of runner.runAsync({
        userId: 'user-1',
        sessionId: session.id,
        newMessage: {role: 'user', parts: [{text: 'run child'}]},
      })) {
        const text = (event.content?.parts ?? [])
          .map((part) => part.text ?? '')
          .join('');
        if (text) {
          finalTexts.push(text);
        }
      }

      expect(finalTexts).toEqual(['done']);
      expect(capturePlugin.modelResponses).toEqual({
        child: ['child answer'],
        rootAgent: ['done'],
      });
    });

    it('captures only root agent model responses when includePlugins is false', async () => {
      const child = new LlmAgent({
        name: 'child',
        model: new ChildLlm(),
      });
      const rootAgent = new LlmAgent({
        name: 'rootAgent',
        model: new ParentLlm(),
        tools: [new AgentTool({agent: child, includePlugins: false})],
      });
      const capturePlugin = new ModelResponseCapturePlugin();
      const runner = new InMemoryRunner({
        agent: rootAgent,
        appName: 'plugin-isolated-app',
        plugins: [capturePlugin],
      });
      const session = await runner.sessionService.createSession({
        appName: 'plugin-isolated-app',
        userId: 'user-1',
      });

      for await (const _ of runner.runAsync({
        userId: 'user-1',
        sessionId: session.id,
        newMessage: {role: 'user', parts: [{text: 'run child'}]},
      })) {
        // drain
      }

      expect(capturePlugin.modelResponses).toEqual({
        rootAgent: ['done'],
      });
    });
  });

  describe('opt-in isolated child sessions for custom session service wrappers', () => {
    class DelegatingSessionServiceWrapper extends BaseSessionService {
      constructor(private readonly delegate: BaseSessionService) {
        super();
      }
      override createSession(request: CreateSessionRequest): Promise<Session> {
        return this.delegate.createSession(request);
      }
      override getSession(
        request: GetSessionRequest,
      ): Promise<Session | undefined> {
        return this.delegate.getSession(request);
      }
      override listSessions(
        request: ListSessionsRequest,
      ): Promise<ListSessionsResponse> {
        return this.delegate.listSessions(request);
      }
      override deleteSession(request: DeleteSessionRequest): Promise<void> {
        return this.delegate.deleteSession(request);
      }
      override appendEvent(request: AppendEventRequest): Promise<Event> {
        return this.delegate.appendEvent(request);
      }
    }

    class SymbolOptInWrapper extends DelegatingSessionServiceWrapper {
      readonly [ISOLATE_CHILD_SESSIONS_SYMBOL] = true;
    }

    function createVertexMock(
      parentSecretKey: string,
      parentSessionId: string,
    ) {
      const sessionStateStore: Record<string, Record<string, unknown>> = {
        [parentSessionId]: {
          [parentSecretKey]: 'parent-vertex-secret',
          parentPublic: 'visible',
        },
      };
      const sessionGetSpy = vi.fn(async (req: {name: string}) => {
        const id = req.name.split('/').pop() ?? '';
        return {
          name: req.name,
          userId: 'vertex-user',
          sessionState: {...(sessionStateStore[id] ?? {})},
          updateTime: new Date().toISOString(),
        };
      });
      const mockSessions = {
        createInternal: vi.fn(),
        getSessionOperationInternal: vi.fn(),
        get: sessionGetSpy,
        events: {
          listInternal: vi.fn(async () => ({sessionEvents: []})),
          append: vi.fn(
            async (req: {
              name: string;
              config?: {actions?: {stateDelta?: Record<string, unknown>}};
            }) => {
              const id = req.name.split('/').pop() ?? '';
              if (req.config?.actions?.stateDelta) {
                sessionStateStore[id] = {
                  ...sessionStateStore[id],
                  ...req.config.actions.stateDelta,
                };
              }
              return {};
            },
          ),
        },
      };
      const vertexService = new VertexAiSessionService({
        projectId: 'test-project',
        location: 'us-central1',
        agentEngineId: '123456',
        sessions: mockSessions as unknown as Sessions,
      });
      return {vertexService, mockSessions, sessionGetSpy, sessionStateStore};
    }

    it('isolates child sessions for custom wrappers marked with ISOLATE_CHILD_SESSIONS_SYMBOL', async () => {
      const parentSecretKey = internalStateKey('cred_wrapper-parent');
      const childSecretKey = internalStateKey('cred_wrapper-child');
      const parentSessionId = 'wrapper-session-1';
      const {vertexService, mockSessions, sessionGetSpy, sessionStateStore} =
        createVertexMock(parentSecretKey, parentSessionId);
      const wrapper = new SymbolOptInWrapper(vertexService);

      const childObserved: Array<{
        parentSecret: unknown;
        childCounter: number;
      }> = [];

      class ChildProbeLlm extends BaseLlm {
        constructor() {
          super({model: 'child-wrapper-probe'});
        }
        override async *generateContentAsync(
          request: LlmRequest,
        ): AsyncGenerator<LlmResponse, void, void> {
          const last = request.contents[request.contents.length - 1];
          if (last.parts?.some((p) => p.functionResponse)) {
            yield {content: {role: 'model', parts: [{text: 'child done'}]}};
            return;
          }
          yield {
            content: {
              role: 'model',
              parts: [{functionCall: {name: 'wrapperProbe', args: {}}}],
            },
          };
        }
        override async connect(): Promise<BaseLlmConnection> {
          throw new Error('connect is not used in this test.');
        }
      }

      const wrapperProbe = new FunctionTool({
        name: 'wrapperProbe',
        description: 'Records observed secrets and increments child counter.',
        execute: (_args, toolContext?: Context) => {
          const next =
            (toolContext?.state.get<number>('childTurnCount') ?? 0) + 1;
          childObserved.push({
            parentSecret: toolContext?.state.get(parentSecretKey),
            childCounter: next,
          });
          toolContext?.state.set('childTurnCount', next);
          toolContext?.state.set(childSecretKey, 'child-wrapper-secret');
          toolContext?.state.set('childPublic', 'shared-upward');
          return {ok: true};
        },
      });

      const child = new LlmAgent({
        name: 'child',
        model: new ChildProbeLlm(),
        tools: [wrapperProbe],
      });
      const parent = new LlmAgent({
        name: 'parent',
        model: new ParentLlm(),
        tools: [new AgentTool({agent: child})],
      });
      const runner = new Runner({
        appName: 'wrapper-app',
        agent: parent,
        sessionService: wrapper,
        memoryService: new InMemoryMemoryService(),
        artifactService: new InMemoryArtifactService(),
      });

      for (const turn of ['turn-1', 'turn-2']) {
        for await (const _ of runner.runAsync({
          userId: 'vertex-user',
          sessionId: parentSessionId,
          newMessage: {role: 'user', parts: [{text: turn}]},
        })) {
          // drain
        }
      }

      expect(childObserved).toEqual([
        {parentSecret: undefined, childCounter: 1},
        {parentSecret: undefined, childCounter: 2},
      ]);
      expect(sessionGetSpy).toHaveBeenCalledTimes(2);
      expect(mockSessions.createInternal).not.toHaveBeenCalled();
      expect(sessionStateStore[parentSessionId]?.['childPublic']).toBe(
        'shared-upward',
      );
      expect(
        sessionStateStore[parentSessionId]?.[childSecretKey],
      ).toBeUndefined();
      // Repeated resolution reuses the same isolated store for the wrapper.
      const resolvedFirst = resolveChildSessionService(wrapper);
      const resolvedSecond = resolveChildSessionService(wrapper);
      expect(resolvedFirst).not.toBe(wrapper);
      expect(resolvedSecond).toBe(resolvedFirst);
    });

    it('isolates unmarked custom wrappers only when isolateChildSessions is true', async () => {
      const parentSecretKey = internalStateKey('cred_opt-parent');
      const childSecretKey = internalStateKey('cred_opt-child');
      const parentSessionId = 'opt-session-1';
      const {vertexService, mockSessions, sessionGetSpy, sessionStateStore} =
        createVertexMock(parentSecretKey, parentSessionId);
      const unmarkedWrapper = new DelegatingSessionServiceWrapper(
        vertexService,
      );

      // Unmarked wrappers stay unisolated by default.
      expect(resolveChildSessionService(unmarkedWrapper)).toBe(unmarkedWrapper);
      const isolated = resolveChildSessionService(unmarkedWrapper, {
        isolateChildSessions: true,
      });
      expect(isolated).not.toBe(unmarkedWrapper);
      expect(
        resolveChildSessionService(unmarkedWrapper, {
          isolateChildSessions: true,
        }),
      ).toBe(isolated);

      const childObserved: unknown[] = [];
      class ChildProbeLlm extends BaseLlm {
        constructor() {
          super({model: 'child-opt-probe'});
        }
        override async *generateContentAsync(
          request: LlmRequest,
        ): AsyncGenerator<LlmResponse, void, void> {
          const last = request.contents[request.contents.length - 1];
          if (last.parts?.some((p) => p.functionResponse)) {
            yield {content: {role: 'model', parts: [{text: 'child done'}]}};
            return;
          }
          yield {
            content: {
              role: 'model',
              parts: [{functionCall: {name: 'optProbe', args: {}}}],
            },
          };
        }
        override async connect(): Promise<BaseLlmConnection> {
          throw new Error('connect is not used in this test.');
        }
      }

      const optProbe = new FunctionTool({
        name: 'optProbe',
        description: 'Checks secret isolation on opt-in AgentTool.',
        execute: (_args, toolContext?: Context) => {
          childObserved.push(toolContext?.state.get(parentSecretKey));
          toolContext?.state.set(childSecretKey, 'child-opt-secret');
          return {ok: true};
        },
      });
      const child = new LlmAgent({
        name: 'child',
        model: new ChildProbeLlm(),
        tools: [optProbe],
      });
      const parent = new LlmAgent({
        name: 'parent',
        model: new ParentLlm(),
        tools: [new AgentTool({agent: child, isolateChildSessions: true})],
      });
      const runner = new Runner({
        appName: 'opt-app',
        agent: parent,
        sessionService: unmarkedWrapper,
        memoryService: new InMemoryMemoryService(),
        artifactService: new InMemoryArtifactService(),
      });

      for await (const _ of runner.runAsync({
        userId: 'vertex-user',
        sessionId: parentSessionId,
        newMessage: {role: 'user', parts: [{text: 'go'}]},
      })) {
        // drain
      }

      expect(childObserved).toEqual([undefined]);
      expect(sessionGetSpy).toHaveBeenCalledTimes(1);
      expect(mockSessions.createInternal).not.toHaveBeenCalled();
      expect(
        sessionStateStore[parentSessionId]?.[childSecretKey],
      ).toBeUndefined();
    });

    it('never weakens isolation when isolateChildSessions is false for VertexAiSessionService or symbol-marked wrappers', () => {
      const {vertexService} = createVertexMock(
        internalStateKey('cred_never-weaken'),
        's-never-weaken',
      );
      const markedWrapper = new SymbolOptInWrapper(vertexService);

      const isolatedVertex = resolveChildSessionService(vertexService, {
        isolateChildSessions: false,
      });
      expect(isolatedVertex).not.toBe(vertexService);
      expect(isolatedVertex).toBe(resolveChildSessionService(vertexService));

      const isolatedMarked = resolveChildSessionService(markedWrapper, {
        isolateChildSessions: false,
      });
      expect(isolatedMarked).not.toBe(markedWrapper);
      expect(isolatedMarked).toBe(resolveChildSessionService(markedWrapper));
    });
  });
});
