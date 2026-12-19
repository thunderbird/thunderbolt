/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { expect, type Page } from '@playwright/test'
import type { AdminPassResponse } from '../shared/admin-api'
import { openSidebarOnMobile, sidebarFooterLink } from './helpers'
import {
  adminApiBaseUrl,
  adminServerApiUrl,
  adminTest as test,
  mintAdminPass,
  openAdminConsole,
  readInviteUrl,
  uniqueEmail,
} from './admin/helpers'

const screens = ['Members', 'Groups', 'Agents', 'Skills', 'Connections', 'Models', 'Sign In', 'Audit Log']

/** The sidebar's Settings link is up (the mount signal), and the admin console link beside it or not. */
const expectAdminEntry = async (page: Page, visible: boolean) => {
  await expect(await sidebarFooterLink(page, 'Settings')).toBeVisible()
  // The account button renders from the same session read the admin check uses.
  await expect(page.getByRole('button', { name: 'Account menu', exact: true })).toBeVisible()
  await expect(await sidebarFooterLink(page, 'Admin console')).toHaveCount(visible ? 1 : 0)
}

test('a bootstrap admin reaches every admin screen from the sidebar', async ({ page }) => {
  await page.goto('/')
  // Wait out the redirect from / so the account menu doesn't remount under the click.
  await expect(page.getByRole('textbox', { name: 'Ask me anything…' })).toBeVisible()
  await openAdminConsole(page)
  await expect(page).toHaveURL(/\/admin\/members$/)

  for (const screen of screens) {
    await openSidebarOnMobile(page)
    await page.locator('[data-sidebar="menu-button"]', { hasText: screen }).click()
    await expect(page.getByRole('heading', { name: screen, exact: true, level: 1 })).toBeVisible()
  }
  await expect(page).toHaveURL(/\/admin\/audit-log$/)
})

test('the admin sidebar filters its sections and leads back to the app', async ({ page }) => {
  await page.goto('/admin/members')
  await openSidebarOnMobile(page)
  const menuButton = (name: string) => page.locator('[data-sidebar="menu-button"]', { hasText: name })

  await page.getByRole('textbox', { name: 'Search admin console', exact: true }).fill('audit')
  await expect(menuButton('Audit Log')).toBeVisible()
  await expect(menuButton('Members')).toHaveCount(0)
  await page.getByRole('textbox', { name: 'Search admin console', exact: true }).fill('')
  await expect(menuButton('Members')).toBeVisible()

  await page.getByRole('button', { name: /^Back to / }).click()
  await expect(page).toHaveURL(/\/chats\/new$/)
  await expect(page.getByRole('textbox', { name: 'Ask me anything…' })).toBeVisible()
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
