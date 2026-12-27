/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

type ReadResult = Awaited<ReturnType<ReadableStreamDefaultReader<Uint8Array>['read']>>

/**
 * Read the next body chunk, rejecting when `signal` aborts.
 * Cancelling the reader unblocks a publisher that stops sending bytes.
 *
 * @param reader - The body reader for this response.
 * @param signal - The deadline covering this read.
 */
export const readBodyChunk = (
  reader: ReadableStreamDefaultReader<Uint8Array>,
  signal: AbortSignal,
): Promise<ReadResult> => {
  if (signal.aborted) {
    return Promise.reject(signal.reason)
  }
  return new Promise((resolve, reject) => {
    let settled = false
    const finish = (settle: () => void) => {
      if (settled) {
        return
      }
      settled = true
      signal.removeEventListener('abort', onAbort)
      settle()
    }
    const onAbort = () => {
      void reader.cancel(signal.reason).catch(() => {})
      finish(() => reject(signal.reason))
    }
    signal.addEventListener('abort', onAbort, { once: true })
    reader.read().then(
      (result) => finish(() => resolve(result)),
      (error: unknown) => finish(() => reject(error)),
    )
  })
}
