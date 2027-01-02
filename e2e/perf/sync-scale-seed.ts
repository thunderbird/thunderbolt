/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

/**
 * Server-side seeder for the sync scale run. It writes an account's projects, chats and messages straight into the
 * `powersync` schema, encrypted under the account's first data key exactly as a device would have uploaded them, so
 * a fresh device has to download and decrypt the lot. Shapes are deterministic: the same profile and size produce
 * the same rows apart from the generated ids' random tails.
 */

import { defaultModelOpus55 } from '../../shared/defaults/models'
import { encodeAAD, encryptedColumnsMap, initialKeyId } from '../../shared/e2ee-types'
import { encrypt } from '../../src/crypto/primitives'
import { formatWireValue } from '../../src/db/encryption/wire-format'
import { sql, storageSql } from '../e2ee/db'

export type SyncScaleProfile = 'heavy' | 'agent-heavy'

export type ChatShape = {
  chatIndex: number
  /** Plaintext size of each message, oldest first. Above `toolSizeFloor` the message is an assistant tool result. */
  sizes: number[]
  /** How many times each assistant row is written: N-1 growing partials, then the final. */
  historyPerAssistant: number
}

export type SeedCounts = {
  projects: number
  chats: number
  messages: number
  /** Ops the sync service queues for the seeded rows, partial writes included. */
  ops: number
}

type ShapeOptions = { chats?: number; history?: number }

/** Messages at or above this many plaintext bytes are rendered as a tool-result turn. */
export const toolSizeFloor = 8_192

const chatsPerProject = 40
const seedModelId = defaultModelOpus55.id
// Rows go to Postgres in batches bounded by row count and bytes, so 200 KB tool results do not build a 1 GB statement.
const batchRows = 5_000
const batchBytes = 16 * 1024 * 1024
const replicationPollMs = 2_000
/** How long one wait for the sync service or a device may take; the nightly sets it below its job's time limit. */
export const catchUpTimeoutMs = Number(process.env.SYNC_SCALE_TIMEOUT_MINUTES ?? 120) * 60_000

