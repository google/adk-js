/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  type Answer,
  BaseClassifier,
  type ChoiceAnswer,
  type ClassifierInput,
  ClassifierNode,
  type ClassifierNodeConfig,
  type ClassifierRequest,
  type ClassifierResponse,
  createBinary,
  createBinaryAnswer,
  createChoice,
  createChoiceAnswer,
  createClassifierResponse,
  createRefusalAnswer,
  createScore,
  createScoreAnswer,
  isAnswer,
  isBinaryAnswer,
  isChoiceAnswer,
  isClassifierNode,
  isRefusalAnswer,
  LlmClassifier,
  type Question,
  type QuestionsProvider,
  type RouteSelector,
} from '@google/adk/labs/classifiers';
import {createUserContent} from '@google/genai';
import {describe, expect, it} from 'vitest';
import {isClassifierContentInput} from '../../src/classifiers/types.js';
import {
  createEvent,
  DEFAULT_ROUTE,
  Edge,
  getClientLabels,
  InMemoryRunner,
  InputValidationError,
  isWorkflowDataError,
  LlmRequest,
  LlmResponse,
  NodeSchemaValidationError,
  ReadonlyContext,
  type RouteValue,
  START,
  Workflow,
  WorkflowDataError,
} from '../../src/index.js';
import {BaseLlm} from '../../src/models/base_llm.js';
import {BaseLlmConnection} from '../../src/models/base_llm_connection.js';
import {classifierClientLabel} from '../../src/utils/client_labels.js';
import {createIc, driveWorkflow, FnNode} from '../workflow/test_helpers.js';

const TRIAGE = createChoice({
  instructions: 'Route this ticket.',
  criteria: {billing: 'Invoices or refunds', technical: 'Bugs'},
});

interface RecordedCall {
  readonly input: ClassifierInput;
  readonly questions: Readonly<Record<string, Question>>;
  readonly clientLabels: readonly string[];
}

class FixedClassifier extends BaseClassifier {
  readonly calls: RecordedCall[] = [];
  private readonly fixedAnswers?: Answer | Readonly<Record<string, Answer>>;

  constructor(answers?: Answer | Readonly<Record<string, Answer>>) {
    super({model: 'fixed'});
    this.fixedAnswers = answers;
  }

  protected override async classifyImpl({
    input,
    questions,
  }: ClassifierRequest): Promise<ClassifierResponse> {
    this.calls.push({
      input,
      questions: {...questions},
      clientLabels: getClientLabels(),
    });
    const answers: Record<string, Answer> = {};
    if (isAnswer(this.fixedAnswers)) {
      for (const name of Object.keys(questions)) {
        answers[name] = this.fixedAnswers;
      }
    } else if (this.fixedAnswers !== undefined) {
      for (const name of Object.keys(questions)) {
        if (Object.hasOwn(this.fixedAnswers, name)) {
          answers[name] = this.fixedAnswers[name];
        }
      }
    }
    return createClassifierResponse({
      modelVersion: this.name,
      answers,
    });
  }
}

function makeChoiceAnswer(label: string): ChoiceAnswer {
  return createChoiceAnswer({
    choice: label,
    probabilities:
      label === 'billing'
        ? {billing: 0.9, technical: 0.1}
        : {billing: 0.1, technical: 0.9},
  });
}

function makeTriageNode(
  answer?: Answer,
  overrides: Partial<
    Omit<ClassifierNodeConfig, 'name' | 'classifier' | 'question'>
  > = {},
): {node: ClassifierNode; classifier: FixedClassifier} {
  const classifier = new FixedClassifier(answer);
  const node = new ClassifierNode({
    name: 'triage',
    classifier,
    question: TRIAGE,
    ...overrides,
  });
  return {node, classifier};
}

