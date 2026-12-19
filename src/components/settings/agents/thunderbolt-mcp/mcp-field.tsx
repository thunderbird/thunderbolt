/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { Check, Copy } from 'lucide-react'
import type { ReactNode } from 'react'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { useCopyToClipboard } from '@/hooks/use-copy-to-clipboard'

type McpFieldProps = {
  id: string
  label: string
  /** Shown in the input. */
  value: string
  /** Put on the clipboard instead of `value` when the shown value is masked. */
  copyValue?: string
  copyLabel: string
  /** Extra buttons placed before the copy button, such as a reveal toggle. */
  actions?: ReactNode
}

/** A labelled, disabled input with a copy button beside it. */
export const McpField = ({ id, label, value, copyValue = value, copyLabel, actions }: McpFieldProps) => {
  const { copy, isCopied } = useCopyToClipboard()
  return (
    <div className="grid grid-cols-1 gap-2">
      <Label htmlFor={id}>{label}</Label>
      <div className="flex items-center gap-2">
        <Input id={id} disabled value={value} className="min-w-0 flex-1 font-mono" />
        {actions}
        <Button type="button" variant="outline" size="icon" aria-label={copyLabel} onClick={() => void copy(copyValue)}>
          {isCopied ? <Check className="size-4 text-success" /> : <Copy className="size-4" />}
        </Button>
      </div>
    </div>
  )
}
