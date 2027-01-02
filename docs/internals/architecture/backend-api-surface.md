# Backend API Surface

One Elysia app, `prefix: '/v1'` (`createApp` in `backend/src/index.ts`). Route groups are plugins `.use()`d onto it; a group with no prefix of its own sits directly under `/v1`. The admin API is a second Elysia app, `backend/src/admin-server.ts`, served on its own port and never by the public server; see [The admin server and the admin pass](identity-and-access.md#the-admin-server-and-the-admin-pass).

## Route inventory

**Gate**: path sits under a prefix in `appVersionExemptPrefixes` (`backend/src/middleware/app-version.ts`). `exempt` means reachable without `X-App-Version` under `MIN_APP_VERSION`. Auth modes: [below](#auth-modes).

| Path                                                                                                        | Module                                  | Auth                                       | Rate limit                                        | Gate    |
| ----------------------------------------------------------------------------------------------------------- | --------------------------------------- | ------------------------------------------ | ------------------------------------------------- | ------- |
| `ALL /v1/*` (Better Auth: `/v1/api/auth/*`)                                                                 | `auth/elysia-plugin.ts`, `auth/auth.ts` | the flow's own                             | `auth` (IP)                                       | gated\* |
| `GET /v1/api/auth/sso/desktop-initiate`, `/desktop-callback`                                                | `auth/sso-desktop-callback.ts`          | browser redirect                           | none                                              | exempt  |
| `ALL /v1/api/auth/scim/v2/*` (SCIM 2.0 provisioning)                                                        | `identity/scim/request.ts`              | SCIM connection bearer token               | `scim` (token), `scim-auth-failure` (IP)          | exempt  |
| `GET /v1/captcha/challenge` (only with `CAPTCHA_PROVIDER=altcha`)                                           | `auth/captcha-routes.ts`                | public                                     | `captcha-challenge` (IP)                          | gated   |
| `GET /v1/health`                                                                                            | `api/routes.ts`                         | public                                     | none                                              | exempt  |
| `GET /v1/health/{database,powersync,email,models}`                                                          | `api/health.ts`                         | `MONITORING_TOKEN`                         | none                                              | exempt  |
| `GET /v1/config`                                                                                            | `api/config.ts`                         | public                                     | none                                              | exempt  |
| `GET /v1/config/branding/:file` (downloaded branding fonts and logos, `immutable`)                          | `api/config.ts`                         | public                                     | none                                              | exempt  |
| `GET /v1/config/branding/email-logo` (light logo if PNG/JPEG, else 302 to `${APP_URL}/email-logo.png`)      | `api/config.ts`                         | public                                     | none                                              | exempt  |
| `POST /v1/waitlist/join`                                                                                    | `waitlist/routes.ts`                    | public                                     | `auth` (IP) + 15s per-email cooldown              | gated   |
| `POST /v1/sso/discover`                                                                                     | `identity/sso-routes.ts`                | public                                     | `auth` (IP)                                       | gated   |
| `GET /v1/posthog/config`, `ALL /v1/posthog/*`                                                               | `posthog/routes.ts`                     | public                                     | none                                              | exempt  |
| `GET /v1/auth/oidc/config`                                                                                  | `auth/oidc.ts`                          | public                                     | none                                              | gated   |
| `GET /v1/auth/{google,microsoft}/config`, `POST …/exchange`, `POST …/refresh`                               | `auth/google.ts`, `auth/microsoft.ts`   | session                                    | none                                              | gated   |
| `GET /v1/locations`, `GET /v1/locations/:id`                                                                | `api/routes.ts`                         | session                                    | none                                              | gated   |
| `POST /v1/chat/completions`, `POST /v1/chat/v1/messages`                                                    | `inference/routes.ts`                   | session, CLI-device-checked                | `inference`                                       | gated   |
| `POST /v1/agent/chat`‡                                                                                      | `hosted-agent/routes.ts`                | session, CLI-device-checked                | `inference`                                       | gated   |
| `ALL /v1/tinfoil/*`                                                                                         | `tinfoil/routes.ts`                     | session, web-only by default               | `pro`                                             | gated   |
| `ALL /v1/proxy`                                                                                             | `proxy/routes.ts`                       | session                                    | `pro`                                             | gated   |
| `WS /v1/proxy/ws`                                                                                           | `proxy/ws.ts`                           | bearer or allowed-origin session cookie    | `pro` mounted, but not enforcing†                 | exempt  |
| `GET /v1/search`                                                                                            | `api/search.ts`                         | session                                    | `pro`                                             | gated   |
| `POST /v1/preview`                                                                                          | `api/preview.ts`                        | session                                    | `pro`                                             | gated   |
| `POST /v1/pro/fetch-content`                                                                                | `pro/routes.ts`, `pro/exa.ts`           | session                                    | `pro`                                             | gated   |
| `POST /v1/debug-transcripts`                                                                                | `api/debug-transcripts.ts`              | session                                    | `debug-transcript`                                | gated   |
| `POST /v1/debug-transcripts/intake`                                                                         | `api/debug-transcripts-intake.ts`       | hashed client key                          | `debug-transcript-intake` (IP **and** per-client) | exempt  |
| `GET /v1/powersync/token`                                                                                   | `api/powersync.ts`                      | session, or signed bearer with no session  | none                                              | gated   |
| `PUT /v1/powersync/upload`                                                                                  | `api/powersync.ts`                      | session, non-anonymous                     | none                                              | gated   |
| `POST`/`GET`/`DELETE` `/v1/devices/*`, `GET /v1/encryption/canary`                                          | `api/encryption.ts`                     | session                                    | none                                              | gated   |
| `PUT /v1/account/devices/cli`, `POST /v1/account/devices/cli/logout`                                        | `api/account.ts`                        | signed bearer, verified inline             | none                                              | gated   |
| `POST /v1/account/devices/:id/revoke`, `DELETE /v1/account`                                                 | `api/account.ts`                        | session; revoke adds a challenge proof     | none                                              | gated   |
| `GET /v1/agents`                                                                                            | `agents/routes.ts`                      | session, non-anonymous                     | none                                              | gated   |
| `GET /v1/haystack/files/:ref`                                                                               | `haystack/routes.ts`                    | session, non-anonymous, org agent grant    | none                                              | gated   |
| `WS /v1/haystack/ws?agent=`                                                                                 | `haystack/routes.ts`                    | subprotocol bearer                         | none                                              | exempt  |
| `WS /v1/org/agents/ws`                                                                                      | `org/agent-ws.ts`                       | bearer or allowed-origin session cookie    | none                                              | exempt  |
| `POST /v1/admin-pass` (only with `ADMIN_API_URL`)                                                           | `identity/admin-pass-routes.ts`         | session (no API key) + admin role          | `admin-pass` (user)                               | gated   |
| Admin server only: `/v1/admin/` members, groups, connections, invitations, domains                          | `identity/admin/`                       | admin pass or admin key + admin role       | none                                              | gated   |
| Admin server only: `GET /v1/admin/link-reviews`, `POST …/:reviewId/approve`, `…/reject`                     | `identity/admin/link-review-routes.ts`  | admin pass or admin key + admin role       | none                                              | gated   |
| Admin server only: `GET /v1/admin/waitlist`, `POST …/:requestId/approve`, `DELETE …/:requestId`             | `identity/admin/waitlist-routes.ts`     | admin pass or admin key + admin role       | none                                              | gated   |
| Admin server only: `GET /v1/admin/audit-events`, `GET …/:eventId`                                           | `identity/audit/routes.ts`              | admin pass or admin key + admin role       | none                                              | gated   |
| Admin server only: `GET`/`POST /v1/admin/api-keys`, `DELETE …/:keyId` (issuing needs a pass)                | `identity/admin/api-key-routes.ts`      | admin pass or admin key + admin role       | none                                              | gated   |
| Admin server only: `/v1/admin/` org policies and resources§                                                 | `org/`                                  | admin pass or admin key + admin role       | none                                              | gated   |
| Admin server only: `GET /v1/admin/usage-events`, `…/usage-totals`, `…/usage-report`, `…/usage-members`      | `inference/admin-usage.ts`              | admin pass or admin key + admin role       | none                                              | gated   |
| Admin server only: `GET`/`PUT /v1/admin/usage-limits`, `PUT …/members`                                      | `inference/admin-usage-limits.ts`       | admin pass or admin key + admin role       | none                                              | gated   |
| Admin server only: `GET`/`PATCH /v1/admin/usage-quotas`, `POST /v1/admin/usage-resets` (resets need a pass) | `inference/admin-usage-quotas.ts`       | admin pass or admin key + admin role       | none                                              | gated   |
| Admin server only: `GET /v1/admin/usage-requests`, `POST …/:requestId/resolve` (resolving needs a pass)     | `inference/admin-usage-requests.ts`     | admin pass or admin key + admin role       | none                                              | gated   |
| Admin server only: `GET /v1/health`                                                                         | `admin-server.ts`                       | public                                     | none                                              | exempt  |
| `GET /v1/org/resources` ([org-resources.md](org-resources.md#distribution))                                 | `org/member-routes.ts`                  | session (anonymous allowed: defaults only) | none                                              | gated   |
| `GET /v1/org/usage` ([org-resources.md](org-resources.md#usage-limits))                                     | `org/member-routes.ts`                  | session (anonymous gets `null`)            | none                                              | gated   |
| `GET`/`POST /v1/org/usage-request` ([org-resources.md](org-resources.md#usage-limits))                      | `inference/usage-requests.ts`           | session, non-anonymous member              | none                                              | gated   |
| `GET /v1/swagger`, `/v1/swagger/json`                                                                       | `@elysiajs/swagger`, `SWAGGER_ENABLED`  | public                                     | none                                              | gated   |

\* Exempt subtrees: `/v1/api/auth/sso` (browser redirects), `/v1/api/auth/error` (failed-SSO redirect) `/v1/api/auth/device` (headless CLI device grant) and `/v1/api/auth/scim/v2` (IdP provisioning clients). The rest of `/v1/api/auth/*` is gated.

† The `pro` limiter is mounted on the WebSocket plugin but keys on the macro-resolved `user`, while the bearer is authorized in `open()`, so the handshake is not user-limited ([rate-limiting.md](../../../backend/docs/rate-limiting.md)).

‡ Body: `id`, `messages`, and an optional `instructions` string appended to the system prompt after `AGENT_SYSTEM_PROMPT` and, when the run has tools, the rules for tool results, under a `# User instructions` header that ranks it below both (`hosted-agent/system-prompt.ts`). Text parts only: a request carrying a file part gets `400` with code `AGENT_FILES_UNSUPPORTED`, and `instructions` over 50,000 UTF-16 code units gets `400` with code `AGENT_INSTRUCTIONS_TOO_LARGE` (`hosted-agent/history.ts`). Reads `X-App-Language`, validated with `matchExactLocale`, to name the reply-language fallback in the system prompt; a missing or unshipped tag falls back to English (`hosted-agent/system-prompt.ts`). With `AGENT_MCP_SERVERS` set, a run may call the servers' read-only tools for up to `AGENT_MAX_STEPS` model steps, and the tool calls and results stream with the reply (`hosted-agent/mcp.ts`). The prompt ends with the current date and hour (no minutes) in `AGENT_TIMEZONE`, then a note naming any MCP server that could not be reached, so on a Fireworks model, whose prompt cache reuses the conversation per user, the cached history is invalidated at most once an hour and once per change in a server's reachability. Anthropic models are sent without cache control. One run per user per process: a second request while one runs gets `429` with code `AGENT_RUN_IN_PROGRESS`. A client disconnect aborts the upstream call and frees the slot, as does the 2-minute upstream timeout; the two log as `agent_run_aborted` and `agent_run_timed_out`, and either run's finished steps are billed at their reported usage and the step in flight by estimate ([managed-inference.md](./managed-inference.md)).

§ Creating or editing an org agent (`/v1/admin/org-agents`) accepts an optional `prices` object with `input`, `output` and optional `cacheRead` in USD per 1M tokens. Omitting `cacheRead` preserves the stored rate. Sending `null` clears it so cache reads use the input rate. As with model prices, rates outside the allowed range or with more than three decimal places get `422`. Storage uses whole nano-USD per token.

Re-derive from `app.routes` on a `createApp()` app (pattern: `backend/src/index.test.ts`).

### Conditional groups

| Group                         | Condition                                                                                           |
| ----------------------------- | --------------------------------------------------------------------------------------------------- |
| PowerSync routes              | empty plugin without `POWERSYNC_JWT_SECRET`                                                         |
| SSO desktop callbacks         | mounted only when `AUTH_MODE` is not `consumer`                                                     |
| `GET /v1/auth/oidc/config`    | only under `AUTH_MODE=oidc` with an `OIDC_ISSUER`                                                   |
| `POST /v1/sso/discover`       | mounted only when `AUTH_MODE` is `oidc` or `saml`                                                   |
| Transcript intake             | only under `DEBUG_TRANSCRIPT_INTAKE_ENABLED`                                                        |
| Hosted agent                  | only under `AGENT_ENABLED`                                                                          |
| Transcript relay              | 403 stub when `DEBUG_TRANSCRIPT_UPSTREAM_URL` is unset                                              |
| `PUT /v1/account/devices/cli` | stays mounted, answers 404 unless `CLI_DEVICE_REGISTRATION_ENABLED`                                 |
| `GET /v1/captcha/challenge`   | mounted only when the captcha provider issues challenges (`altcha`) and `AUTH_ALLOW_ANONYMOUS=true` |

### Prefix quirks

- `/v1/devices/*` belongs to `api/encryption.ts`, `/v1/account/devices/*` (CLI, revocation) to `api/account.ts`. Eleven encryption endpoints and their canary rules: [e2e-encryption.md](e2e-encryption.md).
- `/v1/chat/v1/messages`: the inner `/v1` is part of the Anthropic Messages API shape.
- `GET /v1/health` (public liveness, `api/routes.ts`) and `/v1/health/*` (token-gated probes, `api/health.ts`) are different modules on one prefix.
- Managed inference is under `/v1/chat`, not `/v1/inference`.
- No MCP route: remote MCP rides the universal proxy ([mcp-connections.md](mcp-connections.md)). The hosted agent's own MCP calls go straight from the API to the servers in `AGENT_MCP_SERVERS`.

## Global middleware, in order

Order in `backend/src/index.ts:123-237` is load-bearing:

1. `createCorsMiddleware`: short-circuited responses still carry `Access-Control-Allow-Origin`.
2. `createHttpLoggingMiddleware`: the one entry whose position does not matter. It wraps the whole request handler with `.wrap()`, so the access log records every response, including the 426s below, 404s and guard rejections.
3. `createAppVersionMiddleware`: the 426 gate, after CORS for that reason.
4. `createErrorHandlingMiddleware`: the root `onError`.
5. The Better Auth plugin, then the route groups.

Plugin isolation hides in-plugin errors from the root `onError`, which covers only routes on the main app. Nearly every route module installs its own `.onError(safeErrorHandler)` (`backend/src/middleware/error-handling.ts:106-111`).

### Why Better Auth uses `.all()`, not a `mount()`

`mount()` short-circuits before `onBeforeHandle`, silently bypassing the IP rate limit wrapped around it. So Better Auth is `plugin.all('/api/auth/*', …)` (`backend/src/auth/elysia-plugin.ts`), matching its own `basePath: '/v1/api/auth'` (`backend/src/auth/auth.ts:281`) under the app's `/v1` prefix. Unclaimed `/v1/...` paths no longer reach it: Better Auth routes on whatever follows the first `/api/auth`, so a catch-all let lookalike paths such as `/v1/x/v1/api/auth/sign-in/anonymous` in while skipping the path-keyed limits.

## Auth modes

Session minting, SSO, the CLI device grant, bearer signing: [backend/docs/authentication.md](../../../backend/docs/authentication.md). PAT lifecycle: [pat-lifecycle.md](../../../backend/docs/pat-lifecycle.md).

| Mode                           | How it is checked                                                                                                                                             | Used by                                                      |
| ------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------ |
| Session (`auth: true`)         | `createAuthMacro` resolves a Better Auth session, 401s when there is none, puts a typed `user`/`session` on the context (`backend/src/auth/elysia-plugin.ts`) | the common case                                              |
| Session via `.derive`          | `auth.api.getSession` called directly, route branches itself                                                                                                  | `api/powersync.ts`, `agents/routes.ts`, `haystack/routes.ts` |
| Signed bearer, verified inline | the route verifies the HMAC itself via `verifySignedBearerToken` (`backend/src/auth/bearer-token.ts`)                                                         | `GET /v1/powersync/token`, the CLI device routes             |
| WebSocket session              | `open()` checks the bearer subprotocol. The proxy and org agent sockets also accept allowed-origin session cookies.                                           | `/v1/proxy/ws`, `/v1/haystack/ws`, `/v1/org/agents/ws`       |
| Operator token                 | `Authorization` compared against `MONITORING_TOKEN` with `timingSafeEqual` (`backend/src/api/health.ts:52-61`)                                                | the deep health probes                                       |
| Server-to-server client key    | per-client key, hashed and looked up in the database, never a user session (`backend/src/api/debug-transcripts-intake.ts`)                                    | the transcript intake                                        |
| Admin pass                     | HS256 JWT minted by `POST /v1/admin-pass`, its session row and admin role re-checked per request (`backend/src/identity/admin-macro.ts`)                      | the admin server                                             |
| Admin API key                  | `x-api-key` under the `admin` api-key configuration, checked with `verifyApiKey`; never a session on the public server                                        | the admin server                                             |

- Sessions come from a cookie, a signed bearer, or an `x-api-key` PAT (`enableSessionForAPIKeys`). An admin API key is under its own api-key configuration, which only the admin server's Better Auth instance declares, so it is no session on the public server and its `/api-key/*` routes can't read, change or delete it.
- The admin server takes only an admin pass or an admin API key: no cookie, no app bearer, no PAT ([identity-and-access.md](identity-and-access.md#the-admin-server-and-the-admin-pass)).
- The macro answers 403 `ORIGIN_NOT_ALLOWED` to a browser `Origin` outside `CORS_ORIGINS` before resolving the session, the check the PowerSync and Mini App token routes make themselves. The SSO session cookie is `SameSite=Lax`, so a form post from a same-site origin (a Mini App on a sibling subdomain) would otherwise carry it, and CORS never refuses a request that is not preflighted. An absent `Origin` (the CLI, server-to-server callers) passes.
- `.derive` routes branch to answer 401 (no session) vs 403 (anonymous) with a machine-readable `code`. Anonymous users are rejected from sync, agent discovery and Haystack files.
- `GET /v1/powersync/token` accepts a bearer with no session (credential refresh). The bearer plugin runs `requireSignature: true`, so any path reading a raw `Authorization` header must re-verify the signature or become a bypass.
- The WebSocket bearer subprotocol takes precedence. In web SSO mode, the proxy and org agent sockets fall back to the session cookie only when `Origin` exactly matches an origin in `CORS_ORIGINS`. Validation runs in `open()` because Bun's adapter may invoke `beforeHandle` more than once per upgrade. The server never echoes the bearer, keeping it out of `WebSocket.protocol` and response logs. Each handshake starts a fresh session lookup. Sockets in one process with the same token share a one-second cache for frames and a forced five-second session poll. The WebSocket limiter does not effectively cap per-user handshakes or frame rate.
- Health probes answer 403 when `MONITORING_TOKEN` is unset, 401 when it does not match ([self-hosting configuration](../../self-hosting/configuration.md)).

Metered routes add two guards:

- `rejectPersonalAccessToken`: 403 `WEB_LOGIN_REQUIRED` for `x-api-key` callers on the confidential routes unless `CONFIDENTIAL_API_KEYS_ENABLED` is set (rationale in `backend/src/inference/web-session.ts`).
- `rejectUnregisteredCliDevice`: 409 `CLI_DEVICE_NOT_BOUND` when a device-grant session is not bound to a live CLI device.

## Rate-limit tiers

| Tier                       | Budget       | Key                             |
| -------------------------- | ------------ | ------------------------------- |
| `inference`                | 60 / minute  | `user:<id>`                     |
| `pro`                      | 100 / minute | `user:<id>`                     |
| `auth`                     | 10 / minute  | `ip:<addr>`                     |
| `device-token`             | 60 / minute  | `ip:<addr>`                     |
| `integration-oauth`        | 30 / minute  | `ip:<addr>`                     |
| `anonymous-sign-in`        | 10 / minute  | `ip:<addr>`                     |
| `captcha-challenge`        | 10 / minute  | `ip:<addr>`                     |
| `anonymous-sign-in-global` | 2000 / hour  | `all` (one deployment-wide key) |
| `debug-transcript`         | 10 / hour    | `user:<id>`                     |
| `debug-transcript-intake`  | 600 / hour   | `ip:<addr>`, and `client:<id>`  |
| `admin-pass`               | 30 / minute  | `user:<id>`                     |

Limits are hardcoded per tier in `tierConfigs` in `backend/src/middleware/rate-limit.ts`, threaded into route groups from `backend/src/index.ts:94-238`, and persisted through `rate-limiter-flexible`'s Drizzle store (`backend/src/db/rate-limit-schema.ts`), so they hold across instances. The exceptions are operator-set, and the table shows their defaults: `anonymous-sign-in` is sized by `ANONYMOUS_SIGN_IN_RATE_LIMIT_MAX` / `_WINDOW_SECS`, `captcha-challenge` takes that same object, and `anonymous-sign-in-global` (`ANONYMOUS_SIGN_IN_GLOBAL_RATE_LIMIT_MAX` / `_WINDOW_SECS`) caps anonymous sign-in across every IP while anonymous auth is on, counting only sign-ins that passed the captcha.

- **User-keyed limiters go after the auth macro's guard**: inside a `guard({ auth: true }, …)` callback, or inside `createMeteredRouteGuard` (`backend/src/inference/metered-route-guard.ts`), which fronts every managed-inference route. They read the macro-resolved `user`; at app level the resolve runs after `onBeforeHandle` and the limit is a silent no-op.
- **IP-keyed limiters fail closed.** An unresolvable IP shares one `ip:unknown` bucket instead of skipping the check, so the guard on OTP send and waitlist join cannot disable itself. `extractClientIp` trusts forwarding headers only under `TRUSTED_PROXY`.
- **`RATE_LIMIT_ENABLED=false` returns an empty plugin**: the limiter disappears rather than being bypassed per request. The `integration-oauth` limit is the exception: `index.ts` builds it with `enabled: true`, so token exchanges stay limited.

Limited responses carry `RateLimit-Limit`, `RateLimit-Remaining` and `RateLimit-Reset`; a 429 adds `Retry-After`. Mechanism and how to add a tier: [backend/docs/rate-limiting.md](../../../backend/docs/rate-limiting.md).

## Version gate and CORS

Full treatment in [AGENTS.md](../../../AGENTS.md), "App version gate" and "CORS and API headers":

- **Fail-closed**: a missing or unparseable `X-App-Version` is rejected on every non-exempt `/v1` path once `MIN_APP_VERSION` is set. `OPTIONS` preflights are always exempt; prefix matching is on segment boundaries, so `/v1/config` cannot exempt a future `/v1/configuration`.
- Browser redirects, WebSocket upgrades, header-less SDKs (posthog-js) and server-to-server callers need a prefix in `appVersionExemptPrefixes`. `/v1/haystack/ws` and `/v1/org/agents/ws` are listed because the managed-ACP client opens them as a native browser `WebSocket` (`src/acp/transports/index.ts`) that cannot attach the header.
- Request headers need no CORS change: the main mount and the PostHog route use `allowedHeaders: true`, echoing back whatever the browser asks for. Response headers are the opposite, cross-origin JS reads only what `corsExposeHeaders` lists (`backend/src/config/settings.ts:15`).

## Adding a route

1. **Pick the prefix.** Extend an existing group, or `.use()` a new plugin in `backend/src/index.ts` with its own `prefix:` (omit only to sit at the root of `/v1`).
2. **Install an error handler.** `.onError(safeErrorHandler)` on the plugin; the root one will not cover it.
3. **Choose the auth mode** from the table above. Prefer `guard({ auth: true }, …)`; use `.derive` only when anonymous sessions need a different answer. Decide whether anonymous and `x-api-key` callers are allowed.
4. **Choose a rate-limit tier.** A new tier needs a `tierConfigs` entry and a `createUserTierRateLimit`/`createIpTierRateLimit` call threaded from `createApp`. Mount user-keyed limiters inside the guard.
5. **Decide the version-gate exemption.** Add the prefix to `appVersionExemptPrefixes` if any caller cannot send `X-App-Version`.
6. **Check response headers.** Any header cross-origin JavaScript must read goes in `corsExposeHeaders`.
7. **Update this page**, re-deriving the table from `app.routes`.

## Related

- [E2E Encryption](e2e-encryption.md): what the `/v1/devices/*` and `/v1/encryption/*` routes do.
- [PowerSync, Accounts and Devices](powersync-account-devices.md): token issuance, device identity, the `x-device-id` contract.
- [Delete Account and Revoke Device](delete-account-and-revoke-device.md): the hard-delete paths under `/v1/account`.
- [Self-hosting configuration](../../self-hosting/configuration.md): every env var named above.
