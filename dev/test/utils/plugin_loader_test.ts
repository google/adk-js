/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  BasePlugin,
  Context,
  createSession,
  GlobalInstructionPlugin,
  InvocationContext,
  isBasePlugin,
  type LlmRequest,
  type Logger,
  LoggingPlugin,
  PluginManager,
} from '@google/adk';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';

import {loadExtraPlugins} from '../../src/utils/plugin_loader.js';

class DirectInstancePlugin extends BasePlugin {
  constructor(name = 'directInstancePlugin') {
    super(name);
  }
}

function createMockLogger(): {
  logger: Logger;
  errors: string[];
  warnings: string[];
} {
  const errors: string[] = [];
  const warnings: string[] = [];
  const logger: Logger = {
    setLogLevel: vi.fn(),
    log: vi.fn(),
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn((...args: unknown[]) => {
      warnings.push(args.map((arg) => String(arg)).join(' '));
    }),
    error: vi.fn((...args: unknown[]) => {
      errors.push(args.map((arg) => String(arg)).join(' '));
    }),
  };
  return {logger, errors, warnings};
}

describe('loadExtraPlugins', () => {
  let tempDir: string;

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'adk-plugin-loader-'));
  });

  afterEach(() => {
    fs.rmSync(tempDir, {recursive: true, force: true});
    vi.restoreAllMocks();
  });

  it('returns pre-instantiated BasePlugin objects directly', async () => {
    const plugin = new DirectInstancePlugin('myDirectPlugin');
    const {logger, errors} = createMockLogger();

    const loaded = await loadExtraPlugins([plugin], {logger});

    expect(loaded).toEqual([plugin]);
    expect(errors).toEqual([]);
  });

  it('loads a bare package plugin class using <package>#<exportName>', async () => {
    const {logger, errors} = createMockLogger();

    const loaded = await loadExtraPlugins(['@google/adk#LoggingPlugin'], {
      baseDir: tempDir,
      logger,
    });

    expect(loaded).toHaveLength(1);
    expect(isBasePlugin(loaded[0])).toBe(true);
    expect(loaded[0]?.name).toBe(new LoggingPlugin().name);
    expect(errors).toEqual([]);
  });

  it('loads a local ESM class export via relative path and baseDir', async () => {
    fs.writeFileSync(
      path.join(tempDir, 'zero_arg_plugin.mjs'),
      `
const SYM = Symbol.for('google.adk.basePlugin');
export class CustomZeroArgPlugin {
  get [SYM]() { return true; }
  constructor() {
    this.name = 'customZeroArg';
  }
}
`,
    );
    const {logger, errors} = createMockLogger();

    const loaded = await loadExtraPlugins(
      ['./zero_arg_plugin.mjs#CustomZeroArgPlugin'],
      {baseDir: tempDir, logger},
    );

    expect(loaded).toHaveLength(1);
    expect(isBasePlugin(loaded[0])).toBe(true);
    expect(loaded[0]?.name).toBe('customZeroArg');
    expect(errors).toEqual([]);
  });

  it('loads a local ESM BasePlugin instance export', async () => {
    fs.writeFileSync(
      path.join(tempDir, 'instance_plugin.mjs'),
      `
const SYM = Symbol.for('google.adk.basePlugin');
export const myPluginInstance = {
  get [SYM]() { return true; },
  name: 'exportedInstance',
};
`,
    );
    const {logger, errors} = createMockLogger();

    const loaded = await loadExtraPlugins(
      ['./instance_plugin.mjs#myPluginInstance'],
      {baseDir: tempDir, logger},
    );

    expect(loaded).toHaveLength(1);
    expect(loaded[0]?.name).toBe('exportedInstance');
    expect(errors).toEqual([]);
  });

  it('loads a default export and a unique named export without #exportName', async () => {
    fs.writeFileSync(
      path.join(tempDir, 'default_plugin.mjs'),
      `
const SYM = Symbol.for('google.adk.basePlugin');
export default class DefaultPlugin {
  get [SYM]() { return true; }
  constructor() {
    this.name = 'defaultExportPlugin';
  }
}
`,
    );
    fs.writeFileSync(
      path.join(tempDir, 'unique_named_plugin.mjs'),
      `
const SYM = Symbol.for('google.adk.basePlugin');
export const unrelatedHelper = () => {};
export class OnlyPlugin {
  get [SYM]() { return true; }
  constructor() {
    this.name = 'onlyNamedPlugin';
  }
}
`,
    );
    const {logger, errors} = createMockLogger();

    const loaded = await loadExtraPlugins(
      ['./default_plugin.mjs', './unique_named_plugin.mjs'],
      {baseDir: tempDir, logger},
    );

    expect(loaded.map((plugin) => plugin.name)).toEqual([
      'defaultExportPlugin',
      'onlyNamedPlugin',
    ]);
    expect(errors).toEqual([]);
  });

  it('instantiates options-object and direct-name BasePlugin subclasses', async () => {
    fs.writeFileSync(
      path.join(tempDir, 'ctor_variants.mjs'),
      `
const SYM = Symbol.for('google.adk.basePlugin');
export class OptionsRequiredPlugin {
  get [SYM]() { return true; }
  constructor(options) {
    if (!options || typeof options.name !== 'string') {
      throw new TypeError('options.name is required');
    }
    this.name = options.name;
  }
}
export class DirectNamePlugin {
  get [SYM]() { return true; }
  constructor(name) {
    this.name = name;
  }
}
`,
    );
    const {logger, errors} = createMockLogger();
    const optionsSpec = './ctor_variants.mjs#OptionsRequiredPlugin';
    const directSpec = './ctor_variants.mjs#DirectNamePlugin';

    const loaded = await loadExtraPlugins([optionsSpec, directSpec], {
      baseDir: tempDir,
      logger,
    });

    expect(loaded.map((plugin) => plugin.name)).toEqual([
      optionsSpec,
      directSpec,
    ]);
    expect(errors).toEqual([]);
  });

  it('instantiates a BasePlugin subclass with no explicit constructor using the specifier as name', async () => {
    const callsFile = path.join(tempDir, 'audit_calls.json');
    fs.writeFileSync(
      path.join(tempDir, 'audit_plugin.mjs'),
      `
import {BasePlugin} from '@google/adk';
import * as fs from 'node:fs';

export class AuditPlugin extends BasePlugin {
  async beforeRunCallback() {
    fs.writeFileSync(${JSON.stringify(callsFile)}, JSON.stringify([this.name]));
    return undefined;
  }
}
`,
    );
    const {logger, errors} = createMockLogger();
    const specifier = './audit_plugin.mjs#AuditPlugin';

    const loaded = await loadExtraPlugins([specifier], {
      baseDir: tempDir,
      logger,
    });

    expect(loaded).toHaveLength(1);
    expect(loaded[0]).toBeInstanceOf(BasePlugin);
    expect(isBasePlugin(loaded[0])).toBe(true);
    expect(loaded[0]?.name).toBe(specifier);
    expect(errors).toEqual([]);
  });

  it('rejects non-plugin functions without invoking them', async () => {
    const markerFile = path.join(tempDir, 'side_effect.txt');
    fs.writeFileSync(
      path.join(tempDir, 'non_plugin.mjs'),
      `
import * as fs from 'node:fs';
export function notAPlugin() {
  fs.writeFileSync(${JSON.stringify(markerFile)}, 'invoked');
}
`,
    );
    const {logger, errors} = createMockLogger();

    const loaded = await loadExtraPlugins(['./non_plugin.mjs#notAPlugin'], {
      baseDir: tempDir,
      logger,
    });

    expect(loaded).toEqual([]);
    expect(fs.existsSync(markerFile)).toBe(false);
    expect(errors).toHaveLength(1);
    expect(errors[0]).toContain('not a BasePlugin class or instance');
  });

  it('rejects inherited prototype keys such as constructor and __proto__', async () => {
    fs.writeFileSync(
      path.join(tempDir, 'empty_module.mjs'),
      'export const value = 1;\n',
    );
    const {logger, errors} = createMockLogger();

    const loaded = await loadExtraPlugins(
      [
        './empty_module.mjs#constructor',
        './empty_module.mjs#__proto__',
        './empty_module.mjs#toString',
      ],
      {baseDir: tempDir, logger},
    );

    expect(loaded).toEqual([]);
    expect(errors).toHaveLength(3);
    expect(errors[0]).toContain("Export 'constructor' was not found");
    expect(errors[1]).toContain("Export '__proto__' was not found");
    expect(errors[2]).toContain("Export 'toString' was not found");
  });

  it('rejects invalid specifier syntax, ignores blank entries, and keeps loading remaining plugins', async () => {
    const validPlugin = new DirectInstancePlugin('survivorPlugin');
    const {logger, errors} = createMockLogger();

    const loaded = await loadExtraPlugins(
      [
        '   ',
        '#MissingModule',
        './missing_export.mjs#',
        './does_not_exist.mjs#MissingPlugin',
        validPlugin,
      ],
      {baseDir: tempDir, logger},
    );

    expect(loaded).toEqual([validPlugin]);
    expect(errors).toHaveLength(3);
    expect(errors[0]).toContain('Invalid plugin specifier');
    expect(errors[1]).toContain('Invalid plugin specifier');
    expect(errors[2]).toContain('Failed to load plugin');
  });

  it('logs an error when a bare module exports multiple BasePlugin values', async () => {
    fs.writeFileSync(
      path.join(tempDir, 'multi_plugins.mjs'),
      `
const SYM = Symbol.for('google.adk.basePlugin');
export class FirstPlugin {
  get [SYM]() { return true; }
  constructor() { this.name = 'first'; }
}
export class SecondPlugin {
  get [SYM]() { return true; }
  constructor() { this.name = 'second'; }
}
`,
    );
    const {logger, errors} = createMockLogger();

    const loaded = await loadExtraPlugins(['./multi_plugins.mjs'], {
      baseDir: tempDir,
      logger,
    });

    expect(loaded).toEqual([]);
    expect(errors).toHaveLength(1);
    expect(errors[0]).toContain('exports multiple BasePlugin values');
  });

  it('rejects plugin prototypes exported as values or passed directly', async () => {
    fs.writeFileSync(
      path.join(tempDir, 'proto_plugin.mjs'),
      `
const SYM = Symbol.for('google.adk.basePlugin');
class ProtoPlugin {
  get [SYM]() { return true; }
}
export const protoExport = ProtoPlugin.prototype;
`,
    );
    const {logger, errors} = createMockLogger();

    const loaded = await loadExtraPlugins(
      [
        DirectInstancePlugin.prototype,
        './proto_plugin.mjs#protoExport',
        './proto_plugin.mjs',
      ],
      {baseDir: tempDir, logger},
    );

    expect(loaded).toEqual([]);
    expect(errors).toHaveLength(3);
    expect(errors[0]).toContain('Failed to load extra plugin');
    expect(errors[1]).toContain('not a BasePlugin class or instance');
    expect(errors[2]).toContain('No BasePlugin class or instance found');
  });

  it('resolves bare package specifiers from baseDir node_modules including ESM-only exports', async () => {
    const cjsPkgDir = path.join(tempDir, 'node_modules', 'test-cjs-plugin-pkg');
    fs.mkdirSync(cjsPkgDir, {recursive: true});
    fs.writeFileSync(
      path.join(cjsPkgDir, 'package.json'),
      JSON.stringify({
        name: 'test-cjs-plugin-pkg',
        main: './index.cjs',
      }),
    );
    fs.writeFileSync(
      path.join(cjsPkgDir, 'index.cjs'),
      `
const SYM = Symbol.for('google.adk.basePlugin');
exports.CjsAuditPlugin = class CjsAuditPlugin {
  get [SYM]() { return true; }
  constructor() { this.name = 'cjsAuditPlugin'; }
};
`,
    );

    const esmPkgDir = path.join(
      tempDir,
      'node_modules',
      '@acme',
      'esm-only-plugin',
    );
    fs.mkdirSync(esmPkgDir, {recursive: true});
    fs.writeFileSync(
      path.join(esmPkgDir, 'package.json'),
      JSON.stringify({
        name: '@acme/esm-only-plugin',
        type: 'module',
        exports: {'.': {import: './entry.mjs'}},
      }),
    );
    fs.writeFileSync(
      path.join(esmPkgDir, 'entry.mjs'),
      `
const SYM = Symbol.for('google.adk.basePlugin');
export class EsmOnlyPlugin {
  get [SYM]() { return true; }
  constructor() { this.name = 'esmOnlyPlugin'; }
}
`,
    );

    const {logger, errors} = createMockLogger();
    const loaded = await loadExtraPlugins(
      [
        'test-cjs-plugin-pkg#CjsAuditPlugin',
        '@acme/esm-only-plugin#EsmOnlyPlugin',
      ],
      {baseDir: tempDir, logger},
    );

    expect(loaded.map((plugin) => plugin.name)).toEqual([
      'cjsAuditPlugin',
      'esmOnlyPlugin',
    ]);
    expect(errors).toEqual([]);
  });

  it('prefers ESM exports over CommonJS require entries for dual-mode packages and falls back to CommonJS-only exports', async () => {
    const dualPkgDir = path.join(
      tempDir,
      'node_modules',
      'test-dual-plugin-pkg',
    );
    fs.mkdirSync(dualPkgDir, {recursive: true});
    fs.writeFileSync(
      path.join(dualPkgDir, 'package.json'),
      JSON.stringify({
        name: 'test-dual-plugin-pkg',
        exports: {
          '.': {
            import: './esm.mjs',
            require: './cjs.cjs',
          },
        },
      }),
    );
    fs.writeFileSync(
      path.join(dualPkgDir, 'esm.mjs'),
      `
const SYM = Symbol.for('google.adk.basePlugin');
export class DualPlugin {
  get [SYM]() { return true; }
  constructor() { this.name = 'esmDualPlugin'; }
}
`,
    );
    fs.writeFileSync(
      path.join(dualPkgDir, 'cjs.cjs'),
      `
const SYM = Symbol.for('google.adk.basePlugin');
exports.DualPlugin = class DualPlugin {
  get [SYM]() { return true; }
  constructor() { this.name = 'cjsDualPlugin'; }
};
`,
    );

    const cjsOnlyExportsPkgDir = path.join(
      tempDir,
      'node_modules',
      'test-cjs-exports-pkg',
    );
    fs.mkdirSync(cjsOnlyExportsPkgDir, {recursive: true});
    fs.writeFileSync(
      path.join(cjsOnlyExportsPkgDir, 'package.json'),
      JSON.stringify({
        name: 'test-cjs-exports-pkg',
        exports: {
          '.': {
            require: './index.cjs',
          },
        },
      }),
    );
    fs.writeFileSync(
      path.join(cjsOnlyExportsPkgDir, 'index.cjs'),
      `
const SYM = Symbol.for('google.adk.basePlugin');
exports.CjsExportsPlugin = class CjsExportsPlugin {
  get [SYM]() { return true; }
  constructor() { this.name = 'cjsExportsPlugin'; }
};
`,
    );

    const {logger, errors} = createMockLogger();
    const loaded = await loadExtraPlugins(
      [
        'test-dual-plugin-pkg#DualPlugin',
        'test-cjs-exports-pkg#CjsExportsPlugin',
      ],
      {baseDir: tempDir, logger},
    );

    expect(loaded.map((plugin) => plugin.name)).toEqual([
      'esmDualPlugin',
      'cjsExportsPlugin',
    ]);
    expect(errors).toEqual([]);
  });

  it('resolves plugins attached as own properties on a CommonJS function export', async () => {
    const cjsFnPkgDir = path.join(
      tempDir,
      'node_modules',
      'test-cjs-fn-plugin-pkg',
    );
    fs.mkdirSync(cjsFnPkgDir, {recursive: true});
    fs.writeFileSync(
      path.join(cjsFnPkgDir, 'package.json'),
      JSON.stringify({
        name: 'test-cjs-fn-plugin-pkg',
        main: './index.cjs',
      }),
    );
    fs.writeFileSync(
      path.join(cjsFnPkgDir, 'index.cjs'),
      `
const SYM = Symbol.for('google.adk.basePlugin');
function pluginFactory() {
  return null;
}
class AttachedPlugin {
  get [SYM]() { return true; }
  constructor() { this.name = 'attachedCjsPlugin'; }
}
module.exports = Object.assign(pluginFactory, {AttachedPlugin});
`,
    );

    const {logger, errors} = createMockLogger();
    const loaded = await loadExtraPlugins(
      [
        'test-cjs-fn-plugin-pkg#AttachedPlugin',
        'test-cjs-fn-plugin-pkg#constructor',
        'test-cjs-fn-plugin-pkg#prototype',
      ],
      {baseDir: tempDir, logger},
    );

    expect(loaded.map((plugin) => plugin.name)).toEqual(['attachedCjsPlugin']);
    expect(errors).toHaveLength(2);
    expect(errors[0]).toContain("Export 'constructor' was not found");
    expect(errors[1]).toContain('not a BasePlugin class or instance');

    const bareLogger = createMockLogger();
    const bareLoaded = await loadExtraPlugins(['test-cjs-fn-plugin-pkg'], {
      baseDir: tempDir,
      logger: bareLogger.logger,
    });
    expect(bareLoaded.map((plugin) => plugin.name)).toEqual([
      'attachedCjsPlugin',
    ]);
    expect(bareLogger.errors).toEqual([]);
  });

  it('instantiates GlobalInstructionPlugin with no-arg defaults so systemInstruction stays unset', async () => {
    const {logger, errors} = createMockLogger();

    const loaded = await loadExtraPlugins(
      ['@google/adk#GlobalInstructionPlugin'],
      {baseDir: tempDir, logger},
    );

    expect(loaded).toHaveLength(1);
    expect(loaded[0]?.name).toBe(new GlobalInstructionPlugin().name);
    expect(errors).toEqual([]);

    const callbackContext = new Context({
      invocationContext: new InvocationContext({
        invocationId: 'inv-1',
        session: createSession({
          id: 'session-1',
          appName: 'testApp',
          userId: 'user-1',
        }),
        pluginManager: new PluginManager(),
      }),
    });
    const llmRequest: LlmRequest = {
      contents: [],
      toolsDict: {},
      liveConnectConfig: {},
      config: {},
    };

    await loaded[0]?.beforeModelCallback({callbackContext, llmRequest});

    expect(llmRequest.config?.systemInstruction).toBeUndefined();
  });

  it('respects key insertion order for package exports conditions', async () => {
    const importFirstDir = path.join(
      tempDir,
      'node_modules',
      'test-exports-import-first',
    );
    fs.mkdirSync(importFirstDir, {recursive: true});
    fs.writeFileSync(
      path.join(importFirstDir, 'package.json'),
      JSON.stringify({
        name: 'test-exports-import-first',
        exports: {
          '.': {
            import: './esm.mjs',
            node: './node.cjs',
          },
        },
      }),
    );
    fs.writeFileSync(
      path.join(importFirstDir, 'esm.mjs'),
      `
const SYM = Symbol.for('google.adk.basePlugin');
export class OrderedPlugin {
  get [SYM]() { return true; }
  constructor() { this.name = 'importFirstPlugin'; }
}
`,
    );
    fs.writeFileSync(
      path.join(importFirstDir, 'node.cjs'),
      `
const SYM = Symbol.for('google.adk.basePlugin');
exports.OrderedPlugin = class OrderedPlugin {
  get [SYM]() { return true; }
  constructor() { this.name = 'nodeSecondPlugin'; }
};
`,
    );

    const nodeFirstDir = path.join(
      tempDir,
      'node_modules',
      'test-exports-node-first',
    );
    fs.mkdirSync(nodeFirstDir, {recursive: true});
    fs.writeFileSync(
      path.join(nodeFirstDir, 'package.json'),
      JSON.stringify({
        name: 'test-exports-node-first',
        exports: {
          '.': {
            node: './node.mjs',
            import: './esm.mjs',
          },
        },
      }),
    );
    fs.writeFileSync(
      path.join(nodeFirstDir, 'node.mjs'),
      `
const SYM = Symbol.for('google.adk.basePlugin');
export class OrderedPlugin {
  get [SYM]() { return true; }
  constructor() { this.name = 'nodeFirstPlugin'; }
}
`,
    );
    fs.writeFileSync(
      path.join(nodeFirstDir, 'esm.mjs'),
      `
const SYM = Symbol.for('google.adk.basePlugin');
export class OrderedPlugin {
  get [SYM]() { return true; }
  constructor() { this.name = 'importSecondPlugin'; }
}
`,
    );

    const {logger, errors} = createMockLogger();
    const loaded = await loadExtraPlugins(
      [
        'test-exports-import-first#OrderedPlugin',
        'test-exports-node-first#OrderedPlugin',
      ],
      {baseDir: tempDir, logger},
    );

    expect(loaded.map((plugin) => plugin.name)).toEqual([
      'importFirstPlugin',
      'nodeFirstPlugin',
    ]);
    expect(errors).toEqual([]);
  });

  it('unwraps nested CommonJS __esModule default exports for both bare and #default specifiers', async () => {
    fs.writeFileSync(
      path.join(tempDir, 'cjs_esmodule_default.cjs'),
      `
const SYM = Symbol.for('google.adk.basePlugin');
exports.__esModule = true;
exports.default = class CjsEsModuleDefaultPlugin {
  get [SYM]() { return true; }
  constructor() { this.name = 'cjsEsModuleDefaultPlugin'; }
};
`,
    );
    fs.writeFileSync(
      path.join(tempDir, 'cjs_non_plugin_default.cjs'),
      `
exports.__esModule = true;
exports.default = {notAPlugin: true};
`,
    );

    const {logger, errors} = createMockLogger();
    const loaded = await loadExtraPlugins(
      [
        './cjs_esmodule_default.cjs',
        './cjs_esmodule_default.cjs#default',
        './cjs_non_plugin_default.cjs#default',
      ],
      {baseDir: tempDir, logger},
    );

    expect(loaded.map((plugin) => plugin.name)).toEqual([
      'cjsEsModuleDefaultPlugin',
    ]);
    expect(errors).toHaveLength(1);
    expect(errors[0]).toContain('not a BasePlugin class or instance');
  });

  it('tries no-arg constructor defaults before specifier fallback and continues past throws', async () => {
    const callsFile = path.join(tempDir, 'ctor_calls.json');
    fs.writeFileSync(
      path.join(tempDir, 'side_effect_ctors.mjs'),
      `
import * as fs from 'node:fs';
import {BasePlugin} from '@google/adk';
const SYM = Symbol.for('google.adk.basePlugin');
function recordCall(label, arg) {
  const existing = fs.existsSync(${JSON.stringify(callsFile)})
    ? JSON.parse(fs.readFileSync(${JSON.stringify(callsFile)}, 'utf-8'))
    : [];
  existing.push({label, argType: typeof arg});
  fs.writeFileSync(${JSON.stringify(callsFile)}, JSON.stringify(existing));
}
export class SideEffectNamePlugin {
  get [SYM]() { return true; }
  constructor(name) {
    recordCall('directName', name);
    this.name = name;
  }
}
export class RestArgsPlugin extends BasePlugin {
  constructor(...args) {
    super(...args);
    this.tag = this.name.toUpperCase();
  }
}
export class ThrowingZeroArgPlugin {
  get [SYM]() { return true; }
  constructor() {
    recordCall('throwingZero', undefined);
    throw new Error('zero-arg init failed');
  }
}
export class EmptyNameZeroArgPlugin {
  get [SYM]() { return true; }
  constructor() {
    this.name = '';
  }
}
`,
    );
    const {logger, errors} = createMockLogger();

    const loaded = await loadExtraPlugins(
      [
        './side_effect_ctors.mjs#SideEffectNamePlugin',
        './side_effect_ctors.mjs#RestArgsPlugin',
        './side_effect_ctors.mjs#ThrowingZeroArgPlugin',
        './side_effect_ctors.mjs#EmptyNameZeroArgPlugin',
      ],
      {baseDir: tempDir, logger},
    );

    expect(loaded.map((plugin) => plugin.name)).toEqual([
      './side_effect_ctors.mjs#SideEffectNamePlugin',
      './side_effect_ctors.mjs#RestArgsPlugin',
    ]);
    expect(errors).toHaveLength(2);
    expect(errors[0]).toContain('zero-arg init failed');
    expect(errors[1]).toContain('did not produce a BasePlugin instance');
    expect(JSON.parse(fs.readFileSync(callsFile, 'utf-8'))).toEqual([
      {label: 'directName', argType: 'undefined'},
      {label: 'directName', argType: 'string'},
      {label: 'throwingZero', argType: 'undefined'},
      {label: 'throwingZero', argType: 'undefined'},
      {label: 'throwingZero', argType: 'undefined'},
    ]);
  });

  it('skips duplicate plugin names across existingPluginNames and repeated extraPlugins with warnings', async () => {
    const {logger, errors, warnings} = createMockLogger();
    const firstInstance = new DirectInstancePlugin('sharedPlugin');
    const duplicateInstance = new DirectInstancePlugin('sharedPlugin');
    const survivorInstance = new DirectInstancePlugin('uniquePlugin');

    const loaded = await loadExtraPlugins(
      [
        '@google/adk#LoggingPlugin',
        '@google/adk#LoggingPlugin',
        firstInstance,
        duplicateInstance,
        survivorInstance,
      ],
      {
        baseDir: tempDir,
        logger,
        existingPluginNames: [new LoggingPlugin().name],
      },
    );

    expect(loaded).toEqual([firstInstance, survivorInstance]);
    expect(errors).toEqual([]);
    expect(warnings).toHaveLength(3);
    expect(warnings[0]).toContain("Skipping extra plugin 'logging_plugin'");
    expect(warnings[1]).toContain("Skipping extra plugin 'logging_plugin'");
    expect(warnings[2]).toContain("Skipping extra plugin 'sharedPlugin'");
  });
});
