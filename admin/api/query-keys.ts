/* UNLICENSED — license TBD. This file is not licensed under MPL-2.0.
 * All rights reserved. See admin/LICENSE.
 * Enterprise support and licensing: contact info@thunderbolt.io. */

import type {
  AuditEventQuery,
  ListInvitationsQuery,
  ListLinkReviewsQuery,
  ListWaitlistQuery,
  UsageQuery,
} from '@shared/admin-api'

/**
 * TanStack Query keys for every admin read. All of them start with `['admin']`, so one
 * `invalidateQueries({ queryKey: adminQueryKeys.all })` refreshes or clears the lot.
 */
export const adminQueryKeys = {
  all: ['admin'] as const,
  members: {
    all: ['admin', 'members'] as const,
    list: (q?: string) => ['admin', 'members', 'list', { q }] as const,
    detail: (userId: string) => ['admin', 'members', 'detail', userId] as const,
  },
  groups: {
    all: ['admin', 'groups'] as const,
    /** Every group list: the page's, for each search, and the picker's. */
    lists: ['admin', 'groups', 'list'] as const,
    list: (q?: string) => ['admin', 'groups', 'list', { q }] as const,
    /** Every local group in one array, for a picker; under `lists` so refreshing the lists refreshes it. */
    listAll: () => ['admin', 'groups', 'list', 'all'] as const,
    detail: (groupId: string) => ['admin', 'groups', 'detail', groupId] as const,
    members: (groupId: string) => ['admin', 'groups', 'members', groupId] as const,
  },
  invitations: {
    all: ['admin', 'invitations'] as const,
    list: (query: ListInvitationsQuery) => ['admin', 'invitations', 'list', query] as const,
  },
  waitlist: {
    all: ['admin', 'waitlist'] as const,
    list: (query: ListWaitlistQuery) => ['admin', 'waitlist', 'list', query] as const,
  },
  connections: {
    all: ['admin', 'connections'] as const,
    list: () => ['admin', 'connections', 'list'] as const,
    detail: (connectionId: string) => ['admin', 'connections', 'detail', connectionId] as const,
    scimGroups: (connectionId: string) => ['admin', 'connections', 'scim-groups', connectionId] as const,
    /** Every SCIM group of a connection in one array, for a picker; under `scimGroups` so refreshing it refreshes this. */
    scimGroupsAll: (connectionId: string) => ['admin', 'connections', 'scim-groups', connectionId, 'all'] as const,
  },
  domains: {
    all: ['admin', 'domains'] as const,
    list: () => ['admin', 'domains', 'list'] as const,
  },
  linkReviews: {
    all: ['admin', 'link-reviews'] as const,
    list: (query: ListLinkReviewsQuery) => ['admin', 'link-reviews', 'list', query] as const,
  },
  auditEvents: {
    all: ['admin', 'audit-events'] as const,
    lists: ['admin', 'audit-events', 'list'] as const,
    list: (query: AuditEventQuery) => ['admin', 'audit-events', 'list', query] as const,
    detail: (eventId: string) => ['admin', 'audit-events', 'detail', eventId] as const,
  },
  usage: {
    events: (query: UsageQuery) => ['admin', 'usage', 'events', query] as const,
    totals: (query: UsageQuery) => ['admin', 'usage', 'totals', query] as const,
  },
  breakGlass: ['admin', 'break-glass'] as const,
  orgPolicies: ['admin', 'org-policies'] as const,
  orgConnections: {
    all: ['admin', 'org-connections'] as const,
    list: () => ['admin', 'org-connections', 'list'] as const,
    removed: () => ['admin', 'org-connections', 'removed'] as const,
    detail: (providerConnectionId: string) => ['admin', 'org-connections', 'detail', providerConnectionId] as const,
  },
  orgMcpServers: {
    all: ['admin', 'org-mcp-servers'] as const,
    list: () => ['admin', 'org-mcp-servers', 'list'] as const,
    detail: (serverId: string) => ['admin', 'org-mcp-servers', 'detail', serverId] as const,
    /** A server's live test, per saved version. Outside `all`, so refreshing the list doesn't test again. */
    test: (serverId: string, updatedAt: string) => ['admin', 'org-mcp-server-tests', serverId, updatedAt] as const,
  },
  orgModels: {
    all: ['admin', 'org-models'] as const,
    list: () => ['admin', 'org-models', 'list'] as const,
    detail: (modelId: string) => ['admin', 'org-models', 'detail', modelId] as const,
    /** Every connection's catalog. Outside `all`, so a change to a model doesn't read the provider again. */
    catalogs: ['admin', 'org-model-catalogs'] as const,
    catalog: (providerConnectionId: string) => ['admin', 'org-model-catalogs', providerConnectionId] as const,
    /** A connection's price rows. Inside `all`, so a saved price refetches them. */
    prices: (providerConnectionId: string) => ['admin', 'org-models', 'prices', providerConnectionId] as const,
  },
  orgSkills: {
    all: ['admin', 'org-skills'] as const,
    list: () => ['admin', 'org-skills', 'list'] as const,
    detail: (skillId: string) => ['admin', 'org-skills', 'detail', skillId] as const,
  },
  /** The deployment's Haystack pipelines, shown on the Haystack connection's panel. */
  orgDeploymentAgents: ['admin', 'org-deployment-agents'] as const,
  orgAgents: {
    all: ['admin', 'org-agents'] as const,
    list: () => ['admin', 'org-agents', 'list'] as const,
    detail: (agentId: string) => ['admin', 'org-agents', 'detail', agentId] as const,
  },
  /** Group grants, read per group and per member. An agent's own grants come with `orgAgents.list`. */
  orgGrants: {
    all: ['admin', 'org-grants'] as const,
    forMember: (userId: string) => ['admin', 'org-grants', 'member', userId] as const,
    /** What every member reaches before any group, for the invite form. */
    openAccess: ['admin', 'org-grants', 'open-access'] as const,
    forLocalGroup: (groupId: string) => ['admin', 'org-grants', 'local-group', groupId] as const,
    /** Every SCIM group's grants on one connection, read in one request. */
    forConnection: (identityConnectionId: string) =>
      ['admin', 'org-grants', 'connection', identityConnectionId] as const,
  },
}
