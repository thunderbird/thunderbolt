/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import type { db as DbType } from '@/db/client'
import { resultRows } from '@/db/result-rows'
import { organization } from '@/db/schema'
import { sql } from 'drizzle-orm'
import { insertAuditEvent } from './audit/write'
import { implicitOrganizationId } from './current-organization'
import { envSsoProviderId } from './sso-connections'

/**
 * Create the implicit organization if it doesn't exist yet and, in the same transaction, give
 * non-anonymous users without one an active membership. Runs at boot, after migrations.
 *
 * The boot that creates the organization admits every such user. Later boots admit only those with
 * a session, which an older release created during a rolling deploy or rollback: a sign-in this
 * release refused also leaves a user row, but never a session. Idempotent and set-based. Each new
 * membership records how the user most likely got in: an SSO account, an approved waitlist row, or
 * neither (accounts that predate the waitlist).
 */
export const ensureImplicitOrganization = async (database: Pick<typeof DbType, 'transaction'>) =>
  database.transaction(async (tx) => {
    const created = await tx
      .insert(organization)
      .values({ id: implicitOrganizationId, name: 'Default', slug: implicitOrganizationId })
      .onConflictDoNothing()
      .returning()
    const admittedByOlderRelease =
      created.length > 0 ? sql`` : sql`and exists (select 1 from session s where s.user_id = u.id)`

    // One statement: the memberships this boot admits feed their sources directly, so the work
    // never travels through bound parameters however many users there are.
    const sources = resultRows<{ id: string }>(
      await tx.execute(sql`
      with admitted as (
        insert into org_membership (id, org_id, user_id)
        select gen_random_uuid()::text, ${implicitOrganizationId}, u.id
        from "user" u
        where u.is_anonymous = false ${admittedByOlderRelease}
        on conflict (org_id, user_id) do nothing
        returning id, org_id, user_id
      )
      insert into membership_source (id, org_id, membership_id, kind, ref)
      select
        gen_random_uuid()::text,
        m.org_id,
        m.id,
        case
          when exists (select 1 from account a where a.user_id = m.user_id and a.provider_id = ${envSsoProviderId})
            then 'sso'
          when w.id is not null then 'waitlist'
          else 'open'
        end,
        case
          when exists (select 1 from account a where a.user_id = m.user_id and a.provider_id = ${envSsoProviderId})
            then null
          else w.id
        end
      from admitted m
      join "user" u on u.id = m.user_id
      left join waitlist w on w.email = u.email and w.status = 'approved'
      returning id
    `),
    )
    if (sources.length > 0) {
      await insertAuditEvent(tx, {
        action: 'member.admitted',
        outcome: 'success',
        actor: { type: 'system' },
        target: { type: 'organization', id: implicitOrganizationId },
        metadata: { backfilled: sources.length },
      })
    }
    return { organizationCreated: created.length > 0 }
  })
