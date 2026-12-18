/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  type Context,
  InputValidationError,
  isGoogleAuthClient,
} from '@google/adk';
import {assertSafeGcpProjectId} from '@google/adk/internal';
import {z} from 'zod';

import {
  type BigQueryCredentials,
  normalizeBigQueryCredentials,
} from './bigquery_credentials.js';
import {
  assertSafeBigQueryDatasetId,
  assertSafeBigQueryTableId,
  type BigQueryTableReference,
} from './client.js';
import {
  type BigQueryToolConfig,
  type BigQueryToolConfigOptions,
  DEFAULT_MAX_QUERY_RESULT_ROWS,
  resolveMaxQueryResultRows,
  resolveValidatedBigQueryConfig,
} from './config.js';
import {
  type BigQueryToolErrorResult,
  isInvocationCancellation,
  throwIfAborted,
  toBigQueryToolErrorOrThrowCancellation,
} from './tool_error.js';

const GDA_CLIENT_ID = 'GOOGLE_ADK';
const GDA_DEFAULT_ENDPOINT = 'https://geminidataanalytics.googleapis.com';

const ASK_DATA_INSIGHTS_INSTRUCTIONS = `**INSTRUCTIONS - FOLLOW THESE RULES:**
    1.  **CONTENT:** Your answer should present the supporting data and then provide a conclusion based on that data, including relevant details and observations where possible.
    2.  **ANALYSIS DEPTH:** Your analysis must go beyond surface-level observations. Crucially, you must prioritize metrics that measure impact or outcomes over metrics that simply measure volume or raw counts. For open-ended questions, explore the topic from multiple perspectives to provide a holistic view.
    3.  **OUTPUT FORMAT:** Your entire response MUST be in plain text format ONLY.
    4.  **NO CHARTS:** You are STRICTLY FORBIDDEN from generating any charts, graphs, images, or any other form of visualization.
    `;

/**
 * Model-facing description for the `ask_data_insights` tool.
 */
export const ASK_DATA_INSIGHTS_DESCRIPTION =
  'Answers questions about structured data in BigQuery tables using natural language. ' +
  "Sends the user's question (enriched with relevant conversation history) and " +
  'BigQuery table references to the Gemini Data Analytics conversational API, ' +
  "returning {status: 'SUCCESS', response} with a sequential log of generated " +
  "SQL, retrieved data, and the final plain-text answer, or {status: 'ERROR', error_details} on failure.";

/**
 * Zod parameter schema for {@link askDataInsights}.
 */
export const askDataInsightsParameters = z.object({
  project_id: z
    .string()
    .describe('The Google Cloud project id in which the inquiry is performed.'),
  user_query_with_context: z
    .string()
    .describe(
      "The user's original request, enriched with relevant context from the conversation history. The user's core intent should be preserved, but context should be added to resolve ambiguities in follow-up questions.",
    ),
  table_references: z
    .array(
      z.object({
        projectId: z.string().optional(),
        datasetId: z.string(),
        tableId: z.string(),
      }),
    )
    .describe(
      'Array of BigQuery table references ({projectId, datasetId, tableId}) used as context for the question.',
    ),
});

/**
 * Arguments accepted by {@link askDataInsights}.
 */
export interface AskDataInsightsArgs {
  /**
   * Google Cloud project ID in which the inquiry is performed. Falls back to
   * `GOOGLE_CLOUD_PROJECT` when omitted or empty.
   */
  project_id?: string;

  /**
   * The user's original request, enriched with relevant context from the
   * conversation history. The user's core intent should be preserved, while
   * adding context to resolve ambiguities in follow-up questions.
   */
  user_query_with_context: string;

  /**
   * BigQuery table references used as context for the question.
   */
  table_references: Array<BigQueryTableReference | Record<string, string>>;

  /**
   * Credentials injected by `GoogleTool`.
   */
  credentials?: BigQueryCredentials;

  /**
   * Tool settings specifying options such as `maxQueryResultRows` and
   * `computeProjectId`.
   */
  settings?: BigQueryToolConfig | BigQueryToolConfigOptions;

  /**
   * Tool configuration specifying settings such as `maxQueryResultRows` and
   * `computeProjectId`.
   *
   * @deprecated Use {@link settings} instead.
   */
  config?: BigQueryToolConfig | BigQueryToolConfigOptions;
}

