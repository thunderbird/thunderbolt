/* UNLICENSED — license TBD. This file is not licensed under MPL-2.0.
 * All rights reserved. See admin/LICENSE.
 * Enterprise support and licensing: contact info@thunderbolt.io. */

import { msg } from '@lingui/core/macro'
import type { MessageDescriptor } from '@lingui/core'
import type { InvitationHoldReason } from '@shared/admin-api'

/** Why an invitation waits in review, in plain words for the admin deciding on it. */
export const invitationHoldReasonLabels: Record<InvitationHoldReason, MessageDescriptor> = {
  email_unverified: msg`Their identity provider didn't confirm they own this address.`,
  domain_claimed_elsewhere: msg`Another sign-in connection claims this address's domain.`,
  domain_unclaimed: msg`The connection they came through doesn't claim this address's domain.`,
}