describe('ClassifierNode', () => {
  it('routes a Choice question to the chosen label and forwards input unchanged', async () => {
    const {node, classifier} = makeTriageNode(makeChoiceAnswer('technical'));
    expect(isClassifierNode(node)).toBe(true);

    const billingInputs: unknown[] = [];
    const technicalInputs: unknown[] = [];
    const billing = new FnNode('billing', (_c, input) => {
      billingInputs.push(input);
      return input;
    });
    const technical = new FnNode('technical', (_c, input) => {
      technicalInputs.push(input);
      return input;
    });

    const wf = new Workflow({
      name: 'wf',
      edges: [
        [START, node],
        [node, {billing, technical}],
      ],
    });

    const message = createUserContent('The API returns 500');
    await driveWorkflow(wf, message);

    expect(billingInputs).toEqual([]);
    expect(technicalInputs).toEqual([message]);
    expect(classifier.calls).toHaveLength(1);
    expect(classifier.calls[0].input).toEqual(message);
    expect(classifier.calls[0].questions).toEqual({route: TRIAGE});
  });

  it('supports Choice questions with numeric-looking string labels in routing maps', async () => {
    const numericQuestion = createChoice({
      instructions: 'Pick a tier.',
      criteria: {'1': 'Tier 1', '2': 'Tier 2'},
    });
    const classifier = new FixedClassifier(
      createChoiceAnswer({
        choice: '2',
        probabilities: {'1': 0.1, '2': 0.9},
      }),
    );
    const node = new ClassifierNode({
      name: 'tier_router',
      classifier,
      question: numericQuestion,
    });
    const tier1Inputs: unknown[] = [];
    const tier2Inputs: unknown[] = [];
    const tier1 = new FnNode('tier1', (_c, input) => {
      tier1Inputs.push(input);
      return input;
    });
    const tier2 = new FnNode('tier2', (_c, input) => {
      tier2Inputs.push(input);
      return input;
    });

    const wf = new Workflow({
      name: 'wf_numeric_choice',
      edges: [
        [START, node],
        [node, {'1': tier1, '2': tier2}],
      ],
    });

    await driveWorkflow(wf, 'request');

    expect(tier1Inputs).toEqual([]);
    expect(tier2Inputs).toEqual(['request']);
  });

  it.each([
    {name: 'above threshold', probability: 0.7, expected: true},
    {name: 'at threshold', probability: 0.6, expected: true},
    {name: 'below threshold', probability: 0.59, expected: false},
  ])(
    'routes a Binary question $name ($probability)',
    async ({probability, expected}) => {
      const classifier = new FixedClassifier(createBinaryAnswer({probability}));
      const gate = new ClassifierNode({
        name: 'gate',
        classifier,
        question: createBinary({instructions: 'Is this risky?'}),
        threshold: 0.6,
      });
      const yesInputs: unknown[] = [];
      const noInputs: unknown[] = [];
      const yes = new FnNode('yes', (_c, input) => {
        yesInputs.push(input);
        return input;
      });
      const no = new FnNode('no', (_c, input) => {
        noInputs.push(input);
        return input;
      });

      const wf = new Workflow({
        name: 'wf',
        edges: [
          [START, gate],
          [gate, {true: yes, false: no}],
        ],
      });

      await driveWorkflow(wf, 'payload');

      expect(yesInputs).toHaveLength(expected ? 1 : 0);
      expect(noInputs).toHaveLength(expected ? 0 : 1);
    },
  );

  it('labels classifier calls with the classifier kind', async () => {
    const {node, classifier} = makeTriageNode(makeChoiceAnswer('billing'));
    const sink = new FnNode('sink', (_c, input) => input);
    const wf = new Workflow({
      name: 'wf',
      edges: [
        [START, node],
        [node, {billing: sink, [DEFAULT_ROUTE]: sink}],
      ],
    });

    await driveWorkflow(wf, 'ticket');

    const labels = classifier.calls[0].clientLabels;
    expect(labels[labels.length - 1]).toBe(classifierClientLabel('custom'));
    expect(getClientLabels()).not.toContain(classifierClientLabel('custom'));
  });

  it('stores the serialized answer in state under answerKey and leaves state untouched when unset', async () => {
    const {node: withKey} = makeTriageNode(makeChoiceAnswer('billing'), {
      answerKey: 'triage_answer',
    });
    const sink = new FnNode('sink', (_c, input) => input);
    const wfWithKey = new Workflow({
      name: 'wf_with_key',
      edges: [
        [START, withKey],
        [withKey, {billing: sink, [DEFAULT_ROUTE]: sink}],
      ],
    });
    const icWithKey = createIc();
    await driveWorkflow(wfWithKey, 'ticket', {ic: icWithKey});
    expect(icWithKey.session.state['triage_answer']).toEqual({
      type: 'choice',
      choice: 'billing',
      probabilities: {billing: 0.9, technical: 0.1},
      confidence: null,
    });

    const {node: withoutKey} = makeTriageNode(makeChoiceAnswer('billing'));
    const wfWithoutKey = new Workflow({
      name: 'wf_without_key',
      edges: [
        [START, withoutKey],
        [withoutKey, {billing: sink, technical: sink}],
      ],
    });
    const icWithoutKey = createIc();
    await driveWorkflow(wfWithoutKey, 'ticket', {ic: icWithoutKey});
    expect(icWithoutKey.session.state).toEqual({});
  });

  it('converts objects with Date fields to JSON-safe input while forwarding the original object', async () => {
    class Ticket {
      constructor(
        readonly subject: string,
        readonly opened: Date,
      ) {}
    }
    const ticket = new Ticket('outage', new Date('2026-01-02T00:00:00.000Z'));
    const {node, classifier} = makeTriageNode(makeChoiceAnswer('billing'));
    const source = new FnNode('source', () => ticket);
    const received: unknown[] = [];
    const sink = new FnNode('sink', (_c, input) => {
      received.push(input);
      return 'done';
    });
    const wf = new Workflow({
      name: 'wf',
      edges: [
        [START, source],
        [source, node],
        [node, sink],
      ],
    });

    await driveWorkflow(wf, 'start');

    expect(classifier.calls[0].input).toEqual({
      subject: 'outage',
      opened: '2026-01-02T00:00:00.000Z',
    });
    expect(received[0]).toBe(ticket);
  });

  it('skips undefined optional object fields while rejecting undefined array items', async () => {
    const {node, classifier} = makeTriageNode(makeChoiceAnswer('billing'));
    const source = new FnNode('source', () => ({
      subject: 'outage',
      tag: undefined as string | undefined,
      nested: {note: undefined as string | undefined, ok: true},
    }));
    const sink = new FnNode('sink', (_c, input) => input);
    const wf = new Workflow({
      name: 'wf',
      edges: [
        [START, source],
        [source, node],
        [node, sink],
      ],
    });

    await driveWorkflow(wf, 'start');

    expect(classifier.calls[0].input).toEqual({
      subject: 'outage',
      nested: {ok: true},
    });

    const badSource = new FnNode('bad_source', () => ['a', undefined]);
    const badWf = new Workflow({
      name: 'bad_wf',
      edges: [
        [START, badSource],
        [badSource, node],
        [node, sink],
      ],
    });
    await expect(driveWorkflow(badWf)).rejects.toThrow(WorkflowDataError);
  });

  it.each<{
    name: string;
    value: unknown;
  }>([
    {name: 'a Map', value: new Map([['k', 'v']])},
    {name: 'a Set', value: new Set(['a', 'b'])},
    {name: 'a Uint8Array', value: new Uint8Array([1, 2, 3])},
    {name: 'a top-level Date', value: new Date('2026-01-02T00:00:00.000Z')},
    {name: 'an object containing a Set', value: {tags: new Set(['x'])}},
    {
      name: 'an object containing an invalid Date',
      value: {opened: new Date('invalid')},
    },
    {
      name: 'a class instance with GenAI Part fields',
      value: new (class {
        role = 'user';
        parts = [{inlineData: {data: 'cG5n', mimeType: 'image/png'}}];
      })(),
    },
    {
      name: 'a class instance with GenAI text-only Content fields',
      value: new (class {
        role = 'user';
        parts = [{text: 'hello'}];
      })(),
    },
    {
      name: 'a class instance with empty GenAI Content parts',
      value: new (class {
        role = 'user';
        parts: unknown[] = [];
      })(),
    },
    {
      name: 'an object whose stripped undefined property leaves a Content shape',
      value: {role: 'user', parts: [{text: 'hello'}], extra: undefined},
    },
  ])(
    'throws WorkflowDataError when given non-JSON input ($name)',
    async ({value}) => {
      const {node} = makeTriageNode(makeChoiceAnswer('billing'));
      const source = new FnNode('source', () => value);
      const sink = new FnNode('sink', (_c, input) => input);
      const wf = new Workflow({
        name: 'wf',
        edges: [
          [START, source],
          [source, node],
          [node, sink],
        ],
      });

      let caught: unknown;
      try {
        await driveWorkflow(wf);
      } catch (error: unknown) {
        caught = error;
      }
      expect(isWorkflowDataError(caught)).toBe(true);
      expect(caught).toBeInstanceOf(WorkflowDataError);
    },
  );

  it.each<{
    name: string;
    answer?: Answer;
    pattern: RegExp;
  }>([
    {
      name: 'when the classifier returns no answer',
      answer: undefined,
      pattern: /returned no answer/,
    },
    {
      name: 'when the classifier chooses a label outside declared criteria',
      answer: createChoiceAnswer({
        choice: 'sales',
        probabilities: {billing: 0.9, technical: 0.1},
      }),
      pattern: /not one of its question's labels/,
    },
    {
      name: 'when the classifier returns a binary answer to a choice question',
      answer: createBinaryAnswer({probability: 0.5}),
      pattern: /binary answer to a choice question/,
    },
    {
      name: 'when the classifier returns a score answer to a choice question',
      answer: createScoreAnswer({score: 1, probabilities: {0: 0, 1: 1}}),
      pattern: /score answer to a choice question/,
    },
    {
      name: 'when the classifier declines to answer',
      answer: createRefusalAnswer(),
      pattern: /declined to answer/,
    },
  ])('throws WorkflowDataError $name', async ({answer, pattern}) => {
    const {node} = makeTriageNode(answer);
    const source = new FnNode('source', () => 'x');
    const sink = new FnNode('sink', (_c, input) => input);
    const wf = new Workflow({
      name: 'wf',
      edges: [
        [START, source],
        [source, node],
        [node, sink],
      ],
    });

    let caught: unknown;
    try {
      await driveWorkflow(wf);
    } catch (error: unknown) {
      caught = error;
    }
    expect(isWorkflowDataError(caught)).toBe(true);
    expect(caught).toBeInstanceOf(WorkflowDataError);
    expect((caught as Error).message).toMatch(pattern);
  });

  it('recognizes NodeSchemaValidationError as a WorkflowDataError subclass', () => {
    const schemaError = new NodeSchemaValidationError({
      nodeName: 'n',
      direction: 'input',
      cause: new Error('expected string'),
    });
    expect(schemaError).toBeInstanceOf(WorkflowDataError);
    expect(isWorkflowDataError(schemaError)).toBe(true);
  });

  it('throws WorkflowDataError when the node receives no input to classify', async () => {
    const {node} = makeTriageNode(makeChoiceAnswer('billing'));
    const source = new FnNode('source', () => createEvent({route: 'go'}));
    const sink = new FnNode('sink', (_c, input) => input);
    const wf = new Workflow({
      name: 'wf',
      edges: [
        [START, source],
        [source, {go: node}],
        [node, sink],
      ],
    });

    await expect(driveWorkflow(wf)).rejects.toThrow(/received no input/);
  });

  it('validates outgoing edges during workflow construction', () => {
    const {node} = makeTriageNode(makeChoiceAnswer('billing'));
    const a = new FnNode('a', (_c, i) => i);
    const b = new FnNode('b', (_c, i) => i);

    expect(
      () =>
        new Workflow({
          name: 'wf',
          edges: [
            [START, node],
            [node, {biling: a, technical: b}],
          ],
        }),
    ).toThrow(/never emits: \["biling"\]/);

    expect(
      () =>
        new Workflow({
          name: 'wf',
          edges: [
            [START, node],
            [node, {billing: a}],
          ],
        }),
    ).toThrow(/no edge for routes \["technical"\]/);

    const gate = new ClassifierNode({
      name: 'gate',
      classifier: new FixedClassifier(createBinaryAnswer({probability: 1})),
      question: createBinary(),
    });
    expect(
      () =>
        new Workflow({
          name: 'wf',
          edges: [
            [START, gate],
            new Edge(gate, a, 'true'),
            new Edge(gate, b, 'false'),
          ],
        }),
    ).toThrow(/never emits/);

    expect(
      () =>
        new Workflow({
          name: 'wf_default',
          edges: [
            [START, node],
            [node, {billing: a, [DEFAULT_ROUTE]: b}],
          ],
        }),
    ).not.toThrow();

    expect(
      () =>
        new Workflow({
          name: 'wf_unrouted_fallback',
          edges: [
            [START, node],
            [node, {billing: a}],
            [node, b],
          ],
        }),
    ).not.toThrow();

    expect(
      () =>
        new Workflow({
          name: 'wf_unrouted_only',
          edges: [[START, node, a]],
        }),
    ).not.toThrow();
  });

  it('rejects Score questions, DEFAULT_ROUTE labels, and invalid threshold settings', () => {
    const classifier = new FixedClassifier();
    expect(
      () =>
        new ClassifierNode({
          name: 'rate',
          classifier,
          question: createScore({
            criteria: ['low', 'high'],
          }),
        }),
    ).toThrow(/cannot route on a Score question/);

    expect(() =>
      makeTriageNode(makeChoiceAnswer('billing'), {threshold: 0.8}),
    ).toThrow(/only applies to Binary/);

    expect(
      () =>
        new ClassifierNode({
          name: 'bad_label',
          classifier,
          question: createChoice({
            criteria: {[DEFAULT_ROUTE]: 'fallback', billing: 'billing'},
          }),
        }),
    ).toThrow(/reserved for DEFAULT_ROUTE/);

    expect(
      () =>
        new ClassifierNode({
          name: 'bad_threshold',
          classifier,
          question: createBinary(),
          threshold: 1.5,
        }),
    ).toThrow(/threshold in \[0, 1\]/);
  });

  it('treats plain JSON with non-Content role and parts as JSON input rather than Content', async () => {
    const {node, classifier} = makeTriageNode(makeChoiceAnswer('billing'));
    const payload = {role: 'admin', parts: [{text: 'hello'}]};
    const source = new FnNode('source', () => payload);
    const sink = new FnNode('sink', (_c, input) => input);
    const wf = new Workflow({
      name: 'wfAdminJson',
      edges: [
        [START, source],
        [source, node],
        [node, sink],
      ],
    });

    await driveWorkflow(wf, 'start');

    expect(classifier.calls[0].input).toEqual(payload);
    expect(classifier.calls[0].input).not.toBe(payload);
  });

  describe('answerKey validation', () => {
    it.each([
      '',
      '   ',
      '__adk_internal_x',
      'app:__adk_internal_x',
      'user:__adk_internal_x',
      'temp:__adk_internal_x',
      '__proto__',
      'constructor',
      'prototype',
      'app:__proto__',
      'user:constructor',
      'temp:prototype',
    ])('rejects disallowed answerKey %j in constructor', (answerKey) => {
      expect(() =>
        makeTriageNode(makeChoiceAnswer('billing'), {answerKey}),
      ).toThrow(InputValidationError);
    });
  });

  it('runs chained Choice and Binary ClassifierNodes end-to-end through InMemoryRunner', async () => {
    class CannedLlm extends BaseLlm {
      constructor() {
        super({model: 'canned-llm'});
      }
      async *generateContentAsync(
        request: LlmRequest,
      ): AsyncGenerator<LlmResponse, void> {
        const sys = String(request.config?.systemInstruction ?? '');
        const isChoice = sys.includes('choose exactly one label');
        const reply = isChoice
          ? {route: {billing: 0.05, technical: 0.95}}
          : {route: {probability: 0.9}};
        yield {
          content: {
            role: 'model',
            parts: [{text: JSON.stringify(reply)}],
          },
        };
      }
      async connect(_request: LlmRequest): Promise<BaseLlmConnection> {
        throw new Error('Not supported');
      }
    }

    const classifier = new LlmClassifier({model: new CannedLlm()});
    const triage = new ClassifierNode({
      name: 'triage',
      classifier,
      question: TRIAGE,
      answerKey: 'triage_answer',
    });
    const isUrgent = new ClassifierNode({
      name: 'is_urgent',
      classifier,
      question: createBinary({instructions: 'Is production down?'}),
      threshold: 0.7,
      answerKey: 'urgency_answer',
    });
    const pageOncall = new FnNode('page_oncall', (ctx, input) => {
      const text =
        isClassifierContentInput(input) && input.parts?.[0]?.text
          ? input.parts[0].text
          : `${input}`;
      const stored = ctx.state.get('urgency_answer');
      const urgency = isBinaryAnswer(stored) ? stored.probability : 0;
      return `Paged on-call (${urgency}): ${text}`;
    });
    const billingQueue = new FnNode('billing_queue', () => 'Billing queue');
    const engQueue = new FnNode('eng_queue', () => 'Eng queue');

    const workflow = new Workflow({
      name: 'support_triage',
      edges: [
        [START, triage],
        [triage, {billing: billingQueue, technical: isUrgent}],
        [isUrgent, {true: pageOncall, false: engQueue}],
      ],
    });

    const runner = new InMemoryRunner({
      appName: 'support_app',
      agent: workflow,
    });
    const session = await runner.sessionService.createSession({
      appName: 'support_app',
      userId: 'user-1',
    });

    const events = [];
    for await (const event of runner.runAsync({
      userId: 'user-1',
      sessionId: session.id,
      newMessage: createUserContent('Production API returns 500'),
    })) {
      events.push(event);
    }

    const outputs = events
      .filter((e) => e.output !== undefined)
      .map((e) => e.output);
    expect(outputs[outputs.length - 1]).toBe(
      'Paged on-call (0.9): Production API returns 500',
    );
  });
});

