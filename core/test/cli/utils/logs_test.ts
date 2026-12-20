/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  InputValidationError,
  logger,
  LOGGING_FORMAT,
  LogLevel,
  logToTmpFolder,
  setLogger,
  setupAdkLogger,
} from '@google/adk';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {afterEach, describe, expect, it, vi} from 'vitest';
import * as pathValidation from '../../../src/cli/utils/path_validation.js';

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  return {
    ...actual,
    closeSync: vi.fn(actual.closeSync),
    lstatSync: vi.fn(actual.lstatSync),
    openSync: vi.fn(actual.openSync),
    symlinkSync: vi.fn(actual.symlinkSync),
  };
});

vi.mock('../../../src/cli/utils/path_validation.js', async (importOriginal) => {
  const actual =
    await importOriginal<
      typeof import('../../../src/cli/utils/path_validation.js')
    >();
  return {
    ...actual,
    isStrictlyInside: vi.fn(actual.isStrictlyInside),
  };
});

describe('cli/utils/logs', () => {
  const createdDirs: string[] = [];

  afterEach(() => {
    setLogger(null);
    vi.restoreAllMocks();
    for (const dir of createdDirs.splice(0)) {
      fs.rmSync(dir, {recursive: true, force: true});
    }
  });

  it('exports the standard LOGGING_FORMAT string', () => {
    expect(LOGGING_FORMAT).toBe(
      '%(asctime)s - %(levelname)s - %(filename)s:%(lineno)d - %(message)s',
    );
  });

  describe('logToTmpFolder', () => {
    it('creates a timestamped log file, writes log records, and updates the .latest.log symlink', () => {
      const subFolder = `adk_logs_test_${Date.now()}`;
      createdDirs.push(path.join(os.tmpdir(), subFolder));

      const firstLogPath = logToTmpFolder({
        level: LogLevel.DEBUG,
        subFolder,
        logFilePrefix: 'my_agent',
        logFileTimestamp: '20260101_000001',
      });

      logger.debug('first-file-debug-entry');

      expect(fs.existsSync(firstLogPath)).toBe(true);
      expect(fs.readFileSync(firstLogPath, 'utf-8')).toContain(
        'first-file-debug-entry',
      );

      const secondLogPath = logToTmpFolder({
        level: LogLevel.INFO,
        subFolder,
        logFilePrefix: 'my_agent',
        logFileTimestamp: '20260101_000002',
      });

      logger.info('second-file-info-entry');

      const latestLink = path.join(
        os.tmpdir(),
        subFolder,
        'my_agent.latest.log',
      );
      expect(fs.lstatSync(latestLink).isSymbolicLink()).toBe(true);
      expect(fs.realpathSync(latestLink)).toBe(fs.realpathSync(secondLogPath));
      expect(fs.readFileSync(latestLink, 'utf-8')).toContain(
        'second-file-info-entry',
      );
    });

    let testCounter = 0;
    function uniqueSubFolder(): string {
      const subFolder = `adk_logs_test_${process.pid}_${Date.now()}_${testCounter++}`;
      createdDirs.push(path.join(os.tmpdir(), subFolder));
      return subFolder;
    }

    function silenceStderr(): string[] {
      const writes: string[] = [];
      vi.spyOn(process.stderr, 'write').mockImplementation((chunk) => {
        writes.push(String(chunk));
        return true;
      });
      return writes;
    }

    it.skipIf(process.platform === 'win32')(
      'creates the directory with mode 0o700 and the file with mode 0o600',
      () => {
        silenceStderr();
        const subFolder = uniqueSubFolder();

        const logPath = logToTmpFolder({subFolder});

        const logDir = path.join(os.tmpdir(), subFolder);
        expect(fs.statSync(logDir).mode & 0o777).toBe(0o700);
        expect(fs.statSync(logPath).mode & 0o777).toBe(0o600);
      },
    );

    it.skipIf(process.platform === 'win32')(
      'restricts an existing directory to mode 0o700',
      () => {
        silenceStderr();
        const subFolder = uniqueSubFolder();
        const logDir = path.join(os.tmpdir(), subFolder);
        fs.mkdirSync(logDir, {mode: 0o755});
        fs.chmodSync(logDir, 0o755);

        logToTmpFolder({subFolder});

        expect(fs.statSync(logDir).mode & 0o777).toBe(0o700);
      },
    );

    it('writes the log file location to stderr', () => {
      const writes = silenceStderr();

      const logPath = logToTmpFolder({subFolder: uniqueSubFolder()});

      expect(writes).toContain(`Log setup complete: ${logPath}\n`);
    });

    it('includes the process ID in the default timestamp', () => {
      silenceStderr();

      const logPath = logToTmpFolder({subFolder: uniqueSubFolder()});

      expect(path.basename(logPath)).toMatch(
        new RegExp(`^agent\\.\\d{8}_\\d{6}_${process.pid}\\.log$`),
      );
    });

    it('adds a numeric suffix instead of truncating an existing file', () => {
      silenceStderr();
      const subFolder = uniqueSubFolder();
      const logDir = path.join(os.tmpdir(), subFolder);
      fs.mkdirSync(logDir, {recursive: true});
      const existingPath = path.join(logDir, 'agent.20260101_000001.log');
      fs.writeFileSync(existingPath, 'existing');

      const secondPath = logToTmpFolder({
        subFolder,
        logFileTimestamp: '20260101_000001',
      });
      const thirdPath = logToTmpFolder({
        subFolder,
        logFileTimestamp: '20260101_000001',
      });

      expect(path.basename(secondPath)).toBe('agent.20260101_000001_1.log');
      expect(path.basename(thirdPath)).toBe('agent.20260101_000001_2.log');
      expect(fs.readFileSync(existingPath, 'utf-8')).toBe('existing');
    });

    it.skipIf(process.platform === 'win32')(
      'does not follow an existing symlink at the log file path',
      () => {
        silenceStderr();
        const subFolder = uniqueSubFolder();
        const logDir = path.join(os.tmpdir(), subFolder);
        fs.mkdirSync(logDir, {recursive: true});
        const targetPath = path.join(logDir, 'target.txt');
        fs.writeFileSync(targetPath, 'target-content');
        fs.symlinkSync(
          targetPath,
          path.join(logDir, 'agent.20260101_000001.log'),
        );

        const logPath = logToTmpFolder({
          subFolder,
          logFileTimestamp: '20260101_000001',
        });
        logger.info('new-entry');

        expect(path.basename(logPath)).toBe('agent.20260101_000001_1.log');
        expect(fs.readFileSync(targetPath, 'utf-8')).toBe('target-content');
      },
    );

    it.skipIf(process.platform === 'win32')(
      'rethrows a file creation error other than EEXIST',
      () => {
        silenceStderr();
        const subFolder = uniqueSubFolder();
        const logDir = path.join(os.tmpdir(), subFolder);
        fs.mkdirSync(logDir, {recursive: true});
        vi.mocked(fs.openSync).mockImplementationOnce(() => {
          throw Object.assign(new Error('Not a directory'), {code: 'ENOTDIR'});
        });

        expect(() =>
          logToTmpFolder({
            subFolder,
            logFilePrefix: 'agent',
            logFileTimestamp: '20260101_000001',
          }),
        ).toThrow(expect.objectContaining({code: 'ENOTDIR'}));
        expect(fs.readdirSync(logDir)).toEqual([]);
      },
    );

    const invalidSegments = [
      '../',
      'user/..',
      '/etc/passwd',
      'a\x00b',
      '..',
      '.',
      'a\\b',
      'C:evil',
      '',
    ];

    const invalidRelativePaths = [
      ...invalidSegments,
      'dir/',
      'a//b',
      'a/./b',
      'a\nb',
    ];

    const invalidTimestampSegments = [...invalidSegments, 'blocker/agent'];

    it.each(invalidRelativePaths)(
      'rejects invalid subFolder (%j) without creating directories or closing an active log file',
      (invalidSubFolder) => {
        silenceStderr();
        const activeSubFolder = uniqueSubFolder();
        const activeLogPath = logToTmpFolder({subFolder: activeSubFolder});
        vi.mocked(fs.closeSync).mockClear();

        expect(() => logToTmpFolder({subFolder: invalidSubFolder})).toThrow(
          InputValidationError,
        );

        expect(fs.closeSync).not.toHaveBeenCalled();
        logger.info('still-active-after-invalid-subfolder');
        expect(fs.readFileSync(activeLogPath, 'utf-8')).toContain(
          'still-active-after-invalid-subfolder',
        );
      },
    );

    it.each(invalidRelativePaths)(
      'rejects invalid logFilePrefix (%j) without creating directories or files',
      (invalidPrefix) => {
        silenceStderr();
        const subFolder = uniqueSubFolder();
        const logDir = path.join(os.tmpdir(), subFolder);

        expect(() =>
          logToTmpFolder({subFolder, logFilePrefix: invalidPrefix}),
        ).toThrow(InputValidationError);

        expect(fs.existsSync(logDir)).toBe(false);
      },
    );

    it.each(invalidTimestampSegments)(
      'rejects invalid logFileTimestamp (%j) without creating directories or files',
      (invalidTimestamp) => {
        silenceStderr();
        const subFolder = uniqueSubFolder();
        const logDir = path.join(os.tmpdir(), subFolder);

        expect(() =>
          logToTmpFolder({subFolder, logFileTimestamp: invalidTimestamp}),
        ).toThrow(InputValidationError);

        expect(fs.existsSync(logDir)).toBe(false);
      },
    );

    it('accepts nested non-traversal subFolder and logFilePrefix values', () => {
      silenceStderr();
      const rootFolder = uniqueSubFolder();
      const nestedSubFolder = `${rootFolder}/nested`;

      const logPath = logToTmpFolder({
        level: LogLevel.INFO,
        subFolder: nestedSubFolder,
        logFilePrefix: 'blocker/agent',
        logFileTimestamp: '20260101_000001',
      });
      logger.info('nested-prefix-entry');

      const expectedLogPath = path.join(
        os.tmpdir(),
        rootFolder,
        'nested',
        'blocker',
        'agent.20260101_000001.log',
      );
      const latestLink = path.join(
        os.tmpdir(),
        rootFolder,
        'nested',
        'blocker',
        'agent.latest.log',
      );
      expect(fs.realpathSync(logPath)).toBe(fs.realpathSync(expectedLogPath));
      expect(fs.readFileSync(logPath, 'utf-8')).toContain(
        'nested-prefix-entry',
      );
      expect(fs.lstatSync(latestLink).isSymbolicLink()).toBe(true);
      expect(fs.realpathSync(latestLink)).toBe(fs.realpathSync(logPath));
    });

    it.skipIf(process.platform === 'win32')(
      'rejects a symlinked intermediate directory when logFilePrefix is nested',
      () => {
        silenceStderr();
        const subFolder = uniqueSubFolder();
        const logDir = path.join(os.tmpdir(), subFolder);
        fs.mkdirSync(logDir, {recursive: true});
        const outsideTarget = fs.mkdtempSync(
          path.join(os.tmpdir(), 'adk_logs_outside_'),
        );
        createdDirs.push(outsideTarget);
        fs.symlinkSync(outsideTarget, path.join(logDir, 'blocker'));

        expect(() =>
          logToTmpFolder({
            subFolder,
            logFilePrefix: 'blocker/agent',
            logFileTimestamp: '20260101_000001',
          }),
        ).toThrow(/not a directory owned by the current user/);
        expect(fs.readdirSync(outsideTarget)).toEqual([]);
      },
    );

    it.skipIf(process.platform === 'win32')(
      'falls back to <top>_<uid>/<rest> for squatted nested subFolder and rejects unsafe intermediate directories when both fail',
      () => {
        silenceStderr();
        const uid = process.getuid?.() ?? 0;
        const subFolder = uniqueSubFolder();
        const logDir = path.join(os.tmpdir(), subFolder);
        const nestedIntermediate = path.join(logDir, 'blocker');
        fs.mkdirSync(nestedIntermediate, {recursive: true});
        fs.chmodSync(nestedIntermediate, 0o777);

        expect(() =>
          logToTmpFolder({
            subFolder,
            logFilePrefix: 'blocker/nested/agent',
            logFileTimestamp: '20260101_000001',
          }),
        ).toThrow(/not a directory owned by the current user/);
        expect(fs.readdirSync(nestedIntermediate)).toEqual([]);

        const rootName = uniqueSubFolder();
        const primaryRoot = path.join(os.tmpdir(), rootName);
        const fallbackRoot = path.join(os.tmpdir(), `${rootName}_${uid}`);
        createdDirs.push(primaryRoot, fallbackRoot);
        fs.mkdirSync(primaryRoot);
        fs.chmodSync(primaryRoot, 0o777);

        const fallbackLogPath = logToTmpFolder({
          subFolder: `${rootName}/nested`,
        });
        expect(path.dirname(fallbackLogPath)).toBe(
          path.join(fallbackRoot, 'nested'),
        );
        expect(fs.readdirSync(primaryRoot)).toEqual([]);

        fs.chmodSync(fallbackRoot, 0o720);
        expect(() => logToTmpFolder({subFolder: `${rootName}/nested`})).toThrow(
          /not directories owned by the current user/,
        );
      },
    );

    it('rejects when isStrictlyInside fails before creating the log directory', () => {
      silenceStderr();
      const subFolder = uniqueSubFolder();
      const logDir = path.join(os.tmpdir(), subFolder);
      vi.mocked(pathValidation.isStrictlyInside).mockReturnValueOnce(false);

      expect(() => logToTmpFolder({subFolder})).toThrow(InputValidationError);
      expect(fs.existsSync(logDir)).toBe(false);
    });

    it('rejects when isStrictlyInside fails for latest log symlink before creating a log file', () => {
      silenceStderr();
      const subFolder = uniqueSubFolder();
      const logDir = path.join(os.tmpdir(), subFolder);
      vi.mocked(pathValidation.isStrictlyInside)
        .mockReturnValueOnce(true)
        .mockReturnValueOnce(false);

      expect(() => logToTmpFolder({subFolder})).toThrow(InputValidationError);
      expect(fs.readdirSync(logDir)).toEqual([]);
    });

    it('rejects when isStrictlyInside fails for the log file candidate before opening it', () => {
      silenceStderr();
      const subFolder = uniqueSubFolder();
      const logDir = path.join(os.tmpdir(), subFolder);
      vi.mocked(pathValidation.isStrictlyInside)
        .mockReturnValueOnce(true)
        .mockReturnValueOnce(true)
        .mockReturnValueOnce(false);

      expect(() => logToTmpFolder({subFolder})).toThrow(InputValidationError);
      expect(fs.readdirSync(logDir)).toEqual([]);
    });

    it.skipIf(process.platform === 'win32')(
      'keeps writing to the open file after the path is replaced with a symlink',
      () => {
        silenceStderr();
        const subFolder = uniqueSubFolder();
        const logPath = logToTmpFolder({subFolder});
        const logDir = path.dirname(logPath);
        const targetPath = path.join(logDir, 'target.txt');
        fs.writeFileSync(targetPath, 'target-content');
        const fd = fs.openSync(logPath, 'r');

        fs.unlinkSync(logPath);
        fs.symlinkSync(targetPath, logPath);
        logger.info('entry-after-swap');

        expect(fs.readFileSync(targetPath, 'utf-8')).toBe('target-content');
        expect(fs.readFileSync(fd, 'utf-8')).toContain('entry-after-swap');
        fs.closeSync(fd);
      },
    );

    it.skipIf(process.platform === 'win32')(
      'uses a user-scoped directory when the log directory is a symlink',
      () => {
        silenceStderr();
        const subFolder = uniqueSubFolder();
        const userLogDir = path.join(
          os.tmpdir(),
          `${subFolder}_${process.getuid?.()}`,
        );
        createdDirs.push(userLogDir);
        const symlinkTarget = fs.mkdtempSync(
          path.join(os.tmpdir(), 'adk_logs_target_'),
        );
        createdDirs.push(symlinkTarget);
        const logDir = path.join(os.tmpdir(), subFolder);
        fs.symlinkSync(symlinkTarget, logDir);

        const logPath = logToTmpFolder({subFolder});

        expect(path.dirname(logPath)).toBe(userLogDir);
        expect(fs.lstatSync(logDir).isSymbolicLink()).toBe(true);
        expect(fs.readdirSync(symlinkTarget)).toEqual([]);
        fs.unlinkSync(logDir);
      },
    );

    it.skipIf(process.platform === 'win32')(
      'uses a user-scoped directory when the log directory is a dangling symlink',
      () => {
        silenceStderr();
        const subFolder = uniqueSubFolder();
        const userLogDir = path.join(
          os.tmpdir(),
          `${subFolder}_${process.getuid?.()}`,
        );
        createdDirs.push(userLogDir);
        const missingTarget = path.join(
          os.tmpdir(),
          `${subFolder}_missing`,
          'target',
        );
        const logDir = path.join(os.tmpdir(), subFolder);
        fs.symlinkSync(missingTarget, logDir);

        const logPath = logToTmpFolder({subFolder});

        expect(path.dirname(logPath)).toBe(userLogDir);
        expect(fs.lstatSync(logDir).isSymbolicLink()).toBe(true);
        expect(fs.existsSync(path.dirname(missingTarget))).toBe(false);
        fs.unlinkSync(logDir);
      },
    );

    it.skipIf(process.platform === 'win32')(
      'uses a user-scoped directory when the log directory is a file',
      () => {
        silenceStderr();
        const subFolder = uniqueSubFolder();
        const userLogDir = path.join(
          os.tmpdir(),
          `${subFolder}_${process.getuid?.()}`,
        );
        createdDirs.push(userLogDir);
        const logDir = path.join(os.tmpdir(), subFolder);
        fs.writeFileSync(logDir, 'not-a-directory');

        const logPath = logToTmpFolder({subFolder});

        expect(path.dirname(logPath)).toBe(userLogDir);
        expect(fs.readFileSync(logDir, 'utf-8')).toBe('not-a-directory');
        fs.rmSync(logDir);
      },
    );

    it.skipIf(process.platform === 'win32')(
      'uses a user-scoped directory when another user owns the log directory',
      () => {
        silenceStderr();
        const subFolder = uniqueSubFolder();
        const uid = process.getuid?.() ?? 0;
        const userLogDir = path.join(os.tmpdir(), `${subFolder}_${uid}`);
        createdDirs.push(userLogDir);
        const logDir = path.join(os.tmpdir(), subFolder);
        fs.mkdirSync(logDir, {mode: 0o777});
        fs.chmodSync(logDir, 0o777);
        const realStat = fs.statSync(logDir);
        vi.mocked(fs.lstatSync).mockImplementationOnce(() =>
          Object.assign(realStat, {uid: uid + 1}),
        );

        const logPath = logToTmpFolder({subFolder});

        expect(path.dirname(logPath)).toBe(userLogDir);
        expect(fs.statSync(logDir).mode & 0o777).toBe(0o777);
        expect(fs.statSync(userLogDir).mode & 0o777).toBe(0o700);
      },
    );

    it('throws when every numeric suffix is taken', () => {
      silenceStderr();
      const subFolder = uniqueSubFolder();
      const logDir = path.join(os.tmpdir(), subFolder);
      fs.mkdirSync(logDir, {recursive: true});
      fs.writeFileSync(path.join(logDir, 'agent.20260101_000001.log'), '');
      for (let i = 1; i <= 1000; i++) {
        fs.writeFileSync(
          path.join(logDir, `agent.20260101_000001_${i}.log`),
          '',
        );
      }

      expect(() =>
        logToTmpFolder({subFolder, logFileTimestamp: '20260101_000001'}),
      ).toThrow('Failed to create a unique log file');
    });

    it('formats file log records with an ISO-8601 timestamp and no template tokens', () => {
      silenceStderr();
      const subFolder = uniqueSubFolder();
      const logPath = logToTmpFolder({
        level: LogLevel.INFO,
        subFolder,
        logFilePrefix: 'format_test',
        logFileTimestamp: '20260101_000001',
      });

      logger.info('file log message');

      const content = fs.readFileSync(logPath, 'utf-8');
      const lines = content.trim().split('\n');
      expect(lines).toHaveLength(2);
      expect(lines[0]).toMatch(
        /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z - INFO - Log setup complete: /,
      );
      expect(lines[1]).toMatch(
        /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z - INFO - file log message$/,
      );
      expect(content).not.toContain('%(asctime)s');
      expect(content).not.toContain('%(levelname)s');
      expect(content).not.toContain('%(filename)s');
      expect(content).not.toContain('%(lineno)d');
      expect(content).not.toContain('%(message)s');
    });

    it('writes the tail -F command for the latest symlink to stderr when symlink creation succeeds', () => {
      const writes = silenceStderr();
      const subFolder = uniqueSubFolder();

      const logPath = logToTmpFolder({
        subFolder,
        logFilePrefix: 'tailSuccess',
        logFileTimestamp: '20260101_000001',
      });
      const latestLink = path.join(
        path.dirname(logPath),
        'tailSuccess.latest.log',
      );

      expect(writes).toContain(`To access latest log: tail -F ${latestLink}\n`);
    });

    it('falls back to logFilepath on stderr and logs formatted warnings when symlink creation fails', () => {
      const writes = silenceStderr();
      const subFolder = uniqueSubFolder();
      vi.mocked(fs.symlinkSync).mockImplementationOnce(() => {
        throw Object.assign(new Error('Operation not permitted'), {
          code: 'EPERM',
        });
      });

      const firstPath = logToTmpFolder({
        subFolder,
        logFilePrefix: 'tailFail',
        logFileTimestamp: '20260101_000001',
      });

      expect(writes).toContain(`To access latest log: tail -F ${firstPath}\n`);
      const firstContent = fs.readFileSync(firstPath, 'utf-8');
      expect(firstContent).toContain(
        'WARNING - Failed to create symlink to latest log: Operation not permitted',
      );

      vi.mocked(fs.symlinkSync).mockImplementationOnce(() => {
        throw {code: 'ENOTSUP', detail: 'symlinks unsupported'};
      });

      const secondPath = logToTmpFolder({
        subFolder,
        logFilePrefix: 'tailFail',
        logFileTimestamp: '20260101_000002',
      });

      expect(writes).toContain(`To access latest log: tail -F ${secondPath}\n`);
      const secondContent = fs.readFileSync(secondPath, 'utf-8');
      expect(secondContent).toContain('WARNING - Failed to create symlink');
      expect(secondContent).toContain('symlinks unsupported');
      expect(secondContent).not.toContain('[object Object]');
    });

    it('preserves an existing regular file at .latest.log and warns instead of overwriting it', () => {
      const writes = silenceStderr();
      const subFolder = uniqueSubFolder();
      const logDir = path.join(os.tmpdir(), subFolder);
      fs.mkdirSync(logDir, {recursive: true});
      const latestLink = path.join(logDir, 'preserveRegular.latest.log');
      fs.writeFileSync(latestLink, 'important-regular-file', 'utf-8');

      const logPath = logToTmpFolder({
        subFolder,
        logFilePrefix: 'preserveRegular',
        logFileTimestamp: '20260101_000001',
      });

      expect(fs.lstatSync(latestLink).isSymbolicLink()).toBe(false);
      expect(fs.readFileSync(latestLink, 'utf-8')).toBe(
        'important-regular-file',
      );
      expect(writes).toContain(`To access latest log: tail -F ${logPath}\n`);
      expect(fs.readFileSync(logPath, 'utf-8')).toContain(
        `Cannot create symlink for latest log file: file exists at ${latestLink}`,
      );
    });

    it.skipIf(process.platform === 'win32')(
      'replaces an existing dangling symlink at .latest.log',
      () => {
        const writes = silenceStderr();
        const subFolder = uniqueSubFolder();
        const logDir = path.join(os.tmpdir(), subFolder);
        fs.mkdirSync(logDir, {recursive: true});
        const latestLink = path.join(logDir, 'danglingLink.latest.log');
        fs.symlinkSync(path.join(logDir, 'nonexistent.log'), latestLink);

        const logPath = logToTmpFolder({
          subFolder,
          logFilePrefix: 'danglingLink',
          logFileTimestamp: '20260101_000001',
        });

        expect(fs.lstatSync(latestLink).isSymbolicLink()).toBe(true);
        expect(fs.realpathSync(latestLink)).toBe(fs.realpathSync(logPath));
        expect(writes).toContain(
          `To access latest log: tail -F ${latestLink}\n`,
        );
      },
    );
  });

  describe('setupAdkLogger', () => {
    it('configures the global logger to write to stderr at the requested level', () => {
      const writes: string[] = [];
      vi.spyOn(process.stderr, 'write').mockImplementation((chunk) => {
        writes.push(String(chunk));
        return true;
      });

      setupAdkLogger(LogLevel.DEBUG);
      logger.debug('debug-visible');
      logger.info('info-visible');
      logger.warn('warn-visible');

      expect(writes.some((w) => w.includes('DEBUG - debug-visible'))).toBe(
        true,
      );
      expect(writes.some((w) => w.includes('INFO - info-visible'))).toBe(true);
      expect(writes.some((w) => w.includes('WARNING - warn-visible'))).toBe(
        true,
      );
    });

    it('defaults to LogLevel.INFO when no level is provided', () => {
      const writes: string[] = [];
      vi.spyOn(process.stderr, 'write').mockImplementation((chunk) => {
        writes.push(String(chunk));
        return true;
      });

      setupAdkLogger();
      logger.debug('debug-filtered');
      logger.info('info-emitted');
      logger.warn('warn-emitted');

      expect(writes.some((w) => w.includes('debug-filtered'))).toBe(false);
      expect(writes.some((w) => w.includes('INFO - info-emitted'))).toBe(true);
      expect(writes.some((w) => w.includes('WARNING - warn-emitted'))).toBe(
        true,
      );
    });

    it('formats log lines with an ISO-8601 timestamp and no template tokens', () => {
      const writes: string[] = [];
      vi.spyOn(process.stderr, 'write').mockImplementation((chunk) => {
        writes.push(String(chunk));
        return true;
      });

      setupAdkLogger(LogLevel.INFO);
      logger.info('formatted log message');

      expect(writes).toHaveLength(1);
      expect(writes[0]).toMatch(
        /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z - INFO - formatted log message\n$/,
      );
      expect(writes[0]).not.toContain('%(asctime)s');
      expect(writes[0]).not.toContain('%(levelname)s');
      expect(writes[0]).not.toContain('%(filename)s');
      expect(writes[0]).not.toContain('%(lineno)d');
      expect(writes[0]).not.toContain('%(message)s');
    });

    it('closes the log file that logToTmpFolder opened', () => {
      vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
      const subFolder = `adk_logs_test_${process.pid}_${Date.now()}_close`;
      createdDirs.push(path.join(os.tmpdir(), subFolder));
      const logPath = logToTmpFolder({subFolder});
      vi.mocked(fs.closeSync).mockClear();

      setupAdkLogger();
      logger.info('entry-after-switch');

      expect(fs.closeSync).toHaveBeenCalledTimes(1);
      expect(fs.readFileSync(logPath, 'utf-8')).not.toContain(
        'entry-after-switch',
      );
    });
  });
});
