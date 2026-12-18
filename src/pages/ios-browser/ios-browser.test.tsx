/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { afterAll, afterEach, beforeAll, beforeEach, expect, it, mock, spyOn } from 'bun:test'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import type { PropsWithChildren } from 'react'
import { MemoryRouter } from 'react-router'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { DatabaseProvider } from '@/contexts/database-context'
import { PowerSyncMockProvider } from '@/test-utils/powersync-mock'
import { setupTestDatabase, teardownTestDatabase } from '@/dal/test-utils'
import { getDb } from '@/db/database'
import * as platform from '@/lib/platform'
import { getClock } from '@/testing-library'
import { useChatStore } from '@/chats/chat-store'
import { pageController } from '../page-controller'
import { PagePanel } from '../page-panel'
import { usePageStore } from '../page-store'

beforeAll(setupTestDatabase)
afterAll(teardownTestDatabase)

// Every test runs as the native iOS app unless it says otherwise.
const native = spyOn(platform, 'isTauri')
const ios = spyOn(platform, 'isIosPlatform')
beforeEach(() => {
  usePageStore.setState({ sessions: [], activeId: null })
  native.mockReturnValue(true)
  ios.mockReturnValue(true)
})
const clients: QueryClient[] = []
afterEach(() => {
  cleanup()
  clients.splice(0).forEach((client) => client.clear())
})
afterAll(() => {
  native.mockRestore()
  ios.mockRestore()
})

const mount = (onClose = mock(() => {})) => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  clients.push(client)
  const wrapper = ({ children }: PropsWithChildren) => (
    <DatabaseProvider db={getDb()}>
      <PowerSyncMockProvider>
        <QueryClientProvider client={client}>
          <MemoryRouter initialEntries={['/chats/existing']}>{children}</MemoryRouter>
        </QueryClientProvider>
      </PowerSyncMockProvider>
    </DatabaseProvider>
  )
  return { ...render(<PagePanel onClose={onClose} />, { wrapper }), onClose }
}

/** Let async navigation and sheet transitions finish; the suite runs on fake timers, which `waitFor` cannot advance. */
const settle = () =>
  act(async () => {
    await getClock().tickAsync(100)
  })

const openPage = (id: string, url: string, title = id) => {
  const sessionId = usePageStore.getState().ensure({ id, title, source: { kind: 'url', url } })
  usePageStore.getState().update(sessionId, {
    browser: { url, title, isLoading: false, canGoBack: true, canGoForward: false },
  })
  return sessionId
}

/** A page adapter that records navigation and answers element picks. */
const registerAdapter = (id: string) => {
  const navigate = mock(async () => {})
  const picker = mock(async () => {})
  const dispose = pageController.register(id, {
    capabilities: {
      observe: true,
      selectElement: true,
      navigate: true,
      screenshot: false,
      declaredTools: false,
      pointerInput: 'none',
      keyboardInput: 'none',
    },
    snapshot: async () => {
      throw new Error('Not used')
    },
    navigate,
    picker,
    pollPicker: async () => null,
  })
  return { navigate, picker, dispose }
}

it('replaces the tab strip and address row with a top bar and toolbar', () => {
  openPage('fieldnotes', 'https://fieldnotes.org/ocean')
  const { container } = mount()
  expect(container.querySelector('[data-ios-browser-top-bar]')).not.toBeNull()
  expect(container.querySelector('[data-ios-browser-toolbar]')).not.toBeNull()
  expect(container.querySelector('[data-browser-tab-strip]')).toBeNull()
  expect(container.querySelector('[data-page-address-row]')).toBeNull()
  expect(screen.getByRole('button', { name: 'Close browser' })).toBeEnabled()
  expect(screen.getByText('fieldnotes.org')).toBeInTheDocument()
  for (const name of ['Go back', 'Go forward', 'Reload page', 'Select element on page', 'More']) {
    expect(screen.getByRole('button', { name })).toBeInTheDocument()
  }
})

it('keeps the tab strip on other platforms', () => {
  ios.mockReturnValue(false)
  openPage('other', 'https://example.com')
  const { container } = mount()
  expect(container.querySelector('[data-browser-tab-strip]')).not.toBeNull()
  expect(container.querySelector('[data-ios-browser-top-bar]')).toBeNull()
  expect(container.querySelector('[data-ios-browser-toolbar]')).toBeNull()
})

