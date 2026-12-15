/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import type {RequestContext} from '@a2a-js/sdk/server';
import type {Content} from '@google/genai';
import type {RunConfig} from '../agents/run_config.js';
import {isJsonObject} from '../utils/json_utils.js';
import {
  type A2APartToGenAIPartConverter,
  toGenAIContent,
  toGenAIPart,
} from './part_converter_utils.js';
import {getA2aRequestMetadata} from './request_metadata.js';

/** Key under `RunConfig.customMetadata` holding incoming A2A request metadata. */
export const A2A_METADATA_KEY = 'a2a_metadata';

/**
 * Structured arguments produced from an A2A request for running an ADK agent.
 */
export interface AgentRunRequest {
  /** User identifier associated with the target session. */
  userId?: string;
  /** Session identifier to resume or create; omit to allocate a new session. */
  sessionId?: string;
  /** Invocation identifier used to resume an interrupted invocation. */
  invocationId?: string;
  /** Converted user message `Content` passed to the ADK runner. */
  newMessage?: Content;
  /** Initial state changes applied when starting the ADK invocation. */
  stateDelta?: Record<string, unknown>;
  /** {@link RunConfig} overrides applied to the ADK invocation. */
  runConfig?: RunConfig;
}

/**
 * Converts an incoming A2A `RequestContext` into an {@link AgentRunRequest} for
 * the ADK runner.
 */
export type A2ARequestToAgentRunRequestConverter = (
  request: RequestContext,
  partConverter: A2APartToGenAIPartConverter,
) => AgentRunRequest;

/**
 * Returns the ADK user ID to run this request as.
 *
 * The user ID scopes the session, `user:`-prefixed state, artifacts and
 * memory, so it is taken only from a principal the A2A server authenticated.
 * The name on an unauthenticated principal is a claim the caller made rather
 * than one the server checked, so it is ignored and the conversation is used as
 * an anonymous identity instead.
 *
 * @param ctx The A2A request context.
 * @param onIgnoredUserName Called when the caller is unauthenticated but
 *     carries a user name that was ignored.
 * @internal
 */
export function resolveA2aUserId(
  ctx: RequestContext,
  onIgnoredUserName?: () => void,
): string {
  const user = ctx.context?.user;
  if (user && user.userName) {
    if (user.isAuthenticated) {
      return user.userName;
    }
    onIgnoredUserName?.();
  }

  return `A2A_USER_${ctx.contextId}`;
}

/**
 * Default converter that maps an A2A `RequestContext` into an
 * {@link AgentRunRequest}.
 *
 * @param request - The incoming A2A request context.
 * @param partConverter - Converter from an A2A `Part` to one or more GenAI
 *   `Part` values. Defaults to {@link toGenAIPart}.
 * @returns An {@link AgentRunRequest} ready to pass to the ADK runner.
 * @throws {Error} If `request.userMessage` is missing.
 */
export function convertA2ARequestToAgentRunRequest(
  request: RequestContext,
  partConverter: A2APartToGenAIPartConverter = toGenAIPart,
): AgentRunRequest {
  if (!request.userMessage) {
    throw new Error('Request userMessage is required.');
  }

  const rawMetadata = getA2aRequestMetadata(request);
  const a2aMetadata =
    isJsonObject(rawMetadata) && Object.keys(rawMetadata).length > 0
      ? rawMetadata
      : undefined;
  return {
    userId: resolveA2aUserId(request),
    sessionId: request.contextId,
    newMessage: toGenAIContent(request.userMessage, partConverter),
    runConfig: a2aMetadata
      ? {
          a2aMetadata,
          customMetadata: {[A2A_METADATA_KEY]: {...a2aMetadata}},
        }
      : {},
  };
}
