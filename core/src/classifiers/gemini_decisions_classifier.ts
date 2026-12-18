/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  type HttpOptions,
  type Part,
  PartMediaResolutionLevel,
} from '@google/genai';
import {InputValidationError} from '../errors/input_validation_error.js';
import type {GoogleAuthClient} from '../tools/google_credentials.js';
import {
  getTrackingHeaders,
  headerEntries,
  mergeTrackingHeaders,
} from '../utils/client_labels.js';
import {
  getEnvVar,
  isBrowser,
  isEnterpriseModeEnabled,
} from '../utils/env_aware_utils.js';
import {formatError} from '../utils/error_utils.js';
import {experimental} from '../utils/experimental.js';
import {setHeaderCaseInsensitive} from '../utils/http_header_utils.js';
import {logger} from '../utils/logger.js';
import {
  assertSafeGcpLocation,
  assertSafeGcpProjectId,
  assertSafeUrlSegment,
  extractUrlAuthority,
  hasControlChar,
} from '../utils/resource_name_validation.js';
import {BaseClassifier} from './base_classifier.js';
import {
  Answer,
  ClassifierInput,
  ClassifierRequest,
  ClassifierResponse,
  createBinaryAnswer,
  createChoiceAnswer,
  createClassifierResponse,
  createRefusalAnswer,
  createScoreAnswer,
  isClassifierContentInput,
  isPlainJsonObject,
  Question,
  renderJSONContent,
  setOwnProperty,
  throwIfAborted,
  validateClassifierInput,
  validateQuestion,
} from './types.js';

const GEMINI_DECISIONS_CLASSIFIER_SIGNATURE_SYMBOL = Symbol.for(
  'google.adk.classifiers.geminiDecisionsClassifier',
);

/**
 * Default model used by {@link GeminiDecisionsClassifier} when no model is
 * specified.
 */
export const DEFAULT_GEMINI_DECISIONS_MODEL = 'gemini-decision-2';

/**
 * Default per-request timeout in milliseconds for
 * {@link GeminiDecisionsClassifier}.
 */
export const DEFAULT_GEMINI_DECISIONS_TIMEOUT_MS = 30_000;

const DEFAULT_BASE_URL = 'https://generativelanguage.googleapis.com';
const GOOGLEAPIS_HOST_SUFFIX = '.googleapis.com';
const GEMINI_API_VERSION = 'v1beta';
const VERTEX_API_VERSION = 'v1beta1';
const VERTEX_DEFAULT_LOCATION = 'global';
const VERTEX_MULTI_REGIONS = new Set(['us', 'eu']);
const VERTEX_SCOPE = 'https://www.googleapis.com/auth/cloud-platform';
/**
 * Kept in a variable so browser bundlers do not statically resolve or inline
 * Node-only credential loading.
 */
const GOOGLE_AUTH_MODULE = 'google-auth-library';
const GCP_METADATA_PROJECT_ID_URL =
  'http://metadata.google.internal/computeMetadata/v1/project/project-id';
const METADATA_TIMEOUT_MS = 1_000;
const WHITESPACE_RE = /\s/;
const HTTP_SCHEME_PREFIX_RE = /^https?:\/\/[^/]/i;
const API_KEY_ENV_VARS = [
  'GOOGLE_GENAI_API_KEY',
  'GOOGLE_API_KEY',
  'GEMINI_API_KEY',
] as const;
const MAX_ERROR_BODY_CHARS = 500;
const CLAMP_TOLERANCE = 1e-6;

const BLOCKED_CODES = new Set([
  'safety',
  'prohibited_content',
  'blocklist',
  'image_safety',
  'jailbreak',
  'model_armor',
  'content_blocked',
]);

const MEDIA_RESOLUTIONS: Partial<Record<PartMediaResolutionLevel, string>> = {
  [PartMediaResolutionLevel.MEDIA_RESOLUTION_LOW]: 'low',
  [PartMediaResolutionLevel.MEDIA_RESOLUTION_MEDIUM]: 'medium',
  [PartMediaResolutionLevel.MEDIA_RESOLUTION_HIGH]: 'high',
  [PartMediaResolutionLevel.MEDIA_RESOLUTION_ULTRA_HIGH]: 'ultra_high',
};

/**
 * Content block sent in the `input` array of a Gemini Decisions API request.
 */
export interface GeminiDecisionInputBlock {
  /** Block media type. */
  readonly type: 'text' | 'image' | 'audio' | 'video' | 'document';
  /** Plain text for a `'text'` block. */
  readonly text?: string;
  /** Base64-encoded inline media bytes. */
  readonly data?: string;
  /** Files API URI or HTTPS media URL. */
  readonly uri?: string;
  /** IANA MIME type of the media block. */
  readonly mime_type?: string;
  /** Media resolution level (`'low'`, `'medium'`, `'high'`, or `'ultra_high'`). */
  readonly resolution?: string;
}

/**
 * Question definition sent in the `questions` map of a Gemini Decisions API
 * request.
 */
export interface GeminiDecisionWireQuestion {
  /** Wire question type (`'noul'`, `'choice'`, or `'score'`). */
  readonly type: 'noul' | 'choice' | 'score';
  /** Question instructions evaluated against the shared input. */
  readonly instructions: string;
  /** Criteria describing the possible outcomes for the question. */
  readonly criteria?:
    | {readonly true_description: string}
    | Readonly<Record<string, string>>
    | readonly string[];
}

/**
 * Request body sent to the Gemini Decisions API.
 */
export interface GeminiDecisionCreateParams {
  /** Decisions model ID, such as `'gemini-decision-2'`. */
  readonly model: string;
  /** Shared context evaluated across all questions. */
  readonly input: string | readonly GeminiDecisionInputBlock[];
  /** Map of question keys to their wire definitions. */
  readonly questions: Readonly<Record<string, GeminiDecisionWireQuestion>>;
}

