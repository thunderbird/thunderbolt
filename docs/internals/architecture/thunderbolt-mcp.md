# Thunderbolt MCP Server

The desktop app serves a read-only [MCP](https://modelcontextprotocol.io) endpoint on loopback, so a tool on the same computer, such as Claude Code, can read the user's chats, projects, tasks, skills, automations, agents and saved memory. This is the opposite direction from [MCP Connections](mcp-connections.md), where Thunderbolt is the client. Desktop Tauri only; web and mobile never start it.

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
