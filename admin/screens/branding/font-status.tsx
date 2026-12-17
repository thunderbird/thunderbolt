/* UNLICENSED — license TBD. This file is not licensed under MPL-2.0.
 * All rights reserved. See admin/LICENSE.
 * Enterprise support and licensing: contact info@thunderbolt.io. */

import { msg } from '@lingui/core/macro'
import { useLingui } from '@lingui/react/macro'
import { AlertCircle, Loader2, RefreshCw } from 'lucide-react'
import { cn } from '@/lib/utils'
import type { FontDownloadStatus } from '@shared/admin-api'

export type { FontDownloadStatus }

const statuses = {
  pending: {
    label: msg`Downloading`,
    Icon: Loader2,
    className: 'text-muted-foreground',
    iconClassName: 'animate-spin',
  },
  failed: { label: msg`Failed`, Icon: AlertCircle, className: 'text-destructive', iconClassName: '' },
  retrying: {
    label: msg`Retrying`,
    Icon: RefreshCw,
    className: 'text-muted-foreground',
    iconClassName: 'animate-spin',
  },
} as const

/** Where a font's Google Fonts download stands, beside its field's label. */
export const FontStatus = ({ status }: { status: FontDownloadStatus }) => {
  const { i18n } = useLingui()
  const { label, Icon, className, iconClassName } = statuses[status]

  return (
    <span role="status" className={cn('inline-flex items-center gap-1 text-[length:var(--font-size-xs)]', className)}>
      <Icon className={cn('size-3.5', iconClassName)} aria-hidden />
      {i18n._(label)}
    </span>
  )
}
