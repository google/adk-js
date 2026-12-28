/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Field names of the Schema interface exported by @google/genai. A schema
 * that carries any other field is rejected by the Gemini API with a 400
 * ("Unknown name ..."), and the rejection fails the whole model call, not
 * only the tool that declared it.
 */
const GEMINI_SCHEMA_FIELDS: ReadonlySet<string> = new Set([
  'anyOf',
  'default',
  'description',
  'enum',
  'example',
  'format',
  'items',
  'maxItems',
  'maxLength',
  'maxProperties',
  'maximum',
  'minItems',
  'minLength',
  'minProperties',
  'minimum',
  'nullable',
  'pattern',
  'properties',
  'propertyOrdering',
  'required',
  'title',
  'type',
]);

/**
 * Composition keywords that are not Schema fields but that the Gemini
 * backend accepts, as zodObjectToSchema also keeps them.
 */
const KEPT_COMPOSITION_FIELDS: ReadonlySet<string> = new Set([
  'oneOf',
  'allOf',
  'not',
]);

/** Keywords whose value is a list of schemas. */
const SCHEMA_LIST_FIELDS = ['anyOf', 'oneOf', 'allOf'] as const;

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Rewrites a JSON Schema const as the single-value enum that the Gemini
 * Schema uses for the same constraint, which is also what FunctionTool
 * declares for a z.literal.
 */
function rewriteConst(schema: Record<string, unknown>): void {
  if (!Object.hasOwn(schema, 'const')) {
    return;
  }
  const value = schema['const'];
  delete schema['const'];
  if (schema['enum'] === undefined && value !== null && value !== undefined) {
    schema['enum'] = [value];
  }
}

/**
 * Rewrites the prefixItems of a tuple as items, because Schema.items is one
 * schema. The positions and the rest element become the branches of an anyOf,
 * which is how FunctionTool declares a tuple. items: false, which closes a
 * tuple, adds no branch.
 */
function rewritePrefixItems(schema: Record<string, unknown>): void {
  const prefixItems = schema['prefixItems'];
  if (!Array.isArray(prefixItems)) {
    return;
  }
  delete schema['prefixItems'];
  const branches: unknown[] = [...prefixItems];
  const rest = schema['items'];
  if (isPlainRecord(rest)) {
    branches.push(rest);
  } else if (rest === true) {
    branches.push({});
  }
  // Whatever items held (a rest schema, false, or a legacy tuple list), the
  // union above replaces it.
  delete schema['items'];
  if (branches.length === 1 && isPlainRecord(branches[0])) {
    schema['items'] = branches[0];
  } else if (branches.length > 0) {
    schema['items'] = {anyOf: branches};
  }
}

/**
 * Rewrites enum members as strings. The Gemini Schema declares enum as
 * string[], so a numeric or boolean member is rejected with
 * "Invalid value ... (TYPE_STRING)".
 */
function stringifyEnum(schema: Record<string, unknown>): void {
  const values = schema['enum'];
  if (!Array.isArray(values)) {
    return;
  }
  const strings = values
    .filter(
      (v) =>
        typeof v === 'string' ||
        typeof v === 'number' ||
        typeof v === 'boolean',
    )
    .map((v) => (typeof v === 'string' ? v : String(v)));
  if (strings.length > 0) {
    schema['enum'] = strings;
  } else {
    delete schema['enum'];
  }
}

/**
 * Rewrites a JSON Schema type array (e.g. ["string", "null"] or
 * ["string", "number"]) into Gemini Schema's scalar type / nullable / anyOf
 * representation. @google/genai only rewrites type arrays inside properties,
 * items and anyOf, leaving type arrays inside oneOf, allOf or not untouched,
 * which the Gemini API rejects with a 400.
 */
