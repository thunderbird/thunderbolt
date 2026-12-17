/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import 'fake-indexeddb/auto'
import { resetTestDatabase, setupTestDatabase, teardownTestDatabase } from '@/dal/test-utils'
import { getDb } from '@/db/database'
import { chatMessagesTable, chatThreadsTable, projectsTable } from '@/db/tables'
import { linkPreviewDatabaseName } from '@/lib/local-data-owner'
import { deleteIndexedDbDatabase } from '@/lib/platform'
import { writePreviewValue } from '@/widgets/link-preview/preview-cache'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, spyOn } from 'bun:test'
import { clearMocks, mockIPC } from '@tauri-apps/api/mocks'
import * as platform from '@/lib/platform'
import { eq } from 'drizzle-orm'
import { v7 as uuidv7 } from 'uuid'
import { deleteChat, deleteNonProjectChats } from './delete-chats'

const page = { title: 'Example', summary: null, siteName: null, previewImageUrl: null }

/** The message ids a cached page record lists, read straight from IndexedDB, or undefined when it is gone. */
const cachedFor = async (url: string): Promise<string[] | undefined> => {
  const request = indexedDB.open(linkPreviewDatabaseName())
  const db = await new Promise<IDBDatabase>((resolve, reject) => {
    request.onsuccess = () => resolve(request.result)
    request.onerror = () => reject(request.error)
  })
  const record = await new Promise<{ messageIds: string[] } | undefined>((resolve) => {
    const get = db.transaction('pages').objectStore('pages').get(url)
    get.onsuccess = () => resolve(get.result)
  })
  db.close()
  return record?.messageIds
}

/** A chat with one message whose link preview is cached on this device. */
const chatWithCachedPreview = async (url: string, projectId: string | null = null) => {
  const threadId = uuidv7()
  const messageId = uuidv7()
  await getDb().insert(chatThreadsTable).values({ id: threadId, title: 'Chat', isEncrypted: 0, projectId })
  await getDb()
    .insert(chatMessagesTable)
    .values({ id: messageId, chatThreadId: threadId, role: 'assistant', content: url })
  await writePreviewValue('pages', url, messageId, page)
  return { threadId, messageId }
}

beforeAll(async () => {
  await setupTestDatabase()
})

afterAll(async () => {
  await teardownTestDatabase()
})

let profileClears: unknown[] = []
const desktopSpy = () => spyOn(platform, 'isTauriDesktop').mockReturnValue(true)
let desktop: ReturnType<typeof desktopSpy>

beforeEach(async () => {
  await resetTestDatabase()
  await deleteIndexedDbDatabase(linkPreviewDatabaseName())
  profileClears = []
  desktop = desktopSpy()
  mockIPC((command, args) => {
    if (command === 'browser_clear_profile') {
      profileClears.push((args as { profile: string }).profile)
    }
  })
})

afterEach(() => {
  desktop.mockRestore()
  clearMocks()
})

describe('deleteChat', () => {
  it('soft-deletes the chat and clears its cached link previews', async () => {
    const { threadId } = await chatWithCachedPreview('https://example.com/a')
    const kept = await chatWithCachedPreview('https://example.com/b')

    await deleteChat(getDb(), threadId)

    const [thread] = await getDb().select().from(chatThreadsTable).where(eq(chatThreadsTable.id, threadId))
    expect(thread?.deletedAt).not.toBeNull()
    expect(await cachedFor('https://example.com/a')).toBeUndefined()
    expect(await cachedFor('https://example.com/b')).toEqual([kept.messageId])
  })

  it("clears the chat's browser profile", async () => {
    const { threadId } = await chatWithCachedPreview('https://example.com/a')

    await deleteChat(getDb(), threadId)

    expect(profileClears).toEqual([threadId])
  })
})

describe('deleteNonProjectChats', () => {
  it('clears the cached previews of every chat outside a project, and keeps project chats', async () => {
    const projectId = uuidv7()
    await getDb().insert(projectsTable).values({ id: projectId, name: 'Project' })
    await chatWithCachedPreview('https://example.com/loose')
    const inProject = await chatWithCachedPreview('https://example.com/project', projectId)

    await deleteNonProjectChats(getDb())

    expect(await cachedFor('https://example.com/loose')).toBeUndefined()
    expect(await cachedFor('https://example.com/project')).toEqual([inProject.messageId])
  })

  it('clears the browser profile of each deleted chat, not of project chats', async () => {
    const projectId = uuidv7()
    await getDb().insert(projectsTable).values({ id: projectId, name: 'Project' })
    const loose = await chatWithCachedPreview('https://example.com/loose')
    await chatWithCachedPreview('https://example.com/project', projectId)

    await deleteNonProjectChats(getDb())

    expect(profileClears).toEqual([loose.threadId])
  })
})
