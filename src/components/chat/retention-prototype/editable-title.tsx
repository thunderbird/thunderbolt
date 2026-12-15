/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { useLingui } from '@lingui/react/macro'
import { Pencil } from 'lucide-react'
import { useState, type KeyboardEvent } from 'react'

import { cn } from '@/lib/utils'

type EditableTitleProps = {
  value: string
  onRename: (next: string) => void
  /** Type classes shared by the resting text and the input so editing never shifts the layout. */
  className?: string
}

/**
 * Click-to-edit title. At rest it reads as plain text, with a pencil on
 * hover or focus; clicking swaps in an input of identical metrics. Enter or
 * blur saves, Escape cancels, and an empty name reverts.
 */
export const EditableTitle = ({ value, onRename, className }: EditableTitleProps) => {
  const { t } = useLingui()
  const [draft, setDraft] = useState<string | undefined>(undefined)
  const metrics = cn('min-w-0 rounded-md px-1.5 py-0.5 -mx-1.5 text-xl leading-tight', className)

  const commit = () => {
    const next = draft?.trim()
    if (next && next !== value) {
      onRename(next)
    }
    setDraft(undefined)
  }

  const onKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key === 'Enter') {
      event.preventDefault()
      commit()
    }
    if (event.key === 'Escape') {
      // Cancel the edit without letting Escape also close the surrounding panel.
      event.preventDefault()
      event.stopPropagation()
      setDraft(undefined)
    }
  }

  if (draft !== undefined) {
    return (
      <input
        autoFocus
        aria-label={t`Chat name`}
        value={draft}
        onChange={(event) => setDraft(event.target.value)}
        onFocus={(event) => event.currentTarget.select()}
        onBlur={commit}
        onKeyDown={onKeyDown}
        className={cn(
          metrics,
          'w-full bg-background text-foreground outline-none ring-1 ring-border focus-visible:ring-2 focus-visible:ring-ring/50 dark:bg-input',
        )}
      />
    )
  }

  return (
    <button
      type="button"
      aria-label={t`Rename chat: ${value}`}
      onClick={() => setDraft(value)}
      className={cn(
        metrics,
        'group/title flex cursor-text items-center gap-2 text-left text-foreground outline-none hover:bg-muted focus-visible:ring-[3px] focus-visible:ring-ring/50',
      )}
    >
      <span className="truncate">{value}</span>
      <Pencil
        aria-hidden="true"
        className="size-[var(--icon-size-sm)] shrink-0 text-muted-foreground opacity-0 transition-opacity group-hover/title:opacity-100 group-focus-visible/title:opacity-100"
      />
    </button>
  )
}