function rewriteTypeArray(schema: Record<string, unknown>): void {
  const rawType = schema['type'];
  if (!Array.isArray(rawType)) {
    return;
  }
  delete schema['type'];

  let hasNull = false;
  const nonNull: string[] = [];
  const seen = new Set<string>();
  for (const entry of rawType) {
    if (typeof entry !== 'string') {
      continue;
    }
    if (entry.toLowerCase() === 'null') {
      hasNull = true;
      continue;
    }
    if (!seen.has(entry)) {
      seen.add(entry);
      nonNull.push(entry);
    }
  }

  if (hasNull) {
    schema['nullable'] = true;
  }
  if (schema['anyOf'] !== undefined) {
    return;
  }
  if (nonNull.length === 1) {
    schema['type'] = nonNull[0];
  } else if (nonNull.length > 1) {
    schema['anyOf'] = nonNull.map((t) => ({type: t}));
  }
}

function isNullTypeBranch(branch: unknown): boolean {
  if (!isPlainRecord(branch)) {
    return false;
  }
  const branchType = branch['type'];
  return typeof branchType === 'string' && branchType.toLowerCase() === 'null';
}

/**
 * Collapses null branches inside anyOf (such as a nullable array or object
 * inside a discriminatedUnion branch) into nullable: true, because the Gemini
 * Schema Type enum has no null value and @google/genai does not recurse into
 * oneOf, allOf or not.
 */
function rewriteNullableAnyOf(schema: Record<string, unknown>): void {
  const branches = schema['anyOf'];
  if (!Array.isArray(branches)) {
    return;
  }
  const nonNull = branches.filter((branch) => !isNullTypeBranch(branch));
  if (nonNull.length === branches.length) {
    return;
  }
  schema['nullable'] = true;
  if (nonNull.length === 1 && isPlainRecord(nonNull[0])) {
    delete schema['anyOf'];
    for (const [key, value] of Object.entries(nonNull[0])) {
      if (schema[key] === undefined) {
        schema[key] = value;
      }
    }
  } else if (nonNull.length > 0) {
    schema['anyOf'] = nonNull;
  } else {
    delete schema['anyOf'];
  }
}

/**
 * Normalizes one schema node and every schema below it in place.
 */
function normalizeNode(node: unknown): unknown {
  // JSON Schema allows a boolean where a schema is expected. Gemini has no
  // equivalent, so both become an unconstrained schema.
  if (typeof node === 'boolean') {
    return {};
  }
  if (!isPlainRecord(node)) {
    return node;
  }
  const schema = node;

  rewriteConst(schema);
  rewritePrefixItems(schema);
  stringifyEnum(schema);
  rewriteTypeArray(schema);

  for (const key of Object.keys(schema)) {
    if (!GEMINI_SCHEMA_FIELDS.has(key) && !KEPT_COMPOSITION_FIELDS.has(key)) {
      delete schema[key];
    }
  }

  if (isPlainRecord(schema['properties'])) {
    const properties = schema['properties'];
    for (const name of Object.keys(properties)) {
      properties[name] = normalizeNode(properties[name]);
    }
  }
  if (schema['items'] !== undefined) {
    schema['items'] = normalizeNode(schema['items']);
  }
  if (schema['not'] !== undefined) {
    schema['not'] = normalizeNode(schema['not']);
  }
  for (const key of SCHEMA_LIST_FIELDS) {
    const branches = schema[key];
    if (Array.isArray(branches)) {
      schema[key] = branches.map((branch) => normalizeNode(branch));
    }
  }

  rewriteNullableAnyOf(schema);
  return schema;
}

/**
 * Rewrites a third-party JSON Schema, such as the schema of a wrapped
 * LangChain or CrewAI tool, so that it only uses fields the Gemini Schema
 * accepts. The schema is modified in place and returned.
 *
 * Zod v4 emits propertyNames for z.record, const for z.literal, prefixItems
 * for z.tuple, and type arrays for nullable or union fields. None of these is
 * a Gemini Schema field. Constraints that have a Schema equivalent are
 * rewritten (const becomes a one-value enum, prefixItems becomes items, type
 * arrays and nullable anyOf branches become scalar type/nullable/anyOf); the
 * others are dropped, and the wrapped tool still validates its input against
 * its own schema.
 */
export function normalizeSchemaForGemini<T>(schema: T): T {
  return normalizeNode(schema) as T;
}
