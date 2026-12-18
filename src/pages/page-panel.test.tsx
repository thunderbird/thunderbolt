/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { afterAll, afterEach, beforeAll, beforeEach, expect, it, mock, spyOn } from 'bun:test'
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import type { PropsWithChildren } from 'react'
import { MemoryRouter, useLocation } from 'react-router'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { DatabaseProvider } from '@/contexts/database-context'
import { PowerSyncMockProvider } from '@/test-utils/powersync-mock'
import { setupTestDatabase, teardownTestDatabase } from '@/dal/test-utils'
import { getDb } from '@/db/database'
import { getClock } from '@/testing-library'
import * as platform from '@/lib/platform'
import { pageDefinitionForPin } from './page-display'
import { pageReturnPath } from './page-path'
import { usePageStore } from './page-store'
import { pageController } from './page-controller'
import { useChatStore } from '@/chats/chat-store'
import { usePendingPromptStore } from '@/chats/pending-prompt-store'
import { getSavedPagesQuery, savedPagesFromRows } from './saved-pages'
import { restoreSavedPage } from './restore-saved-page'
import { createSavedPage } from './saved-page'
import { PagePanel } from './page-panel'

beforeAll(setupTestDatabase)
afterAll(teardownTestDatabase)
beforeEach(() => usePageStore.setState({ sessions: [], activeId: null }))
const clients: QueryClient[] = []
afterEach(() => {
  cleanup()
  clients.splice(0).forEach((client) => client.clear())
})
const Location = () => <output data-testid="location">{useLocation().pathname}</output>
const mount = (onClose = mock(() => {}), onPicked?: () => void) => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  clients.push(client)
  const wrapper = ({ children }: PropsWithChildren) => (
    <DatabaseProvider db={getDb()}>
      <PowerSyncMockProvider>
        <QueryClientProvider client={client}>
          <MemoryRouter initialEntries={['/chats/existing']}>
            {children}
            <Location />
          </MemoryRouter>
        </QueryClientProvider>
      </PowerSyncMockProvider>
    </DatabaseProvider>
  )
  return { ...render(<PagePanel onClose={onClose} onPicked={onPicked} />, { wrapper }), onClose }
}

it('expands the exact HTML session without mounting another renderer or creating a tab', () => {
  const id = usePageStore
    .getState()
    .ensure({ id: 'stateful', title: 'Counter', source: { kind: 'html', html: '<button>Increment</button>' } })
  const { container } = mount()
  expect(container.querySelector('iframe')).toBeNull()
  expect(container.querySelector('[data-page-slot]')).toHaveAttribute('data-page-slot', id)
  const controls = screen.getByRole('button', { name: 'Select element on page' }).parentElement!
  expect(controls.children[2]).toHaveAttribute('aria-label', 'Expand page')
  fireEvent.click(screen.getByRole('button', { name: 'Expand page' }))
  expect(screen.getByTestId('location')).toHaveTextContent('/pages/stateful')
  expect(usePageStore.getState().sessions).toHaveLength(1)
  expect(usePageStore.getState().sessions[0].id).toBe(id)
  expect(usePageStore.getState().sessions[0].presentation).toBe('expanded')
})

it('sends side-panel chat artifacts back to the thread on close, but expanding moves only the open one', () => {
  const artifact = (id: string) => ({
    id,
    title: id,
    source: { kind: 'html' as const, html: '<p>hi</p>', artifact: { toolCallId: id, chatThreadId: 'chat' } },
  })
  const store = usePageStore.getState()
  const openId = store.ensure(artifact('open'), { presentation: 'sidebar' })
  const otherId = store.ensure(artifact('other'), { presentation: 'sidebar' })
  usePageStore.getState().present(openId, 'sidebar')

  mount()
  fireEvent.click(screen.getByRole('button', { name: 'Expand page' }))
  const afterExpand = new Map(usePageStore.getState().sessions.map((session) => [session.id, session.presentation]))
  expect(afterExpand.get(openId)).toBe('expanded')
  expect(afterExpand.get(otherId)).toBe('sidebar')

  cleanup()
  usePageStore.getState().present(openId, 'sidebar')
  const { onClose } = mount()
  fireEvent.click(screen.getByRole('button', { name: 'Close browser' }))
  expect(onClose).toHaveBeenCalledTimes(1)
  for (const id of [openId, otherId]) {
    expect(usePageStore.getState().sessions.find((session) => session.id === id)?.presentation).toBe('inline')
  }
})

