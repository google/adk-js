/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import path from 'path';
import {defineConfig} from 'vitest/config';

/**
 * Per-worker V8 old-space ceiling (MB) for the `forks` pool. The heaviest test
 * file in the repository, `tests/integration/app_loader/app_loader_test.ts`,
 * peaks at ~1 GB under `--coverage`; every other file stays under 105 MB. The
 * ceiling also has to fit the smallest runner in the `run-tests` matrix:
 * `macos-latest` is a 3 vCPU / 7 GB machine, and Vitest sizes the pool at
 * `cores - 1`, so two workers plus the main process share 7 GB there.
 */
const WORKER_MAX_OLD_SPACE_MB = 2048;

/**
 * Test budget (ms) for the `unit:core`, `unit:dev`, `unit:integrations` and
 * `e2e` projects: Vitest's 5s default has been observed to expire when these
 * share a worker pool with the install-heavy `integration` fixtures under
 * `npm run test:coverage`. A project entry does not inherit the root `test`
 * timeout, so it is set per project.
 */
const UNIT_TEST_TIMEOUT_MS = 30000;

/**
 * Hook budget (ms) for the `integration` project. The `beforeAll` hooks run
 * `npm install` (and sometimes `npm run build`) per fixture, and the `afterAll`
 * hooks remove `node_modules` recursively, which exceeds Vitest's 10s default.
 * A cold, network-bound install has been measured at ~70s, so 120s covers the
 * worst case. Trade-off: a stuck hook takes this long to surface.
 */
const INTEGRATION_HOOK_TIMEOUT_MS = 120000;

/**
 * Test budget (ms) for the `integration` project: matches the largest per-file
 * timeout in the repo. Per-file `it()`/hook timeouts still override both.
 */
const INTEGRATION_TEST_TIMEOUT_MS = 60000;

/**
 * Per-worker setup. `setupFiles` is a project-scoped option, so it has to be
 * repeated on every project: a root-level one is not inherited.
 */
const SETUP_FILES = ['./tests/setup.ts'];

/**
 * CI logs are non-interactive, so the `default` reporter cannot rewrite lines
 * in place and appends a permanent one per test file. Use `dot` there instead.
 * Setting `reporters` at all opts out of the `github-actions` reporter Vitest
 * would otherwise add on its own, so re-add it to keep inline PR annotations.
 */
const reporters = process.env.CI
  ? process.env.GITHUB_ACTIONS
    ? ['dot', 'github-actions']
    : ['dot']
  : ['default'];

/**
 * Compiled-agent bundles to keep out of Vite's SSR transform. `AgentLoader`
 * (`dev/src/utils/agent_loader.ts`) esbuilds each agent into a
 * `<tmpdir>/adk_agent_loader-<random>/` bundle, outside the root with no
 * `node_modules` segment, so Vitest inlines and transforms ~6 MB per agent.
 * Rename that `createTempDir` prefix and the suite silently goes slow again.
 */
const AGENT_LOADER_BUNDLE_PATTERN = /[\\/]adk_agent_loader/;

const EXEC_ARGV = [`--max-old-space-size=${WORKER_MAX_OLD_SPACE_MB}`];

