/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { type AppConfig, selectAllowCustomAgents, selectBuiltInAgentEnabled, useConfigStore } from '@/api/config-store'
import { getOrgPolicies, useOrgPolicies } from '@/dal/org-policies'
import type { AnyDrizzleDatabase } from '@/db/database-interface'
import { useConfigCapability } from '@/hooks/use-config-capability'
import type { OrgPolicyValues } from '@shared/org-policies'

/*
 * The member-side agent policies: each is the deployment's flag and the org's policy together. The
 * org's policies hide UI only; the server refuses nothing by them.
 */

/** Whether the built-in agent is in the member's agent list: the deployment ships it and the org allows it. */
export const isBuiltInAgentIncluded = (config: AppConfig, policies: OrgPolicyValues) =>
  selectBuiltInAgentEnabled(config) && policies.builtin_agent_allowed

/** {@link isBuiltInAgentIncluded}, live. */
export const useBuiltInAgentIncluded = (): boolean => {
  const deploymentShipsIt = useConfigCapability(selectBuiltInAgentEnabled)
  const policies = useOrgPolicies()
  return deploymentShipsIt && policies.builtin_agent_allowed
}

/** {@link isBuiltInAgentIncluded}, read once, for code outside React. */
export const loadBuiltInAgentIncluded = async (db: AnyDrizzleDatabase) =>
  isBuiltInAgentIncluded(useConfigStore.getState().config, await getOrgPolicies(db))

/** Whether the member may add their own agents: the deployment allows custom agents and the org personal ones. */
export const usePersonalAgentsAllowed = (): boolean => {
  const deploymentAllowsThem = useConfigCapability(selectAllowCustomAgents)
  const policies = useOrgPolicies()
  return deploymentAllowsThem && policies.personal_agents_allowed
}
