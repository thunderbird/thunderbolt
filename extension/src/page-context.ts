/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

/** The tab the side panel sits beside, as far as the extension is allowed to see it. */
export type ActiveTab = { id: number; title: string; url: string; favIconUrl?: string }

/** What was read from the page when a question was sent. */
export type PageContext = {
  title: string
  url: string
  kind: 'page' | 'selection'
  text: string
  truncated: boolean
}

/** Long enough for most articles, short enough to leave the model room to answer. */
export const maxPageChars = 30_000

/**
 * Returns the active tab in the panel's window, or null when the extension may not read it.
 * Without the `tabs` permission Chrome only fills in `url` and `title` for a tab that
 * `activeTab` has been granted on (by clicking the toolbar button), so their presence is
 * the signal that the page is readable. The grant ends when the tab navigates.
 */
export const getActiveTab = async (): Promise<ActiveTab | null> => {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true })
  if (!tab?.id || !tab.url || !tab.title || !/^https?:/.test(tab.url)) {
    return null
  }
  return { id: tab.id, title: tab.title, url: tab.url, favIconUrl: tab.favIconUrl }
}

/** Runs in the page: the selection if there is one, otherwise the page's visible text. */
const extractFromPage = () => {
  const selection = window.getSelection()?.toString().trim() ?? ''
  return {
    title: document.title,
    url: location.href,
    selection,
    text: selection ? '' : (document.body?.innerText ?? ''),
  }
}

export type RawPage = ReturnType<typeof extractFromPage>

/** Builds the context sent with a question from what the page script returned. */
export const toPageContext = (raw: RawPage): PageContext => {
  const kind = raw.selection ? 'selection' : 'page'
  const text = (kind === 'selection' ? raw.selection : raw.text).replace(/\n{3,}/g, '\n\n').trim()
  return {
    title: raw.title,
    url: raw.url,
    kind,
    text: text.slice(0, maxPageChars),
    truncated: text.length > maxPageChars,
  }
}

/** Reads the tab at send time, so the text and selection are current. Null if Chrome refuses. */
export const readPage = async (tabId: number): Promise<PageContext | null> => {
  try {
    const [result] = await chrome.scripting.executeScript({ target: { tabId }, func: extractFromPage })
    return result?.result ? toPageContext(result.result) : null
  } catch {
    // The grant lapsed (navigation) or the page can't be scripted (the Web Store, PDFs).
    return null
  }
}

const escapeAttribute = (value: string) => value.replace(/&/g, '&amp;').replace(/"/g, '&quot;')

/** Prefixes a question with the page it is about, in the shape the system prompt describes. */
export const withPageContext = (question: string, page: PageContext | undefined): string => {
  if (!page) {
    return question
  }
  const note = page.truncated ? ' truncated="true"' : ''
  return [
    `<page kind="${page.kind}" title="${escapeAttribute(page.title)}" url="${escapeAttribute(page.url)}"${note}>`,
    page.text,
    '</page>',
    '',
    question,
  ].join('\n')
}
