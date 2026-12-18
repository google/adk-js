/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */
import {spawnSync} from 'node:child_process';
import {existsSync, readFileSync, realpathSync} from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import ts from 'typescript';
import {beforeAll, describe, expect, it} from 'vitest';

const REPO_ROOT = fileURLToPath(new URL('../../../', import.meta.url));

/** The fields of a published manifest this suite reads. */
interface PackageManifest {
  browser: string;
  exports?: Record<string, unknown>;
}

/** A published package and the workspace directory `node_modules` links to. */
interface PublishedPackage {
  specifier: string;
  dir: string;
}

const PACKAGES: PublishedPackage[] = [
  {specifier: '@google/adk', dir: 'core'},
  {specifier: '@google/adk-integrations', dir: 'integrations'},
];

/** The resolver personas a consumer can present to the `exports` map. */
type ResolveMode = 'browser' | 'import' | 'require';

const SPECIFIER_ENV_VAR = 'ADK_RESOLVE_SPECIFIER';

const ESM_SCRIPT = `process.stdout.write(import.meta.resolve(process.env.${SPECIFIER_ENV_VAR}))`;

const CJS_SCRIPT = `process.stdout.write(require('node:url').pathToFileURL(require.resolve(process.env.${SPECIFIER_ENV_VAR})).href)`;

const NODE_ARGS: Record<ResolveMode, string[]> = {
  browser: ['--conditions=browser', '--input-type=module', '-e', ESM_SCRIPT],
  import: ['--input-type=module', '-e', ESM_SCRIPT],
  require: ['--input-type=commonjs', '-e', CJS_SCRIPT],
};

/**
 * npm links a workspace package into `node_modules`, and a resolver may report
 * either side of that link, so both sides of a path comparison are normalized.
 * A path that does not exist is returned unchanged, which keeps a missing
 * target reportable as a mismatch rather than as an `ENOENT`.
 */
function normalize(target: string): string {
  return existsSync(target) ? realpathSync(target) : target;
}

/**
 * Resolves `specifier` in a child Node process and returns the absolute path.
 *
 * Every vitest project aliases `@google/adk` to `core/src`, so resolving in
 * process would bypass the `exports` map and pass whatever the manifest says.
 * `--conditions=browser` drives Node's own spec-compliant `exports` resolver,
 * which is the condition matching webpack and Vite implement.
 */
function resolveWith(mode: ResolveMode, specifier: string): string {
  const result = spawnSync(process.execPath, NODE_ARGS[mode], {
    cwd: REPO_ROOT,
    encoding: 'utf8',
    env: {...process.env, [SPECIFIER_ENV_VAR]: specifier},
  });

  expect(
    result.status,
    `"${mode}" resolution of "${specifier}" failed: ${result.stderr}`,
  ).toBe(0);

  return normalize(fileURLToPath(result.stdout));
}

function readManifest(dir: string): PackageManifest {
  const manifestPath = path.join(REPO_ROOT, dir, 'package.json');
  return JSON.parse(readFileSync(manifestPath, 'utf8')) as PackageManifest;
}

/** Resolves a manifest-relative target, such as `./dist/esm/index.js`. */
function distPath(dir: string, target: string): string {
  return normalize(path.resolve(REPO_ROOT, dir, target));
}

describe.each(PACKAGES)('$specifier resolution', ({specifier, dir}) => {
  const manifest = readManifest(dir);

  beforeAll(() => {
    expect(
      existsSync(distPath(dir, './dist/esm/index.js')),
      `${dir} is not built; run "npm run build" before this suite`,
    ).toBe(true);
  });

  it('resolves the browser condition to the legacy "browser" target', () => {
    expect(resolveWith('browser', specifier)).toBe(
      distPath(dir, manifest.browser),
    );
  });

  it('resolves the browser condition to a file that exists', () => {
    // `import.meta.resolve` never checks the target exists, but a bundler does:
    // a missing target under an `exports` map is a hard resolution error.
    expect(existsSync(resolveWith('browser', specifier))).toBe(true);
  });

  it('leaves Node ESM resolution on the esm build', () => {
    expect(resolveWith('import', specifier)).toBe(
      distPath(dir, './dist/esm/index.js'),
    );
  });

  it('leaves Node CJS resolution on the cjs build', () => {
    expect(resolveWith('require', specifier)).toBe(
      distPath(dir, './dist/cjs/index.js'),
    );
  });

  it('exposes the web build under the ./dist/web/* subpath', () => {
    const resolved = resolveWith(
      'import',
      `${specifier}/dist/web/index_web.js`,
    );

    expect(resolved).toBe(distPath(dir, './dist/web/index_web.js'));
    expect(existsSync(resolved)).toBe(true);
  });
});

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

