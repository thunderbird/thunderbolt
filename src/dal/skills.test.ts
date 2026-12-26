/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { getDb } from '@/db/database'
import { skillsTable } from '@/db/tables'
import {
  builtInSkillIdPrefix,
  defaultSkillAboutThunderbolt,
  defaultSkillDailyBrief,
  defaultSkillOfficeXlsx,
  defaultSkillWeather,
} from '@/defaults/skills'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'bun:test'
import { eq } from 'drizzle-orm'
import { orgSkillNameMaxLength, orgSkillNamePattern } from '@shared/org-skills'
import {
  createSkill,
  getAllSkills,
  getPinnedSkills,
  getSkill,
  getSkillByName,
  getSkillsPage,
  getSkillsByIds,
  maxPinnedSkills,
  nextPinOrder,
  PinLimitExceededError,
  reorderPins,
  setEnabled,
  setPinned,
  SkillNameInvalidError,
  SkillNameTakenError,
  slugifySkillName,
  softDeleteSkill,
  updateSkill,
  validateSkillName,
  type UpdateSkillInput,
} from './skills'
import { resetTestDatabase, setupTestDatabase, teardownTestDatabase } from './test-utils'

beforeAll(async () => {
  await setupTestDatabase()
})

afterAll(async () => {
  await teardownTestDatabase()
})

beforeEach(async () => {
  await resetTestDatabase()
})

const seed = async (input: { name: string; label?: string; description?: string; instruction?: string }) =>
  createSkill(getDb(), {
    name: input.name,
    label: input.label ?? `Label for ${input.name}`,
    description: input.description ?? `desc for ${input.name}`,
    instruction: input.instruction ?? `instruction for ${input.name}`,
  })

/** Insert one stable widget contract for DAL mutation tests. */
const seedWidgetSkill = async () => {
  await getDb().insert(skillsTable).values(defaultSkillWeather)
  return defaultSkillWeather
}

describe('validateSkillName (AgentSkills spec)', () => {
  it('accepts canonical slugs', () => {
    expect(validateSkillName('meeting-notes')).toBeNull()
    expect(validateSkillName('a')).toBeNull()
    expect(validateSkillName('skill-1')).toBeNull()
    expect(validateSkillName('a'.repeat(64))).toBeNull()
  })

  it('rejects empty', () => {
    expect(validateSkillName('')).toMatch(/required/i)
  })

  it('rejects > 64 chars', () => {
    expect(validateSkillName('a'.repeat(65))).toMatch(/64 characters/)
  })

  it('rejects uppercase letters', () => {
    expect(validateSkillName('Meeting-Notes')).toMatch(/lowercase/i)
    expect(validateSkillName('meetingNotes')).toMatch(/lowercase/i)
  })

  it('rejects non-alphanumeric/hyphen characters', () => {
    expect(validateSkillName('meeting notes')).toMatch(/lowercase letters, numbers, and hyphens/i)
    expect(validateSkillName('meeting.notes')).toMatch(/lowercase letters, numbers, and hyphens/i)
    expect(validateSkillName('meeting_notes')).toMatch(/lowercase letters, numbers, and hyphens/i)
    expect(validateSkillName('café')).toMatch(/lowercase letters, numbers, and hyphens/i)
    expect(validateSkillName('/meeting-notes')).toMatch(/lowercase letters, numbers, and hyphens/i)
  })

  it('rejects leading or trailing hyphen', () => {
    expect(validateSkillName('-meeting')).toMatch(/start or end/i)
    expect(validateSkillName('meeting-')).toMatch(/start or end/i)
  })

  it('rejects consecutive hyphens', () => {
    expect(validateSkillName('meeting--notes')).toMatch(/consecutive hyphens/i)
    expect(validateSkillName('a--b')).toMatch(/consecutive hyphens/i)
  })
})

