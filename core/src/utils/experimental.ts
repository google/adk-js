/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {isExperimentalWarningSuppressed} from './env_aware_utils.js';
import {logger} from './logger.js';

const warnedItems = new Set<string>();

/** A class constructor that the {@link experimental} decorator can wrap. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any -- must return any, unknown does not work.
export type Constructor = new (...args: unknown[]) => any;

/**
 * Decorator to mark classes and methods as experimental.
 * Logs a warning once per item when the class is instantiated or the method is called.
 *
 * This is the legacy label-only decorator: it warns and never blocks. To gate
 * a class, method or function behind a feature flag, use `experimental` or
 * `stable` from `core/src/features/feature_decorator.ts` instead.
 *
 * Set the `ADK_SUPPRESS_EXPERIMENTAL_FEATURE_WARNINGS` environment variable to
 * `1`, `true`, `yes` or `on` to silence the warning. A suppressed item still
 * warns once after the variable is cleared.
 */
export function experimental<
  T extends Constructor | object,
  P extends string | symbol | undefined = undefined,
>(
  target: T,
  propertyKey?: P,
  descriptor?: PropertyDescriptor,
): P extends undefined ? T : PropertyDescriptor {
  // Handle class decoration
  if (propertyKey === undefined) {
    // eslint-disable-next-line @typescript-eslint/no-unsafe-function-type -- Function is safe because we know it's a constructor
    const className = (target as Function).name;
    const newConstructor = class extends (target as Constructor) {
      constructor(...args: unknown[]) {
        if (!warnedItems.has(className) && !isExperimentalWarningSuppressed()) {
          logger.warn(
            `Class ${className} is experimental and may change in the future.`,
          );
          warnedItems.add(className);
        }
        // eslint-disable-next-line constructor-super -- super is required, ESLint can't figure it out.
        super(...args);
      }
    };

    // The subclass above is anonymous, so it would otherwise report the
    // binding name ("newConstructor") to anyone reading `SomeClass.name`.
    Object.defineProperty(newConstructor, 'name', {
      value: className,
      configurable: true,
    });

    // We must cast to the conditional return type because TS cannot
    // narrow return types based on control flow across conditional types.
    return newConstructor as P extends undefined ? T : PropertyDescriptor;
  }

  // Handle method decoration
  if (propertyKey !== undefined && descriptor !== undefined) {
    // Handle both instance and static methods
    const className =
      typeof target === 'function' ? target.name : target.constructor.name;
    const methodName = String(propertyKey);
    const identifier = `${className}.${methodName}`;
    const originalMethod = descriptor.value;

    descriptor.value = function (this: unknown, ...args: unknown[]) {
      if (!warnedItems.has(identifier) && !isExperimentalWarningSuppressed()) {
        logger.warn(
          `Method ${identifier} is experimental and may change in the future.`,
        );
        warnedItems.add(identifier);
      }
      return originalMethod.apply(this, args);
    };

    return descriptor as P extends undefined ? T : PropertyDescriptor;
  }

  throw new Error('Invalid decorator usage');
}
