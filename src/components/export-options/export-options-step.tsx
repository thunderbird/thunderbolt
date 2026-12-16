/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { Button } from '@/components/ui/button'
import { Switch } from '@/components/ui/switch'
import { Label } from '@/components/ui/label'
import type { ExportScope } from '@/dal/export-rows'
import { TransferCancelButton, TransferStepLayout } from '@/settings/data-transfer/transfer-surface'
import { Trans, useLingui } from '@lingui/react/macro'
import type { ReactNode } from 'react'
import { useExportOptionsState } from './use-export-options-state'

type ExportOptionsStepProps = {
  scope: ExportScope
  title: string
  description: ReactNode
  /** Starts the export. Runs straight from the click, because the save picker needs its activation. */
  onExport: (includeFiles: boolean) => void
}

/** The step before an export: whether to include attachments, and how big the file will be. */
export const ExportOptionsStep = ({ scope, title, description, onExport }: ExportOptionsStepProps) => {
  const { t } = useLingui()
  const { includeFiles, setIncludeFiles, isCalculating, sizeLabel } = useExportOptionsState(scope)

  return (
    <TransferStepLayout
      title={title}
      description={description}
      footer={
        <>
          <TransferCancelButton>
            <Trans>Cancel</Trans>
          </TransferCancelButton>
          {/* A plain button, not AlertDialogAction: the dialog is closed by the caller once the export starts. */}
          <Button onClick={() => onExport(includeFiles)}>{t`Export`}</Button>
        </>
      }
    >
      <div className="flex flex-col gap-2">
        <div className="flex items-center justify-between gap-2">
          <Label htmlFor="export-include-attachments" className="text-[length:var(--font-size-body)]">
            <Trans>Include attachments</Trans>
          </Label>
          <Switch id="export-include-attachments" checked={includeFiles} onCheckedChange={setIncludeFiles} />
        </div>
        <p className="text-sm text-muted-foreground" aria-live="polite">
          {isCalculating && <Trans>Calculating size…</Trans>}
          {sizeLabel !== null && <Trans>Up to {sizeLabel}</Trans>}
        </p>
      </div>
    </TransferStepLayout>
  )
}
