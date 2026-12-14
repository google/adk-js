/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {FunctionDeclaration, Schema, Type} from '@google/genai';
import {zodToJsonSchema as toJSONSchemaV3} from 'zod-to-json-schema';
import {z as z3} from 'zod/v3';
import {toJSONSchema as toJSONSchemaV4, z as z4} from 'zod/v4';

import {formatError} from '../utils/error_utils.js';
import {MCPToolSchema, toGeminiSchema} from '../utils/gemini_schema_util.js';
import {genaiSchemaToJsonSchema} from '../utils/genai_schema_to_json.js';
import {compileJsonSchema, SchemaLike} from '../utils/schema.js';
import {
  isZodObject,
  isZodSchema,
  isZodV3Schema,
  isZodV4Schema,
  isZodVoidOrUndefined,
  zodObjectToSchema,
} from '../utils/simple_zod_to_json.js';

import {BaseTool, RunAsyncToolRequest} from './base_tool.js';

export const SET_MODEL_RESPONSE_TOOL_NAME = 'set_model_response';

const SET_MODEL_RESPONSE_TOOL_SIGNATURE_SYMBOL = Symbol.for(
  'google.adk.setModelResponseTool',
);

const GENAI_TYPE_VALUES = new Set<string>([
  'OBJECT',
  'STRING',
  'NUMBER',
  'INTEGER',
  'BOOLEAN',
  'ARRAY',
  'NULL',
  'TYPE_UNSPECIFIED',
]);

/**
 * Checks whether an object is a {@link SetModelResponseTool} instance.
 */
export function isSetModelResponseTool(
  obj: unknown,
): obj is SetModelResponseTool {
  return (
    typeof obj === 'object' &&
    obj !== null &&
    SET_MODEL_RESPONSE_TOOL_SIGNATURE_SYMBOL in obj &&
    obj[SET_MODEL_RESPONSE_TOOL_SIGNATURE_SYMBOL] === true
  );
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null) {
    return false;
  }
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function isZodNever(schema: unknown): boolean {
  if (isZodV4Schema(schema)) {
    const def = (schema as {_zod?: {def?: {type?: unknown}}})._zod?.def;
    return def?.type === 'never';
  }
  if (isZodV3Schema(schema)) {
    const def = (schema as {_def?: {typeName?: unknown}})._def;
    return def?.typeName === 'ZodNever';
  }
  return false;
}

function unwrapZodSchema(
  schema: z3.ZodType | z4.ZodType,
): z3.ZodType | z4.ZodType {
  let current: unknown = schema;
  const seen = new Set<unknown>();

  while (current && typeof current === 'object' && !seen.has(current)) {
    seen.add(current);

    if (isZodV4Schema(current)) {
      const def = (
        current as {
          _zod?: {
            def?: {
              type?: string;
              in?: unknown;
              out?: unknown;
              innerType?: unknown;
            };
          };
        }
      )._zod?.def;

      if (def?.type === 'pipe') {
        const inputDef = (
          def.in as {_zod?: {def?: {type?: string}}} | undefined
        )?._zod?.def;
        current = inputDef?.type === 'transform' ? def.out : def.in;
        continue;
      }

      if (
        (def?.type === 'default' ||
          def?.type === 'prefault' ||
          def?.type === 'readonly' ||
          def?.type === 'catch') &&
        def.innerType
      ) {
        current = def.innerType;
        continue;
      }
      break;
    }

    if (isZodV3Schema(current)) {
      const def = (
        current as {
          _def?: {
            typeName?: string;
            schema?: unknown;
            innerType?: unknown;
            in?: unknown;
          };
        }
      )._def;

      if (def?.typeName === 'ZodEffects' && def.schema) {
        current = def.schema;
        continue;
      }
      if (
        (def?.typeName === 'ZodDefault' ||
          def?.typeName === 'ZodReadonly' ||
          def?.typeName === 'ZodCatch') &&
        def.innerType
      ) {
        current = def.innerType;
        continue;
      }
      if (def?.typeName === 'ZodPipeline' && def.in) {
        current = def.in;
        continue;
      }
      break;
    }

    break;
  }

  return isZodSchema(current) ? current : schema;
}