/** mulberry32: a small seeded PRNG so a profile is reproducible. */
const createRandom = (seed: number) => {
  let state = seed >>> 0
  return (): number => {
    state = (state + 0x6d2b79f5) >>> 0
    let t = state
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

/**
 * The deterministic shape of a profile.
 * - `heavy`: 20k chats of 12-300 messages (about 2M in all), 0.2-4 KB each.
 * - `agent-heavy`: 50 chats of 1-2k messages, 0.2-4 KB each, 5 % of the assistant messages tool results up to 200 KB.
 */
export const profileShape = (profile: SyncScaleProfile, options: ShapeOptions = {}): ChatShape[] => {
  const random = createRandom(profile === 'heavy' ? 1615 : 1616)
  const chats = options.chats ?? (profile === 'heavy' ? 20_000 : 50)
  const historyPerAssistant = options.history ?? 1
  return Array.from({ length: chats }, (_, chatIndex) => {
    const messageCount =
      profile === 'heavy' ? 12 + Math.floor(288 * random() ** 2.5) : 1_000 + Math.floor(1_000 * random())
    const sizes = Array.from({ length: messageCount }, (_, position) => {
      // Odd positions are the assistant's, the only ones that carry tool results.
      if (profile === 'agent-heavy' && position % 2 === 1 && random() < 0.05) {
        return toolSizeFloor + Math.floor((200 * 1024 - toolSizeFloor) * random() ** 3)
      }
      return 200 + Math.floor(3_800 * random() ** 2)
    })
    return { chatIndex, sizes, historyPerAssistant }
  })
}

/** Odd chats, and always the newest, sit outside any project so they show in the sidebar's Recents. */
const isLoose = (chatIndex: number, chats: number): boolean => chatIndex % 2 === 1 || chatIndex === chats - 1

const fillerSource = (() => {
  const random = createRandom(7)
  const words = ['sync', 'device', 'chat', 'agent', 'result', 'stream', 'bucket', 'row', 'tool', 'note', 'plan', 'run']
  return Array.from({ length: 4_096 }, () => words[Math.floor(random() * words.length)]).join(' ')
})()

/** Exactly `size` characters of filler, starting at a position derived from `salt` so rows differ. */
const filler = (size: number, salt: number): string => {
  const start = salt % 1_024
  const repeated = fillerSource.repeat(Math.ceil((size + start) / fillerSource.length))
  return repeated.slice(start, start + size)
}

/** A numeric seed from a string, so each account's ids differ from every other run's. */
const hashSeed = (text: string): number =>
  [...text].reduce((hash, char) => Math.imul(hash, 31) + char.charCodeAt(0), 7) >>> 0

/** A UUID-shaped id whose leading 48 bits are `order`, so ids sort in creation order like the app's uuidv7 ids. */
const orderedId = (order: number, random: () => number): string => {
  const hex = order.toString(16).padStart(12, '0')
  const tail = Array.from({ length: 16 }, () => Math.floor(random() * 16).toString(16)).join('')
  return `${hex.slice(0, 8)}-${hex.slice(8)}-7${tail.slice(0, 3)}-8${tail.slice(3, 6)}-${tail.slice(6, 12)}${tail.slice(0, 6)}`
}

type Encryptor = (table: string, column: string, rowId: string, plaintext: string) => Promise<string>

const createEncryptor =
  (dek0: CryptoKey): Encryptor =>
  async (table, column, rowId, plaintext) => {
    if (!encryptedColumnsMap[table]?.includes(column)) {
      throw new Error(`${table}.${column} is not an encrypted column`)
    }
    const { iv, ciphertext } = await encrypt(plaintext, dek0, encodeAAD(table, column, rowId, initialKeyId))
    return formatWireValue(initialKeyId, iv, ciphertext)
  }

type MessageRow = {
  id: string
  content: string
  role: 'user' | 'assistant'
  parts: string
  chat_thread_id: string
  model_id: string
  parent_id: string | null
  metadata: string
  user_id: string
}

/** The plaintext of one message at the requested fraction of its final `parts` (a partial streaming save). */
const messageBody = (
  size: number,
  role: 'user' | 'assistant',
  label: string,
  salt: number,
  fraction: number,
): { content: string; parts: string } => {
  if (role === 'user') {
    const text = `${label} ${filler(size, salt)}`
    return { content: text, parts: JSON.stringify([{ type: 'text', text }]) }
  }
  if (size >= toolSizeFloor) {
    const output = filler(Math.max(1, Math.floor(size * fraction)), salt)
    const text = fraction < 1 ? 'Working' : `${label} done`
    return {
      content: text,
      parts: JSON.stringify([
        { type: 'step-start' },
        {
          type: 'tool-search',
          toolCallId: `call-${salt}`,
          state: 'output-available',
          input: { query: label },
          output,
        },
        { type: 'text', text },
      ]),
    }
  }
  const text = `${label} ${filler(Math.max(1, Math.floor(size * fraction)), salt)}`
  return { content: text, parts: JSON.stringify([{ type: 'text', text }]) }
}

type RowWriters = {
  insertProjects: (rows: Record<string, unknown>[]) => Promise<void>
  insertChats: (rows: Record<string, unknown>[]) => Promise<void>
  insertMessages: (rows: MessageRow[]) => Promise<void>
  updateMessages: (rows: MessageRow[]) => Promise<void>
}

const rowWriters: RowWriters = {
  insertProjects: async (rows) => {
    await sql`INSERT INTO powersync.projects ${sql(rows, 'id', 'name', 'description', 'instructions', 'user_id')}`
  },
  insertChats: async (rows) => {
    await sql`INSERT INTO powersync.chat_threads ${sql(rows, 'id', 'title', 'project_id', 'agent_id', 'user_id')}`
  },
  insertMessages: async (rows) => {
    await sql`INSERT INTO powersync.chat_messages ${sql(
      rows,
      'id',
      'content',
      'role',
      'parts',
      'chat_thread_id',
      'model_id',
      'parent_id',
      'metadata',
      'user_id',
    )}`
  },
  updateMessages: async (rows) => {
    await sql`
      UPDATE powersync.chat_messages AS m
      SET content = v.content, parts = v.parts
      FROM (VALUES ${sql(rows.map((row) => [row.id, row.content, row.parts]))}) AS v(id, content, parts)
      WHERE m.id = v.id
    `
  },
}

/** Buffers rows and flushes when a batch reaches its row or byte limit. */
const createBatcher = <Row>(flush: (rows: Row[]) => Promise<void>, sizeOf: (row: Row) => number) => {
  let rows: Row[] = []
  let bytes = 0
  const drain = async () => {
    if (rows.length === 0) {
      return
    }
    const batch = rows
    rows = []
    bytes = 0
    await flush(batch)
  }
  return {
    add: async (row: Row) => {
      rows.push(row)
      bytes += sizeOf(row)
      if (rows.length >= batchRows || bytes >= batchBytes) {
        await drain()
      }
    },
    drain,
  }
}

const messageBytes = (row: MessageRow): number => row.content.length + row.parts.length + row.metadata.length

/** What a later append needs to extend a chat: where its chain ends and how long it is. */
export type ChatTail = { chatId: string; chatIndex: number; lastMessageId: string; messageCount: number }

export type SeededAccount = {
  counts: SeedCounts
  tails: ChatTail[]
  /** Next unused id order, so appended rows sort after everything seeded. */
  nextOrder: number
  /** The newest chat as the sidebar shows it, and text that only its last message holds. */
  newestChat: { id: string; title: string; lastMessage: string }
  /** The project the sidebar lists first (the newest; it shows five). */
  topProjectName: string
}

type SeedWriter = {
  addMessage: (row: MessageRow, partials: MessageRow[]) => Promise<void>
  flush: () => Promise<void>
}

/**
 * Buffers messages with the growing partial saves of their assistant rows. A flush inserts the buffered rows (each
 * assistant at its first partial), then updates them once per later partial, so the service sees what a streamed
 * turn leaves behind: one op per save.
 */
const createMessageWriter = (history: number): SeedWriter => {
  let inserts: MessageRow[] = []
  let updates: MessageRow[][] = []
  let bytes = 0
  // Partials multiply what is held, so the byte bound shrinks with the history depth.
  const limit = batchBytes / history
  const flush = async () => {
    const insertBatch = inserts
    const updateBatches = updates
    inserts = []
    updates = []
    bytes = 0
    for (let start = 0; start < insertBatch.length; start += batchRows) {
      await rowWriters.insertMessages(insertBatch.slice(start, start + batchRows))
    }
    for (const step of updateBatches) {
      for (let start = 0; start < step.length; start += batchRows) {
        await rowWriters.updateMessages(step.slice(start, start + batchRows))
      }
    }
  }
  return {
    // `partials` are the later saves in order; the last is the final content.
    addMessage: async (row, partials) => {
      inserts.push(row)
      bytes += messageBytes(row)
      partials.forEach((partial, index) => {
        const step = updates[index] ?? (updates[index] = [])
        step.push(partial)
        bytes += messageBytes(partial)
      })
      if (inserts.length >= batchRows || bytes >= limit) {
        await flush()
      }
    },
    flush,
  }
}

type ChatSpec = { chatId: string; chatIndex: number; parentId: string | null; firstPosition: number; sizes: number[] }

/** Writes one run of a chat's messages, alternating user and assistant by position, and returns the new tail id. */
const writeChatMessages = async (
  writer: SeedWriter,
  encryptValue: Encryptor,
  userId: string,
  history: number,
  spec: ChatSpec,
  nextId: () => string,
  lastLabel: string | null,
): Promise<string> => {
  let parentId = spec.parentId
  for (let offset = 0; offset < spec.sizes.length; offset += 1) {
    const position = spec.firstPosition + offset
    const id = nextId()
    const role = position % 2 === 0 ? 'user' : 'assistant'
    const label = lastLabel && offset === spec.sizes.length - 1 ? lastLabel : `m${spec.chatIndex}-${position}`
    const size = spec.sizes[offset]!
    const rowAt = async (fraction: number): Promise<MessageRow> => {
      const body = messageBody(size, role, label, position + spec.chatIndex, fraction)
      return {
        id,
        content: await encryptValue('chat_messages', 'content', id, body.content),
        role,
        parts: await encryptValue('chat_messages', 'parts', id, body.parts),
        chat_thread_id: spec.chatId,
        model_id: seedModelId,
        parent_id: parentId,
        metadata: await encryptValue('chat_messages', 'metadata', id, JSON.stringify({ modelId: seedModelId })),
        user_id: userId,
      }
    }
    const steps = role === 'assistant' ? history : 1
    const first = await rowAt(1 / steps)
    const partials: MessageRow[] = []
    for (let step = 2; step <= steps; step += 1) {
      partials.push(await rowAt(step / steps))
    }
    await writer.addMessage(first, partials)
    parentId = id
  }
  return parentId!
}

/** The sync operations a run of messages produces: one per user message, `history` per assistant message. */
const opsForMessages = (sizes: number[], firstPosition: number, history: number): number => {
  const assistants = sizes.filter((_, offset) => (firstPosition + offset) % 2 === 1).length
  return sizes.length + assistants * (history - 1)
}

const seededTables = ['projects', 'chat_threads', 'chat_messages']

/** Seeded tables the sync service has not snapshotted yet under its active sync config. */
const unsnapshottedTables = async (): Promise<string[]> => {
  const done = await storageSql<{ table_name: string }[]>`
    SELECT table_name
    FROM powersync.source_tables
    WHERE schema_name = 'powersync'
      AND table_name IN ${storageSql(seededTables)}
      AND snapshot_done
      AND group_id IN (SELECT id FROM powersync.sync_rules WHERE state = 'ACTIVE')
  `
  return seededTables.filter((table) => !done.some((row) => row.table_name === table))
}

/**
 * PowerSync snapshots a table created after its own start at the first change it streams for it, then replays the
 * changes from before that snapshot, so every row written meanwhile gets a second op. On a fresh harness the seeded
 * tables are still empty and unseen, so a throwaway account writes one row to each and is removed once the service
 * has snapshotted them.
 */
const primeSeededTables = async (): Promise<void> => {
  if ((await unsnapshottedTables()).length === 0) {
    return
  }
  const ownerId = `sync-scale-prime-${crypto.randomUUID()}`
  await sql`INSERT INTO "user" (id, name, email) VALUES (${ownerId}, 'Sync scale prime', ${`${ownerId}@example.com`})`
  for (const table of seededTables) {
    await sql`INSERT INTO ${sql(`powersync.${table}`)} (id, user_id) VALUES (${crypto.randomUUID()}, ${ownerId})`
  }
  const deadline = Date.now() + catchUpTimeoutMs
  while ((await unsnapshottedTables()).length > 0) {
    if (Date.now() > deadline) {
      throw new Error(
        `The sync service did not snapshot ${seededTables.join(', ')} within ${catchUpTimeoutMs / 60_000} minutes`,
      )
    }
    await new Promise((resolve) => setTimeout(resolve, replicationPollMs))
  }
  await sql`DELETE FROM "user" WHERE id = ${ownerId}`
}

/**
 * Seed an account's projects, chats and messages, encrypted under `dek0`, and wait until the sync service has queued
 * them. Every `chatsPerProject` chats share a project; odd chats are loose. With history above 1 each assistant row is first written as
 * growing partial saves, so the service holds the ops a long agent turn would have left.
 */
export const seedAccount = async (userId: string, dek0: CryptoKey, shape: ChatShape[]): Promise<SeededAccount> => {
  const encryptValue = createEncryptor(dek0)
  const random = createRandom(hashSeed(userId))
  const history = shape[0]?.historyPerAssistant ?? 1
  await primeSeededTables()
  const baseline = await userOpCount(userId)
  let order = 1
  const nextId = () => orderedId(order++, random)

  const projectCount = Math.ceil(shape.length / chatsPerProject)
  const projectIds: string[] = []
  const projectRows: Record<string, unknown>[] = []
  for (let index = 0; index < projectCount; index += 1) {
    const id = nextId()
    projectIds.push(id)
    projectRows.push({
      id,
      name: await encryptValue('projects', 'name', id, `Scale project ${index}`),
      description: await encryptValue('projects', 'description', id, `Project ${index} for the sync scale run`),
      instructions: await encryptValue('projects', 'instructions', id, 'Answer briefly.'),
      user_id: userId,
    })
  }
  for (let start = 0; start < projectRows.length; start += batchRows) {
    await rowWriters.insertProjects(projectRows.slice(start, start + batchRows))
  }

  const writer = createMessageWriter(history)
  const chats = createBatcher(rowWriters.insertChats, () => 600)
  const tails: ChatTail[] = []
  let messages = 0
  let ops = projectCount + shape.length
  for (const chat of shape) {
    const chatId = nextId()
    await chats.add({
      id: chatId,
      title: await encryptValue('chat_threads', 'title', chatId, `Scale chat ${chat.chatIndex}`),
      project_id: isLoose(chat.chatIndex, shape.length)
        ? null
        : projectIds[Math.floor(chat.chatIndex / chatsPerProject)]!,
      agent_id: 'thunderbolt-built-in',
      user_id: userId,
    })
    const lastMessageId = await writeChatMessages(
      writer,
      encryptValue,
      userId,
      history,
      { chatId, chatIndex: chat.chatIndex, parentId: null, firstPosition: 0, sizes: chat.sizes },
      nextId,
      `scale-last-${chat.chatIndex}`,
    )
    tails.push({ chatId, chatIndex: chat.chatIndex, lastMessageId, messageCount: chat.sizes.length })
    messages += chat.sizes.length
    ops += opsForMessages(chat.sizes, 0, history)
  }
  await chats.drain()
  await writer.flush()
  await waitForOps(userId, baseline + ops)

  const newest = tails.at(-1)!
  return {
    counts: { projects: projectCount, chats: shape.length, messages, ops },
    tails,
    nextOrder: order,
    newestChat: {
      id: newest.chatId,
      title: `Scale chat ${newest.chatIndex}`,
      lastMessage: `scale-last-${newest.chatIndex}`,
    },
    topProjectName: `Scale project ${projectCount - 1}`,
  }
}

/**
 * Add about 1 % more messages to a seeded account: to every tenth chat, and always to the newest. The appended run
 * continues each chat's chain, so the newest chat's last message changes.
 */
export const appendMessages = async (
  userId: string,
  dek0: CryptoKey,
  account: SeededAccount,
  history: number,
): Promise<SeededAccount & { appendedOps: number }> => {
  const encryptValue = createEncryptor(dek0)
  const random = createRandom(hashSeed(userId) + account.nextOrder)
  let order = account.nextOrder
  const nextId = () => orderedId(order++, random)
  const baseline = await userOpCount(userId)
  const writer = createMessageWriter(history)
  const newestIndex = account.tails.length - 1
  let appendedOps = 0
  const tails: ChatTail[] = []
  for (const [index, tail] of account.tails.entries()) {
    if (index % 10 !== 0 && index !== newestIndex) {
      tails.push(tail)
      continue
    }
    const count = Math.max(2, Math.ceil(tail.messageCount / 10))
    const sizes = Array.from({ length: count }, () => 200 + Math.floor(random() * 2_000))
    const lastMessageId = await writeChatMessages(
      writer,
      encryptValue,
      userId,
      history,
      {
        chatId: tail.chatId,
        chatIndex: tail.chatIndex,
        parentId: tail.lastMessageId,
        firstPosition: tail.messageCount,
        sizes,
      },
      nextId,
      index === newestIndex ? `scale-appended-${tail.chatIndex}` : null,
    )
    appendedOps += opsForMessages(sizes, tail.messageCount, history)
    tails.push({ ...tail, lastMessageId, messageCount: tail.messageCount + count })
  }
  await writer.flush()
  await waitForOps(userId, baseline + appendedOps)
  const newest = tails.at(-1)!
  return {
    ...account,
    tails,
    nextOrder: order,
    newestChat: {
      id: newest.chatId,
      title: account.newestChat.title,
      lastMessage: `scale-appended-${newest.chatIndex}`,
    },
    appendedOps,
  }
}

/** Ops in the user's active buckets for the seeded tables. */
export const userOpCount = async (userId: string): Promise<number> => {
  const [row] = await storageSql<{ count: string }[]>`
    SELECT count(*) AS count
    FROM powersync.bucket_data
    WHERE table_name IN ('projects', 'chat_threads', 'chat_messages')
      AND bucket_name LIKE ${`%${userId}%`}
      AND group_id IN (SELECT id FROM powersync.sync_rules WHERE state = 'ACTIVE')
  `
  return Number(row?.count ?? 0)
}

/** The highest op id in the user's active buckets, to count only what arrives later. */
export const maxOpId = async (userId: string): Promise<number> => {
  const [row] = await storageSql<{ max: string | null }[]>`
    SELECT max(op_id) AS max
    FROM powersync.bucket_data
    WHERE bucket_name LIKE ${`%${userId}%`}
      AND group_id IN (SELECT id FROM powersync.sync_rules WHERE state = 'ACTIVE')
  `
  return Number(row?.max ?? 0)
}

/** Ops queued for the user's seeded tables after `opId`. */
export const opsSince = async (userId: string, opId: number): Promise<number> => {
  const [row] = await storageSql<{ count: string }[]>`
    SELECT count(*) AS count
    FROM powersync.bucket_data
    WHERE table_name IN ('projects', 'chat_threads', 'chat_messages')
      AND op_id > ${opId}
      AND bucket_name LIKE ${`%${userId}%`}
      AND group_id IN (SELECT id FROM powersync.sync_rules WHERE state = 'ACTIVE')
  `
  return Number(row?.count ?? 0)
}

/**
 * Stored bytes over the bytes still needed (the latest PUT of each row) in the user's buckets: 1 on a compacted
 * store, higher as superseded writes pile up.
 */
export const bucketToRetainedRatio = async (userId: string): Promise<number> => {
  const [row] = await storageSql<{ stored: string | null; retained: string | null }[]>`
    WITH ops AS (
      SELECT bucket_name, op, op_id, table_name, row_id, octet_length(data) AS bytes
      FROM powersync.bucket_data
      WHERE group_id IN (SELECT id FROM powersync.sync_rules WHERE state = 'ACTIVE')
        AND bucket_name LIKE ${`%${userId}%`}
    ), latest AS (
      SELECT DISTINCT ON (bucket_name, table_name, row_id) op, bytes
      FROM ops WHERE op IN ('PUT', 'REMOVE')
      ORDER BY bucket_name, table_name, row_id, op_id DESC
    )
    SELECT (SELECT sum(bytes) FROM ops) AS stored,
           (SELECT sum(bytes) FROM latest WHERE op = 'PUT') AS retained
  `
  const retained = Number(row?.retained ?? 0)
  return retained === 0 ? 0 : Number(row?.stored ?? 0) / retained
}

const waitForOps = async (userId: string, expected: number): Promise<void> => {
  const deadline = Date.now() + catchUpTimeoutMs
  while (Date.now() < deadline) {
    if ((await userOpCount(userId)) >= expected) {
      return
    }
    await new Promise((resolve) => setTimeout(resolve, replicationPollMs))
  }
  throw new Error(`The sync service did not queue ${expected} ops within ${catchUpTimeoutMs / 60_000} minutes`)
}
