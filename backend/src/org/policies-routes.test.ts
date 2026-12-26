/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { auditEvent, orgModel, orgPolicy, user } from '@/db/schema'
import { createAdminTestApp } from '@/test-utils/admin-app'
import { authHeaders, type TestAppHandle } from '@/test-utils/e2e'
import { seedOrgModels } from '@/org/seed-models'
import { grantTestAdmin } from '@/test-utils/identity'
import { defaultModels } from '@shared/defaults/models'
import { orgPolicyDefaults } from '@shared/org-policies'
import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { eq } from 'drizzle-orm'

describe('/v1/admin/policies', () => {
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

  const call = (method: 'GET' | 'PATCH', body?: unknown, headers = authHeaders(harness.bearerToken)) =>
    harness.app.handle(
      new Request('http://localhost/v1/admin/policies', {
        method,
        headers: body === undefined ? headers : { ...headers, 'content-type': 'application/json' },
        body: body === undefined ? undefined : JSON.stringify(body),
      }),
    )

  const policyEvents = () => harness.db.select().from(auditEvent).where(eq(auditEvent.action, 'org_policy.updated'))

  it('reads every policy as its default with no rows', async () => {
    await makeAdmin()
    const response = await call('GET')
    expect(response.status).toBe(200)
    expect(await response.json()).toEqual(orgPolicyDefaults)
  })

  it('updates one policy and records one event with its change', async () => {
    await makeAdmin()
    const response = await call('PATCH', { personal_models_allowed: false })
    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({ ...orgPolicyDefaults, personal_models_allowed: false })
    expect(await (await call('GET')).json()).toEqual({ ...orgPolicyDefaults, personal_models_allowed: false })

    expect(await harness.db.select().from(orgPolicy)).toMatchObject([
      { key: 'personal_models_allowed', value: 'false', updatedBy: userId },
    ])
    expect(await policyEvents()).toMatchObject([
      {
        outcome: 'success',
        actorId: userId,
        targetType: 'org_policy',
        targetId: 'personal_models_allowed',
        changes: { value: { from: true, to: false } },
      },
    ])

    await call('PATCH', { personal_models_allowed: true })
    expect(await harness.db.select({ value: orgPolicy.value }).from(orgPolicy)).toEqual([{ value: 'true' }])
    expect(await policyEvents()).toHaveLength(2)
  })

  describe('default model', () => {
    const pick = (value: unknown) => call('PATCH', { default_model_id: value })

    beforeEach(() => seedOrgModels(harness.db))

    it('saves a usable model, records one event, and records none for the same id again', async () => {
      await makeAdmin()
      const id = defaultModels[1].id
      const response = await pick(id)
      expect(response.status).toBe(200)
      expect(await response.json()).toEqual({ ...orgPolicyDefaults, default_model_id: id })
      expect((await (await call('GET')).json()).default_model_id).toBe(id)
      expect(await pick(id)).toHaveProperty('status', 200)
      expect(await policyEvents()).toMatchObject([
        { targetId: 'default_model_id', changes: { value: { from: null, to: id } } },
      ])
    })

    it('clears the pick with null', async () => {
      await makeAdmin()
      await pick(defaultModels[1].id)
      const response = await pick(null)
      expect(response.status).toBe(200)
      expect((await response.json()).default_model_id).toBeNull()
      expect((await (await call('GET')).json()).default_model_id).toBeNull()
    })

    it('refuses a removed, turned-off or unknown model, an empty id and a number', async () => {
      await makeAdmin()
      const [removed, off] = defaultModels
      await harness.db.update(orgModel).set({ deletedAt: new Date() }).where(eq(orgModel.id, removed.id))
      await harness.db.update(orgModel).set({ enabled: false }).where(eq(orgModel.id, off.id))
      for (const value of [removed.id, off.id, 'no-such-model', '', 5]) {
        const response = await pick(value)
        expect(response.status).toBe(422)
        if (typeof value !== 'number') {
          expect(await response.json()).toMatchObject({ code: 'ORG_INVALID_REQUEST' })
        }
      }
      expect(await harness.db.select().from(orgPolicy)).toEqual([])
      expect(await policyEvents()).toEqual([])
    })
  })

  it('writes nothing for a change that leaves every value as it is', async () => {
    await makeAdmin()
    const response = await call('PATCH', { personal_models_allowed: true, builtin_agent_allowed: true })
    expect(response.status).toBe(200)
    expect(await response.json()).toEqual(orgPolicyDefaults)
    expect(await harness.db.select().from(orgPolicy)).toEqual([])
    expect(await policyEvents()).toEqual([])
  })

  // PGlite has one connection, so this can't prove the row lock; it checks the sequential outcome.
  it('applies simultaneous changes to the same policy one after the other', async () => {
    await makeAdmin()
    await Promise.all([
      call('PATCH', { personal_models_allowed: false }),
      call('PATCH', { personal_models_allowed: true, builtin_agent_allowed: false }),
    ])
    const changes = (await policyEvents())
      .filter((event) => event.targetId === 'personal_models_allowed')
      .map((event) => event.changes as { value: { from: boolean; to: boolean } })
    // Either order is valid: false-then-true records both steps, true-then-false only the second.
    expect([1, 2]).toContain(changes.length)
    const falseFirst = changes.length === 2
    expect(changes.find(({ value }) => value.from === true)?.value.to).toBe(false)
    expect((await call('GET').then((r) => r.json())).personal_models_allowed).toBe(falseFirst)
  })

  it('refuses an unknown key, a value of the wrong type and an empty change', async () => {
    await makeAdmin()
    for (const body of [{ unknown_policy: true }, { personal_models_allowed: 'false' }, {}]) {
      expect((await call('PATCH', body)).status).toBe(422)
    }
    expect(await harness.db.select().from(orgPolicy)).toEqual([])
    expect(await policyEvents()).toEqual([])
  })

  it('refuses a member who is not an admin, and records the denial', async () => {
    for (const response of [await call('GET'), await call('PATCH', { personal_models_allowed: false })]) {
      expect(response.status).toBe(403)
      expect(await response.json()).toEqual({ code: 'ADMIN_REQUIRED' })
    }
    const denials = await harness.db.select().from(auditEvent).where(eq(auditEvent.action, 'admin.access_denied'))
    expect(denials).toHaveLength(2)
    expect(denials[0]).toMatchObject({ actorId: userId, reason: 'ADMIN_REQUIRED' })
    expect(await harness.db.select().from(orgPolicy)).toEqual([])
  })

  it('answers 401 without a session', async () => {
    const response = await call('GET', undefined, {})
    expect(response.status).toBe(401)
    expect(await response.json()).toEqual({ code: 'UNAUTHENTICATED' })
  })
})
