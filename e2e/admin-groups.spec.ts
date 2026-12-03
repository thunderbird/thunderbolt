/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { expect } from '@playwright/test'
import {
  adminRouteStatus,
  adminTest as test,
  choosePanelAction,
  openAdminRow,
  openMember,
  uniqueName,
} from './admin/helpers'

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
  await page.getByRole('button', { name: 'Save', exact: true }).click()
  await expect(page.getByRole('heading', { name: renamed, exact: true })).toBeVisible()
  await expect(page.getByText('No members yet', { exact: true })).toBeVisible()

  await page.getByRole('button', { name: 'More' }).click()
  await page.getByRole('menuitem', { name: 'Delete' }).click()
  await page.getByRole('alertdialog').getByRole('button', { name: 'Delete group' }).click()
  await expect(page).toHaveURL(/\/admin\/groups$/)
  await expect(page.getByRole('button', { name: `Open ${renamed}`, exact: true })).toHaveCount(0)
})
