/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {InputValidationError} from '@google/adk';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';

/** Default filename looked up inside the agent directory when no config path is passed. */
export const DEFAULT_AGENT_ENGINE_CONFIG_FILE = '.agent_engine_config.json';

/** Customer-managed Cloud KMS encryption settings for a Reasoning Engine. */
export interface AgentEngineEncryptionSpec {
  /** Resource name of the Cloud KMS key used to protect the resource. */
  kmsKeyName?: string;
}

/** DNS peering entry inside {@link AgentEnginePscInterfaceConfig}. */
export interface AgentEngineDnsPeeringConfig {
  /** DNS name suffix of the peered zone. */
  domain?: string;
  /** VPC network name hosting the DNS zone. */
  targetNetwork?: string;
  /** Google Cloud project ID hosting the Cloud DNS zone. */
  targetProject?: string;
}

/** Private Service Connect interface configuration for a Reasoning Engine. */
export interface AgentEnginePscInterfaceConfig {
  /** Compute Engine network attachment resource name. */
  networkAttachment?: string;
  /** Optional DNS peering zones configured for the tenant VPC. */
  dnsPeeringConfigs?: AgentEngineDnsPeeringConfig[];
}

/** Normalized Reasoning Engine configuration read from `.agent_engine_config.json`. */
export interface AgentEngineFileConfig {
  /** Display name for the Reasoning Engine. */
  displayName?: string;
  /** Description for the Reasoning Engine. */
  description?: string;
  /** User-defined labels attached to the Reasoning Engine. */
  labels?: Record<string, string>;
  /** Cloud KMS encryption configuration. */
  encryptionSpec?: AgentEngineEncryptionSpec;
  /** Google Cloud service account email used as the runtime identity. */
  serviceAccount?: string;
  /** Minimum number of running instances (`>= 0`). */
  minInstances?: number;
  /** Maximum number of running instances (`>= 1`). */
  maxInstances?: number;
  /** Maximum concurrent requests per container (`>= 1`). */
  containerConcurrency?: number;
  /** Container CPU and memory limits (e.g. `{cpu: '1', memory: '2Gi'}`). */
  resourceLimits?: Record<string, string>;
  /** Private Service Connect interface configuration. */
  pscInterfaceConfig?: AgentEnginePscInterfaceConfig;
  /** Environment variables declared in the config file. */
  env?: Record<string, string>;
}

/** Options for {@link readAgentEngineConfig}. */
export interface ReadAgentEngineConfigOptions {
  /** Agent directory containing a fallback `.agent_engine_config.json`. */
  agentDir: string;
  /** Optional explicit path to a config file; empty or missing explicit paths fail. */
  configFilePath?: string;
}

/** Result returned by {@link readAgentEngineConfig}. */
export interface ReadAgentEngineConfigResult {
  /** Normalized configuration object (empty when no fallback file exists). */
  config: AgentEngineFileConfig;
  /** Resolved path of the config file that was read, if any. */
  sourcePath?: string;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null) {
    return false;
  }
  const proto = Object.getPrototypeOf(value);
  return proto === null || proto === Object.prototype;
}

function setOwnProperty<T>(
  target: Record<string, T>,
  key: string,
  value: T,
): void {
  Object.defineProperty(target, key, {
    value,
    writable: true,
    enumerable: true,
    configurable: true,
  });
}

function readOwnField(
  record: Record<string, unknown>,
  ...keys: string[]
): unknown {
  for (const key of keys) {
    if (Object.hasOwn(record, key)) {
      const value = record[key];
      if (value !== undefined && value !== null) {
        return value;
      }
    }
  }
  return undefined;
}

function readLayeredField(
  records: ReadonlyArray<Record<string, unknown> | undefined>,
  ...keys: string[]
): unknown {
  for (const record of records) {
    if (!record) {
      continue;
    }
    const value = readOwnField(record, ...keys);
    if (value !== undefined) {
      return value;
    }
  }
  return undefined;
}

function isFileNotFoundError(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    error.code === 'ENOENT'
  );
}

function getErrorMessage(error: unknown): string {
  if (
    typeof error === 'object' &&
    error !== null &&
    'message' in error &&
    typeof error.message === 'string'
  ) {
    return error.message;
  }
  if (typeof error === 'string') {
    return error;
  }
  try {
    return JSON.stringify(error) ?? 'Unknown error';
  } catch {
    return 'Unknown error';
  }
}

