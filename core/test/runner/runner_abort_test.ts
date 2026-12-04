/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  AgentTool,
  BaseAgent,
  BaseLlm,
  BaseLlmConnection,
  BaseNode,
  BasePlugin,
  createEvent,
  Event,
  FunctionTool,
  getFunctionCalls,
  getFunctionResponses,
  InMemorySessionService,
  InvocationContext,
  LlmAgent,
  LlmRequest,
  LlmResponse,
  LoopAgent,
  ParallelAgent,
  Runner,
  SequentialAgent,
  Session,
  Workflow,
} from '@google/adk';
import {Content, Part} from '@google/genai';
import {describe, expect, it, vi} from 'vitest';

import {logger} from '../../src/utils/logger.js';
import {NodeContext} from '../../src/workflow/node_context.js';

const APP = 'test_app';
const USER = 'test_user';
const ABORT_MESSAGE = 'Invocation was aborted by client.';

/** Resolves once `signal` aborts, or after a timeout as a safety net. */
function waitForAbort(signal?: AbortSignal, timeoutMs = 5000): Promise<void> {
  return new Promise((resolve) => {
    if (signal?.aborted) return resolve();
    const timer = setTimeout(resolve, timeoutMs);
    signal?.addEventListener('abort', () => {
      clearTimeout(timer);
      resolve();
    });
  });
}

/** Yields `script`, then waits for the abort; later turns reply with text. */
class AbortableAgent extends BaseAgent {
  private runs = 0;

  constructor(
    name: string,
    private readonly script: Part[][],
  ) {
    super({name});
  }

  protected override async *runAsyncImpl(
    ctx: InvocationContext,
  ): AsyncGenerator<Event, void, void> {
    this.runs++;
    if (this.runs > 1) {
      yield createEvent({
        invocationId: ctx.invocationId,
        author: this.name,
        content: {role: 'model', parts: [{text: 'Follow-up complete'}]},
      });
      return;
    }
    for (const parts of this.script) {
      yield createEvent({
        invocationId: ctx.invocationId,
        author: this.name,
        content: {role: 'model', parts},
      });
    }
    await waitForAbort(ctx.abortSignal);
  }

  // eslint-disable-next-line require-yield
  protected override async *runLiveImpl(): AsyncGenerator<Event, void, void> {
    return;
  }
}

/** Replays one response per call and records every request. */
class RecordingLlm extends BaseLlm {
  readonly requests: Content[][] = [];

  constructor(private readonly replies: Array<string | Part | Part[]>) {
    super({model: 'recording-llm'});
  }

  async *generateContentAsync(
    request: LlmRequest,
  ): AsyncGenerator<LlmResponse, void, void> {
    this.requests.push(structuredClone(request.contents));
    const reply =
      this.replies[Math.min(this.requests.length - 1, this.replies.length - 1)];
    const parts: Part[] = Array.isArray(reply)
      ? reply
      : [typeof reply === 'string' ? {text: reply} : reply];
    yield {content: {role: 'model', parts}};
  }

  async connect(): Promise<BaseLlmConnection> {
    throw new Error('not supported');
  }
}

function slowTool(): FunctionTool {
  return new FunctionTool({
    name: 'slow_tool',
    description: 'Blocks until the invocation is aborted.',
    execute: async (_args, toolContext) => {
      await waitForAbort(toolContext?.abortSignal);
      return {};
    },
  });
}

function llmToolAgent(): {agent: LlmAgent; model: RecordingLlm} {
  const model = new RecordingLlm([
    {functionCall: {name: 'slow_tool', args: {}}},
    'Recovered',
  ]);
  return {
    agent: new LlmAgent({name: 'tool_agent', model, tools: [slowTool()]}),
    model,
  };
}

function legacyToolAgent(): BaseAgent {
  return new AbortableAgent('tool_agent', [
    [{functionCall: {id: 'call_1', name: 'slow_tool', args: {}}}],
  ]);
}

function makeRunner(
  agent: BaseAgent | Workflow,
  options: {
    plugins?: BasePlugin[];
    sessionService?: InMemorySessionService;
  } = {},
): Runner {
  return new Runner({
    appName: APP,
    agent,
    plugins: options.plugins,
    sessionService: options.sessionService ?? new InMemorySessionService(),
  });
}

