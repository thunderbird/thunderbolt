/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { z } from 'zod'
import { useConfigStore } from '@/api/config-store'
import { loadAllAgents } from '@/dal/agents'
import { MemoryDisabledError, getSavedMemoryForExternalRead } from '@/dal/memories'
import { getAutomationsPage, getPrompt } from '@/dal/prompts'
import { getProject, getProjectsPage } from '@/dal/projects'
import { getSkill, getSkillByName, getSkillsPage } from '@/dal/skills'
import { getTasksPage } from '@/dal/tasks'
import { getAllTriggersForPrompt } from '@/dal/triggers'
import { selectListedSkillRows } from '@/defaults/skills'
import { selectOperatorAppName } from '@/lib/branding-selectors'
import { loadBuiltInAgentIncluded } from '@/org/agent-policies'
import type { Skill } from '@/types'
import { McpToolError, withAccess } from '../access'
import { chunkText, cursorSchema, decodeAfterId, limitSchema, pagedById, toPage } from '../pagination'
import type { McpServerDeps } from '../server'

const readOnly = { readOnlyHint: true } as const

const offsetSchema = z.number().int().min(0).optional()

const listShape = { limit: limitSchema, cursor: cursorSchema }
type ListArgs = z.infer<z.ZodObject<typeof listShape>>

/** False on a rebranded deployment, which does not list About Thunderbolt. */
const keepsThunderboltName = () => selectOperatorAppName(useConfigStore.getState().config) === undefined

/** The skills a deployment lists, the same as every in-app surface. */
const listedSkills = (rows: readonly Skill[]) => selectListedSkillRows(rows, keepsThunderboltName())

/** A page from the rows of a query that was asked for one more than `limit`. */
const pagedRows = <Row extends { id: string }, Item>(rows: Row[], limit: number, toItem: (row: Row) => Item) =>
  toPage(rows.slice(0, limit), rows.length > limit, toItem, (last) => ({ afterId: last.id }))

