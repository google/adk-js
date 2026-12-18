/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  type GoogleAuthClient,
  type GoogleOAuthCredentials,
  InputValidationError,
  isGoogleAuthClient,
} from '@google/adk';
import {
  assertSafeGcpLocation,
  assertSafeGcpProjectId,
} from '@google/adk/internal';

import {version} from '../version.js';
import {
  type BigQueryCredentials,
  normalizeBigQueryCredentials,
} from './bigquery_credentials.js';

/**
 * Default User-Agent string sent on BigQuery API requests from ADK tools.
 */
export const BIGQUERY_USER_AGENT = `adk-bigquery-tool google-adk/${version}`;

const BIGQUERY_MODULE_SPECIFIER = '@google-cloud/bigquery';
const BIGQUERY_DATASET_ID_RE = /^[a-zA-Z0-9_]{1,1024}$/;
const BIGQUERY_JOB_ID_RE = /^[A-Za-z0-9_-]{1,1024}$/;
const MAX_BIGQUERY_TABLE_ID_LENGTH = 1024;

function hasControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || (code >= 0x7f && code <= 0x9f)) {
      return true;
    }
  }
  return false;
}

/**
 * Validates a BigQuery dataset identifier.
 *
 * @throws {InputValidationError} If `value` is not 1 to 1024 ASCII letters,
 *     digits, or underscores.
 */
export function assertSafeBigQueryDatasetId(
  value: unknown,
  label = 'datasetId',
): string {
  if (typeof value !== 'string' || value.length === 0) {
    throw new InputValidationError(`${label} must be a non-empty string.`);
  }
  if (!BIGQUERY_DATASET_ID_RE.test(value)) {
    throw new InputValidationError(
      `Invalid ${label}: must be 1 to 1024 alphanumeric or underscore characters.`,
    );
  }
  return value;
}

/**
 * Validates a BigQuery table identifier.
 *
 * @throws {InputValidationError} If `value` is empty, exceeds 1024 characters,
 *     or contains control characters (`0x00`-`0x1f`, `0x7f`-`0x9f`), path
 *     separators, traversal segments, percent signs, colons, or URL
 *     query/fragment delimiters.
 */
export function assertSafeBigQueryTableId(
  value: unknown,
  label = 'tableId',
): string {
  if (typeof value !== 'string' || value.length === 0) {
    throw new InputValidationError(`${label} must be a non-empty string.`);
  }
  if (value.length > MAX_BIGQUERY_TABLE_ID_LENGTH) {
    throw new InputValidationError(
      `${label} must not exceed ${MAX_BIGQUERY_TABLE_ID_LENGTH} characters.`,
    );
  }
  if (
    hasControlChar(value) ||
    value === '.' ||
    value.includes('..') ||
    value.includes('/') ||
    value.includes('\\') ||
    value.includes('?') ||
    value.includes('#') ||
    value.includes(':') ||
    value.includes('%')
  ) {
    throw new InputValidationError(
      `Invalid ${label}: contains disallowed control, path, or URL delimiter characters.`,
    );
  }
  return value;
}

/**
 * Validates a BigQuery job identifier.
 *
 * @throws {InputValidationError} If `value` is not 1 to 1024 ASCII letters,
 *     digits, underscores, or hyphens.
 */
export function assertSafeBigQueryJobId(
  value: unknown,
  label = 'jobId',
): string {
  if (typeof value !== 'string' || value.length === 0) {
    throw new InputValidationError(`${label} must be a non-empty string.`);
  }
  if (!BIGQUERY_JOB_ID_RE.test(value)) {
    throw new InputValidationError(
      `Invalid ${label}: must be 1 to 1024 alphanumeric, underscore, or hyphen characters.`,
    );
  }
  return value;
}

function resolveValidatedOptionalIdentifier(
  value: unknown,
  fallbackValue: string | undefined,
  label: string,
  validator: (candidate: unknown, fieldLabel: string) => string,
): string | undefined {
  if (value !== undefined && typeof value !== 'string') {
    return validator(value, label);
  }
  const primary = value !== undefined && value.length > 0 ? value : undefined;
  const fallback =
    fallbackValue !== undefined && fallbackValue.length > 0
      ? fallbackValue
      : undefined;
  const resolved = primary ?? fallback;
  if (resolved === undefined) {
    return undefined;
  }
  return validator(resolved, label);
}

