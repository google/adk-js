/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {Client} from '@google-cloud/vertexai';
import {Language} from '@google-cloud/vertexai/build/src/genai/types.js';
import {InvocationContext} from '../agents/invocation_context.js';
import {InputValidationError} from '../errors/input_validation_error.js';
import {formatError, formatOperationError} from '../utils/error_utils.js';
import {experimental} from '../utils/experimental.js';
import {guessMimeType} from '../utils/file_utils.js';
import {logger} from '../utils/logger.js';
import {
  assertSafeGcpLocation,
  assertSafeGcpProjectId,
  matchesConfiguredProject,
  parseReasoningEngineResourceName,
  parseSandboxResourceName,
  validateScopedOperationName,
  type ReasoningEngineResourceName,
  type SandboxResourceName,
} from '../utils/resource_name_validation.js';
import {BaseCodeExecutor, ExecuteCodeParams} from './base_code_executor.js';
import {
  CodeExecutionLanguage,
  CodeExecutionResult,
  File,
} from './code_execution_utils.js';

interface LocalChunk {
  data?: string;
  mimeType?: string;
  metadata?: {
    attributes?: Record<string, string>;
  };
}

interface ResolveCachedSandboxParams {
  cacheKey: string;
  agentEngineName: string;
  language: Language;
}

interface GetOrCreateSandboxParams {
  invocationContext: InvocationContext;
  agentEngineName: string;
  language: Language;
}

const DEFAULT_MAX_ATTEMPTS = 180;
const DEFAULT_SANDBOX_TTL = '31536000s';
const DEFAULT_SANDBOX_DISPLAY_NAME = 'default_sandbox';
const DEFAULT_ENGINE_DISPLAY_NAME = 'default_engine';
const MAX_SANDBOX_RESOURCE_NAME_LENGTH = 256;
const MAX_REMEMBERED_SANDBOXES = 1024;

/**
 * Validates that `candidate` is a sandbox resource name belonging to
 * `agentEngineName` and returns a canonically reconstructed resource name.
 */
function resolveScopedSandboxName(
  candidate: unknown,
  agentEngineName: string,
): string | undefined {
  if (
    typeof candidate !== 'string' ||
    candidate.length === 0 ||
    candidate.length > MAX_SANDBOX_RESOURCE_NAME_LENGTH
  ) {
    return undefined;
  }

  let parsedSandbox;
  let parsedEngine;
  try {
    parsedSandbox = parseSandboxResourceName(candidate);
    parsedEngine = parseReasoningEngineResourceName(agentEngineName);
  } catch {
    return undefined;
  }

  if (
    parsedSandbox.location !== parsedEngine.location ||
    parsedSandbox.reasoningEngineId !== parsedEngine.reasoningEngineId
  ) {
    return undefined;
  }

  if (
    !matchesConfiguredProject(parsedSandbox.projectId, parsedEngine.projectId)
  ) {
    return undefined;
  }

  return `${agentEngineName}/sandboxEnvironments/${parsedSandbox.sandboxEnvironmentId}`;
}

function buildSandboxCacheKey(
  invocationContext: InvocationContext,
  language: Language,
): string | undefined {
  const session = invocationContext.session;
  if (
    !session ||
    typeof session.appName !== 'string' ||
    session.appName.length === 0 ||
    typeof session.userId !== 'string' ||
    session.userId.length === 0 ||
    typeof session.id !== 'string' ||
    session.id.length === 0
  ) {
    return undefined;
  }
  return JSON.stringify([
    session.appName,
    session.userId,
    session.id,
    language,
  ]);
}

/**
 * Options for AgentEngineSandboxCodeExecutor.
 */
export interface AgentEngineSandboxCodeExecutorOptions {
  /**
   * If set, load the existing resource name of the code execution sandbox.
   * Format: projects/123/locations/us-central1/reasoningEngines/456/sandboxEnvironments/789
   */
  sandboxResourceName?: string;

