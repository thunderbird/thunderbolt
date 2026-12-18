/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import type { SurfaceTransport } from '@/components/embedded/surface-connection'
import {
  classifyEspMessage,
  espCoreMethods,
  espErrorCodes,
  espProtocolMarker,
  espProtocolVersion,
  type EspErrorCode,
  type EspMessage,
  type EspRequestId,
} from '@shared/embedded-surface-protocol'

/**
 * Runs one `page/*` request natively: Rust (desktop) or the pages plugin (mobile) evaluates it in the page.
 * `signal` aborts when the request is cancelled or the document is gone, so a relay holding native input
 * can revoke it.
 */
export type NativePageRelay = (method: string, params: unknown, signal: AbortSignal) => Promise<unknown>

export type NativeTransport = SurfaceTransport & {
  /**
   * Runs `send`, tying the request it relays to `signal`: aborting `signal` aborts that one request and no other.
   * `send` must issue exactly one request synchronously, which `connection.request` does.
   */
  withSignal: <T>(signal: AbortSignal | undefined, send: () => T) => T
}

const pageMethodPrefix = 'page/'

/**
 * The ESP transport for a native browser page.
 *
 * A native page cannot talk back: `page-driver.js` is evaluated into it by the privileged adapter and
 * grants the page no IPC, no message channel and no `window` listener. So the TypeScript adapter plays
 * the guest end of the connection itself. It opens the session with `ui/initialize`, then answers each
 * host `page/*` request by relaying it to `relay` and posting the outcome back as the reply.
 *
 * There is no sender to authenticate: both ends run in the app's own process, and nothing the page
 * writes reaches this transport. The trust boundary is `relay`, which only ever runs the fixed
 * expressions Rust holds.
 *
 * The transport closes with the document, when the connection unsubscribes.
 */
export const createNativeTransport = ({
  sessionId,
  name,
  relay,
}: {
  sessionId: string
  /** The page's title, sent as the guest's name. */
  name: string
  relay: NativePageRelay
}): NativeTransport => {
  const inFlight = new Set<AbortController>()
  /** Set only while `withSignal` runs, so it can only belong to the request sent inside it. */
  let callerSignal: AbortSignal | undefined
  let listener: Parameters<SurfaceTransport['subscribe']>[0] | undefined

  const envelope = { jsonrpc: '2.0', protocol: espProtocolMarker, sessionId } as const

  const reply = (id: EspRequestId, outcome: { result: unknown } | { code: EspErrorCode; message: string }) => {
    if (!listener) {
      return
    }
    listener.onMessage(
      'result' in outcome
        ? { ...envelope, id, result: outcome.result ?? null }
        : { ...envelope, id, error: { code: outcome.code, message: outcome.message } },
    )
  }

  const relayRequest = async (id: EspRequestId, method: string, params: unknown) => {
    const controller = new AbortController()
    inFlight.add(controller)
    // Read before the first await: `callerSignal` is only set for the synchronous `send` that started this.
    const caller = callerSignal
    caller?.addEventListener('abort', () => controller.abort(caller.reason), { once: true })
    try {
      reply(id, { result: await relay(method, params, controller.signal) })
    } catch (error) {
      reply(id, {
        code: espErrorCodes.internalError,
        message: error instanceof Error ? error.message : String(error),
      })
    } finally {
      inFlight.delete(controller)
    }
  }

  return {
    send: (message: EspMessage) => {
      const classified = classifyEspMessage(message)
      // The host's replies (to our `ui/initialize`) and notifications need nothing from a native page.
      if (classified?.kind !== 'request') {
        return
      }
      if (!classified.method.startsWith(pageMethodPrefix)) {
        reply(classified.id, { code: espErrorCodes.methodNotFound, message: 'Method not found' })
        return
      }
      void relayRequest(classified.id, classified.method, classified.params)
    },
    subscribe: (next) => {
      listener = next
      // Delivered after `subscribe` returns, so the connection already holds its unsubscribe handle.
      queueMicrotask(() =>
        listener?.onMessage({
          ...envelope,
          id: 1,
          method: espCoreMethods.initialize,
          params: { protocolVersion: espProtocolVersion, surface: 'browser', name, capabilities: {} },
        }),
      )
      return () => {
        listener = undefined
        const reason = new Error('The page document changed. Observe it again.')
        inFlight.forEach((controller) => controller.abort(reason))
        inFlight.clear()
      }
    },
    withSignal: (signal, send) => {
      callerSignal = signal
      try {
        return send()
      } finally {
        callerSignal = undefined
      }
    },
  }
}
