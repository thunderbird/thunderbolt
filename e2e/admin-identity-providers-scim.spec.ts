/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { expect, type APIRequestContext, type Page } from '@playwright/test'
import { scimBasePath, type AdminConnectionDetail } from '../shared/admin-api'
import {
  adminApiBaseUrl,
  type AdminApiRequest,
  adminIdpUrls,
  adminTest as test,
  openAdminRow,
  pickDate,
  retireConnection,
  uniqueEmail,
  uniqueName,
  choosePanelAction,
} from './admin/helpers'
import { seedOrgAgent } from './admin/agents'
import { adminSpareIdpSecretPrefix } from './admin/mock-idp'

const scimUserSchema = 'urn:ietf:params:scim:schemas:core:2.0:User'
const scimGroupSchema = 'urn:ietf:params:scim:schemas:core:2.0:Group'

/** A SCIM request as the identity provider makes it. */
const scim = (request: APIRequestContext, token: string, method: 'GET' | 'POST', path: string, body?: unknown) =>
  request.fetch(`${adminApiBaseUrl}${scimBasePath}${path}`, {
    method,
    data: body === undefined ? undefined : JSON.stringify(body),
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/scim+json' },
  })

const listUsersStatus = async (request: APIRequestContext, token: string) =>
  (await scim(request, token, 'GET', '/Users?count=1')).status()

const seeded: string[] = []
const seededAgents: string[] = []

test.afterEach(async ({ adminApi }) => {
  for (const agentId of seededAgents.splice(0)) {
    await adminApi.request('DELETE', `admin/org-agents/${agentId}`)
  }
  for (const connectionId of seeded.splice(0)) {
    await retireConnection(adminApi, connectionId)
  }
})

const openConnection = async (page: Page, adminApi: AdminApiRequest, connectionId: string, section: string) => {
  const { name } = await adminApi.request<{ name: string }>('GET', `admin/connections/${connectionId}`)
  await openAdminRow(page, '/admin/sign-in-methods', name)
  await page.getByRole('radio', { name: section }).click()
}

const readToken = (page: Page) => page.getByRole('textbox', { name: 'SCIM token' }).inputValue()

/** A day `days` from today, and the expiry the server should store for it (the end of that local day). */
const dateInDays = (days: number) => {
  const date = new Date()
  date.setDate(date.getDate() + days)
  const end = new Date(date.getFullYear(), date.getMonth(), date.getDate(), 23, 59, 59, 999)
  return { date, expiresAt: end.toISOString(), year: String(date.getFullYear()) }
}

test('a SCIM token works until its credential is revoked', async ({ page, request, adminApi }) => {
  await page.goto('/admin/sign-in-methods')
  await page.getByRole('button', { name: 'New Sign-in Method' }).click()
  await page.getByRole('button', { name: /^SCIM provisioning/ }).click()
  const name = uniqueName('SCIM')
  await page.getByLabel('Name', { exact: true }).fill(name)
  await page.getByRole('button', { name: 'Create', exact: true }).click()

  const firstToken = await readToken(page)
  await expect(page.getByRole('textbox', { name: 'SCIM base URL' })).toHaveValue(`${adminApiBaseUrl}${scimBasePath}`)
  expect(await listUsersStatus(request, firstToken)).toBe(200)
  await page.getByRole('button', { name: 'Done' }).click()

  const connectionId = await adminApi.connectionIdByName(name)
  seeded.push(connectionId)

  // A second credential, with a chosen expiry, works alongside the first.
  await page.getByRole('radio', { name: 'Provisioning' }).click()
  const expiry = dateInDays(30)
  await pickDate(page, 'Expires on', expiry.date)
  await page.getByRole('button', { name: 'Issue a new credential' }).click()
  const secondToken = await readToken(page)
  expect(secondToken).not.toBe(firstToken)
  expect(await listUsersStatus(request, secondToken)).toBe(200)
  await page.getByRole('button', { name: 'Done' }).click()

  const { scimCredentials } = await adminApi.request<AdminConnectionDetail>('GET', `admin/connections/${connectionId}`)
  const [oldest, newest] = [...scimCredentials].sort((a, b) => a.createdAt.localeCompare(b.createdAt))
  expect(newest.expiresAt).toBe(expiry.expiresAt)
  await expect(page.getByRole('listitem', { name: `Credential ${newest.credentialId.slice(-8)}` })).toContainText(
    expiry.year,
  )

  await page.getByRole('button', { name: `Revoke credential ${oldest.credentialId.slice(-8)}` }).click()
  await page.getByRole('alertdialog').getByRole('button', { name: 'Revoke' }).click()
  await expect(page.getByRole('listitem', { name: `Credential ${oldest.credentialId.slice(-8)}` })).toContainText(
    'Revoked',
  )
  expect(await listUsersStatus(request, firstToken)).toBe(401)
  expect(await listUsersStatus(request, secondToken)).toBe(200)
})

test("a rejected SCIM request shows under the connection's sync errors", async ({ page, request, adminApi }) => {
  const { connection, token } = await adminApi.seedScimConnection()
  seeded.push(connection.id)

  const rejected = await scim(request, token, 'POST', '/Users', {
    schemas: [scimUserSchema],
    userName: uniqueEmail('no-external-id'),
    active: true,
  })
  expect(rejected.status()).toBeGreaterThanOrEqual(400)

  await openConnection(page, adminApi, connection.id, 'Sync errors')
  await expect(page.getByText(`POST Users → ${rejected.status()}`)).toBeVisible()
})

