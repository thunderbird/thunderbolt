/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { wrapArtifactHtml } from '@/artifacts/harness'

/**
 * Largest wrapped document the native renderers accept. Desktop carries the document in a `data:` URL, and the
 * smallest engine limit (WebView2) sits just above this once base64-encoded; the Rust command enforces its own cap.
 */
export const maxNativeArtifactBytes = 1_400_000

/** What an artifact's address reads as to the agent: a document, not a site. The iframe reports its own `about:srcdoc`. */
export const artifactAddress = 'about:srcdoc'

/**
 * The document a native webview renders: the very wrapper verification ran, so what is shown is what was checked.
 * Returns `null` when the document is too large to hand over, so the sandboxed iframe renders it instead.
 */
export const nativeArtifactDocument = (html: string, nonce: string): string | null => {
  const wrapped = wrapArtifactHtml(html, nonce)
  return new TextEncoder().encode(wrapped).byteLength <= maxNativeArtifactBytes ? wrapped : null
}
