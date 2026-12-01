/* UNLICENSED — license TBD. This file is not licensed under MPL-2.0.
 * All rights reserved. See admin/LICENSE.
 * Enterprise support and licensing: contact info@thunderbolt.io. */

import { Plural, Trans } from '@lingui/react/macro'
import { DetailField } from '@/components/settings/detail-field'
import type { ConnectionOrgAgentGrant } from '@shared/org-agents'
import { AgentAccessSummary, grantToAccessItem, type AgentAccessItem } from '../../components/agent-access-summary'
import { ListSkeleton } from '../../components/list-skeleton'
import { LoadMoreFooter } from '../../components/load-more-footer'
import { RoleMappingControl } from '../../components/role-mapping-control'
import { useScimGroupAgents, useScimGroups } from './use-connection-queries'
import { InlineError } from '../../components/inline-error'
import { SettingsNoResults } from '@/components/settings/settings-empty-state'

/** A connection's agent grants as each SCIM group's agent list, keyed by the group's id. */
const agentsByScimGroup = (grants: ConnectionOrgAgentGrant[]) => {
  const byGroup = new Map<string, AgentAccessItem[]>()
  for (const grant of grants) {
    const items = byGroup.get(grant.scimGroupId) ?? []
    items.push(grantToAccessItem(grant))
    byGroup.set(grant.scimGroupId, items)
  }
  return byGroup
}

/**
 * The groups the identity provider pushed over SCIM. Read-only apart from their role mapping, which
 * names the group by id: renaming it in the provider changes nothing here. Each lists the agents it
 * is granted, from one read for the whole connection.
 */
export const ScimGroupsSection = ({ connectionId, canMap }: { connectionId: string; canMap: boolean }) => {
  const groups = useScimGroups(connectionId)
  const agents = useScimGroupAgents(connectionId)
  const agentsByGroup = agentsByScimGroup(agents.data ?? [])
  // Rows wait on the read while it loads, and leave the agents out once it fails with nothing to show.
  const showsAgents = agents.data !== undefined || !agents.error

  const list = () => {
    if (groups.isLoading) {
      return <ListSkeleton rows={3} variant="flat" />
    }
    if (groups.error && groups.items.length === 0) {
      return <InlineError error={groups.error} />
    }
    if (groups.isEmpty) {
      return (
        <SettingsNoResults>
          <Trans>No groups yet.</Trans>
        </SettingsNoResults>
      )
    }
    return (
      <ul className="flex flex-col divide-y">
        {groups.items.map((group) => (
          <li key={group.id} aria-label={group.displayName} className="flex flex-col gap-3 py-3">
            <div className="flex flex-col gap-0.5">
              <span className="font-medium">{group.displayName}</span>
              <span className="flex flex-wrap gap-x-3 text-[length:var(--font-size-sm)] text-muted-foreground">
                <code className="break-all">{group.id}</code>
                <span>
                  <Plural value={group.memberCount} one="# member" other="# members" />
                </span>
              </span>
            </div>
            {showsAgents && (
              <DetailField label={<Trans>Agents shared with this group</Trans>}>
                <AgentAccessSummary
                  items={agents.data && (agentsByGroup.get(group.id) ?? [])}
                  error={null}
                  empty={<Trans>No agents shared with this group.</Trans>}
                />
              </DetailField>
            )}
            <RoleMappingControl
              target={{ identityConnectionId: connectionId, scimGroupId: group.id }}
              groupName={group.displayName}
              disabled={!canMap}
            />
          </li>
        ))}
      </ul>
    )
  }

  // Grants on groups the provider has since deleted reach no row, so they don't count.
  const listsAgents = groups.items.some((group) => agentsByGroup.has(group.id))

  return (
    <div className="flex flex-col gap-4">
      {/* With no groups to list, the list's own error is the one to show. */}
      {groups.items.length > 0 && <InlineError error={agents.error} />}
      {!canMap && listsAgents && (
        <p role="status" className="text-[length:var(--font-size-sm)] text-muted-foreground">
          <Trans>SCIM provisioning is off, so no one gets the agents shared with these groups.</Trans>
        </p>
      )}
      {list()}
      <LoadMoreFooter hasMore={groups.hasMore} isLoading={groups.isLoadingMore} onLoadMore={groups.loadMore} />
    </div>
  )
}
