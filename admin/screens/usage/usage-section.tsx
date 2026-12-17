/* UNLICENSED — license TBD. This file is not licensed under MPL-2.0.
 * All rights reserved. See admin/LICENSE.
 * Enterprise support and licensing: contact info@thunderbolt.io. */

import type { ReactNode } from 'react'
import { cn } from '@/lib/utils'

type UsageSectionProps = {
  title: ReactNode
  description?: ReactNode
  action?: ReactNode
  className?: string
  children: ReactNode
}

/** A card holding one part of the usage screen, with its heading. */
export const UsageSection = ({ title, description, action, className, children }: UsageSectionProps) => (
  <section className={cn('flex min-w-0 flex-col gap-3 rounded-xl border border-border p-4', className)}>
    <div className="flex flex-wrap items-start justify-between gap-2">
      <div className="flex min-w-0 flex-col">
        <h2 className="font-medium">{title}</h2>
        {description && <p className="text-[length:var(--font-size-sm)] text-muted-foreground">{description}</p>}
      </div>
      {action}
    </div>
    {children}
  </section>
)
