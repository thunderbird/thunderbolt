/* UNLICENSED — license TBD. This file is not licensed under MPL-2.0.
 * All rights reserved. See admin/LICENSE.
 * Enterprise support and licensing: contact info@thunderbolt.io. */

import { useQuery } from '@tanstack/react-query'
import { useAdminApi } from '../../api/use-admin-api'
import { useAdminOrgModels } from '../org-models/use-admin-org-models'
import { useCatalogModels } from '../org-models/use-catalog-models'
import { useAdminOrgMcpServers } from '../org-connections/use-admin-org-mcp-servers'
import { orgSkillsListQuery } from '../org-skills/use-org-skills-page-state'

/**
 * What the built-in agent gets from the org: the enabled skills, MCP servers and models members
 * receive. Each count is `undefined` until its list has loaded, so the panel falls back to its link text.
 */
export const useThunderboltAgentPanelState = () => {
  const api = useAdminApi()
  const skills = useQuery(orgSkillsListQuery(api))
  const mcpServers = useAdminOrgMcpServers().list
  const orgModels = useAdminOrgModels().list
  const catalogModels = useCatalogModels().list

  const skillCount = skills.data?.filter((skill) => skill.enabled).length
  const mcpServerCount = mcpServers.data?.filter((server) => server.enabled).length
  const modelCount =
    orgModels.data && catalogModels.data
      ? orgModels.data.filter((model) => model.enabled && model.connectionEnabled).length +
        catalogModels.data.filter((model) => model.enabled && model.connection?.enabled).length
      : undefined

  return { skillCount, mcpServerCount, modelCount }
}
