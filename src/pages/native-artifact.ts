/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { clampArtifactHeight } from '@/artifacts/constants'
import { wrapArtifactHtml } from '@/artifacts/harness'
import { formatArtifactError, type NativeArtifactMetrics } from '@/artifacts/harness-protocol'
import { usePageStore, type PageSession } from './page-store'

/** Largest wrapped document the native renderers accept: the page schema's 2 MiB plus the harness and drivers. */
export const maxNativeArtifactBytes = 3_145_728

/**
 * The session id baked into a native document. Its harness posts an ESP handshake to a port no host connection
 * ever reads (the host reads `native-metrics.js` instead), so the value only has to be well-formed.
 */
export const nativeArtifactSessionId = 'native-artifact'

/** What an artifact's address reads as everywhere: the iframe's own, so every renderer reports the same one. */
export const artifactAddress = 'about:srcdoc'

const pollIntervalMs = 500
const maxBackoffMs = 5_000

/**
 * The document a native webview renders: the very wrapper verification ran, so what is shown is what was checked.
 * Returns `null` when the document is too large to hand over, so the sandboxed iframe renders it instead.
 */
export const nativeArtifactDocument = (html: string, nonce: string): string | null => {
  const wrapped = wrapArtifactHtml(html, nonce, nativeArtifactSessionId)
  return new TextEncoder().encode(wrapped).byteLength <= maxNativeArtifactBytes ? wrapped : null
}

/** Whether a native artifact's document is worth reading: on screen, or not yet measured (it loads hidden to be sized). */
export const shouldReadArtifact = (sessionId: string, visible: boolean): boolean =>
  visible || !usePageStore.getState().sessions.find((session) => session.id === sessionId)?.painted

/** How many reads of a view that has not settled are waited out (about three seconds) before its card opens anyway. */
const maxUnsettledReads = 6
const unsettledReads = new Map<string, number>()

/**
 * Give a native artifact the height and runtime error its iframe harness would have reported.
 *
 * The first reads of a view can be far off while the page settles into the size the view was given (a reading of
 * 1043 for a page whose content is 449, steady for a second or more). Until a read agrees with the height the view
 * currently has, the card stays collapsed and the view follows the reads, so the reveal happens once, at a height
 * the page confirmed from inside the view. A page that keeps growing never agrees, so the wait is bounded: after
 * {@link maxUnsettledReads} reads the card opens at the latest height and keeps following the page from there.
 */
export const applyArtifactMetrics = (sessionId: string, metrics: NativeArtifactMetrics, inline: boolean) => {
  const store = usePageStore.getState()
  const current = store.sessions.find((session) => session.id === sessionId)
  if (!current) {
    unsettledReads.delete(sessionId)
    return
  }
  // Zero means the document has not laid out yet; keep the placeholder rather than collapsing the card.
  const height = metrics.height > 0 ? clampArtifactHeight(metrics.height) : current.height
  const patch: Partial<Pick<PageSession, 'height' | 'painted'>> = {}
  if (!current.painted) {
    const reads = (unsettledReads.get(sessionId) ?? 0) + 1
    if (Math.abs(height - current.height) <= 1 || reads >= maxUnsettledReads) {
      unsettledReads.delete(sessionId)
      patch.painted = true
    } else {
      unsettledReads.set(sessionId, reads)
    }
  }
  if (inline && Math.abs(height - current.height) > 1) {
    patch.height = height
  }
  if (Object.keys(patch).length > 0) {
    store.update(sessionId, patch)
  }
  const error = metrics.error ? formatArtifactError(metrics.error) : null
  if (error && error !== current.error) {
    store.update(sessionId, { error })
  }
}

/**
 * Poll a native artifact's metrics while it is on screen, backing off while the page fails to answer so a hung
 * document costs one slow probe at a time. Returns the function that stops it.
 */
export const watchArtifactMetrics = (
  read: () => Promise<NativeArtifactMetrics>,
  apply: (metrics: NativeArtifactMetrics) => void,
  isVisible: () => boolean,
): (() => void) => {
  let stopped = false
  let timer: ReturnType<typeof setTimeout> | undefined
  let delay = pollIntervalMs
  let failing = false
  const tick = async () => {
    if (isVisible()) {
      try {
        apply(await read())
        delay = pollIntervalMs
        failing = false
      } catch (error) {
        if (!failing) {
          console.error('Could not read the artifact document', error)
        }
        failing = true
        delay = Math.min(maxBackoffMs, delay * 2)
      }
    }
    if (!stopped) {
      timer = setTimeout(tick, delay)
    }
  }
  void tick()
  return () => {
    stopped = true
    clearTimeout(timer)
  }
}
