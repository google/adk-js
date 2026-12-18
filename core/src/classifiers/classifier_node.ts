/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {ReadonlyContext} from '../agents/readonly_context.js';
import {InputValidationError} from '../errors/input_validation_error.js';
import {createEvent, type Event, type Route} from '../events/event.js';
import {
  isDangerousPrototypeKey,
  isInternalStateKey,
} from '../sessions/internal_state.js';
import {carryDeltaStamp} from '../sessions/state_write_order.js';
import {formatError} from '../utils/error_utils.js';
import {experimental} from '../utils/experimental.js';
import {BaseNode, type BaseNodeConfig} from '../workflow/base_node.js';
import {WorkflowDataError} from '../workflow/errors.js';
import {DEFAULT_ROUTE, type Edge, type RouteValue} from '../workflow/graph.js';
import type {NodeContext} from '../workflow/node_context.js';
import {
  type BaseClassifier,
  checkClassifierEnabled,
  isBaseClassifier,
} from './base_classifier.js';
import {
  type Answer,
  type Binary,
  type Choice,
  type ClassifierInput,
  type ClassifierResponse,
  isClassifierContentInput,
  isPlainJsonObject,
  MAX_JSON_CONTENT_DEPTH,
  type Question,
  serializeAnswer,
  setOwnProperty,
  validateClassifierResponse,
  validateJSONContent,
  validateQuestion,
} from './types.js';

const CLASSIFIER_NODE_SIGNATURE_SYMBOL = Symbol.for(
  'google.adk.classifiers.classifierNode',
);

const ROUTE_QUESTION_NAME = 'route';

/**
 * Default probability threshold for {@link Binary} questions on
 * {@link ClassifierNode}.
 */
export const DEFAULT_CLASSIFIER_THRESHOLD = 0.5;

/**
 * Builds the questions to ask for one run of a {@link ClassifierNode} from its
 * read-only context.
 */
export type QuestionsProvider = (
  ctx: ReadonlyContext,
) =>
  | Readonly<Record<string, Question>>
  | Promise<Readonly<Record<string, Question>>>;

/**
 * Picks a {@link ClassifierNode}'s route from every answer of one classifier
 * call and the node's read-only context.
 */
export type RouteSelector = (
  response: ClassifierResponse,
  ctx: ReadonlyContext,
) =>
  | RouteValue
  | readonly RouteValue[]
  | null
  | undefined
  | Promise<RouteValue | readonly RouteValue[] | null | undefined>;

/**
 * Configuration for constructing a {@link ClassifierNode}.
 */
export interface ClassifierNodeConfig extends BaseNodeConfig {
  /** The classifier that answers the configured question(s). */
  readonly classifier: BaseClassifier;
  /**
   * The single {@link Choice} or {@link Binary} question whose answer picks the
   * route. {@link Score} questions are rejected because scores are continuous
   * rather than discrete route labels. Set either this or {@link questions}.
   */
  readonly question?: Question;
  /**
   * Named questions to ask in a single classifier call, or a function that
   * builds them on each run from {@link ReadonlyContext}. Set either this or
   * {@link question}. A {@link Score} question can be asked here, though it
   * cannot pick a route directly.
   */
  readonly questions?: Readonly<Record<string, Question>> | QuestionsProvider;
  /**
   * With {@link questions}, the name of the {@link Choice} or {@link Binary}
   * question whose answer picks the route.
   */
  readonly routeQuestion?: string;
  /**
   * With {@link questions}, picks the route from the full
   * {@link ClassifierResponse} and {@link ReadonlyContext}. It may return a
   * single route value, an array of route values for multi-branch fan-out, or
   * `null` / `undefined` to take only a `DEFAULT_ROUTE` or unrouted edge.
   */
  readonly routeFn?: RouteSelector;
  /**
   * Declares the routes the node can emit when they are not known from a
   * static question up front: with {@link routeFn}, or with
   * {@link routeQuestion} on questions built by a function. Graph validation
   * checks outgoing edges against these routes, and a run that emits an
   * undeclared route fails with {@link WorkflowDataError}. Run-time route
   * checks are strict on JavaScript type (for example, a {@link Binary}
   * question emits boolean `true`/`false`, so `routes` must contain booleans
   * rather than `'true'`/`'false'`), whereas outgoing-edge validation also
   * matches normalized JavaScript routing-map keys against string routes.
   */
  readonly routes?: Iterable<RouteValue>;
  /**
   * For a {@link Binary} route question, the probability in `[0, 1]` at or
   * above which the route is `true`. Defaults to `0.5`. Setting it for a
   * {@link Choice} question, {@link routeFn}, or a node with no router is an
   * error.
   */
  readonly threshold?: number;
  /**
   * If set, the session state key under which the serialized answer(s) are
   * stored: the single answer with {@link question}, or a plain object mapping
   * each answered question name to its serialized answer with {@link questions}.
   */
  readonly answerKey?: string;
}