function getZodArrayElement(
  schema: z3.ZodType | z4.ZodType,
): (z3.ZodType | z4.ZodType) | undefined {
  if (isZodV4Schema(schema)) {
    const def = (schema as {_zod?: {def?: {type?: string; element?: unknown}}})
      ._zod?.def;
    if (def?.type === 'array' && isZodSchema(def.element)) {
      return def.element;
    }
    return undefined;
  }
  if (isZodV3Schema(schema)) {
    const def = (schema as {_def?: {typeName?: string; type?: unknown}})._def;
    if (def?.typeName === 'ZodArray' && isZodSchema(def.type)) {
      return def.type;
    }
  }
  return undefined;
}

function assertValidOutputSchema(
  outputSchema: SchemaLike | Record<string, unknown>,
): void {
  if (outputSchema === null || typeof outputSchema !== 'object') {
    throw new TypeError('outputSchema must be a valid schema.');
  }

  if (isZodSchema(outputSchema)) {
    const unwrapped = unwrapZodSchema(outputSchema);
    if (
      isZodVoidOrUndefined(outputSchema) ||
      isZodNever(outputSchema) ||
      isZodVoidOrUndefined(unwrapped) ||
      isZodNever(unwrapped)
    ) {
      throw new TypeError('outputSchema cannot be void, undefined, or never.');
    }
  }
}

function isGenaiStyleSchema(
  schema: unknown,
  seen = new Set<unknown>(),
): boolean {
  if (!isPlainObject(schema) || seen.has(schema)) {
    return false;
  }
  seen.add(schema);

  if (
    typeof schema['type'] === 'string' &&
    GENAI_TYPE_VALUES.has(schema['type'])
  ) {
    return true;
  }
  if ('nullable' in schema) {
    return true;
  }
  if (isPlainObject(schema['properties'])) {
    for (const prop of Object.values(schema['properties'])) {
      if (isGenaiStyleSchema(prop, seen)) {
        return true;
      }
    }
  }
  if (schema['items'] && isGenaiStyleSchema(schema['items'], seen)) {
    return true;
  }
  if (Array.isArray(schema['anyOf'])) {
    for (const branch of schema['anyOf']) {
      if (isGenaiStyleSchema(branch, seen)) {
        return true;
      }
    }
  }
  return false;
}

function resolveJsonPointer(
  root: Record<string, unknown>,
  ref: string,
): Record<string, unknown> | undefined {
  if (ref === '#') {
    return root;
  }
  if (!ref.startsWith('#/')) {
    return undefined;
  }

  let current: unknown = root;
  const segments = ref.slice(2).split('/');
  for (const rawSegment of segments) {
    const segment = rawSegment.replace(/~1/g, '/').replace(/~0/g, '~');
    if (!isPlainObject(current) || !Object.hasOwn(current, segment)) {
      return undefined;
    }
    current = current[segment];
  }
  return isPlainObject(current) ? current : undefined;
}

const SCHEMA_MAP_KEYWORDS = new Set([
  'properties',
  'patternProperties',
  'dependentSchemas',
  'dependencies',
]);

const SCHEMA_VALUE_KEYWORDS = new Set([
  'items',
  'additionalProperties',
  'additionalItems',
  'unevaluatedProperties',
  'unevaluatedItems',
  'propertyNames',
  'contains',
  'if',
  'then',
  'else',
  'not',
  'allOf',
  'anyOf',
  'oneOf',
  'prefixItems',
]);

const STRIPPED_SCHEMA_METADATA_KEYS = new Set([
  '$schema',
  '$defs',
  'definitions',
]);

function inlineSchemaPropertyValue(
  key: string,
  value: unknown,
  root: Record<string, unknown>,
  activeRefs: Set<string>,
): unknown {
  if (SCHEMA_MAP_KEYWORDS.has(key) && isPlainObject(value)) {
    return inlineNonCyclicRefs(value, root, activeRefs, true);
  }
  if (SCHEMA_VALUE_KEYWORDS.has(key)) {
    return inlineNonCyclicRefs(value, root, activeRefs, false);
  }
  return value;
}

