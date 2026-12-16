/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

/**
 * Thunderbolt Mini App bridge — guest side.
 *
 * Drop this file into any web app you want to embed in Thunderbolt. It has no
 * dependencies and knows nothing about React, so the same file works in Vue,
 * Svelte, or plain JS. The React binding lives in `use-thunderbolt.ts` next to
 * it and is a thin wrapper over this.
 *
 * Wire format is JSON-RPC 2.0 over `postMessage`, stamped with a
 * `protocol: 'thunderbolt-miniapp'` marker so neither side has to sift through
 * unrelated traffic on the message bus.
 *
 * Lifecycle:
 *   1. `connect()` posts `initialize` to the parent and waits for the reply.
 *   2. The host asks for context with `ui/get-context` whenever the model needs
 *      it, and your `getContext` answers with the *current* view.
 *   3. Call `openChat()` to ask Thunderbolt to open its chat panel.
 *
 * The host never trusts us and we never trust the host: every inbound message is
 * checked against the origin we were told to expect.
 */

import { elementAtPoint, type HighlightedElement } from './selection-hit-test'
import { installWebMcp } from './webmcp'
import { resolveCallableTool, toWireDescriptors, toWireError, toWireResult, type WireToolResult } from './wire-tools'

/**
 * The Thunderbolt origin `connect()` talks to when given none: the dev server.
 * Also the origin to name in `exposedTo` when registering tools during
 * development.
 */
export const defaultHostOrigin = 'http://localhost:1420'

/** Exported for the tests; not re-exported from `index.ts`, so not public API. */
export const protocolMarker = 'thunderbolt-miniapp'
/**
 * The wire version we declare at handshake.
 *
 * Must be a member of the host's `supportedProtocolVersions`
 * (`shared/mini-app-protocol.ts`) or the handshake is rejected outright — which
 * is exactly what a bump on one side alone causes, and it is silent in tests
 * that build the handshake from the host's own constant. `protocol-version.test.ts`
 * beside the host reads both literals off disk to keep them honest.
 */
const protocolVersion = 3

/**
 * An id for *this document*, minted once and kept for as long as it lives.
 *
 * Module state, which is per-document by construction: navigating re-evaluates
 * the module and the next page gets a different id. That is the whole property
 * the host needs — it cannot tell the frame's documents apart on its own,
 * because a cross-origin `load` event carries no identity.
 *
 * Lazy rather than eagerly assigned, so importing this module during SSR
 * neither needs `crypto` nor mints an id nobody will send.
 */
let documentIdValue: string | null = null

const documentId = (): string => (documentIdValue ??= crypto.randomUUID())

export type MiniAppContext = {
  /** Short label for the current view. */
  title: string
  /** Prose written for a language model to read. This is what it reasons over. */
  summary: string
  /** Arbitrary structured state. Thunderbolt forwards it without interpreting it. */
  data?: unknown
  /** Whatever is focused right now, if the app has a notion of selection. */
  selection?: unknown
}

export type Theme = 'light' | 'dark'

/** Surface the app is embedded in. Lets a layout adapt rather than just shrink. */
export type Platform = 'web' | 'desktop' | 'ios' | 'android'

/** A Thunderbolt-issued identity token, scoped to this app. */
export type AuthToken = {
  /** Compact JWS. Send it to *your* backend; verify it there. */
  token: string
  /** ISO 8601. */
  expiresAt: string
}

/** A file to hand Thunderbolt to save. */
export type DownloadableFile = {
  /** Name to save under, extension included: it decides the file's type. */
  name: string
  /** Text is saved as UTF-8; bytes as they are. */
  contents: string | Uint8Array | ArrayBuffer
  /** Only consulted when `name` has no extension. */
  mimeType?: string
}

/**
 * Ambient host state. Delivered whole at connect, then partially whenever a
 * piece of it changes — so treat an update as a patch, not a replacement.
 */
export type HostContext = {
  theme: Theme
  /** BCP 47, e.g. `de-DE`. Use it instead of shipping your own language picker. */
  locale: string
  platform: Platform
}

