# Auth

The auth units describe a credential, discover OAuth2 server metadata, ask the user for a credential when a tool needs one, and turn what the user or the configuration supplies into the credential a request carries. This guide covers the credential and config shapes, `ExtendedOAuth2`, `OAuth2DiscoveryManager`, `CredentialManager`, `InMemoryCredentialService`, `SessionStateCredentialService`, `AuthHandler`, the scheme helpers, and the credential exchangers and refreshers.

## Introduction

A tool that calls a protected API needs two things: a description of how the API authenticates, and a credential that satisfies it. adk-js models the first as an `AuthScheme`, which is an OpenAPI security scheme object, an `OpenIdConnectWithConfig`, or an `ExtendedOAuth2` carrying an optional `issuerUrl`. It models the second as an `AuthCredential`. An `AuthConfig` pairs the two under a `credentialKey`, and it is the object that travels to the client when the agent has to ask the user for a credential.

Some credentials work as configured, such as an API key. Others have to be discovered, exchanged, or refreshed first. An `ExtendedOAuth2` scheme with `issuerUrl` lets `CredentialManager` discover missing authorization and token endpoints via `OAuth2DiscoveryManager`. An OAuth2 client ID and secret become an authorization URI the user visits, the user's sign-in becomes an access token, an expired token is refreshed with its refresh token, and the access token becomes an HTTP bearer credential. A service account key becomes an access token in the same way. The units below each own one step of that chain:

| Unit                                                                                 | Step                                                                                                        |
| :----------------------------------------------------------------------------------- | :---------------------------------------------------------------------------------------------------------- |
| `AuthCredential`, `AuthConfig`, `ExtendedOAuth2`                                     | The shapes every other unit reads and writes, including `ExtendedOAuth2.issuerUrl` for discovery.           |
| `AuthSchemeType`, `OAuthGrantType`                                                   | Runtime values for the OpenAPI scheme types and the OAuth2 grant types.                                     |
| `OAuth2DiscoveryManager`, `AuthorizationServerMetadata`, `ProtectedResourceMetadata` | Discovers RFC 8414 authorization server metadata and RFC 9728 protected resource metadata over HTTPS.       |
| `CredentialManager`                                                                  | Validates configs (running endpoint auto-discovery), loads, exchanges, refreshes, and persists credentials. |
| `BaseCredentialService`, `InMemoryCredentialService`                                 | Stores and loads exchanged credentials scoped by application, user, and `credentialKey`.                    |
| `SessionStateCredentialService`                                                      | Stores and loads exchanged credentials in internal session state (`__adk_internal_cred_<credentialKey>`).   |
| `CredentialExchangerRegistry`, `OAuth2CredentialExchanger`                           | Maps credential types to `BaseCredentialExchanger` instances and exchanges OAuth2 responses.                |
| `CredentialRefresherRegistry`, `OAuth2CredentialRefresher`                           | Maps credential types to `BaseCredentialRefresher` instances and refreshes expired tokens.                  |
| `AuthHandler`                                                                        | Builds the auth request for the client and stores the client's response.                                    |
| `AuthPreprocessor`                                                                   | Hands a credential response from the client to `AuthHandler` and resumes the tool.                          |
| `AutoAuthCredentialExchanger`                                                        | Picks the exchanger for a credential type. OpenAPI tools use it by default.                                 |
| `OAuth2BearerExchanger`                                                              | Turns an OAuth2 or OpenID Connect access token into an HTTP bearer credential.                              |
| `ServiceAccountCredentialExchanger`                                                  | Turns a Google service account key, or application default credentials, into a bearer token.                |

## Get started

The example below builds the auth request for an OAuth2 authorization-code API, then shows what the default exchanger does before and after the user signs in. It runs offline: no step here calls the network.

