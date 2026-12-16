/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { TransferSurface } from '@/settings/data-transfer/transfer-surface'
import type { ComponentProps } from 'react'
import { ExportOptionsStep } from './export-options-step'

type ExportOptionsDialogProps = ComponentProps<typeof ExportOptionsStep> & {
  open: boolean
  onCancel: () => void
  /** Where focus goes once the dialog has closed, or null to leave it to the surface. */
  returnFocusTo?: () => HTMLElement | null
}

/** The dialog an export starts from. It mounts its step only while open, so each export starts with the defaults. */
export const ExportOptionsDialog = ({ open, onCancel, returnFocusTo, ...step }: ExportOptionsDialogProps) => (
  <TransferSurface
    open={open}
    onOpenChange={(next) => !next && onCancel()}
    returnFocusTo={returnFocusTo ?? (() => null)}
  >
    {open && <ExportOptionsStep {...step} />}
  </TransferSurface>
)
