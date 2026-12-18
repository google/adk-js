/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {constants as fsConstants} from 'node:fs';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';

/**
 * Resolves a user-supplied path against the current working directory.
 *
 * `path.resolve` rather than `path.join`: joining strips the leading separator
 * from an absolute path, so `/tmp/x.json` would become `<cwd>/tmp/x.json`.
 * These paths come from the command line, so an absolute one has to be
 * honoured as given.
 */
export function getAbsolutePath(p: string): string {
  return path.resolve(process.cwd(), p);
}

/** Check if the given folder exists. */
export async function isFolderExists(folderPath: string): Promise<boolean> {
  try {
    await fs.access(folderPath);
    const stat = await fs.stat(folderPath);

    return stat.isDirectory();
  } catch (_e: unknown) {
    return false;
  }
}

/** Check if the given file exists. */
export async function isFileExists(folderPath: string): Promise<boolean> {
  try {
    const stat = await fs.stat(folderPath);

    return stat.isFile();
  } catch (_e: unknown) {
    return false;
  }
}

/** Create a new folder at the specific path */
export async function createFolder(folderPath: string): Promise<void> {
  try {
    await fs.mkdir(folderPath);
  } catch (e) {
    console.error(`Failed to create folder ${folderPath}`, e);

    throw e;
  }
}

/** Remove a folder at the specified location */
export async function removeFolder(folderPath: string): Promise<void> {
  try {
    await fs.rm(folderPath, {recursive: true});
  } catch (e) {
    console.error(`Failed to remove folder ${folderPath}`, e);
  }
}

/** List files within a directory */
export async function listFiles(folderPath: string): Promise<string[]> {
  try {
    return await fs.readdir(folderPath);
  } catch (e) {
    console.error(`Failed to list files in folder ${folderPath}`, e);

    return [];
  }
}

/** Check if the given path is a file. */
export async function isFile(filePath: string): Promise<boolean> {
  try {
    const stat = await fs.stat(filePath);
    return stat.isFile();
  } catch (_e: unknown) {
    return false;
  }
}

/** Load data from a file in JSON format. */
export async function loadFileData<T>(
  filePath: string,
): Promise<T | undefined> {
  try {
    return JSON.parse(await fs.readFile(filePath, {encoding: 'utf-8'})) as T;
  } catch (e) {
    // Carry the path in the message and let the caller report it. Logging here
    // as well as throwing printed every failure twice.
    throw new Error(
      `Failed to read or parse file ${filePath}: ${(e as Error).message}`,
      {cause: e},
    );
  }
}

/** Options for {@link saveToFile}. */
export interface SaveToFileOptions {
  /**
   * Optional POSIX file mode (for example, `0o600`) applied via `fchmod`
   * before writing, without following symlinks when supported by the OS.
   */
  readonly mode?: number;
}

/** Save data to a file, serializing non-string values as formatted JSON. */
export async function saveToFile<T>(
  filePath: string,
  data: T,
  options?: SaveToFileOptions,
): Promise<void> {
  try {
    const content =
      typeof data === 'string' ? data : JSON.stringify(data, null, 2);
    if (options?.mode !== undefined) {
      const flags =
        fsConstants.O_WRONLY |
        fsConstants.O_CREAT |
        (fsConstants.O_NOFOLLOW ?? 0);
      const handle = await fs.open(filePath, flags, options.mode);
      try {
        // Tighten permissions on the open descriptor before truncating and
        // writing so a pre-existing permissive file never holds secret data.
        await handle.chmod(options.mode);
        await handle.truncate(0);
        await handle.writeFile(content, {encoding: 'utf-8'});
      } finally {
        await handle.close();
      }
      return;
    }
    await fs.writeFile(filePath, content, {encoding: 'utf-8'});
  } catch (e) {
    console.error(`Failed to write file ${filePath}:`, e);

    throw e;
  }
}

/**
 * Atomically creates a private temporary directory and returns its path.
 *
 * The directory is created by a single `mkdtemp` call directly under the system
 * temp root, with a random name and, on POSIX, mode 0700. Composing the path
 * from a fixed prefix and materialising it later with a recursive `mkdir` would
 * leave a predictable intermediate directory that another local user can
 * pre-create or replace with a symlink, placing everything written afterwards
 * under their control.
 *
 * @param prefix Name prefix for the directory. Must be a single path segment.
 * @returns The absolute path of the newly created directory.
 */
export async function createTempDir(prefix: string): Promise<string> {
  return fs.mkdtemp(path.join(os.tmpdir(), `${prefix}-`));
}

/**
 * Try to find a file recursively in the given folder.
 * @param sourceFolder The folder to search in.
 * @param fileName The name of the file to find.
 * @param maxIterations The maximum number of iterations to perform.
 * @returns The absolute path of the found file.
 * @throws Error if the file is not found after the maximum number of
 *     iterations.
 */
export async function tryToFindFileRecursively(
  sourceFolder: string,
  fileName: string,
  maxIterations: number,
): Promise<string> {
  let currentFolder = sourceFolder;

  for (let i = 0; i < maxIterations; i++) {
    const filePath = path.join(currentFolder, fileName);

    if (await isFileExists(filePath)) {
      return filePath;
    }

    currentFolder = path.dirname(currentFolder);
  }

  throw new Error(
    `No ${fileName} found in ${
      sourceFolder
    } or its parent folders up to ${maxIterations} levels.`,
  );
}
