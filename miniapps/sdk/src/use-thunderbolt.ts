/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

'use client'

/**
 * React binding over `thunderbolt-bridge.ts`.
 *
 * Kept separate from the transport so the bridge itself stays framework-free —
 * a customer on Vue or Svelte copies only the other file.
 */

import { useCallback, useEffect, useRef, useState } from 'react'
import {
  connect,
  NotEmbeddedError,
  type AuthToken,
  type Connection,
  type DownloadableFile,
  type HostContext,
  type MiniAppContext,
} from './bridge'
import { descriptorSignature } from './model-context'
import type { ThunderboltTool } from './tools'

export type ThunderboltState = {
  /** True once the host has answered the handshake. */
  connected: boolean
  /** Host theme, locale and surface. Sensible defaults when running standalone. */
  hostContext: HostContext
  /** Ask the host to open its chat panel. No-op when not embedded. */
  openChat: (prompt?: string) => void
  /**
   * A valid identity token, refreshed as needed. Null when running standalone
   * or when the host has no audience configured for this app.
   */
  getAuthToken: () => Promise<AuthToken | null>
  /** Whether the host can save files, so an export control can hide where it cannot. */
  canDownloadFiles: boolean
  /** Ask the host to save a file; see `Connection.downloadFile`. Rejects when not connected. */
  downloadFile: (file: DownloadableFile) => Promise<void>
  /**
   * Why the connection failed, when it failed for a reason worth showing.
   *
   * Null both when connected and when simply not embedded — running standalone
   * in a browser tab is a supported mode, not a fault. Anything else (a refused
   * handshake, an unsupported protocol version, a handshake timeout) lands here
   * so the app can say something better than nothing.
   */
  connectionError: string | null
}

/**
 * `tools` accepts a getter as well as an array — the bridge itself already does,
 * and it lets a component call this hook *before* the tools are defined. That
 * matters when the tool bodies need something the hook returns (the host locale,
 * say), which would otherwise be a chicken-and-egg between the two.
 *
 * It is also optional. `document.modelContext.registerTool()` works in any Mini
 * App, React or not, and is what a tool meant to run outside Thunderbolt should
 * use; see `model-context.ts`. The array is the ergonomic choice *in React*, not
 * the only one.
 */
