/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  Content,
  type GenerateContentResponseUsageMetadata,
} from '@google/genai';
import {
  type Attributes,
  context,
  type Context,
  createContextKey,
  propagation,
  type Span,
  SpanStatusCode,
  trace,
} from '@opentelemetry/api';
import type {AnyValueMap} from '@opentelemetry/api-logs';

import type {BaseAgent} from '../../agents/base_agent.js';
import type {InvocationContext} from '../../agents/invocation_context.js';
import type {RunConfig} from '../../agents/run_config.js';
import type {Event} from '../../events/event.js';
import type {CacheMetadata} from '../../models/cache_metadata.js';
import type {LlmRequest} from '../../models/llm_request.js';
import type {LlmResponse} from '../../models/llm_response.js';
import type {ContextCompactionTrigger} from '../../plugins/base_plugin.js';
import type {Skill} from '../../skills/skill.js';
import type {BaseTool} from '../../tools/base_tool.js';
import {logger} from '../../utils/logger.js';
import type {BaseNode} from '../../workflow/base_node.js';

import {
  captureAccumulators,
  claimEntrypointWorkflowFrame,
  openAgentFrame,
  openWorkflowFrame,
} from './internal/common/accumulators.js';
import {
  ContextCacheAttr,
  GcpAttr,
  GenAiAttr,
  USER_ID_ATTR,
} from './internal/common/attributes.js';
import {
  isExperimentalFeatureEnabled,
  resolveTelemetryConfig,
  shouldAddContentToLogs,
  type TelemetryConfig,
} from './internal/common/config.js';
import {
  resolveErrorType,
  resolveToolResponseErrorType,
} from './internal/common/error.js';
import {isReportedFinishReason} from './internal/common/finish_reason.js';
import {
  buildOutputMessage,
  buildRequestOperationDetails,
  type OperationDetails,
  withoutContent,
} from './internal/common/genai_messages.js';
import {resolveProviderName} from './internal/common/provider_name.js';
import {TokenUsage} from './internal/common/token_usage.js';
import {emitInferenceOperationDetails} from './internal/logs/inference.js';
import {
  readMcpHttpExchangeSettings,
  reportMcpHttpExchange,
} from './internal/logs/mcp.js';
import {
  recordAgentDuration,
  recordAgentTotals,
} from './internal/metrics/agent.js';
import {notifyInferenceStart} from './internal/metrics/inference_start_hook.js';
import {
  recordSkillLoad,
  recordSkillScriptExecution,
  recordToolDuration,
} from './internal/metrics/tool.js';
import {
  recordWorkflowDuration,
  recordWorkflowTotals,
} from './internal/metrics/workflow.js';
import {buildAgentInvocationAttributes} from './internal/trace/agent.js';
import {nowHrTime} from './internal/trace/clock.js';
import {
  buildCompactionResultAttributes,
  startCompactionSpan,
} from './internal/trace/compaction.js';
import {
  buildResponseAttributes,
  setInferenceOperationDetails,
  setInferenceResponseAttributes,
  startInferenceSpan,
} from './internal/trace/inference.js';
import {setSendDataAttributes} from './internal/trace/live.js';
import {
  hasOwnInvocationSpan,
  setAssociatedEventIds,
  startNodeSpan,
} from './internal/trace/node.js';
import {
  addMissingHeaders,
  INCOMING_HEADERS_GETTER,
  type IncomingHeaders,
} from './internal/trace/propagation.js';
import {
  buildMergedToolCallsAttributes,
  buildToolCallAttributes,
  setSkillSpanAttributes,
  type SkillReport,
  type ToolCallOutcome,
} from './internal/trace/tool.js';
import {
  bindOtelContextToAsyncGenerator,
  getTracer,
  setSpanError,
} from './internal/trace/tracer.js';
import {startWorkflowSpan} from './internal/trace/workflow.js';

export type {
  ContentCapturingMode,
  ExperimentalFeature,
  TelemetryConfig,
} from './internal/common/config.js';
export type {IncomingHeaders} from './internal/trace/propagation.js';

function nowMillis(): number {
  return typeof performance !== 'undefined' ? performance.now() : Date.now();
}

function elapsedSeconds(startMillis: number): number {
  return Math.max(0, (nowMillis() - startMillis) / 1000);
}

interface StartedScope {
  readonly context: Context;
  end(error?: unknown): void;
}