/**
 * Resolves and validates an optional Google Cloud project ID with an optional
 * fallback, preserving `undefined` when both are omitted or empty so
 * Application Default Credentials can supply the default project.
 *
 * @throws {InputValidationError} If a supplied `projectId` is not a string or
 *     if the resolved project ID fails `assertSafeGcpProjectId`.
 */
export function resolveValidatedProjectId(
  projectId: unknown,
  fallbackProjectId?: string,
  label = 'projectId',
): string | undefined {
  return resolveValidatedOptionalIdentifier(
    projectId,
    fallbackProjectId,
    label,
    assertSafeGcpProjectId,
  );
}

/**
 * Resolves and validates an optional BigQuery geographic location with an
 * optional fallback, normalizing empty strings to `undefined`.
 *
 * @throws {InputValidationError} If a supplied `location` is not a string or
 *     if the resolved location fails `assertSafeGcpLocation`.
 */
export function resolveValidatedLocation(
  location: unknown,
  fallbackLocation?: string,
  label = 'location',
): string | undefined {
  return resolveValidatedOptionalIdentifier(
    location,
    fallbackLocation,
    label,
    assertSafeGcpLocation,
  );
}

/**
 * Reference identifying a BigQuery dataset within a Google Cloud project.
 */
export interface BigQueryDatasetReference {
  /**
   * Google Cloud project ID containing the dataset. Defaults to the client's
   * project.
   */
  projectId?: string;

  /**
   * BigQuery dataset ID.
   */
  datasetId: string;
}

/**
 * Reference identifying a BigQuery table within a dataset and project.
 */
export interface BigQueryTableReference {
  /**
   * Google Cloud project ID containing the dataset. Defaults to the client's
   * project.
   */
  projectId?: string;

  /**
   * BigQuery dataset ID containing the table.
   */
  datasetId: string;

  /**
   * BigQuery table ID.
   */
  tableId: string;
}

/**
 * Reference identifying a BigQuery job within a Google Cloud project.
 */
export interface BigQueryJobReference {
  /**
   * Google Cloud project ID containing the job. Defaults to the client's
   * project.
   */
  projectId?: string;

  /**
   * BigQuery job ID.
   */
  jobId: string;

  /**
   * Geographic location of the job. Defaults to the client's location.
   */
  location?: string;
}

/**
 * Connection property passed to a BigQuery query job (for example, to bind a
 * query to an existing BigQuery session).
 */
export interface BigQueryConnectionProperty {
  /**
   * Connection property name (such as `'session_id'`).
   */
  key: string;

  /**
   * Connection property value.
   */
  value: string;
}

/**
 * Dry-run metadata returned by {@link BigQueryClient.dryRun}.
 */
export interface BigQueryDryRunResult {
  /**
   * SQL statement type reported by BigQuery (such as `'SELECT'`,
   * `'CREATE_AS_SELECT'`, or `'DROP_TABLE'`).
   */
  statementType?: string;

  /**
   * Session metadata when a BigQuery session was created or used by the
   * dry-run job.
   */
  sessionInfo?: {
    sessionId?: string;
  };

  /**
   * Destination table or DDL target table reported by the dry-run job.
   */
  destinationTable?: {
    projectId?: string;
    datasetId?: string;
    tableId?: string;
  };

  /**
   * Raw BigQuery job API representation returned by the dry-run job.
   */
  apiResponse?: Record<string, unknown>;
}

/**
 * Structural interface for a table handle in `@google-cloud/bigquery`.
 */
export interface BigQuerySdkTable {
  id?: string;
  metadata?: Record<string, unknown>;
  get?: () => Promise<[BigQuerySdkTable, Record<string, unknown>?]>;
}

/**
 * Structural interface for a query job in `@google-cloud/bigquery`.
 */
