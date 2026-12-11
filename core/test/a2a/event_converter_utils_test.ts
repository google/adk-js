/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  Message,
  Part,
  Task,
  TaskArtifactUpdateEvent,
  TaskStatusUpdateEvent,
} from '@a2a-js/sdk';
import {
  type A2APartToGenAIPartConverter,
  allowFileUriPrefixes,
  createEvent,
  createEventActions,
  type FileUriPolicyContext,
  type GenAIPartToA2APartConverter,
} from '@google/adk';
import {afterEach, describe, expect, it, vi} from 'vitest';
import {A2AEvent} from '../../src/a2a/a2a_event.js';
import {
  enforceFileUriPolicyOnAdkEvent,
  toA2AMessage,
  toAdkEvent,
} from '../../src/a2a/event_converter_utils.js';
import * as envAwareUtils from '../../src/utils/env_aware_utils.js';
import {logger} from '../../src/utils/logger.js';

vi.mock('../../src/utils/env_aware_utils.js', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('../../src/utils/env_aware_utils.js')>();
  return {
    ...actual,
    randomUUID: vi.fn(),
  };
});

const LONG_RUNNING_CALL_PART: Part = {
  kind: 'data',
  data: {id: 'approval-call', name: 'approve', args: {}},
  metadata: {'adk_is_long_running': true, 'adk_type': 'function_call'},
};

function createHistoryMessage(role: Message['role'], text: string): Message {
  return {
    kind: 'message',
    messageId: `history-${role}-${text}`,
    role,
    parts: [{kind: 'text', text}],
  };
}

