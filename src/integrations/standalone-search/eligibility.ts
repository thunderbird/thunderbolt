/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { isConnectionUsable } from '@/providers/credentials'
import { getProviderDefinition } from '@/providers/registry'
import type { ProviderConnection } from '@/providers/types'

/** The user switched, edited or reconnected the search provider while a reply was using it. */
export class SearchConnectionChangedError extends Error {}

/** Search eligibility depends on the reusable connection, independently of its models. */
export const canSupplySearch = (connection: ProviderConnection): boolean =>
  isConnectionUsable(connection) &&
  !connection.deletedAt &&
  getProviderDefinition(connection.provider).capabilities.includes('search')