export interface BigQuerySdkJob {
  id?: string;
  metadata?: {
    configuration?: {
      query?: {
        destinationTable?: {
          projectId?: string;
          datasetId?: string;
          tableId?: string;
        };
      };
    };
    statistics?: {
      sessionInfo?: {
        sessionId?: string;
      };
      query?: {
        statementType?: string;
        ddlTargetTable?: {
          projectId?: string;
          datasetId?: string;
          tableId?: string;
        };
      };
    };
    [key: string]: unknown;
  };
  /**
   * Resolves `[job, apiResponse]` where `apiResponse` is the parsed job
   * resource.
   */
  get?: () => Promise<[BigQuerySdkJob, Record<string, unknown>?]>;
  /**
   * Resolves `[metadata, httpResponse]` where `metadata` is the parsed job
   * resource and `httpResponse` is the raw HTTP response.
   */
  getMetadata?: () => Promise<
    [Record<string, unknown>, Record<string, unknown>?]
  >;
}

/**
 * Structural interface for a dataset handle in `@google-cloud/bigquery`.
 */
export interface BigQuerySdkDataset {
  id?: string;
  metadata?: Record<string, unknown>;
  get?: () => Promise<[BigQuerySdkDataset, Record<string, unknown>?]>;
  getTables?: () => Promise<[BigQuerySdkTable[]]>;
  table?: (tableId: string) => BigQuerySdkTable;
}

/**
 * Pagination options passed as the second argument to
 * {@link BigQuerySdkClient.query}.
 */
export interface BigQueryQueryResultsOptions {
  /**
   * Maximum number of result rows to fetch across pages.
   */
  maxResults?: number;

  /**
   * Whether to automatically paginate through all result pages.
   */
  autoPaginate?: boolean;
}

/**
 * Structural interface for a `BigQuery` client instance from `@google-cloud/bigquery`.
 */
export interface BigQuerySdkClient {
  getDatasets(options?: {projectId?: string}): Promise<[BigQuerySdkDataset[]]>;
  dataset(
    datasetId: string,
    options?: {projectId?: string},
  ): BigQuerySdkDataset;
  query(
    options: Omit<BigQueryQueryOptions, 'maximumBytesBilled'> & {
      maximumBytesBilled?: string;
    },
    resultsOptions?: BigQueryQueryResultsOptions,
  ): Promise<[Array<Record<string, unknown>>]>;
  createQueryJob(
    options: Record<string, unknown>,
  ): Promise<[BigQuerySdkJob, Record<string, unknown>?]>;
  job?: (jobId: string, options?: {location?: string}) => BigQuerySdkJob;
}

/**
 * Options for {@link BigQueryClient.query}, matching the query options of
 * `@google-cloud/bigquery`.
 */
export interface BigQueryQueryOptions {
  /**
   * SQL query text to run.
   */
  query: string;

  /**
   * Google Cloud project ID in which to run the query.
   */
  projectId?: string;

  /**
   * Geographic location in which to run the query job.
   */
  location?: string;

  /**
   * Maximum number of result rows to return.
   */
  maxResults?: number;

  /**
   * Whether to create a new BigQuery session on this query job.
   */
  createSession?: boolean;

  /**
   * Session or connection properties applied to the query job.
   */
  connectionProperties?: BigQueryConnectionProperty[];

  /**
   * Maximum number of bytes to bill for query execution, sent as a decimal
   * string in {@link BigQueryClient.query} and ignored by
   * {@link BigQueryClient.dryRun}.
   */
  maximumBytesBilled?: number;

  /**
   * Key-value labels attached to BigQuery query and dry-run jobs.
   */
  labels?: Record<string, string>;
}

/**
 * Structural interface for the `@google-cloud/bigquery` module.
 */
export interface BigQuerySdkModule {
  BigQuery: new (options: Record<string, unknown>) => BigQuerySdkClient;
}

/**
 * Options for constructing a {@link BigQueryClient} via {@link getBigQueryClient}.
 */
export interface GetBigQueryClientOptions {
  /**
   * Google Cloud project ID. Falls back to `process.env['GOOGLE_CLOUD_PROJECT']`
   * when omitted or empty.
   */
  projectId?: string;

  /**
   * Credentials to authenticate BigQuery requests. Objects implementing
   * `GoogleAuthClient` (such as `google-auth-library` clients) are passed
   * directly as `authClient`; objects carrying an access `token` are wrapped
   * in a bearer-token `authClient`. When `credentials` is omitted, the SDK
   * uses Application Default Credentials; when `credentials` is provided
   * without a token or `getRequestHeaders`, client creation throws.
   */
  credentials?: BigQueryCredentials;

