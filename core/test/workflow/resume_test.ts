/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import type {Part} from '@google/genai';
import {describe, expect, it} from 'vitest';
import {z} from 'zod/v4';
import {
  createEvent,
  Event,
  transformToCamelCaseEvent,
  transformToSnakeCaseEvent,
} from '../../src/events/event.js';
import {createEventActions} from '../../src/events/event_actions.js';
import {Runner} from '../../src/runner/runner.js';
import {InMemorySessionService} from '../../src/sessions/in_memory_session_service.js';
import {node} from '../../src/workflow/node.js';
import {NodeContext} from '../../src/workflow/node_context.js';
import {RequestInput} from '../../src/workflow/request_input.js';
import {
  createRequestInputEvent,
  createRequestInputResponse,
  hasRequestInputFunctionCall,
} from '../../src/workflow/utils/hitl_utils.js';
import {
  isFastForwardable,
  reconstructNodeStates,
  type RehydratedNode,
  waitingInterrupts,
} from '../../src/workflow/utils/rehydration_utils.js';
import {Workflow} from '../../src/workflow/workflow.js';
import {driveWorkflow} from './test_helpers.js';

describe('Phase 5b — rehydration utility', () => {
  it('reconstructs completed outputs and unresolved interrupts', () => {
    const events: Event[] = [
      createEvent({author: 'a', nodeInfo: {path: 'wf.a'}, output: 'A(x)'}),
      createEvent({
        author: 'gate',
        nodeInfo: {path: 'wf.gate'},
        content: {
          role: 'model',
          parts: [{functionCall: {name: 'adk_request_input', id: 'gate-1'}}],
        },
        longRunningToolIds: ['gate-1'],
      }),
    ];
    const states = reconstructNodeStates(events);

    expect(states.get('a')?.output).toBe('A(x)');
    expect(isFastForwardable(states.get('a')!)).toBe(true);
    expect([...states.get('gate')!.interruptIds]).toEqual(['gate-1']);
    // gate has no output and an unresolved interrupt -> not fast-forwardable.
    expect(isFastForwardable(states.get('gate')!)).toBe(false);
  });

  it('resolves an interrupt from a user function response', () => {
    const events: Event[] = [
      createEvent({
        author: 'gate',
        nodeInfo: {path: 'wf.gate'},
        longRunningToolIds: ['gate-1'],
      }),
      createEvent({
        author: 'user',
        content: {
          role: 'user',
          parts: [
            {
              functionResponse: {
                id: 'gate-1',
                name: 'adk_request_input',
                response: {result: 'approved'},
              },
            },
          ],
        },
      }),
    ];
    const states = reconstructNodeStates(events);
    expect(states.get('gate')?.resolvedResponses.get('gate-1')).toBe(
      'approved',
    );
  });

  describe('a reply checked against the schema its interrupt declared', () => {
    /** An interrupt that asked for `{userResponse: string}`, and a reply to it. */
    function eventsWithReply(response: Record<string, unknown>): Event[] {
      const interrupt = createRequestInputEvent(
        new RequestInput({
          interruptId: 'gate-1',
          responseSchema: z.object({userResponse: z.string()}),
        }),
      );
      interrupt.author = 'gate';
      interrupt.nodeInfo = {path: 'wf.gate'};
      return [
        interrupt,
        createEvent({
          author: 'user',
          content: {
            role: 'user',
            parts: [
              {
                functionResponse: {
                  id: 'gate-1',
                  name: 'adk_request_input',
                  response,
                },
              },
            ],
          },
        }),
      ];
    }

    it('resolves a reply in the declared shape', () => {
      const states = reconstructNodeStates(
        eventsWithReply({userResponse: 'yes'}),
      );

      expect(states.get('gate')?.resolvedResponses.get('gate-1')).toEqual({
        userResponse: 'yes',
      });
    });

    it('resolves a free-text reply wrapped as {result: …}', () => {
      const states = reconstructNodeStates(
        eventsWithReply({result: 'museum and lunch'}),
      );

      expect(states.get('gate')?.resolvedResponses.get('gate-1')).toBe(
        'museum and lunch',
      );
    });

    it('hands a numeric-looking reply to a string interrupt back as text', () => {
      // "42" answering a z.string() interrupt used to unwrap to the number 42,
      // which crashed the node on its first string method and left the session
      // unable to resume. Every JSON literal did the same.
      const interrupt = createRequestInputEvent(
        new RequestInput({interruptId: 'gate-1', responseSchema: z.string()}),
      );
      interrupt.author = 'gate';
      interrupt.nodeInfo = {path: 'wf.gate'};

      for (const text of ['42', 'true', 'null', '1e3']) {
        const states = reconstructNodeStates([
          interrupt,
          createEvent({
            author: 'user',
            content: {
              role: 'user',
              parts: [
                {
                  functionResponse: {
                    id: 'gate-1',
                    name: 'adk_request_input',
                    response: {result: text},
                  },
                },
              ],
            },
          }),
        ]);

        expect(states.get('gate')?.resolvedResponses.get('gate-1')).toBe(text);
      }
    });

    it('rejects the wrong envelope instead of passing it to the next node', () => {
      // `{response: x}` is not the `{result: x}` envelope, so it is not
      // unwrapped; before this check it reached the successor whole and
      // surfaced downstream as a stringified "[object Object]".
      expect(() =>
        reconstructNodeStates(eventsWithReply({response: '21'})),
      ).toThrow(/reply to interrupt 'gate-1' does not match/i);
    });

    describe('after a rejected reply', () => {
      /** A rejected reply, followed by whatever the user tried next. */
      function eventsWithRetry(retry: Event): Event[] {
        return [...eventsWithReply({response: '21'}), retry];
      }

      it('stops rejecting once the turn that carried it has passed', () => {
        // The reply stays in the session for good. Re-throwing on every replay
        // is what used to make one malformed answer end the session.
        const retry = createEvent({
          author: 'user',
          content: {role: 'user', parts: [{text: 'museum and lunch'}]},
        });

        expect(() =>
          reconstructNodeStates(eventsWithRetry(retry)),
        ).not.toThrow();
      });

      it('leaves the interrupt unresolved, so the next answer still lands', () => {
        const retry = createEvent({
          author: 'user',
          content: {role: 'user', parts: [{text: 'museum and lunch'}]},
        });

        const gate = reconstructNodeStates(eventsWithRetry(retry)).get('gate');

        expect(gate?.interruptIds.has('gate-1')).toBe(true);
        expect(gate?.resolvedResponses.has('gate-1')).toBe(false);
      });

      it('accepts a corrected structured reply for the same interrupt', () => {
        const retry = createEvent({
          author: 'user',
          content: {
            role: 'user',
            parts: [
              {
                functionResponse: {
                  id: 'gate-1',
                  name: 'adk_request_input',
                  response: {userResponse: 'museum and lunch'},
                },
              },
            ],
          },
        });

        const states = reconstructNodeStates(eventsWithRetry(retry));

        expect(states.get('gate')?.resolvedResponses.get('gate-1')).toEqual({
          userResponse: 'museum and lunch',
        });
      });
    });
  });

  it('recovers structured output and interrupt input after a DB serialization round-trip', () => {
    const events: Event[] = [
      createEvent({
        author: 'lookup',
        nodeInfo: {path: 'wf.lookup'},
        output: {cityName: 'Paris', timeInfo: '10:10 AM'},
      }),
      createEvent({
        author: 'gate',
        nodeInfo: {path: 'wf.gate'},
        longRunningToolIds: ['gate-1'],
        // The engine stashes the waiting node's original input here so it
        // re-runs with it on resume (see node_runner runOnce).
        actions: createEventActions({
          agentState: {input: {userId: 42, requestedItems: ['a', 'b']}},
        }),
      }),
    ];

    // Simulate what a persistent (DB/Vertex) session store does on write+read:
    // snake_case on save, camelCase on load. Without the preserve-list fix this
    // mangles the arbitrary output/agentState keys.
    const persisted = events.map(
      (e) => transformToCamelCaseEvent(transformToSnakeCaseEvent(e)) as Event,
    );

    const states = reconstructNodeStates(persisted);
    expect(states.get('lookup')?.output).toEqual({
      cityName: 'Paris',
      timeInfo: '10:10 AM',
    });
    expect(states.get('gate')?.input).toEqual({
      userId: 42,
      requestedItems: ['a', 'b'],
    });
  });

  it('scopes reconstruction to direct children so nested same-named nodes do not collide', () => {
    const events: Event[] = [
      createEvent({nodeInfo: {path: 'root.process'}, output: 'OUTER'}),
      createEvent({nodeInfo: {path: 'root.inner.process'}, output: 'INNER'}),
    ];
    const outer = reconstructNodeStates(events, 'root');
    const inner = reconstructNodeStates(events, 'root.inner');
    expect(outer.get('process')?.output).toBe('OUTER');
    expect(inner.get('process')?.output).toBe('INNER');
    // The outer scope must not absorb the nested (grandchild) node.
    expect(outer.size).toBe(1);
  });

  it('keys by leaf name when no parent path is given (utility mode)', () => {
    const events: Event[] = [
      createEvent({nodeInfo: {path: 'wf.a'}, output: 'A'}),
    ];
    expect(reconstructNodeStates(events).get('a')?.output).toBe('A');
  });

  it.each(['constructor', 'toString', '__proto__', 'hasOwnProperty'])(
    'treats inherited Object.prototype key %s as unanswered in waitingInterrupts',
    (interruptId) => {
      const prior: RehydratedNode = {
        interruptIds: new Set([interruptId]),
        resolvedResponses: new Map(),
      };

      expect(waitingInterrupts(prior, false, {})).toEqual([interruptId]);
      expect(waitingInterrupts(prior, true, {})).toEqual([interruptId]);

      const ownUndefined: Record<string, unknown> = {};
      Object.defineProperty(ownUndefined, interruptId, {
        value: undefined,
        enumerable: true,
        configurable: true,
      });
      expect(waitingInterrupts(prior, false, ownUndefined)).toEqual([
        interruptId,
      ]);

      const ownAnswered: Record<string, unknown> = {};
      Object.defineProperty(ownAnswered, interruptId, {
        value: 'approved',
        enumerable: true,
        configurable: true,
      });
      expect(waitingInterrupts(prior, false, ownAnswered)).toBeUndefined();
    },
  );
});

