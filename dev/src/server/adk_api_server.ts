/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  AddSessionToEvalSetRequest,
  type AdkRequestAuthenticator,
  type AgentRuntimeRequestHooks,
  allowFileUriPrefixes,
  AlreadyExistsError,
  App,
  type AuthenticatedCaller,
  type AuthRequestLike,
  BaseArtifactService,
  BaseCredentialService,
  BaseMemoryService,
  BasePlugin,
  BaseSessionService,
  bearerTokenAuthenticator,
  closeRunners,
  convertSessionToEvalInvocations,
  createEmptyState,
  createEvent,
  createEventActions,
  denyAllFileUris,
  EVAL_SESSION_ID_PREFIX,
  EvalCase,
  EvalCaseResult,
  EvalMetric,
  EvalSetResultsManager,
  EvalSetsManager,
  Event,
  type FileUriPolicy,
  type FileUriPolicyContext,
  getA2AAgentCard,
  getFunctionCalls,
  getFunctionResponses,
  getRegisteredEvalMetrics,
  InMemoryArtifactService,
  InMemoryCredentialService,
  InMemoryMemoryService,
  InMemorySessionService,
  InputValidationError,
  isApp,
  isArtifactRef,
  isUserAuthorizedForTarget,
  type ListEvalResultsResponse,
  type ListEvalSetsResponse,
  type ListMetricsInfoResponse,
  LiveRequestQueue,
  loadDotenvForAgent,
  LocalEvalSetResultsManager,
  LocalEvalSetsManager,
  Logger,
  LogLevel,
  markRestored,
  normalizeEvalCase,
  NotFoundError,
  parseArtifactUri,
  publicEvent,
  publicSession,
  RunConfig,
  RunEvalRequest,
  type RunEvalResponse,
  RunEvalResult,
  runEvals,
  RunnableRoot,
  Runner,
  runWithAgentEngineContext,
  type Session,
  SessionNotFoundError,
  State,
  StreamingMode,
  toA2a,
  toA2aUserBuilder,
  validatePathSegment,
} from '@google/adk';
import {
  Aclosing,
  assertAllowedContentFileUris,
  assertAllowedInboundUserParts,
  collectContentFileUris,
  isCallerAllowedStateKey,
  isLiveArtifactPart,
  isStrictlyInside,
  publicState,
} from '@google/adk/internal';
import {Content, type Modality, type Part} from '@google/genai';
import {trace, TracerProvider} from '@opentelemetry/api';
import {SimpleSpanProcessor} from '@opentelemetry/sdk-trace-base';
import cors from 'cors';
import express, {Request, Response} from 'express';
import {randomUUID} from 'node:crypto';
import * as fs from 'node:fs';
import * as http from 'node:http';
import * as path from 'node:path';
import {Duplex} from 'node:stream';
import {type RawData, WebSocket, WebSocketServer} from 'ws';
import {version} from '../version.js';

export type {AddSessionToEvalSetRequest, RunEvalRequest, RunEvalResult};

import {AgentChangeEventHandler} from '../utils/agent_change_handler.js';
import {AgentFileOptions, AgentLoader} from '../utils/agent_loader.js';
import {type AppInfo, BaseAgentLoader} from '../utils/base_agent_loader.js';
import {getErrorMessage} from '../utils/error_utils.js';
import {formatHeaderForLog} from '../utils/log_utils.js';
import {AdkLogger} from '../utils/logger.js';
import {loadExtraPlugins} from '../utils/plugin_loader.js';
import {closeClosableService} from '../utils/service_factory.js';
import {SharedValue} from '../utils/shared_value.js';
import {
  ApiServerSpanExporter,
  hrTimeToNanoseconds,
  InMemoryExporter,
  setupTelemetry,
} from '../utils/telemetry_utils.js';
import {getAgentGraphAsDot, getWorkflowHighlights} from './agent_graph.js';
import {createAgentRuntimeMiddleware} from './agent_runtime_middleware.js';
import {
  collectSubWorkflows,
  GraphTarget,
  navigateToNode,
  serializeAgent,
  serializeAppInfo,
} from './app_info.js';
import {
  getAllowedRequestHosts,
  isDnsRebindingRequest,
  isLoopbackAddress,
} from './dns_rebinding_guard.js';
import {
  createOriginCheckMiddleware,
  isRequestOriginAllowed,
  parseAllowedOrigins,
} from './origin_check.js';
import {
  hasControlChar,
  validateArtifactNameSegment,
  validateLogoConfig,
  validateRequestPathSegment,
  validateUrlPrefix,
} from './path_validation_utils.js';
import {
  assertNoConflictingCamelCaseKeys,
  assertNoDisallowedObjectKeys,
  camelCaseEntries,
  camelCaseKeysDeep,
  isPlainRecord,
  parseBooleanQueryParam,
} from './record_utils.js';
import {
  createServiceOnlyMiddleware,
  isA2aRequestPath,
  isPublicServerRoute,
  isValidAuthenticatedCaller,
  sendForbidden,
  sendUnauthorized,
  WWW_AUTHENTICATE_BEARER_HEADER,
} from './server_auth_middleware.js';
import {
  assertCallerAllowedStateKeys,
  type CallerStateKeyOptions,
  parseCreateSessionBody,
} from './session_event_utils.js';
import {renderStructureGraphAsDot} from './structure_graph.js';
import {
  closeWebSocketWithTimeout,
  DeferredCloseWebSocket,
  isAllowedLiveModality,
  isLiveRequestObject,
  type LiveInboundCloseError,
  LiveInboundGate,
  MAX_WS_INBOUND_QUEUE_BYTES,
  MAX_WS_INBOUND_QUEUE_MESSAGES,
  MAX_WS_PAYLOAD_BYTES,
  parseUpgradeRequestUrl,
  rawDataToBuffer,
  rejectUpgrade,
  sendWebSocketPong,
  sendWebSocketText,
  WS_INBOUND_QUEUE_HIGH_WATER_BYTES,
  WS_INBOUND_QUEUE_HIGH_WATER_MESSAGES,
} from './websocket_utils.js';

const WS_KEY_REGEX = /^[+/0-9A-Za-z]{22}==$/;

/**
 * Environment variable holding the shared bearer token used to authenticate
 * HTTP API (and fallback A2A) requests, for operators who prefer not to put
 * the secret on the command line.
 */
export const AUTH_TOKEN_ENV_VAR = 'ADK_AUTH_TOKEN';

/**
 * Environment variable holding the shared bearer token used to authenticate
 * the A2A surface, for operators who prefer not to put the secret on the
 * command line.
 */
export const A2A_AUTH_TOKEN_ENV_VAR = 'ADK_A2A_AUTH_TOKEN';

/**
 * Environment variable holding a comma-separated list of allowed
 * `fileData.fileUri` prefixes when {@link ServerOptions.fileUriPolicy} is not
 * provided explicitly.
 */
export const ALLOWED_FILE_URI_PREFIXES_ENV_VAR =
  'ADK_ALLOWED_FILE_URI_PREFIXES';

/**
 * Parses a comma-separated list of allowed `fileData.fileUri` prefixes,
 * trimming surrounding whitespace and rejecting empty entries (such as empty
 * strings or leading, trailing, or consecutive commas).
 *
 * @param raw Raw comma-separated prefix list from a CLI flag or environment
 *     variable.
 * @param sourceName Option or environment variable name included in error
 *     messages.
 * @returns Trimmed, non-empty URI prefix strings.
 * @throws {InputValidationError} If any comma-separated entry is empty.
 */
export function parseAllowedFileUriPrefixes(
  raw: string,
  sourceName: string,
): string[] {
  const prefixes = raw.split(',').map((entry) => entry.trim());
  if (prefixes.some((entry) => entry.length === 0)) {
    throw new InputValidationError(
      `${sourceName} must not contain empty prefix entries.`,
    );
  }
  return prefixes;
}

/**
 * HTTP request body for `POST /apps/:appName/users/:userId/sessions` in
 * `@google/adk-devtools`.
 *
 * Named `ApiCreateSessionRequest` to avoid colliding with `@google/adk`'s
 * session-service `CreateSessionRequest`, where `appName` and `userId` are
 * passed in the request object rather than the URL path.
 */
export interface ApiCreateSessionRequest {
  /** The ID of the session to create. A random ID is generated if omitted. */
  sessionId?: string;
  /** The initial state of the session. */
  state?: Record<string, unknown>;
  /** Events to initialize the session with. */
  events?: Event[];
}

/**
 * Request body for `PATCH /apps/:appName/users/:userId/memory` to ingest a
 * session into memory.
 */
export interface UpdateMemoryRequest {
  /** The ID of the session to add to memory. */
  sessionId: string;
}

/**
 * Request body for `PATCH /apps/:appName/users/:userId/sessions/:sessionId`
 * to update session state without running an agent.
 */
export interface UpdateSessionRequest {
  /** The state changes to apply to the session. */
  stateDelta: Record<string, unknown>;
}

/** HTTP body for `POST /apps/:appName/users/:userId/sessions/:sessionId/artifacts`. */
export interface ApiSaveArtifactRequest {
  filename: string;
  artifact: Part;
  customMetadata?: Record<string, unknown>;
}

/** Response payload for `GET /list-apps?detailed=true`. */
export interface ListAppsResponse {
  apps: AppInfo[];
}

/**
 * Configuration options for {@link AdkApiServer}.
 */
export interface ServerOptions {
  agentsDir?: string;
  host?: string;
  port?: number;
  sessionService?: BaseSessionService;
  /**
   * Whether `stop()` closes `sessionService` when it exposes a `close()`
   * method. Defaults to `true` when `sessionService` is omitted and `false`
   * when a caller supplies one.
   */
  ownsSessionService?: boolean;
  memoryService?: BaseMemoryService;
  artifactService?: BaseArtifactService;
  credentialService?: BaseCredentialService;
  /**
   * Store for eval sets. Defaults to a {@link LocalEvalSetsManager} on the
   * agents directory.
   */
  evalSetsManager?: EvalSetsManager;
  /**
   * Store for eval set results. Defaults to a
   * {@link LocalEvalSetResultsManager} on the agents directory.
   */
  evalSetResultsManager?: EvalSetResultsManager;
  agentLoader?: BaseAgentLoader;
  agentFileLoadOptions?: AgentFileOptions;
  serveDebugUI?: boolean;
  /**
   * Whether to expose development, debug trace, graph, and evaluation routes
   * and register in-memory OpenTelemetry span exporters. Defaults to
   * `serveDebugUI ?? false`.
   */
  enableDevRoutes?: boolean;
  /**
   * Custom request authenticator used to verify incoming HTTP API requests
   * (and A2A requests when `a2aAuthToken` / `ADK_A2A_AUTH_TOKEN` is unset).
   * Mutually exclusive with `authToken`.
   */
  authentication?: AdkRequestAuthenticator;
  /**
   * Shared bearer token used to authenticate incoming HTTP API requests (and
   * A2A requests when `a2aAuthToken` / `ADK_A2A_AUTH_TOKEN` is unset). Falls
   * back to the `ADK_AUTH_TOKEN` environment variable when `authentication` is
   * omitted. Mutually exclusive with `authentication`. Passing an explicit
   * empty or whitespace-only string throws, whereas an empty `ADK_AUTH_TOKEN`
   * environment variable is treated as unset.
   */
  authToken?: string;
  /**
   * Comma-separated list of origins allowed to send cross-origin requests.
   * More than a CORS header: an entry both allows that origin at the request
   * gate and adds its host to the DNS-rebinding allowlist. Each entry must be
   * an `http://` or `https://` origin; a scheme-less entry is dropped with a
   * warning. `'*'` allows every origin and disables the DNS-rebinding guard.
   */
  allowOrigins?: string;
  /**
   * Additional Host header values the DNS-rebinding guard accepts besides
   * loopback and any host derivable from `allowOrigins`. Independent of
   * CORS: this widens what the guard accepts without opening
   * `allowOrigins` to `'*'`, which is the only way to do so otherwise. Set
   * this to the host an operator's reverse proxy presents to this server
   * when the server itself binds to loopback behind that proxy.
   */
  allowedHosts?: string[];
  otelToCloud?: boolean;
  logger?: Logger;
  logLevel?: LogLevel;
  a2a?: boolean;
  /**
   * Shared bearer token used to authenticate the A2A surface. Falls back to
   * the `ADK_A2A_AUTH_TOKEN` environment variable, and then to the server's
   * primary `authToken` / `ADK_AUTH_TOKEN` or `authentication` when omitted.
   * Passing an explicit empty or whitespace-only string throws, whereas an
   * empty `ADK_A2A_AUTH_TOKEN` environment variable is treated as unset.
   */
  a2aAuthToken?: string;
  reloadAgents?: boolean;
  /**
   * Extra plugins to attach to every agent {@link Runner} created by this
   * server. Accepts pre-instantiated {@link BasePlugin} objects or module
   * specifiers (`<moduleSpecifier>#<exportName>` or `<moduleSpecifier>`).
   */
  extraPlugins?: ReadonlyArray<string | BasePlugin>;
  registerProcessors?: (tracerProvider: TracerProvider) => void;
  /**
   * Text to display in the logo of the Web UI. Must be a non-empty trimmed
   * string without control characters and paired with `logoImageUrl` when
   * `serveDebugUI` is `true`.
   */
  logoText?: string;
  /**
   * URL of an image to display in the logo of the Web UI. Must be a non-empty
   * trimmed `http:` / `https:` URL (without embedded credentials or
   * backslashes) or safe relative path (without `//`, `\\`, or traversal
   * segments) without control characters, and paired with `logoText` when
   * `serveDebugUI` is `true`.
   */
  logoImageUrl?: string;
  /**
   * Optional reverse-proxy root-relative URL path prefix starting with `'/'`
   * (such as `'/adk'` or `'/api/v1'`). Whitespace is trimmed, trailing slashes
   * are stripped, and `''` or `'/'` are treated as unset. When non-empty,
   * `AdkApiServer` strips the prefix from incoming HTTP and A2A requests,
   * accepts prefixed `/run_live` WebSocket upgrades, and prefixes generated A2A
   * Agent Card URLs (supporting both prefix-stripping and prefix-retaining
   * proxies); when `serveDebugUI` is `true`, it also emits `backendUrl` in
   * `/dev-ui/assets/config/runtime-config.json` and prefixes `/` and `/dev-ui`
   * redirects.
   */
  urlPrefix?: string;
  /**
   * Policy deciding whether caller-supplied `fileData.fileUri` references
   * (including nested `functionResponse.parts`) are permitted across HTTP,
   * Reasoning Engine, WebSocket `/run_live`, session initialization, eval case
   * updates, and mounted A2A endpoints. Defaults fail-closed to
   * {@link denyAllFileUris} unless configured here, via
   * `--allowed_file_uri_prefixes`, or via the
   * {@link ALLOWED_FILE_URI_PREFIXES_ENV_VAR} environment variable.
   */
  fileUriPolicy?: FileUriPolicy;
}

function resolveDirectoryBase(dir?: string): string {
  const target = dir ?? process.cwd();
  const resolved = path.resolve(target);
  if (fs.existsSync(resolved) && fs.statSync(resolved).isFile()) {
    return path.dirname(resolved);
  }
  return resolved;
}

function getQuerySuffix(url: string): string {
  const queryIndex = url.indexOf('?');
  return queryIndex !== -1 ? url.slice(queryIndex) : '';
}

/**
 * The largest request body the server reads, in bytes. It applies to
 * `express.json` and to the raw body that `/api/reasoning_engine` reads itself.
 */
const MAX_RAW_REQUEST_BODY_BYTES = 50 * 1024 * 1024;

function getBrowserDir(): string {
  const primary = path.join(__dirname, '../../browser');
  if (fs.existsSync(primary)) {
    return primary;
  }
  const fallback = path.join(__dirname, '../../dist/browser');
  if (fs.existsSync(fallback)) {
    return fallback;
  }
  return primary;
}

export class AdkApiServer {
  private readonly host: string;
  private readonly port: number;

  private get effectivePort(): number {
    if (this.server) {
      const address = this.server.address();
      if (address && typeof address !== 'string') {
        return address.port;
      }
    }
    return this.port;
  }

  get url(): string {
    return `http://${this.host}:${this.effectivePort}`;
  }

  readonly app: express.Application;
  /** App names whose cached {@link Runner} instances must be recreated on the next run. */
  readonly runnersToClean = new Set<string>();
  /** Shared reference tracking the most recently executed app name. */
  readonly currentAppNameRef = new SharedValue<string>({value: ''});
  private readonly agentsDir?: string;
  private readonly agentLoader: BaseAgentLoader;
  private readonly ownsAgentLoader: boolean;
  private readonly reloadAgents: boolean;
  private agentChangeWatcher?: fs.FSWatcher;
  /**
   * Caches below are keyed by request path parameters (`appName`, `eventId`,
   * `sessionId`), so each is created with `Object.create(null)`. On an
   * ordinary `{}` literal, inherited names such as `toString` make
   * `key in cache` report a spurious hit and `cache[key]` yield a `Function`
   * where a `Runner` or trace record is expected, and a key of `__proto__`
   * aliases `Object.prototype` on write.
   */
  private readonly runnerCache: Record<string, Runner> = Object.create(null);
  private readonly runnerLocks = new Map<string, Promise<void>>();
  private readonly retiredRunners = new Set<Runner>();
  private readonly activeRunCounts = new Map<Runner, number>();
  private readonly closingRetiredRunners = new Set<Promise<void>>();
  private readonly sessionService: BaseSessionService;
  private readonly ownsSessionService: boolean;
  private readonly memoryService: BaseMemoryService;
  private readonly artifactService: BaseArtifactService;
  private readonly credentialService: BaseCredentialService;
  private readonly evalSetsManager: EvalSetsManager;
  private readonly evalSetResultsManager: EvalSetResultsManager;
  private readonly serveDebugUI: boolean;
  private readonly enableDevRoutes: boolean;
  private readonly authenticator?: AdkRequestAuthenticator;
  private readonly a2aAuthenticator?: AdkRequestAuthenticator;
  private readonly fileUriPolicy: FileUriPolicy;
  private readonly authenticatedCallers = new WeakMap<
    AuthRequestLike,
    AuthenticatedCaller
  >();
  private readonly allowedOrigins: string[];
  private readonly allowedHosts?: string[];
  private readonly allowedRequestHosts: Set<string> | null;
  private readonly otelToCloud: boolean;
  private readonly registerProcessors?: (
    tracerProvider: TracerProvider,
  ) => void;
  private server?: http.Server;
  private stopPromise?: Promise<void>;
  private sessionServiceClosePromise?: Promise<void>;
  private readonly traceDict: Record<string, Record<string, unknown>> =
    Object.create(null);
  private readonly sessionTraceDict: Record<string, string[]> =
    Object.create(null);
  private memoryExporter: InMemoryExporter;
  private readonly logger: Logger;
  private readonly a2a: boolean;
  private readonly extraPlugins: Array<string | BasePlugin>;
  private readonly logoText?: string;
  private readonly logoImageUrl?: string;
  private readonly urlPrefix?: string;
  private requestHooks?: AgentRuntimeRequestHooks;
  private readonly wss = new WebSocketServer({
    noServer: true,
    autoPong: false,
    handleProtocols: () => false,
    maxPayload: MAX_WS_PAYLOAD_BYTES,
    perMessageDeflate: false,
    clientTracking: false,
    WebSocket: DeferredCloseWebSocket,
  });
  private readonly wsClientErrorEndRequests = new WeakMap<
    Duplex,
    () => Promise<void>
  >();

