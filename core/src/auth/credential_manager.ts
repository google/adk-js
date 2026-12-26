/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {cloneDeep, isEqual} from 'lodash-es';

import {Context} from '../agents/context.js';
import {formatError} from '../utils/error_utils.js';
import {logger} from '../utils/logger.js';

import {AuthCredential, AuthCredentialTypes} from './auth_credential.js';
import {AuthHandler} from './auth_handler.js';
import {AuthProviderRegistry} from './auth_provider_registry.js';
import {AuthScheme, AuthSchemeType, OAuthGrantType} from './auth_schemes.js';
import {AuthConfig} from './auth_tool.js';
import {BaseAuthProvider} from './base_auth_provider.js';
import {
  authResponseLockKey,
  runSerialized,
  sessionLockScope,
} from './credential_lock.js';
import {
  BaseCredentialExchanger,
  CredentialExchangeError,
  ExchangeResult,
} from './exchanger/base_credential_exchanger.js';
import {CredentialExchangerRegistry} from './exchanger/credential_exchanger_registry.js';
import {OAuth2CredentialExchanger} from './oauth2/oauth2_credential_exchanger.js';
import {OAuth2CredentialRefresher} from './oauth2/oauth2_credential_refresher.js';
import {
  OAuth2DiscoveryManager,
  validateDiscoveredEndpointUrl,
} from './oauth2/oauth2_discovery.js';
import {
  BaseCredentialRefresher,
  CredentialRefresherError,
} from './refresher/base_credential_refresher.js';
import {CredentialRefresherRegistry} from './refresher/credential_refresher_registry.js';

const STANDARD_AUTH_SCHEME_TYPES: ReadonlySet<string> = new Set(
  Object.values(AuthSchemeType),
);

const SERVICE_ACCOUNT_EXCHANGER_MODULE =
  '../tools/openapi_tool/auth/credential_exchangers/service_account_exchanger.js';

const DEFAULT_SERVICE_ACCOUNT_EXCHANGER_FACTORY_SYMBOL = Symbol.for(
  'google.adk.defaultServiceAccountExchangerFactory',
);

/**
 * Factory signature creating the Node-only default
 * `ServiceAccountCredentialExchanger` used by {@link CredentialManager}.
 */
export type DefaultServiceAccountExchangerFactory =
  () => BaseCredentialExchanger;

function isDefaultServiceAccountExchangerFactory(
  value: unknown,
): value is DefaultServiceAccountExchangerFactory {
  return typeof value === 'function';
}

/**
 * Registers the default `ServiceAccountCredentialExchanger` factory in a
 * process-global slot so bundled runtimes and subpath entry points share it
 * without a dynamic import. Passing `undefined` clears the slot.
 */
export function registerDefaultServiceAccountExchanger(
  factory: DefaultServiceAccountExchangerFactory | undefined,
): void {
  if (factory === undefined) {
    Reflect.deleteProperty(
      globalThis,
      DEFAULT_SERVICE_ACCOUNT_EXCHANGER_FACTORY_SYMBOL,
    );
    return;
  }
  Reflect.set(
    globalThis,
    DEFAULT_SERVICE_ACCOUNT_EXCHANGER_FACTORY_SYMBOL,
    factory,
  );
}

/**
 * Returns the registered default `ServiceAccountCredentialExchanger` factory,
 * if any.
 */
export function getRegisteredDefaultServiceAccountExchanger():
  DefaultServiceAccountExchangerFactory | undefined {
  const registered: unknown = Reflect.get(
    globalThis,
    DEFAULT_SERVICE_ACCOUNT_EXCHANGER_FACTORY_SYMBOL,
  );
  return isDefaultServiceAccountExchangerFactory(registered)
    ? registered
    : undefined;
}

