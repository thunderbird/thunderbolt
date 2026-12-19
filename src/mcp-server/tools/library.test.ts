/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'bun:test'
import { useConfigStore } from '@/api/config-store'
import { updateSettings } from '@/dal/settings'
import { resetTestDatabase, setupTestDatabase, teardownTestDatabase } from '@/dal/test-utils'
import { getDb } from '@/db/database'
import { projectsTable, promptsTable, skillsTable, tasksTable } from '@/db/tables'
import { builtInSkillIdPrefix } from '@/defaults/skills'
import { eq } from 'drizzle-orm'
import { callTool, idAt, seedWorld, testDeps } from '../test-helpers'

type Page = { items: Record<string, unknown>[]; nextCursor?: string }

beforeAll(setupTestDatabase)
afterAll(teardownTestDatabase)

let ids: Awaited<ReturnType<typeof seedWorld>>
beforeEach(async () => {
  await resetTestDatabase()
  ids = await seedWorld()
})

describe('projects', () => {
  it('lists and gets a project', async () => {
    const { items } = (await callTool(testDeps(), 'list_projects')).data as Page
    expect(items).toEqual([{ id: ids.project, name: 'Apollo', description: 'Moon', pinned: true }])
    const { data } = await callTool(testDeps(), 'get_project', { id: ids.project })
    expect(data).toMatchObject({
      name: 'Apollo',
      instructions: { text: 'Go to the moon', offset: 0, totalLength: 14 },
    })
    expect((await callTool(testDeps(), 'get_project', { id: 'nope' })).text).toBe('Project not found')
  })
})

describe('list_tasks', () => {
  it('leaves completed tasks out by default and includes them on request', async () => {
    const open = (await callTool(testDeps(), 'list_tasks')).data as Page
    expect(open.items).toEqual([{ id: ids.taskOpen, item: 'Buy milk', isComplete: false, order: 1 }])
    const all = (await callTool(testDeps(), 'list_tasks', { includeCompleted: true })).data as Page
    expect(all.items.map((item) => item.id)).toEqual([ids.taskOpen, ids.taskDone])
  })
})

describe('skills', () => {
  it('lists skills and gets one by id or by name', async () => {
    const { items } = (await callTool(testDeps(), 'list_skills')).data as Page
    expect(items).toContainEqual({
      id: ids.skill,
      name: 'my-skill',
      label: 'My skill',
      description: 'Does things',
      enabled: true,
    })
    const byName = await callTool(testDeps(), 'get_skill', { name: 'my-skill' })
    expect(byName.data).toMatchObject({ id: ids.skill, text: 'Do the things', offset: 0, totalLength: 13 })
    const byId = await callTool(testDeps(), 'get_skill', { id: ids.skill })
    expect(byId.data).toEqual(byName.data)
  })

  it('needs exactly one of id or name', async () => {
    expect((await callTool(testDeps(), 'get_skill', {})).isError).toBe(true)
    expect((await callTool(testDeps(), 'get_skill', { id: ids.skill, name: 'my-skill' })).isError).toBe(true)
    expect((await callTool(testDeps(), 'get_skill', { name: 'missing' })).text).toBe('Skill not found')
  })

  it('hides a built-in skill this build does not ship', async () => {
    const id = `${builtInSkillIdPrefix}ffffffffffff`
    await getDb()
      .insert(skillsTable)
      .values({ id, name: 'from-the-future', label: 'x', description: 'x', instruction: 'x', enabled: 1 })
    const { items } = (await callTool(testDeps(), 'list_skills')).data as Page
    expect(items.map((item) => item.id)).not.toContain(id)
    expect((await callTool(testDeps(), 'get_skill', { id })).isError).toBe(true)
    expect((await callTool(testDeps(), 'get_skill', { name: 'from-the-future' })).isError).toBe(true)
  })
})

describe('automations', () => {
  it('lists with triggers and gets the prompt', async () => {
    const { items } = (await callTool(testDeps(), 'list_automations')).data as Page
    expect(items).toEqual([
      { id: ids.prompt, title: 'Morning', modelId: 'm1', triggers: [{ type: 'time', time: '08:00', enabled: true }] },
    ])
    const { data } = await callTool(testDeps(), 'get_automation', { id: ids.prompt })
    expect(data).toMatchObject({
      id: ids.prompt,
      text: 'Say hi',
      offset: 0,
      totalLength: 6,
      triggers: [{ type: 'time', time: '08:00' }],
    })
    expect((await callTool(testDeps(), 'get_automation', { id: 'nope' })).text).toBe('Automation not found')
  })
})

describe('list_agents', () => {
  const original = useConfigStore.getState().config
  afterEach(() => useConfigStore.setState({ config: original }))

  it('lists the built-in agent', async () => {
    const { items } = (await callTool(testDeps(), 'list_agents')).data as Page
    expect(items.map((item) => item.id)).toContain('thunderbolt-built-in')
    expect(Object.keys(items[0]).sort()).toEqual(['description', 'id', 'name', 'type'])
  })

  it('omits the built-in agent when the deployment leaves it out', async () => {
    useConfigStore.setState({ config: { ...original, builtInAgentEnabled: false } })
    const { items } = (await callTool(testDeps(), 'list_agents')).data as Page
    expect(items.map((item) => item.id)).not.toContain('thunderbolt-built-in')
  })
})

