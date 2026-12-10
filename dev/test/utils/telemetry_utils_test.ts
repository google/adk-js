/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import * as adk from '@google/adk';
import type {Resource} from '@opentelemetry/resources';
import {
  BasicTracerProvider,
  type ReadableSpan,
  SimpleSpanProcessor,
  SpanProcessor,
} from '@opentelemetry/sdk-trace-base';
import {afterEach, describe, expect, it, vi} from 'vitest';

import {
  ApiServerSpanExporter,
  InMemoryExporter,
  setupTelemetry,
} from '../../src/utils/telemetry_utils.js';

async function captureSpan(
  name: string,
  attributes: Record<string, string>,
): Promise<ReadableSpan> {
  const captured: ReadableSpan[] = [];
  const processor: SpanProcessor = {
    onStart() {},
    onEnd(span: ReadableSpan) {
      captured.push(span);
    },
    forceFlush: () => Promise.resolve(),
    shutdown: () => Promise.resolve(),
  };
  const provider = new BasicTracerProvider({spanProcessors: [processor]});
  try {
    const span = provider.getTracer('test').startSpan(name, {attributes});
    span.end();
    if (captured.length !== 1) {
      throw new Error(`Expected 1 captured span, got ${captured.length}`);
    }
    return captured[0];
  } finally {
    await provider.shutdown();
  }
}

async function exportSpan(
  name: string,
  eventId: string,
): Promise<Record<string, Record<string, unknown>>> {
  const traceDict: Record<string, Record<string, unknown>> = {};
  const provider = new BasicTracerProvider({
    spanProcessors: [
      new SimpleSpanProcessor(new ApiServerSpanExporter(traceDict)),
    ],
  });
  try {
    const span = provider
      .getTracer('test')
      .startSpan(name, {attributes: {'gcp.vertex.agent.event_id': eventId}});
    span.end();
    return traceDict;
  } finally {
    await provider.shutdown();
  }
}

describe('ApiServerSpanExporter', () => {
  it('maps the event of a generate_content span to its attributes', async () => {
    const traceDict = await exportSpan(
      'generate_content gemini-flash-latest',
      'event-1',
    );

    expect(traceDict['event-1']).toMatchObject({
      'gcp.vertex.agent.event_id': 'event-1',
    });
    expect(typeof traceDict['event-1']?.['trace_id']).toBe('string');
    expect(typeof traceDict['event-1']?.['span_id']).toBe('string');
  });

  it('ignores spans that do not stand for one event', async () => {
    const traceDict = await exportSpan('invoke_agent root', 'event-1');

    expect(traceDict).toEqual({});
  });

  it.each(['constructor', 'toString', '__proto__'])(
    'stores %s eventId as an own property without mutating the traceDict prototype',
    async (eventId) => {
      const traceDict: Record<string, Record<string, unknown>> = {};
      const exporter = new ApiServerSpanExporter(traceDict);
      const firstSpan = await captureSpan('call_llm', {
        'gcp.vertex.agent.event_id': eventId,
      });
      const secondSpan = await captureSpan('execute_tool lookup', {
        'gcp.vertex.agent.event_id': eventId,
      });
      const callback = vi.fn();

      expect(() => exporter.export([firstSpan], callback)).not.toThrow();
      expect(callback).toHaveBeenCalledWith({code: 0});
      expect(Object.getPrototypeOf(traceDict)).toBe(Object.prototype);
      expect(Object.hasOwn(traceDict, eventId)).toBe(true);
      expect(traceDict[eventId]).toMatchObject({
        'gcp.vertex.agent.event_id': eventId,
        trace_id: firstSpan.spanContext().traceId,
        span_id: firstSpan.spanContext().spanId,
      });

      expect(() => exporter.export([secondSpan], callback)).not.toThrow();
      expect(Object.getPrototypeOf(traceDict)).toBe(Object.prototype);
      expect(Object.hasOwn(traceDict, eventId)).toBe(true);
      expect(Object.keys(traceDict)).toContain(eventId);
      expect(traceDict[eventId]).toMatchObject({
        'gcp.vertex.agent.event_id': eventId,
        trace_id: secondSpan.spanContext().traceId,
        span_id: secondSpan.spanContext().spanId,
      });
    },
  );
});

