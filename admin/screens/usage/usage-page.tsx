/* UNLICENSED — license TBD. This file is not licensed under MPL-2.0.
 * All rights reserved. See admin/LICENSE.
 * Enterprise support and licensing: contact info@thunderbolt.io. */

import { useLingui } from '@lingui/react/macro'
import { useNavigate, useSearchParams } from 'react-router'
import { parseUsageSearch, usagePath } from '../../api/usage-url'
import { AdminPage } from '../../components/admin-page'
import { UsageEventList } from './usage-event-list'
import { UsageFilters } from './usage-filters'
import { UsageTotalsSummary } from './usage-totals'

/**
 * What the org's agents and managed models cost: the totals and the turns behind them, for a member and a
 * period. The filters live in the URL, so the member panel can link to a member's view.
 */
export const UsagePage = () => {
  const { t } = useLingui()
  const [params] = useSearchParams()
  const navigate = useNavigate()
  const filters = parseUsageSearch(params)

  return (
    <AdminPage title={t`Usage`}>
      <div className="flex flex-col gap-4">
        <UsageFilters filters={filters} onChange={(next) => navigate(usagePath(next), { replace: true })} />
        <UsageTotalsSummary filters={filters} />
        {/* Keyed by the view, so a new filter starts a list of its own: the shared hook would keep the old rows under it. */}
        <UsageEventList key={usagePath(filters)} filters={filters} isFiltered={Object.values(filters).some(Boolean)} />
      </div>
    </AdminPage>
  )
}
