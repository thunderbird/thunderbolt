/* UNLICENSED — license TBD. This file is not licensed under MPL-2.0.
 * All rights reserved. See admin/LICENSE.
 * Enterprise support and licensing: contact info@thunderbolt.io. */

import { msg } from '@lingui/core/macro'
import type { MessageDescriptor } from '@lingui/core'
import { useLingui } from '@lingui/react/macro'
import { SlidersHorizontal } from 'lucide-react'
import { createPortal } from 'react-dom'
import { selectWaitlistEnabled, useConfigStore } from '@/api/config-store'
import { Button, mutedIconButtonClass } from '@/components/ui/button'
import { Label } from '@/components/ui/label'
import { useMobileForegroundPortalTarget } from '@/components/ui/mobile-foreground-portal'
import { mobileHeaderControlFillClass } from '@/components/ui/modal-styles'
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover'
import { Switch } from '@/components/ui/switch'
import { useIsMobile } from '@/hooks/use-mobile'
import { cn } from '@/lib/utils'
import type { MemberRowKind } from './member-list-rows'

type MembersFiltersButtonProps = {
  kinds: Record<MemberRowKind, boolean>
  adminsOnly: boolean
  onAdminsOnlyChange: (on: boolean) => void
  /** How many switches differ from their default. */
  activeCount: number
  onToggle: (kind: MemberRowKind, on: boolean) => void
}

/** The switches, in the order they appear. */
const kindSwitches: { kind: MemberRowKind; label: MessageDescriptor }[] = [
  { kind: 'review', label: msg`Link reviews` },
  { kind: 'invitation', label: msg`Invitations` },
  { kind: 'member', label: msg`Members` },
  { kind: 'waitlist', label: msg`Waitlist` },
]

const FilterSwitch = ({
  id,
  label,
  checked,
  disabled,
  onChange,
}: {
  id: string
  label: string
  checked: boolean
  disabled?: boolean
  onChange: (on: boolean) => void
}) => (
  <div className="flex items-center justify-between gap-4">
    <Label htmlFor={id}>{label}</Label>
    <Switch id={id} checked={checked} disabled={disabled} onCheckedChange={onChange} />
  </div>
)

/**
 * The Members page's filter: one switch per kind of row and an Admins only switch, in a popover behind an icon button in the
 * page header. It resets when the page is reopened. The Waitlist switch shows only when the
 * deployment's `/config` sets `waitlistEnabled`.
 */
export const MembersFiltersButton = ({
  kinds,
  adminsOnly,
  onAdminsOnlyChange,
  activeCount,
  onToggle,
}: MembersFiltersButtonProps) => {
  const { t, i18n } = useLingui()
  const { isMobile } = useIsMobile()
  const portalTarget = useMobileForegroundPortalTarget()
  const waitlistEnabled = useConfigStore((state) => selectWaitlistEnabled(state.config))
  const switches = waitlistEnabled ? kindSwitches : kindSwitches.filter(({ kind }) => kind !== 'waitlist')

  const popover = (
    <Popover>
      <PopoverTrigger asChild>
        {/* Placed like the audit log's filter button, one control left of search on phones. */}
        <Button
          type="button"
          variant="ghost"
          size="icon"
          className={cn(
            'relative',
            isMobile
              ? [
                  mutedIconButtonClass,
                  mobileHeaderControlFillClass,
                  'fixed right-[calc(1rem+var(--touch-height-lg))] z-30',
                ]
              : 'border bg-card hover:bg-accent',
          )}
          style={isMobile ? { top: 'var(--header-control-top)' } : undefined}
          aria-label={activeCount > 0 ? t`Filters (${activeCount})` : t`Filters`}
        >
          <SlidersHorizontal />
          {activeCount > 0 && (
            <span aria-hidden="true" className="absolute right-1.5 top-1.5 size-1.5 rounded-full bg-primary" />
          )}
        </Button>
      </PopoverTrigger>
      <PopoverContent align="end" className="flex w-80 max-w-[calc(100vw-2rem)] flex-col gap-3">
        {switches.map(({ kind, label }) => (
          <FilterSwitch
            key={kind}
            id={`members-filter-${kind}`}
            label={i18n._(label)}
            checked={kinds[kind]}
            disabled={adminsOnly}
            onChange={(on) => onToggle(kind, on)}
          />
        ))}
        <FilterSwitch
          id="members-filter-admins-only"
          label={t`Admins only`}
          checked={adminsOnly}
          onChange={onAdminsOnlyChange}
        />
      </PopoverContent>
    </Popover>
  )
  if (isMobile) {
    return portalTarget ? createPortal(popover, portalTarget) : null
  }
  return popover
}