/** Returns the conditions of `exports["."]`, failing if it is not an object. */
function rootConditions(manifest: PackageManifest): Record<string, unknown> {
  const conditions = manifest.exports?.['.'];
  if (!isRecord(conditions)) {
    throw new Error('exports["."] is not a conditions object');
  }
  return conditions;
}

/**
 * Resolves the declaration file for `specifier` with TypeScript's own module
 * resolver, which reads the real `node_modules` links and `exports` maps.
 *
 * The options carry only what the caller passes: the root tsconfig `paths`
 * map both packages to `src` and would skip the `exports` map entirely.
 */
function resolveTypes(specifier: string, options: ts.CompilerOptions): string {
  const {resolvedModule} = ts.resolveModuleName(
    specifier,
    path.join(REPO_ROOT, 'index.ts'),
    options,
    ts.sys,
  );

  expect(
    resolvedModule,
    `TypeScript could not resolve "${specifier}" with ${JSON.stringify(options)}`,
  ).toBeDefined();
  if (!resolvedModule) {
    throw new Error(`TypeScript could not resolve "${specifier}"`);
  }

  return normalize(resolvedModule.resolvedFileName);
}

/** The TypeScript resolver configurations a consumer can choose. */
interface TypesResolutionCase {
  name: string;
  options: ts.CompilerOptions;
  expected: string;
}

const TYPES_RESOLUTION_CASES: TypesResolutionCase[] = [
  {
    name: 'bundler with the browser condition',
    options: {
      moduleResolution: ts.ModuleResolutionKind.Bundler,
      customConditions: ['browser'],
    },
    expected: './dist/types/index_web.d.ts',
  },
  {
    name: 'bundler without custom conditions',
    options: {moduleResolution: ts.ModuleResolutionKind.Bundler},
    expected: './dist/types/index.d.ts',
  },
  {
    name: 'nodenext with the browser condition',
    options: {
      moduleResolution: ts.ModuleResolutionKind.NodeNext,
      customConditions: ['browser'],
    },
    expected: './dist/types/index_web.d.ts',
  },
  {
    name: 'nodenext without custom conditions',
    options: {moduleResolution: ts.ModuleResolutionKind.NodeNext},
    expected: './dist/types/index.d.ts',
  },
];

describe.each(PACKAGES)('$specifier export conditions', ({specifier, dir}) => {
  const manifest = readManifest(dir);
  const browserTypesPath = distPath(dir, './dist/types/index_web.d.ts');

  beforeAll(() => {
    expect(
      existsSync(browserTypesPath),
      `${dir} is not built; run "npm run build" before this suite`,
    ).toBe(true);
  });

  it('orders the browser condition first in exports["."]', () => {
    // Resolvers take the first matching condition in declaration order, so a
    // root `types` listed first hides the browser declarations from TypeScript.
    const keys = Object.keys(rootConditions(manifest));
    const browserIndex = keys.indexOf('browser');

    expect(browserIndex).not.toBe(-1);
    for (const condition of ['types', 'import', 'require', 'default']) {
      expect(keys.indexOf(condition), condition).not.toBe(-1);
      expect(browserIndex, condition).toBeLessThan(keys.indexOf(condition));
    }
  });

  it('declares browser types and default entry under exports["."].browser', () => {
    const browserCondition = rootConditions(manifest)['browser'];

    expect(isRecord(browserCondition)).toBe(true);
    if (!isRecord(browserCondition)) {
      throw new Error('exports["."].browser is not a conditions object');
    }
    // `types` must precede `default`, or TypeScript matches `default` first.
    expect(Object.keys(browserCondition)).toEqual(['types', 'default']);
    expect(browserCondition).toEqual({
      types: './dist/types/index_web.d.ts',
      default: './dist/web/index_web.js',
    });
    expect(existsSync(browserTypesPath)).toBe(true);
    expect(existsSync(distPath(dir, './dist/web/index_web.js'))).toBe(true);
  });

  it.each(TYPES_RESOLUTION_CASES)(
    'resolves types with $name',
    ({options, expected}) => {
      expect(resolveTypes(specifier, options)).toBe(distPath(dir, expected));
    },
  );
});

