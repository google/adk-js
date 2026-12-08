/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  Aclosing,
  AddSessionToEvalSetRequest,
  type AdkRequestAuthenticator,
  type AgentRuntimeRequestHooks,
  allowFileUriPrefixes,
  App,
  assertAllowedContentFileUris,
  type AuthenticatedCaller,
  type AuthRequestLike,
  BaseArtifactService,
  BaseCredentialService,
  BaseMemoryService,
  BasePlugin,
  BaseSessionService,
  bearerTokenAuthenticator,
  closeRunners,
  collectContentFileUris,
  type CollectedFileUri,
  convertSessionToEvalInvocations,
  createEmptyState,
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
  getFunctionCalls,
  getFunctionResponses,
  getRegisteredEvalMetrics,
  InMemoryArtifactService,
  InMemoryCredentialService,
  InMemoryMemoryService,
  InMemorySessionService,
  InputValidationError,
  isApp,
  isCallerAllowedStateKey,
  isStrictlyInside,
  isUserAuthorizedForTarget,
  type ListEvalResultsResponse,
  type ListEvalSetsResponse,
  type ListMetricsInfoResponse,
  type LiveRequest,
  loadDotenvForAgent,
  LocalEvalSetResultsManager,
  LocalEvalSetsManager,
  Logger,
  LogLevel,
  markRestored,
  normalizeEvalCase,
  NotFoundError,
  publicEvent,
  publicSession,
  publicState,
  RunConfig,
  RunEvalRequest,
  type RunEvalResponse,
  RunEvalResult,
  runEvals,
  RunnableRoot,
  Runner,
  runWithAgentEngineContext,
  type Session,
  StreamingMode,
  toA2a,
  toA2aUserBuilder,
  validatePathSegment,
} from '@google/adk';
import {Content, type Modality} from '@google/genai';
import {trace, TracerProvider} from '@opentelemetry/api';
import {SimpleSpanProcessor} from '@opentelemetry/sdk-trace-base';
import cors from 'cors';
import express, {Request, Response} from 'express';
import * as fs from 'node:fs';
import * as http from 'node:http';
import * as path from 'node:path';
import {Duplex} from 'node:stream';
import {version} from '../version.js';

export type {AddSessionToEvalSetRequest, RunEvalRequest, RunEvalResult};

import {AgentChangeEventHandler} from '../utils/agent_change_handler.js';
import {AgentFileOptions, AgentLoader} from '../utils/agent_loader.js';
import type {BaseAgentLoader} from '../utils/base_agent_loader.js';
import {getErrorMessage} from '../utils/error_utils.js';
import {formatHeaderForLog} from '../utils/log_utils.js';
import {AdkLogger} from '../utils/logger.js';
import {loadExtraPlugins} from '../utils/plugin_loader.js';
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
  validateArtifactNameSegment,
  validateRequestPathSegment,
} from './path_validation_utils.js';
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
  parseCreateSessionBody,
} from './session_event_utils.js';
import {renderStructureGraphAsDot} from './structure_graph.js';
import {
  BoundedLiveRequestQueue,
  computeWebSocketAcceptKey,
  encodeWsCloseFrame,
  endSocketWithTimeout,
  isAllowedLiveModality,
  isLiveRequestObject,
  MAX_WS_INBOUND_QUEUE_BYTES,
  MAX_WS_INBOUND_QUEUE_MESSAGES,
  parseUpgradeRequestUrl,
  rejectUpgrade,
  tryWriteWsPong,
  tryWriteWsText,
  validateWebSocketHandshakeHeaders,
  WebSocketFrameParser,
  WS_CLOSE_FLUSH_TIMEOUT_MS,
  WS_INBOUND_QUEUE_HIGH_WATER_BYTES,
  WS_INBOUND_QUEUE_HIGH_WATER_MESSAGES,
} from './websocket_utils.js';

const WS_INBOUND_QUEUE_LOW_WATER_BYTES = Math.floor(
  WS_INBOUND_QUEUE_HIGH_WATER_BYTES / 2,
);
const WS_INBOUND_QUEUE_LOW_WATER_MESSAGES = Math.floor(
  WS_INBOUND_QUEUE_HIGH_WATER_MESSAGES / 2,
);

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
 * Environment variable holding a comma-separated list of URI prefixes allowed
 * in caller-supplied `fileData.fileUri` parts when `ServerOptions.fileUriPolicy`
 * is not explicitly configured.
 */
export const ALLOWED_FILE_URI_PREFIXES_ENV_VAR =
  'ADK_ALLOWED_FILE_URI_PREFIXES';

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
 * Configuration options for {@link AdkApiServer}.
 */
export interface ServerOptions {
  agentsDir?: string;
  host?: string;
  port?: number;
  sessionService?: BaseSessionService;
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
   * Explicit escape hatch allowing the server to bind to a non-loopback host
   * without request authentication configured. Logs a security warning on
   * startup when enabled. Defaults to `false`.
   */
  allowUnauthenticated?: boolean;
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
  /**
   * Policy controlling which caller-supplied `fileData.fileUri` values may be
   * accepted across HTTP, SSE, Reasoning Engine, WebSocket `/run_live`,
   * session initialization, eval upload, and mounted A2A endpoints.
   *
   * Defaults to {@link denyAllFileUris} when neither `fileUriPolicy` nor the
   * `ADK_ALLOWED_FILE_URI_PREFIXES` environment variable is set. Operators can
   * opt in with a custom {@link FileUriPolicy}, {@link allowFileUriPrefixes},
   * the `--allowed_file_uri_prefixes` CLI flag, or
   * `ADK_ALLOWED_FILE_URI_PREFIXES`.
   */
  fileUriPolicy?: FileUriPolicy;
  reloadAgents?: boolean;
  /**
   * Extra plugins to attach to every agent {@link Runner} created by this
   * server. Accepts pre-instantiated {@link BasePlugin} objects or module
   * specifiers (`<moduleSpecifier>#<exportName>` or `<moduleSpecifier>`).
   */
  extraPlugins?: ReadonlyArray<string | BasePlugin>;
  registerProcessors?: (tracerProvider: TracerProvider) => void;
}

