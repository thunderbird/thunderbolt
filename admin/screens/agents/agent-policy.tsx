/* UNLICENSED — license TBD. This file is not licensed under MPL-2.0.
 * All rights reserved. See admin/LICENSE.
 * Enterprise support and licensing: contact info@thunderbolt.io. */

import { Trans, useLingui } from '@lingui/react/macro'
import { Settings2 } from 'lucide-react'
import type { ReactNode } from 'react'
import { Button } from '@/components/ui/button'
import { Label } from '@/components/ui/label'
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover'
import { Switch } from '@/components/ui/switch'
import { useAppName } from '@/lib/branding-selectors'
import type { OrgPolicyKey } from '@shared/org-policies'
import { useAdminOrgPolicies } from '../../api/use-admin-org-policies'
import { InlineError } from '../../components/inline-error'

type PolicySwitchProps = {
  id: string
  label: ReactNode
  description: ReactNode
  checked: boolean
  disabled: boolean
  onCheckedChange: (checked: boolean) => void
}

const PolicySwitch = ({ id, label, description, checked, disabled, onCheckedChange }: PolicySwitchProps) => (
  <div className="flex items-start justify-between gap-4">
    <div className="flex flex-col gap-1">
      <Label htmlFor={id}>{label}</Label>
      <p className="text-[length:var(--font-size-sm)] text-muted-foreground">{description}</p>
    </div>
    <Switch id={id} checked={checked} disabled={disabled} onCheckedChange={onCheckedChange} />
  </div>
)

/** The org's two agent policies, each switch changing its one key. They hide member UI only. */
export const AgentPolicy = () => {
  const { t } = useLingui()
  const builtInAgentName = useAppName()
  const { policies, update } = useAdminOrgPolicies()
  const switchProps = (policy: OrgPolicyKey) => ({
    checked: policies.data?.[policy] ?? false,
    disabled: !policies.data || update.isPending,
    onCheckedChange: (checked: boolean) => update.mutate({ [policy]: checked }),
  })

  return (
    <Popover>
      <PopoverTrigger asChild>
        {/* On phones the list body reaches up under the header, over this in-flow button. */}
        <Button variant="ghost" size="icon" className="relative z-10" aria-label={t`Agent settings`}>
          <Settings2 />
        </Button>
      </PopoverTrigger>
      <PopoverContent align="end" className="flex w-80 flex-col gap-5">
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
      </PopoverContent>
    </Popover>
  )
}
