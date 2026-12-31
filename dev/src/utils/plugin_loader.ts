/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  BasePlugin,
  logger as defaultLogger,
  isBasePlugin,
  type Logger,
} from '@google/adk';
import * as fs from 'node:fs';
import {createRequire} from 'node:module';
import * as path from 'node:path';
import {pathToFileURL} from 'node:url';

import {getErrnoCode, getErrorMessage} from './error_utils.js';

/**
 * Options for {@link loadExtraPlugins}.
 */
export interface LoadExtraPluginsOptions {
  /**
   * Base directory used to resolve relative filesystem plugin paths. Defaults
   * to `process.cwd()`.
   */
  baseDir?: string;
  /**
   * Logger used to record non-fatal plugin load failures. Defaults to the
   * global ADK logger.
   */
  logger?: Logger;
  /**
   * Names of plugins already registered on the target (such as `App.plugins`).
   * Extra plugins with matching names are logged and skipped so Runner
   * construction does not fail on duplicate plugin names.
   */
  existingPluginNames?: Iterable<string>;
}

type PluginConstructor = new (...args: unknown[]) => unknown;

function isRecordLike(value: unknown): value is Record<string, unknown> {
  return (
    (typeof value === 'object' || typeof value === 'function') && value !== null
  );
}

function getOwnProperty(
  target: unknown,
  key: string,
): {found: true; value: unknown} | {found: false} {
  if (!isRecordLike(target) || !Object.hasOwn(target, key)) {
    return {found: false};
  }
  return {found: true, value: target[key]};
}

function isPluginConstructor(
  candidate: unknown,
): candidate is PluginConstructor {
  return (
    typeof candidate === 'function' &&
    candidate !== BasePlugin &&
    isBasePlugin(candidate.prototype)
  );
}

function isPluginExport(candidate: unknown): boolean {
  return isValidPluginInstance(candidate) || isPluginConstructor(candidate);
}

function isValidPluginInstance(value: unknown): value is BasePlugin {
  return (
    isBasePlugin(value) &&
    typeof value.name === 'string' &&
    value.name.length > 0
  );
}

/** Parses a `<moduleSpecifier>#<exportName>` or bare `<moduleSpecifier>` string. */
export function parseExportSpecifier(
  specifier: string,
  label = 'module',
): {
  moduleSpecifier: string;
  exportName?: string;
} {
  const hashIndex = specifier.lastIndexOf('#');
  if (hashIndex === -1) {
    return {moduleSpecifier: specifier.trim()};
  }

  const moduleSpecifier = specifier.slice(0, hashIndex).trim();
  const exportName = specifier.slice(hashIndex + 1).trim();
  if (!moduleSpecifier || !exportName) {
    throw new Error(
      `Invalid ${label} specifier '${specifier}': expected '<moduleSpecifier>#<exportName>' or '<moduleSpecifier>'.`,
    );
  }

  return {moduleSpecifier, exportName};
}

const SUPPORTED_EXPORT_CONDITIONS = new Set(['node', 'import', 'default']);

function resolveExportCondition(target: unknown): string | undefined {
  if (typeof target === 'string') {
    return target;
  }
  if (Array.isArray(target)) {
    for (const item of target) {
      const resolved = resolveExportCondition(item);
      if (resolved !== undefined) {
        return resolved;
      }
    }
    return undefined;
  }
  if (typeof target === 'object' && target !== null) {
    for (const condition of Object.keys(target)) {
      if (!SUPPORTED_EXPORT_CONDITIONS.has(condition)) {
        continue;
      }
      const entry = getOwnProperty(target, condition);
      if (entry.found) {
        const resolved = resolveExportCondition(entry.value);
        if (resolved !== undefined) {
          return resolved;
        }
      }
    }
  }
  return undefined;
}

function parsePackageSpecifier(moduleSpecifier: string): {
  packageName: string;
  subpath: string;
} | null {
  const parts = moduleSpecifier.split('/');
  if (moduleSpecifier.startsWith('@')) {
    if (parts.length < 2 || !parts[1]) {
      return null;
    }
    return {
      packageName: `${parts[0]}/${parts[1]}`,
      subpath: parts.length > 2 ? `./${parts.slice(2).join('/')}` : '.',
    };
  }
  if (!parts[0]) {
    return null;
  }
  return {
    packageName: parts[0],
    subpath: parts.length > 1 ? `./${parts.slice(1).join('/')}` : '.',
  };
}

