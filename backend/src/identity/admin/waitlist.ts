/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import type { Auth } from '@/auth/auth'
import type { db as DbType, QueryableDatabase } from '@/db/client'
import { orgMembership, user, waitlist } from '@/db/schema'
import { didSignInSendFail } from '@/auth/sign-in-send-failure'
import type { AppLocale } from '@shared/i18n/locales'
import { sendApprovedMagicLinkEmail } from '@/waitlist/routes'
import { and, desc, eq, ilike, notExists } from 'drizzle-orm'
import { APIError } from 'better-auth'
import { insertAuditEvent } from '../audit/write'
import { getCurrentOrganizationId } from '../current-organization'
import { escapeLike } from './escape-like'
import { beforeTimestampCursor, exactTimestamp, type Page, toPage } from './pagination'

export type WaitlistRequestView = {
  id: string
  email: string
  status: (typeof waitlist.$inferSelect)['status']
  createdAt: Date
}

/** A waitlist row as an admin sees it. */
export const toWaitlistRequestView = (row: typeof waitlist.$inferSelect): WaitlistRequestView => ({
  id: row.id,
  email: row.email,
  status: row.status,
  createdAt: row.createdAt,
})

/** Pending requests whose address isn't already a member, newest first, one page at a time. */
export const listWaitlistRequests = async (
  database: QueryableDatabase,
  { q, after, limit }: { q?: string; after?: [string, string]; limit: number },
): Promise<Page<WaitlistRequestView>> => {
  const alreadyMember = database
    .select({ one: orgMembership.userId })
    .from(orgMembership)
    .innerJoin(user, eq(user.id, orgMembership.userId))
    .where(and(eq(orgMembership.orgId, getCurrentOrganizationId()), eq(user.email, waitlist.email)))
  const rows = await database
    .select({ entry: waitlist, cursorAt: exactTimestamp(waitlist.createdAt) })
    .from(waitlist)
    .where(
      and(
        eq(waitlist.status, 'pending'),
        notExists(alreadyMember),
        q ? ilike(waitlist.email, `%${escapeLike(q)}%`) : undefined,
        after ? beforeTimestampCursor(waitlist.createdAt, waitlist.id, after) : undefined,
      ),
    )
    .orderBy(desc(waitlist.createdAt), desc(waitlist.id))
    .limit(limit + 1)
  const page = toPage(rows, limit, (row) => [row.cursorAt, row.entry.id])
  return { items: page.items.map((row) => toWaitlistRequestView(row.entry)), nextCursor: page.nextCursor }
}

const notPending = () =>
  new APIError('CONFLICT', { message: 'The request is no longer pending', code: 'WAITLIST_REQUEST_NOT_PENDING' })

/**
 * Approve a pending request and email the person a sign-in code. Approving an approved request
 * changes nothing and sends nothing; a removed one is refused with 409 `WAITLIST_REQUEST_NOT_PENDING`. The email goes out after the commit, since the code's sender
 * re-reads the status on its own connection. A failed send leaves the approval in place and throws
 * `WAITLIST_APPROVAL_EMAIL_FAILED`, so the admin knows to tell the person to sign in themselves.
 */
export const approveWaitlistRequest = async (
  database: typeof DbType,
  auth: Auth,
  { id, actorId, locale }: { id: string; actorId: string; locale: AppLocale },
): Promise<WaitlistRequestView> => {
  const approved = await database.transaction(async (tx) => {
    const [row] = await tx
      .update(waitlist)
      .set({ status: 'approved' })
      .where(and(eq(waitlist.id, id), eq(waitlist.status, 'pending')))
      .returning()
    if (!row) {
      return null
    }
    await insertAuditEvent(tx, {
      action: 'waitlist.approved',
      outcome: 'success',
      actor: { type: 'user', id: actorId },
      target: { type: 'waitlist_request', id },
      changes: { status: { from: 'pending', to: 'approved' } },
    })
    return row
  })

  if (!approved) {
    const [existing] = await database.select().from(waitlist).where(eq(waitlist.id, id))
    if (!existing) {
      throw new APIError('NOT_FOUND', {
        message: 'Waitlist request not found',
        code: 'WAITLIST_REQUEST_NOT_FOUND',
      })
    }
    if (existing.status === 'removed') {
      throw notPending()
    }
    return toWaitlistRequestView(existing)
  }

  if (await didSignInSendFail(() => sendApprovedMagicLinkEmail(auth, approved.email, locale))) {
    throw new APIError('BAD_GATEWAY', {
      message: 'The request was approved, but the email could not be sent',
      code: 'WAITLIST_APPROVAL_EMAIL_FAILED',
    })
  }
  return toWaitlistRequestView(approved)
}

/**
 * Take a pending request off the list. The row stays, marked removed, so the audit trail keeps its
 * target. A request that is no longer pending is refused with 409 `WAITLIST_REQUEST_NOT_PENDING`.
 */
export const removeWaitlistRequest = async (
  database: typeof DbType,
  { id, actorId }: { id: string; actorId: string },
): Promise<void> => {
  await database.transaction(async (tx) => {
    const [row] = await tx
      .update(waitlist)
      .set({ status: 'removed' })
      .where(and(eq(waitlist.id, id), eq(waitlist.status, 'pending')))
      .returning()
    if (row) {
      await insertAuditEvent(tx, {
        action: 'waitlist.removed',
        outcome: 'success',
        actor: { type: 'user', id: actorId },
        target: { type: 'waitlist_request', id },
        changes: { status: { from: 'pending', to: 'removed' } },
      })
      return
    }
    const [existing] = await tx.select({ id: waitlist.id }).from(waitlist).where(eq(waitlist.id, id))
    if (!existing) {
      throw new APIError('NOT_FOUND', {
        message: 'Waitlist request not found',
        code: 'WAITLIST_REQUEST_NOT_FOUND',
      })
    }
    throw notPending()
  })
}
