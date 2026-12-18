/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { expect } from '@playwright/test'
import { adminReadReply, seedOrgAgent } from './admin/agents'
import {
  adminRouteStatus,
  adminServerApiUrl,
  adminTest as test,
  choosePanelAction,
  openAdminRow,
  openMember,
  uniqueName,
} from './admin/helpers'

const seededAgents: string[] = []

test.afterEach(async ({ adminApi }) => {
  for (const agentId of seededAgents.splice(0)) {
    await adminApi.request('DELETE', `admin/org-agents/${agentId}`)
  }
})

test('a group grants no admin: its members stay members, and the member links back to it', async ({
  page,
  adminApi,
  request,
}) => {
  const member = await adminApi.seedMember()
  const groupName = uniqueName('Admins')

  // With no group yet the header drops "New Group" for an empty-state action; seed one so the header has it.
  await adminApi.seedGroup()
  await page.goto('/admin/groups')
  await page.getByRole('button', { name: 'New Group' }).click()
  await page.getByLabel('Name', { exact: true }).fill(groupName)
  await expect(page.getByRole('switch')).toHaveCount(0)
  await page.getByRole('combobox', { name: 'Add member' }).click()
  await page.getByPlaceholder('Search by name or email').fill(member.email)
  await page.getByRole('option').filter({ hasText: member.email }).click()
  await expect(page.getByRole('button', { name: /from the group$/ })).toHaveCount(1)
  await page.getByRole('button', { name: 'Create', exact: true }).click()

  await expect(page.getByRole('heading', { name: 'Create Group' })).toHaveCount(0)
  await expect(page.getByRole('heading', { name: groupName, exact: true })).toBeVisible()
  expect(await adminRouteStatus(request, member.token)).toBe(403)

  // The member's groups link to the group; no role comes from it.
  await openMember(page, member.email)
  await page.getByRole('link', { name: groupName }).click()
  await expect(page.getByRole('heading', { name: groupName, exact: true })).toBeVisible()
})

test('an admin renames a group, removes a member and deletes the group', async ({ page, adminApi }) => {
  const member = await adminApi.seedMember()
  const group = await adminApi.seedGroup({ memberIds: [member.userId] })
  const renamed = uniqueName('Renamed')

  await openAdminRow(page, '/admin/groups', group.name)
  await choosePanelAction(page, 'Edit')
  await page.getByLabel('Name', { exact: true }).fill(renamed)
  await page.getByRole('button', { name: /from the group$/ }).click()
  // Removing a current member asks first; it still applies on Save.
  const confirm = page.getByRole('alertdialog', { name: /^Remove .+ from .+\?$/ })
  await confirm.getByRole('button', { name: 'Remove', exact: true }).click()
  await expect(page.getByRole('button', { name: /from the group$/ })).toHaveCount(0)
  await page.getByRole('button', { name: 'Save', exact: true }).click()
  await expect(page.getByRole('heading', { name: renamed, exact: true })).toBeVisible()
  await expect(page.getByText('No members yet', { exact: true })).toBeVisible()

  await page.getByRole('button', { name: 'More' }).click()
  await page.getByRole('menuitem', { name: 'Delete' }).click()
  await page.getByRole('alertdialog').getByRole('button', { name: 'Delete group' }).click()
  await expect(page).toHaveURL(/\/admin\/groups$/)
  await expect(page.getByRole('button', { name: `Open ${renamed}`, exact: true })).toHaveCount(0)
})

test('taking a member out of a group from their form asks first, and a cancel keeps them in', async ({
  page,
  adminApi,
}) => {
  const member = await adminApi.seedMember()
  const group = await adminApi.seedGroup({ memberIds: [member.userId] })

  await openMember(page, member.email)
  await choosePanelAction(page, 'Edit')
  const chip = page.getByRole('button', { name: `Remove from ${group.name}`, exact: true })
  const confirm = page.getByRole('alertdialog', { name: `from ${group.name}?` })

  await chip.click()
  await confirm.getByRole('button', { name: 'Cancel', exact: true }).click()
  await expect(confirm).toHaveCount(0)
  await expect(chip).toBeVisible()

  await chip.click()
  await confirm.getByRole('button', { name: 'Remove', exact: true }).click()
  await expect(chip).toHaveCount(0)
  expect((await adminApi.findMember(member.email)).groups).toHaveLength(1)
  await page.getByRole('button', { name: 'Save', exact: true }).click()

  await expect(page.getByRole('heading', { name: 'Edit Member' })).toHaveCount(0)
  await expect.poll(async () => (await adminApi.findMember(member.email)).groups).toEqual([])
})

test('a group lists the agents shared with it, and a disabled agent leaves', async ({ page, adminApi }) => {
  const group = await adminApi.seedGroup()
  const agent = await seedOrgAgent(adminApi, [{ localGroupId: group.id }])
  seededAgents.push(agent.id)
  const agentLink = page.getByRole('link', { name: agent.name, exact: true })
  const groupAgents = () => adminReadReply(page, 'admin/org-agents/grants', { localGroupId: group.id })

  const shared = groupAgents()
  await openAdminRow(page, '/admin/groups', group.name)
  expect((await shared).ok()).toBe(true)
  await expect(agentLink).toBeVisible()

  await adminApi.request('PATCH', `admin/org-agents/${agent.id}`, { enabled: false })
  const disabled = groupAgents()
  await openAdminRow(page, '/admin/groups', group.name)
  expect((await disabled).ok()).toBe(true)
  await expect(page.getByText('No agents shared with this group.')).toBeVisible()
  await expect(agentLink).toHaveCount(0)
})

test('an unreachable admin server shows an error state, and Try again loads the list once it is back', async ({
  page,
  adminApi,
}) => {
  const group = await adminApi.seedGroup()
  const adminRequests = `${adminServerApiUrl}/admin/**`
  await page.route(adminRequests, (route) => route.abort('connectionrefused'))

  await page.goto('/admin/groups')
  // The app also keeps an empty sr-only live region with role=alert, so match on the text.
  const alert = page.getByRole('alert').filter({ hasText: "Couldn't load this list" })
  await expect(alert).toContainText("Couldn't load this list")
  await expect(alert).toContainText("Can't reach the admin server")
  await expect(page.getByRole('button', { name: `Open ${group.name}`, exact: true })).toHaveCount(0)

  await page.unroute(adminRequests)
  // The list's one Try again also re-reads the usage limits that failed with it.
  await page.getByRole('button', { name: 'Try again' }).click()
  await expect(page.getByRole('button', { name: `Open ${group.name}`, exact: true })).toBeVisible()
  await expect(
    page.getByRole('button', { name: `Usage limit for ${group.name}: No limit`, exact: true }).first(),
  ).toBeVisible()
  await expect(alert).toHaveCount(0)
  await expect(page.getByText("Can't reach the admin server")).toHaveCount(0)
})
