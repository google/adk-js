/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  ProxyTracerProvider,
  trace,
  type Tracer,
  type TracerProvider,
} from '@opentelemetry/api';
import {BasicTracerProvider} from '@opentelemetry/sdk-trace-base';
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';

import {isTracerProviderRegistered} from '../../src/telemetry/tracer_provider.js';

describe('isTracerProviderRegistered', () => {
  let activeProvider: BasicTracerProvider | undefined;

  beforeEach(() => {
    trace.disable();
  });

  afterEach(async () => {
    await activeProvider?.shutdown();
    activeProvider = undefined;
    trace.disable();
    vi.restoreAllMocks();
  });

  it('returns false when no global TracerProvider is registered', () => {
    expect(isTracerProviderRegistered()).toBe(false);
  });

  it('returns false when trace.getTracerProvider returns undefined', () => {
    vi.spyOn(trace, 'getTracerProvider').mockReturnValue(
      // @opentelemetry/api types getTracerProvider() as non-undefined,
      // but mocked test environments can return undefined at runtime.
      undefined as unknown as TracerProvider,
    );

    expect(isTracerProviderRegistered()).toBe(false);
  });

  it('returns true when an active TracerProvider is registered globally', () => {
    activeProvider = new BasicTracerProvider();
    trace.setGlobalTracerProvider(activeProvider);

    expect(isTracerProviderRegistered()).toBe(true);
  });

  it('returns false when a ProxyTracerProvider-like object returns a null delegate', () => {
    const providerWithNullDelegate = {
      getTracer: () => new ProxyTracerProvider().getTracer('noop'),
      getDelegate: () => null,
    };

    expect(isTracerProviderRegistered(providerWithNullDelegate)).toBe(false);
  });

  it('distinguishes minified NoopTracerProvider from a minified active provider', () => {
    const realNoopDelegate = new ProxyTracerProvider().getDelegate();
    const originalNameDescriptor = Object.getOwnPropertyDescriptor(
      realNoopDelegate.constructor,
      'name',
    );

    try {
      Object.defineProperty(realNoopDelegate.constructor, 'name', {
        value: 'a',
        configurable: true,
      });

      class MinifiedActiveTracerProvider implements TracerProvider {
        getTracer(): Tracer {
          return realNoopDelegate.getTracer('active');
        }
      }
      Object.defineProperty(MinifiedActiveTracerProvider, 'name', {
        value: 'a',
        configurable: true,
      });

      const activeProxy = new ProxyTracerProvider();
      activeProxy.setDelegate(new MinifiedActiveTracerProvider());

      expect(isTracerProviderRegistered(realNoopDelegate)).toBe(false);
      expect(
        isTracerProviderRegistered(new MinifiedActiveTracerProvider()),
      ).toBe(true);
      expect(isTracerProviderRegistered(new ProxyTracerProvider())).toBe(false);
      expect(isTracerProviderRegistered(activeProxy)).toBe(true);
    } finally {
      if (originalNameDescriptor) {
        Object.defineProperty(
          realNoopDelegate.constructor,
          'name',
          originalNameDescriptor,
        );
      }
    }
  });
});
