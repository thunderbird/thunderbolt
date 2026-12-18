/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { beforeEach, expect, it } from 'bun:test'
import type { PageDefinition } from '@shared/page-protocol'
import { isOpenedByAgent, presentationAfterPick, returnChatArtifactsInline, usePageStore } from './page-store'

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

it('returns a picked chat artifact inline only when the destination is its own thread', () => {
  const id = usePageStore.getState().ensure(artifact('a'), { presentation: 'expanded' })
  const session = usePageStore.getState().sessions.find((item) => item.id === id)!

  expect(presentationAfterPick(session, '/chats/chat')).toBe('inline')
  expect(presentationAfterPick(session, '/chats/chat?projectId=1')).toBe('inline')
  expect(presentationAfterPick(session, '/chats/other')).toBe('sidebar')
  expect(presentationAfterPick(session, '/chats/new')).toBe('sidebar')
})

it('keeps any other page in the side panel after a pick', () => {
  usePageStore.getState().ensure(website, { presentation: 'expanded' })
  const session = usePageStore.getState().sessions[0]
  expect(presentationAfterPick(session, '/chats/chat')).toBe('sidebar')
})

it('knows a page an agent opened, and an artifact an agent produced, from one the user opened', () => {
  const store = usePageStore.getState()
  const byAgent = store.ensure({ ...website, id: 'agent-site' }, { openedBy: 'agent' })
  const byUser = store.ensure({ ...website, id: 'user-site' })
  const produced = store.ensure(artifact('produced'), { presentation: 'sidebar' })
  const sessions = new Map(usePageStore.getState().sessions.map((session) => [session.id, session]))
  expect(isOpenedByAgent(sessions.get(byAgent)!)).toBe(true)
  expect(isOpenedByAgent(sessions.get(byUser)!)).toBe(false)
  expect(isOpenedByAgent(sessions.get(produced)!)).toBe(true)
})

it('keeps who opened a page when it is asked for again', () => {
  const store = usePageStore.getState()
  const id = store.ensure({ ...website, id: 'again' })
  expect(store.ensure({ ...website, id: 'again' }, { openedBy: 'agent' })).toBe(id)
  expect(usePageStore.getState().sessions[0].openedBy).toBeUndefined()
})
