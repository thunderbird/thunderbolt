/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { afterEach, beforeEach, expect, it, mock, spyOn } from 'bun:test'
import { act, cleanup, render } from '@testing-library/react'
import { mobilePage } from './adapters/mobile-page'
import { MobilePageHost } from './mobile-page-host'
import { usePageStore } from './page-store'

const capabilities = spyOn(mobilePage, 'capabilities')
const createArtifact = spyOn(mobilePage, 'createArtifact')
const create = spyOn(mobilePage, 'create')
const state = spyOn(mobilePage, 'state')
const present = spyOn(mobilePage, 'present')
const setInlineLinks = spyOn(mobilePage, 'setInlineLinks')

beforeEach(() => {
  usePageStore.setState({ sessions: [], activeId: null })
  capabilities.mockReset()
  createArtifact.mockReset()
  create.mockReset()
  state.mockReset()
  present.mockReset()
  setInlineLinks.mockReset()
  // The host listens for new-tab events through Tauri's event plugin, which needs its internals to exist.
  Reflect.set(window, '__TAURI_INTERNALS__', {
    transformCallback: () => 1,
    invoke: async () => 1,
    unregisterCallback: () => {},
  })
  Reflect.set(window, '__TAURI_EVENT_PLUGIN_INTERNALS__', { unregisterListener: () => {} })
})
afterEach(cleanup)

const mountArtifact = (onUnavailable: () => void) => {
  const id = usePageStore
    .getState()
    .ensure({ id: 'a', title: 'Counter', source: { kind: 'html', html: '<p>hi</p>' } }, { presentation: 'sidebar' })
  const session = usePageStore.getState().sessions.find((item) => item.id === id)!
  return render(<MobilePageHost session={session} visible artifact="<p>wrapped</p>" onUnavailable={onUnavailable} />)
}

it('hands an artifact to the iframe when the System WebView has no isolated profiles, and creates no native view', async () => {
  capabilities.mockResolvedValue({ available: false } as Awaited<ReturnType<typeof mobilePage.capabilities>>)
  const onUnavailable = mock(() => {})

  mountArtifact(onUnavailable)
  await act(async () => {
    await Promise.resolve()
    await Promise.resolve()
  })

  expect(onUnavailable).toHaveBeenCalledTimes(1)
  expect(createArtifact).not.toHaveBeenCalled()
  expect(usePageStore.getState().sessions[0].error).toBeNull()
})

const mountWebsite = (presentation: 'inline' | 'sidebar') => {
  const id = usePageStore
    .getState()
    .ensure({ id: 'w', title: 'Example', source: { kind: 'url', url: 'https://example.com' } }, { presentation })
  const session = usePageStore.getState().sessions.find((item) => item.id === id)!
  return render(<MobilePageHost session={session} visible artifact={null} onUnavailable={() => {}} />)
}

const settle = () =>
  act(async () => {
    for (let turn = 0; turn < 10; turn++) {
      await Promise.resolve()
    }
  })

const arrange = () => {
  capabilities.mockResolvedValue({ available: true } as Awaited<ReturnType<typeof mobilePage.capabilities>>)
  create.mockResolvedValue(undefined)
  present.mockResolvedValue(undefined)
  setInlineLinks.mockResolvedValue(undefined)
  state.mockResolvedValue({
    url: 'https://example.com/',
    title: '',
    isLoading: false,
    canGoBack: false,
    canGoForward: false,
    faviconUrls: [],
    downloadBlocked: false,
    error: null,
  } as Awaited<ReturnType<typeof mobilePage.state>>)
}

it('tells the native view of an inline website to open its links in the browser panel', async () => {
  arrange()
  mountWebsite('inline')
  await settle()

  expect(setInlineLinks).toHaveBeenCalledWith(expect.stringMatching(/^page-/), true)
})

it('leaves links in a panel tab to the tab itself', async () => {
  arrange()
  mountWebsite('sidebar')
  await settle()

  expect(setInlineLinks).toHaveBeenCalledWith(expect.stringMatching(/^page-/), false)
})
