## Repository layout

Each workspace below has its own dependencies and its own checks; there is no single command that builds or tests the lot.

| Directory            | What it is                                                                                                                                               |
| -------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `src/`               | The React app — chat, settings, PowerSync database layer, search, widgets.                                                                               |
| `admin/`             | The org admin screens — members, invitations and link reviews, groups, sign-in methods, audit log. UNLICENSED (`admin/LICENSE`), lazy-loaded by the app. |
| `shared/`            | Code imported by more than one workspace. `shared/agent-core` (the in-browser adapter around the npm Pi package) has its own test command.               |
| `backend/`           | The Elysia API and the admin server: auth, proxy, PowerSync tokens, transactional email, Drizzle schema and migrations.                                  |
| `cli/`               | The single-binary terminal coding agent. Its own `package.json` and `bun.lock`, released by `cli-release.yml`.                                           |
| `crates/`            | `thunderbolt-acp-client`, a relay-only iroh client compiled to wasm; the built artifact is committed at `src/acp/iroh/pkg`.                              |
| `src-tauri/`         | The Tauri (Rust) shell for the desktop and mobile builds.                                                                                                |
| `web/`               | The public Astro site — landing, blog, and the Starlight docs.                                                                                           |
| `e2e/`               | Playwright specs (SSO, proxy, ACP, version gate) run against a real backend.                                                                             |
| `deploy/`            | Self-hosting: Docker Compose, the Helm chart, and the Pulumi AWS stacks.                                                                                 |
| `powersync-service/` | Docker Compose PowerSync stack for local development, including its sync rules.                                                                          |
| `scripts/`           | Repo automation — releases, license headers, migration bundling, `thunderdoctor.sh`.                                                                     |
| `docs/`              | Architecture and development docs.                                                                                                                       |
| `public/`            | Static assets served by Vite.                                                                                                                            |