/**
 * Drives a generator under a scope that `start` opens on the first pull, with
 * the scope's context bound to every step. The scope ends when the generator
 * finishes, and records the error if one escapes it.
 */
function streamInScope<T>(
  start: () => StartedScope,
  createGenerator: () => AsyncGenerator<T, void, void>,
): AsyncGenerator<T, void, void> {
  return (async function* () {
    const scope = start();
    try {
      yield* bindOtelContextToAsyncGenerator(
        scope.context,
        context.with(scope.context, createGenerator),
      );
    } catch (error: unknown) {
      scope.end(error);
      throw error;
    } finally {
      scope.end();
    }
  })();
}

function startWorkflowScope({
  workflowName,
  sessionId,
  entrypoint,
  telemetry,
}: {
  readonly workflowName: string;
  readonly sessionId: string;
  readonly entrypoint?: object;
  /** The run's telemetry overrides, when the scope is opened for a run. */
  readonly telemetry?: TelemetryConfig;
}): SyncStartedScope & StartedScope {
  const startMillis = nowMillis();
  const parentContext = context.active();
  const {frame, context: frameContext} = openWorkflowFrame({
    workflowName,
    config: resolveTelemetryConfig(telemetry),
    entrypoint,
    parentContext,
  });
  const nested = frame.parent !== undefined;
  const span = startWorkflowSpan({
    workflowName,
    sessionId,
    nested,
    parentContext,
  });
  const ctx = trace.setSpan(frameContext, span);
  let ended = false;
  return {
    context: ctx,
    run: (fn) => context.with(ctx, fn),
    end(error?: unknown): void {
      if (ended) {
        return;
      }
      ended = true;
      let errorType: string | undefined;
      if (error !== undefined) {
        errorType = resolveErrorType(error);
        setSpanError(span, error);
      }
      span.end(nowHrTime());
      recordWorkflowDuration({
        workflowName,
        durationSeconds: elapsedSeconds(startMillis),
        nested,
        errorType,
      });
      recordWorkflowTotals({
        rootAgentName: frame.rootAgentName,
        workflowName,
        nested,
        totals: frame.totals,
        config: frame.config,
      });
    },
  };
}

/** Parameters for starting an invocation with {@link recordInvocation}. */
export interface RecordInvocationParams {
  /** The runner's root agent or workflow. */
  readonly entrypoint: BaseNode;
  /** The session the invocation runs in. */
  readonly sessionId: string;
  /** The run's config, whose `telemetry` overrides apply to the invocation. */
  readonly runConfig?: RunConfig;
}

/**
 * Wraps a runner invocation in its root `invoke_workflow {entrypoint}` span.
 *
 * Every workflow started inside the invocation is nested below this span. A
 * workflow entrypoint runs inside it rather than opening a second one.
 */
export function recordInvocation<T>(
  {entrypoint, sessionId, runConfig}: RecordInvocationParams,
  createGenerator: () => AsyncGenerator<T, void, void>,
): AsyncGenerator<T, void, void> {
  return streamInScope(
    () =>
      startWorkflowScope({
        workflowName: entrypoint.name,
        sessionId,
        entrypoint,
        telemetry: runConfig?.telemetry,
      }),
    createGenerator,
  );
}

/** Parameters for starting an `invoke_agent` instrumentation scope. */
export interface RecordAgentInvocationParams {
  readonly agent: BaseAgent;
  /** The context the agent was invoked with. */
  readonly invocationContext: InvocationContext;
}

/**
 * Wraps an agent invocation in an `invoke_agent {agent.name}` span.
 */
export function recordAgentInvocation<T>(
  {agent, invocationContext}: RecordAgentInvocationParams,
  createGenerator: () => AsyncGenerator<T, void, void>,
): AsyncGenerator<T, void, void> {
  return streamInScope(() => {
    const startMillis = nowMillis();
    const config = resolveTelemetryConfig(
      invocationContext.runConfig?.telemetry,
    );
    const parentContext = context.active();
    const {frame, context: frameContext} = openAgentFrame(parentContext);
    const span = getTracer().startSpan(
      `invoke_agent ${agent.name}`,
      {
        startTime: nowHrTime(),
        attributes: buildAgentInvocationAttributes({
          agent,
          // Read defensively: telemetry must not fail a run whose context was
          // assembled without a session.
          sessionId: invocationContext.session?.id,
        }),
      },
      parentContext,
    );
    const ctx = trace.setSpan(frameContext, span);
    let ended = false;
    return {
      context: ctx,
      end(error?: unknown): void {
        if (ended) {
          return;
        }
        ended = true;
        let errorType: string | undefined;
        if (error !== undefined) {
          errorType = resolveErrorType(error);
          setSpanError(span, error);
        }
        span.end(nowHrTime());
        recordAgentDuration({
          agentName: agent.name,
          durationSeconds: elapsedSeconds(startMillis),
          errorType,
        });
        recordAgentTotals({
          agentName: agent.name,
          totals: frame.totals,
          config,
        });
      },
    };
  }, createGenerator);
}