export type ConnectOptions = {
  /** Name reported to the host during the handshake. */
  appName: string
  /**
   * Origin of the embedding Thunderbolt instance. Inbound messages from anywhere
   * else are ignored. Defaults to the dev server (port 1420, a Tauri convention
   * rather than Vite's usual 5173); set it explicitly in production.
   */
  hostOrigin?: string
  /**
   * Called on connect with the full host context, then again with a patch each
   * time part of it changes. Merge rather than overwrite.
   */
  onHostContextChange?: (patch: Partial<HostContext>) => void
  /**
   * What the user is looking at, right now.
   *
   * Called on every `get_app_context`, so it must read your live state rather
   * than a snapshot taken earlier — that is the whole point. Return `null` while
   * you have nothing to report (still loading, say); the host tells the model it
   * could not read the screen, which is better than a stale answer presented as
   * current.
   *
   * Keep it cheap. It sits on the model's critical path and the host gives up
   * after a couple of seconds.
   *
   * This replaces `sendContext()`, which pushed to a host-side cache and put the
   * burden on you to re-publish on every meaningful change — miss one and the
   * assistant confidently described a screen the user had left.
   */
  getContext?: () => MiniAppContext | null
  /**
   * Report text selections to the host, so it can float an "Ask about this"
   * control over highlighted text. On by default — the app gets the feature
   * without writing any code for it. Set false for an app that manages its own
   * selection UI and would collide.
   */
  watchSelection?: boolean
  /**
   * Resolve a marquee rectangle to the things inside it, for the host's Select
   * tool. Defaults to a generic DOM hit-test that works on any markup — override
   * when your app can give a cleaner, more semantic answer (returning domain
   * objects rather than scraped text).
   */
  resolveElementAt?: (point: { x: number; y: number }) => HighlightedElement | null
  /**
   * Ask Thunderbolt who the user is.
   *
   * Off by default: an app that doesn't need identity shouldn't cause a token to
   * be minted. Turn it on and `getAuthToken()` starts returning a JWT whose
   * `aud` is this app's origin, signed with the secret you were issued at
   * deploy time.
   */
  auth?: boolean
}

export type Connection = {
  /** Ask the host to open its chat panel, optionally seeding the composer. */
  openChat: (prompt?: string) => void
  /** Host context at connect time. */
  hostContext: HostContext
  /**
   * A currently-valid identity token, or null when the host can't issue one.
   *
   * Refreshes itself when the current token is close to expiring, so call it
   * before each request to your backend rather than caching the result. A frame
   * can sit open for hours; a token you held onto cannot.
   */
  getAuthToken: () => Promise<AuthToken | null>
  /** Whether this Thunderbolt can save files for the app, via `downloadFile`. */
  canDownloadFiles: boolean
  /**
   * Ask Thunderbolt to save a file for the user.
   *
   * The app cannot save one itself: Thunderbolt frames it without
   * `allow-downloads`, and its desktop webview has no downloads at all.
   * Thunderbolt asks the user first, so this resolves once they have agreed
   * and the file is saved, and rejects with Thunderbolt's reason otherwise:
   * declined, expired, a type or size it does not allow, or a failed save.
   *
   * Speaks MCP Apps' `ui/download-file`, so the request is the same one an MCP
   * App would send.
   */
  downloadFile: (file: DownloadableFile) => Promise<void>
  /**
   * Tell the host something went wrong in here.
   *
   * Uncaught errors and unhandled rejections are forwarded automatically once
   * connected; this is for failures you catch yourself and still want surfaced
   * — a fetch that came back 500, a parse that failed. The host shows it as a
   * strip over the frame and truncates at 500 characters.
   */
  reportError: (message: string) => void
  /** Remove listeners. */
  disconnect: () => void
}

type PendingResolver = (result: unknown) => void

/** One in-flight guest request: how to settle it, and the deadline that will. */
type PendingRequest = { settle: PendingResolver; timer: ReturnType<typeof setTimeout> }

