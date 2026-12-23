/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { FolderOpen, X } from 'lucide-react'
import { Trans, useLingui } from '@lingui/react/macro'

/** Visible, removable indication of the actual shared folder for this chat. */
export const LocalFolderChip = ({ root, onRemove }: { root: string; onRemove: () => void }) => {
  const { t } = useLingui()
  return (
    <div className="flex min-w-0 max-w-full items-center gap-2 rounded-lg border border-border px-2 py-1 text-sm">
      <FolderOpen aria-hidden="true" className="size-4 shrink-0 text-muted-foreground" />
      <span className="min-w-0 truncate" role="status" title={root}>
        <Trans>Shared folder: {root}</Trans>
      </span>
      <button
        type="button"
        className="flex size-7 shrink-0 items-center justify-center rounded hover:bg-accent"
        onClick={onRemove}
        aria-label={t`Revoke shared folder access`}
        title={t`Revoke shared folder access`}
      >
        <X aria-hidden="true" className="size-4" />
      </button>
    </div>
  )
}
