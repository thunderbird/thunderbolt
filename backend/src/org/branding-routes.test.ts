/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { auditEvent, orgBranding } from '@/db/schema'
import { createAdminApiKey, createAdminTestApp } from '@/test-utils/admin-app'
import { authHeaders, type TestAppHandle } from '@/test-utils/e2e'
import { grantTestAdmin } from '@/test-utils/identity'
import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { eq } from 'drizzle-orm'
import { harnessUserId } from '@/test-utils/admin-app'

describe('/v1/admin/branding', () => {
  let harness: TestAppHandle
  let userId: string

  beforeEach(async () => {
    harness = await createAdminTestApp()
    userId = await harnessUserId(harness)
  })

  afterEach(async () => {
    await harness.cleanup()
  })

  const call = (
    method: 'GET' | 'PUT',
    body?: unknown,
    headers: Record<string, string> = authHeaders(harness.bearerToken),
  ) =>
    harness.app.handle(
      new Request('http://localhost/v1/admin/branding', {
        method,
        headers: body === undefined ? headers : { ...headers, 'content-type': 'application/json' },
        body: body === undefined ? undefined : JSON.stringify(body),
      }),
    )

  const png = { name: 'logo.png', type: 'image/png', data: Buffer.from('png-bytes').toString('base64') }

  it('round-trips: GET empty, PUT, GET the same, with one audit event and the logo stored', async () => {
    await grantTestAdmin(harness.db, userId)
    expect(await (await call('GET')).json()).toEqual({ branding: {}, fontStatus: {} })

    const put = await call('PUT', { branding: { appName: 'Acme' }, logo: { light: png } })
    expect(put.status).toBe(200)
    const saved = (await put.json()) as { branding: { appName: string; logo: { light: { file: string } } } }
    expect(saved.branding.appName).toBe('Acme')
    expect(saved.branding.logo.light.file).toMatch(/\.png$/)

    expect(await (await call('GET')).json()).toEqual(saved)
    expect(await harness.db.select().from(orgBranding)).toHaveLength(1)
    expect(
      await harness.db.select().from(auditEvent).where(eq(auditEvent.action, 'org_branding.updated')),
    ).toHaveLength(1)

    const reset = await call('PUT', { branding: {}, logo: {} })
    expect(await reset.json()).toEqual({ branding: {}, fontStatus: {} })
  })

  it('answers 422 BRANDING_INVALID with the issues', async () => {
    await grantTestAdmin(harness.db, userId)
    const response = await call('PUT', { branding: { appName: '' }, logo: { dark: png } })
    expect(response.status).toBe(422)
    const body = (await response.json()) as { code: string; issues: string[] }
    expect(body.code).toBe('BRANDING_INVALID')
    expect(body.issues).toContain('logo.dark: needs a light logo')
    expect(await harness.db.select().from(orgBranding)).toEqual([])
  })

  it('refuses a malformed body', async () => {
    await grantTestAdmin(harness.db, userId)
    for (const body of [{}, { branding: {} }, { branding: {}, logo: { light: { file: 'x', extra: 1 } } }]) {
      expect((await call('PUT', body)).status).toBe(422)
    }
  })

  it('works with an admin API key', async () => {
    await grantTestAdmin(harness.db, userId)
    const { key } = await createAdminApiKey(harness, 'branding')
    const headers = { 'x-api-key': key }
    expect((await call('GET', undefined, headers)).status).toBe(200)
    const put = await call('PUT', { branding: { appName: 'Keyed' }, logo: {} }, headers)
    expect(put.status).toBe(200)
  })

  it('refuses a member who is not an admin, and writes nothing', async () => {
    for (const response of [await call('GET'), await call('PUT', { branding: { appName: 'Nope' }, logo: {} })]) {
      expect(response.status).toBe(403)
      expect(await response.json()).toEqual({ code: 'ADMIN_REQUIRED' })
    }
    expect(await harness.db.select().from(orgBranding)).toEqual([])
  })

  it('answers 401 without a session', async () => {
    for (const response of [await call('GET', undefined, {}), await call('PUT', { branding: {}, logo: {} }, {})]) {
      expect(response.status).toBe(401)
    }
  })

  it('refuses a raw __proto__ member, which would skip the size cap and the key checks', async () => {
    await grantTestAdmin(harness.db, userId)
    const raw = '{"branding":{"__proto__":{"appName":"Hidden"}},"logo":{}}'
    const res = await harness.app.handle(
      new Request('http://localhost/v1/admin/branding', {
        method: 'PUT',
        headers: { ...authHeaders(harness.bearerToken), 'content-type': 'application/json' },
        body: raw,
      }),
    )
    expect(res.status).toBe(422)
    expect(await harness.db.select().from(orgBranding)).toEqual([])
  })
})
