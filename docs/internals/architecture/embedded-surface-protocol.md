# Embedded Surface Protocol

The Embedded Surface Protocol (ESP) is the one wire format between Thunderbolt and a web page it shows to the user: an
[HTML artifact](artifacts.md) today, and a pinned browser page next.

Throughout this page, **document** means the web page loaded in a surface, in the browser sense of `window.document`:
the artifact's HTML inside its sandbox, or the page in the desktop browser webview. It never means a file or a user's
document. Each load of a page is a new document, so a navigation or reload ends one document and starts the next.

**Status:** the RPC core has two callers: the artifact harness (`src/artifacts/connection.ts`) and native browser
pages (`src/browser/native-connection.ts`), each with its own transport. The WebMCP tool layer described under [Tools](#tools) is not in the tree: it
depended on the WebMCP tool API, which the unified-pages work retired, and returns with whatever surface needs it.

## Where the code lives

| Layer           | File                                            | Owns                                                                                                                                 |
| --------------- | ----------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------ |
| Wire format     | `shared/embedded-surface-protocol.ts`           | Envelope, classification, handshake schema, capabilities, error codes, deadlines, size limits                                        |
| Host connection | `src/components/embedded/surface-connection.ts` | Handshake and version negotiation, session checks, correlation, dispatch, teardown                                                   |
| Transport       | One per surface                                 | Moving bytes and authenticating the sender. Artifacts: `src/artifacts/transport.ts`; native pages: `src/browser/native-transport.ts` |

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
  Transports inject a bootstrap (artifacts, and native webviews) that hands the guest its session id up front, and the
  connection ignores any payload that does not carry it.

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

Compatibility is a **set** of versions, so a new version can be added beside the old one for an overlap window, and
dropping support is a line someone deletes on purpose.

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

Not in the tree today. The design carried guest tools as WebMCP tools over MCP's `tools/list`, `tools/call` and
`notifications/tools/list_changed`, with `shared/embedded-surface-tools.ts` and `createSurfaceTools` on top of the
connection. That layer depended on the WebMCP tool API that the unified-pages work retired, so it was left out of the
restore; `espLimits` still carries its budgets. A surface that brings tools back restores that layer and keeps the
rule that guest descriptions and results are untrusted text, fenced before a model reads them, with approval left to
the consumer.

## Notifications

`espGuestNotifications.runtimeError` (`ui/notifications/error`, params `{ message }`, clamped to
`espLimits.runtimeError`) is the core's one guest to host notification: a guest that declares the `errors` capability
reports "something threw in here", and the host shows it. A surface may add fields (the artifact adds `reason`) but
never renames the method. Like every notification it is dropped before `ui/initialize`.

## The artifact surface

The artifact is the first surface on the core. Its transport (`createArtifactTransport`) is a document-owned
`MessageChannel` port: it binds the port from an `artifact-connect` bootstrap only when the sender is the frame's
window, the render nonce matches and exactly one port arrived, and it closes when the guest posts an
`artifact-disconnect` control message on unload. That authentication is the transport's job and the core never sees it;
the session id (injected into the artifact's bootstrap) is the core's.

The guest sends `ui/initialize` first, declaring surface `artifact` and the `errors` capability. The artifact adds one
method of its own, `ui/notifications/size-changed` (`{ height }`), and its host to guest requests are the `page/*`
page-driver methods. Neither belongs to the core: a browser page has no frame to size, and `page/*` is the driver's
vocabulary. The details, including how verification and the frame read the handshake, are in
[artifacts.md](artifacts.md#the-harness-protocol).

## The native browser page surface

A native page (desktop webview, mobile webview) cannot send anything back: `page-driver.js` is evaluated into it by
the privileged adapter and grants the page no IPC, no message channel and no listener the page could post to. That
guarantee stays. So `createNativeTransport` makes the **TypeScript adapter the guest**: it opens the session with
`ui/initialize` (surface `browser`, no capabilities), and answers each host `page/*` request by relaying it to a
`NativePageRelay`. The desktop relay (`src/browser/native-relay.ts`) calls the Tauri commands that evaluate the
driver; the mobile relay (`src/pages/adapters/mobile-relay.ts`) calls the pages plugin. Rust and the plugin hold the
only expressions that ever run in the page.

There is no sender to authenticate, because both ends are the app's own process and nothing the page writes reaches
the transport. A relay failure becomes an `internalError` reply carrying its message; a method outside `page/*` is
`methodNotFound`.

Action tickets keep working because every relayed request gets an `AbortSignal`. `page/action` hands it to
`invokeBrowserAction`, which holds the native input ticket. Stop aborts the caller's signal, which aborts the relay
and revokes queued input while the caller is told at once; replacing the document closes the connection, which
aborts every relay still running. A new document needs a new connection. The host deadline
(`nativePageDeadlineMs`) is above `espDeadlinesMs.dom` because native work has budgets of its own.

## Inspecting traffic

In a dev build the connection publishes every message of its session, in both directions, to
`src/components/embedded/surface-inspector.ts`. The tap is gated on `import.meta.env.DEV`, so a release build drops
it. It dispatches a `thunderbolt:esp-traffic` event and keeps the last 500 messages in
`window.__thunderboltEspTraffic`. The Firefox and Chrome panel in [`devtools-extension/`](../../../devtools-extension/README.md)
reads both. Long strings are cut in the tap's copy, and only authenticated, own-session messages are published.

## Bounds

Untrusted text is **clamped, not rejected**: an over-long title or error message is cut to its limit, and the message
still counts. Collections parse one element at a time (`parseEach`), so one bad member costs only itself. A structured
value over budget is withheld whole, with a reason (`boundStructuredValue`), because the model should hear "this was too
large" rather than assume the surface had nothing. The bounded value is the JSON round-trip of what was measured, so a
structured-clone `Map` or `ArrayBuffer` cannot pass as `{}`.

The numbers live in `espDeadlinesMs` and `espLimits`. They are not repeated here so this page cannot drift from them.

## Error codes

`-326xx` codes are JSON-RPC 2.0's predefined ones, so generic client libraries report them sensibly. `-320xx` codes are
ESP's own (`espErrorCodes`).
