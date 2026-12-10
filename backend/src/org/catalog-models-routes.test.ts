/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { inferenceUsage } from '@/db/inference-usage-schema'
import { auditEvent, orgModel, session as sessionTable, user } from '@/db/schema'
import { signTestToken } from '@/test-utils/auth-token'
import { connectionsFrom, seedDeploymentConnection, seedManagedModels } from '@/test-utils/deployment-connections'
import { createAdminTestApp } from '@/test-utils/admin-app'
import { authHeaders, type TestAppHandle } from '@/test-utils/e2e'
import { grantTestAdmin } from '@/test-utils/identity'
import { defaultModelGlm53, defaultModelOpus55, defaultModels } from '@shared/defaults/models'
import { inferenceModelHeader } from '@shared/inference-usage'
import type { OrgCatalogModel, OrgCatalogModelsResponse } from '@shared/org-catalog-models'
import type { OrgResourcesResponse } from '@shared/org-resources'
import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { eq } from 'drizzle-orm'

const opus = defaultModelOpus55.model
const glm = defaultModelGlm53.model

describe('catalog model switches', () => {
  let harness: TestAppHandle
  let userId: string
  const upstream: string[] = []

  beforeEach(async () => {
    upstream.length = 0
    harness = await createAdminTestApp({
      // Every provider call lands here, so a refusal shows as none.
      fetchFn: Object.assign(
        async (input: RequestInfo | URL) => {
          upstream.push(input instanceof Request ? input.url : input.toString())
          return new Response('{}', { headers: { 'content-type': 'application/json' } })
        },
        { preconnect: () => undefined },
      ),
      deploymentConnections: connectionsFrom({
        anthropic: { key: 'anthropic-deployment-key' },
        tinfoil: { key: 'tinfoil-deployment-key' },
      }),
    })
    const [row] = await harness.db.select({ id: user.id }).from(user).where(eq(user.email, harness.email))
    userId = row.id
  })

  afterEach(async () => {
    await harness.cleanup()
  })

  const json = { 'content-type': 'application/json' }
  const memberHeaders = () => authHeaders(harness.bearerToken)
  const request = (path: string, init: RequestInit = {}, headers = memberHeaders()) =>
    harness.app.handle(
      new Request(`http://localhost/v1${path}`, { ...init, headers: { ...headers, ...(init.headers ?? {}) } }),
    )
  const switchModel = (slug: string, enabled: boolean) =>
    request(`/admin/catalog-models/${slug}`, { method: 'PATCH', headers: json, body: JSON.stringify({ enabled }) })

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

  const chatCompletions = (headers: Record<string, string>) =>
    request(
      '/chat/completions',
      {
        method: 'POST',
        headers: json,
        body: JSON.stringify({ model: opus, stream: true, messages: [{ role: 'user', content: 'Hi' }] }),
      },
      headers,
    )
  const messages = (headers: Record<string, string>) =>
    request(
      '/chat/v1/messages',
      {
        method: 'POST',
        headers: json,
        body: JSON.stringify({
          model: opus,
          stream: true,
          max_tokens: 16,
          messages: [{ role: 'user', content: 'Hi' }],
        }),
      },
      headers,
    )
  const confidentialChat = (headers: Record<string, string>, model = glm) =>
    request(
      '/tinfoil/chat/completions',
      { method: 'POST', headers: { [inferenceModelHeader]: model }, body: 'opaque-bytes' },
      headers,
    )

  it('answers 401 without a session and 403 to a member who is not an admin', async () => {
    expect((await request('/admin/catalog-models', {}, {})).status).toBe(401)
    expect((await request('/admin/catalog-models')).status).toBe(403)
    expect((await switchModel(opus, false)).status).toBe(403)
  })

  describe('as an admin', () => {
    beforeEach(async () => {
      await grantTestAdmin(harness.db, userId)
    })

    it('lists every built-in model as on, with the connection it runs on', async () => {
      const response = await request('/admin/catalog-models')
      expect(response.status).toBe(200)
      const { items } = (await response.json()) as OrgCatalogModelsResponse
      expect(items.map((item) => item.slug)).toEqual(defaultModels.map((model) => model.model))
      expect(items.find((item) => item.slug === opus)).toEqual({
        slug: opus,
        name: defaultModelOpus55.name,
        description: defaultModelOpus55.description,
        transport: 'direct',
        provider: 'anthropic',
        enabled: true,
        // The test app reads connections in memory, so the database holds none.
        connection: null,
      } satisfies OrgCatalogModel)
      expect(items.find((item) => item.slug === glm)).toMatchObject({ transport: 'tinfoil', provider: 'tinfoil' })
    })

    it('lists the deployment connection a model runs on, on or off', async () => {
      const id = await seedDeploymentConnection(harness.db, {
        provider: 'anthropic',
        key: 'stored-key-0123',
        enabled: false,
      })
      const { items } = (await (await request('/admin/catalog-models')).json()) as OrgCatalogModelsResponse
      expect(items.find((item) => item.slug === opus)?.connection).toEqual({ id, enabled: false })
    })

    it('answers 404 for a slug that is no built-in model', async () => {
      const response = await switchModel('not-a-model', false)
      expect(response.status).toBe(404)
      expect(await response.json()).toMatchObject({ code: 'ORG_MODEL_NOT_FOUND' })
    })

    it('writes the row and one event on the first switch-off, and nothing for a no-op', async () => {
      expect(await (await switchModel(opus, true)).json()).toMatchObject({ slug: opus, enabled: true })
      expect(await harness.db.select().from(orgModel)).toEqual([])

      expect(await (await switchModel(opus, false)).json()).toMatchObject({ slug: opus, enabled: false })
      await switchModel(opus, false)
      const rows = await harness.db.select().from(orgModel)
      expect(rows).toEqual([
        expect.objectContaining({ origin: 'deployment', catalogModel: opus, enabled: false, name: null }),
      ])
      const events = await harness.db.select().from(auditEvent).where(eq(auditEvent.action, 'org_model.updated'))
      expect(events).toHaveLength(1)
      expect(events[0]).toMatchObject({
        targetId: rows[0].id,
        changes: { enabled: { from: true, to: false } },
        metadata: { catalogModel: opus },
      })
    })

    it('refuses a switched-off model on both chat routes and on Tinfoil, for a member and for anonymous, with no hold', async () => {
      await seedManagedModels(harness.db)
      // On, the same requests reach the provider: so an empty upstream below means they were refused.
      await chatCompletions(memberHeaders())
      await messages(memberHeaders())
      await confidentialChat(memberHeaders())
      expect(new Set(upstream)).toEqual(
        new Set([
          'https://api.anthropic.com/v1/chat/completions',
          'https://api.anthropic.com/v1/messages',
          'https://inference.tinfoil.sh/v1/chat/completions',
        ]),
      )
      upstream.length = 0
      await harness.db.delete(inferenceUsage)
      await switchModel(opus, false)
      await switchModel(glm, false)
      const anonymous = await anonymousHeaders()
      for (const headers of [memberHeaders(), anonymous]) {
        for (const response of [
          await chatCompletions(headers),
          await messages(headers),
          await confidentialChat(headers),
        ]) {
          expect(response.status).toBe(404)
          expect(await response.json()).toEqual({ error: { code: 'ORG_MODEL_UNAVAILABLE' } })
        }
      }
      expect(upstream).toEqual([])
      expect(await harness.db.select().from(inferenceUsage)).toEqual([])
    })

    it('lists a switched-off slug in disabledCatalogModels for a member and for anonymous', async () => {
      await switchModel(opus, false)
      for (const headers of [memberHeaders(), await anonymousHeaders()]) {
        const body = (await (await request('/org/resources', {}, headers)).json()) as OrgResourcesResponse
        expect(body.disabledCatalogModels).toEqual([opus])
      }
      await switchModel(opus, true)
      expect(((await (await request('/org/resources')).json()) as OrgResourcesResponse).disabledCatalogModels).toEqual(
        [],
      )
    })

    it('keeps Tinfoil voice working with GLM 5.3 off', async () => {
      await switchModel(glm, false)
      const response = await request('/tinfoil/audio/transcriptions', { method: 'POST', body: 'opaque-audio' })
      expect(response.status).toBe(200)
      expect(upstream).toEqual(['https://inference.tinfoil.sh/v1/audio/transcriptions'])
    })
  })
})
