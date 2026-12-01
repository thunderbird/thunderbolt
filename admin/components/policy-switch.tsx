/* UNLICENSED — license TBD. This file is not licensed under MPL-2.0.
 * All rights reserved. See admin/LICENSE.
 * Enterprise support and licensing: contact info@thunderbolt.io. */

import type { ReactNode } from 'react'
import { Label } from '@/components/ui/label'
import { Switch } from '@/components/ui/switch'

type PolicySwitchProps = {
  id: string
  label: ReactNode
  description: ReactNode
  checked: boolean
  disabled: boolean
  onCheckedChange: (checked: boolean) => void
}

/** One org policy in a `PolicyPopover`: its name and what it does, beside its switch. */
export const PolicySwitch = ({ id, label, description, checked, disabled, onCheckedChange }: PolicySwitchProps) => (
  <div className="flex items-start justify-between gap-4">
    <div className="flex flex-col gap-1">
      <Label htmlFor={id}>{label}</Label>
      <p className="text-[length:var(--font-size-sm)] text-muted-foreground">{description}</p>
    </div>
    <Switch id={id} checked={checked} disabled={disabled} onCheckedChange={onCheckedChange} />
  </div>
)
