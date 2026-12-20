/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  type Context,
  type GoogleCredentials,
  GoogleTool,
  isZodObject,
  type RequireConfirmation,
  type RunAsyncToolRequest,
  type SchemaLike,
  type ToolExecuteArgument,
  type ToolInputParameters,
} from '@google/adk';
import type {Schema} from '@google/genai';
import {z as z3} from 'zod/v3';
import {z as z4} from 'zod/v4';

import type {BigQueryCredentialsConfig} from './bigquery_credentials.js';
import {
  BigQueryToolConfig,
  type BigQueryToolConfigOptions,
  isBigQueryToolConfig,
} from './config.js';
import {toBigQueryToolErrorOrThrowCancellation} from './tool_error.js';

/**
 * Function wrapped by a {@link BigQueryTool}. It receives the validated model
 * arguments plus the resolved `credentials`, `settings`, `config`, and the tool
 * context.
 *
 * @deprecated Use `GoogleToolExecuteFunction` from `@google/adk` instead.
 */
export type BigQueryToolExecuteFunction<
  TParameters extends ToolInputParameters = ToolInputParameters,
> = (
  input: (ToolExecuteArgument<TParameters> extends Record<string, unknown>
    ? Omit<
        ToolExecuteArgument<TParameters>,
        'credentials' | 'config' | 'settings'
      >
    : Record<string, unknown>) & {
    credentials?: GoogleCredentials;
    settings?: BigQueryToolConfig;
    config?: BigQueryToolConfig;
  },
  toolContext?: Context,
) => unknown;

/**
 * Configuration options for {@link BigQueryTool}.
 *
 * @deprecated Use `GoogleToolOptions` from `@google/adk` instead.
 */
export interface BigQueryToolOptions<
  TParameters extends ToolInputParameters = ToolInputParameters,
> {
  /**
   * Tool name exposed to the model. Defaults to `execute.name`.
   */
  name?: string;

  /**
   * Tool description exposed to the model.
   */
  description: string;

  /**
   * Zod object schema or `@google/genai` `Schema` describing the model-facing
   * parameters. Any `credentials`, `config`, or `settings` entries are stripped
   * from the model declaration and overwritten at runtime.
   */
  parameters?: TParameters;

  /**
   * Optional schema describing the tool's return value.
   */
  response?: SchemaLike;

  /**
   * Function implementing the tool's logic.
   */
  execute: BigQueryToolExecuteFunction<TParameters>;

  /**
   * BigQuery credentials configuration. When omitted, `execute` receives
   * `credentials: undefined` and the BigQuery client falls back to Application
   * Default Credentials.
   */
  credentialsConfig?: BigQueryCredentialsConfig;

  /**
   * BigQuery tool settings (such as write mode and `maxQueryResultRows`).
   * Takes precedence over {@link toolConfig}.
   */
  toolSettings?: BigQueryToolConfig | BigQueryToolConfigOptions;

  /**
   * BigQuery tool configuration (such as write mode).
   *
   * @deprecated Use {@link toolSettings} instead.
   */
  toolConfig?: BigQueryToolConfig | BigQueryToolConfigOptions;

  /**
   * Whether the tool is a long-running operation.
   */
  isLongRunning?: boolean;

  /**
   * Optional JSON-serializable key-value metadata associated with the tool.
   */
  customMetadata?: Record<string, unknown>;

  /**
   * Whether the tool requires user confirmation before it runs. Evaluated
   * before credentials are resolved.
   */
  requireConfirmation?: RequireConfirmation<TParameters>;
}

const BIGQUERY_TOOL_SIGNATURE_SYMBOL = Symbol.for('google.adk.bigQueryTool');

/**
 * Type guard to check if an object is an instance of {@link BigQueryTool}.
 *
 * @deprecated Use `isGoogleTool` from `@google/adk` instead.
 */
export function isBigQueryTool(obj: unknown): obj is BigQueryTool {
  return (
    typeof obj === 'object' &&
    obj !== null &&
    BIGQUERY_TOOL_SIGNATURE_SYMBOL in obj &&
    obj[BIGQUERY_TOOL_SIGNATURE_SYMBOL] === true
  );
}

type AnyZodObject = z3.ZodObject<z3.ZodRawShape> | z4.ZodObject<z4.ZodRawShape>;

