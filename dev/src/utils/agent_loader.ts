/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  App,
  isApp,
  isRunnableRoot,
  loadDotenvForAgent,
  RunnableRoot,
} from '@google/adk';
import esbuild from 'esbuild';
import {shimPlugin} from 'esbuild-shim-plugin';
import * as fs from 'node:fs';
import * as fsPromises from 'node:fs/promises';
import {createRequire, isBuiltin} from 'node:module';
import * as path from 'node:path';
import {pathToFileURL} from 'node:url';

import {type AgentFileHandle, BaseAgentLoader} from './base_agent_loader.js';
import {
  createTempDir,
  isFile,
  isFileExists,
  isFolderExists,
  loadFileData,
  removeFolder,
  tryToFindFileRecursively,
} from './file_utils.js';
import {AdkLogger} from './logger.js';

const logger = new AdkLogger({label: 'AgentLoader', colorize: {all: true}});

/**
 * Supported file extensions for JavaScript and TypeScript.
 */
const JS_FILES_EXTENSIONS = ['.js', '.cjs', '.mjs', '.ts', '.mts', '.cts'];

/**
 * Supported JS/TS file module types.
 */
export enum FileModuleType {
  CJS = 'cjs',
  ESM = 'esm',
}

/**
 * Map of file module types to their file extensions.
 */
const FILE_MODULE_TYPE_EXTENSION_MAP = {
  [FileModuleType.CJS]: '.cjs',
  [FileModuleType.ESM]: '.mjs',
};

/**
 * README file names served to the web UI, in preference order. Matched
 * case-insensitively against the files beside the agent source, so `README.md`,
 * `readme.txt`, or a bare `README` all resolve. The first name present wins.
 */
const README_BASENAMES = [
  'readme.md',
  'readme.markdown',
  'readme.txt',
  'readme',
];

/**
 * Metadata for a file.
 */
interface FileMetadata {
  path: string;
  name: string;
  ext?: string;
  isFile: boolean;
  isDirectory: boolean;
}

/**
 * Signals "this file is not an agent file" (missing, empty, or exporting no
 * agent), which is normal in a directory that also holds helper modules, so it
 * is swallowed silently. Any OTHER error means the file *is* an agent that
 * failed to construct — see {@link AgentLoadFailure}.
 */
class AgentFileLoadingError extends Error {}

/**
 * An agent that could not be loaded. Recorded rather than thrown, so one broken
 * agent cannot take the whole server down with it.
 */
export interface AgentLoadFailure {
  /** The app name the broken file would have been served under. */
  name: string;
  filePath: string;
  error: Error;
}

/**
 * Options for loading an agent file.
 */
export interface AgentFileOptions {
  compile?: boolean;
  bundle?: boolean;
  moduleType?: FileModuleType;
  /**
   * Minify the generated bundle.
   *
   * Passing `false` explicitly asks for a *debug build*: esbuild keeps the
   * original identifiers and emits an inline source map, so a stack trace
   * thrown by an agent names the developer's own function, file and line
   * instead of `at new H_ (/tmp/.../agent.cjs:537:1742)`.
   *
   * A debug build is ~3.5x larger than a minified one (23.6 MB -> 83.1 MB
   * across the four agents in the app_loader fixture) and costs roughly a
   * second of extra load time per agent, so it is opt-in per call site. The
   * local commands — `adk run`, `adk eval`, `adk web`, `adk api_server` — ask
   * for it because a human reads their output. Deployment bundles and
   * programmatic callers leave it unset and keep the small artifact.
   *
   * When unset, a bundled file is minified, which is the historical
   * behaviour.
   */
  minify?: boolean;
}

/**
 * Default options for loading an agent file.
 *
 * Compile and bundle only .ts files.
 */
const DEFAULT_AGENT_FILE_OPTIONS: AgentFileOptions = {
  compile: true,
  bundle: true,
};

/**
 * Returns an esbuild plugin that replaces `__dirname`, `__filename`, and `import.meta.url`
 * with the original directory path, file path, and file URL in the agent file.
 * This plugin is needed to ensure that the agent file has access to its original
 * location context after compilation.
 *
 * @param filePath - The path to the agent file.
 * @param originalDir - The original directory path of the agent file.
 * @param sourcemap - Whether this is a debug build, in which case the entry
 *   file is handed back to the outer build with a chained inline map.
 * @returns An esbuild plugin that replaces path and URL references in the agent file.
 */
export function replaceDirnamePlugin(
  filePath: string,
  originalDir: string,
  sourcemap = false,
) {
  return {
    name: 'replace-dirname',
    setup(build: esbuild.PluginBuild) {
      build.onLoad({filter: /.*/}, async (args: esbuild.OnLoadArgs) => {
        if (args.path === filePath) {
          const content = await fsPromises.readFile(args.path, 'utf8');
          const fileUrl = pathToFileURL(filePath).href;
          const loader = ['.ts', '.mts', '.cts'].includes(
            path.extname(filePath),
          )
            ? 'ts'
            : 'js';
          const transformResult = await esbuild.transform(content, {
            loader: loader,
            define: {
              '__dirname': JSON.stringify(originalDir),
              '__filename': JSON.stringify(filePath),
              'import.meta.url': JSON.stringify(fileUrl),
            },
            // On a debug build, hand the outer build an inline map back to
            // the original file. Without it the outer build can only map as
            // far as this pre-transformed text, and stack traces land on the
            // wrong line of the agent file.
            ...(sourcemap
              ? {sourcemap: 'inline' as const, sourcefile: filePath}
              : {}),
          });

          return {
            contents: transformResult.code,
            loader: 'js',
          };
        }
        return undefined;
      });
    },
  };
}