```ts
import {
  AuthConfig,
  AuthCredentialTypes,
  AuthHandler,
  AutoAuthCredentialExchanger,
} from '@google/adk';

const authConfig: AuthConfig = {
  credentialKey: 'items_api',
  authScheme: {
    type: 'oauth2',
    flows: {
      authorizationCode: {
        authorizationUrl: 'https://auth.example.com/authorize',
        tokenUrl: 'https://auth.example.com/token',
        scopes: {'items:read': 'Read items'},
      },
    },
  },
  rawAuthCredential: {
    authType: AuthCredentialTypes.OAUTH2,
    oauth2: {clientId: 'your-client-id', clientSecret: 'your-client-secret'},
  },
};

// The auth request the client shows the user.
const request = new AuthHandler(authConfig).generateAuthRequest();
const authUri = request.exchangedAuthCredential?.oauth2?.authUri;

const exchanger = new AutoAuthCredentialExchanger();

// Before sign-in there is no token, so the exchanger returns the credential unexchanged.
const before = await exchanger.exchange({
  authScheme: authConfig.authScheme,
  authCredential: authConfig.rawAuthCredential,
});
// before: {credential: authConfig.rawAuthCredential, wasExchanged: false}

// After sign-in the access token becomes an HTTP bearer credential.
const after = await exchanger.exchange({
  authScheme: authConfig.authScheme,
  authCredential: {
    authType: AuthCredentialTypes.OAUTH2,
    oauth2: {accessToken: 'token-from-sign-in'},
  },
});
// after.credential: {authType: 'http', http: {scheme: 'bearer', credentials: {token: 'token-from-sign-in'}}}
```

## How it works

An OpenAPI tool resolves its credential through `ToolAuthHandler`, which calls `AutoAuthCredentialExchanger` unless you give it another exchanger. When the exchanger returns a usable credential, the tool sends the request with that credential. When the exchanger throws, or returns an unexchanged `OAUTH2` or `OPEN_ID_CONNECT` credential that holds no token, `ToolAuthHandler` returns a `pending` state and asks the client for a credential. The request it sends is the `AuthConfig` that `AuthHandler.generateAuthRequest` builds.

### Building the auth request

`generateAuthRequest` returns a new `AuthConfig` every time. For a scheme that is not `oauth2` or `openIdConnect`, and for a config whose `exchangedAuthCredential` already has an `authUri`, it returns a deep copy of the config. For a raw credential that already has an `authUri`, it returns a config whose `exchangedAuthCredential` is a deep copy of the raw credential. Otherwise it requires `clientId` and `clientSecret` on the raw credential, and fills `exchangedAuthCredential` with the result of `generateAuthUri`.

Both credentials on the result are redacted, because the request is sent to the client in an `adk_request_credential` function call and kept in session history. An `oauth2.clientSecret`, an `apiKey`, an `http.credentials.password` or `token`, any `http.additionalHeaders`, and a service account `privateKey` all belong to the agent rather than to the end user, so none of them are sent. The client still gets the scheme, the `clientId` and the generated `authUri`, which is all it needs to run the sign-in. Your tool's own config keeps the secrets, and they are re-attached when the credential is prepared.

The copy matters because the client fills in the request. When the user finishes signing in, the client sets `exchangedAuthCredential.oauth2.authResponseUri` on the request it received. That write does not reach the tool's own config, so a second request for the same tool starts from the credential you configured.

`generateAuthUri` reads the authorization endpoint from the scheme. For an `OpenIdConnectWithConfig` it uses `authorizationEndpoint` and `scopes`. For an `oauth2` scheme it uses the first flow among `implicit`, `authorizationCode`, `clientCredentials` and `password`, with that flow's `authorizationUrl`, or its `tokenUrl` when there is no `authorizationUrl`, and the keys of its `scopes`. The URI always carries `client_id`, `response_type=code`, a random `state`, `access_type=offline`, and `prompt` (which defaults to `'consent'` when `oauth2.prompt` is unset or empty). It carries `redirect_uri` only when the credential sets `redirectUri`, and `scope` only when the scheme lists at least one scope. An empty `redirect_uri` would override the redirect you registered with the provider, which some providers reject, so leaving it out lets the provider use its registered value.

### Storing the response

`AuthPreprocessor` runs before each model call of an `LlmAgent`. When the latest event holds a response to an `adk_request_credential` function call that the agent raised, it binds the response to the original request, calls `AuthHandler.parseAndStoreAuthResponse`, and runs the tool call that was waiting for the credential again. `parseAndStoreAuthResponse` stores the credential in session state under `temp:__adk_internal_auth_` plus the `credentialKey`, never including an `oauth2.clientSecret`, since the client can read session state.

