/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */
import esbuild from 'esbuild';
import {watch, WatchListener} from 'node:fs';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import {pathToFileURL} from 'node:url';
import * as vm from 'node:vm';
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  Mock,
  vi,
} from 'vitest';

import {App, isApp} from '@google/adk';
import {
  AgentFile,
  AgentLoader,
  externalizeOptionalDependenciesPlugin,
  replaceDirnamePlugin,
} from '../../src/utils/agent_loader.js';
import * as fileUtils from '../../src/utils/file_utils.js';
import {AdkLogger} from '../../src/utils/logger.js';

vi.mock('../../src/utils/file_utils.js', () => ({
  createTempDir: vi.fn(),
  isFile: vi.fn(),
  isFileExists: vi.fn(),
  isFolderExists: vi.fn(),
  removeFolder: vi.fn(),
  tryToFindFileRecursively: vi.fn(),
}));

vi.mock('node:fs', async (importOriginal) => ({
  ...(await importOriginal<typeof import('node:fs')>()),
  watch: vi.fn(() => ({on: vi.fn(), close: vi.fn()})),
}));

vi.mock('esbuild', async (importOriginal) => {
  const actual = await importOriginal<typeof import('esbuild')>();
  return {
    ...actual,
    default: {
      ...(actual as unknown as {default: {build: Mock}}).default,
      build: vi.fn(),
    },
  };
});

/**
 * Compiled fixture paths already produced during this file's run.
 *
 * Two tests that compile to the same path do not get two modules: the module
 * runner hands the second `import()` the module the first test already
 * evaluated. `AgentFile`'s `?t=` cache-buster is a real-Node-ESM device and
 * does not apply here, and deleting the file in `afterEach` does not evict the
 * module either. The second test then asserts against the first test's agent -
 * a baffling failure when they expect different agents, and a silent false
 * green when they expect the same one.
 *
 * File-scoped deliberately: it mirrors a module registry that lives for the
 * whole file, so it must NOT be cleared in `beforeEach`/`afterEach`.
 */
const claimedCompiledFixtures = new Set<string>();

function claimCompiledFixture(outfile: string): void {
  if (claimedCompiledFixtures.has(outfile)) {
    throw new Error(
      `Compiled fixture '${path.basename(outfile)}' was already produced by ` +
        `another test in this file. Reusing it makes this test import the ` +
        `earlier test's module instead of its own, so it passes or fails for ` +
        `the wrong reason - give this test's agent file a unique name.`,
    );
  }
  claimedCompiledFixtures.add(outfile);
}

/** Mocks `esbuild.build` to emit `compiledContent` at the requested outfile. */
function mockCompiledOutput(compiledContent: string): void {
  (esbuild.build as Mock).mockImplementation(
    async (options: {outfile: string}) => {
      claimCompiledFixture(options.outfile);
      await fs.writeFile(options.outfile, compiledContent);
    },
  );
}

const agent1JsContent = `
import {BaseAgent} from '@google/adk';

class FakeAgent1 extends BaseAgent {
  constructor(name) {
    super({ name });
  }
}
exports.rootAgent = new FakeAgent1('agent1');`;

const workflowRootJsContent = `
import {node, Workflow} from '@google/adk';

exports.rootAgent = new Workflow({
  name: 'graph_root',
  edges: [['START', node(() => 'done', {name: 'step'})]],
});`;

const agent2TsContent = `
import {BaseAgent} from '@google/adk';

class FakeAgent2 extends BaseAgent {
  constructor(public name: string) {
    super({ name });
  }
}
export const rootAgent = new FakeAgent2('agent2');`;

const agent2CjsContentMocked = `
"use strict";
const {BaseAgent} = require('@google/adk');

class FakeAgent2 extends BaseAgent {
    constructor(name) {
      super({ name });
    }
}
exports.rootAgent = new FakeAgent2('agent2');
`;

const agent3JsContent = `
const {BaseAgent} = require('@google/adk');

class FakeAgent3 extends BaseAgent {
  constructor(name) {
    super({ name });
  }
}
exports.rootAgent = new FakeAgent3('agent3');`;

/** Source of a CommonJS agent file whose root agent has the given name. */
function namedAgentJsContent(agentName: string): string {
  return `
const {BaseAgent} = require('@google/adk');

class NamedFakeAgent extends BaseAgent {
  constructor(name) {
    super({ name });
  }
}
exports.rootAgent = new NamedFakeAgent('${agentName}');`;
}

const agentDefaultExportContent = `;
import {BaseAgent} from '@google/adk';

class FakeAgentDefault extends BaseAgent {
  constructor(name) {
    super({name});
  }
}

export default new FakeAgentDefault('agentDefault');
`;

const agentMultipleExportsContent = `;
import {BaseAgent} from '@google/adk';

class FakeAgent extends BaseAgent {
  constructor(name) {
    super({name});
  }
}

export const agent1 = new FakeAgent('agent1');
export const agent2 = new FakeAgent('agent2');
`;

const appJsContent = `
const {App, BaseAgent} = require('@google/adk');

class FakeAgentForApp extends BaseAgent {
  constructor(name) {
    super({ name });
  }
}
const agent = new FakeAgentForApp('agent_for_app');
exports.app = new App({ name: 'test_app', rootAgent: agent });
`;

const appDefaultExportContent = `
import {App, BaseAgent} from '@google/adk';

class FakeAgentForApp extends BaseAgent {
  constructor(name) {
    super({ name });
  }
}
const agent = new FakeAgentForApp('agent_for_app_default');
export default new App({ name: 'test_app_default', rootAgent: agent });
`;

const appMultipleExportsContent = `
import {App, BaseAgent} from '@google/adk';

class FakeAgentForApp extends BaseAgent {
  constructor(name) {
    super({name});
  }
}

export const firstApp = new App({
  name: 'test_app_multi_1',
  rootAgent: new FakeAgentForApp('agent_for_app_1'),
});
export const secondApp = new App({
  name: 'test_app_multi_2',
  rootAgent: new FakeAgentForApp('agent_for_app_2'),
});
`;

