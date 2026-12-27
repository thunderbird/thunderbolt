/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { useLingui } from '@lingui/react/macro'
import { Info } from 'lucide-react'
import type { ReactNode } from 'react'
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip'

/** The info icon beside a form label, whose tooltip holds the field's help text. */
export const LabelTooltip = ({ children }: { children: ReactNode }) => {
  const { t } = useLingui()
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <button type="button" aria-label={t`What is this for?`} className="text-muted-foreground hover:text-foreground">
          <Info size={14} strokeWidth={1.75} />
        </button>
      </TooltipTrigger>
      <TooltipContent side="right" className="max-w-[202px]">
        {children}
      </TooltipContent>
    </Tooltip>
  )
}
