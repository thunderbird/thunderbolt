/* UNLICENSED — license TBD. This file is not licensed under MPL-2.0.
 * All rights reserved. See admin/LICENSE.
 * Enterprise support and licensing: contact info@thunderbolt.io. */

import type { ModelsListRow } from '@/settings/models/models-list'
import type { OrgModel } from '@shared/org-models'

/**
 * An org model as a row of the shared Models list, with no device fields: the page passes its own
 * icon and subtitle. Org models are never confidential and never built in.
 */
export const toModelsListRow = (model: OrgModel): ModelsListRow => ({
  id: model.id,
  name: model.name,
  model: model.model,
  // The list compares `enabled === 1`, as the device rows store it.
  enabled: model.enabled ? 1 : 0,
  isSystem: 0,
  isConfidential: 0,
})
