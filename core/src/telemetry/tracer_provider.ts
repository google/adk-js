/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  ProxyTracerProvider,
  trace,
  type TracerProvider,
} from '@opentelemetry/api';

function hasGetDelegate(
  provider: TracerProvider,
): provider is TracerProvider & {getDelegate: () => unknown} {
  return (
    'getDelegate' in provider && typeof provider.getDelegate === 'function'
  );
}

function getNoopTracerProviderDelegate(): unknown {
  return typeof ProxyTracerProvider === 'function'
    ? new ProxyTracerProvider()?.getDelegate?.()
    : undefined;
}

/**
 * Detects whether a global `TracerProvider` (or the given `provider`) is an
 * active registered provider rather than an unregistered `ProxyTracerProvider`
 * or `NoopTracerProvider`.
 *
 * Handles cases where `trace.getTracerProvider` returns `undefined` (for
 * example in mocked tests) or where minification mangles class names.
 */
export function isTracerProviderRegistered(
  provider: TracerProvider = trace.getTracerProvider?.(),
): boolean {
  if (!provider) {
    return false;
  }
  if (hasGetDelegate(provider)) {
    const delegate = provider.getDelegate();
    if (typeof delegate !== 'object' || delegate === null) {
      return false;
    }
    if (delegate.constructor?.name === 'NoopTracerProvider') {
      return false;
    }
    const noopDelegate = getNoopTracerProviderDelegate();
    return noopDelegate === undefined || delegate !== noopDelegate;
  }
  if (
    provider.constructor?.name === 'ProxyTracerProvider' ||
    provider.constructor?.name === 'NoopTracerProvider'
  ) {
    return false;
  }
  const noopDelegate = getNoopTracerProviderDelegate();
  return noopDelegate === undefined || provider !== noopDelegate;
}