/**
 * Type guard to check if an object is an instance of {@link ClassifierNode}.
 */
export function isClassifierNode(obj: unknown): obj is ClassifierNode {
  return (
    typeof obj === 'object' &&
    obj !== null &&
    CLASSIFIER_NODE_SIGNATURE_SYMBOL in obj &&
    obj[CLASSIFIER_NODE_SIGNATURE_SYMBOL] === true
  );
}

function formatList(items: Iterable<RouteValue>): string {
  const formatted = [...items].map((item) => JSON.stringify(item)).sort();
  return `[${formatted.join(', ')}]`;
}

function isValidRouteValue(value: unknown): value is RouteValue {
  return (
    typeof value === 'boolean' ||
    typeof value === 'string' ||
    (typeof value === 'number' && Number.isFinite(value))
  );
}

function parseQuestionsRecord(rawQuestions: unknown): Record<string, Question> {
  if (!isPlainJsonObject(rawQuestions)) {
    throw new Error(
      'questions must be a plain object mapping names to questions.',
    );
  }
  const validated: Record<string, Question> = {};
  for (const [name, question] of Object.entries(rawQuestions)) {
    setOwnProperty(validated, name, validateQuestion(question));
  }
  return validated;
}

function validateDeclaredRoutes(
  nodeName: string,
  rawRoutes: Iterable<RouteValue>,
): ReadonlySet<RouteValue> {
  if (typeof rawRoutes === 'string') {
    throw new Error(
      `ClassifierNode '${nodeName}' routes must be an iterable of route values, not a string.`,
    );
  }
  const declared = new Set<RouteValue>();
  for (const route of rawRoutes) {
    if (!isValidRouteValue(route)) {
      throw new Error(
        `ClassifierNode '${nodeName}' routes must contain only boolean, finite number, or string values.`,
      );
    }
    if (route === DEFAULT_ROUTE) {
      throw new Error(
        `ClassifierNode '${nodeName}' cannot include "${DEFAULT_ROUTE}" in routes, which is reserved for DEFAULT_ROUTE.`,
      );
    }
    declared.add(route);
  }
  if (declared.size === 0) {
    throw new Error('routes cannot be empty.');
  }
  return declared;
}

function validateRouteQuestion(
  nodeName: string,
  source:
    | Question
    | {
        readonly questions: Readonly<Record<string, Question>>;
        readonly name: string;
      },
): Choice | Binary {
  let candidate: Question;
  let routeQuestionName: string | undefined;
  if ('type' in source) {
    candidate = source;
  } else {
    routeQuestionName = source.name;
    if (!Object.hasOwn(source.questions, routeQuestionName)) {
      throw new Error(
        `ClassifierNode '${nodeName}' routeQuestion ${JSON.stringify(routeQuestionName)} is not one of the questions: ${formatList(Object.keys(source.questions))}.`,
      );
    }
    candidate = source.questions[routeQuestionName];
  }
  if (candidate.type === 'score') {
    throw new Error(
      routeQuestionName !== undefined
        ? `ClassifierNode '${nodeName}' routeQuestion ${JSON.stringify(routeQuestionName)} is a score question, which cannot pick a route. Use a Choice or a Binary.`
        : `ClassifierNode '${nodeName}' cannot route on a Score question; use a Choice or a Binary.`,
    );
  }
  if (
    candidate.type === 'choice' &&
    Object.hasOwn(candidate.criteria, DEFAULT_ROUTE)
  ) {
    throw new Error(
      `ClassifierNode '${nodeName}' cannot route on the label "${DEFAULT_ROUTE}", which is reserved for DEFAULT_ROUTE.`,
    );
  }
  return candidate;
}