describe('InMemoryExporter', () => {
  it.each(['constructor', 'toString', '__proto__'])(
    'handles %s sessionId on a plain traceDict without throwing or mutating its prototype',
    async (sessionId) => {
      const traceDict: Record<string, string[]> = {};
      const exporter = new InMemoryExporter(traceDict);
      const unrelatedSpan = await captureSpan('call_llm', {
        'gcp.vertex.agent.session_id': 'other-session',
      });
      const callback = vi.fn();

      exporter.export([unrelatedSpan], callback);
      expect(exporter.getFinishedSpans(sessionId)).toEqual([]);

      const firstSpan = await captureSpan('call_llm', {
        'gcp.vertex.agent.session_id': sessionId,
      });
      const secondSpan = await captureSpan('call_llm', {
        'gen_ai.conversation.id': sessionId,
      });

      expect(() => exporter.export([firstSpan], callback)).not.toThrow();
      expect(() => exporter.export([secondSpan], callback)).not.toThrow();
      expect(callback).toHaveBeenCalledTimes(3);
      expect(callback).toHaveBeenNthCalledWith(2, {code: 0});
      expect(callback).toHaveBeenNthCalledWith(3, {code: 0});

      expect(Object.getPrototypeOf(traceDict)).toBe(Object.prototype);
      expect(Object.hasOwn(traceDict, sessionId)).toBe(true);
      expect(Object.keys(traceDict)).toContain(sessionId);
      expect(traceDict[sessionId]).toEqual([
        firstSpan.spanContext().traceId,
        secondSpan.spanContext().traceId,
      ]);
      expect(exporter.getFinishedSpans(sessionId)).toEqual([
        firstSpan,
        secondSpan,
      ]);
    },
  );

  it('initializes trace IDs when a caller-supplied traceDict has an own undefined entry', async () => {
    const traceDict: Record<string, string[]> = {};
    Object.defineProperty(traceDict, 'session-1', {
      value: undefined,
      writable: true,
      enumerable: true,
      configurable: true,
    });
    const exporter = new InMemoryExporter(traceDict);
    const span = await captureSpan('call_llm', {
      'gcp.vertex.agent.session_id': 'session-1',
    });
    const callback = vi.fn();

    expect(exporter.getFinishedSpans('session-1')).toEqual([]);
    expect(() => exporter.export([span], callback)).not.toThrow();
    expect(callback).toHaveBeenCalledWith({code: 0});
    expect(traceDict['session-1']).toEqual([span.spanContext().traceId]);
    expect(exporter.getFinishedSpans('session-1')).toEqual([span]);
  });
});

describe('setupTelemetry with otelToCloud', () => {
  it('enables logging and resolves project ID once for exporters and resource', async () => {
    const mockHooks = {
      spanProcessors: [],
      metricReaders: [],
      logRecordProcessors: [],
    };
    const mockResource = {
      attributes: {'gcp.project_id': 'resolved-project'},
    } as unknown as Resource;

    const getGcpProjectIdSpy = vi
      .spyOn(adk, 'getGcpProjectId')
      .mockResolvedValue('resolved-project');
    const getGcpExportersSpy = vi
      .spyOn(adk, 'getGcpExporters')
      .mockResolvedValue(mockHooks);
    const getGcpResourceSpy = vi
      .spyOn(adk, 'getGcpResource')
      .mockResolvedValue(mockResource);
    const maybeSetOtelProvidersSpy = vi
      .spyOn(adk, 'maybeSetOtelProviders')
      .mockReturnValue(undefined);

    const internalProcessor = {} as SpanProcessor;

    await setupTelemetry(true, [internalProcessor]);

    expect(getGcpProjectIdSpy).toHaveBeenCalledTimes(1);
    expect(getGcpExportersSpy).toHaveBeenCalledWith({
      enableTracing: true,
      enableLogging: true,
      enableMetrics: true,
      projectId: 'resolved-project',
    });
    expect(getGcpResourceSpy).toHaveBeenCalledWith('resolved-project');
    expect(maybeSetOtelProvidersSpy).toHaveBeenCalledWith(
      [
        {
          spanProcessors: [internalProcessor],
        },
        mockHooks,
      ],
      mockResource,
    );
  });
});

