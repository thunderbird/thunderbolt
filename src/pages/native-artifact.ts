/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { clampArtifactHeight } from '@/artifacts/constants'
import { wrapArtifactHtml } from '@/artifacts/harness'
import { formatArtifactError, type NativeArtifactMetrics } from '@/artifacts/harness-protocol'
import { usePageStore, type PageSession } from './page-store'

/** Largest wrapped document the native renderers accept: the page schema's 2 MiB plus the harness and drivers. */
export const maxNativeArtifactBytes = 3_145_728

/** What an artifact's address reads as everywhere: the iframe's own, so every renderer reports the same one. */
export const artifactAddress = 'about:srcdoc'

const pollIntervalMs = 500
const maxBackoffMs = 5_000

/**
 * The document a native webview renders: the very wrapper verification ran, so what is shown is what was checked.
 * Returns `null` when the document is too large to hand over, so the sandboxed iframe renders it instead.
 */
export const nativeArtifactDocument = (html: string, nonce: string): string | null => {
  const wrapped = wrapArtifactHtml(html, nonce)
  return new TextEncoder().encode(wrapped).byteLength <= maxNativeArtifactBytes ? wrapped : null
}

/** Give a native artifact the height and runtime error its iframe harness would have reported. */
export const applyArtifactMetrics = (sessionId: string, metrics: NativeArtifactMetrics, inline: boolean) => {
  const store = usePageStore.getState()
  const current = store.sessions.find((session) => session.id === sessionId)
  if (!current) {
    return
  }
  // Zero means the document has not laid out yet; keep the placeholder rather than collapsing the card.
  const height = metrics.height > 0 ? clampArtifactHeight(metrics.height) : current.height
  // An answer means the document was written into the view, so a preview of the same page can step aside. Both
  // land in one update: the card must never pass through the placeholder height on its way to the measured one.
  const patch: Partial<Pick<PageSession, 'height' | 'painted'>> = {}
  if (!current.painted) {
    patch.painted = true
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