function resolveEsmPackageFromBaseDir(
  moduleSpecifier: string,
  baseDir: string,
): string | undefined {
  const parsedSpecifier = parsePackageSpecifier(moduleSpecifier);
  if (!parsedSpecifier) {
    return undefined;
  }
  const {packageName, subpath} = parsedSpecifier;

  let currentDir = path.resolve(baseDir);
  while (true) {
    const pkgDir = path.join(currentDir, 'node_modules', packageName);
    const pkgJsonPath = path.join(pkgDir, 'package.json');
    if (fs.existsSync(pkgJsonPath) && fs.statSync(pkgJsonPath).isFile()) {
      let pkgJson: unknown;
      try {
        pkgJson = JSON.parse(fs.readFileSync(pkgJsonPath, 'utf-8'));
      } catch {
        return undefined;
      }
      if (typeof pkgJson !== 'object' || pkgJson === null) {
        return undefined;
      }
      const exportsField = getOwnProperty(pkgJson, 'exports');
      if (!exportsField.found) {
        return undefined;
      }

      let targetEntry: unknown;
      if (
        subpath === '.' &&
        (typeof exportsField.value === 'string' ||
          Array.isArray(exportsField.value))
      ) {
        targetEntry = exportsField.value;
      } else if (
        typeof exportsField.value === 'object' &&
        exportsField.value !== null
      ) {
        const directSubpath = getOwnProperty(exportsField.value, subpath);
        if (directSubpath.found) {
          targetEntry = directSubpath.value;
        } else if (
          subpath === '.' &&
          !Object.keys(exportsField.value).some((key) => key.startsWith('.'))
        ) {
          targetEntry = exportsField.value;
        }
      }

      const relTarget = resolveExportCondition(targetEntry);
      if (!relTarget) {
        return undefined;
      }
      const resolvedTarget = path.resolve(pkgDir, relTarget);
      const relativeToPkg = path.relative(pkgDir, resolvedTarget);
      if (
        relativeToPkg !== '' &&
        !relativeToPkg.startsWith('..') &&
        !path.isAbsolute(relativeToPkg) &&
        fs.existsSync(resolvedTarget) &&
        fs.statSync(resolvedTarget).isFile()
      ) {
        return resolvedTarget;
      }
      return undefined;
    }

    const parentDir = path.dirname(currentDir);
    if (parentDir === currentDir) {
      return undefined;
    }
    currentDir = parentDir;
  }
}

/** Options for {@link importDynamicModule}. */
export interface ImportDynamicModuleOptions {
  readonly baseDir: string;
  readonly importLocalFile?: (filePath: string) => Promise<unknown>;
}

/**
 * Dynamically imports a module specifier relative to `baseDir`, falling back
 * to `baseDir`'s `node_modules` (preferring ESM `exports` over CommonJS) for
 * bare packages.
 */
export async function importDynamicModule(
  moduleSpecifier: string,
  options: ImportDynamicModuleOptions,
): Promise<unknown> {
  const {
    baseDir,
    importLocalFile = (filePath: string) =>
      import(pathToFileURL(filePath).href),
  } = options;

  if (
    moduleSpecifier.startsWith('.') ||
    moduleSpecifier.startsWith('/') ||
    path.isAbsolute(moduleSpecifier)
  ) {
    const resolvedPath = path.isAbsolute(moduleSpecifier)
      ? moduleSpecifier
      : path.resolve(baseDir, moduleSpecifier);
    return importLocalFile(resolvedPath);
  }

  try {
    return await import(moduleSpecifier);
  } catch (error: unknown) {
    const code = getErrnoCode(error);
    if (
      /^(?:file|node|data):/i.test(moduleSpecifier) ||
      (code !== 'ERR_MODULE_NOT_FOUND' && code !== 'MODULE_NOT_FOUND')
    ) {
      throw error;
    }

    let resolvedPath = resolveEsmPackageFromBaseDir(moduleSpecifier, baseDir);
    if (resolvedPath === undefined) {
      const baseRequire = createRequire(
        path.join(path.resolve(baseDir), '__adk_module_resolve__.js'),
      );
      try {
        resolvedPath = baseRequire.resolve(moduleSpecifier);
      } catch {
        throw error;
      }
    }
    return importLocalFile(resolvedPath);
  }
}

