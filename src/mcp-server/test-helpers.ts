/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { getDb } from '@/db/database'
import {
  chatMessagesTable,
  chatThreadsTable,
  projectsTable,
  promptsTable,
  skillsTable,
  tasksTable,
  triggersTable,
} from '@/db/tables'
import { v7 as uuidv7 } from 'uuid'
import type { McpAccess, McpServerDeps } from './server'
import { handleMcpRequest } from './server'

/** Deps over the shared test database. */
export const testDeps = (access: McpAccess = 'ready'): McpServerDeps => ({
  db: getDb(),
  getAccess: async () => access,
})

/** Sends one JSON-RPC request through `handleMcpRequest` and returns the parsed body. */
export const rpc = async (deps: McpServerDeps, method: string, params?: unknown) => {
  const response = await handleMcpRequest(
    new Request('http://127.0.0.1:17430/mcp', {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
    }),
    deps,
  )
  return (await response.json()) as {
    result?: {
      tools?: { name: string; annotations?: { readOnlyHint?: boolean } }[]
      isError?: boolean
      content?: { text: string }[]
    }
    error?: { message: string }
  }
}

/** Calls one tool and returns its error flag and parsed JSON (or raw text when it is an error). */
export const callTool = async (deps: McpServerDeps, name: string, args: Record<string, unknown> = {}) => {
  const { result, error } = await rpc(deps, 'tools/call', { name, arguments: args })
  if (!result) {
    return { isError: true, text: error?.message ?? '', data: undefined as unknown }
  }
  const text = result.content?.[0]?.text ?? ''
  const isError = result.isError === true
  return { isError, text, data: isError ? undefined : (JSON.parse(text) as unknown) }
}

const t0 = 1_760_000_000_000

const idsByStep = new Map<number, string>()

/** A UUIDv7 whose time is `step` seconds after a fixed start, so ids sort in step order. The same step returns the same id. */
export const idAt = (step: number) => {
  const known = idsByStep.get(step) ?? uuidv7({ msecs: t0 + step * 1000 })
  idsByStep.set(step, known)
  return known
}

/** Seeds one project, two chats (one in the project), messages, tasks, a prompt with triggers and a skill. */
export const seedWorld = async () => {
  const db = getDb()
  const ids = {
    project: idAt(1),
    chatInProject: idAt(2),
    chatLoose: idAt(3),
    msgFirst: idAt(4),
    msgSecond: idAt(5),
    msgAskAnswer: idAt(6),
    taskOpen: idAt(7),
    taskDone: idAt(8),
    prompt: idAt(9),
    skill: idAt(10),
  }
  await db
    .insert(projectsTable)
    .values({ id: ids.project, name: 'Apollo', description: 'Moon', instructions: 'Go to the moon', pinnedOrder: 1 })
  await db.insert(chatThreadsTable).values([
    { id: ids.chatInProject, title: 'Launch plan', projectId: ids.project, agentId: 'thunderbolt-built-in' },
    { id: ids.chatLoose, title: 'Groceries' },
  ])
  await db.insert(chatMessagesTable).values([
    { id: ids.msgFirst, chatThreadId: ids.chatInProject, role: 'user', content: 'hello rocket' },
    { id: ids.msgSecond, chatThreadId: ids.chatInProject, role: 'assistant', content: 'hello human' },
    {
      id: ids.msgAskAnswer,
      chatThreadId: ids.chatInProject,
      role: 'user',
      content: 'hidden answer',
      metadata: { askAnswers: true } as never,
    },
  ])
  await db.insert(tasksTable).values([
    { id: ids.taskOpen, item: 'Buy milk', order: 1, isComplete: 0 },
    { id: ids.taskDone, item: 'Walk dog', order: 2, isComplete: 1 },
  ])
  await db.insert(promptsTable).values({ id: ids.prompt, title: 'Morning', prompt: 'Say hi', modelId: 'm1' })
  await db.insert(triggersTable).values({
    id: idAt(11),
    triggerType: 'time',
    triggerTime: '08:00',
    promptId: ids.prompt,
    isEnabled: 1,
  })
  await db.insert(skillsTable).values({
    id: ids.skill,
    name: 'my-skill',
    label: 'My skill',
    description: 'Does things',
    instruction: 'Do the things',
    enabled: 1,
  })
  return ids
}
