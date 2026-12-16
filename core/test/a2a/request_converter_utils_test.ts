/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import type {Part as A2APart, Message} from '@a2a-js/sdk';
import {RequestContext, ServerCallContext, User} from '@a2a-js/sdk/server';
import {
  type A2APartToGenAIPartConverter,
  type A2ARequestToAgentRunRequestConverter,
  A2A_METADATA_KEY,
  type AgentRunRequest,
  convertA2ARequestToAgentRunRequest,
  toGenAIPart,
} from '@google/adk';
import {afterEach, describe, expect, it, vi} from 'vitest';
import {logger} from '../../src/utils/logger.js';

function createMessage(parts: A2APart[]): Message {
  return {
    kind: 'message',
    messageId: 'msg-1',
    role: 'user',
    parts,
  };
}

function createRequestContext({
  parts = [{kind: 'text', text: 'hello'}],
  contextId = 'context-1',
  taskId = 'task-1',
  user,
  metadata,
  userMessage,
}: {
  parts?: A2APart[];
  contextId?: string;
  taskId?: string;
  user?: User;
  metadata?: unknown;
  userMessage?: Message;
} = {}): RequestContext {
  const message = userMessage ?? createMessage(parts);
  const callContext = user ? new ServerCallContext(undefined, user) : undefined;
  const ctx = new RequestContext(
    message,
    taskId,
    contextId,
    undefined,
    undefined,
    callContext,
  );
  if (metadata !== undefined) {
    Object.assign(ctx, {request: {metadata}});
  }
  return ctx;
}

describe('request_converter_utils', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  describe('convertA2ARequestToAgentRunRequest', () => {
    it('converts a request with an authenticated user, custom partConverter, and request metadata', () => {
      const customPartConverter = vi.fn<A2APartToGenAIPartConverter>((part) => {
        if (part.kind === 'text' && part.text === 'skip') {
          return undefined;
        }
        if (part.kind === 'text' && part.text === 'expand') {
          return [{text: 'first'}, {text: 'second'}];
        }
        return {text: part.kind === 'text' ? `custom:${part.text}` : ''};
      });
      const converter: A2ARequestToAgentRunRequestConverter =
        convertA2ARequestToAgentRunRequest;
      const request = createRequestContext({
        contextId: 'test-context-123',
        user: {isAuthenticated: true, userName: 'authUser'},
        parts: [
          {kind: 'text', text: 'one'},
          {kind: 'text', text: 'skip'},
          {kind: 'text', text: 'expand'},
        ],
        metadata: {traceId: 'trace-1'},
      });

      const result: AgentRunRequest = converter(request, customPartConverter);

      expect(result).toEqual({
        userId: 'authUser',
        sessionId: 'test-context-123',
        newMessage: {
          role: 'user',
          parts: [{text: 'custom:one'}, {text: 'first'}, {text: 'second'}],
        },
        runConfig: {
          a2aMetadata: {traceId: 'trace-1'},
          customMetadata: {[A2A_METADATA_KEY]: {traceId: 'trace-1'}},
        },
      });
      expect(A2A_METADATA_KEY).toBe('a2a_metadata');
      expect(result.runConfig?.customMetadata?.[A2A_METADATA_KEY]).not.toBe(
        result.runConfig?.a2aMetadata,
      );
      expect(customPartConverter).toHaveBeenCalledTimes(3);
    });

    it('throws when request userMessage is missing', () => {
      const request = createRequestContext({
        contextId: 'ctx-1',
        taskId: 'task-1',
      });
      Object.defineProperty(request, 'userMessage', {
        value: undefined,
        configurable: true,
      });

      expect(() => convertA2ARequestToAgentRunRequest(request)).toThrow(
        'Request userMessage is required.',
      );
    });

    it('handles empty parts without invoking partConverter', () => {
      const partConverter = vi.fn<A2APartToGenAIPartConverter>(toGenAIPart);
      const request = createRequestContext({
        contextId: 'test-context-123',
        parts: [],
      });

      const result = convertA2ARequestToAgentRunRequest(request, partConverter);

      expect(result).toEqual({
        userId: 'A2A_USER_test-context-123',
        sessionId: 'test-context-123',
        newMessage: {role: 'user', parts: []},
        runConfig: {},
      });
      expect(partConverter).not.toHaveBeenCalled();
    });

    it('handles undefined contextId cleanly', () => {
      const request = createRequestContext({
        parts: [{kind: 'text', text: 'hello'}],
      });
      Object.defineProperty(request, 'contextId', {
        value: undefined,
        configurable: true,
      });

      const result = convertA2ARequestToAgentRunRequest(request);

      expect(result).toEqual({
        userId: 'A2A_USER_undefined',
        sessionId: undefined,
        newMessage: {role: 'user', parts: [{text: 'hello', thought: false}]},
        runConfig: {},
      });
    });

    it('falls back to A2A_USER_<contextId> when call context is absent', () => {
      const request = createRequestContext({
        contextId: 'session-123',
        parts: [{kind: 'text', text: 'hello'}],
      });

      const result = convertA2ARequestToAgentRunRequest(request);

      expect(result).toEqual({
        userId: 'A2A_USER_session-123',
        sessionId: 'session-123',
        newMessage: {role: 'user', parts: [{text: 'hello', thought: false}]},
        runConfig: {},
      });
    });

    it('ignores an unauthenticated userName without logging', () => {
      const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => {});
      const request = createRequestContext({
        contextId: 'session-unauth',
        user: {isAuthenticated: false, userName: 'spoofed@example.com'},
      });

      const result = convertA2ARequestToAgentRunRequest(request);

      expect(result.userId).toBe('A2A_USER_session-unauth');
      expect(warnSpy).not.toHaveBeenCalled();
    });

    it.each([
      {label: 'empty object', metadata: {}},
      {label: 'null', metadata: null},
      {label: 'array', metadata: ['invalid']},
      {label: 'string scalar', metadata: 'not-an-object'},
    ])('omits $label request metadata from runConfig', ({metadata}) => {
      const request = createRequestContext({
        contextId: 'ctx-meta',
        metadata,
      });

      const result = convertA2ARequestToAgentRunRequest(request);

      expect(result.runConfig).toEqual({});
    });

    it('converts requests end-to-end with the default part converter for authenticated and fallback users', () => {
      const authRequest = createRequestContext({
        contextId: 'my-session',
        user: {isAuthenticated: true, userName: 'authUser'},
        parts: [{kind: 'text', text: 'authenticated ping'}],
      });
      const fallbackRequest = createRequestContext({
        contextId: 'test-session-456',
        parts: [{kind: 'text', text: 'anonymous ping'}],
      });

      expect(convertA2ARequestToAgentRunRequest(authRequest)).toEqual({
        userId: 'authUser',
        sessionId: 'my-session',
        newMessage: {
          role: 'user',
          parts: [{text: 'authenticated ping', thought: false}],
        },
        runConfig: {},
      });

      expect(convertA2ARequestToAgentRunRequest(fallbackRequest)).toEqual({
        userId: 'A2A_USER_test-session-456',
        sessionId: 'test-session-456',
        newMessage: {
          role: 'user',
          parts: [{text: 'anonymous ping', thought: false}],
        },
        runConfig: {},
      });
    });
  });
});