  /**
   * Default geographic location for datasets and jobs.
   */
  location?: string;

  /**
   * Optional custom user-agent string or list of strings appended to {@link BIGQUERY_USER_AGENT}.
   */
  userAgent?: string | Array<string | undefined | null>;
}

/**
 * Internal options accepted by {@link BigQueryClient} and
 * {@link getBigQueryClient} when overriding the SDK module loader in tests.
 */
export interface InternalGetBigQueryClientOptions extends GetBigQueryClientOptions {
  /**
   * Optional module loader override for `@google-cloud/bigquery`.
   */
  sdkLoader?: () => Promise<BigQuerySdkModule>;
}

async function importBigQueryModule(
  specifier = BIGQUERY_MODULE_SPECIFIER,
): Promise<BigQuerySdkModule> {
  try {
    return (await import(specifier)) as BigQuerySdkModule;
  } catch (cause: unknown) {
    throw new Error(
      `BigQuery integration requires the optional '${BIGQUERY_MODULE_SPECIFIER}' package. ` +
        `Install it with: npm install ${BIGQUERY_MODULE_SPECIFIER}`,
      {cause},
    );
  }
}

function buildUserAgent(
  customUserAgent?: string | Array<string | undefined | null>,
): string {
  const parts = [BIGQUERY_USER_AGENT];
  if (typeof customUserAgent === 'string') {
    if (customUserAgent.length > 0) {
      parts.push(customUserAgent);
    }
  } else if (Array.isArray(customUserAgent)) {
    for (const entry of customUserAgent) {
      if (typeof entry === 'string' && entry.length > 0) {
        parts.push(entry);
      }
    }
  }
  return parts.join(' ');
}

/**
 * Client wrapper around `@google-cloud/bigquery` used by ADK BigQuery tools.
 */
export class BigQueryClient {
  readonly projectId?: string;
  readonly credentials?: GoogleOAuthCredentials | GoogleAuthClient;
  readonly location?: string;
  readonly userAgent: string;
  private readonly sdkLoader: () => Promise<BigQuerySdkModule>;
  private readonly sdkClientPromises = new Map<
    string | undefined,
    Promise<BigQuerySdkClient>
  >();

  constructor(options: GetBigQueryClientOptions = {}) {
    this.projectId = resolveValidatedProjectId(
      options.projectId,
      process.env['GOOGLE_CLOUD_PROJECT'],
      'projectId',
    );
    this.credentials =
      options.credentials !== undefined
        ? normalizeBigQueryCredentials(options.credentials)
        : undefined;
    this.location = resolveValidatedLocation(
      options.location,
      undefined,
      'location',
    );
    this.userAgent = buildUserAgent(options.userAgent);
    this.sdkLoader =
      (options as InternalGetBigQueryClientOptions).sdkLoader ??
      (() => importBigQueryModule());
  }

  /**
   * Lists the dataset references in the given Google Cloud project.
   */
  async listDatasets(projectId?: string): Promise<Array<{datasetId: string}>> {
    const effectiveProjectId = resolveValidatedProjectId(
      projectId,
      this.projectId,
    );
    const sdk = await this.getSdkClient(effectiveProjectId);
    const response = await sdk.getDatasets({
      projectId: effectiveProjectId,
    });
    const datasets = response[0];
    return datasets.map((dataset) => ({datasetId: dataset.id ?? ''}));
  }

  /**
   * Fetches the metadata representation of a BigQuery dataset.
   */
  async getDataset(
    datasetRef: BigQueryDatasetReference,
  ): Promise<Record<string, unknown>> {
    const effectiveProjectId = resolveValidatedProjectId(
      datasetRef.projectId,
      this.projectId,
    );
    const datasetId = assertSafeBigQueryDatasetId(datasetRef.datasetId);
    const sdk = await this.getSdkClient(effectiveProjectId);
    const dataset = sdk.dataset(datasetId, {
      projectId: effectiveProjectId,
    });
    if (typeof dataset.get === 'function') {
      const response = await dataset.get();
      const resolved = response[0];
      const apiResponse = response[1];
      return apiResponse ?? resolved.metadata ?? {};
    }
    return dataset.metadata ?? {};
  }