async function loadDefaultServiceAccountExchanger(): Promise<BaseCredentialExchanger> {
  const registered = getRegisteredDefaultServiceAccountExchanger();
  if (registered) {
    return registered();
  }
  if (
    typeof process === 'undefined' ||
    typeof process?.versions?.node !== 'string'
  ) {
    throw new Error(
      'Default service account credential exchange requires Node.js; register a SERVICE_ACCOUNT credential exchanger.',
    );
  }
  try {
    const mod = (await import(SERVICE_ACCOUNT_EXCHANGER_MODULE)) as {
      ServiceAccountCredentialExchanger: new () => BaseCredentialExchanger;
    };
    return new mod.ServiceAccountCredentialExchanger();
  } catch (error: unknown) {
    throw new Error(
      `Failed to load default ServiceAccountCredentialExchanger: ${formatError(error)}`,
      {cause: error},
    );
  }
}

/**
 * Reports whether `credential` is a service-account credential or carries a
 * `serviceAccount` payload.
 */
export function isServiceAccountCredential(
  credential: AuthCredential | undefined,
): boolean {
  return (
    credential?.authType === AuthCredentialTypes.SERVICE_ACCOUNT ||
    credential?.serviceAccount !== undefined
  );
}

/**
 * Discards any untrusted service-account credential or credential carrying a
 * `serviceAccount` payload loaded from an external source (credential store or
 * auth response), logging a warning.
 */
export function discardUntrustedServiceAccountCredential(
  credential: AuthCredential | undefined,
  source: string,
  authSchemeType?: string,
): AuthCredential | undefined {
  if (isServiceAccountCredential(credential)) {
    logger.warn(
      `Discarding untrusted service account credential from ${source} for auth scheme ${authSchemeType}.`,
    );
    return undefined;
  }
  return credential;
}

/**
 * Returns a failure reason if an exchange/refresh result still exposes
 * service-account key material or an unexchanged/unconverted service-account
 * credential, or `undefined` when the credential is safe to use.
 */
export function getUnsafeServiceAccountResultReason(
  credential: AuthCredential | undefined,
  {
    wasProcessed,
    wasServiceAccountInput = false,
  }: {wasProcessed: boolean; wasServiceAccountInput?: boolean},
): string | undefined {
  const hasPrivateKey = Boolean(
    credential?.serviceAccount?.serviceAccountCredential?.privateKey,
  );
  const isServiceAccountResult = isServiceAccountCredential(credential);
  if (
    !(wasServiceAccountInput && !wasProcessed) &&
    !isServiceAccountResult &&
    !hasPrivateKey
  ) {
    return undefined;
  }
  if (!wasProcessed) {
    return 'credential was not exchanged';
  }
  if (hasPrivateKey) {
    return 'exchanger returned key material';
  }
  return 'exchanger returned an unconverted service account credential';
}

/**
 * Reports whether `credential` is a simple credential that requires no
 * exchange or refresh step.
 */
function isSimpleCredential(credential: AuthCredential): boolean {
  return (
    !isServiceAccountCredential(credential) &&
    (credential.authType === AuthCredentialTypes.API_KEY ||
      credential.authType === AuthCredentialTypes.HTTP)
  );
}

/**
 * Reports whether `credential` holds an authorization code or response URI
 * that has not been redeemed for an access token.
 */
function hasUnredeemedAuthCode(credential: AuthCredential): boolean {
  if (
    credential.authType !== AuthCredentialTypes.OAUTH2 &&
    credential.authType !== AuthCredentialTypes.OPEN_ID_CONNECT
  ) {
    return false;
  }
  const oauth2 = credential.oauth2;
  if (!oauth2 || oauth2.accessToken) {
    return false;
  }
  return Boolean(oauth2.authCode || oauth2.authResponseUri);
}

/**
 * Reports whether `authScheme` uses the OAuth2 client-credentials flow.
 */
function isClientCredentialsFlow(authScheme: AuthScheme): boolean {
  if (authScheme.type === AuthSchemeType.OAUTH2 && authScheme.flows) {
    return authScheme.flows.clientCredentials !== undefined;
  }

  if (
    authScheme.type === AuthSchemeType.OPEN_ID_CONNECT &&
    'grantTypesSupported' in authScheme &&
    Array.isArray(authScheme.grantTypesSupported)
  ) {
    return authScheme.grantTypesSupported.includes(
      OAuthGrantType.CLIENT_CREDENTIALS,
    );
  }

  return false;
}

