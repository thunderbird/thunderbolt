/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { afterAll, beforeAll, describe, expect, it } from 'bun:test'
import { setupTestDatabase, teardownTestDatabase } from '@/dal/test-utils'
import { getDb } from '@/db/database'
import { chatThreadsTable } from '@/db/tables'
import { buildDesktopChatLink, parseDesktopChatLink, resolveDesktopChatPath } from './desktop-chat-link'

beforeAll(setupTestDatabase)
afterAll(teardownTestDatabase)

const id = '0197a8a2-5a3c-7b6e-9f41-2d8c0a1e4b77'

describe('buildDesktopChatLink', () => {
  it('links a saved chat by id', () => {
    expect(buildDesktopChatLink(id)).toBe(`thunderbolt://chat/${id}`)
  })

  it('opens a new chat when there is no saved chat id', () => {
    expect(buildDesktopChatLink()).toBe('thunderbolt://chat/new')
    expect(buildDesktopChatLink(null)).toBe('thunderbolt://chat/new')
    expect(buildDesktopChatLink('not-a-uuid')).toBe('thunderbolt://chat/new')
  })
})

describe('parseDesktopChatLink', () => {
  it('returns the chat route for a valid id', () => {
    expect(parseDesktopChatLink(new URL(`thunderbolt://chat/${id}`))).toBe(`/chats/${id}`)
  })

  it('returns the new chat route', () => {
    expect(parseDesktopChatLink(new URL('thunderbolt://chat/new'))).toBe('/chats/new')
  })

  it('ignores the query string and fragment', () => {
    expect(parseDesktopChatLink(new URL(`thunderbolt://chat/${id}?next=/settings#x`))).toBe(`/chats/${id}`)
  })

  it.each(['abc', '../settings', '%2e%2e', `${id}x`, '1234'])('rejects the malformed id %s', (bad) => {
    expect(parseDesktopChatLink(new URL(`thunderbolt://chat/${bad}`))).toBeNull()
  })

  it.each([
    `thunderbolt://settings/${id}`,
    `thunderbolt://chat/${id}/extra`,
    'thunderbolt://chat',
    'thunderbolt://chat/',
    `thunderbolt://other/chat/${id}`,
    `https://chat/${id}`,
    `https://app.thunderbolt.io/chat/${id}`,
    `otherscheme://chat/${id}`,
  ])('rejects the wrong path or scheme %s', (link) => {
    expect(parseDesktopChatLink(new URL(link))).toBeNull()
  })
})

describe('resolveDesktopChatPath', () => {
  const savedId = '0197a8a2-5a3c-7b6e-9f41-2d8c0a1e4b11'
  const deletedId = '0197a8a2-5a3c-7b6e-9f41-2d8c0a1e4b22'

  it('keeps a chat saved on this device', async () => {
    await getDb().insert(chatThreadsTable).values({ id: savedId })
    expect(await resolveDesktopChatPath(getDb(), `/chats/${savedId}`)).toEqual({
      path: `/chats/${savedId}`,
      isNew: false,
    })
  })

  it('falls back to the new chat screen for an unknown chat', async () => {
    expect(await resolveDesktopChatPath(getDb(), '/chats/0197a8a2-5a3c-7b6e-9f41-2d8c0a1e4b33')).toEqual({
      path: '/chats/new',
      isNew: true,
    })
  })

  it('falls back to the new chat screen for a deleted chat', async () => {
    await getDb().insert(chatThreadsTable).values({ id: deletedId, deletedAt: '2026-11-11' })
    expect((await resolveDesktopChatPath(getDb(), `/chats/${deletedId}`)).path).toBe('/chats/new')
  })

  it('keeps the new chat route', async () => {
    expect(await resolveDesktopChatPath(getDb(), '/chats/new')).toEqual({ path: '/chats/new', isNew: true })
  })
})
