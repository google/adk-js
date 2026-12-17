/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {InputValidationError} from '@google/adk';
import {createHash} from 'node:crypto';
import {statSync} from 'node:fs';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import {afterEach, beforeEach, describe, expect, it, Mock, vi} from 'vitest';
import {
  buildK8sSecretName,
  createGkeDeploymentManifest,
  type CreateGkeDeploymentManifestOptions,
  deployToGke,
  type DeployToGkeOptions,
  GKE_SERVICE_TYPES,
  type GkeServiceType,
} from '../../src/cli/deploy/cli_deploy_gke.js';
import {WITH_UI_WARNING_MESSAGE} from '../../src/cli/deploy/deploy_utils.js';
import {
  A2A_AUTH_TOKEN_ENV_VAR,
  AUTH_TOKEN_ENV_VAR,
} from '../../src/server/adk_api_server.js';
import {AgentLoader} from '../../src/utils/agent_loader.js';
import {
  createTempDir,
  isFile,
  isFolderExists,
  loadFileData,
  saveToFile,
  tryToFindFileRecursively,
} from '../../src/utils/file_utils.js';
import {AdkLogger} from '../../src/utils/logger.js';
import {version} from '../../src/version.js';
import {
  createSpawnChild,
  EXPECTED_GCLOUD_CMD,
  FAKE_WIN_GCLOUD_CMD,
  FAKE_WIN_GCLOUD_PY,
  FAKE_WIN_PYTHON,
  FAKE_WIN_SDK_ROOT,
  getGcloudSubcommandArgs,
  IS_WIN32,
  toExpectedGcloudArgs,
} from './deploy_test_utils.js';

const regularFileStat = statSync(process.execPath);

const spawnMock =
  vi.fn<(cmd: string, args: string[], opts: unknown) => unknown>();

const disposeAllMock = vi.fn<() => Promise<void>>();

vi.mock('node:child_process', () => ({
  spawn: (cmd: string, args: string[], opts: unknown) =>
    spawnMock(cmd, args, opts),
}));

vi.mock('node:fs/promises', () => {
  const mockFs = {
    chmod: vi.fn().mockResolvedValue(undefined),
    cp: vi.fn().mockResolvedValue(undefined),
    lstat: vi
      .fn()
      .mockRejectedValue(Object.assign(new Error('ENOENT'), {code: 'ENOENT'})),
    mkdir: vi.fn().mockResolvedValue(undefined),
    readlink: vi
      .fn()
      .mockRejectedValue(Object.assign(new Error('EINVAL'), {code: 'EINVAL'})),
    realpath: vi.fn((targetPath: string) =>
      Promise.resolve(path.resolve(targetPath)),
    ),
    rm: vi.fn().mockResolvedValue(undefined),
    stat: vi.fn(async (targetPath: string) => {
      if (
        IS_WIN32 &&
        [FAKE_WIN_GCLOUD_CMD, FAKE_WIN_GCLOUD_PY, FAKE_WIN_PYTHON].includes(
          String(targetPath),
        )
      ) {
        return regularFileStat;
      }
      throw Object.assign(new Error('ENOENT'), {code: 'ENOENT'});
    }),
  };
  return {
    ...mockFs,
    default: mockFs,
  };
});

vi.mock('../../src/utils/agent_loader.js', () => ({
  AgentLoader: vi.fn().mockImplementation(function () {
    return {
      listAgents: vi.fn().mockResolvedValue(['agentOne']),
      getAgentFile: vi.fn().mockResolvedValue({
        getFilePath: vi.fn().mockReturnValue('path/to/agentOne.cjs'),
      }),
      disposeAll: disposeAllMock,
    };
  }),
}));

vi.mock('../../src/utils/file_utils.js', () => ({
  createTempDir: vi.fn(),
  isFile: vi.fn(),
  isFolderExists: vi.fn(),
  loadFileData: vi.fn(),
  saveToFile: vi.fn(),
  tryToFindFileRecursively: vi.fn(),
}));

describe('GKE_SERVICE_TYPES', () => {
  it('lists the supported Kubernetes Service types in order', () => {
    const types: readonly GkeServiceType[] = GKE_SERVICE_TYPES;
    expect(types).toEqual(['ClusterIP', 'NodePort', 'LoadBalancer']);
  });
});

describe('buildK8sSecretName', () => {
  const k8sDnsLabelRe = /^[a-z0-9]([-a-z0-9]{0,61}[a-z0-9])?$/;

  it('appends the suffix directly when the combined length is at most 63 characters', () => {
    expect(buildK8sSecretName('gke-svc')).toBe('gke-svc-auth');
    const maxDirect = 'a'.repeat(58);
    expect(buildK8sSecretName(maxDirect)).toBe(`${maxDirect}-auth`);
    expect(buildK8sSecretName(maxDirect)).toHaveLength(63);
  });

  it.each([59, 63])(
    'truncates and appends a deterministic 8-char hash for %i-character service names',
    (length) => {
      const serviceName = 's'.repeat(length);
      const first = buildK8sSecretName(serviceName);
      const second = buildK8sSecretName(serviceName);

      expect(first).toBe(second);
      expect(first.length).toBeLessThanOrEqual(63);
      expect(first).toMatch(k8sDnsLabelRe);
      expect(first).toMatch(/-auth-[0-9a-f]{8}$/);
    },
  );

  it('strips trailing hyphens from the truncated prefix before appending the suffix and hash', () => {
    const serviceName = `${'a'.repeat(48)}-${'b'.repeat(14)}`;
    expect(serviceName).toHaveLength(63);

    const secretName = buildK8sSecretName(serviceName);
    expect(secretName.length).toBeLessThanOrEqual(63);
    expect(secretName).toMatch(k8sDnsLabelRe);
    expect(secretName).not.toContain('--auth');
  });

  it('produces distinct Secret names for 63-character service names sharing a long prefix', () => {
    const sharedPrefix = 'a'.repeat(62);
    const first = buildK8sSecretName(`${sharedPrefix}1`);
    const second = buildK8sSecretName(`${sharedPrefix}2`);

    expect(first).not.toBe(second);
    expect(first).toMatch(k8sDnsLabelRe);
    expect(second).toMatch(k8sDnsLabelRe);
  });

  it('keeps -auth-a2a disjoint from -auth across sibling service names', () => {
    expect(buildK8sSecretName('foo', '-auth-a2a')).not.toBe(
      buildK8sSecretName('foo-a2a', '-auth'),
    );
  });

  it.each([
    '',
    'no-hyphen',
    '-UPPER',
    '-trailing-',
    '-bad_char',
    `-${'a'.repeat(55)}`,
  ])('rejects invalid suffix %j', (suffix) => {
    expect(() => buildK8sSecretName('gke-svc', suffix)).toThrow(
      /Invalid secret suffix/,
    );
  });
});