export const useThunderbolt = (
  appName: string,
  tools: ThunderboltTool[] | (() => ThunderboltTool[]) = [],
  options: {
    auth?: boolean
    /**
     * What the user is looking at, right now.
     *
     * Read on every `get_app_context`, so it must reflect live state — that is
     * the point. Passed through a ref like `tools`, so redefining it each render
     * (which any component closing over state will) does not tear down the
     * connection.
     */
    getContext?: () => MiniAppContext | null
    /**
     * The Thunderbolt origin to talk to, and to trust replies from.
     *
     * Defaults to the dev server, which is why this has to be reachable from
     * here: `connect` has always accepted it, but the hook did not pass it on,
     * so the shipped React path could only ever target `http://localhost:1420`
     * and there was no way to deploy an app against a real host.
     */
    hostOrigin?: string
  } = {},
): ThunderboltState => {
  // One value because both settle at the same moment: when the handshake lands.
  const [link, setLink] = useState({ connected: false, canDownloadFiles: false })
  const { connected, canDownloadFiles } = link
  // Patched rather than replaced: host-context updates carry only what changed.
  const [hostContext, setHostContext] = useState<HostContext>({ theme: 'light', locale: 'en', platform: 'web' })
  const [connectionError, setConnectionError] = useState<string | null>(null)
  const connectionRef = useRef<Connection | null>(null)
  // Tools are read through a ref so redefining the array each render (which any
  // app using closures over state will do) doesn't tear down and rebuild the
  // connection. The closures inside stay live because the ref is reassigned.
  const toolsRef = useRef(tools)
  toolsRef.current = tools
  // Same reason as `tools`: an app's `getContext` closes over its own state, so
  // it is a new function every render and must not be an effect dependency.
  const getContextRef = useRef(options.getContext)
  getContextRef.current = options.getContext

  /*
   * A cheap signature of the tool set, so the effect below can fire on a real
   * change rather than on every render.
   *
   * `execute` is deliberately excluded: it is a new closure every render by
   * construction, so including it would make every render a change. What the
   * host actually holds is the descriptor, and that is what has to be resynced
   * when it moves.
   *
   * Through `descriptorSignature`, never a bare `JSON.stringify`. This runs
   * during render, and `inputSchema` is arbitrary app-supplied JSON Schema that
   * may hold a cycle or a `BigInt`, both of which throw — taking down the whole
   * app component rather than the one descriptor. Such a schema is rejected at
   * registration (`assertValidTool`), so the fallback is for the window before
   * that, not a way to ship one.
   */
  const signatureRef = useRef<string | null>(null)

  /**
   * Keep the host's tool list in step with the app's.
   *
   * The `tools` option is resolved lazily and nothing observes it, so an app
   * whose tools appear once data has loaded — `tools: () => loaded ? [...] : []`
   * — declared no `tools` capability at connect, the host never asked, and no
   * registry change ever fired to make it ask. The tools existed and the model
   * could not see them.
   *
   * Keyed on the signature, so this is a no-op on an ordinary re-render, and
   * `syncTools` is itself idempotent if one slips through.
   */
  const lastConnectedRef = useRef(connected)
  useEffect(() => {
    // Resolved here, after render, so a getter may close over values declared
    // below this hook call (`useThunderbolt('App', () => tools)`); calling it
    // during render would hit the temporal dead zone.
    const current = typeof toolsRef.current === 'function' ? toolsRef.current() : toolsRef.current
    const signature = current
      .map((tool) => descriptorSignature(tool) ?? `<unserialisable:${tool.name}>`)
      .join('\u0000')
    const changed = signature !== signatureRef.current || connected !== lastConnectedRef.current
    signatureRef.current = signature
    lastConnectedRef.current = connected
    if (changed) {
      void connectionRef.current?.syncTools()
    }
  })

  useEffect(() => {
    let cancelled = false
    /*
     * Start every attempt disconnected.
     *
     * The effect restarts when `hostOrigin` or `auth` changes, and it tears the
     * old bridge down — but `connected` stayed true across the gap. If the new
     * handshake then failed, the app went on reporting a live connection while
     * context updates, chat requests and token requests all silently did
     * nothing; and even when it succeeded, an app that publishes context off a
     * `connected` transition never saw one, so it never re-sent its state.
     */
    setLink({ connected: false, canDownloadFiles: false })
    setConnectionError(null)

    const open = async (): Promise<void> => {
      try {
        const connection = await connect({
          appName,
          onHostContextChange: (patch) => setHostContext((current) => ({ ...current, ...patch })),
          tools: () => (typeof toolsRef.current === 'function' ? toolsRef.current() : toolsRef.current),
          auth: options.auth,
          hostOrigin: options.hostOrigin,
          // Declared only when the app supplied one, so the capability the host
          // sees matches what this app can actually answer.
          getContext: options.getContext ? () => getContextRef.current?.() ?? null : undefined,
        })
        // A late handshake after unmount would otherwise leave a live listener
        // and a connection nobody can disconnect.
        if (cancelled) {
          connection.disconnect()
          return
        }
        connectionRef.current = connection
        setLink({ connected: true, canDownloadFiles: connection.canDownloadFiles })
      } catch (error) {
        if (cancelled) {
          return
        }
        /*
         * Not embedded is a mode; everything else is a fault.
         *
         * This used to be a bare `catch` that called all of them standalone,
         * which is right for the common case and wrong for every other one: a
         * refused handshake, an unsupported protocol version, a timeout and a
         * bug in here all looked identical, and the only symptom was a generic
         * unreachable panel with the cause discarded.
         */
        if (error instanceof NotEmbeddedError) {
          return
        }
        const message = error instanceof Error ? error.message : String(error)
        setConnectionError(message)
        // Reaches the host too: it forwards guest console errors into the panel
        // strip, which is the one place a developer is already looking.
        console.error('Mini App could not connect to Thunderbolt:', message)
      }
    }

    void open()

    return () => {
      cancelled = true
      connectionRef.current?.disconnect()
      connectionRef.current = null
    }
  }, [appName, options.auth, options.hostOrigin])

  // Memoised because callers put these in effect dependency arrays. Rebuilding
  // them each render made the context-publishing effect fire on every render,
  // posting an identical message across the bridge each time.
  const openChat = useCallback((prompt?: string) => connectionRef.current?.openChat(prompt), [])
  const getAuthToken = useCallback(async () => (await connectionRef.current?.getAuthToken()) ?? null, [])
  const downloadFile = useCallback(async (file: DownloadableFile) => {
    if (!connectionRef.current) {
      throw new Error('Not connected to Thunderbolt')
    }
    await connectionRef.current.downloadFile(file)
  }, [])

  return { connected, hostContext, openChat, getAuthToken, canDownloadFiles, downloadFile, connectionError }
}
