/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { afterAll, afterEach, beforeEach, expect, it, mock, spyOn } from 'bun:test'
import { act, cleanup, render } from '@testing-library/react'
import { mobilePage } from './adapters/mobile-page'
import { pageController } from './page-controller'
import { MobilePageHost } from './mobile-page-host'
import * as presentation from './page-presentation'
import { usePageStore } from './page-store'
import { getClock } from '@/testing-library'

const capabilities = spyOn(mobilePage, 'capabilities')
const createArtifact = spyOn(mobilePage, 'createArtifact')
const create = spyOn(mobilePage, 'create')
const state = spyOn(mobilePage, 'state')
const present = spyOn(mobilePage, 'present')
const setInlineLinks = spyOn(mobilePage, 'setInlineLinks')
const nativeAct = spyOn(mobilePage, 'act')
const nativeSnapshot = spyOn(mobilePage, 'snapshot')
// No layout exists in the test DOM, so a slot never becomes visible; the action tests are about the input path.
const waitForPresentation = spyOn(presentation, 'waitForPagePresentation')

beforeEach(() => {
  usePageStore.setState({ sessions: [], activeId: null })
  capabilities.mockReset()
  createArtifact.mockReset()
  create.mockReset()
  state.mockReset()
  present.mockReset()
  setInlineLinks.mockReset()
  nativeAct.mockReset()
  nativeSnapshot.mockReset()
  waitForPresentation.mockResolvedValue(undefined)
  // The host listens for new-tab events through Tauri's event plugin, which needs its internals to exist.
  Reflect.set(window, '__TAURI_INTERNALS__', {
    transformCallback: () => 1,
    invoke: async () => 1,
    unregisterCallback: () => {},
  })
  Reflect.set(window, '__TAURI_EVENT_PLUGIN_INTERNALS__', { unregisterListener: () => {} })
})
afterAll(() => waitForPresentation.mockRestore())
afterEach(() => {
  cleanup()
  usePageStore.setState({ sessions: [], activeId: null })
})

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

const observation = {
  documentId: 'doc1',
  url: 'https://example.com/',
  title: 'Example',
  text: 'Hello',
  elements: [],
  viewport: { width: 400, height: 800, scrollX: 0, scrollY: 0 },
}

/** Page waits use timers, which the test clock freezes: advance it until the operation settles. */
const drive = async <T,>(operation: Promise<T>): Promise<T> => {
  let done = false
  const result = operation.finally(() => {
    done = true
  })
  result.catch(() => {})
  while (!done) {
    await act(async () => {
      await getClock().tickAsync(100)
    })
  }
  return result
}

const mountActing = async (source: 'url' | 'artifact') => {
  arrange()
  nativeAct.mockResolvedValue(undefined)
  nativeSnapshot.mockResolvedValue(observation)
  createArtifact.mockResolvedValue(undefined)
  const id = usePageStore
    .getState()
    .ensure(
      source === 'url'
        ? { id: 'u', title: 'Example', source: { kind: 'url', url: 'https://example.com' } }
        : { id: 'a', title: 'Counter', source: { kind: 'html', html: '<p>hi</p>' } },
      { presentation: 'sidebar' },
    )
  const session = usePageStore.getState().sessions.find((item) => item.id === id)!
  render(
    <MobilePageHost
      session={session}
      visible
      artifact={source === 'artifact' ? '<p>wrapped</p>' : null}
      onUnavailable={() => {}}
    />,
  )
  return { id, adapter: await drive(pageController.adapter(id)) }
}

it('advertises synthetic input for a website and relays structured actions to plugin:pages|act', async () => {
  const { id, adapter } = await mountActing('url')
  expect(adapter.capabilities).toMatchObject({ pointerInput: 'synthetic', keyboardInput: 'synthetic' })

  const result = await drive(pageController.act(id, { type: 'click', ref: 'doc1:1' }))

  expect(nativeAct).toHaveBeenCalledWith(expect.stringMatching(/^page-/), { type: 'click', ref: 'doc1:1' })
  expect(result).toMatchObject({ documentId: 'doc1', capabilities: { pointerInput: 'synthetic' } })
})

it('does not dispatch an action once the turn was stopped', async () => {
  const { id } = await mountActing('url')
  const stop = new AbortController()
  stop.abort(new Error('Stopped'))
  await expect(drive(pageController.act(id, { type: 'key', key: 'Enter' }, { signal: stop.signal }))).rejects.toThrow(
    'Stopped',
  )
  expect(nativeAct).not.toHaveBeenCalled()
})

it('keeps artifacts input-free so the controller refuses actions before the native call', async () => {
  const { id, adapter } = await mountActing('artifact')
  expect(adapter.capabilities).toMatchObject({ pointerInput: 'none', keyboardInput: 'none', navigate: false })
  await expect(drive(pageController.act(id, { type: 'click', x: 1, y: 1 }))).rejects.toThrow('does not support')
  expect(nativeAct).not.toHaveBeenCalled()
})
