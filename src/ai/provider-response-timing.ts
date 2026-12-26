/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import type { TurnTelemetry } from './turn-telemetry'

type ProviderFetch = (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>

/** Record only the first nonempty body chunk of a successful provider response.
 * Preserve the original bytes, cancellation, headers, URL and fetch extensions.
 * Capture the telemetry before awaiting: reused harnesses may change turns later. */
export const withProviderResponseTiming = <F extends ProviderFetch>(
  fetch: F,
  getTelemetry: () => TurnTelemetry | undefined,
): F =>
  Object.assign(async (input: RequestInfo | URL, init?: RequestInit) => {
    const mark = getTelemetry()?.beginProviderRequest()
    const response = await fetch(input, init)
    if (!mark || !response.ok || !response.body) {
      return response
    }
    let seen = false
    const body = response.body.pipeThrough(
      new TransformStream<Uint8Array, Uint8Array>({
        transform(chunk, controller) {
          if (!seen && chunk.byteLength > 0) {
            seen = true
            mark()
          }
          controller.enqueue(chunk)
        },
      }),
    )
    const result = new Response(body, response)
    Object.defineProperties(result, {
      url: { value: response.url },
      redirected: { value: response.redirected },
      type: { value: response.type },
    })
    return result
  }, fetch) as F