For `oauth2` and `openIdConnect` it restores the configured OAuth2 client onto the response and calls `AuthHandler.exchangeAuthToken` to exchange the authorization response for tokens, but only when a client secret is actually available. On the `LlmAgent` path it is not: the config comes back off the redacted request event, so the authorization response is stored unexchanged and the exchange is completed later by whoever holds the configured credential. A token request with no secret would only earn an `invalid_client`. On the workflow path, and when you call `parseAndStoreAuthResponse` yourself with the config your tool holds, the secret is at hand and the exchange happens there.

`getAuthResponse` reads the stored credential back with the configured OAuth2 client restored onto it, so a caller that runs its own exchanger can reach the token endpoint. It is synchronous, so it cannot complete a deferred exchange itself and may hand you a credential that still holds an unredeemed `authCode` or `authResponseUri`. `getAuthResponseAsync` is the variant that completes it: it exchanges the code with the configured client, writes the result back without the secret so the code is spent once, and returns a credential holding the access token. Prefer it wherever you can await, which includes a `FunctionTool` whose `execute` is `async`:

```ts
const credential = await toolContext.getAuthResponseAsync(authConfig);
if (!credential?.oauth2?.accessToken) {
  // The user has not signed in yet, or the exchange failed. A failed exchange
  // is reported as a credential with no token rather than as an exception, so
  // asking again is the way to recover.
  toolContext.requestCredential(authConfig);
  return {status: 'auth_required'};
}
```

`AuthHandler.hasAuthResponse` answers whether a response is stored without reading or exchanging it, which is what the workflow auth gate uses so that asking whether the user has signed in does not itself spend the authorization code.

### Managing credentials with `CredentialManager`

`CredentialManager` coordinates loading, exchanging, refreshing, and persisting a credential for one `AuthConfig`:

1. It validates that an `oauth2` or `openIdConnect` scheme has a `rawAuthCredential` with an `oauth2` block. If an `oauth2` scheme has any configured flow missing its `authorizationUrl` (`implicit`, `authorizationCode`) or `tokenUrl` (`password`, `clientCredentials`, `authorizationCode`), it calls `OAuth2DiscoveryManager.discoverAuthServerMetadata(issuerUrl)` on an `ExtendedOAuth2` scheme, validates each required discovered endpoint with `assertSafeOutboundUrl(..., {requireHttps: true, allowUnresolvedInBrowser: true})`, and populates only the empty URLs in-place (preserving any URLs already set). It throws `'OAuth scheme info is missing, and auto-discovery has failed to fill them in.'` without mutating `flows` if `issuerUrl` is missing, discovery returns `undefined`, or a required endpoint is empty or unsafe.
2. For simple credentials (`API_KEY` and `HTTP`), `getAuthCredential(context)` returns a deep copy of `rawAuthCredential` immediately.
3. For other types, it loads an existing credential from `context.invocationContext.credentialService` (skipped when `rawAuthCredential` is `SERVICE_ACCOUNT`), falling back to `context.getAuthResponse(authConfig)`.
4. When no stored or auth-response credential exists, it uses a deep copy of `rawAuthCredential` for OAuth2/OIDC client-credentials flows, or returns `undefined` so the caller can call `requestCredential(context)`.
5. It runs the `BaseCredentialExchanger` registered for `credential.authType` (defaulting `OAUTH2` and `OPEN_ID_CONNECT` to `OAuth2CredentialExchanger`). When the credential was not exchanged in that step, it checks the registered `BaseCredentialRefresher` (defaulting `OAUTH2` and `OPEN_ID_CONNECT` to `OAuth2CredentialRefresher`) and refreshes expired tokens.
6. When the credential came from an auth response, was exchanged, or was refreshed (and is not a `SERVICE_ACCOUNT` raw credential), it saves the updated credential to `credentialService` without mutating the shared `AuthConfig`.

`CredentialManager` never returns `authConfig.exchangedAuthCredential` as a cached credential, because one `AuthConfig` is shared by every user of a tool. Parallel `getAuthCredential` calls for the same app, user, and `credentialKey` run one at a time, so a later call reuses the credential an earlier call saved instead of exchanging or refreshing the token again. Calls for other keys or users do not wait.

### Discovering OAuth2 metadata with `OAuth2DiscoveryManager`

`OAuth2DiscoveryManager` discovers OAuth2 authorization server and protected resource metadata over HTTPS:

