/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { describe, expect, it } from 'bun:test'
import type { getPlatform } from '@/lib/platform'
import { canUseBrowserPanel, oldestPatchedMacosMajor, oldestPatchedWebView2Major } from './browser-panel'

const webView2Ua = (major: number) =>
  `Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${major}.0.0.0 Safari/537.36 Edg/${major}.0.0.0`

const deps = ({
  platform,
  osVersion = '',
  userAgent = '',
  desktop = true,
}: {
  platform: ReturnType<typeof getPlatform>
  osVersion?: string
  userAgent?: string
  desktop?: boolean
}) => ({
  isDesktop: () => desktop,
  getPlatform: () => platform,
  osVersion: () => osVersion,
  userAgent: () => userAgent,
})

describe('canUseBrowserPanel', () => {
  it.each(['10.15.7', '10.16', '11.7.10', '12.7.6', '13.6.0', '14.7.6'])(
    'is off on macOS %s, which no longer gets Safari security updates',
    (osVersion) => {
      expect(canUseBrowserPanel(deps({ platform: 'macos', osVersion }))).toBe(false)
    },
  )

  it.each(['15.0', '15.7.2', '26.1.0', '27.0'])('is on for macOS %s', (osVersion) => {
    expect(canUseBrowserPanel(deps({ platform: 'macos', osVersion }))).toBe(true)
  })

  it('pins the macOS cutoff at Sequoia', () => {
    // Moving this is a deliberate act: see "Browser panel engine cutoff" in docs/internals/architecture/tauri-shell.md.
    expect(oldestPatchedMacosMajor).toBe(15)
  })

  it.each(['', 'Unknown'])('fails closed on an unreadable macOS version %p', (osVersion) => {
    expect(canUseBrowserPanel(deps({ platform: 'macos', osVersion }))).toBe(false)
  })

  it('is on for a WebView2 runtime at or above the floor and off below it', () => {
    const windows = (major: number) => canUseBrowserPanel(deps({ platform: 'windows', userAgent: webView2Ua(major) }))
    expect(windows(oldestPatchedWebView2Major - 1)).toBe(false)
    expect(windows(oldestPatchedWebView2Major)).toBe(true)
    expect(windows(oldestPatchedWebView2Major + 2)).toBe(true)
  })

  it('fails closed on Windows when the user agent names no WebView2 version', () => {
    expect(canUseBrowserPanel(deps({ platform: 'windows', userAgent: 'Mozilla/5.0 (Windows NT 10.0)' }))).toBe(false)
  })

  it('is off on Linux regardless of version', () => {
    expect(canUseBrowserPanel(deps({ platform: 'linux', osVersion: '6.8.0' }))).toBe(false)
  })

  it.each(['web', 'ios', 'android'] as const)('is off on %s, which has no desktop side panel', (platform) => {
    expect(canUseBrowserPanel(deps({ platform, desktop: false, osVersion: '27.0' }))).toBe(false)
  })
})
