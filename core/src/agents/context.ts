/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {Part} from '@google/genai';

import type {ArtifactVersion} from '../artifacts/base_artifact_service.js';
import {AuthCredential} from '../auth/auth_credential.js';
import {AuthHandler} from '../auth/auth_handler.js';
import {AuthConfig} from '../auth/auth_tool.js';
import {sessionLockScope} from '../auth/credential_lock.js';
import type {BaseCredentialService} from '../auth/credential_service/base_credential_service.js';
import {createEventActions, EventActions} from '../events/event_actions.js';
import {SearchMemoryResponse} from '../memory/base_memory_service.js';
import {State} from '../sessions/state.js';
import {ResumeInputs} from '../tools/resume_inputs.js';
import {ToolConfirmation} from '../tools/tool_confirmation.js';

import {InvocationContext} from './invocation_context.js';
import {ReadonlyContext} from './readonly_context.js';

/**
 * Defines `key` as an own enumerable data property on `record`, avoiding
 * `Object.prototype` mutation when `key` is `'__proto__'`.
 */
function defineOwnProperty<T>(
  record: Record<string, T>,
  key: string,
  value: T,
): void {
  Object.defineProperty(record, key, {
    value,
    writable: true,
    enumerable: true,
    configurable: true,
  });
}

/**
 * Normalizes a resume-inputs record onto a null-prototype object while
 * preserving reference identity when it already has a null prototype.
 */
function toNullProtoRecord(record: ResumeInputs | undefined): ResumeInputs {
  if (!record) {
    return Object.create(null);
  }
  if (Object.getPrototypeOf(record) === null) {
    return record;
  }
  return Object.assign(Object.create(null), record);
}

/**
 * The context of various callbacks within an agent run.
 *
 * This class provides the context for callbacks and tool invocations, including
 * access to the invocation context, function call ID, event actions, and
 * authentication response. It also provides methods for saving, loading, and
 * requesting credentials, retrieving authentication responses, loading, saving,
 * and listing artifacts, and searching memory.
 */
export class Context extends ReadonlyContext {
  private readonly _state: State;

  readonly eventActions: EventActions;
  readonly functionCallId?: string;
  toolConfirmation?: ToolConfirmation;
  readonly resumeInputs: ResumeInputs;
  readonly abortSignal?: AbortSignal;

  /**
   * @param options The configuration options for the Context.
   * @param options.invocationContext The invocation context.
   * @param options.eventActions The event actions of the current call.
   * @param options.functionCallId The function call id of the current tool call.
   *     This id was returned in the function call event from LLM to identify a
   *     function call. If LLM didn't return this id, ADK will assign one to it.
   *     This id is used to map function call response to the original function
   *     call.
   * @param options.toolConfirmation The tool confirmation of the current tool
   *     call.
   * @param options.resumeInputs The inputs the current tool call is being
   *     resumed with, if it paused to ask for them, keyed by interrupt id.
   *     Defaults to empty rather than absent, matching adk-python's
   *     `Context.resume_inputs`. Carries no approval; see
   *     {@link ResumeInputs}.
   */
  constructor(options: {
    invocationContext: InvocationContext;
    eventActions?: EventActions;
    functionCallId?: string;
    toolConfirmation?: ToolConfirmation;
    resumeInputs?: ResumeInputs;
  }) {
    super(options.invocationContext);
    this.eventActions = options.eventActions || createEventActions();
    this._state = new State(
      options.invocationContext.session.state,
      this.eventActions.stateDelta,
    );
    this.functionCallId = options.functionCallId;
    this.toolConfirmation = options.toolConfirmation;
    this.resumeInputs = toNullProtoRecord(options.resumeInputs);
    this.abortSignal = options.invocationContext.abortSignal;
  }

  /**
   * The delta-aware state of the current session.
   */
  override get state() {
    return this._state;
  }

  get actions(): EventActions {
    return this.eventActions;
  }

  /**
   * Loads an artifact attached to the current session.
   *
   * @param filename The filename of the artifact.
   * @param version The version of the artifact. If not provided, the latest
   *     version will be used.
   * @return A promise that resolves to the loaded artifact.
   */
  loadArtifact(filename: string, version?: number): Promise<Part | undefined> {
    if (!this.invocationContext.artifactService) {
      throw new Error('Artifact service is not initialized.');
    }

    return this.invocationContext.artifactService.loadArtifact({
      filename,
      version,
    });
  }