test('mapping a SCIM group to admin makes its members admin', async ({ page, request, adminApi }) => {
  const { connection, token } = await adminApi.seedScimConnection()
  seeded.push(connection.id)

  const email = uniqueEmail('scim')
  const user = await scim(request, token, 'POST', '/Users', {
    schemas: [scimUserSchema],
    externalId: crypto.randomUUID(),
    userName: email,
    emails: [{ value: email, type: 'work', primary: true }],
    name: { givenName: 'Grace', familyName: 'Hopper' },
    active: true,
  })
  expect(user.status()).toBe(201)
  const displayName = uniqueName('Admins')
  const group = await scim(request, token, 'POST', '/Groups', {
    schemas: [scimGroupSchema],
    displayName,
    members: [{ value: ((await user.json()) as { id: string }).id }],
  })
  expect(group.status()).toBe(201)

  const scimAdminRole = async () =>
    (await adminApi.findMember(email)).roles.some((source) => source.role === 'admin' && source.from === 'scim')

  await openConnection(page, adminApi, connection.id, 'Groups')
  const row = page.getByRole('listitem', { name: displayName })
  await expect(row).toContainText('1 member')
  const toggle = row.getByRole('switch', { name: `Make members of ${displayName} admins` })
  await toggle.click()
  await expect(toggle).toBeChecked()
  await expect.poll(scimAdminRole).toBe(true)

  await toggle.click()
  await expect(toggle).not.toBeChecked()
  await expect.poll(scimAdminRole).toBe(false)
})

test('a SCIM group lists the agents shared with it, and says no one gets them once SCIM is retired', async ({
  page,
  request,
  adminApi,
}) => {
  const { connection, token } = await adminApi.seedScimConnection()
  seeded.push(connection.id)
  const displayName = uniqueName('Engineers')
  const group = await scim(request, token, 'POST', '/Groups', { schemas: [scimGroupSchema], displayName, members: [] })
  expect(group.status()).toBe(201)
  const scimGroupId = ((await group.json()) as { id: string }).id
  const agent = await seedOrgAgent(adminApi, [{ identityConnectionId: connection.id, scimGroupId }])
  seededAgents.push(agent.id)
  const row = page.getByRole('listitem', { name: displayName })
  const agentLink = row.getByRole('link', { name: agent.name, exact: true })

  await openConnection(page, adminApi, connection.id, 'Groups')
  await expect(agentLink).toBeVisible()

  // Retiring SCIM keeps the group and its grant, but no one gets the agent through it.
  await retireConnection(adminApi, connection.id)
  await expect
    .poll(
      async () => (await adminApi.request<AdminConnectionDetail>('GET', `admin/connections/${connection.id}`)).status,
    )
    .toBe('scim_retired')
  await openConnection(page, adminApi, connection.id, 'Groups')
  await expect(
    page.getByText('SCIM provisioning is off, so no one gets the agents shared with these groups.'),
  ).toBeVisible()
  await expect(agentLink).toBeVisible()
})

test('an SSO connection takes SCIM, and a SCIM connection takes SSO', async ({ page, adminApi }) => {
  const sso = await adminApi.seedOidcConnection()
  seeded.push(sso.id)
  await openConnection(page, adminApi, sso.id, 'Provisioning')
  await expect(page.getByText('Sign-in becomes SSO-only', { exact: true })).toBeVisible()
  await page.getByRole('button', { name: 'Turn on SCIM' }).click()
  await expect(page.getByRole('textbox', { name: 'SCIM token' })).toBeVisible()
  await page.getByRole('button', { name: 'Done' }).click()
  await expect(page.getByRole('button', { name: 'Issue a new credential' })).toBeVisible()

  const { connection } = await adminApi.seedScimConnection()
  seeded.push(connection.id)
  await openConnection(page, adminApi, connection.id, 'Sign-in')
  await expect(page.getByLabel('Name', { exact: true })).toHaveCount(0)
  await page.getByRole('button', { name: 'Add OIDC sign-in' }).click()
  await expect(page.getByLabel('Name', { exact: true })).toHaveCount(0)
  await page.getByLabel('Provider ID').fill(`e2e-${crypto.randomUUID().slice(0, 8)}`)
  await page.getByLabel('Issuer').fill(adminIdpUrls.spare)
  await page.getByLabel('Client ID').fill('thunderbolt-admin-e2e')
  await page.getByLabel('Client secret').fill(`${adminSpareIdpSecretPrefix}attach`)
  await page.getByRole('button', { name: 'Add', exact: true }).click()

  // Added: the Sign-in tab shows the new SSO settings as text, which the attach form never does.
  await expect(page.getByText('thunderbolt-admin-e2e', { exact: true })).toBeVisible()
  const attached = await adminApi.request<AdminConnectionDetail>('GET', `admin/connections/${connection.id}`)
  expect(attached).toMatchObject({
    name: connection.name,
    sso: { protocol: 'oidc' },
    scim: { scimConnectionId: expect.any(String) },
  })
})

test('retiring SCIM shows it in progress, then retired, and its token stops working', async ({
  page,
  request,
  adminApi,
}) => {
  const { connection, token } = await adminApi.seedScimConnection()
  seeded.push(connection.id)
  expect(await listUsersStatus(request, token)).toBe(200)

  await openConnection(page, adminApi, connection.id, 'Provisioning')
  await choosePanelAction(page, 'Retire SCIM')
  await page.getByRole('alertdialog').getByRole('button', { name: 'Retire SCIM' }).click()

  await expect(page.getByRole('status').filter({ hasText: /Retiring\.|SCIM provisioning is retired/ })).toBeVisible()
  await expect(page.getByText('SCIM provisioning is retired.')).toBeVisible({ timeout: 30_000 })
  expect(await listUsersStatus(request, token)).toBe(401)
})