function collectPluginCandidates(
  container: unknown,
  seen: Set<unknown>,
  candidates: unknown[],
): void {
  if (
    (typeof container !== 'object' && typeof container !== 'function') ||
    container === null
  ) {
    return;
  }
  for (const key of Object.keys(container)) {
    if (key === 'default') {
      continue;
    }
    const prop = getOwnProperty(container, key);
    if (prop.found && isPluginExport(prop.value) && !seen.has(prop.value)) {
      seen.add(prop.value);
      candidates.push(prop.value);
    }
  }
}

function registerPluginIfUnique(
  plugin: BasePlugin,
  registeredNames: Set<string>,
  loadedPlugins: BasePlugin[],
  log: Logger,
): void {
  if (registeredNames.has(plugin.name)) {
    log.warn(
      `Skipping extra plugin '${plugin.name}': a plugin with that name is already registered.`,
    );
    return;
  }
  registeredNames.add(plugin.name);
  loadedPlugins.push(plugin);
}

function resolveDefaultPluginExport(value: unknown): unknown | undefined {
  if (isPluginExport(value)) {
    return value;
  }
  const nestedDefault = getOwnProperty(value, 'default');
  if (nestedDefault.found && isPluginExport(nestedDefault.value)) {
    return nestedDefault.value;
  }
  return undefined;
}

/** Options for {@link resolveModuleExport}. */
export interface ResolveModuleExportOptions {
  readonly mod: unknown;
  readonly exportName: string;
  readonly specifier: string;
  readonly isPreferredDefault?: (value: unknown) => boolean;
}

/**
 * Resolves a named or default export from a dynamically imported module,
 * unwrapping CommonJS `default` interop containers when needed.
 */
export function resolveModuleExport({
  mod,
  exportName,
  specifier,
  isPreferredDefault,
}: ResolveModuleExportOptions): unknown {
  if (typeof mod !== 'object' || mod === null) {
    throw new Error(`Module '${specifier}' did not return an export object.`);
  }

  const direct = getOwnProperty(mod, exportName);
  if (direct.found) {
    if (exportName === 'default') {
      if (!isPreferredDefault || isPreferredDefault(direct.value)) {
        return direct.value;
      }
      const nestedDefault = getOwnProperty(direct.value, 'default');
      if (nestedDefault.found && isPreferredDefault(nestedDefault.value)) {
        return nestedDefault.value;
      }
    }
    return direct.value;
  }

  if (exportName !== 'default') {
    const defaultExport = getOwnProperty(mod, 'default');
    if (defaultExport.found) {
      const cjsNamed = getOwnProperty(defaultExport.value, exportName);
      if (cjsNamed.found) {
        return cjsNamed.value;
      }
    }
  }

  throw new Error(
    `Export '${exportName}' was not found in module '${specifier}'.`,
  );
}

function resolvePluginExport(
  mod: unknown,
  exportName: string | undefined,
  specifier: string,
): unknown {
  if (typeof mod !== 'object' || mod === null) {
    throw new Error(`Module '${specifier}' did not return an export object.`);
  }

  if (exportName !== undefined) {
    return resolveModuleExport({
      mod,
      exportName,
      specifier,
      isPreferredDefault: isPluginExport,
    });
  }

  const defaultExport = getOwnProperty(mod, 'default');
  if (defaultExport.found) {
    const resolvedDefault = resolveDefaultPluginExport(defaultExport.value);
    if (resolvedDefault !== undefined) {
      return resolvedDefault;
    }
  }

  const candidates: unknown[] = [];
  const seen = new Set<unknown>();
  collectPluginCandidates(mod, seen, candidates);
  if (candidates.length === 0 && defaultExport.found) {
    collectPluginCandidates(defaultExport.value, seen, candidates);
  }

  if (candidates.length === 1) {
    return candidates[0];
  }
  if (candidates.length > 1) {
    throw new Error(
      `Module '${specifier}' exports multiple BasePlugin values; specify one using '<module>#<exportName>'.`,
    );
  }

  throw new Error(
    `No BasePlugin class or instance found in module '${specifier}'.`,
  );
}

