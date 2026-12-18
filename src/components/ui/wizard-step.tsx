/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import type { ReactNode } from 'react'
import { BackButton } from '@/components/ui/back-button'
import { cn } from '@/lib/utils'

export type WizardStepLayout = 'wizard' | 'inline'

type WizardStepProps = {
  title?: ReactNode
  description?: ReactNode
  icon?: ReactNode
  children?: ReactNode
  actions?: ReactNode
  onBack?: () => void
  backDisabled?: boolean
  layout?: WizardStepLayout
}

/** Shared step anatomy, with a scrolling body and a stable footer inside a wizard. */
export const WizardStep = ({
  title,
  description,
  icon,
  children,
  actions,
  onBack,
  backDisabled,
  layout = 'wizard',
}: WizardStepProps) => {
  const wizard = layout === 'wizard'
  return (
    <div className={cn('flex w-full flex-col', wizard && 'min-h-0 flex-1')}>
      <div className={cn('flex flex-col', wizard && 'min-h-0 flex-1 overflow-y-auto px-6 py-4')}>
        <div className="flex flex-1 flex-col justify-center gap-6">
          {(title || icon) && (
            <div className="space-y-3 text-center">
              {icon && <div className="mb-4 flex justify-center">{icon}</div>}
              {title && <h2 className="font-heading text-2xl font-normal tracking-tight">{title}</h2>}
              {description && <p className="text-balance text-sm text-muted-foreground">{description}</p>}
            </div>
          )}
          {children}
        </div>
      </div>
      {(wizard || actions || onBack) && (
        <div className={cn('flex shrink-0 items-center justify-between gap-3', wizard ? 'px-6 pb-6 pt-3' : 'pt-5')}>
          {onBack && <BackButton onClick={onBack} disabled={backDisabled} />}
          <div
            className={cn(
              'ml-auto flex gap-2',
              wizard ? 'min-h-[var(--touch-height-default)] flex-wrap justify-end' : 'w-full flex-col',
            )}
          >
            {actions}
          </div>
        </div>
      )}
    </div>
  )
}
