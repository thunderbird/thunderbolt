# @thunderbolt/miniapp-sdk

The guest side of a Thunderbolt Mini App: the handshake, live context, selection, identity
tokens, file downloads, and the app's WebMCP tools. The [Mini Apps README](../README.md)
covers building and embedding an app; this page covers the WebMCP implementation.

## WebMCP revision

The SDK implements the **WebMCP Draft Community Group Report of 14 December 2026**,
spec commit [`fe892a91`](https://github.com/webmachinelearning/webmcp/blob/fe892a91/index.bs)
("Introduce `ToolManager`, and move tool registration to it").

WebMCP is still a Community Group draft and its API moves. When you move the SDK to a
newer revision, update this section, the revision named at the top of `src/webmcp.ts`,
and the contract suite in `src/webmcp.contract.ts` together.

That revision splits the API in two:

| API                                                            | Used by                                              |
| -------------------------------------------------------------- | ---------------------------------------------------- |
| `window.toolManager.registerTool(tool, { signal, exposedTo })` | The app. This is the API you write against.          |
| `document.modelContext.getTools()` and `executeTool()`         | The bridge, to answer `tools/list` and `tools/call`. |

## Which implementation a page gets

The SDK installs itself on import, so `window.toolManager` exists before your code runs.

1. If the browser has a usable `window.toolManager` and `document.modelContext`, the SDK
   uses them as they are.
2. Otherwise it installs the shim into whichever slot is empty.
3. It never replaces something already in a slot. If a slot holds something the SDK can't
   use, such as a `document.modelContext` from an earlier draft, it is left alone and the
   console says so.

## What the shim follows

The shim follows the draft's algorithms:

- `registerTool` rejects a duplicate name, an invalid name (1-128 characters of
  `[a-zA-Z0-9_.-]`) and an empty description with `InvalidStateError`, a missing
  `execute` or schema with `TypeError`, a schema that doesn't serialise to a JSON object
  with what serialising threw, an already-aborted `signal` with its reason, and an
  `exposedTo` origin that isn't potentially trustworthy with `SecurityError`.
- Aborting the `signal` unregisters the tool. It does not cancel a call already running.
- `toolchange` fires on `document.modelContext` after every registration and
  unregistration, from a queued task.
- `getTools()` returns tools sorted by name. A `Tool` refers to one registration: after
  the tool is unregistered, `executeTool` with it rejects with `NotFoundError`, even if
  another tool now has the same name.
- `executeTool` gives the tool a JSON copy of its input (`{}` when omitted) and an
  `AbortSignal`, fires `toolactivated`, and resolves to `JSON.stringify` of the result.
  A tool that throws or rejects, or whose result has no JSON form, rejects with
  `OperationError`. Aborting the caller's signal rejects with its reason, aborts the
  tool's signal and fires `toolcancel`.

Where it can't follow the draft:

- **No permissions policy check.** The shim can't read whether the frame was granted the
  `tools` feature. Its only consumer is the bridge in the same document.
- **`exposedTo` is validated, then ignored.** The bridge reads tools from the document
  that registered them, which sees all of its own tools. Native WebMCP uses `exposedTo`
  for discovery from other documents, so still name the Thunderbolt origin in it.
- **`waitForToolsUntil()` has no effect.** Readiness is only visible to the browser's own
  agent, which the shim doesn't have. The bridge coalesces bursts of `toolchange` instead.

## What Thunderbolt adds on top

These are the bridge's rules, not the shim's, and they apply to native WebMCP too:

- A tool without `naturalLanguageProperties` isn't offered to the model. WebMCP doesn't
  expose such a tool to agents either.
- A name with a dot or over 60 characters, or an `inputSchema` over 8,192 characters, isn't
  offered, and the bridge reports it once through Thunderbolt's error strip. Model
  providers refuse such names after the `app_` prefix.
- A string result reaches the model as text. Any other result reaches it as JSON.
- Every call waits for the user's approval in Thunderbolt, whatever `readOnlyHint` says.

## Tests

`src/webmcp.contract.ts` is one suite of WebMCP behavior with shared tool definitions.
`src/webmcp.test.ts` runs it against the shim under happy-dom, which has no WebMCP.
`scripts/webmcp-browser-check.ts`, at the repo root, runs the same suite in Chrome for
Testing with `--enable-features=WebMCP`: against the shim, and against native WebMCP when
Chrome implements the pinned draft. It also checks what the SDK does to the page it is
imported into, given what Chrome already has there. CI runs it against Chrome Stable and
Canary on PRs that touch `miniapps/sdk/**` and every night (`webmcp-drift.yml`). Until
Chrome ships the pinned draft the native run is skipped, and the skip says what Chrome
exposes instead.

The browser run maps `bun:test` to `scripts/webmcp-browser/bun-test.ts`, so the contract
can only use the `bun:test` API that file provides. A missing export fails the bundle.

```sh
cd miniapps && bun run test

# From the repo root, in real Chrome
bun run browsers:install                    # Stable
bun run browsers:install --channel canary   # Canary
bun run test:webmcp:browser
bun run test:webmcp:browser --channel canary
```
