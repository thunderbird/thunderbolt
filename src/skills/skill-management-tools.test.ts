/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'bun:test'
import type { ToolCallOptions } from 'ai'
import { useChatStore, type ChatSession } from '@/chats/chat-store'
import { createSkill, getAllSkills, getSkillByName, softDeleteSkill, updateSkill } from '@/dal/skills'
import { resetTestDatabase, setupTestDatabase, teardownTestDatabase } from '@/dal/test-utils'
import { getDb } from '@/db/database'
import { defaultSkillManageSkills, defaultSkillWeather } from '@/defaults/skills'
import { skillsTable } from '@/db/tables'
import { getClock } from '@/testing-library'
import { createSkillManagementTools } from './skill-management-tools'
import type { SkillChange, SkillChangeOutcome, SkillChangeValues } from './skill-change'

const chatId = 'chat-a'
const options: ToolCallOptions = { toolCallId: 'call', messages: [] }

const queueOf = () => useChatStore.getState().sessions.get(chatId)?.skillChangeQueue ?? []

/** Wait for the tool to put its confirmation on screen, then answer it. */
const answer = async (outcome: SkillChangeOutcome, values?: SkillChangeValues): Promise<SkillChange> => {
  while (queueOf().length === 0) {
    await getClock().tickAsync(0)
  }
  const [head] = queueOf()
  head!.decide(outcome, values)
  return head!.change
}

/** Wait for the card, let something else change the library, then answer it. */
const answerAfter = async (change: () => Promise<void>, outcome: SkillChangeOutcome) => {
  while (queueOf().length === 0) {
    await getClock().tickAsync(0)
  }
  await change()
  queueOf()[0]!.decide(outcome)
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
    sessions: new Map([[chatId, { id: chatId, skillChangeQueue: [] } as unknown as ChatSession]]),
  })
})
afterEach(() => useChatStore.setState({ sessions: new Map() }))

describe('create_skill', () => {
  const input = { name: 'weekly-report', label: 'Weekly Report', description: 'When asked', instruction: 'Do it' }

  it('saves nothing until the user approves, then saves the skill', async () => {
    const result = run('create_skill', input)
    const change = await answer('approved')
    await result

    expect(change).toEqual({ kind: 'create', ...input })
    expect((await getSkillByName(getDb(), 'weekly-report'))?.instruction).toBe('Do it')
  })

  it.each(['denied', 'expired', 'unavailable'] as const)('saves nothing when the outcome is %s', async (outcome) => {
    const result = run('create_skill', input)
    await answer(outcome)

    expect(await result).toMatch(/nothing was saved/i)
    expect(await getSkillByName(getDb(), 'weekly-report')).toBeNull()
  })

  it('rejects an invalid slug and a taken name without asking the user', async () => {
    await seed('taken')

    await expect(run('create_skill', { ...input, name: 'Bad Slug' })).rejects.toThrow()
    await expect(run('create_skill', { ...input, name: 'taken' })).rejects.toThrow('already exists')
    expect(queueOf()).toHaveLength(0)
  })

  it('reports unavailable when the chat has no live session', async () => {
    useChatStore.setState({ sessions: new Map() })

    expect(await run('create_skill', input)).toContain('could not be asked')
    expect(await getSkillByName(getDb(), 'weekly-report')).toBeNull()
  })
})