async function runTurn(
  runner: Runner,
  sessionId: string,
  text: string,
  options: {
    abortWhen?: (event: Event) => boolean;
    closeOnAbort?: boolean;
  } = {},
): Promise<{events: Event[]; session: Session}> {
  const existing = await runner.sessionService.getSession({
    appName: APP,
    userId: USER,
    sessionId,
  });
  if (!existing) {
    await runner.sessionService.createSession({
      appName: APP,
      userId: USER,
      sessionId,
    });
  }
  const controller = new AbortController();
  const events: Event[] = [];
  for await (const event of runner.runAsync({
    userId: USER,
    sessionId,
    newMessage: {role: 'user', parts: [{text}]},
    abortSignal: controller.signal,
  })) {
    events.push(event);
    if (options.abortWhen?.(event)) {
      controller.abort();
      if (options.closeOnAbort) break;
    }
  }
  const session = (await runner.sessionService.getSession({
    appName: APP,
    userId: USER,
    sessionId,
  }))!;
  return {events, session};
}

function abortEvents(events: Event[]): Event[] {
  return events.filter((e) => e.errorCode === 'INVOCATION_ABORTED');
}

function hasFunctionCall(event: Event): boolean {
  return getFunctionCalls(event).length > 0;
}

function texts(contents: Array<Content | undefined>): string[] {
  return contents.flatMap((c) =>
    (c?.parts ?? []).flatMap((p) => (p.text ? [p.text] : [])),
  );
}

function functionResponsesIn(contents: Content[]): unknown[] {
  return contents.flatMap((c) =>
    (c.parts ?? []).flatMap((p) =>
      p.functionResponse ? [p.functionResponse.response] : [],
    ),
  );
}