const URGENT = createBinary({instructions: 'Is this an outage?'});
const FRUSTRATION = createScore({
  instructions: 'How frustrated is the customer?',
  criteria: ['Calm', 'Angry'],
});

class RawResponseClassifier extends BaseClassifier {
  private readonly rawResponse: unknown;

  constructor(rawResponse: unknown) {
    super({model: 'raw-response'});
    this.rawResponse = rawResponse;
  }

  protected override async classifyImpl(): Promise<ClassifierResponse> {
    // Negative test fake returns malformed payloads bypassing ClassifierResponse checks.
    return this.rawResponse as unknown as ClassifierResponse;
  }
}

const TRIAGE_ANSWERS: Readonly<Record<string, Answer>> = {
  department: makeChoiceAnswer('technical'),
  urgent: createBinaryAnswer({probability: 0.9}),
  frustration: createScoreAnswer({score: 1, probabilities: {0: 0, 1: 1}}),
};

const EXPECTED_SERIALIZED_TRIAGE_ANSWERS = {
  department: {
    type: 'choice',
    choice: 'technical',
    probabilities: {billing: 0.1, technical: 0.9},
    confidence: null,
  },
  urgent: {
    type: 'binary',
    probability: 0.9,
    confidence: null,
  },
  frustration: {
    type: 'score',
    score: 1,
    probabilities: {'0': 0, '1': 1},
    confidence: null,
  },
};