  constructor(options: ServerOptions) {
    this.host = options.host ?? 'localhost';
    this.port = options.port ?? 0; // 0 means random free port
    this.agentsDir = options.agentsDir;
    this.sessionService =
      options.sessionService ?? new InMemorySessionService();
    this.ownsSessionService =
      options.ownsSessionService ?? options.sessionService === undefined;
    this.memoryService = options.memoryService ?? new InMemoryMemoryService();
    this.artifactService =
      options.artifactService ?? new InMemoryArtifactService();
    this.credentialService =
      options.credentialService ?? new InMemoryCredentialService();
    const evalBaseDir = resolveDirectoryBase(options.agentsDir);
    this.evalSetsManager =
      options.evalSetsManager ?? new LocalEvalSetsManager(evalBaseDir);
    this.evalSetResultsManager =
      options.evalSetResultsManager ??
      new LocalEvalSetResultsManager(evalBaseDir);
    this.ownsAgentLoader = options.agentLoader === undefined;
    this.reloadAgents = options.reloadAgents ?? false;
    this.extraPlugins = options.extraPlugins ? [...options.extraPlugins] : [];
    this.serveDebugUI = options.serveDebugUI ?? false;
    this.enableDevRoutes = options.enableDevRoutes ?? this.serveDebugUI;
    this.urlPrefix = validateUrlPrefix(options.urlPrefix);
    if (
      this.serveDebugUI &&
      (options.logoText !== undefined || options.logoImageUrl !== undefined)
    ) {
      const validatedLogo = validateLogoConfig(
        options.logoText,
        options.logoImageUrl,
      );
      this.logoText = validatedLogo.logoText;
      this.logoImageUrl = validatedLogo.logoImageUrl;
    }
    this.agentLoader =
      options.agentLoader ??
      new AgentLoader(
        options.agentsDir,
        options.agentFileLoadOptions,
        this.reloadAgents,
      );
    // A browser sends one Origin per request, so a comma-separated
    // `--allow_origins` must become a list: `cors` never matches the joined
    // string, and the DNS-rebinding guard reads only its first host from it.
    const {origins: allowedOrigins, rejected: rejectedOrigins} =
      parseAllowedOrigins(options.allowOrigins);
    this.allowedOrigins = allowedOrigins;
    this.allowedHosts = options.allowedHosts;
    this.allowedRequestHosts = getAllowedRequestHosts(
      this.allowedOrigins,
      this.allowedHosts,
    );
    const envTraceToCloud = process.env['ADK_TRACE_TO_CLOUD']?.toLowerCase();
    this.otelToCloud =
      options.otelToCloud ??
      (envTraceToCloud === 'true' || envTraceToCloud === '1');
    this.registerProcessors = options.registerProcessors;
    this.memoryExporter = new InMemoryExporter(this.sessionTraceDict);
    this.logger =
      options.logger ??
      new AdkLogger({
        label: 'ADK API Server',
        timestamp: true,
        colorize: {level: true},
        printFormat: (info) => {
          return `${info.level}: [${info.label}] ${info.timestamp} ${info.message}`;
        },
      });
    this.logger.setLogLevel(options.logLevel ?? LogLevel.INFO);
    for (const rejected of rejectedOrigins) {
      this.logger.warn(
        `Ignoring --allow_origins entry ${formatHeaderForLog(rejected)}: ` +
          'only http:// and https:// origins are allowed.',
      );
    }
    this.a2a = options.a2a ?? false;

    if (
      options.authentication !== undefined &&
      typeof options.authentication !== 'function'
    ) {
      throw new TypeError('AdkApiServer: authentication must be a function.');
    }
    if (
      options.authentication !== undefined &&
      options.authToken !== undefined
    ) {
      throw new Error(
        'AdkApiServer: cannot specify both authentication and authToken.',
      );
    }
    if (options.authentication !== undefined) {
      this.authenticator = options.authentication;
    } else if (options.authToken !== undefined) {
      this.authenticator = bearerTokenAuthenticator(options.authToken);
    } else {
      const envAuthToken = process.env[AUTH_TOKEN_ENV_VAR];
      if (envAuthToken !== undefined && envAuthToken !== '') {
        this.authenticator = bearerTokenAuthenticator(envAuthToken);
      }
    }

    if (options.a2aAuthToken !== undefined) {
      this.a2aAuthenticator = bearerTokenAuthenticator(options.a2aAuthToken, {
        userId: 'a2a-bearer-token',
      });
    } else {
      const envA2aAuthToken = process.env[A2A_AUTH_TOKEN_ENV_VAR];
      if (envA2aAuthToken !== undefined && envA2aAuthToken !== '') {
        this.a2aAuthenticator = bearerTokenAuthenticator(envA2aAuthToken, {
          userId: 'a2a-bearer-token',
        });
      }
    }

    if (options.fileUriPolicy !== undefined) {
      if (typeof options.fileUriPolicy !== 'function') {
        throw new TypeError('AdkApiServer: fileUriPolicy must be a function.');
      }
      this.fileUriPolicy = options.fileUriPolicy;
    } else {
      const envAllowedFileUriPrefixes =
        process.env[ALLOWED_FILE_URI_PREFIXES_ENV_VAR];
      if (
        envAllowedFileUriPrefixes !== undefined &&
        envAllowedFileUriPrefixes.trim() !== ''
      ) {
        this.fileUriPolicy = allowFileUriPrefixes(
          parseAllowedFileUriPrefixes(
            envAllowedFileUriPrefixes,
            ALLOWED_FILE_URI_PREFIXES_ENV_VAR,
          ),
        );
      } else {
        this.fileUriPolicy = denyAllFileUris;
      }
    }

    if (!isLoopbackAddress(this.host) && this.authenticator === undefined) {
      this.logger.warn(
        `SECURITY WARNING: ADK server is binding to a non-loopback address (${this.host}) ` +
          'and has no authentication: any client that can reach it can read, ' +
          "modify, and delete any user's sessions and artifacts. Do not expose " +
          'it to untrusted networks without an authenticating proxy, or ' +
          'configure `authentication`, `authToken`, or the ' +
          `${AUTH_TOKEN_ENV_VAR} environment variable.`,
      );
    }

    this.app = express();
    this.wss.on('wsClientError', (_error: Error, socket: Duplex) => {
      const endRequest = this.wsClientErrorEndRequests.get(socket);
      this.wsClientErrorEndRequests.delete(socket);
      void rejectUpgrade({
        socket,
        statusLine: '400 Bad Request',
        endRequest: endRequest ?? (() => Promise.resolve()),
      }).catch((err: unknown) => {
        this.logger.debug(
          `Failed to reject invalid WebSocket handshake: ${getErrorMessage(err)}`,
        );
        if (!socket.destroyed) {
          socket.destroy();
        }
      });
    });
  }

  private async setupTelemetry(): Promise<
    AgentRuntimeRequestHooks | undefined
  > {
    const internalExporters = this.enableDevRoutes
      ? [
          new SimpleSpanProcessor(new ApiServerSpanExporter(this.traceDict)),
          new SimpleSpanProcessor(this.memoryExporter),
        ]
      : [];

    const requestHooks = await setupTelemetry(
      this.otelToCloud,
      internalExporters,
    );

    if (this.registerProcessors) {
      const tracerProvider = trace.getTracerProvider();
      this.registerProcessors(tracerProvider);
    }

    return requestHooks;
  }

  /**
   * Authenticates an incoming `http.IncomingMessage` using `authenticator`,
   * caching a valid {@link AuthenticatedCaller} per request instance.
   */
  private async authenticateRequest(
    req: http.IncomingMessage,
    authenticator: AdkRequestAuthenticator | undefined = this.authenticator,
  ): Promise<AuthenticatedCaller | null> {
    const cached = this.authenticatedCallers.get(req);
    if (cached !== undefined) {
      return cached;
    }
    if (authenticator === undefined) {
      return null;
    }
    let caller: AuthenticatedCaller | null | undefined;
    try {
      caller = await authenticator(req);
    } catch {
      this.logger.debug('Request authenticator rejected with an error.');
      return null;
    }
    if (!isValidAuthenticatedCaller(caller)) {
      return null;
    }
    this.authenticatedCallers.set(req, caller);
    return caller;
  }

  /**
   * Checks whether the authenticated caller for `req` is authorized to access
   * resources owned by `targetUserId`, sending `403 Forbidden` on mismatch.
   */
  private authorizeTargetUser(
    req: Request,
    res: Response,
    targetUserId: string,
  ): boolean {
    const caller = this.authenticatedCallers.get(req);
    if (
      caller !== undefined &&
      !isUserAuthorizedForTarget(caller, targetUserId)
    ) {
      sendForbidden(res);
      return false;
    }
    return true;
  }

  private getCallerStateOptions(req: Request): CallerStateKeyOptions {
    return {
      allowAppState:
        this.authenticator === undefined ||
        this.authenticatedCallers.get(req)?.kind === 'service',
    };
  }

  private async validateInboundUserMessage(
    raw: unknown,
    options: ValidateInboundUserContentOptions & {
      readonly uriContext: Omit<FileUriPolicyContext, 'mimeType'>;
    },
  ): Promise<Content | undefined> {
    const content = validateInboundUserContent(raw, options);
    if (content !== undefined) {
      await assertAllowedContentFileUris(
        content,
        this.fileUriPolicy,
        options.uriContext,
      );
    }
    return content;
  }

  private async assertAllowedSessionInitFileUris(
    events: readonly Event[],
    context: Omit<FileUriPolicyContext, 'mimeType'>,
  ): Promise<void> {
    for (const event of events) {
      if (event.content === undefined) {
        continue;
      }
      // Validate raw content/fileData/functionResponse shape first so malformed
      // fileData objects are never skipped by the live-artifact exemption.
      if (collectContentFileUris(event.content).length === 0) {
        continue;
      }
      const partsToValidate: Part[] = [];
      for (const part of event.content.parts ?? []) {
        if (isLiveArtifactPart(part)) {
          const {fileData: _liveArtifactFileData, ...rest} = part;
          if (Object.keys(rest).length > 0) {
            partsToValidate.push(rest);
          }
        } else {
          partsToValidate.push(part);
        }
      }
      await assertAllowedContentFileUris(
        {parts: partsToValidate},
        this.fileUriPolicy,
        context,
      );
    }
  }

  private async parseAndAuthorizeRunRequest(
    req: Request,
    res: Response,
  ): Promise<ParsedRunAgentRequest | undefined> {
    try {
      const {rawNewMessage, ...parsed} = parseRunAgentRequest(req.body);
      if (!this.authorizeTargetUser(req, res, parsed.userId)) {
        return undefined;
      }
      if (parsed.stateDelta !== undefined) {
        assertCallerAllowedStateKeys(
          parsed.stateDelta,
          'stateDelta',
          this.getCallerStateOptions(req),
        );
      }
      const newMessage = await this.validateInboundUserMessage(rawNewMessage, {
        fieldName: 'newMessage',
        uriContext: {
          source: 'http',
          appName: parsed.appName,
          userId: parsed.userId,
          sessionId: parsed.sessionId,
        },
      });
      return {
        ...parsed,
        ...(newMessage !== undefined ? {newMessage} : {}),
      };
    } catch (e: unknown) {
      if (e instanceof InputValidationError) {
        res.status(400).json({error: e.message});
        return undefined;
      }
      throw e;
    }
  }

  private async initA2A() {
    const appNames = await this.agentLoader.listAgents();
    const effectiveA2aAuth = this.a2aAuthenticator ?? this.authenticator;
    const authentication = effectiveA2aAuth
      ? toA2aUserBuilder(
          (req) => this.authenticatedCallers.get(req) ?? effectiveA2aAuth(req),
        )
      : undefined;

    for (const appName of appNames) {
      const hadCachedRunner = appName in this.runnerCache;
      let createdRunner: Runner | undefined;
      try {
        const agentCardPath = resolveAgentCardPath({
          appName,
          agentsDir: this.agentsDir,
          ownsAgentLoader: this.ownsAgentLoader,
        });
        const agentFile = await this.agentLoader.getAgentFile(appName);
        await using _bundleLease = agentFile.retain();
        const loaded = await agentFile.load();
        const agent = extractRootAgent(loaded);
        const adkApp = isApp(loaded) ? loaded : undefined;
        const runner = await this.getRunner(adkApp ?? agent, appName);
        if (!hadCachedRunner) {
          createdRunner = runner;
        }

        const sharedA2aOptions = {
          protocol: 'http',
          host: this.host,
          port: this.effectivePort,
          sessionService: this.sessionService,
          memoryService: this.memoryService,
          artifactService: this.artifactService,
          runner,
          authentication,
          allowUnauthenticated: authentication === undefined,
          fileUriPolicy: this.fileUriPolicy,
        };
        if (!agentCardPath && this.urlPrefix) {
          const advertisedBaseUrl = `http://${this.host}:${this.effectivePort}${this.urlPrefix}/a2a/${appName}`;
          const agentCard = await getA2AAgentCard(agent, [
            {url: `${advertisedBaseUrl}/jsonrpc`, transport: 'JSONRPC'},
            {url: `${advertisedBaseUrl}/rest`, transport: 'HTTP+JSON'},
          ]);
          const a2aApp = express();
          await toA2a(agent, {
            ...sharedA2aOptions,
            agentCard,
            app: a2aApp,
          });
          this.app.use(`/a2a/${appName}`, a2aApp);
        } else {
          await toA2a(agent, {
            ...sharedA2aOptions,
            basePath: `/a2a/${appName}`,
            ...(agentCardPath ? {agentCard: agentCardPath} : {}),
            app: this.app,
          });
        }
      } catch (e: unknown) {
        if (!hadCachedRunner && createdRunner) {
          if (this.runnerCache[appName] === createdRunner) {
            delete this.runnerCache[appName];
          }
          try {
            await createdRunner.close();
          } catch (closeError: unknown) {
            this.logger.warn(
              `Failed to close runner for A2A agent ${appName}: ${getErrorMessage(closeError)}`,
            );
          }
        }
        this.logger.error(
          `Failed to setup A2A agent ${appName}: ${getErrorMessage(e)}`,
        );
      }
    }
  }

  private startAgentChangeWatcher(): void {
    if (
      this.agentChangeWatcher ||
      this.ownsAgentLoader ||
      !this.reloadAgents ||
      !this.agentsDir
    ) {
      return;
    }

    try {
      const resolvedAgentsDir = path.resolve(this.agentsDir);
      const changeHandler = new AgentChangeEventHandler({
        agentLoader: this.agentLoader,
        runnersToClean: this.runnersToClean,
        agentsDir: resolvedAgentsDir,
      });
      const isSingleFile =
        fs.existsSync(resolvedAgentsDir) &&
        fs.statSync(resolvedAgentsDir).isFile();
      this.agentChangeWatcher = fs.watch(
        isSingleFile ? path.dirname(resolvedAgentsDir) : resolvedAgentsDir,
        isSingleFile ? {} : {recursive: true},
        changeHandler.createWatchListener(),
      );
      this.agentChangeWatcher.on('error', (err) => {
        this.logger.warn(`Agent file watcher error: ${getErrorMessage(err)}`);
      });
    } catch (err: unknown) {
      this.logger.warn(
        `Could not start agent file watcher: ${getErrorMessage(err)}`,
      );
    }
  }

