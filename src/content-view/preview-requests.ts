/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

type PreviewListener = (url: string) => void

const listeners = new Set<PreviewListener>()

/**
 * Opens `url` in the preview pane from outside React, such as an agent tool.
 * Returns false when no preview pane is mounted to open it.
 */
export const requestPreview = (url: string): boolean => {
  listeners.forEach((listener) => listener(url))
  return listeners.size > 0
}

/** Lets the content view provider handle {@link requestPreview}. Returns the unsubscribe function. */
export const subscribeToPreviewRequests = (listener: PreviewListener): (() => void) => {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}
