/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  App,
  BaseArtifactService,
  BaseCredentialService,
  BaseMemoryService,
  BaseSessionService,
  createEventActions,
  Event,
  type EventActions,
  getPendingUserInputRequests,
  getUserInputRequests,
  InMemoryArtifactService,
  InMemoryCredentialService,
  InMemoryMemoryService,
  InMemorySessionService,
  isApp,
  loadDotenvForAgent,
  markRestored,
  publicSession,
  requiresUserInput,
  RunnableRoot,
  Runner,
  Session,
  UserInputKind,
  UserInputRequest,
  validatePathSegment,
} from '@google/adk';
import {Aclosing, isCallerAllowedStateKey} from '@google/adk/internal';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as readline from 'node:readline';

import {AgentFile, AgentFileOptions} from '../utils/agent_loader.js';
import {
  getAbsolutePath,
  loadFileData,
  saveToFile,
} from '../utils/file_utils.js';
import {setupTelemetry} from '../utils/telemetry_utils.js';

const HOW_TO_ANSWER: Record<UserInputKind, string> = {
  input: 'Type your reply at the next prompt to continue.',
  credential: 'Type the credential at the next prompt to continue.',
  confirmation: "Reply 'yes' to approve or 'no' to reject.",
};

/**
 * Formatting only — detection lives in `getUserInputRequests`. This decides how
 * the CLI words a pause and how the user is told to answer it.
 */
function renderUserInputRequest(request: UserInputRequest): string {
  const author = request.author ?? 'agent';
  const lines: string[] = [];

  switch (request.kind) {
    case 'input':
      lines.push(`--- [${author}] is waiting for your input ---`);
      break;
    case 'credential':
      lines.push(`--- [${author}] is waiting for a credential ---`);
      break;
    case 'confirmation':
      lines.push(
        `--- [${author}] is waiting for confirmation ---` +
          (request.toolName ? `\nTool: ${request.toolName}` : ''),
      );
      break;
    default:
      break;
  }

  if (request.message) {
    lines.push(request.message);
  }
  if (request.payload != null) {
    lines.push(`Payload: ${JSON.stringify(request.payload)}`);
  }
  if (request.responseSchema != null) {
    lines.push(`Expected response: ${JSON.stringify(request.responseSchema)}`);
  }

  const scheme = request.authConfig?.authScheme as
    {type?: string; in?: string; name?: string} | undefined;
  if (scheme?.type) {
    const where =
      scheme.in && scheme.name ? ` (${scheme.in} ${scheme.name})` : '';
    lines.push(`Auth scheme: ${scheme.type}${where}`);
  }

  lines.push(HOW_TO_ANSWER[request.kind]);

  return lines.join('\n');
}

interface PrintEventOptions {
  /**
   * Whether to announce the pauses this event raised. Off when replaying a
   * saved transcript, where a pause shown per event would re-ask questions the
   * user already answered; the still-open ones are printed once afterwards.
   */
  announcePauses?: boolean;
}

/**
 * Renders a node output for the transcript: a string as itself, anything else
 * as JSON. The empty string is named rather than printed.
 */
function renderOutput(output: unknown): string {
  if (typeof output === 'string') {
    return output === '' ? '(empty response)' : output;
  }
  try {
    return JSON.stringify(output) ?? String(output);
  } catch {
    return String(output);
  }
}

/** Prints one event's text, plus anything the user would otherwise not see. */
function printEvent(event: Event, options: PrintEventOptions = {}): void {
  const {announcePauses = true} = options;
  const author = event.author ?? 'agent';

  const text = (event.content?.parts ?? [])
    .map((part) => part.text || '')
    .join('');
  if (text) {
    console.log(`[${author}]: ${text}`);
  } else if (event.output !== undefined && !event.partial) {
    console.log(`[${author}]: ${renderOutput(event.output)}`);
  }

  // Model failures (invalid API key, quota, safety blocks, ...) are surfaced as
  // events carrying `errorCode`/`errorMessage` and no `content`, so printing
  // only `content.parts` makes the whole run look like it succeeded silently.
  // Report the error on stderr and mark the process as failed.
  if (event.errorCode || event.errorMessage) {
    const detail = [event.errorCode, event.errorMessage]
      .filter(Boolean)
      .join(': ');
    console.error(`[${author}] error: ${detail}`);
    process.exitCode = 1;
  }

  if (!announcePauses) {
    return;
  }

  for (const request of getUserInputRequests(event)) {
    console.log(renderUserInputRequest(request));
  }
}