function instantiatePlugin(
  ctor: PluginConstructor,
  specifier: string,
): BasePlugin {
  const attempts: ReadonlyArray<readonly unknown[]> = [
    [],
    [specifier],
    [{name: specifier}],
  ];

  let lastError: unknown;
  for (const args of attempts) {
    try {
      const instance = new ctor(...args);
      if (isValidPluginInstance(instance)) {
        return instance;
      }
    } catch (e: unknown) {
      lastError = e;
    }
  }

  if (lastError !== undefined) {
    throw new Error(
      `Failed to instantiate plugin '${specifier}': ${getErrorMessage(lastError)}`,
      {cause: lastError},
    );
  }

  throw new Error(
    `Plugin '${specifier}' did not produce a BasePlugin instance with a non-empty name.`,
  );
}

/**
 * Loads extra plugins from pre-instantiated {@link BasePlugin} objects or
 * dynamic module specifiers (`<moduleSpecifier>#<exportName>` or bare
 * `<moduleSpecifier>`).
 *
 * Relative and absolute filesystem paths resolve against `options.baseDir` (or
 * `process.cwd()` when unset); bare package specifiers fall back to
 * `node_modules` resolution from `options.baseDir` (preferring ESM `exports`
 * entries over CommonJS) when not resolvable from `@google/adk-devtools`.
 * Specifiers split on the last `#`, so filesystem paths containing `#` require
 * an explicit `#<exportName>` suffix.
 * Class exports are instantiated by trying `new Plugin()` first so optional
 * constructor defaults apply, falling back to `new Plugin(specifier)` and then
 * `new Plugin({name: specifier})` if an earlier attempt throws or does not
 * yield a `BasePlugin` with a non-empty `name`. Load failures and duplicate
 * plugin names are logged and skipped so remaining plugins and the server keep
 * running.
 *
 * @param extraPlugins Pre-instantiated plugins or module specifiers to load.
 * @param options Optional base directory, logger, and existing plugin names.
 * @returns Loaded {@link BasePlugin} instances in input order, deduplicated by
 *     plugin name.
 */
export async function loadExtraPlugins(
  extraPlugins: ReadonlyArray<string | BasePlugin>,
  options: LoadExtraPluginsOptions = {},
): Promise<BasePlugin[]> {
  const baseDir = options.baseDir ?? process.cwd();
  const log = options.logger ?? defaultLogger;
  const registeredNames = new Set<string>(options.existingPluginNames ?? []);
  const loadedPlugins: BasePlugin[] = [];

  for (const entry of extraPlugins) {
    if (isValidPluginInstance(entry)) {
      registerPluginIfUnique(entry, registeredNames, loadedPlugins, log);
      continue;
    }

    if (typeof entry !== 'string') {
      log.error(
        'Failed to load extra plugin: expected a BasePlugin instance with a non-empty name or a module specifier.',
      );
      continue;
    }

    const specifier = entry.trim();
    if (specifier.length === 0) {
      continue;
    }

    try {
      const {moduleSpecifier, exportName} = parseExportSpecifier(
        specifier,
        'plugin',
      );
      const mod = await importDynamicModule(moduleSpecifier, {baseDir});
      const candidate = resolvePluginExport(mod, exportName, specifier);

      if (isValidPluginInstance(candidate)) {
        registerPluginIfUnique(candidate, registeredNames, loadedPlugins, log);
      } else if (isPluginConstructor(candidate)) {
        registerPluginIfUnique(
          instantiatePlugin(candidate, specifier),
          registeredNames,
          loadedPlugins,
          log,
        );
      } else {
        throw new Error(
          `Resolved export from '${specifier}' is not a BasePlugin class or instance.`,
        );
      }
    } catch (e: unknown) {
      log.error(`Failed to load plugin '${specifier}': ${getErrorMessage(e)}`);
    }
  }

  return loadedPlugins;
}