/** Registers the library tools: projects, tasks, skills, automations, agents and memory. */
export const registerLibraryTools = (server: McpServer, { db, getAccess }: McpServerDeps) => {
  server.registerTool(
    'list_projects',
    { description: 'List projects, ordered by id.', inputSchema: listShape, annotations: readOnly },
    withAccess(getAccess, async ({ limit, cursor }: ListArgs) =>
      pagedRows(await getProjectsPage(db, { limit: limit + 1, afterId: decodeAfterId(cursor) }), limit, (project) => ({
        id: project.id,
        name: project.name,
        description: project.description,
        pinned: project.pinnedOrder !== null,
      })),
    ),
  )

  server.registerTool(
    'get_project',
    {
      description: 'Get one project with its instructions. Long instructions come in chunks.',
      inputSchema: { id: z.string(), offset: offsetSchema },
      annotations: readOnly,
    },
    withAccess(getAccess, async ({ id, offset }: { id: string; offset?: number }) => {
      const project = await getProject(db, id)
      if (!project) {
        throw new McpToolError('Project not found')
      }
      return {
        id: project.id,
        name: project.name,
        description: project.description,
        pinned: project.pinnedOrder !== null,
        instructions: chunkText(project.instructions ?? '', offset),
      }
    }),
  )

  const listTasksShape = { ...listShape, includeCompleted: z.boolean().optional() }
  server.registerTool(
    'list_tasks',
    {
      description: 'List tasks, ordered by id. Completed tasks are left out unless includeCompleted is true.',
      inputSchema: listTasksShape,
      annotations: readOnly,
    },
    withAccess(
      getAccess,
      async ({ limit, cursor, includeCompleted = false }: z.infer<z.ZodObject<typeof listTasksShape>>) =>
        pagedRows(
          await getTasksPage(db, { limit: limit + 1, afterId: decodeAfterId(cursor), includeCompleted }),
          limit,
          (task) => ({ id: task.id, item: task.item, isComplete: task.isComplete === 1, order: task.order }),
        ),
    ),
  )

  server.registerTool(
    'list_skills',
    { description: 'List skills, ordered by id.', inputSchema: listShape, annotations: readOnly },
    withAccess(getAccess, async ({ limit, cursor }: ListArgs) =>
      pagedRows(
        await getSkillsPage(db, {
          limit: limit + 1,
          afterId: decodeAfterId(cursor),
          keepsThunderboltName: keepsThunderboltName(),
        }),
        limit,
        (skill) => ({
          id: skill.id,
          name: skill.name,
          label: skill.label,
          description: skill.description,
          enabled: skill.enabled === 1,
        }),
      ),
    ),
  )

  const getSkillShape = { id: z.string().optional(), name: z.string().optional(), offset: offsetSchema }
  server.registerTool(
    'get_skill',
    {
      description:
        'Get one skill with its instruction, by id or by name (pass exactly one). A long instruction comes in chunks; pass nextOffset as offset for the next one.',
      inputSchema: getSkillShape,
      annotations: readOnly,
    },
    withAccess(getAccess, async ({ id, name, offset }: z.infer<z.ZodObject<typeof getSkillShape>>) => {
      if ((id === undefined) === (name === undefined)) {
        throw new McpToolError('Pass exactly one of id or name')
      }
      const found = id === undefined ? await getSkillByName(db, name as string) : await getSkill(db, id)
      const skill = found ? listedSkills([found])[0] : undefined
      if (!skill) {
        throw new McpToolError('Skill not found')
      }
      return {
        id: skill.id,
        name: skill.name,
        label: skill.label,
        description: skill.description,
        enabled: skill.enabled === 1,
        ...chunkText(skill.instruction ?? '', offset),
      }
    }),
  )

  server.registerTool(
    'list_automations',
    {
      description: 'List automations with their triggers, ordered by id.',
      inputSchema: listShape,
      annotations: readOnly,
    },
    withAccess(getAccess, async ({ limit, cursor }: ListArgs) =>
      pagedRows(
        await getAutomationsPage(db, { limit: limit + 1, afterId: decodeAfterId(cursor) }),
        limit,
        (automation) => ({
          id: automation.id,
          title: automation.title,
          modelId: automation.modelId,
          triggers: automation.triggers.map((trigger) => ({
            type: trigger.triggerType,
            time: trigger.triggerTime,
            enabled: trigger.isEnabled === 1,
          })),
        }),
      ),
    ),
  )

  server.registerTool(
    'get_automation',
    {
      description:
        'Get one automation with its prompt. A long prompt comes in chunks; pass nextOffset as offset for the next one.',
      inputSchema: { id: z.string(), offset: offsetSchema },
      annotations: readOnly,
    },
    withAccess(getAccess, async ({ id, offset }: { id: string; offset?: number }) => {
      const [prompt, triggers] = await Promise.all([getPrompt(db, id), getAllTriggersForPrompt(db, id)])
      if (!prompt) {
        throw new McpToolError('Automation not found')
      }
      return {
        id: prompt.id,
        title: prompt.title,
        modelId: prompt.modelId,
        triggers: triggers.map((trigger) => ({
          type: trigger.triggerType,
          time: trigger.triggerTime,
          enabled: trigger.isEnabled === 1,
        })),
        ...chunkText(prompt.prompt ?? '', offset),
      }
    }),
  )

  server.registerTool(
    'list_agents',
    { description: 'List agents, ordered by id.', inputSchema: listShape, annotations: readOnly },
    withAccess(getAccess, async ({ limit, cursor }: ListArgs) =>
      pagedById(
        await loadAllAgents(db, { includeBuiltIn: await loadBuiltInAgentIncluded(db) }),
        { limit, cursor },
        (agent) => ({ id: agent.id, name: agent.name, type: agent.type, description: agent.description }),
      ),
    ),
  )

  server.registerTool(
    'get_memory',
    {
      description: "Read the user's saved memory document. Long memory comes in chunks.",
      inputSchema: { offset: offsetSchema },
      annotations: readOnly,
    },
    withAccess(getAccess, async ({ offset }: { offset?: number }) => {
      try {
        return chunkText((await getSavedMemoryForExternalRead(db)).content, offset)
      } catch (error) {
        throw error instanceof MemoryDisabledError
          ? new McpToolError('Saved memory is off or unavailable in Thunderbolt.')
          : error
      }
    }),
  )
}
