/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { useLingui } from '@lingui/react/macro'
import { Input } from '@/components/ui/input'
import { type KeyboardEvent, useRef, useState } from 'react'
import { toAddressUrl } from './address-url'
import { PreviewSecurityIndicator } from './preview-security-indicator'
import type { PreviewSecurity } from './preview-tabs'

type PreviewAddressBarProps = {
  /** The page shown, which the field displays while the user isn't editing it. */
  url: string
  onNavigate: (url: string) => void
  /** Focus the field on mount, as for a new blank tab. */
  autoFocus?: boolean
  /** The page's connection security, shown at the start of the field while the user isn't editing it. */
  security?: PreviewSecurity
}

/**
 * The preview's editable address. Enter loads what was typed (a bare host gets
 * https://); Escape or leaving the field puts the current page's URL back.
 */
export const PreviewAddressBar = ({ url, onNavigate, autoFocus = false, security }: PreviewAddressBarProps) => {
  const { t } = useLingui()
  const [draft, setDraft] = useState<string | null>(null)
  const [invalid, setInvalid] = useState(false)
  // A click that focuses the field selects the whole address, as in a browser; the click's mouseup would collapse it.
  const selectOnMouseUpRef = useRef(false)

  const reset = () => {
    setDraft(null)
    setInvalid(false)
  }

  const handleKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key === 'Escape') {
      reset()
      event.currentTarget.blur()
      return
    }
    if (event.key !== 'Enter' || draft === null) {
      return
    }
    const target = toAddressUrl(draft)
    if (!target) {
      setInvalid(true)
      return
    }
    reset()
    event.currentTarget.blur()
    onNavigate(target)
  }

  const shownSecurity = draft === null ? security : undefined

  return (
    <div className="relative min-w-0 flex-1">
      {shownSecurity && <PreviewSecurityIndicator security={shownSecurity} className="absolute inset-y-0 left-2" />}
      <Input
        inputSize="sm"
        variant="filled"
        state="error"
        aria-label={t`Address`}
        placeholder={t`Enter an address`}
        autoFocus={autoFocus}
        aria-invalid={invalid}
        spellCheck={false}
        autoCapitalize="off"
        autoCorrect="off"
        value={draft ?? url}
        onChange={(event) => {
          setDraft(event.target.value)
          setInvalid(false)
        }}
        onMouseDown={(event) => {
          selectOnMouseUpRef.current = document.activeElement !== event.currentTarget
        }}
        onMouseUp={(event) => {
          if (selectOnMouseUpRef.current) {
            event.preventDefault()
            selectOnMouseUpRef.current = false
          }
        }}
        onFocus={(event) => event.currentTarget.select()}
        onBlur={reset}
        onKeyDown={handleKeyDown}
        className={shownSecurity && 'pl-7'}
      />
    </div>
  )
}
