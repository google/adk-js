/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  A2A_PROTOCOL_VERSION,
  AGENT_CARD_PATH,
  AgentCard,
  AgentInterface,
  type ListTasksRequest,
  type ListTasksResponse,
  SecurityScheme,
  type Task,
} from '@a2a-js/sdk';
import {A2A_LEGACY_PROTOCOL_VERSION} from '@a2a-js/sdk/compat/v0_3';
import {
  InMemoryTaskStore,
  PushNotificationSender,
  PushNotificationStore,
  type ServerCallContext,
  TaskStore,
} from '@a2a-js/sdk/server';
import type {UserBuilder} from '@a2a-js/sdk/server/express';
import type express from 'express';
import {StreamingMode} from '../agents/run_config.js';
import {BaseArtifactService} from '../artifacts/base_artifact_service.js';
import {InMemoryArtifactService} from '../artifacts/in_memory_artifact_service.js';
import {BaseCredentialService} from '../auth/credential_service/base_credential_service.js';
import {InMemoryCredentialService} from '../auth/credential_service/in_memory_credential_service.js';
import {getA2aCallerKind} from '../auth/server_auth.js';
import {BaseMemoryService} from '../memory/base_memory_service.js';
import {InMemoryMemoryService} from '../memory/in_memory_memory_service.js';
import {Runner, RunnerConfig} from '../runner/runner.js';
import {BaseSessionService} from '../sessions/base_session_service.js';
import {InMemorySessionService} from '../sessions/in_memory_session_service.js';
import {runWithRemoteTraceContext} from '../telemetry/api/instrumentation.js';
import {describeValueType} from '../utils/error_utils.js';
import {logger} from '../utils/logger.js';
import {loadOptionalPeer} from '../utils/optional_peer.js';
import {
  isRunnableRoot,
  RunnableRoot,
} from '../workflow/run_node_as_invocation.js';
import {
  getA2AAgentCard,
  resolveAgentCard,
  ResolveAgentCardOptions,
  SkillSecurity,
} from './agent_card.js';
import {A2AAgentExecutor} from './agent_executor.js';
import {
  AdkDefaultRequestHandler,
  getA2aRequestMetadata,
} from './request_metadata.js';

export {AdkDefaultRequestHandler, getA2aRequestMetadata};

/**
 * Loads Express and the Express bindings of `@a2a-js/sdk`, which are only
 * needed by {@link toA2a}.
 *
 * `@a2a-js/sdk` itself already declares `express` as an optional peer, and ADK
 * follows suit: an agent that is never mounted as an HTTP service should not
 * have to download a web framework. Both modules are imported here rather
 * than at the top of the file, because `@a2a-js/sdk/server/express` imports
 * `express` eagerly and would otherwise make the whole ADK entry point
 * unloadable without it.
 */
async function loadExpressBindings(): Promise<{
  express: typeof express;
  a2aExpress: typeof import('@a2a-js/sdk/server/express');
}> {
  const expressModule = await loadOptionalPeer(
    {packageName: 'express', feature: 'toA2a'},
    () => import('express'),
  );
  // `@a2a-js/sdk` is itself a hard dependency, so with Express resolved above
  // this import can no longer fail for a missing package.
  const a2aExpress = await import('@a2a-js/sdk/server/express');
  return {express: expressModule.default, a2aExpress};
}

const SERVICE_TASK_OWNER = Symbol('serviceTaskOwner');
const UNAUTHENTICATED_TASK_OWNER = Symbol('unauthenticatedTaskOwner');

type RecordedTaskOwner =
  string | typeof SERVICE_TASK_OWNER | typeof UNAUTHENTICATED_TASK_OWNER;

interface TaskOwnerRecord {
  readonly owner: RecordedTaskOwner;
  settled: boolean;
  pendingSaves: number;
}

type TaskCallerPolicy =
  | {kind: 'service'}
  | {kind: 'unauthenticated'}
  | {kind: 'user'; owner: string | null};

/**
 * Resolves the caller's ownership enforcement policy from `context.user`.
 */