  /**
   * Saves an artifact attached to the current session.
   *
   * @param filename The filename of the artifact.
   * @param artifact The artifact to save.
   * @param customMetadata Optional custom metadata to associate with the
   *     artifact.
   * @return A promise that resolves to the version of the saved artifact.
   */
  async saveArtifact(
    filename: string,
    artifact: Part,
    customMetadata?: Record<string, unknown>,
  ): Promise<number> {
    if (!this.invocationContext.artifactService) {
      throw new Error('Artifact service is not initialized.');
    }

    const version = await this.invocationContext.artifactService.saveArtifact({
      filename,
      artifact,
      customMetadata,
    });
    defineOwnProperty(this.eventActions.artifactDelta, filename, version);

    return version;
  }

  /**
   * Gets artifact version metadata for an artifact attached to the current
   * session.
   *
   * @param filename The filename of the artifact.
   * @param version The version of the artifact. If not provided, the latest
   *     version is returned.
   * @return A promise that resolves to the artifact version metadata, or
   *     `undefined` if not found.
   */
  async getArtifactVersion(
    filename: string,
    version?: number,
  ): Promise<ArtifactVersion | undefined> {
    if (!this.invocationContext.artifactService) {
      throw new Error('Artifact service is not initialized.');
    }

    return this.invocationContext.artifactService.getArtifactVersion({
      filename,
      version,
    });
  }

  private requireCredentialService(): BaseCredentialService {
    const credentialService = this.invocationContext.credentialService;
    if (!credentialService) {
      throw new Error('Credential service is not initialized.');
    }

    return credentialService;
  }

  /**
   * Saves a credential to the credential service.
   *
   * @param authConfig The authentication configuration containing the
   *     credential.
   * @return A promise that resolves when the credential has been saved.
   */
  async saveCredential(authConfig: AuthConfig): Promise<void> {
    return this.requireCredentialService().saveCredential(authConfig, this);
  }

  /**
   * Loads a credential from the credential service.
   *
   * @param authConfig The authentication configuration for the credential.
   * @return A promise that resolves to the loaded credential, or `undefined` if
   *     not found.
   */
  async loadCredential(
    authConfig: AuthConfig,
  ): Promise<AuthCredential | undefined> {
    return this.requireCredentialService().loadCredential(authConfig, this);
  }

  requestCredential(authConfig: AuthConfig) {
    if (!this.functionCallId) {
      throw new Error('functionCallId is not set.');
    }

    const authHandler = new AuthHandler(authConfig);
    defineOwnProperty(
      this.eventActions.requestedAuthConfigs,
      this.functionCallId,
      authHandler.generateAuthRequest(),
    );
  }

  /**
   * Gets the auth credential for the given auth config.
   *
   * An OAuth2 credential may still hold an unredeemed authorization code. Use
   * {@link getAuthResponseAsync} to get one that holds an access token.
   *
   * @param authConfig The auth config to get the auth credential for.
   * @return The auth credential for the given auth config.
   */
  getAuthResponse(authConfig: AuthConfig): AuthCredential | undefined {
    const authHandler = new AuthHandler(authConfig);

    return authHandler.getAuthResponse(this.state);
  }

  /**
   * Gets the auth credential for the given auth config, exchanging a pending
   * authorization code for tokens.
   *
   * @param authConfig The auth config to get the auth credential for.
   * @return The auth credential, or `undefined` if the user has not answered
   *     the auth request or the exchange failed.
   */
  async getAuthResponseAsync(
    authConfig: AuthConfig,
  ): Promise<AuthCredential | undefined> {
    return new AuthHandler(authConfig).getAuthResponseAsync(
      this.state,
      sessionLockScope(this.invocationContext.session),
    );
  }

  /**
   * Lists the filenames of the artifacts attached to the current session.
   *
   * @return A promise that resolves to a list of artifact filenames.
   */
  async listArtifacts(): Promise<string[]> {
    if (!this.invocationContext.artifactService) {
      throw new Error('Artifact service is not initialized.');
    }

    return this.invocationContext.artifactService.listArtifactKeys();
  }

  /**
   * Searches the memory of the current user.
   *
   * @param query The query to search memory for.
   * @return A promise that resolves to SearchMemoryResponse containing the
   *     matching memories.
   */
  searchMemory(query: string): Promise<SearchMemoryResponse> {
    if (!this.invocationContext.memoryService) {
      throw new Error('Memory service is not initialized.');
    }

    return this.invocationContext.memoryService.searchMemory({
      appName: this.invocationContext.session.appName,
      userId: this.invocationContext.session.userId,
      query,
    });
  }

  /**
   * Requests confirmation for the current tool call.
   */
  requestConfirmation({
    hint,
    payload,
  }: {hint?: string; payload?: unknown} = {}) {
    if (!this.functionCallId) {
      throw new Error('functionCallId is not set.');
    }
    defineOwnProperty(
      this.eventActions.requestedToolConfirmations,
      this.functionCallId,
      new ToolConfirmation({
        hint: hint,
        confirmed: false,
        payload: payload,
      }),
    );
  }
}