describe('Phase 5b — a reply that answers no open interrupt', () => {
  /** An interrupt raised by `gate`, as a node event would record it. */
  function raised(interruptId: string): Event {
    return createEvent({
      author: 'gate',
      nodeInfo: {path: 'wf.gate'},
      longRunningToolIds: [interruptId],
    });
  }

  /** A user turn replying to `interruptId`. */
  function reply(interruptId: string, result: unknown): Event {
    return createEvent({
      author: 'user',
      content: {
        role: 'user',
        parts: [
          {
            functionResponse: {
              id: interruptId,
              name: 'adk_request_input',
              response: {result},
            },
          },
        ],
      },
    });
  }

  it('refuses an id that names no interrupt, naming what is waiting', () => {
    expect(() =>
      reconstructNodeStates([raised('gate-1'), reply('no-such-interrupt', 21)]),
    ).toThrow(/'no-such-interrupt'.*does not match any interrupt.*'gate-1'/s);
  });

  it('leaves the real interrupt answerable after refusing one', () => {
    const states = reconstructNodeStates([
      raised('gate-1'),
      reply('no-such-interrupt', 21),
      reply('gate-1', 'yes'),
    ]);

    expect(states.get('gate')?.resolvedResponses.get('gate-1')).toBe('yes');
  });

  it('refuses a reply to an interrupt that is already answered', () => {
    expect(() =>
      reconstructNodeStates([
        raised('gate-1'),
        reply('gate-1', 'yes'),
        reply('gate-1', 'no'),
      ]),
    ).toThrow(/'gate-1' has already been answered/);
  });

  it('accepts a second answer once the node has asked again', () => {
    const states = reconstructNodeStates([
      raised('gate-1'),
      reply('gate-1', 'shorter'),
      raised('gate-1'),
      reply('gate-1', 'approve'),
    ]);

    expect(states.get('gate')?.resolvedResponses.get('gate-1')).toBe('approve');
  });

  it('stops refusing once the turn that carried the bad reply has passed', () => {
    expect(() =>
      reconstructNodeStates([
        raised('gate-1'),
        reply('no-such-interrupt', 21),
        createEvent({
          author: 'user',
          content: {role: 'user', parts: [{text: 'yes'}]},
        }),
      ]),
    ).not.toThrow();
  });

  it('ignores an ordinary tool response that is not an interrupt reply', () => {
    const toolResponse = createEvent({
      author: 'user',
      content: {
        role: 'user',
        parts: [
          {
            functionResponse: {
              id: 'call-1',
              name: 'get_weather',
              response: {result: 'sunny'},
            },
          },
        ],
      },
    });

    expect(() =>
      reconstructNodeStates([raised('gate-1'), toolResponse]),
    ).not.toThrow();
  });
});

