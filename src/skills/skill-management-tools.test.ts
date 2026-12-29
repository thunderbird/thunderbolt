/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'bun:test'
import type { ToolCallOptions } from 'ai'
import { useChatStore, type ChatSession } from '@/chats/chat-store'
import { createSkill, getAllSkills, getSkillByName, softDeleteSkill, updateSkill } from '@/dal/skills'
import { resetTestDatabase, setupTestDatabase, teardownTestDatabase } from '@/dal/test-utils'
import { getDb } from '@/db/database'
import { useConfigStore } from '@/api/config-store'
import { defaultSkillAboutThunderbolt, defaultSkillManageSkills, defaultSkillWeather } from '@/defaults/skills'
import { skillsTable } from '@/db/tables'
import { getClock } from '@/testing-library'
import { createSkillManagementTools } from './skill-management-tools'
import type { SkillDelete, SkillDeleteOutcome } from './skill-delete'

const chatId = 'chat-a'
const options: ToolCallOptions = { toolCallId: 'call', messages: [] }

const queueOf = () => useChatStore.getState().sessions.get(chatId)?.skillDeleteQueue ?? []
const requestOf = () => useChatStore.getState().sessions.get(chatId)?.skillViewRequest

/** Wait for the tool to put its warning on screen, optionally let something else change the library, then answer it. */
const answer = async (outcome: SkillDeleteOutcome, meanwhile?: () => Promise<void>): Promise<SkillDelete> => {
  while (queueOf().length === 0) {
    await getClock().tickAsync(0)
  }
  await meanwhile?.()
  const [head] = queueOf()
  head!.decide(outcome)
  return head!.skill
}

const tools = () => createSkillManagementTools({ db: getDb(), chatThreadId: chatId })
const run = (name: string, input: unknown, callOptions: ToolCallOptions = options) =>
  (tools()[name] as { execute: (input: unknown, options: ToolCallOptions) => Promise<string> }).execute(
    input,
    callOptions,
  )

const seed = (name: string, extra: { instruction?: string } = {}) =>
  createSkill(getDb(), {
    name,
    label: `Label ${name}`,
    description: `desc ${name}`,
    instruction: extra.instruction ?? `instruction ${name}`,
  })

beforeAll(async () => {
  await setupTestDatabase()
})
afterAll(async () => {
  await teardownTestDatabase()
})
beforeEach(async () => {
  await resetTestDatabase()
  useChatStore.setState({
    sessions: new Map([[chatId, { id: chatId, skillDeleteQueue: [] } as unknown as ChatSession]]),
  })
})
afterEach(() => useChatStore.setState({ sessions: new Map() }))

describe('create_skill', () => {
  const input = { name: 'weekly-report', label: 'Weekly Report', description: 'When asked', instruction: 'Do it' }

  it('saves the skill at once and opens it for the user to review', async () => {
    const reply = JSON.parse(await run('create_skill', input))

    expect(reply).toEqual({
      status: 'created',
      skill: {
        name: 'weekly-report',
        label: 'Weekly Report',
        description: 'When asked',
        instruction: 'Do it',
        enabled: true,
      },
      shownToUser: true,
    })
    expect((await getSkillByName(getDb(), 'weekly-report'))?.instruction).toBe('Do it')
    expect(requestOf()?.name).toBe('weekly-report')
    expect(requestOf()?.skillId).toBe((await getSkillByName(getDb(), 'weekly-report'))?.id)
    expect(queueOf()).toHaveLength(0)
  })

  it('saves the text exactly as sent, whitespace included', async () => {
    await run('create_skill', { ...input, instruction: 'Do it\n' })

    expect((await getSkillByName(getDb(), 'weekly-report'))?.instruction).toBe('Do it\n')
  })

  it('rejects an invalid slug and a taken name without saving or showing anything', async () => {
    await seed('taken')

    await expect(run('create_skill', { ...input, name: 'Bad Slug' })).rejects.toThrow()
    await expect(run('create_skill', { ...input, name: 'taken' })).rejects.toThrow('already exists')
    expect(await getAllSkills(getDb())).toHaveLength(1)
    expect(requestOf()).toBeUndefined()
  })

  it('saves one skill when two calls race for the same slug', async () => {
    const results = await Promise.allSettled([run('create_skill', input), run('create_skill', input)])

    expect(results.map(({ status }) => status).sort()).toEqual(['fulfilled', 'rejected'])
    expect((await getAllSkills(getDb())).filter(({ name }) => name === 'weekly-report')).toHaveLength(1)
  })

  it('lets a rename and a create racing for one slug take it only once', async () => {
    await seed('notes')
    const results = await Promise.allSettled([
      run('update_skill', { name: 'notes', newName: 'weekly-report' }),
      run('create_skill', input),
    ])

    expect(results.map(({ status }) => status)).toEqual(['fulfilled', 'rejected'])
    expect((await getAllSkills(getDb())).filter(({ name }) => name === 'weekly-report')).toHaveLength(1)
  })

  it('keeps writing after a call fails', async () => {
    await expect(run('create_skill', { ...input, name: 'Bad Slug' })).rejects.toThrow()

    expect(JSON.parse(await run('create_skill', input)).status).toBe('created')
  })

  it('still saves when the chat is not open, and says the skill was not shown', async () => {
    useChatStore.setState({ sessions: new Map() })

    expect(JSON.parse(await run('create_skill', input)).shownToUser).toBe(false)
    expect(await getSkillByName(getDb(), 'weekly-report')).not.toBeNull()
  })
})