describe('orgSkillNamePattern', () => {
  it('accepts exactly the slugs validateSkillName accepts', () => {
    const pattern = new RegExp(orgSkillNamePattern)
    for (const slug of ['', '-', 'a-', '-a', 'a--b', 'A', 'a_b', 'a', 'skill-1', 'a'.repeat(64), 'a'.repeat(65)]) {
      expect(pattern.test(slug) && slug.length <= orgSkillNameMaxLength).toBe(validateSkillName(slug) === null)
    }
  })
})

describe('slugifySkillName', () => {
  it('lowercases letters and hyphenates spaces', () => {
    expect(slugifySkillName('Daily Brief')).toBe('daily-brief')
  })

  it('collapses runs of non-alphanumeric chars into single hyphens', () => {
    expect(slugifySkillName('Daily   Brief')).toBe('daily-brief')
    expect(slugifySkillName('Daily / Brief')).toBe('daily-brief')
    expect(slugifySkillName("It's a brief — daily!")).toBe('it-s-a-brief-daily')
  })

  it('strips leading and trailing hyphens', () => {
    expect(slugifySkillName('  daily-brief  ')).toBe('daily-brief')
    expect(slugifySkillName('!daily-brief?')).toBe('daily-brief')
  })

  it('preserves single hyphens already present', () => {
    expect(slugifySkillName('weekly-review')).toBe('weekly-review')
  })

  it('truncates to 64 chars without leaving a trailing hyphen', () => {
    expect(slugifySkillName('a'.repeat(70))).toBe('a'.repeat(64))
    expect(slugifySkillName(`${'a'.repeat(63)} b`)).toBe('a'.repeat(63))
  })

  it('handles unicode by replacing non-ascii letters with hyphens', () => {
    expect(slugifySkillName('café résumé')).toBe('caf-r-sum')
  })

  it('returns an empty string when nothing is slugifiable', () => {
    expect(slugifySkillName('')).toBe('')
    expect(slugifySkillName('   ')).toBe('')
    expect(slugifySkillName('!!!')).toBe('')
    expect(slugifySkillName('---')).toBe('')
  })

  it('always produces a spec-valid slug for non-empty results', () => {
    for (const input of ['Daily Brief', '  !!Weekly -- Review!!  ', 'café', 'a'.repeat(100)]) {
      expect(validateSkillName(slugifySkillName(input))).toBeNull()
    }
  })
})

describe('nextPinOrder', () => {
  it('goes one past the highest stored position, past gaps and hidden pins', () => {
    expect(nextPinOrder([])).toBe(0)
    expect(nextPinOrder([{ pinnedOrder: 1 }, { pinnedOrder: 2 }])).toBe(3)
    expect(nextPinOrder([{ pinnedOrder: 5 }, { pinnedOrder: 0 }])).toBe(6)
  })
})

