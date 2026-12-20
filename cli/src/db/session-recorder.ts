/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

/** Saves an interactive CLI session into the local database as one chat thread, a run at a time. */

import { toError, type AgentMessage } from '@earendil-works/pi-agent-core'
import type { AssistantMessage } from '@earendil-works/pi-ai'
import type { CompactionCheckpoint } from '../../../shared/agent-core/compaction.ts'
import { toAiSdkUsage } from '../../../shared/agent-core/pi-to-aisdk-stream.ts'
import {
  toAssistantUIMessage,
  toUserUIMessage,
  type TurnMessageMetadata,
  type TurnUIMessage,
} from '../../../shared/agent-core/turn-to-ui-message.ts'
import type { AnyDrizzleDatabase } from '../../../shared/sync/database.ts'
import {
  getChatMessages,
  saveMessagesWithContextUpdate,
  updateMessage,
} from '../../../shared/sync/dal/chat-messages.ts'
import { createChatThread } from '../../../shared/sync/dal/chat-threads.ts'
import type { HarnessRuntime } from '../provider-runtime/types.ts'

const maxTitleLength = 80

export type SessionRecorder = {
  /** Id of the thread being recorded into, or `null` until the first run finishes. */
  readonly threadId: () => string | null
  /** Records into an existing thread from now on, for a resumed chat. */
  readonly switchTo: (threadId: string) => void
  /** Resolves once every save queued so far has settled. */
  readonly flush: () => Promise<void>
  /** Stops recording after every pending save has settled. */
  readonly close: () => Promise<void>
}

type RecorderHarness = Pick<HarnessRuntime, 'subscribe' | 'onCompactionStatus' | 'contextUsage' | 'checkpoint'>

type UserMessage = Extract<AgentMessage, { role: 'user' }>

type Turn = { readonly user: UserMessage; readonly reply: AgentMessage[] }

const isUserMessage = (message: AgentMessage): message is UserMessage => message.role === 'user'

const userText = (message: UserMessage): string =>
  typeof message.content === 'string'
    ? message.content
    : message.content.flatMap((block) => (block.type === 'text' ? [block.text] : [])).join('')

/** Whether a reply says anything: a run that failed before the model answered leaves only an empty error message. */
const hasContent = (reply: readonly AgentMessage[]): boolean =>
  reply.some(
    (message) =>
      message.role === 'toolResult' ||
      (message.role === 'assistant' &&
        message.content.some((block) => block.type !== 'text' || block.text.trim() !== '')),
  )

/** The first line of the first prompt, cut to a sidebar-sized title. */
const titleFrom = (prompt: string): string => prompt.split('\n', 1)[0].trim().slice(0, maxTitleLength)

/** Splits a run at every user message, so prompts added with `steer()` mid-run stay in order. */
const splitTurns = (messages: readonly AgentMessage[]): Turn[] =>
  messages.reduce<Turn[]>((turns, message) => {
    if (isUserMessage(message)) return [...turns, { user: message, reply: [] }]
    const last = turns.at(-1)
    return last ? [...turns.slice(0, -1), { ...last, reply: [...last.reply, message] }] : turns
  }, [])

const lastAssistant = (messages: readonly AgentMessage[]): AssistantMessage | undefined =>
  messages.findLast((message): message is AssistantMessage => message.role === 'assistant')

/**
 * Subscribes to a harness and saves each finished run into the local database. The thread is created after the
 * first run, and a run's user and assistant messages are saved together, so a crash loses only the run in flight.
 *
 * @param options.db - the local drizzle database
 * @param options.harness - the runtime to record
 * @param options.cwd - the launch directory, stored on the thread so `/resume` can filter by folder
 * @param options.warn - told once when a save fails; later saves still run
 */
