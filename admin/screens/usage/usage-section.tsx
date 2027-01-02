/* UNLICENSED — license TBD. This file is not licensed under MPL-2.0.
 * All rights reserved. See admin/LICENSE.
 * Enterprise support and licensing: contact info@thunderbolt.io. */

import type { ReactNode } from 'react'
import { cn } from '@/lib/utils'

type UsageSectionProps = {
  title: ReactNode
  description?: ReactNode
  action?: ReactNode
  /** Content above the heading, such as the totals the section's chart breaks down. */
  lead?: ReactNode
  className?: string
  children: ReactNode
}

/** A card holding one part of the usage screen, with its heading; the description sits on the heading's line. */
export const UsageSection = ({ title, description, action, lead, className, children }: UsageSectionProps) => (
  <section className={cn('flex min-w-0 flex-col gap-3 rounded-xl border border-border p-4 md:gap-6 md:p-6', className)}>
    {lead}
    <div className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1">
      <h2 className="font-semibold">{title}</h2>
      {description && <p className="text-[length:var(--font-size-sm)] text-muted-foreground">{description}</p>}
      {action}
    </div>
    {children}
  </section>
)
