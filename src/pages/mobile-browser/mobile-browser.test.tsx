/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, mock, spyOn } from 'bun:test'
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import type { PropsWithChildren } from 'react'
import { MemoryRouter } from 'react-router'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { browserController, type AgentStep } from '@/browser/browser-controller'
import { useChatStore } from '@/chats/chat-store'
import { DatabaseProvider } from '@/contexts/database-context'
import { setupTestDatabase, teardownTestDatabase } from '@/dal/test-utils'
import { getDb } from '@/db/database'
import * as platform from '@/lib/platform'
import { PowerSyncMockProvider } from '@/test-utils/powersync-mock'
import { pageController } from '../page-controller'
import { PagePanel } from '../page-panel'
import { usePageStore } from '../page-store'
import { mobileBrowserBannerKind } from './mobile-browser-banner'
import { pageHost, pageTitle } from './page-label'

beforeAll(setupTestDatabase)
afterAll(teardownTestDatabase)

const clients: QueryClient[] = []
let tauri: ReturnType<typeof spyOn<typeof platform, 'isTauri'>>
let android: ReturnType<typeof spyOn<typeof platform, 'isAndroidPlatform'>>
let previousChat: string | null
beforeEach(() => {
  previousChat = useChatStore.getState().currentSessionId
  // Picking needs a chat to put the element in.
  useChatStore.setState({ currentSessionId: 'chat-one' })
  usePageStore.setState({ sessions: [], activeId: null })
  tauri = spyOn(platform, 'isTauri').mockReturnValue(true)
  android = spyOn(platform, 'isAndroidPlatform').mockReturnValue(true)
})
afterEach(() => {
  cleanup()
  clients.splice(0).forEach((client) => client.clear())
  tauri.mockRestore()
  android.mockRestore()
  browserController.resume()
  useChatStore.setState({ currentSessionId: previousChat })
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

const openSite = (url = 'https://example.com/article', title = 'Why the ocean looks blue') => {
  const id = usePageStore.getState().ensure({ id: crypto.randomUUID(), title, source: { kind: 'url', url } })
  usePageStore.getState().update(id, {
    browser: { url, title, isLoading: false, canGoBack: false, canGoForward: false },
  })
  return id
}

describe('top bar', () => {
  it('replaces the desktop tab strip with the touch bar, showing the title, domain and tab count', () => {
    openSite()
    const { container } = mount()
    expect(container.querySelector('[data-mobile-browser-bar]')).not.toBeNull()
    expect(screen.queryByRole('tablist')).toBeNull()
    const bar = within(container.querySelector<HTMLElement>('[data-mobile-browser-bar]')!)
    expect(bar.getByRole('button', { name: 'Edit address' })).toHaveTextContent('Why the ocean looks blue')
    expect(bar.getByRole('button', { name: 'Edit address' })).toHaveTextContent('example.com')
    expect(bar.getByRole('button', { name: 'Show tabs' })).toHaveTextContent('1')
    for (const name of ['Close browser', 'Select element on page', 'More options']) {
      expect(bar.getByRole('button', { name })).toBeEnabled()
    }
    expect(screen.queryByRole('button', { name: 'Expand page' })).toBeNull()
  })

  it('keeps the desktop layout off Android', () => {
    android.mockReturnValue(false)
    openSite()
    const { container } = mount()
    expect(container.querySelector('[data-mobile-browser-bar]')).toBeNull()
    expect(screen.getByRole('tablist', { name: 'Browser tabs' })).toBeInTheDocument()
  })

  it('keeps a pinned app on its compact header', () => {
    const id = openSite()
    usePageStore.getState().update(id, { chrome: 'app' })
    const { container } = mount()
    expect(container.querySelector('[data-mobile-browser-bar]')).toBeNull()
    expect(screen.getByRole('button', { name: 'Show browser controls' })).toBeInTheDocument()
  })

  it('closes the panel from the bar', () => {
    openSite()
    const { onClose } = mount()
    fireEvent.click(screen.getByRole('button', { name: 'Close browser' }))
    expect(onClose).toHaveBeenCalledTimes(1)
  })

  it('opens the address when the title is tapped and puts it away when focus leaves', () => {
    openSite()
    mount()
    expect(screen.queryByRole('textbox', { name: 'Address' })).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Edit address' }))
    const address = screen.getByRole('textbox', { name: 'Address' })
    expect(address).toHaveValue('https://example.com/article')
    fireEvent.blur(address)
    expect(screen.queryByRole('textbox', { name: 'Address' })).toBeNull()
  })

  it('opens a blank tab straight to an empty address', () => {
    usePageStore.getState().ensure({ id: 'blank', title: '', source: { kind: 'url', url: 'about:blank' } })
    mount()
    expect(screen.getByRole('textbox', { name: 'Address' })).toHaveValue('')
    expect(screen.getByRole('button', { name: 'Edit address' })).toHaveTextContent('New tab')
    expect(screen.getByRole('button', { name: 'Select element on page' })).toBeDisabled()
  })
})

describe('sheets', () => {
  it('lists every tab, switches to the one tapped and closes the one marked', async () => {
    const first = openSite('https://example.com/one', 'First')
    const second = openSite('https://example.org/two', 'Second')
    mount()
    expect(screen.getByRole('button', { name: 'Show tabs' })).toHaveTextContent('2')
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Show tabs' }))
    })
    const sheet = within(screen.getByRole('dialog', { name: '2 open pages' }))
    expect(sheet.getByRole('button', { name: /^First/ })).toHaveAttribute('aria-current', 'false')
    expect(sheet.getByRole('button', { name: /^Second/ })).toHaveAttribute('aria-current', 'true')
    await act(async () => {
      fireEvent.click(sheet.getByRole('button', { name: /^First/ }))
    })
    expect(usePageStore.getState().activeId).toBe(first)
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Show tabs' }))
    })
    await act(async () => {
      fireEvent.click(
        within(screen.getByRole('dialog', { name: '2 open pages' })).getByRole('button', { name: 'Close tab Second' }),
      )
    })
    expect(usePageStore.getState().sessions.map((session) => session.id)).toEqual([first])
    expect(usePageStore.getState().sessions.some((session) => session.id === second)).toBe(false)
  })

  it('opens a new page from the tab list', async () => {
    openSite()
    mount()
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Show tabs' }))
    })
    await act(async () => {
      fireEvent.click(
        within(screen.getByRole('dialog', { name: '1 open page' })).getByRole('button', { name: 'New page' }),
      )
    })
    expect(usePageStore.getState().sessions).toHaveLength(2)
    expect(usePageStore.getState().sessions.at(-1)?.browser.url).toBe('about:blank')
  })

  it('shows each tab as a card, tags the ones the agent opened and marks the current one', async () => {
    openSite('https://example.com/one', 'First')
    const second = openSite('https://example.org/two', 'Second')
    openSite('https://example.net/three', 'Third')
    usePageStore.getState().update(second, { openedByAgent: true })
    mount()
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Show tabs' }))
    })
    const sheet = within(screen.getByRole('dialog', { name: '3 open pages' }))
    expect(sheet.getAllByText('Opened by agent')).toHaveLength(1)
    expect(sheet.getByRole('button', { name: /^Opened by agent Second/ })).toHaveAttribute('aria-current', 'false')
    expect(sheet.getByRole('button', { name: /^First/ })).toHaveTextContent('example.com')
    expect(sheet.getByRole('button', { name: /^Third/ })).toHaveAttribute('aria-current', 'true')
  })

  it('puts the sheet away with Done and leaves the tabs open', async () => {
    openSite('https://example.com/one', 'First')
    openSite('https://example.org/two', 'Second')
    mount()
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Show tabs' }))
    })
    const sheet = screen.getByRole('dialog', { name: '2 open pages' })
    expect(sheet).toHaveAttribute('data-open')
    await act(async () => {
      fireEvent.click(within(sheet).getByRole('button', { name: 'Done' }))
    })
    // The sheet stays mounted for its exit animation, which this environment never finishes.
    expect(sheet).not.toHaveAttribute('data-open')
    expect(usePageStore.getState().sessions).toHaveLength(2)
  })

  it('closes every tab from Close all and the browser with them', async () => {
    openSite('https://example.com/one', 'First')
    openSite('https://example.org/two', 'Second')
    const { onClose } = mount()
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Show tabs' }))
    })
    await act(async () => {
      fireEvent.click(
        within(screen.getByRole('dialog', { name: '2 open pages' })).getByRole('button', { name: 'Close all' }),
      )
    })
    expect(usePageStore.getState().sessions).toHaveLength(0)
    expect(onClose).toHaveBeenCalled()
  })

  it('offers history, new tab and pinning in the menu, disabling history there is none to walk', async () => {
    const id = openSite()
    usePageStore.getState().update(id, {
      browser: {
        url: 'https://example.com/article',
        title: 'T',
        isLoading: false,
        canGoBack: true,
        canGoForward: false,
      },
    })
    mount()
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'More options' }))
    })
    const menu = within(screen.getByRole('dialog', { name: 'Browser menu' }))
    expect(menu.getByRole('button', { name: 'Go back' })).toBeEnabled()
    expect(menu.getByRole('button', { name: 'Go forward' })).toBeDisabled()
    expect(menu.getByRole('button', { name: 'Reload page' })).toBeEnabled()
    expect(menu.getByRole('button', { name: 'Pin' })).toBeEnabled()
    expect(menu.getByRole('button', { name: 'Pin as app' })).toBeEnabled()
    expect(menu.queryByRole('button', { name: 'Unpin' })).toBeNull()
    await act(async () => {
      fireEvent.click(menu.getByRole('button', { name: 'New tab' }))
    })
    expect(usePageStore.getState().sessions).toHaveLength(2)
  })
})

