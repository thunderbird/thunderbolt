/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { cn } from '@/lib/utils'

type ProgressProps = {
  /** Percent done, 0 to 100, or null while the total isn't known. */
  value: number | null
  /** What is in progress, for assistive technology. */
  label: string
  className?: string
  /** Classes for the filled part, to recolor it (a warning, say). */
  indicatorClassName?: string
}

/** A progress bar. Without a value it shows an indeterminate pulse. */
export const Progress = ({ value, label, className, indicatorClassName }: ProgressProps) => (
  <div
    role="progressbar"
    aria-label={label}
    aria-valuemin={0}
    aria-valuemax={100}
    aria-valuenow={value === null ? undefined : Math.round(value)}
    className={cn('h-2 w-full overflow-hidden rounded-full bg-secondary', className)}
  >
    <div
      className={cn(
        'h-full rounded-full bg-primary transition-[width]',
        value === null && 'w-1/3 animate-pulse',
        indicatorClassName,
      )}
      style={value === null ? undefined : { width: `${Math.min(100, Math.max(0, value))}%` }}
    />
  </div>
)
