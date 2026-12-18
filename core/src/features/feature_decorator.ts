/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  FeatureName,
  FeatureStage,
  getFeatureConfig,
  isFeatureEnabled,
  registerFeature,
} from './feature_registry.js';

type AnyCtor = abstract new (...args: never[]) => object;
type AnyFn<This = unknown> = (this: This, ...args: never[]) => unknown;
type GatedCtor = abstract new (...args: unknown[]) => object;
type GatedFn = (this: unknown, ...args: unknown[]) => unknown;

interface FeatureDecorator {
  <T extends AnyCtor>(target: T, context?: ClassDecoratorContext): T;
  <T extends AnyFn<ThisParameterType<T>>>(
    target: T,
    context?: ClassMethodDecoratorContext<ThisParameterType<T>>,
  ): T;
  <This extends object, T extends AnyFn<This>>(
    target: This,
    propertyKey: string | symbol,
    descriptor: TypedPropertyDescriptor<T>,
  ): TypedPropertyDescriptor<T>;
}

function assertFeatureEnabled(featureName: FeatureName): void {
  if (!isFeatureEnabled(featureName)) {
    throw new Error(`Feature ${featureName} is not enabled.`);
  }
}

const isEs6Class = (value: unknown): value is GatedCtor =>
  typeof value === 'function' &&
  /^class\b/.test(Function.prototype.toString.call(value));

const isFn = (value: unknown): value is GatedFn => typeof value === 'function';

function wrapClass(target: GatedCtor, featureName: FeatureName): GatedCtor {
  return Object.defineProperty(
    class extends target {
      constructor(...args: unknown[]) {
        assertFeatureEnabled(featureName);
        super(...args);
      }
    },
    'name',
    {value: target.name, configurable: true},
  );
}

function wrapFunction(target: GatedFn, featureName: FeatureName): GatedFn {
  return Object.defineProperty(
    function (this: unknown, ...args: unknown[]): unknown {
      assertFeatureEnabled(featureName);
      return target.apply(this, args);
    },
    'name',
    {value: target.name, configurable: true},
  );
}

function makeFeatureDecorator(
  featureName: FeatureName,
  stage: FeatureStage.EXPERIMENTAL | FeatureStage.STABLE,
): FeatureDecorator {
  if (typeof featureName !== 'string' || !featureName.trim()) {
    const got =
      typeof featureName === 'string' ? 'an empty string' : typeof featureName;
    throw new TypeError(
      `@${stage} takes a FeatureName, e.g. @${stage}(FeatureName.MY_FEATURE); got ${got}. Did you apply it without arguments?`,
    );
  }
  const config = getFeatureConfig(featureName);
  if (!config) {
    registerFeature(featureName, {
      stage,
      defaultOn: stage === FeatureStage.STABLE,
    });
  } else if (config.stage !== stage) {
    throw new Error(
      `Feature '${featureName}' is being defined with stage '${stage}', ` +
        `but it was previously registered with stage '${config.stage}'. ` +
        'Please ensure the feature is consistently defined.',
    );
  }

  // One implementation serves every FeatureDecorator call overload.
  return ((
    target: unknown,
    second?: unknown,
    descriptor?: PropertyDescriptor,
  ): unknown => {
    if (typeof second === 'object' && second !== null && 'kind' in second) {
      if (second.kind === 'class' && typeof target === 'function') {
        return wrapClass(target as GatedCtor, featureName);
      }
      if (second.kind === 'method' && isFn(target)) {
        return wrapFunction(target, featureName);
      }
    } else if (second === undefined && descriptor === undefined) {
      if (isEs6Class(target)) return wrapClass(target, featureName);
      if (isFn(target)) return wrapFunction(target, featureName);
    } else if (
      (typeof second === 'string' || typeof second === 'symbol') &&
      descriptor &&
      isFn(descriptor.value)
    ) {
      descriptor.value = wrapFunction(descriptor.value, featureName);
      return descriptor;
    }
    throw new TypeError(
      `@${stage} can only be applied to classes, methods, or functions.`,
    );
  }) as FeatureDecorator;
}

/** Gates a class, method, or function behind an experimental flag (off by default). */
export function experimental(featureName: FeatureName): FeatureDecorator {
  return makeFeatureDecorator(featureName, FeatureStage.EXPERIMENTAL);
}

/** Gates a class, method, or function behind a stable flag (on by default). */
export function stable(featureName: FeatureName): FeatureDecorator {
  return makeFeatureDecorator(featureName, FeatureStage.STABLE);
}