describe('view_skill', () => {
  const requestOf = () => useChatStore.getState().sessions.get(chatId)?.skillViewRequest

  it('asks the chat to open the skill', async () => {
    await seed('notes')

    const reply = JSON.parse(await run('view_skill', { name: 'notes' }))

    expect(reply).toEqual({ status: 'shown', name: 'notes', label: 'Label notes' })
    expect(requestOf()?.name).toBe('notes')
    expect(queueOf()).toEqual([])
  })

  it('fails for a skill that does not exist or is built in', async () => {
    await getDb().insert(skillsTable).values(defaultSkillWeather)

    await expect(run('view_skill', { name: 'missing' })).rejects.toThrow('not found')
    await expect(run('view_skill', { name: 'weather' })).rejects.toThrow(
      'Skill "weather" is built in, so it cannot be opened here. To use its instructions, call the skill tool with this name.',
    )
    expect(requestOf()).toBeUndefined()
  })

  it('reports that nothing was shown when the chat is not open', async () => {
    await seed('notes')
    useChatStore.setState({ sessions: new Map() })

    expect(await run('view_skill', { name: 'notes' })).toMatch(/could not be shown/)
  })
})

describe('get_skill', () => {
  it('returns the saved label, description and instruction, fresh and without asking', async () => {
    const skill = await seed('notes')
    await updateSkill(getDb(), skill.id, { description: 'edited description', enabled: 0 })

    expect(JSON.parse(await run('get_skill', { name: 'notes' }))).toEqual({
      name: 'notes',
      label: 'Label notes',
      description: 'edited description',
      instruction: 'instruction notes',
      enabled: false,
    })
    expect(queueOf()).toHaveLength(0)
  })

  it('refuses a missing skill and a built-in skill', async () => {
    await getDb().insert(skillsTable).values(defaultSkillWeather)

    await expect(run('get_skill', { name: 'ghost' })).rejects.toThrow('not found')
    await expect(run('get_skill', { name: 'weather' })).rejects.toThrow('built in')
  })
})

describe('list_skills', () => {
  it('lists every saved skill with its description and built-in flag, without instructions', async () => {
    await seed('notes')
    await getDb().insert(skillsTable).values(defaultSkillWeather)

    const listed = JSON.parse(await run('list_skills', {}))

    expect(listed.map(({ name }: { name: string }) => name)).toEqual(['notes', 'weather'])
    expect(listed[0]).toEqual({
      name: 'notes',
      label: 'Label notes',
      description: 'desc notes',
      enabled: true,
      builtIn: false,
    })
    expect(listed[1].builtIn).toBe(true)
  })
})

