# BigQuery toolset (`BigQueryToolset`, `BigQueryCredentialsConfig`, `BigQueryToolConfig`, `GoogleTool`)

`BigQueryToolset`, `BigQueryCredentialsConfig`, and `BigQueryToolConfig` in `@google/adk-integrations` build on `@google/adk`'s `GoogleTool`, `BaseGoogleCredentialsConfig`, and `GoogleCredentialsManager` to equip an ADK `LlmAgent` with first-party tools for inspecting Google Cloud BigQuery datasets, tables, and jobs, executing and dry-running SQL queries, running time-series forecasts, analyzing metric contributions, detecting time-series anomalies, and asking natural-language data insights questions.

## Introduction

The BigQuery integration provides ten built-in tools returned by `BigQueryToolset` (as `BigQueryTool` instances extending `GoogleTool` for backward compatibility):

- `list_dataset_ids` (`listDatasetIds`): lists dataset IDs in a Google Cloud project.
- `get_dataset_info` (`getDatasetInfo`): retrieves metadata for a dataset.
- `list_table_ids` (`listTableIds`): lists table IDs in a dataset.
- `get_table_info` (`getTableInfo`): retrieves schema and metadata for a table.
- `get_job_info` (`getJobInfo`): retrieves job configuration, statistics (such as slot usage and bytes processed), status, and original query metadata for a BigQuery job.
- `execute_sql` (`executeSql`): executes a BigQuery or BigQuery ML SQL query and returns `{status: 'SUCCESS', rows}` with up to `maxQueryResultRows` rows (default `50`), setting `result_is_likely_truncated: true` when `maxQueryResultRows` rows are returned. When `dry_run: true` is passed, `execute_sql` validates the query without executing it and returns `{status: 'SUCCESS', dry_run_info}` with the BigQuery job API representation (still enforcing `computeProjectId` and `writeMode`). Reads `settings` (falling back to `@deprecated config` when `settings` is absent). In default read-only mode (`WriteMode.BLOCKED`), `execute_sql` runs a dry-run check before query execution to verify that the query is a SELECT statement; configure `WriteMode.PROTECTED` in `BigQueryToolConfig` to permit session-scoped temporary table and model writes in the anonymous dataset of a BigQuery session, or `WriteMode.ALLOWED` to allow all write operations (DML, DDL).
- `forecast` (`forecast`): runs a BigQuery AI time-series forecast via `AI.FORECAST` (`TimesFM 2.0`, `confidence_level: 0.95`) over a BigQuery table identifier or a `SELECT`/`WITH` query (verified via dry run to be a `SELECT` statement), accepting `timestamp_col`, `data_col`, optional positive integer `horizon` (default `10`), and optional `id_cols`.
- `analyze_contribution` (`analyzeContribution`): runs a BigQuery ML contribution analysis (`CREATE TEMP MODEL ... MODEL_TYPE = 'CONTRIBUTION_ANALYSIS'` followed by `ML.GET_INSIGHTS`) over a BigQuery table identifier or a dry-run-validated `SELECT`/`WITH` query, accepting `input_data`, `contribution_metric`, `dimension_id_cols`, `is_test_col`, optional positive integer `top_k_insights` (default `30`), and optional `pruning_method` (`'NO_PRUNING'` or `'PRUNE_REDUNDANT_INSIGHTS'`, default `'PRUNE_REDUNDANT_INSIGHTS'`). Requires `WriteMode.PROTECTED` or `WriteMode.ALLOWED` in `BigQueryToolConfig`; when `WriteMode.ALLOWED` is configured, it runs with a copied `WriteMode.PROTECTED` config so both queries share one BigQuery session without mutating the caller's config.
- `detect_anomalies` (`detectAnomalies`): runs a BigQuery ML time-series `ARIMA_PLUS` model training and anomaly detection workflow (`CREATE TEMP MODEL` followed by `ML.DETECT_ANOMALIES`) over a BigQuery table identifier or a dry-run-validated `SELECT`/`WITH` query, accepting `history_data`, `times_series_timestamp_col`, `times_series_data_col`, optional positive integer `horizon` (default `1000`), optional `target_data` (table identifier or validated `SELECT`/`WITH` query), optional `times_series_id_cols`, and optional number `anomaly_prob_threshold` in `[0, 1)` (default `0.95`). Requires `WriteMode.PROTECTED` or `WriteMode.ALLOWED` in `BigQueryToolConfig`; when `WriteMode.ALLOWED` is configured, it runs with a copied `WriteMode.PROTECTED` config so both queries share one BigQuery session without mutating the caller's config.
- `ask_data_insights` (`askDataInsights`): answers natural-language questions about structured data in BigQuery tables through the Gemini Data Analytics conversational API, returning `{status: 'SUCCESS', response}` with a sequential log of generated SQL, retrieved data (formatted up to `settings.maxQueryResultRows` rows), and the final plain-text answer.