function inlineNonCyclicRefs(
  node: unknown,
  root: Record<string, unknown>,
  activeRefs = new Set<string>(),
  inSchemaMap = false,
): unknown {
  if (Array.isArray(node)) {
    return node.map((item) =>
      inlineNonCyclicRefs(item, root, activeRefs, false),
    );
  }
  if (!isPlainObject(node)) {
    return node;
  }

  if (inSchemaMap) {
    const mapCopy: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(node)) {
      Object.defineProperty(mapCopy, key, {
        value: inlineNonCyclicRefs(value, root, activeRefs, false),
        writable: true,
        enumerable: true,
        configurable: true,
      });
    }
    return mapCopy;
  }

  let targetBase: Record<string, unknown> | undefined;
  let nextActive = activeRefs;
  let skipRef = false;
  if (typeof node['$ref'] === 'string') {
    const ref = node['$ref'];
    if (activeRefs.has(ref)) {
      return {type: 'object'};
    }
    const target = resolveJsonPointer(root, ref);
    if (target) {
      nextActive = new Set(activeRefs);
      nextActive.add(ref);
      const resolvedTarget = inlineNonCyclicRefs(
        target,
        root,
        nextActive,
        false,
      );
      if (isPlainObject(resolvedTarget)) {
        targetBase = resolvedTarget;
        skipRef = true;
      }
    }
  }

  const copy: Record<string, unknown> = targetBase ? {...targetBase} : {};
  for (const [key, value] of Object.entries(node)) {
    if (STRIPPED_SCHEMA_METADATA_KEYS.has(key) || (skipRef && key === '$ref')) {
      continue;
    }
    Object.defineProperty(copy, key, {
      value: inlineSchemaPropertyValue(key, value, root, nextActive),
      writable: true,
      enumerable: true,
      configurable: true,
    });
  }
  return copy;
}

function isNullSchemaBranch(node: unknown): boolean {
  if (!isPlainObject(node)) {
    return false;
  }
  if (node['type'] === 'null') {
    return true;
  }
  return (
    Array.isArray(node['enum']) &&
    node['enum'].length === 1 &&
    node['enum'][0] === null
  );
}

function resolveSchemaBranch(
  schemaNode: unknown,
  rootSchema: Record<string, unknown>,
  value?: unknown,
  visited = new Set<unknown>(),
): Record<string, unknown> | undefined {
  if (!isPlainObject(schemaNode) || visited.has(schemaNode)) {
    return undefined;
  }
  visited.add(schemaNode);

  if (typeof schemaNode['$ref'] === 'string') {
    const target = resolveJsonPointer(rootSchema, schemaNode['$ref']);
    if (target) {
      return resolveSchemaBranch(target, rootSchema, value, visited);
    }
  }

  const unionBranches = Array.isArray(schemaNode['anyOf'])
    ? schemaNode['anyOf']
    : Array.isArray(schemaNode['oneOf'])
      ? schemaNode['oneOf']
      : undefined;

  if (unionBranches) {
    const nonNullBranches = unionBranches
      .filter((branch) => !isNullSchemaBranch(branch))
      .map(
        (branch) =>
          resolveSchemaBranch(branch, rootSchema, value, new Set(visited)) ??
          (isPlainObject(branch) ? branch : undefined),
      )
      .filter(
        (branch): branch is Record<string, unknown> => branch !== undefined,
      );

    if (nonNullBranches.length === 1) {
      return nonNullBranches[0];
    }

    if (nonNullBranches.length > 1 && isPlainObject(value)) {
      let bestBranch: Record<string, unknown> | undefined;
      let bestScore = -1;

      for (const branch of nonNullBranches) {
        const props = isPlainObject(branch['properties'])
          ? branch['properties']
          : undefined;
        if (!props) {
          continue;
        }

        let score = 0;
        let matchesLiterals = true;
        for (const [propKey, propSchema] of Object.entries(props)) {
          if (!isPlainObject(propSchema) || !Object.hasOwn(value, propKey)) {
            continue;
          }
          const fieldVal = value[propKey];
          if ('const' in propSchema) {
            if (propSchema['const'] === fieldVal) {
              score += 10;
            } else {
              matchesLiterals = false;
              break;
            }
          } else if (
            Array.isArray(propSchema['enum']) &&
            propSchema['enum'].length === 1
          ) {
            if (propSchema['enum'][0] === fieldVal) {
              score += 10;
            } else {
              matchesLiterals = false;
              break;
            }
          } else {
            score += 1;
          }
        }

        if (!matchesLiterals) {
          continue;
        }
        if (score > bestScore) {
          bestScore = score;
          bestBranch = branch;
        }
      }

      if (bestBranch) {
        return bestBranch;
      }
    }
  }

  return schemaNode;
}

/**
 * Strips `undefined` values everywhere and `null` values on optional declared
 * object properties before validating against Zod/JSON Schema.
 */