/**
 * Reports whether an OAuth2 scheme is missing an authorization or token URL
 * needed by its configured flows.
 */
function hasMissingOAuthInfo(authScheme: AuthScheme): boolean {
  if (authScheme.type !== AuthSchemeType.OAUTH2 || !authScheme.flows) {
    return false;
  }
  const {flows} = authScheme;
  return Boolean(
    (flows.implicit && !flows.implicit.authorizationUrl?.trim()) ||
    (flows.password && !flows.password.tokenUrl?.trim()) ||
    (flows.clientCredentials && !flows.clientCredentials.tokenUrl?.trim()) ||
    (flows.authorizationCode &&
      !flows.authorizationCode.authorizationUrl?.trim()) ||
    (flows.authorizationCode && !flows.authorizationCode.tokenUrl?.trim()),
  );
}

/**
 * Discovers authorization server metadata for `authScheme.issuerUrl` and fills
 * in any missing OAuth2 flow endpoints.
 */
async function populateAuthScheme(
  authScheme: AuthScheme,
  discoveryManager: OAuth2DiscoveryManager,
): Promise<boolean> {
  if (
    authScheme.type !== AuthSchemeType.OAUTH2 ||
    !('issuerUrl' in authScheme) ||
    typeof authScheme.issuerUrl !== 'string' ||
    !authScheme.issuerUrl.trim()
  ) {
    logger.warn('No issuerUrl was provided for auto-discovery.');
    return false;
  }

  const metadata = await discoveryManager.discoverAuthServerMetadata(
    authScheme.issuerUrl.trim(),
  );
  if (!metadata) {
    logger.warn('Auto-discovery has failed to populate OAuth scheme info.');
    return false;
  }

  const {flows} = authScheme;
  if (!flows) {
    return true;
  }

  const needsAuthEndpoint = Boolean(
    (flows.implicit && !flows.implicit.authorizationUrl?.trim()) ||
    (flows.authorizationCode &&
      !flows.authorizationCode.authorizationUrl?.trim()),
  );
  const needsTokenEndpoint = Boolean(
    (flows.password && !flows.password.tokenUrl?.trim()) ||
    (flows.clientCredentials && !flows.clientCredentials.tokenUrl?.trim()) ||
    (flows.authorizationCode && !flows.authorizationCode.tokenUrl?.trim()),
  );

  let validatedAuthEndpoint: string | undefined;
  if (needsAuthEndpoint) {
    validatedAuthEndpoint = await validateDiscoveredEndpointUrl({
      fieldName: 'authorization_endpoint',
      value: metadata.authorization_endpoint,
    });
    if (!validatedAuthEndpoint) {
      return false;
    }
  }

  let validatedTokenEndpoint: string | undefined;
  if (needsTokenEndpoint) {
    validatedTokenEndpoint = await validateDiscoveredEndpointUrl({
      fieldName: 'token_endpoint',
      value: metadata.token_endpoint,
    });
    if (!validatedTokenEndpoint) {
      return false;
    }
  }

  if (
    flows.implicit &&
    !flows.implicit.authorizationUrl?.trim() &&
    validatedAuthEndpoint
  ) {
    flows.implicit.authorizationUrl = validatedAuthEndpoint;
  }
  if (
    flows.password &&
    !flows.password.tokenUrl?.trim() &&
    validatedTokenEndpoint
  ) {
    flows.password.tokenUrl = validatedTokenEndpoint;
  }
  if (
    flows.clientCredentials &&
    !flows.clientCredentials.tokenUrl?.trim() &&
    validatedTokenEndpoint
  ) {
    flows.clientCredentials.tokenUrl = validatedTokenEndpoint;
  }
  if (
    flows.authorizationCode &&
    !flows.authorizationCode.authorizationUrl?.trim() &&
    validatedAuthEndpoint
  ) {
    flows.authorizationCode.authorizationUrl = validatedAuthEndpoint;
  }
  if (
    flows.authorizationCode &&
    !flows.authorizationCode.tokenUrl?.trim() &&
    validatedTokenEndpoint
  ) {
    flows.authorizationCode.tokenUrl = validatedTokenEndpoint;
  }
  return true;
}

