/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  isEnvEnabled,
  isExperimentalWarningSuppressed,
} from '../utils/env_aware_utils.js';
import {logger} from '../utils/logger.js';

/**
 * Feature names.
 */
export enum FeatureName {
  CLASSIFIER = 'CLASSIFIER',
  COMPUTER_USE = 'COMPUTER_USE',
  JSON_SCHEMA_FOR_FUNC_DECL = 'JSON_SCHEMA_FOR_FUNC_DECL',
  PROGRESSIVE_SSE_STREAMING = 'PROGRESSIVE_SSE_STREAMING',
}

/**
 * Feature lifecycle stages.
 */
export enum FeatureStage {
  WIP = 'wip',
  EXPERIMENTAL = 'experimental',
  STABLE = 'stable',
}

/**
 * Feature configuration.
 */
export interface FeatureConfig {
  stage: FeatureStage;
  defaultOn: boolean;
}

const DEFAULT_FEATURES: Record<FeatureName, FeatureConfig> = {
  [FeatureName.CLASSIFIER]: {
    stage: FeatureStage.EXPERIMENTAL,
    defaultOn: true,
  },
  [FeatureName.COMPUTER_USE]: {
    stage: FeatureStage.EXPERIMENTAL,
    defaultOn: true,
  },
  [FeatureName.JSON_SCHEMA_FOR_FUNC_DECL]: {
    stage: FeatureStage.STABLE,
    defaultOn: true,
  },
  [FeatureName.PROGRESSIVE_SSE_STREAMING]: {
    stage: FeatureStage.EXPERIMENTAL,
    defaultOn: false,
  },
};

// Central registry: FeatureName -> FeatureConfig
const FEATURE_REGISTRY = new Map<FeatureName, FeatureConfig>(
  Object.values(FeatureName).map((name): [FeatureName, FeatureConfig] => [
    name,
    DEFAULT_FEATURES[name],
  ]),
);

const WARNED_FEATURES = new Set<FeatureName>();
const FEATURE_OVERRIDES = new Map<FeatureName, boolean>();

/**
 * Get the configuration of a feature from the registry.
 *
 * @param featureName The feature name.
 * @returns The feature config from the registry, or undefined if not found.
 */
export function getFeatureConfig(
  featureName: FeatureName,
): FeatureConfig | undefined {
  return FEATURE_REGISTRY.get(featureName);
}

/**
 * Register a feature with a specific config.
 *
 * @param featureName The feature name.
 * @param config The feature config to register.
 */
export function registerFeature(
  featureName: FeatureName,
  config: FeatureConfig,
): void {
  FEATURE_REGISTRY.set(featureName, config);
}

/**
 * Programmatically override a feature's enabled state.
 *
 * This override takes highest priority, superseding environment variables
 * and registry defaults.
 *
 * @param featureName The feature name to override.
 * @param enabled Whether the feature should be enabled.
 */
export function overrideFeatureEnabled(
  featureName: FeatureName,
  enabled: boolean | undefined,
): void {
  const config = getFeatureConfig(featureName);
  if (!config) {
    throw new Error(`Feature ${featureName} is not registered.`);
  }
  if (enabled === undefined) {
    FEATURE_OVERRIDES.delete(featureName);
  } else {
    FEATURE_OVERRIDES.set(featureName, enabled);
  }
}

/**
 * Check if a feature is enabled at runtime.
 *
 * Priority order (highest to lowest):
 * 1. Programmatic overrides
 * 2. Environment variables (ADK_ENABLE_* / ADK_DISABLE_*)
 * 3. Registry defaults
 *
 * An `ADK_ENABLE_*` or `ADK_DISABLE_*` variable applies when its value is `1`,
 * `true`, `yes` or `on`, ignoring case and surrounding whitespace.
 *
 * An enabled non-stable feature logs a one-time warning. The
 * `ADK_SUPPRESS_EXPERIMENTAL_FEATURE_WARNINGS` environment variable silences
 * that warning for experimental features only.
 *
 * @param featureName The feature name.
 * @returns True if the feature is enabled, false otherwise.
 */
export function isFeatureEnabled(featureName: FeatureName): boolean {
  const config = getFeatureConfig(featureName);
  if (!config) {
    throw new Error(`Feature ${featureName} is not registered.`);
  }

  // Check programmatic overrides first
  const override = FEATURE_OVERRIDES.get(featureName);
  if (override !== undefined) {
    if (override && config.stage !== FeatureStage.STABLE) {
      emitNonStableWarningOnce(featureName, config.stage);
    }
    return override;
  }

  // Check environment variables
  const enableVar = `ADK_ENABLE_${featureName}`;
  const disableVar = `ADK_DISABLE_${featureName}`;

  if (isEnvEnabled(enableVar)) {
    if (config.stage !== FeatureStage.STABLE) {
      emitNonStableWarningOnce(featureName, config.stage);
    }
    return true;
  }

  if (isEnvEnabled(disableVar)) {
    return false;
  }

  // Fall back to registry config
  if (config.stage !== FeatureStage.STABLE && config.defaultOn) {
    emitNonStableWarningOnce(featureName, config.stage);
  }
  return config.defaultOn;
}

function emitNonStableWarningOnce(
  featureName: FeatureName,
  featureStage: FeatureStage,
): void {
  if (WARNED_FEATURES.has(featureName)) {
    return;
  }
  // Returns before the feature is marked as warned, so the warning still
  // appears once after the variable is cleared.
  if (
    featureStage === FeatureStage.EXPERIMENTAL &&
    isExperimentalWarningSuppressed()
  ) {
    return;
  }
  WARNED_FEATURES.add(featureName);
  logger.warn(
    `[${featureStage.toUpperCase()}] feature ${featureName} is enabled.`,
  );
}

/**
 * Temporarily overrides a feature for the duration of a callback.
 */
export async function withTemporaryFeatureOverride<T>(
  featureName: FeatureName,
  enabled: boolean,
  callback: () => Promise<T> | T,
): Promise<T> {
  const config = getFeatureConfig(featureName);
  if (!config) {
    throw new Error(`Feature ${featureName} is not registered.`);
  }

  const originalValue = FEATURE_OVERRIDES.get(featureName);

  FEATURE_OVERRIDES.set(featureName, enabled);

  try {
    return await callback();
  } finally {
    if (originalValue !== undefined) {
      FEATURE_OVERRIDES.set(featureName, originalValue);
    } else {
      FEATURE_OVERRIDES.delete(featureName);
    }
  }
}
