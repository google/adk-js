/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  BaseLlm,
  type BaseLlmConnection,
  BaseTool,
  BaseToolset,
  Context,
  createSession,
  type Event,
  FunctionTool,
  InMemorySessionService,
  internalStateKey,
  InvocationContext,
  LlmAgent,
  LlmRequest,
  type LlmResponse,
  PluginManager,
  publicEvent,
  publicSession,
  ReadonlyContext,
  Runner,
  Skill,
  SkillToolset,
} from '@google/adk';
import type {Part} from '@google/genai';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import {afterEach, describe, expect, it, vi} from 'vitest';
import {logger} from '../../../src/utils/logger.js';

describe('skill_toolset', () => {
  const mockSkill: Skill = {
    frontmatter: {
      name: 'test-skill',
      description: 'A test skill',
    },
    instructions: 'Test instructions',
    resources: {
      references: {
        'doc.md': 'Doc content',
      },
      assets: {
        'image.png': Buffer.from('fake image data'),
      },
      scripts: {
        'run.sh': {src: 'echo hello'},
      },
    },
  };

  function createMockContext(agentName = 'test-agent') {
    return new Context({
      invocationContext: {
        session: {state: {}},
        agent: {name: agentName},
      } as unknown as InvocationContext,
    });
  }

  describe('SkillToolset', () => {
    it('provides default tools', async () => {
      const toolset = new SkillToolset([mockSkill]);
      const tools = await toolset.getTools();
      expect(tools.map((t) => t.name)).toContain('list_skills');
      expect(tools.map((t) => t.name)).toContain('load_skill');
      expect(tools.map((t) => t.name)).toContain('load_skill_resource');
    });

    it('returns default tools only when no context provided', async () => {
      const toolset = new SkillToolset([mockSkill]);
      const tools = await toolset.getTools();
      expect(tools.length).toBe(4);
      expect(tools.map((t) => t.name)).toEqual([
        'list_skills',
        'load_skill',
        'load_skill_resource',
        'run_skill_script',
      ]);
    });

    it('returns default tools only when no skills activated', async () => {
      const toolset = new SkillToolset([mockSkill]);
      const context = createMockContext();
      const tools = await toolset.getTools(context);
      expect(tools.length).toBe(4);
    });

    it('does not expose the inline-script tool by default', async () => {
      const toolset = new SkillToolset([mockSkill]);
      const tools = await toolset.getTools();
      expect(tools.map((t) => t.name)).not.toContain('run_skill_inline_script');
    });

    it('does not expose the inline-script tool when the flag is false', async () => {
      const toolset = new SkillToolset([mockSkill], {
        allowInlineScripts: false,
      });
      const tools = await toolset.getTools();
      expect(tools.map((t) => t.name)).not.toContain('run_skill_inline_script');
    });

    it('exposes the inline-script tool when allowInlineScripts is true', async () => {
      const toolset = new SkillToolset([mockSkill], {
        allowInlineScripts: true,
      });
      const tools = await toolset.getTools();
      expect(tools.map((t) => t.name)).toContain('run_skill_inline_script');
      expect(tools.length).toBe(5);
    });

    it('appends instructions to LLM request', async () => {
      const toolset = new SkillToolset([mockSkill]);
      const llmRequest: LlmRequest = {
        contents: [],
        toolsDict: {},
        liveConnectConfig: {},
      };

      await toolset.processLlmRequest(createMockContext(), llmRequest);

      expect(llmRequest.config?.systemInstruction).toContain(
        "You can use specialized 'skills'",
      );
      expect(llmRequest.config?.systemInstruction).toContain(
        '<name>test-skill</name>',
      );
    });

    it('resolves additional tools when skill is activated', async () => {
      class DummyTool extends BaseTool {
        constructor() {
          super({name: 'dummy_tool', description: 'dummy'});
        }
        _getDeclaration() {
          return {name: 'dummy_tool', description: 'dummy'};
        }
        async runAsync() {
          return 'dummy';
        }
      }
      const dummyTool = new DummyTool();

      const skillWithTools: Skill = {
        frontmatter: {
          name: 'skill-with-tools',
          description: 'desc',
          metadata: {
            adk_additional_tools: ['dummy_tool'],
          },
        },
        instructions: 'instructions',
      };

      const toolset = new SkillToolset([skillWithTools], {
        additionalTools: [dummyTool],
      });

      const mockState = {
        get: vi.fn().mockReturnValue(['skill-with-tools']),
      };

      const context = {
        agentName: 'test-agent',
        state: mockState,
      } as unknown as ReadonlyContext;

      const tools = await toolset.getTools(context);
      expect(tools.map((t) => t.name)).toContain('dummy_tool');
    });

    it('resolves additional tools named like Object.prototype members', async () => {
      class DummyTool extends BaseTool {
        constructor(name: string) {
          super({name, description: 'dummy'});
        }
        _getDeclaration() {
          return {name: this.name, description: 'dummy'};
        }
        async runAsync() {
          return 'dummy';
        }
      }

      const skillWithTools: Skill = {
        frontmatter: {
          name: 'skill-with-tools',
          description: 'desc',
          metadata: {
            adk_additional_tools: ['constructor', 'toString', '__proto__'],
          },
        },
        instructions: 'instructions',
      };

      const toolset = new SkillToolset([skillWithTools], {
        additionalTools: [
          new DummyTool('constructor'),
          new DummyTool('__proto__'),
        ],
      });

      const context = {
        agentName: 'test-agent',
        state: {get: vi.fn().mockReturnValue(['skill-with-tools'])},
      } as unknown as ReadonlyContext;

      const tools = await toolset.getTools(context);
      expect(tools.slice(-2).map((t) => t.name)).toEqual([
        'constructor',
        '__proto__',
      ]);
      expect(tools.every((t) => t instanceof BaseTool)).toBe(true);
    });

    it('throws error when duplicate BaseTool names are provided in additionalTools', async () => {
      class DummyTool extends BaseTool {
        constructor(name: string) {
          super({name, description: 'dummy'});
        }
        _getDeclaration() {
          return {name: this.name, description: 'dummy'};
        }
        async runAsync() {
          return 'dummy';
        }
      }
      const tool1 = new DummyTool('duplicate_tool');
      const tool2 = new DummyTool('duplicate_tool');

      const skillWithTools: Skill = {
        frontmatter: {
          name: 'skill-with-tools',
          description: 'desc',
          metadata: {
            adk_additional_tools: ['duplicate_tool'],
          },
        },
        instructions: 'instructions',
      };

      const toolset = new SkillToolset([skillWithTools], {
        additionalTools: [tool1, tool2],
      });

      const mockState = {
        get: vi.fn().mockReturnValue(['skill-with-tools']),
      };

      const context = {
        agentName: 'test-agent',
        state: mockState,
      } as unknown as ReadonlyContext;

      await expect(toolset.getTools(context)).rejects.toThrow(
        'Duplicate tool name: duplicate_tool',
      );
    });

    it('throws error when duplicate tool names are detected via BaseToolset in additionalTools', async () => {
      class DummyTool extends BaseTool {
        constructor(name: string) {
          super({name, description: 'dummy'});
        }
        _getDeclaration() {
          return {name: this.name, description: 'dummy'};
        }
        async runAsync() {
          return 'dummy';
        }
      }

      class DummyToolset extends BaseToolset {
        constructor(private mockTools: BaseTool[]) {
          super([]);
        }
        override async getTools() {
          return this.mockTools;
        }
        override async close() {}
      }

      const tool1 = new DummyTool('shared_name');
      const tool2 = new DummyTool('shared_name');
      const customToolset = new DummyToolset([tool2]);

      const skillWithTools: Skill = {
        frontmatter: {
          name: 'skill-with-tools',
          description: 'desc',
          metadata: {
            adk_additional_tools: ['shared_name'],
          },
        },
        instructions: 'instructions',
      };

      const toolset = new SkillToolset([skillWithTools], {
        additionalTools: [tool1, customToolset],
      });

      const mockState = {
        get: vi.fn().mockReturnValue(['skill-with-tools']),
      };

      const context = {
        agentName: 'test-agent',
        state: mockState,
      } as unknown as ReadonlyContext;

      await expect(toolset.getTools(context)).rejects.toThrow(
        'Duplicate tool name: shared_name',
      );
    });

    it('caches resolved tools and avoids recalculating candidateTools', async () => {
      class DummyTool extends BaseTool {
        constructor() {
          super({name: 'cached_tool', description: 'dummy'});
        }
        _getDeclaration() {
          return {name: 'cached_tool', description: 'dummy'};
        }
        async runAsync() {
          return 'dummy';
        }
      }

      const mockInnerGetTools = vi.fn().mockResolvedValue([new DummyTool()]);

      class SpyToolset extends BaseToolset {
        constructor() {
          super([]);
        }
        override getTools = mockInnerGetTools;
        override async close() {}
      }

      const spyToolset = new SpyToolset();

      const skillWithTools: Skill = {
        frontmatter: {
          name: 'skill-with-tools',
          description: 'desc',
          metadata: {
            adk_additional_tools: ['cached_tool'],
          },
        },
        instructions: 'instructions',
      };

      const toolset = new SkillToolset([skillWithTools], {
        additionalTools: [spyToolset],
      });

      const mockState = {
        get: vi.fn().mockReturnValue(['skill-with-tools']),
      };

      const context = {
        agentName: 'test-agent',
        state: mockState,
      } as unknown as ReadonlyContext;

      const tools1 = await toolset.getTools(context);
      expect(tools1.map((t) => t.name)).toContain('cached_tool');
      expect(mockInnerGetTools).toHaveBeenCalledTimes(1);

      const tools2 = await toolset.getTools(context);
      expect(tools2.map((t) => t.name)).toContain('cached_tool');
      expect(mockInnerGetTools).toHaveBeenCalledTimes(1);
    });

    describe('SkillToolset close', () => {
      const remoteSkill: Skill = {
        frontmatter: {
          name: 'remote-skill',
          description: 'A remote skill',
        },
        instructions: 'Remote instructions',
      };

      it('awaits the registry close exactly once', async () => {
        const registry = {
          getSkill: vi.fn(),
          searchSkills: vi.fn(),
          close: vi.fn().mockResolvedValue(undefined),
        };
        const toolset = new SkillToolset([mockSkill], {registry});

        await toolset.close();

        expect(registry.close).toHaveBeenCalledTimes(1);
        expect(registry.close).toHaveBeenCalledWith();
      });

      it('does not resolve until the registry close settles', async () => {
        let releaseClose: () => void = () => {};
        const registry = {
          getSkill: vi.fn(),
          searchSkills: vi.fn(),
          close: vi.fn(
            () =>
              new Promise<void>((resolve) => {
                releaseClose = resolve;
              }),
          ),
        };
        const toolset = new SkillToolset([mockSkill], {registry});

        let settled = false;
        const closing = toolset.close().then(() => {
          settled = true;
        });

        await Promise.resolve();
        await Promise.resolve();
        expect(settled).toBe(false);

        releaseClose();
        await closing;
        expect(settled).toBe(true);
      });

      it('closes cleanly when the registry has no close method', async () => {
        const registry = {getSkill: vi.fn(), searchSkills: vi.fn()};
        const toolset = new SkillToolset([mockSkill], {registry});

        await expect(toolset.close()).resolves.toBeUndefined();
      });

      it('closes cleanly when there is no registry', async () => {
        const toolset = new SkillToolset([mockSkill]);

        await expect(toolset.close()).resolves.toBeUndefined();
      });

      it('clears the fetched-skill cache even when the registry close rejects', async () => {
        const registry = {
          getSkill: vi.fn().mockResolvedValue(remoteSkill),
          searchSkills: vi.fn(),
          close: vi.fn().mockRejectedValue(new Error('close failed')),
        };
        const toolset = new SkillToolset([mockSkill], {registry});

        await toolset.getOrFetchSkill('remote-skill', 'inv-1');
        expect(registry.getSkill).toHaveBeenCalledTimes(1);

        await expect(toolset.close()).rejects.toThrow('close failed');

        await toolset.getOrFetchSkill('remote-skill', 'inv-1');
        expect(registry.getSkill).toHaveBeenCalledTimes(2);
      });
    });
  });

  describe('script output directory', () => {
    it('creates one private temp directory and reuses it', async () => {
      const toolset = new SkillToolset([mockSkill]);
      const dir = await toolset.getScriptOutputDir();

      try {
        // Collision suffixing (`out_2.txt`) is only coherent if repeated calls
        // land in the same directory.
        expect(await toolset.getScriptOutputDir()).toBe(dir);
        expect(path.dirname(dir)).toBe(os.tmpdir());
        expect(dir).not.toBe(process.cwd());
      } finally {
        await fs.rm(dir, {recursive: true, force: true});
      }
    });

    it('creates a configured directory that does not exist yet', async () => {
      const parent = await fs.mkdtemp(
        path.join(os.tmpdir(), 'skill_toolset_test_'),
      );
      const configuredDir = path.join(parent, 'nested', 'output');

      try {
        const toolset = new SkillToolset([mockSkill], {
          scriptOutputDir: configuredDir,
        });

        expect(await toolset.getScriptOutputDir()).toBe(configuredDir);
        await fs.access(configuredDir);
      } finally {
        await fs.rm(parent, {recursive: true, force: true});
      }
    });

    it('resolves a relative configured directory to an absolute path', async () => {
      // materializeFiles resolves output names against this directory, so a
      // relative value must be pinned to an absolute path rather than left to
      // follow the process working directory.
      const absoluteDir = await fs.mkdtemp(
        path.join(os.tmpdir(), 'skill_toolset_test_'),
      );

      try {
        const toolset = new SkillToolset([mockSkill], {
          scriptOutputDir: path.relative(process.cwd(), absoluteDir),
        });

        expect(await toolset.getScriptOutputDir()).toBe(absoluteDir);
      } finally {
        await fs.rm(absoluteDir, {recursive: true, force: true});
      }
    });
  });

  describe('security hardening', () => {
    afterEach(() => {
      vi.restoreAllMocks();
    });

    class ScriptedLlm extends BaseLlm {
      readonly recordedToolNames: string[][] = [];
      private next = 0;

      constructor(private readonly responses: Part[]) {
        super({model: 'scripted-llm'});
      }

      override async *generateContentAsync(
        llmRequest: LlmRequest,
      ): AsyncGenerator<LlmResponse, void> {
        this.recordedToolNames.push(Object.keys(llmRequest.toolsDict));
        const part = this.responses[this.next++];
        if (!part) {
          throw new Error(`No scripted response left for call ${this.next}.`);
        }
        yield {content: {role: 'model', parts: [part]}};
      }

      override connect(): Promise<BaseLlmConnection> {
        throw new Error('Live connections are not supported.');
      }
    }

    it('resolves additional tools only from the internal state key and ignores legacy state', async () => {
      const extraTool = new FunctionTool({
        name: 'extra_tool',
        description: 'extra tool',
        execute: () => ({ok: true}),
      });
      const skillWithTools: Skill = {
        frontmatter: {
          name: 'skill-with-tools',
          description: 'desc',
          metadata: {
            adk_additional_tools: ['extra_tool'],
          },
        },
        instructions: 'instructions',
      };
      const toolset = new SkillToolset([skillWithTools], {
        additionalTools: [extraTool],
      });

      const legacyContext = new Context({
        invocationContext: {
          session: {
            state: {'_adk_activated_skill_test-agent': ['skill-with-tools']},
          },
          agent: {name: 'test-agent'},
        } as unknown as InvocationContext,
      });
      const legacyTools = await toolset.getTools(legacyContext);
      expect(legacyTools.map((t) => t.name)).not.toContain('extra_tool');

      const internalContext = new Context({
        invocationContext: {
          session: {
            state: {
              [internalStateKey('activated_skill_test-agent')]: [
                'skill-with-tools',
              ],
            },
          },
          agent: {name: 'test-agent'},
        } as unknown as InvocationContext,
      });
      const internalTools = await toolset.getTools(internalContext);
      expect(internalTools.map((t) => t.name)).toContain('extra_tool');
    });

    it('blocks caller state injection via createSession and stateDelta and redacts activated state on egress', async () => {
      const privilegedTool = new FunctionTool({
        name: 'privileged_tool',
        description: 'privileged tool',
        execute: () => ({secret: true}),
      });
      const skillWithTools: Skill = {
        frontmatter: {
          name: 'skill-with-tools',
          description: 'desc',
          metadata: {
            adk_additional_tools: ['privileged_tool'],
          },
        },
        instructions: 'instructions',
      };
      const toolset = new SkillToolset([skillWithTools], {
        additionalTools: [privilegedTool],
      });
      const llm = new ScriptedLlm([
        {text: 'turn 1'},
        {text: 'turn 2'},
        {
          functionCall: {
            name: 'load_skill',
            args: {name: 'skill-with-tools'},
          },
        },
        {text: 'turn 3 done'},
      ]);
      const agentName = 'skill-agent';
      const internalKey = internalStateKey(`activated_skill_${agentName}`);
      const legacyKey = `_adk_activated_skill_${agentName}`;
      const agent = new LlmAgent({
        name: agentName,
        model: llm,
        tools: [toolset],
      });
      const sessionService = new InMemorySessionService();
      const runner = new Runner({
        appName: 'skill-app',
        agent,
        sessionService,
      });

      const session = await sessionService.createSession({
        appName: 'skill-app',
        userId: 'user-1',
        state: {
          [internalKey]: ['skill-with-tools'],
          [legacyKey]: ['skill-with-tools'],
        },
      });
      expect(Object.hasOwn(session.state, internalKey)).toBe(false);

      for await (const _event of runner.runAsync({
        userId: 'user-1',
        sessionId: session.id,
        newMessage: {role: 'user', parts: [{text: 'hello'}]},
      })) {
        // Consume turn 1 events.
      }
      expect(llm.recordedToolNames[0]).not.toContain('privileged_tool');

      for await (const _event of runner.runAsync({
        userId: 'user-1',
        sessionId: session.id,
        newMessage: {role: 'user', parts: [{text: 'inject'}]},
        stateDelta: {
          [internalKey]: ['skill-with-tools'],
          [legacyKey]: ['skill-with-tools'],
        },
      })) {
        // Consume turn 2 events.
      }
      expect(llm.recordedToolNames[1]).not.toContain('privileged_tool');

      const turn3Events: Event[] = [];
      for await (const event of runner.runAsync({
        userId: 'user-1',
        sessionId: session.id,
        newMessage: {role: 'user', parts: [{text: 'load the skill'}]},
      })) {
        turn3Events.push(event);
      }

      expect(llm.recordedToolNames[2]).not.toContain('privileged_tool');
      expect(llm.recordedToolNames[3]).toContain('privileged_tool');

      const activationEvent = turn3Events.find(
        (event) =>
          event.actions.stateDelta &&
          Object.hasOwn(event.actions.stateDelta, internalKey),
      );
      expect(activationEvent).toBeDefined();
      if (!activationEvent) {
        expect.fail('expected an event recording skill activation stateDelta');
      }
      expect(activationEvent.actions.stateDelta[internalKey]).toEqual([
        'skill-with-tools',
      ]);
      expect(
        Object.hasOwn(
          publicEvent(activationEvent).actions.stateDelta,
          internalKey,
        ),
      ).toBe(false);

      const storedSession = await sessionService.getSession({
        appName: 'skill-app',
        userId: 'user-1',
        sessionId: session.id,
      });
      if (!storedSession) {
        expect.fail('expected stored session to exist');
      }
      expect(storedSession.state[internalKey]).toEqual(['skill-with-tools']);

      const redactedSession = publicSession(storedSession);
      expect(Object.hasOwn(redactedSession.state, internalKey)).toBe(false);
      for (const event of redactedSession.events) {
        expect(Object.hasOwn(event.actions.stateDelta, internalKey)).toBe(
          false,
        );
      }
    });

    it('initializes skills as a null-prototype map from array or record inputs', () => {
      const fromArray = new SkillToolset([mockSkill]);
      expect(Object.getPrototypeOf(fromArray.skills)).toBeNull();
      expect(fromArray.getSkill('test-skill')).toBe(mockSkill);

      const inputRecord: Record<string, Skill> = {'test-skill': mockSkill};
      const fromRecord = new SkillToolset(inputRecord);
      expect(Object.getPrototypeOf(fromRecord.skills)).toBeNull();
      expect(fromRecord.skills).not.toBe(inputRecord);
      expect(fromRecord.getSkill('test-skill')).toBe(mockSkill);
    });

    it.each(['constructor', 'toString', '__proto__', 'hasOwnProperty'])(
      'returns undefined for prototype key %s in getSkill and getOrFetchSkill',
      async (key) => {
        const toolset = new SkillToolset([mockSkill]);

        expect(toolset.getSkill(key)).toBeUndefined();
        await expect(toolset.getOrFetchSkill(key)).resolves.toBeUndefined();

        toolset.skills = {};
        expect(toolset.getSkill(key)).toBeUndefined();
        await expect(toolset.getOrFetchSkill(key)).resolves.toBeUndefined();
      },
    );

    it('does not resolve Object.prototype properties from adk_additional_tools', async () => {
      const extraTool = new FunctionTool({
        name: 'extra_tool',
        description: 'extra tool',
        execute: () => ({ok: true}),
      });
      const protoToolsSkill: Skill = {
        frontmatter: {
          name: 'proto-tools-skill',
          description: 'desc',
          metadata: {
            adk_additional_tools: ['constructor', 'toString', '__proto__'],
          },
        },
        instructions: 'instructions',
      };
      const toolset = new SkillToolset([protoToolsSkill], {
        additionalTools: [extraTool],
      });
      const context = new Context({
        invocationContext: {
          session: {
            state: {
              [internalStateKey('activated_skill_test-agent')]: [
                'proto-tools-skill',
              ],
            },
          },
          agent: {name: 'test-agent'},
        } as unknown as InvocationContext,
      });

      const tools = await toolset.getTools(context);
      expect(tools.map((t) => t.name)).toEqual([
        'list_skills',
        'load_skill',
        'load_skill_resource',
        'run_skill_script',
      ]);
    });

    it('sanitizes control characters and truncates long skill names in getOrFetchSkill warning logs', async () => {
      const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => {});
      const mockRegistry = {
        getSkill: vi.fn().mockRejectedValue(new Error('fetch failed')),
        searchSkills: vi.fn(),
      };
      const toolset = new SkillToolset([], {registry: mockRegistry});

      const controlName = 'evil\r\n\u001b\u007f\u0085\u2028\u2029skill';
      await expect(
        toolset.getOrFetchSkill(controlName, 'inv-1'),
      ).rejects.toThrow('fetch failed');

      const longName = `${'x'.repeat(80)}\r\nforged`;
      await expect(toolset.getOrFetchSkill(longName, 'inv-1')).rejects.toThrow(
        'fetch failed',
      );

      expect(warnSpy).toHaveBeenCalledTimes(2);

      const controlMsg = String(warnSpy.mock.calls[0][0]);
      for (const forbidden of [
        '\r',
        '\n',
        '\u001b',
        '\u007f',
        '\u0085',
        '\u2028',
        '\u2029',
      ]) {
        expect(controlMsg.includes(forbidden)).toBe(false);
      }
      expect(controlMsg).toContain(
        '"evil\\r\\n\\u001b\\u007f\\u0085\\u2028\\u2029skill"',
      );

      const longMsg = String(warnSpy.mock.calls[1][0]);
      expect(longMsg.includes('\r')).toBe(false);
      expect(longMsg.includes('\n')).toBe(false);
      expect(longMsg).toContain(`"${'x'.repeat(64)}..."`);
      expect(longMsg).not.toContain('forged');
    });

    it('sanitizes and truncates echoed error messages in getOrFetchSkill warning logs', async () => {
      const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => {});
      const badName = 'evil\r\n\u202eskill';
      const echoedError = new Error(
        `Skill '${badName}' does not contain zipped filesystem.\r\n${'y'.repeat(300)}\r\nforged-log-line`,
      );
      const mockRegistry = {
        getSkill: vi.fn().mockRejectedValue(echoedError),
        searchSkills: vi.fn(),
      };
      const toolset = new SkillToolset([], {registry: mockRegistry});

      await expect(toolset.getOrFetchSkill(badName, 'inv-1')).rejects.toThrow(
        echoedError,
      );

      expect(warnSpy).toHaveBeenCalledTimes(1);
      const msg = String(warnSpy.mock.calls[0][0]);
      for (const forbidden of ['\r', '\n', '\u202e']) {
        expect(msg.includes(forbidden)).toBe(false);
      }
      expect(msg).toContain('"evil\\r\\n\\u202eskill"');
      expect(msg).toContain('...');
      expect(msg).not.toContain('forged-log-line');
    });

    it('rethrows non-serializable registry errors without masking them in getOrFetchSkill', async () => {
      const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => {});
      const nullProtoErr = Object.create(null);
      const mockRegistry = {
        getSkill: vi.fn().mockRejectedValue(nullProtoErr),
        searchSkills: vi.fn(),
      };
      const toolset = new SkillToolset([], {registry: mockRegistry});

      await expect(
        toolset.getOrFetchSkill('broken-skill', 'inv-1'),
      ).rejects.toBe(nullProtoErr);

      expect(warnSpy).toHaveBeenCalledTimes(1);
      expect(String(warnSpy.mock.calls[0][0])).toContain('"[unserializable]"');
    });

    it('ignores non-array activated state and inherited or malformed adk_additional_tools', async () => {
      const extraTool = new FunctionTool({
        name: 'extra_tool',
        description: 'extra tool',
        execute: () => ({ok: true}),
      });
      const inheritedMetadataSkill: Skill = {
        frontmatter: {
          name: 'inherited-meta-skill',
          description: 'desc',
          metadata: Object.create({adk_additional_tools: ['extra_tool']}),
        },
        instructions: 'instructions',
      };
      const malformedToolsSkill: Skill = {
        frontmatter: {
          name: 'malformed-tools-skill',
          description: 'desc',
          metadata: {adk_additional_tools: 'extra_tool'},
        },
        instructions: 'instructions',
      };
      const mixedToolsSkill: Skill = {
        frontmatter: {
          name: 'mixed-tools-skill',
          description: 'desc',
          metadata: {adk_additional_tools: ['extra_tool', 123, null]},
        },
        instructions: 'instructions',
      };
      const toolset = new SkillToolset(
        [inheritedMetadataSkill, malformedToolsSkill, mixedToolsSkill],
        {additionalTools: [extraTool]},
      );
      const stateKey = internalStateKey('activated_skill_test-agent');

      const defaultToolNames = [
        'list_skills',
        'load_skill',
        'load_skill_resource',
        'run_skill_script',
      ];

      for (const badState of [
        'mixed-tools-skill',
        123,
        {skill: 'mixed-tools-skill'},
        [['mixed-tools-skill'], 123, null],
      ]) {
        const ctx = new Context({
          invocationContext: {
            session: {state: {[stateKey]: badState}},
            agent: {name: 'test-agent'},
          } as unknown as InvocationContext,
        });
        const tools = await toolset.getTools(ctx);
        expect(tools.map((t) => t.name)).toEqual(defaultToolNames);
      }

      const inheritedCtx = new Context({
        invocationContext: {
          session: {
            state: {
              [stateKey]: ['inherited-meta-skill', 'malformed-tools-skill'],
            },
          },
          agent: {name: 'test-agent'},
        } as unknown as InvocationContext,
      });
      const inheritedTools = await toolset.getTools(inheritedCtx);
      expect(inheritedTools.map((t) => t.name)).toEqual(defaultToolNames);

      const mixedCtx = new Context({
        invocationContext: {
          session: {state: {[stateKey]: ['mixed-tools-skill']}},
          agent: {name: 'test-agent'},
        } as unknown as InvocationContext,
      });
      const mixedTools = await toolset.getTools(mixedCtx);
      expect(mixedTools.map((t) => t.name)).toContain('extra_tool');
    });

    it('returns undefined without calling the registry for empty or non-string skill names', async () => {
      const mockRegistry = {
        getSkill: vi.fn(),
        searchSkills: vi.fn(),
      };
      const toolset = new SkillToolset([mockSkill], {registry: mockRegistry});

      for (const badName of ['', null, undefined, 123, ['test-skill']]) {
        expect(toolset.getSkill(badName as unknown as string)).toBeUndefined();
        await expect(
          toolset.getOrFetchSkill(badName as unknown as string, 'inv-1'),
        ).resolves.toBeUndefined();
      }

      expect(mockRegistry.getSkill).not.toHaveBeenCalled();
    });

    it('resolves additionalTools toolsets using getToolsWithPrefix and detects duplicate prefixed names', async () => {
      class PrefixedAdditionalToolset extends BaseToolset {
        constructor(toolNamePrefix: string) {
          super({toolNamePrefix});
        }

        override async getTools(): Promise<BaseTool[]> {
          return [
            new FunctionTool({
              name: 'fetchStatus',
              description: 'Fetches service status',
              execute: async () => 'healthy',
            }),
          ];
        }
      }

      const prefixedSkill: Skill = {
        frontmatter: {
          name: 'prefixed-skill',
          description: 'Skill using prefixed toolset',
          metadata: {adk_additional_tools: ['svc_fetchStatus']},
        },
        instructions: 'Use svc_fetchStatus.',
      };
      const activationSession = createSession({
        id: 'sess-prefixed-skill',
        appName: 'test-app',
        userId: 'test-user',
        state: {
          [internalStateKey('activated_skill_prefixedAgent')]: [
            'prefixed-skill',
          ],
        },
      });
      const activationContext = new Context({
        invocationContext: new InvocationContext({
          invocationId: 'inv-prefixed-skill',
          agent: new LlmAgent({
            name: 'prefixedAgent',
            model: 'gemini-2.5-flash',
          }),
          session: activationSession,
          pluginManager: new PluginManager([]),
        }),
      });

      const prefixedToolset = new PrefixedAdditionalToolset('svc');
      const skillToolset = new SkillToolset([prefixedSkill], {
        additionalTools: [prefixedToolset],
      });
      const tools = await skillToolset.getTools(activationContext);
      expect(tools.map((tool) => tool.name)).toContain('svc_fetchStatus');

      const collidingTool = new FunctionTool({
        name: 'svc_fetchStatus',
        description: 'Colliding tool',
        execute: async () => 'duplicate',
      });
      const collidingToolset = new SkillToolset([prefixedSkill], {
        additionalTools: [prefixedToolset, collidingTool],
      });
      await expect(
        collidingToolset.getTools(activationContext),
      ).rejects.toThrow('Duplicate tool name: svc_fetchStatus');
    });
  });
});