  /**
   * The resource name of the agent engine to use to create the code execution sandbox.
   * Format: projects/123/locations/us-central1/reasoningEngines/456
   */
  agentEngineResourceName?: string;

  /**
   * Project ID to use. If not provided, read from GOOGLE_CLOUD_PROJECT env var.
   */
  projectId?: string;

  /**
   * Location to use. If not provided, read from GOOGLE_CLOUD_LOCATION env var or default to 'us-central1'.
   */
  location?: string;

  /**
   * Optional client instance to use. If not provided, a new one will be created.
   * Primarily for testing.
   */
  client?: Client;
}

function mapLanguage(lang: CodeExecutionLanguage): Language {
  switch (lang) {
    case CodeExecutionLanguage.PYTHON:
      return Language.LANGUAGE_PYTHON;
    case CodeExecutionLanguage.JAVASCRIPT:
      return Language.LANGUAGE_JAVASCRIPT;
    default:
      throw new Error(`Unsupported language for Agent Engine Sandbox: ${lang}`);
  }
}

/**
 * A code executor that uses Agent Engine Code Execution Sandbox to execute code.
 *
 * When `sandboxResourceName` is omitted, each `(appName, userId, sessionId, language)`
 * tuple gets its own sandbox cached in a bounded process-local LRU map on this
 * executor instance.
 */
@experimental
export class AgentEngineSandboxCodeExecutor extends BaseCodeExecutor {
  sandboxResourceName?: string;
  agentEngineResourceName?: string;
  private projectId?: string;
  private location?: string;
  private client: Client;
  private agentEngineCreationPromise?: Promise<string>;
  private readonly sandboxesByKey = new Map<string, string>();
  private readonly pendingSandboxResolutions = new Map<
    string,
    Promise<string>
  >();

  constructor(options: AgentEngineSandboxCodeExecutorOptions = {}) {
    super();

    const explicitProjectId =
      options.projectId !== undefined
        ? assertSafeGcpProjectId(options.projectId, 'projectId')
        : undefined;
    const explicitLocation =
      options.location !== undefined
        ? assertSafeGcpLocation(options.location, 'location')
        : undefined;

    this.sandboxResourceName = options.sandboxResourceName;
    this.agentEngineResourceName = options.agentEngineResourceName;

    let parsedSandbox: SandboxResourceName | undefined;
    if (this.sandboxResourceName !== undefined) {
      try {
        parsedSandbox = parseSandboxResourceName(this.sandboxResourceName);
      } catch (err: unknown) {
        throw new InputValidationError(
          `Invalid sandbox resource name: ${formatError(err)}`,
          {cause: err},
        );
      }
      if (
        explicitProjectId !== undefined &&
        !matchesConfiguredProject(parsedSandbox.projectId, explicitProjectId)
      ) {
        throw new InputValidationError(
          `Explicit projectId '${explicitProjectId}' conflicts with sandboxResourceName project '${parsedSandbox.projectId}'.`,
        );
      }
      if (
        explicitLocation !== undefined &&
        parsedSandbox.location !== explicitLocation
      ) {
        throw new InputValidationError(
          `Explicit location '${explicitLocation}' conflicts with sandboxResourceName location '${parsedSandbox.location}'.`,
        );
      }
    }

    let parsedEngine: ReasoningEngineResourceName | undefined;
    if (this.agentEngineResourceName !== undefined) {
      try {
        parsedEngine = parseReasoningEngineResourceName(
          this.agentEngineResourceName,
        );
      } catch (err: unknown) {
        throw new InputValidationError(
          `Invalid agent engine resource name: ${formatError(err)}`,
          {cause: err},
        );
      }
      if (
        explicitProjectId !== undefined &&
        !matchesConfiguredProject(parsedEngine.projectId, explicitProjectId)
      ) {
        throw new InputValidationError(
          `Explicit projectId '${explicitProjectId}' conflicts with agentEngineResourceName project '${parsedEngine.projectId}'.`,
        );
      }
      if (
        explicitLocation !== undefined &&
        parsedEngine.location !== explicitLocation
      ) {
        throw new InputValidationError(
          `Explicit location '${explicitLocation}' conflicts with agentEngineResourceName location '${parsedEngine.location}'.`,
        );
      }
    }

    if (parsedSandbox !== undefined && parsedEngine !== undefined) {
      if (
        !matchesConfiguredProject(
          parsedSandbox.projectId,
          parsedEngine.projectId,
        )
      ) {
        throw new InputValidationError(
          `sandboxResourceName project '${parsedSandbox.projectId}' conflicts with agentEngineResourceName project '${parsedEngine.projectId}'.`,
        );
      }
      if (parsedSandbox.location !== parsedEngine.location) {
        throw new InputValidationError(
          `sandboxResourceName location '${parsedSandbox.location}' conflicts with agentEngineResourceName location '${parsedEngine.location}'.`,
        );
      }
      if (parsedSandbox.reasoningEngineId !== parsedEngine.reasoningEngineId) {
        throw new InputValidationError(
          `sandboxResourceName reasoning engine '${parsedSandbox.reasoningEngineId}' conflicts with agentEngineResourceName reasoning engine '${parsedEngine.reasoningEngineId}'.`,
        );
      }
    }

    this.projectId =
      parsedSandbox?.projectId ??
      parsedEngine?.projectId ??
      explicitProjectId ??
      (process.env.GOOGLE_CLOUD_PROJECT || undefined);
    this.location =
      parsedSandbox?.location ??
      parsedEngine?.location ??
      explicitLocation ??
      (process.env.GOOGLE_CLOUD_LOCATION || 'us-central1');

    if (!options.client && !this.projectId) {
      throw new Error('Project ID is required.');
    }

    if (this.projectId) {
      this.projectId = assertSafeGcpProjectId(this.projectId, 'projectId');
    }
    if (this.location) {
      this.location = assertSafeGcpLocation(this.location, 'location');
    }

    if (options.client) {
      this.client = options.client;
    } else {
      this.client = new Client({
        project: this.projectId,
        location: this.location,
      });
    }
  }

