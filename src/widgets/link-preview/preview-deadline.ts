/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

const previewFetchTimeoutMs = 10_000

/**
 * Abort after `timeoutMs`, or when `parent` aborts.
 * The timeout keeps its listener until it fires. On Bun 1.3, removing the last listener from
 * `AbortSignal.timeout` stops that timer permanently, so callers listen to the returned signal instead.
 *
 * @param parent - Cancellation from the caller, such as a query unmounting. Optional.
 * @param timeoutMs - How long the whole fetch, including redirects and the body, may take.
 */
export const previewDeadline = (parent?: AbortSignal, timeoutMs = previewFetchTimeoutMs): AbortSignal => {
  const controller = new AbortController()
  const abortFrom = (signal: AbortSignal) => {
    if (!controller.signal.aborted) {
      controller.abort(signal.reason)
    }
  }
  if (parent?.aborted) {
    abortFrom(parent)
    return controller.signal
  }
  const timeout = AbortSignal.timeout(timeoutMs)
  if (timeout.aborted) {
    abortFrom(timeout)
    return controller.signal
  }
  timeout.addEventListener('abort', () => abortFrom(timeout), { once: true })
  parent?.addEventListener('abort', () => abortFrom(parent), { once: true })
  return controller.signal
}
