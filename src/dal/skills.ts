/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { and, asc, eq, gt, inArray, isNotNull, isNull, ne, sql } from 'drizzle-orm'
import { v7 as uuidv7 } from 'uuid'
import type { AnyDrizzleDatabase } from '../db/database-interface'
import { skillsTable } from '../db/tables'
import {
  defaultSkillAboutThunderbolt,
  isContractSkillId,
  isUnshippedBuiltInSkillRow,
  unshippedBuiltInSkillSql,
} from '../defaults/skills'
import { orgSkillNameMaxLength } from '@shared/org-skills'
import type { DrizzleQueryWithPromise, Skill } from '../types'
import { nowIso } from '../lib/utils'

/** Maximum pinned skills per user (spec §Scope). */
export const maxPinnedSkills = 10

/** Returned when a write would create two skills with the same `name`. */
export class SkillNameTakenError extends Error {
  constructor(public readonly skillName: string) {
    super(`A skill named "${skillName}" already exists.`)
    this.name = 'SkillNameTakenError'
  }
}

/** Returned when a skill name fails the AgentSkills spec validation. */
export class SkillNameInvalidError extends Error {
  constructor(reason: string) {
    super(reason)
    this.name = 'SkillNameInvalidError'
  }
}

/** Returned when pinning would exceed the {@link maxPinnedSkills} cap. */
export class PinLimitExceededError extends Error {
  constructor() {
    super(`Pinned skill limit reached (${maxPinnedSkills}). Unpin one to add another.`)
    this.name = 'PinLimitExceededError'
  }
}

const maxSkillNameLength = orgSkillNameMaxLength

/**
 * Validate a skill slug against the [AgentSkills spec](https://agentskills.io/specification#name-field):
 * 1–64 chars; lowercase a–z, 0–9, hyphens only; no leading/trailing hyphen;
 * no consecutive hyphens.
 *
 * Slugs are stored in the `name` column as bare slugs (no leading `/`). The
 * slash is a chat trigger added at display + parse time only, not part of the
 * data.
 *
 * @returns A human-readable error string when invalid, or `null` when valid.
 */
export const validateSkillName = (slug: string): string | null => {
  if (slug.length === 0) {
    return 'Slug is required.'
  }
  if (slug.length > maxSkillNameLength) {
    return `Slug must be ${maxSkillNameLength} characters or fewer.`
  }
  if (!/^[a-z0-9-]+$/.test(slug)) {
    return 'Slug may only contain lowercase letters, numbers, and hyphens.'
  }
  if (slug.startsWith('-') || slug.endsWith('-')) {
    return 'Slug cannot start or end with a hyphen.'
  }
  if (slug.includes('--')) {
    return 'Slug cannot contain consecutive hyphens.'
  }
  return null
}

/**
 * Derive a spec-valid slug from a free-text display name: lowercase, spaces
 * and invalid characters become hyphens, consecutive hyphens collapse, edge
 * hyphens are trimmed, and the result caps at 64 characters. Returns '' when
 * the name contains no usable characters — callers treat that as "nothing to
 * suggest yet".
 */
export const slugifySkillName = (displayName: string): string =>
  displayName
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, maxSkillNameLength)
    .replace(/-+$/, '')

/**
 * Drizzle query for all non-deleted skills, ordered by name.
 * Use with PowerSync's `toCompilableQuery` or `await` for a one-shot read.
 */
export const getAllSkills = (db: AnyDrizzleDatabase) => {
  const query = db.select().from(skillsTable).where(isNull(skillsTable.deletedAt)).orderBy(asc(skillsTable.name))

  return query as typeof query & DrizzleQueryWithPromise<Skill>
}

/**
 * One page of the skills a deployment lists, ordered by id and resuming after `afterId`. Leaves the instruction out.
 * Filters like `selectListedSkillRows`: built-ins this build does not ship, and About Thunderbolt unless
 * `keepsThunderboltName`, never count toward the page.
 */
export const getSkillsPage = async (
  db: AnyDrizzleDatabase,
  { limit, afterId, keepsThunderboltName }: { limit: number; afterId?: string; keepsThunderboltName: boolean },
) =>
  db
    .select({
      id: skillsTable.id,
      name: skillsTable.name,
      label: skillsTable.label,
      description: skillsTable.description,
      enabled: skillsTable.enabled,
    })
    .from(skillsTable)
    .where(
      and(
        isNull(skillsTable.deletedAt),
        sql`NOT ${sql.raw(unshippedBuiltInSkillSql())}`,
        keepsThunderboltName ? undefined : ne(skillsTable.id, defaultSkillAboutThunderbolt.id),
        afterId === undefined ? undefined : gt(skillsTable.id, afterId),
      ),
    )
    .orderBy(asc(skillsTable.id))
    .limit(limit)

