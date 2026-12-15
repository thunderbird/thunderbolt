/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { Button } from '@/components/ui/button'
import { useCopyToClipboard } from '@/hooks/use-copy-to-clipboard'
import { messageExcerpt } from '@/lib/message-utils'
import { cn } from '@/lib/utils'
import { useLingui } from '@lingui/react/macro'
import { Check, Copy } from 'lucide-react'

type CopyMessageButtonProps = {
  text: string
  className?: string
}

/**
 * A button that copies the given text to the clipboard.
 * Shows a checkmark icon for 2 seconds after a successful copy.
 */
export const CopyMessageButton = ({ text, className }: CopyMessageButtonProps) => {
  const { t } = useLingui()
  const { copy, isCopied } = useCopyToClipboard()
  const excerpt = messageExcerpt(text)

  return (
    <Button
      variant="ghost"
      size="icon"
      className={cn('size-8 rounded-lg', className)}
      title={t`Copy message`}
      aria-label={excerpt ? t`Copy message: ${excerpt}` : t`Copy message`}
      onClick={() => copy(text)}
    >
      {isCopied ? (
        <Check className="size-4 text-muted-foreground animate-[fadeOut_2s_ease-in-out]" />
      ) : (
        <Copy className="size-4 text-muted-foreground" />
      )}
    </Button>
  )
}
