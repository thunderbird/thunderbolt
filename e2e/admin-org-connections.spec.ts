/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { expect, type Page } from '@playwright/test'
import type { OrgMcpServer } from '../shared/org-connections'
import {
  adminAppUrl,
  adminTest as test,
  isTooShortToHold,
  mayGoUnread,
  recordTraffic,
  signInByEmailCode,
  uniqueEmail,
  uniqueName,
} from './admin/helpers'
import { orgMcpServerToken, orgMcpServerUrl } from './admin/org-mcp-fake'

const providerKey = 'sk-test-org-provider-e2e-ABCD'

/** The names in the member's local `org_mcp_servers` table. */
const storedOrgServerNames = (page: Page) =>
  page.evaluate(async () => {
    const databasePath = '/src/db/database.ts'
    const { getDb } = (await import(/* @vite-ignore */ databasePath)) as typeof import('../src/db/database')
    return (await getDb().all<{ name: string }>(`SELECT name FROM org_mcp_servers`)).map((row) => row.name)
  })

/** Open Connections' New Connection picker. */
const openPicker = async (page: Page) => {
  await page.goto('/admin/thunderbolt/connections')
  await expect(page.getByRole('heading', { name: 'Connections', level: 1 })).toBeVisible()
  await page.getByRole('button', { name: 'New Connection' }).first().click()
}

test('an admin adds an OpenAI-compatible connection, tests it, and sees only its last 4', async ({ page }) => {
  const traffic = recordTraffic(page)
  const name = uniqueName('Models')
  await openPicker(page)
  await page.getByRole('button', { name: 'OpenAI-compatible model provider' }).click()
  await page.getByLabel('Name', { exact: true }).fill(name)
  await page.getByLabel('Server URL').fill('http://localhost:9878/v1')
  await page.getByLabel('API key (optional)').fill(providerKey)

  await page.getByRole('button', { name: 'Test connection' }).click()
  await expect(page.getByRole('status').filter({ hasText: 'Reached the server' })).toBeVisible()

  // Nothing listens on port 9: the test must fail, so the pass above means something.
  await page.getByLabel('Server URL').fill('http://localhost:9/v1')
  await page.getByRole('button', { name: 'Test connection' }).click()
  await expect(page.getByRole('status').filter({ hasText: 'Could not reach the server' })).toBeVisible()

  await page.getByLabel('Server URL').fill('http://localhost:9878/v1')
  await page.getByRole('button', { name: 'Save connection' }).click()
  await expect(page.getByText('Key ending in ••••ABCD')).toBeVisible()
  await expect(page.getByRole('heading', { name, exact: true })).toBeVisible()
  // A full navigation abandons a body still being read, so every one is read first.
  await traffic.settled()
  await page.goto('/admin/thunderbolt/connections')
  await expect(page.getByRole('button', { name: `Open ${name}`, exact: true })).toBeVisible()

  await traffic.settled()
  const responses = await traffic.responses()
  expect(responses.some(({ url }) => url.endsWith('/v1/admin/org-connections'))).toBe(true)
  expect(
    responses.filter(
      (response) => response.unread && !mayGoUnread(response.url) && !isTooShortToHold(response, [providerKey]),
    ),
  ).toEqual([])
  expect(responses.filter(({ headers, body }) => `${JSON.stringify(headers)}${body}`.includes(providerKey))).toEqual([])
})

