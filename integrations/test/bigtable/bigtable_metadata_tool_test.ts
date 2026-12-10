/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  Context,
  type GoogleOAuthCredentials,
  InvocationContext,
  LlmAgent,
  PluginManager,
  createSession,
  logger,
} from '@google/adk';
import {
  getBigtableInstanceInfo,
  getBigtableTableInfo,
  listBigtableInstances,
  listBigtableTables,
} from '@google/adk-integrations';
import {afterEach, describe, expect, it, vi} from 'vitest';
import {
  getBigtableInstanceInfoParameters,
  getBigtableTableInfoParameters,
  listBigtableInstancesParameters,
  listBigtableTablesParameters,
} from '../../src/bigtable/metadata_tool.js';

import {
  BigtableAdminClient,
  type GetBigtableClientOptions,
  type InternalGetBigtableClientOptions,
  getBigtableAdminClient,
} from '../../src/bigtable/client.js';

const realListInstances = BigtableAdminClient.prototype.listInstances;
const realGetInstanceInfo = BigtableAdminClient.prototype.getInstanceInfo;
const realListTables = BigtableAdminClient.prototype.listTables;
const realGetTableInfo = BigtableAdminClient.prototype.getTableInfo;
const realAdminClose = BigtableAdminClient.prototype.close;

function createMockToolContext(abortSignal?: AbortSignal): Context {
  const session = createSession({
    id: 'session-bigtable-metadata',
    appName: 'bigtableMetadataApp',
    userId: 'bigtableUser',
  });
  const agent = new LlmAgent({
    name: 'bigtableMetadataAgent',
    model: 'gemini-flash-latest',
  });
  const invocationContext = new InvocationContext({
    invocationId: 'inv-bigtable-metadata',
    agent,
    session,
    pluginManager: new PluginManager(),
    abortSignal,
  });
  return new Context({invocationContext, functionCallId: 'fc-1'});
}

function createAdminClientWithSdk(
  options: GetBigtableClientOptions,
  sdkLoader: () => Promise<unknown>,
): BigtableAdminClient {
  const internalOptions: InternalGetBigtableClientOptions = {
    ...options,
    sdkLoader,
  };
  return getBigtableAdminClient(internalOptions);
}

interface FakeAdminSdkOptions {
  getInstances?: () => Promise<unknown>;
  getMetadata?: () => Promise<unknown>;
  getTables?: () => Promise<unknown>;
  getFamilies?: () => Promise<unknown>;
  closeImpl?: () => Promise<void>;
}

