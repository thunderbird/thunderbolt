/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { getClock } from '@/testing-library'
import { act, renderHook } from '@testing-library/react'
import { beforeEach, describe, expect, it, mock } from 'bun:test'
import type { GeckoEvent } from './gecko-events'
import type { PreviewPageChange } from './preview-tabs'
import { useSidebarGecko } from './use-sidebar-gecko'

type PreviewListener = (event: { payload: GeckoEvent }) => void

const listeners: PreviewListener[] = []
const emitPreview = (payload: GeckoEvent) => listeners.forEach((listener) => listener({ payload }))
let opened = Promise.withResolvers<number>()

const invoke = mock((command: string) => (command === 'preview_open' ? opened.promise : Promise.resolve()))
const listen = mock((_event: string, listener: PreviewListener) => {
  listeners.push(listener)
  return Promise.resolve(() => listeners.splice(listeners.indexOf(listener), 1))
})

mock.module('@tauri-apps/api/core', () => ({ invoke }))
mock.module('@tauri-apps/api/event', () => ({ listen }))
mock.module('@tauri-apps/api/window', () => ({
  getCurrentWindow: () => ({ onResized: () => Promise.resolve(() => {}) }),
}))

describe('useSidebarGecko', () => {
  beforeEach(() => {
    global.ResizeObserver = class ResizeObserver {
      observe() {}
      unobserve() {}
      disconnect() {}
    }
    listeners.length = 0
    opened = Promise.withResolvers<number>()
    invoke.mockClear()
    listen.mockClear()
  })

  it('reports what the page did before preview_open returned', async () => {
    const onPageChange = mock((_change: PreviewPageChange) => {})
    const containerRef = { current: document.createElement('div') }
    renderHook(() => useSidebarGecko({ url: 'https://example.com', onPageChange }, containerRef))
    await act(async () => {
      await getClock().runAllAsync()
    })
    expect(invoke).toHaveBeenCalledWith('preview_open', expect.anything())

    // The page redirects, and another preview reports, before the open call returns.
    emitPreview({ id: 7, type: 'location', value: 'https://example.com/redirected' })
    emitPreview({ id: 8, type: 'location', value: 'https://other.example/' })
    expect(onPageChange).not.toHaveBeenCalled()

    await act(async () => {
      opened.resolve(7)
      await getClock().runAllAsync()
    })
    expect(onPageChange.mock.calls).toEqual([[{ url: 'https://example.com/redirected' }]])

    emitPreview({ id: 7, type: 'title', value: 'Example' })
    emitPreview({ id: 8, type: 'title', value: 'Other' })
    expect(onPageChange.mock.calls).toEqual([[{ url: 'https://example.com/redirected' }], [{ title: 'Example' }]])
  })

  it('subscribes before opening the page and unsubscribes on unmount', async () => {
    const containerRef = { current: document.createElement('div') }
    const { unmount } = renderHook(() => useSidebarGecko({ url: 'https://example.com' }, containerRef))
    await act(async () => {
      opened.resolve(7)
      await getClock().runAllAsync()
    })
    expect(listen.mock.invocationCallOrder[0]).toBeLessThan(invoke.mock.invocationCallOrder[0] ?? 0)

    unmount()
    await act(async () => {
      await getClock().runAllAsync()
    })
    expect(listeners).toHaveLength(0)
    expect(invoke).toHaveBeenCalledWith('preview_close', { id: 7 })
  })
})
