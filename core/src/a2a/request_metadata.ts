/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import type {
  AgentCard,
  Message,
  MessageSendParams,
  PushNotificationConfig,
  Task,
  TaskArtifactUpdateEvent,
  TaskStatusUpdateEvent,
} from '@a2a-js/sdk';
import {
  type AgentExecutor,
  DefaultRequestHandler,
  type ExecutionEventBusManager,
  type ExtendedAgentCardProvider,
  InMemoryPushNotificationStore,
  type PushNotificationSender,
  type PushNotificationStore,
  type RequestContext,
  type ServerCallContext,
  type TaskStore,
} from '@a2a-js/sdk/server';
import {AsyncLocalStorage} from 'node:async_hooks';
import {getErrorMessage} from '../utils/error_utils.js';
import {assertSafeHeaderValue} from '../utils/http_header_utils.js';
import {logger} from '../utils/logger.js';
import {assertSafeOutboundUrl} from '../utils/resource_name_validation.js';

interface RequestContextWithRequest extends RequestContext {
  request?: {
    metadata?: Record<string, unknown>;
  };
}

interface RequestMetadataEntry {
  readonly messageId: string | undefined;
  readonly metadata: Record<string, unknown> | undefined;
}

/**
 * Request-scoped metadata storage for A2A request metadata propagation.
 * Bridges SDK versions (such as 0.3.x) where DefaultRequestHandler does not
 * attach `params.metadata` to `RequestContext`, while SDK >= 1.0.0 provides
 * `ctx.request.metadata` natively. Entries carry `messageId` so nested
 * `RequestContext` lookups for unrelated messages do not inherit outer metadata.
 */
const requestMetadataStorage = new AsyncLocalStorage<RequestMetadataEntry>();

/**
 * Extracts request-level A2A metadata from a RequestContext.
 *
 * Supports @a2a-js/sdk >= 1.0.0 (`ctx.request.metadata`) and @a2a-js/sdk 0.3.x via
 * `AdkDefaultRequestHandler`.
 */
export function getA2aRequestMetadata(
  ctx: RequestContext,
): Record<string, unknown> | undefined {
  const reqContext = ctx as RequestContextWithRequest;
  if (reqContext.request?.metadata) {
    return reqContext.request.metadata;
  }
  const stored = requestMetadataStorage.getStore();
  if (!stored?.messageId || stored.messageId !== ctx.userMessage?.messageId) {
    return undefined;
  }
  return stored.metadata;
}

function bindMetadataToAsyncGenerator<T, TReturn, TNext>(
  entry: RequestMetadataEntry,
  generator: AsyncGenerator<T, TReturn, TNext>,
): AsyncGenerator<T, TReturn, TNext> {
  return {
    next: (...args: [] | [TNext]) =>
      requestMetadataStorage.run(entry, () => generator.next(...args)),
    return: (value: TReturn | PromiseLike<TReturn>) =>
      requestMetadataStorage.run(entry, () => generator.return(value)),
    throw: (err?: unknown) =>
      requestMetadataStorage.run(entry, () => generator.throw(err)),
    [Symbol.asyncIterator]() {
      return bindMetadataToAsyncGenerator(
        entry,
        requestMetadataStorage.run(entry, () =>
          generator[Symbol.asyncIterator](),
        ),
      );
    },
  };
}

const DEFAULT_PUSH_NOTIFICATION_TIMEOUT_MS = 5_000;
const PUSH_NOTIFICATION_TOKEN_HEADER = 'X-A2A-Notification-Token';

function formatPushUrlForLog(url: unknown): string {
  if (typeof url !== 'string') {
    return '<invalid URL>';
  }
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return parsed.protocol;
    }
    return parsed.origin;
  } catch {
    return '<invalid URL>';
  }
}

/**
 * Push notification sender that validates webhook targets against SSRF and
 * refuses HTTP redirects before posting task updates.
 *
 * Pre-flight DNS validation with `globalThis.fetch` does not pin the resolved
 * IP on the socket, leaving a residual DNS-rebinding TOCTOU window between
 * validation and connect.
 */
class SafePushNotificationSender implements PushNotificationSender {
  private readonly notificationChain = new Map<string, Promise<void>>();

  constructor(private readonly pushConfigStore: PushNotificationStore) {}