describe('createGkeDeploymentManifest', () => {
  const defaultManifestOptions: CreateGkeDeploymentManifestOptions = {
    serviceName: 'gke-svc',
    imageName: 'gcr.io/gke-proj/gke-svc:20261118-220000',
    port: 9090,
    project: 'gke-proj',
    region: 'us-east1',
    adkVersion: '1.2.0',
  };

  it('creates Deployment and ClusterIP Service manifests with quoted labels by default', () => {
    const manifest = createGkeDeploymentManifest({
      ...defaultManifestOptions,
      adkVersion: '1.2',
    });

    expect(manifest).toContain('apiVersion: apps/v1\nkind: Deployment');
    expect(manifest).toContain('apiVersion: v1\nkind: Service');
    expect(manifest).toContain('name: "gke-svc"');
    expect(manifest).toContain('app.kubernetes.io/name: "adk-agent"');
    expect(manifest).toContain('app.kubernetes.io/version: "1.2"');
    expect(manifest).toContain('app.kubernetes.io/instance: "gke-svc"');
    expect(manifest).toContain('app.kubernetes.io/managed-by: "adk-cli"');
    expect(manifest).toContain(
      'image: "gcr.io/gke-proj/gke-svc:20261118-220000"',
    );
    expect(manifest).toContain('containerPort: 9090');
    expect(manifest).toContain(
      '- name: GOOGLE_GENAI_USE_ENTERPRISE\n          value: "1"',
    );
    expect(manifest).toContain(
      '- name: GOOGLE_CLOUD_PROJECT\n          value: "gke-proj"',
    );
    expect(manifest).toContain(
      '- name: GOOGLE_CLOUD_LOCATION\n          value: "us-east1"',
    );
    expect(manifest).toContain('type: "ClusterIP"');
    expect(manifest).toContain('- port: 80\n    targetPort: 9090');
  });

  it('defaults adkVersion to the CLI package version when omitted', () => {
    const manifest = createGkeDeploymentManifest({
      ...defaultManifestOptions,
      adkVersion: undefined,
    });

    expect(manifest).toContain(
      `app.kubernetes.io/version: ${JSON.stringify(version)}`,
    );
  });

  it.each([
    {
      description: 'caret npm range',
      adkVersion: '^2.4.0',
      expectedLabel: '2.4.0',
    },
    {
      description: 'tilde npm range',
      adkVersion: '~2.4.0',
      expectedLabel: '2.4.0',
    },
    {
      description: 'SemVer build metadata separator',
      adkVersion: '2.5.0+build.1',
      expectedLabel: '2.5.0_build.1',
    },
    {
      description: 'leading and trailing punctuation',
      adkVersion: '._-2.5.0-rc.1-_.',
      expectedLabel: '2.5.0-rc.1',
    },
    {
      description: 'over-63-character prerelease ending on alphanumeric at 63',
      adkVersion: `2.5.0-rc.${'a'.repeat(60)}`,
      expectedLabel: `2.5.0-rc.${'a'.repeat(54)}`,
    },
    {
      description: 'over-63-character prerelease with hyphen at character 63',
      adkVersion: `2.5.0-${'a'.repeat(56)}-rc.1`,
      expectedLabel: `2.5.0-${'a'.repeat(56)}`,
    },
    {
      description: 'over-63-character prerelease with dot at character 63',
      adkVersion: `2.5.0-alpha.${'1'.repeat(50)}.beta.2`,
      expectedLabel: `2.5.0-alpha.${'1'.repeat(50)}`,
    },
    {
      description:
        'over-63-character prerelease with plus metadata separator at character 63',
      adkVersion: `2.5.0-alpha.${'1'.repeat(50)}+build.9`,
      expectedLabel: `2.5.0-alpha.${'1'.repeat(50)}`,
    },
  ])(
    'sanitizes adkVersion ($description) to a valid Kubernetes version label in Deployment and pod template',
    ({adkVersion, expectedLabel}) => {
      const manifest = createGkeDeploymentManifest({
        ...defaultManifestOptions,
        adkVersion,
      });

      const versionLabels = Array.from(
        manifest.matchAll(/^\s+app\.kubernetes\.io\/version:\s+"([^"]*)"$/gm),
        (match) => match[1] ?? '',
      );
      expect(versionLabels).toEqual([expectedLabel, expectedLabel]);
      for (const labelValue of versionLabels) {
        expect(labelValue.length).toBeLessThanOrEqual(63);
        expect(labelValue).toMatch(
          /^[A-Za-z0-9]([-A-Za-z0-9_.]*[A-Za-z0-9])?$/,
        );
      }
    },
  );

  it.each(['^', '~', '^~', '...', '---', '___', '+++', '^+._-'])(
    'omits app.kubernetes.io/version labels when sanitizing %j leaves an empty string',
    (adkVersion) => {
      const manifest = createGkeDeploymentManifest({
        ...defaultManifestOptions,
        adkVersion,
      });

      expect(manifest).not.toContain('app.kubernetes.io/version');
      expect(manifest).toContain(
        '  labels:\n' +
          '    app.kubernetes.io/name: "adk-agent"\n' +
          '    app.kubernetes.io/instance: "gke-svc"\n' +
          '    app.kubernetes.io/managed-by: "adk-cli"',
      );
      expect(manifest).toContain(
        '      labels:\n' +
          '        app: "gke-svc"\n' +
          '        app.kubernetes.io/name: "adk-agent"\n' +
          '        app.kubernetes.io/instance: "gke-svc"\n' +
          '        app.kubernetes.io/managed-by: "adk-cli"',
      );
    },
  );

  it.each(GKE_SERVICE_TYPES)(
    'renders Service type %s when configured',
    (serviceType) => {
      const manifest = createGkeDeploymentManifest({
        ...defaultManifestOptions,
        serviceType,
      });

      expect(manifest).toContain(`type: "${serviceType}"`);
    },
  );

  it('omits GOOGLE_CLOUD_LOCATION when region is omitted', () => {
    const manifest = createGkeDeploymentManifest({
      ...defaultManifestOptions,
      region: undefined,
    });

    expect(manifest).toContain('GOOGLE_CLOUD_PROJECT');
    expect(manifest).not.toContain('GOOGLE_CLOUD_LOCATION');
    expect(manifest).not.toContain('undefined');
  });

  it.each([
    '',
    'UpperCaseService',
    'service_with_underscore',
    '-leading-hyphen',
    'trailing-hyphen-',
    'a'.repeat(64),
    'svc\nkind: Pod',
  ])('rejects invalid serviceName %j', (serviceName) => {
    expect(() =>
      createGkeDeploymentManifest({
        ...defaultManifestOptions,
        serviceName,
      }),
    ).toThrow(/Invalid serviceName/);
  });

  it.each([0, -1, 65536, 8080.5, Number.NaN])(
    'rejects invalid port %s',
    (port) => {
      expect(() =>
        createGkeDeploymentManifest({
          ...defaultManifestOptions,
          port,
        }),
      ).toThrow(/Invalid port/);
    },
  );

  function expectInputValidationError(
    fn: () => unknown,
    pattern: RegExp,
  ): void {
    let caught: unknown;
    try {
      fn();
    } catch (error: unknown) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(InputValidationError);
    if (caught instanceof Error) {
      expect(caught.message).toMatch(pattern);
    }
  }

  it('rejects empty project with non-empty string InputValidationError', () => {
    expectInputValidationError(
      () =>
        createGkeDeploymentManifest({
          ...defaultManifestOptions,
          project: '',
        }),
      /project must be a non-empty string/,
    );
  });

  it.each([
    '.',
    '..',
    'proj with spaces',
    'proj\nenv:',
    '--flag',
    '-p',
    'bad/proj',
    'example.com:my-proj',
  ])('rejects invalid project %j', (project) => {
    expectInputValidationError(
      () =>
        createGkeDeploymentManifest({
          ...defaultManifestOptions,
          project,
        }),
      /Invalid project/,
    );
  });

  it.each([
    '.',
    '..',
    'us central1',
    'us-east1\nenv:',
    '--evil',
    '-r',
    'us.east1',
  ])('rejects invalid region %j', (region) => {
    expectInputValidationError(
      () =>
        createGkeDeploymentManifest({
          ...defaultManifestOptions,
          region,
        }),
      /Invalid region/,
    );
  });

  it.each(['', '>=1.0.0', '1.0.0;id', '1.0.0\nkind: Pod'])(
    'rejects invalid adkVersion %j',
    (adkVersion) => {
      expect(() =>
        createGkeDeploymentManifest({
          ...defaultManifestOptions,
          adkVersion,
        }),
      ).toThrow(/Invalid adkVersion/);
    },
  );

  it('rejects an unsupported serviceType at runtime', () => {
    expect(() =>
      Reflect.apply(createGkeDeploymentManifest, undefined, [
        {
          ...defaultManifestOptions,
          serviceType: 'ExternalName',
        },
      ]),
    ).toThrow(/Invalid serviceType/);
  });

  it.each(['', 'gcr.io/proj/svc:tag\nenv:', 'gcr.io/proj/"svc":tag'])(
    'rejects unsafe imageName %j',
    (imageName) => {
      expect(() =>
        createGkeDeploymentManifest({
          ...defaultManifestOptions,
          imageName,
        }),
      ).toThrow(/Invalid imageName/);
    },
  );

  it('emits an Opaque Secret and secretKeyRef env entries without plaintext tokens or token-derived annotations in Deployment', () => {
    const apiToken = 'gke-api-secret-value';
    const a2aToken = 'gke-a2a-secret-value';
    const manifest = createGkeDeploymentManifest({
      ...defaultManifestOptions,
      authToken: apiToken,
      a2aAuthToken: a2aToken,
    });

    expect(manifest).toContain('apiVersion: v1\nkind: Secret');
    expect(manifest).toContain('name: "gke-svc-auth"');
    expect(manifest).toContain('type: Opaque');
    expect(manifest).toContain(
      `  ${AUTH_TOKEN_ENV_VAR}: ${JSON.stringify(Buffer.from(apiToken, 'utf-8').toString('base64'))}`,
    );
    expect(manifest).toContain(
      `  ${A2A_AUTH_TOKEN_ENV_VAR}: ${JSON.stringify(Buffer.from(a2aToken, 'utf-8').toString('base64'))}`,
    );

    const deploymentDoc = manifest.split('---\n')[1] ?? '';
    expect(deploymentDoc).toContain('kind: Deployment');
    expect(deploymentDoc).not.toContain(apiToken);
    expect(deploymentDoc).not.toContain(a2aToken);
    expect(deploymentDoc).not.toContain('adk.google.com/auth-secret-sha256');
    expect(deploymentDoc).not.toContain('annotations:');
    expect(deploymentDoc).toContain(
      `- name: ${AUTH_TOKEN_ENV_VAR}\n` +
        '          valueFrom:\n' +
        '            secretKeyRef:\n' +
        '              name: "gke-svc-auth"\n' +
        `              key: ${AUTH_TOKEN_ENV_VAR}`,
    );
    expect(deploymentDoc).toContain(
      `- name: ${A2A_AUTH_TOKEN_ENV_VAR}\n` +
        '          valueFrom:\n' +
        '            secretKeyRef:\n' +
        '              name: "gke-svc-auth"\n' +
        `              key: ${A2A_AUTH_TOKEN_ENV_VAR}`,
    );
  });

  it('does not expose any token-derived SHA-256 digest in Deployment or Pod metadata', () => {
    const token = 'token-v1';
    const manifest = createGkeDeploymentManifest({
      ...defaultManifestOptions,
      authToken: token,
    });

    const deploymentDoc = manifest.split('---\n')[1] ?? '';
    const tokenDigest = createHash('sha256').update(token).digest('hex');
    const encodedEntriesDigest = createHash('sha256')
      .update(
        JSON.stringify([
          [AUTH_TOKEN_ENV_VAR, Buffer.from(token, 'utf-8').toString('base64')],
        ]),
      )
      .digest('hex');

    expect(deploymentDoc).toContain('kind: Deployment');
    expect(deploymentDoc).not.toContain('adk.google.com/auth-secret-sha256');
    expect(deploymentDoc).not.toContain(tokenDigest);
    expect(deploymentDoc).not.toContain(encodedEntriesDigest);
  });

  it('references authTokenSecretName without generating a Secret', () => {
    const manifest = createGkeDeploymentManifest({
      ...defaultManifestOptions,
      authTokenSecretName: 'operator-managed-secret',
    });

    expect(manifest).not.toContain('kind: Secret');
    expect(manifest).not.toContain('adk.google.com/auth-secret-sha256');
    expect(manifest).toContain(
      `- name: ${AUTH_TOKEN_ENV_VAR}\n` +
        '          valueFrom:\n' +
        '            secretKeyRef:\n' +
        '              name: "operator-managed-secret"\n' +
        `              key: ${AUTH_TOKEN_ENV_VAR}`,
    );
  });

  it('uses a separate -auth-a2a Secret when authTokenSecretName and a2aAuthToken are combined', () => {
    const manifest = createGkeDeploymentManifest({
      ...defaultManifestOptions,
      authTokenSecretName: 'operator-managed-secret',
      a2aAuthToken: 'a2a-only-token',
    });

    expect(manifest).toContain('kind: Secret');
    expect(manifest).toContain('name: "gke-svc-auth-a2a"');
    expect(manifest).toContain(
      'secretKeyRef:\n              name: "operator-managed-secret"\n              key: ADK_AUTH_TOKEN',
    );
    expect(manifest).toContain(
      'secretKeyRef:\n              name: "gke-svc-auth-a2a"\n              key: ADK_A2A_AUTH_TOKEN',
    );
  });

  it('rejects authTokenSecretName colliding with the generated -auth-a2a Secret name', () => {
    expect(() =>
      createGkeDeploymentManifest({
        ...defaultManifestOptions,
        authTokenSecretName: 'gke-svc-auth-a2a',
        a2aAuthToken: 'a2a-only-token',
      }),
    ).toThrow(/collides with authTokenSecretName/);
  });

  it('emits a -auth Secret when only a2aAuthToken is provided', () => {
    const manifest = createGkeDeploymentManifest({
      ...defaultManifestOptions,
      a2aAuthToken: 'solo-a2a-token',
    });

    expect(manifest).toContain('kind: Secret');
    expect(manifest).toContain('name: "gke-svc-auth"');
    expect(manifest).toContain(
      `  ${A2A_AUTH_TOKEN_ENV_VAR}: ${JSON.stringify(Buffer.from('solo-a2a-token', 'utf-8').toString('base64'))}`,
    );
    expect(manifest).not.toContain(AUTH_TOKEN_ENV_VAR);
    expect(manifest).toContain(
      'secretKeyRef:\n              name: "gke-svc-auth"\n              key: ADK_A2A_AUTH_TOKEN',
    );
  });

  it.each([
    {
      label: 'authToken with internal whitespace',
      overrides: {authToken: 'gke-secret with spaces'},
      expectedFlag: '--auth_token',
    },
    {
      label: 'authToken with newline',
      overrides: {authToken: 'gke-secret\nbar'},
      expectedFlag: '--auth_token',
    },
    {
      label: 'authToken with null byte',
      overrides: {authToken: 'gke-secret\x00bar'},
      expectedFlag: '--auth_token',
    },
    {
      label: 'authToken with non-ASCII character',
      overrides: {authToken: 'gke-secret-café'},
      expectedFlag: '--auth_token',
    },
    {
      label: 'a2aAuthToken with internal whitespace',
      overrides: {a2aAuthToken: 'gke-secret with spaces'},
      expectedFlag: '--a2a_auth_token',
    },
    {
      label: 'a2aAuthToken with control character',
      overrides: {a2aAuthToken: 'gke-secret\x7fbar'},
      expectedFlag: '--a2a_auth_token',
    },
    {
      label: 'a2aAuthToken with non-ASCII character',
      overrides: {a2aAuthToken: 'gke-secret-café'},
      expectedFlag: '--a2a_auth_token',
    },
  ])(
    'rejects $label without echoing the raw token',
    ({overrides, expectedFlag}) => {
      let errorMessage = '';
      try {
        createGkeDeploymentManifest({
          ...defaultManifestOptions,
          ...overrides,
        });
      } catch (error: unknown) {
        if (error instanceof Error) {
          errorMessage = error.message;
        }
      }

      expect(errorMessage).toContain(`Invalid ${expectedFlag}`);
      expect(errorMessage).not.toContain('gke-secret');
    },
  );

  it('emits /health readinessProbe and livenessProbe when withUi is false and omits them when withUi is true', () => {
    const apiManifest = createGkeDeploymentManifest({
      ...defaultManifestOptions,
      withUi: false,
    });
    expect(apiManifest).toContain(
      '        readinessProbe:\n          httpGet:\n            path: /health\n            port: 9090',
    );
    expect(apiManifest).toContain(
      '        livenessProbe:\n          httpGet:\n            path: /health\n            port: 9090',
    );

    const webManifest = createGkeDeploymentManifest({
      ...defaultManifestOptions,
      withUi: true,
    });
    expect(webManifest).not.toContain('readinessProbe');
    expect(webManifest).not.toContain('livenessProbe');
  });
  it('emits /health startupProbe with generous cold-start budget when withUi is false and omits it when withUi is true', () => {
    const apiManifest = createGkeDeploymentManifest({
      ...defaultManifestOptions,
      withUi: false,
    });
    expect(apiManifest).toContain(
      '        startupProbe:\n' +
        '          httpGet:\n' +
        '            path: /health\n' +
        '            port: 9090\n' +
        '          periodSeconds: 5\n' +
        '          failureThreshold: 24',
    );

    const webManifest = createGkeDeploymentManifest({
      ...defaultManifestOptions,
      withUi: true,
    });
    expect(webManifest).not.toContain('startupProbe');
  });

  it('trims surrounding whitespace from authToken and a2aAuthToken before base64-encoding Secret data', () => {
    const trimmed = createGkeDeploymentManifest({
      ...defaultManifestOptions,
      authToken: 'gke-trimmed-api',
      a2aAuthToken: 'gke-trimmed-a2a',
    });
    const padded = createGkeDeploymentManifest({
      ...defaultManifestOptions,
      authToken: '  gke-trimmed-api  ',
      a2aAuthToken: '  gke-trimmed-a2a  ',
    });

    expect(padded).toBe(trimmed);
  });
});