/**
 * Successful result returned by {@link askDataInsights}.
 */
export interface AskDataInsightsSuccessResult {
  status: 'SUCCESS';
  response: Array<Record<string, unknown>>;
}

/**
 * Result returned by {@link askDataInsights}.
 */
export type AskDataInsightsResult =
  AskDataInsightsSuccessResult | BigQueryToolErrorResult;

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null) {
    return false;
  }
  const proto = Object.getPrototypeOf(value);
  return proto === null || proto === Object.prototype;
}

function validateTableReferences(
  tableReferences: unknown,
): BigQueryTableReference[] {
  if (!Array.isArray(tableReferences)) {
    throw new InputValidationError('table_references must be an array.');
  }
  const validated: BigQueryTableReference[] = [];
  for (let index = 0; index < tableReferences.length; index++) {
    const entry: unknown = tableReferences[index];
    if (!isPlainObject(entry)) {
      throw new InputValidationError(
        `table_references[${index}] must be a plain object.`,
      );
    }
    const datasetId = assertSafeBigQueryDatasetId(
      Object.hasOwn(entry, 'datasetId') ? entry['datasetId'] : undefined,
      `table_references[${index}].datasetId`,
    );
    const tableId = assertSafeBigQueryTableId(
      Object.hasOwn(entry, 'tableId') ? entry['tableId'] : undefined,
      `table_references[${index}].tableId`,
    );
    if (Object.hasOwn(entry, 'projectId') && entry['projectId'] !== undefined) {
      const projectId = assertSafeGcpProjectId(
        entry['projectId'],
        `table_references[${index}].projectId`,
      );
      validated.push({projectId, datasetId, tableId});
    } else {
      validated.push({datasetId, tableId});
    }
  }
  return validated;
}

/**
 * Extracts `systemMessage.data.result` when it contains a `data` array.
 */
export function extractDataResult(
  msg: Record<string, unknown>,
): Record<string, unknown> | undefined {
  const systemMessage = msg['systemMessage'];
  if (!isPlainRecord(systemMessage)) {
    return undefined;
  }
  const data = systemMessage['data'];
  if (!isPlainRecord(data)) {
    return undefined;
  }
  const result = data['result'];
  if (!isPlainRecord(result)) {
    return undefined;
  }
  if (Array.isArray(result['data'])) {
    return result;
  }
  return undefined;
}

/**
 * Formats a raw GDA data result object into the structured `'Data Retrieved'`
 * table summary, capped at `maxRows` rows.
 */
export function formatDataRetrieved(
  result: Record<string, unknown>,
  maxRows: number,
): Record<string, unknown> {
  const validatedMaxRows = resolveMaxQueryResultRows(maxRows);
  const rawData = Array.isArray(result['data']) ? result['data'] : [];
  const schema = result['schema'];
  const fields =
    isPlainRecord(schema) && Array.isArray(schema['fields'])
      ? schema['fields']
      : [];

  const headers: string[] = [];
  for (const field of fields) {
    if (isPlainRecord(field) && typeof field['name'] === 'string') {
      headers.push(field['name']);
    }
  }

  if (headers.length === 0 && rawData.length > 0) {
    const firstRow = rawData[0];
    if (isPlainRecord(firstRow)) {
      headers.push(...Object.keys(firstRow));
    }
  }

  const totalRows = rawData.length;
  const numToDisplay = Math.min(totalRows, validatedMaxRows);
  const rows: unknown[][] = [];

  for (const row of rawData.slice(0, numToDisplay)) {
    if (isPlainRecord(row)) {
      rows.push(
        headers.map((header) =>
          Object.hasOwn(row, header) ? row[header] : undefined,
        ),
      );
    }
  }

  const summary =
    totalRows > validatedMaxRows
      ? `Showing the first ${numToDisplay} of ${totalRows} total rows.`
      : `Showing all ${totalRows} rows.`;

  return {
    'Data Retrieved': {
      headers,
      rows,
      summary,
    },
  };
}

