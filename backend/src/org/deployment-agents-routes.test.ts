/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { clearSettingsCache } from '@/config/settings'
import { auditEvent, inferenceUsage, orgAgent, orgProviderConnection, user } from '@/db/schema'
import { getCurrentOrganizationId } from '@/identity/current-organization'
import { seedDeploymentAgent, seedDeploymentConnection } from '@/test-utils/deployment-connections'
import { createAdminTestApp } from '@/test-utils/admin-app'
import { authHeaders, type TestAppHandle } from '@/test-utils/e2e'
import { grantTestAdmin } from '@/test-utils/identity'
import { recordAgentUsage } from '@/inference/usage-ledger'
import type { OrgDeploymentAgentsResponse } from '@shared/org-agents'
import { maxOrgModelPriceUsdPerMTok } from '@shared/org-models'
import type { OrgResourcesResponse } from '@shared/org-resources'
import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { eq } from 'drizzle-orm'

describe('deployment agent switches', () => {
  let harness: TestAppHandle
  let userId: string
  const savedEnabledAgents = process.env.ENABLED_AGENTS

  beforeEach(async () => {
    harness = await createAdminTestApp()
    const [row] = await harness.db.select({ id: user.id }).from(user).where(eq(user.email, harness.email))
    userId = row.id
    await grantTestAdmin(harness.db, row.id)
    const connectionId = await seedDeploymentConnection(harness.db, { provider: 'haystack' })
    await seedDeploymentAgent(harness.db, { slug: 'hr-docs', name: 'HR Docs', connectionId })
  })

  afterEach(async () => {
    if (savedEnabledAgents === undefined) {
      delete process.env.ENABLED_AGENTS
    } else {
      process.env.ENABLED_AGENTS = savedEnabledAgents
    }
    clearSettingsCache()
    await harness.cleanup()
  })

  const call = (path: string, init: RequestInit = {}) =>
    harness.app.handle(
      new Request(`http://localhost/v1${path}`, {
        ...init,
        headers: { ...authHeaders(harness.bearerToken), 'content-type': 'application/json' },
      }),
    )
  const list = async () =>
    ((await (await call('/admin/deployment-agents')).json()) as OrgDeploymentAgentsResponse).items
  const memberAgentIds = async () =>
    ((await (await call('/org/resources')).json()) as OrgResourcesResponse).agents.map(({ id }) => id)
  const switchAgent = (id: string, body: unknown) =>
    call(`/admin/deployment-agents/${id}`, { method: 'PATCH', body: JSON.stringify(body) })

  it('hides a pipeline from members while its Haystack connection is removed, and shows it once added back', async () => {
    const [connection] = await harness.db.select().from(orgProviderConnection)
    expect((await call(`/admin/org-connections/${connection.id}`, { method: 'DELETE' })).status).toBe(204)
    expect(await memberAgentIds()).toEqual([])
    const added = await call('/admin/org-connections', {
      method: 'POST',
      body: JSON.stringify({ provider: 'haystack', name: 'Haystack', url: connection.url }),
    })
    expect(added.status).toBe(200)
    expect(await memberAgentIds()).toEqual(['hr-docs'])
  })

  it('turns a pipeline off, which drops it from the member list, auditing the change once', async () => {
    expect(await list()).toEqual([
      { id: 'hr-docs', name: 'HR Docs', description: null, enabled: true, allowedByEnv: true, prices: null },
    ])
    expect(await memberAgentIds()).toEqual(['hr-docs'])

    expect(await (await switchAgent('hr-docs', { enabled: false })).json()).toMatchObject({ enabled: false })
    await switchAgent('hr-docs', { enabled: false })
    expect(await memberAgentIds()).toEqual([])
    const events = await harness.db.select().from(auditEvent).where(eq(auditEvent.action, 'org_agent.updated'))
    expect(events).toHaveLength(1)
    expect(events[0]).toMatchObject({ targetId: 'hr-docs', changes: { enabled: { from: true, to: false } } })
  })

  it("answers 404 for an admin agent's id, and ignores a name sent with the switch", async () => {
    await harness.db
      .insert(orgAgent)
      .values({ id: 'admin-agent', orgId: getCurrentOrganizationId(), name: 'Coder', url: 'wss://coder.test/acp' })
    const response = await switchAgent('admin-agent', { enabled: false })
    expect(response.status).toBe(404)
    expect(await response.json()).toMatchObject({ code: 'ORG_AGENT_NOT_FOUND' })
    // A field the body schema doesn't list is dropped, not applied.
    expect((await switchAgent('hr-docs', { enabled: false, name: 'Renamed' })).status).toBe(200)
    expect(await list()).toMatchObject([{ id: 'hr-docs', name: 'HR Docs', enabled: false }])
    expect((await switchAgent('hr-docs', {})).status).toBe(422)
  })

  describe('prices', () => {
    const events = () => harness.db.select().from(auditEvent).where(eq(auditEvent.action, 'org_agent.updated'))

    it('prices a pipeline with no change to its switch, auditing it, and nothing for the same price again', async () => {
      const response = await switchAgent('hr-docs', { prices: { input: 2.5, output: 3 } })
      expect(await response.json()).toMatchObject({ enabled: true, prices: { input: 2.5, output: 3 } })
      expect((await switchAgent('hr-docs', { prices: { input: 2.5, output: 3 } })).status).toBe(200)
      expect(await list()).toMatchObject([{ id: 'hr-docs', enabled: true, prices: { input: 2.5, output: 3 } }])
      expect((await events()).map((event) => event.changes)).toEqual([
        { prices: { from: null, to: { input: 2.5, output: 3, cacheRead: null } } },
      ])
      // The ledger prices a turn from this row.
      await recordAgentUsage(harness.db, userId, 'hr-docs', { inputTokens: 1000, outputTokens: 100, totalTokens: 1100 })
      const [usage] = await harness.db.select().from(inferenceUsage).where(eq(inferenceUsage.model, 'hr-docs'))
      expect(usage.costNanoUsd).toBe(2_800_000n)
    })

    it('changes the switch and the price in one request, with one event holding both', async () => {
      await switchAgent('hr-docs', { prices: { input: 1, output: 2 } })
      const response = await switchAgent('hr-docs', { enabled: false, prices: { input: 3, output: 4 } })
      expect(await response.json()).toMatchObject({ enabled: false, prices: { input: 3, output: 4 } })
      expect(await list()).toMatchObject([{ enabled: false, prices: { input: 3, output: 4 } }])
      // One event per request that changed something: the pricing one, then the combined one.
      expect(await events()).toHaveLength(2)
      expect(await events()).toContainEqual(
        expect.objectContaining({
          changes: {
            enabled: { from: true, to: false },
            prices: {
              from: { input: 1, output: 2, cacheRead: null },
              to: { input: 3, output: 4, cacheRead: null },
            },
          },
        }),
      )
    })

    it('lists a priced and an unpriced pipeline side by side', async () => {
      const connectionId = (await harness.db.select().from(orgProviderConnection))[0].id
      await seedDeploymentAgent(harness.db, { slug: 'legal', name: 'Legal', connectionId })
      await switchAgent('legal', { prices: { input: 1, output: 2 } })
      expect((await list()).map(({ id, prices }) => [id, prices])).toEqual([
        ['hr-docs', null],
        ['legal', { input: 1, output: 2 }],
      ])
    })

    it('reads null prices for an unpriced pipeline', async () => {
      expect(await list()).toMatchObject([{ id: 'hr-docs', prices: null }])
    })

    it('refuses an empty body, half a price, a cache price and a bad price', async () => {
      for (const body of [
        {},
        { prices: { input: 1 } },
        { prices: { output: 1 } },
        { prices: { input: 1, output: 1, cacheRead: 1 } },
        { prices: { input: -1, output: 1 } },
        { prices: { input: 1, output: maxOrgModelPriceUsdPerMTok + 1 } },
        { prices: { input: 0.0004, output: 1 } },
        { prices: { input: 1, output: 2.0004 } },
      ]) {
        expect((await switchAgent('hr-docs', body)).status).toBe(422)
      }
      expect(await events()).toEqual([])
    })

    it('leaves the price out of what members read', async () => {
      await switchAgent('hr-docs', { prices: { input: 2.5, output: 3 } })
      const text = await (await call('/org/resources')).text()
      expect(text).toContain('hr-docs')
      expect(text).not.toContain('prices')
    })
  })

  it('reports allowedByEnv from ENABLED_AGENTS, read per request', async () => {
    process.env.ENABLED_AGENTS = 'another-agent'
    clearSettingsCache()
    expect(await list()).toMatchObject([{ id: 'hr-docs', allowedByEnv: false }])
    process.env.ENABLED_AGENTS = 'hr-docs'
    clearSettingsCache()
    expect(await list()).toMatchObject([{ id: 'hr-docs', allowedByEnv: true }])
  })
})