test('a member uses an org MCP server through the proxy, never holding its key, until it is turned off', async ({
  page,
  request,
  browser,
  viewport,
}) => {
  // Two sign-ins, an admin form and a member's first sync.
  test.slow()
  // The fake really needs the bearer, so "Connected" below proves the backend added it.
  expect((await request.post(orgMcpServerUrl, { data: {} })).status()).toBe(401)

  const name = uniqueName('Docs')
  await openPicker(page)
  await page.getByRole('button', { name: 'MCP server' }).click()
  await page.getByLabel('Name', { exact: true }).fill(name)
  await page.getByLabel('Server URL').fill(orgMcpServerUrl)
  await page.getByLabel('Credential (optional)').fill(orgMcpServerToken)
  await page.getByRole('button', { name: 'Test connection' }).click()
  await expect(page.getByText('Connection successful!')).toBeVisible()
  await expect(page.getByText('echo', { exact: true })).toBeVisible()
  const created = page.waitForResponse(
    (response) =>
      new URL(response.url()).pathname === '/v1/admin/org-mcp-servers' && response.request().method() === 'POST',
  )
  await page.getByRole('button', { name: 'Add Server' }).click()
  const server = (await (await created).json()) as OrgMcpServer
  expect(server.credential).toEqual({ set: true, last4: orgMcpServerToken.slice(-4) })

  // A fresh member, recorded from its first request.
  const context = await browser.newContext({
    baseURL: adminAppUrl,
    viewport,
    storageState: { cookies: [], origins: [] },
  })
  try {
    const member = await context.newPage()
    const traffic = recordTraffic(member)
    await signInByEmailCode(member, uniqueEmail())
    // A full navigation abandons a body still being read, so every one is read first.
    await traffic.settled()
    await member.goto('/settings/connections')
    const row = member.getByRole('button', { name: `Open ${name}`, exact: true })
    await expect(row).toBeVisible()
    await expect(member.getByRole('listitem').filter({ has: row }).getByText('Organization')).toBeVisible()
    await row.click()
    await expect(member.getByText('Managed by your organization')).toBeVisible()
    await expect(member.getByText('Connected', { exact: true })).toBeVisible()
    await member.getByRole('button', { name: 'Available Tools' }).click()
    await expect(member.getByText('echo', { exact: true })).toBeVisible()

    // The proxied requests name the server and a proxied body was read: checked first, so the
    // scans after them aren't vacuous.
    await traffic.settled()
    const requests = await traffic.requests()
    const responses = await traffic.responses()
    const isProxy = (url: string) => new URL(url).pathname === '/v1/proxy'
    expect(requests.some(({ url, headers }) => isProxy(url) && headers['x-proxy-org-mcp-server'] === server.id)).toBe(
      true,
    )
    expect(responses.some(({ url, body, unread }) => isProxy(url) && !unread && body.length > 0)).toBe(true)
    expect(responses.some(({ url }) => new URL(url).pathname === '/v1/org/resources')).toBe(true)
    expect(
      responses.filter(
        (response) => response.unread && !mayGoUnread(response.url) && !isTooShortToHold(response, [orgMcpServerToken]),
      ),
    ).toEqual([])
    expect(requests.filter(({ unread }) => unread)).toEqual([])
    for (const { headers, body } of [...requests, ...responses]) {
      expect(JSON.stringify(headers)).not.toContain(orgMcpServerToken)
      expect(body).not.toContain(orgMcpServerToken)
    }
    expect(requests.filter(({ headers }) => 'x-proxy-passthrough-authorization' in headers)).toEqual([])

    // The device's tables hold the server, so they were read, and never its key.
    const scan = await member.evaluate(async () => {
      const databasePath = '/src/db/database.ts'
      const { getDb } = (await import(/* @vite-ignore */ databasePath)) as typeof import('../src/db/database')
      const db = getDb()
      const tables = await db.all<{ name: string }>(`SELECT name FROM sqlite_master WHERE type = 'table'`)
      const rows: string[] = []
      for (const { name: table } of tables) {
        rows.push(JSON.stringify(await db.all(`SELECT * FROM "${table.replace(/"/g, '""')}"`)))
      }
      return rows.join('\n')
    })
    expect(scan).toContain(name)
    expect(scan).not.toContain(orgMcpServerToken)

    // Turned off, the server leaves the member's list on their next refresh. It is in the table first.
    expect(await storedOrgServerNames(member)).toContain(name)
    await page.goto('/admin/thunderbolt/connections')
    await page.getByRole('switch', { name: `Disable ${name}` }).click()
    await expect(page.getByRole('switch', { name: `Enable ${name}` })).toBeVisible()
    const refreshed = member.waitForResponse((response) => new URL(response.url()).pathname === '/v1/org/resources')
    await member.reload()
    await refreshed
    // The refresh must have rewritten the local org table, which held the server until now.
    await expect.poll(() => storedOrgServerNames(member)).not.toContain(name)
    await expect(member.getByRole('heading', { name: 'Connections', level: 1 })).toBeVisible()
    await expect(member.getByRole('button', { name: 'New Connection' }).first()).toBeVisible()
    await expect(member.getByRole('button', { name: `Open ${name}`, exact: true })).toHaveCount(0)
  } finally {
    await context.close()
  }
})

test('the deployment Anthropic connection can be edited and turned off, never removed', async ({ page }) => {
  await page.goto('/admin/thunderbolt/connections')
  const row = page.getByRole('button', { name: 'Open Anthropic', exact: true })
  await expect(row).toBeVisible()

  // The row's menu lists Remove disabled, as every settings row lists what it can't do.
  await row.click({ button: 'right' })
  await expect(page.getByRole('menuitem', { name: 'Edit' })).toBeVisible()
  await expect(page.getByRole('menuitem', { name: 'Remove' })).toBeDisabled()
  await page.keyboard.press('Escape')

  await row.click()
  await page.getByRole('button', { name: 'What is this for?' }).focus()
  await expect(page.getByRole('tooltip')).toContainText(
    'Provided by your deployment. Its environment variable is no longer read.',
  )
  await page.getByRole('button', { name: 'More' }).click()
  await expect(page.getByRole('menuitem', { name: 'Edit' })).toBeVisible()
  await expect(page.getByRole('menuitem', { name: 'Remove', exact: true })).toHaveCount(0)
  await page.getByRole('menuitem', { name: 'Edit' }).click()

  const name = page.getByLabel('Name', { exact: true })
  await expect(name).toHaveValue('Anthropic')
  await expect(name).toBeDisabled()
  await expect(page.getByLabel('API key')).toBeVisible()
  await page.getByRole('button', { name: 'Cancel' }).click()
  await page.getByRole('button', { name: 'What is this for?' }).focus()
  await expect(page.getByRole('tooltip')).toContainText(
    'Provided by your deployment. Its environment variable is no longer read.',
  )
})
