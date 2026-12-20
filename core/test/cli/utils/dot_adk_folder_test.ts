/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import * as adkPublic from '@google/adk';
import {InputValidationError} from '@google/adk';
import {
  DotAdkFolder,
  dotAdkFolderForAgent,
  type DotAdkFolderForAgentOptions,
} from '@google/adk/internal';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {afterEach, describe, expect, it} from 'vitest';

describe('DotAdkFolder', () => {
  const dirs: string[] = [];
  const mkTmp = () => {
    const d = fs.mkdtempSync(path.join(os.tmpdir(), 'adk-dot-folder-'));
    dirs.push(d);
    return d;
  };
  afterEach(() => {
    for (const d of dirs.splice(0))
      fs.rmSync(d, {recursive: true, force: true});
  });

  it('resolves .adk paths, omits @google/adk exports, and rejects invalid roots', () => {
    const agentDir = path.join(mkTmp(), 'agentA');
    const folder = new DotAdkFolder(agentDir);
    expect(Object.hasOwn(adkPublic, 'DotAdkFolder')).toBe(false);
    expect(Object.hasOwn(adkPublic, 'dotAdkFolderForAgent')).toBe(false);
    expect(folder.agentDir).toBe(path.resolve(agentDir));
    expect(folder.dotAdkDir).toBe(path.join(folder.agentDir, '.adk'));
    expect(folder.artifactsDir).toBe(path.join(folder.dotAdkDir, 'artifacts'));
    expect(folder.sessionDbPath).toBe(
      path.join(folder.dotAdkDir, 'session.db'),
    );
    for (const bad of ['', '   ', 'agent\x00dir']) {
      expect(() => new DotAdkFolder(bad)).toThrow(InputValidationError);
      expect(() =>
        dotAdkFolderForAgent({agentsRoot: bad, appName: 'validAgent'}),
      ).toThrow(InputValidationError);
    }
  });

  describe('dotAdkFolderForAgent', () => {
    it('accepts flat, dotted, slash-nested, and in-tree symlinked app names', () => {
      const agentsRoot = path.join(mkTmp(), 'agents');
      const nested = path.join(agentsRoot, 'multiAgent', 'helloWorld');
      fs.mkdirSync(nested, {recursive: true});
      const realRoot = fs.realpathSync(agentsRoot);
      const realNested = fs.realpathSync(nested);
      fs.symlinkSync(nested, path.join(agentsRoot, 'alias'), 'dir');

      const opts: DotAdkFolderForAgentOptions = {
        agentsRoot,
        appName: 'validAgent',
      };
      expect(dotAdkFolderForAgent(opts).agentDir).toBe(
        path.join(realRoot, 'validAgent'),
      );
      for (const appName of [
        'multiAgent.helloWorld',
        'multiAgent/helloWorld',
        'alias',
      ]) {
        expect(dotAdkFolderForAgent({agentsRoot, appName}).agentDir).toBe(
          realNested,
        );
      }
    });

    it('rejects invalid, whitespace, traversal, and control-character app names', () => {
      const agentsRoot = path.join(mkTmp(), 'agents');
      fs.mkdirSync(agentsRoot);
      const groups = [
        ['../escapeAttempt', '../agentsEvil', '.', '..', 'a/../b', 'a/./b'],
        ['', '   ', ' agentA', 'agentA ', 'multiAgent .helloWorld', 'a/ b'],
        ['/abs/path', 'C:\\abs', 'C:drive', 'a\\b', 'a\x00b', 'a\nb'],
        ['.hidden', 'a..b', 'trailing.', 'a//b', 'a/'],
      ];
      for (const appName of groups.flat()) {
        expect(() => dotAdkFolderForAgent({agentsRoot, appName})).toThrow(
          InputValidationError,
        );
      }
    });

    it('rejects symlinks escaping agentsRoot, pointing to root, dangling, or looping', () => {
      const base = mkTmp();
      const agentsRoot = path.join(base, 'agents');
      const outside = path.join(base, 'outside');
      fs.mkdirSync(agentsRoot);
      fs.mkdirSync(outside);
      const link = (t: string, n: string) =>
        fs.symlinkSync(t, path.join(agentsRoot, n), 'dir');
      link(outside, 'escapeLink');
      link(agentsRoot, 'rootLink');
      link(path.join(outside, 'missing'), 'danglingLink');
      link(path.join(agentsRoot, 'loopB'), 'loopA');
      link(path.join(agentsRoot, 'loopA'), 'loopB');
      const cases = [
        'escapeLink',
        'escapeLink.child',
        'rootLink',
        'danglingLink',
        'loopA',
      ];
      for (const appName of cases) {
        expect(() => dotAdkFolderForAgent({agentsRoot, appName})).toThrow(
          InputValidationError,
        );
      }
    });
  });
});
