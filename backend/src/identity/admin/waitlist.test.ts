/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { createAuth } from '@/auth/auth'
import { auditEvent, waitlist } from '@/db/schema'
import { createTestDb } from '@/test-utils/db'
import { insertTestUsers } from '@/test-utils/identity'
import type { AppLocale } from '@shared/i18n/locales'
import { afterEach, beforeEach, describe, expect, it, mock, spyOn } from 'bun:test'
import { eq } from 'drizzle-orm'
import { approveWaitlistRequest, listWaitlistRequests, removeWaitlistRequest } from './waitlist'

describe('waitlist admin service', () => {
  let db: Awaited<ReturnType<typeof createTestDb>>['db']
  let cleanup: () => Promise<void>
  let logged: ReturnType<typeof spyOn> | undefined

  beforeEach(async () => {
    ;({ db, cleanup } = await createTestDb())
  })

  afterEach(async () => {
    logged?.mockRestore()
    logged = undefined
    await cleanup()
  })

  const addRequest = async (
    email: string,
    { status = 'pending', createdAt }: { status?: 'pending' | 'approved' | 'removed'; createdAt?: Date } = {},
  ) => {
    const id = crypto.randomUUID()
    await db.insert(waitlist).values({ id, email, status, ...(createdAt ? { createdAt } : {}) })
    return id
  }

  const listEmails = async (options: { q?: string; limit?: number } = {}) =>
    (await listWaitlistRequests(db, { limit: 50, ...options })).items.map((item) => item.email)

  describe('listWaitlistRequests', () => {
    it('returns only pending requests', async () => {
      await addRequest('pending@list.test')
      await addRequest('approved@list.test', { status: 'approved' })

      expect(await listEmails({ q: '@list.test' })).toEqual(['pending@list.test'])
    })

    it('matches part of the email, case-insensitively, and treats % and _ literally', async () => {
      await addRequest('Ada.Lovelace@search.test')
      await addRequest('100%_sure@search.test')
      await addRequest('plain@search.test')

      expect(await listEmails({ q: 'LOVEL' })).toEqual(['Ada.Lovelace@search.test'])
      expect(await listEmails({ q: '%' })).toEqual(['100%_sure@search.test'])
      expect(await listEmails({ q: '0%_s' })).toEqual(['100%_sure@search.test'])
      expect(await listEmails({ q: 'p_ain' })).toEqual([])
    })

    it('hides a request whose address already belongs to a member', async () => {
      await addRequest('member@hidden.test')
      await addRequest('outsider@hidden.test')
      const userId = crypto.randomUUID()
      await insertTestUsers(db, { id: userId, name: 'Member', email: 'member@hidden.test', emailVerified: true })

      expect(await listEmails({ q: '@hidden.test' })).toEqual(['outsider@hidden.test'])
    })

    it('lists newest first and pages across equal timestamps without skipping or repeating', async () => {
      const same = new Date('2026-01-02T00:00:00.000Z')
      await addRequest('old@page.test', { createdAt: new Date('2026-01-01T00:00:00.000Z') })
      await addRequest('same-a@page.test', { createdAt: same })
      await addRequest('same-b@page.test', { createdAt: same })
      await addRequest('new@page.test', { createdAt: new Date('2026-01-03T00:00:00.000Z') })

      const seen: string[] = []
      let after: [string, string] | undefined
      for (let pageIndex = 0; pageIndex < 4; pageIndex++) {
        const page = await listWaitlistRequests(db, { q: '@page.test', limit: 2, after })
        seen.push(...page.items.map((item) => item.email))
        if (!page.nextCursor) {
          break
        }
        const [at, id] = JSON.parse(Buffer.from(page.nextCursor, 'base64url').toString()) as [string, string]
        after = [at, id]
      }

      expect(seen[0]).toBe('new@page.test')
      expect(seen.at(-1)).toBe('old@page.test')
      expect(seen.slice(1, 3).sort()).toEqual(['same-a@page.test', 'same-b@page.test'])
      expect(new Set(seen).size).toBe(4)
    })
  })

  describe('approveWaitlistRequest', () => {
    const sendSignInEmail = mock((_params: { email: string; otp: string; verifyUrl: string; locale: AppLocale }) =>
      Promise.resolve(),
    )
    const actorId = 'actor-1'

    beforeEach(() => {
      sendSignInEmail.mockReset()
      sendSignInEmail.mockResolvedValue(undefined)
    })

    const approve = (id: string, locale: AppLocale = 'en', send = sendSignInEmail) =>
      approveWaitlistRequest(db, createAuth(db, { sendSignInEmail: send }), { id, actorId, locale })

    const approvalEvents = () => db.select().from(auditEvent).where(eq(auditEvent.action, 'waitlist.approved'))

    it('approves a pending request, writes one event and sends one email in the admin locale', async () => {
      const id = await addRequest('new@approve.test')

      const result = await approve(id, 'de')

      expect(result).toMatchObject({ id, email: 'new@approve.test', status: 'approved' })
      const [row] = await db.select().from(waitlist).where(eq(waitlist.id, id))
      expect(row.status).toBe('approved')
      expect(await approvalEvents()).toMatchObject([
        {
          outcome: 'success',
          actorType: 'user',
          actorId,
          targetType: 'waitlist_request',
          targetId: id,
          changes: { status: { from: 'pending', to: 'approved' } },
        },
      ])
      expect(sendSignInEmail).toHaveBeenCalledTimes(1)
      expect(sendSignInEmail).toHaveBeenCalledWith(expect.objectContaining({ email: 'new@approve.test', locale: 'de' }))
    })

    it('returns an approved request unchanged, without an email or an event', async () => {
      const id = await addRequest('done@approve.test', { status: 'approved' })

      expect(await approve(id)).toMatchObject({ id, status: 'approved' })

      expect(sendSignInEmail).not.toHaveBeenCalled()
      expect(await approvalEvents()).toHaveLength(0)
    })

    it('refuses a removed request with 409 WAITLIST_REQUEST_NOT_PENDING, without an email', async () => {
      const id = await addRequest('gone@approve.test', { status: 'removed' })

      await expect(approve(id)).rejects.toMatchObject({
        status: 'CONFLICT',
        body: { code: 'WAITLIST_REQUEST_NOT_PENDING' },
      })

      const [row] = await db.select().from(waitlist).where(eq(waitlist.id, id))
      expect(row.status).toBe('removed')
      expect(sendSignInEmail).not.toHaveBeenCalled()
    })

    it('answers an unknown id with 404 WAITLIST_REQUEST_NOT_FOUND', async () => {
      await expect(approve('missing')).rejects.toMatchObject({
        status: 'NOT_FOUND',
        body: { code: 'WAITLIST_REQUEST_NOT_FOUND' },
      })
      expect(sendSignInEmail).not.toHaveBeenCalled()
    })

    it('sends one email and writes one event when two admins approve at once', async () => {
      const id = await addRequest('race@approve.test')

      await Promise.all([approve(id), approve(id)])

      expect(sendSignInEmail).toHaveBeenCalledTimes(1)
      expect(await approvalEvents()).toHaveLength(1)
    })

    it('keeps the approval and answers WAITLIST_APPROVAL_EMAIL_FAILED when the email fails to send', async () => {
      const id = await addRequest('flaky@approve.test')
      const failing = mock((_params: { email: string; otp: string; verifyUrl: string; locale: AppLocale }) =>
        Promise.reject(new Error('smtp down')),
      )
      // Better Auth logs the swallowed send failure.
      logged = spyOn(console, 'error').mockImplementation(() => {})

      await expect(approve(id, 'en', failing)).rejects.toMatchObject({
        status: 'BAD_GATEWAY',
        body: { code: 'WAITLIST_APPROVAL_EMAIL_FAILED' },
      })

      expect(failing).toHaveBeenCalledTimes(1)
      const [row] = await db.select().from(waitlist).where(eq(waitlist.id, id))
      expect(row.status).toBe('approved')
      expect(await approvalEvents()).toHaveLength(1)
    })
  })

  describe('removeWaitlistRequest', () => {
    const actorId = 'actor-1'
    const removalEvents = () => db.select().from(auditEvent).where(eq(auditEvent.action, 'waitlist.removed'))
    const statusOf = async (id: string) => (await db.select().from(waitlist).where(eq(waitlist.id, id)))[0].status

    it('marks a pending request removed, drops it from the list and writes one event', async () => {
      const id = await addRequest('gone@remove.test')

      await removeWaitlistRequest(db, { id, actorId })

      expect(await statusOf(id)).toBe('removed')
      expect(await listEmails({ q: '@remove.test' })).toEqual([])
      expect(await removalEvents()).toMatchObject([
        {
          outcome: 'success',
          actorType: 'user',
          actorId,
          targetType: 'waitlist_request',
          targetId: id,
          changes: { status: { from: 'pending', to: 'removed' } },
        },
      ])
    })

    it('refuses an approved or removed request with 409, leaving it as it is and writing no event', async () => {
      const approved = await addRequest('approved@remove.test', { status: 'approved' })
      const removed = await addRequest('removed@remove.test', { status: 'removed' })

      for (const id of [approved, removed]) {
        await expect(removeWaitlistRequest(db, { id, actorId })).rejects.toMatchObject({
          status: 'CONFLICT',
          body: { code: 'WAITLIST_REQUEST_NOT_PENDING' },
        })
      }

      expect(await statusOf(approved)).toBe('approved')
      expect(await statusOf(removed)).toBe('removed')
      expect(await removalEvents()).toHaveLength(0)
    })

    it('answers an unknown id with 404 WAITLIST_REQUEST_NOT_FOUND', async () => {
      await expect(removeWaitlistRequest(db, { id: 'missing', actorId })).rejects.toMatchObject({
        status: 'NOT_FOUND',
        body: { code: 'WAITLIST_REQUEST_NOT_FOUND' },
      })
    })
  })
})
