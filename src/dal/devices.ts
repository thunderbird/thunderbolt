/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { and, desc, eq, inArray, isNull, or } from 'drizzle-orm'
import type { AnyDrizzleDatabase } from '@/db/database-interface'
import { devicesTable } from '@/db/tables'
import type { DrizzleQueryWithPromise } from '@/types'

export type Device = {
  id: string
  userId: string
  name: string
  trusted: number | null
  approvalPending: number | null
  publicKey: string | null
  mlkemPublicKey: string | null
  lastSeen: string | null
  createdAt: string | null
  revokedAt: string | null
  deviceType: 'normal' | 'bridge' | 'cli' | null
  nodeId: string | null
  nodeIdAttestedAt: string | null
}

/**
 * Gets a single device by id from the local DB (synced via PowerSync).
 */
export const getDevice = (db: AnyDrizzleDatabase, deviceId: string) => {
  const query = db.select().from(devicesTable).where(eq(devicesTable.id, deviceId))
  return query as typeof query & DrizzleQueryWithPromise<Device>
}

/**
 * Gets all devices for the current user from the local DB (synced via PowerSync).
 */
export const getAllDevices = (db: AnyDrizzleDatabase) => {
  const query = db.select().from(devicesTable).orderBy(desc(devicesTable.lastSeen))
  return query as typeof query & DrizzleQueryWithPromise<Device>
}

/** Gets untrusted, non-revoked app and CLI devices awaiting approval. */
export const getPendingDevices = (db: AnyDrizzleDatabase) => {
  const query = db
    .select()
    .from(devicesTable)
    .where(
      and(
        eq(devicesTable.trusted, 0),
        eq(devicesTable.approvalPending, 1),
        isNull(devicesTable.revokedAt),
        or(isNull(devicesTable.deviceType), inArray(devicesTable.deviceType, ['normal', 'cli'])),
      ),
    )
    .orderBy(desc(devicesTable.createdAt))
  return query as typeof query & DrizzleQueryWithPromise<Device>
}
