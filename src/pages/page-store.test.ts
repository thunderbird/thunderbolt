/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { beforeEach, expect, it } from 'bun:test'
import type { PageDefinition } from '@shared/page-protocol'
import { returnChatArtifactsInline, returnPageToChat, usePageStore } from './page-store'

const artifact = (id: string): PageDefinition => ({
  id,
  title: id,
  source: { kind: 'html', html: '<p>hi</p>', artifact: { toolCallId: id, chatThreadId: 'chat' } },
})
const website: PageDefinition = { id: 'site', title: 'Site', source: { kind: 'url', url: 'https://example.com' } }

beforeEach(() => usePageStore.setState({ sessions: [], activeId: null }))

it('sends chat artifacts in the side panel back to the thread and leaves other pages alone', () => {
  const store = usePageStore.getState()
  const artifactId = store.ensure(artifact('a'), { presentation: 'sidebar' })
  const siteId = store.ensure(website)

  returnChatArtifactsInline()

  const byId = new Map(usePageStore.getState().sessions.map((session) => [session.id, session]))
  expect(byId.get(artifactId)?.presentation).toBe('inline')
  expect(byId.get(siteId)?.presentation).toBe('sidebar')
  expect(usePageStore.getState().activeId).toBe(siteId)
})

it('keeps the session, and so its live document, when the artifact goes back inline', () => {
  const id = usePageStore.getState().ensure(artifact('a'), { presentation: 'sidebar' })
  usePageStore.getState().update(id, { painted: true, height: 480 })

  returnChatArtifactsInline()

  expect(usePageStore.getState().sessions).toEqual([
    expect.objectContaining({ id, presentation: 'inline', painted: true, height: 480 }),
  ])
})

it('does not move an artifact that is expanded', () => {
  const id = usePageStore.getState().ensure(artifact('a'), { presentation: 'expanded' })
  returnChatArtifactsInline()
  expect(usePageStore.getState().sessions.find((session) => session.id === id)?.presentation).toBe('expanded')
})

it('returns an expanded chat artifact to its message, and any other expanded page to the side panel', () => {
  const artifactId = usePageStore.getState().ensure(artifact('a'), { presentation: 'expanded' })
  const siteId = usePageStore.getState().ensure(website, { presentation: 'expanded' })

  returnPageToChat(artifactId)
  returnPageToChat(siteId)

  const byId = new Map(usePageStore.getState().sessions.map((session) => [session.id, session]))
  expect(byId.get(artifactId)?.presentation).toBe('inline')
  expect(byId.get(siteId)?.presentation).toBe('sidebar')
})

it('ignores a page that is no longer in the store when returning to chat', () => {
  returnPageToChat('missing')
  expect(usePageStore.getState().sessions).toEqual([])
})