/**
 * Longest an ordinary request waits for the host.
 *
 * Requests used to have no deadline at all and `disconnect()` left `pending`
 * untouched, so a token request made just before the host stopped answering —
 * or just before the component unmounted — stayed pending forever, and the
 * caller's `await` never returned. Settling as a failure rather than rejecting
 * keeps the existing shape: every caller already handles an `{ error }` reply,
 * because that is what the host sends when a request genuinely fails.
 */
const requestTimeoutMs = 10_000

/**
 * Longest a save waits, which includes the user deciding whether to allow it.
 *
 * Longer than the host's own two-minute window for that decision, so the host's
 * answer (including "expired" when nobody answered) always arrives first.
 */
const downloadRequestTimeoutMs = 150_000

/**
 * Debounce for selection reporting. `selectionchange` fires per character while
 * dragging, and the host repositions a floating control on every message — this
 * waits for the selection to settle instead.
 */
const selectionDebounceMs = 180

/**
 * How long a burst of `toolchange` events is gathered into one host
 * notification. Exported for the tests.
 */
export const toolChangeCoalesceMs = 50

/**
 * Read the current selection as the host wants it: the text plus where it sits
 * in *this frame's* viewport. Returns null for a collapsed or empty selection,
 * which the host reads as "dismiss the control".
 */
const readSelection = (): {
  text: string
  rect?: { x: number; y: number; width: number; height: number }
} | null => {
  const selection = window.getSelection()
  if (!selection || selection.isCollapsed || selection.rangeCount === 0) {
    return null
  }
  const text = selection.toString().trim()
  if (text.length === 0) {
    return null
  }
  const bounds = selection.getRangeAt(0).getBoundingClientRect()
  // A zero-area rect means the range isn't laid out (e.g. inside a hidden
  // element); send the text without geometry rather than pinning a control to 0,0.
  const rect =
    bounds.width > 0 || bounds.height > 0
      ? { x: bounds.x, y: bounds.y, width: bounds.width, height: bounds.height }
      : undefined
  return { text, rect }
}

/** A non-null, non-array object, the only shape a tool's input can take. */
const isPlainObject = (value: unknown): value is object =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

/** Identity claims Thunderbolt puts in the token. */
export type TokenClaims = {
  sub: string
  email: string
  name: string
  aud: string
  iss: string
  exp: number
}

/**
 * Read the claims out of a token **without verifying it.**
 *
 * Fine for putting a name in the corner of your UI. Never fine for deciding
 * what someone is allowed to do — anyone can hand your page a JWT that says
 * whatever they like, and this function will happily read it back.
 *
 * Real verification needs the signing secret you were issued at deploy time,
 * which belongs on your server, not in a bundle every user can read. Send the
 * token to your backend and verify it there.
 */
export const readTokenClaims = (token: string): TokenClaims | null => {
  const payload = token.split('.')[1]
  if (!payload) {
    return null
  }
  try {
    /*
     * Decoded as UTF-8, not as a Latin-1 "binary string".
     *
     * `atob` yields one char per *byte*, but a JWT payload is base64url over
     * UTF-8 — so a name like "Müller" came back mojibake'd. It failed silently
     * too: the mangled bytes are still valid JSON, so nothing threw and the
     * garbled name went straight into the UI, which is the one use this function
     * documents itself as being for.
     */
    const bytes = Uint8Array.from(atob(payload.replace(/-/g, '+').replace(/_/g, '/')), (char) => char.charCodeAt(0))
    return JSON.parse(new TextDecoder().decode(bytes)) as TokenClaims
  } catch {
    return null
  }
}

/**
 * Why `connect` rejected, when the reason is "nobody is framing us".
 *
 * A distinct type because that outcome is a *supported mode* and every other
 * rejection is a fault. They were indistinguishable — a bare `catch` treating
 * all of them as standalone swallowed a refused handshake, an unsupported
 * protocol version, a handshake timeout and any implementation error alike, so
 * the host eventually showed a generic unreachable panel and the actionable
 * cause was gone.
 */
