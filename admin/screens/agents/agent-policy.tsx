/* UNLICENSED — license TBD. This file is not licensed under MPL-2.0.
 * All rights reserved. See admin/LICENSE.
 * Enterprise support and licensing: contact info@thunderbolt.io. */

import { Trans, useLingui } from '@lingui/react/macro'
import { useAppName } from '@/lib/branding-selectors'
import type { BooleanOrgPolicyKey } from '@shared/org-policies'
import { useAdminOrgPolicies } from '../../api/use-admin-org-policies'
import { InlineError } from '../../components/inline-error'
import { PolicyPopover } from '../../components/policy-popover'
import { PolicySwitch } from '../../components/policy-switch'

/** The org's two agent policies, each switch changing its one key. They hide member UI only. */
export const AgentPolicy = () => {
  const { t } = useLingui()
  const builtInAgentName = useAppName()
  const { policies, update } = useAdminOrgPolicies()
  const switchProps = (policy: BooleanOrgPolicyKey) => ({
    checked: policies.data?.[policy] ?? false,
    disabled: !policies.data || update.isPending,
    onCheckedChange: (checked: boolean) => update.mutate({ [policy]: checked }),
  })

  return (
    <PolicyPopover label={t`Agent settings`}>
      <PolicySwitch
        id="allow-personal-agents"
        label={<Trans>Allow personal agents</Trans>}
        description={<Trans>Let members connect their own ACP agents.</Trans>}
        {...switchProps('personal_agents_allowed')}
      />
      <PolicySwitch
        id="allow-thunderbolt"
        label={<Trans>Built-in {builtInAgentName} agent</Trans>}
        description={<Trans>Give members the built-in assistant.</Trans>}
        {...switchProps('builtin_agent_allowed')}
      />
      <InlineError error={policies.error ?? update.error} />
    </PolicyPopover>
  )
}
