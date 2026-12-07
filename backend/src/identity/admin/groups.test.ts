/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import type { db as DbType } from '@/db/client'
import { localGroup, user } from '@/db/schema'
import { createTestDb } from '@/test-utils/db'
import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { eq, type SQL } from 'drizzle-orm'
import { createLocalGroup, updateLocalGroup } from './groups'

type Tx = Parameters<Parameters<typeof DbType.transaction>[0]>[0]

describe('updateLocalGroup', () => {
  let db: typeof DbType
  let cleanup: () => Promise<void>
  const actorId = 'admin-user'

  beforeEach(async () => {
    ;({ db, cleanup } = await createTestDb())
    await db.insert(user).values({ id: actorId, name: 'Admin', email: 'admin@corp.com', emailVerified: true })
  })

  afterEach(async () => {
    await cleanup()
  })

  it('writes only the field it was given, so a concurrent edit of the other one survives', async () => {
    const group = await createLocalGroup(db, { name: 'Finance', description: 'Money', actorId })
    // A description edit lands after this rename has read the group and before it writes.
    const racing = Object.create(db, {
      transaction: {
        value: async <T>(run: (tx: Tx) => Promise<T>) =>
          db.transaction((tx) =>
            run(
              new Proxy(tx, {
                get: (target, key, receiver) =>
                  key !== 'update'
                    ? Reflect.get(target, key, receiver)
                    : () => ({
                        set: (values: Record<string, unknown>) => ({
                          where: (condition: SQL) => ({
                            returning: async () => {
                              await target.update(localGroup).set({ description: 'Treasury' }).where(condition)
                              return target.update(localGroup).set(values).where(condition).returning()
                            },
                          }),
                        }),
                      }),
              }),
            ),
          ),
      },
    }) as typeof db

    await updateLocalGroup(racing, { groupId: group.id, name: 'Treasury team', actorId })

    const [stored] = await db.select().from(localGroup).where(eq(localGroup.id, group.id))
    expect(stored).toMatchObject({ name: 'Treasury team', description: 'Treasury' })
  })
})
