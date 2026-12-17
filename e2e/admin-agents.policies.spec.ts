/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { expect, type Page } from '@playwright/test'
import { orgPolicyDefaults } from '../shared/org-policies'
import { memberInNewGroup, openMemberAgents, uniqueAgentUrl } from './admin/agents'
import { adminTest as test, createAdminApiRequest } from './admin/helpers'

/*
 * The org's agent policies, end to end. They are org-wide, so turning one off reaches every other
 * admin spec running at the time (a spec chatting with the built-in agent breaks). This file runs
 * only in the `admin-policies` project, which starts once `admin` and `admin-narrow` are done, and
 * runs its tests one at a time.
 */

test.describe('agent policies', () => {
  test.describe.configure({ mode: 'serial' })

  // Restores the defaults even when a test failed.
  test.afterAll(async ({ playwright, adminSession }) => {
    const request = await playwright.request.newContext()
    try {
      // Throws on a failed restore, so it fails here rather than in a later spec.
      await createAdminApiRequest(request, adminSession.token).request('PATCH', 'admin/policies', orgPolicyDefaults)
    } finally {
      await request.dispose()
    }
  })

  const setPolicy = async (page: Page, label: string) => {
    await page.goto('/admin/agents')
    await page.getByRole('button', { name: 'Agent settings' }).click()
    const toggle = page.getByRole('switch', { name: label })
    await expect(toggle).toBeChecked()
    const saved = page.waitForResponse(
      (response) =>
        new URL(response.url()).pathname === '/v1/admin/policies' && response.request().method() === 'PATCH',
    )
    await toggle.click()
    expect((await saved).ok()).toBe(true)
    await expect(toggle).not.toBeChecked()
    await page.keyboard.press('Escape')
  }

  test('turning off personal agents hides adding one', async ({ page, memberPage }) => {
    const member = await memberPage()
    await openMemberAgents(member.page)
    await expect(member.page.getByRole('button', { name: 'New Agent', exact: true })).toBeVisible()

    await setPolicy(page, 'Allow personal agents')

    await openMemberAgents(member.page)
    await expect(member.page.getByRole('button', { name: 'New Agent', exact: true })).toHaveCount(0)
  })

  test('turning off the built-in agent hides it from members and the admin list', async ({
    page,
    adminApi,
    memberPage,
  }) => {
    const member = await memberInNewGroup(memberPage, adminApi)
    const { title, url } = uniqueAgentUrl()
    await adminApi.request('POST', 'admin/org-agents', {
      url,
      category: 'sealed',
      grants: [{ localGroupId: member.group.id }],
    })
    const orgAgentRow = member.page.getByRole('button', { name: `Open ${title}`, exact: true })
    const builtInRow = member.page.getByTestId('agent-row-thunderbolt-built-in')

    await openMemberAgents(member.page)
    await expect(orgAgentRow).toBeVisible()
    await expect(builtInRow).toHaveCount(1)

    const adminBuiltInRow = page.getByTestId('agent-list').getByText('Built-in · Everyone')
    await page.goto('/admin/agents')
    await expect(adminBuiltInRow).toBeVisible()
    await setPolicy(page, 'Built-in Thunderbolt agent')
    // The list is still mounted, with the registered agent in it, when the built-in row goes.
    await expect(page.getByRole('button', { name: title, exact: true })).toBeVisible()
    await expect(adminBuiltInRow).toHaveCount(0)

    await openMemberAgents(member.page)
    await expect(orgAgentRow).toBeVisible()
    await expect(builtInRow).toHaveCount(0)
  })
})