  private async init() {
    this.startAgentChangeWatcher();
    const app = this.app;
    const requestHooks = await this.setupTelemetry();
    this.requestHooks = requestHooks;

    // On Agent Runtime the CPU is throttled once a request ends, so telemetry
    // is exported from the request path. Registered first, so every route,
    // including /health, A2A and rejected requests, is covered.
    if (requestHooks) {
      app.use(
        createAgentRuntimeMiddleware({
          hooks: requestHooks,
          logger: this.logger,
        }),
      );
    }

    // Registered before any route (including /health, /, /version) so the
    // DNS-rebinding guard applies to every endpoint, not just the ones
    // registered after this point. Origin cannot be relied on here: a
    // DNS-rebound page's requests look same-origin to the browser, which
    // omits Origin for them, so safe methods (GET/HEAD/OPTIONS) get the
    // same check as everything else.
    app.use((req: Request, res: Response, next: express.NextFunction) => {
      if (
        isDnsRebindingRequest(
          req.headers.host,
          this.host,
          this.allowedRequestHosts,
          req.rawHeaders,
        )
      ) {
        this.logger.warn(
          `Rejected request with Host ${formatHeaderForLog(req.headers.host)}: the server is bound to ` +
            `${this.host} and only loopback hosts are accepted. Set the ` +
            `allowedHosts server option (or --allowed_hosts on the CLI) to ` +
            `the host you are reaching this server through.`,
        );
        res
          .status(403)
          .type('text/plain')
          .send('Forbidden: possible DNS-rebinding request');
        return;
      }
      next();
    });

    // The Origin gate covers cross-origin state-changing requests, which the
    // Host guard above does not. Registered before the CORS block so a rejected
    // origin never receives Access-Control-Allow-Origin headers.
    app.use(createOriginCheckMiddleware(this.allowedOrigins, this.logger));

    // Registered before any route so that /, /health, /dev-ui and /version all
    // carry CORS headers, not only the routes declared further down.
    if (this.allowedOrigins.length > 0) {
      app.use(
        cors({
          // `cors` only emits the wildcard header for the literal '*' string.
          origin: this.allowedOrigins.includes('*') ? '*' : this.allowedOrigins,
          credentials: true,
        }),
      );
    }

    if (this.urlPrefix) {
      const prefixPath = this.urlPrefix;
      app.use((req: Request, _res: Response, next: express.NextFunction) => {
        if (req.path === prefixPath || req.path.startsWith(`${prefixPath}/`)) {
          const strippedPath = req.path.slice(prefixPath.length) || '/';
          req.url = `${strippedPath}${getQuerySuffix(req.url)}`;
        }
        next();
      });
    }

    // Registered immediately after CORS and before body parsing or routes so
    // public routes still succeed and unauthenticated callers receive 401 (with
    // CORS headers when `allowOrigins` is configured). CORS preflight requests
    // skip authentication only when `allowOrigins` is configured, because
    // `cors()` answers them first.
    app.use(async (req: Request, res: Response, next: express.NextFunction) => {
      try {
        if (
          isPublicServerRoute(req, {
            serveDebugUI: this.serveDebugUI,
            a2a: this.a2a,
          })
        ) {
          next();
          return;
        }

        const effectiveAuthenticator =
          this.a2a &&
          isA2aRequestPath(req.path) &&
          this.a2aAuthenticator !== undefined
            ? this.a2aAuthenticator
            : this.authenticator;
        if (effectiveAuthenticator === undefined) {
          next();
          return;
        }

        const caller = await this.authenticateRequest(
          req,
          effectiveAuthenticator,
        );
        if (caller === null) {
          sendUnauthorized(res);
          return;
        }
        next();
      } catch (e: unknown) {
        next(e);
      }
    });

    app.get('/health', (_req: Request, res: Response) => {
      res.status(200).send('OK');
    });

    if (this.serveDebugUI) {
      const redirectDevUiUrl = this.urlPrefix
        ? `${this.urlPrefix}/dev-ui/`
        : '/dev-ui/';

      app.get('/', (req: Request, res: Response) => {
        res.redirect(`${redirectDevUiUrl}${getQuerySuffix(req.url)}`);
      });
      // Registered before the static mount below so dynamic runtime config
      // always takes precedence over any bundled runtime-config.json on disk.
      app.get(
        '/dev-ui/assets/config/runtime-config.json',
        (_req: Request, res: Response) => {
          res.setHeader('Cache-Control', 'no-store');
          res.json({
            backendUrl: this.urlPrefix ?? '',
            ...(this.logoText && this.logoImageUrl
              ? {logo: {text: this.logoText, imageUrl: this.logoImageUrl}}
              : {}),
          });
        },
      );
      // Intentionally returns camelCase keys to match AdkApiServer's JSON
      // wire format rather than adk-python's snake_case (`logo_text` /
      // `logo_image_url`); the bundled Web UI reads runtime-config.json.
      app.get('/dev-ui/config', (_req: Request, res: Response) => {
        res.json({
          logoText: this.logoText ?? null,
          logoImageUrl: this.logoImageUrl ?? null,
        });
      });
      // Match only bare `/dev-ui` (not `/dev-ui/`): Express uses non-strict
      // routing by default, so an unguarded `/dev-ui` route would intercept
      // `/dev-ui/` and create an infinite 302 redirect loop.
      app.get(
        '/dev-ui',
        (req: Request, res: Response, next: express.NextFunction) => {
          if (req.path.toLowerCase() === '/dev-ui') {
            res.redirect(`${redirectDevUiUrl}${getQuerySuffix(req.url)}`);
            return;
          }
          next();
        },
      );
      app.use(
        '/dev-ui',
        express.static(getBrowserDir(), {
          setHeaders: (res: Response, path: string) => {
            if (path.endsWith('.js')) {
              res.setHeader('Content-Type', 'text/javascript');
            }
          },
        }),
      );
    } else {
      app.get('/', (req: Request, res: Response) => {
        res.status(200).send('OK');
      });
    }

    app.get('/version', (req: Request, res: Response) => {
      res.status(200).json({version});
    });

    app.use(
      express.json({
        limit: MAX_RAW_REQUEST_BODY_BYTES,
      }),
    );

    // Continues the Agent Engine request trace, when the request carries one,
    // for every route registered after this point, including A2A.
    app.use((req: Request, res: Response, next: express.NextFunction) => {
      runWithAgentEngineContext(req.headers, next);
    });

    app.use((req: Request, res: Response, next: express.NextFunction) => {
      this.logger.info(`${req.method} ${req.originalUrl}`);
      next();
    });

    const pathSegmentParams = [
      'appName',
      'userId',
      'sessionId',
      'evalSetId',
      'evalCaseId',
      'evalResultId',
      'eventId',
    ] as const;
    for (const paramName of pathSegmentParams) {
      app.param(
        paramName,
        (
          req: Request,
          res: Response,
          next: express.NextFunction,
          value: string,
        ) => {
          try {
            validateRequestPathSegment(value, paramName);
          } catch (e: unknown) {
            if (e instanceof InputValidationError) {
              res.status(400).json({error: e.message});
              return;
            }
            next(e);
            return;
          }
          if (
            paramName === 'userId' &&
            !this.authorizeTargetUser(req, res, value)
          ) {
            return;
          }
          next();
        },
      );
    }

    app.param(
      'artifactName',
      (
        _req: Request,
        res: Response,
        next: express.NextFunction,
        value: string,
      ) => {
        try {
          validateArtifactNameSegment(value, 'artifactName');
          next();
        } catch (e: unknown) {
          if (e instanceof InputValidationError) {
            res.status(400).json({error: e.message});
            return;
          }
          next(e);
        }
      },
    );

    app.param(
      'versionId',
      (
        _req: Request,
        res: Response,
        next: express.NextFunction,
        value: string,
      ) => {
        try {
          parseStrictVersionParam(value, 'versionId');
          next();
        } catch (e: unknown) {
          if (e instanceof InputValidationError) {
            res.status(400).json({error: e.message});
            return;
          }
          next(e);
        }
      },
    );

    app.get('/list-apps', async (req: Request, res: Response) => {
      try {
        if (parseBooleanQueryParam(req.query['detailed'], 'detailed')) {
          // Support loaders built against an older copy of this package (or
          // duck-typed loaders) that pass the brand check but omit listAgentsDetailed.
          const apps =
            typeof this.agentLoader.listAgentsDetailed === 'function'
              ? await this.agentLoader.listAgentsDetailed()
              : await BaseAgentLoader.prototype.listAgentsDetailed.call(
                  this.agentLoader,
                );
          res.json({apps} satisfies ListAppsResponse);
          return;
        }
        res.json(await this.agentLoader.listAgents());
      } catch (e: unknown) {
        if (e instanceof InputValidationError) {
          res.status(400).json({error: e.message});
          return;
        }
        const error = `Failed to list apps: ${getErrorMessage(e)}`;

        res.status(500).json({error});
        this.logger.error(error);

        return;
      }
    });

    const requireServiceCaller = createServiceOnlyMiddleware((req) =>
      this.authenticatedCallers.get(req),
    );

    if (this.enableDevRoutes) {
      // Both prefixes resolve to the same trace store: the dev UI asks under
      // `/dev/apps/<app>/`, while `adk api_server` clients use the bare path.
      // Traces are keyed by event and session id alone, so the app name in the
      // UI's path is not needed to answer.
      app.get(
        ['/debug/trace/:eventId', '/dev/apps/:appName/debug/trace/:eventId'],
        requireServiceCaller,
        (req: Request, res: Response) => {
          try {
            const eventId = req.params['eventId'];
            const eventDict = this.traceDict[eventId];

            if (!eventDict) {
              return res.status(404).json({error: 'Trace not found'});
            }

            return res.json(eventDict);
          } catch (e) {
            const error = `Failed to get trace: ${e}`;

            res.status(500).json({error});
            this.logger.error(error);

            return;
          }
        },
      );

      app.get(
        [
          '/debug/trace/session/:sessionId',
          '/dev/apps/:appName/debug/trace/session/:sessionId',
        ],
        requireServiceCaller,
        (req: Request, res: Response) => {
          try {
            const sessionId = req.params['sessionId'];
            const spans = this.memoryExporter.getFinishedSpans(sessionId);
            if (spans.length === 0) {
              return res.json([]);
            }
            const spanData = spans.map((span) => ({
              name: span.name,
              span_id: span.spanContext().spanId,
              trace_id: span.spanContext().traceId,
              start_time: hrTimeToNanoseconds(span.startTime),
              end_time: hrTimeToNanoseconds(span.endTime),
              attributes: {...span.attributes},
              parent_span_id: span.parentSpanContext?.spanId || null,
            }));

            return res.json(spanData);
          } catch (e) {
            const error = `Failed to get trace: ${e}`;

            res.status(500).json({error});
            this.logger.error(error);

            return;
          }
        },
      );

      app.get(
        '/apps/:appName/users/:userId/sessions/:sessionId/events/:eventId/graph',
        async (req: Request, res: Response) => {
          try {
            const appName = req.params['appName'];
            const userId = req.params['userId'];
            const sessionId = req.params['sessionId'];
            const eventId = req.params['eventId'];

            const session = await this.sessionService.getSession({
              appName,
              userId,
              sessionId,
            });

            if (!session) {
              res.status(404).json({error: `Session not found: ${sessionId}`});
              return;
            }

            const sessionEvents = session.events || [];
            const event = sessionEvents.find((e) => e.id === eventId);

            if (!event) {
              res.status(404).json({error: `Event not found: ${eventId}`});
              return;
            }

            const functionCalls = getFunctionCalls(event);
            const functionResponses = getFunctionResponses(event);
            const agentFile = await this.agentLoader.getAgentFile(appName);
            await using _bundleLease = agentFile.retain();
            const loaded = await agentFile.load();
            const rootAgent = extractRootAgent(loaded);

            const workflowHighlights = getWorkflowHighlights(
              sessionEvents,
              event,
            );
            if (workflowHighlights) {
              return res.send({
                dotSrc: await getAgentGraphAsDot(rootAgent, workflowHighlights),
              });
            }

            if (functionCalls.length > 0) {
              const functionCallHighlights: Array<[string, string]> = [];
              for (const functionCall of functionCalls) {
                functionCallHighlights.push([
                  event.author!,
                  functionCall.name!,
                ]);
              }

              return res.send({
                dotSrc: await getAgentGraphAsDot(
                  rootAgent,
                  functionCallHighlights,
                ),
              });
            }

            if (functionResponses.length > 0) {
              const functionCallHighlights: Array<[string, string]> = [];

              for (const functionResponse of functionResponses) {
                functionCallHighlights.push([
                  functionResponse.name!,
                  event.author!,
                ]);
              }

              return res.send({
                dotSrc: await getAgentGraphAsDot(
                  rootAgent!,
                  functionCallHighlights,
                ),
              });
            }

            return res.send({
              dotSrc: await getAgentGraphAsDot(rootAgent!, [
                [event.author!, ''],
              ]),
            });
          } catch (e: unknown) {
            if (e instanceof InputValidationError) {
              res.status(400).json({error: e.message});
              return;
            }
            const error = `Failed to get agent graph: ${e}`;

            res.status(500).json({error});
            this.logger.error(error);
            return;
          }
        },
      );

      // ---------------------- Agent structure graph endpoints ------------------
      // The dev UI's graph tab reads the app's structure from these two, under a
      // `/dev` prefix that marks them as debug-UI-only.
      app.get(
        '/dev/apps/:appName/build_graph',
        requireServiceCaller,
        async (req: Request, res: Response) => {
          const appName = req.params['appName'];
          try {
            const rootAgent = await this.loadRootTarget(appName);
            if (!rootAgent) {
              return res.status(404).json({error: `App not found: ${appName}`});
            }

            const agentFile = await this.agentLoader.getAgentFile(appName);
            return res.json(
              serializeAppInfo(
                appName,
                rootAgent,
                await agentFile.readReadme?.(),
              ),
            );
          } catch (e: unknown) {
            if (e instanceof InputValidationError) {
              res.status(400).json({error: e.message});
              return;
            }
            const error = `Failed to get app info: ${e}`;

            res.status(500).json({error});
            this.logger.error(error);
            return;
          }
        },
      );

      app.get(
        '/dev/apps/:appName/build_graph_image',
        requireServiceCaller,
        async (req: Request, res: Response) => {
          const appName = req.params['appName'];
          try {
            const rootAgent = await this.loadRootTarget(appName);
            if (!rootAgent) {
              return res.status(404).json({error: `App not found: ${appName}`});
            }

            const darkMode = String(req.query['dark_mode']) === 'true';
            const nodePath =
              typeof req.query['node'] === 'string' ? req.query['node'] : '';

            const target = nodePath
              ? navigateToNode(rootAgent, nodePath)
              : rootAgent;
            if (!target) {
              return res
                .status(404)
                .json({error: `Node not found: ${nodePath}`});
            }

            // One DOT per level, keyed by path, so the UI can preload the whole
            // app in a single request and re-render instantly as the user
            // navigates. A level that owns no workflow graph — a plain agent tree
            // — is drawn whole at its own path, which is why the requested level
            // is always present.
            const levels = collectSubWorkflows(target, nodePath);
            if (!levels.has(nodePath)) {
              levels.set(nodePath, target);
            }

            const results: Record<string, {dotSrc: string}> = {};
            for (const [path, level] of levels) {
              results[path] = {
                dotSrc: renderStructureGraphAsDot(
                  serializeAgent(level),
                  darkMode,
                ),
              };
            }

            // `dotSrc` for the requested level alongside the map: the UI reads
            // the map when it preloads every level, but reads `o.dotSrc` on the
            // single-level fetch it falls back to when a level is missing from
            // that preload. Returning only the map leaves that fallback blank.
            return res.json({
              ...results,
              dotSrc: results[nodePath]?.dotSrc,
            });
          } catch (e: unknown) {
            if (e instanceof InputValidationError) {
              res.status(400).json({error: e.message});
              return;
            }
            const error = `Failed to get app graph image: ${e}`;

            res.status(500).json({error});
            this.logger.error(error);
            return;
          }
        },
      );
    }

    // ------------------------- Session related endpoints ---------------------
    app.get(
      '/apps/:appName/users/:userId/sessions/:sessionId',
      async (req: Request, res: Response) => {
        try {
          const appName = req.params['appName'];
          const userId = req.params['userId'];
          const sessionId = req.params['sessionId'];

          const session = await this.sessionService.getSession({
            appName,
            userId,
            sessionId,
          });

          if (!session) {
            res.status(404).json({error: `Session not found: ${sessionId}`});
            return;
          }

          res.json(publicSession(session));
        } catch (e: unknown) {
          if (e instanceof InputValidationError) {
            res.status(400).json({error: e.message});
            return;
          }
          const error = `Failed to get session: ${e}`;

          res.status(500).json({error});
          this.logger.error(error);
        }
      },
    );

    app.get(
      '/apps/:appName/users/:userId/sessions',
      async (req: Request, res: Response) => {
        try {
          const appName = req.params['appName'];
          const userId = req.params['userId'];

          const sessions = await this.sessionService.listSessions({
            appName,
            userId,
          });

          res.json({
            ...sessions,
            sessions: sessions.sessions
              .filter((s) => !s.id.startsWith(EVAL_SESSION_ID_PREFIX))
              .map((s) => publicSession(s)),
          });
        } catch (e: unknown) {
          if (e instanceof InputValidationError) {
            res.status(400).json({error: e.message});
            return;
          }
          const error = `Failed to list sessions: ${e}`;

          res.status(500).json({error});
          this.logger.error(error);
        }
      },
    );

    // Deprecated: use `POST /apps/:appName/users/:userId/sessions` with
    // `ApiCreateSessionRequest` instead.
    app.post(
      '/apps/:appName/users/:userId/sessions/:sessionId',
      async (req: Request, res: Response) => {
        let sessionId: string | undefined;
        try {
          const appName = req.params['appName'];
          const userId = req.params['userId'];
          // Session services trim the ID they store, so preserve trimmed ID.
          sessionId = req.params['sessionId'].trim();
          if (!sessionId) {
            throw new InputValidationError('Session ID cannot be empty.');
          }
          validatePathSegment(sessionId, 'sessionId');
          const {state, events} = parseCreateSessionBody(
            req.body,
            this.getCallerStateOptions(req),
          ) satisfies ApiCreateSessionRequest;

          const createdSession = await this.createSession({
            appName,
            userId,
            sessionId,
            state,
            events,
          });
          res.json(createdSession);
        } catch (e: unknown) {
          this.handleCreateSessionError(res, e, sessionId);
        }
      },
    );

    app.post(
      '/apps/:appName/users/:userId/sessions',
      async (req: Request, res: Response) => {
        let sessionId: string | undefined;
        try {
          const appName = req.params['appName'];
          const userId = req.params['userId'];
          const parsedBody = parseCreateSessionBody(
            req.body,
            this.getCallerStateOptions(req),
          ) satisfies ApiCreateSessionRequest;
          sessionId = parsedBody.sessionId;

          if (sessionId !== undefined) {
            validateRequestPathSegment(sessionId, 'sessionId');
          }

          const createdSession = await this.createSession({
            appName,
            userId,
            sessionId,
            state: parsedBody.state,
            events: parsedBody.events,
          });
          res.json(createdSession);
        } catch (e: unknown) {
          this.handleCreateSessionError(res, e, sessionId);
        }
      },
    );

    app.delete(
      '/apps/:appName/users/:userId/sessions/:sessionId',
      async (req: Request, res: Response) => {
        try {
          const appName = req.params['appName'];
          const userId = req.params['userId'];
          const sessionId = req.params['sessionId'];

          const session = await this.sessionService.getSession({
            appName,
            userId,
            sessionId,
          });

          if (!session) {
            res.status(404).json({error: `Session not found: ${sessionId}`});
            return;
          }

          await this.sessionService.deleteSession({
            appName,
            userId,
            sessionId,
          });

          res.status(204).json({});
        } catch (e: unknown) {
          if (e instanceof InputValidationError) {
            res.status(400).json({error: e.message});
            return;
          }
          const error = `Failed to delete session: ${e}`;

          res.status(500).json({error});
          this.logger.error(error);
        }
      },
    );

    app.patch(
      '/apps/:appName/users/:userId/sessions/:sessionId',
      async (req: Request, res: Response) => {
        try {
          const appName = req.params['appName'];
          const userId = req.params['userId'];
          const sessionId = req.params['sessionId'];
          const {stateDelta} = parseUpdateSessionRequest(
            req.body,
            this.getCallerStateOptions(req),
          );

          const session = await this.sessionService.getSession({
            appName,
            userId,
            sessionId,
          });

          if (!session) {
            res.status(404).json({error: `Session not found: ${sessionId}`});
            return;
          }

          const stateUpdateEvent = createEvent({
            invocationId: `p-${randomUUID()}`,
            author: 'user',
            actions: createEventActions({stateDelta}),
          });

          await this.sessionService.appendEvent({
            session,
            event: stateUpdateEvent,
          });

          res.json(publicSession(session));
        } catch (e: unknown) {
          if (e instanceof InputValidationError) {
            res.status(400).json({error: e.message});
            return;
          }
          const error = `Failed to update session: ${getErrorMessage(e)}`;

          res.status(500).json({error});
          this.logger.error(error);
        }
      },
    );

    // ----------------------- Artifact related endpoints ----------------------
    app.post(
      '/apps/:appName/users/:userId/sessions/:sessionId/artifacts',
      async (req: Request, res: Response) => {
        try {
          const {appName, userId, sessionId} = req.params;
          const parsed = parseSaveArtifactRequest(req.body);
          const coords = {
            appName,
            userId,
            sessionId,
            filename: parsed.filename,
          };
          await this.authorizeArtifactFileData(parsed.artifact, coords);
          const version = await this.artifactService.saveArtifact({
            ...coords,
            ...parsed,
          });
          const ver = await this.artifactService.getArtifactVersion({
            ...coords,
            version,
          });
          res
            .status(ver ? 200 : 500)
            .json(ver ?? {error: 'Artifact metadata unavailable'});
        } catch (e: unknown) {
          if (e instanceof InputValidationError) {
            res.status(400).json({error: e.message});
            return;
          }
          this.logger.error(`Failed to save artifact: ${getErrorMessage(e)}`);
          res.status(500).json({error: 'Failed to save artifact'});
        }
      },
    );

    app.get(
      '/apps/:appName/users/:userId/sessions/:sessionId/artifacts/:artifactName',
      async (req: Request, res: Response) => {
        try {
          const appName = req.params['appName'];
          const userId = req.params['userId'];
          const sessionId = req.params['sessionId'];
          const artifactName = req.params['artifactName'];
          const versionParam = req.query['version'];
          const parsedVersion =
            versionParam !== undefined && versionParam !== ''
              ? parseStrictVersionParam(versionParam, 'version')
              : undefined;

          const artifact = await this.artifactService.loadArtifact({
            appName,
            userId,
            sessionId,
            filename: artifactName,
            ...(parsedVersion !== undefined ? {version: parsedVersion} : {}),
          });

          if (!artifact) {
            res
              .status(404)
              .json({error: `Artifact not found: ${artifactName}`});
            return;
          }

          res.json(artifact);
        } catch (e: unknown) {
          if (e instanceof InputValidationError) {
            res.status(400).json({error: e.message});
            return;
          }
          const error = `Failed to load artifact: ${e}`;

          res.status(500).json({error});
          this.logger.error(error);
        }
      },
    );

    app.get(
      '/apps/:appName/users/:userId/sessions/:sessionId/artifacts/:artifactName/versions/:versionId',
      async (req: Request, res: Response) => {
        try {
          const appName = req.params['appName'];
          const userId = req.params['userId'];
          const sessionId = req.params['sessionId'];
          const artifactName = req.params['artifactName'];
          const version = parseStrictVersionParam(
            req.params['versionId'],
            'versionId',
          );

          const artifact = await this.artifactService.loadArtifact({
            appName,
            userId,
            sessionId,
            filename: artifactName,
            version,
          });

          if (!artifact) {
            res
              .status(404)
              .json({error: `Artifact not found: ${artifactName}`});
            return;
          }

          res.json(artifact);
        } catch (e: unknown) {
          if (e instanceof InputValidationError) {
            res.status(400).json({error: e.message});
            return;
          }
          const error = `Failed to load artifact version: ${(e as Error).message}`;

          res.status(500).json({error});
          this.logger.error(error);
        }
      },
    );

    app.get(
      '/apps/:appName/users/:userId/sessions/:sessionId/artifacts',
      async (req: Request, res: Response) => {
        try {
          const appName = req.params['appName'];
          const userId = req.params['userId'];
          const sessionId = req.params['sessionId'];

          const artifactKeys = await this.artifactService.listArtifactKeys({
            appName,
            userId,
            sessionId,
          });

          res.json(artifactKeys);
        } catch (e: unknown) {
          if (e instanceof InputValidationError) {
            res.status(400).json({error: e.message});
            return;
          }
          const error = `Failed to list artifacts: ${e}`;

          res.status(500).json({error});
          this.logger.error(error);
        }
      },
    );

    app.get(
      '/apps/:appName/users/:userId/sessions/:sessionId/artifacts/:artifactName/versions',
      async (req: Request, res: Response) => {
        try {
          const appName = req.params['appName'];
          const userId = req.params['userId'];
          const sessionId = req.params['sessionId'];
          const artifactName = req.params['artifactName'];

          const artifactVersions = await this.artifactService.listVersions({
            appName,
            userId,
            sessionId,
            filename: artifactName,
          });

          res.json(artifactVersions);
        } catch (e: unknown) {
          if (e instanceof InputValidationError) {
            res.status(400).json({error: e.message});
            return;
          }
          const error = `Failed to list artifact versions: ${e}`;

          res.status(500).json({error});
          this.logger.error(error);
        }
      },
    );

    app.delete(
      '/apps/:appName/users/:userId/sessions/:sessionId/artifacts/:artifactName',
      async (req: Request, res: Response) => {
        try {
          const appName = req.params['appName'];
          const userId = req.params['userId'];
          const sessionId = req.params['sessionId'];
          const artifactName = req.params['artifactName'];

          await this.artifactService.deleteArtifact({
            appName,
            userId,
            sessionId,
            filename: artifactName,
          });

          res.status(204).json({});
        } catch (e: unknown) {
          if (e instanceof InputValidationError) {
            res.status(400).json({error: e.message});
            return;
          }
          const error = `Failed to delete artifact: ${e}`;

          res.status(500).json({error});
          this.logger.error(error);
        }
      },
    );

    // ------------------------ Memory related endpoints -----------------------
    app.patch(
      '/apps/:appName/users/:userId/memory',
      async (req: Request, res: Response) => {
        try {
          const appName = req.params['appName'];
          const userId = req.params['userId'];
          const {sessionId} = parseUpdateMemoryRequest(req.body);

          const session = await this.sessionService.getSession({
            appName,
            userId,
            sessionId,
          });
          if (!session) {
            res.status(404).json({error: `Session not found: ${sessionId}`});
            return;
          }

          await this.memoryService.addSessionToMemory(session);
          res.status(200).json({});
        } catch (e: unknown) {
          if (e instanceof InputValidationError) {
            res.status(400).json({error: e.message});
            return;
          }
          const error = `Failed to add session to memory: ${getErrorMessage(e)}`;

          res.status(500).json({error});
          this.logger.error(error);
        }
      },
    );

    // --------------------- Eval Sets related endpoints -----------------------
    if (this.enableDevRoutes) {
      app.post(
        ['/apps/:appName/eval-sets', '/dev/apps/:appName/eval-sets'],
        requireServiceCaller,
        async (req: Request, res: Response) => {
          try {
            const appName = req.params['appName'];
            const evalSetId = parseEvalSetIdFromCreateBody(req.body);
            const created = await this.evalSetsManager.createEvalSet(
              appName,
              evalSetId,
            );
            return res.status(200).json(created);
          } catch (e: unknown) {
            if (e instanceof InputValidationError) {
              return res.status(400).json({error: e.message});
            }
            const error = `Failed to create eval set: ${getErrorMessage(e)}`;
            this.logger.error(error);
            return res.status(500).json({error});
          }
        },
      );

      app.post(
        [
          '/apps/:appName/eval_sets/:evalSetId',
          '/dev/apps/:appName/eval_sets/:evalSetId',
        ],
        requireServiceCaller,
        async (req: Request, res: Response) => {
          try {
            const appName = req.params['appName'];
            const evalSetId = req.params['evalSetId'];
            await this.evalSetsManager.createEvalSet(appName, evalSetId);
            return res.status(200).json({});
          } catch (e: unknown) {
            if (e instanceof InputValidationError) {
              return res.status(400).json({error: e.message});
            }
            const error = `Failed to create eval set: ${getErrorMessage(e)}`;
            this.logger.error(error);
            return res.status(500).json({error});
          }
        },
      );

      app.get(
        ['/apps/:appName/eval-sets', '/dev/apps/:appName/eval-sets'],
        requireServiceCaller,
        async (req: Request, res: Response) => {
          try {
            const evalSetIds = await this.listEvalSetIds(req.params['appName']);
            const response: ListEvalSetsResponse = {evalSetIds};
            return res.json(response);
          } catch (e: unknown) {
            if (e instanceof InputValidationError) {
              return res.status(400).json({error: e.message});
            }
            const error = `Failed to list eval sets: ${getErrorMessage(e)}`;
            this.logger.error(error);
            return res.status(500).json({error});
          }
        },
      );

      app.get(
        ['/apps/:appName/eval_sets', '/dev/apps/:appName/eval_sets'],
        requireServiceCaller,
        async (req: Request, res: Response) => {
          try {
            return res.json(await this.listEvalSetIds(req.params['appName']));
          } catch (e: unknown) {
            if (e instanceof InputValidationError) {
              return res.status(400).json({error: e.message});
            }
            const error = `Failed to list eval sets: ${getErrorMessage(e)}`;
            this.logger.error(error);
            return res.status(500).json({error});
          }
        },
      );

      app.post(
        [
          '/apps/:appName/eval-sets/:evalSetId/add-session',
          '/dev/apps/:appName/eval-sets/:evalSetId/add-session',
          '/apps/:appName/eval_sets/:evalSetId/add_session',
          '/dev/apps/:appName/eval_sets/:evalSetId/add_session',
        ],
        requireServiceCaller,
        async (req: Request, res: Response) => {
          try {
            const appName = req.params['appName'];
            const evalSetId = req.params['evalSetId'];
            const rawBody: unknown = req.body ?? {};
            if (!isPlainRecord(rawBody)) {
              return res.status(400).json({
                error: 'Invalid add session request: expected a JSON object.',
              });
            }
            const evalId = assertPathSegmentParam(
              rawBody['evalId'] ?? rawBody['eval_id'],
              'evalId',
            );
            const sessionId = assertPathSegmentParam(
              rawBody['sessionId'] ?? rawBody['session_id'],
              'sessionId',
            );
            const userId = assertPathSegmentParam(
              rawBody['userId'] ?? rawBody['user_id'],
              'userId',
            );

            // `addEvalCase` validates the eval ID format below.
            const existingEvalSet = await this.evalSetsManager.getEvalSet(
              appName,
              evalSetId,
            );
            if (!existingEvalSet) {
              return res.status(400).json({
                error: `Eval set ${evalSetId} not found.`,
              });
            }

            if (existingEvalSet.evalCases.some((x) => x.evalId === evalId)) {
              return res.status(400).json({
                error: `Eval id ${evalId} already exists in ${evalSetId} eval set.`,
              });
            }

            const session = await this.sessionService.getSession({
              appName,
              userId,
              sessionId,
            });
            if (!session) {
              return res
                .status(404)
                .json({error: `Session not found: ${sessionId}`});
            }

            const invocations = convertSessionToEvalInvocations(session);
            const agentFile = await this.agentLoader.getAgentFile(appName);
            await using _bundleLease = agentFile.retain();
            const loaded = await agentFile.load();
            const rootAgent = extractRootAgent(loaded);
            const initialSessionState = createEmptyState(
              rootAgent,
              filterCallerAllowedState(session.state),
            );

            const newEvalCase: EvalCase = {
              evalId,
              conversation: invocations,
              sessionInput: {
                appName,
                userId,
                state: initialSessionState,
              },
              creationTimestamp: Date.now() / 1000,
            };

            await this.evalSetsManager.addEvalCase(
              appName,
              evalSetId,
              newEvalCase,
            );
            return res.status(200).json({});
          } catch (e: unknown) {
            if (
              e instanceof InputValidationError ||
              e instanceof NotFoundError
            ) {
              return res.status(400).json({error: e.message});
            }
            const error = `Failed to add session to eval set: ${getErrorMessage(e)}`;
            this.logger.error(error);
            return res.status(500).json({error});
          }
        },
      );

      app.get(
        [
          '/apps/:appName/eval_sets/:evalSetId/evals',
          '/dev/apps/:appName/eval_sets/:evalSetId/evals',
        ],
        requireServiceCaller,
        async (req: Request, res: Response) => {
          try {
            const appName = req.params['appName'];
            const evalSetId = req.params['evalSetId'];
            const evalSetData = await this.evalSetsManager.getEvalSet(
              appName,
              evalSetId,
            );
            if (!evalSetData) {
              return res.status(400).json({
                error: `Eval set ${evalSetId} not found.`,
              });
            }

            return res.json(evalSetData.evalCases.map((x) => x.evalId).sort());
          } catch (e: unknown) {
            if (e instanceof InputValidationError) {
              return res.status(400).json({error: e.message});
            }
            const error = `Failed to list evals: ${getErrorMessage(e)}`;
            this.logger.error(error);
            return res.status(500).json({error});
          }
        },
      );

      app.get(
        [
          '/apps/:appName/eval-sets/:evalSetId/eval-cases/:evalCaseId',
          '/dev/apps/:appName/eval-sets/:evalSetId/eval-cases/:evalCaseId',
          '/apps/:appName/eval_sets/:evalSetId/evals/:evalCaseId',
          '/dev/apps/:appName/eval_sets/:evalSetId/evals/:evalCaseId',
        ],
        requireServiceCaller,
        async (req: Request, res: Response) => {
          try {
            const appName = req.params['appName'];
            const evalSetId = req.params['evalSetId'];
            const evalCaseId = req.params['evalCaseId'];
            const evalCaseToFind = await this.evalSetsManager.getEvalCase(
              appName,
              evalSetId,
              evalCaseId,
            );
            if (evalCaseToFind) {
              return res.status(200).json(evalCaseToFind);
            }
            return res.status(404).json({
              error: `Eval set \`${evalSetId}\` or Eval \`${evalCaseId}\` not found.`,
            });
          } catch (e: unknown) {
            if (e instanceof InputValidationError) {
              return res.status(400).json({error: e.message});
            }
            if (e instanceof NotFoundError) {
              return res.status(404).json({error: e.message});
            }
            const error = `Failed to get eval case: ${getErrorMessage(e)}`;
            this.logger.error(error);
            return res.status(500).json({error});
          }
        },
      );

      app.put(
        [
          '/apps/:appName/eval-sets/:evalSetId/eval-cases/:evalCaseId',
          '/dev/apps/:appName/eval-sets/:evalSetId/eval-cases/:evalCaseId',
          '/apps/:appName/eval_sets/:evalSetId/evals/:evalCaseId',
          '/dev/apps/:appName/eval_sets/:evalSetId/evals/:evalCaseId',
        ],
        requireServiceCaller,
        async (req: Request, res: Response) => {
          try {
            const appName = req.params['appName'];
            const evalSetId = req.params['evalSetId'];
            const evalCaseId = req.params['evalCaseId'];
            const rawBody: unknown = req.body ?? {};
            if (!isPlainRecord(rawBody)) {
              return res.status(400).json({
                error: 'Invalid EvalCase: expected a JSON object.',
              });
            }
            const rawBodyEvalId = rawBody['evalId'] ?? rawBody['eval_id'];
            if (
              rawBodyEvalId !== undefined &&
              rawBodyEvalId !== null &&
              typeof rawBodyEvalId !== 'string'
            ) {
              return res.status(400).json({
                error: 'Invalid EvalCase: evalId must be a string.',
              });
            }
            if (
              rawBodyEvalId !== undefined &&
              rawBodyEvalId !== null &&
              rawBodyEvalId.length > 0 &&
              rawBodyEvalId !== evalCaseId
            ) {
              return res.status(400).json({
                error:
                  'Eval id in EvalCase should match the eval id in the API route.',
              });
            }

            const updatedEvalCase = normalizeEvalCase({
              ...rawBody,
              evalId: evalCaseId,
            });
            if (updatedEvalCase.sessionInput?.state !== undefined) {
              assertCallerAllowedStateKeys(
                updatedEvalCase.sessionInput.state,
                'sessionInput.state',
                this.getCallerStateOptions(req),
              );
            }
            for (const invocation of updatedEvalCase.conversation ?? []) {
              await assertAllowedContentFileUris(
                invocation.userContent,
                this.fileUriPolicy,
                {source: 'eval', appName},
              );
            }
            await this.evalSetsManager.updateEvalCase(
              appName,
              evalSetId,
              updatedEvalCase,
            );
            return res.status(200).json({});
          } catch (e: unknown) {
            if (e instanceof NotFoundError) {
              return res.status(404).json({error: e.message});
            }
            if (e instanceof InputValidationError) {
              return res.status(400).json({error: e.message});
            }
            const error = `Failed to update eval case: ${getErrorMessage(e)}`;
            this.logger.error(error);
            return res.status(500).json({error});
          }
        },
      );

      app.delete(
        [
          '/apps/:appName/eval-sets/:evalSetId/eval-cases/:evalCaseId',
          '/dev/apps/:appName/eval-sets/:evalSetId/eval-cases/:evalCaseId',
          '/apps/:appName/eval_sets/:evalSetId/evals/:evalCaseId',
          '/dev/apps/:appName/eval_sets/:evalSetId/evals/:evalCaseId',
        ],
        requireServiceCaller,
        async (req: Request, res: Response) => {
          try {
            const appName = req.params['appName'];
            const evalSetId = req.params['evalSetId'];
            const evalCaseId = req.params['evalCaseId'];
            await this.evalSetsManager.deleteEvalCase(
              appName,
              evalSetId,
              evalCaseId,
            );
            return res.status(200).json({});
          } catch (e: unknown) {
            if (e instanceof InputValidationError) {
              return res.status(400).json({error: e.message});
            }
            if (e instanceof NotFoundError) {
              return res.status(404).json({error: e.message});
            }
            const error = `Failed to delete eval case: ${getErrorMessage(e)}`;
            this.logger.error(error);
            return res.status(500).json({error});
          }
        },
      );

      app.post(
        [
          '/apps/:appName/eval-sets/:evalSetId/run',
          '/dev/apps/:appName/eval-sets/:evalSetId/run',
        ],
        requireServiceCaller,
        async (req: Request, res: Response) => {
          const runEvalResults = await this.executeRunEval(req, res);
          if (runEvalResults !== undefined) {
            const response: RunEvalResponse = {runEvalResults};
            return res.json(response);
          }
          return undefined;
        },
      );

      app.post(
        [
          '/apps/:appName/eval_sets/:evalSetId/run_eval',
          '/dev/apps/:appName/eval_sets/:evalSetId/run_eval',
        ],
        requireServiceCaller,
        async (req: Request, res: Response) => {
          const runEvalResults = await this.executeRunEval(req, res);
          if (runEvalResults !== undefined) {
            return res.json(runEvalResults);
          }
          return undefined;
        },
      );

      // ----------------------- Eval Results related endpoints ----------------
      app.get(
        [
          '/apps/:appName/eval-results/:evalResultId',
          '/dev/apps/:appName/eval-results/:evalResultId',
          '/apps/:appName/eval_results/:evalResultId',
          '/dev/apps/:appName/eval_results/:evalResultId',
        ],
        requireServiceCaller,
        async (req: Request, res: Response) => {
          try {
            const appName = req.params['appName'];
            const evalResultId = req.params['evalResultId'];
            const evalSetResult =
              await this.evalSetResultsManager.getEvalSetResult(
                appName,
                evalResultId,
              );
            return res.json(evalSetResult);
          } catch (e: unknown) {
            if (e instanceof InputValidationError) {
              return res.status(400).json({error: e.message});
            }
            if (e instanceof NotFoundError) {
              return res.status(404).json({error: e.message});
            }
            const error = `Failed to get eval result: ${getErrorMessage(e)}`;
            this.logger.error(error);
            return res.status(500).json({error});
          }
        },
      );

      app.get(
        ['/apps/:appName/eval-results', '/dev/apps/:appName/eval-results'],
        requireServiceCaller,
        async (req: Request, res: Response) => {
          try {
            const evalResultIds = await this.listEvalResultIds(
              req.params['appName'],
            );
            const response: ListEvalResultsResponse = {evalResultIds};
            return res.json(response);
          } catch (e: unknown) {
            if (e instanceof InputValidationError) {
              return res.status(400).json({error: e.message});
            }
            const error = `Failed to list eval results: ${getErrorMessage(e)}`;
            this.logger.error(error);
            return res.status(500).json({error});
          }
        },
      );

      app.get(
        ['/apps/:appName/eval_results', '/dev/apps/:appName/eval_results'],
        requireServiceCaller,
        async (req: Request, res: Response) => {
          try {
            return res.json(
              await this.listEvalResultIds(req.params['appName']),
            );
          } catch (e: unknown) {
            if (e instanceof InputValidationError) {
              return res.status(400).json({error: e.message});
            }
            const error = `Failed to list eval results: ${getErrorMessage(e)}`;
            this.logger.error(error);
            return res.status(500).json({error});
          }
        },
      );

      app.get(
        '/apps/:appName/eval_metrics',
        requireServiceCaller,
        (req: Request, res: Response) => {
          try {
            validateRequestPathSegment(req.params['appName'], 'appName');
            return res.json(getRegisteredEvalMetrics());
          } catch (e: unknown) {
            if (e instanceof InputValidationError) {
              return res.status(400).json({error: e.message});
            }
            const error = `Failed to list eval metrics: ${getErrorMessage(e)}`;
            this.logger.error(error);
            return res.status(500).json({error});
          }
        },
      );

      app.get(
        ['/apps/:appName/metrics-info', '/dev/apps/:appName/metrics-info'],
        requireServiceCaller,
        (req: Request, res: Response) => {
          try {
            validateRequestPathSegment(req.params['appName'], 'appName');
            const response: ListMetricsInfoResponse = {
              metricsInfo: getRegisteredEvalMetrics(),
            };
            return res.json(response);
          } catch (e: unknown) {
            if (e instanceof InputValidationError) {
              return res.status(400).json({error: e.message});
            }
            const error = `Failed to list metrics info: ${getErrorMessage(e)}`;
            this.logger.error(error);
            return res.status(500).json({error});
          }
        },
      );
    }

    // -------------------------- Run related endpoints ------------------------
    app.post('/run', async (req: Request, res: Response) => {
      const parsed = await this.parseAndAuthorizeRunRequest(req, res);
      if (!parsed) {
        return;
      }
      const {
        appName,
        userId,
        sessionId,
        newMessage,
        invocationId,
        stateDelta,
        customMetadata,
      } = parsed;
      let session: Session | undefined;
      try {
        session = await this.sessionService.getSession({
          appName,
          userId,
          sessionId,
        });
      } catch (e: unknown) {
        if (e instanceof InputValidationError) {
          res.status(400).json({error: e.message});
          return;
        }
        const error = `Failed to get session: ${getErrorMessage(e)}`;
        res.status(500).json({error});
        this.logger.error(error);
        return;
      }

      if (!session) {
        res.status(404).json({error: `Session not found: ${sessionId}`});
        return;
      }

      const abortController = new AbortController();
      let responseCompleted = false;

      // `req` can emit 'close' as soon as its body is read, so only an early
      // close of the response aborts the run.
      res.on('close', () => {
        if (!responseCompleted) {
          this.logger.info(
            `HTTP connection closed. Aborting agent execution for session ${sessionId}`,
          );
          abortController.abort();
        }
      });

      const events: Event[] = [];
      try {
        for await (const e of new Aclosing(
          this.executeAgentRun({
            appName,
            userId,
            sessionId,
            newMessage,
            invocationId,
            stateDelta,
            customMetadata,
            abortSignal: abortController.signal,
          }),
        )) {
          events.push(e);
        }

        responseCompleted = true;
        res.json(events);
      } catch (e: unknown) {
        if (events.length === 0 && e instanceof SessionNotFoundError) {
          responseCompleted = true;
          res.status(404).json({error: getErrorMessage(e)});
          return;
        }
        const error = `Failed to run agent: ${e}`;

        res.status(500).json({error, events});
        this.logger.error(error);
      }
    });

    // Agent Engine callers send the remote method in `class_method`, use
    // snake_case field names, and omit `appName` when the server hosts a single
    // app. The reasoning engine routes accept both spellings of every field.
    const readReasoningEngineBody = (
      req: Request,
      res: Response,
    ): Promise<Record<string, unknown> | undefined> => {
      const isParsed =
        req.body && (Object.keys(req.body).length > 0 || !req.readable);
      if (isParsed) {
        return Promise.resolve(isPlainRecord(req.body) ? req.body : {});
      }
      return new Promise((resolve) => {
        // Some clients send a Content-Type that `express.json` does not
        // match, so read the body here with the same size limit.
        const chunks: Buffer[] = [];
        let rawBodyBytes = 0;
        let rejected = false;
        req.on('data', (chunk: Buffer | string) => {
          if (rejected) {
            return;
          }
          const buf = typeof chunk === 'string' ? Buffer.from(chunk) : chunk;
          rawBodyBytes += buf.length;
          if (rawBodyBytes > MAX_RAW_REQUEST_BODY_BYTES) {
            rejected = true;
            chunks.length = 0;
            res.status(413).json({error: 'Request body is too large.'});
            resolve(undefined);
            return;
          }
          chunks.push(buf);
        });
        req.on('error', () => {
          if (rejected) {
            return;
          }
          rejected = true;
          chunks.length = 0;
          this.logger.error('Failed to read raw request body');
          if (!res.headersSent) {
            res.status(400).json({error: 'Request body is not valid JSON.'});
          }
          resolve(undefined);
        });
        req.on('end', () => {
          if (rejected) {
            return;
          }
          const rawBody = Buffer.concat(chunks).toString('utf-8');
          let body: unknown = {};
          if (rawBody) {
            try {
              body = JSON.parse(rawBody);
            } catch {
              this.logger.error('Failed to parse raw body as JSON');
              res.status(400).json({error: 'Request body is not valid JSON.'});
              resolve(undefined);
              return;
            }
            if (
              typeof body !== 'object' ||
              body === null ||
              Array.isArray(body)
            ) {
              this.logger.error('Failed to parse raw body as JSON');
              res.status(400).json({error: 'Request body is not valid JSON.'});
              resolve(undefined);
              return;
            }
          }
          resolve(isPlainRecord(body) ? body : {});
        });
      });
    };

    /** Returns the first value of `keys` found across `sources`, in order. */
    const pickField = (
      sources: ReadonlyArray<Record<string, unknown>>,
      keys: readonly string[],
    ): unknown => {
      for (const source of sources) {
        for (const key of keys) {
          const value = source[key];
          if (value !== undefined && value !== null) {
            return value;
          }
        }
      }
      return undefined;
    };

    const reasoningEngineQueryMethods: ReadonlyArray<string | undefined> = [
      undefined,
      'query',
      'async_query',
      'stream_query',
      'async_stream_query',
    ];

    type ReasoningEngineRequest =
      | {status: number; error: string}
      | {
          status?: undefined;
          classMethod?: string;
          appName: string;
          userId: string;
          sessionId?: string;
          rawNewMessage?: unknown;
          stateDelta?: Record<string, unknown>;
          customMetadata?: Record<string, unknown>;
          runConfig?: RunConfig;
          state?: Record<string, unknown>;
        };

    const resolveReasoningEngineRequest = async (
      body: Record<string, unknown>,
      req: Request,
    ): Promise<ReasoningEngineRequest> => {
      const caller = this.authenticatedCallers.get(req);
      const input = isPlainRecord(body['input']) ? body['input'] : {};
      const sources = [input, body];

      const rawClassMethod = pickField([body], ['class_method', 'classMethod']);
      if (rawClassMethod !== undefined && typeof rawClassMethod !== 'string') {
        return {
          status: 400,
          error: `Unsupported class_method: ${JSON.stringify(rawClassMethod)}`,
        };
      }
      const classMethod = rawClassMethod;

      let appName: string;
      let userId: string;
      let sessionId: string | undefined;
      try {
        const rawAppName = pickField(sources, ['appName', 'app_name']);
        if (rawAppName !== undefined) {
          appName = assertPathSegmentParam(rawAppName, 'appName');
        } else {
          const usesAgentEngineProtocol =
            classMethod !== undefined ||
            pickField(sources, ['message']) !== undefined;
          const apps = usesAgentEngineProtocol
            ? await this.agentLoader.listAgents()
            : [];
          if (apps.length !== 1) {
            return {status: 400, error: 'appName is required in input'};
          }
          appName = assertPathSegmentParam(apps[0], 'appName');
        }

        const rawUserId = pickField(sources, ['user_id', 'userId']);
        if (rawUserId !== undefined) {
          userId = assertPathSegmentParam(rawUserId, 'userId');
        } else if (caller?.kind === 'user') {
          userId = assertPathSegmentParam(caller.userId, 'userId');
        } else {
          userId = 'default-user';
        }

        const rawSessionId = pickField(sources, ['session_id', 'sessionId']);
        sessionId =
          rawSessionId !== undefined
            ? assertTrimmedPathSegmentParam(rawSessionId, 'sessionId')
            : undefined;
      } catch (e: unknown) {
        if (e instanceof InputValidationError) {
          return {status: 400, error: e.message};
        }
        throw e;
      }

      if (caller !== undefined && !isUserAuthorizedForTarget(caller, userId)) {
        return {status: 403, error: 'Forbidden'};
      }

      const stateOptions = this.getCallerStateOptions(req);
      const stateDelta = pickField(sources, ['state_delta', 'stateDelta']);
      const stateDeltaError = getCallerStateError(
        stateDelta,
        'stateDelta',
        stateOptions,
      );
      if (stateDeltaError) {
        return {status: 400, error: stateDeltaError};
      }
      const customMetadata = pickField(sources, [
        'custom_metadata',
        'customMetadata',
      ]);
      const rawRunConfig = pickField(sources, ['run_config', 'runConfig']);
      const state = pickField([input], ['state']);
      const stateError = getCallerStateError(state, 'state', stateOptions);
      if (stateError) {
        return {status: 400, error: stateError};
      }

      return {
        classMethod,
        appName,
        userId,
        sessionId,
        rawNewMessage: pickField(sources, [
          'newMessage',
          'new_message',
          'message',
        ]),
        stateDelta: isPlainRecord(stateDelta) ? stateDelta : undefined,
        customMetadata: isPlainRecord(customMetadata)
          ? customMetadata
          : undefined,
        runConfig: isPlainRecord(rawRunConfig)
          ? toCallerRunConfig(rawRunConfig)
          : undefined,
        state: isPlainRecord(state) ? state : undefined,
      };
    };

    const prepareReasoningEngineQuery = async (
      request: Extract<ReasoningEngineRequest, {status?: undefined}>,
      res: Response,
    ): Promise<{sessionId: string; newMessage?: Content} | undefined> => {
      if (!reasoningEngineQueryMethods.includes(request.classMethod)) {
        res
          .status(400)
          .json({error: `Unsupported class_method: ${request.classMethod}`});
        return undefined;
      }
      const effectiveSessionId = request.sessionId ?? 'default-session';
      const newMessage = await this.validateInboundUserMessage(
        request.rawNewMessage,
        {
          fieldName: 'message',
          allowString: true,
          uriContext: {
            source: 'reasoning_engine',
            appName: request.appName,
            userId: request.userId,
            sessionId: effectiveSessionId,
          },
        },
      );
      const session = await this.sessionService.getOrCreateSession({
        appName: request.appName,
        userId: request.userId,
        sessionId: effectiveSessionId,
        state: {},
      });
      return {
        sessionId: session.id,
        ...(newMessage !== undefined ? {newMessage} : {}),
      };
    };

    app.post('/api/reasoning_engine', async (req: Request, res: Response) => {
      const body = await readReasoningEngineBody(req, res);
      if (body === undefined) {
        return;
      }
      const events: Event[] = [];
      let runStarted = false;
      try {
        const request = await resolveReasoningEngineRequest(body, req);
        if (request.status !== undefined) {
          res.status(request.status).json({error: request.error});
          return;
        }
        const {classMethod, appName, userId, sessionId} = request;

        switch (classMethod) {
          case 'create_session':
          case 'async_create_session': {
            const created = await this.sessionService.createSession({
              appName,
              userId,
              state: request.state ?? {},
              ...(sessionId ? {sessionId} : {}),
            });
            res.json({output: publicSession(created)});
            return;
          }
          case 'get_session':
          case 'async_get_session': {
            if (!sessionId) {
              res.status(400).json({error: 'session_id is required'});
              return;
            }
            const session = await this.sessionService.getSession({
              appName,
              userId,
              sessionId,
            });
            if (!session) {
              res.status(404).json({error: `Session not found: ${sessionId}`});
              return;
            }
            res.json({output: publicSession(session)});
            return;
          }
          case 'list_sessions':
          case 'async_list_sessions': {
            const listed = await this.sessionService.listSessions({
              appName,
              userId,
            });
            res.json({
              output: {
                ...listed,
                sessions: listed.sessions
                  .filter((s) => !s.id.startsWith(EVAL_SESSION_ID_PREFIX))
                  .map((s) => publicSession(s)),
              },
            });
            return;
          }
          case 'delete_session':
          case 'async_delete_session': {
            if (!sessionId) {
              res.status(400).json({error: 'session_id is required'});
              return;
            }
            await this.sessionService.deleteSession({
              appName,
              userId,
              sessionId,
            });
            res.json({output: null});
            return;
          }
          default:
            break;
        }

        const prepared = await prepareReasoningEngineQuery(request, res);
        if (!prepared) {
          return;
        }
        const abortController = new AbortController();
        // `req` can emit 'close' as soon as its body is read, so only an
        // early close of the response aborts the run.
        res.on('close', () => {
          if (!res.writableEnded) {
            abortController.abort();
          }
        });
        runStarted = true;
        for await (const e of new Aclosing(
          this.executeAgentRun({
            appName,
            userId,
            sessionId: prepared.sessionId,
            // `Runner.runAsync` accepts a run with no new message, which this
            // route has always allowed.
            newMessage: prepared.newMessage,
            stateDelta: request.stateDelta,
            customMetadata: request.customMetadata,
            runConfig: request.runConfig,
            abortSignal: abortController.signal,
          }),
        )) {
          events.push(e);
        }
        res.json({output: events});
      } catch (e: unknown) {
        if (!runStarted && e instanceof InputValidationError) {
          res.status(400).json({error: e.message});
          return;
        }
        if (!runStarted && e instanceof AlreadyExistsError) {
          res.status(409).json({error: e.message});
          return;
        }
        if (events.length === 0 && e instanceof SessionNotFoundError) {
          res.status(404).json({error: getErrorMessage(e)});
          return;
        }
        const error = `Failed to run agent via Reasoning Engine API: ${e}`;
        res.status(500).json({error, output: events});
        this.logger.error(error);
      }
    });

    app.post(
      '/api/stream_reasoning_engine',
      async (req: Request, res: Response) => {
        const body = await readReasoningEngineBody(req, res);
        if (body === undefined) {
          return;
        }
        let streaming = false;
        let runStarted = false;
        try {
          const request = await resolveReasoningEngineRequest(body, req);
          if (request.status !== undefined) {
            res.status(request.status).json({error: request.error});
            return;
          }
          const {appName, userId} = request;
          const prepared = await prepareReasoningEngineQuery(request, res);
          if (!prepared) {
            return;
          }
          const abortController = new AbortController();
          // `req` can emit 'close' as soon as its body is read, so only an
          // early close of the response aborts the run.
          res.on('close', () => {
            if (!res.writableEnded) {
              abortController.abort();
            }
          });

          // Headers go out with the first event, so a failure before it still
          // gets a clean error status.
          const startStream = () => {
            if (!streaming) {
              streaming = true;
              res.setHeader('Content-Type', 'application/json');
              res.setHeader('Cache-Control', 'no-cache');
            }
          };
          runStarted = true;
          for await (const event of new Aclosing(
            this.executeAgentRun({
              appName,
              userId,
              sessionId: prepared.sessionId,
              // `Runner.runAsync` accepts a run with no new message.
              newMessage: prepared.newMessage,
              stateDelta: request.stateDelta,
              customMetadata: request.customMetadata,
              runConfig: request.runConfig,
              abortSignal: abortController.signal,
            }),
          )) {
            startStream();
            res.write(`${JSON.stringify(event)}\n`);
          }
          startStream();
          res.end();
        } catch (e: unknown) {
          if (!runStarted && e instanceof InputValidationError) {
            res.status(400).json({error: e.message});
            return;
          }
          if (!runStarted && e instanceof AlreadyExistsError) {
            res.status(409).json({error: e.message});
            return;
          }
          if (!streaming && e instanceof SessionNotFoundError) {
            res.status(404).json({error: getErrorMessage(e)});
            return;
          }
          const error = `Failed to run agent via Reasoning Engine API: ${e}`;
          this.logger.error(error);
          if (!streaming) {
            res.status(500).json({error});
          } else if (!res.writableEnded) {
            res.end(`${JSON.stringify({error})}\n`);
          }
        }
      },
    );

    app.post('/run_sse', async (req: Request, res: Response) => {
      const parsed = await this.parseAndAuthorizeRunRequest(req, res);
      if (!parsed) {
        return;
      }
      const {
        appName,
        userId,
        sessionId,
        newMessage,
        invocationId,
        streaming,
        stateDelta,
        customMetadata,
      } = parsed;

      let session: Session | undefined;
      try {
        session = await this.sessionService.getSession({
          appName,
          userId,
          sessionId,
        });
      } catch (e: unknown) {
        if (e instanceof InputValidationError) {
          res.status(400).json({error: e.message});
          return;
        }
        const error = `Failed to get session: ${getErrorMessage(e)}`;
        res.status(500).json({error});
        this.logger.error(error);
        return;
      }

      if (!session) {
        const error = `Session not found: ${sessionId}`;

        res.status(404).json({error});
        this.logger.error(error);
        return;
      }

      const abortController = new AbortController();
      let responseCompleted = false;

      // `req` can emit 'close' as soon as its body is read, so only an early
      // close of the response aborts the run.
      res.on('close', () => {
        if (!responseCompleted) {
          this.logger.info(
            `HTTP connection closed. Aborting agent SSE execution for session ${sessionId}`,
          );
          abortController.abort();
        }
      });

      try {
        res.setHeader('Cache-Control', 'no-cache');
        res.setHeader('Content-Type', 'text/event-stream');
        res.setHeader('Connection', 'keep-alive');
        res.flushHeaders();

        for await (const event of new Aclosing(
          this.executeAgentRun({
            appName,
            userId,
            sessionId,
            newMessage,
            invocationId,
            stateDelta,
            customMetadata,
            runConfig: {
              streamingMode: streaming ? StreamingMode.SSE : StreamingMode.NONE,
            },
            abortSignal: abortController.signal,
          }),
        )) {
          res.write(`data: ${JSON.stringify(event)}\n\n`);
        }

        responseCompleted = true;
        res.end();
      } catch (e: unknown) {
        if (res.headersSent) {
          if (!responseCompleted) {
            const error = (e as Error).message;
            this.logger.error(error);
            try {
              res.end(`data: ${JSON.stringify({error})}\n\n`);
            } catch {
              // Ignore errors from res.end when the response has already been sent.
            }
          }
        } else {
          if (e instanceof SessionNotFoundError) {
            res.status(404).json({error: getErrorMessage(e)});
            return;
          }
          const error = `Failed to run agent: ${e}`;

          res.status(500).json({error});
          this.logger.error(error);
        }
      }
    });
  }