function getBarePackageName(specifier: string): string | undefined {
  if (
    !specifier ||
    specifier.startsWith('.') ||
    specifier.startsWith('/') ||
    specifier.startsWith('\\') ||
    specifier.startsWith('#') ||
    isBuiltin(specifier) ||
    /^[a-zA-Z][a-zA-Z\d+.-]*:/.test(specifier)
  ) {
    return undefined;
  }
  if (specifier.startsWith('@')) {
    const parts = specifier.split('/');
    return parts.length >= 2 && parts[0].length > 1 && parts[1].length > 0
      ? `${parts[0]}/${parts[1]}`
      : undefined;
  }
  const slashIndex = specifier.indexOf('/');
  return slashIndex === -1 ? specifier : specifier.slice(0, slashIndex);
}

function getOptionalDepsForDir(
  dir: string,
  cache: Map<string, Promise<Set<string>>>,
): Promise<Set<string>> {
  const cached = cache.get(dir);
  if (cached) {
    return cached;
  }

  const promise = (async () => {
    const pkgPath = path.join(dir, 'package.json');
    try {
      const raw = await fsPromises.readFile(pkgPath, 'utf8');
      const pkg = JSON.parse(raw) as {
        name?: unknown;
        optionalDependencies?: Record<string, unknown>;
        peerDependenciesMeta?: Record<string, {optional?: unknown}>;
      };
      // Skip marker-only package.json files (e.g. dist/cjs/package.json with
      // only {"type": "commonjs"}) so we inspect the owning package manifest.
      if (pkg && typeof pkg.name === 'string' && pkg.name.length > 0) {
        const optionalDeps = new Set<string>();
        if (
          pkg.peerDependenciesMeta &&
          typeof pkg.peerDependenciesMeta === 'object'
        ) {
          for (const [dep, meta] of Object.entries(pkg.peerDependenciesMeta)) {
            if (meta && typeof meta === 'object' && meta.optional === true) {
              optionalDeps.add(dep);
            }
          }
        }
        if (
          pkg.optionalDependencies &&
          typeof pkg.optionalDependencies === 'object'
        ) {
          for (const dep of Object.keys(pkg.optionalDependencies)) {
            optionalDeps.add(dep);
          }
        }
        return optionalDeps;
      }
    } catch {
      // No readable package.json in this directory; continue walking up.
    }

    const parentDir = path.dirname(dir);
    if (parentDir === dir) {
      return new Set<string>();
    }
    return getOptionalDepsForDir(parentDir, cache);
  })();

  cache.set(dir, promise);
  return promise;
}

/**
 * Returns an esbuild plugin that marks optional peer dependencies and optional
 * dependencies declared by an importing package as external.
 *
 * When `@google/adk` preserves native `import()` calls in its Node build,
 * esbuild would otherwise try to statically resolve every reachable optional
 * peer before tree-shaking (failing when optional peers are uninstalled) and
 * eagerly bundle installed optional dependencies such as `dockerode`. Keeping
 * them external lets Node resolve them lazily at runtime from `node_modules`.
 *
 * @returns An esbuild plugin that externalizes optional dependencies.
 */
