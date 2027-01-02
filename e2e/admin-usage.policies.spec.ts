/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { expect, type Page } from '@playwright/test'
import { orgPolicyDefaults } from '../shared/org-policies'
import { adminTest as test, createAdminApiRequest } from './admin/helpers'
import { collectPageErrors, openSidebarOnMobile } from './helpers'

/*
 * "Show usage to members" is org-wide, so it runs only in the `admin-policies` project, after the other admin
 * specs, one test at a time.
 */

test.describe('usage policies', () => {
  test.describe.configure({ mode: 'serial' })

  // Restores the defaults even when a test failed.
  test.afterAll(async ({ playwright, adminSession }) => {
    const request = await playwright.request.newContext()
    try {
      await createAdminApiRequest(request, adminSession.token).request('PATCH', 'admin/policies', orgPolicyDefaults)
    } finally {
      await request.dispose()
    }
  })

  const setShowUsage = async (page: Page, on: boolean) => {
    await page.goto('/admin/usage?tab=settings')
    const toggle = page.getByRole('switch', { name: 'Show usage to members' })
    await expect(toggle).toBeChecked({ checked: !on })
    const saved = page.waitForResponse(
      (response) =>
        new URL(response.url()).pathname === '/v1/admin/policies' && response.request().method() === 'PATCH',
    )
    await toggle.click()
    expect((await saved).ok()).toBe(true)
    await expect(toggle).toBeChecked({ checked: on })
  }

  /**
   * The member's account menu, opened from the sidebar, freshly loaded so it reads the policy as it is now. Waits for
   * the usage read, so an absent usage block means the backend withheld it rather than that it has not loaded yet.
   */
  const openAccountMenu = async (page: Page) => {
    const usageRead = page.waitForResponse((response) => new URL(response.url()).pathname === '/v1/org/usage')
    await page.goto('/chats/new')
    await openSidebarOnMobile(page)
    await page.getByRole('button', { name: 'Account menu', exact: true }).click()
    const usage = (await (await usageRead).json()).usage
    return { menu: page.getByRole('dialog', { name: 'Account menu', exact: true }), usage }
  }

  test('a member sees their usage in the account menu only while the admin shows it', async ({
    page,
    adminApi,
    memberPage,
  }) => {
    const pageErrors = collectPageErrors(page)
    const member = await memberPage()
    const memberErrors = collectPageErrors(member.page)
    const { userId } = await adminApi.findMember(member.email)
    await adminApi.request('PUT', 'admin/usage-limits', { target: { kind: 'member', userId }, monthlyLimitCents: 500 })

    try {
      let { menu, usage } = await openAccountMenu(member.page)
      expect(usage).toBeNull()
      await expect(menu.getByText(member.email, { exact: true })).toBeVisible()
      await expect(menu.getByText('Your usage', { exact: true })).toHaveCount(0)
      await member.page.keyboard.press('Escape')

      await setShowUsage(page, true)
      ;({ menu } = await openAccountMenu(member.page))
      await expect(menu.getByText('Your usage', { exact: true })).toBeVisible()
      // Members see the share of each limit, never an amount. The rolling limits count managed models only, and this
      // member has used none, so only the month shows.
      await expect(menu.getByRole('progressbar', { name: 'Monthly limit used' })).toBeVisible()
      await expect(menu.getByRole('progressbar')).toHaveCount(1)
      await expect(menu.getByText('This month')).toBeVisible()
      await expect(menu.getByText(/The monthly limit resets on /)).toBeVisible()
      await expect(menu.getByText(/\$\d/)).toHaveCount(0)
      await member.page.keyboard.press('Escape')

      await setShowUsage(page, false)
      ;({ menu, usage } = await openAccountMenu(member.page))
      expect(usage).toBeNull()
      await expect(menu.getByText(member.email, { exact: true })).toBeVisible()
      await expect(menu.getByText('Your usage', { exact: true })).toHaveCount(0)
    } finally {
      await adminApi.request('PUT', 'admin/usage-limits', {
        target: { kind: 'member', userId },
        monthlyLimitCents: null,
      })
    }
    expect(memberErrors).toEqual([])
    expect(pageErrors).toEqual([])
  })
})