export default defineConfig({
  test: {
    reporters,
    // Keep test stdout for failures only; a passing run has nothing to say.
    silent: process.env.CI ? 'passed-only' : false,
    execArgv: EXEC_ARGV,
    projects: [
      {
        test: {
          name: 'unit:core',
          environment: 'node',
          execArgv: EXEC_ARGV,
          setupFiles: SETUP_FILES,
          testTimeout: UNIT_TEST_TIMEOUT_MS,
          alias: {
            '@google/adk/internal': path.resolve(
              import.meta.dirname,
              './core/src/internal.ts',
            ),
            '@google/adk/labs/classifiers': path.resolve(
              import.meta.dirname,
              './core/src/classifiers/index.ts',
            ),
            '@google/adk': path.resolve(import.meta.dirname, './core/src'),
            '@google/adk-integrations': path.resolve(
              import.meta.dirname,
              './integrations/src',
            ),
          },
          include: ['core/test/**/*_test.ts'],
        },
      },
      {
        test: {
          name: 'unit:dev',
          environment: 'node',
          execArgv: EXEC_ARGV,
          setupFiles: SETUP_FILES,
          testTimeout: UNIT_TEST_TIMEOUT_MS,
          // `@google/adk-devtools` is aliased to source in this project only.
          // The `integration` project must keep resolving it to `dev/dist`:
          // AdkApiServer serves the debug UI from `__dirname/../../browser`,
          // which only ever exists as the downloaded `dev/dist/browser`.
          alias: {
            '@google/adk/internal': path.resolve(
              import.meta.dirname,
              './core/src/internal.ts',
            ),
            '@google/adk/labs/classifiers': path.resolve(
              import.meta.dirname,
              './core/src/classifiers/index.ts',
            ),
            '@google/adk': path.resolve(import.meta.dirname, './core/src'),
            '@google/adk-devtools': path.resolve(
              import.meta.dirname,
              './dev/src',
            ),
            '@google/adk-integrations': path.resolve(
              import.meta.dirname,
              './integrations/src',
            ),
          },
          include: ['dev/test/**/*_test.ts'],
        },
      },
      {
        test: {
          name: 'unit:integrations',
          environment: 'node',
          execArgv: EXEC_ARGV,
          setupFiles: SETUP_FILES,
          testTimeout: UNIT_TEST_TIMEOUT_MS,
          alias: {
            '@google/adk/internal': path.resolve(
              import.meta.dirname,
              './core/src/internal.ts',
            ),
            '@google/adk/labs/classifiers': path.resolve(
              import.meta.dirname,
              './core/src/classifiers/index.ts',
            ),
            '@google/adk': path.resolve(import.meta.dirname, './core/src'),
            '@google/adk-integrations': path.resolve(
              import.meta.dirname,
              './integrations/src',
            ),
          },
          include: ['integrations/test/**/*_test.ts'],
        },
      },
      {
        test: {
          name: 'integration',
          environment: 'node',
          execArgv: EXEC_ARGV,
          setupFiles: SETUP_FILES,
          hookTimeout: INTEGRATION_HOOK_TIMEOUT_MS,
          testTimeout: INTEGRATION_TEST_TIMEOUT_MS,
          server: {deps: {external: [AGENT_LOADER_BUNDLE_PATTERN]}},
          alias: {
            '@google/adk/internal': path.resolve(
              import.meta.dirname,
              './core/src/internal.ts',
            ),
            '@google/adk/labs/classifiers': path.resolve(
              import.meta.dirname,
              './core/src/classifiers/index.ts',
            ),
            '@google/adk': path.resolve(import.meta.dirname, './core/src'),
            '@google/adk-integrations': path.resolve(
              import.meta.dirname,
              './integrations/src',
            ),
          },
          include: ['tests/integration/**/*_test.ts'],
        },
      },
      {
        test: {
          name: 'e2e',
          environment: 'node',
          execArgv: EXEC_ARGV,
          setupFiles: SETUP_FILES,
          testTimeout: UNIT_TEST_TIMEOUT_MS,
          alias: {
            '@google/adk/internal': path.resolve(
              import.meta.dirname,
              './core/src/internal.ts',
            ),
            '@google/adk/labs/classifiers': path.resolve(
              import.meta.dirname,
              './core/src/classifiers/index.ts',
            ),
            '@google/adk': path.resolve(import.meta.dirname, './core/src'),
            '@google/adk-integrations': path.resolve(
              import.meta.dirname,
              './integrations/src',
            ),
          },
          include: ['tests/e2e/**/*_test.ts'],
        },
      },
      {
        test: {
          name: 'cross-language',
          environment: 'node',
          execArgv: EXEC_ARGV,
          setupFiles: SETUP_FILES,
          alias: {
            '@google/adk/internal': path.resolve(
              import.meta.dirname,
              './core/src/internal.ts',
            ),
            '@google/adk/labs/classifiers': path.resolve(
              import.meta.dirname,
              './core/src/classifiers/index.ts',
            ),
            '@google/adk': path.resolve(import.meta.dirname, './core/src'),
            '@google/adk-integrations': path.resolve(
              import.meta.dirname,
              './integrations/src',
            ),
          },
          include: ['tests/cross_language/**/*_test.ts'],
        },
      },
    ],
    coverage: {
      provider: 'v8',
      reporter: ['text', 'json'],
      include: [
        'core/src/**/*.ts',
        'dev/src/**/*.ts',
        'integrations/src/**/*.ts',
      ],
      // Those values are from the npm run test:coverage command run on 2026-10-13
      // and are used to ensure that the test coverage does not decrease.
      // Once the test coverage increases, these values should be updated (manually).
      thresholds: {
        statements: 92,
        branches: 85,
        functions: 94,
        lines: 92,
      },
    },
  },
});
