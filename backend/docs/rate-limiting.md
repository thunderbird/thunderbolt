# Rate limiting

Hardcoded per-tier budgets, enforced by a Postgres-backed limiter in [backend/src/middleware/rate-limit.ts](../src/middleware/rate-limit.ts) and wired per route group in [backend/src/index.ts](../src/index.ts).

| Tier                        | Budget        | Keyed on                 | Routes                                                                                                |
| --------------------------- | ------------- | ------------------------ | ----------------------------------------------------------------------------------------------------- |
| `inference`                 | 60 / minute   | user                     | `/v1/chat/*` (managed inference)                                                                      |
| `pro`                       | 100 / minute  | user                     | `/v1/pro/*`, `/v1/proxy/*`, `/v1/proxy/ws`, `/v1/tinfoil/*`, `/v1/search`, `/v1/preview`              |
| `auth`                      | 10 / minute   | client IP                | `/v1/api/auth/*` (except anonymous sign-in, device token, GET get-session and SCIM), `/v1/waitlist/*` |
| `device-token`              | 60 / minute   | client IP                | `POST /v1/api/auth/device/token` (the CLI polling for login approval)                                 |
| `integration-oauth`         | 30 / minute   | client IP                | `/v1/auth/google/*`, `/v1/auth/microsoft/*`. Always on.                                               |
| `anonymous-sign-in`         | 10 / minute   | client IP                | `POST /v1/api/auth/sign-in/anonymous`                                                                 |
| `anonymous-sign-in-global`  | 2000 / hour   | one key, deployment-wide | `POST /v1/api/auth/sign-in/anonymous`, while `AUTH_ALLOW_ANONYMOUS=true`                              |
| `captcha-challenge`         | 10 / minute   | client IP                | `GET /v1/captcha/challenge`                                                                           |
| `debug-transcript`          | 10 / hour     | user                     | `POST /v1/debug-transcripts`                                                                          |
| `debug-transcript-intake`   | 600 / hour    | intake client, and IP    | `POST /v1/debug-transcripts/intake`                                                                   |
| `scim`                      | 1200 / minute | SCIM bearer token        | `/v1/api/auth/scim/v2/*`                                                                              |
| `scim-auth-failure`         | 20 / minute   | client IP, 401s only     | `/v1/api/auth/scim/v2/*`                                                                              |
| `scim-failure-record`       | 60 / hour     | SCIM credential          | audit rows for rejected SCIM requests; never refuses a request                                        |
| `audit-admin-denied`        | 10 / hour     | user                     | the `admin.access_denied` audit event, not the request. Always on.                                    |
| `audit-org-resource-denied` | 10 / hour     | user                     | the `org_resource.access_denied` audit event, not the request. Always on.                             |
| `audit-client-event`        | 60 / hour     | user                     | `POST /v1/audit/client-events`. Always on.                                                            |
| `admin-pass`                | 30 / minute   | user                     | `POST /v1/admin-pass`                                                                                 |

Limits are hardcoded in `tierConfigs` ([rate-limit.ts:49](../src/middleware/rate-limit.ts)), not configurable, so every deployment enforces a known floor and no env var can quietly raise it. The exceptions are `anonymous-sign-in` and `captcha-challenge`, whose budgets both come from `ANONYMOUS_SIGN_IN_RATE_LIMIT_MAX` / `_WINDOW_SECS` (with ALTCHA, every anonymous sign-in fetches one challenge first) and cannot be raised without a captcha while anonymous auth is on, and `anonymous-sign-in-global`, sized by `ANONYMOUS_SIGN_IN_GLOBAL_RATE_LIMIT_MAX` / `_WINDOW_SECS`. That last one is a single `anonymous-sign-in-global:all` bucket every client shares, and it is the cap on scripted anonymous sign-up. It counts only sign-ins that passed the captcha (all of them with `CAPTCHA_PROVIDER=none`): `createAuth` charges it through `createRateLimitConsumer` in the Better Auth before-hook, after captcha verification and the session-fixation guard, so the per-IP bucket runs first and an unsolved request never spends a point. Its 429 comes from Better Auth (`{ message }` with `Retry-After` and `RateLimit-*` headers), not from the Elysia limiter.