/** Parameters for recording one model call with {@link recordInference}. */
export interface RecordInferenceParams {
  readonly invocationContext: InvocationContext;
  readonly llmRequest: LlmRequest;
  /** The event the model's responses are merged into. */
  readonly modelResponseEvent: Event;
}

/** The state of one model call while its `generate_content` span is open. */
interface Inference {
  /** The context carrying the `generate_content` span. */
  readonly context: Context;
  /**
   * Records a response; ends the span when a non-partial response reports a
   * finish reason.
   */
  record(llmResponse: LlmResponse): void;
  /** Ends the call, once: ends the span if still open and accumulates totals. */
  finish(failure?: {error: unknown}): void;
}

function startInference({
  invocationContext,
  llmRequest,
  modelResponseEvent,
}: RecordInferenceParams): Inference {
  const config = resolveTelemetryConfig(invocationContext.runConfig?.telemetry);
  const accumulators = captureAccumulators(context.active());
  const agentName = invocationContext.agent?.name;
  const commonAttributes: Attributes = {
    ...(agentName ? {[GenAiAttr.AGENT_NAME]: agentName} : {}),
    [GenAiAttr.CONVERSATION_ID]: invocationContext.session?.id,
    [GcpAttr.EVENT_ID]: modelResponseEvent.id,
    [GcpAttr.INVOCATION_ID]: invocationContext.invocationId,
    [GenAiAttr.PROVIDER_NAME]: resolveProviderName(llmRequest.model),
  };
  const span = startInferenceSpan({llmRequest, commonAttributes});
  notifyInferenceStart();
  const requestDetails = buildRequestOperationDetails(llmRequest);
  const outputMessages: AnyValueMap[] = [];
  const partialOutputMessages: AnyValueMap[] = [];
  let responseAttributes: Attributes = {};
  let newestUsage: GenerateContentResponseUsageMetadata | undefined;
  let newestCacheCreation: number | undefined;
  let spanEnded = false;
  let finished = false;

  const endSpan = (failure?: {error: unknown}): void => {
    if (spanEnded) {
      return;
    }
    spanEnded = true;
    if (failure) {
      setSpanError(span, failure.error);
    }
    const finalOutputMessages =
      outputMessages.length > 0 ? outputMessages : partialOutputMessages;
    const details: OperationDetails =
      finalOutputMessages.length > 0
        ? {...requestDetails, [GenAiAttr.OUTPUT_MESSAGES]: finalOutputMessages}
        : requestDetails;
    const captureContent = shouldAddContentToLogs(config);
    emitInferenceOperationDetails(span, {
      ...commonAttributes,
      ...(captureContent
        ? {[USER_ID_ATTR]: invocationContext.session?.userId}
        : {}),
      ...responseAttributes,
      ...(captureContent ? details : withoutContent(details)),
    });
    setInferenceOperationDetails(span, details, config);
    span.end(nowHrTime());
  };

  return {
    context: trace.setSpan(context.active(), span),
    record(llmResponse: LlmResponse): void {
      newestUsage = llmResponse.usageMetadata ?? newestUsage;
      newestCacheCreation =
        llmResponse.cacheCreationTokenCount ?? newestCacheCreation;
      if (spanEnded) {
        return;
      }
      setInferenceResponseAttributes(span, llmResponse, config);
      responseAttributes = {
        ...responseAttributes,
        ...buildResponseAttributes(llmResponse),
      };
      const outputMessage = buildOutputMessage(llmResponse);
      if (outputMessage) {
        if (llmResponse.partial === true) {
          partialOutputMessages.push(outputMessage);
        } else {
          outputMessages.push(outputMessage);
        }
      }
      // The call ends at the first non-partial response that says why
      // generation stopped, which closes the span after aggregated content and
      // usage arrive and before the response reaches the caller (keeping
      // downstream tool execution outside the span). Partial chunks never run
      // tools and are often followed by a final non-partial aggregate.
      if (
        llmResponse.partial !== true &&
        isReportedFinishReason(llmResponse.finishReason)
      ) {
        endSpan();
      }
    },
    finish(failure?: {error: unknown}): void {
      if (finished) {
        return;
      }
      finished = true;
      endSpan(failure);
      accumulators.addInferenceCall();
      if (newestUsage !== undefined) {
        const usage = new TokenUsage(newestUsage, newestCacheCreation);
        if (usage.input !== undefined || usage.output !== undefined) {
          accumulators.addTokens(usage);
        }
      }
    },
  };
}