function validateAnswerKey(nodeName: string, answerKey: string): void {
  if (typeof answerKey !== 'string' || answerKey.trim().length === 0) {
    throw new InputValidationError(
      `ClassifierNode '${nodeName}' answerKey must not be empty when set.`,
    );
  }
  if (isInternalStateKey(answerKey)) {
    throw new InputValidationError(
      `ClassifierNode '${nodeName}' cannot use ADK-internal state key ${JSON.stringify(answerKey)} as answerKey.`,
    );
  }
  if (isDangerousPrototypeKey(answerKey)) {
    throw new InputValidationError(
      `ClassifierNode '${nodeName}' cannot use disallowed prototype key ${JSON.stringify(answerKey)} as answerKey.`,
    );
  }
}

function isDataObject(value: unknown): value is Record<string, unknown> {
  return (
    typeof value === 'object' &&
    value !== null &&
    Object.prototype.toString.call(value) === '[object Object]'
  );
}

function coerceNodeJson(
  value: unknown,
  depth = 0,
  seen = new Set<object>(),
): unknown {
  if (value === null || typeof value !== 'object') {
    return value;
  }
  if (value instanceof Date) {
    if (Number.isNaN(value.getTime())) {
      throw new Error('Invalid Date in JSON input.');
    }
    return value.toISOString();
  }
  if (!Array.isArray(value) && !isDataObject(value)) {
    return value;
  }
  if (depth >= MAX_JSON_CONTENT_DEPTH) {
    throw new Error(
      `JSON content exceeds maximum nesting depth of ${MAX_JSON_CONTENT_DEPTH}.`,
    );
  }
  if (seen.has(value)) {
    throw new Error('JSON content must not contain circular references.');
  }
  seen.add(value);
  try {
    if (Array.isArray(value)) {
      return value.map((item) => coerceNodeJson(item, depth + 1, seen));
    }
    const copy: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value)) {
      if (entry === undefined) {
        continue;
      }
      setOwnProperty(copy, key, coerceNodeJson(entry, depth + 1, seen));
    }
    return copy;
  } finally {
    seen.delete(value);
  }
}

function toClassifierInput(
  nodeName: string,
  nodeInput: unknown,
): ClassifierInput {
  if (nodeInput === null || nodeInput === undefined) {
    throw new WorkflowDataError(
      `ClassifierNode '${nodeName}' received no input to classify.`,
    );
  }
  if (typeof nodeInput === 'string' || isClassifierContentInput(nodeInput)) {
    return nodeInput;
  }
  if (Array.isArray(nodeInput) || isDataObject(nodeInput)) {
    try {
      return validateJSONContent(coerceNodeJson(nodeInput));
    } catch (error: unknown) {
      throw new WorkflowDataError(
        `ClassifierNode '${nodeName}' received an input that is not valid JSON content.`,
        {cause: error},
      );
    }
  }
  throw new WorkflowDataError(
    `ClassifierNode '${nodeName}' requires text, a JSON object or array, or Content input.`,
  );
}

/**
 * Routes a workflow on a {@link BaseClassifier}'s answers about its input.
 *
 * The node classifies its input and emits a route. With a single
 * {@link question}, the route is the chosen label for a {@link Choice}, or
 * `true`/`false` for a {@link Binary} decided by {@link threshold}. With
 * {@link questions}, the node asks all of them in one classifier call, and the
 * route comes from {@link routeQuestion}, from {@link routeFn}, or is omitted
 * when the node only records answers under {@link answerKey}. Its output is the
 * unchanged input, so the routed-to node receives what the classifier saw.
 *
 * When the node has routed outgoing edges, workflow graph validation checks
 * that every route is a possible answer (or declared in {@link routes}) and
 * that every expected route has an edge, unless a `DEFAULT_ROUTE` or
 * unconditional edge catches the rest.
 */
