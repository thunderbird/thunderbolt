# Thunderbolt MCP Server

The desktop app serves a read-only [MCP](https://modelcontextprotocol.io) endpoint on loopback, so a tool on the same computer, such as Claude Code, can read the user's chats, projects, tasks, skills, automations, agents and saved memory. This is the opposite direction from [MCP Connections](mcp-connections.md), where Thunderbolt is the client. The loopback endpoint below is desktop Tauri only; [remote access over iroh](#remote-access-iroh) works on every platform.

## How the pieces fit

```
MCP client -> Rust listener -> `mcp-request` event -> webview bridge -> MCP core -> DAL
MCP client <- Rust listener <- `mcp_respond`       <- webview bridge <-
```

- **Rust listener** ([`mcp_server.rs`](../../../src-tauri/src/mcp_server.rs)): a small blocking HTTP/1.1 server on `127.0.0.1:17430` at `/mcp`. It validates the request and forwards only authenticated POSTs. It never reads data.
- **Webview bridge** ([`bridge.ts`](../../../src/mcp-server/bridge.ts), mounted by [`use-thunderbolt-mcp-bridge.ts`](../../../src/hooks/use-thunderbolt-mcp-bridge.ts)): listens for `mcp-request`, runs the request through the core, and answers with the `mcp_respond` command. The MCP SDK is loaded with a dynamic import so it stays out of the entry chunk.
- **MCP core** ([`src/mcp-server/`](../../../src/mcp-server/)): the SDK's stateless `WebStandardStreamableHTTPServerTransport` with JSON responses, one server and transport per request. Tools read through the [DAL](data-access-layer.md) and the unified [search](search.md) index, because the data lives in the webview's encrypted SQLite, not in Rust.
- The shell answers 504 itself if the webview does not reply within 30 seconds.

Only POST reaches the webview. GET (SSE streams) and DELETE (sessions) answer 405, which is allowed because the server is stateless.

## Security

The listener is reachable by every local process and, in principle, by any web page that can send a request to loopback. These rules close that:

| Check                                            | Reply     | Why                                                  |
| ------------------------------------------------ | --------- | ---------------------------------------------------- |
| Header block over 16 KiB                         | 431       | Bounded memory                                       |
| Malformed request line or headers                | 400       |                                                      |
| Not exactly one loopback `Host`, or any `Origin` | 403       | Blocks DNS rebinding and browser-originated requests |
| Path other than `/mcp`                           | 404       |                                                      |
| Missing or wrong bearer token                    | 401       | Constant-time comparison                             |
| Method other than POST                           | 405       | Never dispatched to the webview                      |
| `Transfer-Encoding`                              | 501       | No chunked bodies                                    |
| No or duplicate `Content-Length`                 | 411 / 400 |                                                      |
| Body over 1 MiB, not UTF-8, incomplete           | 413 / 400 |                                                      |
| Reply not produced within 30 s                   | 504       |                                                      |

- The whole request (headers and body) must arrive within 5 seconds, so a stalled client frees its thread.
- `authorization` and `cookie` are stripped before the event is emitted; the webview never sees the token. Of the reply headers, Rust forwards only `content-type`, `cache-control` and `mcp-protocol-version`.
- After every reply Rust drains up to 64 KiB, within 200 ms in total, before closing, so the client reads the 4xx instead of a connection reset.
- Each connection gets its own thread, capped at 32 at once. A connection over the cap is closed without an answer.
- The token is checked again when the webview's answer arrives, so a request in flight when the token is regenerated or the server is disabled gets 401.
- The listener is off by default. The setting and the token live in `<app_data_dir>/thunderbolt-mcp.json` (`{ enabled, token }`), written through a temp file and rename with mode 0600 on Unix. On Windows the file relies on the per-user ACL of the app data directory. The token is not in the synced `settings` table, so it never leaves the device. An enabled config with no token gets one generated at launch. Disabling keeps the persisted token for the next enable but stops honoring it at once; regenerating replaces it and invalidates every client.
- Identity teardown (`clearLocalData`: sign-out, account switch, account deletion, device revocation) calls `revokeMcpAccess` (`src/mcp-server/revoke-access.ts`), which regenerates the token and then disables the listener. A client of the previous account cannot reach the next account's data, and the next account has to turn the server on itself.
- A bind failure (`port_in_use`, `bind_failed`) is kept as status. `enabled` stays true and persisted, and the Settings panel shows the error. The port is fixed so a client's saved URL keeps working.

## Commands

| Command                       | Purpose                                                                            |
| ----------------------------- | ---------------------------------------------------------------------------------- |
| `mcp_respond`                 | The webview's reply to one `mcp-request`; rejects for an unknown or expired id     |
| `mcp_server_status`           | `{ enabled, running, port, error, token }`; `token` is non-null only while enabled |
| `mcp_server_set_enabled`      | Persists the flag and starts or stops the listener                                 |
| `mcp_server_regenerate_token` | Replaces the token; works while disabled                                           |

## Readiness

The bridge resolves an access state per request ([`resolveMcpAccess`](../../../src/hooks/use-thunderbolt-mcp-bridge.ts)):

| State        | When                                                                        | Effect                                                                                   |
| ------------ | --------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------- |
| `signed_out` | A cloud deployment, not Local mode, and no session (anonymous counts as in) | Every tool returns an error: "Thunderbolt is signed out on this device. Sign in ..."     |
| `locked`     | Sync is on and the sync setup wizard is still needed                        | Every tool returns an error: "Thunderbolt's encrypted data is locked on this device ..." |
| `ready`      | Otherwise                                                                   | Tools run                                                                                |

`initialize` and `tools/list` work in every state. Returning an error rather than empty data matters: an empty list would read as "the user has no chats".

## Tools

All tools are annotated `readOnlyHint: true`. A result is JSON text in `content[0]`; a failure is an `isError` result with a message the model can read. Paging uses `limit` (default 50, max 200) and an opaque `cursor`; a page stops at a 50,000-character budget, always keeps its first row, and returns `nextCursor` when more remain.

| Tool                                 | Returns                                                                                                                 |
| ------------------------------------ | ----------------------------------------------------------------------------------------------------------------------- |
| `search`                             | Ranked hits across chats, messages, projects, tasks, skills and agents. `types` cannot include model, mcp or device     |
| `list_chats`, `get_chat`             | Chats by recent activity, optionally per project                                                                        |
| `list_messages`, `get_message`       | Message text, cut at 8,000 characters; `get_message` pages the rest with `offset`                                       |
| `list_projects`, `get_project`       | Projects; `get_project` pages the instructions with `offset`                                                            |
| `list_tasks`                         | Open tasks, or all with `includeCompleted`; blank tasks are left out, as on the Tasks page                              |
| `list_skills`, `get_skill`           | Skills, and one skill's instruction by `id` or `name`, paged with `offset`                                              |
| `list_automations`, `get_automation` | Automations, and one automation's prompt, paged with `offset`                                                           |
| `list_agents`                        | Agents                                                                                                                  |
| `get_memory`                         | The saved memory document, paged with `offset`; "Saved memory is off or unavailable in Thunderbolt." when memory is off |

### What is visible

Visibility is enforced by what the tools read, not by filtering a broad result:

- Every read goes through the DAL helpers, which skip soft-deleted rows.
- Secret tables (model keys, connection and MCP credentials, MCP server definitions, devices) are never queried, and `search` drops those index types. `exposure.test.ts` seeds a sentinel value in every secret and unrelated table and fails if any tool, or `tools/list`, returns it.
- Memory is returned only through the same reader the assistant uses, so an external memory provider or the off switch applies.

## Hidden to the tray

When the window is hidden to the tray the webview may be throttled by the OS, and a request can reach the 30-second limit. The listener and the bridge keep running while the window is hidden; whether they answer in time depends on the platform's webview throttling.

## Adding a tool

1. Read through a DAL helper, never raw SQL on a table that is not already exposed. Add a helper to `src/dal/` if needed.
2. Register it in `src/mcp-server/tools/` with `readOnlyHint: true`, wrap the handler in `withAccess`, and page with the helpers in `pagination.ts`.
3. Add it to the `tools/list` expectation in `server.test.ts` and keep `exposure.test.ts` passing.

## Connecting a client

Turn it on with the switch on the **Settings → Agents → Thunderbolt MCP** row (or the panel's own switch). Turning it on opens the panel; turning it off does nothing else; clicking elsewhere on the row opens the panel. The panel shows the URL, the token and a ready-made command. For Claude Code:

```bash
claude mcp add --transport http thunderbolt http://127.0.0.1:17430/mcp --header "Authorization: Bearer <token>"
```

## Remote access (iroh)

**Settings → Agents → Thunderbolt MCP (remote)** lets an AI tool on another computer read the same data through the relay, on desktop, web and mobile. The core and tools are the ones above; only the transport differs.

The panel shows the ticket, a client config for any MCP tool, and a ready-made command for Claude Code:

```bash
claude mcp add thunderbolt -- thunderbolt mcp connect <ticket>
```

```
AI tool -> thunderbolt mcp connect <ticket> (CLI, acp identity) -> relay -> wasm IrohListener.accept()
  -> iroh-listener.ts: allowlist? -> prompt (60 s, deny default) -> refuse: close(reason) | serve: McpServer.connect(iroh server Transport)
```

- **Listener**: the webview binds a second relay-only iroh endpoint with ALPN `thunderbolt/mcp/0`. Its key is 32 random bytes generated in JS and kept in the device-local store [`mcp-remote-store.ts`](../../../src/stores/mcp-remote-store.ts). It is never the key used to dial ACP agents. **Reset key** replaces it and clears the ticket, so old connection commands stop working; approved devices stay approved, because they are client NodeIds that don't depend on the server key.
- **Allowlist**: approved NodeIds live on this device only. The server's `/v1/devices/allowlist` is not used, so the server never decides who can read local data. Revoking removes the entry, so that peer is prompted again.
- **Approval prompt** ([`remote-approvals.ts`](../../../src/mcp-server/remote-approvals.ts), shown by `McpRemoteApprovalDialog`): an unknown peer gets one global dialog with its full NodeId, to compare with `thunderbolt iroh id` on the other computer. It is deny by default (Deny is focused; Escape and a 60 s timeout also deny). One prompt at a time: the same NodeId shares the pending one, and a different NodeId gets `busy` and is closed with `approval already pending in Thunderbolt`. After an explicit Deny, that NodeId is refused without a prompt for 60 s (in memory, cleared when the listener restarts). If unexpected prompts keep coming, **Reset key** cuts off everyone holding the old ticket. An approval is saved even if the client gave up first, so its retry connects.
- **One listening tab**: a Web Lock (`thunderbolt-mcp-remote`) elects the tab that binds; other tabs stay idle and take over, with the same key, when it closes. The approval prompt therefore appears only in that tab. The ticket is cleared when the lock holder starts and stops, so Settings in any tab shows Connecting… until the current bind publishes it.
- **Listener failure**: a failed bind or load is logged, not shown. `enabled` stays true and persisted, the failing tab releases the lock so a waiting tab takes over, and a reload or off/on retries.
- **Sign-out**: identity teardown (`clearAuth` in [`cleanup.ts`](../../../src/lib/cleanup.ts)) clears the store, which turns remote access off and drops the key and approvals, so a peer approved under one account can't read the next account's data.
- **Availability**: it works only while the app is open (mobile backgrounding drops it), and only while unlocked and signed in, like the local endpoint.
