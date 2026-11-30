/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import type { db as DbType, QueryableDatabase } from '@/db/client'
import { orgSkill } from '@/db/schema'
import { insertAuditEvent } from '@/identity/audit/write'
import { getCurrentOrganizationId } from '@/identity/current-organization'
import { isReservedSkillLabel, reservedSkillNames } from '@shared/defaults/skill-names'
import type { CreateOrgSkillBody, MemberOrgSkill, UpdateOrgSkillBody } from '@shared/org-skills'
import { APIError } from 'better-auth'
import { and, asc, eq, isNull } from 'drizzle-orm'
import type { MemberGroups } from './access'

/*
 * Skills the built-in agent loads for every member. Removal is a soft delete, which frees the slug:
 * the unique index on (org, name) covers live rows only. The audit log records each short field's
 * change, and never the instruction's text.
 */

export type OrgSkillView = {
  id: string
  name: string
  label: string
  description: string
  instruction: string
  enabled: boolean
  createdAt: Date
  updatedAt: Date
}

type OrgSkillRow = typeof orgSkill.$inferSelect

/** The admin view of a row. The API requires a label and a description, so a null one reads as blank. */
const toView = (row: OrgSkillRow): OrgSkillView => ({
  id: row.id,
  name: row.name,
  label: row.label ?? '',
  description: row.description ?? '',
  instruction: row.instruction,
  enabled: row.enabled,
  createdAt: row.createdAt,
  updatedAt: row.updatedAt,
})

const skillNotFound = () => new APIError('NOT_FOUND', { message: 'Skill not found', code: 'ORG_SKILL_NOT_FOUND' })

/**
 * A built-in skill already answers to each reserved slug and name, so an org skill may not take one.
 * `field` says which, so the form can show the refusal where it applies.
 */
const reservedConflict = (field: 'name' | 'label') =>
  new APIError('CONFLICT', {
    message: 'A built-in skill already uses this slug or name',
    code: 'ORG_SKILL_NAME_RESERVED',
    field,
  })

/**
 * Refuse a slug or name a built-in skill has. On an update, pass `current`: only a changed field is
 * checked, so a skill named before a new default shipped stays editable.
 */
const assertNotReserved = (
  { name, label }: { name?: string; label?: string },
  current?: { name: string; label: string },
) => {
  if (name !== undefined && name !== current?.name && reservedSkillNames.has(name)) {
    throw reservedConflict('name')
  }
  if (label !== undefined && label !== current?.label && isReservedSkillLabel(label)) {
    throw reservedConflict('label')
  }
}

/** The SQL condition for the current org's live skills, the one place tenancy is spelled out. */
const liveInOrg = () => and(eq(orgSkill.orgId, getCurrentOrganizationId()), isNull(orgSkill.deletedAt))

/** The live skill `skillId` in the current org, locked for the rest of the transaction. */
const findLiveSkill = async (database: QueryableDatabase, skillId: string) => {
  const [row] = await database
    .select()
    .from(orgSkill)
    .where(and(eq(orgSkill.id, skillId), liveInOrg()))
    .for('update')
  if (!row) {
    throw skillNotFound()
  }
  return row
}

/** Each free-text field trimmed, as the skill form trims them. A slug that passed its pattern has no spaces. */
const trimFields = <T extends Partial<CreateOrgSkillBody>>(body: T): T => ({
  ...body,
  ...(body.label !== undefined && { label: body.label.trim() }),
  ...(body.description !== undefined && { description: body.description.trim() }),
  ...(body.instruction !== undefined && { instruction: body.instruction.trim() }),
})

/** The org's live skills, by slug. */
export const listOrgSkills = async (database: QueryableDatabase): Promise<OrgSkillView[]> => {
  const rows = await database.select().from(orgSkill).where(liveInOrg()).orderBy(asc(orgSkill.name))
  return rows.map(toView)
}

/** Create an org skill, enabled. A slug a live skill holds, or a built-in skill's slug or name, is a 409. */
export const createOrgSkill = async (
  database: typeof DbType,
  { actorId, ...body }: CreateOrgSkillBody & { actorId: string },
): Promise<OrgSkillView> => {
  const { name, label, description, instruction } = trimFields(body)
  assertNotReserved({ name, label })
  return database.transaction(async (tx) => {
    const [created] = await tx
      .insert(orgSkill)
      .values({
        id: crypto.randomUUID(),
        orgId: getCurrentOrganizationId(),
        name,
        label,
        description,
        instruction,
        createdBy: actorId,
      })
      .returning()
    await insertAuditEvent(tx, {
      action: 'org_skill.created',
      outcome: 'success',
      actor: { type: 'user', id: actorId },
      target: { type: 'org_skill', id: created.id },
      metadata: { name },
    })
    return toView(created)
  })
}

const auditedFields = ['name', 'label', 'description', 'enabled'] as const

/**
 * Change an org skill's fields or turn it on or off. A change to nothing writes nothing. The event
 * records each short field's old and new value, and only a flag when the instruction changed.
 */
export const updateOrgSkill = async (
  database: typeof DbType,
  { skillId, patch, actorId }: { skillId: string; patch: UpdateOrgSkillBody; actorId: string },
): Promise<OrgSkillView> =>
  database.transaction(async (tx) => {
    const current = toView(await findLiveSkill(tx, skillId))
    const next = trimFields(patch)
    const changes = Object.fromEntries(
      auditedFields
        .filter((field) => next[field] !== undefined && next[field] !== current[field])
        .map((field) => [field, { from: current[field], to: next[field] }]),
    )
    const instructionChanged = next.instruction !== undefined && next.instruction !== current.instruction
    if (Object.keys(changes).length === 0 && !instructionChanged) {
      return current
    }
    assertNotReserved(next, current)
    const [updated] = await tx
      .update(orgSkill)
      .set(next)
      .where(and(eq(orgSkill.id, skillId), liveInOrg()))
      .returning()
    await insertAuditEvent(tx, {
      action: 'org_skill.updated',
      outcome: 'success',
      actor: { type: 'user', id: actorId },
      target: { type: 'org_skill', id: skillId },
      changes: Object.keys(changes).length > 0 ? changes : null,
      metadata: instructionChanged ? { instructionChanged: true } : null,
    })
    return toView(updated)
  })

/** Remove an org skill: a soft delete, which frees its slug. */
export const deleteOrgSkill = async (
  database: typeof DbType,
  { skillId, actorId }: { skillId: string; actorId: string },
) =>
  database.transaction(async (tx) => {
    const current = await findLiveSkill(tx, skillId)
    await tx
      .update(orgSkill)
      .set({ deletedAt: new Date() })
      .where(and(eq(orgSkill.id, skillId), liveInOrg()))
    await insertAuditEvent(tx, {
      action: 'org_skill.deleted',
      outcome: 'success',
      actor: { type: 'user', id: actorId },
      target: { type: 'org_skill', id: skillId },
      metadata: { name: current.name },
    })
  })

/** The org skills a member may use: every enabled, live one, by slug. Skills are open to every member. */
export const listMemberSkills = async (database: QueryableDatabase, _groups: MemberGroups): Promise<MemberOrgSkill[]> =>
  database
    .select({
      id: orgSkill.id,
      name: orgSkill.name,
      label: orgSkill.label,
      description: orgSkill.description,
      instruction: orgSkill.instruction,
    })
    .from(orgSkill)
    .where(and(liveInOrg(), eq(orgSkill.enabled, true)))
    .orderBy(asc(orgSkill.name))
