/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { expect, type Page } from '@playwright/test'
import {
  adminTest as test,
  choosePanelAction,
  joinWaitlist,
  requestEmailCodeSignIn,
  searchMembers,
  seedClaimedDomain,
} from './admin/helpers'
import type { AdminMember } from '@shared/admin-api'

// Open sign-up admits every address, so a request is only kept for one on a domain an IdP claims.
let domain: Awaited<ReturnType<typeof seedClaimedDomain>>
const waitlistEmail = () => `asks-${crypto.randomUUID()}@${domain.name}`

test.beforeEach(async ({ adminApi, request }) => {
  domain = await seedClaimedDomain(adminApi, request)
})

test.afterEach(async () => {
  await domain.release()
})

const requestRow = (page: Page, email: string) =>
  page.getByRole('button', { name: `Open waitlist request for ${email}`, exact: true })

/** Members searched for `email`, with the Waitlist kind switched on. */
const openWaitlist = async (page: Page, email: string) => {
  await searchMembers(page, email)
  await page.getByRole('button', { name: 'Filters', exact: true }).click()
  await page.getByRole('switch', { name: 'Waitlist', exact: true }).click()
  await page.keyboard.press('Escape')
}

const confirmApprove = async (page: Page) => {
  const dialog = page.getByRole('alertdialog')
  await expect(dialog).toContainText("They'll get an email and can sign in with an email code.")
  await dialog.getByRole('button', { name: 'Approve', exact: true }).click()
  await expect(dialog).toBeHidden()
}

test('a request from the waitlist is approved from its row, and the person then signs in', async ({
  page,
  request,
  adminApi,
}) => {
  const email = waitlistEmail()
  await joinWaitlist(request, email)
  // The waitlist is off by default: the pending request is not listed until it is switched on.
  await searchMembers(page, email)
  await expect(page.getByText('No matching members.')).toBeVisible()
  await expect(requestRow(page, email)).toHaveCount(0)

  await openWaitlist(page, email)
  await expect(requestRow(page, email)).toBeVisible()
  await requestRow(page, email).click({ button: 'right' })
  await page.getByRole('menuitem', { name: 'Approve', exact: true }).click()
  await confirmApprove(page)
  await expect(requestRow(page, email)).toHaveCount(0)

  await page.goto('/admin/audit-log')
  await expect(page.getByRole('listitem').filter({ has: page.locator('time'), hasText: email })).toContainText(
    'Waitlist request approved',
  )

  // A claimed domain is admitted only through its IdP, so drop the claim: the approval then admits them.
  await domain.release()
  const signIn = await requestEmailCodeSignIn(request, email)
  expect(signIn.ok(), `sign-in answered ${signIn.status()}`).toBe(true)
  const { user } = (await signIn.json()) as { user: { id: string } }
  const member = await adminApi.request<AdminMember>('GET', `admin/members/${user.id}`)
  expect(member.sources.map((source) => source.kind)).toEqual(['waitlist'])
})

test("a request is approved from its panel's menu, and a reload resets the filter", async ({ page, request }) => {
  const email = waitlistEmail()
  await joinWaitlist(request, email)
  await openWaitlist(page, email)

  await requestRow(page, email).click()
  await choosePanelAction(page, 'Approve')
  await confirmApprove(page)
  await expect(requestRow(page, email)).toHaveCount(0)

  const another = waitlistEmail()
  await joinWaitlist(request, another)
  await openWaitlist(page, another)
  await expect(requestRow(page, another)).toBeVisible()
  await page.reload()
  await searchMembers(page, another)
  await expect(page.getByText('No matching members.')).toBeVisible()
  await expect(requestRow(page, another)).toHaveCount(0)
})

test(
  'a request is removed from the panel menu, leaves the list and stays gone on reload',
  { tag: '@narrow' },
  async ({ page, request }) => {
    const email = waitlistEmail()
    await joinWaitlist(request, email)
    await openWaitlist(page, email)

    await requestRow(page, email).click()
    await choosePanelAction(page, 'Remove')
    const dialog = page.getByRole('alertdialog')
    await expect(dialog).toContainText(`Remove ${email} from the waitlist?`)
    await dialog.getByRole('button', { name: 'Remove', exact: true }).click()
    await expect(dialog).toBeHidden()
    await expect(requestRow(page, email)).toHaveCount(0)

    await page.reload()
    await openWaitlist(page, email)
    await expect(page.getByText('No matching members.')).toBeVisible()
    await expect(requestRow(page, email)).toHaveCount(0)
  },
)
