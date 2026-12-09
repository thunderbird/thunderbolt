/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { isRecord } from '@/lib/utils'
import { renameFileRefs } from '@/office/file-refs'
import { describe, expect, it } from 'bun:test'
import { v5 as uuidv5, v7 as uuidv7 } from 'uuid'
import {
  createBackupRekey,
  createChatCheck,
  createChatRekey,
  detectChatImport,
  ownedFileId,
  rekeyChat,
} from './chat-import'

/** How an archive copy rekeys: its files are stored under the copy's ids. */
const archive = { renameFiles: true }

const thread = { id: 'thread-1', title: 'Trip plan', projectId: 'project-1', acpSessionId: 'session-1' }
const messages = [
  { id: 'm1', chatThreadId: 'thread-1', parentId: null },
  { id: 'm2', chatThreadId: 'thread-1', parentId: 'm1' },
]

describe('detectChatImport', () => {
  it('recognises one thread with its own messages', () => {
    expect(detectChatImport({ chat_threads: [thread], chat_messages: messages }, undefined)).toEqual({
      title: 'Trip plan',
      messageCount: 2,
    })
  })

  it('ignores empty tables and accepts a thread without messages', () => {
    expect(detectChatImport({ chat_threads: [thread], tasks: [], settings: [] }, undefined)).toEqual({
      title: 'Trip plan',
      messageCount: 0,
    })
  })

  it('reports an untitled chat with a null title', () => {
    expect(detectChatImport({ chat_threads: [{ id: 'thread-1' }] }, undefined)?.title).toBeNull()
  })

  it('treats more than one thread as a full backup', () => {
    const tables = { chat_threads: [thread, { id: 'thread-2' }], chat_messages: messages }
    expect(detectChatImport(tables, undefined)).toBeNull()
    expect(detectChatImport(tables, 'chat')).toBeNull()
  })

  it('treats an unmarked file with rows in any other table as a full backup', () => {
    expect(detectChatImport({ chat_threads: [thread], tasks: [{ id: 'task-1' }] }, undefined)).toBeNull()
  })

  it('accepts other tables in a file marked as a chat', () => {
    expect(detectChatImport({ chat_threads: [thread], attachments: [{ id: 'file-1' }] }, 'chat')).toEqual({
      title: 'Trip plan',
      messageCount: 0,
    })
  })

  it('treats a message from another thread as a full backup', () => {
    const tables = { chat_threads: [thread], chat_messages: [...messages, { id: 'm3', chatThreadId: 'thread-2' }] }
    expect(detectChatImport(tables, 'chat')).toBeNull()
  })

  it('needs a thread with a string id', () => {
    expect(detectChatImport({ chat_messages: messages }, undefined)).toBeNull()
    expect(detectChatImport({ chat_threads: [{ title: 'No id' }] }, undefined)).toBeNull()
    expect(detectChatImport({ chat_threads: 'nope' }, undefined)).toBeNull()
  })
})