describe('skills DAL', () => {
  describe('createSkill', () => {
    it('inserts a skill with defaults (enabled=1, pinnedOrder=null)', async () => {
      const skill = await seed({ name: 'meeting-notes' })

      expect(skill.id).toBeTruthy()
      expect(skill.name).toBe('meeting-notes')
      expect(skill.enabled).toBe(1)
      expect(skill.pinnedOrder).toBeNull()
      expect(skill.deletedAt).toBeNull()

      const fetched = await getSkill(getDb(), skill.id)
      expect(fetched?.name).toBe('meeting-notes')
    })

    it('rejects duplicate names', async () => {
      await seed({ name: 'weekly-review' })
      await expect(seed({ name: 'weekly-review' })).rejects.toBeInstanceOf(SkillNameTakenError)
    })

    it('allows reusing a name after the original is soft-deleted (tombstone has name=NULL)', async () => {
      const first = await seed({ name: 'task-triage' })
      await softDeleteSkill(getDb(), first.id)
      const reborn = await seed({ name: 'task-triage' })
      expect(reborn.id).not.toBe(first.id)
    })

    it('throws SkillNameInvalidError for spec violations', async () => {
      await expect(seed({ name: 'Meeting-Notes' })).rejects.toBeInstanceOf(SkillNameInvalidError)
      await expect(seed({ name: 'has space' })).rejects.toBeInstanceOf(SkillNameInvalidError)
      await expect(seed({ name: '-leading-hyphen' })).rejects.toBeInstanceOf(SkillNameInvalidError)
      await expect(seed({ name: 'double--hyphen' })).rejects.toBeInstanceOf(SkillNameInvalidError)
    })
  })

  describe('updateSkill', () => {
    it('patches description without affecting other fields', async () => {
      const skill = await seed({ name: 'x' })
      await updateSkill(getDb(), skill.id, { description: 'new desc' })
      const after = await getSkill(getDb(), skill.id)
      expect(after?.description).toBe('new desc')
      expect(after?.name).toBe('x')
    })

    it('rejects renaming to a name taken by another skill', async () => {
      const a = await seed({ name: 'a' })
      await seed({ name: 'b' })
      await expect(updateSkill(getDb(), a.id, { name: 'b' })).rejects.toBeInstanceOf(SkillNameTakenError)
    })

    it('allows renaming to the same name (no-op uniqueness check)', async () => {
      const a = await seed({ name: 'keepme' })
      await updateSkill(getDb(), a.id, { name: 'keepme', description: 'updated' })
      const after = await getSkill(getDb(), a.id)
      expect(after?.description).toBe('updated')
    })

    it('throws SkillNameInvalidError when renaming to a spec violation', async () => {
      const a = await seed({ name: 'legit-name' })
      await expect(updateSkill(getDb(), a.id, { name: 'SHOUTING' })).rejects.toBeInstanceOf(SkillNameInvalidError)
    })

    it('allows enabled patches for widget skills', async () => {
      const widget = await seedWidgetSkill()

      await updateSkill(getDb(), widget.id, { enabled: 0 })

      const after = await getSkill(getDb(), widget.id)
      expect(after?.enabled).toBe(0)
      expect(after?.pinnedOrder).toBe(defaultSkillWeather.pinnedOrder)
    })

    it('rejects locked-field patches for widget skills', async () => {
      const widget = await seedWidgetSkill()
      const disallowedPatches: UpdateSkillInput[] = [
        { name: 'renamed-widget' },
        { label: 'Renamed Widget' },
        { description: 'Changed description' },
        { instruction: 'Changed instruction' },
        { pinnedOrder: 2 },
        { enabled: 0, description: 'Mixed allowed and disallowed fields' },
      ]

      for (const patch of disallowedPatches) {
        await expect(updateSkill(getDb(), widget.id, patch)).rejects.toThrow(/built-in skill/i)
      }

      const after = await getSkill(getDb(), widget.id)
      expect(after?.enabled).toBe(1)
      expect(after?.description).toBe(defaultSkillWeather.description)
    })
  })

  describe('Office skills', () => {
    it('can be disabled but not edited, deleted or pinned', async () => {
      await getDb().insert(skillsTable).values(defaultSkillOfficeXlsx)
      const { id } = defaultSkillOfficeXlsx

      await expect(updateSkill(getDb(), id, { instruction: 'Changed instruction' })).rejects.toThrow(/built-in skill/i)
      await expect(updateSkill(getDb(), id, { name: 'my-excel' })).rejects.toThrow(/built-in skill/i)
      await expect(softDeleteSkill(getDb(), id)).rejects.toThrow(/built-in skill/i)
      await expect(setPinned(getDb(), id, 0)).rejects.toThrow(/built-in skill/i)
      await updateSkill(getDb(), id, { enabled: 0 })

      expect(await getSkill(getDb(), id)).toEqual({ ...defaultSkillOfficeXlsx, enabled: 0 })
    })
  })

  describe('updateSkill on a deleted skill', () => {
    it('leaves the tombstone untouched instead of reviving it', async () => {
      const skill = await seed({ name: 'gone' })
      await softDeleteSkill(getDb(), skill.id)

      await updateSkill(getDb(), skill.id, { name: 'revived', instruction: 'back' })

      const row = await getDb().select().from(skillsTable).where(eq(skillsTable.id, skill.id)).get()
      expect(row?.name).toBeNull()
      expect(row?.instruction).toBeNull()
      expect(row?.deletedAt).not.toBeNull()
      expect(await getSkillByName(getDb(), 'revived')).toBeNull()
    })
  })

  describe('softDeleteSkill', () => {
    it('wipes name/description/instruction and stamps deletedAt', async () => {
      const skill = await seed({ name: 'wipeme' })
      await softDeleteSkill(getDb(), skill.id)

      // Bypass the DAL's soft-delete filter to inspect the tombstone directly.
      const tomb = await getDb().select().from(skillsTable).where(eq(skillsTable.id, skill.id)).get()
      expect(tomb?.deletedAt).toBeTruthy()
      expect(tomb?.name).toBeNull()
      expect(tomb?.label).toBeNull()
      expect(tomb?.description).toBeNull()
      expect(tomb?.instruction).toBeNull()
    })

    it('clears pinnedOrder on delete so the slot frees up for another skill', async () => {
      const skill = await seed({ name: 'pinned' })
      await setPinned(getDb(), skill.id, 0)
      await softDeleteSkill(getDb(), skill.id)

      const tomb = await getDb().select().from(skillsTable).where(eq(skillsTable.id, skill.id)).get()
      expect(tomb?.pinnedOrder).toBeNull()
    })

    it('omits soft-deleted skills from getAllSkills / getSkill / getSkillByName', async () => {
      const skill = await seed({ name: 'gone' })
      await softDeleteSkill(getDb(), skill.id)
      expect(await getSkill(getDb(), skill.id)).toBeNull()
      expect(await getSkillByName(getDb(), 'gone')).toBeNull()
      const all = await getAllSkills(getDb())
      expect(all.find((s) => s.id === skill.id)).toBeUndefined()
    })

    it('rejects deleting widget skills', async () => {
      const widget = await seedWidgetSkill()

      await expect(softDeleteSkill(getDb(), widget.id)).rejects.toThrow(/built-in skill/i)
      expect(await getSkill(getDb(), widget.id)).toEqual(widget)
    })
  })

  describe('setPinned', () => {
    it('rejects pinning widget skills but allows unpinning them', async () => {
      const widget = await seedWidgetSkill()

      await expect(setPinned(getDb(), widget.id, 0)).rejects.toThrow(/built-in skill/i)
      await setPinned(getDb(), widget.id, null)

      expect((await getSkill(getDb(), widget.id))?.pinnedOrder).toBeNull()
    })

    it('pins task skills', async () => {
      const task = { ...defaultSkillDailyBrief, pinnedOrder: null }
      await getDb().insert(skillsTable).values(task)

      await setPinned(getDb(), task.id, 0)

      expect((await getSkill(getDb(), task.id))?.pinnedOrder).toBe(0)
    })

    it('pins and unpins', async () => {
      const skill = await seed({ name: 'p' })
      await setPinned(getDb(), skill.id, 0)
      expect((await getSkill(getDb(), skill.id))?.pinnedOrder).toBe(0)
      await setPinned(getDb(), skill.id, null)
      expect((await getSkill(getDb(), skill.id))?.pinnedOrder).toBeNull()
    })

    it(`rejects pinning the (${maxPinnedSkills}+1)th skill`, async () => {
      for (let i = 0; i < maxPinnedSkills; i++) {
        const s = await seed({ name: `pin-${i}` })
        await setPinned(getDb(), s.id, i)
      }
      const overflow = await seed({ name: 'overflow' })
      await expect(setPinned(getDb(), overflow.id, maxPinnedSkills)).rejects.toBeInstanceOf(PinLimitExceededError)
    })

    it('does not count a pinned built-in this build does not ship against the cap', async () => {
      await getDb()
        .insert(skillsTable)
        .values({
          ...defaultSkillDailyBrief,
          id: '01996330-0000-7000-8000-000000000099',
          name: 'future',
          pinnedOrder: 0,
        })
      for (let i = 0; i < maxPinnedSkills; i++) {
        const s = await seed({ name: `vis-${i}` })
        await setPinned(getDb(), s.id, i + 1)
      }
      const overflow = await seed({ name: 'overflow' })
      await expect(setPinned(getDb(), overflow.id, maxPinnedSkills + 1)).rejects.toBeInstanceOf(PinLimitExceededError)
    })

    it('lets an already-pinned skill update its position without tripping the cap', async () => {
      const skills = []
      for (let i = 0; i < maxPinnedSkills; i++) {
        const s = await seed({ name: `cap-${i}` })
        await setPinned(getDb(), s.id, i)
        skills.push(s)
      }
      // Re-pin one of them to a new position — still 10 pins total.
      await setPinned(getDb(), skills[0]!.id, 5)
      expect((await getSkill(getDb(), skills[0]!.id))?.pinnedOrder).toBe(5)
    })
  })

  describe('setEnabled', () => {
    it('toggles enabled', async () => {
      const skill = await seed({ name: 'e' })
      await setEnabled(getDb(), skill.id, false)
      expect((await getSkill(getDb(), skill.id))?.enabled).toBe(0)
      await setEnabled(getDb(), skill.id, true)
      expect((await getSkill(getDb(), skill.id))?.enabled).toBe(1)
    })
  })

  describe('reorderPins', () => {
    it('rewrites pinned_order to match the supplied id sequence', async () => {
      const a = await seed({ name: 'a' })
      const b = await seed({ name: 'b' })
      const c = await seed({ name: 'c' })
      await setPinned(getDb(), a.id, 0)
      await setPinned(getDb(), b.id, 1)
      await setPinned(getDb(), c.id, 2)

      await reorderPins(getDb(), [c.id, a.id, b.id])

      const pinned = await getPinnedSkills(getDb())
      expect(pinned.map((s) => s.id)).toEqual([c.id, a.id, b.id])
    })

    it(`rejects more than ${maxPinnedSkills} ids`, async () => {
      const ids = Array.from({ length: maxPinnedSkills + 1 }, () => crypto.randomUUID())
      await expect(reorderPins(getDb(), ids)).rejects.toBeInstanceOf(PinLimitExceededError)
    })

    it('moves a pinned widget past other pins', async () => {
      const a = await seed({ name: 'a' })
      const b = await seed({ name: 'b' })
      await setPinned(getDb(), a.id, 0)
      await setPinned(getDb(), b.id, 1)
      await getDb()
        .insert(skillsTable)
        .values({ ...defaultSkillWeather, pinnedOrder: 4 })

      await reorderPins(getDb(), [defaultSkillWeather.id, a.id, b.id])

      const pinned = await getPinnedSkills(getDb())
      expect(pinned.map((skill) => skill.id)).toEqual([defaultSkillWeather.id, a.id, b.id])
    })

    it('moves a regular pin above a pinned widget', async () => {
      const a = await seed({ name: 'a' })
      const b = await seed({ name: 'b' })
      await setPinned(getDb(), a.id, 0)
      await getDb()
        .insert(skillsTable)
        .values({ ...defaultSkillWeather, pinnedOrder: 2 })
      await setPinned(getDb(), b.id, 5)

      await reorderPins(getDb(), [b.id, a.id, defaultSkillWeather.id])

      const pinned = await getPinnedSkills(getDb())
      expect(pinned.map((skill) => skill.id)).toEqual([b.id, a.id, defaultSkillWeather.id])
    })

    it('rejects adding an unpinned widget to the submitted pin order', async () => {
      const a = await seed({ name: 'a' })
      await setPinned(getDb(), a.id, 0)
      await getDb()
        .insert(skillsTable)
        .values({ ...defaultSkillWeather, pinnedOrder: null })

      await expect(reorderPins(getDb(), [a.id, defaultSkillWeather.id])).rejects.toThrow(/built-in skill/i)

      expect((await getSkill(getDb(), defaultSkillWeather.id))?.pinnedOrder).toBeNull()
    })

    it('leaves a pinned widget omitted from the order in place', async () => {
      const a = await seed({ name: 'a' })
      const b = await seed({ name: 'b' })
      await setPinned(getDb(), a.id, 0)
      await setPinned(getDb(), b.id, 1)
      await getDb()
        .insert(skillsTable)
        .values({ ...defaultSkillWeather, pinnedOrder: 4 })

      await reorderPins(getDb(), [b.id, a.id])

      const pinned = await getPinnedSkills(getDb())
      expect(pinned.map((skill) => skill.id)).toEqual([b.id, a.id, defaultSkillWeather.id])
    })
  })

  describe('getSkillsByIds', () => {
    it('returns skills by id, skipping soft-deleted', async () => {
      const a = await seed({ name: 'a' })
      const b = await seed({ name: 'b' })
      await softDeleteSkill(getDb(), b.id)
      const rows = await getSkillsByIds(getDb(), [a.id, b.id])
      expect(rows.map((s) => s.id)).toEqual([a.id])
    })
  })
})

