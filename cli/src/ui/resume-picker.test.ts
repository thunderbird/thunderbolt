/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { afterAll, afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { existsSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Context } from '@earendil-works/pi-ai'
import {
  fauxAssistantMessage,
  fauxProvider,
  fauxToolCall,
  type FauxResponseStep,
} from '@earendil-works/pi-ai/providers/faux'
import { getChatMessages } from '../../../shared/sync/dal/chat-messages.ts'
import { createChatThread, getAllChatThreads } from '../../../shared/sync/dal/chat-threads.ts'
import { chatMessagesTable, chatThreadsTable } from '../../../shared/sync/tables.ts'
import { createHarnessRuntime } from '../agent/harness.ts'
import { sharedTestHome } from '../db/test-home.ts'
import { openLocalDatabase, type LocalDatabase } from '../db/open.ts'
import { createSessionRecorder, type SessionRecorder } from '../db/session-recorder.ts'
import { noopBindingLifecycle, type HarnessRuntime, type ProviderManagerItem } from '../provider-runtime/types.ts'
import { createResumeHandler, relativeTimeFromId } from './resume-picker.ts'

const vendoredSqlite = join(import.meta.dir, '../../vendor/libsqlite3.dylib')
const missingVendoredSqlite = process.platform === 'darwin' && !existsSync(vendoredSqlite)

const hour = 3_600_000
const now = Date.now()
const idAt = (msAgo: number): string => Bun.randomUUIDv7('hex', now - msAgo)

describe('relativeTimeFromId', () => {
  it('names the nearest whole unit', () => {
    expect(relativeTimeFromId(idAt(3 * hour), now)).toBe('3 hours ago')
    expect(relativeTimeFromId(idAt(24 * hour), now)).toBe('yesterday')
    expect(relativeTimeFromId(idAt(5 * 24 * hour), now)).toBe('5 days ago')
    expect(relativeTimeFromId(idAt(1000), now)).toBe('this minute')
  })
})

let database: LocalDatabase | undefined
let cwd: string
const runtimes: HarnessRuntime[] = []
const recorders: SessionRecorder[] = []

afterAll(async () => {
  await rm(sharedTestHome, { recursive: true, force: true })
})
beforeEach(async () => {
  cwd = await mkdtemp(join(tmpdir(), 'thunderbolt-resume-cwd-'))
})
afterEach(async () => {
  await Promise.all(runtimes.splice(0).map((runtime) => runtime.dispose()))
  await Promise.all(recorders.splice(0).map((recorder) => recorder.close()))
  if (database) {
    await database.db.delete(chatMessagesTable)
    await database.db.delete(chatThreadsTable)
    await database.close()
  }
  database = undefined
  await rm(cwd, { recursive: true, force: true })
})

const openDatabase = async (): Promise<LocalDatabase> => {
  database = await openLocalDatabase({ home: sharedTestHome })
  return database
}

const addThread = async (title: string, threadCwd: string | null, msAgo: number): Promise<string> => {
  const id = idAt(msAgo)
  await createChatThread(database!.db, {
    id,
    title,
    cwd: threadCwd,
    agentId: null,
    isEncrypted: 0,
    contextSize: null,
    triggeredBy: null,
    wasTriggeredByAutomation: 0,
  })
  return id
}

type FakeIO = {
  readonly io: {
    choose: (title: string, items: readonly ProviderManagerItem[]) => Promise<string | null>
    write: (text: string) => void
  }
  readonly listed: ProviderManagerItem[][]
  readonly output: string[]
}

/** An IO whose picker answers with `pick(items)`. */
const fakeIO = (pick: (items: readonly ProviderManagerItem[]) => string | null = () => null): FakeIO => {
  const listed: ProviderManagerItem[][] = []
  const output: string[] = []
  return {
    listed,
    output,
    io: {
      choose: async (_title, items) => {
        listed.push([...items])
        return pick(items)
      },
      write: (text) => output.push(text),
    },
  }
}

const idleHarness = (): Pick<HarnessRuntime, 'subscribe' | 'loadHistory'> => ({
  subscribe: () => () => {},
  loadHistory: async () => {},
})

const recorderStub = (): SessionRecorder => ({ threadId: () => null, switchTo: () => {}, flush: async () => {}, close: async () => {} })

describe.skipIf(missingVendoredSqlite)('createResumeHandler listing', () => {
  it('lists only this folder newest first, with the title and a relative time', async () => {
    const { db } = await openDatabase()
    await addThread('older here', cwd, 5 * hour)
    await addThread('elsewhere', '/some/other/folder', 2 * hour)
    await addThread('newer here', cwd, hour)
    const fake = fakeIO()

    const resume = createResumeHandler({ target: { db, recorder: recorderStub() }, harness: idleHarness(), cwd })
    expect(await resume(undefined, fake.io)).toEqual({ kind: 'handled' })

    expect(fake.listed[0].map(({ label }) => label)).toEqual(['newer here', 'older here'])
    expect(fake.listed[0].map(({ description }) => description)).toEqual(['1 hour ago', '5 hours ago'])
  })

  it('--all lists every chat, including an app chat with no folder, and marks other folders', async () => {
    const { db } = await openDatabase()
    await addThread('here', cwd, 3 * hour)
    await addThread('elsewhere', '/some/other/folder', 2 * hour)
    await addThread('from the app', null, hour)
    const fake = fakeIO()

    const resume = createResumeHandler({ target: { db, recorder: recorderStub() }, harness: idleHarness(), cwd })
    await resume('--all', fake.io)

    expect(fake.listed[0].map(({ label }) => label)).toEqual(['from the app', 'elsewhere', 'here'])
    expect(fake.listed[0].map(({ description }) => description)).toEqual([
      '1 hour ago',
      '2 hours ago · /some/other/folder',
      '3 hours ago',
    ])
  })

  it('says so when there is nothing to resume, without opening the picker', async () => {
    const { db } = await openDatabase()
    await addThread('elsewhere', '/some/other/folder', hour)
    const fake = fakeIO()
    const resume = createResumeHandler({ target: { db, recorder: recorderStub() }, harness: idleHarness(), cwd })

    await resume(undefined, fake.io)

    expect(fake.listed).toHaveLength(0)
    expect(fake.output.join('')).toContain('No earlier chats in this folder')
    expect(fake.output.join('')).toContain('/resume --all')
  })

  it('rejects an unknown argument', async () => {
    const { db } = await openDatabase()
    const fake = fakeIO()
    const resume = createResumeHandler({ target: { db, recorder: recorderStub() }, harness: idleHarness(), cwd })

    await resume('--everything', fake.io)

    expect(fake.output.join('')).toContain('Usage: /resume [--all]')
    expect(fake.listed).toHaveLength(0)
  })
})

describe('createResumeHandler without a database', () => {
  it('reports the error that kept the history database from opening', async () => {
    const fake = fakeIO()
    const resume = createResumeHandler({
      target: { error: new Error('disk is full') },
      harness: idleHarness(),
      cwd,
    })

    expect(await resume(undefined, fake.io)).toEqual({ kind: 'handled' })

    expect(fake.output.join('')).toContain('Chat history is unavailable: disk is full')
  })
})

describe.skipIf(missingVendoredSqlite)('createResumeHandler picking', () => {
  const start = async (responses: FauxResponseStep[]) => {
    const { db } = database ?? (await openDatabase())
    const faux = fauxProvider({ models: [{ id: 'resume-model' }] })
    faux.setResponses(responses)
    const runtime = await createHarnessRuntime(
      { cwd, thinking: 'off' },
      {
        ...noopBindingLifecycle,
        providerId: faux.provider.id,
        wireModel: 'resume-model',
        persistsCredentialStatus: false,
        piModel: faux.getModel(),
        install: (models) => models.setProvider(faux.provider),
      },
    )
    runtimes.push(runtime)
    const recorder = createSessionRecorder({ db, harness: runtime, cwd, warn: () => {} })
    recorders.push(recorder)
    return { db, runtime, recorder }
  }

  it('loads the picked chat as context and records the next turn into the same thread', async () => {
    const first = await start([
      fauxAssistantMessage(fauxToolCall('bash', { command: 'echo remembered-output' })),
      fauxAssistantMessage('ran it'),
    ])
    await first.runtime.prompt('run it')
    await first.recorder.close()
    const [{ id: threadId }] = await getAllChatThreads(first.db)

    const contexts: Context[] = []
    const second = await start([
      (context) => {
        contexts.push(context)
        return fauxAssistantMessage('continued')
      },
    ])
    const fake = fakeIO((items) => items[0].id)
    const resume = createResumeHandler({
      target: { db: second.db, recorder: second.recorder },
      harness: second.runtime,
      cwd,
    })

    await resume(undefined, fake.io)
    expect(fake.output.join('')).toBe('Resumed "run it" (2 messages)\n')

    await second.runtime.prompt('what did it print?')
    await second.recorder.close()

    const sent = JSON.stringify(contexts[0].messages)
    expect(sent).toContain('remembered-output')
    expect(sent).toContain('run it')
    expect(await getAllChatThreads(second.db)).toHaveLength(1)
    expect((await getChatMessages(second.db, threadId)).map(({ role }) => role)).toEqual([
      'user',
      'assistant',
      'user',
      'assistant',
    ])
  })

  it('waits for the save of the turn that just ended before listing chats', async () => {
    const { db, runtime, recorder } = await start([fauxAssistantMessage('done')])
    await runtime.prompt('just now')
    const fake = fakeIO((items) => items[0].id)
    const resume = createResumeHandler({ target: { db, recorder }, harness: runtime, cwd })

    await resume(undefined, fake.io)

    expect(fake.output.join('')).toBe('Resumed "just now" (2 messages)\n')
  })

  it('keeps the original folder of a chat picked with --all', async () => {
    const { db, runtime, recorder } = await start([fauxAssistantMessage('continued')])
    const otherId = await addThread('from elsewhere', '/some/other/folder', hour)
    const fake = fakeIO((items) => items[0].id)
    const resume = createResumeHandler({ target: { db, recorder }, harness: runtime, cwd })

    await resume('--all', fake.io)
    await runtime.prompt('carry on')
    await recorder.close()

    const [row] = await getAllChatThreads(db)
    expect(row.id).toBe(otherId)
    expect(row.cwd).toBe('/some/other/folder')
    expect(await getChatMessages(db, otherId)).toHaveLength(2)
  })

  it('does nothing when the picker is cancelled', async () => {
    const { db, runtime, recorder } = await start([])
    await addThread('here', cwd, hour)
    const fake = fakeIO(() => null)
    const resume = createResumeHandler({ target: { db, recorder }, harness: runtime, cwd })

    await resume(undefined, fake.io)

    expect(fake.output).toEqual([])
  })

  it('refuses while a turn is running', async () => {
    const { db, recorder } = await start([])
    await addThread('here', cwd, hour)
    let listener: Parameters<HarnessRuntime['subscribe']>[0] = () => {}
    const harness = {
      ...idleHarness(),
      subscribe: (next: typeof listener) => {
        listener = next
        return () => {}
      },
    }
    const fake = fakeIO()
    const resume = createResumeHandler({ target: { db, recorder }, harness, cwd })

    listener({ type: 'agent_start' })
    await resume(undefined, fake.io)

    expect(fake.listed).toHaveLength(0)
    expect(fake.output.join('')).toContain('Wait for the current turn')
  })
})