describe('rekeyChat', () => {
  const tables = { chat_threads: [thread], chat_messages: messages }
  const threadsOf = (rekeyed: Record<string, unknown>) => rekeyed.chat_threads as Array<Record<string, unknown>>
  const messagesOf = (rekeyed: Record<string, unknown>) => rekeyed.chat_messages as Array<Record<string, unknown>>

  it('derives each id from the owner and the original id', () => {
    // Pinned: a different id here means every re-import of an existing file would add a second copy.
    expect(threadsOf(rekeyChat(tables, 'user-b', archive))[0].id).toBe('96a10a0a-3e56-5931-8131-31c8e89f0dc7')
  })

  it('keeps the message tree under the new ids', () => {
    const rekeyed = rekeyChat(tables, 'user-b', archive)
    const [newThread] = threadsOf(rekeyed)
    const [first, second] = messagesOf(rekeyed)

    expect(first.id).not.toBe('m1')
    expect(first.chatThreadId).toBe(newThread.id)
    expect(second.chatThreadId).toBe(newThread.id)
    expect(first.parentId).toBeNull()
    expect(second.parentId).toBe(first.id)
  })

  it('keeps uuid v7 ids in their original order by time, and before messages written later', () => {
    const v7Ids = [
      '019a1b2c-3d4e-7000-8000-000000000001',
      '019a1b2c-3d4f-7001-9fff-ffffffffffff',
      '019a1b2c-3d50-7000-a123-456789abcdef',
      '019a1c00-0000-7abc-b000-000000000000',
    ]
    const v7Messages = v7Ids.map((id) => ({ id, chatThreadId: 'thread-1', parentId: null }))
    const rekeyedIds = () =>
      messagesOf(rekeyChat({ chat_threads: [thread], chat_messages: v7Messages }, 'user-b', archive)).map((message) =>
        String(message.id),
      )
    const newIds = rekeyedIds()

    expect(newIds).toEqual([...newIds].sort())
    expect(newIds.map((id, index) => id.slice(0, 14) === v7Ids[index].slice(0, 14))).toEqual([true, true, true, true])
    expect(newIds.some((id, index) => id === v7Ids[index])).toBe(false)
    expect(newIds.every((id) => /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(id))).toBe(
      true,
    )
    expect(rekeyedIds()).toEqual(newIds)
    // A message written after the import gets a uuid v7 from the current time, which sorts after all of these.
    expect(newIds.every((id) => id < '019b0000-0000-7000-8000-000000000000')).toBe(true)
  })

  it("keeps the order of the app's own uuid v7 ids made in the same millisecond", () => {
    const generated = Array.from({ length: 200 }, () => uuidv7())
    // A tight loop makes many ids per millisecond, which only the generator's counter orders.
    expect(new Set(generated.map((id) => id.slice(0, 13))).size).toBeLessThan(generated.length)
    const rows = generated.map((id) => ({ id, chatThreadId: 'thread-1', parentId: null }))
    const ids = messagesOf(rekeyChat({ chat_threads: [thread], chat_messages: rows }, 'user-b', archive)).map(
      (message) => String(message.id),
    )
    expect(ids).toEqual([...ids].sort())
    expect(new Set(ids).size).toBe(ids.length)
  })

  it("derives at least 48 bits and keeps the generator's counter", () => {
    const id = '019a1b2c-3d4e-7abc-8def-0123456789ab'
    const [message] = messagesOf(
      rekeyChat(
        { chat_threads: [thread], chat_messages: [{ id, chatThreadId: 't', parentId: null }] },
        'user-b',
        archive,
      ),
    )
    const newId = String(message.id)
    expect(newId.slice(0, 25)).toBe(id.slice(0, 25))
    expect(newId.slice(25)).not.toBe(id.slice(25))
  })

  it('derives different ids for different owners', () => {
    expect(threadsOf(rekeyChat(tables, 'user-b', archive))[0].id).not.toBe(
      threadsOf(rekeyChat(tables, 'user-c', archive))[0].id,
    )
  })

  it("drops the other account's project and ACP session and keeps everything else", () => {
    const [newThread] = threadsOf(rekeyChat(tables, 'user-b', archive))
    expect(newThread).toEqual({ ...thread, id: newThread.id, projectId: null, acpSessionId: null })
  })
})

/**
 * The whole-chat re-key as it was before rows were re-keyed one at a time, frozen here so the per-row mapper is proved
 * to give the same ids: a different id would make every re-import of an existing file add a second copy.
 */
const wholeChatRekey = (
  tables: { chat_threads: unknown[]; chat_messages: unknown[] },
  ownerKey: string,
  { renameFiles }: { renameFiles: boolean },
) => {
  const namespace = '067ecc91-ea3c-4250-9862-0630956daf59'
  const v7 = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
  const owned = (id: string) => {
    const derived = uuidv5(`${ownerKey}:${id}`, namespace)
    if (!v7.test(id)) {
      return derived
    }
    const shared = ((parseInt(id[25], 16) & 0b1100) | (parseInt(derived[25], 16) & 0b11)).toString(16)
    return `${id.slice(0, 25)}${shared}${derived.slice(26)}`
  }
  const rekey = (id: unknown) => (typeof id === 'string' ? owned(id) : id)
  return {
    chat_threads: tables.chat_threads
      .filter(isRecord)
      .map((thread) => ({ ...thread, id: rekey(thread.id), projectId: null, acpSessionId: null })),
    chat_messages: tables.chat_messages.filter(isRecord).map((message) => ({
      ...message,
      id: rekey(message.id),
      chatThreadId: rekey(message.chatThreadId),
      parentId: rekey(message.parentId),
      parts: renameFiles
        ? renameFileRefs(message.parts, (id) => uuidv5(`${ownerKey}:file:${id}`, namespace))
        : message.parts,
    })),
  }
}

