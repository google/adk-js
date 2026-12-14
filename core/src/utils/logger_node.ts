/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * The Node-only logger implementation.
 *
 * This module is the only place under `core/src` that may name `winston`.
 * `winston` needs Node built-ins, so no browser bundler can resolve it: this
 * module must never become reachable from `core/src/index_web.ts`. The Node
 * entry point (`core/src/index.ts`) wires it in through `setLogger`.
 * See https://github.com/google/adk-js/issues/611.
 */

import * as winston from 'winston';
import {Logger, LogLevel, setLogger} from './logger.js';

const WINSTON_LEVEL_NAMES: Record<LogLevel, string> = {
  [LogLevel.DEBUG]: 'debug',
  [LogLevel.INFO]: 'info',
  [LogLevel.WARN]: 'warn',
  [LogLevel.ERROR]: 'error',
};

/** The default logger on Node. Writes through winston. */
export class WinstonLogger implements Logger {
  private readonly logger: winston.Logger;
  private logLevel: LogLevel = LogLevel.INFO;

  constructor() {
    this.logger = winston.createLogger({
      levels: {
        'debug': LogLevel.DEBUG,
        'info': LogLevel.INFO,
        'warn': LogLevel.WARN,
        'error': LogLevel.ERROR,
      },
      // `levels` above inverts winston's npm ordering, so `error` (3) is the
      // most permissive and leaves winston pass-through. Every method already
      // gates on `this.logLevel`; a lower value here would double-gate and
      // drop records.
      level: 'error',
      format: winston.format.combine(
        winston.format.label({label: 'ADK'}),
        winston.format((info) => {
          info.level = info.level.toUpperCase();
          return info;
        })(),
        winston.format.colorize(),
        winston.format.timestamp(),
        winston.format.printf((info) => {
          return `${info.level}: [${info.label}] ${info.timestamp} ${info.message}`;
        }),
      ),
      transports: [new winston.transports.Console()],
    });
  }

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

    this.logger.log(WINSTON_LEVEL_NAMES[level], messages.join(' '));
  }

  debug(...messages: unknown[]): void {
    if (this.logLevel > LogLevel.DEBUG) {
      return;
    }

    this.logger.debug(messages.join(' '));
  }

  info(...messages: unknown[]): void {
    if (this.logLevel > LogLevel.INFO) {
      return;
    }

    this.logger.info(messages.join(' '));
  }

  warn(...messages: unknown[]): void {
    if (this.logLevel > LogLevel.WARN) {
      return;
    }

    this.logger.warn(messages.join(' '));
  }

  error(...messages: unknown[]): void {
    if (this.logLevel > LogLevel.ERROR) {
      return;
    }

    this.logger.error(messages.join(' '));
  }
}

/** Makes the winston-backed logger the current ADK logger. */
export function installNodeLogger(): void {
  setLogger(new WinstonLogger());
}
