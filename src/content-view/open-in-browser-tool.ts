/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { isSafeUrl } from '@/lib/url-utils'
import type { ToolConfig } from '@/types'
import { z } from 'zod'
import { requestPreview } from './preview-requests'

export const openInBrowserToolName = 'open_in_browser'

const openInBrowserParameters = z.object({
  url: z.string().describe('The http or https URL of the page to open.'),
})

type OpenInBrowserInput = z.infer<typeof openInBrowserParameters>

/** What `open_in_browser` returns to the model; errors are phrased for it to read. */
export type OpenInBrowserOutput = { ok: true } | { ok: false; error: string }

/**
 * Agent tool that opens a page in a tab of the in-app browser beside the chat,
 * for the user to see and use. The model gets no page content back. Only
 * `chatThreadId`, the chat whose turn calls it, opens the page, and only while
 * it is on screen.
 */
export const createOpenInBrowserTool = (chatThreadId?: string): ToolConfig => ({
  name: openInBrowserToolName,
  description: [
    "Open a web page in the app's built-in browser, in a panel beside the chat, so the user can see and use it.",
    'Use it when the user asks to open, show, visit or browse to a page or site, or when the page itself is more useful to them than a summary.',
    'It only shows the page to the user: you get no content back. To read a page yourself, use fetch_content instead.',
    'Each call opens the page in a new tab, or switches to the tab already showing it, so call it once per page to open several side by side.',
  ].join(' '),
  verb: 'Opening {url}',
  parameters: openInBrowserParameters,
  execute: async ({ url }: OpenInBrowserInput): Promise<OpenInBrowserOutput> => {
    if (!isSafeUrl(url)) {
      return { ok: false, error: 'Only http and https URLs can be opened.' }
    }
    if (!requestPreview({ url, chatThreadId })) {
      return { ok: false, error: 'The browser panel is only available while the user is viewing this chat.' }
    }
    return { ok: true }
  },
})
