/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {OpenAPIV3} from 'openapi-types';
import {AuthCredential} from '../../../auth/auth_credential.js';
import {toSnakeCaseName} from '../../../utils/case_utils.js';
import {experimental} from '../../../utils/experimental.js';
import {
  ApiParameter,
  OperationParser,
  requiredSchemeName,
} from './operation_parser.js';

const VALID_SCHEMA_TYPES = new Set([
  'array',
  'boolean',
  'integer',
  'null',
  'number',
  'object',
  'string',
]);

export interface OperationEndpoint {
  baseUrl: string;
  path: string;
  method: string;
}

export interface ParsedOperation {
  name: string;
  description: string;
  endpoint: OperationEndpoint;
  operation: OpenAPIV3.OperationObject;
  parameters: ApiParameter[];
  returnValue?: ApiParameter;
  authScheme?: OpenAPIV3.SecuritySchemeObject;
  /**
   * Credential for the operation. The parser leaves this undefined; a caller
   * that builds a `ParsedOperation` by hand can set it, and `OpenAPIToolset`
   * passes it to the tool it creates.
   */
  authCredential?: AuthCredential;
}

@experimental
export class OpenApiSpecParser {
  private preservePropertyNames: boolean;
  private unconstrainedObjectBodyAsParameter: boolean;

  /**
   * @param options.preservePropertyNames Keeps the original parameter and
   *     function names instead of converting them to snake_case.
   * @param options.unconstrainedObjectBodyAsParameter Emits a whole-body
   *     parameter named `body` when an object request body schema has no
   *     properties. Defaults to `false`.
   *     @deprecated Retained for backwards compatibility; empty object schemas
   *     produce no parameters by default. This option will be removed in a
   *     future release.
   */
  constructor(
    options: {
      preservePropertyNames?: boolean;
      unconstrainedObjectBodyAsParameter?: boolean;
    } = {},
  ) {
    this.preservePropertyNames = options.preservePropertyNames ?? false;
    this.unconstrainedObjectBodyAsParameter =
      options.unconstrainedObjectBodyAsParameter ?? false;
  }

  /**
   * Parses an OpenAPI specification document and extracts a list of operations.
   *
   * @param openapiSpec The OpenAPI V3 document to parse.
   * @returns An array of parsed operations.
   */
  @experimental
  public parse(openapiSpec: OpenAPIV3.Document): ParsedOperation[] {
    const resolvedSpec = resolveReferences(openapiSpec);
    const sanitizedSpec = sanitizeSchemaTypes(resolvedSpec);
    return collectOperations(sanitizedSpec, {
      preservePropertyNames: this.preservePropertyNames,
      unconstrainedObjectBodyAsParameter:
        this.unconstrainedObjectBodyAsParameter,
    });
  }
}

/**
 * Copies a JSON-serializable value.
 */
function deepCopy<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

/**
 * Resolves all internal $ref references in the OpenAPI spec document.
 *
 * Every resolved reference is copied out of the cache, so two operations that
 * reference the same schema receive independent object graphs. The returned
 * document shares nothing with `spec`.
 */
function resolveReferences(spec: OpenAPIV3.Document): OpenAPIV3.Document {
  const resolvedCache = new Map<string, unknown>();
  const specCopy = deepCopy(spec);

  const recursiveResolve = (
    obj: unknown,
    currentDoc: OpenAPIV3.Document,
    seenRefs = new Set<string>(),
  ): unknown => {
    if (typeof obj !== 'object' || obj === null) {
      return obj;
    }

    if (Array.isArray(obj)) {
      return obj.map((item) => recursiveResolve(item, currentDoc, seenRefs));
    }

    const objRecord = obj as Record<string, unknown>;
    if (
      Object.hasOwn(objRecord, '$ref') &&
      typeof objRecord['$ref'] === 'string'
    ) {
      const refString = objRecord['$ref'] as string;

      if (seenRefs.has(refString) && !resolvedCache.has(refString)) {
        // Circular reference detected. Break cycle.
        const copy = {...objRecord};
        delete copy['$ref'];
        return copy;
      }

      seenRefs.add(refString);

      if (resolvedCache.has(refString)) {
        return deepCopy(resolvedCache.get(refString));
      }

      let resolvedValue = resolveRef(refString, currentDoc);
      if (resolvedValue !== undefined) {
        resolvedValue = recursiveResolve(resolvedValue, currentDoc, seenRefs);
        resolvedCache.set(refString, resolvedValue);
        return deepCopy(resolvedValue);
      } else {
        seenRefs.delete(refString);
        return obj;
      }
    }

    const newDict: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(objRecord)) {
      Object.defineProperty(newDict, key, {
        value: recursiveResolve(value, currentDoc, seenRefs),
        writable: true,
        enumerable: true,
        configurable: true,
      });
    }
    return newDict;
  };

  return recursiveResolve(specCopy, specCopy) as OpenAPIV3.Document;
}

