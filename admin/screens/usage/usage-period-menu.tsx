/* UNLICENSED — license TBD. This file is not licensed under MPL-2.0.
 * All rights reserved. See admin/LICENSE.
 * Enterprise support and licensing: contact info@thunderbolt.io. */

import type { MessageDescriptor } from '@lingui/core'
import { msg } from '@lingui/core/macro'
import { Trans, useLingui } from '@lingui/react/macro'
import { CalendarDays, ChevronDown } from 'lucide-react'
import { Button } from '@/components/ui/button'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import { useFormatters } from '@/i18n/use-formatters'
import type { UsageQuery } from '@shared/admin-api'
import { type UsagePeriod, usagePeriodBounds, usagePeriodOf, usagePeriodRange, usagePeriods } from './usage-periods'

const periodLabels = {
  monthToDate: msg`Month to date`,
  last30Days: msg`Last 30 days`,
  pastMonth: msg`Past month`,
  quarterToDate: msg`Quarter to date`,
  yearToDate: msg`Year to date`,
  pastYear: msg`Past year`,
  custom: msg`Custom range…`,
} satisfies Record<UsagePeriod | 'custom', MessageDescriptor>

type Bounds = Pick<UsageQuery, 'from' | 'to'>

/** A period's first and last day, as the menu and its button show them. */
const PeriodRange = ({ bounds, now }: { bounds: Bounds; now: Date }) => {
  const formatters = useFormatters()
  const range = usagePeriodRange(bounds, now)
  const start = formatters.date(range.start)
  const end = formatters.date(range.end)
  return (
    <Trans>
      {start} – {end}
    </Trans>
  )
}

type UsagePeriodMenuProps = {
  filters: UsageQuery
  onChange: (bounds: Bounds) => void
  /** "Custom range…" was picked: the page shows its From and To fields. */
  onCustom: () => void
}

/** The period button: its range, and a menu of preset periods and a custom range. */
export const UsagePeriodMenu = ({ filters, onChange, onCustom }: UsagePeriodMenuProps) => {
  const { i18n } = useLingui()
  const now = new Date()
  const bounds = usagePeriodBounds(now)
  const current = usagePeriodOf(filters, now)

  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button variant="outline" size="sm" className="max-w-full">
          <CalendarDays aria-hidden />
          <span className="truncate">
            <PeriodRange bounds={filters} now={now} />
          </span>
          <ChevronDown aria-hidden />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="w-64">
        <DropdownMenuRadioGroup
          value={current}
          onValueChange={(value) => {
            const period = usagePeriods.find((item) => item === value)
            if (period) {
              onChange(bounds[period])
            } else {
              onCustom()
            }
          }}
        >
          {usagePeriods.map((period) => (
            <DropdownMenuRadioItem key={period} value={period} className="flex-col items-start gap-0">
              <span>{i18n._(periodLabels[period])}</span>
              <span className="text-[length:var(--font-size-xs)] text-muted-foreground">
                <PeriodRange bounds={bounds[period]} now={now} />
              </span>
            </DropdownMenuRadioItem>
          ))}
          <DropdownMenuRadioItem value="custom">{i18n._(periodLabels.custom)}</DropdownMenuRadioItem>
        </DropdownMenuRadioGroup>
      </DropdownMenuContent>
    </DropdownMenu>
  )
}