it('keeps the standard chrome for an artifact on iOS', () => {
  const id = usePageStore
    .getState()
    .ensure({ id: 'artifact', title: 'Artifact', source: { kind: 'html', html: '<p>hi</p>' } })
  const { container } = mount()
  expect(container.querySelector('[data-page-slot]')).toHaveAttribute('data-page-slot', id)
  expect(container.querySelector('[data-ios-browser-top-bar]')).toBeNull()
  expect(container.querySelector('[data-ios-browser-toolbar]')).toBeNull()
})

it('closes the browser from the top bar', () => {
  openPage('fieldnotes', 'https://fieldnotes.org')
  const { onClose } = mount()
  fireEvent.click(screen.getByRole('button', { name: 'Close browser' }))
  expect(onClose).toHaveBeenCalledTimes(1)
})

it('shows only the host until tapped, then edits the full address and navigates', async () => {
  const id = openPage('fieldnotes', 'https://fieldnotes.org/ocean?ref=1')
  const { navigate } = registerAdapter(id)
  mount()
  expect(screen.queryByRole('textbox', { name: 'Address' })).toBeNull()
  fireEvent.click(screen.getByRole('button', { name: 'Edit address, currently fieldnotes.org' }))
  const input = screen.getByRole('textbox', { name: 'Address' })
  expect(input).toHaveValue('https://fieldnotes.org/ocean?ref=1')
  fireEvent.change(input, { target: { value: 'example.com' } })
  fireEvent.submit(input.closest('form')!)
  await settle()
  expect(navigate).toHaveBeenCalledWith({ type: 'navigate', url: 'https://example.com/' })
  await settle()
  expect(screen.queryByRole('textbox', { name: 'Address' })).toBeNull()
})

it('does not navigate to text that is not an address', async () => {
  const id = openPage('fieldnotes', 'https://fieldnotes.org')
  const { navigate } = registerAdapter(id)
  mount()
  fireEvent.click(screen.getByRole('button', { name: /Edit address/ }))
  const input = screen.getByRole('textbox', { name: 'Address' })
  fireEvent.change(input, { target: { value: 'javascript:alert(1)' } })
  fireEvent.submit(input.closest('form')!)
  await act(async () => {})
  expect(navigate).not.toHaveBeenCalled()
  expect(screen.getByRole('textbox', { name: 'Address' })).toBeInTheDocument()
})

it('starts a new tab as the address field', () => {
  usePageStore.getState().ensure({ id: 'blank', title: '', source: { kind: 'url', url: 'about:blank' } })
  mount()
  expect(screen.getByRole('textbox', { name: 'Address' })).toHaveValue('')
  expect(screen.getByRole('button', { name: 'Reload page' })).toBeDisabled()
})

it('drives navigation from the toolbar', async () => {
  const id = openPage('fieldnotes', 'https://fieldnotes.org')
  usePageStore.getState().update(id, {
    browser: {
      url: 'https://fieldnotes.org',
      title: 'Field notes',
      isLoading: false,
      canGoBack: true,
      canGoForward: true,
    },
  })
  const { navigate } = registerAdapter(id)
  mount()
  fireEvent.click(screen.getByRole('button', { name: 'Go back' }))
  await settle()
  expect(navigate).toHaveBeenLastCalledWith({ type: 'back' })
  fireEvent.click(screen.getByRole('button', { name: 'Go forward' }))
  await settle()
  expect(navigate).toHaveBeenLastCalledWith({ type: 'forward' })
  fireEvent.click(screen.getByRole('button', { name: 'Reload page' }))
  await settle()
  expect(navigate).toHaveBeenLastCalledWith({ type: 'reload' })
})

it('turns reload into stop while the page loads, and disables history it does not have', () => {
  const id = openPage('fieldnotes', 'https://fieldnotes.org')
  usePageStore.getState().update(id, {
    browser: {
      url: 'https://fieldnotes.org',
      title: '',
      isLoading: true,
      canGoBack: false,
      canGoForward: false,
    },
  })
  mount()
  expect(screen.getByRole('button', { name: 'Stop loading' })).toBeEnabled()
  expect(screen.queryByRole('button', { name: 'Reload page' })).toBeNull()
  expect(screen.getByRole('button', { name: 'Go back' })).toBeDisabled()
  expect(screen.getByRole('button', { name: 'Go forward' })).toBeDisabled()
})