function getTaskCallerPolicy(context?: ServerCallContext): TaskCallerPolicy {
  const user = context?.user;
  if (!user?.isAuthenticated) {
    return {kind: 'unauthenticated'};
  }
  if (getA2aCallerKind(user) === 'service') {
    return {kind: 'service'};
  }
  const trimmedUserName =
    typeof user.userName === 'string' ? user.userName.trim() : '';
  return {
    kind: 'user',
    owner: trimmedUserName.length > 0 ? trimmedUserName : null,
  };
}

function encodeListCursor(task: Task): string {
  return Buffer.from(
    JSON.stringify({id: task.id, timestamp: task.status?.timestamp ?? ''}),
    'utf8',
  ).toString('base64url');
}

/**
 * Wraps the default `InMemoryTaskStore` to isolate tasks per authenticated
 * end-user while allowing unauthenticated development mode (only for unowned
 * tasks) and `'service'` callers to operate without per-user restrictions.
 */
class UserScopedTaskStore implements TaskStore {
  private readonly taskOwners = new Map<string, TaskOwnerRecord>();

  constructor(private readonly delegate: TaskStore) {}

  async list(
    params: ListTasksRequest,
    context?: ServerCallContext,
  ): Promise<ListTasksResponse> {
    const policy = getTaskCallerPolicy(context);
    const pageSize = params.pageSize ?? 50;

    if (policy.kind === 'service') {
      return this.delegate.list(params, context as ServerCallContext);
    }
    if (policy.kind === 'user' && policy.owner === null) {
      return {tasks: [], nextPageToken: '', pageSize, totalSize: 0};
    }

    // Collect every task matching the delegate's filters, then retain only
    // tasks visible to the caller so neither tasks nor totalSize leak across
    // owners.
    const visible: Task[] = [];
    let delegateToken: string | undefined;
    for (;;) {
      const response = await this.delegate.list(
        {...params, pageSize: 100, pageToken: delegateToken ?? ''},
        context as ServerCallContext,
      );
      for (const task of response.tasks) {
        const existing = this.taskOwners.get(task.id);
        const allowed =
          policy.kind === 'unauthenticated'
            ? existing === undefined ||
              existing.owner === UNAUTHENTICATED_TASK_OWNER
            : existing?.owner === policy.owner;
        if (allowed) {
          visible.push(task);
        }
      }
      if (!response.nextPageToken) {
        break;
      }
      delegateToken = response.nextPageToken;
    }

    const totalSize = visible.length;
    let remaining = visible;
    if (params.pageToken) {
      const cursorIndex = remaining.findIndex(
        (task) => encodeListCursor(task) === params.pageToken,
      );
      remaining = cursorIndex === -1 ? [] : remaining.slice(cursorIndex + 1);
    }

    const tasks = remaining.slice(0, pageSize);
    const nextPageToken =
      remaining.length > pageSize
        ? encodeListCursor(tasks[tasks.length - 1])
        : '';
    return {tasks, nextPageToken, pageSize, totalSize};
  }