/** Names each package's browser declarations must and must not mention. */
interface BrowserTypesCase {
  specifier: string;
  dir: string;
  present: string[];
  absent: string[];
}

const BROWSER_TYPES_CASES: BrowserTypesCase[] = [
  {
    specifier: '@google/adk',
    dir: 'core',
    present: ["'./common.js'"],
    absent: [
      'GcsArtifactService',
      'FileArtifactService',
      'DatabaseSessionService',
    ],
  },
  {
    specifier: '@google/adk-integrations',
    dir: 'integrations',
    present: ['CrewaiTool', 'LangchainTool'],
    absent: ['BigQuery', 'Claude', 'AnthropicLlm'],
  },
];

describe.each(BROWSER_TYPES_CASES)(
  '$specifier browser types',
  ({dir, present, absent}) => {
    it('keeps Node-only modules out of browser types', () => {
      const browserTypes = readFileSync(
        distPath(dir, './dist/types/index_web.d.ts'),
        'utf8',
      );

      // The present names prove the test reads the real, non-empty file.
      for (const name of present) {
        expect(browserTypes).toContain(name);
      }
      for (const name of absent) {
        expect(browserTypes).not.toContain(name);
      }
    });
  },
);

describe('@google/adk-integrations/bigquery resolution', () => {
  const specifier = '@google/adk-integrations/bigquery';

  it('resolves Node ESM to the esm build', () => {
    expect(resolveWith('import', specifier)).toBe(
      distPath('integrations', './dist/esm/bigquery_analytics/index.js'),
    );
  });

  it('resolves Node CJS to the cjs build', () => {
    expect(resolveWith('require', specifier)).toBe(
      distPath('integrations', './dist/cjs/bigquery_analytics/index.js'),
    );
  });

  it('keeps the plugin out of the package root types', () => {
    const rootTypes = readFileSync(
      path.join(REPO_ROOT, 'integrations', 'dist', 'types', 'index.d.ts'),
      'utf8',
    );
    expect(rootTypes).not.toContain('bigquery_analytics');
    expect(rootTypes).not.toContain('BigQueryAgentAnalyticsPlugin');
  });
});

/**
 * Collects `entryFile` and every relative JS chunk it transitively imports so
 * browser bundle assertions cover code-split shared chunks as well as the
 * entry stub.
 */
function collectRelativeWebBundleFiles(entryFile: string): string[] {
  const visited = new Set<string>();
  const queue = [entryFile];
  while (queue.length > 0) {
    const current = queue.shift();
    if (!current || visited.has(current)) {
      continue;
    }
    visited.add(current);
    const source = readFileSync(current, 'utf8');
    const {importedFiles} = ts.preProcessFile(source, true, true);
    for (const {fileName} of importedFiles) {
      if (fileName.startsWith('./') || fileName.startsWith('../')) {
        queue.push(normalize(path.resolve(path.dirname(current), fileName)));
      }
    }
  }
  return [...visited];
}

