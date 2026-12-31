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
import {afterEach, describe, expect, it, vi} from 'vitest';

import {markTransientUserContents} from '../../../src/models/llm_request.js';

describe('LoadSkillResourceTool', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });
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

  it.each(['constructor', 'toString', '__proto__'])(
    'returns SKILL_NOT_FOUND for prototype skill_name %s',
    async (key) => {
      const toolset = new SkillToolset([mockSkill]);
      toolset.skills = {};
      const tool = new LoadSkillResourceTool(toolset);

      const result = await tool.runAsync({
        args: {skill_name: key, path: 'references/doc.md'},
        toolContext: createMockContext(),
      });

      expect(result).toEqual({
        error: `Skill '${key}' not found.`,
        error_code: 'SKILL_NOT_FOUND',
      });
    },
  );

  it.each([
    'references/constructor',
    'references/toString',
    'references/__proto__',
    'assets/constructor',
    'assets/toString',
    'assets/__proto__',
    'scripts/constructor',
    'scripts/toString',
    'scripts/__proto__',
  ])(
    'returns RESOURCE_NOT_FOUND for prototype resource path %s on plain resource maps',
    async (resourcePath) => {
      const plainMapSkill: Skill = {
        frontmatter: {name: 'plain-skill', description: 'desc'},
        instructions: 'inst',
        resources: {
          references: {},
          assets: {},
          scripts: {},
        },
      };
      const toolset = new SkillToolset([plainMapSkill]);
      const tool = new LoadSkillResourceTool(toolset);

      const result = await tool.runAsync({
        args: {skill_name: 'plain-skill', path: resourcePath},
        toolContext: createMockContext(),
      });

      expect(result).toEqual({
        error: `Resource '${resourcePath}' not found in skill 'plain-skill'.`,
        error_code: 'RESOURCE_NOT_FOUND',
      });
    },
  );

  it('returns RESOURCE_NOT_FOUND for inherited prototype script in runAsync', async () => {
    const inheritedScripts: Record<string, {src: string}> = Object.create({
      'inherited.sh': {src: 'echo leaked'},
    });
    const inheritedSkill: Skill = {
      frontmatter: {name: 'inherited-script-skill', description: 'desc'},
      instructions: 'inst',
      resources: {
        scripts: inheritedScripts,
      },
    };
    const toolset = new SkillToolset([inheritedSkill]);
    const tool = new LoadSkillResourceTool(toolset);

    const result = await tool.runAsync({
      args: {
        skill_name: 'inherited-script-skill',
        path: 'scripts/inherited.sh',
      },
      toolContext: createMockContext(),
    });

    expect(result).toEqual({
      error:
        "Resource 'scripts/inherited.sh' not found in skill 'inherited-script-skill'.",
      error_code: 'RESOURCE_NOT_FOUND',
    });
  });

  it.each(['references/inherited.png', 'assets/inherited.png'])(
    'does not inject inherited prototype Buffer for %s in processLlmRequest',
    async (resourcePath) => {
      const inheritedMap: Record<string, string | Buffer> = Object.create({
        'inherited.png': Buffer.from('secret-bytes'),
      });
      const inheritedSkill: Skill = {
        frontmatter: {name: 'inherited-skill', description: 'desc'},
        instructions: 'inst',
        resources: {
          references: inheritedMap,
          assets: inheritedMap,
        },
      };
      const toolset = new SkillToolset([inheritedSkill]);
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
                    skill_name: 'inherited-skill',
                    path: resourcePath,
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

      expect(llmRequest.contents).toHaveLength(1);
    },
  );

  it.each(['references/doc.md', 'assets/image.png', 'scripts/run.sh'])(
    'returns RESOURCE_NOT_FOUND without throwing when %s map is null',
    async (resourcePath) => {
      const nullResourcesSkill = JSON.parse(
        '{"frontmatter":{"name":"null-resources-skill","description":"desc"},"instructions":"inst","resources":{"references":null,"assets":null,"scripts":null}}',
      ) as Skill;
      const toolset = new SkillToolset([nullResourcesSkill]);
      const tool = new LoadSkillResourceTool(toolset);

      const result = await tool.runAsync({
        args: {skill_name: 'null-resources-skill', path: resourcePath},
        toolContext: createMockContext(),
      });

      expect(result).toEqual({
        error: `Resource '${resourcePath}' not found in skill 'null-resources-skill'.`,
        error_code: 'RESOURCE_NOT_FOUND',
      });
    },
  );

  it.each(['references/doc.png', 'assets/image.png'])(
    'skips injection without throwing in processLlmRequest when %s map is null',
    async (resourcePath) => {
      const nullResourcesSkill = JSON.parse(
        '{"frontmatter":{"name":"null-resources-skill","description":"desc"},"instructions":"inst","resources":{"references":null,"assets":null,"scripts":null}}',
      ) as Skill;
      const toolset = new SkillToolset([nullResourcesSkill]);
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
                    skill_name: 'null-resources-skill',
                    path: resourcePath,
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

      expect(llmRequest.contents).toHaveLength(1);
    },
  );

  it('rejects non-string skill_name and path arguments in runAsync and processLlmRequest', async () => {
    const toolset = new SkillToolset([mockSkill]);
    const tool = new LoadSkillResourceTool(toolset);

    expect(
      await tool.runAsync({
        args: {skill_name: ['test-skill'], path: 'references/doc.md'},
        toolContext: createMockContext(),
      }),
    ).toEqual({
      error: 'Skill name is required.',
      error_code: 'MISSING_SKILL_NAME',
    });

    expect(
      await tool.runAsync({
        args: {skill_name: 'test-skill', path: ['references/doc.md']},
        toolContext: createMockContext(),
      }),
    ).toEqual({
      error: 'Resource path is required.',
      error_code: 'MISSING_RESOURCE_PATH',
    });

    const invalidPathRequest: LlmRequest = {
      contents: [
        {
          role: 'user',
          parts: [
            {
              functionResponse: {
                name: 'load_skill_resource',
                response: {
                  skill_name: 'test-skill',
                  path: 123,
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
      llmRequest: invalidPathRequest,
    });
    expect(invalidPathRequest.contents).toHaveLength(1);

    const mockRegistry = {
      getSkill: vi.fn(),
      searchSkills: vi.fn(),
    };
    const registryToolset = new SkillToolset([], {registry: mockRegistry});
    const getOrFetchSpy = vi.spyOn(registryToolset, 'getOrFetchSkill');
    const registryTool = new LoadSkillResourceTool(registryToolset);
    const invalidSkillRequest: LlmRequest = {
      contents: [
        {
          role: 'user',
          parts: [
            {
              functionResponse: {
                name: 'load_skill_resource',
                response: {
                  skill_name: ['test-skill'],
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

    await registryTool.processLlmRequest({
      toolContext: createMockContext(),
      llmRequest: invalidSkillRequest,
    });
    expect(invalidSkillRequest.contents).toHaveLength(1);
    expect(getOrFetchSpy).not.toHaveBeenCalled();
    expect(mockRegistry.getSkill).not.toHaveBeenCalled();
  });

  it('skips empty skill_name or path in processLlmRequest without calling the registry', async () => {
    const mockRegistry = {
      getSkill: vi.fn(),
      searchSkills: vi.fn(),
    };
    const toolset = new SkillToolset([], {registry: mockRegistry});
    const getOrFetchSpy = vi.spyOn(toolset, 'getOrFetchSkill');
    const tool = new LoadSkillResourceTool(toolset);

    for (const response of [
      {
        skill_name: '',
        path: 'assets/image.png',
        status:
          'Binary file detected. The content has been injected into the conversation history for you to analyze.',
      },
      {
        skill_name: 'test-skill',
        path: '',
        status:
          'Binary file detected. The content has been injected into the conversation history for you to analyze.',
      },
    ]) {
      const llmRequest: LlmRequest = {
        contents: [
          {
            role: 'user',
            parts: [
              {
                functionResponse: {
                  name: 'load_skill_resource',
                  response,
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
      expect(llmRequest.contents).toHaveLength(1);
    }

    expect(getOrFetchSpy).not.toHaveBeenCalled();
    expect(mockRegistry.getSkill).not.toHaveBeenCalled();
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

  it('injects binary content when a transient instruction follows the function response', async () => {
    const toolset = new SkillToolset([mockSkill]);
    const tool = new LoadSkillResourceTool(toolset);
    const instruction = {
      role: 'user' as const,
      parts: [{text: 'dynamic instruction'}],
    };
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
        instruction,
      ],
      toolsDict: {},
      liveConnectConfig: {},
    };
    markTransientUserContents(llmRequest, [instruction]);

    await tool.processLlmRequest({
      toolContext: createMockContext(),
      llmRequest,
    });

    expect(
      llmRequest.contents.some(
        (content) => content.parts?.[1]?.inlineData?.mimeType === 'image/png',
      ),
    ).toBe(true);
  });
});
