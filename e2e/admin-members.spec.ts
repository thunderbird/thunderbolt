/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { expect } from '@playwright/test'
import { scimBasePath, type BreakGlassStatus, type LinkReviewPage } from '../shared/admin-api'
import { adminReadReply, seedOrgAgent } from './admin/agents'
import {
  adminApiBaseUrl,
  adminAppUrl,
  adminRouteStatus,
  adminTest as test,
  canaryStatus,
  signInStatus,
  choosePanelAction,
  openMember,
  panelMenu,
  retireConnection,
  searchMembers,
  uniqueEmail,
  uniqueName,
} from './admin/helpers'

const seededConnections: string[] = []
const seededAgents: string[] = []

test.afterEach(async ({ adminApi }) => {
  for (const connectionId of seededConnections.splice(0)) {
    await retireConnection(adminApi, connectionId)
  }
  for (const agentId of seededAgents.splice(0)) {
    await adminApi.request('DELETE', `admin/org-agents/${agentId}`)
  }
})

test('an admin finds a member by search and renames them', { tag: '@narrow' }, async ({ page, adminApi }) => {
  const member = await adminApi.seedMember()
  const name = uniqueName('Renamed')

  // Search finds them; openMember searches Members by email.
  await openMember(page, member.email)

  await choosePanelAction(page, 'Edit')
  await page.getByLabel('Name', { exact: true }).fill(name)
  await page.getByRole('button', { name: 'Save', exact: true }).click()
  await expect(page.getByRole('heading', { name, exact: true })).toBeVisible()
})

test("an admin changes a local member's email and they sign in with the new one", async ({
  page,
  adminApi,
  request,
}) => {
  test.slow()
  const member = await adminApi.seedMember()
  const email = uniqueEmail('changed')

  await openMember(page, member.email)
  await choosePanelAction(page, 'Edit')
  await page.getByLabel('Email', { exact: true }).fill(email)
  await page.getByRole('button', { name: 'Save', exact: true }).click()
  await expect(page.getByText(email, { exact: true }).first()).toBeVisible()

  expect(await signInStatus(request, email)).toBe(200)
  expect((await adminApi.findMember(email)).userId).toBe(member.userId)
})

test('leaving Members from the sidebar asks first while a name edit is unsaved', async ({ page, adminApi }) => {
  test.skip((page.viewportSize()?.width ?? 1280) < 768, 'On narrow screens the open form covers the sidebar trigger')
  const member = await adminApi.seedMember()
  await openMember(page, member.email)
  await choosePanelAction(page, 'Edit')
  await page.getByLabel('Name', { exact: true }).fill(uniqueName('Unsaved'))

  const openGroups = async () => {
    await page.locator('[data-sidebar="menu-button"]', { hasText: 'Groups' }).click()
  }
  await openGroups()
  await expect(page.getByText('Leave without saving?')).toBeVisible()
  await page.getByRole('button', { name: 'Keep editing' }).click()
  await expect(page).toHaveURL(/\/admin\/members/)
  await expect(page.getByLabel('Name', { exact: true })).toBeVisible()

  await openGroups()
  await page.getByRole('button', { name: 'Discard' }).click()
  await expect(page).toHaveURL(/\/admin\/groups/)
})

test("a local admin's panel gives the email-code sign-in address, with no warning on Members", async ({
  page,
  adminApi,
  adminSession,
}) => {
  // Bootstrap admins sign in by email code, so the org always has an admin who doesn't need the IdP here.
  const status = await adminApi.request<BreakGlassStatus>('GET', 'admin/break-glass')
  expect(status.allAdminsIdpManaged).toBe(false)

  await openMember(page, adminSession.email)

  await expect(page.getByText('Can sign in without your identity provider', { exact: true })).toBeVisible()
  await expect(page.getByRole('textbox', { name: 'Email-code sign-in address' })).toHaveValue(
    `${adminAppUrl}/sign-in/email-code`,
  )
  await expect(page.getByText('No admin can sign in without your identity provider')).toHaveCount(0)
})

