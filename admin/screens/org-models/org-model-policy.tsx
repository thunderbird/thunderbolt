/* UNLICENSED — license TBD. This file is not licensed under MPL-2.0.
 * All rights reserved. See admin/LICENSE.
 * Enterprise support and licensing: contact info@thunderbolt.io. */

import { Trans, useLingui } from '@lingui/react/macro'
import { useAdminOrgPolicies } from '../../api/use-admin-org-policies'
import { InlineError } from '../../components/inline-error'
import { PolicyPopover } from '../../components/policy-popover'
import { PolicySwitch } from '../../components/policy-switch'

/** The org's model policy: whether members may add their own models. It hides member UI only. */
export const OrgModelPolicy = () => {
  const { t } = useLingui()
  const { policies, update } = useAdminOrgPolicies()

  return (
    <PolicyPopover label={t`Model settings`}>
      <PolicySwitch
        id="allow-personal-models"
        label={<Trans>Allow personal models</Trans>}
        description={<Trans>Members can add their own models and keys.</Trans>}
        checked={policies.data?.personal_models_allowed ?? false}
        disabled={!policies.data || update.isPending}
        onCheckedChange={(checked) => update.mutate({ personal_models_allowed: checked })}
      />
      <InlineError error={policies.error ?? update.error} />
    </PolicyPopover>
  )
}
