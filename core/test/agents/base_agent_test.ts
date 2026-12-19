/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  AgentTransferLlmRequestProcessor,
  BaseAgent,
  BaseAgentConfig,
  type BaseAgentState,
  BasePlugin,
  Context,
  Event,
  FunctionTool,
  InMemoryArtifactService,
  InvocationContext,
  LlmAgent,
  LoopAgent,
  ParallelAgent,
  PluginManager,
  ScopedArtifactService,
  SequentialAgent,
  Session,
  SingleAfterModelCallback,
  SingleAfterToolCallback,
  SingleAgentCallback,
  SingleBeforeModelCallback,
  SingleBeforeToolCallback,
  type SingleOnModelErrorCallback,
  createBaseAgentState,
  createEvent,
  createResumabilityConfig,
  createSession,
  isLlmAgent,
  validateAgentName,
} from '@google/adk';
import {Content} from '@google/genai';
import {
  type MockInstance,
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from 'vitest';
import {logger} from '../../src/utils/logger.js';

class MockAgent extends BaseAgent {
  constructor(config: BaseAgentConfig) {
    super(config);
  }

  protected async *runAsyncImpl(
    context: InvocationContext,
  ): AsyncGenerator<Event, void, void> {
    yield createEvent({
      invocationId: context.invocationId,
      author: this.name,
      branch: context.branch,
      content: {role: 'model', parts: [{text: `Response from ${this.name}`}]},
    });
  }

  protected async *runLiveImpl(
    context: InvocationContext,
  ): AsyncGenerator<Event, void, void> {
    yield createEvent({
      invocationId: context.invocationId,
      author: this.name,
      branch: context.branch,
      content: {
        role: 'model',
        parts: [{text: `Live response from ${this.name}`}],
      },
    });
  }
}

function mockAgent(name: string, subAgents?: BaseAgent[]): MockAgent {
  return new MockAgent({name, subAgents});
}

function expectDuplicateNameWarning(
  warnSpy: MockInstance<typeof logger.warn>,
  names: string,
): void {
  expect(warnSpy).toHaveBeenCalledTimes(1);
  expect(warnSpy).toHaveBeenCalledWith(
    `Found duplicate agent names: ${names}. All agents in the tree must have unique names. findAgent() returns the first match in a depth-first walk.`,
  );
}

describe('BaseAgent', () => {
  describe('rootAgent', () => {
    it('should return the actual root agent for sub-agents', () => {
      const subAgent = new LlmAgent({
        name: 'sub_agent',
        description: 'A sub agent',
      });

      const rootAgent = new LlmAgent({
        name: 'root_agent',
        description: 'The root agent',
        subAgents: [subAgent],
      });

      expect(subAgent.rootAgent).toBe(rootAgent);
      expect(rootAgent.rootAgent).toBe(rootAgent);
    });

    it('should traverse multiple levels of nesting', () => {
      const leafAgent = new LlmAgent({name: 'leaf_agent'});
      const middleAgent = new LlmAgent({
        name: 'middle_agent',
        subAgents: [leafAgent],
      });
      const rootAgent = new LlmAgent({
        name: 'root_agent',
        subAgents: [middleAgent],
      });

      expect(leafAgent.rootAgent).toBe(rootAgent);
      expect(middleAgent.rootAgent).toBe(rootAgent);
      expect(rootAgent.rootAgent).toBe(rootAgent);
    });
  });

  describe('Abort Signal Handling', () => {
    it('should stop processing beforeAgentCallbacks if aborted', async () => {
      const controller = new AbortController();
      let callback2Called = false;

      const agent = new MockAgent({
        name: 'test_agent',
        beforeAgentCallback: [
          async () => {
            controller.abort();
            return undefined;
          },
          async () => {
            callback2Called = true;
            return undefined;
          },
        ],
      });

      const parentContext = new InvocationContext({
        invocationId: 'test',
        agent: agent,
        session: {
          id: 'test-session',
          appName: 'test-app',
          userId: 'test-user',
          state: {},
          events: [],
          lastUpdateTime: Date.now(),
        } as Session,
        pluginManager: new PluginManager(),
        abortSignal: controller.signal,
      });

      const generator = agent.runAsync(parentContext);

      for await (const _ of generator) {
        // do nothing
      }

      expect(callback2Called).toBe(false);
    });

    it('should stop processing afterAgentCallbacks if aborted', async () => {
      const controller = new AbortController();
      let callback2Called = false;

      const agent = new MockAgent({
        name: 'test_agent',
        afterAgentCallback: [
          async () => {
            controller.abort();
            return undefined;
          },
          async () => {
            callback2Called = true;
            return undefined;
          },
        ],
      });

      const parentContext = new InvocationContext({
        invocationId: 'test',
        agent: agent,
        session: {
          id: 'test-session',
          appName: 'test-app',
          userId: 'test-user',
          state: {},
          events: [],
          lastUpdateTime: Date.now(),
        } as Session,
        pluginManager: new PluginManager(),
        abortSignal: controller.signal,
      });

      const generator = agent.runAsync(parentContext);

      for await (const _ of generator) {
        // do nothing
      }

      expect(callback2Called).toBe(false);
    });
  });

  describe('clone', () => {
    const makeTool = (name: string) =>
      new FunctionTool({
        name,
        description: `tool ${name}`,
        execute: async () => 'ok',
      });

    it('returns a new, equivalent instance when given no overrides', () => {
      const tool = makeTool('search');
      const agent = new LlmAgent({
        name: 'original',
        description: 'the original agent',
        instruction: 'be helpful',
        model: 'gemini-2.5-flash',
        tools: [tool],
      });

      const clone = agent.clone();

      expect(clone).not.toBe(agent);
      expect(clone).toBeInstanceOf(LlmAgent);
      expect(clone.name).toBe('original');
      expect(clone.description).toBe('the original agent');
      expect(clone.instruction).toBe('be helpful');
      expect(clone.model).toBe('gemini-2.5-flash');
      expect(clone.tools).toEqual([tool]);
    });

    it('shallow-copies list fields so clones never share arrays', () => {
      const tool = makeTool('search');
      const agent = new LlmAgent({name: 'original', tools: [tool]});

      const clone = agent.clone();

      // Different array object, same tool instances (shallow copy).
      expect(clone.tools).not.toBe(agent.tools);
      expect(clone.tools[0]).toBe(tool);
    });

    const expectShallowCopiedArrays = <T>(
      input: readonly T[],
      originalField: T | readonly T[] | undefined,
      clonedField: T | readonly T[] | undefined,
    ): void => {
      expect(Array.isArray(originalField)).toBe(true);
      expect(Array.isArray(clonedField)).toBe(true);
      expect(clonedField).not.toBe(originalField);
      if (Array.isArray(originalField) && Array.isArray(clonedField)) {
        expect(originalField).toHaveLength(input.length);
        expect(clonedField).toHaveLength(input.length);
        for (let i = 0; i < input.length; i++) {
          expect(originalField[i]).toBe(input[i]);
          expect(clonedField[i]).toBe(input[i]);
        }
      }
    };

    const createCallbackAndToolFixtures = (toolName: string) => ({
      beforeAgentCallback: [async () => undefined] as SingleAgentCallback[],
      afterAgentCallback: [async () => undefined] as SingleAgentCallback[],
      beforeModelCallback: [
        async () => undefined,
      ] as SingleBeforeModelCallback[],
      afterModelCallback: [async () => undefined] as SingleAfterModelCallback[],
      onModelErrorCallback: [
        async () => undefined,
      ] as SingleOnModelErrorCallback[],
      beforeToolCallback: [async () => undefined] as SingleBeforeToolCallback[],
      afterToolCallback: [async () => undefined] as SingleAfterToolCallback[],
      tools: [makeTool(toolName)],
    });

    const expectShallowCopiedListFields = (
      fixtures: ReturnType<typeof createCallbackAndToolFixtures>,
      originalAgent: LlmAgent,
      clonedAgent: LlmAgent,
    ): void => {
      expectShallowCopiedArrays(
        fixtures.beforeAgentCallback,
        originalAgent.beforeAgentCallback,
        clonedAgent.beforeAgentCallback,
      );
      expectShallowCopiedArrays(
        fixtures.afterAgentCallback,
        originalAgent.afterAgentCallback,
        clonedAgent.afterAgentCallback,
      );
      expectShallowCopiedArrays(
        fixtures.beforeModelCallback,
        originalAgent.beforeModelCallback,
        clonedAgent.beforeModelCallback,
      );
      expectShallowCopiedArrays(
        fixtures.afterModelCallback,
        originalAgent.afterModelCallback,
        clonedAgent.afterModelCallback,
      );
      expectShallowCopiedArrays(
        fixtures.onModelErrorCallback,
        originalAgent.onModelErrorCallback,
        clonedAgent.onModelErrorCallback,
      );
      expectShallowCopiedArrays(
        fixtures.beforeToolCallback,
        originalAgent.beforeToolCallback,
        clonedAgent.beforeToolCallback,
      );
      expectShallowCopiedArrays(
        fixtures.afterToolCallback,
        originalAgent.afterToolCallback,
        clonedAgent.afterToolCallback,
      );
      expectShallowCopiedArrays(
        fixtures.tools,
        originalAgent.tools,
        clonedAgent.tools,
      );
    };

    it('shallow-copies all callback and tool arrays when cloning an LlmAgent', () => {
      const fixtures = createCallbackAndToolFixtures('search');
      const original = new LlmAgent({
        name: 'originalAgent',
        description: 'Original agent',
        ...fixtures,
      });

      const cloned = original.clone();

      expectShallowCopiedListFields(fixtures, original, cloned);
    });

    it('recursively shallow-copies callback and tool arrays on cloned subAgents', () => {
      const fixtures = createCallbackAndToolFixtures('lookup');
      const subAgent = new LlmAgent({
        name: 'subAgent',
        description: 'Sub agent',
        ...fixtures,
      });
      const original = new LlmAgent({
        name: 'originalAgent',
        description: 'Original agent',
        subAgents: [subAgent],
      });

      const cloned = original.clone();

      expect(original.subAgents).not.toBe(cloned.subAgents);
      const originalSubAgent = original.subAgents[0];
      const clonedSubAgent = cloned.subAgents[0];
      expect(isLlmAgent(originalSubAgent)).toBe(true);
      expect(isLlmAgent(clonedSubAgent)).toBe(true);
      if (isLlmAgent(originalSubAgent) && isLlmAgent(clonedSubAgent)) {
        expectShallowCopiedListFields(
          fixtures,
          originalSubAgent,
          clonedSubAgent,
        );
      }
    });

    it('rebuilds a single agent-transfer processor (no duplication)', () => {
      const agent = new LlmAgent({name: 'original', instruction: 'hi'});

      const clone = agent.clone();

      const countTransfer = (a: LlmAgent) =>
        a.requestProcessors.filter(
          (p) => p instanceof AgentTransferLlmRequestProcessor,
        ).length;
      expect(countTransfer(agent)).toBe(1);
      expect(countTransfer(clone)).toBe(1);
    });

    it('applies an instruction override without mutating the original', () => {
      const agent = new LlmAgent({name: 'original', instruction: 'old'});

      const clone = agent.clone({instruction: 'new'});

      expect(clone.instruction).toBe('new');
      expect(agent.instruction).toBe('old');
    });

    it('applies a name override only to the clone', () => {
      const agent = new LlmAgent({name: 'original'});

      const clone = agent.clone({name: 'renamed'});

      expect(clone.name).toBe('renamed');
      expect(agent.name).toBe('original');
    });

    it('uses the provided tools when tools is overridden', () => {
      const original = makeTool('search');
      const replacement = makeTool('lookup');
      const agent = new LlmAgent({name: 'original', tools: [original]});

      const clone = agent.clone({tools: [replacement]});

      expect(clone.tools).toEqual([replacement]);
      expect(agent.tools).toEqual([original]);
    });

    it('throws when overriding parentAgent', () => {
      const agent = new LlmAgent({name: 'original'});
      const wouldBeParent = new LlmAgent({name: 'parent'});

      expect(() => agent.clone({parentAgent: wouldBeParent})).toThrow(
        'Cannot update `parentAgent` field in clone.',
      );
    });

    it('detaches the clone of a sub-agent from its parent', () => {
      const subAgent = new LlmAgent({name: 'sub'});
      const root = new LlmAgent({name: 'root', subAgents: [subAgent]});
      expect(subAgent.parentAgent).toBe(root);

      const clone = subAgent.clone();

      expect(clone.parentAgent).toBeUndefined();
    });

    it('recursively clones sub-agents and re-parents them', () => {
      const subAgent = new LlmAgent({name: 'sub'});
      const root = new LlmAgent({name: 'root', subAgents: [subAgent]});

      const clonedRoot = root.clone();

      expect(clonedRoot.subAgents).not.toBe(root.subAgents);
      expect(clonedRoot.subAgents[0]).not.toBe(subAgent);
      expect(clonedRoot.subAgents[0].parentAgent).toBe(clonedRoot);
      // The original tree is untouched.
      expect(subAgent.parentAgent).toBe(root);
    });

    it('uses the provided sub-agents when subAgents is overridden', () => {
      const subAgent = new LlmAgent({name: 'sub'});
      const root = new LlmAgent({name: 'root', subAgents: [subAgent]});
      const replacement = new LlmAgent({name: 'replacement'});

      const clonedRoot = root.clone({subAgents: [replacement]});

      expect(clonedRoot.subAgents[0]).toBe(replacement);
      expect(clonedRoot.subAgents[0].parentAgent).toBe(clonedRoot);
    });

    it('clones a plain BaseAgent subclass', () => {
      const agent = new MockAgent({name: 'mock', description: 'a mock'});

      const clone = agent.clone();

      expect(clone).not.toBe(agent);
      expect(clone).toBeInstanceOf(MockAgent);
      expect(clone.name).toBe('mock');
      expect(clone.description).toBe('a mock');
    });

    it('recursively clones a three-level nested agent tree across agent types', () => {
      const leaf1 = new LlmAgent({
        name: 'leaf1',
        description: 'First leaf agent',
      });
      const leaf2 = new LlmAgent({
        name: 'leaf2',
        description: 'Second leaf agent',
      });
      const middle1 = new SequentialAgent({
        name: 'middle1',
        description: 'First middle agent',
        subAgents: [leaf1],
      });
      const middle2 = new ParallelAgent({
        name: 'middle2',
        description: 'Second middle agent',
        subAgents: [leaf2],
      });
      const root = new LoopAgent({
        name: 'root_agent',
        description: 'Root agent with three levels',
        maxIterations: 5,
        subAgents: [middle1, middle2],
      });

      const clonedRoot = root.clone({name: 'cloned_root'});

      expect(clonedRoot).toBeInstanceOf(LoopAgent);
      expect(clonedRoot.name).toBe('cloned_root');
      expect(clonedRoot.description).toBe('Root agent with three levels');
      expect(clonedRoot.maxIterations).toBe(5);
      expect(clonedRoot.parentAgent).toBeUndefined();
      expect(clonedRoot.subAgents).toHaveLength(2);

      const [clonedMiddle1, clonedMiddle2] = clonedRoot.subAgents;
      expect(clonedMiddle1).toBeInstanceOf(SequentialAgent);
      expect(clonedMiddle1.name).toBe('middle1');
      expect(clonedMiddle1.description).toBe('First middle agent');
      expect(clonedMiddle1.parentAgent).toBe(clonedRoot);
      expect(clonedMiddle1.subAgents).toHaveLength(1);

      expect(clonedMiddle2).toBeInstanceOf(ParallelAgent);
      expect(clonedMiddle2.name).toBe('middle2');
      expect(clonedMiddle2.description).toBe('Second middle agent');
      expect(clonedMiddle2.parentAgent).toBe(clonedRoot);
      expect(clonedMiddle2.subAgents).toHaveLength(1);

      const clonedLeaf1 = clonedMiddle1.subAgents[0];
      const clonedLeaf2 = clonedMiddle2.subAgents[0];
      expect(clonedLeaf1).toBeInstanceOf(LlmAgent);
      expect(clonedLeaf1.name).toBe('leaf1');
      expect(clonedLeaf1.description).toBe('First leaf agent');
      expect(clonedLeaf1.parentAgent).toBe(clonedMiddle1);
      expect(clonedLeaf1.subAgents).toHaveLength(0);

      expect(clonedLeaf2).toBeInstanceOf(LlmAgent);
      expect(clonedLeaf2.name).toBe('leaf2');
      expect(clonedLeaf2.description).toBe('Second leaf agent');
      expect(clonedLeaf2.parentAgent).toBe(clonedMiddle2);
      expect(clonedLeaf2.subAgents).toHaveLength(0);

      expect(clonedRoot).not.toBe(root);
      expect(clonedMiddle1).not.toBe(middle1);
      expect(clonedMiddle2).not.toBe(middle2);
      expect(clonedLeaf1).not.toBe(leaf1);
      expect(clonedLeaf2).not.toBe(leaf2);

      expect(root.name).toBe('root_agent');
      expect(root.subAgents[0].name).toBe('middle1');
      expect(root.subAgents[1].name).toBe('middle2');
      expect(root.subAgents[0].subAgents[0].name).toBe('leaf1');
      expect(root.subAgents[1].subAgents[0].name).toBe('leaf2');
    });

    it('creates multiple independent clones from the same original agent', () => {
      const original = new LlmAgent({
        name: 'original_agent',
        description: 'Agent for multiple cloning',
      });

      const clone1 = original.clone({name: 'clone1'});
      const clone2 = original.clone({name: 'clone2'});

      expect(clone1.name).toBe('clone1');
      expect(clone2.name).toBe('clone2');
      expect(clone1).not.toBe(clone2);
      expect(original.name).toBe('original_agent');
    });

    it('preserves complex LlmAgent configuration across clone', () => {
      const original = new LlmAgent({
        name: 'complex_agent',
        description: 'A complex agent with many settings',
        instruction: 'You are a specialized assistant.',
        globalInstruction: 'Always be helpful and accurate.',
        disallowTransferToParent: true,
        disallowTransferToPeers: true,
        includeContents: 'none',
      });

      const cloned = original.clone({name: 'complex_clone'});

      expect(cloned.name).toBe('complex_clone');
      expect(cloned.description).toBe('A complex agent with many settings');
      expect(cloned.instruction).toBe('You are a specialized assistant.');
      expect(cloned.globalInstruction).toBe('Always be helpful and accurate.');
      expect(cloned.disallowTransferToParent).toBe(true);
      expect(cloned.disallowTransferToPeers).toBe(true);
      expect(cloned.includeContents).toBe('none');
      expect(cloned.parentAgent).toBeUndefined();
      expect(cloned.subAgents).toHaveLength(0);
    });

    it('applies multiple field overrides in a single clone call', () => {
      const original = new LlmAgent({
        name: 'original_agent',
        description: 'Original description',
        instruction: 'Original instruction',
      });

      const cloned = original.clone({
        name: 'updated_agent',
        description: 'Updated description',
        instruction: 'Updated instruction',
      });

      expect(cloned.name).toBe('updated_agent');
      expect(cloned.description).toBe('Updated description');
      expect(cloned.instruction).toBe('Updated instruction');
      expect(original.name).toBe('original_agent');
      expect(original.description).toBe('Original description');
      expect(original.instruction).toBe('Original instruction');
    });

    it('preserves specific agent types when cloning LlmAgent, SequentialAgent, ParallelAgent, and LoopAgent', () => {
      const llmCloned = new LlmAgent({name: 'llm_test'}).clone();
      expect(llmCloned).toBeInstanceOf(LlmAgent);

      const seqCloned = new SequentialAgent({name: 'seq_test'}).clone();
      expect(seqCloned).toBeInstanceOf(SequentialAgent);

      const parCloned = new ParallelAgent({name: 'par_test'}).clone();
      expect(parCloned).toBeInstanceOf(ParallelAgent);

      const loopCloned = new LoopAgent({name: 'loop_test'}).clone();
      expect(loopCloned).toBeInstanceOf(LoopAgent);
    });

    it('overrides agent-specific fields such as LoopAgent maxIterations', () => {
      const loopOriginal = new LoopAgent({name: 'loop_test'});
      const loopCloned = loopOriginal.clone({maxIterations: 10});

      expect(loopCloned).toBeInstanceOf(LoopAgent);
      expect(loopCloned.maxIterations).toBe(10);
      expect(loopOriginal.maxIterations).toBe(Number.MAX_SAFE_INTEGER);
    });

    it('returns a distinct equivalent clone when given an empty overrides object', () => {
      const original = new LlmAgent({
        name: 'test_agent',
        description: 'Test agent',
      });

      const cloned = original.clone({});

      expect(cloned).not.toBe(original);
      expect(cloned.name).toBe('test_agent');
      expect(cloned.description).toBe('Test agent');
    });
  });

  describe('agent callbacks', () => {
    function createParentInvocationContext(
      agent: BaseAgent,
    ): InvocationContext {
      return new InvocationContext({
        invocationId: 'test_invocation',
        agent,
        session: createSession({
          id: 'test-session',
          appName: 'test-app',
          userId: 'test-user',
        }),
        pluginManager: new PluginManager(),
      });
    }

    async function collectEvents(
      agent: BaseAgent,
      parentContext = createParentInvocationContext(agent),
    ): Promise<Event[]> {
      const events: Event[] = [];
      for await (const event of agent.runAsync(parentContext)) {
        events.push(event);
      }
      return events;
    }

    describe('canonicalBeforeAgentCallbacks and canonicalAfterAgentCallbacks', () => {
      it('returns empty arrays when no callbacks are configured', () => {
        const agent = new MockAgent({name: 'test_agent'});

        expect(agent.canonicalBeforeAgentCallbacks).toEqual([]);
        expect(agent.canonicalAfterAgentCallbacks).toEqual([]);
      });

      it('normalizes single callbacks into single-element arrays', () => {
        const beforeCb: SingleAgentCallback = () => undefined;
        const afterCb: SingleAgentCallback = () => undefined;
        const agent = new MockAgent({
          name: 'test_agent',
          beforeAgentCallback: beforeCb,
          afterAgentCallback: afterCb,
        });

        expect(agent.canonicalBeforeAgentCallbacks).toEqual([beforeCb]);
        expect(agent.canonicalAfterAgentCallbacks).toEqual([afterCb]);
      });

      it('preserves callback arrays in order', () => {
        const beforeCb1: SingleAgentCallback = () => undefined;
        const beforeCb2: SingleAgentCallback = async () => undefined;
        const afterCb1: SingleAgentCallback = () => undefined;
        const afterCb2: SingleAgentCallback = async () => undefined;
        const agent = new MockAgent({
          name: 'test_agent',
          beforeAgentCallback: [beforeCb1, beforeCb2],
          afterAgentCallback: [afterCb1, afterCb2],
        });

        expect(agent.canonicalBeforeAgentCallbacks).toEqual([
          beforeCb1,
          beforeCb2,
        ]);
        expect(agent.canonicalAfterAgentCallbacks).toEqual([
          afterCb1,
          afterCb2,
        ]);
      });
    });

    describe('single sync and async callbacks', () => {
      it('runs agent when sync beforeAgentCallback returns undefined', async () => {
        const beforeCb = vi.fn((_context: Context) => undefined);
        const agent = new MockAgent({
          name: 'test_agent',
          beforeAgentCallback: beforeCb,
        });

        const events = await collectEvents(agent);

        expect(beforeCb).toHaveBeenCalledOnce();
        expect(beforeCb.mock.calls[0][0]).toBeInstanceOf(Context);
        expect(events).toHaveLength(1);
        expect(events[0].content?.parts?.[0]?.text).toBe(
          'Response from test_agent',
        );
      });

      it('runs agent when async beforeAgentCallback resolves to undefined', async () => {
        const beforeCb = vi.fn(async (_context: Context) => undefined);
        const agent = new MockAgent({
          name: 'test_agent',
          beforeAgentCallback: beforeCb,
        });

        const events = await collectEvents(agent);

        expect(beforeCb).toHaveBeenCalledOnce();
        expect(beforeCb.mock.calls[0][0]).toBeInstanceOf(Context);
        expect(events).toHaveLength(1);
        expect(events[0].content?.parts?.[0]?.text).toBe(
          'Response from test_agent',
        );
      });

      it('bypasses agent run when sync beforeAgentCallback returns content', async () => {
        const beforeCb = vi.fn((): Content => ({
          parts: [{text: 'agent run is bypassed.'}],
        }));
        const afterCb = vi.fn(() => undefined);
        const agent = new MockAgent({
          name: 'test_agent',
          beforeAgentCallback: beforeCb,
          afterAgentCallback: afterCb,
        });

        const events = await collectEvents(agent);

        expect(beforeCb).toHaveBeenCalledOnce();
        expect(afterCb).not.toHaveBeenCalled();
        expect(events).toHaveLength(1);
        expect(events[0].author).toBe('test_agent');
        expect(events[0].content?.parts?.[0]?.text).toBe(
          'agent run is bypassed.',
        );
      });

      it('bypasses agent run when async beforeAgentCallback resolves to content', async () => {
        const beforeCb = vi.fn(async (): Promise<Content> => ({
          parts: [{text: 'agent run is bypassed.'}],
        }));
        const afterCb = vi.fn(() => undefined);
        const agent = new MockAgent({
          name: 'test_agent',
          beforeAgentCallback: beforeCb,
          afterAgentCallback: afterCb,
        });

        const events = await collectEvents(agent);

        expect(beforeCb).toHaveBeenCalledOnce();
        expect(afterCb).not.toHaveBeenCalled();
        expect(events).toHaveLength(1);
        expect(events[0].author).toBe('test_agent');
        expect(events[0].content?.parts?.[0]?.text).toBe(
          'agent run is bypassed.',
        );
      });

      it('leaves response unchanged when sync afterAgentCallback returns undefined', async () => {
        const afterCb = vi.fn((_context: Context) => undefined);
        const agent = new MockAgent({
          name: 'test_agent',
          afterAgentCallback: afterCb,
        });

        const events = await collectEvents(agent);

        expect(afterCb).toHaveBeenCalledOnce();
        expect(afterCb.mock.calls[0][0]).toBeInstanceOf(Context);
        expect(events).toHaveLength(1);
        expect(events[0].content?.parts?.[0]?.text).toBe(
          'Response from test_agent',
        );
      });

      it('leaves response unchanged when async afterAgentCallback resolves to undefined', async () => {
        const afterCb = vi.fn(async (_context: Context) => undefined);
        const agent = new MockAgent({
          name: 'test_agent',
          afterAgentCallback: afterCb,
        });

        const events = await collectEvents(agent);

        expect(afterCb).toHaveBeenCalledOnce();
        expect(afterCb.mock.calls[0][0]).toBeInstanceOf(Context);
        expect(events).toHaveLength(1);
        expect(events[0].content?.parts?.[0]?.text).toBe(
          'Response from test_agent',
        );
      });

      it('appends reply when sync afterAgentCallback returns content', async () => {
        const afterCb = vi.fn((): Content => ({
          parts: [{text: 'Agent reply from after agent callback.'}],
        }));
        const agent = new MockAgent({
          name: 'test_agent',
          afterAgentCallback: afterCb,
        });

        const events = await collectEvents(agent);

        expect(afterCb).toHaveBeenCalledOnce();
        expect(events).toHaveLength(2);
        expect(events[0].content?.parts?.[0]?.text).toBe(
          'Response from test_agent',
        );
        expect(events[1].author).toBe('test_agent');
        expect(events[1].content?.parts?.[0]?.text).toBe(
          'Agent reply from after agent callback.',
        );
      });

      it('appends reply when async afterAgentCallback resolves to content', async () => {
        const afterCb = vi.fn(async (): Promise<Content> => ({
          parts: [{text: 'Agent reply from after agent callback.'}],
        }));
        const agent = new MockAgent({
          name: 'test_agent',
          afterAgentCallback: afterCb,
        });

        const events = await collectEvents(agent);

        expect(afterCb).toHaveBeenCalledOnce();
        expect(events).toHaveLength(2);
        expect(events[0].content?.parts?.[0]?.text).toBe(
          'Response from test_agent',
        );
        expect(events[1].author).toBe('test_agent');
        expect(events[1].content?.parts?.[0]?.text).toBe(
          'Agent reply from after agent callback.',
        );
      });
    });

    describe('callback chaining', () => {
      interface ChainSpec {
        name: string;
        callbacks: Array<{response?: string; isAsync: boolean}>;
        expectedBeforeTexts: string[];
        expectedAfterTexts: string[];
        expectedCalls: number[];
      }

      const CHAIN_CASES: ChainSpec[] = [
        {
          name: 'when middle async callback returns content',
          callbacks: [
            {response: undefined, isAsync: false},
            {response: 'callback_2_response', isAsync: true},
            {response: 'callback_3_response', isAsync: false},
            {response: undefined, isAsync: true},
          ],
          expectedBeforeTexts: ['callback_2_response'],
          expectedAfterTexts: [
            'Response from test_agent',
            'callback_2_response',
          ],
          expectedCalls: [1, 1, 0, 0],
        },
        {
          name: 'when all callbacks return undefined',
          callbacks: [
            {response: undefined, isAsync: false},
            {response: undefined, isAsync: true},
            {response: undefined, isAsync: false},
            {response: undefined, isAsync: true},
          ],
          expectedBeforeTexts: ['Response from test_agent'],
          expectedAfterTexts: ['Response from test_agent'],
          expectedCalls: [1, 1, 1, 1],
        },
        {
          name: 'when first sync callback returns content',
          callbacks: [
            {response: 'callback_1_response', isAsync: false},
            {response: 'callback_2_response', isAsync: true},
          ],
          expectedBeforeTexts: ['callback_1_response'],
          expectedAfterTexts: [
            'Response from test_agent',
            'callback_1_response',
          ],
          expectedCalls: [1, 0],
        },
      ];

      it.each(CHAIN_CASES)(
        'chains beforeAgentCallback ($name)',
        async ({callbacks, expectedBeforeTexts, expectedCalls}) => {
          const spies = callbacks.map(({response, isAsync}) =>
            vi.fn<SingleAgentCallback>(() => {
              const content: Content | undefined = response
                ? {parts: [{text: response}]}
                : undefined;
              return isAsync ? Promise.resolve(content) : content;
            }),
          );

          const agent = new MockAgent({
            name: 'test_agent',
            beforeAgentCallback: spies,
          });

          const events = await collectEvents(agent);

          expect(events.map((e) => e.content?.parts?.[0]?.text)).toEqual(
            expectedBeforeTexts,
          );
          spies.forEach((spy, index) => {
            expect(spy).toHaveBeenCalledTimes(expectedCalls[index]);
          });
        },
      );

      it.each(CHAIN_CASES)(
        'chains afterAgentCallback ($name)',
        async ({callbacks, expectedAfterTexts, expectedCalls}) => {
          const spies = callbacks.map(({response, isAsync}) =>
            vi.fn<SingleAgentCallback>(() => {
              const content: Content | undefined = response
                ? {parts: [{text: response}]}
                : undefined;
              return isAsync ? Promise.resolve(content) : content;
            }),
          );

          const agent = new MockAgent({
            name: 'test_agent',
            afterAgentCallback: spies,
          });

          const events = await collectEvents(agent);

          expect(events.map((e) => e.content?.parts?.[0]?.text)).toEqual(
            expectedAfterTexts,
          );
          spies.forEach((spy, index) => {
            expect(spy).toHaveBeenCalledTimes(expectedCalls[index]);
          });
        },
      );
    });

    describe('Context async artifact methods in callbacks', () => {
      it('throws when loadArtifact or saveArtifact is called without artifactService', async () => {
        const parentContext = createParentInvocationContext(
          new MockAgent({name: 'test_agent'}),
        );
        const callbackContext = new Context({invocationContext: parentContext});

        expect(() => callbackContext.loadArtifact('missing.txt')).toThrow(
          'Artifact service is not initialized.',
        );
        await expect(
          callbackContext.saveArtifact('missing.txt', {text: 'content'}),
        ).rejects.toThrow('Artifact service is not initialized.');
      });

      it('saves and loads artifacts asynchronously inside agent callbacks', async () => {
        const artifactService = new ScopedArtifactService(
          new InMemoryArtifactService(),
          'test-app',
          'test-user',
          'test-session',
        );
        let loadedText: string | undefined;

        const agent = new MockAgent({
          name: 'test_agent',
          beforeAgentCallback: async (context: Context) => {
            await context.saveArtifact('greeting.txt', {
              text: 'stored from before callback',
            });
            return undefined;
          },
          afterAgentCallback: async (context: Context) => {
            const loaded = await context.loadArtifact('greeting.txt');
            loadedText = loaded?.text;
            return undefined;
          },
        });

        const parentContext = new InvocationContext({
          invocationId: 'test_invocation',
          agent,
          session: createSession({
            id: 'test-session',
            appName: 'test-app',
            userId: 'test-user',
          }),
          artifactService,
          pluginManager: new PluginManager(),
        });

        const events = await collectEvents(agent, parentContext);

        expect(loadedText).toBe('stored from before callback');
        expect(events).toHaveLength(2);
        expect(events[0].actions.artifactDelta).toEqual({'greeting.txt': 0});
        expect(events[1].content?.parts?.[0]?.text).toBe(
          'Response from test_agent',
        );
      });
    });

    describe('plugin beforeAgentCallback and afterAgentCallback', () => {
      class TestPlugin extends BasePlugin {
        beforeAgentCallbackSpy = vi.fn();
        afterAgentCallbackSpy = vi.fn();
        beforeAgentReturnContent?: Content;
        afterAgentReturnContent?: Content;

        constructor(name = 'test_plugin') {
          super(name);
        }

        override async beforeAgentCallback(params: {
          agent: BaseAgent;
          callbackContext: Context;
        }): Promise<Content | undefined> {
          this.beforeAgentCallbackSpy(params);
          return this.beforeAgentReturnContent;
        }

        override async afterAgentCallback(params: {
          agent: BaseAgent;
          callbackContext: Context;
        }): Promise<Content | undefined> {
          this.afterAgentCallbackSpy(params);
          return this.afterAgentReturnContent;
        }
      }

      it.each([
        {
          caseName: 'empty PluginManager',
          pluginManager: new PluginManager(),
        },
        {
          caseName: 'undefined pluginManager',
          pluginManager: undefined as unknown as PluginManager,
        },
      ])(
        'does not construct Context when neither plugins nor canonical callbacks are present on a session-less InvocationContext ($caseName)',
        async ({pluginManager}) => {
          const agent = new MockAgent({name: 'test_agent'});
          const sessionLessContext = new InvocationContext({
            invocationId: 'test_invocation',
            agent,
            session: undefined as unknown as Session,
            pluginManager,
          });

          const events = await collectEvents(agent, sessionLessContext);

          expect(events).toHaveLength(1);
          expect(events[0].content?.parts?.[0]?.text).toBe(
            'Response from test_agent',
          );
        },
      );

      it('invokes plugin beforeAgentCallback and afterAgentCallback when agent has no callbacks', async () => {
        const plugin = new TestPlugin();
        const agent = new MockAgent({name: 'test_agent'});
        const parentContext = new InvocationContext({
          invocationId: 'test_invocation',
          agent,
          session: createSession({
            id: 'test-session',
            appName: 'test-app',
            userId: 'test-user',
          }),
          pluginManager: new PluginManager([plugin]),
        });

        const events = await collectEvents(agent, parentContext);

        expect(plugin.beforeAgentCallbackSpy).toHaveBeenCalledOnce();
        expect(plugin.beforeAgentCallbackSpy).toHaveBeenCalledWith({
          agent,
          callbackContext: expect.any(Context),
        });
        expect(plugin.afterAgentCallbackSpy).toHaveBeenCalledOnce();
        expect(plugin.afterAgentCallbackSpy).toHaveBeenCalledWith({
          agent,
          callbackContext: expect.any(Context),
        });
        expect(events).toHaveLength(1);
        expect(events[0].content?.parts?.[0]?.text).toBe(
          'Response from test_agent',
        );
      });

      it('invokes plugin beforeAgentCallback and afterAgentCallback in runLive', async () => {
        const plugin = new TestPlugin();
        const agent = new MockAgent({name: 'test_agent'});
        const parentContext = new InvocationContext({
          invocationId: 'test_invocation',
          agent,
          session: createSession({
            id: 'test-session',
            appName: 'test-app',
            userId: 'test-user',
          }),
          pluginManager: new PluginManager([plugin]),
        });

        const events: Event[] = [];
        for await (const event of agent.runLive(parentContext)) {
          events.push(event);
        }

        expect(plugin.beforeAgentCallbackSpy).toHaveBeenCalledOnce();
        expect(plugin.afterAgentCallbackSpy).toHaveBeenCalledOnce();
        expect(events).toHaveLength(1);
        expect(events[0].content?.parts?.[0]?.text).toBe(
          'Live response from test_agent',
        );
      });

      it('short-circuits subsequent plugins, canonical callbacks, and agent execution when a plugin beforeAgentCallback returns content', async () => {
        class FirstShortCircuitPlugin extends BasePlugin {
          constructor() {
            super('first_plugin');
          }
          override async beforeAgentCallback({
            callbackContext,
          }: {
            agent: BaseAgent;
            callbackContext: Context;
          }): Promise<Content | undefined> {
            callbackContext.state.set('short_circuit_key', 'from_first_plugin');
            return {
              role: 'model',
              parts: [{text: 'Bypassed by plugin beforeAgentCallback'}],
            };
          }
        }

        const secondPlugin = new TestPlugin('second_plugin');
        const canonicalBeforeCb = vi.fn(() => undefined);
        const agent = new MockAgent({
          name: 'test_agent',
          beforeAgentCallback: canonicalBeforeCb,
        });
        const parentContext = new InvocationContext({
          invocationId: 'test_invocation',
          agent,
          session: createSession({
            id: 'test-session',
            appName: 'test-app',
            userId: 'test-user',
          }),
          pluginManager: new PluginManager([
            new FirstShortCircuitPlugin(),
            secondPlugin,
          ]),
        });

        const events = await collectEvents(agent, parentContext);

        expect(secondPlugin.beforeAgentCallbackSpy).not.toHaveBeenCalled();
        expect(canonicalBeforeCb).not.toHaveBeenCalled();
        expect(secondPlugin.afterAgentCallbackSpy).not.toHaveBeenCalled();
        expect(events).toHaveLength(1);
        expect(events[0].author).toBe('test_agent');
        expect(events[0].content?.parts?.[0]?.text).toBe(
          'Bypassed by plugin beforeAgentCallback',
        );
        expect(events[0].actions.stateDelta).toEqual({
          short_circuit_key: 'from_first_plugin',
        });
      });

      it('runs canonical beforeAgentCallback after plugin beforeAgentCallback returns undefined and preserves plugin state delta', async () => {
        class StateBeforePlugin extends BasePlugin {
          constructor() {
            super('state_before_plugin');
          }
          override async beforeAgentCallback({
            callbackContext,
          }: {
            agent: BaseAgent;
            callbackContext: Context;
          }): Promise<Content | undefined> {
            callbackContext.state.set('plugin_before_key', 'from_plugin');
            return undefined;
          }
        }

        const canonicalBeforeCb = vi.fn((context: Context) => {
          context.state.set('canonical_before_key', 'from_canonical');
          return {
            role: 'model',
            parts: [{text: 'Short-circuited by canonical beforeAgentCallback'}],
          };
        });
        const agent = new MockAgent({
          name: 'test_agent',
          beforeAgentCallback: canonicalBeforeCb,
        });
        const parentContext = new InvocationContext({
          invocationId: 'test_invocation',
          agent,
          session: createSession({
            id: 'test-session',
            appName: 'test-app',
            userId: 'test-user',
          }),
          pluginManager: new PluginManager([new StateBeforePlugin()]),
        });

        const events = await collectEvents(agent, parentContext);

        expect(canonicalBeforeCb).toHaveBeenCalledOnce();
        expect(events).toHaveLength(1);
        expect(events[0].content?.parts?.[0]?.text).toBe(
          'Short-circuited by canonical beforeAgentCallback',
        );
        expect(events[0].actions.stateDelta).toEqual({
          plugin_before_key: 'from_plugin',
          canonical_before_key: 'from_canonical',
        });
      });

      it('yields afterAgentCallback event when plugin afterAgentCallback returns content', async () => {
        const plugin = new TestPlugin();
        plugin.afterAgentReturnContent = {
          role: 'model',
          parts: [{text: 'Overridden by plugin afterAgentCallback'}],
        };
        const canonicalAfterCb = vi.fn(() => undefined);
        const agent = new MockAgent({
          name: 'test_agent',
          afterAgentCallback: canonicalAfterCb,
        });
        const parentContext = new InvocationContext({
          invocationId: 'test_invocation',
          agent,
          session: createSession({
            id: 'test-session',
            appName: 'test-app',
            userId: 'test-user',
          }),
          pluginManager: new PluginManager([plugin]),
        });

        const events = await collectEvents(agent, parentContext);

        expect(plugin.beforeAgentCallbackSpy).toHaveBeenCalledOnce();
        expect(canonicalAfterCb).not.toHaveBeenCalled();
        expect(plugin.afterAgentCallbackSpy).toHaveBeenCalledOnce();
        expect(events).toHaveLength(2);
        expect(events[0].content?.parts?.[0]?.text).toBe(
          'Response from test_agent',
        );
        expect(events[1].content?.parts?.[0]?.text).toBe(
          'Overridden by plugin afterAgentCallback',
        );
      });

      it('runs canonical afterAgentCallback after plugin afterAgentCallback returns undefined and preserves plugin state delta', async () => {
        class StateAfterPlugin extends BasePlugin {
          constructor() {
            super('state_after_plugin');
          }
          override async afterAgentCallback({
            callbackContext,
          }: {
            agent: BaseAgent;
            callbackContext: Context;
          }): Promise<Content | undefined> {
            callbackContext.state.set('plugin_after_key', 'from_plugin');
            return undefined;
          }
        }

        const canonicalAfterCb = vi.fn((context: Context) => {
          context.state.set('canonical_after_key', 'from_canonical');
          return {
            role: 'model',
            parts: [{text: 'Appended by canonical afterAgentCallback'}],
          };
        });
        const agent = new MockAgent({
          name: 'test_agent',
          afterAgentCallback: canonicalAfterCb,
        });
        const parentContext = new InvocationContext({
          invocationId: 'test_invocation',
          agent,
          session: createSession({
            id: 'test-session',
            appName: 'test-app',
            userId: 'test-user',
          }),
          pluginManager: new PluginManager([new StateAfterPlugin()]),
        });

        const events = await collectEvents(agent, parentContext);

        expect(canonicalAfterCb).toHaveBeenCalledOnce();
        expect(events).toHaveLength(2);
        expect(events[0].content?.parts?.[0]?.text).toBe(
          'Response from test_agent',
        );
        expect(events[1].content?.parts?.[0]?.text).toBe(
          'Appended by canonical afterAgentCallback',
        );
        expect(events[1].actions.stateDelta).toEqual({
          plugin_after_key: 'from_plugin',
          canonical_after_key: 'from_canonical',
        });
      });

      it('emits state delta event when plugin beforeAgentCallback mutates state', async () => {
        class StatePlugin extends BasePlugin {
          constructor() {
            super('state_plugin');
          }
          override async beforeAgentCallback({
            callbackContext,
          }: {
            agent: BaseAgent;
            callbackContext: Context;
          }): Promise<Content | undefined> {
            callbackContext.state.set('plugin_before_key', 'val_before');
            return undefined;
          }
        }

        const plugin = new StatePlugin();
        const agent = new MockAgent({name: 'test_agent'});
        const parentContext = new InvocationContext({
          invocationId: 'test_invocation',
          agent,
          session: createSession({
            id: 'test-session',
            appName: 'test-app',
            userId: 'test-user',
          }),
          pluginManager: new PluginManager([plugin]),
        });

        const events = await collectEvents(agent, parentContext);

        expect(events).toHaveLength(2);
        expect(events[0].author).toBe('test_agent');
        expect(events[0].content).toBeUndefined();
        expect(events[0].actions.stateDelta).toEqual({
          plugin_before_key: 'val_before',
        });
        expect(events[1].content?.parts?.[0]?.text).toBe(
          'Response from test_agent',
        );
      });

      it('emits state delta event when plugin afterAgentCallback mutates state', async () => {
        class StatePlugin extends BasePlugin {
          constructor() {
            super('state_plugin');
          }
          override async afterAgentCallback({
            callbackContext,
          }: {
            agent: BaseAgent;
            callbackContext: Context;
          }): Promise<Content | undefined> {
            callbackContext.state.set('plugin_after_key', 'val_after');
            return undefined;
          }
        }

        const plugin = new StatePlugin();
        const agent = new MockAgent({name: 'test_agent'});
        const parentContext = new InvocationContext({
          invocationId: 'test_invocation',
          agent,
          session: createSession({
            id: 'test-session',
            appName: 'test-app',
            userId: 'test-user',
          }),
          pluginManager: new PluginManager([plugin]),
        });

        const events = await collectEvents(agent, parentContext);

        expect(events).toHaveLength(2);
        expect(events[0].content?.parts?.[0]?.text).toBe(
          'Response from test_agent',
        );
        expect(events[1].author).toBe('test_agent');
        expect(events[1].content).toBeUndefined();
        expect(events[1].actions.stateDelta).toEqual({
          plugin_after_key: 'val_after',
        });
      });

      it('stops processing when abortSignal is triggered during plugin beforeAgentCallback', async () => {
        const beforeController = new AbortController();
        class AbortBeforePlugin extends BasePlugin {
          constructor() {
            super('abort_before_plugin');
          }
          override async beforeAgentCallback(): Promise<Content | undefined> {
            beforeController.abort();
            return {role: 'model', parts: [{text: 'Should not be emitted'}]};
          }
        }

        const canonicalBeforeCb = vi.fn(() => undefined);
        const agentBefore = new MockAgent({
          name: 'test_agent',
          beforeAgentCallback: canonicalBeforeCb,
        });
        const beforeContext = new InvocationContext({
          invocationId: 'test_invocation',
          agent: agentBefore,
          session: createSession({
            id: 'test-session',
            appName: 'test-app',
            userId: 'test-user',
          }),
          pluginManager: new PluginManager([new AbortBeforePlugin()]),
          abortSignal: beforeController.signal,
        });

        const beforeEvents = await collectEvents(agentBefore, beforeContext);
        expect(beforeEvents).toHaveLength(0);
        expect(canonicalBeforeCb).not.toHaveBeenCalled();
      });

      it('stops processing when abortSignal is triggered during plugin afterAgentCallback', async () => {
        const afterController = new AbortController();
        class AbortAfterPlugin extends BasePlugin {
          constructor() {
            super('abort_after_plugin');
          }
          override async afterAgentCallback(): Promise<Content | undefined> {
            afterController.abort();
            return {role: 'model', parts: [{text: 'Should not be emitted'}]};
          }
        }

        const canonicalAfterCb = vi.fn(() => undefined);
        const agentAfter = new MockAgent({
          name: 'test_agent',
          afterAgentCallback: canonicalAfterCb,
        });
        const afterContext = new InvocationContext({
          invocationId: 'test_invocation',
          agent: agentAfter,
          session: createSession({
            id: 'test-session',
            appName: 'test-app',
            userId: 'test-user',
          }),
          pluginManager: new PluginManager([new AbortAfterPlugin()]),
          abortSignal: afterController.signal,
        });

        const afterEvents = await collectEvents(agentAfter, afterContext);
        expect(afterEvents).toHaveLength(1);
        expect(afterEvents[0].content?.parts?.[0]?.text).toBe(
          'Response from test_agent',
        );
        expect(canonicalAfterCb).not.toHaveBeenCalled();
      });

      it('stops processing without emitting state delta when canonical callback aborts after plugin mutated state', async () => {
        const controller = new AbortController();
        class StatePlugin extends BasePlugin {
          constructor() {
            super('state_plugin');
          }
          override async beforeAgentCallback({
            callbackContext,
          }: {
            agent: BaseAgent;
            callbackContext: Context;
          }): Promise<Content | undefined> {
            callbackContext.state.set('aborted_key', 'should_not_emit');
            return undefined;
          }
        }

        const agent = new MockAgent({
          name: 'test_agent',
          beforeAgentCallback: () => {
            controller.abort();
            return undefined;
          },
        });
        const parentContext = new InvocationContext({
          invocationId: 'test_invocation',
          agent,
          session: createSession({
            id: 'test-session',
            appName: 'test-app',
            userId: 'test-user',
          }),
          pluginManager: new PluginManager([new StatePlugin()]),
          abortSignal: controller.signal,
        });

        const events = await collectEvents(agent, parentContext);
        expect(events).toHaveLength(0);
      });

      it('notifies onAgentErrorCallback when plugin beforeAgentCallback throws', async () => {
        const originalError = new Error('plugin before failure');
        const onAgentErrorSpy = vi.fn();

        class ThrowingPlugin extends BasePlugin {
          constructor() {
            super('throwing_plugin');
          }
          override async beforeAgentCallback(): Promise<Content | undefined> {
            throw originalError;
          }
          override async onAgentErrorCallback(params: {
            agent: BaseAgent;
            callbackContext: Context;
            error: Error;
          }): Promise<void> {
            onAgentErrorSpy(params);
          }
        }

        const agent = new MockAgent({name: 'test_agent'});
        const parentContext = new InvocationContext({
          invocationId: 'test_invocation',
          agent,
          session: createSession({
            id: 'test-session',
            appName: 'test-app',
            userId: 'test-user',
          }),
          pluginManager: new PluginManager([new ThrowingPlugin()]),
        });

        await expect(collectEvents(agent, parentContext)).rejects.toThrow(
          "Error in plugin 'throwing_plugin' during 'beforeAgentCallback' callback",
        );
        expect(onAgentErrorSpy).toHaveBeenCalledOnce();
        expect(onAgentErrorSpy.mock.calls[0][0].agent).toBe(agent);
        expect(onAgentErrorSpy.mock.calls[0][0].error.cause).toBe(
          originalError,
        );
      });
    });

    describe('branch preservation', () => {
      it('preserves parentContext.branch on events emitted during runAsync', async () => {
        const agent = new MockAgent({
          name: 'test_agent',
          afterAgentCallback: () => ({
            parts: [{text: 'After callback reply'}],
          }),
        });
        const parentContext = new InvocationContext({
          invocationId: 'test_invocation',
          branch: 'parent_branch',
          agent,
          session: createSession({
            id: 'test-session',
            appName: 'test-app',
            userId: 'test-user',
          }),
          pluginManager: new PluginManager(),
        });

        const events = await collectEvents(agent, parentContext);

        expect(events).toHaveLength(2);
        expect(events[0].author).toBe('test_agent');
        expect(events[0].content?.parts?.[0]?.text).toBe(
          'Response from test_agent',
        );
        expect(events[0].branch).toBe('parent_branch');
        expect(events[1].author).toBe('test_agent');
        expect(events[1].content?.parts?.[0]?.text).toBe(
          'After callback reply',
        );
        expect(events[1].branch).toBe('parent_branch');
      });

      it('preserves parentContext.branch on events emitted during runLive', async () => {
        const agent = new MockAgent({
          name: 'test_agent',
          afterAgentCallback: () => ({
            parts: [{text: 'After live callback reply'}],
          }),
        });
        const parentContext = new InvocationContext({
          invocationId: 'test_invocation',
          branch: 'parent_branch',
          agent,
          session: createSession({
            id: 'test-session',
            appName: 'test-app',
            userId: 'test-user',
          }),
          pluginManager: new PluginManager(),
        });

        const events: Event[] = [];
        for await (const event of agent.runLive(parentContext)) {
          events.push(event);
        }

        expect(events).toHaveLength(2);
        expect(events[0].author).toBe('test_agent');
        expect(events[0].content?.parts?.[0]?.text).toBe(
          'Live response from test_agent',
        );
        expect(events[0].branch).toBe('parent_branch');
        expect(events[1].author).toBe('test_agent');
        expect(events[1].content?.parts?.[0]?.text).toBe(
          'After live callback reply',
        );
        expect(events[1].branch).toBe('parent_branch');
      });
    });
  });

  describe('name validation', () => {
    it('throws when the agent name is not a valid identifier', () => {
      expect(() => new MockAgent({name: 'not an identifier'})).toThrow(
        'Found invalid agent name: "not an identifier"',
      );
    });

    it('throws when the agent name is the reserved name user', () => {
      expect(() => new MockAgent({name: 'user'})).toThrow(
        "Agent name cannot be 'user'",
      );
      expect(new MockAgent({name: 'User'}).name).toBe('User');
      expect(new MockAgent({name: 'USER'}).name).toBe('USER');
    });
  });

  describe('parentAgent and tree lookup', () => {
    it('sets parentAgent for all subAgents', () => {
      const subAgent1 = new MockAgent({name: 'subAgent1'});
      const subAgent2 = new MockAgent({name: 'subAgent2'});
      const parent = new MockAgent({
        name: 'parentAgent',
        subAgents: [subAgent1, subAgent2],
      });

      expect(parent.parentAgent).toBeUndefined();
      expect(subAgent1.parentAgent).toBe(parent);
      expect(subAgent2.parentAgent).toBe(parent);
    });

    it('throws when adding a sub-agent to a second parent agent', () => {
      const subAgent = new MockAgent({name: 'subAgent'});
      const firstParent = new MockAgent({
        name: 'firstParent',
        subAgents: [subAgent],
      });

      expect(
        () =>
          new MockAgent({
            name: 'secondParent',
            subAgents: [subAgent],
          }),
      ).toThrow(
        'Agent "subAgent" already has a parent agent, current parent: "firstParent", trying to add: "secondParent"',
      );
      expect(subAgent.parentAgent).toBe(firstParent);
    });

    it('finds the agent itself and its descendants with findAgent and returns undefined when absent', () => {
      const grandSubAgent1 = new MockAgent({name: 'grandSubAgent1'});
      const grandSubAgent2 = new MockAgent({name: 'grandSubAgent2'});
      const subAgent1 = new MockAgent({
        name: 'subAgent1',
        subAgents: [grandSubAgent1],
      });
      const subAgent2 = new MockAgent({
        name: 'subAgent2',
        subAgents: [grandSubAgent2],
      });
      const parent = new MockAgent({
        name: 'parentAgent',
        subAgents: [subAgent1, subAgent2],
      });

      expect(parent.findAgent(parent.name)).toBe(parent);
      expect(parent.findAgent(subAgent1.name)).toBe(subAgent1);
      expect(parent.findAgent(subAgent2.name)).toBe(subAgent2);
      expect(parent.findAgent(grandSubAgent1.name)).toBe(grandSubAgent1);
      expect(parent.findAgent(grandSubAgent2.name)).toBe(grandSubAgent2);
      expect(subAgent1.findAgent(grandSubAgent1.name)).toBe(grandSubAgent1);
      expect(subAgent1.findAgent(grandSubAgent2.name)).toBeUndefined();
      expect(subAgent2.findAgent(grandSubAgent1.name)).toBeUndefined();
      expect(subAgent2.findAgent(subAgent2.name)).toBe(subAgent2);
      expect(parent.findAgent('nonExistentAgent')).toBeUndefined();
    });

    it('finds only descendants with findSubAgent and excludes the agent itself', () => {
      const grandSubAgent1 = new MockAgent({name: 'grandSubAgent1'});
      const grandSubAgent2 = new MockAgent({name: 'grandSubAgent2'});
      const subAgent1 = new MockAgent({
        name: 'subAgent1',
        subAgents: [grandSubAgent1],
      });
      const subAgent2 = new MockAgent({
        name: 'subAgent2',
        subAgents: [grandSubAgent2],
      });
      const parent = new MockAgent({
        name: 'parentAgent',
        subAgents: [subAgent1, subAgent2],
      });

      expect(parent.findSubAgent(subAgent1.name)).toBe(subAgent1);
      expect(parent.findSubAgent(subAgent2.name)).toBe(subAgent2);
      expect(parent.findSubAgent(grandSubAgent1.name)).toBe(grandSubAgent1);
      expect(parent.findSubAgent(grandSubAgent2.name)).toBe(grandSubAgent2);
      expect(subAgent1.findSubAgent(grandSubAgent1.name)).toBe(grandSubAgent1);
      expect(subAgent1.findSubAgent(grandSubAgent2.name)).toBeUndefined();
      expect(subAgent2.findSubAgent(grandSubAgent1.name)).toBeUndefined();
      expect(subAgent2.findSubAgent(grandSubAgent2.name)).toBe(grandSubAgent2);
      expect(parent.findSubAgent(parent.name)).toBeUndefined();
      expect(parent.findSubAgent('nonExistentAgent')).toBeUndefined();
    });
  });

  describe('generator cleanup on next() rejection', () => {
    it.each(['runAsync', 'runLive'] as const)(
      'calls return(undefined) once on custom %s implementation when next() rejects',
      async (mode) => {
        const returnSpy = vi.fn(
          async (): Promise<IteratorResult<Event, void>> => ({
            value: undefined,
            done: true,
          }),
        );
        const customGenerator: AsyncGenerator<Event, void, void> = {
          next: async () => {
            throw new Error(`custom ${mode} failure`);
          },
          return: returnSpy,
          throw: async (error: unknown) => {
            throw error;
          },
          [Symbol.asyncIterator]() {
            return this;
          },
        };

        const agent = new (class extends BaseAgent {
          protected override runAsyncImpl(): AsyncGenerator<Event, void, void> {
            return customGenerator;
          }
          protected override runLiveImpl(): AsyncGenerator<Event, void, void> {
            return customGenerator;
          }
        })({name: 'rejectingAgent'});

        const parentContext = new InvocationContext({
          invocationId: 'inv-base-reject',
          agent,
          session: createSession({id: 'sess-base-reject', appName: 'test-app'}),
          pluginManager: new PluginManager(),
        });

        await expect(
          (async () => {
            for await (const _ of agent[mode](parentContext)) {
              // Unreachable because next() rejects.
            }
          })(),
        ).rejects.toThrow(`custom ${mode} failure`);

        expect(returnSpy).toHaveBeenCalledTimes(1);
        expect(returnSpy).toHaveBeenCalledWith(undefined);
      },
    );
  });

  describe('validateAgentName', () => {
    it('returns valid identifier names unchanged', () => {
      expect(validateAgentName('validAgent')).toBe('validAgent');
      expect(validateAgentName('agent-2')).toBe('agent-2');
      expect(validateAgentName('User')).toBe('User');
    });

    it('throws when the name is not a valid identifier', () => {
      expect(() => validateAgentName('123invalid')).toThrow(
        /Found invalid agent name: "123invalid"/,
      );
      expect(() => validateAgentName('invalid name')).toThrow(
        /Found invalid agent name: "invalid name"/,
      );
      expect(() => validateAgentName('')).toThrow(
        /Found invalid agent name: ""/,
      );
    });

    it.each([undefined, null, true, 123])(
      'throws when a non-string value (%s) is passed at runtime',
      (invalidName) => {
        expect(() =>
          Reflect.apply(validateAgentName, undefined, [invalidName]),
        ).toThrow(/Found invalid agent name:/);
      },
    );

    it("throws when the name is the reserved 'user' identifier", () => {
      expect(() => validateAgentName('user')).toThrow(
        "Agent name cannot be 'user'. 'user' is reserved for end-user's input.",
      );
    });
  });

  describe('agent state helpers and callback eventActions emission', () => {
    interface SampleAgentState {
      step: string;
    }

    class StatefulTestAgent extends BaseAgent {
      loadRaw(ctx: InvocationContext): BaseAgentState | undefined {
        return this.loadAgentState(ctx);
      }

      loadParsed(
        ctx: InvocationContext,
        parse: (raw: BaseAgentState) => SampleAgentState,
      ): SampleAgentState | undefined {
        return this.loadAgentState(ctx, parse);
      }

      buildStateEvent(ctx: InvocationContext): Event {
        return this.createAgentStateEvent(ctx);
      }

      protected override async *runAsyncImpl(
        ctx: InvocationContext,
      ): AsyncGenerator<Event, void, void> {
        yield createEvent({
          invocationId: ctx.invocationId,
          author: this.name,
          branch: ctx.branch,
          content: {role: 'model', parts: [{text: 'body'}]},
        });
      }

      protected override async *runLiveImpl(): AsyncGenerator<
        Event,
        void,
        void
      > {
        yield* [];
      }
    }

    it('creates isolated shallow copies via createBaseAgentState', () => {
      expect(createBaseAgentState()).toEqual({});
      const input = {step: 'init', count: 1};
      const created = createBaseAgentState(input);
      expect(created).toEqual(input);
      expect(created).not.toBe(input);
    });

    it('loads missing, raw-copied, and parsed state and propagates parser errors', () => {
      const agent = new StatefulTestAgent({name: 'statefulAgent'});
      const ctx = new InvocationContext({
        invocationId: 'inv-state-load',
        agent,
        session: createSession({id: 'sess-state-load', appName: 'state-app'}),
        pluginManager: new PluginManager(),
      });

      expect(agent.loadRaw(ctx)).toBeUndefined();

      const stored = {step: 'resumed'};
      ctx.agentStates[agent.name] = stored;

      const raw = agent.loadRaw(ctx);
      expect(raw).toEqual({step: 'resumed'});
      expect(raw).not.toBe(stored);

      const parsed = agent.loadParsed(ctx, (value) => ({
        step: String(value['step']),
      }));
      expect(parsed).toEqual({step: 'resumed'});

      expect(() =>
        agent.loadParsed(ctx, () => {
          throw new Error('invalid agent state');
        }),
      ).toThrow('invalid agent state');
    });

    it('creates agent state events with shallow-copied agentState, absent state, and endOfAgent', () => {
      const agent = new StatefulTestAgent({name: 'checkpointAgent'});
      const ctx = new InvocationContext({
        invocationId: 'inv-checkpoint',
        branch: 'branch-a',
        agent,
        session: createSession({
          id: 'sess-checkpoint',
          appName: 'checkpoint-app',
        }),
        pluginManager: new PluginManager(),
      });

      const emptyEvent = agent.buildStateEvent(ctx);
      expect(emptyEvent.actions.agentState).toBeUndefined();
      expect(emptyEvent.actions.endOfAgent).toBeUndefined();

      const liveState = {step: 'phase-1'};
      ctx.agentStates[agent.name] = liveState;
      const stateEvent = agent.buildStateEvent(ctx);
      expect(stateEvent.invocationId).toBe('inv-checkpoint');
      expect(stateEvent.author).toBe('checkpointAgent');
      expect(stateEvent.branch).toBe('branch-a');
      expect(stateEvent.actions.agentState).toEqual({step: 'phase-1'});
      expect(stateEvent.actions.agentState).not.toBe(liveState);
      expect(stateEvent.actions.endOfAgent).toBeUndefined();

      ctx.setAgentState(agent.name, {endOfAgent: true});
      const endEvent = agent.buildStateEvent(ctx);
      expect(endEvent.actions.endOfAgent).toBe(true);
      expect(endEvent.actions.agentState).toBeUndefined();
    });

    it('returns undefined from loadAgentState when agent state is unset and omits state fields after setAgentState reset', () => {
      const agent = new StatefulTestAgent({name: 'resettableAgent'});
      const ctx = new InvocationContext({
        invocationId: 'inv-reset',
        agent,
        session: createSession({id: 'sess-reset', appName: 'reset-app'}),
        pluginManager: new PluginManager(),
        resumabilityConfig: createResumabilityConfig({isResumable: false}),
      });

      expect(agent.loadRaw(ctx)).toBeUndefined();

      ctx.setAgentState(agent.name, {endOfAgent: true});
      expect(agent.buildStateEvent(ctx).actions.endOfAgent).toBe(true);

      ctx.setAgentState(agent.name);
      const clearedEvent = agent.buildStateEvent(ctx);
      expect(clearedEvent.actions.agentState).toBeUndefined();
      expect(clearedEvent.actions.endOfAgent).toBeUndefined();
    });

    it('emits events from beforeAgentCallback and afterAgentCallback when non-default eventActions are set without stateDelta', async () => {
      const agent = new StatefulTestAgent({
        name: 'actionEmittingAgent',
        beforeAgentCallback: (callbackContext) => {
          callbackContext.actions.artifactDelta['before.txt'] = 0;
          return undefined;
        },
        afterAgentCallback: (callbackContext) => {
          callbackContext.actions.artifactDelta['after.txt'] = 1;
          return undefined;
        },
      });
      const ctx = new InvocationContext({
        invocationId: 'inv-callback-actions',
        agent,
        session: createSession({
          id: 'sess-callback-actions',
          appName: 'callback-actions-app',
        }),
        pluginManager: new PluginManager(),
      });

      const events: Event[] = [];
      for await (const event of agent.runAsync(ctx)) {
        events.push(event);
      }

      expect(events).toHaveLength(3);
      expect(events[0]?.actions.artifactDelta).toEqual({'before.txt': 0});
      expect(events[1]?.content?.parts?.[0]?.text).toBe('body');
      expect(events[2]?.actions.artifactDelta).toEqual({'after.txt': 1});
    });
  });

  describe('duplicate agent name warnings', () => {
    let warnSpy: MockInstance<typeof logger.warn>;

    beforeEach(() => {
      warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => {});
    });

    afterEach(() => {
      vi.restoreAllMocks();
    });

    it('warns on a single duplicate direct sub-agent name while keeping first depth-first match', () => {
      const sub1 = mockAgent('dupAgent');
      const parent = mockAgent('parentAgent', [sub1, mockAgent('dupAgent')]);

      expectDuplicateNameWarning(warnSpy, '`dupAgent`');
      expect(parent.findAgent('dupAgent')).toBe(sub1);
    });

    it('reports multiple duplicate direct sub-agent names once each in sorted order', () => {
      mockAgent('parentAgent', [
        mockAgent('dupBeta'),
        mockAgent('uniqueAgent'),
        mockAgent('dupBeta'),
        mockAgent('dupAlpha'),
        mockAgent('dupAlpha'),
      ]);

      expectDuplicateNameWarning(warnSpy, '`dupAlpha`, `dupBeta`');
    });

    it('reports a triplicated sub-agent name once', () => {
      mockAgent('parentAgent', [
        mockAgent('tripleDup'),
        mockAgent('uniqueAgent'),
        mockAgent('tripleDup'),
        mockAgent('tripleDup'),
      ]);

      expectDuplicateNameWarning(warnSpy, '`tripleDup`');
    });

    it('does not warn when all direct sub-agent names are unique', () => {
      mockAgent('parentAgent', [
        mockAgent('subOne'),
        mockAgent('subTwo'),
        mockAgent('subThree'),
      ]);

      expect(warnSpy).not.toHaveBeenCalled();
    });

    it('does not warn when subAgents is empty', () => {
      mockAgent('parentAgent', []);

      expect(warnSpy).not.toHaveBeenCalled();
    });

    it('warns when cousins under different parents share a name and findAgent returns first match', () => {
      const leftLeaf = mockAgent('sharedLeaf');
      const root = mockAgent('rootAgent', [
        mockAgent('leftBranch', [leftLeaf]),
        mockAgent('rightBranch', [mockAgent('sharedLeaf')]),
      ]);

      expectDuplicateNameWarning(warnSpy, '`sharedLeaf`');
      expect(root.findAgent('sharedLeaf')).toBe(leftLeaf);
    });

    it('warns when a parent shares a name with a descendant and findAgent returns the parent', () => {
      const root = mockAgent('sharedName', [
        mockAgent('middleAgent', [mockAgent('sharedName')]),
      ]);

      expectDuplicateNameWarning(warnSpy, '`sharedName`');
      expect(root.findAgent('sharedName')).toBe(root);
    });

    it('warns once when a parent shares a name with multiple sibling branches', () => {
      mockAgent('sharedName', [
        mockAgent('sharedName'),
        mockAgent('sharedName'),
      ]);

      expectDuplicateNameWarning(warnSpy, '`sharedName`');
    });

    it('warns only for cousin collisions when a subtree also has internal duplicates', () => {
      const left = mockAgent('leftBranch', [
        mockAgent('innerDup'),
        mockAgent('innerDup'),
        mockAgent('cousinShared'),
      ]);
      const right = mockAgent('rightBranch', [mockAgent('cousinShared')]);
      warnSpy.mockClear();

      mockAgent('rootAgent', [left, right]);

      expectDuplicateNameWarning(warnSpy, '`cousinShared`');
      expect(warnSpy.mock.calls[0]?.[0]).not.toContain('innerDup');
    });

    it('does not re-warn when an ancestor wraps a child with internal duplicates', () => {
      const child = mockAgent('childBranch', [
        mockAgent('innerDup'),
        mockAgent('innerDup'),
      ]);
      warnSpy.mockClear();

      mockAgent('rootAgent', [child]);

      expect(warnSpy).not.toHaveBeenCalled();
    });

    it('warns before throwing when the same sub-agent instance is passed twice to constructor', () => {
      const reused = mockAgent('reusedAgent');

      expect(() => mockAgent('parentAgent', [reused, reused])).toThrow(
        'already has a parent agent',
      );
      expectDuplicateNameWarning(warnSpy, '`reusedAgent`');
    });

    it('tolerates partial mock sub-agents that omit subAgents', () => {
      // Simulate a partial mock sub-agent omitting subAgents at the public BaseAgent boundary.
      const partialMock = {name: 'partialMockChild'} as unknown as BaseAgent;

      const parent = mockAgent('parentAgent', [partialMock]);

      expect(warnSpy).not.toHaveBeenCalled();
      expect(parent.subAgents).toEqual([partialMock]);
    });
  });
});
