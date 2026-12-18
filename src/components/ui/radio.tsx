/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import type { ComponentProps } from 'react'

import { cn } from '@/lib/utils'

/**
 * A native radio drawn in the brand style: a gradient disc with a centre dot when checked. Group radios by
 * `name` inside an element with `role="radiogroup"`; forced-colors mode falls back to the system control.
 */
export const Radio = ({ className, checked, ...props }: Omit<ComponentProps<'input'>, 'type'>) => (
  <span className={cn('relative size-4 shrink-0', className)}>
    <input
      type="radio"
      checked={checked}
      className="m-0 block size-4 cursor-pointer appearance-none rounded-full border border-border-strong bg-background checked:border-transparent checked:bg-brand checked:bg-origin-border checked:[background-image:var(--gradient-brand)] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring disabled:cursor-not-allowed forced-colors:appearance-auto"
      {...props}
    />
    {checked && (
      <span
        aria-hidden="true"
        className="pointer-events-none absolute left-1/2 top-1/2 size-1.5 -translate-x-1/2 -translate-y-1/2 rounded-full bg-brand-foreground forced-colors:hidden"
      />
    )}
  </span>
)
