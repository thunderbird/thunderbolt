/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { useLingui } from '@lingui/react/macro'
import { cn } from '@/lib/utils'
import { Lock, TriangleAlert } from 'lucide-react'
import type { PreviewSecurity } from './preview-tabs'

type PreviewSecurityIndicatorProps = {
  security: PreviewSecurity
  className?: string
}

/** A lock for a secure connection, a warning for one that isn't (plain http, mixed content, a bad certificate). */
export const PreviewSecurityIndicator = ({ security, className }: PreviewSecurityIndicatorProps) => {
  const { t } = useLingui()
  const label = security === 'secure' ? t`Connection is secure` : t`Connection is not secure`
  const Icon = security === 'secure' ? Lock : TriangleAlert

  return (
    <span
      role="img"
      aria-label={label}
      title={label}
      className={cn('flex items-center', security === 'secure' ? 'text-muted-foreground' : 'text-warning', className)}
    >
      <Icon className="size-3.5" />
    </span>
  )
}