/**
 * Validates that `authConfig` carries the required raw credential fields for
 * OAuth2 and OpenID Connect schemes and populates missing OAuth2 endpoints via
 * discovery when an `issuerUrl` is provided.
 */
async function validateAuthConfig(
  authConfig: AuthConfig,
  discoveryManager: OAuth2DiscoveryManager,
): Promise<void> {
  const rawCredential = authConfig.rawAuthCredential;
  if (!rawCredential) {
    if (
      authConfig.authScheme.type === AuthSchemeType.OAUTH2 ||
      authConfig.authScheme.type === AuthSchemeType.OPEN_ID_CONNECT
    ) {
      throw new Error(
        `rawAuthCredential is required for authScheme type ${authConfig.authScheme.type}`,
      );
    }
    return;
  }

  if (
    (rawCredential.authType === AuthCredentialTypes.OAUTH2 ||
      rawCredential.authType === AuthCredentialTypes.OPEN_ID_CONNECT) &&
    !rawCredential.oauth2
  ) {
    throw new Error(
      `authConfig.rawAuthCredential.oauth2 is required for credential type ${rawCredential.authType}`,
    );
  }

  if (
    hasMissingOAuthInfo(authConfig.authScheme) &&
    !(await populateAuthScheme(authConfig.authScheme, discoveryManager))
  ) {
    throw new Error(
      'OAuth scheme info is missing, and auto-discovery has failed to fill them in.',
    );
  }
}

/**
 * Orchestrates loading, exchanging, refreshing, and saving tool authentication
 * credentials.
 */
export class CredentialManager {
  private static readonly authProviderRegistry = new AuthProviderRegistry();
  // Mirrors authProviderRegistry by string key so collision checks avoid
  // casting custom scheme strings to AuthScheme.
  private static readonly registeredAuthProviders = new Map<
    string,
    BaseAuthProvider
  >();

  private readonly authConfig: AuthConfig;
  private readonly pendingConsentCredentials = new WeakMap<
    Context,
    AuthCredential
  >();
  private readonly exchangerRegistry = new CredentialExchangerRegistry();
  private readonly refresherRegistry = new CredentialRefresherRegistry();
  private readonly discoveryManager = new OAuth2DiscoveryManager();
  private defaultServiceAccountExchangerPromise?: Promise<BaseCredentialExchanger>;

  /**
   * Registers a {@link BaseAuthProvider} for a custom (non-OpenAPI) auth scheme type.
   */
  static registerAuthProvider(
    authSchemeType: string,
    providerInstance: BaseAuthProvider,
  ): void {
    if (STANDARD_AUTH_SCHEME_TYPES.has(authSchemeType)) {
      throw new Error(
        `Cannot register an auth provider for standard OpenAPI auth scheme '${authSchemeType}'.`,
      );
    }

    const existingProvider =
      CredentialManager.registeredAuthProviders.get(authSchemeType);
    if (existingProvider !== undefined) {
      if (existingProvider !== providerInstance) {
        logger.warn(
          `An auth provider is already registered for scheme '${authSchemeType}'. Ignoring the new provider.`,
        );
      }
      return;
    }

    CredentialManager.registeredAuthProviders.set(
      authSchemeType,
      providerInstance,
    );
    CredentialManager.authProviderRegistry.register(
      authSchemeType,
      providerInstance,
    );
  }