function setupFakeAdminSdk(options: FakeAdminSdkOptions) {
  const closeSpy = vi.fn(options.closeImpl ?? (async () => {}));
  const capturedInstanceIds: string[] = [];
  const capturedTableIds: string[] = [];

  const fakeModule = {
    Bigtable: class {
      getInstances =
        options.getInstances ?? (async () => [[], [], {failedLocations: []}]);
      instance(instanceId: string) {
        capturedInstanceIds.push(instanceId);
        return {
          id: instanceId,
          name: `projects/test-project/instances/${instanceId}`,
          getMetadata:
            options.getMetadata ??
            (async () => [
              {
                name: `projects/test-project/instances/${instanceId}`,
                displayName: 'Test Instance',
                state: 1,
                type: 1,
                labels: {env: 'test'},
              },
            ]),
          getTables: options.getTables ?? (async () => [[]]),
          table(tableId: string) {
            capturedTableIds.push(tableId);
            return {
              id: tableId,
              name: `projects/test-project/instances/${instanceId}/tables/${tableId}`,
              getFamilies: options.getFamilies ?? (async () => [[], {}]),
            };
          },
        };
      }
      close = closeSpy;
    },
  };

  const delegates = new WeakMap<BigtableAdminClient, BigtableAdminClient>();
  const getDelegate = (client: BigtableAdminClient): BigtableAdminClient => {
    let delegate = delegates.get(client);
    if (!delegate) {
      delegate = createAdminClientWithSdk(
        {
          projectId: client.projectId,
          credentials: client.credentials,
          userAgent: client.userAgent,
        },
        async () => fakeModule,
      );
      delegates.set(client, delegate);
    }
    return delegate;
  };

  vi.spyOn(BigtableAdminClient.prototype, 'listInstances').mockImplementation(
    function (this: BigtableAdminClient, opts) {
      return realListInstances.call(getDelegate(this), opts);
    },
  );
  vi.spyOn(BigtableAdminClient.prototype, 'getInstanceInfo').mockImplementation(
    function (this: BigtableAdminClient, instanceId, opts) {
      return realGetInstanceInfo.call(getDelegate(this), instanceId, opts);
    },
  );
  vi.spyOn(BigtableAdminClient.prototype, 'listTables').mockImplementation(
    function (this: BigtableAdminClient, instanceId, opts) {
      return realListTables.call(getDelegate(this), instanceId, opts);
    },
  );
  vi.spyOn(BigtableAdminClient.prototype, 'getTableInfo').mockImplementation(
    function (this: BigtableAdminClient, instanceId, tableId, opts) {
      return realGetTableInfo.call(
        getDelegate(this),
        instanceId,
        tableId,
        opts,
      );
    },
  );
  vi.spyOn(BigtableAdminClient.prototype, 'close').mockImplementation(function (
    this: BigtableAdminClient,
  ) {
    const delegate = delegates.get(this);
    return delegate ? realAdminClose.call(delegate) : Promise.resolve();
  });

  return {closeSpy, capturedInstanceIds, capturedTableIds};
}

