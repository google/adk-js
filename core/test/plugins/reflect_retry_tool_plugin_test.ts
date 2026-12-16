/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  App,
  type AuthConfig,
  AuthCredentialTypes,
  AuthSchemeType,
  BaseLlm,
  type BaseLlmConnection,
  BasePlugin,
  createEvent,
  createResumabilityConfig,
  createSession,
  type Event,
  FunctionTool,
  getFunctionCalls,
  getFunctionResponses,
  InMemoryRunner,
  InvocationContext,
  LlmAgent,
  type LlmRequest,
  type LlmResponse,
  LongRunningFunctionTool,
  node,
  NodeTool,
  ParallelAgent,
  type PerToolFailuresCounter,
  PluginManager,
  ReflectAndRetryToolPlugin as PublicReflectAndRetryToolPlugin,
  REQUEST_CONFIRMATION_FUNCTION_CALL_NAME,
  REQUEST_CREDENTIAL_FUNCTION_CALL_NAME,
  REQUEST_INPUT_FUNCTION_CALL_NAME,
  type ToolReflectionContext,
  type ToolReflectionGuidanceProvider,
} from '@google/adk';
import type {Content} from '@google/genai';
import {afterEach, describe, expect, it, vi} from 'vitest';
import {z} from 'zod';
import {Context} from '../../src/agents/context.js';
import {INVOCATION_ABORTED} from '../../src/events/abort_events.js';
import {
  GLOBAL_SCOPE_KEY,
  isPausedInvocation,
  REFLECT_AND_RETRY_RESPONSE_TYPE,
  resolveScopeKey,
  ScopedFailureTracker,
  TrackingScope,
} from '../../src/plugins/_reflect_retry_utils.js';
import {ReflectAndRetryToolPlugin} from '../../src/plugins/reflect_retry_tool_plugin.js';
import {BaseTool} from '../../src/tools/base_tool.js';
import {logger} from '../../src/utils/logger.js';

function createMockTool(name = 'weather_tool'): BaseTool {
  return {
    name,
    description: 'Mock weather tool for testing',
  } as unknown as BaseTool;
}

function createMockContext(
  invocationId = 'inv-123',
  agentName = 'test_agent',
): Context {
  const stateStore: Record<string, unknown> = {};
  return {
    invocationId,
    agentName,
    functionCallId: 'fc-001',
    state: {
      get: (key: string) => stateStore[key],
      set: (key: string, value: unknown) => {
        stateStore[key] = value;
      },
    },
  } as unknown as Context;
}

describe('ScopedFailureTracker and Utils', () => {
  it('should resolve scope keys correctly', () => {
    expect(resolveScopeKey(TrackingScope.INVOCATION, 'inv-abc')).toBe(
      'inv-abc',
    );
    expect(resolveScopeKey(TrackingScope.GLOBAL)).toBe(GLOBAL_SCOPE_KEY);
    expect(() => resolveScopeKey(TrackingScope.INVOCATION)).toThrow(
      'invocationId must be provided for INVOCATION scope',
    );
    expect(() => resolveScopeKey('invalid' as TrackingScope)).toThrow(
      'Unknown scope',
    );
  });

  it('should increment and reset failure counts atomically', async () => {
    const tracker = new ScopedFailureTracker();
    const count1 = await tracker.increment('scope-1', 'toolA');
    expect(count1).toBe(1);

    const count2 = await tracker.increment('scope-1', 'toolA');
    expect(count2).toBe(2);

    const countB = await tracker.increment('scope-1', 'toolB');
    expect(countB).toBe(1);

    await tracker.reset('scope-1', 'toolA');
    expect(await tracker.getCount('scope-1', 'toolA')).toBe(0);
    expect(await tracker.getCount('scope-1', 'toolB')).toBe(1);
  });

  it('should handle concurrent operations safely', async () => {
    const tracker = new ScopedFailureTracker();
    const tasks = Array.from({length: 20}, () =>
      tracker.increment('concurrent-scope', 'toolX'),
    );
    const results = await Promise.all(tasks);
    expect(results).toHaveLength(20);
    expect(await tracker.getCount('concurrent-scope', 'toolX')).toBe(20);
  });

  describe('isPausedInvocation', () => {
    const invId = 'inv-pause-check';
    const lroCall = (
      id = 'call-1',
      name = 'waitTool',
      author = 'rootAgent',
      lros: string[] = [id],
      branch?: string,
    ): Event =>
      createEvent({
        invocationId: invId,
        author,
        branch,
        longRunningToolIds: lros,
        content: {role: 'model', parts: [{functionCall: {id, name, args: {}}}]},
      });
    const frEvent = (
      author: string,
      id: string,
      name: string,
      response: Record<string, unknown>,
      branch?: string,
    ): Event =>
      createEvent({
        invocationId: invId,
        author,
        branch,
        content: {
          role: 'user',
          parts: [{functionResponse: {id, name, response}}],
        },
      });
    const makeCtx = (
      events: Event[],
      opts?: {
        aborted?: boolean;
        noAgent?: boolean;
        endOfAgents?: Record<string, boolean>;
      },
    ) => {
      const controller = new AbortController();
      if (opts?.aborted) controller.abort();
      return new InvocationContext({
        invocationId: invId,
        agent: opts?.noAgent
          ? undefined
          : new LlmAgent({name: 'rootAgent', model: 'gemini-flash-latest'}),
        session: createSession({id: 's', appName: 'a', userId: 'u', events}),
        pluginManager: new PluginManager(),
        abortSignal: opts?.aborted ? controller.signal : undefined,
        endOfAgents: opts?.endOfAgents,
      });
    };

    it.each<
      [
        string,
        Event[],
        boolean,
        {
          aborted?: boolean;
          noAgent?: boolean;
          endOfAgents?: Record<string, boolean>;
        }?,
      ]
    >([
      ['empty events', [], false],
      ['open LRO call', [lroCall()], true],
      [
        'pending agent LRO response',
        [
          lroCall(),
          frEvent('rootAgent', 'call-1', 'waitTool', {status: 'pending'}),
        ],
        true,
      ],
      [
        'legacy request input',
        [lroCall('req-1', REQUEST_INPUT_FUNCTION_CALL_NAME, 'rootAgent', [])],
        true,
      ],
      [
        'legacy request credential',
        [
          lroCall(
            'cred-1',
            REQUEST_CREDENTIAL_FUNCTION_CALL_NAME,
            'rootAgent',
            [],
          ),
        ],
        true,
      ],
      [
        'user functionResponse answer',
        [lroCall(), frEvent('user', 'call-1', 'waitTool', {approved: true})],
        false,
      ],
      [
        'descendant user functionResponse',
        [
          lroCall(),
          frEvent('user', 'sub-1', 'ask', {ok: true}, 'rootAgent.sub@call-1'),
        ],
        false,
      ],
      [
        'reflect-and-retry settlement',
        [
          lroCall(),
          frEvent('rootAgent', 'call-1', 'waitTool', {
            response_type: REFLECT_AND_RETRY_RESPONSE_TYPE,
          }),
        ],
        false,
      ],
      [
        'author-matching errorCode',
        [
          lroCall(),
          createEvent({
            invocationId: invId,
            author: 'rootAgent',
            errorCode: 'UNKNOWN_ERROR',
          }),
        ],
        false,
      ],
      [
        'unrelated sibling errorCode',
        [
          lroCall('call-1', 'waitTool', 'pausedBranch'),
          createEvent({
            invocationId: invId,
            author: 'otherBranch',
            errorCode: 'UNKNOWN_ERROR',
          }),
        ],
        true,
      ],
      ['aborted signal', [lroCall()], false, {aborted: true}],
      [
        'persisted INVOCATION_ABORTED',
        [
          lroCall(),
          createEvent({
            invocationId: invId,
            author: 'rootAgent',
            errorCode: INVOCATION_ABORTED,
          }),
        ],
        false,
      ],
      [
        'contentless checkpoint',
        [
          createEvent({
            invocationId: invId,
            author: 'rootAgent',
            longRunningToolIds: ['call-1'],
          }),
        ],
        false,
      ],
      [
        'bare Workflow root',
        [
          {
            ...lroCall('wf-1', REQUEST_INPUT_FUNCTION_CALL_NAME, 'nodeA'),
            nodeInfo: {path: 'nodeA'},
          },
        ],
        false,
        {noAgent: true},
      ],
      [
        'completed agent (endOfAgents)',
        [lroCall()],
        false,
        {endOfAgents: {rootAgent: true}},
      ],
      [
        'active agent with finished sibling (endOfAgents)',
        [lroCall()],
        true,
        {endOfAgents: {rootAgent: false, otherBranch: true}},
      ],
    ])('returns %s -> %s', (_label, events, expected, opts) => {
      expect(isPausedInvocation(makeCtx(events, opts))).toBe(expected);
    });

    it('treats completed NodeTool calls and their sub-branch interrupts as resolved', () => {
      const syncNodeTool = new NodeTool(
        node(() => ({ok: true}), {
          name: 'syncNode',
          inputSchema: z.object({topic: z.string()}),
        }),
      );
      const agent = new LlmAgent({
        name: 'rootAgent',
        model: 'gemini-flash-latest',
        tools: [syncNodeTool],
      });
      const makeNodeCtx = (events: Event[]) =>
        new InvocationContext({
          invocationId: invId,
          agent,
          session: createSession({id: 's', appName: 'a', userId: 'u', events}),
          pluginManager: new PluginManager(),
        });

      const marked = makeNodeCtx([lroCall('node-1', 'syncNode')]);
      marked.markCompletedNodeToolCall('node-1');
      expect(isPausedInvocation(marked)).toBe(false);

      expect(
        isPausedInvocation(
          makeNodeCtx([
            lroCall('node-2', 'syncNode'),
            lroCall(
              'sub-1',
              REQUEST_INPUT_FUNCTION_CALL_NAME,
              'subNode',
              ['sub-1'],
              'rootAgent.syncNode@node-2',
            ),
            frEvent('rootAgent', 'node-2', 'syncNode', {ok: true}),
          ]),
        ),
      ).toBe(false);

      // BaseToolset-provided NodeTool on a fresh InvocationContext settles via
      // observed branch run IDs even when not registered in agent.tools.
      expect(
        isPausedInvocation(
          makeCtx([
            lroCall('toolset-node-1', 'toolsetNode'),
            lroCall(
              'sub-2',
              REQUEST_INPUT_FUNCTION_CALL_NAME,
              'subNode',
              ['sub-2'],
              'rootAgent.toolsetNode@toolset-node-1',
            ),
            frEvent('rootAgent', 'toolset-node-1', 'toolsetNode', {ok: true}),
          ]),
        ),
      ).toBe(false);
    });
  });
});

