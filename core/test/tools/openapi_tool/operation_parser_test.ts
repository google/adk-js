/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {OperationParser, RestApiTool, type ApiParameter} from '@google/adk';
import {OpenAPIV3} from 'openapi-types';
import {describe, expect, it} from 'vitest';

describe('OperationParser', () => {
  it('should throw error if operationId is missing', () => {
    const op: OpenAPIV3.OperationObject = {
      responses: {},
    };
    const parser = new OperationParser(op);
    expect(() => parser.getFunctionName()).toThrow('Operation ID is missing');
  });

  it('should parse array request body', () => {
    const op: OpenAPIV3.OperationObject = {
      operationId: 'testOp',
      requestBody: {
        content: {
          'application/json': {
            schema: {
              type: 'array',
              items: {type: 'string'},
            },
          },
        },
      },
      responses: {},
    };

    const parser = new OperationParser(op);
    const params = parser.getParameters();

    expect(params.length).toBe(1);
    expect(params[0].name).toBe('body');
    expect(params[0].paramLocation).toBe('body');
    expect(params[0].paramSchema.type).toBe('array');
  });

  it('should parse primitive request body', () => {
    const op: OpenAPIV3.OperationObject = {
      operationId: 'testOp',
      requestBody: {
        content: {
          'application/json': {
            schema: {
              type: 'string',
            },
          },
        },
      },
      responses: {},
    };

    const parser = new OperationParser(op);
    const params = parser.getParameters();

    expect(params.length).toBe(1);
    expect(params[0].name).toBe('body');
    expect(params[0].paramLocation).toBe('body');
    expect(params[0].paramSchema.type).toBe('string');
  });

  it('should parse response schema', () => {
    const op: OpenAPIV3.OperationObject = {
      operationId: 'testOp',
      responses: {
        '200': {
          description: 'OK',
          content: {
            'application/json': {
              schema: {
                type: 'object',
                properties: {
                  id: {type: 'integer'},
                },
              },
            },
          },
        },
      },
    };

    const parser = new OperationParser(op);
    const schema = parser.getJsonSchema();

    expect(schema).toBeTruthy();
    expect(schema.title).toBe('testOp_Arguments');
  });

  it('should emit an empty required array when no argument is required', () => {
    const op: OpenAPIV3.OperationObject = {
      operationId: 'listItems',
      parameters: [
        {
          name: 'limit',
          in: 'query',
          required: false,
          schema: {type: 'integer'},
        },
      ],
      responses: {},
    };

    const schema = new OperationParser(op).getJsonSchema();

    expect(schema.required).toEqual([]);
    expect(Array.isArray(schema.required)).toBe(true);
    expect(schema.properties).toHaveProperty('limit');
  });

  it('should list required argument names when some are required', () => {
    const op: OpenAPIV3.OperationObject = {
      operationId: 'getUser',
      parameters: [
        {name: 'userId', in: 'path', required: true, schema: {type: 'string'}},
        {
          name: 'verbose',
          in: 'query',
          required: false,
          schema: {type: 'boolean'},
        },
      ],
      responses: {},
    };

    const schema = new OperationParser(op).getJsonSchema();

    expect(schema.required).toEqual(['user_id']);
    expect(schema.properties).toHaveProperty('verbose');
  });

  it('should emit an empty required array for an operation with no parameters', () => {
    const op: OpenAPIV3.OperationObject = {
      operationId: 'ping',
      responses: {},
    };

    const schema = new OperationParser(op).getJsonSchema();

    expect(schema.required).toEqual([]);
    expect(schema.properties).toEqual({});
  });

  it('should serialize the required array', () => {
    const op: OpenAPIV3.OperationObject = {
      operationId: 'listItems',
      parameters: [
        {
          name: 'limit',
          in: 'query',
          required: false,
          schema: {type: 'integer'},
        },
      ],
      responses: {},
    };

    const schema = new OperationParser(op).getJsonSchema();

    expect(JSON.parse(JSON.stringify(schema))).toHaveProperty('required', []);
  });

  it('should parse a request body whose media type omits the schema', () => {
    const op: OpenAPIV3.OperationObject = {
      operationId: 'testOp',
      requestBody: {
        description: 'Arbitrary JSON payload.',
        content: {'application/json': {}},
      },
      responses: {},
    };

    const parser = new OperationParser(op);
    const params = parser.getParameters();

    expect(params.length).toBe(1);
    expect(params[0].name).toBe('body');
    expect(params[0].originalName).toBe('body');
    expect(params[0].paramLocation).toBe('body');
    expect(params[0].paramSchema).toEqual({});
    expect(params[0].description).toBe('Arbitrary JSON payload.');
  });

  it('should omit parameters for an unconstrained object body by default', () => {
    const op: OpenAPIV3.OperationObject = {
      operationId: 'testOp',
      requestBody: {
        description: 'Unconstrained object body.',
        content: {'application/json': {schema: {type: 'object'}}},
      },
      responses: {},
    };

    const parser = new OperationParser(op);
    expect(parser.getParameters()).toHaveLength(0);
  });

  it('should emit a whole-body parameter for an unconstrained object body when option is set', () => {
    const op: OpenAPIV3.OperationObject = {
      operationId: 'testOp',
      requestBody: {
        description: 'Unconstrained object body.',
        content: {'application/json': {schema: {type: 'object'}}},
      },
      responses: {},
    };

    const parser = new OperationParser(op, {
      unconstrainedObjectBodyAsParameter: true,
    });
    const params = parser.getParameters();

    expect(params).toHaveLength(1);
    expect(params[0].name).toBe('body');
    expect(params[0].originalName).toBe('');
    expect(params[0].paramLocation).toBe('body');
    expect(params[0].paramSchema).toEqual({type: 'object'});
  });

  it('should advertise the body argument for a schema-less request body', () => {
    const op: OpenAPIV3.OperationObject = {
      operationId: 'testOp',
      requestBody: {
        description: 'Arbitrary JSON payload.',
        content: {'application/json': {}},
      },
      responses: {},
    };

    const parser = new OperationParser(op);

    expect(parser.getJsonSchema().properties).toHaveProperty('body');
  });

  it.each<[string, OpenAPIV3.SchemaObject]>([
    ['array', {type: 'array', items: {type: 'string'}}],
    ['primitive', {type: 'string'}],
    ['unconstrained object', {type: 'object'}],
  ])(
    'should require a whole-body %s parameter only when requestBody.required is true',
    (_, schema) => {
      const requiredArgs = (required?: boolean) =>
        new OperationParser(
          {
            operationId: 'testOp',
            requestBody: {required, content: {'application/json': {schema}}},
            responses: {},
          },
          {unconstrainedObjectBodyAsParameter: true},
        ).getJsonSchema().required;

      expect(requiredArgs(true)).toEqual(['body']);
      expect(requiredArgs(false)).toEqual([]);
      expect(requiredArgs(undefined)).toEqual([]);
    },
  );

  it('should parse no parameter for a request body with empty content', () => {
    const op: OpenAPIV3.OperationObject = {
      operationId: 'testOp',
      requestBody: {
        description: 'Arbitrary JSON payload.',
        content: {},
      },
      responses: {},
    };

    const parser = new OperationParser(op);

    expect(parser.getParameters()).toEqual([]);
  });

  it('should use the first 2xx media type that declares a schema', () => {
    const op: OpenAPIV3.OperationObject = {
      operationId: 'getPet',
      responses: {
        '200': {
          description: 'OK',
          content: {
            'text/plain': {},
            'application/json': {
              schema: {type: 'object', properties: {id: {type: 'integer'}}},
            },
          },
        },
      },
    };

    const returnValue = new OperationParser(op).getReturnValue();

    expect(returnValue?.paramSchema.type).toBe('object');
    expect(returnValue?.paramSchema.properties?.['id']).toBeDefined();
  });

  it('should keep an empty return schema when no media type declares a schema', () => {
    const op: OpenAPIV3.OperationObject = {
      operationId: 'getPet',
      responses: {
        '200': {
          description: 'OK',
          content: {'text/plain': {}, 'application/xml': {}},
        },
      },
    };

    const returnValue = new OperationParser(op).getReturnValue();

    expect(returnValue?.paramSchema).toEqual({});
    expect(returnValue?.name).toBe('return');
  });

  it('should scan the media types of the lowest 2xx response only', () => {
    const op: OpenAPIV3.OperationObject = {
      operationId: 'getPet',
      responses: {
        '201': {
          description: 'Created',
          content: {'application/json': {schema: {type: 'string'}}},
        },
        '200': {
          description: 'OK',
          content: {
            'text/plain': {},
            'application/json': {schema: {type: 'boolean'}},
          },
        },
      },
    };

    const returnValue = new OperationParser(op).getReturnValue();

    expect(returnValue?.paramSchema.type).toBe('boolean');
  });

  it('should skip a media type whose schema is an unresolved reference', () => {
    const op: OpenAPIV3.OperationObject = {
      operationId: 'getPet',
      responses: {
        '200': {
          description: 'OK',
          content: {
            'application/json': {schema: {$ref: '#/components/schemas/Pet'}},
            'application/xml': {schema: {type: 'string'}},
          },
        },
      },
    };

    const returnValue = new OperationParser(op).getReturnValue();

    expect(returnValue?.paramSchema.type).toBe('string');
  });

  it('leaves a JavaScript-only keyword alone, as adk-python does', () => {
    const op: OpenAPIV3.OperationObject = {
      operationId: 'testOp',
      parameters: [{name: 'function', in: 'query', schema: {type: 'string'}}],
      responses: {},
    };
    expect(new OperationParser(op).getParameters()[0].name).toBe('function');
  });
  it('should parse a JSON string operation', () => {
    const parser = new OperationParser(
      JSON.stringify({
        operationId: 'stringOp',
        parameters: [{name: 'q', in: 'query', schema: {type: 'integer'}}],
        responses: {},
      }),
    );

    expect(parser.getFunctionName()).toBe('string_op');
    expect(parser.getParameters().length).toBe(1);
    expect(parser.getParameters()[0].originalName).toBe('q');
    expect(parser.getParameters()[0].paramSchema).toEqual({type: 'integer'});
  });
  it('should give the Any type hint for an unrecognised schema type', () => {
    // Only reachable through an untyped input: the OperationObject type
    // permits none of these as a schema `type`.
    const parser = new OperationParser(
      JSON.stringify({
        operationId: 'bogusOp',
        responses: {
          '200': {
            description: 'OK',
            content: {'application/json': {schema: {type: 'bogus'}}},
          },
        },
      }),
    );

    expect(parser.getReturnTypeHint()).toBe('Any');
  });
  it('should skip parsing when shouldParse is false', () => {
    const op: OpenAPIV3.OperationObject = {
      operationId: 'skippedOp',
      parameters: [{name: 'q', in: 'query', schema: {type: 'string'}}],
      responses: {
        '200': {
          description: 'OK',
          content: {'application/json': {schema: {type: 'string'}}},
        },
      },
    };

    const parser = new OperationParser(op, {shouldParse: false});

    expect(parser.getParameters()).toEqual([]);
    expect(parser.getReturnValue()).toBeUndefined();
    expect(parser.getReturnTypeHint()).toBe('Any');
  });
  it('should load a parser without a return value', () => {
    const params: ApiParameter[] = [
      {
        originalName: 'p1',
        paramLocation: 'query',
        paramSchema: {type: 'string'},
        name: 'p1',
        required: true,
      },
    ];

    const parser = OperationParser.load({operationId: 'loadedOp'}, params);

    expect(parser.getParameters()).toBe(params);
    expect(parser.getReturnValue()).toBeUndefined();
    expect(parser.getFunctionName()).toBe('loaded_op');
  });
  it('should keep original names when preservePropertyNames is set', () => {
    const op: OpenAPIV3.OperationObject = {
      operationId: 'getPetById',
      requestBody: {
        content: {
          'application/json': {
            schema: {
              type: 'object',
              properties: {petName: {type: 'string'}},
            },
          },
        },
      },
      responses: {},
    };

    const parser = new OperationParser(op, {preservePropertyNames: true});

    expect(parser.getFunctionName()).toBe('getPetById');
    expect(parser.getParameters()[0].name).toBe('petName');
  });
  it('should omit the returns block when no response qualifies', () => {
    const op: OpenAPIV3.OperationObject = {
      operationId: 'bareOp',
      summary: 'Bare summary',
      responses: {},
    };

    const pydoc = new OperationParser(op).getPydocString();

    expect(pydoc).toContain('Bare summary');
    expect(pydoc).toContain('Args:');
    expect(pydoc).not.toContain('Returns');
  });
  it('should fall back to the description when there is no summary', () => {
    const op: OpenAPIV3.OperationObject = {
      operationId: 'describedOp',
      description: 'Only a description',
      responses: {},
    };

    expect(new OperationParser(op).getPydocString()).toContain(
      'Only a description',
    );
  });
  it('should return an empty auth scheme name for an empty security entry', () => {
    const op: OpenAPIV3.OperationObject = {
      operationId: 'emptySecurityOp',
      security: [{}],
      responses: {},
    };

    expect(new OperationParser(op).getAuthSchemeName()).toBe('');
  });
  it('should skip a non-numeric response key when picking the return doc', () => {
    const op: OpenAPIV3.OperationObject = {
      operationId: 'defaultResponseOp',
      responses: {
        default: {
          description: 'Fallback',
          content: {'application/json': {schema: {type: 'string'}}},
        },
        '200': {
          description: 'Numeric success',
          content: {'application/json': {schema: {type: 'integer'}}},
        },
      },
    };

    const pydoc = new OperationParser(op).getPydocString();

    expect(pydoc).toContain('Returns (int): Numeric success');
  });
  it('should handle an operation that declares no responses', () => {
    // A plain object may omit `responses`, which the OperationObject type
    // requires.
    const parser = new OperationParser({operationId: 'noResponsesOp'});

    expect(parser.getReturnTypeHint()).toBe('Any');
    expect(parser.getPydocString()).not.toContain('Returns');
  });
  it('should ignore a request body whose content is empty', () => {
    const op: OpenAPIV3.OperationObject = {
      operationId: 'emptyBodyOp',
      requestBody: {content: {}},
      responses: {},
    };

    expect(new OperationParser(op).getParameters()).toEqual([]);
  });
  it('should list required parameters in the JSON schema', () => {
    const op: OpenAPIV3.OperationObject = {
      operationId: 'requiredOp',
      parameters: [
        {name: 'needed', in: 'query', required: true, schema: {type: 'string'}},
        {name: 'optional', in: 'query', schema: {type: 'string'}},
      ],
      responses: {},
    };

    const schema = new OperationParser(op).getJsonSchema();

    expect(schema.required).toEqual(['needed']);
  });
  it('should give List[Any] for an unrecognised array item type', () => {
    // Only reachable through an untyped input, as with the scalar case above.
    const parser = new OperationParser(
      JSON.stringify({
        operationId: 'bogusArrayOp',
        responses: {
          '200': {
            description: 'OK',
            content: {
              'application/json': {
                schema: {type: 'array', items: {type: 'bogus'}},
              },
            },
          },
        },
      }),
    );

    expect(parser.getReturnTypeHint()).toBe('List[Any]');
  });

  describe('parameter schema description', () => {
    it('should copy a non-empty parameter description to paramSchema and JSON schema when schema.description is undefined', () => {
      const inputSchema: OpenAPIV3.SchemaObject = {type: 'string'};
      const op: OpenAPIV3.OperationObject = {
        operationId: 'searchItems',
        parameters: [
          {
            name: 'queryText',
            in: 'query',
            description: 'Search query text',
            schema: inputSchema,
          },
        ],
        responses: {},
      };

      const parser = new OperationParser(op);
      const params = parser.getParameters();

      expect(params[0].paramSchema.description).toBe('Search query text');
      expect(parser.getJsonSchema().properties).toEqual({
        query_text: {
          type: 'string',
          description: 'Search query text',
        },
      });
      expect(inputSchema.description).toBeUndefined();
    });

    it('should copy a non-empty parameter description when schema.description is null in JSON input', () => {
      const parser = new OperationParser(
        JSON.stringify({
          operationId: 'searchItems',
          parameters: [
            {
              name: 'queryText',
              in: 'query',
              description: 'Search query text',
              schema: {type: 'string', description: null},
            },
          ],
          responses: {},
        }),
      );
      const params = parser.getParameters();

      expect(params[0].paramSchema.description).toBe('Search query text');
      expect(parser.getJsonSchema().properties).toEqual({
        query_text: {
          type: 'string',
          description: 'Search query text',
        },
      });
    });

    it('should preserve an existing schema.description over the parameter description', () => {
      const op: OpenAPIV3.OperationObject = {
        operationId: 'searchItems',
        parameters: [
          {
            name: 'queryText',
            in: 'query',
            description: 'Parameter description',
            schema: {
              type: 'string',
              description: 'Schema description',
            },
          },
        ],
        responses: {},
      };

      const parser = new OperationParser(op);
      const params = parser.getParameters();

      expect(params[0].description).toBe('Parameter description');
      expect(params[0].paramSchema.description).toBe('Schema description');
      expect(parser.getJsonSchema().properties).toEqual({
        query_text: {
          type: 'string',
          description: 'Schema description',
        },
      });
    });

    it('should leave paramSchema.description undefined when parameter description is empty or omitted', () => {
      const op: OpenAPIV3.OperationObject = {
        operationId: 'searchItems',
        parameters: [
          {
            name: 'emptyDesc',
            in: 'query',
            description: '',
            schema: {type: 'string'},
          },
          {
            name: 'omittedDesc',
            in: 'query',
            schema: {type: 'integer'},
          },
        ],
        responses: {},
      };

      const parser = new OperationParser(op);
      const params = parser.getParameters();

      expect(params[0].paramSchema.description).toBeUndefined();
      expect(params[1].paramSchema.description).toBeUndefined();
    });

    it('should copy a non-empty parameter description when schema.description is an empty string', () => {
      const inputSchema: OpenAPIV3.SchemaObject = {
        type: 'string',
        description: '',
      };
      const op: OpenAPIV3.OperationObject = {
        operationId: 'searchItems',
        parameters: [
          {
            name: 'queryText',
            in: 'query',
            description: 'Search query text',
            schema: inputSchema,
          },
        ],
        responses: {},
      };

      const parser = new OperationParser(op);
      const params = parser.getParameters();

      expect(params[0].paramSchema.description).toBe('Search query text');
      expect(parser.getJsonSchema().properties).toEqual({
        query_text: {
          type: 'string',
          description: 'Search query text',
        },
      });
      expect(inputSchema.description).toBe('');
    });

    it('should default required to false when param.required is null in JSON input', () => {
      const parser = new OperationParser(
        JSON.stringify({
          operationId: 'searchItems',
          parameters: [
            {
              name: 'queryText',
              in: 'query',
              required: null,
              schema: {type: 'string'},
            },
          ],
          responses: {},
        }),
      );
      const params = parser.getParameters();

      expect(params[0].required).toBe(false);
      expect(parser.getJsonSchema().required).toEqual([]);
    });
  });

  describe('getDescription', () => {
    it('should return description when both description and summary are present', () => {
      const op: OpenAPIV3.OperationObject = {
        operationId: 'getPet',
        description: 'Detailed description of getPet',
        summary: 'Short summary of getPet',
        responses: {},
      };
      const parser = new OperationParser(op);
      expect(parser.getDescription()).toBe('Detailed description of getPet');
    });

    it('should fall back to summary when description is absent', () => {
      const op: OpenAPIV3.OperationObject = {
        operationId: 'getPet',
        summary: 'Short summary of getPet',
        responses: {},
      };
      const parser = new OperationParser(op);
      expect(parser.getDescription()).toBe('Short summary of getPet');
    });

    it('should return an empty string when neither description nor summary is defined', () => {
      const op: OpenAPIV3.OperationObject = {
        operationId: 'getPet',
        responses: {},
      };
      const parser = new OperationParser(op);
      expect(parser.getDescription()).toBe('');
    });
  });

  describe('getAuthSchemeName optional security', () => {
    it('should return an empty auth scheme name when optional security is listed first', () => {
      const op: OpenAPIV3.OperationObject = {
        operationId: 'listItems',
        security: [{}, {apiKey: []}],
        responses: {},
      };

      expect(new OperationParser(op).getAuthSchemeName()).toBe('');
    });

    it('should return an empty auth scheme name when optional security is listed last', () => {
      const op: OpenAPIV3.OperationObject = {
        operationId: 'listItems',
        security: [{apiKey: []}, {}],
        responses: {},
      };

      expect(new OperationParser(op).getAuthSchemeName()).toBe('');
    });
  });

  describe('prototype-safe JSON schema generation', () => {
    it('should define a "__proto__" parameter as an own property without mutating the prototype', () => {
      const op: OpenAPIV3.OperationObject = {
        operationId: 'protoParamOp',
        parameters: [
          {
            name: '__proto__',
            in: 'query',
            required: true,
            schema: {type: 'string'},
          },
        ],
        responses: {},
      };

      const schema = new OperationParser(op, {
        preservePropertyNames: true,
      }).getJsonSchema();
      const properties = schema.properties as Record<string, unknown>;

      expect(Object.getPrototypeOf(properties)).toBe(Object.prototype);
      expect(Object.hasOwn(properties, '__proto__')).toBe(true);
      expect(properties['__proto__']).toEqual({type: 'string'});
      expect('type' in properties).toBe(false);
      expect(schema.required).toEqual(['__proto__']);
    });

    it('should emit Any type hints for prototype-key parameter and return schema types', () => {
      const op: OpenAPIV3.OperationObject = JSON.parse(
        JSON.stringify({
          operationId: 'protoTypeOp',
          summary: 'Tests prototype-key schema types',
          parameters: [
            {
              name: 'directParam',
              in: 'query',
              schema: {type: 'constructor'},
            },
            {
              name: 'listParam',
              in: 'query',
              schema: {type: 'array', items: {type: 'toString'}},
            },
          ],
          responses: {
            '200': {
              description: 'Prototype return type',
              content: {
                'application/json': {
                  schema: {type: 'constructor'},
                },
              },
            },
          },
        }),
      );

      const parser = new OperationParser(op);

      expect(parser.getReturnTypeHint()).toBe('Any');
      expect(parser.getPydocString()).toContain('direct_param (Any): ');
      expect(parser.getPydocString()).toContain('list_param (List[Any]): ');
      expect(parser.getPydocString()).toContain(
        'Returns (Any): Prototype return type',
      );
    });

    it('should ignore inherited name and $ref properties when parsing operation entries', () => {
      const inheritedParam = Object.create({
        name: 'inheritedParam',
        in: 'query',
      }) as OpenAPIV3.ReferenceObject;
      inheritedParam.$ref = '#/components/parameters/Unresolved';

      const bodySchema = Object.create({
        $ref: '#/components/schemas/Inherited',
      }) as OpenAPIV3.SchemaObject;
      bodySchema.type = 'object';
      bodySchema.properties = {
        item: Object.assign(
          Object.create({
            $ref: '#/components/schemas/InheritedProp',
          }) as OpenAPIV3.SchemaObject,
          {type: 'string' as const},
        ),
      };

      const requestBody = Object.create({
        $ref: '#/components/requestBodies/Inherited',
      }) as OpenAPIV3.RequestBodyObject;
      requestBody.content = {'application/json': {schema: bodySchema}};

      const responseSchema = Object.create({
        $ref: '#/components/schemas/InheritedReturn',
      }) as OpenAPIV3.SchemaObject;
      responseSchema.type = 'integer';

      const response = Object.create({
        $ref: '#/components/responses/Inherited',
      }) as OpenAPIV3.ResponseObject;
      response.description = 'Ok';
      response.content = {'application/json': {schema: responseSchema}};

      const op: OpenAPIV3.OperationObject = {
        operationId: 'ownPropsOp',
        parameters: [inheritedParam],
        requestBody,
        responses: {'200': response},
      };

      const parser = new OperationParser(op);

      expect(parser.getParameters().map((p) => p.name)).toEqual(['item']);
      expect(parser.getReturnValue()?.paramSchema.type).toBe('integer');
    });

    it('should ignore inherited content properties on requestBody and response', () => {
      const requestBody = Object.create({
        content: {
          'application/json': {
            schema: {
              type: 'object',
              properties: {inheritedField: {type: 'string'}},
            },
          },
        },
      }) as OpenAPIV3.RequestBodyObject;
      const response = Object.create({
        content: {
          'application/json': {
            schema: {type: 'string'},
          },
        },
      }) as OpenAPIV3.ResponseObject;
      response.description = 'Inherited content only';

      const op: OpenAPIV3.OperationObject = {
        operationId: 'inheritedContentOp',
        requestBody,
        responses: {'200': response},
      };

      const parser = new OperationParser(op);

      expect(parser.getParameters()).toEqual([]);
      expect(parser.getReturnValue()?.paramSchema).toEqual({});
    });

    it('should skip non-object boolean property and response schemas', () => {
      const op: OpenAPIV3.OperationObject = JSON.parse(`{
        "operationId": "booleanSchemasOp",
        "requestBody": {
          "content": {
            "application/json": {
              "schema": {
                "type": "object",
                "properties": {
                  "allowed": true,
                  "disallowed": false,
                  "title": {"type": "string"}
                },
                "required": ["allowed", "title"]
              }
            }
          }
        },
        "responses": {
          "200": {
            "description": "Boolean response schema",
            "content": {
              "application/json": {
                "schema": true
              }
            }
          }
        }
      }`);

      const parser = new OperationParser(op);
      const jsonSchema = parser.getJsonSchema();

      expect(parser.getParameters().map((p) => p.name)).toEqual(['title']);
      expect(jsonSchema.properties).toEqual({title: {type: 'string'}});
      expect(jsonSchema.required).toEqual(['title']);
      expect(parser.getReturnValue()?.paramSchema).toEqual({});

      const tool = new RestApiTool(
        'booleanSchemasOp',
        'Skips boolean property schemas',
        {baseUrl: 'https://api.example.com', path: '/items', method: 'POST'},
        op,
      );
      expect(tool._getDeclaration().parameters?.properties).toEqual({
        title: {type: 'STRING'},
      });
    });
  });

  describe('empty return schema fallback', () => {
    it.each<{label: string; responses: OpenAPIV3.ResponsesObject}>([
      {
        label: 'only non-2xx responses exist',
        responses: {'400': {description: 'Client Error'}},
      },
      {
        label: 'responses is empty',
        responses: {},
      },
      {
        label: 'a 2xx response has empty content',
        responses: {'200': {description: 'Success', content: {}}},
      },
      {
        label: 'the lowest 2xx response has empty content',
        responses: {
          '200': {description: 'Success', content: {}},
          '201': {
            description: 'Created',
            content: {'application/json': {schema: {type: 'string'}}},
          },
        },
      },
    ])(
      'should fall back to an empty return schema when $label',
      ({responses}) => {
        const parser = new OperationParser({
          operationId: 'emptyReturnOp',
          responses,
        });

        const returnValue = parser.getReturnValue();

        expect(returnValue).toBeDefined();
        expect(returnValue?.paramSchema).toEqual({});
        expect(parser.getReturnTypeHint()).toBe('Any');
      },
    );
  });

  describe('combinator request body naming', () => {
    it.each<[string, OpenAPIV3.SchemaObject]>([
      [
        'oneOf',
        {
          oneOf: [
            {
              type: 'object',
              properties: {type: {type: 'string'}, stage: {type: 'string'}},
            },
          ],
          discriminator: {propertyName: 'type'},
        },
      ],
      [
        'anyOf',
        {
          anyOf: [
            {type: 'object', properties: {a: {type: 'string'}}},
            {type: 'string'},
          ],
        },
      ],
      ['allOf', {allOf: [{type: 'object', properties: {a: {type: 'string'}}}]}],
    ])(
      'assigns body as originalName and name for %s request bodies',
      (combinator, schema) => {
        const parser = new OperationParser({
          operationId: `${combinator}Request`,
          requestBody: {content: {'application/json': {schema}}},
          responses: {},
        });
        expect(parser.getParameters()).toMatchObject([
          {originalName: 'body', name: 'body', paramLocation: 'body'},
        ]);
        const {properties} = parser.getJsonSchema();
        expect(properties).toHaveProperty('body');
        expect(properties).toEqual({body: schema});
      },
    );
  });
});