  async start(): Promise<void> {
    await this.init();

    return new Promise((resolve, reject) => {
      this.server = this.app.listen(this.port, this.host, async () => {
        try {
          process.env.ADK_API_SERVER_PORT = this.effectivePort.toString();
          if (this.a2a) {
            await this.initA2A();
          }

          console.log(`
+-----------------------------------------------------------------------------+
| ADK API Server started                                                      |
|                                                                             |
| For local testing, access at ${this.url}.${''.padStart(39 - this.url.length)}       |
+-----------------------------------------------------------------------------+`);
          resolve();
        } catch (error) {
          this.logger.error('Error during AdkApiServer startup:', error);
          reject(error);
        }
      });

      this.server.on(
        'upgrade',
        (req: http.IncomingMessage, socket: Duplex, head: Buffer) => {
          void runWithAgentEngineContext(req.headers, () =>
            this.handleWebSocketUpgrade(req, socket, head),
          ).catch((error: unknown) => {
            this.logger.error(
              `Unhandled error in WebSocket upgrade handler: ${getErrorMessage(error)}`,
            );
            if (!socket.destroyed) {
              socket.destroy();
            }
          });
        },
      );

      this.server.on('error', (err: unknown) => {
        if ((err as {code: string}).code === 'EADDRINUSE') {
          const error = new Error();
          error.cause = err;
          error.message = `Port ${this.port} is already in use`;
          reject(error);
        } else {
          reject(err);
        }
      });
    });
  }