function stripNullishFields(
  value: unknown,
  schemaNode: unknown,
  rootSchema: Record<string, unknown>,
): unknown {
  if (Array.isArray(value)) {
    const resolvedArray = resolveSchemaBranch(schemaNode, rootSchema, value);
    const prefixItems = Array.isArray(resolvedArray?.['prefixItems'])
      ? resolvedArray['prefixItems']
      : undefined;
    const itemSchema = resolvedArray?.['items'];
    return value.map((item, index) =>
      stripNullishFields(
        item,
        prefixItems && index < prefixItems.length
          ? prefixItems[index]
          : itemSchema,
        rootSchema,
      ),
    );
  }

  if (!isPlainObject(value)) {
    return value;
  }

  const resolvedObject = resolveSchemaBranch(schemaNode, rootSchema, value);
  const props = isPlainObject(resolvedObject?.['properties'])
    ? resolvedObject['properties']
    : undefined;
  const required = new Set<string>(
    Array.isArray(resolvedObject?.['required'])
      ? resolvedObject['required'].filter(
          (item): item is string => typeof item === 'string',
        )
      : [],
  );
  const additionalProperties = isPlainObject(
    resolvedObject?.['additionalProperties'],
  )
    ? resolvedObject['additionalProperties']
    : undefined;

  const cleaned: Record<string, unknown> = {};
  for (const [key, entryValue] of Object.entries(value)) {
    if (entryValue === undefined) {
      continue;
    }

    const hasDeclaredProperty =
      props !== undefined && Object.hasOwn(props, key);
    if (entryValue === null && hasDeclaredProperty && !required.has(key)) {
      continue;
    }

    const childSchema = hasDeclaredProperty ? props[key] : additionalProperties;
    const cleanedChild = stripNullishFields(
      entryValue,
      childSchema,
      rootSchema,
    );

    Object.defineProperty(cleaned, key, {
      value: cleanedChild,
      writable: true,
      enumerable: true,
      configurable: true,
    });
  }

  return cleaned;
}

function getSchemaTypeName(
  schemaNode: Record<string, unknown>,
): string | undefined {
  const rawType = schemaNode['type'];
  if (typeof rawType === 'string') {
    return rawType.toLowerCase();
  }
  if (Array.isArray(rawType)) {
    const nonNull = rawType.filter(
      (entry): entry is string =>
        typeof entry === 'string' && entry.toLowerCase() !== 'null',
    );
    if (nonNull.length === 1) {
      return nonNull[0].toLowerCase();
    }
  }
  return undefined;
}

function detectWrapperKey(
  outputSchema: SchemaLike | Record<string, unknown>,
  jsonSchema: Record<string, unknown>,
): 'items' | 'response' | undefined {
  if (isZodSchema(outputSchema)) {
    const unwrapped = unwrapZodSchema(outputSchema);
    if (isZodObject(unwrapped)) {
      return undefined;
    }
    const element = getZodArrayElement(unwrapped);
    if (element && isZodObject(unwrapZodSchema(element))) {
      return 'items';
    }
    return 'response';
  }

  const resolved = resolveSchemaBranch(jsonSchema, jsonSchema) ?? jsonSchema;
  const typeName = getSchemaTypeName(resolved);

  if (typeName === 'object' && isPlainObject(resolved['properties'])) {
    return undefined;
  }
  if (typeName === 'array' && isPlainObject(resolved['items'])) {
    const resolvedItems =
      resolveSchemaBranch(resolved['items'], jsonSchema) ?? resolved['items'];
    if (getSchemaTypeName(resolvedItems) === 'object') {
      return 'items';
    }
  }
  return 'response';
}

function toPlainRecord(value: unknown): Record<string, unknown> {
  return isPlainObject(value) ? value : {};
}

function buildJsonSchema(outputSchema: SchemaLike | Record<string, unknown>): {
  jsonSchema: Record<string, unknown>;
  isGenai: boolean;
} {
  if (isZodV4Schema(outputSchema)) {
    return {
      jsonSchema: toPlainRecord(
        toJSONSchemaV4(outputSchema, {
          reused: 'inline',
          io: 'input',
          unrepresentable: 'any',
        }),
      ),
      isGenai: false,
    };
  }
  if (isZodV3Schema(outputSchema)) {
    return {
      jsonSchema: toPlainRecord(
        toJSONSchemaV3(outputSchema, {
          $refStrategy: 'none',
        }),
      ),
      isGenai: false,
    };
  }
  if (isGenaiStyleSchema(outputSchema)) {
    return {
      jsonSchema: genaiSchemaToJsonSchema(outputSchema as Schema),
      isGenai: true,
    };
  }
  return {
    jsonSchema: toPlainRecord(outputSchema),
    isGenai: false,
  };
}