  /**
   * Lists the table references in the given BigQuery dataset.
   */
  async listTables(
    datasetRef: BigQueryDatasetReference,
  ): Promise<Array<{tableId: string}>> {
    const effectiveProjectId = resolveValidatedProjectId(
      datasetRef.projectId,
      this.projectId,
    );
    const datasetId = assertSafeBigQueryDatasetId(datasetRef.datasetId);
    const sdk = await this.getSdkClient(effectiveProjectId);
    const dataset = sdk.dataset(datasetId, {
      projectId: effectiveProjectId,
    });
    if (typeof dataset.getTables !== 'function') {
      return [];
    }
    const response = await dataset.getTables();
    const tables = response[0];
    return tables.map((table) => ({tableId: table.id ?? ''}));
  }

  /**
   * Fetches the metadata representation of a BigQuery table.
   */
  async getTable(
    tableRef: BigQueryTableReference,
  ): Promise<Record<string, unknown>> {
    const effectiveProjectId = resolveValidatedProjectId(
      tableRef.projectId,
      this.projectId,
    );
    const datasetId = assertSafeBigQueryDatasetId(tableRef.datasetId);
    const tableId = assertSafeBigQueryTableId(tableRef.tableId);
    const sdk = await this.getSdkClient(effectiveProjectId);
    const dataset = sdk.dataset(datasetId, {
      projectId: effectiveProjectId,
    });
    if (typeof dataset.table !== 'function') {
      return {};
    }
    const table = dataset.table(tableId);
    if (typeof table.get === 'function') {
      const response = await table.get();
      const resolved = response[0];
      const apiResponse = response[1];
      return apiResponse ?? resolved.metadata ?? {};
    }
    return table.metadata ?? {};
  }

  /**
   * Fetches the metadata representation of a BigQuery job.
   */
  async getJob(jobRef: BigQueryJobReference): Promise<Record<string, unknown>> {
    const effectiveProjectId = resolveValidatedProjectId(
      jobRef.projectId,
      this.projectId,
    );
    const effectiveLocation = resolveValidatedLocation(
      jobRef.location,
      this.location,
      'location',
    );
    const jobId = assertSafeBigQueryJobId(jobRef.jobId);
    const sdk = await this.getSdkClient(effectiveProjectId);
    if (typeof sdk.job !== 'function') {
      throw new Error('BigQuery SDK client does not support job().');
    }
    const job = sdk.job(
      jobId,
      effectiveLocation !== undefined
        ? {location: effectiveLocation}
        : undefined,
    );
    if (typeof job.get === 'function') {
      const response = await job.get();
      const resolved = response[0];
      const apiResponse = response[1];
      return apiResponse ?? resolved?.metadata ?? {};
    }
    if (typeof job.getMetadata === 'function') {
      const response = await job.getMetadata();
      return response[0] ?? {};
    }
    return job.metadata ?? {};
  }

  /**
   * Runs a SQL query and waits for its result rows.
   */
  async query(
    options: BigQueryQueryOptions,
  ): Promise<Array<Record<string, unknown>>> {
    const effectiveProjectId = resolveValidatedProjectId(
      options.projectId,
      this.projectId,
    );
    const effectiveLocation = resolveValidatedLocation(
      options.location,
      this.location,
      'location',
    );
    const sdk = await this.getSdkClient(effectiveProjectId);
    const {maximumBytesBilled, ...restOptions} = options;
    const queryOptions = {
      ...restOptions,
      projectId: effectiveProjectId,
      location: effectiveLocation,
      ...(maximumBytesBilled !== undefined
        ? {maximumBytesBilled: String(maximumBytesBilled)}
        : {}),
    };
    const resultsOptions: BigQueryQueryResultsOptions | undefined =
      options.maxResults !== undefined
        ? options.maxResults <= 0
          ? {maxResults: 0, autoPaginate: false}
          : {maxResults: options.maxResults}
        : undefined;
    const response =
      resultsOptions !== undefined
        ? await sdk.query(queryOptions, resultsOptions)
        : await sdk.query(queryOptions);
    const rows = response[0];
    if (options.maxResults !== undefined) {
      const limit = Math.max(0, options.maxResults);
      if (rows.length > limit) {
        return rows.slice(0, limit);
      }
    }
    return rows;
  }