function resolveDirectoryBase(dir?: string): string {
  const target = dir ?? process.cwd();
  const resolved = path.resolve(target);
  if (fs.existsSync(resolved) && fs.statSync(resolved).isFile()) {
    return path.dirname(resolved);
  }
  return resolved;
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
  private readonly memoryService: BaseMemoryService;
  private readonly artifactService: BaseArtifactService;
  private readonly credentialService: BaseCredentialService;
  private readonly evalSetsManager: EvalSetsManager;
  private readonly evalSetResultsManager: EvalSetResultsManager;
  private readonly serveDebugUI: boolean;
  private readonly enableDevRoutes: boolean;
  private readonly allowUnauthenticated: boolean;
  private readonly authenticator?: AdkRequestAuthenticator;
  private readonly a2aAuthenticator?: AdkRequestAuthenticator;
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
  private readonly traceDict: Record<string, Record<string, unknown>> =
    Object.create(null);
  private readonly sessionTraceDict: Record<string, string[]> =
    Object.create(null);
  private memoryExporter: InMemoryExporter;
  private readonly logger: Logger;
  private readonly a2a: boolean;
  private readonly extraPlugins: Array<string | BasePlugin>;
  private readonly fileUriPolicy: FileUriPolicy;
  private requestHooks?: AgentRuntimeRequestHooks;

  constructor(options: ServerOptions) {
    this.host = options.host ?? 'localhost';
    this.port = options.port ?? 0; // 0 means random free port
    this.agentsDir = options.agentsDir;
    this.sessionService =
      options.sessionService ?? new InMemorySessionService();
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
    this.agentLoader =
      options.agentLoader ??
      new AgentLoader(
        options.agentsDir,
        options.agentFileLoadOptions,
        this.reloadAgents,
      );
    this.serveDebugUI = options.serveDebugUI ?? false;
    this.enableDevRoutes = options.enableDevRoutes ?? this.serveDebugUI;
    this.allowUnauthenticated = options.allowUnauthenticated === true;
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
      const envAllowedPrefixes = process.env[ALLOWED_FILE_URI_PREFIXES_ENV_VAR];
      if (
        envAllowedPrefixes !== undefined &&
        envAllowedPrefixes.trim() !== ''
      ) {
        const prefixes = envAllowedPrefixes
          .split(',')
          .map((prefix) => prefix.trim())
          .filter((prefix) => prefix.length > 0);
        this.fileUriPolicy = allowFileUriPrefixes(prefixes);
      } else {
        this.fileUriPolicy = denyAllFileUris;
      }
    }

    if (!isLoopbackAddress(this.host) && this.authenticator === undefined) {
      if (this.allowUnauthenticated) {
        this.logger.warn(
          `SECURITY WARNING: Starting AdkApiServer on non-loopback host "${this.host}" ` +
            'WITHOUT authentication because `allowUnauthenticated: true` was set. ' +
            'All API endpoints (and A2A when enabled) are exposed to network-reachable ' +
            'callers. Configure `authentication`, `authToken`, or the ' +
            `${AUTH_TOKEN_ENV_VAR} environment variable for non-loopback deployments.`,
        );
      } else {
        throw new Error(
          `AdkApiServer: refusing to bind to non-loopback host "${this.host}" ` +
            'without authentication. Configure `authentication`, `authToken`, or ' +
            `the ${AUTH_TOKEN_ENV_VAR} environment variable, or explicitly pass ` +
            '`allowUnauthenticated: true` to opt out.',
        );
      }
    }

    this.app = express();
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

  private async initA2A() {
    const appNames = await this.agentLoader.listAgents();
    const effectiveA2aAuth = this.a2aAuthenticator ?? this.authenticator;
    const authentication = effectiveA2aAuth
      ? toA2aUserBuilder(
          (req) => this.authenticatedCallers.get(req) ?? effectiveA2aAuth(req),
        )
      : undefined;
    const allowUnauthenticatedA2a =
      authentication === undefined &&
      (isLoopbackAddress(this.host) || this.allowUnauthenticated);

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
        const agent = isApp(loaded) ? loaded.rootAgent : loaded;
        const adkApp = isApp(loaded) ? loaded : undefined;
        const runner = await this.getRunner(adkApp ?? agent, appName);
        if (!hadCachedRunner) {
          createdRunner = runner;
        }

        await toA2a(agent, {
          protocol: 'http',
          host: this.host,
          port: this.effectivePort,
          basePath: `/a2a/${appName}`,
          ...(agentCardPath ? {agentCard: agentCardPath} : {}),
          sessionService: this.sessionService,
          memoryService: this.memoryService,
          artifactService: this.artifactService,
          runner,
          app: this.app,
          authentication,
          allowUnauthenticated: allowUnauthenticatedA2a,
          fileUriPolicy: this.fileUriPolicy,
        });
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
      app.get('/', (req: Request, res: Response) => {
        res.redirect('/dev-ui/');
      });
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
        const apps = await this.agentLoader.listAgents();
        res.json(apps);
      } catch (e: unknown) {
        const error = `Failed to list apps: ${e}`;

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
            const rootAgent = isApp(loaded) ? loaded.rootAgent : loaded;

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
        try {
          const appName = req.params['appName'];
          const userId = req.params['userId'];
          // Session services trim the ID they store, so the existence check
          // must use the trimmed ID too.
          const sessionId = req.params['sessionId'].trim();
          if (!sessionId) {
            throw new InputValidationError('Session ID cannot be empty.');
          }
          validatePathSegment(sessionId, 'sessionId');
          const {state, events} = parseCreateSessionBody(
            req.body,
          ) satisfies ApiCreateSessionRequest;
          for (const event of events) {
            await assertAllowedContentFileUris(
              event.content,
              this.fileUriPolicy,
              {
                source: 'session_init',
                appName,
                userId,
                sessionId,
              },
            );
          }

          const existingSession = await this.sessionService.getSession({
            appName,
            userId,
            sessionId,
          });

          if (existingSession) {
            res
              .status(400)
              .json({error: `Session already exists: ${sessionId}`});
            return;
          }

          const createdSession = await this.sessionService.createSession({
            appName,
            userId,
            state,
            sessionId,
          });

          for (const event of events) {
            await this.sessionService.appendEvent({
              session: createdSession,
              event: markRestored(event),
            });
          }

          res.json(publicSession(createdSession));
        } catch (e: unknown) {
          if (e instanceof InputValidationError) {
            res.status(400).json({error: e.message});
            return;
          }
          const error = `Failed to create session: ${e}`;

          res.status(500).json({error});
          this.logger.error(error);
        }
      },
    );

    app.post(
      '/apps/:appName/users/:userId/sessions',
      async (req: Request, res: Response) => {
        try {
          const appName = req.params['appName'];
          const userId = req.params['userId'];
          const {state, sessionId, events} = parseCreateSessionBody(
            req.body,
          ) satisfies ApiCreateSessionRequest;

          if (sessionId !== undefined) {
            validateRequestPathSegment(sessionId, 'sessionId');
          }
          for (const event of events) {
            await assertAllowedContentFileUris(
              event.content,
              this.fileUriPolicy,
              {
                source: 'session_init',
                appName,
                userId,
                ...(sessionId !== undefined ? {sessionId} : {}),
              },
            );
          }
          if (sessionId !== undefined) {
            const existingSession = await this.sessionService.getSession({
              appName,
              userId,
              sessionId,
            });
            if (existingSession) {
              res
                .status(400)
                .json({error: `Session already exists: ${sessionId}`});
              return;
            }
          }

          const createdSession = await this.sessionService.createSession({
            appName,
            userId,
            state,
            ...(sessionId ? {sessionId} : {}),
          });

          for (const event of events) {
            await this.sessionService.appendEvent({
              session: createdSession,
              event: markRestored(event),
            });
          }

          res.json(publicSession(createdSession));
        } catch (e: unknown) {
          if (e instanceof InputValidationError) {
            res.status(400).json({error: e.message});
            return;
          }
          const error = `Failed to create session: ${e}`;

          res.status(500).json({error});
          this.logger.error(error);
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

    // ----------------------- Artifact related endpoints ----------------------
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
            if (!isJsonRecord(rawBody)) {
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
            if (!this.authorizeTargetUser(req, res, userId)) {
              return;
            }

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
            const rootAgent = isApp(loaded) ? loaded.rootAgent : loaded;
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
            if (!isJsonRecord(rawBody)) {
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
              );
            }
            for (const invocation of updatedEvalCase.conversation) {
              await assertAllowedContentFileUris(
                invocation.userContent,
                this.fileUriPolicy,
                {
                  source: 'eval',
                  appName,
                },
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
      const {
        appName,
        userId,
        sessionId,
        newMessage,
        stateDelta,
        customMetadata,
      } = req.body ?? {};
      const validationError =
        getAppNameError(appName) ??
        getPathSegmentError(userId, 'userId') ??
        getPathSegmentError(sessionId, 'sessionId') ??
        getCallerStateError(stateDelta, 'stateDelta');
      if (validationError) {
        res.status(400).json({error: validationError});
        return;
      }
      if (typeof userId !== 'string') {
        res.status(400).json({error: 'userId must be a string.'});
        return;
      }
      if (!this.authorizeTargetUser(req, res, userId)) {
        return;
      }
      try {
        await assertAllowedContentFileUris(newMessage, this.fileUriPolicy, {
          source: 'http',
          appName,
          userId,
          sessionId,
        });
      } catch (e: unknown) {
        if (e instanceof InputValidationError) {
          res.status(400).json({error: e.message});
          return;
        }
        const error = `Failed to validate message: ${getErrorMessage(e)}`;
        res.status(500).json({error});
        this.logger.error(error);
        return;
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

      req.on('close', () => {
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
        return Promise.resolve(isJsonRecord(req.body) ? req.body : {});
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
          resolve(isJsonRecord(body) ? body : {});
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

    /** Converts snake_case keys to camelCase, leaving `a2aMetadata` as is. */
    const snakeToCamelKeys = (value: unknown): unknown => {
      if (Array.isArray(value)) {
        return value.map(snakeToCamelKeys);
      }
      if (!isJsonRecord(value)) {
        return value;
      }
      return Object.fromEntries(
        Object.entries(value).map(([key, nested]) => {
          const camelKey = key.replace(/_([a-z])/g, (_match, letter: string) =>
            letter.toUpperCase(),
          );
          return [
            camelKey,
            camelKey === 'a2aMetadata' ? nested : snakeToCamelKeys(nested),
          ];
        }),
      );
    };

    /**
     * `RunConfig` fields that only the operator or the transport may set. An
     * HTTP caller must not turn off a tool-confirmation safeguard, claim a
     * remote origin for its message, or change telemetry capture.
     */
    const operatorOnlyRunConfigKeys: readonly string[] = [
      'allowRemoteToolConfirmation',
      'plainTextToolConfirmation',
      'remoteDelivered',
      'telemetry',
    ];

    /**
     * Converts a caller-supplied run config to camelCase and removes the
     * fields an HTTP caller may not set. It also removes a `maxLlmCalls` that
     * is not a positive number, because that value removes the call limit.
     */
    const toCallerRunConfig = (
      raw: Record<string, unknown>,
    ): Record<string, unknown> => {
      const converted = snakeToCamelKeys(raw) as Record<string, unknown>;
      const filtered = Object.fromEntries(
        Object.entries(converted).filter(
          ([key]) => !operatorOnlyRunConfigKeys.includes(key),
        ),
      );
      const maxLlmCalls = filtered['maxLlmCalls'];
      if (
        maxLlmCalls !== undefined &&
        !(typeof maxLlmCalls === 'number' && maxLlmCalls > 0)
      ) {
        delete filtered['maxLlmCalls'];
      }
      return filtered;
    };

    /** Turns a string message into user `Content`, and defaults the role. */
    const toReasoningEngineContent = (raw: unknown): Content | undefined => {
      if (typeof raw === 'string') {
        return {role: 'user', parts: [{text: raw}]};
      }
      if (!isJsonRecord(raw)) {
        return undefined;
      }
      // The request body is untrusted JSON; the runner reads only the
      // `Content` fields it knows.
      const content = raw as Content;
      return content.parts && !content.role
        ? {...content, role: 'user'}
        : content;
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
          newMessage?: Content;
          stateDelta?: Record<string, unknown>;
          customMetadata?: Record<string, unknown>;
          runConfig?: RunConfig;
          state?: Record<string, unknown>;
        };

    const resolveReasoningEngineRequest = async (
      body: Record<string, unknown>,
      caller?: AuthenticatedCaller,
    ): Promise<ReasoningEngineRequest> => {
      const input = isJsonRecord(body['input']) ? body['input'] : {};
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

      const stateDelta = pickField(sources, ['state_delta', 'stateDelta']);
      const stateDeltaError = getCallerStateError(stateDelta, 'stateDelta');
      if (stateDeltaError) {
        return {status: 400, error: stateDeltaError};
      }
      const customMetadata = pickField(sources, [
        'custom_metadata',
        'customMetadata',
      ]);
      const rawRunConfig = pickField(sources, ['run_config', 'runConfig']);
      const state = pickField([input], ['state']);
      const stateError = getCallerStateError(state, 'state');
      if (stateError) {
        return {status: 400, error: stateError};
      }

      return {
        classMethod,
        appName,
        userId,
        sessionId,
        newMessage: toReasoningEngineContent(
          pickField(sources, ['newMessage', 'new_message', 'message']),
        ),
        stateDelta: isJsonRecord(stateDelta) ? stateDelta : undefined,
        customMetadata: isJsonRecord(customMetadata)
          ? customMetadata
          : undefined,
        // The runner reads only the `RunConfig` fields it knows.
        runConfig: isJsonRecord(rawRunConfig)
          ? (toCallerRunConfig(rawRunConfig) as RunConfig)
          : undefined,
        state: isJsonRecord(state) ? state : undefined,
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
        const request = await resolveReasoningEngineRequest(
          body,
          this.authenticatedCallers.get(req),
        );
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

        if (!reasoningEngineQueryMethods.includes(classMethod)) {
          res
            .status(400)
            .json({error: `Unsupported class_method: ${classMethod}`});
          return;
        }

        const effectiveSessionId = sessionId ?? 'default-session';
        await assertAllowedContentFileUris(
          request.newMessage,
          this.fileUriPolicy,
          {
            source: 'reasoning_engine',
            appName,
            userId,
            sessionId: effectiveSessionId,
          },
        );
        await this.sessionService.getOrCreateSession({
          appName,
          userId,
          sessionId: effectiveSessionId,
          state: {},
        });
        const abortController = new AbortController();
        req.on('close', () => {
          abortController.abort();
        });
        runStarted = true;
        for await (const e of new Aclosing(
          this.executeAgentRun({
            appName,
            userId,
            sessionId: effectiveSessionId,
            // `Runner.runAsync` accepts a run with no new message, which this
            // route has always allowed.
            newMessage: request.newMessage as Content,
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
          const request = await resolveReasoningEngineRequest(
            body,
            this.authenticatedCallers.get(req),
          );
          if (request.status !== undefined) {
            res.status(request.status).json({error: request.error});
            return;
          }
          const {classMethod, appName, userId, sessionId} = request;
          if (!reasoningEngineQueryMethods.includes(classMethod)) {
            res
              .status(400)
              .json({error: `Unsupported class_method: ${classMethod}`});
            return;
          }

          const effectiveSessionId = sessionId ?? 'default-session';
          await assertAllowedContentFileUris(
            request.newMessage,
            this.fileUriPolicy,
            {
              source: 'reasoning_engine',
              appName,
              userId,
              sessionId: effectiveSessionId,
            },
          );

          const session = await this.sessionService.getOrCreateSession({
            appName,
            userId,
            sessionId: effectiveSessionId,
            state: {},
          });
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
              sessionId: session.id,
              // `Runner.runAsync` accepts a run with no new message.
              newMessage: request.newMessage as Content,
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
      const {
        appName,
        userId,
        sessionId,
        newMessage,
        streaming,
        stateDelta,
        customMetadata,
      } = req.body ?? {};
      const validationError =
        getAppNameError(appName) ??
        getPathSegmentError(userId, 'userId') ??
        getPathSegmentError(sessionId, 'sessionId') ??
        getCallerStateError(stateDelta, 'stateDelta');
      if (validationError) {
        res.status(400).json({error: validationError});
        return;
      }
      if (typeof userId !== 'string') {
        res.status(400).json({error: 'userId must be a string.'});
        return;
      }
      if (!this.authorizeTargetUser(req, res, userId)) {
        return;
      }

      try {
        await assertAllowedContentFileUris(newMessage, this.fileUriPolicy, {
          source: 'http',
          appName,
          userId,
          sessionId,
        });
      } catch (e: unknown) {
        if (e instanceof InputValidationError) {
          res.status(400).json({error: e.message});
          return;
        }
        const error = `Failed to validate message: ${getErrorMessage(e)}`;
        res.status(500).json({error});
        this.logger.error(error);
        return;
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

      req.on('close', () => {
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

    if (reqUrl.pathname !== '/run_live') {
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

    const wsKey = validateWebSocketHandshakeHeaders(req.headers);
    if (wsKey === null) {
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

    const acceptKey = computeWebSocketAcceptKey(wsKey);
    socket.write(
      'HTTP/1.1 101 Switching Protocols\r\n' +
        'Upgrade: websocket\r\n' +
        'Connection: Upgrade\r\n' +
        `Sec-WebSocket-Accept: ${acceptKey}\r\n\r\n`,
    );

    const abortController = new AbortController();
    const frameParser = new WebSocketFrameParser();
    let clientRequestedClose = false;
    let protocolClosed = false;
    let socketTerminated = false;
    let validationStopped = false;
    let liveQueueBackpressured = false;
    let validationBackpressured = false;
    let inboundSocketPaused = false;
    let pendingValidationMessages = 0;
    let pendingValidationBytes = 0;

    const syncInboundSocketBackpressure = () => {
      if (protocolClosed || clientRequestedClose || socketTerminated) {
        return;
      }
      const shouldPause = liveQueueBackpressured || validationBackpressured;
      if (shouldPause && !inboundSocketPaused) {
        inboundSocketPaused = true;
        if (!socket.destroyed) {
          socket.pause();
        }
      } else if (!shouldPause && inboundSocketPaused) {
        inboundSocketPaused = false;
        if (!socket.destroyed) {
          socket.resume();
        }
      }
    };

    const liveRequestQueue = new BoundedLiveRequestQueue({
      onPause: () => {
        liveQueueBackpressured = true;
        syncInboundSocketBackpressure();
      },
      onResume: () => {
        liveQueueBackpressured = false;
        updateValidationBackpressure();
      },
    });

    const updateValidationBackpressure = () => {
      const totalMessages =
        liveRequestQueue.bufferedMessages + pendingValidationMessages;
      const totalBytes =
        liveRequestQueue.bufferedBytes + pendingValidationBytes;
      if (
        !validationBackpressured &&
        (totalMessages >= WS_INBOUND_QUEUE_HIGH_WATER_MESSAGES ||
          totalBytes >= WS_INBOUND_QUEUE_HIGH_WATER_BYTES)
      ) {
        validationBackpressured = true;
      } else if (
        validationBackpressured &&
        ((pendingValidationMessages === 0 && pendingValidationBytes === 0) ||
          (totalMessages <= WS_INBOUND_QUEUE_LOW_WATER_MESSAGES &&
            totalBytes <= WS_INBOUND_QUEUE_LOW_WATER_BYTES))
      ) {
        validationBackpressured = false;
      }
      syncInboundSocketBackpressure();
    };

    let closeFrameSent = false;
    const sendWsText = (text: string): boolean => {
      if (
        closeFrameSent ||
        clientRequestedClose ||
        protocolClosed ||
        socket.destroyed ||
        !socket.writable
      ) {
        return false;
      }
      if (!tryWriteWsText({socket, text})) {
        this.logger.warn(
          'Closing run_live WebSocket: outbound buffer limit exceeded.',
        );
        protocolClosed = true;
        validationStopped = true;
        clearCloseDrainGraceTimer();
        clearPendingValidations();
        socket.pause();
        frameParser.close();
        liveRequestQueue.clearAndClose();
        abortController.abort();
        notifyValidationStopped();
        socket.destroy();
        return false;
      }
      return true;
    };

    const sendWsClose = (code = 1000, reason = '') => {
      if (closeFrameSent) {
        return;
      }
      closeFrameSent = true;
      endSocketWithTimeout({
        socket,
        payload: encodeWsCloseFrame(code, reason),
      });
    };

    let pendingProtocolClose: Promise<void> | null = null;
    const flushAndSendWsClose = (
      code: number,
      reason: string,
    ): Promise<void> => {
      pendingProtocolClose ??= (async () => {
        await endRequest();
        sendWsClose(code, reason);
      })();
      return pendingProtocolClose;
    };

    type PendingWsAction =
      | {
          readonly kind: 'message';
          readonly request: LiveRequest;
          readonly payloadBytes: number;
          readonly pendingUris?: readonly CollectedFileUri[];
          readonly firstUriPromise?: PromiseLike<boolean>;
        }
      | {readonly kind: 'close'}
      | {readonly kind: 'fence'; readonly resolve: () => void};

    let pendingValidationQueue: Array<PendingWsAction | undefined> = [];
    let pendingValidationHead = 0;
    let asyncValidationDrain: Promise<void> | null = null;
    let clientCloseQueued = false;
    let closeDrainGraceTimer: ReturnType<typeof setTimeout> | undefined;
    const stopListeners = new Set<() => void>();

    const clearCloseDrainGraceTimer = () => {
      if (closeDrainGraceTimer !== undefined) {
        clearTimeout(closeDrainGraceTimer);
        closeDrainGraceTimer = undefined;
      }
    };

    const notifyValidationStopped = () => {
      for (const listener of stopListeners) {
        listener();
      }
      stopListeners.clear();
    };

    const clearPendingValidations = () => {
      for (
        let i = pendingValidationHead;
        i < pendingValidationQueue.length;
        i++
      ) {
        const item = pendingValidationQueue[i];
        if (item?.kind === 'fence') {
          item.resolve();
        }
      }
      pendingValidationQueue = [];
      pendingValidationHead = 0;
      pendingValidationMessages = 0;
      pendingValidationBytes = 0;
      validationBackpressured = false;
    };

    const terminateSocket = () => {
      socketTerminated = true;
      validationStopped = true;
      clearCloseDrainGraceTimer();
      clearPendingValidations();
      frameParser.close();
      liveRequestQueue.clearAndClose();
      abortController.abort();
      notifyValidationStopped();
    };

    const awaitPolicyWithTermination = async (
      policyResult: PromiseLike<boolean> | boolean,
    ): Promise<boolean> => {
      if (protocolClosed || socketTerminated || validationStopped) {
        if (isPromiseLike(policyResult)) {
          void Promise.resolve(policyResult).catch(() => {});
        }
        return false;
      }
      if (!isPromiseLike(policyResult)) {
        return policyResult === true;
      }
      const policyPromise = Promise.resolve(policyResult);
      policyPromise.catch(() => {});
      let onStop: (() => void) | undefined;
      try {
        const stopPromise = new Promise<false>((resolve) => {
          onStop = () => resolve(false);
          stopListeners.add(onStop);
        });
        const result = await Promise.race([policyPromise, stopPromise]);
        return (
          !protocolClosed &&
          !socketTerminated &&
          !validationStopped &&
          result === true
        );
      } finally {
        if (onStop !== undefined) {
          stopListeners.delete(onStop);
        }
      }
    };

    const rejectWsProtocol = (code: number, reason: string) => {
      protocolClosed = true;
      validationStopped = true;
      clearCloseDrainGraceTimer();
      clearPendingValidations();
      socket.pause();
      frameParser.close();
      liveRequestQueue.clearAndClose();
      abortController.abort();
      notifyValidationStopped();
      void flushAndSendWsClose(code, reason);
    };

    const tryEnqueueOrOverflow = (
      request: LiveRequest,
      payloadBytes: number,
    ): boolean => {
      const enqueueResult = liveRequestQueue.tryEnqueue(request, payloadBytes);
      if (enqueueResult === 'overflow') {
        this.logger.warn(
          'Closing run_live WebSocket: inbound message queue limit exceeded.',
        );
        rejectWsProtocol(1009, 'Inbound message queue limit exceeded');
        return false;
      }
      return true;
    };

    const startAsyncValidationDrain = () => {
      if (asyncValidationDrain !== null) {
        return;
      }
      asyncValidationDrain = (async () => {
        try {
          while (pendingValidationHead < pendingValidationQueue.length) {
            if (protocolClosed || socketTerminated || validationStopped) {
              clearPendingValidations();
              return;
            }
            const item = pendingValidationQueue[pendingValidationHead];
            pendingValidationQueue[pendingValidationHead] = undefined;
            pendingValidationHead++;
            if (pendingValidationHead === pendingValidationQueue.length) {
              pendingValidationQueue = [];
              pendingValidationHead = 0;
            } else if (
              pendingValidationHead * 2 >=
              pendingValidationQueue.length
            ) {
              pendingValidationQueue = pendingValidationQueue.slice(
                pendingValidationHead,
              );
              pendingValidationHead = 0;
            }
            if (item === undefined) {
              continue;
            }
            if (item.kind === 'fence') {
              item.resolve();
              continue;
            }
            if (item.kind === 'close') {
              liveRequestQueue.close();
              abortController.abort();
              clientRequestedClose = true;
              clearPendingValidations();
              return;
            }

            let allowed = true;
            let rejectReason = 'fileData.fileUri is not allowed';
            try {
              if (item.firstUriPromise !== undefined) {
                const firstAllowed = await awaitPolicyWithTermination(
                  item.firstUriPromise,
                );
                if (!firstAllowed) {
                  allowed = false;
                }
              }
              if (
                allowed &&
                !protocolClosed &&
                !socketTerminated &&
                !validationStopped
              ) {
                let remainingUris: readonly CollectedFileUri[];
                if (item.pendingUris !== undefined) {
                  remainingUris = item.pendingUris;
                } else if (
                  Object.hasOwn(item.request, 'content') &&
                  item.request.content !== undefined &&
                  item.request.content !== null
                ) {
                  try {
                    remainingUris = collectContentFileUris(
                      item.request.content,
                    );
                  } catch (e: unknown) {
                    if (e instanceof InputValidationError) {
                      allowed = false;
                      rejectReason = 'Invalid LiveRequest content';
                      remainingUris = [];
                    } else {
                      throw e;
                    }
                  }
                } else {
                  remainingUris = [];
                }
                for (const {uri, mimeType} of remainingUris) {
                  if (protocolClosed || socketTerminated || validationStopped) {
                    break;
                  }
                  const policyContext: FileUriPolicyContext = {
                    source: 'websocket',
                    appName,
                    userId,
                    sessionId,
                    ...(mimeType !== undefined ? {mimeType} : {}),
                  };
                  const resultAllowed = await awaitPolicyWithTermination(
                    this.fileUriPolicy(uri, policyContext),
                  );
                  if (!resultAllowed) {
                    allowed = false;
                    break;
                  }
                }
              }
            } catch {
              allowed = false;
            }

            if (protocolClosed || socketTerminated || validationStopped) {
              clearPendingValidations();
              return;
            }

            pendingValidationMessages--;
            pendingValidationBytes -= item.payloadBytes;

            if (!allowed) {
              if (!clientRequestedClose) {
                rejectWsProtocol(1008, rejectReason);
              }
              return;
            }

            if (!tryEnqueueOrOverflow(item.request, item.payloadBytes)) {
              return;
            }
            updateValidationBackpressure();
          }
        } finally {
          asyncValidationDrain = null;
          if (
            !protocolClosed &&
            !clientRequestedClose &&
            !socketTerminated &&
            !validationStopped
          ) {
            updateValidationBackpressure();
          }
          if (
            pendingValidationHead < pendingValidationQueue.length &&
            !protocolClosed &&
            !socketTerminated &&
            !validationStopped
          ) {
            startAsyncValidationDrain();
          } else {
            clearCloseDrainGraceTimer();
          }
        }
      })();
    };

    const enqueuePendingMessage = (
      request: LiveRequest,
      payloadBytes: number,
      pendingUris?: readonly CollectedFileUri[],
      firstUriPromise?: PromiseLike<boolean>,
    ): boolean => {
      if (firstUriPromise !== undefined) {
        void Promise.resolve(firstUriPromise).catch(() => {});
      }
      if (
        liveRequestQueue.bufferedMessages + pendingValidationMessages + 1 >
          MAX_WS_INBOUND_QUEUE_MESSAGES ||
        liveRequestQueue.bufferedBytes + pendingValidationBytes + payloadBytes >
          MAX_WS_INBOUND_QUEUE_BYTES
      ) {
        this.logger.warn(
          'Closing run_live WebSocket: inbound message queue limit exceeded.',
        );
        rejectWsProtocol(1009, 'Inbound message queue limit exceeded');
        return false;
      }
      pendingValidationMessages++;
      pendingValidationBytes += payloadBytes;
      pendingValidationQueue.push({
        kind: 'message',
        request,
        payloadBytes,
        pendingUris,
        firstUriPromise,
      });
      updateValidationBackpressure();
      startAsyncValidationDrain();
      return true;
    };

    const processIncomingChunk = (chunk: Buffer) => {
      if (protocolClosed || clientRequestedClose || clientCloseQueued) {
        return;
      }
      const events = frameParser.push(chunk);
      for (const event of events) {
        switch (event.type) {
          case 'close':
            if (asyncValidationDrain !== null && !validationStopped) {
              clientCloseQueued = true;
              pendingValidationQueue.push({kind: 'close'});
              return;
            }
            liveRequestQueue.close();
            abortController.abort();
            // The close frame is answered in the `finally` block below, after
            // the request-end hook finishes, so telemetry is flushed while the
            // connection still holds the CPU.
            clientRequestedClose = true;
            return;
          case 'ping':
            if (
              !closeFrameSent &&
              !clientRequestedClose &&
              !clientCloseQueued &&
              !protocolClosed
            ) {
              tryWriteWsPong({socket, payload: event.payload});
            }
            break;
          case 'pong':
            break;
          case 'error':
            rejectWsProtocol(event.code, event.reason);
            return;
          case 'message': {
            if (validationStopped) {
              break;
            }
            let parsed: unknown;
            try {
              parsed = JSON.parse(event.payload.toString('utf-8'));
            } catch (e: unknown) {
              this.logger.error(
                `Invalid WebSocket LiveRequest payload: ${getErrorMessage(e)}`,
              );
              break;
            }
            if (!isLiveRequestObject(parsed)) {
              this.logger.warn(
                'Ignoring non-object WebSocket LiveRequest payload.',
              );
              break;
            }
            const payloadBytes = event.payload.length;
            if (asyncValidationDrain !== null) {
              if (!enqueuePendingMessage(parsed, payloadBytes)) {
                return;
              }
              break;
            }
            if (
              !Object.hasOwn(parsed, 'content') ||
              parsed.content === undefined ||
              parsed.content === null
            ) {
              if (!tryEnqueueOrOverflow(parsed, payloadBytes)) {
                return;
              }
              break;
            }

            let uris: CollectedFileUri[];
            try {
              uris = collectContentFileUris(parsed.content);
            } catch (e: unknown) {
              if (e instanceof InputValidationError) {
                rejectWsProtocol(1008, 'Invalid LiveRequest content');
                return;
              }
              throw e;
            }
            if (uris.length === 0) {
              if (!tryEnqueueOrOverflow(parsed, payloadBytes)) {
                return;
              }
              break;
            }
            if (this.fileUriPolicy === denyAllFileUris) {
              rejectWsProtocol(1008, 'fileData.fileUri is not allowed');
              return;
            }

            let deferredToAsync = false;
            for (let i = 0; i < uris.length; i++) {
              const {uri, mimeType} = uris[i];
              const policyContext: FileUriPolicyContext = {
                source: 'websocket',
                appName,
                userId,
                sessionId,
                ...(mimeType !== undefined ? {mimeType} : {}),
              };
              let result: boolean | Promise<boolean>;
              try {
                result = this.fileUriPolicy(uri, policyContext);
              } catch {
                rejectWsProtocol(1008, 'fileData.fileUri is not allowed');
                return;
              }
              if (isPromiseLike(result)) {
                deferredToAsync = true;
                if (
                  !enqueuePendingMessage(
                    parsed,
                    payloadBytes,
                    uris.slice(i + 1),
                    result,
                  )
                ) {
                  return;
                }
                break;
              }
              if (result !== true) {
                rejectWsProtocol(1008, 'fileData.fileUri is not allowed');
                return;
              }
            }
            if (
              !deferredToAsync &&
              !tryEnqueueOrOverflow(parsed, payloadBytes)
            ) {
              return;
            }
            break;
          }
          default: {
            const exhaustive: never = event;
            throw new Error(
              `Unknown WebSocket event: ${JSON.stringify(exhaustive)}`,
            );
          }
        }
      }
    };

    socket.on('data', (chunk: Buffer) => {
      processIncomingChunk(chunk);
    });
    socket.on('end', () => {
      if (protocolClosed || clientRequestedClose || socketTerminated) {
        return;
      }
      if (asyncValidationDrain !== null) {
        if (clientCloseQueued) {
          if (closeDrainGraceTimer === undefined) {
            closeDrainGraceTimer = setTimeout(() => {
              closeDrainGraceTimer = undefined;
              if (protocolClosed || clientRequestedClose || socketTerminated) {
                return;
              }
              terminateSocket();
              if (!socket.destroyed && !socket.writableEnded) {
                socket.destroy();
              }
            }, WS_CLOSE_FLUSH_TIMEOUT_MS);
            closeDrainGraceTimer.unref?.();
          }
          return;
        }
        terminateSocket();
        if (!socket.destroyed && !socket.writableEnded) {
          socket.destroy();
        }
        return;
      }
      liveRequestQueue.close();
      abortController.abort();
    });
    socket.on('close', terminateSocket);
    socket.on('error', terminateSocket);
    if (socket.destroyed) {
      terminateSocket();
    }

    if (head.length > 0) {
      processIncomingChunk(head);
      if (
        asyncValidationDrain !== null &&
        !protocolClosed &&
        !socketTerminated
      ) {
        let resolveFence: () => void = () => {};
        const fencePromise = new Promise<void>((resolve) => {
          resolveFence = resolve;
        });
        pendingValidationQueue.push({
          kind: 'fence',
          resolve: resolveFence,
        });
        let onStop: (() => void) | undefined;
        try {
          const stopPromise = new Promise<void>((resolve) => {
            onStop = resolve;
            stopListeners.add(onStop);
          });
          await Promise.race([fencePromise, stopPromise]);
        } finally {
          if (onStop !== undefined) {
            stopListeners.delete(onStop);
          }
        }
      }
    }
    if (protocolClosed) {
      if (pendingProtocolClose !== null) {
        await pendingProtocolClose;
      } else {
        await endRequest();
        if (!socket.destroyed && !socket.writableEnded) {
          socket.destroy();
        }
      }
      return;
    }
    if (socketTerminated) {
      await endRequest();
      if (!socket.destroyed && !socket.writableEnded) {
        socket.destroy();
      }
      return;
    }
    if (clientRequestedClose) {
      await endRequest();
      sendWsClose(1000);
      return;
    }

    try {
      // Resolve the app through the loader first, so an unknown app name
      // never reaches the `.env` lookup.
      const agentFile = await this.agentLoader.getAgentFile(appName);
      this.currentAppNameRef.value = appName;
      this.loadAgentDotenv(appName);
      await using _bundleLease = agentFile.retain();
      const loaded = await agentFile.load();
      const runner = await this.getRunner(loaded, appName);
      if (
        protocolClosed ||
        clientRequestedClose ||
        abortController.signal.aborted
      ) {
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
          if (protocolClosed || clientRequestedClose) {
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
      if (!protocolClosed && !clientRequestedClose) {
        this.logger.error(`Error in run_live WebSocket: ${getErrorMessage(e)}`);
        await endRequest();
        sendWsClose(1011, 'Internal server error');
      }
    } finally {
      validationStopped = true;
      clearCloseDrainGraceTimer();
      clearPendingValidations();
      notifyValidationStopped();
      liveRequestQueue.clearAndClose();
      if (pendingProtocolClose !== null) {
        await pendingProtocolClose;
      } else {
        await endRequest();
      }
      if (clientRequestedClose && !protocolClosed) {
        sendWsClose(1000);
      }
      frameParser.close();
      if (!socket.destroyed && !socket.writableEnded) {
        socket.destroy();
      }
    }
  }

  async stop(): Promise<void> {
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
    await Promise.all([closeRunners(runners), ...this.closingRetiredRunners]);
    if (this.ownsAgentLoader) {
      await this.agentLoader.disposeAll();
    }

    const server = this.server;
    // A failed `start()` (EADDRINUSE) and an already-closed server both leave
    // `this.server` assigned, and `close()` on either rejects with
    // ERR_SERVER_NOT_RUNNING. Neither has a listener left, so both are stopped.
    if (!server?.listening) {
      return;
    }

    return new Promise((resolve, reject) => {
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

    return isApp(loaded) ? loaded.rootAgent : loaded;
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
      const rootAgent = isApp(loaded) ? loaded.rootAgent : loaded;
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
    newMessage: Content;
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
 * Narrows a value to a non-null, non-array JSON object record.
 */
function isJsonRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Extracts and validates `evalSetId` from a `POST .../eval-sets`
 * `CreateEvalSetRequest` JSON body, accepting both `camelCase` and `snake_case`
 * field names.
 */
function parseEvalSetIdFromCreateBody(rawBody: unknown): string {
  if (!isJsonRecord(rawBody)) {
    throw new InputValidationError(
      'Invalid create eval set request: expected a JSON object.',
    );
  }
  const rawEvalSet = rawBody['evalSet'] ?? rawBody['eval_set'];
  if (!isJsonRecord(rawEvalSet)) {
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
  if (!isJsonRecord(rawBody)) {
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
  if (!isJsonRecord(rawBody)) {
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
    if (!isJsonRecord(item)) {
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
): string | undefined {
  if (state === undefined || state === null) {
    return undefined;
  }
  try {
    assertCallerAllowedStateKeys(state, fieldName);
    return undefined;
  } catch (e: unknown) {
    if (e instanceof InputValidationError) {
      return e.message;
    }
    throw e;
  }
}

/**
 * Returns a plain-object copy of `state` containing only caller-allowed keys.
 */
function filterCallerAllowedState(
  state: Record<string, unknown> | undefined,
): Record<string, unknown> {
  const filtered: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(publicState(state))) {
    if (isCallerAllowedStateKey(key)) {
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

function isPromiseLike(value: unknown): value is PromiseLike<unknown> {
  return (
    (typeof value === 'object' || typeof value === 'function') &&
    value !== null &&
    'then' in value &&
    typeof value.then === 'function'
  );
}
