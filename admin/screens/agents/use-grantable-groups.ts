/* UNLICENSED — license TBD. This file is not licensed under MPL-2.0.
 * All rights reserved. See admin/LICENSE.
 * Enterprise support and licensing: contact info@thunderbolt.io. */

import { useQueries, useQuery } from '@tanstack/react-query'
import type { OrgAgentGrant, OrgAgentGrantTarget } from '@shared/org-agents'
import { listAllGroups, listAllScimGroups } from '../../api/fetch-all-pages'
import { adminQueryKeys } from '../../api/query-keys'
import { useAdminApi } from '../../api/use-admin-api'
import { useConnections } from '../../api/use-connections'

/** A group an agent can be granted to, keyed `local:<id>` or `scim:<connectionId>:<scimGroupId>`. */
export type GrantableGroup = { id: string; label: string; description?: string; target: OrgAgentGrantTarget }

/** A grant target's key, as the picker and the draft hold it. */
export const grantTargetKey = (target: OrgAgentGrantTarget) =>
  'localGroupId' in target
    ? `local:${target.localGroupId}`
    : `scim:${target.identityConnectionId}:${target.scimGroupId}`

/** The target of a saved grant, as a save's body sends it back. */
export const grantBodyTarget = ({ target }: OrgAgentGrant): OrgAgentGrantTarget =>
  target.kind === 'local_group'
    ? { localGroupId: target.groupId }
    : { identityConnectionId: target.connectionId, scimGroupId: target.scimGroupId }

/** A saved grant's group name, or `unknownGroup` when the group's name is gone (a retired SCIM group). */
export const grantTargetLabel = ({ target }: OrgAgentGrant, unknownGroup: string) =>
  (target.kind === 'local_group' ? target.name : target.displayName) || unknownGroup

/**
 * The group picker's items: every grantable group, plus each of `grants` whose group can no longer
 * be picked (a retired SCIM connection, a nameless group), labelled from the grant so it can still
 * be removed. `targets` maps every item's key to what a save sends for it.
 */
export const accessItems = (grantable: GrantableGroup[], grants: OrgAgentGrant[], unknownGroup: string) => {
  const known = new Set(grantable.map((item) => item.id))
  const orphans = grants.flatMap((grant): GrantableGroup[] => {
    const target = grantBodyTarget(grant)
    const id = grantTargetKey(target)
    return known.has(id) ? [] : [{ id, label: grantTargetLabel(grant, unknownGroup), target }]
  })
  const items = [...grantable, ...orphans]
  return { items, targets: new Map(items.map((item) => [item.id, item.target])) }
}

/**
 * The groups an admin can grant an agent to, in one list: every local group, then the SCIM groups
 * of each connection whose SCIM side is active, described by the connection's name. Neither API
 * searches, so every page is loaded and the picker filters locally.
 */
export const useGrantableGroups = () => {
  const api = useAdminApi()
  const localGroups = useQuery({ queryKey: adminQueryKeys.groups.listAll(), queryFn: () => listAllGroups(api) })
  const connections = useConnections((all) =>
    all.filter((connection) => connection.status === 'active' && connection.scim !== null),
  )
  const scimGroups = useQueries({
    queries: (connections.data ?? []).map((connection) => ({
      queryKey: adminQueryKeys.connections.scimGroupsAll(connection.id),
      queryFn: () => listAllScimGroups(api, connection.id),
    })),
  })

  const items: GrantableGroup[] = [
    ...(localGroups.data ?? []).map((group) => ({
      id: grantTargetKey({ localGroupId: group.id }),
      label: group.name,
      target: { localGroupId: group.id },
    })),
    ...(connections.data ?? []).flatMap((connection, index) =>
      (scimGroups[index]?.data ?? []).map((group) => {
        const target = { identityConnectionId: connection.id, scimGroupId: group.id }
        return { id: grantTargetKey(target), label: group.displayName, description: connection.name, target }
      }),
    ),
  ]
  return {
    items,
    error: localGroups.error ?? connections.error ?? scimGroups.find((query) => query.error)?.error ?? null,
  }
}