  /**
   * Performs a dry run of a query to determine its statement type, session info,
   * destination table, and raw job API representation.
   */
  async dryRun(options: BigQueryQueryOptions): Promise<BigQueryDryRunResult> {
    const effectiveProjectId = resolveValidatedProjectId(
      options.projectId,
      this.projectId,
    );
    const effectiveLocation = resolveValidatedLocation(
      options.location,
      this.location,
      'location',
    );
    const sdk = await this.getSdkClient(effectiveProjectId);
    const jobOptions: Record<string, unknown> = {
      query: options.query,
      dryRun: true,
    };
    if (effectiveLocation !== undefined) {
      jobOptions['location'] = effectiveLocation;
    }
    if (options.createSession !== undefined) {
      jobOptions['createSession'] = options.createSession;
    }
    if (options.connectionProperties !== undefined) {
      jobOptions['connectionProperties'] = options.connectionProperties;
    }
    if (options.labels !== undefined) {
      jobOptions['labels'] = options.labels;
    }
    const response = await sdk.createQueryJob(jobOptions);
    const job = response[0];
    const apiResponse = response[1];
    const result: BigQueryDryRunResult = {
      statementType: job?.metadata?.statistics?.query?.statementType,
    };
    const sessionInfo = job?.metadata?.statistics?.sessionInfo;
    if (sessionInfo !== undefined) {
      result.sessionInfo = sessionInfo;
    }
    const destinationTable =
      job?.metadata?.configuration?.query?.destinationTable ??
      job?.metadata?.statistics?.query?.ddlTargetTable;
    if (destinationTable !== undefined) {
      result.destinationTable = destinationTable;
    }
    const rawApiResponse =
      apiResponse ?? (job?.metadata ? {...job.metadata} : undefined);
    if (rawApiResponse !== undefined) {
      result.apiResponse = rawApiResponse;
    }
    return result;
  }

  private getSdkClient(projectId?: string): Promise<BigQuerySdkClient> {
    const key = projectId ?? this.projectId;
    let promise = this.sdkClientPromises.get(key);
    if (!promise) {
      promise = this.createSdkClient(key).catch((err: unknown) => {
        this.sdkClientPromises.delete(key);
        throw err;
      });
      this.sdkClientPromises.set(key, promise);
    }
    return promise;
  }

  private async createSdkClient(
    overrideProjectId?: string,
  ): Promise<BigQuerySdkClient> {
    const mod = await this.sdkLoader();
    if (typeof mod?.BigQuery !== 'function') {
      throw new Error(
        `Missing 'BigQuery' export from '${BIGQUERY_MODULE_SPECIFIER}'.`,
      );
    }

    const clientOptions: Record<string, unknown> = {
      userAgent: this.userAgent,
    };
    const effectiveProjectId = overrideProjectId ?? this.projectId;
    if (effectiveProjectId !== undefined) {
      clientOptions['projectId'] = effectiveProjectId;
    }
    if (this.location !== undefined) {
      clientOptions['location'] = this.location;
    }
    if (this.credentials !== undefined) {
      // `credentials` in the SDK options expects a service account or
      // authorized user key, so pre-configured credentials go on `authClient`.
      if (isGoogleAuthClient(this.credentials)) {
        clientOptions['authClient'] = this.credentials;
      } else if (
        typeof this.credentials.token === 'string' &&
        this.credentials.token.length > 0
      ) {
        const token = this.credentials.token;
        clientOptions['authClient'] = {
          getRequestHeaders: async () => ({
            Authorization: `Bearer ${token}`,
          }),
          getAccessToken: async () => ({token}),
        };
      } else {
        throw new Error(
          'Configured BigQuery credentials must provide a non-empty access token or a getRequestHeaders() method.',
        );
      }
    }

    return new mod.BigQuery(clientOptions);
  }
}

/**
 * Creates a {@link BigQueryClient} configured with the given project,
 * credentials, location, and user agent.
 */
export function getBigQueryClient(
  options: GetBigQueryClientOptions = {},
): BigQueryClient {
  return new BigQueryClient(options);
}