describe('get_memory', () => {
  it('reads the memory document in chunks', async () => {
    await updateSettings(getDb(), { memory_content: 'likes tea' })
    expect((await callTool(testDeps(), 'get_memory')).data).toEqual({ text: 'likes tea', offset: 0, totalLength: 9 })
    expect((await callTool(testDeps(), 'get_memory', { offset: 6 })).data).toMatchObject({ text: 'tea', offset: 6 })
  })

  it('says so when saved memory is off', async () => {
    await updateSettings(getDb(), { memory_enabled: false, memory_content: 'secret-ish' })
    expect(await callTool(testDeps(), 'get_memory')).toMatchObject({
      isError: true,
      text: 'Saved memory is off or unavailable in Thunderbolt.',
    })
  })
})

describe('list pagination', () => {
  it('pages the in-memory lists by id with a cursor', async () => {
    const first = (await callTool(testDeps(), 'list_tasks', { includeCompleted: true, limit: 1 })).data as Page
    expect(first.items.map((item) => item.id)).toEqual([ids.taskOpen])
    const second = (
      await callTool(testDeps(), 'list_tasks', { includeCompleted: true, limit: 1, cursor: first.nextCursor })
    ).data as Page
    expect(second.items.map((item) => item.id)).toEqual([ids.taskDone])
    expect(second.nextCursor).toBeUndefined()
    expect((await callTool(testDeps(), 'list_tasks', { cursor: 'junk' })).text).toBe('Invalid cursor')
  })
})

type Chunk = { text: string; nextOffset?: number; totalLength: number }

/** Reads every chunk of a long-text tool and returns the joined text. */
const readAllChunks = async (name: string, args: Record<string, unknown>) => {
  let out = ''
  let offset: number | undefined = 0
  while (offset !== undefined) {
    const { data, isError } = await callTool(testDeps(), name, { ...args, offset })
    expect(isError).toBe(false)
    const chunk = data as Chunk
    out += chunk.text
    offset = chunk.nextOffset
  }
  return out
}

describe('long text', () => {
  it('walks a long skill instruction with nextOffset', async () => {
    const instruction = 'abcdefghij'.repeat(9_000)
    await getDb().update(skillsTable).set({ instruction }).where(eq(skillsTable.id, ids.skill))
    const first = (await callTool(testDeps(), 'get_skill', { id: ids.skill })).data as Chunk
    expect(first.text.length).toBeLessThan(instruction.length)
    expect(first.nextOffset).toBeDefined()
    expect(await readAllChunks('get_skill', { id: ids.skill })).toBe(instruction)
  })

  it('walks a long automation prompt with nextOffset', async () => {
    const prompt = 'abcdefghij'.repeat(9_000)
    await getDb().update(promptsTable).set({ prompt }).where(eq(promptsTable.id, ids.prompt))
    expect(await readAllChunks('get_automation', { id: ids.prompt })).toBe(prompt)
  })
})

describe('paging at scale', () => {
  const pageThrough = async (name: string, args: Record<string, unknown>) => {
    const seen: string[] = []
    const sizes: number[] = []
    let cursor: string | undefined
    do {
      const { data, isError } = await callTool(testDeps(), name, { ...args, cursor })
      expect(isError).toBe(false)
      const page = data as Page
      sizes.push(page.items.length)
      seen.push(...page.items.map((item) => item.id as string))
      cursor = page.nextCursor
    } while (cursor)
    return { seen, sizes }
  }

  const seedTasks = async (count: number) => {
    await getDb()
      .insert(tasksTable)
      .values(
        Array.from({ length: count }, (_, n) => ({ id: idAt(1_000 + n), item: `Open ${n}`, order: n, isComplete: 0 })),
      )
  }

  it('returns 50 items by default and up to 200 on request', async () => {
    await seedTasks(260)
    const page = (await callTool(testDeps(), 'list_tasks')).data as Page
    expect(page.items).toHaveLength(50)
    expect(page.nextCursor).toBeDefined()
    expect(((await callTool(testDeps(), 'list_tasks', { limit: 200 })).data as Page).items).toHaveLength(200)
    expect((await callTool(testDeps(), 'list_tasks', { limit: 201 })).isError).toBe(true)
  })

  it('pages through more than 50 open tasks without loss or repeats', async () => {
    await seedTasks(120)
    const { seen } = await pageThrough('list_tasks', {})
    expect(seen).toHaveLength(121)
    expect(new Set(seen).size).toBe(121)
  })

  it('treats blank tasks the same with and without includeCompleted', async () => {
    await getDb()
      .insert(tasksTable)
      .values({ id: idAt(900), item: '  ', order: 9, isComplete: 0 })
    const open = (await callTool(testDeps(), 'list_tasks')).data as Page
    const all = (await callTool(testDeps(), 'list_tasks', { includeCompleted: true })).data as Page
    expect(open.items.map((item) => item.id)).not.toContain(idAt(900))
    expect(all.items.map((item) => item.id)).not.toContain(idAt(900))
  })

  it('stops a page early at the size budget and pages on to the end', async () => {
    const total = 40
    await getDb()
      .insert(projectsTable)
      .values(
        Array.from({ length: total }, (_, n) => ({
          id: idAt(2_000 + n),
          name: `Project ${n}`,
          description: 'd'.repeat(5_000),
          instructions: '',
        })),
      )
    const first = (await callTool(testDeps(), 'list_projects')).data as Page
    expect(first.items.length).toBeLessThan(50)
    expect(first.items.length).toBeLessThan(total + 1)
    expect(first.nextCursor).toBeDefined()
    const { seen, sizes } = await pageThrough('list_projects', {})
    expect(sizes.length).toBeGreaterThan(1)
    expect(seen).toHaveLength(total + 1)
    expect(new Set(seen).size).toBe(total + 1)
  })
})
