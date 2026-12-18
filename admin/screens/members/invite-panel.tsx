/* UNLICENSED — license TBD. This file is not licensed under MPL-2.0.
 * All rights reserved. See admin/LICENSE.
 * Enterprise support and licensing: contact info@thunderbolt.io. */

import { Trans, useLingui } from '@lingui/react/macro'
import { TriangleAlert } from 'lucide-react'
import { useId } from 'react'
import { DetailPanel } from '@/components/detail-panel'
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert'
import { Button } from '@/components/ui/button'
import { FormFooter } from '@/components/ui/form-footer'
import { Input } from '@/components/ui/input'
import { ResponsiveModalCancel } from '@/components/ui/responsive-modal'
import type { Invitation } from '@shared/admin-api'
import { AgentAccessSummary } from '../../components/agent-access-summary'
import { InlineError } from '../../components/inline-error'
import { MembershipList } from '../../components/membership-list'
import { Combobox } from '@/components/ui/combobox'
import { useInvitePanelState } from './use-invite-panel-state'
import { FormField, FormGroup } from '../../components/form-field'
import { useAutofocusOnMount } from '@/hooks/use-autofocus-on-mount'
import { useWithBuiltInAgent } from './use-built-in-agent-access'

type InvitePanelProps = {
  onClose: () => void
  onInvited: (invitation: Invitation) => void
  onDirtyChange: (dirty: boolean) => void
}

/**
 * Invite one address by email. The link in the email signs them in and makes them a member, in
 * the groups chosen here, and the name when they have none.
 */
export const InvitePanel = ({ onClose, onInvited, onDirtyChange }: InvitePanelProps) => {
  const { t } = useLingui()
  const nameId = useId()
  const emailId = useId()
  const groupsId = useId()
  const nameRef = useAutofocusOnMount<HTMLInputElement>(true)
  const state = useInvitePanelState({ onInvited, onDirtyChange })
  const agentItems = useWithBuiltInAgent(state.agents.items, true)

  return (
    <DetailPanel title={t`Invite Member`} onClose={onClose}>
      <form
        className="flex flex-1 flex-col gap-5"
        onSubmit={(event) => {
          event.preventDefault()
          state.invite()
        }}
      >
        <FormField id={nameId} label={<Trans>Name</Trans>}>
          <Input
            id={nameId}
            ref={nameRef}
            value={state.draft.name}
            maxLength={200}
            className="md:h-9"
            onChange={(event) => state.setName(event.target.value)}
          />
        </FormField>
        <FormField id={emailId} label={<Trans>Email</Trans>}>
          <Input
            id={emailId}
            type="email"
            value={state.draft.email}
            required
            maxLength={320}
            placeholder={t`name@example.com`}
            className="md:h-9"
            onChange={(event) => state.setEmail(event.target.value)}
          />
        </FormField>
        {/* No `<label htmlFor>`: it would rename the picker's trigger "Groups" instead of "Add group". */}
        <FormGroup title={<Trans>Groups</Trans>}>
          <div className="flex flex-col gap-3">
            {/* One pick adds one group to the list below; the picker itself stays empty. */}
            <Combobox
              id={groupsId}
              aria-label={t`Add group`}
              items={state.groupCandidates.map((group) => ({ id: group.id, label: group.name }))}
              value={undefined}
              onValueChange={state.addGroup}
              loading={state.isLoadingGroups}
              placeholder={t`Add group`}
              searchPlaceholder={t`Search groups`}
              emptyMessage={t`No groups.`}
            />
            <InlineError error={state.groupsError} />
            <MembershipList
              items={state.selectedGroups.map((group) => ({ id: group.id, label: group.name }))}
              onRemove={state.removeGroup}
              removeLabel={({ label: name }) => t`Remove from ${name}`}
            />
          </div>
        </FormGroup>
        <FormGroup title={<Trans>Agents with access</Trans>}>
          <AgentAccessSummary
            items={agentItems.items}
            error={state.agents.error ?? agentItems.error}
            empty={<Trans>No agents with access.</Trans>}
          />
        </FormGroup>
        {state.claimedByIdp && (
          <Alert>
            <TriangleAlert />
            <AlertTitle>
              <Trans>An identity provider manages this domain</Trans>
            </AlertTitle>
            <AlertDescription>
              <p>
                <Trans>You can still invite this address. The audit log records it.</Trans>
              </p>
              <Button
                type="button"
                variant="outline"
                size="sm"
                isLoading={state.isPending}
                onClick={state.inviteAnyway}
              >
                <Trans>Invite anyway</Trans>
              </Button>
            </AlertDescription>
          </Alert>
        )}
        {/* While the domain alert is up, its "Invite anyway" is how this address gets sent. */}
        <FormFooter>
          <InlineError error={state.error} className="min-w-0 flex-1 truncate" />
          <ResponsiveModalCancel onClick={onClose} className="dark:hover:bg-accent" />
          <Button
            type="submit"
            disabled={!state.draft.email.trim() || state.claimedByIdp}
            isLoading={state.isPending && !state.claimedByIdp}
            loadingLabel={t`Inviting…`}
          >
            <Trans>Invite</Trans>
          </Button>
        </FormFooter>
      </form>
    </DetailPanel>
  )
}
