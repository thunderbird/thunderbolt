/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { auditEvent, organization, orgSkill, user } from '@/db/schema'
import { createAdminTestApp } from '@/test-utils/admin-app'
import { authHeaders, type TestAppHandle } from '@/test-utils/e2e'
import { grantTestAdmin } from '@/test-utils/identity'
import { reservedSkillLabels, reservedSkillNames } from '@shared/defaults/skill-names'
import type { CreateOrgSkillBody, OrgSkill } from '@shared/org-skills'
import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { asc, eq, like } from 'drizzle-orm'

const body: CreateOrgSkillBody = {
  name: 'release-notes',
  label: 'Release notes',
  description: 'Write release notes from a list of changes.',
  instruction: 'Group the changes by area and keep each line short.',
}

describe('/v1/admin/org-skills', () => {
  let harness: TestAppHandle
  let userId: string

  beforeEach(async () => {
    harness = await createAdminTestApp()
    const [row] = await harness.db.select({ id: user.id }).from(user).where(eq(user.email, harness.email))
    userId = row.id
  })

  afterEach(async () => {
    await harness.cleanup()
  })

  const makeAdmin = () => grantTestAdmin(harness.db, userId)

  const call = (
    method: 'GET' | 'POST' | 'PATCH' | 'DELETE',
    path = '',
    payload?: unknown,
    headers = authHeaders(harness.bearerToken),
  ) =>
    harness.app.handle(
      new Request(`http://localhost/v1/admin/org-skills${path}`, {
        method,
        headers: payload === undefined ? headers : { ...headers, 'content-type': 'application/json' },
        body: payload === undefined ? undefined : JSON.stringify(payload),
      }),
    )

  const create = async (payload: CreateOrgSkillBody = body) => {
    const response = await call('POST', '', payload)
    expect(response.status).toBe(200)
    return (await response.json()) as OrgSkill
  }

  const skillEvents = () =>
    harness.db
      .select()
      .from(auditEvent)
      .where(like(auditEvent.action, 'org_skill.%'))
      .orderBy(asc(auditEvent.occurredAt))

  const list = async () => ((await (await call('GET')).json()) as { items: OrgSkill[] }).items

  it('creates, lists, changes and removes a skill, with one event each', async () => {
    await makeAdmin()
    const created = await create({ ...body, label: '  Release notes  ' })
    expect(created).toMatchObject({ ...body, enabled: true })
    expect(Object.keys(created).sort()).toEqual(
      ['id', 'name', 'label', 'description', 'instruction', 'enabled', 'createdAt', 'updatedAt'].sort(),
    )
    expect(await list()).toEqual([created])

    const response = await call('PATCH', `/${created.id}`, { label: 'Notes', enabled: false })
    expect(response.status).toBe(200)
    expect(await response.json()).toMatchObject({ ...body, label: 'Notes', enabled: false })

    expect((await call('DELETE', `/${created.id}`)).status).toBe(204)
    expect(await list()).toEqual([])
    const [row] = await harness.db.select().from(orgSkill).where(eq(orgSkill.id, created.id))
    expect(row.deletedAt).not.toBeNull()

    expect(await skillEvents()).toMatchObject([
      {
        action: 'org_skill.created',
        actorId: userId,
        targetType: 'org_skill',
        targetId: created.id,
        metadata: { name: body.name },
      },
      {
        action: 'org_skill.updated',
        targetId: created.id,
        changes: { label: { from: 'Release notes', to: 'Notes' }, enabled: { from: true, to: false } },
      },
      { action: 'org_skill.deleted', targetId: created.id, metadata: { name: body.name } },
    ])
  })

  it('lists live skills by slug', async () => {
    await makeAdmin()
    const zeta = await create({ ...body, name: 'zeta' })
    const alpha = await create({ ...body, name: 'alpha' })
    const removed = await create({ ...body, name: 'beta' })
    await call('DELETE', `/${removed.id}`)
    expect((await list()).map(({ id }) => id)).toEqual([alpha.id, zeta.id])
  })

  it('records a changed instruction as a flag, never its text', async () => {
    await makeAdmin()
    const created = await create()
    const instruction = 'A wholly new instruction.'
    expect((await call('PATCH', `/${created.id}`, { instruction })).status).toBe(200)
    expect((await call('PATCH', `/${created.id}`, { instruction: 'Third text.', name: 'notes' })).status).toBe(200)
    expect((await call('DELETE', `/${created.id}`)).status).toBe(204)

    const updates = (await skillEvents()).filter(({ action }) => action === 'org_skill.updated')
    expect(updates).toMatchObject([
      { changes: null, metadata: { instructionChanged: true } },
      { changes: { name: { from: body.name, to: 'notes' } }, metadata: { instructionChanged: true } },
    ])
    const logged = JSON.stringify(await skillEvents())
    expect(logged).toContain('org_skill.deleted')
    for (const text of [body.instruction, instruction, 'Third text.']) {
      expect(logged).not.toContain(text)
    }
  })

  it('writes nothing for a change that leaves every value as it is', async () => {
    await makeAdmin()
    const created = await create()
    const response = await call('PATCH', `/${created.id}`, { ...body, label: ` ${body.label} `, enabled: true })
    expect(response.status).toBe(200)
    expect(await response.json()).toEqual(created)
    expect(await skillEvents()).toHaveLength(1)
  })

  it('refuses a built-in slug on create and on rename, with no row and no event', async () => {
    await makeAdmin()
    const created = await create()
    for (const name of reservedSkillNames) {
      for (const response of [
        await call('POST', '', { ...body, name }),
        await call('PATCH', `/${created.id}`, { name }),
      ]) {
        expect(response.status).toBe(409)
        expect(await response.json()).toMatchObject({ code: 'ORG_SKILL_NAME_RESERVED', field: 'name' })
      }
    }
    expect(await harness.db.select({ name: orgSkill.name }).from(orgSkill)).toEqual([{ name: body.name }])
    expect(await skillEvents()).toHaveLength(1)
  })

  it("refuses a built-in skill's name, in any case, on create and on a label change", async () => {
    await makeAdmin()
    const created = await create()
    for (const label of [...reservedSkillLabels].map((name) => ` ${name.toUpperCase()} `)) {
      for (const response of [
        await call('POST', '', { ...body, name: 'other', label }),
        await call('PATCH', `/${created.id}`, { label }),
      ]) {
        expect(response.status).toBe(409)
        expect(await response.json()).toMatchObject({ code: 'ORG_SKILL_NAME_RESERVED', field: 'label' })
      }
    }
    expect(await list()).toEqual([created])
    expect(await skillEvents()).toHaveLength(1)
  })

  it("never reads or changes another org's skill, and lets this org take its slug", async () => {
    await makeAdmin()
    await harness.db.insert(organization).values({ id: 'other-org', name: 'Other', slug: 'other-org' })
    await harness.db.insert(orgSkill).values({ id: 'theirs', orgId: 'other-org', ...body })

    expect(await list()).toEqual([])
    for (const response of [await call('PATCH', '/theirs', { label: 'Mine now' }), await call('DELETE', '/theirs')]) {
      expect(response.status).toBe(404)
      expect(await response.json()).toMatchObject({ code: 'ORG_SKILL_NOT_FOUND' })
    }
    expect((await create()).name).toBe(body.name)
    const [theirs] = await harness.db.select().from(orgSkill).where(eq(orgSkill.id, 'theirs'))
    expect(theirs).toMatchObject({ label: body.label, deletedAt: null })
  })

  it('refuses a slug a live skill holds, and frees the slug of a removed one', async () => {
    await makeAdmin()
    const first = await create()
    const duplicate = await call('POST', '', body)
    expect(duplicate.status).toBe(409)
    expect(await duplicate.json()).toEqual({ code: 'ORG_SKILL_NAME_TAKEN' })

    const other = await create({ ...body, name: 'other' })
    const rename = await call('PATCH', `/${other.id}`, { name: body.name })
    expect(rename.status).toBe(409)
    expect(await rename.json()).toEqual({ code: 'ORG_SKILL_NAME_TAKEN' })
    expect((await skillEvents()).map(({ action }) => action)).toEqual(['org_skill.created', 'org_skill.created'])

    await call('DELETE', `/${first.id}`)
    expect((await create()).name).toBe(body.name)
  })

  it('answers 404 for an unknown or removed skill', async () => {
    await makeAdmin()
    const created = await create()
    await call('DELETE', `/${created.id}`)
    for (const response of [
      await call('PATCH', `/${created.id}`, { label: 'Notes' }),
      await call('DELETE', `/${created.id}`),
      await call('PATCH', '/no-such-skill', { label: 'Notes' }),
      await call('DELETE', '/no-such-skill'),
    ]) {
      expect(response.status).toBe(404)
      expect(await response.json()).toMatchObject({ code: 'ORG_SKILL_NOT_FOUND' })
    }
  })

  it('refuses a bad slug, a blank field, a missing field and an empty change', async () => {
    await makeAdmin()
    const created = await create()
    for (const name of ['Bad', '-a', 'a-', 'a--b', 'a_b', '', 'a'.repeat(65)]) {
      expect((await call('POST', '', { ...body, name })).status).toBe(422)
      expect((await call('PATCH', `/${created.id}`, { name })).status).toBe(422)
    }
    expect((await call('POST', '', { ...body, name: 'other', instruction: '   ' })).status).toBe(422)
    expect((await call('POST', '', { name: 'other', label: 'Other', instruction: 'Do.' })).status).toBe(422)
    expect((await call('PATCH', `/${created.id}`, { description: '' })).status).toBe(422)
    const tooLong = { label: 'a'.repeat(101), description: 'a'.repeat(1001), instruction: 'a'.repeat(20001) }
    for (const [field, value] of Object.entries(tooLong)) {
      expect((await call('POST', '', { ...body, name: 'other', [field]: value })).status).toBe(422)
      expect((await call('PATCH', `/${created.id}`, { [field]: value })).status).toBe(422)
    }
    // Elysia strips unknown keys, so a change of nothing else is empty.
    expect((await call('PATCH', `/${created.id}`, { unknown: true })).status).toBe(422)
    expect((await call('PATCH', `/${created.id}`, {})).status).toBe(422)
    expect(await list()).toEqual([created])
    expect(await skillEvents()).toHaveLength(1)
  })

  it('ignores a key the body does not have', async () => {
    await makeAdmin()
    const response = await call('POST', '', { ...body, enabled: false, createdBy: 'someone-else' })
    expect(response.status).toBe(200)
    expect(await response.json()).toMatchObject({ enabled: true })
    expect(await harness.db.select({ createdBy: orgSkill.createdBy }).from(orgSkill)).toEqual([{ createdBy: userId }])
  })

  it('accepts a 64-character slug', async () => {
    await makeAdmin()
    expect((await create({ ...body, name: 'a'.repeat(64) })).name).toBe('a'.repeat(64))
  })

  it('refuses a member who is not an admin', async () => {
    for (const response of [await call('GET'), await call('POST', '', body)]) {
      expect(response.status).toBe(403)
      expect(await response.json()).toEqual({ code: 'ADMIN_REQUIRED' })
    }
    expect(await harness.db.select().from(orgSkill)).toEqual([])
  })

  it('answers 401 without a session', async () => {
    const response = await call('GET', '', undefined, {})
    expect(response.status).toBe(401)
    expect(await response.json()).toEqual({ code: 'UNAUTHENTICATED' })
  })
})
