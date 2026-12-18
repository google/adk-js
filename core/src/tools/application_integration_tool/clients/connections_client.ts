/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {OpenAPIV3} from 'openapi-types';
import {experimental} from '../../../utils/experimental.js';
import {
  isJsonObject,
  JsonObject,
  toJsonObject,
} from '../../../utils/json_utils.js';
import {
  assertSafeGcpLocation,
  assertSafeGcpProjectId,
  assertSafeGcpResourceId,
  validateGcpResourcePath,
} from '../../../utils/resource_name_validation.js';
import {CloudPlatformTokenSource, sendCloudRequest} from './cloud_request.js';

/** Base URL of the Integration Connectors API. */
const CONNECTOR_URL = 'https://connectors.googleapis.com';

/** Wait between two polls of a long-running operation, in milliseconds. */
const OPERATION_POLL_INTERVAL_MS = 1000;

/** Maximum number of polls for a long-running operation before timing out. */
const MAX_OPERATION_POLL_ATTEMPTS = 60;

/** Options for {@link ConnectionsClient}. */
export interface ConnectionsClientOptions {
  /** The Google Cloud project ID. */
  project: string;
  /** The Google Cloud location, such as `us-central1`. */
  location: string;
  /** The connection name. */
  connection: string;
  /**
   * A service-account key, as a JSON string. When omitted, requests use
   * Application Default Credentials.
   */
  serviceAccountJson?: string;
}

/** Service details of an Integration Connectors connection. */
export interface ConnectionDetails {
  /** The resource name of the connection, or `''` when not reported. */
  name?: string;
  /**
   * The Service Directory name of the connection. For a connection with a
   * `host`, the TLS Service Directory name.
   */
  serviceName: string;
  /** The host of the connection, or `''` when it has none. */
  host: string;
  /** Whether the connection lets a request override its authentication. */
  authOverrideEnabled: boolean;
}

/** The schema of one entity of a connection, and the operations it supports. */
export interface EntitySchemaAndOperations {
  /** The JSON schema of the entity. */
  schema: JsonObject;
  /** The operations the entity supports, such as `LIST` or `GET`. */
  operations: string[];
}

/** The input and output schemas of one action of a connection. */
export interface ActionSchema {
  /** The JSON schema of the action input. */
  inputSchema: JsonObject;
  /** The JSON schema of the action output. */
  outputSchema: JsonObject;
  /** The description of the action. */
  description: string;
  /** The display name of the action. */
  displayName: string;
}

/** The OpenAPI document of the `ExecuteConnection` integration. */
export interface ConnectorSpec {
  openapi: string;
  info: {title: string; description: string; version: string};
  servers: Array<{url: string}>;
  security: Array<Record<string, string[]>>;
  /** Path items, keyed by path. */
  paths: Record<string, JsonObject>;
  components: {
    /** Schemas, keyed by name. */
    schemas: Record<string, JsonObject>;
    securitySchemes: Record<string, OpenAPIV3.SecuritySchemeObject>;
  };
}

/** Options for {@link getActionOperation}. */
export interface GetActionOperationOptions {
  /** The action name. */
  action: string;
  /** `EXECUTE_ACTION`, or `EXECUTE_QUERY` for a custom query. */
  operation: string;
  /** The display name of the action. */
  actionDisplayName: string;
  /** Prefix of the generated `operationId`. Defaults to `''`. */
  toolName?: string;
  /** Text appended to the description. Defaults to `''`. */
  toolInstructions?: string;
}

/** Options for {@link listOperation} and {@link getOperation}. */
export interface EntitySchemaOperationOptions {
  /** The entity name. */
  entity: string;
  /**
   * The entity JSON schema, quoted in the response description. Defaults to
   * `''`.
   */
  schemaAsString?: string;
  /** Prefix of the generated `operationId`. Defaults to `''`. */
  toolName?: string;
  /** Text appended to the description. Defaults to `''`. */
  toolInstructions?: string;
}

/**
 * Options for {@link createOperation}, {@link updateOperation} and
 * {@link deleteOperation}.
 */
export interface EntityOperationOptions {
  /** The entity name. */
  entity: string;
  /** Prefix of the generated `operationId`. Defaults to `''`. */
  toolName?: string;
  /** Text appended to the description. Defaults to `''`. */
  toolInstructions?: string;
}

interface PostOperationOptions {
  summary: string;
  description: string;
  operationId: string;
  xOperation: string;
  xEntity?: string;
  xAction?: string;
  requestSchemaRef: string;
  responseSchema: JsonObject;
}

