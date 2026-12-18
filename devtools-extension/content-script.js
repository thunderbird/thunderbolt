/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

// Runs in an isolated world, so it cannot see the app's objects: the app publishes each ESP message as a
// CustomEvent whose detail is a JSON string, and this forwards it to the devtools panel.
const api = globalThis.browser ?? globalThis.chrome

window.addEventListener('thunderbolt:esp-traffic', (event) => {
  if (typeof event.detail !== 'string') {
    return
  }
  // Nothing is listening while the panel is closed, which rejects; that is expected.
  Promise.resolve(api.runtime.sendMessage({ type: 'esp-traffic', record: JSON.parse(event.detail) })).catch(() => {})
})