/**
 * Validates that an integer scaling option is an integer greater than or equal
 * to `minValue`.
 *
 * @throws {RangeError} When `value` is not an integer or is below `minValue`.
 */
export function validateAgentEngineScalingCount(
  value: unknown,
  fieldName: string,
  minValue: number,
): number {
  if (
    typeof value !== 'number' ||
    !Number.isInteger(value) ||
    value < minValue
  ) {
    throw new RangeError(
      `${fieldName} must be an integer greater than or equal to ${minValue}.`,
    );
  }
  return value;
}

/**
 * Validates that `minInstances` does not exceed `maxInstances` when both are
 * defined.
 *
 * @throws {RangeError} When `minInstances` is greater than `maxInstances`.
 */
export function validateAgentEngineInstanceBounds(
  minInstances: number | undefined,
  maxInstances: number | undefined,
): void {
  if (
    minInstances !== undefined &&
    maxInstances !== undefined &&
    minInstances > maxInstances
  ) {
    throw new RangeError(
      `minInstances (${minInstances}) must be less than or equal to maxInstances (${maxInstances}).`,
    );
  }
}

function parseOptionalString(
  value: unknown,
  fieldName: string,
): string | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (typeof value !== 'string') {
    throw new InputValidationError(
      `${fieldName} in Agent Engine config must be a string.`,
    );
  }
  return value;
}

function parseStringMap(
  value: unknown,
  fieldName: string,
): Record<string, string> | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (!isPlainObject(value)) {
    throw new InputValidationError(
      `${fieldName} in Agent Engine config must be an object.`,
    );
  }
  const result: Record<string, string> = {};
  for (const [key, entryValue] of Object.entries(value)) {
    if (typeof entryValue !== 'string') {
      throw new InputValidationError(
        `${fieldName}.${key} in Agent Engine config must be a string.`,
      );
    }
    setOwnProperty(result, key, entryValue);
  }
  return result;
}

function parseEnvRecord(
  value: unknown,
  fieldName: string,
): Record<string, string> | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (Array.isArray(value)) {
    const result: Record<string, string> = {};
    for (const entry of value) {
      if (!isPlainObject(entry)) {
        throw new InputValidationError(
          `Each entry in ${fieldName} must be an object with name and value.`,
        );
      }
      const name = readOwnField(entry, 'name');
      const envValue = readOwnField(entry, 'value');
      if (typeof name !== 'string' || name.length === 0) {
        throw new InputValidationError(
          `Each entry in ${fieldName} must have a non-empty string name.`,
        );
      }
      if (typeof envValue !== 'string') {
        throw new InputValidationError(
          `${fieldName}.${name} in Agent Engine config must be a string.`,
        );
      }
      setOwnProperty(result, name, envValue);
    }
    return result;
  }
  return parseStringMap(value, fieldName);
}

function parseNonBlankOptionalString(
  value: unknown,
  fieldName: string,
): string | undefined {
  const parsed = parseOptionalString(value, fieldName);
  if (parsed === undefined || parsed.trim().length === 0) {
    return undefined;
  }
  return parsed;
}

function parseEncryptionSpec(
  value: unknown,
): AgentEngineEncryptionSpec | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (!isPlainObject(value)) {
    throw new InputValidationError(
      'encryptionSpec in Agent Engine config must be an object.',
    );
  }
  const kmsKeyName = parseNonBlankOptionalString(
    readOwnField(value, 'kmsKeyName', 'kms_key_name'),
    'encryptionSpec.kmsKeyName',
  );
  return kmsKeyName !== undefined ? {kmsKeyName} : undefined;
}

function parseDnsPeeringConfigs(
  value: unknown,
): AgentEngineDnsPeeringConfig[] | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (!Array.isArray(value)) {
    throw new InputValidationError(
      'pscInterfaceConfig.dnsPeeringConfigs in Agent Engine config must be an array.',
    );
  }
  const entries: AgentEngineDnsPeeringConfig[] = [];
  for (let index = 0; index < value.length; index++) {
    const item = value[index];
    if (!isPlainObject(item)) {
      throw new InputValidationError(
        `pscInterfaceConfig.dnsPeeringConfigs[${index}] must be an object.`,
      );
    }
    const domain = parseNonBlankOptionalString(
      readOwnField(item, 'domain'),
      `pscInterfaceConfig.dnsPeeringConfigs[${index}].domain`,
    );
    const targetNetwork = parseNonBlankOptionalString(
      readOwnField(item, 'targetNetwork', 'target_network'),
      `pscInterfaceConfig.dnsPeeringConfigs[${index}].targetNetwork`,
    );
    const targetProject = parseNonBlankOptionalString(
      readOwnField(item, 'targetProject', 'target_project'),
      `pscInterfaceConfig.dnsPeeringConfigs[${index}].targetProject`,
    );
    if (
      domain !== undefined ||
      targetNetwork !== undefined ||
      targetProject !== undefined
    ) {
      entries.push({
        ...(domain !== undefined ? {domain} : {}),
        ...(targetNetwork !== undefined ? {targetNetwork} : {}),
        ...(targetProject !== undefined ? {targetProject} : {}),
      });
    }
  }
  return entries.length > 0 ? entries : undefined;
}

