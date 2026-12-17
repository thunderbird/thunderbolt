/* UNLICENSED — license TBD. This file is not licensed under MPL-2.0.
 * All rights reserved. See admin/LICENSE.
 * Enterprise support and licensing: contact info@thunderbolt.io. */

import type { MessageDescriptor } from '@lingui/core'
import { msg } from '@lingui/core/macro'
import type { OrgAgentCategory } from '@shared/org-agents'

/** Display names of the agent categories; resolve with `i18n._`. */
export const orgAgentCategoryLabels: Record<OrgAgentCategory, MessageDescriptor> = {
  sealed: msg`Sealed`,
  extensible: msg`Extensible`,
}
