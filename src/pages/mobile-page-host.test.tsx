/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { afterAll, afterEach, beforeEach, expect, it, mock, spyOn } from 'bun:test'
import * as tauriEvent from '@tauri-apps/api/event'
import { act, cleanup, render } from '@testing-library/react'
import { mobilePage } from './adapters/mobile-page'
import * as presentation from './page-presentation'
import { pageController } from './page-controller'
import { MobilePageHost } from './mobile-page-host'
import { usePageStore } from './page-store'
import { getClock } from '@/testing-library'

const capabilities = spyOn(mobilePage, 'capabilities')
const createArtifact = spyOn(mobilePage, 'createArtifact')
const create = spyOn(mobilePage, 'create')
const present = spyOn(mobilePage, 'present')
const close = spyOn(mobilePage, 'close')
const state = spyOn(mobilePage, 'state')
const snapshot = spyOn(mobilePage, 'snapshot')
const actNative = spyOn(mobilePage, 'act')
const listenSpy = spyOn(tauriEvent, 'listen')
// No layout exists in the test DOM, so the slot never becomes visible; these tests are about the action path.
const waitForPresentation = spyOn(presentation, 'waitForPagePresentation')

beforeEach(() => {
  usePageStore.setState({ sessions: [], activeId: null })
  capabilities.mockReset()
  createArtifact.mockReset()
  actNative.mockReset()
  waitForPresentation.mockResolvedValue(undefined)
})
afterAll(() => {
  capabilities.mockRestore()
  createArtifact.mockRestore()
  waitForPresentation.mockRestore()
  for (const spy of [create, present, close, state, snapshot, actNative, listenSpy]) {
    spy.mockRestore()
  }
})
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

const observation = {
  documentId: 'doc1',
  url: 'https://example.com/',
  title: 'Example',
  text: 'Hello',
  elements: [],
  viewport: { width: 400, height: 800, scrollX: 0, scrollY: 0 },
}

/** Page waits use timers, which the test clock freezes: advance it until the operation settles. */
const settle = async <T,>(operation: Promise<T>): Promise<T> => {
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

/** Fake the native plugin by spying on the bridge, so the real adapter and controller run and each call is recorded. */
const mountNative = async (source: 'url' | 'artifact') => {
  capabilities.mockResolvedValue({ available: true, nativeInput: false, screenshot: false, isolatedSession: true })
  createArtifact.mockResolvedValue(undefined)
  listenSpy.mockResolvedValue(() => {})
  create.mockResolvedValue(undefined)
  present.mockResolvedValue(undefined)
  close.mockResolvedValue(undefined)
  actNative.mockResolvedValue(undefined)
  snapshot.mockResolvedValue(observation)
  state.mockResolvedValue({
    url: observation.url,
    title: 'Example',
    isLoading: false,
    canGoBack: false,
    canGoForward: false,
    faviconUrls: [],
  })
  const id = usePageStore
    .getState()
    .ensure(
      source === 'url'
        ? { id: 'u', title: 'Example', source: { kind: 'url', url: 'https://example.com/' } }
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
  await settle(pageController.adapter(id))
  return { id }
}

it('advertises synthetic input for a website and sends structured actions through plugin:pages|act', async () => {
  const { id } = await mountNative('url')
  const adapter = await pageController.adapter(id)
  expect(adapter.capabilities).toMatchObject({ pointerInput: 'synthetic', keyboardInput: 'synthetic' })

  const result = await settle(pageController.act(id, { type: 'click', ref: 'doc1:1' }))

  expect(actNative).toHaveBeenCalledWith(expect.stringMatching(/^page-/), { type: 'click', ref: 'doc1:1' })
  expect(result).toMatchObject({ documentId: 'doc1', capabilities: { pointerInput: 'synthetic' } })
})

it('does not dispatch an action once the turn was stopped', async () => {
  const { id } = await mountNative('url')
  const stop = new AbortController()
  stop.abort(new Error('Stopped'))
  await expect(settle(pageController.act(id, { type: 'key', key: 'Enter' }, { signal: stop.signal }))).rejects.toThrow(
    'Stopped',
  )
  expect(actNative).not.toHaveBeenCalled()
})

it('keeps artifacts input-free so the controller refuses actions before the native call', async () => {
  const { id } = await mountNative('artifact')
  const adapter = await pageController.adapter(id)
  expect(adapter.capabilities).toMatchObject({ pointerInput: 'none', keyboardInput: 'none', navigate: false })
  await expect(settle(pageController.act(id, { type: 'click', x: 1, y: 1 }))).rejects.toThrow('does not support')
  expect(actNative).not.toHaveBeenCalled()
})