export class NotEmbeddedError extends Error {
  constructor() {
    super('not embedded: window.parent === window')
    this.name = 'NotEmbeddedError'
  }
}

/** Are we actually inside a frame? Running standalone is legal — just not embedded. */
export const isEmbedded = (): boolean => typeof window !== 'undefined' && window.parent !== window

/** Base64 in chunks: spreading a whole file into `String.fromCharCode` overflows the stack. */
const toBase64 = (contents: Uint8Array | ArrayBuffer): string => {
  const bytes = contents instanceof Uint8Array ? contents : new Uint8Array(contents)
  const chunk = 0x8000
  const parts = Array.from({ length: Math.ceil(bytes.length / chunk) }, (_, index) =>
    String.fromCharCode(...bytes.subarray(index * chunk, (index + 1) * chunk)),
  )
  return btoa(parts.join(''))
}

/** MCP's `EmbeddedResource` for a file: the name rides in the URI, bytes as base64. */
const toEmbeddedResource = ({ name, contents, mimeType }: DownloadableFile) => ({
  type: 'resource',
  resource: {
    uri: `file:///${encodeURIComponent(name)}`,
    ...(mimeType ? { mimeType } : {}),
    ...(typeof contents === 'string' ? { text: contents } : { blob: toBase64(contents) }),
  },
})

/**
 * Connect to the Thunderbolt host.
 *
 * Resolves once the host answers `initialize`, or rejects after `timeoutMs` —
 * which is the normal outcome when the app is opened directly in a browser tab
 * rather than embedded, so callers should treat rejection as "run standalone",
 * not as an error.
 */