describe('getSkillsPage', () => {
  beforeEach(async () => {
    await resetTestDatabase()
  })

  const skillRow = (n: number, extra: Partial<typeof skillsTable.$inferInsert> = {}) => ({
    id: `01900000-0000-7000-8000-${String(n).padStart(12, '0')}`,
    name: `skill-${n}`,
    label: `Skill ${n}`,
    description: 'd',
    instruction: 'long instruction',
    enabled: 1,
    ...extra,
  })

  it('pages by id and leaves the instruction out', async () => {
    const db = getDb()
    await db.insert(skillsTable).values([skillRow(3), skillRow(1), skillRow(2)])
    const first = await getSkillsPage(db, { limit: 2, keepsThunderboltName: true })
    expect(first.map((row) => row.id)).toEqual([skillRow(1).id, skillRow(2).id])
    expect(Object.keys(first[0]).sort()).toEqual(['description', 'enabled', 'id', 'label', 'name'])
    const last = await getSkillsPage(db, { limit: 2, afterId: skillRow(2).id, keepsThunderboltName: true })
    expect(last.map((row) => row.id)).toEqual([skillRow(3).id])
  })

  it('skips soft-deleted and unshipped built-in rows before the limit', async () => {
    const db = getDb()
    await db
      .insert(skillsTable)
      .values([
        skillRow(1, { id: `${builtInSkillIdPrefix}ffffffffffff` }),
        skillRow(2, { deletedAt: '2026-01-01' }),
        skillRow(3),
      ])
    const page = await getSkillsPage(db, { limit: 1, keepsThunderboltName: true })
    expect(page.map((row) => row.id)).toEqual([skillRow(3).id])
  })

  it('drops About Thunderbolt only when the deployment does not keep its name', async () => {
    const db = getDb()
    await db.insert(skillsTable).values([skillRow(1, { id: defaultSkillAboutThunderbolt.id }), skillRow(2)])
    expect((await getSkillsPage(db, { limit: 10, keepsThunderboltName: true })).map((row) => row.id)).toContain(
      defaultSkillAboutThunderbolt.id,
    )
    expect((await getSkillsPage(db, { limit: 10, keepsThunderboltName: false })).map((row) => row.id)).toEqual([
      skillRow(2).id,
    ])
  })
})