describe('ReflectAndRetryToolPlugin', () => {
  describe('constructor and configuration', () => {
    it('should initialize with default parameters', () => {
      const plugin = new ReflectAndRetryToolPlugin();
      expect(plugin.name).toBe('reflect_retry_tool_plugin');
      expect(plugin.maxRetries).toBe(3);
      expect(plugin.throwExceptionIfRetryExceeded).toBe(true);
      expect(plugin.scope).toBe(TrackingScope.INVOCATION);
    });

    it('should initialize with options object', () => {
      const plugin = new ReflectAndRetryToolPlugin({
        name: 'custom_retry',
        maxRetries: 5,
        throwExceptionIfRetryExceeded: false,
        trackingScope: TrackingScope.GLOBAL,
      });
      expect(plugin.name).toBe('custom_retry');
      expect(plugin.maxRetries).toBe(5);
      expect(plugin.throwExceptionIfRetryExceeded).toBe(false);
      expect(plugin.scope).toBe(TrackingScope.GLOBAL);
    });

    it('should throw error for negative maxRetries', () => {
      expect(() => new ReflectAndRetryToolPlugin({maxRetries: -1})).toThrow(
        'maxRetries must be a non-negative integer.',
      );
    });
  });

  describe('successful tool execution', () => {
    it('should return undefined and reset tool failure count on success', async () => {
      const plugin = new ReflectAndRetryToolPlugin({maxRetries: 3});
      const tool = createMockTool('search_tool');
      const toolContext = createMockContext('inv-1');
      const toolArgs = {query: 'Gemini'};

      // Simulate a prior failure
      await plugin.onToolErrorCallback({
        tool,
        toolArgs,
        toolContext,
        error: new Error('Network timeout'),
      });

      // Subsequent successful call
      const afterResult = await plugin.afterToolCallback({
        tool,
        toolArgs,
        toolContext,
        result: {output: 'Success result'},
      });

      expect(afterResult).toBeUndefined();

      // Next failure should be attempt 1 again (reset verified)
      const nextFailure = await plugin.onToolErrorCallback({
        tool,
        toolArgs,
        toolContext,
        error: new Error('Second timeout'),
      });

      expect(nextFailure).toBeDefined();
      expect(nextFailure!['retry_count']).toBe(1);
    });

    it('should ignore already handled reflection responses in afterToolCallback', async () => {
      const plugin = new ReflectAndRetryToolPlugin();
      const tool = createMockTool();
      const toolContext = createMockContext();

      const result = await plugin.afterToolCallback({
        tool,
        toolArgs: {},
        toolContext,
        result: {
          response_type: REFLECT_AND_RETRY_RESPONSE_TYPE,
          error_details: 'Already handled',
        },
      });

      expect(result).toBeUndefined();
    });
  });

  describe('tool error handling within retry limit', () => {
    it('should return structured reflection guidance on first failure', async () => {
      const plugin = new ReflectAndRetryToolPlugin({maxRetries: 3});
      const tool = createMockTool('calculator');
      const toolContext = createMockContext('inv-100');
      const toolArgs = {expression: '10 / 0'};
      const error = new Error('Division by zero');

      const response = await plugin.onToolErrorCallback({
        tool,
        toolArgs,
        toolContext,
        error,
      });

      expect(response).toBeDefined();
      expect(response!['response_type']).toBe(REFLECT_AND_RETRY_RESPONSE_TYPE);
      expect(response!['error_type']).toBe('Error');
      expect(response!['error_details']).toBe('Division by zero');
      expect(response!['retry_count']).toBe(1);

      const guidance = response!['reflection_guidance'] as string;
      expect(guidance).toContain('The call to tool `calculator` failed.');
      expect(guidance).toContain('Error: Division by zero');
      expect(guidance).toContain('retry attempt **1 of 3**');
      expect(guidance).toContain('Invalid Parameters');
    });

    it('should increment retry count consecutively up to maxRetries', async () => {
      const plugin = new ReflectAndRetryToolPlugin({maxRetries: 3});
      const tool = createMockTool('api_tool');
      const toolContext = createMockContext('inv-200');

      const res1 = await plugin.onToolErrorCallback({
        tool,
        toolArgs: {page: 1},
        toolContext,
        error: new Error('Rate limit'),
      });
      expect(res1!['retry_count']).toBe(1);

      const res2 = await plugin.onToolErrorCallback({
        tool,
        toolArgs: {page: 1},
        toolContext,
        error: new Error('Rate limit'),
      });
      expect(res2!['retry_count']).toBe(2);

      const res3 = await plugin.onToolErrorCallback({
        tool,
        toolArgs: {page: 1},
        toolContext,
        error: new Error('Rate limit'),
      });
      expect(res3!['retry_count']).toBe(3);
    });
  });

  describe('retry limit exceeded behavior', () => {
    it('should throw exception when retry limit is exceeded and throwExceptionIfRetryExceeded is true', async () => {
      const plugin = new ReflectAndRetryToolPlugin({
        maxRetries: 2,
        throwExceptionIfRetryExceeded: true,
      });
      const tool = createMockTool('flaky_tool');
      const toolContext = createMockContext('inv-300');

      // Attempt 1 & 2 succeed in returning guidance
      await plugin.onToolErrorCallback({
        tool,
        toolArgs: {},
        toolContext,
        error: new Error('Err 1'),
      });
      await plugin.onToolErrorCallback({
        tool,
        toolArgs: {},
        toolContext,
        error: new Error('Err 2'),
      });

      // Attempt 3 exceeds maxRetries (2) -> throws exception
      await expect(
        plugin.onToolErrorCallback({
          tool,
          toolArgs: {},
          toolContext,
          error: new Error('Err 3 - Fatal'),
        }),
      ).rejects.toThrow('Err 3 - Fatal');
    });

    it('should return retry-exceeded guidance when throwExceptionIfRetryExceeded is false', async () => {
      const plugin = new ReflectAndRetryToolPlugin({
        maxRetries: 2,
        throwExceptionIfRetryExceeded: false,
      });
      const tool = createMockTool('flaky_tool');
      const toolContext = createMockContext('inv-400');

      await plugin.onToolErrorCallback({
        tool,
        toolArgs: {},
        toolContext,
        error: new Error('Err 1'),
      });
      await plugin.onToolErrorCallback({
        tool,
        toolArgs: {},
        toolContext,
        error: new Error('Err 2'),
      });

      const exceedResponse = await plugin.onToolErrorCallback({
        tool,
        toolArgs: {param: 'xyz'},
        toolContext,
        error: new Error('Err 3'),
      });

      expect(exceedResponse).toBeDefined();
      expect(exceedResponse!['response_type']).toBe(
        REFLECT_AND_RETRY_RESPONSE_TYPE,
      );
      expect(exceedResponse!['retry_count']).toBe(2);

      const guidance = exceedResponse!['reflection_guidance'] as string;
      expect(guidance).toContain(
        'failed consecutively 2 times and the retry limit has been exceeded',
      );
      expect(guidance).toContain(
        'Do not attempt to use the `flaky_tool` tool again for this task.',
      );
    });

    it('should handle maxRetries = 0 properly', async () => {
      const throwingPlugin = new ReflectAndRetryToolPlugin({
        maxRetries: 0,
        throwExceptionIfRetryExceeded: true,
      });
      const softPlugin = new ReflectAndRetryToolPlugin({
        maxRetries: 0,
        throwExceptionIfRetryExceeded: false,
      });
      const tool = createMockTool('zero_retry_tool');
      const toolContext = createMockContext('inv-500');

      await expect(
        throwingPlugin.onToolErrorCallback({
          tool,
          toolArgs: {},
          toolContext,
          error: new Error('Zero retry instant error'),
        }),
      ).rejects.toThrow('Zero retry instant error');

      const softRes = await softPlugin.onToolErrorCallback({
        tool,
        toolArgs: {},
        toolContext,
        error: new Error('Soft zero retry error'),
      });

      expect(softRes).toBeDefined();
      expect(softRes!['retry_count']).toBe(0);
      expect(softRes!['reflection_guidance']).toContain(
        'Do not attempt to use the `zero_retry_tool`',
      );
    });
  });

  describe('scoping isolation', () => {
    it('should isolate failures per invocation when scope is INVOCATION', async () => {
      const plugin = new ReflectAndRetryToolPlugin({
        maxRetries: 3,
        trackingScope: TrackingScope.INVOCATION,
      });
      const tool = createMockTool('scoped_tool');
      const context1 = createMockContext('invocation-A');
      const context2 = createMockContext('invocation-B');

      // 2 failures in Invocation A
      await plugin.onToolErrorCallback({
        tool,
        toolArgs: {},
        toolContext: context1,
        error: new Error('A1'),
      });
      const resA2 = await plugin.onToolErrorCallback({
        tool,
        toolArgs: {},
        toolContext: context1,
        error: new Error('A2'),
      });
      expect(resA2!['retry_count']).toBe(2);

      // Invocation B should start at attempt 1
      const resB1 = await plugin.onToolErrorCallback({
        tool,
        toolArgs: {},
        toolContext: context2,
        error: new Error('B1'),
      });
      expect(resB1!['retry_count']).toBe(1);
    });

    it('should accumulate failures across invocations when scope is GLOBAL', async () => {
      const plugin = new ReflectAndRetryToolPlugin({
        maxRetries: 3,
        trackingScope: TrackingScope.GLOBAL,
      });
      const tool = createMockTool('global_tool');
      const context1 = createMockContext('turn-1');
      const context2 = createMockContext('turn-2');

      const res1 = await plugin.onToolErrorCallback({
        tool,
        toolArgs: {},
        toolContext: context1,
        error: new Error('Turn 1 fail'),
      });
      expect(res1!['retry_count']).toBe(1);

      const res2 = await plugin.onToolErrorCallback({
        tool,
        toolArgs: {},
        toolContext: context2,
        error: new Error('Turn 2 fail'),
      });
      expect(res2!['retry_count']).toBe(2);
    });

    it('should track failures separately per tool', async () => {
      const plugin = new ReflectAndRetryToolPlugin({maxRetries: 3});
      const toolA = createMockTool('tool_alpha');
      const toolB = createMockTool('tool_beta');
      const toolContext = createMockContext('inv-tools');

      const resA = await plugin.onToolErrorCallback({
        tool: toolA,
        toolArgs: {},
        toolContext,
        error: new Error('Alpha error'),
      });
      expect(resA!['retry_count']).toBe(1);

      const resB = await plugin.onToolErrorCallback({
        tool: toolB,
        toolArgs: {},
        toolContext,
        error: new Error('Beta error'),
      });
      expect(resB!['retry_count']).toBe(1);

      // Success with Tool A resets Tool A only
      await plugin.afterToolCallback({
        tool: toolA,
        toolArgs: {},
        toolContext,
        result: {ok: true},
      });

      // Tool B next failure is attempt 2
      const resB2 = await plugin.onToolErrorCallback({
        tool: toolB,
        toolArgs: {},
        toolContext,
        error: new Error('Beta error 2'),
      });
      expect(resB2!['retry_count']).toBe(2);
    });
  });

  describe('custom extractErrorFromResult hook', () => {
    class CustomStatusRetryPlugin extends ReflectAndRetryToolPlugin {
      override async extractErrorFromResult({
        result,
      }: {
        tool: BaseTool;
        toolArgs: Record<string, unknown>;
        toolContext: Context;
        result: unknown;
      }): Promise<unknown | undefined> {
        if (
          result &&
          typeof result === 'object' &&
          (result as Record<string, unknown>)['status'] === 'error'
        ) {
          return (
            (result as Record<string, unknown>)['error_message'] ??
            'Custom tool failure payload'
          );
        }
        return undefined;
      }
    }

    it('should trigger retry logic when error is returned in result payload', async () => {
      const plugin = new CustomStatusRetryPlugin({maxRetries: 3});
      const tool = createMockTool('status_tool');
      const toolContext = createMockContext('inv-custom');

      // Result has { status: 'error' }
      const reflectionResult = await plugin.afterToolCallback({
        tool,
        toolArgs: {query: 'invalid'},
        toolContext,
        result: {
          status: 'error',
          error_message: 'Invalid query schema detected in response',
        },
      });

      expect(reflectionResult).toBeDefined();
      expect(reflectionResult!['response_type']).toBe(
        REFLECT_AND_RETRY_RESPONSE_TYPE,
      );
      expect(reflectionResult!['retry_count']).toBe(1);
      expect(reflectionResult!['reflection_guidance']).toContain(
        'Invalid query schema detected in response',
      );
    });

    it('should proceed normally when result has no error status', async () => {
      const plugin = new CustomStatusRetryPlugin({maxRetries: 3});
      const tool = createMockTool('status_tool');
      const toolContext = createMockContext('inv-custom-ok');

      const reflectionResult = await plugin.afterToolCallback({
        tool,
        toolArgs: {query: 'valid'},
        toolContext,
        result: {
          status: 'success',
          data: [1, 2, 3],
        },
      });

      expect(reflectionResult).toBeUndefined();
    });
  });
});