@experimental
export class ClassifierNode extends BaseNode {
  readonly [CLASSIFIER_NODE_SIGNATURE_SYMBOL] = true;

  /** The classifier that answers the configured question(s). */
  readonly classifier: BaseClassifier;
  /** The single question whose answer picks the route, if set. */
  readonly question?: Choice | Binary;
  /** Named questions (or a provider building them per run), if set. */
  readonly questions?: Readonly<Record<string, Question>> | QuestionsProvider;
  /** The question name whose answer picks the route with {@link questions}. */
  readonly routeQuestion?: string;
  /** Custom route selector receiving all answers and read-only context. */
  readonly routeFn?: RouteSelector;
  /** Declared routes when routes are determined at run time. */
  readonly routes?: ReadonlySet<RouteValue>;
  /** The probability at or above which a {@link Binary} routes `true`. */
  readonly threshold: number;
  /** The state key under which the serialized answer(s) are stored, if set. */
  readonly answerKey?: string;

  private readonly hasExplicitThreshold: boolean;
  private readonly questionsSource:
    Readonly<Record<string, Question>> | QuestionsProvider;
  private readonly routesAreDeclared: boolean;
  private readonly staticRouteQuestion?: Choice | Binary;

  constructor(config: ClassifierNodeConfig) {
    super(config);
    checkClassifierEnabled();
    if (!isBaseClassifier(config.classifier)) {
      throw new Error(
        `ClassifierNode '${this.name}' requires a BaseClassifier instance.`,
      );
    }
    const hasQuestion = config.question !== undefined;
    const hasQuestions = config.questions !== undefined;
    if (hasQuestion === hasQuestions) {
      throw new Error('Set exactly one of question and questions.');
    }

    let validatedQuestion: Choice | Binary | undefined;
    let validatedQuestions:
      Readonly<Record<string, Question>> | QuestionsProvider | undefined;
    let questionsSource: Readonly<Record<string, Question>> | QuestionsProvider;

    if (config.question !== undefined) {
      validatedQuestion = validateRouteQuestion(
        this.name,
        validateQuestion(config.question),
      );
      questionsSource = {[ROUTE_QUESTION_NAME]: validatedQuestion};
    } else if (typeof config.questions === 'function') {
      validatedQuestions = config.questions;
      questionsSource = config.questions;
    } else {
      const parsedQuestions = parseQuestionsRecord(config.questions);
      if (Object.keys(parsedQuestions).length === 0) {
        throw new Error('questions needs at least one question.');
      }
      validatedQuestions = parsedQuestions;
      questionsSource = parsedQuestions;
    }

    if (config.routeQuestion !== undefined && config.routeFn !== undefined) {
      throw new Error('Set at most one of routeQuestion and routeFn.');
    }
    if (config.routeQuestion !== undefined && hasQuestion) {
      throw new Error(
        'routeQuestion only applies to questions. With question, the question itself picks the route.',
      );
    }
    if (config.routeFn !== undefined && hasQuestion) {
      throw new Error(
        'routeFn only applies to questions. Use questions: {...} so each answer has a name.',
      );
    }

    const routesAreDeclared =
      config.routeFn !== undefined ||
      (config.routeQuestion !== undefined &&
        typeof validatedQuestions === 'function');

    let validatedRoutes: ReadonlySet<RouteValue> | undefined;
    if (config.routes !== undefined) {
      if (!routesAreDeclared) {
        throw new Error(
          'routes only applies with routeFn, or with routeQuestion on questions built by a function. Otherwise the routes are the labels of the route question.',
        );
      }
      validatedRoutes = validateDeclaredRoutes(this.name, config.routes);
    }

    let staticRouteQuestion: Choice | Binary | undefined;
    if (config.routeFn === undefined) {
      if (validatedQuestion !== undefined) {
        staticRouteQuestion = validatedQuestion;
      } else if (
        config.routeQuestion !== undefined &&
        validatedQuestions !== undefined &&
        typeof validatedQuestions !== 'function'
      ) {
        staticRouteQuestion = validateRouteQuestion(this.name, {
          questions: validatedQuestions,
          name: config.routeQuestion,
        });
      }
    }

    if (config.threshold !== undefined) {
      if (
        typeof config.threshold !== 'number' ||
        !Number.isFinite(config.threshold) ||
        config.threshold < 0 ||
        config.threshold > 1
      ) {
        throw new Error(
          `ClassifierNode '${this.name}' needs a threshold in [0, 1].`,
        );
      }
      const thresholdApplies =
        staticRouteQuestion !== undefined
          ? staticRouteQuestion.type === 'binary'
          : config.routeFn === undefined && routesAreDeclared;
      if (!thresholdApplies) {
        throw new Error(
          'threshold only applies to Binary questions that pick the route. A Choice always routes to the label the classifier chose.',
        );
      }
    }

    if (config.answerKey !== undefined) {
      validateAnswerKey(this.name, config.answerKey);
    }

    this.classifier = config.classifier;
    this.question = validatedQuestion;
    this.questions = validatedQuestions;
    this.routeQuestion = config.routeQuestion;
    this.routeFn = config.routeFn;
    this.routes = validatedRoutes;
    this.hasExplicitThreshold = config.threshold !== undefined;
    this.threshold = config.threshold ?? DEFAULT_CLASSIFIER_THRESHOLD;
    this.answerKey = config.answerKey;
    this.questionsSource = questionsSource;
    this.routesAreDeclared = routesAreDeclared;
    this.staticRouteQuestion = staticRouteQuestion;
  }

