/* UNLICENSED — license TBD. This file is not licensed under MPL-2.0.
 * All rights reserved. See admin/LICENSE.
 * Enterprise support and licensing: contact info@thunderbolt.io. */

import type { MessageDescriptor } from '@lingui/core'
import { msg } from '@lingui/core/macro'
import type { OrgModelVisibility } from '@shared/org-models'

/** Display names of the model visibilities; resolve with `i18n._`. */
export const orgModelVisibilityLabels: Record<OrgModelVisibility, MessageDescriptor> = {
  everyone: msg`Everyone`,
  members: msg`Members only`,
}