describe('Phase 5b — HITL resume via the Runner', () => {
  it.each([
    {resultSchema: z.string(), reply: {result: 'approved'}},
    {
      resultSchema: z.object({approved: z.boolean()}),
      reply: {result: {approved: true}},
    },
  ])(
    'passes the declared result field to the next node for $reply',
    async ({resultSchema, reply}) => {
      const gate = node(
        () =>
          new RequestInput({
            interruptId: 'gate-1',
            responseSchema: z.object({result: resultSchema}),
          }),
        {name: 'gate'},
      );
      const next = node((_ctx, input) => input, {name: 'next'});
      const agent = new Workflow({
        name: 'resume_wf',
        edges: [['START', gate, next]],
      });
      const scope = {appName: 'test_app', userId: 'u1'};
      const sessionService = new InMemorySessionService();
      const session = await sessionService.createSession(scope);
      const runner = new Runner({
        appName: scope.appName,
        agent,
        sessionService,
      });

      async function send(parts: Part[]): Promise<Event[]> {
        const events: Event[] = [];
        for await (const event of runner.runAsync({
          userId: scope.userId,
          sessionId: session.id,
          newMessage: {role: 'user', parts},
        })) {
          events.push(event);
        }
        return events;
      }

      expect(
        (await send([{text: 'start'}])).some(hasRequestInputFunctionCall),
      ).toBe(true);
      const resumed = await send([createRequestInputResponse('gate-1', reply)]);
      expect(resumed.find((event) => event.author === 'next')?.output).toEqual(
        reply,
      );
    },
  );

  it('resumes an interrupted workflow without re-running completed nodes', async () => {
    let aRuns = 0;
    const a = node(
      (_c: NodeContext, input: unknown) => {
        aRuns++;
        return `A(${input})`;
      },
      {name: 'a'},
    );
    // A single-node HITL gate that RE-RUNS on resume to read its answer from
    // ctx.resumeInputs. In the faithful (Python) model this is rerun_on_resume=
    // true; the default (false) is the two-node pattern where the node does not
    // re-run and its output becomes the resume value.
    const gate = node(
      (ctx: NodeContext, input: unknown) => {
        const answer = ctx.resumeInputs['gate-1'];
        if (answer === undefined) {
          return new RequestInput({interruptId: 'gate-1', message: 'approve?'});
        }
        return `${input}|${answer}`;
      },
      {name: 'gate', rerunOnResume: true},
    );
    const c = node((_c: NodeContext, input: unknown) => `C(${input})`, {
      name: 'c',
    });
    const wf = new Workflow({
      name: 'resume_wf',
      edges: [['START', a, gate, c]],
    });

    const agent = wf;
    const sessionService = new InMemorySessionService();
    const session = await sessionService.createSession({
      appName: 'test_app',
      userId: 'u1',
    });
    const runner = new Runner({appName: 'test_app', agent, sessionService});

    // --- Turn 1: run until the gate interrupts ---
    const turn1: Event[] = [];
    for await (const event of runner.runAsync({
      userId: 'u1',
      sessionId: session.id,
      newMessage: {role: 'user', parts: [{text: 'x'}]},
    })) {
      turn1.push(event);
    }
    expect(aRuns).toBe(1);
    expect(turn1.some(hasRequestInputFunctionCall)).toBe(true);
    // c must not have produced output yet.
    expect(turn1.some((e) => e.output === 'C(A(x)|approved)')).toBe(false);

    // --- Turn 2: provide the interrupt response and resume ---
    const turn2: Event[] = [];
    for await (const event of runner.runAsync({
      userId: 'u1',
      sessionId: session.id,
      newMessage: {
        role: 'user',
        parts: [
          {
            functionResponse: {
              id: 'gate-1',
              name: 'adk_request_input',
              response: {result: 'approved'},
            },
          },
        ],
      },
    })) {
      turn2.push(event);
    }

    // A was fast-forwarded (cached), NOT re-executed.
    expect(aRuns).toBe(1);
    // The workflow resumed through the gate and completed at c.
    expect(turn2.some((e) => e.output === 'C(A(x)|approved)')).toBe(true);
  });

  it('re-runs a supervisor whose child interrupted on its ORIGINAL input', async () => {
    const supervisorInputs: unknown[] = [];

    const worker = node(
      (ctx: NodeContext, item: unknown) => {
        if (item !== 'beta') {
          return `${item}:auto`;
        }
        const answer = ctx.resumeInputs['approve-beta'];
        if (answer === undefined) {
          return new RequestInput({
            interruptId: 'approve-beta',
            message: 'approve beta?',
          });
        }
        return `beta:${answer}`;
      },
      {name: 'worker', rerunOnResume: true},
    );
    const supervisor = node(
      async (ctx: NodeContext, input: unknown) => {
        supervisorInputs.push(input);
        const items = String(input)
          .split(',')
          .map((item) => item.trim());
        const results: unknown[] = [];
        for (const item of items) {
          const run = await ctx.runNode(worker, item, {runId: `item-${item}`});
          if (run.interruptIds.length > 0) {
            return undefined;
          }
          results.push(run.output);
        }
        return results.join('|');
      },
      {name: 'supervisor', rerunOnResume: true},
    );
    const wf = new Workflow({
      name: 'supervisor_wf',
      edges: [['START', supervisor]],
    });

    const sessionService = new InMemorySessionService();
    const session = await sessionService.createSession({
      appName: 'test_app',
      userId: 'u1',
    });
    const runner = new Runner({
      appName: 'test_app',
      agent: wf,
      sessionService,
    });

    // --- Turn 1: beta stops to ask ---
    const turn1: Event[] = [];
    for await (const event of runner.runAsync({
      userId: 'u1',
      sessionId: session.id,
      newMessage: {role: 'user', parts: [{text: 'alpha, beta, gamma'}]},
    })) {
      turn1.push(event);
    }
    expect(turn1.some(hasRequestInputFunctionCall)).toBe(true);
    expect(supervisorInputs).toEqual(['alpha, beta, gamma']);

    // --- Turn 2: the human answers ---
    const turn2: Event[] = [];
    for await (const event of runner.runAsync({
      userId: 'u1',
      sessionId: session.id,
      newMessage: {
        role: 'user',
        parts: [
          {
            functionResponse: {
              id: 'approve-beta',
              name: 'adk_request_input',
              response: {result: 'yes'},
            },
          },
        ],
      },
    })) {
      turn2.push(event);
    }

    expect(supervisorInputs).toEqual([
      'alpha, beta, gamma',
      'alpha, beta, gamma',
    ]);
    expect(
      turn2.some((e) => e.output === 'alpha:auto|beta:yes|gamma:auto'),
    ).toBe(true);
  });

  it.each(['constructor', 'toString', '__proto__'])(
    'does not resolve an unanswered rerunOnResume=false interrupt named %s from Object.prototype',
    async (interruptId) => {
      let afterTargetRuns = 0;

      const askTarget = node(
        () => new RequestInput({interruptId, message: 'confirm?'}),
        {name: 'askTarget', rerunOnResume: false},
      );
      const afterTarget = node(
        (_c: NodeContext, input: unknown) => {
          afterTargetRuns++;
          return `resolved:${String(input)}`;
        },
        {name: 'afterTarget'},
      );
      const askOther = node(
        () => new RequestInput({interruptId: 'other-gate', message: 'other?'}),
        {name: 'askOther', rerunOnResume: false},
      );
      const afterOther = node(
        (_c: NodeContext, input: unknown) => `other:${String(input)}`,
        {name: 'afterOther'},
      );
      const wf = new Workflow({
        name: 'protoInterruptWf',
        edges: [
          ['START', [askTarget, askOther]],
          [askTarget, afterTarget],
          [askOther, afterOther],
        ],
      });

      const sessionService = new InMemorySessionService();
      const session = await sessionService.createSession({
        appName: 'test-app',
        userId: 'u1',
      });
      const runner = new Runner({
        appName: 'test-app',
        agent: wf,
        sessionService,
      });

      for await (const _event of runner.runAsync({
        userId: 'u1',
        sessionId: session.id,
        newMessage: {role: 'user', parts: [{text: 'start'}]},
      })) {
        // drain turn 1
      }

      const turn2: Event[] = [];
      for await (const event of runner.runAsync({
        userId: 'u1',
        sessionId: session.id,
        newMessage: {
          role: 'user',
          parts: [
            {
              functionResponse: {
                id: 'other-gate',
                name: 'adk_request_input',
                response: {result: 'ok'},
              },
            },
          ],
        },
      })) {
        turn2.push(event);
      }

      expect(afterTargetRuns).toBe(0);
      expect(turn2.some((e) => e.author === 'afterTarget')).toBe(false);
    },
  );

  it('resolves an answered __proto__ interrupt without mutating ctx.resumeInputs prototype', async () => {
    let observedProto: unknown;
    let observedPollutedIn = false;
    let observedOwnProto = false;
    let observedInput: unknown;

    const ask = node(
      () => new RequestInput({interruptId: '__proto__', message: 'confirm?'}),
      {name: 'ask', rerunOnResume: false},
    );
    const after = node(
      (ctx: NodeContext, input: unknown) => {
        observedProto = Object.getPrototypeOf(ctx.resumeInputs);
        observedPollutedIn = 'polluted' in ctx.resumeInputs;
        observedOwnProto = Object.hasOwn(ctx.resumeInputs, '__proto__');
        observedInput = input;
        return 'done';
      },
      {name: 'after'},
    );
    const wf = new Workflow({
      name: 'protoAnswerWf',
      edges: [['START', ask, after]],
    });

    const sessionService = new InMemorySessionService();
    const session = await sessionService.createSession({
      appName: 'test-app',
      userId: 'u1',
    });
    const runner = new Runner({
      appName: 'test-app',
      agent: wf,
      sessionService,
    });

    for await (const _event of runner.runAsync({
      userId: 'u1',
      sessionId: session.id,
      newMessage: {role: 'user', parts: [{text: 'start'}]},
    })) {
      // drain turn 1
    }

    const turn2: Event[] = [];
    for await (const event of runner.runAsync({
      userId: 'u1',
      sessionId: session.id,
      newMessage: {
        role: 'user',
        parts: [
          {
            functionResponse: {
              id: '__proto__',
              name: 'adk_request_input',
              response: {result: {polluted: true}},
            },
          },
        ],
      },
    })) {
      turn2.push(event);
    }

    expect([Object.prototype, null]).toContain(observedProto);
    expect(observedPollutedIn).toBe(false);
    expect(observedOwnProto).toBe(true);
    expect(observedInput).toEqual({polluted: true});
    expect(turn2.some((e) => e.output === 'done')).toBe(true);
  });

  it('keeps ctx.resumeInputs prototype consistent across repeat node activations', async () => {
    let runs = 0;
    const observedProtos: unknown[] = [];

    const loopNode = node(
      (ctx: NodeContext) => {
        runs++;
        observedProtos.push(Object.getPrototypeOf(ctx.resumeInputs));
        if (runs === 1) {
          return createEvent({route: 'again', output: 'first'});
        }
        return createEvent({route: 'done', output: 'second'});
      },
      {name: 'loopNode'},
    );
    const finish = node((_c: NodeContext, input: unknown) => input, {
      name: 'finish',
    });
    const wf = new Workflow({
      name: 'repeatActivationWf',
      edges: [
        ['START', loopNode],
        [loopNode, {again: loopNode, done: finish}],
      ],
    });

    const sessionService = new InMemorySessionService();
    const session = await sessionService.createSession({
      appName: 'test-app',
      userId: 'u1',
    });
    const runner = new Runner({
      appName: 'test-app',
      agent: wf,
      sessionService,
    });

    const events: Event[] = [];
    for await (const event of runner.runAsync({
      userId: 'u1',
      sessionId: session.id,
      newMessage: {role: 'user', parts: [{text: 'go'}]},
    })) {
      events.push(event);
    }

    expect(runs).toBe(2);
    expect(observedProtos).toEqual([null, null]);
    expect(events.some((e) => e.output === 'second')).toBe(true);

    runs = 0;
    observedProtos.length = 0;
    const nullResumeInputs: Record<string, unknown> = Object.create(null);
    const nullProtoResult = await driveWorkflow(wf, 'go', {
      resumeInputs: nullResumeInputs,
    });

    expect(runs).toBe(2);
    expect(observedProtos).toEqual([null, null]);
    expect(nullProtoResult.events.some((e) => e.output === 'second')).toBe(
      true,
    );
  });
});
