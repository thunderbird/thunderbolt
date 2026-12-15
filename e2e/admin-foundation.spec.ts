/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { expect, type Page } from '@playwright/test'
import type { AdminPassResponse } from '../shared/admin-api'
import { openSidebarOnMobile } from './helpers'
import {
  adminApiBaseUrl,
  adminServerApiUrl,
  adminTest as test,
  mintAdminPass,
  openAdminSection,
  readInviteUrl,
  uniqueEmail,
} from './admin/helpers'

const screens = ['Members', 'Groups', 'Sign In', 'Data Retention', 'Audit Log']

const sectionToggle = (page: Page) => page.getByRole('navigation', { name: 'Sidebar sections' })

/** The toggle is up (the mount signal), and offers Admin or not. */
const expectAdminEntry = async (page: Page, visible: boolean) => {
  await openSidebarOnMobile(page)
  await expect(sectionToggle(page).getByRole('button', { name: 'Chats' })).toBeVisible()
  await expect(sectionToggle(page).getByRole('button', { name: 'Admin' })).toHaveCount(visible ? 1 : 0)
}

test('a bootstrap admin reaches every admin screen from the sidebar', async ({ page }) => {
  await page.goto('/')
  await openAdminSection(page)

  for (const screen of screens) {
    await openSidebarOnMobile(page)
    await page.locator('[data-sidebar="menu-button"]', { hasText: screen }).click()
    await expect(page.getByRole('heading', { name: screen, exact: true, level: 1 })).toBeVisible()
    if (screen === 'Data Retention') {
      await expect(page).toHaveURL(/\/admin\/data-retention$/)
      const cloudStorage = page.getByRole('switch', { name: 'Prevent on-device data retention' })
      await expect(cloudStorage).toBeEnabled()
      await expect(cloudStorage).toHaveAccessibleDescription(
        'Prevent clients from storing local copies of data by loading them from the central database in-memory only.',
      )
    }
  }
  await expect(page).toHaveURL(/\/admin\/audit-log$/)
})

test('Data Retention shows a reload notice only while the saved mode differs from this tab', async ({ page }) => {
  // Other tests share this organization. Echo the write without changing the policy for other workers.
  await page.route('**/v1/admin/storage', async (route) => {
    const request = route.request()
    if (request.method() === 'PUT') {
      await route.fulfill({ json: request.postDataJSON() })
      return
    }
    await route.continue()
  })
  await page.goto('/admin/data-retention')
  const toggle = page.getByRole('switch', { name: 'Prevent on-device data retention' })
  const notice = page.getByText('Changes will take effect after the page reloads.', { exact: true })
  await expect(toggle).toBeEnabled()
  await expect(notice).toHaveCount(0)
  const dialog = page.getByRole('alertdialog')
  await toggle.click()
  await expect(dialog).toContainText('This won’t delete existing local copies.')
  await dialog.getByRole('button', { name: 'Cancel' }).click()
  await expect(toggle).not.toBeChecked()
  await expect(notice).toHaveCount(0)
  await toggle.click()
  await dialog.getByRole('button', { name: 'Prevent retention' }).click()
  await expect(notice).toBeVisible()
  await expect(page.getByRole('button', { name: 'Reload to apply in this tab' })).toHaveCount(0)
  await toggle.click()
  await expect(dialog).toContainText('This won’t delete any data already on those devices.')
  await dialog.getByRole('button', { name: 'Allow retention' }).click()
  await expect(notice).toHaveCount(0)
})

test('Admin picked before the redirect from / lands stays open on /chats/new', async ({ page, browserName }) => {
  // CPU throttling is Chromium-only (CDP). At phone width the drawer opens from the chat header,
  // which renders only after the redirect.
  test.skip(browserName !== 'chromium' || (page.viewportSize()?.width ?? 768) < 768, 'needs Chromium at desktop width')
  // A slow CPU holds `/` while the chat page loads, as on CI, so the click lands before the redirect.
  const cdp = await page.context().newCDPSession(page)
  await cdp.send('Emulation.setCPUThrottlingRate', { rate: 6 })
  await page.goto('/')
  await openAdminSection(page)

  await expect(page.getByRole('textbox', { name: 'Ask me anything…' })).toBeVisible()
  await expect(page).toHaveURL(/\/chats\/new$/)
  await expect(page.locator('[data-sidebar="menu-button"]', { hasText: 'Members' })).toBeVisible()
})

test('a member sees no admin entry, is sent home from /admin, and gets no admin pass', async ({
  memberPage,
  request,
}) => {
  const member = await memberPage()

  await expectAdminEntry(member.page, false)
  await member.page.goto('/admin/members')
  await expect(member.page).toHaveURL(/\/chats\/new$/)

  const response = await mintAdminPass(request, member.token)
  expect(response.status()).toBe(403)
  expect(await response.json()).toMatchObject({ code: 'ADMIN_REQUIRED' })
})

test('the admin API is served only by the admin server, which takes a pass and no app token', async ({
  adminSession,
  request,
}) => {
  const headers = { Authorization: `Bearer ${adminSession.token}` }
  expect((await request.get(`${adminApiBaseUrl}/admin/members`, { headers })).status()).toBe(404)
  expect((await request.get(`${adminServerApiUrl}/admin/members`, { headers })).status()).toBe(401)

  const { pass } = (await (await mintAdminPass(request, adminSession.token)).json()) as AdminPassResponse
  const withPass = await request.get(`${adminServerApiUrl}/admin/members?limit=1`, {
    headers: { Authorization: `Bearer ${pass}` },
  })
  expect(withPass.status()).toBe(200)
})

test('revoking admin hides the admin UI on the next session read', async ({ memberPage, adminApi }) => {
  const member = await memberPage()
  const { userId } = await adminApi.findMember(member.email)

  await adminApi.grantAdmin(userId)
  await member.page.reload()
  await expectAdminEntry(member.page, true)

  await adminApi.revokeAdmin(userId)
  await member.page.reload()
  await expectAdminEntry(member.page, false)
  await member.page.goto('/admin/members')
  await expect(member.page).toHaveURL(/\/chats\/new$/)
})

test('the dev log carries the link of an invitation', async ({ adminApi }) => {
  const email = uniqueEmail('invitee')
  await adminApi.request('POST', 'admin/invitations', { email })

  expect(await readInviteUrl(email)).toMatch(/^http:\/\/localhost:1427\/invite\/\S+$/)
})