describe('list_skills with a built-in this build does not ship (THU-1575)', () => {
  it('leaves it out and cannot get it by name', async () => {
    const unknown = { ...defaultSkillWeather, id: '01996330-0000-7000-8000-000000000099', name: 'future-guide' }
    await getDb().insert(skillsTable).values([unknown, defaultSkillWeather])

    const names = JSON.parse(await run('list_skills', {})).map(({ name }: { name: string }) => name)
    expect(names).toEqual(['weather'])
    await expect(run('get_skill', { name: 'future-guide' })).rejects.toThrow('was not found')
  })
})

describe('list_skills on a rebranded deployment', () => {
  afterEach(() => useConfigStore.setState({ config: {} }))

  it('leaves out About Thunderbolt, as Settings does', async () => {
    await getDb().insert(skillsTable).values([defaultSkillAboutThunderbolt, defaultSkillWeather])
    const names = async () => JSON.parse(await run('list_skills', {})).map(({ name }: { name: string }) => name)
    expect(await names()).toEqual(['about-thunderbolt', 'weather'])

    useConfigStore.setState({ config: { branding: { appName: 'Acme AI' } } })
    expect(await names()).toEqual(['weather'])
  })
})

describe('update_skill', () => {
  it('writes only the changed fields at once and opens the skill', async () => {
    await seed('notes')

    const reply = JSON.parse(
      await run('update_skill', { name: 'notes', instruction: 'new text', description: 'desc notes' }),
    )

    expect(reply).toMatchObject({
      status: 'updated',
      skill: { name: 'notes', instruction: 'new text' },
      shownToUser: true,
    })
    const stored = await getSkillByName(getDb(), 'notes')
    expect(stored?.instruction).toBe('new text')
    expect(stored?.label).toBe('Label notes')
    expect(requestOf()?.name).toBe('notes')
    expect(queueOf()).toHaveLength(0)
  })

  it('refuses a missing skill, a built-in skill and a no-op without writing', async () => {
    await getDb().insert(skillsTable).values(defaultSkillWeather)

    await expect(run('update_skill', { name: 'ghost', instruction: 'x' })).rejects.toThrow('not found')
    await expect(run('update_skill', { name: 'weather', instruction: 'x' })).rejects.toThrow('built in')
    await seed('notes')
    await expect(run('update_skill', { name: 'notes', instruction: 'instruction notes' })).rejects.toThrow(
      'Nothing to change',
    )
    expect(requestOf()).toBeUndefined()
  })
})

describe('the manage-skills guide', () => {
  it('is built in: the agent can neither change nor delete it', async () => {
    await getDb().insert(skillsTable).values(defaultSkillManageSkills)

    await expect(run('update_skill', { name: 'manage-skills', instruction: 'x' })).rejects.toThrow('built in')
    await expect(run('delete_skill', { name: 'manage-skills' })).rejects.toThrow('built in')
    expect(queueOf()).toHaveLength(0)
  })

  it("owns its name when a user's own row has the same slug, so that row is never edited or shown in its place", async () => {
    // A reconcile insert skips the DAL's name check, so an account that had its own /manage-skills keeps both rows.
    const own = { ...defaultSkillManageSkills, id: 'user-manage', instruction: 'My own rules.', defaultHash: null }
    await getDb().insert(skillsTable).values([own, defaultSkillManageSkills])

    await expect(run('get_skill', { name: 'manage-skills' })).rejects.toThrow('built in')
    await expect(run('update_skill', { name: 'manage-skills', instruction: 'x' })).rejects.toThrow('built in')
    const listed = JSON.parse(await run('list_skills', {}))
    expect(listed).toHaveLength(1)
    expect(listed[0]).toMatchObject({ name: 'manage-skills', builtIn: true })
    expect(queueOf()).toHaveLength(0)
  })
})

describe('update_skill renaming', () => {
  it('renames in place, keeping the id, opens it under the new slug, and warns about stale mentions', async () => {
    const skill = await seed('old-name')
    await seed('caller', { instruction: 'run /old-name first' })

    expect(JSON.parse(await run('update_skill', { name: 'old-name', newName: 'new-name' }))).toEqual({
      status: 'updated',
      staleMentionsOf: '/old-name',
      stillMentionedBy: ['caller'],
      shownToUser: true,
      skill: {
        name: 'new-name',
        label: 'Label old-name',
        description: 'desc old-name',
        instruction: 'instruction old-name',
        enabled: true,
      },
    })
    expect(await getSkillByName(getDb(), 'old-name')).toBeNull()
    expect((await getSkillByName(getDb(), 'new-name'))?.id).toBe(skill.id)
    expect(requestOf()?.name).toBe('new-name')
  })

  it('refuses an invalid or taken new slug without writing', async () => {
    await seed('old-name')
    await seed('taken')

    await expect(run('update_skill', { name: 'old-name', newName: 'Bad Slug' })).rejects.toThrow()
    await expect(run('update_skill', { name: 'old-name', newName: 'taken' })).rejects.toThrow('already exists')
    expect(await getSkillByName(getDb(), 'old-name')).not.toBeNull()
  })
})

