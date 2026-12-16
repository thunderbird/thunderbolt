# Embedded Surface Protocol

The Embedded Surface Protocol (ESP) is the one wire format between Thunderbolt and a web page it shows to the user: a
[Mini App](mini-apps.md), an [HTML artifact](artifacts.md), or, later, a desktop browser page. It replaces the Mini App
bridge's own envelope (`shared/mini-app-protocol.ts`) and the artifact harness's nonce-stamped messages.

Throughout this page, **document** means the web page loaded in a surface, in the browser sense of `window.document`:
the Mini App's page inside its iframe (in the desktop app, its own webview once THU-1545 lands), the artifact's HTML
inside its sandbox, or the page in the desktop browser webview. It never means a file or a user's document. Each load of a page is a new document, so a navigation or reload
ends one document and starts the next.

**Status:** the RPC core has landed, and nothing calls it yet. The Mini App and artifact bridges move onto it in THU-1436
and THU-1437. Until then `createPendingRequests` (`src/components/embedded/pending-requests.ts`) still correlates their
requests.

## Where the code lives

| Layer           | File                                            | Owns                                                                                          |
| --------------- | ----------------------------------------------- | --------------------------------------------------------------------------------------------- |
| Wire format     | `shared/embedded-surface-protocol.ts`           | Envelope, classification, handshake schema, capabilities, error codes, deadlines, size limits |
| Host connection | `src/components/embedded/surface-connection.ts` | Handshake and version negotiation, session checks, correlation, dispatch, teardown            |
| Transport       | One per surface (not yet written)               | Moving bytes and authenticating the sender                                                    |

The connection never branches on which surface it is talking to. Anything that differs between surfaces belongs in the
transport. The wire module imports `zod` at runtime, so only frontend and guest code may import it. The backend must not,
for the reason given in [shared-module.md](shared-module.md).

## The envelope

Every message is JSON-RPC 2.0 plus two fields:

```json
{ "jsonrpc": "2.0", "protocol": "thunderbolt-embedded-surface", "sessionId": "…", "id": 1, "method": "ui/initialize" }
```

