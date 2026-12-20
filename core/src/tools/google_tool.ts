/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {FunctionDeclaration, Schema} from '@google/genai';
import {z as z3} from 'zod/v3';
import {z as z4} from 'zod/v4';

import {Context} from '../agents/context.js';
import {isPlainObject} from '../utils/content_utils.js';
import {formatError, isInvocationCancellation} from '../utils/error_utils.js';
import {SchemaLike} from '../utils/schema.js';
import {isZodObject, isZodV4Schema} from '../utils/simple_zod_to_json.js';

import {RunAsyncToolRequest} from './base_tool.js';
import {
  FunctionTool,
  RequireConfirmation,
  ToolExecuteArgument,
  ToolInputParameters,
} from './function_tool.js';
import {
  BaseGoogleCredentialsConfig,
  GoogleCredentials,
  GoogleCredentialsManager,
} from './google_credentials.js';

const GOOGLE_TOOL_SIGNATURE_SYMBOL = Symbol.for('google.adk.googleTool');

/**
 * Input passed to a {@link GoogleTool}'s `execute` callback, combining the
 * validated model arguments with resolved `credentials` and `settings`.
 */
export type GoogleToolExecuteInput<
  TParameters extends ToolInputParameters = undefined,
  TSettings = unknown,
> = (ToolExecuteArgument<TParameters> extends Record<string, unknown>
  ? Omit<ToolExecuteArgument<TParameters>, 'credentials' | 'settings'>
  : Record<string, unknown>) & {
  credentials?: GoogleCredentials;
  settings?: TSettings;
};

/**
 * Function wrapped by a {@link GoogleTool}. Receives validated model arguments
 * alongside resolved `credentials`, `settings`, and the tool context.
 */
export type GoogleToolExecuteFunction<
  TParameters extends ToolInputParameters = undefined,
  TSettings = unknown,
> = (
  input: GoogleToolExecuteInput<TParameters, TSettings>,
  toolContext?: Context,
) => Promise<unknown> | unknown;

/**
 * Configuration options for {@link GoogleTool}.
 */
export interface GoogleToolOptions<
  TParameters extends ToolInputParameters = ToolInputParameters,
  TSettings = unknown,
> {
  /** Tool name exposed to the model. Defaults to `execute.name`. */
  name?: string;

  /** Tool description exposed to the model. */
  description: string;

  /**
   * Zod object schema or `@google/genai` `Schema` describing model-facing
   * parameters. Any `credentials` or `settings` entries are stripped from the
   * model declaration and overwritten at runtime.
   */
  parameters?: TParameters;

  /** Optional schema describing the tool's return value. */
  response?: SchemaLike;

  /** Function implementing the tool's logic. */
  execute: GoogleToolExecuteFunction<TParameters, TSettings>;

  /**
   * Optional Google credentials configuration. When omitted, `execute`
   * receives `credentials: undefined`.
   */
  credentialsConfig?: BaseGoogleCredentialsConfig;

  /** Tool-specific settings injected as `settings` into `execute`. */
  toolSettings?: TSettings;

  /** Whether the tool is a long-running operation. */
  isLongRunning?: boolean;

  /** Optional JSON-serializable key-value metadata associated with the tool. */
  customMetadata?: Record<string, unknown>;

  /**
   * Whether the tool requires user confirmation before running. Evaluated
   * before credentials are resolved.
   */
  requireConfirmation?: RequireConfirmation<TParameters>;
}

/**
 * Request handed to {@link GoogleTool.runAsyncWithCredential}.
 */
export interface RunAsyncWithCredentialRequest<TSettings = unknown> {
  credentials?: GoogleCredentials;
  toolSettings?: TSettings;
  args: Record<string, unknown>;
  toolContext: Context;
}

/**
 * Type guard checking whether an object is an instance of {@link GoogleTool}.
 */
