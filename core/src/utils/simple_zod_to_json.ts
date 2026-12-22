/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {Schema, Type} from '@google/genai';
import {
  JsonSchema7BigintType,
  JsonSchema7EnumType,
  JsonSchema7NumberType,
  JsonSchema7ObjectType,
  zodToJsonSchema as toJSONSchemaV3,
} from 'zod-to-json-schema';
import {z as z3} from 'zod/v3';
import {toJSONSchema as toJSONSchemaV4, z as z4} from 'zod/v4';

import {
  copySchemaConstraints,
  dereferenceSchema,
  GEMINI_SCHEMA_FIELDS,
} from './gemini_schema_util.js';

/**
 * Keys that are not `Schema` fields but are kept on a converted node. The
 * composition keys are accepted by the Gemini backend, and the reference keys
 * are inlined before the schema is returned.
 */
const KEPT_NON_SCHEMA_KEYS: ReadonlySet<string> = new Set([
  'oneOf',
  'allOf',
  'not',
  '$ref',
  '$defs',
  'definitions',
]);

/** Keys of a schema node whose value is one schema or a list of schemas. */
const SUBSCHEMA_KEYS = ['items', 'not', 'anyOf', 'oneOf', 'allOf'] as const;

/**
 * Deletes every key of `node` that the Gemini `Schema` does not declare, such
 * as `exclusiveMinimum`, `multipleOf`, `uniqueItems` or `examples`. The Gemini
 * backend rejects a request whose schema carries a field it does not know, so
 * the constraint is not declared to the model. The Zod schema still enforces it
 * when the arguments are parsed.
 */
function dropUnsupportedSchemaKeys(node: Record<string, unknown>): void {
  for (const key of Object.keys(node)) {
    if (!GEMINI_SCHEMA_FIELDS.has(key) && !KEPT_NON_SCHEMA_KEYS.has(key)) {
      delete node[key];
    }
  }
}

/** Keys that point at, or hold, a schema defined elsewhere in the document. */
const REFERENCE_KEYS = ['$ref', '$defs', 'definitions'] as const;

/**
 * Calls `visit` on `node` and on every schema below it. Only keys that hold
 * schemas are followed, so a `default`, `example` or `enum` value that happens
 * to look like a schema is never visited.
 */
function visitSchemaNodes(
  node: unknown,
  visit: (schema: Record<string, unknown>) => void,
): void {
  if (Array.isArray(node)) {
    for (const item of node) {
      visitSchemaNodes(item, visit);
    }
    return;
  }
  if (node === null || typeof node !== 'object') {
    return;
  }
  const schema = node as Record<string, unknown>;
  visit(schema);
  const properties = schema['properties'];
  if (properties !== null && typeof properties === 'object') {
    for (const property of Object.values(properties)) {
      visitSchemaNodes(property, visit);
    }
  }
  for (const key of SUBSCHEMA_KEYS) {
    visitSchemaNodes(schema[key], visit);
  }
}

export type ZodSchema<T = unknown> = z3.ZodType<T> | z4.ZodType<T>;

/** Returns true if the value is a Zod schema (v3 or v4). */
export function isZodSchema(obj: unknown): obj is ZodSchema {
  return (
    obj !== null &&
    typeof obj === 'object' &&
    'parse' in obj &&
    typeof (obj as {parse: unknown}).parse === 'function' &&
    'safeParse' in obj &&
    typeof (obj as {safeParse: unknown}).safeParse === 'function'
  );
}

/** Returns true if the value is a Zod v3 schema. */
export function isZodV3Schema(obj: unknown): obj is z3.ZodTypeAny {
  return isZodSchema(obj) && !('_zod' in obj);
}

/** Returns true if the value is a Zod v4 schema. */
export function isZodV4Schema(obj: unknown): obj is z4.ZodType {
  return isZodSchema(obj) && '_zod' in obj;
}