  private async handleWebSocketUpgrade(
    req: http.IncomingMessage,
    socket: Duplex,
    head: Buffer,
  ): Promise<void> {
    // Attach an error listener immediately so socket resets during async
    // pre-upgrade checks never surface as uncaught 'error' events.
    socket.on('error', (error: unknown) => {
      this.logger.debug(
        `WebSocket upgrade socket error: ${getErrorMessage(error)}`,
      );
    });

    const requestHooks = this.requestHooks;
    let endRequestPromise: Promise<void> | undefined;
    const endRequest = (): Promise<void> => {
      if (!requestHooks) {
        return Promise.resolve();
      }
      endRequestPromise ??= (async () => {
        try {
          await requestHooks.onRequestEnd();
        } catch (error: unknown) {
          this.logger.warn('Telemetry request-end hook failed.', error);
        }
      })();
      return endRequestPromise;
    };
    if (requestHooks) {
      try {
        requestHooks.onRequestStart();
      } catch (error: unknown) {
        this.logger.warn('Telemetry request-start hook failed.', error);
      }
      socket.once('close', () => {
        void endRequest();
      });
    }

    const reqUrl = parseUpgradeRequestUrl(req);
    if (reqUrl === null) {
      await rejectUpgrade({
        socket,
        statusLine: '400 Bad Request',
        endRequest,
      });
      return;
    }

    const prefixedRunLivePath = this.urlPrefix
      ? `${this.urlPrefix}/run_live`
      : undefined;
    if (
      reqUrl.pathname !== '/run_live' &&
      reqUrl.pathname !== prefixedRunLivePath
    ) {
      await rejectUpgrade({
        socket,
        statusLine: '404 Not Found',
        endRequest,
      });
      return;
    }

    if (
      isDnsRebindingRequest(
        req.headers.host,
        this.host,
        this.allowedRequestHosts,
        req.rawHeaders,
      )
    ) {
      this.logger.warn(
        `Rejected WebSocket upgrade with Host ${formatHeaderForLog(req.headers.host)}: ` +
          `the server is bound to ${this.host} and only loopback hosts are accepted. ` +
          'Set the allowedHosts server option (or --allowed_hosts on the CLI) to ' +
          'the host you are reaching this server through.',
      );
      await rejectUpgrade({
        socket,
        statusLine: '403 Forbidden',
        endRequest,
      });
      return;
    }

    if (
      req.headers.origin !== undefined &&
      !isRequestOriginAllowed(
        req.headers.origin,
        req.headers,
        this.allowedOrigins,
      )
    ) {
      this.logger.warn(
        `Forbidden WebSocket upgrade: origin not allowed ` +
          `(host: ${formatHeaderForLog(req.headers.host)}, origin: ` +
          `${formatHeaderForLog(req.headers.origin)})`,
      );
      await rejectUpgrade({
        socket,
        statusLine: '403 Forbidden',
        endRequest,
      });
      return;
    }

    let caller: AuthenticatedCaller | null = null;
    if (this.authenticator !== undefined) {
      caller = await this.authenticateRequest(req);
      if (caller === null) {
        await rejectUpgrade({
          socket,
          statusLine: '401 Unauthorized',
          extraHeaders: {
            'WWW-Authenticate': WWW_AUTHENTICATE_BEARER_HEADER,
          },
          endRequest,
        });
        return;
      }
    }

    if (req.method !== 'GET') {
      await rejectUpgrade({
        socket,
        statusLine: '405 Method Not Allowed',
        extraHeaders: {Allow: 'GET'},
        endRequest,
      });
      return;
    }

    const wsUpgrade = req.headers.upgrade;
    const wsKey = req.headers['sec-websocket-key'];
    const wsVersion = req.headers['sec-websocket-version'];
    if (
      typeof wsUpgrade !== 'string' ||
      wsUpgrade.toLowerCase() !== 'websocket' ||
      typeof wsKey !== 'string' ||
      !WS_KEY_REGEX.test(wsKey) ||
      typeof wsVersion !== 'string' ||
      wsVersion.trim() !== '13'
    ) {
      await rejectUpgrade({
        socket,
        statusLine: '400 Bad Request',
        endRequest,
      });
      return;
    }

    const appName =
      reqUrl.searchParams.get('app_name') ??
      reqUrl.searchParams.get('appName') ??
      '';
    const userId =
      reqUrl.searchParams.get('user_id') ??
      reqUrl.searchParams.get('userId') ??
      '';
    const sessionId =
      reqUrl.searchParams.get('session_id') ??
      reqUrl.searchParams.get('sessionId') ??
      '';
    const modalitiesParam = reqUrl.searchParams.getAll('modalities');

    if (
      getPathSegmentError(appName, 'appName') !== undefined ||
      getPathSegmentError(userId, 'userId') !== undefined ||
      getPathSegmentError(sessionId, 'sessionId') !== undefined
    ) {
      await rejectUpgrade({
        socket,
        statusLine: '400 Bad Request',
        endRequest,
      });
      return;
    }

    // Authorize caller against userId before loading the session so an
    // authenticated user cannot probe another user's session IDs via 404 vs 403.
    if (caller !== null && !isUserAuthorizedForTarget(caller, userId)) {
      await rejectUpgrade({
        socket,
        statusLine: '403 Forbidden',
        endRequest,
      });
      return;
    }

    const responseModalities: Modality[] = [];
    for (const modality of modalitiesParam) {
      if (!isAllowedLiveModality(modality)) {
        await rejectUpgrade({
          socket,
          statusLine: '400 Bad Request',
          endRequest,
        });
        return;
      }
      responseModalities.push(modality);
    }

    let session: Session | undefined;
    try {
      session = await this.sessionService.getSession({
        appName,
        userId,
        sessionId,
      });
    } catch (e: unknown) {
      if (e instanceof InputValidationError) {
        await rejectUpgrade({
          socket,
          statusLine: '400 Bad Request',
          endRequest,
        });
        return;
      }
      this.logger.error(
        `Failed to load session for run_live WebSocket: ${getErrorMessage(e)}`,
      );
      await rejectUpgrade({
        socket,
        statusLine: '500 Internal Server Error',
        endRequest,
      });
      return;
    }
    if (!session) {
      await rejectUpgrade({
        socket,
        statusLine: '404 Not Found',
        endRequest,
      });
      return;
    }

    if (socket.destroyed || !socket.writable || socket.readableEnded) {
      await endRequest();
      if (!socket.destroyed) {
        socket.destroy();
      }
      return;
    }

    const abortController = new AbortController();
    let activeWs: DeferredCloseWebSocket | undefined;
    let closeHandshakeStarted = false;
    let protocolClosed = false;
    let pendingProtocolClose: Promise<void> | null = null;
    const isOpen = (targetWs = activeWs): boolean =>
      targetWs !== undefined &&
      !protocolClosed &&
      !closeHandshakeStarted &&
      targetWs.readyState === WebSocket.OPEN;
    const isAborted = (): boolean =>
      protocolClosed || closeHandshakeStarted || abortController.signal.aborted;
    const liveRequestQueue = new LiveRequestQueue({
      maxSize: MAX_WS_INBOUND_QUEUE_MESSAGES,
      maxBytes: MAX_WS_INBOUND_QUEUE_BYTES,
      highWaterMark: WS_INBOUND_QUEUE_HIGH_WATER_MESSAGES,
      highWaterBytes: WS_INBOUND_QUEUE_HIGH_WATER_BYTES,
      onPause: () => {
        if (isOpen()) {
          activeWs?.pause();
        }
      },
      onResume: () => {
        if (isOpen()) {
          activeWs?.resume();
        }
      },
    });

    const abortSession = (targetWs: DeferredCloseWebSocket): void => {
      protocolClosed = true;
      targetWs.pause();
      liveRequestQueue.clearAndClose();
      abortController.abort();
    };

    const terminateForOutboundLimit = (
      targetWs: DeferredCloseWebSocket,
    ): void => {
      this.logger.warn(
        'Closing run_live WebSocket: outbound buffer limit exceeded.',
      );
      abortSession(targetWs);
      targetWs.terminate();
    };

    const flushAndClose = (code: number, reason: string): Promise<void> => {
      pendingProtocolClose ??= (async () => {
        await endRequest();
        activeWs?.releaseCloseGate();
        if (activeWs) {
          closeWebSocketWithTimeout({ws: activeWs, code, reason});
        }
      })();
      return pendingProtocolClose;
    };

    const closeWithError = (
      targetWs: DeferredCloseWebSocket,
      error: LiveInboundCloseError,
    ): void => {
      if (error.logMessage !== undefined) {
        this.logger.warn(error.logMessage);
      }
      abortSession(targetWs);
      void flushAndClose(error.code, error.reason);
    };

    const liveInboundGate = new LiveInboundGate({
      queue: liveRequestQueue,
      fileUriPolicy: this.fileUriPolicy,
      uriContext: {
        source: 'websocket',
        appName,
        userId,
        sessionId,
      },
      // Disallow functionResponse on /run_live because live sessions execute
      // tools server-side and do not accept client-forged tool responses.
      validateContent: (rawContent) =>
        validateInboundUserContent(rawContent, {
          fieldName: 'LiveRequest.content',
          allowFunctionResponse: false,
        }),
      isOpen: () => isOpen(),
      onCloseError: (error) => {
        if (activeWs !== undefined) {
          closeWithError(activeWs, error);
        }
      },
    });

    const flushAndReleaseDeferredClose = (): Promise<void> => {
      pendingProtocolClose ??= (async () => {
        await endRequest();
        if (
          activeWs &&
          !activeWs.flushDeferredClose() &&
          activeWs.readyState === WebSocket.OPEN
        ) {
          activeWs.terminate();
        }
      })();
      return pendingProtocolClose;
    };

    const ws = await new Promise<DeferredCloseWebSocket | null>((resolve) => {
      let settled = false;
      const onSocketClose = () => {
        this.wsClientErrorEndRequests.delete(socket);
        if (!settled) {
          settled = true;
          resolve(null);
        }
      };
      socket.once('close', onSocketClose);
      this.wsClientErrorEndRequests.set(socket, endRequest);

      this.wss.handleUpgrade(req, socket, head, (upgradedWs) => {
        this.wsClientErrorEndRequests.delete(socket);
        socket.off('close', onSocketClose);
        activeWs = upgradedWs;

        // Attach handlers synchronously inside handleUpgrade so pipelined
        // `head` frames cannot emit unhandled 'error' events or bypass hooks.
        upgradedWs.on('error', (error: unknown) => {
          this.logger.debug(
            `run_live WebSocket error: ${getErrorMessage(error)}`,
          );
          abortSession(upgradedWs);
          if (upgradedWs.hasDeferredClose) {
            void flushAndReleaseDeferredClose();
          } else if (upgradedWs.readyState !== WebSocket.CLOSED) {
            upgradedWs.terminate();
          }
        });

        upgradedWs.setCloseHooks(() => {
          // Fires on both peer Close frames (`receiverOnConclude`) and
          // ws-detected frame errors (`receiverOnError`). Answer after
          // `endRequest()` finishes so telemetry flushes before close.
          closeHandshakeStarted = true;
          liveRequestQueue.close();
          abortController.abort();
        });

        upgradedWs.on('ping', (data: Buffer) => {
          if (!isOpen(upgradedWs)) {
            return;
          }
          if (!sendWebSocketPong({ws: upgradedWs, data})) {
            terminateForOutboundLimit(upgradedWs);
          }
        });

        upgradedWs.on('message', (data: RawData) => {
          if (!isOpen(upgradedWs)) {
            return;
          }
          const payload = rawDataToBuffer(data);
          let parsed: unknown;
          try {
            parsed = JSON.parse(payload.toString('utf-8'));
          } catch {
            this.logger.warn('Invalid WebSocket LiveRequest JSON payload.');
            abortSession(upgradedWs);
            void flushAndClose(1007, 'Invalid live request');
            return;
          }
          // Valid non-object JSON (primitives, arrays) is logged and ignored to
          // preserve backwards compatibility; only malformed JSON closes with 1007.
          if (!isLiveRequestObject(parsed)) {
            this.logger.warn(
              'Ignoring non-object WebSocket LiveRequest payload.',
            );
            return;
          }
          liveInboundGate.submit(parsed, payload.byteLength);
        });

        // `ws`'s `socketOnEnd` transitions to CLOSING without emitting 'close'
        // or arming a timer when outbound bytes remain buffered, so abort the
        // session here and let `finally` arm the bounded close timeout.
        socket.once('end', () => {
          closeHandshakeStarted = true;
          liveRequestQueue.close();
          abortController.abort();
        });

        upgradedWs.on('close', () => {
          liveRequestQueue.clearAndClose();
          abortController.abort();
        });

        if (!settled) {
          settled = true;
          resolve(upgradedWs);
        }
      });
    });

    if (ws === null) {
      await endRequest();
      return;
    }

    const sendWsText = (text: string): boolean => {
      if (!isOpen(ws)) {
        return false;
      }
      if (!sendWebSocketText({ws, text})) {
        terminateForOutboundLimit(ws);
        return false;
      }
      return true;
    };

    try {
      if (head.length > 0 || socket.readableLength > 0) {
        // `ws` unshifts `head` and resumes the socket on nextTick, so yield
        // one turn to drain buffered bad/close frames before loading.
        await new Promise<void>((resolve) => setImmediate(resolve));
      }
      if (isAborted()) {
        return;
      }
      await liveInboundGate.waitForPending(abortController.signal);
      if (isAborted()) {
        return;
      }
      // Resolve the app through the loader first, so an unknown app name
      // never reaches the `.env` lookup.
      const agentFile = await this.agentLoader.getAgentFile(appName);
      this.currentAppNameRef.value = appName;
      this.loadAgentDotenv(appName);
      await using _bundleLease = agentFile.retain();
      const loaded = await agentFile.load();
      const runner = await this.getRunner(loaded, appName);
      if (isAborted()) {
        return;
      }
      const runConfig: RunConfig =
        responseModalities.length > 0 ? {responseModalities} : {};

      this.beginRunnerRun(runner);
      try {
        for await (const event of new Aclosing(
          runner.runLive({
            userId: session.userId,
            sessionId: session.id,
            liveRequestQueue,
            runConfig,
            abortSignal: abortController.signal,
          }),
        )) {
          if (protocolClosed || closeHandshakeStarted) {
            break;
          }
          if (!sendWsText(JSON.stringify(publicEvent(event)))) {
            break;
          }
        }
      } finally {
        await this.endRunnerRun(runner);
      }
    } catch (e: unknown) {
      if (!protocolClosed && !closeHandshakeStarted) {
        protocolClosed = true;
        this.logger.error(`Error in run_live WebSocket: ${getErrorMessage(e)}`);
        await flushAndClose(1011, 'Internal server error');
      }
    } finally {
      liveRequestQueue.clearAndClose();
      if (pendingProtocolClose !== null) {
        await pendingProtocolClose;
      } else {
        await endRequest();
        if (pendingProtocolClose !== null) {
          await pendingProtocolClose;
        } else if (!ws.flushDeferredClose() && !protocolClosed) {
          closeWebSocketWithTimeout({ws, code: 1000});
        }
      }
    }
  }