it('pins HTML through the context menu as an app and preserves its snapshot', async () => {
  const id = usePageStore
    .getState()
    .ensure({ id: 'pin-me', title: 'Pinned counter', source: { kind: 'html', html: '<input value="initial">' } })
  mount()
  fireEvent.contextMenu(screen.getByRole('tab', { name: 'Pinned counter' }))
  fireEvent.click(screen.getByRole('menuitem', { name: 'Pin as app' }))
  await act(async () => {
    await getClock().tickAsync(100)
  })
  const saved = savedPagesFromRows(await getSavedPagesQuery(getDb(), 'pin-me'))[0]
  expect(saved.chrome).toBe('app')
  expect(saved.source).toEqual({ kind: 'html', html: '<input value="initial">' })
  act(() => usePageStore.getState().update(id, { chrome: 'app' }))
  expect(screen.queryByRole('tablist')).toBeNull()
  expect(screen.queryByRole('textbox', { name: 'Address' })).toBeNull()
  expect(screen.getByRole('button', { name: 'Select element on page' })).toBeInTheDocument()
  expect(screen.getByRole('button', { name: 'Show browser controls' })).toBeInTheDocument()
})

it('shows an external browser fallback on web and never renders a remote iframe', () => {
  usePageStore
    .getState()
    .ensure({ id: 'website', title: 'Website', source: { kind: 'url', url: 'https://example.com/' } })
  const { container } = mount()
  expect(screen.getByRole('link', { name: 'Open in your browser' })).toHaveAttribute('href', 'https://example.com/')
  expect(screen.getByRole('button', { name: 'Select element on page' })).toBeDisabled()
  expect(screen.queryByRole('textbox', { name: 'Address' })).toBeNull()
  expect(screen.getByRole('button', { name: 'New tab' })).toBeEnabled()
  expect(screen.queryByRole('button', { name: 'Go back' })).toBeNull()
  expect(screen.queryByRole('button', { name: 'Go forward' })).toBeNull()
  expect(screen.queryByRole('button', { name: 'Reload page' })).toBeNull()
  expect(screen.getByRole('button', { name: 'Browse in the desktop app' })).toHaveTextContent('https://example.com/')
  fireEvent.click(screen.getByRole('button', { name: 'Browse in the desktop app' }))
  const prompt = within(screen.getByRole('dialog', { name: 'Browse in the desktop app' }))
  expect(prompt.getByRole('link', { name: 'Download desktop app' })).toHaveAttribute(
    'href',
    'https://github.com/thunderbird/thunderbolt/releases/latest',
  )
  expect(prompt.getByRole('link', { name: 'Open in your browser' })).toHaveAttribute('href', 'https://example.com/')
  expect(container.querySelector('iframe')).toBeNull()
})

it('explains a download that could not be saved instead of leaving the raw engine error', () => {
  const id = usePageStore
    .getState()
    .ensure({ id: 'file', title: 'File', source: { kind: 'html', html: '<p>file</p>' } })
  const { browser } = usePageStore.getState().sessions[0]
  act(() => usePageStore.getState().update(id, { browser: { ...browser, downloadBlocked: true } }))
  mount()
  expect(screen.getByText("This download couldn't be saved.")).toBeInTheDocument()
})

it('says where a download from the panel was saved', () => {
  const id = usePageStore
    .getState()
    .ensure({ id: 'site', title: 'Site', source: { kind: 'url', url: 'https://example.com' } })
  const { browser } = usePageStore.getState().sessions[0]
  act(() =>
    usePageStore.getState().update(id, {
      browser: {
        ...browser,
        navigation: 3,
        downloads: [
          {
            id: 1,
            url: 'https://example.com/report.pdf',
            name: 'report.pdf',
            saved: true,
            fromLoad: false,
            navigation: 3,
          },
        ],
      },
    }),
  )
  mount()
  expect(screen.getByText('Saved report.pdf to Downloads.')).toBeInTheDocument()
  // Once the tab navigates, the note belongs to a page it has left.
  act(() =>
    usePageStore.getState().update(id, { browser: { ...usePageStore.getState().sessions[0].browser, navigation: 4 } }),
  )
  expect(screen.queryByText('Saved report.pdf to Downloads.')).toBeNull()
})