  private expectedRoutes(): ReadonlySet<RouteValue> | undefined {
    if (this.routesAreDeclared) {
      return this.routes;
    }
    if (this.staticRouteQuestion === undefined) {
      // Multi-question nodes with neither routeQuestion nor routeFn emit no route.
      return new Set<RouteValue>();
    }
    if (this.staticRouteQuestion.type === 'choice') {
      return new Set<RouteValue>(
        Object.keys(this.staticRouteQuestion.criteria),
      );
    }
    return new Set<RouteValue>([true, false]);
  }

  private validateSingleRouteFnValue(value: unknown): RouteValue {
    if (!isValidRouteValue(value)) {
      throw new WorkflowDataError(
        `routeFn of node '${this.name}' returned an invalid route; a route is a boolean, finite number, or string, an array of them, or null or undefined.`,
      );
    }
    if (this.routes !== undefined && !this.routes.has(value)) {
      throw new WorkflowDataError(
        `routeFn of node '${this.name}' returned route ${JSON.stringify(value)}, which is not one of its routes: ${formatList(this.routes)}.`,
      );
    }
    return value;
  }

  private validateRouteFnResult(rawRoute: unknown): Route | undefined {
    if (rawRoute === null || rawRoute === undefined) {
      return undefined;
    }
    if (Array.isArray(rawRoute)) {
      return Array.from(rawRoute, (value: unknown) =>
        this.validateSingleRouteFnValue(value),
      );
    }
    return this.validateSingleRouteFnValue(rawRoute);
  }

  private routeFor(answer: Answer, question: Choice | Binary): RouteValue {
    if (answer.type === 'refusal') {
      throw new WorkflowDataError(
        `Classifier for node '${this.name}' declined to answer, so the node has no route to take.`,
      );
    }
    if (question.type === 'choice' && answer.type === 'choice') {
      if (!Object.hasOwn(question.criteria, answer.choice)) {
        throw new WorkflowDataError(
          `Classifier for node '${this.name}' chose a label that is not one of its question's labels: ${formatList(Object.keys(question.criteria))}.`,
        );
      }
      return answer.choice;
    }
    if (question.type === 'binary' && answer.type === 'binary') {
      return answer.probability >= this.threshold;
    }
    throw new WorkflowDataError(
      `Classifier for node '${this.name}' returned a ${answer.type} answer to a ${question.type} question.`,
    );
  }