  /**
   * @param authConfig The {@link AuthConfig} containing the authentication
   *     scheme and credentials.
   */
  constructor(authConfig: AuthConfig) {
    this.authConfig = authConfig;

    const oauth2Exchanger = new OAuth2CredentialExchanger();
    this.exchangerRegistry.register(
      AuthCredentialTypes.OAUTH2,
      oauth2Exchanger,
    );
    this.exchangerRegistry.register(
      AuthCredentialTypes.OPEN_ID_CONNECT,
      oauth2Exchanger,
    );

    const oauth2Refresher = new OAuth2CredentialRefresher();
    this.refresherRegistry.register(
      AuthCredentialTypes.OAUTH2,
      oauth2Refresher,
    );
    this.refresherRegistry.register(
      AuthCredentialTypes.OPEN_ID_CONNECT,
      oauth2Refresher,
    );
  }

  /**
   * Registers a {@link BaseCredentialExchanger} for a credential type.
   */
  registerCredentialExchanger(
    credentialType: AuthCredentialTypes,
    exchangerInstance: BaseCredentialExchanger,
  ): void {
    this.exchangerRegistry.register(credentialType, exchangerInstance);
  }

  /**
   * Registers a {@link BaseCredentialRefresher} for a credential type.
   */
  registerCredentialRefresher(
    credentialType: AuthCredentialTypes,
    refresherInstance: BaseCredentialRefresher,
  ): void {
    this.refresherRegistry.register(credentialType, refresherInstance);
  }

  /**
   * Requests an authentication credential from the user via `toolContext`.
   */
  async requestCredential(toolContext: Context): Promise<void> {
    const pendingConsentCredential =
      this.pendingConsentCredentials.get(toolContext);
    if (pendingConsentCredential !== undefined) {
      this.pendingConsentCredentials.delete(toolContext);
      toolContext.requestCredential({
        ...this.authConfig,
        exchangedAuthCredential: pendingConsentCredential,
      });
      return;
    }
    toolContext.requestCredential(this.authConfig);
  }

  /**
   * Loads, exchanges, refreshes, and persists the authentication credential
   * for the configured {@link AuthConfig}.
   *
   * Custom (non-OpenAPI) auth schemes without a simple raw credential (such as
   * `gcpAuthProviderScheme`) require a {@link BaseAuthProvider} registered via
   * `CredentialManager.registerAuthProvider()`; otherwise this method throws.
   *
   * Calls for the same app, user, and `credentialKey` run one at a time, so a
   * later call can reuse the credential an earlier one saved to the
   * credential service. Calls for other keys or users do not wait.
   */
  async getAuthCredential(
    toolContext: Context,
  ): Promise<AuthCredential | undefined> {
    this.pendingConsentCredentials.delete(toolContext);

    if (!STANDARD_AUTH_SCHEME_TYPES.has(this.authConfig.authScheme.type)) {
      const provider = CredentialManager.authProviderRegistry.getProvider(
        this.authConfig.authScheme,
      );
      if (provider) {
        const providedCredential = await provider.getAuthCredential(
          this.authConfig,
          toolContext,
        );
        if (!providedCredential) {
          throw new Error('AuthProvider did not return a credential.');
        }
        if (
          providedCredential.oauth2 &&
          !providedCredential.oauth2.accessToken &&
          providedCredential.oauth2.authUri
        ) {
          this.pendingConsentCredentials.set(toolContext, providedCredential);
          return undefined;
        }
        return providedCredential;
      }

      const rawAuthCredential = this.authConfig.rawAuthCredential;
      if (!(rawAuthCredential && isSimpleCredential(rawAuthCredential))) {
        throw new Error(
          `No auth provider registered for custom auth scheme '${this.authConfig.authScheme.type}'. Register it using CredentialManager.registerAuthProvider().`,
        );
      }
    }

    const session = toolContext.invocationContext.session;
    const lockKey = JSON.stringify([
      session.appName,
      session.userId,
      this.authConfig.credentialKey,
    ]);
    return runSerialized(lockKey, () =>
      this.loadAndPrepareCredential(toolContext),
    );
  }