/** Drizzle query for pinned skills (non-null `pinned_order`), ordered by `pinned_order`. */
export const getPinnedSkills = (db: AnyDrizzleDatabase) => {
  const query = db
    .select()
    .from(skillsTable)
    .where(and(isNull(skillsTable.deletedAt), isNotNull(skillsTable.pinnedOrder)))
    .orderBy(asc(skillsTable.pinnedOrder))

  return query as typeof query & DrizzleQueryWithPromise<Skill>
}

/** One-shot read of a single non-deleted skill by id. */
export const getSkill = async (db: AnyDrizzleDatabase, id: string): Promise<Skill | null> => {
  const row = await db
    .select()
    .from(skillsTable)
    .where(and(eq(skillsTable.id, id), isNull(skillsTable.deletedAt)))
    .get()
  return (row ?? null) as Skill | null
}

/** One-shot read of a single non-deleted skill by name (case-sensitive). */
export const getSkillByName = async (db: AnyDrizzleDatabase, name: string): Promise<Skill | null> => {
  const row = await db
    .select()
    .from(skillsTable)
    .where(and(eq(skillsTable.name, name), isNull(skillsTable.deletedAt)))
    .get()
  return (row ?? null) as Skill | null
}

const assertNameAvailable = async (db: AnyDrizzleDatabase, name: string, excludeId?: string) => {
  // Soft-deleted rows have `name = NULL` after `softDeleteSkill`, so
  // `name = ?` already excludes tombstones — no extra deleted_at filter needed.
  const existing = await db
    .select({ id: skillsTable.id })
    .from(skillsTable)
    .where(excludeId ? and(eq(skillsTable.name, name), ne(skillsTable.id, excludeId)) : eq(skillsTable.name, name))
    .get()
  if (existing) {
    throw new SkillNameTakenError(name)
  }
}

/** Pins counted against the cap: a built-in this build does not ship is hidden, so it takes no slot. */
const countPinned = async (db: AnyDrizzleDatabase, excludeId?: string): Promise<number> => {
  const rows = await db
    .select({ id: skillsTable.id })
    .from(skillsTable)
    .where(
      excludeId
        ? and(isNull(skillsTable.deletedAt), isNotNull(skillsTable.pinnedOrder), ne(skillsTable.id, excludeId))
        : and(isNull(skillsTable.deletedAt), isNotNull(skillsTable.pinnedOrder)),
    )
  return rows.filter((row) => !isUnshippedBuiltInSkillRow(row)).length
}

export type CreateSkillInput = {
  /** Slug — stored in the `name` column, used as the `/token`. */
  name: string
  /** Human display name shown across the UI. */
  label: string
  description: string
  instruction: string
}

/**
 * Insert a new skill. Throws {@link SkillNameInvalidError} if `name` fails the
 * AgentSkills spec, or {@link SkillNameTakenError} if it collides with another
 * skill.
 */
export const createSkill = async (db: AnyDrizzleDatabase, input: CreateSkillInput): Promise<Skill> => {
  const slugError = validateSkillName(input.name)
  if (slugError) {
    throw new SkillNameInvalidError(slugError)
  }
  await assertNameAvailable(db, input.name)
  const row: Skill = {
    id: uuidv7(),
    name: input.name,
    label: input.label,
    description: input.description,
    instruction: input.instruction,
    enabled: 1,
    pinnedOrder: null,
    deletedAt: null,
    defaultHash: null,
    userId: null,
  }
  await db.insert(skillsTable).values(row)
  return row
}

export type UpdateSkillInput = Partial<
  Pick<Skill, 'name' | 'label' | 'description' | 'instruction' | 'enabled' | 'pinnedOrder'>
>

/**
 * Patch an existing skill. Throws {@link SkillNameInvalidError} if `name` fails
 * the AgentSkills spec, {@link SkillNameTakenError} if it collides with another
 * skill, or `Error` if a contract skill (a widget rendering contract or an
 * Office format skill) receives any patch other than `enabled`.
 */
export const updateSkill = async (db: AnyDrizzleDatabase, id: string, patch: UpdateSkillInput): Promise<void> => {
  const changesLockedField = Object.keys(patch).some((field) => field !== 'enabled')
  if (isContractSkillId(id) && changesLockedField) {
    throw new Error(`updateSkill: built-in skill "${id}" only supports enabled updates`)
  }
  if (patch.name !== undefined) {
    const slugError = validateSkillName(patch.name)
    if (slugError) {
      throw new SkillNameInvalidError(slugError)
    }
    await assertNameAvailable(db, patch.name, id)
  }
  // Not a tombstone: writing into one would revive its content on every device, and a rename would claim a slug
  // `assertNameAvailable` assumes only live rows hold.
  await db
    .update(skillsTable)
    .set(patch)
    .where(and(eq(skillsTable.id, id), isNull(skillsTable.deletedAt)))
}

