/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  agentRuntimeRequestHooks,
  type AgentRuntimeRequestHooks,
  getGcpExporters,
  getGcpProjectId,
  getGcpResource,
  maybeSetOtelProviders,
  OTelHooks,
} from '@google/adk';
import {HrTime} from '@opentelemetry/api';
import {
  ReadableSpan,
  SpanExporter,
  SpanProcessor,
} from '@opentelemetry/sdk-trace-base';

/**
 * Converts HrTime to nanoseconds timestamp
 *
 * @param hrTime The HrTime array [seconds, nanoseconds]
 * @returns Time in nanoseconds as a number
 */
export function hrTimeToNanoseconds(hrTime: HrTime): number {
  if (!hrTime || !Array.isArray(hrTime) || hrTime.length !== 2) {
    return 0;
  }

  const [seconds, nanoseconds] = hrTime;

  return seconds * 1e9 + nanoseconds;
}

/**
 * Defines an own data property without invoking inherited setters such as
 * `Object.prototype.__proto__` on caller-supplied plain objects.
 */
function setOwnProperty<T>(
  record: Record<string, T>,
  key: string,
  value: T,
): void {
  Object.defineProperty(record, key, {
    value,
    writable: true,
    enumerable: true,
    configurable: true,
  });
}

export class ApiServerSpanExporter implements SpanExporter {
  private traceDict: Record<string, Record<string, unknown>>;

  constructor(traceDict: Record<string, Record<string, unknown>>) {
    this.traceDict = traceDict;
  }

  export(
    spans: ReadableSpan[],
    resultCallback: (result: {code: number}) => void,
  ): void {
    for (const span of spans) {
      if (
        span.name === 'call_llm' ||
        span.name.startsWith('generate_content') ||
        span.name === 'send_data' ||
        span.name.startsWith('execute_tool')
      ) {
        const attributes = {...span.attributes};
        attributes['trace_id'] = span.spanContext().traceId;
        attributes['span_id'] = span.spanContext().spanId;

        const eventId = attributes['gcp.vertex.agent.event_id'];
        if (eventId) {
          setOwnProperty(this.traceDict, String(eventId), attributes);
        }
      }
    }
    resultCallback({code: 0});
  }

  forceFlush(): Promise<void> {
    return Promise.resolve();
  }

  shutdown(): Promise<void> {
    return Promise.resolve();
  }
}

export class InMemoryExporter implements SpanExporter {
  private spans: ReadableSpan[] = [];
  private traceDict: Record<string, string[]>;

  constructor(traceDict: Record<string, string[]>) {
    this.traceDict = traceDict;
  }

  export(
    spans: ReadableSpan[],
    resultCallback: (result: {code: number}) => void,
  ): void {
    for (const span of spans) {
      const traceId = span.spanContext().traceId;
      const attributes = span.attributes;
      const sessionId = (attributes['gcp.vertex.agent.session_id'] ??
        attributes['gen_ai.conversation.id']) as string | undefined;
      if (sessionId) {
        const existing = Object.hasOwn(this.traceDict, sessionId)
          ? this.traceDict[sessionId]
          : undefined;
        if (!existing) {
          setOwnProperty(this.traceDict, sessionId, [traceId]);
        } else {
          existing.push(traceId);
        }
      }
    }
    this.spans.push(...spans);
    resultCallback({code: 0});
  }

  forceFlush(): Promise<void> {
    return Promise.resolve();
  }

  shutdown(): Promise<void> {
    return Promise.resolve();
  }

  getFinishedSpans(sessionId: string): ReadableSpan[] {
    if (!Object.hasOwn(this.traceDict, sessionId)) {
      return [];
    }
    const traceIds = this.traceDict[sessionId];
    if (!traceIds || traceIds.length === 0) {
      return [];
    }
    return this.spans.filter((span) =>
      traceIds.includes(span.spanContext().traceId),
    );
  }

  clear(): void {
    this.spans = [];
  }
}

function otelEnvVarsEnabled(): boolean {
  const endpointVars = [
    'OTEL_EXPORTER_OTLP_ENDPOINT',
    'OTEL_EXPORTER_OTLP_TRACES_ENDPOINT',
    'OTEL_EXPORTER_OTLP_METRICS_ENDPOINT',
    'OTEL_EXPORTER_OTLP_LOGS_ENDPOINT',
  ];

  return endpointVars.some((varName) => process.env[varName]);
}

/**
 * Sets up the OTel providers for the API server.
 *
 * @returns The hooks the server must run around every request, when it
 *     exports to Google Cloud on Agent Runtime (`GOOGLE_CLOUD_AGENT_ENGINE_ID`
 *     set); otherwise `undefined`.
 */
export async function setupTelemetry(
  otelToCloud: boolean = false,
  internalExporters: SpanProcessor[] = [],
): Promise<AgentRuntimeRequestHooks | undefined> {
  if (otelToCloud) {
    return setupGcpTelemetryExperimental(internalExporters);
  }
  if (otelEnvVarsEnabled()) {
    await setupTelemetryFromEnvExperimental(internalExporters);
  } else {
    const otelHooks: OTelHooks = {
      spanProcessors: internalExporters,
    };
    maybeSetOtelProviders([otelHooks]);
  }
  return undefined;
}

async function setupGcpTelemetryExperimental(
  internalExporters: SpanProcessor[] = [],
): Promise<AgentRuntimeRequestHooks | undefined> {
  const otelHooksToAdd: OTelHooks[] = [];

  if (internalExporters.length > 0) {
    otelHooksToAdd.push({
      spanProcessors: internalExporters,
    });
  }

  const projectId = await getGcpProjectId();

  const gcpExporters = await getGcpExporters({
    enableTracing: true,
    enableLogging: true,
    enableMetrics: true,
    projectId,
  });
  otelHooksToAdd.push(gcpExporters);

  const otelResource = await getGcpResource(projectId);

  maybeSetOtelProviders(otelHooksToAdd, otelResource);

  return process.env.GOOGLE_CLOUD_AGENT_ENGINE_ID
    ? agentRuntimeRequestHooks(gcpExporters)
    : undefined;
}

async function setupTelemetryFromEnvExperimental(
  internalExporters: SpanProcessor[] = [],
): Promise<void> {
  const otelHooksToAdd: OTelHooks[] = [];

  if (internalExporters.length > 0) {
    otelHooksToAdd.push({
      spanProcessors: internalExporters,
    });
  }

  maybeSetOtelProviders(otelHooksToAdd);
}