  override async executeCode(
    params: ExecuteCodeParams,
  ): Promise<CodeExecutionResult> {
    const {invocationContext, codeExecutionInput} = params;

    const language = mapLanguage(codeExecutionInput.language);

    const sandboxName = this.sandboxResourceName
      ? this.sandboxResourceName
      : await this.getOrCreateSandbox({
          invocationContext,
          agentEngineName: await this.getOrCreateAgentEngine(),
          language,
        });

    const inputs: LocalChunk[] = [
      {
        mimeType: 'application/json',
        data: Buffer.from(
          JSON.stringify({code: codeExecutionInput.code}),
        ).toString('base64'),
      },
    ];

    if (codeExecutionInput.inputFiles) {
      for (const file of codeExecutionInput.inputFiles) {
        inputs.push({
          mimeType: file.mimeType,
          data: file.content, // Assumed to be already base64 encoded based on CodeExecutionInput definition
          metadata: {
            attributes: {
              file_name: Buffer.from(file.name).toString('base64'),
            },
          },
        });
      }
    }

    logger.debug(`Executing code in sandbox ${sandboxName}...`);
    const response =
      await this.client.agentEnginesInternal.sandboxes.executeCodeInternal({
        name: sandboxName,
        inputs: inputs,
      });

    let stdout = '';
    let stderr = '';
    const outputFiles: File[] = [];

    if (response.outputs) {
      for (const output of response.outputs) {
        const attributes = output.metadata?.attributes || {};
        const encodedFileName = attributes['file_name'];
        const fileName = encodedFileName
          ? Buffer.from(encodedFileName, 'base64').toString('utf-8')
          : undefined;

        if (output.mimeType === 'application/json' && !fileName) {
          if (output.data) {
            const jsonStr = Buffer.from(output.data, 'base64').toString(
              'utf-8',
            );
            try {
              const jsonData = JSON.parse(jsonStr);
              if (jsonData.msg_out !== undefined) {
                stdout = jsonData.msg_out;
              } else {
                stdout = '';
              }
              if (jsonData.msg_err !== undefined) {
                stderr = jsonData.msg_err;
              } else {
                stderr = '';
              }
            } catch (e) {
              logger.warn('Failed to parse JSON output from sandbox', e);
              stdout = jsonStr;
            }
          }
        } else {
          let mimeType = output.mimeType;
          const name = fileName || 'output_file';
          if (!mimeType) {
            mimeType = guessMimeType(name);
          }
          outputFiles.push({
            name: name,
            content: output.data || '',
            mimeType: mimeType,
          });
        }
      }
    }

    return {
      stdout,
      stderr,
      outputFiles,
    };
  }

