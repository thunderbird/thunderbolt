/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { createContext, useContext } from 'react'

/**
 * Whether any turn in this chat is live. A native artifact view is positioned by asynchronous calls, so it lags the
 * thread while the thread scrolls to follow a reply; every artifact in the chat, not only the one in the live turn,
 * must stay out of the way until the reply settles.
 */
export const ChatGeneratingContext = createContext(false)

/** Whether a turn in the enclosing chat is currently generating. */
export const useChatGenerating = () => useContext(ChatGeneratingContext)