describe('select an element', () => {
  const pickableSite = () => {
    const id = openSite()
    // A pick that never lands keeps the picker open, as it is while the user is still choosing.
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
      picker: async () => {},
      pollPicker: async () => null,
    })
    return { id, dispose }
  }

  it('highlights the button and shows the banner until cancelled', async () => {
    const { dispose } = pickableSite()
    mount()
    expect(screen.queryByText('Select an element')).toBeNull()
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Select element on page' }))
    })
    expect(screen.getByRole('button', { name: 'Cancel element selection' })).toHaveAttribute('aria-pressed', 'true')
    const banner = screen.getByText('Select an element').closest('[data-mobile-browser-banner]')!
    // A row under the page slot, not an overlay: the slot (and the native view in it) shrinks to leave room for it.
    expect(banner).not.toHaveAttribute('data-native-clip')
    expect(banner).not.toHaveClass('absolute')
    expect(banner.previousElementSibling).toContainElement(document.querySelector('[data-page-slot]'))
    expect(banner).toHaveTextContent('Tap to add it to the chat')
    await act(async () => {
      fireEvent.click(within(banner as HTMLElement).getByRole('button', { name: 'Cancel' }))
    })
    expect(screen.queryByText('Select an element')).toBeNull()
    expect(screen.getByRole('button', { name: 'Select element on page' })).toHaveAttribute('aria-pressed', 'false')
    dispose()
  })
})

