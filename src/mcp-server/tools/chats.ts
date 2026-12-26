/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { eq } from 'drizzle-orm'
import { z } from 'zod'
import { getChatActivityQuery } from '@/dal/chat-activity-query'
import { getChatMessagesPage, getVisibleChatMessage } from '@/dal/chat-messages'
import { getChatThread, getChatThreadsPage } from '@/dal/chat-threads'
import { getProject } from '@/dal/projects'
import { chatThreadsTable } from '@/db/tables'
import { uuidv7ToDate } from '@/lib/utils'
import { runSearch } from '@/search/run-search'
import type { SearchEntityType } from '@/search/types'
import { McpToolError, withAccess } from '../access'
import { chunkText, cursorSchema, decodeAfterId, decodeCursor, limitSchema, toPage, truncateText } from '../pagination'
import type { McpServerDeps } from '../server'

/** Entity types `search` may return. Models, MCP servers and devices are never exposed. */
const searchableTypes = ['chat', 'message', 'skill', 'agent', 'project', 'task'] as const satisfies SearchEntityType[]

/** `list_messages` cuts each message here; `get_message` reads the rest. */
const messageTextLimit = 8_000

const createdAt = (id: string) => uuidv7ToDate(id).toISOString()

const readOnly = { readOnlyHint: true } as const

const searchShape = {
  query: z.string().min(1).describe('Words to look for'),
  types: z.array(z.enum(searchableTypes)).min(1).optional().describe('Restrict results to these kinds of item'),
  limit: limitSchema,
  cursor: cursorSchema,
}
const offsetCursorSchema = z.object({ offset: z.number().int().min(0) })

const listChatsShape = {
  projectId: z.string().optional(),
  limit: limitSchema,
  cursor: cursorSchema,
}
const threadsCursorSchema = z.object({ lastActivityId: z.string(), id: z.string() })

const listMessagesShape = { chatId: z.string(), limit: limitSchema, cursor: cursorSchema }

/** Registers the search and chat tools. */
export const registerChatTools = (server: McpServer, { db, getAccess }: McpServerDeps) => {
  server.registerTool(
    'search',
    {
      description: 'Full-text search across chats, messages, skills, agents, projects and tasks.',
      inputSchema: searchShape,
      annotations: readOnly,
    },
    withAccess(getAccess, async ({ query, types, limit, cursor }: z.infer<z.ZodObject<typeof searchShape>>) => {
      const offset = cursor === undefined ? 0 : decodeCursor(cursor, offsetCursorSchema).offset
      const hits = await runSearch(db, query, { includeTypes: types ?? searchableTypes, limit: limit + 1, offset })
      const rows = hits.slice(0, limit).map((hit, index) => ({ hit, nextOffset: offset + index + 1 }))
      return toPage(
        rows,
        hits.length > limit,
        ({ hit }) => ({
          id: hit.id,
          type: hit.type,
          title: hit.title,
          snippet: hit.snippet,
          ...(hit.type === 'message' && hit.parentId ? { chatId: hit.parentId } : {}),
        }),
        ({ nextOffset }) => ({ offset: nextOffset }),
      )
    }),
  )

  server.registerTool(
    'list_chats',
    {
      description: 'List chats, most recently active first.',
      inputSchema: listChatsShape,
      annotations: readOnly,
    },
    withAccess(getAccess, async ({ projectId, limit, cursor }: z.infer<z.ZodObject<typeof listChatsShape>>) => {
      const rows = await getChatThreadsPage(db, {
        projectId,
        limit,
        cursor: cursor === undefined ? undefined : decodeCursor(cursor, threadsCursorSchema),
      })
      return toPage(
        rows.slice(0, limit),
        rows.length > limit,
        (row) => ({
          id: row.id,
          title: row.title,
          projectId: row.projectId,
          agentId: row.agentId,
          createdAt: createdAt(row.id),
          lastActivityAt: createdAt(row.lastActivityId),
        }),
        (last) => ({ lastActivityId: last.lastActivityId, id: last.id }),
      )
    }),
  )

  server.registerTool(
    'get_chat',
    { description: 'Get one chat by id.', inputSchema: { id: z.string() }, annotations: readOnly },
    withAccess(getAccess, async ({ id }: { id: string }) => {
      const [row] = await getChatActivityQuery(db, eq(chatThreadsTable.id, id)).limit(1)
      if (!row) {
        throw new McpToolError('Chat not found')
      }
      const project = row.projectId ? await getProject(db, row.projectId) : null
      return {
        id: row.id,
        title: row.title,
        projectId: row.projectId,
        projectName: project?.name ?? null,
        agentId: row.agentId,
        createdAt: createdAt(row.id),
        lastActivityAt: createdAt(row.lastActivityId),
      }
    }),
  )

  server.registerTool(
    'list_messages',
    {
      description: `List a chat's messages, oldest first. Text is cut at ${messageTextLimit} characters; use get_message for the rest.`,
      inputSchema: listMessagesShape,
      annotations: readOnly,
    },
    withAccess(getAccess, async ({ chatId, limit, cursor }: z.infer<z.ZodObject<typeof listMessagesShape>>) => {
      if (!(await getChatThread(db, chatId))) {
        throw new McpToolError('Chat not found')
      }
      const rows = await getChatMessagesPage(db, chatId, { limit: limit + 1, afterId: decodeAfterId(cursor) })
      return toPage(
        rows.slice(0, limit),
        rows.length > limit,
        (row) => {
          const { text, truncated } = truncateText(row.content ?? '', messageTextLimit)
          return { id: row.id, role: row.role, createdAt: createdAt(row.id), text, ...(truncated ? { truncated } : {}) }
        },
        (last) => ({ afterId: last.id }),
      )
    }),
  )

  server.registerTool(
    'get_message',
    {
      description: 'Get one message. Long text comes in chunks; pass nextOffset as offset for the next one.',
      inputSchema: { id: z.string(), offset: z.number().int().min(0).optional() },
      annotations: readOnly,
    },
    withAccess(getAccess, async ({ id, offset }: { id: string; offset?: number }) => {
      const row = await getVisibleChatMessage(db, id)
      if (!row) {
        throw new McpToolError('Message not found')
      }
      return {
        id: row.id,
        chatId: row.chatId,
        role: row.role,
        createdAt: createdAt(row.id),
        ...chunkText(row.content ?? '', offset),
      }
    }),
  )
}
