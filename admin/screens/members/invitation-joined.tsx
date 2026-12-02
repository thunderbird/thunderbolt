/* UNLICENSED — license TBD. This file is not licensed under MPL-2.0.
 * All rights reserved. See admin/LICENSE.
 * Enterprise support and licensing: contact info@thunderbolt.io. */

import { Trans } from '@lingui/react/macro'
import type { Invitation } from '@shared/admin-api'

/** Who joined while an invitation was pending, and through which connection. */
export const InvitationJoined = ({ joined }: { joined: NonNullable<Invitation['joined']> }) => {
  const who = joined.name || joined.email
  const connection = joined.connection?.name
  return connection ? (
    <Trans>
      {who} joined through {connection}.
    </Trans>
  ) : (
    <Trans>{who} joined.</Trans>
  )
}