interface InputFile {
  state: Record<string, unknown>;
  queries: string[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

async function loadInputFile(filePath: string): Promise<InputFile | undefined> {
  const absolutePath = getAbsolutePath(filePath);
  const contents = await loadFileData<unknown>(absolutePath);
  if (contents === undefined) {
    return;
  }

  if (
    !isRecord(contents) ||
    !isRecord(contents.state) ||
    !Array.isArray(contents.queries) ||
    !contents.queries.every((query) => typeof query === 'string')
  ) {
    throw new Error(
      `Invalid replay file ${absolutePath}: expected an object with an object "state" and an array of string "queries".`,
    );
  }

  return {
    state: contents.state,
    queries: contents.queries,
  };
}

/**
 * The one readline interface for the run, created on first prompt. A fresh
 * interface per prompt discards the lines readline had already read ahead from
 * a pipe.
 */
let sharedReadline: readline.Interface | undefined;

function getReadline(): readline.Interface {
  sharedReadline ??= readline.createInterface({
    input: process.stdin,
    output: process.stdout,
  });
  return sharedReadline;
}

/** Releases the shared interface, so an idle stdin stops holding the process open. */
function closeUserInput(): void {
  sharedReadline?.close();
  sharedReadline = undefined;
}

async function getUserInput(prompt: string): Promise<string> {
  const rl = getReadline();
  const answer = await new Promise<string>((resolve) => {
    rl.question(prompt, resolve);
  });

  if (!process.stdin.isTTY) {
    console.log(answer);
  }
  return answer;
}

const PROTOTYPE_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

function isRestoredCallerStateKey(key: string): boolean {
  return isCallerAllowedStateKey(key, {allowAppState: true});
}

function isNonPrototypeKey(key: string): boolean {
  return !PROTOTYPE_KEYS.has(key);
}

/**
 * Removes own `'__proto__'` properties from JSON-parsed arrays and objects so
 * restored session payloads cannot re-parent prototypes when copied.
 */
function stripProtoKeys(root: unknown): void {
  const stack: unknown[] = [root];
  while (stack.length > 0) {
    const current = stack.pop();
    if (typeof current !== 'object' || current === null) {
      continue;
    }
    if (Object.hasOwn(current, '__proto__')) {
      Reflect.deleteProperty(current, '__proto__');
    }
    for (const value of Object.values(current)) {
      if (typeof value === 'object' && value !== null) {
        stack.push(value);
      }
    }
  }
}

function filterRestoredRecord<V>(
  record: Record<string, V> | undefined,
  allowKey: (key: string) => boolean,
): Record<string, V> {
  const filtered: Record<string, V> = {};
  if (!isRecord(record)) {
    return filtered;
  }
  for (const [key, value] of Object.entries(record)) {
    if (allowKey(key)) {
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

/**
 * Sanitizes a restored saved-session event while preserving legitimate
 * metadata and event actions, stripping ADK-internal state keys and
 * prototype-polluting keys.
 */
function sanitizeRestoredEvent(event: Event): Event {
  const actions = isRecord(event.actions) ? event.actions : undefined;
  const sanitizedActions: Partial<EventActions> = {
    ...actions,
    stateDelta: filterRestoredRecord(
      actions?.stateDelta,
      isRestoredCallerStateKey,
    ),
    artifactDelta: filterRestoredRecord(
      actions?.artifactDelta,
      isNonPrototypeKey,
    ),
    requestedAuthConfigs: filterRestoredRecord(
      actions?.requestedAuthConfigs,
      isNonPrototypeKey,
    ),
    requestedToolConfirmations: filterRestoredRecord(
      actions?.requestedToolConfirmations,
      isNonPrototypeKey,
    ),
  };
  if (actions?.agentState !== undefined) {
    sanitizedActions.agentState = filterRestoredRecord(
      actions.agentState,
      isNonPrototypeKey,
    );
  }

  return {
    ...event,
    ...(event.customMetadata !== undefined
      ? {
          customMetadata: filterRestoredRecord(
            event.customMetadata,
            isNonPrototypeKey,
          ),
        }
      : {}),
    actions: createEventActions(sanitizedActions),
  };
}

interface CreateCliRunnerOptions {
  app?: App;
  appName?: string;
  agent?: RunnableRoot;
  artifactService: BaseArtifactService;
  sessionService: BaseSessionService;
  memoryService?: BaseMemoryService;
  credentialService?: BaseCredentialService;
}

function createCliRunner(options: CreateCliRunnerOptions): Runner {
  const agent = options.app?.rootAgent ?? options.agent;
  if (!agent) {
    throw new Error('cli_run requires a rootAgent or an app.');
  }
  return new Runner({
    app: options.app,
    appName: options.appName ?? options.app?.name ?? agent.name,
    agent,
    artifactService: options.artifactService,
    sessionService: options.sessionService,
    memoryService: options.memoryService,
    credentialService: options.credentialService,
  });
}

interface RunFromInputFileOptions {
  appName: string;
  userId: string;
  agent: RunnableRoot;
  app?: App;
  artifactService: BaseArtifactService;
  sessionService: BaseSessionService;
  memoryService?: BaseMemoryService;
  credentialService?: BaseCredentialService;
  fileContent: InputFile | undefined;
}
/**
 * Executes scripted queries from a trusted developer `--replay` JSON fixture,
 * seeding `fileContent.state` directly into `createSession`.
 */
async function runFromInputFile(
  options: RunFromInputFileOptions,
): Promise<Session | undefined> {
  const {fileContent} = options;
  if (fileContent === undefined) {
    return;
  }

  fileContent.state['_time'] = new Date().toISOString();

  const session = await options.sessionService.createSession({
    appName: options.appName,
    userId: options.userId,
    state: fileContent.state,
  });

  const runner = createCliRunner({
    app: options.app,
    appName: options.appName,
    agent: options.agent,
    artifactService: options.artifactService,
    sessionService: options.sessionService,
    memoryService: options.memoryService,
    credentialService: options.credentialService,
  });
  let waitingOnUser = false;

  try {
    for (const query of fileContent.queries) {
      console.log(`[user]: ${query}`);

      const runOptions = {
        userId: session.userId,
        sessionId: session.id,
        newMessage: {role: 'user', parts: [{text: query}]},
        // Interactive CLI: let a plain-text "yes"/"no" resolve a pending tool
        // confirmation (opt-in; off by default on non-interactive surfaces).
        runConfig: {plainTextToolConfirmation: true},
      };

      waitingOnUser = false;
      for await (const event of new Aclosing(runner.runAsync(runOptions))) {
        printEvent(event);
        // A scripted run has no prompt to answer at: whatever the pause asked
        // for has to be the next query in the file.
        waitingOnUser = requiresUserInput(event) || waitingOnUser;
      }
    }

    if (waitingOnUser) {
      console.error(
        'The run ended while still waiting for user input. ' +
          'Add the answer as the next query in the input file.',
      );
    }

    return session;
  } finally {
    await runner.close();
  }
}

interface RunInteractivelyOptions {
  rootAgent?: RunnableRoot;
  app?: App;
  session: Session;
  artifactService: BaseArtifactService;
  sessionService: BaseSessionService;
  memoryService?: BaseMemoryService;
  credentialService?: BaseCredentialService;
  onAgentFileReloaded?: (
    subscribe: (reloaded: RunnableRoot | App) => void,
  ) => void;
}
async function runInteractively(
  options: RunInteractivelyOptions,
): Promise<void> {
  let runner = createCliRunner({
    app: options.app,
    appName: options.session.appName,
    agent: options.rootAgent,
    artifactService: options.artifactService,
    sessionService: options.sessionService,
    memoryService: options.memoryService,
    credentialService: options.credentialService,
  });
  let turnInFlight = false;
  const retiredRunners: Runner[] = [];

  const closeRunnerSafely = async (target: Runner): Promise<void> => {
    try {
      await target.close();
    } catch (e: unknown) {
      console.warn('Failed to close previous runner:', e);
    }
  };

  options.onAgentFileReloaded?.((reloaded: RunnableRoot | App) => {
    const previousRunner = runner;
    const reloadedApp = isApp(reloaded) ? reloaded : undefined;
    const reloadedAgent = isApp(reloaded) ? reloaded.rootAgent : reloaded;
    runner = createCliRunner({
      app: reloadedApp,
      appName: options.session.appName,
      agent: reloadedAgent,
      artifactService: options.artifactService,
      sessionService: options.sessionService,
      memoryService: options.memoryService,
      credentialService: options.credentialService,
    });
    if (turnInFlight) {
      retiredRunners.push(previousRunner);
    } else {
      void closeRunnerSafely(previousRunner);
    }
    console.log(`Agent reloaded. New runner created with existing session.`);
  });

  try {
    while (true) {
      const query = await getUserInput('[user]: ');
      const trimmed = query.trim();

      if (!trimmed) {
        continue;
      }

      if (trimmed === 'exit') {
        break;
      }

      turnInFlight = true;
      try {
        for await (const event of new Aclosing(
          runner.runAsync({
            userId: options.session.userId,
            sessionId: options.session.id,
            newMessage: {role: 'user', parts: [{text: query}]},
            // Interactive CLI: let a plain-text "yes"/"no" resolve a pending tool
            // confirmation (opt-in; off by default on non-interactive surfaces).
            runConfig: {plainTextToolConfirmation: true},
          }),
        )) {
          printEvent(event);
        }
      } catch (error) {
        console.error(
          `[ADK CLI] Turn failed: ${
            error instanceof Error ? error.message : String(error)
          }`,
        );
      } finally {
        turnInFlight = false;
        const toClose = retiredRunners.splice(0, retiredRunners.length);
        await Promise.all(toClose.map(closeRunnerSafely));
      }
    }
  } finally {
    const toClose = retiredRunners.splice(0, retiredRunners.length);
    await Promise.all([...toClose.map(closeRunnerSafely), runner.close()]);
  }
}

/**
 * Runs an interactive CLI for a certain agent.
 */
export interface RunAgentOptions {
  agentPath: string;
  /**
   * Path to a trusted developer `--replay` JSON file whose `state` seeds
   * `createSession` directly and whose `queries` run sequentially.
   */
  inputFile?: string;
  savedSessionFile?: string;
  saveSession?: boolean;
  sessionId?: string;
  artifactService?: BaseArtifactService;
  sessionService?: BaseSessionService;
  memoryService?: BaseMemoryService;
  credentialService?: BaseCredentialService;
  otelToCloud?: boolean;
  agentFileLoadOptions?: AgentFileOptions;
  reloadAgents?: boolean;
}
export async function runAgent(options: RunAgentOptions): Promise<void> {
  const userId = 'test_user';
  const artifactService =
    options.artifactService || new InMemoryArtifactService();
  const sessionService = options.sessionService || new InMemorySessionService();
  const memoryService = options.memoryService || new InMemoryMemoryService();
  const credentialService =
    options.credentialService ?? new InMemoryCredentialService();

  // The whole run is wrapped so a failure loading, building or running the
  // agent is reported (with a readable stack) on stderr and marks the process
  // as failed, rather than being swallowed or printed to stdout with exit 0.
  let watcher: fs.FSWatcher | undefined;
  try {
    if (options.saveSession && options.sessionId !== undefined) {
      validatePathSegment(options.sessionId, 'sessionId');
    }
    const absAgentPath = getAbsolutePath(options.agentPath);
    loadDotenvForAgent(path.basename(absAgentPath), path.dirname(absAgentPath));

    // Telemetry reads credentials and project settings from the agent's .env.
    if (options.otelToCloud) {
      await setupTelemetry(true);
    }

    const inputFileContent = options.inputFile
      ? await loadInputFile(options.inputFile)
      : undefined;

    await using agentFile = new AgentFile(
      getAbsolutePath(options.agentPath),
      options.agentFileLoadOptions,
    );
    const loaded = await agentFile.load();
    const rootAgent = isApp(loaded) ? loaded.rootAgent : loaded;
    const app = isApp(loaded) ? loaded : undefined;

    const appName = app?.name ?? rootAgent.name;
    const reloadSubscribers: Array<(reloaded: RunnableRoot | App) => void> = [];

    if (options.reloadAgents) {
      const agentFilePath = getAbsolutePath(options.agentPath);
      watcher = fs.watch(agentFilePath, async () => {
        try {
          await using reloadedFile = new AgentFile(
            agentFilePath,
            options.agentFileLoadOptions,
          );
          const reloaded = await reloadedFile.load();
          for (const subscriber of reloadSubscribers) {
            subscriber(reloaded);
          }
        } catch (err) {
          console.warn('Failed to reload agent:', (err as Error).message);
        }
      });
    }

    const onAgentFileReloaded = (
      subscribe: (reloaded: RunnableRoot | App) => void,
    ) => {
      reloadSubscribers.push(subscribe);
    };

    let session: Session;
    if (options.inputFile) {
      session =
        (await runFromInputFile({
          appName,
          userId,
          agent: rootAgent,
          app,
          artifactService,
          sessionService,
          memoryService,
          credentialService,
          fileContent: inputFileContent,
        })) ??
        (await sessionService.createSession({
          appName,
          userId,
        }));
    } else if (options.savedSessionFile) {
      const loadedSession = await loadFileData<Session>(
        options.savedSessionFile,
      );
      stripProtoKeys(loadedSession);
      const restoredState = isRecord(loadedSession?.state)
        ? filterRestoredRecord(loadedSession.state, isRestoredCallerStateKey)
        : undefined;
      session = await sessionService.createSession({
        appName,
        userId,
        ...(restoredState !== undefined ? {state: restoredState} : {}),
      });
      if (loadedSession) {
        const sanitizedEvents: Event[] = [];
        for (const event of loadedSession.events ?? []) {
          const sanitized = sanitizeRestoredEvent(event);
          sanitizedEvents.push(sanitized);
          await sessionService.appendEvent({
            session,
            event: markRestored(sanitized),
          });
          printEvent(sanitized, {announcePauses: false});
        }

        // Only the pauses the transcript never answered are still live, and
        // they are what the prompt below is waiting on.
        for (const request of getPendingUserInputRequests(sanitizedEvents)) {
          console.log(renderUserInputRequest(request));
        }
      }

      await runInteractively({
        rootAgent,
        app,
        artifactService,
        sessionService,
        memoryService,
        credentialService,
        session,
        onAgentFileReloaded: options.reloadAgents
          ? onAgentFileReloaded
          : undefined,
      });
    } else {
      session = await sessionService.createSession({
        appName,
        userId,
      });
      console.log(
        `Running ${app ? `app ${app.name}` : `agent ${rootAgent.name}`}, type exit to exit.`,
      );
      await runInteractively({
        rootAgent,
        app,
        artifactService,
        sessionService,
        memoryService,
        credentialService,
        session,
        onAgentFileReloaded: options.reloadAgents
          ? onAgentFileReloaded
          : undefined,
      });
    }

    if (options.saveSession) {
      const sessionId =
        options.sessionId ?? (await getUserInput('Session ID to save: '));
      validatePathSegment(sessionId, 'sessionId');
      // Sibling of the agent file, not inside it: joining onto the agent path
      // itself yields `<cwd>/agent.ts/<id>.session.json`, and saveToFile does
      // no mkdir, so the write failed with ENOTDIR.
      const sessionPath = path.join(
        path.dirname(options.agentPath),
        `${sessionId}.session.json`,
      );
      const sessionToStore = await sessionService.getSession({
        appName: session.appName,
        userId: session.userId,
        sessionId: session.id,
      });
      await saveToFile(
        getAbsolutePath(sessionPath),
        sessionToStore && publicSession(sessionToStore),
      );

      console.log('Session saved to', sessionPath);
    }
  } catch (e) {
    console.error(e);
    process.exitCode = 1;
  } finally {
    // A throw out of the run or the save step must still release these, or the
    // shared interface holds stdin open for an in-process caller.
    watcher?.close();
    closeUserInput();
  }
}
