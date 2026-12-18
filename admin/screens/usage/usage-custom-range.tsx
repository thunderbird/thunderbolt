/* UNLICENSED — license TBD. This file is not licensed under MPL-2.0.
 * All rights reserved. See admin/LICENSE.
 * Enterprise support and licensing: contact info@thunderbolt.io. */

import { Trans, useLingui } from '@lingui/react/macro'
import type { UsageQuery } from '@shared/admin-api'
import { DateField } from '../../components/date-field'
import { toDayInput, toRangeStart } from '../audit-log/audit-date-range'
import { Field } from '../audit-log/audit-log-filters'
import { toUsageRangeEnd } from './usage-date-range'

type Bounds = Pick<UsageQuery, 'from' | 'to'>

type UsageCustomRangeProps = { filters: UsageQuery; onChange: (bounds: Bounds) => void }

/** The From and To days of a custom period. An empty To reads up to now. */
export const UsageCustomRange = ({ filters, onChange }: UsageCustomRangeProps) => {
  const { t } = useLingui()
  const set = (update: Bounds) => onChange({ from: filters.from, to: filters.to, ...update })

  return (
    <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
      <Field id="usage-period-from" label={t`From`}>
        <DateField
          id="usage-period-from"
          value={toDayInput(filters.from)}
          placeholder={<Trans>30 days ago</Trans>}
          onChange={(day) => set({ from: day ? toRangeStart(day) : undefined })}
        />
      </Field>
      <Field id="usage-period-to" label={t`To`}>
        <DateField
          id="usage-period-to"
          value={toDayInput(filters.to)}
          min={toDayInput(filters.from) || undefined}
          placeholder={<Trans>Now</Trans>}
          onChange={(day) => set({ to: day ? toUsageRangeEnd(day) : undefined })}
        />
      </Field>
    </div>
  )
}
