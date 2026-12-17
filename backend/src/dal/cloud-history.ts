/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import type { QueryableDatabase } from '@/db/client'
import { resultRows } from '@/db/result-rows'
import { cloudHistoryPageSize, type CloudHistoryPage } from '@shared/cloud-history'
import { sql } from 'drizzle-orm'

/** Match the client's UUIDv7 activity order, using only the caller's live rows. */
export const getCloudHistory = async (
  database: QueryableDatabase,
  userId: string,
  page: number,
): Promise<CloudHistoryPage> => {
  const rows = resultRows<CloudHistoryPage['items'][number] & { total: number }>(
    await database.execute(sql`
    select t.id, greatest(t.id, m.latest) as "lastActivityId", count(*) over ()::int as total
    from powersync.chat_threads t
    left join (
      select chat_thread_id, max(id) as latest from powersync.chat_messages
      where user_id = ${userId} and deleted_at is null group by chat_thread_id
    ) m on m.chat_thread_id = t.id
    where t.user_id = ${userId} and t.deleted_at is null
    order by "lastActivityId" desc, t.id desc
    limit ${cloudHistoryPageSize} offset ${page * cloudHistoryPageSize}
  `),
  )
  // An older page can disappear between requests. No row carries the window count in that case.
  if (page > 0 && rows.length === 0) {
    const [count] = resultRows<{ total: number }>(
      await database.execute(sql`
        select count(*)::int as total from powersync.chat_threads
        where user_id = ${userId} and deleted_at is null
      `),
    )
    return { items: [], total: count.total }
  }
  return { items: rows.map(({ id, lastActivityId }) => ({ id, lastActivityId })), total: rows[0]?.total ?? 0 }
}
