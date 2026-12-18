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
import { Switch } from '@/components/ui/switch'
import type { AdminMember } from '@shared/admin-api'
import type { MemberOrgAgentAccess } from '@shared/org-agents'
import { AgentAccessSummary } from '../../components/agent-access-summary'
import { InlineError } from '../../components/inline-error'
import { Combobox } from '@/components/ui/combobox'
import { MembershipList } from '../../components/membership-list'
import { RemoveMembershipDialog } from '../../components/remove-membership-dialog'
import { useAgentAccessPreview } from './use-agent-access-preview'
import { useWithBuiltInAgent } from './use-built-in-agent-access'
import { useMemberFormState } from './use-member-form-state'
import { FormField, FormGroup, FormLabel } from '../../components/form-field'
import { GroupSourceBadge } from '../groups/group-source-badge'

type MemberFormPanelProps = {
  member: AdminMember
  selfId: string | null
  /** The agents the member reaches now, from the view's read, which the preview adjusts for the draft's groups. */
  agents: { data: MemberOrgAgentAccess[] | undefined; error: Error | null }
  onCancel: () => void
  onDirtyChange: (dirty: boolean) => void
  onSaved: () => void
}

/** Edit a member: their name, email, their own admin grant and their local groups, saved together. */
export const MemberFormPanel = ({ member, selfId, agents, onCancel, onDirtyChange, onSaved }: MemberFormPanelProps) => {
  const { t } = useLingui()
  const nameId = useId()
  const emailId = useId()
  const adminId = useId()
  const groupsId = useId()
  const form = useMemberFormState(member, selfId, { onDirtyChange, onSaved })
  const hasSyncedGroup = form.listedGroups.some((group) => group.source.kind === 'scim')
  // Without access a member reaches no agent, whatever their groups.
  const agentsPreview = useAgentAccessPreview(agents, member.access.allowed ? form.selectedGroups : [])
  const agentItems = useWithBuiltInAgent(agentsPreview.items, member.access.allowed)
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
          <FormField id={emailId} label={<Trans>Email</Trans>}>
            <Input
              id={emailId}
              type="email"
              value={form.draft.email}
              required
              maxLength={320}
              disabled={form.isEmailIdpManaged}
              onChange={(event) => form.setEmail(event.target.value)}
              className="md:h-9"
            />
          </FormField>
          <div className="flex items-center justify-between gap-4">
            <FormLabel htmlFor={adminId}>
              <Trans>Admin</Trans>
            </FormLabel>
            <Switch id={adminId} checked={form.draft.isAdmin} onCheckedChange={form.setIsAdmin} />
          </div>
          {/* No `<label htmlFor>`: it would rename the picker's trigger "Groups" instead of "Add group". */}
          <FormGroup
            title={<Trans>Groups</Trans>}
            tooltip={hasSyncedGroup && <Trans>Synced groups are managed in their identity provider.</Trans>}
          >
            <div className="flex flex-col gap-3">
              {/* One pick adds one group to the list below; the picker itself stays empty. */}
              <Combobox
                id={groupsId}
                aria-label={t`Add group`}
                items={form.groupCandidates.map((group) => ({ id: group.id, label: group.name }))}
                value={undefined}
                onValueChange={form.addGroup}
                loading={form.isLoadingGroups}
                placeholder={t`Add group`}
                searchPlaceholder={t`Search groups`}
                emptyMessage={t`No groups.`}
              />
              <InlineError error={form.groupsError} />
              <MembershipList
                items={form.listedGroups.map((group) => ({
                  id: group.id,
                  label: group.name,
                  badge: <GroupSourceBadge source={group.source} />,
                  isRemovable: group.source.kind === 'local',
                }))}
                onRemove={form.removeGroup}
                removeLabel={({ label: name }) => t`Remove from ${name}`}
              />
            </div>
          </FormGroup>
          <FormGroup title={<Trans>Agents with access</Trans>}>
            <AgentAccessSummary
              items={agentItems.items}
              error={agentsPreview.error ?? agentItems.error}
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
        <RemoveMembershipDialog
          removal={form.pendingRemoval}
          onCancel={form.cancelRemoval}
          onConfirm={form.confirmRemoval}
        />
      </form>
    </DetailPanel>
  )
}
