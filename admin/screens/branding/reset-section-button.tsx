/* UNLICENSED — license TBD. This file is not licensed under MPL-2.0.
 * All rights reserved. See admin/LICENSE.
 * Enterprise support and licensing: contact info@thunderbolt.io. */

import { Trans } from '@lingui/react/macro'
import { RotateCcw } from 'lucide-react'
import { Button } from '@/components/ui/button'

/** A section header's reset, which returns the section's values to their defaults. */
export const ResetSectionButton = ({ onClick }: { onClick?: () => void }) => (
  <Button variant="ghost" size="sm" onClick={onClick} className="text-muted-foreground">
    <RotateCcw />
    <Trans>Reset</Trans>
  </Button>
)
