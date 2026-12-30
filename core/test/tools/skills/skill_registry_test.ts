/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {Client} from '@google-cloud/agentplatform';
import {
  Context,
  GCPSkillRegistry,
  InputValidationError,
  InvocationContext,
  LlmRequest,
  LoadSkillResourceTool,
  LoadSkillTool,
  RunSkillScriptTool,
  SearchSkillsTool,
  Skill,
  SkillToolset,
  loadSkillFromZipBuffer,
} from '@google/adk';
import AdmZip from 'adm-zip';
import {afterEach, describe, expect, it, vi} from 'vitest';
import {logger} from '../../../src/utils/logger.js';

describe('skill_registry', () => {
  function createMockContext(agentName = 'test-agent') {
    return new Context({
      invocationContext: {
        invocationId: 'inv-123',
        session: {state: {}},
        agent: {name: agentName},
      } as unknown as InvocationContext,
    });
  }

  const validSkillMd = `---
name: test-remote-skill
description: A test remote skill
---
Instruction body`;

  function createValidZipBuffer() {
    const zip = new AdmZip();
    zip.addFile('SKILL.md', Buffer.from(validSkillMd, 'utf-8'));
    zip.addFile('references/ref1.md', Buffer.from('ref content', 'utf-8'));
    zip.addFile('assets/asset1.txt', Buffer.from('asset content', 'utf-8'));
    zip.addFile('scripts/run.sh', Buffer.from('echo hello', 'utf-8'));
    zip.addFile('__pycache__/cache.pyc', Buffer.from('dummy', 'utf-8'));
    zip.addFile('references/subdir/', Buffer.from(''));
    zip.addFile('references/', Buffer.from(''));
    return zip.toBuffer();
  }

  describe('loadSkillFromZipBuffer', () => {
    it('successfully loads a skill with all resources from zip buffer', () => {
      const zipBuffer = createValidZipBuffer();
      const skill = loadSkillFromZipBuffer(zipBuffer);

      expect(skill.frontmatter.name).toBe('test-remote-skill');
      expect(skill.instructions).toBe('Instruction body');
      expect(skill.resources?.references?.['ref1.md']).toBe('ref content');
      expect(skill.resources?.assets?.['asset1.txt']).toBe('asset content');
      expect(skill.resources?.scripts?.['run.sh']?.src).toBe('echo hello');
    });

    it('throws error if SKILL.md is missing', () => {
      const zip = new AdmZip();
      zip.addFile('dummy.txt', Buffer.from('hello'));
      expect(() => loadSkillFromZipBuffer(zip.toBuffer())).toThrow(
        'SKILL.md not found in zipped filesystem.',
      );
    });
  });

  describe('GCPSkillRegistry', () => {
    it('initializes with default options', () => {
      const envProj = process.env.GOOGLE_CLOUD_PROJECT;
      process.env.GOOGLE_CLOUD_PROJECT = 'mock-env-proj';
      const reg = new GCPSkillRegistry();
      expect(reg).toBeDefined();
      if (envProj === undefined) {
        delete process.env.GOOGLE_CLOUD_PROJECT;
      } else {
        process.env.GOOGLE_CLOUD_PROJECT = envProj;
      }
    });

    it('getSkill fetches and extracts a zipped skill', async () => {
      const zipBuffer = createValidZipBuffer();
      const mockClient = {
        apiClient: {
          request: vi.fn().mockResolvedValue({
            json: vi.fn().mockResolvedValue({
              zippedFilesystem: zipBuffer.toString('base64'),
            }),
          }),
        },
      };

      const reg = new GCPSkillRegistry({
        client: mockClient as unknown as Client,
      });
      const skill = await reg.getSkill('test-remote-skill');
      expect(skill.frontmatter.name).toBe('test-remote-skill');
    });

    it('getSkill handles zipped_filesystem snake_case format', async () => {
      const zipBuffer = createValidZipBuffer();
      const mockClient = {
        apiClient: {
          request: vi.fn().mockResolvedValue({
            json: vi.fn().mockResolvedValue({
              zipped_filesystem: zipBuffer.toString('base64'),
            }),
          }),
        },
      };

      const reg = new GCPSkillRegistry({
        client: mockClient as unknown as Client,
      });
      const skill = await reg.getSkill('test-remote-skill');
      expect(skill.frontmatter.name).toBe('test-remote-skill');
    });

    it('getSkill throws error if zippedFilesystem is missing', async () => {
      const mockClient = {
        apiClient: {
          request: vi.fn().mockResolvedValue({
            json: vi.fn().mockResolvedValue({}),
          }),
        },
      };

      const reg = new GCPSkillRegistry({
        client: mockClient as unknown as Client,
      });
      await expect(reg.getSkill('missing-zip')).rejects.toThrow(
        "Skill 'missing-zip' does not contain zipped filesystem.",
      );
    });

    it('searchSkills retrieves and formats search results', async () => {
      const mockClient = {
        apiClient: {
          request: vi.fn().mockResolvedValue({
            json: vi.fn().mockResolvedValue({
              retrievedSkills: [
                {
                  skillName: 'projects/proj/locations/loc/skills/found-skill',
                  description: 'A found skill',
                },
              ],
            }),
          }),
        },
      };

      const reg = new GCPSkillRegistry({
        client: mockClient as unknown as Client,
      });
      const results = await reg.searchSkills('find skill');
      expect(results.length).toBe(1);
      expect(results[0].name).toBe('found-skill');
      expect(results[0].description).toBe('A found skill');
    });

    it('searchSkills handles snake_case retrieved_skills response', async () => {
      const mockClient = {
        apiClient: {
          request: vi.fn().mockResolvedValue({
            json: vi.fn().mockResolvedValue({
              retrieved_skills: [
                {
                  skill_name: 'projects/proj/locations/loc/skills/found-skill',
                  description: 'A found skill',
                },
              ],
            }),
          }),
        },
      };

      const reg = new GCPSkillRegistry({
        client: mockClient as unknown as Client,
      });
      const results = await reg.searchSkills('find skill');
      expect(results.length).toBe(1);
      expect(results[0].name).toBe('found-skill');
    });

    it('searchSkills returns empty array when retrievedSkills is empty', async () => {
      const mockClient = {
        apiClient: {
          request: vi.fn().mockResolvedValue({
            json: vi.fn().mockResolvedValue({}),
          }),
        },
      };

      const reg = new GCPSkillRegistry({
        client: mockClient as unknown as Client,
      });
      const results = await reg.searchSkills('find skill');
      expect(results.length).toBe(0);
    });
    it('searchSkills handles empty skillName and description fallback', async () => {
      const mockClient = {
        apiClient: {
          request: vi.fn().mockResolvedValue({
            json: vi.fn().mockResolvedValue({
              retrievedSkills: [{}],
            }),
          }),
        },
      };

      const reg = new GCPSkillRegistry({
        client: mockClient as unknown as Client,
      });
      const results = await reg.searchSkills('find skill');
      expect(results.length).toBe(1);
      expect(results[0].name).toBe('');
      expect(results[0].description).toBe('');
    });

    describe('input validation and URL construction', () => {
      class StubAuthVertexClient extends Client {
        constructor(options: {project: string; location: string}) {
          super(options);
          vi.spyOn(
            this.apiClient.clientOptions.auth,
            'addAuthHeaders',
          ).mockImplementation(async (headers: Headers) => {
            headers.set('Authorization', 'Bearer test-token');
          });
        }
      }

      afterEach(() => {
        vi.unstubAllEnvs();
        vi.unstubAllGlobals();
        vi.restoreAllMocks();
      });

      it.each([
        {projectId: '../bad-project', location: 'us-central1'},
        {projectId: '', location: 'us-central1'},
        {projectId: 'valid-project', location: 'evil.example#'},
        {projectId: 'valid-project', location: 'us-central1/foo'},
        {projectId: 'valid-project', location: ''},
      ])(
        'constructor rejects invalid projectId/location options %j with InputValidationError',
        (badOptions) => {
          expect(() => new GCPSkillRegistry(badOptions)).toThrow(
            InputValidationError,
          );
        },
      );

      it('constructor rejects invalid GOOGLE_CLOUD_PROJECT and GOOGLE_CLOUD_LOCATION env vars', () => {
        vi.stubEnv('GOOGLE_CLOUD_PROJECT', '../bad-env-project');
        vi.stubEnv('GOOGLE_CLOUD_LOCATION', 'us-central1');
        expect(() => new GCPSkillRegistry()).toThrow(InputValidationError);

        vi.stubEnv('GOOGLE_CLOUD_PROJECT', 'valid-project');
        vi.stubEnv('GOOGLE_CLOUD_LOCATION', 'evil.example#');
        expect(() => new GCPSkillRegistry()).toThrow(InputValidationError);
      });

      it('constructor rejects explicit empty projectId or location even when env vars are set', () => {
        vi.stubEnv('GOOGLE_CLOUD_PROJECT', 'valid-project');
        vi.stubEnv('GOOGLE_CLOUD_LOCATION', 'us-central1');
        expect(() => new GCPSkillRegistry({projectId: ''})).toThrow(
          InputValidationError,
        );
        expect(() => new GCPSkillRegistry({location: ''})).toThrow(
          InputValidationError,
        );
      });

      it.each([
        '../endpoints?pageSize=1',
        '..',
        '.',
        '%2e%2e',
        'foo:retrieve',
        'foo\r\nbar',
        'a/b',
        'a\\b',
        'skill?pageSize=1',
        'skill#frag',
        '',
        'a'.repeat(257),
      ])(
        'getSkill rejects invalid string name %j before touching apiClient',
        async (badName) => {
          const apiClientGetter = vi.fn(() => {
            throw new Error('apiClient should not be accessed');
          });
          const guardClient = {};
          Object.defineProperty(guardClient, 'apiClient', {
            get: apiClientGetter,
          });
          const reg = new GCPSkillRegistry({
            client: guardClient as unknown as Client,
          });

          let caught: unknown;
          try {
            await reg.getSkill(badName);
          } catch (err: unknown) {
            caught = err;
          }

          expect(caught).toBeInstanceOf(InputValidationError);
          const message = (caught as Error).message;
          expect(message).not.toContain('\r');
          expect(message).not.toContain('\n');
          if (badName.length > 64) {
            expect(message).toContain(`"${badName.slice(0, 64)}..."`);
            expect(message).not.toContain(badName);
          } else {
            expect(message).toContain(JSON.stringify(badName));
          }
          expect(apiClientGetter).not.toHaveBeenCalled();
        },
      );

      it('getSkill accepts a 256-character skill name', async () => {
        const zipBuffer = createValidZipBuffer();
        const requestMock = vi.fn().mockResolvedValue({
          json: vi.fn().mockResolvedValue({
            zippedFilesystem: zipBuffer.toString('base64'),
          }),
        });
        const reg = new GCPSkillRegistry({
          client: {apiClient: {request: requestMock}} as unknown as Client,
        });
        const maxLenName = 'a'.repeat(256);

        const skill = await reg.getSkill(maxLenName);

        expect(skill.frontmatter.name).toBe('test-remote-skill');
        expect(requestMock).toHaveBeenCalledWith(
          expect.objectContaining({
            path: `skills/${maxLenName}`,
            httpMethod: 'GET',
          }),
        );
      });

      it('getSkill escapes control and bidi characters in error previews', async () => {
        const reg = new GCPSkillRegistry({
          client: {
            apiClient: {request: vi.fn()},
          } as unknown as Client,
        });
        const badName = 'bad\r\n\u001b\u007f\u0085\u2028\u2029\u202ename';

        let caught: unknown;
        try {
          await reg.getSkill(badName);
        } catch (err: unknown) {
          caught = err;
        }

        expect(caught).toBeInstanceOf(InputValidationError);
        const message = (caught as Error).message;
        for (const forbidden of [
          '\r',
          '\n',
          '\u001b',
          '\u007f',
          '\u0085',
          '\u2028',
          '\u2029',
          '\u202e',
        ]) {
          expect(message.includes(forbidden)).toBe(false);
        }
        expect(message).toContain(
          '"bad\\r\\n\\u001b\\u007f\\u0085\\u2028\\u2029\\u202ename"',
        );
      });

      it('getSkill rejects non-string names safely without throwing coercion errors or calling apiClient', async () => {
        const request = vi.fn();
        const reg = new GCPSkillRegistry({
          client: {apiClient: {request}} as unknown as Client,
        });
        const circular: Record<string, unknown> = {};
        circular['self'] = circular;
        const nullProto = Object.create(null);

        for (const badName of [
          null,
          undefined,
          123,
          {},
          Symbol('x'),
          BigInt(42),
          circular,
          nullProto,
        ]) {
          await expect(
            reg.getSkill(badName as unknown as string),
          ).rejects.toThrow(InputValidationError);
        }
        expect(request).not.toHaveBeenCalled();
      });

      it('searchSkills rejects non-string queries before touching apiClient', async () => {
        const request = vi.fn();
        const reg = new GCPSkillRegistry({
          client: {apiClient: {request}} as unknown as Client,
        });

        for (const badQuery of [null, undefined, 123, {}, ['skills']]) {
          await expect(
            reg.searchSkills(badQuery as unknown as string),
          ).rejects.toThrow(InputValidationError);
        }
        expect(request).not.toHaveBeenCalled();
      });

      it('constructs the expected URL via a real Vertex Client and blocks fetch for malicious names', async () => {
        const zipBuffer = createValidZipBuffer();
        const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(
          new Response(
            JSON.stringify({zippedFilesystem: zipBuffer.toString('base64')}),
            {
              status: 200,
              headers: {'Content-Type': 'application/json'},
            },
          ),
        );
        vi.stubGlobal('fetch', fetchMock);

        const realClient = new StubAuthVertexClient({
          project: 'test-proj',
          location: 'us-central1',
        });
        const reg = new GCPSkillRegistry({client: realClient});

        const skill = await reg.getSkill('my.skill-1');
        expect(skill.frontmatter.name).toBe('test-remote-skill');
        expect(fetchMock).toHaveBeenCalledTimes(1);
        expect(String(fetchMock.mock.calls[0]?.[0])).toBe(
          'https://us-central1-aiplatform.googleapis.com/v1beta1/projects/test-proj/locations/us-central1/skills/my.skill-1',
        );

        fetchMock.mockClear();

        for (const malicious of [
          '../endpoints?pageSize=1',
          '..',
          '.',
          '%2e%2e',
          'foo:retrieve',
          'foo\r\nbar',
          123 as unknown as string,
        ]) {
          await expect(reg.getSkill(malicious)).rejects.toThrow(
            InputValidationError,
          );
        }
        expect(fetchMock).not.toHaveBeenCalled();
      });

      it('blocks malicious skill names end-to-end across LoadSkillTool, LoadSkillResourceTool, and RunSkillScriptTool', async () => {
        const fetchMock = vi.fn<typeof fetch>();
        vi.stubGlobal('fetch', fetchMock);

        const realClient = new StubAuthVertexClient({
          project: 'test-proj',
          location: 'us-central1',
        });
        const reg = new GCPSkillRegistry({client: realClient});
        const toolset = new SkillToolset([], {registry: reg});
        const loadSkillTool = new LoadSkillTool(toolset);
        const loadResourceTool = new LoadSkillResourceTool(toolset);
        const runScriptTool = new RunSkillScriptTool(toolset);

        for (const malicious of [
          '../endpoints?pageSize=1',
          '..',
          '.',
          '%2e%2e',
          'foo:retrieve',
          'foo\r\nbar',
        ]) {
          const loadRes = (await loadSkillTool.runAsync({
            args: {name: malicious},
            toolContext: createMockContext(),
          })) as Record<string, unknown>;
          expect(loadRes.error_code).toBe('REGISTRY_ERROR');

          const resourceRes = (await loadResourceTool.runAsync({
            args: {skill_name: malicious, path: 'references/doc.md'},
            toolContext: createMockContext(),
          })) as Record<string, unknown>;
          expect(resourceRes.error_code).toBe('REGISTRY_ERROR');

          const scriptRes = (await runScriptTool.runAsync({
            args: {skill_name: malicious, script_path: 'scripts/run.sh'},
            toolContext: createMockContext(),
          })) as Record<string, unknown>;
          expect(scriptRes.errorCode).toBe('REGISTRY_ERROR');
        }

        for (const nonString of [123, {}, null]) {
          const loadRes = (await loadSkillTool.runAsync({
            args: {name: nonString},
            toolContext: createMockContext(),
          })) as Record<string, unknown>;
          expect(loadRes.error_code).toBe('MISSING_SKILL_NAME');

          const resourceRes = (await loadResourceTool.runAsync({
            args: {skill_name: nonString, path: 'references/doc.md'},
            toolContext: createMockContext(),
          })) as Record<string, unknown>;
          expect(resourceRes.error_code).toBe('MISSING_SKILL_NAME');

          const scriptRes = (await runScriptTool.runAsync({
            args: {skill_name: nonString, script_path: 'scripts/run.sh'},
            toolContext: createMockContext(),
          })) as Record<string, unknown>;
          expect(scriptRes.errorCode).toBe('MISSING_SKILL_NAME');
        }

        expect(fetchMock).not.toHaveBeenCalled();
      });
    });
  });

  describe('SearchSkillsTool', () => {
    it('throws error if toolset has no registry', () => {
      const toolset = new SkillToolset([]);
      expect(() => new SearchSkillsTool(toolset)).toThrow(
        'SearchSkillsTool requires a configured skill registry.',
      );
    });

    it('returns declaration with search_skills', () => {
      const mockRegistry = {
        getSkill: vi.fn(),
        searchSkills: vi.fn(),
        searchToolDescription: vi
          .fn()
          .mockReturnValue('Custom search description'),
      };

      const toolset = new SkillToolset([], {registry: mockRegistry});
      const tool = new SearchSkillsTool(toolset);
      const dec = tool._getDeclaration();
      expect(dec.name).toBe('search_skills');
      expect(dec.description).toBe('Custom search description');
    });

    it('runAsync validates missing query', async () => {
      const mockRegistry = {
        getSkill: vi.fn(),
        searchSkills: vi.fn(),
      };
      const toolset = new SkillToolset([], {registry: mockRegistry});
      const tool = new SearchSkillsTool(toolset);
      const res = (await tool.runAsync({
        args: {},
        toolContext: createMockContext(),
      })) as Record<string, unknown>;
      expect(res.error_code).toBe('INVALID_ARGUMENTS');
    });

    it('runAsync searches registry and filters local skills', async () => {
      const mockRegistry = {
        getSkill: vi.fn(),
        searchSkills: vi.fn().mockResolvedValue([
          {name: 'remote-only', description: 'remote'},
          {name: 'already-local', description: 'local'},
        ]),
      };
      const localSkill: Skill = {
        frontmatter: {name: 'already-local', description: 'desc'},
        instructions: 'inst',
      };

      const toolset = new SkillToolset([localSkill], {registry: mockRegistry});
      const tool = new SearchSkillsTool(toolset);
      const res = (await tool.runAsync({
        args: {query: 'skills'},
        toolContext: createMockContext(),
      })) as Array<Record<string, unknown>>;

      expect(res.length).toBe(1);
      expect(res[0].name).toBe('remote-only');
    });

    it('runAsync returns error on registry exception', async () => {
      const mockRegistry = {
        getSkill: vi.fn(),
        searchSkills: vi.fn().mockRejectedValue(new Error('Registry failure')),
      };
      const toolset = new SkillToolset([], {registry: mockRegistry});
      const tool = new SearchSkillsTool(toolset);
      const res = (await tool.runAsync({
        args: {query: 'skills'},
        toolContext: createMockContext(),
      })) as Record<string, unknown>;
      expect(res.error_code).toBe('REGISTRY_ERROR');
    });

    it('runAsync returns error on string throw', async () => {
      const mockRegistry = {
        getSkill: vi.fn(),
        searchSkills: vi.fn().mockRejectedValue('String error failure'),
      };
      const toolset = new SkillToolset([], {registry: mockRegistry});
      const tool = new SearchSkillsTool(toolset);
      const res = (await tool.runAsync({
        args: {query: 'skills'},
        toolContext: createMockContext(),
      })) as Record<string, unknown>;
      expect(res.error_code).toBe('REGISTRY_ERROR');
      expect(res.error).toContain('String error failure');
    });

    describe('hardening', () => {
      afterEach(() => {
        vi.restoreAllMocks();
      });

      it.each(['constructor', 'toString', '__proto__', 'hasOwnProperty'])(
        'does not filter registry result named %s as a local conflict',
        async (key) => {
          const mockRegistry = {
            getSkill: vi.fn(),
            searchSkills: vi
              .fn()
              .mockResolvedValue([{name: key, description: 'remote'}]),
          };
          const toolset = new SkillToolset([], {registry: mockRegistry});
          const tool = new SearchSkillsTool(toolset);

          const defaultRes = (await tool.runAsync({
            args: {query: 'skills'},
            toolContext: createMockContext(),
          })) as Array<Record<string, unknown>>;
          expect(defaultRes).toEqual([{name: key, description: 'remote'}]);

          toolset.skills = {};
          const reassignedRes = (await tool.runAsync({
            args: {query: 'skills'},
            toolContext: createMockContext(),
          })) as Array<Record<string, unknown>>;
          expect(reassignedRes).toEqual([{name: key, description: 'remote'}]);
        },
      );

      it('sanitizes control characters and truncates long skill names in conflict warning logs', async () => {
        const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => {});
        const controlName = 'bad\r\n\u001b\u007f\u0085\u2028\u2029name';
        const longName = `${'a'.repeat(80)}\r\nforged`;
        const localSkills: Skill[] = [
          {
            frontmatter: {name: controlName, description: 'control'},
            instructions: 'inst',
          },
          {
            frontmatter: {name: longName, description: 'long'},
            instructions: 'inst',
          },
        ];
        const mockRegistry = {
          getSkill: vi.fn(),
          searchSkills: vi.fn().mockResolvedValue([
            {name: controlName, description: 'remote control'},
            {name: longName, description: 'remote long'},
          ]),
        };

        const toolset = new SkillToolset(localSkills, {registry: mockRegistry});
        const tool = new SearchSkillsTool(toolset);
        const res = (await tool.runAsync({
          args: {query: 'skills'},
          toolContext: createMockContext(),
        })) as Array<Record<string, unknown>>;

        expect(res).toEqual([]);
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
          '"bad\\r\\n\\u001b\\u007f\\u0085\\u2028\\u2029name"',
        );

        const longMsg = String(warnSpy.mock.calls[1][0]);
        expect(longMsg.includes('\r')).toBe(false);
        expect(longMsg.includes('\n')).toBe(false);
        expect(longMsg).toContain(`"${'a'.repeat(64)}..."`);
        expect(longMsg).not.toContain('forged');
      });

      it('escapes bidi formatting characters in conflict warning logs', async () => {
        const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => {});
        const bidiName = 'skill\u202e\u2066\u200bname';
        const localSkill: Skill = {
          frontmatter: {name: bidiName, description: 'bidi'},
          instructions: 'inst',
        };
        const mockRegistry = {
          getSkill: vi.fn(),
          searchSkills: vi
            .fn()
            .mockResolvedValue([{name: bidiName, description: 'remote'}]),
        };

        const toolset = new SkillToolset([localSkill], {
          registry: mockRegistry,
        });
        const tool = new SearchSkillsTool(toolset);
        const res = (await tool.runAsync({
          args: {query: 'skills'},
          toolContext: createMockContext(),
        })) as Array<Record<string, unknown>>;

        expect(res).toEqual([]);
        expect(warnSpy).toHaveBeenCalledTimes(1);
        const msg = String(warnSpy.mock.calls[0][0]);
        expect(msg.includes('\u202e')).toBe(false);
        expect(msg.includes('\u2066')).toBe(false);
        expect(msg.includes('\u200b')).toBe(false);
        expect(msg).toContain('"skill\\u202e\\u2066\\u200bname"');
      });

      it('rejects non-string query arguments without calling the registry', async () => {
        const mockRegistry = {
          getSkill: vi.fn(),
          searchSkills: vi.fn(),
        };
        const toolset = new SkillToolset([], {registry: mockRegistry});
        const tool = new SearchSkillsTool(toolset);

        for (const badQuery of [{q: 'skills'}, ['skills'], 123]) {
          const res = (await tool.runAsync({
            args: {query: badQuery},
            toolContext: createMockContext(),
          })) as Record<string, unknown>;
          expect(res.error_code).toBe('INVALID_ARGUMENTS');
        }
        expect(mockRegistry.searchSkills).not.toHaveBeenCalled();
      });
    });
  });

  describe('SkillToolset upgraded capabilities', () => {
    it('getOrFetchSkill returns local skill', async () => {
      const localSkill: Skill = {
        frontmatter: {name: 'local-skill', description: 'desc'},
        instructions: 'inst',
      };
      const toolset = new SkillToolset([localSkill]);
      const res = await toolset.getOrFetchSkill('local-skill');
      expect(res).toBe(localSkill);
    });

    it('getOrFetchSkill returns undefined if no registry and skill not local', async () => {
      const toolset = new SkillToolset([]);
      const res = await toolset.getOrFetchSkill('remote-skill');
      expect(res).toBeUndefined();
    });

    it('getOrFetchSkill fetches from registry and caches per invocation', async () => {
      const remoteSkill: Skill = {
        frontmatter: {name: 'fetched-skill', description: 'desc'},
        instructions: 'inst',
      };
      const mockRegistry = {
        getSkill: vi.fn().mockResolvedValue(remoteSkill),
        searchSkills: vi.fn(),
      };
      const toolset = new SkillToolset([], {registry: mockRegistry});

      const res1 = await toolset.getOrFetchSkill('fetched-skill', 'inv-1');
      expect(res1).toBe(remoteSkill);
      expect(mockRegistry.getSkill).toHaveBeenCalledTimes(1);

      // Second call with same invocation ID should hit cache
      const res2 = await toolset.getOrFetchSkill('fetched-skill', 'inv-1');
      expect(res2).toBe(remoteSkill);
      expect(mockRegistry.getSkill).toHaveBeenCalledTimes(1);

      await toolset.close();
    });

    it.each(['constructor', 'toString', '__proto__', 'hasOwnProperty'])(
      'getOrFetchSkill asks the registry for %s',
      async (name) => {
        const mockRegistry = {
          getSkill: vi.fn().mockResolvedValue(undefined),
          searchSkills: vi.fn(),
        };
        const toolset = new SkillToolset([], {registry: mockRegistry});

        expect(await toolset.getOrFetchSkill(name)).toBeUndefined();
        expect(mockRegistry.getSkill).toHaveBeenCalledWith(name);
      },
    );

    it('getOrFetchSkill rethrows registry fetch errors', async () => {
      const mockRegistry = {
        getSkill: vi.fn().mockRejectedValue(new Error('Registry error')),
        searchSkills: vi.fn(),
      };
      const toolset = new SkillToolset([], {registry: mockRegistry});
      await expect(
        toolset.getOrFetchSkill('bad-skill', 'inv-1'),
      ).rejects.toThrow('Registry error');
    });

    it('processLlmRequest appends search instruction if registry configured', async () => {
      const mockRegistry = {
        getSkill: vi.fn(),
        searchSkills: vi.fn(),
      };
      const toolset = new SkillToolset([], {registry: mockRegistry});
      const req: LlmRequest = {
        contents: [],
        toolsDict: {},
        liveConnectConfig: {},
      };
      await toolset.processLlmRequest(createMockContext(), req);
      expect(req.config?.systemInstruction).toContain('search_skills');
    });
  });

  describe('Updated Tool implementations with Registry integration', () => {
    const remoteSkill: Skill = {
      frontmatter: {
        name: 'test-registry-skill',
        description: 'desc',
        metadata: {adk_additional_tools: []},
      },
      instructions: 'instructions',
      resources: {
        references: {'doc.md': 'doc text'},
        assets: {'img.png': Buffer.from('img data')},
        scripts: {'test.js': {src: 'console.log(1)'}},
      },
    };

    const mockRegistry = {
      getSkill: vi.fn().mockImplementation((name: string) => {
        if (name === 'test-registry-skill') return Promise.resolve(remoteSkill);
        if (name === 'error-skill')
          return Promise.reject(new Error('Fetch err'));
        return Promise.resolve(undefined);
      }),
      searchSkills: vi.fn(),
    };

    it('LoadSkillTool fetches remote skill on demand', async () => {
      const toolset = new SkillToolset([], {registry: mockRegistry});
      const tool = new LoadSkillTool(toolset);

      const res = (await tool.runAsync({
        args: {name: 'test-registry-skill'},
        toolContext: createMockContext(),
      })) as Record<string, unknown>;

      expect(res.skill_name).toBe('test-registry-skill');
      expect(res.instructions).toBe('instructions');
    });

    it('LoadSkillTool handles missing skill name', async () => {
      const toolset = new SkillToolset([], {registry: mockRegistry});
      const tool = new LoadSkillTool(toolset);
      const res = (await tool.runAsync({
        args: {},
        toolContext: createMockContext(),
      })) as Record<string, unknown>;
      expect(res.error_code).toBe('MISSING_SKILL_NAME');
    });

    it('LoadSkillTool handles registry fetch errors', async () => {
      const toolset = new SkillToolset([], {registry: mockRegistry});
      const tool = new LoadSkillTool(toolset);
      const res = (await tool.runAsync({
        args: {name: 'error-skill'},
        toolContext: createMockContext(),
      })) as Record<string, unknown>;
      expect(res.error_code).toBe('REGISTRY_ERROR');
    });

    it('LoadSkillTool handles skill not found', async () => {
      const toolset = new SkillToolset([], {registry: mockRegistry});
      const tool = new LoadSkillTool(toolset);
      const res = (await tool.runAsync({
        args: {name: 'unknown-skill'},
        toolContext: createMockContext(),
      })) as Record<string, unknown>;
      expect(res.error_code).toBe('SKILL_NOT_FOUND');
    });

    it('LoadSkillResourceTool fetches remote skill resource on demand', async () => {
      const toolset = new SkillToolset([], {registry: mockRegistry});
      const tool = new LoadSkillResourceTool(toolset);

      const res = (await tool.runAsync({
        args: {skill_name: 'test-registry-skill', path: 'references/doc.md'},
        toolContext: createMockContext(),
      })) as Record<string, unknown>;

      expect(res.content).toBe('doc text');
    });

    it('LoadSkillResourceTool validates missing parameters', async () => {
      const toolset = new SkillToolset([], {registry: mockRegistry});
      const tool = new LoadSkillResourceTool(toolset);
      let res = (await tool.runAsync({
        args: {path: 'foo'},
        toolContext: createMockContext(),
      })) as Record<string, unknown>;
      expect(res.error_code).toBe('MISSING_SKILL_NAME');

      res = (await tool.runAsync({
        args: {skill_name: 'foo'},
        toolContext: createMockContext(),
      })) as Record<string, unknown>;
      expect(res.error_code).toBe('MISSING_RESOURCE_PATH');
    });

    it('LoadSkillResourceTool handles registry fetch error', async () => {
      const toolset = new SkillToolset([], {registry: mockRegistry});
      const tool = new LoadSkillResourceTool(toolset);
      const res = (await tool.runAsync({
        args: {skill_name: 'error-skill', path: 'references/doc.md'},
        toolContext: createMockContext(),
      })) as Record<string, unknown>;
      expect(res.error_code).toBe('REGISTRY_ERROR');
    });

    it('LoadSkillResourceTool handles skill not found', async () => {
      const toolset = new SkillToolset([], {registry: mockRegistry});
      const tool = new LoadSkillResourceTool(toolset);
      const res = (await tool.runAsync({
        args: {skill_name: 'unknown-skill', path: 'references/doc.md'},
        toolContext: createMockContext(),
      })) as Record<string, unknown>;
      expect(res.error_code).toBe('SKILL_NOT_FOUND');
    });

    it('LoadSkillResourceTool processLlmRequest successfully resolves binary injection for remote skill', async () => {
      const toolset = new SkillToolset([], {registry: mockRegistry});
      const tool = new LoadSkillResourceTool(toolset);

      const req: LlmRequest = {
        contents: [
          {
            role: 'user',
            parts: [
              {
                functionResponse: {
                  name: 'load_skill_resource',
                  response: {
                    status:
                      'Binary file detected. The content has been injected into the conversation history for you to analyze.',
                    skill_name: 'test-registry-skill',
                    path: 'assets/img.png',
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
        llmRequest: req,
      });
      expect(req.contents!.length).toBe(2);
      expect(req.contents![1].parts![1].inlineData?.data).toBe(
        Buffer.from('img data').toString('base64'),
      );
    });

    it('LoadSkillResourceTool processLlmRequest continues gracefully on error fetching skill', async () => {
      const toolset = new SkillToolset([], {registry: mockRegistry});
      const tool = new LoadSkillResourceTool(toolset);

      const req: LlmRequest = {
        contents: [
          {
            role: 'user',
            parts: [
              {
                functionResponse: {
                  name: 'load_skill_resource',
                  response: {
                    status:
                      'Binary file detected. The content has been injected into the conversation history for you to analyze.',
                    skill_name: 'error-skill',
                    path: 'assets/img.png',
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
        llmRequest: req,
      });
      expect(req.contents!.length).toBe(1);
    });

    it('RunSkillScriptTool checks remote skill script on demand', async () => {
      const toolset = new SkillToolset([], {registry: mockRegistry});
      const tool = new RunSkillScriptTool(toolset);

      const res = (await tool.runAsync({
        args: {
          skill_name: 'test-registry-skill',
          script_path: 'scripts/test.js',
        },
        toolContext: createMockContext(),
      })) as Record<string, unknown>;

      expect(res.error).toBe('No code executor configured.');
    });

    it('RunSkillScriptTool validates missing parameters', async () => {
      const toolset = new SkillToolset([], {registry: mockRegistry});
      const tool = new RunSkillScriptTool(toolset);
      let res = (await tool.runAsync({
        args: {script_path: 'foo'},
        toolContext: createMockContext(),
      })) as Record<string, unknown>;
      expect(res.errorCode).toBe('MISSING_SKILL_NAME');

      res = (await tool.runAsync({
        args: {skill_name: 'foo'},
        toolContext: createMockContext(),
      })) as Record<string, unknown>;
      expect(res.errorCode).toBe('MISSING_SCRIPT_PATH');
    });

    it('RunSkillScriptTool handles registry fetch error', async () => {
      const toolset = new SkillToolset([], {registry: mockRegistry});
      const tool = new RunSkillScriptTool(toolset);
      const res = (await tool.runAsync({
        args: {skill_name: 'error-skill', script_path: 'scripts/test.js'},
        toolContext: createMockContext(),
      })) as Record<string, unknown>;
      expect(res.errorCode).toBe('REGISTRY_ERROR');
    });

    it('RunSkillScriptTool handles skill not found', async () => {
      const toolset = new SkillToolset([], {registry: mockRegistry});
      const tool = new RunSkillScriptTool(toolset);
      const res = (await tool.runAsync({
        args: {skill_name: 'unknown-skill', script_path: 'scripts/test.js'},
        toolContext: createMockContext(),
      })) as Record<string, unknown>;
      expect(res.errorCode).toBe('SKILL_NOT_FOUND');
    });

    it.each([
      ['null', null, 'Unknown error'],
      ['undefined', undefined, 'Unknown error'],
      ['symbol', Symbol('registry-fail'), 'Symbol(registry-fail)'],
      ['null-prototype object', Object.create(null), '[unserializable]'],
    ])(
      'returns REGISTRY_ERROR without throwing when registry rejects with %s',
      async (_label, rejection, expectedFragment) => {
        const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => {});
        try {
          const failingRegistry = {
            getSkill: vi.fn().mockRejectedValue(rejection),
            searchSkills: vi.fn().mockRejectedValue(rejection),
          };
          const toolset = new SkillToolset([], {registry: failingRegistry});

          const loadRes = (await new LoadSkillTool(toolset).runAsync({
            args: {name: 'remote-skill'},
            toolContext: createMockContext(),
          })) as Record<string, unknown>;
          expect(loadRes.error_code).toBe('REGISTRY_ERROR');
          expect(loadRes.error).toContain(expectedFragment);

          const resourceRes = (await new LoadSkillResourceTool(
            toolset,
          ).runAsync({
            args: {skill_name: 'remote-skill', path: 'references/doc.md'},
            toolContext: createMockContext(),
          })) as Record<string, unknown>;
          expect(resourceRes.error_code).toBe('REGISTRY_ERROR');
          expect(resourceRes.error).toContain(expectedFragment);

          const scriptRes = (await new RunSkillScriptTool(toolset).runAsync({
            args: {skill_name: 'remote-skill', script_path: 'scripts/test.js'},
            toolContext: createMockContext(),
          })) as Record<string, unknown>;
          expect(scriptRes.errorCode).toBe('REGISTRY_ERROR');
          expect(scriptRes.error).toContain(expectedFragment);

          const searchRes = (await new SearchSkillsTool(toolset).runAsync({
            args: {query: 'skills'},
            toolContext: createMockContext(),
          })) as Record<string, unknown>;
          expect(searchRes.error_code).toBe('REGISTRY_ERROR');
          expect(searchRes.error).toContain(expectedFragment);
        } finally {
          warnSpy.mockRestore();
        }
      },
    );
  });
});