- `discoverAuthServerMetadata(issuerUrl)` returns `Promise<AuthorizationServerMetadata | undefined>`. When `issuerUrl` has a non-root path, it probes `/.well-known/oauth-authorization-server<path>`, `/.well-known/openid-configuration<path>`, and `<path>/.well-known/openid-configuration` in order; for a root URL, it probes `/.well-known/oauth-authorization-server` and `/.well-known/openid-configuration`. It rejects responses whose `issuer` does not match `issuerUrl` (ignoring trailing slashes) to guard against mix-up attacks.
- `discoverResourceMetadata(resourceUrl)` returns `Promise<ProtectedResourceMetadata | undefined>` by probing `/.well-known/oauth-protected-resource<path>` (or `/.well-known/oauth-protected-resource` for root URLs) and verifying that `metadata.resource` matches `resourceUrl` (ignoring trailing slashes).

Both discovery methods validate the target URL — and `discoverAuthServerMetadata` validates every non-empty `authorization_endpoint`, `token_endpoint`, and `registration_endpoint` returned in the metadata — with `assertSafeOutboundUrl(..., {requireHttps: true, allowUnresolvedInBrowser: true})` (blocking non-HTTPS URLs, embedded credentials, localhost, cloud metadata endpoints, `.local`/`.internal` hostnames, and non-global IPs; `assertSafeOutboundUrl` fails closed on unresolved hostnames by default unless non-Node browser callers opt in with `allowUnresolvedInBrowser: true`), set `redirect: 'error'`, and bound each `fetch` request with a 5-second timeout (`AbortSignal.timeout(5_000)`).

```ts
import {
  AuthConfig,
  AuthCredentialTypes,
  AuthorizationServerMetadata,
  ExtendedOAuth2,
  OAuth2DiscoveryManager,
  ProtectedResourceMetadata,
} from '@google/adk';

const discoveryManager = new OAuth2DiscoveryManager();
const resourceMetadata: ProtectedResourceMetadata | undefined =
  await discoveryManager.discoverResourceMetadata('https://api.example.com');
const issuerUrl = resourceMetadata?.authorization_servers[0];
const authMetadata: AuthorizationServerMetadata | undefined = issuerUrl
  ? await discoveryManager.discoverAuthServerMetadata(issuerUrl)
  : undefined;

// Or let CredentialManager auto-discover empty flow URLs from ExtendedOAuth2.issuerUrl:
const authScheme: ExtendedOAuth2 = {
  type: 'oauth2',
  issuerUrl: 'https://auth.example.com',
  flows: {
    authorizationCode: {
      authorizationUrl: '',
      tokenUrl: '',
      scopes: {'items:read': 'Read items'},
    },
  },
};

const authConfig: AuthConfig = {
  credentialKey: 'items_api_discovered',
  authScheme,
  rawAuthCredential: {
    authType: AuthCredentialTypes.OAUTH2,
    oauth2: {clientId: 'your-client-id', clientSecret: 'your-client-secret'},
  },
};
```

### Storing credentials in session state

`SessionStateCredentialService` is a `BaseCredentialService` that keeps the exchanged credential in the session state of the context it is given, under `__adk_internal_cred_` plus the config's `credentialKey`. Storing it under the reserved `__adk_internal_` prefix prevents caller session ingress from pre-seeding credentials and lets `publicSession` and `publicEvent` redact them on egress. A credential saved in one session is not visible from another. `saveCredential` strips `oauth2.clientSecret` on a copy before writing to session state, and `loadCredential` validates the stored value with `isAuthCredential` (ignoring non-credential entries) and restores the configured `rawAuthCredential.oauth2.clientSecret` onto a copy. `saveCredential` writes nothing when the config has no `exchangedAuthCredential`, so it never clears a credential that is already stored.

Session state is not secure storage. Depending on the session service and the runner environment, underlying session state may be persisted in plaintext, logged, or reachable through XSS; the end user's own access and refresh tokens remain in clear text in the backing store. Use a secure vault or encrypted storage for production applications.

```ts
import {Runner, SessionStateCredentialService} from '@google/adk';

const runner = new Runner({
  appName: 'items',
  agent,
  sessionService,
  credentialService: new SessionStateCredentialService(),
});
```

### Exchanging credentials

`AutoAuthCredentialExchanger` looks up an exchanger by the credential's `authType`. The default map is:

