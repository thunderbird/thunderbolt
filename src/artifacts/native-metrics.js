/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

/* global window, document */

// Evaluated by the host inside an artifact webview, which has no harness channel to its parent. It answers with a
// string, so no page-defined value (a getter returning NaN, say) ever reaches the engine's own result serializer.
// The host validates the shape; the page controls every byte of it.
// Starts with an identifier, not "(": Prettier prepends ";" to a line starting with "(", which is a syntax error
// once the plugin embeds this file as an expression.
JSON.stringify(
  (() => {
    let height = 0
    try {
      const measured = Number(document.body ? document.body.scrollHeight : 0)
      height = Number.isFinite(measured) ? measured : 0
    } catch {
      /* A page that breaks its own layout reads as empty. */
    }
    const error = window.__artifactError
    return {
      height,
      error: error ? { reason: String(error.reason), detail: String(error.detail).slice(0, 2000) } : null,
    }
  })(),
)
