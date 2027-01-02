/* UNLICENSED — license TBD. This file is not licensed under MPL-2.0.
 * All rights reserved. See admin/LICENSE.
 * Enterprise support and licensing: contact info@thunderbolt.io. */

import type { AdminGroup, AdminGroupMember, UsageLimitView } from '@shared/admin-api'
import type { GroupOrgAgentGrant } from '@shared/org-agents'
import type { FakeReply, FakeRequest } from '../../test-utils'
import { makeMember } from '../members/member-fixtures'

export const ops: AdminGroup = {
  id: 'g1',
  name: 'Ops',
  description: null,
  memberCount: 1,
  createdAt: '2026-11-01T00:00:00.000Z',
  source: { kind: 'local' },
}

/** A group synced from an IdP: read-only in the admin screens. */
export const engineering: AdminGroup = {
  id: 'scim-g1',
  name: 'Engineering',
  description: null,
  memberCount: 2,
  createdAt: '2026-11-01T00:00:00.000Z',
  source: { kind: 'scim', connection: { id: 'conn-1', name: 'Northwind', vendor: 'keycloak' } },
}

/** The $200 monthly limit the groups backend holds on `ops`. */
export const opsLimit: UsageLimitView = {
  target: { kind: 'group', groupId: 'g1', name: 'Ops', source: 'local' },
  monthlyLimitCents: 20000,
  updatedAt: '2026-11-02T00:00:00.000Z',
}

export const ada: AdminGroupMember = {
  userId: 'user-1',
  email: 'ada@example.com',
  name: 'Ada Lovelace',
  addedAt: '2026-11-02T00:00:00.000Z',
}

export const bob = makeMember({ userId: 'user-2', email: 'bob@example.com', name: 'Bob' })

/** An agent granted to `ops`. */
export const reviewerGrant: GroupOrgAgentGrant = { grantId: 'grant-1', agent: { id: 'a1', name: 'Reviewer' } }

/**
 * A backend with the group `ops` holding Ada and granted Reviewer, and members Ada and Bob. The
 * groups list answers a search `q` by name. A created group is served back as `g-new`.
 */
export const groupBackend = () => {
  let created: AdminGroup | null = null
  return ({ method, path, search, body }: FakeRequest): FakeReply => {
    if (path === 'admin/usage-limits') {
      return method === 'PUT' ? { status: 204 } : { body: { limits: [opsLimit], nextCursor: null } }
    }
    if (method === 'DELETE') {
      return { status: 204 }
    }
    if (method === 'POST' && path === 'admin/groups') {
      created = { ...ops, id: 'g-new', ...(body as object), memberCount: 0 }
      return { body: created }
    }
    if (created && path.startsWith('admin/groups/g-new')) {
      return path.endsWith('/members') ? { body: { items: [], nextCursor: null } } : { body: created }
    }
    if (method === 'POST' && path.endsWith('/members')) {
      return { status: 204 }
    }
    if (method === 'PATCH') {
      return { body: { ...ops, ...(body as object) } }
    }
    if (path === 'admin/link-reviews') {
      return { body: { reviews: [], nextCursor: null } }
    }
    if (path === 'admin/invitations') {
      return { body: { items: [], nextCursor: null } }
    }
    if (path === 'admin/members') {
      return { body: { items: [makeMember(), bob], nextCursor: null } }
    }
    if (path === 'admin/groups/g1/members') {
      return { body: { items: [ada], nextCursor: null } }
    }
    if (path === 'admin/groups') {
      const q = search.get('q')?.toLowerCase()
      return { body: { items: q && !ops.name.toLowerCase().includes(q) ? [] : [ops], nextCursor: null } }
    }
    if (path === 'admin/org-agents/grants') {
      return { body: { items: [reviewerGrant] } }
    }
    return { body: ops }
  }
}
