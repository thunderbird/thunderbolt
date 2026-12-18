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
      const cancel = () => transport.cancelInFlight(signal?.reason)
      signal?.addEventListener('abort', cancel, { once: true })
      try {
        // Stop must not wait on native code: the relay revokes its input in the background while the
        // caller hears about the stop at once.
        const stopped = signal ? rejectOnAbort(signal) : null
        const outcome = await Promise.race([
          connection.request(method, params, { deadlineMs: nativePageDeadlineMs, resultSchema: z.unknown() }),
          ...(stopped ? [stopped.promise] : []),
        ])
        stopped?.dispose()
        signal?.throwIfAborted()
        switch (outcome.status) {
          case 'ok':
            return outcome.result
          case 'error':
            throw new Error(outcome.error.message)
          case 'timeout':
            // The relay may still be holding input, so revoke it rather than leave it to finish late.
            transport.cancelInFlight(new Error('Browser operation timed out'))
            throw new Error('Browser operation timed out')
          case 'invalid':
            throw new Error('Browser returned an invalid response')
          case 'closed':
            throw new Error(documentChangedMessage)
        }
      } finally {
        signal?.removeEventListener('abort', cancel)
      }
    },
  }
}
