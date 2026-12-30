/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { expect, type Browser, type Page, type ViewportSize } from '@playwright/test'
import type { AdminConnectionDetail, LinkReviewPage, LinkReviewStatus } from '../shared/admin-api'
import { openSidebarOnMobile } from './helpers'
import {
  type AdminApiRequest,
  adminTest,
  choosePanelAction,
  filterMembers,
  panelMenu,
  retireConnection,
  searchMembers,
  signInThroughConnection,
  uniqueEmail,
  uniqueName,
} from './admin/helpers'
import type { IdpIdentity } from './admin/mock-idp'

/** A second provider claims an existing email address. An admin must approve the link. */
const holdLink = async (browser: Browser, viewport: ViewportSize | null, connection: AdminConnectionDetail) => {
  const email = uniqueEmail('held')
  const first = await signInThroughConnection(browser, viewport, 'SSO', { sub: crypto.randomUUID(), email })
  await expect(first.page.locator('textarea')).toBeVisible({ timeout: 30_000 })
  await first.close()

  const person = { sub: crypto.randomUUID(), email }
  await expectRefused(browser, viewport, connection, person)
  return person
}

/** Both pending and rejected links must block sign-in through the second provider. */
const expectRefused = async (
  browser: Browser,
  viewport: ViewportSize | null,
  connection: AdminConnectionDetail,
  person: IdpIdentity,
) => {
  const { page, close } = await signInThroughConnection(browser, viewport, connection.name, person)
  await expect(page).toHaveURL(/\/sso-error\?error=LINK_REVIEW_PENDING/)
  await expect(page.getByText(/already uses this email/)).toBeVisible()
  await close()
}

/** A second sign-in must leave the review in the expected state on the server. */
const expectReview = async (
  adminApi: AdminApiRequest,
  connectionId: string,
  email: string,
  status: LinkReviewStatus,
) => {
  const { reviews } = await adminApi.request<LinkReviewPage>(
    'GET',
    `admin/link-reviews?status=${status}&connectionId=${connectionId}`,
  )
  expect(reviews).toContainEqual(expect.objectContaining({ incomingEmail: email, status }))
}

/** The row stays in Members after rejection. */
const reviewRow = (page: Page, email: string) =>
  page.getByRole('button', { name: `Open link review for ${email}`, exact: true })

/** Confirm the decision in the review panel. */
const decide = async (page: Page, decision: 'Approve' | 'Reject') => {
  await choosePanelAction(page, decision)
  const dialog = page.getByRole('alertdialog')
  await dialog.getByRole('button', { name: decision, exact: true }).click()
  await expect(dialog).toBeHidden()
}

const test = adminTest.extend<{ connection: AdminConnectionDetail }>({
  connection: async ({ adminApi }, use) => {
    const connection = await adminApi.seedOidcConnection({ name: uniqueName('Held link') })
    await use(connection)
    await retireConnection(adminApi, connection.id)
  },
})

// Each decision requires three separate browser sign-ins.
test.describe.configure({ timeout: 120_000 })

test('a held SSO link waits above Members, and approving it lets the person sign in linked', async ({
  page,
  browser,
  viewport,
  adminApi,
  connection,
}) => {
  const person = await holdLink(browser, viewport, connection)

  await page.goto('/admin/audit-log')
  await openSidebarOnMobile(page)
  const navItem = page.locator('[data-sidebar="menu-item"]', { hasText: 'Members' })
  await expect(navItem.locator('[data-sidebar="menu-badge"]')).toHaveText(/^\d+\+?$/)

  await navItem.locator('[data-sidebar="menu-button"]').click()
  await expect(reviewRow(page, person.email)).toContainText('Review pending')
  await filterMembers(page, person.email)
  await reviewRow(page, person.email).click()
  const panel = page.getByRole('complementary').or(page.getByRole('dialog'))
  await expect(panel.getByText(connection.name, { exact: true })).toBeVisible()
  await expect(panel.getByText('SSO sign-in', { exact: true })).toBeVisible()
  await expect(panel.getByText(person.sub, { exact: true })).toBeVisible()
  await expect(panel.getByText('Existing account', { exact: true })).toBeVisible()
  await decide(page, 'Approve')

  await expect(page.getByRole('heading', { name: person.email, exact: true })).toBeHidden()
  // The search still holds the email, so the person's member row is what the list shows now.
  await expect(page.getByText(person.email, { exact: true }).first()).toBeVisible()
  await expect(reviewRow(page, person.email)).toHaveCount(0)

  const linked = await signInThroughConnection(browser, viewport, connection.name, person)
  await expect(linked.page.locator('textarea')).toBeVisible({ timeout: 30_000 })
  await linked.close()
  await expectReview(adminApi, connection.id, person.email, 'linked')
})

test(
  'rejecting a held link keeps the person refused, and the rejected link can still be approved',
  { tag: '@narrow' },
  async ({ page, browser, viewport, adminApi, connection }) => {
    const person = await holdLink(browser, viewport, connection)

    await searchMembers(page, person.email)
    await reviewRow(page, person.email).click()
    await decide(page, 'Reject')

    await expectRefused(browser, viewport, connection, person)
    await expectReview(adminApi, connection.id, person.email, 'rejected')
    await expect(reviewRow(page, person.email)).toContainText('Rejected')
    await reviewRow(page, person.email).click()
    await panelMenu(page).click()
    await expect(page.getByRole('menuitem', { name: 'Approve', exact: true })).toBeEnabled()
    await expect(page.getByRole('menuitem', { name: 'Reject', exact: true })).toHaveCount(0)
  },
)
