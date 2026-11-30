/* UNLICENSED — license TBD. This file is not licensed under MPL-2.0.
 * All rights reserved. See admin/LICENSE.
 * Enterprise support and licensing: contact info@thunderbolt.io. */

import { Trans, useLingui } from '@lingui/react/macro'
import { DetailField } from '@/components/settings/detail-field'
import { Label } from '@/components/ui/label'
import { InlineError } from '../../components/inline-error'
import { MembershipMultiSelect } from '../../components/membership-multi-select'

type AccessItem = { id: string; label: string; description?: string }

/** The groups whose members may use the agent, picked from local and SCIM groups. */
export const AgentAccessPanel = ({
  items,
  selectedKeys,
  error,
  disabled,
  onChange,
}: {
  /** The grantable groups, plus any current grant whose group can no longer be picked. */
  items: AccessItem[]
  selectedKeys: string[]
  error: unknown
  disabled?: boolean
  onChange: (groupKeys: string[]) => void
}) => {
  const { t } = useLingui()
  return (
    <DetailField
      label={
        <Label htmlFor="admin-agent-access-groups">
          <Trans>Groups with access</Trans>
        </Label>
      }
    >
      <fieldset disabled={disabled} className="contents">
        <MembershipMultiSelect
          id="admin-agent-access-groups"
          items={items}
          selectedIds={selectedKeys}
          onChange={onChange}
          placeholder={t`Select groups`}
          searchPlaceholder={t`Search groups`}
          emptyMessage={t`No matching groups.`}
          removeLabel={(name) => t`Revoke access for ${name}`}
        />
      </fieldset>
      <InlineError error={error} />
      {selectedKeys.length === 0 && (
        <p className="text-[length:var(--font-size-sm)] text-muted-foreground">
          <Trans>Assign a group to give its members access to this agent.</Trans>
        </p>
      )}
    </DetailField>
  )
}
