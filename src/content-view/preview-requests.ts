/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

/** A page to open in the preview, and the chat whose turn asked for it. */
export type PreviewRequest = { url: string; chatThreadId?: string }

/** Opens the request's page and returns true, or returns false when it isn't for this listener. */
type PreviewListener = (request: PreviewRequest) => boolean

const listeners = new Set<PreviewListener>()

/**
 * Opens a page in the preview pane from outside React, such as an agent tool.
 * Only the chat on screen opens it, so a turn still running in another chat
 * can't replace what the user is looking at. Returns whether it was opened.
 */
export const requestPreview = (request: PreviewRequest): boolean =>
  [...listeners].map((listener) => listener(request)).includes(true)

/** Lets a chat handle {@link requestPreview}. Returns the unsubscribe function. */
export const subscribeToPreviewRequests = (listener: PreviewListener): (() => void) => {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}