it('says a download from an iPhone went to the Files app', () => {
  const ios = spyOn(platform, 'isTauri').mockReturnValue(true)
  const iosPlatform = spyOn(platform, 'getPlatform').mockReturnValue('ios')
  try {
    const id = usePageStore
      .getState()
      .ensure({ id: 'phone', title: 'Site', source: { kind: 'url', url: 'https://example.com' } })
    const { browser } = usePageStore.getState().sessions[0]
    act(() =>
      usePageStore.getState().update(id, {
        browser: {
          ...browser,
          navigation: 1,
          downloads: [
            { id: 1, url: 'https://example.com/a.pdf', name: 'a.pdf', saved: true, fromLoad: false, navigation: 1 },
          ],
        },
      }),
    )
    mount()
    expect(screen.getByText('Saved a.pdf to the Files app.')).toBeInTheDocument()
  } finally {
    ios.mockRestore()
    iosPlatform.mockRestore()
  }
})

it('opens desktop download tabs from the plus button and empty tab-strip double-click', () => {
  usePageStore.getState().ensure({ id: 'blank', title: '', source: { kind: 'url', url: 'about:blank' } })
  const { container } = mount()
  expect(screen.queryByRole('textbox', { name: 'Address' })).toBeNull()
  expect(screen.getByRole('button', { name: 'New tab' })).toBeEnabled()
  expect(container.querySelector('[data-browser-new-tab]')).toHaveTextContent('Browse with your agent')
  expect(container.querySelector('[data-browser-new-tab]')).not.toHaveTextContent('Enter a URL above')
  fireEvent.click(screen.getByRole('button', { name: 'New tab' }))
  fireEvent.click(screen.getByRole('button', { name: 'New tab' }))
  fireEvent.doubleClick(container.querySelector('[data-browser-tab-empty]')!)
  expect(usePageStore.getState().sessions).toHaveLength(4)
})

it.each([true, false])('retains URL entry and tab creation in native apps (desktop: %s)', (desktop) => {
  const native = spyOn(platform, 'isTauri').mockReturnValue(true)
  const nativeDesktop = spyOn(platform, 'isTauriDesktop').mockReturnValue(desktop)
  try {
    usePageStore.getState().ensure({ id: 'native', title: '', source: { kind: 'url', url: 'about:blank' } })
    const { container } = mount()
    expect(screen.getByRole('textbox', { name: 'Address' })).toHaveValue('')
    expect(screen.getByRole('button', { name: 'New tab' })).toBeEnabled()
    expect(screen.getByRole('button', { name: 'Go back' })).toBeDisabled()
    expect(container.querySelector('[data-browser-new-tab]')).toHaveTextContent('Enter a URL above')
    expect(container.querySelector('[data-desktop-browser-address-bar]')).toBeNull()
  } finally {
    cleanup()
    native.mockRestore()
    nativeDesktop.mockRestore()
  }
})

it('closes the right-clicked tab and closes all browser tabs without removing inline pages', () => {
  const store = usePageStore.getState()
  const inline = store.ensure(
    { id: 'inline', title: 'Inline', source: { kind: 'html', html: '<p>Keep this</p>' } },
    { presentation: 'inline' },
  )
  const first = store.ensure({ id: 'first', title: 'First', source: { kind: 'url', url: 'https://example.com/one' } })
  const second = store.ensure({
    id: 'second',
    title: 'Second',
    source: { kind: 'url', url: 'https://example.com/two' },
  })
  const third = store.ensure({ id: 'third', title: 'Third', source: { kind: 'url', url: 'https://example.com/three' } })
  const { onClose } = mount()
  fireEvent.contextMenu(screen.getByRole('tab', { name: 'First' }))
  fireEvent.click(screen.getByRole('menuitem', { name: 'Close tab' }))
  expect(usePageStore.getState().sessions.some((session) => session.id === first)).toBe(false)
  expect(usePageStore.getState().activeId).toBe(third)
  expect(onClose).not.toHaveBeenCalled()
  fireEvent.contextMenu(screen.getByRole('tab', { name: 'Second' }))
  fireEvent.click(screen.getByRole('menuitem', { name: 'Close all tabs' }))
  expect(usePageStore.getState().sessions.map((session) => session.id)).toEqual([inline])
  expect(usePageStore.getState().activeId).toBeNull()
  expect(onClose).toHaveBeenCalledTimes(1)
  expect(usePageStore.getState().sessions.some((session) => session.id === second)).toBe(false)
})

