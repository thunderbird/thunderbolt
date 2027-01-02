/* UNLICENSED — license TBD. This file is not licensed under MPL-2.0.
 * All rights reserved. See admin/LICENSE.
 * Enterprise support and licensing: contact info@thunderbolt.io. */

import { useLingui } from '@lingui/react/macro'
import { useState } from 'react'
import { useNavigate, useSearchParams } from 'react-router'
import { useIsMobile } from '@/hooks/use-mobile'
import type { UsageQuery } from '@shared/admin-api'
import {
  parseUsagePeriod,
  parseUsageSearch,
  parseUsageTab,
  type UsagePeriod,
  type UsageSearch,
  type UsageTab,
  usagePath,
} from '../../api/usage-url'
import { AdminPage } from '../../components/admin-page'
import { PanelSections } from '../../components/panel-sections'
import { MemberUsageDetail } from './member-usage-detail'
import { UsageCustomRange } from './usage-custom-range'
import { UsageLimitsTab } from './usage-limits-tab'
import { UsageMembersTab } from './usage-members-tab'
import { UsageOverview } from './usage-overview'
import { UsagePeriodMenu } from './usage-period-menu'
import { usagePeriodBounds, usagePeriodOf } from './usage-periods'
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
  const namedPeriod = parseUsagePeriod(params)
  const period = usagePeriodOf(filters, new Date(), namedPeriod)
  const show = (next: UsageSearch) => navigate(usagePath(next), { replace: true })
  const go = (next: UsageSearch) => show({ ...next, period: namedPeriod })
  const setPeriod = (bounds: Pick<UsageQuery, 'from' | 'to'>, preset?: UsagePeriod) =>
    show({ ...filters, from: bounds.from, to: bounds.to, tab, period: preset })
  const { isMobile } = useIsMobile()
  // Limits and Settings take no filters, so the period would change nothing there.
  const periodApplies = Boolean(filters.userId) || tab === 'overview' || tab === 'members'
  const showCustom = periodApplies && (customPicked || period === 'custom')
  const sections: { id: UsageTab; label: string }[] = [
    { id: 'overview', label: t`Overview` },
    { id: 'members', label: t`Members` },
    { id: 'limits', label: t`Limits` },
    { id: 'settings', label: t`Settings` },
  ]

  const periodMenu = (
    <UsagePeriodMenu
      filters={filters}
      period={period}
      onChange={(preset) => {
        setCustomPicked(false)
        setPeriod(usagePeriodBounds(new Date())[preset], preset)
      }}
      onCustom={() => setCustomPicked(true)}
    />
  )

  return (
    // On phones a header action stays in flow under the page body, which slides up beneath the floating header and
    // would cover it, so the period menu opens the body there. The header's usual right inset is dropped so the wide
    // period button lines up with the right edge of the tabs and cards below it.
    <AdminPage title={t`Usage`} action={isMobile || !periodApplies ? undefined : periodMenu} actionsClassName="pr-0">
      <div className="flex flex-col gap-4">
        {isMobile && periodApplies && periodMenu}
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
            {/* Keyed by the period, so a new period never shows the previous one's ranking while it loads. */}
            {tab === 'members' && <UsageMembersTab key={usagePath(filters)} filters={filters} />}
            {tab === 'limits' && <UsageLimitsTab />}
            {tab === 'settings' && <UsageSettingsTab />}
          </>
        )}
      </div>
    </AdminPage>
  )
}
