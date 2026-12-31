/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {Content} from '@google/genai';
import {describe, expect, it} from 'vitest';
import {createEvent, Event} from '../../src/events/event.js';
import {Runner} from '../../src/runner/runner.js';
import {InMemorySessionService} from '../../src/sessions/in_memory_session_service.js';
import {EdgeItem} from '../../src/workflow/graph.js';
import {node} from '../../src/workflow/node.js';
import {NodeContext} from '../../src/workflow/node_context.js';
import {JoinNode} from '../../src/workflow/nodes/join_node.js';
import {RequestInput} from '../../src/workflow/request_input.js';
import {Workflow} from '../../src/workflow/workflow.js';

const IDS = {userId: 'u1', sessionId: 's1'};

/** Steps that record each execution; the one named `hang` blocks forever. */
function steps(ran: string[], hang?: string) {
  return (name: string) =>
    node(
      async (_ctx: NodeContext, input: unknown) => {
        ran.push(name);
        if (name === hang) {
          await new Promise(() => {});
        }
        return `${JSON.stringify(input)}>${name}`;
      },
      {name},
    );
}

type Build = (step: ReturnType<typeof steps>) => EdgeItem[];

const sequence: Build = (step) => [['START', step('a'), step('b'), step('c')]];
const parallel: Build = (step) => {
  const [a, b, join] = [step('a'), step('b'), new JoinNode({name: 'join'})];
  return [
    ['START', a],
    ['START', b],
    [a, join],
    [b, join],
    [join, step('end')],
  ];
};

async function setup() {
  const sessionService = new InMemorySessionService();
  await sessionService.createSession({appName: 'app', ...IDS});
  const runner = (edges: EdgeItem[]) =>
    new Runner({
      appName: 'app',
      agent: new Workflow({name: 'wf', edges}),
      sessionService,
    });
  return {runner};
}

/** Runs until `stored` outputs arrived, then abandons the run like a crash. */
async function runUntilCrash(runner: Runner, stored: number): Promise<string> {
  const stream = runner.runAsync({
    ...IDS,
    newMessage: {role: 'user', parts: [{text: 'in'}]},
  });
  let last: Event | undefined;
  for (let seen = 0; seen < stored;) {
    const {value} = await stream.next();
    last = value as Event;
    if (last.output !== undefined) seen++;
  }
  // Let the next node start. The generator is not returned: a killed process
  // runs no cleanup.
  void stream.next();
  await new Promise((resolve) => setTimeout(resolve, 20));
  return last!.invocationId;
}

async function lastOutput(events: AsyncIterable<Event>): Promise<unknown> {
  let output: unknown;
  for await (const event of events) {
    output = event.output ?? output;
  }
  return output;
}

describe('resuming a workflow run that stopped before it finished', () => {
  it.each([
    {shape: 'sequence', build: sequence, hang: 'c', stored: 2, reruns: ['c']},
    {
      shape: 'parallel',
      build: parallel,
      hang: 'b',
      stored: 1,
      reruns: ['b', 'end'],
    },
  ])(
    'runs only the unfinished nodes ($shape)',
    async ({build, hang, stored, reruns}) => {
      const {runner} = await setup();
      const invocationId = await runUntilCrash(
        runner(build(steps([], hang))),
        stored,
      );

      const ran: string[] = [];
      const output = await lastOutput(
        runner(build(steps(ran))).runAsync({...IDS, invocationId}),
      );

      expect(ran).toEqual(reruns);
      const clean = await setup();
      expect(output).toEqual(
        await lastOutput(
          clean.runner(build(steps([]))).runAsync({
            ...IDS,
            newMessage: {role: 'user', parts: [{text: 'in'}]},
          }),
        ),
      );
    },
  );

  it('can be resumed again after a second crash', async () => {
    const {runner} = await setup();
    const invocationId = await runUntilCrash(
      runner(sequence(steps([], 'b'))),
      1,
    );
    const second = runner(sequence(steps([], 'c'))).runAsync({
      ...IDS,
      invocationId,
    });
    await second.next();
    void second.next();
    await new Promise((resolve) => setTimeout(resolve, 20));

    const ran: string[] = [];
    await lastOutput(
      runner(sequence(steps(ran))).runAsync({...IDS, invocationId}),
    );
    expect(ran).toEqual(['c']);
  });

  it('ignores the stored result of a node that is no longer in the graph', async () => {
    const {runner} = await setup();
    const invocationId = await runUntilCrash(
      runner(sequence(steps([], 'c'))),
      2,
    );
    const ran: string[] = [];
    const step = steps(ran);
    await lastOutput(
      runner([['START', step('a'), step('renamed'), step('c')]]).runAsync({
        ...IDS,
        invocationId,
      }),
    );
    expect(ran).toEqual(['renamed', 'c']);
  });

  it('still starts from the beginning for a new message', async () => {
    const {runner} = await setup();
    await runUntilCrash(runner(sequence(steps([], 'c'))), 2);
    const ran: string[] = [];
    await lastOutput(
      runner(sequence(steps(ran))).runAsync({
        ...IDS,
        newMessage: {role: 'user', parts: [{text: 'new'}]},
      }),
    );
    expect(ran).toEqual(['a', 'b', 'c']);
  });

  it('refuses a run that a later one followed', async () => {
    const {runner} = await setup();
    const invocationId = await runUntilCrash(
      runner(sequence(steps([], 'c'))),
      2,
    );
    await lastOutput(
      runner(sequence(steps([]))).runAsync({
        ...IDS,
        newMessage: {role: 'user', parts: [{text: 'new'}]},
      }),
    );
    await expect(
      lastOutput(runner(sequence(steps([]))).runAsync({...IDS, invocationId})),
    ).rejects.toThrow('already ran in this session');
  });
});