describe('createChatRekey', () => {
  it('re-keys rows one at a time exactly as the whole chat was re-keyed', () => {
    const fileRef = '0f8fad5b-d9cb-469f-a165-70867728950e'
    const officeRef = '7c9e6679-7425-40de-944b-e07fc1f90ae7'
    const ids = Array.from({ length: 6 }, (_, seq) =>
      seq % 2 === 0 ? uuidv7({ msecs: 1_760_000_000_000, seq: seq + 1 }) : `plain-${seq}`,
    )
    const tables = {
      chat_threads: [{ ...thread, id: uuidv7({ msecs: 1_760_000_000_000, seq: 0 }) }],
      chat_messages: ids.map((id, seq) => ({
        id,
        chatThreadId: 'thread-1',
        // uuid v7 and plain parents alike.
        parentId: seq === 0 ? null : ids[seq - 1],
        role: 'assistant',
        parts: [
          { type: 'text', text: 'hi' },
          {
            type: 'data-attachment',
            data: { localFileId: fileRef, filename: 'a.txt', mimeType: 'text/plain', size: 1 },
          },
          {
            type: 'tool-run_office_script',
            state: 'output-available',
            output: {
              ok: true,
              logs: '',
              files: [{ id: officeRef, filename: 'b.docx', mimeType: 'x', size: 1, edited: false, savedAs: 'b.docx' }],
            },
          },
        ],
      })),
    }
    for (const options of [{ renameFiles: true }, { renameFiles: false }]) {
      const rekey = createChatRekey('user-b', options)
      const streamed = {
        chat_threads: tables.chat_threads.map(rekey.thread),
        chat_messages: tables.chat_messages.map(rekey.message),
      }
      expect(JSON.stringify(streamed)).toBe(JSON.stringify(wholeChatRekey(tables, 'user-b', options)))
      expect(JSON.stringify(rekeyChat(tables, 'user-b', options))).toBe(JSON.stringify(streamed))
    }
  })
})

describe('createChatCheck', () => {
  it('finds the one chat in any table order, holding no rows', () => {
    const check = createChatCheck()
    messages.forEach((message) => check.add('chat_messages', message))
    check.add('chat_threads', thread)
    expect(check.result()).toEqual({ title: 'Trip plan', messageCount: 2 })
  })

  it('refuses a second thread, a message of another thread, or a message that is not a row', () => {
    const twoThreads = createChatCheck()
    twoThreads.add('chat_threads', thread)
    twoThreads.add('chat_threads', { id: 'thread-2' })
    expect(twoThreads.result()).toBeNull()

    const otherThread = createChatCheck()
    otherThread.add('chat_threads', thread)
    otherThread.add('chat_messages', { id: 'm3', chatThreadId: 'thread-2' })
    expect(otherThread.result()).toBeNull()

    const notARow = createChatCheck()
    notARow.add('chat_threads', thread)
    notARow.add('chat_messages', 'nope')
    expect(notARow.result()).toBeNull()
  })
})

describe('ownedFileId', () => {
  const fileId = '0f8fad5b-d9cb-469f-a165-70867728950e'

  it('is stable per owner, differs between owners, and never equals a message id from the same source', () => {
    expect(ownedFileId('user-1', fileId)).toBe(ownedFileId('user-1', fileId))
    expect(ownedFileId('user-2', fileId)).not.toBe(ownedFileId('user-1', fileId))
    const [message] = rekeyChat(
      { chat_threads: [thread], chat_messages: [{ ...messages[0], id: fileId }] },
      'user-1',
      archive,
    ).chat_messages as Array<{ id: string }>
    expect(ownedFileId('user-1', fileId)).not.toBe(message.id)
  })

  it('moves a copied message attachment and office file references to the owned ids', () => {
    const officeId = '7c9e6679-7425-40de-944b-e07fc1f90ae7'
    const parts = [
      { type: 'data-attachment', data: { localFileId: fileId, filename: 'a.txt', mimeType: 'text/plain', size: 1 } },
      {
        type: 'tool-run_office_script',
        state: 'output-available',
        output: {
          ok: true,
          logs: '',
          files: [{ id: officeId, filename: 'b.docx', mimeType: 'x', size: 1, edited: false, savedAs: 'b.docx' }],
        },
      },
    ]
    const [message] = rekeyChat(
      { chat_threads: [thread], chat_messages: [{ ...messages[0], parts }] },
      'user-1',
      archive,
    ).chat_messages as Array<{
      parts: Array<{ data?: { localFileId: string }; output?: { files: Array<{ id: string }> } }>
    }>
    expect(message.parts[0].data?.localFileId).toBe(ownedFileId('user-1', fileId))
    expect(message.parts[1].output?.files[0].id).toBe(ownedFileId('user-1', officeId))
  })

  it('keeps the references of a JSON chat, which carries no files to store under new ids', () => {
    const parts = [
      { type: 'data-attachment', data: { localFileId: fileId, filename: 'a.txt', mimeType: 'text/plain', size: 1 } },
    ]
    const [message] = rekeyChat({ chat_threads: [thread], chat_messages: [{ ...messages[0], parts }] }, 'user-1', {
      renameFiles: false,
    }).chat_messages as Array<{ parts: Array<{ data: { localFileId: string } }> }>
    expect(message.parts[0].data.localFileId).toBe(fileId)
  })
})

