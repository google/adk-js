/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */
import {constants as fsConstants} from 'node:fs';
import * as path from 'node:path';
import {afterEach, beforeEach, describe, expect, it, Mock, vi} from 'vitest';

import {
  createFolder,
  createTempDir,
  isFile,
  isFileExists,
  isFolderExists,
  listFiles,
  loadFileData,
  saveToFile,
  tryToFindFileRecursively,
} from '../../src/utils/file_utils.js';

vi.mock('node:fs/promises', async () => {
  return {
    readFile: vi.fn(),
    writeFile: vi.fn(),
    open: vi.fn(),
    unlink: vi.fn(),
    access: vi.fn(),
    stat: vi.fn(),
    mkdir: vi.fn(),
    mkdtemp: vi.fn(),
    rm: vi.fn(),
    readdir: vi.fn(),
  };
});

vi.mock('node:os', async () => {
  return {
    tmpdir: vi.fn(),
  };
});

describe('file_utils', () => {
  let fsPromises: {
    readFile: Mock;
    writeFile: Mock;
    open: Mock;
    unlink: Mock;
    access: Mock;
    stat: Mock;
    mkdir: Mock;
    mkdtemp: Mock;
    rm: Mock;
    readdir: Mock;
  };
  let osMock: {tmpdir: Mock};

  const testPath = '/tmp/test.txt';
  const testContent = 'Hello, world!';

  beforeEach(async () => {
    vi.clearAllMocks();
    fsPromises = (await import('node:fs/promises')) as unknown as {
      readFile: Mock;
      writeFile: Mock;
      open: Mock;
      unlink: Mock;
      access: Mock;
      stat: Mock;
      mkdir: Mock;
      mkdtemp: Mock;
      rm: Mock;
      readdir: Mock;
    };
    osMock = (await import('node:os')) as unknown as {tmpdir: Mock};
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('isFolderExists returns true when access resolves and is directory', async () => {
    fsPromises.access.mockResolvedValue(undefined);
    fsPromises.stat.mockResolvedValue({isDirectory: () => true});
    await expect(isFolderExists('/some/dir')).resolves.toBe(true);
  });

  it('isFolderExists returns false when access rejects', async () => {
    fsPromises.access.mockRejectedValue(new Error('no access'));
    await expect(isFolderExists('/no/dir')).resolves.toBe(false);
  });

  it('createFolder creates the folder via mkdir', async () => {
    fsPromises.mkdir.mockResolvedValue(undefined);
    await expect(createFolder('/new/dir')).resolves.toBeUndefined();
    expect(fsPromises.mkdir).toHaveBeenCalledWith('/new/dir');
  });

  it('createFolder logs and rethrows when mkdir rejects', async () => {
    const consoleError = vi
      .spyOn(console, 'error')
      .mockImplementation(() => {});
    const permissionError = Object.assign(
      new Error('EACCES: permission denied'),
      {code: 'EACCES'},
    );
    fsPromises.mkdir.mockRejectedValue(permissionError);

    try {
      await expect(createFolder('/protected/dir')).rejects.toThrow(
        'EACCES: permission denied',
      );
      expect(consoleError).toHaveBeenCalledWith(
        'Failed to create folder /protected/dir',
        permissionError,
      );
    } finally {
      consoleError.mockRestore();
    }
  });

  it('isFile returns true when stat.isFile is true', async () => {
    fsPromises.stat.mockResolvedValue({isFile: () => true});
    await expect(isFile('/some/file')).resolves.toBe(true);
  });

  it('isFile returns false when stat rejects', async () => {
    fsPromises.stat.mockRejectedValue(new Error('not found'));
    await expect(isFile('/missing/file')).resolves.toBe(false);
  });

  it('loadFileData parses JSON and returns the object', async () => {
    const obj = {hello: 'world'};
    fsPromises.readFile.mockResolvedValue(JSON.stringify(obj));
    await expect(loadFileData<{hello: string}>(testPath)).resolves.toEqual(obj);
  });

  it('loadFileData throws when readFile rejects', async () => {
    fsPromises.readFile.mockRejectedValue(new Error('read error'));
    await expect(loadFileData(testPath)).rejects.toThrow('read error');
  });

  it('loadFileData names the file it could not read, and reports once', async () => {
    const consoleError = vi
      .spyOn(console, 'error')
      .mockImplementation(() => {});
    fsPromises.readFile.mockRejectedValue(new Error('ENOENT'));

    await expect(loadFileData(testPath)).rejects.toThrow(
      new RegExp(`Failed to read or parse file ${testPath}: ENOENT`),
    );
    expect(consoleError).not.toHaveBeenCalled();
    consoleError.mockRestore();
  });

  it('saveToFile writes string data as-is', async () => {
    fsPromises.writeFile.mockResolvedValue(undefined);
    await expect(saveToFile(testPath, testContent)).resolves.toBeUndefined();
    expect(fsPromises.writeFile).toHaveBeenCalledWith(testPath, testContent, {
      encoding: 'utf-8',
    });
  });

  it('saveToFile writes objects as pretty JSON', async () => {
    const data = {a: 1};
    fsPromises.writeFile.mockResolvedValue(undefined);
    await expect(saveToFile('/tmp/data.json', data)).resolves.toBeUndefined();
    expect(fsPromises.writeFile).toHaveBeenCalledWith(
      '/tmp/data.json',
      JSON.stringify(data, null, 2),
      {encoding: 'utf-8'},
    );
  });

  it('saveToFile opens with O_NOFOLLOW and calls chmod before writing when options.mode is provided', async () => {
    const callOrder: string[] = [];
    const handle = {
      chmod: vi.fn().mockImplementation(async () => {
        callOrder.push('chmod');
      }),
      truncate: vi.fn().mockImplementation(async () => {
        callOrder.push('truncate');
      }),
      writeFile: vi.fn().mockImplementation(async () => {
        callOrder.push('writeFile');
      }),
      close: vi.fn().mockImplementation(async () => {
        callOrder.push('close');
      }),
    };
    fsPromises.open.mockResolvedValue(handle);

    await expect(
      saveToFile('/tmp/secret.yaml', 'kind: Secret', {mode: 0o600}),
    ).resolves.toBeUndefined();

    expect(fsPromises.open).toHaveBeenCalledWith(
      '/tmp/secret.yaml',
      fsConstants.O_WRONLY |
        fsConstants.O_CREAT |
        (fsConstants.O_NOFOLLOW ?? 0),
      0o600,
    );
    expect(handle.chmod).toHaveBeenCalledWith(0o600);
    expect(handle.truncate).toHaveBeenCalledWith(0);
    expect(handle.writeFile).toHaveBeenCalledWith('kind: Secret', {
      encoding: 'utf-8',
    });
    expect(handle.close).toHaveBeenCalledTimes(1);
    expect(callOrder).toEqual(['chmod', 'truncate', 'writeFile', 'close']);
    expect(fsPromises.writeFile).not.toHaveBeenCalled();
  });

  it('saveToFile tightens mode on an existing permissive file and refuses symlinks on real filesystem', async () => {
    const actualFs =
      await vi.importActual<typeof import('node:fs/promises')>(
        'node:fs/promises',
      );
    const actualOs = await vi.importActual<typeof import('node:os')>('node:os');
    fsPromises.open.mockImplementation(
      (...args: Parameters<typeof actualFs.open>) => actualFs.open(...args),
    );
    const consoleError = vi
      .spyOn(console, 'error')
      .mockImplementation(() => {});

    const tempDir = await actualFs.mkdtemp(
      path.join(actualOs.tmpdir(), 'adk-file-utils-mode-'),
    );
    try {
      const existingFile = path.join(tempDir, 'deployment.yaml');
      await actualFs.writeFile(
        existingFile,
        'stale-longer-public-content-that-must-be-truncated',
        {encoding: 'utf-8', mode: 0o644},
      );
      if (process.platform !== 'win32') {
        await actualFs.chmod(existingFile, 0o644);
      }

      await saveToFile(existingFile, 'kind: Secret', {mode: 0o600});

      expect(await actualFs.readFile(existingFile, 'utf-8')).toBe(
        'kind: Secret',
      );
      if (process.platform !== 'win32') {
        const stats = await actualFs.stat(existingFile);
        expect(stats.mode & 0o777).toBe(0o600);

        const targetFile = path.join(tempDir, 'target.txt');
        await actualFs.writeFile(targetFile, 'untouched', 'utf-8');
        const symlinkPath = path.join(tempDir, 'link.yaml');
        await actualFs.symlink(targetFile, symlinkPath);

        await expect(
          saveToFile(symlinkPath, 'secret-data', {mode: 0o600}),
        ).rejects.toMatchObject({code: 'ELOOP'});
        expect(await actualFs.readFile(targetFile, 'utf-8')).toBe('untouched');
      }
    } finally {
      consoleError.mockRestore();
      await actualFs.rm(tempDir, {recursive: true, force: true});
    }
  });

  it('saveToFile omits mode from writeFile options when options.mode is undefined', async () => {
    fsPromises.writeFile.mockResolvedValue(undefined);
    await expect(
      saveToFile('/tmp/plain.txt', testContent, {}),
    ).resolves.toBeUndefined();
    expect(fsPromises.writeFile).toHaveBeenCalledWith(
      '/tmp/plain.txt',
      testContent,
      {encoding: 'utf-8'},
    );
  });

  it('createTempDir creates the directory atomically under os.tmpdir', async () => {
    osMock.tmpdir.mockReturnValue('/tmp');
    fsPromises.mkdtemp.mockResolvedValue('/tmp/myprefix-a1b2c3');

    await expect(createTempDir('myprefix')).resolves.toBe(
      '/tmp/myprefix-a1b2c3',
    );
    expect(fsPromises.mkdtemp).toHaveBeenCalledWith(
      path.join('/tmp', 'myprefix-'),
    );
  });

  it('tryToFindFileRecursively finds a file in a parent folder', async () => {
    fsPromises.stat.mockImplementation((p: string) => {
      if (p === path.join('/a', 'target.txt')) {
        return Promise.resolve({isFile: () => true});
      }
      return Promise.reject(new Error('not found'));
    });

    const found = await tryToFindFileRecursively('/a/b/c', 'target.txt', 5);
    expect(found).toBe(path.join('/a', 'target.txt'));
  });

  it('tryToFindFileRecursively throws when file not found within maxIterations', async () => {
    fsPromises.stat.mockRejectedValue(new Error('not found'));
    await expect(
      tryToFindFileRecursively('/a/b/c', 'target.txt', 2),
    ).rejects.toThrow(/No target.txt found/);
  });

  it('listFiles returns entries', async () => {
    const files = ['a.txt', 'b.txt'];
    fsPromises.readdir.mockResolvedValue(files);
    await expect(listFiles('/some/dir')).resolves.toEqual(files);
  });

  it('isFileExists returns true for files', async () => {
    fsPromises.stat.mockResolvedValue({isFile: () => true});
    await expect(isFileExists('/file.txt')).resolves.toBe(true);
  });

  it('isFileExists returns false for directories', async () => {
    fsPromises.stat.mockResolvedValue({isFile: () => false});
    await expect(isFileExists('/dir')).resolves.toBe(false);
  });
});
