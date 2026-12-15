/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { useEffect } from 'react'
import { useContentView } from './context'
import { subscribeToPreviewRequests } from './preview-requests'

/** Opens the preview requests (`open_in_browser`) that come from `chatThreadId`, the chat on screen. */
export const usePreviewRequests = (chatThreadId: string | undefined) => {
  const { showPreview } = useContentView()
  useEffect(() => {
    if (!chatThreadId) {
      return
    }
    return subscribeToPreviewRequests((request) => {
      if (request.chatThreadId !== chatThreadId) {
        return false
      }
      showPreview(request.url)
      return true
    })
  }, [chatThreadId, showPreview])
}
