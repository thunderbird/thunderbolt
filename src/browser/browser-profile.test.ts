/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { afterEach, beforeEach, describe, expect, it, spyOn } from 'bun:test'
import { clearMocks, mockIPC } from '@tauri-apps/api/mocks'
import * as platform from '@/lib/platform'
import { openUrlPage, usePageStore } from '@/pages/page-store'
import {
  browserProfileFor,
  clearAllBrowserProfiles,
  clearChatBrowserProfile,
  defaultBrowserProfile,
} from './browser-profile'

let calls: { command: string; args: unknown }[] = []
let desktop: ReturnType<typeof spyOn>

beforeEach(() => {
  calls = []
  desktop = spyOn(platform, 'isTauriDesktop').mockReturnValue(true)
  mockIPC((command, args) => {
    calls.push({ command, args })
  })
  usePageStore.setState({ sessions: [], activeId: null })
})

afterEach(() => {
  desktop.mockRestore()
  clearMocks()
})

describe('browserProfileFor', () => {
  it('uses the chat id, and the shared default outside a chat', () => {
    expect(browserProfileFor('chat-a')).toBe('chat-a')
    expect(browserProfileFor(null)).toBe(defaultBrowserProfile)
  })
})

describe('clearChatBrowserProfile', () => {
  it("closes that chat's tabs only and clears its native profile", async () => {
    const a = openUrlPage('https://example.com/a', false, 'chat-a')
    const b = openUrlPage('https://example.com/b', false, 'chat-b')

    await clearChatBrowserProfile('chat-a')

    expect(usePageStore.getState().sessions.map((session) => session.id)).toEqual([b])
    expect(usePageStore.getState().sessions.some((session) => session.id === a)).toBe(false)
    expect(calls).toEqual([{ command: 'browser_clear_profile', args: { profile: 'chat-a' } }])
  })

  it('does nothing outside the desktop app', async () => {
    desktop.mockReturnValue(false)
    await clearChatBrowserProfile('chat-a')
    expect(calls).toEqual([])
  })
})

describe('clearAllBrowserProfiles', () => {
  it('asks the native side to clear every profile', async () => {
    await clearAllBrowserProfiles()
    expect(calls.map((call) => call.command)).toEqual(['browser_clear_all_profiles'])
  })
})

describe('openUrlPage', () => {
  it('records the chat a tab was opened in and does not reuse another chat’s blank tab', () => {
    const first = openUrlPage('about:blank', true, 'chat-a')
    expect(openUrlPage('about:blank', true, 'chat-a')).toBe(first)
    expect(openUrlPage('about:blank', true, 'chat-b')).not.toBe(first)
    expect(usePageStore.getState().sessions.find((session) => session.id === first)?.chatThreadId).toBe('chat-a')
  })
})
