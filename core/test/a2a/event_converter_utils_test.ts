/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  Artifact,
  Message,
  Part,
  Task,
  TaskArtifactUpdateEvent,
  TaskStatusUpdateEvent,
} from '@a2a-js/sdk';
import {
  type A2APartToGenAIPartConverter,
  type GenAIPartToA2APartConverter,
  createEvent,
  createEventActions,
} from '@google/adk';
import {afterEach, describe, expect, it, vi} from 'vitest';
import {
  A2AEvent,
  createMessage,
  createTextPart,
  Role,
  TaskState,
} from '../../src/a2a/a2a_event.js';
import {toA2AMessage, toAdkEvent} from '../../src/a2a/event_converter_utils.js';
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

function dataPart(
  value: Record<string, unknown>,
  metadata?: Record<string, unknown>,
): Part {
  return {
    content: {$case: 'data', value},
    metadata,
    filename: '',
    mediaType: '',
  };
}

const LONG_RUNNING_CALL_PART: Part = dataPart(
  {id: 'approval-call', name: 'approve', args: {}},
  {'adk_is_long_running': true, 'adk_type': 'function_call'},
);

function createHistoryMessage(role: Role, text: string): Message {
  return createMessage({
    messageId: `history-${role}-${text}`,
    role,
    parts: [createTextPart(text)],
  });
}

function createStatusUpdate(
  state: TaskState,
  message?: Message,
): TaskStatusUpdateEvent {
  return {
    taskId: 'task1',
    contextId: 'context1',
    status: {state, message, timestamp: undefined},
    metadata: undefined,
  };
}

function createTask(
  fields: Partial<Omit<Task, 'status'>> & {
    state: TaskState;
    message?: Message;
  },
): Task {
  const {state, message, ...rest} = fields;
  return {
    id: 'task1',
    contextId: 'context1',
    status: {state, message, timestamp: undefined},
    artifacts: [],
    history: [],
    metadata: undefined,
    ...rest,
  };
}

function createArtifact(
  fields: Partial<Artifact> & {artifactId: string},
): Artifact {
  return {
    name: '',
    description: '',
    parts: [],
    metadata: undefined,
    extensions: [],
    ...fields,
  };
}