- **`protocol`** is a marker. `postMessage` is a shared bus (dev tools, HMR and the page's own libraries post to it), so
  anything without the marker is ignored before parsing.
- **`sessionId`** names one document session, meaning one load of the page. A new document (navigation, reload) means a
  new connection and a new id.
  It is absent only on the first `ui/initialize` from a Mini App in an iframe, which that transport authenticates by
  source and origin instead (`allowSessionlessInitialize`). Transports that inject a bootstrap (artifacts, and native
  webviews) hand the guest its session id up front.

## Order of checks on an inbound payload

```
transport            connection                                  connection
─────────            ──────────                                  ──────────
authenticate   ──►   session id read off the raw payload   ──►   classify the envelope,
sender, or drop      (wrong / old / absent → ignore)             then validate params
```

1. The transport drops anything whose sender fails its trust check before calling `onMessage`.
2. The connection reads `sessionId` off the raw payload, so a message for another session never reaches a schema.
3. Only then is the envelope classified (`classifyEspMessage`) and the params validated per method.

## Handshake

The guest's first request must be `ui/initialize`, carrying its `protocolVersion`, surface kind, name and declared
capabilities. The host checks the version against `espSupportedProtocolVersions` before the schema runs, so a guest on a
newer wire gets `unsupportedProtocolVersion` with the host's versions in `data`, not a generic `invalidParams`. The reply
carries the session id, the host's name and capabilities, and its context (theme, locale, platform).

Compatibility is a **set** of versions. Mini Apps are independent customer deployments, so a new version is added beside
the old one for an overlap window, and dropping support is a line someone deletes on purpose.

If no `ui/initialize` arrives within `espDeadlinesMs.handshake`, `ready` reports `timeout` and the connection closes. A
late `ui/initialize` cannot bring back a session the host has already been told is dead.

## Capabilities

Both sides declare what they support, and a missing capability always means unsupported.

- **Guest capabilities** are parsed leniently. Unknown keys are stripped, and a malformed flag reads as undeclared, so a
  capability can ship on one side before the other without a wire bump.
- A **host request** needing a guest capability the guest never declared settles at once as `capabilityUnavailable`,
  without touching the wire.
- A **guest request** for a method whose host capability is off gets `capabilityUnavailable`.

## Requests in both directions

Each side mints ids for its own requests, so both can use `5` at once for unrelated requests. A reply is matched against
the **receiver's** table, which is why a reply is never answered:

```
 host's table              guest's table
 5 → ui/context            5 → ui/tools/call      ← an error sent "back" for a broken reply
                                                    to host #5 would settle this one
```

**Host → guest.** `request()` resolves with exactly one outcome: `ok`, `error` (the guest's error, with its `data` held
to `espLimits.errorData`), `invalid` (the result failed the caller's schema, or the reply itself was malformed), `timeout`,
or `closed`. Late and duplicate replies are ignored. The one rejection is a transport that throws while sending, which
is a host bug, not a guest outcome.

**Guest → host.** Requests dispatch through a `Map`, so a method named `toString` or `__proto__` reaches nothing.

| Situation                                     | Reply                                                |
| --------------------------------------------- | ---------------------------------------------------- |
| Unknown method                                | `methodNotFound`                                     |
| Params fail the handler's schema              | `invalidParams`                                      |
| Handler throws `SurfaceRpcError`              | That error's code and message                        |
| Handler throws anything else                  | `internalError`, no details (logged on the host)     |
| More than `espLimits.concurrentGuestRequests` | `actionBlocked`                                      |
| Id reuses one still in flight                 | Nothing, because any reply would settle the original |
| Malformed request with a recoverable id       | `invalidRequest`                                     |
| Malformed reply                               | Nothing. It settles the host request as `invalid`    |

The host puts no deadline on a guest-request handler. A handler doing I/O must bound its own wait, or stuck calls use
up the concurrency slots for the rest of the session.

## Tools

Guest tools are WebMCP tools. The guest keeps descriptors and callbacks in its own registry (native WebMCP or the
SDK's shim) and ESP carries MCP's three methods, defined in `shared/embedded-surface-tools.ts`:

| Method                             | Direction    | Carries                                                        |
| ---------------------------------- | ------------ | -------------------------------------------------------------- |
| `tools/list`                       | host → guest | Descriptors only: name, description, input schema, annotations |
| `tools/call`                       | host → guest | One tool name and JSON arguments; the result is one string     |
| `notifications/tools/list_changed` | guest → host | Nothing. The host lists again                                  |

`createSurfaceTools` (`src/components/embedded/surface-tools.ts`) is the host side. One instance serves one document
session, so a new document starts with an empty list. It lists after the handshake and after each `list_changed`,
honors 20 of those per session, and lets only the newest discovery publish. Descriptors parse one at a time: a bad
name, a missing description or an oversized schema drops that tool only, a duplicate name keeps the first, and a
malformed annotation reads as absent. A name must be 1-60 characters of `[a-zA-Z0-9_-]`, because the host offers it to
the model as `app_<name>`.

Descriptions and results are untrusted guest text, and the host fences them before a model reads them. The fence lives
in one place, `src/components/embedded/tool-fence.ts`: `createSurfaceTools` fences every result it returns, and the
tool-list helpers fence descriptions for the system prompt. Both neutralize the fence's own markers in the guest's text,
case-insensitively and tolerant of whitespace, so a guest cannot end its own fence.

Approval is the consumer's step, not the tools module's. Whatever calls `createSurfaceTools.call` must wait for the
user first, and an app's `readOnlyHint` never skips it: every call waits for the user's approval mode, never the
guest's word. `createMiniAppTools` does this today on the v3 wire. `createSurfaceTools` is not exported from the
`@/components/embedded` barrel until THU-1436 gives it a first caller.

## Bounds

Untrusted text is **clamped, not rejected**: an over-long title or error message is cut to its limit, and the message
still counts. Collections parse one element at a time (`parseEach`), so one bad member costs only itself. A structured
value over budget is withheld whole, with a reason (`boundStructuredValue`), because the model should hear "this was too
large" rather than assume the surface had nothing. The bounded value is the JSON round-trip of what was measured, so a
structured-clone `Map` or `ArrayBuffer` cannot pass as `{}`.

The numbers live in `espDeadlinesMs` and `espLimits`. They are not repeated here so this page cannot drift from them.

## Error codes

`-326xx` codes are JSON-RPC 2.0's predefined ones, so generic client libraries report them sensibly. `-320xx` codes are
ESP's own (`espErrorCodes`). They share numbers with `miniAppRpcErrors` but not meanings: `-32001` is
`capabilityUnavailable` here and `authUnavailable` in the Mini App protocol. A guest SDK speaking both during the
migration must not map one onto the other.