describe('AgentLoader', () => {
  let tempAgentsDir: string;
  let tempLoaderDir: string;
  let setSourceMapsEnabledSpy: Mock;

  const compiledPath = (fileName: string) => path.join(tempLoaderDir, fileName);

  beforeAll(async () => {
    tempAgentsDir = await fs.mkdtemp(
      path.join(os.tmpdir(), 'agent-loader-test'),
    );
    tempLoaderDir = await fs.mkdtemp(
      path.join(os.tmpdir(), 'agent-loader-output-test'),
    );
    await initNpmProject();
  }, 60000);

  afterAll(async () => {
    await fs.rm(tempAgentsDir, {recursive: true, force: true});
    await fs.rm(tempLoaderDir, {recursive: true, force: true});
  });

  beforeEach(async () => {
    setSourceMapsEnabledSpy = vi
      .spyOn(process, 'setSourceMapsEnabled')
      .mockImplementation(() => {}) as unknown as Mock;
    (fileUtils.createTempDir as Mock).mockImplementation(async () => {
      await fs.mkdir(tempLoaderDir, {recursive: true});
      return tempLoaderDir;
    });
    (fileUtils.isFile as Mock).mockImplementation(async (filePath) => {
      try {
        const stat = await fs.stat(filePath as string);
        return stat.isFile();
      } catch {
        return false;
      }
    });
    (fileUtils.isFileExists as Mock).mockImplementation(() => true);
    (fileUtils.isFolderExists as Mock).mockImplementation(
      async (folderPath) => {
        try {
          const stat = await fs.stat(folderPath as string);
          return stat.isDirectory();
        } catch {
          return false;
        }
      },
    );
    (fileUtils.removeFolder as Mock).mockImplementation((folderPath) =>
      fs.rm(folderPath as string, {recursive: true, force: true}),
    );
    (fileUtils.tryToFindFileRecursively as Mock).mockImplementation(
      async (_sourceFolder, fileName) => path.join(tempAgentsDir, fileName),
    );
  });

  afterEach(async () => {
    try {
      const files = await fs.readdir(tempAgentsDir);
      for (const file of files) {
        if (file !== 'package.json' && file !== 'node_modules') {
          await fs.rm(path.join(tempAgentsDir, file), {
            recursive: true,
            force: true,
          });
        }
      }
    } catch {
      // ignore
    }

    try {
      const files = await fs.readdir(tempLoaderDir);
      for (const file of files) {
        await fs.rm(path.join(tempLoaderDir, file), {
          recursive: true,
          force: true,
        });
      }
    } catch {
      // ignore
    }

    setSourceMapsEnabledSpy.mockRestore();
    vi.clearAllMocks();
  });

  async function initNpmProject() {
    await fs.writeFile(
      path.join(tempAgentsDir, 'package.json'),
      JSON.stringify({
        name: 'test-agents',
        version: '1.0.0',
      }),
    );

    const adkPath = path.resolve(
      path.dirname(require.resolve('@google/adk')),
      '..',
      '..',
    );
    const nodeModulesDir = path.join(tempAgentsDir, 'node_modules');
    const googleDir = path.join(nodeModulesDir, '@google');
    await fs.mkdir(googleDir, {recursive: true});
    await fs.symlink(adkPath, path.join(googleDir, 'adk'), 'dir');
  }

  describe('AgentFile', () => {
    it('loads an agent file whose root is a bare Workflow', async () => {
      // A graph is a node, not an agent. The loader adapts it, so a sample can
      // export a Workflow directly rather than wrapping it in a Workflow.
      const agentPath = path.join(tempAgentsDir, 'graph_root.js');
      await fs.writeFile(agentPath, workflowRootJsContent);

      mockCompiledOutput(workflowRootJsContent);

      const agentFile = new AgentFile(agentPath);
      const agent = await agentFile.load();

      expect(agent.name).toEqual('graph_root');
      await agentFile.dispose();
    });

    it('loads .js agent file', async () => {
      const agentPath = path.join(tempAgentsDir, 'agent1.js');
      await fs.writeFile(agentPath, agent1JsContent);

      const compiledAgentPath = compiledPath('agent1.cjs');
      mockCompiledOutput(agent1JsContent);

      const agentFile = new AgentFile(agentPath);
      const agent = await agentFile.load();

      expect(agent.name).toEqual('agent1');
      await agentFile.dispose();
      await expect(fs.access(compiledAgentPath)).rejects.toThrow();
    });

    it('loads .ts agent file and compiles it', async () => {
      const agentPath = path.join(tempAgentsDir, 'agent2.ts');
      await fs.writeFile(agentPath, agent2TsContent);

      const compiledAgentPath = compiledPath('agent2.cjs');
      mockCompiledOutput(agent2CjsContentMocked);

      const agentFile = new AgentFile(agentPath);
      const agent = await agentFile.load();

      expect(agent.name).toEqual('agent2');
      expect((esbuild.build as Mock).mock.calls[0][0]).toMatchObject({
        entryPoints: [agentPath],
        outfile: compiledAgentPath,
        target: 'node16',
        platform: 'node',
        format: 'cjs',
        packages: 'bundle',
        bundle: true,
        minify: true,
        external: expect.arrayContaining(['onnxruntime-node']),
      });

      await agentFile.dispose();
      await expect(fs.access(compiledAgentPath)).rejects.toThrow();
    });

    it('withholds bundle-only options when asked only to transpile', async () => {
      const agentPath = path.join(tempAgentsDir, 'agent2_transpile.ts');
      await fs.writeFile(agentPath, agent2TsContent);

      mockCompiledOutput(agent2CjsContentMocked);

      const agentFile = new AgentFile(agentPath, {
        compile: true,
        bundle: false,
      });
      await agentFile.load();

      // esbuild rejects `external` and `packages` outside a bundling build
      // with `Cannot use "external" without "bundle"`, which made
      // `--bundle false` fail on every agent.
      const buildOptions = (esbuild.build as Mock).mock.calls[0][0];
      expect(buildOptions.bundle).toBe(false);
      expect(buildOptions).not.toHaveProperty('external');
      expect(buildOptions).not.toHaveProperty('packages');

      await agentFile.dispose();
    });

    it('builds a readable, source-mapped bundle when minify is off', async () => {
      const agentPath = path.join(tempAgentsDir, 'agent2_readable_bundle.ts');
      await fs.writeFile(agentPath, agent2TsContent);

      mockCompiledOutput(agent2CjsContentMocked);

      const agentFile = new AgentFile(agentPath, {
        compile: true,
        bundle: true,
        minify: false,
      });
      await agentFile.load();

      // Minified identifiers and collapsed line numbers make every stack
      // trace out of an agent useless, so the interactive commands ask for a
      // debug build and get a map the deleted temp bundle cannot lose.
      // cli_test.ts asserts run/web/api_server are the callers that do so.
      expect((esbuild.build as Mock).mock.calls[0][0]).toMatchObject({
        minify: false,
        sourcemap: 'inline',
      });
      expect(setSourceMapsEnabledSpy).toHaveBeenCalledWith(true);

      await agentFile.dispose();
    });

    it('minifies and drops the source map by default (deployment bundles)', async () => {
      const agentPath = path.join(tempAgentsDir, 'agent2_default_minify.ts');
      await fs.writeFile(agentPath, agent2TsContent);

      mockCompiledOutput(agent2CjsContentMocked);

      // A debug build is ~3.5x larger, so a caller that does not ask for one
      // keeps the small artifact.
      const agentFile = new AgentFile(agentPath);
      await agentFile.load();

      expect((esbuild.build as Mock).mock.calls[0][0]).toMatchObject({
        minify: true,
        keepNames: true,
        sourcemap: false,
      });
      const buildOptions = (esbuild.build as Mock).mock.calls[0][0];
      const transformed = await esbuild.transform(
        'function myFunctionNode() {} globalThis.nodeName = myFunctionNode.name;',
        {minify: buildOptions.minify, keepNames: buildOptions.keepNames},
      );
      const context = vm.createContext({});
      vm.runInContext(transformed.code, context);
      expect(context.nodeName).toBe('myFunctionNode');
      expect(setSourceMapsEnabledSpy).not.toHaveBeenCalled();

      await agentFile.dispose();
    });

    it('compiles into a private temp dir without allowing overwrite', async () => {
      const agentPath = path.join(tempAgentsDir, 'agent1_private_dir.js');
      await fs.writeFile(agentPath, agent1JsContent);

      mockCompiledOutput(agent1JsContent);

      const agentFile = new AgentFile(agentPath);
      await agentFile.load();

      expect(fileUtils.createTempDir).toHaveBeenCalledWith('adk_agent_loader');
      expect(
        (esbuild.build as Mock).mock.calls[0][0].allowOverwrite,
      ).toBeUndefined();

      await agentFile.dispose();
    });

    it('throws if rootAgent is not found', async () => {
      const agentPath = path.join(tempAgentsDir, 'bad_agent.js');
      await fs.writeFile(agentPath, 'exports.someOther = 1;');

      const compiledAgentPath = compiledPath('bad_agent.cjs');
      mockCompiledOutput('exports.someOther = 1;');

      const agentFile = new AgentFile(agentPath);
      await expect(agentFile.load()).rejects.toThrow(
        `Failed to load agent ${
          compiledAgentPath
        }: No @google/adk BaseAgent or Workflow instance found. Please check that file is not empty and it exports an @google/adk BaseAgent (e.g. LlmAgent) or Workflow instance.`,
      );
      await agentFile.dispose();
      await expect(fs.access(compiledAgentPath)).rejects.toThrow();
    });

    it('throws when getting file path if agent is not loaded', () => {
      const agentPath = path.join(tempAgentsDir, 'agent1.js');
      const agentFile = new AgentFile(agentPath);
      expect(() => agentFile.getFilePath()).toThrow('Agent is not loaded yet');
    });

    it('throws when getting file path if agent is disposed', async () => {
      const agentPath = path.join(tempAgentsDir, 'agent1_disposed.js');
      await fs.writeFile(agentPath, agent1JsContent);

      mockCompiledOutput(agent1JsContent);

      const agentFile = new AgentFile(agentPath);
      await agentFile.load();
      await agentFile.dispose();
      expect(() => agentFile.getFilePath()).toThrow(
        'Agent is disposed and can not be used',
      );
    });

    it('returns cleanup file path if compiled', async () => {
      const agentPath = path.join(tempAgentsDir, 'agent2_cleanup.ts');
      const compiledAgentPath = compiledPath('agent2_cleanup.cjs');
      await fs.writeFile(agentPath, agent2TsContent);

      mockCompiledOutput(agent2CjsContentMocked);

      const agentFile = new AgentFile(agentPath);
      await agentFile.load();
      expect(agentFile.getFilePath()).toEqual(compiledAgentPath);
      await agentFile.dispose();
    });

    it('returns original file path if not compiled', async () => {
      const agentPath = path.join(tempAgentsDir, 'agent1.js');
      await fs.writeFile(agentPath, agent1JsContent);

      const agentFile = new AgentFile(agentPath, {
        compile: false,
        bundle: false,
      });
      await agentFile.load();
      expect(agentFile.getFilePath()).toEqual(agentPath);
      await agentFile.dispose();
      expect(() => agentFile.getFilePath()).toThrow(
        'Agent is disposed and can not be used',
      );
      expect(() => agentFile.retain()).toThrow(
        'Agent is disposed and can not be used',
      );
    });

    it('reads the README.md sitting beside the agent source', async () => {
      const agentPath = path.join(tempAgentsDir, 'documented_agent.js');
      await fs.writeFile(agentPath, agent1JsContent);
      await fs.writeFile(
        path.join(tempAgentsDir, 'README.md'),
        '# Sample\n\nWhat it shows.\n',
      );

      const agentFile = new AgentFile(agentPath);

      expect(await agentFile.readReadme()).toBe('# Sample\n\nWhat it shows.\n');
    });

    it('reads a README.txt beside the agent source', async () => {
      const agentPath = path.join(tempAgentsDir, 'txt_agent.js');
      await fs.writeFile(agentPath, agent1JsContent);
      await fs.writeFile(
        path.join(tempAgentsDir, 'README.txt'),
        'Plain text docs.\n',
      );

      const agentFile = new AgentFile(agentPath);

      expect(await agentFile.readReadme()).toBe('Plain text docs.\n');
    });

    it('reads an extensionless README beside the agent source', async () => {
      const agentPath = path.join(tempAgentsDir, 'bare_agent.js');
      await fs.writeFile(agentPath, agent1JsContent);
      await fs.writeFile(path.join(tempAgentsDir, 'README'), 'No extension.\n');

      const agentFile = new AgentFile(agentPath);

      expect(await agentFile.readReadme()).toBe('No extension.\n');
    });

    it('reads a lowercase readme.md beside the agent source', async () => {
      const agentPath = path.join(tempAgentsDir, 'lower_agent.js');
      await fs.writeFile(agentPath, agent1JsContent);
      await fs.writeFile(
        path.join(tempAgentsDir, 'readme.md'),
        '# lowercase\n',
      );

      const agentFile = new AgentFile(agentPath);

      expect(await agentFile.readReadme()).toBe('# lowercase\n');
    });

    it('prefers README.md over README.txt when both are present', async () => {
      const agentPath = path.join(tempAgentsDir, 'both_agent.js');
      await fs.writeFile(agentPath, agent1JsContent);
      await fs.writeFile(
        path.join(tempAgentsDir, 'README.md'),
        '# Markdown wins\n',
      );
      await fs.writeFile(
        path.join(tempAgentsDir, 'README.txt'),
        'Text loses.\n',
      );

      const agentFile = new AgentFile(agentPath);

      expect(await agentFile.readReadme()).toBe('# Markdown wins\n');
    });

    it('returns undefined when no README.md sits beside the agent', async () => {
      const agentPath = path.join(tempAgentsDir, 'undocumented_agent.js');
      await fs.writeFile(agentPath, agent1JsContent);

      const agentFile = new AgentFile(agentPath);

      expect(await agentFile.readReadme()).toBeUndefined();
    });

    it('reads the README beside the source, never from the compiled bundle', async () => {
      const agentPath = path.join(tempAgentsDir, 'bundled_agent.ts');
      await fs.writeFile(agentPath, agent2TsContent);
      await fs.writeFile(
        path.join(tempAgentsDir, 'README.md'),
        '# Beside the source\n',
      );
      mockCompiledOutput(agent2CjsContentMocked);

      const agentFile = new AgentFile(agentPath);
      await agentFile.load();

      // getFilePath() now points at the temp bundle dir, which has no README.
      expect(await agentFile.readReadme()).toBe('# Beside the source\n');
      await agentFile.dispose();
    });

    it('loads agent with default export', async () => {
      const agentPath = path.join(tempAgentsDir, 'agent_default.js');
      await fs.writeFile(agentPath, agentDefaultExportContent);

      const compiledAgentPath = compiledPath('agent_default.cjs');
      mockCompiledOutput(agentDefaultExportContent);

      const agentFile = new AgentFile(agentPath);
      const agent = await agentFile.load();

      expect(agent.name).toEqual('agentDefault');
      await agentFile.dispose();
      await expect(fs.access(compiledAgentPath)).rejects.toThrow();
    });

    it('loads an app file and returns the app via load()', async () => {
      const appPath = path.join(tempAgentsDir, 'app1.js');
      await fs.writeFile(appPath, appJsContent);

      mockCompiledOutput(appJsContent);

      const agentFile = new AgentFile(appPath);
      const loaded = await agentFile.load();

      expect(isApp(loaded)).toBe(true);
      expect((loaded as App).name).toBe('test_app');
      expect((loaded as App).rootAgent.name).toBe('agent_for_app');
      await agentFile.dispose();
    });

    it('loads an app via loadApp() and rootAgent via loadAgent()', async () => {
      const appPath = path.join(tempAgentsDir, 'app_default.js');
      await fs.writeFile(appPath, appDefaultExportContent);

      mockCompiledOutput(appDefaultExportContent);

      const agentFile = new AgentFile(appPath);
      const app = await agentFile.loadApp();
      const agent = await agentFile.loadAgent();

      expect(app.name).toBe('test_app_default');
      expect(agent.name).toBe('agent_for_app_default');
      await agentFile.dispose();
    });

    it('synthesizes an App when loadApp() is called on a BaseAgent file', async () => {
      const agentPath = path.join(tempAgentsDir, 'agent1_as_app.js');
      await fs.writeFile(agentPath, agent1JsContent);

      mockCompiledOutput(agent1JsContent);

      const agentFile = new AgentFile(agentPath);
      const app = await agentFile.loadApp();

      expect(isApp(app)).toBe(true);
      expect(app.name).toBe('agent1');
      expect(app.rootAgent.name).toBe('agent1');
      await agentFile.dispose();
    });

    it('loads first agent if multiple agents exported', async () => {
      const agentPath = path.join(tempAgentsDir, 'agent_multiple.js');
      await fs.writeFile(agentPath, agentMultipleExportsContent);

      const compiledAgentPath = compiledPath('agent_multiple.cjs');
      mockCompiledOutput(agentMultipleExportsContent);

      const warnSpy = vi
        .spyOn(AdkLogger.prototype, 'warn')
        .mockImplementation(() => {});
      const consoleSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
      const agentFile = new AgentFile(agentPath);
      const agent = await agentFile.load();

      expect(agent.name).toEqual('agent1');
      expect(warnSpy).toHaveBeenCalledWith(
        `Multiple agents found in ${compiledAgentPath}. Using the agent1 as a root agent.`,
      );
      expect(consoleSpy).not.toHaveBeenCalled();
      await agentFile.dispose();
      warnSpy.mockRestore();
      consoleSpy.mockRestore();
    });

    it('warns through the logger when multiple apps are exported', async () => {
      const appPath = path.join(tempAgentsDir, 'app_multiple.js');
      await fs.writeFile(appPath, appMultipleExportsContent);

      const compiledAppPath = compiledPath('app_multiple.cjs');
      mockCompiledOutput(appMultipleExportsContent);

      const warnSpy = vi
        .spyOn(AdkLogger.prototype, 'warn')
        .mockImplementation(() => {});
      const consoleSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
      const agentFile = new AgentFile(appPath);
      const loaded = await agentFile.load();

      expect(isApp(loaded)).toBe(true);
      expect((loaded as App).name).toBe('test_app_multi_1');
      expect(warnSpy).toHaveBeenCalledWith(
        `Multiple apps found in ${compiledAppPath}. Using the test_app_multi_1 as a root app.`,
      );
      expect(consoleSpy).not.toHaveBeenCalled();
      await agentFile.dispose();
      warnSpy.mockRestore();
      consoleSpy.mockRestore();
    });

    it('caches loaded agent instance', async () => {
      const agentPath = path.join(tempAgentsDir, 'agent1_cached.js');
      await fs.writeFile(agentPath, agent1JsContent);

      mockCompiledOutput(agent1JsContent);

      const agentFile = new AgentFile(agentPath);
      const agent1 = await agentFile.load();
      const agent2 = await agentFile.load();

      expect(agent1).toBe(agent2);
      await agentFile.dispose();
    });

    it('throws specific error if file does not exist', async () => {
      const agentPath = path.join(tempAgentsDir, 'non_existent.js');
      const agentFile = new AgentFile(agentPath);

      await expect(agentFile.load()).rejects.toThrow(
        `Agent file ${agentPath} does not exists`,
      );
    });

    it('returns undefined from getResetFunc before loading and when no reset hook is exported', async () => {
      const agentPath = path.join(tempAgentsDir, 'agentNoReset.js');
      await fs.writeFile(agentPath, agent1JsContent);

      const agentFile = new AgentFile(agentPath, {
        compile: false,
        bundle: false,
      });
      expect(agentFile.getResetFunc()).toBeUndefined();

      await agentFile.load();
      expect(agentFile.getResetFunc()).toBeUndefined();
      await agentFile.dispose();
    });

    it('exposes top-level resetData and reset_data hooks via getResetFunc', async () => {
      const appWithResetPath = path.join(tempAgentsDir, 'appWithResetData.mjs');
      await fs.writeFile(
        appWithResetPath,
        [
          `import {App, BaseAgent} from '@google/adk';`,
          `class ResettableAgent extends BaseAgent {`,
          `  count = 1;`,
          `  constructor() { super({name: 'resettableAgent'}); }`,
          `}`,
          `const instance = new ResettableAgent();`,
          `export const app = new App({name: 'resettableApp', rootAgent: instance});`,
          `export function resetData() { instance.count = 0; }`,
        ].join('\n'),
      );

      const appFile = new AgentFile(appWithResetPath, {
        compile: false,
        bundle: false,
      });
      const loadedApp = await appFile.load();
      expect(isApp(loadedApp)).toBe(true);
      const appReset = appFile.getResetFunc();
      expect(appReset).toBeTypeOf('function');
      await appReset?.();
      if (isApp(loadedApp)) {
        expect(loadedApp.rootAgent).toMatchObject({count: 0});
      }
      await appFile.dispose();

      const cjsResetPath = path.join(tempAgentsDir, 'agentWithSnakeReset.ts');
      const cjsResetCompiled = [
        `"use strict";`,
        `const {BaseAgent} = require('@google/adk');`,
        `class SnakeResetAgent extends BaseAgent {`,
        `  constructor() { super({name: 'snakeResetAgent'}); this.count = 3; }`,
        `}`,
        `const root = new SnakeResetAgent();`,
        `exports.rootAgent = root;`,
        `exports.reset_data = async () => { root.count = 0; };`,
      ].join('\n');
      await fs.writeFile(cjsResetPath, agent2TsContent);
      mockCompiledOutput(cjsResetCompiled);

      const cjsFile = new AgentFile(cjsResetPath);
      const loadedAgent = await cjsFile.load();
      const snakeReset = cjsFile.getResetFunc();
      expect(snakeReset).toBeTypeOf('function');
      await snakeReset?.();
      expect(loadedAgent).toMatchObject({count: 0});
      await cjsFile.dispose();
    });

    it('extracts reset hooks and fallback root agents from default exports', async () => {
      const defaultCamelPath = path.join(
        tempAgentsDir,
        'agentDefaultCamelReset.mjs',
      );
      await fs.writeFile(
        defaultCamelPath,
        [
          `import {BaseAgent} from '@google/adk';`,
          `class DefaultCamelAgent extends BaseAgent {`,
          `  count = 2;`,
          `  constructor() { super({name: 'defaultCamelAgent'}); }`,
          `}`,
          `const root = new DefaultCamelAgent();`,
          `export default Object.assign(root, {resetData() { root.count = 0; }});`,
        ].join('\n'),
      );

      const defaultCamelFile = new AgentFile(defaultCamelPath, {
        compile: false,
        bundle: false,
      });
      const loadedCamel = await defaultCamelFile.load();
      await defaultCamelFile.getResetFunc()?.();
      expect(loadedCamel).toMatchObject({name: 'defaultCamelAgent', count: 0});
      await defaultCamelFile.dispose();

      const defaultSnakePath = path.join(
        tempAgentsDir,
        'agentDefaultSnakeReset.mjs',
      );
      await fs.writeFile(
        defaultSnakePath,
        [
          `import {BaseAgent} from '@google/adk';`,
          `class DefaultSnakeAgent extends BaseAgent {`,
          `  count = 4;`,
          `  constructor() { super({name: 'defaultSnakeAgent'}); }`,
          `}`,
          `const root = new DefaultSnakeAgent();`,
          `export default {root_agent: root, reset_data() { root.count = 0; }};`,
        ].join('\n'),
      );

      const defaultSnakeFile = new AgentFile(defaultSnakePath, {
        compile: false,
        bundle: false,
      });
      const loadedSnake = await defaultSnakeFile.load();
      await defaultSnakeFile.getResetFunc()?.();
      expect(loadedSnake).toMatchObject({name: 'defaultSnakeAgent', count: 0});
      await defaultSnakeFile.dispose();
    });

    it('loads nested agent objects and extracts nested reset hooks', async () => {
      const nestedCamelPath = path.join(tempAgentsDir, 'nestedCamelAgent.mjs');
      await fs.writeFile(
        nestedCamelPath,
        [
          `import {BaseAgent} from '@google/adk';`,
          `class NestedCamelAgent extends BaseAgent {`,
          `  count = 5;`,
          `  constructor() { super({name: 'nestedCamelAgent'}); }`,
          `}`,
          `const root = new NestedCamelAgent();`,
          `export const agent = {rootAgent: root, resetData() { root.count = 0; }};`,
        ].join('\n'),
      );

      const nestedCamelFile = new AgentFile(nestedCamelPath, {
        compile: false,
        bundle: false,
      });
      const loadedNestedCamel = await nestedCamelFile.load();
      await nestedCamelFile.getResetFunc()?.();
      expect(loadedNestedCamel).toMatchObject({
        name: 'nestedCamelAgent',
        count: 0,
      });
      await nestedCamelFile.dispose();

      const nestedDefaultPath = path.join(
        tempAgentsDir,
        'nestedDefaultSnakeAgent.mjs',
      );
      await fs.writeFile(
        nestedDefaultPath,
        [
          `import {BaseAgent} from '@google/adk';`,
          `class NestedDefaultAgent extends BaseAgent {`,
          `  count = 6;`,
          `  constructor() { super({name: 'nestedDefaultAgent'}); }`,
          `}`,
          `const root = new NestedDefaultAgent();`,
          `export default {agent: {root_agent: root, reset_data() { root.count = 0; }}};`,
        ].join('\n'),
      );

      const nestedDefaultFile = new AgentFile(nestedDefaultPath, {
        compile: false,
        bundle: false,
      });
      const loadedNestedDefault = await nestedDefaultFile.load();
      await nestedDefaultFile.getResetFunc()?.();
      expect(loadedNestedDefault).toMatchObject({
        name: 'nestedDefaultAgent',
        count: 0,
      });
      await nestedDefaultFile.dispose();
    });

    it('clears getResetFunc when loading fails without a runnable root', async () => {
      const badResetPath = path.join(tempAgentsDir, 'onlyResetHook.mjs');
      await fs.writeFile(badResetPath, 'export function resetData() {}');

      const agentFile = new AgentFile(badResetPath, {
        compile: false,
        bundle: false,
      });
      await expect(agentFile.load()).rejects.toThrow(
        'No @google/adk BaseAgent or Workflow instance found',
      );
      expect(agentFile.getResetFunc()).toBeUndefined();
    });

    it('extracts reset hooks and root agents from CJS-compiled ESM default exports', async () => {
      const compileEsmToCjs = async (esmSource: string): Promise<string> =>
        (await esbuild.transform(esmSource, {loader: 'ts', format: 'cjs'}))
          .code;

      const wrappedAgentPath = path.join(
        tempAgentsDir,
        'cjsWrappedDefaultAgent.ts',
      );
      await fs.writeFile(wrappedAgentPath, agent2TsContent);
      mockCompiledOutput(
        await compileEsmToCjs(
          [
            `import {BaseAgent} from '@google/adk';`,
            `class WrappedDefaultAgent extends BaseAgent {`,
            `  count = 7;`,
            `  constructor() { super({name: 'wrappedDefaultAgent'}); }`,
            `}`,
            `const root = new WrappedDefaultAgent();`,
            `export default Object.assign(root, {resetData() { root.count = 0; }});`,
          ].join('\n'),
        ),
      );

      const wrappedAgentFile = new AgentFile(wrappedAgentPath);
      const loadedWrappedAgent = await wrappedAgentFile.load();
      await wrappedAgentFile.getResetFunc()?.();
      expect(loadedWrappedAgent).toMatchObject({
        name: 'wrappedDefaultAgent',
        count: 0,
      });
      await wrappedAgentFile.dispose();

      const wrappedObjectPath = path.join(
        tempAgentsDir,
        'cjsWrappedDefaultObject.ts',
      );
      await fs.writeFile(wrappedObjectPath, agent2TsContent);
      mockCompiledOutput(
        await compileEsmToCjs(
          [
            `import {BaseAgent} from '@google/adk';`,
            `class WrappedObjectAgent extends BaseAgent {`,
            `  count = 8;`,
            `  constructor() { super({name: 'wrappedObjectAgent'}); }`,
            `}`,
            `const root = new WrappedObjectAgent();`,
            `export default {rootAgent: root, resetData() { root.count = 0; }};`,
          ].join('\n'),
        ),
      );

      const wrappedObjectFile = new AgentFile(wrappedObjectPath);
      const loadedWrappedObject = await wrappedObjectFile.load();
      await wrappedObjectFile.getResetFunc()?.();
      expect(loadedWrappedObject).toMatchObject({
        name: 'wrappedObjectAgent',
        count: 0,
      });
      await wrappedObjectFile.dispose();

      const wrappedNestedPath = path.join(
        tempAgentsDir,
        'cjsWrappedNestedDefault.ts',
      );
      await fs.writeFile(wrappedNestedPath, agent2TsContent);
      mockCompiledOutput(
        await compileEsmToCjs(
          [
            `import {BaseAgent} from '@google/adk';`,
            `class WrappedNestedAgent extends BaseAgent {`,
            `  count = 9;`,
            `  constructor() { super({name: 'wrappedNestedAgent'}); }`,
            `}`,
            `const root = new WrappedNestedAgent();`,
            `export default {agent: {rootAgent: root, resetData() { root.count = 0; }}};`,
          ].join('\n'),
        ),
      );

      const wrappedNestedFile = new AgentFile(wrappedNestedPath);
      const loadedWrappedNested = await wrappedNestedFile.load();
      await wrappedNestedFile.getResetFunc()?.();
      expect(loadedWrappedNested).toMatchObject({
        name: 'wrappedNestedAgent',
        count: 0,
      });
      await wrappedNestedFile.dispose();
    });

    it('prefers camelCase resetData over legacy reset hooks and skips non-function properties', async () => {
      const topLevelPrecedencePath = path.join(
        tempAgentsDir,
        'precedenceTopLevel.mjs',
      );
      await fs.writeFile(
        topLevelPrecedencePath,
        [
          `import {BaseAgent} from '@google/adk';`,
          `class PrecedenceAgent extends BaseAgent {`,
          `  selected = 'none';`,
          `  constructor() { super({name: 'precedenceAgent'}); }`,
          `}`,
          `export const rootAgent = new PrecedenceAgent();`,
          `export function reset_data() { rootAgent.selected = 'legacy'; }`,
          `export function resetData() { rootAgent.selected = 'camel'; }`,
        ].join('\n'),
      );

      const topLevelFile = new AgentFile(topLevelPrecedencePath, {
        compile: false,
        bundle: false,
      });
      const loadedTopLevel = await topLevelFile.load();
      await topLevelFile.getResetFunc()?.();
      expect(loadedTopLevel).toMatchObject({selected: 'camel'});
      await topLevelFile.dispose();

      const nestedPrecedencePath = path.join(
        tempAgentsDir,
        'precedenceNested.mjs',
      );
      await fs.writeFile(
        nestedPrecedencePath,
        [
          `import {BaseAgent} from '@google/adk';`,
          `class NestedPrecedenceAgent extends BaseAgent {`,
          `  selected = 'none';`,
          `  constructor() { super({name: 'nestedPrecedenceAgent'}); }`,
          `}`,
          `const root = new NestedPrecedenceAgent();`,
          `export const agent = {`,
          `  rootAgent: root,`,
          `  reset_data() { root.selected = 'legacy'; },`,
          `  resetData() { root.selected = 'camel'; },`,
          `};`,
        ].join('\n'),
      );

      const nestedFile = new AgentFile(nestedPrecedencePath, {
        compile: false,
        bundle: false,
      });
      const loadedNested = await nestedFile.load();
      await nestedFile.getResetFunc()?.();
      expect(loadedNested).toMatchObject({selected: 'camel'});
      await nestedFile.dispose();

      const nonFunctionCandidatePath = path.join(
        tempAgentsDir,
        'nonFunctionResetCandidate.mjs',
      );
      await fs.writeFile(
        nonFunctionCandidatePath,
        [
          `import {BaseAgent} from '@google/adk';`,
          `class NonFunctionCandidateAgent extends BaseAgent {`,
          `  count = 10;`,
          `  constructor() { super({name: 'nonFunctionCandidateAgent'}); }`,
          `}`,
          `const root = new NonFunctionCandidateAgent();`,
          `export const resetData = 'not-a-function';`,
          `export const reset_data = 42;`,
          `export default {`,
          `  rootAgent: root,`,
          `  resetData: {notCallable: true},`,
          `  reset_data() { root.count = 0; },`,
          `};`,
        ].join('\n'),
      );

      const nonFunctionFile = new AgentFile(nonFunctionCandidatePath, {
        compile: false,
        bundle: false,
      });
      const loadedNonFunction = await nonFunctionFile.load();
      expect(nonFunctionFile.getResetFunc()).toBeTypeOf('function');
      await nonFunctionFile.getResetFunc()?.();
      expect(loadedNonFunction).toMatchObject({count: 0});
      await nonFunctionFile.dispose();
    });

    it('prefers explicit root candidates over helper sub-agents exported in the same module', async () => {
      const warnSpy = vi
        .spyOn(AdkLogger.prototype, 'warn')
        .mockImplementation(() => {});

      try {
        const nestedRootWithHelperPath = path.join(
          tempAgentsDir,
          'nestedRootWithHelper.mjs',
        );
        await fs.writeFile(
          nestedRootWithHelperPath,
          [
            `import {BaseAgent} from '@google/adk';`,
            `class CandidateAgent extends BaseAgent {`,
            `  constructor(name) { super({name}); }`,
            `}`,
            `export const helperAgent = new CandidateAgent('helperAgent');`,
            `const declaredRoot = new CandidateAgent('declaredNestedRoot');`,
            `export const agent = {rootAgent: declaredRoot};`,
          ].join('\n'),
        );

        const nestedFile = new AgentFile(nestedRootWithHelperPath, {
          compile: false,
          bundle: false,
        });
        const loadedNested = await nestedFile.load();
        expect(loadedNested.name).toBe('declaredNestedRoot');
        await nestedFile.dispose();

        const legacyRootWithHelperPath = path.join(
          tempAgentsDir,
          'legacyRootWithHelper.mjs',
        );
        await fs.writeFile(
          legacyRootWithHelperPath,
          [
            `import {BaseAgent} from '@google/adk';`,
            `class CandidateAgent extends BaseAgent {`,
            `  constructor(name) { super({name}); }`,
            `}`,
            `export const helperAgent = new CandidateAgent('helperAgent');`,
            `export const root_agent = new CandidateAgent('declaredLegacyRoot');`,
          ].join('\n'),
        );

        const legacyFile = new AgentFile(legacyRootWithHelperPath, {
          compile: false,
          bundle: false,
        });
        const loadedLegacy = await legacyFile.load();
        expect(loadedLegacy.name).toBe('declaredLegacyRoot');
        await legacyFile.dispose();

        const defaultObjectWithHelperPath = path.join(
          tempAgentsDir,
          'defaultObjectWithHelper.mjs',
        );
        await fs.writeFile(
          defaultObjectWithHelperPath,
          [
            `import {BaseAgent} from '@google/adk';`,
            `class CandidateAgent extends BaseAgent {`,
            `  constructor(name) { super({name}); }`,
            `}`,
            `export const helperAgent = new CandidateAgent('helperAgent');`,
            `export default {rootAgent: new CandidateAgent('declaredDefaultRoot')};`,
          ].join('\n'),
        );

        const defaultObjectFile = new AgentFile(defaultObjectWithHelperPath, {
          compile: false,
          bundle: false,
        });
        const loadedDefaultObject = await defaultObjectFile.load();
        expect(loadedDefaultObject.name).toBe('declaredDefaultRoot');
        await defaultObjectFile.dispose();

        expect(warnSpy).not.toHaveBeenCalled();
      } finally {
        warnSpy.mockRestore();
      }
    });
  });

  describe('replaceDirnamePlugin', () => {
    it.each([
      {
        name: 'replaces __dirname with original directory',
        content: `const dir = __dirname;\nconsole.log(__dirname);`,
        expected: (filePath: string, fileDir: string) =>
          JSON.stringify(fileDir),
      },
      {
        name: 'replaces import.meta.url with file URL',
        content: 'const url = import.meta.url;',
        expected: (filePath: string) => pathToFileURL(filePath).href,
      },
      {
        name: 'replaces __filename with file path',
        content: 'const file = __filename;',
        expected: (filePath: string) => JSON.stringify(filePath),
      },
    ])('$name', async ({content, expected}) => {
      const filePath = path.join(tempAgentsDir, 'test_agent.ts');
      const fileDir = path.dirname(filePath);
      const plugin = replaceDirnamePlugin(filePath, fileDir);

      expect(plugin.name).toBe('replace-dirname');

      const mockBuild = {
        onLoad: vi.fn(),
      };

      plugin.setup(mockBuild as unknown as esbuild.PluginBuild);

      expect(mockBuild.onLoad).toHaveBeenCalledWith(
        {filter: /.*/},
        expect.any(Function),
      );

      const onLoadCallback = mockBuild.onLoad.mock.calls[0][1];

      await fs.writeFile(filePath, content);

      const result = await onLoadCallback({path: filePath});

      expect(result.contents).toContain(expected(filePath, fileDir));
      expect(result.loader).toBe('js');
    });

    it('does not replace tokens in strings', async () => {
      const filePath = path.join(tempAgentsDir, 'test_agent.ts');
      const fileDir = path.dirname(filePath);
      const plugin = replaceDirnamePlugin(filePath, fileDir);

      const mockBuild = {
        onLoad: vi.fn(),
      };

      plugin.setup(mockBuild as unknown as esbuild.PluginBuild);
      const onLoadCallback = mockBuild.onLoad.mock.calls[0][1];

      await fs.writeFile(
        filePath,
        `const str = "__dirname";\nconst code = __dirname;`,
      );

      const result = await onLoadCallback({path: filePath});

      expect(result.contents).toContain('const str = "__dirname"');
      expect(result.contents).toContain(JSON.stringify(fileDir));
      expect(result.loader).toBe('js');
    });

    it('returns undefined for node_modules', async () => {
      const filePath = '/path/to/node_modules/some_pkg/index.js';
      const plugin = replaceDirnamePlugin(
        path.join(tempAgentsDir, 'test_agent.ts'),
        tempAgentsDir,
      );

      const mockBuild = {
        onLoad: vi.fn(),
      };

      plugin.setup(mockBuild as unknown as esbuild.PluginBuild);
      const onLoadCallback = mockBuild.onLoad.mock.calls[0][1];

      const result = await onLoadCallback({path: filePath});

      expect(result).toBeUndefined();
    });

    it('uses js loader for non-ts files', async () => {
      const filePath = path.join(tempAgentsDir, 'test_agent.js');
      const fileDir = path.dirname(filePath);
      const plugin = replaceDirnamePlugin(filePath, fileDir);

      const mockBuild = {
        onLoad: vi.fn(),
      };

      plugin.setup(mockBuild as unknown as esbuild.PluginBuild);
      const onLoadCallback = mockBuild.onLoad.mock.calls[0][1];

      // Write real file
      await fs.writeFile(filePath, 'const dir = __dirname;');

      const result = await onLoadCallback({path: filePath});

      expect(result).toMatchObject({
        loader: 'js',
      });
    });

    it('returns js loader for mts files', async () => {
      const filePath = path.join(tempAgentsDir, 'test_agent.mts');
      const fileDir = path.dirname(filePath);
      const plugin = replaceDirnamePlugin(filePath, fileDir);

      const mockBuild = {
        onLoad: vi.fn(),
      };

      plugin.setup(mockBuild as unknown as esbuild.PluginBuild);
      const onLoadCallback = mockBuild.onLoad.mock.calls[0][1];

      await fs.writeFile(filePath, 'const dir = __dirname;');

      const result = await onLoadCallback({path: filePath});

      expect(result).toMatchObject({
        loader: 'js',
      });
    });

    it('returns js loader for cts files', async () => {
      const filePath = path.join(tempAgentsDir, 'test_agent.cts');
      const fileDir = path.dirname(filePath);
      const plugin = replaceDirnamePlugin(filePath, fileDir);

      const mockBuild = {
        onLoad: vi.fn(),
      };

      plugin.setup(mockBuild as unknown as esbuild.PluginBuild);
      const onLoadCallback = mockBuild.onLoad.mock.calls[0][1];

      await fs.writeFile(filePath, 'const dir = __dirname;');

      const result = await onLoadCallback({path: filePath});

      expect(result).toMatchObject({
        loader: 'js',
      });
    });
  });

  describe('externalizeOptionalDependenciesPlugin', () => {
    it('externalizes optional peers (including subpaths) and optionalDependencies while skipping marker-only package.json files', async () => {
      const pkgRoot = await fs.mkdtemp(
        path.join(os.tmpdir(), 'adk-opt-deps-plugin-'),
      );
      try {
        await fs.writeFile(
          path.join(pkgRoot, 'package.json'),
          JSON.stringify({
            name: '@example/lib',
            dependencies: {'required-dep': '^1.0.0'},
            optionalDependencies: {'optional-native': '^1.0.0'},
            peerDependencies: {
              '@example/optional-peer': '^1.0.0',
              'required-peer': '^1.0.0',
            },
            peerDependenciesMeta: {
              '@example/optional-peer': {optional: true},
              'required-peer': {optional: false},
            },
          }),
        );
        const distCjsDir = path.join(pkgRoot, 'dist', 'cjs', 'sub');
        await fs.mkdir(distCjsDir, {recursive: true});
        // Marker-only package.json without "name", matching core/dist/cjs/package.json.
        await fs.writeFile(
          path.join(pkgRoot, 'dist', 'cjs', 'package.json'),
          JSON.stringify({type: 'commonjs'}),
        );
        const importer = path.join(distCjsDir, 'feature.js');

        const plugin = externalizeOptionalDependenciesPlugin();
        expect(plugin.name).toBe('externalize-optional-dependencies');

        const mockBuild = {
          onResolve: vi.fn(),
          resolve: vi.fn().mockResolvedValue({
            errors: [],
            external: false,
            path: '',
          }),
        };
        plugin.setup(mockBuild as unknown as esbuild.PluginBuild);

        const onResolveCallback = mockBuild.onResolve.mock.calls[0][1];

        // Scoped optional peer subpath should be externalized.
        await expect(
          onResolveCallback({
            path: '@example/optional-peer/client/index.js',
            importer,
            resolveDir: distCjsDir,
            kind: 'dynamic-import',
          }),
        ).resolves.toEqual({
          path: '@example/optional-peer/client/index.js',
          external: true,
        });

        // optionalDependencies entry should be externalized.
        await expect(
          onResolveCallback({
            path: 'optional-native',
            importer,
            resolveDir: distCjsDir,
            kind: 'dynamic-import',
          }),
        ).resolves.toEqual({
          path: 'optional-native',
          external: true,
        });

        // Required dependency and non-optional peer should NOT be externalized.
        await expect(
          onResolveCallback({
            path: 'required-dep',
            importer,
            resolveDir: distCjsDir,
            kind: 'import-statement',
          }),
        ).resolves.toBeUndefined();
        await expect(
          onResolveCallback({
            path: 'required-peer',
            importer,
            resolveDir: distCjsDir,
            kind: 'import-statement',
          }),
        ).resolves.toBeUndefined();

        // Node builtins and relative paths should NOT be externalized by this plugin.
        await expect(
          onResolveCallback({
            path: 'node:fs/promises',
            importer,
            resolveDir: distCjsDir,
            kind: 'import-statement',
          }),
        ).resolves.toBeUndefined();
        await expect(
          onResolveCallback({
            path: './local.js',
            importer,
            resolveDir: distCjsDir,
            kind: 'import-statement',
          }),
        ).resolves.toBeUndefined();
      } finally {
        await fs.rm(pkgRoot, {recursive: true, force: true});
      }
    });

    it('bundles a consumer agent without uninstalled optional peers and does not eagerly bundle installed optionalDependencies', async () => {
      const actualEsbuild = (
        await vi.importActual<{default: typeof esbuild}>('esbuild')
      ).default;
      const projectDir = await fs.mkdtemp(
        path.join(os.tmpdir(), 'adk-opt-deps-bundle-'),
      );
      try {
        const nmDir = path.join(projectDir, 'node_modules');
        const fakeCoreDir = path.join(nmDir, '@fake', 'core');
        const fakeSdkDir = path.join(nmDir, '@fake', 'sdk');
        const fakeDockerodeDir = path.join(nmDir, 'fake-dockerode');
        await fs.mkdir(path.join(fakeCoreDir, 'dist'), {recursive: true});
        await fs.mkdir(path.join(fakeSdkDir, 'dist'), {recursive: true});
        await fs.mkdir(fakeDockerodeDir, {recursive: true});

        // Fake core with missing optional peer and installed optionalDependency.
        await fs.writeFile(
          path.join(fakeCoreDir, 'package.json'),
          JSON.stringify({
            name: '@fake/core',
            type: 'module',
            main: './dist/index.js',
            optionalDependencies: {'fake-dockerode': '^1.0.0'},
            peerDependencies: {'missing-peer': '^1.0.0'},
            peerDependenciesMeta: {'missing-peer': {optional: true}},
          }),
        );
        await fs.writeFile(
          path.join(fakeCoreDir, 'dist', 'index.js'),
          [
            `export function makeAgent() { return {name: 'ok'}; }`,
            `export async function useOptionalPeer() { return import('missing-peer'); }`,
            `export async function useSdkExpress() {`,
            `  await import('missing-peer');`,
            `  return import('@fake/sdk/express');`,
            `}`,
            `// Top-level call simulates an @experimental decorator blocking tree-shaking.`,
            `export const SideEffectClass = (() => class {`,
            `  loadDocker() { return import('fake-dockerode'); }`,
            `})();`,
          ].join('\n'),
        );

        // Fake SDK whose subpath statically imports the uninstalled optional peer.
        await fs.writeFile(
          path.join(fakeSdkDir, 'package.json'),
          JSON.stringify({
            name: '@fake/sdk',
            type: 'module',
            exports: {'./express': './dist/express.js'},
            peerDependencies: {'missing-peer': '^1.0.0'},
            peerDependenciesMeta: {'missing-peer': {optional: true}},
          }),
        );
        await fs.writeFile(
          path.join(fakeSdkDir, 'dist', 'express.js'),
          `import peer from 'missing-peer';\nexport const server = peer;\n`,
        );

        // Installed optionalDependency that must NOT be eagerly bundled.
        await fs.writeFile(
          path.join(fakeDockerodeDir, 'package.json'),
          JSON.stringify({
            name: 'fake-dockerode',
            type: 'module',
            main: './index.js',
          }),
        );
        await fs.writeFile(
          path.join(fakeDockerodeDir, 'index.js'),
          `export const DOCKERODE_SENTINEL = 'SHOULD_NOT_BE_BUNDLED';\n`,
        );

        await fs.writeFile(
          path.join(projectDir, 'package.json'),
          JSON.stringify({name: 'consumer-app', type: 'module'}),
        );
        const entryFile = path.join(projectDir, 'agent.js');
        await fs.writeFile(
          entryFile,
          [
            `import {makeAgent, useSdkExpress} from '@fake/core';`,
            `export const rootAgent = makeAgent();`,
            `export const loadSdk = () => useSdkExpress();`,
          ].join('\n'),
        );

        const outfile = path.join(projectDir, 'bundle.mjs');
        const result = await actualEsbuild.build({
          entryPoints: [entryFile],
          outfile,
          target: 'node16',
          platform: 'node',
          format: 'esm',
          bundle: true,
          packages: 'bundle',
          metafile: true,
          plugins: [externalizeOptionalDependenciesPlugin()],
        });

        const bundledInputs = Object.keys(result.metafile.inputs);
        expect(
          bundledInputs.some((input) => input.includes('fake-dockerode')),
        ).toBe(false);

        const bundleCode = await fs.readFile(outfile, 'utf8');
        expect(bundleCode).not.toContain('SHOULD_NOT_BE_BUNDLED');

        // Loading the ESM bundle must succeed without hoisting missing-peer.
        const loaded = (await import(pathToFileURL(outfile).href)) as {
          rootAgent: {name: string};
          loadSdk: () => Promise<unknown>;
        };
        expect(loaded.rootAgent.name).toBe('ok');
        await expect(loaded.loadSdk()).rejects.toThrow(/missing-peer/);
      } finally {
        await fs.rm(projectDir, {recursive: true, force: true});
      }
    });

    it('registers the plugin in AgentFile when bundling and withholds it when only transpiling', async () => {
      const bundledAgentPath = path.join(
        tempAgentsDir,
        'opt_deps_bundled_agent.ts',
      );
      await fs.writeFile(bundledAgentPath, agent2TsContent);
      mockCompiledOutput(agent2CjsContentMocked);

      const bundledFile = new AgentFile(bundledAgentPath, {
        compile: true,
        bundle: true,
      });
      await bundledFile.load();
      const bundledPlugins = (esbuild.build as Mock).mock.calls[0][0]
        .plugins as esbuild.Plugin[];
      expect(
        bundledPlugins.some(
          (p) => p.name === 'externalize-optional-dependencies',
        ),
      ).toBe(true);
      await bundledFile.dispose();

      (esbuild.build as Mock).mockClear();
      const transpiledAgentPath = path.join(
        tempAgentsDir,
        'opt_deps_transpiled_agent.ts',
      );
      await fs.writeFile(transpiledAgentPath, agent2TsContent);
      mockCompiledOutput(agent2CjsContentMocked);

      const transpiledFile = new AgentFile(transpiledAgentPath, {
        compile: true,
        bundle: false,
      });
      await transpiledFile.load();
      const transpiledPlugins = (esbuild.build as Mock).mock.calls[0][0]
        .plugins as esbuild.Plugin[];
      expect(
        transpiledPlugins.some(
          (p) => p.name === 'externalize-optional-dependencies',
        ),
      ).toBe(false);
      await transpiledFile.dispose();
    });
  });

  describe('AgentLoader', () => {
    beforeEach(async () => {
      (fileUtils.createTempDir as Mock).mockImplementation(async () => {
        await fs.mkdir(tempLoaderDir, {recursive: true});
        return fs.mkdtemp(path.join(tempLoaderDir, 'agent-'));
      });

      await fs.writeFile(
        path.join(tempAgentsDir, 'agent1.js'),
        agent1JsContent,
      );

      const agent2Path = path.join(tempAgentsDir, 'agent2.ts');
      await fs.writeFile(agent2Path, agent2TsContent);
      await fs.mkdir(path.join(tempAgentsDir, 'agent3'));
      await fs.writeFile(
        path.join(tempAgentsDir, 'agent3', 'agent.js'),
        agent3JsContent,
      );

      (esbuild.build as Mock).mockImplementation(
        async (options: {entryPoints: string[]; outfile: string}) => {
          claimCompiledFixture(options.outfile);
          if (options.entryPoints[0].includes('agent1.js')) {
            await fs.writeFile(options.outfile, agent1JsContent);
          } else if (options.entryPoints[0].includes('agent2.ts')) {
            await fs.writeFile(options.outfile, agent2CjsContentMocked);
          } else if (options.entryPoints[0].includes('agent3')) {
            await fs.writeFile(options.outfile, agent3JsContent);
          } else {
            const content = await fs.readFile(options.entryPoints[0], 'utf8');
            await fs.writeFile(options.outfile, content);
          }

          return Promise.resolve();
        },
      );
    });

    it('lists all agents', async () => {
      const agentLoader = new AgentLoader(tempAgentsDir);
      const agents = await agentLoader.listAgents();
      expect(agents).toEqual(['agent1', 'agent2', 'agent3']);
      await agentLoader.disposeAll();
    });

    it('gets agent file', async () => {
      const agentLoader = new AgentLoader(tempAgentsDir);
      const agentFile = await agentLoader.getAgentFile('agent1');
      const agent = await agentFile.load();
      expect(agent.name).toEqual('agent1');
      await agentLoader.disposeAll();
    });

    /**
     * An agent whose module throws while constructing (a malformed workflow
     * graph, a bad config) must not stop the other agents from loading —
     * otherwise a single broken file takes the whole server down with it.
     */
    describe('when one agent fails to construct', () => {
      beforeEach(async () => {
        await fs.mkdir(path.join(tempAgentsDir, 'broken'), {recursive: true});
        await fs.writeFile(
          path.join(tempAgentsDir, 'broken', 'agent.js'),
          `throw new Error('boom during construction');`,
        );
      });

      it('still lists the healthy agents', async () => {
        const loader = new AgentLoader(tempAgentsDir);

        const agents = await loader.listAgents();

        expect(agents).toEqual(['agent1', 'agent2', 'agent3']);
        await loader.disposeAll();
      });

      it('still loads a healthy agent', async () => {
        const loader = new AgentLoader(tempAgentsDir);

        const agentFile = await loader.getAgentFile('agent1');
        const agent = await agentFile.load();

        expect(agent.name).toEqual('agent1');
        await loader.disposeAll();
      });

      it('reports the failure against the agent that caused it', async () => {
        const loader = new AgentLoader(tempAgentsDir);

        const failures = await loader.listLoadFailures();

        expect(failures).toHaveLength(1);
        expect(failures[0].name).toBe('broken');
        expect(failures[0].filePath).toContain('broken');
        expect(failures[0].error.message).toContain('boom during construction');
        await loader.disposeAll();
      });

      it('rethrows the original error when the broken agent is requested', async () => {
        const loader = new AgentLoader(tempAgentsDir);

        await expect(loader.getAgentFile('broken')).rejects.toThrow(
          /Agent 'broken' failed to load[\s\S]*boom during construction/,
        );
        await loader.disposeAll();
      });

      async function getNotFoundErrorMessage(
        loader: AgentLoader,
        agentName: string,
      ): Promise<string> {
        let caught: unknown;
        try {
          await loader.getAgentFile(agentName);
        } catch (err: unknown) {
          caught = err;
        }
        expect(caught).toBeInstanceOf(Error);
        return caught instanceof Error ? caught.message : '';
      }

      it('reports available agents and expected directory structure without wrong-directory hint for a normal directory', async () => {
        const loader = new AgentLoader(tempAgentsDir);

        const message = await getNotFoundErrorMessage(loader, 'nope');
        expect(message).toMatch(
          /Agent 'nope' not found[\s\S]*Available agents: agent1, agent2, agent3/,
        );
        expect(message).toContain('Expected directory structure:');
        expect(message).toContain('Then run: adk web <agents_dir>');
        expect(message).not.toContain('HINT:');
        await loader.disposeAll();
      });

      it.each(['agent.js', 'app.ts'])(
        'appends wrong-directory HINT when agentsDir directly contains %s',
        async (entryFilename) => {
          const singleAgentDir = await fs.mkdtemp(
            path.join(os.tmpdir(), 'adk-wrong-dir-'),
          );
          await fs.writeFile(
            path.join(singleAgentDir, entryFilename),
            agent1JsContent,
          );

          const loader = new AgentLoader(singleAgentDir);
          try {
            const message = await getNotFoundErrorMessage(
              loader,
              'missingAgent',
            );
            expect(message).toContain(
              `Agent 'missingAgent' not found in ${singleAgentDir}.`,
            );
            expect(message).toContain('Expected directory structure:');
            expect(message).toContain(
              'HINT: It looks like this command might be running from inside an agent directory.',
            );
          } finally {
            await loader.disposeAll();
            await fs.rm(singleAgentDir, {recursive: true, force: true});
          }
        },
      );

      it('omits wrong-directory HINT when agentsDir is a single agent file path', async () => {
        const singleFilePath = path.join(tempAgentsDir, 'agent1.js');
        const loader = new AgentLoader(singleFilePath);
        try {
          const message = await getNotFoundErrorMessage(loader, 'missingAgent');
          expect(message).toContain(
            `Agent 'missingAgent' not found in ${singleFilePath}.`,
          );
          expect(message).not.toContain('HINT:');
        } finally {
          await loader.disposeAll();
        }
      });

      it.each(['constructor', 'toString', 'hasOwnProperty', 'valueOf'])(
        'rejects %s instead of returning an Object.prototype member',
        async (agentName) => {
          const loader = new AgentLoader(tempAgentsDir);

          await expect(loader.getAgentFile(agentName)).rejects.toThrow(
            `Agent '${agentName}' not found`,
          );
          await loader.disposeAll();
        },
      );
    });

    describe('when an agent is named __proto__', () => {
      it('lists, loads, removes, and disposes a healthy __proto__.js agent file', async () => {
        const protoFilePath = path.join(tempAgentsDir, '__proto__.js');
        await fs.writeFile(protoFilePath, namedAgentJsContent('protoAgent'));

        const loader = new AgentLoader(tempAgentsDir);
        try {
          const agents = await loader.listAgents();
          expect(agents).toContain('__proto__');

          const agentFile = await loader.getAgentFile('__proto__');
          const loaded = await agentFile.load();
          expect(loaded.name).toBe('protoAgent');

          const compiledProtoPath = agentFile.getFilePath();
          await fs.access(compiledProtoPath);

          loader.removeAgentFromCache('__proto__');
          await fs.rm(protoFilePath, {force: true});
          expect(await loader.listAgents()).not.toContain('__proto__');

          await loader.disposeAll();
          await expect(fs.access(compiledProtoPath)).rejects.toThrow();
        } finally {
          await loader.disposeAll();
        }
      });

      it('records and rethrows load failures for a broken __proto__/agent.js directory', async () => {
        const protoDir = path.join(tempAgentsDir, '__proto__');
        await fs.mkdir(protoDir, {recursive: true});
        await fs.writeFile(
          path.join(protoDir, 'agent.js'),
          `throw new Error('boom from proto dir');`,
        );

        const loader = new AgentLoader(tempAgentsDir);
        try {
          const failures = await loader.listLoadFailures();
          expect(failures).toHaveLength(1);
          expect(failures[0].name).toBe('__proto__');
          expect(failures[0].error.message).toContain('boom from proto dir');

          await expect(loader.getAgentFile('__proto__')).rejects.toThrow(
            /Agent '__proto__' failed to load[\s\S]*boom from proto dir/,
          );
        } finally {
          await loader.disposeAll();
        }
      });

      it('rejects absent __proto__ as not found', async () => {
        const loader = new AgentLoader(tempAgentsDir);
        try {
          await expect(loader.getAgentFile('__proto__')).rejects.toThrow(
            "Agent '__proto__' not found",
          );
        } finally {
          await loader.disposeAll();
        }
      });
    });

    it('disposes all agent files', async () => {
      const agentLoader = new AgentLoader(tempAgentsDir);
      await agentLoader.listAgents();

      const agent2File = await agentLoader.getAgentFile('agent2');
      await agent2File.load();
      const compiledAgent2Path = agent2File.getFilePath();
      await fs.access(compiledAgent2Path);

      await agentLoader.disposeAll();
      await expect(fs.access(compiledAgent2Path)).rejects.toThrow();
    });

    it('can load agent when agentDir is the filepath', async () => {
      (fileUtils.isFile as Mock).mockReturnValue(true);
      const loader = new AgentLoader(path.join(tempAgentsDir, 'agent1.js'));
      const agents = await loader.listAgents();
      expect(agents).toEqual(['agent1']);
      const agentFile = await loader.getAgentFile('agent1');
      const agent = await agentFile.load();
      expect(agent.name).toBe('agent1');
      await loader.disposeAll();
    });

    it('does not preload agents again if already preloaded', async () => {
      const loader = new AgentLoader(tempAgentsDir);
      await loader.preloadAgents();

      const spy = vi.spyOn(
        loader as unknown as {loadAgentFromFile: () => void},
        'loadAgentFromFile',
      );
      await loader.preloadAgents();

      expect(spy).not.toHaveBeenCalled();
      await loader.disposeAll();
    });

    it('shares one preload pass between concurrent callers', async () => {
      // `agentsAlreadyPreloaded` is only set once the pass finishes, so
      // callers that overlap it used to each start their own full pass and
      // bundle every agent again. `adk web` does exactly this: several routes
      // list agents, and requests arrive concurrently.
      const loader = new AgentLoader(tempAgentsDir);

      await Promise.all([
        loader.listAgents(),
        loader.listApps(),
        loader.getAgentFile('agent1'),
      ]);

      // Three agents in the fixture, so three builds - not nine.
      expect((esbuild.build as Mock).mock.calls).toHaveLength(3);
      await loader.disposeAll();
    });

    it('handles AgentFileLoadingError in directory loading', async () => {
      await fs.mkdir(path.join(tempAgentsDir, 'bad_agent_dir'));
      await fs.writeFile(
        path.join(tempAgentsDir, 'bad_agent_dir', 'agent.js'),
        'exports.foo = "bar";',
      );

      const loader = new AgentLoader(tempAgentsDir);
      const agents = await loader.listAgents();

      expect(agents).not.toContain('bad_agent_dir');
      await loader.disposeAll();
    });

    it('discovers app entrypoint files (e.g. app.js) in directories and lists them via listApps() / getAppFile()', async () => {
      const appDir = path.join(tempAgentsDir, 'my_service');
      await fs.mkdir(appDir, {recursive: true});
      await fs.writeFile(path.join(appDir, 'app.js'), appJsContent);

      const loader = new AgentLoader(tempAgentsDir);
      const apps = await loader.listApps();

      expect(apps).toContain('my_service');

      const appFile = await loader.getAppFile('my_service');
      const loaded = await appFile.load();

      expect(isApp(loaded)).toBe(true);
      expect((loaded as App).name).toBe('test_app');

      await loader.disposeAll();
    });

    it('resets preload cache when invalidateAll is called (simulates file-change reload)', async () => {
      const loader = new AgentLoader(tempAgentsDir);

      // Initial load should populate the cache and mark as preloaded
      await loader.listAgents();
      expect(
        (loader as unknown as {agentsAlreadyPreloaded: boolean})
          .agentsAlreadyPreloaded,
      ).toBe(true);

      // Simulate what the fs.watch callback does when a file changes
      (loader as unknown as {invalidateAll: () => void}).invalidateAll();

      // After invalidation the preloaded flag is reset so that the next
      // request triggers a full re-scan from disk
      expect(
        (loader as unknown as {agentsAlreadyPreloaded: boolean})
          .agentsAlreadyPreloaded,
      ).toBe(false);

      await loader.disposeAll();
    });

    it('defers bundle disposal during invalidateAll while an active retain lease is held, and reloads a new bundle for subsequent requests', async () => {
      const loader = new AgentLoader(tempAgentsDir);
      const firstAgentFile = await loader.getAgentFile('agent2');
      const firstCompiledPath = firstAgentFile.getFilePath();

      const lease1 = firstAgentFile.retain();
      const lease2 = firstAgentFile.retain();

      // Trigger watch-mode invalidation while leases are active
      (loader as unknown as {invalidateAll: () => void}).invalidateAll();

      // Bundle must still exist while active leases hold it
      await expect(fs.access(firstCompiledPath)).resolves.toBeUndefined();

      // Releasing only the first lease must keep the bundle for the second
      await lease1[Symbol.asyncDispose]();
      await expect(fs.access(firstCompiledPath)).resolves.toBeUndefined();

      // A new request loads a fresh bundle into a different temp directory
      const reloadedAgentFile = await loader.getAgentFile('agent2');
      const reloadedCompiledPath = reloadedAgentFile.getFilePath();
      expect(reloadedCompiledPath).not.toBe(firstCompiledPath);
      await expect(fs.access(reloadedCompiledPath)).resolves.toBeUndefined();

      // Releasing the last active lease disposes the retired bundle while
      // leaving the newly reloaded bundle intact
      await lease2[Symbol.asyncDispose]();
      await expect(fs.access(firstCompiledPath)).rejects.toThrow();
      await expect(fs.access(reloadedCompiledPath)).resolves.toBeUndefined();

      await loader.disposeAll();
      await expect(fs.access(reloadedCompiledPath)).rejects.toThrow();
    });

    it('ignores node_modules and hidden dot directories during discovery', async () => {
      // Create agent inside node_modules directory
      const nodeModulesDir = path.join(tempAgentsDir, 'node_modules');
      await fs.mkdir(nodeModulesDir, {recursive: true});
      await fs.writeFile(
        path.join(nodeModulesDir, 'agent.js'),
        agent3JsContent,
      );

      // Create agent inside a hidden dot directory
      const hiddenDir = path.join(tempAgentsDir, '.hidden');
      await fs.mkdir(hiddenDir, {recursive: true});
      await fs.writeFile(path.join(hiddenDir, 'agent.js'), agent3JsContent);

      const loader = new AgentLoader(tempAgentsDir);
      const agents = await loader.listAgents();

      expect(agents).toEqual(['agent1', 'agent2', 'agent3']);
      expect(agents).not.toContain('node_modules');
      expect(agents).not.toContain('.hidden');

      await loader.disposeAll();
    });

    describe('reloading one agent', () => {
      interface BuildOptions {
        entryPoints: string[];
        outfile: string;
      }

      /**
       * Compiles a JavaScript agent by copying its current source, so a test
       * that rewrites the file sees the new agent after a reload.
       */
      async function compileFromSource(options: BuildOptions): Promise<void> {
        claimCompiledFixture(options.outfile);
        const entryPoint = options.entryPoints[0];
        await fs.writeFile(
          options.outfile,
          entryPoint.endsWith('.ts')
            ? agent2CjsContentMocked
            : await fs.readFile(entryPoint, 'utf8'),
        );
      }

      function buildCount(entryFileName?: string): number {
        const calls = (esbuild.build as Mock).mock.calls as [BuildOptions][];
        return entryFileName === undefined
          ? calls.length
          : calls.filter(([options]) =>
              options.entryPoints[0].endsWith(entryFileName),
            ).length;
      }

      async function getFixtureAgentFiles(loader: AgentLoader) {
        return {
          agent1: await loader.getAgentFile('agent1'),
          agent2: await loader.getAgentFile('agent2'),
          agent3: await loader.getAgentFile('agent3'),
        };
      }

      beforeEach(() => {
        (esbuild.build as Mock).mockImplementation(compileFromSource);
      });

      describe('removeAgentFromCache', () => {
        it('reloads only the removed agent from its changed source', async () => {
          const loader = new AgentLoader(tempAgentsDir);
          const cached = await getFixtureAgentFiles(loader);
          const buildsBeforeRemoval = buildCount();
          await fs.writeFile(
            path.join(tempAgentsDir, 'agent1.js'),
            namedAgentJsContent('agent1_edited'),
          );

          loader.removeAgentFromCache('agent1');

          const reloaded = await loader.getAgentFile('agent1');
          expect(reloaded).not.toBe(cached.agent1);
          expect((await reloaded.load()).name).toBe('agent1_edited');
          expect(await loader.getAgentFile('agent2')).toBe(cached.agent2);
          expect(await loader.getAgentFile('agent3')).toBe(cached.agent3);
          expect(buildCount()).toBe(buildsBeforeRemoval + 1);
          await loader.disposeAll();
        });

        it('keeps the bundles of top-level file agents when a directory agent is removed', async () => {
          const loader = new AgentLoader(tempAgentsDir);
          const cached = await getFixtureAgentFiles(loader);
          const agent1BundlePath = cached.agent1.getFilePath();
          const agent2BundlePath = cached.agent2.getFilePath();

          loader.removeAgentFromCache('agent3');

          expect(await loader.getAgentFile('agent3')).not.toBe(cached.agent3);
          expect(await loader.getAgentFile('agent1')).toBe(cached.agent1);
          expect(await loader.getAgentFile('agent2')).toBe(cached.agent2);
          await expect(fs.access(agent1BundlePath)).resolves.toBeUndefined();
          await expect(fs.access(agent2BundlePath)).resolves.toBeUndefined();
          expect(buildCount('agent1.js')).toBe(1);
          expect(buildCount('agent2.ts')).toBe(1);
          await loader.disposeAll();
        });

        it('keeps a leased bundle on disk until the lease is released', async () => {
          const loader = new AgentLoader(tempAgentsDir);
          const leasedFile = await loader.getAgentFile('agent2');
          const leasedBundlePath = leasedFile.getFilePath();
          const lease = leasedFile.retain();

          loader.removeAgentFromCache('agent2');

          await expect(fs.access(leasedBundlePath)).resolves.toBeUndefined();
          const reloadedBundlePath = (
            await loader.getAgentFile('agent2')
          ).getFilePath();
          expect(reloadedBundlePath).not.toBe(leasedBundlePath);

          await lease[Symbol.asyncDispose]();

          await expect(fs.access(leasedBundlePath)).rejects.toThrow();
          await expect(fs.access(reloadedBundlePath)).resolves.toBeUndefined();
          await loader.disposeAll();
        });

        it('clears a recorded load failure so the repaired agent loads', async () => {
          const brokenAgentPath = path.join(
            tempAgentsDir,
            'broken',
            'agent.js',
          );
          await fs.mkdir(path.dirname(brokenAgentPath));
          await fs.writeFile(brokenAgentPath, `throw new Error('boom');`);
          const loader = new AgentLoader(tempAgentsDir);
          expect(
            (await loader.listLoadFailures()).map((failure) => failure.name),
          ).toEqual(['broken']);
          await fs.writeFile(brokenAgentPath, namedAgentJsContent('repaired'));

          await expect(loader.getAgentFile('broken')).rejects.toThrow(
            /Agent 'broken' failed to load/,
          );

          loader.removeAgentFromCache('broken');

          const repaired = await loader.getAgentFile('broken');
          expect((await repaired.load()).name).toBe('repaired');
          expect(await loader.listLoadFailures()).toEqual([]);
          await loader.disposeAll();
        });

        it.each(['unknown', 'constructor'])(
          'ignores the name %s, which is not cached',
          async (agentName) => {
            await fs.writeFile(
              path.join(tempAgentsDir, 'helper.js'),
              'exports.value = 1;',
            );
            const loader = new AgentLoader(tempAgentsDir);
            const cached = await getFixtureAgentFiles(loader);
            const buildsBeforeRemoval = buildCount();

            loader.removeAgentFromCache(agentName);

            expect(await loader.listAgents()).toEqual([
              'agent1',
              'agent2',
              'agent3',
            ]);
            expect(await loader.getAgentFile('agent1')).toBe(cached.agent1);
            expect(await loader.getAgentFile('agent2')).toBe(cached.agent2);
            expect(await loader.getAgentFile('agent3')).toBe(cached.agent3);
            expect(buildCount()).toBe(buildsBeforeRemoval);
            await loader.disposeAll();
          },
        );

        it('loads the agent again when it is removed while a preload pass is in flight', async () => {
          let reportAgent3BuildStarted = () => {};
          const agent3BuildStarted = new Promise<void>((resolve) => {
            reportAgent3BuildStarted = resolve;
          });
          let releaseAgent3Build = () => {};
          const agent3BuildReleased = new Promise<void>((resolve) => {
            releaseAgent3Build = resolve;
          });
          (esbuild.build as Mock).mockImplementation(
            async (options: BuildOptions) => {
              if (options.entryPoints[0].includes('agent3')) {
                reportAgent3BuildStarted();
                await agent3BuildReleased;
              }
              await compileFromSource(options);
            },
          );
          const loader = new AgentLoader(tempAgentsDir);

          // Directories load after top-level files, so agent1 is cached by the
          // time the pass waits on agent3.
          const listing = loader.listAgents();
          await agent3BuildStarted;
          loader.removeAgentFromCache('agent1');
          releaseAgent3Build();

          expect(await listing).toEqual(['agent1', 'agent2', 'agent3']);
          expect(buildCount('agent1.js')).toBe(2);
          await loader.disposeAll();
        });
      });

      describe('when a watched file changes', () => {
        let notifyFileChanged: WatchListener<string>;

        beforeEach(() => {
          (watch as Mock).mockImplementation(
            (
              _dir: string,
              _options: object,
              listener: WatchListener<string>,
            ) => {
              notifyFileChanged = listener;
              return {on: vi.fn(), close: vi.fn()};
            },
          );
        });

        it('reloads only the directory agent that owns the changed file', async () => {
          const loader = new AgentLoader(tempAgentsDir, undefined, true);
          const cached = await getFixtureAgentFiles(loader);
          const buildsBeforeChange = buildCount();
          await fs.writeFile(
            path.join(tempAgentsDir, 'agent3', 'agent.js'),
            namedAgentJsContent('agent3_edited'),
          );

          notifyFileChanged('change', path.join('agent3', 'agent.js'));

          const reloaded = await loader.getAgentFile('agent3');
          expect((await reloaded.load()).name).toBe('agent3_edited');
          expect(await loader.getAgentFile('agent1')).toBe(cached.agent1);
          expect(await loader.getAgentFile('agent2')).toBe(cached.agent2);
          expect(buildCount()).toBe(buildsBeforeChange + 1);
          await loader.disposeAll();
        });

        it('reloads only the agent defined by the changed top-level file', async () => {
          const loader = new AgentLoader(tempAgentsDir, undefined, true);
          const cached = await getFixtureAgentFiles(loader);
          const buildsBeforeChange = buildCount();

          notifyFileChanged('change', 'agent2.ts');

          expect(await loader.getAgentFile('agent2')).not.toBe(cached.agent2);
          expect(await loader.getAgentFile('agent1')).toBe(cached.agent1);
          expect(await loader.getAgentFile('agent3')).toBe(cached.agent3);
          expect(buildCount()).toBe(buildsBeforeChange + 1);
          await loader.disposeAll();
        });

        it.each<{
          agentName: 'agent1' | 'agent3';
          filename: string;
          events: Array<'change' | 'rename'>;
        }>([
          {
            agentName: 'agent3',
            filename: path.join('agent3', 'agent.js'),
            events: ['change', 'change'],
          },
          {
            agentName: 'agent3',
            filename: path.join('agent3', 'agent.js'),
            events: ['rename', 'change'],
          },
          {
            agentName: 'agent1',
            filename: 'agent1.js',
            events: ['change', 'change'],
          },
          {
            agentName: 'agent1',
            filename: 'agent1.js',
            events: ['rename', 'change'],
          },
        ])(
          'reloads only $agentName when one save of $filename reports $events',
          async ({agentName, filename, events}) => {
            const loader = new AgentLoader(tempAgentsDir, undefined, true);
            const cached = await getFixtureAgentFiles(loader);
            const buildsBeforeChange = buildCount();

            for (const event of events) {
              notifyFileChanged(event, filename);
            }

            const reloaded = await getFixtureAgentFiles(loader);
            for (const name of ['agent1', 'agent2', 'agent3'] as const) {
              if (name === agentName) {
                expect(reloaded[name]).not.toBe(cached[name]);
              } else {
                expect(reloaded[name]).toBe(cached[name]);
              }
            }
            expect(buildCount()).toBe(buildsBeforeChange + 1);
            await loader.disposeAll();
          },
        );

        it('reloads only the changed agent when a second event arrives while it loads again', async () => {
          const loader = new AgentLoader(tempAgentsDir, undefined, true);
          const cached = await getFixtureAgentFiles(loader);
          const buildsBeforeChange = buildCount();
          let reportReloadStarted = () => {};
          const reloadStarted = new Promise<void>((resolve) => {
            reportReloadStarted = resolve;
          });
          let releaseReload = () => {};
          const reloadReleased = new Promise<void>((resolve) => {
            releaseReload = resolve;
          });
          (esbuild.build as Mock).mockImplementationOnce(
            async (options: BuildOptions) => {
              reportReloadStarted();
              await reloadReleased;
              await compileFromSource(options);
            },
          );

          notifyFileChanged('change', 'agent1.js');
          const listing = loader.listAgents();
          await reloadStarted;
          notifyFileChanged('change', 'agent1.js');
          releaseReload();

          expect(await listing).toEqual(['agent1', 'agent2', 'agent3']);
          expect(await loader.getAgentFile('agent1')).not.toBe(cached.agent1);
          expect(await loader.getAgentFile('agent2')).toBe(cached.agent2);
          expect(await loader.getAgentFile('agent3')).toBe(cached.agent3);
          expect(buildCount('agent1.js')).toBe(3);
          expect(buildCount()).toBe(buildsBeforeChange + 2);
          await loader.disposeAll();
        });

        it('reloads every agent when the changed file belonged to an agent that was deleted', async () => {
          const loader = new AgentLoader(tempAgentsDir, undefined, true);
          const cached = await getFixtureAgentFiles(loader);
          notifyFileChanged('change', 'agent1.js');
          await loader.listAgents();
          await fs.rm(path.join(tempAgentsDir, 'agent1.js'));
          notifyFileChanged('rename', 'agent1.js');
          await loader.listAgents();

          // agent1 is gone, so a later event for its path maps to no known
          // agent.
          notifyFileChanged('rename', 'agent1.js');

          expect(await loader.listAgents()).toEqual(['agent2', 'agent3']);
          expect(await loader.getAgentFile('agent2')).not.toBe(cached.agent2);
          expect(await loader.getAgentFile('agent3')).not.toBe(cached.agent3);
          await loader.disposeAll();
        });

        it('retries only the agent that failed to load when its file changes', async () => {
          const brokenAgentPath = path.join(
            tempAgentsDir,
            'broken',
            'agent.js',
          );
          await fs.mkdir(path.dirname(brokenAgentPath));
          await fs.writeFile(brokenAgentPath, `throw new Error('boom');`);
          const loader = new AgentLoader(tempAgentsDir, undefined, true);
          const cached = await getFixtureAgentFiles(loader);
          const buildsBeforeChange = buildCount();
          await fs.writeFile(brokenAgentPath, namedAgentJsContent('repaired'));

          notifyFileChanged('change', path.join('broken', 'agent.js'));

          const repaired = await loader.getAgentFile('broken');
          expect((await repaired.load()).name).toBe('repaired');
          expect(await loader.getAgentFile('agent1')).toBe(cached.agent1);
          expect(await loader.getAgentFile('agent2')).toBe(cached.agent2);
          expect(await loader.getAgentFile('agent3')).toBe(cached.agent3);
          expect(buildCount()).toBe(buildsBeforeChange + 1);
          await loader.disposeAll();
        });

        it('reloads every agent and lists the new one when a new agent file appears', async () => {
          const loader = new AgentLoader(tempAgentsDir, undefined, true);
          const cached = await getFixtureAgentFiles(loader);
          await fs.writeFile(
            path.join(tempAgentsDir, 'agent4.js'),
            namedAgentJsContent('agent4'),
          );

          notifyFileChanged('rename', 'agent4.js');

          expect(await loader.listAgents()).toEqual([
            'agent1',
            'agent2',
            'agent3',
            'agent4',
          ]);
          const reloaded = await getFixtureAgentFiles(loader);
          expect(reloaded.agent1).not.toBe(cached.agent1);
          expect(reloaded.agent2).not.toBe(cached.agent2);
          expect(reloaded.agent3).not.toBe(cached.agent3);
          await loader.disposeAll();
        });

        it('reloads every agent when a file in a shared helper directory changes', async () => {
          const loader = new AgentLoader(tempAgentsDir, undefined, true);
          const cached = await getFixtureAgentFiles(loader);
          const buildsBeforeChange = buildCount();

          notifyFileChanged('change', path.join('shared', 'util.ts'));

          const reloaded = await getFixtureAgentFiles(loader);
          expect(reloaded.agent1).not.toBe(cached.agent1);
          expect(reloaded.agent2).not.toBe(cached.agent2);
          expect(reloaded.agent3).not.toBe(cached.agent3);
          expect(buildCount()).toBe(buildsBeforeChange + 3);
          await loader.disposeAll();
        });

        it.each([path.join('agent3', 'README.md'), null])(
          'keeps every agent when the changed file name is %s',
          async (filename) => {
            const loader = new AgentLoader(tempAgentsDir, undefined, true);
            const cached = await getFixtureAgentFiles(loader);
            const buildsBeforeChange = buildCount();

            notifyFileChanged('change', filename);

            expect(await loader.getAgentFile('agent1')).toBe(cached.agent1);
            expect(await loader.getAgentFile('agent2')).toBe(cached.agent2);
            expect(await loader.getAgentFile('agent3')).toBe(cached.agent3);
            expect(buildCount()).toBe(buildsBeforeChange);
            await loader.disposeAll();
          },
        );
      });
    });

    describe('package and module discovery', () => {
      /**
       * Compiles agent files by copying their source, and claims a unique
       * fixture name for entries under `entryDirName` so package entry files
       * such as `index.js` do not collide with other tests.
       */
      function mockCompiledPackageFixture(
        entryDirName: string,
        fixtureName: string,
      ): void {
        (esbuild.build as Mock).mockImplementation(
          async (options: {entryPoints: string[]; outfile: string}) => {
            const entryPoint = options.entryPoints[0];
            claimCompiledFixture(
              entryPoint.includes(entryDirName)
                ? path.join(path.dirname(options.outfile), fixtureName)
                : options.outfile,
            );
            if (entryPoint.includes('agent1.js')) {
              await fs.writeFile(options.outfile, agent1JsContent);
            } else if (entryPoint.includes('agent2.ts')) {
              await fs.writeFile(options.outfile, agent2CjsContentMocked);
            } else if (entryPoint.includes('agent3')) {
              await fs.writeFile(options.outfile, agent3JsContent);
            } else {
              const content = await fs.readFile(entryPoint, 'utf8');
              await fs.writeFile(options.outfile, content);
            }
          },
        );
      }

      it('loads a root agent exported from a single module file', async () => {
        const moduleCode = `
          const {BaseAgent} = require('@google/adk');
          class ModuleAgent extends BaseAgent {
            constructor() {
              super({name: 'module_agent'});
            }
          }
          exports.rootAgent = new ModuleAgent();
        `;
        await fs.writeFile(
          path.join(tempAgentsDir, 'module_agent.js'),
          moduleCode,
        );

        const loader = new AgentLoader(tempAgentsDir);
        await using agentFile = await loader.getAgentFile('module_agent');
        const agent = await agentFile.load();

        expect(agent.name).toBe('module_agent');
        await loader.disposeAll();
      });

      it('loads a package whose index file exports rootAgent', async () => {
        const packageDir = path.join(tempAgentsDir, 'package_agent');
        await fs.mkdir(packageDir, {recursive: true});
        const indexCode = `
          const {BaseAgent} = require('@google/adk');
          class PackageAgent extends BaseAgent {
            constructor() {
              super({name: 'package_agent'});
            }
          }
          exports.rootAgent = new PackageAgent();
        `;
        await fs.writeFile(path.join(packageDir, 'index.js'), indexCode);
        mockCompiledPackageFixture('package_agent', 'package_agent_index.cjs');

        const loader = new AgentLoader(tempAgentsDir);
        await using agentFile = await loader.getAgentFile('package_agent');
        const agent = await agentFile.load();

        expect(agent.name).toBe('package_agent');
        await loader.disposeAll();
      });

      it('loads a package whose agent file exports rootAgent', async () => {
        const modDir = path.join(tempAgentsDir, 'modular_agent');
        await fs.mkdir(modDir, {recursive: true});
        const modCode = `
          const {BaseAgent} = require('@google/adk');
          class ModularAgent extends BaseAgent {
            constructor() {
              super({name: 'modular_agent'});
            }
          }
          exports.rootAgent = new ModularAgent();
        `;
        await fs.writeFile(path.join(modDir, 'agent.js'), modCode);
        mockCompiledPackageFixture('modular_agent', 'modular_agent_file.cjs');

        const loader = new AgentLoader(tempAgentsDir);
        await using agentFile = await loader.getAgentFile('modular_agent');
        const agent = await agentFile.load();

        expect(agent.name).toBe('modular_agent');
        await loader.disposeAll();
      });

      it('returns the same agent instance when loading an agent twice', async () => {
        const cachedCode = `
          const {BaseAgent} = require('@google/adk');
          class CachedAgent extends BaseAgent {
            constructor() {
              super({name: 'cached_agent'});
            }
          }
          exports.rootAgent = new CachedAgent();
        `;
        await fs.writeFile(
          path.join(tempAgentsDir, 'cached_agent.js'),
          cachedCode,
        );

        const loader = new AgentLoader(tempAgentsDir);
        const firstFile = await loader.getAgentFile('cached_agent');
        const first = await firstFile.load();
        const secondFile = await loader.getAgentFile('cached_agent');
        const second = await secondFile.load();

        expect(first).toBe(second);
        await loader.disposeAll();
      });

      it('loads the agent .env file before evaluating the agent module', async () => {
        const envDir = path.join(tempAgentsDir, 'env_agent');
        await fs.mkdir(envDir, {recursive: true});
        await fs.writeFile(
          path.join(envDir, '.env'),
          'AGENT_LOADER_ENV_CONFIG=production\nAGENT_LOADER_ENV_SECRET=secret_123\n',
        );
        const envAgentCode = `
          const {BaseAgent} = require('@google/adk');
          class EnvAgent extends BaseAgent {
            constructor() {
              super({
                name: 'env_agent',
                description: process.env.AGENT_LOADER_ENV_CONFIG || 'default',
              });
            }
          }
          exports.rootAgent = new EnvAgent();
        `;
        await fs.writeFile(path.join(envDir, 'index.js'), envAgentCode);
        mockCompiledPackageFixture('env_agent', 'env_agent_index.cjs');

        try {
          const loader = new AgentLoader(tempAgentsDir);
          await using agentFile = await loader.getAgentFile('env_agent');
          const agent = await agentFile.load();

          expect(agent.name).toBe('env_agent');
          expect((agent as {description?: string}).description).toBe(
            'production',
          );
          expect(process.env['AGENT_LOADER_ENV_SECRET']).toBe('secret_123');
          await loader.disposeAll();
        } finally {
          delete process.env['AGENT_LOADER_ENV_CONFIG'];
          delete process.env['AGENT_LOADER_ENV_SECRET'];
        }
      });

      it('serializes .env loading and module evaluation across agents', async () => {
        const firstDir = path.join(tempAgentsDir, 'env_first');
        const secondDir = path.join(tempAgentsDir, 'env_second');
        await fs.mkdir(firstDir, {recursive: true});
        await fs.mkdir(secondDir, {recursive: true});
        await fs.writeFile(
          path.join(firstDir, '.env'),
          'SHARED_AGENT_KEY=from_first\n',
        );
        await fs.writeFile(
          path.join(secondDir, '.env'),
          'SHARED_AGENT_KEY=from_second\n',
        );
        const makeEnvReadingAgent = (name: string) => `
          const {BaseAgent} = require('@google/adk');
          class ScopedEnvAgent extends BaseAgent {
            constructor() {
              super({
                name: '${name}',
                description: process.env.SHARED_AGENT_KEY || 'missing',
              });
            }
          }
          exports.rootAgent = new ScopedEnvAgent();
        `;
        await fs.writeFile(
          path.join(firstDir, 'agent.js'),
          makeEnvReadingAgent('env_first'),
        );
        await fs.writeFile(
          path.join(secondDir, 'agent.js'),
          makeEnvReadingAgent('env_second'),
        );
        (esbuild.build as Mock).mockImplementation(
          async (options: {entryPoints: string[]; outfile: string}) => {
            const entryPoint = options.entryPoints[0];
            const tag = entryPoint.includes('env_first')
              ? 'env_first_agent.cjs'
              : entryPoint.includes('env_second')
                ? 'env_second_agent.cjs'
                : path.basename(options.outfile);
            claimCompiledFixture(path.join(path.dirname(options.outfile), tag));
            if (entryPoint.includes('agent1.js')) {
              await fs.writeFile(options.outfile, agent1JsContent);
            } else if (entryPoint.includes('agent2.ts')) {
              await fs.writeFile(options.outfile, agent2CjsContentMocked);
            } else if (entryPoint.includes('agent3')) {
              await fs.writeFile(options.outfile, agent3JsContent);
            } else {
              const content = await fs.readFile(entryPoint, 'utf8');
              await fs.writeFile(options.outfile, content);
            }
          },
        );

        try {
          const loader = new AgentLoader(tempAgentsDir);
          await using firstFile = await loader.getAgentFile('env_first');
          await using secondFile = await loader.getAgentFile('env_second');
          const first = await firstFile.load();
          const second = await secondFile.load();

          expect((first as {description?: string}).description).toBe(
            'from_first',
          );
          expect((second as {description?: string}).description).toBe(
            'from_second',
          );
          await loader.disposeAll();
        } finally {
          delete process.env['SHARED_AGENT_KEY'];
        }
      });

      it('loads several different agents from one loader', async () => {
        const makeAgentCode = (name: string) => `
          const {BaseAgent} = require('@google/adk');
          class MultiAgent extends BaseAgent {
            constructor() {
              super({name: '${name}'});
            }
          }
          exports.rootAgent = new MultiAgent();
        `;
        await fs.writeFile(
          path.join(tempAgentsDir, 'agent_one.js'),
          makeAgentCode('agent_one'),
        );
        await fs.writeFile(
          path.join(tempAgentsDir, 'agent_two.js'),
          makeAgentCode('agent_two'),
        );

        const loader = new AgentLoader(tempAgentsDir);
        await using firstFile = await loader.getAgentFile('agent_one');
        await using secondFile = await loader.getAgentFile('agent_two');
        const first = await firstFile.load();
        const second = await secondFile.load();

        expect(first.name).toBe('agent_one');
        expect(second.name).toBe('agent_two');
        expect(first).not.toBe(second);
        await loader.disposeAll();
      });

      it('rejects with a not found error for an unknown agent', async () => {
        const loader = new AgentLoader(tempAgentsDir);

        await expect(loader.getAgentFile('nonexistent_agent')).rejects.toThrow(
          /Agent 'nonexistent_agent' not found/,
        );
        await loader.disposeAll();
      });

      it('rejects when the agent file exports no root agent', async () => {
        await fs.writeFile(
          path.join(tempAgentsDir, 'no_root_agent.js'),
          'exports.unrelated = 42;',
        );
        mockCompiledOutput('exports.unrelated = 42;');

        const agentFile = new AgentFile(
          path.join(tempAgentsDir, 'no_root_agent.js'),
        );
        await expect(agentFile.load()).rejects.toThrow(
          /No @google\/adk BaseAgent or Workflow instance found/,
        );

        const loader = new AgentLoader(tempAgentsDir);
        await expect(loader.getAgentFile('no_root_agent')).rejects.toThrow(
          /Agent 'no_root_agent' not found/,
        );
        await loader.disposeAll();
      });

      it('prefers a top-level module file over a subdirectory with the same name', async () => {
        const agentName = 'order_test_agent';
        const moduleCode = `
          const {BaseAgent} = require('@google/adk');
          class ModuleAgent extends BaseAgent {
            constructor() {
              super({name: '${agentName}_module_version'});
            }
          }
          exports.rootAgent = new ModuleAgent();
        `;
        const submoduleCode = `
          const {BaseAgent} = require('@google/adk');
          class SubmoduleAgent extends BaseAgent {
            constructor() {
              super({name: '${agentName}_submodule_version'});
            }
          }
          exports.rootAgent = new SubmoduleAgent();
        `;

        const subDir = path.join(tempAgentsDir, agentName);
        await fs.mkdir(subDir, {recursive: true});
        await fs.writeFile(path.join(subDir, 'agent.js'), submoduleCode);
        await fs.writeFile(
          path.join(tempAgentsDir, `${agentName}.js`),
          moduleCode,
        );
        mockCompiledPackageFixture(
          subDir,
          'order_test_agent_submodule_file.cjs',
        );

        const loader = new AgentLoader(tempAgentsDir);
        const agentFile = await loader.getAgentFile(agentName);
        await using _lease = agentFile.retain();
        const agent = await agentFile.load();

        expect(agent.name).toBe(`${agentName}_module_version`);
        await loader.disposeAll();
      });

      it('falls back to the subdirectory when a same-named top-level file exports no root agent', async () => {
        const agentName = 'fallback_order_agent';
        const helperFileCode = `exports.helperValue = 123;`;
        const submoduleCode = `
          const {BaseAgent} = require('@google/adk');
          class FallbackSubmoduleAgent extends BaseAgent {
            constructor() {
              super({name: '${agentName}_from_subdir'});
            }
          }
          exports.rootAgent = new FallbackSubmoduleAgent();
        `;

        await fs.writeFile(
          path.join(tempAgentsDir, `${agentName}.js`),
          helperFileCode,
        );
        const subDir = path.join(tempAgentsDir, agentName);
        await fs.mkdir(subDir, {recursive: true});
        await fs.writeFile(path.join(subDir, 'agent.js'), submoduleCode);
        mockCompiledPackageFixture(subDir, 'fallback_order_agent_subdir.cjs');

        const loader = new AgentLoader(tempAgentsDir);
        const agentFile = await loader.getAgentFile(agentName);
        await using _lease = agentFile.retain();
        const agent = await agentFile.load();

        expect(agent.name).toBe(`${agentName}_from_subdir`);
        await loader.disposeAll();
      });

      it('surfaces an internal module not found error when an agent imports a missing dependency', async () => {
        const agentName = 'importer_agent';
        const importerCode = `
          require('non_existent_internal_module_xyz');
        `;
        await fs.writeFile(
          path.join(tempAgentsDir, `${agentName}.js`),
          importerCode,
        );

        const loader = new AgentLoader(tempAgentsDir);
        await expect(loader.getAgentFile(agentName)).rejects.toThrow(
          /Agent 'importer_agent' failed to load[\s\S]*Cannot find module 'non_existent_internal_module_xyz'/,
        );
        await loader.disposeAll();
      });

      it('surfaces a syntax error thrown while evaluating an agent module', async () => {
        const agentName = 'syntax_error_agent';
        const badSyntaxCode = `
          this is not valid javascript syntax {{{
        `;
        await fs.writeFile(
          path.join(tempAgentsDir, `${agentName}.js`),
          badSyntaxCode,
        );

        const loader = new AgentLoader(tempAgentsDir);
        await expect(loader.getAgentFile(agentName)).rejects.toThrow(
          /Agent 'syntax_error_agent' failed to load/,
        );
        await loader.disposeAll();
      });

      // reference: test_agent_internal_name_error
      it('surfaces a runtime reference error thrown while evaluating an agent module', async () => {
        const agentName = 'name_error_agent';
        const badReferenceCode = `
          export const rootAgent = non_existing_variable_name;
        `;
        await fs.writeFile(
          path.join(tempAgentsDir, `${agentName}.js`),
          badReferenceCode,
        );

        const loader = new AgentLoader(tempAgentsDir);
        await expect(loader.getAgentFile(agentName)).rejects.toThrow(
          /Agent 'name_error_agent' failed to load[\s\S]*non_existing_variable_name is not defined/,
        );
        await loader.disposeAll();
      });

      it('surfaces descriptive error message when evaluating an agent throws a non-Error object', async () => {
        const agentName = 'custom_thrown_agent';
        const throwObjectCode = `
          throw {code: 'CUSTOM_FAIL', reason: 'failed initialization'};
        `;
        await fs.writeFile(
          path.join(tempAgentsDir, `${agentName}.js`),
          throwObjectCode,
        );

        const loader = new AgentLoader(tempAgentsDir);
        await expect(loader.getAgentFile(agentName)).rejects.toThrow(
          /Agent 'custom_thrown_agent' failed to load[\s\S]*CUSTOM_FAIL/,
        );
        await loader.disposeAll();
      });

      it('surfaces error message when evaluating an agent throws a circular non-serializable object', async () => {
        const agentName = 'circular_thrown_agent';
        const throwCircularCode = `
          const circular = {name: 'circular'};
          circular.self = circular;
          throw circular;
        `;
        await fs.writeFile(
          path.join(tempAgentsDir, `${agentName}.js`),
          throwCircularCode,
        );

        const loader = new AgentLoader(tempAgentsDir);
        await expect(loader.getAgentFile(agentName)).rejects.toThrow(
          /Agent 'circular_thrown_agent' failed to load/,
        );
        await loader.disposeAll();
      });
    });
  });

  describe('compiled fixture collision guard', () => {
    it('rejects a second compile to a fixture name another test already used', async () => {
      const agentPath = path.join(tempAgentsDir, 'guard_duplicate.js');
      await fs.writeFile(agentPath, agent1JsContent);
      mockCompiledOutput(agent1JsContent);

      const first = new AgentFile(agentPath);
      await first.load();

      const second = new AgentFile(agentPath);
      await expect(second.load()).rejects.toThrow(
        /Compiled fixture 'guard_duplicate\.cjs' was already produced/,
      );

      await first.dispose();
    });
  });
});
