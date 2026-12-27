/* UNLICENSED — license TBD. This file is not licensed under MPL-2.0.
 * All rights reserved. See admin/LICENSE.
 * Enterprise support and licensing: contact info@thunderbolt.io. */

import { Trans, useLingui } from '@lingui/react/macro'
import { RotateCw, TriangleAlert } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { EmptyState } from '@/components/ui/empty-state'
import { getAdminErrorMessage } from '../api/error-messages'

type ListErrorStateProps = {
  error: unknown
  onRetry: () => void
}

/** A list whose first page failed to load: what went wrong, and a way to try again. */
export const ListErrorState = ({ error, onRetry }: ListErrorStateProps) => {
  const { t, i18n } = useLingui()
  return (
    <div role="alert">
      <EmptyState
        icon={TriangleAlert}
        title={t`Couldn't load this list`}
        description={i18n._(getAdminErrorMessage(error))}
        action={
          <Button size="sm" variant="outline" onClick={onRetry}>
            <RotateCw />
            <Trans>Try again</Trans>
          </Button>
        }
      />
    </div>
  )
}