  private async getOrCreateAgentEngine(): Promise<string> {
    if (this.agentEngineResourceName) {
      return this.agentEngineResourceName;
    }

    if (!this.agentEngineCreationPromise) {
      this.agentEngineCreationPromise = (async () => {
        try {
          logger.warn(
            'No Agent Engine resource name provided. Auto-creating an ephemeral Agent Engine for sandbox code execution.',
          );
          const operation =
            await this.client.agentEnginesInternal.createInternal({
              config: {
                displayName: DEFAULT_ENGINE_DISPLAY_NAME,
              },
            });

          let apiResponse = operation;
          let attempts = 0;
          if (!apiResponse.done) {
            const operationName = validateScopedOperationName({
              rawName: operation.name,
              configuredProjectId: this.projectId,
              configuredLocation: this.location,
            });
            while (!apiResponse.done && attempts < DEFAULT_MAX_ATTEMPTS) {
              await new Promise((resolve) => setTimeout(resolve, 1000));
              apiResponse =
                await this.client.agentEnginesInternal.getAgentOperationInternal(
                  {
                    operationName,
                  },
                );
              attempts++;
            }
          }

          if (!apiResponse.done) {
            throw new Error(
              `Agent Engine creation operation ${operation.name} did not complete in time.`,
            );
          }

          if (apiResponse.error) {
            throw new Error(
              `Agent Engine creation failed: ${formatOperationError(apiResponse.error)}`,
            );
          }

          const engineName = apiResponse.response?.name;
          if (typeof engineName !== 'string') {
            throw new InputValidationError(
              'Agent Engine creation response is missing a valid resource name.',
            );
          }
          const parsedEngine = parseReasoningEngineResourceName(engineName);
          if (this.location && parsedEngine.location !== this.location) {
            throw new InputValidationError(
              `Agent Engine creation response location '${parsedEngine.location}' does not match configured location '${this.location}'.`,
            );
          }
          if (
            this.projectId &&
            !matchesConfiguredProject(parsedEngine.projectId, this.projectId)
          ) {
            throw new InputValidationError(
              `Agent Engine creation response project '${parsedEngine.projectId}' does not match configured project '${this.projectId}'.`,
            );
          }
          this.agentEngineResourceName = engineName;
          logger.debug(`Created Agent Engine: ${this.agentEngineResourceName}`);
          return engineName;
        } catch (err: unknown) {
          this.agentEngineCreationPromise = undefined;
          throw err;
        }
      })();
    }

    return this.agentEngineCreationPromise;
  }

  private rememberSandbox(cacheKey: string, sandboxName: string): void {
    this.sandboxesByKey.delete(cacheKey);
    this.sandboxesByKey.set(cacheKey, sandboxName);
    while (this.sandboxesByKey.size > MAX_REMEMBERED_SANDBOXES) {
      const oldestKey = this.sandboxesByKey.keys().next().value;
      if (oldestKey === undefined) {
        break;
      }
      this.sandboxesByKey.delete(oldestKey);
    }
  }