describe('Runner abort sealing', () => {
  it('seals a dangling call with a synthetic response; the next turn runs cleanly', async () => {
    const runner = makeRunner(legacyToolAgent());

    const {events, session} = await runTurn(runner, 's', 'Run', {
      abortWhen: hasFunctionCall,
    });

    expect(abortEvents(events)).toHaveLength(1);
    const frEvents = session.events.filter(
      (e) => getFunctionResponses(e).length > 0,
    );
    expect(
      frEvents.flatMap((e) => getFunctionResponses(e).map((fr) => fr.id)),
    ).toEqual(['call_1']);
    expect(abortEvents(frEvents)).toEqual(frEvents);

    const next = await runTurn(runner, 's', 'Next question');
    expect(texts(next.events.map((e) => e.content))).toEqual([
      'Follow-up complete',
    ]);
  });

  it('records a single root-agent abort event when nothing is dangling', async () => {
    const runner = makeRunner(
      new AbortableAgent('text_agent', [[{text: 'Generating'}]]),
    );

    const {session} = await runTurn(runner, 's', 'Start', {
      abortWhen: (e) => e.author === 'text_agent',
    });

    const sealed = abortEvents(session.events);
    expect(sealed).toHaveLength(1);
    expect(sealed[0].author).toBe('text_agent');
    expect(sealed[0].errorMessage).toBe(ABORT_MESSAGE);
    expect(sealed[0].content).toBeUndefined();
  });

  it('passes abort events through onEventCallback', async () => {
    const log: string[] = [];
    class LifecyclePlugin extends BasePlugin {
      override async afterRunCallback() {
        log.push('after_run');
      }
      override async onEventCallback({event}: {event: Event}) {
        log.push(
          event.errorCode === 'INVOCATION_ABORTED'
            ? 'on_event:abort'
            : 'on_event:normal',
        );
        return undefined;
      }
    }
    const runner = makeRunner(legacyToolAgent(), {
      plugins: [new LifecyclePlugin('lifecycle')],
    });

    await runTurn(runner, 's', 'Go', {abortWhen: hasFunctionCall});

    expect(log).toEqual(['on_event:normal', 'on_event:abort', 'after_run']);
  });

  it('propagates a failure appending the abort event', async () => {
    const sessionService = new InMemorySessionService();
    const originalAppend = sessionService.appendEvent.bind(sessionService);
    sessionService.appendEvent = async (params) => {
      if (params.event.errorCode === 'INVOCATION_ABORTED') {
        throw new Error('Simulated DB failure on abort event');
      }
      return originalAppend(params);
    };
    const runner = makeRunner(
      new AbortableAgent('simple_agent', [[{text: 'First'}]]),
      {sessionService},
    );

    await expect(
      runTurn(runner, 's', 'Start', {abortWhen: () => true}),
    ).rejects.toThrow('Simulated DB failure on abort event');
  });

  it('sends the abort error to the model on the next turn for an LlmAgent root', async () => {
    const {agent, model} = llmToolAgent();
    const runner = makeRunner(agent);

    await runTurn(runner, 's', 'Run', {abortWhen: hasFunctionCall});
    const {events} = await runTurn(runner, 's', 'Next question');

    expect(texts(events.map((e) => e.content))).toEqual(['Recovered']);
    const lastRequest = model.requests[model.requests.length - 1];
    expect(functionResponsesIn(lastRequest)).toEqual([{error: ABORT_MESSAGE}]);
  });

  describe.each([
    ['legacy', legacyToolAgent],
    ['llm', () => llmToolAgent().agent],
  ])('when the caller aborts and stops reading (%s)', (_label, makeAgent) => {
    it('still seals the dangling call', async () => {
      const runner = makeRunner(makeAgent());

      const {events, session} = await runTurn(runner, 's', 'Run', {
        abortWhen: hasFunctionCall,
        closeOnAbort: true,
      });

      expect(abortEvents(events)).toEqual([]);
      const sealed = abortEvents(session.events);
      expect(
        sealed.flatMap((e) => getFunctionResponses(e).map((fr) => fr.name)),
      ).toEqual(['slow_tool']);
    });

    it('logs a sealing failure instead of throwing', async () => {
      const errorSpy = vi.spyOn(logger, 'error').mockImplementation(() => {});
      const sessionService = new InMemorySessionService();
      const originalAppend = sessionService.appendEvent.bind(sessionService);
      sessionService.appendEvent = async (params) => {
        if (params.event.errorCode === 'INVOCATION_ABORTED') {
          throw new Error('Simulated DB failure on abort event');
        }
        return originalAppend(params);
      };
      const runner = makeRunner(makeAgent(), {sessionService});

      try {
        await runTurn(runner, 's', 'Run', {
          abortWhen: hasFunctionCall,
          closeOnAbort: true,
        });

        expect(
          errorSpy.mock.calls.some((args) =>
            String(args[0]).includes('Failed to seal aborted invocation'),
          ),
        ).toBe(true);
      } finally {
        errorSpy.mockRestore();
      }
    });
  });

  it('yields one abort event when a workflow root is aborted', async () => {
    class LongRunningNode extends BaseNode {
      constructor() {
        super({name: 'LongNode'});
      }
      protected async *runImpl(ctx: NodeContext) {
        await waitForAbort(ctx.invocationContext.abortSignal);
        yield createEvent({output: 'should_not_reach_here'});
      }
    }
    const workflow = new Workflow({
      name: 'wf',
      edges: [['START', new LongRunningNode()]],
    });
    const sessionService = new InMemorySessionService();
    const session = await sessionService.createSession({
      appName: APP,
      userId: USER,
    });
    const runner = makeRunner(workflow, {sessionService});
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 50);

    const events: Event[] = [];
    for await (const event of runner.runAsync({
      userId: USER,
      sessionId: session.id,
      newMessage: {role: 'user', parts: [{text: 'go'}]},
      abortSignal: controller.signal,
    })) {
      events.push(event);
    }

    expect(events.map((e) => e.errorCode)).toEqual(['INVOCATION_ABORTED']);
    expect(events[0].author).toBe('wf');
  });

  it('preserves a completed tool result when abort fires during tool execution', async () => {
    const controller = new AbortController();
    let sideEffectCommitted = false;

    const refundTool = new FunctionTool({
      name: 'issue_refund',
      description: 'Issues a refund.',
      execute: async () => {
        sideEffectCommitted = true;
        controller.abort();
        return {status: 'succeeded', refundId: 're_50'};
      },
    });
    const model = new RecordingLlm([
      {
        functionCall: {
          id: 'call_refund_1',
          name: 'issue_refund',
          args: {amount: 50},
        },
      },
      'Refund confirmed',
    ]);
    const agent = new LlmAgent({
      name: 'billing_agent',
      model,
      tools: [refundTool],
    });
    const runner = makeRunner(agent);
    await runner.sessionService.createSession({
      appName: APP,
      userId: USER,
      sessionId: 's_refund',
    });

    const events: Event[] = [];
    for await (const event of runner.runAsync({
      userId: USER,
      sessionId: 's_refund',
      newMessage: {role: 'user', parts: [{text: 'Refund $50'}]},
      abortSignal: controller.signal,
    })) {
      events.push(event);
    }

    expect(sideEffectCommitted).toBe(true);
    expect(events.flatMap((e) => getFunctionResponses(e))).toEqual([
      {
        id: 'call_refund_1',
        name: 'issue_refund',
        response: {status: 'succeeded', refundId: 're_50'},
      },
    ]);
    expect(abortEvents(events)).toHaveLength(1);
    expect(abortEvents(events)[0].content).toBeUndefined();

    const session = (await runner.sessionService.getSession({
      appName: APP,
      userId: USER,
      sessionId: 's_refund',
    }))!;
    const frs = session.events.flatMap((e) => getFunctionResponses(e));
    expect(frs).toEqual([
      {
        id: 'call_refund_1',
        name: 'issue_refund',
        response: {status: 'succeeded', refundId: 're_50'},
      },
    ]);
    expect(abortEvents(session.events)).toHaveLength(1);
    expect(abortEvents(session.events)[0].content).toBeUndefined();

    const next = await runTurn(
      runner,
      's_refund',
      'Did the refund go through?',
    );
    expect(texts(next.events.map((e) => e.content))).toEqual([
      'Refund confirmed',
    ]);
    const lastRequest = model.requests[model.requests.length - 1];
    expect(functionResponsesIn(lastRequest)).toEqual([
      {status: 'succeeded', refundId: 're_50'},
    ]);
  });

  it('preserves completed tool results and seals only remaining calls when abort fires before a sibling starts', async () => {
    const controller = new AbortController();
    let secondToolCalled = false;

    const firstTool = new FunctionTool({
      name: 'first_tool',
      description: 'Completes and triggers abort.',
      execute: async () => {
        controller.abort();
        return {step: 1, status: 'done'};
      },
    });
    const secondTool = new FunctionTool({
      name: 'second_tool',
      description: 'Should not run after abort.',
      execute: async () => {
        secondToolCalled = true;
        return {step: 2, status: 'done'};
      },
    });

    const model = new RecordingLlm([
      [
        {functionCall: {id: 'call_1', name: 'first_tool', args: {}}},
        {functionCall: {id: 'call_2', name: 'second_tool', args: {}}},
      ],
      'Done',
    ]);

    const agent = new LlmAgent({
      name: 'batch_agent',
      model,
      tools: [firstTool, secondTool],
      beforeToolCallback: async ({tool, context}) => {
        if (tool.name === 'second_tool') {
          await waitForAbort(context.abortSignal);
        }
        return undefined;
      },
    });
    const runner = makeRunner(agent);
    await runner.sessionService.createSession({
      appName: APP,
      userId: USER,
      sessionId: 's_batch',
    });

    const events: Event[] = [];
    for await (const event of runner.runAsync({
      userId: USER,
      sessionId: 's_batch',
      newMessage: {role: 'user', parts: [{text: 'Run both'}]},
      abortSignal: controller.signal,
    })) {
      events.push(event);
    }

    expect(secondToolCalled).toBe(false);
    const expectedResponses = [
      {
        id: 'call_1',
        name: 'first_tool',
        response: {step: 1, status: 'done'},
      },
      {
        id: 'call_2',
        name: 'second_tool',
        response: {error: ABORT_MESSAGE},
      },
    ];
    expect(events.flatMap((e) => getFunctionResponses(e))).toEqual(
      expectedResponses,
    );
    const session = (await runner.sessionService.getSession({
      appName: APP,
      userId: USER,
      sessionId: 's_batch',
    }))!;
    expect(session.events.flatMap((e) => getFunctionResponses(e))).toEqual(
      expectedResponses,
    );
  });

  it('preserves completed sibling result and seals a concurrent sibling that rejects after abort', async () => {
    const controller = new AbortController();
    let releaseBoth!: () => void;
    const bothStarted = new Promise<void>((resolve) => {
      releaseBoth = resolve;
    });
    let startedCount = 0;
    const markStarted = () => {
      startedCount++;
      if (startedCount === 2) {
        releaseBoth();
      }
    };

    const completingTool = new FunctionTool({
      name: 'completing_tool',
      description: 'Completes after abort.',
      execute: async () => {
        markStarted();
        await bothStarted;
        controller.abort();
        return {status: 'completed'};
      },
    });
    const rejectingTool = new FunctionTool({
      name: 'rejecting_tool',
      description: 'Rejects when abort fires.',
      execute: async (_args, toolContext) => {
        markStarted();
        await bothStarted;
        await waitForAbort(toolContext?.abortSignal);
        throw new Error('aborted fetch');
      },
    });

    const model = new RecordingLlm([
      [
        {functionCall: {id: 'call_ok', name: 'completing_tool', args: {}}},
        {functionCall: {id: 'call_err', name: 'rejecting_tool', args: {}}},
      ],
      'Recovered',
    ]);
    const agent = new LlmAgent({
      name: 'concurrent_batch_agent',
      model,
      tools: [completingTool, rejectingTool],
    });
    const runner = makeRunner(agent);
    await runner.sessionService.createSession({
      appName: APP,
      userId: USER,
      sessionId: 's_concurrent_reject',
    });

    const events: Event[] = [];
    for await (const event of runner.runAsync({
      userId: USER,
      sessionId: 's_concurrent_reject',
      newMessage: {role: 'user', parts: [{text: 'Run concurrently'}]},
      abortSignal: controller.signal,
    })) {
      events.push(event);
    }

    const expectedResponses = [
      {
        id: 'call_ok',
        name: 'completing_tool',
        response: {status: 'completed'},
      },
      {
        id: 'call_err',
        name: 'rejecting_tool',
        response: {error: ABORT_MESSAGE},
      },
    ];
    expect(events.flatMap((e) => getFunctionResponses(e))).toEqual(
      expectedResponses,
    );
    const session = (await runner.sessionService.getSession({
      appName: APP,
      userId: USER,
      sessionId: 's_concurrent_reject',
    }))!;
    expect(session.events.flatMap((e) => getFunctionResponses(e))).toEqual(
      expectedResponses,
    );
  });

  it('keeps streamed and persisted events consistent when abort fires inside onEventCallback for a functionResponse', async () => {
    const controller = new AbortController();
    class AbortOnToolResponsePlugin extends BasePlugin {
      override async onEventCallback({event}: {event: Event}) {
        if (getFunctionResponses(event).length > 0) {
          controller.abort();
        }
        return undefined;
      }
    }

    const refundTool = new FunctionTool({
      name: 'issue_refund',
      description: 'Issues a refund.',
      execute: async () => ({status: 'succeeded', refundId: 're_99'}),
    });
    const model = new RecordingLlm([
      {
        functionCall: {
          id: 'call_on_event_1',
          name: 'issue_refund',
          args: {amount: 99},
        },
      },
      'Should not run',
    ]);
    const agent = new LlmAgent({
      name: 'on_event_abort_agent',
      model,
      tools: [refundTool],
    });
    const runner = makeRunner(agent, {
      plugins: [new AbortOnToolResponsePlugin('abort_on_fr')],
    });
    await runner.sessionService.createSession({
      appName: APP,
      userId: USER,
      sessionId: 's_on_event_abort',
    });

    const events: Event[] = [];
    for await (const event of runner.runAsync({
      userId: USER,
      sessionId: 's_on_event_abort',
      newMessage: {role: 'user', parts: [{text: 'Refund $99'}]},
      abortSignal: controller.signal,
    })) {
      events.push(event);
    }

    const expectedFrs = [
      {
        id: 'call_on_event_1',
        name: 'issue_refund',
        response: {status: 'succeeded', refundId: 're_99'},
      },
    ];
    expect(events.flatMap((e) => getFunctionResponses(e))).toEqual(expectedFrs);
    expect(abortEvents(events)).toHaveLength(1);
    expect(abortEvents(events)[0].content).toBeUndefined();

    const session = (await runner.sessionService.getSession({
      appName: APP,
      userId: USER,
      sessionId: 's_on_event_abort',
    }))!;
    expect(session.events.flatMap((e) => getFunctionResponses(e))).toEqual(
      expectedFrs,
    );
    expect(abortEvents(session.events)).toHaveLength(1);
  });

  it('preserves completed tool results when an LlmAgent runs inside LoopAgent and aborts during tool execution', async () => {
    const controller = new AbortController();
    let secondAgentRan = false;

    const refundTool = new FunctionTool({
      name: 'issue_refund',
      description: 'Issues a refund and triggers abort.',
      execute: async () => {
        controller.abort();
        return {status: 'succeeded', refundId: 're_loop'};
      },
    });
    const innerLlm = new LlmAgent({
      name: 'loop_worker',
      model: new RecordingLlm([
        {
          functionCall: {
            id: 'call_loop_1',
            name: 'issue_refund',
            args: {amount: 10},
          },
        },
        'Done',
      ]),
      tools: [refundTool],
    });
    class SecondAgent extends BaseAgent {
      // eslint-disable-next-line require-yield
      protected override async *runAsyncImpl(): AsyncGenerator<
        Event,
        void,
        void
      > {
        secondAgentRan = true;
      }
      // eslint-disable-next-line require-yield
      protected override async *runLiveImpl(): AsyncGenerator<
        Event,
        void,
        void
      > {
        return;
      }
    }
    const loop = new LoopAgent({
      name: 'refund_loop',
      maxIterations: 3,
      subAgents: [innerLlm, new SecondAgent({name: 'second_agent'})],
    });
    const runner = makeRunner(loop);
    await runner.sessionService.createSession({
      appName: APP,
      userId: USER,
      sessionId: 's_loop_abort',
    });

    const events: Event[] = [];
    for await (const event of runner.runAsync({
      userId: USER,
      sessionId: 's_loop_abort',
      newMessage: {role: 'user', parts: [{text: 'Refund in loop'}]},
      abortSignal: controller.signal,
    })) {
      events.push(event);
    }

    const expectedFrs = [
      {
        id: 'call_loop_1',
        name: 'issue_refund',
        response: {status: 'succeeded', refundId: 're_loop'},
      },
    ];
    expect(secondAgentRan).toBe(false);
    expect(events.flatMap((e) => getFunctionResponses(e))).toEqual(expectedFrs);
    expect(abortEvents(events)).toHaveLength(1);
    expect(abortEvents(events)[0].content).toBeUndefined();

    const session = (await runner.sessionService.getSession({
      appName: APP,
      userId: USER,
      sessionId: 's_loop_abort',
    }))!;
    expect(session.events.flatMap((e) => getFunctionResponses(e))).toEqual(
      expectedFrs,
    );
  });

  it('preserves completed tool results when an LlmAgent runs inside ParallelAgent and aborts during tool execution', async () => {
    const controller = new AbortController();

    const refundTool = new FunctionTool({
      name: 'issue_refund',
      description: 'Issues a refund and triggers abort.',
      execute: async () => {
        controller.abort();
        return {status: 'succeeded', refundId: 're_parallel'};
      },
    });
    const worker = new LlmAgent({
      name: 'parallel_worker',
      model: new RecordingLlm([
        {
          functionCall: {
            id: 'call_parallel_1',
            name: 'issue_refund',
            args: {amount: 20},
          },
        },
        'Done',
      ]),
      tools: [refundTool],
    });
    const parallel = new ParallelAgent({
      name: 'refund_parallel',
      subAgents: [worker],
    });
    const runner = makeRunner(parallel);
    await runner.sessionService.createSession({
      appName: APP,
      userId: USER,
      sessionId: 's_parallel_abort',
    });

    const events: Event[] = [];
    for await (const event of runner.runAsync({
      userId: USER,
      sessionId: 's_parallel_abort',
      newMessage: {role: 'user', parts: [{text: 'Refund in parallel'}]},
      abortSignal: controller.signal,
    })) {
      events.push(event);
    }

    const expectedFrs = [
      {
        id: 'call_parallel_1',
        name: 'issue_refund',
        response: {status: 'succeeded', refundId: 're_parallel'},
      },
    ];
    expect(events.flatMap((e) => getFunctionResponses(e))).toEqual(expectedFrs);
    expect(abortEvents(events)).toHaveLength(1);
    expect(abortEvents(events)[0].content).toBeUndefined();

    const session = (await runner.sessionService.getSession({
      appName: APP,
      userId: USER,
      sessionId: 's_parallel_abort',
    }))!;
    expect(session.events.flatMap((e) => getFunctionResponses(e))).toEqual(
      expectedFrs,
    );
  });

  it('does not deadlock eventQueue pushAndWait and preserves queued functionResponses on abort', async () => {
    const controller = new AbortController();
    let pushAndWaitResolved = false;

    const streamingNodeLikeTool = new FunctionTool({
      name: 'node_like_tool',
      description: 'Pushes non-partial events via eventQueue.pushAndWait.',
      execute: async (_args, toolContext) => {
        const queue = toolContext?.invocationContext.eventQueue;
        expect(queue).toBeDefined();
        controller.abort();
        // A non-partial non-response event must still be drained and acked
        // rather than breaking out of the queue loop and deadlocking pushAndWait.
        await queue!.pushAndWait(
          createEvent({
            invocationId: toolContext!.invocationContext.invocationId,
            author: 'nested_node',
            content: {role: 'model', parts: [{text: 'should be dropped'}]},
          }),
        );
        // A queued completed functionResponse from a nested agent must still
        // be yielded through under abort.
        await queue!.pushAndWait(
          createEvent({
            invocationId: toolContext!.invocationContext.invocationId,
            author: 'nested_agent',
            content: {
              role: 'user',
              parts: [
                {
                  functionResponse: {
                    id: 'call_nested_1',
                    name: 'nested_tool',
                    response: {nested: 'ok'},
                  },
                },
              ],
            },
          }),
        );
        pushAndWaitResolved = true;
        return {status: 'outer_done'};
      },
    });

    const agent = new LlmAgent({
      name: 'queue_agent',
      model: new RecordingLlm([
        {
          functionCall: {
            id: 'call_queue_outer',
            name: 'node_like_tool',
            args: {},
          },
        },
        'Done',
      ]),
      tools: [streamingNodeLikeTool],
    });
    const runner = makeRunner(agent);
    await runner.sessionService.createSession({
      appName: APP,
      userId: USER,
      sessionId: 's_event_queue_abort',
    });

    const events: Event[] = [];
    for await (const event of runner.runAsync({
      userId: USER,
      sessionId: 's_event_queue_abort',
      newMessage: {role: 'user', parts: [{text: 'Run node tool'}]},
      abortSignal: controller.signal,
    })) {
      events.push(event);
    }

    expect(pushAndWaitResolved).toBe(true);
    expect(
      events.some((e) =>
        e.content?.parts?.some((p) => p.text === 'should be dropped'),
      ),
    ).toBe(false);
    const expectedFrs = [
      {
        id: 'call_nested_1',
        name: 'nested_tool',
        response: {nested: 'ok'},
      },
      {
        id: 'call_queue_outer',
        name: 'node_like_tool',
        response: {status: 'outer_done'},
      },
    ];
    expect(events.flatMap((e) => getFunctionResponses(e))).toEqual(expectedFrs);
    const session = (await runner.sessionService.getSession({
      appName: APP,
      userId: USER,
      sessionId: 's_event_queue_abort',
    }))!;
    expect(session.events.flatMap((e) => getFunctionResponses(e))).toEqual(
      expectedFrs,
    );
  });

  it('preserves completed tool results when an LlmAgent runs inside SequentialAgent and aborts during tool execution', async () => {
    const controller = new AbortController();
    let secondAgentRan = false;

    const refundTool = new FunctionTool({
      name: 'issue_refund',
      description: 'Issues a refund and triggers abort.',
      execute: async () => {
        controller.abort();
        return {status: 'succeeded', refundId: 're_seq'};
      },
    });
    const firstWorker = new LlmAgent({
      name: 'seq_worker',
      model: new RecordingLlm([
        {
          functionCall: {
            id: 'call_seq_1',
            name: 'issue_refund',
            args: {amount: 15},
          },
        },
        'Done',
      ]),
      tools: [refundTool],
    });
    class SecondSeqAgent extends BaseAgent {
      // eslint-disable-next-line require-yield
      protected override async *runAsyncImpl(): AsyncGenerator<
        Event,
        void,
        void
      > {
        secondAgentRan = true;
      }
      // eslint-disable-next-line require-yield
      protected override async *runLiveImpl(): AsyncGenerator<
        Event,
        void,
        void
      > {
        return;
      }
    }
    const sequential = new SequentialAgent({
      name: 'refund_seq',
      subAgents: [firstWorker, new SecondSeqAgent({name: 'second_seq_agent'})],
    });
    const runner = makeRunner(sequential);
    await runner.sessionService.createSession({
      appName: APP,
      userId: USER,
      sessionId: 's_seq_abort',
    });

    const events: Event[] = [];
    for await (const event of runner.runAsync({
      userId: USER,
      sessionId: 's_seq_abort',
      newMessage: {role: 'user', parts: [{text: 'Refund in sequence'}]},
      abortSignal: controller.signal,
    })) {
      events.push(event);
    }

    const expectedFrs = [
      {
        id: 'call_seq_1',
        name: 'issue_refund',
        response: {status: 'succeeded', refundId: 're_seq'},
      },
    ];
    expect(secondAgentRan).toBe(false);
    expect(events.flatMap((e) => getFunctionResponses(e))).toEqual(expectedFrs);
    expect(abortEvents(events)).toHaveLength(1);
    expect(abortEvents(events)[0].content).toBeUndefined();

    const session = (await runner.sessionService.getSession({
      appName: APP,
      userId: USER,
      sessionId: 's_seq_abort',
    }))!;
    expect(session.events.flatMap((e) => getFunctionResponses(e))).toEqual(
      expectedFrs,
    );
  });

  it('preserves completed tool results from both ParallelAgent branches when both finish in-flight tools after abort', async () => {
    const controller = new AbortController();
    let releaseBoth!: () => void;
    const bothStarted = new Promise<void>((resolve) => {
      releaseBoth = resolve;
    });
    let startedCount = 0;
    const markStarted = () => {
      startedCount += 1;
      if (startedCount === 2) {
        releaseBoth();
      }
    };

    const toolA = new FunctionTool({
      name: 'branch_a_tool',
      description: 'Completes first and triggers abort.',
      execute: async () => {
        markStarted();
        await bothStarted;
        controller.abort();
        return {branch: 'A', status: 'done'};
      },
    });
    const toolB = new FunctionTool({
      name: 'branch_b_tool',
      description: 'Completes second after abort.',
      execute: async (_args, toolContext) => {
        markStarted();
        await bothStarted;
        await waitForAbort(toolContext?.abortSignal);
        await new Promise((resolve) => setTimeout(resolve, 25));
        return {branch: 'B', status: 'done'};
      },
    });

    const branchA = new LlmAgent({
      name: 'parallel_branch_a',
      model: new RecordingLlm([
        {
          functionCall: {
            id: 'call_par_a',
            name: 'branch_a_tool',
            args: {},
          },
        },
        'Done A',
      ]),
      tools: [toolA],
    });
    const branchB = new LlmAgent({
      name: 'parallel_branch_b',
      model: new RecordingLlm([
        {
          functionCall: {
            id: 'call_par_b',
            name: 'branch_b_tool',
            args: {},
          },
        },
        'Done B',
      ]),
      tools: [toolB],
    });
    const parallel = new ParallelAgent({
      name: 'two_branch_parallel',
      subAgents: [branchA, branchB],
    });
    const runner = makeRunner(parallel);
    await runner.sessionService.createSession({
      appName: APP,
      userId: USER,
      sessionId: 's_parallel_two_branches',
    });

    const events: Event[] = [];
    for await (const event of runner.runAsync({
      userId: USER,
      sessionId: 's_parallel_two_branches',
      newMessage: {role: 'user', parts: [{text: 'Run both branches'}]},
      abortSignal: controller.signal,
    })) {
      events.push(event);
    }

    const expectedFrs = [
      {
        id: 'call_par_a',
        name: 'branch_a_tool',
        response: {branch: 'A', status: 'done'},
      },
      {
        id: 'call_par_b',
        name: 'branch_b_tool',
        response: {branch: 'B', status: 'done'},
      },
    ];
    expect(events.flatMap((e) => getFunctionResponses(e))).toEqual(
      expect.arrayContaining(expectedFrs),
    );
    expect(events.flatMap((e) => getFunctionResponses(e))).toHaveLength(2);
    expect(abortEvents(events)).toHaveLength(1);
    expect(abortEvents(events)[0].content).toBeUndefined();

    const session = (await runner.sessionService.getSession({
      appName: APP,
      userId: USER,
      sessionId: 's_parallel_two_branches',
    }))!;
    expect(session.events.flatMap((e) => getFunctionResponses(e))).toEqual(
      expect.arrayContaining(expectedFrs),
    );
    expect(session.events.flatMap((e) => getFunctionResponses(e))).toHaveLength(
      2,
    );
  });

  it('seals an aborted AgentTool call as INVOCATION_ABORTED instead of persisting an empty result', async () => {
    const controller = new AbortController();

    class AbortingChildLlm extends BaseLlm {
      constructor() {
        super({model: 'aborting-child'});
      }
      override async *generateContentAsync(): AsyncGenerator<
        LlmResponse,
        void,
        void
      > {
        yield {
          content: {role: 'model', parts: [{text: 'partial work'}]},
          partial: true,
        };
        controller.abort();
        yield {
          content: {role: 'model', parts: [{text: 'after abort'}]},
        };
      }
      override async connect(): Promise<BaseLlmConnection> {
        throw new Error('not implemented');
      }
    }

    const childAgent = new LlmAgent({
      name: 'child_helper',
      model: new AbortingChildLlm(),
    });
    const parentAgent = new LlmAgent({
      name: 'parent_agent',
      model: new RecordingLlm([
        {
          functionCall: {
            id: 'call_agent_tool_1',
            name: 'child_helper',
            args: {request: 'do work'},
          },
        },
        'Should not run',
      ]),
      tools: [new AgentTool({agent: childAgent})],
    });

    const runner = makeRunner(parentAgent);
    await runner.sessionService.createSession({
      appName: APP,
      userId: USER,
      sessionId: 's_agent_tool_abort',
    });

    const events: Event[] = [];
    for await (const event of runner.runAsync({
      userId: USER,
      sessionId: 's_agent_tool_abort',
      newMessage: {role: 'user', parts: [{text: 'Call child agent'}]},
      abortSignal: controller.signal,
    })) {
      events.push(event);
    }

    const expectedFrs = [
      {
        id: 'call_agent_tool_1',
        name: 'child_helper',
        response: {error: ABORT_MESSAGE},
      },
    ];
    expect(events.flatMap((e) => getFunctionResponses(e))).toEqual(expectedFrs);
    const session = (await runner.sessionService.getSession({
      appName: APP,
      userId: USER,
      sessionId: 's_agent_tool_abort',
    }))!;
    expect(session.events.flatMap((e) => getFunctionResponses(e))).toEqual(
      expectedFrs,
    );
  });
});
