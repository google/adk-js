/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {Schema, Type} from '@google/genai';
import {describe, expect, it} from 'vitest';
import {z as z3} from 'zod/v3';
import {z as z4} from 'zod/v4';
import {AuthCredentialTypes} from '../../src/auth/auth_credential.js';
import {AuthConfig} from '../../src/auth/auth_tool.js';
import type {Event} from '../../src/events/event.js';
import {tempInternalStateKey} from '../../src/sessions/internal_state.js';
import {State} from '../../src/sessions/state.js';
import {toJsonSchema} from '../../src/utils/schema.js';
import {
  isRequestInput,
  RequestInput,
} from '../../src/workflow/request_input.js';
import {
  createRequestInputEvent,
  createRequestInputResponse,
  getRequestInputInterruptIds,
  hasAuthCredential,
  hasRequestInputFunctionCall,
  interruptResponseMismatch,
  processAuthResume,
  REQUEST_INPUT_FUNCTION_CALL_NAME,
  responseSchemasByInterruptId,
} from '../../src/workflow/utils/hitl_utils.js';
import {unwrapResponse} from '../../src/workflow/utils/rehydration_utils.js';

/** Extracts the first function-call args from an event. */
function firstFunctionCall(event: Event) {
  return event.content?.parts?.[0]?.functionCall;
}

describe('RequestInput', () => {
  it('auto-generates an interrupt id when omitted', () => {
    const ri = new RequestInput();
    expect(typeof ri.interruptId).toBe('string');
    expect(ri.interruptId.length).toBeGreaterThan(0);
    expect(ri.payload).toBeUndefined();
    expect(ri.message).toBeUndefined();
    expect(ri.responseSchema).toBeUndefined();
  });

  it('keeps the provided fields', () => {
    const ri = new RequestInput({
      interruptId: 'i1',
      payload: {a: 1},
      message: 'm',
    });
    expect(ri.interruptId).toBe('i1');
    expect(ri.payload).toEqual({a: 1});
    expect(ri.message).toBe('m');
  });
});

describe('isRequestInput', () => {
  it('recognizes a RequestInput instance', () => {
    expect(isRequestInput(new RequestInput())).toBe(true);
  });

  it('rejects look-alikes and non-objects', () => {
    expect(isRequestInput({interruptId: 'x'})).toBe(false);
    expect(isRequestInput(null)).toBe(false);
    expect(isRequestInput('i1')).toBe(false);
  });
});

describe('createRequestInputEvent', () => {
  it('builds an interrupt event with a request_input function call', () => {
    const ri = new RequestInput({
      interruptId: 'i1',
      message: 'pick',
      payload: {x: 1},
    });
    const event = createRequestInputEvent(ri);
    const fc = firstFunctionCall(event);

    expect(fc?.name).toBe(REQUEST_INPUT_FUNCTION_CALL_NAME);
    expect(fc?.id).toBe('i1');
    expect(fc?.args).toMatchObject({
      interruptId: 'i1',
      message: 'pick',
      payload: {x: 1},
      response_schema: null,
    });
    expect(event.longRunningToolIds).toEqual(['i1']);
    expect(hasRequestInputFunctionCall(event)).toBe(true);
    expect(getRequestInputInterruptIds(event)).toEqual(['i1']);
  });

  it('converts a Zod v4 responseSchema to a JSON schema', () => {
    const ri = new RequestInput({
      responseSchema: z4.object({answer: z4.string()}),
    });
    const args = firstFunctionCall(createRequestInputEvent(ri))?.args as Record<
      string,
      unknown
    >;
    expect(args['response_schema']).toMatchObject({type: 'object'});
  });

  it('converts a Zod v3 responseSchema to a JSON schema', () => {
    const ri = new RequestInput({
      responseSchema: z3.object({answer: z3.string()}),
    });
    const args = firstFunctionCall(createRequestInputEvent(ri))?.args as Record<
      string,
      unknown
    >;
    expect(args['response_schema']).toMatchObject({type: 'object'});
  });

  it('converts a genai Schema responseSchema to a JSON schema', () => {
    const schema: Schema = {
      type: Type.OBJECT,
      properties: {answer: {type: Type.STRING}},
    };
    const ri = new RequestInput({responseSchema: schema});
    const args = firstFunctionCall(createRequestInputEvent(ri))?.args as Record<
      string,
      unknown
    >;
    // Emitted in the same JSON Schema dialect as a Zod responseSchema, so a
    // client reading this field does not have to handle two type spellings.
    expect(args['response_schema']).toEqual({
      type: 'object',
      properties: {answer: {type: 'string'}},
    });
  });

  it('names the schema arg the way clients read it', () => {
    const args = firstFunctionCall(
      createRequestInputEvent(
        new RequestInput({responseSchema: z4.object({answer: z4.string()})}),
      ),
    )?.args as Record<string, unknown>;

    expect(Object.keys(args)).toEqual([
      'interruptId',
      'payload',
      'message',
      'response_schema',
    ]);
  });
});