/**
 * Wraps one model call in a `generate_content {model}` span and its
 * `gen_ai.client.inference.operation.details` log record.
 *
 * Returns the model's responses unchanged. The span is current only while the
 * model stream is being pulled, never while the caller handles a response, and
 * it ends at the first non-partial response that reports a finish reason,
 * before that response is returned. If the stream ends, fails or is closed before
 * one arrives, the span ends then. Each call emits exactly one log record, while
 * the span is still open.
 */
export function recordInference(
  params: RecordInferenceParams,
  createStream: () => AsyncGenerator<LlmResponse, void, void>,
): AsyncGenerator<LlmResponse, void, void> {
  return (async function* () {
    const inference = startInference(params);
    try {
      for await (const llmResponse of bindOtelContextToAsyncGenerator(
        inference.context,
        context.with(inference.context, createStream),
      )) {
        inference.record(llmResponse);
        yield llmResponse;
      }
    } catch (error: unknown) {
      inference.finish({error});
      throw error;
    } finally {
      inference.finish();
    }
  })();
}

/** Parameters for recording a live `send_data` span. */
export interface RecordSendDataParams {
  readonly invocationContext: InvocationContext;
  readonly eventId: string;
  readonly data: Content[];
}

/**
 * Wraps an async operation in a `send_data` span and records the live data
 * payload attributes when the operation completes.
 */
export async function recordSendData<T>(
  params: RecordSendDataParams,
  fn: () => Promise<T>,
): Promise<T> {
  return getTracer().startActiveSpan(
    'send_data',
    {startTime: nowHrTime()},
    async (span) => {
      try {
        const result = await fn();
        setSendDataAttributes(span, params);
        return result;
      } finally {
        span.end(nowHrTime());
      }
    },
  );
}

const TOOL_SCOPE_KEY = createContextKey('adk_tool_scope');

/** What a running tool reports back to its `execute_tool` span. */
interface ToolScopeState {
  skill: SkillReport | undefined;
}

function isToolScopeState(value: unknown): value is ToolScopeState {
  return typeof value === 'object' && value !== null && 'skill' in value;
}

/** Parameters for starting an `execute_tool` instrumentation scope. */
export interface RecordToolExecutionParams {
  readonly tool: BaseTool;
  readonly args: Record<string, unknown>;
  readonly invocationContext: InvocationContext;
}

/** Parameters for recording a completed tool execution on its scope. */
export interface ToolExecutionSuccessParams {
  readonly functionResponseEvent?: Event;
  /**
   * The raw value returned by the tool before normalization into a
   * `functionResponse` event, used to inspect any response-reported error type.
   */
  readonly rawResult: unknown;
}

/** Scope handle passed to the body of {@link recordToolExecution}. */
export interface ToolExecutionScope {
  /**
   * Records the tool's response, including an error the tool reported in it
   * rather than throwing.
   */
  recordSuccess(params: ToolExecutionSuccessParams): void;
}

/**
 * Wraps a single tool call in an `execute_tool {tool.name}` span.
 *
 * An error that escapes `fn` is recorded on the span as `error.type` and an
 * ERROR status, as is an error the tool reports in its response. Skill tools
 * running inside report to the span through {@link recordSkillActivity}.
 */
