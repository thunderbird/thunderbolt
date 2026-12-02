/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { expect, type Browser, type Page, type ViewportSize } from '@playwright/test'
import { seedOrgAgent } from './admin/agents'
import {
  adminAppUrl,
  adminTest as test,
  choosePanelAction,
  chooseRole,
  createScimClient,
  e2eSignInCode,
  readInviteUrl,
  retireConnection,
  searchMembers,
  signInThroughConnection,
  uniqueEmail,
  closePanel,
} from './admin/helpers'

const seededConnections: string[] = []

test.afterEach(async ({ adminApi }) => {
  for (const connectionId of seededConnections.splice(0)) {
    await retireConnection(adminApi, connectionId)
  }
})

/** Invite `email` from the Members screen. */
const invite = async (page: Page, email: string) => {
  await page.getByRole('button', { name: 'Invite Member' }).click()
  await page.getByLabel('Email', { exact: true }).fill(email)
  await page.getByRole('button', { name: 'Invite', exact: true }).click()
  // Sent: the new invitation's panel opens, as a new skill's does after Create.
  await expect(page.getByRole('heading', { name: email, exact: true })).toBeVisible()
}

/** The Members row titled `title` (a name, or else the email): an invitation or, once they sign in, the member. */
const row = (page: Page, title: string) =>
  page.locator('[data-slot="card"]', { has: page.getByRole('button', { name: `Open ${title}`, exact: true }) })

/** A page signed in as nobody, in this project's viewport. */
const openSignedOut = async (browser: Browser, viewport: ViewportSize | null) => {
  const context = await browser.newContext({
    baseURL: adminAppUrl,
    viewport,
    storageState: { cookies: [], origins: [] },
  })
  return { page: await context.newPage(), close: () => context.close() }
}