function parsePscInterfaceConfig(
  value: unknown,
): AgentEnginePscInterfaceConfig | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (!isPlainObject(value)) {
    throw new InputValidationError(
      'pscInterfaceConfig in Agent Engine config must be an object.',
    );
  }
  const networkAttachment = parseNonBlankOptionalString(
    readOwnField(value, 'networkAttachment', 'network_attachment'),
    'pscInterfaceConfig.networkAttachment',
  );
  const dnsPeeringConfigs = parseDnsPeeringConfigs(
    readOwnField(value, 'dnsPeeringConfigs', 'dns_peering_configs'),
  );
  if (networkAttachment === undefined && dnsPeeringConfigs === undefined) {
    return undefined;
  }
  return {
    ...(networkAttachment !== undefined ? {networkAttachment} : {}),
    ...(dnsPeeringConfigs !== undefined ? {dnsPeeringConfigs} : {}),
  };
}

/**
 * Normalizes and validates parsed JSON from an Agent Engine config file.
 *
 * Accepts both `camelCase` and `snake_case` config keys (including nested
 * `spec.deploymentSpec` equivalents) while preserving user-defined `env` and
 * `labels` keys verbatim.
 *
 * @throws {InputValidationError} If the root is not a plain JSON object or a
 *     field has an invalid type.
 * @throws {RangeError} If integer scaling bounds are violated.
 */
