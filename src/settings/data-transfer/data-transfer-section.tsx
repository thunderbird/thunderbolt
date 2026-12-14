/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { ExportOptionsDialog } from '@/components/export-options'
import { Button } from '@/components/ui/button'
import { Trans, useLingui } from '@lingui/react/macro'
import { useRef, type RefObject } from 'react'
import { ExportDialog } from './export-dialog'
import { ImportDialog } from './import-dialog'
import type { ExportPlatformDeps } from '@/lib/start-archive-export'
import { useDataTransferState } from './use-data-transfer-state'

/** Where focus returns once a section's dialog closes: the section's first enabled button. */
const returnFocusInto = (section: RefObject<HTMLDivElement | null>) => (): HTMLElement | null =>
  section.current?.querySelector<HTMLButtonElement>('button:not(:disabled)') ?? null

/** Settings → Preferences → Data: export everything to a file, and import a file exported earlier. */
export const DataTransferSection = ({ deps }: { deps?: ExportPlatformDeps }) => {
  const { t } = useLingui()
  const state = useDataTransferState(deps)
  const { job } = state
  const exportSection = useRef<HTMLDivElement>(null)
  const importSection = useRef<HTMLDivElement>(null)

  return (
    <>
      <div className="h-px bg-border -mx-6" />

      <div ref={exportSection} className="flex flex-col gap-2">
        <label htmlFor="export-data-button" className="text-sm font-medium">
          <Trans>Export Your Data</Trans>
        </label>
        <p id="export-data-description" className="text-sm text-muted-foreground">
          <Trans>
            Export all of your data, including attachments, as a ZIP file. It holds your chats and saved API keys
            unencrypted, so keep it somewhere safe.
          </Trans>
        </p>
        {state.exportError && (
          <p id="export-data-error" className="text-sm text-destructive" role="alert">
            {state.exportError}
          </p>
        )}
        <Button
          id="export-data-button"
          variant="secondary"
          isLoading={state.isExporting}
          loadingLabel={t`Exporting…`}
          aria-describedby={state.exportError ? 'export-data-error' : 'export-data-description'}
          onClick={state.handleOpenExportOptions}
        >
          <Trans>Export My Data</Trans>
        </Button>
        {state.isExportHidden && (
          <Button variant="link" className="self-start" onClick={state.handleShowDialog}>
            <Trans>Show export progress</Trans>
          </Button>
        )}
      </div>

      <div className="h-px bg-border -mx-6" />

      <div ref={importSection} className="flex flex-col gap-2">
        <label htmlFor="import-data-button" className="text-sm font-medium">
          <Trans>Import Your Data</Trans>
        </label>
        <p id="import-data-description" className="text-sm text-muted-foreground">
          <Trans>
            Import a Thunderbolt backup or ChatGPT ZIP export. You can also select conversations.json or multiple split
            conversation JSON files (200 MB of JSON total).
          </Trans>
        </p>
        {state.importError && (
          <p id="import-data-error" className="text-sm text-destructive" role="alert">
            {state.importError}
          </p>
        )}
        <input
          ref={state.fileInputRef}
          type="file"
          accept=".zip,application/zip,.json,application/json"
          data-testid="import-data-file"
          multiple
          disabled={state.isImporting}
          aria-label={t`Choose import files`}
          aria-describedby={state.importError ? 'import-data-error' : 'import-data-description'}
          aria-invalid={Boolean(state.importError)}
          className="sr-only focus:not-sr-only"
          onChange={state.handleFileSelected}
        />
        <Button
          id="import-data-button"
          variant="secondary"
          disabled={state.isImporting}
          isLoading={state.isCheckingFile}
          loadingLabel={t`Checking file…`}
          aria-describedby={state.importError ? 'import-data-error' : 'import-data-description'}
          onClick={state.handleImportClick}
        >
          {state.isImporting && !state.isCheckingFile ? t`Importing…` : t`Import Data`}
        </Button>
        {state.isImportHidden && (
          <Button variant="link" className="self-start" onClick={state.handleShowDialog}>
            <Trans>Show import progress</Trans>
          </Button>
        )}
      </div>

      <ExportOptionsDialog
        open={state.isExportOptionsOpen}
        scope={{ kind: 'full' }}
        title={t`Export your data`}
        description={t`Your chats and saved API keys are saved unencrypted, so keep the file somewhere safe.`}
        onExport={state.handleExport}
        onCancel={state.handleCloseExportOptions}
        returnFocusTo={returnFocusInto(exportSection)}
      />
      <ExportDialog
        job={job}
        isClosed={state.closedKind === 'export'}
        onStop={state.handleStop}
        onClose={() => state.handleCloseDialog('export')}
        onDismiss={state.handleDismissTransfer}
        returnFocusTo={returnFocusInto(exportSection)}
      />
      <ImportDialog
        job={job}
        isClosed={state.closedKind === 'import'}
        onConfirm={state.handleConfirmImport}
        onClose={() => state.handleCloseDialog('import')}
        onDismiss={state.handleDismissTransfer}
        returnFocusTo={returnFocusInto(importSection)}
      />
    </>
  )
}
