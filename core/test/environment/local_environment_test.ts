/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {LocalEnvironment} from '@google/adk';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import {afterEach, beforeEach, describe, expect, it} from 'vitest';

/**
 * Commands are built from the Node binary running the tests so that they work
 * under both `sh` and `cmd.exe`. The outer double quotes survive both shells;
 * the inner JavaScript string literals stay single-quoted.
 */
const NODE = `"${process.execPath}"`;

/** Spawning a child process is slow on Windows CI runners. */
const SPAWN_TIMEOUT_MS = 30_000;

/**
 * How long the commands used by the timeout tests run for. A killed shell can
 * leave the command running, so this also bounds how long cleanup has to wait.
 */
const SURVIVOR_LIFETIME_MS = 5_000;

/** Upper bound on a timed-out call: comfortably short of the command itself. */
const TIMED_OUT_BY_MS = 4_000;

const decoder = new TextDecoder();

describe('LocalEnvironment', () => {
  let tmpRoot: string;

  beforeEach(async () => {
    tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'adk-local-env-test-'));
  });

  afterEach(async () => {
    // A command killed by a timeout outlives the test by up to
    // SURVIVOR_LIFETIME_MS, and Windows refuses to remove a directory that is
    // a live process's cwd; retry until that process exits.
    await fs.rm(tmpRoot, {
      recursive: true,
      force: true,
      maxRetries: 10,
      retryDelay: 500,
    });
  }, SPAWN_TIMEOUT_MS);

  describe('lifecycle', () => {
    it('reports isInitialized across initialize() and close()', async () => {
      const env = new LocalEnvironment({workingDir: path.join(tmpRoot, 'ws')});
      expect(env.isInitialized).toBe(false);

      await env.initialize();
      expect(env.isInitialized).toBe(true);

      await env.close();
      expect(env.isInitialized).toBe(false);
    });

    it('creates a temporary workspace and removes it on close()', async () => {
      const env = new LocalEnvironment();
      expect(() => env.workingDir).toThrow(
        '`workingDir` is not set. Call initialize() first.',
      );

      await env.initialize();
      const workingDir = env.workingDir;
      expect(path.basename(workingDir)).toMatch(/^adk_workspace_/);
      await expect(fs.access(workingDir)).resolves.toBeUndefined();

      await env.close();
      await expect(fs.access(workingDir)).rejects.toThrow(/ENOENT/);
    });

    it('creates a caller-supplied workspace and keeps it after close()', async () => {
      const workingDir = path.join(tmpRoot, 'nested', 'workspace');
      const env = new LocalEnvironment({workingDir});

      await env.initialize();
      await expect(fs.access(workingDir)).resolves.toBeUndefined();

      await env.close();
      await expect(fs.access(workingDir)).resolves.toBeUndefined();
    });

    it('tolerates close() being called twice', async () => {
      const env = new LocalEnvironment();
      await env.initialize();
      await env.close();

      await expect(env.close()).resolves.toBeUndefined();
    });

    it('keeps the same workspace when initialize() is called twice', async () => {
      const env = new LocalEnvironment();
      await env.initialize();
      const workingDir = env.workingDir;

      await env.initialize();

      expect(env.workingDir).toBe(workingDir);
      await env.close();
    });

    it('creates a fresh temporary workspace when re-initialized', async () => {
      const env = new LocalEnvironment();
      await env.initialize();
      const first = env.workingDir;
      await env.close();

      await env.initialize();

      expect(env.workingDir).not.toBe(first);
      await env.close();
    });

    it('rejects execute, readFile and writeFile before initialize()', async () => {
      const env = new LocalEnvironment({workingDir: path.join(tmpRoot, 'ws')});

      await expect(env.execute(`${NODE} -e ""`)).rejects.toThrow(
        /not initialized/,
      );
      await expect(env.readFile('a.txt')).rejects.toThrow(/not initialized/);
      await expect(env.writeFile('a.txt', 'x')).rejects.toThrow(
        /not initialized/,
      );
    });

    it('rejects execute() after close() even for a caller-supplied workspace', async () => {
      const env = new LocalEnvironment({workingDir: path.join(tmpRoot, 'ws')});
      await env.initialize();
      await env.close();

      await expect(env.execute(`${NODE} -e ""`)).rejects.toThrow(
        /not initialized/,
      );
    });
  });

  describe('files', () => {
    let env: LocalEnvironment;
    let workingDir: string;

    beforeEach(async () => {
      workingDir = path.join(tmpRoot, 'ws');
      env = new LocalEnvironment({workingDir});
      await env.initialize();
    });

    afterEach(async () => {
      await env.close();
    });

    it('round-trips string content', async () => {
      await env.writeFile('hello.txt', 'hello world');

      expect(decoder.decode(await env.readFile('hello.txt'))).toBe(
        'hello world',
      );
    });

    it('round-trips binary content', async () => {
      const raw = Uint8Array.from([0, 1, 2, 255]);

      await env.writeFile('binary.bin', raw);

      expect(Uint8Array.from(await env.readFile('binary.bin'))).toEqual(raw);
    });

    it('preserves explicit CRLF sequences', async () => {
      await env.writeFile('crlf.txt', 'first\r\nsecond\r\n');

      expect(decoder.decode(await env.readFile('crlf.txt'))).toBe(
        'first\r\nsecond\r\n',
      );
    });

    it('creates parent directories when writing', async () => {
      await env.writeFile(path.join('sub', 'dir', 'file.txt'), 'nested');

      expect(decoder.decode(await env.readFile('sub/dir/file.txt'))).toBe(
        'nested',
      );
    });

    it('accepts an absolute path inside the working directory', async () => {
      const absolute = path.join(workingDir, 'absolute.txt');

      await env.writeFile(absolute, 'absolute');

      expect(decoder.decode(await env.readFile(absolute))).toBe('absolute');
    });

    it('rejects parent traversal on both read and write', async () => {
      await fs.writeFile(path.join(tmpRoot, 'outside.txt'), 'secret');

      await expect(
        env.readFile(path.join('..', 'outside.txt')),
      ).rejects.toThrow(/escapes working directory/);
      await expect(
        env.writeFile(path.join('..', 'write-outside.txt'), 'nope'),
      ).rejects.toThrow(/escapes working directory/);
      await expect(
        fs.access(path.join(tmpRoot, 'write-outside.txt')),
      ).rejects.toThrow(/ENOENT/);
    });

    it('rejects the working directory parent itself', async () => {
      await expect(env.readFile('..')).rejects.toThrow(
        /escapes working directory/,
      );
    });

    it('rejects an absolute path outside the working directory', async () => {
      const outside = path.join(tmpRoot, 'outside-absolute.txt');
      await fs.writeFile(outside, 'secret');

      await expect(env.readFile(outside)).rejects.toThrow(
        /escapes working directory/,
      );
    });

    it('rejects a sibling directory that merely shares the name prefix', async () => {
      const sibling = path.join(`${workingDir}-evil`, 'x.txt');

      await expect(env.readFile(sibling)).rejects.toThrow(
        /escapes working directory/,
      );
    });

    it('propagates ENOENT when reading a missing file', async () => {
      await expect(env.readFile('does_not_exist.txt')).rejects.toThrow(
        /ENOENT/,
      );
    });

    it('rejects reading and writing through an escaping file symlink', async () => {
      const outsideFile = path.join(tmpRoot, 'outside-secret.txt');
      await fs.writeFile(outsideFile, 'original-secret');
      await fs.symlink(outsideFile, path.join(workingDir, 'escape-file.txt'));

      await expect(env.readFile('escape-file.txt')).rejects.toThrow(
        /escapes working directory/,
      );
      await expect(
        env.writeFile('escape-file.txt', 'overwritten'),
      ).rejects.toThrow(/escapes working directory/);
      expect(await fs.readFile(outsideFile, 'utf-8')).toBe('original-secret');
    });

    it('rejects reading and writing through an escaping directory symlink', async () => {
      const outsideDir = path.join(tmpRoot, 'outside-dir');
      await fs.mkdir(outsideDir, {recursive: true});
      const outsideFile = path.join(outsideDir, 'secret.txt');
      await fs.writeFile(outsideFile, 'dir-secret');
      const dirType = process.platform === 'win32' ? 'junction' : 'dir';
      await fs.symlink(
        outsideDir,
        path.join(workingDir, 'escape-dir'),
        dirType,
      );

      await expect(
        env.readFile(path.join('escape-dir', 'secret.txt')),
      ).rejects.toThrow(/escapes working directory/);
      await expect(
        env.writeFile(path.join('escape-dir', 'new.txt'), 'nope'),
      ).rejects.toThrow(/escapes working directory/);
      await expect(
        env.writeFile(
          path.join('escape-dir', 'nested', 'deep', 'new.txt'),
          'nope',
        ),
      ).rejects.toThrow(/escapes working directory/);

      expect(await fs.readFile(outsideFile, 'utf-8')).toBe('dir-secret');
      expect(await fs.readdir(outsideDir)).toEqual(['secret.txt']);
    });

    it('rejects reading and writing through a dangling leaf symlink pointing outside', async () => {
      const relativeTargetFile = path.join(tmpRoot, 'dangling-rel.txt');
      const absoluteTargetFile = path.join(tmpRoot, 'dangling-abs.txt');
      await fs.symlink(
        path.join('..', 'dangling-rel.txt'),
        path.join(workingDir, 'dangle-rel-link'),
      );
      await fs.symlink(
        absoluteTargetFile,
        path.join(workingDir, 'dangle-abs-link'),
      );

      await expect(env.readFile('dangle-rel-link')).rejects.toThrow(
        /escapes working directory/,
      );
      await expect(
        env.writeFile('dangle-rel-link', 'escaped-rel'),
      ).rejects.toThrow(/escapes working directory/);
      await expect(env.readFile('dangle-abs-link')).rejects.toThrow(
        /escapes working directory/,
      );
      await expect(
        env.writeFile('dangle-abs-link', 'escaped-abs'),
      ).rejects.toThrow(/escapes working directory/);

      await expect(fs.access(relativeTargetFile)).rejects.toThrow(/ENOENT/);
      await expect(fs.access(absoluteTargetFile)).rejects.toThrow(/ENOENT/);
    });

    it('rejects reading and writing through a dangling directory symlink pointing outside', async () => {
      const missingOutsideDir = path.join(tmpRoot, 'missing-outside-dir');
      await fs.symlink(
        path.join('..', 'missing-outside-dir'),
        path.join(workingDir, 'dangle-dir'),
        'dir',
      );

      await expect(
        env.readFile(path.join('dangle-dir', 'sub', 'file.txt')),
      ).rejects.toThrow(/escapes working directory/);
      await expect(
        env.writeFile(path.join('dangle-dir', 'sub', 'file.txt'), 'nope'),
      ).rejects.toThrow(/escapes working directory/);
      await expect(fs.access(missingOutsideDir)).rejects.toThrow(/ENOENT/);
    });

    it('allows symlinks whose targets stay inside the working directory', async () => {
      await env.writeFile('real-file.txt', 'inside-content');
      await fs.symlink(
        path.join(workingDir, 'real-file.txt'),
        path.join(workingDir, 'link-inside.txt'),
      );
      const innerDir = path.join(workingDir, 'inner-dir');
      await fs.mkdir(innerDir, {recursive: true});
      const dirType = process.platform === 'win32' ? 'junction' : 'dir';
      await fs.symlink(innerDir, path.join(workingDir, 'inner-link'), dirType);

      expect(decoder.decode(await env.readFile('link-inside.txt'))).toBe(
        'inside-content',
      );
      await env.writeFile('link-inside.txt', 'updated-inside');
      expect(decoder.decode(await env.readFile('real-file.txt'))).toBe(
        'updated-inside',
      );

      await env.writeFile(
        path.join('inner-link', 'nested', 'note.txt'),
        'via-dir-link',
      );
      expect(
        decoder.decode(
          await env.readFile(path.join('inner-dir', 'nested', 'note.txt')),
        ),
      ).toBe('via-dir-link');
    });

    it('allows relative and absolute reads and writes inside a symlinked working directory', async () => {
      const realWorkspace = path.join(tmpRoot, 'real-ws');
      const symlinkWorkspace = path.join(tmpRoot, 'sym-ws');
      await fs.mkdir(realWorkspace, {recursive: true});
      const dirType = process.platform === 'win32' ? 'junction' : 'dir';
      await fs.symlink(realWorkspace, symlinkWorkspace, dirType);

      const symlinkEnv = new LocalEnvironment({workingDir: symlinkWorkspace});
      await symlinkEnv.initialize();
      try {
        await symlinkEnv.writeFile(path.join('rel', 'file.txt'), 'rel-data');
        expect(
          decoder.decode(
            await symlinkEnv.readFile(path.join('rel', 'file.txt')),
          ),
        ).toBe('rel-data');

        const absInside = path.join(symlinkWorkspace, 'abs', 'file.txt');
        await symlinkEnv.writeFile(absInside, 'abs-data');
        expect(decoder.decode(await symlinkEnv.readFile(absInside))).toBe(
          'abs-data',
        );
      } finally {
        await symlinkEnv.close();
      }
    });

    it('rejects child paths under an escaping file symlink as escaping the working directory', async () => {
      const outsideFile = path.join(tmpRoot, 'outside-regular.txt');
      await fs.writeFile(outsideFile, 'regular-secret');
      await fs.symlink(outsideFile, path.join(workingDir, 'escape-regular'));

      await expect(
        env.readFile(path.join('escape-regular', 'child')),
      ).rejects.toThrow(/escapes working directory/);
      await expect(
        env.writeFile(path.join('escape-regular', 'child'), 'nope'),
      ).rejects.toThrow(/escapes working directory/);
      expect(await fs.readFile(outsideFile, 'utf-8')).toBe('regular-secret');
    });

    it('rejects child paths under an in-workspace regular file with a filesystem error', async () => {
      await env.writeFile('regular.txt', 'data');

      await expect(
        env.readFile(path.join('regular.txt', 'child')),
      ).rejects.toThrow(/ENOTDIR|ENOENT/);
      await expect(
        env.writeFile(path.join('regular.txt', 'child'), 'nope'),
      ).rejects.toThrow(/EEXIST|ENOTDIR|ENOENT/);
    });

    it('rejects a dangling symlink loop without hanging', async () => {
      await fs.symlink(
        ['missing', '..', 'dangle-loop'].join(path.sep),
        path.join(workingDir, 'dangle-loop'),
      );

      // POSIX `realpath` returns ENOENT on `missing/..`, so our loop hits
      // `MAX_SYMLINK_DEPTH`; Windows collapses `missing\..` lexically and
      // rejects directly in `realpath` with `ELOOP`.
      const expectedError =
        process.platform === 'win32'
          ? /too many.*symbolic links|ELOOP/i
          : 'Too many levels of symbolic links while resolving path: dangle-loop';

      await expect(env.readFile('dangle-loop')).rejects.toThrow(expectedError);
      await expect(env.writeFile('dangle-loop', 'data')).rejects.toThrow(
        expectedError,
      );
    });

    it('rejects a direct symlink loop without hanging', async () => {
      const linkA = path.join(workingDir, 'loop-a');
      const linkB = path.join(workingDir, 'loop-b');
      await fs.symlink('loop-b', linkA);
      await fs.symlink('loop-a', linkB);

      await expect(env.readFile('loop-a')).rejects.toThrow(
        /too many.*symbolic links|ELOOP/i,
      );
      await expect(env.writeFile('loop-a', 'data')).rejects.toThrow(
        /too many.*symbolic links|ELOOP/i,
      );
    });
  });

  describe('execute', () => {
    let env: LocalEnvironment;

    beforeEach(async () => {
      env = new LocalEnvironment({workingDir: path.join(tmpRoot, 'ws')});
      await env.initialize();
    });

    afterEach(async () => {
      await env.close();
    });

    it(
      'captures stdout and reports the documented zero-state result',
      async () => {
        const result = await env.execute(
          `${NODE} -e "process.stdout.write('hello')"`,
        );

        expect(result).toEqual({
          exitCode: 0,
          stdout: 'hello',
          stderr: '',
          timedOut: false,
        });
      },
      SPAWN_TIMEOUT_MS,
    );

    it(
      'captures stderr',
      async () => {
        const result = await env.execute(
          `${NODE} -e "process.stderr.write('boom')"`,
        );

        expect(result.stderr).toBe('boom');
        expect(result.exitCode).toBe(0);
      },
      SPAWN_TIMEOUT_MS,
    );

    it(
      'propagates a non-zero exit code',
      async () => {
        const result = await env.execute(`${NODE} -e "process.exit(3)"`);

        expect(result.exitCode).toBe(3);
        expect(result.timedOut).toBe(false);
      },
      SPAWN_TIMEOUT_MS,
    );

    it(
      'runs the command in the working directory',
      async () => {
        const result = await env.execute(
          `${NODE} -e "process.stdout.write(process.cwd())"`,
        );

        // Normalise both sides: macOS reaches the temp dir through a symlink,
        // and Windows CI reports it as an 8.3 short path.
        expect(await fs.realpath(result.stdout.trim())).toBe(
          await fs.realpath(env.workingDir),
        );
      },
      SPAWN_TIMEOUT_MS,
    );

    it(
      'merges envVars into the command environment',
      async () => {
        const scoped = new LocalEnvironment({
          workingDir: path.join(tmpRoot, 'env-ws'),
          envVars: {ADK_TEST_VAR: 'abc'},
        });
        await scoped.initialize();

        try {
          const result = await scoped.execute(
            `${NODE} -e "process.stdout.write(process.env.ADK_TEST_VAR || '')"`,
          );

          expect(result.stdout.trim()).toBe('abc');
        } finally {
          await scoped.close();
        }
      },
      SPAWN_TIMEOUT_MS,
    );

    it(
      'kills the command and reports timedOut once the timeout elapses',
      async () => {
        const startedAt = Date.now();

        const result = await env.execute(
          `${NODE} -e "setTimeout(() => {}, ${SURVIVOR_LIFETIME_MS})"`,
          0.5,
        );

        expect(result.timedOut).toBe(true);
        expect(result.exitCode).not.toBe(0);
        expect(Date.now() - startedAt).toBeLessThan(TIMED_OUT_BY_MS);
      },
      SPAWN_TIMEOUT_MS,
    );

    it(
      'times out even when the command leaves a child holding the pipes open',
      async () => {
        // A shell that forks rather than exec's its command leaves a survivor
        // that keeps stdout/stderr open after the kill. Reproduce that with a
        // script file so no shell-specific syntax is needed.
        await env.writeFile(
          'spawn_survivor.cjs',
          [
            "const {spawn} = require('node:child_process');",
            `spawn(process.execPath, ['-e', 'setTimeout(() => {}, ${SURVIVOR_LIFETIME_MS})'], {`,
            "  stdio: 'inherit',",
            '});',
            `setTimeout(() => {}, ${SURVIVOR_LIFETIME_MS});`,
          ].join('\n'),
        );
        const startedAt = Date.now();

        const result = await env.execute(`${NODE} spawn_survivor.cjs`, 0.5);

        expect(result.timedOut).toBe(true);
        expect(Date.now() - startedAt).toBeLessThan(TIMED_OUT_BY_MS);
      },
      SPAWN_TIMEOUT_MS,
    );

    it(
      'clears the timer when the command finishes before the timeout',
      async () => {
        const result = await env.execute(
          `${NODE} -e "process.stdout.write('quick')"`,
          SPAWN_TIMEOUT_MS / 1000,
        );

        expect(result.stdout).toBe('quick');
        expect(result.timedOut).toBe(false);
      },
      SPAWN_TIMEOUT_MS,
    );

    it(
      'rejects when the shell cannot be spawned',
      async () => {
        const removed = new LocalEnvironment({
          workingDir: path.join(tmpRoot, 'gone'),
        });
        await removed.initialize();
        await fs.rm(removed.workingDir, {recursive: true, force: true});

        await expect(removed.execute(`${NODE} -e ""`)).rejects.toThrow();

        await removed.close();
      },
      SPAWN_TIMEOUT_MS,
    );
  });
});
