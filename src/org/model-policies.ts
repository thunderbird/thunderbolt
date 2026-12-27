/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { getOrgPolicies, useOrgPolicies } from '@/dal/org-policies'
import type { AnyDrizzleDatabase } from '@/db/database-interface'

/**
 * Whether the member may add their own models: the org's `personal_models_allowed` policy. It hides
 * the ways to add one only; models the member already has stay listed and usable, and the server
 * refuses nothing by it.
 */
export const usePersonalModelsAllowed = (): boolean => useOrgPolicies().personal_models_allowed

/** {@link usePersonalModelsAllowed}, read once, for a handler that may run before the live read has loaded. */
export const loadPersonalModelsAllowed = async (db: AnyDrizzleDatabase) =>
  (await getOrgPolicies(db)).personal_models_allowed