describe('createRequestInputResponse', () => {
  it('builds a function-response part for the interrupt', () => {
    const part = createRequestInputResponse('i1', {value: 5});
    expect(part.functionResponse).toEqual({
      id: 'i1',
      name: REQUEST_INPUT_FUNCTION_CALL_NAME,
      response: {value: 5},
    });
  });
});

describe('auth gate', () => {
  const apiKeyConfig = (): AuthConfig => ({
    credentialKey: 'testKey',
    authScheme: {type: 'apiKey', name: 'testKey', in: 'header'},
    rawAuthCredential: {authType: AuthCredentialTypes.API_KEY},
  });

  it('reports no credential for an empty state', () => {
    expect(hasAuthCredential(apiKeyConfig(), new State())).toBe(false);
  });

  it('stores an API-key credential from a plain resume value', async () => {
    const authConfig = apiKeyConfig();
    const state = new State();

    await processAuthResume({responseData: 'my-key', authConfig, state});

    expect(hasAuthCredential(authConfig, state)).toBe(true);
    expect(state.get(tempInternalStateKey('auth_testKey'))).toEqual({
      authType: 'apiKey',
      apiKey: 'my-key',
    });
    expect(state.get('temp:testKey')).toBeUndefined();
  });
});

describe('responseSchemasByInterruptId', () => {
  it('recovers the schema an interrupt declared, keyed by id', () => {
    const event = createRequestInputEvent(
      new RequestInput({
        interruptId: 'i1',
        responseSchema: z4.object({userResponse: z4.string()}),
      }),
    );

    const schemas = responseSchemasByInterruptId([event]);

    expect(schemas.get('i1')).toMatchObject({type: 'object'});
  });

  it('omits interrupts that declared no schema', () => {
    const event = createRequestInputEvent(
      new RequestInput({interruptId: 'i1'}),
    );

    expect(responseSchemasByInterruptId([event]).has('i1')).toBe(false);
  });
});

describe('interruptResponseMismatch', () => {
  const objectSchema = toJsonSchema(z4.object({userResponse: z4.string()}));

  it('accepts a reply matching the declared schema', () => {
    expect(
      interruptResponseMismatch('i1', {userResponse: 'yes'}, objectSchema),
    ).toBeUndefined();
  });

  it('reports a reply in the wrong shape, naming the interrupt', () => {
    // The `{response: x}` envelope a client reaches for instead of `{result: x}`:
    // it is not unwrapped, so the whole object arrives as the node's input.
    expect(
      interruptResponseMismatch('i1', {response: '21'}, objectSchema),
    ).toMatch(/reply to interrupt 'i1' does not match/i);
  });

  it('explains how a structured reply is expected to look', () => {
    expect(
      interruptResponseMismatch('i1', {response: '21'}, objectSchema),
    ).toMatch(/\{result: <value>\}/);
  });

  it('says the interrupt can be answered again', () => {
    expect(
      interruptResponseMismatch('i1', {response: '21'}, objectSchema),
    ).toMatch(/still waiting/i);
  });

  it('passes through when the interrupt declared no schema', () => {
    expect(
      interruptResponseMismatch('i1', {anything: true}, undefined),
    ).toBeUndefined();
  });

  it('passes through when the schema cannot be compiled', () => {
    expect(
      interruptResponseMismatch('i1', 'anything', {
        $ref: 'https://example.com/unresolvable.json',
      }),
    ).toBeUndefined();
  });

  it('lets a bare-text reply through an object schema, as plain text does', () => {
    expect(
      interruptResponseMismatch(
        'i1',
        unwrapResponse({result: 'the museum and the lunch'}),
        objectSchema,
      ),
    ).toBeUndefined();
  });

  it('checks the unwrapped value, so {result: x} satisfies a bare schema', () => {
    const stringSchema = toJsonSchema(z4.string());
    expect(
      interruptResponseMismatch(
        'i1',
        // Not '21': that would unwrap to a number and pass as a scalar rather
        // than as the string this asserts about.
        unwrapResponse({result: 'twenty-one'}),
        stringSchema,
      ),
    ).toBeUndefined();
  });
});

