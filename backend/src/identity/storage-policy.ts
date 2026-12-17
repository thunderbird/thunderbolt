/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import type { QueryableDatabase } from '@/db/client'
import { organization } from '@/db/schema'
import { eq } from 'drizzle-orm'
import { getCurrentOrganizationId } from './current-organization'

/** Resolve the deployment's organization before the client opens its database. */
export const readStoragePolicy = async (database: QueryableDatabase) => {
  const [policy] = await database
    .select({ cloudStorage: organization.cloudStorage })
    .from(organization)
    .where(eq(organization.id, getCurrentOrganizationId()))
  if (!policy) {
    throw new Error('Organization not initialized')
  }
  return policy
}