export const connect = (options: ConnectOptions, timeoutMs = 5_000): Promise<Connection> => {
  const {
    appName,
    hostOrigin = defaultHostOrigin,
    onHostContextChange,
    watchSelection = true,
    resolveElementAt = (point: { x: number; y: number }) => elementAtPoint(point),
    getContext,
    auth = false,
  } = options

  /*
   * Native WebMCP where the browser has it, the shim otherwise. Taken before the
   * handshake so the registry exists whether or not one ever succeeds: an app
   * that registers tools outside a Thunderbolt frame is registering with the
   * browser, which is none of our business to gate.
   */
  const { modelContext } = installWebMcp()

  return new Promise<Connection>((resolve, reject) => {
    if (!isEmbedded()) {
      reject(new NotEmbeddedError())
      return
    }

    let nextId = 1
    const pending = new Map<number, PendingRequest>()

    /** Settle one request once, clearing its deadline. Safe to call twice. */
    const settlePending = (id: number, result: unknown) => {
      const entry = pending.get(id)
      if (!entry) {
        return
      }
      clearTimeout(entry.timer)
      pending.delete(id)
      entry.settle(result)
    }

    const post = (payload: Record<string, unknown>) => {
      // Targeted origin, never '*' — a wildcard would broadcast app state to
      // whatever page happens to be framing us.
      window.parent.postMessage({ jsonrpc: '2.0', protocol: protocolMarker, ...payload }, hostOrigin)
    }

    const request = (method: string, params: unknown, deadlineMs = requestTimeoutMs): Promise<unknown> => {
      const id = nextId++
      return new Promise((resolveRequest) => {
        const timer = setTimeout(
          () =>
            settlePending(id, { error: { message: `Thunderbolt did not answer ${method} within ${deadlineMs}ms` } }),
          deadlineMs,
        )
        pending.set(id, { settle: resolveRequest, timer })
        post({ id, method, params })
      })
    }

    const notify = (method: string, params: unknown) => post({ method, params })

    /**
     * Tell the host its tool list is out of date, so it re-runs `tools/list`.
     *
     * WebMCP fires `toolchange` once per registration, and an app registering
     * its tools at startup does so in a burst. Each notification costs the host
     * a `tools/list` round trip, and it stops listening after a few dozen in
     * one document, so a burst is coalesced into one notification. Before the
     * handshake nothing is sent: the host lists tools once it is connected.
     */
    let connected = false
    let announceTimer: ReturnType<typeof setTimeout> | undefined

    const announceToolChange = () => {
      if (!connected) {
        return
      }
      clearTimeout(announceTimer)
      announceTimer = setTimeout(() => notify('ui/notifications/tools-changed', {}), toolChangeCoalesceMs)
    }

    modelContext.addEventListener('toolchange', announceToolChange)

    /** Rejected tools already reported, so a re-list does not repeat the same error. */
    const reportedRejections = new Set<string>()

    /**
     * Answer `tools/list` with descriptors read back through `getTools()`.
     *
     * Never leaves the request unanswered. The host waits out its deadline
     * otherwise, and reads that as "this app has no tools" for the whole
     * document.
     */
    const answerToolsList = async (requestId: unknown): Promise<void> => {
      try {
        const { descriptors, rejected } = toWireDescriptors(await modelContext.getTools())
        for (const { name, reason } of rejected) {
          const message = `tool "${name}" is not offered to Thunderbolt: ${reason}`
          if (!reportedRejections.has(message)) {
            reportedRejections.add(message)
            console.warn(`[thunderbolt] ${message}`)
            reportError(message)
          }
        }
        post({ id: requestId, result: { tools: descriptors } })
      } catch (error) {
        reportError(`tools/list failed: ${error instanceof Error ? error.message : String(error)}`)
        post({ id: requestId, result: { tools: [] } })
      }
    }

    /** Aborted on disconnect, so a tool still running when the connection ends is told to stop. */
    const toolCalls = new AbortController()

    const runTool = async (name: string, args: unknown): Promise<WireToolResult> => {
      try {
        const resolved = resolveCallableTool(await modelContext.getTools(), name)
        if ('failure' in resolved) {
          return resolved.failure
        }
        if (args !== undefined && !isPlainObject(args)) {
          return { content: `The ${name} tool could not run: arguments must be an object.`, isError: true }
        }
        return toWireResult(await modelContext.executeTool(resolved.tool, args ?? {}, { signal: toolCalls.signal }))
      } catch (error) {
        return toWireError(name, error)
      }
    }

    /**
     * Run one host-requested tool and answer on the same request id.
     *
     * Through `executeTool`, WebMCP's own accessor, so native WebMCP and the
     * shim run the tool the same way and fail the same way. Nothing is posted
     * once disconnected: the host has already given up on the request.
     */
    const answerToolCall = async (requestId: unknown, name: string, args: unknown): Promise<void> => {
      const result = await runTool(name, args)
      if (connected) {
        post({ id: requestId, result })
      }
    }

    const handleMessage = (event: MessageEvent) => {
      if (event.origin !== hostOrigin || event.source !== window.parent) {
        return
      }
      const data = event.data as
        | {
            protocol?: string
            id?: number
            result?: unknown
            error?: unknown
            method?: string
            params?: unknown
          }
        | undefined
      if (!data || data.protocol !== protocolMarker) {
        return
      }

      // A request from the host: has an id *and* a method, and expects a reply.
      // Checked before the reply path, which keys only on id.
      if (typeof data.id === 'number' && typeof data.method === 'string') {
        if (data.method === 'ui/element-at') {
          const point = data.params as { x?: number; y?: number } | undefined
          // Reply even when we can't answer — the host times out otherwise, and a
          // silent timeout looks identical to a broken app.
          const element =
            typeof point?.x === 'number' && typeof point?.y === 'number'
              ? resolveElementAt({ x: point.x, y: point.y })
              : null
          post({ id: data.id, result: { element } })
          return
        }
        if (data.method === 'ui/get-context') {
          /*
           * Answered even when we have nothing, and never allowed to throw.
           *
           * The host cannot tell a thrown `getContext` from a frame that went
           * away — both are silence, and silence costs the model the full
           * deadline. Replying `null` says "nothing to report" in one round
           * trip, which the host renders as "couldn't read the screen".
           */
          let context: MiniAppContext | null = null
          try {
            context = getContext?.() ?? null
          } catch (error) {
            reportError(`getContext threw: ${error instanceof Error ? error.message : String(error)}`)
          }
          post({ id: data.id, result: { context } })
          return
        }
        if (data.method === 'ui/identify') {
          /*
           * "Yes, and I am this document." The host asks after every frame
           * `load` to find out whether the handshake it holds belongs to the
           * page now in the frame. Answering at all is most of the signal — a
           * document whose `connect()` has not run yet cannot reply, and that
           * silence is what tells the host to reset and wait.
           */
          post({ id: data.id, result: { documentId: documentId() } })
          return
        }
        if (data.method === 'tools/list') {
          // Voided for the same reason as `tools/call` below.
          void answerToolsList(data.id)
          return
        }
        if (data.method === 'tools/call') {
          const params = data.params as { name?: string; arguments?: unknown } | undefined
          const requestId = data.id
          // Voided rather than awaited: a `message` listener cannot be async
          // without turning a rejection into an unhandled one, and the host
          // correlates the answer by id anyway, so nothing here needs ordering.
          void answerToolCall(requestId, params?.name ?? '', params?.arguments)
          return
        }
        return
      }

      if (typeof data.id === 'number') {
        settlePending(data.id, data.error ? { error: data.error } : data.result)
        return
      }

      if (data.method === 'ui/notifications/host-context-changed') {
        // Partial by contract: the host sends only what moved.
        onHostContextChange?.((data.params ?? {}) as Partial<HostContext>)
      }
    }

    window.addEventListener('message', handleMessage)

    let teardownSelection: (() => void) | null = null
    let teardownErrors: (() => void) | null = null

    const disconnect = () => {
      window.removeEventListener('message', handleMessage)
      modelContext.removeEventListener('toolchange', announceToolChange)
      clearTimeout(announceTimer)
      toolCalls.abort()
      connected = false
      teardownSelection?.()
      teardownSelection = null
      teardownErrors?.()
      teardownErrors = null
      /*
       * Settle whatever was in flight. The listener is gone, so nothing will
       * ever answer these — leaving them in the map left the caller's `await`
       * hanging for the life of the page, which is how an unmounted component's
       * pending token request became a permanent leak.
       */
      for (const id of [...pending.keys()]) {
        settlePending(id, { error: { message: 'Disconnected from Thunderbolt before the request was answered' } })
      }
    }

    /**
     * Forward a failure to the host, bounded to what it will accept.
     *
     * Thunderbolt cannot see inside a cross-origin frame, so an app that throws
     * is invisible to it: the panel looks fine and the user has no idea why the
     * numbers stopped moving. Artifacts report this for free because the host
     * writes their harness; an app has to volunteer it.
     */
    const reportError = (message: string) => {
      notify('ui/notifications/error', { message: message.slice(0, 500) })
    }

    /** Report uncaught errors and unhandled rejections until disconnected. */
    const startWatchingErrors = () => {
      const onError = (event: ErrorEvent) => reportError(event.message || 'Unknown error')
      const onRejection = (event: PromiseRejectionEvent) => reportError(`Unhandled rejection: ${String(event.reason)}`)

      window.addEventListener('error', onError)
      window.addEventListener('unhandledrejection', onRejection)
      return () => {
        window.removeEventListener('error', onError)
        window.removeEventListener('unhandledrejection', onRejection)
      }
    }

    /** Report selections until disconnected. */
    const startWatchingSelection = () => {
      let timer: ReturnType<typeof setTimeout> | undefined
      let lastSent: string | null = null

      const report = () => {
        const current = readSelection()
        // Deselecting must still be sent once (to dismiss the host control), but
        // repeated nulls while the user clicks around are noise.
        const key = current ? `${current.text}@${current.rect?.x ?? 'n'},${current.rect?.y ?? 'n'}` : null
        if (key === lastSent) {
          return
        }
        lastSent = key
        notify('ui/notifications/selection-changed', { selection: current })
      }

      const onSelectionChange = () => {
        clearTimeout(timer)
        timer = setTimeout(report, selectionDebounceMs)
      }

      document.addEventListener('selectionchange', onSelectionChange)
      // Scrolling moves the selection under a control that's already placed, so
      // re-report geometry rather than leaving it stranded.
      window.addEventListener('scroll', onSelectionChange, {
        passive: true,
        capture: true,
      })

      teardownSelection = () => {
        clearTimeout(timer)
        document.removeEventListener('selectionchange', onSelectionChange)
        window.removeEventListener('scroll', onSelectionChange, {
          capture: true,
        })
      }
    }

    const timer = setTimeout(() => {
      disconnect()
      reject(new Error(`Thunderbolt did not respond to initialize within ${timeoutMs}ms`))
    }, timeoutMs)

    // The one `.then` in this file, and deliberate: it sits inside a Promise
    // executor, which cannot be async — returning a promise from one is an
    // anti-pattern, and the timeout above has to be able to reject. Rewriting
    // it as async/await would mean restructuring the deadline race for no gain.
    void request(
      'ui/initialize',
      {
        protocolVersion,
        appName,
        documentId: documentId(),
        capabilities: {
          // Declared, so the host can say "this app reports no state" instead of
          // waiting out a deadline on every `get_app_context`.
          context: getContext !== undefined,
          selection: watchSelection,
          // Always: the registry exists in every document, and the host lists
          // it right after the handshake, then again on every
          // `tools-changed`. An app with no tools answers with an empty list.
          tools: true,
          auth,
        },
      },
      // One deadline for the handshake, not two racing: `connect`'s own timeout
      // owns it, and the per-request default would only fire after it.
      timeoutMs,
    ).then((result) => {
      clearTimeout(timer)
      const typed = result as
        | {
            hostContext?: HostContext
            capabilities?: { downloadFile?: boolean }
            auth?: AuthToken
            error?: { message?: string }
          }
        | undefined
      if (typed?.error) {
        disconnect()
        reject(new Error(typed.error.message ?? 'handshake rejected'))
        return
      }
      // Defaults keep a standalone or older host from leaving the app unstyled.
      const hostContext: HostContext = {
        theme: 'light',
        locale: 'en',
        platform: 'web',
        ...(typed?.hostContext ?? {}),
      }
      onHostContextChange?.(hostContext)
      if (watchSelection) {
        startWatchingSelection()
      }
      teardownErrors = startWatchingErrors()
      connected = true
      // Refresh slightly early: a token that expires while a request is in
      // flight fails at the far end, where the error is least legible.
      const refreshSkewMs = 30_000
      let currentToken: AuthToken | null = typed?.auth ?? null

      const getAuthToken = async (): Promise<AuthToken | null> => {
        if (currentToken && Date.parse(currentToken.expiresAt) - Date.now() > refreshSkewMs) {
          return currentToken
        }
        const next = (await request('ui/request-auth-token', {})) as
          | { token?: string; expiresAt?: string; error?: unknown }
          | undefined
        currentToken = next?.token && next?.expiresAt ? { token: next.token, expiresAt: next.expiresAt } : null
        return currentToken
      }

      const canDownloadFiles = typed?.capabilities?.downloadFile === true

      const downloadFile = async (file: DownloadableFile): Promise<void> => {
        if (!canDownloadFiles) {
          throw new Error('This version of Thunderbolt cannot save files')
        }
        const reply = (await request(
          'ui/download-file',
          { contents: [toEmbeddedResource(file)] },
          downloadRequestTimeoutMs,
        )) as { error?: { message?: string } } | undefined
        if (reply?.error) {
          throw new Error(reply.error.message ?? 'Thunderbolt did not save the file')
        }
      }

      resolve({
        getAuthToken,
        canDownloadFiles,
        downloadFile,
        openChat: (prompt) => void request('ui/open-chat', prompt ? { prompt } : {}),
        reportError,
        hostContext,
        disconnect,
      })
    })
  })
}