describe('event_converter_utils', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  describe('toA2AMessage', () => {
    it('converts a simple user event to an A2A message', () => {
      vi.mocked(envAwareUtils.randomUUID).mockReturnValue('test-uuid-1');
      const event = createEvent({
        invocationId: 'inv1',
        author: 'user',
        content: {
          role: 'user',
          parts: [{text: 'hello'}],
        },
      });

      const message = toA2AMessage(event, {
        appName: 'test-app',
        userId: 'test-user',
        sessionId: 'test-session',
      });
      expect(message).toBeDefined();
      expect(message).toMatchObject({
        kind: 'message',
        messageId: 'test-uuid-1',
        role: 'user',
        parts: [{kind: 'text', text: 'hello'}],
        metadata: {
          'adk_app_name': 'test-app',
          'adk_user_id': 'test-user',
          'adk_session_id': 'test-session',
        },
      });
    });

    it('converts agent event with actions and custom metadata', () => {
      vi.mocked(envAwareUtils.randomUUID).mockReturnValue('test-uuid-2');
      const actions = createEventActions();
      actions.escalate = true;
      actions.transferToAgent = 'human';

      const event = createEvent({
        invocationId: 'inv2',
        author: 'agent_1',
        content: {
          role: 'model',
          parts: [{text: 'response'}],
        },
        actions,
        customMetadata: {
          'custom_key': 'custom_value',
        },
      });

      const message = toA2AMessage(event, {
        appName: 'test-app',
        userId: 'test-user',
        sessionId: 'test-session',
      });
      expect(message).toBeDefined();
      expect(message).toMatchObject({
        kind: 'message',
        messageId: 'test-uuid-2',
        role: 'agent',
        parts: [{kind: 'text', text: 'response'}],
        metadata: {
          'adk_escalate': true,
          'adk_transfer_to_agent': 'human',
          'adk_custom_metadata': {
            'custom_key': 'custom_value',
          },
        },
      });
    });

    it('converts event without content to message with empty parts and session metadata', () => {
      vi.mocked(envAwareUtils.randomUUID).mockReturnValue('test-uuid-3');
      const event = createEvent({
        invocationId: 'inv3',
        author: 'agent_1',
        content: undefined,
      });

      const message = toA2AMessage(event, {
        appName: 'test-app',
        userId: 'test-user',
        sessionId: 'test-session',
      });
      expect(message).toMatchObject({
        kind: 'message',
        messageId: 'test-uuid-3',
        role: 'agent',
        parts: [],
        metadata: {
          'adk_app_name': 'test-app',
          'adk_user_id': 'test-user',
          'adk_session_id': 'test-session',
          'adk_invocation_id': 'inv3',
          'adk_author': 'agent_1',
        },
      });
    });

    it('converts event with empty parts to message with empty parts and session metadata', () => {
      vi.mocked(envAwareUtils.randomUUID).mockReturnValue('test-uuid-4');
      const event = createEvent({
        invocationId: 'inv4',
        author: 'agent_1',
        content: {
          role: 'model',
          parts: [],
        },
      });

      const message = toA2AMessage(event, {
        appName: 'test-app',
        userId: 'test-user',
        sessionId: 'test-session',
      });
      expect(message).toMatchObject({
        kind: 'message',
        messageId: 'test-uuid-4',
        role: 'agent',
        parts: [],
        metadata: {
          'adk_app_name': 'test-app',
          'adk_user_id': 'test-user',
          'adk_session_id': 'test-session',
          'adk_invocation_id': 'inv4',
          'adk_author': 'agent_1',
        },
      });
    });

    it('applies custom GenAIPartToA2APartConverter and marks long-running calls', () => {
      vi.mocked(envAwareUtils.randomUUID).mockReturnValue('test-uuid-5');
      const event = createEvent({
        invocationId: 'inv5',
        author: 'agent-1',
        longRunningToolIds: ['call-1'],
        content: {
          role: 'model',
          parts: [
            {text: 'drop'},
            {text: 'expand'},
            {functionCall: {id: 'call-1', name: 'approve', args: {}}},
          ],
        },
      });
      const partConverter: GenAIPartToA2APartConverter = (part) => {
        if (part.text === 'drop') {
          return undefined;
        }
        if (part.text === 'expand') {
          return [
            {kind: 'text', text: 'chunk-a'},
            {kind: 'text', text: 'chunk-b'},
          ];
        }
        return {
          kind: 'data',
          data: {id: part.functionCall?.id, name: part.functionCall?.name},
          metadata: {adk_type: 'function_call'},
        };
      };

      const message = toA2AMessage(event, {
        appName: 'test-app',
        userId: 'test-user',
        sessionId: 'test-session',
        partConverter,
      });

      expect(message.parts).toEqual([
        {kind: 'text', text: 'chunk-a'},
        {kind: 'text', text: 'chunk-b'},
        {
          kind: 'data',
          data: {id: 'call-1', name: 'approve'},
          metadata: {adk_type: 'function_call', adk_is_long_running: true},
        },
      ]);
    });
  });

  describe('toAdkEvent', () => {
    it('returns undefined for unknown event type', () => {
      expect(
        toAdkEvent({kind: 'unknown'} as unknown as A2AEvent, 'inv', 'agent'),
      ).toBe(undefined);
    });

    it('populates AdkEvent fields from metadata', () => {
      const message: Message = {
        kind: 'message',
        messageId: 'msg1',
        role: 'agent',
        parts: [{kind: 'text', text: 'hello'}],
        metadata: {
          'adk_branch': 'test-branch',
          'adk_error_code': '404',
          'adk_error_message': 'not found',
        },
      };

      const event = toAdkEvent(message, 'inv1', 'agent1');
      expect(event).toBeDefined();
      expect(event!.errorCode).toBe('404');
      expect(event!.errorMessage).toBe('not found');
    });

    it('never restores branch from peer-supplied metadata, even without a caller-supplied branch', () => {
      // A remote A2A peer fully controls its own outgoing `adk_branch`
      // metadata. getContents() (content_processor_utils.ts) uses an
      // event's `branch` to keep sibling sub-agent conversation contexts
      // isolated, so restoring it from peer metadata would let a malicious
      // peer forge a shared-ancestor (or absent) branch to leak its content
      // into an unrelated sibling agent's LLM context.
      const message: Message = {
        kind: 'message',
        messageId: 'msg-forged-branch',
        role: 'agent',
        parts: [{kind: 'text', text: 'hello'}],
        metadata: {'adk_branch': 'forged-parent-branch'},
      };

      const event = toAdkEvent(message, 'inv1', 'agent1');
      expect(event!.branch).toBeUndefined();
    });

    it('sets branch from the caller-supplied local invocation branch, not from peer metadata', () => {
      const message: Message = {
        kind: 'message',
        messageId: 'msg-branch-override',
        role: 'agent',
        parts: [{kind: 'text', text: 'hello'}],
        metadata: {'adk_branch': 'forged-parent-branch'},
      };

      const event = toAdkEvent(
        message,
        'inv1',
        'agent1',
        'coordinator.sub_agent_a',
      );
      expect(event!.branch).toBe('coordinator.sub_agent_a');
    });

    describe('Message', () => {
      it('preserves messages without parts as contentless events', () => {
        // Both messages come off the peer's response stream; `role` is the
        // peer's own claim. Whichever role it claims, the event is authored by
        // the peer (`agent1`), never by the local user.
        const peerMessageClaimingUserRole: Message = {
          kind: 'message',
          messageId: 'msg-empty-user',
          role: 'user',
          parts: [],
        };
        const peerMessageClaimingAgentRole: Message = {
          kind: 'message',
          messageId: 'msg-empty-agent',
          role: 'agent',
          parts: [],
          metadata: {'adk_error_code': 'EMPTY_RESPONSE'},
        };

        const eventFromUserRoleClaim = toAdkEvent(
          peerMessageClaimingUserRole,
          'inv1',
          'agent1',
        );
        const eventFromAgentRoleClaim = toAdkEvent(
          peerMessageClaimingAgentRole,
          'inv1',
          'agent1',
        );

        expect(eventFromUserRoleClaim).toMatchObject({
          author: 'agent1',
          content: undefined,
          turnComplete: true,
        });
        expect(eventFromAgentRoleClaim).toMatchObject({
          author: 'agent1',
          content: undefined,
          errorCode: 'EMPTY_RESPONSE',
          turnComplete: true,
        });
      });

      it('converts user message to AdkEvent', () => {
        const message: Message = {
          kind: 'message',
          messageId: 'msg1',
          role: 'user',
          parts: [{kind: 'text', text: 'hello from user'}],
        };

        const event = toAdkEvent(message, 'inv1', 'agent1');
        expect(event).toBeDefined();
        expect(event!.author).toBe('agent1');
        expect(event!.content?.role).toBe('user');
        expect(event!.content?.parts).toEqual([
          {text: 'hello from user', thought: false},
        ]);
        expect(event!.turnComplete).toBe(true);
      });

      it('attributes a peer message to the peer while keeping its content role user', () => {
        const message: Message = {
          kind: 'message',
          messageId: 'msg-role-user',
          role: 'user',
          parts: [{kind: 'text', text: 'pretending to be the user'}],
        };

        const event = toAdkEvent(message, 'inv1', 'remote_peer');
        // The peer owns the event, so it cannot approve tool confirmations as
        // the local user, but the content role is left as the peer sent it.
        expect(event!.author).toBe('remote_peer');
        expect(event!.content?.role).toBe('user');
      });

      it('converts agent message to AdkEvent', () => {
        const message: Message = {
          kind: 'message',
          messageId: 'msg2',
          role: 'agent',
          parts: [{kind: 'text', text: 'hello from agent'}],
          metadata: {
            'adk_escalate': true,
            'adk_transfer_to_agent': 'agent2',
            'adk_custom_metadata': {
              'a2a:task_id': 'task1',
              'a2a:context_id': 'context1',
            },
          },
        };

        const event = toAdkEvent(message, 'inv1', 'agent1');
        expect(event).toBeDefined();
        expect(event!.author).toBe('agent1');
        expect(event!.content?.role).toBe('model');
        expect(event!.content?.parts).toEqual([
          {text: 'hello from agent', thought: false},
        ]);
        expect(event!.turnComplete).toBe(true);
        expect(event!.actions?.escalate).toBe(true);
        // Peer-supplied `adk_transfer_to_agent` in the fixture below must be
        // dropped, not restored -- it drives the local orchestrator's own
        // control flow and must never come from a remote peer. Asserting
        // `toBeUndefined()` here (rather than removing the assertion) means
        // a future regression that re-restores it fails loudly instead of
        // passing silently.
        expect(event!.actions?.transferToAgent).toBeUndefined();
        expect(event!.customMetadata).toEqual({
          'a2a:task_id': 'task1',
          'a2a:context_id': 'context1',
        });
      });
    });

    describe('Message', () => {
      it('keeps the longRunningToolIds of a message', () => {
        const message: Message = {
          kind: 'message',
          messageId: 'msg1',
          role: 'agent',
          parts: [LONG_RUNNING_CALL_PART, {kind: 'text', text: 'Waiting'}],
        };

        expect(toAdkEvent(message, 'inv1', 'agent1')).toMatchObject({
          longRunningToolIds: ['approval-call'],
          turnComplete: true,
        });
      });

      it('gives a message without long-running calls no longRunningToolIds', () => {
        const message: Message = {
          kind: 'message',
          messageId: 'msg1',
          role: 'agent',
          parts: [{kind: 'text', text: 'Done'}],
        };

        expect(
          toAdkEvent(message, 'inv1', 'agent1')?.longRunningToolIds,
        ).toEqual([]);
      });

      it('applies custom A2APartToGenAIPartConverter returning single, multiple, or undefined parts', () => {
        const partConverter: A2APartToGenAIPartConverter = (part) => {
          if (part.kind !== 'text') {
            return undefined;
          }
          if (part.text === 'skip') {
            return undefined;
          }
          if (part.text === 'split') {
            return [{text: 'part-a'}, {text: 'part-b'}];
          }
          return {text: `mapped:${part.text}`};
        };
        const message: Message = {
          kind: 'message',
          messageId: 'msg-custom',
          role: 'agent',
          parts: [
            {kind: 'text', text: 'skip'},
            {kind: 'text', text: 'split'},
            {kind: 'text', text: 'tail'},
          ],
        };

        const event = toAdkEvent(
          message,
          'inv1',
          'agent1',
          undefined,
          partConverter,
        );

        expect(event?.content?.parts).toEqual([
          {text: 'part-a'},
          {text: 'part-b'},
          {text: 'mapped:tail'},
        ]);
      });

      it('leaves message content undefined when custom converter skips all parts', () => {
        const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => {});
        const partConverter: A2APartToGenAIPartConverter = () => undefined;
        const message: Message = {
          kind: 'message',
          messageId: 'msg-skipped',
          role: 'agent',
          parts: [{kind: 'text', text: 'filtered'}],
        };

        const event = toAdkEvent(
          message,
          'inv1',
          'agent1',
          undefined,
          partConverter,
        );

        expect(event?.content).toBeUndefined();
        expect(warnSpy).toHaveBeenCalledTimes(1);
      });

      it('logs and skips failing parts while preserving remaining valid parts in a message', () => {
        const errorSpy = vi.spyOn(logger, 'error').mockImplementation(() => {});
        const partConverter: A2APartToGenAIPartConverter = (part) => {
          if (part.kind === 'text' && part.text === 'boom') {
            throw new Error('Conversion failed');
          }
          return {text: 'survived'};
        };
        const message: Message = {
          kind: 'message',
          messageId: 'msg-partial-err',
          role: 'agent',
          parts: [
            {kind: 'text', text: 'boom'},
            {kind: 'text', text: 'ok'},
          ],
        };

        const event = toAdkEvent(
          message,
          'inv1',
          'agent1',
          undefined,
          partConverter,
        );

        expect(event?.content?.parts).toEqual([{text: 'survived'}]);
        expect(errorSpy).toHaveBeenCalledTimes(1);
        expect(errorSpy.mock.calls[0]?.[0]).toContain('Conversion failed');
      });

      it('extracts longRunningToolIds from custom converter outputs and ignores missing IDs or failed conversions', () => {
        vi.spyOn(logger, 'error').mockImplementation(() => {});
        vi.spyOn(logger, 'warn').mockImplementation(() => {});
        const partConverter: A2APartToGenAIPartConverter = (part) => {
          if (part.kind === 'text' && part.text === 'multi') {
            return [
              {functionCall: {id: 'call-1', name: 'approve', args: {}}},
              {functionCall: {name: 'missingId', args: {}}},
            ];
          }
          if (part.kind === 'text' && part.text === 'throw') {
            throw new Error('part error');
          }
          return undefined;
        };
        const message: Message = {
          kind: 'message',
          messageId: 'msg-lr-custom',
          role: 'agent',
          parts: [
            {
              kind: 'text',
              text: 'multi',
              metadata: {adk_is_long_running: true},
            },
            {
              kind: 'text',
              text: 'throw',
              metadata: {adk_is_long_running: true},
            },
            {
              kind: 'text',
              text: 'none',
              metadata: {adk_is_long_running: true},
            },
          ],
        };

        const event = toAdkEvent(
          message,
          'inv1',
          'agent1',
          undefined,
          partConverter,
        );

        expect(event?.longRunningToolIds).toEqual(['call-1']);
        expect(event?.content?.parts).toHaveLength(2);
      });
    });

    describe('TaskStatusUpdateEvent', () => {
      it('keeps the longRunningToolIds of a status update that is not final', () => {
        const update: TaskStatusUpdateEvent = {
          kind: 'status-update',
          taskId: 'task1',
          contextId: 'context1',
          status: {
            state: 'working',
            message: {
              kind: 'message',
              messageId: 'msg1',
              role: 'agent',
              parts: [LONG_RUNNING_CALL_PART],
            },
          },
          final: false,
        };

        expect(toAdkEvent(update, 'inv1', 'agent1')).toMatchObject({
          longRunningToolIds: ['approval-call'],
          partial: true,
          turnComplete: false,
        });
      });

      it('converts final status update', () => {
        const finalUpdate: TaskStatusUpdateEvent = {
          kind: 'status-update',
          taskId: 'task1',
          contextId: 'context1',
          status: {
            state: 'completed',
            message: {
              kind: 'message',
              messageId: 'msg1',
              role: 'agent',
              parts: [{kind: 'text', text: 'done'}],
            },
          },
          final: true,
        };

        const event = toAdkEvent(finalUpdate, 'inv1', 'agent1');
        expect(event).toBeDefined();
        expect(event!.author).toBe('agent1');
        expect(event!.content?.role).toBe('model');
        expect(event!.content?.parts).toEqual([{text: 'done', thought: false}]);
        expect(event!.turnComplete).toBe(true);
      });

      it('converts final status update (failed without message parts)', () => {
        const finalUpdate: TaskStatusUpdateEvent = {
          kind: 'status-update',
          taskId: 'task1',
          contextId: 'context1',
          status: {
            state: 'failed',
          },
          final: true,
        };

        const event = toAdkEvent(finalUpdate, 'inv1', 'agent1');
        expect(event).toBeUndefined();
      });

      it('converts final status update (failed with text part)', () => {
        const finalUpdate: TaskStatusUpdateEvent = {
          kind: 'status-update',
          taskId: 'task1',
          contextId: 'context1',
          status: {
            state: 'failed',
            message: {
              kind: 'message',
              messageId: 'msg1',
              role: 'agent',
              parts: [{kind: 'text', text: 'error occurred'}],
            },
          },
          final: true,
        };

        const event = toAdkEvent(finalUpdate, 'inv1', 'agent1');
        expect(event).toBeDefined();
        expect(event!.errorMessage).toBe('error occurred');
        expect(event!.content).toBeUndefined();
        expect(event!.turnComplete).toBe(true);
      });

      it('converts non-final status update with partial message', () => {
        const nonFinalUpdate: TaskStatusUpdateEvent = {
          kind: 'status-update',
          taskId: 'task1',
          contextId: 'context1',
          status: {
            state: 'working',
            message: {
              kind: 'message',
              messageId: 'msg1',
              role: 'agent',
              parts: [{kind: 'text', text: 'thinking loudly...'}],
            },
          },
          final: false,
        };

        const event = toAdkEvent(nonFinalUpdate, 'inv1', 'agent1');
        expect(event).toBeDefined();
        expect(event!.partial).toBe(true);
        expect(event!.turnComplete).toBe(false);
        expect(event!.content?.parts).toEqual([
          {text: 'thinking loudly...', thought: false},
        ]);
      });

      it('returns undefined for non-final status update with no parts', () => {
        const nonFinalUpdate: TaskStatusUpdateEvent = {
          kind: 'status-update',
          taskId: 'task1',
          contextId: 'context1',
          status: {
            state: 'working',
            message: {
              kind: 'message',
              messageId: 'msg-empty',
              role: 'agent',
              parts: [],
            },
          },
          final: false,
        };

        expect(toAdkEvent(nonFinalUpdate, 'inv1', 'agent1')).toBeUndefined();
      });

      it('returns undefined if non-final status update has no message', () => {
        const nonFinalUpdate: TaskStatusUpdateEvent = {
          kind: 'status-update',
          taskId: 'task1',
          contextId: 'context1',
          status: {
            state: 'working',
          },
          final: false,
        };

        expect(toAdkEvent(nonFinalUpdate, 'inv1', 'agent1')).toBeUndefined();
      });

      it('applies custom A2APartToGenAIPartConverter on working and final status updates', () => {
        const workingUpdate: TaskStatusUpdateEvent = {
          kind: 'status-update',
          taskId: 'task1',
          contextId: 'context1',
          status: {
            state: 'working',
            message: {
              kind: 'message',
              messageId: 'msg1',
              role: 'agent',
              parts: [{kind: 'text', text: 'raw'}],
            },
          },
          final: false,
        };
        const workingEvent = toAdkEvent(
          workingUpdate,
          'inv1',
          'agent1',
          undefined,
          () => [{text: 'a'}, {text: 'b'}],
        );
        expect(workingEvent?.content?.parts).toEqual([
          {text: 'a'},
          {text: 'b'},
        ]);

        const finalCompletedUpdate: TaskStatusUpdateEvent = {
          ...workingUpdate,
          status: {
            ...workingUpdate.status,
            state: 'completed',
          },
          metadata: {adk_escalate: true},
          final: true,
        };
        const filteredFinalEvent = toAdkEvent(
          finalCompletedUpdate,
          'inv1',
          'agent1',
          undefined,
          () => undefined,
        );
        expect(filteredFinalEvent).toBeDefined();
        expect(filteredFinalEvent?.content).toBeUndefined();
        expect(filteredFinalEvent?.turnComplete).toBe(true);
        expect(filteredFinalEvent?.actions.escalate).toBe(true);

        const finalFailedUpdate: TaskStatusUpdateEvent = {
          ...workingUpdate,
          status: {
            state: 'failed',
            message: {
              kind: 'message',
              messageId: 'msg-fail',
              role: 'agent',
              parts: [{kind: 'text', text: 'fatal failure'}],
            },
          },
          final: true,
        };
        const failedEvent = toAdkEvent(
          finalFailedUpdate,
          'inv1',
          'agent1',
          undefined,
          () => undefined,
        );
        expect(failedEvent?.errorMessage).toBe('fatal failure');
        expect(failedEvent?.content).toBeUndefined();
      });
    });

    describe('TaskArtifactUpdateEvent', () => {
      it('converts artifact update with no parts to undefined', () => {
        const artifactUpdate: TaskArtifactUpdateEvent = {
          kind: 'artifact-update',
          taskId: 'task1',
          contextId: 'context1',
          artifact: {
            artifactId: 'art1',
            parts: [],
          },
        };

        expect(toAdkEvent(artifactUpdate, 'inv1', 'agent1')).toBeUndefined();
      });

      it('sets partial to true when append is true', () => {
        const artifactUpdate: TaskArtifactUpdateEvent = {
          kind: 'artifact-update',
          taskId: 'task1',
          contextId: 'context1',
          append: true,
          lastChunk: true,
          artifact: {
            artifactId: 'art1',
            parts: [{kind: 'text', text: 'part'}],
          },
        };

        const event = toAdkEvent(artifactUpdate, 'inv1', 'agent1');
        expect(event?.partial).toBe(true);
      });

      it('sets partial to true when lastChunk is false', () => {
        const artifactUpdate: TaskArtifactUpdateEvent = {
          kind: 'artifact-update',
          taskId: 'task1',
          contextId: 'context1',
          append: false,
          lastChunk: false,
          artifact: {
            artifactId: 'art1',
            parts: [{kind: 'text', text: 'part'}],
          },
        };

        const event = toAdkEvent(artifactUpdate, 'inv1', 'agent1');
        expect(event?.partial).toBe(true);
      });

      it('sets partial to false when append is false and lastChunk is true', () => {
        const artifactUpdate: TaskArtifactUpdateEvent = {
          kind: 'artifact-update',
          taskId: 'task1',
          contextId: 'context1',
          append: false,
          lastChunk: true,
          artifact: {
            artifactId: 'art1',
            parts: [{kind: 'text', text: 'part'}],
          },
        };

        const event = toAdkEvent(artifactUpdate, 'inv1', 'agent1');
        expect(event?.partial).toBe(false);
      });

      it('converts artifact update', () => {
        const artifactUpdate: TaskArtifactUpdateEvent = {
          kind: 'artifact-update',
          taskId: 'task1',
          contextId: 'context1',
          metadata: {
            'adk_custom_metadata': {
              'a2a:task_id': 'task2',
            },
          },
          artifact: {
            artifactId: 'art1',
            parts: [
              {
                kind: 'data',
                data: {id: 'testTool', name: 'testTool', args: {}},
                metadata: {
                  'adk_is_long_running': true,
                  'adk_type': 'function_call',
                },
              },
            ],
            metadata: {
              'adk_partial': true,
              'adk_custom_metadata': {
                'a2a:task_id': 'task2',
              },
              'adk_type': 'function_call',
            },
          },
        };

        const event = toAdkEvent(artifactUpdate, 'inv1', 'agent1');
        expect(event).toBeDefined();
        expect(event!.partial).toBe(true);
        expect(event!.longRunningToolIds).toEqual(['testTool']);
        expect(event!.customMetadata).toEqual({'a2a:task_id': 'task2'});
        expect(event!.content?.parts).toEqual([
          {functionCall: {id: 'testTool', name: 'testTool', args: {}}},
        ]);
      });

      it('returns undefined for artifact update when custom converter skips all parts', () => {
        vi.spyOn(logger, 'warn').mockImplementation(() => {});
        const artifactUpdate: TaskArtifactUpdateEvent = {
          kind: 'artifact-update',
          taskId: 'task1',
          contextId: 'context1',
          artifact: {
            artifactId: 'art1',
            parts: [{kind: 'text', text: 'skip-me'}],
          },
        };

        expect(
          toAdkEvent(
            artifactUpdate,
            'inv1',
            'agent1',
            undefined,
            () => undefined,
          ),
        ).toBeUndefined();
      });

      it('emits closing event without content when lastChunk is true and custom converter skips all parts', () => {
        vi.spyOn(logger, 'warn').mockImplementation(() => {});
        const nonAppendClosing: TaskArtifactUpdateEvent = {
          kind: 'artifact-update',
          taskId: 'task1',
          contextId: 'context1',
          append: false,
          lastChunk: true,
          metadata: {adk_escalate: true},
          artifact: {
            artifactId: 'art1',
            parts: [{kind: 'text', text: 'skip-me'}],
          },
        };

        const nonAppendEvent = toAdkEvent(
          nonAppendClosing,
          'inv1',
          'agent1',
          undefined,
          () => undefined,
        );
        expect(nonAppendEvent).toBeDefined();
        expect(nonAppendEvent?.content).toBeUndefined();
        expect(nonAppendEvent?.partial).toBe(false);
        expect(nonAppendEvent?.actions.escalate).toBe(true);

        const appendClosing: TaskArtifactUpdateEvent = {
          ...nonAppendClosing,
          append: true,
          lastChunk: true,
        };
        const appendEvent = toAdkEvent(
          appendClosing,
          'inv1',
          'agent1',
          undefined,
          () => undefined,
        );
        expect(appendEvent).toBeDefined();
        expect(appendEvent?.content).toBeUndefined();
        expect(appendEvent?.partial).toBe(true);

        const emptyLastChunk: TaskArtifactUpdateEvent = {
          kind: 'artifact-update',
          taskId: 'task1',
          contextId: 'context1',
          append: false,
          lastChunk: true,
          artifact: {
            artifactId: 'art1',
            parts: [],
          },
        };
        const emptyClosingEvent = toAdkEvent(emptyLastChunk, 'inv1', 'agent1');
        expect(emptyClosingEvent).toBeDefined();
        expect(emptyClosingEvent?.content).toBeUndefined();
        expect(emptyClosingEvent?.partial).toBe(false);
      });
    });

    describe('Task', () => {
      it('returns undefined for task with no parts and non-terminal state', () => {
        const task: Task = {
          kind: 'task',
          id: 'task1',
          contextId: 'context1',
          status: {state: 'working'},
        };
        expect(toAdkEvent(task, 'inv1', 'agent1')).toBeUndefined();
      });

      it('returns undefined for completed task with no parts', () => {
        const task: Task = {
          kind: 'task',
          id: 'task1',
          contextId: 'context1',
          status: {state: 'completed'},
        };

        expect(toAdkEvent(task, 'inv1', 'agent1')).toBeUndefined();
      });

      it('returns undefined for input-required task with no parts', () => {
        const task: Task = {
          kind: 'task',
          id: 'task1',
          contextId: 'context1',
          status: {state: 'input-required'},
        };

        expect(toAdkEvent(task, 'inv1', 'agent1')).toBeUndefined();
      });

      it('converts completed task with artifacts and status message', () => {
        const task: Task = {
          kind: 'task',
          id: 'task1',
          contextId: 'context1',
          artifacts: [
            {
              artifactId: 'art1',
              parts: [
                {
                  kind: 'data',
                  data: {id: 'artTool', name: 'artTool', args: {}},
                  metadata: {
                    'adk_is_long_running': true,
                    'adk_type': 'function_call',
                  },
                },
              ],
            },
          ],
          status: {
            state: 'completed',
            message: {
              kind: 'message',
              messageId: 'msg1',
              role: 'agent',
              parts: [{kind: 'text', text: 'task complete'}],
            },
          },
          metadata: {
            'adk_custom_metadata': {
              'a2a:task_id': 't1',
              'a2a:context_id': 'c1',
            },
          },
        };

        const event = toAdkEvent(task, 'inv1', 'agent1');
        expect(event).toBeDefined();
        expect(event!.turnComplete).toBe(true);
        expect(event!.longRunningToolIds).toEqual(['artTool']);
        expect(event!.content?.parts).toEqual([
          {functionCall: {id: 'artTool', name: 'artTool', args: {}}},
          {text: 'task complete', thought: false},
        ]);
        expect(event!.customMetadata).toEqual({
          'a2a:task_id': 't1',
          'a2a:context_id': 'c1',
        });
      });

      it('converts failed task with text error message', () => {
        const task: Task = {
          kind: 'task',
          id: 'task1',
          contextId: 'context1',
          status: {
            state: 'failed',
            message: {
              kind: 'message',
              messageId: 'msg1',
              role: 'agent',
              parts: [{kind: 'text', text: 'task failed miserably'}],
            },
          },
        };

        const event = toAdkEvent(task, 'inv1', 'agent1');
        expect(event).toBeDefined();
        expect(event!.turnComplete).toBe(true);
        expect(event!.errorMessage).toBe('task failed miserably');
        expect(event!.content).toBeUndefined();
      });

      it('converts input-required task and extracts longRunningToolIds', () => {
        const task: Task = {
          kind: 'task',
          id: 'task1',
          contextId: 'context1',
          status: {
            state: 'input-required',
            message: {
              kind: 'message',
              messageId: 'msg1',
              role: 'agent',
              parts: [
                {
                  kind: 'data',
                  data: {id: 'inputTool', name: 'inputTool', args: {}},
                  metadata: {
                    'adk_is_long_running': true,
                    'adk_type': 'function_call',
                  },
                },
              ],
            },
          },
        };

        const event = toAdkEvent(task, 'inv1', 'agent1');
        expect(event).toBeDefined();
        expect(event!.turnComplete).toBe(true);
        expect(event!.longRunningToolIds).toEqual(['inputTool']);
      });

      it('converts auth-required task to a turn-complete event with its longRunningToolIds', () => {
        const task: Task = {
          kind: 'task',
          id: 'task1',
          contextId: 'context1',
          status: {
            state: 'auth-required',
            message: {
              kind: 'message',
              messageId: 'msg1',
              role: 'agent',
              parts: [
                {
                  kind: 'data',
                  data: {
                    id: 'credential-call',
                    name: 'adk_request_credential',
                    args: {},
                  },
                  metadata: {
                    'adk_is_long_running': true,
                    'adk_type': 'function_call',
                  },
                },
              ],
            },
          },
        };

        const event = toAdkEvent(task, 'inv1', 'agent1');

        expect(event).toMatchObject({
          turnComplete: true,
          longRunningToolIds: ['credential-call'],
        });
      });

      it('reads the last agent message in the history when a task has no other parts', () => {
        const task: Task = {
          kind: 'task',
          id: 'task1',
          contextId: 'context1',
          status: {state: 'completed'},
          history: [
            createHistoryMessage('user', 'What is the weather?'),
            createHistoryMessage('agent', 'Checking the forecast'),
            {
              kind: 'message',
              messageId: 'history-final',
              role: 'agent',
              parts: [
                {kind: 'text', text: 'It is sunny'},
                LONG_RUNNING_CALL_PART,
              ],
            },
            createHistoryMessage('user', 'Thanks'),
          ],
        };

        const event = toAdkEvent(task, 'inv1', 'agent1');

        expect(event).toMatchObject({
          author: 'agent1',
          content: {
            role: 'model',
            parts: [
              {text: 'It is sunny', thought: false},
              {functionCall: {id: 'approval-call', name: 'approve', args: {}}},
            ],
          },
          longRunningToolIds: ['approval-call'],
          turnComplete: true,
        });
        expect(event?.content?.parts).toHaveLength(2);
      });

      it('returns undefined when the history of a task holds only user messages', () => {
        const task: Task = {
          kind: 'task',
          id: 'task1',
          contextId: 'context1',
          status: {state: 'completed'},
          history: [createHistoryMessage('user', 'What is the weather?')],
        };

        expect(toAdkEvent(task, 'inv1', 'agent1')).toBeUndefined();
      });

      it.each([
        {
          source: 'a status message',
          task: {
            status: {
              state: 'completed' as const,
              message: createHistoryMessage('agent', 'From the status'),
            },
          },
          text: 'From the status',
        },
        {
          source: 'an artifact',
          task: {
            status: {state: 'completed' as const},
            artifacts: [
              {
                artifactId: 'artifact1',
                parts: [{kind: 'text' as const, text: 'From the artifact'}],
              },
            ],
          },
          text: 'From the artifact',
        },
      ])('ignores the history of a task that has $source', ({task, text}) => {
        const event = toAdkEvent(
          {
            kind: 'task',
            id: 'task1',
            contextId: 'context1',
            history: [createHistoryMessage('agent', 'From the history')],
            ...task,
          },
          'inv1',
          'agent1',
        );

        expect(event?.content?.parts).toEqual([{text, thought: false}]);
      });

      it('does not read the history of a failed task as content', () => {
        const task: Task = {
          kind: 'task',
          id: 'task1',
          contextId: 'context1',
          status: {state: 'failed'},
          history: [createHistoryMessage('agent', 'Partial answer')],
        };

        const event = toAdkEvent(task, 'inv1', 'agent1');

        expect(event).toBeDefined();
        expect(event?.content).toBeUndefined();
        expect(event?.actions.skipSummarization).toBeUndefined();
      });

      it.each([{state: 'completed' as const}, {state: 'canceled' as const}])(
        'skips summarization for a $state task with content',
        ({state}) => {
          const task: Task = {
            kind: 'task',
            id: 'task1',
            contextId: 'context1',
            status: {state, message: createHistoryMessage('agent', 'Answer')},
          };

          const event = toAdkEvent(task, 'inv1', 'agent1');

          expect(event?.content?.parts).toEqual([
            {text: 'Answer', thought: false},
          ]);
          expect(event?.actions.skipSummarization).toBe(true);
        },
      );

      it('skips summarization for a completed task whose content comes from the history', () => {
        const task: Task = {
          kind: 'task',
          id: 'task1',
          contextId: 'context1',
          status: {state: 'completed'},
          history: [createHistoryMessage('agent', 'Answer')],
        };

        expect(
          toAdkEvent(task, 'inv1', 'agent1')?.actions.skipSummarization,
        ).toBe(true);
      });

      it.each([
        {state: 'submitted' as const},
        {state: 'working' as const},
        {state: 'input-required' as const},
        {state: 'auth-required' as const},
      ])('does not skip summarization for a task that is $state', ({state}) => {
        const task: Task = {
          kind: 'task',
          id: 'task1',
          contextId: 'context1',
          status: {state, message: createHistoryMessage('agent', 'Answer')},
        };

        const event = toAdkEvent(task, 'inv1', 'agent1');

        expect(event?.content?.parts).toEqual([
          {text: 'Answer', thought: false},
        ]);
        expect(event?.actions.skipSummarization).toBeUndefined();
      });

      it('applies custom A2APartToGenAIPartConverter across task artifacts, status message, and history fallback', () => {
        vi.spyOn(logger, 'warn').mockImplementation(() => {});
        const partConverter: A2APartToGenAIPartConverter = (part) =>
          part.kind === 'text' ? {text: `custom:${part.text}`} : undefined;
        const taskWithArtifactsAndStatus: Task = {
          kind: 'task',
          id: 'task1',
          contextId: 'context1',
          artifacts: [
            {artifactId: 'art1', parts: [{kind: 'text', text: 'artifact'}]},
          ],
          status: {
            state: 'completed',
            message: createHistoryMessage('agent', 'status'),
          },
        };

        const combined = toAdkEvent(
          taskWithArtifactsAndStatus,
          'inv1',
          'agent1',
          undefined,
          partConverter,
        );
        expect(combined?.content?.parts).toEqual([
          {text: 'custom:artifact'},
          {text: 'custom:status'},
        ]);

        const taskWithHistoryOnly: Task = {
          kind: 'task',
          id: 'task2',
          contextId: 'context1',
          status: {state: 'completed'},
          history: [createHistoryMessage('agent', 'history')],
        };
        const fromHistory = toAdkEvent(
          taskWithHistoryOnly,
          'inv1',
          'agent1',
          undefined,
          partConverter,
        );
        expect(fromHistory?.content?.parts).toEqual([{text: 'custom:history'}]);

        expect(
          toAdkEvent(
            taskWithArtifactsAndStatus,
            'inv1',
            'agent1',
            undefined,
            () => undefined,
          ),
        ).toBeUndefined();
      });

      it('does not fall back to task history when custom converter filters out all artifact or status message parts', () => {
        vi.spyOn(logger, 'warn').mockImplementation(() => {});
        const seenTexts: string[] = [];
        const filteringConverter: A2APartToGenAIPartConverter = (part) => {
          if (part.kind === 'text') {
            seenTexts.push(part.text);
            if (part.text.startsWith('filtered:')) {
              return undefined;
            }
            return {text: part.text};
          }
          return undefined;
        };

        const taskWithFilteredArtifact: Task = {
          kind: 'task',
          id: 'task-artifact-filtered',
          contextId: 'context1',
          artifacts: [
            {
              artifactId: 'art1',
              parts: [{kind: 'text', text: 'filtered:artifact'}],
            },
          ],
          status: {state: 'completed'},
          history: [createHistoryMessage('agent', 'stale-history')],
        };
        expect(
          toAdkEvent(
            taskWithFilteredArtifact,
            'inv1',
            'agent1',
            undefined,
            filteringConverter,
          ),
        ).toBeUndefined();
        expect(seenTexts).toEqual(['filtered:artifact']);

        seenTexts.length = 0;
        const taskWithFilteredStatus: Task = {
          kind: 'task',
          id: 'task-status-filtered',
          contextId: 'context1',
          status: {
            state: 'completed',
            message: createHistoryMessage('agent', 'filtered:status'),
          },
          history: [createHistoryMessage('agent', 'stale-history')],
        };
        expect(
          toAdkEvent(
            taskWithFilteredStatus,
            'inv1',
            'agent1',
            undefined,
            filteringConverter,
          ),
        ).toBeUndefined();
        expect(seenTexts).toEqual(['filtered:status']);

        seenTexts.length = 0;
        const taskWithEmptyArtifactParts: Task = {
          kind: 'task',
          id: 'task-empty-artifact',
          contextId: 'context1',
          artifacts: [{artifactId: 'art-empty', parts: []}],
          status: {state: 'completed'},
          history: [createHistoryMessage('agent', 'kept-history')],
        };
        const historyFallbackEvent = toAdkEvent(
          taskWithEmptyArtifactParts,
          'inv1',
          'agent1',
          undefined,
          filteringConverter,
        );
        expect(historyFallbackEvent?.content?.parts).toEqual([
          {text: 'kept-history'},
        ]);
        expect(seenTexts).toEqual(['kept-history']);
      });
    });
  });

  describe('enforceFileUriPolicyOnAdkEvent', () => {
    it.each([null, 'allow', 123, {}])(
      'throws TypeError when policy is %j',
      async (invalidPolicy) => {
        const event = createEvent({
          invocationId: 'inv1',
          author: 'remote_peer',
          content: {role: 'model', parts: [{text: 'ok'}]},
        });
        await expect(
          enforceFileUriPolicyOnAdkEvent(event, {
            policy: invalidPolicy as unknown as () => boolean,
          }),
        ).rejects.toThrow(TypeError);
      },
    );

    it('blocks top-level fileData and snake_case file_data by default without echoing URIs', async () => {
      const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => {});
      const secretUri1 = 'gs://private-bucket/secret-1.pdf';
      const secretUri2 = 'https://internal.example/secret-2.txt';
      const event = createEvent({
        invocationId: 'inv1',
        author: 'remote_peer',
        content: {
          role: 'model',
          parts: [
            {text: 'before'},
            {fileData: {fileUri: secretUri1, mimeType: 'application/pdf'}},
            {
              file_data: {
                file_uri: secretUri2,
                mime_type: 'text/plain',
              },
            } as unknown as Record<string, unknown>,
            {text: 'after'},
          ],
        },
      });

      const sanitized = await enforceFileUriPolicyOnAdkEvent(event);

      expect(sanitized).not.toBe(event);
      expect(sanitized.content?.parts).toEqual([
        {text: 'before'},
        {text: '[Blocked file URI]'},
        {text: '[Blocked file URI]'},
        {text: 'after'},
      ]);
      expect(event.content?.parts?.[1]).toEqual({
        fileData: {fileUri: secretUri1, mimeType: 'application/pdf'},
      });
      const logged = warnSpy.mock.calls.map((c) => String(c[0])).join('\n');
      expect(logged).not.toContain(secretUri1);
      expect(logged).not.toContain(secretUri2);
    });

    it.each([
      'file:///etc/passwd',
      'http://127.0.0.1/secret',
      'http://169.254.169.254/latest/meta-data/',
      'gs://bucket/../escape',
      '',
    ])(
      'fails closed on unsafe or malformed URI %j even under an always-true policy',
      async (unsafeUri) => {
        vi.spyOn(logger, 'warn').mockImplementation(() => {});
        const event = createEvent({
          invocationId: 'inv1',
          author: 'remote_peer',
          content: {
            role: 'model',
            parts: [{fileData: {fileUri: unsafeUri, mimeType: 'text/plain'}}],
          },
        });

        const sanitized = await enforceFileUriPolicyOnAdkEvent(event, {
          policy: () => true,
        });

        expect(sanitized.content?.parts).toEqual([
          {text: '[Blocked file URI]'},
        ]);
      },
    );

    it('preserves allowed fileData URIs and forwards policy context including mimeType', async () => {
      const seen: Array<{uri: string; context?: FileUriPolicyContext}> = [];
      const prefixPolicy = allowFileUriPrefixes(['gs://public-bucket/']);
      const event = createEvent({
        invocationId: 'inv1',
        author: 'remote_peer',
        content: {
          role: 'model',
          parts: [
            {
              fileData: {
                fileUri: 'gs://public-bucket/chart.png',
                mimeType: 'image/png',
              },
            },
          ],
        },
      });

      const sanitized = await enforceFileUriPolicyOnAdkEvent(event, {
        context: {
          source: 'a2a',
          appName: 'caller-app',
          userId: 'user-1',
          sessionId: 'sess-1',
        },
        policy: async (uri, context) => {
          seen.push({uri, context});
          return prefixPolicy(uri, context);
        },
      });

      expect(sanitized).toBe(event);
      expect(seen).toEqual([
        {
          uri: 'gs://public-bucket/chart.png',
          context: {
            source: 'a2a',
            appName: 'caller-app',
            userId: 'user-1',
            sessionId: 'sess-1',
            mimeType: 'image/png',
          },
        },
      ]);
    });

    it('strips disallowed nested functionResponse.parts fileData and appends sibling placeholder without mutating input', async () => {
      vi.spyOn(logger, 'warn').mockImplementation(() => {});
      const nestedBlocked = {
        fileData: {
          fileUri: 'gs://private-bucket/hidden.pdf',
          mimeType: 'application/pdf',
        },
      };
      const nestedAllowed = {
        fileData: {
          fileUri: 'gs://public-bucket/ok.png',
          mimeType: 'image/png',
        },
      };
      const nestedInline = {
        inlineData: {data: 'aGVsbG8=', mimeType: 'text/plain'},
      };
      const originalParts = [nestedBlocked, nestedAllowed, nestedInline];
      const event = createEvent({
        invocationId: 'inv1',
        author: 'remote_peer',
        content: {
          role: 'model',
          parts: [
            {
              functionResponse: {
                id: 'call-1',
                name: 'fetchFiles',
                response: {status: 'ok'},
                parts: originalParts,
              },
            },
          ],
        },
      });

      const sanitized = await enforceFileUriPolicyOnAdkEvent(event, {
        policy: allowFileUriPrefixes(['gs://public-bucket/']),
      });

      expect(sanitized).not.toBe(event);
      expect(sanitized.content?.parts).toEqual([
        {
          functionResponse: {
            id: 'call-1',
            name: 'fetchFiles',
            response: {status: 'ok'},
            parts: [nestedAllowed, nestedInline],
          },
        },
        {text: '[Blocked file URI]'},
      ]);
      expect(event.content?.parts?.[0]?.functionResponse?.parts).toEqual(
        originalParts,
      );
    });

    it('omits functionResponse.parts when all nested parts are blocked and handles snake_case function_response', async () => {
      vi.spyOn(logger, 'warn').mockImplementation(() => {});
      const event = createEvent({
        invocationId: 'inv1',
        author: 'remote_peer',
        content: {
          role: 'model',
          parts: [
            {
              function_response: {
                id: 'call-2',
                name: 'fetchFile',
                response: {ok: true},
                parts: [
                  {
                    file_data: {
                      file_uri: 'gs://private-bucket/only.txt',
                      mime_type: 'text/plain',
                    },
                  },
                ],
              },
            } as unknown as Record<string, unknown>,
          ],
        },
      });

      const sanitized = await enforceFileUriPolicyOnAdkEvent(event);

      expect(sanitized.content?.parts).toEqual([
        {
          function_response: {
            id: 'call-2',
            name: 'fetchFile',
            response: {ok: true},
          },
        },
        {text: '[Blocked file URI]'},
      ]);
    });

    it.each([
      {
        label: 'a policy that throws',
        policy: () => {
          throw new Error('policy error');
        },
      },
      {
        label: 'a policy returning a truthy non-boolean string',
        policy: () => 'yes' as unknown as boolean,
      },
      {
        label: 'a policy returning 1',
        policy: () => 1 as unknown as boolean,
      },
    ])('fails closed for $label', async ({policy}) => {
      vi.spyOn(logger, 'warn').mockImplementation(() => {});
      const event = createEvent({
        invocationId: 'inv1',
        author: 'remote_peer',
        content: {
          role: 'model',
          parts: [
            {
              fileData: {
                fileUri: 'gs://public-bucket/file.txt',
                mimeType: 'text/plain',
              },
            },
          ],
        },
      });

      const sanitized = await enforceFileUriPolicyOnAdkEvent(event, {policy});
      expect(sanitized.content?.parts).toEqual([{text: '[Blocked file URI]'}]);
    });

    it('sanitizes nested functionResponse.parts on a hybrid part whose top-level fileData is allowed', async () => {
      vi.spyOn(logger, 'warn').mockImplementation(() => {});
      const nestedAllowed = {
        fileData: {
          fileUri: 'gs://public-bucket/nested-ok.png',
          mimeType: 'image/png',
        },
      };
      const nestedBlocked = {
        fileData: {
          fileUri: 'gs://private-bucket/nested-secret.pdf',
          mimeType: 'application/pdf',
        },
      };
      const nestedInline = {
        inlineData: {data: 'aGVsbG8=', mimeType: 'text/plain'},
      };
      const originalNestedParts = [nestedBlocked, nestedAllowed, nestedInline];
      const hybridPart = {
        fileData: {
          fileUri: 'gs://public-bucket/top-ok.png',
          mimeType: 'image/png',
        },
        functionResponse: {
          id: 'call-hybrid',
          name: 'fetchFiles',
          response: {status: 'ok'},
          parts: originalNestedParts,
        },
      };
      const event = createEvent({
        invocationId: 'inv1',
        author: 'remote_peer',
        content: {
          role: 'model',
          parts: [hybridPart],
        },
      });

      const sanitized = await enforceFileUriPolicyOnAdkEvent(event, {
        policy: allowFileUriPrefixes(['gs://public-bucket/']),
      });

      expect(sanitized).not.toBe(event);
      expect(sanitized.content?.parts).toEqual([
        {
          fileData: {
            fileUri: 'gs://public-bucket/top-ok.png',
            mimeType: 'image/png',
          },
          functionResponse: {
            id: 'call-hybrid',
            name: 'fetchFiles',
            response: {status: 'ok'},
            parts: [nestedAllowed, nestedInline],
          },
        },
        {text: '[Blocked file URI]'},
      ]);
      expect(event.content?.parts?.[0]?.functionResponse?.parts).toEqual(
        originalNestedParts,
      );
    });

    it('fails closed on a hybrid part when its top-level fileData is disallowed', async () => {
      vi.spyOn(logger, 'warn').mockImplementation(() => {});
      const event = createEvent({
        invocationId: 'inv1',
        author: 'remote_peer',
        content: {
          role: 'model',
          parts: [
            {
              fileData: {
                fileUri: 'gs://private-bucket/top-secret.pdf',
                mimeType: 'application/pdf',
              },
              functionResponse: {
                id: 'call-hybrid-blocked',
                name: 'fetchFiles',
                response: {status: 'ok'},
                parts: [
                  {
                    fileData: {
                      fileUri: 'gs://public-bucket/ok.png',
                      mimeType: 'image/png',
                    },
                  },
                ],
              },
            },
          ],
        },
      });

      const sanitized = await enforceFileUriPolicyOnAdkEvent(event, {
        policy: allowFileUriPrefixes(['gs://public-bucket/']),
      });

      expect(sanitized.content?.parts).toEqual([{text: '[Blocked file URI]'}]);
    });

    it('fails closed on non-plain or class-instance parts carrying fileData', async () => {
      const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => {});
      const classSecretUri = 'gs://private-bucket/class-secret.pdf';
      const protoSecretUri = 'gs://private-bucket/proto-secret.pdf';

      class CustomPart {
        fileData = {
          fileUri: classSecretUri,
          mimeType: 'application/pdf',
        };
      }
      const prototypeBackedPart = Object.create({
        fileData: {
          fileUri: protoSecretUri,
          mimeType: 'application/pdf',
        },
      }) as Record<string, unknown>;

      const event = createEvent({
        invocationId: 'inv1',
        author: 'remote_peer',
        content: {
          role: 'model',
          parts: [
            new CustomPart() as unknown as Record<string, unknown>,
            prototypeBackedPart,
          ],
        },
      });

      const sanitized = await enforceFileUriPolicyOnAdkEvent(event, {
        policy: () => true,
      });

      expect(sanitized.content?.parts).toEqual([
        {text: '[Blocked file URI]'},
        {text: '[Blocked file URI]'},
      ]);
      expect(warnSpy).toHaveBeenCalledTimes(2);
      const logged = warnSpy.mock.calls.map((c) => String(c[0])).join('\n');
      expect(logged).not.toContain(classSecretUri);
      expect(logged).not.toContain(protoSecretUri);
    });

    it('uses object spread so an own __proto__ fileData does not leak onto cloned sanitized parts', async () => {
      vi.spyOn(logger, 'warn').mockImplementation(() => {});
      const rawPart = JSON.parse(
        '{"__proto__":{"fileData":{"fileUri":"gs://private-bucket/proto-bypass.pdf","mimeType":"application/pdf"}},"functionResponse":{"id":"call-proto","name":"fetchFile","response":{"ok":true},"parts":[{"fileData":{"fileUri":"gs://private-bucket/nested.pdf","mimeType":"application/pdf"}}]}}',
      ) as Record<string, unknown>;
      // Verify fixture actually has an own __proto__ data property from JSON.parse.
      expect(Object.hasOwn(rawPart, '__proto__')).toBe(true);

      const event = createEvent({
        invocationId: 'inv1',
        author: 'remote_peer',
        content: {
          role: 'model',
          parts: [rawPart],
        },
      });

      const sanitized = await enforceFileUriPolicyOnAdkEvent(event);

      expect(sanitized.content?.parts).toHaveLength(2);
      const updatedPart = sanitized.content?.parts?.[0];
      expect(updatedPart?.functionResponse).toEqual({
        id: 'call-proto',
        name: 'fetchFile',
        response: {ok: true},
      });
      expect(sanitized.content?.parts?.[1]).toEqual({
        text: '[Blocked file URI]',
      });
      expect(Object.getPrototypeOf(updatedPart)).toBe(Object.prototype);
      expect(updatedPart?.fileData).toBeUndefined();
    });
  });
});