export async function recordToolExecution<T>(
  {tool, args, invocationContext}: RecordToolExecutionParams,
  fn: (scope: ToolExecutionScope) => Promise<T>,
): Promise<T> {
  const startMillis = nowMillis();
  const config = resolveTelemetryConfig(invocationContext.runConfig?.telemetry);
  const accumulators = captureAccumulators(context.active());
  const toolScope: ToolScopeState = {skill: undefined};
  return getTracer().startActiveSpan(
    `execute_tool ${tool.name}`,
    {startTime: nowHrTime()},
    context.active().setValue(TOOL_SCOPE_KEY, toolScope),
    async (span) => {
      let outcome: ToolCallOutcome = {kind: 'response'};
      try {
        return await fn({
          recordSuccess({functionResponseEvent, rawResult}): void {
            outcome = {
              kind: 'response',
              functionResponseEvent,
              errorType: resolveToolResponseErrorType({
                tool,
                rawResult,
                actions: functionResponseEvent?.actions,
              }),
            };
          },
        });
      } catch (error: unknown) {
        outcome = {kind: 'error', errorType: resolveErrorType(error)};
        setSpanError(span, error);
        throw error;
      } finally {
        const agentName = invocationContext.agent?.name;
        span.setAttributes(
          buildToolCallAttributes({
            tool,
            args,
            agentName,
            outcome,
            config,
          }),
        );
        if (outcome.kind === 'response' && outcome.errorType !== undefined) {
          // Without an explicit status the span reads as successful. The
          // message repeats the type rather than the tool's error text, which
          // the content capture setting does not gate.
          span.setStatus({
            code: SpanStatusCode.ERROR,
            message: outcome.errorType,
          });
        }
        const skillReport = toolScope.skill;
        if (skillReport) {
          setSkillSpanAttributes(span, tool.name, skillReport);
          if (skillReport.isSkillLoad) {
            accumulators.addSkillLoad();
            if (agentName !== undefined) {
              recordSkillLoad({
                agentName,
                skill: skillReport.skill,
                errorType: outcome.errorType,
                config,
              });
            }
          } else if (
            skillReport.isSkillScript &&
            skillReport.resourceName !== undefined &&
            agentName !== undefined
          ) {
            recordSkillScriptExecution({
              agentName,
              skill: skillReport.skill,
              scriptPath: skillReport.resourceName,
              config,
            });
          }
        }
        span.end(nowHrTime());
        accumulators.addToolCall();
        recordToolDuration({
          agentName: agentName ?? '',
          toolName: tool.name,
          toolType: tool.constructor.name,
          durationSeconds: elapsedSeconds(startMillis),
          errorType: outcome.errorType,
        });
      }
    },
  );
}

/** What a skill tool is doing, reported with {@link recordSkillActivity}. */
export type SkillActivity =
  | {readonly kind: 'load'; readonly skillName: string}
  | {
      readonly kind: 'resource';
      readonly skillName: string;
      readonly resourcePath: string;
    }
  | {
      readonly kind: 'script';
      readonly skillName: string;
      readonly scriptPath: string;
    };

/** Handle returned by {@link recordSkillActivity}. */
export interface SkillActivityScope {
  /** Records the skill the tool resolved. */
  recordSkill(skill: Skill): void;
}

const NO_OP_SKILL_ACTIVITY_SCOPE: SkillActivityScope = Object.freeze({
  recordSkill(): void {},
});

function toSkillReport(activity: SkillActivity): SkillReport {
  switch (activity.kind) {
    case 'load':
      return {skillName: activity.skillName, isSkillLoad: true};
    case 'resource':
      return {
        skillName: activity.skillName,
        resourceName: activity.resourcePath,
        isSkillLoad: false,
      };
    case 'script':
      return {
        skillName: activity.skillName,
        resourceName: activity.scriptPath,
        isSkillLoad: false,
        isSkillScript: true,
      };
    default: {
      const exhaustive: never = activity;
      throw new Error(`Unknown skill activity: ${JSON.stringify(exhaustive)}`);
    }
  }
}

/**
 * Reports what a skill tool is doing to the `execute_tool` span it runs
 * under, which is renamed after the skill and records its attributes when the
 * tool call ends.
 *
 * Does nothing outside a tool call. A second report in the same tool call
 * replaces the first.
 */
export function recordSkillActivity(
  activity: SkillActivity,
): SkillActivityScope {
  const toolScope = context.active().getValue(TOOL_SCOPE_KEY);
  if (!isToolScopeState(toolScope)) {
    return NO_OP_SKILL_ACTIVITY_SCOPE;
  }
  const report = toSkillReport(activity);
  toolScope.skill = report;
  return {
    recordSkill(skill: Skill): void {
      toolScope.skill = {...report, skill};
    },
  };
}

