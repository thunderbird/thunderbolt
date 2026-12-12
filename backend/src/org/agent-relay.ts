/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import type { Auth } from '@/auth/auth'
import type { db as DbType, QueryableDatabase } from '@/db/client'
import { orgAgent } from '@/db/schema'
import { asc } from 'drizzle-orm'
import type { RelayTargetGuard } from '@/proxy/ws'
import { grantedResourceIds, liveOrgAgentsWhere, loadMemberGroups } from './access'
import { createOrgResourceDenialRecorder } from './audit'
import { isSameOrgUrl } from './url'

/*
 * The relay's check on org agents: a member may not dial a live admin agent's URL through
 * `/v1/proxy/ws` without a grant. It is a guard on the default path, not a boundary: a different
 * spelling of the URL, a direct dial (desktop without the proxy, loopback) or another ACP client
 * all reach the agent without the relay. See docs/internals/architecture/acp-agents.md.
 */

export type OrgAgentRelayDecision =
  | { allowed: true; agentId?: string }
  | { allowed: false; agentId: string; reason: 'NOT_GRANTED' | 'DISABLED' }

/** The target as compared: no credentials, query or fragment, which `isSameOrgUrl` would refuse to match. */
const comparableTarget = (targetUrl: string) => {
  const target = new URL(targetUrl)
  target.username = ''
  target.password = ''
  target.search = ''
  target.hash = ''
  return target.href
}

/** The address the relay dials, as stored URLs are written. The fragment never leaves the client. */
const dialedEndpoint = (targetUrl: string) => {
  const target = new URL(targetUrl)
  target.hash = ''
  return target.href
}

type RelayGuardDeps = { auth: Auth; database: QueryableDatabase }

/**
 * Whether `userId` may dial `targetUrl`. A URL that is no live admin agent's is allowed: the relay
 * carries any `wss` URL for personal agents, and names no agent. A match is allowed when any matching
 * agent is enabled and granted to one of the user's groups; otherwise it is `DISABLED` when every match
 * is turned off, and `NOT_GRANTED` when not. An allowed match names the oldest such agent whose stored
 * URL is exactly the dialed address, since only that agent's turns may be metered: another query, path
 * or credentials can reach a different agent on the same host. The user's groups are loaded once per call.
 */
export const createOrgAgentRelayCheck =
  ({ auth, database }: RelayGuardDeps) =>
  async (userId: string, targetUrl: string): Promise<OrgAgentRelayDecision> => {
    const target = comparableTarget(targetUrl)
    const rows = await database
      .select({ id: orgAgent.id, url: orgAgent.url, enabled: orgAgent.enabled })
      .from(orgAgent)
      .where(liveOrgAgentsWhere('admin'))
      .orderBy(asc(orgAgent.createdAt), asc(orgAgent.id))
    const matches = rows.filter((row) => row.url !== null && isSameOrgUrl(row.url, target))
    if (matches.length === 0) {
      return { allowed: true }
    }
    const enabled = matches.filter((row) => row.enabled)
    if (enabled.length === 0) {
      return { allowed: false, agentId: matches[0].id, reason: 'DISABLED' }
    }
    const { adapter } = await auth.$context
    const groups = await loadMemberGroups({ adapter, database }, userId)
    const granted = groups ? await grantedResourceIds(database, groups, 'agent') : []
    const usable = enabled.filter((row) => granted.includes(row.id))
    if (usable.length > 0) {
      const dialed = dialedEndpoint(targetUrl)
      const agentId = usable.find((row) => row.url === dialed)?.id
      return agentId ? { allowed: true, agentId } : { allowed: true }
    }
    return { allowed: false, agentId: enabled[0].id, reason: 'NOT_GRANTED' }
  }

/**
 * The relay's target guard: the org agent check, with each refusal recorded as an
 * `org_resource.access_denied` within the per-caller budget. Build it once, where the routes are
 * built, since the recorder's budget is a rate limiter.
 */
export const createOrgAgentRelayTargetGuard = (auth: Auth, database: typeof DbType): RelayTargetGuard => {
  const decide = createOrgAgentRelayCheck({ auth, database })
  const recordDenial = createOrgResourceDenialRecorder(database)
  return async (userId, targetUrl) => {
    const decision = await decide(userId, targetUrl)
    if (decision.allowed) {
      return decision
    }
    return {
      allowed: false,
      // The relay refuses anonymous users before it asks.
      onRefused: () =>
        recordDenial({
          actor: { id: userId, isAnonymous: false },
          target: { type: 'org_agent', id: decision.agentId },
          reason: decision.reason,
        }),
    }
  }
}
