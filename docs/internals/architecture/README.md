# Architecture

A reference map of Thunderbolt: the components, how they talk, and where state lives. Per-subsystem pages are indexed in the [Subsystem Map](#subsystem-map).

## Key Architecture Decisions

- **Offline-first.** Local SQLite is the source of truth. The app works without network. [Standalone mode](standalone-mode.md) starts without a backend and lets users configure their own models and search provider.
- **Cross-platform.** One React codebase runs in Tauri on desktop (macOS, Linux, Windows) and mobile (iOS, Android).
- **Model-agnostic.** A model row names one of six providers: `anthropic`, `openai`, `openrouter`, `tinfoil`, `custom` (any OpenAI-compatible endpoint), or the backend's `thunderbolt` catalog (`src/settings/models/use-add-model-form.ts`). BYOK calls through `createProxyFetch` go device-direct via native HTTP on Tauri desktop and mobile by default; `proxy_enabled` opts into the backend universal proxy at `/v1/proxy` for non-loopback targets. Loopback always stays direct on Tauri. Web always proxies. Custom loopback models connect directly through `src/lib/fetch.ts`: browser fetch by default, or native HTTP on Tauri when Use Native Fetch is on. Tinfoil keeps its attested client ([tauri-shell.md](tauri-shell.md#native-http)). Managed models use `/v1/chat/*` instead.
- **Self-hostable.** The whole server stack (backend, PostgreSQL, PowerSync, Keycloak) runs via Docker Compose, Kubernetes, or Pulumi.
- **E2E encrypted.** Always on: content is encrypted before leaving the device and the server stores only ciphertext for it ([E2E Encryption](e2e-encryption.md)).

## System Diagram

```mermaid
graph TB
  subgraph LOCAL["User Device"]
    subgraph TAURI["Tauri Shell · Desktop · iOS · Android"]
      UI["React Frontend<br/>React 19 · Vite · Radix UI"]
      STATE["State & Data<br/>Zustand · TanStack Query · Drizzle"]
      AI["AI Chat<br/>Vercel AI SDK · MCP Client"]
      CRYPTO["E2E Encryption"]
      SQLITE[("SQLite<br/>Offline-first")]

      UI --- STATE
      UI --- AI
      STATE --- SQLITE
      STATE --- CRYPTO
    end
  end

  subgraph SERVER["Server Infrastructure (self-hostable)"]
    direction LR
    API["Backend API<br/>Elysia on Bun"]
    AUTH["Auth<br/>Better Auth · OTP · OIDC · SAML"]
    PROXY["Universal Proxy<br/>/v1/proxy · /v1/proxy/ws"]
    INFERENCE["Managed Inference<br/>/v1/chat · Rate Limiting"]
    PS["PowerSync<br/>Sync Engine"]
    PG[("PostgreSQL")]

    API --- AUTH
    API --- INFERENCE
    API --- PROXY
    PS --- PG
    AUTH --- PG
  end

  subgraph EXTERNAL["External Services"]
    direction LR
    LLM["LLM Providers<br/>Anthropic · OpenAI · OpenRouter · Tinfoil"]
    OAUTH["OAuth<br/>Google · Microsoft"]
    POSTHOG["PostHog<br/>Analytics"]
    RESEND["Resend<br/>Email"]
  end

  CRYPTO -- "sync (HTTPS)" --> PS
  STATE -- "REST / HTTPS" --> API
  AI -- "own key: web or Cloud Proxy on (SSE)" --> PROXY
  AI -- "own key: Tauri default (SSE)" --> LLM
  AI -- "managed models (SSE)" --> INFERENCE
  UI -- "OAuth redirect" --> AUTH

  PROXY --> LLM
  INFERENCE --> LLM
  AUTH --> OAUTH
  API --> POSTHOG
  API --> RESEND

  style LOCAL fill:#0f172a,stroke:#3b82f6,stroke-width:2px,color:#e2e8f0
  style TAURI fill:#1e293b,stroke:#3b82f6,stroke-width:1px,color:#e2e8f0
  style SERVER fill:#0f172a,stroke:#8b5cf6,stroke-width:2px,color:#e2e8f0
  style EXTERNAL fill:#0f172a,stroke:#ec4899,stroke-width:2px,color:#e2e8f0
```

> **Boundary key:** Blue = on-device · Purple = server · Pink = third-party SaaS

## Client

One React + Vite codebase targets three runtimes:

- **Browser**: Vite build served by nginx. COEP `credentialless` plus COOP `same-origin` give `SharedArrayBuffer` and the OPFS sync VFS their required cross-origin isolation (`deploy/config/security-headers.conf`)
- **Desktop**: Tauri 2 on macOS, Windows, Linux; Rust shell for deep links, haptics, auto-updater, single-instance focus, the OAuth loopback server, and the `thunderbolt` CLI installer (`src-tauri/src/lib.rs`)
- **Mobile**: Tauri 2 for iOS and Android; same JS bundle, same UI

Startup (open the database, decide whether to wait for sync, seed and reconcile defaults, run data migrations, build the HTTP client) is one function: [app-initialization.md](app-initialization.md). The send path is [chat-runtime.md](chat-runtime.md); the Rust side is [tauri-shell.md](tauri-shell.md).

Local state is Zustand plus TanStack Query, with Drizzle over WA-SQLite. WA-SQLite runs everywhere, Tauri included, because there is no native SQLite adapter: both configs in `src/db/powersync/database.ts` open with `OPFSCoopSyncVFS` where OPFS exists and `IDBBatchAtomicVFS` where it does not ([details](powersync-sync-middleware.md#local-storage)).

### The WebView Sidebar

On desktop and mobile (not web), link previews and third-party content open in an embedded Tauri `WebView`, not the system browser. Privacy trade-offs, incognito behavior, and per-platform engines: [webview.md](../../features/webview.md).

### Mini Apps

A customer's web app, deployed at its own URL, embedded as a page with a `postMessage` bridge so the chat beside it can read and act on what the user is looking at. These are cooperative apps in an iframe, unlike the WebView sidebar above, which exists for arbitrary sites that refuse framing. Web and desktop only. The registry and config model, identity, why not MCP Apps or WebMCP, and the security posture for a customer deployment: [mini-apps.md](mini-apps.md).

### The Widget System

Assistant responses embed interactive components (weather, link previews, maps, citations) through XML-like tags the parser turns into `<WidgetRenderer />` calls. Widgets live in `src/widgets/` and register into a central registry ([widgets.md](../widgets.md)).

## Backend

- **Elysia on Bun.** Routes are typed end to end and publish an OpenAPI spec at `/v1/swagger` when `SWAGGER_ENABLED=true`.
- **Drizzle ORM.** Schema-first. Migrations come from `bun db generate` and are tracked in `backend/drizzle/meta/_journal.json`; verify each new one lands in the journal.
- **Better Auth.** Magic-link (OTP), Google/Microsoft OAuth, and OIDC or SAML SSO (`AUTH_MODE`) share one session layer at `basePath: '/v1/api/auth'`. A challenge token gates the email-OTP path only: `POST /v1/waitlist/join` issues it, the client replays it as `x-challenge-token`, and the before-hook in `backend/src/auth/auth.ts` rejects a sign-in without one. Device identity is separate: an `x-device-id` header on `/v1/powersync/token` and the device routes.
- **React Email + Resend.** Transactional templates in `backend/src/emails/`, as typed React components.
- **OpenTelemetry.** Optional OTLP traces when `OTEL_EXPORTER_OTLP_ENDPOINT` is set.

### Route Prefixes

All groups mount on one Elysia app with `prefix: '/v1'` (`backend/src/index.ts`), so `/v1` comes from the mount, not the plugin; groups with no prefix of their own (encryption, preview, search, locations) sit at the top of `/v1`. Full per-route inventory: [backend-api-surface.md](backend-api-surface.md).

| Prefix                                      | Purpose                                                                                                                                |
| ------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------- |
| `/v1/api/auth/*`                            | Better Auth flows (OAuth, OIDC/SAML SSO, email-OTP, session, CLI device grant, API keys, opt-in anonymous sessions)                    |
| `/v1/auth/google/*`, `/v1/auth/microsoft/*` | Confidential-client OAuth token exchange and refresh for the Google and Microsoft integrations, so the client secret stays server-side |
| `/v1/auth/oidc/config`                      | Expected OIDC issuer origin for redirect validation (mounted only in `oidc` mode)                                                      |
| `/v1/sso/discover`                          | The SSO connections the login screen offers for an email's domain (mounted only in `oidc`/`saml` mode)                                 |
| `/v1/config`                                | Unauthenticated bootstrap config: feature flags the client needs before sign-in, plus the models every caller may use                  |
| `/v1/health`, `/v1/health/*`                | Liveness, plus token-gated deep probes for database, PowerSync, email, and models                                                      |
| `/v1/waitlist/*`                            | Waitlist join; issues the OTP challenge token                                                                                          |
| `/v1/account/*`                             | Account deletion, CLI device registration/logout, device revocation                                                                    |
| `/v1/devices/*`, `/v1/encryption`           | E2EE device registration, approval/deny, envelope exchange, node-id attestation, allowlist, canary                                     |
| `/v1/powersync/*`                           | Sync JWT issuance (`/token`) and client write upload (`/upload`)                                                                       |
| `/v1/chat/*`                                | Managed inference: `/completions` (OpenAI-shaped) and `/v1/messages` (Anthropic Messages-shaped)                                       |
| `/v1/tinfoil/*`                             | Confidential-compute inference pass-through                                                                                            |
| `/v1/proxy`, `/v1/proxy/ws`                 | Universal upstream proxy and WebSocket relay: hosted-mode egress for BYOK LLM, MCP, and page fetches                                   |
| `/v1/pro/fetch-content`                     | Exa page-content extraction                                                                                                            |
| `/v1/search`                                | Exa web search                                                                                                                         |
| `/v1/preview`                               | Link-preview metadata (POST, so target URLs stay out of access logs)                                                                   |
| `/v1/locations`                             | Geocoding lookup and lookup by id                                                                                                      |
| `/v1/agents`, `/v1/haystack/*`              | Remote agent discovery, managed-agent file fetch, and the managed-ACP WebSocket at `/v1/haystack/ws`                                   |
| `/v1/mini-apps/*`                           | Mini App registry and per-app identity tokens                                                                                          |
| `/v1/debug-transcripts/*`                   | Debug transcript upload, plus the server-to-server `/intake` endpoint                                                                  |
| `/v1/posthog/*`                             | Analytics event relay                                                                                                                  |
| `/v1/swagger`                               | OpenAPI spec (gated by `SWAGGER_ENABLED`)                                                                                              |

There is no `/v1/inference` and no `/v1/mcp-proxy`: managed inference is `/v1/chat`, and HTTP/SSE MCP uses the universal proxy in the web app and for non-loopback targets with Use Cloud Proxy on in desktop/mobile; with it off (the default), desktop/mobile sends it directly from the device (`e2e/proxy-mcp.spec.ts` asserts no MCP-specific path exists). Loopback HTTP/SSE MCP servers always connect directly in desktop and mobile. The one MCP client on the server is the hosted agent's, which calls the operator's `AGENT_MCP_SERVERS` directly ([acp-agents.md](acp-agents.md#hosted-agent)).

`createAppVersionMiddleware` enforces a minimum client version on all `/v1` routes: with `MIN_APP_VERSION` set, below-minimum clients get `426 Upgrade Required` unless the path matches `appVersionExemptPrefixes` (`backend/src/middleware/app-version.ts`). The gate is fail-closed: a new browser-redirect or header-less route must join that list or it 426s once the gate is on.

### Dev-Time Database

Backend tests and local dev can run on [PGLite](https://pglite.dev), an embedded Postgres, via `bun run db:dev` (data in `.pglite/data`). Production uses real PostgreSQL.

## Sync

PowerSync keeps a full copy of the user's data on every device. Writes hit local SQLite first; deltas stream between SQLite and the backend's PostgreSQL, against short-lived JWTs the backend issues.

Downloads and uploads use different credentials: downloads the sync JWT plus the service's sync rules, uploads the ordinary app session plus a per-operation gate in `applyOperation` ([powersync-upload-authorization.md](powersync-upload-authorization.md)).

### Two Sync Paths

| Runtime                 | Path                                                                        | Why                                                                                                                                      |
| ----------------------- | --------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------- |
| Chrome · Edge · Firefox | Custom **SharedWorker** (`ThunderboltSharedSyncImplementation`)             | Shares one sync connection across tabs; runs E2E crypto in-worker                                                                        |
| Safari · iOS · Tauri    | **Dedicated Worker** hosting the same `ThunderboltSharedSyncImplementation` | `tauri://` and iOS WKWebView rule out a SharedWorker, so `database.enableMultiTabs: true` drives a dedicated Worker over Comlink instead |

Both run the transformer in a worker and end with decrypted data in local SQLite; only the worker _kind_ differs. Where multi-tab is off (Android, and the IndexedDB fallback when OPFS is unavailable), sync runs in the tab instead, through the same transformers. Rationale and file map: [powersync-sync-middleware.md](powersync-sync-middleware.md).

### The `powersync-web-internal` Alias

`ThunderboltSharedSyncImplementation` extends `SharedSyncImplementation`, an `@internal` class in `@powersync/web`, reached through the `powersync-web-internal` alias in `vite.config.ts` (`node_modules/@powersync/web/lib`), as are `WorkerClient` and `SharedWorkerConnectionRequest`. When upgrading `@powersync/web`, follow the upgrade note in [powersync-sync-middleware.md](powersync-sync-middleware.md#accessing-powersync-internals): a breaking change produces no TypeScript error.

### Schema Split

- **Application schema**: the Postgres `public` schema, freely indexed. Better Auth's `user`, `session`, `account`, `verification`, `sso_provider`, `device_code`, `apikey`, plus `envelopes`, `encryption_metadata`, `otp_challenge`, `waitlist`, `rate_limits`, inference usage, and debug transcripts (`backend/src/db/`).
- **Synced schema**: the tables in `shared/powersync-tables.ts`, mirrored in the Postgres `powersync` schema (`backend/src/db/powersync-schema.ts`). Minimal indexes (primary key plus one `user_id` index) and no foreign keys between synced tables; the only reference each carries is `user_id`, cascading back to `user`. Composite keys `(id, user_id)` or `(key, user_id)` let defaults seed with the same id for every user ([composite-primary-keys-and-default-data.md](composite-primary-keys-and-default-data.md)).

## Third-Party Services

| Service      | Role                                                                       | Replaceable?               |
| ------------ | -------------------------------------------------------------------------- | -------------------------- |
| PowerSync    | Client-server sync                                                         | Self-hostable via Docker   |
| PostgreSQL   | Server-side store behind PowerSync and Better Auth                         | No                         |
| Keycloak     | Default OIDC provider in the self-hosted stack                             | Any OIDC-compliant IdP     |
| Resend       | Transactional email delivery                                               | Swap for any SMTP/provider |
| PostHog      | In-app analytics (user toggle)                                             | Optional                   |
| AI providers | Anthropic, OpenAI, OpenRouter, Tinfoil, and any OpenAI-compatible endpoint | Bring your own             |

## Build and Release

- **Web / enterprise**: Vite build → nginx (`deploy/docker/frontend.Dockerfile`). COEP/COOP and the other security headers live in `deploy/config/security-headers.conf` and must be included from every `location` block in `deploy/config/nginx.conf.template`: nginx drops a parent's `add_header` set as soon as a child location declares one.
- **Desktop**: `bun tauri build`; signed installers per platform. See [RELEASE.md](../../../RELEASE.md).
- **Mobile**: iOS to TestFlight, Android to Play Store Internal Track via the `release.yml` workflow.

## Subsystem Map

### Client runtime

- [App Initialization](app-initialization.md): boot sequence, and why the step order is load-bearing.
- [Chat Runtime](chat-runtime.md): one send end to end. Routing, budgets, retries, Stop, persistence.
- [The Content View](content-view.md): the side panel's four content kinds and its state machine.
- [Chat Attachments](attachments.md): files ride a turn, bytes never stored off-device.
- [Search and the Command Palette](search.md): `Cmd/Ctrl+K` over a local FTS5 index. Keyword-only, offline.
- [Voice Mode](voice.md): the spoken loop, barge-in, and the engine contract.
- [Projects](projects.md): inherited instructions, cross-chat search, assistant notes.
- [Settings and Preferences](settings-and-preferences.md): synced `settings` row vs per-device Zustand store.
- [Operator Branding](branding.md): shadcn-format theme tokens, shadows, radius, fonts, logo, links, default theme, app name and debug-transcript recipient from `/config`; follow-ups.
- [Client Auth and Session](client-auth-and-session.md): credential storage; reload, offline boot, second tab.
- [Sign-in and the Waitlist](sign-in-and-waitlist.md): one endpoint signs a user up, in, or onto the queue.
- [Identity and Access](identity-and-access.md): organization membership, how each member got in, the access check, roles, the audit log and the first admin.
- [Widgets](../widgets.md): assistant output as interactive components.
- [Mini Apps](mini-apps.md): customer web apps beside the chat, the bridge protocol, and the security posture.
- [Embedded Surface Protocol](embedded-surface-protocol.md): the one wire format for Mini Apps, artifacts and browser pages.

### Data and sync

- [Multi-Device Sync](multi-device-sync.md): the pipeline in depth.
- [PowerSync Sync Middleware](powersync-sync-middleware.md): transform-before-write and its two worker paths.
- [PowerSync, Accounts and Devices](powersync-account-devices.md): table requirements, tokens, device identity, adding a table.
- [PowerSync Upload Authorization](powersync-upload-authorization.md): which writes, and which columns, the server accepts.
- [The Data Access Layer](data-access-layer.md): SQLite views client-side, real tables server-side.
- [Reconciled Defaults](reconciled-defaults.md): changing a shipped default without clobbering user edits.
- [Composite Primary Keys and Default Data](composite-primary-keys-and-default-data.md): why some tables key on `(id, user_id)`.
- [Client Data Migrations](client-data-migrations.md): why content migrations run on-device, and adding one.
- [End-to-End Encryption](e2e-encryption.md): key hierarchy, device approval, ciphertext columns.
- [E2EE Threat Model](e2ee-threat-model.md): adversaries, security claims, and the C/A ids findings cite.
- [Red-Team Harness](red-team-harness.md): how arguments for a vulnerability become executed proof.
- [Delete Account and Revoke Device](delete-account-and-revoke-device.md): the hard-delete paths.
- [User Data Export Format](export-format.md): the versioned backup archive (and legacy JSON) behind Export My Data.

### Agents, models and tools

- [System Prompt, Tools and Citations](prompt-and-tools.md): what a model sees, and the `[N]` citation contract.
- [Memory and Session Recall](memory-and-session-recall.md): the account-wide memory document, its tools and limits, and search over earlier chats.
- [External Memory Providers](memory-providers.md): MCP memory services in place of the built-in document, and how devices agree on one.
- [Skills](skills.md): instruction rows, `/slug` tokens, catalog vs body.
- [HTML Artifacts](artifacts.md): model-authored HTML, sandboxed and verified.
- [MCP Connections](mcp-connections.md): data model, three transports, OAuth, silent breakage.
- [Thunderbolt MCP Server](thunderbolt-mcp.md): the read-only MCP endpoint: the desktop app's loopback endpoint, plus remote access over iroh on every platform, with the loopback security checks, approval prompt and tools.
- [ACP Agents](acp-agents.md): three agent kinds, transport routing, the iroh trust model.
- [Organization Resources](org-resources.md): admin-set connections, models, skills and agents; server-only tables, one member read, checks at use.
- [The In-Browser Agent Harness](in-browser-agent-harness.md): the Pi agent, its virtual filesystem, its workspace jail.

### Backend surface

- [Backend API Surface](backend-api-surface.md): per-route module, auth, rate limit, version gate, add-a-route checklist.
- [Managed Inference](managed-inference.md): admission, pricing, the usage ledger, confidential usage metering.
- [The Universal Proxy](universal-proxy.md): the endpoint pair for BYOK, MCP and ACP upstreams.
- [Debug Transcripts](debug-transcripts.md): what the opt-in report captures, redacts, and caps.
- [Self-hosting the iroh relay](iroh-relay-self-hosting.md): the CLI↔app bridge relay, and running your own.

### Native shell

- [The Tauri Shell](tauri-shell.md): invoke commands, capability manifest, window setup, platform predicates.
- [The WebView Sidebar](../../features/webview.md): privacy trade-offs, incognito, per-platform engines.

### Code structure and contracts

- [The `shared/` Module](shared-module.md): what belongs there, and how three tsconfigs import it.
- [Frontend Structure](../development/frontend-structure.md): where a new file goes in `src/`, and `components/ui/` conventions.
- [Error Handling](../development/error-handling.md): the three boundaries allowed to catch.
- [Integrations](../development/integrations.md): connected accounts as model-callable tools.

### Beyond this directory

- [Quick Start](../development/quick-start.md) and [Testing](../development/testing.md): schema rules, tests, the things that bite.
- [Authentication](../../../backend/docs/authentication.md) and [Rate limiting](../../../backend/docs/rate-limiting.md): session minting and limiter tiers.
- [CI and Preview Environments](../development/ci-and-previews.md): which check verifies what, which preview answers what.
- [Self-hosting configuration](../../self-hosting/configuration.md): every environment variable named on this page.