/** Parameters for recording a merged tool calls span. */
export interface RecordMergedToolCallsParams {
  /** The id of the event that merges the parallel tool responses. */
  readonly responseEventId: string;
}

/**
 * Starts and immediately ends an `execute_tool (merged)` span for parallel
 * tool calls whose responses were merged into one event.
 */
export function recordMergedToolCalls({
  responseEventId,
}: RecordMergedToolCallsParams): void {
  const timestamp = nowHrTime();
  getTracer()
    .startSpan('execute_tool (merged)', {
      startTime: timestamp,
      attributes: buildMergedToolCallsAttributes(responseEventId),
    })
    .end(timestamp);
}

/**
 * A synchronously started span scope for workflow orchestration.
 *
 * Workflow and node scopes return this handle instead of wrapping a callback.
 * Their spans must start at the moment the work is scheduled, and the scope
 * must hand the caller's promise back unchanged: an `async` wrapper adds
 * promise ticks, which changes how concurrently scheduled nodes interleave.
 */
export interface SyncStartedScope {
  /**
   * Runs `fn` with this scope's span as the active span and returns its result
   * as is, without awaiting it.
   */
  run<T>(fn: () => T): T;
  /**
   * Ends the span, with an ERROR status when `error` is given. Safe to call
   * more than once; only the first call counts.
   */
  end(error?: unknown): void;
}

const PASS_THROUGH_SCOPE: SyncStartedScope = Object.freeze({
  run: <T>(fn: () => T): T => fn(),
  end(): void {},
});

function startSyncScope(
  span: Span,
  ctx: Context,
  onSuccess?: () => void,
): SyncStartedScope {
  let ended = false;
  return {
    run: (fn) => context.with(ctx, fn),
    end(error?: unknown): void {
      if (ended) {
        return;
      }
      ended = true;
      if (error === undefined) {
        onSuccess?.();
      } else {
        setSpanError(span, error);
      }
      span.end(nowHrTime());
    },
  };
}

/** Parameters for starting an `invoke_workflow` instrumentation scope. */
export interface RecordWorkflowInvocationParams {
  readonly workflow: BaseNode;
  readonly sessionId: string;
}

/**
 * Starts the `invoke_workflow {workflow.name}` scope of a workflow run,
 * synchronously.
 *
 * The workflow the runner was entered at runs in the runner's span instead,
 * so its scope opens nothing. A workflow started inside another workflow is
 * marked nested. The caller runs the orchestration through `scope.run` and
 * calls `scope.end()` once it settles.
 */
export function recordWorkflowInvocation({
  workflow,
  sessionId,
}: RecordWorkflowInvocationParams): SyncStartedScope {
  const entrypointContext = claimEntrypointWorkflowFrame(workflow);
  if (entrypointContext) {
    return {run: (fn) => context.with(entrypointContext, fn), end(): void {}};
  }
  return startWorkflowScope({
    workflowName: workflow.name,
    sessionId,
  });
}

/** Parameters for starting a workflow node's instrumentation scope. */
export interface RecordNodeInvocationParams {
  readonly node: BaseNode;
  /** The name the node runs under, which may differ from `node.name`. */
  readonly nodeName: string;
  readonly sessionId: string;
}

/** Scope handle returned by {@link recordNodeInvocation}. */
export interface NodeInvocationScope extends SyncStartedScope {
  /** Records an event the node emitted. */
  recordEvent(event: Event): void;
}

const PASS_THROUGH_NODE_SCOPE: NodeInvocationScope = Object.freeze({
  ...PASS_THROUGH_SCOPE,
  recordEvent(): void {},
});

/**
 * Starts the scope of one workflow node run, synchronously.
 *
 * A plain node runs in an `invoke_node {nodeName}` span that records the ids
 * of the events it emitted. An agent or workflow node opens no node span: its
 * own `invoke_agent` or `invoke_workflow` span stands for it.
 *
 * The span's parent is the span active at the call, so call this when the node
 * is scheduled. The caller runs the node body through `scope.run` and calls
 * `scope.end()` when the node work finishes.
 */
export function recordNodeInvocation({
  node,
  nodeName,
  sessionId,
}: RecordNodeInvocationParams): NodeInvocationScope {
  if (hasOwnInvocationSpan(node)) {
    return PASS_THROUGH_NODE_SCOPE;
  }
  const span = startNodeSpan({nodeName, sessionId});
  const eventIds: string[] = [];
  return {
    ...startSyncScope(span, trace.setSpan(context.active(), span), () =>
      setAssociatedEventIds(span, eventIds),
    ),
    recordEvent(event: Event): void {
      eventIds.push(event.id);
    },
  };
}