function getZodTypeName(
  schema: z3.ZodTypeAny | z4.ZodType,
): string | undefined {
  const schemaAny = schema as {_def: z3.ZodTypeDef | z4.ZodType};

  if ((schemaAny._def as z3.ZodStringDef)?.typeName) {
    return (schemaAny._def as z3.ZodStringDef).typeName;
  }

  const zod4Type = (schemaAny._def as z4.ZodType)?.type;
  if (typeof zod4Type === 'string' && zod4Type) {
    return 'Zod' + zod4Type.charAt(0).toUpperCase() + zod4Type.slice(1);
  }

  return undefined;
}

/**
 * Returns true if the given object is a ZodObject (supports both Zod v3 and v4).
 */
export function isZodObject(
  obj: unknown,
): obj is z3.ZodObject<z3.ZodRawShape> | z4.ZodObject<z4.ZodRawShape> {
  return isZodSchema(obj) && getZodTypeName(obj) === 'ZodObject';
}

interface UnwrappableZodSchema {
  unwrap(): unknown;
}

function isUnwrappableZodSchema(
  schema: ZodSchema,
): schema is ZodSchema & UnwrappableZodSchema {
  return 'unwrap' in schema && typeof schema.unwrap === 'function';
}

function matchZodVoidOrUndefined(schema: unknown): {
  isVoidOrUndefined: boolean;
  description?: string;
} {
  let current: unknown = schema;
  let description: string | undefined;
  while (isZodSchema(current)) {
    if (
      description === undefined &&
      typeof current.description === 'string' &&
      current.description.length > 0
    ) {
      description = current.description;
    }
    const typeName = getZodTypeName(current);
    if (typeName === 'ZodVoid' || typeName === 'ZodUndefined') {
      return {isVoidOrUndefined: true, description};
    }
    if (
      (typeName === 'ZodOptional' || typeName === 'ZodNullable') &&
      isUnwrappableZodSchema(current)
    ) {
      current = current.unwrap();
      continue;
    }
    return {isVoidOrUndefined: false};
  }
  return {isVoidOrUndefined: false};
}

/**
 * Returns true if the schema represents `void` or `undefined`, including when
 * wrapped in `.optional()` or `.nullable()` (supports both Zod v3 and v4).
 */
export function isZodVoidOrUndefined(schema: unknown): boolean {
  return matchZodVoidOrUndefined(schema).isVoidOrUndefined;
}

/**
 * Returns the first non-empty description attached to a `void` or `undefined`
 * Zod schema or its `.optional()` / `.nullable()` wrappers, or `undefined` when
 * none is set or the schema is not `void` / `undefined`.
 */
export function getZodVoidOrUndefinedDescription(
  schema: unknown,
): string | undefined {
  return matchZodVoidOrUndefined(schema).description;
}