describe('Bigtable metadata tools', () => {
  const mockCredentials: GoogleOAuthCredentials = {
    token: 'test-token',
    valid: true,
  };

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it('validates Zod parameter schemas for all four metadata tools', () => {
    expect(
      listBigtableInstancesParameters.parse({project_id: 'test-project'}),
    ).toEqual({project_id: 'test-project'});
    expect(() => listBigtableInstancesParameters.parse({})).toThrow();

    expect(
      getBigtableInstanceInfoParameters.parse({
        project_id: 'test-project',
        instance_id: 'test-instance',
      }),
    ).toEqual({project_id: 'test-project', instance_id: 'test-instance'});
    expect(() =>
      getBigtableInstanceInfoParameters.parse({project_id: 'test-project'}),
    ).toThrow();

    expect(
      listBigtableTablesParameters.parse({
        project_id: 'test-project',
        instance_id: 'test-instance',
      }),
    ).toEqual({project_id: 'test-project', instance_id: 'test-instance'});

    expect(
      getBigtableTableInfoParameters.parse({
        project_id: 'test-project',
        instance_id: 'test-instance',
        table_id: 'test-table',
      }),
    ).toEqual({
      project_id: 'test-project',
      instance_id: 'test-instance',
      table_id: 'test-table',
    });
    expect(() =>
      getBigtableTableInfoParameters.parse({
        project_id: 'test-project',
        instance_id: 'test-instance',
      }),
    ).toThrow();
  });

  it('lists instances with normalized metadata objects and closes the admin client', async () => {
    const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => {});
    const {closeSpy} = setupFakeAdminSdk({
      getInstances: async () => [
        [
          {
            id: 'test-instance',
            metadata: {
              name: 'projects/test-project/instances/test-instance',
              displayName: 'Test Instance',
              state: 1,
              type: 1,
              labels: {env: 'test'},
            },
          },
        ],
        [],
        {failedLocations: []},
      ],
    });

    const result = await listBigtableInstances({
      project_id: 'test-project',
      credentials: mockCredentials,
    });

    expect(result).toEqual({
      status: 'SUCCESS',
      results: [
        {
          project_id: 'test-project',
          instance_id: 'test-instance',
          display_name: 'Test Instance',
          state: 'READY',
          type: 'PRODUCTION',
          labels: {env: 'test'},
        },
      ],
    });
    expect(warnSpy).not.toHaveBeenCalled();
    expect(closeSpy).toHaveBeenCalledOnce();
  });

  it('logs a warning when listBigtableInstances reports failed locations', async () => {
    const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => {});
    const failedLocations = ['us-west1-a'];
    const {closeSpy} = setupFakeAdminSdk({
      getInstances: async () => [
        [
          {
            id: 'test-instance',
            metadata: {
              name: 'projects/test-project/instances/test-instance',
              displayName: 'Test Instance',
              state: 'CREATING',
              type: 'DEVELOPMENT',
              labels: {},
            },
          },
        ],
        failedLocations,
        {failedLocations},
      ],
    });

    const result = await listBigtableInstances({
      project_id: 'test-project',
      credentials: mockCredentials,
    });

    expect(result).toEqual({
      status: 'SUCCESS',
      results: [
        {
          project_id: 'test-project',
          instance_id: 'test-instance',
          display_name: 'Test Instance',
          state: 'CREATING',
          type: 'DEVELOPMENT',
          labels: {},
        },
      ],
    });
    expect(warnSpy).toHaveBeenCalledWith(
      'Failed to list instances from the following locations:',
      failedLocations,
    );
    expect(closeSpy).toHaveBeenCalledOnce();
  });

  it('returns normalized instance info and handles unknown enum values', async () => {
    const {closeSpy, capturedInstanceIds} = setupFakeAdminSdk({
      getMetadata: async () => [
        {
          name: 'projects/test-project/instances/test-instance',
          displayName: 'Test Instance',
          state: 'READY',
          type: 'PRODUCTION',
          labels: {env: 'test'},
        },
      ],
    });

    const result = await getBigtableInstanceInfo({
      project_id: 'test-project',
      instance_id: 'test-instance',
      credentials: mockCredentials,
    });

    expect(result).toEqual({
      status: 'SUCCESS',
      results: {
        project_id: 'test-project',
        instance_id: 'test-instance',
        display_name: 'Test Instance',
        state: 'READY',
        type: 'PRODUCTION',
        labels: {env: 'test'},
      },
    });
    expect(capturedInstanceIds).toEqual(['test-instance']);
    expect(closeSpy).toHaveBeenCalledOnce();

    vi.restoreAllMocks();
    setupFakeAdminSdk({
      getMetadata: async () => [
        {
          name: 'projects/test-project/instances/other-instance',
          displayName: 'Other Instance',
          state: 99,
          type: 77,
          labels: {},
        },
      ],
    });

    const unknownEnumResult = await getBigtableInstanceInfo({
      project_id: 'test-project',
      instance_id: 'other-instance',
      credentials: mockCredentials,
    });
    expect(unknownEnumResult).toEqual({
      status: 'SUCCESS',
      results: {
        project_id: 'test-project',
        instance_id: 'other-instance',
        display_name: 'Other Instance',
        state: 'UNKNOWN_STATE_99',
        type: 'UNKNOWN_TYPE_77',
        labels: {},
      },
    });
  });

  it('lists tables with structured summary objects', async () => {
    const {closeSpy} = setupFakeAdminSdk({
      getTables: async () => [
        [
          {
            id: 'test-table',
            name: 'projects/test-project/instances/test-instance/tables/test-table',
          },
        ],
      ],
    });

    const result = await listBigtableTables({
      project_id: 'test-project',
      instance_id: 'test-instance',
      credentials: mockCredentials,
    });

    expect(result).toEqual({
      status: 'SUCCESS',
      results: [
        {
          project_id: 'test-project',
          instance_id: 'test-instance',
          table_id: 'test-table',
          table_name:
            'projects/test-project/instances/test-instance/tables/test-table',
        },
      ],
    });
    expect(closeSpy).toHaveBeenCalledOnce();
  });

  it('returns table info with column family names', async () => {
    const {closeSpy, capturedTableIds} = setupFakeAdminSdk({
      getFamilies: async () => [
        [
          {
            id: 'cf1',
            name: 'projects/test-project/instances/test-instance/tables/test-table/columnFamilies/cf1',
          },
          {
            name: 'projects/test-project/instances/test-instance/tables/test-table/columnFamilies/cf2',
          },
        ],
      ],
    });

    const result = await getBigtableTableInfo({
      project_id: 'test-project',
      instance_id: 'test-instance',
      table_id: 'test-table',
      credentials: mockCredentials,
    });

    expect(result).toEqual({
      status: 'SUCCESS',
      results: {
        project_id: 'test-project',
        instance_id: 'test-instance',
        table_id: 'test-table',
        column_families: ['cf1', 'cf2'],
      },
    });
    expect(capturedTableIds).toEqual(['test-table']);
    expect(closeSpy).toHaveBeenCalledOnce();
  });

  it('returns ERROR payloads on operational failures and survives client close errors', async () => {
    const errorSpy = vi.spyOn(logger, 'error').mockImplementation(() => {});
    const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => {});

    const {closeSpy} = setupFakeAdminSdk({
      getTables: async () => {
        throw {code: 7, details: 'Permission denied'};
      },
      closeImpl: async () => {
        throw new Error('close failed');
      },
    });

    const errorResult = await listBigtableTables({
      project_id: 'test-project',
      instance_id: 'test-instance',
      credentials: mockCredentials,
    });

    expect(errorResult).toEqual({
      status: 'ERROR',
      error_details: JSON.stringify({code: 7, details: 'Permission denied'}),
    });
    expect(errorSpy).toHaveBeenCalledOnce();
    expect(closeSpy).toHaveBeenCalledOnce();
    expect(warnSpy).toHaveBeenCalledWith(
      'Failed to close the Bigtable admin client:',
      expect.any(Error),
    );
  });

  it('propagates pre-aborted and in-flight AbortSignal cancellations instead of returning ERROR', async () => {
    const preController = new AbortController();
    const preReason = new DOMException('Pre-aborted metadata', 'AbortError');
    preController.abort(preReason);

    await expect(
      listBigtableInstances(
        {project_id: 'test-project'},
        createMockToolContext(preController.signal),
      ),
    ).rejects.toBe(preReason);
    await expect(
      getBigtableInstanceInfo(
        {project_id: 'test-project', instance_id: 'test-instance'},
        createMockToolContext(preController.signal),
      ),
    ).rejects.toBe(preReason);
    await expect(
      listBigtableTables(
        {project_id: 'test-project', instance_id: 'test-instance'},
        createMockToolContext(preController.signal),
      ),
    ).rejects.toBe(preReason);
    await expect(
      getBigtableTableInfo({
        project_id: 'test-project',
        instance_id: 'test-instance',
        table_id: 'test-table',
        toolContext: createMockToolContext(preController.signal),
      }),
    ).rejects.toBe(preReason);

    const inFlightController = new AbortController();
    const inFlightReason = new DOMException(
      'Aborted during getMetadata',
      'AbortError',
    );
    let signalStarted: (() => void) | undefined;
    const started = new Promise<void>((resolve) => {
      signalStarted = resolve;
    });
    const {closeSpy} = setupFakeAdminSdk({
      getMetadata: () => {
        signalStarted?.();
        return new Promise<unknown>(() => {});
      },
    });

    const pending = getBigtableInstanceInfo(
      {project_id: 'test-project', instance_id: 'test-instance'},
      createMockToolContext(inFlightController.signal),
    );
    await started;
    inFlightController.abort(inFlightReason);

    await expect(pending).rejects.toBe(inFlightReason);
    expect(closeSpy).toHaveBeenCalledOnce();
  });
});
