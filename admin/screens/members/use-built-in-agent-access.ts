/* UNLICENSED — license TBD. This file is not licensed under MPL-2.0.
 * All rights reserved. See admin/LICENSE.
 * Enterprise support and licensing: contact info@thunderbolt.io. */

import { builtInAgent } from '@/defaults/agents'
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
 * the org's policy gives it to members. The list waits for the policies; if they fail to load it
 * shows without the built-in agent rather than not at all.
 */
export const useWithBuiltInAgent = (items: AgentAccessItem[] | undefined, hasAccess: boolean) => {
  const { policies } = useAdminOrgPolicies()
  const name = useAppName()
  if (policies.isPending) {
    return undefined
  }
  return withBuiltInAgent(items, { isIncluded: hasAccess && policies.data?.builtin_agent_allowed === true, name })
}
