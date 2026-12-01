/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  Context,
  InvocationContext,
  LlmRequest,
  LoadSkillResourceTool,
  Skill,
  SkillToolset,
} from '@google/adk';
import {describe, expect, it} from 'vitest';

describe('LoadSkillResourceTool', () => {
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

  it('loads text resource', async () => {
    const toolset = new SkillToolset([mockSkill]);
    const tool = new LoadSkillResourceTool(toolset);
    const result = await tool.runAsync({
      args: {skill_name: 'test-skill', path: 'references/doc.md'},
      toolContext: createMockContext(),
    });
    expect(result).toEqual({
      skill_name: 'test-skill',
      path: 'references/doc.md',
      content: 'Doc content',
    });
  });

  it('loads script resource', async () => {
    const toolset = new SkillToolset([mockSkill]);
    const tool = new LoadSkillResourceTool(toolset);
    const result = await tool.runAsync({
      args: {skill_name: 'test-skill', path: 'scripts/run.sh'},
      toolContext: createMockContext(),
    });
    expect(result).toEqual({
      skill_name: 'test-skill',
      path: 'scripts/run.sh',
      content: 'echo hello',
    });
  });

  it('handles binary files by returning status', async () => {
    const toolset = new SkillToolset([mockSkill]);
    const tool = new LoadSkillResourceTool(toolset);
    const result = await tool.runAsync({
      args: {skill_name: 'test-skill', path: 'assets/image.png'},
      toolContext: createMockContext(),
    });
    expect(result).toEqual({
      skill_name: 'test-skill',
      path: 'assets/image.png',
      status:
        'Binary file detected. The content has been injected into the conversation history for you to analyze.',
    });
  });

  it('returns error on invalid path', async () => {
    const toolset = new SkillToolset([mockSkill]);
    const tool = new LoadSkillResourceTool(toolset);
    const result = await tool.runAsync({
      args: {skill_name: 'test-skill', path: 'invalid/path.md'},
      toolContext: createMockContext(),
    });
    expect(result).toEqual({
      error: "Path must start with 'references/', 'assets/', or 'scripts/'.",
      error_code: 'INVALID_RESOURCE_PATH',
    });
  });

  it('returns error if resource not found', async () => {
    const toolset = new SkillToolset([mockSkill]);
    const tool = new LoadSkillResourceTool(toolset);
    const result = await tool.runAsync({
      args: {skill_name: 'test-skill', path: 'references/nonexistent.md'},
      toolContext: createMockContext(),
    });
    expect(result).toEqual({
      error:
        "Resource 'references/nonexistent.md' not found in skill 'test-skill'.",
      error_code: 'RESOURCE_NOT_FOUND',
    });
  });

  it('handles /../ in paths correctly to resolve resources', async () => {
    const toolset = new SkillToolset([mockSkill]);
    const tool = new LoadSkillResourceTool(toolset);
    const result = await tool.runAsync({
      args: {
        skill_name: 'test-skill',
        path: 'references/../references/doc.md',
      },
      toolContext: createMockContext(),
    });
    expect(result).toEqual({
      skill_name: 'test-skill',
      path: 'references/doc.md',
      content: 'Doc content',
    });
  });

  it('handles traversing from one resource folder to another via /../', async () => {
    const toolset = new SkillToolset([mockSkill]);
    const tool = new LoadSkillResourceTool(toolset);
    const result = await tool.runAsync({
      args: {
        skill_name: 'test-skill',
        path: 'references/../assets/image.png',
      },
      toolContext: createMockContext(),
    });
    expect(result).toEqual({
      skill_name: 'test-skill',
      path: 'assets/image.png',
      status:
        'Binary file detected. The content has been injected into the conversation history for you to analyze.',
    });
  });

  it('blocks traversing completely outside resource directories via /../', async () => {
    const toolset = new SkillToolset([mockSkill]);
    const tool = new LoadSkillResourceTool(toolset);
    const result = await tool.runAsync({
      args: {skill_name: 'test-skill', path: 'references/../../secrets.txt'},
      toolContext: createMockContext(),
    });
    expect(result).toEqual({
      error: "Path must start with 'references/', 'assets/', or 'scripts/'.",
      error_code: 'INVALID_RESOURCE_PATH',
    });
  });

  it('injects binary content in processLlmRequest', async () => {
    const toolset = new SkillToolset([mockSkill]);
    const tool = new LoadSkillResourceTool(toolset);

    const llmRequest: LlmRequest = {
      contents: [
        {
          role: 'user',
          parts: [
            {
              functionResponse: {
                name: 'load_skill_resource',
                response: {
                  skill_name: 'test-skill',
                  path: 'assets/image.png',
                  status:
                    'Binary file detected. The content has been injected into the conversation history for you to analyze.',
                },
              },
            },
          ],
        },
      ],
      toolsDict: {},
      liveConnectConfig: {},
    };

    await tool.processLlmRequest({
      toolContext: createMockContext(),
      llmRequest,
    });

    expect(llmRequest.contents.length).toBe(2);
    expect(llmRequest.contents[1].role).toBe('user');
    expect(llmRequest.contents[1].parts?.[1]?.inlineData?.data).toBe(
      Buffer.from('fake image data').toString('base64'),
    );
    expect(llmRequest.contents[1]?.parts?.[1].inlineData?.mimeType).toBe(
      'image/png',
    );
  });

  it('uses default mime type for unknown extension in processLlmRequest', async () => {
    const mockSkillWithUnknownExt: Skill = {
      frontmatter: {name: 'test-skill', description: 'desc'},
      instructions: 'inst',
      resources: {
        assets: {
          'file.unknown': Buffer.from('data'),
        },
      },
    };
    const toolset = new SkillToolset([mockSkillWithUnknownExt]);
    const tool = new LoadSkillResourceTool(toolset);

    const llmRequest: LlmRequest = {
      contents: [
        {
          role: 'user',
          parts: [
            {
              functionResponse: {
                name: 'load_skill_resource',
                response: {
                  skill_name: 'test-skill',
                  path: 'assets/file.unknown',
                  status:
                    'Binary file detected. The content has been injected into the conversation history for you to analyze.',
                },
              },
            },
          ],
        },
      ],
      toolsDict: {},
      liveConnectConfig: {},
    };

    await tool.processLlmRequest({
      toolContext: createMockContext(),
      llmRequest,
    });

    expect(llmRequest.contents[1]?.parts?.[1]?.inlineData?.mimeType).toBe(
      'application/octet-stream',
    );
  });

  it.each(['constructor', 'toString', '__proto__', 'hasOwnProperty'])(
    'returns SKILL_NOT_FOUND for skill name %s',
    async (name) => {
      const toolset = new SkillToolset([mockSkill]);
      const tool = new LoadSkillResourceTool(toolset);
      const result = await tool.runAsync({
        args: {skill_name: name, path: 'references/doc.md'},
        toolContext: createMockContext(),
      });
      expect(result).toEqual({
        error: `Skill '${name}' not found.`,
        error_code: 'SKILL_NOT_FOUND',
      });
    },
  );

  it.each(
    ['references', 'assets', 'scripts'].flatMap((dir) =>
      ['constructor', 'toString', '__proto__', 'hasOwnProperty'].map(
        (name) => `${dir}/${name}`,
      ),
    ),
  )('returns RESOURCE_NOT_FOUND for %s', async (path) => {
    const toolset = new SkillToolset([mockSkill]);
    const tool = new LoadSkillResourceTool(toolset);
    const result = await tool.runAsync({
      args: {skill_name: 'test-skill', path},
      toolContext: createMockContext(),
    });
    expect(result).toEqual({
      error: `Resource '${path}' not found in skill 'test-skill'.`,
      error_code: 'RESOURCE_NOT_FOUND',
    });
  });

  it('resolves a skill and resources literally named constructor', async () => {
    const constructorSkill: Skill = {
      frontmatter: {name: 'constructor', description: 'desc'},
      instructions: 'inst',
      resources: {
        references: {constructor: 'Ref content'},
        assets: {constructor: Buffer.from('asset data')},
        scripts: {constructor: {src: 'echo constructor'}},
      },
    };
    const tool = new LoadSkillResourceTool(
      new SkillToolset([constructorSkill]),
    );

    for (const [path, content] of [
      ['references/constructor', 'Ref content'],
      ['scripts/constructor', 'echo constructor'],
    ]) {
      expect(
        await tool.runAsync({
          args: {skill_name: 'constructor', path},
          toolContext: createMockContext(),
        }),
      ).toEqual({skill_name: 'constructor', path, content});
    }

    const llmRequest: LlmRequest = {
      contents: [
        {
          role: 'user',
          parts: [
            {
              functionResponse: {
                name: 'load_skill_resource',
                response: (await tool.runAsync({
                  args: {skill_name: 'constructor', path: 'assets/constructor'},
                  toolContext: createMockContext(),
                })) as Record<string, unknown>,
              },
            },
          ],
        },
      ],
      toolsDict: {},
      liveConnectConfig: {},
    };
    await tool.processLlmRequest({
      toolContext: createMockContext(),
      llmRequest,
    });
    expect(llmRequest.contents[1]?.parts?.[1]?.inlineData?.data).toBe(
      Buffer.from('asset data').toString('base64'),
    );
  });

  it('returns RESOURCE_NOT_FOUND for a script own key with an undefined value', async () => {
    const skill = {
      ...mockSkill,
      resources: {scripts: {'missing.sh': undefined}},
    } as unknown as Skill;
    const tool = new LoadSkillResourceTool(new SkillToolset([skill]));
    const result = await tool.runAsync({
      args: {skill_name: 'test-skill', path: 'scripts/missing.sh'},
      toolContext: createMockContext(),
    });
    expect(result).toEqual({
      error: "Resource 'scripts/missing.sh' not found in skill 'test-skill'.",
      error_code: 'RESOURCE_NOT_FOUND',
    });
  });

  it.each(['references/constructor', 'assets/toString', 'assets/__proto__'])(
    'injects nothing in processLlmRequest for %s',
    async (path) => {
      const tool = new LoadSkillResourceTool(new SkillToolset([mockSkill]));
      const llmRequest: LlmRequest = {
        contents: [
          {
            role: 'user',
            parts: [
              {
                functionResponse: {
                  name: 'load_skill_resource',
                  response: {
                    skill_name: 'test-skill',
                    path,
                    status:
                      'Binary file detected. The content has been injected into the conversation history for you to analyze.',
                  },
                },
              },
            ],
          },
        ],
        toolsDict: {},
        liveConnectConfig: {},
      };
      await tool.processLlmRequest({
        toolContext: createMockContext(),
        llmRequest,
      });
      expect(llmRequest.contents.length).toBe(1);
    },
  );
});