  async send(task: Task): Promise<void> {
    const loadSnapshotPromise: Promise<PushNotificationConfig[] | undefined> =
      (async () => {
        try {
          const pushConfigs = await this.pushConfigStore.load(task.id);
          if (!Array.isArray(pushConfigs) || pushConfigs.length === 0) {
            return undefined;
          }
          return [...pushConfigs];
        } catch (err: unknown) {
          logger.warn(
            `Failed to load push notification configs for task '${task.id}': ${getErrorMessage(err)}`,
          );
          return undefined;
        }
      })();

    const previous = this.notificationChain.get(task.id);
    const batchPromise = (async () => {
      if (previous) {
        await previous.catch(() => {});
      }
      const configsToSend = await loadSnapshotPromise;
      if (!configsToSend) {
        return;
      }
      await Promise.allSettled(
        configsToSend.map((config) => this.sendToConfig(task, config)),
      );
    })().catch((err: unknown) => {
      logger.warn(
        `Unexpected error dispatching push notifications for task '${task.id}': ${getErrorMessage(err)}`,
      );
    });

    this.notificationChain.set(task.id, batchPromise);
    try {
      await batchPromise;
    } finally {
      if (this.notificationChain.get(task.id) === batchPromise) {
        this.notificationChain.delete(task.id);
      }
    }
  }

  private async sendToConfig(
    task: Task,
    pushConfig: PushNotificationConfig,
  ): Promise<void> {
    const safeUrl = formatPushUrlForLog(pushConfig?.url);
    try {
      const validatedUrl = await assertSafeOutboundUrl(pushConfig?.url);
      const headers: Record<string, string> = {
        'Content-Type': 'application/json',
      };
      if (
        pushConfig.token !== undefined &&
        pushConfig.token !== null &&
        pushConfig.token !== ''
      ) {
        assertSafeHeaderValue(pushConfig.token, PUSH_NOTIFICATION_TOKEN_HEADER);
        headers[PUSH_NOTIFICATION_TOKEN_HEADER] = pushConfig.token;
      }

      const response = await globalThis.fetch(validatedUrl.toString(), {
        method: 'POST',
        headers,
        body: JSON.stringify(task),
        redirect: 'error',
        signal: AbortSignal.timeout(DEFAULT_PUSH_NOTIFICATION_TIMEOUT_MS),
      });
      try {
        await response.body?.cancel?.();
      } catch {
        // Ignore body cancellation failures after checking status.
      }

      if (!response.ok) {
        logger.warn(
          `Push notification failed for task '${task.id}' to '${safeUrl}': HTTP ${response.status}`,
        );
        return;
      }
      logger.debug(
        `Push notification sent for task '${task.id}' to '${safeUrl}'.`,
      );
    } catch (err: unknown) {
      logger.warn(
        `Blocked or failed push notification for task '${task.id}' to '${safeUrl}': ${getErrorMessage(err)}`,
      );
    }
  }
}

/**
 * A2A `DefaultRequestHandler` extension that preserves request-level metadata
 * (`params.metadata`) in `AsyncLocalStorage` across agent executions and
 * installs an SSRF-checked default `PushNotificationSender` (backed by
 * `pushNotificationStore` or a new `InMemoryPushNotificationStore`) whenever
 * `agentCard.capabilities?.pushNotifications` is truthy and
 * `pushNotificationSender` is omitted.
 */
export class AdkDefaultRequestHandler extends DefaultRequestHandler {
  constructor(
    agentCard: AgentCard,
    taskStore: TaskStore,
    agentExecutor: AgentExecutor,
    eventBusManager?: ExecutionEventBusManager,
    pushNotificationStore?: PushNotificationStore,
    pushNotificationSender?: PushNotificationSender,
    extendedAgentCardProvider?: AgentCard | ExtendedAgentCardProvider,
  ) {
    let resolvedPushStore = pushNotificationStore;
    let resolvedPushSender = pushNotificationSender;
    if (
      Boolean(agentCard?.capabilities?.pushNotifications) &&
      !resolvedPushSender
    ) {
      resolvedPushStore =
        resolvedPushStore ?? new InMemoryPushNotificationStore();
      resolvedPushSender = new SafePushNotificationSender(resolvedPushStore);
    }

    super(
      agentCard,
      taskStore,
      agentExecutor,
      eventBusManager,
      resolvedPushStore,
      resolvedPushSender,
      extendedAgentCardProvider,
    );
  }

  override sendMessage(
    params: MessageSendParams,
    context?: ServerCallContext,
  ): Promise<Message | Task> {
    const entry: RequestMetadataEntry = {
      messageId: params.message?.messageId,
      metadata: params.metadata,
    };
    return requestMetadataStorage.run(entry, () =>
      super.sendMessage(params, context),
    );
  }

  override sendMessageStream(
    params: MessageSendParams,
    context?: ServerCallContext,
  ): AsyncGenerator<
    Message | Task | TaskStatusUpdateEvent | TaskArtifactUpdateEvent,
    void,
    undefined
  > {
    const entry: RequestMetadataEntry = {
      messageId: params.message?.messageId,
      metadata: params.metadata,
    };
    const stream = requestMetadataStorage.run(entry, () =>
      super.sendMessageStream(params, context),
    );
    return bindMetadataToAsyncGenerator(entry, stream);
  }
}