describe('deployToGke', () => {
  const resolvedDefaultTempFolder = path.resolve('/tmp/gke-deploy-test');
  const defaultDeployOptions: DeployToGkeOptions = {
    agentPath: '/workspace/agents/my-agent',
    project: 'gke-proj',
    region: 'us-east1',
    clusterName: 'my-gke-cluster',
    serviceName: 'gke-svc',
    appName: 'agent',
    tempFolder: '/tmp/gke-deploy-test',
    port: 9090,
    withUi: false,
    logLevel: 'debug',
    adkVersion: '1.2.0',
    allowOrigins: 'http://localhost:3000,https://my-app.com',
    sessionServiceUri: 'memory://',
    artifactServiceUri: 'gs://gke-bucket',
    memoryServiceUri: 'rag://corpus-1',
  };

  beforeEach(() => {
    vi.clearAllMocks();
    vi.useFakeTimers({toFake: ['Date']});
    vi.setSystemTime(new Date('2026-11-18T22:00:00Z'));

    if (IS_WIN32) {
      vi.stubEnv('PATH', path.join(FAKE_WIN_SDK_ROOT, 'bin'));
      vi.stubEnv('CLOUDSDK_PYTHON', '');
      vi.stubEnv('CLOUDSDK_PYTHON_ARGS', '');
      vi.stubEnv('CLOUDSDK_PYTHON_SITEPACKAGES', '');
    }

    vi.spyOn(AdkLogger.prototype, 'info').mockImplementation(() => {});
    vi.spyOn(AdkLogger.prototype, 'warn').mockImplementation(() => {});
    vi.spyOn(AdkLogger.prototype, 'debug').mockImplementation(() => {});
    vi.spyOn(AdkLogger.prototype, 'error').mockImplementation(() => {});

    (isFile as Mock).mockResolvedValue(false);
    (isFolderExists as Mock).mockResolvedValue(false);
    (fs.lstat as Mock).mockRejectedValue(
      Object.assign(new Error('ENOENT'), {code: 'ENOENT'}),
    );
    (fs.readlink as Mock).mockRejectedValue(
      Object.assign(new Error('EINVAL'), {code: 'EINVAL'}),
    );
    (fs.realpath as Mock).mockImplementation((targetPath: string) =>
      Promise.resolve(path.resolve(targetPath)),
    );
    (fs.stat as Mock).mockImplementation(async (targetPath: string) => {
      if (
        IS_WIN32 &&
        [FAKE_WIN_GCLOUD_CMD, FAKE_WIN_GCLOUD_PY, FAKE_WIN_PYTHON].includes(
          String(targetPath),
        )
      ) {
        return regularFileStat;
      }
      throw Object.assign(new Error('ENOENT'), {code: 'ENOENT'});
    });
    (saveToFile as Mock).mockResolvedValue(undefined);
    (tryToFindFileRecursively as Mock).mockResolvedValue(
      '/workspace/agents/package.json',
    );
    (loadFileData as Mock).mockResolvedValue({
      dependencies: {
        '@google/adk': '^2.5.0',
      },
    });
    disposeAllMock.mockResolvedValue(undefined);

    (AgentLoader as Mock).mockImplementation(function () {
      return {
        listAgents: vi.fn().mockResolvedValue(['agentOne']),
        getAgentFile: vi.fn().mockResolvedValue({
          getFilePath: vi.fn().mockReturnValue('path/to/agentOne.cjs'),
        }),
        disposeAll: disposeAllMock,
      };
    });

    spawnMock.mockImplementation((_cmd: string, args: string[]) => {
      const subArgs = getGcloudSubcommandArgs(args);
      if (
        subArgs[0] === 'config' &&
        subArgs[1] === 'get-value' &&
        subArgs[2] === 'project'
      ) {
        return createSpawnChild({stdout: 'gcloud-default-proj\n'});
      }
      return createSpawnChild();
    });
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it.each([
    {withUi: true, expectedAdkCommand: 'npx adk web'},
    {withUi: false, expectedAdkCommand: 'npx adk api_server'},
  ])(
    'stages files, builds tagged image, writes manifest, fetches credentials, applies deployment, and cleans up when withUi is $withUi',
    async ({withUi, expectedAdkCommand}) => {
      const infoSpy = vi.spyOn(AdkLogger.prototype, 'info');
      const warnSpy = vi.spyOn(AdkLogger.prototype, 'warn');

      await deployToGke({
        ...defaultDeployOptions,
        withUi,
        otelToCloud: true,
        a2a: true,
      });

      expect(fs.cp).toHaveBeenCalledWith(
        'path/to/agentOne.cjs',
        path.join(resolvedDefaultTempFolder, 'agents', 'agent', 'agentOne.cjs'),
      );
      expect(saveToFile).toHaveBeenCalledWith(
        path.join(resolvedDefaultTempFolder, 'package.json'),
        {dependencies: {'@google/adk': '^2.5.0'}},
      );

      const dockerfileSaveCall = (saveToFile as Mock).mock.calls.find(
        (call) =>
          call[0] === path.join(resolvedDefaultTempFolder, 'Dockerfile'),
      );
      expect(dockerfileSaveCall).toBeDefined();
      const dockerfileContent = String(dockerfileSaveCall?.[1] ?? '');
      expect(dockerfileContent).toContain(expectedAdkCommand);
      expect(dockerfileContent).toContain('--port=9090');
      expect(dockerfileContent).toContain(
        'RUN npm install @google/adk-devtools@1.2.0',
      );
      expect(dockerfileContent).toContain(
        "--allow_origins='http://localhost:3000,https://my-app.com'",
      );
      expect(dockerfileContent).toContain("--session_service_uri='memory://'");
      expect(dockerfileContent).toContain(
        "--artifact_service_uri='gs://gke-bucket'",
      );
      expect(dockerfileContent).toContain(
        "--memory_service_uri='rag://corpus-1'",
      );
      expect(dockerfileContent).toContain('--otel_to_cloud');
      expect(dockerfileContent).toContain('--a2a');

      const expectedImage = 'gcr.io/gke-proj/gke-svc:20261118-220000';
      const deploymentYamlPath = path.join(
        resolvedDefaultTempFolder,
        'deployment.yaml',
      );
      const manifestSaveCall = (saveToFile as Mock).mock.calls.find(
        (call) => call[0] === deploymentYamlPath,
      );
      expect(manifestSaveCall).toBeDefined();
      const manifestContent = String(manifestSaveCall?.[1] ?? '');
      expect(manifestContent).toContain(`image: "${expectedImage}"`);
      expect(manifestContent).toContain('type: "ClusterIP"');
      expect(manifestContent).toContain('containerPort: 9090');
      expect(manifestContent).toContain('targetPort: 9090');

      expect(spawnMock).toHaveBeenCalledTimes(3);
      expect(spawnMock.mock.calls[0]).toEqual([
        EXPECTED_GCLOUD_CMD,
        toExpectedGcloudArgs([
          'builds',
          'submit',
          '--tag',
          expectedImage,
          '--project',
          'gke-proj',
          '--verbosity',
          'debug',
          resolvedDefaultTempFolder,
        ]),
        expect.objectContaining({stdio: 'inherit', shell: false}),
      ]);
      expect(spawnMock.mock.calls[1]).toEqual([
        EXPECTED_GCLOUD_CMD,
        toExpectedGcloudArgs([
          'container',
          'clusters',
          'get-credentials',
          'my-gke-cluster',
          '--region',
          'us-east1',
          '--project',
          'gke-proj',
        ]),
        expect.objectContaining({stdio: 'inherit', shell: false}),
      ]);
      expect(spawnMock.mock.calls[2]).toEqual([
        'kubectl',
        ['apply', '-f', deploymentYamlPath],
        expect.objectContaining({stdio: 'inherit', shell: false}),
      ]);

      if (withUi) {
        expect(warnSpy).toHaveBeenCalledWith(
          expect.stringContaining('ADK Web is for development purposes'),
        );
      } else {
        expect(warnSpy).not.toHaveBeenCalledWith(
          expect.stringContaining('ADK Web is for development purposes'),
        );
      }
      expect(warnSpy).toHaveBeenCalledWith(
        expect.stringContaining('WITHOUT authentication'),
      );
      expect(infoSpy).toHaveBeenCalledWith(
        expect.stringContaining('kubectl port-forward svc/gke-svc 9090:80'),
      );

      expect(fs.rm).toHaveBeenCalledWith(resolvedDefaultTempFolder, {
        recursive: true,
        force: true,
      });
      expect(disposeAllMock).toHaveBeenCalledTimes(1);
    },
  );

  it('preserves raw adkVersion in Dockerfile while sanitizing app.kubernetes.io/version in deployment.yaml', async () => {
    await deployToGke({
      ...defaultDeployOptions,
      adkVersion: '^2.4.0+build.1',
    });

    const dockerfileSaveCall = (saveToFile as Mock).mock.calls.find(
      (call) => call[0] === path.join(resolvedDefaultTempFolder, 'Dockerfile'),
    );
    expect(String(dockerfileSaveCall?.[1] ?? '')).toContain(
      'RUN npm install @google/adk-devtools@^2.4.0+build.1',
    );

    const manifestSaveCall = (saveToFile as Mock).mock.calls.find(
      (call) =>
        call[0] === path.join(resolvedDefaultTempFolder, 'deployment.yaml'),
    );
    const manifestContent = String(manifestSaveCall?.[1] ?? '');
    const versionLabels = Array.from(
      manifestContent.matchAll(
        /^\s+app\.kubernetes\.io\/version:\s+"([^"]*)"$/gm,
      ),
      (match) => match[1] ?? '',
    );
    expect(versionLabels).toEqual(['2.4.0_build.1', '2.4.0_build.1']);
  });

  it('omits --region and GOOGLE_CLOUD_LOCATION cleanly when region is omitted', async () => {
    const infoSpy = vi.spyOn(AdkLogger.prototype, 'info');

    await deployToGke({
      ...defaultDeployOptions,
      region: undefined,
      serviceType: 'LoadBalancer',
    });

    expect(infoSpy).not.toHaveBeenCalledWith(
      expect.stringContaining('kubectl port-forward'),
    );

    for (const [, content] of (saveToFile as Mock).mock.calls) {
      if (typeof content === 'string') {
        expect(content).not.toContain('GOOGLE_CLOUD_LOCATION');
        expect(content).not.toContain('undefined');
      }
    }

    expect(spawnMock.mock.calls[1]).toEqual([
      EXPECTED_GCLOUD_CMD,
      toExpectedGcloudArgs([
        'container',
        'clusters',
        'get-credentials',
        'my-gke-cluster',
        '--project',
        'gke-proj',
      ]),
      expect.objectContaining({stdio: 'inherit', shell: false}),
    ]);

    for (const [, args] of spawnMock.mock.calls) {
      for (const arg of args) {
        expect(typeof arg).toBe('string');
        expect(arg.length).toBeGreaterThan(0);
        expect(arg).not.toBe('undefined');
      }
    }
  });

  it('strips trailing slashes from agentPath before deriving appName', async () => {
    await deployToGke({
      ...defaultDeployOptions,
      agentPath: '/workspace/agents/support-bot///',
      appName: undefined,
    });

    expect(fs.cp).toHaveBeenCalledWith(
      'path/to/agentOne.cjs',
      path.join(
        resolvedDefaultTempFolder,
        'agents',
        'support-bot',
        'agentOne.cjs',
      ),
    );
    const dockerfileSaveCall = (saveToFile as Mock).mock.calls.find(
      (call) => call[0] === path.join(resolvedDefaultTempFolder, 'Dockerfile'),
    );
    expect(String(dockerfileSaveCall?.[1] ?? '')).toContain(
      '/app/agents/support-bot',
    );
  });

  it('derives appName from file stem when agentPath points to an agent file', async () => {
    (isFile as Mock).mockResolvedValue(true);

    await deployToGke({
      ...defaultDeployOptions,
      agentPath: '/workspace/agents/weather-agent.ts',
      appName: undefined,
    });

    expect(tryToFindFileRecursively).toHaveBeenCalledWith(
      '/workspace/agents',
      'package.json',
      3,
    );
    expect(fs.cp).toHaveBeenCalledWith(
      'path/to/agentOne.cjs',
      path.join(
        resolvedDefaultTempFolder,
        'agents',
        'weather-agent',
        'agentOne.cjs',
      ),
    );
  });

  it('resolves project from gcloud config when project option is omitted', async () => {
    const infoSpy = vi.spyOn(AdkLogger.prototype, 'info');

    await deployToGke({
      ...defaultDeployOptions,
      project: undefined,
    });

    expect(spawnMock).toHaveBeenCalledWith(
      EXPECTED_GCLOUD_CMD,
      toExpectedGcloudArgs(['config', 'get-value', 'project']),
      expect.objectContaining({stdio: ['ignore', 'pipe', 'pipe']}),
    );
    expect(infoSpy).toHaveBeenCalledWith(
      expect.stringContaining('gcloud-default-proj'),
    );
    expect(
      getGcloudSubcommandArgs(spawnMock.mock.calls[1]?.[1] ?? []),
    ).toContain('gcr.io/gcloud-default-proj/gke-svc:20261118-220000');
    expect(getGcloudSubcommandArgs(spawnMock.mock.calls[2]?.[1] ?? [])).toEqual(
      [
        'container',
        'clusters',
        'get-credentials',
        'my-gke-cluster',
        '--region',
        'us-east1',
        '--project',
        'gcloud-default-proj',
      ],
    );
  });

  it('throws before creating tempFolder when gcloud config project is unset', async () => {
    spawnMock.mockImplementation(() => createSpawnChild({stdout: '(unset)\n'}));

    await expect(
      deployToGke({
        ...defaultDeployOptions,
        project: '',
        tempFolder: undefined,
      }),
    ).rejects.toThrow(/Project is not specified/);

    expect(createTempDir).not.toHaveBeenCalled();
    expect(fs.mkdir).not.toHaveBeenCalled();
    expect(fs.rm).not.toHaveBeenCalled();
  });

  it('propagates gcloud config get-value project command failure without creating tempFolder', async () => {
    spawnMock.mockImplementation(() =>
      createSpawnChild({emitError: new Error('gcloud unavailable')}),
    );

    await expect(
      deployToGke({
        ...defaultDeployOptions,
        project: undefined,
        tempFolder: undefined,
      }),
    ).rejects.toThrow('gcloud unavailable');

    expect(createTempDir).not.toHaveBeenCalled();
    expect(fs.rm).not.toHaveBeenCalled();
  });

  it.each([
    {
      label: 'empty clusterName',
      overrides: {clusterName: ''},
      expectedError: /Invalid clusterName/,
    },
    {
      label: 'flag-like clusterName',
      overrides: {clusterName: '--zone=evil'},
      expectedError: /Invalid clusterName/,
    },
    {
      label: 'invalid serviceName',
      overrides: {serviceName: 'Bad_Service'},
      expectedError: /Invalid serviceName/,
    },
    {
      label: 'invalid port',
      overrides: {port: 70000},
      expectedError: /Invalid port/,
    },
    {
      label: 'invalid project',
      overrides: {project: 'proj\nRUN id'},
      expectedError: /Invalid project/,
    },
    {
      label: 'flag-like project',
      overrides: {project: '--project-flag'},
      expectedError: /Invalid project/,
    },
    {
      label: 'short-flag project',
      overrides: {project: '-p'},
      expectedError: /Invalid project/,
    },
    {
      label: 'colon-scoped project',
      overrides: {project: 'example.com:my-proj'},
      expectedError: /Invalid project/,
    },
    {
      label: 'invalid region',
      overrides: {region: 'us-east1\nRUN id'},
      expectedError: /Invalid region/,
    },
    {
      label: 'flag-like region',
      overrides: {region: '--region-flag'},
      expectedError: /Invalid region/,
    },
    {
      label: 'short-flag region',
      overrides: {region: '-r'},
      expectedError: /Invalid region/,
    },
    {
      label: 'dotted region',
      overrides: {region: 'us.east1'},
      expectedError: /Invalid region/,
    },
    {
      label: 'invalid appName',
      overrides: {appName: 'bad app\nRUN id'},
      expectedError: /Invalid appName/,
    },
    {
      label: 'invalid adkVersion',
      overrides: {adkVersion: '1.0.0;id'},
      expectedError: /Invalid adkVersion/,
    },
    {
      label: 'newline in logLevel',
      overrides: {logLevel: 'info\nRUN id'},
      expectedError: /Invalid logLevel/,
    },
  ])(
    'validates $label before creating tempFolder or spawning commands',
    async ({overrides, expectedError}) => {
      await expect(
        deployToGke({
          ...defaultDeployOptions,
          tempFolder: undefined,
          ...overrides,
        }),
      ).rejects.toThrow(expectedError);

      expect(createTempDir).not.toHaveBeenCalled();
      expect(fs.mkdir).not.toHaveBeenCalled();
      expect(spawnMock).not.toHaveBeenCalled();
    },
  );

  it.each([undefined, '', '--evil', '--zone=evil', 'cluster with spaces'])(
    'rejects invalid clusterName %j without mentioning Dockerfile in the error message',
    async (clusterName) => {
      const promise: Promise<void> = Reflect.apply(deployToGke, undefined, [
        {
          ...defaultDeployOptions,
          tempFolder: undefined,
          clusterName,
        },
      ]);

      await Promise.all([
        expect(promise).rejects.toThrow(/Invalid clusterName/),
        expect(promise).rejects.not.toThrow(/Dockerfile/i),
      ]);
      expect(createTempDir).not.toHaveBeenCalled();
      expect(spawnMock).not.toHaveBeenCalled();
    },
  );

  it('creates a private temp directory with gke_deploy_src prefix when tempFolder is omitted', async () => {
    const generatedDir = '/tmp/gke_deploy_src-xyz987';
    (createTempDir as Mock).mockResolvedValue(generatedDir);

    await deployToGke({
      ...defaultDeployOptions,
      tempFolder: undefined,
    });

    expect(createTempDir).toHaveBeenCalledWith('gke_deploy_src');
    expect(isFolderExists).not.toHaveBeenCalled();
    expect(
      getGcloudSubcommandArgs(spawnMock.mock.calls[0]?.[1] ?? []),
    ).toContain(generatedDir);
    expect(fs.rm).toHaveBeenCalledTimes(1);
    expect(fs.rm).toHaveBeenCalledWith(generatedDir, {
      recursive: true,
      force: true,
    });
  });

  it('removes a pre-existing caller tempFolder before staging and cleans it up in finally', async () => {
    (isFolderExists as Mock).mockResolvedValue(true);

    await deployToGke(defaultDeployOptions);

    expect(fs.rm).toHaveBeenCalledTimes(2);
    expect(fs.rm).toHaveBeenNthCalledWith(1, resolvedDefaultTempFolder, {
      recursive: true,
      force: true,
    });
    expect(fs.rm).toHaveBeenNthCalledWith(2, resolvedDefaultTempFolder, {
      recursive: true,
      force: true,
    });
  });

  it.each([
    {failCallIndex: 0, stepName: 'gcloud builds submit'},
    {failCallIndex: 1, stepName: 'gcloud container clusters get-credentials'},
    {failCallIndex: 2, stepName: 'kubectl apply'},
  ])(
    'cleans up tempFolder and disposes AgentLoader when $stepName fails',
    async ({failCallIndex}) => {
      let callCount = 0;
      spawnMock.mockImplementation(() => {
        const currentIndex = callCount++;
        return createSpawnChild({
          exitCode: currentIndex === failCallIndex ? 1 : 0,
        });
      });

      await expect(deployToGke(defaultDeployOptions)).rejects.toThrow(
        'Command failed with exit code 1',
      );

      expect(fs.rm).toHaveBeenCalledWith(resolvedDefaultTempFolder, {
        recursive: true,
        force: true,
      });
      expect(disposeAllMock).toHaveBeenCalledTimes(1);
    },
  );

  it.each([
    {label: 'dot appName', overrides: {appName: '.'}},
    {label: 'dot-dot appName', overrides: {appName: '..'}},
    {label: 'path traversal appName', overrides: {appName: '../evil'}},
    {
      label: 'dot-dot derived from agentPath',
      overrides: {agentPath: '..', appName: undefined},
    },
  ])(
    'rejects $label with InputValidationError before staging',
    async ({overrides}) => {
      await expect(
        deployToGke({
          ...defaultDeployOptions,
          tempFolder: undefined,
          ...overrides,
        }),
      ).rejects.toBeInstanceOf(InputValidationError);

      expect(AgentLoader).not.toHaveBeenCalled();
      expect(createTempDir).not.toHaveBeenCalled();
      expect(fs.mkdir).not.toHaveBeenCalled();
      expect(spawnMock).not.toHaveBeenCalled();
    },
  );

  it.each([
    {
      label: 'dot project',
      overrides: {project: '.'},
      expectedError: /Invalid project/,
    },
    {
      label: 'dot-dot project',
      overrides: {project: '..'},
      expectedError: /Invalid project/,
    },
    {
      label: 'dot region',
      overrides: {region: '.'},
      expectedError: /Invalid region/,
    },
    {
      label: 'dot-dot region',
      overrides: {region: '..'},
      expectedError: /Invalid region/,
    },
  ])(
    'rejects $label before creating tempFolder or spawning commands',
    async ({overrides, expectedError}) => {
      await expect(
        deployToGke({
          ...defaultDeployOptions,
          tempFolder: undefined,
          ...overrides,
        }),
      ).rejects.toThrow(expectedError);

      expect(AgentLoader).not.toHaveBeenCalled();
      expect(createTempDir).not.toHaveBeenCalled();
      expect(fs.mkdir).not.toHaveBeenCalled();
      expect(spawnMock).not.toHaveBeenCalled();
    },
  );

  it.each([
    {label: 'flag-like', stdout: '--evil-flag\n'},
    {label: 'colon-scoped', stdout: 'example.com:my-proj\n'},
  ])(
    'rejects $label gcloud config project before creating tempFolder or staging',
    async ({stdout}) => {
      spawnMock.mockImplementation((_cmd: string, args: string[]) => {
        const subArgs = getGcloudSubcommandArgs(args);
        if (
          subArgs[0] === 'config' &&
          subArgs[1] === 'get-value' &&
          subArgs[2] === 'project'
        ) {
          return createSpawnChild({stdout});
        }
        return createSpawnChild();
      });

      const rejection = deployToGke({
        ...defaultDeployOptions,
        project: undefined,
        tempFolder: undefined,
      });
      await expect(rejection).rejects.toBeInstanceOf(InputValidationError);
      await expect(rejection).rejects.toThrow(/Invalid project/);

      expect(AgentLoader).not.toHaveBeenCalled();
      expect(createTempDir).not.toHaveBeenCalled();
      expect(fs.mkdir).not.toHaveBeenCalled();
      expect(spawnMock).toHaveBeenCalledTimes(1);
    },
  );

  it.each([
    {serviceType: 'LoadBalancer' as const, shouldWarn: true},
    {serviceType: 'NodePort' as const, shouldWarn: true},
    {serviceType: 'ClusterIP' as const, shouldWarn: false},
  ])(
    'unauthenticated $serviceType deploy sets API warning=$shouldWarn',
    async ({serviceType, shouldWarn}) => {
      const warnSpy = vi.spyOn(AdkLogger.prototype, 'warn');

      await deployToGke({
        ...defaultDeployOptions,
        serviceType,
      });

      if (shouldWarn) {
        expect(warnSpy).toHaveBeenCalledWith(
          expect.stringContaining('WITHOUT API authentication'),
        );
      } else {
        expect(warnSpy).not.toHaveBeenCalledWith(
          expect.stringContaining('WITHOUT API authentication'),
        );
      }
    },
  );

  it.each([
    {label: 'authToken', overrides: {authToken: 'gke-api-token'}},
    {
      label: 'authTokenSecretName',
      overrides: {authTokenSecretName: 'existing-k8s-secret'},
    },
  ])(
    'suppresses the exposed-service SECURITY WARNING on LoadBalancer when $label is set',
    async ({overrides}) => {
      const warnSpy = vi.spyOn(AdkLogger.prototype, 'warn');

      await deployToGke({
        ...defaultDeployOptions,
        serviceType: 'LoadBalancer',
        ...overrides,
      });

      expect(warnSpy).not.toHaveBeenCalledWith(
        expect.stringContaining('WITHOUT API authentication'),
      );
    },
  );

  it.each([
    {
      label: 'empty authToken',
      overrides: {authToken: ''},
      expectedFlag: '--auth_token',
      expectedReason: /token must not be empty or whitespace-only/,
    },
    {
      label: 'whitespace-only authToken',
      overrides: {authToken: '  \t '},
      expectedFlag: '--auth_token',
      expectedReason: /token must not be empty or whitespace-only/,
    },
    {
      label: 'authToken with internal whitespace',
      overrides: {authToken: 'gke-tok with spaces'},
      expectedFlag: '--auth_token',
      expectedReason: /printable non-whitespace ASCII/,
    },
    {
      label: 'authToken with newline',
      overrides: {authToken: 'gke-tok\nbar'},
      expectedFlag: '--auth_token',
      expectedReason: /newlines or control characters/,
    },
    {
      label: 'authToken with null byte',
      overrides: {authToken: 'gke-tok\x00bar'},
      expectedFlag: '--auth_token',
      expectedReason: /newlines or control characters/,
    },
    {
      label: 'authToken with non-ASCII character',
      overrides: {authToken: 'gke-tok-café'},
      expectedFlag: '--auth_token',
      expectedReason: /printable non-whitespace ASCII/,
    },
    {
      label: 'empty a2aAuthToken',
      overrides: {a2aAuthToken: ''},
      expectedFlag: '--a2a_auth_token',
      expectedReason: /token must not be empty or whitespace-only/,
    },
    {
      label: 'whitespace-only a2aAuthToken',
      overrides: {a2aAuthToken: '   '},
      expectedFlag: '--a2a_auth_token',
      expectedReason: /token must not be empty or whitespace-only/,
    },
    {
      label: 'a2aAuthToken with internal whitespace',
      overrides: {a2aAuthToken: 'gke-tok with spaces'},
      expectedFlag: '--a2a_auth_token',
      expectedReason: /printable non-whitespace ASCII/,
    },
    {
      label: 'a2aAuthToken with control character',
      overrides: {a2aAuthToken: 'gke-tok\x00bar'},
      expectedFlag: '--a2a_auth_token',
      expectedReason: /newlines or control characters/,
    },
    {
      label: 'a2aAuthToken with non-ASCII character',
      overrides: {a2aAuthToken: 'gke-tok-café'},
      expectedFlag: '--a2a_auth_token',
      expectedReason: /printable non-whitespace ASCII/,
    },
  ])(
    'rejects $label immediately without echoing the raw token',
    async ({overrides, expectedFlag, expectedReason}) => {
      let errorMessage = '';
      try {
        await deployToGke({
          ...defaultDeployOptions,
          tempFolder: undefined,
          ...overrides,
        });
      } catch (error: unknown) {
        if (error instanceof Error) {
          errorMessage = error.message;
        }
      }

      expect(errorMessage).toContain(`Invalid ${expectedFlag}`);
      expect(errorMessage).toMatch(expectedReason);
      expect(errorMessage).not.toContain('gke-tok');

      expect(createTempDir).not.toHaveBeenCalled();
      expect(spawnMock).not.toHaveBeenCalled();
    },
  );

  it('rejects specifying both authToken and authTokenSecretName before staging', async () => {
    await expect(
      deployToGke({
        ...defaultDeployOptions,
        tempFolder: undefined,
        authToken: 'tok-1',
        authTokenSecretName: 'existing-secret',
      }),
    ).rejects.toThrow(
      /Cannot specify both --auth_token and --auth_token_secret_name/,
    );

    expect(createTempDir).not.toHaveBeenCalled();
    expect(spawnMock).not.toHaveBeenCalled();
  });

  it.each(['', 'UPPER_SECRET', '-bad', 'bad..secret', 'a'.repeat(254)])(
    'rejects invalid authTokenSecretName %j before staging',
    async (authTokenSecretName) => {
      await expect(
        deployToGke({
          ...defaultDeployOptions,
          tempFolder: undefined,
          authTokenSecretName,
        }),
      ).rejects.toThrow(/Invalid authTokenSecretName/);

      expect(createTempDir).not.toHaveBeenCalled();
      expect(spawnMock).not.toHaveBeenCalled();
    },
  );

  it('writes deployment.yaml with mode 0o600 and embeds authToken only in a Secret, never the Dockerfile', async () => {
    const warnSpy = vi.spyOn(AdkLogger.prototype, 'warn');
    const apiToken = 'gke-deploy-token';

    await deployToGke({
      ...defaultDeployOptions,
      a2a: true,
      authToken: apiToken,
      enableDevRoutes: true,
    });

    const dockerfileSaveCall = (saveToFile as Mock).mock.calls.find(
      (call) => call[0] === path.join(resolvedDefaultTempFolder, 'Dockerfile'),
    );
    const dockerfile = String(dockerfileSaveCall?.[1] ?? '');
    expect(dockerfile).not.toContain(apiToken);
    expect(dockerfile).toContain('--enable_dev_routes');

    const deploymentYamlPath = path.join(
      resolvedDefaultTempFolder,
      'deployment.yaml',
    );
    expect(saveToFile).toHaveBeenCalledWith(
      deploymentYamlPath,
      expect.stringContaining('kind: Secret'),
      {mode: 0o600},
    );
    expect(warnSpy).not.toHaveBeenCalledWith(
      expect.stringContaining('WITHOUT authentication'),
    );
  });

  it('deploys with authTokenSecretName without emitting a Secret or A2A warning', async () => {
    const warnSpy = vi.spyOn(AdkLogger.prototype, 'warn');

    await deployToGke({
      ...defaultDeployOptions,
      a2a: true,
      authTokenSecretName: 'existing-k8s-secret',
    });

    const deploymentYamlPath = path.join(
      resolvedDefaultTempFolder,
      'deployment.yaml',
    );
    const manifestCall = (saveToFile as Mock).mock.calls.find(
      (call) => call[0] === deploymentYamlPath,
    );
    const manifest = String(manifestCall?.[1] ?? '');
    expect(manifest).not.toContain('kind: Secret');
    expect(manifest).toContain('name: "existing-k8s-secret"');
    expect(manifestCall?.[2]).toEqual({mode: 0o600});
    expect(warnSpy).not.toHaveBeenCalledWith(
      expect.stringContaining('WITHOUT authentication'),
    );
  });

  it('emits the shared Web UI warning via logger when withUi is true', async () => {
    const warnSpy = vi.spyOn(AdkLogger.prototype, 'warn');

    await deployToGke({...defaultDeployOptions, withUi: true});

    expect(warnSpy).toHaveBeenCalledWith(WITH_UI_WARNING_MESSAGE);
  });

  it('creates tempFolder with 0o700 permissions and logs rollout restart guidance when auth Secrets are configured', async () => {
    const infoSpy = vi.spyOn(AdkLogger.prototype, 'info');

    await deployToGke({
      ...defaultDeployOptions,
      authToken: 'gke-api-token',
    });

    expect(fs.mkdir).toHaveBeenCalledWith(resolvedDefaultTempFolder, {
      recursive: true,
      mode: 0o700,
    });
    expect(fs.chmod).toHaveBeenCalledWith(resolvedDefaultTempFolder, 0o700);
    expect(infoSpy).toHaveBeenCalledWith(
      expect.stringContaining('kubectl rollout restart deployment/gke-svc'),
    );
  });

  describe('tempFolder safety guard', () => {
    it.each([
      {
        label: 'current working directory',
        agentPath: '/workspace/agents/my-agent',
        isAgentFile: false,
        tempFolder: process.cwd(),
      },
      {
        label: 'agentDir when agentPath is a file',
        agentPath: '/workspace/agents/agent.ts',
        isAgentFile: true,
        tempFolder: '/workspace/agents',
      },
      {
        label: 'agentDir when agentPath is a directory with trailing slash',
        agentPath: '/workspace/agents/my-agent/',
        isAgentFile: false,
        tempFolder: '/workspace/agents/my-agent',
      },
      {
        label: 'empty string resolving to cwd',
        agentPath: '/workspace/agents/my-agent',
        isAgentFile: false,
        tempFolder: '',
      },
    ])(
      'rejects unsafe --temp_folder ($label) before AgentLoader or fs.rm',
      async ({agentPath, isAgentFile, tempFolder}) => {
        (isFile as Mock).mockResolvedValue(isAgentFile);
        (isFolderExists as Mock).mockResolvedValue(true);

        await expect(
          deployToGke({
            ...defaultDeployOptions,
            agentPath,
            appName: 'my-agent',
            tempFolder,
          }),
        ).rejects.toBeInstanceOf(InputValidationError);

        expect(AgentLoader).not.toHaveBeenCalled();
        expect(createTempDir).not.toHaveBeenCalled();
        expect(isFolderExists).not.toHaveBeenCalled();
        expect(fs.rm).not.toHaveBeenCalled();
        expect(spawnMock).not.toHaveBeenCalled();
      },
    );

    it('accepts a normal staging directory inside os.tmpdir()', async () => {
      const tempFolder = path.join(os.tmpdir(), 'adk-gke-safe-staging');
      (isFolderExists as Mock).mockResolvedValue(true);

      await deployToGke({
        ...defaultDeployOptions,
        agentPath: '/workspace/agents/my-agent',
        appName: 'my-agent',
        tempFolder,
      });

      expect(spawnMock).toHaveBeenCalled();
      expect(fs.rm).toHaveBeenCalledWith(tempFolder, {
        recursive: true,
        force: true,
      });
    });

    it('rejects a symlink --temp_folder target across all platforms before AgentLoader, isFolderExists, or fs.rm', async () => {
      const symlinkStat = Object.assign(statSync(process.execPath), {
        isDirectory: () => false,
        isSymbolicLink: () => true,
      });
      const linkPath = path.resolve(
        os.tmpdir(),
        'adk-gke-symlink-guard',
        'link',
      );
      (fs.lstat as Mock).mockImplementation(async (targetPath) => {
        if (String(targetPath) === linkPath) {
          return symlinkStat;
        }
        return statSync(os.tmpdir());
      });

      await expect(
        deployToGke({
          ...defaultDeployOptions,
          agentPath: '/workspace/agents/my-agent',
          appName: 'my-agent',
          tempFolder: linkPath,
        }),
      ).rejects.toThrow(/existing non-directory file/);

      expect(AgentLoader).not.toHaveBeenCalled();
      expect(isFolderExists).not.toHaveBeenCalled();
      expect(fs.rm).not.toHaveBeenCalled();
      expect(fs.mkdir).not.toHaveBeenCalled();
      expect(spawnMock).not.toHaveBeenCalled();
    });

    it.skipIf(process.platform === 'win32').each([
      {label: 'symlink/..', suffix: '..'},
      {label: 'symlink/../target', suffix: `..${path.sep}target`},
    ])(
      'rejects $label on POSIX before AgentLoader, isFolderExists, or fs.rm',
      async ({suffix}) => {
        const dirStat = statSync(os.tmpdir());
        const symlinkStat = Object.assign(statSync(process.execPath), {
          isDirectory: () => false,
          isSymbolicLink: () => true,
        });
        const stagingRoot = path.resolve(os.tmpdir(), 'adk-gke-symlink-guard');
        const linkPath = path.join(stagingRoot, 'link');
        const victimRoot = path.resolve(os.tmpdir(), 'adk-gke-victim');
        const victimProject = path.join(victimRoot, 'project');
        (fs.lstat as Mock).mockImplementation(async (targetPath) => {
          if (String(targetPath) === linkPath) {
            return symlinkStat;
          }
          return dirStat;
        });
        (fs.readlink as Mock).mockImplementation(async (targetPath) => {
          if (String(targetPath) === linkPath) {
            return victimProject;
          }
          throw Object.assign(new Error('EINVAL'), {code: 'EINVAL'});
        });
        (fs.realpath as Mock).mockImplementation(async (targetPath) => {
          const str = String(targetPath);
          if (str === `${linkPath}${path.sep}..`) {
            return victimRoot;
          }
          if (str === `${linkPath}${path.sep}..${path.sep}target`) {
            return path.join(victimRoot, 'target');
          }
          if (str === linkPath) {
            return victimProject;
          }
          return path.resolve(str);
        });

        await expect(
          deployToGke({
            ...defaultDeployOptions,
            agentPath: '/workspace/agents/my-agent',
            appName: 'my-agent',
            tempFolder: `${linkPath}${path.sep}${suffix}`,
          }),
        ).rejects.toThrow(/symbolic link/);

        expect(AgentLoader).not.toHaveBeenCalled();
        expect(isFolderExists).not.toHaveBeenCalled();
        expect(fs.rm).not.toHaveBeenCalled();
        expect(fs.mkdir).not.toHaveBeenCalled();
        expect(spawnMock).not.toHaveBeenCalled();
      },
    );

    it('passes the resolved tempFolder path to isFolderExists, fs.rm, fs.mkdir, gcloud, and finally when .. collapses safely', async () => {
      const dirStat = statSync(os.tmpdir());
      const safeStaging = path.resolve(os.tmpdir(), 'adk-gke-safe-dotdot');
      const rawTempFolder = `${safeStaging}${path.sep}sub${path.sep}..`;
      (fs.lstat as Mock).mockResolvedValue(dirStat);
      (isFolderExists as Mock).mockResolvedValue(true);

      await deployToGke({
        ...defaultDeployOptions,
        agentPath: '/workspace/agents/my-agent',
        appName: 'my-agent',
        tempFolder: rawTempFolder,
      });

      expect(isFolderExists).toHaveBeenCalledWith(safeStaging);
      expect(fs.rm).toHaveBeenNthCalledWith(1, safeStaging, {
        recursive: true,
        force: true,
      });
      expect(fs.mkdir).toHaveBeenCalledWith(safeStaging, {
        recursive: true,
        mode: 0o700,
      });
      expect(fs.chmod).toHaveBeenCalledWith(safeStaging, 0o700);
      expect(
        getGcloudSubcommandArgs(spawnMock.mock.calls[0]?.[1] ?? []),
      ).toContain(safeStaging);
      expect(fs.rm).toHaveBeenNthCalledWith(2, safeStaging, {
        recursive: true,
        force: true,
      });
    });
  });
});
