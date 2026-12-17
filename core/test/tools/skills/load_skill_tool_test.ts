/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  Context,
  InvocationContext,
  LoadSkillTool,
  Skill,
  SkillToolset,
} from '@google/adk';
import {describe, expect, it} from 'vitest';
import {internalStateKey} from '../../../src/sessions/internal_state.js';

describe('LoadSkillTool', () => {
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

  it('loads skill instructions and updates state', async () => {
    const toolset = new SkillToolset([mockSkill]);
    const tool = new LoadSkillTool(toolset);

    const toolContext = createMockContext('test-agent');

    const result = await tool.runAsync({
      args: {name: 'test-skill'},
      toolContext,
    });

    expect(result).toEqual({
      skill_name: 'test-skill',
      instructions: 'Test instructions',
      frontmatter: mockSkill.frontmatter,
      resources: ['references/doc.md', 'assets/image.png', 'scripts/run.sh'],
    });

    expect(
      toolContext.state.get(internalStateKey('activated_skill_test-agent')),
    ).toEqual(['test-skill']);
    expect(
      toolContext.state.get('_adk_activated_skill_test-agent'),
    ).toBeUndefined();
  });

  it('returns resource paths instead of resource contents', async () => {
    const tool = new LoadSkillTool(new SkillToolset([mockSkill]));

    const result = await tool.runAsync({
      args: {name: 'test-skill'},
      toolContext: createMockContext(),
    });

    expect(result).toHaveProperty('resources', [
      'references/doc.md',
      'assets/image.png',
      'scripts/run.sh',
    ]);
  });

  it('omits resources when the skill has none', async () => {
    const emptySkill: Skill = {
      frontmatter: {name: 'empty-skill', description: 'An empty skill'},
      instructions: 'Empty instructions',
      resources: {references: {}, assets: {}, scripts: {}},
    };
    const tool = new LoadSkillTool(new SkillToolset([emptySkill]));

    const result = await tool.runAsync({
      args: {name: 'empty-skill'},
      toolContext: createMockContext(),
    });

    expect(result).not.toHaveProperty('resources');
  });

  it('omits resources when the skill has no resources field', async () => {
    const bareSkill: Skill = {
      frontmatter: {name: 'bare-skill', description: 'A bare skill'},
      instructions: 'Bare instructions',
    };
    const tool = new LoadSkillTool(new SkillToolset([bareSkill]));

    const result = await tool.runAsync({
      args: {name: 'bare-skill'},
      toolContext: createMockContext(),
    });

    expect(result).not.toHaveProperty('resources');
  });

  it('returns error if skill not found', async () => {
    const toolset = new SkillToolset([]);
    const tool = new LoadSkillTool(toolset);
    const result = await tool.runAsync({
      args: {name: 'unknown-skill'},
      toolContext: createMockContext(),
    });
    expect(result).toEqual({
      error: "Skill 'unknown-skill' not found.",
      error_code: 'SKILL_NOT_FOUND',
    });
  });

  it.each(['constructor', 'toString', '__proto__'])(
    'returns SKILL_NOT_FOUND for prototype key %s',
    async (key) => {
      const toolset = new SkillToolset([mockSkill]);
      const tool = new LoadSkillTool(toolset);

      const defaultResult = await tool.runAsync({
        args: {name: key},
        toolContext: createMockContext(),
      });
      expect(defaultResult).toEqual({
        error: `Skill '${key}' not found.`,
        error_code: 'SKILL_NOT_FOUND',
      });

      toolset.skills = {};
      const reassignedResult = await tool.runAsync({
        args: {name: key},
        toolContext: createMockContext(),
      });
      expect(reassignedResult).toEqual({
        error: `Skill '${key}' not found.`,
        error_code: 'SKILL_NOT_FOUND',
      });
    },
  );

  it.each([
    ['array wrapping existing skill name', ['test-skill']],
    ['plain object', {name: 'test-skill'}],
    ['number', 42],
    ['null', null],
  ])(
    'rejects non-string skill name (%s) without mutating activated state',
    async (_label, badName) => {
      const toolset = new SkillToolset([mockSkill]);
      const tool = new LoadSkillTool(toolset);
      const toolContext = createMockContext('test-agent');

      const result = await tool.runAsync({
        args: {name: badName},
        toolContext,
      });

      expect(result).toEqual({
        error: 'Skill name is required.',
        error_code: 'MISSING_SKILL_NAME',
      });
      expect(
        toolContext.state.get(internalStateKey('activated_skill_test-agent')),
      ).toBeUndefined();
    },
  );

  it('recovers when activated-skill state holds a non-array value', async () => {
    const toolset = new SkillToolset([mockSkill]);
    const tool = new LoadSkillTool(toolset);
    const stateKey = internalStateKey('activated_skill_test-agent');
    const toolContext = new Context({
      invocationContext: {
        session: {state: {[stateKey]: 'corrupted-value'}},
        agent: {name: 'test-agent'},
      } as unknown as InvocationContext,
    });

    const result = await tool.runAsync({
      args: {name: 'test-skill'},
      toolContext,
    });

    expect(result).toEqual({
      skill_name: 'test-skill',
      instructions: 'Test instructions',
      frontmatter: mockSkill.frontmatter,
      resources: ['references/doc.md', 'assets/image.png', 'scripts/run.sh'],
    });
    expect(toolContext.state.get(stateKey)).toEqual(['test-skill']);
  });
});