test('an invitation shows in Members as invited, and its link signs the person in as a member', async ({
  page,
  browser,
  viewport,
}) => {
  const email = uniqueEmail('invitee')
  await page.goto('/admin/members')
  await invite(page, email)
  await expect(page).toHaveURL(/\/admin\/members$/)
  await closePanel(page)
  await expect(row(page, email)).toContainText('Invited')
  await expect(row(page, email)).toContainText('Expires')

  const invitee = await openSignedOut(browser, viewport)
  await invitee.page.goto(await readInviteUrl(email))
  await expect(invitee.page.getByRole('heading', { name: /You've been invited to/ })).toBeVisible()
  await expect(invitee.page.getByPlaceholder('Email', { exact: true })).toHaveValue(email)
  await invitee.page.getByRole('button', { name: 'Continue', exact: true }).click()

  // In SSO mode the signed-in invitee must stay in the app, never bounce back to the SSO screen.
  const ssoVisits: string[] = []
  invitee.page.on('request', (request) => {
    if (new URL(request.url()).pathname === '/v1/sso/discover') {
      ssoVisits.push('discover')
    }
  })
  // Fires for in-app (history) navigations too.
  invitee.page.on('framenavigated', (frame) => {
    if (frame === invitee.page.mainFrame() && new URL(frame.url()).pathname.startsWith('/sso')) {
      ssoVisits.push(frame.url())
    }
  })
  await invitee.page.locator('input[data-input-otp]').fill(e2eSignInCode)
  await expect(invitee.page.locator('textarea')).toBeVisible({ timeout: 30_000 })
  await expect(invitee.page).toHaveURL(/\/chats\//)
  await invitee.page.reload()
  await expect(invitee.page.locator('textarea')).toBeVisible({ timeout: 30_000 })
  await expect(invitee.page).toHaveURL(/\/chats\//)
  expect(ssoVisits).toEqual([])
  await invitee.close()

  await page.reload()
  await expect(row(page, email)).toHaveCount(1)
  await expect(row(page, email)).not.toContainText('Expires')
  await expect(row(page, email)).not.toContainText('Invited')
})

test('an invitation carries a name, the admin role and a group, and accepting it grants them', async ({
  page,
  browser,
  viewport,
  adminApi,
}) => {
  const email = uniqueEmail('carried')
  const name = `Invitee ${crypto.randomUUID().slice(0, 8)}`
  const group = await adminApi.seedGroup()
  const agent = await seedOrgAgent(adminApi, [{ localGroupId: group.id }])
  try {
    await page.goto('/admin/members')
    await page.getByRole('button', { name: 'Invite Member' }).click()
    await page.getByLabel('Name', { exact: true }).fill(name)
    await page.getByLabel('Email', { exact: true }).fill(email)
    await chooseRole(page, 'Admin')
    await page.getByRole('button', { name: 'Choose groups' }).click()
    await page.getByRole('searchbox', { name: 'Search groups' }).fill(group.name)
    await page.getByRole('checkbox', { name: group.name, exact: true }).click()
    await page.keyboard.press('Escape')
    // The group's agent shows in the preview before anything is sent.
    await expect(page.getByRole('link', { name: agent.name, exact: true })).toBeVisible()
    await page.getByRole('button', { name: 'Invite', exact: true }).click()

    await expect(page.getByRole('heading', { name, exact: true })).toBeVisible()
    await expect(page.getByRole('link', { name: group.name, exact: true })).toBeVisible()
    await closePanel(page)
    await expect(row(page, name)).toContainText(email)
    await expect(row(page, name)).toContainText('Admin')

    const invitee = await openSignedOut(browser, viewport)
    await invitee.page.goto(await readInviteUrl(email))
    await invitee.page.getByRole('button', { name: 'Continue', exact: true }).click()
    await invitee.page.locator('input[data-input-otp]').fill(e2eSignInCode)
    await expect(invitee.page.locator('textarea')).toBeVisible({ timeout: 30_000 })
    await invitee.close()

    const member = await adminApi.findMember(email)
    expect(member.name).toBe(name)
    expect(member.roles).toContainEqual({ role: 'admin', from: 'local' })
    expect(member.groups).toEqual([{ id: group.id, name: group.name }])
  } finally {
    await adminApi.request('DELETE', `admin/org-agents/${agent.id}`)
  }
})

test('a revoked invitation link is refused', async ({ page, browser, viewport }) => {
  const email = uniqueEmail('revoked')
  await page.goto('/admin/members')
  await invite(page, email)
  const inviteUrl = await readInviteUrl(email)

  // The new invitation's panel is already open.
  await choosePanelAction(page, 'Revoke')
  await page.getByRole('alertdialog').getByRole('button', { name: 'Revoke invitation' }).click()
  // Revoked invitations stay listed, dimmed, at the end of Members: past the other workers' members.
  await closePanel(page)
  await searchMembers(page, email)
  await expect(row(page, email)).toContainText('Revoked')

  const invitee = await openSignedOut(browser, viewport)
  await invitee.page.goto(inviteUrl)
  await expect(
    invitee.page.getByRole('heading', { name: 'This invitation is no longer valid', exact: true }),
  ).toBeVisible()
  await invitee.close()
})

test('Members opens the invite form in place', async ({ page }) => {
  await page.goto('/admin/members')
  await page.getByRole('button', { name: 'Invite Member' }).click()

  await expect(page).toHaveURL(/\/admin\/members$/)
  await expect(page.getByRole('button', { name: 'Invite', exact: true })).toBeVisible()
})

test('an invitation applies by itself when its person signs in through SSO with a verified email', async ({
  browser,
  viewport,
  adminApi,
}) => {
  const email = uniqueEmail('sso-invitee')
  await adminApi.request('POST', 'admin/invitations', { email, role: 'admin' })
  const connection = await adminApi.seedOidcConnection()
  seededConnections.push(connection.id)

  const signIn = await signInThroughConnection(browser, viewport, connection.name, {
    sub: `e2e-sub-${crypto.randomUUID()}`,
    email,
  })
  await expect(signIn.page).toHaveURL(/\/chats\//)
  await signIn.close()

  expect((await adminApi.findMember(email)).roles).toContainEqual({ role: 'admin', from: 'local' })
})

test('an invitation waits for review when SCIM provisions its person, and an admin applies it', async ({
  page,
  adminApi,
  request,
}) => {
  const email = uniqueEmail('scim-invitee')
  await adminApi.request('POST', 'admin/invitations', { email, role: 'admin' })
  const { connection, token } = await adminApi.seedScimConnection()
  seededConnections.push(connection.id)

  await createScimClient(request, token).createUser(email)
  expect((await adminApi.findMember(email)).roles).toEqual([])

  await searchMembers(page, email)
  const held = row(page, email).filter({ hasText: 'Review pending' })
  await expect(held).toContainText(`joined through ${connection.name}.`)
  await held.getByRole('button', { name: `Open ${email}`, exact: true }).click()
  await choosePanelAction(page, 'Apply')
  const dialog = page.getByRole('alertdialog')
  await expect(dialog).toContainText('The invitation makes them an admin.')
  await dialog.getByRole('button', { name: 'Apply', exact: true }).click()
  await expect(dialog).toHaveCount(0)

  await expect
    .poll(async () => (await adminApi.findMember(email)).roles)
    .toContainEqual({ role: 'admin', from: 'local' })
  await expect(row(page, email).filter({ hasText: 'Review pending' })).toHaveCount(0)
  // The member's own row now shows them as an admin.
  await expect(
    page.locator('[data-slot="card"]', { hasText: email, hasNotText: 'Review pending' }).filter({ hasText: 'Admin' }),
  ).toHaveCount(1)
})