/**
 * Request options passed to `decisions.create`.
 */
export interface GeminiDecisionRequestOptions {
  /** HTTP headers sent with the request. */
  readonly headers?: Readonly<Record<string, string>>;
  /** Per-request timeout in milliseconds. */
  readonly timeout?: number;
  /** Cancellation signal for the request. */
  readonly signal?: AbortSignal;
}

/**
 * Input safety feedback returned by the Gemini Decisions API when a request is
 * blocked.
 */
export interface GeminiDecisionPromptFeedback {
  /** Snake-case block reason reported by the Gemini Developer API. */
  readonly block_reason?: string;
  /** Camel-case block reason reported by Vertex AI. */
  readonly blockReason?: string;
}

/**
 * Response body returned by the Gemini Decisions API.
 */
export interface GeminiDecisionCreateResponse {
  /** Model version that produced the decision response, when reported. */
  readonly model?: string;
  /** Snake-case model version field, when reported. */
  readonly model_version?: string;
  /** Camel-case model version field, when reported. */
  readonly modelVersion?: string;
  /** Map of question keys to their raw answers. */
  readonly answers?: Readonly<Record<string, unknown>> | null;
  /** Input safety feedback when the request was blocked. */
  readonly prompt_feedback?: GeminiDecisionPromptFeedback | null;
  /** Camel-case input safety feedback when the request was blocked. */
  readonly promptFeedback?: GeminiDecisionPromptFeedback | null;
}

/**
 * Structural client interface compatible with `@google/genai` clients exposing
 * `decisions.create`.
 */
export interface GeminiDecisionsClientLike {
  /** The Decisions API resource. */
  readonly decisions: {
    /** Evaluates a batch of structured decision questions against shared input. */
    create(
      params: GeminiDecisionCreateParams,
      options?: GeminiDecisionRequestOptions,
    ): Promise<GeminiDecisionCreateResponse>;
  };
}

/**
 * Configuration for constructing a {@link GeminiDecisionsClassifier}.
 */
export interface GeminiDecisionsClassifierConfig {
  /** The Decisions model name. Defaults to `'gemini-decision-2'`. */
  readonly model?: string;
  /**
   * A configured client exposing `decisions.create`. When provided, requests
   * delegate directly to `client.decisions.create` instead of using direct
   * HTTP transport options (`vertexai`, `project`, `location`, `credentials`,
   * `apiKey`, `baseUrl`, and `apiVersion`).
   */
  readonly client?: {
    readonly decisions: {
      create(
        params: {
          readonly model: string;
          readonly input: unknown;
          readonly questions: Readonly<Record<string, unknown>>;
        },
        options?: {
          readonly headers?: Readonly<Record<string, string>>;
          readonly timeout?: number;
          readonly signal?: AbortSignal;
        },
      ): Promise<{
        readonly model?: string;
        readonly model_version?: string;
        readonly modelVersion?: string;
        readonly answers?: Readonly<Record<string, unknown>> | null;
        readonly prompt_feedback?: GeminiDecisionPromptFeedback | null;
        readonly promptFeedback?: GeminiDecisionPromptFeedback | null;
      }>;
    };
  };
  /**
   * Whether to call the Decisions API on Vertex AI instead of the Gemini
   * Developer API. When omitted, Vertex AI is selected only when no API key is
   * configured and enterprise mode is enabled via
   * `GOOGLE_GENAI_USE_ENTERPRISE` or `GOOGLE_GENAI_USE_VERTEXAI`.
   */
  readonly vertexai?: boolean;
  /**
   * Google Cloud project ID for Vertex AI requests. Defaults to
   * `GOOGLE_CLOUD_PROJECT`, then the Application Default Credentials project,
   * then the Compute Engine metadata server.
   */
  readonly project?: string;
  /**
   * Vertex AI location such as `'global'`, `'us'`, or `'eu'`. Defaults to
   * `'global'`.
   */
  readonly location?: string;
  /**
   * Explicit credentials for Vertex AI requests. Defaults to Application
   * Default Credentials with the `cloud-platform` scope when calling a
   * `https://*.googleapis.com` host.
   */
  readonly credentials?:
    | (GoogleAuthClient & {readonly quotaProjectId?: string | null})
    | {
        readonly getAccessToken: () => Promise<
          {readonly token?: string | null} | string | null | undefined
        >;
        readonly getRequestHeaders?: GoogleAuthClient['getRequestHeaders'];
        readonly quotaProjectId?: string | null;
      };
  /**
   * API key for the Gemini Developer API. Defaults to `GOOGLE_GENAI_API_KEY`,
   * `GOOGLE_API_KEY`, or `GEMINI_API_KEY`.
   */
  readonly apiKey?: string;
  /**
   * Base URL for the Decisions API. Defaults to
   * `'https://generativelanguage.googleapis.com'` on the Gemini Developer API
   * or the Vertex AI host for `location`.
   */
  readonly baseUrl?: string;
  /**
   * API version for the Decisions API. Defaults to `'v1beta'` on the Gemini
   * Developer API and `'v1beta1'` on Vertex AI.
   */
  readonly apiVersion?: string;
  /**
   * Request timeout in milliseconds. Defaults to `30000` (30 seconds).
   */
  readonly timeout?: number;
  /** Additional HTTP options (custom headers, baseUrl, apiVersion, timeout, or fetch). */
  readonly httpOptions?: HttpOptions;
}

/**
 * Type guard to check if an object is an instance of
 * {@link GeminiDecisionsClassifier}.
 */