function makeTriageQuestionsNode(
  overrides: Partial<
    Omit<ClassifierNodeConfig, 'name' | 'classifier' | 'questions'>
  > = {},
  answers: Readonly<Record<string, Answer>> = TRIAGE_ANSWERS,
): {node: ClassifierNode; classifier: FixedClassifier} {
  const classifier = new FixedClassifier(answers);
  const node = new ClassifierNode({
    name: 'triage',
    classifier,
    questions: {
      department: TRIAGE,
      urgent: URGENT,
      frustration: FRUSTRATION,
    },
    ...overrides,
  });
  return {node, classifier};
}

function recordingNode(
  name: string,
  returnValue?: (input: unknown) => unknown,
): {node: FnNode; inputs: unknown[]} {
  const inputs: unknown[] = [];
  const node = new FnNode(name, (_ctx, input) => {
    inputs.push(input);
    return returnValue ? returnValue(input) : input;
  });
  return {node, inputs};
}

function createSparseRoutes(): unknown[] {
  const routes: unknown[] = [];
  routes[1] = 'billing';
  return routes;
}

function buildBookingQuestions(ctx: ReadonlyContext): Record<string, Question> {
  const bookings = ctx.state.get<string[]>('bookings') ?? [];
  const criteria: Record<string, null> = {};
  for (const booking of bookings) {
    criteria[booking] = null;
  }
  return {
    booking: createChoice({
      instructions: 'Which booking is the user asking about?',
      criteria,
    }),
    urgent: URGENT,
  };
}