/**
 * Decodes the percent-encoding of a `$ref` fragment. A `%` that is not valid
 * percent-encoding is literal.
 */
function decodeFragment(fragment: string): string {
  return fragment.replace(/(?:%[0-9a-f]{2})+/gi, (encoded) => {
    try {
      return decodeURIComponent(encoded);
    } catch {
      return encoded;
    }
  });
}

/**
 * Looks up a JSON Pointer (RFC 6901) in the document.
 */
function resolvePointer(
  pointer: string,
  currentDoc: OpenAPIV3.Document,
): unknown {
  let current: unknown = currentDoc;
  for (const token of pointer.split('/').slice(1)) {
    if (typeof current !== 'object' || current === null) {
      return undefined;
    }
    // Some specs repeat a key verbatim instead of escaping it, so fall back to
    // the raw token.
    const unescaped = token.replace(/~1/g, '/').replace(/~0/g, '~');
    const key = [unescaped, token].find((candidate) =>
      Object.hasOwn(current as object, candidate),
    );
    if (key === undefined) {
      return undefined;
    }
    current = (current as Record<string, unknown>)[key];
  }
  return typeof current === 'object' &&
    current !== null &&
    !Array.isArray(current)
    ? current
    : undefined;
}

/**
 * Resolves a single JSON reference string against the document.
 */
function resolveRef(
  refString: string,
  currentDoc: OpenAPIV3.Document,
): unknown {
  if (refString.split('/')[0] !== '#') {
    throw new Error(`External references not supported: ${refString}`);
  }

  // Percent-encoding belongs to the URI fragment, so decode it before the
  // pointer is split. Fall back to the raw fragment for unescaped keys.
  const fragment = refString.slice(1);
  return (
    resolvePointer(decodeFragment(fragment), currentDoc) ??
    resolvePointer(fragment, currentDoc)
  );
}

/**
 * Sanitizes schema types in the spec to ensure compatibility with Gemini
 * function calling.
 *
 * Rewrites `openapiSpec` in place. Its only caller passes the output of
 * `resolveReferences`, which shares nothing with the caller's document.
 */
function sanitizeSchemaTypes(
  openapiSpec: OpenAPIV3.Document,
): OpenAPIV3.Document {
  const sanitizeTypeField = (schemaDict: Record<string, unknown>) => {
    if (!Object.hasOwn(schemaDict, 'type')) return;

    const typeValue = schemaDict['type'];
    if (typeof typeValue === 'string') {
      const normalizedType = typeValue.toLowerCase();
      if (VALID_SCHEMA_TYPES.has(normalizedType)) {
        schemaDict['type'] = normalizedType;
      } else {
        delete schemaDict['type'];
      }
      return;
    }

    if (Array.isArray(typeValue)) {
      const validTypes: string[] = [];
      for (const entry of typeValue) {
        if (typeof entry !== 'string') continue;
        const normalizedEntry = entry.toLowerCase();
        if (
          VALID_SCHEMA_TYPES.has(normalizedEntry) &&
          !validTypes.includes(normalizedEntry)
        ) {
          validTypes.push(normalizedEntry);
        }
      }
      if (validTypes.length > 0) {
        schemaDict['type'] = validTypes;
      } else {
        delete schemaDict['type'];
      }
    }
  };

  const sanitizeRecursive = (obj: unknown, inSchema: boolean): unknown => {
    if (typeof obj !== 'object' || obj === null) {
      return obj;
    }

    if (Array.isArray(obj)) {
      return obj.map((item) => sanitizeRecursive(item, inSchema));
    }

    const objRecord = obj as Record<string, unknown>;
    if (inSchema) {
      sanitizeTypeField(objRecord);
    }

    for (const [key, value] of Object.entries(objRecord)) {
      const isSchemaContainer = key === 'schema' || key === 'schemas';
      objRecord[key] = sanitizeRecursive(value, inSchema || isSchemaContainer);
    }
    return objRecord;
  };

  return sanitizeRecursive(openapiSpec, false) as OpenAPIV3.Document;
}

