/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';
import {experimental} from '../../src/utils/experimental.js';
import {Logger, resetLogger, setLogger} from '../../src/utils/logger.js';

const SUPPRESS_ENV_VAR = 'ADK_SUPPRESS_EXPERIMENTAL_FEATURE_WARNINGS';
const TRUTHY_VALUES = ['1', 'true', 'TRUE', 'yes', 'on', ' On '];
const FALSY_VALUES = ['false', 'False', 'FALSE', '0', '', 'no', 'off'];

/**
 * Builds a class with the given runtime name, because the decorator keeps its
 * warned-once record per class name for the lifetime of the module.
 */
function createNamedClass(name: string) {
  return {
    [name]: class {
      run(): string {
        return 'instance';
      }
    },
  }[name];
}

describe('experimental decorator', () => {
  let warnCalls: string[] = [];

  const mockLogger: Logger = {
    setLogLevel: () => {},
    log: () => {},
    debug: () => {},
    info: () => {},
    warn: (...args: unknown[]) => {
      warnCalls.push(args.map((a) => String(a)).join(' '));
    },
    error: () => {},
  };

  beforeEach(() => {
    warnCalls = [];
    setLogger(mockLogger);
    vi.stubEnv(SUPPRESS_ENV_VAR, undefined);
  });

  afterEach(() => {
    resetLogger();
    vi.unstubAllEnvs();
  });

  describe('class decorator', () => {
    it('warns when an experimental class is instantiated', () => {
      @experimental
      class TestClass {}

      new TestClass();
      expect(warnCalls).toHaveLength(1);
      expect(warnCalls[0]).toContain('Class TestClass is experimental');
    });

    it('warns only once per class', () => {
      @experimental
      class TestClassOnce {}

      new TestClassOnce();
      new TestClassOnce();
      expect(warnCalls).toHaveLength(1);
    });

    it('does not warn for classes not marked as experimental', () => {
      class NormalClass {}
      new NormalClass();
      expect(warnCalls).toHaveLength(0);
    });

    it('keeps the class name, which the warning itself reports', () => {
      @experimental
      class NamedClass {}

      expect(NamedClass.name).toBe('NamedClass');
      expect(new NamedClass().constructor.name).toBe('NamedClass');
    });

    it('suppresses warnings for truthy ADK_SUPPRESS_EXPERIMENTAL_FEATURE_WARNINGS values and warns once cleared', () => {
      @experimental
      class SuppressedClass {}

      for (const value of TRUTHY_VALUES) {
        vi.stubEnv(SUPPRESS_ENV_VAR, value);
        new SuppressedClass();
      }
      expect(warnCalls).toEqual([]);

      vi.stubEnv(SUPPRESS_ENV_VAR, undefined);
      new SuppressedClass();
      new SuppressedClass();
      expect(warnCalls).toEqual([
        'Class SuppressedClass is experimental and may change in the future.',
      ]);
    });

    it.each(FALSY_VALUES)(
      'still warns when ADK_SUPPRESS_EXPERIMENTAL_FEATURE_WARNINGS is %j',
      (value) => {
        vi.stubEnv(SUPPRESS_ENV_VAR, value);
        const name = `FalsyValueClass${FALSY_VALUES.indexOf(value)}`;
        const Decorated = experimental(createNamedClass(name));

        new Decorated();
        new Decorated();

        expect(warnCalls).toEqual([
          `Class ${name} is experimental and may change in the future.`,
        ]);
      },
    );

    it('preserves constructor arguments and behavior', () => {
      @experimental
      class ArgClass {
        constructor(public value: number) {}
      }

      const instance = new ArgClass(42);
      expect(instance.value).toBe(42);
    });
  });

  describe('method decorator', () => {
    it('warns when an experimental method is called', () => {
      class TestMethodClass {
        @experimental
        testMethod() {}
      }

      const instance = new TestMethodClass();
      instance.testMethod();
      expect(warnCalls).toHaveLength(1);
      expect(warnCalls[0]).toContain(
        'Method TestMethodClass.testMethod is experimental',
      );
    });

    it('warns only once per method', () => {
      class TestMethodClassOnce {
        @experimental
        testMethod() {}
      }

      const instance = new TestMethodClassOnce();
      instance.testMethod();
      instance.testMethod();
      expect(warnCalls).toHaveLength(1);
    });

    it('does not warn for methods not marked as experimental', () => {
      class NormalMethodClass {
        normalMethod() {}
      }
      const instance = new NormalMethodClass();
      instance.normalMethod();
      expect(warnCalls).toHaveLength(0);
    });

    it('warns when an experimental static method is called', () => {
      class TestStaticClass {
        @experimental
        static staticMethod() {}
      }

      TestStaticClass.staticMethod();
      expect(warnCalls).toHaveLength(1);
      expect(warnCalls[0]).toContain(
        'Method TestStaticClass.staticMethod is experimental',
      );
    });

    it('suppresses instance and static method warnings for truthy ADK_SUPPRESS_EXPERIMENTAL_FEATURE_WARNINGS values and warns once cleared', () => {
      class SuppressedMethodClass {
        @experimental
        run() {}

        @experimental
        static build() {}
      }
      const instance = new SuppressedMethodClass();

      for (const value of TRUTHY_VALUES) {
        vi.stubEnv(SUPPRESS_ENV_VAR, value);
        instance.run();
        SuppressedMethodClass.build();
      }
      expect(warnCalls).toEqual([]);

      vi.stubEnv(SUPPRESS_ENV_VAR, undefined);
      instance.run();
      instance.run();
      SuppressedMethodClass.build();
      SuppressedMethodClass.build();
      expect(warnCalls).toEqual([
        'Method SuppressedMethodClass.run is experimental and may change in the future.',
        'Method SuppressedMethodClass.build is experimental and may change in the future.',
      ]);
    });

    it.each(FALSY_VALUES)(
      'still warns on methods when ADK_SUPPRESS_EXPERIMENTAL_FEATURE_WARNINGS is %j',
      (value) => {
        vi.stubEnv(SUPPRESS_ENV_VAR, value);
        const name = `FalsyValueMethodClass${FALSY_VALUES.indexOf(value)}`;
        const Named = createNamedClass(name);
        Object.defineProperty(
          Named.prototype,
          'run',
          experimental(
            Named.prototype,
            'run',
            Object.getOwnPropertyDescriptor(Named.prototype, 'run'),
          ),
        );
        const instance = new Named();

        expect(instance.run()).toBe('instance');
        expect(instance.run()).toBe('instance');

        expect(warnCalls).toEqual([
          `Method ${name}.run is experimental and may change in the future.`,
        ]);
      },
    );

    it('preserves method arguments and return value', () => {
      class ArgMethodClass {
        @experimental
        add(a: number, b: number) {
          return a + b;
        }
      }

      const instance = new ArgMethodClass();
      const result = instance.add(2, 3);
      expect(result).toBe(5);
    });
  });
});
