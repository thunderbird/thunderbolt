/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { afterAll, afterEach, beforeEach, describe, expect, it, spyOn } from 'bun:test'
import { existsSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { AgentMessage } from '@earendil-works/pi-agent-core'
import type { Context } from '@earendil-works/pi-ai'
import {
  fauxAssistantMessage,
  fauxProvider,
  fauxToolCall,
  type FauxResponseStep,
} from '@earendil-works/pi-ai/providers/faux'
import { splitCompactedHistory, buildAgentHistory } from '../../../shared/agent-core/seed-history.ts'
import type { TurnUIMessage } from '../../../shared/agent-core/turn-to-ui-message.ts'
import { chatMessagesTable, chatThreadsTable } from '../../../shared/sync/tables.ts'
import { getChatMessages } from '../../../shared/sync/dal/chat-messages.ts'
import { getAllChatThreads } from '../../../shared/sync/dal/chat-threads.ts'
import { createHarnessRuntime } from '../agent/harness.ts'
import { noopBindingLifecycle, type HarnessRuntime } from '../provider-runtime/types.ts'
import { sharedTestHome } from './test-home.ts'
import { openLocalDatabase, type LocalDatabase } from './open.ts'
import { createSessionRecorder, type SessionRecorder } from './session-recorder.ts'

const vendoredSqlite = join(import.meta.dir, '../../vendor/libsqlite3.dylib')
const missingVendoredSqlite = process.platform === 'darwin' && !existsSync(vendoredSqlite)

type Setup = {
  readonly runtime: HarnessRuntime
  readonly recorder: SessionRecorder
  readonly faux: ReturnType<typeof fauxProvider>
}

let cwd: string
let database: LocalDatabase | undefined
const runtimes: HarnessRuntime[] = []
const recorders: SessionRecorder[] = []

afterAll(async () => {
  await rm(sharedTestHome, { recursive: true, force: true })
})
beforeEach(async () => {
  cwd = await mkdtemp(join(tmpdir(), 'thunderbolt-recorder-cwd-'))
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

const isSummaryRequest = (context: Context): boolean =>
  context.systemPrompt?.includes('context summarization assistant') ?? false

/** A runtime on a faux model, recording into the (possibly reopened) database. */
const start = async (
  responses: FauxResponseStep[],
  options: { reopen?: boolean; contextWindow?: number; warn?: (message: string) => void } = {},
): Promise<Setup> => {
  if (!database || options.reopen) database = await openLocalDatabase({ home: sharedTestHome })
  const faux = fauxProvider({ models: [{ id: 'recorded-model', contextWindow: options.contextWindow }] })
  faux.setResponses(responses)
  const runtime = await createHarnessRuntime(
    { cwd, thinking: 'off' },
    {
      ...noopBindingLifecycle,
      providerId: faux.provider.id,
      wireModel: 'recorded-model',
      persistsCredentialStatus: false,
      piModel: faux.getModel(),
      install: (models) => models.setProvider(faux.provider),
    },
  )
  runtimes.push(runtime)
  const recorder = createSessionRecorder({ db: database.db, harness: runtime, cwd, warn: options.warn ?? (() => {}) })
  recorders.push(recorder)
  return { runtime, faux, recorder }
}

const thread = async () => {
  const [row] = await getAllChatThreads(database!.db)
  return row
}

const messagesOf = async (threadId: string) =>
  (await getChatMessages(database!.db, threadId)) as unknown as TurnUIMessage[]

describe.skipIf(missingVendoredSqlite)('createSessionRecorder', () => {
  it('saves a turn with a tool call as one user row and one assistant row, and sets cwd and title', async () => {
    const { runtime, recorder } = await start([
      fauxAssistantMessage(fauxToolCall('bash', { command: 'echo recorded' })),
      fauxAssistantMessage('all done'),
    ])

    await runtime.prompt('run the echo\nthen tell me')
    await recorder.close()

    const row = await thread()
    expect(row.cwd).toBe(cwd)
    expect(row.title).toBe('run the echo')
    expect(row.agentId).toBeNull()
    const messages = await messagesOf(row.id)
    expect(messages.map((message) => message.role)).toEqual(['user', 'assistant'])
    const tool = messages[1].parts.find((part) => part.type === 'tool-bash')
    expect(tool).toMatchObject({
      toolCallId: expect.any(String),
      input: { command: 'echo recorded' },
      state: 'output-available',
    })
    expect(JSON.stringify(tool)).toContain('recorded')
    expect(messages[1].metadata?.usage?.totalTokens).toBeGreaterThan(0)
  })

  it('warns once when a save fails and still saves later runs', async () => {
    const warnings: string[] = []
    const { runtime, recorder } = await start([fauxAssistantMessage('one'), fauxAssistantMessage('two')], {
      warn: (message) => warnings.push(message),
    })
    spyOn(runtime, 'contextUsage').mockRejectedValueOnce(new Error('disk full'))

    await runtime.prompt('first')
    await runtime.prompt('second')
    await recorder.close()

    expect(warnings).toHaveLength(1)
    expect(warnings[0]).toContain('disk full')
    const messages = await messagesOf((await thread()).id)
    expect(messages.map((message) => message.role)).toEqual(['user', 'assistant'])
  })

  it('saves the prompt of a run that throws, where agent_end carries only the failure', async () => {
    database = await openLocalDatabase({ home: sharedTestHome })
    let emit: (event: unknown) => void = () => {}
    const harness = {
      subscribe: (listener: (event: unknown) => void) => {
        emit = listener
        return () => {}
      },
      onCompactionStatus: () => () => {},
      contextUsage: async () => ({ used: 1 }),
    } as unknown as Parameters<typeof createSessionRecorder>[0]['harness']
    const recorder = createSessionRecorder({ db: database.db, harness, cwd, warn: () => {} })
    recorders.push(recorder)
    const failure = {
      role: 'assistant',
      content: [{ type: 'text', text: '' }],
      stopReason: 'error',
      errorMessage: 'boom',
      usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { total: 0 } },
      timestamp: 1,
    }

    emit({ type: 'agent_start' })
    emit({ type: 'message_end', message: { role: 'user', content: 'do the thing', timestamp: 1 } })
    emit({ type: 'message_end', message: failure })
    emit({ type: 'agent_end', messages: [failure] })
    await recorder.close()

    const messages = await messagesOf((await thread()).id)
    expect(messages.map((message) => message.role)).toEqual(['user'])
  })

  it('appends later turns to the same thread', async () => {
    const { runtime, recorder } = await start([fauxAssistantMessage('one'), fauxAssistantMessage('two')])

    await runtime.prompt('first')
    await runtime.prompt('second')
    await recorder.close()

    expect(await getAllChatThreads(database!.db)).toHaveLength(1)
    const messages = await messagesOf((await thread()).id)
    expect(messages.map((message) => message.role)).toEqual(['user', 'assistant', 'user', 'assistant'])
  })

  it('saves a steered prompt between the two replies, in order', async () => {
    const started = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    const { runtime, recorder } = await start([
      async () => {
        started.resolve()
        await release.promise
        return fauxAssistantMessage('first reply')
      },
      fauxAssistantMessage('second reply'),
    ])

    const run = runtime.prompt('initial')
    await started.promise
    await runtime.steer('change direction')
    release.resolve()
    await run
    await recorder.close()

    const messages = await messagesOf((await thread()).id)
    expect(messages.map((message) => message.role)).toEqual(['user', 'assistant', 'user', 'assistant'])
    const texts = messages.map((message) =>
      message.parts.flatMap((part) => (part.type === 'text' ? [part.text] : [])).join(''),
    )
    expect(texts).toEqual(['initial', 'first reply', 'change direction', 'second reply'])
    expect(new Set(messages.map((message) => message.id)).size).toBe(4)
    expect([...messages.map((message) => message.id)].sort()).toEqual(messages.map((message) => message.id))
  })

  const longReply = 'done '.repeat(2_000)
  const compactingResponses = (): FauxResponseStep[] =>
    Array.from(
      { length: 12 },
      () => (context: Context) =>
        fauxAssistantMessage(isSummaryRequest(context) ? 'Summary of earlier work.' : longReply),
    )

  it('puts the checkpoint of an automatic compaction on the assistant message of the turn that compacted', async () => {
    const { runtime, recorder } = await start(
      Array.from(
        { length: 12 },
        () => (context: Context) =>
          fauxAssistantMessage(isSummaryRequest(context) ? 'Summary of earlier work.' : 'y'.repeat(12_000)),
      ),
      { contextWindow: 16_384 },
    )

    for (const task of ['one', 'two', 'three', 'four']) await runtime.prompt(task)
    await recorder.close()

    const messages = await messagesOf((await thread()).id)
    const checkpoints = messages.filter((message) => message.metadata?.contextCompaction)
    expect(checkpoints.length).toBeGreaterThan(0)
    expect(checkpoints.every((message) => message.role === 'assistant')).toBe(true)
    expect(checkpoints[0].metadata?.contextCompaction?.summary).toContain('Summary of earlier work.')
  })

  it('writes a manual /compact checkpoint onto the last saved assistant row', async () => {
    const { runtime, recorder } = await start(compactingResponses())

    await runtime.prompt('one')
    await runtime.prompt('two')
    await runtime.compact()
    await recorder.close()

    const messages = await messagesOf((await thread()).id)
    expect(messages.map((message) => Boolean(message.metadata?.contextCompaction))).toEqual([false, false, false, true])
    expect(messages[3].metadata?.usage).toBeDefined()
  })

  it('reads the /compact checkpoint when the compaction finishes, not when a slow earlier save lets the write run', async () => {
    database = await openLocalDatabase({ home: sharedTestHome })
    let emit: (event: unknown) => void = () => {}
    let compacted: (event: unknown) => void = () => {}
    const slowSave = Promise.withResolvers<void>()
    const harness = {
      subscribe: (listener: (event: unknown) => void) => {
        emit = listener
        return () => {}
      },
      onCompactionStatus: (listener: (event: unknown) => void) => {
        compacted = listener
        return () => {}
      },
      contextUsage: async () => {
        await slowSave.promise
        return { used: 1 }
      },
    } as unknown as Parameters<typeof createSessionRecorder>[0]['harness']
    const recorder = createSessionRecorder({ db: database.db, harness, cwd, warn: () => {} })
    recorders.push(recorder)
    const usage = { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { total: 0 } }
    const reply = {
      role: 'assistant',
      content: [{ type: 'text', text: 'ok' }],
      stopReason: 'stop',
      usage,
      timestamp: 2,
    }

    emit({ type: 'agent_start' })
    emit({ type: 'message_end', message: { role: 'user', content: 'one', timestamp: 1 } })
    emit({ type: 'message_end', message: reply })
    emit({ type: 'agent_end', messages: [reply] })
    compacted({ status: 'compacted', checkpoint: { version: 1, summary: 'at compaction', contextTokens: 5 } })
    slowSave.resolve()
    await recorder.close()

    const messages = await messagesOf((await thread()).id)
    expect(messages.at(-1)?.metadata?.contextCompaction?.summary).toBe('at compaction')
  })

  it('reads the checkpoint of a compaction during a run at agent_end, so a newer turn during a slow earlier save does not leak in', async () => {
    database = await openLocalDatabase({ home: sharedTestHome })
    let emit: (event: unknown) => void = () => {}
    let compacted: (event: unknown) => void = () => {}
    let summary = 'at agent_end'
    const slowSave = Promise.withResolvers<void>()
    let calls = 0
    const harness = {
      subscribe: (listener: (event: unknown) => void) => {
        emit = listener
        return () => {}
      },
      onCompactionStatus: (listener: (event: unknown) => void) => {
        compacted = listener
        return () => {}
      },
      checkpoint: async () => ({ version: 1, summary, contextTokens: 5 }),
      contextUsage: async () => {
        if (++calls === 1) await slowSave.promise
        return { used: 1 }
      },
    } as unknown as Parameters<typeof createSessionRecorder>[0]['harness']
    const recorder = createSessionRecorder({ db: database.db, harness, cwd, warn: () => {} })
    recorders.push(recorder)
    const usage = { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { total: 0 } }
    const reply = {
      role: 'assistant',
      content: [{ type: 'text', text: 'ok' }],
      stopReason: 'stop',
      usage,
      timestamp: 2,
    }
    const run = (prompt: string, compacts: boolean) => {
      emit({ type: 'agent_start' })
      emit({ type: 'message_end', message: { role: 'user', content: prompt, timestamp: 1 } })
      emit({ type: 'message_end', message: reply })
      if (compacts) compacted({ status: 'compacted', checkpoint: { version: 1, summary: 'stale', contextTokens: 5 } })
      emit({ type: 'agent_end', messages: [reply] })
    }

    run('one', false)
    run('two', true)
    summary = 'after a newer turn'
    slowSave.resolve()
    await recorder.close()

    const messages = await messagesOf((await thread()).id)
    expect(messages.at(-1)?.metadata?.contextCompaction?.summary).toBe('at agent_end')
  })

  it('keeps the work a run does after a mid-run compaction when the chat is resumed', async () => {
    database = await openLocalDatabase({ home: sharedTestHome })
    let emit: (event: unknown) => void = () => {}
    let compacted: (event: unknown) => void = () => {}
    const seen: AgentMessage[] = []
    const harness = {
      subscribe: (listener: (event: unknown) => void) => {
        emit = listener
        return () => {}
      },
      onCompactionStatus: (listener: (event: unknown) => void) => {
        compacted = listener
        return () => {}
      },
      // Like the real one: covers everything the run has produced so far.
      checkpoint: async () => ({
        version: 1,
        summary: 'summary',
        contextTokens: 5,
        retainedTail: [...seen],
      }),
      contextUsage: async () => ({ used: 1 }),
    } as unknown as Parameters<typeof createSessionRecorder>[0]['harness']
    const recorder = createSessionRecorder({ db: database.db, harness, cwd, warn: () => {} })
    recorders.push(recorder)
    const usage = { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { total: 0 } }
    const assistant = (content: unknown[], timestamp: number) => ({
      role: 'assistant',
      content,
      stopReason: 'stop',
      usage,
      timestamp,
    })
    const finish = (message: AgentMessage) => {
      seen.push(message)
      emit({ type: 'message_end', message })
    }

    emit({ type: 'agent_start' })
    finish({ role: 'user', content: 'start', timestamp: 1 } as AgentMessage)
    finish(assistant([{ type: 'text', text: 'before compaction' }], 2) as AgentMessage)
    compacted({
      status: 'compacted',
      checkpoint: { version: 1, summary: 'summary', contextTokens: 5, retainedTail: [] },
    })
    finish(assistant([{ type: 'text', text: 'after compaction' }], 3) as AgentMessage)
    finish({
      role: 'toolResult',
      toolCallId: 't1',
      toolName: 'bash',
      content: [{ type: 'text', text: 'late-output' }],
      isError: false,
      timestamp: 4,
    } as AgentMessage)
    finish(assistant([{ type: 'text', text: 'last words' }], 5) as AgentMessage)
    emit({ type: 'agent_end', messages: [] })
    await recorder.close()

    const stored = await messagesOf((await thread()).id)
    const checkpoint = stored.at(-1)?.metadata?.contextCompaction
    expect(JSON.stringify(checkpoint?.retainedTail)).toContain('after compaction')
    expect(JSON.stringify(checkpoint?.retainedTail)).toContain('late-output')

    const { compaction, messages } = splitCompactedHistory(stored)
    expect(messages).toHaveLength(0)
    expect(JSON.stringify(compaction)).toContain('last words')
  })

  it('puts a manual /compact checkpoint on a newer user-only row so resume does not replay it', async () => {
    database = await openLocalDatabase({ home: sharedTestHome })
    let emit: (event: unknown) => void = () => {}
    let compacted: (event: unknown) => void = () => {}
    const harness = {
      subscribe: (listener: (event: unknown) => void) => {
        emit = listener
        return () => {}
      },
      onCompactionStatus: (listener: (event: unknown) => void) => {
        compacted = listener
        return () => {}
      },
      contextUsage: async () => ({ used: 1 }),
    } as unknown as Parameters<typeof createSessionRecorder>[0]['harness']
    const recorder = createSessionRecorder({ db: database.db, harness, cwd, warn: () => {} })
    recorders.push(recorder)
    const usage = { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { total: 0 } }
    const reply = {
      role: 'assistant',
      content: [{ type: 'text', text: 'ok' }],
      stopReason: 'stop',
      usage,
      timestamp: 2,
    }
    const failure = {
      role: 'assistant',
      content: [{ type: 'text', text: '' }],
      stopReason: 'error',
      errorMessage: 'boom',
      usage,
      timestamp: 4,
    }
    const run = (prompt: string, answer: unknown) => {
      emit({ type: 'agent_start' })
      emit({ type: 'message_end', message: { role: 'user', content: prompt, timestamp: 1 } })
      emit({ type: 'message_end', message: answer })
      emit({ type: 'agent_end', messages: [answer] })
    }
    run('one', reply)
    run('two', failure)

    compacted({ status: 'compacted', checkpoint: { version: 1, summary: 'S', contextTokens: 5 } })
    await recorder.close()

    const messages = await messagesOf((await thread()).id)
    expect(messages.map((message) => Boolean(message.metadata?.contextCompaction))).toEqual([false, false, true])
    expect(messages[2].role).toBe('user')
  })

  it('saves nothing when no run finished', async () => {
    const { recorder } = await start([])
    await recorder.close()
    expect(await getAllChatThreads(database!.db)).toEqual([])
  })

  it('restores a saved thread into a new harness so the next turn sees the earlier tool result', async () => {
    const first = await start([
      fauxAssistantMessage(fauxToolCall('bash', { command: 'echo remembered-output' })),
      fauxAssistantMessage('ran it'),
    ])
    await first.runtime.prompt('run it')
    await first.recorder.close()
    const threadId = (await thread()).id
    await database!.close()

    const contexts: Context[] = []
    const second = await start(
      [
        (context) => {
          contexts.push(context)
          return fauxAssistantMessage('continued')
        },
      ],
      { reopen: true },
    )
    const { messages, compaction } = splitCompactedHistory(await messagesOf(threadId))
    await second.runtime.loadHistory({ messages: buildAgentHistory(messages), checkpoint: compaction })
    second.recorder.switchTo(threadId)
    await second.runtime.prompt('what did it print?')
    await second.recorder.close()

    const sent = JSON.stringify(contexts[0].messages)
    expect(sent).toContain('remembered-output')
    expect(sent).toContain('run it')
    expect((contexts[0].messages.at(-1) as AgentMessage).role).toBe('user')
    expect(await getAllChatThreads(database!.db)).toHaveLength(1)
    expect(await messagesOf(threadId)).toHaveLength(4)
  })

  it('replaces the session on loadHistory and restores a compaction checkpoint', async () => {
    const source = await start(compactingResponses())
    await source.runtime.prompt('one')
    await source.runtime.prompt('two')
    const checkpoint = await source.runtime.compact()
    expect(checkpoint).not.toBeNull()

    const contexts: Context[] = []
    const target = await start([
      (context) => {
        contexts.push(context)
        return fauxAssistantMessage('ok')
      },
    ])
    await target.runtime.prompt('stale')
    target.faux.setResponses([
      (context) => {
        contexts.push(context)
        return fauxAssistantMessage('ok')
      },
    ])
    await target.runtime.loadHistory({ messages: [], checkpoint: checkpoint! })
    await target.runtime.prompt('after')

    const sent = JSON.stringify(contexts.at(-1)?.messages)
    expect(sent).not.toContain('stale')
    expect(sent).toContain('Summary of earlier work.')
  })
})
