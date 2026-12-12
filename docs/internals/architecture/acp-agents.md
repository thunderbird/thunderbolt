# ACP Agents

Thunderbolt can hand a chat thread to an external coding agent instead of the built-in AI-SDK
pipeline. The wire is the [Agent Client Protocol](https://agentclientprotocol.com) (ACP): JSON-RPC
over a bidirectional byte stream. Client library: [`src/acp/`](../../../src/acp); the agent the CLI
serves (`thunderbolt acp serve`) is in [cli/README.md](../../../cli/README.md).

## Four kinds of agent, four places rows live

`AgentType` ([shared/acp-types.ts](../../../shared/acp-types.ts)) has four members.

| Type           | What it is                                                      | Where the row lives                                                                                        |
| -------------- | --------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------- |
| `built-in`     | The in-process Thunderbolt assistant. No ACP wire is involved.  | Nowhere: a hardcoded constant, `builtInAgent` in [src/defaults/agents.ts](../../../src/defaults/agents.ts) |
| `remote-acp`   | An agent the user added in Settings → Agents                    | Synced `agents` table; credentials in the local-only `agents_secrets`                                      |
| `managed-acp`  | An agent the member reaches through a backend route             | Local-only `org_agents`, from `GET /v1/org/resources` (a Haystack pipeline or an admin's org agent)        |
| `managed-http` | The backend's hosted agent (`POST /v1/agent/chat`), no ACP wire | Local-only `agents_system`, same as `managed-acp`                                                          |
| org agent      | An ACP agent the org admin granted one of the member's groups   | Local-only `org_agents`, replaced from `GET /v1/org/resources` on start, focus and every five minutes      |

- An org agent is a `managed-acp` agent whose row carries a `category`; it reads as a system agent,
  read-only to the member. An admin's agent points at `/v1/org/agents/ws` and a Haystack pipeline at
  `/v1/haystack/ws`. The one exception is a deployment agent with its own URL, which stays
  `remote-acp`. See [Org agents](#org-agents).
- The local-only tables sit under `localOnlyTables` in
  [src/db/powersync/schema.ts](../../../src/db/powersync/schema.ts) and never leave the device:
  deliberate for `agents_secrets` (API keys), structural for `agents_system` and `org_agents` (the
  backend is source of truth, so a synced cache would only create conflicts).
- The synced `agents` table is **not** in `encryptedColumnsMap`
  ([e2e-encryption.md](e2e-encryption.md)).

### How `agents_system` is hydrated

[src/db/seeding/seed-agents.ts](../../../src/db/seeding/seed-agents.ts), `refreshSystemAgents`:

| `GET /v1/agents` returns                  | Effect                                                                |
| ----------------------------------------- | --------------------------------------------------------------------- |
| 200                                       | Upsert and prune; flag the row named by `defaultAgentId` `is_default` |
| 401 / 403                                 | Clear the table; the caller cannot see system agents                  |
| Anything else (network, 5xx, parse error) | Leave existing rows alone, so an offline user keeps the list they had |

Anonymous sessions run discovery too: the backend answers with its `anonymousSafe` agents when
`ALLOW_ANONYMOUS_AGENT_DISCOVERY` is on, and a 403 otherwise. Signing in starts a new refresh and
aborts the anonymous one, which checks its signal before writing, so a late anonymous answer never
overwrites the signed-in rows.

A changed `url` or `transport` also clears that agent's stored ACP session ids and drops the warm
connection from the adapter cache: ids minted by the old endpoint mean nothing to the new one.

## One adapter per agent, many threads

`connectToAgent` ([src/acp/connect.ts](../../../src/acp/connect.ts)) returns an `AgentAdapter` whose
`fetch(init, ctx)` yields a streaming `Response` in AI-SDK shape. `built-in` short-circuits to
`createBuiltInAdapter`, `managed-http` to `createManagedHttpAdapter`
([src/acp/managed-http-adapter.ts](../../../src/acp/managed-http-adapter.ts)), which posts the chat
body through the authenticated app client and returns the endpoint's UI message stream unchanged,
and everything else to `connectAcpAdapter` ([src/acp/acp-adapter.ts](../../../src/acp/acp-adapter.ts)).
The rest of this section is about the ACP adapter.

> One adapter owns one transport, one `ClientSideConnection`, and one `initialize`, and multiplexes
> many per-thread ACP sessions over it.

- **Per-thread state travels on each `fetch`, not on connect**: ACP session id, permission callback,
  side-effect sink. That is what lets every thread on one agent share one socket.
- **`session/update` notifications route by `sessionId`**, so concurrent streams cannot bleed.
- **Session ids persist on `chat_threads.acp_session_id`** ([src/db/tables.ts](../../../src/db/tables.ts))
  and resolve lazily on first send: `session/resume`, degrading to `session/load`, degrading to
  `session/new`.
- **An agent advertising neither `resume` nor `loadSession`** also gets the prior transcript seeded
  as context on the first send, so the fresh session is not blind.
- **`initialize` races the transport's terminal-close signal and a 30s budget.** 30s is generous
  because upstream containers cold-start slowly, and it bounds the handshake only: the
  prompt/streaming phase is legitimately long and is torn down via the transport.

### The generation invariant

[`AdapterSlot`](../../../src/acp/adapter-slot.ts) owns one replaceable adapter _generation_, fencing
every async transition on a monotonic counter:

> A terminated connection is rebuilt as a complete generation (transport, `ClientSideConnection`,
> `initialize`, and session attachment together), never by swapping a fresh transport underneath
> live JSON-RPC state.

Half-swapping would leave request ids, session ids and pending promises pointing at a peer that
never heard of them. A `connect()` resolving after a newer rebuild fails its `generation` check,
disconnects and throws.

[`adapter-cache.ts`](../../../src/acp/adapter-cache.ts) holds one slot per agent id. On termination it:

- clears the agent's advertised commands;
- cancels its pending permission prompts;
- registers a background rebuild with the reconnect scheduler, unless the termination carries
  `retryable: false` (redialing the same endpoint cannot succeed).

`disposeAdapter` / `disposeAllAdapters` are the real teardown path (agent disabled or deleted,
config edited, sign-out). `clearLocalData` calls the latter first so no transport survives an
identity change ([delete-account-and-revoke-device.md](delete-account-and-revoke-device.md)).

### A disabled or deleted agent gets no new prompt

An open chat holds the `Agent` object it picked. Disabling or deleting the agent, in Settings or
through a sync from another device, never updates that object, so the client rereads the row with
`isAgentActive` ([src/dal/agents.ts](../../../src/dal/agents.ts)). A custom agent must be enabled and
not soft-deleted. A system agent must still be listed by discovery. These places check it:

- `connectToAgent`, before it opens any new connection. A send, the commands warm-up and a
  background rebuild all go through it, so none of them dials a disabled or deleted agent.
- The ACP adapter, before `initialize`, before each `session/new`, `session/resume` or
  `session/load`, and right before each `session/prompt`. A sync can land while the transport opens
  or a session is set up, and a cached connection never goes back through `connectToAgent`.
- The send path (`createAgentRoutingFetch`), before it saves the user turn and again just before
  `adapter.fetch` or `adapter.compact`. The second read is the last one for the hosted agent, which
  posts as soon as `adapter.fetch` runs.
- `useWarmAcpCommands`, before it opens a session on a cached connection.

A refused send fails with the `agent-unavailable` chat error and is not retried. If its prompt was
already saved, it is flagged like a stopped prompt, so the auto-run never sends it after a reload to
whatever agent the thread falls back to.

The race point is the last read before the prompt goes out: right before `session/prompt` for an
ACP agent, right before `adapter.fetch` for the hosted agent. Nothing awaits between that read and
the dispatch.

A prompt dispatched before the change lands is already in flight. Disabling or deleting the agent on
this device disposes the adapter, which ends the prompt. A change synced from another device lets it
finish, and does not dispose the cached connection either: it sits idle until it closes, and is
never rebuilt. A connection that was already opening when the agent was disabled or deleted may
finish opening its transport, but it is closed before the ACP handshake.

The chat keeps the disabled or deleted agent selected. Falling back on its own could hand the
history to an agent the user never chose for that chat, so the user picks another one in the header
instead.

A stopped prompt closes its local stream and removes its notification and permission handlers immediately.
The adapter keeps the session occupied until the remote prompt resolves or rejects: a second prompt or
configuration change is rejected during that interval, so late output from the cancelled turn cannot enter
a later reply. Other sessions on the shared connection remain usable.

### Retry budget and terminal close codes

[`reconnect-scheduler.ts`](../../../src/acp/reconnect-scheduler.ts) schedules bounded, coalesced
rebuilds:

| Knob                                    | Value                  |
| --------------------------------------- | ---------------------- |
| Backoff                                 | exponential, 1s to 30s |
| Attempts                                | at most 6              |
| Concurrent rebuilds                     | at most 2              |
| Uptime before the attempt budget resets | 30s                    |

The uptime threshold exists because the CLI bridge spawns one subprocess per accepted connection: a
bridge that accepts then dies must keep draining the budget, not earn a fresh redial each cycle.

[`websocket.ts`](../../../src/acp/transports/websocket.ts) treats close codes **`1000`, `1011`, `4001`,
`4002` and `4003`** as terminal. `1000` counts because it is the bridge deliberately shutting down,
and redialling would resurrect a doomed subprocess on a dead endpoint. The verdict travels as a
typed [`TransportTerminationError`](../../../src/acp/termination.ts), and as JSON inside the message,
because connect rejections reach the chat layer as a bare string.

### Translation and commands

- [`translators/acp-to-ai-sdk.ts`](../../../src/acp/translators/acp-to-ai-sdk.ts) converts ACP
  `session/update` notifications into the AI-SDK v5 UI message stream (`data: <json>\n\n` chunks)
  `DefaultChatTransport` already consumes, coalescing text deltas on a 200 ms flush. It is the only
  seam where ACP stream events become UI message parts.
- `available_commands_update` is captured at the adapter's session router rather than in a prompt's
  stream. The slash menu uses the latest agent-wide list in
  [`agent-commands-store.ts`](../../../src/acp/agent-commands-store.ts), keyed by agent id.
  Session-specific controls use the owning session's list in
  [`session-state-store.ts`](../../../src/acp/session-state-store.ts); one thread advertising
  `/compact` must not enable it in another. Termination clears both stores.
- Remote and managed agents get project instructions folded into the prompt text but no project tool,
  because ACP has no system channel ([projects.md](projects.md)).

### Context compaction

The ACP agent owns its context and compaction policy. Thunderbolt advertises
`clientCapabilities.session.compaction: {}` and displays `compaction_update` and
`compaction_summary_chunk` as persistent `data-acp-compaction` message parts. An entity is keyed
by agent, session, and compaction ID: later notifications patch it in place, including idle
updates and history replay. Omitted fields retain their value, `null` clears them, summary
arrays replace prior content, and chunks append. Unknown status strings remain stored and
receive a generic presentation. A completed update without a summary still gets a completion row.

These summaries are presentation data, never Pi checkpoints or instructions for reconstructing
the remote context. The viewer renders text and resource descriptions without loading embedded
media. Earlier conversation history remains intact. `usage_update.used` and `.size` drive the
ACP context meter independently of billing usage; unknown usage is shown as unknown. External
agents decide when to compact and whether a prompt fits their context window.

The context menu offers **Compact now** only when the current session advertises `/compact`.
It sends the native command through the normal prompt/cancellation path. Optional instructions
are offered only when the command declares input support. Command prompts bypass project/skill
decoration and transcript replay so the agent receives the slash command verbatim. A command
that fails or completes silently is never automatically retried. Agents without structured
notifications can still describe the result through ordinary messages.

The frontend pins ACP SDK **1.9.0**, which provides native compaction validation while retaining
the existing `ClientSideConnection` API. SDK 2.x changes that API and needs a separate migration;
the CLI and backend keep their independent dependencies.

## Transport routing

`openTransport` ([src/acp/transports/index.ts](../../../src/acp/transports/index.ts)) picks a socket
from the agent type and the runtime, in order:

| #   | Condition           | Socket                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| --- | ------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1   | `transport: 'iroh'` | Dials a peer bridge by NodeId or ticket. No URL, proxy, or bearer routing applies.                                                                                                                                                                                                                                                                                                                                                                                                              |
| 2   | `managed-acp`       | Haystack pipelines and admin org agents, native to the URL. The auth token rides as a `thunderbolt.bearer.<token>` entry beside the `thunderbolt.v1` carrier ([shared/ws-bearer.ts](../../../shared/ws-bearer.ts)), only to the active backend's origin. A pipeline elsewhere gets only the carrier, and an admin agent elsewhere is refused before any socket opens, with or without an `httpClient`. With no `httpClient` wired (true Standalone) a pipeline opens and offers no subprotocol. |
| 3   | `remote-acp`        | The member's own agents. `createProxyWebSocket` ([src/lib/proxy-fetch.ts](../../../src/lib/proxy-fetch.ts)) reads Use Cloud Proxy per connection: Tauri defaults to direct `new WebSocket()`; ON uses `${cloudUrl}/proxy/ws`. Loopback is always direct on Tauri. Web always uses the proxy.                                                                                                                                                                                                    |

- Rule 2 ignores the universal-proxy toggle: the endpoint is the cloud backend itself, and the
  toggle governs _external_ traffic. Tunnelling through `/v1/proxy/ws` breaks auth, because the
  relay strips every `thunderbolt.*` subprotocol entry before dialling upstream (the namespace is
  server-side plumbing and must not leak to an upstream handshake), so the credential never arrives.
- The bearer rides a subprotocol because browsers cannot set `Authorization` on `new WebSocket()`,
  and unlike the URL it is not logged by default.

### The relay will not carry a loopback bridge

- `validateWsTarget` ([backend/src/proxy/ws.ts](../../../backend/src/proxy/ws.ts)) rejects any target
  that is not `wss:`, plus `localhost`, `*.localhost`, and any private address; the upgrade handler
  turns both verdicts into a bare HTTP 400.
- The `wss` CLI bridge binds `127.0.0.1` and prints `ws://127.0.0.1:<port>/?token=…` as the URL to
  paste into the app.
- **Plain `ws://` works only for a local bridge at its default port (`8839`) on the same computer
  as the desktop app. It stays direct even with Use Cloud Proxy on.**
- With Use Cloud Proxy on, external agents need a public `wss://` address. LAN agents need a
  `wss://` address with Use Cloud Proxy off on desktop/mobile. Loopback always bypasses the proxy.

The relay restricts targets to prevent SSRF. The bridge uses loopback because it spawns subprocesses.
The form's URL validation accepts `ws://` except on Tauri iOS, where ATS blocks cleartext
([validate-agent-url.ts](../../../src/components/settings/agents/validate-agent-url.ts)).
At connection time, the webview CSP blocks `ws://` targets outside its explicit allowlist
([src-tauri/tauri.conf.json](../../../src-tauri/tauri.conf.json)).

"Test connection" covers WebSocket endpoints only (iroh is verified on first chat).
[`connection-test.ts`](../../../src/acp/connection-test.ts) calls `openWebSocketTransport`
directly, skipping `openTransport`'s routing, because a custom agent carries its own auth and never
needs a backend credential. The probe opens a webview socket on Tauri, so the same CSP restrictions
apply. A blocked target fails the test and cannot be saved. A passing test does not verify
the proxy path.

For a bridge on another device, use `--transport iroh`; on web, use iroh even on the same device.

## iroh: identity, pairing, and trust

The iroh transport ([src/acp/iroh/iroh-transport.ts](../../../src/acp/iroh/iroh-transport.ts)) dials a
`thunderbolt acp --transport iroh` bridge over a relay, encrypted end to end to its NodeId.

- The dial runs in a Rust→wasm client (`crates/thunderbolt-acp-client`, lazy-loaded on first use)
  because iroh has no browser TS SDK.
- One relay endpoint is shared across every iroh agent, each opening its own bidirectional stream.
- The stream is a raw byte pipe, so the transport adds ndjson framing for ACP JSON-RPC objects.
- **The ALPN must match byte for byte.** Both ends derive it from `irohAlpnFor`
  ([shared/iroh.ts](../../../shared/iroh.ts)) as `thunderbolt/<protocol>/0`, so an ACP client cannot
  drive an MCP bridge: the QUIC handshake is refused.
- Each protocol gets its own secret key file under `~/.thunderbolt/iroh/`
  ([cli/src/iroh/paths.ts](../../../cli/src/iroh/paths.ts)): `identity` for ACP, `identity-<protocol>`
  otherwise, the legacy name kept so existing ACP pairings survive. Different NodeIds mean a stale
  address cannot resolve the wrong process.

### Two trust layers

An updated CLI bridge admits a peer whose handshake-authenticated NodeId is in **either** place
([cli/src/iroh/bridge.ts](../../../cli/src/iroh/bridge.ts), `isConnectionAllowed`):

| Layer                    | Source                                                          | Notes                                                                                                                                                                                                          |
| ------------------------ | --------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Account allowlist        | `GET /v1/devices/allowlist`, fetched with the stored credential | Admits only trusted, non-revoked `normal` app devices on the account. Bridge rows remain listed for self-revocation. Cached in memory, refreshed on a 45s heartbeat. Checked first, and short-circuits.        |
| Manual `iroh allow` file | A newline-delimited NodeId list                                 | Mandatory for another CLI's bridge identity, Standalone (no account), cross-account, and CI use. When the CLI has no credential the account layer is simply absent and the bridge falls back without erroring. |

The server lists bridge rows apart, in `bridgeNodeIds`, so no CLI version admits them. A CLI from before that split reads only `nodeIds`, does not find its own row there, and turns account auto-trust off until it is upgraded and restarted; its manual `iroh allow` file keeps working.

#### Self-enrollment: no manual `iroh allow` for your own app devices

- `ensureSelfEnrollment` ([src/lib/iroh-enrollment.ts](../../../src/lib/iroh-enrollment.ts)) posts the
  app's dialer NodeId to `POST /v1/devices/me/node-id`, which pins the write to the session's bound
  device. A session can only declare its _own_ NodeId, and declaring one you cannot dial as grants
  nothing (proof of possession is the QUIC handshake).
- Best-effort: the transport awaits it before dialling but it warns rather than rejects, and the
  add-agent panel posts through `fireAndForgetSelfEnrollment`, so a failure never blocks the add.
  Manual pairing is the fallback.
- The bridge registers via `POST /v1/devices/bridge`, creating a
  `device_type = 'bridge'` row named after the host. Updated CLI bridges use it for self-revocation
  only, because registration accepts an account credential with no device-bound session.
  Registration is subject to the per-account device cap (422) and
  refuses to resurrect a revoked identity (409, surfaced as `BridgeDeviceRevokedError` telling the
  user to remove it in Settings → Devices). Lifecycle:
  [powersync-account-devices.md](powersync-account-devices.md).

#### Revocation is mid-session, not just at connect

Each heartbeat re-checks open connections against the refreshed allowlist and closes those no longer
allowed. If the refresh omits the bridge's _own_ NodeId, the account has revoked this device:
auto-trust switches off entirely and every same-account session is torn down. Manual-file peers
survive, because manual trust is independent.

#### Pre-handshake budget

| Limit                     | Value                     | Scope      |
| ------------------------- | ------------------------- | ---------- |
| Connections               | 10 per 10s sliding window | per remote |
| Concurrent TLS handshakes | 16                        | global     |

A fresh identity per connection defeats the per-remote budget; the global cap is the CPU backstop
that holds regardless of identity. A separate ceiling of 16 concurrent agent subprocesses
([cli/src/commands/bridge.ts](../../../cli/src/commands/bridge.ts)) bounds what an _admitted_ peer can
spawn, so it is not part of this budget.

### The client secret is plaintext in localStorage

The app's iroh secret key lives at `iroh_acp_client_secret` in `localStorage` so the NodeId stays
stable and a bridge operator allowlists the app once. That secret _is_ the bridge access credential:
XSS-exfiltratable, and it outlives any patched XSS. The source file says so, with a TODO to move it
behind the encryption middleware.

`clearIrohClientSecret` wipes it, called from `clearLocalData` on sign-out, account deletion and
device revocation. It also bumps a generation counter so a bind still in flight cannot re-persist the
cleared secret.

## Backend: discovery and managed agents

### `GET /v1/agents`

[backend/src/agents/routes.ts](../../../backend/src/agents/routes.ts) answers with
`{ version: '1', agents, allowCustomAgents, defaultAgentId? }`.

- Unauthenticated callers get 401. Anonymous sessions get 403 `ANONYMOUS_DISCOVERY_FORBIDDEN` unless
  `ALLOW_ANONYMOUS_AGENT_DISCOVERY` is on, in which case they see only descriptors flagged
  `anonymousSafe` (today the hosted agent). On a 403 the client clears `agents_system` and falls
  back to the agents it has without discovery.
- `defaultAgentId` names the agent new chats should open on, and is present only when the caller
  can see it: the hosted agent, when it is on and `ENABLED_AGENTS` allows it.
- `version` exists so the shape can evolve.
- `allowCustomAgents` mirrors the env below so a deployment can hide "+ Add Custom Agent" without a
  client build.

Visibility settings ([backend/src/config/settings.ts](../../../backend/src/config/settings.ts)):

| Env                      | Effect                                                                                                                                               |
| ------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------- |
| `ENABLED_AGENTS`         | Comma-separated descriptor ids to expose. Empty means all registered. Also filters Haystack pipelines, by slug, in the org resources and the socket. |
| `ALLOW_CUSTOM_AGENTS`    | Echoed into both the discovery response and `GET /v1/config`; the UI hides the add-agent affordance when false.                                      |
| `DISABLE_BUILT_IN_AGENT` | Surfaced **inverted** on `GET /v1/config` as `builtInAgentEnabled`; the client then omits the built-in agent from its agent list.                    |

Providers live in a module-level registry
([backend/src/agents/discovery.ts](../../../backend/src/agents/discovery.ts)). Registration is
side-effectful (`createHostedAgentRoutes()` registers during construction) and idempotent on `id`, so
HMR and repeated test setup cannot double-register. Haystack no longer registers one: its pipelines
reach the app as org agents only, since `composeAllAgents` doesn't dedupe and a pipeline would list
twice. Until a device's first discovery refresh prunes its old `agents_system` row, it can still show
twice; a thread resolves to the first match, on the same URL. A provider whose `list()` throws is logged and
skipped.

`buildWebSocketUrl` derives descriptor scheme and host from `x-forwarded-proto` /
`x-forwarded-host`, so dev (`ws://localhost:8000`) and production behind a TLS proxy
(`wss://host/v1/...`) both work with no env pinning.

### Haystack / Deepset

One of the two managed-agent providers today, alongside the hosted agent below. Each entry in the
`HAYSTACK_PIPELINES` JSON array is imported once, at boot, as an `org_agent` row with
`origin = 'deployment'` on the Haystack deployment connection
([backend/src/org/deployment-import.ts](../../../backend/src/org/deployment-import.ts)), and the
member's app gets it from `GET /v1/org/resources` as a `managed-acp` agent pointing at
`/v1/haystack/ws?pipeline=<id>` ([backend/src/haystack/](../../../backend/src/haystack)):

```json
[
  {
    "id": "support",
    "name": "Support Assistant",
    "pipelineName": "support-rag",
    "pipelineId": "3f0c2b4e-...",
    "description": "Answers from the support knowledge base"
  }
]
```

The three id-like fields are not interchangeable:

| Field          | Is                                                                                                          |
| -------------- | ----------------------------------------------------------------------------------------------------------- |
| `id`           | The public slug, appearing in the URL and in `ENABLED_AGENTS`. Also the `org_agent` id and `deployment_key` |
| `pipelineName` | The Deepset URL slug                                                                                        |
| `pipelineId`   | The Deepset UUID                                                                                            |

- **Imported per pipeline.** The import is keyed by `deployment_key` = `id`, and the unique index
  counts soft-deleted rows, so an entry added later is imported on the next boot. A changed entry, or
  one whose row was removed, leaves the stored row alone and logs `deployment_pipeline_ignored`; an
  entry dropped from the list is silent. The row's id is the slug,
  so `chat_threads.agent_id` from before the import still resolves. `pipelineName`, `pipelineId`
  and `supportedContent` live in the row's `config` (`OrgDeploymentAgentConfig`), and the category
  is `extensible`, so the member's skills reach it as they did before.
- **Every member, gated three ways.** A pipeline needs no grant. `listMemberAgents` lists it while
  it is on, its connection is on and not removed, and `ENABLED_AGENTS` (not imported, so it keeps filtering every request) lets
  its slug through. Admins switch pipelines in the Haystack connection's Pipelines section
  (`/v1/admin/deployment-agents`).
- **Parsing is fail-soft.** A missing, empty, malformed-JSON or schema-mismatched value imports
  nothing, with a WARN log and no error
  ([provider.ts](../../../backend/src/haystack/provider.ts)). If pipelines do not appear, check the
  log for `HAYSTACK_PIPELINES is not valid JSON` or `HAYSTACK_PIPELINES schema mismatch` first, then
  for `deployment_pipeline_skipped`, which means no live Haystack connection exists.

#### The `WS /v1/haystack/ws` wire

`HaystackAcpServer` ([acp-server.ts](../../../backend/src/haystack/acp-server.ts)) implements the agent
half of ACP over the socket's text frames, driving the Deepset pipeline over SSE
([sse-parser.ts](../../../backend/src/haystack/sse-parser.ts)).

- Auth uses the same bearer subprotocol the client attaches. The first validation runs in `open()`
  rather than `beforeHandle`: Bun's adapter can invoke `beforeHandle` more than once per upgrade.
  Sockets using the same bearer in one backend process share a successful session check for at most
  one second on inbound frames. A forced database poll every five seconds ignores that short cache,
  including while idle or streaming. Revocation closes all sockets for that bearer and aborts active
  Deepset work. Inbound and server-initiated traffic may pass for up to five seconds after revocation,
  plus lookup and close time. Checks do not refresh session expiry, and individual SSE chunks do not
  trigger database lookups. A lookup that fails, for example while the database restarts, is not a
  revocation: only the handshake that made it is refused with `1013`, and live sockets keep their last
  result until a lookup succeeds or finds the session gone.
- After auth, `open()` resolves the slug: `ENABLED_AGENTS` must allow it, the deployment agent and
  its connection must be live and on (`findUsableDeploymentAgent`), and `canUseOrgResource` must
  find a member with access. Every refusal closes `4001 unknown pipeline`. The server then gets the
  connection's URL, workspace and key; an open socket keeps the key it opened with, and the next
  socket picks up a change.
- The carrier subprotocol is echoed back so strict clients see their offer accepted. The bearer entry
  is deliberately _not_, keeping it out of `WebSocket.protocol` and proxy response logs.
- Usage comes from the pipeline's closing `delta` frame, under `meta.response.usage` (the OpenAI
  Responses shape; Deepset does not document it). Its text, often empty, is still sent. The server
  reports those counts as the ACP `usage` of the `session/prompt` result. Once that result has gone
  out, the route writes one `inference_usage` row for the member and the pipeline
  (`observeAgentUsage`, then `recordAgentUsage`) and does not wait for the write. A frame Bun drops
  is not metered.
- A cancel that lands after the closing frame was read still ends the turn as `cancelled`, and that
  turn is not metered.
- Two log lines cover the gaps, and neither carries conversation text. A completed turn without
  usable usage (none, another shape, or a count past what the ledger's `integer` columns hold) logs
  `haystack turn finished without usable usage` once and leaves `usage` off. A failed write logs a
  `haystack_usage_record_failed` event with the error's name only.

#### `GET /v1/haystack/files/:fileId`

Proxies Deepset file downloads with the stored Haystack connection's workspace and key, read per
request, streaming the body straight through. A connection that is off or removed answers 503. File ids are constrained to `^[\w-]+$` before the upstream call. An upstream 401/403
becomes a 502: it means a misconfigured server key, and passing it through would send the client to
re-authenticate for no reason.

### Hosted agent

With `AGENT_ENABLED`, [backend/src/hosted-agent/provider.ts](../../../backend/src/hosted-agent/provider.ts)
emits one `managed-http` descriptor whose `url` is the server-relative `/v1/agent/chat`, flagged
`anonymousSafe` and named as `defaultAgentId`. There is no ACP wire: the client's
[managed-http-adapter.ts](../../../src/acp/managed-http-adapter.ts) posts the chat (only `id`, `role`
and `parts` per message) through the authenticated app client and hands the endpoint's AI SDK UI
message stream to the chat unchanged. The project section and `/slug` skill instructions ride in the
body's `instructions` field, joined as `composeAcpPrompt` joins them, and the endpoint appends that to
its system prompt. Both ends apply the same history rules from
[shared/hosted-agent-history.ts](../../../shared/hosted-agent-history.ts). The adapter is only taken
for a system agent, since a synced custom row's `type` is plaintext (see `customRowToAgent`).

With `AGENT_MCP_SERVERS` set, the endpoint is an MCP client of its own, on the server
([backend/src/hosted-agent/mcp.ts](../../../backend/src/hosted-agent/mcp.ts)): a run may call the
operator's servers' read-only tools, namespaced `<server>_<tool>` like `mergeMcpTools` names the
built-in agent's, for up to `AGENT_MAX_STEPS` model steps, the last of which offers no tools. The tool
parts stream to the chat as `dynamic-tool` parts, with no server badge since the server URLs stay on
the server, and both ends drop them from the next turn's history, so a later turn calls the tools
again. The operator's view is in
[configuration.md](../../self-hosting/configuration.md#hosted-agent-tools).

The hosted agent takes no attachments for now: the composer hides the attach action and ignores
dropped and pasted files (`agentAcceptsAttachments`), files queued before the chat moved onto it stay
visible but hold the send until they are removed, and the adapter replaces any file already in
the history (a chat that switched agents) with one "could not be delivered" note per user turn. The
content reaches the backend unencrypted. Any chat can move onto it, or onto any ACP agent, without a
confirmation ([chat-runtime.md](chat-runtime.md#one-send-end-to-end)).

## Org agents

An org admin registers ACP agents in the admin Agents screen and grants each one to groups
([backend/src/org/agents.ts](../../../backend/src/org/agents.ts)). A member sees an org agent only
while a grant reaches one of their groups; a deployment (Haystack) agent is open to every member,
while it and its connection are on and `ENABLED_AGENTS` allows it.

On the device the rows live in `org_agents` ([src/dal/org-agents.ts](../../../src/dal/org-agents.ts))
and join the agent list between the system agents and the member's own. `isAgentActive` rereads
the row before every connect and send, so an agent whose grant was removed stops at the next
refresh, even in an open chat. A refresh that changes the URL or category of an agent still listed
clears its threads' ACP sessions and disposes its adapter
([src/org/org-resources-sync.ts](../../../src/org/org-resources-sync.ts)). Each row carries its
`origin`, `admin` or `deployment`, which labels it an organization or a deployment agent. A row
stored before that column existed reads null and falls back to its type until the next refresh. An
agent the reply no longer gives keeps its sessions, as a removed system agent does: `chat_threads`
is synced, and turning an agent off for a minute must not end its chats on every device. Sign-out
and a 401 empty the local tables and dispose the adapters, and leave the sessions alone too.

### Sealed and extensible

An org agent's `category` decides what of the member's it gets, read fresh from `org_agents` when
each session starts and on each turn, so an admin's change applies to the next session:

- **Sealed:** none of the member's skills. No wire skills or fallback disclosure at session time
  (`connect.ts`), no forced `/slug` instructions (`chat-instance.ts`), and the composer offers no
  skills, skills bar or highlight; the agent's own commands stay in the slash menu.
- **Extensible:** the member's own enabled skills, as any external ACP agent gets them. Org skills
  are for the built-in agent only and never reach it.
- Either way, no MCP servers: `session/new` always sends `mcpServers: []`.
- Either way, the chat's project context: a chat in a project sends its instructions and knowledge
  to the agent (`resolveAcpProjectSection` in `chat-instance.ts`), sealed or not. That is context
  the member chose for the chat, not a skill, so the category doesn't gate it.

### The save-time probe

Registering an agent, a save that changes its URL, and "Check again" run `probeOrgAgent`
([backend/src/org/agent-probe.ts](../../../backend/src/org/agent-probe.ts)): connect, `initialize`,
`session/new`, close. A failed probe refuses the save. The write checks under the row lock that the
probed URL is still the agent's, and refuses with `ORG_AGENT_CHANGED` when another save changed it,
so the stored capabilities snapshot is always one the agent's URL gave.

- The URL is resolved with `validateAndPin`, so a host that resolves to a private or internal
  address is refused (`ORG_URL_BLOCKED`). The socket dials the pinned IP with the real `Host`
  (port included) and the real name for TLS. Plain `ws://` loopback is dialled as is, in
  development and tests only.
- One 30-second deadline covers the DNS lookup through `session/new`. The deadline and every refusal
  drop the connection at once (`terminate()`), so a peer that ignores a close frame can't keep
  streaming; only a full handshake ends with `close(1000)`.
- The agent's frames are checked before the ACP SDK sees them: text JSON-RPC only, at most 64
  frames and 1 MiB per probe, 256 KiB per frame. The agent's own requests are answered by the probe
  (cancelled, or method not found).
- The probe offers no `permessage-deflate`, so those budgets count bytes as they arrive rather than
  an inflated copy. They still run only once Bun has buffered a whole message, and Bun's client has
  no maximum payload, so one uncompressed message can reach Bun's own ceiling (about 128 MiB)
  before the probe refuses it. The 1 MiB is a bound on what the probe keeps, not on what Bun
  allocates.
- No error quotes the URL or the agent's text.
- `session/new` creates a real session on the agent each time. ACP v1 has no call to close it.
- The pinned `wss` path is tested against a local TLS server with a certificate generated at test
  time (`agent-probe.test.ts`). If a Bun upgrade breaks dialling an IP with `Host` and
  `tls.serverName`, the probe fails closed (`ORG_AGENT_UNREACHABLE`). The fallback is then to keep
  the address check but dial the host name, which reopens the DNS-rebinding gap the relay has.

### The org agent route

A member reaches an admin's agent through `WS /v1/org/agents/ws?agent={id}&rev={rev}`
([backend/src/org/agent-ws.ts](../../../backend/src/org/agent-ws.ts)), never through the universal
proxy. `GET /v1/org/resources` lists the agent as `managed-acp` with that URL on the backend's own
host, so the routing data Thunderbolt sends the device never holds the agent's real address. The
agent's own name, description and capabilities are passed on as it reports them; an agent that
names itself after its address reveals it there. `rev` is a truncated HMAC of the stored
URL, keyed with `BETTER_AUTH_SECRET`. It changes only when the admin moves the agent, which makes
the app drop that agent's sessions. The route ignores it.

- **Auth** is the Haystack route's: the bearer rides a `thunderbolt.bearer.*` subprotocol, only
  `thunderbolt.v1` is echoed, and the session is checked again on each frame from the app and every
  five seconds. A bearer offered without the carrier is refused with a 400 before the upgrade, so
  Bun can't pick it as the response protocol. A revoked session closes both sockets. The route has
  no rate limit, like Haystack, and is exempt from the app version gate.
- **Access** is checked once, at open: a live admin agent of the current org, enabled, and granted to
  one of the member's groups. A refusal closes 4003 and dials nothing. A lookup that throws closes
  with 1013. An open connection is not cut when the grant goes; the next one is refused.
- **Audit:** a refusal is recorded as `org_resource.access_denied` after the close, within the same
  per-caller budget as the other org resources. An empty or overlong id is refused without a record.
- **The dial** is the save-time probe's: the stored URL is checked again, resolved, and dialled at
  the pinned IP with the real `Host` and TLS name, under the same 30-second deadline. No compression
  is offered and nothing of the member's is sent. A blocked address or a URL the rules refuse closes
  1011 (final); DNS failures, refused connections and timeouts close 1013. If the app leaves during
  the dial, the agent's socket is dropped.
- **Frames:** the app's requests reach the agent as text frames, serialized again after Elysia parses
  them, so spacing and escapes can change. The agent's replies reach the app byte for byte. A
  reply Bun drops on an open connection closes both sockets with 1013, so the app's pending request
  ends through its disconnect path; one Bun only queues is delivered. A binary frame from the agent
  closes 1011; one from the app closes 1009, or 4008 before the agent is open. Frames the app sends
  early wait in a queue with the universal proxy's pre-connect budget. The agent's close code is mapped as the proxy maps it,
  and its close reason is neither passed on nor logged.
- **Metering:** each frame sent to the app goes through the usage observer
  ([backend/src/inference/acp-usage.ts](../../../backend/src/inference/acp-usage.ts)). A turn result
  that carries `usage` is written for the member and this agent, without being awaited, so metering
  never delays a frame and a failed write never ends a turn. A dropped reply is not metered.
- **Logs:** a fixed event name and the error's class (`org_agent_dial_failed`,
  `org_agent_lookup_failed`, `org_agent_denial_record_failed`, `org_agent_usage_record_failed`).
  Never the URL, the error message or the agent's text.

### The relay check

The universal proxy carries only the member's own agents now. Its target guard
([backend/src/org/agent-relay.ts](../../../backend/src/org/agent-relay.ts)) still stands for anyone
who dials an admin agent's URL directly through `/v1/proxy/ws`: a target that matches a live admin
agent's URL (`isSameOrgUrl`, after dropping credentials, query and fragment) is refused with close
code 4003 unless the agent is enabled and granted to one of the member's groups. The refusal is
recorded as `org_resource.access_denied`, within a per-caller budget. A guard that throws closes
with 1011 and dials nothing. A personal agent at the same URL is refused too: it is the same agent.

### Limits

The route is the only way the app reaches an admin's agent. The app refuses an admin agent row still
stored as `remote-acp` with the agent's own URL (from before this route) until a refresh replaces
it, and sends the bearer only to the active backend's own origin, over TLS unless it is loopback in
development. An older preview build that still holds an admin agent's original URL can make
unmetered connections to that agent until its agent list refreshes. The route is not a security
boundary for the agent itself. Someone who already knows
the URL can reach the agent without it:

- Through the proxy with a different spelling of the URL: an extra path segment, a percent-encoded
  or recased path, a trailing dot on the host, an IP address, another host name for the same server.
- From desktop with Use Cloud Proxy off, as a personal agent.
- From any other ACP client.

Those turns are not metered. Only the agent's own auth can refuse them, and org agents behind a
secret are not supported. The route pins the resolved address on every connection, so an agent
whose host name later resolves to a private address is refused at connect, not only at save time;
the proxy's dial still checks the host name only. Do not read `org_resource.access_denied` as proof
that no member without a grant reached an agent.

## Where the code lives

| Area                        | Path                                                                                                                                                                                                                             |
| --------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Public client surface       | [src/acp/index.ts](../../../src/acp/index.ts)                                                                                                                                                                                    |
| Adapters                    | [acp-adapter.ts](../../../src/acp/acp-adapter.ts), [built-in-adapter.ts](../../../src/acp/built-in-adapter.ts), [managed-http-adapter.ts](../../../src/acp/managed-http-adapter.ts)                                              |
| Connection lifecycle        | [adapter-cache.ts](../../../src/acp/adapter-cache.ts), [adapter-slot.ts](../../../src/acp/adapter-slot.ts), [reconnect-scheduler.ts](../../../src/acp/reconnect-scheduler.ts), [termination.ts](../../../src/acp/termination.ts) |
| Transports                  | [src/acp/transports/](../../../src/acp/transports), [src/acp/iroh/](../../../src/acp/iroh)                                                                                                                                       |
| ACP → AI SDK translation    | [translators/acp-to-ai-sdk.ts](../../../src/acp/translators/acp-to-ai-sdk.ts)                                                                                                                                                    |
| Data access and seeding     | [src/dal/agents.ts](../../../src/dal/agents.ts), [src/db/seeding/seed-agents.ts](../../../src/db/seeding/seed-agents.ts)                                                                                                         |
| Settings UI                 | [src/components/settings/agents/](../../../src/components/settings/agents)                                                                                                                                                       |
| Wire contract               | [shared/acp-types.ts](../../../shared/acp-types.ts), [shared/iroh.ts](../../../shared/iroh.ts), [shared/ws-bearer.ts](../../../shared/ws-bearer.ts)                                                                              |
| Backend discovery           | [backend/src/agents/](../../../backend/src/agents)                                                                                                                                                                               |
| Backend managed agents      | [backend/src/haystack/](../../../backend/src/haystack), [backend/src/hosted-agent/](../../../backend/src/hosted-agent), [backend/src/org/agent-ws.ts](../../../backend/src/org/agent-ws.ts)                                      |
| WebSocket relay             | [backend/src/proxy/ws.ts](../../../backend/src/proxy/ws.ts)                                                                                                                                                                      |
| CLI bridge and served agent | [cli/src/iroh/](../../../cli/src/iroh), [cli/src/acp/](../../../cli/src/acp)                                                                                                                                                     |
| wasm iroh client            | `crates/thunderbolt-acp-client` (built artifact committed at `src/acp/iroh/pkg`)                                                                                                                                                 |

## Further reading

- [cli/README.md](../../../cli/README.md): served agent toolset and workspace jail, the `wss` bridge's
  Origin + token gate and `THUNDERBOLT_APP_ORIGIN`, on-disk ACP session logs.
- [iroh-relay-self-hosting.md](iroh-relay-self-hosting.md): what a relay does, how to run one.
- [powersync-account-devices.md](powersync-account-devices.md): device table, `bridge` rows,
  revocation.
- [projects.md](projects.md): why ACP agents get project instructions but not the project tool.
- [multi-device-sync.md](multi-device-sync.md): which agent tables sync and which are local-only.
