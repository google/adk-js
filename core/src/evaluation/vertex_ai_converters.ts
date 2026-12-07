/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import type {protos} from '@google-cloud/aiplatform';
import {
  type Content,
  type FunctionDeclaration,
  type Part,
  type Schema,
  type Tool,
  Type,
} from '@google/genai';

type VertexContent = protos.google.cloud.aiplatform.v1beta1.IContent;
type VertexSchema = protos.google.cloud.aiplatform.v1beta1.ISchema;
type VertexPart = protos.google.cloud.aiplatform.v1beta1.IPart;
type VertexTool = protos.google.cloud.aiplatform.v1beta1.ITool;
type VertexFunctionDeclaration =
  protos.google.cloud.aiplatform.v1beta1.IFunctionDeclaration;
type ProtoValue = protos.google.protobuf.IValue;
type ProtoStruct = protos.google.protobuf.IStruct;

/**
 * Converts a JSON value into a `google.protobuf.Value`.
 *
 * The generated gRPC client encodes `Struct` and `Value` fields from their
 * protobuf object form, not from plain JSON, so free-form data such as
 * function call arguments has to be wrapped before it is sent.
 */
export function toProtoValue(value: unknown): ProtoValue {
  if (value === null || value === undefined) {
    return {nullValue: 'NULL_VALUE'};
  }
  if (typeof value === 'number') {
    return {numberValue: value};
  }
  if (typeof value === 'string') {
    return {stringValue: value};
  }
  if (typeof value === 'boolean') {
    return {boolValue: value};
  }
  if (Array.isArray(value)) {
    return {listValue: {values: value.map(toProtoValue)}};
  }
  if (typeof value === 'object') {
    return {structValue: toProtoStruct(value)};
  }
  return {stringValue: String(value)};
}

/** Converts a JSON object into a `google.protobuf.Struct`. */
export function toProtoStruct(value: object): ProtoStruct {
  return {
    fields: Object.fromEntries(
      Object.entries(value)
        .filter(([, field]) => field !== undefined)
        .map(([key, field]) => [key, toProtoValue(field)]),
    ),
  };
}

/**
 * Converts a `Content` into the Vertex AI content message.
 *
 * Text, inline data, file data, function calls and function responses are
 * kept. Other part kinds carry nothing an evaluation judge reads, and are
 * dropped.
 */
export function toVertexContent(content: Content): VertexContent {
  return {
    role: content.role,
    parts: (content.parts ?? []).flatMap((part) => {
      const vertexPart = toVertexPart(part);
      return vertexPart ? [vertexPart] : [];
    }),
  };
}

/**
 * Normalizes URL-safe base64 (`-`/`_`) to standard base64 (`+`/`/`) because
 * `@google-cloud/aiplatform` encodes proto `bytes` fields via `@protobufjs/base64`.
 */
function toStandardBase64(value: string): string {
  return value.replace(/-/g, '+').replace(/_/g, '/');
}

function toVertexPart(part: Part): VertexPart | undefined {
  const thoughtFields: VertexPart = {
    ...(part.thought ? {thought: true} : {}),
    ...(part.thoughtSignature
      ? {thoughtSignature: toStandardBase64(part.thoughtSignature)}
      : {}),
  };
  if (part.text !== undefined) {
    return {text: part.text, ...thoughtFields};
  }
  if (part.functionCall) {
    return {
      functionCall: {
        id: part.functionCall.id,
        name: part.functionCall.name,
        args: toProtoStruct(part.functionCall.args ?? {}),
      },
      ...thoughtFields,
    };
  }
  if (part.functionResponse) {
    return {
      functionResponse: {
        id: part.functionResponse.id,
        name: part.functionResponse.name,
        response: toProtoStruct(part.functionResponse.response ?? {}),
      },
      ...thoughtFields,
    };
  }
  if (part.inlineData) {
    return {
      inlineData: {
        mimeType: part.inlineData.mimeType,
        data:
          part.inlineData.data !== undefined
            ? toStandardBase64(part.inlineData.data)
            : undefined,
      },
      ...thoughtFields,
    };
  }
  if (part.fileData) {
    return {
      fileData: {
        mimeType: part.fileData.mimeType,
        fileUri: part.fileData.fileUri,
      },
      ...thoughtFields,
    };
  }
  return undefined;
}

/**
 * Converts `Tool` declarations into Vertex AI tool messages.
 *
 * Only function declarations are kept: they are what an evaluation judge
 * reads to understand which tools an agent can call.
 */
export function toVertexTools(tools: readonly Tool[]): VertexTool[] {
  return tools
    .filter((tool) => (tool.functionDeclarations ?? []).length > 0)
    .map((tool) => ({
      functionDeclarations: (tool.functionDeclarations ?? []).map(
        toVertexFunctionDeclaration,
      ),
    }));
}

function toVertexFunctionDeclaration(
  declaration: FunctionDeclaration,
): VertexFunctionDeclaration {
  return {
    name: declaration.name,
    description: declaration.description,
    parametersJsonSchema:
      declaration.parametersJsonSchema !== undefined
        ? toProtoValue(declaration.parametersJsonSchema)
        : undefined,
    parameters: declaration.parameters
      ? toVertexSchema(declaration.parameters)
      : undefined,
    responseJsonSchema:
      declaration.responseJsonSchema !== undefined
        ? toProtoValue(declaration.responseJsonSchema)
        : undefined,
    response: declaration.response
      ? toVertexSchema(declaration.response)
      : undefined,
  };
}

/**
 * Converts a `Schema` into the Vertex AI schema message.
 *
 * Vertex AI has no `NULL` type; such a schema is sent as `nullable` with no
 * type. `default` and `example` are free-form values and are wrapped as
 * `google.protobuf.Value`.
 */
function toVertexSchema(schema: Schema): VertexSchema {
  const {
    type,
    items,
    properties,
    anyOf,
    default: defaultValue,
    example,
    ...rest
  } = schema;
  return {
    ...rest,
    type: type === Type.NULL ? undefined : type,
    nullable: type === Type.NULL ? true : rest.nullable,
    items: items ? toVertexSchema(items) : undefined,
    properties: properties
      ? Object.fromEntries(
          Object.entries(properties).map(([name, property]) => [
            name,
            toVertexSchema(property),
          ]),
        )
      : undefined,
    anyOf: anyOf?.map(toVertexSchema),
    default:
      defaultValue !== undefined ? toProtoValue(defaultValue) : undefined,
    example: example !== undefined ? toProtoValue(example) : undefined,
  };
}