  stop(): Promise<void> {
    if (this.stopPromise) {
      return this.stopPromise;
    }
    const promise = this.stopImpl().finally(() => {
      if (this.stopPromise === promise) {
        this.stopPromise = undefined;
      }
    });
    this.stopPromise = promise;
    return promise;
  }

  private async stopImpl(): Promise<void> {
    this.agentChangeWatcher?.close();
    this.agentChangeWatcher = undefined;
    if (this.runnerLocks.size > 0) {
      await Promise.allSettled([...this.runnerLocks.values()]);
    }
    const runners = [
      ...Object.values(this.runnerCache),
      ...this.retiredRunners,
    ];
    for (const key of Object.keys(this.runnerCache)) {
      delete this.runnerCache[key];
    }
    this.retiredRunners.clear();

    let primaryError: unknown;
    let hasPrimaryError = false;
    try {
      await Promise.all([closeRunners(runners), ...this.closingRetiredRunners]);
    } catch (error: unknown) {
      primaryError = error;
      hasPrimaryError = true;
    }
    try {
      if (this.ownsAgentLoader) {
        await this.agentLoader.disposeAll();
      }
    } catch (error: unknown) {
      if (!hasPrimaryError) {
        primaryError = error;
        hasPrimaryError = true;
      }
    } finally {
      try {
        await this.closeHttpServer();
      } catch (error: unknown) {
        if (!hasPrimaryError) {
          primaryError = error;
          hasPrimaryError = true;
        }
      } finally {
        await this.closeSessionService();
      }
    }
    if (hasPrimaryError) {
      throw primaryError;
    }
  }

