/* UNLICENSED — license TBD. This file is not licensed under MPL-2.0.
 * All rights reserved. See admin/LICENSE.
 * Enterprise support and licensing: contact info@thunderbolt.io. */

import { createClient } from '@/lib/http'
import { orgPolicyDefaults } from '@shared/org-policies'
import { describe, expect, it, mock } from 'bun:test'
import { AdminApiError, createAdminApi } from './client'

type Reply = { status?: number; body?: unknown }

/** An admin API on a fake backend that records each request and answers with `reply`. */
const setup = (reply: Reply = {}) => {
  const requests: Request[] = []
  const http = createClient({
    prefixUrl: 'http://backend.test/v1',
    fetch: async (input) => {
      requests.push(input as Request)
      const status = reply.status ?? 200
      return new Response(status === 204 ? null : JSON.stringify(reply.body ?? {}), { status })
    },
  })
  const onAdminRequired = mock(() => {})
  return { api: createAdminApi(http, { onAdminRequired }), requests, onAdminRequired }
}

describe('createAdminApi', () => {
  it('sends each call to its route with its body and query', async () => {
    const { api, requests } = setup({ body: { items: [], nextCursor: null } })
    await api.members.list({ q: 'ada', cursor: 'c1' })
    await api.members.update('u/1', { name: 'Ada' })
    await api.domains.setEnrollment('d1', true)
    await api.groups.addMember('g1', 'u1')

    const [list, update, enrollment, addMember] = requests
    expect(list.method).toBe('GET')
    expect(list.url).toBe('http://backend.test/v1/admin/members?cursor=c1&q=ada')
    expect(update.method).toBe('PATCH')
    expect(update.url).toBe('http://backend.test/v1/admin/members/u%2F1')
    expect(await update.json()).toEqual({ name: 'Ada' })
    expect(enrollment.method).toBe('PUT')
    expect(await enrollment.json()).toEqual({ enabled: true })
    expect(addMember.url).toBe('http://backend.test/v1/admin/groups/g1/members')
    expect(await addMember.json()).toEqual({ userId: 'u1' })
  })

  it('reads quota settings, sends a sparse patch and validates before writing', async () => {
    const settings = {
      anonymousFiveHourCents: 1,
      anonymousSevenDayCents: null,
      registeredFiveHourCents: null,
      registeredSevenDayCents: null,
    }
    const { api, requests } = setup({ body: settings })
    expect(await api.usageQuotas.get()).toEqual(settings)
    expect(await api.usageQuotas.update({ anonymousFiveHourCents: 1 })).toEqual(settings)
    expect(() => api.usageQuotas.update({})).toThrow()
    expect(requests.map((r) => [r.method, new URL(r.url).pathname])).toEqual([
      ['GET', '/v1/admin/usage-quotas'],
      ['PATCH', '/v1/admin/usage-quotas'],
    ])
    expect(await requests[1].json()).toEqual({ anonymousFiveHourCents: 1 })
  })
  it('passes the request cursor, encodes the id, and accepts empty resolution and reset responses', async () => {
    const page = { items: [], nextCursor: 'two' }
    const list = setup({ body: page })
    expect(await list.api.usageRequests.list({ cursor: 'a/b', limit: 4 })).toEqual(page)
    const url = new URL(list.requests[0].url)
    expect(url.pathname).toBe('/v1/admin/usage-requests')
    expect(Object.fromEntries(url.searchParams)).toEqual({ cursor: 'a/b', limit: '4' })
    const { api, requests } = setup({ status: 204 })
    await api.usageRequests.resolve('a/b', { action: 'reset' })
    await api.usageQuotas.reset({ target: { kind: 'organization' }, window: 'all' })
    expect(requests.map((r) => [r.method, new URL(r.url).pathname])).toEqual([
      ['POST', '/v1/admin/usage-requests/a%2Fb/resolve'],
      ['POST', '/v1/admin/usage-resets'],
    ])
    expect(await requests[0].json()).toEqual({ action: 'reset' })
    expect(await requests[1].json()).toEqual({ target: { kind: 'organization' }, window: 'all' })
    const stale = setup({ status: 409, body: { code: 'USAGE_LIMIT_CHANGED' } })
    await expect(stale.api.usageRequests.resolve('id', { action: 'raise', limitCents: 100 })).rejects.toMatchObject({
      status: 409,
      code: 'USAGE_LIMIT_CHANGED',
    })
  })
  it('reads and changes the org policies', async () => {
    const policies = { ...orgPolicyDefaults, personal_models_allowed: false }
    const { api, requests } = setup({ body: policies })
    expect(await api.orgPolicies.get()).toEqual(policies)
    expect(await api.orgPolicies.update({ personal_models_allowed: false })).toEqual(policies)

    const [get, update] = requests
    expect(get.method).toBe('GET')
    expect(get.url).toBe('http://backend.test/v1/admin/policies')
    expect(update.method).toBe('PATCH')
    expect(update.url).toBe('http://backend.test/v1/admin/policies')
    expect(await update.json()).toEqual({ personal_models_allowed: false })
  })

  it('lists, creates, changes and removes org skills', async () => {
    const skill = { id: 's/1', name: 'notes' }
    const { api, requests } = setup({ body: { items: [skill], ...skill } })
    expect(await api.orgSkills.list()).toMatchObject([skill])
    await api.orgSkills.create({ name: 'notes', label: 'Notes', description: 'D.', instruction: 'I.' })
    await api.orgSkills.update('s/1', { enabled: false })
    await api.orgSkills.remove('s/1')

    expect(requests.map(({ method, url }) => `${method} ${url}`)).toEqual([
      'GET http://backend.test/v1/admin/org-skills',
      'POST http://backend.test/v1/admin/org-skills',
      'PATCH http://backend.test/v1/admin/org-skills/s%2F1',
      'DELETE http://backend.test/v1/admin/org-skills/s%2F1',
    ])
    expect(await requests[1].json()).toEqual({ name: 'notes', label: 'Notes', description: 'D.', instruction: 'I.' })
    expect(await requests[2].json()).toEqual({ enabled: false })
  })

  it('sends the org agent calls to their routes', async () => {
    const { api, requests } = setup({ body: { items: [] } })
    await api.orgAgents.list()
    await api.orgAgents.create({ url: 'wss://agent.test', category: 'sealed', grants: [{ localGroupId: 'g1' }] })
    await api.orgAgents.update('a/1', { enabled: false })
    await api.orgAgents.probe('a1')
    await api.orgAgents.listForLocalGroup('g1')
    await api.orgAgents.listForMember('u1')
    await api.orgAgents.listForConnection('c1')

    const [list, create, update, probe, forGroup, forMember, forConnection] = requests
    expect(list.url).toBe('http://backend.test/v1/admin/org-agents')
    expect(create.method).toBe('POST')
    expect(await create.json()).toEqual({
      url: 'wss://agent.test',
      category: 'sealed',
      grants: [{ localGroupId: 'g1' }],
    })
    expect(update.method).toBe('PATCH')
    expect(update.url).toBe('http://backend.test/v1/admin/org-agents/a%2F1')
    expect(await update.json()).toEqual({ enabled: false })
    expect(probe.method).toBe('POST')
    expect(probe.url).toBe('http://backend.test/v1/admin/org-agents/a1/probe')
    expect(forGroup.url).toBe('http://backend.test/v1/admin/org-agents/grants?localGroupId=g1')
    expect(forMember.url).toBe('http://backend.test/v1/admin/org-agents/member-access/u1')
    expect(forConnection.url).toBe('http://backend.test/v1/admin/org-agents/grants?identityConnectionId=c1')
  })

  it('removes an org agent with a DELETE', async () => {
    const { api, requests } = setup({ status: 204 })
    await api.orgAgents.remove('a1')
    expect(requests[0].method).toBe('DELETE')
    expect(requests[0].url).toBe('http://backend.test/v1/admin/org-agents/a1')
  })

  it('sends the org connection and MCP server calls to their routes', async () => {
    const { api, requests } = setup({ body: { items: [] } })
    await api.orgConnections.list()
    await api.orgConnections.create({ provider: 'openai', name: 'OpenAI', apiKey: 'sk-test-0000' })
    await api.orgConnections.update('c/1', { enabled: false })
    await api.orgConnections.test({ provider: 'openai', connectionId: 'c1' })
    await api.orgMcpServers.list()
    await api.orgMcpServers.update('s1', { token: null })
    await api.orgMcpServers.test({ type: 'http', url: 'https://mcp.example.com/mcp', serverId: 's1' })

    expect(requests.map((request) => `${request.method} ${new URL(request.url).pathname}`)).toEqual([
      'GET /v1/admin/org-connections',
      'POST /v1/admin/org-connections',
      'PATCH /v1/admin/org-connections/c%2F1',
      'POST /v1/admin/org-connections/test',
      'GET /v1/admin/org-mcp-servers',
      'PATCH /v1/admin/org-mcp-servers/s1',
      'POST /v1/admin/org-mcp-servers/test',
    ])
    expect(await requests[2].json()).toEqual({ enabled: false })
    expect(await requests[5].json()).toEqual({ token: null })
  })

  it('removes an org connection and an MCP server', async () => {
    const { api, requests } = setup({ status: 204 })
    await api.orgConnections.remove('c1')
    await api.orgMcpServers.remove('s1')
    expect(requests.map((request) => `${request.method} ${new URL(request.url).pathname}`)).toEqual([
      'DELETE /v1/admin/org-connections/c1',
      'DELETE /v1/admin/org-mcp-servers/s1',
    ])
  })

  it('calls the org model routes', async () => {
    const { api, requests } = setup({ body: { items: [] } })
    await api.orgModels.list()
    await api.orgModels.create({ providerConnectionId: 'c1', models: [{ model: 'm', name: 'M' }] })
    await api.orgModels.update('m/1', { enabled: false })
    await api.orgModels.catalog('c 1')
    await api.orgModels.test({ providerConnectionId: 'c1', model: 'm' })
    expect(requests.map((request) => `${request.method} ${new URL(request.url).pathname}`)).toEqual([
      'GET /v1/admin/org-models',
      'POST /v1/admin/org-models',
      'PATCH /v1/admin/org-models/m%2F1',
      'GET /v1/admin/org-models/catalog',
      'POST /v1/admin/org-models/test',
    ])
    expect(new URL(requests[3].url).searchParams.get('providerConnectionId')).toBe('c 1')
    expect(await requests[2].json()).toEqual({ enabled: false })
    const removed = setup({ status: 204 })
    await removed.api.orgModels.remove('m1')
    expect(`${removed.requests[0].method} ${new URL(removed.requests[0].url).pathname}`).toBe(
      'DELETE /v1/admin/org-models/m1',
    )
  })

  it('sends no q for a cleared member search', async () => {
    const { api, requests } = setup({ body: { items: [], nextCursor: null } })
    await api.members.list({ q: '' })
    expect(new URL(requests[0].url).searchParams.has('q')).toBe(false)
  })

  it('sends an invitation expiry filter, and no q for a cleared link-review search', async () => {
    const invitations = setup({ body: { items: [], nextCursor: null } })
    await invitations.api.invitations.list({ status: 'pending', expired: false })
    expect(new URL(invitations.requests[0].url).searchParams.get('expired')).toBe('false')
    const reviews = setup({ body: { reviews: [], nextCursor: null } })
    await reviews.api.linkReviews.list({ q: '' })
    expect(new URL(reviews.requests[0].url).searchParams.has('q')).toBe(false)
  })

  it('sends the waitlist list and approve calls to their routes, with no q for a cleared search', async () => {
    const { api, requests } = setup({ body: { items: [], nextCursor: null } })
    await api.waitlist.list({ q: 'ada', cursor: 'c1', limit: 20 })
    await api.waitlist.list({ q: '' })
    await api.waitlist.approve('w/1')

    const [list, cleared, approve] = requests
    expect(list.method).toBe('GET')
    const params = new URL(list.url).searchParams
    expect(new URL(list.url).pathname).toBe('/v1/admin/waitlist')
    expect([params.get('q'), params.get('cursor'), params.get('limit')]).toEqual(['ada', 'c1', '20'])
    expect(new URL(cleared.url).searchParams.has('q')).toBe(false)
    expect(approve.method).toBe('POST')
    expect(approve.url).toBe('http://backend.test/v1/admin/waitlist/w%2F1/approve')
  })

  it("sends an audit search's matched actions comma-separated, and none when nothing matched", async () => {
    const { api, requests } = setup({ body: { events: [], nextCursor: null } })
    await api.auditEvents.list({ q: 'sign', qActions: ['auth.sign_in', 'auth.sign_out'] })
    await api.auditEvents.list({ q: 'ada', qActions: [] })
    expect(new URL(requests[0].url).searchParams.get('qActions')).toBe('auth.sign_in,auth.sign_out')
    expect(new URL(requests[1].url).searchParams.has('qActions')).toBe(false)
  })

  it('reads usage events as a page and the totals under the same filters', async () => {
    const filter = { userId: 'u1', from: '2026-11-01T00:00:00.000Z' }
    const events = setup({ body: { events: [{ id: 'x1' }], nextCursor: 'n' } })
    expect(await events.api.usage.events({ ...filter, cursor: 'c1' })).toMatchObject({
      items: [{ id: 'x1' }],
      nextCursor: 'n',
    })
    const totals = setup({ body: { turns: 2, inputTokens: 3, outputTokens: 4, costNanoUsd: '5' } })
    expect(await totals.api.usage.totals(filter)).toMatchObject({ turns: 2, costNanoUsd: '5' })

    const eventsUrl = new URL(events.requests[0].url)
    expect(eventsUrl.pathname).toBe('/v1/admin/usage-events')
    expect([eventsUrl.searchParams.get('userId'), eventsUrl.searchParams.get('cursor')]).toEqual(['u1', 'c1'])
    const totalsUrl = new URL(totals.requests[0].url)
    expect(totalsUrl.pathname).toBe('/v1/admin/usage-totals')
    expect(totalsUrl.searchParams.get('from')).toBe(filter.from)
  })

  it('returns audit events and link reviews as pages', async () => {
    const event = { id: 'e1' }
    const events = await setup({ body: { events: [event], nextCursor: 'n' } }).api.auditEvents.list()
    expect(events).toMatchObject({ items: [event], nextCursor: 'n' })
    const one = setup({ body: event })
    expect(await one.api.auditEvents.get('e/1')).toMatchObject(event)
    expect(new URL(one.requests[0].url).pathname).toBe('/v1/admin/audit-events/e%2F1')
    expect(await setup({ body: { reviews: [], nextCursor: null } }).api.linkReviews.list()).toEqual({
      items: [],
      nextCursor: null,
    })
  })

  it('unwraps the lists that have no cursor', async () => {
    expect(await setup({ body: { items: [{ id: 'd1' }] } }).api.domains.list()).toMatchObject([{ id: 'd1' }])
  })

  it('accepts an empty 204 answer', async () => {
    await expect(setup({ status: 204 }).api.waitlist.remove('w1')).resolves.toBeUndefined()
  })

  it('throws the API error code', async () => {
    const { api, onAdminRequired } = setup({ status: 409, body: { code: 'GROUP_NAME_TAKEN' } })
    const result = api.groups.create({ name: 'Ops' })
    await expect(result).rejects.toBeInstanceOf(AdminApiError)
    await expect(result).rejects.toMatchObject({ status: 409, code: 'GROUP_NAME_TAKEN' })
    expect(onAdminRequired).not.toHaveBeenCalled()
  })

  it('reports a lost admin role so the session can be read again', async () => {
    const { api, onAdminRequired } = setup({ status: 403, body: { code: 'ADMIN_REQUIRED' } })
    await expect(api.breakGlass.get()).rejects.toMatchObject({ code: 'ADMIN_REQUIRED' })
    expect(onAdminRequired).toHaveBeenCalledTimes(1)
  })

  it('carries the field an SSO edit refused', async () => {
    const { api } = setup({ status: 409, body: { code: 'SSO_IDENTITY_FIELD_LOCKED', field: 'clientId' } })
    await expect(api.connections.update('c1', { oidc: { clientId: 'x' } })).rejects.toMatchObject({
      code: 'SSO_IDENTITY_FIELD_LOCKED',
      field: 'clientId',
    })
  })

  it('falls back to the status for a response without a code', async () => {
    await expect(setup({ status: 500, body: 'nope' }).api.breakGlass.get()).rejects.toMatchObject({ code: '500' })
  })
})
