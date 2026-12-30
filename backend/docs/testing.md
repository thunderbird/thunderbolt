# Backend Testing Guide

Backend tests run on `bun:test`, `Elysia`, and `PGlite` (in-memory PostgreSQL).

## Overview

Tests that touch the database run against PGlite, passed in by **dependency
injection**. `mock.module` leaks across test files in Bun, so every external
seam (DNS, Exa, the upstream WebSocket constructor, the waitlist email service)
is injected instead. A pure unit test needs no database and should not open a
transaction.

- One PGlite instance is reused across all tests (keeps WASM loaded).
- Migrations run once during test preload.
- Tests that call `createTestDb()` run inside a transaction rolled back in `afterEach`.
- Global `fetch` is mocked to prevent accidental network calls.

PGlite initializes in preload, so these suites run in tens of milliseconds per test. The two segregated WebSocket suites are the exception (see [Running Tests](#running-tests)).

## Key Components

### 1. Test Setup (`src/test-utils/test-setup.ts`)

Preloaded via `bunfig.toml` before any tests run. It:

- Pins these environment variables, among others, before anything imports `@/config/settings` or `@/db/client`:
  - `DATABASE_DRIVER=postgres` and a `DATABASE_URL` pointing at an unused local port. Importing `createApp` creates the PostgreSQL client in `db/client.ts`. It connects only on the first query, so an accidental query fails without touching a developer's database.
  - `RATE_LIMIT_ENABLED=false`, because `RateLimiterDrizzle` issues its own queries that bypass PGlite transaction isolation and break rollback cleanup. Every limiter factory returns a bare `new Elysia()` when disabled (`src/middleware/rate-limit.ts`), so nothing built through `createApp` throttles except the integration OAuth routes, which `index.ts` forces on. A test that requests those through `createApp` needs `getSharedIsolatedTestDb()`. The limiters are tested directly in `src/middleware/rate-limit.test.ts`, which passes `{ enabled: true }` and uses the same isolated database.
  - `BETTER_AUTH_SECRET` to a fixed value, so `signTestToken()` produces signatures the real auth stack accepts.
- Initializes PGlite and runs migrations (the slow part).
- Mocks `globalThis.fetch` to throw if tests call it without DI. The original is stashed on `globalThis.__originalFetch` for tests that opt in.
- Registers a global `afterAll` closing the shared PGlite instance and the shared isolated instance. PGlite 0.4.x leaves WASM worker threads open without an explicit `close()`, crashing Bun with exit code 99 under `--rerun-each`.

### 2. Choosing a database harness (`src/test-utils/db.ts`)

| Helper                      | What you get                                                | Use when                                                                                                  | Cleanup                                                             |
| --------------------------- | ----------------------------------------------------------- | --------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------- |
| `createTestDb()`            | The shared PGlite instance inside a `BEGIN`/`ROLLBACK`      | Default. Anything driven through `app.handle(...)`.                                                       | `cleanup()` in `afterEach`, or isolation is lost                    |
| `getSharedIsolatedTestDb()` | One shared isolated PGlite (own connection, committed rows) | Suites that cannot use the singleton: real `.listen()` servers, transactions that set an isolation level. | None; global `afterAll` owns it                                     |
| `createIsolatedTestDb()`    | A brand-new PGlite with its own WASM runtime                | Only when a suite genuinely needs its own instance.                                                       | `await close()` in `afterAll`, or Bun exits 99 under `--rerun-each` |

`createTestDb()` returns `client`, `db` and a `cleanup()` that rolls back the transaction. The isolated helpers return an `IsolatedTestDb` with `client`, `db` and `close()`. They copy the database after the preload runs the migrations, before any test writes to it.

The shared singleton sits mid-`BEGIN`/`ROLLBACK` and serializes every test file through one WASM mutex, so a real `.listen()` server's read can block behind another test's open transaction. A `db.transaction()` call inside a test runs as a savepoint of the test's transaction, one call at a time, so its rows still roll back (`nestTransactions` in `db.ts`). Without that, its `COMMIT` would end the test's transaction. A transaction that sets an isolation level or access mode, like the usage report's, cannot run on the singleton. `getSharedIsolatedTestDb()` is shared rather than per-suite because a `new PGlite()` per `describe`, times the `--rerun-each` passes, accumulated WASM workers on CI until `new PGlite()` hung. Its rows commit, so **callers must use unique rows or clear the tables they own between tests**.

### 3. Dependency Injection

`createApp` takes one optional `AppDeps` bag ([`src/types.ts`](../src/types.ts)) and resolves defaults internally. Every field is optional:

| Field                   | Injected instead of                                                                               |
| ----------------------- | ------------------------------------------------------------------------------------------------- |
| `database`              | the default client from `db/client.ts`, which connects on its first query                         |
| `fetchFn`               | `globalThis.fetch`, which throws in tests unless explicitly restored                              |
| `auth`                  | the real Better Auth instance (see `src/test-utils/mock-auth.ts`)                                 |
| `waitlistEmailService`  | Resend sends from the waitlist routes                                                             |
| `otpCooldownMs`         | the 15-second wait between sign-in codes for one address. Pass `0` to disable it                  |
| `upstreamWsFactory`     | `globalThis.WebSocket` for the proxy's WS relay, keeping traffic in-process                       |
| `proxyObservability`    | the Pino-backed recorder (proxy events deliberately skip PostHog)                                 |
| `dnsLookup`             | `dns.promises.lookup` in the SSRF validator                                                       |
| `searchExaClient`       | the Exa client the `/search` route builds from the stored Exa connection                          |
| `deploymentConnections` | the deployment connection reader over `database` (see `src/test-utils/deployment-connections.ts`) |

`dnsLookup` and `searchExaClient` are injectable so tests never reach for `mock.module('node:dns')` or `mock.module('exa-js')`, which leak across files. Provider keys come from deployment connections, not the env: pass `connectionsFrom({ … })` as `deploymentConnections`, or seed a row with `seedDeploymentConnection` and let the default reader find it.

Route creators take an options object rather than positional dependencies (see `createWaitlistRoutes` in [`src/waitlist/routes.ts`](../src/waitlist/routes.ts)).

### 4. Writing a Test

```typescript
import { describe, it, expect, beforeEach, afterEach } from 'bun:test'
import { createTestDb } from '@/test-utils/db'
import { createApp } from '@/index'

describe('My API', () => {
  let app: Awaited<ReturnType<typeof createApp>>
  let db: Awaited<ReturnType<typeof createTestDb>>['db']
  let cleanup: () => Promise<void>

  beforeEach(async () => {
    const testEnv = await createTestDb()
    db = testEnv.db
    cleanup = testEnv.cleanup
    app = await createApp({ database: db })
  })

  afterEach(async () => {
    await cleanup()
  })

  it('works', async () => {
    const res = await app.handle(new Request('http://localhost/v1/my-endpoint'))
    expect(res.status).toBe(200)
  })
})
```

**If you call `createTestDb()`, call `cleanup()` in `afterEach`** to roll back
its transaction. Do not call it just to open one.

## Mocking External Services

Inject a mock `fetchFn`; calling `fetch` without DI throws a clear error.

```typescript
const mockFetch = async (input: RequestInfo | URL) => new Response(JSON.stringify({ data: 'mocked' }), { status: 200 })

app = await createApp({ fetchFn: mockFetch, database: db })
```

## Test helpers

Beyond `test-setup.ts` and `db.ts`, `src/test-utils/` holds:

| File                 | Exports                                                                                                                                                                                                                                                                                                                                                                   |
| -------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `mock-auth.ts`       | `mockAuth` (always a `test-user` session), `mockAuthUnauthenticated` (always `null`), `createMockAuth(id, isAnonymous?)`, `createThrowingAuth(error)`, `createGatedAuth(id, gate)` (a bearer lookup held until `gate` settles, for WebSocket auth races; a rejected `gate` makes the lookup throw). Pass any as `createApp({ auth })`.                                    |
| `auth-token.ts`      | `signTestToken(token)` HMACs a bearer the way Better Auth does, using `betterAuthTestSecret` (the value the preload pins into `BETTER_AUTH_SECRET`).                                                                                                                                                                                                                      |
| `otp-challenge.ts`   | `createTestChallenge(db, email)` inserts the challenge row `auth.api.signInEmailOTP` requires.                                                                                                                                                                                                                                                                            |
| `session-cookie.ts`  | `createSessionCookie(auth, db)` signs a fresh approved user in through email OTP and returns the `Cookie` header value, for tests that call a session-guarded Better Auth endpoint over HTTP.                                                                                                                                                                             |
| `cli-device.ts`      | `registerCliDevice(app, signedToken, deviceId, options)` issues `PUT /v1/account/devices/cli`. Pass `appVersion: null` to omit `X-App-Version` and exercise the version gate.                                                                                                                                                                                             |
| `settings.ts`        | `createTestSettings(overrides)` builds a full `Settings` object for code taking settings directly rather than through `getSettings()`.                                                                                                                                                                                                                                    |
| `posthog.ts`         | `isPosthogRequest(url)` filters analytics traffic out of a mock fetch handler's captured calls.                                                                                                                                                                                                                                                                           |
| `console-spies.ts`   | `setupConsoleSpy()` in `beforeAll`, `restore()` in `afterAll`, for suites that intentionally log.                                                                                                                                                                                                                                                                         |
| `fake-mcp-server.ts` | `startFakeMcpServer(tools, options)` serves MCP over Streamable HTTP on loopback, records each request and can fail, redirect, page forever, hold or never answer a request (`stallOn`, which also takes the session `DELETE`), or answer a call with a JSON-RPC error or a raw result.                                                                                   |
| `real-fetch.ts`      | `realFetch`, the unstubbed fetch, for a test that talks to a server it started.                                                                                                                                                                                                                                                                                           |
| `e2e.ts`             | `createTestApp()` (fresh DB, approved waitlist user, real OTP sign-in, bearer token; `authHeaders(bearerToken)` wraps it), `e2eDnsLookup` (deterministic resolver where `private.test` is private and everything else public, so SSRF paths are testable), `createTestUpstream`/`createUpstreamRouter` for routing the proxy's pinned-IP requests to in-process handlers. |

Pass `database` to `createTestApp()` when the suite binds a real `.listen()` server: the caller then owns that instance's lifecycle and the returned `cleanup` is a no-op.

`e2e.ts` also exports `pingRoundTrip(ws)`, which resolves once the server has run the synchronous part of its message handler, up to the first `await`, for every frame the client sent before it. Use it instead of a sleep when a test must know a frame has been received, as the WebSocket auth-race tests do with `createGatedAuth`.

## Testing settings-dependent code

`getSettings()` memoizes per process ([`src/config/settings.ts`](../src/config/settings.ts)), so mutating `process.env` mid-suite has no effect on its own. Save, set, clear, and restore in both hooks. Restoring matters because tests run `--randomize` and share the process.

```typescript
import { clearSettingsCache } from '@/config/settings'

let savedWaitlistDomains: string | undefined

beforeEach(async () => {
  savedWaitlistDomains = process.env.WAITLIST_AUTO_APPROVE_DOMAINS
  process.env.WAITLIST_AUTO_APPROVE_DOMAINS = 'mozilla.org'
  clearSettingsCache()
  // ...create the app after this point
})

afterEach(async () => {
  if (savedWaitlistDomains !== undefined) {
    process.env.WAITLIST_AUTO_APPROVE_DOMAINS = savedWaitlistDomains
  } else {
    delete process.env.WAITLIST_AUTO_APPROVE_DOMAINS
  }
  clearSettingsCache()
})
```

## Running Tests

From the repo root:

```bash
# Backend suite, 5s per-test timeout, randomized order
bun run test:backend

# Only the WebSocket and Haystack suites
bun run test:backend:ws

# Five runs including WebSocket and Haystack, with the local 5s timeout
bun run test:backend:5x

# A single file
(cd backend && bun test src/waitlist/routes.test.ts --timeout 5000)
```

Avoid bare `bun test` at the repo root. It can pick up suites with their own setup. Use the scoped commands above.

### In CI

On pull requests, [`backend-tests`](../../.github/workflows/ci.yml) runs the suite once and repeats the changed test files five times. On `main`, five runners each run the full suite in a random order. Release version bumps skip CI.

When a PR changes at least two backend test files, Bun splits the repeats between two processes on the same runner. Each file runs five times in one process. The step waits for both processes and fails if either fails. Each process prints its seed before the tests start. Filter the log for `[1/2]` or `[2/2]` to follow one process.

Bun defaults to five seconds per test. CI passes `--timeout 3600000` so the ten-minute limit on each step takes effect first. Setting `--timeout 0` can hang async tests.

The `backend-checks` job runs `src/proxy/ws-e2e.test.ts` and `src/haystack/routes.test.ts` separately. Bun can delay or drop WebSocket events when the client and server share a busy process. Keep new WebSocket E2E tests in those files. CI allows up to five attempts and fails if all five fail.

To reproduce the first pass, replace `12345` with the seed at the end of that step. This command uses the development stack's PostgreSQL instance. Without `TEST_POSTGRES_URL`, Bun skips the PostgreSQL suites and the same seed gives a different order.

```bash
(
  cd backend &&
  TEST_POSTGRES_URL=postgresql://postgres:postgres@localhost:${POSTGRES_PORT:-5433}/postgres \
    bun test --timeout 3600000 --randomize --seed=12345 \
    $(find src \( -name '*.test.ts' -o -name '*.test.tsx' \) -not -path '*proxy/ws-e2e.test.ts' -not -path '*haystack/routes.test.ts')
)
```

To repeat the backend tests changed in your branch, run this from the repository root. The script compares committed files with the branch point and picks a fresh seed for each process.

```bash
TEST_POSTGRES_URL=postgresql://postgres:postgres@localhost:${POSTGRES_PORT:-5433}/postgres \
  RERUN_BASE="$(git merge-base origin/main HEAD)" bun scripts/rerun-changed-tests.ts backend
```