it('swaps the toolbar for the select-an-element bar and back on cancel', async () => {
  const previousChat = useChatStore.getState().currentSessionId
  useChatStore.setState({ currentSessionId: 'chat-one' })
  try {
    const id = openPage('fieldnotes', 'https://fieldnotes.org')
    const { picker } = registerAdapter(id)
    mount()
    fireEvent.click(screen.getByRole('button', { name: 'Select element on page' }))
    expect(await screen.findByText('Select an element')).toBeInTheDocument()
    expect(screen.getByText('Tap to add it to the chat')).toBeInTheDocument()
    expect(screen.queryByRole('toolbar')).toBeNull()
    await settle()
    expect(picker).toHaveBeenCalledWith(true, expect.any(String))
    fireEvent.click(screen.getByRole('button', { name: 'Cancel element selection' }))
    expect(screen.getByRole('toolbar', { name: 'Browser controls' })).toBeInTheDocument()
    expect(screen.queryByText('Select an element')).toBeNull()
  } finally {
    useChatStore.setState({ currentSessionId: previousChat })
  }
})

it('disables element selection when there is no chat to add it to', () => {
  const previousChat = useChatStore.getState().currentSessionId
  useChatStore.setState({ currentSessionId: null })
  try {
    openPage('fieldnotes', 'https://fieldnotes.org')
    mount()
    expect(screen.getByRole('button', { name: 'Select element on page' })).toBeDisabled()
  } finally {
    useChatStore.setState({ currentSessionId: previousChat })
  }
})

it('counts the open pages and switches between them from the sheet', async () => {
  const first = openPage('one', 'https://one.example', 'First page')
  const second = openPage('two', 'https://two.example', 'Second page')
  usePageStore.getState().present(second, 'sidebar')
  mount()
  const badge = screen.getByRole('button', { name: '2 open pages' })
  expect(badge).toHaveTextContent('2')
  fireEvent.click(badge)
  expect(await screen.findByRole('heading', { name: '2 open pages' })).toBeInTheDocument()
  expect(screen.getByRole('button', { name: /^First page/ })).toBeInTheDocument()
  expect(screen.getByRole('button', { name: /^Second page/ })).toHaveAttribute('aria-current', 'true')
  fireEvent.click(screen.getByRole('button', { name: /^First page/ }))
  expect(usePageStore.getState().activeId).toBe(first)
  await settle()
  expect(screen.queryByRole('dialog')).toBeNull()
})

it('says one open page in the singular', () => {
  openPage('one', 'https://one.example')
  mount()
  expect(screen.getByRole('button', { name: '1 open page' })).toBeInTheDocument()
})

it('closes one page, all pages, or adds a new one from the sheet', async () => {
  openPage('one', 'https://one.example', 'First page')
  openPage('two', 'https://two.example', 'Second page')
  openPage('three', 'https://three.example', 'Third page')
  const { onClose } = mount()
  fireEvent.click(screen.getByRole('button', { name: '3 open pages' }))
  fireEvent.click(await screen.findByRole('button', { name: 'Close tab First page' }))
  expect(usePageStore.getState().sessions.map((session) => session.page.id)).toEqual(['two', 'three'])
  expect(screen.getByRole('heading', { name: '2 open pages' })).toBeInTheDocument()

  fireEvent.click(screen.getByRole('button', { name: 'New page' }))
  expect(usePageStore.getState().sessions).toHaveLength(3)
  expect(usePageStore.getState().sessions.at(-1)?.browser.url).toBe('about:blank')
  await settle()
  expect(screen.queryByRole('dialog')).toBeNull()

  fireEvent.click(screen.getByRole('button', { name: '3 open pages' }))
  fireEvent.click(await screen.findByRole('button', { name: 'Close all' }))
  expect(usePageStore.getState().sessions).toHaveLength(0)
  expect(onClose).toHaveBeenCalledTimes(1)
})

it('offers to pin an unpinned website from the menu', async () => {
  openPage('fieldnotes', 'https://fieldnotes.org')
  mount()
  fireEvent.pointerDown(screen.getByRole('button', { name: 'More' }), { button: 0, ctrlKey: false })
  expect(await screen.findByRole('menuitem', { name: 'Pin' })).toBeInTheDocument()
  expect(screen.getByRole('menuitem', { name: 'Pin as app' })).toBeInTheDocument()
  expect(screen.queryByRole('menuitem', { name: 'Rename' })).toBeNull()
})
