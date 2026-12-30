/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import AdmZip from 'adm-zip';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import {describe, expect, it} from 'vitest';
import {InputValidationError} from '../../src/errors/input_validation_error.js';
import {NotFoundError} from '../../src/errors/not_found_error.js';
import {
  loadAllSkillsInDir,
  loadSkillFromDir,
  loadSkillFromZipBuffer,
  parseSkillMdContent,
  validateSkillDir,
} from '../../src/skills/loader.js';

describe('loader', () => {
  describe('parseSkillMdContent', () => {
    it('parses valid skill content', () => {
      const content = `---
name: test-skill
description: A test skill
---
Body content goes here.
Lines can continue.`;

      const result = parseSkillMdContent(content);
      expect(result.frontmatter).toEqual({
        name: 'test-skill',
        description: 'A test skill',
        metadata: {},
      });
      expect(result.body).toBe('Body content goes here.\nLines can continue.');
    });

    it('throws error if content does not start with ---', () => {
      const content = `name: test-skill
---
Body`;
      expect(() => parseSkillMdContent(content)).toThrow(
        'SKILL.md must start with YAML frontmatter (---)',
      );
    });

    it('throws error if frontmatter is not properly closed', () => {
      const content = `---
name: test-skill
description: A test skill`;
      expect(() => parseSkillMdContent(content)).toThrow(
        'SKILL.md frontmatter not properly closed with ---',
      );
    });

    it('throws error if frontmatter is not a YAML mapping', () => {
      const content = `---
- item1
- item2
---
Body`;
      let error: unknown;
      try {
        parseSkillMdContent(content);
      } catch (e) {
        error = e;
      }
      expect(error).toBeInstanceOf(InputValidationError);
      expect((error as InputValidationError).message).toBe(
        'Invalid YAML in frontmatter: SKILL.md frontmatter must be a YAML mapping',
      );
      expect((error as Error).cause).toBeUndefined();
    });

    it('throws error on invalid YAML', () => {
      const content = `---
name: test-skill
description: A test skill
invalid: [
---
Body`;
      expect(() => parseSkillMdContent(content)).toThrow(
        'Invalid YAML in frontmatter:',
      );
    });

    it('handles empty body', () => {
      const content = `---
name: test-skill
description: A test skill
---`;
      const result = parseSkillMdContent(content);
      expect(result.frontmatter).toEqual({
        name: 'test-skill',
        description: 'A test skill',
        metadata: {},
      });
      expect(result.body).toBe('');
    });

    it('handles extra newlines in body', () => {
      const content = `---
name: test-skill
description: A test skill
---


Body with newlines
`;
      const result = parseSkillMdContent(content);
      expect(result.body).toBe('Body with newlines');
    });

    it('handles tables in body', () => {
      const body = `Body with table

| Column 1 | Column 2 |
|---|---|
| Cell 1 | Cell 2 |`;
      const content = `---
name: test-skill
description: A test skill
---
${body}
`;
      const result = parseSkillMdContent(content);
      expect(result.body).toBe(body);
    });

    describe('frontmatter delimiters', () => {
      const skillMd = (newline: string, description = 'A test skill') =>
        [
          '---',
          'name: test-skill',
          'description: ' + description,
          '---',
          'Body',
        ].join(newline);

      it.each([
        ['LF', '\n'],
        ['CRLF', '\r\n'],
      ])('parses %s line endings', (_label, newline) => {
        const result = parseSkillMdContent(skillMd(newline));

        expect(result.frontmatter.description).toBe('A test skill');
        expect(result.body).toBe('Body');
      });

      it.each([
        ['LF', '\n'],
        ['CRLF', '\r\n'],
      ])('accepts a UTF-8 byte order mark with %s', (_label, newline) => {
        const result = parseSkillMdContent('﻿' + skillMd(newline));

        expect(result.frontmatter.name).toBe('test-skill');
        expect(result.body).toBe('Body');
      });

      it('keeps a --- inside a frontmatter value', () => {
        const result = parseSkillMdContent(
          skillMd('\n', 'Use A --- B for things'),
        );

        expect(result.frontmatter.description).toBe('Use A --- B for things');
        expect(result.body).toBe('Body');
      });

      it('ends the frontmatter at the first line of exactly ---', () => {
        const content = skillMd('\n') + '\n\nMore\n\n---\n\nAfter the rule';

        const result = parseSkillMdContent(content);

        expect(result.frontmatter.description).toBe('A test skill');
        expect(result.body).toBe('Body\n\nMore\n\n---\n\nAfter the rule');
      });

      it('accepts trailing spaces after a delimiter', () => {
        const result = parseSkillMdContent(
          '--- \nname: test-skill\ndescription: A test skill\n---  \nBody',
        );

        expect(result.frontmatter.name).toBe('test-skill');
        expect(result.body).toBe('Body');
      });

      it('does not treat a --- at the end of a value line as the closing delimiter', () => {
        const content =
          '---\nname: test-skill\ndescription: A test skill ---\nBody';

        expect(() => parseSkillMdContent(content)).toThrow(
          'SKILL.md frontmatter not properly closed with ---',
        );
        expect(() => parseSkillMdContent(content)).toThrow(
          InputValidationError,
        );
      });

      it('reports empty frontmatter as a non-mapping, not as unclosed', () => {
        expect(() => parseSkillMdContent('---\n---\nBody')).toThrow(
          'Invalid YAML in frontmatter: SKILL.md frontmatter must be a YAML mapping',
        );
        expect(() => parseSkillMdContent('---\n---\nBody')).toThrow(
          InputValidationError,
        );
      });

      it.each([
        ['empty', '---\n---\nBody'],
        ['whitespace-only', '---\n   \n---\nBody'],
        ['comment-only', '---\n# just a comment\n---\nBody'],
      ])(
        'reports %s frontmatter as a non-mapping without cause wrapping',
        (_label, content) => {
          let error: unknown;
          try {
            parseSkillMdContent(content);
          } catch (e) {
            error = e;
          }
          expect(error).toBeInstanceOf(InputValidationError);
          expect((error as InputValidationError).message).toBe(
            'Invalid YAML in frontmatter: SKILL.md frontmatter must be a YAML mapping',
          );
          expect((error as Error).cause).toBeUndefined();
        },
      );

      it.each([
        [
          'four dashes',
          '----\nname: test-skill\ndescription: A test skill\n---\nBody',
        ],
        ['extra suffix', '---extra\nname: test-skill\n---\nBody'],
      ])('rejects invalid opening delimiter with %s', (_label, content) => {
        expect(() => parseSkillMdContent(content)).toThrow(
          'SKILL.md must start with YAML frontmatter (---)',
        );
        expect(() => parseSkillMdContent(content)).toThrow(
          InputValidationError,
        );
      });

      it('throws unclosed error when content is only an opening delimiter', () => {
        expect(() => parseSkillMdContent('---')).toThrow(
          'SKILL.md frontmatter not properly closed with ---',
        );
        expect(() => parseSkillMdContent('---')).toThrow(InputValidationError);
      });
    });
  });

  describe('loadSkillFromDir', () => {
    let tempDir: string;

    it('loads a SKILL.md saved with a UTF-8 byte order mark', async () => {
      tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'adk-skill-test-'));
      const skillDir = path.join(tempDir, 'test-skill');
      await fs.mkdir(skillDir);

      await fs.writeFile(
        path.join(skillDir, 'SKILL.md'),
        '﻿---\r\nname: test-skill\r\ndescription: A test skill\r\n---\r\nInstructions content',
      );

      const skill = await loadSkillFromDir(skillDir);
      expect(skill.frontmatter.name).toBe('test-skill');
      expect(skill.instructions).toBe('Instructions content');

      await fs.rm(tempDir, {recursive: true, force: true});
    });

    it('loads a valid skill from a directory', async () => {
      tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'adk-skill-test-'));
      const skillDir = path.join(tempDir, 'test-skill');
      await fs.mkdir(skillDir);

      await fs.writeFile(
        path.join(skillDir, 'SKILL.md'),
        `---
name: test-skill
description: A test skill
---
Instructions content`,
      );

      const skill = await loadSkillFromDir(skillDir);
      expect(skill.frontmatter.name).toBe('test-skill');
      expect(skill.instructions).toBe('Instructions content');
      expect(skill.resources?.references).toEqual({});
      expect(skill.resources?.assets).toEqual({});
      expect(skill.resources?.scripts).toEqual({});

      await fs.rm(tempDir, {recursive: true, force: true});
    });

    it.each(['SKILL.md', 'skill.md', 'Skill.md', 'sKiLl.Md'])(
      'loads a valid skill with %s file name',
      async (fileName) => {
        tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'adk-skill-test-'));
        const skillDir = path.join(tempDir, 'test-skill');
        await fs.mkdir(skillDir);

        await fs.writeFile(
          path.join(skillDir, fileName),
          `---
name: test-skill
description: A test skill
---
Instructions content`,
        );

        const skill = await loadSkillFromDir(skillDir);
        expect(skill.frontmatter.name).toBe('test-skill');
        expect(skill.instructions).toBe('Instructions content');

        await fs.rm(tempDir, {recursive: true, force: true});
      },
    );

    it('throws error if SKILL.md not found', async () => {
      tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'adk-skill-test-'));
      const skillDir = path.join(tempDir, 'test-skill');
      await fs.mkdir(skillDir);

      await expect(loadSkillFromDir(skillDir)).rejects.toThrow(
        /SKILL\.md \(or any case variation like skill\.md\) not found/,
      );

      await fs.rm(tempDir, {recursive: true, force: true});
    });

    it('throws error if skill name does not match directory name', async () => {
      tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'adk-skill-test-'));
      const skillDir = path.join(tempDir, 'wrong-name');
      await fs.mkdir(skillDir);

      await fs.writeFile(
        path.join(skillDir, 'SKILL.md'),
        `---
name: test-skill
description: A test skill
---
Instructions`,
      );

      await expect(loadSkillFromDir(skillDir)).rejects.toThrow(
        /does not match directory name/,
      );

      await fs.rm(tempDir, {recursive: true, force: true});
    });

    it('loads resources if they exist', async () => {
      tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'adk-skill-test-'));
      const skillDir = path.join(tempDir, 'test-skill');
      await fs.mkdir(skillDir);

      await fs.writeFile(
        path.join(skillDir, 'SKILL.md'),
        `---
name: test-skill
description: A test skill
---
Instructions`,
      );

      await fs.mkdir(path.join(skillDir, 'references'));
      await fs.mkdir(path.join(skillDir, 'assets'));
      await fs.mkdir(path.join(skillDir, 'scripts'));

      await fs.writeFile(
        path.join(skillDir, 'references', 'ref.txt'),
        'reference content',
      );
      await fs.writeFile(
        path.join(skillDir, 'assets', 'logo.png'),
        'binary content',
      );
      await fs.writeFile(
        path.join(skillDir, 'scripts', 'run.sh'),
        'echo hello',
      );

      const skill = await loadSkillFromDir(skillDir);
      expect(skill.resources?.references?.['ref.txt']).toBe(
        'reference content',
      );
      // File is named .png but contents are valid UTF-8 text, so it stays a string.
      expect(skill.resources?.assets?.['logo.png']).toBe('binary content');
      expect(skill.resources?.scripts?.['run.sh']).toEqual({src: 'echo hello'});

      await fs.rm(tempDir, {recursive: true, force: true});
    });

    it('keys nested resources by forward-slash paths on every OS', async () => {
      tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'adk-skill-test-'));
      const skillDir = path.join(tempDir, 'test-skill');
      await fs.mkdir(path.join(skillDir, 'references', 'api'), {
        recursive: true,
      });
      await fs.mkdir(path.join(skillDir, 'scripts', 'lib'), {recursive: true});
      await fs.writeFile(
        path.join(skillDir, 'SKILL.md'),
        `---
name: test-skill
description: A test skill
---
Instructions`,
      );
      await fs.writeFile(
        path.join(skillDir, 'references', 'api', 'auth.md'),
        'auth docs',
      );
      await fs.writeFile(
        path.join(skillDir, 'scripts', 'lib', 'helper.py'),
        'print(1)',
      );

      const skill = await loadSkillFromDir(skillDir);
      expect(Object.keys(skill.resources?.references ?? {})).toEqual([
        'api/auth.md',
      ]);
      expect(Object.keys(skill.resources?.scripts ?? {})).toEqual([
        'lib/helper.py',
      ]);

      await fs.rm(tempDir, {recursive: true, force: true});
    });

    it('ignores .DS_Store and compiled files in every resource folder', async () => {
      const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'skill-test-'));
      try {
        const skillDir = path.join(tmpDir, 'my-skill');
        await fs.mkdir(skillDir);
        await fs.writeFile(
          path.join(skillDir, 'SKILL.md'),
          '---\nname: my-skill\ndescription: A test skill\n---\nBody',
        );
        for (const folder of ['references', 'assets', 'scripts']) {
          const nested = path.join(skillDir, folder, 'nested');
          await fs.mkdir(nested, {recursive: true});
          await fs.writeFile(path.join(nested, 'keep.txt'), 'keep');
          await fs.writeFile(path.join(nested, 'old.pyc'), 'compiled');
          await fs.writeFile(path.join(nested, '.DS_Store'), 'finder');
          await fs.writeFile(
            path.join(skillDir, folder, '.DS_Store'),
            'finder',
          );
        }

        const {resources} = await loadSkillFromDir(skillDir);

        expect(Object.keys(resources?.references ?? {})).toEqual([
          'nested/keep.txt',
        ]);
        expect(Object.keys(resources?.assets ?? {})).toEqual([
          'nested/keep.txt',
        ]);
        expect(Object.keys(resources?.scripts ?? {})).toEqual([
          'nested/keep.txt',
        ]);
      } finally {
        await fs.rm(tmpDir, {recursive: true, force: true});
      }
    });

    it('keeps non-UTF-8 binary assets as Buffer', async () => {
      tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'adk-skill-test-'));
      const skillDir = path.join(tempDir, 'test-skill');
      await fs.mkdir(skillDir);
      await fs.mkdir(path.join(skillDir, 'assets'));

      await fs.writeFile(
        path.join(skillDir, 'SKILL.md'),
        `---
name: test-skill
description: A test skill
---
Instructions`,
      );

      // Minimal PNG signature bytes — invalid UTF-8, must not be stringified.
      const pngBytes = Buffer.from([
        0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0xff, 0xd8,
      ]);
      await fs.writeFile(path.join(skillDir, 'assets', 'logo.png'), pngBytes);

      const skill = await loadSkillFromDir(skillDir);
      const asset = skill.resources?.assets?.['logo.png'];
      expect(Buffer.isBuffer(asset)).toBe(true);
      expect(asset).toEqual(pngBytes);

      await fs.rm(tempDir, {recursive: true, force: true});
    });

    it('uses null-prototype resource maps and loads __proto__ files safely', async () => {
      tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'adk-skill-test-'));
      try {
        const skillDir = path.join(tempDir, 'test-skill');
        await fs.mkdir(path.join(skillDir, 'references'), {recursive: true});
        await fs.mkdir(path.join(skillDir, 'assets'), {recursive: true});
        await fs.mkdir(path.join(skillDir, 'scripts'), {recursive: true});

        await fs.writeFile(
          path.join(skillDir, 'SKILL.md'),
          `---
name: test-skill
description: A test skill
---
Instructions`,
        );
        await fs.writeFile(
          path.join(skillDir, 'references', '__proto__'),
          'ref-proto',
        );
        await fs.writeFile(
          path.join(skillDir, 'assets', '__proto__'),
          'asset-proto',
        );
        await fs.writeFile(
          path.join(skillDir, 'scripts', '__proto__'),
          'echo proto',
        );

        const skill = await loadSkillFromDir(skillDir);
        const references = skill.resources?.references;
        const assets = skill.resources?.assets;
        const scripts = skill.resources?.scripts;

        if (!references || !assets || !scripts) {
          expect.fail('expected loaded skill resources to be defined');
        }
        expect(Object.getPrototypeOf(references)).toBeNull();
        expect(Object.getPrototypeOf(assets)).toBeNull();
        expect(Object.getPrototypeOf(scripts)).toBeNull();
        expect(Object.hasOwn(references, '__proto__')).toBe(true);
        expect(Object.hasOwn(assets, '__proto__')).toBe(true);
        expect(Object.hasOwn(scripts, '__proto__')).toBe(true);
        expect(references['__proto__']).toBe('ref-proto');
        expect(assets['__proto__']).toBe('asset-proto');
        expect(scripts['__proto__']).toEqual({src: 'echo proto'});
        expect(scripts['src']).toBeUndefined();
      } finally {
        await fs.rm(tempDir, {recursive: true, force: true});
      }
    });
  });

  describe('validateSkillDir', () => {
    let tempDir: string;

    it('returns no problems for a valid skill directory', async () => {
      tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'adk-skill-test-'));
      const skillDir = path.join(tempDir, 'test-skill');
      await fs.mkdir(skillDir);

      await fs.writeFile(
        path.join(skillDir, 'SKILL.md'),
        `---
name: test-skill
description: A test skill
---
Instructions`,
      );

      const problems = await validateSkillDir(skillDir);
      expect(problems).toEqual([]);

      await fs.rm(tempDir, {recursive: true, force: true});
    });

    it.each(['SKILL.md', 'skill.md', 'Skill.md', 'sKiLl.Md'])(
      'returns no problems for a valid skill directory with %s file name',
      async (fileName) => {
        tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'adk-skill-test-'));
        const skillDir = path.join(tempDir, 'test-skill');
        await fs.mkdir(skillDir);

        await fs.writeFile(
          path.join(skillDir, fileName),
          `---
name: test-skill
description: A test skill
---
Instructions`,
        );

        const problems = await validateSkillDir(skillDir);
        expect(problems).toEqual([]);

        await fs.rm(tempDir, {recursive: true, force: true});
      },
    );

    it('returns problem if directory does not exist', async () => {
      const testPath = '/non/existent/path';
      const problems = await validateSkillDir(testPath);
      expect(problems.length).toBe(1);
      expect(problems[0]).toBe(
        `Directory '${path.resolve(testPath)}' does not exist.`,
      );
    });

    it('returns problem if path is a file, not a directory', async () => {
      tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'adk-skill-test-'));
      const filePath = path.join(tempDir, 'test-skill');
      await fs.writeFile(filePath, 'not a directory');

      const problems = await validateSkillDir(filePath);
      expect(problems.length).toBe(1);
      expect(problems[0]).toBe(
        `'${path.resolve(filePath)}' is not a directory.`,
      );

      await fs.rm(tempDir, {recursive: true, force: true});
    });

    it('reports a parent path that is a file as missing', async () => {
      tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'adk-skill-test-'));
      const filePath = path.join(tempDir, 'file');
      await fs.writeFile(filePath, 'not a directory');
      const testPath = path.join(filePath, 'test-skill');

      const problems = await validateSkillDir(testPath);
      expect(problems).toEqual([
        `Directory '${path.resolve(testPath)}' does not exist.`,
      ]);

      await fs.rm(tempDir, {recursive: true, force: true});
    });

    it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
      'reports an access error instead of a missing directory',
      async () => {
        tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'adk-skill-test-'));
        const lockedDir = path.join(tempDir, 'locked');
        await fs.mkdir(lockedDir);
        const testPath = path.join(lockedDir, 'test-skill');
        await fs.chmod(lockedDir, 0o000);

        try {
          const problems = await validateSkillDir(testPath);
          expect(problems.length).toBe(1);
          expect(problems[0]).toMatch(
            new RegExp(`^Failed to access '.*test-skill': EACCES`),
          );
        } finally {
          await fs.chmod(lockedDir, 0o755);
          await fs.rm(tempDir, {recursive: true, force: true});
        }
      },
    );

    it('returns problem if SKILL.md missing', async () => {
      tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'adk-skill-test-'));
      const skillDir = path.join(tempDir, 'test-skill');
      await fs.mkdir(skillDir);

      const problems = await validateSkillDir(skillDir);
      expect(problems.length).toBe(1);
      expect(problems[0]).toContain(
        'SKILL.md (or any case variation like skill.md) not found',
      );

      await fs.rm(tempDir, {recursive: true, force: true});
    });

    it('returns problem for unknown frontmatter fields', async () => {
      tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'adk-skill-test-'));
      const skillDir = path.join(tempDir, 'test-skill');
      await fs.mkdir(skillDir);

      await fs.writeFile(
        path.join(skillDir, 'SKILL.md'),
        `---
name: test-skill
description: A test skill
unknown_field: value
---
Instructions`,
      );

      const problems = await validateSkillDir(skillDir);
      expect(problems.length).toBeGreaterThan(0);
      expect(
        problems.some((p) => p.includes('Unknown frontmatter fields')),
      ).toBe(true);

      await fs.rm(tempDir, {recursive: true, force: true});
    });

    it.each(['allowed-tools', 'allowedTools'])(
      'returns no problems for a skill declaring %s',
      async (key) => {
        tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'adk-skill-test-'));
        const skillDir = path.join(tempDir, 'test-skill');
        await fs.mkdir(skillDir);

        await fs.writeFile(
          path.join(skillDir, 'SKILL.md'),
          `---
name: test-skill
description: A test skill
${key}: "some-tool-*"
---
Instructions`,
        );

        const problems = await validateSkillDir(skillDir);
        expect(problems).toEqual([]);

        await fs.rm(tempDir, {recursive: true, force: true});
      },
    );

    it('omits the allowedTools alias from the unknown fields message', async () => {
      tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'adk-skill-test-'));
      const skillDir = path.join(tempDir, 'test-skill');
      await fs.mkdir(skillDir);

      await fs.writeFile(
        path.join(skillDir, 'SKILL.md'),
        `---
name: test-skill
description: A test skill
allowed-tools: "some-tool-*"
unknown_field: value
---
Instructions`,
      );

      const problems = await validateSkillDir(skillDir);
      expect(problems).toEqual(['Unknown frontmatter fields: [unknown_field]']);

      await fs.rm(tempDir, {recursive: true, force: true});
    });

    it('returns problem for invalid frontmatter', async () => {
      tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'adk-skill-test-'));
      const skillDir = path.join(tempDir, 'test-skill');
      await fs.mkdir(skillDir);

      await fs.writeFile(
        path.join(skillDir, 'SKILL.md'),
        `---
name: test-skill
---
Instructions`,
      );

      const problems = await validateSkillDir(skillDir);
      expect(problems.length).toBeGreaterThan(0);
      expect(
        problems.some((p) => p.includes('Invalid YAML in frontmatter:')),
      ).toBe(true);

      await fs.rm(tempDir, {recursive: true, force: true});
    });

    it('returns problem if name does not match directory name', async () => {
      tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'adk-skill-test-'));
      const skillDir = path.join(tempDir, 'wrong-name');
      await fs.mkdir(skillDir);

      await fs.writeFile(
        path.join(skillDir, 'SKILL.md'),
        `---
name: test-skill
description: A test skill
---
Instructions`,
      );

      const problems = await validateSkillDir(skillDir);
      expect(problems.length).toBe(1);
      expect(problems[0]).toContain('does not match directory name');

      await fs.rm(tempDir, {recursive: true, force: true});
    });
  });

  describe('loadAllSkillsInDir', () => {
    let tempDir: string;

    it('lists valid skills in a directory', async () => {
      tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'adk-skill-test-'));

      const skill1Dir = path.join(tempDir, 'skill-1');
      await fs.mkdir(skill1Dir);
      await fs.writeFile(
        path.join(skill1Dir, 'SKILL.md'),
        `---
name: skill-1
description: Skill 1
---
Instructions`,
      );

      const skill2Dir = path.join(tempDir, 'skill-2');
      await fs.mkdir(skill2Dir);
      await fs.writeFile(
        path.join(skill2Dir, 'SKILL.md'),
        `---
name: skill-2
description: Skill 2
---
Instructions`,
      );

      const skills = await loadAllSkillsInDir(tempDir);
      expect(Object.keys(skills).length).toBe(2);
      expect(skills['skill-1']).toBeDefined();
      expect(skills['skill-2']).toBeDefined();
      expect(skills['skill-1'].frontmatter.name).toBe('skill-1');

      await fs.rm(tempDir, {recursive: true, force: true});
    });

    it('skips invalid skills and continues', async () => {
      tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'adk-skill-test-'));

      const validSkillDir = path.join(tempDir, 'valid-skill');
      await fs.mkdir(validSkillDir);
      await fs.writeFile(
        path.join(validSkillDir, 'SKILL.md'),
        `---
name: valid-skill
description: Valid Skill
---
Instructions`,
      );

      const invalidSkillDir = path.join(tempDir, 'invalid-skill');
      await fs.mkdir(invalidSkillDir);
      await fs.writeFile(
        path.join(invalidSkillDir, 'SKILL.md'),
        `---
name: wrong-name
description: Invalid Skill
---
Instructions`,
      );

      const skills = await loadAllSkillsInDir(tempDir);
      expect(Object.keys(skills).length).toBe(1);
      expect(skills['valid-skill']).toBeDefined();
      expect(skills['wrong-name']).toBeUndefined();

      await fs.rm(tempDir, {recursive: true, force: true});
    });

    it('handles non-existent directory gracefully', async () => {
      const skills = await loadAllSkillsInDir('/non/existent/path');
      expect(skills).toEqual({});
    });

    it('loads skills from nested subdirectories', async () => {
      tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'adk-skill-test-'));

      const subdir1 = path.join(tempDir, 'subdir1');
      await fs.mkdir(subdir1);

      const skill1Dir = path.join(subdir1, 'skill-1');
      await fs.mkdir(skill1Dir);
      await fs.writeFile(
        path.join(skill1Dir, 'SKILL.md'),
        `---
name: skill-1
description: Skill 1
---
Instructions`,
      );

      const skill2Dir = path.join(subdir1, 'skill-2');
      await fs.mkdir(skill2Dir);
      await fs.writeFile(
        path.join(skill2Dir, 'SKILL.md'),
        `---
name: skill-2
description: Skill 2
---
Instructions`,
      );

      const subdir2 = path.join(tempDir, 'subdir2');
      await fs.mkdir(subdir2);

      const skill3Dir = path.join(subdir2, 'skill-3');
      await fs.mkdir(skill3Dir);
      await fs.writeFile(
        path.join(skill3Dir, 'SKILL.md'),
        `---
name: skill-3
description: Skill 3
---
Instructions`,
      );

      const skills = await loadAllSkillsInDir(tempDir);
      expect(Object.keys(skills).length).toBe(3);
      expect(skills['skill-1']).toBeDefined();
      expect(skills['skill-2']).toBeDefined();
      expect(skills['skill-3']).toBeDefined();

      await fs.rm(tempDir, {recursive: true, force: true});
    });

    it('returns a null-prototype skills map', async () => {
      tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'adk-skill-test-'));
      try {
        const skillDir = path.join(tempDir, 'skill-1');
        await fs.mkdir(skillDir);
        await fs.writeFile(
          path.join(skillDir, 'SKILL.md'),
          `---
name: skill-1
description: Skill 1
---
Instructions`,
        );

        const skills = await loadAllSkillsInDir(tempDir);
        expect(Object.getPrototypeOf(skills)).toBeNull();
        expect(skills['constructor']).toBeUndefined();
        expect(skills['toString']).toBeUndefined();
        expect(skills['skill-1']?.frontmatter.name).toBe('skill-1');
      } finally {
        await fs.rm(tempDir, {recursive: true, force: true});
      }
    });
  });

  describe('loadSkillFromZipBuffer', () => {
    const validSkillMd = `---
name: test-skill
description: A test skill
---
Instruction body`;

    /**
     * Builds an archive containing a member with a raw, unsanitised
     * `entryName`. `AdmZip.addFile` canonicalises the names it is given
     * (`'../evil.txt'` is stored as `'evil.txt'`), so the entry is added under a
     * placeholder name and renamed afterwards.
     */
    function createZipWithRawEntryName(entryName: string): Buffer {
      const zip = new AdmZip();
      zip.addFile('SKILL.md', Buffer.from(validSkillMd, 'utf-8'));
      zip.addFile('placeholder.txt', Buffer.from('x', 'utf-8'));
      const placeholder = zip
        .getEntries()
        .find((e) => e.entryName === 'placeholder.txt');
      if (!placeholder) {
        expect.fail('fixture setup failed: placeholder.txt was not added');
      }
      placeholder.entryName = entryName;
      return zip.toBuffer();
    }

    function createZipWithSkillMd(skillMd: string): Buffer {
      const zip = new AdmZip();
      zip.addFile('SKILL.md', Buffer.from(skillMd, 'utf-8'));
      return zip.toBuffer();
    }

    function createZipWithSkillName(name: string): Buffer {
      return createZipWithSkillMd(
        `---\nname: ${name}\ndescription: A test skill\n---\nBody`,
      );
    }

    it('loads a benign archive with all resource trees', () => {
      const zip = new AdmZip();
      zip.addFile('SKILL.md', Buffer.from(validSkillMd, 'utf-8'));
      zip.addFile('references/ref1.md', Buffer.from('ref content', 'utf-8'));
      zip.addFile('assets/a.txt', Buffer.from('asset content', 'utf-8'));
      zip.addFile('scripts/run.sh', Buffer.from('echo hello', 'utf-8'));

      const skill = loadSkillFromZipBuffer(zip.toBuffer());

      expect(skill.frontmatter.name).toBe('test-skill');
      expect(skill.instructions).toBe('Instruction body');
      expect(skill.resources?.references?.['ref1.md']).toBe('ref content');
      expect(skill.resources?.assets?.['a.txt']).toBe('asset content');
      expect(skill.resources?.scripts?.['run.sh']?.src).toBe('echo hello');
    });

    it('ignores .DS_Store and compiled files in the archive', () => {
      const zip = new AdmZip();
      zip.addFile('SKILL.md', Buffer.from(validSkillMd, 'utf-8'));
      zip.addFile('references/ref1.md', Buffer.from('ref content', 'utf-8'));
      zip.addFile('references/.DS_Store', Buffer.from('finder', 'utf-8'));
      zip.addFile('assets/nested/.DS_Store', Buffer.from('finder', 'utf-8'));
      zip.addFile('scripts/old.pyc', Buffer.from('compiled', 'utf-8'));

      const {resources} = loadSkillFromZipBuffer(zip.toBuffer());

      expect(Object.keys(resources?.references ?? {})).toEqual(['ref1.md']);
      expect(Object.keys(resources?.assets ?? {})).toEqual([]);
      expect(Object.keys(resources?.scripts ?? {})).toEqual([]);
    });

    it('keeps non-UTF-8 binary assets as Buffer', () => {
      const pngBytes = Buffer.from([
        0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0xff, 0xd8,
      ]);
      const zip = new AdmZip();
      zip.addFile('SKILL.md', Buffer.from(validSkillMd, 'utf-8'));
      zip.addFile('assets/logo.png', pngBytes);

      const skill = loadSkillFromZipBuffer(zip.toBuffer());
      const asset = skill.resources?.assets?.['logo.png'];
      expect(Buffer.isBuffer(asset)).toBe(true);
      expect(asset).toEqual(pngBytes);
    });

    it.each([
      '/etc/passwd',
      '../evil.txt',
      'references/../../esc.txt',
      'scripts/..',
      'scripts\\..\\..\\pwned.txt',
    ])('rejects the whole archive for the dangerous entry %s', (entryName) => {
      expect(() =>
        loadSkillFromZipBuffer(createZipWithRawEntryName(entryName)),
      ).toThrow(`Dangerous zip entry ignored: ${entryName}`);
    });

    it('reports the dangerous entry even when SKILL.md is absent', () => {
      const zip = new AdmZip();
      zip.addFile('placeholder.txt', Buffer.from('x', 'utf-8'));
      const placeholder = zip.getEntries()[0];
      placeholder.entryName = '../evil.txt';

      expect(() => loadSkillFromZipBuffer(zip.toBuffer())).toThrow(
        'Dangerous zip entry ignored: ../evil.txt',
      );
    });

    it.each(['../evil', 'a/b', '..', 'foo\\bar', '..\\evil'])(
      'rejects the non-bare skill name %s',
      (name) => {
        expect(() =>
          loadSkillFromZipBuffer(createZipWithSkillName(name)),
        ).toThrow(`Invalid skill name in SKILL.md: ${name}`);
      },
    );

    it('rejects a skill name that is not a string', () => {
      expect(() =>
        loadSkillFromZipBuffer(createZipWithSkillName('123')),
      ).toThrow('Invalid skill name in SKILL.md: 123');
    });

    it('rejects frontmatter with no name', () => {
      const zipBuffer = createZipWithSkillMd(
        '---\ndescription: A test skill\n---\nBody',
      );
      expect(() => loadSkillFromZipBuffer(zipBuffer)).toThrow(
        "SKILL.md frontmatter must contain 'name'",
      );
    });

    it('reports a YAML sequence as a non-mapping, not as a missing name', () => {
      const zipBuffer = createZipWithSkillMd(
        '---\n- item1\n- item2\n---\nBody',
      );
      let error: unknown;
      try {
        loadSkillFromZipBuffer(zipBuffer);
      } catch (e) {
        error = e;
      }
      expect(error).toBeInstanceOf(InputValidationError);
      expect((error as InputValidationError).message).toBe(
        'Invalid YAML in frontmatter: SKILL.md frontmatter must be a YAML mapping',
      );
      expect((error as Error).cause).toBeUndefined();
    });

    it('still reports a missing SKILL.md in a benign archive', () => {
      const zip = new AdmZip();
      zip.addFile('references/ref1.md', Buffer.from('ref content', 'utf-8'));

      expect(() => loadSkillFromZipBuffer(zip.toBuffer())).toThrow(
        'SKILL.md not found in zipped filesystem.',
      );
    });

    it('reports a 0-byte SKILL.md as invalid frontmatter instead of missing', () => {
      const zipBuffer = createZipWithSkillMd('');
      expect(() => loadSkillFromZipBuffer(zipBuffer)).toThrow(
        'SKILL.md must start with YAML frontmatter (---)',
      );
      expect(() => loadSkillFromZipBuffer(zipBuffer)).toThrow(
        InputValidationError,
      );
    });

    it('throws typed errors', () => {
      expect(() =>
        loadSkillFromZipBuffer(createZipWithRawEntryName('../evil.txt')),
      ).toThrow(InputValidationError);
      expect(() =>
        loadSkillFromZipBuffer(createZipWithSkillMd('no frontmatter')),
      ).toThrow(InputValidationError);
      expect(() => loadSkillFromZipBuffer(new AdmZip().toBuffer())).toThrow(
        NotFoundError,
      );
    });

    it('keeps the YAML parse error as the cause', () => {
      const zipBuffer = createZipWithSkillMd(
        '---\nname: x\ninvalid: [\n---\nBody',
      );
      let error: unknown;
      try {
        loadSkillFromZipBuffer(zipBuffer);
      } catch (e) {
        error = e;
      }
      expect(error).toBeInstanceOf(InputValidationError);
      expect((error as Error).cause).toBeInstanceOf(Error);
    });

    it('uses null-prototype resource maps and safely stores __proto__ zip entries', () => {
      const zip = new AdmZip();
      zip.addFile('SKILL.md', Buffer.from(validSkillMd, 'utf-8'));
      zip.addFile('references/__proto__', Buffer.from('ref-proto', 'utf-8'));
      zip.addFile('assets/__proto__', Buffer.from('asset-proto', 'utf-8'));
      zip.addFile('scripts/__proto__', Buffer.from('echo proto', 'utf-8'));

      const skill = loadSkillFromZipBuffer(zip.toBuffer());
      const references = skill.resources?.references;
      const assets = skill.resources?.assets;
      const scripts = skill.resources?.scripts;

      if (!references || !assets || !scripts) {
        expect.fail('expected loaded zip skill resources to be defined');
      }
      expect(Object.getPrototypeOf(references)).toBeNull();
      expect(Object.getPrototypeOf(assets)).toBeNull();
      expect(Object.getPrototypeOf(scripts)).toBeNull();
      expect(Object.hasOwn(references, '__proto__')).toBe(true);
      expect(Object.hasOwn(assets, '__proto__')).toBe(true);
      expect(Object.hasOwn(scripts, '__proto__')).toBe(true);
      expect(references['__proto__']).toBe('ref-proto');
      expect(assets['__proto__']).toBe('asset-proto');
      expect(scripts['__proto__']).toEqual({src: 'echo proto'});
      expect(scripts['src']).toBeUndefined();
      expect(Object.hasOwn(Object.prototype, 'src')).toBe(false);
    });
  });
});
