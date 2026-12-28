/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {describe, expect, it} from 'vitest';
import {Event} from '../../src/events/event.js';
import {Runner} from '../../src/runner/runner.js';
import {InMemorySessionService} from '../../src/sessions/in_memory_session_service.js';
import {EdgeItem} from '../../src/workflow/graph.js';
import {node} from '../../src/workflow/node.js';
import {NodeContext} from '../../src/workflow/node_context.js';
import {JoinNode} from '../../src/workflow/nodes/join_node.js';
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