interface OmitConfigResult<TParameters extends ToolInputParameters> {
  parameters: TParameters;
  refinedConfigParameters?: AnyZodObject;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isZodV4Object(
  schema: AnyZodObject,
): schema is z4.ZodObject<z4.ZodRawShape> {
  return '_zod' in schema;
}

function omitConfigFromGenaiSchema(parameters: Schema): Schema {
  if (
    !parameters.properties ||
    !Object.hasOwn(parameters.properties, 'config')
  ) {
    return parameters;
  }
  const cloned = structuredClone(parameters);
  if (cloned.properties) {
    delete cloned.properties['config'];
  }
  if (Array.isArray(cloned.required)) {
    const filteredRequired = cloned.required.filter((key) => key !== 'config');
    if (filteredRequired.length > 0) {
      cloned.required = filteredRequired;
    } else {
      delete cloned.required;
    }
  }
  return cloned;
}

function omitConfigParameter<TParameters extends ToolInputParameters>(
  parameters: TParameters,
): OmitConfigResult<TParameters> {
  if (parameters === undefined) {
    return {parameters};
  }
  if (isZodObject(parameters)) {
    if (!Object.hasOwn(parameters.shape, 'config')) {
      return {parameters};
    }
    try {
      if (isZodV4Object(parameters)) {
        return {
          parameters: parameters.omit({config: true}) as TParameters,
        };
      }
      return {
        parameters: parameters.omit({config: true}) as TParameters,
      };
    } catch {
      // Refined Zod v4 object schemas reject `.omit()`; build an unrefined
      // object schema without `config` for declaration/base validation while
      // retaining the original schema for full runtime parse().
      const remainingShape: Record<string, unknown> = {};
      for (const [key, fieldSchema] of Object.entries(parameters.shape)) {
        if (key === 'config') {
          continue;
        }
        Object.defineProperty(remainingShape, key, {
          value: fieldSchema,
          writable: true,
          enumerable: true,
          configurable: true,
        });
      }
      if (isZodV4Object(parameters)) {
        const catchall = parameters._zod.def.catchall;
        const baseObject =
          catchall !== undefined
            ? z4.object(remainingShape as z4.ZodRawShape).catchall(catchall)
            : z4.object(remainingShape as z4.ZodRawShape);
        return {
          parameters: baseObject as TParameters,
          refinedConfigParameters: parameters,
        };
      }
      return {
        parameters: z3.object(remainingShape as z3.ZodRawShape) as TParameters,
        refinedConfigParameters: parameters,
      };
    }
  }
  return {
    parameters: omitConfigFromGenaiSchema(parameters) as TParameters,
  };
}

/**
 * Function tool for BigQuery that extends `GoogleTool` to resolve OAuth2
 * credentials, inject tool settings, and report failures as
 * `{status: 'ERROR', error_details}`.
 *
 * @deprecated Use `GoogleTool` from `@google/adk` instead.
 */
export class BigQueryTool<
  TParameters extends ToolInputParameters = ToolInputParameters,
> extends GoogleTool<TParameters, BigQueryToolConfig> {
  readonly [BIGQUERY_TOOL_SIGNATURE_SYMBOL] = true;

  /**
   * The configuration for BigQuery tools. Defaults to `new BigQueryToolConfig()`
   * when omitted.
   */
  readonly toolConfig: BigQueryToolConfig;

  /**
   * Parameter names omitted from the model's function declaration and ignored
   * if supplied by the model.
   */
  override readonly ignoreParams: readonly string[] = Object.freeze([
    'credentials',
    'config',
    'settings',
  ]);

  private readonly refinedConfigParameters?: AnyZodObject;

  constructor(options: BigQueryToolOptions<TParameters>) {
    const name = options.name ?? options.execute.name;
    if (!name) {
      throw new Error(
        'Tool name cannot be empty. Either name the `execute` function or provide a `name`.',
      );
    }

    const rawSettings = options.toolSettings ?? options.toolConfig;
    const toolConfig = rawSettings
      ? isBigQueryToolConfig(rawSettings)
        ? rawSettings
        : new BigQueryToolConfig(rawSettings)
      : new BigQueryToolConfig();

    const {parameters: omittedParameters, refinedConfigParameters} =
      omitConfigParameter(options.parameters as TParameters);

    const execute = options.execute;

    super({
      name,
      description: options.description,
      parameters: omittedParameters,
      response: options.response,
      credentialsConfig: options.credentialsConfig,
      toolSettings: toolConfig,
      customMetadata: options.customMetadata,
      isLongRunning: options.isLongRunning,
      requireConfirmation: options.requireConfirmation,
      execute: async (input, toolContext) => {
        const baseInput = isPlainRecord(input) ? input : {};
        if (refinedConfigParameters !== undefined) {
          const parseInput: Record<string, unknown> = {
            ...baseInput,
            config: toolConfig,
          };
          const shape = refinedConfigParameters.shape;
          if (!Object.hasOwn(shape, 'credentials')) {
            delete parseInput['credentials'];
          }
          if (!Object.hasOwn(shape, 'settings')) {
            delete parseInput['settings'];
          }
          const parsed = refinedConfigParameters.parse(parseInput);
          const parsedRecord = isPlainRecord(parsed) ? parsed : {};
          const argsToCall = {
            ...parsedRecord,
            credentials: input.credentials,
            settings: input.settings,
            config: toolConfig,
          } as Parameters<typeof execute>[0];
          return await execute(argsToCall, toolContext);
        }

        const argsToCall = {
          ...baseInput,
          credentials: input.credentials,
          settings: input.settings,
          config: toolConfig,
        } as Parameters<typeof execute>[0];
        return await execute(argsToCall, toolContext);
      },
    });

    this.toolConfig = toolConfig;
    this.refinedConfigParameters = refinedConfigParameters;
  }

  /**
   * Passes raw model arguments when re-validating a refined `config` schema so
   * field transforms run once, and formats non-cancellation errors as
   * `{status: 'ERROR', error_details}` while propagating cancellations.
   */
  protected override async invokeExecute(
    input: ToolExecuteArgument<TParameters>,
    req: RunAsyncToolRequest,
  ): Promise<unknown> {
    const effectiveInput = this.refinedConfigParameters
      ? (req.args as ToolExecuteArgument<TParameters>)
      : input;
    try {
      return await super.invokeExecute(effectiveInput, req);
    } catch (error: unknown) {
      return toBigQueryToolErrorOrThrowCancellation(
        error,
        req.toolContext?.abortSignal,
      );
    }
  }
}
