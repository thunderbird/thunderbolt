/* UNLICENSED — license TBD. This file is not licensed under MPL-2.0.
 * All rights reserved. See admin/LICENSE.
 * Enterprise support and licensing: contact info@thunderbolt.io. */

import { Trans, useLingui } from '@lingui/react/macro'
import { useId } from 'react'
import { Button } from '@/components/ui/button'
import { Combobox } from '@/components/ui/combobox'
import { FormFooter } from '@/components/ui/form-footer'
import {
  ResponsiveModal,
  ResponsiveModalCancel,
  ResponsiveModalContent,
  ResponsiveModalDescription,
  ResponsiveModalHeader,
  ResponsiveModalTitle,
} from '@/components/ui/responsive-modal'
import { useFormatters } from '@/i18n/use-formatters'
import { usageLimitBulkMaxMembers, usageLimitMaxCents } from '@shared/usage-limits'
import { FormGroup } from '../../components/form-field'
import { InlineError } from '../../components/inline-error'
import { LoadMoreFooter } from '../../components/load-more-footer'
import { MembershipList } from '../../components/membership-list'
import { LimitChoice, MonthlyAmountInput } from './usage-limit-control'
import { useMemberLimitsDialogState } from './use-member-limits-dialog-state'

type MemberLimitsDialogProps = {
  open: boolean
  onOpenChange: (open: boolean) => void
}

/** Sets one monthly limit on many members at once, or removes their own limits, in a single save. */
export const MemberLimitsDialog = ({ open, onOpenChange }: MemberLimitsDialogProps) => (
  <ResponsiveModal open={open} onOpenChange={onOpenChange}>
    <ResponsiveModalHeader className="text-left sm:text-left">
      <ResponsiveModalTitle>
        <Trans>Set member limits</Trans>
      </ResponsiveModalTitle>
      <ResponsiveModalDescription>
        <Trans>Give several members the same monthly usage limit at once.</Trans>
      </ResponsiveModalDescription>
    </ResponsiveModalHeader>
    {/* The dialog unmounts its content once closed, so every opening starts from an empty draft. */}
    <MemberLimitsForm onClose={() => onOpenChange(false)} />
  </ResponsiveModal>
)

const MemberLimitsForm = ({ onClose }: { onClose: () => void }) => {
  const { t } = useLingui()
  const formatters = useFormatters()
  const state = useMemberLimitsDialogState({ onSaved: onClose })
  const radioName = useId()
  const removeHintId = useId()
  const minimum = formatters.centsUsd(1)
  const maximum = formatters.centsUsd(usageLimitMaxCents)
  const pickedCount = state.picked.length
  // Named count and max so the messages keep their placeholders.
  const count = formatters.number(pickedCount)
  const max = formatters.number(usageLimitBulkMaxMembers)
  const pickedIds = state.picked.map((member) => member.userId)

  return (
    <form
      className="flex min-h-0 flex-1 flex-col"
      onSubmit={(event) => {
        event.preventDefault()
        if (state.canSave) {
          state.save.mutate()
        }
      }}
    >
      {/* Only the body scrolls, so a long list of picked members never pushes Save out of view. */}
      <ResponsiveModalContent className="flex flex-col gap-5">
        <FormGroup title={t`Members`}>
          <Combobox
            aria-label={t`Add members`}
            items={state.matches.map((member) => ({
              id: member.userId,
              label: member.name || member.email,
              description: member.name ? member.email : undefined,
              // Earlier results stay on screen while a search settles, but all greyed out: the list highlights
              // its first enabled option as the text changes, so a picked one left enabled would be unpicked by
              // Enter. The picked-member list below still removes them.
              disabled: state.isSearching || (state.isFull && !pickedIds.includes(member.userId)),
            }))}
            values={pickedIds}
            onToggleItem={state.toggleMember}
            searchValue={state.search}
            onSearchChange={state.setSearch}
            loading={state.isSearching}
            disabled={state.save.isPending}
            placeholder={t`Add members`}
            searchPlaceholder={t`Search by name or email`}
            emptyMessage={t`No matching members.`}
            footer={
              <LoadMoreFooter hasMore={state.hasMore} isLoading={state.isLoadingMore} onLoadMore={state.loadMore} />
            }
          />
          <InlineError error={state.searchError} />
          {pickedCount > 0 && (
            <p className="text-[length:var(--font-size-sm)] text-muted-foreground" aria-live="polite">
              {state.isFull ? (
                <Trans>
                  {count} of {max} picked. That is the most you can set at once.
                </Trans>
              ) : (
                <Trans>
                  {count} of {max} picked
                </Trans>
              )}
            </p>
          )}
          <MembershipList
            items={state.picked.map((member) => ({ id: member.userId, label: member.label, detail: member.detail }))}
            onRemove={state.toggleMember}
            removeLabel={(member) => t`Remove ${member.label} from the list`}
            disabled={state.save.isPending}
          />
        </FormGroup>
        <fieldset className="flex flex-col gap-2" disabled={state.save.isPending}>
          <legend className="mb-2 text-base text-foreground">
            <Trans>Monthly limit</Trans>
          </legend>
          <LimitChoice name={radioName} checked={state.mode === 'custom'} onChange={() => state.setMode('custom')}>
            <Trans>Custom amount</Trans>
          </LimitChoice>
          {/* Indented to line up with the choice's text: row padding, radio and gap. */}
          <div className="flex flex-col gap-2 pl-9">
            <MonthlyAmountInput
              aria-label={t`Monthly limit in dollars`}
              aria-invalid={state.showsAmountError}
              disabled={state.mode !== 'custom'}
              value={state.text}
              onChange={(event) => state.setText(event.target.value)}
            />
            {state.showsAmountError && (
              <p role="alert" className="text-[length:var(--font-size-sm)] text-destructive">
                <Trans>
                  Enter an amount from {minimum} to {maximum}, with at most two decimals.
                </Trans>
              </p>
            )}
          </div>
          <LimitChoice
            name={radioName}
            checked={state.mode === 'remove'}
            aria-describedby={removeHintId}
            onChange={() => state.setMode('remove')}
          >
            <Trans>Remove their own limit</Trans>
          </LimitChoice>
          <p id={removeHintId} className="pl-9 text-[length:var(--font-size-sm)] text-muted-foreground">
            <Trans>Each member then follows their group's limit, or has none.</Trans>
          </p>
        </fieldset>
      </ResponsiveModalContent>
      <FormFooter>
        <InlineError error={state.save.error} className="min-w-0 flex-1" />
        <ResponsiveModalCancel onClick={onClose} />
        <Button type="submit" disabled={!state.canSave} isLoading={state.save.isPending} loadingLabel={t`Saving…`}>
          <Trans>Save</Trans>
        </Button>
      </FormFooter>
    </form>
  )
}
