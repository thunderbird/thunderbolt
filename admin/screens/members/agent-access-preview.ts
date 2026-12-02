/* UNLICENSED — license TBD. This file is not licensed under MPL-2.0.
 * All rights reserved. See admin/LICENSE.
 * Enterprise support and licensing: contact info@thunderbolt.io. */

import type { GroupOrgAgentGrant, MemberOrgAgentAccess, OrgDeploymentAgent } from '@shared/org-agents'

type Group = { id: string; name: string }

/**
 * The deployment agents someone new may use: every one that is on and that `ENABLED_AGENTS` lets
 * through, open to everyone.
 */
export const deploymentAgentAccess = (agents: OrgDeploymentAgent[]): MemberOrgAgentAccess[] =>
  agents
    .filter((agent) => agent.enabled && agent.allowedByEnv)
    .map(({ id, name }) => ({ agent: { id, name, origin: 'deployment' }, sources: [{ kind: 'everyone' }] }))

/**
 * The agents someone would reach in `groups`: what they reach now (`base`), less what came from a
 * local group they'd leave, plus the agents granted to the groups they'd join (`grantsByGroup`, by
 * group id; a group not loaded yet adds nothing). An agent with no source left drops out. With the
 * groups they're in now, the result is `base`.
 */
export const previewAgentAccess = (
  base: MemberOrgAgentAccess[],
  groups: Group[],
  grantsByGroup: ReadonlyMap<string, GroupOrgAgentGrant[]>,
): MemberOrgAgentAccess[] => {
  const groupIds = new Set(groups.map((group) => group.id))
  const preview = new Map(
    base.map((item) => [
      item.agent.id,
      {
        agent: item.agent,
        sources: item.sources.filter((source) => source.kind !== 'local_group' || groupIds.has(source.groupId)),
      },
    ]),
  )
  for (const group of groups) {
    for (const { agent } of grantsByGroup.get(group.id) ?? []) {
      const item = preview.get(agent.id) ?? { agent: { ...agent, origin: 'admin' as const }, sources: [] }
      if (!item.sources.some((source) => source.kind === 'local_group' && source.groupId === group.id)) {
        item.sources = [...item.sources, { kind: 'local_group', groupId: group.id, name: group.name }]
      }
      preview.set(agent.id, item)
    }
  }
  return [...preview.values()].filter((item) => item.sources.length > 0)
}