test(
  'blocking a member refuses their next request, and unblocking lets them sign in again',
  { tag: '@narrow' },
  async ({ page, adminApi, request }) => {
    test.slow()
    const member = await adminApi.seedMember()
    expect(await canaryStatus(request, member.token)).not.toBe(401)

    await openMember(page, member.email)
    await panelMenu(page).press('Enter')
    await page.getByRole('menuitem', { name: 'Block', exact: true }).press('Enter')
    await expect(page.locator('[role="menu"]')).toHaveCount(0)
    const dialog = page.getByRole('alertdialog')
    await expect(dialog.getByRole('button', { name: 'Cancel', exact: true })).toBeFocused()
    const reason = page.getByLabel('Reason (optional)')
    await reason.click()
    await expect(reason).toBeFocused()
    await reason.fill('Lost laptop')
    await dialog.getByRole('button', { name: 'Block member' }).click()
    await expect(page.getByText('Blocked by an admin')).toBeVisible()
    await expect(page.getByText(/^Blocked on .+: Lost laptop$/)).toBeVisible()

    expect(await canaryStatus(request, member.token)).toBe(401)
    expect(await signInStatus(request, member.email)).toBe(403)

    await choosePanelAction(page, 'Unblock')
    await expect(page.getByText('Can sign in')).toBeVisible()
    expect(await signInStatus(request, member.email)).toBe(200)
  },
)

test("an admin can't block themselves", async ({ page, adminApi, adminSession }) => {
  const self = await adminApi.findMember(adminSession.email)

  await openMember(page, self.email)

  await panelMenu(page).click()
  await expect(page.getByRole('menuitem', { name: 'Edit' })).toBeVisible()
  await expect(page.getByRole('menuitem', { name: 'Block' })).toHaveCount(0)
})

test('an admin grants and revokes admin', async ({ page, adminApi, request }) => {
  const member = await adminApi.seedMember()
  const adminStatus = () => adminRouteStatus(request, member.token)

  const adminSwitch = page.getByRole('switch', { name: 'Admin', exact: true })
  await openMember(page, member.email)
  await choosePanelAction(page, 'Edit')
  await adminSwitch.click()
  await page.getByRole('button', { name: 'Save', exact: true }).click()
  await expect(page.getByText('Granted by an admin')).toBeVisible()
  expect(await adminStatus()).toBe(200)

  await choosePanelAction(page, 'Edit')
  await adminSwitch.click()
  await page.getByRole('button', { name: 'Save', exact: true }).click()
  await expect(page.getByRole('heading', { name: 'Edit Member' })).toHaveCount(0)
  await expect(page.getByText('Granted by an admin')).toHaveCount(0)
  expect(await adminStatus()).toBe(403)
})

test('after a SCIM DELETE, detaching the link lets a local member sign in by email code again', async ({
  page,
  adminApi,
  request,
}) => {
  test.slow()
  const member = await adminApi.seedMember()
  const { connection, token } = await adminApi.seedScimConnection()
  seededConnections.push(connection.id)
  const scim = (method: 'POST' | 'DELETE', path: string, data?: typeof scimUser) =>
    request.fetch(`${adminApiBaseUrl}${scimBasePath}${path}`, {
      method,
      data,
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/scim+json' },
    })
  const scimUser = {
    schemas: ['urn:ietf:params:scim:schemas:core:2.0:User'],
    externalId: crypto.randomUUID(),
    userName: member.email,
    name: { givenName: 'E2E', familyName: 'Member' },
    emails: [{ value: member.email, type: 'work', primary: true }],
    active: true,
  }

  // The address already has a member, so the first create waits for an admin to approve the link.
  expect((await scim('POST', '/Users', scimUser)).status()).toBe(409)
  const { reviews } = await adminApi.request<LinkReviewPage>(
    'GET',
    `admin/link-reviews?status=pending&connectionId=${connection.id}`,
  )
  await adminApi.request('POST', `admin/link-reviews/${reviews[0].id}/approve`)
  const created = await scim('POST', '/Users', scimUser)
  expect(created.status()).toBe(201)
  const { id: scimId } = (await created.json()) as { id: string }
  expect((await scim('DELETE', `/Users/${scimId}`)).status()).toBe(204)
  expect(await signInStatus(request, member.email)).toBe(403)

  await openMember(page, member.email)
  await expect(page.getByText('Removed by the identity provider')).toBeVisible()
  await page.getByRole('button', { name: `Detach from ${connection.name}` }).click()
  await page.getByRole('alertdialog').getByRole('button', { name: 'Detach', exact: true }).click()

  await expect(page.getByText('Can sign in')).toBeVisible()
  await expect(page.getByRole('button', { name: `Detach from ${connection.name}` })).toHaveCount(0)
  expect(await signInStatus(request, member.email)).toBe(200)
})

