/* UNLICENSED — license TBD. This file is not licensed under MPL-2.0.
 * All rights reserved. See admin/LICENSE.
 * Enterprise support and licensing: contact info@thunderbolt.io. */

import { Trans, useLingui } from '@lingui/react/macro'
import { useId, useState } from 'react'
import { DetailPanel } from '@/components/detail-panel'
import { Button } from '@/components/ui/button'
import { ConfirmActionDialog } from '@/components/ui/confirm-action-dialog'
import { FormFooter } from '@/components/ui/form-footer'
import { Input } from '@/components/ui/input'
import { ResponsiveModalCancel } from '@/components/ui/responsive-modal'
import { adminRole, type AdminMember } from '@shared/admin-api'
import type { MemberOrgAgentAccess } from '@shared/org-agents'
import { AgentAccessSummary } from '../../components/agent-access-summary'
import { InlineError } from '../../components/inline-error'
import { MembershipMultiSelect } from '../../components/membership-multi-select'
import type { RolePickerState } from './member-rules'
import { RolePicker } from './role-picker'
import { useAgentAccessPreview } from './use-agent-access-preview'
import { useMemberFormState } from './use-member-form-state'
import { FormField, FormGroup } from '../../components/form-field'

type MemberFormPanelProps = {
  member: AdminMember
  selfId: string | null
  /** The agents the member reaches now, from the view's read, which the preview adjusts for the draft's groups. */
  agents: { data: MemberOrgAgentAccess[] | undefined; error: Error | null }
  onCancel: () => void
  onDirtyChange: (dirty: boolean) => void
  onSaved: () => void
}

/** Where the member's admin comes from besides the picker, one line each. */
const RoleSourceHint = ({ rolePicker }: { rolePicker: RolePickerState }) => (
  <>
    {rolePicker.bootstrap && (
      <span className="block">
        <Trans>Admin from the deployment's bootstrap admin list</Trans>
      </span>
    )}
    {rolePicker.groupSources.map((source) => {
      const { groupName } = source
      if (source.from === 'local_group') {
        return (
          <span key={`local:${groupName}`} className="block">
            <Trans>Admin through the {groupName} group</Trans>
          </span>
        )
      }
      const { connectionName } = source
      return (
        <span key={`scim:${connectionName}:${groupName}`} className="block">
          <Trans>
            Admin through the {groupName} group in {connectionName}
          </Trans>
        </span>
      )
    })}
  </>
)

/** Edit a member: their name, their own admin grant and their local groups, saved together. */
export const MemberFormPanel = ({ member, selfId, agents, onCancel, onDirtyChange, onSaved }: MemberFormPanelProps) => {
  const { t } = useLingui()
  const nameId = useId()
  const roleId = useId()
  const groupsId = useId()
  const form = useMemberFormState(member, selfId, { onDirtyChange, onSaved })
  // Without access a member reaches no agent, whatever their groups.
  const agentsPreview = useAgentAccessPreview(agents, member.access.allowed ? form.selectedGroups : [])
  const [confirmingSelfDemotion, setConfirmingSelfDemotion] = useState(false)
  const save = () => form.save.mutate(undefined, { onSettled: () => setConfirmingSelfDemotion(false) })

  return (
    <DetailPanel title={t`Edit Member`} onClose={onCancel}>
      <form
        className="flex flex-1 flex-col gap-5"
        onSubmit={(event) => {
          event.preventDefault()
          if (!form.canSave) {
            return
          }
          if (form.isSelfDemoting) {
            setConfirmingSelfDemotion(true)
            return
          }
          save()
        }}
      >
        {/* Locked while saving, so an edit made mid-save isn't marked saved without being sent. */}
        <fieldset disabled={form.save.isPending} className="contents">
          <FormField id={nameId} label={<Trans>Name</Trans>}>
            <Input
              id={nameId}
              value={form.draft.name}
              required={member.name !== ''}
              maxLength={200}
              disabled={form.isNameIdpManaged}
              onChange={(event) => form.setName(event.target.value)}
              className="md:h-9"
            />
          </FormField>
          <RolePicker
            id={roleId}
            value={form.rolePicker.value}
            disabled={form.rolePicker.locked}
            onChange={(role) => form.setIsAdmin(role === adminRole)}
            hint={
              (form.rolePicker.groupSources.length > 0 || form.rolePicker.bootstrap) && (
                <RoleSourceHint rolePicker={form.rolePicker} />
              )
            }
          />
          {/* No `<label htmlFor>`: it would rename the picker's trigger "Groups" instead of "Choose groups". */}
          <FormGroup title={<Trans>Groups</Trans>}>
            <MembershipMultiSelect
              id={groupsId}
              items={form.groupOptions}
              selectedIds={form.draft.groupIds}
              onChange={form.setGroupIds}
              placeholder={t`Choose groups`}
              searchPlaceholder={t`Search groups`}
              emptyMessage={t`No groups.`}
              removeLabel={(name) => t`Remove from ${name}`}
            />
            <InlineError error={form.groupsError} />
          </FormGroup>
          <FormGroup title={<Trans>Agents with access</Trans>}>
            <AgentAccessSummary
              items={agentsPreview.items}
              error={agentsPreview.error}
              empty={<Trans>No agents with access.</Trans>}
            />
          </FormGroup>
        </fieldset>
        <FormFooter>
          <InlineError error={form.save.error} className="min-w-0 flex-1 truncate" />
          <ResponsiveModalCancel onClick={onCancel} className="dark:hover:bg-accent" />
          <Button type="submit" disabled={!form.canSave} isLoading={form.save.isPending} loadingLabel={t`Saving…`}>
            <Trans>Save</Trans>
          </Button>
        </FormFooter>
        <ConfirmActionDialog
          open={confirmingSelfDemotion}
          title={t`Remove your own admin role?`}
          description={t`You'll lose access to the admin screens. Only another admin can give it back.`}
          confirmLabel={t`Save and lose admin`}
          isPending={form.save.isPending}
          onCancel={() => setConfirmingSelfDemotion(false)}
          onConfirm={save}
        />
      </form>
    </DetailPanel>
  )
}
