/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { orgMembership, session as sessionTable, user } from '@/db/schema'
import { signTestToken } from '@/test-utils/auth-token'
import { createAdminTestApp } from '@/test-utils/admin-app'
import { authHeaders, type TestAppHandle } from '@/test-utils/e2e'
import { grantTestAdmin } from '@/test-utils/identity'
import { orgPolicyDefaults } from '@shared/org-policies'
import type { OrgResourcesResponse } from '@shared/org-resources'
import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { eq } from 'drizzle-orm'

const responseKeys: (keyof OrgResourcesResponse)[] = ['policies']

describe('GET /v1/org/resources', () => {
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

  const getResources = (headers: Record<string, string> = authHeaders(harness.bearerToken)) =>
    harness.app.handle(new Request('http://localhost/v1/org/resources', { headers }))

  const resourcesOf = async (headers?: Record<string, string>) => {
    const response = await getResources(headers)
    expect(response.status).toBe(200)
    return (await response.json()) as OrgResourcesResponse
  }

  const makeAdmin = () => grantTestAdmin(harness.db, userId)

  const patchPolicies = (body: Record<string, boolean>) =>
    harness.app.handle(
      new Request('http://localhost/v1/admin/policies', {
        method: 'PATCH',
        headers: { ...authHeaders(harness.bearerToken), 'content-type': 'application/json' },
        body: JSON.stringify(body),
      }),
    )

  /** Headers for a session of a fresh anonymous user, as anonymous sign-in leaves one. */
  const anonymousHeaders = async () => {
    const now = new Date()
    const anonymousId = crypto.randomUUID()
    await harness.db
      .insert(user)
      .values({ id: anonymousId, name: 'Anonymous', email: `${anonymousId}@anonymous.test`, isAnonymous: true })
    const token = `anonymous-${anonymousId}`
    await harness.db.insert(sessionTable).values({
      id: crypto.randomUUID(),
      token,
      userId: anonymousId,
      expiresAt: new Date(now.getTime() + 3600 * 1000),
      createdAt: now,
      updatedAt: now,
    })
    return authHeaders(signTestToken(token))
  }

  const createApiKey = async () => {
    const response = await harness.app.handle(
      new Request('http://localhost/v1/api/auth/api-key/create', {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...authHeaders(harness.bearerToken) },
        body: JSON.stringify({}),
      }),
    )
    return ((await response.json()) as { key: string }).key
  }

  it('answers 401 without a session', async () => {
    const response = await getResources({})
    expect(response.status).toBe(401)
    expect(await response.json()).toEqual({ code: 'UNAUTHENTICATED' })
  })

  it('answers a member with the default policies, under exactly the response keys', async () => {
    const body = await resourcesOf()
    expect(body).toEqual({ policies: orgPolicyDefaults })
    expect(Object.keys(body).sort()).toEqual([...responseKeys].sort())
  })

  it("reflects an admin's policy change on the next read", async () => {
    await makeAdmin()
    expect((await patchPolicies({ personal_agents_allowed: false })).status).toBe(200)
    expect((await resourcesOf()).policies).toEqual({ ...orgPolicyDefaults, personal_agents_allowed: false })
  })

  it("answers an anonymous user with the default policies, never the org's", async () => {
    await makeAdmin()
    expect((await patchPolicies({ personal_models_allowed: false })).status).toBe(200)

    expect(await resourcesOf(await anonymousHeaders())).toEqual({ policies: orgPolicyDefaults })
  })

  it("refuses a blocked member's session and API key", async () => {
    const key = await createApiKey()
    expect((await getResources({ 'x-api-key': key })).status).toBe(200)

    await harness.db.update(orgMembership).set({ blockedAt: new Date() }).where(eq(orgMembership.userId, userId))

    for (const headers of [authHeaders(harness.bearerToken), { 'x-api-key': key }]) {
      const response = await getResources(headers)
      expect(response.status).toBe(401)
      expect(await response.json()).toEqual({ code: 'UNAUTHENTICATED' })
    }
  })
})