Being Postgres-backed rather than in-process, all replicas share one budget. It runs independent of any edge or CDN because several `/v1` routes spend real money or send real email (managed inference, Exa-backed search, link previews, OTP send, waitlist join) and self-hosted deployments have no edge.

Operator configuration (`RATE_LIMIT_ENABLED`, `TRUSTED_PROXY`) is in [docs/self-hosting/configuration.md](../../docs/self-hosting/configuration.md#rate-limiting).

### SCIM

An IdP's sync sends several requests per user (a Keycloak full sync is about 9), so SCIM can't share the `auth` tier. `createAuthPluginIpRateLimit` exempts `/v1/api/auth/scim/v2`, Better Auth's limiter skips it (`'/scim/v2/**': false`), and `createScimRequestHandler` ([identity/scim/request.ts](../src/identity/scim/request.ts)) applies three tiers of its own, sized there rather than in `tierConfigs`:

- `scim` is keyed on a SHA-256 of the bearer token, so a connection's budget is its credential's. Only `/Users` and `/Groups` are charged: discovery answers without a token, so charging it would let anyone write a row per made-up token without ever earning a 401. The connection itself is only known inside the plugin, after every hook we can attach to. A garbage token gets a bucket of its own, never a real connection's.
- `scim-auth-failure` is keyed on the client IP and spent only by 401s, so token spraying has a ceiling and a working IdP never meets it.

- `scim-failure-record` is keyed on the credential a rejected request authenticated as, and bounds the failed `scim.request` audit events it can leave. Past it the event is dropped and the request is answered as usual.

The first two answer with SCIM's error body (`application/scim+json`, `status: "429"`) and `Retry-After`.

### Audit budgets

Three tiers bound the audit log rather than the API, so they ignore `RATE_LIMIT_ENABLED`. `audit-admin-denied` caps the `admin.access_denied` events one user can cause, on the admin server and the pass mint together, through `createAuditBudget` ([identity/audit/write.ts](../src/identity/audit/write.ts)): past it the request still gets its 403, and only the event is skipped. `audit-org-resource-denied` does the same for the `org_resource.access_denied` events of a member refused an org resource at use ([org/audit.ts](../src/org/audit.ts)). `audit-client-event` caps the app's client-reported events at the route, with a 429.

## How tiers map to buckets

The tier name is the limiter's `keyPrefix` ([rate-limit.ts:66](../src/middleware/rate-limit.ts)); `rate-limiter-flexible` stores rows under `<keyPrefix>:<key>`. Two load-bearing consequences:

- **One tier is one bucket, however many times it is mounted.** `proRateLimit` is built once ([index.ts:98](../src/index.ts)) and passed to six route groups, so a user's 100 per minute covers proxy, tinfoil, search and preview combined. The Better Auth mount's `createAuthPluginIpRateLimit` ([index.ts:110](../src/index.ts)) and the waitlist's `createAuthIpRateLimit` ([index.ts:222](../src/index.ts)) build two limiter objects that share one `auth:<ip>` bucket.
- **Different tiers never interfere.** Exhausting `inference` leaves `pro` untouched; `rate-limit.test.ts` pins it.

## The three ways to apply a tier

| Factory                                                                          | Bucket key           | Use for                                                                                         |
| -------------------------------------------------------------------------------- | -------------------- | ----------------------------------------------------------------------------------------------- |
| `createUserTierRateLimit` ([rate-limit.ts:129](../src/middleware/rate-limit.ts)) | `user:<id>`          | Authenticated routes. Reads the context the auth macro resolved, with no second `getSession()`. |
| `createIpTierRateLimit` ([rate-limit.ts:189](../src/middleware/rate-limit.ts))   | `ip:<addr>`          | Routes with no session yet. `createAuthIpRateLimit` is the `auth`-tier shorthand.               |
| `createRateLimitConsumer` ([rate-limit.ts:243](../src/middleware/rate-limit.ts)) | Whatever you compute | Keys that are neither session user nor IP. Returns a plain function, not a plugin.              |

Debug-transcript intake is the consumer case: the caller is another deployment with a client key, so the bucket is `client:<id>`, computable only after the handler resolves the key ([debug-transcripts-intake.ts:67](../src/api/debug-transcripts-intake.ts)). An IP-keyed limiter of the same tier wraps it too, so unknown callers burning 401s still hit a ceiling.

With `settings.rateLimitEnabled` false, the plugin factories return a bare `new Elysia()` and the consumer factory returns `null`; nothing downstream changes shape, because call sites treat both as optional.

Public integration OAuth ignores that switch. `index.ts` builds its limiter with `enabled: true` because it exchanges tokens without an app session.

## Placement rules that will bite you

### The user-keyed plugin must go inside `guard({ auth: true }, …)`

It reads `ctx.user`, populated by the auth macro's `resolve`. At app level the macro resolves _after_ `onBeforeHandle`, so the no-user branch returns without consuming a point ([rate-limit.ts:121](../src/middleware/rate-limit.ts)) and the route is silently unlimited. Call sites: [pro/routes.ts:17](../src/pro/routes.ts), [api/search.ts:37](../src/api/search.ts), and [inference/metered-route-guard.ts](../src/inference/metered-route-guard.ts), which `/v1/chat` and the hosted agent share; it uses a standalone `.guard({ auth: true })` and mounts the limiter after it, which is the same placement.

The skip branch is deliberate (such requests 401 anyway), but mounted is not enforcing. The WebSocket proxy mounts `proRateLimit` at plugin level ([proxy/ws.ts:260](../src/proxy/ws.ts)) yet authorises the session (bearer subprotocol or session cookie) inside `open()` ([proxy/ws.ts:336](../src/proxy/ws.ts)), so the handshake is not user-limited.

### Better Auth is mounted with `.all('/api/auth/*')`, not `.mount()`

`mount()` short-circuits the pipeline before `onBeforeHandle`, bypassing the IP limiter. The comment at [auth/elysia-plugin.ts:168](../src/auth/elysia-plugin.ts) records this so nobody "tidies" it back.

### IP resolution fails closed

- `extractClientIp` ([utils/request.ts](../src/utils/request.ts)) trusts a proxy header only when `TRUSTED_PROXY` names the edge (`cloudflare` → `CF-Connecting-IP`, `akamai` → `True-Client-IP`). A positive integer selects that many trusted hops from the right of `X-Forwarded-For`; use it only for a fixed chain with direct origin access blocked. Without explicit trust, forwarded headers are ignored.
- An unresolvable address shares a single `ip:unknown` bucket rather than skipping the limit ([rate-limit.ts:170](../src/middleware/rate-limit.ts)); identifiable clients keep their own.
- `getTrustedIpHeaders` feeds the same `TRUSTED_PROXY` value to Better Auth's `ipAddressHeaders`, so both limiters agree on the client. In hop-count mode, the auth handler overwrites an internal header with the selected address before Better Auth reads it; visitors cannot supply that value. It returns `undefined`, not `[]`, when no proxy is configured. `undefined` lets Better Auth fall back to `x-forwarded-for`. With `[]` it finds no IP, so every client shares one bucket per path.

## Response contract

| Outcome          | Status    | Headers                                                                                      | Body                                                        |
| ---------------- | --------- | -------------------------------------------------------------------------------------------- | ----------------------------------------------------------- |
| Passes a limiter | unchanged | `RateLimit-Limit`, `RateLimit-Remaining`, `RateLimit-Reset` (seconds until the window rolls) | unchanged                                                   |
| Rejected         | `429`     | the above with `RateLimit-Remaining: 0`, plus `Retry-After`                                  | `{ "error": "Too many requests. Please try again later." }` |

See [rate-limit.ts:73](../src/middleware/rate-limit.ts) and [rate-limit.ts:85](../src/middleware/rate-limit.ts).

**Browsers cannot read those headers cross-origin.** None are in `defaultCorsExposeHeaders` ([config/settings.ts:15](../src/config/settings.ts)); adding them via `CORS_EXPOSE_HEADERS` replaces the default list rather than appending, so carry the existing values across. [AGENTS.md](../../AGENTS.md) explains why the expose list is explicit while the allowed-request-header list is not.

**Not every backend `429` is this limiter.** Managed inference returns `429` with `{ "error": { "code": "INFERENCE_QUOTA_EXCEEDED", "window": … } }` from [inference/usage-responses.ts](../src/inference/usage-responses.ts) when a rolling spend quota or the member's monthly usage limit (`"window": "month"`) is exhausted. It returns `INFERENCE_REQUEST_IN_PROGRESS` when a request does not fit beside the user's requests still running. That body shape is how the client tells a usage ledger from a request counter.

## Storage

Counters live in `rate_limits` ([db/rate-limit-schema.ts](../src/db/rate-limit-schema.ts), created by `backend/drizzle/0008_known_shockwave.sql`): a `key` primary key, a `points` counter, an indexed `expire` timestamp. `rate-limiter-flexible`'s Drizzle adapter dictates that shape, so do not reshape it. The limiter sweeps expired rows itself (`clearExpiredByTimeout: true`); no cron.

## Better Auth has a second, weaker limiter

Better Auth rate-limits on top of the `auth`-tier IP plugin: 60-second window, 10 requests, `/get-session` relaxed to 30 per second ([auth/auth.ts:312](../src/auth/auth.ts)). That `/get-session` rule is the only limit on session checks: `createAuthPluginIpRateLimit` exempts them from the `auth` tier, because the app checks its session on every boot, reconnect and cross-tab session change, and visitors sharing one IP would otherwise exhaust 10 per minute between them. Only `GET` is exempt; any other method still draws from `auth`. Better Auth's limiter shares only the `RATE_LIMIT_ENABLED` switch and is **in-memory**, so each instance counts separately and the DB-backed `auth` tier is what holds across replicas for every other auth route. Without `TRUSTED_PROXY`, get-session's only limit is this per-instance limiter, which reads the forgeable `X-Forwarded-For`. The API's ALTCHA proof-of-work captcha (`CAPTCHA_PROVIDER=altcha`) is the cross-replica control on anonymous sign-in, with replay records shared in Postgres. It works end to end once the app is built with `VITE_CAPTCHA_PROVIDER=altcha`.

Better Auth's limiter skips three paths. Anonymous sign-in is left to the `anonymous-sign-in` and `anonymous-sign-in-global` tiers, and `/device/token` to `device-token`. Better Auth restarts a count only a full window after the last request it allowed, so a client that keeps polling, like the CLI asking every 5 seconds whether its login was approved, is refused as soon as it reaches the limit, whatever the limit is. The approval page's `/device` lookup is limited only by the `auth` tier. The device plugin's own rule for it (5 requests per IP, with a window as long as `DEVICE_AUTH_EXPIRES_IN`) locked a user who re-ran the CLI login a few times out of the approval page for 30 minutes at the default. Without that rule, a caller can look up 10 codes per minute per IP, counted across all instances. A signed-out caller learns only whether a code exists and what state it is in. A signed-in caller, anonymous ones included, also claims the pending code it names, and only the claiming account can approve or deny it. User codes are 8 characters from a 32-character alphabet, about 10^12 possibilities, so guessing a live one at that rate is not practical.

## Adding a limit to a new route

Pick an existing tier before inventing one; a new tier is a new bucket namespace and a new number to justify.

| Route shape                                          | Use                                                             |
| ---------------------------------------------------- | --------------------------------------------------------------- |
| Authenticated, spends money or calls a paid upstream | `pro`, mounted inside the auth guard                            |
| Unauthenticated, can send email or create an account | `auth`, via `createAuthIpRateLimit`                             |
| Caller is neither a session user nor usefully an IP  | `createRateLimitConsumer` with a key you compute in the handler |

A genuinely new tier goes in the `RateLimitTier` union and `tierConfigs` (`satisfies Record<RateLimitTier, RateLimitTierConfig>` makes a missing config a type error), plus the table above and the operator table in [docs/self-hosting/configuration.md](../../docs/self-hosting/configuration.md#rate-limiting).

## Testing

Rate limiting is forced **off** for the whole backend suite (`test-setup.ts` sets `RATE_LIMIT_ENABLED=false`): `RateLimiterDrizzle` issues its own transactions, which bypass PGlite's transaction isolation and break per-test cleanup. A test that wants it constructs the middleware with `{ enabled: true }`, as [rate-limit.test.ts](../src/middleware/rate-limit.test.ts) does, and runs against the shared _isolated_ test database rather than the singleton for the same nested-transaction reason (see the comment on its `beforeAll`).

Integration OAuth routes remain limited through `createApp` even in the suite. Tests exercising those limits use an isolated database and clear `rate_limits` between cases.