/** Parameters for recording a context compaction. */
export interface RecordCompactionParams {
  readonly invocationContext: InvocationContext;
  readonly trigger: ContextCompactionTrigger;
}

/**
 * Wraps a context compaction in a `compact_events {trigger}` span, recording
 * the summary event it added to the session.
 */
export async function recordCompaction<T>(
  {invocationContext, trigger}: RecordCompactionParams,
  fn: () => Promise<T>,
): Promise<T> {
  const {session} = invocationContext;
  const eventsBefore = [...session.events];
  const accumulators = captureAccumulators(context.active());
  const span = startCompactionSpan({sessionId: session.id, trigger});
  return context.with(trace.setSpan(context.active(), span), async () => {
    try {
      const result = await fn();
      const attributes = buildCompactionResultAttributes(
        eventsBefore,
        session.events,
      );
      span.setAttributes(attributes);
      if (GenAiAttr.COMPACTION_RESULT_EVENT_ID in attributes) {
        accumulators.addCompaction();
      }
      return result;
    } catch (error: unknown) {
      setSpanError(span, error);
      throw error;
    } finally {
      span.end(nowHrTime());
    }
  });
}

/**
 * Wraps Gemini context-cache handling in an active `handle_context_caching`
 * span and records the resulting cache action and name.
 */
export async function recordContextCaching(
  fn: () => Promise<CacheMetadata | undefined>,
): Promise<CacheMetadata | undefined> {
  return getTracer().startActiveSpan(
    'handle_context_caching',
    {startTime: nowHrTime()},
    async (span) => {
      try {
        const cacheMetadata = await fn();
        if (cacheMetadata) {
          if (cacheMetadata.cacheName) {
            span.setAttributes({
              [ContextCacheAttr.CACHE_ACTION]: 'active_cache',
              [ContextCacheAttr.CACHE_NAME]: cacheMetadata.cacheName,
            });
          } else {
            span.setAttribute(
              ContextCacheAttr.CACHE_ACTION,
              'fingerprint_only',
            );
          }
        }
        return cacheMetadata;
      } catch (error: unknown) {
        setSpanError(span, error);
        throw error;
      } finally {
        span.end(nowHrTime());
      }
    },
  );
}

/** Parameters for recording a `create_cache` span with {@link recordCacheCreation}. */
export interface RecordCacheCreationParams {
  /** Number of leading request contents stored in the cache. */
  readonly cacheContentsCount: number;
  /** Target model identifier for the cached content. */
  readonly model: string;
  /** Requested time-to-live in seconds. */
  readonly ttlSeconds: number;
}

/**
 * Wraps explicit Gemini cache creation in an active `create_cache` span and
 * records request attributes and the created cache name.
 */
export async function recordCacheCreation(
  {cacheContentsCount, model, ttlSeconds}: RecordCacheCreationParams,
  fn: () => Promise<CacheMetadata | undefined>,
): Promise<CacheMetadata | undefined> {
  return getTracer().startActiveSpan(
    'create_cache',
    {
      startTime: nowHrTime(),
      attributes: {
        [ContextCacheAttr.CACHE_CONTENTS_COUNT]: cacheContentsCount,
        [ContextCacheAttr.MODEL]: model,
        [ContextCacheAttr.TTL_SECONDS]: ttlSeconds,
      },
    },
    async (span) => {
      try {
        const cacheMetadata = await fn();
        if (cacheMetadata?.cacheName) {
          span.setAttribute(
            ContextCacheAttr.CACHE_NAME,
            cacheMetadata.cacheName,
          );
        }
        return cacheMetadata;
      } catch (error: unknown) {
        setSpanError(span, error);
        throw error;
      } finally {
        span.end(nowHrTime());
      }
    },
  );
}

/** A `fetch` as the MCP HTTP transports call it. */
export type McpFetch = (
  url: string | URL,
  init?: Parameters<typeof globalThis.fetch>[1],
) => Promise<Response>;

