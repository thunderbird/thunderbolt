/* UNLICENSED — license TBD. This file is not licensed under MPL-2.0.
 * All rights reserved. See admin/LICENSE.
 * Enterprise support and licensing: contact info@thunderbolt.io. */

import { useQuery } from '@tanstack/react-query'
import { useAdminApi } from '../../api/use-admin-api'
import { orgSkillsListQuery } from '../org-skills/use-org-skills-page-state'

/**
 * What the built-in agent gets from the org: the enabled skills members receive. The count is
 * `undefined` until the list has loaded, so the panel falls back to its link text.
 */
export const useThunderboltAgentPanelState = () => {
  const api = useAdminApi()
  const skills = useQuery(orgSkillsListQuery(api))

  const skillCount = skills.data?.filter((skill) => skill.enabled).length

  return { skillCount }
}