  private closeHttpServer(): Promise<void> {
    const server = this.server;
    // A failed `start()` (EADDRINUSE) and an already-closed server both leave
    // `this.server` assigned, and `close()` on either rejects with
    // ERR_SERVER_NOT_RUNNING. Neither has a listener left, so both are stopped.
    if (!server?.listening) {
      return Promise.resolve();
    }
    return new Promise<void>((resolve, reject) => {
      server.close((err) => {
        if (err) {
          reject(err);
          return;
        }

        console.log(`
+-----------------------------------------------------------------------------+
| ADK API Server stopped                                                      |
+-----------------------------------------------------------------------------+`);
        resolve();
      });
    });
  }

  private closeSessionService(): Promise<void> {
    if (!this.ownsSessionService) {
      return Promise.resolve();
    }
    this.sessionServiceClosePromise ??= closeClosableService(
      this.sessionService,
      this.logger,
    );
    return this.sessionServiceClosePromise;
  }

  private async authorizeArtifactFileData(
    artifact: Part,
    scope: {appName: string; userId: string; sessionId: string},
  ): Promise<void> {
    if (artifact.fileData == null) return;
    if (!isArtifactRef(artifact)) {
      return assertAllowedContentFileUris(
        {parts: [artifact]},
        this.fileUriPolicy,
        {source: 'http', ...scope},
      );
    }
    const p = parseArtifactUri(artifact.fileData.fileUri);
    const sameSess =
      p?.sessionId === undefined || p.sessionId === scope.sessionId;
    if (
      !p ||
      p.appName !== scope.appName ||
      p.userId !== scope.userId ||
      !sameSess
    ) {
      throw new InputValidationError('Invalid artifact reference scope.');
    }
    validateArtifactNameSegment(p.filename, 'artifact.fileData.fileUri');
  }

  /**
   * Loads an app's root agent for the structure-graph endpoints, or returns
   * undefined when no app goes by that name.
   *
   * Membership is checked against `listAgents()` rather than by matching the
   * loader's error text, so an app that exists but throws while loading still
   * surfaces as a 500 with its real cause instead of a misleading 404.
   */
  private async loadRootTarget(
    appName: string,
  ): Promise<GraphTarget | undefined> {
    const apps = await this.agentLoader.listAgents();
    if (!apps.includes(appName)) {
      return undefined;
    }

    const agentFile = await this.agentLoader.getAgentFile(appName);
    await using _bundleLease = agentFile.retain();
    const loaded = await agentFile.load();

    return extractRootAgent(loaded);
  }

  private async createSession({
    appName,
    userId,
    sessionId,
    state,
    events,
  }: {
    appName: string;
    userId: string;
    sessionId?: string;
    state: Record<string, unknown>;
    events: Event[];
  }): Promise<Session> {
    await this.assertAllowedSessionInitFileUris(events, {
      source: 'session_init',
      appName,
      userId,
      ...(sessionId !== undefined ? {sessionId} : {}),
    });
    const createdSession = await this.sessionService.createSession({
      appName,
      userId,
      state,
      ...(sessionId !== undefined ? {sessionId} : {}),
    });
    this.logger.debug(`New session created: ${createdSession.id}`);

    for (const event of events) {
      await this.sessionService.appendEvent({
        session: createdSession,
        event: markRestored(event),
      });
    }

    return publicSession(createdSession);
  }

  private handleCreateSessionError(
    res: Response,
    e: unknown,
    sessionId?: string,
  ): void {
    if (e instanceof InputValidationError) {
      res.status(400).json({error: e.message});
      return;
    }
    if (e instanceof AlreadyExistsError) {
      res.status(409).json({
        error:
          sessionId !== undefined
            ? `Session already exists: ${sessionId}`
            : getErrorMessage(e),
      });
      return;
    }
    const error = `Failed to create session: ${getErrorMessage(e)}`;
    res.status(500).json({error});
    this.logger.error(error);
  }

  /**
   * Loads the `.env` file of a registered app into `process.env`. Call it only
   * after `agentLoader.getAgentFile(appName)` succeeds.
   */
  private loadAgentDotenv(appName: string): void {
    validatePathSegment(appName, 'appName');
    if (!this.agentsDir) {
      return;
    }
    if (fs.existsSync(this.agentsDir) && fs.statSync(this.agentsDir).isFile()) {
      loadDotenvForAgent(
        path.basename(this.agentsDir),
        path.dirname(this.agentsDir),
      );
      return;
    }
    loadDotenvForAgent(appName, this.agentsDir);
  }

  private beginRunnerRun(runner: Runner): void {
    this.activeRunCounts.set(
      runner,
      (this.activeRunCounts.get(runner) ?? 0) + 1,
    );
  }

  private async endRunnerRun(runner: Runner): Promise<void> {
    const remaining = (this.activeRunCounts.get(runner) ?? 0) - 1;
    if (remaining > 0) {
      this.activeRunCounts.set(runner, remaining);
      return;
    }

    this.activeRunCounts.delete(runner);
    if (!this.a2a && this.retiredRunners.delete(runner)) {
      await this.closeRetiredRunner(runner);
    }
  }

  private async retireRunner(runner: Runner): Promise<void> {
    if (!this.a2a && (this.activeRunCounts.get(runner) ?? 0) === 0) {
      await this.closeRetiredRunner(runner);
      return;
    }
    this.retiredRunners.add(runner);
  }

  private async closeRetiredRunner(runner: Runner): Promise<void> {
    const closePromise = closeRunners([runner]).finally(() => {
      this.closingRetiredRunners.delete(closePromise);
    });
    this.closingRetiredRunners.add(closePromise);
    await closePromise;
  }

  private resolvePluginBaseDir(): string {
    return resolveDirectoryBase(this.agentsDir);
  }

  private async withRunnerLock<T>(
    appName: string,
    fn: () => Promise<T>,
  ): Promise<T> {
    const previous = this.runnerLocks.get(appName) ?? Promise.resolve();
    let release: () => void = () => {};
    const current = new Promise<void>((resolve) => {
      release = resolve;
    });
    this.runnerLocks.set(appName, current);
    try {
      await previous;
      return await fn();
    } finally {
      if (this.runnerLocks.get(appName) === current) {
        this.runnerLocks.delete(appName);
      }
      release();
    }
  }

  private async getRunner(
    agentOrApp: RunnableRoot | App,
    appName: string,
  ): Promise<Runner> {
    let retirePromise: Promise<void> | undefined;
    const runner = await this.withRunnerLock(appName, async () => {
      const isAppInstance = isApp(agentOrApp);
      const agent = isAppInstance ? agentOrApp.rootAgent : agentOrApp;
      const shouldClean = this.runnersToClean.delete(appName);
      const previousRunner = this.runnerCache[appName];
      if (shouldClean || !previousRunner || previousRunner.agent !== agent) {
        const appPlugins = isAppInstance ? (agentOrApp.plugins ?? []) : [];
        const extraPluginInstances =
          this.extraPlugins.length > 0
            ? await loadExtraPlugins(this.extraPlugins, {
                baseDir: this.resolvePluginBaseDir(),
                logger: this.logger,
                existingPluginNames: appPlugins.map((plugin) => plugin.name),
              })
            : [];
        this.runnerCache[appName] = new Runner({
          app: isAppInstance ? agentOrApp : undefined,
          appName,
          agent,
          ...(extraPluginInstances.length > 0
            ? {plugins: extraPluginInstances}
            : {}),
          memoryService: this.memoryService,
          sessionService: this.sessionService,
          artifactService: this.artifactService,
          credentialService: this.credentialService,
        });
        if (previousRunner) {
          // Start retiring before releasing the lock so stop() tracks it, then
          // await outside so concurrent cache hits do not wait on cleanup.
          retirePromise = this.retireRunner(previousRunner);
        }
      }

      return this.runnerCache[appName];
    });
    if (retirePromise) {
      await retirePromise;
    }
    return runner;
  }

  private async listEvalSetIds(appName: string): Promise<string[]> {
    try {
      return await this.evalSetsManager.listEvalSets(appName);
    } catch (e: unknown) {
      if (e instanceof NotFoundError) {
        // A missing storage location means the app has no eval sets yet.
        this.logger.warn(`Listing eval sets: ${e.message}`);
        return [];
      }
      throw e;
    }
  }

  private async listEvalResultIds(appName: string): Promise<string[]> {
    return this.evalSetResultsManager.listEvalSetResults(appName);
  }

  private async executeRunEval(
    req: Request,
    res: Response,
  ): Promise<RunEvalResult[] | undefined> {
    try {
      const appName = req.params['appName'];
      const evalSetId = req.params['evalSetId'];
      const rawBody: unknown = req.body === undefined ? {} : req.body;
      const {evalIds: targetCaseIds, evalMetrics} =
        parseRunEvalRequest(rawBody);

      const evalSet = await this.evalSetsManager.getEvalSet(appName, evalSetId);
      if (!evalSet) {
        res.status(400).json({
          error: `Eval set ${evalSetId} not found.`,
        });
        return undefined;
      }

      const evalCases =
        targetCaseIds.length > 0
          ? evalSet.evalCases.filter((e) => targetCaseIds.includes(e.evalId))
          : evalSet.evalCases;

      const agentFile = await this.agentLoader.getAgentFile(appName);
      this.loadAgentDotenv(appName);
      await using _bundleLease = agentFile.retain();
      const loaded = await agentFile.load();
      const rootAgent = extractRootAgent(loaded);
      if (!('subAgents' in rootAgent)) {
        res.status(400).json({
          error: 'Evaluation requires a BaseAgent rootAgent.',
        });
        return undefined;
      }

      const resetFunc = agentFile.getResetFunc?.();

      const runEvalResults: RunEvalResult[] = [];
      const evalCaseResults: EvalCaseResult[] = [];
      for await (const evalResult of new Aclosing(
        runEvals(
          {[evalSetId]: evalCases},
          rootAgent,
          resetFunc,
          evalMetrics.length > 0 ? evalMetrics : undefined,
          /* printDetailedResults= */ false,
          new InMemorySessionService(),
          new InMemoryArtifactService(),
        ),
      )) {
        const sessionDetails =
          evalResult.session_details &&
          publicSession(evalResult.session_details);
        runEvalResults.push({
          ...(evalResult.eval_set_file !== undefined
            ? {evalSetFile: evalResult.eval_set_file}
            : {}),
          evalSetId,
          evalId: evalResult.eval_id,
          finalEvalStatus: evalResult.final_eval_status,
          ...(evalResult.eval_metric_results !== undefined
            ? {evalMetricResults: evalResult.eval_metric_results}
            : {}),
          overallEvalMetricResults: evalResult.overall_eval_metric_results,
          evalMetricResultPerInvocation:
            evalResult.eval_metric_result_per_invocation,
          ...(evalResult.user_id !== undefined
            ? {userId: evalResult.user_id}
            : {}),
          sessionId: evalResult.session_id,
          ...(sessionDetails !== undefined ? {sessionDetails} : {}),
        });
        evalCaseResults.push(evalResult);
      }

      await this.evalSetResultsManager.saveEvalSetResult({
        appName,
        evalSetId,
        evalCaseResults,
      });

      return runEvalResults;
    } catch (e: unknown) {
      if (e instanceof InputValidationError) {
        res.status(400).json({error: e.message});
        return undefined;
      }
      const error = `Failed to run eval: ${getErrorMessage(e)}`;
      this.logger.error(error);
      res.status(500).json({error});
      return undefined;
    }
  }

  private async *executeAgentRun(options: {
    appName: string;
    userId: string;
    sessionId: string;
    newMessage?: Content;
    invocationId?: string;
    stateDelta?: Record<string, unknown>;
    customMetadata?: Record<string, unknown>;
    runConfig?: RunConfig;
    abortSignal: AbortSignal;
  }): AsyncGenerator<Event> {
    validatePathSegment(options.appName, 'appName');
    // Resolve the agent first, so an unknown appName never loads a .env file.
    const agentFile = await this.agentLoader.getAgentFile(options.appName);
    this.currentAppNameRef.value = options.appName;
    this.loadAgentDotenv(options.appName);
    await using _bundleLease = agentFile.retain();
    const loaded = await agentFile.load();
    const runner = await this.getRunner(loaded, options.appName);

    this.beginRunnerRun(runner);
    try {
      // Every run endpoint streams through here, so events leave without
      // ADK-internal customMetadata.
      for await (const event of new Aclosing(
        runner.runAsync({
          userId: options.userId,
          sessionId: options.sessionId,
          newMessage: options.newMessage,
          invocationId: options.invocationId,
          runConfig: options.runConfig,
          stateDelta: options.stateDelta,
          customMetadata: options.customMetadata,
          abortSignal: options.abortSignal,
        }),
      )) {
        yield publicEvent(event);
      }
    } finally {
      await this.endRunnerRun(runner);
    }
  }
}

/**
 * Extracts the root agent or workflow node from a loaded agent or {@link App}.
 */
function extractRootAgent(loaded: RunnableRoot | App): RunnableRoot {
  return isApp(loaded) ? loaded.rootAgent : loaded;
}

/**
 * Closed allowlist of {@link RunConfig} keys that an untrusted HTTP caller may
 * supply on Reasoning Engine run requests.
 */
const CALLER_ALLOWED_RUN_CONFIG_KEYS: ReadonlySet<string> = new Set([
  'streamingMode',
  'maxLlmCalls',
  'speechConfig',
  'responseModalities',
  'outputAudioTranscription',
  'inputAudioTranscription',
  'enableAffectiveDialog',
  'proactivity',
  'realtimeInputConfig',
  'contextWindowCompression',
]);

/**
 * Extracts only caller-safe {@link RunConfig} fields in `camelCase`, skipping
 * unlisted keys, prototype-polluting keys, non-positive or non-safe-integer
 * `maxLlmCalls`, and `streamingMode` values other than `'none'` or `'sse'`.
 */
function toCallerRunConfig(raw: Record<string, unknown>): RunConfig {
  const filtered: Record<string, unknown> = {};
  for (const [key, value] of camelCaseEntries(raw)) {
    if (!CALLER_ALLOWED_RUN_CONFIG_KEYS.has(key) || value === undefined) {
      continue;
    }
    if (key === 'maxLlmCalls') {
      if (
        typeof value === 'number' &&
        Number.isSafeInteger(value) &&
        value > 0
      ) {
        filtered[key] = value;
      }
      continue;
    }
    if (key === 'streamingMode') {
      if (value === StreamingMode.NONE || value === StreamingMode.SSE) {
        filtered[key] = value;
      }
      continue;
    }
    filtered[key] = camelCaseKeysDeep(value);
  }
  return filtered as RunConfig;
}

interface ValidateInboundUserContentOptions {
  readonly fieldName: string;
  readonly allowString?: boolean;
  readonly allowFunctionResponse?: boolean;
}

