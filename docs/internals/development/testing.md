# Testing

## Running Tests

```sh
# Run frontend tests (src/ + admin/ + shared/ non-agent-core tests + selected scripts and .github script tests)
bun run test

# Run only the admin screens' tests (admin/, preloaded by admin/bunfig.toml)
bun run test:admin

# Run the isolated shared/agent-core module's unit tests (NOT part of `bun run test`)
bun run test:agent-core

# Build and check the production agent chunk in Chromium and WebKit (no backend/auth required)
bun run browsers:install
bunx playwright install webkit
bun run test:agent-core:browser

# Run frontend tests in watch mode (src/ only)
bun run test:watch

# Run website tests and type checks (separate workspace)
(cd web && bun run test && bun run typecheck)

# Run demo recording/export tests (Python dependencies and FFmpeg required)
DEMO_PYTHON=/path/to/video-env/bin/python bun run test:demo-videos

# Run backend tests
bun run test:backend

# Run backend tests in watch mode
bun run test:backend:watch

# Run end-to-end tests (Playwright)
bun run e2e
bun run e2e:headed   # with a visible browser

# Run the app's nginx test in a container (needs a local Docker, see "Frontend HTTP serving")
bun run test:docker

# Run the Helm chart tests (needs Helm and the helm-unittest plugin, see "Helm chart tests")
helm unittest deploy/k8s

# Run SSO and SCIM against real Keycloak realms (local only, see keycloak-validation.md)
bun run test:keycloak

# Load-test an initial SCIM sync of 5,000 users (local only, needs TEST_POSTGRES_URL)
bun run test:scim-load
```

**Never run `bun test` from the project root.** [`bunfig.toml`](../../../bunfig.toml)'s `pathIgnorePatterns = ["backend/**", "e2e/**"]` keeps root discovery off the backend suite and the Playwright specs, but is a silent no-op on Bun below 1.3.11, and a root run has no per-test timeout, no `--randomize`, and walks `shared/agent-core/` (own runner).

`bun run test` is `bun test --cwd=src` plus explicit paths: `shared/*.test.ts`, `shared/sync/`, `shared/defaults/`, `shared/i18n/`, `scripts/create-release.test.ts`, `scripts/release-workflows.test.ts`, `scripts/preview-workflows.test.ts`, `scripts/chrome.test.ts`, `scripts/install-chrome.test.ts`, `scripts/check-e2e-specs-collected.test.ts`, `scripts/notify-on-failure.test.ts`, `scripts/sanitize-nightly-artifacts.test.ts`, `scripts/copy-powersync-assets.test.ts`, `deploy/docker/backend-image.test.ts`, and selected `.github/scripts/*.test.*`. They must be explicit: `shared/` is outside `--cwd=src`, and Bun skips hidden dirs. `bun test --cwd=e2e db-diagnostic.test.ts fake-provider.test.ts helpers.test.ts` runs as a separate step, because root `bunfig.toml` excludes `e2e/**` from discovery and Playwright collects only `*.spec.ts`.

### AWS deployment routing

`cd deploy/pulumi && bun run test && bun run typecheck` checks the Pulumi stack with mocked cloud resources; it does not deploy anything or need AWS credentials. CI runs this suite when `deploy/pulumi/**` changes. The ALB test verifies marketing stays separate from API hosts, including the retired contact path, and checks path-based fallback. The root suite's release-workflow checks ensure preview marketing images do not send inquiries to the AI backend.

### Website and demo tooling

