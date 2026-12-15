/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, mock, spyOn } from 'bun:test'
import * as platform from '@/lib/platform'
import { getClock } from '@/testing-library'
import { ContentViewProvider, useContentView } from './context'
import { SidebarWebview } from './sidebar-webview'

// The tabs' native views. Playwright runs the web build, where the preview shows only a notice, and no native smoke
// reaches it (Linux sends pages to the browser), so this drives the preview's controls together instead.
const mockWebview = {
  setPosition: mock(() => Promise.resolve()),
  setSize: mock(() => Promise.resolve()),
  close: mock(() => Promise.resolve()),
  hide: mock(() => Promise.resolve()),
  show: mock(() => Promise.resolve()),
  once: mock(() => {}),
}
const createWebview = mock((..._args: unknown[]) => mockWebview)
mock.module('@tauri-apps/api/webview', () => ({ Webview: createWebview }))
mock.module('@tauri-apps/api/window', () => ({
  getCurrentWindow: mock(() => ({
    onResized: mock(() => Promise.resolve(() => {})),
    onMoved: mock(() => Promise.resolve(() => {})),
  })),
}))
mock.module('@tauri-apps/api/dpi', () => ({
  LogicalPosition: mock((x: number, y: number) => ({ x, y })),
  LogicalSize: mock((width: number, height: number) => ({ width, height })),
}))

/** Opens a page in the preview, the way a link in a chat does, and shows the preview while it's open. */
const Preview = () => {
  const { state, showPreview, close } = useContentView()
  return (
    <>
      <button type="button" onClick={() => showPreview('https://a.example/')}>
        open a
      </button>
      <button type="button" onClick={() => showPreview('https://b.example/')}>
        open b
      </button>
      {state.type === 'preview' && <SidebarWebview tabs={state.data} onClose={close} />}
    </>
  )
}

const tabs = () => within(screen.getByRole('tablist', { name: 'Open pages' })).queryAllByRole('tab')
const selectedTab = () => tabs().find((tab) => tab.getAttribute('aria-selected') === 'true')?.textContent
const address = () => screen.getByRole('textbox', { name: 'Address' }) as HTMLInputElement
const loadedUrls = () => createWebview.mock.calls.map((call) => (call[2] as { url?: string } | undefined)?.url)

const enterAddress = (text: string) => {
  fireEvent.change(address(), { target: { value: text } })
  fireEvent.keyDown(address(), { key: 'Enter' })
}

describe('SidebarWebview', () => {
  beforeEach(() => {
    spyOn(platform, 'isTauri').mockReturnValue(true)
    spyOn(platform, 'getPlatform').mockReturnValue('macos')
    globalThis.ResizeObserver = class {
      observe() {}
      unobserve() {}
      disconnect() {}
    }
    createWebview.mockClear()
    render(
      <ContentViewProvider trackEvent={mock()}>
        <Preview />
      </ContentViewProvider>,
    )
  })

  afterEach(() => {
    cleanup()
    mock.restore()
  })

  it('opens, switches, edits and closes tabs', async () => {
    fireEvent.click(screen.getByRole('button', { name: 'open a' }))
    fireEvent.click(screen.getByRole('button', { name: 'open b' }))
    expect(tabs().map((tab) => tab.textContent)).toEqual(['a.example', 'b.example'])
    expect(selectedTab()).toBe('b.example')
    expect(address().value).toBe('https://b.example/')

    fireEvent.click(screen.getByRole('tab', { name: 'a.example' }))
    expect(selectedTab()).toBe('a.example')
    expect(address().value).toBe('https://a.example/')

    await act(async () => {
      enterAddress('c.example')
      await getClock().runAllAsync()
    })
    expect(tabs().map((tab) => tab.textContent)).toEqual(['c.example', 'b.example'])
    expect(address().value).toBe('https://c.example/')
    expect(loadedUrls()).toContain('https://c.example/')

    fireEvent.click(screen.getByRole('button', { name: 'New tab' }))
    expect(selectedTab()).toBe('New tab')
    expect(address().value).toBe('')
    expect(screen.getByText('Enter an address above to open a page.')).toBeTruthy()

    // Closing the active tab activates its neighbor.
    fireEvent.click(screen.getByRole('button', { name: 'Close New tab' }))
    expect(selectedTab()).toBe('b.example')
    fireEvent.click(screen.getByRole('button', { name: 'Close b.example' }))
    expect(selectedTab()).toBe('c.example')
    fireEvent.click(screen.getByRole('button', { name: 'Close c.example' }))
    expect(screen.queryByRole('tablist', { name: 'Open pages' })).toBeNull()
  })

  it('switches to the tab already showing a page instead of opening it twice', () => {
    fireEvent.click(screen.getByRole('button', { name: 'open a' }))
    fireEvent.click(screen.getByRole('button', { name: 'open b' }))
    fireEvent.click(screen.getByRole('button', { name: 'open a' }))
    expect(tabs()).toHaveLength(2)
    expect(selectedTab()).toBe('a.example')
  })

  it('keeps the address and marks it invalid when it is not a page address', async () => {
    fireEvent.click(screen.getByRole('button', { name: 'open a' }))
    await act(async () => enterAddress('javascript:alert(1)'))
    expect(address().getAttribute('aria-invalid')).toBe('true')
    expect(address().value).toBe('javascript:alert(1)')
    expect(selectedTab()).toBe('a.example')
  })
})
