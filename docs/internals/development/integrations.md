# Integrations

An _integration_ is a third-party account the user connects so the model can act on data outside
Thunderbolt. Three live in [`src/integrations/`](../../../src/integrations):

| Provider                                          | Scopes requested                                                                                    | Tools                                                                                                                        |
| ------------------------------------------------- | --------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------- |
| **Google** (Gmail, Calendar, Drive, Docs, Sheets) | Each enabled product's set, plus `openid`/`email`/`profile` ([below](#google-built-in-mcp-servers)) | Whatever Google's MCP servers list, prefixed `gmail_`, `google_calendar_`, `google_drive_`, `google_docs_`, `google_sheets_` |
| **Microsoft** (Outlook mail + OneDrive)           | `https://graph.microsoft.com/mail.read`, `User.Read`, `offline_access`                              | `microsoft_list_messages`, `microsoft_get_message`, `microsoft_search_onedrive`, `microsoft_get_onedrive_file_content`       |
| **Thunderbolt** (web search + fetch)              | none (backend-hosted, no OAuth account of its own)                                                  | `search`, `fetch_content`                                                                                                    |

Google is not an integration in the code's sense any more: it is a set of built-in MCP servers that
Settings shows as one entry, covered in [its own section](#google-built-in-mcp-servers). Everything
else on this page describes the Microsoft-style integration: a REST client of the app's own, behind
the backend's token relay.

Scopes: [`microsoft/auth.ts:45`](../../../src/integrations/microsoft/auth.ts). Tool tables:
[`microsoft/tools.ts:335`](../../../src/integrations/microsoft/tools.ts),
[`thunderbolt-pro/tools.ts`](../../../src/integrations/thunderbolt-pro/tools.ts). That directory
name is historical; nothing gates on a subscription tier.

Each provider directory exports a `createConfigs` factory returning `ToolConfig[]`;
`getAvailableTools` ([`src/lib/tools.ts:39`](../../../src/lib/tools.ts)) decides per provider, at send
time, whether those configs join a turn. Gating matrix and the connected-vs-enabled distinction:
[Prompt and Tools](../architecture/prompt-and-tools.md#tools-what-exists-and-when).

## What connecting grants

Connecting is not a scoped, per-request permission: the consent screen hands the app a bearer token
for the account, and every tool runs against it unprompted. Tell users plainly:
**connecting Google lets the model use every tool Google's servers list for the enabled products**,
which for Gmail means reading, searching, labelling and drafting mail
([what the token allows](#what-the-google-token-allows)).

Two asymmetries in the Microsoft tools are load-bearing:

- **The Microsoft reads are `cacheable`.** Microsoft ships no mail- or drive-mutating tool today, so a
  deduped read can't go stale within a turn; adding one must revisit those flags
  ([`microsoft/tools.ts:336`](../../../src/integrations/microsoft/tools.ts)). MCP tools are never
  cached.
- **The Microsoft consent request covers mail, not files.** No Files scope is requested, yet
  `searchOneDrive` and `getOneDriveFileContent`
  ([`microsoft/tools.ts:213`](../../../src/integrations/microsoft/tools.ts),
  [`:251`](../../../src/integrations/microsoft/tools.ts)) call `/me/drive`, so they fail unless the
  tenant grants it another way. `getOneDriveFileContent` catches the 403 and reports
  `failure_reason: 'access_denied'`
  ([`microsoft/tools.ts:301`](../../../src/integrations/microsoft/tools.ts)); `searchOneDrive` has no
  such catch, so there the error propagates.

### How much payload reaches the model

| Payload                       | Limit                                                                                     |
| ----------------------------- | ----------------------------------------------------------------------------------------- |
| Google MCP tool results       | as Google's servers return them; the app applies no limit of its own                      |
| Microsoft Graph payloads      | untruncated, as they arrive                                                               |
| `getOneDriveFileContent` text | 16,000 chars (`llmContentCharLimit`, [`src/lib/utils.ts:260`](../../../src/lib/utils.ts)) |

`getOneDriveFileContent` reads only `text/*`. Other MIME types return metadata with
`extraction_failed: true`, `failure_reason: 'unsupported_type'` and a `file_category`, so the model
explains the limit instead of inventing content.

## Where the credentials live

OAuth tokens go to `integrations_secrets`, one row per provider
([`src/db/tables.ts:150`](../../../src/db/tables.ts)): a JSON blob (`access_token`, `refresh_token`,
`expires_at`, and a `profile` used only to show which account is connected) plus an `enabled` flag.
Primary key is the provider name: Drizzle field `provider`, column `id` (what raw SQL needs).

The table is registered `localOnly: true`
([`src/db/powersync/schema.ts:34`](../../../src/db/powersync/schema.ts)):

- **It never syncs.** Connecting Microsoft on the laptop does not connect it on the phone; each device
  consents separately. Hence no entry in `encryptedColumnsMap`
  ([`src/db/encryption/config.ts:30`](../../../src/db/encryption/config.ts)), which governs only what
  leaves for the server. See [E2E Encryption](../architecture/e2e-encryption.md).
- **It is excluded from export** by `excludedFromExport`
  ([`src/dal/table-specs.ts`](../../../src/dal/table-specs.ts)); import records an `integrations_secrets` key
  in `ignoredTableNames` ([`src/dal/import.ts:229`](../../../src/dal/import.ts)) and the importing
  user re-authenticates. See [Export Format](../architecture/export-format.md).
- **Writes go through select-then-insert, not upsert.** PowerSync exposes local-only tables as
  SQLite views, which reject `ON CONFLICT`, hence the shape of `saveIntegrationCredentials`
  ([`src/dal/integrations.ts:55`](../../../src/dal/integrations.ts)).

### Disconnecting vs. toggling off

| Action     | Effect                                                                                                                                                                                                            |
| ---------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Disconnect | `deleteIntegrationCredentials` ([`src/dal/integrations.ts:110`](../../../src/dal/integrations.ts)), a local `DELETE`. **No revocation is sent to the provider**; the grant survives until revoked in that account |
| Toggle off | Keeps the tokens, clears `enabled`, withdraws the tools from the model ([`src/dal/integrations.ts:98`](../../../src/dal/integrations.ts))                                                                         |

## The connect flow

All three platforms run authorization-code-with-PKCE and differ only in how the redirect returns.
`useOAuthConnect` ([`use-oauth-connect.ts:186`](../../../src/hooks/use-oauth-connect.ts)) branches on
platform:

| Platform        | Redirect target                             | How the code comes back                                                       |
| --------------- | ------------------------------------------- | ----------------------------------------------------------------------------- |
| Web             | `${origin}/oauth/callback`                  | Full-page redirect; the callback route re-navigates in-app with `state.oauth` |
| Desktop (Tauri) | `http://localhost:<port>`                   | Rust loopback listener on 17421–17423 emits an `oauth-callback` Tauri event   |
| Mobile (Tauri)  | `https://app.thunderbolt.io/oauth/callback` | App Link / Universal Link, handled by the deep-link listener                  |

Web and mobile get their redirect URI from `getOAuthRedirectUri`
([`oauth-redirect.ts:16`](../../../src/lib/oauth-redirect.ts)); desktop ignores it and passes the
loopback URL it just bound ([`oauth-loopback.ts:45`](../../../src/lib/oauth-loopback.ts), ports at
[`src-tauri/src/commands.rs:100`](../../../src-tauri/src/commands.rs)). Desktop and mobile open the
**system** browser, not a webview, so the user authenticates where their session already is and can
see the real origin. A script in `index.html` also relays desktop Tinfoil and Otari sign-in from
`/oauth/callback` to the loopback listener when `state` starts with `loopback.<port>.`. Google,
Microsoft and MCP states never match that form, so their callbacks behave as before
([Tauri shell](../architecture/tauri-shell.md#hosted-relay-for-desktop-provider-sign-in)). Success
stores the tokens with `enabled: true` in one step
([`use-oauth-connect.ts:155`](../../../src/hooks/use-oauth-connect.ts)): connecting implies enabling.

### Why the desktop ports are fixed

All three are pre-registered as redirect URIs in the provider consoles, so `bind_to_port` tries
each in turn and returns `AddrInUse` when all are taken
([`oauth_server.rs:30`](../../../src-tauri/src/oauth_server.rs)) instead of falling back to an
OS-assigned port the provider would reject. The listener accepts one connection and shuts itself
down, leaving the frontend nothing to clean up.

### Two details that bite

- **`buildAuthUrl` and `exchangeCodeForTokens` must receive the same `redirect_uri`.** The loopback
  port is known only at runtime, so it is threaded through both calls; providers reject the exchange
  when the two differ.
- **Flow state lives in `localStorage`, not `sessionStorage`.** Web and mobile persist `state` and
  the PKCE verifier across a navigation (desktop keeps them in the calling closure), and on Tauri
  mobile the OS can kill the app mid-flow, clearing `sessionStorage`. That rationale and the absence
  of a client-side TTL are recorded at
  [`src/lib/oauth-state.ts:11`](../../../src/lib/oauth-state.ts).

### Callback routing

MCP server authorization shares the callback URL, so callbacks route by `returnContext` and an MCP
callback is claimed by handshake ownership first
([`oauth-callback.tsx:69`](../../../src/components/oauth-callback.tsx)), which stops a concurrent
integration flow stealing it. See [MCP Connections](../architecture/mcp-connections.md).

### Where the flow starts

Besides Settings → Connections, two surfaces launch it:

- **The onboarding auth step**, which passes `setPreferredName: true` and seeds `preferred_name`
  from the OAuth profile
  ([`onboarding-auth-step.tsx:51`](../../../src/components/onboarding/onboarding-auth-step.tsx)).
- **The `connect-integration` widget**, emitted when the user asks for something mail- or
  calendar-shaped and the tools are absent
  ([`instructions.ts`](../../../src/widgets/connect-integration/instructions.ts)). On completion,
  [`use-handle-integration-completion.ts`](../../../src/hooks/use-handle-integration-completion.ts)
  replays the original user message.

## Token refresh

Tools never read the stored `access_token`; they call `ensureValidOAuthToken`
([`oauth-credentials.ts:40`](../../../src/integrations/oauth-credentials.ts)), which reuses the token
while `expires_at` is more than 60 seconds away, refreshes through the backend otherwise, and writes
the new token back. A row with no `refresh_token` throws instead of degrading silently; the user
reconnects.

Google refreshes differently: its tokens are MCP credentials, refreshed by
`ensureValidMcpOAuthToken` through the same relay
([MCP Connections](../architecture/mcp-connections.md#pre-registered-clients)).

## The backend's role

The client never holds a client secret. `/v1/auth/google/*` and `/v1/auth/microsoft/*`
([`google.ts`](../../../backend/src/auth/google.ts),
[`microsoft.ts`](../../../backend/src/auth/microsoft.ts)) are a confidential-client proxy with three
session-authenticated routes:

| Route       | Purpose                                                                                                                              |
| ----------- | ------------------------------------------------------------------------------------------------------------------------------------ |
| `/config`   | Returns the public `client_id` and a `configured` boolean, and for Google `mcp_services`: the products `GOOGLE_MCP_SERVICES` enables |
| `/exchange` | Adds the client secret to the authorization-code exchange                                                                            |
| `/refresh`  | Same, for refresh-token grants                                                                                                       |

`/exchange` validates the submitted `redirect_uri` against `isOAuthRedirectUriAllowed`
([`settings.ts:313`](../../../backend/src/config/settings.ts)): the CORS origin list plus
`https://app.thunderbolt.io`, plus any `http://localhost`/`127.0.0.1` port for the desktop loopback.
`/refresh` has no `redirect_uri` to check.

Both Microsoft grants also send a `scope` parameter, so
[`microsoft.ts:14`](../../../backend/src/auth/microsoft.ts) holds a second copy of the frontend's scope
string that **must stay in sync with it**, kept aligned by nothing but a comment.

## Configuring a deployment

`GOOGLE_CLIENT_ID` / `GOOGLE_CLIENT_SECRET` and `MICROSOFT_CLIENT_ID` / `MICROSOFT_CLIENT_SECRET`
([`settings.ts:214`](../../../backend/src/config/settings.ts), documented in
[Configuration](../../self-hosting/configuration.md#authentication)) are read by these routes and
nowhere else. No Better Auth social provider consumes them, so despite sitting in the auth section
they are not sign-in credentials: sign-in is email OTP (the emailed link carries the same code),
OIDC, or SAML ([Sign-in and waitlist](../architecture/sign-in-and-waitlist.md)).

Google also needs `GOOGLE_MCP_SERVICES` and a Cloud project set up for MCP
([below](#setting-up-the-google-cloud-project)).

Register redirect URIs with each provider for every platform you ship:

- the web origin's `/oauth/callback`
- `https://app.thunderbolt.io/oauth/callback` for mobile
- `http://localhost:17421`–`17423` for desktop

### When a provider is unconfigured

Omitting either half of a pair disables that provider: `/config` reports `configured: false`, and
`buildAuthUrl` throws `MisconfiguredOAuthError`, naming the missing env vars
([`src/lib/auth.ts:43`](../../../src/lib/auth.ts)). The UI lists all three providers unconditionally
([`use-integrations-controller.tsx:43`](../../../src/settings/connections/use-integrations-controller.tsx)),
so the user still sees a Connect button, which reports the misconfiguration when pressed. For Google,
`fetchGoogleRelayConfig` throws the same error before the consent starts.

## Google: built-in MCP servers

Google Workspace serves each product as an MCP server at `https://<product>mcp.googleapis.com/mcp/v1`.
The app ships those servers built in rather than as a REST integration of its own, so their tools
reach the model through the ordinary MCP path ([MCP Connections](../architecture/mcp-connections.md)).
The code lives in [`src/integrations/google-mcp/`](../../../src/integrations/google-mcp) and
[`src/dal/google-mcp.ts`](../../../src/dal/google-mcp.ts).

### One connection, one server per product

- **The deployment picks the products.** `GOOGLE_MCP_SERVICES` (default `gmail,calendar`; also
  `drive`, `docs`, `sheets`) is parsed by
  [`shared/google-mcp-services.ts`](../../../shared/google-mcp-services.ts) and returned by
  `/v1/auth/google/config` as `mcp_services`. The app cannot ask Google which MCP APIs a project
  enabled, and a product whose API is off answers every call with a 403, hence the setting.
- **One consent covers every enabled product.** `startGoogleMcpConnect`
  ([`connect.ts`](../../../src/integrations/google-mcp/connect.ts)) runs the MCP OAuth flow once,
  against the first product's server, with a `scope` override: the union of each product's
  documented scopes (`googleProductScopes`) plus `openid email profile`. The client is pre-registered,
  so the client ID, exchange and refresh go through the relay.
- **Each product is its own `mcp_servers` row** with a fixed id (`google-gmail`, `google-calendar`, …)
  and title, which is also the tool prefix the model sees. `saveGoogleMcpConnection` writes every row
  and its credential in one transaction: the same token, each bound to its own URL through
  `approvedUrl`. Google does not rotate refresh tokens, so each copy refreshes independently. Products
  the deployment no longer enables are soft-deleted on the next connect.
- **Settings shows one Google entry.** The rows are hidden from the MCP server list
  (`useMcpServersData`); the Google entry's status, account email, enable switch and tool list come
  from them (`getGoogleMcpStatus`, `setGoogleMcpEnabled`, the live tool names). Disconnecting
  soft-deletes the rows and deletes their device-local credentials, along with any token the old
  integration left. As before, no revocation is sent to Google.
- **Callbacks route as an integration.** The handshake records `integration: 'google'`, so
  `isMcpOAuthCallback` leaves the callback alone and it routes by `returnContext` like any
  integration callback, back to Settings, onboarding or the chat widget; `useOAuthConnect` completes
  it with `completeGoogleMcpConnect`. After a consent the hook redials the Google servers so a
  connection that failed on the old token picks up the new one.

### What the Google token allows

| Product  | Scopes (`https://www.googleapis.com/auth/…`)                                    |
| -------- | ------------------------------------------------------------------------------- |
| Gmail    | `gmail.modify`, `gmail.compose`, `gmail.settings.basic`                         |
| Calendar | `calendar.calendarlist.readonly`, `calendar.events.freebusy`, `calendar.events` |
| Drive    | `drive.readonly`, `drive.file`                                                  |
| Docs     | `drive.readonly`, `drive.file`, `documents`                                     |
| Sheets   | `drive.readonly`, `drive.file`, `spreadsheets`                                  |

Defined in [`preregistered-clients.ts`](../../../src/lib/mcp-auth/preregistered-clients.ts). These
are far wider than the old integration's (`gmail.readonly`, `gmail.compose`, `calendar.readonly`):
`gmail.modify` permits sending and `calendar.events` permits writing events. What the model can
actually do is whatever tools Google's servers list, which Google can change without an app release.

### Moving connections from the old integration

The old integration kept Google's token in `integrations_secrets`. On launch, once the backend session
exists, `useLegacyGoogleMigration` ([`migrate-legacy.ts`](../../../src/integrations/google-mcp/migrate-legacy.ts))
moves such a row onto the product servers (same relay client, so the refresh token still works),
keeps its enabled state, and deletes the old row. If the relay can't be reached the row stays for the
next launch.

The migrated token carries the old, narrower scopes, recorded as such, so `getGoogleMcpStatus` reports
`needsReconnect` and the Google entry offers **Reconnect**. The same prompt appears when any token's
scopes miss what its product needs, or when a live Google connection fails with
`McpOAuthNeedsReauthError`.

### Web traffic goes through the backend

Google's MCP hosts refuse CORS preflights, so on web both the discovery fetches and every MCP request
go through `/v1/proxy` ([the proxy hop](../architecture/mcp-connections.md#the-proxy-hop-http--sse)).
The old integration called Gmail and Calendar straight from the browser; now the deployment's backend
relays the user's mail, calendar and Drive traffic, though it does not store it. Desktop calls Google directly
unless **Use Cloud Proxy** is on.

### Setting up the Google Cloud project

Beyond the OAuth client the old integration needed:

- tick **Use this client for an AI-powered agent** on the OAuth client, or Google answers MCP calls
  with `invalid token`;
- enable each product's MCP API (Gmail MCP API, Calendar MCP API, Google Drive MCP API, …) for
  every product listed in `GOOGLE_MCP_SERVICES`, or calls fail with a 403 naming the API. Drive
  also needs the Google Drive API itself. The example files list `gmail,calendar,drive`; the code
  default stays `gmail,calendar`;
- add the listed products' scopes to the consent screen's **Data access**
  ([Configuration](../../self-hosting/configuration.md#google-and-microsoft-connections) has the
  table). `drive.readonly`, like `gmail.modify`, is restricted, so a public app needs Google's
  verification for it too.

Tokens issued before the agent box was ticked may still be refused; the user reconnects.
