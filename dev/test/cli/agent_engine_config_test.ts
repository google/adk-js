/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {InputValidationError} from '@google/adk';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';
import {
  DEFAULT_AGENT_ENGINE_CONFIG_FILE,
  parseAgentEngineConfig,
  readAgentEngineConfig,
  validateAgentEngineInstanceBounds,
  validateAgentEngineScalingCount,
} from '../../src/cli/deploy/agent_engine_config.js';

describe('validateAgentEngineScalingCount', () => {
  it('accepts valid integer counts at or above minValue', () => {
    expect(validateAgentEngineScalingCount(0, 'minInstances', 0)).toBe(0);
    expect(validateAgentEngineScalingCount(1, 'maxInstances', 1)).toBe(1);
    expect(validateAgentEngineScalingCount(9, 'containerConcurrency', 1)).toBe(
      9,
    );
  });

  it.each([
    {field: 'minInstances', min: 0, value: -1},
    {field: 'minInstances', min: 0, value: 1.5},
    {field: 'minInstances', min: 0, value: Number.NaN},
    {field: 'minInstances', min: 0, value: Number.POSITIVE_INFINITY},
    {field: 'minInstances', min: 0, value: '1'},
    {field: 'maxInstances', min: 1, value: 0},
    {field: 'maxInstances', min: 1, value: -2},
    {field: 'maxInstances', min: 1, value: 2.25},
    {field: 'containerConcurrency', min: 1, value: 0},
    {field: 'containerConcurrency', min: 1, value: 0.5},
  ])(
    'throws RangeError for invalid $field value $value',
    ({field, min, value}) => {
      expect(() => validateAgentEngineScalingCount(value, field, min)).toThrow(
        RangeError,
      );
    },
  );
});

describe('validateAgentEngineInstanceBounds', () => {
  it('accepts ordered, equal, or partially omitted bounds', () => {
    expect(() => validateAgentEngineInstanceBounds(0, 10)).not.toThrow();
    expect(() => validateAgentEngineInstanceBounds(5, 5)).not.toThrow();
    expect(() =>
      validateAgentEngineInstanceBounds(20, undefined),
    ).not.toThrow();
    expect(() => validateAgentEngineInstanceBounds(undefined, 1)).not.toThrow();
    expect(() =>
      validateAgentEngineInstanceBounds(undefined, undefined),
    ).not.toThrow();
  });

  it('throws RangeError when minInstances exceeds maxInstances', () => {
    expect(() => validateAgentEngineInstanceBounds(20, 10)).toThrow(
      new RangeError(
        'minInstances (20) must be less than or equal to maxInstances (10).',
      ),
    );
  });
});