describe('unwrapResponse', () => {
  it('parses a structured reply the frontend sent as text', () => {
    expect(unwrapResponse({result: '{"userResponse":"yes"}'})).toEqual({
      userResponse: 'yes',
    });
  });

  it('leaves text that is not JSON alone', () => {
    expect(unwrapResponse({result: 'approve'})).toBe('approve');
  });

  it('parses any string that is JSON when no schema was declared', () => {
    // The envelope does not say whether the text is structured, so with nothing
    // else to go on a plain answer that happens to be valid JSON is converted
    // too. Python's `_unwrap_response` does the same.
    expect(unwrapResponse({result: '42'})).toBe(42);
    expect(unwrapResponse({result: 'true'})).toBe(true);
  });

  it('keeps text verbatim when the schema declared a string', () => {
    const stringSchema = toJsonSchema(z4.string());
    // "42" answering a z.string() interrupt reached the node as the number 42
    // and crashed it on the first string method.
    expect(unwrapResponse({result: '42'}, stringSchema)).toBe('42');
    expect(unwrapResponse({result: 'true'}, stringSchema)).toBe('true');
    expect(unwrapResponse({result: 'null'}, stringSchema)).toBe('null');
    expect(unwrapResponse({result: '1e3'}, stringSchema)).toBe('1e3');
    expect(unwrapResponse({result: '{"a":1}'}, stringSchema)).toBe('{"a":1}');
  });

  it('keeps text verbatim for an enum or a union that takes a string', () => {
    expect(unwrapResponse({result: '42'}, toJsonSchema(z4.enum(['42'])))).toBe(
      '42',
    );
    expect(
      unwrapResponse({result: '42'}, toJsonSchema(z4.string().nullable())),
    ).toBe('42');
    expect(
      unwrapResponse(
        {result: '42'},
        toJsonSchema(z4.union([z4.string(), z4.number()])),
      ),
    ).toBe('42');
  });

  it('still parses text when the schema cannot accept a string', () => {
    expect(unwrapResponse({result: '42'}, toJsonSchema(z4.number()))).toBe(42);
    expect(
      unwrapResponse(
        {result: '{"a":1}'},
        toJsonSchema(z4.object({a: z4.number()})),
      ),
    ).toEqual({a: 1});
  });

  describe('a declared result field', () => {
    const schema = toJsonSchema(z4.object({result: z4.string()}));
    const optionalResult = toJsonSchema(
      z4.looseObject({result: z4.string().optional()}),
    );

    it.each(['{}', '{"other":true}', '{"result":42}', '42'])(
      'keeps literal JSON text %s as the field value',
      (text) => {
        expect(unwrapResponse({result: text}, optionalResult)).toEqual({
          result: text,
        });
      },
    );

    it('decodes a complete reply sent as JSON text', () => {
      expect(unwrapResponse({result: '{"result":"approved"}'}, schema)).toEqual(
        {result: 'approved'},
      );
    });

    it('unwraps an object envelope when the outer reply does not match', () => {
      expect(unwrapResponse({result: {result: 'approved'}}, schema)).toEqual({
        result: 'approved',
      });
    });

    it('keeps a valid nested value when both objects match the schema', () => {
      const nested = toJsonSchema(
        z4.looseObject({
          result: z4.object({approved: z4.boolean()}).optional(),
        }),
      );
      const response = {result: {approved: true}};

      expect(unwrapResponse(response, nested)).toEqual(response);
    });

    it('preserves the field for a nullable object schema', () => {
      const nullable = toJsonSchema(
        z4.object({result: z4.string()}).nullable(),
      );
      expect(unwrapResponse({result: 'approved'}, nullable)).toEqual({
        result: 'approved',
      });
    });

    it('decodes a complete reply with a reused Zod v3 field schema', () => {
      const text = z3.string();
      const reused = toJsonSchema(
        z3.object({note: text.optional(), result: text}),
      );
      expect(reused).toHaveProperty(['properties', 'result', '$ref']);
      expect(unwrapResponse({result: '{"result":"approved"}'}, reused)).toEqual(
        {result: 'approved'},
      );
    });

    it('uses fields declared across an intersection of reply schemas', () => {
      const intersection = toJsonSchema(
        z3.intersection(
          z3.object({result: z3.string()}).passthrough(),
          z3.object({note: z3.string().optional()}).passthrough(),
        ),
      );
      expect(unwrapResponse({result: 'approved'}, intersection)).toEqual({
        result: 'approved',
      });
      const reply = {result: 'approved', note: 'reviewed'};
      expect(
        unwrapResponse({result: JSON.stringify(reply)}, intersection),
      ).toEqual(reply);
    });

    it('preserves the field when the object schema is a root reference', () => {
      const referenced = toJsonSchema(
        z4.object({result: z4.string()}).meta({id: 'hitl-decision'}),
      );
      expect(referenced).toHaveProperty('$ref');
      expect(unwrapResponse({result: 'approved'}, referenced)).toEqual({
        result: 'approved',
      });
    });
  });

  it('leaves a non-string result alone whatever the schema says', () => {
    expect(unwrapResponse({result: 42}, toJsonSchema(z4.string()))).toBe(42);
  });

  it('passes a value that is not a {result: x} envelope through', () => {
    expect(unwrapResponse({userResponse: 'yes'})).toEqual({
      userResponse: 'yes',
    });
    expect(unwrapResponse({result: 'a', hint: 'b'})).toEqual({
      result: 'a',
      hint: 'b',
    });
  });
});
