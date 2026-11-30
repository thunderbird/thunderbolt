/* UNLICENSED — license TBD. This file is not licensed under MPL-2.0.
 * All rights reserved. See admin/LICENSE.
 * Enterprise support and licensing: contact info@thunderbolt.io. */

import { Trans, useLingui } from '@lingui/react/macro'
import { Combobox } from '@/components/ui/combobox'
import { FormGroup } from '../../components/form-field'
import { InlineError } from '../../components/inline-error'
import { MembershipList } from '../../components/membership-list'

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
  const selected = selectedKeys.flatMap((key) =>
    items.filter((item) => item.id === key).map(({ id, label, description }) => ({ id, label, detail: description })),
  )
  return (
    <FormGroup title={<Trans>Groups with access</Trans>}>
      <div className="flex flex-col gap-3">
        {/* One pick adds one group to the list below; the picker itself stays empty. */}
        <Combobox
          id="admin-agent-access-groups"
          aria-label={t`Add group`}
          items={items.filter((item) => !selectedKeys.includes(item.id))}
          value={undefined}
          onValueChange={(key) => onChange([...selectedKeys, key])}
          disabled={disabled}
          placeholder={t`Add group`}
          searchPlaceholder={t`Search groups`}
          emptyMessage={t`No matching groups.`}
        />
        <InlineError error={error} />
        {selected.length === 0 ? (
          <p className="text-[length:var(--font-size-sm)] text-muted-foreground">
            <Trans>Assign a group to give its members access to this agent.</Trans>
          </p>
        ) : (
          <MembershipList
            items={selected}
            onRemove={(key) => onChange(selectedKeys.filter((selectedKey) => selectedKey !== key))}
            removeLabel={({ label: name }) => t`Revoke access for ${name}`}
            disabled={disabled}
          />
        )}
      </div>
    </FormGroup>
  )
}
