/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

/** Log levels for the logger. */
export enum LogLevel {
  DEBUG = 0,
  INFO = 1,
  WARN = 2,
  ERROR = 3,
}

/**
 * Logger interface for ADK.
 */
export interface Logger {
  log(level: LogLevel, ...args: unknown[]): void;

  debug(...args: unknown[]): void;

  info(...args: unknown[]): void;

  warn(...args: unknown[]): void;

  error(...args: unknown[]): void;

  setLogLevel(level: LogLevel): void;

  /**
   * Returns whether messages at `level` would be emitted by this logger.
   */
  isLevelEnabled?(level: LogLevel): boolean;
}

/** The `console` method each level is written with. */
export const CONSOLE_METHOD = {
  [LogLevel.DEBUG]: 'debug',
  [LogLevel.INFO]: 'info',
  [LogLevel.WARN]: 'warn',
  [LogLevel.ERROR]: 'error',
} as const;

/**
 * The default logger. Writes through `console` so that it works unchanged in
 * Node and in the browser. This module is reachable from the browser entry
 * point, so it must not name a Node-only package; the Node entry point
 * installs the winston-backed logger instead.
 * See https://github.com/google/adk-js/issues/611.
 */
class SimpleLogger implements Logger {
  private logLevel: LogLevel = LogLevel.INFO;

  setLogLevel(level: LogLevel): void {
    this.logLevel = level;
  }

  isLevelEnabled(level: LogLevel): boolean {
    return this.logLevel <= level;
  }

  log(level: LogLevel, ...messages: unknown[]): void {
    if (this.logLevel > level) {
      return;
    }

    const timestamp = new Date().toISOString();
    const line = `${LogLevel[level]}: [ADK] ${timestamp} ${messages.join(' ')}`;

    console[CONSOLE_METHOD[level]](line);
  }

  debug(...messages: unknown[]): void {
    this.log(LogLevel.DEBUG, ...messages);
  }

  info(...messages: unknown[]): void {
    this.log(LogLevel.INFO, ...messages);
  }

  warn(...messages: unknown[]): void {
    this.log(LogLevel.WARN, ...messages);
  }

  error(...messages: unknown[]): void {
    this.log(LogLevel.ERROR, ...messages);
  }
}

/**
 * A no-op logger that discards all log messages.
 */
class NoOpLogger implements Logger {
  setLogLevel(_level: LogLevel): void {}
  isLevelEnabled(_level: LogLevel): boolean {
    return false;
  }
  log(_level: LogLevel, ..._args: unknown[]): void {}
  debug(..._args: unknown[]): void {}
  info(..._args: unknown[]): void {}
  warn(..._args: unknown[]): void {}
  error(..._args: unknown[]): void {}
}

let currentLogger: Logger = new SimpleLogger();

/**
 * Sets a custom logger for ADK, or null to disable logging.
 */
export function setLogger(customLogger: Logger | null): void {
  currentLogger = customLogger ?? new NoOpLogger();
}

/**
 * Gets the logger instance that is currently installed.
 *
 * The result is a snapshot. A later {@link setLogger} call swaps the instance,
 * and this reference keeps writing to the old one. The {@link logger} facade
 * resolves the installed instance on every call.
 */
export function getLogger(): Logger {
  return currentLogger;
}

/**
 * Resets the logger to the built-in console logger.
 *
 * This is the inverse of {@link setLogger}: it reinstates the built-in logger
 * after a custom one has been installed. Prefer it over `setLogger(null)`,
 * which installs a no-op logger that discards every message rather than
 * restoring default output. On Node it also replaces the winston-backed logger
 * that the Node entry point installs.
 *
 * The default logger is constructed fresh, so a log level previously applied
 * with {@link setLogLevel} is discarded and the level returns to
 * `LogLevel.INFO`.
 */
export function resetLogger(): void {
  currentLogger = new SimpleLogger();
}

/**
 * Sets the log level for the logger.
 */
export function setLogLevel(level: LogLevel) {
  logger.setLogLevel(level);
}

/**
 * Returns whether messages at `level` would be emitted by the active logger.
 * Defaults to `true` when a custom logger omits `isLevelEnabled`.
 *
 * @internal
 */
export function isLevelEnabled(level: LogLevel): boolean {
  return currentLogger.isLevelEnabled?.(level) ?? true;
}

/**
 * The ADK logger.
 *
 * Every method forwards to the instance installed by {@link setLogger} at call
 * time, so this object is safe to capture at module scope, including across a
 * {@link setLogger} call with `null` to disable logging.
 */
export const logger: Logger = {
  setLogLevel(level: LogLevel): void {
    currentLogger.setLogLevel(level);
  },
  isLevelEnabled(level: LogLevel): boolean {
    return isLevelEnabled(level);
  },
  log(level: LogLevel, ...args: unknown[]): void {
    currentLogger.log(level, ...args);
  },
  debug(...args: unknown[]): void {
    currentLogger.debug(...args);
  },
  info(...args: unknown[]): void {
    currentLogger.info(...args);
  },
  warn(...args: unknown[]): void {
    currentLogger.warn(...args);
  },
  error(...args: unknown[]): void {
    currentLogger.error(...args);
  },
};
