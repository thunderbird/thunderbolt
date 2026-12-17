/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import type { Auth } from '@/auth/auth'
import type { db as DbType } from '@/db/client'
import { organization } from '@/db/schema'
import { and, eq, ne } from 'drizzle-orm'
import { t } from 'elysia'
import { createAdminRoutes } from '../admin-macro'
import { insertAuditEvent } from '../audit/write'
import { getCurrentOrganizationId } from '../current-organization'
import { readStoragePolicy } from '../storage-policy'

/** Storage changes apply at the next database open, never halfway through a sync. */
export const createStorageAdminRoutes = (auth: Auth, database: typeof DbType) =>
  createAdminRoutes('storage-admin-routes', auth, database)
    .get('/admin/storage', () => readStoragePolicy(database))
    .put(
      '/admin/storage',
      ({ body: { cloudStorage }, user }) =>
        database.transaction(async (tx) => {
          const id = getCurrentOrganizationId()
          const changed = await tx
            .update(organization)
            .set({ cloudStorage })
            .where(and(eq(organization.id, id), ne(organization.cloudStorage, cloudStorage)))
            .returning()
          if (changed.length) {
            await insertAuditEvent(tx, {
              action: 'organization.storage_changed',
              outcome: 'success',
              actor: { type: 'user', id: user.id },
              target: { type: 'organization', id },
              changes: { cloudStorage: { from: !cloudStorage, to: cloudStorage } },
            })
          }
          return readStoragePolicy(tx)
        }),
      { body: t.Object({ cloudStorage: t.Boolean() }) },
    )
