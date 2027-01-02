/* UNLICENSED — license TBD. This file is not licensed under MPL-2.0.
 * All rights reserved. See admin/LICENSE.
 * Enterprise support and licensing: contact info@thunderbolt.io. */

import { Trans } from '@lingui/react/macro'
import { Button } from '@/components/ui/button'
import { InlineError } from '../../components/inline-error'

/** A read that failed, and a way to try it again. */
export const UsageQueryError = ({ error, onRetry }: { error: unknown; onRetry: () => void }) => (
  <div className="flex flex-wrap items-center gap-2">
    <InlineError error={error} />
    <Button size="sm" variant="outline" onClick={onRetry}>
      <Trans>Try again</Trans>
    </Button>
  </div>
)