  async save(task: Task, context?: ServerCallContext): Promise<void> {
    const policy = getTaskCallerPolicy(context);
    const existing = this.taskOwners.get(task.id);
    let targetOwner: RecordedTaskOwner;

    switch (policy.kind) {
      case 'service':
        targetOwner = SERVICE_TASK_OWNER;
        break;
      case 'unauthenticated':
        if (
          existing !== undefined &&
          existing.owner !== UNAUTHENTICATED_TASK_OWNER
        ) {
          throw new Error(
            `Task '${task.id}' cannot be modified by an unauthenticated caller.`,
          );
        }
        targetOwner = UNAUTHENTICATED_TASK_OWNER;
        break;
      case 'user':
        if (policy.owner === null) {
          throw new Error(
            `Task '${task.id}' cannot be saved without a valid authenticated userName.`,
          );
        }
        if (existing !== undefined && existing.owner !== policy.owner) {
          throw new Error(
            `Task '${task.id}' cannot be modified by a different user.`,
          );
        }
        targetOwner = policy.owner;
        break;
      default: {
        const exhaustive: never = policy;
        throw new Error(`Unknown caller policy: ${JSON.stringify(exhaustive)}`);
      }
    }

    // Claim ownership synchronously before awaiting `delegate.save` so
    // concurrent first-save races cannot bypass isolation; preserve existing
    // ownership when a `'service'` caller updates an already-owned task.
    const record: TaskOwnerRecord = existing ?? {
      owner: targetOwner,
      settled: false,
      pendingSaves: 0,
    };
    if (!existing) {
      this.taskOwners.set(task.id, record);
    }

    record.pendingSaves++;
    try {
      await this.delegate.save(task, context as ServerCallContext);
      record.pendingSaves--;
      record.settled = true;
    } catch (error: unknown) {
      record.pendingSaves--;
      if (
        !record.settled &&
        record.pendingSaves === 0 &&
        this.taskOwners.get(task.id) === record
      ) {
        this.taskOwners.delete(task.id);
      }
      throw error;
    }
  }

  async load(
    taskId: string,
    context?: ServerCallContext,
  ): Promise<Task | undefined> {
    const policy = getTaskCallerPolicy(context);
    const existing = this.taskOwners.get(taskId);

    switch (policy.kind) {
      case 'service':
        return this.delegate.load(taskId, context as ServerCallContext);
      case 'unauthenticated':
        if (
          existing !== undefined &&
          existing.owner !== UNAUTHENTICATED_TASK_OWNER
        ) {
          return undefined;
        }
        return this.delegate.load(taskId, context as ServerCallContext);
      case 'user':
        if (policy.owner === null || existing?.owner !== policy.owner) {
          return undefined;
        }
        return this.delegate.load(taskId, context as ServerCallContext);
      default: {
        const exhaustive: never = policy;
        throw new Error(`Unknown caller policy: ${JSON.stringify(exhaustive)}`);
      }
    }
  }
}

/**
 * Express middleware that runs the rest of an A2A request in the trace
 * context its headers carry, so the agent invocation continues the caller's
 * trace.
 */
function continueRemoteTrace(
  req: express.Request,
  _res: express.Response,
  next: express.NextFunction,
): void {
  runWithRemoteTraceContext(req.headers, () => next());
}

/**
 * A request authenticator for the A2A surface.
 *
 * This is the `UserBuilder` hook from `@a2a-js/sdk`: an async function that
 * receives the incoming Express request, validates its credentials (for
 * example a bearer token or an OIDC ID token) and resolves to the
 * authenticated `User`. Implementations should reject unauthenticated
 * requests by throwing (or by resolving to a user whose `isAuthenticated` is
 * `false`), which prevents the underlying agent and its tools from being
 * invoked by anonymous callers.
 */
export type A2aUserBuilder = UserBuilder;

/**
 * Options for the `toA2a` function.
 */
