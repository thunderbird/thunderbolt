/* UNLICENSED — license TBD. This file is not licensed under MPL-2.0.
 * All rights reserved. See admin/LICENSE.
 * Enterprise support and licensing: contact info@thunderbolt.io. */

import { selectBuiltInAgentEnabled } from '@/api/config-store'
import { builtInAgent } from '@/defaults/agents'
import { useConfigCapability } from '@/hooks/use-config-capability'
import { useAppName } from '@/lib/branding-selectors'
import type { AgentAccessItem } from '../../components/agent-access-summary'
import { useAdminOrgPolicies } from '../../api/use-admin-org-policies'

/**
 * `items` led by the built-in agent, open to everyone, when `isIncluded`. `undefined` stays
 * `undefined`, so the list keeps its loading state.
 */
export const withBuiltInAgent = (
  items: AgentAccessItem[] | undefined,
  { isIncluded, name }: { isIncluded: boolean; name: string },
): AgentAccessItem[] | undefined =>
  items && isIncluded
    ? [{ agent: { id: builtInAgent.id, name, origin: 'built-in' }, sources: [{ kind: 'everyone' }] }, ...items]
    : items

/**
 * The "Agents with access" of someone who can sign in (`hasAccess`), with the built-in agent while
 * the deployment ships it and the org's policy gives it to members, as the member sees it. The
 * list waits for the policies; if they fail to load it shows without the built-in agent, and the
 * `error` says so.
 */
export const useWithBuiltInAgent = (items: AgentAccessItem[] | undefined, hasAccess: boolean) => {
  const { policies } = useAdminOrgPolicies()
  const deploymentShipsIt = useConfigCapability(selectBuiltInAgentEnabled)
  const name = useAppName()
  if (policies.isPending) {
    return { items: undefined, error: null }
  }
  const isIncluded = hasAccess && deploymentShipsIt && policies.data?.builtin_agent_allowed === true
  return { items: withBuiltInAgent(items, { isIncluded, name }), error: policies.error }
}