export function zodObjectToSchema(
  schema: z3.ZodObject<z3.ZodRawShape> | z4.ZodObject<z4.ZodRawShape>,
): Schema {
  if (!isZodObject(schema)) {
    throw new Error('Expected a Zod Object');
  }

  if (isZodV4Schema(schema)) {
    const converted = toJSONSchemaV4(schema, {
      target: 'openapi-3.0',
      io: 'input',
      override: (ctx) => {
        const {jsonSchema} = ctx;

        if (jsonSchema.additionalProperties !== undefined) {
          delete jsonSchema.additionalProperties;
        }

        if (jsonSchema.readOnly !== undefined) {
          delete jsonSchema.readOnly;
        }

        // Counts, lengths, patterns and numeric bounds are carried by the same
        // rules `toGeminiSchema` applies, so a Zod object and a serialized Zod
        // response declare the same constraints for the same Zod schema.
        copySchemaConstraints(
          jsonSchema as unknown as Record<string, unknown>,
          jsonSchema as unknown as Record<string, unknown>,
        );

        dropUnsupportedSchemaKeys(
          jsonSchema as unknown as Record<string, unknown>,
        );

        if (jsonSchema.enum?.length === 1 && jsonSchema.enum[0] === null) {
          (jsonSchema as Schema).type = Type.NULL;
          delete jsonSchema.enum;
        }

        if (jsonSchema.type !== undefined) {
          (jsonSchema as {type: string}).type = (
            jsonSchema as {type: string}
          ).type.toUpperCase();
        }
      },
    }) as Record<string, unknown>;

    // A recursive schema, or one registered with `.meta({id})`, is emitted as
    // a `$ref`: into `definitions`, or as `"#"` when the object passed in is
    // itself the recursive one, in which case there is no `definitions` key.
    // The genai `Schema` type has no `$ref`, so inline every occurrence
    // instead, as `$refStrategy: 'none'` does for Zod v3 below. A cycle has no
    // finite inlining and degrades to an untyped object.
    let hasReference = false;
    visitSchemaNodes(converted, (node) => {
      hasReference ||= REFERENCE_KEYS.some((key) => node[key] !== undefined);
    });
    if (!hasReference) {
      return converted as Schema;
    }
    const inlined = dereferenceSchema(converted);
    visitSchemaNodes(inlined, (node) => {
      // `dereferenceSchema` leaves a reference it cannot resolve in place.
      for (const key of REFERENCE_KEYS) {
        delete node[key];
      }
      // The node that stands in for a cycle is created with a lower-case type.
      if (typeof node['type'] === 'string') {
        node['type'] = node['type'].toUpperCase();
      }
    });
    return inlined as Schema;
  }

  if (isZodV3Schema(schema)) {
    return toJSONSchemaV3(schema, {
      target: 'openApi3',
      // The genai `Schema` type has no `$ref`, so a pointer back at an earlier
      // occurrence of a reused sub-schema reaches the model as an untyped
      // parameter. Inline every occurrence instead. A cycle has no finite
      // inlining and degrades to an unconstrained schema.
      $refStrategy: 'none',
      emailStrategy: 'format:email',
      postProcess: (jsonSchema) => {
        if (!jsonSchema) {
          return;
        }

        if (
          (jsonSchema as JsonSchema7ObjectType).additionalProperties !==
          undefined
        ) {
          delete (jsonSchema as JsonSchema7ObjectType).additionalProperties;
        }

        // Counts, lengths, patterns and numeric bounds are carried by the same
        // rules `toGeminiSchema` applies, so a Zod object and a serialized Zod
        // response declare the same constraints for the same Zod schema.
        copySchemaConstraints(
          jsonSchema as unknown as Record<string, unknown>,
          jsonSchema as unknown as Record<string, unknown>,
        );

        // `Schema.items` is one schema, so a tuple's per-position list becomes
        // the union of its positions and its rest element, as the Zod v4
        // branch emits it.
        const tuple = jsonSchema as {
          items?: unknown;
          additionalItems?: unknown;
        };
        if (Array.isArray(tuple.items)) {
          const rest = tuple.additionalItems;
          tuple.items = {
            anyOf:
              rest !== null && typeof rest === 'object'
                ? [...tuple.items, rest]
                : tuple.items,
          };
        }

        dropUnsupportedSchemaKeys(
          jsonSchema as unknown as Record<string, unknown>,
        );

        if (
          (jsonSchema as JsonSchema7EnumType).enum?.length === 1 &&
          (jsonSchema as JsonSchema7EnumType).enum[0] === 'null'
        ) {
          (jsonSchema as Schema).type = Type.NULL;
          delete (jsonSchema as unknown as {enum?: []}).enum;
        }

        if (
          (jsonSchema as JsonSchema7NumberType).type === 'integer' &&
          (jsonSchema as JsonSchema7BigintType).format !== 'int64'
        ) {
          (jsonSchema as JsonSchema7NumberType).minimum ??=
            Number.MIN_SAFE_INTEGER;
          (jsonSchema as JsonSchema7NumberType).maximum ??=
            Number.MAX_SAFE_INTEGER;
        }

        if ((jsonSchema as {type: string}).type !== undefined) {
          (jsonSchema as {type: string}).type = (
            jsonSchema as {type: string}
          ).type.toUpperCase();
        }

        return jsonSchema;
      },
    }) as Schema;
  }

  throw new Error('Unsupported Zod schema version.');
}
