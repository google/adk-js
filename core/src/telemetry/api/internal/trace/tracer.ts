/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  context,
  type Context,
  type Span,
  SpanStatusCode,
  trace,
  type Tracer,
  type TracerProvider,
} from '@opentelemetry/api';

import {getEnvVar} from '../../../../utils/env_aware_utils.js';
import {logger} from '../../../../utils/logger.js';
import {version} from '../../../../version.js';
import {isTracerProviderRegistered} from '../../../tracer_provider.js';
import {GEN_AI_SYSTEM_VALUE, SCHEMA_URL} from '../common/attributes.js';
import {isSpanBearingMode, readContentCapturingMode} from '../common/config.js';
import {resolveErrorType} from '../common/error.js';

const OTEL_TRACE_ENDPOINT_ENV_VARS: readonly string[] = Object.freeze([
  'OTEL_EXPORTER_OTLP_ENDPOINT',
  'OTEL_EXPORTER_OTLP_TRACES_ENDPOINT',
]);

const MISSING_TRACER_PROVIDER_WARNING =
  'OpenTelemetry environment variables are set, but no active TracerProvider is registered; ADK spans will not be exported. Register a TracerProvider (for example, via maybeSetOtelProviders()) or verify that only one copy of @opentelemetry/api is installed.';

let warnedMissingTracerProvider = false;
let verifiedActiveProvider: TracerProvider | undefined;

/**
 * Resets the one-time missing-TracerProvider warning state.
 *
 * @internal
 */
export function resetMissingTracerProviderWarning(): void {
  warnedMissingTracerProvider = false;
  verifiedActiveProvider = undefined;
}

function hasTraceTelemetryEnvConfig(): boolean {
  const hasTraceEndpoint = OTEL_TRACE_ENDPOINT_ENV_VARS.some((name) => {
    const value = getEnvVar(name);
    return value !== undefined && value.trim().length > 0;
  });
  return hasTraceEndpoint || isSpanBearingMode(readContentCapturingMode());
}

function maybeWarnMissingTracerProvider(provider: TracerProvider): void {
  if (warnedMissingTracerProvider || provider === verifiedActiveProvider) {
    return;
  }
  if (isTracerProviderRegistered(provider)) {
    verifiedActiveProvider = provider;
    return;
  }
  verifiedActiveProvider = undefined;
  if (!hasTraceTelemetryEnvConfig()) {
    return;
  }
  warnedMissingTracerProvider = true;
  logger.warn(MISSING_TRACER_PROVIDER_WARNING);
}

/**
 * Returns the ADK tracer from the global `TracerProvider`.
 *
 * Resolved on every call rather than once at import, like the logger, so the
 * tracer carries the schema URL whichever provider the application registers
 * and whenever it registers it.
 */
export function getTracer(): Tracer {
  const provider = trace.getTracerProvider();
  maybeWarnMissingTracerProvider(provider);
  return provider.getTracer(GEN_AI_SYSTEM_VALUE, version, {
    schemaUrl: SCHEMA_URL,
  });
}

/**
 * Binds an async generator to OpenTelemetry context for trace propagation.
 *
 * @param ctx The OpenTelemetry context to bind the generator to.
 * @param generator The async generator to be bound to the context.
 * @returns A new async generator that executes all operations within the provided context.
 */
export function bindOtelContextToAsyncGenerator<T>(
  ctx: Context,
  generator: AsyncGenerator<T, void, void>,
): AsyncGenerator<T, void, void> {
  return {
    next: context.bind(ctx, generator.next.bind(generator)),
    return: context.bind(ctx, generator.return.bind(generator)),
    throw: context.bind(ctx, generator.throw.bind(generator)),
    [Symbol.asyncIterator]() {
      return bindOtelContextToAsyncGenerator(
        ctx,
        generator[Symbol.asyncIterator](),
      );
    },
  };
}

/**
 * Records a failure on a span: the exception and an ERROR status.
 *
 * The status message is the error type rather than the error message, which
 * can carry user data that the content capture setting does not gate. Only an
 * `Error` instance is recorded as an exception; any other thrown value is
 * recorded by its type alone.
 */
export function setSpanError(span: Span, error: unknown): void {
  const errorType = resolveErrorType(error);
  let exception: Error | string;
  try {
    exception = error instanceof Error ? error : errorType;
  } catch {
    // A hostile thrown value (for example, a Proxy with a throwing prototype
    // trap) must not replace the original error with a telemetry error.
    exception = errorType;
  }
  span.recordException(exception);
  span.setStatus({code: SpanStatusCode.ERROR, message: errorType});
}
