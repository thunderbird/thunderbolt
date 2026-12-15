/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { type RefObject, useCallback, useSyncExternalStore } from 'react'

/** The overlays of the `ui/` modal primitives (dialog, alert dialog, sheet, drawer) while open. */
const openOverlaySelector = '[data-slot$="-overlay"][data-state="open"], [data-slot="drawer-overlay"][data-open]'

const subscribe = (onChange: () => void) => {
  const observer = new MutationObserver(onChange)
  observer.observe(document.body, {
    childList: true,
    subtree: true,
    attributes: true,
    attributeFilter: ['data-state', 'data-open'],
  })
  return () => observer.disconnect()
}

/**
 * Whether a modal is open over `containerRef`. A native view in the container
 * (the preview's webview or Gecko session) draws above all DOM content, so it
 * must hide while one is open. When the container is itself inside a dialog
 * (the mobile layout), that dialog's own overlay doesn't count.
 */
export const useCoveredByModal = (containerRef: RefObject<HTMLElement | null>): boolean => {
  const getSnapshot = useCallback(() => {
    const ownOverlays = containerRef.current?.closest('[role="dialog"]') ? 1 : 0
    return document.querySelectorAll(openOverlaySelector).length > ownOverlays
  }, [containerRef])
  return useSyncExternalStore(subscribe, getSnapshot, () => false)
}