test('an active member can be deleted', { tag: '@narrow' }, async ({ page, adminApi }) => {
  const member = await adminApi.seedMember()

  await openMember(page, member.email)
  await choosePanelAction(page, 'Delete')
  await page.getByRole('alertdialog').getByRole('button', { name: 'Delete member' }).click()

  await expect(page.getByRole('alertdialog')).toBeHidden()
  await expect
    .poll(() =>
      adminApi.request('GET', `admin/members/${member.userId}`).then(
        () => 'found',
        (error: Error) => error.message,
      ),
    )
    .toMatch(/answered 404/)
})

test('a member who lost access can be deleted permanently', async ({ page, adminApi }) => {
  const member = await adminApi.seedMember()
  await adminApi.request('POST', `admin/members/${member.userId}/block`, {})

  await openMember(page, member.email)
  await choosePanelAction(page, 'Delete')
  await page.getByRole('alertdialog').getByRole('button', { name: 'Delete member' }).click()

  await expect(page.getByRole('alertdialog')).toBeHidden()
  await expect
    .poll(() =>
      adminApi.request('GET', `admin/members/${member.userId}`).then(
        () => 'found',
        (error: Error) => error.message,
      ),
    )
    .toMatch(/answered 404/)
})

test('a member in a granted group lists the agent, and a removed grant drops it', async ({ page, adminApi }) => {
  const member = await adminApi.seedMember()
  const group = await adminApi.seedGroup({ memberIds: [member.userId] })
  const agent = await seedOrgAgent(adminApi, [{ localGroupId: group.id }])
  seededAgents.push(agent.id)
  const agentLink = page.getByRole('link', { name: agent.name, exact: true })
  const memberAccess = () => adminReadReply(page, `admin/org-agents/member-access/${member.userId}`)

  const granted = memberAccess()
  await openMember(page, member.email)
  expect((await granted).ok()).toBe(true)
  await expect(agentLink).toBeVisible()
  await expect(page.getByText(`From ${group.name}`, { exact: true })).toBeVisible()

  // The edit form previews the agents as its groups change, before anything is saved.
  await choosePanelAction(page, 'Edit')
  await expect(agentLink).toBeVisible()
  await page.getByRole('button', { name: `Remove from ${group.name}`, exact: true }).click()
  await page
    .getByRole('alertdialog', { name: `from ${group.name}?` })
    .getByRole('button', { name: 'Remove', exact: true })
    .click()
  await expect(page.getByRole('alertdialog')).toHaveCount(0)
  await expect(agentLink).toHaveCount(0)
  await page.getByRole('button', { name: 'Cancel', exact: true }).click()
  await page.getByRole('alertdialog').getByRole('button', { name: 'Discard', exact: true }).click()
  await expect(agentLink).toBeVisible()

  // The agent's name opens its panel on Agents.
  await agentLink.click()
  await expect(page).toHaveURL(/\/admin\/agents$/)
  await expect(page.getByRole('heading', { name: agent.name, exact: true })).toBeVisible()

  await adminApi.request('PATCH', `admin/org-agents/${agent.id}`, { removedGroups: [{ localGroupId: group.id }] })
  const revoked = memberAccess()
  await openMember(page, member.email)
  expect((await revoked).ok()).toBe(true)
  // The built-in agent stays, open to everyone while its policy is on (the default).
  const builtInLink = page
    .getByRole('complementary')
    .or(page.getByRole('dialog'))
    .getByRole('link', { name: 'Thunderbolt', exact: true })
  await expect(builtInLink).toBeVisible()
  await expect(page.getByText('Everyone', { exact: true })).toBeVisible()
  await expect(agentLink).toHaveCount(0)
})

test('Admins only shows only admins', async ({ page, adminApi }) => {
  const admin = await adminApi.seedMember()
  const member = await adminApi.seedMember()
  await adminApi.grantAdmin(admin.userId)

  await searchMembers(page, member.email)
  await expect(page.getByText(member.email, { exact: true })).toBeVisible()

  await page.getByRole('button', { name: /^Filters/ }).click()
  await page.getByRole('switch', { name: 'Admins only' }).click()
  await page.keyboard.press('Escape')
  await expect(page.getByText('No matching members.')).toBeVisible()
  await expect(page.getByText(member.email, { exact: true })).toHaveCount(0)

  await page.getByPlaceholder('Search members').fill(admin.email)
  await expect(page.getByText(admin.email, { exact: true })).toBeVisible()
})