describe('a user who edits the proposal in the panel', () => {
  const input = { name: 'weekly-report', label: 'Weekly Report', description: 'When asked', instruction: 'Do it' }

  it('saves what the user approved, and tells the model it was edited', async () => {
    const result = run('create_skill', input)
    await answer('approved', { ...input, name: 'status-report', instruction: 'Do it briefly' })
    const reply = JSON.parse(await result)

    expect(reply).toMatchObject({ status: 'created', editedByUser: true, skill: { name: 'status-report' } })
    expect((await getSkillByName(getDb(), 'status-report'))?.instruction).toBe('Do it briefly')
    expect(await getSkillByName(getDb(), 'weekly-report')).toBeNull()
  })

  it('does not flag an approval that kept the proposal as it was', async () => {
    const result = run('create_skill', input)
    await answer('approved', input)

    expect(JSON.parse(await result).editedByUser).toBeUndefined()
  })

  it('does not flag an approval that differs only by the whitespace the form trims', async () => {
    const result = run('create_skill', { ...input, instruction: 'Do it\n' })
    await answer('approved', input)

    expect(JSON.parse(await result).editedByUser).toBeUndefined()
  })

  it('keeps the saved whitespace of a field the user did not touch', async () => {
    await seed('notes')
    await updateSkill(getDb(), (await getSkillByName(getDb(), 'notes'))!.id, { instruction: '  indented\n' })
    const result = run('update_skill', { name: 'notes', description: 'new description' })
    await answer('approved', {
      name: 'notes',
      label: 'Label notes',
      description: 'new description',
      instruction: 'indented',
    })

    expect(JSON.parse(await result)).toMatchObject({ status: 'updated' })
    expect((await getSkillByName(getDb(), 'notes'))?.instruction).toBe('  indented\n')
  })

  it("keeps the agent's whitespace change when the user edits another field", async () => {
    await seed('notes')
    await updateSkill(getDb(), (await getSkillByName(getDb(), 'notes'))!.id, { instruction: '    Do x' })
    const result = run('update_skill', { name: 'notes', instruction: 'Do x' })
    await answer('approved', { name: 'notes', label: 'Renamed label', description: 'desc notes', instruction: 'Do x' })

    expect(JSON.parse(await result)).toMatchObject({ status: 'updated' })
    expect((await getSkillByName(getDb(), 'notes'))?.instruction).toBe('Do x')
  })

  it('checks the slug in the panel against the library', async () => {
    await seed('taken')
    const result = run('create_skill', input)
    while (queueOf().length === 0) {
      await getClock().tickAsync(0)
    }
    const { validate } = queueOf()[0]!

    expect(await validate!({ ...input, name: 'taken' })).toMatch(/already exists/)
    expect(await validate!({ ...input, name: 'Bad Slug' })).not.toBeNull()
    expect(await validate!({ ...input, name: 'free' })).toBeNull()
    queueOf()[0]!.decide('denied')
    await result
  })

  it('saves nothing when the slug the user chose was taken meanwhile', async () => {
    const result = run('create_skill', input)
    while (queueOf().length === 0) {
      await getClock().tickAsync(0)
    }
    await seed('late')
    queueOf()[0]!.decide('approved', { ...input, name: 'late' })

    expect(await result).toMatch(/already exists.*nothing was saved/i)
    expect(await getSkillByName(getDb(), 'weekly-report')).toBeNull()
  })

  it('applies the edits to an update, including a slug the user changed', async () => {
    await seed('notes')
    const result = run('update_skill', { name: 'notes', instruction: 'new' })
    await answer('approved', {
      name: 'daily-notes',
      label: 'Label notes',
      description: 'desc notes',
      instruction: 'new, edited',
    })
    const reply = JSON.parse(await result)

    expect(reply).toMatchObject({ status: 'updated', editedByUser: true, staleMentionsOf: '/notes' })
    expect(await getSkillByName(getDb(), 'notes')).toBeNull()
    expect((await getSkillByName(getDb(), 'daily-notes'))?.instruction).toBe('new, edited')
  })

  it('writes nothing when the user edits an update back to the current skill', async () => {
    await seed('notes')
    const result = run('update_skill', { name: 'notes', instruction: 'new' })
    await answer('approved', {
      name: 'notes',
      label: 'Label notes',
      description: 'desc notes',
      instruction: 'instruction notes',
    })

    expect(await result).toMatch(/nothing was saved/i)
  })
})