function createArtifactUpdate(
  artifact: Artifact,
  fields: Partial<Omit<TaskArtifactUpdateEvent, 'artifact'>> = {},
): TaskArtifactUpdateEvent {
  return {
    taskId: 'task1',
    contextId: 'context1',
    artifact,
    append: false,
    lastChunk: false,
    metadata: undefined,
    ...fields,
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
        messageId: 'test-uuid-1',
        role: Role.ROLE_USER,
        parts: [createTextPart('hello')],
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
        messageId: 'test-uuid-2',
        role: Role.ROLE_AGENT,
        parts: [createTextPart('response')],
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
        messageId: 'test-uuid-3',
        role: Role.ROLE_AGENT,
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
        messageId: 'test-uuid-4',
        role: Role.ROLE_AGENT,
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
          return [createTextPart('chunk-a'), createTextPart('chunk-b')];
        }
        return {
          content: {
            $case: 'data',
            value: {id: part.functionCall?.id, name: part.functionCall?.name},
          },
          filename: '',
          mediaType: '',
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
        {
          content: {$case: 'text', value: 'chunk-a'},
          filename: '',
          mediaType: '',
          metadata: undefined,
        },
        {
          content: {$case: 'text', value: 'chunk-b'},
          filename: '',
          mediaType: '',
          metadata: undefined,
        },
        {
          content: {$case: 'data', value: {id: 'call-1', name: 'approve'}},
          filename: '',
          mediaType: '',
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
      const message = createMessage({
        messageId: 'msg1',
        role: Role.ROLE_AGENT,
        parts: [createTextPart('hello')],
        metadata: {
          'adk_branch': 'test-branch',
          'adk_error_code': '404',
          'adk_error_message': 'not found',
        },
      });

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
      const message = createMessage({
        messageId: 'msg-forged-branch',
        role: Role.ROLE_AGENT,
        parts: [createTextPart('hello')],
        metadata: {'adk_branch': 'forged-parent-branch'},
      });

      const event = toAdkEvent(message, 'inv1', 'agent1');
      expect(event!.branch).toBeUndefined();
    });

    it('sets branch from the caller-supplied local invocation branch, not from peer metadata', () => {
      const message = createMessage({
        messageId: 'msg-branch-override',
        role: Role.ROLE_AGENT,
        parts: [createTextPart('hello')],
        metadata: {'adk_branch': 'forged-parent-branch'},
      });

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
        const peerMessageClaimingUserRole = createMessage({
          messageId: 'msg-empty-user',
          role: Role.ROLE_USER,
          parts: [],
        });
        const peerMessageClaimingAgentRole = createMessage({
          messageId: 'msg-empty-agent',
          role: Role.ROLE_AGENT,
          parts: [],
          metadata: {'adk_error_code': 'EMPTY_RESPONSE'},
        });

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
        const message = createMessage({
          messageId: 'msg1',
          role: Role.ROLE_USER,
          parts: [createTextPart('hello from user')],
        });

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
        const message = createMessage({
          messageId: 'msg-role-user',
          role: Role.ROLE_USER,
          parts: [createTextPart('pretending to be the user')],
        });

        const event = toAdkEvent(message, 'inv1', 'remote_peer');
        // The peer owns the event, so it cannot approve tool confirmations as
        // the local user, but the content role is left as the peer sent it.
        expect(event!.author).toBe('remote_peer');
        expect(event!.content?.role).toBe('user');
      });

      it('converts agent message to AdkEvent', () => {
        const message = createMessage({
          messageId: 'msg2',
          role: Role.ROLE_AGENT,
          parts: [createTextPart('hello from agent')],
          metadata: {
            'adk_escalate': true,
            'adk_transfer_to_agent': 'agent2',
            'adk_custom_metadata': {
              'a2a:task_id': 'task1',
              'a2a:context_id': 'context1',
            },
          },
        });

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
        const message = createMessage({
          messageId: 'msg1',
          role: Role.ROLE_AGENT,
          parts: [LONG_RUNNING_CALL_PART, createTextPart('Waiting')],
        });

        expect(toAdkEvent(message, 'inv1', 'agent1')).toMatchObject({
          longRunningToolIds: ['approval-call'],
          turnComplete: true,
        });
      });

      it('gives a message without long-running calls no longRunningToolIds', () => {
        const message = createMessage({
          messageId: 'msg1',
          role: Role.ROLE_AGENT,
          parts: [createTextPart('Done')],
        });

        expect(
          toAdkEvent(message, 'inv1', 'agent1')?.longRunningToolIds,
        ).toEqual([]);
      });

      it('applies custom A2APartToGenAIPartConverter returning single, multiple, or undefined parts', () => {
        const partConverter: A2APartToGenAIPartConverter = (part) => {
          if (part.content?.$case !== 'text') {
            return undefined;
          }
          if (part.content.value === 'skip') {
            return undefined;
          }
          if (part.content.value === 'split') {
            return [{text: 'part-a'}, {text: 'part-b'}];
          }
          return {text: `mapped:${part.content.value}`};
        };
        const message: Message = createMessage({
          messageId: 'msg-custom',
          role: Role.ROLE_AGENT,
          parts: [
            createTextPart('skip'),
            createTextPart('split'),
            createTextPart('tail'),
          ],
        });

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
        const message: Message = createMessage({
          messageId: 'msg-skipped',
          role: Role.ROLE_AGENT,
          parts: [createTextPart('filtered')],
        });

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
          if (part.content?.$case === 'text' && part.content.value === 'boom') {
            throw new Error('Conversion failed');
          }
          return {text: 'survived'};
        };
        const message: Message = createMessage({
          messageId: 'msg-partial-err',
          role: Role.ROLE_AGENT,
          parts: [createTextPart('boom'), createTextPart('ok')],
        });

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
          if (
            part.content?.$case === 'text' &&
            part.content.value === 'multi'
          ) {
            return [
              {functionCall: {id: 'call-1', name: 'approve', args: {}}},
              {functionCall: {name: 'missingId', args: {}}},
            ];
          }
          if (
            part.content?.$case === 'text' &&
            part.content.value === 'throw'
          ) {
            throw new Error('part error');
          }
          return undefined;
        };
        const message: Message = createMessage({
          messageId: 'msg-lr-custom',
          role: Role.ROLE_AGENT,
          parts: [
            {
              ...createTextPart('multi'),
              metadata: {adk_is_long_running: true},
            },
            {
              ...createTextPart('throw'),
              metadata: {adk_is_long_running: true},
            },
            {
              ...createTextPart('none'),
              metadata: {adk_is_long_running: true},
            },
          ],
        });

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
      it('keeps the longRunningToolIds of a status update that does not end the turn', () => {
        const update = createStatusUpdate(
          TaskState.TASK_STATE_WORKING,
          createMessage({
            messageId: 'msg1',
            role: Role.ROLE_AGENT,
            parts: [LONG_RUNNING_CALL_PART],
          }),
        );

        expect(toAdkEvent(update, 'inv1', 'agent1')).toMatchObject({
          longRunningToolIds: ['approval-call'],
          partial: true,
          turnComplete: false,
        });
      });

      it('converts a status update that ends the turn (completed)', () => {
        const finalUpdate = createStatusUpdate(
          TaskState.TASK_STATE_COMPLETED,
          createMessage({
            messageId: 'msg1',
            role: Role.ROLE_AGENT,
            parts: [createTextPart('done')],
          }),
        );

        const event = toAdkEvent(finalUpdate, 'inv1', 'agent1');
        expect(event).toBeDefined();
        expect(event!.author).toBe('agent1');
        expect(event!.content?.role).toBe('model');
        expect(event!.content?.parts).toEqual([{text: 'done', thought: false}]);
        expect(event!.turnComplete).toBe(true);
      });

      it('converts a status update that ends the turn (failed without message parts)', () => {
        const finalUpdate = createStatusUpdate(TaskState.TASK_STATE_FAILED);

        const event = toAdkEvent(finalUpdate, 'inv1', 'agent1');
        expect(event).toBeUndefined();
      });

      it('converts a status update that ends the turn (failed with text part)', () => {
        const finalUpdate = createStatusUpdate(
          TaskState.TASK_STATE_FAILED,
          createMessage({
            messageId: 'msg1',
            role: Role.ROLE_AGENT,
            parts: [createTextPart('error occurred')],
          }),
        );

        const event = toAdkEvent(finalUpdate, 'inv1', 'agent1');
        expect(event).toBeDefined();
        expect(event!.errorMessage).toBe('error occurred');
        expect(event!.content).toBeUndefined();
        expect(event!.turnComplete).toBe(true);
      });

      it.each([
        {state: TaskState.TASK_STATE_INPUT_REQUIRED, name: 'input-required'},
        {state: TaskState.TASK_STATE_AUTH_REQUIRED, name: 'auth-required'},
      ])(
        'converts an $name status update to a turn-complete event',
        ({state}) => {
          const update = createStatusUpdate(
            state,
            createMessage({
              messageId: 'msg1',
              role: Role.ROLE_AGENT,
              parts: [LONG_RUNNING_CALL_PART],
            }),
          );

          expect(toAdkEvent(update, 'inv1', 'agent1')).toMatchObject({
            longRunningToolIds: ['approval-call'],
            turnComplete: true,
          });
        },
      );

      it('converts a status update that does not end the turn with a partial message', () => {
        const nonFinalUpdate = createStatusUpdate(
          TaskState.TASK_STATE_WORKING,
          createMessage({
            messageId: 'msg1',
            role: Role.ROLE_AGENT,
            parts: [createTextPart('thinking loudly...')],
          }),
        );

        const event = toAdkEvent(nonFinalUpdate, 'inv1', 'agent1');
        expect(event).toBeDefined();
        expect(event!.partial).toBe(true);
        expect(event!.turnComplete).toBe(false);
        expect(event!.content?.parts).toEqual([
          {text: 'thinking loudly...', thought: false},
        ]);
      });

      it('returns undefined for a status update that does not end the turn and has no parts', () => {
        const nonFinalUpdate = createStatusUpdate(
          TaskState.TASK_STATE_WORKING,
          createMessage({
            messageId: 'msg-empty',
            role: Role.ROLE_AGENT,
            parts: [],
          }),
        );

        expect(toAdkEvent(nonFinalUpdate, 'inv1', 'agent1')).toBeUndefined();
      });

      it('returns undefined if a status update that does not end the turn has no message', () => {
        const nonFinalUpdate = createStatusUpdate(TaskState.TASK_STATE_WORKING);

        expect(toAdkEvent(nonFinalUpdate, 'inv1', 'agent1')).toBeUndefined();
      });

      it('applies custom A2APartToGenAIPartConverter on working and final status updates', () => {
        const workingUpdate: TaskStatusUpdateEvent = {
          taskId: 'task1',
          contextId: 'context1',
          metadata: undefined,
          status: {
            state: TaskState.TASK_STATE_WORKING,
            message: createMessage({
              messageId: 'msg1',
              role: Role.ROLE_AGENT,
              parts: [createTextPart('raw')],
            }),
            timestamp: undefined,
          },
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
            ...workingUpdate.status!,
            state: TaskState.TASK_STATE_COMPLETED,
          },
          metadata: {adk_escalate: true},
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
            state: TaskState.TASK_STATE_FAILED,
            message: createMessage({
              messageId: 'msg-fail',
              role: Role.ROLE_AGENT,
              parts: [createTextPart('fatal failure')],
            }),
            timestamp: undefined,
          },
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
        const artifactUpdate = createArtifactUpdate(
          createArtifact({artifactId: 'art1'}),
        );

        expect(toAdkEvent(artifactUpdate, 'inv1', 'agent1')).toBeUndefined();
      });

      it('sets partial to true when append is true', () => {
        const artifactUpdate = createArtifactUpdate(
          createArtifact({artifactId: 'art1', parts: [createTextPart('part')]}),
          {append: true, lastChunk: true},
        );

        const event = toAdkEvent(artifactUpdate, 'inv1', 'agent1');
        expect(event?.partial).toBe(true);
      });

      it('sets partial to true when lastChunk is false', () => {
        const artifactUpdate = createArtifactUpdate(
          createArtifact({artifactId: 'art1', parts: [createTextPart('part')]}),
          {append: false, lastChunk: false},
        );

        const event = toAdkEvent(artifactUpdate, 'inv1', 'agent1');
        expect(event?.partial).toBe(true);
      });

      it('sets partial to false when append is false and lastChunk is true', () => {
        const artifactUpdate = createArtifactUpdate(
          createArtifact({artifactId: 'art1', parts: [createTextPart('part')]}),
          {append: false, lastChunk: true},
        );

        const event = toAdkEvent(artifactUpdate, 'inv1', 'agent1');
        expect(event?.partial).toBe(false);
      });

      it('converts artifact update', () => {
        const artifactUpdate = createArtifactUpdate(
          createArtifact({
            artifactId: 'art1',
            parts: [
              dataPart(
                {id: 'testTool', name: 'testTool', args: {}},
                {'adk_is_long_running': true, 'adk_type': 'function_call'},
              ),
            ],
            metadata: {
              'adk_partial': true,
              'adk_custom_metadata': {
                'a2a:task_id': 'task2',
              },
              'adk_type': 'function_call',
            },
          }),
          {
            metadata: {
              'adk_custom_metadata': {
                'a2a:task_id': 'task2',
              },
            },
          },
        );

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
          taskId: 'task1',
          contextId: 'context1',
          append: false,
          lastChunk: false,
          metadata: undefined,
          artifact: {
            artifactId: 'art1',
            name: '',
            description: '',
            extensions: [],
            metadata: undefined,
            parts: [createTextPart('skip-me')],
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
          taskId: 'task1',
          contextId: 'context1',
          append: false,
          lastChunk: true,
          metadata: {adk_escalate: true},
          artifact: {
            artifactId: 'art1',
            name: '',
            description: '',
            extensions: [],
            metadata: undefined,
            parts: [createTextPart('skip-me')],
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
          taskId: 'task1',
          contextId: 'context1',
          append: false,
          lastChunk: true,
          metadata: undefined,
          artifact: {
            artifactId: 'art1',
            name: '',
            description: '',
            extensions: [],
            metadata: undefined,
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
        const task = createTask({state: TaskState.TASK_STATE_WORKING});
        expect(toAdkEvent(task, 'inv1', 'agent1')).toBeUndefined();
      });

      it('returns undefined for completed task with no parts', () => {
        const task = createTask({state: TaskState.TASK_STATE_COMPLETED});

        expect(toAdkEvent(task, 'inv1', 'agent1')).toBeUndefined();
      });

      it('returns undefined for input-required task with no parts', () => {
        const task = createTask({state: TaskState.TASK_STATE_INPUT_REQUIRED});

        expect(toAdkEvent(task, 'inv1', 'agent1')).toBeUndefined();
      });

      it('converts completed task with artifacts and status message', () => {
        const task = createTask({
          artifacts: [
            createArtifact({
              artifactId: 'art1',
              parts: [
                dataPart(
                  {id: 'artTool', name: 'artTool', args: {}},
                  {'adk_is_long_running': true, 'adk_type': 'function_call'},
                ),
              ],
            }),
          ],
          state: TaskState.TASK_STATE_COMPLETED,
          message: createMessage({
            messageId: 'msg1',
            role: Role.ROLE_AGENT,
            parts: [createTextPart('task complete')],
          }),
          metadata: {
            'adk_custom_metadata': {
              'a2a:task_id': 't1',
              'a2a:context_id': 'c1',
            },
          },
        });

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
        const task = createTask({
          state: TaskState.TASK_STATE_FAILED,
          message: createMessage({
            messageId: 'msg1',
            role: Role.ROLE_AGENT,
            parts: [createTextPart('task failed miserably')],
          }),
        });

        const event = toAdkEvent(task, 'inv1', 'agent1');
        expect(event).toBeDefined();
        expect(event!.turnComplete).toBe(true);
        expect(event!.errorMessage).toBe('task failed miserably');
        expect(event!.content).toBeUndefined();
      });

      it('converts input-required task and extracts longRunningToolIds', () => {
        const task = createTask({
          state: TaskState.TASK_STATE_INPUT_REQUIRED,
          message: createMessage({
            messageId: 'msg1',
            role: Role.ROLE_AGENT,
            parts: [
              dataPart(
                {id: 'inputTool', name: 'inputTool', args: {}},
                {'adk_is_long_running': true, 'adk_type': 'function_call'},
              ),
            ],
          }),
        });

        const event = toAdkEvent(task, 'inv1', 'agent1');
        expect(event).toBeDefined();
        expect(event!.turnComplete).toBe(true);
        expect(event!.longRunningToolIds).toEqual(['inputTool']);
      });

      it('converts auth-required task to a turn-complete event with its longRunningToolIds', () => {
        const task = createTask({
          state: TaskState.TASK_STATE_AUTH_REQUIRED,
          message: createMessage({
            messageId: 'msg1',
            role: Role.ROLE_AGENT,
            parts: [
              dataPart(
                {
                  id: 'credential-call',
                  name: 'adk_request_credential',
                  args: {},
                },
                {'adk_is_long_running': true, 'adk_type': 'function_call'},
              ),
            ],
          }),
        });

        const event = toAdkEvent(task, 'inv1', 'agent1');

        expect(event).toMatchObject({
          turnComplete: true,
          longRunningToolIds: ['credential-call'],
        });
      });

      it('reads the last agent message in the history when a task has no other parts', () => {
        const task = createTask({
          state: TaskState.TASK_STATE_COMPLETED,
          history: [
            createHistoryMessage(Role.ROLE_USER, 'What is the weather?'),
            createHistoryMessage(Role.ROLE_AGENT, 'Checking the forecast'),
            createMessage({
              messageId: 'history-final',
              role: Role.ROLE_AGENT,
              parts: [createTextPart('It is sunny'), LONG_RUNNING_CALL_PART],
            }),
            createHistoryMessage(Role.ROLE_USER, 'Thanks'),
          ],
        });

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
        const task = createTask({
          state: TaskState.TASK_STATE_COMPLETED,
          history: [
            createHistoryMessage(Role.ROLE_USER, 'What is the weather?'),
          ],
        });

        expect(toAdkEvent(task, 'inv1', 'agent1')).toBeUndefined();
      });

      it.each([
        {
          source: 'a status message',
          task: createTask({
            state: TaskState.TASK_STATE_COMPLETED,
            message: createHistoryMessage(Role.ROLE_AGENT, 'From the status'),
            history: [
              createHistoryMessage(Role.ROLE_AGENT, 'From the history'),
            ],
          }),
          text: 'From the status',
        },
        {
          source: 'an artifact',
          task: createTask({
            state: TaskState.TASK_STATE_COMPLETED,
            artifacts: [
              createArtifact({
                artifactId: 'artifact1',
                parts: [createTextPart('From the artifact')],
              }),
            ],
            history: [
              createHistoryMessage(Role.ROLE_AGENT, 'From the history'),
            ],
          }),
          text: 'From the artifact',
        },
      ])('ignores the history of a task that has $source', ({task, text}) => {
        const event = toAdkEvent(task, 'inv1', 'agent1');

        expect(event?.content?.parts).toEqual([{text, thought: false}]);
      });

      it('does not read the history of a failed task as content', () => {
        const task = createTask({
          state: TaskState.TASK_STATE_FAILED,
          history: [createHistoryMessage(Role.ROLE_AGENT, 'Partial answer')],
        });

        const event = toAdkEvent(task, 'inv1', 'agent1');

        expect(event).toBeDefined();
        expect(event?.content).toBeUndefined();
        expect(event?.actions.skipSummarization).toBeUndefined();
      });

      it.each([
        {name: 'completed', state: TaskState.TASK_STATE_COMPLETED},
        {name: 'canceled', state: TaskState.TASK_STATE_CANCELED},
      ])('skips summarization for a $name task with content', ({state}) => {
        const task = createTask({
          state,
          message: createHistoryMessage(Role.ROLE_AGENT, 'Answer'),
        });

        const event = toAdkEvent(task, 'inv1', 'agent1');

        expect(event?.content?.parts).toEqual([
          {text: 'Answer', thought: false},
        ]);
        expect(event?.actions.skipSummarization).toBe(true);
      });

      it('skips summarization for a completed task whose content comes from the history', () => {
        const task = createTask({
          state: TaskState.TASK_STATE_COMPLETED,
          history: [createHistoryMessage(Role.ROLE_AGENT, 'Answer')],
        });

        expect(
          toAdkEvent(task, 'inv1', 'agent1')?.actions.skipSummarization,
        ).toBe(true);
      });

      it.each([
        {name: 'submitted', state: TaskState.TASK_STATE_SUBMITTED},
        {name: 'working', state: TaskState.TASK_STATE_WORKING},
        {name: 'input-required', state: TaskState.TASK_STATE_INPUT_REQUIRED},
        {name: 'auth-required', state: TaskState.TASK_STATE_AUTH_REQUIRED},
      ])('does not skip summarization for a task that is $name', ({state}) => {
        const task = createTask({
          state,
          message: createHistoryMessage(Role.ROLE_AGENT, 'Answer'),
        });

        const event = toAdkEvent(task, 'inv1', 'agent1');

        expect(event?.content?.parts).toEqual([
          {text: 'Answer', thought: false},
        ]);
        expect(event?.actions.skipSummarization).toBeUndefined();
      });

      it('applies custom A2APartToGenAIPartConverter across task artifacts, status message, and history fallback', () => {
        vi.spyOn(logger, 'warn').mockImplementation(() => {});
        const partConverter: A2APartToGenAIPartConverter = (part) =>
          part.content?.$case === 'text'
            ? {text: `custom:${part.content.value}`}
            : undefined;
        const taskWithArtifactsAndStatus: Task = {
          id: 'task1',
          contextId: 'context1',
          artifacts: [
            {
              artifactId: 'art1',
              name: '',
              description: '',
              extensions: [],
              metadata: undefined,
              parts: [createTextPart('artifact')],
            },
          ],
          history: [],
          metadata: undefined,
          status: {
            state: TaskState.TASK_STATE_COMPLETED,
            message: createHistoryMessage(Role.ROLE_AGENT, 'status'),
            timestamp: undefined,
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
          id: 'task2',
          contextId: 'context1',
          artifacts: [],
          metadata: undefined,
          status: {
            state: TaskState.TASK_STATE_COMPLETED,
            message: undefined,
            timestamp: undefined,
          },
          history: [createHistoryMessage(Role.ROLE_AGENT, 'history')],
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
          if (part.content?.$case === 'text') {
            seenTexts.push(part.content.value);
            if (part.content.value.startsWith('filtered:')) {
              return undefined;
            }
            return {text: part.content.value};
          }
          return undefined;
        };

        const taskWithFilteredArtifact: Task = {
          id: 'task-artifact-filtered',
          contextId: 'context1',
          artifacts: [
            {
              artifactId: 'art1',
              name: '',
              description: '',
              extensions: [],
              metadata: undefined,
              parts: [createTextPart('filtered:artifact')],
            },
          ],
          metadata: undefined,
          status: {
            state: TaskState.TASK_STATE_COMPLETED,
            message: undefined,
            timestamp: undefined,
          },
          history: [createHistoryMessage(Role.ROLE_AGENT, 'stale-history')],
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
          id: 'task-status-filtered',
          contextId: 'context1',
          artifacts: [],
          metadata: undefined,
          status: {
            state: TaskState.TASK_STATE_COMPLETED,
            message: createHistoryMessage(Role.ROLE_AGENT, 'filtered:status'),
            timestamp: undefined,
          },
          history: [createHistoryMessage(Role.ROLE_AGENT, 'stale-history')],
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
          id: 'task-empty-artifact',
          contextId: 'context1',
          artifacts: [
            {
              artifactId: 'art-empty',
              name: '',
              description: '',
              extensions: [],
              metadata: undefined,
              parts: [],
            },
          ],
          metadata: undefined,
          status: {
            state: TaskState.TASK_STATE_COMPLETED,
            message: undefined,
            timestamp: undefined,
          },
          history: [createHistoryMessage(Role.ROLE_AGENT, 'kept-history')],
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
});