  private async createSandbox(
    agentEngineName: string,
    language: Language,
  ): Promise<string> {
    const parsedEngine = parseReasoningEngineResourceName(agentEngineName);
    logger.debug(`Creating a new ${language} code execution sandbox...`);
    const operation =
      await this.client.agentEnginesInternal.sandboxes.createInternal({
        name: agentEngineName,
        spec: {
          codeExecutionEnvironment: {
            codeLanguage: language,
          },
        },
        config: {
          displayName: DEFAULT_SANDBOX_DISPLAY_NAME,
          ttl: DEFAULT_SANDBOX_TTL,
        },
      });

    let apiResponse = operation;
    let attempts = 0;
    if (!apiResponse.done) {
      const operationName = validateScopedOperationName({
        rawName: operation.name,
        configuredProjectId: parsedEngine.projectId,
        configuredLocation: parsedEngine.location,
        configuredReasoningEngineId: parsedEngine.reasoningEngineId,
      });
      while (!apiResponse.done && attempts < DEFAULT_MAX_ATTEMPTS) {
        await new Promise((resolve) => setTimeout(resolve, 1000));
        apiResponse =
          await this.client.agentEnginesInternal.sandboxes.getSandboxOperationInternal(
            {
              operationName,
            },
          );
        attempts++;
      }
    }

    if (!apiResponse.done) {
      throw new Error(
        `Sandbox creation operation ${operation.name} did not complete in time.`,
      );
    }

    if (apiResponse.error) {
      throw new Error(
        `Sandbox creation failed: ${formatOperationError(apiResponse.error)}`,
      );
    }

    const createdName = resolveScopedSandboxName(
      apiResponse.response?.name,
      agentEngineName,
    );
    if (!createdName) {
      throw new InputValidationError(
        'Sandbox creation response returned an invalid or out-of-scope sandbox resource name.',
      );
    }
    return createdName;
  }

  private async resolveOrCreateCachedSandbox({
    cacheKey,
    agentEngineName,
    language,
  }: ResolveCachedSandboxParams): Promise<string> {
    const cachedName = this.sandboxesByKey.get(cacheKey);
    if (cachedName !== undefined) {
      const scopedSandboxName = resolveScopedSandboxName(
        cachedName,
        agentEngineName,
      );
      if (scopedSandboxName !== undefined) {
        try {
          const sandbox =
            await this.client.agentEnginesInternal.sandboxes.getInternal({
              name: scopedSandboxName,
            });
          const sandboxLanguage =
            sandbox?.spec?.codeExecutionEnvironment?.codeLanguage;
          const languageMatches =
            sandboxLanguage === undefined || sandboxLanguage === language;
          if (sandbox && sandbox.state === 'STATE_RUNNING' && languageMatches) {
            this.rememberSandbox(cacheKey, scopedSandboxName);
            return scopedSandboxName;
          }
        } catch (error: unknown) {
          logger.debug(
            `Failed to get sandbox ${scopedSandboxName}, will create a new one`,
            error,
          );
        }
      }
      this.sandboxesByKey.delete(cacheKey);
    }

    const createdName = await this.createSandbox(agentEngineName, language);
    this.rememberSandbox(cacheKey, createdName);
    return createdName;
  }

  private async getOrCreateSandbox({
    invocationContext,
    agentEngineName,
    language,
  }: GetOrCreateSandboxParams): Promise<string> {
    if (this.sandboxResourceName) {
      return this.sandboxResourceName;
    }

    const cacheKey = buildSandboxCacheKey(invocationContext, language);
    if (cacheKey === undefined) {
      return this.createSandbox(agentEngineName, language);
    }

    const existingResolution = this.pendingSandboxResolutions.get(cacheKey);
    if (existingResolution !== undefined) {
      return existingResolution;
    }

    const resolution = this.resolveOrCreateCachedSandbox({
      cacheKey,
      agentEngineName,
      language,
    });
    this.pendingSandboxResolutions.set(cacheKey, resolution);
    try {
      return await resolution;
    } finally {
      if (this.pendingSandboxResolutions.get(cacheKey) === resolution) {
        this.pendingSandboxResolutions.delete(cacheKey);
      }
    }
  }
}