export function externalizeOptionalDependenciesPlugin(): esbuild.Plugin {
  const dirCache = new Map<string, Promise<Set<string>>>();

  return {
    name: 'externalize-optional-dependencies',
    setup(build: esbuild.PluginBuild) {
      build.onResolve(
        {filter: /^[^./\\#]/, namespace: 'file'},
        async (args: esbuild.OnResolveArgs) => {
          const pluginData = args.pluginData as
            {skipOptionalDepsCheck?: boolean} | undefined;
          if (!args.importer || pluginData?.skipOptionalDepsCheck) {
            return undefined;
          }

          const packageName = getBarePackageName(args.path);
          if (!packageName) {
            return undefined;
          }

          const importerOptionalDeps = await getOptionalDepsForDir(
            path.dirname(args.importer),
            dirCache,
          );
          if (importerOptionalDeps.has(packageName)) {
            return {path: args.path, external: true};
          }

          // Keep dynamic imports of packages that declare optional peers
          // external so esbuild does not inline a subpath entrypoint and hoist
          // static optional-peer imports to the top level of ESM bundles
          // (for example, `@a2a-js/sdk/server/express` importing `express`).
          if (args.kind === 'dynamic-import') {
            const resolved = await build.resolve(args.path, {
              resolveDir: args.resolveDir,
              kind: args.kind,
              importer: args.importer,
              pluginData: {skipOptionalDepsCheck: true},
            });
            if (
              resolved.errors.length === 0 &&
              !resolved.external &&
              resolved.path
            ) {
              const targetOptionalDeps = await getOptionalDepsForDir(
                path.dirname(resolved.path),
                dirCache,
              );
              if (targetOptionalDeps.size > 0) {
                return {path: args.path, external: true};
              }
            }
          }

          return undefined;
        },
      );
    },
  };
}

/**
 * Wrapper class which loads file that contains base agent or app (support both .js and
 * .ts) and has a dispose function to cleanup the compiled artifact after file
 * usage.
 */
export class AgentFile implements AgentFileHandle {
  private cleanupFilePath: string | undefined;
  private cleanupDirPath: string | undefined;
  private disposed = false;
  private retired = false;
  private activeUsers = 0;
  private disposePromise?: Promise<void>;
  private retirePromise?: Promise<void>;
  private retireCallbacks?: {
    resolve: () => void;
    reject: (error: unknown) => void;
  };
  private agent?: RunnableRoot;
  private app?: App;
  private resetFunc?: () => void | Promise<void>;

  constructor(
    private readonly filePath: string,
    private readonly options = DEFAULT_AGENT_FILE_OPTIONS,
  ) {}

  async load(): Promise<RunnableRoot | App> {
    if (this.app) {
      return this.app;
    }
    if (this.agent) {
      return this.agent;
    }

    try {
      await fsPromises.stat(this.filePath);
    } catch (e) {
      if ((e as {code: string}).code === 'ENOENT') {
        throw new AgentFileLoadingError(
          `Agent file ${this.filePath} does not exists`,
        );
      }
    }

    let filePath = this.filePath;
    const shouldCompile = this.options.compile || this.options.bundle;

    if (shouldCompile) {
      const moduleType =
        this.options.moduleType || (await getFileModuleType(filePath));
      const parsedPath = path.parse(filePath);
      const outputDir = await createTempDir('adk_agent_loader');
      const compiledFilePath = path.join(
        outputDir,
        parsedPath.name + FILE_MODULE_TYPE_EXTENSION_MAP[moduleType],
      );
      const originalDir = path.dirname(filePath);
      await linkProjectNodeModules(outputDir, parsedPath.dir);

      // An explicit `minify: false` is a request for a debug build: readable
      // identifiers plus a source map. Callers that say nothing keep the
      // small minified bundle, so nobody pays 3.5x the bundle size for a
      // stack trace they will never read.
      const debugBuild = this.options.minify === false;
      const minify = this.options.minify ?? !!this.options.bundle;

      if (debugBuild) {
        // The bundle lives in a temp dir that is deleted when the run ends, so
        // an external .map file would be gone by the time anyone read a stack
        // trace. Inline the map instead and tell Node to apply it, so traces
        // point at the developer's own source file and line.
        process.setSourceMapsEnabled(true);
      }

      await esbuild.build({
        entryPoints: [filePath],
        outfile: compiledFilePath,
        target: 'node16',
        platform: 'node',
        format: moduleType,
        bundle: this.options.bundle,
        minify,
        // Workflow nodes use Function.prototype.name when no name is supplied.
        // Keep those names stable even in the smaller deployment bundles.
        keepNames: true,
        sourcemap: debugBuild ? 'inline' : false,
        // The original sources are still on disk, so leaving them out of the
        // map halves the size of a debug bundle.
        sourcesContent: false,
        plugins: [
          replaceDirnamePlugin(filePath, originalDir, debugBuild),
          ...(this.options.bundle
            ? [externalizeOptionalDependenciesPlugin()]
            : []),
          shimPlugin(),
        ],
        // esbuild rejects `packages` and `external` unless it is bundling, so
        // both have to be withheld when `--bundle false` asks it only to
        // transpile. Nothing is being inlined in that mode, so there is
        // nothing to hold out of the bundle either.
        ...(this.options.bundle
          ? {
              packages: 'bundle' as const,
              // See http://mikro-orm.io/docs/deployment#deploy-a-bundle-of-entities-and-dependencies-with-esbuild for more details
              external: [
                'sqlite3',
                'better-sqlite3',
                'mysql',
                'mysql2',
                // Native addons must remain external so Node can resolve their
                // platform-specific assets at runtime.
                'onnxruntime-node',
                'oracledb',
                'pg-native',
                'pg-query-stream',
                'tedious',
                'libsql',
                // dockerode (used by ContainerCodeExecutor) pulls in ssh2, which
                // bundles native `.node` addons esbuild cannot process.
                'ssh2',
                'cpu-features',
                // Optional peer dependencies of vite and eslint that are not
                // installed and MUST NOT be bundled.
                'lightningcss',
                'jiti',
                'jiti/package.json',
              ],
            }
          : {}),
      });

      this.cleanupDirPath = outputDir;
      this.cleanupFilePath = compiledFilePath;
      filePath = compiledFilePath;
    }

    const require = createRequire(import.meta.url);
    try {
      delete require.cache[require.resolve(filePath)];
    } catch {
      logger.warn(`Failed to delete require cache for ${filePath}`);
    }

    const importUrl = `${pathToFileURL(filePath).href}?t=${Date.now()}_${Math.random().toString(36).slice(2)}`;
    const jsModule = await import(importUrl);

    if (jsModule) {
      const nestedAgents = [
        jsModule.agent,
        jsModule.default?.agent,
        jsModule.default?.default?.agent,
      ].filter(isObjectRecord);
      this.resetFunc = [
        jsModule.resetData,
        jsModule.reset_data,
        jsModule.default?.resetData,
        jsModule.default?.default?.resetData,
        jsModule.default?.reset_data,
        jsModule.default?.default?.reset_data,
        ...nestedAgents.flatMap((nested) => [
          nested['resetData'],
          nested['reset_data'],
        ]),
      ].find(isResetFunc);

      if (isApp(jsModule.app)) {
        this.app = jsModule.app;
        this.agent = jsModule.app.rootAgent;
        return this.app!;
      }

      if (isApp(jsModule.rootApp)) {
        this.app = jsModule.rootApp;
        this.agent = jsModule.rootApp.rootAgent;
        return this.app!;
      }

      const defaultApp = [jsModule.default, jsModule.default?.default].find(
        isApp,
      );
      if (defaultApp) {
        this.app = defaultApp;
        this.agent = defaultApp.rootAgent;
        return this.app!;
      }

      const rootApps = Object.values(jsModule).filter(isApp) as App[];

      if (rootApps.length > 1) {
        logger.warn(
          `Multiple apps found in ${filePath}. Using the ${rootApps[0].name} as a root app.`,
        );
      }

      if (rootApps.length > 0) {
        this.app = rootApps[0];
        this.agent = rootApps[0].rootAgent;
        return this.app!;
      }

      // A bare `Workflow` counts as a root: the runner drives it as a node, so
      // a sample can export a graph directly rather than dressing it as an
      // agent.
      const explicitAgent = [
        jsModule.rootAgent,
        jsModule.root_agent,
        jsModule.default,
        jsModule.default?.default,
        jsModule.default?.rootAgent,
        jsModule.default?.default?.rootAgent,
        jsModule.default?.root_agent,
        jsModule.default?.default?.root_agent,
        ...nestedAgents.flatMap((nested) => [
          nested['rootAgent'],
          nested['root_agent'],
        ]),
      ].find(isRunnableRoot);
      if (explicitAgent) {
        return (this.agent = explicitAgent);
      }

      const rootAgents = Object.values(jsModule).filter(isRunnableRoot);

      if (rootAgents.length > 1) {
        logger.warn(
          `Multiple agents found in ${filePath}. Using the ${rootAgents[0].name} as a root agent.`,
        );
      }

      if (rootAgents.length > 0) {
        return (this.agent = rootAgents[0]);
      }
    }

    this.resetFunc = undefined;
    await this.dispose();
    throw new AgentFileLoadingError(
      `Failed to load agent ${
        filePath
      }: No @google/adk BaseAgent or Workflow instance found. Please check that file is not empty and it exports an @google/adk BaseAgent (e.g. LlmAgent) or Workflow instance.`,
    );
  }

  async loadAgent(): Promise<RunnableRoot> {
    await this.load();
    return this.agent!;
  }

  async loadApp(): Promise<App> {
    const loaded = await this.load();
    if (isApp(loaded)) {
      return loaded;
    }
    if (!this.app && this.agent) {
      this.app = new App({
        name: this.agent.name,
        rootAgent: this.agent,
      });
    }
    return this.app!;
  }

  /**
   * Returns the optional reset hook exported by the loaded agent module, or
   * `undefined` when none was exported.
   */
  getResetFunc(): (() => void | Promise<void>) | undefined {
    return this.resetFunc;
  }

  getFilePath(): string {
    if (!this.agent && !this.app) {
      throw new Error('Agent is not loaded yet');
    }

    if (this.disposed) {
      throw new Error('Agent is disposed and can not be used');
    }

    return this.cleanupFilePath || this.filePath;
  }

  /**
   * The agent's README, if one sits beside its source file.
   *
   * Any common README name resolves: `README.md`, `README.markdown`,
   * `README.txt`, or a bare `README`, in any letter case (see
   * {@link README_BASENAMES}). The name is matched against the directory
   * listing — never built from a caller-supplied value — so there is no path to
   * traverse out of. This deliberately uses the original source path, not
   * {@link getFilePath}, which returns the temporary bundle when one exists; the
   * README sits beside the source.
   *
   * A missing README is the normal case and returns undefined. Any other read
   * error is logged and also returns undefined, so a documentation file never
   * fails the caller.
   */
  async readReadme(): Promise<string | undefined> {
    const dir = path.dirname(this.filePath);
    let entries: string[];
    try {
      entries = await fsPromises.readdir(dir);
    } catch (e) {
      if ((e as {code?: string}).code !== 'ENOENT') {
        logger.warn(`Could not read directory ${dir}: ${e}`);
      }
      return undefined;
    }

    const byLowerName = new Map(
      entries.map((name) => [name.toLowerCase(), name]),
    );
    const match = README_BASENAMES.map((name) => byLowerName.get(name)).find(
      (name): name is string => name !== undefined,
    );
    if (match === undefined) {
      return undefined;
    }

    const readmePath = path.join(dir, match);
    try {
      return await fsPromises.readFile(readmePath, 'utf-8');
    } catch (e) {
      if ((e as {code?: string}).code !== 'ENOENT') {
        logger.warn(`Could not read ${readmePath}: ${e}`);
      }
      return undefined;
    }
  }

  /**
   * Acquires a lease that keeps the compiled bundle on disk until the
   * returned disposable is released.
   */
  retain(): AsyncDisposable {
    if (this.disposed) {
      throw new Error('Agent is disposed and can not be used');
    }

    this.activeUsers++;
    let released = false;
    return {
      [Symbol.asyncDispose]: async () => {
        if (released) {
          return;
        }
        released = true;
        this.activeUsers--;
        if (this.activeUsers === 0 && this.retired) {
          await this.dispose();
        }
      },
    };
  }

  /**
   * Marks this file as retired so it is disposed immediately if idle, or
   * as soon as its last active lease from {@link retain} is released.
   */
  retire(): Promise<void> {
    this.retired = true;
    if (this.activeUsers === 0) {
      return this.dispose();
    }

    this.retirePromise ??= new Promise<void>((resolve, reject) => {
      this.retireCallbacks = {resolve, reject};
    });
    return this.retirePromise;
  }

  async [Symbol.asyncDispose](): Promise<void> {
    return this.dispose();
  }

  async dispose(): Promise<void> {
    if (this.disposePromise) {
      return this.disposePromise;
    }

    this.disposed = true;
    if (!this.cleanupFilePath) {
      this.retireCallbacks?.resolve();
      return;
    }

    const cleanupFilePath = this.cleanupFilePath;
    const cleanupDirPath = this.cleanupDirPath;
    this.disposePromise = (async () => {
      await fsPromises.unlink(cleanupFilePath).catch((e: {code?: string}) => {
        if (e?.code !== 'ENOENT') {
          throw e;
        }
      });
      if (cleanupDirPath) {
        await removeFolder(cleanupDirPath);
      }
    })().then(
      () => {
        this.retireCallbacks?.resolve();
      },
      (err) => {
        this.retireCallbacks?.reject(err);
        throw err;
      },
    );

    return this.disposePromise;
  }
}

/**
 * Loads all agents/apps from a given directory.
 *
 * The directory structure should be:
 * - agents_dir/{agentOrAppName}.[js | ts | mjs | cjs]
 * - agents_dir/{agentOrAppName}/agent.[js | ts | mjs | cjs]
 * - agents_dir/{agentOrAppName}/app.[js | ts | mjs | cjs]
 *
 * Agent/App file should have export of the rootAgent as instance of BaseAgent
 * (or a Workflow, which is adapted into one) or app/rootApp as instance of App.
 */
export class AgentLoader extends BaseAgentLoader {
  private agentsAlreadyPreloaded = false;
  private preloadInFlight?: Promise<void>;
  private invalidationGeneration = 0;
  private readonly preloadedAgents: Record<string, AgentFile> =
    Object.create(null);
  private readonly retiredAgents = new Set<AgentFile>();
  private readonly loadFailures: Record<string, AgentLoadFailure> =
    Object.create(null);
  /**
   * Agents dropped one at a time since the last completed preload pass. One
   * save reaches the watcher as several events, and only the first finds the
   * agent in the cache; this record lets the rest map to the same agent.
   */
  private readonly agentsPendingReload = new Set<string>();
  private watcher?: fs.FSWatcher;

  constructor(
    private readonly agentsDirPath: string = process.cwd(),
    private readonly options = DEFAULT_AGENT_FILE_OPTIONS,
    private readonly watchForChanges = false,
  ) {
    super();
    // Do cleanups on exit
    const exitHandler = async ({
      exit,
      cleanup,
    }: {
      exit?: boolean;
      cleanup?: boolean;
    }) => {
      if (cleanup) {
        await this.disposeAll();
      }

      if (exit) {
        process.exit();
      }
    };

    process.on('exit', () => exitHandler({cleanup: true}));
    process.on('SIGINT', () => exitHandler({exit: true}));
    process.on('SIGUSR1', () => exitHandler({exit: true}));
    process.on('SIGUSR2', () => exitHandler({exit: true}));
    process.on('uncaughtException', () => exitHandler({exit: true}));
  }

  /**
   * Starts watching the agents directory for file changes. A change that
   * belongs to one known agent (cached, failed to load, or dropped and not yet
   * reloaded) drops only that agent; any other change drops every agent.
   * Dropped agents are reloaded on the next request.
   */
  private startWatching(): void {
    if (this.watcher) {
      return;
    }

    try {
      this.watcher = fs.watch(
        this.agentsDirPath,
        {recursive: true},
        (_event, filename) => {
          if (filename && isJsFile(path.extname(filename))) {
            this.invalidateForChangedFile(filename);
          }
        },
      );

      this.watcher.on('error', (err) => {
        logger.warn('File watcher error:', err.message);
      });
    } catch (err) {
      logger.warn('Could not start file watcher:', (err as Error).message);
    }
  }

  /**
   * Drops the agent that owns `filename`, a path relative to the agents
   * directory. A file that no known agent owns (a new agent, a shared helper)
   * can affect any of them, so it drops every agent.
   */
  private invalidateForChangedFile(filename: string): void {
    const agentName = getOwningAgentName(filename);
    if (
      Object.hasOwn(this.preloadedAgents, agentName) ||
      Object.hasOwn(this.loadFailures, agentName) ||
      this.agentsPendingReload.has(agentName)
    ) {
      logger.info(
        `Detected change in ${filename}, reloading agent '${agentName}'...`,
      );
      this.removeAgentFromCache(agentName);
      return;
    }

    logger.info(`Detected change in ${filename}, reloading agents...`);
    this.invalidateAll();
  }

  /**
   * Drops one agent from the cache so the next request loads it again from
   * disk, and forgets a load failure recorded for it. The other cached agents
   * stay loaded. A bundle still in use by an active request remains on disk
   * until its last lease is released. A name that is not cached is ignored.
   */
  removeAgentFromCache(agentName: string): void {
    // `Object.hasOwn` so a name such as 'constructor' does not resolve to an
    // inherited `Object.prototype` member.
    const removedPreloaded = Object.hasOwn(this.preloadedAgents, agentName);
    if (removedPreloaded) {
      this.retireAgentFile(this.preloadedAgents[agentName]);
      delete this.preloadedAgents[agentName];
      this.agentsPendingReload.add(agentName);
    }

    const removedFailure = Object.hasOwn(this.loadFailures, agentName);
    if (removedFailure) {
      delete this.loadFailures[agentName];
      this.agentsPendingReload.add(agentName);
    }

    if (!removedPreloaded && !removedFailure && !this.preloadInFlight) {
      return;
    }

    // Increment even when only a preload pass is in flight: it may be about to
    // cache a bundle built before the source changed.
    this.invalidationGeneration++;
    this.agentsAlreadyPreloaded = false;
    this.preloadInFlight = undefined;
  }

  /**
   * Retires all cached agents and marks them for reload on the next request.
   * Bundles still in use by active requests remain on disk until their last
   * lease is released.
   */
  private invalidateAll(): void {
    this.invalidationGeneration++;
    for (const agentFile of Object.values(this.preloadedAgents)) {
      this.retireAgentFile(agentFile);
    }

    for (const key of Object.keys(this.preloadedAgents)) {
      delete this.preloadedAgents[key];
    }

    for (const key of Object.keys(this.loadFailures)) {
      delete this.loadFailures[key];
    }

    this.agentsPendingReload.clear();
    this.agentsAlreadyPreloaded = false;
    // Drop any pass still in flight so the next caller starts a fresh one
    // rather than awaiting a result gathered before the file changed.
    this.preloadInFlight = undefined;
  }

  /**
   * Retires a file that left the cache, and keeps track of it until its bundle
   * is removed so {@link disposeAll} can still clean it up.
   */
  private retireAgentFile(agentFile: AgentFile): void {
    this.retiredAgents.add(agentFile);
    agentFile
      .retire()
      .catch(() => {})
      .finally(() => {
        this.retiredAgents.delete(agentFile);
      });
  }

  /**
   * The agents that failed to load. They are excluded from {@link listAgents},
   * and {@link getAgentFile} rethrows the original error for one by name.
   */
  async listLoadFailures(): Promise<AgentLoadFailure[]> {
    await this.preloadAgents();

    return Object.values(this.loadFailures).sort((a, b) =>
      a.name.localeCompare(b.name),
    );
  }

  override async listAgents(): Promise<string[]> {
    await this.preloadAgents();

    return Object.keys(this.preloadedAgents).sort();
  }

  async listApps(): Promise<string[]> {
    await this.preloadAgents();

    const appNames: string[] = [];
    for (const [name, agentFile] of Object.entries(this.preloadedAgents)) {
      try {
        const loaded = await agentFile.load();
        if (isApp(loaded)) {
          appNames.push(name);
        }
      } catch {
        // Ignore loading errors when listing apps
      }
    }

    return appNames.sort();
  }

  /**
   * Returns a shared file owned by this loader. Callers must not dispose it
   * directly; use {@link AgentFile.retain} while a request is using the bundle
   * so invalidation defers cleanup until active users finish.
   */
  override async getAgentFile(agentName: string): Promise<AgentFile> {
    await this.preloadAgents();

    // `Object.hasOwn` rather than a plain lookup, so a request-supplied name
    // such as 'constructor' or 'toString' does not resolve to an inherited
    // `Object.prototype` member.
    if (Object.hasOwn(this.preloadedAgents, agentName)) {
      return this.preloadedAgents[agentName];
    }

    // Report the real reason rather than returning undefined and letting the
    // caller fail later with "cannot read properties of undefined".
    if (Object.hasOwn(this.loadFailures, agentName)) {
      const failure = this.loadFailures[agentName];
      throw new Error(
        `Agent '${agentName}' failed to load from ${failure.filePath}: ${failure.error.message}`,
        {cause: failure.error},
      );
    }

    const available = Object.keys(this.preloadedAgents).sort().join(', ');
    const hint = (await hasDirectAgentEntryFile(this.agentsDirPath))
      ? '\n\nHINT: It looks like this command might be running from inside an ' +
        'agent directory. Run it from the parent directory that contains ' +
        'your agent folder (for example the project root) so the loader can ' +
        'locate your agents.'
      : '';

    throw new Error(
      `Agent '${agentName}' not found in ${this.agentsDirPath}. ` +
        `Available agents: ${available || '(none)'}\n\n` +
        `Expected directory structure:\n` +
        `  <agents_dir>/\n` +
        `    ${agentName}/\n` +
        `      agent.ts (with rootAgent) OR\n` +
        `      app.ts (with app)\n` +
        `  OR\n` +
        `  <agents_dir>/${agentName}.ts\n\n` +
        `Then run: adk web <agents_dir>${hint}`,
    );
  }

  async getAppFile(appName: string): Promise<AgentFile> {
    return this.getAgentFile(appName);
  }

  override async disposeAll(): Promise<void> {
    this.watcher?.close();
    this.watcher = undefined;
    const filesToDispose = [
      ...Object.values(this.preloadedAgents),
      ...this.retiredAgents,
    ];
    this.retiredAgents.clear();
    await Promise.all(filesToDispose.map((f) => f.dispose()));
  }

  async preloadAgents(): Promise<void> {
    while (!this.agentsAlreadyPreloaded) {
      // Callers overlap in practice: `adk web` serves concurrent requests and
      // lists agents from several routes. Without sharing the in-flight pass,
      // every caller that arrives before the first one finishes bundles all
      // agents again — three overlapping callers turned 4 esbuild builds into
      // 12 and 5.1s into 13.6s on the app_loader fixture.
      const generation = this.invalidationGeneration;
      const pass = (this.preloadInFlight ??= this.runPreload(
        generation,
      ).finally(() => {
        if (this.preloadInFlight === pass) {
          this.preloadInFlight = undefined;
        }
      }));

      await pass;
    }
  }

  private async runPreload(generation: number): Promise<void> {
    const files = (await isFile(this.agentsDirPath))
      ? [await getFileMetadata(this.agentsDirPath)]
      : await getDirFiles(this.agentsDirPath);

    for (const fileOrDir of files) {
      if (this.invalidationGeneration !== generation) {
        return;
      }
      if (fileOrDir.isFile && isJsFile(fileOrDir.ext)) {
        // A pass that follows the removal of one agent loads only what is
        // missing. Loading a cached file again would replace its entry and
        // leave the previous bundle on disk.
        if (
          Object.hasOwn(this.preloadedAgents, fileOrDir.name) ||
          Object.hasOwn(this.loadFailures, fileOrDir.name)
        ) {
          continue;
        }
        await this.loadAgentFromFile(fileOrDir, generation);
      }
    }

    for (const fileOrDir of files) {
      if (this.invalidationGeneration !== generation) {
        return;
      }
      if (fileOrDir.isDirectory) {
        if (
          fileOrDir.name === 'node_modules' ||
          fileOrDir.name.startsWith('.') ||
          Object.hasOwn(this.preloadedAgents, fileOrDir.name) ||
          Object.hasOwn(this.loadFailures, fileOrDir.name)
        ) {
          continue;
        }
        await this.loadAgentFromDirectory(fileOrDir, generation);
      }
    }

    if (this.invalidationGeneration !== generation) {
      return;
    }

    this.agentsAlreadyPreloaded = true;
    this.agentsPendingReload.clear();

    if (this.watchForChanges && !this.watcher) {
      this.startWatching();
    }

    return;
  }

  private async loadAgentFromFile(
    file: FileMetadata,
    generation: number,
  ): Promise<void> {
    try {
      loadDotenvForAgent(file.name, path.dirname(file.path));
      const agentFile = new AgentFile(file.path, this.options);
      await agentFile.load();
      if (this.invalidationGeneration !== generation) {
        await agentFile.dispose();
        return;
      }
      this.preloadedAgents[file.name] = agentFile;
    } catch (e) {
      if (this.invalidationGeneration === generation) {
        this.recordLoadFailure(file.name, file.path, e);
      }
    }
  }

  private async loadAgentFromDirectory(
    dir: FileMetadata,
    generation: number,
  ): Promise<void> {
    const subFiles = await getDirFiles(dir.path);
    const possibleEntryFile =
      subFiles.find((f) => f.isFile && f.name === 'app' && isJsFile(f.ext)) ??
      subFiles.find((f) => f.isFile && f.name === 'agent' && isJsFile(f.ext)) ??
      subFiles.find((f) => f.isFile && f.name === 'index' && isJsFile(f.ext));

    if (!possibleEntryFile) {
      return;
    }

    try {
      loadDotenvForAgent(dir.name, path.dirname(dir.path));
      const agentFile = new AgentFile(possibleEntryFile.path, this.options);
      await agentFile.load();
      if (this.invalidationGeneration !== generation) {
        await agentFile.dispose();
        return;
      }
      this.preloadedAgents[dir.name] = agentFile;
    } catch (e) {
      if (this.invalidationGeneration === generation) {
        this.recordLoadFailure(dir.name, possibleEntryFile.path, e);
      }
    }
  }

  /**
   * Propagating here would reject the `Promise.all` in `preloadAgents`, failing
   * every endpoint that lists or resolves agents — so record instead of throw.
   */
  private recordLoadFailure(name: string, filePath: string, e: unknown): void {
    if (e instanceof AgentFileLoadingError) {
      return;
    }

    const error = toLoadError(e);
    this.loadFailures[name] = {name, filePath, error};
    logger.error(
      `Failed to load agent '${name}' from ${filePath}: ${error.message}. ` +
        `Skipping it; the other agents are unaffected.`,
    );
  }
}

async function hasDirectAgentEntryFile(dirPath: string): Promise<boolean> {
  try {
    const dirStat = await fsPromises.stat(dirPath);
    if (!dirStat.isDirectory()) {
      return false;
    }
    for (const stem of ['agent', 'app']) {
      for (const ext of JS_FILES_EXTENSIONS) {
        try {
          const stat = await fsPromises.stat(
            path.join(dirPath, `${stem}${ext}`),
          );
          if (stat.isFile()) {
            return true;
          }
        } catch {
          // Ignore missing candidate file.
        }
      }
    }
    return false;
  } catch {
    return false;
  }
}

function isObjectRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function isResetFunc(value: unknown): value is () => void | Promise<void> {
  return typeof value === 'function';
}

function toLoadError(e: unknown): Error {
  if (e instanceof Error) {
    return e;
  }
  if (typeof e === 'object' && e !== null) {
    const record = e as Record<string, unknown>;
    if (typeof record['message'] === 'string') {
      return new Error(record['message']);
    }
    try {
      return new Error(JSON.stringify(e));
    } catch {
      // Fall through to String(e) below
    }
  }
  return new Error(typeof e === 'string' ? e : String(e));
}

/**
 * Returns the name of the agent that owns a path relative to the agents
 * directory: the first directory of the path, or the file name without its
 * extension for a file at the top level.
 */
function getOwningAgentName(relativePath: string): string {
  const segments = relativePath.split(path.sep);
  return segments.length > 1 ? segments[0] : path.parse(segments[0]).name;
}

function isJsFile(fileExt?: string): boolean {
  return !!fileExt && JS_FILES_EXTENSIONS.includes(fileExt);
}

async function getDirFiles(dir: string): Promise<FileMetadata[]> {
  const files = await fsPromises.readdir(dir);

  return await Promise.all(
    files.map((filePath) => getFileMetadata(path.join(dir, filePath))),
  );
}

async function getFileMetadata(filePath: string): Promise<FileMetadata> {
  const fileStats = await fsPromises.stat(filePath);
  const isFile = fileStats.isFile();
  const baseName = path.basename(filePath);
  const ext = path.extname(filePath);

  return {
    path: filePath,
    name: isFile ? baseName.slice(0, baseName.length - ext.length) : baseName,
    ext: isFile ? path.extname(filePath) : undefined,
    isFile,
    isDirectory: fileStats.isDirectory(),
  };
}

async function getFileModuleType(filePath: string): Promise<FileModuleType> {
  const {ext} = path.parse(filePath);

  if (['.cjs', '.cts'].includes(ext)) {
    return FileModuleType.CJS;
  }
  if (['.mts', '.mjs'].includes(ext)) {
    return FileModuleType.ESM;
  }

  if (['.js', '.ts'].includes(ext)) {
    return getTypeFromPackageJson(path.dirname(filePath));
  }

  return FileModuleType.CJS;
}

async function getTypeFromPackageJson(dir: string): Promise<FileModuleType> {
  const packagePath = path.join(dir, 'package.json');

  if (await isFileExists(packagePath)) {
    try {
      const packageJson = (await loadFileData(packagePath)) as {
        type?: 'commonjs' | 'module';
      };

      return packageJson.type === 'module'
        ? FileModuleType.ESM
        : FileModuleType.CJS;
    } catch {
      return FileModuleType.CJS;
    }
  }

  const parentDir = path.dirname(dir);
  if (parentDir === dir) {
    return FileModuleType.CJS;
  }

  return getTypeFromPackageJson(parentDir);
}

async function linkProjectNodeModules(
  outputDir: string,
  sourceDir: string,
): Promise<void> {
  const nodeModulesDir = await getProjectNodeModulesDir(sourceDir);
  if (!nodeModulesDir) {
    return;
  }

  const linkPath = path.join(outputDir, 'node_modules');
  if (await isFolderExists(linkPath)) {
    return;
  }

  try {
    await fsPromises.symlink(
      path.resolve(nodeModulesDir),
      linkPath,
      process.platform === 'win32' ? 'junction' : 'dir',
    );
  } catch (error) {
    if ((error as {code?: string}).code !== 'EEXIST') {
      throw error;
    }
  }
}

async function getProjectNodeModulesDir(
  sourceDir: string,
): Promise<string | undefined> {
  try {
    const packageJsonPath = await tryToFindFileRecursively(
      sourceDir,
      'package.json',
      10,
    );
    const nodeModulesDir = path.join(
      path.dirname(packageJsonPath),
      'node_modules',
    );

    return (await isFolderExists(nodeModulesDir)) ? nodeModulesDir : undefined;
  } catch {
    return undefined;
  }
}
