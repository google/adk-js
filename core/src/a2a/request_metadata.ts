/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  Message,
  MessageSendParams,
  Task,
  TaskArtifactUpdateEvent,
  TaskStatusUpdateEvent,
} from '@a2a-js/sdk';
import {
  DefaultRequestHandler,
  RequestContext,
  ServerCallContext,
} from '@a2a-js/sdk/server';
import {AsyncLocalStorage} from 'node:async_hooks';

interface RequestContextWithRequest extends RequestContext {
  request?: {
    metadata?: Record<string, unknown>;
  };
}

/**
 * Request-scoped metadata storage for A2A request metadata propagation.
 * Bridges SDK versions (such as 0.3.x) where DefaultRequestHandler does not attach
 * params.metadata to RequestContext, while SDK >= 1.0.0 provides ctx.request.metadata natively.
 */
const requestMetadataStorage = new AsyncLocalStorage<
  Record<string, unknown> | undefined
>();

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
  return requestMetadataStorage.getStore();
}

/**
 * A2A DefaultRequestHandler extension that preserves request-level metadata (`params.metadata`)
 * across agent executions regardless of @a2a-js/sdk version.
 */
export class AdkDefaultRequestHandler extends DefaultRequestHandler {
  override async sendMessage(
    params: MessageSendParams,
    context?: ServerCallContext,
  ): Promise<Message | Task> {
    return await requestMetadataStorage.run(params.metadata, () =>
      super.sendMessage(params, context),
    );
  }

  override async *sendMessageStream(
    params: MessageSendParams,
    context?: ServerCallContext,
  ): AsyncGenerator<
    Message | Task | TaskStatusUpdateEvent | TaskArtifactUpdateEvent,
    void,
    undefined
  > {
    const metadata = params.metadata;
    const stream = requestMetadataStorage.run(metadata, () =>
      super.sendMessageStream(params, context),
    );
    const iterator = requestMetadataStorage.run(metadata, () =>
      stream[Symbol.asyncIterator](),
    );

    let completed = false;
    let hasPrimaryError = false;
    try {
      let step = await requestMetadataStorage.run(metadata, () =>
        iterator.next(),
      );
      while (!step.done) {
        let consumerThrew = false;
        let thrown: unknown;
        try {
          yield step.value;
        } catch (err: unknown) {
          consumerThrew = true;
          thrown = err;
        }

        if (consumerThrew) {
          const throwFn = iterator.throw;
          if (typeof throwFn !== 'function') {
            throw thrown;
          }
          step = await requestMetadataStorage.run(metadata, () =>
            throwFn.call(iterator, thrown),
          );
        } else {
          step = await requestMetadataStorage.run(metadata, () =>
            iterator.next(),
          );
        }
      }
      completed = true;
    } catch (err: unknown) {
      hasPrimaryError = true;
      throw err;
    } finally {
      const returnFn = iterator.return;
      if (!completed && typeof returnFn === 'function') {
        if (hasPrimaryError) {
          try {
            await requestMetadataStorage.run(metadata, () =>
              returnFn.call(iterator),
            );
          } catch {
            // Preserve the primary error thrown from the stream body.
          }
        } else {
          await requestMetadataStorage.run(metadata, () =>
            returnFn.call(iterator),
          );
        }
      }
    }
  }
}
