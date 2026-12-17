/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { Trans, useLingui } from '@lingui/react/macro'
import { useState } from 'react'

import { Button } from '@/components/ui/button'
import { FormFooter } from '@/components/ui/form-footer'
import {
  ResponsiveModal,
  ResponsiveModalCancel,
  ResponsiveModalContent,
  ResponsiveModalDescription,
  ResponsiveModalHeader,
  ResponsiveModalTitle,
} from '@/components/ui/responsive-modal'

import { retentionTitle } from './retention-copy'
import { isDuration, isLocked, type Retention } from './retention-model'
import { RetentionPicker, type RetentionPickerProps } from './retention-picker'
import { RetentionBubble } from './retention-triggers'

type RetentionModalProps = {
  open: boolean
  onOpenChange: (open: boolean) => void
  picker: RetentionPickerProps
  onSave: (retention: Retention) => void
}

/**
 * The PRD's version: a temporary-chat bubble in the header opens a modal.
 * Unlike the popover and panel, the modal edits a draft and applies it on
 * Save, which suits a deliberate, blocking surface and gives Cancel meaning.
 */
export const RetentionModal = ({ open, onOpenChange, picker, onSave }: RetentionModalProps) => {
  const { i18n } = useLingui()
  const [draft, setDraft] = useState(picker.value)
  const [draftDuration, setDraftDuration] = useState(picker.lastDuration)
  const locked = isLocked(picker.policy)

  const openWithCurrent = () => {
    setDraft(picker.value)
    setDraftDuration(picker.lastDuration)
    onOpenChange(true)
  }

  const choose = (retention: Retention) => {
    setDraft(retention)
    if (isDuration(retention)) {
      setDraftDuration(retention)
    }
  }

  const save = () => {
    onSave(draft)
    onOpenChange(false)
  }

  return (
    <>
      <RetentionBubble retention={picker.value} onClick={openWithCurrent} />
      <ResponsiveModal open={open} onOpenChange={onOpenChange} className="sm:max-w-md">
        <ResponsiveModalHeader>
          <ResponsiveModalTitle>{i18n._(retentionTitle)}</ResponsiveModalTitle>
          <ResponsiveModalDescription>
            <Trans>Choose how long this session is kept and where it syncs.</Trans>
          </ResponsiveModalDescription>
        </ResponsiveModalHeader>
        <ResponsiveModalContent>
          <RetentionPicker {...picker} value={draft} lastDuration={draftDuration} onChoose={choose} size="roomy" />
        </ResponsiveModalContent>
        <FormFooter>
          {locked ? (
            <Button onClick={() => onOpenChange(false)}>
              <Trans>Done</Trans>
            </Button>
          ) : (
            <>
              <ResponsiveModalCancel onClick={() => onOpenChange(false)} />
              <Button onClick={save} disabled={draft === picker.value}>
                <Trans>Save</Trans>
              </Button>
            </>
          )}
        </FormFooter>
      </ResponsiveModal>
    </>
  )
}
