/* UNLICENSED — license TBD. This file is not licensed under MPL-2.0.
 * All rights reserved. See admin/LICENSE.
 * Enterprise support and licensing: contact info@thunderbolt.io. */

const waitlistEditPrefix = 'waitlist:'

/** The selection id that opens a waitlist request's panel on Members; member ids never carry the prefix. */
export const waitlistEditId = (requestId: string) => `${waitlistEditPrefix}${requestId}`

/** The waitlist request id a selection id opens, or null for anything else. */
export const parseWaitlistEditId = (editId: string | null) =>
  editId?.startsWith(waitlistEditPrefix) ? editId.slice(waitlistEditPrefix.length) : null