export function isGeminiDecisionsClassifier(
  obj: unknown,
): obj is GeminiDecisionsClassifier {
  return (
    typeof obj === 'object' &&
    obj !== null &&
    GEMINI_DECISIONS_CLASSIFIER_SIGNATURE_SYMBOL in obj &&
    obj[GEMINI_DECISIONS_CLASSIFIER_SIGNATURE_SYMBOL] === true
  );
}

function hasDecisionsResource(
  client: unknown,
): client is GeminiDecisionsClientLike {
  if (
    typeof client !== 'object' ||
    client === null ||
    !('decisions' in client)
  ) {
    return false;
  }
  const decisions = client.decisions;
  return (
    typeof decisions === 'object' &&
    decisions !== null &&
    'create' in decisions &&
    typeof decisions.create === 'function'
  );
}

function resolveMediaBlock(mimeType: string | undefined): {
  type: 'image' | 'audio' | 'video' | 'document';
  mimeType: string;
} {
  const normalized = mimeType?.trim().toLowerCase();
  if (!normalized) {
    throw new Error(
      'GeminiDecisionsClassifier needs a MIME type on every inline data and file part.',
    );
  }
  const [prefix] = normalized.split('/');
  switch (prefix) {
    case 'image':
    case 'audio':
    case 'video':
      return {type: prefix, mimeType: normalized};
    default:
      return {type: 'document', mimeType: normalized};
  }
}

function partToWireBlock(part: Part): GeminiDecisionInputBlock {
  if (
    part.functionCall !== undefined ||
    part.functionResponse !== undefined ||
    part.executableCode !== undefined ||
    part.codeExecutionResult !== undefined
  ) {
    throw new Error(
      'GeminiDecisionsClassifier accepts text, inline data, and file parts only; the input has another kind of part.',
    );
  }
  if (part.text !== undefined && part.text !== null) {
    return {type: 'text', text: part.text};
  }
  const level = part.mediaResolution?.level;
  const resolution =
    level !== undefined && Object.hasOwn(MEDIA_RESOLUTIONS, level)
      ? MEDIA_RESOLUTIONS[level]
      : undefined;

  if (part.inlineData?.data !== undefined && part.inlineData?.data !== null) {
    const {type, mimeType} = resolveMediaBlock(part.inlineData.mimeType);
    return {
      type,
      data: part.inlineData.data,
      mime_type: mimeType,
      ...(resolution && (type === 'image' || type === 'video')
        ? {resolution}
        : {}),
    };
  }
  if (part.fileData?.fileUri !== undefined && part.fileData?.fileUri !== null) {
    const {type, mimeType} = resolveMediaBlock(part.fileData.mimeType);
    return {
      type,
      uri: part.fileData.fileUri,
      mime_type: mimeType,
      ...(resolution && (type === 'image' || type === 'video')
        ? {resolution}
        : {}),
    };
  }
  throw new Error(
    'GeminiDecisionsClassifier accepts text, inline data, and file parts only; the input has another kind of part.',
  );
}

function inputToWire(
  input: ClassifierInput,
): string | GeminiDecisionInputBlock[] {
  const validated = validateClassifierInput(input);
  if (!isClassifierContentInput(validated)) {
    return renderJSONContent(validated);
  }
  const parts = (validated.parts ?? []).filter((part) => !part.thought);
  if (parts.length === 0) {
    throw new Error('GeminiDecisionsClassifier received empty input.');
  }
  return parts.map(partToWireBlock);
}

function questionToWire(
  name: string,
  validated: Question,
): GeminiDecisionWireQuestion {
  if (validated.instructions === undefined) {
    throw new Error(
      `GeminiDecisionsClassifier needs instructions for question ${JSON.stringify(name)}.`,
    );
  }
  const instructions = renderJSONContent(validated.instructions);

  switch (validated.type) {
    case 'choice': {
      const criteria: Record<string, string> = {};
      for (const [label, description] of Object.entries(validated.criteria)) {
        setOwnProperty(
          criteria,
          label,
          description === null || description === undefined
            ? ''
            : renderJSONContent(description),
        );
      }
      return {
        type: 'choice',
        instructions,
        criteria,
      };
    }
    case 'binary':
      return {
        type: 'noul',
        instructions,
        ...(validated.criteria !== undefined
          ? {
              criteria: {
                true_description: renderJSONContent(validated.criteria),
              },
            }
          : {}),
      };
    case 'score':
      return {
        type: 'score',
        instructions,
        criteria: validated.criteria.map(renderJSONContent),
      };
    default: {
      const exhaustive: never = validated;
      throw new Error(`Unknown question: ${JSON.stringify(exhaustive)}`);
    }
  }
}

function readClampedNumber(
  name: string,
  key: string,
  value: unknown,
  high = 1.0,
): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new Error(
      `Gemini returned a non-number for '${key}' in question '${name}'.`,
    );
  }
  if (value < -CLAMP_TOLERANCE || value > high + CLAMP_TOLERANCE) {
    throw new Error(
      `Gemini returned a value for '${key}' in question '${name}' outside [0, ${high}].`,
    );
  }
  return Math.min(Math.max(value, 0), high) + 0;
}

function readProbabilities(
  name: string,
  expectedType: string,
  raw: Record<string, unknown>,
  expectedKeys: readonly string[],
): Record<string, number> {
  const probabilities = raw['probabilities'];
  if (!isPlainJsonObject(probabilities)) {
    throw new Error(
      `Gemini returned a malformed '${expectedType}' answer to '${name}', whose probabilities are not an object.`,
    );
  }
  const actualKeys = Object.keys(probabilities);
  const expectedSet = new Set(expectedKeys);
  if (
    actualKeys.length !== expectedSet.size ||
    actualKeys.some((key) => !expectedSet.has(key))
  ) {
    throw new Error(
      `Gemini returned probabilities for ${actualKeys.length} options in '${name}', expected ${JSON.stringify(expectedKeys)}.`,
    );
  }
  const result: Record<string, number> = {};
  for (const key of expectedKeys) {
    setOwnProperty(
      result,
      key,
      readClampedNumber(name, key, probabilities[key]),
    );
  }
  return result;
}