async function awaitWithAbort<T>(
  promise: Promise<T>,
  signal?: AbortSignal,
): Promise<T> {
  if (!signal) {
    return promise;
  }
  // Suppress unhandled rejections if the underlying promise rejects after abort.
  promise.catch(() => {});
  throwIfAborted(signal);
  let onAbort: (() => void) | undefined;
  const abortPromise = new Promise<never>((_resolve, reject) => {
    onAbort = () => {
      try {
        throwIfAborted(signal);
      } catch (error: unknown) {
        reject(error);
      }
    };
    signal.addEventListener('abort', onAbort, {once: true});
  });
  try {
    return await Promise.race([promise, abortPromise]);
  } finally {
    if (onAbort) {
      signal.removeEventListener('abort', onAbort);
    }
  }
}

async function readResponseLines(
  response: Response,
  signal?: AbortSignal,
): Promise<string[]> {
  throwIfAborted(signal);
  if (!response.body) {
    const text = await awaitWithAbort(response.text(), signal);
    throwIfAborted(signal);
    return text.split(/\r?\n/);
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder('utf-8');
  let buffer = '';
  const lines: string[] = [];
  try {
    while (true) {
      throwIfAborted(signal);
      const {done, value} = await awaitWithAbort(reader.read(), signal);
      throwIfAborted(signal);
      if (done) {
        break;
      }
      buffer += decoder.decode(value, {stream: true});
      const parts = buffer.split(/\r?\n/);
      buffer = parts.pop() ?? '';
      lines.push(...parts);
    }
    buffer += decoder.decode();
    if (buffer.length > 0) {
      lines.push(...buffer.split(/\r?\n/));
    }
  } finally {
    if (signal?.aborted) {
      await reader.cancel(signal.reason).catch(() => {});
    }
    reader.releaseLock();
  }
  return lines;
}

/**
 * Sends a streaming request to the Gemini Data Analytics `:chat` endpoint and
 * returns the parsed sequence of messages.
 */
export async function getStream(options: {
  url: string;
  caPayload: Record<string, unknown>;
  headers: Record<string, string>;
  maxQueryResultRows: number;
  signal?: AbortSignal;
}): Promise<Array<Record<string, unknown>>> {
  throwIfAborted(options.signal);
  const response = await fetch(options.url, {
    method: 'POST',
    headers: options.headers,
    body: JSON.stringify(options.caPayload),
    ...(options.signal ? {signal: options.signal} : {}),
  });
  throwIfAborted(options.signal);
  if (!response.ok) {
    let errorBody = '';
    try {
      errorBody = await awaitWithAbort(response.text(), options.signal);
    } catch (error: unknown) {
      if (isInvocationCancellation(error, options.signal)) {
        throw error;
      }
      errorBody = '';
    }
    throwIfAborted(options.signal);
    throw new Error(
      errorBody
        ? `GDA request failed with status ${response.status}: ${errorBody}`
        : `GDA request failed with status ${response.status}.`,
    );
  }

  const lines = await readResponseLines(response, options.signal);
  throwIfAborted(options.signal);
  let accumulator = '';
  const messages: Array<Record<string, unknown>> = [];
  let dataMsgIdx = -1;

  for (const rawLine of lines) {
    const decodedLine = rawLine.trim();
    if (!decodedLine) {
      continue;
    }

    if (decodedLine === '[{') {
      accumulator = '{';
    } else if (decodedLine === '}]') {
      accumulator += '}';
    } else if (decodedLine === ',') {
      continue;
    } else {
      accumulator += decodedLine;
    }

    let dataJson: unknown;
    try {
      dataJson = JSON.parse(accumulator);
    } catch {
      continue;
    }

    accumulator = '';

    if (!isPlainRecord(dataJson)) {
      messages.push(dataJson as Record<string, unknown>);
      continue;
    }

    let processedMsg: Record<string, unknown> | undefined;
    const dataResult = extractDataResult(dataJson);
    if (dataResult !== undefined) {
      processedMsg = formatDataRetrieved(
        dataResult,
        options.maxQueryResultRows,
      );
      if (dataMsgIdx >= 0) {
        messages[dataMsgIdx] = {
          'Data Retrieved': 'Intermediate result omitted',
        };
      }
      dataMsgIdx = messages.length;
    } else if (isPlainRecord(dataJson['systemMessage'])) {
      processedMsg = dataJson['systemMessage'];
    } else {
      processedMsg = dataJson;
    }

    if (processedMsg !== undefined) {
      messages.push(processedMsg);
    }
  }

  return messages;
}

function readAuthHeader(
  headers: Headers | Record<string, string>,
): string | undefined {
  if (typeof Headers !== 'undefined' && headers instanceof Headers) {
    return headers.get('authorization') ?? undefined;
  }
  const record = headers as Record<string, string>;
  return record['Authorization'] ?? record['authorization'];
}

async function resolveAuthorizationHeader(
  credentials: BigQueryCredentials | undefined,
  url: string,
): Promise<string | undefined> {
  if (!credentials) {
    return undefined;
  }
  const normalized = normalizeBigQueryCredentials(credentials);
  if (isGoogleAuthClient(normalized)) {
    const requestHeaders = await normalized.getRequestHeaders(url);
    const authHeader = readAuthHeader(requestHeaders);
    if (typeof authHeader === 'string' && authHeader.trim().length > 0) {
      return authHeader;
    }
    if (typeof normalized.getAccessToken === 'function') {
      const tokenResult = await normalized.getAccessToken();
      const token =
        typeof tokenResult === 'string' ? tokenResult : tokenResult?.token;
      if (typeof token === 'string' && token.length > 0) {
        return `Bearer ${token}`;
      }
    }
    return undefined;
  }
  if (typeof normalized.token === 'string' && normalized.token.length > 0) {
    return `Bearer ${normalized.token}`;
  }
  return undefined;
}

/**
 * Answers natural-language questions about structured data in BigQuery tables
 * using the Gemini Data Analytics conversational API.
 */
export async function askDataInsights(
  args: AskDataInsightsArgs,
  toolContext?: Context,
): Promise<AskDataInsightsResult> {
  const signal = toolContext?.abortSignal;
  try {
    throwIfAborted(signal);
    const validatedSettings = resolveValidatedBigQueryConfig(args);
    const maxQueryResultRows =
      validatedSettings?.maxQueryResultRows ?? DEFAULT_MAX_QUERY_RESULT_ROWS;
    if (args.project_id !== undefined && typeof args.project_id !== 'string') {
      assertSafeGcpProjectId(args.project_id, 'project_id');
    }
    const rawProjectId =
      args.project_id !== undefined && args.project_id.length > 0
        ? args.project_id
        : (process.env['GOOGLE_CLOUD_PROJECT'] ?? '');
    const projectId = assertSafeGcpProjectId(rawProjectId.trim(), 'project_id');
    const computeProjectId = validatedSettings?.computeProjectId;
    if (computeProjectId !== undefined && projectId !== computeProjectId) {
      return {
        status: 'ERROR',
        error_details:
          `Cannot execute query in the project ${projectId}, as the tool ` +
          `is restricted to execute queries only in the project ${computeProjectId}.`,
      };
    }
    const tableReferences = validateTableReferences(args.table_references);

    const caUrl = `${GDA_DEFAULT_ENDPOINT}/v1/projects/${encodeURIComponent(projectId)}/locations/global:chat`;

    const authorization = await resolveAuthorizationHeader(
      args.credentials,
      caUrl,
    );
    throwIfAborted(signal);
    if (!authorization) {
      return {
        status: 'ERROR',
        error_details: 'ask_data_insights requires a valid access token.',
      };
    }

    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      'X-Goog-API-Client': GDA_CLIENT_ID,
      Authorization: authorization,
    };

    const caPayload: Record<string, unknown> = {
      messages: [{userMessage: {text: args.user_query_with_context}}],
      inlineContext: {
        datasourceReferences: {
          bq: {tableReferences},
        },
        systemInstruction: ASK_DATA_INSIGHTS_INSTRUCTIONS,
      },
      clientIdEnum: GDA_CLIENT_ID,
    };

    const response = await getStream({
      url: caUrl,
      caPayload,
      headers,
      maxQueryResultRows,
      signal,
    });
    throwIfAborted(signal);
    return {status: 'SUCCESS', response};
  } catch (error: unknown) {
    return toBigQueryToolErrorOrThrowCancellation(error, signal);
  }
}