`BigQueryCredentialsConfig` extends `BaseGoogleCredentialsConfig` from `@google/adk` with default cache key `'__adk_internal_bigquery_token_cache'` and default `BIGQUERY_SCOPES`, rejecting unknown option keys at construction time. It configures authentication using pre-existing `BigQueryCredentials` (`GoogleOAuthCredentials`, `GoogleAuthClient` such as a `google-auth-library` `JWT`, `OAuth2Client`, or `GoogleAuth` client, or a `google-auth-library` token payload), an external access token in `toolContext.state`, or an OAuth2 client ID and client secret pair.

`BigQueryToolConfig` configures tool execution options, such as `WriteMode` (`WriteMode.BLOCKED`, `WriteMode.PROTECTED`, `WriteMode.ALLOWED`), `maximumBytesBilled` (10 MiB minimum), `maxQueryResultRows` (default `50`), `applicationName`, `computeProjectId`, `location`, and `jobLabels` (up to 20 custom BigQuery job labels), and rejects unknown option keys at construction time or when plain option objects are validated by BigQuery tools.

## Installation and environment setup

Install `@google/adk-integrations` along with `@google/adk` and the optional `@google-cloud/bigquery` peer dependency:

```bash
npm install @google/adk @google/adk-integrations @google-cloud/bigquery
```

## Get started

### Equipping an agent with `BigQueryToolset`

Create a `BigQueryCredentialsConfig`, optionally configure `BigQueryToolConfig`, and pass a `BigQueryToolset` to `LlmAgent`:

```ts
import {LlmAgent} from '@google/adk';
import {
  BigQueryCredentialsConfig,
  BigQueryToolConfig,
  BigQueryToolset,
  WriteMode,
} from '@google/adk-integrations';

const credentialsConfig = new BigQueryCredentialsConfig({
  clientId: process.env['GOOGLE_OAUTH_CLIENT_ID'] ?? 'demo-client-id',
  clientSecret:
    process.env['GOOGLE_OAUTH_CLIENT_SECRET'] ?? 'demo-client-secret',
});

const toolConfig = new BigQueryToolConfig({
  writeMode: WriteMode.PROTECTED,
  maximumBytesBilled: 100_000_000,
  maxQueryResultRows: 50,
  applicationName: 'my-bigquery-agent',
  location: 'US',
  jobLabels: {environment: 'production', team: 'analytics'},
});

export const bigQueryToolset = new BigQueryToolset({
  credentialsConfig,
  toolConfig,
  toolNamePrefix: 'bq',
  toolFilter: [
    'list_dataset_ids',
    'get_dataset_info',
    'list_table_ids',
    'get_table_info',
    'get_job_info',
    'execute_sql',
    'forecast',
    'analyze_contribution',
    'detect_anomalies',
    'ask_data_insights',
  ],
});

export const rootAgent = new LlmAgent({
  name: 'bigqueryAnalyst',
  model: 'gemini-flash-latest',
  instruction:
    'Inspect BigQuery datasets and tables and run SQL queries to answer user questions.',
  tools: [bigQueryToolset],
});
```

## Configuration options

### `BigQueryCredentialsConfigOptions`