const text = (value: string): Content => ({
  role: 'user',
  parts: [{text: value}],
});

const reply = (id: string, value: string): Content => ({
  role: 'user',
  parts: [
    {
      functionResponse: {
        id,
        name: 'adk_request_input',
        response: {result: value},
      },
    },
  ],
});

/**
 * A workflow `s0 -> q1 -> s1 -> q2 -> s2` where `q1` and `q2` ask the user.
 * `hang` names a step that blocks forever, like a process killed in it.
 */
async function askingWorkflow(rerunOnResume: boolean, dynamic: boolean) {
  const ran: string[] = [];
  const control: {hang?: string} = {};
  const step = (name: string) =>
    node(
      async () => {
        ran.push(name);
        if (control.hang === name) {
          await new Promise(() => {});
        }
        return name;
      },
      {name},
    );
  const ask = (name: string) =>
    node(
      (ctx: NodeContext) => {
        const answer = ctx.resumeInputs[name];
        ran.push(answer === undefined ? `${name}?` : `${name}=${answer}`);
        return answer === undefined
          ? new RequestInput({interruptId: name, message: name})
          : `${answer}`;
      },
      {name, rerunOnResume},
    );
  const build = () => {
    const nodes = [step('s0'), ask('q1'), step('s1'), ask('q2'), step('s2')];
    return dynamic
      ? new Workflow({
          name: 'wf',
          dynamicEntry: async (ctx: NodeContext, input: unknown) => {
            let value = input;
            for (const child of nodes) {
              const result = await ctx.runNode(child, value);
              if (result.interruptIds.length > 0) return undefined;
              value = result.output;
            }
            return value;
          },
        })
      : new Workflow({name: 'wf', edges: [['START', ...nodes]]});
  };

  const sessionService = new InMemorySessionService();
  await sessionService.createSession({appName: 'app', ...IDS});
  type Turn = Pick<
    Parameters<Runner['runAsync']>[0],
    'newMessage' | 'invocationId' | 'stateDelta'
  >;
  return {
    control,
    /** Runs one turn until it ends or hangs; returns what ran in it. */
    async turn(params: Turn) {
      ran.length = 0;
      const stream = new Runner({
        appName: 'app',
        agent: build(),
        sessionService,
      }).runAsync({...IDS, ...params});
      const hung = Symbol('hung');
      for (;;) {
        const next = await Promise.race([
          stream.next(),
          new Promise<typeof hung>((resolve) =>
            setTimeout(() => resolve(hung), 50),
          ),
        ]);
        if (next === hung || next.done) break;
      }
      const session = await sessionService.getSession({
        appName: 'app',
        ...IDS,
      });
      return {
        ran: [...ran],
        invocationId: session!.events.filter((e) => e.invocationId).at(-1)!
          .invocationId,
      };
    },
  };
}