  override validateOutgoingEdges(edges: readonly Edge[]): void {
    const edgeRoutes = new Set<RouteValue>();
    let hasUnroutedEdge = false;
    let hasDefaultEdge = false;
    for (const edge of edges) {
      if (edge.route === null || edge.route === undefined) {
        hasUnroutedEdge = true;
        continue;
      }
      const routesOfEdge = Array.isArray(edge.route)
        ? edge.route
        : [edge.route];
      for (const route of routesOfEdge) {
        if (route === DEFAULT_ROUTE) {
          hasDefaultEdge = true;
        } else {
          edgeRoutes.add(route);
        }
      }
    }
    if (edgeRoutes.size === 0) {
      return;
    }
    const hasFallback = hasDefaultEdge || hasUnroutedEdge;

    const routes = this.expectedRoutes();
    if (routes === undefined) {
      if (!hasFallback) {
        throw new Error(
          `Graph validation failed. ClassifierNode '${this.name}' picks its route at run time, so the graph cannot check that every route it emits has an edge. Declare them in routes, or add a DEFAULT_ROUTE or unrouted edge.`,
        );
      }
      return;
    }
    if (routes.size === 0) {
      throw new Error(
        `Graph validation failed. ClassifierNode '${this.name}' emits no route, so its edges for ${formatList(edgeRoutes)} never fire. Set routeQuestion or routeFn, or use unrouted edges.`,
      );
    }

    // Routing-map object keys are strings in JavaScript: `graph_parser.ts`
    // normalizes integer and boolean keys (`{1: n}` -> `1`, `{true: n}` ->
    // `true`), and `Graph.getNextPendingNodes` matches routes by `String(...)`.
    // Check exact membership plus `String(route)` for non-string edge routes
    // so routing-map keys cover string labels (`'1'`, `'true'`), while explicit
    // `new Edge(..., 'true')` and `new Edge(..., '1')` remain rejected against
    // boolean or integer `routes`.
    const matchedRoutes = new Set<RouteValue>();
    const unknown: RouteValue[] = [];
    for (const route of edgeRoutes) {
      let matched = false;
      if (routes.has(route)) {
        matchedRoutes.add(route);
        matched = true;
      }
      if (typeof route !== 'string' && routes.has(String(route))) {
        matchedRoutes.add(String(route));
        matched = true;
      }
      if (!matched) {
        unknown.push(route);
      }
    }
    if (unknown.length > 0) {
      throw new Error(
        `Graph validation failed. ClassifierNode '${this.name}' has edges for routes it never emits: ${formatList(unknown)}. Its routes are ${formatList(routes)}.`,
      );
    }

    const missing: RouteValue[] = [];
    for (const route of routes) {
      if (!matchedRoutes.has(route)) {
        missing.push(route);
      }
    }
    // An unrouted edge always fires, so a missing label still continues there.
    if (missing.length > 0 && !hasFallback) {
      throw new Error(
        `Graph validation failed. ClassifierNode '${this.name}' has no edge for routes ${formatList(missing)}, so the branch would end when the classifier picks one. Add an edge for each, or a DEFAULT_ROUTE or unrouted edge.`,
      );
    }
  }