| Option                   | Type                  | Default           | Description                                                                                                                                                                                                                                                                                                                        |
| :----------------------- | :-------------------- | :---------------- | :--------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `credentials`            | `BigQueryCredentials` | `undefined`       | Pre-existing credentials (`GoogleOAuthCredentials`, `GoogleAuthClient`, or a `google-auth-library` token payload) used for all requests. Mutually exclusive with `externalAccessTokenKey`, `scopes`, and `clientId`/`clientSecret` (except paired non-blank `clientId`/`clientSecret` with a `google-auth-library` token payload). |
| `externalAccessTokenKey` | `string`              | `undefined`       | Key in `toolContext.state` holding an external OAuth2 access token. Mutually exclusive with `credentials`, `clientId`, `clientSecret`, and `scopes`. Applications accepting untrusted `stateDelta` or initial session state must populate this key server-side rather than from caller input.                                      |
| `clientId`               | `string`              | `undefined`       | Non-blank OAuth2 client ID for interactive user authorization. Required with `clientSecret` when `credentials` and `externalAccessTokenKey` are omitted.                                                                                                                                                                           |
| `clientSecret`           | `string`              | `undefined`       | Non-blank OAuth2 client secret for interactive user authorization.                                                                                                                                                                                                                                                                 |
| `scopes`                 | `readonly string[]`   | `BIGQUERY_SCOPES` | OAuth2 scopes requested during authorization. Defaults to `['https://www.googleapis.com/auth/bigquery', 'https://www.googleapis.com/auth/dataplex.read-write']` when omitted or empty. For BigQuery-only access, pass the exported `BIGQUERY_DEFAULT_SCOPE` (`['https://www.googleapis.com/auth/bigquery']`).                      |

### `BigQueryToolConfigOptions`