class ScriptedLlm extends BaseLlm {
  private index = 0;

  constructor(private readonly responses: readonly LlmResponse[]) {
    super({model: 'gemini-flash-latest'});
  }

  override async *generateContentAsync(
    _llmRequest: LlmRequest,
  ): AsyncGenerator<LlmResponse, void, void> {
    const response = this.responses[this.index] ?? {
      content: {role: 'model', parts: [{text: 'done'}]},
    };
    this.index += 1;
    yield response;
  }

  override async connect(): Promise<BaseLlmConnection> {
    throw new Error('Live connection not used in this test.');
  }
}

function createRealContext(options?: {
  invocationId?: string;
  userId?: string;
  functionCallId?: string;
  events?: Event[];
  abortSignal?: AbortSignal;
}): {invocationContext: InvocationContext; toolContext: Context} {
  const session = createSession({
    id: 'sess-retry-1',
    appName: 'retry-app',
    userId: options?.userId ?? 'user-1',
    events: options?.events ?? [],
  });
  const invocationContext = new InvocationContext({
    invocationId: options?.invocationId ?? 'inv-real-1',
    session,
    pluginManager: new PluginManager(),
    abortSignal: options?.abortSignal,
  });
  const toolContext = new Context({
    invocationContext,
    functionCallId: options?.functionCallId ?? 'fc-1',
  });
  return {invocationContext, toolContext};
}

function createSimpleTool(name = 'sampleTool'): FunctionTool {
  return new FunctionTool({
    name,
    description: `Tool ${name}`,
    execute: () => ({ok: true}),
  });
}

async function collectEvents(
  stream: AsyncGenerator<Event, void, undefined>,
): Promise<Event[]> {
  const events: Event[] = [];
  for await (const event of stream) {
    events.push(event);
  }
  return events;
}

class ErrorRecordRetryPlugin extends ReflectAndRetryToolPlugin {
  readonly extractedPayloads: unknown[] = [];

  override async extractErrorFromResult({
    result,
  }: {
    tool: BaseTool;
    toolArgs: Record<string, unknown>;
    toolContext: Context;
    result: unknown;
  }): Promise<unknown | undefined> {
    if (
      typeof result === 'object' &&
      result !== null &&
      Object.hasOwn(result, 'error')
    ) {
      this.extractedPayloads.push(result);
      return result;
    }
    return undefined;
  }
}

