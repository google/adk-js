/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {type ContextCacheConfig} from '../agents/context_cache_config.js';
import {App} from '../apps/app.js';
import {type EventsCompactionConfig} from '../apps/events_compaction_config.js';
import {ResumabilityConfig} from '../apps/resumability_config.js';
import {InMemoryArtifactService} from '../artifacts/in_memory_artifact_service.js';
import {InMemoryMemoryService} from '../memory/in_memory_memory_service.js';
import {BasePlugin} from '../plugins/base_plugin.js';
import {InMemorySessionService} from '../sessions/in_memory_session_service.js';
import {RunnableRoot} from '../workflow/run_node_as_invocation.js';

import {Runner} from './runner.js';

/**
 * A {@link Runner} pre-configured with in-memory services.
 *
 * Suitable for local development, testing, and prototyping. All session,
 * artifact, and memory data is stored in-process and is not persisted between
 * runs.
 *
 * Example:
 * ```typescript
 * const runner = new InMemoryRunner({agent: myAgent});
 *
 * for await (const event of runner.runEphemeral({
 *   userId: 'user1',
 *   newMessage: {parts: [{text: 'Hello'}]},
 * })) {
 *   console.log(event);
 * }
 * ```
 */
export class InMemoryRunner extends Runner {
  /**
   * Creates a new InMemoryRunner instance.
   *
   * @param params The configuration for the runner.
   * @param params.app An optional application instance to run.
   * @param params.agent The root agent to run.
   * @param params.appName The application name. Defaults to `app.name` when
   *     `app` is provided, or `'InMemoryRunner'` otherwise.
   * @param params.plugins An optional list of plugins.
   * @param params.resumabilityConfig An optional resumability configuration.
   * @param params.contextCacheConfig An optional context cache configuration.
   * @param params.eventsCompactionConfig An optional sliding-window event
   *     compaction configuration.
   * @param params.pluginCloseTimeoutMs Timeout in milliseconds for closing
   *     registered plugins in {@link Runner.close} (defaults to `5000`,
   *     maximum `2147483647`).
   */
  constructor(params: {
    app?: App;
    agent?: RunnableRoot;
    appName?: string;
    plugins?: BasePlugin[];
    resumabilityConfig?: ResumabilityConfig;
    contextCacheConfig?: ContextCacheConfig;
    eventsCompactionConfig?: EventsCompactionConfig;
    pluginCloseTimeoutMs?: number;
  }) {
    const {
      agent,
      appName,
      plugins = [],
      app,
      resumabilityConfig,
      contextCacheConfig,
      eventsCompactionConfig,
      pluginCloseTimeoutMs,
    } = params;

    super({
      app,
      appName: appName ?? app?.name ?? 'InMemoryRunner',
      agent,
      plugins,
      artifactService: new InMemoryArtifactService(),
      sessionService: new InMemorySessionService(),
      memoryService: new InMemoryMemoryService(),
      resumabilityConfig: app?.resumabilityConfig ?? resumabilityConfig,
      contextCacheConfig: app?.contextCacheConfig ?? contextCacheConfig,
      eventsCompactionConfig:
        app?.eventsCompactionConfig ?? eventsCompactionConfig,
      pluginCloseTimeoutMs,
    });
  }
}
