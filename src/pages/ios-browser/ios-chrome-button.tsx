/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import type { ComponentProps } from 'react'
import { BrowserToolbarButton } from '@/content-view/browser-toolbar-button'
import { cn } from '@/lib/utils'

/** A round, finger-sized browser control for the iOS chrome. */
export const IosChromeButton = ({ className, ...props }: ComponentProps<typeof BrowserToolbarButton>) => (
  <BrowserToolbarButton className={cn('size-11 rounded-full', className)} {...props} />
)