export const createSessionRecorder = ({
  db,
  harness,
  cwd,
  warn,
}: {
  db: AnyDrizzleDatabase
  harness: RecorderHarness
  cwd: string
  warn: (message: string) => void
}): SessionRecorder => {
  let threadId: string | null = null
  let running = false
  // Whether a compaction happened during this run; its checkpoint is read at `agent_end`, once the run's work is in.
  let compactedInRun = false
  // Every message finished since the run started: a run that throws reports only its failure in `agent_end`.
  let runMessages: AgentMessage[] = []
  let warned = false
  // Saves run strictly one after another, in the order the events arrived.
  let queue: Promise<void> = Promise.resolve()
  const enqueue = (work: () => Promise<void>): void => {
    queue = queue.then(work).catch((error) => {
      if (warned) return
      warned = true
      warn(`Warning: could not save this session to the local history (${toError(error).message}).\n`)
    })
  }

  const ensureThread = async (firstPrompt: string): Promise<string> => {
    if (threadId) return threadId
    const id = Bun.randomUUIDv7()
    await createChatThread(db, {
      id,
      title: titleFrom(firstPrompt),
      cwd,
      agentId: null,
      isEncrypted: 0,
      contextSize: null,
      triggeredBy: null,
      wasTriggeredByAutomation: 0,
    })
    threadId = id
    return id
  }

  const saveRun = async (
    messages: readonly AgentMessage[],
    checkpoint: Promise<CompactionCheckpoint | undefined> | undefined,
  ): Promise<void> => {
    const runCheckpoint = await checkpoint
    const turns = splitTurns(messages)
    if (turns.length === 0) return
    const contextTokens = (await harness.contextUsage()).used
    const id = await ensureThread(userText(turns[0].user))
    const saved = turns.flatMap(({ user, reply }, index): TurnUIMessage[] => {
      const userMessage = toUserUIMessage(Bun.randomUUIDv7(), userText(user))
      const usage = lastAssistant(reply)?.usage
      if (!usage || !hasContent(reply)) return [userMessage]
      const metadata: TurnMessageMetadata = {
        usage: toAiSdkUsage(usage),
        contextTokens,
        // The checkpoint goes on the last reply of the run, where the app writes it at the end of a turn.
        ...(runCheckpoint && index === turns.length - 1 && { contextCompaction: runCheckpoint }),
      }
      return [userMessage, toAssistantUIMessage(Bun.randomUUIDv7(), reply, metadata)]
    })
    await saveMessagesWithContextUpdate(db, id, saved)
  }

  /** A compaction with no run in flight (`/compact`) amends the last saved row, so nothing it covers is replayed. */
  const checkpointLastReply = async (checkpoint: CompactionCheckpoint): Promise<void> => {
    if (!threadId) return
    const rows = await getChatMessages(db, threadId)
    const row = rows.at(-1)
    if (!row) return
    await updateMessage(db, row.id, {
      metadata: { ...row.metadata, contextCompaction: checkpoint, contextTokens: checkpoint.contextTokens },
    })
  }

  const unsubscribeEvents = harness.subscribe((event) => {
    if (event.type === 'agent_start') {
      running = true
      runMessages = []
      compactedInRun = false
    }
    if (event.type === 'message_end') runMessages.push(event.message)
    if (event.type !== 'agent_end') return
    running = false
    const messages = runMessages
    runMessages = []
    // Read now, not in the queued save, so a newer turn can't leak into it.
    const checkpoint = compactedInRun ? harness.checkpoint() : undefined
    compactedInRun = false
    enqueue(() => saveRun(messages, checkpoint))
  })
  const unsubscribeCompaction = harness.onCompactionStatus((event) => {
    if (event.status !== 'compacted') return
    const { checkpoint } = event
    if (running) compactedInRun = true
    else enqueue(() => checkpointLastReply(checkpoint))
  })

  return {
    threadId: () => threadId,
    // Queued behind pending saves, so a run that just ended still lands in the thread it started in.
    switchTo: (id) => {
      enqueue(async () => {
        threadId = id
      })
    },
    flush: () => queue,
    close: async () => {
      unsubscribeEvents()
      unsubscribeCompaction()
      await queue
    },
  }
}