describe('@google/adk/labs/classifiers resolution', () => {
  const specifier = '@google/adk/labs/classifiers';

  it('resolves the browser condition to dist/web/classifiers/index.js without createRequire', () => {
    const resolved = resolveWith('browser', specifier);
    expect(resolved).toBe(distPath('core', './dist/web/classifiers/index.js'));
    expect(existsSync(resolved)).toBe(true);

    const bundleFiles = collectRelativeWebBundleFiles(resolved);
    expect(bundleFiles.length).toBeGreaterThan(1);
    for (const file of bundleFiles) {
      expect(existsSync(file), file).toBe(true);
      expect(readFileSync(file, 'utf8'), file).not.toContain(
        'topLevelCreateRequire',
      );
    }
  });

  it('resolves Node ESM and CJS to classifiers/index.js', () => {
    expect(resolveWith('import', specifier)).toBe(
      distPath('core', './dist/esm/classifiers/index.js'),
    );
    expect(resolveWith('require', specifier)).toBe(
      distPath('core', './dist/cjs/classifiers/index.js'),
    );
  });

  it.each([
    {
      name: 'bundler with the browser condition',
      options: {
        moduleResolution: ts.ModuleResolutionKind.Bundler,
        customConditions: ['browser'],
      },
    },
    {
      name: 'bundler without custom conditions',
      options: {moduleResolution: ts.ModuleResolutionKind.Bundler},
    },
    {
      name: 'nodenext with the browser condition',
      options: {
        moduleResolution: ts.ModuleResolutionKind.NodeNext,
        customConditions: ['browser'],
      },
    },
    {
      name: 'nodenext without custom conditions',
      options: {moduleResolution: ts.ModuleResolutionKind.NodeNext},
    },
  ])('resolves types with $name', ({options}) => {
    expect(resolveTypes(specifier, options)).toBe(
      distPath('core', './dist/types/classifiers/index.d.ts'),
    );
  });

  it('shares LLMRegistry, feature overrides, and class identity with the root browser bundle', () => {
    const script = `
      const adkUrl = import.meta.resolve('@google/adk');
      const classifiersUrl = import.meta.resolve('@google/adk/labs/classifiers');
      const adk = await import('@google/adk');
      const classifiers = await import('@google/adk/labs/classifiers');

      class BrowserSplitTestLlm extends adk.BaseLlm {
        static supportedModels = ['browser-split-test-model'];

        async *generateContentAsync() {
          yield {
            content: {
              role: 'model',
              parts: [{text: JSON.stringify({ok: {probability: 0.75}})}],
            },
            turnComplete: true,
          };
        }

        async connect() {
          throw new Error('unused');
        }
      }

      adk.LLMRegistry.register(BrowserSplitTestLlm);
      const classifier = new classifiers.LlmClassifier({
        model: 'browser-split-test-model',
      });
      const response = await classifier.classify({
        input: 'hello',
        questions: {ok: classifiers.createBinary()},
      });

      let disabledErrorMessage = '';
      adk.overrideFeatureEnabled(adk.FeatureName.CLASSIFIER, false);
      try {
        new classifiers.LlmClassifier({model: 'browser-split-test-model'});
      } catch (err) {
        disabledErrorMessage = err instanceof Error ? err.message : String(err);
      } finally {
        adk.overrideFeatureEnabled(adk.FeatureName.CLASSIFIER, undefined);
      }

      const node = new classifiers.ClassifierNode({
        name: 'route_node',
        classifier,
        question: classifiers.createBinary(),
      });
      const isBaseNodeInstance = node instanceof adk.BaseNode;

      let isInputValidationErrorInstance = false;
      try {
        new classifiers.ClassifierNode({
          name: 'invalid_node',
          classifier,
          question: classifiers.createBinary(),
          answerKey: '',
        });
      } catch (err) {
        isInputValidationErrorInstance = err instanceof adk.InputValidationError;
      }

      process.stdout.write(
        JSON.stringify({
          adkUrl,
          classifiersUrl,
          answer: response.answers.ok,
          disabledErrorMessage,
          isBaseNodeInstance,
          isInputValidationErrorInstance,
        }),
      );
    `;

    const result = spawnSync(
      process.execPath,
      ['--conditions=browser', '--input-type=module', '-e', script],
      {cwd: REPO_ROOT, encoding: 'utf8'},
    );

    expect(
      result.status,
      `browser runtime check failed: ${result.stderr}`,
    ).toBe(0);

    const parsed = JSON.parse(result.stdout) as {
      adkUrl: string;
      classifiersUrl: string;
      answer: unknown;
      disabledErrorMessage: string;
      isBaseNodeInstance: boolean;
      isInputValidationErrorInstance: boolean;
    };

    expect(parsed.adkUrl.endsWith('/dist/web/index_web.js')).toBe(true);
    expect(
      parsed.classifiersUrl.endsWith('/dist/web/classifiers/index.js'),
    ).toBe(true);
    expect(parsed.answer).toEqual({type: 'binary', probability: 0.75});
    expect(parsed.disabledErrorMessage).toMatch(
      /Feature CLASSIFIER is not enabled/,
    );
    expect(parsed.isBaseNodeInstance).toBe(true);
    expect(parsed.isInputValidationErrorInstance).toBe(true);
  });
});