describe('ClassifierNode multi-question and dynamic routing', () => {
  it('asks all configured questions in one call and routes on routeQuestion', async () => {
    const {node, classifier} = makeTriageQuestionsNode({
      routeQuestion: 'department',
      answerKey: 'triageAnswers',
    });
    const {node: billing, inputs: billingInputs} = recordingNode('billing');
    const {node: technical, inputs: technicalInputs} =
      recordingNode('technical');
    const wf = new Workflow({
      name: 'wfMultiQuestion',
      edges: [
        [START, node],
        [node, {billing, technical}],
      ],
    });
    const ic = createIc();

    await driveWorkflow(wf, createUserContent('The API is down'), {ic});

    expect(classifier.calls).toHaveLength(1);
    expect(classifier.calls[0].questions).toEqual({
      department: TRIAGE,
      urgent: URGENT,
      frustration: FRUSTRATION,
    });
    expect(billingInputs).toEqual([]);
    expect(technicalInputs).toHaveLength(1);
    const stored = ic.session.state['triageAnswers'];
    expect(stored).toEqual(EXPECTED_SERIALIZED_TRIAGE_ANSWERS);
    expect(JSON.parse(JSON.stringify(stored))).toEqual(stored);
  });

  it.each([
    {name: 'below threshold', probability: 0.65, expected: false},
    {name: 'at threshold', probability: 0.7, expected: true},
  ])(
    'routes a Binary routeQuestion $name ($probability)',
    async ({probability, expected}) => {
      const {node} = makeTriageQuestionsNode(
        {
          routeQuestion: 'urgent',
          threshold: 0.7,
        },
        {
          ...TRIAGE_ANSWERS,
          urgent: createBinaryAnswer({probability}),
        },
      );
      const {node: yes, inputs: yesInputs} = recordingNode('yes');
      const {node: no, inputs: noInputs} = recordingNode('no');
      const wf = new Workflow({
        name: 'wfBinaryRouteQuestion',
        edges: [
          [START, node],
          [node, {true: yes, false: no}],
        ],
      });

      await driveWorkflow(wf, 'payload');

      expect(yesInputs).toHaveLength(expected ? 1 : 0);
      expect(noInputs).toHaveLength(expected ? 0 : 1);
    },
  );

  it('stores all answers without routing when neither routeQuestion nor routeFn is set', async () => {
    const {node} = makeTriageQuestionsNode({answerKey: 'triageAnswers'});
    const {node: sink, inputs: received} = recordingNode('sink');
    const wf = new Workflow({
      name: 'wfNoRouter',
      edges: [[START, node, sink]],
    });
    const ic = createIc();

    await driveWorkflow(wf, 'ticket', {ic});

    expect(received).toEqual(['ticket']);
    expect(ic.session.state['triageAnswers']).toEqual(
      EXPECTED_SERIALIZED_TRIAGE_ANSWERS,
    );
  });

  it('routes across multiple answers using routeFn and declared routes', async () => {
    const selector: RouteSelector = (response) => {
      const department = response.answers['department'];
      const urgent = response.answers['urgent'];
      if (
        isChoiceAnswer(department) &&
        department.choice === 'technical' &&
        isBinaryAnswer(urgent) &&
        urgent.probability >= 0.7
      ) {
        return 'pageOncall';
      }
      return isChoiceAnswer(department) ? department.choice : null;
    };
    const {node} = makeTriageQuestionsNode({
      routeFn: selector,
      routes: ['billing', 'technical', 'pageOncall'],
    });
    const {node: page, inputs: pageInputs} = recordingNode('page');
    const {node: rest, inputs: restInputs} = recordingNode('rest');
    const wf = new Workflow({
      name: 'wfRouteFn',
      edges: [
        [START, node],
        [node, {pageOncall: page, billing: rest, technical: rest}],
      ],
    });

    await driveWorkflow(wf, 'outage');

    expect(pageInputs).toEqual(['outage']);
    expect(restInputs).toEqual([]);
  });

  it.each<{name: string; fallbackValue: RouteValue[] | null | undefined}>([
    {name: 'null', fallbackValue: null},
    {name: 'undefined', fallbackValue: undefined},
    {name: 'an empty array', fallbackValue: []},
  ])(
    'takes DEFAULT_ROUTE when routeFn returns $name on a refusal',
    async ({fallbackValue}) => {
      const {node} = makeTriageQuestionsNode(
        {
          routeFn: (response) => {
            const department = response.answers['department'];
            if (isRefusalAnswer(department)) {
              return fallbackValue;
            }
            return isChoiceAnswer(department) ? department.choice : null;
          },
        },
        {
          ...TRIAGE_ANSWERS,
          department: createRefusalAnswer(),
        },
      );
      const {node: billing, inputs: billingInputs} = recordingNode('billing');
      const {node: human, inputs: humanInputs} = recordingNode('human');
      const wf = new Workflow({
        name: 'wfRouteFnFallback',
        edges: [
          [START, node],
          [node, {billing, [DEFAULT_ROUTE]: human}],
        ],
      });

      await driveWorkflow(wf, 'unclear');

      expect(billingInputs).toEqual([]);
      expect(humanInputs).toEqual(['unclear']);
    },
  );

  it('fans out to multiple branches when an async routeFn returns an array of routes', async () => {
    const pick: RouteSelector = async () => ['billing', 'technical'];
    const {node} = makeTriageQuestionsNode({
      routeFn: pick,
      routes: new Set(['billing', 'technical']),
    });
    const {node: billing, inputs: billingInputs} = recordingNode(
      'billing',
      () => undefined,
    );
    const {node: technical, inputs: technicalInputs} = recordingNode(
      'technical',
      () => undefined,
    );
    const wf = new Workflow({
      name: 'wfFanOut',
      edges: [
        [START, node],
        [node, {billing, technical}],
      ],
    });

    await driveWorkflow(wf, 'both');

    expect(billingInputs).toEqual(['both']);
    expect(technicalInputs).toEqual(['both']);
  });

  it.each<{
    name: string;
    returnedRoute: unknown;
    pattern: RegExp;
  }>([
    {
      name: 'an undeclared scalar route',
      returnedRoute: 'sales',
      pattern: /not one of its routes/,
    },
    {
      name: 'an undeclared route in an array',
      returnedRoute: ['billing', 'sales'],
      pattern: /not one of its routes/,
    },
    {
      name: 'NaN',
      returnedRoute: Number.NaN,
      pattern: /a route is a boolean, finite number, or string/,
    },
    {
      name: 'an invalid element in an array',
      returnedRoute: ['billing', Number.NaN],
      pattern: /a route is a boolean, finite number, or string/,
    },
    {
      name: 'a sparse array',
      returnedRoute: createSparseRoutes(),
      pattern: /a route is a boolean, finite number, or string/,
    },
    {
      name: 'a non-RouteValue object',
      returnedRoute: {bad: true},
      pattern: /a route is a boolean, finite number, or string/,
    },
  ])(
    'throws WorkflowDataError when routeFn returns $name',
    async ({returnedRoute, pattern}) => {
      const {node} = makeTriageQuestionsNode({
        // Negative test passes invalid runtime return types bypassing RouteSelector.
        routeFn: (() => returnedRoute) as unknown as RouteSelector,
        routes: ['billing', 'technical'],
      });
      const billing = new FnNode('billing', (_c, input) => input);
      const technical = new FnNode('technical', (_c, input) => input);
      const wf = new Workflow({
        name: 'wfBadRouteFn',
        edges: [
          [START, node],
          [node, {billing, technical}],
        ],
      });

      await expect(driveWorkflow(wf, 'x')).rejects.toSatisfy(
        (error: unknown) =>
          isWorkflowDataError(error) && pattern.test(error.message),
      );
    },
  );

  it.each<{name: string; provider: QuestionsProvider}>([
    {
      name: 'a synchronous',
      provider: (ctx) => buildBookingQuestions(ctx),
    },
    {
      name: 'an asynchronous',
      provider: async (ctx) => buildBookingQuestions(ctx),
    },
  ])(
    'builds dynamic questions from session state via $name QuestionsProvider',
    async ({provider}) => {
      const classifier = new FixedClassifier({
        booking: createChoiceAnswer({
          choice: 'FR2',
          probabilities: {FR1: 0.2, FR2: 0.8},
        }),
        urgent: createBinaryAnswer({probability: 0.1}),
      });
      const node = new ClassifierNode({
        name: 'whichBooking',
        classifier,
        questions: provider,
        routeQuestion: 'booking',
        routes: ['FR1', 'FR2'],
      });
      const loadBookings = new FnNode('loadBookings', (ctx, input) => {
        ctx.state.set('bookings', ['FR1', 'FR2']);
        return input;
      });
      const {node: fr1, inputs: fr1Inputs} = recordingNode('fr1');
      const {node: fr2, inputs: fr2Inputs} = recordingNode('fr2');
      const wf = new Workflow({
        name: 'wfProvider',
        edges: [
          [START, loadBookings, node],
          [node, {FR1: fr1, FR2: fr2}],
        ],
      });

      await driveWorkflow(wf, 'check booking');

      const bookingQuestion = classifier.calls[0].questions['booking'];
      expect(bookingQuestion.type).toBe('choice');
      if (bookingQuestion.type === 'choice') {
        expect(Object.keys(bookingQuestion.criteria)).toEqual(['FR1', 'FR2']);
      }
      expect(fr1Inputs).toEqual([]);
      expect(fr2Inputs).toEqual(['check booking']);
    },
  );

  it('throws WorkflowDataError when dynamic routeQuestion picks a route outside declared routes', async () => {
    const classifier = new FixedClassifier({
      booking: createChoiceAnswer({
        choice: 'FR2',
        probabilities: {FR1: 0.2, FR2: 0.8},
      }),
    });
    const node = new ClassifierNode({
      name: 'whichBooking',
      classifier,
      questions: buildBookingQuestions,
      routeQuestion: 'booking',
      routes: ['FR1'],
    });
    const loadBookings = new FnNode('loadBookings', (ctx, input) => {
      ctx.state.set('bookings', ['FR1', 'FR2']);
      return input;
    });
    const fr1 = new FnNode('fr1', (_c, input) => input);
    const wf = new Workflow({
      name: 'wfUndeclaredRoute',
      edges: [
        [START, loadBookings, node],
        [node, {FR1: fr1}],
      ],
    });

    await expect(driveWorkflow(wf, 'x')).rejects.toSatisfy(
      (error: unknown) =>
        isWorkflowDataError(error) &&
        /not one of its routes/.test(error.message),
    );
  });

  it('supports threshold on a Binary question returned by a QuestionsProvider', async () => {
    const node = new ClassifierNode({
      name: 'gate',
      classifier: new FixedClassifier({
        urgent: createBinaryAnswer({probability: 0.65}),
      }),
      questions: () => ({urgent: URGENT}),
      routeQuestion: 'urgent',
      routes: [true, false],
      threshold: 0.7,
    });
    const {node: yes, inputs: yesInputs} = recordingNode('yes');
    const {node: no, inputs: noInputs} = recordingNode('no');
    const wf = new Workflow({
      name: 'wfDynamicBinaryThreshold',
      edges: [
        [START, node],
        [node, {true: yes, false: no}],
      ],
    });

    await driveWorkflow(wf, 'x');

    expect(yesInputs).toEqual([]);
    expect(noInputs).toEqual(['x']);
  });

  it.each<{
    name: string;
    built: unknown;
    routeQuestion?: string;
    threshold?: number;
    pattern: RegExp;
  }>([
    {
      name: 'returns an empty map',
      built: {},
      pattern: /returned no questions/,
    },
    {
      name: 'returns a non-object value',
      built: 'notAnObject',
      pattern: /did not return a plain object/,
    },
    {
      name: 'returns a non-Question entry',
      built: {q: 'nope'},
      pattern: /did not return a plain object/,
    },
    {
      name: 'returns a Score question for routeQuestion',
      built: {q: FRUSTRATION},
      routeQuestion: 'q',
      pattern: /cannot pick a route/,
    },
    {
      name: 'omits the configured routeQuestion',
      built: {q: TRIAGE},
      routeQuestion: 'other',
      pattern: /is not one of the questions/,
    },
    {
      name: 'returns a Choice with DEFAULT_ROUTE as a label',
      built: {
        q: createChoice({
          criteria: {[DEFAULT_ROUTE]: 'fallback', billing: 'billing'},
        }),
      },
      routeQuestion: 'q',
      pattern: /reserved for DEFAULT_ROUTE/,
    },
    {
      name: 'returns a Choice when threshold is set',
      built: {department: TRIAGE},
      routeQuestion: 'department',
      threshold: 0.7,
      pattern: /only applies to Binary/,
    },
  ])(
    'throws WorkflowDataError before classify when QuestionsProvider $name',
    async ({built, routeQuestion, threshold, pattern}) => {
      const classifier = new FixedClassifier({});
      const node = new ClassifierNode({
        name: 'triage',
        classifier,
        // Negative test returns invalid question maps bypassing QuestionsProvider.
        questions: (() => built) as unknown as QuestionsProvider,
        routeQuestion,
        threshold,
      });
      const sink = new FnNode('sink', (_c, input) => input);
      const wf = new Workflow({
        name: 'wfBadProvider',
        edges: [
          [START, node],
          routeQuestion ? new Edge(node, sink, DEFAULT_ROUTE) : [node, sink],
        ],
      });

      await expect(driveWorkflow(wf, 'x')).rejects.toSatisfy(
        (error: unknown) =>
          isWorkflowDataError(error) && pattern.test(error.message),
      );
      expect(classifier.calls).toEqual([]);
    },
  );

  it('passes a ReadonlyContext without NodeContext mutation APIs to QuestionsProvider and routeFn', async () => {
    const seenContexts: ReadonlyContext[] = [];
    const seenHasNodeApis: boolean[] = [];
    const seenTickets: unknown[] = [];

    const node = new ClassifierNode({
      name: 'triage',
      classifier: new FixedClassifier({
        department: makeChoiceAnswer('billing'),
      }),
      questions: (ctx) => {
        seenContexts.push(ctx);
        seenHasNodeApis.push(
          'actions' in ctx || 'emit' in ctx || 'runNode' in ctx,
        );
        seenTickets.push(ctx.state.get('ticketId'));
        return {department: TRIAGE};
      },
      routeFn: (_response, ctx) => {
        seenContexts.push(ctx);
        seenHasNodeApis.push(
          'actions' in ctx || 'emit' in ctx || 'runNode' in ctx,
        );
        seenTickets.push(ctx.state.get('ticketId'));
        return 'billing';
      },
      routes: ['billing'],
    });
    const billing = new FnNode('billing', (_c, input) => input);
    const wf = new Workflow({
      name: 'wfReadonlyContext',
      edges: [
        [START, node],
        [node, {billing}],
      ],
    });
    const ic = createIc({ticketId: 'ticket-42'});

    await driveWorkflow(wf, 'x', {ic});

    expect(seenContexts).toHaveLength(2);
    for (const ctx of seenContexts) {
      expect(ctx).toBeInstanceOf(ReadonlyContext);
    }
    expect(seenHasNodeApis).toEqual([false, false]);
    expect(seenTickets).toEqual(['ticket-42', 'ticket-42']);
  });

  it.each<{name: string; rawResponse: unknown; pattern: RegExp}>([
    {
      name: 'non-object answers',
      rawResponse: {answers: null},
      pattern: /ClassifierResponse answers must be an object/,
    },
    {
      name: 'an invalid answer on a non-route question',
      rawResponse: {
        answers: {
          department: makeChoiceAnswer('billing'),
          frustration: {type: 'score', score: -1, probabilities: {0: 1}},
        },
      },
      pattern: /ScoreAnswer score must be a finite non-negative number/,
    },
  ])(
    'throws WorkflowDataError when classifier returns $name',
    async ({rawResponse, pattern}) => {
      const node = new ClassifierNode({
        name: 'triage',
        classifier: new RawResponseClassifier(rawResponse),
        questions: {
          department: TRIAGE,
          frustration: FRUSTRATION,
        },
        routeQuestion: 'department',
      });
      const billing = new FnNode('billing', (_c, input) => input);
      const technical = new FnNode('technical', (_c, input) => input);
      const wf = new Workflow({
        name: 'wfInvalidResponse',
        edges: [
          [START, node],
          [node, {billing, technical}],
        ],
      });

      await expect(driveWorkflow(wf, 'x')).rejects.toSatisfy(
        (error: unknown) =>
          isWorkflowDataError(error) && pattern.test(error.message),
      );
    },
  );

  it.each<{name: string; config: Record<string, unknown>; pattern: RegExp}>([
    {
      name: 'missing both question and questions',
      config: {},
      pattern: /exactly one of question and questions/,
    },
    {
      name: 'setting both question and questions',
      config: {question: TRIAGE, questions: {q: TRIAGE}},
      pattern: /exactly one of question and questions/,
    },
    {
      name: 'empty questions object',
      config: {questions: {}},
      pattern: /at least one question/,
    },
    {
      name: 'non-plain-object questions',
      config: {questions: []},
      pattern: /questions must be a plain object/,
    },
    {
      name: 'question with routeFn',
      config: {question: TRIAGE, routeFn: () => null},
      pattern: /routeFn only applies to questions/,
    },
    {
      name: 'question with routeQuestion',
      config: {question: TRIAGE, routeQuestion: 'q'},
      pattern: /routeQuestion only applies to questions/,
    },
    {
      name: 'both routeQuestion and routeFn',
      config: {
        questions: {q: TRIAGE},
        routeQuestion: 'q',
        routeFn: () => null,
      },
      pattern: /at most one of routeQuestion and routeFn/,
    },
    {
      name: 'routes with single question',
      config: {question: TRIAGE, routes: ['billing']},
      pattern: /routes only applies/,
    },
    {
      name: 'routes with static questions and routeQuestion',
      config: {
        questions: {q: TRIAGE},
        routeQuestion: 'q',
        routes: ['billing'],
      },
      pattern: /routes only applies/,
    },
    {
      name: 'routes with static questions and no router',
      config: {
        questions: {q: TRIAGE},
        routes: ['billing'],
      },
      pattern: /routes only applies/,
    },
    {
      name: 'empty routes',
      config: {
        questions: {q: TRIAGE},
        routeFn: () => null,
        routes: new Set<RouteValue>(),
      },
      pattern: /routes cannot be empty/,
    },
    {
      name: 'DEFAULT_ROUTE in routes',
      config: {
        questions: {q: TRIAGE},
        routeFn: () => null,
        routes: ['billing', DEFAULT_ROUTE],
      },
      pattern: /reserved for DEFAULT_ROUTE/,
    },
    {
      name: 'NaN in routes',
      config: {
        questions: {q: TRIAGE},
        routeFn: () => null,
        routes: [Number.NaN],
      },
      pattern: /boolean, finite number, or string/,
    },
    {
      name: 'bare string passed as routes',
      config: {
        questions: {q: TRIAGE},
        routeFn: () => null,
        routes: 'billing',
      },
      pattern: /not a string/,
    },
    {
      name: 'unknown routeQuestion name',
      config: {questions: {q: TRIAGE}, routeQuestion: 'other'},
      pattern: /is not one of the questions/,
    },
    {
      name: 'prototype property name as routeQuestion',
      config: {questions: {q: TRIAGE}, routeQuestion: 'toString'},
      pattern: /is not one of the questions/,
    },
    {
      name: 'Score routeQuestion',
      config: {questions: {q: FRUSTRATION}, routeQuestion: 'q'},
      pattern: /cannot pick a route/,
    },
    {
      name: 'Choice routeQuestion with DEFAULT_ROUTE label',
      config: {
        questions: {
          q: createChoice({
            criteria: {[DEFAULT_ROUTE]: 'fallback', billing: 'billing'},
          }),
        },
        routeQuestion: 'q',
      },
      pattern: /reserved for DEFAULT_ROUTE/,
    },
    {
      name: 'threshold out of range',
      config: {
        questions: {q: URGENT},
        routeQuestion: 'q',
        threshold: -0.1,
      },
      pattern: /threshold in \[0, 1\]/,
    },
    {
      name: 'threshold with no router',
      config: {questions: {q: URGENT}, threshold: 0.7},
      pattern: /only applies to Binary/,
    },
    {
      name: 'threshold with routeFn',
      config: {
        questions: {q: URGENT},
        routeFn: () => null,
        threshold: 0.7,
      },
      pattern: /only applies to Binary/,
    },
    {
      name: 'threshold with Choice routeQuestion',
      config: {
        questions: {q: TRIAGE},
        routeQuestion: 'q',
        threshold: 0.7,
      },
      pattern: /only applies to Binary/,
    },
    {
      name: 'threshold with QuestionsProvider and no routeQuestion',
      config: {
        questions: () => ({q: URGENT}),
        threshold: 0.7,
      },
      pattern: /only applies to Binary/,
    },
  ])(
    'rejects invalid constructor configuration ($name)',
    ({config, pattern}) => {
      const classifier = new FixedClassifier({});
      expect(
        () =>
          new ClassifierNode({
            name: 'node',
            classifier,
            // Negative test passes invalid config combinations bypassing ClassifierNodeConfig.
            ...(config as unknown as Omit<
              ClassifierNodeConfig,
              'name' | 'classifier'
            >),
          }),
      ).toThrow(pattern);
    },
  );

  it.each<{
    name: string;
    config: Partial<Omit<ClassifierNodeConfig, 'name' | 'classifier'>>;
    buildEdges: (node: ClassifierNode, a: FnNode, b: FnNode) => Edge[];
    pattern: RegExp;
  }>([
    {
      name: 'no-router static node with routed edges',
      config: {
        questions: {department: TRIAGE},
      },
      buildEdges: (node, a) => [new Edge(node, a, 'billing')],
      pattern: /emits no route/,
    },
    {
      name: 'no-router provider node with routed edges',
      config: {
        questions: () => ({department: TRIAGE}),
      },
      buildEdges: (node, a) => [new Edge(node, a, 'billing')],
      pattern: /emits no route/,
    },
    {
      name: 'routeFn without routes and without fallback',
      config: {
        questions: {department: TRIAGE},
        routeFn: () => 'billing',
      },
      buildEdges: (node, a) => [new Edge(node, a, 'billing')],
      pattern: /picks its route at run time/,
    },
    {
      name: 'provider with routeQuestion without routes and without fallback',
      config: {
        questions: () => ({department: TRIAGE}),
        routeQuestion: 'department',
      },
      buildEdges: (node, a) => [new Edge(node, a, 'billing')],
      pattern: /picks its route at run time/,
    },
    {
      name: 'missing declared route without fallback',
      config: {
        questions: {department: TRIAGE},
        routeFn: () => 'billing',
        routes: ['billing', 'technical'],
      },
      buildEdges: (node, a) => [new Edge(node, a, 'billing')],
      pattern: /no edge for routes \["technical"\]/,
    },
    {
      name: 'unknown edge route against declared routes',
      config: {
        questions: {department: TRIAGE},
        routeFn: () => 'billing',
        routes: ['billing', 'technical'],
      },
      buildEdges: (node, a, b) => [
        new Edge(node, a, 'billing'),
        new Edge(node, b, 'sales'),
      ],
      pattern: /never emits: \["sales"\]/,
    },
    {
      name: 'unknown edge route against static routeQuestion',
      config: {
        questions: {department: TRIAGE},
        routeQuestion: 'department',
      },
      buildEdges: (node, a, b) => [
        new Edge(node, a, 'billing'),
        new Edge(node, b, 'sales'),
      ],
      pattern: /never emits: \["sales"\]/,
    },
    {
      name: 'explicit string routes against boolean declared routes',
      config: {
        questions: {urgent: URGENT},
        routeFn: () => true,
        routes: [true, false],
      },
      buildEdges: (node, a, b) => [
        new Edge(node, a, 'true'),
        new Edge(node, b, 'false'),
      ],
      pattern: /never emits/,
    },
    {
      name: 'explicit string integer edge against numeric declared routes',
      config: {
        questions: {department: TRIAGE},
        routeFn: () => 1,
        routes: [1, 2],
      },
      buildEdges: (node, a, b) => [
        new Edge(node, a, '1'),
        new Edge(node, b, 2),
      ],
      pattern: /never emits: \["1"\]/,
    },
  ])('fails graph validation for $name', ({config, buildEdges, pattern}) => {
    const node = new ClassifierNode({
      name: 'triage',
      classifier: new FixedClassifier({}),
      ...config,
    });
    const a = new FnNode('a', (_c, input) => input);
    const b = new FnNode('b', (_c, input) => input);

    expect(
      () =>
        new Workflow({
          name: 'wfInvalidEdges',
          edges: [[START, node], ...buildEdges(node, a, b)],
        }),
    ).toThrow(pattern);
  });

  it('allows dynamic routing without routes when a DEFAULT_ROUTE or unrouted fallback exists', () => {
    const a = new FnNode('a', (_c, input) => input);
    const b = new FnNode('b', (_c, input) => input);

    const withDefault = makeTriageQuestionsNode({
      routeFn: () => 'billing',
    }).node;
    expect(
      () =>
        new Workflow({
          name: 'wfDefaultFallback',
          edges: [
            [START, withDefault],
            [withDefault, {billing: a, [DEFAULT_ROUTE]: b}],
          ],
        }),
    ).not.toThrow();

    const withUnrouted = makeTriageQuestionsNode({
      routeFn: () => 'billing',
    }).node;
    expect(
      () =>
        new Workflow({
          name: 'wfUnroutedFallback',
          edges: [
            [START, withUnrouted],
            [withUnrouted, {billing: a}],
            [withUnrouted, b],
          ],
        }),
    ).not.toThrow();
  });

  it('supports numeric-looking string routes, mixed numeric/string routes, and DEFAULT_ROUTE-only edges on no-router nodes', () => {
    const a = new FnNode('a', (_c, input) => input);
    const b = new FnNode('b', (_c, input) => input);

    const numericNode = makeTriageQuestionsNode({
      routeFn: () => '1',
      routes: ['1', '2'],
    }).node;
    expect(
      () =>
        new Workflow({
          name: 'wfNumericDeclaredRoutes',
          edges: [
            [START, numericNode],
            [numericNode, {'1': a, '2': b}],
          ],
        }),
    ).not.toThrow();

    const mixedNode = makeTriageQuestionsNode({
      routeFn: () => 1,
      routes: [1, '1'],
    }).node;
    expect(
      () =>
        new Workflow({
          name: 'wfMixedNumericStringRoutes',
          edges: [
            [START, mixedNode],
            [mixedNode, {1: a}],
          ],
        }),
    ).not.toThrow();

    const noRouterNode = makeTriageQuestionsNode().node;
    expect(
      () =>
        new Workflow({
          name: 'wfNoRouterDefaultOnly',
          edges: [
            [START, noRouterNode],
            new Edge(noRouterNode, a, DEFAULT_ROUTE),
          ],
        }),
    ).not.toThrow();
  });
});