  private async resolveQuestions(ctx: NodeContext): Promise<{
    questions: Readonly<Record<string, Question>>;
    routeQuestion?: Choice | Binary;
  }> {
    if (typeof this.questionsSource !== 'function') {
      return {
        questions: this.questionsSource,
        routeQuestion: this.staticRouteQuestion,
      };
    }
    const built = await this.questionsSource(
      new ReadonlyContext(ctx.invocationContext),
    );
    let questions: Record<string, Question>;
    try {
      questions = parseQuestionsRecord(built);
    } catch (error: unknown) {
      throw new WorkflowDataError(
        `The questions function of node '${this.name}' did not return a plain object mapping names to questions: ${formatError(error)}`,
        {cause: error},
      );
    }
    if (Object.keys(questions).length === 0) {
      throw new WorkflowDataError(
        `The questions function of node '${this.name}' returned no questions.`,
      );
    }
    let routeQuestion: Choice | Binary | undefined;
    if (this.routeQuestion !== undefined) {
      try {
        routeQuestion = validateRouteQuestion(this.name, {
          questions,
          name: this.routeQuestion,
        });
      } catch (error: unknown) {
        throw new WorkflowDataError(formatError(error), {cause: error});
      }
      if (this.hasExplicitThreshold && routeQuestion.type !== 'binary') {
        throw new WorkflowDataError(
          'threshold only applies to Binary route questions. A Choice always routes to the label the classifier chose.',
        );
      }
    }
    return {questions, routeQuestion};
  }

  private resolveQuestionRoute(
    response: ClassifierResponse,
    routeQuestion: Choice | Binary,
  ): RouteValue {
    const name = this.routeQuestion ?? ROUTE_QUESTION_NAME;
    if (!Object.hasOwn(response.answers, name)) {
      throw new WorkflowDataError(
        `Classifier for node '${this.name}' returned no answer.`,
      );
    }
    const routeValue = this.routeFor(response.answers[name], routeQuestion);
    if (this.routes !== undefined && !this.routes.has(routeValue)) {
      throw new WorkflowDataError(
        `ClassifierNode '${this.name}' picked route ${JSON.stringify(routeValue)}, which is not one of its routes: ${formatList(this.routes)}.`,
      );
    }
    return routeValue;
  }

  protected override async *runImpl(
    ctx: NodeContext,
    input: unknown,
  ): AsyncGenerator<Event, void, void> {
    const classifierInput = toClassifierInput(this.name, input);
    const {questions, routeQuestion} = await this.resolveQuestions(ctx);
    const response = await this.classifier.classify({
      input: classifierInput,
      questions,
      abortSignal: ctx.abortSignal,
    });
    let validated: ClassifierResponse;
    try {
      validated = validateClassifierResponse(response);
    } catch (error: unknown) {
      throw new WorkflowDataError(
        `Classifier for node '${this.name}' returned an invalid response: ${formatError(error)}`,
        {cause: error},
      );
    }
    const route =
      this.routeFn !== undefined
        ? this.validateRouteFnResult(
            await this.routeFn(
              validated,
              new ReadonlyContext(ctx.invocationContext),
            ),
          )
        : routeQuestion !== undefined
          ? this.resolveQuestionRoute(validated, routeQuestion)
          : undefined;

    if (this.answerKey !== undefined) {
      if (this.question !== undefined) {
        ctx.state.set(
          this.answerKey,
          serializeAnswer(validated.answers[ROUTE_QUESTION_NAME]),
        );
      } else {
        const serializedAnswers: Record<string, Record<string, unknown>> = {};
        for (const name of Object.keys(questions)) {
          if (Object.hasOwn(validated.answers, name)) {
            setOwnProperty(
              serializedAnswers,
              name,
              serializeAnswer(validated.answers[name]),
            );
          }
        }
        ctx.state.set(this.answerKey, serializedAnswers);
      }
    }

    let stateDelta: Record<string, unknown> | undefined;
    const keys = Object.keys(ctx.actions.stateDelta);
    if (keys.length > 0) {
      stateDelta = {};
      for (const key of keys) {
        setOwnProperty(stateDelta, key, ctx.actions.stateDelta[key]);
        carryDeltaStamp(ctx.actions.stateDelta, stateDelta, key);
      }
    }
    yield createEvent({
      author: this.name,
      invocationId: ctx.invocationId,
      branch: ctx.branch,
      output: input,
      ...(route !== undefined ? {route} : {}),
      actions: stateDelta ? {stateDelta} : undefined,
    });
  }
}
