/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { Trans } from '@lingui/react/macro'
import { ArrowRight } from 'lucide-react'
import { useId } from 'react'
import { ProviderBrandLogo } from '@/components/provider-brand-logo'
import { Button } from '@/components/ui/button'
import { useAppName } from '@/lib/branding-selectors'

/** A direct path into provider setup, available before and after joining the waitlist. */
export const OwnAiOption = ({ onChoose, disabled }: { onChoose: () => void; disabled: boolean }) => {
  const appName = useAppName()
  const labelId = useId()
  const descriptionId = useId()

  return (
    <Button
      type="button"
      variant="ghost"
      aria-labelledby={labelId}
      aria-describedby={descriptionId}
      className="@container h-auto w-full gap-3 rounded-xl border py-3 text-start whitespace-normal md:has-[>svg]:px-4"
      onClick={onChoose}
      disabled={disabled}
    >
      <span aria-hidden="true" className="flex shrink-0 -space-x-2">
        {(['openrouter', 'tinfoil'] as const).map((provider) => (
          <span key={provider} className="grid size-8 place-items-center rounded-full border bg-card">
            <ProviderBrandLogo provider={provider} className="size-4" />
          </span>
        ))}
      </span>
      <span className="min-w-0 flex-1">
        <span id={labelId} className="block">
          <Trans>Use my own provider</Trans>
        </span>
        <span
          id={descriptionId}
          className="mt-0.5 block text-[length:var(--font-size-sm)] font-normal text-balance text-muted-foreground"
        >
          <Trans>No {appName} account needed</Trans>
        </span>
      </span>
      <ArrowRight className="size-4 text-muted-foreground @max-[19rem]:hidden rtl:rotate-180" aria-hidden="true" />
    </Button>
  )
}