describe('parseAgentEngineConfig', () => {
  it.each([null, [], 'string', 42, true])(
    'rejects non-plain-object root value %j',
    (root) => {
      expect(() => parseAgentEngineConfig(root)).toThrow(InputValidationError);
    },
  );

  it('normalizes snake_case top-level and nested spec fields', () => {
    const parsed = parseAgentEngineConfig({
      display_name: 'Snake Agent',
      description: 'Agent from snake_case config',
      labels: {
        'custom-key': 'custom-val',
        snake_label: 'value',
      },
      encryption_spec: {
        kms_key_name:
          'projects/p/locations/us-central1/keyRings/r/cryptoKeys/k',
      },
      service_account: 'agent@proj.iam.gserviceaccount.com',
      env_vars: {
        MY_SNAKE_VAR: 'alpha',
        lowerCamelVar: 'beta',
      },
      spec: {
        deployment_spec: {
          min_instances: 0,
          max_instances: 8,
          container_concurrency: 4,
          resource_limits: {
            cpu: '2',
            memory: '4Gi',
          },
          psc_interface_config: {
            network_attachment:
              'projects/p/regions/us-central1/networkAttachments/net',
            dns_peering_configs: [
              {
                domain: 'example.internal.',
                target_network: 'vpc-main',
                target_project: 'dns-proj',
              },
            ],
          },
          env: [{name: 'NESTED_VAR', value: 'nested-val'}],
        },
      },
    });

    expect(parsed).toEqual({
      displayName: 'Snake Agent',
      description: 'Agent from snake_case config',
      labels: {
        'custom-key': 'custom-val',
        snake_label: 'value',
      },
      encryptionSpec: {
        kmsKeyName: 'projects/p/locations/us-central1/keyRings/r/cryptoKeys/k',
      },
      serviceAccount: 'agent@proj.iam.gserviceaccount.com',
      minInstances: 0,
      maxInstances: 8,
      containerConcurrency: 4,
      resourceLimits: {
        cpu: '2',
        memory: '4Gi',
      },
      pscInterfaceConfig: {
        networkAttachment:
          'projects/p/regions/us-central1/networkAttachments/net',
        dnsPeeringConfigs: [
          {
            domain: 'example.internal.',
            targetNetwork: 'vpc-main',
            targetProject: 'dns-proj',
          },
        ],
      },
      env: {
        NESTED_VAR: 'nested-val',
        MY_SNAKE_VAR: 'alpha',
        lowerCamelVar: 'beta',
      },
    });
  });

  it('normalizes camelCase config keys and treats empty displayName as unset', () => {
    const parsed = parseAgentEngineConfig({
      displayName: '',
      description: 'Camel config',
      envVars: {
        API_ENDPOINT: 'https://example.com',
      },
      minInstances: 2,
      maxInstances: 5,
      containerConcurrency: 12,
    });

    expect(parsed).toEqual({
      description: 'Camel config',
      env: {
        API_ENDPOINT: 'https://example.com',
      },
      minInstances: 2,
      maxInstances: 5,
      containerConcurrency: 12,
    });
    expect(parsed.displayName).toBeUndefined();
  });

  it('resolves top-level deploymentSpec with per-field fallback to spec.deploymentSpec and merges env', () => {
    const parsed = parseAgentEngineConfig({
      deploymentSpec: {
        minInstances: 2,
        env: {SHARED: 'from-top-deployment', TOP_DEPLOY_ONLY: '1'},
      },
      spec: {
        deployment_spec: {
          min_instances: 1,
          max_instances: 6,
          container_concurrency: 4,
          resource_limits: {cpu: '2', memory: '4Gi'},
          psc_interface_config: {
            network_attachment:
              'projects/p/regions/us-central1/networkAttachments/net',
          },
          env: [
            {name: 'SHARED', value: 'from-spec-deployment'},
            {name: 'SPEC_ONLY', value: '2'},
          ],
        },
      },
      envVars: {
        SHARED: 'from-root',
        ROOT_ONLY: '3',
      },
    });

    expect(parsed).toEqual({
      minInstances: 2,
      maxInstances: 6,
      containerConcurrency: 4,
      resourceLimits: {cpu: '2', memory: '4Gi'},
      pscInterfaceConfig: {
        networkAttachment:
          'projects/p/regions/us-central1/networkAttachments/net',
      },
      env: {
        SPEC_ONLY: '2',
        TOP_DEPLOY_ONLY: '1',
        SHARED: 'from-root',
        ROOT_ONLY: '3',
      },
    });
  });

  it('validates spec.deploymentSpec.env even when top-level deploymentSpec is present', () => {
    expect(() =>
      parseAgentEngineConfig({
        deploymentSpec: {minInstances: 1},
        spec: {deploymentSpec: {env: {BAD: 123}}},
      }),
    ).toThrow(InputValidationError);
  });

  it('preserves user env and labels keys verbatim and prevents __proto__ pollution', () => {
    const raw = JSON.parse(
      '{"labels":{"__proto__":"safe-label","snake_case":"v"},"env":{"__proto__":"safe-env","MY_VAR":"1"}}',
    ) as unknown;

    const parsed = parseAgentEngineConfig(raw);

    expect(Object.getPrototypeOf(parsed.labels)).toBe(Object.prototype);
    expect(Object.getPrototypeOf(parsed.env)).toBe(Object.prototype);
    expect(
      Object.getOwnPropertyDescriptor(parsed.labels, '__proto__')?.value,
    ).toBe('safe-label');
    expect(
      Object.getOwnPropertyDescriptor(parsed.env, '__proto__')?.value,
    ).toBe('safe-env');
    expect(parsed.labels?.['snake_case']).toBe('v');
    expect(parsed.env?.['MY_VAR']).toBe('1');
  });

  it.each([
    {label: 'empty encryptionSpec', input: {encryptionSpec: {}}},
    {
      label: 'blank camelCase kmsKeyName',
      input: {encryptionSpec: {kmsKeyName: ''}},
    },
    {
      label: 'whitespace snake_case kms_key_name',
      input: {encryption_spec: {kms_key_name: '   '}},
    },
    {
      label: 'null kms_key_name',
      input: {encryption_spec: {kms_key_name: null}},
    },
    {label: 'empty pscInterfaceConfig', input: {pscInterfaceConfig: {}}},
    {
      label: 'blank networkAttachment',
      input: {pscInterfaceConfig: {networkAttachment: ''}},
    },
    {
      label: 'blank network_attachment with empty dns_peering_configs',
      input: {
        psc_interface_config: {
          network_attachment: '  ',
          dns_peering_configs: [],
        },
      },
    },
    {
      label: 'pscInterfaceConfig with only empty dnsPeeringConfigs entries',
      input: {
        pscInterfaceConfig: {
          dnsPeeringConfigs: [{}, {domain: '', targetNetwork: '   '}],
        },
      },
    },
    {label: 'empty resourceLimits', input: {resourceLimits: {}}},
    {label: 'empty snake_case resource_limits', input: {resource_limits: {}}},
    {
      label: 'empty nested spec.deploymentSpec.resourceLimits',
      input: {spec: {deploymentSpec: {resourceLimits: {}}}},
    },
    {label: 'blank serviceAccount', input: {serviceAccount: ''}},
    {
      label: 'whitespace snake_case service_account',
      input: {service_account: '   '},
    },
  ])('omits $label from normalized config', ({input}) => {
    expect(parseAgentEngineConfig(input)).toEqual({});
  });

  it('drops blank dnsPeeringConfigs entries while preserving populated ones', () => {
    const parsed = parseAgentEngineConfig({
      psc_interface_config: {
        dns_peering_configs: [
          {},
          {domain: '  ', target_network: ''},
          {
            domain: 'example.internal.',
            target_network: 'vpc-main',
            target_project: '',
          },
        ],
      },
    });

    expect(parsed).toEqual({
      pscInterfaceConfig: {
        dnsPeeringConfigs: [
          {
            domain: 'example.internal.',
            targetNetwork: 'vpc-main',
          },
        ],
      },
    });
  });

  it.each([
    {label: 'non-string displayName', input: {displayName: 123}},
    {label: 'non-object labels', input: {labels: 'bad'}},
    {label: 'non-string label value', input: {labels: {k: 42}}},
    {label: 'non-string env value', input: {env: {K: 99}}},
    {label: 'non-object encryptionSpec', input: {encryptionSpec: 'bad'}},
    {
      label: 'non-string encryptionSpec.kmsKeyName',
      input: {encryptionSpec: {kmsKeyName: 123}},
    },
    {label: 'non-object spec', input: {spec: []}},
    {
      label: 'non-string pscInterfaceConfig.networkAttachment',
      input: {pscInterfaceConfig: {networkAttachment: 42}},
    },
    {
      label: 'non-array dnsPeeringConfigs',
      input: {pscInterfaceConfig: {dnsPeeringConfigs: 'bad'}},
    },
  ])('rejects $label with InputValidationError', ({input}) => {
    expect(() => parseAgentEngineConfig(input)).toThrow(InputValidationError);
  });
});

