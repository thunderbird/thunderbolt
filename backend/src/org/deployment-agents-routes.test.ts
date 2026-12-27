/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { clearSettingsCache } from '@/config/settings'
import { auditEvent, orgAgent, orgProviderConnection, user } from '@/db/schema'
import { getCurrentOrganizationId } from '@/identity/current-organization'
import { seedDeploymentAgent, seedDeploymentConnection } from '@/test-utils/deployment-connections'
import { createAdminTestApp } from '@/test-utils/admin-app'
import { authHeaders, type TestAppHandle } from '@/test-utils/e2e'
import { grantTestAdmin } from '@/test-utils/identity'
import type { OrgDeploymentAgentsResponse } from '@shared/org-agents'
import type { OrgResourcesResponse } from '@shared/org-resources'
import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { eq } from 'drizzle-orm'

describe('deployment agent switches', () => {
  let harness: TestAppHandle
  const savedEnabledAgents = process.env.ENABLED_AGENTS

  beforeEach(async () => {
    harness = await createAdminTestApp()
    const [row] = await harness.db.select({ id: user.id }).from(user).where(eq(user.email, harness.email))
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
      { id: 'hr-docs', name: 'HR Docs', description: null, enabled: true, allowedByEnv: true },
    ])
    expect(await memberAgentIds()).toEqual(['hr-docs'])

    expect(await (await switchAgent('hr-docs', { enabled: false })).json()).toMatchObject({ enabled: false })
    await switchAgent('hr-docs', { enabled: false })
    expect(await memberAgentIds()).toEqual([])
    const events = await harness.db.select().from(auditEvent).where(eq(auditEvent.action, 'org_agent.updated'))
    expect(events).toHaveLength(1)
    expect(events[0]).toMatchObject({ targetId: 'hr-docs', changes: { enabled: { from: true, to: false } } })
  })

  it("answers 404 for an admin agent's id, and changes nothing but enabled", async () => {
    await harness.db
      .insert(orgAgent)
      .values({ id: 'admin-agent', orgId: getCurrentOrganizationId(), name: 'Coder', url: 'wss://coder.test/acp' })
    const response = await switchAgent('admin-agent', { enabled: false })
    expect(response.status).toBe(404)
    expect(await response.json()).toMatchObject({ code: 'ORG_AGENT_NOT_FOUND' })
    // The body schema drops any other field, as on every admin route.
    expect((await switchAgent('hr-docs', { enabled: false, name: 'Renamed' })).status).toBe(200)
    expect(await list()).toMatchObject([{ id: 'hr-docs', name: 'HR Docs', enabled: false }])
    expect((await switchAgent('hr-docs', {})).status).toBe(422)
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
