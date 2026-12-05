/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {MCPSessionManager} from '@google/adk';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {describe, expect, it} from 'vitest';

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

describe('MCPSessionManager unmocked stdio cleanup', () => {
  it('waits for the spawned stdio child process to exit before rejecting on connect timeout', async () => {
    const pidFile = path.join(
      os.tmpdir(),
      `adk-mcp-stdio-cleanup-${process.pid}-${Date.now()}.pid`,
    );
    const manager = new MCPSessionManager({
      type: 'StdioConnectionParams',
      serverParams: {
        command: process.execPath,
        args: [
          '-e',
          `require('fs').writeFileSync(${JSON.stringify(pidFile)}, String(process.pid)); setInterval(() => {}, 1000);`,
        ],
      },
      timeout: 0.15,
    });

    let childPid: number | undefined;
    try {
      await expect(manager.createSession()).rejects.toThrow(
        /Failed to create MCP session/,
      );

      childPid = Number(fs.readFileSync(pidFile, 'utf8'));
      expect(Number.isInteger(childPid)).toBe(true);
      expect(isProcessAlive(childPid)).toBe(false);
    } finally {
      if (childPid !== undefined && isProcessAlive(childPid)) {
        try {
          process.kill(childPid, 'SIGKILL');
        } catch {
          // Ignore cleanup errors if the process already exited.
        }
      }
      try {
        fs.unlinkSync(pidFile);
      } catch {
        // Ignore cleanup errors if the pid file was not created.
      }
    }
  });
});