export function parseAgentEngineConfig(raw: unknown): AgentEngineFileConfig {
  if (!isPlainObject(raw)) {
    throw new InputValidationError(
      'Invalid Agent Engine config: expected a JSON object.',
    );
  }

  const rawSpec = readOwnField(raw, 'spec');
  if (rawSpec !== undefined && !isPlainObject(rawSpec)) {
    throw new InputValidationError(
      'spec in Agent Engine config must be an object.',
    );
  }

  const rawSpecDeployment = rawSpec
    ? readOwnField(rawSpec, 'deploymentSpec', 'deployment_spec')
    : undefined;
  if (rawSpecDeployment !== undefined && !isPlainObject(rawSpecDeployment)) {
    throw new InputValidationError(
      'spec.deploymentSpec in Agent Engine config must be an object.',
    );
  }

  const rawTopDeployment = readOwnField(
    raw,
    'deploymentSpec',
    'deployment_spec',
  );
  if (rawTopDeployment !== undefined && !isPlainObject(rawTopDeployment)) {
    throw new InputValidationError(
      'deploymentSpec in Agent Engine config must be an object.',
    );
  }

  const rawDisplayName = parseOptionalString(
    readOwnField(raw, 'displayName', 'display_name'),
    'displayName',
  );
  const displayName =
    rawDisplayName !== undefined && rawDisplayName.length > 0
      ? rawDisplayName
      : undefined;

  const description = parseOptionalString(
    readOwnField(raw, 'description'),
    'description',
  );

  const labels = parseStringMap(readOwnField(raw, 'labels'), 'labels');
  const encryptionSpec = parseEncryptionSpec(
    readOwnField(raw, 'encryptionSpec', 'encryption_spec'),
  );

  const serviceAccount = parseNonBlankOptionalString(
    readLayeredField([raw, rawSpec], 'serviceAccount', 'service_account'),
    'serviceAccount',
  );

  const deploymentLayers = [raw, rawTopDeployment, rawSpecDeployment];

  const rawMinInstances = readLayeredField(
    deploymentLayers,
    'minInstances',
    'min_instances',
  );
  const minInstances =
    rawMinInstances !== undefined
      ? validateAgentEngineScalingCount(rawMinInstances, 'minInstances', 0)
      : undefined;

  const rawMaxInstances = readLayeredField(
    deploymentLayers,
    'maxInstances',
    'max_instances',
  );
  const maxInstances =
    rawMaxInstances !== undefined
      ? validateAgentEngineScalingCount(rawMaxInstances, 'maxInstances', 1)
      : undefined;

  const rawContainerConcurrency = readLayeredField(
    deploymentLayers,
    'containerConcurrency',
    'container_concurrency',
  );
  const containerConcurrency =
    rawContainerConcurrency !== undefined
      ? validateAgentEngineScalingCount(
          rawContainerConcurrency,
          'containerConcurrency',
          1,
        )
      : undefined;

  const rawResourceLimits = parseStringMap(
    readLayeredField(deploymentLayers, 'resourceLimits', 'resource_limits'),
    'resourceLimits',
  );
  const resourceLimits =
    rawResourceLimits !== undefined && Object.keys(rawResourceLimits).length > 0
      ? rawResourceLimits
      : undefined;

  const pscInterfaceConfig = parsePscInterfaceConfig(
    readLayeredField(
      deploymentLayers,
      'pscInterfaceConfig',
      'psc_interface_config',
    ),
  );

  const specDeploymentEnv = rawSpecDeployment
    ? parseEnvRecord(
        readOwnField(rawSpecDeployment, 'env'),
        'spec.deploymentSpec.env',
      )
    : undefined;
  const topDeploymentEnv = rawTopDeployment
    ? parseEnvRecord(
        readOwnField(rawTopDeployment, 'env'),
        'deploymentSpec.env',
      )
    : undefined;
  const topLevelEnv = parseEnvRecord(
    readOwnField(raw, 'env', 'envVars', 'env_vars'),
    'env',
  );
  let env: Record<string, string> | undefined;
  if (
    specDeploymentEnv !== undefined ||
    topDeploymentEnv !== undefined ||
    topLevelEnv !== undefined
  ) {
    env = {};
    for (const source of [specDeploymentEnv, topDeploymentEnv, topLevelEnv]) {
      if (source) {
        for (const [key, val] of Object.entries(source)) {
          setOwnProperty(env, key, val);
        }
      }
    }
  }

  return {
    ...(displayName !== undefined ? {displayName} : {}),
    ...(description !== undefined ? {description} : {}),
    ...(labels !== undefined ? {labels} : {}),
    ...(encryptionSpec !== undefined ? {encryptionSpec} : {}),
    ...(serviceAccount !== undefined ? {serviceAccount} : {}),
    ...(minInstances !== undefined ? {minInstances} : {}),
    ...(maxInstances !== undefined ? {maxInstances} : {}),
    ...(containerConcurrency !== undefined ? {containerConcurrency} : {}),
    ...(resourceLimits !== undefined ? {resourceLimits} : {}),
    ...(pscInterfaceConfig !== undefined ? {pscInterfaceConfig} : {}),
    ...(env !== undefined ? {env} : {}),
  };
}

/**
 * Reads and parses the Agent Engine config file from an explicit path or from
 * `<agentDir>/.agent_engine_config.json`.
 *
 * When `configFilePath` is explicitly provided and empty, whitespace-only, or
 * missing, throws `InputValidationError`. When omitted and
 * `<agentDir>/.agent_engine_config.json` does not exist, returns `{config: {}}`.
 * Non-`ENOENT` I/O errors are rethrown.
 */
export async function readAgentEngineConfig({
  agentDir,
  configFilePath,
}: ReadAgentEngineConfigOptions): Promise<ReadAgentEngineConfigResult> {
  if (configFilePath !== undefined && configFilePath.trim().length === 0) {
    throw new InputValidationError(
      'Agent Engine config file path cannot be empty.',
    );
  }
  const isExplicit = configFilePath !== undefined;
  const targetPath = isExplicit
    ? path.resolve(configFilePath)
    : path.join(agentDir, DEFAULT_AGENT_ENGINE_CONFIG_FILE);

  let rawText: string;
  try {
    rawText = await fs.readFile(targetPath, 'utf-8');
  } catch (error: unknown) {
    if (isFileNotFoundError(error)) {
      if (isExplicit) {
        throw new InputValidationError(
          `Agent Engine config file not found: ${targetPath}`,
          {cause: error},
        );
      }
      return {config: {}};
    }
    throw error;
  }

  console.info(`Reading Agent Engine config from ${targetPath}`);
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch (error: unknown) {
    throw new InputValidationError(
      `Failed to parse Agent Engine config file ${targetPath}: ${getErrorMessage(error)}`,
      {cause: error},
    );
  }

  return {
    config: parseAgentEngineConfig(parsed),
    sourcePath: targetPath,
  };
}