`cli`, `agent-core`, `wasm-artifact` and `rust` are separate path-gated jobs in `.github/workflows/ci.yml`, so a change in one of those trees is not covered by the frontend job. The `wasm-artifact` job requires crate input changes to include regenerated `src/acp/iroh/pkg`, checks current inputs against `SOURCES.txt`, and verifies artifacts against `CHECKSUMS.txt`. Rebuild with `crates/thunderbolt-acp-client/build.sh` and commit the output in the same change. For input-check failures and provenance limits, see the [CI guide](docs/internals/development/ci-and-previews.md#gates-that-surprise-people); build details live in the [crate README](crates/thunderbolt-acp-client/README.md).

## Core Principles

- **Bias towards tasteful simplicity** - favor elegant, readable, maintainable solutions that add minimal complexity. Avoid over-engineering, premature optimization, and defensive coding patterns that obscure intent.
- **Always implement proper, architectural solutions** - no shortcuts, hacky fixes, or temporary workarounds. Research best practices when needed.
- **Prefer optimistic code over defensive code** - let errors surface loudly during development rather than wrapping everything in if-checks and try/catch blocks. Handle errors architecturally at higher levels (e.g., error handling middleware).
- **Deletes (soft vs hard)**
  - **Frontend**: Never hard delete. Always soft delete data (set `deletedAt`; call APIs that update rather than permanently remove). The only exception is flows that explicitly perform account or device removal (e.g. “Delete account”), which call backend endpoints that hard delete by design.
  - **Backend**: Prefer soft deletes—set `deletedAt` and filter out soft-deleted records in queries. Use hard delete only when required: e.g. account deletion (user and related data), PowerSync delete operations, or other cases where permanent removal is by design.
- **Question and recommend alternatives** - your goal is better outcomes, not blind execution. Stop and ask for input when appropriate.

## TypeScript & Code Style

- Never use `any` in TypeScript
- Prefer `type` over `interface`
- Prefer arrow functions over `function` keyword
- Prefer `const` over `let` - create helper functions with early return instead of setting `let` variables inside conditionals
- Use camelCase for const and variable names
- Prefer early return over long if statements and nested code
- Use direct imports: `useEffect` not `React.useEffect`
- Prefer top-level imports over inline/dynamic imports (`await import(...)`) when no circular dependency exists
- Prefer async/await over .then/.catch
- Add JSDoc comments to new utility functions
- Only comment non-obvious code - avoid useless comments like "// Save data collection mutation" before `saveDataCollection()`
- Loosely prefer one React component per file

## Tooling & Libraries

- Use `bun` instead of `npm`
- Use `bun test` instead of `vitest`
- Install latest versions: `bun add <package>@latest`
- Exception: keep the root `typescript` entry as the alias for `@typescript/typescript6`. `tsc` comes from `@typescript/native` (TypeScript 7), but typescript-eslint accepts only versions below 6.1, and repo scripts import the 6.0 API. Drop the alias once both work with TypeScript 7
- Use the app's `HttpClient` (`src/lib/http.ts`) instead of bare `fetch` — `useHttpClient()` (`src/contexts/http-client-context.tsx`) for authenticated backend calls in React, `createAuthenticatedClient()` when you need to build one yourself, `http` for external APIs, and `getAuthenticatedHeaders()` (`src/lib/auth-token.ts`) for non-React callers that can't hold a client (e.g. the PowerSync connector)
- Generate Drizzle migrations with `bun db generate` - never manually create SQL files
- Never manually run `git add`, `git commit`, or `git push` — always use the `thunder-push` skill (`/thunder-push` in Claude Code, `$thunder-push` in Codex)
- To validate the running app or a change (QA, smoke test, regression check, pre-merge validation), always use the `thunder-validate` skill, never a generic QA skill directly: it starts with the stage menu and loads the generic skills itself
- Project skills live in `.agents/skills/`; [its README](.agents/skills/README.md) lists what each one does and how to add one
- Use `resolve-library-id` and `get-library-docs` tools for library documentation (if unavailable, request access)

## React Patterns

- Use `useReducer` when a component needs 3+ `useState` hooks
- Abstract state/logic into `use[Component]State()` hooks to separate computation from display logic and enable unit testing
- Multi-file features in `src/components/` get their own subfolder (see `sign-in/`, `auth-gate/`) with an `index.ts` barrel exporting only the public surface; the feature's `use[Component]State` hook and tests live in that folder. Flat files directly under `src/components/` are for single-file components only

### `useEffect` Discipline

**Treat every `useEffect` as a code smell until proven necessary.** Before writing or reviewing a `useEffect`, consult https://react.dev/learn/you-might-not-need-an-effect and verify it doesn't match a known anti-pattern.

**Never use `useEffect` for:**

- **Deriving state from props/state** — compute during render: `const x = derive(props)` or use `useMemo`
- **Syncing props into state** — use the prop directly, or use a ref to detect prop changes during render
- **Notifying parents of state changes** — call the callback in the event handler that caused the change
- **Resetting state when a prop changes** — use a `key` prop on the component, or a `useState` lazy initializer
- **One-time initialization from already-available data** — use `useState(() => computeInitial())` lazy initializer
- **Navigation side effects** — return `<Navigate replace />` in JSX
- **Assigning to refs** — assign `ref.current` directly in the render body

**Prefer these hooks over `useEffect` when applicable:**

- `useSyncExternalStore` — for subscribing to external stores, browser APIs (`matchMedia`, `addEventListener`)
- `useEffectEvent` — to extract handler logic out of effects, eliminating stale closures and dependency bloat
- `useOptimistic` + `useTransition` — for optimistic UI updates instead of `useState` + `useEffect` + `useMutation`
- `useTransition` — for wrapping async operations with automatic `isPending` instead of manual loading state
- `useDeferredValue` — for deferring expensive re-renders instead of timer-based debounce

**Legitimate `useEffect` uses** (keep these): DOM event listeners with cleanup, external system subscriptions (WebSocket, SDK listeners), DOM measurements/scroll, timers with cleanup, analytics/tracking, async operations on mount.

## Route-level Code Splitting

Keep the entry bundle small by lazy-loading routes that aren't on the critical landing path. New top-level routes added to `src/app.tsx` should follow these rules:

**Static (in the entry bundle):**

- Chat (`ChatLayout`, `ChatDetailPage`) — the landing page must feel instant.
- Layouts (`SettingsLayout`, `AccountEntryLayout`) — chrome around their pages. Lazy-loading a layout creates a sequential waterfall (layout chunk → page chunk) before anything paints, and the layouts themselves are tiny.
- `AccountEntryPage` — the sign-in screen shares its form with onboarding and the account modal, so keep it available immediately at `/sign-in`.
- Small auth/error pages (`MagicLinkVerify`, `OAuthCallback`, `AccountDeleted`, `DeviceRevoked`, `SignedOut`, `NotFound`) — the per-chunk overhead exceeds their payload.

**Lazy (`React.lazy(() => import(...))`):**

- Settings/admin pages (`Settings`, `PreferencesSettingsPage`, `ModelsPage`, `DevicesSettingsPage`, `ConnectionsPage`, `SkillsPage`, `AgentsSettingsPage`, `VoiceSettingsPage`, dev-only routes).
- Secondary features (`TasksPage`, `ProjectsPage`) and the CLI `DeviceApproval` page, which is only reached from a QR code or link.
- SSO flows (`SsoRedirect`) — deployments without SSO shouldn't pay the bundle size or the attack surface.

When adding a new route, default to lazy unless the route is on the chat/landing critical path. Pair the lazy import with a content-area `<Suspense fallback={...}>` placed around the relevant `<Outlet />` (see `src/layout/main-layout.tsx` and `src/settings/layout.tsx`) so the sidebar/nav stays mounted while the chunk loads.

Declare the loader in the `routeChunkLoaders` map in `src/app.tsx` and derive the component with `lazy(routeChunkLoaders.<key>)`. That map is the single source for both `lazy()` and `preloadAllRouteChunks`, which warms chunks serially from local disk after core initialization on Tauri, yielding between imports. Web routes load on demand. Routes outside the map must explain their loading policy inline: `VoiceSettingsPage` is hidden by default, `SsoError` is reached only after a failed enterprise login, `AdminApp` (the UNLICENSED admin chunk) is for org admins only, and dev-only routes are `import.meta.env.DEV`-guarded so Vite eliminates them from production builds. `SsoRedirect` has a deployment-specific loader: it stays cold in consumer deployments, while SSO deployments warm it during initialization to avoid a redirect-chunk waterfall.

## Testing

- Create test files as `<file>.test.ts` next to source files
- Test likely edge cases, aiming for useful 80% coverage
- **Every UI change ships with its e2e updates in the same change.** Find each e2e flow that touches what you changed — visible text, an `aria-label`, a `data-testid`, a route, or how a control opens and closes — and update it. Search all of `e2e/`, including the native app smoke in `e2e/native-smoke/` (`ios.yaml` for Maestro, `linux.ts` for WebdriverIO): it runs only in the Nightly, so PR CI stays green when it breaks. [Native app smoke](docs/internals/development/testing.md#native-app-smoke) covers what iOS matches on and how to run it on a branch
- **Never run bare `bun test` at the repo root** — it discovers every `*.test.*` file in the repo, including `backend/` tests that open real connections (test DB, WebSocket e2e) and hang forever without their services running, and it applies no timeout. Use `bun run test` (scoped, 5s per-test timeout, finishes in ~15s), `bun test <path> --timeout 5000` for a specific file/folder, or the per-workspace command below

`bun run test` covers `src/`, `admin/` (via `bun run test:admin`) plus the `shared/` roots (`shared/*.test.ts`, `shared/defaults/`, `shared/i18n/`), a few script tests, and the e2e unit tests (`e2e/db-diagnostic.test.ts`, `e2e/fake-provider.test.ts`, `e2e/helpers.test.ts`) — and nothing else. The other suites each need their own command:

| Scope                                                       | Command                                                                              |
| ----------------------------------------------------------- | ------------------------------------------------------------------------------------ |
| `src/` + `shared/` roots                                    | `bun run test`                                                                       |
| `admin/` (UNLICENSED admin screens, also in `bun run test`) | `bun run test:admin`                                                                 |
| `shared/agent-core` (nested, outside frontend discovery)    | `bun run test:agent-core`, `bun run test:agent-core:browser`                         |
| `backend/`                                                  | `bun run test:backend`                                                               |
| Public website (`web/`)                                     | `cd web && bun run test && bun run typecheck`                                        |
| Demo recording/export helpers                               | `bun run test:demo-videos` (prepared Python/FFmpeg environment)                      |
| `deploy/config/nginx.test.ts` (needs a local Docker)        | `bun run test:docker`                                                                |
| `cli/`                                                      | `cd cli && bun run test`                                                             |
| Playwright specs in `e2e/`                                  | `bun run e2e`                                                                        |
| Real Keycloak realms, SSO + SCIM (local stack only)         | `bun run test:keycloak` ([guide](docs/internals/development/keycloak-validation.md)) |
| SCIM initial-sync load test (local, `TEST_POSTGRES_URL`)    | `bun run test:scim-load`                                                             |

`cli` and `agent-core` are separate path-gated CI jobs, so a change there that you only exercised through `bun run test` has not been tested at all. The `backend-checks` job runs `src/proxy/ws-e2e.test.ts`, `src/haystack/routes.test.ts` and `src/org/agent-ws.test.ts` in a segregated step, apart from the `backend-tests` job (same-process WebSocket event delivery is flaky under 5× reruns); `bun run test:backend:ws` runs those three locally. Full details in [docs/internals/development/testing.md](docs/internals/development/testing.md).

## After Each Task

- Consider refactoring into standalone functions for clarity
- Remove unused variables and imports
- Verify tests pass and no TypeScript errors exist

## Helm chart (`deploy/k8s/`)

- The chart is covered by [helm-unittest](https://github.com/helm-unittest/helm-unittest) suites in `deploy/k8s/tests/*_test.yaml`. Before pushing a chart change run `helm unittest deploy/k8s` and `helm lint deploy/k8s --set backend.betterAuthSecretBase64=dGVzdA== --set backend.secretsEncryptionKeyBase64=bW9WcExpbnltOU5aY1BXYjJKVnh5eU1FREZEbVJFM0F4TUw0SmlrendlYz0=`; CI runs both whenever `deploy/k8s/**` changes. Setup and how to write a test: [docs/internals/development/testing.md](docs/internals/development/testing.md#helm-chart-tests).
- **Add or update a test with every chart change.** New template behaviour or value → a new test; changed behaviour → update the test that pinned it. Never loosen or delete an assertion to get green: a failing test means the template or the expectation is wrong, so work out which.
- **A value added after a release must tolerate being absent.** `helm upgrade --reuse-values` replaces the chart's new defaults with the previous release's values, so a new `oidc` map read as `.Values.oidc.x` fails the render with a nil pointer, and a new default-true `keycloak.enabled` reads as false and silently drops Keycloak. Read new maps through `(.Values.name | default dict)` and default-true flags through a `hasKey` helper (see `thunderbolt.keycloakEnabled` in `templates/_helpers.tpl`; `default true` cannot work, it also rewrites an explicit `false`). Cover it with `set: { name: null }`, which Helm treats as deleting the key (see `tests/keycloak-toggle_test.yaml`).

## PowerSync and synced tables

See [docs/internals/architecture/powersync-account-devices.md](docs/internals/architecture/powersync-account-devices.md) for: synced table requirements, adding, removing and extending a table (frontend + backend + schema + sync-rule configs + production), the `devices` table, and the backend token/upload/revoke API. The user-facing side — what each device does when an account is deleted or a device revoked — is in [docs/internals/architecture/delete-account-and-revoke-device.md](docs/internals/architecture/delete-account-and-revoke-device.md).

See [docs/internals/architecture/powersync-sync-middleware.md](docs/internals/architecture/powersync-sync-middleware.md) for: sync data transformation middleware, custom SharedWorker (multi-tab + encryption), and adding new transformers.

See [docs/internals/architecture/e2e-encryption.md](docs/internals/architecture/e2e-encryption.md) for: E2E encryption architecture, key hierarchy, device approval flows, encrypted columns configuration, API endpoints, and user flows.

**Deploying new synced tables is a two-PR process, in this order:** PR 1 carries the backend schema, the Drizzle migration, `shared/powersync-tables.ts` and all three sync-rule configs, and is merged, migrated and rolled out to the Render `beta-powersync` service and then the `powersync` service first; PR 2 carries the frontend schema and everything else and merges only once PR 1's image is live. Merging the frontend first causes silent sync failure — the table works locally but won't replicate across devices. The full procedure (which configs, which sync bucket, the `user_id`-index-only rule, and how to remove a table) is in [docs/internals/architecture/powersync-account-devices.md](docs/internals/architecture/powersync-account-devices.md#pr-flow-for-adding-tables).

**Backend migrations checklist:** When adding a new migration, always verify that `backend/drizzle/meta/_journal.json` includes the new entry. Drizzle discovers pending migrations via the journal — if the SQL file and snapshot exist but the journal entry is missing, the migration will never run. This is easy to miss when cherry-picking migration files across branches. Every schema change must also follow the expand-then-contract rule in [docs/internals/development/release-owner.md](docs/internals/development/release-owner.md#migration-rule-expand-then-contract): it must work with the previous release's code, and a column is removed only after a release that no longer uses it, with `MIN_APP_VERSION` raised first.

**Custom sync worker and `@powersync/web` internal path:** `vite.config.ts` defines a `powersync-web-internal` alias pointing to `@powersync/web/lib` (an internal, non-public-API path). The sync worker imports three things through it — `SharedSyncImplementation` (extended by `ThunderboltSharedSyncImplementation`), `WorkerClient` and `SharedWorkerConnectionRequest`. Separately, `ThunderboltPowerSyncDatabase` extends `WebPowerSyncDatabase`, which upstream marks `@internal`. `@powersync/shared-internals` (a runtime dependency, internal by upstream's own statement) must stay pinned to the exact version `@powersync/web` pins, so `bun.lock` holds one copy; `@journeyapps/wa-sqlite` comes only through `@powersync/web`, so never add it as a direct dependency. When upgrading `@powersync/web`, run through the upgrade note in [docs/internals/architecture/powersync-sync-middleware.md](docs/internals/architecture/powersync-sync-middleware.md#accessing-powersync-internals) — these can break without a TypeScript error.

**FTS search index couples to PowerSync's internal tables:** `src/search/fts-setup.ts` builds the unified `search_index` (THU-766) by attaching SQLite triggers to PowerSync's internal backing tables (`table.internalName`, i.e. `ps_data__*` / `ps_data_local__*`) and reading their JSON `data` blob via `json_extract(data, '$.<snake_case_column>')`. Both the table naming and the blob layout are undocumented `@powersync/web` implementation details. A PowerSync upgrade that renames or restructures them breaks search **silently** — no TypeScript error, and often no runtime error (the index just goes empty/stale). When upgrading `@powersync/web`, verify the internal table names and `data` blob shape still hold. The trigger-count self-heal in `createSearchIndex` (rebuilds when the expected triggers are missing) mitigates PowerSync dropping/recreating those tables at runtime, but not a shape change; bump `searchIndexVersion` to force a rebuild when the registry or FTS schema changes.

**FTS tokenization is deliberately locale-independent:** the index is built with `tokenize = 'unicode61 remove_diacritics 2'` and nothing in `src/search/` reads the app locale. The index holds _user content_, whose language is independent of the UI language and routinely mixed within one account, so keying the tokenizer on the locale would be wrong for most rows — and a language change must never rebuild the index. Scripts unicode61 cannot tokenize (Japanese, Chinese, Thai, Lao, Khmer, Myanmar) are matched with `LIKE` at query time instead, routed per term by `src/search/query-plan.ts` (whose `Intl.Segmenter` instances come from `src/lib/segmenter.ts` — shared with chat-title generation, and keyed on the content's own script rather than the app locale for the same reason); a parallel `trigram` index was measured and rejected (~2.2× the source text in extra storage, and it silently drops terms shorter than three characters from a MATCH). The porter stemmer was removed — it indexes stems while queries append a `*` prefix, so prefixes longer than the stem stopped matching and the palette blanked out mid-word. `src/search/fold.ts` mirrors the tokenizer's folding in JS so `highlight.tsx` marks what actually matched; both use locale-independent case folding on purpose.

## Reconciled defaults and version bumps

Reconciled default tables ship a monotonic `defaults<X>Version` constant next to the defaults array. Reconciliation uses it as the ordering signal so multi-device sync groups converge without ping-ponging (see THU-637, extended to the other reconciled tables in THU-677): a device only overwrites an existing row when its defaults version is strictly newer than the highest ever applied on this account.

Files that ship a version constant today:

- `shared/defaults/models.ts` — `defaultModelsVersion`
- `src/defaults/tasks.ts` — `defaultTasksVersion`
- `src/defaults/skills.ts` — `defaultSkillsVersion`
- `src/defaults/settings.ts` — `defaultSettingsVersion`
- `src/defaults/model-profiles/index.ts` — `defaultModelProfilesVersion` (bump it on a profile change, not `defaultModelsVersion`; the snapshot test is `src/defaults/model-profiles.test.ts`)

**When you change any default in one of these files, bump the version constant** (for models, see below for what the bump still does). A colocated snapshot test (e.g. `shared/defaults/models.test.ts`, `src/defaults/skills.test.ts`) fails on any content change without a matching version bump and tells you exactly what to update.

**Models reach the app through one channel, `/config`.** `shared/defaults/models.ts` is seed source only: the backend inserts each slug into the org models table once at boot and never rewrites a row from code, and the app must not import the file (an ESLint rule enforces it). After that the table is the lineup, seeded and admin-added models alike, and `/config` ships the rows each caller may use (`getConfigModels`, per caller, `Cache-Control: private, no-store`). The payload's `version` is `defaultModelsVersion` while no admin has changed a model or a connection, and the epoch of the latest change after that (one higher for a member's read, so a signed-out read never overwrites what a member's device took). A seeded row ships its slug as `model`, an admin row its upstream id, and managed calls carry the row id in `X-Inference-Model-Id`.

The device has no bundle: `pickModelsDefaults` (`src/lib/pick-defaults.ts`) returns the cached payload or `null`, and `null` makes reconcile skip models and their profiles, which is the state in Local mode and on an offline first launch. A failed read on the backend omits `defaults.models`, so a device keeps the lineup it has. `src/hooks/use-app-initialization.ts` feeds the same value to the returning-boot probe and `reconcileDefaults`, so the two agree on the version this boot targets. While the app is visible, `useConfigSync` (`src/hooks/use-config-sync.ts`) refetches `/config` when the app becomes visible, on reconnect, every five minutes and when the session changes, so an admin's change reaches open apps without a relaunch. The payload's `imageSupport` map is the only source of image support on the device. Rollback is monotonic: retract a bad set by publishing a _higher_ version carrying the reverted content, never a lower one.

**What the `defaultModelsVersion` bump means now.** Bump it when you add a slug to the bundle: the seed inserts it at the next boot, and untouched deployments ship `defaultModelsVersion` on `/config`, so devices at the current marker insert it only if the version rose. A deployment where an admin already changed something picks the slug up without the bump. Editing or removing an existing slug reaches no running deployment, bump or not, because the seed never rewrites or retires a row; changing a running deployment's lineup is an Admin → Models action or a one-off backend data migration, and the PR should say so. Never change a bundled `model`: it is the seed key.

## CORS and API headers

Both the main API (`backend/src/index.ts`) and the PostHog proxy route (`backend/src/posthog/routes.ts`) use `cors({ allowedHeaders: true })`, which echoes back whatever the browser requests in `Access-Control-Request-Headers`. This is required by the universal proxy at `/v1/proxy`, which forwards arbitrary upstream headers as `X-Proxy-Passthrough-*` (LLM SDKs add `x-api-key`, `x-stainless-*`, `openai-organization`, etc. — a static allowlist would break preflight whenever a new provider header appears). Adding a new custom header to any request requires no CORS-config change. The admin server (`backend/src/admin-server.ts`) uses the same middleware with the exact `CORS_ORIGINS` entries only (`*` dropped) and no credentials, since it reads no cookies.

If you ever need a browser-readable response header in cross-origin code, you must add it to `corsExposeHeaders` in `backend/src/config/settings.ts` — browsers expose only the headers listed there to `Response.headers` cross-origin.

## App version gate

The backend enforces a minimum app version via `createAppVersionMiddleware` (mounted globally in `backend/src/index.ts` and in the admin server, `backend/src/admin-server.ts`). It is a no-op until `MIN_APP_VERSION` is set; when set, every `/v1` request from a below-minimum client gets a **426 Upgrade Required** unless its path is in `appVersionExemptPrefixes` (`backend/src/middleware/app-version.ts`). The gate is **fail-closed** — a missing `X-App-Version` header is rejected on non-exempt routes.

- **Adding a backend route hit by a browser redirect or a header-less client** (OAuth/SSO callbacks, WebSocket upgrades, posthog-js, CLI device-grant) — add its prefix to `appVersionExemptPrefixes`, or it will 426 silently once the gate is enabled.
- **Adding a frontend→backend fetch client** — route it through `appVersionHeader()` (`src/lib/app-version.ts`) so it sends `X-App-Version`. The admin screens' client for the admin server (`admin/api/admin-http.ts`) does, and its pass mint (`POST /v1/admin-pass`) goes through the app's HTTP client, so neither needs an exemption; scripts calling the admin server with an admin API key send `X-App-Version` like any API-key client. The universal proxy adds the header to the outer hop only; it must never leak to external upstreams (see `skipHeaders` in `src/lib/proxy-fetch.ts`).
- **Passing per-call headers to a Better Auth method** (`authClient.signIn.emailOtp({ fetchOptions: { headers } })`) is safe. Better Auth merges them with the client's headers, and `buildFetchOptions` (`src/contexts/auth-context.tsx`) sets `X-App-Version` in `onRequest` on every call. Keep the shared headers in `onRequest`, not a client-level `headers` object, so `X-App-Language` is read per request.
- Enabling the gate is a config change (`MIN_APP_VERSION`), not a deploy. `getSettings()` memoizes per process, so **restart the backend** after changing it.

## Responsive Sizing

The project overrides Tailwind's CSS theme variables in `/src/index.css` `:root` with responsive mobile/desktop values that switch at the 768px breakpoint. Use standard Tailwind classes — **do NOT** use `var()` syntax for properties that have Tailwind equivalents.

The Tauri desktop app is exempt at every window width. `src/index.tsx` puts `.force-desktop` on `<html>` before first render, the mobile block is written `@media (width < 768px) { :root:not(.force-desktop) { … } }`, and the `sm`/`md`/`max-sm`/`max-md` variants are redefined around the same class — the window's 500px minimum width (`minWidth` in `src-tauri/tauri.conf.json`) sits below both breakpoints, so a narrow desktop window still gets desktop sizing. Write mobile styles with the standard variants, which already account for this; never key mobile behaviour off a raw `@media (width < 768px)` query, and use `useIsMobile` (`src/hooks/use-mobile.ts`) for the JS half rather than your own `matchMedia`.

**Standard Tailwind classes (responsive via theme overrides):**

- Border radius: `rounded-sm`, `rounded-md`, `rounded-lg`, `rounded-xl`, `rounded-2xl`, `rounded-3xl`

Spacing is **not** in that set — there is no `--spacing` override, so `px-3` is 12px on every viewport. Use plain Tailwind spacing (`px-2`, `py-1.5`, `gap-2`) and reach for `max-md:` when a touch viewport needs more room.

**Border-radius tiers (concentric — pick by nesting depth, not by taste):**

- `rounded-md` — **inner**: elements nested inside a rounded parent (menu/list items, chips-in-a-card, thumbnails, skeletons, small toolbar controls)
- `rounded-lg` — **default**: standalone atoms (buttons, inputs, textareas, select triggers, badges, standalone chips/rows)
- `rounded-xl` — **container**: surfaces that wrap other content (cards, alerts, popovers, dropdown/select/menu panels, hover-cards)
- `rounded-2xl` — **hero**: blocking modals/dialogs/sheets and chat message bubbles
- `rounded-3xl` — **marquee**: the chat composer only
- `rounded-full` pills/avatars/dots · `rounded-none` flush edges

Corners step **down** as you nest (outer radius − padding ≈ inner radius): an `xl` panel with `p-1` holds `md`/`lg` children. Never hardcode px (`rounded-[12px]`), and avoid bare `rounded` and `rounded-xs` (no responsive theme override) — all three break the responsive mobile→desktop step-down. The `ui/` primitives already encode these tiers; inherit from them rather than overriding.

**Custom CSS variables (no Tailwind equivalent — use `var()` syntax):**

- Text: `text-[length:var(--font-size-body)]`, `text-[length:var(--font-size-sm)]`, `text-[length:var(--font-size-xs)]`
- Heights: `h-[var(--touch-height-default)]`, `h-[var(--touch-height-sm)]`, `h-[var(--touch-height-lg)]`, `h-[var(--touch-height-xl)]`, and `h-[var(--touch-height-control)]` (prompt-area controls)
- Icons: `size-[var(--icon-size-default)]`, `size-[var(--icon-size-sm)]`
- Minimum heights: `min-h-[var(--min-touch-height)]`
- Composer-control radius: `rounded-[var(--radius-control)]` — the one sanctioned `rounded-[var()]` exception, sized between `lg` and `xl` for the compact prompt-area controls (see the rationale in `src/index.css`). Everything else uses the named tiers above.

## Localization (i18n)

The app runs on Lingui v6 with `.po` catalogs in `src/locales/{locale}/messages.po` (backend transactional email has a second catalog of its own — see “Transactional email (backend)” below). The message id is the English source text, so **there are no keys to invent** — write the copy, run `bun run i18n:extract`, and commit the catalogs. CI (`bun run i18n:check`) fails if they are stale.

**Every user-facing string goes through a macro.** That includes `aria-label`, `title`, and `placeholder` — a translated UI with English screen-reader labels is a half-finished job.

```tsx
import { Trans, useLingui } from '@lingui/react/macro'

<h1><Trans>Not Found</Trans></h1>              // JSX text
<button aria-label={t`Go back`} />             // string position; t from useLingui()
```

Pick by position: `<Trans>` for anything rendered as JSX (it handles inline elements and interpolation), and `` t`…` `` from `useLingui()` for values that must be strings.

**Never build a sentence from fragments.** One message per sentence, values as placeholders — `` t`Deleted ${name}` ``, not `'Deleted ' + name`. Word order differs across languages, so a joined fragment is untranslatable.

### Module scope freezes the locale

`` t`…` `` resolves against the catalog active _where it is evaluated_. At module scope that is import time, so the string pins to the boot locale and never follows a language change. One rule covers every case: **module scope declares `` msg`…` `` descriptors; the point of use resolves them with `i18n._(descriptor)`.**

- **Constant tables** (error copy, option labels) hold descriptors and the render site resolves them. See `src/lib/otp-error-messages.ts`.
- **Zod schemas and other builders** become factories taking `i18n: I18n`, called during render. See `src/components/onboarding/onboarding-name-step.tsx`. Don't reach for `useMemo` — `i18n` is a stable singleton, so the only usable dependency is `i18n.locale`, which `exhaustive-deps` rejects as redundant.

Do **not** pass `t` into a helper to work around this. The extractor only recognises a macro it can see imported in the file, so a `t` arriving as a parameter produces no catalog entry — the string silently never reaches translators, and nothing fails to tell you.

Resolving eagerly in an async event handler — `i18n._(getOtpErrorMessage(...))` before storing the result in state — is fine and deliberate: the snapshot is taken while the user is looking at the screen. Use the `i18n` singleton there rather than `useLingui()`, which would imply a reactivity the stored string doesn't have.

### Formatting dates, numbers, and durations

Every rendered date, relative time, number, and duration goes through `src/i18n/format.ts`. Components call `useFormatters()`; non-React callers call `getFormatters(getActiveLocale())`.

```tsx
const formatters = useFormatters()
formatters.relativeTime(device.lastSeen) // "2 hours ago" / "vor 2 Stunden" / "2 時間前"
formatters.compactNumber(usedTokens) // "256K" / "256.000" / "25.6万"
formatters.duration(reasoningTime) // "1.5s" / "1,5s" / "1.5s"
formatters.time(start, { hour12 }) // "1:30 PM" / "13:30" / "午後1:30"
```

`duration` is the one place the layer does not let CLDR name the unit. `unitDisplay: 'narrow'` for
seconds is not stable across ICU builds — the same code renders German as `1,5s` on ICU 74 and
`1,5 Sek.` on ICU 78 — so only the number is localized and `s`/`ms` are appended as SI symbols.
Never pin CLDR-derived output in a doc, a JSDoc example, or an assertion; assert the behaviour
under test (the decimal separator here) instead of the suffix.

**Never format inline.** A bare `Intl.NumberFormat('en', …)` pins English; a bare `value.toLocaleString()` silently uses the _host_ locale rather than the app's. Both bugs shipped before THU-809.

**The hook is not optional.** Lingui's `I18nProvider` re-renders only components that read its context, so a component formatting off a module-level `getActiveLocale()` keeps rendering the outgoing locale after a language switch. `useFormatters()` subscribes via `useActiveLocale()`; `getFormatters` is memoized per locale, so its result is referentially stable and safe in a dependency array.

**Parse through `toDate`, never `new Date(str)`.** `new Date('2026-08-26')` is UTC midnight, so a bare `YYYY-MM-DD` renders as the previous day anywhere west of Greenwich. `toDate` gives date-only strings an explicit local midnight.

**No date library.** (The one exception is `react-day-picker`, with its `date-fns` dependency, as the calendar widget in `src/components/ui/calendar.tsx`; every rendered date still goes through `useFormatters`.) `Intl` carries full CLDR, so a new locale needs no code. Pattern-based formatters (dayjs, date-fns) can't replace it: the pattern is ours and encodes English word order — `format('dddd, MMM D')` yields "Mittwoch, Aug. 26" in German, where CLDR gives "Mittwoch, 26. Aug.".

`time` takes `hour12` explicitly rather than defaulting to the locale's convention, because the choice is the user's `time_format` setting — an en-US user preferring 24-hour is the whole point of having it. Everything else the layer renders is locale-derived, so nothing else takes an override. `temperature_unit` is a unit _conversion_ rather than a format and stays with the weather widget.

Expect output to vary more than English suggests: German and Japanese don't abbreviate thousands, so `256K` becomes `256.000` and `25.6万`. Assertions on formatted output should pin the locale — `getFormatters('en')` — rather than rely on negotiation. `bun test` runs in UTC, so hardcoded day-of-month expectations are stable there but not in the browser.

### Units and their defaults

Four synced settings describe how the user wants quantities shown: `distance_unit`, `temperature_unit`, `time_format`, `currency`. Their values are derived from CLDR, keyed on an ISO 3166-1 alpha-2 region.

```ts
unitDefaultsForRegion('GB')
// { distanceUnit: 'imperial', temperatureUnit: 'c', timeFormat: '24h', currency: 'GBP' }
```

**Distance and temperature are separate CLDR categories.** `measurementSystem` puts US and LR on `US` and GB and MM on `UK`; `measurementSystem-category-temperature` is a different list — US, BS, BZ, KY, PR, PW — and explicitly overrides LR and MM back to metric. Britain is imperial for road distance and Celsius for weather, and modelling the two as one field is what made the retired `units-by-country.json` wrong on eight regions. `src/i18n/region-units.ts` transcribes both lists plus a region→currency map from `cldr-json`; refresh them from upstream when a country changes currency.

**Hour cycle is computed, never stored — but the tag must carry no script subtag.** ICU keys its hour-cycle data on `language-REGION`, so a maximized tag falls off the lookup path and silently resolves to the root default: `en-GB` is `h23` while `en-Latn-GB` is `h12`, and `es-MX` is `h12` while `es-Latn-MX` is `h23`. `tagForRegion` drops the script for this reason and has a regression test on GB and MX.

**Defaults are seeded, not fetched.** `useUnitDefaults` (mounted beside `useAppLanguage` in `app.tsx`) writes each unset setting with `recomputeHash`, exactly as the `language` setting is seeded — so reconcile's `wouldOverwriteUserValue` guard preserves it, a reset means "back to auto", and two devices cannot ping-pong the synced rows. The region comes from `location_country_code`, then the first `navigator.languages` tag carrying a region, then the app locale. The middle step matters: the app ships one `en` catalog for every English-speaking region, so a British user resolved through the locale alone would maximize to `US`.

Judge seedability **per setting**, not across the group — a user who picks a currency by hand should still get distance, temperature and time seeded.

**Write groups of settings with `updateSettings(db, { … })`, not several `setValue` calls.** Each `setValue` opens its own transaction and SQLite rejects a `begin` while one is open, so `Promise.all` over four of them fails three. Sequential awaits work but leave the group non-atomic.

**Option labels come from `useUnitLabels()`**, never from the stored token. Names that `Intl` has no API for — "Metric", "Imperial", "Celsius", "Fahrenheit" — are `msg` descriptors; symbols come from `Intl.NumberFormat` with `unitDisplay: 'short'`. Not `narrow`: English narrows Fahrenheit to a bare `°`, and Japanese and Portuguese spell "mile" out in full. Currency names use `Intl.DisplayNames` and symbols come from `formatToParts`, which is locale-dependent (pt-BR writes USD as `US$`).

**Never resolve a region from a country name.** `location_country_code` is written from the geocoding provider's own `country_code`, which it returns independently of the request language. The display name in `location_name` localizes; the code does not.

**`date_format` is retired** (THU-810). CLDR already knows each locale's date pattern, and the three patterns the setting offered were a strictly worse subset. Existing rows are left in place, unmanaged.

### The `X-App-Language` header

The client sends the **already-resolved** locale — a single tag, not a preference list — on every app-backend request (`src/lib/http.ts`, `src/lib/auth-token.ts`, `src/contexts/auth-context.tsx`), and on every admin-server request (`admin/api/admin-http.ts`), where invitation emails go out in the admin's language. The backend forwards rather than re-negotiates. Three backend paths read it: link previews (below), transactional email (`resolveEmailLocale`, next section), and the hosted agent, whose system prompt names the validated locale's language as the reply fallback (`backend/src/hosted-agent/system-prompt.ts`).

- **The backend validates it against `negotiableLocales`, never trusts it.** `matchExactLocale` (`shared/i18n/locales.ts`) returns the set's _own_ tag or null, so a client-controlled string can never reach an outbound request. That is what makes it safe for `shared/i18n/accept-language.ts` to build the `Accept-Language` we present to arbitrary third-party pages when generating link previews (THU-823). Matching is exact on purpose — no base-language fallback, unlike `matchLocale`, which negotiates _browser_ tags.
- **`negotiableLocales` lives in `shared/i18n/locales.ts` because both ends trust it.** Don't re-derive it from `appLocales`: that set includes the `en-XA` pseudo-locale, so filtering it yourself is how the pseudo-locale leaks into a real code path. The module stays free of runtime imports so the Lingui CLI can load it outside Vite.
- **It is an outer-hop header, exactly like `X-App-Version`.** It must never become a `/v1/proxy` passthrough header, or it would leak to external LLM/MCP upstreams — hence its entry in `skipHeaders` (`src/lib/proxy-fetch.ts`).

Geocoding (`/v1/locations`) is deliberately _not_ on this path — it takes an explicit language argument instead, because the call site sometimes needs English on purpose to keep location matching stable (see THU-847).

### Transactional email (backend)

The templates in `backend/src/emails/` (plus `email-layout.tsx`, which is shared chrome) are the main place the backend authors user-facing prose. Most other responses return a code the client translates at its display boundary — but not all: the 429 in `backend/src/waitlist/routes.ts` sends English `message` text that `use-sign-in-form-state.ts` renders verbatim, so a German user can still get a German email and an English toast from one click. THU-824 did not cover that. The email setup has its own Lingui wiring, and it differs from the frontend's in three ways that will bite if you assume otherwise.

**No macros. Ever.** Bun has no Babel pass, so `@lingui/react/macro` and `@lingui/core/macro` resolve to Lingui's stub and throw when called. `shouldSkipEmail()` returns true whenever `RESEND_API_KEY` is unset (the usual dev setup) or `NODE_ENV === 'test'` — it never checks for `development` as such — so the send helpers are skipped in exactly the environments where you would notice, and a macro there surfaces first _in production, on the sign-in path_. `render.test.tsx` renders the templates directly and would catch a macro in one of them, but nothing covers the send helpers. Backend copy therefore goes through the plain runtime, `i18n._({ id: 'English text' })`, and `backend/eslint.config.js` bans the macro specifiers outright. Extraction is unaffected: `@lingui/babel-plugin-extract-messages` matches `i18n._` by identifier name, so a parameter named `i18n` extracts exactly like the imported singleton.

**A second catalog and a compile step.** `backend/lingui.config.ts` owns `backend/src/emails/locales/{locale}/messages.po` — separate from the root config because `lingui compile` has no per-catalog filter, only `--config`. `compileNamespace: 'ts'` emits a `messages.ts` beside each `.po`, and that is what the backend imports: without Vite there is no `.po` loader. Both files are committed — nothing in the backend's dev, build, or deploy path runs Lingui, so a gitignored catalog is a missing import on a fresh clone. `bun run i18n:extract` refreshes both catalogs and recompiles; CI's `i18n:check` gates both. The generated files are excluded by `backend/.prettierignore` and skipped by `scripts/license-headers.ts`. `.github/workflows/ci.yml` lists `backend/src/emails/**` in its localization path filter, without which `i18n:check` never runs on a backend-email-only PR, and its backend test glob matches `*.test.tsx` so `render.test.tsx` actually executes.

**The locale comes from `X-App-Language`, not a persisted column** (THU-824). Every send but the invitation happens inside a request made by the recipient's own client (an invitation goes out from the inviting admin's request, in the admin's language), and most of the emails go to people who have no `user` row yet — a `user.locale` column would be `NULL` for exactly those recipients. The synced `language` setting is no help either: `settings.value` is listed in `encryptedColumnsMap`, so it is unreadable server-side. `resolveEmailLocale` validates the header against the shipped locales rather than re-negotiating: the client already resolved a tag, so `de-AT` is an English email, not a German one. It also refuses `en-XA` — `/v1/waitlist/join` is unauthenticated and takes the recipient from the body, so honouring the pseudo-locale over the wire would let anyone mail a third party gibberish; the preview and the render tests reach it through `getEmailI18n` directly. Better Auth hands `sendVerificationOTP` the endpoint context; read it with `ctx.getHeader('X-App-Language')`, which covers both the `headers` and `request` call shapes. A **server-side** `auth.api.sendVerificationOTP({ body })` call has no context of its own, so pass the header explicitly or the email silently falls back to English. Pass _only_ that header, never the caller's inbound bag (see `sendApprovedMagicLinkEmail` in `backend/src/waitlist/routes.ts`): forwarding cookies and `authorization` across an internal boundary is bad enough, and a stray `x-api-key` alone trips the api-key plugin's before-hook and fails the send.

Build per-locale `I18n` instances with `getEmailI18n(locale)`, never a module-global `i18n.activate()` — the backend serves concurrent requests and one shared active locale would let one request's language leak into another's email.

### Constraints

- **No `select` / `selectOrdinal`.** The `po-gettext` catalog format cannot express them (see the rationale in `lingui.config.ts`). Plurals use `<Plural>` / `plural()`, which map to native gettext plural forms.
- **Don't reword while extracting.** The English source _is_ the id, so a copy edit orphans its translations — and 30 Playwright selectors in `e2e/` match on English text. Copy changes belong in their own commit.
- **Thrown Errors stay English; the display boundary translates.** Localizing internal control flow buys nothing. Code-mapped user copy (`otp-error-messages.ts`) is display, not control flow, and is translated.
- **Model-facing text stays English**: widget contracts in `src/widgets/*/instructions.ts`, skill instructions, system prompts, and the citation/widget schema messages. One language means no translation drift in behaviour-critical prompts. The model's _replies_ are a separate question — the `# Language` section (`shared/i18n/language-instruction.ts`, used by `src/ai/prompt.ts` and the hosted agent) directs it to answer in the conversation's language, falling back to the app language. That is an instruction, not a translation: the prompt body it sits in stays English, and so does the injected date, which formats with `sourceLocale` for the same reason.
- **Dev-only surfaces are excluded** in `lingui.config.ts` (`src/devtools/**`, `src/settings/dev-settings.tsx`).
- **`label`/`description` on synced default rows** (skills, tasks, automations, agents, models) are reconciled by content hash — translating them breaks reconciliation across devices. Leave them alone; THU-811 owns that problem.

### Verifying

Switch Settings → Localization to **Pseudo-locale (en-XA)**, available in dev builds only. Anything still rendering plain English was missed. Bun tests need no provider: `src/testing-library.ts` mocks the macros with identity implementations that render the English source, so `getByText` assertions keep working.