export function isGoogleTool(obj: unknown): obj is GoogleTool {
  return (
    typeof obj === 'object' &&
    obj !== null &&
    GOOGLE_TOOL_SIGNATURE_SYMBOL in obj &&
    obj[GOOGLE_TOOL_SIGNATURE_SYMBOL] === true
  );
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function createAbortError(signal: AbortSignal): Error {
  if (signal.reason instanceof Error) {
    return signal.reason;
  }
  const message =
    typeof signal.reason === 'string' && signal.reason.length > 0
      ? signal.reason
      : 'Tool execution was aborted.';
  const error = new Error(message, {cause: signal.reason});
  error.name = 'AbortError';
  return error;
}

function stripIgnoredArgs(
  args: Record<string, unknown>,
  ignoreParams: readonly string[],
): Record<string, unknown> {
  if (!isPlainRecord(args)) {
    return {};
  }
  const ignored = new Set(ignoreParams);
  const sanitized: Record<string, unknown> = {};
  for (const key of Object.keys(args)) {
    if (ignored.has(key)) {
      continue;
    }
    Object.defineProperty(sanitized, key, {
      value: args[key],
      writable: true,
      enumerable: true,
      configurable: true,
    });
  }
  return sanitized;
}

function omitIgnoredParametersFromSchema(
  parameters: Schema,
  ignoreParams: readonly string[],
): Schema {
  if (!parameters.properties) {
    return parameters;
  }
  const ignored = new Set(ignoreParams);
  let hasIgnored = false;
  for (const key of ignored) {
    if (Object.hasOwn(parameters.properties, key)) {
      hasIgnored = true;
      break;
    }
  }
  if (!hasIgnored) {
    return parameters;
  }

  const restProperties: Record<string, Schema> = {};
  for (const key of Object.keys(parameters.properties)) {
    if (ignored.has(key)) {
      continue;
    }
    Object.defineProperty(restProperties, key, {
      value: parameters.properties[key],
      writable: true,
      enumerable: true,
      configurable: true,
    });
  }

  const nextParameters: Schema = {
    ...parameters,
    properties: restProperties,
  };
  if (Array.isArray(parameters.required)) {
    const filteredRequired = parameters.required.filter(
      (key) => !ignored.has(key),
    );
    if (filteredRequired.length > 0) {
      nextParameters.required = filteredRequired;
    } else {
      delete nextParameters.required;
    }
  }
  return nextParameters;
}

interface OmitIgnoredParametersResult {
  parameters: ToolInputParameters;
  usedFallback: boolean;
}

function omitIgnoredParametersFromZod(
  parameters: z3.ZodObject<z3.ZodRawShape> | z4.ZodObject<z4.ZodRawShape>,
  ignoreParams: readonly string[],
): {
  parameters: z3.ZodObject<z3.ZodRawShape> | z4.ZodObject<z4.ZodRawShape>;
  usedFallback: boolean;
} {
  const shape = parameters.shape;
  const presentIgnored = ignoreParams.filter((key) =>
    Object.hasOwn(shape, key),
  );
  if (presentIgnored.length === 0) {
    return {parameters, usedFallback: false};
  }

  const mask: Record<string, true> = {};
  for (const key of presentIgnored) {
    Object.defineProperty(mask, key, {
      value: true,
      writable: true,
      enumerable: true,
      configurable: true,
    });
  }

  try {
    if (isZodV4Schema(parameters)) {
      return {
        parameters: parameters.omit(
          mask as Parameters<z4.ZodObject<z4.ZodRawShape>['omit']>[0],
        ),
        usedFallback: false,
      };
    }
    return {
      parameters: parameters.omit(
        mask as Parameters<z3.ZodObject<z3.ZodRawShape>['omit']>[0],
      ),
      usedFallback: false,
    };
  } catch {
    // Refined Zod v4 object schemas reject `.omit()`; build a plain object
    // schema for model declarations while keeping `fullParameters` for parse().
    const ignored = new Set(presentIgnored);
    const nextShape: Record<string, unknown> = {};
    for (const [key, fieldSchema] of Object.entries(shape)) {
      if (ignored.has(key)) {
        continue;
      }
      Object.defineProperty(nextShape, key, {
        value: fieldSchema,
        writable: true,
        enumerable: true,
        configurable: true,
      });
    }
    return {
      parameters: isZodV4Schema(parameters)
        ? z4.object(nextShape as z4.ZodRawShape)
        : z3.object(nextShape as z3.ZodRawShape),
      usedFallback: true,
    };
  }
}

function omitIgnoredParameters<TParameters extends ToolInputParameters>(
  parameters: TParameters,
  ignoreParams: readonly string[],
): OmitIgnoredParametersResult {
  if (parameters === undefined) {
    return {parameters: undefined, usedFallback: false};
  }
  if (isZodObject(parameters)) {
    return omitIgnoredParametersFromZod(parameters, ignoreParams);
  }
  return {
    parameters: omitIgnoredParametersFromSchema(parameters, ignoreParams),
    usedFallback: false,
  };
}

/**
 * Base {@link FunctionTool} for Google API tools that resolves OAuth2
 * credentials via {@link GoogleCredentialsManager}, injects tool settings, and
 * formats operational failures as `{status: 'ERROR', error_details}`.
 */
export class GoogleTool<
  TParameters extends ToolInputParameters = ToolInputParameters,
  TSettings = unknown,
> extends FunctionTool<TParameters> {
  readonly [GOOGLE_TOOL_SIGNATURE_SYMBOL] = true;

  /**
   * Credential manager used to resolve Google credentials, or `undefined` when
   * no credential configuration was supplied.
   */
  readonly credentialsManager?: GoogleCredentialsManager;

  /**
   * Tool-specific settings injected as `settings`.
   */
  readonly toolSettings?: TSettings;

  /**
   * Parameter names omitted from the model-facing declaration and ignored if
   * supplied by the model.
   */
  readonly ignoreParams: readonly string[] = Object.freeze([
    'credentials',
    'settings',
  ]);

  private readonly googleExecute: GoogleToolExecuteFunction<
    TParameters,
    TSettings
  >;
  private readonly fullParameters?: TParameters;
  private readonly usedFallbackParameters: boolean;

  constructor(options: GoogleToolOptions<TParameters, TSettings>) {
    const name = options.name ?? options.execute.name;
    if (!name) {
      throw new Error(
        'Tool name cannot be empty. Either name the `execute` function or provide a `name`.',
      );
    }
    const ignoreParams = ['credentials', 'settings'] as const;
    const {parameters: modelParameters, usedFallback} = omitIgnoredParameters(
      options.parameters,
      ignoreParams,
    );

    super({
      name,
      description: options.description,
      parameters: modelParameters as TParameters,
      response: options.response,
      isLongRunning: options.isLongRunning,
      customMetadata: options.customMetadata,
      requireConfirmation: options.requireConfirmation,
      execute: () => undefined,
    });

    this.fullParameters = options.parameters;
    this.usedFallbackParameters = usedFallback;
    this.googleExecute = options.execute;
    this.credentialsManager = options.credentialsConfig
      ? new GoogleCredentialsManager(options.credentialsConfig)
      : undefined;
    this.toolSettings = options.toolSettings;
  }

  /**
   * Builds the `FunctionDeclaration` with `credentials` and `settings` omitted.
   */
  override _getDeclaration(): FunctionDeclaration {
    const declaration = structuredClone(super._getDeclaration());
    if (declaration.parameters?.properties) {
      for (const ignored of this.ignoreParams) {
        if (Object.hasOwn(declaration.parameters.properties, ignored)) {
          delete declaration.parameters.properties[ignored];
        }
      }
    }
    if (Array.isArray(declaration.parameters?.required)) {
      declaration.parameters.required = declaration.parameters.required.filter(
        (param) => !this.ignoreParams.includes(param),
      );
    }
    return declaration;
  }

  /**
   * Checks whether confirmation is required, ignoring model-supplied
   * `credentials` or `settings` keys.
   */
  override async checkRequireConfirmation(
    args: Record<string, unknown>,
    toolContext?: Context,
  ): Promise<boolean> {
    return super.checkRequireConfirmation(
      stripIgnoredArgs(args, this.ignoreParams),
      toolContext,
    );
  }

  /**
   * Runs the tool through {@link FunctionTool.runAsync} so validation and
   * `requireConfirmation` execute before credential resolution, rethrowing
   * cancellations and mapping operational errors to
   * `{status: 'ERROR', error_details}`.
   */
  override async runAsync(req: RunAsyncToolRequest): Promise<unknown> {
    const signal = req.toolContext?.abortSignal;
    if (signal?.aborted) {
      throw createAbortError(signal);
    }

    const sanitizedReq: RunAsyncToolRequest = {
      ...req,
      args: stripIgnoredArgs(req.args, this.ignoreParams),
    };

    try {
      return await super.runAsync(sanitizedReq);
    } catch (error: unknown) {
      if (isInvocationCancellation(error, signal)) {
        throw error;
      }
      return {
        status: 'ERROR',
        error_details: formatError(error),
      };
    }
  }

  /**
   * Resolves credentials after argument validation and confirmation, then
   * delegates to {@link runAsyncWithCredential}.
   */
  protected override async invokeExecute(
    input: ToolExecuteArgument<TParameters>,
    req: RunAsyncToolRequest,
  ): Promise<unknown> {
    const signal = req.toolContext?.abortSignal;
    if (signal?.aborted) {
      throw createAbortError(signal);
    }

    let credentials: GoogleCredentials | undefined;
    if (this.credentialsManager) {
      credentials = await this.credentialsManager.getValidCredentials(
        req.toolContext,
      );
      if (signal?.aborted) {
        throw createAbortError(signal);
      }
      if (!credentials) {
        return (
          `User authorization is required to access Google services for ${this.name}. ` +
          'Please complete the authorization flow.'
        );
      }
    }

    // When `.omit()` fell back on a refined Zod schema, pass the raw model args
    // so `runAsyncWithCredential` validates against `fullParameters` once
    // rather than re-parsing fields already transformed by `super.runAsync`.
    const rawOrValidatedArgs = this.usedFallbackParameters ? req.args : input;
    const args = isPlainRecord(rawOrValidatedArgs)
      ? stripIgnoredArgs(rawOrValidatedArgs, this.ignoreParams)
      : {};

    return await this.runAsyncWithCredential({
      credentials,
      toolSettings: this.toolSettings,
      args,
      toolContext: req.toolContext,
    });
  }

  /**
   * Runs the underlying `execute` callback with resolved credentials and
   * settings, validating against the original full schema when declaration
   * omission fell back from a refined Zod schema.
   */
  protected async runAsyncWithCredential(
    request: RunAsyncWithCredentialRequest<TSettings>,
  ): Promise<unknown> {
    const cleanArgs = stripIgnoredArgs(request.args, this.ignoreParams);

    if (this.usedFallbackParameters && isZodObject(this.fullParameters)) {
      const shape = this.fullParameters.shape;
      const parseInput: Record<string, unknown> = {...cleanArgs};
      if (Object.hasOwn(shape, 'credentials')) {
        parseInput['credentials'] = request.credentials;
      }
      if (Object.hasOwn(shape, 'settings')) {
        parseInput['settings'] = request.toolSettings;
      }
      const parsed = this.fullParameters.parse(parseInput);
      const parsedRecord = isPlainRecord(parsed) ? parsed : {};
      const finalInput = {
        ...parsedRecord,
        credentials: request.credentials,
        settings: request.toolSettings,
      } as GoogleToolExecuteInput<TParameters, TSettings>;
      return await this.googleExecute(finalInput, request.toolContext);
    }

    const finalInput = {
      ...cleanArgs,
      credentials: request.credentials,
      settings: request.toolSettings,
    } as GoogleToolExecuteInput<TParameters, TSettings>;
    return await this.googleExecute(finalInput, request.toolContext);
  }

  /** @internal */
  override detectErrorInResponse(response: unknown): string | undefined {
    return isPlainObject(response) &&
      Object.hasOwn(response, 'status') &&
      response['status'] === 'ERROR'
      ? 'TOOL_ERROR'
      : undefined;
  }
}