| Option               | Type                               | Default             | Description                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| :------------------- | :--------------------------------- | :------------------ | :------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `writeMode`          | `WriteMode`                        | `WriteMode.BLOCKED` | Write mode controlling statement permissions for `execute_sql` and enabling `analyze_contribution` and `detect_anomalies`. `WriteMode.BLOCKED` enforces read-only execution (SELECT statements only) via a dry-run check and blocks `analyze_contribution` and `detect_anomalies`. `WriteMode.PROTECTED` creates a BigQuery session per ADK session, permits SELECT statements or writes in that session's anonymous dataset (such as `CREATE TEMP TABLE` and `CREATE TEMP MODEL`), and enables `analyze_contribution` and `detect_anomalies`. `WriteMode.ALLOWED` permits all DDL and DML writes (with `analyze_contribution` and `detect_anomalies` using a copied `WriteMode.PROTECTED` config for session-scoped temp models) and includes write examples in the tool description. |
| `maximumBytesBilled` | `number`                           | `undefined`         | Maximum number of bytes to bill for query execution in `execute_sql`, `forecast`, `analyze_contribution`, and `detect_anomalies` (including when `analyze_contribution` and `detect_anomalies` copy `WriteMode.ALLOWED` to `WriteMode.PROTECTED`). Must be a safe integer `>= 10485760` (BigQuery's 10 MiB on-demand pricing minimum); omit or pass `undefined` for no cap (`0` is rejected). Forwarded as a decimal string to `@google-cloud/bigquery` on query execution and omitted on dry-run jobs.                                                                                                                                                                                                                                                                                |
| `maxQueryResultRows` | `number`                           | `50`                | Maximum number of rows returned by `execute_sql`, `forecast`, `analyze_contribution`, and `detect_anomalies`, and formatted in `ask_data_insights` data tables. Must be a positive integer.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `applicationName`    | `string`                           | `undefined`         | Application name prepended ahead of the tool name in the BigQuery client's `User-Agent` header and added to BigQuery job labels under `'adk-bigquery-application-name'` for usage discovery and tracking only (not for security-sensitive decisions). Must contain only printable ASCII characters without spaces or other whitespace; empty strings normalize to `undefined`.                                                                                                                                                                                                                                                                                                                                                                                                         |
| `computeProjectId`   | `string`                           | `undefined`         | Google Cloud project ID guardrail restricting `execute_sql`, `forecast`, `analyze_contribution`, and `detect_anomalies` (including subquery dry runs) to run compute jobs only in that project. Empty strings normalize to `undefined`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `location`           | `string`                           | `undefined`         | BigQuery geographic location forwarded to `getBigQueryClient` across metadata tools, `execute_sql`, `forecast`, `analyze_contribution`, and `detect_anomalies`. When omitted, BigQuery infers the location from the referenced data. Empty strings normalize to `undefined`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `jobLabels`          | `Readonly<Record<string, string>>` | `undefined`         | Custom key-value labels attached to BigQuery query and dry-run jobs in `execute_sql`, `forecast`, `analyze_contribution`, and `detect_anomalies` for billing, monitoring, and tracking only (not for security-sensitive decisions). Must be a plain object mapping non-empty string keys to string values, with at most `20` entries and no keys starting with `'adk-bigquery-'` (reserved for internal usage). Stored as a frozen defensive copy and preserved when `analyze_contribution` and `detect_anomalies` copy `WriteMode.ALLOWED` to `WriteMode.PROTECTED`.                                                                                                                                                                                                                  |

### `BigQueryToolsetOptions`

| Option              | Type                                              | Default                    | Description                                                                                                      |
| :------------------ | :------------------------------------------------ | :------------------------- | :--------------------------------------------------------------------------------------------------------------- |
| `toolFilter`        | `ToolPredicate \| string[]`                       | `[]`                       | Selects which tools to expose. When omitted or empty, all ten tools are exposed. Unknown tool names are skipped. |
| `credentialsConfig` | `BigQueryCredentialsConfig`                       | `undefined`                | Credentials configuration shared across all tools in the toolset.                                                |
| `toolConfig`        | `BigQueryToolConfig \| BigQueryToolConfigOptions` | `new BigQueryToolConfig()` | Tool configuration shared across all tools in the toolset.                                                       |
| `toolNamePrefix`    | `string`                                          | `undefined`                | Optional prefix prepended to tool names by `BaseToolset.getToolsWithPrefix()`.                                   |

### Custom BigQuery tools with `GoogleTool`

Use `GoogleTool` from `@google/adk` for new custom BigQuery tools and pass `toolSettings` (which is injected as `settings` into `execute`):

```ts
import {GoogleTool} from '@google/adk';
import {
  BigQueryCredentialsConfig,
  BigQueryToolConfig,
  WriteMode,
} from '@google/adk-integrations';
import {z} from 'zod';

const credentialsConfig = new BigQueryCredentialsConfig({
  externalAccessTokenKey: 'bigquery_access_token',
});

const toolSettings = new BigQueryToolConfig({
  writeMode: WriteMode.BLOCKED,
  maxQueryResultRows: 50,
});

export const tableIdTool = new GoogleTool({
  name: 'formatTableId',
  description: 'Formats a fully-qualified BigQuery table identifier.',
  parameters: z.object({
    projectId: z.string(),
    datasetId: z.string(),
    tableId: z.string(),
  }),
  credentialsConfig,
  toolSettings,
  execute: async ({projectId, datasetId, tableId, credentials, settings}) => ({
    fullTableId: `${projectId}.${datasetId}.${tableId}`,
    authenticated: credentials !== undefined,
    writeMode: settings?.writeMode,
  }),
});
```

### `@deprecated` compatibility exports

The following `@google/adk-integrations` exports remain available for backward compatibility and forward to `@google/adk`:

- `BigQueryTool`, `BigQueryToolOptions`, `BigQueryToolExecuteFunction`, `isBigQueryTool`: extend `GoogleTool` (`@google/adk`), prefer `toolSettings` over `@deprecated toolConfig`, inject `credentials`, `settings`, and `config`, and strip `'credentials'`, `'config'`, and `'settings'` from declarations and runtime arguments.
- `BigQueryOAuthCredentials` and `BigQueryOAuthCredentialsOptions`: deprecated OAuth2 credential class and options type; prefer `GoogleOAuthCredentials`, `GoogleOAuthCredentialsOptions`, and `GoogleCredentialsManager` from `@google/adk`.
- `BigQueryAuthClient`, `isBigQueryAuthClient`, `GoogleOAuthCredentials`, and `BigQueryCredentials`: alias `GoogleAuthClient`, `isGoogleAuthClient`, `GoogleOAuthCredentials`, and `GoogleCredentials` (`@google/adk`; `BigQueryCredentials` also accepts `google-auth-library` token payloads).
- `ListDatasetIdsArgs.config`, `GetDatasetInfoArgs.config`, `ListTableIdsArgs.config`, `GetTableInfoArgs.config`, `GetJobInfoArgs.config`, `ExecuteSqlArgs.config`, `ForecastArgs.config`, `AnalyzeContributionArgs.config`, `DetectAnomaliesArgs.config`, and `AskDataInsightsArgs.config`: deprecated in favor of `settings`.

### Tool functions and helpers

- `getJobInfo` (`GetJobInfoArgs`, `getJobInfoParameters`, `BigQueryJobReference`): retrieves job configuration, statistics, status, and query metadata for a BigQuery job via `BigQueryClient.getJob`.
- `forecast` (`ForecastArgs`): runs a BigQuery `AI.FORECAST` (`TimesFM 2.0`, `confidence_level: 0.95`) query over a table identifier or validated `SELECT`/`WITH` subquery, defaulting `horizon` to `10`.
- `analyzeContribution` (`AnalyzeContributionArgs`): runs a BigQuery ML contribution analysis (`CREATE TEMP MODEL` + `ML.GET_INSIGHTS`) over a table identifier or validated `SELECT`/`WITH` subquery in a single BigQuery session, defaulting `top_k_insights` to `30` and `pruning_method` to `'PRUNE_REDUNDANT_INSIGHTS'`.
- `detectAnomalies` (`DetectAnomaliesArgs`): runs a BigQuery ML time-series `ARIMA_PLUS` model training and anomaly detection workflow (`CREATE TEMP MODEL` + `ML.DETECT_ANOMALIES`) over table identifiers or validated `SELECT`/`WITH` subqueries in a single BigQuery session, defaulting `horizon` to `1000` and `anomaly_prob_threshold` to `0.95`.
- `getExecuteSql(settings?)`: returns a configured `execute_sql` tool function respecting the given `BigQueryToolConfig` or `BigQueryToolConfigOptions`, forwarding `dry_run` to `executeSql`. Bound `settings` take precedence over call-time `args.settings` and deprecated `args.config`.
- `getExecuteSqlDescription(settings?)`: returns the model-facing description for `execute_sql`, reflecting `maxQueryResultRows`, documenting `dry_run` / `dry_run_info`, and including temporary table and model examples when `WriteMode.PROTECTED` is configured, or full write and BigQuery ML examples when `WriteMode.ALLOWED` is configured.
- `isBigQueryToolConfig(obj)`: type guard verifying whether an object is a `BigQueryToolConfig` instance.

## How it works

1. **Key casing**: TypeScript classes, methods, and client options (`BigQueryToolset`, `BigQueryTool`, `BigQueryCredentialsConfig`, `BigQueryToolConfig`, `BigQueryToolConfigOptions`, `GetJobInfoArgs`, `BigQueryJobReference`, `getJobInfoParameters`, `ForecastArgs`, `AnalyzeContributionArgs`, `DetectAnomaliesArgs`, `ExecuteSqlDryRunResult`, `ExecuteSqlDryRunSuccessResult`, `ExecuteSqlQueryResult`, `maximumBytesBilled`, `applicationName`, `computeProjectId`, `location`, `jobLabels`, `getBigQueryClient`, `BigQueryQueryOptions`, `BigQueryConnectionProperty`, `BigQueryDryRunResult`, `labels`) use `camelCase`. Model-facing tool parameters and result keys (`project_id`, `dataset_id`, `table_id`, `job_id`, `query`, `dry_run`, `dry_run_info`, `history_data`, `timestamp_col`, `data_col`, `horizon`, `id_cols`, `input_data`, `contribution_metric`, `dimension_id_cols`, `is_test_col`, `top_k_insights`, `pruning_method`, `times_series_timestamp_col`, `times_series_data_col`, `target_data`, `times_series_id_cols`, `anomaly_prob_threshold`, `user_query_with_context`, `table_references`, `error_details`, `result_is_likely_truncated`) use `snake_case` to match `@google/adk`'s built-in tools and keep cross-language tool schemas and traces consistent.
2. **Declaration filtering and settings protection**: `GoogleTool` strips `credentials` and `settings` (`BigQueryTool` also strips `config`) from declared `properties`, `required`, `checkRequireConfirmation`, and runtime `runAsync` arguments, including refined Zod v4 schemas. Inside BigQuery metadata tools, `executeSql`, `forecast`, `analyzeContribution`, `detectAnomalies`, and `askDataInsights`, whenever `settings` is present as an own property (such as when invoked via `GoogleTool`), unbranded plain-object `config` values are ignored so a model cannot smuggle `config` overrides, while branded `BigQueryToolConfig` instances remain honored.
3. **Credential resolution and caching**: On `runAsync`, after argument validation and any `requireConfirmation` gate, `GoogleCredentialsManager` resolves credentials from `externalAccessTokenKey`, session state at `BIGQUERY_TOKEN_CACHE_KEY` (`'__adk_internal_bigquery_token_cache'`, redacted by `publicSession`/`publicEvent` and omitting `client_secret`) with a 60-second expiry leeway, pre-existing `credentialsConfig.credentials`, token refresh (propagating non-`GoogleOAuthRefreshError` errors), or an interactive OAuth2 authorization code flow via `toolContext.requestCredential`.
4. **Client authentication, location, User-Agent, job labels, and `maximumBytesBilled`**: `getBigQueryClient` passes `GoogleAuthClient` credentials (such as `google-auth-library` `JWT`, `OAuth2Client`, or `GoogleAuth` instances) directly through the SDK's `authClient` option, or normalizes `google-auth-library` token payloads and sends a resolved access `token` as a bearer-token `authClient`. If `credentials` is configured without a token or `getRequestHeaders`, client creation throws rather than falling back to ambient credentials; when `credentials` is omitted, `@google-cloud/bigquery` uses Application Default Credentials. When `projectId` is omitted or empty, the client uses `GOOGLE_CLOUD_PROJECT`. Each tool forwards `settings.location` and sets `userAgent` to `[settings.applicationName, '<tool_name>']` on `getBigQueryClient`. Every query and dry-run job issued by `execute_sql`, `forecast`, `analyze_contribution`, and `detect_anomalies` (including write-mode validation, session creation, `dry_run: true`, and subquery validation) receives a fresh labels object merging `settings.jobLabels` (without mutating the caller's map, and preserved when `analyze_contribution` and `detect_anomalies` copy `WriteMode.ALLOWED` to `WriteMode.PROTECTED`) ahead of `labels['adk-bigquery-tool']` set to the tool name and, when `settings.applicationName` is set, `labels['adk-bigquery-application-name']` set to that name unchanged (so choose a name that also meets BigQuery's label value requirements: lowercase letters, digits, `_`, and `-`, at most 63 characters). `BigQueryClient.query` forwards `maximumBytesBilled` as a decimal string to `@google-cloud/bigquery` (while `BigQueryClient.dryRun` omits it).
5. **Error handling and cancellation**: Operational failures during tool execution or BigQuery API calls are caught and returned as `{status: 'ERROR', error_details: string}`. All ten tools observe `toolContext?.abortSignal` before and across async I/O (including `BigQueryClient.getJob` in `getJobInfo`, dry runs in `executeSql`, subquery dry runs in `forecast`, `analyzeContribution`, and `detectAnomalies`, and `fetch()`/stream reads in `askDataInsights`, cancelling the reader on abort) and rethrow cancellation errors rather than converting them into error payloads.
6. **Write mode, dry-run validation, compute guardrail, and query verification**: When `settings.computeProjectId` is configured, `execute_sql`, `forecast`, `analyze_contribution`, and `detect_anomalies` (before any subquery dry run) verify that the resolved `project_id` matches `computeProjectId`, returning an error without calling BigQuery otherwise. When `execute_sql` runs with `WriteMode.BLOCKED` (the default), `BigQueryClient.dryRun` validates that the statement type is `SELECT`. Non-SELECT queries return `{status: 'ERROR', error_details: 'Read-only mode only supports SELECT statements.'}`. When configured with `WriteMode.PROTECTED`, `execute_sql` creates and reuses a BigQuery session per ADK session and location via `createSession: true` and `connectionProperties: [{key: 'session_id', value: sessionId}]`, dry-runs each query with the session connection properties, and rejects non-SELECT statements unless the dry-run destination dataset matches the session's anonymous dataset. When configured with `WriteMode.ALLOWED`, the write-mode dry-run check is skipped during normal query execution, and write query examples are dynamically appended to the tool declaration description. When `dry_run: true` is passed to `execute_sql`, it returns `{status: 'SUCCESS', dry_run_info}` from `BigQueryClient.dryRun().apiResponse` without calling `BigQueryClient.query` (reusing the write-mode dry-run result in `WriteMode.BLOCKED` and `WriteMode.PROTECTED`).
7. **Forecast, contribution analysis, and anomaly detection validation**: `forecast` validates `horizon` as a positive safe integer, validates `data_col`, `timestamp_col`, and `id_cols` elements as safe column identifiers (`^[A-Za-z0-9_-]+$`), and inspects `history_data`: `SELECT`/`WITH` queries are dry-run verified to be `SELECT` statements (forwarding any remembered `WriteMode.PROTECTED` BigQuery session) before wrapping as a parenthesized subquery, while table identifiers are validated against `^[A-Za-z0-9_.:-]+$` (without `.` or `..`) before wrapping as ``TABLE `<table_id>` ``. `analyze_contribution` applies the same column, table, and subquery validation to `dimension_id_cols`, `is_test_col`, and `input_data`, validates `top_k_insights` (positive safe integer) and `pruning_method` (`'NO_PRUNING'` or `'PRUNE_REDUNDANT_INSIGHTS'`), escapes backslashes and single quotes in `contribution_metric`, rejects `WriteMode.BLOCKED` before any subquery dry run, and executes `CREATE TEMP MODEL` followed by `ML.GET_INSIGHTS` in one BigQuery session. `detect_anomalies` validates `horizon` (positive safe integer, defaulting to `1000`), `anomaly_prob_threshold` (number in `[0, 1)`, defaulting to `0.95`), column identifiers (`times_series_timestamp_col`, `times_series_data_col`, and `times_series_id_cols`), and table identifier syntax for `history_data` and non-empty `target_data` before rejecting `WriteMode.BLOCKED`, dry-runs `history_data` and `target_data` subqueries, wraps table `target_data` as ``(SELECT * FROM `<table_id>`)``, orders results by backticked `times_series_id_cols` and `times_series_timestamp_col`, and executes `CREATE TEMP MODEL` followed by `ML.DETECT_ANOMALIES` in one BigQuery session. `getJobInfo` validates `job_id` against `^[A-Za-z0-9_-]{1,1024}$` before invoking `BigQueryClient.getJob`.

## Related guides

- [BigQuery Sample](../../../../samples/integrations/bigquery/README.md) - Runnable sample demonstrating `BigQueryToolset`, `GoogleTool`, `BigQueryCredentialsConfig`, and `BigQueryToolConfig`.
- [Tools](../../tools/index.md) - `BaseTool`, `FunctionTool`, `GoogleTool`, `GoogleCredentialsManager`, and `BaseToolset`.
- [Auth](../../auth/index.md) - `AuthConfig`, `AuthCredential`, and OAuth2 credential flows.