it('saves a redirected website address but never turns a local app into a synced localhost bookmark', () => {
  const first = usePageStore
    .getState()
    .ensure({ id: 'redirect', title: '', source: { kind: 'url', url: 'https://example.com' } })
  const second = usePageStore
    .getState()
    .ensure({ id: 'local', title: 'My app', source: { kind: 'local-app', appId: 'local-id' } })
  for (const id of [first, second]) {
    usePageStore.getState().update(id, {
      browser: {
        url: 'http://127.0.0.1:12345/new',
        title: 'Updated title',
        isLoading: false,
        canGoBack: false,
        canGoForward: false,
      },
    })
  }
  expect(pageDefinitionForPin(usePageStore.getState().sessions[0]).source).toEqual({
    kind: 'url',
    url: 'http://127.0.0.1:12345/new',
  })
  expect(pageDefinitionForPin(usePageStore.getState().sessions[1]).source).toEqual({
    kind: 'local-app',
    appId: 'local-id',
  })
  expect(pageReturnPath({ returnTo: 'https://example.com' })).toBe('/chats/new')
  expect(pageReturnPath({ returnTo: '//example.com' })).toBe('/chats/new')
  expect(pageReturnPath({ returnTo: '/chats/original?draft=1' })).toBe('/chats/original?draft=1')
})

it('never starts an imported HTML snapshot that fails verification or a cancelled restore', async () => {
  const malformed = createSavedPage(
    { id: 'malformed', title: 'Invalid', source: { kind: 'html', html: '<script>let = ;</script>' } },
    'app',
  )
  await expect(restoreSavedPage(malformed)).rejects.toThrow('could not be verified')
  expect(usePageStore.getState().sessions).toHaveLength(0)
  const abort = new AbortController()
  abort.abort()
  const url = createSavedPage(
    { id: 'cancelled', title: 'Website', source: { kind: 'url', url: 'https://example.com' } },
    'browser',
  )
  await expect(restoreSavedPage(url, abort.signal)).rejects.toThrow()
  expect(usePageStore.getState().sessions).toHaveLength(0)
})

const pickFrom = async (onPicked?: () => void) => {
  const previousChat = useChatStore.getState().currentSessionId
  useChatStore.setState({ currentSessionId: 'chat-one' })
  usePendingPromptStore.setState({ promptsByThread: {} })
  const id = usePageStore
    .getState()
    .ensure({ id: 'pickable', title: 'Page', source: { kind: 'html', html: '<button>Click</button>' } })
  const dispose = pageController.register(id, {
    capabilities: {
      observe: true,
      selectElement: true,
      navigate: false,
      screenshot: false,
      declaredTools: false,
      pointerInput: 'synthetic',
      keyboardInput: 'synthetic',
    },
    snapshot: async () => {
      throw new Error('Not used')
    },
    picker: async () => {},
    pollPicker: async () => ({
      url: 'https://example.com',
      title: 'Example',
      element: { id: 'doc:el', label: 'Button', text: 'Click', rect: { x: 0, y: 0, width: 10, height: 10 } },
    }),
  })
  const { onClose } = mount(undefined, onPicked)
  expect(onClose).not.toHaveBeenCalled()
  await act(async () => {
    fireEvent.click(screen.getByRole('button', { name: 'Select element on page' }))
  })
  const prompt = usePendingPromptStore.getState().promptsByThread['chat-one']
  dispose()
  usePendingPromptStore.setState({ promptsByThread: {} })
  useChatStore.setState({ currentSessionId: previousChat })
  return { onClose, prompt }
}

it('closes the browser and focuses the composer once an element is picked', async () => {
  const { onClose, prompt } = await pickFrom()
  expect(onClose).toHaveBeenCalledTimes(1)
  expect(prompt).toEqual({ text: '', focus: true })
})

it('leaves through onPicked instead of the panel close, so an expanded page does not reopen the sidebar', async () => {
  const onPicked = mock(() => {})
  const { onClose, prompt } = await pickFrom(onPicked)
  expect(onPicked).toHaveBeenCalledTimes(1)
  expect(onClose).not.toHaveBeenCalled()
  expect(prompt).toEqual({ text: '', focus: true })
})
