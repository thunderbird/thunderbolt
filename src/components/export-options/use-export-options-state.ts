/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { withChatMessages } from '@/db/powersync/cloud-chat'
import type { ArchiveEstimate } from '@/dal/archive-estimate'
import type { ExportScope } from '@/dal/export-rows'
import { useDatabase } from '@/contexts'
import { useFormatters } from '@/i18n/use-formatters'
import { useEffect, useState } from 'react'

/** The size the file would have: still being worked out, known, or not worth showing because it couldn't be read. */
type EstimateState = { status: 'calculating' } | { status: 'unavailable' } | ({ status: 'ready' } & ArchiveEstimate)

/** The total in bytes for the chosen options, or null while it isn't known. */
export const estimatedBytes = (estimate: EstimateState, includeFiles: boolean): number | null =>
  estimate.status === 'ready' ? estimate.rowBytes + (includeFiles ? estimate.fileBytes : 0) : null

/**
 * State of the export options step: whether attachments are included (on by default) and the expected size of the
 * file, which is measured once when the step opens and re-added when the choice changes. Export never waits for it.
 */
export const useExportOptionsState = (scope: ExportScope) => {
  const db = useDatabase()
  const formatters = useFormatters()
  const [includeFiles, setIncludeFiles] = useState(true)
  const [estimate, setEstimate] = useState<EstimateState>({ status: 'calculating' })
  const threadId = scope.kind === 'chat' ? scope.threadId : null

  useEffect(() => {
    const controller = new AbortController()
    const run = async () => {
      try {
        // Loaded on demand: the sidebar is in the entry bundle, and the archive code isn't.
        const { estimateArchive } = await import('@/dal/archive-estimate')
        const scope: ExportScope = threadId === null ? { kind: 'full' } : { kind: 'chat', threadId }
        const measure = () => estimateArchive(db, scope, controller.signal)
        const result =
          threadId === null ? await measure() : await withChatMessages(threadId, measure, controller.signal)
        setEstimate({ status: 'ready', ...result })
      } catch (error) {
        if (controller.signal.aborted) {
          return
        }
        console.error('Failed to estimate the export size:', error)
        setEstimate({ status: 'unavailable' })
      }
    }
    void run()
    return () => controller.abort()
  }, [db, threadId])

  const bytes = estimatedBytes(estimate, includeFiles)

  return {
    includeFiles,
    setIncludeFiles,
    isCalculating: estimate.status === 'calculating',
    /** The size as shown, or null when there is none to show. */
    sizeLabel: bytes === null ? null : formatters.fileSize(bytes),
  }
}
