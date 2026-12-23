/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { FolderOpen, X } from 'lucide-react'
import { Trans, useLingui } from '@lingui/react/macro'
import { useState } from 'react'
import { Button } from '@/components/ui/button'
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover'
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip'

type LocalFolderChipProps = {
  root: string
  onRemove: () => void
  onChangeFolder?: () => void
}

/** Visible, removable indication of the actual shared folder for this chat. */
export const LocalFolderChip = ({ root, onRemove, onChangeFolder }: LocalFolderChipProps) => {
  const { t } = useLingui()
  const [open, setOpen] = useState(false)
  const folderName = root.split('/').filter(Boolean).at(-1) ?? root

  return (
    <div className="flex w-fit min-w-0 max-w-full items-center gap-0.5 self-start rounded-lg bg-foreground/10 p-0.5 text-sm">
      <span role="status" className="sr-only">
        <Trans>Shared folder: {root}</Trans>
      </span>
      <Popover open={open} onOpenChange={setOpen}>
        <Tooltip>
          <PopoverTrigger asChild>
            <TooltipTrigger asChild>
              <button
                type="button"
                className="flex min-w-0 cursor-pointer items-center gap-1.5 rounded-md px-2 py-1 text-left hover:bg-foreground/10 focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
                aria-label={t`Shared folder: ${folderName}`}
              >
                <FolderOpen aria-hidden="true" className="size-4 shrink-0 text-muted-foreground" />
                <span className="min-w-0 truncate font-medium">{folderName}</span>
              </button>
            </TooltipTrigger>
          </PopoverTrigger>
          <TooltipContent side="top" className="max-w-[min(24rem,85vw)] wrap-anywhere">
            {root}
          </TooltipContent>
        </Tooltip>
        <PopoverContent
          side="top"
          align="start"
          className="w-80 max-w-[90vw] space-y-3 p-3"
          aria-label={t`Shared folder`}
        >
          <div className="space-y-1">
            <p className="text-sm font-medium">
              <Trans>Shared folder</Trans>
            </p>
            <p className="select-text wrap-anywhere text-xs text-muted-foreground">{root}</p>
          </div>
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={!onChangeFolder}
            onClick={() => {
              setOpen(false)
              onChangeFolder?.()
            }}
          >
            <Trans>Change folder</Trans>
          </Button>
        </PopoverContent>
      </Popover>
      <button
        type="button"
        className="flex size-7 shrink-0 cursor-pointer items-center justify-center rounded-md text-muted-foreground hover:bg-foreground/10 hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
        onClick={onRemove}
        aria-label={t`Revoke shared folder access`}
        title={t`Revoke shared folder access`}
      >
        <X aria-hidden="true" className="size-4" />
      </button>
    </div>
  )
}
