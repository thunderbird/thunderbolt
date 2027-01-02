/* UNLICENSED — license TBD. This file is not licensed under MPL-2.0.
 * All rights reserved. See admin/LICENSE.
 * Enterprise support and licensing: contact info@thunderbolt.io. */

import type { MessageDescriptor } from '@lingui/core'
import { msg } from '@lingui/core/macro'
import { useLingui } from '@lingui/react/macro'
import { CalendarDays, ChevronDown } from 'lucide-react'
import { Button } from '@/components/ui/button'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import { useFormatters } from '@/i18n/use-formatters'
import type { UsageQuery } from '@shared/admin-api'
import { type UsagePeriod, usagePeriods } from '../../api/usage-url'
import { usagePeriodBounds, usagePeriodRange } from './usage-periods'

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
  return <>{formatters.dateRange(range.start, range.end)}</>
}

type UsagePeriodMenuProps = {
  filters: UsageQuery
  /** The preset the filters are, as the page resolved it, or `'custom'`. */
  period: UsagePeriod | 'custom'
  onChange: (period: UsagePeriod) => void
  /** "Custom range…" was picked: the page shows its From and To fields. */
  onCustom: () => void
}

/** The period button: its range, and a menu of preset periods and a custom range. */
export const UsagePeriodMenu = ({ filters, period: current, onChange, onCustom }: UsagePeriodMenuProps) => {
  const { i18n } = useLingui()
  const now = new Date()
  const bounds = usagePeriodBounds(now)

  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button variant="outline" className="max-w-full">
          <CalendarDays aria-hidden />
          {current === 'custom' ? (
            <span className="truncate">
              <PeriodRange bounds={filters} now={now} />
            </span>
          ) : (
            <>
              <span className="truncate">{i18n._(periodLabels[current])}</span>
              <span className="truncate text-[length:var(--font-size-sm)] text-muted-foreground">
                <PeriodRange bounds={filters} now={now} />
              </span>
            </>
          )}
          <ChevronDown aria-hidden className="transition-transform [[data-state=open]_&]:rotate-180" />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="w-84">
        <DropdownMenuRadioGroup
          value={current}
          onValueChange={(value) => {
            const period = usagePeriods.find((item) => item === value)
            if (period) {
              onChange(period)
            } else {
              onCustom()
            }
          }}
        >
          {usagePeriods.map((period) => (
            <DropdownMenuRadioItem
              key={period}
              value={period}
              className="min-h-[var(--min-touch-height)] justify-between gap-2"
            >
              <span>{i18n._(periodLabels[period])}</span>
              <span className="text-[length:var(--font-size-sm)] text-muted-foreground">
                <PeriodRange bounds={bounds[period]} now={now} />
              </span>
            </DropdownMenuRadioItem>
          ))}
          <DropdownMenuSeparator />
          <DropdownMenuRadioItem value="custom" className="group min-h-[var(--min-touch-height)]">
            {/* Sits in the indicator gutter so the label lines up with the presets; the dot replaces it once picked. */}
            <CalendarDays
              aria-hidden
              className="absolute left-2 size-[var(--icon-size-sm)] group-data-[state=checked]:hidden"
            />
            {i18n._(periodLabels.custom)}
          </DropdownMenuRadioItem>
        </DropdownMenuRadioGroup>
      </DropdownMenuContent>
    </DropdownMenu>
  )
}
