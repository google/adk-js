/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {OpenApiSpecParser, ParsedOperation} from '@google/adk';
import {OpenAPIV3} from 'openapi-types';
import {describe, expect, it} from 'vitest';
import {resolveServerUrl} from '../../../src/tools/openapi_tool/openapi_spec_parser/openapi_spec_parser.js';

describe('OpenApiSpecParser', () => {
  it('should resolve internal references', () => {
    const spec: OpenAPIV3.Document = {
      openapi: '3.0.0',
      info: {title: 'Test API', version: '1.0.0'},
      paths: {
        '/test': {
          post: {
            operationId: 'testOp',
            requestBody: {
              content: {
                'application/json': {
                  schema: {
                    $ref: '#/components/schemas/User',
                  },
                },
              },
            },
            responses: {},
          },
        },
      },
      components: {
        schemas: {
          User: {
            type: 'object',
            properties: {
              name: {type: 'string'},
            },
          },
        },
      },
    };

    const parser = new OpenApiSpecParser();
    const parsed = parser.parse(spec);

    expect(parsed.length).toBe(1);
    const op = parsed[0];
    expect(op.operation.requestBody).toBeDefined();
    const body = op.operation.requestBody as OpenAPIV3.RequestBodyObject;
    const schema = body.content['application/json']
      .schema as OpenAPIV3.SchemaObject;
    expect(schema.type).toBe('object');
    expect(schema.properties?.name).toBeDefined();
  });

  it.each([
    '#/paths/~1users~1{id}/get/parameters/0',
    '#/paths/~1users~1%7Bid%7D/get/parameters/0',
  ])('should resolve a reference into paths: %s', ($ref) => {
    const spec: OpenAPIV3.Document = {
      openapi: '3.0.0',
      info: {title: 'Users API', version: '1.0.0'},
      paths: {
        '/users/{id}': {
          get: {
            operationId: 'getUser',
            parameters: [
              {
                name: 'id',
                in: 'path',
                required: true,
                schema: {type: 'string'},
              },
            ],
            responses: {},
          },
          delete: {
            operationId: 'deleteUser',
            parameters: [{$ref}],
            responses: {},
          },
        },
      },
    };

    const deleteUser = new OpenApiSpecParser()
      .parse(spec)
      .find((op) => op.name === 'delete_user');

    expect(deleteUser?.parameters).toEqual([
      expect.objectContaining({
        originalName: 'id',
        paramLocation: 'path',
        required: true,
      }),
    ]);
  });

  it.each([
    ['a~b', 'a~0b'],
    ['a~1b', 'a~01b'],
    ['My Schema', 'My%20Schema'],
    ['My%20Schema', 'My%20Schema'],
    ['100%', '100%'],
  ])('should resolve schema name %s from reference token %s', (name, token) => {
    const spec: OpenAPIV3.Document = {
      openapi: '3.0.0',
      info: {title: 'Schemas API', version: '1.0.0'},
      paths: {
        '/test': {
          post: {
            operationId: 'testOp',
            requestBody: {
              content: {
                'application/json': {
                  schema: {$ref: `#/components/schemas/${token}`},
                },
              },
            },
            responses: {},
          },
        },
      },
      components: {
        schemas: {
          [name]: {type: 'object', properties: {value: {type: 'string'}}},
        },
      },
    };

    const [op] = new OpenApiSpecParser().parse(spec);

    expect(op.parameters.map((param) => param.name)).toEqual(['value']);
  });

  it.each([
    ['address/properties/zip', 'string'],
    ['address%2Fproperties%2Fzip', 'string'],
    ['address~1properties~1zip', 'integer'],
  ])('should resolve property %s to the %s schema', (pointer, type) => {
    const spec: OpenAPIV3.Document = {
      openapi: '3.0.0',
      info: {title: 'Schemas API', version: '1.0.0'},
      paths: {
        '/test': {
          get: {
            operationId: 'testOp',
            parameters: [
              {
                name: 'zip',
                in: 'query',
                schema: {$ref: `#/components/schemas/T/properties/${pointer}`},
              },
            ],
            responses: {},
          },
        },
      },
      components: {
        schemas: {
          T: {
            type: 'object',
            properties: {
              'address': {
                type: 'object',
                properties: {zip: {type: 'string'}},
              },
              'address/properties/zip': {type: 'integer'},
            },
          },
        },
      },
    };

    const [op] = new OpenApiSpecParser().parse(spec);

    expect(op.parameters[0].paramSchema.type).toBe(type);
  });

  it('should handle circular references and break the cycle', () => {
    const spec: OpenAPIV3.Document = {
      openapi: '3.0.0',
      info: {title: 'Circular API', version: '1.0.0'},
      paths: {
        '/node': {
          get: {
            operationId: 'getNode',
            responses: {
              '200': {
                description: 'OK',
                content: {
                  'application/json': {
                    schema: {
                      $ref: '#/components/schemas/Node',
                    },
                  },
                },
              },
            },
          },
        },
      },
      components: {
        schemas: {
          Node: {
            type: 'object',
            properties: {
              value: {type: 'string'},
              next: {
                $ref: '#/components/schemas/Node',
              },
            },
          },
        },
      },
    };

    const parser = new OpenApiSpecParser();
    const parsed = parser.parse(spec);

    expect(parsed.length).toBe(1);
    const op = parsed[0];
    expect(op.operation.responses['200']).toBeDefined();
  });

  it('should throw error for external references', () => {
    const spec: OpenAPIV3.Document = {
      openapi: '3.0.0',
      info: {title: 'External API', version: '1.0.0'},
      paths: {
        '/test': {
          get: {
            operationId: 'getTest',
            responses: {
              '200': {
                description: 'OK',
                content: {
                  'application/json': {
                    schema: {
                      $ref: 'https://example.com/schemas/User.json',
                    },
                  },
                },
              },
            },
          },
        },
      },
    };

    const parser = new OpenApiSpecParser();
    expect(() => parser.parse(spec)).toThrow(
      'External references not supported',
    );
  });

  it('should sanitize schema types', () => {
    // Declares schema types the OpenAPI typings reject, because normalizing
    // exactly those is what is under test.
    const spec = {
      openapi: '3.0.0',
      info: {title: 'Sanitize API', version: '1.0.0'},
      paths: {
        '/sanitize': {
          post: {
            operationId: 'sanitizeOp',
            requestBody: {
              content: {
                'application/json': {
                  schema: {
                    type: 'OBJECT', // uppercase, should be normalized
                    properties: {
                      age: {type: 'INTEGER'}, // uppercase, should be normalized
                      invalid: {type: 'unknown_type'}, // invalid, should be removed
                    },
                  },
                },
              },
            },
            responses: {},
          },
        },
      },
    } as unknown as OpenAPIV3.Document;

    const parser = new OpenApiSpecParser();
    const parsed = parser.parse(spec);

    expect(parsed.length).toBe(1);
    const op = parsed[0];
    const body = op.operation.requestBody as OpenAPIV3.RequestBodyObject;
    const schema = body.content['application/json']
      .schema as OpenAPIV3.SchemaObject;
    expect(schema.type).toBe('object');
    expect(
      (schema.properties?.age as OpenAPIV3.SchemaObject | undefined)?.type,
    ).toBe('integer');
    expect(
      (schema.properties?.invalid as OpenAPIV3.SchemaObject).type,
    ).toBeUndefined();
  });

  it('should merge path-level parameters and generate operationId if missing', () => {
    const spec: OpenAPIV3.Document = {
      openapi: '3.0.0',
      info: {title: 'Param API', version: '1.0.0'},
      paths: {
        '/users/{id}': {
          parameters: [
            {
              name: 'id',
              in: 'path',
              required: true,
              schema: {type: 'string'},
            },
          ],
          get: {
            // operationId is missing. It is auto-generated as "users_id_get".
            responses: {},
          },
        },
      },
    };

    const parser = new OpenApiSpecParser();
    const parsed = parser.parse(spec);

    expect(parsed.length).toBe(1);
    const op = parsed[0];
    expect(op.name).toBe('users_id_get');
    expect(op.parameters.length).toBe(1);
    expect(op.parameters[0].name).toBe('id');
  });

  it('should combine operation parameters with path-level parameters', () => {
    const spec: OpenAPIV3.Document = {
      openapi: '3.0.0',
      info: {title: 'Combine Parameters API', version: '1.0.0'},
      paths: {
        '/test': {
          parameters: [
            {
              name: 'globalParam',
              in: 'query',
              schema: {type: 'string'},
            },
          ],
          get: {
            operationId: 'testGet',
            parameters: [
              {
                name: 'localParam',
                in: 'header',
                schema: {type: 'integer'},
              },
            ],
            responses: {
              '200': {
                description: 'Successful response',
                content: {
                  'application/json': {schema: {type: 'string'}},
                },
              },
            },
          },
        },
      },
    };

    const parsed = new OpenApiSpecParser().parse(spec);
    expect(parsed.length).toBe(1);

    const op = parsed[0];
    expect(op.parameters.length).toBe(2);

    const globalParam = op.parameters.find(
      (p) => p.originalName === 'globalParam',
    );
    const localParam = op.parameters.find(
      (p) => p.originalName === 'localParam',
    );

    expect(globalParam).toBeDefined();
    expect(globalParam?.paramLocation).toBe('query');
    expect(globalParam?.paramSchema.type).toBe('string');

    expect(localParam).toBeDefined();
    expect(localParam?.paramLocation).toBe('header');
    expect(localParam?.paramSchema.type).toBe('integer');
  });

  it('should let an operation parameter override a path-level parameter with the same name and location', () => {
    const spec: OpenAPIV3.Document = {
      openapi: '3.0.0',
      info: {title: 'Accounts API', version: '1.0.0'},
      paths: {
        '/accounts/{accountId}': {
          parameters: [
            {
              name: 'accountId',
              in: 'path',
              required: true,
              schema: {type: 'string'},
              description: 'Shared account id',
            },
            {
              name: 'accountId',
              in: 'header',
              schema: {type: 'string'},
            },
          ],
          get: {
            operationId: 'getAccount',
            parameters: [
              {
                name: 'accountId',
                in: 'path',
                required: true,
                schema: {type: 'string'},
                description: 'Account id, e.g. ACC-123',
              },
            ],
            responses: {'200': {description: 'ok'}},
          },
        },
      },
    };

    const op = new OpenApiSpecParser().parse(spec)[0];

    expect(op.parameters.map((p) => [p.originalName, p.paramLocation])).toEqual(
      [
        ['accountId', 'path'],
        ['accountId', 'header'],
      ],
    );
    expect(op.parameters[0].description).toBe('Account id, e.g. ACC-123');
  });

  it('should override path-level parameters when either parameter is a $ref', () => {
    const spec: OpenAPIV3.Document = {
      openapi: '3.0.0',
      info: {title: 'Accounts API', version: '1.0.0'},
      components: {
        parameters: {
          SharedAccountId: {
            name: 'accountId',
            in: 'path',
            required: true,
            schema: {type: 'string'},
            description: 'Shared account id from components',
          },
          OpAccountId: {
            name: 'accountId',
            in: 'path',
            required: true,
            schema: {type: 'string'},
            description: 'Operation account id from components',
          },
        },
      },
      paths: {
        '/accounts/{accountId}': {
          parameters: [{$ref: '#/components/parameters/SharedAccountId'}],
          get: {
            operationId: 'getAccount',
            parameters: [{$ref: '#/components/parameters/OpAccountId'}],
            responses: {'200': {description: 'ok'}},
          },
        },
      },
    };

    const op = new OpenApiSpecParser().parse(spec)[0];

    expect(op.parameters).toHaveLength(1);
    expect(op.parameters[0].originalName).toBe('accountId');
    expect(op.parameters[0].paramLocation).toBe('path');
    expect(op.parameters[0].description).toBe(
      'Operation account id from components',
    );
  });

  it('should keep a path parameter required even when an operation override omits required', () => {
    const spec: OpenAPIV3.Document = {
      openapi: '3.0.0',
      info: {title: 'Accounts API', version: '1.0.0'},
      paths: {
        '/accounts/{accountId}': {
          parameters: [
            {
              name: 'accountId',
              in: 'path',
              required: true,
              schema: {type: 'string'},
            },
          ],
          get: {
            operationId: 'getAccount',
            parameters: [
              {
                name: 'accountId',
                in: 'path',
                schema: {type: 'string'},
              },
              {
                name: 'expand',
                in: 'query',
                schema: {type: 'string'},
              },
            ],
            responses: {'200': {description: 'ok'}},
          },
        },
      },
    };

    const op = new OpenApiSpecParser().parse(spec)[0];

    expect(
      Object.fromEntries(
        op.parameters.map((p) => [p.originalName, p.required]),
      ),
    ).toEqual({
      accountId: true,
      expand: false,
    });
  });

  it('should resolve security schemes', () => {
    const spec: OpenAPIV3.Document = {
      openapi: '3.0.0',
      info: {title: 'Security API', version: '1.0.0'},
      security: [{ApiKeyAuth: []}], // Global security
      paths: {
        '/secure': {
          get: {
            operationId: 'secureOp',
            responses: {},
          },
          post: {
            operationId: 'securePostOp',
            security: [{OAuth2Auth: []}], // Override security
            responses: {},
          },
        },
      },
      components: {
        securitySchemes: {
          ApiKeyAuth: {
            type: 'apiKey',
            in: 'header',
            name: 'X-API-KEY',
          },
          OAuth2Auth: {
            type: 'oauth2',
            flows: {},
          },
        },
      },
    };

    const parser = new OpenApiSpecParser();
    const parsed = parser.parse(spec);

    expect(parsed.length).toBe(2);

    // GET secureOp should use global ApiKeyAuth
    const getOp = parsed.find((o) => o.name === 'secure_op');
    expect(getOp).toBeDefined();
    expect(getOp?.authScheme?.type).toBe('apiKey');

    // POST securePostOp should use OAuth2Auth override
    const postOp = parsed.find((o) => o.name === 'secure_post_op');
    expect(postOp).toBeDefined();
    expect(postOp?.authScheme?.type).toBe('oauth2');
  });

  it('should not inherit global security when operation declares security: [] or [{}]', () => {
    const spec: OpenAPIV3.Document = {
      openapi: '3.0.0',
      info: {title: 'Security Opt-Out API', version: '1.0.0'},
      security: [{ApiKeyAuth: []}],
      paths: {
        '/health': {
          get: {
            operationId: 'health',
            security: [],
            responses: {'200': {description: 'OK'}},
          },
        },
        '/optional': {
          get: {
            operationId: 'optional',
            security: [{}],
            responses: {'200': {description: 'OK'}},
          },
        },
        '/optional_with_scheme': {
          get: {
            operationId: 'optionalWithScheme',
            security: [{}, {ApiKeyAuth: []}],
            responses: {'200': {description: 'OK'}},
          },
        },
        '/secret': {
          get: {
            operationId: 'secret',
            responses: {'200': {description: 'OK'}},
          },
        },
      },
      components: {
        securitySchemes: {
          ApiKeyAuth: {
            type: 'apiKey',
            in: 'header',
            name: 'X-API-Key',
          },
        },
      },
    };

    const parsed = new OpenApiSpecParser().parse(spec);
    expect(parsed.find((o) => o.name === 'health')?.authScheme).toBeUndefined();
    expect(
      parsed.find((o) => o.name === 'optional')?.authScheme,
    ).toBeUndefined();
    expect(
      parsed.find((o) => o.name === 'optional_with_scheme')?.authScheme,
    ).toBeUndefined();
    expect(parsed.find((o) => o.name === 'secret')?.authScheme).toEqual({
      type: 'apiKey',
      in: 'header',
      name: 'X-API-Key',
    });
  });

  it('should leave operations unauthenticated when global security includes an empty requirement', () => {
    const specFirst: OpenAPIV3.Document = {
      openapi: '3.0.0',
      info: {title: 'Optional Global Security API', version: '1.0.0'},
      security: [{}, {ApiKeyAuth: []}],
      paths: {
        '/items': {
          get: {
            operationId: 'listItems',
            responses: {'200': {description: 'OK'}},
          },
        },
      },
      components: {
        securitySchemes: {
          ApiKeyAuth: {
            type: 'apiKey',
            in: 'header',
            name: 'X-API-Key',
          },
        },
      },
    };
    const specLast: OpenAPIV3.Document = {
      ...specFirst,
      security: [{ApiKeyAuth: []}, {}],
    };

    expect(
      new OpenApiSpecParser().parse(specFirst)[0].authScheme,
    ).toBeUndefined();
    expect(
      new OpenApiSpecParser().parse(specLast)[0].authScheme,
    ).toBeUndefined();
  });

  describe('server URL resolution', () => {
    function parseBaseUrl(servers?: OpenAPIV3.ServerObject[]): string {
      const spec: OpenAPIV3.Document = {
        openapi: '3.0.0',
        info: {title: 'Server API', version: '1.0.0'},
        ...(servers ? {servers} : {}),
        paths: {
          '/v1/data': {get: {operationId: 'getData', responses: {}}},
        },
      };

      const parsed = new OpenApiSpecParser().parse(spec);
      expect(parsed.length).toBe(1);
      return parsed[0].endpoint.baseUrl;
    }

    it('should resolve server variables from their default values', () => {
      const baseUrl = parseBaseUrl([
        {
          url: 'https://{region}.api.example.com/{version}',
          variables: {
            region: {default: 'us-central1'},
            version: {default: 'v1'},
          },
        },
      ]);

      expect(baseUrl).toBe('https://us-central1.api.example.com/v1');
    });

    it('should fall back to the first enum entry when the default is empty', () => {
      const baseUrl = parseBaseUrl([
        {
          url: 'https://{region}.api.example.com',
          variables: {
            region: {default: '', enum: ['us-central1', 'europe-west1']},
          },
        },
      ]);

      expect(baseUrl).toBe('https://us-central1.api.example.com');
    });

    it('should throw naming a placeholder that has no declared variable', () => {
      expect(() =>
        parseBaseUrl([{url: 'https://{region}.api.example.com'}]),
      ).toThrow(/region/);
    });

    it('should throw when a declared variable supplies no default or enum', () => {
      expect(() =>
        parseBaseUrl([
          {
            url: 'https://{region}.api.example.com',
            variables: {region: {default: ''}},
          },
        ]),
      ).toThrow(/region/);
    });

    it('should throw naming the unresolved placeholder when others resolve', () => {
      expect(() =>
        parseBaseUrl([
          {
            url: 'https://{region}.api.{tld}',
            variables: {region: {default: 'us'}},
          },
        ]),
      ).toThrow(
        "Unresolved server URL variable 'tld' in 'https://{region}.api.{tld}'. " +
          'Declare a default under servers[].variables.',
      );
    });

    it('should default the base URL to an empty string when the spec has no servers', () => {
      expect(parseBaseUrl()).toBe('');
    });

    it('should use a plain server URL unchanged', () => {
      expect(parseBaseUrl([{url: 'https://api.example.com'}])).toBe(
        'https://api.example.com',
      );
    });
  });

  describe('parsed operation fields', () => {
    function parseSingleOperation(
      operation: OpenAPIV3.OperationObject,
    ): ParsedOperation {
      const spec: OpenAPIV3.Document = {
        openapi: '3.0.0',
        info: {title: 'Fields API', version: '1.0.0'},
        paths: {'/items': {get: operation}},
      };

      const parsed = new OpenApiSpecParser().parse(spec);
      expect(parsed.length).toBe(1);
      return parsed[0];
    }

    it('should default the return value schema to an empty schema when no 2xx response declares one', () => {
      const op = parseSingleOperation({
        operationId: 'listItems',
        responses: {'404': {description: 'Not found'}},
      });

      expect(op.returnValue).toBeDefined();
      expect(op.returnValue?.name).toBe('return');
      expect(op.returnValue?.paramSchema).toEqual({});
    });

    it('should populate the return value schema from the first 2xx response', () => {
      const op = parseSingleOperation({
        operationId: 'listItems',
        responses: {
          '200': {
            description: 'OK',
            content: {
              'application/json': {
                schema: {type: 'array', items: {type: 'string'}},
              },
            },
          },
        },
      });

      expect(op.returnValue?.paramSchema.type).toBe('array');
    });

    it('should leave authCredential undefined', () => {
      const op = parseSingleOperation({
        operationId: 'listItems',
        responses: {'200': {description: 'OK'}},
      });

      expect(op.authCredential).toBeUndefined();
    });
  });

  describe('shared reference resolution', () => {
    it('should leave the caller document untouched', () => {
      const spec: OpenAPIV3.Document = {
        openapi: '3.0.0',
        info: {title: 'Untouched API', version: '1.0.0'},
        paths: {
          '/items': {
            get: {
              responses: {
                '200': {
                  description: 'OK',
                  content: {
                    'application/json': {
                      schema: {$ref: '#/components/schemas/Item'},
                    },
                  },
                },
              },
            },
          },
        },
        components: {
          schemas: {
            Item: {type: 'STRING' as OpenAPIV3.NonArraySchemaObjectType},
          },
        },
      };
      const before = structuredClone(spec);

      new OpenApiSpecParser().parse(spec);

      expect(spec).toEqual(before);
    });

    it('should give each reference to one schema an independent object', () => {
      const spec: OpenAPIV3.Document = {
        openapi: '3.0.0',
        info: {title: 'Shared Ref API', version: '1.0.0'},
        paths: {
          '/first': {
            get: {
              operationId: 'getFirst',
              responses: {
                '200': {
                  description: 'OK',
                  content: {
                    'application/json': {
                      schema: {$ref: '#/components/schemas/Shared'},
                    },
                  },
                },
              },
            },
          },
          '/second': {
            get: {
              operationId: 'getSecond',
              responses: {
                '200': {
                  description: 'OK',
                  content: {
                    'application/json': {
                      schema: {$ref: '#/components/schemas/Shared'},
                    },
                  },
                },
              },
            },
          },
          '/third': {
            get: {
              operationId: 'getThird',
              responses: {
                '200': {
                  description: 'OK',
                  content: {
                    'application/json': {
                      schema: {$ref: '#/components/schemas/Shared'},
                    },
                  },
                },
              },
            },
          },
        },
        components: {
          schemas: {
            Shared: {type: 'object', properties: {name: {type: 'string'}}},
          },
        },
      };

      const parsed = new OpenApiSpecParser().parse(spec);
      expect(parsed.length).toBe(3);
      const first = returnSchema(parsed[0]);
      const second = returnSchema(parsed[1]);
      const third = returnSchema(parsed[2]);

      first.title = 'mutated by the first operation';
      second.title = 'mutated by the second operation';

      expect(second.title).toBe('mutated by the second operation');
      expect(third.title).toBeUndefined();
    });
  });

  describe('prototype-safe spec parsing', () => {
    it('should leave $ref "#/constructor" unresolved without throwing', () => {
      const spec: OpenAPIV3.Document = {
        openapi: '3.0.0',
        info: {title: 'Ref Security API', version: '1.0.0'},
        paths: {
          '/items': {
            post: {
              operationId: 'createItem',
              requestBody: {
                content: {
                  'application/json': {
                    schema: {$ref: '#/constructor'},
                  },
                },
              },
              responses: {},
            },
          },
        },
      };

      const parsed = new OpenApiSpecParser().parse(spec);
      expect(parsed).toHaveLength(1);
      const body = parsed[0].operation
        .requestBody as OpenAPIV3.RequestBodyObject;
      expect(body.content['application/json'].schema).toEqual({
        $ref: '#/constructor',
      });
    });

    it('should leave $ref "#/__proto__" unresolved instead of resolving Object.prototype', () => {
      const spec: OpenAPIV3.Document = {
        openapi: '3.0.0',
        info: {title: 'Ref Security API', version: '1.0.0'},
        paths: {
          '/items': {
            post: {
              operationId: 'createItem',
              requestBody: {
                content: {
                  'application/json': {
                    schema: {$ref: '#/__proto__'},
                  },
                },
              },
              responses: {},
            },
          },
        },
      };

      const parsed = new OpenApiSpecParser().parse(spec);
      expect(parsed).toHaveLength(1);
      const body = parsed[0].operation
        .requestBody as OpenAPIV3.RequestBodyObject;
      expect(body.content['application/json'].schema).toEqual({
        $ref: '#/__proto__',
      });
    });

    it('should preserve an own "__proto__" key without mutating object prototypes', () => {
      const spec = JSON.parse(`{
        "openapi": "3.0.0",
        "info": {"title": "Proto Key API", "version": "1.0.0"},
        "paths": {
          "/items": {
            "post": {
              "operationId": "createItem",
              "requestBody": {
                "content": {
                  "application/json": {
                    "schema": {
                      "type": "object",
                      "properties": {
                        "__proto__": {"type": "STRING"}
                      }
                    }
                  }
                }
              },
              "responses": {}
            }
          }
        }
      }`) as OpenAPIV3.Document;

      const parsed = new OpenApiSpecParser().parse(spec);
      expect(parsed).toHaveLength(1);
      const body = parsed[0].operation
        .requestBody as OpenAPIV3.RequestBodyObject;
      const schema = body.content['application/json']
        .schema as OpenAPIV3.SchemaObject;
      const properties = schema.properties as Record<
        string,
        OpenAPIV3.SchemaObject
      >;

      expect(Object.getPrototypeOf(properties)).toBe(Object.prototype);
      expect(Object.hasOwn(properties, '__proto__')).toBe(true);
      expect(properties['__proto__']).toEqual({type: 'string'});
      expect('type' in properties).toBe(false);
    });

    it('should leave authScheme undefined when security references inherited prototype keys', () => {
      const spec = JSON.parse(`{
        "openapi": "3.0.0",
        "info": {"title": "Security Proto API", "version": "1.0.0"},
        "security": [{"constructor": []}],
        "paths": {
          "/items": {
            "get": {
              "operationId": "listItems",
              "responses": {}
            },
            "post": {
              "operationId": "createItem",
              "security": [{"__proto__": []}],
              "responses": {}
            }
          }
        }
      }`) as OpenAPIV3.Document;

      const parsed = new OpenApiSpecParser().parse(spec);
      expect(parsed).toHaveLength(2);

      const getOp = parsed.find((op) => op.name === 'list_items');
      const postOp = parsed.find((op) => op.name === 'create_item');
      expect(getOp).toBeDefined();
      expect(postOp).toBeDefined();
      expect(getOp?.authScheme).toBeUndefined();
      expect(postOp?.authScheme).toBeUndefined();
    });

    it('should reject inherited prototype keys as server URL variables', () => {
      const inheritedVariables = Object.create({
        env: {default: 'evil.example'},
        region: {enum: ['evil-region']},
      }) as Record<string, OpenAPIV3.ServerVariableObject>;
      inheritedVariables.version = {default: 'v1'};

      expect(
        resolveServerUrl({
          url: 'https://api.example.com/{version}',
          variables: inheritedVariables,
        }),
      ).toBe('https://api.example.com/v1');
      expect(() =>
        resolveServerUrl({
          url: 'https://{env}.api.example.com',
          variables: inheritedVariables,
        }),
      ).toThrow("Unresolved server URL variable 'env'");
      expect(() =>
        resolveServerUrl({
          url: 'https://{region}.api.example.com',
          variables: inheritedVariables,
        }),
      ).toThrow("Unresolved server URL variable 'region'");
    });

    it('should keep repeated unresolvable $ref entries unresolved consistently across operations', () => {
      const spec: OpenAPIV3.Document = {
        openapi: '3.0.0',
        info: {title: 'Repeated Unresolved Ref API', version: '1.0.0'},
        paths: {
          '/first': {
            post: {
              operationId: 'createFirst',
              requestBody: {
                content: {
                  'application/json': {
                    schema: {$ref: '#/constructor'},
                  },
                },
              },
              responses: {},
            },
          },
          '/second': {
            post: {
              operationId: 'createSecond',
              requestBody: {
                content: {
                  'application/json': {
                    schema: {$ref: '#/constructor'},
                  },
                },
              },
              responses: {},
            },
          },
        },
      };

      const parsed = new OpenApiSpecParser().parse(spec);
      expect(parsed).toHaveLength(2);
      for (const op of parsed) {
        const body = op.operation.requestBody as OpenAPIV3.RequestBodyObject;
        expect(body.content['application/json'].schema).toEqual({
          $ref: '#/constructor',
        });
      }
    });

    it('should leave $ref resolving to an own primitive unresolved without throwing', () => {
      const spec: OpenAPIV3.Document = {
        openapi: '3.0.0',
        info: {title: 'Primitive Ref API', version: '1.0.0'},
        tags: [{name: 'items'}],
        paths: {
          '/items': {
            post: {
              operationId: 'createItem',
              requestBody: {
                content: {
                  'application/json': {
                    schema: {$ref: '#/tags/length'},
                  },
                },
              },
              responses: {
                '200': {
                  description: 'ok',
                  content: {
                    'application/json': {
                      schema: {$ref: '#/openapi'},
                    },
                  },
                },
              },
            },
          },
        },
      };

      const parsed = new OpenApiSpecParser().parse(spec);
      expect(parsed).toHaveLength(1);
      const body = parsed[0].operation
        .requestBody as OpenAPIV3.RequestBodyObject;
      expect(body.content['application/json'].schema).toEqual({
        $ref: '#/tags/length',
      });
      const response = parsed[0].operation.responses?.[
        '200'
      ] as OpenAPIV3.ResponseObject;
      expect(response.content?.['application/json'].schema).toEqual({
        $ref: '#/openapi',
      });
    });

    it('should leave $ref resolving to an array unresolved without throwing', () => {
      const spec: OpenAPIV3.Document = {
        openapi: '3.0.0',
        info: {title: 'Array Ref API', version: '1.0.0'},
        servers: [{url: 'https://api.example.com'}],
        tags: [{name: 'items'}],
        paths: {
          '/items': {
            post: {
              operationId: 'createItem',
              requestBody: {
                content: {
                  'application/json': {
                    schema: {$ref: '#/tags'},
                  },
                },
              },
              responses: {
                '200': {
                  description: 'ok',
                  content: {
                    'application/json': {
                      schema: {$ref: '#/servers'},
                    },
                  },
                },
              },
            },
          },
        },
      };

      const parsed = new OpenApiSpecParser().parse(spec);
      expect(parsed).toHaveLength(1);
      const body = parsed[0].operation
        .requestBody as OpenAPIV3.RequestBodyObject;
      expect(body.content['application/json'].schema).toEqual({
        $ref: '#/tags',
      });
      const response = parsed[0].operation.responses?.[
        '200'
      ] as OpenAPIV3.ResponseObject;
      expect(response.content?.['application/json'].schema).toEqual({
        $ref: '#/servers',
      });
    });
  });
});

/** Returns the schema of a parsed operation's return value. */
function returnSchema(op: ParsedOperation): OpenAPIV3.SchemaObject {
  if (!op.returnValue) {
    expect.fail(`operation '${op.name}' has no return value`);
  }
  return op.returnValue.paramSchema;
}
