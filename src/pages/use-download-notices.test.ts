/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { afterEach, beforeEach, expect, it } from 'bun:test'
import { cleanup, renderHook } from '@testing-library/react'
import type { SidebarDownload } from '@/content-view/use-sidebar-webview'
import { subscribeToMobileSaves, type MobileSave } from '@/lib/download'
import { usePageStore } from './page-store'
import { useDownloadNotices } from './use-download-notices'

const fileUrl = 'https://example.com/report.pdf'
const download = (overrides: Partial<SidebarDownload> = {}): SidebarDownload => ({
  id: 1,
  url: fileUrl,
  name: 'report.pdf',
  saved: true,
  fromLoad: false,
  navigation: 1,
  ...overrides,
})

let saves: MobileSave[] = []
let unsubscribe = () => {}

beforeEach(() => {
  usePageStore.setState({ sessions: [], activeId: null })
  saves = []
  unsubscribe = subscribeToMobileSaves((save) => saves.push(save))
})
afterEach(() => {
  unsubscribe()
  cleanup()
})

const mount = (
  inline: boolean,
  downloads: SidebarDownload[],
  resetKey: unknown = 'view',
  platform: MobileSave['platform'] = 'ios',
) => {
  const id = usePageStore
    .getState()
    .ensure({ id: 'site', title: 'Site', source: { kind: 'url', url: fileUrl } }, { presentation: 'inline' })
  const session = usePageStore.getState().sessions.find((item) => item.id === id)!
  return {
    id,
    ...renderHook((props) => useDownloadNotices({ session, inline, platform, ...props }), {
      initialProps: { downloads, resetKey },
    }),
  }
}

it('tells an inline page where a saved file went, once however often the state is read', () => {
  const { rerender } = mount(true, [download()])
  expect(saves).toEqual([{ name: 'report.pdf', platform: 'ios' }])
  rerender({ downloads: [download()], resetKey: 'view' })
  expect(saves).toHaveLength(1)
  rerender({ downloads: [download(), download({ id: 2, name: 'report (1).pdf' })], resetKey: 'view' })
  expect(saves.map((save) => save.name)).toEqual(['report.pdf', 'report (1).pdf'])
})

it('leaves a panel tab to say so itself and a failed download to its banner', () => {
  mount(false, [download()])
  mount(true, [download({ id: 3, saved: false })])
  expect(saves).toEqual([])
})

it('remembers a page whose own address was a file, so a recreated view does not fetch it again', () => {
  const { id } = mount(false, [download({ fromLoad: true })])
  expect(usePageStore.getState().sessions.find((item) => item.id === id)?.downloadedUrl).toBe(fileUrl)
})

it('reports a recreated view, which numbers its downloads from 1 again', () => {
  const { rerender } = mount(true, [download()], 'first')
  rerender({ downloads: [download({ name: 'again.pdf' })], resetKey: 'second' })
  expect(saves.map((save) => save.name)).toEqual(['report.pdf', 'again.pdf'])
})