function parseDecisionAnswer(
  name: string,
  question: Question,
  raw: unknown,
): Answer {
  if (!isPlainJsonObject(raw)) {
    throw new Error(`Gemini returned no answer to '${name}'.`);
  }
  const expected = question.type === 'binary' ? 'noul' : question.type;
  if (raw['type'] !== expected) {
    throw new Error(
      `Gemini returned an unexpected answer type for '${name}', which is a '${expected}' question.`,
    );
  }
  const required =
    expected === 'noul' ? [expected] : [expected, 'probabilities'];
  const missing = required.filter(
    (key) => raw[key] === undefined || raw[key] === null,
  );
  if (missing.length > 0) {
    throw new Error(
      `Gemini returned a malformed '${expected}' answer to '${name}', missing ${JSON.stringify(missing)}.`,
    );
  }

  const confidence =
    raw['confidence'] !== undefined && raw['confidence'] !== null
      ? readClampedNumber(name, 'confidence', raw['confidence'])
      : undefined;

  if (question.type === 'binary') {
    return createBinaryAnswer({
      probability: readClampedNumber(name, 'noul', raw['noul']),
      confidence,
    });
  }
  if (question.type === 'choice') {
    const choice = raw['choice'];
    if (
      typeof choice !== 'string' ||
      !Object.hasOwn(question.criteria, choice)
    ) {
      throw new Error(
        `Gemini chose a label for '${name}' that is not one of its declared labels.`,
      );
    }
    return createChoiceAnswer({
      choice,
      probabilities: readProbabilities(
        name,
        expected,
        raw,
        Object.keys(question.criteria),
      ),
      confidence,
    });
  }

  const top = question.criteria.length - 1;
  const levelKeys = Array.from({length: top + 1}, (_, level) => String(level));
  const rawProbs = readProbabilities(name, expected, raw, levelKeys);
  const probabilities: Record<number, number> = {};
  for (let level = 0; level <= top; level++) {
    probabilities[level] = rawProbs[String(level)];
  }
  return createScoreAnswer({
    score: readClampedNumber(name, 'score', raw['score'], top),
    probabilities,
    confidence,
  });
}

function truncateErrorBody(text: string, maxChars: number): string {
  if (text.length <= maxChars) {
    return text;
  }
  // Bound iteration to at most 2 UTF-16 code units per code point (surrogate pairs).
  return Array.from(text.slice(0, maxChars * 2))
    .slice(0, maxChars)
    .join('');
}