/**
 * Validates and normalizes an untrusted inbound user `Content` payload,
 * enforcing plain-object shape (or string when `allowString` is true), `role`
 * in `(undefined, null, 'user')` (normalizing omitted/`null` to `'user'`), and
 * `assertAllowedInboundUserParts`.
 */
function validateInboundUserContent(
  raw: unknown,
  options: ValidateInboundUserContentOptions,
): Content | undefined {
  if (raw === undefined || raw === null) {
    return undefined;
  }
  if (options.allowString && typeof raw === 'string') {
    return {role: 'user', parts: [{text: raw}]};
  }
  if (!isPlainRecord(raw)) {
    throw new InputValidationError(
      options.allowString
        ? `${options.fieldName} must be a string or a plain object.`
        : `${options.fieldName} must be a plain object.`,
    );
  }
  const rawRole = Object.hasOwn(raw, 'role') ? raw['role'] : undefined;
  const role = rawRole === null ? undefined : rawRole;
  if (role !== undefined && role !== 'user') {
    throw new InputValidationError(`${options.fieldName}.role must be 'user'.`);
  }
  assertAllowedInboundUserParts(raw, {
    allowFunctionResponse: options.allowFunctionResponse ?? true,
  });
  const normalized: Record<string, unknown> =
    rawRole === 'user' ? raw : {...raw, role: 'user'};
  return normalized as Content;
}

/**
 * Extracts and validates `evalSetId` from a `POST .../eval-sets`
 * `CreateEvalSetRequest` JSON body, accepting both `camelCase` and `snake_case`
 * field names.
 */
function parseEvalSetIdFromCreateBody(rawBody: unknown): string {
  if (!isPlainRecord(rawBody)) {
    throw new InputValidationError(
      'Invalid create eval set request: expected a JSON object.',
    );
  }
  const rawEvalSet = rawBody['evalSet'] ?? rawBody['eval_set'];
  if (!isPlainRecord(rawEvalSet)) {
    throw new InputValidationError(
      'Invalid create eval set request: evalSet must be an object.',
    );
  }
  const rawEvalSetId = rawEvalSet['evalSetId'] ?? rawEvalSet['eval_set_id'];
  return assertPathSegmentParam(rawEvalSetId, 'evalSetId');
}

/**
 * Validates and normalizes an incoming `PATCH .../memory` request body into
 * an {@link UpdateMemoryRequest}, accepting `sessionId` or `session_id` at the
 * JSON wire boundary.
 */
function parseUpdateMemoryRequest(rawBody: unknown): UpdateMemoryRequest {
  if (!isPlainRecord(rawBody)) {
    throw new InputValidationError('Update memory request is invalid.');
  }
  const rawSessionId =
    Object.hasOwn(rawBody, 'sessionId') && rawBody['sessionId'] !== undefined
      ? rawBody['sessionId']
      : Object.hasOwn(rawBody, 'session_id')
        ? rawBody['session_id']
        : undefined;
  if (rawSessionId === undefined || rawSessionId === null) {
    throw new InputValidationError('Update memory request is invalid.');
  }
  return {
    sessionId: assertPathSegmentParam(rawSessionId, 'sessionId'),
  };
}

/**
 * Validates and normalizes an incoming `PATCH .../sessions/:sessionId`
 * request body into an {@link UpdateSessionRequest}, accepting `stateDelta` or
 * `state_delta` at the JSON wire boundary and rejecting conflicting aliases or
 * disallowed state keys.
 */
function parseUpdateSessionRequest(
  rawBody: unknown,
  options?: CallerStateKeyOptions,
): UpdateSessionRequest {
  if (!isPlainRecord(rawBody)) {
    throw new InputValidationError('Update session request is invalid.');
  }
  const hasCamel =
    Object.hasOwn(rawBody, 'stateDelta') && rawBody['stateDelta'] !== undefined;
  const hasSnake =
    Object.hasOwn(rawBody, 'state_delta') &&
    rawBody['state_delta'] !== undefined;
  if (hasCamel && hasSnake) {
    throw new InputValidationError(
      'Update session request cannot specify both stateDelta and state_delta.',
    );
  }
  const rawStateDelta = hasCamel
    ? rawBody['stateDelta']
    : hasSnake
      ? rawBody['state_delta']
      : undefined;
  if (rawStateDelta === undefined || rawStateDelta === null) {
    throw new InputValidationError('Update session request is invalid.');
  }
  assertCallerAllowedStateKeys(rawStateDelta, 'stateDelta', options);
  return {stateDelta: rawStateDelta};
}

const PRESERVE_PART_KEYS = new Set(['partMetadata']);

function badBody(msg: string): never {
  throw new InputValidationError(msg);
}

function parseSaveArtifactRequest(rawBody: unknown): ApiSaveArtifactRequest {
  if (!isPlainRecord(rawBody)) badBody('Expected a JSON object.');
  assertNoDisallowedObjectKeys(rawBody, 'request');
  const {
    filename,
    artifact: rawArtifact,
    customMetadata: cm,
    custom_metadata: sm,
  } = rawBody;
  if (typeof filename !== 'string') badBody('Invalid filename.');
  validateArtifactNameSegment(filename, 'filename');
  if (!isPlainRecord(rawArtifact)) badBody('Invalid artifact.');
  assertNoConflictingCamelCaseKeys(rawArtifact, 'artifact', PRESERVE_PART_KEYS);
  assertAllowedInboundUserParts(
    {parts: [rawArtifact]},
    {allowFunctionResponse: false},
  );
  const artifact = camelCaseKeysDeep(rawArtifact, PRESERVE_PART_KEYS) as Part;
  const inline = artifact.inlineData;
  if (artifact.text != null && typeof artifact.text !== 'string')
    badBody('Bad text.');
  if (
    inline != null &&
    (!isPlainRecord(inline) ||
      typeof inline.data !== 'string' ||
      (inline.mimeType != null && typeof inline.mimeType !== 'string') ||
      (inline.displayName != null && typeof inline.displayName !== 'string'))
  ) {
    badBody('Invalid artifact.inlineData.');
  }
  const fileData = artifact.fileData;
  if (
    fileData != null &&
    (!isPlainRecord(fileData) ||
      typeof fileData.fileUri !== 'string' ||
      fileData.fileUri.trim().length === 0 ||
      (fileData.mimeType != null && typeof fileData.mimeType !== 'string') ||
      (fileData.displayName != null &&
        typeof fileData.displayName !== 'string'))
  ) {
    badBody('Invalid artifact.fileData.');
  }
  if (artifact.partMetadata != null && !isPlainRecord(artifact.partMetadata)) {
    badBody('Invalid artifact.partMetadata.');
  }
  if (
    artifact.videoMetadata != null &&
    !isPlainRecord(artifact.videoMetadata)
  ) {
    badBody('Invalid artifact.videoMetadata.');
  }
  if (cm !== undefined && sm !== undefined) badBody('Conflicting metadata.');
  const meta = cm ?? sm;
  if (meta != null && !isPlainRecord(meta)) {
    badBody('Invalid customMetadata.');
  }
  return {filename, artifact, ...(meta != null ? {customMetadata: meta} : {})};
}

interface ParsedRunAgentRequest {
  appName: string;
  userId: string;
  sessionId: string;
  newMessage?: Content;
  streaming: boolean;
  stateDelta?: Record<string, unknown>;
  customMetadata?: Record<string, unknown>;
  invocationId?: string;
}

type RawParsedRunAgentRequest = Omit<ParsedRunAgentRequest, 'newMessage'> & {
  rawNewMessage?: unknown;
};

/**
 * Validates an optional invocation ID that may be omitted (`undefined` or
 * `null`), requiring a safe single path segment without control characters or
 * leading/trailing whitespace.
 */
function parseOptionalInvocationId(
  value: unknown,
  fieldName: string,
): string | undefined {
  if (value === undefined || value === null) {
    return undefined;
  }
  const validated = assertPathSegmentParam(value, fieldName);
  if (hasControlChar(validated)) {
    throw new InputValidationError(
      `${fieldName} must not contain control characters.`,
    );
  }
  if (validated !== validated.trim()) {
    throw new InputValidationError(
      `${fieldName} must not have leading or trailing whitespace.`,
    );
  }
  return validated;
}

/**
 * Validates and normalizes the JSON body for `POST /run` and `POST /run_sse`,
 * ensuring safe path segments, plain-object `stateDelta`, valid optional
 * `invocationId`, and at least one of `newMessage` or `invocationId`.
 * Caller `stateDelta` key policy and `newMessage` content/URI validation run
 * after user authorization in `parseAndAuthorizeRunRequest`.
 */
function parseRunAgentRequest(rawBody: unknown): RawParsedRunAgentRequest {
  const body = rawBody === undefined ? {} : rawBody;
  if (!isPlainRecord(body)) {
    throw new InputValidationError(
      'Invalid run request: expected a JSON object.',
    );
  }
  const appName = assertPathSegmentParam(body['appName'], 'appName');
  const userId = assertPathSegmentParam(body['userId'], 'userId');
  const sessionId = assertPathSegmentParam(body['sessionId'], 'sessionId');

  const rawStateDelta = body['stateDelta'];
  let stateDelta: Record<string, unknown> | undefined;
  if (rawStateDelta !== undefined && rawStateDelta !== null) {
    if (!isPlainRecord(rawStateDelta)) {
      throw new InputValidationError('stateDelta must be a plain object.');
    }
    stateDelta = rawStateDelta;
  }

  const camelInvocationId = parseOptionalInvocationId(
    body['invocationId'],
    'invocationId',
  );
  const snakeInvocationId = parseOptionalInvocationId(
    body['invocation_id'],
    'invocationId',
  );
  if (
    camelInvocationId !== undefined &&
    snakeInvocationId !== undefined &&
    camelInvocationId !== snakeInvocationId
  ) {
    throw new InputValidationError(
      'Run request cannot specify conflicting invocationId and invocation_id.',
    );
  }
  const invocationId = camelInvocationId ?? snakeInvocationId;

  const rawNewMessage = body['newMessage'];
  const hasNewMessage = rawNewMessage !== undefined && rawNewMessage !== null;

  if (!hasNewMessage && invocationId === undefined) {
    throw new InputValidationError(
      'Either newMessage or invocationId is required.',
    );
  }

  const customMetadata = isPlainRecord(body['customMetadata'])
    ? body['customMetadata']
    : undefined;

  return {
    appName,
    userId,
    sessionId,
    ...(hasNewMessage ? {rawNewMessage} : {}),
    streaming: Boolean(body['streaming']),
    ...(stateDelta !== undefined ? {stateDelta} : {}),
    ...(customMetadata !== undefined ? {customMetadata} : {}),
    ...(invocationId !== undefined ? {invocationId} : {}),
  };
}

/**
 * Raw JSON body accepted by the `run` and `run_eval` endpoints, allowing
 * optional `camelCase` or `snake_case` fields and deprecated `evalIds`.
 */
interface RawRunEvalRequestBody {
  evalIds?: unknown;
  eval_ids?: unknown;
  evalCaseIds?: unknown;
  eval_case_ids?: unknown;
  evalMetrics?: unknown;
  eval_metrics?: unknown;
}

/**
 * Validates and normalizes an incoming `run` / `run_eval` request body into a
 * {@link RunEvalRequest}, preferring non-empty `evalCaseIds` over `evalIds` and
 * treating explicit `null` on optional fields as omitted.
 */
function parseRunEvalRequest(rawBody: unknown): RunEvalRequest {
  if (!isPlainRecord(rawBody)) {
    throw new InputValidationError(
      'Invalid run eval request: expected a JSON object.',
    );
  }
  const body: RawRunEvalRequestBody = rawBody;
  const evalCaseIds = extractStringArray(
    body.evalCaseIds ?? body.eval_case_ids,
    'evalCaseIds',
  );
  const evalIds = extractStringArray(body.evalIds ?? body.eval_ids, 'evalIds');
  const evalMetrics = extractEvalMetrics(body.evalMetrics ?? body.eval_metrics);
  const resolvedIds = evalCaseIds.length > 0 ? evalCaseIds : evalIds;
  return {
    evalIds: resolvedIds,
    evalCaseIds: resolvedIds,
    evalMetrics,
  };
}

/**
 * Validates that an optional request field is omitted (`undefined` or `null`)
 * or an array of strings.
 */
function extractStringArray(raw: unknown, fieldName: string): string[] {
  if (raw === undefined || raw === null) {
    return [];
  }
  if (!Array.isArray(raw) || raw.some((item) => typeof item !== 'string')) {
    throw new InputValidationError(
      `Invalid ${fieldName}: expected an array of strings.`,
    );
  }
  return [...raw];
}

/**
 * Validates that an optional `evalMetrics` request field is omitted
 * (`undefined` or `null`) or an array of metric threshold definitions,
 * accepting both `metric_name` and `metricName`.
 */
function extractEvalMetrics(raw: unknown): EvalMetric[] {
  if (raw === undefined || raw === null) {
    return [];
  }
  if (!Array.isArray(raw)) {
    throw new InputValidationError('Invalid evalMetrics: expected an array.');
  }
  return raw.map((item) => {
    if (!isPlainRecord(item)) {
      throw new InputValidationError(
        'Invalid evalMetrics: each entry must define metricName and threshold.',
      );
    }
    const metricName = item['metric_name'] ?? item['metricName'];
    const threshold = item['threshold'];
    if (
      typeof metricName !== 'string' ||
      typeof threshold !== 'number' ||
      !Number.isFinite(threshold)
    ) {
      throw new InputValidationError(
        'Invalid evalMetrics: each entry must define metricName and threshold.',
      );
    }
    return {
      metric_name: metricName,
      threshold,
    };
  });
}

/**
 * Resolves the optional `agent.json` card file path for an A2A app, or returns
 * `undefined` when no custom card applies.
 *
 * When `ownsAgentLoader` is `true`, `appName` is validated as a single path
 * segment before any filesystem check; when `ownsAgentLoader` is `false`, a
 * non-segment `appName` skips custom card lookup and returns `undefined`. This
 * path check is lexical (`path.resolve` and `isStrictlyInside`), does not
 * resolve symlinks, and does not form a sandbox.
 */
function resolveAgentCardPath({
  appName,
  agentsDir,
  ownsAgentLoader,
}: {
  appName: string;
  agentsDir?: string;
  ownsAgentLoader: boolean;
}): string | undefined {
  const baseDir = agentsDir ?? (ownsAgentLoader ? process.cwd() : undefined);
  if (!baseDir) {
    return undefined;
  }

  if (ownsAgentLoader) {
    validatePathSegment(appName, 'appName');
  } else if (getAppNameError(appName)) {
    return undefined;
  }

  const resolvedBase = path.resolve(baseDir);
  if (!fs.existsSync(resolvedBase)) {
    return undefined;
  }

  if (fs.statSync(resolvedBase).isFile()) {
    const siblingCardPath = path.join(path.dirname(resolvedBase), 'agent.json');
    return fs.existsSync(siblingCardPath) &&
      fs.statSync(siblingCardPath).isFile()
      ? siblingCardPath
      : undefined;
  }

  const candidatePath = path.resolve(resolvedBase, appName, 'agent.json');
  if (!isStrictlyInside(resolvedBase, candidatePath)) {
    return undefined;
  }

  return fs.existsSync(candidatePath) && fs.statSync(candidatePath).isFile()
    ? candidatePath
    : undefined;
}

const STRICT_VERSION_RE = /^[0-9]+$/;

/**
 * Parses a strict non-negative safe integer version parameter from a route or
 * query string.
 */
function parseStrictVersionParam(value: unknown, fieldName: string): number {
  if (typeof value !== 'string' || !STRICT_VERSION_RE.test(value)) {
    throw new InputValidationError(
      `${fieldName} must be a non-negative integer.`,
    );
  }
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed)) {
    throw new InputValidationError(
      `${fieldName} must be a safe non-negative integer.`,
    );
  }
  return parsed;
}

/**
 * Validates that a caller-supplied parameter is a string and a safe single path
 * segment both raw and after trimming.
 */
function assertPathSegmentParam(value: unknown, fieldName: string): string {
  if (typeof value !== 'string') {
    throw new InputValidationError(`${fieldName} must be a string.`);
  }
  validateRequestPathSegment(value, fieldName);
  return value;
}

/**
 * Validates that a caller-supplied parameter is a safe single path segment
 * both raw and after trimming, returning the trimmed value.
 */
function assertTrimmedPathSegmentParam(
  value: unknown,
  fieldName: string,
): string {
  return assertPathSegmentParam(value, fieldName).trim();
}

/**
 * Returns the validation message for an invalid request path segment, or
 * `undefined` when `value` is a safe single path segment.
 */
function getPathSegmentError(
  value: unknown,
  fieldName: string,
): string | undefined {
  try {
    assertPathSegmentParam(value, fieldName);
    return undefined;
  } catch (e: unknown) {
    if (e instanceof InputValidationError) {
      return e.message;
    }
    throw e;
  }
}

/**
 * Returns the validation message for an invalid request `appName`, or
 * `undefined` when `appName` is a safe single path segment.
 */
function getAppNameError(appName: unknown): string | undefined {
  return getPathSegmentError(appName, 'appName');
}

/**
 * Returns the validation message when a caller-supplied state record is not a
 * plain object or carries disallowed or nested `__proto__` keys, or `undefined`
 * when absent or valid.
 */
function getCallerStateError(
  state: unknown,
  fieldName: string,
  options?: CallerStateKeyOptions,
): string | undefined {
  if (state === undefined || state === null) {
    return undefined;
  }
  try {
    assertCallerAllowedStateKeys(state, fieldName, options);
    return undefined;
  } catch (e: unknown) {
    if (e instanceof InputValidationError) {
      return e.message;
    }
    throw e;
  }
}

/**
 * Returns a plain-object copy of `state` containing only caller-allowed keys
 * (`app:`, `user:`, and ordinary keys; omitting `temp:`, internal, and
 * prototype keys).
 */
function filterCallerAllowedState(
  state: Record<string, unknown> | undefined,
): Record<string, unknown> {
  const filtered: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(publicState(state))) {
    if (
      !key.startsWith(State.TEMP_PREFIX) &&
      isCallerAllowedStateKey(key, {allowAppState: true})
    ) {
      Object.defineProperty(filtered, key, {
        value,
        writable: true,
        enumerable: true,
        configurable: true,
      });
    }
  }
  return filtered;
}