describe('readAgentEngineConfig', () => {
  let agentDir: string;

  beforeEach(async () => {
    agentDir = await fs.mkdtemp(
      path.join(os.tmpdir(), 'adk-agent-engine-config-'),
    );
    vi.spyOn(console, 'info').mockImplementation(() => {});
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await fs.rm(agentDir, {recursive: true, force: true});
  });

  it('returns an empty config when default file is missing', async () => {
    const result = await readAgentEngineConfig({agentDir});

    expect(result).toEqual({config: {}});
    expect(console.info).not.toHaveBeenCalled();
  });

  it('throws InputValidationError naming the missing path when explicit configFilePath does not exist', async () => {
    const missingPath = path.join(agentDir, 'missing_config.json');

    await expect(
      readAgentEngineConfig({agentDir, configFilePath: missingPath}),
    ).rejects.toThrow(`Agent Engine config file not found: ${missingPath}`);
  });

  it.each(['', '   '])(
    'throws InputValidationError when explicit configFilePath is %j instead of falling back',
    async (emptyPath) => {
      await fs.writeFile(
        path.join(agentDir, DEFAULT_AGENT_ENGINE_CONFIG_FILE),
        JSON.stringify({display_name: 'Fallback Agent'}),
        'utf-8',
      );

      await expect(
        readAgentEngineConfig({agentDir, configFilePath: emptyPath}),
      ).rejects.toThrow(InputValidationError);
    },
  );

  it('reads .agent_engine_config.json from agentDir by default', async () => {
    const defaultPath = path.join(agentDir, DEFAULT_AGENT_ENGINE_CONFIG_FILE);
    await fs.writeFile(
      defaultPath,
      JSON.stringify({display_name: 'Default Config Agent'}),
      'utf-8',
    );

    const result = await readAgentEngineConfig({agentDir});

    expect(result).toEqual({
      config: {displayName: 'Default Config Agent'},
      sourcePath: defaultPath,
    });
    expect(console.info).toHaveBeenCalledWith(
      `Reading Agent Engine config from ${defaultPath}`,
    );
  });

  it('rethrows non-ENOENT I/O errors when reading the config file', async () => {
    const defaultPath = path.join(agentDir, DEFAULT_AGENT_ENGINE_CONFIG_FILE);
    await fs.mkdir(defaultPath);

    await expect(readAgentEngineConfig({agentDir})).rejects.toThrow(/EISDIR/);
  });

  it('wraps JSON syntax errors with the config file path and cause', async () => {
    const badPath = path.join(agentDir, 'invalid.json');
    await fs.writeFile(badPath, '{not valid json', 'utf-8');

    let caught: unknown;
    try {
      await readAgentEngineConfig({agentDir, configFilePath: badPath});
    } catch (err: unknown) {
      caught = err;
    }

    expect(caught).toBeInstanceOf(InputValidationError);
    if (caught instanceof Error) {
      expect(caught.message).toContain(badPath);
      expect(caught.cause).toBeInstanceOf(SyntaxError);
    }
  });
});
