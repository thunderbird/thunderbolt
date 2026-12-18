/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { create } from 'zustand'
import type { PageChrome, PageDefinition, PagePresentation } from '@shared/page-protocol'
import type { SidebarBrowserState } from '@/content-view/use-sidebar-webview'
import { isChatThreadPath } from './page-path'

export type PageSession = {
  id: string
  page: PageDefinition
  chrome: PageChrome
  presentation: PagePresentation
  browser: SidebarBrowserState
  height: number
  error: string | null
  nativeLabel?: string
  /** Whether the live renderer has loaded its document, so a placeholder showing the same page can step aside. */
  painted: boolean
  /** Keep the live view hidden even where it would be drawn: it loads and measures, but the page shows a stand-in. */
  concealed: boolean
  chatThreadId: string | null
  /** Set when an agent opened this page, as opposed to the user. */
  openedBy?: 'agent'
  /** The address of a website page that turned out to be a file download: loading it again would download it again. */
  downloadedUrl?: string
}
type PageStore = {
  sessions: PageSession[]
  activeId: string | null
  ensure: (
    page: PageDefinition,
    options?: {
      chrome?: PageChrome
      presentation?: PagePresentation
      chatThreadId?: string | null
      openedBy?: 'agent'
    },
  ) => string
  present: (id: string, mode: PagePresentation) => void
  close: (id: string) => void
  update: (
    id: string,
    patch: Partial<
      Pick<
        PageSession,
        'browser' | 'height' | 'error' | 'chrome' | 'nativeLabel' | 'painted' | 'concealed' | 'downloadedUrl'
      >
    >,
  ) => void
}

/** An artifact produced in a chat has a home in that thread's transcript to return to. */
export const isChatArtifact = (session: PageSession) =>
  session.page.source.kind === 'html' && session.page.source.artifact != null

/** Whether an agent made this page: one it opened, or an artifact it produced in a chat. */
export const isOpenedByAgent = (session: PageSession) => session.openedBy === 'agent' || isChatArtifact(session)

/**
 * Where a page goes when a pick sends the user back to `destination`: a chat artifact returns into its message only
 * when the destination is its own thread, where the message will mount a slot for it. Anywhere else nothing would
 * ever hold it inline, so it stays in the side panel like any other page.
 */
export const presentationAfterPick = (session: PageSession, destination: string): 'inline' | 'sidebar' => {
  const source = session.page.source
  const threadId = source.kind === 'html' ? source.artifact?.chatThreadId : null
  return threadId && isChatThreadPath(destination, threadId) ? 'inline' : 'sidebar'
}

/** Live documents outlive routes and display slots; only closing a page destroys its session. */
export const usePageStore = create<PageStore>((set, get) => ({
  sessions: [],
  activeId: null,
  ensure: (page, options = {}) => {
    const existing = get().sessions.find((session) => session.page.id === page.id)
    if (existing) {
      return existing.id
    }
    const id = crypto.randomUUID()
    const session: PageSession = {
      id,
      page,
      chrome: options.chrome ?? 'browser',
      presentation: options.presentation ?? 'sidebar',
      browser: {
        url: page.source.kind === 'url' ? page.source.url : '',
        title: page.title,
        isLoading: false,
        canGoBack: false,
        canGoForward: false,
      },
      height: 400,
      error: null,
      painted: false,
      concealed: false,
      chatThreadId: options.chatThreadId ?? null,
      openedBy: options.openedBy,
    }
    set((state) => ({
      sessions: [...state.sessions, session],
      activeId: session.presentation === 'inline' ? state.activeId : id,
    }))
    return id
  },
  present: (id, presentation) =>
    set((state) => ({
      sessions: state.sessions.map((session) => (session.id === id ? { ...session, presentation } : session)),
      activeId:
        presentation === 'inline'
          ? state.activeId === id
            ? (state.sessions.find((s) => s.id !== id && s.presentation !== 'inline')?.id ?? null)
            : state.activeId
          : id,
    })),
  close: (id) =>
    set((state) => ({
      sessions: state.sessions.filter((session) => session.id !== id),
      activeId:
        state.activeId === id
          ? (state.sessions.find((session) => session.id !== id && session.presentation !== 'inline')?.id ?? null)
          : state.activeId,
    })),
  update: (id, patch) =>
    set((state) => ({
      sessions: state.sessions.map((session) => (session.id === id ? { ...session, ...patch } : session)),
    })),
}))

/** Send chat artifacts open in the side panel back to their thread, moving the live document rather than closing it. */
export const returnChatArtifactsInline = () => {
  const { sessions, present } = usePageStore.getState()
  for (const session of sessions) {
    if (session.presentation === 'sidebar' && isChatArtifact(session)) {
      present(session.id, 'inline')
    }
  }
}

/** New user-created tabs are independent; the panel toggle may reuse an existing blank page. */
export const openUrlPage = (url = 'about:blank', reuseBlank = false) => {
  const state = usePageStore.getState()
  const existing =
    reuseBlank && url === 'about:blank'
      ? state.sessions.find((session) => session.page.source.kind === 'url' && session.browser.url === 'about:blank')
      : undefined
  const id = existing?.id ?? state.ensure({ id: crypto.randomUUID(), title: '', source: { kind: 'url', url } })
  state.present(id, 'sidebar')
  return id
}