/**
 * Resolves OpenAPI Server Object variables (`{name}`) in a server URL from
 * their declared `default`, falling back to the first `enum` entry.
 *
 * A placeholder with no declared variable is a spec error: left in place it
 * becomes a literal `{name}` in the request host.
 *
 * @throws {Error} If a placeholder has no variable declaring a value for it.
 */
export function resolveServerUrl(server: OpenAPIV3.ServerObject): string {
  return server.url.replace(/\{([^{}]+)\}/g, (_, name: string) => {
    const variable =
      server.variables && Object.hasOwn(server.variables, name)
        ? server.variables[name]
        : undefined;
    const value = variable?.default || variable?.enum?.[0];
    if (!value) {
      throw new Error(
        `Unresolved server URL variable '${name}' in '${server.url}'. ` +
          `Declare a default under servers[].variables.`,
      );
    }
    return value;
  });
}

function isParameterObject(
  param: OpenAPIV3.ReferenceObject | OpenAPIV3.ParameterObject,
): param is OpenAPIV3.ParameterObject {
  return (
    typeof param === 'object' &&
    param !== null &&
    !Array.isArray(param) &&
    Object.hasOwn(param, 'name')
  );
}

/**
 * Collects and parses all operations defined in the OpenAPI spec document.
 */
function collectOperations(
  spec: OpenAPIV3.Document,
  options: {
    preservePropertyNames?: boolean;
    unconstrainedObjectBodyAsParameter?: boolean;
  } = {},
): ParsedOperation[] {
  const preservePropertyNames = options.preservePropertyNames ?? false;
  const unconstrainedObjectBodyAsParameter =
    options.unconstrainedObjectBodyAsParameter ?? false;
  const operations: ParsedOperation[] = [];
  const server = spec.servers?.[0];
  const baseUrl = server ? resolveServerUrl(server) : '';

  const globalSchemeName = requiredSchemeName(spec.security);

  const authSchemes =
    (spec.components?.securitySchemes as Record<
      string,
      OpenAPIV3.SecuritySchemeObject
    >) || {};

  for (const [path, pathItem] of Object.entries(spec.paths || {})) {
    if (!pathItem) continue;

    const methods = [
      'get',
      'post',
      'put',
      'delete',
      'patch',
      'head',
      'options',
      'trace',
    ] as const;

    for (const method of methods) {
      const operation = pathItem[method];
      if (!operation) continue;

      // Merge path level parameters. `resolveReferences` has already
      // dereferenced `$ref` entries before `collectOperations` runs;
      // `isParameterObject` narrows `ReferenceObject | ParameterObject` using
      // an own-property check. An operation-level parameter with the same name
      // and location overrides the path-level one, so appending both would ask
      // the model for the same value twice.
      const pathParams = pathItem.parameters || [];
      const opParams = operation.parameters || [];
      const overridden = new Set(
        opParams
          .filter(isParameterObject)
          .map((param) => `${param.name}:${param.in ?? ''}`),
      );
      operation.parameters = [
        ...opParams,
        ...pathParams.filter(
          (param) =>
            !isParameterObject(param) ||
            !overridden.has(`${param.name}:${param.in ?? ''}`),
        ),
      ];

      if (!operation.operationId) {
        // Generate operation ID if missing
        operation.operationId = toSnakeCaseName(`${path}_${method}`);
      }

      const parser = new OperationParser(operation, {
        preservePropertyNames,
        unconstrainedObjectBodyAsParameter,
      });

      // Check for operation-specific auth scheme. An operation that declares
      // security of its own overrides the global requirement, including when
      // it declares that no auth is needed.
      const authSchemeName =
        operation.security === undefined
          ? globalSchemeName
          : parser.getAuthSchemeName();

      const authScheme =
        authSchemeName && Object.hasOwn(authSchemes, authSchemeName)
          ? authSchemes[authSchemeName]
          : undefined;

      operations.push({
        name: parser.getFunctionName(),
        description: parser.getDescription(),
        endpoint: {baseUrl, path, method},
        operation: operation,
        parameters: parser.getParameters(),
        returnValue: parser.getReturnValue(),
        authScheme: authScheme,
      });
    }
  }

  return operations;
}