export interface ToA2aOptions {
  /** The host for the A2A RPC URL (default: "localhost") */
  host?: string;
  /** The port for the A2A RPC URL (default: 8000) */
  port?: number;
  /** The protocol for the A2A RPC URL (default: "http") */
  protocol?: string;
  /** The base path for the A2A RPC URL (default: "") */
  basePath?: string;
  /**
   * Optional path prefix to serve the agent under (for example,
   * `"analysis-agent"`). Leading and trailing slashes are normalized so
   * `"analysis-agent"`, `"/analysis-agent"`, and `"/analysis-agent/"` all
   * mount at `"/analysis-agent"`.
   */
  rpcPath?: string;
  /** Optional pre-built AgentCard object or path to agent card JSON */
  agentCard?: AgentCard | string;
  /**
   * Controls how a fetched agent card's RPC URL(s) are validated against
   * the location the card was fetched from. Only relevant when
   * {@link ToA2aOptions.agentCard} is a URL rather than an already-loaded
   * card object or file path; see {@link ResolveAgentCardOptions} for
   * what each option relaxes and why both default to failing closed.
   */
  resolveAgentCardOptions?: ResolveAgentCardOptions;
  /**
   * Optional A2A task store for persisting task state.
   *
   * When omitted, `toA2a` creates a default `InMemoryTaskStore` wrapped with
   * per-user ownership isolation for authenticated user callers. Custom
   * `TaskStore` implementations are passed through untouched and must enforce
   * caller isolation themselves using `context.user`.
   */
  taskStore?: TaskStore;
  /** Optional A2A push notification configuration store. */
  pushConfigStore?: PushNotificationStore;
  /** Optional A2A push notification sender. */
  pushNotificationSender?: PushNotificationSender;
  /** Optional factory function that creates an {@link A2AAgentExecutor} from a {@link Runner}. */
  agentExecutorFactory?: (runner: Runner) => A2AAgentExecutor;
  /**
   * Optional security scheme definitions included on the generated `AgentCard`.
   * Ignored with a warning when {@link ToA2aOptions.agentCard} is provided.
   */
  securitySchemes?: Record<string, SecurityScheme>;
  /**
   * Optional default security requirements applied to all generated skills on
   * the card unless overridden per tool via `BaseTool.customMetadata['security']`.
   * Ignored with a warning when {@link ToA2aOptions.agentCard} is provided.
   */
  defaultSkillSecurity?: SkillSecurity;
  /** Optional pre-built Runner object */
  runner?: Runner;
  /** Optional session service */
  sessionService?: BaseSessionService;
  /** Optional memory service */
  memoryService?: BaseMemoryService;
  /** Optional artifact service */
  artifactService?: BaseArtifactService;
  /** Optional credential service */
  credentialService?: BaseCredentialService;
  /** Optional existing express application */
  app?: express.Application;
  /**
   * Authenticator used to validate incoming A2A requests.
   *
   * A2A is the production-intended inter-agent surface: any network-reachable
   * caller that can reach it can invoke the agent and its tools with arbitrary
   * input and read the output. Provide a `UserBuilder` (from
   * `@a2a-js/sdk/server/express`) that validates the request's credentials —
   * for example a bearer token or an OIDC ID token — and it will be wired into
   * both the REST and JSON-RPC handlers.
   *
   * When omitted, `toA2a` fails closed and throws unless
   * {@link ToA2aOptions.allowUnauthenticated} is explicitly set to `true`.
   */
  authentication?: A2aUserBuilder;
  /**
   * Explicit escape hatch to mount the A2A surface WITHOUT authentication.
   *
   * This is intentionally insecure and must only be used for local, trusted
   * development where the surface is not network reachable. When set to
   * `true` (and no {@link ToA2aOptions.authentication} is provided), a loud
   * warning is logged and the handlers are mounted with no authentication.
   *
   * Defaults to `false`, which makes `toA2a` fail closed.
   */
  allowUnauthenticated?: boolean;
}

/**
 * Resolves the `UserBuilder` used to authenticate the A2A surface, failing
 * closed by default.
 *
 * - If an {@link ToA2aOptions.authentication} authenticator is provided, it is
 *   used for both the REST and JSON-RPC handlers.
 * - Otherwise, if {@link ToA2aOptions.allowUnauthenticated} is explicitly
 *   `true`, a loud warning is logged and the surface is mounted with no
 *   authentication.
 * - Otherwise, an error is thrown: the A2A surface must not be exposed without
 *   authentication.
 */