describe('id derivation of a copied chat', () => {
  const owned = (id: string) =>
    (rekeyChat({ chat_threads: [{ id }], chat_messages: [] }, 'owner', archive).chat_threads[0] as { id: string }).id

  it('keeps only the timestamp of a uuid v7 and stays a valid uuid v7', () => {
    const source = uuidv7()
    const id = owned(source)
    expect(id.slice(0, 14)).toBe(source.slice(0, 14))
    expect(id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/)
  })

  it('keeps the timestamp, version and 32 counter bits and derives the rest', () => {
    const source = uuidv7()
    const id = owned(source)
    // Characters 0-24 are kept whole; character 25 keeps its high 2 (counter) bits and takes its low 2 from the derivation.
    expect(id.slice(0, 25)).toBe(source.slice(0, 25))
    expect(parseInt(id[25], 16) & 0b1100).toBe(parseInt(source[25], 16) & 0b1100)
    // 2^-40 odds of a false failure.
    expect(id.slice(26)).not.toBe(source.slice(26))
    expect(owned(`${source.slice(0, 26)}0000000000`)).not.toBe(owned(`${source.slice(0, 26)}0000000001`))
  })

  it('merges the shared char of a fixed id from its own high bits and the derived low bits', () => {
    const source = '0190a1b2-c3d4-7e5f-9a6b-7fffffffffff'
    const id = owned(source)
    expect(id.slice(0, 25)).toBe(source.slice(0, 25))
    expect(parseInt(id[25], 16) & 0b1100).toBe(0b1100)
    expect(id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/)
  })
})

describe('createBackupRekey', () => {
  const rekey = createBackupRekey('user-b', { renameFiles: false })
  const expectDerived = (id: string) => expect(createChatRekey('user-b', { renameFiles: false }).thread({ id }).id)

  it('gives threads, messages, projects and triggers ids of their own, deterministically', () => {
    const again = createBackupRekey('user-b', { renameFiles: false })
    expect(rekey.projects({ id: 'p1' }).id).not.toBe('p1')
    expect(rekey.projects({ id: 'p1' }).id).toBe(again.projects({ id: 'p1' }).id)
    expect(rekey.triggers({ id: 't1' }).id).not.toBe('t1')
    expect(createBackupRekey('user-c', { renameFiles: false }).triggers({ id: 't1' }).id).not.toBe(
      rekey.triggers({ id: 't1' }).id,
    )
    expectDerived('thread-1').toBe(rekey.chat_threads({ id: 'thread-1' }).id)
  })

  it('follows a thread into its project, keeps null, and drops the ACP session', () => {
    const projectId = rekey.projects({ id: 'p1' }).id
    expect(rekey.chat_threads({ id: 'thread-1', projectId: 'p1', acpSessionId: 's' })).toMatchObject({
      projectId,
      acpSessionId: null,
    })
    expect(rekey.chat_threads({ id: 'thread-2', projectId: null }).projectId).toBeNull()
  })

  it('keeps the references that point at tables which keep their ids', () => {
    expect(rekey.triggers({ id: 't1', promptId: 'prompt-1' }).promptId).toBe('prompt-1')
    expect(rekey.chat_threads({ id: 'thread-1', triggeredBy: 'prompt-1', agentId: 'agent-1' })).toMatchObject({
      triggeredBy: 'prompt-1',
      agentId: 'agent-1',
    })
  })

  it('leaves other tables without a mapper', () => {
    expect(Object.keys(rekey).sort()).toEqual(['chat_messages', 'chat_threads', 'projects', 'triggers'])
  })
})
