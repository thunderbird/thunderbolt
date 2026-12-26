/* UNLICENSED — license TBD. This file is not licensed under MPL-2.0.
 * All rights reserved. See admin/LICENSE.
 * Enterprise support and licensing: contact info@thunderbolt.io. */

import { useLingui } from '@lingui/react/macro'
import { cn } from '@/lib/utils'
import { getAdminErrorMessage } from '../api/error-messages'

type InlineErrorProps = {
  error: unknown
  /** Already-translated text shown instead of the error's message, for a problem caught before any request. */
  message?: string
  className?: string
}

/**
 * A failed admin request's message, where the action was taken. Renders nothing without an error.
 * A block `span`, so it also fits inside a dialog description.
 */
export const InlineError = ({ error, message, className }: InlineErrorProps) => {
  const { i18n } = useLingui()
  if (!error && !message) {
    return null
  }
  return (
    <span role="alert" className={cn('block text-[length:var(--font-size-sm)] text-destructive', className)}>
      {message ?? i18n._(getAdminErrorMessage(error))}
    </span>
  )
}
