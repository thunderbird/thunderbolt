/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

/* global window, document, Element */
;(() => {
  const driver = window.__thunderboltBrowserDriver
  const handlers = window.__artifactHandlers
  // WebKit may deny scripted focus in an opaque iframe. Keep the agent's input
  // target independent of host focus, which is restored to the chat after each action.
  let focusedElement = null
  // A null element clears focus, so the next unreferenced type action cannot follow the old field.
  const focus = (element) => {
    const previous = focusedElement
    focusedElement = element
    if (element) element.focus?.({ preventScroll: true })
    else {
      previous?.blur?.()
      document.activeElement?.blur?.()
    }
  }
  const activeElement = () => (focusedElement?.isConnected ? focusedElement : document.activeElement)
  document.addEventListener('focusin', (event) => {
    focusedElement = event.composedPath().find((entry) => entry instanceof Element) || null
  })
  handlers['page/snapshot'] = () => driver.snapshot()
  handlers['page/picker'] = ({ enabled, requestId }) => driver.setPicker(enabled, requestId)
  handlers['page/pick'] = ({ requestId }) => driver.takePick(requestId)
  handlers['page/action'] = (action) => driver.act(action, focus, activeElement)
})()
