/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { z } from 'zod'

import { createSurfaceConnection } from '@/components/embedded/surface-connection'
import type { EspHostContext } from '@shared/embedded-surface-protocol'

import { createNativeTransport, type NativePageRelay } from './native-transport'

/**
 * Host backstop for one native request. Native work has budgets of its own (Rust times an operation out
 * at 10 seconds and input can queue behind another), and this only keeps a wedged webview from hanging a
 * model turn, so it sits above `espDeadlinesMs.dom`, which is sized for in-page DOM work.
 */
export const nativePageDeadlineMs = 30_000

const documentChangedMessage = 'The page document changed. Observe it again.'

/** A promise that rejects with the signal's reason once it aborts, and a way to stop listening. */
const rejectOnAbort = (signal: AbortSignal) => {
  const { promise, reject } = Promise.withResolvers<never>()
  const onAbort = () => reject(signal.reason)
  signal.addEventListener('abort', onAbort, { once: true })
  return { promise, dispose: () => signal.removeEventListener('abort', onAbort) }
}

export type NativePageConnection = {
  /**
   * Sends one `page/*` request and resolves with the result.
   *
   * Rejects with `signal.reason` once `signal` aborts, and revokes any native work the request queued.
   * Rejects with the native error's message when the page operation failed.
   */
  request: (method: string, params: unknown, signal?: AbortSignal) => Promise<unknown>
  /** Ends the session with the document, revoking whatever it still has queued. */
  close: () => void
}

/**
 * Opens the ESP connection to one native browser page, with the adapter playing the guest.
 *
 * Browser pages and artifacts then share one request vocabulary, deadlines and error codes; only the
 * transport differs. A new document needs a new connection.
 */
export const createNativePageConnection = ({
  name,
  relay,
  hostContext,
}: {
  name: string
  relay: NativePageRelay
  hostContext: EspHostContext
}): NativePageConnection => {
  const sessionId = crypto.randomUUID()
  const transport = createNativeTransport({ sessionId, name, relay })
  const connection = createSurfaceConnection({
    transport,
    sessionId,
    host: { name: 'Thunderbolt', capabilities: {}, context: hostContext },
  })

  return {
    close: connection.close,
    request: async (method, params, signal) => {
      signal?.throwIfAborted()
      const handshake = await connection.ready
      if (handshake.status !== 'ready') {
        throw new Error(documentChangedMessage)
      }
      signal?.throwIfAborted()
      // Stop must not wait on native code: the relay revokes its input in the background while the
      // caller hears about the stop at once. Only this request's relay is aborted, never another's.
      const stopped = signal ? rejectOnAbort(signal) : null
      // Aborted by the caller's Stop or by this request's own timeout, and by nothing else.
      const call = new AbortController()
      const forward = () => call.abort(signal?.reason)
      signal?.addEventListener('abort', forward, { once: true })
      try {
        const outcome = await Promise.race([
          transport.withSignal(call.signal, () =>
            connection.request(method, params, { deadlineMs: nativePageDeadlineMs, resultSchema: z.unknown() }),
          ),
          ...(stopped ? [stopped.promise] : []),
        ])
        signal?.throwIfAborted()
        switch (outcome.status) {
          case 'ok':
            return outcome.result
          case 'error':
            throw new Error(outcome.error.message)
          case 'timeout':
            // The relay may still hold input, so revoke it rather than let it finish late.
            call.abort(new Error('Browser operation timed out'))
            throw new Error('Browser operation timed out')
          case 'invalid':
            throw new Error('Browser returned an invalid response')
          case 'closed':
            throw new Error(documentChangedMessage)
        }
      } finally {
        stopped?.dispose()
        signal?.removeEventListener('abort', forward)
      }
    },
  }
}

/** A page's address and load state, as the host reads them. */
export type NativeDocumentState = { url: string; isLoading: boolean }

/** The origin of an address, or the address itself when it has none (`about:blank`, a malformed value). */
const originOf = (url: string) => {
  try {
    return new URL(url).origin
  } catch {
    return url
  }
}

/**
 * Reads a stream of page states and says when the document was replaced: a new load began, or the page moved
 * to another origin. The first state only sets the baseline.
 *
 * A same-origin address change alone is not taken as a replacement, because `history.pushState` and hash
 * changes alter the address without replacing the document, and rejecting a valid request for that would only
 * force a retry. The cost is a same-origin load that starts and finishes between two reads going unseen: the
 * engine exposes no document id to compare.
 *
 * Pass `initial` when the page's state is already known, so the very next change is judged against it.
 */
const createDocumentTracker = (initial?: NativeDocumentState) => {
  let last: NativeDocumentState | undefined = initial
  return ({ url, isLoading }: NativeDocumentState) => {
    const previous = last
    last = { url, isLoading }
    return previous !== undefined && ((isLoading && !previous.isLoading) || originOf(previous.url) !== originOf(url))
  }
}

export type NativePageSession = NativePageConnection & {
  /** Feed every page state read. A replaced document revokes the old connection's work and opens a new one. */
  observe: (state: NativeDocumentState) => void
}

/**
 * A page's requests across its documents: one connection per document, replaced when the page navigates or
 * reloads, so a request pending on the old document rejects instead of succeeding against the new one.
 */
export const createNativePageSession = ({
  initialState,
  ...options
}: Parameters<typeof createNativePageConnection>[0] & {
  /** The page's state when the session starts, so a replacement right after is not mistaken for the baseline. */
  initialState?: NativeDocumentState
}): NativePageSession => {
  let current = createNativePageConnection(options)
  let closed = false
  const replaced = createDocumentTracker(initialState)
  return {
    request: (method, params, signal) => current.request(method, params, signal),
    close: () => {
      closed = true
      current.close()
    },
    observe: (state) => {
      // A closed session has no host left to serve, and a new connection would have nobody to close it.
      if (!closed && replaced(state)) {
        current.close()
        current = createNativePageConnection(options)
      }
    },
  }
}