describe('ReflectAndRetryToolPlugin extended behavior', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('exports PerToolFailuresCounter and supports ScopedFailureTracker clearScope', async () => {
    expect(PublicReflectAndRetryToolPlugin).toBe(ReflectAndRetryToolPlugin);
    const counter: PerToolFailuresCounter = new Map([['sampleTool', 2]]);
    expect(counter.get('sampleTool')).toBe(2);

    const tracker = new ScopedFailureTracker();
    await tracker.increment('inv-scope-1', 'toolOne');
    await tracker.increment('inv-scope-1', 'toolTwo');
    expect(await tracker.getCount('inv-scope-1', 'toolOne')).toBe(1);
    expect(await tracker.getCount('inv-scope-1', 'toolTwo')).toBe(1);

    await tracker.clearScope('inv-scope-1');
    expect(await tracker.getCount('inv-scope-1', 'toolOne')).toBe(0);
    expect(await tracker.getCount('inv-scope-1', 'toolTwo')).toBe(0);
  });

  it.each([-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY])(
    'rejects invalid maxRetries value %s with RangeError',
    (invalidRetries) => {
      expect(
        () => new ReflectAndRetryToolPlugin({maxRetries: invalidRetries}),
      ).toThrow(RangeError);
      expect(
        () => new ReflectAndRetryToolPlugin({maxRetries: invalidRetries}),
      ).toThrow('maxRetries must be a non-negative integer.');
    },
  );

  it('handles null and undefined results gracefully in afterToolCallback', async () => {
    const plugin = new ReflectAndRetryToolPlugin();
    const tool = createSimpleTool();
    const {toolContext} = createRealContext({invocationId: 'inv-null-result'});

    expect(
      await plugin.afterToolCallback({
        tool,
        toolArgs: {query: 'test'},
        toolContext,
        result: null,
      }),
    ).toBeUndefined();

    expect(
      await plugin.afterToolCallback({
        tool,
        toolArgs: {query: 'test'},
        toolContext,
        result: undefined,
      }),
    ).toBeUndefined();
  });

  it('renders empty toolArgs as {} in reflection guidance', async () => {
    const plugin = new ReflectAndRetryToolPlugin();
    const tool = createSimpleTool();
    const {toolContext} = createRealContext({invocationId: 'inv-empty-args'});

    const response = await plugin.onToolErrorCallback({
      tool,
      toolArgs: {},
      toolContext,
      error: new Error('Missing arguments'),
    });

    expect(response?.['reflection_guidance']).toContain('{}');
  });

  it('returns undefined from default extractErrorFromResult', async () => {
    const plugin = new ReflectAndRetryToolPlugin();
    const tool = createSimpleTool();
    const {toolContext} = createRealContext({invocationId: 'inv-extract'});

    const extracted = await plugin.extractErrorFromResult({
      tool,
      toolArgs: {value: 1},
      toolContext,
      result: {status: 'success', data: 'ok'},
    });

    expect(extracted).toBeUndefined();
  });

  it('tracks mixed extracted errors and thrown exceptions and resets on success', async () => {
    class FailedFlagPlugin extends ReflectAndRetryToolPlugin {
      override async extractErrorFromResult({
        result,
      }: {
        tool: BaseTool;
        toolArgs: Record<string, unknown>;
        toolContext: Context;
        result: unknown;
      }): Promise<unknown | undefined> {
        if (
          typeof result === 'object' &&
          result !== null &&
          'failed' in result &&
          result.failed === true
        ) {
          return result;
        }
        return undefined;
      }
    }

    const plugin = new FailedFlagPlugin({maxRetries: 3});
    const tool = createSimpleTool();
    const {toolContext} = createRealContext({invocationId: 'inv-mixed-state'});

    const first = await plugin.afterToolCallback({
      tool,
      toolArgs: {step: 1},
      toolContext,
      result: {failed: true, reason: 'Network timeout'},
    });
    expect(first?.['retry_count']).toBe(1);

    const second = await plugin.onToolErrorCallback({
      tool,
      toolArgs: {step: 2},
      toolContext,
      error: new Error('Invalid parameter'),
    });
    expect(second?.['retry_count']).toBe(2);

    const ok = await plugin.afterToolCallback({
      tool,
      toolArgs: {step: 3},
      toolContext,
      result: {result: 'success'},
    });
    expect(ok).toBeUndefined();

    const fresh = await plugin.afterToolCallback({
      tool,
      toolArgs: {step: 4},
      toolContext,
      result: {failed: true, reason: 'Network timeout'},
    });
    expect(fresh?.['retry_count']).toBe(1);
  });

  it('serializes plain-object extracted errors cleanly without [object Object]', async () => {
    const plainError = {status: 'error', error: 'Custom error payload'};
    const plugin = new ErrorRecordRetryPlugin({maxRetries: 1});
    const tool = createSimpleTool();
    const {toolContext} = createRealContext({invocationId: 'inv-plain-obj'});

    const first = await plugin.afterToolCallback({
      tool,
      toolArgs: {query: 'x'},
      toolContext,
      result: plainError,
    });
    expect(first?.['error_type']).toBe('ToolError');
    expect(first?.['error_details']).toContain('Custom error payload');
    expect(first?.['error_details']).not.toContain('[object Object]');
    expect(first?.['reflection_guidance']).toContain('Custom error payload');
    expect(first?.['reflection_guidance']).not.toContain('[object Object]');

    // Exceeding retries wraps the plain object with its serialized text and cause.
    let thrownError: unknown;
    try {
      await plugin.afterToolCallback({
        tool,
        toolArgs: {query: 'x'},
        toolContext,
        result: plainError,
      });
    } catch (err: unknown) {
      thrownError = err;
    }
    expect(thrownError).toBeInstanceOf(Error);
    if (thrownError instanceof Error) {
      expect(thrownError.message).toContain('Custom error payload');
      expect(thrownError.message).not.toContain('[object Object]');
      expect(thrownError.cause).toBe(plainError);
    }

    // maxRetries: 0 also wraps plain objects cleanly.
    const zeroRetryPlugin = new ErrorRecordRetryPlugin({maxRetries: 0});
    await expect(
      zeroRetryPlugin.afterToolCallback({
        tool,
        toolArgs: {query: 'x'},
        toolContext,
        result: plainError,
      }),
    ).rejects.toThrow('Custom error payload');
  });

  it('falls back safely when formatting circular, null-prototype, BigInt, or throwing-getter toolArgs and errors', async () => {
    const circularArgs: Record<string, unknown> = {name: 'cycle'};
    circularArgs['cycle'] = circularArgs;

    const circularError: Record<string, unknown> = {error: 'cyclic'};
    circularError['cycle'] = circularError;

    const plugin = new ErrorRecordRetryPlugin({
      maxRetries: 5,
      throwExceptionIfRetryExceeded: false,
    });
    const tool = createSimpleTool();
    const {toolContext} = createRealContext({invocationId: 'inv-circular'});

    const response = await plugin.afterToolCallback({
      tool,
      toolArgs: circularArgs,
      toolContext,
      result: circularError,
    });

    expect(response?.['response_type']).toBe(REFLECT_AND_RETRY_RESPONSE_TYPE);
    expect(response?.['error_details']).toBe('[unserializable]');
    expect(response?.['reflection_guidance']).toContain('[unserializable]');

    // Null-prototype cyclic object and null-prototype BigInt args must not throw
    // TypeError ("Cannot convert object to primitive value").
    const nullProtoError: Record<string, unknown> = Object.create(null);
    nullProtoError['error'] = 'null-proto';
    nullProtoError['cycle'] = nullProtoError;

    const nullProtoArgs: Record<string, unknown> = Object.create(null);
    nullProtoArgs['id'] = BigInt(1);

    const nullProtoResp = await plugin.afterToolCallback({
      tool,
      toolArgs: nullProtoArgs,
      toolContext,
      result: nullProtoError,
    });
    expect(nullProtoResp?.['error_details']).toBe('[unserializable]');
    expect(nullProtoResp?.['reflection_guidance']).toContain(
      '[unserializable]',
    );

    // Object with throwing message getter and toString must fall back cleanly.
    const throwingError: Record<string, unknown> = {
      error: 'bad-getters',
      get message() {
        throw new Error('message getter failed');
      },
      toString() {
        throw new Error('toString failed');
      },
    };
    const throwingArgs: Record<string, unknown> = {
      message: 'hello',
      id: BigInt(1),
    };
    const throwingResp = await plugin.afterToolCallback({
      tool,
      toolArgs: throwingArgs,
      toolContext,
      result: throwingError,
    });
    expect(throwingResp?.['error_details']).toBe('[unserializable]');
    expect(throwingResp?.['reflection_guidance']).toContain(
      '**Tool Arguments Used:**\n```json\n[unserializable]\n```',
    );
    expect(throwingResp?.['reflection_guidance']).not.toContain(
      '**Tool Arguments Used:**\n```json\nhello\n```',
    );
  });

  it('does not reset the retry count when afterToolCallback receives a reflection response', async () => {
    const plugin = new ReflectAndRetryToolPlugin({maxRetries: 3});
    const tool = createSimpleTool();
    const {toolContext} = createRealContext({invocationId: 'inv-no-reset'});

    const first = await plugin.onToolErrorCallback({
      tool,
      toolArgs: {a: 1},
      toolContext,
      error: new Error('First failure'),
    });
    expect(first?.['retry_count']).toBe(1);

    const passthrough = await plugin.afterToolCallback({
      tool,
      toolArgs: {a: 1},
      toolContext,
      result: first,
    });
    expect(passthrough).toBeUndefined();

    const second = await plugin.onToolErrorCallback({
      tool,
      toolArgs: {a: 1},
      toolContext,
      error: new Error('Second failure'),
    });
    expect(second?.['retry_count']).toBe(2);
  });

  it('ignores confirmation and credential pause placeholders in afterToolCallback without resetting counts', async () => {
    const plugin = new ErrorRecordRetryPlugin({maxRetries: 3});
    const tool = createSimpleTool();

    const confirmSetup = createRealContext({
      invocationId: 'inv-pause-confirm',
      functionCallId: 'fc-confirm-1',
    });
    await plugin.onToolErrorCallback({
      tool,
      toolArgs: {},
      toolContext: confirmSetup.toolContext,
      error: new Error('Prior failure'),
    });
    confirmSetup.toolContext.requestConfirmation({hint: 'Approve action'});

    const confirmPlaceholder = await plugin.afterToolCallback({
      tool,
      toolArgs: {},
      toolContext: confirmSetup.toolContext,
      result: {error: 'This tool call requires confirmation.'},
    });
    expect(confirmPlaceholder).toBeUndefined();
    expect(plugin.extractedPayloads).toHaveLength(0);

    const nextConfirmError = await plugin.onToolErrorCallback({
      tool,
      toolArgs: {},
      toolContext: confirmSetup.toolContext,
      error: new Error('Still failing'),
    });
    expect(nextConfirmError?.['retry_count']).toBe(2);

    const authSetup = createRealContext({
      invocationId: 'inv-pause-auth',
      functionCallId: 'fc-auth-1',
    });
    await plugin.onToolErrorCallback({
      tool,
      toolArgs: {},
      toolContext: authSetup.toolContext,
      error: new Error('Prior auth failure'),
    });
    authSetup.toolContext.requestCredential({
      authScheme: {
        type: AuthSchemeType.API_KEY,
        in: 'header',
        name: 'X-Api-Key',
      },
      rawAuthCredential: {
        authType: AuthCredentialTypes.API_KEY,
        apiKey: 'placeholder',
      },
      credentialKey: 'apiKeyCred',
    });

    const authPlaceholder = await plugin.afterToolCallback({
      tool,
      toolArgs: {},
      toolContext: authSetup.toolContext,
      result: {error: 'Credentials required.'},
    });
    expect(authPlaceholder).toBeUndefined();
    expect(plugin.extractedPayloads).toHaveLength(0);

    const nextAuthError = await plugin.onToolErrorCallback({
      tool,
      toolArgs: {},
      toolContext: authSetup.toolContext,
      error: new Error('Still failing after auth'),
    });
    expect(nextAuthError?.['retry_count']).toBe(2);
  });

  it('ignores invocation cancellations across onToolErrorCallback and afterToolCallback without incrementing, resetting, or throwing', async () => {
    const controller = new AbortController();
    const abortError = new Error('Operation aborted');
    abortError.name = 'AbortError';
    controller.abort(abortError);

    const tool = createSimpleTool();
    const {toolContext} = createRealContext({
      invocationId: 'inv-cancelled',
      abortSignal: controller.signal,
    });

    const zeroRetryPlugin = new ReflectAndRetryToolPlugin({
      maxRetries: 0,
      throwExceptionIfRetryExceeded: true,
    });
    expect(
      await zeroRetryPlugin.onToolErrorCallback({
        tool,
        toolArgs: {},
        toolContext,
        error: abortError,
      }),
    ).toBeUndefined();

    // Error-extracting subclass with maxRetries: 0 must also ignore the
    // follow-up afterToolCallback({result: {error: e.message}}) that functions.ts
    // runs after onToolErrorCallback returns undefined.
    const zeroErrorExtractor = new ErrorRecordRetryPlugin({
      maxRetries: 0,
      throwExceptionIfRetryExceeded: true,
    });
    expect(
      await zeroErrorExtractor.onToolErrorCallback({
        tool,
        toolArgs: {},
        toolContext,
        error: abortError,
      }),
    ).toBeUndefined();
    expect(
      await zeroErrorExtractor.afterToolCallback({
        tool,
        toolArgs: {},
        toolContext,
        result: {error: abortError.message},
      }),
    ).toBeUndefined();
    expect(zeroErrorExtractor.extractedPayloads).toHaveLength(0);

    // Also verify count is not incremented or reset across onToolErrorCallback
    // -> afterToolCallback under GLOBAL scope.
    const globalRetryPlugin = new ReflectAndRetryToolPlugin({
      maxRetries: 3,
      trackingScope: TrackingScope.GLOBAL,
    });
    const unabortedContext = createRealContext({
      invocationId: 'inv-cancelled-unaborted',
    }).toolContext;
    const priorFailure = await globalRetryPlugin.onToolErrorCallback({
      tool,
      toolArgs: {},
      toolContext: unabortedContext,
      error: new Error('Prior failure'),
    });
    expect(priorFailure?.['retry_count']).toBe(1);

    expect(
      await globalRetryPlugin.onToolErrorCallback({
        tool,
        toolArgs: {},
        toolContext,
        error: abortError,
      }),
    ).toBeUndefined();
    expect(
      await globalRetryPlugin.afterToolCallback({
        tool,
        toolArgs: {},
        toolContext,
        result: {error: abortError.message},
      }),
    ).toBeUndefined();

    const nextFailure = await globalRetryPlugin.onToolErrorCallback({
      tool,
      toolArgs: {},
      toolContext: unabortedContext,
      error: new Error('Next failure'),
    });
    expect(nextFailure?.['retry_count']).toBe(2);
  });

  describe('custom reflectionGuidance and retryExceededGuidance', () => {
    it('replaces guidance with string options and preserves empty string without fallback', async () => {
      const plugin = new ReflectAndRetryToolPlugin({
        maxRetries: 1,
        throwExceptionIfRetryExceeded: false,
        reflectionGuidance: 'Custom retry guidance.',
        retryExceededGuidance: 'Custom exceeded guidance.',
      });
      const tool = createSimpleTool();
      const {toolContext} = createRealContext({invocationId: 'inv-str-guide'});
      const error = new Error('Timed out');

      const first = await plugin.onToolErrorCallback({
        tool,
        toolArgs: {id: 1},
        toolContext,
        error,
      });
      const exceeded = await plugin.onToolErrorCallback({
        tool,
        toolArgs: {id: 1},
        toolContext,
        error,
      });

      expect(first).toEqual({
        response_type: REFLECT_AND_RETRY_RESPONSE_TYPE,
        error_type: 'Error',
        error_details: 'Timed out',
        retry_count: 1,
        reflection_guidance: 'Custom retry guidance.',
      });
      expect(exceeded).toEqual({
        response_type: REFLECT_AND_RETRY_RESPONSE_TYPE,
        error_type: 'Error',
        error_details: 'Timed out',
        retry_count: 1,
        reflection_guidance: 'Custom exceeded guidance.',
      });

      const emptyPlugin = new ReflectAndRetryToolPlugin({
        maxRetries: 1,
        throwExceptionIfRetryExceeded: false,
        reflectionGuidance: '',
        retryExceededGuidance: '',
      });
      const emptyCtx = createRealContext({
        invocationId: 'inv-empty-guide',
      }).toolContext;
      const emptyFirst = await emptyPlugin.onToolErrorCallback({
        tool,
        toolArgs: {},
        toolContext: emptyCtx,
        error,
      });
      const emptyExceeded = await emptyPlugin.onToolErrorCallback({
        tool,
        toolArgs: {},
        toolContext: emptyCtx,
        error,
      });
      expect(emptyFirst?.['reflection_guidance']).toBe('');
      expect(emptyExceeded?.['reflection_guidance']).toBe('');
    });

    it('passes complete ToolReflectionContext to sync and async providers and supports extending defaultGuidance', async () => {
      const captured: ToolReflectionContext[] = [];
      const syncProvider: ToolReflectionGuidanceProvider = (ctx) => {
        captured.push(ctx);
        return `${ctx.defaultGuidance}\nNever retry 404s.`;
      };
      const asyncExceeded: ToolReflectionGuidanceProvider = async (ctx) => {
        captured.push(ctx);
        return `Async exceeded ${ctx.toolName} ${ctx.retryCount}/${ctx.maxRetries}`;
      };

      const plugin = new ReflectAndRetryToolPlugin({
        maxRetries: 1,
        throwExceptionIfRetryExceeded: false,
        reflectionGuidance: syncProvider,
        retryExceededGuidance: asyncExceeded,
      });
      const defaultPlugin = new ReflectAndRetryToolPlugin({
        maxRetries: 1,
        throwExceptionIfRetryExceeded: false,
      });
      const tool = createSimpleTool('lookupTool');
      const {toolContext} = createRealContext({invocationId: 'inv-ctx-guide'});
      const defaultCtx = createRealContext({
        invocationId: 'inv-ctx-default',
      }).toolContext;
      const error = new Error('Not found');
      const toolArgs = {itemId: 'item-1'};

      const first = await plugin.onToolErrorCallback({
        tool,
        toolArgs,
        toolContext,
        error,
      });
      const defaultFirst = await defaultPlugin.onToolErrorCallback({
        tool,
        toolArgs,
        toolContext: defaultCtx,
        error,
      });
      const exceeded = await plugin.onToolErrorCallback({
        tool,
        toolArgs,
        toolContext,
        error,
      });

      expect(captured).toHaveLength(2);
      expect(captured[0]).toMatchObject({
        toolName: 'lookupTool',
        toolArgs,
        error,
        errorDetails: 'Error: Not found',
        retryCount: 1,
        maxRetries: 1,
        toolContext,
      });
      expect(captured[0]?.defaultGuidance).toBe(
        defaultFirst?.['reflection_guidance'],
      );
      expect(first?.['reflection_guidance']).toBe(
        `${defaultFirst?.['reflection_guidance']}\nNever retry 404s.`,
      );
      expect(exceeded?.['reflection_guidance']).toBe(
        'Async exceeded lookupTool 1/1',
      );
    });

    it('throws TypeError for invalid guidance options and non-string provider returns', async () => {
      expect(() =>
        Reflect.construct(ReflectAndRetryToolPlugin, [
          {reflectionGuidance: ['line']},
        ]),
      ).toThrow(
        new TypeError('Guidance must be a string or a function, got Array.'),
      );

      expect(() =>
        Reflect.construct(ReflectAndRetryToolPlugin, [
          {retryExceededGuidance: 1},
        ]),
      ).toThrow(
        new TypeError('Guidance must be a string or a function, got number.'),
      );

      expect(() =>
        Reflect.construct(ReflectAndRetryToolPlugin, [
          {reflectionGuidance: null},
        ]),
      ).toThrow(
        new TypeError('Guidance must be a string or a function, got null.'),
      );

      const badProviderPlugin: ReflectAndRetryToolPlugin = Reflect.construct(
        ReflectAndRetryToolPlugin,
        [{maxRetries: 1, reflectionGuidance: () => null}],
      );
      const {toolContext} = createRealContext({invocationId: 'inv-bad-ret'});
      await expect(
        badProviderPlugin.onToolErrorCallback({
          tool: createSimpleTool(),
          toolArgs: {},
          toolContext,
          error: new Error('boom'),
        }),
      ).rejects.toThrow(new TypeError('Guidance must be a string, got null.'));
    });

    it('does not call retryExceededGuidance when throwExceptionIfRetryExceeded is true', async () => {
      const exceededProvider = vi.fn(() => 'unused');
      const plugin = new ReflectAndRetryToolPlugin({
        maxRetries: 1,
        throwExceptionIfRetryExceeded: true,
        retryExceededGuidance: exceededProvider,
      });
      const tool = createSimpleTool();
      const {toolContext} = createRealContext({invocationId: 'inv-rethrow'});
      const error = new Error('boom');

      await plugin.onToolErrorCallback({
        tool,
        toolArgs: {},
        toolContext,
        error,
      });

      await expect(
        plugin.onToolErrorCallback({
          tool,
          toolArgs: {},
          toolContext,
          error,
        }),
      ).rejects.toBe(error);
      expect(exceededProvider).not.toHaveBeenCalled();
    });

    it('lets subclasses call getToolRetryExceedMsg with three arguments', async () => {
      class ShortCircuitPlugin extends ReflectAndRetryToolPlugin {
        protected override async handleToolError(
          tool: BaseTool,
          toolArgs: Record<string, unknown>,
          _toolContext: Context,
          error: unknown,
        ): Promise<Record<string, unknown> | undefined> {
          return this.getToolRetryExceedMsg(tool, toolArgs, error);
        }
      }

      const plugin = new ShortCircuitPlugin();
      const {toolContext} = createRealContext({invocationId: 'inv-subclass'});
      const response = await plugin.onToolErrorCallback({
        tool: createSimpleTool('shortTool'),
        toolArgs: {},
        toolContext,
        error: new Error('boom'),
      });

      expect(response?.['retry_count']).toBe(3);
      expect(response?.['reflection_guidance']).toContain('Error: boom');
      expect(response?.['reflection_guidance']).toContain(
        'Do not attempt to use the `shortTool` tool again',
      );
    });
  });

  describe('invocation-scope cleanup', () => {
    it('drops invocation-scoped counts on completion, retry exhaustion, run failure, and abort while keeping global and custom user scopes', async () => {
      async function runFlakyOnce(options: {
        plugin: ReflectAndRetryToolPlugin;
        toolCallTurns: number;
      }): Promise<{invocationId: string; tool: FunctionTool}> {
        const flakyTool = new FunctionTool({
          name: 'flakyTool',
          description: 'Always fails.',
          execute: () => {
            throw new Error('tool failed');
          },
        });
        const responses: LlmResponse[] = [];
        for (let i = 0; i < options.toolCallTurns; i += 1) {
          responses.push({
            content: {
              role: 'model',
              parts: [{functionCall: {name: 'flakyTool', args: {}}}],
            },
          });
        }
        responses.push({content: {role: 'model', parts: [{text: 'done'}]}});
        const agent = new LlmAgent({
          name: 'rootAgent',
          model: new ScriptedLlm(responses),
          tools: [flakyTool],
        });
        const runner = new InMemoryRunner({
          appName: 'cleanup-app',
          agent,
          plugins: [options.plugin],
        });
        const session = await runner.sessionService.createSession({
          appName: 'cleanup-app',
          userId: 'user-1',
        });
        const events = await collectEvents(
          runner.runAsync({
            userId: 'user-1',
            sessionId: session.id,
            newMessage: {role: 'user', parts: [{text: 'go'}]},
          }),
        );
        return {invocationId: events[0]?.invocationId ?? '', tool: flakyTool};
      }

      // Normal completion after a failed tool call (without a subsequent
      // succeeding call that would reset the counter) drops invocation scope in
      // afterRunCallback.
      const normalPlugin = new ReflectAndRetryToolPlugin({maxRetries: 2});
      const normalRun = await runFlakyOnce({
        plugin: normalPlugin,
        toolCallTurns: 1,
      });
      const probeAfterNormal = await normalPlugin.onToolErrorCallback({
        tool: normalRun.tool,
        toolArgs: {},
        toolContext: createRealContext({
          invocationId: normalRun.invocationId,
        }).toolContext,
        error: new Error('probe'),
      });
      expect(probeAfterNormal?.['retry_count']).toBe(1);

      // Retry exhaustion with throwExceptionIfRetryExceeded: false drops invocation scope.
      const exhaustedPlugin = new ReflectAndRetryToolPlugin({
        maxRetries: 1,
        throwExceptionIfRetryExceeded: false,
      });
      const exhaustedRun = await runFlakyOnce({
        plugin: exhaustedPlugin,
        toolCallTurns: 2,
      });
      const probeAfterExhausted = await exhaustedPlugin.onToolErrorCallback({
        tool: exhaustedRun.tool,
        toolArgs: {},
        toolContext: createRealContext({
          invocationId: exhaustedRun.invocationId,
        }).toolContext,
        error: new Error('probe'),
      });
      expect(probeAfterExhausted?.['reflection_guidance']).toContain(
        'retry attempt **1 of 1**',
      );

      // Run failure via retry exhaustion drops invocation scope.
      const failingPlugin = new ReflectAndRetryToolPlugin({maxRetries: 1});
      let failedInvId = '';
      const observerTool = new FunctionTool({
        name: 'failingTool',
        description: 'Always fails.',
        execute: (_args, ctx) => {
          failedInvId = ctx?.invocationId ?? '';
          throw new Error('tool failed');
        },
      });
      const failingRunner = new InMemoryRunner({
        appName: 'fail-app',
        agent: new LlmAgent({
          name: 'rootAgent',
          model: new ScriptedLlm([
            {
              content: {
                role: 'model',
                parts: [{functionCall: {name: 'failingTool', args: {}}}],
              },
            },
            {
              content: {
                role: 'model',
                parts: [{functionCall: {name: 'failingTool', args: {}}}],
              },
            },
          ]),
          tools: [observerTool],
        }),
        plugins: [failingPlugin],
      });
      const failSession = await failingRunner.sessionService.createSession({
        appName: 'fail-app',
        userId: 'user-1',
      });
      const failEvents = await collectEvents(
        failingRunner.runAsync({
          userId: 'user-1',
          sessionId: failSession.id,
          newMessage: {role: 'user', parts: [{text: 'go'}]},
        }),
      );
      const lastFailEvent = failEvents[failEvents.length - 1];
      expect(lastFailEvent?.errorCode).toBe('UNKNOWN_ERROR');
      expect(lastFailEvent?.errorMessage).toContain('tool failed');
      expect(failedInvId.length).toBeGreaterThan(0);
      const probeAfterFailure = await failingPlugin.onToolErrorCallback({
        tool: observerTool,
        toolArgs: {},
        toolContext: createRealContext({invocationId: failedInvId}).toolContext,
        error: new Error('probe'),
      });
      expect(probeAfterFailure?.['retry_count']).toBe(1);

      // Aborted run drops invocation scope accumulated before cancellation.
      const abortPlugin = new ReflectAndRetryToolPlugin({maxRetries: 2});
      const abortController = new AbortController();
      let abortedInvId = '';
      let abortCalls = 0;
      const abortingTool = new FunctionTool({
        name: 'abortingTool',
        description: 'Fails first, then aborts on second call.',
        execute: (_args, ctx) => {
          abortedInvId = ctx?.invocationId ?? '';
          abortCalls += 1;
          if (abortCalls === 1) {
            throw new Error('transient error');
          }
          const abortErr = new Error('Run aborted');
          abortErr.name = 'AbortError';
          abortController.abort(abortErr);
          throw abortErr;
        },
      });
      const abortRunner = new InMemoryRunner({
        appName: 'abort-cleanup-app',
        agent: new LlmAgent({
          name: 'rootAgent',
          model: new ScriptedLlm([
            {
              content: {
                role: 'model',
                parts: [{functionCall: {name: 'abortingTool', args: {}}}],
              },
            },
            {
              content: {
                role: 'model',
                parts: [{functionCall: {name: 'abortingTool', args: {}}}],
              },
            },
            {content: {role: 'model', parts: [{text: 'unreachable'}]}},
          ]),
          tools: [abortingTool],
        }),
        plugins: [abortPlugin],
      });
      const abortSession = await abortRunner.sessionService.createSession({
        appName: 'abort-cleanup-app',
        userId: 'user-1',
      });
      await collectEvents(
        abortRunner.runAsync({
          userId: 'user-1',
          sessionId: abortSession.id,
          newMessage: {role: 'user', parts: [{text: 'go'}]},
          abortSignal: abortController.signal,
        }),
      );
      expect(abortCalls).toBe(2);
      expect(abortedInvId.length).toBeGreaterThan(0);
      const probeAfterAbort = await abortPlugin.onToolErrorCallback({
        tool: abortingTool,
        toolArgs: {},
        toolContext: createRealContext({invocationId: abortedInvId})
          .toolContext,
        error: new Error('probe'),
      });
      expect(probeAfterAbort?.['retry_count']).toBe(1);

      // Run rejection via onRunErrorCallback drops invocation scope.
      const onErrorPlugin = new ReflectAndRetryToolPlugin({maxRetries: 2});
      const errCtx = createRealContext({
        invocationId: 'inv-run-error',
        events: [
          createEvent({
            invocationId: 'inv-run-error',
            author: 'rootAgent',
            longRunningToolIds: ['call-open'],
            content: {
              role: 'model',
              parts: [
                {functionCall: {id: 'call-open', name: 'waitTool', args: {}}},
              ],
            },
          }),
        ],
      });
      await onErrorPlugin.onToolErrorCallback({
        tool: observerTool,
        toolArgs: {},
        toolContext: errCtx.toolContext,
        error: new Error('before run failure'),
      });
      await onErrorPlugin.onRunErrorCallback({
        invocationContext: errCtx.invocationContext,
        error: new Error('fatal run error'),
      });
      const probeAfterRunError = await onErrorPlugin.onToolErrorCallback({
        tool: observerTool,
        toolArgs: {},
        toolContext: errCtx.toolContext,
        error: new Error('after run error'),
      });
      expect(probeAfterRunError?.['retry_count']).toBe(1);

      // GLOBAL scope survives run completion.
      const globalPlugin = new ReflectAndRetryToolPlugin({
        maxRetries: 5,
        throwExceptionIfRetryExceeded: false,
        trackingScope: TrackingScope.GLOBAL,
      });
      const globalRun = await runFlakyOnce({
        plugin: globalPlugin,
        toolCallTurns: 2,
      });
      const probeGlobal = await globalPlugin.onToolErrorCallback({
        tool: globalRun.tool,
        toolArgs: {},
        toolContext: createRealContext({invocationId: 'inv-other'}).toolContext,
        error: new Error('probe'),
      });
      expect(probeGlobal?.['retry_count']).toBe(3);

      // Custom invocation-embedded scope key is dropped on completion.
      class UserInvocationScopedPlugin extends ReflectAndRetryToolPlugin {
        protected override getScopeKey(toolContext: Context): string {
          return `${toolContext.invocationContext.userId}:${toolContext.invocationId}`;
        }
      }
      const userInvPlugin = new UserInvocationScopedPlugin({
        maxRetries: 1,
        throwExceptionIfRetryExceeded: false,
      });
      const userInvRun = await runFlakyOnce({
        plugin: userInvPlugin,
        toolCallTurns: 2,
      });
      const probeUserInv = await userInvPlugin.onToolErrorCallback({
        tool: userInvRun.tool,
        toolArgs: {},
        toolContext: createRealContext({
          invocationId: userInvRun.invocationId,
          userId: 'user-1',
        }).toolContext,
        error: new Error('probe'),
      });
      expect(probeUserInv?.['reflection_guidance']).toContain(
        'retry attempt **1 of 1**',
      );

      // Custom per-user scope key without invocationId survives run completion.
      class UserScopedPlugin extends ReflectAndRetryToolPlugin {
        protected override getScopeKey(toolContext: Context): string {
          return `user:${toolContext.invocationContext.userId}`;
        }
      }
      const userOnlyPlugin = new UserScopedPlugin({
        maxRetries: 5,
        throwExceptionIfRetryExceeded: false,
      });
      const userOnlyRun = await runFlakyOnce({
        plugin: userOnlyPlugin,
        toolCallTurns: 2,
      });
      const probeUserOnly = await userOnlyPlugin.onToolErrorCallback({
        tool: userOnlyRun.tool,
        toolArgs: {},
        toolContext: createRealContext({
          invocationId: 'inv-later',
          userId: 'user-1',
        }).toolContext,
        error: new Error('probe'),
      });
      expect(probeUserOnly?.['retry_count']).toBe(3);
    });

    it('linearizes afterRunCallback cleanup behind a queued increment on the same invocation scope', async () => {
      const plugin = new ReflectAndRetryToolPlugin({
        maxRetries: 3,
        throwExceptionIfRetryExceeded: false,
      });
      const tool = createSimpleTool('queuedTool');
      const {toolContext, invocationContext} = createRealContext({
        invocationId: 'inv-queued-cleanup',
      });

      const errorPromise = plugin.onToolErrorCallback({
        tool,
        toolArgs: {},
        toolContext,
        error: new Error('queued failure'),
      });
      const cleanupPromise = plugin.afterRunCallback({invocationContext});
      await Promise.all([errorPromise, cleanupPromise]);

      const nextFailure = await plugin.onToolErrorCallback({
        tool,
        toolArgs: {},
        toolContext,
        error: new Error('after cleanup'),
      });
      expect(nextFailure?.['retry_count']).toBe(1);
    });

    it('logs and swallows subclass getScopeKey errors during run cleanup without breaking runs or sibling plugins', async () => {
      const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => {});

      class ToolCallIdScopedPlugin extends ReflectAndRetryToolPlugin {
        protected override getScopeKey(toolContext: Context): string {
          if (!toolContext.functionCallId) {
            throw new TypeError('functionCallId is required for scope key');
          }
          return `${toolContext.invocationId}:${toolContext.functionCallId}`;
        }
      }

      let siblingAfterRunCalls = 0;
      class SiblingObserverPlugin extends BasePlugin {
        constructor() {
          super('siblingObserver');
        }

        override async afterRunCallback(): Promise<void> {
          siblingAfterRunCalls += 1;
        }
      }

      const plugin = new ToolCallIdScopedPlugin();
      const llm = new ScriptedLlm([
        {content: {role: 'model', parts: [{text: 'completed cleanly'}]}},
      ]);
      const runner = new InMemoryRunner({
        appName: 'best-effort-cleanup-app',
        agent: new LlmAgent({name: 'rootAgent', model: llm}),
        plugins: [plugin, new SiblingObserverPlugin()],
      });
      const session = await runner.sessionService.createSession({
        appName: 'best-effort-cleanup-app',
        userId: 'user-1',
      });

      const events = await collectEvents(
        runner.runAsync({
          userId: 'user-1',
          sessionId: session.id,
          newMessage: {role: 'user', parts: [{text: 'hello'}]},
        }),
      );

      expect(events.at(-1)?.content?.parts?.[0]?.text).toBe(
        'completed cleanly',
      );
      expect(siblingAfterRunCalls).toBe(1);
      expect(warnSpy).toHaveBeenCalledWith(
        expect.stringContaining('functionCallId is required for scope key'),
      );

      warnSpy.mockClear();
      const {invocationContext} = createRealContext({
        invocationId: 'inv-cleanup-error',
      });
      await expect(
        plugin.onRunErrorCallback({
          invocationContext,
          error: new Error('run failed'),
        }),
      ).resolves.toBeUndefined();
      expect(warnSpy).toHaveBeenCalledWith(
        expect.stringContaining('functionCallId is required for scope key'),
      );
    });

    it('clears invocation scopes across pause-then-answer flows, parallel branches, and synchronously completed NodeTool runs', async () => {
      async function runPauseThenAnswerScenario(options: {
        isResumable: boolean;
      }): Promise<void> {
        const plugin = new ReflectAndRetryToolPlugin({maxRetries: 1});
        let failingCalls = 0;
        const failingTool = new FunctionTool({
          name: 'failingTool',
          description: 'Always fails.',
          execute: () => {
            failingCalls += 1;
            throw new Error('tool failed');
          },
        });
        const waitForApproval = new LongRunningFunctionTool({
          name: 'waitForApproval',
          description: 'Pauses waiting for approval.',
          execute: () => undefined,
        });
        const llm = new ScriptedLlm([
          {
            content: {
              role: 'model',
              parts: [{functionCall: {name: 'failingTool', args: {}}}],
            },
          },
          {
            content: {
              role: 'model',
              parts: [{functionCall: {name: 'waitForApproval', args: {}}}],
            },
          },
          {
            content: {
              role: 'model',
              parts: [{functionCall: {name: 'failingTool', args: {}}}],
            },
          },
          {content: {role: 'model', parts: [{text: 'all done'}]}},
        ]);
        const agent = new LlmAgent({
          name: 'rootAgent',
          model: llm,
          tools: [failingTool, waitForApproval],
        });
        const app = new App({
          name: 'pause-answer-app',
          rootAgent: agent,
          plugins: [plugin],
          resumabilityConfig: options.isResumable
            ? createResumabilityConfig({isResumable: true})
            : undefined,
        });
        const runner = new InMemoryRunner({app});
        const session = await runner.sessionService.createSession({
          appName: 'pause-answer-app',
          userId: 'user-1',
        });

        const turn1Events = await collectEvents(
          runner.runAsync({
            userId: 'user-1',
            sessionId: session.id,
            newMessage: {role: 'user', parts: [{text: 'go'}]},
          }),
        );
        expect(failingCalls).toBe(1);
        const turn1InvId = turn1Events[0]?.invocationId ?? '';
        expect(turn1InvId.length).toBeGreaterThan(0);

        const waitCall = turn1Events
          .flatMap((event) => getFunctionCalls(event))
          .find((fc) => fc.name === 'waitForApproval');
        expect(waitCall?.id).toBeDefined();

        // Answer the paused interrupt in a follow-up runAsync turn.
        const turn2Events = await collectEvents(
          runner.runAsync({
            userId: 'user-1',
            sessionId: session.id,
            newMessage: {
              role: 'user',
              parts: [
                {
                  functionResponse: {
                    id: waitCall?.id,
                    name: 'waitForApproval',
                    response: {approved: true},
                  },
                },
              ],
            },
          }),
        );
        expect(failingCalls).toBe(2);
        const turn2InvId = turn2Events[0]?.invocationId ?? '';
        expect(turn2InvId).toBe(turn1InvId);
        // Turn 2 inherits Turn 1's failure count and exhausts maxRetries: 1.
        const turn2ErrorEvent = turn2Events.find(
          (event) => event.errorCode !== undefined,
        );
        expect(turn2ErrorEvent?.errorCode).toBe('UNKNOWN_ERROR');
        expect(turn2ErrorEvent?.errorMessage).toContain('tool failed');
        expect(
          turn2Events.some(
            (event) => event.content?.parts?.[0]?.text === 'all done',
          ),
        ).toBe(false);

        // The shared invocation scope clears once the resumed invocation ends.
        const probeAfterCompletion = await plugin.onToolErrorCallback({
          tool: failingTool,
          toolArgs: {},
          toolContext: createRealContext({invocationId: turn2InvId})
            .toolContext,
          error: new Error('probe-after-completion'),
        });
        expect(probeAfterCompletion?.['retry_count']).toBe(1);
      }

      await runPauseThenAnswerScenario({isResumable: true});
      await runPauseThenAnswerScenario({isResumable: false});

      // ParallelAgent child whose LongRunningFunctionTool fails synchronously
      // and exhausts retries must not leak its invocation scope.
      const parallelPlugin = new ReflectAndRetryToolPlugin({maxRetries: 1});
      let parallelInvId = '';
      const parallelFailingLro = new LongRunningFunctionTool({
        name: 'parallelFailingLro',
        description: 'Fails synchronously on every call.',
        execute: (_args, ctx) => {
          parallelInvId = ctx?.invocationId ?? '';
          throw new Error('parallel lro failed');
        },
      });
      const failingBranch = new LlmAgent({
        name: 'failingBranch',
        model: new ScriptedLlm([
          {
            content: {
              role: 'model',
              parts: [{functionCall: {name: 'parallelFailingLro', args: {}}}],
            },
          },
          {
            content: {
              role: 'model',
              parts: [{functionCall: {name: 'parallelFailingLro', args: {}}}],
            },
          },
        ]),
        tools: [parallelFailingLro],
      });
      const healthyBranch = new LlmAgent({
        name: 'healthyBranch',
        model: new ScriptedLlm([
          {content: {role: 'model', parts: [{text: 'ok'}]}},
        ]),
      });
      const parallelRunner = new InMemoryRunner({
        app: new App({
          name: 'parallel-lro-fail-app',
          rootAgent: new ParallelAgent({
            name: 'rootAgent',
            subAgents: [failingBranch, healthyBranch],
          }),
          plugins: [parallelPlugin],
        }),
      });
      const parallelSession = await parallelRunner.sessionService.createSession(
        {
          appName: 'parallel-lro-fail-app',
          userId: 'user-1',
        },
      );
      await collectEvents(
        parallelRunner.runAsync({
          userId: 'user-1',
          sessionId: parallelSession.id,
          newMessage: {role: 'user', parts: [{text: 'go'}]},
        }),
      );
      expect(parallelInvId.length).toBeGreaterThan(0);
      const probeParallel = await parallelPlugin.onToolErrorCallback({
        tool: parallelFailingLro,
        toolArgs: {},
        toolContext: createRealContext({invocationId: parallelInvId})
          .toolContext,
        error: new Error('probe'),
      });
      expect(probeParallel?.['retry_count']).toBe(1);

      // Synchronously completed NodeTool (which sets isLongRunning: true) after
      // an earlier tool failure must not leak the invocation scope.
      const nodePlugin = new ReflectAndRetryToolPlugin({maxRetries: 2});
      const earlyFailingTool = new FunctionTool({
        name: 'earlyFailingTool',
        description: 'Fails once.',
        execute: () => {
          throw new Error('early error');
        },
      });
      const syncNodeTool = new NodeTool(
        node((_ctx, input: {topic: string}) => ({summary: input.topic}), {
          name: 'syncNodeTool',
          inputSchema: z.object({topic: z.string()}),
        }),
      );
      const nodeRunner = new InMemoryRunner({
        appName: 'node-tool-cleanup-app',
        agent: new LlmAgent({
          name: 'rootAgent',
          model: new ScriptedLlm([
            {
              content: {
                role: 'model',
                parts: [{functionCall: {name: 'earlyFailingTool', args: {}}}],
              },
            },
            {
              content: {
                role: 'model',
                parts: [
                  {
                    functionCall: {
                      name: 'syncNodeTool',
                      args: {topic: 'plugins'},
                    },
                  },
                ],
              },
            },
            {content: {role: 'model', parts: [{text: 'done'}]}},
          ]),
          tools: [earlyFailingTool, syncNodeTool],
        }),
        plugins: [nodePlugin],
      });
      const nodeSession = await nodeRunner.sessionService.createSession({
        appName: 'node-tool-cleanup-app',
        userId: 'user-1',
      });
      const nodeEvents = await collectEvents(
        nodeRunner.runAsync({
          userId: 'user-1',
          sessionId: nodeSession.id,
          newMessage: {role: 'user', parts: [{text: 'go'}]},
        }),
      );
      const nodeInvId = nodeEvents[0]?.invocationId ?? '';
      expect(nodeInvId.length).toBeGreaterThan(0);
      const probeNode = await nodePlugin.onToolErrorCallback({
        tool: earlyFailingTool,
        toolArgs: {},
        toolContext: createRealContext({invocationId: nodeInvId}).toolContext,
        error: new Error('probe'),
      });
      expect(probeNode?.['retry_count']).toBe(1);
    });

    it('drops invocation retry counts when a long-running tool fails synchronously', async () => {
      const failingLro = new LongRunningFunctionTool({
        name: 'failingLro',
        description: 'Fails synchronously.',
        execute: () => {
          throw new Error('lro failed');
        },
      });

      // Recovered run.
      const recoveredPlugin = new ReflectAndRetryToolPlugin({maxRetries: 1});
      const recoveredRunner = new InMemoryRunner({
        appName: 'lro-recover-app',
        agent: new LlmAgent({
          name: 'rootAgent',
          model: new ScriptedLlm([
            {
              content: {
                role: 'model',
                parts: [{functionCall: {name: 'failingLro', args: {}}}],
              },
            },
            {content: {role: 'model', parts: [{text: 'done'}]}},
          ]),
          tools: [failingLro],
        }),
        plugins: [recoveredPlugin],
      });
      const recSession = await recoveredRunner.sessionService.createSession({
        appName: 'lro-recover-app',
        userId: 'user-1',
      });
      const recEvents = await collectEvents(
        recoveredRunner.runAsync({
          userId: 'user-1',
          sessionId: recSession.id,
          newMessage: {role: 'user', parts: [{text: 'go'}]},
        }),
      );
      const probeRec = await recoveredPlugin.onToolErrorCallback({
        tool: failingLro,
        toolArgs: {},
        toolContext: createRealContext({
          invocationId: recEvents[0]?.invocationId ?? '',
        }).toolContext,
        error: new Error('probe'),
      });
      expect(probeRec?.['retry_count']).toBe(1);

      // Exhausted run (distinct function call IDs on each attempt).
      let exhaustedInvId = '';
      const exhaustedLro = new LongRunningFunctionTool({
        name: 'failingLro',
        description: 'Fails synchronously.',
        execute: (_args, ctx) => {
          exhaustedInvId = ctx?.invocationId ?? '';
          throw new Error('lro failed');
        },
      });
      const exhaustedPlugin = new ReflectAndRetryToolPlugin({maxRetries: 1});
      const exhaustedRunner = new InMemoryRunner({
        appName: 'lro-exhaust-app',
        agent: new LlmAgent({
          name: 'rootAgent',
          model: new ScriptedLlm([
            {
              content: {
                role: 'model',
                parts: [{functionCall: {name: 'failingLro', args: {}}}],
              },
            },
            {
              content: {
                role: 'model',
                parts: [{functionCall: {name: 'failingLro', args: {}}}],
              },
            },
            {content: {role: 'model', parts: [{text: 'done'}]}},
          ]),
          tools: [exhaustedLro],
        }),
        plugins: [exhaustedPlugin],
      });
      const exSession = await exhaustedRunner.sessionService.createSession({
        appName: 'lro-exhaust-app',
        userId: 'user-1',
      });
      const exEvents = await collectEvents(
        exhaustedRunner.runAsync({
          userId: 'user-1',
          sessionId: exSession.id,
          newMessage: {role: 'user', parts: [{text: 'go'}]},
        }),
      );
      const lastExEvent = exEvents[exEvents.length - 1];
      expect(lastExEvent?.errorCode).toBe('UNKNOWN_ERROR');
      expect(lastExEvent?.errorMessage).toContain('lro failed');
      const probeEx = await exhaustedPlugin.onToolErrorCallback({
        tool: exhaustedLro,
        toolArgs: {},
        toolContext: createRealContext({invocationId: exhaustedInvId})
          .toolContext,
        error: new Error('probe'),
      });
      expect(probeEx?.['retry_count']).toBe(1);
    });

    it('preserves retry counts through confirmation and credential flows in InMemoryRunner', async () => {
      // Confirmation flow.
      class SessionScopedErrorPlugin extends ErrorRecordRetryPlugin {
        protected override getScopeKey(toolContext: Context): string {
          return toolContext.invocationContext.session.id;
        }
      }

      const confirmPlugin = new SessionScopedErrorPlugin({maxRetries: 1});
      const confirmTool = new FunctionTool({
        name: 'confirmFailingTool',
        description: 'Requires confirmation then fails.',
        requireConfirmation: true,
        execute: () => {
          throw new Error('tool failed');
        },
      });
      const confirmRunner = new InMemoryRunner({
        app: new App({
          name: 'confirm-retry-app',
          rootAgent: new LlmAgent({
            name: 'rootAgent',
            model: new ScriptedLlm([
              {
                content: {
                  role: 'model',
                  parts: [
                    {functionCall: {name: 'confirmFailingTool', args: {}}},
                  ],
                },
              },
              {
                content: {
                  role: 'model',
                  parts: [
                    {functionCall: {name: 'confirmFailingTool', args: {}}},
                  ],
                },
              },
              {content: {role: 'model', parts: [{text: 'done'}]}},
            ]),
            tools: [confirmTool],
          }),
          plugins: [confirmPlugin],
          resumabilityConfig: createResumabilityConfig({isResumable: true}),
        }),
      });
      const confirmSession = await confirmRunner.sessionService.createSession({
        appName: 'confirm-retry-app',
        userId: 'user-1',
      });

      const buildConfirmMessage = (events: readonly Event[]): Content => {
        const confirmFc = events
          .flatMap((event) => getFunctionCalls(event))
          .find((fc) => fc.name === REQUEST_CONFIRMATION_FUNCTION_CALL_NAME);
        expect(confirmFc?.id).toBeDefined();
        return {
          role: 'user',
          parts: [
            {
              functionResponse: {
                id: confirmFc?.id,
                name: REQUEST_CONFIRMATION_FUNCTION_CALL_NAME,
                response: {confirmed: true},
              },
            },
          ],
        };
      };

      const turn1Events = await collectEvents(
        confirmRunner.runAsync({
          userId: 'user-1',
          sessionId: confirmSession.id,
          newMessage: {role: 'user', parts: [{text: 'go'}]},
        }),
      );
      expect(confirmPlugin.extractedPayloads).toHaveLength(0);

      const turn2Events = await collectEvents(
        confirmRunner.runAsync({
          userId: 'user-1',
          sessionId: confirmSession.id,
          newMessage: buildConfirmMessage(turn1Events),
        }),
      );
      expect(confirmPlugin.extractedPayloads).toHaveLength(0);

      await expect(
        collectEvents(
          confirmRunner.runAsync({
            userId: 'user-1',
            sessionId: confirmSession.id,
            newMessage: buildConfirmMessage(turn2Events),
          }),
        ),
      ).rejects.toThrow('tool failed');

      // Credential flow.
      const credPlugin = new SessionScopedErrorPlugin({maxRetries: 1});
      const authConfig: AuthConfig = {
        authScheme: {
          type: AuthSchemeType.API_KEY,
          in: 'header',
          name: 'X-Api-Key',
        },
        rawAuthCredential: {
          authType: AuthCredentialTypes.API_KEY,
          apiKey: 'placeholder',
        },
        credentialKey: 'testApiKey',
      };
      let needsCredential = true;
      let credentialRequests = 0;
      const credTool = new FunctionTool({
        name: 'credFailingTool',
        description: 'Requests credential then fails.',
        execute: (_args, toolContext) => {
          if (needsCredential) {
            needsCredential = false;
            credentialRequests += 1;
            toolContext?.requestCredential(authConfig);
            return credentialRequests === 1
              ? {error: 'credential required'}
              : {status: 'pending'};
          }
          needsCredential = true;
          throw new Error('tool failed');
        },
      });
      const credRunner = new InMemoryRunner({
        app: new App({
          name: 'cred-retry-app',
          rootAgent: new LlmAgent({
            name: 'rootAgent',
            model: new ScriptedLlm([
              {
                content: {
                  role: 'model',
                  parts: [{functionCall: {name: 'credFailingTool', args: {}}}],
                },
              },
              {
                content: {
                  role: 'model',
                  parts: [{functionCall: {name: 'credFailingTool', args: {}}}],
                },
              },
              {content: {role: 'model', parts: [{text: 'done'}]}},
            ]),
            tools: [credTool],
          }),
          plugins: [credPlugin],
          resumabilityConfig: createResumabilityConfig({isResumable: true}),
        }),
      });
      const credSession = await credRunner.sessionService.createSession({
        appName: 'cred-retry-app',
        userId: 'user-1',
      });

      const buildCredentialMessage = (events: readonly Event[]): Content => {
        const authFc = events
          .flatMap((event) => getFunctionCalls(event))
          .find((fc) => fc.name === REQUEST_CREDENTIAL_FUNCTION_CALL_NAME);
        expect(authFc?.id).toBeDefined();
        return {
          role: 'user',
          parts: [
            {
              functionResponse: {
                id: authFc?.id,
                name: REQUEST_CREDENTIAL_FUNCTION_CALL_NAME,
                response: {
                  ...authConfig,
                  exchangedAuthCredential: {
                    authType: AuthCredentialTypes.API_KEY,
                    apiKey: 'secret-value',
                  },
                },
              },
            },
          ],
        };
      };

      const credTurn1 = await collectEvents(
        credRunner.runAsync({
          userId: 'user-1',
          sessionId: credSession.id,
          newMessage: {role: 'user', parts: [{text: 'go'}]},
        }),
      );
      expect(credPlugin.extractedPayloads).toHaveLength(0);

      const credTurn2 = await collectEvents(
        credRunner.runAsync({
          userId: 'user-1',
          sessionId: credSession.id,
          newMessage: buildCredentialMessage(credTurn1),
        }),
      );
      expect(credPlugin.extractedPayloads).toHaveLength(0);

      await expect(
        collectEvents(
          credRunner.runAsync({
            userId: 'user-1',
            sessionId: credSession.id,
            newMessage: buildCredentialMessage(credTurn2),
          }),
        ),
      ).rejects.toThrow('tool failed');
    });

    it('recovers from a hallucinated tool name end-to-end through InMemoryRunner', async () => {
      let calledCount = 0;
      const increaseTool = new FunctionTool({
        name: 'increase',
        description: 'Increases x by 1.',
        parameters: z.object({x: z.number()}),
        execute: ({x}) => {
          calledCount += 1;
          return {result: x + 1};
        },
      });
      const llm = new ScriptedLlm([
        {
          content: {
            role: 'model',
            parts: [{functionCall: {name: 'increaseByOne', args: {x: 1}}}],
          },
        },
        {
          content: {
            role: 'model',
            parts: [{functionCall: {name: 'increase', args: {x: 1}}}],
          },
        },
        {content: {role: 'model', parts: [{text: 'Result is 2'}]}},
      ]);
      const runner = new InMemoryRunner({
        appName: 'hallucination-app',
        agent: new LlmAgent({
          name: 'rootAgent',
          model: llm,
          tools: [increaseTool],
        }),
        plugins: [new ReflectAndRetryToolPlugin()],
      });
      const session = await runner.sessionService.createSession({
        appName: 'hallucination-app',
        userId: 'user-1',
      });

      const events = (
        await collectEvents(
          runner.runAsync({
            userId: 'user-1',
            sessionId: session.id,
            newMessage: {role: 'user', parts: [{text: 'Increase 1'}]},
          }),
        )
      ).filter((event) => event.content !== undefined);

      expect(getFunctionCalls(events[0])[0]?.name).toBe('increaseByOne');
      const reflectionFr = getFunctionResponses(events[1])[0];
      expect(reflectionFr?.response?.['retry_count']).toBe(1);
      expect(reflectionFr?.response?.['reflection_guidance']).toContain(
        'Wrong Function Name',
      );
      expect(getFunctionCalls(events[2])[0]?.name).toBe('increase');
      expect(calledCount).toBe(1);
    });

    it('keeps invocation retry counts when one ParallelAgent branch pauses while a sibling branch completes', async () => {
      const plugin = new ReflectAndRetryToolPlugin({maxRetries: 1});
      let markPaused: () => void = () => {};
      const pauseObserved = new Promise<void>((r) => {
        markPaused = r;
      });
      class PauseObserverPlugin extends BasePlugin {
        constructor() {
          super('pauseObserver');
        }
        override async onEventCallback({
          event,
        }: {
          event: Event;
        }): Promise<Event> {
          if (
            getFunctionCalls(event).some((fc) => fc.name === 'waitParallel')
          ) {
            markPaused();
          }
          return event;
        }
      }
      let failingCalls = 0;
      const failingTool = new FunctionTool({
        name: 'failingBranchTool',
        description: 'Fails.',
        execute: () => {
          failingCalls += 1;
          throw new Error('parallel branch failed');
        },
      });
      const waitParallel = new LongRunningFunctionTool({
        name: 'waitParallel',
        description: 'Pauses.',
        execute: () => undefined,
      });
      const slowSibling = new FunctionTool({
        name: 'slowSibling',
        description: 'Completes after sibling pauses.',
        execute: async () => {
          await pauseObserved;
          return {ok: true};
        },
      });
      const callPart = (name: string): LlmResponse => ({
        content: {role: 'model', parts: [{functionCall: {name, args: {}}}]},
      });
      const runner = new InMemoryRunner({
        app: new App({
          name: 'parallel-pause-app',
          rootAgent: new ParallelAgent({
            name: 'rootAgent',
            subAgents: [
              new LlmAgent({
                name: 'pausedBranch',
                model: new ScriptedLlm([
                  callPart('failingBranchTool'),
                  callPart('waitParallel'),
                  callPart('failingBranchTool'),
                ]),
                tools: [failingTool, waitParallel],
              }),
              new LlmAgent({
                name: 'finishingBranch',
                model: new ScriptedLlm([
                  callPart('slowSibling'),
                  {content: {role: 'model', parts: [{text: 'sibling done'}]}},
                ]),
                tools: [slowSibling],
              }),
            ],
          }),
          plugins: [plugin, new PauseObserverPlugin()],
          resumabilityConfig: createResumabilityConfig({isResumable: true}),
        }),
      });
      const session = await runner.sessionService.createSession({
        appName: 'parallel-pause-app',
        userId: 'user-1',
      });
      const turn1 = await collectEvents(
        runner.runAsync({
          userId: 'user-1',
          sessionId: session.id,
          newMessage: {role: 'user', parts: [{text: 'go'}]},
        }),
      );
      const invId = turn1[0]?.invocationId ?? '';
      const waitFc = turn1
        .flatMap(getFunctionCalls)
        .find((c) => c.name === 'waitParallel');
      const turn2 = await collectEvents(
        runner.runAsync({
          userId: 'user-1',
          sessionId: session.id,
          newMessage: {
            role: 'user',
            parts: [
              {
                functionResponse: {
                  id: waitFc?.id,
                  name: 'waitParallel',
                  response: {approved: true},
                },
              },
            ],
          },
        }),
      );
      expect(failingCalls).toBe(2);
      expect(turn2[0]?.invocationId).toBe(invId);
      expect(turn2.find((e) => e.errorCode !== undefined)?.errorCode).toBe(
        'UNKNOWN_ERROR',
      );

      const probe = await plugin.onToolErrorCallback({
        tool: failingTool,
        toolArgs: {},
        toolContext: createRealContext({invocationId: invId}).toolContext,
        error: new Error('probe'),
      });
      expect(probe?.['retry_count']).toBe(1);
    });
  });
});