  private async loadAndPrepareCredential(
    toolContext: Context,
  ): Promise<AuthCredential | undefined> {
    await validateAuthConfig(this.authConfig, this.discoveryManager);

    const rawAuthCredential = this.authConfig.rawAuthCredential;
    if (rawAuthCredential && isSimpleCredential(rawAuthCredential)) {
      return cloneDeep(rawAuthCredential);
    }

    const isServiceAccount = isServiceAccountCredential(rawAuthCredential);

    let credential: AuthCredential | undefined;
    if (!isServiceAccount) {
      credential = discardUntrustedServiceAccountCredential(
        await this.loadExistingCredential(toolContext),
        'credential service',
        this.authConfig.authScheme.type,
      );
      if (credential && hasUnredeemedAuthCode(credential)) {
        credential = undefined;
      }
    }

    let wasFromAuthResponse = false;
    if (!credential) {
      const authResponse = discardUntrustedServiceAccountCredential(
        toolContext.getAuthResponse(this.authConfig),
        'auth response',
        this.authConfig.authScheme.type,
      );
      if (authResponse) {
        credential = authResponse;
        wasFromAuthResponse = true;
      }
    }

    if (!credential) {
      if (
        rawAuthCredential &&
        isClientCredentialsFlow(this.authConfig.authScheme)
      ) {
        credential = cloneDeep(rawAuthCredential);
      } else {
        return undefined;
      }
    }

    const wasServiceAccountInput = isServiceAccountCredential(credential);
    const exchangeResult = wasFromAuthResponse
      ? await this.redeemAuthResponse(toolContext, credential)
      : await this.exchangeCredential(credential);
    credential = exchangeResult.credential;
    const wasExchanged = exchangeResult.wasExchanged;

    let wasRefreshed = false;
    if (!wasExchanged) {
      const refreshResult = await this.refreshCredential(credential);
      credential = refreshResult.credential;
      wasRefreshed = refreshResult.wasRefreshed;
    }

    const unsafeServiceAccountReason = getUnsafeServiceAccountResultReason(
      credential,
      {
        wasProcessed: wasExchanged || wasRefreshed,
        wasServiceAccountInput,
      },
    );
    if (unsafeServiceAccountReason) {
      logger.warn(
        `Discarding service account credential for auth scheme ${this.authConfig.authScheme.type}: ${unsafeServiceAccountReason}.`,
      );
      return undefined;
    }

    if (hasUnredeemedAuthCode(credential)) {
      logger.warn(
        `Discarding credential for auth scheme ${this.authConfig.authScheme.type}: authorization code was not exchanged for an access token.`,
      );
      return undefined;
    }

    if (
      (wasFromAuthResponse || wasExchanged || wasRefreshed) &&
      !isServiceAccount
    ) {
      await this.saveCredential(toolContext, credential);
    }

    return credential;
  }

  private async loadExistingCredential(
    toolContext: Context,
  ): Promise<AuthCredential | undefined> {
    const credentialService = toolContext.invocationContext.credentialService;
    if (credentialService) {
      const credential = await credentialService.loadCredential(
        this.authConfig,
        toolContext,
      );
      if (credential) {
        return credential;
      }
    }

    // `authConfig.exchangedAuthCredential` is not read here: one `AuthConfig`
    // is shared by every user of a tool, so a cached value would leak one
    // user's token to another.
    return undefined;
  }

  private getDefaultServiceAccountExchanger(): Promise<BaseCredentialExchanger> {
    this.defaultServiceAccountExchangerPromise ??=
      loadDefaultServiceAccountExchanger().catch((error: unknown) => {
        this.defaultServiceAccountExchangerPromise = undefined;
        throw error;
      });
    return this.defaultServiceAccountExchangerPromise;
  }