The public site has its own dependencies, DOM test setup, and commands in `web/`:
`bun run test`, `bun run test:coverage`, `bun run typecheck`, and `bun run build`.
These tests are intentionally outside the app's root suite. `web.yml` runs them for website changes.
The `demo-videos.yml` workflow separately installs FFmpeg and the skill's Python requirements,
then runs `bun run test:demo-videos`; see the [editing guide](../../../.agents/skills/thunder-demo-videos/references/editing.md#helper-checks).

### Browser security updates

All Chrome-based tests use Google’s current **Chrome for Testing Stable**, downloaded separately from
Playwright with `bun run browsers:install`. Run it after setting up a checkout and regularly before browser
work. CI refreshes Stable on every run, including after restoring a cache. Installing Playwright alone, or
running `playwright install chromium`, does not refresh this browser. `bun run browsers:install` also installs
Playwright's own FFmpeg, which Playwright needs to record video in Chrome. On Linux, `--with-deps` also installs
the system libraries Playwright lists for its own Chromium. We install with `@puppeteer/browsers` because
Playwright's `channel: 'chrome'` launches the system Google Chrome, and `playwright install chrome` replaces
that installation on macOS and Linux. Its Linux installer also does not support Arm64.

The Stable alias lives under the Playwright browser cache (`stable-chrome/`) and is resolved locally when
launching tests. An absent installation fails rather than silently falling back to Playwright’s pinned Chromium.
`PLAYWRIGHT_BROWSERS_PATH` supports a shared cache across OS users. Only the user who installs into it should
be able to write to it, because every other user runs the browsers it holds. Firefox and WebKit still use the
builds paired with Playwright and must be updated with Playwright.

The QA MCP servers use this same build. GitHub Actions receives its executable path from the installer;
for local QA, export it again after each `browsers:install`, because the path names one Chrome build:

```sh
export THUNDERBOLT_CHROME_EXECUTABLE="$(bun scripts/chrome.ts)"
```

Chrome for Testing has no personal Chrome profile and no automatic updater. Refresh it with the command
above; updating your regular Chrome does not update test browsers. Old caches can be removed after all active
checkouts use this configuration; an old checkout can otherwise reinstall its old browser.

### `shared/agent-core`

The app's in-browser adapter around the npm `@earendil-works/pi-agent-core` package, not that package itself. Its nested unit tests sit outside frontend discovery, so they are intentionally **not** in `bun run test`.

- `bun run test:agent-core` (or `test:agent-core:5x` for the stability gate) runs the unit tests. CI's `agent-core` job in [`ci.yml`](../../../.github/workflows/ci.yml) runs the 5x gate and browser check when the module, dependencies, build configuration, browser check, or workflow changes.
- The CLI imports the npm Pi package directly, plus the OpenAI-compatible and confidential-model builders from `shared/agent-core`. Its integration coverage stays in the CLI suite.

`test:agent-core:browser` builds into a temp directory, imports the emitted chunk in both engines (with and without native iterator helpers), runs two turns through the OpenRouter, Thunderbolt and confidential-model harness paths on injected SSE responses, then checks OPFS data survives reload. It is a dependency/runtime regression check, not authenticated-provider or native-device coverage.

- Run it on macOS, as CI does: Playwright's Linux WebKit build lacks the storage API for OPFS.
- Each case uses a fresh persistent profile; WebKit's ephemeral contexts reject OPFS.
- `BROWSER_TEST_DIST=/absolute/path/to/build` checks an existing build, untouched, cleaning up its own profiles.

### `vite.config.test.ts`

[`vite.config.test.ts`](../../../vite.config.test.ts) is the other suite no script or workflow runs. It asserts [`vite.config.ts`](../../../vite.config.ts) keeps `server.fs.strict` and the explicit `@fs` allowlist, the guard against serving backend source and config over `/@fs`. Run `bun test vite.config.test.ts` by hand whenever you touch `server.fs`.

## Testing Guidelines

- **Prefer dependency injection over mocking**, which pollutes other tests. Inject an httpClient or fetch rather than mocking the network module.
  - ✅ `export const checkInbox = async (params, httpClient: HttpClient = http) => { ... httpClient.get(...) }`, with `HttpClient` and `http` from [`src/lib/http.ts`](../../../src/lib/http.ts). In a component, take the client from `useHttpClient()` ([`src/contexts/http-client-context.tsx`](../../../src/contexts/http-client-context.tsx)).
  - ❌ `mock.module('@/lib/http', () => ({ ... }))`

- **Fake timers are installed and cleaned up per test.** Advance them with `getClock()` (see [Timer Management](#timer-management)).
- **Suppress expected console errors** with `spyOn(console, 'error').mockImplementation(() => {})` in `beforeAll`.
- **Always unit-test logic, branching, and algorithms.** Tests for component interactions (clicking, typing) are optional, often better covered by [End-to-End Tests](#end-to-end-tests).
- **Extract hooks** so display logic stays separate from side effects and state. Bundle many `useState`s into one state hook: logic becomes testable and snapshots only check output.

## Timer Management

```typescript
import { getClock } from '@/testing-library'

// Wait for specific time (e.g., debounce)
await act(async () => {
  await getClock().tickAsync(300)
})

// Or settle all pending timers
await act(async () => {
  await getClock().runAllAsync()
})
```

## ⚠️ CRITICAL: Avoid `mock.module()` for Shared Modules

**Bun's `mock.module()` creates global, persistent mocks that leak across test files.** The #1 cause of tests that pass alone but fail together in CI.

### The Problem

Mocking a shared module such as `@/hooks/use-settings` or `@/components/ui/dialog` affects ALL test files in the same worker.

```ts
// ❌ BAD: This mock will leak to other test files!
mock.module('@/hooks/use-settings', () => ({
  useSettings: () => ({ cloudUrl: { value: 'http://test' } }),
}))
```

Another file importing `useSettings` and expecting `preferredName` or `locationName` crashes with:

- `TypeError: undefined is not an object (evaluating 'locationName.value')`
- `SyntaxError: Export named 'DialogFooter' not found in module`

### The Solution

Real implementations, with a test database:

```ts
// ✅ GOOD: Use real implementations with test database
import { setupTestDatabase, teardownTestDatabase, resetTestDatabase } from '@/dal/test-utils'
import { createTestProvider } from '@/test-utils/test-provider'

beforeAll(async () => {
  await setupTestDatabase()
})

afterAll(async () => {
  await teardownTestDatabase()
})

afterEach(async () => {
  await resetTestDatabase()
})

const renderComponent = () => {
  return render(<MyComponent />, {
    wrapper: createTestProvider(),
  })
}
```

### When You Must Mock

Only external APIs (auth, third-party), browser APIs missing in the test environment (`window.location.reload`), and React Router hooks when testing navigation.

```ts
// ✅ OK: Mocking external auth API
mock.module('@/lib/auth-client', () => ({
  authClient: {
    signIn: { magicLink: mock() },
  },
}))

// ✅ OK: Mocking React Router
mock.module('react-router', () => ({
  useNavigate: () => mockNavigate,
  useSearchParams: () => [mockSearchParams],
}))
```

### If You Absolutely Must Mock a Shared Module

Include **ALL exports**, or you break other tests:

```ts
// If you must mock Dialog, include EVERY export
mock.module('@/components/ui/dialog', () => ({
  Dialog: ({ children, open }) => (open ? <div>{children}</div> : null),
  DialogClose: ({ children }) => <button>{children}</button>,
  DialogContent: ({ children }) => <div>{children}</div>,
  DialogDescription: ({ children }) => <p>{children}</p>,
  DialogFooter: ({ children }) => <div>{children}</div>,  // Don't forget this!
  DialogHeader: ({ children }) => <div>{children}</div>,
  DialogOverlay: ({ children }) => <div>{children}</div>,
  DialogPortal: ({ children }) => <div>{children}</div>,
  DialogTitle: ({ children }) => <h2>{children}</h2>,
  DialogTrigger: ({ children }) => <button>{children}</button>,
}))
```

## Helpers You Already Have

Check [`src/test-utils/`](../../../src/test-utils) first; most cases that tempt people into a global mock have a scoped helper.

| Module                                    | Entry points                                                                                      | Use it for                                                                                               |
| ----------------------------------------- | ------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------- |
| `@/dal/test-utils`                        | `setupTestDatabase`, `teardownTestDatabase`, `resetTestDatabase`                                  | A real database behind the DAL, so hooks and queries run unmocked                                        |
| `@/test-utils/test-provider`              | `createTestProvider`, `createTestProviderWithCache`                                               | The whole provider stack (database, PowerSync mock, React Query, HTTP client) as a `render` wrapper      |
| `@/test-utils/powersync-mock`             | `PowerSyncMockProvider`, `createPowerSyncMockWithReactivity`                                      | PowerSync context without a database, plus a reactivity mock that replays table updates                  |
| `@/test-utils/powersync-reactivity-test`  | `renderWithReactivity`, `waitForElement`                                                          | Rendering against that reactivity mock; `waitForElement` polls the fake clock instead of `waitFor`       |
| `@/test-utils/powersync-query-plan`       | `getPowerSyncQueryPlan`, `getTableReads`                                                          | Asserting a DAL query reads synced tables through an index, not a full JSON-view scan                    |
| `@/test-utils/react-query`                | `createQueryTestWrapper`, `createQueryTestWrapperWithCache`                                       | Hooks that only need a `QueryClient` (plus PowerSync/database when available)                            |
| `@/test-utils/http-client`                | `createMockHttpClient`, `mockLocationData`                                                        | An `HttpClient` that answers with canned data; inject it instead of mocking `@/lib/http`                 |
| `@/test-utils/http-client-spy`            | `createSpyHttpClient`, `jsonResponse`                                                             | Asserting on the requests a caller makes                                                                 |
| `@/test-utils/http`                       | `stubJsonResponse`                                                                                | A genuine `ResponsePromise` for `spyOn(http, 'get').mockReturnValue(...)`                                |
| `@/test-utils/proxy-fetch`                | `mockProxyFetch`                                                                                  | A no-op `FetchFn` with the full shape, so no `as unknown as FetchFn` cast is needed                      |
| `@/test-utils/auth-client`                | `createMockAuthClient`                                                                            | A Better Auth client stand-in                                                                            |
| `@/test-utils/oauth`                      | `mockOAuthTokens`, `mockUserInfo`, `mockOAuthSuccess`, `cleanupSessionStorage`                    | OAuth callback fixtures and their session-storage cleanup                                                |
| `@/test-utils/framer-motion-mock`         | `registerFramerMotionMock`, `animateSpy`                                                          | The one sanctioned global `framer-motion` stub; it covers every symbol so concurrent files can't collide |
| `@/test-utils/mock-intersection-observer` | `mockIntersectionObserver`                                                                        | Components gated on visibility; happy-dom's stub never fires                                             |
| `@/test-utils/mock-virtua-measurement`    | `mockVirtuaMeasurement`                                                                           | `virtua` lists, which mount nothing when every element measures 0px                                      |
| `@/test-utils/viewport`                   | `setViewport`, `forceMobileViewport`, `restoreViewport`, `desktopWidth`, `mobileWidth`            | Exercising the mobile/desktop branch of a responsive component                                           |
| `@/test-utils/console-spies`              | `setupConsoleSpy`                                                                                 | Silencing expected console output, with a `restore()` for `afterAll`                                     |
| `@/test-utils/fake-timers`                | `installFakeTimers`                                                                               | What the preload calls; in a test use `getClock()` rather than installing your own                       |
| `@/test-utils/chat-store-mocks`           | `createMockModel`, `createMockChatThread`, `createMockChatInstance`, `hydrateStore`, `resetStore` | Chat-store fixtures and a seeded/reset store                                                             |
| `@/test-utils/create-request-probe`       | `CreateRequestProbe`                                                                              | Asserting a quick-create entry point opened a surface without changing routes                            |
| `@/test-utils/xlsx-workbook`              | `workbook`                                                                                        | A real `.xlsx` for the real sheet reader, instead of mocking `read-excel-file`                           |

### What Runs Before Your Test

[`src/bunfig.toml`](../../../src/bunfig.toml) preloads [`happydom.ts`](../../../happydom.ts) and [`src/testing-library.ts`](../../../src/testing-library.ts) before every frontend test:

- `happydom.ts`: happy-dom globally, plus a Web Streams polyfill.
- `src/testing-library.ts`: identity implementations of `@lingui/react/macro` and `@lingui/core/macro` that render the English source, so `getByText` works with no `I18nProvider`. It also stubs the compiled `.po` catalog, which bun cannot load.
- `web-haptics/react` and `posthog-js` are mocked there already. Don't re-mock them in a test file.
- Fake timers are installed and cleaned up per test; `getClock()` is exported from `@/testing-library`.

## End-to-End Tests

The Playwright suite in [`e2e/`](../../../e2e) covers what a unit test cannot: browser storage, redirects and Better Auth callbacks. See [Current Specs](#current-specs) for coverage.

### Projects

[`playwright.config.ts`](../../../playwright.config.ts) splits the suite into seven projects, and **a spec's filename decides which one it joins**, along with its servers and `baseURL`. Run one with `bunx playwright test --project=oidc`.

| Project            | `testMatch`                             | `baseURL`               | Backing servers                                                  |
| ------------------ | --------------------------------------- | ----------------------- | ---------------------------------------------------------------- |
| `consumer`         | `/consumer-.*\.spec\.ts$/`              | `http://localhost:1424` | Email-code frontend + backend, fake model provider               |
| `oidc`             | `/(?:oidc\|acp-\|proxy-).*\.spec\.ts$/` | `http://localhost:1421` | OIDC frontend + backend, mock OIDC IdP                           |
| `saml`             | `/saml.*\.spec\.ts$/`                   | `http://localhost:1422` | SAML frontend + backend, mock SAML IdP                           |
| `min-version-gate` | `/min-version-gate\.spec\.ts$/`         | `http://localhost:1421` | Both the ungated OIDC pair and the gated pair on 1423/8004       |
| `admin`            | `/\/admin-[^/]*\.spec\.ts$/`            | `http://localhost:1427` | Admin frontend + backend, two login-hint IdPs, fake provider     |
| `admin-narrow`     | the same                                | `http://localhost:1427` | The same, in a 400 x 860 viewport                                |
| `admin-policies`   | `/\/admin-[^/]*\.policies\.spec\.ts$/`  | `http://localhost:1427` | The admin stack, run alone after the other admin specs, serially |
| `artifact`         | `/\/artifact-[^/]*\.spec\.ts$/`         | none                    | Playwright serves the host page at `https://artifact-host.test/` |

Each anchor records a breakage:

- `.spec.ts$` stops the non-spec files under `e2e/` (`helpers.ts`, `mock-saml-idp.ts`, `saml-test-certs.ts`) being collected as tests. A bare `/saml/` matched them and broke `playwright test --list` with "test file should not import test file".
- The `artifact` pattern requires a leading `/` and forbids `/` inside the name, so it matches the _filename_, not a worktree directory containing `artifact-`.
- Every other project ignores `admin-*.spec.ts` (`testIgnore`), so an admin spec runs only in `admin` and `admin-narrow`: once at desktop width and once at phone width.
- A spec that changes an org-wide policy is named `admin-<area>.policies.spec.ts`. `admin` and `admin-narrow` ignore it, and only `admin-policies` runs it, one test at a time. The project exists only when asked for, with `E2E_POLICIES=true` or by naming it (`bunx playwright test --project=admin-policies`), so a plain full run leaves it out and turning a policy off never breaks an admin spec running beside it. Run it in its own invocation once the other admin specs are done. CI's last shard runs it once, after the sharded run, with `E2E_POLICIES=true`; `e2e:check-collected` loads the config both ways.
- `min-version-gate` points `baseURL` at the **ungated** frontend on 1421 so `loginViaOidc` drives the run-normally, runtime-flip and header-coverage scenarios. Hard-block navigates to 1423 by absolute URL; exempt-route probes the gated backend on 8004 directly.

### What the Config Spins Up

[`e2e/global-setup.ts`](../../../e2e/global-setup.ts) starts four mock identity providers, a mock DNS server and a fake model provider; the config declares eleven web servers.

| Component                 | Port   | Notes                                                                                                                                                                                                                                                                                                                                                                             |
| ------------------------- | ------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Mock OIDC IdP             | `9876` | [`oauth2-mock-server`](https://www.npmjs.com/package/oauth2-mock-server); with one worker every token is signed for `sub=e2e-test-user` / `email=e2e@thunderbolt.test`; with more (CI's 3, or `E2E_EXTENDED_UNIQUE_USERS=true`) each login gets its own user, so parallel specs never share an account                                                                            |
| Mock SAML IdP             | `9877` | [`e2e/mock-saml-idp.ts`](../../../e2e/mock-saml-idp.ts), with self-signed certs from [`e2e/saml-test-certs.ts`](../../../e2e/saml-test-certs.ts); same rule as OIDC: one worker shares `e2e-saml@thunderbolt.test`, more give each login its own user; admin specs sign in through it by login hint and read its cert at `/cert`                                                  |
| Fake model provider       | `9878` | [`e2e/fake-provider.ts`](../../../e2e/fake-provider.ts), the Anthropic API root of the consumer and admin backends; it reads the last user turn and the `system` text                                                                                                                                                                                                             |
| Admin env IdP             | `9882` | [`e2e/admin/mock-idp.ts`](../../../e2e/admin/mock-idp.ts); signs in whoever the login hint names, backs the admin backend's `sso` connection                                                                                                                                                                                                                                      |
| Admin spare IdP           | `9883` | the same, free for a spec to register as a new connection; accepts only client secrets starting `e2e-valid-`                                                                                                                                                                                                                                                                      |
| Admin mock DNS            | `9884` | [`e2e/admin/mock-dns.ts`](../../../e2e/admin/mock-dns.ts), UDP; answers the TXT records specs publish on its control port `9885` (`publishTxtRecord`), NXDOMAIN otherwise                                                                                                                                                                                                         |
| OIDC frontend             | `1421` | `bun run dev -- --port 1421` locally, a prebuilt bundle in CI (below), `VITE_AUTH_MODE=sso`, `VITE_SKIP_ONBOARDING=true`                                                                                                                                                                                                                                                          |
| OIDC backend              | `8002` | `cd backend && bun run --watch src/index.ts` (no `--watch` in CI), `AUTH_MODE=oidc`, rate limiting off, `DATABASE_DRIVER=pglite`                                                                                                                                                                                                                                                  |
| SAML frontend             | `1422` | as above, pointed at the SAML backend                                                                                                                                                                                                                                                                                                                                             |
| SAML backend              | `8003` | `AUTH_MODE=saml`, `SAML_ENTRY_POINT` at the mock IdP                                                                                                                                                                                                                                                                                                                              |
| Min-version-gate frontend | `1423` | pointed at the gated backend, so its `/config` fetch returns a `minAppVersion`                                                                                                                                                                                                                                                                                                    |
| Min-version-gate backend  | `8004` | `MIN_APP_VERSION=99.0.0`, pinned above the build-fixed `VITE_APP_VERSION`                                                                                                                                                                                                                                                                                                         |
| Consumer frontend         | `1424` | `VITE_AUTH_MODE=thunderbolt`, email-code sign-in, no anonymous session                                                                                                                                                                                                                                                                                                            |
| Consumer backend          | `8005` | `AUTH_MODE=consumer`, `NODE_ENV=test` for the fixed sign-in code, managed Anthropic requests pointed at the fake model provider on `9878` (`FAKE_PROVIDER_PORT`)                                                                                                                                                                                                                  |
| Admin frontend            | `1427` | `VITE_AUTH_MODE=sso`, pointed at the admin backend                                                                                                                                                                                                                                                                                                                                |
| Admin backend             | `8008` | `AUTH_MODE=oidc` on the admin env IdP, open sign-up, a bootstrap admin per project and worker, domain checks against the mock DNS (`TEST_DNS_SERVERS`, honoured only with `NODE_ENV=test`); its log is teed to `e2e/admin/backend.log`. Runs `src/dev.ts`, so the admin server listens on `8009` in the same process (`ADMIN_API_URL`), and Playwright waits for its health check |
| Fake ACP agent            | `9887` | [`backend/src/test-utils/fake-acp-agent.ts`](../../../backend/src/test-utils/fake-acp-agent.ts), run with `bun`; the admin Agents spec registers its `ws://127.0.0.1:9887/<name>` URLs, and it names each agent after the path                                                                                                                                                    |

- **The 800x band is deliberate.** 8002 is off :8000 so e2e doesn't collide with `make dev`. Locally a warm e2e backend is reused across runs (`reuseExistingServer: !isCI`), safe only because :8000 can never be the one reused.
- **The gate needs its own backend.** Backend env is per-`webServer` and fixed for its life, so an out-of-date client cannot be simulated by flipping a variable mid-run.
- **No shared state.** Every PR test gets a fresh context and `use.storageState` is `undefined`, so each spec that needs an account signs in itself (SSO, or an email code in `consumer`) and no IndexedDB / OPFS data survives. Nightly WebKit is the exception: it needs persistent profiles for OPFS, so it clears OPFS on the test frontend origins before each case, because WebKit can share OPFS across separate profiles. Both mock IdPs stop in [`e2e/global-teardown.ts`](../../../e2e/global-teardown.ts).
- **CI serves prebuilt frontends.** With `E2E_PREBUILT` (default: on in CI) each frontend runs `vite build --mode development --outDir dist-e2e/<name>` with its own `VITE_*` env, then `vite preview`. A dev server transpiles on first request, and on a 4-vCPU runner with 10 app servers a second browser worker starved that transpile, so dev-server runs keep `workers: 1` and prebuilt runs use 3. It is a development build (`NODE_ENV=development`), which keeps the `import.meta.env.DEV` surfaces specs use (Dev Settings, en-XA). Specs that `import('/src/...')` inside the page get those modules from [`scripts/e2e-source-modules.ts`](../../../scripts/e2e-source-modules.ts), which builds each quoted `/src/` or `/node_modules/` path found under `e2e/` as an extra entry and serves it at that URL. Run `E2E_PREBUILT=true bunx playwright test` to reproduce CI locally. The nightly extended suite (WebKit, Firefox) sets `E2E_PREBUILT=false` and keeps the dev servers.
- **Parallelism comes from sharding.** [`e2e.yml`](../../../.github/workflows/e2e.yml) runs `--shard=1/3` to `--shard=3/3` as separate jobs with the `blob` reporter, then merges them into an HTML report published as the `e2e-report` artifact.

### Helpers

`e2e/helpers.ts` keeps specs short:

- **`loginViaOidc(page)`**: navigates to `/` and waits for the chat textarea while `AuthGate → /sso-redirect → mock IdP → backend callback → session` runs. The mock IdP auto-approves, so there is nothing to type.
- **`loginViaSaml(page)`**: same shape against the SAML mock IdP, which auto-generates the `SAMLResponse` and posts it to the ACS endpoint.
- **`logoutViaSidebar(page, option)`**: opens the account popover, clicks "Log out", optionally picks "Delete data from device" (`option: 'delete'`), confirms, waits for the signed-out page.
- **`loginViaEmailCode(page)`**: requests a sign-in code for a unique `@thunderbolt.test` address, enters the fixed code `12345678`, waits for the chat textarea, and returns the address. A fresh address per call avoids the per-email OTP cooldown, and `WAITLIST_AUTO_APPROVE_DOMAINS=thunderbolt.test` is required because a pending waitlist user's sign-in codes are deleted.
- **`openSidebarOnMobile(page)`**: opens the mobile drawer before a test selects sidebar content; a no-op on desktop, which already renders it.
- **`collectPageErrors(page)`**: subscribes to `pageerror` and returns an errors array, filtering harmless Tauri-only noise (`__TAURI__`, `convertFileSrc`).

`e2e/admin/helpers.ts` does the same for the admin specs. Every admin spec, in every worker, shares one organization, so use unique names and emails and never assert counts or positions.

- **`adminTest`**: signs this worker's bootstrap admin in once; each test gets a `page` signed in as that admin, `memberPage` for a fresh member, and `adminApi`, which seeds over HTTP (`seedMember`, `seedGroup`, `seedOidcConnection`, `seedScimConnection`, `grantAdmin`, `request` for anything else).
- **`retireConnection(adminApi, id)`**: retires a connection a test created, SCIM side first, so the shared org keeps only live connections.
- **`signInByEmailCode(page, email)`** and **`requestEmailCodeSignIn(request, email)`**: sign in with the fixed code `e2eSignInCode`, in the browser or over HTTP. The browser one waits out the code cooldown (`otpCooldownMs`) once; the HTTP one never retries.
- **`adminRouteStatus(request, token)`**: 200 while a member's token is an admin's, 403 once it isn't.
- **`routeIdpIdentity(page, identity)`**, **`readInviteUrl(email)`**, **`openAdminSection(page)`**: pick who the mock IdP signs in, read an invitation's link from the backend log, open the admin sidebar section.

For a German browser, use `deTest` from `e2e/test.ts` instead of `test.use({ locale: 'de-DE' })`. Chromium applies `locale` only to pages Playwright is attached to, so the page a redirect leaves reads the host's languages (`en-US` on CI) and can write them into storage for the next page. `deTest` also passes `--accept-lang=de-DE,de`, which makes the browser itself German. A test for another non-English locale needs the same launch option.

### Current Specs

`consumer` project, memory specs (sign in with `loginViaEmailCode`):

| Spec                                                              | What it verifies                                                                                                                                                                                                                                                                                            |
| ----------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [`consumer-memory.spec.ts`](../../../e2e/consumer-memory.spec.ts) | Settings → Memory: the built-in preview and full-document aside (read, edit, copy, cancel, clear), the Compact review dialog at desktop and mobile widths, the aside's open and close motion, one provider staying selected across reloads, and the filtered provider picker with Hindsight bank validation |

`oidc` project:

| Spec                                                                                        | What it verifies                                                                                                                                      |
| ------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------- |
| [`oidc-login.spec.ts`](../../../e2e/oidc-login.spec.ts)                                     | Anonymous user completes the full OIDC redirect loop and lands in the chat UI, with no critical JS errors                                             |
| [`oidc-logout.spec.ts`](../../../e2e/oidc-logout.spec.ts)                                   | Sign-out lands on the signed-out page, can sign back in, and does not auto-reauthenticate                                                             |
| [`oidc-session.spec.ts`](../../../e2e/oidc-session.spec.ts)                                 | Chat UI and sidebar navigation stay functional and signed in after login                                                                              |
| [`oidc-language-picker.spec.ts`](../../../e2e/oidc-language-picker.spec.ts)                 | Picking a language flips `X-App-Language` without a reload, survives a reload, resets to the negotiated language, and clears on a data-wipe sign-out  |
| [`oidc-localization.spec.ts`](../../../e2e/oidc-localization.spec.ts)                       | Unit defaults seed from the browser region (never falling back to US), the date-format row is retired, and unit labels re-render on a language switch |
| [`acp-built-in.spec.ts`](../../../e2e/acp-built-in.spec.ts)                                 | The built-in ACP adapter exposes the prompt input without errors                                                                                      |
| [`acp-add-custom-agent.spec.ts`](../../../e2e/acp-add-custom-agent.spec.ts)                 | Submitting the add-agent form persists a new row to the list                                                                                          |
| [`acp-system-agent-discovery.spec.ts`](../../../e2e/acp-system-agent-discovery.spec.ts)     | A discovered system agent appears in the System section and is not removable                                                                          |
| [`proxy-fetch.spec.ts`](../../../e2e/proxy-fetch.spec.ts)                                   | A GET through `/v1/proxy` carries `X-Proxy-Target-Url` and unwraps passthrough response headers                                                       |
| [`proxy-credential-destination.spec.ts`](../../../e2e/proxy-credential-destination.spec.ts) | A saved MCP credential or model key is only sent to the URL it was saved for; an edited, imported or left-behind URL gets no credential               |
| [`proxy-passthrough-headers.spec.ts`](../../../e2e/proxy-passthrough-headers.spec.ts)       | Caller headers are wrapped as passthrough headers and the body is forwarded verbatim                                                                  |
| [`proxy-websocket.spec.ts`](../../../e2e/proxy-websocket.spec.ts)                           | `createProxyWebSocket` carries the target URL as `tbproxy.target.<base64url>` on `/proxy/ws`                                                          |
| [`proxy-mcp.spec.ts`](../../../e2e/proxy-mcp.spec.ts)                                       | MCP traffic routes through `/v1/proxy` with target URL and passthrough headers intact                                                                 |

`saml` project:

| Spec                                                        | What it verifies                                                              |
| ----------------------------------------------------------- | ----------------------------------------------------------------------------- |
| [`saml-login.spec.ts`](../../../e2e/saml-login.spec.ts)     | Anonymous user completes the full SAML redirect loop and lands in the chat UI |
| [`saml-logout.spec.ts`](../../../e2e/saml-logout.spec.ts)   | Sign-out lands on the signed-out page and does not auto-reauthenticate        |
| [`saml-session.spec.ts`](../../../e2e/saml-session.spec.ts) | SAML session survives navigation and the authenticated user stays signed in   |

`min-version-gate` and `artifact` projects:

| Spec                                                                | What it verifies                                                                                                                                                                                                                                                                                               |
| ------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [`min-version-gate.spec.ts`](../../../e2e/min-version-gate.spec.ts) | A below-min build is hard-blocked and never opens a sync stream; an at-or-above build runs ungated; the backend gate spans every route but exempts config, health, preflight and SSO callbacks; a runtime 426 raises the blocker mid-session; `X-App-Version` reaches our backend and never a proxied upstream |
| [`artifact-harness.spec.ts`](../../../e2e/artifact-harness.spec.ts) | The wrapped artifact HTML reports ready plus a content height, surfaces uncaught exceptions and unhandled rejections as errors, and survives a blocked subresource                                                                                                                                             |

### Writing New Specs

- Name the file to match its project: `consumer-*`, `oidc-*`, `acp-*`, `proxy-*`, `saml-*`, `min-version-gate`, `admin-*`, `artifact-*`. A file matching no pattern is silently never run.
- Start any test needing an authenticated user with `loginViaOidc(page)`, `loginViaSaml(page)` or `loginViaEmailCode(page)`.
- Run `bun run e2e:check-collected` after adding a spec. [`scripts/check-e2e-specs-collected.ts`](../../../scripts/check-e2e-specs-collected.ts) checks the union of [`playwright.config.ts`](../../../playwright.config.ts), [`playwright.preview.config.ts`](../../../playwright.preview.config.ts) and [`playwright.extended.config.ts`](../../../playwright.extended.config.ts), and CI fails on an uncollected spec, which is what stops a silently-never-run file from shipping.
- Call `collectPageErrors(page)` and assert the array is empty at the end; some regressions surface only as uncaught exceptions.
- A test that sets no viewport runs only at desktop width in PR CI (the admin specs also get the `admin-narrow` project). The [nightly](#nightly-e2e) runs it at phone size too, on Pixel 7 Chromium, Firefox at 390 × 844 and iPhone 13 WebKit; only the `real-*` and `sync-*` specs stay on desktop. A test that assumes the desktop layout therefore passes on its PR and fails the next night. Below 768px a detail panel opens as a full-screen dialog that covers the page, and its close control is named Close where the aside's is Close details. Branch on `(page.viewportSize()?.width ?? 1280) < 768` as [`consumer-memory.spec.ts`](../../../e2e/consumer-memory.spec.ts) does, or skip with a reason when the behavior exists only on desktop.
- Keep each spec to one user-visible flow. The suite is a smoke test, not a regression matrix: unit-test branching logic, use e2e for "does the whole thing boot".

### Nightly E2E

It runs inside [`nightly-pipeline.yml`](../../../.github/workflows/nightly-pipeline.yml) at 04:00 UTC. It no longer gates a release: releases are dispatched by hand (see [RELEASE.md](../../../RELEASE.md#publishing-a-release)).

[`nightly.yml`](../../../.github/workflows/nightly.yml) runs the Playwright suite on Linux in desktop and mobile Chromium and Firefox, against PostgreSQL and PowerSync containers. The Linux job is a matrix of three groups, each on its own runner with its own containers, because the suite keeps one worker per job and the whole of it took almost four hours: `consumer` (every project not named below, so a new project lands there), `sso` (`oidc-*`, `saml-*`, `min-version-gate-*`) and `admin` (`admin-*`, `admin-narrow-*`). The regex per group is in the matrix in `nightly.yml`; the failure alert names the group, for example `e2e / linux (sso)`. On macOS it runs desktop and iPhone WebKit against in-memory test backends. The PR workflow, [`e2e.yml`](../../../.github/workflows/e2e.yml), runs Chromium only.

The macOS WebKit projects run each test in a saved profile. Safari's private browsing keeps storage in memory instead, so a test that needs that behavior opens its own context with `browser.newContext()`, like the private-window test in [`consumer-docx-preview.spec.ts`](../../../e2e/consumer-docx-preview.spec.ts) does.

On a Mac, install WebKit and run the extended config from the repository root:

```sh
bunx playwright install webkit
bunx playwright test --config playwright.extended.config.ts
```

On Linux, start and migrate PostgreSQL first, then start PowerSync using [`nightly-compose.yml`](../../../deploy/nightly-compose.yml) and the setup in [`nightly.yml`](../../../.github/workflows/nightly.yml). Point `EXTENDED_DATABASE_URL` and `EXTENDED_POWERSYNC_URL` at those services before running the same Playwright command. [`playwright.extended.config.ts`](../../../playwright.extended.config.ts) holds the browser selection and the backend environment variables.

### Native app smoke

The native jobs install a Tauri app and take its first-run setup wizard twice, each time from a fresh install. The **Local** pass connects the fake provider's OpenAI-compatible routes as the user's own model. The **Cloud** pass joins the waitlist and signs in with the fixed test code. Both end by sending one message to the fake provider. **Enterprise** is left out, because it would reach the same backend as Cloud. To reproduce by hand, start [`services.sh`](../../../e2e/native-smoke/services.sh), then follow the build and install steps in the `native-ios` or `native-linux` workflow job. Run [`ios.sh`](../../../e2e/native-smoke/ios.sh) with Maestro and a booted iPhone simulator, or [`linux.sh`](../../../e2e/native-smoke/linux.sh) with `tauri-driver`, WebKitWebDriver, Xvfb, ffmpeg, xdotool and python3-gi. Recordings land in `/tmp/native-smoke/`, and service logs are kept as failure artifacts. The Linux pass also drags and pastes files into the composer from [`file-source.py`](../../../e2e/native-smoke/file-source.py), which offers them the way a file manager does. It then opens a PDF in the side panel, middle-clicks the link in it and navigates the main webview by script, and checks that no external page ever replaces the app. It must run as a user that file permissions apply to (not root), because it checks that an unreadable file is reported.

Fresh consumer native installs start locally even when `VITE_THUNDERBOLT_CLOUD_URL` is set, so the builds leave `VITE_SKIP_ONBOARDING` unset and the wizard opens as it does for a user. Build with `VITE_THUNDERBOLT_CLOUD_SERVICE_URL=http://localhost:8000/v1` so the Cloud choice reaches the smoke backend rather than the public service; this setting does not connect the app automatically. Keep the backend on port 8000: the app's content security policy allows `http://localhost:8000`, and a request to another port fails before it leaves the webview.

In the iOS flow, Maestro taps an element where the accessibility tree places it and does not scroll first, so the flow scrolls to the Add Model button, which sits below the fold. It also submits the email with Return, because with the keyboard up the wizard lifts its content and a tap aimed at Continue lands beside it.

Pull requests never run these jobs. To run them on a branch, dispatch the workflow with `gh workflow run nightly.yml --ref <branch>`: off `main` only `native-ios` and `native-linux` run, and no failure notification goes out. Maestro matches what the iOS accessibility tree exposes, and there an `aria-label` replaces the element's text, so a control whose label differs from the text it shows can be found only by the label.

On macOS and iOS, the main webview retries a terminated WebKit content process once. A second termination within 60 seconds opens `webview-recovery.html`, a separate entry that does not initialize React or PowerSync. The retry budget lives in Rust, survives page loads, and resets on **Try again**. A termination of the recovery page stops automatic navigation entirely. No local data is cleared. The policy tests run with `cargo test --workspace` in `src-tauri/`; `e2e/consumer-webview-recovery.spec.ts` covers the page and its retry command boundary.

To exercise the native callback on macOS, build a test app with a separate bundle identifier (for example `net.thunderbird.thunderbolt.fresh-install-repro`) so it uses separate WebKit storage. Identify its `com.apple.WebKit.WebContent` PID by open files under that identifier's `~/Library/WebKit/` directory. Terminate only that PID, verify onboarding returns, then identify and terminate the replacement PID within 60 seconds. The recovery page should appear and **Try again** should return to onboarding. Killing a renderer tests recovery; it does not reproduce the engine defect that originally terminated it. Playwright's bundled WebKit and the iOS simulator also do not establish compatibility with a different macOS/hardware combination.

#### M6 own-property compatibility

An isolated native WKWebView test on M6 / macOS 27.2.1 (26B131), WebKit 22625.2.8.11.9, reproduced `EXC_ARM_CPA_FAIL` three times while exercising `Object.prototype.hasOwnProperty`; the `Object.getOwnPropertyDescriptor` control passed 10 million checks in each fresh process. The captured instruction matches the original app's 25 reports: JavaScriptCore's optimized `HasOwnPropertyCache` load places a small offset in the base register and a tagged pointer in the index register. The checked-pointer calculation predicts the fault address. This is an engine failure independent of Tauri, React, PowerSync and stored profile data.

[`webkit-own-property.ts`](../../../src/lib/webkit-own-property.ts) replaces both own-property methods with descriptor-based equivalents on desktop WebKit. This is a compatibility layer, not an upstream engine repair. It preserves the prototype method's key-before-receiver conversion order, the static method's receiver-before-key order, symbols, proxy traps and property attributes. It does not turn off JIT, WASM, Lockdown Mode or memory protections. WKWebView's frozen user agent cannot distinguish the affected OS release or CPU, so the guard covers desktop WebKit, including Safari; Chrome, Firefox, Linux and iPhone user agents retain the native methods. Remove or narrow the layer only after verifying an upstream fix on affected hardware.

The Vite plugin installs a blocking script before HTML module dependencies execute. Worker realms need their own installation: worker bundle banners, copied PowerSync JavaScript assets and emitted PDF worker assets are covered; source worker entry imports also cover development. Copied worker source maps account for the inserted lines. The compatibility tests compare native semantics in separate realms, and `e2e/consumer-webkit-compat.spec.ts` checks module capture order and an actual shipped SQLite worker.

For hardware validation, use a separate app identifier and production frontend assets. Verify fresh onboarding, repeated reloads, database initialization and normal chat use, then inspect new WebContent crash reports. A locally passing test on older hardware does not establish the M6 fix. Retain the original isolated reproducer for Apple/WebKit investigation; avoid including account data or entire diagnostic logs in public reports.

The fake provider binds to IPv4 loopback (`127.0.0.1`). Binding to `localhost`
can select `::1` on Linux while the Bun backend connects over IPv4. The scoped
`fake-provider.test.ts` opens a real socket and consumes the complete Messages
stream through the Anthropic SDK; `bun run test` runs it without the frontend's
DOM or timer mocks. A request the fake cannot answer gets a 404 and a
`[fake-provider] unsupported` line in the runner output. A passing native smoke
checks runtime compatibility; it does
not exercise or fix RUSTSEC-2024-0429.

The Linux glib risk check and its negative fixtures run with:

```sh
bash scripts/check-glib-variantstriter.test.sh
./scripts/check-glib-variantstriter.sh x86_64-unknown-linux-gnu
./scripts/check-glib-variantstriter.sh aarch64-unknown-linux-gnu
```

The fixtures run the actual scanner over temporary package sources, with only
Cargo metadata substituted. They cover callers in registry, Git and path
packages, app build scripts, version/source drift and incomplete scans. The two
commands below them resolve the locked application graphs and scan their sources.
See [CI and previews](ci-and-previews.md) for the remaining risk.

### Preview Smoke

A separate suite runs against a deployed preview rather than local servers. [`playwright.preview.config.ts`](../../../playwright.preview.config.ts) drives [`e2e/preview-smoke.spec.ts`](../../../e2e/preview-smoke.spec.ts) at the `app-pr-N` and `api-pr-N` services: it waits for API health, checks that Keycloak refuses self-registration, signs in as the Keycloak demo user, and checks that chat opens.

`PREVIEW_AUTH_URL` is required and names the trusted Keycloak origin independently of the PR-built app. Before inspecting the sign-in form, the smoke checks that the browser reached that origin under `/realms/thunderbolt/`, and that the form posts to the same origin. A fake Keycloak page served by the preview app cannot pass the registration check.

The `smoke` job in [`.github/workflows/preview-deploy.yml`](../../../.github/workflows/preview-deploy.yml) runs it after a successful preview deploy and reports a check on the PR. It is deliberately not a required check, so preview infrastructure trouble does not block a merge.

```sh
PREVIEW_APP_URL=https://app-pr-N.preview.thunderbolt.io \
PREVIEW_API_URL=https://api-pr-N.preview.thunderbolt.io \
PREVIEW_AUTH_URL=https://auth.shared.preview.thunderbolt.io \
bun run e2e:preview
```

### Debugging Mock Leakage

These errors in CI while tests pass locally mean a new test file mocked a shared module incompletely:

- `Export named 'X' not found in module`
- `TypeError: X is not a function`
- `undefined is not an object`

## Helm chart tests

The chart in `deploy/k8s/` has [helm-unittest](https://github.com/helm-unittest/helm-unittest) suites in `deploy/k8s/tests/`. They render the templates and assert on the output, so they need Helm but no cluster. CI runs them, plus `helm lint`, in the `small-checks` job of [`ci.yml`](../../../.github/workflows/ci.yml) whenever `deploy/k8s/**` changes.

### Install the plugin

Use the version CI pins (`HELM_UNITTEST_VERSION` in `ci.yml`). `helm plugin install <git URL>` works, but on Helm 4 it needs `--verify=false` and runs the plugin repo's install script. CI instead extracts the release tarball, which already contains the binary, after checking its sha256:

```sh
v=1.2.1                # keep in step with ci.yml
os=macos-arm64         # or linux-amd64, macos-amd64
curl -fsSLO "https://github.com/helm-unittest/helm-unittest/releases/download/v$v/helm-unittest-$os-$v.tgz"
# compare with helm-unittest-checksum.sha on the release before extracting
mkdir -p "$(helm env HELM_PLUGINS)/helm-unittest"
tar -xzf "helm-unittest-$os-$v.tgz" -C "$(helm env HELM_PLUGINS)/helm-unittest"
```

Then run `helm unittest deploy/k8s`.

### Writing a test

- Put it in `deploy/k8s/tests/<topic>_test.yaml`. `secrets.yaml` requires `backend.betterAuthSecretBase64`, so set it at suite level.
- Select what to assert on with `template:` per test or assertion. A template can hold several documents (`ingress.yaml` renders two Ingresses, `backend.yaml` a Service and a Deployment): pin one with `documentSelector` or `documentIndex`, otherwise the assertion runs against all of them.
- Assert a render-time guard with `failedTemplate: { errorPattern: ... }`.
- **Simulate `helm upgrade --reuse-values`.** That flag replaces the chart's new defaults with the previous release's values, so a key added in a later chart version is missing on an existing install. Helm deletes a key set to `null`, so `set: { oidc: null }` reproduces it without a second values file. Every value added after a release needs such a test; see `tests/keycloak-toggle_test.yaml`.
- Check the test can fail: revert your template change and confirm it goes red.

## Frontend HTTP serving

The `Frontend Serving` workflow runs the deployed nginx configurations in isolated containers:

- `nginx.test.ts` covers the app: missing-chunk recovery, immutable asset caching, app-shell revalidation, cross-origin isolation headers, and source-map blocking. It needs Docker on the same machine, so `bun run test` leaves it out. Run it with `bun run test:docker`, which CI's `typescript` job runs as its own step.
- `marketing-nginx.test.ts` covers the website's release endpoint against a stand-in for GitHub: starting without DNS, one shared lookup, what reaches GitHub and what comes back, background refresh, and each way a lookup can fail. It takes about half a minute, so it runs only here.

Run both locally with Docker available:

```sh
docker pull nginxinc/nginx-unprivileged:alpine
bun test --cwd=deploy/config --timeout 5000
```

Use this working directory so the frontend's Happy DOM preload does not replace the HTTP client. The tests create and remove their own containers and temporary files; they do not need the backend or a real build.

## Marketing contact Worker

From `web/contact-worker`, run `bun run test`, `bun run check`, and `bun run build`. The build is a local Wrangler dry run; it does not deploy. Tests mock Resend and the rate-limit bindings, covering input limits, origin checks, throttling, provider failures, and acknowledgements without sending email. The Contact Worker workflow runs these checks independently of Astro. See [deployment and runtime verification](https://github.com/thunderbird/thunderbolt/tree/main/web/contact-worker).