/**
 * Soft-delete a skill: set `deleted_at` and wipe user content (`name`, `label`,
 * `description`, `instruction`). The tombstone (`id`, `user_id`, `deleted_at`)
 * remains so PowerSync propagates the delete to other devices. Contract
 * skills cannot be deleted.
 */
export const softDeleteSkill = async (db: AnyDrizzleDatabase, id: string): Promise<void> => {
  if (isContractSkillId(id)) {
    throw new Error(`softDeleteSkill: refusing to delete built-in skill "${id}"`)
  }
  await db
    .update(skillsTable)
    .set({
      name: null,
      label: null,
      description: null,
      instruction: null,
      pinnedOrder: null,
      deletedAt: nowIso(),
    })
    .where(and(eq(skillsTable.id, id), isNull(skillsTable.deletedAt)))
}

/**
 * Pin or unpin a skill. Pass `null` to unpin. Pass a number to set the pin position.
 * Throws `Error` when pinning a contract skill or {@link PinLimitExceededError}
 * if pinning would exceed {@link maxPinnedSkills}. Contract skills may be unpinned.
 */
export const setPinned = async (db: AnyDrizzleDatabase, id: string, order: number | null): Promise<void> => {
  if (order !== null && isContractSkillId(id)) {
    throw new Error(`setPinned: refusing to pin built-in skill "${id}"`)
  }
  if (order !== null) {
    const pinned = await countPinned(db, id)
    if (pinned >= maxPinnedSkills) {
      throw new PinLimitExceededError()
    }
  }
  await db.update(skillsTable).set({ pinnedOrder: order }).where(eq(skillsTable.id, id))
}

/**
 * The position for a new pin: one past the highest stored position, hidden built-ins included, so it never ties with
 * an existing pin, even after unpins leave gaps.
 */
export const nextPinOrder = (storedPinned: readonly Pick<Skill, 'pinnedOrder'>[]): number =>
  storedPinned.reduce((max, { pinnedOrder }) => Math.max(max, pinnedOrder ?? -1), -1) + 1

/** Toggle `enabled`. SkillsView auto-unpins pinned skills on disable at the call site. */
export const setEnabled = async (db: AnyDrizzleDatabase, id: string, next: boolean): Promise<void> => {
  await db
    .update(skillsTable)
    .set({ enabled: next ? 1 : 0 })
    .where(eq(skillsTable.id, id))
}

/**
 * Rewrite the `pinned_order` of the supplied ids in a single transaction (index = position).
 * Ids not in the list keep their existing order. Pinned contract skills may move,
 * but an unpinned one can't be pinned this way. Bounded by the 10-pin cap.
 */
export const reorderPins = async (db: AnyDrizzleDatabase, ids: string[]): Promise<void> => {
  if (ids.length === 0) {
    return
  }
  if (ids.length > maxPinnedSkills) {
    throw new PinLimitExceededError()
  }
  await db.transaction(async (tx) => {
    const storedPinned = await tx
      .select({ id: skillsTable.id })
      .from(skillsTable)
      .where(and(isNull(skillsTable.deletedAt), isNotNull(skillsTable.pinnedOrder)))
    const storedPinnedIds = new Set(storedPinned.map(({ id }) => id))
    if (ids.some((id) => isContractSkillId(id) && !storedPinnedIds.has(id))) {
      throw new Error('reorderPins: refusing to pin built-in skills')
    }
    // Two-phase update to avoid hitting the (id, pinned_order) collision space
    // mid-rewrite: stage everything to negative ordinals first, then settle.
    for (let i = 0; i < ids.length; i++) {
      await tx
        .update(skillsTable)
        .set({ pinnedOrder: sql`${-1 - i}` })
        .where(eq(skillsTable.id, ids[i]!))
    }
    for (let i = 0; i < ids.length; i++) {
      await tx.update(skillsTable).set({ pinnedOrder: i }).where(eq(skillsTable.id, ids[i]!))
    }
  })
}

/** Bulk lookup by id, excluding soft-deleted rows. */
export const getSkillsByIds = async (db: AnyDrizzleDatabase, ids: string[]): Promise<Skill[]> => {
  if (ids.length === 0) {
    return []
  }
  const rows = await db
    .select()
    .from(skillsTable)
    .where(and(inArray(skillsTable.id, ids), isNull(skillsTable.deletedAt)))
  return rows as Skill[]
}