/**
 * Returns a `fetch` for an MCP HTTP transport that reports each exchange as
 * an `adk.experimental.mcp.http.client.response.end` log record, parented to
 * the span active when the request was sent.
 *
 * Returns `fetch` unchanged, `undefined` included, unless the experimental
 * `mcp` telemetry feature is enabled in the environment, which is read when
 * this is called, so call it when the transport is built. The returned
 * function sends each request with `fetch`, or the global `fetch` when that is
 * `undefined`, and resolves with its response as soon as it arrives: the
 * record is written in the background, and a failure to write it is logged,
 * never thrown.
 */
export function instrumentMcpFetch(
  fetch: McpFetch | undefined,
): McpFetch | undefined {
  if (!isExperimentalFeatureEnabled(resolveTelemetryConfig(), 'mcp')) {
    return fetch;
  }
  return async (
    url: string | URL,
    init?: Parameters<McpFetch>[1],
  ): Promise<Response> => {
    const settings = readMcpHttpExchangeSettings();
    const requestContext = context.active();
    const response = await (fetch ?? globalThis.fetch)(url, init);
    void reportMcpHttpExchange({
      url,
      init,
      response,
      settings,
      context: requestContext,
    }).catch((error: unknown) => {
      logger.warn(
        `Failed to record an MCP HTTP exchange: ${resolveErrorType(error)}`,
      );
    });
    return response;
  };
}

/** A `fetch`-compatible function. */
export type FetchFunction<
  TInput extends Parameters<typeof globalThis.fetch>[0] = Parameters<
    typeof globalThis.fetch
  >[0],
> = (
  input: TInput,
  init?: Parameters<typeof globalThis.fetch>[1],
) => Promise<Response>;

/**
 * Injects the active trace context into a new carrier object using the
 * globally registered OpenTelemetry propagator.
 *
 * Returns the populated carrier when at least one entry is written, or
 * `undefined` when no trace context is active or injection fails. A propagator
 * error is logged, never thrown.
 */
export function injectTraceContext(): Record<string, string> | undefined {
  const carrier: Record<string, string> = {};
  try {
    propagation.inject(context.active(), carrier);
  } catch (error: unknown) {
    logger.warn(`Failed to inject trace context: ${resolveErrorType(error)}`);
    return undefined;
  }
  return Object.keys(carrier).length > 0 ? carrier : undefined;
}

/**
 * Returns a `fetch` that sends the active trace context with each request.
 *
 * At each call, the globally registered propagator writes the active context
 * into the request headers: W3C `traceparent` and `tracestate` by default. A
 * header the caller already sets is kept. When the propagator writes nothing,
 * for example with no active trace, the request is sent with its arguments
 * unchanged. A propagator error is logged, never thrown.
 *
 * @param fetchImpl The `fetch` that sends the request. Defaults to the global
 *     `fetch`, read at each call.
 */
export function propagateTraceContext<
  TInput extends Parameters<typeof globalThis.fetch>[0] = Parameters<
    typeof globalThis.fetch
  >[0],
>(fetchImpl?: FetchFunction<TInput>): FetchFunction<TInput> {
  return (input, init) => {
    const send: FetchFunction<TInput> = fetchImpl ?? globalThis.fetch;
    const injected = injectTraceContext();
    if (!injected) {
      return send(input, init);
    }
    return send(input, {
      ...init,
      headers: addMissingHeaders(input, init, injected),
    });
  };
}

/**
 * Runs `fn` in the trace context that an incoming request carries.
 *
 * When no span is active, the globally registered propagator reads the
 * headers (W3C `traceparent` and `tracestate` by default), and a valid remote
 * span becomes the parent of the invocation spans `fn` starts. An already
 * active span, such as an HTTP server span or a remote parent set earlier,
 * stays the parent, and the headers are ignored. Missing or malformed headers
 * leave the context unchanged; a propagator error is logged, never thrown.
 *
 * @param headers The incoming request headers, such as Node's
 *     `IncomingMessage.headers`.
 * @param fn The request handler to run.
 * @returns What `fn` returns.
 */
export function runWithRemoteTraceContext<T>(
  headers: IncomingHeaders,
  fn: () => T,
): T {
  const active = context.active();
  if (trace.getSpan(active)) {
    return fn();
  }
  let remote = active;
  try {
    remote = propagation.extract(active, headers, INCOMING_HEADERS_GETTER);
  } catch (error: unknown) {
    logger.warn(
      `Failed to extract trace context from a request: ${resolveErrorType(error)}`,
    );
  }
  return context.with(remote, fn);
}