| `authType`        | Default behavior                                            |
| :---------------- | :---------------------------------------------------------- |
| `OAUTH2`          | `OAuth2CredentialExchanger` followed by `generateAuthToken` |
| `OPEN_ID_CONNECT` | `OAuth2CredentialExchanger` followed by `generateAuthToken` |
| `SERVICE_ACCOUNT` | `ServiceAccountCredentialExchanger`                         |

A type with no entry, such as `API_KEY` or `HTTP`, comes back unchanged as `{credential, wasExchanged: false}`.

For `OAUTH2` and `OPEN_ID_CONNECT`, the default exchanger passes through a credential that already carries `http`, returns `{credential, wasExchanged: false}` when an authorization-code credential has neither a token nor an authorization response yet, and otherwise runs `OAuth2CredentialExchanger` and converts any resulting `oauth2.accessToken` into an HTTP bearer credential with `generateAuthToken`. A client-credentials tool therefore fetches a token from the scheme's `tokenUrl` and converts it into a bearer credential without asking the user to sign in. When an exchange returns an unexchanged `OAUTH2` or `OPEN_ID_CONNECT` credential that holds no `http`, no `accessToken` and no `refreshToken`, `ToolAuthHandler` treats the credential as incomplete and asks the user to sign in. That check runs on the exchanger's result in `ToolAuthHandler`, so it also applies to a custom exchanger you register for those types.

`OAuth2BearerExchanger` converts a token that is already on the credential without calling a token endpoint. It requires an `oauth2` or `openIdConnect` scheme, and a credential that carries `oauth2` or `http`. `generateAuthToken` is the conversion on its own: it returns a new HTTP bearer credential when the credential has an access token, and the credential itself when it has none.

`ServiceAccountCredentialExchanger` needs `serviceAccount` on the credential, and throws `AuthCredentialMissingError` without it. With `useDefaultCredential: true` it uses application default credentials, with `scopes` defaulting to the `cloud-platform` scope. Otherwise it signs a JWT with the key in `serviceAccountCredential`. When the key's `tokenUri` is Google's token endpoint, `https://oauth2.googleapis.com/token`, the exchange goes through google-auth-library. When the key names another `tokenUri`, the exchanger posts the signed JWT-bearer grant to that endpoint itself. That request is aborted when the endpoint has not answered within 30 seconds. The assertion's audience is Google's token endpoint in both cases, as Google service account keys expect. Every failure, including a non-2xx response or a timeout from the token endpoint, becomes an `AuthCredentialMissingError`; when a non-2xx response has a JSON body with `error` or `error_description`, those details are included in the error message.

## Configuration options

`AuthConfig` is the object you configure most often:

| Option                    | Type             | Default | Description                                                   |
| :------------------------ | :--------------- | :------ | :------------------------------------------------------------ |
| `authScheme`              | `AuthScheme`     | none    | How the API authenticates.                                    |
| `credentialKey`           | `string`         | none    | The key the credential is stored under.                       |
| `rawAuthCredential`       | `AuthCredential` | unset   | The credential the tool is configured with.                   |
| `exchangedAuthCredential` | `AuthCredential` | unset   | The credential the client and ADK fill in during the request. |

`credentialKey` is required because the stored credential is found by it. `parseAndStoreAuthResponse` throws when it is empty, rather than storing a credential under a key that every config would share.

`rawAuthCredential` is required for `oauth2` and `openIdConnect`, because the authorization URI is built from its `oauth2` block. For other schemes you can leave it out.

An `AuthCredential` carries `authType`, one of the `AuthCredentialTypes` values, and the block that matches it: `apiKey`, `http`, `oauth2` or `serviceAccount`. In the `oauth2` block, these fields affect the auth request:

| Field                 | Type     | Default     | Description                                                            |
| :-------------------- | :------- | :---------- | :--------------------------------------------------------------------- |
| `clientId`            | `string` | unset       | Sent as `client_id`. Required, with `clientSecret`, to build the URI.  |
| `clientSecret`        | `string` | unset       | Required to build the URI. Never sent in it.                           |
| `redirectUri`         | `string` | unset       | Sent as `redirect_uri`. Left out of the URI when unset.                |
| `audience`            | `string` | unset       | Sent as `audience` when set.                                           |
| `prompt`              | `string` | `'consent'` | Sent as `prompt`. Defaults to `'consent'` when unset or empty.         |
| `nonce`               | `string` | unset       | Sent as `nonce` when set.                                              |
| `codeChallengeMethod` | `string` | unset       | Requests PKCE. Only `'S256'` is accepted.                              |
| `codeVerifier`        | `string` | unset       | The PKCE verifier. Generated when PKCE is requested and this is unset. |

