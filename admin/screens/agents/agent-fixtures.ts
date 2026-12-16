/* UNLICENSED — license TBD. This file is not licensed under MPL-2.0.
 * All rights reserved. See admin/LICENSE.
 * Enterprise support and licensing: contact info@thunderbolt.io. */

import type { AdminConnection, AdminGroup, ScimGroup } from '@shared/admin-api'
import type { AdminOrgAgent } from '@shared/org-agents'
import type { OrgProviderConnection } from '@shared/org-connections'
import { orgPolicyDefaults, type OrgPolicyValues } from '@shared/org-policies'
import type { FakeReply, FakeRequest } from '../../test-utils'

/** An org agent as the admin API answers with it. */
export const makeOrgAgent = (overrides: Partial<AdminOrgAgent> = {}): AdminOrgAgent => ({
  id: 'agent-1',
  name: 'Coder',
  description: 'Writes code',
  url: 'wss://coder.example.com/acp',
  haystack: null,
  category: 'sealed',
  enabled: true,
  capabilities: {
    protocolVersion: 1,
    agentInfo: { name: 'coder', title: 'Coder', version: '2.0.0' },
    loadSession: true,
    skills: false,
    resume: false,
    promptCapabilities: { image: true, audio: false, embeddedContext: false },
    mcpCapabilities: { http: false, sse: false },
    modes: [{ id: 'ask', name: 'Ask' }],
    models: [{ id: 'fast', name: 'Fast model' }],
  },
  capabilitiesProbedAt: '2026-11-30T10:00:00.000Z',
  grants: [{ id: 'grant-1', target: { kind: 'local_group', groupId: 'g1', name: 'Ops' } }],
  prices: null,
  createdAt: '2026-11-30T10:00:00.000Z',
  updatedAt: '2026-11-30T10:00:00.000Z',
  ...overrides,
})

/** An admin Haystack workspace connection. */
export const haystackConnection: OrgProviderConnection = {
  id: 'conn-haystack',
  provider: 'haystack',
  name: 'Docs workspace',
  url: 'https://api.cloud.deepset.ai/api/v1/workspaces/docs',
  origin: 'admin',
  enabled: true,
  credential: { set: false },
  config: {},
  stops: { features: [], models: [], agents: [] },
  createdAt: '2026-11-30T10:00:00.000Z',
  updatedAt: '2026-11-30T10:00:00.000Z',
}

/** A Haystack pipeline agent on `haystackConnection`. */
export const makeHaystackAgent = (overrides: Partial<AdminOrgAgent> = {}): AdminOrgAgent =>
  makeOrgAgent({
    id: 'agent-hr',
    name: 'HR Docs',
    description: null,
    url: null,
    haystack: { connectionId: haystackConnection.id, pipelineName: 'hr-rag', pipelineId: 'p-1', files: true },
    ...overrides,
  })

export const makeLocalGroup = (id: string, name: string): AdminGroup => ({
  id,
  name,
  description: null,
  memberCount: 1,
  createdAt: '2026-11-01T00:00:00.000Z',
  source: { kind: 'local' },
})

export const makeConnection = (overrides: Partial<AdminConnection> = {}): AdminConnection => ({
  id: 'conn-1',
  name: 'Entra',
  status: 'active',
  matchClaim: 'email',
  sso: null,
  scim: { scimConnectionId: 'scim-conn-1' },
  claimedDomains: [],
  createdAt: '2026-11-01T00:00:00.000Z',
  ...overrides,
})

export const makeScimGroup = (id: string, displayName: string): ScimGroup => ({
  id,
  displayName,
  externalId: null,
  memberCount: 1,
})

type AgentBackendOptions = {
  agents?: AdminOrgAgent[]
  policies?: OrgPolicyValues
  /** Answers a save (POST or PATCH of an agent) with this instead. */
  saveReply?: FakeReply
}

/**
 * A fake admin backend for the Agents screen: its agents, one local group, one SCIM connection and
 * group. It keeps policy changes, as the real one does, so a read after a change sees it.
 */
export const agentBackend = ({
  agents = [makeOrgAgent()],
  policies = orgPolicyDefaults,
  saveReply,
}: AgentBackendOptions = {}) => {
  let storedPolicies = policies
  return (request: FakeRequest): FakeReply => {
    if (request.method === 'GET' && request.path === 'admin/org-agents') {
      return { body: { items: agents } }
    }
    if (request.method === 'GET' && request.path === 'admin/policies') {
      return { body: storedPolicies }
    }
    if (request.method === 'PATCH' && request.path === 'admin/policies') {
      storedPolicies = { ...storedPolicies, ...(request.body as Partial<OrgPolicyValues>) }
      return { body: storedPolicies }
    }
    if (request.method === 'GET' && request.path === 'admin/groups') {
      return { body: { items: [makeLocalGroup('g1', 'Ops'), makeLocalGroup('g2', 'Sales')], nextCursor: null } }
    }
    if (request.method === 'GET' && request.path === 'admin/org-connections') {
      return { body: { items: [haystackConnection] } }
    }
    if (request.method === 'GET' && request.path === 'admin/connections') {
      return { body: { items: [makeConnection()] } }
    }
    if (request.method === 'GET' && request.path === 'admin/connections/conn-1/scim-groups') {
      return { body: { items: [makeScimGroup('scim-1', 'Engineering')], nextCursor: null } }
    }
    if (request.method === 'POST' && request.path === 'admin/org-agents') {
      return (
        saveReply ?? {
          body: makeOrgAgent({ id: 'agent-new', ...(request.body as Partial<AdminOrgAgent>), grants: [] }),
        }
      )
    }
    if (request.method === 'PATCH' && request.path.startsWith('admin/org-agents/')) {
      return (
        saveReply ?? { body: { ...agents[0], ...(request.body as Partial<AdminOrgAgent>), grants: agents[0].grants } }
      )
    }
    if (request.method === 'POST' && request.path.endsWith('/probe')) {
      return { body: agents[0] }
    }
    if (request.method === 'DELETE') {
      return { status: 204 }
    }
    return { body: { items: [], nextCursor: null } }
  }
}