function parseErrorObjectCandidate(
  candidate: unknown,
): Record<string, unknown> | undefined {
  if (isPlainJsonObject(candidate)) {
    return candidate;
  }
  if (typeof candidate !== 'string') {
    return undefined;
  }
  const braceIndex = candidate.indexOf('{');
  const jsonSlice = braceIndex >= 0 ? candidate.slice(braceIndex) : candidate;
  try {
    const parsed: unknown = JSON.parse(jsonSlice);
    return isPlainJsonObject(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

const BLOCKED_ERRORS = new WeakSet<object>();

function isBlockedError(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) {
    return false;
  }
  if (BLOCKED_ERRORS.has(error)) {
    return true;
  }
  const status =
    'status' in error
      ? error.status
      : 'statusCode' in error
        ? error.statusCode
        : undefined;
  if (status !== undefined && status !== 400) {
    return false;
  }

  const candidates: unknown[] = [
    'body' in error ? error.body : undefined,
    'error' in error ? error.error : undefined,
    'message' in error ? error.message : undefined,
  ];
  for (const candidate of candidates) {
    const parsed = parseErrorObjectCandidate(candidate);
    if (!parsed) {
      continue;
    }
    const details = isPlainJsonObject(parsed['error'])
      ? parsed['error']
      : parsed;
    const code = details['code'];
    if (typeof code === 'string' && BLOCKED_CODES.has(code)) {
      return true;
    }
  }
  return false;
}

function createRefusalResponse(
  questions: Readonly<Record<string, Question>>,
): ClassifierResponse {
  const answers: Record<string, Answer> = {};
  for (const name of Object.keys(questions)) {
    setOwnProperty(answers, name, createRefusalAnswer());
  }
  return createClassifierResponse({answers});
}

interface LoadedGoogleAuthClient extends GoogleAuthClient {
  readonly quotaProjectId?: string | null;
}

interface LoadedGoogleAuth {
  getClient(): Promise<LoadedGoogleAuthClient>;
  getProjectId(): Promise<string | null | undefined>;
}

interface GoogleAuthModule {
  readonly GoogleAuth: new (options?: {
    readonly scopes?: readonly string[];
  }) => LoadedGoogleAuth;
}

interface DefaultVertexAuth {
  readonly GoogleAuth: GoogleAuthModule['GoogleAuth'];
  readonly auth: LoadedGoogleAuth;
  readonly client: LoadedGoogleAuthClient;
}

interface VertexAuthHeaders {
  readonly authorization: string;
  readonly quotaProjectId?: string;
}

type VertexCredentials = NonNullable<
  GeminiDecisionsClassifierConfig['credentials']
>;

function vertexBaseUrl(location: string): string {
  if (location === VERTEX_DEFAULT_LOCATION) {
    return 'https://aiplatform.googleapis.com';
  }
  if (VERTEX_MULTI_REGIONS.has(location)) {
    return `https://aiplatform.${location}.rep.googleapis.com`;
  }
  return `https://${location}-aiplatform.googleapis.com`;
}

function parseCleanUrl(rawUrl: string): URL | undefined {
  if (
    !HTTP_SCHEME_PREFIX_RE.test(rawUrl) ||
    hasControlChar(rawUrl) ||
    WHITESPACE_RE.test(rawUrl) ||
    rawUrl.includes('?') ||
    rawUrl.includes('#')
  ) {
    return undefined;
  }
  const authority = extractUrlAuthority(rawUrl);
  if (authority.includes('@') || authority.includes('\\')) {
    return undefined;
  }
  try {
    return new URL(rawUrl);
  } catch {
    return undefined;
  }
}

function formatBaseUrl(parsed: URL): string {
  return `${parsed.origin}${parsed.pathname.replace(/\/+$/, '')}`;
}

function isGoogleApisUrl(parsed: URL): boolean {
  return (
    parsed.protocol === 'https:' &&
    parsed.hostname.length > GOOGLEAPIS_HOST_SUFFIX.length &&
    !parsed.hostname.startsWith('.') &&
    parsed.hostname.endsWith(GOOGLEAPIS_HOST_SUFFIX)
  );
}

function hasNonEmptyAuthorization(value: string | undefined): value is string {
  if (value === undefined) {
    return false;
  }
  const trimmed = value.trim();
  return trimmed.length > 0 && !/^bearer$/i.test(trimmed);
}

async function resolveVertexAuthHeaders(
  credentials: VertexCredentials,
  url: string,
): Promise<VertexAuthHeaders> {
  let authorization: string | undefined;
  let headerQuotaProject: string | undefined;

  if (typeof credentials.getRequestHeaders === 'function') {
    const rawHeaders = await credentials.getRequestHeaders(url);
    for (const [name, value] of headerEntries(rawHeaders)) {
      const lower = name.toLowerCase();
      if (lower === 'authorization') {
        authorization = value;
      } else if (lower === 'x-goog-user-project') {
        headerQuotaProject = value;
      }
    }
  }

  if (
    !hasNonEmptyAuthorization(authorization) &&
    typeof credentials.getAccessToken === 'function'
  ) {
    const tokenResult = await credentials.getAccessToken();
    const rawToken =
      typeof tokenResult === 'string' ? tokenResult : tokenResult?.token;
    const token = rawToken?.trim();
    if (token) {
      authorization = `Bearer ${token}`;
    }
  }

  if (!hasNonEmptyAuthorization(authorization)) {
    throw new Error(
      'The Vertex AI credentials of GeminiDecisionsClassifier have no access token.',
    );
  }

  const quotaProjectId =
    headerQuotaProject?.trim() ||
    credentials.quotaProjectId?.trim() ||
    undefined;

  return {
    authorization: authorization.trim(),
    ...(quotaProjectId !== undefined ? {quotaProjectId} : {}),
  };
}

function isNonNodeRuntime(): boolean {
  return (
    isBrowser() ||
    typeof process === 'undefined' ||
    typeof process?.versions?.node !== 'string'
  );
}

async function loadDefaultVertexAuth(): Promise<DefaultVertexAuth> {
  // A non-literal specifier keeps browser bundlers from resolving google-auth-library; the cast restores its type.
  const {GoogleAuth} = (await import(GOOGLE_AUTH_MODULE)) as GoogleAuthModule;
  const auth = new GoogleAuth({scopes: [VERTEX_SCOPE]});
  const client = await auth.getClient();
  return {GoogleAuth, auth, client};
}

async function loadDefaultAuthProject(
  auth: LoadedGoogleAuth,
): Promise<string | undefined> {
  try {
    const projectId = await auth.getProjectId();
    return typeof projectId === 'string' && projectId.length > 0
      ? projectId
      : undefined;
  } catch (error: unknown) {
    logger.debug(
      `Application Default Credentials project lookup failed: ${formatError(error)}`,
    );
    return undefined;
  }
}

async function fetchProjectIdFromMetadata(): Promise<string | undefined> {
  if (isNonNodeRuntime() || typeof globalThis.fetch !== 'function') {
    return undefined;
  }
  const {signal, dispose} = createRequestSignal(METADATA_TIMEOUT_MS);
  try {
    const response = await globalThis.fetch(GCP_METADATA_PROJECT_ID_URL, {
      method: 'GET',
      headers: {'Metadata-Flavor': 'Google'},
      signal,
      redirect: 'error',
    });
    if (!response.ok || response.headers.get('metadata-flavor') !== 'Google') {
      await response.body?.cancel().catch(() => {});
      return undefined;
    }
    const projectId = (await response.text()).trim();
    return projectId.length > 0 ? projectId : undefined;
  } catch (error: unknown) {
    logger.debug(
      `GCP metadata project-id lookup failed: ${formatError(error)}`,
    );
    return undefined;
  } finally {
    dispose();
  }
}

async function loadFallbackVertexProject(
  auth?: LoadedGoogleAuth,
): Promise<string | undefined> {
  if (auth !== undefined) {
    // GoogleAuth.getProjectId() already checks ADC files, gcloud config, and
    // the Compute Engine metadata server, so skip a duplicate metadata probe.
    return loadDefaultAuthProject(auth);
  }
  return fetchProjectIdFromMetadata();
}

function hasBlockReason(feedback: unknown): boolean {
  return (
    isPlainJsonObject(feedback) &&
    Boolean(feedback['block_reason'] || feedback['blockReason'])
  );
}

function isPromptFeedbackBlocked(
  response: GeminiDecisionCreateResponse,
): boolean {
  return (
    hasBlockReason(response.prompt_feedback) ||
    hasBlockReason(response.promptFeedback)
  );
}

function resolveApiKey(configuredKey?: string): string | undefined {
  if (configuredKey) {
    return configuredKey;
  }
  if (isBrowser()) {
    return undefined;
  }
  for (const name of API_KEY_ENV_VARS) {
    const value = getEnvVar(name);
    if (value) {
      return value;
    }
  }
  return undefined;
}

/**
 * Creates a per-request `AbortSignal` combining `timeoutMs` and an optional
 * caller `abortSignal`, returning a cleanup callback that clears the timer and
 * listener.
 */
function createRequestSignal(
  timeoutMs: number,
  callerSignal?: AbortSignal,
): {signal: AbortSignal; dispose: () => void} {
  const controller = new AbortController();
  const onCallerAbort = () => controller.abort(callerSignal?.reason);
  if (callerSignal?.aborted) {
    controller.abort(callerSignal.reason);
  } else {
    callerSignal?.addEventListener('abort', onCallerAbort, {once: true});
  }
  const timer = setTimeout(() => {
    controller.abort(
      new Error(`Gemini Decisions request timed out after ${timeoutMs}ms.`),
    );
  }, timeoutMs);
  return {
    signal: controller.signal,
    dispose: () => {
      clearTimeout(timer);
      callerSignal?.removeEventListener('abort', onCallerAbort);
    },
  };
}

/**
 * Answers typed questions with the Gemini Decisions API (`gemini-decision-2`).
 *
 * The Decisions API evaluates every question about an input in one forward pass
 * and returns calibrated probabilities and confidence scores with zero output
 * tokens. `Binary` questions are sent as `noul` questions, and every question
 * requires `instructions`. Input can be text, JSON, or a `Content` with text,
 * image, audio, video, or document parts; thought parts in `Content` inputs are
 * skipped. When Gemini safety filters block the input, every question receives
 * a {@link RefusalAnswer}.
 *
 * By default the classifier calls the Gemini Developer API with an API key. On
 * Vertex AI (`vertexai: true`, or `GOOGLE_GENAI_USE_ENTERPRISE=true` in an
 * environment without an API key) it authenticates with `credentials` or
 * Application Default Credentials and calls the configured location (default
 * `'global'`).
 */
@experimental
export class GeminiDecisionsClassifier extends BaseClassifier {
  readonly [GEMINI_DECISIONS_CLASSIFIER_SIGNATURE_SYMBOL] = true;

  protected override readonly clientLabelKind = 'gemini';

  /** Per-request timeout in milliseconds. */
  readonly timeout: number;
  /** Whether Vertex AI was explicitly selected or disabled. */
  readonly vertexai?: boolean;
  /** Google Cloud project ID configured for Vertex AI requests. */
  readonly project?: string;
  /** Vertex AI location configured for requests. */
  readonly location?: string;
  /** Explicit credentials configured for Vertex AI requests. */
  readonly credentials?: GeminiDecisionsClassifierConfig['credentials'];

  private readonly configuredClient?: GeminiDecisionsClientLike;
  private readonly apiKey?: string;
  private readonly configuredBaseUrl?: URL;
  private readonly configuredApiVersion?: string;
  private readonly httpOptions?: HttpOptions;
  private defaultAuthPromise?: Promise<DefaultVertexAuth>;
  private fallbackProjectPromise?: Promise<string | undefined>;
  private failedProjectAuth?: LoadedGoogleAuth;
  // Coalesces concurrent credential header/token lookups per endpoint so custom
  // getRequestHeaders/getAccessToken credentials without internal deduplication
  // only refresh once across parallel requests.
  private readonly inFlightAuthHeaders = new Map<
    string,
    Promise<VertexAuthHeaders>
  >();

  constructor(config: GeminiDecisionsClassifierConfig = {}) {
    const model = config.model ?? DEFAULT_GEMINI_DECISIONS_MODEL;
    super({model});
    const timeout =
      config.timeout ??
      config.httpOptions?.timeout ??
      DEFAULT_GEMINI_DECISIONS_TIMEOUT_MS;
    if (
      typeof timeout !== 'number' ||
      !Number.isFinite(timeout) ||
      timeout <= 0
    ) {
      throw new Error(
        'GeminiDecisionsClassifier timeout must be a positive finite number.',
      );
    }
    if (config.client !== undefined && !hasDecisionsResource(config.client)) {
      throw new Error(
        'GeminiDecisionsClassifier client must expose a decisions.create(params, options) method.',
      );
    }

    this.timeout = timeout;
    this.configuredClient = config.client;
    this.vertexai = config.vertexai;
    this.project = config.project;
    this.location = config.location;
    this.credentials = config.credentials;
    this.apiKey = config.apiKey;
    this.httpOptions = config.httpOptions;

    if (this.configuredClient === undefined) {
      if (config.location !== undefined) {
        assertSafeGcpLocation(config.location, 'location');
      }
      const rawApiVersion = config.apiVersion ?? config.httpOptions?.apiVersion;
      if (rawApiVersion !== undefined) {
        assertSafeUrlSegment(rawApiVersion, 'apiVersion', {allowDot: false});
      }
      if (config.project !== undefined) {
        assertSafeGcpProjectId(config.project, 'project');
      }
      const rawBaseUrl = config.baseUrl ?? config.httpOptions?.baseUrl;
      if (rawBaseUrl !== undefined) {
        const parsedBaseUrl = parseCleanUrl(rawBaseUrl);
        if (parsedBaseUrl === undefined) {
          throw new InputValidationError(
            'baseUrl must be a valid HTTP(S) URL without credentials, whitespace, control characters, query strings, or fragments.',
          );
        }
        this.configuredBaseUrl = parsedBaseUrl;
      }
      this.configuredApiVersion = rawApiVersion;

      if (this.vertexai !== undefined) {
        this.checkBackendOptions(this.vertexai);
      }
    }
  }

  private checkBackendOptions(vertexai: boolean): void {
    if (vertexai && Boolean(this.apiKey)) {
      throw new Error(
        'Pass apiKey for the Gemini Developer API or vertexai: true for Vertex AI, not both. On Vertex AI, GeminiDecisionsClassifier authenticates with credentials or Application Default Credentials.',
      );
    }
    if (
      !vertexai &&
      (this.project !== undefined ||
        this.location !== undefined ||
        this.credentials !== undefined)
    ) {
      throw new Error(
        'project, location, and credentials only apply to Vertex AI. Set vertexai: true to use Vertex AI, or remove them to use the Gemini Developer API.',
      );
    }
  }

  private useVertexAi(): boolean {
    if (this.vertexai !== undefined) {
      return this.vertexai;
    }
    // Existing setups with an API key remain on the Gemini Developer API even
    // when enterprise/Vertex env vars are enabled for other models.
    const vertexai =
      !isBrowser() &&
      resolveApiKey(this.apiKey) === undefined &&
      isEnterpriseModeEnabled();
    this.checkBackendOptions(vertexai);
    return vertexai;
  }

  private getDefaultAuth(): Promise<DefaultVertexAuth> {
    this.defaultAuthPromise ??= loadDefaultVertexAuth().catch(
      (error: unknown) => {
        this.defaultAuthPromise = undefined;
        throw error;
      },
    );
    return this.defaultAuthPromise;
  }

  private async getFallbackVertexProject(
    defaultAuth?: DefaultVertexAuth,
  ): Promise<string | undefined> {
    const existing = this.fallbackProjectPromise;
    if (existing !== undefined) {
      return existing;
    }
    // GoogleAuth.getProjectId() caches a rejected lookup promise per instance,
    // so retry on a fresh GoogleAuth while keeping the cached ADC client.
    const auth =
      defaultAuth === undefined
        ? undefined
        : this.failedProjectAuth === defaultAuth.auth
          ? new defaultAuth.GoogleAuth({scopes: [VERTEX_SCOPE]})
          : defaultAuth.auth;
    const pending = loadFallbackVertexProject(auth);
    this.fallbackProjectPromise = pending;
    let resolved: string | undefined;
    try {
      resolved = await pending;
      return resolved;
    } finally {
      if (resolved === undefined && this.fallbackProjectPromise === pending) {
        this.fallbackProjectPromise = undefined;
        if (defaultAuth !== undefined) {
          this.failedProjectAuth = defaultAuth.auth;
        }
      }
    }
  }

  private async resolveVertexProject(
    defaultAuth?: DefaultVertexAuth,
  ): Promise<string> {
    const envProject = isBrowser()
      ? undefined
      : getEnvVar('GOOGLE_CLOUD_PROJECT');
    let project =
      this.project ??
      (envProject !== undefined && envProject.length > 0
        ? envProject
        : undefined);
    if (!project) {
      project = await this.getFallbackVertexProject(defaultAuth);
    }
    if (!project) {
      throw new Error(
        'GeminiDecisionsClassifier requires a Google Cloud project on Vertex AI. Set GOOGLE_CLOUD_PROJECT or pass project.',
      );
    }
    return assertSafeGcpProjectId(project, 'project');
  }

  private getVertexAuthHeaders(
    credentials: VertexCredentials,
    url: string,
  ): Promise<VertexAuthHeaders> {
    const existing = this.inFlightAuthHeaders.get(url);
    if (existing !== undefined) {
      return existing;
    }
    const pending = resolveVertexAuthHeaders(credentials, url).finally(() => {
      if (this.inFlightAuthHeaders.get(url) === pending) {
        this.inFlightAuthHeaders.delete(url);
      }
    });
    this.inFlightAuthHeaders.set(url, pending);
    return pending;
  }

  private async sendDecisionRequest(
    wireRequest: GeminiDecisionCreateParams,
    vertexai: boolean,
    abortSignal?: AbortSignal,
  ): Promise<GeminiDecisionCreateResponse> {
    throwIfAborted(abortSignal);

    const location = this.location ?? VERTEX_DEFAULT_LOCATION;
    const parsedBaseUrl =
      this.configuredBaseUrl ??
      new URL(vertexai ? vertexBaseUrl(location) : DEFAULT_BASE_URL);
    const baseUrl = formatBaseUrl(parsedBaseUrl);
    const apiVersion =
      this.configuredApiVersion ??
      (vertexai ? VERTEX_API_VERSION : GEMINI_API_VERSION);
    const toGoogle = isGoogleApisUrl(parsedBaseUrl);

    let apiKey: string | undefined;
    if (vertexai) {
      if (this.credentials === undefined) {
        if (!toGoogle) {
          throw new Error(
            `GeminiDecisionsClassifier only sends Application Default Credentials to https://*.googleapis.com hosts, not to ${baseUrl}. Pass credentials to call another host.`,
          );
        }
        if (isNonNodeRuntime()) {
          throw new Error(
            'GeminiDecisionsClassifier cannot load Application Default Credentials outside Node.js. Pass credentials explicitly.',
          );
        }
      }
    } else {
      apiKey = resolveApiKey(this.apiKey);
      if (!apiKey) {
        throw new Error(
          'GeminiDecisionsClassifier requires an API key via apiKey, GOOGLE_GENAI_API_KEY, GOOGLE_API_KEY, or GEMINI_API_KEY.',
        );
      }
    }

    // Read tracking headers synchronously before any await so the browser
    // AsyncLocalStorage shim preserves the classifier client label.
    const headers = mergeTrackingHeaders(
      this.httpOptions?.headers,
      getTrackingHeaders({excludeRuntimeTag: !toGoogle}),
    );
    setHeaderCaseInsensitive(headers, 'content-type', 'application/json');

    let endpoint: string;
    if (apiKey !== undefined) {
      endpoint = `${baseUrl}/${apiVersion}/decisions`;
      setHeaderCaseInsensitive(headers, 'x-goog-api-key', apiKey);
    } else {
      let defaultAuth: DefaultVertexAuth | undefined;
      let activeCredentials: VertexCredentials;
      if (this.credentials !== undefined) {
        activeCredentials = this.credentials;
      } else {
        defaultAuth = await this.getDefaultAuth();
        activeCredentials = defaultAuth.client;
      }
      throwIfAborted(abortSignal);
      const project = await this.resolveVertexProject(defaultAuth);
      throwIfAborted(abortSignal);
      endpoint = `${baseUrl}/${apiVersion}/projects/${project}/locations/${location}/decisions`;
      const authHeaders = await this.getVertexAuthHeaders(
        activeCredentials,
        endpoint,
      );
      throwIfAborted(abortSignal);
      setHeaderCaseInsensitive(
        headers,
        'authorization',
        authHeaders.authorization,
      );
      if (authHeaders.quotaProjectId !== undefined) {
        setHeaderCaseInsensitive(
          headers,
          'x-goog-user-project',
          authHeaders.quotaProjectId,
        );
      }
    }

    const fetchFn = this.httpOptions?.fetch ?? globalThis.fetch;
    const {signal, dispose} = createRequestSignal(this.timeout, abortSignal);
    let response: Response;
    let responseText: string;
    try {
      response = await fetchFn(endpoint, {
        method: 'POST',
        headers,
        body: JSON.stringify(wireRequest),
        signal,
        // Never forward API keys, Authorization, or quota project headers across redirects.
        redirect: 'error',
      });
      if (
        response.type === 'opaqueredirect' ||
        (response.status >= 300 && response.status < 400)
      ) {
        await response.body?.cancel().catch(() => {});
        const statusDetail =
          response.status >= 300 && response.status < 400
            ? ` with HTTP ${response.status}`
            : '';
        const error = new Error(
          `Gemini Decisions request was redirected${statusDetail}.`,
        );
        Object.assign(error, {status: response.status});
        throw error;
      }
      responseText = await response.text();
    } finally {
      dispose();
    }

    if (!response.ok) {
      let parsedError: unknown;
      try {
        parsedError = JSON.parse(responseText);
      } catch {
        parsedError = undefined;
      }
      const snippet = truncateErrorBody(responseText, MAX_ERROR_BODY_CHARS);
      const detail = snippet ? `: ${snippet}` : '.';
      const error = new Error(
        `Gemini Decisions request failed with HTTP ${response.status}${detail}`,
      );
      Object.assign(error, {status: response.status});
      if (
        isBlockedError({
          status: response.status,
          body: parsedError ?? responseText,
        })
      ) {
        BLOCKED_ERRORS.add(error);
      }
      throw error;
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(responseText);
    } catch {
      throw new Error('Gemini did not return valid JSON.');
    }
    if (!isPlainJsonObject(parsed)) {
      throw new Error('Gemini did not return a JSON object.');
    }
    return parsed as GeminiDecisionCreateResponse;
  }

  protected override async classifyImpl({
    input,
    questions,
    abortSignal,
  }: ClassifierRequest): Promise<ClassifierResponse> {
    if (!isPlainJsonObject(questions)) {
      throw new Error('classify() requires a questions object.');
    }
    const questionEntries = Object.entries(questions);
    if (questionEntries.length === 0) {
      throw new Error('classify() requires at least one question.');
    }
    const configuredClient = this.configuredClient;
    const vertexai =
      configuredClient === undefined ? this.useVertexAi() : false;

    const validatedQuestions: Record<string, Question> = {};
    const wireQuestions: Record<string, GeminiDecisionWireQuestion> = {};
    for (const [name, question] of questionEntries) {
      const validated = validateQuestion(question);
      setOwnProperty(validatedQuestions, name, validated);
      setOwnProperty(wireQuestions, name, questionToWire(name, validated));
    }
    const wireRequest: GeminiDecisionCreateParams = {
      model: this.name,
      input: inputToWire(input),
      questions: wireQuestions,
    };

    let responseData: GeminiDecisionCreateResponse;
    try {
      if (configuredClient !== undefined) {
        throwIfAborted(abortSignal);
        responseData = await configuredClient.decisions.create(wireRequest, {
          headers: mergeTrackingHeaders(this.httpOptions?.headers),
          timeout: this.timeout,
          signal: abortSignal,
        });
      } else {
        responseData = await this.sendDecisionRequest(
          wireRequest,
          vertexai,
          abortSignal,
        );
      }
    } catch (error: unknown) {
      if (isBlockedError(error)) {
        return createRefusalResponse(validatedQuestions);
      }
      throw error;
    }

    const responseRecord: unknown = responseData;
    if (!isPlainJsonObject(responseRecord)) {
      throw new Error('Gemini did not return a JSON object.');
    }
    if (isPromptFeedbackBlocked(responseData)) {
      return createRefusalResponse(validatedQuestions);
    }

    const rawAnswers = responseData.answers;
    if (!isPlainJsonObject(rawAnswers)) {
      throw new Error('Gemini returned no answers.');
    }

    const answers: Record<string, Answer> = {};
    for (const [name, question] of Object.entries(validatedQuestions)) {
      const raw = Object.hasOwn(rawAnswers, name)
        ? rawAnswers[name]
        : undefined;
      setOwnProperty(answers, name, parseDecisionAnswer(name, question, raw));
    }

    const modelVersion =
      typeof responseData.modelVersion === 'string'
        ? responseData.modelVersion
        : typeof responseData.model_version === 'string'
          ? responseData.model_version
          : typeof responseData.model === 'string'
            ? responseData.model
            : undefined;

    return createClassifierResponse({modelVersion, answers});
  }
}