describe('agent browsing', () => {
  const driveWithAgent = (id: string, chatId?: string) => {
    const unregister = browserController.registerPanel({
      listTabs: () =>
        usePageStore
          .getState()
          .sessions.map((session) => ({ id: session.id, url: '', title: '', isLoading: false, active: true })),
    })
    const finish = browserController.startAgentTurn('mobile-banner', chatId)
    const agent = browserController.forAgentTurn('mobile-banner')
    return {
      claim: (step?: AgentStep) => agent.claimPage(id, undefined, step),
      end: () => {
        finish()
        unregister()
      },
    }
  }

  it('rings the page, dims the picker and offers Take over, and hands control back on Resume', async () => {
    const id = openSite()
    const { container } = mount()
    const agent = driveWithAgent(id)
    try {
      expect(container.querySelector('[data-mobile-browser-banner]')).toBeNull()
      await act(async () => {
        agent.claim()
      })
      const banner = container.querySelector<HTMLElement>('[data-mobile-browser-banner]')!
      expect(banner).toHaveTextContent('Agent is browsing')
      expect(banner).toHaveTextContent('Why the ocean looks blue')
      expect(container.querySelector('[data-page-slot]')!.parentElement).toHaveClass('border-agent')
      expect(screen.getByRole('button', { name: 'Select element on page' })).toBeDisabled()

      await act(async () => {
        fireEvent.click(within(banner).getByRole('button', { name: 'Take over' }))
      })
      const paused = container.querySelector<HTMLElement>('[data-mobile-browser-banner]')!
      expect(paused).toHaveTextContent('Browser control paused')
      expect(container.querySelector('[data-page-slot]')!.parentElement).not.toHaveClass('border-agent')
      expect(() => agent.claim()).toThrow('stopped')

      await act(async () => {
        fireEvent.click(within(paused).getByRole('button', { name: 'Resume' }))
      })
      expect(container.querySelector('[data-mobile-browser-banner]')).toBeNull()
    } finally {
      agent.end()
    }
  })

  it('says what the agent is doing, and falls back to the page title when it has not said', async () => {
    const id = openSite()
    const { container } = mount()
    const agent = driveWithAgent(id)
    const detail = () => container.querySelector<HTMLElement>('[data-mobile-browser-banner]')!
    try {
      await act(async () => {
        agent.claim({ kind: 'read' })
      })
      expect(detail()).toHaveTextContent('Reading the page')
      expect(detail()).not.toHaveTextContent('Why the ocean looks blue')
      await act(async () => {
        agent.claim({ kind: 'open', host: 'example.com' })
      })
      expect(detail()).toHaveTextContent('Opening example.com')
      await act(async () => {
        agent.claim({ kind: 'open' })
      })
      expect(detail()).toHaveTextContent('Opening a page')
      await act(async () => {
        agent.claim({ kind: 'navigate' })
      })
      expect(detail()).toHaveTextContent('Navigating the page')
      await act(async () => {
        agent.claim({ kind: 'act' })
      })
      expect(detail()).toHaveTextContent('Interacting with the page')
      await act(async () => {
        agent.claim()
      })
      expect(detail()).toHaveTextContent('Why the ocean looks blue')
    } finally {
      agent.end()
    }
  })

  it('stops the chat whose turn is browsing, even after another chat is on screen', async () => {
    const id = openSite()
    const stop = mock(async () => {})
    const stopOther = mock(async () => {})
    const previous = useChatStore.getState()
    useChatStore.setState({
      currentSessionId: 'chat-two',
      sessions: new Map([
        ['chat-one', { chatInstance: { stop } }],
        ['chat-two', { chatInstance: { stop: stopOther } }],
      ]) as unknown as typeof previous.sessions,
    })
    const { container } = mount()
    const agent = driveWithAgent(id, 'chat-one')
    try {
      await act(async () => {
        agent.claim()
      })
      await act(async () => {
        fireEvent.click(
          within(container.querySelector<HTMLElement>('[data-mobile-browser-banner]')!).getByRole('button', {
            name: 'Stop agent',
          }),
        )
      })
      expect(stop).toHaveBeenCalledTimes(1)
      expect(stopOther).not.toHaveBeenCalled()
    } finally {
      agent.end()
      useChatStore.setState({ currentSessionId: previous.currentSessionId, sessions: previous.sessions })
    }
  })
})

