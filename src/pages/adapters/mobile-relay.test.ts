/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { clearMocks, mockIPC } from '@tauri-apps/api/mocks'
import { createMobileRelay } from './mobile-relay'

const observation = {
  url: 'https://example.com/',
  title: 'Example',
  documentId: 'doc',
  viewport: { width: 360, height: 640, scrollX: 0, scrollY: 0 },
  text: '',
  elements: [],
}
const signal = new AbortController().signal
const relay = createMobileRelay('page-1')
let calls: { command: string; args: unknown }[] = []

beforeEach(() => {
  calls = []
  mockIPC((command, args) => {
    calls.push({ command, args })
    return command === 'plugin:pages|snapshot' ? observation : undefined
  })
})
afterEach(clearMocks)

describe('mobile relay page labels', () => {
  it('hands the words the driver draws to the plugin with a snapshot', async () => {
    await relay('page/snapshot', { labels: { reading: 'Agent is reading' } }, signal)
    expect(calls).toEqual([
      { command: 'plugin:pages|snapshot', args: { label: 'page-1', labels: { reading: 'Agent is reading' } } },
    ])
  })

  it('hands them to the plugin when picking starts, and still works without any', async () => {
    await relay('page/picker', { enabled: true, requestId: 'one', labels: { paragraph: 'Absatz' } }, signal)
    await relay('page/picker', { enabled: false, requestId: 'one' }, signal)
    await relay('page/snapshot', {}, signal)
    expect(calls).toEqual([
      {
        command: 'plugin:pages|set_picker',
        args: { label: 'page-1', enabled: true, requestId: 'one', labels: { paragraph: 'Absatz' } },
      },
      { command: 'plugin:pages|set_picker', args: { label: 'page-1', enabled: false, requestId: 'one' } },
      { command: 'plugin:pages|snapshot', args: { label: 'page-1' } },
    ])
  })

  it('refuses labels that are not short words before anything reaches the page', async () => {
    await expect(relay('page/snapshot', { labels: { reading: 'x'.repeat(65) } }, signal)).rejects.toThrow()
    await expect(
      relay('page/picker', { enabled: true, requestId: 'one', labels: { paragraph: 7 } }, signal),
    ).rejects.toThrow()
    expect(calls).toEqual([])
  })
})