function toDeclarationParameters(
  outputSchema: SchemaLike | Record<string, unknown>,
  jsonSchema: Record<string, unknown>,
  isGenai: boolean,
  wrapperKey: 'items' | 'response' | undefined,
): Schema {
  let innerSchema: Schema;

  if (isGenai) {
    innerSchema = outputSchema as Schema;
  } else if (isZodObject(outputSchema)) {
    try {
      innerSchema = zodObjectToSchema(outputSchema);
    } catch {
      const inlined = inlineNonCyclicRefs(
        jsonSchema,
        jsonSchema,
      ) as MCPToolSchema;
      innerSchema = toGeminiSchema(inlined) ?? {type: Type.OBJECT};
    }
  } else {
    const inlined = inlineNonCyclicRefs(
      jsonSchema,
      jsonSchema,
    ) as MCPToolSchema;
    innerSchema = toGeminiSchema(inlined) ?? {type: Type.TYPE_UNSPECIFIED};
  }

  if (wrapperKey) {
    return {
      type: Type.OBJECT,
      properties: {[wrapperKey]: innerSchema},
      required: [wrapperKey],
    };
  }

  return innerSchema;
}

/**
 * Internal tool used for the `outputSchema` workaround when tools are also
 * present on an {@link LlmAgent}.
 *
 * The model invokes this tool to supply its final structured answer instead of
 * emitting plain text. Validated payloads are recorded on
 * `toolContext.actions.setModelResponse` so the agent flow yields a final model
 * response event carrying the structured JSON text and typed state value.
 */
export class SetModelResponseTool extends BaseTool {
  readonly [SET_MODEL_RESPONSE_TOOL_SIGNATURE_SYMBOL] = true;
  readonly outputSchema: SchemaLike | Record<string, unknown>;
  readonly wrapperKey?: 'items' | 'response';

  private readonly jsonSchema: Record<string, unknown>;
  private readonly declarationParameters: Schema;
  private readonly compiledValidator?: z4.ZodType;

  constructor(outputSchema: SchemaLike | Record<string, unknown>) {
    assertValidOutputSchema(outputSchema);
    super({
      name: SET_MODEL_RESPONSE_TOOL_NAME,
      description:
        'Set your final response using the required output schema. Use this' +
        ' tool to provide your final structured answer instead of replying with' +
        ' plain text.',
    });

    this.outputSchema = outputSchema;
    const {jsonSchema, isGenai} = buildJsonSchema(outputSchema);
    this.jsonSchema = jsonSchema;
    this.wrapperKey = detectWrapperKey(outputSchema, jsonSchema);
    this.declarationParameters = toDeclarationParameters(
      outputSchema,
      jsonSchema,
      isGenai,
      this.wrapperKey,
    );
    if (!isZodSchema(outputSchema)) {
      this.compiledValidator = compileJsonSchema(jsonSchema);
    }
  }

  /**
   * Returns the function declaration exposing the expected output schema.
   */
  override _getDeclaration(): FunctionDeclaration {
    return {
      name: this.name,
      description: this.description,
      parameters: this.declarationParameters,
    };
  }

  /**
   * Validates the model-provided structured response and stores it in
   * `toolContext.actions.setModelResponse`, or returns validation feedback for
   * the model to retry.
   */
  override async runAsync({
    args,
    toolContext,
  }: RunAsyncToolRequest): Promise<unknown> {
    const rawValue = this.wrapperKey
      ? isPlainObject(args) && Object.hasOwn(args, this.wrapperKey)
        ? args[this.wrapperKey]
        : undefined
      : args;

    const cleanedValue = stripNullishFields(
      rawValue,
      this.jsonSchema,
      this.jsonSchema,
    );

    let validated: unknown;
    try {
      if (isZodSchema(this.outputSchema)) {
        validated = this.outputSchema.parse(cleanedValue);
      } else if (this.compiledValidator) {
        validated = this.compiledValidator.parse(cleanedValue);
      } else {
        validated = cleanedValue;
      }
    } catch (error) {
      if (toolContext) {
        toolContext.actions.setModelResponse = undefined;
      }
      return {
        error:
          `Validation Error found:\n${formatError(error)}\n` +
          `Recall the ${SET_MODEL_RESPONSE_TOOL_NAME} function correctly, fix` +
          ' the errors, and call it again with all required fields using the' +
          ' correct types.',
      };
    }

    if (toolContext) {
      toolContext.actions.setModelResponse = validated;
    }

    return validated;
  }
}