`AuthHandler` takes one constructor argument, `authConfig`, and exposes it as a public, writable `authConfig` property. Each method reads the current value, so assigning a new config changes what the next call does.

`AutoAuthCredentialExchanger` takes an optional `customExchangers` map from `AuthCredentialTypes` to an exchanger instance. Entries override the defaults for their type and add exchangers for types with no default. The `exchangers` property is the live map. It is `readonly`, so you cannot replace the map itself, but you can add, replace and delete its entries after construction.

The OpenAPI helpers also export the `OpenIdConfig` interface, with the client settings an application registers with an OpenID Connect provider: `clientId`, `authUri`, `tokenUri` and `clientSecret`, and an optional `redirectUri`.

`AuthSchemeType` has the members `API_KEY`, `HTTP`, `OAUTH2` and `OPEN_ID_CONNECT`. Their values are the OpenAPI `type` strings, `'apiKey'`, `'http'`, `'oauth2'` and `'openIdConnect'`, so a member compares equal to `authScheme.type`. `getOAuthGrantTypeFromFlow(flows)` returns the `OAuthGrantType` of the first flow present, checked in the order `clientCredentials`, `authorizationCode`, `implicit` and `password`, or `undefined` when there is none.

`ExtendedOAuth2` extends OpenAPI's `OAuth2SecurityScheme` with `issuerUrl?: string` (default `undefined`). `AuthorizationServerMetadata` carries `issuer`, `authorization_endpoint`, `token_endpoint`, optional `scopes_supported`, and optional `registration_endpoint`. `ProtectedResourceMetadata` carries `resource` and `authorization_servers` (default `[]`).

## Advanced applications

You can change how one credential type is exchanged without rebuilding the exchanger. For example, a tool that receives tokens from your own identity service can register an exchanger for `OAUTH2` after construction:

```ts
import {AuthCredentialTypes, AutoAuthCredentialExchanger} from '@google/adk';

const exchanger = new AutoAuthCredentialExchanger();
exchanger.exchangers.set(AuthCredentialTypes.OAUTH2, myTokenServiceExchanger);
```

`ToolAuthHandler` still checks the registered exchanger's result, so when it returns an unexchanged credential without a token, the tool asks the user to sign in.

If your application already supplies `oauth2.accessToken` on the credential and you want to convert that token into an HTTP bearer credential without calling a token endpoint, register `OAuth2BearerExchanger`:

```ts
import {
  AuthCredentialTypes,
  AutoAuthCredentialExchanger,
  OAuth2BearerExchanger,
} from '@google/adk';

const exchanger = new AutoAuthCredentialExchanger({
  [AuthCredentialTypes.OAUTH2]: new OAuth2BearerExchanger(),
});
```

To implement an exchanger for the older synchronous interface, extend `BaseAuthCredentialExchanger` and override `exchangeCredential(authScheme, authCredential)`. The base implementation throws, so a subclass that forgets the override fails on the first call. Throw `AuthCredentialMissingError` when the credential the exchange needs is absent, which is the error the built-in exchangers throw for that case.

## Limitations

- `OAuth2BearerExchanger` and `OAuth2CredentialExchanger` do not refresh tokens. A credential that holds only `refreshToken` is not rejected by `ToolAuthHandler`, but it is also not converted, so the request carries no bearer token.
- The custom `tokenUri` path of `ServiceAccountCredentialExchanger` uses `node:crypto` and the global `fetch`, so it needs Node.js. `useIdToken` and `audience` on `ServiceAccount` are not read by this exchanger.

## Related samples

- [samples/auth/](../../../samples/auth/README.md) - Builds the auth request for an OAuth2 config with no redirect URI, converts an access token into a bearer credential, and demonstrates `ExtendedOAuth2` and `OAuth2DiscoveryManager` validation offline.

## Related guides

- [OpenAPI tool](../tools/openapi_tool/index.md) - Turning an OpenAPI specification into tools, and configuring the credential their requests carry.