describe('delete_skill', () => {
  it('asks with the warning, naming the skills that mention it, then soft-deletes on approval', async () => {
    await seed('target')
    await seed('caller', { instruction: 'first run /target' })
    const result = run('delete_skill', { name: 'target' })
    const asked = await answer('approved')

    expect(asked).toEqual({ name: 'target', label: 'Label target', dependents: ['caller'] })
    expect(JSON.parse(await result)).toEqual({ status: 'deleted', name: 'target', stillMentionedBy: ['caller'] })
    expect(await getSkillByName(getDb(), 'target')).toBeNull()
    expect((await getAllSkills(getDb())).map(({ name }) => name)).toEqual(['caller'])
    expect(requestOf()).toBeUndefined()
  })

  it.each(['denied', 'expired', 'unavailable'] as const)('keeps the skill when the outcome is %s', async (outcome) => {
    await seed('target')
    const result = run('delete_skill', { name: 'target' })
    await answer(outcome)

    expect(await result).toMatch(/skill was kept/)
    expect(await getSkillByName(getDb(), 'target')).not.toBeNull()
  })

  it('refuses a built-in skill without asking', async () => {
    await getDb().insert(skillsTable).values(defaultSkillWeather)

    await expect(run('delete_skill', { name: 'weather' })).rejects.toThrow('built in')
    expect(queueOf()).toHaveLength(0)
  })

  it('keeps the skill when the chat has no live session to ask in', async () => {
    await seed('target')
    useChatStore.setState({ sessions: new Map() })

    expect(await run('delete_skill', { name: 'target' })).toMatch(/could not be asked/)
    expect(await getSkillByName(getDb(), 'target')).not.toBeNull()
  })

  it('does not delete text the user never saw', async () => {
    const skill = await seed('notes')
    const result = run('delete_skill', { name: 'notes' })
    await answer('approved', async () => {
      await updateSkill(getDb(), skill.id, { description: 'edited elsewhere' })
    })

    expect(await result).toMatch(/changed or was deleted while waiting/)
    expect((await getSkillByName(getDb(), 'notes'))?.description).toBe('edited elsewhere')
  })

  it('reports a skill deleted elsewhere while waiting instead of deleting again', async () => {
    const skill = await seed('notes')
    const result = run('delete_skill', { name: 'notes' })
    await answer('approved', async () => {
      await softDeleteSkill(getDb(), skill.id)
    })

    expect(await result).toMatch(/changed or was deleted while waiting/)
  })
})

describe('a stopped turn', () => {
  it('takes the warning down and deletes nothing when the turn aborts while it waits', async () => {
    await seed('notes')
    const controller = new AbortController()
    const result = run('delete_skill', { name: 'notes' }, { ...options, abortSignal: controller.signal })
    while (queueOf().length === 0) {
      await getClock().tickAsync(0)
    }

    controller.abort()

    await expect(result).rejects.toThrow()
    expect(queueOf()).toHaveLength(0)
    expect(await getSkillByName(getDb(), 'notes')).not.toBeNull()
  })

  it('deletes nothing when the turn was stopped just as the user confirmed', async () => {
    await seed('notes')
    const controller = new AbortController()
    const result = run('delete_skill', { name: 'notes' }, { ...options, abortSignal: controller.signal })
    while (queueOf().length === 0) {
      await getClock().tickAsync(0)
    }

    const [head] = queueOf()
    head!.decide('approved')
    controller.abort()

    await expect(result).rejects.toThrow()
    expect(await getSkillByName(getDb(), 'notes')).not.toBeNull()
  })
})
