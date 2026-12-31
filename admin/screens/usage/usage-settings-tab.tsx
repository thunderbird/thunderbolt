/* UNLICENSED — license TBD. This file is not licensed under MPL-2.0.
 * All rights reserved. See admin/LICENSE.
 * Enterprise support and licensing: contact info@thunderbolt.io. */

import { Trans } from '@lingui/react/macro'
import { useAdminOrgPolicies } from '../../api/use-admin-org-policies'
import { InlineError } from '../../components/inline-error'
import { ResetUsageQuota } from '../usage-limits'
import { UsageSection } from './usage-section'
import { RollingLimits } from './rolling-limits'
import { PolicySwitch } from '../../components/policy-switch'

/** Whether members see their own usage: the `member_usage_visible` org policy. */
export const UsageSettingsTab = () => {
  const { policies, update } = useAdminOrgPolicies()
  return (
    <>
      <div className="flex flex-col gap-3 rounded-xl border border-border p-4">
        <PolicySwitch
          id="member-usage-visible"
          label={<Trans>Show usage to members</Trans>}
          description={
            <Trans>
              Members see how much of each of their limits they have used, as a percentage, in the account menu. They
              never see amounts in dollars or anyone else's usage.
            </Trans>
          }
          checked={policies.data?.member_usage_visible ?? false}
          disabled={!policies.data || update.isPending}
          onCheckedChange={(checked) => update.mutate({ member_usage_visible: checked })}
        />
        <InlineError error={policies.error ?? update.error} />
      </div>
      <RollingLimits />
      <UsageSection title={<Trans>Reset usage for everyone</Trans>}>
        <p>
          <Trans>This gives registered users a fresh allowance. Anonymous users keep their current usage.</Trans>
        </p>
        <ResetUsageQuota target="organization" />
      </UsageSection>
    </>
  )
}
