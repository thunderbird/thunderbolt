/* UNLICENSED — license TBD. This file is not licensed under MPL-2.0.
 * All rights reserved. See admin/LICENSE.
 * Enterprise support and licensing: contact info@thunderbolt.io. */

import { Trans, useLingui } from '@lingui/react/macro'
import { Button } from '@/components/ui/button'
import type { UsageQuery } from '@shared/admin-api'
import { DateField } from '../../components/date-field'
import { AuditActorPicker } from '../audit-log/audit-actor-picker'
import { toDayInput, toRangeStart } from '../audit-log/audit-date-range'
import { Field } from '../audit-log/audit-log-filters'
import { toUsageRangeEnd } from './usage-date-range'

type UsageFiltersProps = { filters: UsageQuery; onChange: (filters: UsageQuery) => void }

/** The member and the period the usage below is for. Without a period the server shows the last 30 days. */
export const UsageFilters = ({ filters, onChange }: UsageFiltersProps) => {
  const { t } = useLingui()
  const set = (update: Partial<UsageQuery>) => onChange({ ...filters, ...update })

  return (
    <div className="flex flex-col gap-2">
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
        <Field id="usage-filter-member" label={t`Member`}>
          <AuditActorPicker id="usage-filter-member" actorId={filters.userId} onChange={(userId) => set({ userId })} />
        </Field>
        <Field id="usage-filter-from" label={t`From`}>
          <DateField
            id="usage-filter-from"
            value={toDayInput(filters.from)}
            placeholder={<Trans>Last 30 days</Trans>}
            onChange={(day) => set({ from: day ? toRangeStart(day) : undefined })}
          />
        </Field>
        <Field id="usage-filter-to" label={t`To`}>
          <DateField
            id="usage-filter-to"
            value={toDayInput(filters.to)}
            min={toDayInput(filters.from) || undefined}
            placeholder={<Trans>Now</Trans>}
            onChange={(day) => set({ to: day ? toUsageRangeEnd(day) : undefined })}
          />
        </Field>
      </div>
      {Object.values(filters).some(Boolean) && (
        <Button type="button" variant="ghost" size="sm" className="self-start" onClick={() => onChange({})}>
          <Trans>Clear filters</Trans>
        </Button>
      )}
    </div>
  )
}
