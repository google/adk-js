/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {trace} from '@opentelemetry/api';
import {BasicTracerProvider} from '@opentelemetry/sdk-trace-base';
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  type MockInstance,
  vi,
} from 'vitest';

import {
  getTracer,
  resetMissingTracerProviderWarning,
} from '../../src/telemetry/api/internal/trace/tracer.js';
import {logger} from '../../src/utils/logger.js';

const OTEL_CONFIG_ENV_VARS = [
  'OTEL_EXPORTER_OTLP_ENDPOINT',
  'OTEL_EXPORTER_OTLP_TRACES_ENDPOINT',
  'OTEL_EXPORTER_OTLP_LOGS_ENDPOINT',
  'OTEL_INSTRUMENTATION_GENAI_CAPTURE_MESSAGE_CONTENT',
] as const;

describe('getTracer missing TracerProvider diagnostic warning', () => {
  let activeProvider: BasicTracerProvider | undefined;
  let warnSpy: MockInstance<typeof logger.warn>;

  beforeEach(() => {
    trace.disable();
    resetMissingTracerProviderWarning();
    for (const envVar of OTEL_CONFIG_ENV_VARS) {
      vi.stubEnv(envVar, undefined);
    }
    warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => {});
  });

  afterEach(async () => {
    await activeProvider?.shutdown();
    activeProvider = undefined;
    trace.disable();
    resetMissingTracerProviderWarning();
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it.each<{label: string; env: Record<string, string>}>([
    {label: 'no OpenTelemetry env vars are set', env: {}},
    {
      label: 'all OpenTelemetry env vars are empty',
      env: Object.fromEntries(OTEL_CONFIG_ENV_VARS.map((key) => [key, ''])),
    },
    {
      label: 'all OpenTelemetry env vars are whitespace-only',
      env: Object.fromEntries(OTEL_CONFIG_ENV_VARS.map((key) => [key, '   '])),
    },
    {
      label: 'capture mode is NO_CONTENT without a trace endpoint',
      env: {OTEL_INSTRUMENTATION_GENAI_CAPTURE_MESSAGE_CONTENT: 'NO_CONTENT'},
    },
    {
      label: 'capture mode is EVENT_ONLY without a trace endpoint',
      env: {OTEL_INSTRUMENTATION_GENAI_CAPTURE_MESSAGE_CONTENT: 'EVENT_ONLY'},
    },
    {
      label: 'only OTEL_EXPORTER_OTLP_LOGS_ENDPOINT is set',
      env: {OTEL_EXPORTER_OTLP_LOGS_ENDPOINT: 'http://localhost:4318/v1/logs'},
    },
  ])('does not warn when $label', ({env}) => {
    for (const [key, value] of Object.entries(env)) {
      vi.stubEnv(key, value);
    }

    getTracer();
    getTracer();

    expect(warnSpy).not.toHaveBeenCalled();
  });

  it.each<{label: string; env: Record<string, string>}>([
    {
      label: 'OTEL_EXPORTER_OTLP_ENDPOINT is set',
      env: {OTEL_EXPORTER_OTLP_ENDPOINT: 'http://localhost:4318'},
    },
    {
      label: 'OTEL_EXPORTER_OTLP_TRACES_ENDPOINT is set',
      env: {
        OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: 'http://localhost:4318/v1/traces',
      },
    },
    {
      label: 'capture mode is SPAN_ONLY',
      env: {OTEL_INSTRUMENTATION_GENAI_CAPTURE_MESSAGE_CONTENT: 'SPAN_ONLY'},
    },
    {
      label: 'capture mode is SPAN_AND_EVENT',
      env: {
        OTEL_INSTRUMENTATION_GENAI_CAPTURE_MESSAGE_CONTENT: 'SPAN_AND_EVENT',
      },
    },
    {
      label: 'OTEL_EXPORTER_OTLP_TRACES_ENDPOINT is set alongside EVENT_ONLY',
      env: {
        OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: 'http://localhost:4318/v1/traces',
        OTEL_INSTRUMENTATION_GENAI_CAPTURE_MESSAGE_CONTENT: 'EVENT_ONLY',
      },
    },
  ])('warns once when $label without an active TracerProvider', ({env}) => {
    for (const [key, value] of Object.entries(env)) {
      vi.stubEnv(key, value);
    }

    getTracer();
    getTracer();

    expect(warnSpy).toHaveBeenCalledTimes(1);
    const message = String(warnSpy.mock.calls[0]?.[0] ?? '');
    expect(message).toContain('TracerProvider');
    expect(message).toContain('maybeSetOtelProviders');
    expect(message).toContain('@opentelemetry/api');
  });

  it('still warns once if trace env config is added after an earlier call', () => {
    vi.stubEnv(
      'OTEL_INSTRUMENTATION_GENAI_CAPTURE_MESSAGE_CONTENT',
      'EVENT_ONLY',
    );

    getTracer();
    expect(warnSpy).not.toHaveBeenCalled();

    vi.stubEnv('OTEL_EXPORTER_OTLP_ENDPOINT', 'http://localhost:4318');
    getTracer();
    getTracer();

    expect(warnSpy).toHaveBeenCalledTimes(1);
  });

  it('does not warn when an active TracerProvider is registered', () => {
    vi.stubEnv('OTEL_EXPORTER_OTLP_ENDPOINT', 'http://localhost:4318');
    activeProvider = new BasicTracerProvider();
    trace.setGlobalTracerProvider(activeProvider);

    getTracer();
    getTracer();

    expect(warnSpy).not.toHaveBeenCalled();
  });
});
