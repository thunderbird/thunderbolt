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

beforeEach(() => {
  usePageStore.setState({ sessions: [], activeId: null })
  capabilities.mockReset()
  createArtifact.mockReset()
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