function resolveA2aUserBuilder(
  options: ToA2aOptions,
  a2aExpress: typeof import('@a2a-js/sdk/server/express'),
): UserBuilder {
  if (options.authentication) {
    return options.authentication;
  }

  if (options.allowUnauthenticated === true) {
    logger.warn(
      'SECURITY WARNING: Mounting the A2A server WITHOUT authentication ' +
        'because `allowUnauthenticated: true` was set. The agent and all of ' +
        'its tools are exposed to any network-reachable caller, which can ' +
        'invoke them with arbitrary input and read the output. Do NOT use ' +
        'this outside of local, trusted development.',
    );
    return a2aExpress.UserBuilder.noAuthentication;
  }

  throw new Error(
    'toA2a: refusing to mount the A2A server without authentication. The A2A ' +
      'surface lets any network-reachable caller invoke this agent and its ' +
      'tools with arbitrary input and read the output, so it must be ' +
      'authenticated. Provide `authentication` (a UserBuilder that validates ' +
      'the request, e.g. a bearer token or OIDC credential) or, only for ' +
      'local/trusted development, explicitly set `allowUnauthenticated: ' +
      'true`.',
  );
}

/**
 * Builds the interfaces `toA2a` serves: JSON-RPC and HTTP+JSON, each for
 * A2A v1.0 first and then for A2A v0.3 on the same URL.
 *
 * The v0.3 entries are what lets the compatibility layer of `@a2a-js/sdk`
 * answer a v0.3 client: it accepts a request only for a protocol version the
 * card declares, and it builds the v0.3 card from them. A v1.0 client picks the
 * v1.0 entries.
 */
function buildAgentInterfaces(rpcUrl: string): AgentInterface[] {
  const endpoints = [
    {url: `${rpcUrl}/jsonrpc`, protocolBinding: 'JSONRPC'},
    {url: `${rpcUrl}/rest`, protocolBinding: 'HTTP+JSON'},
  ];
  return [A2A_PROTOCOL_VERSION, A2A_LEGACY_PROTOCOL_VERSION].flatMap(
    (protocolVersion) =>
      endpoints.map(({url, protocolBinding}) => ({
        url,
        protocolBinding,
        protocolVersion,
        tenant: '',
      })),
  );
}

/**
 * Reports whether a card declares an A2A v0.3 interface: one whose protocol
 * version is in [0.3, 1.0), or that names no version, which A2A reads as 0.3.
 */
function declaresLegacyInterface(agentCard: AgentCard): boolean {
  return (agentCard.supportedInterfaces ?? []).some(
    ({protocolVersion}) => !protocolVersion || /^0\./.test(protocolVersion),
  );
}

/**
 * Converts an ADK agent to an Express application with A2A handlers.
 *
 * The handlers serve A2A v1.0. When the card declares an A2A v0.3 interface
 * (the generated card does), they also answer A2A v0.3 clients through the
 * compatibility layer of `@a2a-js/sdk`: a request without an `A2A-Version`
 * header, or with `A2A-Version: 0.3`, is served as v0.3, and the agent card
 * endpoint returns the v1.0 card to a request with `A2A-Version: 1.0` and
 * otherwise a v0.3 card that also lists the v1.0 interfaces. For a card that
 * declares only v1.0 interfaces, the compatibility layer stays off and the
 * card endpoint always returns the v1.0 card.
 *
 * @param agent The ADK agent or workflow to convert
 * @param options Configuration options
 * @returns An Express application
 * @throws TypeError when `agent` is not a `BaseAgent` or `Workflow`.
 */
