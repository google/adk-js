# Auth Sample (`AuthHandler`, `AuthSchemeType`, `ExtendedOAuth2`, `OAuth2DiscoveryManager`, `AutoAuthCredentialExchanger`, and `SessionStateCredentialService`)

This sample shows how an OAuth2 authorization-code config becomes an auth request, how an access token becomes the HTTP bearer credential a request carries, and how `ExtendedOAuth2` and `OAuth2DiscoveryManager` validate metadata discovery URLs. It runs offline and calls no model or network endpoint.

## Overview

`AuthShowcaseAgent` is a deterministic `BaseAgent` subclass. On each turn it replies with one message that reports these results:

- `Object.values(AuthSchemeType)` lists the four OpenAPI scheme types, and `getOAuthGrantTypeFromFlow` reads the grant type of the scheme's flows.
- `AuthHandler.generateAuthRequest` builds the auth request. The credential has no `redirectUri`, so the generated URI carries no `redirect_uri` parameter. The request holds a copy of the raw credential, not the raw credential itself.
- `AutoAuthCredentialExchanger` lists its registered exchangers. It turns an OAuth2 credential that holds an access token into an HTTP bearer credential with `wasExchanged: true`, and returns the credential with `wasExchanged: false` when there is no token yet.
- `generateAuthToken` does the same conversion directly.
- `CredentialManager` returns `undefined` before an auth response is available, then loads the credential from the session auth response and persists it to `InMemoryCredentialService`.
- `SessionStateCredentialService` saves a placeholder credential in session state under `__adk_internal_cred_<credentialKey>` and loads it back. Session state is not secure storage, so use it only where that is acceptable.
- `ExtendedOAuth2` and `OAuth2DiscoveryManager` validate discovery URLs offline (rejecting non-HTTPS issuers and `localhost` resource URLs before any `fetch` call), and `CredentialManager.getAuthCredential` throws when an `ExtendedOAuth2` flow is missing endpoints and auto-discovery fails.

The access token is a placeholder string, and the reply shows it only in redacted form.

## Sample Inputs

- `Show me the auth flow.`

  _Any message works. The agent ignores the text and replies with the same report._

## Running the Sample

The sample needs nothing beyond the repository: no API key, no network access and no optional package. Build the workspace once, then run the exported `rootAgent` through the ADK CLI:

```bash
npm run build
npm run sample -- samples/auth/agent.ts
```

The file exports `rootAgent`, so `adk web` can also load it.

`samples/` is not an npm workspace, so it is type-checked separately:

```bash
npm run ts:check:samples
```

## Related Guides

- [Auth](../../docs/guides/auth/index.md) - Credentials, auth configs, `AuthHandler`, and the OpenAPI credential exchangers.
