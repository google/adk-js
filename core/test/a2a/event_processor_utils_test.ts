/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {DataPart, Task, TextPart} from '@a2a-js/sdk';
import {
  type A2APartToGenAIPartConverter,
  Event as AdkEvent,
  ExecutorContext,
  type GenAIPartToA2APartConverter,
  createEvent,
  createEventActions,
} from '@google/adk';
import {Content as GenAIContent} from '@google/genai';
import {describe, expect, it, vi} from 'vitest';
import {
  getFinalTaskStatusUpdate,
  getUnansweredRequestEvent,
} from '../../src/a2a/event_processor_utils.js';

import {toA2AParts} from '../../src/a2a/part_converter_utils.js';

vi.mock('../../src/utils/env_aware_utils.js', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('../../src/utils/env_aware_utils.js')>();
  return {
    ...actual,
    randomUUID: () => 'mock-uuid',
  };
});

describe('event_processor_utils', () => {
  describe('getFinalTaskStatusUpdate', () => {
    const mockContext = {
      requestContext: {
        taskId: 'test-task-id',
        contextId: 'test-context-id',
      },
      appName: 'test-app',
      sessionId: 'test-session',
      userId: 'test-user',
    } as ExecutorContext;

    it('returns TaskCompletedEvent for empty adkEvents', () => {
      const result = getFinalTaskStatusUpdate([], mockContext);

      expect(result.kind).toBe('status-update');
      expect(result.status?.state).toBe('completed');
      expect(result.taskId).toBe('test-task-id');
      expect(result.contextId).toBe('test-context-id');
      expect(result.metadata).toEqual(
        expect.objectContaining({
          adk_session_id: 'test-session',
          adk_app_name: 'test-app',
          adk_user_id: 'test-user',
        }),
      );
    });

    it('returns TaskFailedEvent if any adkEvent has an errorCode', () => {
      const events: AdkEvent[] = [
        createEvent({
          errorCode: 'ERROR_1',
          errorMessage: 'Something went wrong',
        }),
      ];
      const result = getFinalTaskStatusUpdate(events, mockContext);

      expect(result.kind).toBe('status-update');
      expect(result.status?.state).toBe('failed');
      const parts = result.status?.message?.parts;
      expect((parts?.[0] as TextPart)?.text).toContain('Something went wrong');
    });

    it('returns TaskFailedEvent if any adkEvent has an errorMessage', () => {
      const events: AdkEvent[] = [
        createEvent({
          errorMessage: 'Just a message',
        }),
      ];
      const result = getFinalTaskStatusUpdate(events, mockContext);

      expect(result.kind).toBe('status-update');
      expect(result.status?.state).toBe('failed');
      const parts = result.status?.message?.parts;
      expect((parts?.[0] as TextPart)?.text).toContain('Just a message');
    });

    it('returns TaskFailedEvent falling back to errorCode when errorMessage is undefined', () => {
      const events: AdkEvent[] = [
        createEvent({
          errorCode: 'ERROR_001',
          errorMessage: undefined,
        }),
      ];
      const result = getFinalTaskStatusUpdate(events, mockContext);

      expect(result.kind).toBe('status-update');
      expect(result.status?.state).toBe('failed');
      const parts = result.status?.message?.parts;
      expect((parts?.[0] as TextPart)?.text).toBe('ERROR_001');
    });

    it('merges escalate and transferToAgent from actions and returns TaskCompletedEvent', () => {
      const events: AdkEvent[] = [
        createEvent({
          actions: createEventActions({escalate: true}),
        }),
        createEvent({
          actions: createEventActions({transferToAgent: 'agent-x'}),
        }),
      ];
      const result = getFinalTaskStatusUpdate(events, mockContext);

      expect(result.kind).toBe('status-update');
      expect(result.status?.state).toBe('completed');
      expect(result.metadata).toEqual(
        expect.objectContaining({
          adk_session_id: 'test-session',
          adk_app_name: 'test-app',
          adk_user_id: 'test-user',
          'adk_escalate': true,
          'adk_transfer_to_agent': 'agent-x',
        }),
      );
    });

    it('returns TaskInputRequiredEvent if there are longRunningToolIds that match functionCall', () => {
      const events: AdkEvent[] = [
        createEvent({
          longRunningToolIds: ['call_1'],
          content: {
            parts: [{functionCall: {id: 'call_1', name: 'myFunc', args: {}}}],
          },
        }),
      ];
      const result = getFinalTaskStatusUpdate(events, mockContext);

      expect(result.kind).toBe('status-update');
      expect(result.status?.state).toBe('input-required');

      // Converted to A2AParts by toA2AParts
      const parts = result.status?.message?.parts;
      expect((parts?.[0] as DataPart)?.data?.id).toBe('call_1');
    });

    it('returns TaskInputRequiredEvent if there are longRunningToolIds that match functionResponse', () => {
      const events: AdkEvent[] = [
        createEvent({
          longRunningToolIds: ['call_2'],
          content: {
            parts: [
              {
                functionResponse: {
                  id: 'call_2',
                  name: 'myFunc',
                  response: {},
                },
              },
            ],
          },
        }),
      ];
      const result = getFinalTaskStatusUpdate(events, mockContext);

      expect(result.kind).toBe('status-update');
      expect(result.status?.state).toBe('input-required');

      const parts = result.status?.message?.parts;
      expect((parts?.[0] as DataPart)?.data?.id).toBe('call_2');
    });

    it('does not duplicate required inputs for the same functionCall id', () => {
      const events: AdkEvent[] = [
        createEvent({
          longRunningToolIds: ['call_1'],
          content: {
            parts: [{functionCall: {id: 'call_1', name: 'myFunc1'}}],
          },
        }),
        createEvent({
          content: {
            parts: [{functionCall: {id: 'call_1', name: 'myFunc1'}}],
          },
        }),
      ];
      const result = getFinalTaskStatusUpdate(events, mockContext);

      expect(result.kind).toBe('status-update');
      expect(result.status?.state).toBe('input-required');
      const parts = result.status?.message?.parts;
      expect(parts?.length).toBe(1);
      expect((parts?.[0] as DataPart)?.data?.id).toBe('call_1');
    });

    const credentialRequestEvent = (): AdkEvent =>
      createEvent({
        longRunningToolIds: ['credential-call'],
        content: {
          parts: [
            {
              functionCall: {
                id: 'credential-call',
                name: 'adk_request_credential',
                args: {},
              },
            },
          ],
        },
      });
    const approvalRequestEvent = (): AdkEvent =>
      createEvent({
        longRunningToolIds: ['approval-call'],
        content: {
          parts: [
            {functionCall: {id: 'approval-call', name: 'askForApproval'}},
          ],
        },
      });

    it('returns an auth-required event when a credential request is pending', () => {
      const result = getFinalTaskStatusUpdate(
        [credentialRequestEvent()],
        mockContext,
      );

      expect(result.status.state).toBe('auth-required');
      expect(result.final).toBe(true);
      expect(
        result.status.message?.parts.map((part) => (part as DataPart).data.id),
      ).toEqual(['credential-call']);
    });

    it.each([
      {
        order: 'before',
        events: () => [credentialRequestEvent(), approvalRequestEvent()],
      },
      {
        order: 'after',
        events: () => [approvalRequestEvent(), credentialRequestEvent()],
      },
    ])(
      'prefers auth-required when a credential request comes $order another pending call',
      ({events}) => {
        const result = getFinalTaskStatusUpdate(events(), mockContext);

        expect(result.status.state).toBe('auth-required');
        expect(result.status.message?.parts).toHaveLength(2);
      },
    );

    it('returns a failed event when an error follows a pending credential request', () => {
      const result = getFinalTaskStatusUpdate(
        [credentialRequestEvent(), createEvent({errorCode: 'ERR_CODE'})],
        mockContext,
      );

      expect(result.status.state).toBe('failed');
    });

    it('forwards options.partConverter when building paused status update parts', () => {
      const partConverter = vi.fn<GenAIPartToA2APartConverter>((part) => ({
        kind: 'data',
        data: {
          id: part.functionCall?.id,
          name: part.functionCall?.name,
          custom: true,
        },
        metadata: {adk_type: 'function_call'},
      }));
      const events: AdkEvent[] = [
        createEvent({
          longRunningToolIds: ['call-1'],
          content: {
            parts: [{functionCall: {id: 'call-1', name: 'askUser', args: {}}}],
          },
        }),
      ];

      const result = getFinalTaskStatusUpdate(events, mockContext, {
        partConverter,
      });

      expect(partConverter).toHaveBeenCalledTimes(1);
      expect(result.status.state).toBe('input-required');
      expect(result.status.message?.parts).toEqual([
        {
          kind: 'data',
          data: {id: 'call-1', name: 'askUser', custom: true},
          metadata: {adk_type: 'function_call', adk_is_long_running: true},
        },
      ]);
    });

    it('returns completed when only partial events carry longRunningToolIds', () => {
      const events: AdkEvent[] = [
        createEvent({
          partial: true,
          longRunningToolIds: ['partial-call-1', 'partial-cred-1'],
          content: {
            parts: [
              {
                functionCall: {
                  id: 'partial-call-1',
                  name: 'askApproval',
                  args: {},
                },
              },
              {
                functionCall: {
                  id: 'partial-cred-1',
                  name: 'adk_request_credential',
                  args: {},
                },
              },
            ],
          },
        }),
      ];

      const result = getFinalTaskStatusUpdate(events, mockContext);

      expect(result.status.state).toBe('completed');
    });

    it('uses complete args from the non-partial event when a partial event shares the same call id', () => {
      const events: AdkEvent[] = [
        createEvent({
          partial: true,
          longRunningToolIds: ['call-1'],
          content: {
            parts: [
              {
                functionCall: {
                  id: 'call-1',
                  name: 'askApproval',
                  args: {},
                },
              },
            ],
          },
        }),
        createEvent({
          partial: false,
          longRunningToolIds: ['call-1'],
          content: {
            parts: [
              {
                functionCall: {
                  id: 'call-1',
                  name: 'askApproval',
                  args: {step: 'final', count: 2},
                },
              },
            ],
          },
        }),
      ];

      const result = getFinalTaskStatusUpdate(events, mockContext);

      expect(result.status.state).toBe('input-required');
      const parts = result.status.message?.parts;
      expect(parts).toHaveLength(1);
      expect((parts?.[0] as DataPart)?.data).toEqual({
        id: 'call-1',
        name: 'askApproval',
        args: {step: 'final', count: 2},
      });
    });
  });

  describe('getUnansweredRequestEvent', () => {
    /** Calls the guard the way the executor does, with no session history. */
    function check(
      task: Task | undefined,
      genAIContent: GenAIContent,
      sessionEvents: AdkEvent[] = [],
    ) {
      return getUnansweredRequestEvent({
        taskId: task?.id ?? 'taskId1',
        contextId: task?.contextId ?? 'contextId1',
        task,
        sessionEvents,
        genAIContent,
      });
    }

    it('returns undefined if task is falsy', () => {
      expect(check(undefined, {} as GenAIContent)).toBeUndefined();
    });

    it('returns undefined if task is not input required', () => {
      const task = {
        kind: 'task',
        status: {state: 'working'},
      } as Task;
      expect(check(task, {} as GenAIContent)).toBeUndefined();
    });

    it('holds the pause of an auth-required task whose request is unanswered', () => {
      const task = {
        id: 'task1',
        contextId: 'ctx1',
        kind: 'task',
        status: {
          state: 'auth-required',
          message: {
            kind: 'message',
            messageId: 'msg1',
            role: 'agent',
            parts: toA2AParts(
              [
                {
                  functionCall: {
                    id: 'credential-call',
                    name: 'adk_request_credential',
                    args: {},
                  },
                },
              ],
              ['credential-call'],
            ),
          },
        },
      } as Task;

      const result = check(task, {
        parts: [{text: 'any news?'}],
      } as GenAIContent);

      expect(
        (result?.status.message?.parts.at(-1) as TextPart | undefined)?.text,
      ).toBe('No input provided for function call id credential-call');
    });

    it('returns undefined if task does not have a status message', () => {
      const task = {
        kind: 'task',
        status: {state: 'input-required'},
      } as Task;
      expect(check(task, {} as GenAIContent)).toBeUndefined();
    });

    it('returns undefined if matching response exists in genAIContent', () => {
      const taskParts = toA2AParts([
        {functionCall: {id: 'call_1', name: 'myFunc', args: {}}},
      ]);
      const task = {
        id: 't1',
        contextId: 'c1',
        kind: 'task',
        status: {
          state: 'input-required',
          message: {
            parts: taskParts,
          },
        },
      } as Task;
      const genAIContent = {
        parts: [
          {functionResponse: {id: 'call_1', name: 'myFunc', response: {}}},
        ],
      } as GenAIContent;

      expect(check(task, genAIContent)).toBeUndefined();
    });

    it('returns Error event if matching response does NOT exist in genAIContent', () => {
      const taskParts = toA2AParts([
        {functionCall: {id: 'call_1', name: 'myFunc', args: {}}},
      ]);
      const task = {
        id: 'taskId1',
        contextId: 'contextId1',
        kind: 'task',
        status: {
          state: 'input-required',
          message: {
            parts: taskParts,
          },
        },
      } as Task;
      const genAIContent = {
        parts: [{text: 'I can not do that.'}],
      } as GenAIContent;

      const result = check(task, genAIContent);
      expect(result).toBeDefined();
      expect(result!.kind).toBe('status-update');
      expect(result!.status?.state).toBe('input-required');

      const parts = result!.status?.message?.parts;
      expect(parts).toBeDefined();
      expect(parts!.length).toBe(2);
      expect((parts![0] as DataPart)?.data?.id).toBe('call_1');
      expect((parts![1] as TextPart)?.text).toContain(
        'No input provided for function call id call_1',
      );
      expect(parts![1].metadata?.validation_error).toBe(true);
    });

    it('returns undefined if status message has no functionCall parts', () => {
      const taskParts = toA2AParts([{text: 'Please answer'}]);
      const task = {
        id: 'taskId1',
        contextId: 'contextId1',
        kind: 'task',
        status: {
          state: 'input-required',
          message: {
            parts: taskParts,
          },
        },
      } as Task;
      const genAIContent = {
        parts: [{text: 'Sure!'}],
      } as GenAIContent;

      expect(check(task, genAIContent)).toBeUndefined();
    });

    /** The event a pause leaves in the session: a long-running call, unanswered. */
    function pendingCallEvent(id: string): AdkEvent {
      return createEvent({
        author: 'agent',
        content: {
          role: 'model',
          parts: [
            {functionCall: {id, name: 'adk_request_confirmation', args: {}}},
          ],
        },
        longRunningToolIds: [id],
      });
    }

    it('holds a pause open across a new task in the same context', () => {
      // The client abandons the task carrying the gate and opens a fresh one.
      // The session still has the pause, so an unrelated message is refused.
      const result = check(
        undefined,
        {parts: [{text: 'never mind, do something else'}]} as GenAIContent,
        [pendingCallEvent('gate-1')],
      );

      expect(result?.status?.state).toBe('input-required');
      const parts = result!.status?.message?.parts;
      expect((parts![0] as DataPart)?.data?.id).toBe('gate-1');
      expect((parts![1] as TextPart)?.text).toContain(
        'No input provided for function call id gate-1',
      );
    });

    it('lets the answer to a session pause through', () => {
      expect(
        check(
          undefined,
          {
            parts: [
              {
                functionResponse: {
                  id: 'gate-1',
                  name: 'adk_request_confirmation',
                  response: {confirmed: true},
                },
              },
            ],
          } as GenAIContent,
          [pendingCallEvent('gate-1')],
        ),
      ).toBeUndefined();
    });

    it('ignores a pause the session already answered', () => {
      const answered = createEvent({
        author: 'user',
        content: {
          role: 'user',
          parts: [
            {
              functionResponse: {
                id: 'gate-1',
                name: 'adk_request_confirmation',
                response: {confirmed: true},
              },
            },
          ],
        },
      });

      expect(
        check(
          undefined,
          {parts: [{text: 'and now something else'}]} as GenAIContent,
          [pendingCallEvent('gate-1'), answered],
        ),
      ).toBeUndefined();
    });

    it('does not treat a long-running tool call as a pause', () => {
      // `isLongRunning` marks a tool that takes its time, not one waiting on a
      // person — and one that returns nothing never gets a response event, so
      // treating it as a pause would wedge the conversation shut for good.
      const longRunning = createEvent({
        author: 'agent',
        content: {
          role: 'model',
          parts: [
            {functionCall: {id: 'slow-1', name: 'render_video', args: {}}},
          ],
        },
        longRunningToolIds: ['slow-1'],
      });

      expect(
        check(undefined, {parts: [{text: 'any news?'}]} as GenAIContent, [
          longRunning,
        ]),
      ).toBeUndefined();
    });

    it('holds the pause for a credential request too', () => {
      // All three `adk_request_*` kinds count as waiting on a person, and the
      // id that answers each is whichever one the framework's own helper picks
      // — the credential kind also carries one in `args.function_call_id`.
      const credentialRequest = createEvent({
        author: 'agent',
        content: {
          role: 'model',
          parts: [
            {
              functionCall: {
                id: 'adk-credential-call',
                name: 'adk_request_credential',
                args: {function_call_id: 'tool-call-1', auth_config: {}},
              },
            },
          ],
        },
      });

      const result = check(
        undefined,
        {parts: [{text: 'never mind'}]} as GenAIContent,
        [credentialRequest],
      );

      expect(result?.status?.state).toBe('input-required');
      expect((result!.status?.message?.parts![1] as TextPart)?.text).toContain(
        'No input provided for function call id adk-credential-call',
      );
    });

    it('ignores an ordinary tool call, and events with nothing in them', () => {
      const ordinary = createEvent({
        author: 'agent',
        content: {
          role: 'model',
          parts: [{functionCall: {id: 'call-1', name: 'lookup', args: {}}}],
        },
      });
      const contentless = createEvent({author: 'agent'});

      expect(
        check(undefined, {parts: [{text: 'hello'}]} as GenAIContent, [
          ordinary,
          contentless,
        ]),
      ).toBeUndefined();
    });

    it('forwards a2aPartConverter and genAIPartConverter when validating unanswered requests', () => {
      const a2aPartConverter = vi.fn<A2APartToGenAIPartConverter>(() => ({
        functionCall: {id: 'custom-call', name: 'askUser', args: {}},
      }));
      const genAIPartConverter = vi.fn<GenAIPartToA2APartConverter>((part) => ({
        kind: 'data',
        data: {id: part.functionCall?.id, customOutgoing: true},
        metadata: {adk_type: 'function_call'},
      }));
      const task = {
        id: 'task-1',
        contextId: 'ctx-1',
        kind: 'task',
        status: {
          state: 'input-required',
          message: {
            kind: 'message',
            messageId: 'msg-1',
            role: 'agent',
            parts: [{kind: 'text', text: 'custom-encoded-request'}],
          },
        },
      } as Task;

      const result = getUnansweredRequestEvent({
        taskId: 'task-1',
        contextId: 'ctx-1',
        task,
        sessionEvents: [],
        genAIContent: {parts: [{text: 'unrelated'}]} as GenAIContent,
        a2aPartConverter,
        genAIPartConverter,
      });

      expect(a2aPartConverter).toHaveBeenCalledTimes(1);
      expect(genAIPartConverter).toHaveBeenCalledTimes(1);
      expect(result?.status.message?.parts).toEqual([
        {
          kind: 'data',
          data: {id: 'custom-call', customOutgoing: true},
          metadata: {adk_type: 'function_call'},
        },
        {
          kind: 'text',
          text: 'No input provided for function call id custom-call',
          metadata: {validation_error: true},
        },
      ]);
    });

    it('ignores partial events in sessionEvents when scanning for unanswered requests', () => {
      const partialRequest = createEvent({
        author: 'agent',
        partial: true,
        longRunningToolIds: ['partial-gate-1'],
        content: {
          role: 'model',
          parts: [
            {
              functionCall: {
                id: 'partial-gate-1',
                name: 'adk_request_confirmation',
                args: {},
              },
            },
          ],
        },
      });

      expect(
        check(undefined, {parts: [{text: 'hello'}]}, [partialRequest]),
      ).toBeUndefined();
    });
  });
});