describe.each([
  {rerunOnResume: true, dynamic: false},
  {rerunOnResume: false, dynamic: false},
  {rerunOnResume: true, dynamic: true},
  {rerunOnResume: false, dynamic: true},
])(
  'resuming by id a run that asks the user (rerunOnResume: $rerunOnResume, dynamic: $dynamic)',
  ({rerunOnResume, dynamic}) => {
    const answered = (id: string, value: string) =>
      rerunOnResume ? [`${id}=${value}`] : [];

    it('keeps waiting when only a state update comes with the id', async () => {
      const {turn} = await askingWorkflow(rerunOnResume, dynamic);
      const {invocationId} = await turn({newMessage: text('in')});

      const resumed = await turn({invocationId, stateDelta: {key: 'value'}});
      expect(resumed.ran).toEqual([]);

      const next = await turn({newMessage: reply('q1', 'A')});
      expect(next.ran).toEqual([...answered('q1', 'A'), 's1', 'q2?']);
    });

    it.each([
      {kind: 'plain text', message: text('A')},
      {kind: 'a function response', message: reply('q1', 'A')},
    ])('does not run an answered node again after $kind', async ({message}) => {
      const {turn} = await askingWorkflow(rerunOnResume, dynamic);
      await turn({newMessage: text('in')});
      const {ran, invocationId} = await turn({newMessage: message});
      expect(ran).toEqual([...answered('q1', 'A'), 's1', 'q2?']);

      expect((await turn({invocationId})).ran).toEqual([]);
      if (message.parts![0].functionResponse) {
        const last = await turn({newMessage: reply('q2', 'B')});
        expect(last.ran.at(-1)).toBe('s2');
        expect(last.ran).not.toContain('q2?');
      }
    });

    it.each([
      {kind: 'plain text', message: text('A')},
      {kind: 'a function response', message: reply('q1', 'A')},
    ])('continues a turn that crashed after $kind', async ({message}) => {
      const {turn, control} = await askingWorkflow(rerunOnResume, dynamic);
      await turn({newMessage: text('in')});
      control.hang = 's1';
      const {invocationId} = await turn({newMessage: message});

      control.hang = undefined;
      const resumed = await turn({invocationId});
      expect(resumed.ran).toEqual(['s1', 'q2?']);
    });

    it('refuses a run followed by one that stored only its message', async () => {
      const {turn, control} = await askingWorkflow(rerunOnResume, dynamic);
      control.hang = 's0';
      const first = await turn({newMessage: text('one')});
      const second = await turn({newMessage: text('two')});
      expect(second.invocationId).not.toBe(first.invocationId);

      control.hang = undefined;
      await expect(turn({invocationId: first.invocationId})).rejects.toThrow(
        'already ran in this session',
      );
      const resumed = await turn({invocationId: second.invocationId});
      expect(resumed.ran).toEqual(['s0', 'q1?']);
    });
  },
);

describe('resuming by id a run that loops back', () => {
  it.each([
    {crashIn: 'draft', answers: ['revise'], reruns: ['draft', 'review?']},
    {crashIn: 'send', answers: ['revise', 'approve'], reruns: ['send']},
  ])(
    'matches each stored result to its own pass (crash in $crashIn)',
    async ({crashIn, answers, reruns}) => {
      const ran: string[] = [];
      const control: {hang?: string} = {};
      const step = (name: string) =>
        node(
          async () => {
            ran.push(name);
            if (control.hang === name) {
              await new Promise(() => {});
            }
            return name;
          },
          {name},
        );
      const review = node(
        (ctx: NodeContext) => {
          const answer = ctx.resumeInputs['review'];
          ran.push(answer === undefined ? 'review?' : `review=${answer}`);
          return answer === undefined
            ? new RequestInput({interruptId: 'review', message: 'ok?'})
            : createEvent({route: `${answer}`});
        },
        {name: 'review', rerunOnResume: true},
      );
      const {runner} = await setup();
      const build = () => {
        const [draft, send] = [step('draft'), step('send')];
        return runner([
          ['START', draft, review],
          [review, {revise: draft, approve: send}],
        ]);
      };

      await lastOutput(build().runAsync({...IDS, newMessage: text('in')}));
      for (const answer of answers.slice(0, -1)) {
        await lastOutput(
          build().runAsync({...IDS, newMessage: reply('review', answer)}),
        );
      }
      control.hang = crashIn;
      const stream = build().runAsync({
        ...IDS,
        newMessage: reply('review', answers.at(-1)!),
      });
      const {value} = await stream.next();
      void stream.next();
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(ran.at(-1)).toBe(crashIn);

      control.hang = undefined;
      ran.length = 0;
      await lastOutput(
        build().runAsync({
          ...IDS,
          invocationId: (value as Event).invocationId,
        }),
      );
      expect(ran).toEqual(reruns);
    },
  );
});