describe('mobileBrowserBannerKind', () => {
  it.each([
    [true, 'working', 'select'],
    [true, 'paused', 'select'],
    [false, 'working', 'agent'],
    [false, 'paused', 'paused'],
    [false, 'idle', null],
  ] as const)('picking %s while the agent is %s shows %s', (picking, agent, expected) => {
    expect(mobileBrowserBannerKind(picking, agent)).toBe(expected)
  })
})

describe('page labels', () => {
  const labels = { newTab: 'New tab', untitled: 'Page' }
  const session = (url: string, title = '', pageTitleText = '') => {
    const id = usePageStore
      .getState()
      .ensure({ id: crypto.randomUUID(), title: pageTitleText, source: { kind: 'url', url } })
    usePageStore
      .getState()
      .update(id, { browser: { url, title, isLoading: false, canGoBack: false, canGoForward: false } })
    return usePageStore.getState().sessions.find((item) => item.id === id)!
  }

  it('prefers the pinned name, then what the page calls itself, then its domain', () => {
    expect(pageTitle(session('https://a.test/x', 'Live title', 'Saved title'), labels, 'Pinned')).toBe('Pinned')
    expect(pageTitle(session('https://a.test/x', 'Live title', 'Saved title'), labels)).toBe('Live title')
    expect(pageTitle(session('https://a.test/x', '', 'Saved title'), labels)).toBe('Saved title')
    expect(pageTitle(session('https://a.test/x'), labels)).toBe('a.test')
  })

  it('calls a blank tab a new tab and has no domain for it, or for a document', () => {
    const blank = session('about:blank')
    expect(pageTitle(blank, labels)).toBe('New tab')
    expect(pageHost(blank)).toBeNull()
    expect(pageHost(session('about:srcdoc'))).toBeNull()
    expect(pageHost(session('https://a.test/x'))).toBe('a.test')
  })
})