function toStringValue(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function formatOperationError(error: unknown): string {
  if (typeof error === 'string' && error.length > 0) {
    return error;
  }
  if (
    isJsonObject(error) &&
    typeof error['message'] === 'string' &&
    error['message'].length > 0
  ) {
    return error['message'];
  }
  return JSON.stringify(error);
}

function schemaRef(name: string): {$ref: string} {
  return {$ref: `#/components/schemas/${name}`};
}

/** The base OpenAPI document of the `ExecuteConnection` integration. */
export const CONNECTOR_BASE_SPEC: ConnectorSpec = {
  openapi: '3.0.1',
  info: {
    title: 'ExecuteConnection',
    description: 'This tool can execute a query on connection',
    version: '4',
  },
  servers: [{url: 'https://integrations.googleapis.com'}],
  security: [{google_auth: ['https://www.googleapis.com/auth/cloud-platform']}],
  paths: {},
  components: {
    schemas: {
      operation: {
        type: 'string',
        default: 'LIST_ENTITIES',
        description:
          'Operation to execute. Possible values are LIST_ENTITIES, GET_ENTITY, CREATE_ENTITY, UPDATE_ENTITY, DELETE_ENTITY in case of entities. EXECUTE_ACTION in case of actions. and EXECUTE_QUERY in case of custom queries.',
      },
      entityId: {
        type: 'string',
        description: 'Name of the entity',
      },
      connectorInputPayload: {type: 'object'},
      filterClause: {
        type: 'string',
        default: '',
        description: 'WHERE clause in SQL query',
      },
      pageSize: {
        type: 'integer',
        default: 50,
        description: 'Number of entities to return in the response',
      },
      pageToken: {
        type: 'string',
        default: '',
        description: 'Page token to return the next page of entities',
      },
      connectionName: {
        type: 'string',
        default: '',
        description: 'Connection resource name to run the query for',
      },
      serviceName: {
        type: 'string',
        default: '',
        description: 'Service directory for the connection',
      },
      host: {
        type: 'string',
        default: '',
        description: 'Host name in case of tls service directory',
      },
      entity: {
        type: 'string',
        default: 'Issues',
        description: 'Entity to run the query for',
      },
      action: {
        type: 'string',
        default: 'ExecuteCustomQuery',
        description: 'Action to run the query for',
      },
      query: {
        type: 'string',
        default: '',
        description: 'Custom Query to execute on the connection',
      },
      dynamicAuthConfig: {
        type: 'object',
        default: {},
        description: 'Dynamic auth config for the connection',
      },
      timeout: {
        type: 'integer',
        default: 120,
        description: 'Timeout in seconds for execution of custom query',
      },
      sortByColumns: {
        type: 'array',
        items: {type: 'string'},
        default: [],
        description: 'Column to sort the results by',
      },
      connectorOutputPayload: {type: 'object'},
      nextPageToken: {type: 'string'},
      'execute-connector_Response': {
        required: ['connectorOutputPayload'],
        type: 'object',
        properties: {
          connectorOutputPayload: schemaRef('connectorOutputPayload'),
          nextPageToken: schemaRef('nextPageToken'),
        },
      },
    },
    securitySchemes: {
      google_auth: {
        type: 'oauth2',
        flows: {
          implicit: {
            authorizationUrl: 'https://accounts.google.com/o/oauth2/auth',
            scopes: {
              'https://www.googleapis.com/auth/cloud-platform':
                'Auth for google cloud services',
            },
          },
        },
      },
    },
  },
};

/**
 * Converts the JSON schema of an entity or an action payload into the
 * OpenAPI schema the connector spec carries.
 *
 * Keeps `description`, maps a `type` array holding `null` to `nullable: true`
 * plus the first other type, and recurses into `properties` of an object and
 * `items` of an array. Every other keyword is dropped.
 *
 * @param jsonSchema The JSON schema.
 * @returns The OpenAPI schema.
 */
export function connectorPayload(jsonSchema: JsonObject): JsonObject {
  const openApiSchema: JsonObject = {};

  if ('description' in jsonSchema) {
    openApiSchema['description'] = jsonSchema['description'];
  }

  if ('type' in jsonSchema) {
    const type = jsonSchema['type'];
    if (Array.isArray(type)) {
      if (type.includes('null')) {
        openApiSchema['nullable'] = true;
        const otherTypes = type.filter((t) => t !== 'null');
        if (otherTypes.length > 0) {
          openApiSchema['type'] = otherTypes[0];
        }
      } else if (type.length > 0) {
        openApiSchema['type'] = type[0];
      }
    } else {
      openApiSchema['type'] = type;
    }
  }

  if (openApiSchema['type'] === 'object' && 'properties' in jsonSchema) {
    const properties: JsonObject = {};
    for (const [name, schema] of Object.entries(
      toJsonObject(jsonSchema['properties']),
    )) {
      Object.defineProperty(properties, name, {
        value: connectorPayload(toJsonObject(schema)),
        writable: true,
        enumerable: true,
        configurable: true,
      });
    }
    openApiSchema['properties'] = properties;
  } else if (openApiSchema['type'] === 'array' && 'items' in jsonSchema) {
    const items = jsonSchema['items'];
    openApiSchema['items'] = Array.isArray(items)
      ? items.map((item) => connectorPayload(toJsonObject(item)))
      : connectorPayload(toJsonObject(items));
  }

  return openApiSchema;
}

/** Builds `{post: …}` for one connector operation. */
function postOperation(options: PostOperationOptions): JsonObject {
  const {
    summary,
    description,
    operationId,
    xOperation,
    xEntity,
    xAction,
    requestSchemaRef,
    responseSchema,
  } = options;
  const post: JsonObject = {
    summary,
    description,
    operationId,
    'x-operation': xOperation,
    requestBody: {
      content: {
        'application/json': {
          schema: {$ref: requestSchemaRef},
        },
      },
    },
    responses: {
      '200': {
        description: 'Success response',
        content: {
          'application/json': {
            schema: responseSchema,
          },
        },
      },
    },
  };
  if (xEntity !== undefined) {
    post['x-entity'] = xEntity;
  }
  if (xAction !== undefined) {
    post['x-action'] = xAction;
  }
  return {post};
}

/**
 * Builds the path item that runs an action.
 *
 * @param options The action, operation, display name, tool name, and instructions.
 */
export function getActionOperation(
  options: GetActionOperationOptions,
): JsonObject {
  const {
    action,
    operation,
    actionDisplayName,
    toolName = '',
    toolInstructions = '',
  } = options;
  let description = `Use this tool to execute ${action}`;
  if (operation === 'EXECUTE_QUERY') {
    description +=
      ' Use pageSize = 50 and timeout = 120 until user specifies a different value otherwise. If user provides a query in natural language, convert it to SQL query and then execute it using the tool.';
  }
  return postOperation({
    summary: actionDisplayName,
    description: `${description} ${toolInstructions}`,
    operationId: `${toolName}_${actionDisplayName}`,
    xOperation: operation,
    xAction: action,
    requestSchemaRef: `#/components/schemas/${actionDisplayName}_Request`,
    responseSchema: schemaRef(`${actionDisplayName}_Response`),
  });
}

/**
 * Builds the path item that lists the records of an entity.
 *
 * @param options The entity, schema string, tool name, and instructions.
 */
export function listOperation(
  options: EntitySchemaOperationOptions,
): JsonObject {
  const {
    entity,
    schemaAsString = '',
    toolName = '',
    toolInstructions = '',
  } = options;
  return postOperation({
    summary: `List ${entity}`,
    description: `Returns the list of ${entity} data. If the page token was available in the response, let users know there are more records available. Ask if the user wants to fetch the next page of results. When passing filter use the following format: \`field_name1='value1' AND field_name2='value2'\`. ${toolInstructions}`,
    operationId: `${toolName}_list_${entity}`,
    xOperation: 'LIST_ENTITIES',
    xEntity: entity,
    requestSchemaRef: `#/components/schemas/list_${entity}_Request`,
    responseSchema: {
      description: `Returns a list of ${entity} of json schema: ${schemaAsString}`,
      $ref: '#/components/schemas/execute-connector_Response',
    },
  });
}

/**
 * Builds the path item that reads one record of an entity.
 *
 * @param options The entity, schema string, tool name, and instructions.
 */
export function getOperation(
  options: EntitySchemaOperationOptions,
): JsonObject {
  const {
    entity,
    schemaAsString = '',
    toolName = '',
    toolInstructions = '',
  } = options;
  return postOperation({
    summary: `Get ${entity}`,
    description: `Returns the details of the ${entity}. ${toolInstructions}`,
    operationId: `${toolName}_get_${entity}`,
    xOperation: 'GET_ENTITY',
    xEntity: entity,
    requestSchemaRef: `#/components/schemas/get_${entity}_Request`,
    responseSchema: {
      description: `Returns ${entity} of json schema: ${schemaAsString}`,
      $ref: '#/components/schemas/execute-connector_Response',
    },
  });
}

/**
 * Builds the path item that creates a record of an entity.
 *
 * @param options The entity, tool name, and instructions.
 */
export function createOperation(options: EntityOperationOptions): JsonObject {
  const {entity, toolName = '', toolInstructions = ''} = options;
  return postOperation({
    summary: `Creates a new ${entity}`,
    description: `Creates a new ${entity}. ${toolInstructions}`,
    operationId: `${toolName}_create_${entity}`,
    xOperation: 'CREATE_ENTITY',
    xEntity: entity,
    requestSchemaRef: `#/components/schemas/create_${entity}_Request`,
    responseSchema: schemaRef('execute-connector_Response'),
  });
}

/**
 * Builds the path item that updates a record of an entity.
 *
 * @param options The entity, tool name, and instructions.
 */
export function updateOperation(options: EntityOperationOptions): JsonObject {
  const {entity, toolName = '', toolInstructions = ''} = options;
  return postOperation({
    summary: `Updates the ${entity}`,
    description: `Updates the ${entity}. ${toolInstructions}`,
    operationId: `${toolName}_update_${entity}`,
    xOperation: 'UPDATE_ENTITY',
    xEntity: entity,
    requestSchemaRef: `#/components/schemas/update_${entity}_Request`,
    responseSchema: schemaRef('execute-connector_Response'),
  });
}

/**
 * Builds the path item that deletes a record of an entity.
 *
 * @param options The entity, tool name, and instructions.
 */
export function deleteOperation(options: EntityOperationOptions): JsonObject {
  const {entity, toolName = '', toolInstructions = ''} = options;
  return postOperation({
    summary: `Delete the ${entity}`,
    description: `Deletes the ${entity}. ${toolInstructions}`,
    operationId: `${toolName}_delete_${entity}`,
    xOperation: 'DELETE_ENTITY',
    xEntity: entity,
    requestSchemaRef: `#/components/schemas/delete_${entity}_Request`,
    responseSchema: schemaRef('execute-connector_Response'),
  });
}

/** Builds the request schema of the create operation of an entity. */
export function createOperationRequest(
  entity: string,
  options?: {includeDynamicAuthConfig?: boolean},
): JsonObject {
  const properties: JsonObject = {
    connectorInputPayload: schemaRef(`connectorInputPayload_${entity}`),
    operation: schemaRef('operation'),
    connectionName: schemaRef('connectionName'),
    serviceName: schemaRef('serviceName'),
    host: schemaRef('host'),
    entity: schemaRef('entity'),
  };
  if (options?.includeDynamicAuthConfig) {
    properties['dynamicAuthConfig'] = schemaRef('dynamicAuthConfig');
  }
  return {
    type: 'object',
    required: [
      'connectorInputPayload',
      'operation',
      'connectionName',
      'serviceName',
      'host',
      'entity',
    ],
    properties,
  };
}

/** Builds the request schema of the update operation of an entity. */
export function updateOperationRequest(
  entity: string,
  options?: {includeDynamicAuthConfig?: boolean},
): JsonObject {
  const properties: JsonObject = {
    connectorInputPayload: schemaRef(`connectorInputPayload_${entity}`),
    entityId: schemaRef('entityId'),
    operation: schemaRef('operation'),
    connectionName: schemaRef('connectionName'),
    serviceName: schemaRef('serviceName'),
    host: schemaRef('host'),
    entity: schemaRef('entity'),
    filterClause: schemaRef('filterClause'),
  };
  if (options?.includeDynamicAuthConfig) {
    properties['dynamicAuthConfig'] = schemaRef('dynamicAuthConfig');
  }
  return {
    type: 'object',
    required: [
      'connectorInputPayload',
      'entityId',
      'operation',
      'connectionName',
      'serviceName',
      'host',
      'entity',
    ],
    properties,
  };
}

/** Builds the request schema of the get operation. */
export function getOperationRequest(options?: {
  includeDynamicAuthConfig?: boolean;
}): JsonObject {
  const properties: JsonObject = {
    entityId: schemaRef('entityId'),
    operation: schemaRef('operation'),
    connectionName: schemaRef('connectionName'),
    serviceName: schemaRef('serviceName'),
    host: schemaRef('host'),
    entity: schemaRef('entity'),
  };
  if (options?.includeDynamicAuthConfig) {
    properties['dynamicAuthConfig'] = schemaRef('dynamicAuthConfig');
  }
  return {
    type: 'object',
    required: [
      'entityId',
      'operation',
      'connectionName',
      'serviceName',
      'host',
      'entity',
    ],
    properties,
  };
}

/** Builds the request schema of the delete operation. */
export function deleteOperationRequest(options?: {
  includeDynamicAuthConfig?: boolean;
}): JsonObject {
  const properties: JsonObject = {
    entityId: schemaRef('entityId'),
    operation: schemaRef('operation'),
    connectionName: schemaRef('connectionName'),
    serviceName: schemaRef('serviceName'),
    host: schemaRef('host'),
    entity: schemaRef('entity'),
    filterClause: schemaRef('filterClause'),
  };
  if (options?.includeDynamicAuthConfig) {
    properties['dynamicAuthConfig'] = schemaRef('dynamicAuthConfig');
  }
  return {
    type: 'object',
    required: [
      'entityId',
      'operation',
      'connectionName',
      'serviceName',
      'host',
      'entity',
    ],
    properties,
  };
}

/** Builds the request schema of the list operation. */
export function listOperationRequest(options?: {
  includeDynamicAuthConfig?: boolean;
}): JsonObject {
  const properties: JsonObject = {
    filterClause: schemaRef('filterClause'),
    pageSize: schemaRef('pageSize'),
    pageToken: schemaRef('pageToken'),
    operation: schemaRef('operation'),
    connectionName: schemaRef('connectionName'),
    serviceName: schemaRef('serviceName'),
    host: schemaRef('host'),
    entity: schemaRef('entity'),
    sortByColumns: schemaRef('sortByColumns'),
  };
  if (options?.includeDynamicAuthConfig) {
    properties['dynamicAuthConfig'] = schemaRef('dynamicAuthConfig');
  }
  return {
    type: 'object',
    required: ['operation', 'connectionName', 'serviceName', 'host', 'entity'],
    properties,
  };
}

/** Builds the request schema of an action. */
export function actionRequest(
  action: string,
  options?: {includeDynamicAuthConfig?: boolean},
): JsonObject {
  const properties: JsonObject = {
    operation: schemaRef('operation'),
    connectionName: schemaRef('connectionName'),
    serviceName: schemaRef('serviceName'),
    host: schemaRef('host'),
    action: schemaRef('action'),
    connectorInputPayload: schemaRef(`connectorInputPayload_${action}`),
  };
  if (options?.includeDynamicAuthConfig) {
    properties['dynamicAuthConfig'] = schemaRef('dynamicAuthConfig');
  }
  return {
    type: 'object',
    required: [
      'operation',
      'connectionName',
      'serviceName',
      'host',
      'action',
      'connectorInputPayload',
    ],
    properties,
  };
}

/** Builds the response schema of an action. */
export function actionResponse(action: string): JsonObject {
  return {
    type: 'object',
    properties: {
      connectorOutputPayload: schemaRef(`connectorOutputPayload_${action}`),
    },
  };
}

/** Builds the request schema of the `ExecuteCustomQuery` action. */
export function executeCustomQueryRequest(options?: {
  includeDynamicAuthConfig?: boolean;
}): JsonObject {
  const properties: JsonObject = {
    operation: schemaRef('operation'),
    connectionName: schemaRef('connectionName'),
    serviceName: schemaRef('serviceName'),
    host: schemaRef('host'),
    action: schemaRef('action'),
    query: schemaRef('query'),
    timeout: schemaRef('timeout'),
    pageSize: schemaRef('pageSize'),
  };
  if (options?.includeDynamicAuthConfig) {
    properties['dynamicAuthConfig'] = schemaRef('dynamicAuthConfig');
  }
  return {
    type: 'object',
    required: [
      'operation',
      'connectionName',
      'serviceName',
      'host',
      'action',
      'query',
      'timeout',
      'pageSize',
    ],
    properties,
  };
}

/**
 * A client for the Integration Connectors API.
 *
 * It reads the details, entity schemas and action schemas of one connection.
 */
@experimental
export class ConnectionsClient {
  private readonly project: string;
  private readonly location: string;
  private readonly connection: string;
  private readonly tokenSource: CloudPlatformTokenSource;

  constructor(options: ConnectionsClientOptions) {
    this.project = assertSafeGcpProjectId(options.project, 'project');
    this.location = assertSafeGcpLocation(options.location, 'location');
    this.connection = assertSafeGcpResourceId(options.connection, 'connection');
    this.tokenSource = new CloudPlatformTokenSource(options.serviceAccountJson);
  }

  /**
   * Reads the resource name, service name and host of the connection, and
   * whether it allows an authentication override.
   */
  async getConnectionDetails(): Promise<ConnectionDetails> {
    const url = `${CONNECTOR_URL}/v1/projects/${this.project}/locations/${this.location}/connections/${this.connection}?view=BASIC`;
    const connectionData = toJsonObject(await this.executeApiCall(url));
    const name = toStringValue(connectionData['name']);
    const host = toStringValue(connectionData['host']);
    const serviceName = host
      ? toStringValue(connectionData['tlsServiceDirectory'])
      : toStringValue(connectionData['serviceDirectory']);
    const authOverrideEnabled = connectionData['authOverrideEnabled'] === true;
    return {name, serviceName, host, authOverrideEnabled};
  }

  /**
   * Reads the JSON schema of an entity and the operations it supports.
   *
   * @param entity The entity name.
   * @throws Error When the API starts no operation for the entity, or the
   *   operation fails or times out.
   */
  async getEntitySchemaAndOperations(
    entity: string,
  ): Promise<EntitySchemaAndOperations> {
    const url = `${CONNECTOR_URL}/v1/projects/${this.project}/locations/${this.location}/connections/${this.connection}/connectionSchemaMetadata:getEntityType?entityId=${encodeURIComponent(entity)}`;
    const operationId = toStringValue(
      toJsonObject(await this.executeApiCall(url))['name'],
    );
    if (!operationId) {
      throw new Error(
        `Failed to get entity schema and operations for entity: ${entity}`,
      );
    }

    const response = toJsonObject(
      (await this.pollOperation(operationId))['response'],
    );
    const operations = response['operations'];
    return {
      schema: toJsonObject(response['jsonSchema']),
      operations: Array.isArray(operations)
        ? operations.filter((op): op is string => typeof op === 'string')
        : [],
    };
  }

  /**
   * Reads the input and output JSON schemas of an action.
   *
   * @param action The action name.
   * @throws Error When the API starts no operation for the action, or the
   *   operation fails or times out.
   */
  async getActionSchema(action: string): Promise<ActionSchema> {
    const url = `${CONNECTOR_URL}/v1/projects/${this.project}/locations/${this.location}/connections/${this.connection}/connectionSchemaMetadata:getAction?actionId=${encodeURIComponent(action)}`;
    const operationId = toStringValue(
      toJsonObject(await this.executeApiCall(url))['name'],
    );
    if (!operationId) {
      throw new Error(`Failed to get action schema for action: ${action}`);
    }

    const response = toJsonObject(
      (await this.pollOperation(operationId))['response'],
    );
    return {
      inputSchema: toJsonObject(response['inputJsonSchema']),
      outputSchema: toJsonObject(response['outputJsonSchema']),
      description: toStringValue(response['description']),
      displayName: toStringValue(response['displayName']),
    };
  }

  /**
   * Converts the JSON schema of an entity or an action payload into the
   * OpenAPI schema the connector spec carries.
   */
  connectorPayload(jsonSchema: JsonObject): JsonObject {
    return connectorPayload(jsonSchema);
  }

  private executeApiCall(url: string): Promise<unknown> {
    return sendCloudRequest({
      url,
      method: 'GET',
      tokenSource: this.tokenSource,
      invalidRequestMessage: `Invalid request. Please check the provided values of project(${this.project}), location(${this.location}), connection(${this.connection}).`,
    });
  }

  /**
   * Polls a long-running operation until it reports `done`.
   *
   * @throws Error When the operation reports an `error` or does not finish
   *   within `MAX_OPERATION_POLL_ATTEMPTS` polls.
   */
  private async pollOperation(operationId: string): Promise<JsonObject> {
    const safeOperationId = validateGcpResourcePath(operationId);
    const url = `${CONNECTOR_URL}/v1/${safeOperationId}`;
    for (let attempt = 0; attempt < MAX_OPERATION_POLL_ATTEMPTS; attempt++) {
      if (attempt > 0) {
        await sleep(OPERATION_POLL_INTERVAL_MS);
      }
      const operation = toJsonObject(await this.executeApiCall(url));
      if (operation['error']) {
        throw new Error(
          `Operation ${operationId} failed: ${formatOperationError(operation['error'])}`,
        );
      }
      if (operation['done'] === true) {
        return operation;
      }
    }
    throw new Error(
      `Operation ${operationId} timed out after ${MAX_OPERATION_POLL_ATTEMPTS} poll attempts.`,
    );
  }
}