describe('resuming by id a second pass that paused', () => {
  /** draft -> review, draft -> lint; a revise answer goes back to draft. */
  function build(
    runner: (edges: EdgeItem[]) => Runner,
    ran: string[],
    control: {hang?: boolean},
    review: ReturnType<typeof node>,
    decide?: ReturnType<typeof node>,
  ) {
    let lints = 0;
    const step = (name: string) =>
      node(
        () => {
          ran.push(name);
          return name;
        },
        {name},
      );
    const lint = node(
      async () => {
        ran.push('lint');
        if (control.hang && ++lints === 1) {
          await new Promise(() => {});
        }
        return 'lint';
      },
      {name: 'lint'},
    );
    const [draft, send] = [step('draft'), step('send')];
    const router = decide ?? review;
    return runner([
      ['START', draft, review],
      [draft, lint],
      ...(decide ? ([[review, decide]] as EdgeItem[]) : []),
      [router, {revise: draft, approve: send}],
    ]);
  }

  it.each([
    {
      ids: 'a new id',
      reuse: false,
      rerunOnResume: false,
      by: 'function response',
    },
    {ids: 'a new id', reuse: false, rerunOnResume: false, by: 'plain text'},
    {
      ids: 'a new id',
      reuse: false,
      rerunOnResume: true,
      by: 'function response',
    },
    {ids: 'a new id', reuse: false, rerunOnResume: true, by: 'plain text'},
    {
      ids: 'a reused id',
      reuse: true,
      rerunOnResume: false,
      by: 'function response',
    },
    {ids: 'a reused id', reuse: true, rerunOnResume: false, by: 'plain text'},
    {
      ids: 'a reused id',
      reuse: true,
      rerunOnResume: true,
      by: 'function response',
    },
    {ids: 'a reused id', reuse: true, rerunOnResume: true, by: 'plain text'},
  ])(
    'waits again and finishes the pass ($ids, $by, rerunOnResume $rerunOnResume)',
    async ({reuse, rerunOnResume, by}) => {
      const ran: string[] = [];
      const control: {hang?: boolean} = {};
      let asked = 0;
      const ask = () => {
        ran.push('review?');
        asked++;
        return new RequestInput({
          interruptId: reuse ? 'review' : `review${asked}`,
          message: 'ok?',
        });
      };
      const review = rerunOnResume
        ? node(
            (ctx: NodeContext) => {
              const answer = Object.values(ctx.resumeInputs)[0];
              if (answer === undefined) return ask();
              ran.push(`review=${answer}`);
              return createEvent({route: `${answer}`});
            },
            {name: 'review', rerunOnResume},
          )
        : node(ask, {name: 'review', rerunOnResume});
      const decide = rerunOnResume
        ? undefined
        : node(
            (_ctx: NodeContext, input: unknown) => {
              ran.push(`decide=${input}`);
              return createEvent({route: `${input}`});
            },
            {name: 'decide'},
          );
      const {runner} = await setup();
      const make = () => build(runner, ran, control, review, decide);

      await lastOutput(make().runAsync({...IDS, newMessage: text('in')}));
      expect(ran.sort()).toEqual(['draft', 'lint', 'review?']);

      // The second turn: revise, then a second question while lint hangs.
      control.hang = true;
      ran.length = 0;
      const stream = make().runAsync({
        ...IDS,
        newMessage:
          by === 'plain text'
            ? text('revise')
            : reply(reuse ? 'review' : 'review1', 'revise'),
      });
      let invocationId = '';
      for (;;) {
        const {value} = await stream.next();
        invocationId = (value as Event).invocationId || invocationId;
        if ((value as Event).longRunningToolIds?.length) break;
      }
      void stream.next();
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(ran).toContain('lint');

      control.hang = false;
      ran.length = 0;
      await lastOutput(make().runAsync({...IDS, invocationId}));
      expect(ran).toEqual(['lint']);
    },
  );
});
