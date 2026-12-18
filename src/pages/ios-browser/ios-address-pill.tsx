/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { useLingui } from '@lingui/react/macro'
import { Globe, Lock } from 'lucide-react'
import { useState, type FormEvent, type RefObject } from 'react'
import { Input } from '@/components/ui/input'
import { resolveBrowserInput } from '@/content-view/browser-url'

/**
 * The loaded page's host as a pill; tapping it opens the full address for editing. A new tab has no host to show,
 * so it is the address field from the start.
 */
export const IosAddressPill = ({
  url,
  inputRef,
  disabled,
  onNavigate,
}: {
  /** The loaded page's address, or empty for a new tab. */
  url: string
  inputRef: RefObject<HTMLInputElement | null>
  disabled: boolean
  onNavigate: (url: string) => Promise<boolean>
}) => {
  const { t } = useLingui()
  const [editing, setEditing] = useState(false)
  const [draft, setDraft] = useState('')
  const target = resolveBrowserInput(draft)
  const submit = async (event: FormEvent) => {
    event.preventDefault()
    if (disabled || !target) {
      return
    }
    if (await onNavigate(target)) {
      setEditing(false)
    }
  }

  if (url === '' || editing) {
    return (
      <form onSubmit={submit} className="min-w-0 flex-1">
        <Input
          ref={inputRef}
          aria-label={t`Address`}
          placeholder={t`Enter a URL`}
          className="rounded-full px-4 text-center"
          value={draft}
          inputMode="url"
          enterKeyHint="go"
          autoComplete="off"
          autoCapitalize="off"
          autoCorrect="off"
          spellCheck={false}
          autoFocus={editing}
          onFocus={(event) => event.currentTarget.select()}
          onChange={(event) => setDraft(event.currentTarget.value)}
          onBlur={() => setEditing(false)}
          onKeyDown={(event) => {
            if (event.key === 'Escape') {
              event.currentTarget.blur()
            }
          }}
        />
      </form>
    )
  }

  const host = URL.parse(url)?.host ?? url
  return (
    <button
      type="button"
      aria-label={t`Edit address, currently ${host}`}
      onClick={() => {
        setDraft(url)
        setEditing(true)
      }}
      className="flex h-[var(--touch-height-default)] min-w-0 cursor-pointer items-center gap-1.5 rounded-full border bg-background px-4 text-[length:var(--font-size-sm)] font-medium shadow-xs"
    >
      {url.startsWith('https://') ? (
        <Lock aria-hidden="true" className="size-3.5 shrink-0 text-muted-foreground" />
      ) : (
        <Globe aria-hidden="true" className="size-3.5 shrink-0 text-muted-foreground" />
      )}
      <span className="truncate">{host}</span>
    </button>
  )
}