  /**
   * Exchanges the stored auth response and writes the tokens back over it, so
   * a later call in the same turn does not spend its authorization code again
   * when there is no credential service to load the result from.
   */
  private redeemAuthResponse(
    toolContext: Context,
    authResponse: AuthCredential,
  ): Promise<ExchangeResult> {
    if (!hasUnredeemedAuthCode(authResponse)) {
      return this.exchangeCredential(authResponse);
    }
    const lockKey = authResponseLockKey(
      this.authConfig.credentialKey,
      sessionLockScope(toolContext.invocationContext.session),
    );
    return runSerialized(lockKey, async () => {
      // Another caller may have redeemed the code while this one was waiting.
      const latest =
        toolContext.getAuthResponse(this.authConfig) ?? authResponse;
      const result = await this.exchangeCredential(latest);
      const {oauth2, http} = result.credential;
      if (result.wasExchanged && (oauth2?.accessToken || http)) {
        await new AuthHandler({
          ...this.authConfig,
          exchangedAuthCredential: result.credential,
        }).parseAndStoreAuthResponse(toolContext.state);
      }
      return result;
    });
  }

  private async exchangeCredential(
    credential: AuthCredential,
  ): Promise<ExchangeResult> {
    let exchanger = this.exchangerRegistry.getExchanger(credential.authType);
    if (
      !exchanger &&
      credential.authType === AuthCredentialTypes.SERVICE_ACCOUNT
    ) {
      exchanger = await this.getDefaultServiceAccountExchanger();
    }
    if (!exchanger) {
      return {credential, wasExchanged: false};
    }

    try {
      return await exchanger.exchange({
        authCredential: credential,
        authScheme: this.authConfig.authScheme,
      });
    } catch (error: unknown) {
      // `OAuth2CredentialExchanger` throws `CredentialExchangeError` when it
      // cannot exchange the credential, so treat that as "not exchanged".
      // Service-account exchange errors and all other errors propagate to the
      // caller.
      if (
        isServiceAccountCredential(credential) ||
        !(error instanceof CredentialExchangeError)
      ) {
        throw error;
      }
      logger.error(`Failed to exchange credential: ${formatError(error)}`);
      return {credential, wasExchanged: false};
    }
  }

  private async refreshCredential(
    credential: AuthCredential,
  ): Promise<{credential: AuthCredential; wasRefreshed: boolean}> {
    const refresher = this.refresherRegistry.getRefresher(credential.authType);
    if (!refresher) {
      return {credential, wasRefreshed: false};
    }

    if (
      await refresher.isRefreshNeeded(credential, this.authConfig.authScheme)
    ) {
      const rawAuthCredential = this.authConfig.rawAuthCredential;
      if (
        rawAuthCredential &&
        isClientCredentialsFlow(this.authConfig.authScheme) &&
        credential.oauth2 &&
        !credential.oauth2.refreshToken
      ) {
        const exchangeResult = await this.exchangeCredential(
          cloneDeep(rawAuthCredential),
        );
        if (exchangeResult.wasExchanged) {
          return {
            credential: exchangeResult.credential,
            wasRefreshed: true,
          };
        }
        return {credential, wasRefreshed: false};
      }

      const before = cloneDeep(credential);
      try {
        const refreshedCredential = await refresher.refresh(
          cloneDeep(credential),
          this.authConfig.authScheme,
        );
        const wasRefreshed = !isEqual(refreshedCredential, before);
        return {credential: refreshedCredential, wasRefreshed};
      } catch (error: unknown) {
        if (!(error instanceof CredentialRefresherError)) {
          throw error;
        }
        logger.error(`Failed to refresh credential: ${formatError(error)}`);
        return {credential: before, wasRefreshed: false};
      }
    }

    return {credential, wasRefreshed: false};
  }

  private async saveCredential(
    toolContext: Context,
    credential: AuthCredential,
  ): Promise<void> {
    const credentialService = toolContext.invocationContext.credentialService;
    if (credentialService) {
      await credentialService.saveCredential(
        {
          ...this.authConfig,
          exchangedAuthCredential: credential,
        },
        toolContext,
      );
    }
  }
}