describe('@google/adk/internal resolution', () => {
  const specifier = '@google/adk/internal';

  it('resolves Node ESM and CJS to internal.js', () => {
    expect(resolveWith('import', specifier)).toBe(
      distPath('core', './dist/esm/internal.js'),
    );
    expect(resolveWith('require', specifier)).toBe(
      distPath('core', './dist/cjs/internal.js'),
    );
  });

  it.each([
    {
      name: 'bundler',
      options: {moduleResolution: ts.ModuleResolutionKind.Bundler},
    },
    {
      name: 'nodenext',
      options: {moduleResolution: ts.ModuleResolutionKind.NodeNext},
    },
  ])('resolves types with $name', ({options}) => {
    expect(resolveTypes(specifier, options)).toBe(
      distPath('core', './dist/types/internal.d.ts'),
    );
  });
});

describe('published declaration hygiene', () => {
  it('omits declare global from core/dist/types/utils/context_utils.d.ts', () => {
    const contextUtilsTypes = readFileSync(
      distPath('core', './dist/types/utils/context_utils.d.ts'),
      'utf8',
    );
    expect(contextUtilsTypes).not.toContain('declare global');
  });

  it('keeps moved classifiers and internal helpers off root @google/adk declarations', () => {
    const commonTypes = readFileSync(
      distPath('core', './dist/types/common.d.ts'),
      'utf8',
    );
    const rootTypes = readFileSync(
      distPath('core', './dist/types/index.d.ts'),
      'utf8',
    );

    for (const symbol of [
      'BaseClassifier',
      'Aclosing',
      'JsonPathTracker',
      'SetModelResponseTool',
      'GoogleOAuthCredentialsImpl',
    ]) {
      expect(commonTypes).not.toContain(symbol);
      expect(rootTypes).not.toContain(symbol);
    }
    expect(rootTypes).not.toContain('isStrictlyInside');
  });

  it('preserves v2.5.0 root @google/adk exports such as validatePathSegment', () => {
    const rootTypes = readFileSync(
      distPath('core', './dist/types/index.d.ts'),
      'utf8',
    );
    expect(rootTypes).toContain('validatePathSegment');
  });

  it('omits unused and root-exported helpers from @google/adk/internal declarations', () => {
    const internalTypes = readFileSync(
      distPath('core', './dist/types/internal.d.ts'),
      'utf8',
    );

    for (const symbol of [
      'Aclosing',
      'isStrictlyInside',
      'GoogleOAuthCredentialsImpl',
      'isInvocationCancellation',
    ]) {
      expect(internalTypes).toContain(symbol);
    }
    for (const symbol of [
      'formatError',
      'SetModelResponseTool',
      'isAgentTransferLlmRequestProcessor',
      'validatePathSegment',
    ]) {
      expect(internalTypes).not.toContain(symbol);
    }
  });

  it('keeps pruned internal exports off root @google/adk-integrations declarations', () => {
    const integrationsTypes = readFileSync(
      distPath('integrations', './dist/types/index.d.ts'),
      'utf8',
    );

    for (const symbol of [
      'SpannerClient',
      'BigtableDataClient',
      'GoogleAuthLibraryCredentials',
      'askDataInsightsParameters',
    ]) {
      expect(integrationsTypes).not.toContain(symbol);
    }
  });
});