export async function toA2a(
  agent: RunnableRoot,
  options: ToA2aOptions = {},
): Promise<express.Application> {
  if (!isRunnableRoot(agent)) {
    throw new TypeError(
      `toA2a requires a BaseAgent or Workflow, got ${describeValueType(agent)}.`,
    );
  }

  const {express: expressFactory, a2aExpress} = await loadExpressBindings();

  // Fail closed before doing any work: the A2A surface must be authenticated
  // unless the caller explicitly opts out.
  const userBuilder = resolveA2aUserBuilder(options, a2aExpress);

  const host = options.host ?? 'localhost';
  const port = options.port ?? 8000;
  const protocol = options.protocol ?? 'http';
  let basePath: string;
  let basePathOption: 'rpcPath' | 'basePath';
  if (options.rpcPath !== undefined) {
    const normalizedRpcPath = options.rpcPath.replace(/^\/+|\/+$/g, '');
    basePath = normalizedRpcPath ? `/${normalizedRpcPath}` : '';
    basePathOption = 'rpcPath';
  } else {
    basePath = options.basePath || '';
    basePathOption = 'basePath';
  }
  const rpcUrl = `${protocol}://${host}:${port}${basePath}`;

  if (options.agentCard && basePath.replace(/^\/+|\/+$/g, '')) {
    logger.warn(
      `Both agentCard and ${basePathOption} were provided; routes are mounted under "${basePath}" ` +
        "but the provided agentCard's advertised url is left unchanged, so " +
        'clients reading the card may not reach the served location.',
    );
  }

  let securitySchemes = options.securitySchemes;
  let defaultSkillSecurity = options.defaultSkillSecurity;
  if (
    options.agentCard &&
    (securitySchemes !== undefined || defaultSkillSecurity !== undefined)
  ) {
    logger.warn(
      'Both agentCard and securitySchemes/defaultSkillSecurity were provided; ' +
        'the provided agentCard is used as-is, so securitySchemes and ' +
        'defaultSkillSecurity are ignored.',
    );
    securitySchemes = undefined;
    defaultSkillSecurity = undefined;
  }

  const agentCard = options.agentCard
    ? await resolveAgentCard(options.agentCard, options.resolveAgentCardOptions)
    : await getA2AAgentCard(agent, buildAgentInterfaces(rpcUrl), {
        securitySchemes,
        defaultSkillSecurity,
      });

  const defaultRunnerConfig: RunnerConfig = {
    agent,
    appName: agent.name,
    sessionService: options.sessionService ?? new InMemorySessionService(),
    memoryService: options.memoryService ?? new InMemoryMemoryService(),
    artifactService: options.artifactService ?? new InMemoryArtifactService(),
    credentialService:
      options.credentialService ?? new InMemoryCredentialService(),
  };

  const agentExecutor = options.agentExecutorFactory
    ? options.agentExecutorFactory(
        options.runner ?? new Runner(defaultRunnerConfig),
      )
    : new A2AAgentExecutor({
        runner: options.runner ?? defaultRunnerConfig,
        runConfig: {
          streamingMode: StreamingMode.SSE,
        },
      });

  // Pass a shared owner scope to the delegate store so `UserScopedTaskStore`
  // is the single source of truth for ownership isolation (allowing `'service'`
  // callers to access user-owned tasks while isolating end users from each
  // other).
  const taskStore: TaskStore =
    options.taskStore ??
    new UserScopedTaskStore(new InMemoryTaskStore(() => ''));
  const requestHandler =
    options.pushConfigStore !== undefined ||
    options.pushNotificationSender !== undefined
      ? new AdkDefaultRequestHandler(
          agentCard,
          taskStore,
          agentExecutor,
          undefined,
          options.pushConfigStore,
          options.pushNotificationSender,
        )
      : new AdkDefaultRequestHandler(agentCard, taskStore, agentExecutor);

  const legacyCompat = {enabled: declaresLegacyInterface(agentCard)};

  const app = options.app ?? expressFactory();
  if (!options.app) {
    // Parse JSON bodies only. `application/x-www-form-urlencoded` is a
    // CORS-safelisted content type, so a browser sends it cross-origin as a
    // simple request with no preflight; parsing it would let any web page
    // drive these endpoints with a drive-by form POST. Requiring JSON forces
    // a preflight, which this app does not answer.
    app.use(expressFactory.json({limit: '50mb'}));
  }

  app.use(
    `${basePath}/${AGENT_CARD_PATH}`,
    a2aExpress.agentCardHandler({
      agentCardProvider: requestHandler,
      legacyCompat,
    }),
  );
  app.use(
    `${basePath}/rest`,
    continueRemoteTrace,
    a2aExpress.restHandler({
      requestHandler,
      userBuilder,
      legacyCompat,
    }),
  );
  app.use(
    `${basePath}/jsonrpc`,
    continueRemoteTrace,
    a2aExpress.jsonRpcHandler({
      requestHandler,
      userBuilder,
      legacyCompat,
    }),
  );

  return app;
}