describe('view_skill', () => {
  const requestOf = () => useChatStore.getState().sessions.get(chatId)?.skillViewRequest

  it('asks the chat to open the skill, without a confirmation card', async () => {
    await seed('notes')

    const reply = JSON.parse(await run('view_skill', { name: 'notes' }))

    expect(reply).toEqual({ status: 'shown', name: 'notes', label: 'Label notes' })
    expect(requestOf()?.name).toBe('notes')
    expect(queueOf()).toEqual([])
  })

  it('fails for a skill that does not exist or is built in', async () => {
    await getDb().insert(skillsTable).values(defaultSkillWeather)

    await expect(run('view_skill', { name: 'missing' })).rejects.toThrow('not found')
    await expect(run('view_skill', { name: 'weather' })).rejects.toThrow('built in')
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

describe('update_skill', () => {
  it('shows before and after, and writes only the changed fields', async () => {
    await seed('notes')
    const result = run('update_skill', { name: 'notes', instruction: 'new text', description: 'desc notes' })
    const change = await answer('approved')
    await result

    expect(change).toEqual({
      kind: 'update',
      name: 'notes',
      rename: undefined,
      dependents: [],
      before: { label: 'Label notes', description: 'desc notes', instruction: 'instruction notes' },
      after: { label: 'Label notes', description: 'desc notes', instruction: 'new text' },
    })
    const stored = await getSkillByName(getDb(), 'notes')
    expect(stored?.instruction).toBe('new text')
    expect(stored?.label).toBe('Label notes')
  })

  it('leaves the skill alone when denied', async () => {
    await seed('notes')
    const result = run('update_skill', { name: 'notes', instruction: 'new text' })
    await answer('denied')

    expect(await result).toContain('declined')
    expect((await getSkillByName(getDb(), 'notes'))?.instruction).toBe('instruction notes')
  })

  it('refuses a missing skill, a built-in skill and a no-op without asking', async () => {
    await getDb().insert(skillsTable).values(defaultSkillWeather)

    await expect(run('update_skill', { name: 'ghost', instruction: 'x' })).rejects.toThrow('not found')
    await expect(run('update_skill', { name: 'weather', instruction: 'x' })).rejects.toThrow('built in')
    await seed('notes')
    await expect(run('update_skill', { name: 'notes', instruction: 'instruction notes' })).rejects.toThrow(
      'Nothing to change',
    )
    expect(queueOf()).toHaveLength(0)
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
  it('renames in place, keeping the id, and warns about skills that mention the old slug', async () => {
    const skill = await seed('old-name')
    await seed('caller', { instruction: 'run /old-name first' })
    const result = run('update_skill', { name: 'old-name', newName: 'new-name' })
    const change = await answer('approved')

    expect(change).toMatchObject({
      kind: 'update',
      name: 'old-name',
      rename: { to: 'new-name' },
      dependents: ['caller'],
    })
    expect(JSON.parse(await result)).toEqual({
      status: 'updated',
      staleMentionsOf: '/old-name',
      stillMentionedBy: ['caller'],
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
  })

  it('refuses an invalid or taken new slug without asking', async () => {
    await seed('old-name')
    await seed('taken')

    await expect(run('update_skill', { name: 'old-name', newName: 'Bad Slug' })).rejects.toThrow()
    await expect(run('update_skill', { name: 'old-name', newName: 'taken' })).rejects.toThrow('already exists')
    expect(queueOf()).toHaveLength(0)
  })

  it('keeps the old slug when the rename is denied', async () => {
    await seed('old-name')
    const result = run('update_skill', { name: 'old-name', newName: 'new-name' })
    await answer('denied')
    await result

    expect(await getSkillByName(getDb(), 'old-name')).not.toBeNull()
  })
})

describe('delete_skill', () => {
  it('names the skills that mention it, then soft-deletes on approval', async () => {
    await seed('target')
    await seed('caller', { instruction: 'first run /target' })
    const result = run('delete_skill', { name: 'target' })
    const change = await answer('approved')

    expect(change).toMatchObject({ kind: 'delete', name: 'target', dependents: ['caller'] })
    expect(JSON.parse(await result)).toEqual({ status: 'deleted', name: 'target', stillMentionedBy: ['caller'] })
    expect(await getSkillByName(getDb(), 'target')).toBeNull()
    expect((await getAllSkills(getDb())).map(({ name }) => name)).toEqual(['caller'])
  })

  it('keeps the skill when denied and refuses built-in skills', async () => {
    await seed('target')
    await getDb().insert(skillsTable).values(defaultSkillWeather)
    const result = run('delete_skill', { name: 'target' })
    await answer('denied')
    await result

    expect(await getSkillByName(getDb(), 'target')).not.toBeNull()
    await expect(run('delete_skill', { name: 'weather' })).rejects.toThrow('built in')
  })
})

describe('a stopped turn', () => {
  it('takes the card down and writes nothing when the turn aborts while it waits', async () => {
    await seed('notes')
    const controller = new AbortController()
    const result = run(
      'update_skill',
      { name: 'notes', instruction: 'new text' },
      { ...options, abortSignal: controller.signal },
    )
    while (queueOf().length === 0) {
      await getClock().tickAsync(0)
    }

    controller.abort()

    await expect(result).rejects.toThrow()
    expect(queueOf()).toHaveLength(0)
    expect((await getSkillByName(getDb(), 'notes'))?.instruction).toBe('instruction notes')
  })

  it('writes nothing when the turn was stopped just as the user approved', async () => {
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

  it('does not ask at all when the turn is already stopped', async () => {
    const controller = new AbortController()
    controller.abort()

    await expect(
      run(
        'create_skill',
        { name: 'weekly-report', label: 'W', description: 'd', instruction: 'i' },
        { ...options, abortSignal: controller.signal },
      ),
    ).rejects.toThrow()
    expect(queueOf()).toHaveLength(0)
    expect(await getSkillByName(getDb(), 'weekly-report')).toBeNull()
  })
})

describe('a skill that changes while the user decides', () => {
  const changedMessage = /changed or was deleted while waiting/

  it('does not overwrite an edit made meanwhile', async () => {
    const skill = await seed('notes')
    const result = run('update_skill', { name: 'notes', instruction: 'agent text' })
    await answerAfter(async () => {
      await updateSkill(getDb(), skill.id, { instruction: 'edited elsewhere' })
    }, 'approved')

    expect(await result).toMatch(changedMessage)
    expect((await getSkillByName(getDb(), 'notes'))?.instruction).toBe('edited elsewhere')
  })

  it('does not revive a skill deleted meanwhile', async () => {
    const skill = await seed('notes')
    const result = run('update_skill', { name: 'notes', newName: 'renamed', instruction: 'agent text' })
    await answerAfter(async () => {
      await softDeleteSkill(getDb(), skill.id)
    }, 'approved')

    expect(await result).toMatch(changedMessage)
    expect(await getSkillByName(getDb(), 'renamed')).toBeNull()
    expect(await getAllSkills(getDb())).toHaveLength(0)
  })

  it('does not delete text the user never saw', async () => {
    const skill = await seed('notes')
    const result = run('delete_skill', { name: 'notes' })
    await answerAfter(async () => {
      await updateSkill(getDb(), skill.id, { description: 'edited elsewhere' })
    }, 'approved')

    expect(await result).toMatch(changedMessage)
    expect((await getSkillByName(getDb(), 'notes'))?.description).toBe('edited elsewhere')
  })
})
