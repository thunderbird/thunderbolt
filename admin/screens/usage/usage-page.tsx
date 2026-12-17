/* UNLICENSED — license TBD. This file is not licensed under MPL-2.0.
 * All rights reserved. See admin/LICENSE.
 * Enterprise support and licensing: contact info@thunderbolt.io. */

import { useLingui } from '@lingui/react/macro'
import { useState } from 'react'
import { useNavigate, useSearchParams } from 'react-router'
import { useIsMobile } from '@/hooks/use-mobile'
import type { UsageQuery } from '@shared/admin-api'
import { parseUsageSearch, parseUsageTab, type UsageSearch, type UsageTab, usagePath } from '../../api/usage-url'
import { AdminPage } from '../../components/admin-page'
import { PanelSections } from '../../components/panel-sections'
import { MemberUsageDetail } from './member-usage-detail'
import { UsageCustomRange } from './usage-custom-range'
import { UsageLimitsTab } from './usage-limits-tab'
import { UsageMembersTab } from './usage-members-tab'
import { UsageOverview } from './usage-overview'
import { UsagePeriodMenu } from './usage-period-menu'
import { usagePeriodOf } from './usage-periods'
import { UsageSettingsTab } from './usage-settings-tab'

/**
 * What the org's agents and managed models cost, over a period: an overview, the members, the limits and whether
 * members see their own usage. The period, the tab and the member open live in the URL, so a link can open any view.
 */
export const UsagePage = () => {
  const { t } = useLingui()
  const [params] = useSearchParams()
  const navigate = useNavigate()
  const [customPicked, setCustomPicked] = useState(false)
  const filters = parseUsageSearch(params)
  const tab = parseUsageTab(params)
  const go = (next: UsageSearch) => navigate(usagePath(next), { replace: true })
  const setPeriod = (bounds: Pick<UsageQuery, 'from' | 'to'>) =>
    go({ ...filters, from: bounds.from, to: bounds.to, tab })
  const { isMobile } = useIsMobile()
  const showCustom = customPicked || usagePeriodOf(filters, new Date()) === 'custom'
  const sections: { id: UsageTab; label: string }[] = [
    { id: 'overview', label: t`Overview` },
    { id: 'members', label: t`Members` },
    { id: 'limits', label: t`Limits` },
    { id: 'settings', label: t`Settings` },
  ]

  const periodMenu = (
    <UsagePeriodMenu
      filters={filters}
      onChange={(bounds) => {
        setCustomPicked(false)
        setPeriod(bounds)
      }}
      onCustom={() => setCustomPicked(true)}
    />
  )

  return (
    // On phones a header action stays in flow under the page body, which slides up beneath the floating header and
    // would cover it, so the period menu opens the body there.
    <AdminPage title={t`Usage`} action={isMobile ? undefined : periodMenu}>
      <div className="flex flex-col gap-4">
        {isMobile && periodMenu}
        {showCustom && <UsageCustomRange filters={filters} onChange={setPeriod} />}
        {filters.userId ? (
          <MemberUsageDetail filters={filters} userId={filters.userId} />
        ) : (
          <>
            <PanelSections
              label={t`Usage sections`}
              sections={sections}
              value={tab}
              onChange={(next) => go({ ...filters, tab: next })}
            />
            {tab === 'overview' && (
              <UsageOverview filters={filters} onViewAllMembers={() => go({ ...filters, tab: 'members' })} />
            )}
            {tab === 'members' && <UsageMembersTab filters={filters} />}
            {tab === 'limits' && <UsageLimitsTab />}
            {tab === 'settings' && <UsageSettingsTab />}
          </>
        )}
      </div>
    </AdminPage>
  )
}