describe('setupTelemetry request hooks', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  function stubGcpSetup(spanProcessor: SpanProcessor) {
    vi.spyOn(adk, 'getGcpProjectId').mockResolvedValue('resolved-project');
    vi.spyOn(adk, 'getGcpExporters').mockResolvedValue({
      spanProcessors: [spanProcessor],
      metricReaders: [],
      logRecordProcessors: [],
    });
    vi.spyOn(adk, 'getGcpResource').mockResolvedValue({
      attributes: {},
    } as unknown as Resource);
    vi.spyOn(adk, 'maybeSetOtelProviders').mockReturnValue(undefined);
  }

  it('returns hooks that flush the cloud exporters on Agent Runtime', async () => {
    vi.stubEnv('GOOGLE_CLOUD_AGENT_ENGINE_ID', 'agent-123');
    const forceFlush = vi.fn().mockResolvedValue(undefined);
    stubGcpSetup({forceFlush} as unknown as SpanProcessor);

    const hooks = await setupTelemetry(true);
    await hooks?.onRequestEnd();

    expect(hooks).toBeDefined();
    expect(forceFlush).toHaveBeenCalledTimes(1);
  });

  it('returns no hooks off Agent Runtime', async () => {
    vi.stubEnv('GOOGLE_CLOUD_AGENT_ENGINE_ID', undefined);
    stubGcpSetup({} as SpanProcessor);

    await expect(setupTelemetry(true)).resolves.toBeUndefined();
  });

  it('returns no hooks without cloud export', async () => {
    vi.stubEnv('GOOGLE_CLOUD_AGENT_ENGINE_ID', 'agent-123');
    vi.spyOn(adk, 'maybeSetOtelProviders').mockReturnValue(undefined);

    await expect(setupTelemetry(false)).resolves.toBeUndefined();
  });
});

describe('setupTelemetry with OTLP environment variables', () => {
  const otlpEnvVars = [
    'OTEL_EXPORTER_OTLP_ENDPOINT',
    'OTEL_EXPORTER_OTLP_TRACES_ENDPOINT',
    'OTEL_EXPORTER_OTLP_METRICS_ENDPOINT',
    'OTEL_EXPORTER_OTLP_LOGS_ENDPOINT',
  ] as const;

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  function clearOtlpEnvVars(): void {
    for (const envVar of otlpEnvVars) {
      vi.stubEnv(envVar, undefined);
    }
  }

  it.each(otlpEnvVars)(
    'registers internal exporters when %s is set without calling getGcpExporters',
    async (envVar) => {
      clearOtlpEnvVars();
      vi.stubEnv(envVar, 'http://localhost:4318');
      const getGcpExportersSpy = vi.spyOn(adk, 'getGcpExporters');
      const maybeSetOtelProvidersSpy = vi
        .spyOn(adk, 'maybeSetOtelProviders')
        .mockReturnValue(undefined);
      const internalProcessor = {} as SpanProcessor;

      await setupTelemetry(false, [internalProcessor]);

      expect(getGcpExportersSpy).not.toHaveBeenCalled();
      expect(maybeSetOtelProvidersSpy).toHaveBeenCalledWith([
        {spanProcessors: [internalProcessor]},
      ]);
    },
  );

  it.each(otlpEnvVars)(
    'passes empty hooks when %s is set and internal exporters are empty',
    async (envVar) => {
      clearOtlpEnvVars();
      vi.stubEnv(envVar, 'http://localhost:4318');
      const getGcpExportersSpy = vi.spyOn(adk, 'getGcpExporters');
      const maybeSetOtelProvidersSpy = vi
        .spyOn(adk, 'maybeSetOtelProviders')
        .mockReturnValue(undefined);

      await setupTelemetry(false, []);

      expect(getGcpExportersSpy).not.toHaveBeenCalled();
      expect(maybeSetOtelProvidersSpy).toHaveBeenCalledWith([]);
    },
  );

  it.each([
    {name: 'unset', value: undefined},
    {name: 'empty string', value: ''},
  ])(
    'falls back to default OTel hook setup when all OTLP env vars are $name',
    async ({value}) => {
      for (const envVar of otlpEnvVars) {
        vi.stubEnv(envVar, value);
      }
      const getGcpExportersSpy = vi.spyOn(adk, 'getGcpExporters');
      const maybeSetOtelProvidersSpy = vi
        .spyOn(adk, 'maybeSetOtelProviders')
        .mockReturnValue(undefined);
      const internalProcessor = {} as SpanProcessor;

      await setupTelemetry(false, [internalProcessor]);
      await setupTelemetry(false, []);

      expect(getGcpExportersSpy).not.toHaveBeenCalled();
      expect(maybeSetOtelProvidersSpy).toHaveBeenNthCalledWith(1, [
        {spanProcessors: [internalProcessor]},
      ]);
      expect(maybeSetOtelProvidersSpy).toHaveBeenNthCalledWith(2, [
        {spanProcessors: []},
      ]);
    },
  );
});
